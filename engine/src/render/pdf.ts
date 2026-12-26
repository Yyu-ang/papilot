import { createHash } from "node:crypto";
import fs from "node:fs";
import {
  pdf,
  heap,
  malloc,
  free,
  view,
  buffer,
  wideString,
  bitmapBytes,
  encodePng,
} from "./pdfium.ts";
import {
  glyphShapes,
  hasGlyphInk,
  pageMatrix,
  pageObjects,
  transform,
  point,
  darkDrawing,
  TEXT,
  type GlyphShape,
  type PageObject,
  type Matrix,
} from "./glyphs.ts";
import type { Rect, Span } from "../types.ts";
import {
  openSvgDocument,
  closeSvgDocument,
  renderPageSvg,
  renderPageSvgCrop,
  pageGlyphOutlines,
  type GlyphOutlines,
} from "./svg.ts";

export const union = (a: Rect, b: Rect): Rect => [
  Math.min(a[0], b[0]),
  Math.min(a[1], b[1]),
  Math.max(a[2], b[2]),
  Math.max(a[3], b[3]),
];
export const intersect = (a: Rect, b: Rect): Rect => [
  Math.max(a[0], b[0]),
  Math.max(a[1], b[1]),
  Math.min(a[2], b[2]),
  Math.min(a[3], b[3]),
];
export const intersects = (a: Rect, b: Rect) =>
  a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
export const containsCenter = (a: Rect, b: Rect) =>
  a[0] <= (b[0] + b[2]) / 2 &&
  (b[0] + b[2]) / 2 <= a[2] &&
  a[1] <= (b[1] + b[3]) / 2 &&
  (b[1] + b[3]) / 2 <= a[3];
export interface Character {
  text: string;
  rect: Rect;
  /** Translation-independent glyph appearance, before text normalization. */
  appearance?: string;
  /** Synthetic spaces have no printed origin or font size. */
  origin?: [number, number];
  size?: number;
}
export interface Word {
  text: string;
  rect: Rect;
}
export interface Line {
  text: string;
  rect: Rect;
  chars: Character[];
}
export interface TextBlock {
  text: string;
  rect: Rect;
  lines: Line[];
}
export interface OutlineEntry {
  level: number;
  title: string;
  uri: string;
  name: string;
  page: number;
  y: number;
}
export interface Raster {
  width: number;
  height: number;
  channels: number;
  stride: number;
  pixels: Uint8Array;
}
interface Glyph extends Character {
  origin: [number, number];
  ink: Rect;
  size: number;
  space: boolean;
}

// Glyph reads pass only numbers and pointers. Avoid ccall's per-character
// argument conversion when PDFium exposes all nine numeric entry points.
// The three box/origin calls return C booleans, which we don't consume.
const glyphReads = [
  "FPDFText_GetTextObject",
  "FPDFText_GetUnicode",
  "FPDFText_IsGenerated",
  "FPDFText_GetCharOrigin",
  "FPDFText_GetCharBox",
  "FPDFText_GetLooseCharBox",
  "FPDFText_GetFontSize",
  "FPDFText_IsHyphen",
  "FPDFText_HasUnicodeMapError",
] as const;
type GlyphExports = {
  [K in (typeof glyphReads)[number]]: (...args: Parameters<(typeof pdf)[K]>) => number;
};
const raw = heap.wasmExports;
const glyphApi = glyphReads.every(
  (name) => typeof Reflect.get(raw, name) === "function",
)
  ? (raw as typeof raw & GlyphExports)
  : pdf;

function readGlyphs(text: number, matrix: Matrix, scales: Map<number, number>) {
  const runs = new Map<number, Glyph[]>();
  let space = false;
  buffer(32, (p) => {
    const count = pdf.FPDFText_CountChars(text);
    for (let i = 0; i < count; i++) {
      const id = glyphApi.FPDFText_GetTextObject(text, i),
        code = glyphApi.FPDFText_GetUnicode(text, i);
      if (glyphApi.FPDFText_IsGenerated(text, i)) {
        if (code === 32) space = true;
        continue;
      }
      if (!id) continue;
      glyphApi.FPDFText_GetCharOrigin(text, i, p, p + 8);
      const xy = view(p);
      const origin = point(matrix, xy.getFloat64(0, true), xy.getFloat64(8, true));
      glyphApi.FPDFText_GetCharBox(text, i, p, p + 16, p + 8, p + 24);
      const box = view(p);
      const ink = transform(matrix, [
        box.getFloat64(0, true), box.getFloat64(8, true),
        box.getFloat64(16, true), box.getFloat64(24, true),
      ]);
      glyphApi.FPDFText_GetLooseCharBox(text, i, p);
      const looseBox = view(p);
      const loose = transform(matrix, [
        looseBox.getFloat32(0, true), looseBox.getFloat32(4, true),
        looseBox.getFloat32(8, true), looseBox.getFloat32(12, true),
      ]);
      const size =
        Math.abs(glyphApi.FPDFText_GetFontSize(text, i)) * (scales.get(id) ?? 1);
      if (!runs.has(id)) runs.set(id, []);
      const run = runs.get(id)!,
        last = run.at(-1);
      const value =
        glyphApi.FPDFText_IsHyphen(text, i) === 1
          ? "-"
          : code < 32 ||
              (code === 32 && glyphApi.FPDFText_HasUnicodeMapError(text, i))
            ? "\ufffd"
            : String.fromCodePoint(code);
      // One printed ligature (or supplementary character) may span several
      // UTF-16 entries. Keep a single selectable box and one appearance.
      if (
        last &&
        !space &&
        last.origin[0] === origin[0] &&
        last.origin[1] === origin[1] &&
        last.ink.every((v, j) => v === ink[j])
      ) {
        last.text += value;
        continue;
      }
      // Loose boxes include advances, but some TeX fonts use the tallest
      // delimiter in the font as the line height even for small symbols.
      const rect: Rect = [
        loose[0],
        Math.max(loose[1], origin[1] - size * 0.85),
        loose[2],
        Math.min(loose[3], origin[1] + size * 0.25),
      ];
      run.push({
        text: value,
        origin,
        ink,
        size,
        space,
        rect:
          matrix[0] !== 1
            ? union(loose, ink)
            : ink[3] - ink[1] > size
              ? ink
              : union(rect, ink),
      });
      space = false;
    }
  });
  return runs;
}

export interface PageAnnotation {
  index: number;
  flags: number;
  rect: Rect;
}

function hasVisibleLinkBorder(annot: number) {
  if (pdf.FPDFAnnot_HasKey(annot, "BS"))
    return buffer(4, (p) => {
      pdf.EPDFAnnot_GetBorderStyle(annot, p);
      return view(p).getFloat32(0, true) > 0;
    });
  return buffer(12, (p) => {
    if (!pdf.FPDFAnnot_GetBorder(annot, p, p + 4, p + 8)) return true;
    return view(p).getFloat32(8, true) > 0;
  });
}

function extract(
  document: number,
  page: number,
  objects: PageObject[],
  matrix: Matrix,
  bounds: Rect,
  outlines: GlyphOutlines | undefined,
  renderIsolated: (id: number, clip: Rect) => Raster,
) {
  const scales = new Map<number, number>();
  for (const object of objects)
    if (object.type === TEXT)
      scales.set(object.id, Math.hypot(object.matrix[2], object.matrix[3]) || 1);
  const text = pdf.FPDFText_LoadPage(page);
  if (!text) throw new Error("PDFium could not load page text");
  let runs;
  try {
    runs = readGlyphs(text, matrix, scales);
  } finally {
    pdf.FPDFText_ClosePage(text);
  }
  const lines: Line[] = [],
    words: Word[] = [],
    ink: Rect[] = [];
  // PDFium's CPDF_TextPage suppresses duplicate text objects by walking the
  // page object list backwards (ignoring IsActive on earlier objects whenever
  // m_CharList is non-empty). When any suppressed text object overlaps a
  // clipped text object (or is itself clipped and overlaps another text
  // object), extract it with all other text objects temporarily inactive so
  // every overlapped copy gets its true PDFium origins, widths and boxes.
  const textObjects = objects.filter((o) => o.type === TEXT);
  const suppressedTargets = textObjects.filter((o) => {
    const existing = runs.get(o.id);
    if (!existing?.some((c) => c.text.trim())) {
      return textObjects.some(
        (other) =>
          other.id !== o.id &&
          (o.clipped || other.clipped) &&
          intersects(o.rect, other.rect),
      );
    }
    // PDFium can also partially suppress characters in either an earlier or
    // later text object that overlaps another text object (e.g. `i` in
    // `31.8..250 (input)` or `(input)@30.5` with `(i)@30`). Recover its full
    // run when an overlapping object paints ink sharing its vertical band (or
    // was itself suppressed in a clipped cluster).
    for (const other of textObjects) {
      if (other.id === o.id || !intersects(o.rect, other.rect)) continue;
      const otherRun = runs.get(other.id);
      if (
        ((o.clipped || other.clipped) &&
          !otherRun?.some((c) => c.text.trim())) ||
        otherRun?.some((c) => {
          if (!c.text.trim() || !intersects(o.rect, c.ink)) return false;
          if (o.clipped || other.clipped) return true;
          const h = c.ink[3] - c.ink[1],
            ov = Math.min(o.rect[3], c.ink[3]) - Math.max(o.rect[1], c.ink[1]);
          return h > 0 && ov >= h * 0.5;
        })
      )
        return true;
    }
    return false;
  });
  const recovered = new Set<number>();
  if (suppressedTargets.length) {
    for (const o of textObjects) pdf.FPDFPageObj_SetIsActive(o.id, false);
    try {
      for (const target of suppressedTargets) {
        pdf.FPDFPageObj_SetIsActive(target.id, true);
        try {
          const isolated = pdf.FPDFText_LoadPage(page);
          if (isolated) {
            try {
              const existing = runs.get(target.id) ?? [];
              const extra = readGlyphs(isolated, matrix, scales).get(target.id);
              if (
                extra?.some((c) => c.text.trim()) &&
                extra.length > existing.length
              ) {
                if (
                  existing.length > 0 &&
                  existing[0].space &&
                  extra[0].origin[0] === existing[0].origin[0] &&
                  extra[0].origin[1] === existing[0].origin[1]
                )
                  extra[0].space = true;
                runs.set(target.id, extra);
                if (!existing.some((c) => c.text.trim()) || !target.clipped)
                  recovered.add(target.id);
              }
            } finally {
              pdf.FPDFText_ClosePage(isolated);
            }
          }
        } finally {
          pdf.FPDFPageObj_SetIsActive(target.id, false);
        }
      }
    } finally {
      for (const o of textObjects) pdf.FPDFPageObj_SetIsActive(o.id, true);
    }
  }
  const extractedText = objects.filter(
    (o) => o.type === TEXT && runs.get(o.id)?.some((c) => c.text.trim()),
  );
  const overprints = new Map<number, [number, number, string][]>();
  const findOverprintOwner = (rect: Rect, excludeId = -1, preferUnclipped = false) => {
    const area = (rect[2] - rect[0]) * (rect[3] - rect[1]);
    if (area <= 0) return undefined;
    const match = (other: PageObject) => {
      if (other.id === excludeId) return false;
      const hit = intersect(rect, other.rect);
      return (
        hit[2] > hit[0] &&
        hit[3] > hit[1] &&
        (hit[2] - hit[0]) * (hit[3] - hit[1]) >= area * 0.5
      );
    };
    return (
      (preferUnclipped ? extractedText.find((o) => !o.clipped && match(o)) : undefined) ??
      extractedText.find(match)
    );
  };
  const suppressedOverprints = new Set<number>();
  for (const object of objects) {
    if (object.type !== TEXT) continue;
    const { id, rect } = object;
    const run = (runs.get(id) ?? []).filter((c) =>
      intersects(
        c.ink[2] > c.ink[0] && c.ink[3] > c.ink[1] ? c.ink : c.rect,
        bounds,
      ),
    );
    if (run.some((c) => c.text.trim()) || !intersects(rect, bounds)) continue;
    const owner = findOverprintOwner(rect, id, true);
    if (
      owner &&
      pdf.FPDFTextObj_GetTextRenderMode(id) !== 3 &&
      hasGlyphInk(document, page, object, intersect(rect, bounds))
    ) {
      const shape = glyphShapes(
        document,
        page,
        object,
        [{ box: intersect(rect, bounds), outline: false }],
        undefined,
        (clip) => renderIsolated(id, clip),
        bounds,
      )[0];
      if (!shape) continue;
      suppressedOverprints.add(id);
      const list = overprints.get(owner.id) ?? [];
      list.push([
        Math.round((rect[0] - owner.rect[0]) * 100) / 100,
        Math.round((rect[1] - owner.rect[1]) * 100) / 100,
        shape.appearance,
      ]);
      overprints.set(owner.id, list);
    }
  }
  interface GlyphLayer {
    order: number;
    origin: [number, number];
    app: string;
  }
  const finalizeLayers = (layers: GlyphLayer[]): string | null => {
    if (!layers.length) return null;
    if (layers.length === 1) return layers[0].app;
    const sorted = layers.slice().sort((a, b) => a.order - b.order);
    const base = sorted[0];
    let out = base.app;
    for (let i = 1; i < sorted.length; i++) {
      const layer = sorted[i],
        dx = Math.round((layer.origin[0] - base.origin[0]) * 100 + 1e-3) / 100,
        dy = Math.round((layer.origin[1] - base.origin[1]) * 100 + 1e-3) / 100;
      out = createHash("sha256")
        .update(out)
        .update("\0")
        .update(`${dx},${dy}`)
        .update("\0")
        .update(layer.app)
        .digest("hex");
    }
    return out;
  };
  const visibleSpan = (
    run: Glyph[],
    shapes: (GlyphShape | null)[],
    clipped: boolean,
  ): [number, number] => {
    let first = 0,
      last = run.length - 1;
    if (clipped) {
      while (first <= last && (!shapes[first] || !run[first].text.trim()))
        first++;
      while (last >= first && (!shapes[last] || !run[last].text.trim()))
        last--;
    }
    return [first, last];
  };
  const visibleRect = (
    run: Glyph[],
    shapes: (GlyphShape | null)[],
  ): Rect | null => {
    let box: Rect | null = null;
    for (let i = 0; i < run.length; i++) {
      const s = shapes[i];
      if (!s || !run[i].text.trim()) continue;
      const r = s.bbox ?? (run[i].ink[2] > run[i].ink[0] ? run[i].ink : run[i].rect);
      box = box ? union(box, r) : [...r];
    }
    return box;
  };
  interface PreparedRun {
    object: PageObject;
    rect: Rect;
    clipped: boolean;
    recovered: boolean;
    dir: [number, number];
    run: Glyph[];
    shapes: (GlyphShape | null)[];
    layers: GlyphLayer[][];
    origins: [number, number][][];
  }
  const rawPrepared: PreparedRun[] = [];
  let paintOrder = 0;
  for (const object of objects) {
    if (object.type !== TEXT || suppressedOverprints.has(object.id)) continue;
    const { id, rect, matrix: m } = object;
    const run = (runs.get(id) ?? []).filter((c) =>
      intersects(
        c.ink[2] > c.ink[0] && c.ink[3] > c.ink[1] ? c.ink : c.rect,
        bounds,
      ),
    );
    // Some fonts paint a symbol encoded as a space. PDFium can drop the
    // entire object from the text page. Preserve its physical position only
    // when it actually paints visible ink inside the displayed page.
    if (
      !run.some((c) => c.text.trim()) &&
      intersects(rect, bounds) &&
      rect[2] > rect[0] &&
      rect[3] > rect[1] &&
      pdf.FPDFTextObj_GetTextRenderMode(id) !== 3 &&
      hasGlyphInk(document, page, object, intersect(rect, bounds))
    ) {
      run.splice(0, run.length, {
        text: "\ufffd",
        origin: [m[4], m[5]],
        rect,
        ink: rect,
        size: rect[3] - rect[1],
        space: false,
      });
    }
    if (!run.length) continue;
    const extraInk = overprints.get(id);
    const shapes = glyphShapes(
      document,
      page,
      object,
      run.map((c) => {
        const space = c.text.trim().length === 0;
        return {
          box: c.ink,
          origin: c.origin,
          outline: !space && c.text !== "\ufffd",
          space,
        };
      }),
      outlines,
      (clip) => renderIsolated(id, clip),
      bounds,
    );
    if (object.clipped && !run.some((c, i) => shapes[i] && c.text.trim())) continue;
    const order = paintOrder++;
    const layers: GlyphLayer[][] = shapes.map((s, i) =>
      s
        ? [
            {
              order,
              origin: run[i].origin,
              app: extraInk
                ? JSON.stringify([s.appearance, extraInk])
                : s.appearance,
            },
          ]
        : [],
    );
    const len = Math.hypot(m[0], m[1]) || 1,
      fontSign = buffer(4, (p) => {
        pdf.FPDFTextObj_GetFontSize(id, p);
        return view(p).getFloat32(0, true) < 0 ? -1 : 1;
      });
    rawPrepared.push({
      object,
      rect: [...rect],
      clipped: object.clipped,
      recovered: recovered.has(id),
      dir: [(m[0] / len) * fontSign, (m[1] / len) * fontSign],
      run,
      shapes,
      layers,
      origins: run.map((c) => [c.origin]),
    });
  }
  const sameDir = (a: PreparedRun, b: PreparedRun) =>
    a.dir[0] * b.dir[0] + a.dir[1] * b.dir[1] > 0.99;
  const visBox = (item: PreparedRun): Rect | null => {
    const [lo, hi] = visibleSpan(item.run, item.shapes, item.clipped);
    let box: Rect | null = null;
    for (let i = lo; i <= hi; i++) {
      if (!item.shapes[i] || !item.run[i].text.trim()) continue;
      box = box ? union(box, item.run[i].rect) : [...item.run[i].rect];
    }
    return box;
  };
  // Merge overlapping clipped/duplicate runs at the glyph-slot level before
  // line assembly in two passes: first reassemble exact same-origin splits
  // (identical runs or partial runs sharing at least one visible glyph), then
  // merge displaced overprints whose visible ink overlaps by at least half.
  // Each slot retains its raw paint-ordered layers and hashes them once in
  // original PDF paint order after merging finishes.
  // True when a newly placed predecessor sits close enough to `next` to close
  // a stale PDFium-generated word space without erasing genuine tight spaces
  // (PDFium's own generated-space threshold is ~0.12-0.14 em).
  const closesSpace = (a: Glyph, b: Glyph, dir: [number, number]) => {
    const [dux, duy] = dir,
      em = Math.max(a.size, b.size);
    if (Math.abs(dux) > 1e-3 && Math.abs(duy) > 1e-3) {
      const step =
        dux * (b.origin[0] - a.origin[0]) + duy * (b.origin[1] - a.origin[1]);
      return Math.abs(step) <= em * 0.9;
    }
    const along = Math.abs(dux) >= Math.abs(duy) ? 0 : 1,
      gap =
        dir[along] < 0
          ? a.rect[along] - b.rect[along + 2]
          : b.rect[along] - a.rect[along + 2];
    return gap <= em * 0.1;
  };
  const mergeRuns = (items: PreparedRun[], sameOriginOnly: boolean) => {
    const out: PreparedRun[] = [];
    for (const cur of items) {
      let [curFirst, curLast] = visibleSpan(cur.run, cur.shapes, cur.clipped);
      let mergedInto = false;
      for (let pi = out.length - 1; pi >= 0; pi--) {
        const prev = out[pi];
        if (!intersects(cur.rect, prev.rect) || !sameDir(cur, prev)) continue;
        const matches = new Int32Array(cur.run.length).fill(-1);
        let matchedVisible = false,
          hasDisplacedTwin = false;
        const c0 = cur.run[0],
          p0 = prev.run[0],
          dx0s = c0 && p0 ? c0.origin[0] - p0.origin[0] : Infinity,
          dy0s = c0 && p0 ? c0.origin[1] - p0.origin[1] : Infinity,
          dx0 = Math.abs(dx0s),
          dy0 = Math.abs(dy0s),
          tol0 = c0 && p0 ? Math.max(0.55, Math.min(p0.size, c0.size) * 0.2) : 0,
          sameOrigin = dx0 <= 0.01 && dy0 <= 0.01;
        let visOverlap = sameOriginOnly && sameOrigin;
        if (!sameOriginOnly && dx0 <= tol0 && dy0 <= tol0) {
          const curVis = visibleRect(cur.run, cur.shapes),
            prevVis = visibleRect(prev.run, prev.shapes);
          if (curVis && prevVis) {
            const hit = intersect(curVis, prevVis),
              curArea = (curVis[2] - curVis[0]) * (curVis[3] - curVis[1]),
              prevArea = (prevVis[2] - prevVis[0]) * (prevVis[3] - prevVis[1]),
              hitArea =
                hit[2] > hit[0] && hit[3] > hit[1]
                  ? (hit[2] - hit[0]) * (hit[3] - hit[1])
                  : 0;
            visOverlap = hitArea >= Math.min(curArea, prevArea) * 0.5;
          }
        }
        let wholeMatch =
          cur.run.length === prev.run.length &&
          visOverlap &&
          cur.run.every((c, j) => {
            const p = prev.run[j];
            if (c.text !== p.text) return false;
            const dx = c.origin[0] - p.origin[0],
              dy = c.origin[1] - p.origin[1];
            if (sameOriginOnly)
              return Math.abs(dx) <= 0.01 && Math.abs(dy) <= 0.01;
            const odx = Math.abs(dx),
              ody = Math.abs(dy),
              ddx = Math.abs(dx - dx0s),
              ddy = Math.abs(dy - dy0s),
              minW = Math.min(p.rect[2] - p.rect[0], c.rect[2] - c.rect[0]),
              minH = Math.min(p.rect[3] - p.rect[1], c.rect[3] - c.rect[1]),
              inkHit =
                (odx <= 0.01 && ody <= 0.01) || intersects(c.ink, p.ink),
              halfOk =
                (odx <= 0.01 || odx < minW * 0.5) &&
                (ody <= 0.01 || ody < minH * 0.5),
              rigidOk =
                (odx <= 0.01 || odx < minW * 0.9) &&
                (ody <= 0.01 || ody < minH * 0.9) &&
                ddx <= 0.05 &&
                ddy <= 0.05,
              driftOk =
                halfOk &&
                inkHit &&
                (ddx <= 0.01 || ddx < minW * 0.25) &&
                (ddy <= 0.01 || ddy < minH * 0.25);
            return odx <= tol0 && ody <= tol0 && (rigidOk || driftOk);
          });
        if (wholeMatch && !sameOriginOnly) {
          const [dux, duy] = prev.dir,
            alongX = Math.abs(dux) >= Math.abs(duy),
            axis = alongX ? 0 : 1;
          let hasInkHit = false,
            hasContiguous = false,
            lastVis = -1;
          for (let j = curFirst; j <= curLast; j++) {
            if (!cur.shapes[j] || !prev.shapes[j] || !cur.run[j].text.trim()) {
              lastVis = -1;
              continue;
            }
            const c = cur.run[j],
              p = prev.run[j],
              odx = Math.abs(c.origin[0] - p.origin[0]),
              ody = Math.abs(c.origin[1] - p.origin[1]);
            if ((odx <= 0.01 && ody <= 0.01) || intersects(c.ink, p.ink)) {
              hasInkHit = true;
              break;
            }
            if (lastVis >= 0 && j === lastVis + 1) {
              const cPrev = cur.run[lastVis],
                pPrev = prev.run[lastVis],
                em = Math.max(c.size, cPrev.size, p.size, pPrev.size),
                cGap =
                  Math.max(c.rect[axis], cPrev.rect[axis]) -
                  Math.min(c.rect[axis + 2], cPrev.rect[axis + 2]),
                pGap =
                  Math.max(p.rect[axis], pPrev.rect[axis]) -
                  Math.min(p.rect[axis + 2], pPrev.rect[axis + 2]);
              if (cGap <= em * 0.25 && pGap <= em * 0.25) {
                const cPair = union(cPrev.ink, c.ink),
                  pPair = union(pPrev.ink, p.ink),
                  hit = intersect(cPair, pPair),
                  cArea = (cPair[2] - cPair[0]) * (cPair[3] - cPair[1]),
                  pArea = (pPair[2] - pPair[0]) * (pPair[3] - pPair[1]),
                  hitArea =
                    hit[2] > hit[0] && hit[3] > hit[1]
                      ? (hit[2] - hit[0]) * (hit[3] - hit[1])
                      : 0;
                if (hitArea >= Math.min(cArea, pArea) * 0.5) {
                  hasContiguous = true;
                  break;
                }
              }
            }
            lastVis = j;
          }
          if (!hasInkHit && !hasContiguous) wholeMatch = false;
        }
        if (wholeMatch) {
          for (let j = 0; j < cur.run.length; j++) {
            matches[j] = j;
            if (j >= curFirst && j <= curLast && cur.shapes[j] && cur.run[j].text.trim())
              matchedVisible = true;
          }
        } else if (sameOriginOnly) {
          const used = new Set<number>();
          // In the same-origin pass, match clipped-out slots solely to anchor
          // interior gaps (e.g. `process` + `p..ing`), while requiring at least
          // one visible glyph of `cur` to match (`matchedVisible`) so disjoint
          // runs never pull trailing fragments ahead of intervening text.
          for (let j = 0; j < cur.run.length; j++) {
            const isVisibleSlot = j >= curFirst && j <= curLast && !!cur.shapes[j];
            const c = cur.run[j];
            for (let k = 0; k < prev.run.length; k++) {
              if (used.has(k) || (!isVisibleSlot && !prev.shapes[k])) continue;
              const p = prev.run[k];
              if (
                p.text === c.text &&
                Math.abs(c.origin[0] - p.origin[0]) <= 0.01 &&
                Math.abs(c.origin[1] - p.origin[1]) <= 0.01
              ) {
                matches[j] = k;
                used.add(k);
                if (isVisibleSlot && c.text.trim()) matchedVisible = true;
                break;
              }
            }
            if (matches[j] < 0 && isVisibleSlot) {
              if (
                prev.run.some((p, k) => {
                  if (used.has(k) || p.text !== c.text) return false;
                  const odx = Math.abs(c.origin[0] - p.origin[0]),
                    ody = Math.abs(c.origin[1] - p.origin[1]),
                    tol = Math.max(0.55, Math.min(p.size, c.size) * 0.2);
                  return odx <= tol && ody <= tol;
                })
              )
                hasDisplacedTwin = true;
            }
          }
        } else {
          // Displaced partial matching: index `prev` visible glyphs by text
          // and baseline projection, deduplicate candidate (dx, dy) offsets,
          // and score each unique offset in O(N log N).
          const [dux, duy] = prev.dir;
          const curVisIdx: number[] = [];
          for (let j = curFirst; j <= curLast; j++)
            if (cur.shapes[j]) curVisIdx.push(j);
          const prevByText = new Map<string, { k: number; pos: number }[]>();
          for (let k = 0; k < prev.run.length; k++) {
            if (!prev.shapes[k]) continue;
            const p = prev.run[k],
              pos = dux * p.origin[0] + duy * p.origin[1];
            let bucket = prevByText.get(p.text);
            if (!bucket) {
              bucket = [];
              prevByText.set(p.text, bucket);
            }
            bucket.push({ k, pos });
          }
          for (const bucket of prevByText.values())
            if (bucket.length > 1) bucket.sort((a, b) => a.pos - b.pos);
          const lowerBound = (
            bucket: { k: number; pos: number }[],
            target: number,
          ) => {
            let lo = 0,
              hi = bucket.length;
            while (lo < hi) {
              const mid = (lo + hi) >> 1;
              if (bucket[mid].pos < target) lo = mid + 1;
              else hi = mid;
            }
            return lo;
          };
          const matchAtOffset = (
            refDx: number,
            refDy: number,
            allowTrackedNarrow: boolean,
            outMatches?: Int32Array,
            outUsed?: Set<number>,
          ) => {
            const seen = outUsed ?? new Set<number>();
            let count = 0,
              inkHits = 0,
              selfOverlap = 0,
              rigidCount = 0,
              hasContiguousRigid = false,
              lastRigidJ = -1,
              lastRigidK = -1;
            for (const j of curVisIdx) {
              const c = cur.run[j],
                bucket = prevByText.get(c.text);
              if (!bucket) continue;
              const curPos = dux * c.origin[0] + duy * c.origin[1],
                radius = Math.max(0.55, c.size * 0.25) * 1.5;
              let pickK = -1,
                pickDist = Infinity,
                pickRigid = false;
              for (
                let bi = lowerBound(bucket, curPos - radius);
                bi < bucket.length && bucket[bi].pos <= curPos + radius;
                bi++
              ) {
                const k = bucket[bi].k;
                if (seen.has(k)) continue;
                const p = prev.run[k],
                  dx = c.origin[0] - p.origin[0],
                  dy = c.origin[1] - p.origin[1],
                  odx = Math.abs(dx),
                  ody = Math.abs(dy),
                  tol = Math.max(0.55, Math.min(p.size, c.size) * 0.2),
                  minW = Math.min(
                    p.rect[2] - p.rect[0],
                    c.rect[2] - c.rect[0],
                  ),
                  minH = Math.min(
                    p.rect[3] - p.rect[1],
                    c.rect[3] - c.rect[1],
                  ),
                  ddx = Math.abs(dx - refDx),
                  ddy = Math.abs(dy - refDy);
                if (odx > tol || ody > tol) continue;
                const inkHit =
                  (odx <= 0.01 && ody <= 0.01) || intersects(c.ink, p.ink);
                const pad = Math.min(minW, minH) * 0.04;
                const nearInk =
                  inkHit ||
                  (c.ink[0] < p.ink[2] + pad &&
                    c.ink[2] > p.ink[0] - pad &&
                    c.ink[1] < p.ink[3] + pad &&
                    c.ink[3] > p.ink[1] - pad);
                const halfOk =
                  (odx <= 0.01 || odx < minW * 0.5) &&
                  (ody <= 0.01 || ody < minH * 0.5);
                const rigidOk =
                  (odx <= 0.01 || odx < minW * 0.9) &&
                  (ody <= 0.01 || ody < minH * 0.9) &&
                  ((ddx <= 0.05 && ddy <= 0.05) ||
                    (allowTrackedNarrow &&
                      halfOk &&
                      !inkHit &&
                      ddx <= 0.1 &&
                      ddy <= 0.1));
                const driftOk =
                  halfOk &&
                  nearInk &&
                  (ddx <= 0.01 || ddx < minW * 0.25) &&
                  (ddy <= 0.01 || ddy < minH * 0.25);
                if (!rigidOk && !driftOk) continue;
                const dist = Math.hypot(ddx, ddy);
                if (dist < pickDist) {
                  pickDist = dist;
                  pickK = k;
                  pickRigid = rigidOk;
                }
              }
              if (pickK >= 0) {
                seen.add(pickK);
                if (outMatches) outMatches[j] = pickK;
                if (c.text.trim()) {
                  count++;
                  if (pickRigid) {
                    rigidCount++;
                    if (
                      lastRigidJ >= 0 &&
                      j === lastRigidJ + 1 &&
                      pickK === lastRigidK + 1
                    ) {
                      const cPrev = cur.run[lastRigidJ],
                        pPrev = prev.run[lastRigidK],
                        pCur = prev.run[pickK],
                        em = Math.max(c.size, cPrev.size, pCur.size, pPrev.size),
                        alongX = Math.abs(dux) >= Math.abs(duy),
                        axis = alongX ? 0 : 1,
                        cGap =
                          Math.max(c.rect[axis], cPrev.rect[axis]) -
                          Math.min(c.rect[axis + 2], cPrev.rect[axis + 2]),
                        pGap =
                          Math.max(pCur.rect[axis], pPrev.rect[axis]) -
                          Math.min(pCur.rect[axis + 2], pPrev.rect[axis + 2]);
                      if (cGap <= em * 0.25 && pGap <= em * 0.25) {
                        const cPair = union(cPrev.ink, c.ink),
                          pPair = union(pPrev.ink, pCur.ink),
                          hit = intersect(cPair, pPair),
                          cArea = (cPair[2] - cPair[0]) * (cPair[3] - cPair[1]),
                          pArea = (pPair[2] - pPair[0]) * (pPair[3] - pPair[1]),
                          hitArea =
                            hit[2] > hit[0] && hit[3] > hit[1]
                              ? (hit[2] - hit[0]) * (hit[3] - hit[1])
                              : 0;
                        if (hitArea >= Math.min(cArea, pArea) * 0.5)
                          hasContiguousRigid = true;
                      }
                    }
                    lastRigidJ = j;
                    lastRigidK = pickK;
                  } else {
                    lastRigidJ = -1;
                    lastRigidK = -1;
                  }
                }
                const p = prev.run[pickK],
                  odx = Math.abs(c.origin[0] - p.origin[0]),
                  ody = Math.abs(c.origin[1] - p.origin[1]),
                  minW = Math.min(
                    p.rect[2] - p.rect[0],
                    c.rect[2] - c.rect[0],
                  ),
                  minH = Math.min(
                    p.rect[3] - p.rect[1],
                    c.rect[3] - c.rect[1],
                  );
                if (
                  (odx <= 0.01 && ody <= 0.01) ||
                  intersects(c.ink, p.ink)
                )
                  inkHits++;
                if (
                  (odx <= 0.01 || odx < minW * 0.5) &&
                  (ody <= 0.01 || ody < minH * 0.5)
                )
                  selfOverlap++;
              } else {
                lastRigidJ = -1;
                lastRigidK = -1;
              }
            }
            return {
              count,
              inkHits,
              selfOverlap,
              rigidCount,
              hasContiguousRigid,
            };
          };
          const candidates = new Map<
            string,
            { dx: number; dy: number; selfSeed: boolean }
          >();
          for (const j of curVisIdx) {
            const c = cur.run[j],
              bucket = prevByText.get(c.text);
            if (!bucket) continue;
            const curPos = dux * c.origin[0] + duy * c.origin[1],
              radius = Math.max(0.55, c.size * 0.25) * 1.5;
            for (
              let bi = lowerBound(bucket, curPos - radius);
              bi < bucket.length && bucket[bi].pos <= curPos + radius;
              bi++
            ) {
              const p = prev.run[bucket[bi].k],
                dx = c.origin[0] - p.origin[0],
                dy = c.origin[1] - p.origin[1],
                odx = Math.abs(dx),
                ody = Math.abs(dy),
                tol = Math.max(0.55, Math.min(p.size, c.size) * 0.2),
                minW = Math.min(p.rect[2] - p.rect[0], c.rect[2] - c.rect[0]),
                minH = Math.min(p.rect[3] - p.rect[1], c.rect[3] - c.rect[1]);
              if (
                odx > tol ||
                ody > tol ||
                (odx > 0.01 && odx >= minW * 0.9) ||
                (ody > 0.01 && ody >= minH * 0.9)
              )
                continue;
              const selfSeed =
                ((odx <= 0.01 && ody <= 0.01) || intersects(c.ink, p.ink)) &&
                (odx <= 0.01 || odx < minW * 0.5) &&
                (ody <= 0.01 || ody < minH * 0.5);
              const key = `${Math.round(dx * 50)},${Math.round(dy * 50)}`;
              const prevCand = candidates.get(key);
              if (!prevCand) candidates.set(key, { dx, dy, selfSeed });
              else if (selfSeed) prevCand.selfSeed = true;
            }
          }
          let bestDx: number | undefined,
            bestDy: number | undefined,
            bestTracked = false,
            bestScore = -1,
            bestDist = Infinity;
          for (const { dx, dy, selfSeed } of candidates.values()) {
            const tracked = !selfSeed;
            const res = matchAtOffset(dx, dy, tracked);
            if (res.count === 0) continue;
            // An isolated single-glyph displaced match requires real ink
            // overlap; non-self-overlapping seeds require at least two
            // rigidly aligned glyphs that either overlap ink or form a
            // contiguous overlapping substring (e.g. `ll@30` + `llama@31`).
            if (selfSeed) {
              if (res.count === 1 && res.inkHits === 0) continue;
            } else if (
              res.rigidCount < 2 ||
              (res.inkHits === 0 && !res.hasContiguousRigid)
            ) {
              continue;
            }
            const score = res.count * 1000 + res.inkHits * 10 + res.selfOverlap;
            const dist = Math.hypot(dx, dy);
            if (score > bestScore || (score === bestScore && dist < bestDist)) {
              bestScore = score;
              bestDist = dist;
              bestDx = dx;
              bestDy = dy;
              bestTracked = tracked;
            }
          }
          if (bestDx !== undefined && bestDy !== undefined) {
            const used = new Set<number>();
            const res = matchAtOffset(
              bestDx,
              bestDy,
              bestTracked,
              matches,
              used,
            );
            if (res.count > 0) matchedVisible = true;
            // Link clipped-out slots at the matched run offset using the same
            // `rigidOk || driftOk` rule so `prev.origins` records genuine
            // clipped counterparts without absorbing distinct scaled glyphs.
            if (matchedVisible) {
              for (let j = 0; j < cur.run.length; j++) {
                if (
                  matches[j] >= 0 ||
                  (j >= curFirst && j <= curLast && cur.shapes[j])
                )
                  continue;
                const c = cur.run[j];
                for (let k = 0; k < prev.run.length; k++) {
                  if (used.has(k) || prev.run[k].text !== c.text) continue;
                  const p = prev.run[k],
                    dx = c.origin[0] - p.origin[0],
                    dy = c.origin[1] - p.origin[1],
                    odx = Math.abs(dx),
                    ody = Math.abs(dy),
                    tol = Math.max(0.55, Math.min(p.size, c.size) * 0.2),
                    minW = Math.min(
                      p.rect[2] - p.rect[0],
                      c.rect[2] - c.rect[0],
                    ),
                    minH = Math.min(
                      p.rect[3] - p.rect[1],
                      c.rect[3] - c.rect[1],
                    ),
                    ddx = Math.abs(dx - bestDx),
                    ddy = Math.abs(dy - bestDy),
                    inkHit =
                      (odx <= 0.01 && ody <= 0.01) || intersects(c.ink, p.ink),
                    halfOk =
                      (odx <= 0.01 || odx < minW * 0.5) &&
                      (ody <= 0.01 || ody < minH * 0.5),
                    rigidOk =
                      (odx <= 0.01 || odx < minW * 0.9) &&
                      (ody <= 0.01 || ody < minH * 0.9) &&
                      ddx <= 0.05 &&
                      ddy <= 0.05,
                    driftOk =
                      halfOk &&
                      inkHit &&
                      (ddx <= 0.01 || ddx < minW * 0.25) &&
                      (ddy <= 0.01 || ddy < minH * 0.25);
                  if (odx <= tol && ody <= tol && (rigidOk || driftOk)) {
                    matches[j] = k;
                    used.add(k);
                    break;
                  }
                }
              }
            }
          }
        }
        if (!matchedVisible || (sameOriginOnly && hasDisplacedTwin)) continue;
        // Check whether any newly introduced visible glyph of `cur` (either
        // unmatched or matching a clipped-out slot of `prev`) would be pulled
        // across a distinct intervening glyph already in `out` (e.g. `B`
        // between `A` and `C`).
        const blockedSlots = new Set<number>();
        if (out.length > 1) {
          const prevBox = visBox(prev);
          if (prevBox) {
            for (let j = curFirst; j <= curLast; j++) {
              if (!cur.shapes[j] || !cur.run[j].text.trim()) continue;
              const k = matches[j];
              if (k >= 0 && prev.shapes[k]) continue;
              const span = union(prevBox, cur.run[j].rect);
              for (let mi = 0; mi < out.length; mi++) {
                if (mi === pi) continue;
                const mid = out[mi],
                  [mLo, mHi] = visibleSpan(mid.run, mid.shapes, mid.clipped);
                let hitMid = false;
                for (let gi = mLo; gi <= mHi; gi++) {
                  if (!mid.shapes[gi] || !mid.run[gi].text.trim()) continue;
                  // Runs painted after `prev` (`mi > pi`) block if they lie
                  // anywhere between `prev` and `cur.run[j]`; runs painted
                  // before `prev` (`mi < pi`) only block if they overlap
                  // `cur.run[j]` itself (so `cur.run[j]` can still merge into
                  // that earlier run, e.g. `A, B, C, AXC`, without blocking
                  // reverse gap fills like `B, A, [(A) -600 (C)]`).
                  if (
                    mi > pi
                      ? containsCenter(span, mid.run[gi].rect) &&
                        !containsCenter(prevBox, mid.run[gi].rect)
                      : containsCenter(cur.run[j].rect, mid.run[gi].rect)
                  ) {
                    hitMid = true;
                    break;
                  }
                }
                if (hitMid) {
                  blockedSlots.add(j);
                  break;
                }
              }
            }
          }
        }
        let hasUnblockedMatch = false;
        for (let j = curFirst; j <= curLast; j++) {
          if (
            matches[j] >= 0 &&
            cur.shapes[j] &&
            cur.run[j].text.trim() &&
            !blockedSlots.has(j)
          ) {
            hasUnblockedMatch = true;
            break;
          }
        }
        if (!hasUnblockedMatch) continue;
        for (let j = 0; j < cur.run.length; j++) {
          const k = matches[j];
          if (k < 0 || blockedSlots.has(j)) continue;
          const co = cur.run[j].origin;
          if (
            !prev.origins[k].some(
              (o) =>
                Math.abs(o[0] - co[0]) <= 0.01 &&
                Math.abs(o[1] - co[1]) <= 0.01,
            )
          )
            prev.origins[k].push(co);
        }
        for (let j = curFirst; j <= curLast; j++) {
          const k = matches[j],
            shape = cur.shapes[j],
            curLayers = cur.layers[j];
          if (k < 0 || !shape || !curLayers.length || blockedSlots.has(j))
            continue;
          const prevShape = prev.shapes[k],
            c = cur.run[j],
            p = prev.run[k];
          if (
            !c.text.trim() &&
            prev.run.some(
              (o, oi) =>
                oi !== k &&
                prev.shapes[oi] &&
                o.text.trim() &&
                containsCenter(o.rect, c.rect),
            )
          )
            continue;
          if (!prevShape || !prev.layers[k].length) {
            let prevVis = k - 1;
            while (prevVis >= 0 && !prev.shapes[prevVis]) prevVis--;
            const staleSpace =
              c.space &&
              prevVis >= 0 &&
              !(j > 0 && matches[j - 1] === prevVis) &&
              closesSpace(prev.run[prevVis], c, prev.dir);
            prev.run[k] = staleSpace ? { ...c, space: false } : c;
            prev.shapes[k] = shape;
            prev.layers[k] = [...curLayers];
          } else {
            prev.run[k] = {
              ...p,
              rect: union(p.rect, c.rect),
              ink: union(p.ink, c.ink),
            };
            prev.shapes[k] = {
              appearance: prevShape.appearance,
              bbox:
                prevShape.bbox && shape.bbox
                  ? union(prevShape.bbox, shape.bbox)
                  : (prevShape.bbox ?? shape.bbox),
            };
            prev.layers[k].push(...curLayers);
          }
        }
        // Anchor unmatched visible glyphs using `cur.run`'s logical order plus
        // origin-aligned clipped slots (e.g. `X` in `procesXing`).
        const anchors = Int32Array.from(matches);
        if (sameOriginOnly) {
          for (let j = 0; j < cur.run.length; j++) {
            if (anchors[j] >= 0) continue;
            if (j >= curFirst && j <= curLast && cur.shapes[j]) continue;
            const c = cur.run[j];
            for (let k = 0; k < prev.run.length; k++) {
              const p = prev.run[k];
              if (
                Math.abs(p.origin[0] - c.origin[0]) <= 0.01 &&
                Math.abs(p.origin[1] - c.origin[1]) <= 0.01
              ) {
                anchors[j] = k;
                break;
              }
            }
          }
        }
        for (let j = curFirst; j <= curLast; j++) {
          if (matches[j] >= 0 || !cur.shapes[j] || blockedSlots.has(j))
            continue;
          const [dux, duy] = prev.dir,
            curPos = dux * cur.run[j].origin[0] + duy * cur.run[j].origin[1];
          let at = -1;
          for (let j2 = j + 1; j2 < cur.run.length; j2++) {
            if (anchors[j2] >= 0) {
              at = anchors[j2];
              let nextPos =
                dux * prev.run[at].origin[0] + duy * prev.run[at].origin[1];
              while (at > 0) {
                let anchoredEarlier = false;
                for (let j1 = j - 1; j1 >= 0; j1--) {
                  if (anchors[j1] === at - 1) {
                    anchoredEarlier = true;
                    break;
                  }
                }
                if (anchoredEarlier) break;
                const prevSlotPos =
                    dux * prev.run[at - 1].origin[0] +
                    duy * prev.run[at - 1].origin[1],
                  d1 = nextPos - prevSlotPos,
                  d2 = prevSlotPos - curPos;
                if (
                  (Math.abs(d1) <= 0.01 && Math.abs(d2) > 0.01) ||
                  (d1 > 0.01 && d2 > 0.01) ||
                  (d1 < -0.01 && d2 < -0.01)
                ) {
                  nextPos = prevSlotPos;
                  at--;
                } else break;
              }
              break;
            }
          }
          if (at < 0) {
            for (let j1 = j - 1; j1 >= 0; j1--) {
              if (anchors[j1] >= 0) {
                at = anchors[j1] + 1;
                let prevPos =
                  dux * prev.run[anchors[j1]].origin[0] +
                  duy * prev.run[anchors[j1]].origin[1];
                while (at < prev.run.length) {
                  let anchoredLater = false;
                  for (let j2 = j + 1; j2 < cur.run.length; j2++) {
                    if (anchors[j2] === at) {
                      anchoredLater = true;
                      break;
                    }
                  }
                  if (anchoredLater) break;
                  const atPos =
                      dux * prev.run[at].origin[0] +
                      duy * prev.run[at].origin[1],
                    d1 = atPos - prevPos,
                    d2 = curPos - atPos;
                  if (
                    (Math.abs(d1) <= 0.01 && Math.abs(d2) > 0.01) ||
                    (d1 > 0.01 && d2 > 0.01) ||
                    (d1 < -0.01 && d2 < -0.01)
                  ) {
                    prevPos = atPos;
                    at++;
                  } else break;
                }
                break;
              }
            }
          }
          if (at < 0) at = prev.run.length;
          // Drop explicit spaces overwritten by a non-space glyph from the
          // merged run (e.g. `(A C)` + `(AB)` + `(A CD)` -> `ABCD`).
          const c = cur.run[j];
          if (!c.text.trim()) {
            if (
              prev.run.some(
                (p, k) =>
                  prev.shapes[k] &&
                  p.text.trim() &&
                  containsCenter(p.rect, c.rect),
              )
            )
              continue;
          } else {
            for (let k = prev.run.length - 1; k >= 0; k--) {
              if (
                !prev.run[k].text.trim() &&
                containsCenter(c.rect, prev.run[k].rect)
              ) {
                prev.run.splice(k, 1);
                prev.shapes.splice(k, 1);
                prev.layers.splice(k, 1);
                prev.origins.splice(k, 1);
                if (k < at) at--;
                for (let m = 0; m < anchors.length; m++) {
                  if (anchors[m] === k) anchors[m] = -1;
                  else if (anchors[m] > k) anchors[m]--;
                }
              }
            }
          }
          let prevVis = at - 1;
          while (prevVis >= 0 && !prev.shapes[prevVis]) prevVis--;
          const staleSpace =
            c.space &&
            prevVis >= 0 &&
            !(j > 0 && anchors[j - 1] === prevVis) &&
            closesSpace(prev.run[prevVis], c, prev.dir);
          prev.run.splice(at, 0, staleSpace ? { ...c, space: false } : c);
          prev.shapes.splice(at, 0, cur.shapes[j]);
          prev.layers.splice(at, 0, cur.layers[j]);
          prev.origins.splice(at, 0, cur.origins[j]);
          let nextVis = at + 1;
          while (nextVis < prev.run.length && !prev.shapes[nextVis]) nextVis++;
          if (
            nextVis < prev.run.length &&
            prev.run[nextVis].space &&
            closesSpace(c, prev.run[nextVis], prev.dir)
          )
            prev.run[nextVis] = { ...prev.run[nextVis], space: false };
          for (let m = 0; m < anchors.length; m++)
            if (anchors[m] >= at) anchors[m]++;
          anchors[j] = at;
        }
        if (blockedSlots.size) {
          prev.rect = visBox(prev) ?? prev.rect;
          for (let j = curFirst; j <= curLast; j++) {
            if (!blockedSlots.has(j)) {
              cur.shapes[j] = null;
              cur.layers[j] = [];
            }
          }
          const remBox = visBox(cur);
          if (remBox) {
            cur.rect = remBox;
            [curFirst, curLast] = visibleSpan(
              cur.run,
              cur.shapes,
              cur.clipped,
            );
            continue;
          }
        }
        prev.rect = union(prev.rect, cur.rect);
        if (!cur.clipped) prev.clipped = false;
        if (cur.recovered) prev.recovered = true;
        mergedInto = true;
        break;
      }
      if (!mergedInto) out.push(cur);
    }
    return out;
  };
  let prepared = mergeRuns(mergeRuns(rawPrepared, true), false);
  // Fold any remaining fragment whose visible glyphs all land on exact
  // already-visible slot origins of another run (e.g. `0..31.8 (i)` whose
  // complement `31.8..250 (input)` merged into `(input)@31` or `(input)@30`).
  const visCount = (item: PreparedRun) => {
    const [lo, hi] = visibleSpan(item.run, item.shapes, item.clipped);
    let n = 0;
    for (let i = lo; i <= hi; i++)
      if (item.shapes[i] && item.run[i].text.trim()) n++;
    return n;
  };
  const absorbed = new Set<PreparedRun>();
  for (let ci = 0; ci < prepared.length; ci++) {
    const cur = prepared[ci];
    if (absorbed.has(cur)) continue;
    const [curFirst, curLast] = visibleSpan(cur.run, cur.shapes, cur.clipped),
      curVis = visCount(cur);
    if (!curVis) continue;
    for (let ti = 0; ti < prepared.length; ti++) {
      const target = prepared[ti];
      if (target === cur || absorbed.has(target) || !sameDir(cur, target))
        continue;
      if (ti > ci && visCount(target) <= curVis) continue;
      const matches = new Int32Array(cur.run.length).fill(-1);
      const used = new Set<number>();
      let allMatched = true;
      for (let j = curFirst; j <= curLast; j++) {
        if (!cur.shapes[j]) continue;
        const c = cur.run[j];
        for (let k = 0; k < target.run.length; k++) {
          if (
            used.has(k) ||
            !target.shapes[k] ||
            target.run[k].text !== c.text ||
            Math.abs(target.run[k].size - c.size) >
              Math.max(0.5, Math.min(target.run[k].size, c.size) * 0.2)
          )
            continue;
          if (
            target.origins[k].some(
              (o) =>
                Math.abs(o[0] - c.origin[0]) <= 0.01 &&
                Math.abs(o[1] - c.origin[1]) <= 0.01,
            )
          ) {
            matches[j] = k;
            used.add(k);
            break;
          }
        }
        if (matches[j] < 0) {
          allMatched = false;
          break;
        }
      }
      if (!allMatched) continue;
      for (let j = curFirst; j <= curLast; j++) {
        const k = matches[j],
          shape = cur.shapes[j],
          curLayers = cur.layers[j];
        if (k < 0 || !shape || !curLayers.length) continue;
        const prevShape = target.shapes[k],
          c = cur.run[j],
          p = target.run[k];
        if (!prevShape || !target.layers[k].length) {
          target.run[k] = c;
          target.shapes[k] = shape;
          target.layers[k] = [...curLayers];
        } else {
          target.run[k] = {
            ...p,
            rect: union(p.rect, c.rect),
            ink: union(p.ink, c.ink),
          };
          target.shapes[k] = {
            appearance: prevShape.appearance,
            bbox:
              prevShape.bbox && shape.bbox
                ? union(prevShape.bbox, shape.bbox)
                : (prevShape.bbox ?? shape.bbox),
          };
          target.layers[k].push(...curLayers);
        }
      }
      target.rect = union(target.rect, cur.rect);
      absorbed.add(cur);
      break;
    }
  }
  if (absorbed.size) prepared = prepared.filter((r) => !absorbed.has(r));
  // Reorder same-baseline runs whose visible spans strictly interleave or
  // enclose one another (e.g. `A..F` + `B` + `CDE`, `B..D` + `C..E` + `A..F`,
  // `B` + `C` + `(A  D)`, or `ski..ng ski..ng` + `[(i) -2510 (i)]`), dropping
  // explicit spaces overwritten by non-space glyphs from another run.
  if (prepared.length > 1) {
    interface RunSpanInfo {
      idx: number;
      lo: number;
      hi: number;
      minPos: number;
      maxPos: number;
      em: number;
      basePt: [number, number];
      stepSign: number;
    }
    const infos: (RunSpanInfo | null)[] = prepared.map((r, idx) => {
      const [lo, hi] = visibleSpan(r.run, r.shapes, r.clipped),
        [dux, duy] = r.dir;
      let minPos = Infinity,
        maxPos = -Infinity,
        em = 0,
        firstPos: number | undefined,
        lastPos: number | undefined,
        basePt: [number, number] | undefined;
      for (let i = lo; i <= hi; i++) {
        if (!r.shapes[i] || !r.run[i].text.trim()) continue;
        const c = r.run[i],
          pos = dux * c.origin[0] + duy * c.origin[1];
        if (pos < minPos) minPos = pos;
        if (pos > maxPos) maxPos = pos;
        if (c.size > em) em = c.size;
        if (firstPos === undefined) {
          firstPos = pos;
          basePt = c.origin;
        }
        lastPos = pos;
      }
      if (firstPos === undefined || !basePt) return null;
      const stepSign =
        lastPos! < firstPos - 0.01
          ? -1
          : lastPos! > firstPos + 0.01
            ? 1
            : 0;
      return { idx, lo, hi, minPos, maxPos, em, basePt, stepSign };
    });
    const parent = prepared.map((_, i) => i);
    const find = (x: number): number =>
      parent[x] === x ? x : (parent[x] = find(parent[x]));
    const unite = (a: number, b: number) => {
      const ra = find(a),
        rb = find(b);
      if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb);
    };
    for (let i = 0; i < prepared.length; i++) {
      const a = infos[i];
      if (!a) continue;
      const [dux, duy] = prepared[i].dir;
      for (let j = i + 1; j < prepared.length; j++) {
        const b = infos[j];
        if (!b || !sameDir(prepared[i], prepared[j])) continue;
        const dx = b.basePt[0] - a.basePt[0],
          dy = b.basePt[1] - a.basePt[1],
          perp = Math.abs(-duy * dx + dux * dy);
        if (perp > Math.max(a.em, b.em) * 0.55) continue;
        const encloses =
          (a.minPos < b.minPos - 0.01 && b.minPos < a.maxPos - 0.01) ||
          (b.minPos < a.minPos - 0.01 && a.minPos < b.maxPos - 0.01);
        if (encloses) unite(i, j);
      }
    }
    const groups = new Map<number, number[]>();
    for (let i = 0; i < prepared.length; i++) {
      if (!infos[i]) continue;
      const root = find(i);
      let g = groups.get(root);
      if (!g) {
        g = [];
        groups.set(root, g);
      }
      g.push(i);
    }
    const dropIndices = new Set<number>();
    interface ClusterSlot {
      runIdx: number;
      slotIdx: number;
      glyph: Glyph;
      shape: GlyphShape;
      layers: GlyphLayer[];
      origins: [number, number][];
      pos: number;
    }
    interface ClusterUnit {
      runIdx: number;
      slotIdx: number;
      pos: number;
      slots: ClusterSlot[];
    }
    // Group consecutive same-run slots that step backward or stay at the
    // same position AND overlap in character cell (e.g. combining accents
    // `[(\302) 650 (e)]`) into atomic units so global sorting never reverses
    // an accent and its base without capturing separated letters (`D` -> `C`).
    const makeUnits = (list: ClusterSlot[]) => {
      const units: ClusterUnit[] = [];
      for (const s of list) {
        const prevUnit = units.at(-1),
          prevSlot = prevUnit?.slots.at(-1);
        if (
          prevUnit &&
          prevSlot &&
          prevUnit.runIdx === s.runIdx &&
          s.pos <= prevSlot.pos + 0.01 &&
          (containsCenter(prevSlot.glyph.rect, s.glyph.rect) ||
            containsCenter(s.glyph.rect, prevSlot.glyph.rect))
        ) {
          prevUnit.slots.push(s);
          if (s.pos < prevUnit.pos) prevUnit.pos = s.pos;
        } else {
          units.push({
            runIdx: s.runIdx,
            slotIdx: s.slotIdx,
            pos: s.pos,
            slots: [s],
          });
        }
      }
      return units;
    };
    const cmpUnit = (a: ClusterUnit, b: ClusterUnit) =>
      Math.abs(a.pos - b.pos) > 0.01
        ? a.pos - b.pos
        : a.runIdx - b.runIdx || a.slotIdx - b.slotIdx;
    for (const rawMembers of groups.values()) {
      if (rawMembers.length < 2) continue;
      let members = rawMembers;
      const buildCluster = (list: number[]) => {
        const host = prepared[list[0]],
          [dux, duy] = host.dir,
          hasNeg = list.some((m) => infos[m]!.stepSign < 0),
          hasPos = list.some((m) => infos[m]!.stepSign > 0),
          sign = hasNeg && !hasPos ? -1 : 1,
          alongX = Math.abs(dux) >= Math.abs(duy),
          axis = alongX ? 0 : 1,
          axisSign = (alongX ? dux : duy) * sign,
          oblique = Math.abs(dux) > 1e-3 && Math.abs(duy) > 1e-3;
        const slots: ClusterSlot[] = [];
        let em = 0;
        for (const m of list) {
          const r = prepared[m],
            info = infos[m]!;
          if (info.em > em) em = info.em;
          for (let k = info.lo; k <= info.hi; k++) {
            const shape = r.shapes[k];
            if (!shape) continue;
            const glyph = r.run[k];
            slots.push({
              runIdx: m,
              slotIdx: k,
              glyph,
              shape,
              layers: r.layers[k],
              origins: r.origins[k],
              pos: sign * (dux * glyph.origin[0] + duy * glyph.origin[1]),
            });
          }
        }
        const nonSpaces = slots.filter((s) => s.glyph.text.trim().length > 0);
        const kept = slots.filter((s) => {
          if (s.glyph.text.trim().length > 0) return true;
          return !nonSpaces.some(
            (ns) =>
              ns.runIdx !== s.runIdx &&
              containsCenter(ns.glyph.rect, s.glyph.rect),
          );
        });
        const sortedNonSpaces = makeUnits(nonSpaces)
          .sort(cmpUnit)
          .flatMap((u) => u.slots);
        return { host, axis, axisSign, oblique, em, kept, sortedNonSpaces };
      };
      // Partition sorted non-spaces into local column segments separated by
      // line-breaking gaps (`> maxGap`) and keep only runs that share at least
      // one local segment with another run, so independent columns neither
      // reorder nor veto unrelated local fills.
      const findActiveRuns = (c: ReturnType<typeof buildCluster>) => {
        const segMaxGap = c.oblique ? c.em * 2.5 : c.em * 1.25;
        const active = new Set<number>();
        const segRuns = new Set<number>();
        const flush = () => {
          if (segRuns.size >= 2) for (const r of segRuns) active.add(r);
          segRuns.clear();
        };
        for (let i = 0; i < c.sortedNonSpaces.length; i++) {
          const curSlot = c.sortedNonSpaces[i];
          if (i > 0) {
            const prevSlot = c.sortedNonSpaces[i - 1],
              gap = c.oblique
                ? curSlot.pos - prevSlot.pos
                : c.axisSign > 0
                  ? curSlot.glyph.rect[c.axis] - prevSlot.glyph.rect[c.axis + 2]
                  : prevSlot.glyph.rect[c.axis] -
                    curSlot.glyph.rect[c.axis + 2];
            if (gap > segMaxGap) flush();
          }
          segRuns.add(curSlot.runIdx);
        }
        flush();
        return active;
      };
      let cluster = buildCluster(members);
      let activeRuns = findActiveRuns(cluster);
      if (activeRuns.size < 2) continue;
      if (activeRuns.size < members.length) {
        members = members.filter((m) => activeRuns.has(m));
        cluster = buildCluster(members);
        activeRuns = findActiveRuns(cluster);
        if (activeRuns.size < 2) continue;
      }
      let inkOk = true;
      for (let i = 0; i < cluster.sortedNonSpaces.length - 1; i++) {
        const a = cluster.sortedNonSpaces[i],
          b = cluster.sortedNonSpaces[i + 1];
        if (a.runIdx !== b.runIdx && intersects(a.glyph.ink, b.glyph.ink)) {
          inkOk = false;
          break;
        }
      }
      if (!inkOk) continue;
      const ordered = makeUnits(cluster.kept)
        .sort(cmpUnit)
        .flatMap((u) => u.slots);
      const hostLo = infos[members[0]]!.lo;
      const glyphs = ordered.map((s, i) => {
        if (!s.glyph.space) return s.glyph;
        const samePred =
          i === 0
            ? s.runIdx === members[0] && s.slotIdx === hostLo
            : s.runIdx === ordered[i - 1].runIdx &&
              s.slotIdx === ordered[i - 1].slotIdx + 1;
        if (samePred) return s.glyph;
        if (i > 0 && !closesSpace(ordered[i - 1].glyph, s.glyph, cluster.host.dir))
          return s.glyph;
        return { ...s.glyph, space: false };
      });
      let rect: Rect = [...cluster.host.rect];
      for (const m of members) rect = union(rect, prepared[m].rect);
      prepared[members[0]] = {
        ...cluster.host,
        rect,
        clipped: false,
        run: glyphs,
        shapes: ordered.map((s) => s.shape),
        layers: ordered.map((s) => s.layers),
        origins: ordered.map((s) => s.origins),
      };
      for (let i = 1; i < members.length; i++) dropIndices.add(members[i]);
    }
    if (dropIndices.size)
      prepared = prepared.filter((_, i) => !dropIndices.has(i));
  }
  let previous: Glyph | undefined;
  for (const item of prepared) {
    const { object, run, shapes, layers, clipped, dir } = item;
    const { matrix: m } = object;
    const [ux, uy] = dir,
      oblique = Math.abs(ux) > 1e-3 && Math.abs(uy) > 1e-3,
      along = Math.abs(m[0]) >= Math.abs(m[1]) ? 0 : 1;
    const [firstVisible, lastVisible] = visibleSpan(run, shapes, clipped);
    for (let i = firstVisible; i <= lastVisible; i++) {
      const c = run[i],
        shape = shapes[i],
        appearance = finalizeLayers(layers[i]);
      if (!shape || appearance === null) continue;
      const charRect = shape.bbox ? union(c.rect, shape.bbox) : c.rect,
        charInk = shape.bbox ? union(c.ink, shape.bbox) : c.ink;
      const last = previous,
        dx = last ? c.origin[0] - last.origin[0] : 0,
        dy = last ? c.origin[1] - last.origin[1] : 0,
        perp = Math.abs(-uy * dx + ux * dy),
        step = ux * dx + uy * dy,
        gap = !last
          ? 0
          : oblique
            ? step
            : dir[along] < 0
              ? last.rect[along] - c.rect[along + 2]
              : c.rect[along] - last.rect[along + 2],
        em = Math.max(last?.size ?? 0, c.size);
      let line = lines.at(-1);
      // Keep inline scripts together with their base, but split independent
      // columns even if PDFium emitted only a space across the gutter.
      if (
        !line ||
        !last ||
        perp > em * 0.55 ||
        (oblique
          ? step > em * 2.5 || step < -em * 0.5
          : gap > em * 1.25 || gap < -em)
      ) {
        line = { text: "", chars: [], rect: charRect };
        lines.push(line);
      } else {
        if (
          (c.space || (!oblique && gap > em * 0.2)) &&
          last.text.trim() &&
          c.text.trim() &&
          gap > 0
        ) {
          const space: Rect = [...c.rect];
          if (!oblique) {
            space[along] = Math.min(last.rect[along + 2], c.rect[along + 2]);
            space[along + 2] = space[along] + gap;
          }
          line.chars.push({ text: " ", rect: space });
          line.text += " ";
        }
        line.rect = union(line.rect, charRect);
      }
      if (c.text.trim() && charInk[3] > charInk[1]) ink.push(charInk);
      line.chars.push({
        text: c.text,
        rect: charRect,
        origin: c.origin,
        size: c.size,
        appearance,
      });
      line.text += c.text;
      previous = c;
    }
  }
  const visible = lines.filter((line) => line.text.trim());
  const blocks: TextBlock[] = [];
  for (const line of visible) {
    let word: Word | null = null;
    for (const char of line.chars) {
      if (/\s/u.test(char.text)) word = null;
      else if (word) {
        word.text += char.text;
        word.rect = union(word.rect, char.rect);
      } else {
        word = { text: char.text, rect: [...char.rect] };
        words.push(word);
      }
    }
    const last = blocks.at(-1),
      prev = last?.lines.at(-1);
    if (
      last &&
      prev &&
      line.rect[1] > prev.rect[1] &&
      line.rect[1] - prev.rect[3] < (prev.rect[3] - prev.rect[1]) * 0.5 &&
      line.rect[0] < prev.rect[2] &&
      line.rect[2] > prev.rect[0]
    ) {
      last.lines.push(line);
      last.rect = union(last.rect, line.rect);
      last.text += line.text + "\n";
    } else
      blocks.push({ lines: [line], rect: line.rect, text: line.text + "\n" });
  }
  return { lines: visible, words, blocks, ink: ink.sort((a, b) => a[1] - b[1]) };
}

export class PdfPage {
  private columns?: boolean;
  private bands?: Span[];
  private rulerLines?: Set<Line>;
  private matrix;
  private content?: ReturnType<typeof extract>;
  private items?: PageObject[];
  private annots?: PageAnnotation[];
  private hasWidgets?: boolean;
  private shapes?: Rect[];
  bounds: Rect;
  constructor(
    private document: number,
    readonly handle: number,
    public number: number,
    public label: string,
    private renderSvgCrop: (clip: Rect) => string,
    private getOutlines: () => GlyphOutlines | undefined,
    private onAnnotRender: () => void,
    private getFormHandle: () => number,
  ) {
    this.bounds = [
      0,
      0,
      pdf.FPDF_GetPageWidthF(handle),
      pdf.FPDF_GetPageHeightF(handle),
    ];
    this.matrix = pageMatrix(handle);
  }
  destPoint(pdfX: number | null, pdfY: number | null) {
    const [dx, dy] = point(this.matrix, pdfX ?? 0, pdfY ?? 0);
    const swapped = this.matrix[0] === 0;
    return {
      x: (swapped ? pdfY : pdfX) !== null ? dx : 0,
      y: (swapped ? pdfX : pdfY) !== null ? dy : 0,
    };
  }
  destRect(rect: Rect) {
    return transform(this.matrix, rect);
  }
  get objects() {
    return (this.items ??= pageObjects(this.handle, this.bounds, this.matrix));
  }
  get annotations(): PageAnnotation[] {
    if (this.annots) return this.annots;
    const list: PageAnnotation[] = [],
      count = pdf.FPDFPage_GetAnnotCount(this.handle),
      rotated = this.matrix[0] !== 1;
    let widgets = false;
    for (let index = 0; index < count; index++) {
      const annot = pdf.FPDFPage_GetAnnot(this.handle, index);
      if (!annot) continue;
      try {
        const flags = pdf.FPDFAnnot_GetFlags(annot);
        if (flags & 0x22) continue;
        const subtype = pdf.FPDFAnnot_GetSubtype(annot);
        if (subtype === 20) widgets = true;
        if (
          subtype === 2 &&
          !pdf.EPDFAnnot_HasAppearanceStream(annot, 0) &&
          !hasVisibleLinkBorder(annot)
        )
          continue;
        const rect = buffer(16, (p) => {
          if (!pdf.FPDFAnnot_GetRect(annot, p)) return null;
          const [l, t, r, b] = new Float32Array(view(p).buffer, p, 4);
          // PDF 1.7 §12.5.3: NoRotate (bit 5 = 0x10) anchors the upper-left corner
          // (l, t) on the rotated page and keeps width/height unrotated.
          if (flags & 0x10 && rotated) {
            const [ux, uy] = point(this.matrix, l, t);
            return intersect(
              [ux, uy, ux + Math.abs(r - l), uy + Math.abs(t - b)],
              this.bounds,
            );
          }
          return intersect(this.destRect([l, b, r, t]), this.bounds);
        });
        if (!rect || rect[2] <= rect[0] || rect[3] <= rect[1]) continue;
        list.push({ index, flags, rect });
      } finally {
        pdf.FPDFPage_CloseAnnot(annot);
      }
    }
    this.hasWidgets = widgets;
    return (this.annots = list);
  }
  private hasWidgetAnnotations() {
    if (this.hasWidgets === undefined) void this.annotations;
    return this.hasWidgets!;
  }
  private renderIsolatedObject(targetId: number, clip: Rect) {
    const hidden: number[] = [];
    try {
      for (const o of this.objects) {
        if (o.id === targetId) continue;
        pdf.FPDFPageObj_SetIsActive(o.id, false);
        hidden.push(o.id);
      }
      return this.raster(clip, 3, false, true, true, false);
    } finally {
      for (let i = hidden.length - 1; i >= 0; i--)
        pdf.FPDFPageObj_SetIsActive(hidden[i], true);
    }
  }
  private get layout() {
    return (this.content ??= extract(
      this.document,
      this.handle,
      this.objects,
      this.matrix,
      this.bounds,
      this.getOutlines(),
      (id, clip) => this.renderIsolatedObject(id, clip),
    ));
  }
  get lines() {
    return this.layout.lines;
  }
  get words() {
    return this.layout.words;
  }
  get blocks() {
    return this.layout.blocks;
  }
  get textInk() {
    return this.layout.ink;
  }
  get drawings() {
    return (this.shapes ??= this.objects
      .filter(darkDrawing)
      .map((o) => o.rect));
  }
  get width() {
    return this.bounds[2] - this.bounds[0];
  }
  /** Regularly spaced line numbers in the outer margin. */
  get lineRulers(): ReadonlySet<Line> {
    if (this.rulerLines) return this.rulerLines;
    const rulers = (this.rulerLines = new Set());
    const prose = this.lines.filter(
      (line) =>
        line.rect[2] - line.rect[0] > this.width * 0.25 &&
        line.text.trim().split(/\s+/).length >= 5,
    );
    if (!prose.length) return rulers;
    const left = Math.min(...prose.map((line) => line.rect[0]));
    const right = Math.max(...prose.map((line) => line.rect[2]));
    const heights = prose
      .map((line) => line.rect[3] - line.rect[1])
      .sort((a, b) => a - b);
    const proseHeight = heights[Math.floor(heights.length / 2)];
    const numbers = this.lines.filter(
      (line) =>
        /^\d+$/.test(line.text.trim()) &&
        line.rect[2] - line.rect[0] <= 18 &&
        line.rect[3] - line.rect[1] < proseHeight * 0.85,
    );
    const outer = this.width * 0.15;
    const margins = [
      numbers.filter(
        (line) => line.rect[2] <= Math.min(left - 8, this.bounds[0] + outer),
      ),
      numbers.filter(
        (line) => line.rect[0] >= Math.max(right + 8, this.bounds[2] - outer),
      ),
    ];
    // A numeric label alone says little. A line ruler increments regularly
    // down the side of the page and uses a fixed left or right alignment.
    for (const margin of margins) {
      margin.sort((a, b) => a.rect[1] - b.rect[1]);
      let run: Line[] = [];
      let spacing = 0;
      function finish() {
        if (run.length >= 6) run.forEach((line) => rulers.add(line));
      }
      for (const line of margin) {
        const last = run.at(-1);
        if (!last) {
          run.push(line);
          continue;
        }
        const first = run[0];
        const aligned =
          Math.abs(line.rect[0] - first.rect[0]) < 1.5 ||
          Math.abs(line.rect[2] - first.rect[2]) < 1.5;
        const step = line.rect[1] - last.rect[1];
        if (
          Number(line.text) === Number(last.text) + 1 &&
          aligned &&
          step > 0 &&
          (run.length === 1 || Math.abs(step - spacing) < 0.75)
        ) {
          if (run.length === 1) spacing = step;
          run.push(line);
        } else {
          finish();
          run = [line];
        }
      }
      finish();
    }
    return rulers;
  }
  get twoColumns() {
    if (this.columns === undefined) {
      const middle = this.bounds[0] + this.width / 2;
      const prose = this.lines.filter(
        (l) =>
          l.text.trim().split(/\s+/).length >= 5 &&
          l.rect[2] - l.rect[0] > this.width * 0.25,
      );
      const left = prose.filter((l) => l.rect[2] < middle),
        right = prose.filter((l) => l.rect[0] > middle);
      // Lines side by side, and more of them than lines across the middle:
      // a page of one column may set a few lines side by side, as two
      // displays in a row.
      this.columns =
        left.filter((a) =>
          right.some(
            (b) =>
              Math.min(a.rect[3], b.rect[3]) - Math.max(a.rect[1], b.rect[1]) >
              3,
          ),
        ).length >= 3 && 2 * (left.length + right.length) > prose.length;
    }
    return this.columns;
  }
  // On a page with two columns, the heights at which something prints across
  // the gutter between them: a title, an abstract, a wide figure or table.
  // A column's text leaves the gutter blank; a glyph, a dark shape or an
  // image that crosses it inks it.
  get spanning(): Span[] {
    if (this.bands) return this.bands;
    this.bands = [];
    if (!this.twoColumns) return this.bands;
    const middle = this.bounds[0] + this.width / 2,
      gutter = (r: Rect) => r[0] < middle + 4 && r[2] > middle - 4,
      inked: Span[] = [
        ...this.lines.flatMap((l) =>
          l.chars
            .filter((c) => c.text.trim() && gutter(c.rect))
            .map((c): Span => [c.rect[1], c.rect[3]]),
        ),
        ...this.drawings
          .filter(gutter)
          .map((r): Span => [r[1] - 0.5, r[3] + 0.5]),
      ].sort((a, b) => a[0] - b[0]);
    // Inked heights join unless a line of column prose prints between them:
    // an author block or a table may leave the gutter blank on some rows.
    const prose = this.lines.filter(
      (l) =>
        this.side(l.rect) >= 0 &&
        l.text.trim().split(/\s+/).length >= 5 &&
        l.rect[2] - l.rect[0] > this.width * 0.25,
    );
    for (const [y0, y1] of inked) {
      const last = this.bands.at(-1);
      if (
        last &&
        (y0 <= last[1] ||
          !prose.some((l) => l.rect[1] >= last[1] - 1 && l.rect[3] <= y0 + 1))
      )
        last[1] = Math.max(last[1], y1);
      else this.bands.push([y0, y1]);
    }
    return this.bands;
  }
  // The half of a page with two columns that a rect lies in, if either.
  private side(rect: Rect) {
    if (!this.twoColumns) return -1;
    const middle = this.bounds[0] + this.width / 2;
    return rect[2] <= middle ? 0 : rect[0] >= middle ? 1 : -1;
  }
  /** The column a rect prints in: -1 on a page without columns, across the
   * gutter, or in a band printed across both columns, such as a cell of a
   * wide table. */
  column(rect: Rect) {
    const side = this.side(rect),
      middle = (rect[1] + rect[3]) / 2;
    return side >= 0 &&
      this.spanning.some(([a, b]) => middle >= a && middle <= b)
      ? -1
      : side;
  }
  columnBounds(column: number): [number, number] {
    const middle = this.bounds[0] + this.width / 2;
    return column === 0
      ? [this.bounds[0], middle]
      : column === 1
        ? [middle, this.bounds[2]]
        : [this.bounds[0], this.bounds[2]];
  }
  get height() {
    return this.bounds[3] - this.bounds[1];
  }
  search(needle: string): Rect[] {
    if (!needle) return [];
    const hits: Rect[] = [],
      target = needle.normalize("NFC").toLowerCase();
    for (const line of this.lines) {
      let value = "";
      const boxes: Rect[] = [];
      for (const char of line.chars) {
        const part = char.text.normalize("NFC").toLowerCase();
        value += part;
        for (let i = 0; i < part.length; i++) boxes.push(char.rect);
      }
      for (
        let i = value.indexOf(target);
        i >= 0;
        i = value.indexOf(target, i + target.length)
      )
        hits.push(boxes.slice(i, i + target.length).reduce(union));
    }
    return hits;
  }
  text(clip: Rect = this.bounds) {
    return this.lines
      .map((l) =>
        l.chars
          .filter((c) => containsCenter(clip, c.rect))
          .map((c) => c.text)
          .join(""),
      )
      .filter(Boolean)
      .join("\n");
  }
  // Compare in clip coordinates or use the page's pixel grid. PDFium
  // truncates glyph positions to pixels after float32 matrix composition.
  // A one-thousandth point inset keeps a glyph at zero on the same side
  // of the pixel boundary when translating the same run across a page.
  raster(
    clip: Rect,
    scale = 2,
    gray = false,
    origin = false,
    alpha = false,
    annots = false,
  ): Raster {
    const offset = (n: number) =>
      origin ? (n - 0.001) * scale : Math.floor(n * scale);
    const x = offset(clip[0]),
      y = offset(clip[1]),
      width = Math.max(
        1,
        Math.ceil(
          origin ? (clip[2] - clip[0]) * scale - 1e-3 : clip[2] * scale - x,
        ),
      ),
      height = Math.max(
        1,
        Math.ceil(
          origin ? (clip[3] - clip[1]) * scale - 1e-3 : clip[3] * scale - y,
        ),
      ),
      bitmap = pdf.FPDFBitmap_Create(width, height, 1);
    if (!bitmap)
      throw new Error(`PDFium could not allocate a ${width}×${height} bitmap`);
    try {
      pdf.FPDFBitmap_FillRect(
        bitmap,
        0,
        0,
        width,
        height,
        alpha ? 0 : 0xffffffff,
      );
      buffer(40, (p) => {
        new Float32Array(view(p).buffer, p, 10).set([
          scale,
          0,
          0,
          scale,
          -x,
          -y,
          0,
          0,
          width,
          height,
        ]);
        if (annots) this.onAnnotRender();
        pdf.FPDF_RenderPageBitmapWithMatrix(
          bitmap,
          this.handle,
          p,
          p + 24,
          annots ? 1 : 0,
        );
        if (annots && this.hasWidgetAnnotations()) {
          const form = this.getFormHandle();
          if (form)
            pdf.FPDF_FFLDraw(
              form,
              bitmap,
              this.handle,
              Math.round(-x),
              Math.round(-y),
              Math.round(this.bounds[2] * scale),
              Math.round(this.bounds[3] * scale),
              0,
              1,
            );
        }
      });
      const bgra = bitmapBytes(bitmap),
        channels = gray ? 1 : alpha ? 4 : 3,
        stride = width * channels,
        pixels = new Uint8Array(stride * height);
      for (let i = 0, j = 0; i < bgra.length; i += 4) {
        const b = bgra[i],
          g = bgra[i + 1],
          r = bgra[i + 2];
        if (gray) pixels[j++] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
        else {
          pixels[j++] = r;
          pixels[j++] = g;
          pixels[j++] = b;
          if (alpha) pixels[j++] = bgra[i + 3];
        }
      }
      return { width, height, channels, stride, pixels };
    } finally {
      pdf.FPDFBitmap_Destroy(bitmap);
    }
  }
  textRaster(clip: Rect = this.bounds, scale = 2, origin = true): Raster {
    const hidden = this.objects.filter((o) => o.type !== TEXT);
    for (const o of hidden) pdf.FPDFPageObj_SetIsActive(o.id, false);
    try {
      return this.raster(clip, scale, false, origin, true, false);
    } finally {
      for (const o of hidden) pdf.FPDFPageObj_SetIsActive(o.id, true);
    }
  }
  png(clip: Rect = this.bounds, scale = 3) {
    const { width, height, pixels } = this.raster(clip, scale, false, true, false, true);
    return encodePng(width, height, pixels);
  }
  svg(clip: Rect = this.bounds) {
    return this.renderSvgCrop(clip);
  }
  close() {
    pdf.FPDF_ClosePage(this.handle);
  }
}

export class PdfDocument {
  private handle = 0;
  private data: number;
  private size: number;
  private glyphHandle = -1;
  private glyphFailed = false;
  private svgHandle = -1;
  private renderedAnnots = false;
  private formInfo = 0;
  private formHandle = 0;
  private formPages = new Set<number>();
  private pages = new Map<number, PdfPage>();
  private bookmarks?: OutlineEntry[];
  constructor(input: string | Uint8Array) {
    const bytes = typeof input === "string" ? fs.readFileSync(input) : input;
    this.size = bytes.length;
    this.data = malloc(bytes.length);
    if (!this.data) throw new Error("PDFium could not allocate document data");
    try {
      heap.HEAPU8.set(bytes, this.data);
      this.handle = pdf.FPDF_LoadMemDocument(this.data, bytes.length, "");
      if (!this.handle)
        throw new Error(
          `PDFium could not open document (error ${pdf.FPDF_GetLastError()})`,
        );
    } finally {
      if (!this.handle) free(this.data);
    }
  }
  private rawBytes() {
    return heap.HEAPU8.subarray(this.data, this.data + this.size);
  }
  private pageOutlines(number: number): GlyphOutlines | undefined {
    if (this.glyphFailed) return undefined;
    if (this.glyphHandle < 0) {
      try {
        this.glyphHandle = openSvgDocument(this.rawBytes());
      } catch {
        this.glyphFailed = true;
        return undefined;
      }
    }
    return pageGlyphOutlines(this.glyphHandle, number);
  }
  private svgDocumentBytes(): Uint8Array | null {
    const needsAppearance = (annot: number) => {
      if (pdf.FPDFAnnot_GetFlags(annot) & 0x22) return false;
      if (pdf.EPDFAnnot_HasAppearanceStream(annot, 0)) return false;
      if (pdf.FPDFAnnot_GetSubtype(annot) === 2 && !hasVisibleLinkBorder(annot))
        return false;
      return true;
    };
    const couldHaveVisibleAnnot = (annot: number) => {
      if (pdf.FPDFAnnot_GetFlags(annot) & 0x22) return false;
      if (
        pdf.FPDFAnnot_GetSubtype(annot) === 2 &&
        !pdf.EPDFAnnot_HasAppearanceStream(annot, 0) &&
        !hasVisibleLinkBorder(annot)
      )
        return false;
      return true;
    };
    const count = this.length;
    let shouldInspectClone = false;
    for (let i = 0; i < count && !shouldInspectClone; i++) {
      const existing = this.pages.get(i),
        page = existing ? existing.handle : pdf.FPDF_LoadPage(this.handle, i);
      if (!page) continue;
      try {
        const annots = pdf.FPDFPage_GetAnnotCount(page);
        for (let j = 0; j < annots; j++) {
          const annot = pdf.FPDFPage_GetAnnot(page, j);
          if (!annot) continue;
          try {
            // Once FPDF_ANNOT has rendered on `this.handle`, PDFium may have
            // synthesized /AP in memory that is absent from the raw bytes.
            if (
              this.renderedAnnots
                ? couldHaveVisibleAnnot(annot)
                : needsAppearance(annot)
            ) {
              shouldInspectClone = true;
              break;
            }
          } finally {
            pdf.FPDFPage_CloseAnnot(annot);
          }
        }
      } finally {
        if (!existing) pdf.FPDF_ClosePage(page);
      }
    }
    if (!shouldInspectClone) return null;
    // Synthesize missing vector appearance streams on a temporary clone from
    // the original bytes so hayro-svg renders visible annotations without
    // mutating the document used for diffing.
    const clone = pdf.FPDF_LoadMemDocument(this.data, this.size, "");
    if (!clone) return null;
    try {
      let generated = false;
      for (let i = 0; i < count; i++) {
        const page = pdf.FPDF_LoadPage(clone, i);
        if (!page) continue;
        try {
          const annots = pdf.FPDFPage_GetAnnotCount(page);
          for (let j = 0; j < annots; j++) {
            const annot = pdf.FPDFPage_GetAnnot(page, j);
            if (!annot) continue;
            try {
              if (needsAppearance(annot)) {
                pdf.EPDFAnnot_GenerateAppearance(annot);
                generated = true;
              }
            } finally {
              pdf.FPDFPage_CloseAnnot(annot);
            }
          }
        } finally {
          pdf.FPDF_ClosePage(page);
        }
      }
      if (!generated) return null;
      const writer = pdf.PDFiumExt_OpenFileWriter();
      try {
        if (!pdf.FPDF_SaveAsCopy(clone, writer, 0)) return null;
        const size = pdf.PDFiumExt_GetFileWriterSize(writer);
        if (size <= 0) return null;
        const out = malloc(size);
        if (!out) return null;
        try {
          pdf.PDFiumExt_GetFileWriterData(writer, out, size);
          return heap.HEAPU8.slice(out, out + size);
        } finally {
          free(out);
        }
      } finally {
        pdf.PDFiumExt_CloseFileWriter(writer);
      }
    } finally {
      pdf.FPDF_CloseDocument(clone);
    }
  }
  private ensureSvgHandle() {
    if (this.svgHandle < 0) {
      const synthesized = this.svgDocumentBytes();
      if (synthesized) this.svgHandle = openSvgDocument(synthesized);
      else {
        if (this.glyphHandle < 0)
          this.glyphHandle = openSvgDocument(this.rawBytes());
        this.svgHandle = this.glyphHandle;
      }
    }
    return this.svgHandle;
  }
  pageSvg(number: number) {
    return renderPageSvg(this.ensureSvgHandle(), number);
  }
  pageSvgCrop(number: number, clip: Rect) {
    return renderPageSvgCrop(this.ensureSvgHandle(), number, clip);
  }
  get length() {
    return pdf.FPDF_GetPageCount(this.handle);
  }
  pageLabel(number: number) {
    return wideString((p, n) =>
      pdf.FPDF_GetPageLabel(this.handle, number, p, n),
    );
  }
  private formHandleForPage(pageHandle: number) {
    if (!this.formHandle) {
      this.formInfo = pdf.PDFiumExt_OpenFormFillInfo();
      this.formHandle = pdf.PDFiumExt_InitFormFillEnvironment(
        this.handle,
        this.formInfo,
      );
    }
    if (this.formHandle && !this.formPages.has(pageHandle)) {
      pdf.FORM_OnAfterLoadPage(pageHandle, this.formHandle);
      this.formPages.add(pageHandle);
    }
    return this.formHandle;
  }
  page(number: number) {
    if (!this.pages.has(number)) {
      const handle = pdf.FPDF_LoadPage(this.handle, number);
      if (!handle) throw new Error(`PDFium could not load page ${number + 1}`);
      try {
        this.pages.set(
          number,
          new PdfPage(
            this.handle,
            handle,
            number,
            this.pageLabel(number) || String(number + 1),
            (clip) => this.pageSvgCrop(number, clip),
            () => this.pageOutlines(number),
            () => {
              this.renderedAnnots = true;
            },
            () => this.formHandleForPage(handle),
          ),
        );
      } finally {
        if (!this.pages.has(number)) pdf.FPDF_ClosePage(handle);
      }
    }
    return this.pages.get(number)!;
  }
  private location(dest: number) {
    if (!dest) return null;
    const page = pdf.FPDFDest_GetDestPageIndex(this.handle, dest);
    if (page < 0) return null;
    const pos = this.page(page);
    return buffer(24, (p) => {
      const xyz = pdf.FPDFDest_GetLocationInPage(
          dest,
          p,
          p + 4,
          p + 8,
          p + 12,
          p + 16,
          p + 20,
        ),
        v = view(p);
      if (xyz) {
        return {
          page,
          ...pos.destPoint(
            v.getInt32(0, true) ? v.getFloat32(12, true) : null,
            v.getInt32(4, true) ? v.getFloat32(16, true) : null,
          ),
        };
      }
      const mode = pdf.FPDFDest_GetView(dest, p, p + 4),
        coords = new Float32Array(heap.HEAPU8.buffer, p + 4, 4);
      // FitH/FitBH, FitV/FitBV and FitR supply the top or left separately.
      if (mode === 3 || mode === 7)
        return { page, ...pos.destPoint(null, coords[0]) };
      if (mode === 4 || mode === 8)
        return { page, ...pos.destPoint(coords[0], null) };
      if (mode === 5) {
        const [x, y] = pos.destRect([coords[0], coords[1], coords[2], coords[3]]);
        return { page, x, y };
      }
      return { page, x: 0, y: 0 };
    });
  }
  destination(uri: string) {
    if (!uri.startsWith("#")) return null;
    const params = new URLSearchParams(uri.slice(1)),
      name = params.get("nameddest");
    if (name)
      return this.location(pdf.FPDF_GetNamedDestByName(this.handle, name));
    const page = Number(params.get("page")) - 1;
    if (!Number.isInteger(page) || page < 0 || page >= this.length) return null;
    const [, x = 0, y = 0] = (params.get("zoom") ?? "").split(",").map(Number);
    return Number.isFinite(x) && Number.isFinite(y) ? { page, x, y } : null;
  }
  get outline() {
    if (this.bookmarks) return this.bookmarks;
    const items: OutlineEntry[] = [],
      names = new Map<number, string>(),
      doc = this.handle;
    if (!pdf.FPDFBookmark_GetFirstChild(doc, 0))
      return (this.bookmarks = items);
    buffer(4, (len) => {
      const count = pdf.FPDF_CountNamedDests(doc);
      for (let i = 0; i < count; i++) {
        const dest = pdf.FPDF_GetNamedDest(doc, i, 0, len),
          size = view(len).getInt32(0, true);
        if (dest && size > 0)
          names.set(
            dest,
            buffer(size, (p) => {
              pdf.FPDF_GetNamedDest(doc, i, p, len);
              return heap.UTF16ToString(p, size);
            }),
          );
      }
    });
    const seen = new Set<number>();
    const walk = (parent: number, level: number) => {
      for (
        let item = pdf.FPDFBookmark_GetFirstChild(doc, parent);
        item && !seen.has(item);
        item = pdf.FPDFBookmark_GetNextSibling(doc, item)
      ) {
        seen.add(item);
        const title = wideString((p, n) =>
            pdf.FPDFBookmark_GetTitle(item, p, n),
          ),
          dest =
            pdf.FPDFBookmark_GetDest(doc, item) ||
            pdf.FPDFAction_GetDest(doc, pdf.FPDFBookmark_GetAction(item)),
          location = this.location(dest),
          name = names.get(dest) ?? "",
          uri = name
            ? "#nameddest=" + encodeURIComponent(name)
            : location
              ? `#page=${location.page + 1}&zoom=0,${location.x},${location.y}`
              : "";
        items.push({
          title,
          level,
          uri,
          name,
          page: location?.page ?? -1,
          y: location?.y ?? 0,
        });
        walk(item, level + 1);
      }
    };
    walk(0, 1);
    return (this.bookmarks = items);
  }
  close() {
    try {
      for (const page of this.pages.values()) {
        if (this.formHandle && this.formPages.has(page.handle))
          pdf.FORM_OnBeforeClosePage(page.handle, this.formHandle);
        page.close();
      }
    } finally {
      this.formPages.clear();
      if (this.formHandle) {
        pdf.PDFiumExt_ExitFormFillEnvironment(this.formHandle);
        this.formHandle = 0;
      }
      if (this.formInfo) {
        pdf.PDFiumExt_CloseFormFillInfo(this.formInfo);
        this.formInfo = 0;
      }
      if (this.svgHandle >= 0 && this.svgHandle !== this.glyphHandle)
        closeSvgDocument(this.svgHandle);
      this.svgHandle = -1;
      if (this.glyphHandle >= 0) {
        closeSvgDocument(this.glyphHandle);
        this.glyphHandle = -1;
      }
      pdf.FPDF_CloseDocument(this.handle);
      free(this.data);
    }
  }
}
