export type Rect = [number, number, number, number];
export type SliceBox = { left: number; top: number; right: number; bottom: number; width: number; height: number };

const unit = (v: number) => Math.max(0, Math.min(1, v));
const SLICE_KEY = /^(\d+):slice:(partial:)?(\d+):(-?\d+(?:\.\d+)?):(-?\d+(?:\.\d+)?):(-?\d+(?:\.\d+)?):(-?\d+(?:\.\d+)?)$/;

// Remap persisted slice notes whose original slice key was split or reshaped
// (e.g. upgrading from full-width slices to per-column slices) onto matching
// slices of the same round/page using their page-coordinate intersection.
export function projectSliceNote(
  note: { strip: string; rects: Rect[]; paper?: { page: number; rects: Rect[] } },
  layer: { key: string; kind: 'strip' | 'compare' | 'slice'; round: number; partial?: boolean; slicePage?: number; sliceBox?: SliceBox },
  exactMatchExists: boolean,
): Rect[] | null {
  if (note.strip === layer.key) return note.rects;
  if (exactMatchExists || layer.kind !== 'slice' || !layer.sliceBox) return null;
  const match = SLICE_KEY.exec(note.strip);
  if (!match) return null;
  const oldRound = Number(match[1]),
    oldPartial = Boolean(match[2]),
    oldPage = Number(match[3]),
    oldL = Number(match[4]),
    oldT = Number(match[5]),
    oldR = Number(match[6]),
    oldB = Number(match[7]);
  if (oldRound !== layer.round || oldPartial !== Boolean(layer.partial) || oldPage !== layer.slicePage) return null;
  const sb = layer.sliceBox,
    sw = sb.right - sb.left,
    sh = sb.bottom - sb.top;
  if (!(sw > 0 && sh > 0)) return null;
  const oldW = oldR - oldL,
    oldH = oldB - oldT;
  let pageRects: Rect[];
  if (oldW > 0 && oldH > 0) {
    pageRects = note.rects.map(([x0, y0, x1, y1]): Rect => [
      oldL + x0 * oldW,
      oldT + y0 * oldH,
      oldL + x1 * oldW,
      oldT + y1 * oldH,
    ]);
  } else if (note.paper && note.paper.page === oldPage && note.paper.rects.length && sb.width > 0 && sb.height > 0) {
    pageRects = note.paper.rects.map(([x0, y0, x1, y1]): Rect => [
      x0 * sb.width,
      y0 * sb.height,
      x1 * sb.width,
      y1 * sb.height,
    ]);
  } else {
    return null;
  }
  const projected: Rect[] = [];
  for (const [px0, py0, px1, py1] of pageRects) {
    const ix0 = Math.max(px0, sb.left),
      iy0 = Math.max(py0, sb.top),
      ix1 = Math.min(px1, sb.right),
      iy1 = Math.min(py1, sb.bottom);
    if (ix1 > ix0 + 0.01 && iy1 > iy0 + 0.01) {
      projected.push([
        unit((ix0 - sb.left) / sw),
        unit((iy0 - sb.top) / sh),
        unit((ix1 - sb.left) / sw),
        unit((iy1 - sb.top) / sh),
      ]);
    }
  }
  return projected.length ? projected : null;
}

// Text layers report one rectangle per span; join those on the same line so a
// selection is stored and highlighted line by line.
export function mergeLines(rects: Rect[]) {
  const lines: Rect[] = [];
  for (const r of [...rects].sort((a, b) => a[1] - b[1] || a[0] - b[0])) {
    const line = lines.find(l => Math.abs((l[1] + l[3]) / 2 - (r[1] + r[3]) / 2) < Math.min(l[3] - l[1], r[3] - r[1]) / 2 && r[0] <= l[2] + 0.02);
    if (line) { line[0] = Math.min(line[0], r[0]); line[1] = Math.min(line[1], r[1]); line[2] = Math.max(line[2], r[2]); line[3] = Math.max(line[3], r[3]); }
    else lines.push([...r]);
  }
  return lines;
}

// The glyph a finger points at: the nearest box, preferring the touched line.
// Boxes are null for spaces, and points farther than `reach` select nothing.
export function nearestGlyph(boxes: (Rect | null)[], x: number, y: number, reach = Infinity) {
  let best = -1, score = reach;
  boxes.forEach((box, i) => {
    if (!box) return;
    const [left, top, right, bottom] = box;
    const distance = 4 * Math.max(top - y, 0, y - bottom) + Math.max(left - x, 0, x - right);
    if (distance < score) { score = distance; best = i; }
  });
  return best;
}

// The word around a glyph: the run of non-space glyphs on its line.
export function wordAround(glyphs: { text: string; line: unknown }[], index: number): [number, number] {
  const line = glyphs[index].line, inWord = (i: number) => glyphs[i]?.line === line && !/\s/u.test(glyphs[i].text);
  let from = index, to = index;
  while (inWord(from - 1)) from--;
  while (inWord(to + 1)) to++;
  return [from, to];
}
