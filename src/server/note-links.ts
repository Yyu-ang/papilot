import { createHash } from 'node:crypto';
import type { DeclaredNoteLink, DeclaredNoteLinkEdit, PreparedNoteOptions } from '../shared.ts';
import type { Op } from '../../engine/src/types.ts';
import { isHayagrivaText, parseBibliography } from '../../engine/src/core/bib-parse.ts';
import { opcodes } from '../../engine/src/core/diff.ts';
import { textEdits } from '../../engine/src/core/text-edits.ts';
import { noteOptionsSummary } from './prepared-note-options.ts';

const isHayagrivaYaml = (file: string, ...texts: string[]) =>
  /\.ya?ml$/i.test(file) && texts.some(isHayagrivaText);

const language = 'papilot-note-links';

export function noteLinksInstructions() {
  return `After your normal concise summary, append one fenced block whose language is ${language}, mapping each numbered note you edited the manuscript for (1-based) to the edits you made for it, in this JSON shape:
{"links":[{"note":1,"edits":[{"file":"relative/path.tex","text":"distinctive substring of your new or inserted text"}]}]}
For a pure deletion, use {"file":"relative/path.tex","removed":"distinctive substring removed from the original file"} instead of text. Include every edited note, especially edits in a different line, paragraph, or file from the marked passage. Omit notes answered in chat without editing the manuscript. Use repository-relative paths with forward slashes. This block is application metadata hidden from the author.`;
}

const fenceLine = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)/;

function normalizeFilePath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  if (!normalized || normalized.length > 500 || normalized.includes('\0') || normalized.startsWith('/')) return null;
  if (normalized.split('/').some(part => !part || part === '.' || part === '..')) return null;
  return normalized;
}

function validSnippet(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (!value.trim() || value.length > 20000 || value.includes('\0')) return undefined;
  return value;
}

function validSpan(value: any, maxLen: number): [number, number] | undefined {
  if (!Array.isArray(value) || value.length !== 2) return undefined;
  const [a, b] = value;
  if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b < a || b > maxLen) return undefined;
  return [a, b];
}

function validOldRange(value: any): [number, number] | undefined {
  if (!Array.isArray(value) || value.length !== 2) return undefined;
  const [a, b] = value;
  if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b < a) return undefined;
  return [a, b];
}

function validBaseHash(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) ? value : undefined;
}

function validEdit(edit: any): DeclaredNoteLinkEdit | null {
  const file = normalizeFilePath(edit?.file);
  if (!file) return null;
  const text = validSnippet(edit?.text);
  const removed = validSnippet(edit?.removed);
  if (!text && !removed) return null;
  const textSpan = text && text === text.trim() ? validSpan(edit?.textSpan, text.length) : undefined;
  const removedSpan = removed && removed === removed.trim() ? validSpan(edit?.removedSpan, removed.length) : undefined;
  const baseHash = validBaseHash(edit?.baseHash);
  const oldRange = baseHash ? validOldRange(edit?.oldRange) : undefined;
  return {
    file,
    ...(text ? { text } : {}),
    ...(removed ? { removed } : {}),
    ...(textSpan ? { textSpan } : {}),
    ...(removedSpan ? { removedSpan } : {}),
    ...(oldRange ? { oldRange } : {}),
    ...(baseHash ? { baseHash } : {}),
  };
}

function linksObject(text: string) {
  try {
    const value = JSON.parse(text);
    return Object.keys(value).length === 1 && Array.isArray(value.links) && value.links.length > 0 && value.links.every((entry: any) =>
      Number.isInteger(entry?.note) && entry.note >= 1 && Array.isArray(entry.edits) && entry.edits.length > 0
      && entry.edits.every((edit: any) => typeof edit?.file === 'string' && edit.file.trim().length > 0 && (typeof edit?.text === 'string' || typeof edit?.removed === 'string')));
  } catch { return false; }
}

function objectEnd(text: string, start: number) {
  let depth = 0, quoted = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (quoted && char === '\\') i++;
    else if (char === '"') quoted = !quoted;
    else if (!quoted && (char === '{' || char === '[')) depth++;
    else if (!quoted && (char === '}' || char === ']') && --depth === 0) return i + 1;
  }
  return -1;
}

function unmarkedLinks(text: string, streaming: boolean) {
  let summary = '', cursor = 0, hidden = false;
  const payloads: string[] = [];
  const objects = /^[ \t]*[[{]/gm;
  for (let match; (match = objects.exec(text));) {
    const start = objects.lastIndex - 1;
    const tail = text.slice(start);
    const prefix = tail.slice(0, 80).replace(/\s/g, '');
    const possible = /^\{\s*"links"\s*:/.test(tail) || (streaming && '{"links":'.startsWith(prefix));
    if (!possible && !/^\{\s*["}]|^\[\s*(?:["{[\]0-9-]|true|false|null)/.test(tail)) continue;
    const end = objectEnd(text, start);
    if (!possible) {
      if (end === -1) continue;
      objects.lastIndex = end;
      continue;
    }
    const candidate = end === -1 ? tail : text.slice(start, end);
    if (end === -1 ? streaming || /^\{\s*"links"\s*:\s*\[\s*\{\s*"note"\s*:\s*\d+[\s\S]*?"edits"\s*:\s*\[/.test(candidate) : linksObject(candidate)) {
      hidden = true;
      summary += text.slice(cursor, match.index);
      cursor = end === -1 ? text.length : end;
      if (end !== -1) payloads.push(candidate);
    }
    if (end === -1) break;
    objects.lastIndex = end;
  }
  return { summary: hidden ? (summary + text.slice(cursor)) : text, payloads, hidden };
}

function scanNoteLinks(text: string, streaming: boolean, allowGeneric = true) {
  if (!/[`~{]/.test(text)) return { summary: text, payloads: [] as string[] };
  let summary = '', hidden = false, plain = '';
  const payloads: string[] = [];
  let fence: { delimiter: string; lang: string; opener: string; body: string } | undefined;
  const flushPlain = (live: boolean) => {
    if (!allowGeneric) { summary += plain; plain = ''; return; }
    const result = unmarkedLinks(plain, live);
    summary += result.summary; payloads.push(...result.payloads); hidden ||= result.hidden; plain = '';
  };
  const close = (closing: string) => {
    if (!fence) return;
    const { lang, opener, body } = fence;
    if (lang === language) { hidden = true; if (closing || !streaming) payloads.push(body); }
    else if (allowGeneric && (lang.toLowerCase() === 'json' || !lang)) {
      const candidate = !closing && streaming ? body.replace(/(?:^|\n) {0,3}[`~]{1,2}$/, '') : body;
      const result = unmarkedLinks(candidate, !closing && streaming);
      if (result.hidden && !result.summary.trim()) { hidden = true; payloads.push(...result.payloads); }
      else if (!closing && streaming && !candidate.trim()) hidden = true;
      else summary += opener + body + closing;
    } else summary += opener + body + closing;
    fence = undefined;
  };
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) || []) {
    const content = line.replace(/\r?\n$/, ''), opening = content.match(fenceLine);
    if (fence) {
      if (opening && opening[1][0] === fence.delimiter[0] && opening[1].length >= fence.delimiter.length && !opening[2].trim()) close(line);
      else fence.body += line;
      continue;
    }
    const partial = streaming && !line.endsWith('\n') && content.match(/^ {0,3}(?:`+|~+)[ \t]*([a-z-]*)$/i);
    if (partial && (language.startsWith(partial[1]) || (allowGeneric && 'json'.startsWith(partial[1].toLowerCase())))) { hidden = true; continue; }
    if (opening && (opening[1][0] === '~' || !opening[2].includes('`'))) {
      flushPlain(false);
      fence = { delimiter: opening[1], lang: opening[2].trim().split(/[ \t]+/, 1)[0], opener: line, body: '' };
    } else plain += line;
  }
  if (fence) close('');
  else flushPlain(streaming);
  return { summary: hidden ? summary.trimEnd() : summary, payloads };
}

export function noteLinksSummary(text: string, streaming = false, allowGeneric = true) {
  return scanNoteLinks(text, streaming, allowGeneric).summary;
}

/** Hide all Papilot application metadata blocks (note options and note links) from assistant chat text. */
export function assistantSummary(text: string, streaming = false, options?: { noteLinks?: boolean }) {
  return noteLinksSummary(noteOptionsSummary(text, streaming), streaming, options?.noteLinks ?? true);
}

export function mergeDeclaredNoteLinks(...groups: DeclaredNoteLink[][]): DeclaredNoteLink[] {
  const byNote = new Map<number, { edits: DeclaredNoteLinkEdit[]; seen: Set<string> }>();
  for (const group of groups) {
    for (const entry of group) {
      let bucket = byNote.get(entry.note);
      if (!bucket) { bucket = { edits: [], seen: new Set() }; byNote.set(entry.note, bucket); }
      for (const edit of entry.edits) {
        const key = JSON.stringify([edit.file, edit.text ?? '', edit.removed ?? '', edit.textSpan ?? null, edit.removedSpan ?? null, edit.oldRange ?? null, edit.baseHash ?? null]);
        if (bucket.seen.has(key)) continue;
        bucket.seen.add(key);
        bucket.edits.push(edit);
      }
    }
  }
  return [...byNote.entries()].sort((a, b) => a[0] - b[0]).map(([note, { edits }]) => ({ note, edits }));
}

export function readDeclaredNoteLinks(text: string, count: number): DeclaredNoteLink[] {
  if (count <= 0 || text.length > 1024 * 1024) return [];
  const { payloads } = scanNoteLinks(text, false);
  const parsed: DeclaredNoteLink[] = [];
  for (const payload of payloads) {
    let value: any;
    try { value = JSON.parse(payload); } catch { continue; }
    if (!Array.isArray(value?.links)) continue;
    for (const entry of value.links) {
      if (!Number.isInteger(entry?.note) || entry.note < 1 || entry.note > count || !Array.isArray(entry.edits)) continue;
      const edits = entry.edits.map(validEdit).filter((edit: DeclaredNoteLinkEdit | null): edit is DeclaredNoteLinkEdit => edit !== null);
      if (edits.length) parsed.push({ note: entry.note, edits });
    }
  }
  return mergeDeclaredNoteLinks(parsed);
}

function narrowWindow(source: string, at: number, radius = 12): string {
  let lo = Math.max(0, at - radius), hi = Math.min(source.length, at + radius);
  while (lo > 0 && /[\p{L}\p{N}_]/u.test(source[lo - 1])) lo--;
  while (hi < source.length && /[\p{L}\p{N}_]/u.test(source[hi])) hi++;
  return source.slice(lo, hi).trim();
}

/** Extract narrow fallback edit anchors from prepared note options, using only the varied spans of `find` vs `replace` (or a tight local window for pure insertions) so surrounding disambiguation context cannot cross-contaminate neighboring notes. */
export function declaredLinksFromOptions(options: PreparedNoteOptions[] | undefined): DeclaredNoteLink[] {
  if (!options?.length) return [];
  const links: DeclaredNoteLink[] = [];
  for (const entry of options) {
    if (!Number.isInteger(entry?.note) || entry.note < 1) continue;
    const edits: DeclaredNoteLinkEdit[] = [];
    for (const option of entry.options || []) {
      for (const edit of option.edits || []) {
        const snippets: string[] = [];
        if (typeof edit.find === 'string' && typeof edit.replace === 'string') {
          for (const [, a, b] of textEdits(edit.find, edit.replace)) {
            const varied = edit.find.slice(a, b).trim();
            if (varied) snippets.push(varied);
            else {
              const local = narrowWindow(edit.find, a);
              if (local) snippets.push(local);
            }
          }
        }
        if (!snippets.length && typeof edit.find === 'string') snippets.push(edit.find);
        for (const snippet of snippets) {
          const clean = validEdit({ file: edit.file, text: snippet });
          if (clean) edits.push(clean);
        }
      }
    }
    if (edits.length) links.push({ note: entry.note, edits });
  }
  return mergeDeclaredNoteLinks(links);
}

function wordPunctEdits(prev: string, next: string): Op[] {
  const tokenize = (s: string) => s.match(/[\p{L}\p{N}_]+|[^\p{L}\p{N}_]/gu) ?? [];
  const left = tokenize(prev), right = tokenize(next);
  const offsets = (tokens: string[]) => {
    const out = [0];
    for (const tok of tokens) out.push(out.at(-1)! + tok.length);
    return out;
  };
  const l = offsets(left), r = offsets(right);
  let p = 0;
  const minLen = Math.min(left.length, right.length);
  while (p < minLen && left[p] === right[p]) p++;
  let s = 0;
  while (s < minLen - p && left[left.length - 1 - s] === right[right.length - 1 - s]) s++;
  if (p + s < minLen) s = 0;
  const midL = left.slice(p, left.length - s);
  const midR = right.slice(p, right.length - s);
  if (!midL.length && !midR.length) return [];
  return opcodes(midL, midR)
    .filter(([tag]) => tag !== 'equal')
    .map(([tag, i, j, x, y]): Op => [tag, l[p + i], l[p + j], r[p + x], r[p + y]]);
}

type BibChunk = { text: string; start: number; end: number; field?: string };

/** Split a bibliography slice into balanced field-assignment chunks (`name={...}`,
 *  `name="...""`, `name=macro`, or Hayagriva `name: value`) separated from punctuation
 *  and whitespace so LCS never aligns punctuation across different fields. */
function tokenizeBibChunks(text: string): BibChunk[] {
  const out: BibChunk[] = [];
  let i = 0;
  let flowDepth = 0;
  const atFieldBoundary = (pos: number) => {
    if (pos === 0) return true;
    let k = pos - 1;
    while (k >= 0 && (text[k] === ' ' || text[k] === '\t')) k--;
    return k < 0 || text[k] === '\n' || text[k] === '\r' || text[k] === ',' || text[k] === '{' || text[k] === '(';
  };
  const scanBalanced = (pos: number, open: string, close: string): number => {
    let depth = 0;
    for (let k = pos; k < text.length; k++) {
      if (text[k] === open) depth++;
      else if (text[k] === close && --depth === 0) return k + 1;
    }
    return text.length;
  };
  const scanQuoted = (pos: number): number => {
    let depth = 0;
    for (let k = pos + 1; k < text.length; k++) {
      if (text[k] === '{') depth++;
      else if (text[k] === '}' && depth > 0) depth--;
      else if (text[k] === '"' && depth === 0) return k + 1;
    }
    return text.length;
  };
  const scanYamlDoubleQuoted = (pos: number): number => {
    for (let k = pos + 1; k < text.length; k++) {
      if (text[k] === '\\' && k + 1 < text.length) { k++; continue; }
      if (text[k] === '"') return k + 1;
    }
    return text.length;
  };
  const scanSingleQuoted = (pos: number): number => {
    for (let k = pos + 1; k < text.length; k++) {
      if (text[k] === "'") {
        if (text[k + 1] === "'") { k++; continue; }
        return k + 1;
      }
    }
    return text.length;
  };
  const scanYamlFlow = (pos: number, open: string, close: string): number => {
    let depth = 0;
    for (let k = pos; k < text.length; k++) {
      const prevCh = k > pos ? text[k - 1] : '';
      const canStartQuote = k === pos || /[\s{[,:]/.test(prevCh);
      if (canStartQuote && text[k] === '"') { k = scanYamlDoubleQuoted(k) - 1; continue; }
      if (canStartQuote && text[k] === "'") { k = scanSingleQuoted(k) - 1; continue; }
      if (text[k] === '#' && (k === pos || /\s/.test(prevCh))) {
        while (k < text.length && text[k] !== '\n' && text[k] !== '\r') k++;
        continue;
      }
      if (text[k] === open) depth++;
      else if (text[k] === close && --depth === 0) return k + 1;
    }
    return text.length;
  };
  const consumeIndentedLines = (pos: number, baseIndent: number, allowSameIndentSeq = false): number => {
    let cur = pos;
    let lastContentEnd = pos;
    while (cur < text.length) {
      const nl = text[cur] === '\r' && text[cur + 1] === '\n' ? 2 : text[cur] === '\n' || text[cur] === '\r' ? 1 : 0;
      if (!nl) break;
      const nextLine = cur + nl;
      let nextEnd = nextLine;
      while (nextEnd < text.length && text[nextEnd] !== '\n' && text[nextEnd] !== '\r') nextEnd++;
      const lineText = text.slice(nextLine, nextEnd);
      if (/^[ \t]*$/.test(lineText)) {
        cur = nextEnd;
        continue;
      }
      const lineIndent = lineText.match(/^[ \t]*/)![0].length;
      if (lineIndent < baseIndent) break;
      if (lineIndent === baseIndent && !(allowSameIndentSeq && /^-(?:[ \t]|$)/.test(lineText.slice(lineIndent)))) break;
      lastContentEnd = nextEnd;
      cur = nextEnd;
    }
    return lastContentEnd;
  };
  while (i < text.length) {
    if (/\s/.test(text[i])) {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j]) && text[j] !== '\n' && text[i] !== '\n') j++;
      out.push({ text: text.slice(i, j), start: i, end: j });
      i = j;
      continue;
    }
    if (text[i] === '@') {
      const m = /^@[A-Za-z]+\s*[{(]\s*[^,\s})]*/.exec(text.slice(i));
      if (m) {
        out.push({ text: m[0], start: i, end: i + m[0].length });
        i += m[0].length;
        continue;
      }
    }
    if (atFieldBoundary(i)) {
      const bibMatch = /^([A-Za-z][A-Za-z0-9_-]*)(\s*=\s*)/.exec(text.slice(i));
      if (bibMatch) {
        let j = i + bibMatch[0].length;
        while (j < text.length) {
          while (j < text.length && /\s/.test(text[j])) j++;
          if (j >= text.length) break;
          if (text[j] === '{') j = scanBalanced(j, '{', '}');
          else if (text[j] === '"') j = scanQuoted(j);
          else {
            const word = /^[^\s=,{}()"#%]+/.exec(text.slice(j));
            if (!word) break;
            j += word[0].length;
          }
          let k = j;
          while (k < text.length && /\s/.test(text[k])) k++;
          if (text[k] === '#') { j = k + 1; continue; }
          break;
        }
        if (j > i + bibMatch[0].length) {
          out.push({ text: text.slice(i, j), start: i, end: j, field: bibMatch[1].toLowerCase() });
          i = j;
          continue;
        }
      }
      const yamlMatch = /^(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([A-Za-z][A-Za-z0-9_-]*))(:[ \t]*)/.exec(text.slice(i));
      if (yamlMatch) {
        const yamlFieldName = (yamlMatch[1] ?? yamlMatch[2] ?? yamlMatch[3]).toLowerCase();
        const yamlColon = yamlMatch[4];
        const lineStart = text.lastIndexOf('\n', i - 1) + 1;
        const indent = i - lineStart;
        const isLineLeading = /^[ \t]*$/.test(text.slice(lineStart, i));
        let j = i + yamlMatch[0].length;
        const atNewline = j < text.length && (text[j] === '\n' || text[j] === '\r');
        // Skip top-level Hayagriva entry headers (`key:\n`, `key: # comment`, or `key: { ... }` at column 0)
        // so the entry's own nested fields are tokenized individually.
        const isTopLevelEntryHeader = isLineLeading && indent === 0 && (atNewline || text[j] === '{' || text[j] === '#');
        if (!isTopLevelEntryHeader) {
          if (atNewline) {
            // Multiline YAML block value (including indentless sequences `author:\n  - Smith`):
            // consume all following continuation lines belonging to this field.
            const lastContentEnd = consumeIndentedLines(j, indent, true);
            if (lastContentEnd > j) {
              out.push({ text: text.slice(i, lastContentEnd), start: i, end: lastContentEnd, field: yamlFieldName });
              i = lastContentEnd;
              continue;
            }
          } else if (yamlColon.length > 1) {
            if (text[j] === '{') j = scanYamlFlow(j, '{', '}');
            else if (text[j] === '[') j = scanYamlFlow(j, '[', ']');
            else if (text[j] === '"') j = scanYamlDoubleQuoted(j);
            else if (text[j] === "'") j = scanSingleQuoted(j);
            else if (isLineLeading && flowDepth === 0) {
              // In block-style YAML (`  author: Smith, Alice`), commas are part of the scalar value;
              // inside flow mappings (`a: {type: article,\n  date: 2021, author: Alice}`), commas separate fields.
              while (j < text.length && text[j] !== '\n' && text[j] !== '\r') j++;
              while (j > i + yamlMatch[0].length && (text[j - 1] === ' ' || text[j - 1] === '\t')) j--;
            } else {
              while (j < text.length && text[j] !== ',' && text[j] !== '}' && text[j] !== '\n' && text[j] !== '\r') j++;
              while (j > i + yamlMatch[0].length && (text[j - 1] === ' ' || text[j - 1] === '\t')) j--;
            }
            if (isLineLeading && flowDepth === 0) {
              // Include trailing inline `# comment` and any more-indented continuation lines
              // (e.g. plain multiline scalars `title: New\n    Model`, `>-`/`|-` block scalars).
              const trail = /^[ \t]*#[^\r\n]*/.exec(text.slice(j));
              if (trail) j += trail[0].length;
              let lineEnd = j;
              while (lineEnd < text.length && (text[lineEnd] === ' ' || text[lineEnd] === '\t')) lineEnd++;
              const continued = consumeIndentedLines(lineEnd, indent, false);
              if (continued > lineEnd) j = continued;
              while (j > i + yamlMatch[0].length && (text[j - 1] === ' ' || text[j - 1] === '\t')) j--;
            }
            if (j > i + yamlMatch[0].length) {
              out.push({ text: text.slice(i, j), start: i, end: j, field: yamlFieldName });
              i = j;
              continue;
            }
          }
        }
      }
    }
    const tok = /^[\p{L}\p{N}_]+|^[^\p{L}\p{N}_\s]/u.exec(text.slice(i));
    const len = tok ? tok[0].length : 1;
    const tokText = text.slice(i, i + len);
    if (tokText === '{') flowDepth++;
    else if (tokText === '}' && flowDepth > 0) flowDepth--;
    out.push({ text: tokText, start: i, end: i + len });
    i += len;
  }
  return out;
}

function scanBalancedBibBlock(text: string, openPos: number, open: string, close: string, limit: number): number {
  let depth = 1;
  let braceDepth = 0;
  let inQuote = false;
  let quoteDepth = 0;
  for (let k = openPos + 1; k < limit; k++) {
    const ch = text[k];
    if (inQuote) {
      if (ch === '{') quoteDepth++;
      else if (ch === '}' && quoteDepth > 0) quoteDepth--;
      else if (ch === '"' && quoteDepth === 0) inQuote = false;
      continue;
    }
    if (open === '(' && braceDepth > 0) {
      if (ch === '{') braceDepth++;
      else if (ch === '}') braceDepth--;
      continue;
    }
    if (ch === '"' && depth === 1) { inQuote = true; quoteDepth = 0; continue; }
    if (ch === '%' && depth === 1) {
      while (k < limit && text[k] !== '\n') k++;
      continue;
    }
    if (open === '(' && ch === '{') { braceDepth++; continue; }
    if (ch === open) depth++;
    else if (ch === close && --depth === 0) return k + 1;
  }
  return limit;
}

/** Locate exact BibTeX entry character spans inside a line range when multiple entries
 *  or trailing `@string`/`@comment`/`@preamble` directives share a physical line. */
export function sameLineBibEntryRanges(text: string, rangeStart: number, rangeEnd: number): { key: string; start: number; end: number }[] {
  const out: { key: string; start: number; end: number }[] = [];
  let at = rangeStart;
  while (at < rangeEnd) {
    const sign = text.indexOf('@', at);
    if (sign < 0 || sign >= rangeEnd) break;
    const lineStart = text.lastIndexOf('\n', sign - 1) + 1;
    // Check only unconsumed text since the previous balanced entry so `%` inside an
    // earlier entry's braced URL (e.g. `a%20b`) never hides a following entry on the same line.
    if (text.slice(Math.max(at, lineStart), sign).includes('%')) {
      const nl = text.indexOf('\n', sign);
      at = nl < 0 || nl >= rangeEnd ? rangeEnd : nl + 1;
      continue;
    }
    const header = /^@([A-Za-z]+)\s*([{(])/.exec(text.slice(sign, rangeEnd));
    if (!header) { at = sign + 1; continue; }
    const type = header[1].toLowerCase();
    const open = header[2];
    const close = open === '{' ? '}' : ')';
    const openPos = sign + header[0].length - 1;
    const entryEnd = scanBalancedBibBlock(text, openPos, open, close, rangeEnd);
    if (type !== 'comment' && type !== 'preamble' && type !== 'string') {
      const keyMatch = /^\s*([^,\s})]+)/.exec(text.slice(openPos + 1, entryEnd));
      if (keyMatch) out.push({ key: keyMatch[1], start: sign, end: entryEnd });
    }
    at = entryEnd;
  }
  return out;
}

type TextRangeItem = { text: string; start: number; end: number; prev?: string; next?: string };

/** Cancel exact-text matches preferring matching neighboring entries (`(prev, next)`,
 *  then `next`, then `prev`, then global), preserving in-order `opcodes` alignment
 *  within each group before canceling reordered exact duplicates via multiset buckets. */
function unmatchedTextItems(oldItems: TextRangeItem[], newItems: TextRangeItem[]): { oldRem: TextRangeItem[]; newRem: TextRangeItem[] } {
  const usedOld = new Uint8Array(oldItems.length);
  const usedNew = new Uint8Array(newItems.length);
  const cancelByGroup = (groupKeyOf: (item: TextRangeItem) => string | null) => {
    const oldGroups = new Map<string, number[]>();
    const newGroups = new Map<string, number[]>();
    for (let i = 0; i < oldItems.length; i++) {
      if (usedOld[i]) continue;
      const g = groupKeyOf(oldItems[i]);
      if (g === null) continue;
      const list = oldGroups.get(g) ?? [];
      list.push(i);
      oldGroups.set(g, list);
    }
    for (let j = 0; j < newItems.length; j++) {
      if (usedNew[j]) continue;
      const g = groupKeyOf(newItems[j]);
      if (g === null) continue;
      const list = newGroups.get(g) ?? [];
      list.push(j);
      newGroups.set(g, list);
    }
    for (const [g, oIdx] of oldGroups) {
      const nIdx = newGroups.get(g);
      if (!nIdx?.length) continue;
      const eqPairs: [number, number][] = [];
      for (const [tag, i1, i2, j1] of opcodes(oIdx.map(i => oldItems[i].text), nIdx.map(j => newItems[j].text))) {
        if (tag !== 'equal') continue;
        for (let k = 0; k < i2 - i1; k++) eqPairs.push([i1 + k, j1 + k]);
      }
      // Globally optimize monotonic LCS match positions within each interval bounded by
      // unique unchanged anchors (`cands[p].length === 1`), minimizing proportional local
      // position distance inside that interval so unrelated comments prepended/appended
      // outside an anchor never skew duplicate matches inside it.
      const lowerBound = (arr: number[], target: number) => {
        let lo = 0, hi = arr.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (arr[mid] < target) lo = mid + 1;
          else hi = mid;
        }
        return lo;
      };
      const anchors: [number, number][] = [];
      if (eqPairs.length > 0) {
        const textPositions = new Map<string, number[]>();
        for (let posJ = 0; posJ < nIdx.length; posJ++) {
          const t = newItems[nIdx[posJ]].text;
          const list = textPositions.get(t) ?? [];
          list.push(posJ);
          textPositions.set(t, list);
        }
        const rawCands = eqPairs.map(([ri]) => textPositions.get(oldItems[oIdx[ri]].text) ?? []);
        const anchorIdx: number[] = [];
        for (let p = 0; p < eqPairs.length; p++) {
          if (rawCands[p].length === 1) {
            eqPairs[p][1] = rawCands[p][0];
            anchorIdx.push(p);
            anchors.push([eqPairs[p][0], rawCands[p][0]]);
          }
        }
        const solveSegment = (segStart: number, segEnd: number, oldLo: number, oldHi: number, newLo: number, newHi: number) => {
          if (segStart > segEnd) return;
          const segLen = segEnd - segStart + 1;
          const segSlices = new Array<{ list: number[]; lo: number; hi: number }>(segLen);
          let totalCands = 0;
          for (let p = segStart; p <= segEnd; p++) {
            const list = rawCands[p];
            const lo = lowerBound(list, newLo + 1);
            const hi = lowerBound(list, newHi);
            const count = hi - lo;
            if (count <= 0) return;
            totalCands += count;
            if (totalCands > 50000) return;
            segSlices[p - segStart] = { list, lo, hi };
          }
          const locOStart = oldLo + 1;
          const locNStart = newLo + 1;
          const locOMax = Math.max(1, (oldHi - 1) - locOStart);
          const locNMax = Math.max(1, (newHi - 1) - locNStart);
          const localDist = (ri: number, rj: number) => Math.abs((ri - locOStart) * locNMax - (rj - locNStart) * locOMax);
          const firstSlice = segSlices[0];
          let prevDp = new Array<number>(firstSlice.hi - firstSlice.lo);
          for (let c = 0; c < prevDp.length; c++) prevDp[c] = localDist(eqPairs[segStart][0], firstSlice.list[firstSlice.lo + c]);
          const back: Int32Array[] = [];
          for (let k = 1; k < segLen; k++) {
            const ri = eqPairs[segStart + k][0];
            const prevSlice = segSlices[k - 1];
            const curSlice = segSlices[k];
            const prevLen = prevSlice.hi - prevSlice.lo;
            const curLen = curSlice.hi - curSlice.lo;
            const curDp = new Array<number>(curLen);
            const curBack = new Int32Array(curLen).fill(-1);
            let ptr = 0;
            let bestPrevCost = Infinity;
            let bestPrevIdx = -1;
            for (let c = 0; c < curLen; c++) {
              const candJ = curSlice.list[curSlice.lo + c];
              while (ptr < prevLen && prevSlice.list[prevSlice.lo + ptr] < candJ) {
                if (prevDp[ptr] < bestPrevCost) {
                  bestPrevCost = prevDp[ptr];
                  bestPrevIdx = ptr;
                }
                ptr++;
              }
              curDp[c] = bestPrevCost + localDist(ri, candJ);
              curBack[c] = bestPrevIdx;
            }
            back.push(curBack);
            prevDp = curDp;
          }
          let bestEnd = 0;
          for (let c = 1; c < prevDp.length; c++) {
            if (prevDp[c] < prevDp[bestEnd]) bestEnd = c;
          }
          if (Number.isFinite(prevDp[bestEnd])) {
            let cur = bestEnd;
            for (let k = segLen - 1; k >= 0; k--) {
              eqPairs[segStart + k][1] = segSlices[k].list[segSlices[k].lo + cur];
              if (k > 0) cur = back[k - 1][cur];
            }
          }
        };
        let prevP = -1;
        let prevOld = -1;
        let prevNew = -1;
        for (const ap of anchorIdx) {
          solveSegment(prevP + 1, ap - 1, prevOld, eqPairs[ap][0], prevNew, eqPairs[ap][1]);
          prevP = ap;
          prevOld = eqPairs[ap][0];
          prevNew = eqPairs[ap][1];
        }
        solveSegment(prevP + 1, eqPairs.length - 1, prevOld, oIdx.length, prevNew, nIdx.length);
      }
      for (const [ri, rj] of eqPairs) {
        usedOld[oIdx[ri]] = 1;
        usedNew[nIdx[rj]] = 1;
      }
      // Compare reordered duplicate candidates first by fewest crossed unique anchors
      // (`|oSlot - nSlot|`, preferring same-interval matches before cross-anchor matches),
      // then by proportional distance inside the tightest enclosing unique-anchor interval.
      const anchorSlot = (pos: number, col: 0 | 1) => {
        let lo = 0, hi = anchors.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (anchors[mid][col] < pos) lo = mid + 1;
          else hi = mid;
        }
        return lo;
      };
      const anchorLocalScore = (posI: number, oSlot: number, posJ: number) => {
        const nSlot = anchorSlot(posJ, 1);
        const crossed = Math.abs(oSlot - nSlot);
        const loIdx = Math.min(oSlot, nSlot) - 1;
        const hiIdx = Math.max(oSlot, nSlot);
        const [oldLo, newLo] = loIdx >= 0 ? anchors[loIdx] : [-1, -1];
        const [oldHi, newHi] = hiIdx < anchors.length ? anchors[hiIdx] : [oIdx.length, nIdx.length];
        const locOStart = oldLo + 1;
        const locNStart = newLo + 1;
        const locOMax = Math.max(1, (oldHi - 1) - locOStart);
        const locNMax = Math.max(1, (newHi - 1) - locNStart);
        const dist = Math.abs((posI - locOStart) / locOMax - (posJ - locNStart) / locNMax);
        return { crossed, dist };
      };
      const buckets = new Map<string, number[]>();
      for (let posJ = 0; posJ < nIdx.length; posJ++) {
        if (usedNew[nIdx[posJ]]) continue;
        const text = newItems[nIdx[posJ]].text;
        const list = buckets.get(text) ?? [];
        list.push(posJ);
        buckets.set(text, list);
      }
      for (let posI = 0; posI < oIdx.length; posI++) {
        if (usedOld[oIdx[posI]]) continue;
        const bucket = buckets.get(oldItems[oIdx[posI]].text);
        if (bucket?.length) {
          const oSlot = anchorSlot(posI, 0);
          let bestIdx = 0;
          let best = anchorLocalScore(posI, oSlot, bucket[0]);
          for (let b = 1; b < bucket.length; b++) {
            const cand = anchorLocalScore(posI, oSlot, bucket[b]);
            if (cand.crossed < best.crossed || (cand.crossed === best.crossed && cand.dist < best.dist)) {
              best = cand;
              bestIdx = b;
            }
          }
          const [pickedPosJ] = bucket.splice(bestIdx, 1);
          usedOld[oIdx[posI]] = 1;
          usedNew[nIdx[pickedPosJ]] = 1;
        }
      }
    }
  };
  cancelByGroup(item => item.prev !== undefined && item.next !== undefined ? `${item.prev}\0${item.next}` : null);
  cancelByGroup(item => item.next !== undefined ? item.next : null);
  cancelByGroup(item => item.prev !== undefined ? item.prev : null);
  cancelByGroup(() => '');
  return {
    oldRem: oldItems.filter((_, i) => !usedOld[i]),
    newRem: newItems.filter((_, j) => !usedNew[j]),
  };
}

/** Field-aware token diff for bibliography text: pairs shared fields by name FIRST
 *  (including order-independent matching when fields are reordered) and refines each
 *  matched field value independently. */
export function bibTokenEdits(prev: string, next: string): Op[] {
  if (prev === next) return [];
  const left = tokenizeBibChunks(prev), right = tokenizeBibChunks(next);
  const lFields = left.filter(c => c.field), rFields = right.filter(c => c.field);
  if (!lFields.length || !rFields.length) return wordPunctEdits(prev, next);
  const orderedPairs: [BibChunk, BibChunk][] = [];
  for (const [ftag, fi1, fi2, fj1] of opcodes(lFields.map(c => c.field!), rFields.map(c => c.field!))) {
    if (ftag !== 'equal') continue;
    for (let k = 0; k < fi2 - fi1; k++) orderedPairs.push([lFields[fi1 + k], rFields[fj1 + k]]);
  }
  const rBuckets = new Map<string, BibChunk[]>();
  for (const rf of rFields) {
    const list = rBuckets.get(rf.field!) ?? [];
    list.push(rf);
    rBuckets.set(rf.field!, list);
  }
  const matchedLeft = new Map<BibChunk, BibChunk>();
  const matchedRight = new Set<BibChunk>();
  for (const lf of lFields) {
    const bucket = rBuckets.get(lf.field!);
    if (bucket?.length) {
      const rf = bucket.shift()!;
      matchedLeft.set(lf, rf);
      matchedRight.add(rf);
    }
  }
  if (!matchedLeft.size) return wordPunctEdits(prev, next);
  const out: Op[] = [];
  // When fields were reordered (more name-matched pairs exist than order-preserving LCS
  // can align) AND every non-punctuation residual between/after fields is pure comment lines
  // (`# ...` or `% ...`), diff shared fields by name and standalone comment gaps separately
  // so unchanged moved fields and comments emit no spurious edits while unparsed syntax is
  // never silently dropped.
  const commentGapsOf = (text: string, fields: BibChunk[]): { text: string; start: number; end: number }[] | null => {
    const gaps: { text: string; start: number; end: number }[] = [];
    const inspect = (start: number, end: number): boolean => {
      const slice = text.slice(start, end);
      if (!/[^\s,})]/u.test(slice)) return true;
      const lines = slice.match(/[^\n]*\n|[^\n]+$/g) ?? [];
      let off = start;
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed && !/^[,\s})]+$/.test(trimmed)) {
          if (!trimmed.startsWith('#') && !trimmed.startsWith('%')) return false;
          gaps.push({ text: trimmed, start: off, end: off + line.length });
        }
        off += line.length;
      }
      return true;
    };
    let pos = fields[0].start;
    for (const f of fields) {
      if (!inspect(pos, f.start)) return null;
      pos = f.end;
    }
    if (!inspect(pos, text.length)) return null;
    return gaps;
  };
  const splitHeadComments = (head: string): { core: string; gaps: { text: string; start: number; end: number }[] } => {
    const gaps: { text: string; start: number; end: number }[] = [];
    const lines = head.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    let off = 0;
    const coreLines: string[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('#') || trimmed.startsWith('%')) {
        gaps.push({ text: trimmed, start: off, end: off + line.length });
      } else {
        coreLines.push(line);
      }
      off += line.length;
    }
    return { core: coreLines.join('').trimEnd(), gaps };
  };
  const lHeadInfo = matchedLeft.size > orderedPairs.length ? splitHeadComments(prev.slice(0, lFields[0].start)) : null;
  const rHeadInfo = lHeadInfo ? splitHeadComments(next.slice(0, rFields[0].start)) : null;
  const lCommentGaps = lHeadInfo ? commentGapsOf(prev, lFields) : null;
  const rCommentGaps = lCommentGaps !== null && rHeadInfo ? commentGapsOf(next, rFields) : null;
  if (matchedLeft.size > orderedPairs.length && lHeadInfo && rHeadInfo && lCommentGaps !== null && rCommentGaps !== null) {
    if (lHeadInfo.core !== rHeadInfo.core) {
      for (const [t, sa, sb, sx, sy] of wordPunctEdits(lHeadInfo.core, rHeadInfo.core)) {
        out.push([t, sa, sb, sx, sy]);
      }
    }
    const allLComments = [...lHeadInfo.gaps, ...lCommentGaps];
    const allRComments = [...rHeadInfo.gaps, ...rCommentGaps];
    for (let idx = 0; idx < lFields.length; idx++) {
      const lf = lFields[idx];
      const rf = matchedLeft.get(lf);
      if (rf) {
        if (lf.text !== rf.text) {
          for (const [t, sa, sb, sx, sy] of wordPunctEdits(lf.text, rf.text)) {
            out.push([t, lf.start + sa, lf.start + sb, rf.start + sx, rf.start + sy]);
          }
        }
      } else {
        const prevMatched = lFields.slice(0, idx).reverse().find(f => matchedLeft.has(f));
        const nextMatched = lFields.slice(idx + 1).find(f => matchedLeft.has(f));
        const nx = prevMatched ? matchedLeft.get(prevMatched)!.end : nextMatched ? matchedLeft.get(nextMatched)!.start : rFields[0].start;
        out.push(['delete', lf.start, lf.end, nx, nx]);
      }
    }
    for (let idx = 0; idx < rFields.length; idx++) {
      const rf = rFields[idx];
      if (matchedRight.has(rf)) continue;
      const lByRight = (target: BibChunk) => lFields.find(f => matchedLeft.get(f) === target);
      const prevMatched = rFields.slice(0, idx).reverse().find(f => matchedRight.has(f));
      const nextMatched = rFields.slice(idx + 1).find(f => matchedRight.has(f));
      const la = prevMatched ? lByRight(prevMatched)!.end : nextMatched ? lByRight(nextMatched)!.start : lFields[0].start;
      out.push(['insert', la, la, rf.start, rf.end]);
    }
    const { oldRem: remLComments, newRem: remRComments } = unmatchedTextItems(allLComments, allRComments);
    for (const [gtag, gi1, gi2, gj1, gj2] of opcodes(remLComments.map(g => g.text), remRComments.map(g => g.text))) {
      if (gtag === 'equal') continue;
      const pairs = Math.min(gi2 - gi1, gj2 - gj1);
      for (let k = 0; k < pairs; k++) {
        out.push(['replace', remLComments[gi1 + k].start, remLComments[gi1 + k].end, remRComments[gj1 + k].start, remRComments[gj1 + k].end]);
      }
      for (let k = gi1 + pairs; k < gi2; k++) {
        const na = gj2 < remRComments.length ? remRComments[gj2].start : next.length;
        out.push(['delete', remLComments[k].start, remLComments[k].end, na, na]);
      }
      for (let k = gj1 + pairs; k < gj2; k++) {
        const oa = gi2 < remLComments.length ? remLComments[gi2].start : prev.length;
        out.push(['insert', oa, oa, remRComments[k].start, remRComments[k].end]);
      }
    }
    out.sort((a, b) => a[1] - b[1] || a[3] - b[3]);
    return out;
  }
  const emitSegment = (la: number, lb: number, ra: number, rb: number, insideField: boolean) => {
    const oSeg = prev.slice(la, lb), nSeg = next.slice(ra, rb);
    if (oSeg === nSeg) return;
    if (!oSeg) { out.push(['insert', la, lb, ra, rb]); return; }
    if (!nSeg) { out.push(['delete', la, lb, ra, rb]); return; }
    if (insideField) {
      for (const [t, sa, sb, sx, sy] of wordPunctEdits(oSeg, nSeg)) {
        out.push([t, la + sa, la + sb, ra + sx, ra + sy]);
      }
      return;
    }
    const lHasField = lFields.some(f => f.start >= la && f.end <= lb);
    const rHasField = rFields.some(f => f.start >= ra && f.end <= rb);
    if (lHasField && rHasField) {
      // Disjoint unmatched fields on both sides (e.g. title replaced by volume):
      // trim only non-word leading/trailing punctuation so unrelated fields never cross-align.
      let p = 0;
      const maxP = Math.min(oSeg.length, nSeg.length);
      while (p < maxP && oSeg[p] === nSeg[p] && !/[\p{L}\p{N}_]/u.test(oSeg[p])) p++;
      let s = 0;
      const maxS = Math.min(oSeg.length - p, nSeg.length - p);
      while (s < maxS && oSeg[oSeg.length - 1 - s] === nSeg[nSeg.length - 1 - s] && !/[\p{L}\p{N}_]/u.test(oSeg[oSeg.length - 1 - s])) s++;
      if (la + p < lb - s || ra + p < rb - s) {
        out.push(['replace', la + p, lb - s, ra + p, rb - s]);
      }
      return;
    }
    for (const [t, sa, sb, sx, sy] of wordPunctEdits(oSeg, nSeg)) {
      out.push([t, la + sa, la + sb, ra + sx, ra + sy]);
    }
  };
  let lp = 0, rp = 0;
  for (const [lf, rf] of orderedPairs) {
    emitSegment(lp, lf.start, rp, rf.start, false);
    emitSegment(lf.start, lf.end, rf.start, rf.end, true);
    lp = lf.end;
    rp = rf.end;
  }
  emitSegment(lp, prev.length, rp, next.length, false);
  return out;
}

/** Refine a bibliography line-replace op to token-level changed spans. Aligns entries by
 *  key first (handling same-line, partially overlapping, and partial-entry prefixes) so
 *  shared entries are refined independently without ever aligning fields across entries.
 *  Returns `null` if entry boundaries cannot be cleanly partitioned; returns `[]` when
 *  refinement succeeded with no semantic field changes (e.g. pure field reordering). */
export function refineBibReplaceOp(file: string, oldSlice: string, newSlice: string, oldBase: number, newBase: number): Op[] | null {
  const split = (s: string) => s.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const lineOffsets = (s: string) => {
    const out = [0];
    for (const line of split(s)) out.push(out.at(-1)! + line.length);
    return out;
  };
  // Use physical entry line ranges only (excluding `@string` macro dependency lines)
  // so macro-dependent entries partition cleanly in document order.
  const physicalEntries = (text: string) => {
    if (!/\.(?:bib|ya?ml)$/i.test(file)) return [];
    const lineCount = split(text).length;
    return parseBibliography(text, file).map(entry => ({
      key: entry.key,
      start: Math.max(0, Math.min(entry.lines[0] - 1, lineCount)),
      end: Math.max(0, Math.min(entry.lines[1], lineCount)),
    }));
  };
  const oldEntries = physicalEntries(oldSlice);
  const newEntries = physicalEntries(newSlice);
  const oldKeys = oldEntries.map(e => e.key);
  const newKeys = newEntries.map(e => e.key);
  const isBibFile = /\.bib$/i.test(file);
  // Only bypass entry/gap partitioning when neither slice contains an entry header AND
  // neither contains top-level BibTeX directives (`@string`/`@comment`/`@preamble`), so
  // macro-only / directive-only bibliography files still receive order-independent gap
  // cancellation while pure partial-entry slices go straight to `bibTokenEdits`.
  const hasBibDirective = isBibFile && /@(?:string|comment|preamble)\s*[{(]/i.test(`${oldSlice}\n${newSlice}`);
  if (!oldKeys.length && !newKeys.length && !hasBibDirective) {
    const sub = bibTokenEdits(oldSlice, newSlice);
    return sub.map(([t, a, b, x, y]): Op => [t, oldBase + a, oldBase + b, newBase + x, newBase + y]);
  }
  const oldOff = lineOffsets(oldSlice), newOff = lineOffsets(newSlice);
  const spansOf = (entries: { key: string; start: number; end: number }[], offsets: number[], text: string) => {
    const outSpans: { key: string; start: number; end: number }[] = [];
    for (let i = 0; i < entries.length; ) {
      const e = entries[i];
      if (!e.key || e.start < 0 || e.end < e.start || e.end >= offsets.length) return null;
      let groupEnd = e.end;
      let j = i + 1;
      while (j < entries.length && entries[j].start < groupEnd) {
        if (!entries[j].key || entries[j].start < 0 || entries[j].end < entries[j].start || entries[j].end >= offsets.length) return null;
        if (entries[j].end > groupEnd) groupEnd = entries[j].end;
        j++;
      }
      if (j - i > 1 && /\.bib$/i.test(file)) {
        const ranges = sameLineBibEntryRanges(text, offsets[e.start], offsets[groupEnd]);
        if (ranges.length !== j - i) return null;
        for (let k = 0; k < ranges.length; k++) {
          if (ranges[k].key !== entries[i + k].key) return null;
          const item = k + 1 === ranges.length && !/\S/.test(text.slice(ranges[k].end, offsets[groupEnd]))
            ? { ...ranges[k], end: offsets[groupEnd] }
            : ranges[k];
          if (outSpans.length && item.start < outSpans.at(-1)!.end) return null;
          outSpans.push(item);
        }
      } else {
        let start = offsets[e.start];
        let end = offsets[e.end];
        if (/\.bib$/i.test(file)) {
          const lineRanges = sameLineBibEntryRanges(text, start, end);
          const exact = lineRanges.find(item => item.key === e.key);
          if (exact) {
            start = exact.start;
            if (/\S/.test(text.slice(exact.end, end))) end = exact.end;
          }
        }
        if (outSpans.length && start < outSpans.at(-1)!.end) return null;
        outSpans.push({ key: e.key, start, end });
      }
      i = j;
    }
    return outSpans;
  };
  const rawOldSpans = spansOf(oldEntries, oldOff, oldSlice);
  const rawNewSpans = spansOf(newEntries, newOff, newSlice);
  if (!rawOldSpans || !rawNewSpans) return null;
  // Promote named `@string{name=...}` directives in `.bib` gaps into keyed spans
  // (`\0string:<name>`) so edited macros preserve stable identity and separate surrounding
  // comments cleanly, even when macro values change in the same turn.
  const withStringSpans = (text: string, spans: { key: string; start: number; end: number }[]) => {
    if (!isBibFile) return spans;
    const merged: { key: string; start: number; end: number }[] = [];
    const scanStrings = (lo: number, hi: number) => {
      let pos = lo;
      while (pos < hi) {
        const sign = text.indexOf('@', pos);
        if (sign < 0 || sign >= hi) break;
        const lineStart = text.lastIndexOf('\n', sign - 1) + 1;
        if (text.slice(Math.max(pos, lineStart), sign).includes('%')) {
          const nl = text.indexOf('\n', sign);
          pos = nl < 0 || nl >= hi ? hi : nl + 1;
          continue;
        }
        const m = /^@string\s*([{(])/i.exec(text.slice(sign, hi));
        if (!m) { pos = sign + 1; continue; }
        const open = m[1];
        const close = open === '{' ? '}' : ')';
        const openPos = sign + m[0].length - 1;
        const end = scanBalancedBibBlock(text, openPos, open, close, hi);
        const nameMatch = /^\s*([^\s=,{}()"#%]+)\s*=/.exec(text.slice(openPos + 1, end));
        if (nameMatch) merged.push({ key: `\0string:${nameMatch[1].toLowerCase()}`, start: sign, end });
        pos = end;
      }
    };
    let pos = 0;
    for (const sp of spans) {
      if (sp.start > pos) scanStrings(pos, sp.start);
      merged.push(sp);
      pos = sp.end;
    }
    if (pos < text.length) scanStrings(pos, text.length);
    return merged;
  };
  const oldSpans = withStringSpans(oldSlice, rawOldSpans);
  const newSpans = withStringSpans(newSlice, rawNewSpans);
  const oldSpanKeys = oldSpans.map(s => s.key);
  const newSpanKeys = newSpans.map(s => s.key);
  const out: Op[] = [];
  const emitSegment = (oa: number, ob: number, na: number, nb: number, refine: boolean) => {
    const oSeg = oldSlice.slice(oa, ob), nSeg = newSlice.slice(na, nb);
    if (oSeg === nSeg) return;
    if (!oSeg) { out.push(['insert', oldBase + oa, oldBase + ob, newBase + na, newBase + nb]); return; }
    if (!nSeg) { out.push(['delete', oldBase + oa, oldBase + ob, newBase + na, newBase + nb]); return; }
    if (refine) {
      for (const [t, sa, sb, sx, sy] of bibTokenEdits(oSeg, nSeg)) {
        out.push([t, oldBase + oa + sa, oldBase + oa + sb, newBase + na + sx, newBase + na + sy]);
      }
    } else {
      out.push(['replace', oldBase + oa, oldBase + ob, newBase + na, newBase + nb]);
    }
  };
  // Pair complete entries and `@string` macros by key (preferring order-independent matching
  // when blocks were reordered) and diff remaining non-entry gaps independently.
  const keyOps = opcodes(oldSpanKeys, newSpanKeys);
  const orderedEntryMatches = keyOps.reduce((sum, [tag, i1, i2]) => sum + (tag === 'equal' ? i2 - i1 : 0), 0);
  const newEntryBuckets = new Map<string, typeof newSpans>();
  for (const ne of newSpans) {
    const list = newEntryBuckets.get(ne.key) ?? [];
    list.push(ne);
    newEntryBuckets.set(ne.key, list);
  }
  const unorderedOldEntry = new Map<typeof oldSpans[number], typeof newSpans[number]>();
  const unorderedNewEntries = new Set<typeof newSpans[number]>();
  for (const oe of oldSpans) {
    const bucket = newEntryBuckets.get(oe.key);
    if (bucket?.length) {
      const ne = bucket.shift()!;
      unorderedOldEntry.set(oe, ne);
      unorderedNewEntries.add(ne);
    }
  }
  const matchedOldEntry = new Map<typeof oldSpans[number], typeof newSpans[number]>();
  const matchedNewToOld = new Map<typeof newSpans[number], typeof oldSpans[number]>();
  if (unorderedOldEntry.size > orderedEntryMatches) {
    for (const [oe, ne] of unorderedOldEntry) {
      matchedOldEntry.set(oe, ne);
      matchedNewToOld.set(ne, oe);
    }
  } else {
    for (const [tag, i1, i2, j1] of keyOps) {
      if (tag !== 'equal') continue;
      for (let k = 0; k < i2 - i1; k++) {
        const oe = oldSpans[i1 + k], ne = newSpans[j1 + k];
        matchedOldEntry.set(oe, ne);
        matchedNewToOld.set(ne, oe);
      }
    }
  }
  const gapItemsInRange = (text: string, rangeStart: number, rangeEnd: number): { text: string; start: number; end: number }[] => {
    const items: { text: string; start: number; end: number }[] = [];
    const flushPlain = (pStart: number, pEnd: number) => {
      const raw = text.slice(pStart, pEnd);
      const lead = raw.length - raw.trimStart().length;
      const trimmed = raw.trim();
      if (!trimmed) return;
      items.push({ text: trimmed, start: pStart + lead, end: pStart + lead + trimmed.length });
    };
    let pos = rangeStart;
    let plainStart = -1;
    while (pos < rangeEnd) {
      if (/\s/.test(text[pos])) { pos++; continue; }
      const lineStart = text.lastIndexOf('\n', pos - 1) + 1;
      const atLineStart = !/\S/.test(text.slice(Math.max(rangeStart, lineStart), pos));
      if (atLineStart && (text[pos] === '#' || (isBibFile && text[pos] === '%'))) {
        if (plainStart >= 0) { flushPlain(plainStart, pos); plainStart = -1; }
        let lineEnd = text.indexOf('\n', pos);
        if (lineEnd < 0 || lineEnd > rangeEnd) lineEnd = rangeEnd;
        flushPlain(pos, lineEnd);
        pos = lineEnd < rangeEnd ? lineEnd + 1 : rangeEnd;
        continue;
      }
      if (isBibFile && text[pos] === '@') {
        const m = /^@(?:string|comment|preamble)\s*([{(])/i.exec(text.slice(pos, rangeEnd));
        if (m) {
          if (plainStart >= 0) { flushPlain(plainStart, pos); plainStart = -1; }
          const open = m[1];
          const close = open === '{' ? '}' : ')';
          const end = scanBalancedBibBlock(text, pos + m[0].length - 1, open, close, rangeEnd);
          flushPlain(pos, end);
          pos = end;
          continue;
        }
      }
      if (plainStart < 0) plainStart = pos;
      let nextEnd = pos + 1;
      while (nextEnd < rangeEnd && text[nextEnd] !== '\n') {
        if (isBibFile && text[nextEnd] === '@' && /^@(?:string|comment|preamble)\s*[{(]/i.test(text.slice(nextEnd, rangeEnd))) break;
        nextEnd++;
      }
      pos = nextEnd < rangeEnd && text[nextEnd] === '\n' ? nextEnd + 1 : nextEnd;
    }
    if (plainStart >= 0) flushPlain(plainStart, rangeEnd);
    return items;
  };
  const matchedOldId = new Map<typeof oldSpans[number], string>();
  const matchedNewId = new Map<typeof newSpans[number], string>();
  let nextPairId = 1;
  for (const [oe, ne] of matchedOldEntry) {
    const id = String(nextPairId++);
    matchedOldId.set(oe, id);
    matchedNewId.set(ne, id);
  }
  const nonEmptyGaps = (text: string, spans: typeof oldSpans, idOf: Map<typeof oldSpans[number], string>): TextRangeItem[] => {
    const gaps: TextRangeItem[] = [];
    const nextMatchedId: string[] = new Array(spans.length + 1).fill('');
    let nextId = '';
    for (let idx = spans.length - 1; idx >= 0; idx--) {
      const id = idOf.get(spans[idx]);
      if (id) nextId = id;
      nextMatchedId[idx] = nextId;
    }
    let prevId = '';
    let pos = 0;
    for (let idx = 0; idx < spans.length; idx++) {
      const sp = spans[idx];
      if (sp.start > pos) {
        const next = nextMatchedId[idx];
        for (const item of gapItemsInRange(text, pos, sp.start)) {
          gaps.push({ ...item, prev: prevId, next });
        }
      }
      const id = idOf.get(sp);
      if (id) prevId = id;
      pos = sp.end;
    }
    if (pos < text.length) {
      for (const item of gapItemsInRange(text, pos, text.length)) {
        gaps.push({ ...item, prev: prevId, next: '' });
      }
    }
    return gaps;
  };
  const nextOldMatch: (typeof newSpans[number] | undefined)[] = new Array(oldSpans.length);
  let nextMappedNew: typeof newSpans[number] | undefined;
  for (let idx = oldSpans.length - 1; idx >= 0; idx--) {
    nextOldMatch[idx] = nextMappedNew;
    const mapped = matchedOldEntry.get(oldSpans[idx]);
    if (mapped) nextMappedNew = mapped;
  }
  let prevMappedNew: typeof newSpans[number] | undefined;
  for (let idx = 0; idx < oldSpans.length; idx++) {
    const oe = oldSpans[idx];
    const ne = matchedOldEntry.get(oe);
    if (ne) {
      if (oldSlice.slice(oe.start, oe.end).trimEnd() !== newSlice.slice(ne.start, ne.end).trimEnd()) {
        emitSegment(oe.start, oe.end, ne.start, ne.end, true);
      }
      prevMappedNew = ne;
    } else {
      const nextM = nextOldMatch[idx];
      const nx = prevMappedNew ? prevMappedNew.end : nextM ? nextM.start : (newSpans[0]?.start ?? newSlice.length);
      out.push(['delete', oldBase + oe.start, oldBase + oe.end, newBase + nx, newBase + nx]);
    }
  }
  const nextNewMatch: (typeof oldSpans[number] | undefined)[] = new Array(newSpans.length);
  let nextMappedOld: typeof oldSpans[number] | undefined;
  for (let idx = newSpans.length - 1; idx >= 0; idx--) {
    nextNewMatch[idx] = nextMappedOld;
    const mapped = matchedNewToOld.get(newSpans[idx]);
    if (mapped) nextMappedOld = mapped;
  }
  let prevMappedOld: typeof oldSpans[number] | undefined;
  for (let idx = 0; idx < newSpans.length; idx++) {
    const ne = newSpans[idx];
    const oe = matchedNewToOld.get(ne);
    if (oe) {
      prevMappedOld = oe;
      continue;
    }
    const nextM = nextNewMatch[idx];
    const oa = prevMappedOld ? prevMappedOld.end : nextM ? nextM.start : (oldSpans[0]?.start ?? oldSlice.length);
    out.push(['insert', oldBase + oa, oldBase + oa, newBase + ne.start, newBase + ne.end]);
  }
  const { oldRem: oldGaps, newRem: newGaps } = unmatchedTextItems(
    nonEmptyGaps(oldSlice, oldSpans, matchedOldId),
    nonEmptyGaps(newSlice, newSpans, matchedNewId),
  );
  for (const [gtag, gi1, gi2, gj1, gj2] of opcodes(oldGaps.map(g => g.text), newGaps.map(g => g.text))) {
    if (gtag === 'equal') continue;
    const pairs = Math.min(gi2 - gi1, gj2 - gj1);
    for (let k = 0; k < pairs; k++) {
      emitSegment(oldGaps[gi1 + k].start, oldGaps[gi1 + k].end, newGaps[gj1 + k].start, newGaps[gj1 + k].end, true);
    }
    for (let k = gi1 + pairs; k < gi2; k++) {
      const na = gj2 < newGaps.length ? newGaps[gj2].start : newSlice.length;
      emitSegment(oldGaps[k].start, oldGaps[k].end, na, na, false);
    }
    for (let k = gj1 + pairs; k < gj2; k++) {
      const oa = gi2 < oldGaps.length ? oldGaps[gi2].start : oldSlice.length;
      emitSegment(oa, oa, newGaps[k].start, newGaps[k].end, false);
    }
  }
  out.sort((a, b) => a[1] - b[1] || a[3] - b[3]);
  return out;
}

function lineEdits(file: string, prev: string, next: string): Op[] {
  // Partition bibliography files by entry key first so multiline field reorderings
  // (including trailing-comma lines that line-diff splits into separate delete/insert ops)
  // are compared within each entry without cross-aligning fields across entries.
  if (prev && next) {
    const whole = refineBibReplaceOp(file, prev, next, 0, 0);
    if (whole !== null) return whole;
  }
  const split = (s: string) => s.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const left = split(prev), right = split(next);
  const offsets = (lines: string[]) => {
    const out = [0];
    for (const line of lines) out.push(out.at(-1)! + line.length);
    return out;
  };
  const l = offsets(left), r = offsets(right);
  const out: Op[] = [];
  for (const [tag, i, j, x, y] of opcodes(left, right)) {
    if (tag === 'equal') continue;
    const a = l[i], b = l[j], nx = r[x], ny = r[y];
    if (tag === 'replace' && a < b && nx < ny) {
      const refined = refineBibReplaceOp(file, prev.slice(a, b), next.slice(nx, ny), a, nx);
      if (refined !== null) {
        out.push(...refined);
        continue;
      }
    }
    out.push([tag, a, b, nx, ny]);
  }
  return out;
}

/** Derive declared links directly from a single-note worker's exact file diff (used by Collaboration mode assign/race clusters), recording both exact baseline offsets (with baseHash) and a uniquely-identifying snippet (expanding same-line first, then across lines when needed) so identical replacements in separate paragraphs or bibliography entries never cross-link in Round 1 or later rounds. */
export function declaredLinksFromDiff(note: number, base: Record<string, string>, updated: Record<string, string>): DeclaredNoteLink[] {
  if (!Number.isInteger(note) || note < 1) return [];
  const edits: DeclaredNoteLinkEdit[] = [];
  const isUnique = (source: string, snippet: string) => {
    const first = source.indexOf(snippet);
    return first >= 0 && source.indexOf(snippet, first + 1) < 0;
  };
  const expandWindow = (source: string, start: number, end: number, minBound: number, maxBound: number, radius: number, allowNewlines: boolean, isBib: boolean, stopAtBibEntry = true) => {
    // When expanding across lines, stop at blank-line paragraph/entry boundaries
    // (and next BibTeX @entry boundary in .bib files) so context never bleeds into
    // a neighboring paragraph or bibliography entry.
    let loBound = minBound, hiBound = maxBound;
    let bibEntryStart: number | null = null;
    if (allowNewlines) {
      const before = source.slice(minBound, start);
      const prevBreak = before.search(/\r?\n[ \t]*\r?\n(?!.*?\r?\n[ \t]*\r?\n)/s);
      if (prevBreak >= 0) {
        const match = before.slice(prevBreak).match(/^\r?\n[ \t]*\r?\n/);
        loBound = Math.max(loBound, minBound + prevBreak + (match ? match[0].length : 2));
      }
      const after = source.slice(end, maxBound);
      const nextBreak = after.search(/\r?\n[ \t]*\r?\n/);
      if (nextBreak >= 0) hiBound = Math.min(hiBound, end + nextBreak);
      if (isBib && stopAtBibEntry) {
        const beforeSlice = source.slice(loBound, start);
        const prevEntry = beforeSlice.search(/(?:^|\r?\n)[ \t]*@[a-zA-Z]+(?![\s\S]*\r?\n[ \t]*@[a-zA-Z]+)/);
        if (prevEntry >= 0) {
          const nl = beforeSlice.slice(prevEntry).match(/^\r?\n/);
          loBound = Math.max(loBound, loBound + prevEntry + (nl ? nl[0].length : 0));
          bibEntryStart = loBound;
        }
        const nextEntry = source.slice(end, hiBound).search(/\r?\n[ \t]*@[a-zA-Z]+/);
        if (nextEntry >= 0) hiBound = Math.min(hiBound, end + nextEntry);
      }
    }
    let lo = start, hi = end;
    const minLo = isBib && bibEntryStart !== null && start - bibEntryStart <= 2000
      ? bibEntryStart
      : Math.max(loBound, start - radius);
    const maxHi = Math.min(hiBound, end + radius);
    while (lo > minLo && (allowNewlines || source[lo - 1] !== '\n')) lo--;
    while (lo > loBound && (allowNewlines || source[lo - 1] !== '\n') && /[\p{L}\p{N}_]/u.test(source[lo - 1])) lo--;
    while (hi < maxHi && (allowNewlines || source[hi] !== '\n')) hi++;
    while (hi < hiBound && (allowNewlines || source[hi] !== '\n') && /[\p{L}\p{N}_]/u.test(source[hi])) hi++;
    const raw = source.slice(lo, hi);
    const lead = raw.length - raw.trimStart().length;
    const snippet = raw.trim();
    const trimLo = lo + lead;
    const spanStart = Math.max(0, Math.min(snippet.length, start - trimLo));
    const spanEnd = Math.max(spanStart, Math.min(snippet.length, end - trimLo));
    return { snippet, span: [spanStart, spanEnd] as [number, number] };
  };
  const normLen = (s: string) => s.replace(/[^\p{L}\p{N}]+/gu, '').length;
  const pickWindow = (prev: string, a: number, b: number, prevMin: number, prevMax: number, next: string, x: number, y: number, nextMin: number, nextMax: number, isBib: boolean): { radius: number; allowNewlines: boolean; stopAtBibEntry: boolean; crossOps: boolean } => {
    const prevUnique = (s: string) => Boolean(s) && normLen(s) >= 4 && isUnique(prev, s);
    const nextUnique = (s: string) => Boolean(s) && normLen(s) >= 4 && isUnique(next, s);
    for (const crossOps of [false, true]) {
      const pMin = crossOps ? 0 : prevMin;
      const pMax = crossOps ? prev.length : prevMax;
      const nMin = crossOps ? 0 : nextMin;
      const nMax = crossOps ? next.length : nextMax;
      for (const stopAtBibEntry of (isBib ? [true, false] : [true])) {
        for (const allowNewlines of (isBib ? [true] : [false, true])) {
          for (const radius of [16, 32, 64, 128, 280]) {
            const p = expandWindow(prev, a, b, pMin, pMax, radius, allowNewlines, isBib, stopAtBibEntry).snippet;
            const n = x < y ? expandWindow(next, x, y, nMin, nMax, radius, allowNewlines, isBib, stopAtBibEntry).snippet : '';
            if (prevUnique(p) && (x < y ? nextUnique(n) : true)) return { radius, allowNewlines, stopAtBibEntry, crossOps };
          }
        }
      }
    }
    return { radius: 280, allowNewlines: true, stopAtBibEntry: true, crossOps: false };
  };
  for (const [file, next] of Object.entries(updated)) {
    const prev = base[file] ?? '';
    if (prev === next) continue;
    const isBib = file.toLowerCase().endsWith('.bib') || isHayagrivaYaml(file, prev, next);
    const baseHash = createHash('sha256').update(prev, 'utf8').digest('hex');
    const ops = isBib ? lineEdits(file, prev, next) : textEdits(prev, next);
    for (let k = 0; k < ops.length; k++) {
      const [, a, b, x, y] = ops[k];
      const prevMin = k > 0 ? ops[k - 1][2] : 0;
      const prevMax = k + 1 < ops.length ? ops[k + 1][1] : prev.length;
      const nextMin = k > 0 ? ops[k - 1][4] : 0;
      const nextMax = k + 1 < ops.length ? ops[k + 1][3] : next.length;
      const { radius, allowNewlines, stopAtBibEntry, crossOps } = pickWindow(prev, a, b, prevMin, prevMax, next, x, y, nextMin, nextMax, isBib);
      const added = x < y ? expandWindow(next, x, y, crossOps ? 0 : nextMin, crossOps ? next.length : nextMax, radius, allowNewlines, isBib, stopAtBibEntry) : null;
      const removed = a < b ? expandWindow(prev, a, b, crossOps ? 0 : prevMin, crossOps ? prev.length : prevMax, radius, allowNewlines, isBib, stopAtBibEntry) : null;
      const clean = validEdit({
        file,
        ...(added?.snippet ? { text: added.snippet, textSpan: added.span } : {}),
        ...(removed?.snippet ? { removed: removed.snippet, removedSpan: removed.span } : {}),
        oldRange: [a, b],
        baseHash,
      });
      if (clean) edits.push(clean);
    }
  }
  return edits.length ? mergeDeclaredNoteLinks([{ note, edits }]) : [];
}
