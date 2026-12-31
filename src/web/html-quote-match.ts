// Choosing which passage element a note's quote names in the HTML view.
// Pure scoring, kept out of html-reading.tsx's DOM walk so the rules
// (longest matched text, coverage, source distance, ties) can be tested
// without a document. Anything that cannot be told apart from a repeated
// passage is reported as ambiguous instead of picking one silently.

export interface QuoteCandidateInput {
  /** The element's normalized text (lowercase letters/digits, single spaces). */
  text: string;
  /** The same text with spaces removed, for quotes a PDF printed hyphenated. */
  compact: string;
  /** Whether the element carries a stamped source anchor. */
  anchored: boolean;
  /** Document order, the last tie-breaker. */
  order: number;
  /** Source-line distance from the note's anchor, Infinity when unknown. */
  gap: number;
}

export interface QuoteSelection {
  /** Index into the candidate list of the element to show. */
  best: number;
  /** Another passage matches equally well and nothing tells them apart. */
  ambiguous: boolean;
}

export function selectQuoteCandidate(quote: string, candidates: QuoteCandidateInput[],
  related: (a: number, b: number) => boolean, preferUnstamped: boolean): QuoteSelection | null {
  const compact = quote.replace(/ /g, '');
  if (compact.length < 4) return null;
  const scored: { index: number; score: number; gap: number; matched: number }[] = [];
  let best = -1, bestScore = 0, bestGap = Infinity;
  for (let index = 0; index < candidates.length; index++) {
    const candidate = candidates[index]!;
    const text = candidate.compact;
    if (text.length < 4) continue;
    let matched = 0;
    if (text.includes(compact)) matched = compact.length;
    else if (compact.includes(text)) {
      // The element's whole text (a heading, say) inside a longer quote.
      // A short common word inside any quote is not a placement.
      if (text.length < 8 && text.length * 2 < compact.length) continue;
      matched = text.length;
    } else if (compact.length >= 16 && text.includes(compact.slice(0, 24))) {
      // The quote's opening words in the element; extend to the longest
      // quote prefix the element carries, so a fuller match scores more.
      let low = 24, high = compact.length;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (text.includes(compact.slice(0, mid))) low = mid; else high = mid - 1;
      }
      matched = low;
    } else continue;
    if (matched < 4) continue;
    // Longest matched text wins, weighted by how much of the element it
    // covers: the entry/heading itself beats a container quoting it, and
    // a contents line carrying the title loses to the title heading.
    const coverage = matched / text.length;
    let score = Math.min(matched, 240) * (0.5 + coverage) + (matched / compact.length) * 10;
    if (preferUnstamped ? !candidate.anchored : candidate.anchored) score *= 1.02;
    const gap = candidate.gap;
    scored.push({ index, score, gap, matched });
    if (best < 0 || score > bestScore * 1.01
      || (score >= bestScore * 0.99 && (gap < bestGap
        || (gap === bestGap && (candidate.text.length < candidates[best]!.text.length
          || (candidate.text.length === candidates[best]!.text.length && candidate.order < candidates[best]!.order)))))) {
      best = index; bestScore = Math.max(bestScore, score); bestGap = gap;
    }
  }
  if (best < 0) return null;
  const bestMatched = scored.find(entry => entry.index === best)!.matched;
  // Two repeated passages (matched the same text, nothing telling their
  // source distance apart) are ambiguous even when surrounding words give
  // one element slightly fuller coverage; a container and its own passage
  // are one placement, not two.
  const ambiguous = scored.some(entry => entry.index !== best
    && !related(entry.index, best)
    && ((Math.abs(entry.score - bestScore) <= bestScore * 0.01
        && entry.gap === bestGap && candidates[entry.index]!.text.length === candidates[best]!.text.length)
      || (entry.matched === bestMatched && entry.gap === bestGap)));
  return { best, ambiguous };
}
