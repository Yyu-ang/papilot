// Find over the framed manuscript's text nodes as one stream, the way the
// PDF find reads a page's text layer: a phrase split by inline markup
// (emphasis, a citation, inline maths) is still one phrase, and the text
// inside formulas counts. The caller collects the segments — one per text
// node, in document order, with a break before a segment that starts a new
// block — and maps the returned segment offsets back to DOM ranges.
//
// Matching folds the differences the two renderings introduce: ligatures
// and compatibility characters expand (NFKC, so a non-breaking space is a
// space), the minus sign and prime a formula prints answer to the hyphen
// and apostrophe a reader types, and invisible math operators and soft
// hyphens vanish. Query whitespace matches any run of whitespace,
// including a block break.
export interface FindSegment { text: string; breakBefore?: boolean }
export interface FindMatch {
  startSegment: number; startOffset: number;
  endSegment: number; endOffset: number;
}

const FOLDS: Record<string, string> = {
  '\u2212': '-', // minus sign
  '\u2032': "'", // prime
  '\u2018': "'", '\u2019': "'",
  '\u201c': '"', '\u201d': '"',
  '\u00ad': '', // soft hyphen
  '\u2061': '', '\u2062': '', '\u2063': '', '\u2064': '', // invisible math operators
};

function foldChar(char: string): string {
  if (char in FOLDS) return FOLDS[char]!;
  return char.normalize('NFKC');
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function findInSegments(segments: FindSegment[], query: string): FindMatch[] {
  const words = [...query].map(foldChar).join('').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  // The folded stream, with each character's segment and offset in the
  // original text; a block break is a newline belonging to no segment.
  let stream = '';
  const segmentOf: number[] = [], offsetOf: number[] = [];
  segments.forEach((segment, index) => {
    if (segment.breakBefore && stream && !stream.endsWith('\n')) {
      stream += '\n'; segmentOf.push(-1); offsetOf.push(0);
    }
    let offset = 0;
    for (const char of segment.text) {
      const folded = foldChar(char);
      // One map entry per UTF-16 unit, so stream indices line up.
      for (let unit = 0; unit < folded.length; unit++) {
        segmentOf.push(index); offsetOf.push(offset);
      }
      stream += folded;
      offset += char.length;
    }
  });
  const pattern = new RegExp(words.map(escapeRegExp).join('\\s+'), 'gi');
  const matches: FindMatch[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(stream))) {
    if (!match[0].length) { pattern.lastIndex++; continue; }
    const from = match.index, to = match.index + match[0].length;
    let start = from;
    while (start < to && segmentOf[start] === -1) start++;
    let end = to - 1;
    while (end > start && segmentOf[end] === -1) end--;
    if (segmentOf[start] === -1) continue;
    const endSegment = segmentOf[end]!;
    // The end offset steps past the last matched character of the original
    // text, which a folded expansion (a ligature) shares with its pieces.
    const endText = segments[endSegment]!.text;
    const endOffset = offsetOf[end]! + (endText.codePointAt(offsetOf[end]!)! > 0xffff ? 2 : 1);
    matches.push({
      startSegment: segmentOf[start]!, startOffset: offsetOf[start]!,
      endSegment, endOffset,
    });
  }
  return matches;
}
