import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import type { DeclaredNoteLinkEdit, NoteChange, NoteResult, NoteSummary, PreparedNoteOptions, Run, Task, TimelineItem } from '../shared.ts';
import { noteAnchor, readNotesInstructions } from '../notes.ts';
import { entrySpans, isHayagrivaText, parseBibliography, type BibEntry } from '../../engine/src/core/bib-parse.ts';
import { opcodes } from '../../engine/src/core/diff.ts';
import { textEdits } from '../../engine/src/core/text-edits.ts';
import { eolMatch } from '../../engine/src/core/eol.ts';
import { taskRoute, type ReviewClient } from './review.ts';
import { refineBibReplaceOp, sameLineBibEntryRanges } from './note-links.ts';
import type { Op } from '../../engine/src/types.ts';

const execFileAsync = promisify(execFile);
const isBibliographyFile = (file: string, ...texts: (string | undefined)[]) =>
  /\.bib$/i.test(file) || (/\.ya?ml$/i.test(file) && texts.some(text => Boolean(text && isHayagrivaText(text))));
const isBibUnit = (unit: Pick<NoteUnit, 'file' | 'text_ops' | 'old_text' | 'new_text'>) =>
  /\.bib$/i.test(unit.file) || (!unit.text_ops?.length && isBibliographyFile(unit.file, unit.old_text, unit.new_text));
const isChangedUnit = (unit: NoteUnit): boolean =>
  unit.old_text !== unit.new_text
  || Boolean(unit.truncated && (unit.whole_file || unit.text_ops?.length || unit.ops?.some(op => op[0] !== 'equal')));
const isOptionEligibleUnit = (unit: NoteUnit): boolean =>
  unit.text_ops?.length === 1 && !unit.truncated && !unit.whole_file && (!unit.kind || unit.kind === 'text');

function splitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function lineOffsetsOf(text: string): number[] {
  const lines = splitLines(text);
  const offsets = [0];
  for (const line of lines) offsets.push(offsets.at(-1)! + line.length);
  return offsets;
}

function lineDiffOps(prev: string, next: string): Op[] {
  const left = splitLines(prev), right = splitLines(next);
  const l = lineOffsetsOf(prev), r = lineOffsetsOf(next);
  return opcodes(left, right)
    .filter(([tag]) => tag !== 'equal')
    .map(([tag, i, j, x, y]): Op => [tag, l[i], l[j], r[x], r[y]]);
}

/** Token-refined diff for bibliography files: refines each shared-entry replacement
 *  independently so unchanged headers/fields are excluded even alongside adjacent
 *  entry additions or deletions. */
function bibDiffOps(file: string, prev: string, next: string): Op[] {
  if (prev && next) {
    const whole = refineBibReplaceOp(file, prev, next, 0, 0);
    if (whole !== null) return whole;
  }
  const out: Op[] = [];
  for (const op of lineDiffOps(prev, next)) {
    if (op[0] === 'replace') {
      const refined = refineBibReplaceOp(file, prev.slice(op[1], op[2]), next.slice(op[3], op[4]), op[1], op[3]);
      if (refined !== null) {
        out.push(...refined);
        continue;
      }
    }
    out.push(op);
  }
  return out;
}

function lineAtOffset(offsets: number[], pos: number): number {
  const lineCount = Math.max(1, offsets.length - 1);
  const clamped = Math.max(0, Math.min(pos, offsets[lineCount]));
  let lo = 0, hi = lineCount - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (offsets[mid] <= clamped) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

type BibEntrySpan = { key: string; start: number; end: number };
const bibSpanCache: { file: string; text: string; entries: BibEntrySpan[] }[] = [];
const bibParsedCache: { file: string; text: string; byKey: Map<string, BibEntry[]> }[] = [];

function bibEntrySpans(file: string, text: string): BibEntrySpan[] {
  if (!/\.(?:bib|ya?ml)$/i.test(file)) return [];
  for (const cached of bibSpanCache) {
    if (cached.file === file && cached.text === text) return cached.entries;
  }
  const entries = entrySpans(text, file).map(({ key, span: [start, end] }) => ({ key, start, end }));
  bibSpanCache.push({ file, text, entries });
  if (bibSpanCache.length > 16) bibSpanCache.shift();
  return entries;
}

function bibParsedByKey(file: string, text: string): Map<string, BibEntry[]> {
  if (!/\.(?:bib|ya?ml)$/i.test(file)) return new Map();
  for (const cached of bibParsedCache) {
    if (cached.file === file && cached.text === text) return cached.byKey;
  }
  const byKey = new Map<string, BibEntry[]>();
  for (const entry of parseBibliography(text, file)) {
    if (!entry.key) continue;
    const list = byKey.get(entry.key) ?? [];
    list.push(entry);
    byKey.set(entry.key, list);
  }
  bibParsedCache.push({ file, text, byKey });
  if (bibParsedCache.length > 16) bibParsedCache.shift();
  return byKey;
}

function unitOldLineSpan(unit: NoteUnit): [number, number] | null {
  if (unit.ops?.length) return [unit.ops[0][1], unit.ops.at(-1)![2]];
  if (unit.old_start >= 1 && unit.old_end >= unit.old_start) return [unit.old_start - 1, unit.old_end];
  return null;
}

function unitNewLineSpan(unit: NoteUnit): [number, number] | null {
  if (unit.ops?.length) return [unit.ops[0][3], unit.ops.at(-1)![4]];
  if (unit.new_start && unit.new_end && unit.new_start >= 1 && unit.new_end >= unit.new_start) return [unit.new_start - 1, unit.new_end];
  return null;
}

function keysInEntries(entries: BibEntrySpan[], a: number, b: number): string[] {
  return entries
    .filter(entry => a === b ? (entry.start < a && a < entry.end) : (a < entry.end && entry.start < b))
    .map(entry => entry.key);
}

/** Return the exact bibliography entry key(s) enclosing character span `[start, end]`,
 *  disambiguating entries that share the same physical line. */
function keysAtCharSpan(file: string, text: string, entries: BibEntrySpan[], lineOffsets: number[], start: number, end: number): string[] {
  const lineA = lineAtOffset(lineOffsets, start);
  const lineB = end > start ? lineAtOffset(lineOffsets, end - 1) + 1 : lineA;
  const lineKeys = keysInEntries(entries, lineA, lineB).filter(Boolean);
  if (lineKeys.length <= 1) return lineKeys;
  const sliceKeys = bibEntrySpans(file, text.slice(start, end)).map(entry => entry.key).filter(Boolean);
  if (sliceKeys.length > 0) return sliceKeys;
  if (/\.bib$/i.test(file)) {
    const overlapping = entries.filter(e => lineA === lineB ? (e.start < lineA && lineA < e.end) : (lineA < e.end && e.start < lineB));
    const gStart = overlapping.length ? Math.min(lineA, ...overlapping.map(e => e.start)) : lineA;
    const gEnd = overlapping.length ? Math.max(lineB, ...overlapping.map(e => e.end)) : lineB;
    const charRanges = sameLineBibEntryRanges(text, lineOffsets[gStart], lineOffsets[Math.min(gEnd, lineOffsets.length - 1)]);
    const hit = charRanges.filter(item => end > item.start && start < item.end).map(item => item.key);
    if (hit.length > 0) return hit;
  }
  return lineKeys;
}

function bibKeysAtLines(file: string, text: string, a: number, b: number): string[] {
  return keysInEntries(bibEntrySpans(file, text), a, b);
}

/** Verify a line-based unit (such as a `.bib` entry or EOF insertion) carried across
 *  a changed baseline file: translates 0-based `ops` line ranges (including zero-width
 *  EOF/BOF insertions) through unchanged `equal` blocks and verifies enclosing
 *  bibliography entry keys so swapped entries never transfer notes. */
function verifyTranslatedLineUnit(prevUnit: NoteUnit, nextUnit: NoteUnit, prevText: string, nextText: string): boolean {
  const prevSpan = unitOldLineSpan(prevUnit), nextSpan = unitOldLineSpan(nextUnit);
  if (!prevSpan || !nextSpan) return false;
  const [a, b] = prevSpan, [na, nb] = nextSpan;
  if ((a === b) !== (na === nb)) return false;
  if (isBibliographyFile(prevUnit.file, prevText, nextText)) {
    const prevKeys = bibKeysAtLines(prevUnit.file, prevText, a, b);
    const nextKeys = bibKeysAtLines(nextUnit.file, nextText, na, nb);
    if (prevKeys.length !== nextKeys.length || prevKeys.some((key, i) => key !== nextKeys[i])) return false;
  }
  if (prevText === nextText) return a === na && b === nb;
  for (const [tag, oa, ob, ma] of opcodes(splitLines(prevText), splitLines(nextText))) {
    if (tag !== 'equal') continue;
    if (a === b) {
      if (oa <= a && a <= ob && ma + (a - oa) === na) return true;
    } else if (oa <= a && b <= ob) {
      return ma + (a - oa) === na && ma + (b - oa) === nb;
    }
  }
  return false;
}

/** Reconstruct a file's turn-start contents from the previous published round by
 *  reverting any rejected units AND applying any accepted alternative variants
 *  (with `variantSpans`) that the engine wrote to the worktree before this turn. */
function reconstructTurnInput(
  prevBase: string | null,
  prevAfter: string,
  fileUnits: NoteUnit[],
  decisions: Record<string, string>,
  variants: Record<string, string> = {},
  variantSpans: Record<string, [number, number]> = {},
): string | null {
  const rejectedUnits = fileUnits.filter(unit => decisions[unit.id] === 'rejected');
  const variantUnits = fileUnits.filter(unit =>
    decisions[unit.id] === 'accepted' && (variants[unit.id] !== undefined || variantSpans[unit.id] !== undefined));
  if (!rejectedUnits.length && !variantUnits.length) return prevAfter;
  if (rejectedUnits.some(unit => unit.whole_file)) {
    if (prevBase === null) return null;
    if (!variantUnits.length) return prevBase;
    return null;
  }
  const oldLines = prevBase !== null ? lineOffsetsOf(prevBase) : null;
  const newLines = lineOffsetsOf(prevAfter);
  const patches: { start: number; end: number; text: string }[] = [];
  for (const unit of rejectedUnits) {
    if (prevBase === null) return null;
    if (unit.text_ops?.length) {
      for (const [, a, b, x, y] of unit.text_ops) {
        if (a < 0 || b < a || b > prevBase.length || x < 0 || y < x || y > prevAfter.length) return null;
        patches.push({ start: x, end: y, text: prevBase.slice(a, b) });
      }
    } else if (unit.ops?.length && oldLines) {
      for (const [, i, j, x, y] of unit.ops) {
        if (i < 0 || j < i || j >= oldLines.length || x < 0 || y < x || y >= newLines.length) return null;
        patches.push({ start: newLines[x], end: newLines[y], text: prevBase.slice(oldLines[i], oldLines[j]) });
      }
    } else {
      return null;
    }
  }
  for (const unit of variantUnits) {
    const op = unit.text_ops?.length === 1 ? unit.text_ops[0] : null;
    if (!op) return null;
    const [beforeSpan, afterSpan] = variantSpans[unit.id] ?? [0, 0];
    const start = op[3] - beforeSpan, end = op[4] + afterSpan;
    const replacement = variants[unit.id] ?? unit.new_text;
    if (start < 0 || end < start || end > prevAfter.length) return null;
    patches.push({ start, end, text: replacement });
  }
  patches.sort((p, q) => q.start - p.start || q.end - p.end);
  let text = prevAfter;
  let lastStart = text.length + 1;
  for (const patch of patches) {
    if (patch.end > lastStart) return null;
    text = text.slice(0, patch.start) + patch.text + text.slice(patch.end);
    lastStart = patch.start;
  }
  return text;
}

type TaggedSpan = { start: number; end: number; tag: Op[0] };

/** Map a review unit onto its individual changed character spans (with op tags) inside
 *  the full file (`text`), preserving per-op granularity for multi-hunk bibliography
 *  entries so unchanged intervening fields are never credited as changed. */
function unitSpanEntriesInFullFile(unit: NoteUnit, text: string, side: 'new' | 'old', lineOffsets: number[], refineBib = true): TaggedSpan[] | null {
  const expected = side === 'new' ? unit.new_text : unit.old_text;
  const fallbackTag: Op[0] = unit.old_text === '' ? 'insert' : unit.new_text === '' ? 'delete' : 'replace';
  if (unit.whole_file) {
    const ok = expected === '' ? text === '' : (unit.truncated ? text.startsWith(expected) : text === expected);
    return ok ? [{ start: 0, end: text.length, tag: fallbackTag }] : null;
  }
  if (unit.text_ops?.length) {
    const first = side === 'new' ? unit.text_ops[0][3] : unit.text_ops[0][1];
    const last = side === 'new' ? unit.text_ops.at(-1)![4] : unit.text_ops.at(-1)![2];
    const ok = first >= 0 && last >= first && last <= text.length
      && (unit.truncated ? text.slice(first, first + expected.length) === expected : text.slice(first, last) === expected);
    if (!ok) return null;
    return unit.text_ops.map(op => side === 'new' ? { start: op[3], end: op[4], tag: op[0] } : { start: op[1], end: op[2], tag: op[0] });
  }
  if (unit.ops?.length) {
    const lineA = side === 'new' ? unit.ops[0][3] : unit.ops[0][1];
    const lineB = side === 'new' ? unit.ops.at(-1)![4] : unit.ops.at(-1)![2];
    if (lineA < 0 || lineB < lineA || lineB >= lineOffsets.length) return null;
    const first = lineOffsets[lineA], last = lineOffsets[lineB];
    const ok = first >= 0 && last >= first && last <= text.length
      && (unit.truncated ? text.slice(first, first + expected.length) === expected : text.slice(first, last) === expected);
    if (!ok) return null;
    const nonEqualOps = unit.ops.filter(op => op[0] !== 'equal');
    // For bibliography units with both old and new text, refine the entire unit at entry/field
    // granularity first so multiline field reorderings (with trailing commas) and reordered
    // lines alongside separate field edits never emit coarse spans for unchanged fields.
    if (refineBib && !unit.truncated && isBibUnit(unit) && unit.old_text && unit.new_text) {
      const refinedWhole = refineBibReplaceOp(unit.file, unit.old_text, unit.new_text, side === 'old' ? first : 0, side === 'new' ? first : 0);
      if (refinedWhole !== null) {
        return refinedWhole.map(sub => side === 'new'
          ? { start: sub[3], end: sub[4], tag: sub[0] }
          : { start: sub[1], end: sub[2], tag: sub[0] });
      }
    }
    const oldBaseLine = unit.ops[0][1], newBaseLine = unit.ops[0][3];
    const oldLines = refineBib && !unit.truncated && unit.old_text ? splitLines(unit.old_text) : null;
    const newLines = refineBib && !unit.truncated && unit.new_text ? splitLines(unit.new_text) : null;
    const spans: TaggedSpan[] = [];
    for (const op of nonEqualOps) {
      const a = side === 'new' ? op[3] : op[1];
      const b = side === 'new' ? op[4] : op[2];
      if (a < 0 || b < a || b >= lineOffsets.length) return null;
      // Refine each line replacement independently (including shared entries alongside
      // adjacent additions/deletions) so unchanged/restored fields are excluded.
      if (
        refineBib && !unit.truncated && op[0] === 'replace' && oldLines && newLines
        && op[1] >= oldBaseLine && op[2] - oldBaseLine <= oldLines.length
        && op[3] >= newBaseLine && op[4] - newBaseLine <= newLines.length
      ) {
        const oldSlice = oldLines.slice(op[1] - oldBaseLine, op[2] - oldBaseLine).join('');
        const newSlice = newLines.slice(op[3] - newBaseLine, op[4] - newBaseLine).join('');
        const expectedSlice = side === 'new' ? newSlice : oldSlice;
        if (oldSlice && newSlice && expectedSlice === text.slice(lineOffsets[a], lineOffsets[b])) {
          const baseOff = lineOffsets[a];
          const refined = refineBibReplaceOp(unit.file, oldSlice, newSlice, side === 'old' ? baseOff : 0, side === 'new' ? baseOff : 0);
          if (refined !== null) {
            for (const sub of refined) {
              spans.push(side === 'new' ? { start: sub[3], end: sub[4], tag: sub[0] } : { start: sub[1], end: sub[2], tag: sub[0] });
            }
            continue;
          }
        }
      }
      spans.push({ start: lineOffsets[a], end: lineOffsets[b], tag: op[0] });
    }
    return spans;
  }
  const startLine = side === 'new' ? unit.new_start : unit.old_start;
  if (!startLine || startLine < 1 || startLine - 1 >= lineOffsets.length) return null;
  const first = lineOffsets[startLine - 1];
  const endLine = side === 'new' ? unit.new_end : unit.old_end;
  const last = unit.truncated && endLine && endLine >= startLine && endLine < lineOffsets.length
    ? lineOffsets[endLine]
    : first + expected.length;
  const ok = first >= 0 && last >= first && last <= text.length
    && (unit.truncated ? text.slice(first, first + expected.length) === expected : text.slice(first, last) === expected);
  return ok ? [{ start: first, end: last, tag: fallbackTag }] : null;
}

function unitSpansInFullFile(unit: NoteUnit, text: string, side: 'new' | 'old', lineOffsets: number[], refineBib = true): [number, number][] | null {
  const entries = unitSpanEntriesInFullFile(unit, text, side, lineOffsets, refineBib);
  return entries ? entries.map(item => [item.start, item.end]) : null;
}

// Only the fields needed to trace notes; the review engine owns the full format.
export interface NoteRound {
  round: number;
  before?: string;
  after?: string;
  units: NoteUnit[];
  proposal_edits?: Record<string, Op[]>;
  sections: { blocks: NoteBlock[] }[];
  loose: NoteBlock[];
}
type NoteStrip = { text?: { text: string }[] };
type NoteContext = { text: string; start: number; source_hash?: string };
interface NoteBlock { kind: string; units?: string[]; before?: NoteStrip[]; after?: NoteStrip[]; identical?: boolean }
interface NoteUnit {
  id: string;
  hash?: string;
  file: string;
  old_start: number;
  old_end: number;
  new_start?: number;
  new_end?: number;
  old_text: string;
  new_text: string;
  truncated?: boolean;
  whole_file?: boolean;
  kind?: string;
  formattingFor?: string;
  ops?: Op[];
  text_ops?: Op[];
  old_context?: NoteContext;
  new_context?: NoteContext;
  continued_ranges?: [number, number][];
}
const changeBlocks = (detail: NoteRound) => [...detail.sections.flatMap(section => section.blocks.filter(block => block.kind === 'change')), ...detail.loose];
const renderedQuote = (strips: NoteStrip[] | undefined, quote: string) => normalize((strips || []).flatMap(strip => (strip.text || []).map(line => line.text)).join(' ')).includes(quote);
const GENERATED = '\x01';
const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

const MARKDOWN_FILE = /\.(?:md|markdown)$/i;
const TYPST_FILE = /\.typ$/i;

// Project printable arguments to source offsets. Unknown commands and their
// arguments remain boundaries. Citations, cross-references and inline math
// can only stand for generated text when the actual PDF and a source location
// corroborate it.
function quoteSource(text: string, start: number, literalMath = false, file = ''): { normalized: string; letters: number[]; ends: number[]; hasMath: boolean } {
  const letters: number[] = [];
  const ends: number[] = [];
  const markdown = MARKDOWN_FILE.test(file);
  const typst = TYPST_FILE.test(file);
  let normalized = '', hasMath = false;
  const marker = (value: string, offset: number) => {
    normalized += value;
    letters.push(start + offset);
    ends.push(start + offset);
  };
  const nextGroup = (offset: number) => offset + (text.slice(offset).match(/^\s*/)?.[0].length || 0);
  const groupEnd = (offset: number) => {
    const open = text[offset], close = open === '{' ? '}' : open === '(' ? ')' : ']';
    const quotedStrings = typst && open === '(';
    let depth = 1, bracketDepth = 0, i = offset + 1, inString = false;
    for (; i < text.length; i++) {
      if (inString) {
        if (text[i] === '\\') { i++; continue; }
        if (text[i] === '"') inString = false;
        continue;
      }
      if (text[i] === '\\') { i++; continue; }
      if (quotedStrings) {
        if (text[i] === '[') { bracketDepth++; continue; }
        if (text[i] === ']' && bracketDepth > 0) { bracketDepth--; continue; }
        if (bracketDepth > 0) continue;
        if (text[i] === '"') { inString = true; continue; }
      }
      if (text[i] === open) depth++;
      else if (text[i] === close && --depth === 0) return i + 1;
    }
    return text.length;
  };
  const appendNormalized = (value: string, from: number, spanLength: number) => {
    const part = normalize(value);
    normalized += part;
    for (let j = 0; j < part.length; j++) {
      letters.push(start + from);
      ends.push(start + from + spanLength);
    }
  };
  for (let i = 0; i < text.length;) {
    if (!markdown && !typst && text[i] === '%') { marker('\0', i); const end = text.indexOf('\n', i); i = end < 0 ? text.length : end + 1; continue; }
    if ((markdown || typst) && text[i] === '`') {
      const fence = text.slice(i).match(/^`+/)![0];
      const close = text.indexOf(fence, i + fence.length);
      if (close > i) {
        const end = close + fence.length;
        for (let k = i + fence.length; k < close;) {
          const ch = String.fromCodePoint(text.codePointAt(k)!);
          appendNormalized(ch, k, ch.length);
          k += ch.length;
        }
        i = end;
        continue;
      }
    }
    if ((markdown || typst) && text[i] === '\\' && i + 1 < text.length && text[i + 1] !== '\n') {
      const escaped = String.fromCodePoint(text.codePointAt(i + 1)!);
      appendNormalized(escaped, i, 1 + escaped.length);
      i += 1 + escaped.length;
      continue;
    }
    if (typst && text.startsWith('//', i) && text[i - 1] !== ':') { marker('\0', i); const end = text.indexOf('\n', i); i = end < 0 ? text.length : end + 1; continue; }
    if (typst && text.startsWith('/*', i)) { marker('\0', i); const end = text.indexOf('*/', i + 2); i = end < 0 ? text.length : end + 2; continue; }
    if (markdown && (text[i] === '[' || (text[i] === '!' && text[i + 1] === '['))) {
      const open = text[i] === '!' ? i + 1 : i;
      const close = groupEnd(open);
      if (close <= text.length && text[close - 1] === ']' && text[close] === '(') {
        const urlEnd = groupEnd(close);
        if (urlEnd <= text.length && text[urlEnd - 1] === ')') {
          const inner = quoteSource(text.slice(open + 1, close - 1), start + open + 1, literalMath, file);
          normalized += inner.normalized;
          for (let offset = 0; offset < inner.letters.length; offset++) {
            letters.push(inner.letters[offset]);
            ends.push(inner.ends[offset]);
          }
          hasMath ||= inner.hasMath;
          i = urlEnd;
          continue;
        }
      }
    }
    if (typst && text[i] === '@' && (i === 0 || !/[\p{L}\p{N}_]/u.test(text[i - 1]))) {
      const ref = text.slice(i).match(/^@[A-Za-z0-9_.:-]+/)?.[0];
      if (ref) {
        marker(GENERATED, i);
        i += ref.length;
        ends[ends.length - 1] = start + i;
        continue;
      }
    }
    if (typst && text[i] === '#') {
      const cmd = text.slice(i).match(/^#([a-zA-Z_][a-zA-Z0-9_-]*)/);
      if (cmd) {
        const offset = i, name = cmd[1];
        let cursor = i + cmd[0].length;
        if (/^(?:h|v)$/.test(name) && text[cursor] === '(') {
          i = groupEnd(cursor);
          continue;
        }
        if (/^(?:emph|strong|underline|smallcaps|highlight|strike|sub|super|text|link|heading|caption|footnote)$/.test(name)) {
          const body = text[cursor] === '(' ? groupEnd(cursor) : cursor;
          if (text[body] === '[') {
            const close = groupEnd(body);
            const innerEnd = text[close - 1] === ']' ? close - 1 : close;
            const inner = quoteSource(text.slice(body + 1, innerEnd), start + body + 1, literalMath, file);
            normalized += inner.normalized;
            for (let k = 0; k < inner.letters.length; k++) {
              letters.push(inner.letters[k]);
              ends.push(inner.ends[k]);
            }
            hasMath ||= inner.hasMath;
            i = close;
            continue;
          }
          if (text[cursor] === '(') {
            const close = body;
            const argLimit = text[close - 1] === ')' ? close - 1 : close;
            let depth = 0, bracketDepth = 0, inStr = false, argStart = cursor + 1, emitted = false;
            const positionalArgs: [number, number][] = [];
            const collectArg = (from: number, to: number) => {
              let s = from, e = to;
              while (s < e && /\s/.test(text[s])) s++;
              while (e > s && /\s/.test(text[e - 1])) e--;
              if (s >= e) return;
              // Skip named arguments (e.g. fill: red).
              if (/^[a-zA-Z_][a-zA-Z0-9_-]*\s*:/.test(text.slice(s, e))) return;
              positionalArgs.push([s, e]);
            };
            for (let k = cursor + 1; k < argLimit; k++) {
              const ch = text[k];
              if (inStr) {
                if (ch === '\\') k++;
                else if (ch === '"') inStr = false;
                continue;
              }
              if (ch === '\\') { k++; continue; }
              if (ch === '[') { bracketDepth++; continue; }
              if (ch === ']' && bracketDepth > 0) { bracketDepth--; continue; }
              if (bracketDepth > 0) continue;
              if (ch === '"') inStr = true;
              else if (ch === '(' || ch === '{') depth++;
              else if ((ch === ')' || ch === '}') && depth > 0) depth--;
              else if (ch === ',' && depth === 0) {
                collectArg(argStart, k);
                argStart = k + 1;
              }
            }
            collectArg(argStart, argLimit);
            // For #link("https://...", "label") with an explicit label, skip the URL destination arg;
            // for #link("https://...") without a label, Typst renders the URL visibly.
            const visibleArgs = name === 'link' && positionalArgs.length > 1 ? positionalArgs.slice(1) : positionalArgs;
            for (const [s, e] of visibleArgs) {
              if (text[s] === '[' && text[e - 1] === ']') {
                const inner = quoteSource(text.slice(s + 1, e - 1), start + s + 1, literalMath, file);
                normalized += inner.normalized;
                for (let k = 0; k < inner.letters.length; k++) {
                  letters.push(inner.letters[k]);
                  ends.push(inner.ends[k]);
                }
                hasMath ||= inner.hasMath;
                emitted ||= inner.normalized.length > 0;
              } else if (text[s] === '"' && text[e - 1] === '"' && e - s >= 2) {
                for (let k = s + 1; k < e - 1;) {
                  if (text[k] === '\\' && k + 1 < e - 1) {
                    const ch = String.fromCodePoint(text.codePointAt(k + 1)!);
                    appendNormalized(ch, k, 1 + ch.length);
                    k += 1 + ch.length;
                  } else {
                    const ch = String.fromCodePoint(text.codePointAt(k)!);
                    appendNormalized(ch, k, ch.length);
                    k += ch.length;
                  }
                }
                emitted = true;
              }
            }
            if (!emitted) {
              marker('\0', offset);
              ends[ends.length - 1] = start + close;
            }
            i = close;
            continue;
          }
        }
        if (/^(?:cite|ref)$/.test(name) && text[cursor] === '(') {
          marker(GENERATED, offset);
          i = groupEnd(cursor);
          ends[ends.length - 1] = start + i;
          continue;
        }
        if (text[cursor] === '(' || text[cursor] === '[') {
          marker('\0', offset);
          while (text[cursor] === '(' || text[cursor] === '[') cursor = groupEnd(cursor);
          i = cursor;
          ends[ends.length - 1] = start + i;
          continue;
        }
      }
    }
    const math = text[i] === '$' && text[i - 1] !== '$'
      ? text.slice(i).match(markdown ? /^\$(?!\$|\s)(?:\\[^\n]|[^$\\\n])+(?<!\s)\$(?!\d)/ : /^\$(?!\$)(?:\\[^\n]|[^$\\\n])+\$/)?.[0]
      : !markdown && !typst && text.startsWith('\\(', i) ? text.slice(i).match(/^\\\((?:\\(?!\))[^\n]|[^\\\n])*\\\)/)?.[0] : undefined;
    if (math) {
      hasMath = true;
      if (literalMath) {
        const delimiter = text[i] === '$' ? 1 : 2;
        const expression = quoteSource(math.slice(delimiter, -delimiter), start + i + delimiter, true, file);
        normalized += expression.normalized;
        for (let offset = 0; offset < expression.letters.length; offset++) {
          letters.push(expression.letters[offset]);
          ends.push(expression.ends[offset]);
        }
      } else {
        marker(GENERATED, i);
        ends[ends.length - 1] = start + i + math.length;
      }
      i += math.length;
      continue;
    }
    if (!markdown && !typst && text[i] === '\\') {
      const offset = i, command = text.slice(i).match(/^\\(?:[a-zA-Z@]+\*?|[^])/u)?.[0] || '\\';
      i += command.length;
      if (/^\\[%&#_$^~{} ,;:!\-\\]$/.test(command)) {
        if (command === '\\\\' && text[nextGroup(i)] === '[') i = groupEnd(nextGroup(i));
        continue;
      }
      if (/^\\(?:url|nolinkurl)$/.test(command) && text[nextGroup(i)] === '{') {
        const open = nextGroup(i), close = groupEnd(open);
        const innerEnd = text[close - 1] === '}' ? close - 1 : close;
        for (let k = open + 1; k < innerEnd;) {
          const ch = String.fromCodePoint(text.codePointAt(k)!);
          appendNormalized(ch, k, ch.length);
          k += ch.length;
        }
        i = close;
        continue;
      }
      if (/^\\(?:emph|textbf|textit|textrm|textsf|texttt|textsc|textsl|textup|textnormal|underline|mbox|hl|sout|uline|uwave|text|mathrm|mathbf|mathit|mathsf|mathtt|mathcal|mathbb|mathfrak|mathscr|boldsymbol|bm|operatorname|footnote)$/.test(command) && text[nextGroup(i)] === '{') continue;
      if (/^\\(?:part|chapter|section|subsection|subsubsection|paragraph|subparagraph|title|caption|href|textcolor|colorbox)\*?$/.test(command)) {
        let arg = nextGroup(i);
        if (text[arg] === '[') arg = nextGroup(groupEnd(arg));
        if (/^\\(?:href|textcolor|colorbox)$/.test(command) && text[arg] === '{') arg = nextGroup(groupEnd(arg));
        if (text[arg] === '{') { i = arg + 1; continue; }
      }
      const generated = /^\\(?:cite|citep|citet|parencite|textcite|autocite|footcite|fullcite|nocite|citeauthor|citeyear|citealp|citealt|ref|eqref|pageref|autoref|nameref|cref|Cref|vref|Vref|fref|Fref|SI|qty|num|ang|unit)\*?$/.test(command);
      const twoArgGenerated = /^\\(?:SI|qty)$/.test(command);
      marker(generated ? GENERATED : '\0', offset);
      let braces = 0;
      for (;;) {
        const next = nextGroup(i);
        if (text[next] !== '{' && text[next] !== '[') break;
        i = groupEnd(next);
        if (text[next] === '{') {
          braces++;
          if (generated && braces >= (twoArgGenerated ? 2 : 1)) break;
        }
      }
      ends[ends.length - 1] = start + i;
      continue;
    }
    const char = String.fromCodePoint(text.codePointAt(i)!);
    appendNormalized(char, i, char.length);
    i += char.length;
  }
  return { normalized, letters, ends, hasMath };
}

type QuoteRange = { low: number; high: number };

// Track reachable quote positions so generated spans can vary in length, and
// retain all possible source ranges for the same-line ambiguity check.
function generatedRanges(source: ReturnType<typeof quoteSource>, quote: string, onLine: (range: QuoteRange) => boolean) {
  const { normalized, letters, ends } = source;
  const candidates: (QuoteRange & { literal: number })[] = [];
  for (let start = 0; start < normalized.length; start++) {
    if (normalized[start] !== quote[0] && normalized[start] !== GENERATED) continue;
    let positions = [0], hasGenerated = false, literal = 0, best: typeof candidates = [];
    for (let end = start; end < normalized.length && positions.length; end++) {
      const token = normalized[end];
      if (token === '\0') break;
      if (token === GENERATED) {
        if (!onLine({ low: letters[start], high: ends[end] })) break;
        const first = positions[0] + Number(start === end);
        if (first >= quote.length) break;
        hasGenerated = true;
        // positions are sorted; this span can consume any suffix after the
        // earliest position, including a symbol with no normalized letters.
        positions = Array.from({ length: quote.length - first + 1 }, (_, i) => first + i);
      } else {
        literal++;
        positions = positions.filter(position => quote[position] === token).map(position => position + 1);
      }
      if (hasGenerated && literal >= 4 && positions.at(-1) === quote.length) {
        const range = { low: letters[start], high: ends[end], literal };
        if (!onLine(range)) continue;
        // Prefer a match that accounts for more of the PDF quote literally.
        // A citation in mid-sentence cannot swallow the remaining prose.
        if (literal > (best[0]?.literal ?? 0)) best = [];
        if (best.length < 2) best.push(range);
      }
    }
    candidates.push(...best);
  }
  const first = candidates.sort((a, b) => b.literal - a.literal)[0];
  if (!first) return [];
  const contains = (a: QuoteRange, b: QuoteRange) => a.low <= b.low && a.high >= b.high;
  // Extra literal text disambiguates alternatives at the same passage only.
  // It cannot choose between two different occurrences of the same quote.
  const other = candidates.find(range => (range.low !== first.low || range.high !== first.high)
    && (range.literal === first.literal || !(contains(first, range) || contains(range, first))));
  return other ? [first, other] : [first];
}

// Exact source offsets distinguish edits sharing one line and one PDF crop.
// Legacy rounds without these offsets retain their existing source association.
function sourceQuote(note: NoteSummary, unit: NoteUnit, proposed: boolean, inPdf: boolean, requireLocation = proposed): QuoteRange | 'ambiguous' | null | undefined {
  const context = proposed ? unit.new_context : unit.old_context;
  if (!unit.text_ops?.length || !context || !note.quote.trim()) return undefined;
  const quote = normalize(note.quote);
  if (!quote) return null;
  const { text, start } = context, source = quoteSource(text, start, false, unit.file);
  // Simple mathematics can reproduce the PDF selection literally, down to
  // an individual operand. Opaque commands still cannot supply a match.
  const { normalized, letters, ends } = (inPdf || MARKDOWN_FILE.test(unit.file)) && source.hasMath ? quoteSource(text, start, true, unit.file) : source;
  let occurrences: QuoteRange[] = [];
  for (let at = normalized.indexOf(quote); at >= 0; at = normalized.indexOf(quote, at + 1)) {
    occurrences.push({ low: letters[at], high: ends[at + quote.length - 1] });
  }
  const anchor = noteAnchor(note), from = proposed ? 3 : 1;
  const origin = unit.text_ops[0][from], line = proposed ? unit.new_start : unit.old_start;
  const places = (proposed || anchor.round === undefined) && line !== undefined && origin >= start && origin <= start + text.length
    ? anchor.sources.filter(place => place.file === unit.file) : [];
  const newlines = (a: number, b: number) => (text.slice(a - start, b - start).match(/\n/g) || []).length;
  const lineAt = (offset: number) => line! + (offset < origin ? -newlines(offset, origin) : newlines(origin, offset));
  if (occurrences.length > 1 || requireLocation) {
    // An earlier review's source lines only apply to its own revision.
    occurrences = occurrences.filter(({ low, high }) => places.some(place => Math.max(place.lines[0], lineAt(low)) <= Math.min(place.lines[1], lineAt(high - 1))));
  }
  if (inPdf && places.length && source.normalized.includes(GENERATED)) {
    const generated = generatedRanges(source, quote, ({ low, high }) => places.some(place => place.lines[0] <= lineAt(low) && lineAt(high - 1) <= place.lines[1]));
    occurrences.push(...generated.filter(range => !occurrences.some(exact => range.low <= exact.low && exact.high <= range.high)));
  }
  return occurrences.length > 1 ? 'ambiguous' : occurrences[0] ?? null;
}

const touchesQuote = ({ low, high }: QuoteRange, a: number, b: number) =>
  a === b ? low <= a && a <= high : a < high && b > low;

function normalizedIndex(text: string) {
  let normalized = '';
  const starts: number[] = [], ends: number[] = [];
  for (let i = 0; i < text.length;) {
    const char = String.fromCodePoint(text.codePointAt(i)!), part = normalize(char);
    normalized += part;
    for (let j = 0; j < part.length; j++) {
      starts.push(i);
      ends.push(i + char.length);
    }
    i += char.length;
  }
  return { normalized, starts, ends };
}

function unitProposedContext(unit: NoteUnit, fileUnits: NoteUnit[] = [unit], allowZeroWidth = false): { text: string; span: [number, number]; proposedStart: number } | null {
  if (unit.new_context && unit.text_ops?.length) {
    const first = unit.text_ops[0][3] - unit.new_context.start;
    const last = unit.text_ops.at(-1)![4] - unit.new_context.start;
    if (first >= 0 && (allowZeroWidth ? last >= first : last > first) && last <= unit.new_context.text.length) {
      return { text: unit.new_context.text, span: [first, last], proposedStart: unit.new_context.start };
    }
  }
  if (!unit.old_context || !unit.text_ops?.length || unit.truncated || (!allowZeroWidth && !unit.new_text)) return null;
  const { text: base, start } = unit.old_context, end = start + base.length;
  const spans = fileUnits
    .filter(other => other.text_ops?.length && !other.truncated)
    .map(other => ({ id: other.id, a: other.text_ops![0][1], b: other.text_ops!.at(-1)![2], text: other.new_text }))
    .filter(item => item.a >= start && item.b >= item.a && item.b <= end)
    .sort((p, q) => p.a - q.a || p.b - q.b);
  const nonOverlapping: typeof spans = [];
  for (const item of spans) {
    const prev = nonOverlapping.at(-1);
    if (prev && item.a < prev.b) {
      if (item.id === unit.id) return null;
      continue;
    }
    nonOverlapping.push(item);
  }
  let proposed = '', cursor = start, target: [number, number] | null = null;
  for (const item of nonOverlapping) {
    proposed += base.slice(cursor - start, item.a - start);
    const low = proposed.length;
    proposed += item.text;
    const high = proposed.length;
    if (item.id === unit.id) target = [low, high];
    cursor = item.b;
  }
  proposed += base.slice(cursor - start);
  return target && (allowZeroWidth ? target[1] >= target[0] : target[1] > target[0])
    ? { text: proposed, span: target, proposedStart: unit.text_ops[0][3] - target[0] }
    : null;
}

function unitOriginalContext(unit: NoteUnit): { text: string; span: [number, number]; baseStart: number } | null {
  if (!unit.old_context || !unit.text_ops?.length || !unit.old_text) return null;
  const first = unit.text_ops[0][1] - unit.old_context.start;
  const last = unit.text_ops.at(-1)![2] - unit.old_context.start;
  if (first >= 0 && last > first && last <= unit.old_context.text.length) {
    return { text: unit.old_context.text, span: [first, last], baseStart: unit.old_context.start };
  }
  return null;
}

type SnippetMatches = { ids: string[]; occurrences: Set<string>[] };

function rangesOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  if (aStart === aEnd) return bStart <= aStart && aStart <= bEnd;
  if (bStart === bEnd) return aStart <= bStart && bStart <= aEnd;
  return aStart < bEnd && aEnd > bStart;
}

function fuzzyBibKeysCompatible(declaredKeys: string[], trimmed: string, norm: string, matchedKeys: string[]): boolean {
  const keys = matchedKeys.filter(Boolean);
  if (declaredKeys.length > 0) {
    return declaredKeys.every(key => keys.includes(key));
  }
  return keys.every(key => {
    const normKey = normalize(key);
    return !normKey || !norm.includes(normKey) || trimmed.includes(key);
  });
}

function snippetOccurrences(
  units: NoteUnit[],
  snippet: string,
  side: 'new' | 'old',
  fileUnits: NoteUnit[] = units,
  span?: [number, number],
  allowReverse = true,
  fullFileText?: string,
): SnippetMatches {
  const trimmed = snippet.trim();
  if (!trimmed) return { ids: [], occurrences: [] };
  const validSpan = span && span[0] >= 0 && span[1] >= span[0] && span[1] <= trimmed.length ? span : undefined;
  const norm = normalize(trimmed);
  const normSpan = validSpan ? (() => {
    const sn = normalizedIndex(trimmed);
    let loIdx = sn.starts.findIndex(s => s >= validSpan[0]);
    if (loIdx < 0) loIdx = sn.normalized.length;
    let hiIdx = loIdx;
    while (hiIdx < sn.normalized.length && sn.starts[hiIdx] < validSpan[1]) hiIdx++;
    return [loIdx, hiIdx] as [number, number];
  })() : undefined;
  const direct = (unit: NoteUnit) => side === 'new' ? unit.new_text : unit.old_text;
  const candidateIds = new Set(units.filter(unit => Boolean(direct(unit))).map(unit => unit.id));
  if (!candidateIds.size) return { ids: [], occurrences: [] };
  const contextOf = (unit: NoteUnit): { text: string; span?: [number, number]; baseStart: number } | null => {
    if (side === 'new') {
      const ctx = unitProposedContext(unit, fileUnits, true);
      if (!ctx) return null;
      return { text: ctx.text, ...(candidateIds.has(unit.id) && ctx.span[1] > ctx.span[0] ? { span: ctx.span } : {}), baseStart: ctx.proposedStart };
    }
    const orig = unitOriginalContext(unit);
    if (orig) return { text: orig.text, ...(candidateIds.has(unit.id) ? { span: orig.span } : {}), baseStart: orig.baseStart };
    if (unit.old_context) return { text: unit.old_context.text, baseStart: unit.old_context.start };
    return null;
  };
  const contextGroups = new Map<string, { baseStart: number; text: string; members: { id: string; span: [number, number] }[] }>();
  const contextless: NoteUnit[] = [];
  if (fullFileText !== undefined) {
    // When the complete file blob is available, project both character-range (`text_ops`)
    // and line-based (`ops` / `new_start`, e.g. `.bib`) units onto it as a single
    // full-file group so distant unchanged duplicates still trigger ambiguity detection
    // and unique bibliography entry headers project cleanly onto their changed field.
    const lineOffsets = lineOffsetsOf(fullFileText);
    const members: { id: string; span: [number, number] }[] = [];
    let mappedAny = false;
    for (const unit of fileUnits) {
      if (!candidateIds.has(unit.id)) continue;
      const spans = unitSpansInFullFile(unit, fullFileText, side, lineOffsets);
      if (spans !== null) {
        for (const span of spans) {
          if (span[1] > span[0]) members.push({ id: unit.id, span });
        }
        mappedAny = true;
      } else {
        contextless.push(unit);
      }
    }
    if (mappedAny || fileUnits.some(unit => unitSpansInFullFile(unit, fullFileText, side, lineOffsets) !== null)) {
      contextGroups.set(`0\0${fullFileText}`, { baseStart: 0, text: fullFileText, members });
    }
  } else {
    for (const unit of fileUnits) {
      const ctx = contextOf(unit);
      if (!ctx) {
        if (candidateIds.has(unit.id)) contextless.push(unit);
        continue;
      }
      const key = `${ctx.baseStart}\0${ctx.text}`;
      let group = contextGroups.get(key);
      if (!group) { group = { baseStart: ctx.baseStart, text: ctx.text, members: [] }; contextGroups.set(key, group); }
      if (ctx.span) group.members.push({ id: unit.id, span: ctx.span });
    }
  }
  const file = units[0]?.file ?? fileUnits[0]?.file ?? '';
  const isBibSnippetFile = Boolean(file) && (
    units.some(isBibUnit)
    || fileUnits.some(isBibUnit)
    || (fullFileText !== undefined && isBibliographyFile(file, fullFileText))
  );
  const declaredBibKeys = isBibSnippetFile ? bibEntrySpans(file, trimmed).map(entry => entry.key).filter(Boolean) : [];
  const fuzzyBibKeysMatch = (matchedKeys: string[]): boolean =>
    !isBibSnippetFile || fuzzyBibKeysCompatible(declaredBibKeys, trimmed, norm, matchedKeys);
  const collectDirect = (fuzzy: boolean): SnippetMatches => {
    const byOccurrence = new Map<string, Set<string>>();
    const ensureOccurrence = (key: string) => {
      let set = byOccurrence.get(key);
      if (!set) { set = new Set(); byOccurrence.set(key, set); }
      return set;
    };
    for (const group of contextGroups.values()) {
      if (!fuzzy) {
        for (let at = group.text.indexOf(trimmed); at >= 0; at = group.text.indexOf(trimmed, at + 1)) {
          const lo = validSpan ? at + validSpan[0] : at;
          const hi = validSpan ? at + validSpan[1] : at + trimmed.length;
          // Record every occurrence in observed file context (even unchanged prose) so
          // reverted edits cannot disappear from ambiguity detection.
          const set = ensureOccurrence(`pos:${group.baseStart + lo}`);
          for (const member of group.members) {
            if (rangesOverlap(lo, hi, member.span[0], member.span[1])) set.add(member.id);
          }
        }
      } else if (norm.length >= 4) {
        const indexed = normalizedIndex(group.text);
        const groupBibEntries = isBibSnippetFile ? bibEntrySpans(file, group.text) : null;
        const groupLineOffsets = groupBibEntries?.length ? lineOffsetsOf(group.text) : null;
        for (let at = indexed.normalized.indexOf(norm); at >= 0; at = indexed.normalized.indexOf(norm, at + 1)) {
          const matchStart = indexed.starts[at], matchEnd = indexed.ends[at + norm.length - 1];
          if (groupBibEntries?.length) {
            if (!fuzzyBibKeysMatch(keysAtCharSpan(file, group.text, groupBibEntries, groupLineOffsets!, matchStart, matchEnd))) continue;
          } else if (isBibSnippetFile && declaredBibKeys.length > 0) {
            const slice = group.text.slice(matchStart, matchEnd);
            if (!declaredBibKeys.every(key => slice.includes(key))) continue;
          }
          let lo: number, hi: number;
          if (!normSpan) {
            lo = matchStart;
            hi = matchEnd;
          } else if (normSpan[1] > normSpan[0]) {
            lo = indexed.starts[at + normSpan[0]];
            hi = indexed.ends[at + normSpan[1] - 1];
          } else {
            lo = normSpan[0] > 0 ? indexed.ends[at + normSpan[0] - 1] : indexed.starts[at];
            hi = normSpan[0] < norm.length ? indexed.starts[at + normSpan[0]] : indexed.ends[at + norm.length - 1];
            if (hi < lo) hi = lo;
          }
          const set = ensureOccurrence(`pos:${group.baseStart + lo}`);
          for (const member of group.members) {
            if (rangesOverlap(lo, hi, member.span[0], member.span[1])) set.add(member.id);
          }
        }
      }
    }
    for (const unit of contextless) {
      const body = direct(unit);
      if (!fuzzy) {
        if (body.includes(trimmed)) ensureOccurrence(`unit:${unit.id}`).add(unit.id);
      } else if (norm.length >= 4 && normalize(body).includes(norm)) {
        if (isBibSnippetFile) {
          const unitKeys = bibEntrySpans(file, body).map(entry => entry.key);
          if (!fuzzyBibKeysMatch(unitKeys)) continue;
          if (!unitKeys.length && declaredBibKeys.length > 0 && !declaredBibKeys.every(key => body.includes(key))) continue;
        }
        ensureOccurrence(`unit:${unit.id}`).add(unit.id);
      }
    }
    const occurrences = [...byOccurrence.values()];
    const ids = [...new Set(occurrences.flatMap(set => [...set]))];
    return { ids, occurrences };
  };
  const exactDirect = collectDirect(false);
  if (exactDirect.ids.length || exactDirect.occurrences.length) return exactDirect;
  if (norm.length >= 4) {
    const normDirect = collectDirect(true);
    if (normDirect.ids.length || normDirect.occurrences.length) return normDirect;
  }
  if (!allowReverse) return { ids: [], occurrences: [] };
  const reverseContains = (haystack: string, needle: string, needleSpan?: [number, number]) => {
    for (let pos = haystack.indexOf(needle); pos >= 0; pos = haystack.indexOf(needle, pos + 1)) {
      if (!needleSpan || rangesOverlap(pos, pos + needle.length, needleSpan[0], needleSpan[1])) return true;
    }
    return false;
  };
  // Only fall back to reverse containment for non-bibliography context-less units when no direct match exists.
  // Bibliography field units lack entry headers and cannot verify entry identity under reverse containment.
  const reverseCandidates = contextless.filter(unit => !isBibUnit(unit));
  const exactReverse = reverseCandidates.filter(unit => {
    const body = direct(unit).trim();
    return body.length >= 6 && reverseContains(trimmed, body, validSpan);
  });
  if (exactReverse.length) {
    return { ids: exactReverse.map(u => u.id), occurrences: exactReverse.map(u => new Set([u.id])) };
  }
  if (norm.length < 4) return { ids: [], occurrences: [] };
  const normReverse = reverseCandidates.filter(unit => {
    const body = normalize(direct(unit));
    return body.length >= 8 && reverseContains(norm, body, normSpan);
  });
  return { ids: normReverse.map(u => u.id), occurrences: normReverse.map(u => new Set([u.id])) };
}

function isUnambiguousMatch(ids: string[], occurrences: Set<string>[]): boolean {
  if (!ids.length) return false;
  // Unambiguous only when the snippet appears at a single location across observed
  // file context (not multiple occurrences, even if another occurrence is unchanged prose).
  return occurrences.length === 1 && ids.every(id => occurrences[0].has(id));
}

/** Map a character range `[rStart, rEnd]` in `prevFile` back onto its pre-image in
 *  `baseFile` using `textEdits(baseFile, prevFile)` so reverting a pure Round 1
 *  insertion never claims an unrelated neighboring baseline edit or deletion. */
function mapPrevRangeToBase(baseFile: string, prevFile: string, rStart: number, rEnd: number): { spans: [number, number][]; insertPoints: number[] } {
  const spans: [number, number][] = [];
  const insertPoints: number[] = [];
  const ops = textEdits(baseFile, prevFile);
  let bo = 0, po = 0;
  const visit = (ba: number, bb: number, pa: number, pb: number, equal: boolean) => {
    if (rStart === rEnd) {
      if (pa <= rStart && rStart <= pb) {
        if (equal) insertPoints.push(ba + (rStart - pa));
        else if (ba < bb) spans.push([ba, bb]);
        else insertPoints.push(ba);
      }
      return;
    }
    if (pb <= rStart || pa >= rEnd) return;
    if (equal) {
      const lo = Math.max(rStart, pa), hi = Math.min(rEnd, pb);
      if (hi > lo) spans.push([ba + (lo - pa), ba + (hi - pa)]);
    } else if (ba < bb) {
      spans.push([ba, bb]);
    } else {
      insertPoints.push(ba);
    }
  };
  for (const [, ba, bb, pa, pb] of ops) {
    if (pa > po || ba > bo) visit(bo, ba, po, pa, true);
    visit(ba, bb, pa, pb, false);
    bo = bb;
    po = pb;
  }
  if (prevFile.length > po || baseFile.length > bo) visit(bo, baseFile.length, po, prevFile.length, true);
  return { spans, insertPoints };
}

/** Verify whether removing `[rStart, rEnd]` from a surviving bibliography entry `key`
 *  in `prevFile` corresponds to a real semantic field change between `baseFile` (`R0`)
 *  and `nextFile` (`R2`), using the shared engine bibliography parser. Works uniformly
 *  across value-only removals, single/multi-line BibTeX, and Hayagriva block/flow maps. */
function bibEntryRemovalDiffersFromBase(
  file: string,
  key: string,
  prevFile: string,
  prevEntries: BibEntrySpan[],
  prevLineOffsets: number[],
  removedSpans: [number, number][],
  baseEntry: BibEntry | undefined,
  prevEntry: BibEntry,
  nextEntry: BibEntry,
): boolean | null {
  const rStart = removedSpans[0]?.[0] ?? -1;
  const rEnd = removedSpans.at(-1)?.[1] ?? -1;
  if (rStart < 0 || rEnd <= rStart) return null;
  const entrySpan = prevEntries.find(e => e.key === key && prevLineOffsets[e.start] <= rEnd && prevLineOffsets[Math.min(e.end, prevLineOffsets.length - 1)] >= rStart)
    ?? prevEntries.find(e => e.key === key);
  if (!entrySpan) return null;
  let charStart = prevLineOffsets[entrySpan.start];
  let charEnd = prevLineOffsets[Math.min(entrySpan.end, prevLineOffsets.length - 1)];
  if (/\.bib$/i.test(file)) {
    const overlapping = prevEntries.filter(e => e.start < entrySpan.end && entrySpan.start < e.end);
    if (overlapping.length > 1) {
      const gStart = Math.min(...overlapping.map(e => e.start));
      const gEnd = Math.max(...overlapping.map(e => e.end));
      const exact = sameLineBibEntryRanges(prevFile, prevLineOffsets[gStart], prevLineOffsets[Math.min(gEnd, prevLineOffsets.length - 1)])
        .find(item => item.key === key && rEnd > item.start && rStart < item.end);
      if (exact) { charStart = exact.start; charEnd = exact.end; }
    }
  }
  const clipped = removedSpans
    .map(([a, b]): [number, number] => [Math.max(charStart, a), Math.min(charEnd, b)])
    .filter(([a, b]) => b > a);
  if (!clipped.length) return null;
  const fieldMapOf = (entry: BibEntry) => {
    const map = new Map<string, string>();
    for (const f of entry.fields) map.set(f.name.toLowerCase(), f.resolved || f.value);
    return map;
  };
  const applySpans = (probe: boolean): string => {
    let out = prevFile;
    for (let i = clipped.length - 1; i >= 0; i--) {
      const [a, b] = clipped[i];
      const rep = probe ? prevFile.slice(a, b).replace(/[\p{L}\p{N}_]+/gu, '__papilot_probe__') : '';
      out = out.slice(0, a) + rep + out.slice(b);
    }
    return out;
  };
  const parseMutated = (probe: boolean): BibEntry | null => {
    // Parse the full mutated file (not an isolated entry slice) so preceding BibTeX
    // `@string` macros remain in scope and resolve identically to `prevEntry`.
    const parsed = parseBibliography(applySpans(probe), file);
    return parsed.find(e => e.key === key && !e.error && e.lines[0] === prevEntry.lines[0])
      ?? parsed.find(e => e.key === key && !e.error)
      ?? null;
  };
  let mutated = parseMutated(false);
  if (!mutated) mutated = parseMutated(true);
  if (!mutated) return null;
  const prevMap = fieldMapOf(prevEntry), mutMap = fieldMapOf(mutated);
  const affected: string[] = [];
  for (const name of new Set([...prevMap.keys(), ...mutMap.keys()])) {
    if (prevMap.get(name) !== mutMap.get(name)) affected.push(name);
  }
  const typeChanged = prevEntry.type !== mutated.type;
  if (!affected.length && !typeChanged) return null;
  const nextMap = fieldMapOf(nextEntry);
  const baseMap = baseEntry ? fieldMapOf(baseEntry) : null;
  if (typeChanged && prevEntry.type !== nextEntry.type && (!baseEntry || baseEntry.type !== nextEntry.type)) return true;
  // Require every qualifying field to have actually changed during this turn
  // (`prev !== next`) AND (when present in baseline) still differ from baseline
  // (`base !== next`), so unchanged context in a removal snippet or surviving
  // fields cannot claim earlier edits.
  return affected.some(name =>
    prevMap.get(name) !== nextMap.get(name)
    && (!baseMap || baseMap.get(name) !== nextMap.get(name)));
}

/** Verify a `removed` snippet (or hash-verified worker `oldRange`) against the turn's
 *  actual input file (`prevFile`) and project the turn's diff (`prevFile -> nextFile`)
 *  onto cumulative review units in `pool`, preventing reverted edits from claiming an
 *  earlier pending deletion while preserving genuine Round 2+ deletions (both ordinary
 *  and worker-generated). */
function projectTurnRemoved(
  pool: NoteUnit[],
  file: string,
  snippet: string,
  prevFile: string,
  nextFile: string,
  verifiedRange?: [number, number],
  snippetSpan?: [number, number],
  unchangedUnitIds?: ReadonlySet<string>,
  baseFile?: string,
): SnippetMatches {
  const bib = !pool.some(unit => Boolean(unit.text_ops?.length)) && isBibliographyFile(file, prevFile, nextFile, baseFile);
  const prevEntries = bib ? bibEntrySpans(file, prevFile) : null;
  const prevLineOffsets = bib ? lineOffsetsOf(prevFile) : null;
  let rStart = -1, rEnd = -1;
  if (verifiedRange && verifiedRange[0] >= 0 && verifiedRange[1] >= verifiedRange[0] && verifiedRange[1] <= prevFile.length) {
    [rStart, rEnd] = verifiedRange;
  } else {
    const trimmed = snippet.trim();
    if (!trimmed) return { ids: [], occurrences: [] };
    const validSpan = snippetSpan && snippetSpan[0] >= 0 && snippetSpan[1] >= snippetSpan[0] && snippetSpan[1] <= trimmed.length ? snippetSpan : undefined;
    const first = prevFile.indexOf(trimmed);
    if (first >= 0) {
      if (prevFile.indexOf(trimmed, first + 1) >= 0) return { ids: [], occurrences: [] };
      rStart = validSpan ? first + validSpan[0] : first;
      rEnd = validSpan ? first + validSpan[1] : first + trimmed.length;
    } else {
      const norm = normalize(trimmed);
      if (norm.length < 4) return { ids: [], occurrences: [] };
      const indexed = normalizedIndex(prevFile);
      const declaredSnippetBibKeys = bib ? bibEntrySpans(file, trimmed).map(entry => entry.key).filter(Boolean) : [];
      const hits: [number, number][] = [];
      for (let at = indexed.normalized.indexOf(norm); at >= 0; at = indexed.normalized.indexOf(norm, at + 1)) {
        const ms = indexed.starts[at], me = indexed.ends[at + norm.length - 1];
        if (bib) {
          const matchedKeys = keysAtCharSpan(file, prevFile, prevEntries!, prevLineOffsets!, ms, me);
          if (!fuzzyBibKeysCompatible(declaredSnippetBibKeys, trimmed, norm, matchedKeys)) continue;
          if (!matchedKeys.length && declaredSnippetBibKeys.length > 0 && !declaredSnippetBibKeys.every(key => prevFile.slice(ms, me).includes(key))) continue;
        }
        hits.push([ms, me]);
        if (hits.length > 1) break;
      }
      if (hits.length !== 1) return { ids: [], occurrences: [] };
      [rStart, rEnd] = hits[0];
    }
  }
  const turnOps = bib ? bibDiffOps(file, prevFile, nextFile) : textEdits(prevFile, nextFile);
  const removedOps = turnOps.filter(([, a, b]) => a < b && rangesOverlap(a, b, rStart, rEnd));
  if (!removedOps.length) return { ids: [], occurrences: [] };
  const removedSpans: [number, number][] = removedOps
    .map(([, a, b]): [number, number] => [Math.max(rStart, a), Math.min(rEnd, b)])
    .filter(([a, b]) => b > a);
  if (!removedSpans.length) return { ids: [], occurrences: [] };
  const removedTexts = removedSpans.map(([a, b]) => prevFile.slice(a, b).trim()).filter(Boolean);
  const nextLineOffsets = lineOffsetsOf(nextFile);
  const baseLineOffsets = baseFile !== undefined ? lineOffsetsOf(baseFile) : null;
  const nextEntries = bib ? bibEntrySpans(file, nextFile) : null;
  const baseEntries = bib && baseFile !== undefined ? bibEntrySpans(file, baseFile) : null;
  const declaredKeys = bib
    ? [...new Set(removedSpans.flatMap(([a, b]) => keysAtCharSpan(file, prevFile, prevEntries!, prevLineOffsets!, a, b)))]
    : [];
  const nextEntryKeys = bib ? new Set(nextEntries!.map(entry => entry.key).filter(Boolean)) : null;
  const nonBibBaseMap = !bib && baseFile !== undefined ? mapPrevRangeToBase(baseFile, prevFile, rStart, rEnd) : null;
  const baseLineCount = bib && baseFile !== undefined ? splitLines(baseFile).length : 0;
  const nextLineCount = bib ? splitLines(nextFile).length : 0;
  let parsedMemo: { base: Map<string, BibEntry[]>; prev: Map<string, BibEntry[]>; next: Map<string, BibEntry[]> } | null = null;
  const getParsed = () => {
    if (!parsedMemo) {
      parsedMemo = {
        base: baseFile !== undefined ? bibParsedByKey(file, baseFile) : new Map(),
        prev: bibParsedByKey(file, prevFile),
        next: bibParsedByKey(file, nextFile),
      };
    }
    return parsedMemo;
  };
  let basePrevEqualSpans: [number, number][] | null = null;
  const overlapsBaselineEqual = (ra: number, rb: number): boolean => {
    if (baseFile === undefined) return false;
    if (!basePrevEqualSpans) {
      basePrevEqualSpans = [];
      let po = 0;
      for (const [, , , pa, pb] of bibDiffOps(file, baseFile, prevFile)) {
        if (pa > po) basePrevEqualSpans.push([po, pa]);
        po = pb;
      }
      if (prevFile.length > po) basePrevEqualSpans.push([po, prevFile.length]);
    }
    return basePrevEqualSpans.some(([ea, eb]) => {
      const lo = Math.max(ra, ea), hi = Math.min(rb, eb);
      return hi > lo && /\S/u.test(prevFile.slice(lo, hi));
    });
  };
  const hitSet = new Set<string>();
  for (const unit of pool) {
    const spans = unitSpanEntriesInFullFile(unit, nextFile, 'new', nextLineOffsets, true);
    if (!spans?.length) continue;
    const unitUnchangedFromPrev = Boolean(unchangedUnitIds?.has(unit.id));
    const matchesPos = spans.some(({ start: s, end: e, tag }) => removedOps.some(([, a, b, x, y]) => {
      if (x === y) {
        if (unit.whole_file && unit.new_text === '' && nextFile === '' && s === 0 && e === 0 && x === 0) return true;
        if (unitUnchangedFromPrev) return false;
        if (s === e) return s === x;
        if (s <= x && x <= e) {
          // Zero-width deletion inside or on the boundary of a non-empty span:
          // pure insertions allow trimming, while bibliography replacements require
          // the deleted range in `prevFile` to have removed surviving non-whitespace
          // baseline text (preventing reverted Round 1 words inside or adjacent to a
          // rename from claiming it while preserving punctuation & baseline deletions).
          if (!bib || tag === 'insert') return true;
          return overlapsBaselineEqual(Math.max(rStart, a), Math.min(rEnd, b));
        }
        return false;
      }
      return rangesOverlap(x, y, s, e);
    }));
    if (!matchesPos) continue;
    if (bib) {
      const oldParts = baseFile !== undefined
        ? (unitSpansInFullFile(unit, baseFile, 'old', baseLineOffsets!, true)?.map(([oa, ob]) => baseFile.slice(oa, ob)) ?? [unit.old_text])
        : [unit.old_text];
      const oldEntryKeys = (() => {
        if (baseEntries !== null) {
          const oldLineSpan = unit.whole_file ? [0, baseLineCount] as [number, number] : unitOldLineSpan(unit);
          if (oldLineSpan) return new Set(keysInEntries(baseEntries, oldLineSpan[0], oldLineSpan[1]).filter(Boolean));
        }
        return new Set(oldParts.flatMap(part => bibEntrySpans(file, part).map(entry => entry.key)).filter(Boolean));
      })();
      const newEntryKeys = (() => {
        const newLineSpan = unit.whole_file ? [0, nextLineCount] as [number, number] : unitNewLineSpan(unit);
        if (newLineSpan) return new Set(keysInEntries(nextEntries!, newLineSpan[0], newLineSpan[1]).filter(Boolean));
        return new Set<string>();
      })();
      let bibMatch = false;
      if (declaredKeys.length > 0 && !declaredKeys.some(key => oldEntryKeys.has(key))) {
        // Trimming a continuing Round 1 bibliography insertion (whose key survives in
        // this unit's proposed text) keeps its link only when the removed span touches
        // a field/type that actually changed during this turn.
        if (!unitUnchangedFromPrev && declaredKeys.some(key => newEntryKeys.has(key))) {
          const parsed = getParsed();
          let decided: boolean | null = null;
          let hadValidEntries = false;
          for (const key of declaredKeys) {
            if (!newEntryKeys.has(key)) continue;
            const pEntry = parsed.prev.get(key)?.[0];
            const nEntry = parsed.next.get(key)?.[0];
            if (!pEntry || !nEntry) continue;
            if (!pEntry.error && !nEntry.error) hadValidEntries = true;
            const differs = bibEntryRemovalDiffersFromBase(
              file, key, prevFile, prevEntries!, prevLineOffsets!, removedSpans, undefined, pEntry, nEntry,
            );
            if (differs === true) { decided = true; break; }
            if (differs === false) decided = false;
          }
          bibMatch = decided !== null ? decided : !hadValidEntries;
        }
      } else if (declaredKeys.length > 0 && declaredKeys.some(key => oldEntryKeys.has(key) && !nextEntryKeys!.has(key))) {
        bibMatch = true;
      } else if (declaredKeys.length > 0 && baseFile !== undefined) {
        // Entry exists in both baseline and nextFile: use the shared parser to determine
        // which semantic field(s) `removedSpans` actually removes and verify at least one
        // changed during this turn AND still differs from baseline.
        const parsed = getParsed()!;
        let decided: boolean | null = null;
        let hadValidEntries = false;
        for (const key of declaredKeys) {
          if (!oldEntryKeys.has(key)) continue;
          const bEntry = parsed.base.get(key)?.[0];
          const pEntry = parsed.prev.get(key)?.[0];
          const nEntry = parsed.next.get(key)?.[0];
          if (!bEntry || !pEntry || !nEntry) continue;
          if (!bEntry.error && !pEntry.error && !nEntry.error) hadValidEntries = true;
          const differs = bibEntryRemovalDiffersFromBase(
            file, key, prevFile, prevEntries!, prevLineOffsets!, removedSpans, bEntry, pEntry, nEntry,
          );
          if (differs === true) { decided = true; break; }
          if (differs === false) decided = false;
        }
        if (decided !== null) {
          bibMatch = decided;
        } else if (!hadValidEntries) {
          bibMatch = Boolean(removedTexts.length && removedTexts.some(frag => oldParts.some(part => part.includes(frag))));
        }
      } else {
        bibMatch = Boolean(removedTexts.length && removedTexts.some(frag => oldParts.some(part => part.includes(frag))));
      }
      if (!bibMatch) continue;
    } else if (nonBibBaseMap) {
      const unitOldSpans = unitSpansInFullFile(unit, baseFile!, 'old', baseLineOffsets!);
      if (unitOldSpans?.length) {
        let nonBibMatch = false;
        if (nonBibBaseMap.spans.length > 0) {
          nonBibMatch = nonBibBaseMap.spans.some(([ba, bb]) =>
            unitOldSpans.some(([oa, ob]) => oa < ob && bb > oa && ba < ob));
        } else if (nonBibBaseMap.insertPoints.length > 0) {
          // A range strictly inside a pure Round 1 insertion can only match a
          // cumulative pure insertion at that same baseline point (never a
          // neighboring baseline replacement or deletion).
          nonBibMatch = !unitUnchangedFromPrev && Boolean(unit.new_text) && unitOldSpans.some(([oa, ob]) =>
            oa === ob && nonBibBaseMap.insertPoints.includes(oa));
        }
        if (!nonBibMatch) continue;
      }
    }
    hitSet.add(unit.id);
  }
  return hitSet.size ? { ids: [...hitSet], occurrences: [hitSet] } : { ids: [], occurrences: [] };
}

/** Verify a Round 2+ `text` declaration against the turn's actual diff
 *  (`prevFile -> nextFile`), clamping the matched snippet strictly to spans that
 *  actually changed during this turn (`x < y`) before overlapping cumulative review
 *  units — preventing unchanged Round 1 context inside a Round 2+ `text` snippet
 *  (e.g. `year={2021}, volume={1}` when only `volume` was restored) from claiming
 *  an earlier surviving edit. */
function projectTurnAdded(
  pool: NoteUnit[],
  file: string,
  snippet: string,
  prevFile: string,
  nextFile: string,
  snippetSpan?: [number, number],
): SnippetMatches {
  const trimmed = snippet.trim();
  if (!trimmed) return { ids: [], occurrences: [] };
  const validSpan = snippetSpan && snippetSpan[0] >= 0 && snippetSpan[1] >= snippetSpan[0] && snippetSpan[1] <= trimmed.length ? snippetSpan : undefined;
  const bib = !pool.some(unit => Boolean(unit.text_ops?.length)) && isBibliographyFile(file, prevFile, nextFile);
  const nextLineOffsets = lineOffsetsOf(nextFile);
  const nextEntries = bib ? bibEntrySpans(file, nextFile) : null;
  let mStart = -1, mEnd = -1;
  const first = nextFile.indexOf(trimmed);
  if (first >= 0) {
    if (nextFile.indexOf(trimmed, first + 1) >= 0) return { ids: [], occurrences: [] };
    mStart = validSpan ? first + validSpan[0] : first;
    mEnd = validSpan ? first + validSpan[1] : first + trimmed.length;
  } else {
    const norm = normalize(trimmed);
    if (norm.length < 4) return { ids: [], occurrences: [] };
    const indexed = normalizedIndex(nextFile);
    const declaredBibKeys = bib ? bibEntrySpans(file, trimmed).map(entry => entry.key).filter(Boolean) : [];
    const hits: [number, number][] = [];
    for (let at = indexed.normalized.indexOf(norm); at >= 0; at = indexed.normalized.indexOf(norm, at + 1)) {
      const ms = indexed.starts[at], me = indexed.ends[at + norm.length - 1];
      if (bib) {
        const matchedKeys = keysAtCharSpan(file, nextFile, nextEntries!, nextLineOffsets, ms, me);
        if (!fuzzyBibKeysCompatible(declaredBibKeys, trimmed, norm, matchedKeys)) continue;
        if (!matchedKeys.length && declaredBibKeys.length > 0 && !declaredBibKeys.every(key => nextFile.slice(ms, me).includes(key))) continue;
      }
      hits.push([ms, me]);
      if (hits.length > 1) break;
    }
    if (hits.length !== 1) return { ids: [], occurrences: [] };
    [mStart, mEnd] = hits[0];
  }
  const turnOps = bib ? bibDiffOps(file, prevFile, nextFile) : textEdits(prevFile, nextFile);
  const addedSpans: [number, number][] = turnOps
    .filter(([, , , x, y]) => x < y && rangesOverlap(x, y, mStart, mEnd))
    .map(([, , , x, y]): [number, number] => [Math.max(mStart, x), Math.min(mEnd, y)])
    .filter(([x, y]) => y > x);
  if (!addedSpans.length) return { ids: [], occurrences: [] };
  const hitSet = new Set<string>();
  for (const unit of pool) {
    const spans = unitSpansInFullFile(unit, nextFile, 'new', nextLineOffsets, true);
    if (!spans?.length) continue;
    if (spans.some(([s, e]) => e > s && addedSpans.some(([ax, ay]) => rangesOverlap(ax, ay, s, e)))) {
      hitSet.add(unit.id);
    }
  }
  return hitSet.size ? { ids: [...hitSet], occurrences: [hitSet] } : { ids: [], occurrences: [] };
}

export interface DeclaredEditTurnContext {
  baselineFiles?: ReadonlyMap<string, string>;
  turnInputFiles?: ReadonlyMap<string, string>;
  shiftedInputFiles?: ReadonlySet<string>;
  unchangedUnitIds?: ReadonlySet<string>;
  unreadableProposedFiles?: ReadonlySet<string>;
  unreadableBaselineFiles?: ReadonlySet<string>;
}

export function matchDeclaredEdits(
  edits: DeclaredNoteLinkEdit[] | undefined,
  detail: NoteRound,
  proposedFiles?: ReadonlyMap<string, string>,
  turnContext?: DeclaredEditTurnContext,
): Set<string> {
  const matched = new Set<string>();
  if (!edits?.length) return matched;
  const changed = detail.units.filter(isChangedUnit);
  for (const edit of edits) {
    const inFile = changed.filter(unit => unit.file === edit.file);
    if (!inFile.length) continue;
    const baseFileText = turnContext?.baselineFiles?.get(edit.file);
    // Require a valid, positively matched baseline hash whenever applying `oldRange`
    // (or trusting worker-generated `removed` text) so neither missing/malformed hashes,
    // shifted text baselines, nor context-less `.bib` baselines can mis-attribute edits.
    const hasMatchingBaseHash = Boolean(edit.baseHash && (
      inFile.some(unit => unit.old_context?.source_hash === edit.baseHash)
      || (baseFileText !== undefined && createHash('sha256').update(baseFileText, 'utf8').digest('hex') === edit.baseHash)
    ));
    const inputShifted = !edit.baseHash && Boolean(turnContext?.shiftedInputFiles?.has(edit.file));
    const canUseBaselineRemoved = (!edit.baseHash && !inputShifted) || hasMatchingBaseHash;
    let pool = inFile;
    const usedOldRange = Boolean(edit.oldRange && hasMatchingBaseHash && inFile.some(unit => unit.text_ops?.length));
    if (usedOldRange) {
      const [ra, rb] = edit.oldRange!;
      pool = inFile.filter(unit => unit.text_ops?.some(([, a, b]) =>
        ra === rb ? (a <= ra && ra <= b) : a === b ? (a >= ra && a <= rb) : (b > ra && a < rb)));
      if (!pool.length) continue;
    }
    const allowReverse = !edit.baseHash;
    const fullFileText = proposedFiles?.get(edit.file);
    const unreadableProposed = Boolean(turnContext?.unreadableProposedFiles?.has(edit.file));
    const unreadableBaseline = Boolean(turnContext?.unreadableBaselineFiles?.has(edit.file));
    const turnPrev = turnContext?.turnInputFiles?.get(edit.file);
    let rawNew: SnippetMatches = { ids: [], occurrences: [] };
    if (edit.text && !unreadableProposed) {
      if (inputShifted && fullFileText !== undefined) {
        if (turnPrev !== undefined) {
          rawNew = projectTurnAdded(pool, edit.file, edit.text, turnPrev, fullFileText, edit.textSpan);
        }
      } else {
        rawNew = snippetOccurrences(pool, edit.text, 'new', inFile, edit.textSpan, allowReverse, fullFileText);
      }
    }
    let rawOld: SnippetMatches = { ids: [], occurrences: [] };
    if (edit.removed) {
      if (canUseBaselineRemoved) {
        if (!unreadableBaseline) {
          rawOld = snippetOccurrences(pool, edit.removed, 'old', inFile, edit.removedSpan, allowReverse, baseFileText);
        }
      } else {
        if (turnPrev !== undefined && fullFileText !== undefined && !unreadableProposed && !unreadableBaseline) {
          if (edit.baseHash) {
            // Worker deletion whose baseHash matches the verified turn input file:
            // project its exact range/snippet through the turn diff onto cumulative units.
            if (createHash('sha256').update(turnPrev, 'utf8').digest('hex') === edit.baseHash) {
              rawOld = projectTurnRemoved(pool, edit.file, edit.removed, turnPrev, fullFileText, edit.oldRange, edit.removedSpan, turnContext?.unchangedUnitIds, baseFileText);
            }
          } else if (inputShifted) {
            rawOld = projectTurnRemoved(pool, edit.file, edit.removed, turnPrev, fullFileText, undefined, undefined, turnContext?.unchangedUnitIds, baseFileText);
          }
        }
      }
    }
    let picked: string[] = [];
    if (rawNew.ids.length && rawOld.ids.length) {
      const oldSet = new Set(rawOld.ids);
      const both = rawNew.ids.filter(id => oldSet.has(id));
      const noUnchangedHits = rawNew.occurrences.every(occ => occ.size > 0) && rawOld.occurrences.every(occ => occ.size > 0);
      if (both.length && (usedOldRange || (both.length === 1 && noUnchangedHits) || isUnambiguousMatch(both, rawNew.occurrences) || isUnambiguousMatch(both, rawOld.occurrences))) {
        picked = both;
      }
    } else if (rawNew.ids.length) {
      if (usedOldRange || isUnambiguousMatch(rawNew.ids, rawNew.occurrences)) picked = rawNew.ids;
    } else if (rawOld.ids.length) {
      if (usedOldRange || isUnambiguousMatch(rawOld.ids, rawOld.occurrences)) picked = rawOld.ids;
    } else if (usedOldRange && !unreadableProposed && !unreadableBaseline) {
      // Two workers editing the same line can alter each other's expanded context,
      // while exact same-baseline oldRange already pinned the unit(s). Restrict
      // corroboration to the declared changed sub-span, never unchanged context.
      const rawTextTrim = edit.text?.trim() || '';
      const textCore = rawTextTrim
        ? (edit.textSpan ? rawTextTrim.slice(edit.textSpan[0], edit.textSpan[1]).trim() : rawTextTrim)
        : '';
      const rawRemTrim = edit.removed?.trim() || '';
      const remCore = rawRemTrim
        ? (edit.removedSpan ? rawRemTrim.slice(edit.removedSpan[0], edit.removedSpan[1]).trim() : rawRemTrim)
        : '';
      picked = pool.filter(unit => {
        const n = unit.new_text.trim(), o = unit.old_text.trim();
        return Boolean((textCore && n && (textCore.includes(n) || n.includes(textCore))) || (remCore && o && (remCore.includes(o) || o.includes(remCore))));
      }).map(unit => unit.id);
    }
    for (const id of picked) matched.add(id);
  }
  for (const unit of changed) {
    if (unit.formattingFor && matched.has(unit.formattingFor)) matched.add(unit.id);
  }
  return matched;
}

// A minimal diff can align a moved word with the wrong occurrence. When that
// crosses a unit boundary, project against the unchanged source between units
// instead. Only a unique placement of every unchanged gap is safe to use.
function projectPreparedSource(source: string, candidate: string, units: NoteRound['units']) {
  const ranges = units.map(unit => ({ unit, start: unit.text_ops![0][3], end: unit.text_ops![0][4] })).sort((a, b) => a.start - b.start);
  if (!ranges.length) throw new Error('The option changes source outside this note.');
  const prefix = source.slice(0, ranges[0].start), suffix = source.slice(ranges.at(-1)!.end);
  if (!candidate.startsWith(prefix) || !candidate.endsWith(suffix) || candidate.length < prefix.length + suffix.length)
    throw new Error('The option changes source outside this note.');
  const body = candidate.slice(prefix.length, candidate.length - suffix.length);
  const gaps = ranges.slice(1).map((range, i) => source.slice(ranges[i].end, range.start));
  const positions: number[] = [];
  let cursor = 0;
  for (const gap of gaps) {
    const at = body.indexOf(gap, cursor);
    if (at < 0) throw new Error('The option changes source outside this note.');
    positions.push(at); cursor = at + gap.length;
  }
  cursor = body.length;
  for (let i = gaps.length - 1; i >= 0; i--) {
    const at = body.lastIndexOf(gaps[i], cursor - gaps[i].length);
    if (at !== positions[i]) throw new Error('The option source is missing or ambiguous.');
    cursor = at;
  }
  return ranges.map(({ unit }, i) => ({ unit: unit.id, text: body.slice(i ? positions[i - 1] + gaps[i - 1].length : 0, i < gaps.length ? positions[i] : body.length) }));
}

// Resolve source patches to the units linked to this note. Context may
// identify a patch, and when an independent cross-model alternative varies a
// few unchanged words immediately before/after a unit (without touching any
// other unit in the round), absorb that margin into `before`/`after` so the
// alternative can still be previewed and accepted cleanly.
export function preparedOptionEdits(option: PreparedNoteOptions['options'][number], units: NoteRound['units'], files: ReadonlyMap<string, string>, allUnits: NoteRound['units'] = units, allowSpanExpansion = Boolean(option.meta)) {
  const changes = new Map<string, { start: number; end: number; text: string }[]>();
  for (const unit of units) {
    const op = unit.text_ops?.length === 1 && unit.text_ops[0], source = files.get(unit.file);
    if (!op || source === undefined || op[3] < 0 || op[4] < op[3] || op[4] > source.length || source.slice(op[3], op[4]) !== unit.new_text)
      throw new Error('The option source is missing or ambiguous.');
  }
  for (const patch of option.edits) {
    const source = files.get(patch.file);
    if (source === undefined) throw new Error('The option targets an unrelated source file.');
    // The agent read the file on disk, which may differ from the round's Git text in line endings.
    const { find, replace, at: places } = eolMatch(source, patch.find, patch.replace), at = places[0];
    if (places.length !== 1) throw new Error('The option source is missing or ambiguous.');
    for (const [, i, j, x, y] of textEdits(find, replace)) {
      const start = at + i, end = at + j;
      const edits = changes.get(patch.file) || [];
      if (edits.some(edit => start <= edit.end && edit.start <= end)) throw new Error('The option has overlapping patches.');
      edits.push({ start, end, text: replace.slice(x, y) });
      changes.set(patch.file, edits);
    }
  }
  const result = new Map<string, { text: string; before?: number; after?: number }>(units.map(unit => [unit.id, { text: unit.new_text }]));
  for (const [file, edits] of changes) {
    const source = files.get(file)!, ranges = units.filter(unit => unit.file === file).sort((a, b) => a.text_ops![0][3] - b.text_ops![0][3]);
    if (ranges.some((unit, i) => i && ranges[i - 1].text_ops![0][4] > unit.text_ops![0][3])) throw new Error('The option source is missing or ambiguous.');
    edits.sort((a, b) => b.start - a.start);
    const owners = edits.map(edit => ranges.filter(unit => unit.text_ops![0][3] <= edit.start && edit.end <= unit.text_ops![0][4]));
    if (owners.every(matches => matches.length === 1)) {
      edits.forEach((edit, i) => {
        const unit = owners[i][0], offset = unit.text_ops![0][3], entry = result.get(unit.id)!;
        entry.text = entry.text.slice(0, edit.start - offset) + edit.text + entry.text.slice(edit.end - offset);
      });
    } else {
      const candidate = edits.reduce((text, edit) => text.slice(0, edit.start) + edit.text + text.slice(edit.end), source);
      try {
        for (const edit of projectPreparedSource(source, candidate, ranges)) result.set(edit.unit, { text: edit.text });
      } catch (error) {
        // Cross-model race alternatives (marked with option.meta or explicit
        // opt-in) can vary boundaries immediately outside one or more linked
        // units' minimal diff spans. Expand into unchanged same-paragraph text
        // only when all changes stay strictly clear of every other unit.
        if (!allowSpanExpansion || !ranges.length) throw error;
        const first = ranges[0], last = ranges.at(-1)!;
        const firstOldStart = first.text_ops![0][1], firstStart = first.text_ops![0][3];
        const lastEnd = last.text_ops![0][4];
        const minStart = Math.min(firstStart, ...edits.map(edit => edit.start));
        const maxEnd = Math.max(lastEnd, ...edits.map(edit => edit.end));
        if (/\n\s*\n/.test(source.slice(minStart, firstStart)) || /\n\s*\n/.test(source.slice(lastEnd, maxEnd))) {
          throw new Error('The option changes source outside this note.');
        }
        const rangeIds = new Set(ranges.map(unit => unit.id));
        const others = allUnits.filter(other => other.file === file && !rangeIds.has(other.id));
        const collides = others.some(other => other.whole_file || !other.text_ops?.length || other.text_ops.some(([, , , ox, oy]) => ox < maxEnd && minStart < oy));
        if (collides) throw new Error('The option changes source outside this note.');
        const beforeFirst = firstStart - minStart;
        if (beforeFirst > firstOldStart || beforeFirst > 20000 || maxEnd - lastEnd > 20000) throw new Error('The option changes source outside this note.');
        const expanded = edits.reduce((text, edit) => text.slice(0, edit.start - minStart) + edit.text + text.slice(edit.end - minStart), source.slice(minStart, maxEnd));
        if (expanded.length > 20000) throw new Error('The option changes source outside this note.');
        if (ranges.length === 1) {
          const after = maxEnd - lastEnd;
          result.set(first.id, { text: expanded, ...(beforeFirst ? { before: beforeFirst } : {}), ...(after ? { after } : {}) });
        } else {
          // Partition [minStart, maxEnd) across the linked units as adjacent
          // non-overlapping spans so optionCandidate and review.accept apply them cleanly.
          for (let idx = 0; idx < ranges.length; idx++) {
            const unit = ranges[idx], [, , , uStart, uEnd] = unit.text_ops![0];
            const spanStart = idx === 0 ? minStart : uStart;
            const spanEnd = idx + 1 < ranges.length ? ranges[idx + 1].text_ops![0][3] : maxEnd;
            const before = uStart - spanStart, after = spanEnd - uEnd;
            if (before < 0 || after < 0 || before > 20000 || after > 20000) throw new Error('The option changes source outside this note.');
            result.set(unit.id, {
              text: idx === 0 ? expanded : '',
              ...(before ? { before } : {}),
              ...(after ? { after } : {}),
            });
          }
        }
      }
    }
  }
  return units.map(unit => ({ unit: unit.id, ...result.get(unit.id)! }));
}

/** Verify that `find -> replace` can project cleanly onto `matchedSpans` (same invariant
 *  as `projectPreparedSource`) without modifying unchanged text outside the matched units. */
function canProjectFind(find: string, replace: string, matchedSpans: [number, number][]): boolean {
  if (!matchedSpans.length) return false;
  for (let i = 1; i < matchedSpans.length; i++) {
    if (matchedSpans[i - 1][1] > matchedSpans[i][0]) return false;
  }
  const firstStart = Math.max(0, matchedSpans[0][0]);
  const lastEnd = Math.min(find.length, matchedSpans.at(-1)![1]);
  const prefix = find.slice(0, firstStart), suffix = find.slice(lastEnd);
  if (!replace.startsWith(prefix) || !replace.endsWith(suffix) || replace.length < prefix.length + suffix.length) return false;
  const body = replace.slice(prefix.length, replace.length - suffix.length);
  const gaps = matchedSpans.slice(1).map((span, i) => find.slice(matchedSpans[i][1], span[0]));
  const positions: number[] = [];
  let cursor = 0;
  for (const gap of gaps) {
    const at = body.indexOf(gap, cursor);
    if (at < 0) return false;
    positions.push(at); cursor = at + gap.length;
  }
  cursor = body.length;
  for (let i = gaps.length - 1; i >= 0; i--) {
    const at = body.lastIndexOf(gaps[i], cursor - gaps[i].length);
    if (at !== positions[i]) return false;
    cursor = at;
  }
  return true;
}

/** Mirror `parseNoteOptions` final-save checks so an option that saving will discard
 *  (e.g. a projected unit edit exceeding 20,000 characters, invalid metadata, or a
 *  no-op identical to the proposal) cannot expand note membership. */
function validProjectedOption(
  option: PreparedNoteOptions['options'][number],
  projected: { unit: string; text: string; before?: number; after?: number }[],
  units: NoteRound['units'],
): boolean {
  if (typeof option.label !== 'string' || !option.label.trim() || option.label.length > 80) return false;
  if (typeof option.reason !== 'string' || !option.reason.trim() || option.reason.length > 180 || option.reason.includes('\0')) return false;
  if (projected.length !== units.length) return false;
  const byId = new Map(units.map(unit => [unit.id, unit]));
  const validSpan = (n: number | undefined) => n === undefined || (Number.isInteger(n) && n >= 0 && n <= 20000);
  let differs = false;
  for (const edit of projected) {
    if (typeof edit.text !== 'string' || edit.text.includes('\0') || edit.text.length > 20000 || !validSpan(edit.before) || !validSpan(edit.after)) return false;
    const unit = byId.get(edit.unit);
    if (!unit) return false;
    if (Boolean(edit.before || edit.after) || edit.text !== unit.new_text) differs = true;
  }
  return differs;
}

/** Match prepared note option edits by locating the complete `find` string uniquely
 *  in the proposed source and projecting only the varied offsets onto units, skipping
 *  any option that modifies text outside its matched units or fails `preparedOptionEdits`
 *  / `parseNoteOptions` validation (exact file paths, unique `find` including no-ops,
 *  projected length limits, and full-file checks when `proposedFiles` is available). */
export function matchOptionEdits(
  options: PreparedNoteOptions[] | undefined,
  noteNumber: number,
  detail: NoteRound,
  existingIds?: ReadonlySet<string>,
  proposedFiles?: ReadonlyMap<string, string>,
  unreadableFiles?: ReadonlySet<string>,
): Set<string> {
  const matched = new Set<string>();
  const entry = options?.find(item => item.note === noteNumber);
  if (!entry?.options?.length) return matched;
  const changed = detail.units.filter(isChangedUnit);
  const changedById = new Map(changed.map(unit => [unit.id, unit]));
  for (const option of entry.options) {
    if (!option.edits?.length) continue;
    if (typeof option.label !== 'string' || !option.label.trim() || option.label.length > 80) continue;
    if (typeof option.reason !== 'string' || !option.reason.trim() || option.reason.length > 180 || option.reason.includes('\0')) continue;
    const optionMatched = new Set<string>();
    const allowSpanExpansion = Boolean(option.meta);
    const filePatches = new Map<string, [number, number][]>();
    const excerptDeltaByUnit = new Map<string, number>();
    let optionValid = true;
    for (const edit of option.edits) {
      // Match `preparedOptionEdits` exact file-path lookup (do not normalize `./` prefixes).
      const file = typeof edit.file === 'string' ? edit.file : '';
      const given = typeof edit.find === 'string' ? edit.find : '';
      const proposed = typeof edit.replace === 'string' ? edit.replace : '';
      if (!file || !given.trim() || proposed.includes('\0')) { optionValid = false; break; }
      if (unreadableFiles?.has(file)) { optionValid = false; break; }
      const inFile = changed.filter(unit => unit.file === file);
      if (!inFile.length) { optionValid = false; break; }
      const fullSource = proposedFiles?.get(file);
      // The agent read the file on disk, which may differ from the round's Git
      // text in line endings: the file and each excerpt are matched with eolMatch,
      // and `find`, `replace` and `diffs` are those of the single match.
      let find = given, replace = proposed, diffs = textEdits(find, replace);
      const use = (match: { find: string; replace: string }) => { ({ find, replace } = match); diffs = textEdits(find, replace); };
      if (fullSource !== undefined) {
        const matched = eolMatch(fullSource, given, proposed);
        if (matched.at.length !== 1) { optionValid = false; break; }
        use(matched);
        const at = matched.at[0];
        if (!diffs.length) continue;
        const unitHits: string[] = [];
        for (const unit of inFile) {
          if (!isOptionEligibleUnit(unit)) continue;
          const op = unit.text_ops![0];
          if (op[3] < 0 || op[4] < op[3] || op[4] > fullSource.length || fullSource.slice(op[3], op[4]) !== unit.new_text) continue;
          if (diffs.some(([, a, b]) => rangesOverlap(at + a, at + b, op[3], op[4]))) unitHits.push(unit.id);
        }
        if (!unitHits.length) { optionValid = false; break; }
        for (const id of unitHits) optionMatched.add(id);
        continue;
      }
      const contextGroups = new Map<string, { proposedStart: number; text: string; members: { id: string; span: [number, number] }[] }>();
      const contextless: NoteUnit[] = [];
      for (const unit of inFile) {
        const ctx = unitProposedContext(unit, inFile, true);
        if (!ctx) { contextless.push(unit); continue; }
        const key = `${ctx.proposedStart}\0${ctx.text}`;
        let group = contextGroups.get(key);
        if (!group) { group = { proposedStart: ctx.proposedStart, text: ctx.text, members: [] }; contextGroups.set(key, group); }
        group.members.push({ id: unit.id, span: ctx.span });
      }
      // Deduplicate occurrences across overlapping bounded source excerpts by exact proposed file offset.
      const hitsByFilePos = new Map<number, { members: { id: string; span: [number, number] }[]; pos: number }[]>();
      let hit: { find: string; replace: string } | undefined;
      for (const group of contextGroups.values()) {
        const matched = eolMatch(group.text, given, proposed);
        for (const pos of matched.at) {
          const filePos = group.proposedStart + pos;
          let list = hitsByFilePos.get(filePos);
          if (!list) { list = []; hitsByFilePos.set(filePos, list); }
          list.push({ members: group.members, pos });
          hit ??= matched;
          if (hitsByFilePos.size > 1) break;
        }
        if (hitsByFilePos.size > 1) break;
      }
      if (hitsByFilePos.size === 1) {
        use(hit!);
        // Validate unique `find` even for no-op patches (`find === replace`), matching `preparedOptionEdits`.
        if (!diffs.length) continue;
        const [[filePos, occurrences]] = [...hitsByFilePos.entries()];
        const seenPatches = filePatches.get(file) || [];
        let overlapPatch = false;
        for (const [, a, b] of diffs) {
          const absStart = filePos + a, absEnd = filePos + b;
          if (seenPatches.some(([ps, pe]) => absStart <= pe && ps <= absEnd)) { overlapPatch = true; break; }
          seenPatches.push([absStart, absEnd]);
        }
        if (overlapPatch) { optionValid = false; break; }
        filePatches.set(file, seenPatches);
        const relMembers = new Map<string, [number, number]>();
        for (const { members, pos } of occurrences) {
          for (const member of members) {
            if (!relMembers.has(member.id)) relMembers.set(member.id, [member.span[0] - pos, member.span[1] - pos]);
          }
        }
        const editMatched: [string, [number, number]][] = [];
        for (const [id, span] of relMembers) {
          if (diffs.some(([, a, b]) => rangesOverlap(a, b, span[0], span[1]))) editMatched.push([id, span]);
        }
        if (!editMatched.length) { optionValid = false; break; }
        const matchedSpans = editMatched.map(([, span]) => span).sort((p, q) => p[0] - q[0] || p[1] - q[1]);
        const allContained = diffs.every(([, a, b]) => matchedSpans.some(([s, e]) => s <= a && b <= e));
        if (!allContained && !canProjectFind(find, replace, matchedSpans)) {
          if (!allowSpanExpansion) { optionValid = false; break; }
          const firstStart = matchedSpans[0][0], lastEnd = matchedSpans.at(-1)![1];
          const minStart = Math.min(firstStart, ...diffs.map(([, a]) => a));
          const maxEnd = Math.max(lastEnd, ...diffs.map(([, , b]) => b));
          const crossesPara = /\n\s*\n/.test(find.slice(Math.max(0, minStart), Math.max(0, firstStart)))
            || /\n\s*\n/.test(find.slice(Math.min(find.length, lastEnd), Math.min(find.length, maxEnd)));
          const editMatchedIds = new Set(editMatched.map(([id]) => id));
          const collides = [...relMembers.entries()].some(([id, [ox, oy]]) => !editMatchedIds.has(id) && rangesOverlap(minStart, maxEnd, ox, oy));
          if (crossesPara || collides) { optionValid = false; break; }
        }
        for (const [id, span] of editMatched) {
          optionMatched.add(id);
          let delta = excerptDeltaByUnit.get(id) ?? 0;
          for (const [, a, b, x, y] of diffs) {
            if (rangesOverlap(a, b, span[0], span[1])) delta += (y - x) - (b - a);
          }
          excerptDeltaByUnit.set(id, delta);
        }
        continue;
      }
      if (hitsByFilePos.size === 0 && contextless.length) {
        const directHits = contextless.filter(unit => eolMatch(unit.new_text, given, proposed).at.length === 1);
        if (directHits.length === 1) {
          use(eolMatch(directHits[0].new_text, given, proposed));
          if (diffs.length) optionMatched.add(directHits[0].id);
          continue;
        }
      }
      optionValid = false;
      break;
    }
    if (!optionValid || !optionMatched.size) continue;
    if (existingIds?.size && ![...optionMatched].some(id => existingIds.has(id))) continue;
    const candidateIds = existingIds?.size ? new Set([...existingIds, ...optionMatched]) : optionMatched;
    const candidateUnits = changed.filter(unit => candidateIds.has(unit.id));
    const candidateFileSet = new Set(candidateUnits.map(unit => unit.file));
    // Every patch (including no-op `find === replace` patches) must target a file
    // belonging to the candidate units — matching `savePreparedNoteOptions`, which
    // only loads files from `context.units`.
    if (!option.edits.every(edit => typeof edit.file === 'string' && candidateFileSet.has(edit.file))) continue;
    // When full proposed source blobs are available, run the exact `preparedOptionEdits`
    // + `parseNoteOptions` final-save checks on the candidate units' file set so no
    // unprojectable or oversized (>20,000 char) option can ever expand note membership.
    if (!candidateUnits.every(isOptionEligibleUnit)) continue;
    if (unreadableFiles?.size && [...candidateFileSet].some(file => unreadableFiles.has(file))) continue;
    let validatedWithFullFiles = false;
    if (proposedFiles?.size) {
      const candidateFiles = new Map<string, string>();
      for (const file of candidateFileSet) {
        const content = proposedFiles.get(file);
        if (content !== undefined) candidateFiles.set(file, content);
      }
      if (candidateFiles.size === candidateFileSet.size) {
        try {
          const projected = preparedOptionEdits(option, candidateUnits, candidateFiles, changed);
          if (!validProjectedOption(option, projected, candidateUnits)) continue;
          validatedWithFullFiles = true;
        } catch {
          continue;
        }
      }
    }
    if (!validatedWithFullFiles) {
      let oversized = false;
      for (const [id, delta] of excerptDeltaByUnit) {
        const unit = changedById.get(id);
        if (unit && unit.new_text.length + delta > 20000) { oversized = true; break; }
      }
      if (oversized) continue;
    }
    if (existingIds?.size) {
      for (const id of optionMatched) {
        if (!existingIds.has(id)) matched.add(id);
      }
    } else {
      for (const id of optionMatched) matched.add(id);
    }
  }
  for (const unit of changed) {
    if (unit.formattingFor && matched.has(unit.formattingFor)) matched.add(unit.id);
  }
  return matched;
}

const unitState = (ids: string[], decisions: Record<string, string>): NoteChange['state'] => {
  const states = new Set(ids.map(id => decisions[id] || 'pending'));
  const state = states.size === 1 ? [...states][0] : 'mixed';
  return (['accepted', 'rejected', 'commented', 'mixed'].includes(state) ? state : 'pending') as NoteChange['state'];
};

const uniqueHashes = (detail: NoteRound) => {
  const hashes = new Map<string, string | null>();
  for (const { id, hash } of detail.units) if (hash) hashes.set(hash, hashes.has(hash) ? null : id);
  return hashes;
};

export function matchNoteChanges(
  note: NoteSummary,
  detail: NoteRound,
  decisions: Record<string, string>,
  continued?: Set<string>,
  declaredEdits?: DeclaredNoteLinkEdit[],
  proposedFiles?: ReadonlyMap<string, string>,
  turnContext?: DeclaredEditTurnContext,
): NoteChange[] {
  const anchor = noteAnchor(note), quote = normalize(note.quote);
  const units = new Map(detail.units.map(unit => [unit.id, unit]));
  const blocks = changeBlocks(detail);
  let ambiguousSource = false;
  const matches = blocks.flatMap<NoteChange>((block, stop) => {
    const known = (block.units || []).map(id => units.get(id)).filter((unit): unit is NoteUnit => Boolean(unit) && isChangedUnit(unit!));
    // Manuscript positions refer to the source before this revision. Review
    // selections refer to an older proposal, so prefer their actual PDF text.
    const source = anchor.round === undefined ? known.filter(unit => anchor.sources.some(place => place.file === unit.file && Math.max(place.lines[0], unit.old_start) <= Math.min(place.lines[1], unit.old_end))) : [];
    const sameFiles = anchor.sources.length ? known.filter(unit => anchor.sources.some(place => place.file === unit.file)) : known;
    const inPdf = Boolean(quote) && renderedQuote(block.before, quote);
    const textMatches = quote.length >= 4 && sameFiles.length && (inPdf || sameFiles.some(unit => normalize(unit.old_text).includes(quote)));
    // Region notes can lack text; their location is the remaining evidence.
    const region = !quote && anchor.round !== undefined ? sameFiles.filter(unit => anchor.sources.some(place => place.file === unit.file && Math.max(place.lines[0], unit.old_start) <= Math.min(place.lines[1], unit.old_end))) : [];
    const candidates = source.length ? source : textMatches ? sameFiles : region;
    const matched = continued ? known.filter(unit => continued.has(unit.id)) : candidates.filter(unit => {
      const range = sourceQuote(note, unit, false, inPdf, Boolean(source.length));
      if (range === 'ambiguous') { ambiguousSource ||= source.length > 0; return false; }
      // Older rounds lack exact offsets and retain their source association.
      return range === undefined || Boolean(range && unit.text_ops!.some(([, a, b]) => touchesQuote(range, a, b)));
    });
    // The engine verifies these as invisible wrapping of the same paragraph.
    // A note decision includes its formatting so no empty pending card remains.
    const matchedIds = new Set(matched.map(unit => unit.id));
    matched.push(...known.filter(unit => unit.formattingFor && matchedIds.has(unit.formattingFor) && !matchedIds.has(unit.id)));
    if (!matched.length) return [];
    const ids = matched.map(unit => unit.id);
    return [{ round: detail.round, stop, units: ids, state: unitState(ids, decisions), match: continued || source.length || region.length ? 'source' : 'quote' }];
  });
  // A short word needs a unique location. This also covers titles and macros:
  // SyncTeX may point at their use while the changed definition lives elsewhere.
  const heuristic = ambiguousSource || matches.some(match => match.match === 'source') || (quote.length < 8 && matches.filter(match => match.match === 'quote').length > 1)
    ? matches.filter(match => match.match === 'source') : matches;
  if (!declaredEdits?.length) return heuristic;
  const declaredIds = matchDeclaredEdits(declaredEdits, detail, proposedFiles, turnContext);
  if (!declaredIds.size) return heuristic;
  const byStop = new Map(heuristic.map(change => [change.stop, change]));
  const combined: NoteChange[] = [];
  blocks.forEach((block, stop) => {
    const existing = byStop.get(stop);
    const knownIds = (block.units || []).filter(id => units.has(id) && isChangedUnit(units.get(id)!));
    const declaredInBlock = knownIds.filter(id => declaredIds.has(id));
    if (!existing && !declaredInBlock.length) return;
    const merged = existing ? [...new Set([...existing.units, ...declaredInBlock])] : declaredInBlock;
    combined.push({
      round: detail.round,
      stop,
      units: merged,
      state: unitState(merged, decisions),
      match: existing ? existing.match : 'agent',
    });
  });
  return combined;
}

/** Verify that two units sharing a unique version hash refer to the same source
 *  location. Uses the engine's translated `continued_ranges` when the baseline
 *  changed, and exact original offsets when the baseline file has not changed. */
export function sameCarriedUnit(
  previous: NoteRound['units'][number],
  next: NoteRound['units'][number],
  sameBase = false,
  translatedAvailable = false,
): boolean {
  if (previous.file !== next.file) return false;
  if (previous.continued_ranges?.length && next.text_ops?.length) {
    return previous.continued_ranges.length === next.text_ops.length
      && previous.continued_ranges.every(([a, b], i) => next.text_ops![i][1] === a && next.text_ops![i][2] === b);
  }
  if (translatedAvailable && previous.text_ops?.length && next.text_ops?.length && !previous.continued_ranges) {
    return false;
  }
  const sameSource = sameBase || Boolean(previous.old_context?.source_hash && previous.old_context.source_hash === next.old_context?.source_hash);
  if (!sameSource) return true;
  if (previous.text_ops?.length && next.text_ops?.length) {
    return previous.text_ops.length === next.text_ops.length
      && previous.text_ops.every((op, i) => op[1] === next.text_ops![i][1] && op[2] === next.text_ops![i][2]);
  }
  return previous.old_start === next.old_start && previous.old_end === next.old_end;
}

export function sameFragment(previous: NoteRound['units'][number], next: NoteRound['units'][number], sameBase = false) {
  if (previous.file !== next.file || previous.old_text !== next.old_text) return false;
  const sameSource = sameBase || Boolean(previous.old_context?.source_hash && previous.old_context.source_hash === next.old_context?.source_hash);
  if (sameSource && previous.text_ops && next.text_ops) return previous.text_ops.length === next.text_ops.length && previous.text_ops.every((op, index) => op[1] === next.text_ops![index][1] && op[2] === next.text_ops![index][2]);
  if (!previous.old_context || !next.old_context || !previous.text_ops || !next.text_ops) return true;
  const surroundings = (unit: NoteRound['units'][number]) => {
    const { text, start } = unit.old_context!, [, a, b] = unit.text_ops![0];
    return [normalize(text.slice(Math.max(0, a - start - 32), a - start)).slice(-12), normalize(text.slice(b - start, b - start + 32)).slice(0, 12)];
  };
  const before = surroundings(previous), after = surroundings(next);
  return before.some((text, i) => text.length >= 8 && text === after[i]);
}

// A round's detail is the largest read here (about 0.6 MB for a thesis
// chapter), and opening a review asks for every note's options and previews
// at once, each of which read it, often twice. A rendered round no longer
// changes, so its detail is shared for a short while; one still rendering is
// always read afresh.
const ROUND_REUSE = 30000;
const rounds = new Map<string, { at: number; detail: Promise<NoteRound> }>();
export function readRound(client: ReviewClient, task: Pick<Task, 'name'>, round: number, proposedFor?: number): Promise<NoteRound> {
  const route = `${taskRoute(task.name)}/rounds/${round}${proposedFor ? '?proposedFor=' + proposedFor : ''}`;
  const key = client.url + route, now = Date.now(), kept = rounds.get(key);
  if (kept && now - kept.at < ROUND_REUSE) return kept.detail;
  for (const [old, entry] of rounds) if (now - entry.at >= ROUND_REUSE) rounds.delete(old);
  const detail = client.get<NoteRound>(route);
  rounds.set(key, { at: now, detail });
  // Only a finished rendering is shared; a failed read is never kept.
  detail.then(value => { if (!value || (value as { rendering?: string }).rendering) rounds.delete(key); }, () => rounds.delete(key));
  return detail;
}

// Translate selected text that still exists in the new baseline. Ranges that
// were replaced in the meantime need the separate pending-proposal match.
function translatedQuote({ low, high }: QuoteRange, edits: Op[]) {
  const ranges: QuoteRange[] = [];
  let start = low, shift = 0;
  for (const [, a, b, , end] of edits) {
    if (a >= high) break;
    if (start < a) ranges.push({ low: start + shift, high: a + shift });
    start = Math.max(start, b);
    shift = end - b;
  }
  if (start < high) ranges.push({ low: start + shift, high: high + shift });
  return ranges;
}

function continuedProposal(note: NoteSummary, previous: NoteRound, detail: NoteRound): Set<string> | undefined {
  const quote = normalize(note.quote), previousBlocks = changeBlocks(previous);
  const files = new Set(noteAnchor(note).sources.map(place => place.file));
  let ambiguous = false;
  const selected = previous.units.flatMap(unit => {
    if (!files.has(unit.file) || !unit.new_context) return [];
    const range = sourceQuote(note, unit, true, previousBlocks.some(block => block.units?.includes(unit.id) && renderedQuote(block.after, quote)));
    if (range === 'ambiguous') { ambiguous = true; return []; }
    return range ? [{ unit, range }] : [];
  });
  if (ambiguous) return new Set();
  if (!selected.length) return undefined;
  // A resolved proposal is the reference. The same words elsewhere in the
  // latest baseline cannot substitute for that location.
  const continued = new Set<string>();
  for (const { unit, range } of selected) {
    const edits = previous.proposal_edits?.[unit.file];
    const accepted = edits ? translatedQuote(range, edits) : [];
    const inFile = detail.units.filter(next => unit.file === next.file && next.text_ops?.length);
    for (const next of inFile) {
      if (next.text_ops!.some(([, a, b]) => accepted.some(range => touchesQuote(range, a, b)))) continued.add(next.id);
    }
    if (!unit.text_ops!.some(([, , , a, b]) => touchesQuote(range, a, b))) continue;
    const pending = inFile.filter(next => {
      const ranges = unit.continued_ranges;
      return next.old_text === unit.old_text && next.new_text !== unit.new_text
        && ranges?.length === next.text_ops!.length && ranges.every(([a, b], i) => next.text_ops![i][1] === a && next.text_ops![i][2] === b);
    });
    if (pending.length === 1) continued.add(pending[0].id);
  }
  return continued;
}

/** Read a Git blob at `<commit>:<file>`, distinguishing confirmed path absence
 *  (`""`) from Git or buffer read failures (`null`) via `ls-tree`. */
function createGitBlobReader(worktree: string): (commit: string, file: string) => Promise<string | null> {
  const blobs = new Map<string, Promise<string | null>>();
  const isBlobAbsent = async (commit: string, file: string): Promise<boolean> => {
    try {
      const { stdout } = await execFileAsync('git', ['-C', worktree, 'ls-tree', '--name-only', `${commit}^{commit}`, '--', file]);
      return stdout.trim().length === 0;
    } catch {
      return false;
    }
  };
  return (commit: string, file: string): Promise<string | null> => {
    const key = `${commit}\0${file}`;
    if (!blobs.has(key)) {
      blobs.set(key, execFileAsync('git', ['-C', worktree, 'cat-file', 'blob', `${commit}:${file}`], { maxBuffer: 8 * 1024 * 1024 })
        .then(({ stdout }) => stdout, async () => (await isBlobAbsent(commit, file)) ? '' : null));
    }
    return blobs.get(key)!;
  };
}

export async function taskNoteResults(task: Task, items: TimelineItem[], runs: Run[], client: ReviewClient): Promise<NoteResult[]> {
  const byId = new Map(runs.map(run => [run.id, run]));
  const results: NoteResult[] = items.filter(item => item.type === 'user').flatMap(item => (item.meta?.notes || readNotesInstructions(item.text) || []).map((note, index) => {
    const run = byId.get(item.id), origin = noteAnchor(note).round || 0;
    // Older runs predate recorded round IDs. Only their finished review is a
    // fallback; a queued follow-up must never point at an earlier proposal.
    const legacy = (!run || run.status === 'completed') && !['running', 'queued', 'building', 'waiting_input'].includes(task.status) && (task.review?.round || 0) > origin;
    const round = run?.noteRounds?.[index] ?? (run?.reviewRound !== undefined ? run.reviewRound || null : legacy ? task.review?.round || null : null);
    return { key: `${item.id}:${index}`, itemId: item.id, index, note, round, state: round ? 'unmatched' : run?.reviewRound === null ? 'unmatched' : 'waiting', changes: [] } as NoteResult;
  }));
  const contexts = new Map<number, Promise<{ detail: NoteRound; decisions: Record<string, string>; variants: Record<string, string>; variantSpans: Record<string, [number, number]> }>>();
  const readProposedBlob = createGitBlobReader(task.worktree);
  const read = (round: number) => {
    if (!contexts.has(round)) contexts.set(round, Promise.all([
      readRound(client, task, round),
      client.get<{ decisions: Record<string, string>; variants?: Record<string, string>; variantSpans?: Record<string, [number, number]> }>(`${taskRoute(task.name)}/state?round=${round}`),
    ]).then(([detail, state]) => {
      if (detail.round !== round || !Array.isArray(detail.units) || !Array.isArray(detail.sections) || !Array.isArray(detail.loose) || !state.decisions) throw new Error('The review could not be loaded. Try again.');
      return { detail, decisions: state.decisions, variants: state.variants || {}, variantSpans: state.variantSpans || {} };
    }));
    return contexts.get(round)!;
  };
  await Promise.all(results.map(async result => {
    if (!result.round) return;
    const origin = result.round, { detail, decisions } = await read(origin);
    const anchor = noteAnchor(result.note);
    let continued: Set<string> | undefined;
    if (anchor.round && anchor.round < origin && anchor.sources.length && result.note.quote.trim()
      && !result.note.where.split(' · ').some(part => part === 'Before' || part === 'Paper as decided' || part === 'Unchanged text')) {
      const previous = await readRound(client, task, anchor.round, origin);
      continued = continuedProposal(result.note, previous, detail);
    }
    const run = byId.get(result.itemId);
    const explicitEdits = run?.noteLinks?.find(entry => entry.note === result.index + 1)?.edits;
    const noteEntry = run?.noteOptions?.find(entry => entry.note === result.index + 1);
    const canReadAfterBlobs = Boolean(task.worktree && detail.after && /^[a-f0-9]{40,64}$/.test(detail.after));
    const canReadBeforeBlobs = Boolean(task.worktree && detail.before && /^[a-f0-9]{40,64}$/.test(detail.before));
    const roundFiles = new Set(detail.units.filter(isChangedUnit).map(unit => unit.file));
    let proposedFiles: Map<string, string> | undefined;
    const unreadableProposedFiles = new Set<string>();
    const unreadableBaselineFiles = new Set<string>();
    let turnContext: DeclaredEditTurnContext | undefined;
    if (canReadAfterBlobs && (explicitEdits?.length || noteEntry?.options?.length)) {
      const needed = new Set<string>();
      for (const edit of explicitEdits || []) {
        if (typeof edit.file === 'string' && roundFiles.has(edit.file)) needed.add(edit.file);
      }
      for (const option of noteEntry?.options || []) {
        for (const edit of option.edits || []) {
          if (typeof edit.file === 'string' && roundFiles.has(edit.file)) needed.add(edit.file);
        }
      }
      if (needed.size) {
        const loaded = new Map<string, string>();
        await Promise.all([...needed].map(async file => {
          const content = await readProposedBlob(detail.after!, file);
          if (content !== null) loaded.set(file, content);
          else unreadableProposedFiles.add(file);
        }));
        if (loaded.size) proposedFiles = loaded;
      }
    }
    const removedFiles = new Set((explicitEdits ?? []).filter(edit => Boolean(edit.removed) && roundFiles.has(edit.file)).map(edit => edit.file));
    const ordinaryShiftedTextFiles = new Set(origin > 1
      ? (explicitEdits ?? []).filter(edit => Boolean(edit.text) && !edit.baseHash && roundFiles.has(edit.file)).map(edit => edit.file)
      : []);
    const turnFiles = new Set([...removedFiles, ...ordinaryShiftedTextFiles]);
    if (turnFiles.size) {
      const ordinaryTurnFiles = new Set([
        ...(explicitEdits ?? []).filter(edit => Boolean(edit.removed) && !edit.baseHash && roundFiles.has(edit.file)).map(edit => edit.file),
        ...ordinaryShiftedTextFiles,
      ]);
      const baselineFiles = new Map<string, string>();
      if (canReadBeforeBlobs) {
        await Promise.all([...turnFiles].map(async file => {
          const content = await readProposedBlob(detail.before!, file);
          if (content !== null) baselineFiles.set(file, content);
          else unreadableBaselineFiles.add(file);
        }));
      }
      const turnInputFiles = new Map<string, string>();
      const shiftedInputFiles = new Set<string>();
      const unchangedUnitIds = new Set<string>();
      if (origin > 1 && turnFiles.size) {
        let prevRoundData: { detail: NoteRound; decisions: Record<string, string>; variants: Record<string, string>; variantSpans: Record<string, [number, number]> } | null = null;
        try { prevRoundData = await read(origin - 1); } catch { prevRoundData = null; }
        const prevDetail = prevRoundData?.detail ?? null;
        const prevDecisions = prevRoundData?.decisions ?? {};
        const prevVariants = prevRoundData?.variants ?? {};
        const prevVariantSpans = prevRoundData?.variantSpans ?? {};
        const canReadPrevAfter = Boolean(task.worktree && prevDetail?.after && /^[a-f0-9]{40,64}$/.test(prevDetail.after));
        const canReadPrevBefore = Boolean(task.worktree && prevDetail?.before && /^[a-f0-9]{40,64}$/.test(prevDetail.before));
        if (removedFiles.size && prevDetail && prevDetail.round === origin - 1 && Array.isArray(prevDetail.units)) {
          // Verify strict 1-to-1 location-verified correspondence before marking a
          // cumulative unit unchanged from the prior round so repeated deletions on
          // the same line or newly duplicated paragraphs are never suppressed.
          const prevPending = prevDetail.units.filter(p => removedFiles.has(p.file) && (prevDecisions[p.id] || 'pending') === 'pending');
          const nextCandidates = detail.units.filter(u => removedFiles.has(u.file));
          const pairs: { prevId: string; nextId: string }[] = [];
          for (const unit of nextCandidates) {
            for (const prev of prevPending) {
              if (prev.file !== unit.file || prev.old_text !== unit.old_text || prev.new_text !== unit.new_text) continue;
              if (prev.hash && unit.hash && prev.hash !== unit.hash) continue;
              const verified = await verifyCarriedLocation(
                client, task, readProposedBlob, origin - 1, prevDetail.before, prev, origin, detail.before, unit,
              );
              if (verified) pairs.push({ prevId: prev.id, nextId: unit.id });
            }
          }
          const prevCounts = new Map<string, number>();
          const nextCounts = new Map<string, number>();
          for (const { prevId, nextId } of pairs) {
            prevCounts.set(prevId, (prevCounts.get(prevId) ?? 0) + 1);
            nextCounts.set(nextId, (nextCounts.get(nextId) ?? 0) + 1);
          }
          for (const { prevId, nextId } of pairs) {
            if (prevCounts.get(prevId) === 1 && nextCounts.get(nextId) === 1) unchangedUnitIds.add(nextId);
          }
        }
        await Promise.all([...turnFiles].map(async file => {
          const isOrdinary = ordinaryTurnFiles.has(file);
          if (!prevDetail || prevDetail.round !== origin - 1 || !Array.isArray(prevDetail.units)) {
            if (isOrdinary) shiftedInputFiles.add(file);
            return;
          }
          const prevUnitsInFile = prevDetail.units.filter(u => u.file === file);
          const hasRejected = prevUnitsInFile.some(u => prevDecisions[u.id] === 'rejected');
          const hasAcceptedVariant = prevUnitsInFile.some(u =>
            prevDecisions[u.id] === 'accepted' && (prevVariants[u.id] !== undefined || prevVariantSpans[u.id] !== undefined));
          if (!hasRejected && !hasAcceptedVariant && prevDetail.after && detail.before && prevDetail.after === detail.before) {
            const baseBlob = baselineFiles.get(file);
            if (baseBlob !== undefined) turnInputFiles.set(file, baseBlob);
            return;
          }
          if (canReadPrevAfter) {
            const prevAfterBlob = await readProposedBlob(prevDetail.after!, file);
            let turnInput = prevAfterBlob;
            if (prevAfterBlob !== null && (hasRejected || hasAcceptedVariant)) {
              const prevBaseBlob = canReadPrevBefore ? await readProposedBlob(prevDetail.before!, file) : null;
              turnInput = reconstructTurnInput(prevBaseBlob, prevAfterBlob, prevUnitsInFile, prevDecisions, prevVariants, prevVariantSpans);
            }
            const baseBlob = baselineFiles.get(file);
            if (turnInput !== null && baseBlob !== undefined && turnInput === baseBlob) {
              turnInputFiles.set(file, turnInput);
              return;
            }
            if (isOrdinary) shiftedInputFiles.add(file);
            if (turnInput !== null) turnInputFiles.set(file, turnInput);
            return;
          }
          if (isOrdinary && ((prevDetail.after && detail.before && prevDetail.after !== detail.before) || prevUnitsInFile.length > 0)) {
            shiftedInputFiles.add(file);
          }
        }));
      }
      if (baselineFiles.size || turnInputFiles.size || shiftedInputFiles.size || unchangedUnitIds.size) {
        turnContext = {
          ...(baselineFiles.size ? { baselineFiles } : {}),
          ...(turnInputFiles.size ? { turnInputFiles } : {}),
          ...(shiftedInputFiles.size ? { shiftedInputFiles } : {}),
          ...(unchangedUnitIds.size ? { unchangedUnitIds } : {}),
        };
      }
    }
    if (unreadableProposedFiles.size || unreadableBaselineFiles.size) {
      turnContext = {
        ...turnContext,
        ...(unreadableProposedFiles.size ? { unreadableProposedFiles } : {}),
        ...(unreadableBaselineFiles.size ? { unreadableBaselineFiles } : {}),
      };
    }
    result.changes = matchNoteChanges(result.note, detail, decisions, continued, explicitEdits, proposedFiles, turnContext);
    // Merge verified varied-span projections from prepared note options so companion edits
    // (such as pure deletions alongside a matched replacement) stay linked with the note.
    if (run?.noteOptions?.length) {
      const existingIds = new Set(result.changes.flatMap(change => change.units));
      if (canReadAfterBlobs && noteEntry?.options?.length && existingIds.size) {
        const unitById = new Map(detail.units.map(unit => [unit.id, unit]));
        const extra = [...new Set([...existingIds].map(id => unitById.get(id)?.file).filter((f): f is string => typeof f === 'string' && f.length > 0 && !proposedFiles?.has(f) && !unreadableProposedFiles.has(f)))];
        if (extra.length) {
          const loaded = proposedFiles ?? new Map<string, string>();
          await Promise.all(extra.map(async file => {
            const content = await readProposedBlob(detail.after!, file);
            if (content !== null) loaded.set(file, content);
            else unreadableProposedFiles.add(file);
          }));
          if (loaded.size) proposedFiles = loaded;
        }
      }
      const optionUnits = matchOptionEdits(
        run.noteOptions,
        result.index + 1,
        detail,
        existingIds.size ? existingIds : undefined,
        proposedFiles,
        unreadableProposedFiles.size ? unreadableProposedFiles : undefined,
      );
      if (optionUnits.size) {
        const missing = [...optionUnits].filter(id => !existingIds.has(id));
        if (missing.length) {
          const byStop = new Map(result.changes.map(change => [change.stop, change]));
          const blocks = changeBlocks(detail);
          blocks.forEach((block, stop) => {
            const added = (block.units || []).filter(id => optionUnits.has(id) && !existingIds.has(id));
            if (!added.length) return;
            const current = byStop.get(stop);
            if (current) {
              const unitSet = new Set([...current.units, ...added]);
              const ordered = (block.units || []).filter(id => unitSet.has(id));
              current.units = ordered;
              current.state = unitState(ordered, decisions);
            } else {
              const entry: NoteChange = { round: detail.round, stop, units: added, state: unitState(added, decisions), match: 'agent' };
              byStop.set(stop, entry);
            }
          });
          result.changes = [...byStop.entries()].sort((a, b) => a[0] - b[0]).map(([, change]) => change);
        }
      }
    }
    const latest = run?.reviewRound || origin;
    if (run?.noteRounds?.[result.index] && latest > origin) {
      // Options revise the proposal, while accepted/rejected fragments keep
      // their original decisions. Follow remaining exact fragments through
      // the intervening rounds without re-matching a whole source line.
      const ids = new Set(result.changes.flatMap(change => change.units));
      const tracked = detail.units.filter(unit => ids.has(unit.id)).map(unit => ({ unit, round: origin, state: decisions[unit.id] || 'pending', active: true }));
      for (let number = origin + 1; number <= latest && tracked.some(item => item.active && item.state === 'pending'); number++) {
        const next = await read(number);
        for (const item of tracked.filter(item => item.active && item.state === 'pending')) {
          const previous = await read(item.round);
          const sameBase = Boolean(previous.detail.before && previous.detail.before === next.detail.before);
          const candidates = next.detail.units.filter(unit => sameFragment(item.unit, unit, sameBase));
          const verified: NoteUnit[] = [];
          for (const candidate of candidates) {
            if (await verifyCarriedLocation(
              client, task, readProposedBlob, item.round, previous.detail.before, item.unit, number, next.detail.before, candidate,
            )) verified.push(candidate);
          }
          // Missing, ambiguous, or unverified fragments terminate tracking so later
          // rounds cannot jump across a gap and link an unrelated change.
          if (verified.length !== 1) {
            item.active = false;
            continue;
          }
          item.unit = verified[0]; item.round = number; item.state = next.decisions[item.unit.id] || 'pending';
        }
      }
      result.changes = [];
      for (const number of [...new Set(tracked.map(item => item.round))].sort((a, b) => b - a)) {
        const shown = await read(number), blocks = changeBlocks(shown.detail);
        blocks.forEach((block, stop) => {
          const members = tracked.filter(item => item.round === number && block.units?.includes(item.unit.id));
          if (!members.length) return;
          const states = new Set(members.map(item => item.state));
          result.changes.push({ round: number, stop, units: members.map(item => item.unit.id), state: (states.size === 1 ? [...states][0] : 'mixed') as NoteChange['state'], match: 'source' });
        });
      }
      result.round = result.changes[0]?.round || origin;
    }
    // Follow pending changes that the review engine carried forward into later
    // rounds (e.g. after a follow-up turn or manual source save) step by step
    // by unique content hash so their note links stay visible in Review and
    // never revert after an intermediate-round decision.
    const currentRound = task.review?.round || 0;
    const latestOrigin = result.round;
    if (latestOrigin && currentRound > latestOrigin && result.changes.some(change => change.round === latestOrigin && (change.state === 'pending' || change.state === 'mixed'))) {
      const originData = await read(latestOrigin);
      const originByHash = uniqueHashes(originData.detail);
      const uniqueHashOf = new Map<string, string>();
      for (const [hash, id] of originByHash) if (id) uniqueHashOf.set(id, hash);
      const originUnits = new Map(originData.detail.units.map(u => [u.id, u]));
      const originIds = new Set(result.changes.filter(change => change.round === latestOrigin).flatMap(change => change.units));
      const tracked = [...originIds]
        .filter(id => !(originUnits.get(id)?.formattingFor && originIds.has(originUnits.get(id)!.formattingFor!)))
        .map(id => ({
          id,
          unit: originUnits.get(id),
          before: originData.detail.before,
          round: latestOrigin,
          state: originData.decisions[id] || 'pending',
          hash: uniqueHashOf.get(id) ?? null,
          match: result.changes.find(c => c.round === latestOrigin && c.units.includes(id))?.match ?? 'source',
        }));
      if (tracked.some(item => item.state === 'pending' && item.hash)) {
        let advanced = false;
        for (let number = latestOrigin + 1; number <= currentRound && tracked.some(item => item.state === 'pending' && item.hash); number++) {
          let next: { detail: NoteRound; decisions: Record<string, string> };
          try { next = await read(number); } catch { break; }
          const nextByHash = uniqueHashes(next.detail);
          const nextUnits = new Map(next.detail.units.map(u => [u.id, u]));
          const nextPlaced = new Set(changeBlocks(next.detail).flatMap(block => block.units || []));
          const settled = !(next.detail as { rendering?: string }).rendering;
          for (const item of tracked) {
            if (item.state !== 'pending' || !item.hash) continue;
            if (!nextByHash.has(item.hash)) {
              // The engine persists the full unit list before rendering, so a
              // missing hash means this edit is gone from this round even if
              // rendering failed or is still in progress.
              item.hash = null;
              continue;
            }
            const targetId = nextByHash.get(item.hash);
            const targetUnit = targetId ? nextUnits.get(targetId) : undefined;
            if (!targetId || !targetUnit) {
              // Ambiguous duplicate hash in this round terminates carry-forward.
              item.hash = null;
              continue;
            }
            if (item.unit) {
              const verified = await verifyCarriedLocation(
                client, task, readProposedBlob, item.round, item.before, item.unit, number, next.detail.before, targetUnit,
              );
              if (!verified) {
                // Different source location or unverified changed baseline (failed
                // translation or missing line-based baseline) terminates carry-forward.
                item.hash = null;
                continue;
              }
            }
            const decision = next.decisions[targetId] || 'pending';
            if (!nextPlaced.has(targetId)) {
              // Once a unit is already decided or absent from a finished round's
              // layout, stop tracking so later rounds cannot hijack the note.
              if (decision !== 'pending' || settled) item.hash = null;
              continue;
            }
            item.id = targetId;
            item.unit = targetUnit;
            item.before = next.detail.before;
            item.round = number;
            item.state = decision;
            advanced = true;
          }
        }
        if (advanced) {
          const older = result.changes.filter(change => change.round !== latestOrigin);
          const rebuilt: NoteChange[] = [];
          for (const number of [...new Set(tracked.map(item => item.round))].sort((a, b) => b - a)) {
            const shown = await read(number), blocks = changeBlocks(shown.detail);
            const roundIds = new Set(tracked.filter(item => item.round === number).map(item => item.id));
            // Keep verified formatting companions attached to their parent unit.
            for (const unit of shown.detail.units) {
              if (unit.formattingFor && roundIds.has(unit.formattingFor)) roundIds.add(unit.id);
            }
            blocks.forEach((block, stop) => {
              const members = (block.units || []).filter(id => roundIds.has(id));
              if (!members.length) return;
              const match = tracked.find(item => item.round === number && members.includes(item.id))?.match ?? 'source';
              rebuilt.push({ round: number, stop, units: members, state: unitState(members, shown.decisions), match });
            });
          }
          if (rebuilt.length) {
            result.changes = [...rebuilt, ...older];
            result.round = result.changes[0].round;
          }
        }
      }
    }
    result.state = result.changes.length ? 'matched' : 'unmatched';
  }));
  return results;
}

// Unit IDs belong to a single round. Verify that a unique version hash actually
// refers to the same source location across rounds — using exact offsets on an
// unchanged baseline, engine `continued_ranges` for text units on a changed
// baseline, and translated line ranges for line-based (e.g. `.bib`) units. Fail
// closed whenever a changed baseline cannot be verified.
async function verifyCarriedLocation(
  client: ReviewClient,
  task: Pick<Task, 'name' | 'worktree'>,
  readBlob: (commit: string, file: string) => Promise<string | null>,
  prevRound: number,
  prevBefore: string | undefined,
  prevUnit: NoteUnit,
  nextRound: number,
  nextBefore: string | undefined,
  nextUnit: NoteUnit,
): Promise<boolean> {
  if (prevUnit.file !== nextUnit.file) return false;
  const sameFileBase = Boolean(
    (prevBefore && prevBefore === nextBefore)
    || (prevUnit.old_context?.source_hash && prevUnit.old_context.source_hash === nextUnit.old_context?.source_hash),
  );
  if (sameFileBase) return sameCarriedUnit(prevUnit, nextUnit, true);
  const baseChanged = Boolean(
    (prevBefore && nextBefore && prevBefore !== nextBefore)
    || (prevUnit.old_context?.source_hash && nextUnit.old_context?.source_hash && prevUnit.old_context.source_hash !== nextUnit.old_context.source_hash),
  );
  if (!baseChanged) return sameCarriedUnit(prevUnit, nextUnit, false);
  if (prevUnit.text_ops?.length && nextUnit.text_ops?.length) {
    let translated: NoteRound;
    try { translated = await readRound(client, task, prevRound, nextRound); } catch { return false; }
    if (translated?.round !== prevRound || !Array.isArray(translated.units) || !translated.proposal_edits) return false;
    const found = translated.units.find(u => u.id === prevUnit.id);
    if (!found) return false;
    return sameCarriedUnit(found, nextUnit, false, true);
  }
  // Line-based units (such as `.bib` entries) lack `text_ops` and `continued_ranges`;
  // verify their baseline file content, enclosing bibliography entry keys, and translated
  // `ops` line ranges (including zero-width EOF/BOF insertions), failing closed if unavailable.
  if (task.worktree && prevBefore && nextBefore && /^[a-f0-9]{40,64}$/.test(prevBefore) && /^[a-f0-9]{40,64}$/.test(nextBefore)) {
    const [prevBase, nextBase] = await Promise.all([readBlob(prevBefore, prevUnit.file), readBlob(nextBefore, prevUnit.file)]);
    if (prevBase !== null && nextBase !== null) {
      return verifyTranslatedLineUnit(prevUnit, nextUnit, prevBase, nextBase);
    }
  }
  return false;
}

export async function notesForRejection(task: Task, client: ReviewClient, notes: NoteResult[], round: number, changes: string[], key?: string) {
  const rejected = new Set(changes);
  type LoadedRound = { detail: NoteRound; byHash: Map<string, string | null>; byId: Map<string, NoteUnit>; decisions: Record<string, string> };
  const roundCache = new Map<number, Promise<LoadedRound>>();
  const readBlob = createGitBlobReader(task.worktree);
  const loadRound = (number: number) => {
    let pending = roundCache.get(number);
    if (!pending) {
      pending = Promise.all([
        readRound(client, task, number),
        client.get<{ decisions: Record<string, string> }>(`${taskRoute(task.name)}/state?round=${number}`),
      ]).then(([detail, state]) => ({
        detail,
        byHash: uniqueHashes(detail),
        byId: new Map(detail.units.map(unit => [unit.id, unit])),
        decisions: state.decisions || {},
      }));
      roundCache.set(number, pending);
    }
    return pending;
  };
  const continuousCarriedUnit = async (hash: string, fromRound: number, fromId: string, toRound: number, toId: string): Promise<boolean> => {
    const low = Math.min(fromRound, toRound), high = Math.max(fromRound, toRound);
    let lowData: LoadedRound;
    try { lowData = await loadRound(low); } catch { return false; }
    const startId = low === fromRound ? fromId : toId;
    const endId = high === fromRound ? fromId : toId;
    let prevUnit = lowData.byId.get(startId);
    let prevBefore = lowData.detail.before;
    let prevRound = low;
    if (!prevUnit) return false;
    for (let step = low + 1; step <= high; step++) {
      let stepData: LoadedRound;
      try { stepData = await loadRound(step); } catch { return false; }
      const stepId = stepData.byHash.get(hash);
      if (!stepId || (step === high && stepId !== endId)) return false;
      if (step < high && (stepData.decisions[stepId] || 'pending') !== 'pending') return false;
      const stepUnit = stepData.byId.get(stepId);
      if (!stepUnit) return false;
      const verified = await verifyCarriedLocation(
        client, task, readBlob, prevRound, prevBefore, prevUnit, step, stepData.detail.before, stepUnit,
      );
      if (!verified) return false;
      prevUnit = stepUnit;
      prevBefore = stepData.detail.before;
      prevRound = step;
    }
    return true;
  };
  if (key) {
    const note = notes.find(note => note.key === key);
    if (!note || !rejected.size) throw new Error('The review changed. Reload the options.');
    const direct = new Set(note.changes.filter(change => change.round === round).flatMap(change => change.units));
    if (changes.every(id => direct.has(id))) return [note];
    // A pending note carried forward to a later round can still be rejected from an earlier round's view.
    const otherRounds = [...new Set(note.changes.filter(change => change.round !== round && ['pending', 'mixed'].includes(change.state)).map(change => change.round))];
    if (otherRounds.length) {
      const roundData = await loadRound(round);
      const hashOf = new Map<string, string>();
      for (const [hash, id] of roundData.byHash) if (id) hashOf.set(id, hash);
      const matched = new Set<string>(changes.filter(id => direct.has(id)));
      await Promise.all(otherRounds.map(async number => {
        const otherData = await loadRound(number);
        const noteUnits = new Set(note.changes.filter(change => change.round === number).flatMap(change => change.units));
        for (const id of changes) {
          if (matched.has(id) || (roundData.decisions[id] && roundData.decisions[id] !== 'pending')) continue;
          const hash = hashOf.get(id);
          const mapped = hash ? otherData.byHash.get(hash) : null;
          if (mapped && hash && noteUnits.has(mapped) && (otherData.decisions[mapped] || 'pending') === 'pending' && await continuousCarriedUnit(hash, round, id, number, mapped)) {
            matched.add(id);
          }
        }
      }));
      if (changes.every(id => matched.has(id))) return [note];
    }
    throw new Error('The review changed. Reload the options.');
  }
  const originals = notes.filter(note => note.note.id && !note.note.anchor?.round);
  const linked = new Set(originals.filter(note => note.changes.some(change => change.round === round && change.units.some(id => rejected.has(id)))));
  const historical = originals.filter(note => !linked.has(note));
  const otherRounds = new Set(historical.flatMap(note => note.changes.filter(change => change.round !== round && ['pending', 'mixed'].includes(change.state)).map(change => change.round)));
  if (otherRounds.size && rejected.size) {
    const targetData = await loadRound(round);
    const rejectedByHash = [...targetData.byHash].filter(([, id]) => id && rejected.has(id)) as [string, string][];
    await Promise.all([...otherRounds].map(async number => {
      const originData = await loadRound(number);
      const ids = new Set<string>();
      for (const [hash, targetId] of rejectedByHash) {
        const id = originData.byHash.get(hash);
        if (id && (originData.decisions[id] || 'pending') === 'pending' && await continuousCarriedUnit(hash, number, id, round, targetId)) {
          ids.add(id);
        }
      }
      for (const note of historical) if (note.changes.some(change => change.round === number && change.units.some(id => ids.has(id)))) linked.add(note);
    }));
  }
  return originals.filter(note => linked.has(note));
}
