import { createHash } from "node:crypto";
import { bitmapBytes, buffer, pdf, view } from "./pdfium.ts";
import type { GlyphOutlines } from "./svg.ts";
import type { Rect } from "../types.ts";

export const TEXT = 1,
  PATH = 2,
  IMAGE = 3,
  FORM = 5;
export type Matrix = [number, number, number, number, number, number];
export function point(
  [a, b, c, d, e, f]: Matrix,
  x: number,
  y: number,
): [number, number] {
  return [a * x + c * y + e, b * x + d * y + f];
}
function compose(parent: Matrix, [a, b, c, d, e, f]: Matrix): Matrix {
  const [u, v, w, z] = parent;
  return [
    u * a + w * b,
    v * a + z * b,
    u * c + w * d,
    v * c + z * d,
    ...point(parent, e, f),
  ];
}
export function transform([a, b, c, d, e, f]: Matrix, [l, bottom, r, top]: Rect): Rect {
  // Transform all four corners without allocating point and coordinate arrays per glyph.
  const al = a * l, ar = a * r, cb = c * bottom, ct = c * top,
    bl = b * l, br = b * r, db = d * bottom, dt = d * top;
  return [
    Math.min(al + cb, al + ct, ar + cb, ar + ct) + e,
    Math.min(bl + db, bl + dt, br + db, br + dt) + f,
    Math.max(al + cb, al + ct, ar + cb, ar + ct) + e,
    Math.max(bl + db, bl + dt, br + db, br + dt) + f,
  ];
}

// PDFium reports object bounds in the enclosing Form's coordinates. Text-page
// coordinates already include the Forms, but still need the page transform.
export function pageMatrix(page: number): Matrix {
  return buffer(16, (ptr) => {
    pdf.FPDF_GetPageBoundingBox(page, ptr);
    const [l, t, r, b] = new Float32Array(view(ptr).buffer, ptr, 4);
    switch (pdf.FPDFPage_GetRotation(page)) {
      case 1:
        return [0, 1, 1, 0, -b, -l];
      case 2:
        return [-1, 0, 0, 1, r, -b];
      case 3:
        return [0, -1, -1, 0, t, r];
      default:
        return [1, 0, 0, -1, -l, t];
    }
  });
}
export interface PageObject {
  id: number;
  type: number;
  rect: Rect;
  frame: Rect;
  matrix: Matrix;
  parent: Matrix;
  clipped: boolean;
}
function hasClipPath(id: number) {
  const clip = pdf.FPDFPageObj_GetClipPath(id);
  // PDFium returns -1 when no clip path is attached, 0 for a text-only clip, and >0 for path clips.
  return clip !== 0 && pdf.FPDFClipPath_CountPaths(clip) >= 0;
}
export function pageObjects(page: number, bounds: Rect, matrix: Matrix) {
  const objects: PageObject[] = [];
  buffer(24, (ptr) => {
    function visit(parent: number, m: Matrix, frame: Rect, clipped: boolean) {
      const count = parent
        ? pdf.FPDFFormObj_CountObjects(parent)
        : pdf.FPDFPage_CountObjects(page);
      for (let i = 0; i < count; i++) {
        const id = parent
            ? pdf.FPDFFormObj_GetObject(parent, i)
            : pdf.FPDFPage_GetObject(page, i),
          type = pdf.FPDFPageObj_GetType(id),
          itemClipped = clipped || hasClipPath(id);
        pdf.FPDFPageObj_GetBounds(id, ptr, ptr + 4, ptr + 8, ptr + 12);
        const [l, b, r, t] = new Float32Array(view(ptr).buffer, ptr, 4),
          rect = transform(m, [l, b, r, t]);
        pdf.FPDFPageObj_GetMatrix(id, ptr);
        const local = Array.from(
            new Float32Array(view(ptr).buffer, ptr, 6),
          ) as Matrix,
          matrix = compose(m, local);
        if (type === FORM) visit(id, matrix, rect, itemClipped);
        else
          objects.push({
            id,
            type,
            rect,
            frame,
            matrix,
            parent: m,
            clipped: itemClipped,
          });
      }
    }
    visit(0, matrix, bounds, false);
  });
  return objects;
}

function color(id: number, stroke: boolean, p: number) {
  const get = stroke
    ? pdf.FPDFPageObj_GetStrokeColor
    : pdf.FPDFPageObj_GetFillColor;
  if (get(id, p, p + 4, p + 8, p + 12))
    return Array.from(new Uint32Array(view(p).buffer, p, 4));
}
export function darkDrawing({ type, id }: PageObject) {
  if (type === IMAGE) return true;
  if (type !== PATH) return false;
  return buffer(16, (p) => {
    pdf.FPDFPath_GetDrawMode(id, p, p + 4);
    const fill = view(p).getInt32(0, true),
      stroke = view(p).getInt32(4, true);
    return [false, true].some((s) => {
      if (!(s ? stroke : fill)) return false;
      const c = color(id, s, p);
      return c && c[3] && 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2] < 204;
    });
  });
}

function localMatrix(parent: Matrix): Matrix {
  const [a, b, c, d, e, f] = parent,
    det = a * d - b * c;
  return [
    d / det,
    b / det,
    -c / det,
    -a / det,
    (c * f - d * e) / det,
    (a * f - b * e) / det,
  ];
}

export function hasGlyphInk(
  document: number,
  page: number,
  object: PageObject,
  box: Rect,
) {
  const bitmap = pdf.FPDFTextObj_GetRenderedBitmap(document, page, object.id, 1);
  if (!bitmap) return false;
  try {
    const local = localMatrix(object.parent),
      rect = transform(local, object.rect),
      [l, b, r, t] = transform(local, box),
      width = pdf.FPDFBitmap_GetWidth(bitmap),
      height = pdf.FPDFBitmap_GetHeight(bitmap),
      stride = pdf.FPDFBitmap_GetStride(bitmap),
      pixels = bitmapBytes(bitmap),
      left = Math.max(0, Math.floor(l) - Math.floor(rect[0]) - 1),
      right = Math.min(width, Math.ceil(r) - Math.floor(rect[0]) + 1),
      top = Math.max(0, Math.floor(b) - Math.floor(rect[1]) - 1),
      bottom = Math.min(height, Math.ceil(t) - Math.floor(rect[1]) + 1);
    for (let y = top; y < bottom; y++)
      for (let x = left; x < right; x++)
        if (pixels[y * stride + x * 4 + 3]) return true;
    return false;
  } finally {
    pdf.FPDFBitmap_Destroy(bitmap);
  }
}

export interface GlyphShape {
  appearance: string;
  bbox?: Rect;
}

// A Unicode value need not identify the painted glyph. Prefer hayro's
// canonical outline digest (resolved from the PDF charcode/font, independent
// of /ToUnicode and translation, with exact per-glyph clip and stroke
// evaluation) and fall back to isolated page rendering / text bitmaps only
// for Type 3 fonts and unmapped symbols.
export function glyphShapes(
  document: number,
  page: number,
  object: PageObject,
  glyphs: { box: Rect; origin?: [number, number]; outline: boolean; space?: boolean }[],
  outlines?: GlyphOutlines,
  renderClipped?: (
    clip: Rect,
  ) => { width: number; height: number; stride: number; pixels: Uint8Array },
  pageBounds?: Rect,
): (GlyphShape | null)[] {
  const { id, matrix, parent, clipped } = object;
  let renderMode = 0,
    strokeWidth = 0;
  const attributes = buffer(16, (p) => {
    pdf.FPDFTextObj_GetFontSize(id, p);
    const size = view(p).getFloat32(0, true);
    pdf.FPDFPageObj_GetStrokeWidth(id, p);
    strokeWidth = view(p).getFloat32(0, true);
    renderMode = pdf.FPDFTextObj_GetTextRenderMode(id);
    return [
      matrix.slice(0, 4),
      size,
      renderMode,
      strokeWidth,
      color(id, false, p),
      color(id, true, p),
    ];
  });
  const stroked =
    renderMode === 1 || renderMode === 2 || renderMode === 5 || renderMode === 6;
  const strokePad =
    stroked && strokeWidth > 0
      ? (strokeWidth *
          Math.max(
            Math.hypot(matrix[0], matrix[1]),
            Math.hypot(matrix[2], matrix[3]),
          )) /
          2 +
        1
      : 0;
  const results = new Array<GlyphShape | null | undefined>(glyphs.length).fill(
    undefined,
  );
  const runOutlines = outlines?.run();
  let needBitmap = false;
  for (let i = 0; i < glyphs.length; i++) {
    const g = glyphs[i];
    const hit =
      runOutlines && g.origin && g.outline
        ? runOutlines.take(g.origin)
        : undefined;
    if (hit) {
      results[i] = hit.empty
        ? null
        : {
            appearance: JSON.stringify([attributes, hit.digest]),
            bbox: hit.bbox,
          };
    } else if (g.space) {
      results[i] = { appearance: JSON.stringify([attributes, 0, 0, ""]) };
    } else {
      needBitmap = true;
    }
  }
  if (!needBitmap) return results as (GlyphShape | null)[];

  const hashCrop = (
    pixels: Uint8Array,
    stride: number,
    left: number,
    top: number,
    right: number,
    bottom: number,
    relativeOrigin?: [number, number],
  ): GlyphShape | null => {
    // Discard transparent padding: the bitmap grid is rounded outwards
    // for the entire run and its edge shifts when surrounding text wraps.
    let x0 = right,
      x1 = left,
      y0 = bottom,
      y1 = top;
    for (let y = top; y < bottom; y++)
      for (let x = left; x < right; x++) {
        if (!pixels[y * stride + x * 4 + 3]) continue;
        x0 = Math.min(x0, x);
        x1 = Math.max(x1, x + 1);
        y0 = Math.min(y0, y);
        y1 = Math.max(y1, y + 1);
      }
    if (relativeOrigin && (x1 <= x0 || y1 <= y0)) return null;
    const hash = createHash("sha256");
    for (let y = y0; y < y1; y++)
      hash.update(pixels.subarray(y * stride + x0 * 4, y * stride + x1 * 4));
    return {
      appearance: relativeOrigin
        ? JSON.stringify([
            attributes,
            x1 - x0,
            y1 - y0,
            x0 - relativeOrigin[0],
            y0 - relativeOrigin[1],
            hash.digest("base64"),
          ])
        : JSON.stringify([
            attributes,
            x1 - x0,
            y1 - y0,
            hash.digest("base64"),
          ]),
    };
  };

  if (clipped && renderClipped) {
    const scale = 3,
      expanded: Rect = [
        object.rect[0] - strokePad,
        object.rect[1] - strokePad,
        object.rect[2] + strokePad,
        object.rect[3] + strokePad,
      ],
      clip: Rect = pageBounds
        ? [
            Math.max(expanded[0], pageBounds[0]),
            Math.max(expanded[1], pageBounds[1]),
            Math.min(expanded[2], pageBounds[2]),
            Math.min(expanded[3], pageBounds[3]),
          ]
        : expanded;
    if (clip[2] <= clip[0] || clip[3] <= clip[1])
      return results.map((r) => (r !== undefined ? r : null));
    const raster = renderClipped(clip),
      ox = (clip[0] - 0.001) * scale,
      oy = (clip[1] - 0.001) * scale;
    return results.map((existing, i) => {
      if (existing !== undefined) return existing;
      const g = glyphs[i];
      const [l, t, r, b] = g.box;
      const left = Math.max(0, Math.floor((l - strokePad) * scale - ox)),
        right = Math.min(
          raster.width,
          Math.ceil((r + strokePad) * scale - ox),
        ),
        top = Math.max(0, Math.floor((t - strokePad) * scale - oy)),
        bottom = Math.min(
          raster.height,
          Math.ceil((b + strokePad) * scale - oy),
        );
      const rel: [number, number] = g.origin
        ? [Math.round(g.origin[0] * scale - ox), Math.round(g.origin[1] * scale - oy)]
        : [0, 0];
      return hashCrop(raster.pixels, raster.stride, left, top, right, bottom, rel);
    });
  }

  // The text bitmap is local to its enclosing Form (before page rotation).
  // Invert the parent transform and flip the PDF y axis for its scanlines.
  const local = localMatrix(parent);
  const rect = transform(local, object.rect);
  const bitmap = pdf.FPDFTextObj_GetRenderedBitmap(document, page, id, 3);
  if (!bitmap)
    return results.map(
      (r) => r ?? { appearance: JSON.stringify([attributes, 0, 0, ""]) },
    );
  try {
    const width = pdf.FPDFBitmap_GetWidth(bitmap),
      height = pdf.FPDFBitmap_GetHeight(bitmap),
      stride = pdf.FPDFBitmap_GetStride(bitmap),
      pixels = bitmapBytes(bitmap);
    return results.map((existing, i) => {
      if (existing !== undefined) return existing;
      const [l, b, r, t] = transform(local, glyphs[i].box);
      const left = Math.max(0, Math.floor(l * 3) - Math.floor(rect[0] * 3) - 1),
        right = Math.min(width, Math.ceil(r * 3) - Math.floor(rect[0] * 3) + 1),
        top = Math.max(0, Math.floor(b * 3) - Math.floor(rect[1] * 3) - 1),
        bottom = Math.min(
          height,
          Math.ceil(t * 3) - Math.floor(rect[1] * 3) + 1,
        );
      return hashCrop(pixels, stride, left, top, right, bottom);
    });
  } finally {
    pdf.FPDFBitmap_Destroy(bitmap);
  }
}
