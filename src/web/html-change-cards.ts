import { diffLines, diffWords } from 'diff';

// One uncommitted change, the same unit the PDF comparison decides: the
// server computes it from source alone (no PDF build), and deciding it
// here stages or reverts exactly what Changes would.
export interface HtmlChangeCard {
  id: string; signature: string; file: string; status: string; kind: string;
  wholeFile: boolean; lines: [number, number]; oldLines: [number, number];
  before: string; after: string; truncated: boolean;
  decision: 'accepted' | 'pending';
}
export interface HtmlChangesUndo { id: string; changes: string[] }
export interface HtmlChangesState { decisionLock: string | null; units: HtmlChangeCard[]; undo?: HtmlChangesUndo | null }

// Source text as readable prose for the inline diff: commands drop their
// name and keep their argument, math keeps its source, comments go. The
// exact source stays one tap away in the change list; this is for reading
// what changed, not for editing it.
export function readableSource(text: string): string {
  return text
    .replace(/(^|[^\\])%.*$/gm, '$1')
    .replace(/\\(?:begin|end)\{[^}]*\}/g, ' ')
    .replace(/\\[a-zA-Z@]+\*?(?:\[[^\]]*\])?/g, ' ')
    .replace(/[{}$]/g, '')
    .replace(/~/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface DiffSegment { text: string; added?: boolean; removed?: boolean }

// Word-level before/after segments for one change, via jsdiff (already a
// dependency): removed words struck through, added words highlighted, in
// one flowing passage like the PDF comparison's marks.
export function diffSegments(before: string, after: string): DiffSegment[] {
  const oldText = readableSource(before), newText = readableSource(after);
  if (!oldText && !newText) return [];
  if (!oldText) return [{ text: newText, added: true }];
  if (!newText) return [{ text: oldText, removed: true }];
  return diffWords(oldText, newText).map(part => ({
    text: part.value, ...(part.added ? { added: true } : part.removed ? { removed: true } : {}),
  }));
}

const markupTokens = (text: string) => JSON.stringify({
  commands: text.match(/\\(?:begin|end)\{[^}]*\}|\\(?:[a-zA-Z@]+\*?|.)/g) ?? [],
  comments: text.match(/%[^\n]*/g) ?? [],
  symbols: text.match(/[{}$~]/g) ?? [],
});
const formulaSource = /\$[^$]*\$|\\\[|\\\(|\\begin\{(?:equation|align|gather|multline|math|displaymath)\*?\}/;

// Whether readable prose would hide part of this change: formatting or
// command edits, comments, formulas, a whole-file or non-text change, or a
// truncated excerpt all need the exact source beside the prose summary.
export function needsSourceDiff(before: string, after: string, options: { truncated?: boolean; wholeFile?: boolean; kind?: string } = {}): boolean {
  if (options.truncated || options.wholeFile) return true;
  if (options.kind && options.kind !== 'text') return true;
  if (before === after) return false;
  if (readableSource(before) === readableSource(after)) return true;
  if (markupTokens(before) !== markupTokens(after)) return true;
  return formulaSource.test(before) || formulaSource.test(after);
}

// Exact source differences, preserving commands, braces, math and whitespace.
export function rawDiffSegments(before: string, after: string): DiffSegment[] {
  if (before === after) return [];
  if (!before) return [{ text: after, added: true }];
  if (!after) return [{ text: before, removed: true }];
  return diffLines(before, after).map(part => ({
    text: part.value, ...(part.added ? { added: true } : part.removed ? { removed: true } : {}),
  }));
}
