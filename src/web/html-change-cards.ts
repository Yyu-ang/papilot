import { diffLines, diffWords } from 'diff';

// One uncommitted change, the same unit the PDF comparison decides: the
// server computes it from source alone (no PDF build), and deciding it
// here stages or reverts exactly what Changes would.
export interface HtmlChangeCard {
  id: string;
  signature: string;
  file: string;
  status: string;
  kind: string;
  wholeFile: boolean;
  lines: [number, number];
  oldLines: [number, number];
  before: string;
  after: string;
  truncated: boolean;
  decision: 'accepted' | 'pending';
}

export interface HtmlChangesUndo {
  id: string;
  changes: string[];
}

export interface HtmlChangesState {
  decisionLock: string | null;
  units: HtmlChangeCard[];
  undo?: HtmlChangesUndo | null;
}

export interface DiffSegment {
  text: string;
  added?: boolean;
  removed?: boolean;
}

// Prose reflow changes spaces and newlines, not words; a word diff of the
// exact text would mark the wrap as a change. Only whitespace runs are
// collapsed here -- every character of the change itself stays in the diff.
const prose = (text: string) => text.replace(/\s+/g, ' ').trim();

// Word-level before/after segments for one change, via jsdiff (already a
// dependency): removed words struck through, added words highlighted, in
// one flowing passage like the PDF comparison's marks. The text is the
// source itself, never a rewritten excerpt.
export function diffSegments(before: string, after: string): DiffSegment[] {
  const oldText = prose(before);
  const newText = prose(after);
  if (!oldText && !newText) return [];
  if (!oldText) return [{ text: newText, added: true }];
  if (!newText) return [{ text: oldText, removed: true }];
  return diffWords(oldText, newText).map(part => ({
    text: part.value,
    ...(part.added ? { added: true } : part.removed ? { removed: true } : {}),
  }));
}

// Any LaTeX or math markup means a word diff of readable prose would alter or
// hide the source change: citation keys, labels and table specs must not be
// shown as prose, and command or formula edits must stay verbatim.
const markup = /[\\{}$~%]/;

// Whether readable prose would hide part of this change: formatting or
// command edits, comments, formulas, a whole-file or non-text change, a
// whitespace-only reflow or a truncated excerpt all need the exact source
// beside the prose summary.
export function needsSourceDiff(
  before: string,
  after: string,
  options: { truncated?: boolean; wholeFile?: boolean; kind?: string } = {},
): boolean {
  if (options.truncated || options.wholeFile) return true;
  if (options.kind && options.kind !== 'text') return true;
  if (before === after) return false;
  if (markup.test(before) || markup.test(after)) return true;
  // Line wrapping or spacing alone is a source change the word diff would hide.
  return prose(before) === prose(after);
}

// Exact source differences, preserving commands, braces, math and whitespace.
// Removed and added lines always end at a line boundary of their own, even
// when the excerpt has no trailing newline, so a preformatted diff never
// merges the old and new source onto one line.
export function rawDiffSegments(before: string, after: string): DiffSegment[] {
  if (before === after) return [];
  if (!before) return [{ text: after, added: true }];
  if (!after) return [{ text: before, removed: true }];
  const parts = diffLines(before, after);
  return parts.map((part, index) => {
    const changed = Boolean(part.added || part.removed);
    const last = index === parts.length - 1;
    const text = changed && !last && !part.value.endsWith('\n') ? part.value + '\n' : part.value;
    return { text, ...(part.added ? { added: true } : part.removed ? { removed: true } : {}) };
  });
}

// --- Where a change sits on the page -------------------------------------
export interface ChangeAnchor {
  file: string;
  lines: [number, number];
}

export interface ChangePlacement {
  host: number | null;
  position: 'after' | 'before';
  mark: boolean;
}

const overlaps = (a: [number, number], b: [number, number]) => a[0] <= b[1] && b[0] <= a[1];
// Source files may be anchored with or without the paper-root prefix.
const sameFile = (a: string, b: string) => a === b || a.endsWith('/' + b) || b.endsWith('/' + a);

// A deletion has no text on the working-tree side: its new line range is
// empty at the line where the removed text used to start. A block deletion
// (a whole paragraph, heading or row) belongs at the boundary where the
// removed passage sat and must not mark the following passage as changed;
// a deletion within one line still belongs to that line's passage.
export const isBlockDeletion = (card: Pick<HtmlChangeCard, 'before' | 'after' | 'lines'>) =>
  !card.after && card.lines[0] === card.lines[1] && /\r?\n/.test(card.before);

export function cardMarksAnchor(
  card: Pick<HtmlChangeCard, 'file' | 'before' | 'after' | 'lines'>,
  anchor: ChangeAnchor,
): boolean {
  if (!sameFile(card.file, anchor.file) || !overlaps(card.lines, anchor.lines)) return false;
  if (!card.after && card.lines[0] === card.lines[1]) {
    const pos = card.lines[0];
    // An inline deletion marks the passage it sits on; a block deletion only
    // marks a passage that spans across its position (e.g. a table row).
    return isBlockDeletion(card) ? anchor.lines[0] < pos || anchor.lines[1] > pos : true;
  }
  return true;
}

// The inline diff block's host: the passage a change belongs to, or for a
// block deletion the passage before (or after) the removed boundary, in
// document order. `null` means the page has no place for it (e.g. preamble).
export function changePlacement(
  card: Pick<HtmlChangeCard, 'file' | 'before' | 'after' | 'lines'>,
  anchors: ChangeAnchor[],
): ChangePlacement {
  const same = anchors.flatMap((anchor, index) => (sameFile(card.file, anchor.file) ? [{ anchor, index }] : []));
  if (!card.after && card.lines[0] === card.lines[1]) {
    const pos = card.lines[0];
    const overlapping = same.filter(({ anchor }) => anchor.lines[0] <= pos && pos <= anchor.lines[1]);
    if (!isBlockDeletion(card)) {
      if (overlapping.length) return { host: overlapping[0].index, position: 'after', mark: true };
    } else {
      const container = overlapping
        .filter(({ anchor }) => anchor.lines[0] < pos || anchor.lines[1] > pos)
        .sort((a, b) => a.anchor.lines[1] - a.anchor.lines[0] - (b.anchor.lines[1] - b.anchor.lines[0]))[0];
      if (container) return { host: container.index, position: 'after', mark: true };
    }
    const previous = same
      .filter(({ anchor }) => anchor.lines[1] < pos)
      .sort((a, b) => b.anchor.lines[1] - a.anchor.lines[1])[0];
    if (previous) return { host: previous.index, position: 'after', mark: false };
    const next = same.find(({ anchor }) => anchor.lines[0] >= pos);
    return next ? { host: next.index, position: 'before', mark: false } : { host: null, position: 'after', mark: false };
  }
  const host = same.find(({ anchor }) => overlaps(card.lines, anchor.lines));
  return host ? { host: host.index, position: 'after', mark: true } : { host: null, position: 'after', mark: false };
}
