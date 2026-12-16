// Word-level anchoring for HTML notes, modelled on the triple-selector
// design Hypothesis uses (TextPositionSelector offsets, a
// TextQuoteSelector with prefix/suffix context, and fuzzy re-anchoring
// when both drift) without taking the dependency: a note stores the
// quote's offsets in its element's normalized text plus ~32 characters
// of context on each side, and locating tries the offsets first, then
// the quote disambiguated by that context, then a folded/fuzzy match
// for quotes that came from the PDF (hyphenation, accents, ligatures).
// Everything here is pure text work; html-reading.tsx owns the DOM.

import type { Annotation, TextSpan } from '../shared.ts';

export type { TextSpan };

/** Context kept on each side of a span, as Hypothesis keeps 32. */
export const SPAN_CONTEXT = 32;

/** The one normalization quotes and offsets share: collapse whitespace. */
export const normalizeSpanText = (value: string) => value.replace(/\s+/g, ' ').trim();

export interface SpanSegment { text: string }
export interface NormalizedText {
  text: string;
  /** Per normalized character: which segment it came from, and where. */
  segmentOf: number[];
  offsetOf: number[];
}

/** Join text-node segments into normalized text with a way back to each
 *  character's segment and offset (whitespace runs become one space
 *  owned by the run's first character; the ends are trimmed). */
export function buildNormalized(segments: SpanSegment[]): NormalizedText {
  let text = '';
  const segmentOf: number[] = [], offsetOf: number[] = [];
  let pendingSpace: { segment: number; offset: number } | null = null;
  segments.forEach((segment, index) => {
    for (let offset = 0; offset < segment.text.length; offset++) {
      const char = segment.text[offset]!;
      if (/\s/.test(char)) {
        if (text && !pendingSpace) pendingSpace = { segment: index, offset };
        continue;
      }
      if (pendingSpace) {
        text += ' ';
        segmentOf.push(pendingSpace.segment);
        offsetOf.push(pendingSpace.offset);
        pendingSpace = null;
      }
      text += char;
      segmentOf.push(index);
      offsetOf.push(offset);
    }
  });
  return { text, segmentOf, offsetOf };
}

/** Normalized offset of a (segment, offset) boundary: the first
 *  normalized character at or after it, or the text length at the end. */
function normalizedOffset(normalized: NormalizedText, segment: number, offset: number): number {
  for (let index = 0; index < normalized.text.length; index++) {
    const at = normalized.segmentOf[index]!;
    if (at > segment || (at === segment && normalized.offsetOf[index]! >= offset)) return index;
  }
  return normalized.text.length;
}

function spanAt(normalized: NormalizedText, start: number, end: number): TextSpan | undefined {
  // Trim boundary spaces so the span is exactly the quoted words.
  while (start < end && normalized.text[start] === ' ') start++;
  while (end > start && normalized.text[end - 1] === ' ') end--;
  if (end <= start) return undefined;
  const before = normalized.text.slice(Math.max(0, start - SPAN_CONTEXT), start);
  const after = normalized.text.slice(end, end + SPAN_CONTEXT);
  return { start, end, ...(before ? { before } : {}), ...(after ? { after } : {}) };
}

/** The span a selection covers, from its segment boundaries. */
export function spanFromSelection(normalized: NormalizedText,
  startSegment: number, startOffset: number, endSegment: number, endOffset: number): TextSpan | undefined {
  const start = normalizedOffset(normalized, startSegment, startOffset);
  // The end boundary is exclusive: the normalized offset just past the
  // last selected character. A boundary inside a whitespace run still
  // counts the run's collapsed space only when text follows it inside
  // the selection, which spanAt's trim then removes.
  let end = normalizedOffset(normalized, endSegment, endOffset);
  if (end > start && normalized.segmentOf[end - 1] === endSegment
    && normalized.offsetOf[end - 1]! >= endOffset) end--;
  return spanAt(normalized, start, end);
}

/** The word at (or nearest after, then before) a caret boundary: a
 *  sticky point highlights the word it was dropped beside. */
export function spanFromCaret(normalized: NormalizedText, segment: number, offset: number): TextSpan | undefined {
  const at = normalizedOffset(normalized, segment, offset);
  const word = /[\p{L}\p{N}]+/gu;
  let match: RegExpExecArray | null, previous: [number, number] | null = null;
  while ((match = word.exec(normalized.text))) {
    const start = match.index, end = start + match[0].length;
    if (at >= start && at <= end) return spanAt(normalized, start, end);
    if (start > at) return spanAt(normalized, start, end);
    previous = [start, end];
  }
  return previous ? spanAt(normalized, previous[0], previous[1]) : undefined;
}

/** Per-segment pieces of a normalized span, for wrapping each text node
 *  separately so a span crossing inline markup stays intact. */
export function piecesForSpan(normalized: NormalizedText, start: number, end: number):
  { segment: number; from: number; to: number }[] {
  const pieces: { segment: number; from: number; to: number }[] = [];
  for (let index = start; index < end; index++) {
    const segment = normalized.segmentOf[index]!, offset = normalized.offsetOf[index]!;
    const last = pieces[pieces.length - 1];
    if (last && last.segment === segment && last.to === offset) last.to = offset + 1;
    else pieces.push({ segment, from: offset, to: offset + 1 });
  }
  return pieces;
}

// --- Locating a note's words in an element's normalized text ---

const occurrences = (text: string, needle: string): number[] => {
  const found: number[] = [];
  if (!needle) return found;
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) found.push(at);
  return found;
};

/** How well the context around a candidate matches the stored context:
 *  characters of `before` ending right before it plus characters of
 *  `after` starting right after it. */
function contextScore(text: string, start: number, end: number, span?: TextSpan): number {
  let score = 0;
  const before = span?.before || '', after = span?.after || '';
  while (score < before.length && start - score - 1 >= 0
    && text[start - score - 1] === before[before.length - score - 1]) score++;
  let tail = 0;
  while (tail < after.length && text[end + tail] === after[tail]) tail++;
  return score + tail;
}

function bestOccurrence(text: string, needle: string, span?: TextSpan): [number, number] | null {
  const found = occurrences(text, needle);
  if (!found.length) return null;
  let best = found[0]!, bestScore = -1;
  for (const at of found) {
    const score = contextScore(text, at, at + needle.length, span);
    // The stored offset breaks remaining ties toward the original spot.
    const near = span ? -Math.min(Math.abs(at - span.start), 999) / 1000 : 0;
    if (score + near > bestScore) { best = at; bestScore = score + near; }
  }
  return [best, best + needle.length];
}

// Case, accents, punctuation and spacing differences (a PDF quote's
// hyphenation, a heading's numbering) must not defeat the match: fold
// both sides to lowercase alphanumerics and single spaces, remembering
// where each folded character sits in the original.
function foldWithMap(value: string): { text: string; map: number[] } {
  let text = '';
  const map: number[] = [];
  let pendingSpace = -1;
  for (let index = 0; index < value.length; index++) {
    const folded = value[index]!.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
    for (const char of folded) {
      if (/[\p{L}\p{N}]/u.test(char)) {
        if (pendingSpace >= 0 && text) { text += ' '; map.push(pendingSpace); }
        pendingSpace = -1;
        text += char;
        map.push(index);
      } else if (pendingSpace < 0) pendingSpace = index;
    }
  }
  return { text, map };
}

function foldedOccurrence(text: string, quote: string, span?: TextSpan): [number, number] | null {
  const foldedText = foldWithMap(text), foldedQuote = foldWithMap(quote).text;
  if (foldedQuote.length < 2) return null;
  // The whole quote, then its opening words: a quote capped at 500
  // characters, or one whose tail the HTML renders differently, still
  // lands on its opening.
  for (const needle of [foldedQuote, foldedQuote.slice(0, 60).trimEnd(), foldedQuote.slice(0, 32).trimEnd()]) {
    if (needle.length < 8 && needle !== foldedQuote) continue;
    const found = occurrences(foldedText.text, needle);
    if (!found.length) continue;
    let best = found[0]!, bestScore = -1;
    for (const at of found) {
      const start = foldedText.map[at]!;
      const score = contextScore(text, start, start + needle.length, span)
        + (span ? -Math.min(Math.abs(start - span.start), 999) / 1000 : 0);
      if (score > bestScore) { best = at; bestScore = score; }
    }
    const start = foldedText.map[best]!;
    const lastFolded = best + needle.length - 1;
    let end = foldedText.map[lastFolded]! + 1;
    // A prefix match highlights only the words it actually matched.
    if (needle === foldedQuote) end = Math.min(text.length, end);
    return [start, end];
  }
  // Spacing itself differs (a PDF quote's hyphenated line break splits a
  // word the HTML keeps whole): match with spaces removed entirely.
  const compactText = { text: '', map: [] as number[] };
  [...foldedText.text].forEach((char, index) => {
    if (char !== ' ') { compactText.text += char; compactText.map.push(foldedText.map[index]!); }
  });
  const compactQuote = foldedQuote.replace(/ /g, '');
  if (compactQuote.length >= 8) {
    const at = compactText.text.indexOf(compactQuote.slice(0, 80));
    if (at >= 0) {
      const start = compactText.map[at]!;
      const end = compactText.map[at + Math.min(compactQuote.length, 80) - 1]! + 1;
      return [start, Math.min(text.length, end)];
    }
  }
  return null;
}

/** A sticky point's quote carries ‸ between the words around the tap;
 *  the highlighted word is the one after the marker (or before it). */
function pointOccurrence(text: string, quote: string): [number, number] | null {
  const marker = quote.indexOf('\u2038');
  if (marker < 0) return null;
  const head = normalizeSpanText(quote.slice(0, marker)).slice(-60);
  const tail = normalizeSpanText(quote.slice(marker + 1)).slice(0, 60);
  const wordAt = (at: number): [number, number] | null => {
    const rest = text.slice(at);
    const after = /^\s*([\p{L}\p{N}]+)/u.exec(rest);
    if (after) return [at + after[0].length - after[1]!.length, at + after[0].length];
    const before = /([\p{L}\p{N}]+)\s*$/u.exec(text.slice(0, at));
    return before ? [at - before[0].length, at - before[0].length + before[1]!.length] : null;
  };
  if (head && tail) {
    for (const at of occurrences(text, head)) {
      const gap = text.slice(at + head.length, at + head.length + tail.length + 2);
      if (gap.replace(/^\s+/, '').startsWith(tail.slice(0, 24)))
        return wordAt(at + head.length);
    }
  }
  if (tail) {
    const at = text.indexOf(tail.slice(0, 40));
    if (at >= 0) return wordAt(at);
  }
  if (head) {
    const at = text.lastIndexOf(head.slice(-40));
    if (at >= 0) return wordAt(at + head.slice(-40).length);
  }
  return null;
}

/**
 * Where a note's words sit in `text` (an element's normalized text), or
 * null when they cannot be placed and the note stays element-level.
 * Order, after Hypothesis: stored offsets when they still validate
 * (the slice is the quote, or the stored context still surrounds it),
 * then the quote disambiguated by context, then folded/fuzzy matching.
 * A bibliography quote's citation key and a point quote's marker are
 * not part of the element's text.
 */
export function locateSpan(text: string, quote: string, span?: TextSpan): [number, number] | null {
  if (!text) return null;
  const cleaned = normalizeSpanText((quote || '').replace(/^\[@[^\]]+\]\s*/, ''));
  const isPoint = cleaned.includes('\u2038');
  if (span && span.start >= 0 && span.end > span.start && span.end <= text.length) {
    const slice = text.slice(span.start, span.end);
    const context = contextScore(text, span.start, span.end, span);
    const contextWanted = (span.before?.length || 0) + (span.after?.length || 0);
    if (slice === cleaned || cleaned.startsWith(slice) || slice.startsWith(cleaned)
      || (contextWanted > 0 && context >= Math.min(contextWanted, 8))
      || (isPoint && slice.trim())) return [span.start, span.end];
  }
  if (isPoint) {
    const point = pointOccurrence(text, cleaned);
    if (point) return point;
  }
  if (cleaned.length >= 2) {
    const exact = bestOccurrence(text, cleaned, span);
    if (exact) return exact;
    // A quote longer than the element (a region over several passages,
    // capped at 500) may still open inside this element.
    if (cleaned.length > text.length) {
      const opening = bestOccurrence(text, cleaned.slice(0, Math.min(120, text.length)).trimEnd(), span);
      if (opening) return opening;
    }
    return foldedOccurrence(text, cleaned, span);
  }
  return null;
}

// --- Word-level marks ---
// A note's words are wrapped in <mark> pieces, one per text node the span
// crosses, so inline markup (emphasis, citations) stays intact and the
// highlight follows the words through any reflow. <mark> is the semantic
// element for a marked passage and works in every mobile browser; the CSS
// Custom Highlight API (modern-web-guidance "highlight-text-ranges") is
// newly available and presentational only, so it stays with find, whose
// matches are transient. Segments are the element's text nodes minus
// interface badges and a formula's TeX annotation; creation and display
// collect them the same way, so stored offsets line up with the display.
export interface ElementText { nodes: Text[]; normalized: NormalizedText }
export function elementText(element: Element): ElementText {
  const doc = element.ownerDocument;
  const filter = doc.defaultView?.NodeFilter ?? NodeFilter;
  const walker = doc.createTreeWalker(element, filter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (node.parentElement?.closest('script,style,noscript,textarea,annotation,.katex-html,.papilot-evidence-tag,.papilot-inflight-tag'))
      continue;
    nodes.push(node);
  }
  return { nodes, normalized: buildNormalized(nodes.map(node => ({ text: node.nodeValue || '' }))) };
}
/** The span a live selection covers inside `element`, if it lies there. */
export function selectionSpan(element: Element, range: Range): TextSpan | undefined {
  const { nodes, normalized } = elementText(element);
  let startSegment = -1, startOffset = 0, endSegment = -1, endOffset = 0;
  nodes.forEach((node, index) => {
    if (!range.intersectsNode(node)) return;
    if (startSegment < 0) {
      startSegment = index;
      startOffset = node === range.startContainer ? range.startOffset : 0;
    }
    endSegment = index;
    endOffset = node === range.endContainer ? range.endOffset : (node.nodeValue || '').length;
  });
  if (startSegment < 0) return undefined;
  return spanFromSelection(normalized, startSegment, startOffset, endSegment, endOffset);
}
export type WordNote = Pick<Annotation, 'id' | 'quote' | 'textSpan' | 'kind' | 'group'>;
/** Wrap each note's located words in marks; returns the ids painted at
 *  word level. The rest (region, whole passage, unlocatable quote) stay
 *  element-level. Formula and SVG text cannot hold a mark without
 *  breaking its rendering, so the formula element itself is highlighted. */
export function paintWordMarks(element: Element, notes: WordNote[], activeId: string): Set<string> {
  const painted = new Set<string>();
  const doc = element.ownerDocument;
  for (const note of notes) {
    // Recollect per note: wrapping splits text nodes, and the next
    // note's offsets must be read from the document as it now stands
    // (the normalized text itself never changes).
    const { nodes, normalized } = elementText(element);
    // A quote longer than this element spans several passages (a region
    // mark): it stays element-level rather than highlighting its opening.
    const quoteLength = note.quote.replace(/^\[@[^\]]+\]\s*/, '').replace(/\s+/g, ' ').trim().length;
    if (!note.textSpan && note.kind !== 'point' && quoteLength > normalized.text.length) continue;
    const located = locateSpan(normalized.text, note.quote, note.textSpan);
    if (!located) continue;
    const [start, end] = located;
    // A span covering (nearly) the whole element is a region or
    // whole-passage mark; the element bar says that better than a
    // paragraph-long highlight.
    if (end - start >= normalized.text.length * 0.92) continue;
    const pieces = piecesForSpan(normalized, start, end).reverse();
    let wrapped = false;
    for (const piece of pieces) {
      const node = nodes[piece.segment]!;
      const formula = node.parentElement?.closest('math,svg');
      if (formula) {
        formula.classList.add('papilot-note-math');
        if (note.kind === 'delete') formula.classList.add('papilot-note-delete');
        const ids = (formula.getAttribute('data-papilot-note-mark') || '').split(' ').filter(Boolean);
        if (!ids.includes(note.id)) formula.setAttribute('data-papilot-note-mark', [...ids, note.id].join(' '));
        wrapped = true;
        continue;
      }
      let target = node;
      if (piece.from > 0) target = target.splitText(piece.from);
      if (piece.to - piece.from < (target.nodeValue || '').length) target.splitText(piece.to - piece.from);
      const mark = doc.createElement('mark');
      mark.className = 'papilot-note'
        + (note.kind === 'delete' ? ' papilot-note-delete' : note.kind === 'point' ? ' papilot-note-point' : note.group ? ' papilot-note-group' : '')
        + (note.id === activeId ? ' papilot-note-active' : '');
      mark.dataset.papilotNoteId = note.id;
      target.replaceWith(mark);
      mark.append(target);
      wrapped = true;
    }
    if (wrapped) painted.add(note.id);
  }
  return painted;
}
/** Remove every word mark, restoring the original text nodes (no
 *  normalize: find ranges pointing into them keep their nodes). */
export function clearWordMarks(doc: Document): boolean {
  let cleared = false;
  for (const mark of doc.querySelectorAll('mark.papilot-note')) {
    mark.replaceWith(...mark.childNodes);
    cleared = true;
  }
  for (const formula of doc.querySelectorAll('.papilot-note-math')) {
    formula.classList.remove('papilot-note-math', 'papilot-note-delete');
    formula.removeAttribute('data-papilot-note-mark');
    cleared = true;
  }
  return cleared;
}

