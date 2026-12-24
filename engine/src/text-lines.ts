import type { Rect, TextGlyph, TextLine } from "./types.ts";

// 1/1024 pt quantization aligns cleanly with half-point (0.5 pt) rounding
// boundaries (`Math.round(x * 2) / 2`) while keeping sub-0.001 pt precision.
const SCALE = 1024;

function quantize(v: number): number {
  return Math.floor(v * SCALE);
}

/** Encode per-character glyph boxes into a compact delta representation while
 *  preserving exact glyph boundaries (including ligatures and surrogate pairs)
 *  and precomputing the line's union bounding box. */
export function encodeTextLine(chars: readonly TextGlyph[]): TextLine {
  let text = "";
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  const delta = new Array<number>(chars.length * 4);
  let hasMultiUnit = false;
  let px0 = 0,
    py0 = 0,
    px1 = 0,
    py1 = 0;

  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    text += ch.text;
    if (ch.text.length !== 1) hasMultiUnit = true;
    const [rx0, ry0, rx1, ry1] = ch.rect;
    if (rx0 < x0) x0 = rx0;
    if (ry0 < y0) y0 = ry0;
    if (rx1 > x1) x1 = rx1;
    if (ry1 > y1) y1 = ry1;
    const qx0 = quantize(rx0),
      qy0 = quantize(ry0),
      qx1 = quantize(rx1),
      qy1 = quantize(ry1);
    const base = i * 4;
    delta[base] = qx0 - px0;
    delta[base + 1] = qy0 - py0;
    delta[base + 2] = qx1 - px1;
    delta[base + 3] = qy1 - py1;
    px0 = qx0;
    py0 = qy0;
    px1 = qx1;
    py1 = qy1;
  }

  const rect: Rect = chars.length
    ? [
        quantize(x0) / SCALE,
        quantize(y0) / SCALE,
        quantize(x1) / SCALE,
        quantize(y1) / SCALE,
      ]
    : [0, 0, 0, 0];

  if (!hasMultiUnit) return { text, rect, delta };
  return {
    text,
    rect,
    delta,
    lengths: chars.map((ch) => ch.text.length),
  };
}

/** Return the line's union bounding box without materializing glyph objects. */
export function lineRect(line: TextLine): Rect | null {
  if (line.rect) return line.rect;
  if (line.chars?.length) {
    let x0 = Infinity,
      y0 = Infinity,
      x1 = -Infinity,
      y1 = -Infinity;
    for (const ch of line.chars) {
      if (ch.rect[0] < x0) x0 = ch.rect[0];
      if (ch.rect[1] < y0) y0 = ch.rect[1];
      if (ch.rect[2] > x1) x1 = ch.rect[2];
      if (ch.rect[3] > y1) y1 = ch.rect[3];
    }
    return [x0, y0, x1, y1];
  }
  if (line.delta?.length) {
    let x0 = Infinity,
      y0 = Infinity,
      x1 = -Infinity,
      y1 = -Infinity;
    let px0 = 0,
      py0 = 0,
      px1 = 0,
      py1 = 0;
    for (let i = 0; i + 3 < line.delta.length; i += 4) {
      px0 += line.delta[i];
      py0 += line.delta[i + 1];
      px1 += line.delta[i + 2];
      py1 += line.delta[i + 3];
      if (px0 < x0) x0 = px0;
      if (py0 < y0) y0 = py0;
      if (px1 > x1) x1 = px1;
      if (py1 > y1) y1 = py1;
    }
    return [x0 / SCALE, y0 / SCALE, x1 / SCALE, y1 / SCALE];
  }
  return null;
}

/** Materialize glyph boxes on demand for both legacy (`chars`) and compact (`delta`) lines. */
export function decodeLineChars(line: TextLine): TextGlyph[] {
  if (line.chars) return line.chars;
  const delta = line.delta;
  if (!delta?.length) return [];
  const count = Math.floor(delta.length / 4);
  const out = new Array<TextGlyph>(count);
  const lengths = line.lengths;
  let offset = 0;
  let px0 = 0,
    py0 = 0,
    px1 = 0,
    py1 = 0;
  for (let i = 0; i < count; i++) {
    const base = i * 4;
    px0 += delta[base];
    py0 += delta[base + 1];
    px1 += delta[base + 2];
    py1 += delta[base + 3];
    const len = lengths ? (lengths[i] ?? 0) : 1;
    const text = line.text.slice(offset, offset + len);
    offset += len;
    out[i] = {
      text,
      rect: [px0 / SCALE, py0 / SCALE, px1 / SCALE, py1 / SCALE],
    };
  }
  return out;
}

/** Return the line's full text regardless of whether it is stored compactly or with legacy `chars`. */
export function lineText(line: TextLine): string {
  if (line.chars?.length) return line.chars.map((ch) => ch.text).join("");
  return line.text ?? "";
}
