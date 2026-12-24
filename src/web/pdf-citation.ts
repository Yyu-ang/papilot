type Box = Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom' | 'width' | 'height'>;
type CitationText = {
  width: number;
  spans: { text: string; rect: Box; bounds: (start: number, end: number) => Box }[];
};

// PDF.js often puts an entire sentence in one span. Measure the words and
// punctuation in the gap without treating the period inside "et al." as a
// sentence boundary. A comma or opening delimiter can precede the year.
function sameCitationLine(a: Box, b: Box, { spans }: CitationText) {
  if (b.left <= a.right) return true;
  for (const { text, rect, bounds } of spans) {
    const middle = (rect.top + rect.bottom) / 2;
    if (middle <= a.top || middle >= a.bottom || rect.right <= a.right || rect.left >= b.left) continue;
    for (const match of text.matchAll(/[\p{L}\p{N}]+|[^\s,(\[]/gu)) {
      const token = bounds(match.index, match.index + match[0].length);
      const center = (token.left + token.right) / 2;
      if (center <= a.right || center >= b.left) continue;
      // Range measurements can put the last period just outside a tight
      // author link. Only allow this before a year, never another author.
      if (match[0] === '.' && center - a.right <= 0.15 * rect.height
        && /^\s*[(\[\p{N}]/u.test(text.slice(match.index + 1))) continue;
      return false;
    }
  }
  return true;
}

// Annotations omit the prose between two uses of the same reference. Only
// join successive lines when the link ends one line and starts the next.
function wrapsCitation(a: Box, b: Box, { spans, width }: CitationText) {
  let first: number | undefined, second: number | undefined, textHeight = 0;
  let above = -Infinity, below = Infinity, aboveHeight = 0, belowHeight = 0;
  let lineStart = a.left, lineEnd = a.right;
  for (const { text, rect } of spans) {
    const middle = (rect.top + rect.bottom) / 2;
    // A closing delimiter can be narrower than the annotation padding.
    // A comma before a wrapped year or an opening delimiter is fine.
    if (middle > a.top && middle < a.bottom && rect.left <= a.right + a.height / 2) {
      const overhang = rect.right - a.right;
      // With zero link padding the period in “et al.” ends exactly at
      // the link edge. Only punctuation beyond that edge closes a cite.
      if (overhang > rect.height * 0.08 && /[)\].;]\s*$/.test(text)) return false;
      if (overhang > rect.height * (/[,(\[]\s*$/.test(text) ? 0.5 : 0.25)) return false;
    }
    if (middle > b.top && middle < b.bottom && rect.right >= b.left - b.height / 2) {
      const opening = /^\s*[(\[]/.test(text);
      if (rect.left < b.left - rect.height * (opening ? 0.5 : 0.25)) return false;
    }
    if (rect.right <= b.left || rect.left >= a.right) continue;
    if (middle < a.top) {
      if (middle > above) { above = middle; aboveHeight = rect.height; }
    } else if (middle <= a.bottom) {
      lineStart = Math.min(lineStart, rect.left);
      lineEnd = Math.max(lineEnd, rect.right);
      if (rect.right > a.left) { first = middle; textHeight = rect.height; }
    } else if (middle < b.top) return false; // intervening line in this column
    else if (middle <= b.bottom) {
      lineEnd = Math.max(lineEnd, rect.right);
      if (rect.left < b.right) second = middle;
    } else if (middle < below) { below = middle; belowHeight = rect.height; }
  }
  // Without both text runs, accept only a close, unambiguous line reset.
  if (first === undefined || second === undefined) return b.left < a.left && b.top - a.top < 1.6 * a.height;
  // Estimate room on these two lines only. A following paragraph may
  // reset both the measure and the leading. Allow narrow hanging paragraphs
  // while avoiding a reset between two very short paragraph-ending lines.
  const measure = Math.max(lineEnd - lineStart, Math.min(12 * textHeight, width / 3));
  const full = lineStart + measure - a.right < b.width + textHeight / 2;
  if (!full && b.left > lineStart + textHeight) return false;
  // The preceding body line establishes this paragraph's pitch. Consult
  // the next one only when the first line could have held both fragments.
  const step = second - first;
  if (step > 2.8 * textHeight) return false;
  const body = (height: number) => height >= 0.85 * textHeight && height <= 1.15 * textHeight;
  if (body(aboveHeight) && first - above <= 2.8 * textHeight) return step <= (first - above) * 1.25;
  return full || !body(belowHeight) || step <= (below - second) * 1.25;
}

export function continuesCitation(a: Box, b: Box, text: CitationText) {
  const gap = b.left - a.right, step = b.top - a.top;
  if (Math.abs(step) < a.height / 2) return Math.abs(gap) < a.height && sameCitationLine(a, b, text);
  return step >= a.height / 2 && b.left < a.right && wrapsCitation(a, b, text);
}
