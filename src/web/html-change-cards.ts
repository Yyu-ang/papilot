import { diffWords } from 'diff';

// One uncommitted change, the same unit the PDF comparison decides: the
// server computes it from source alone (no PDF build), and deciding it
// here stages or reverts exactly what Changes would.
export interface HtmlChangeCard {
  id: string; signature: string; file: string; status: string; kind: string;
  wholeFile: boolean; lines: [number, number]; oldLines: [number, number];
  before: string; after: string; truncated: boolean;
  decision: 'accepted' | 'pending';
}
export interface HtmlChangesState { decisionLock: string | null; units: HtmlChangeCard[] }

// Source text as readable prose for the inline diff: commands drop their
// name and keep their argument, math keeps its source, comments go. The
// exact source stays one tap away in Changes; this is for reading what
// changed, not for editing it.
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
