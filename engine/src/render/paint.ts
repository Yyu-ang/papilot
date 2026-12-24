import { createHash } from "node:crypto";
import { pdf } from "./pdfium.ts";
import { TEXT } from "./glyphs.ts";
import {
  intersect,
  union,
  type PageAnnotation,
  type PdfDocument,
  type PdfPage,
  type Raster,
} from "./pdf.ts";
import type { PaintArea, PaintEffect, Rect } from "../types.ts";

/** Drawings have physical positions, independently of the word stream. */
export type { PaintArea, PaintEffect } from "../types.ts";
export interface PaintAnchor {
  before: { page: number; rect: Rect; appearance?: string };
  after: { page: number; rect: Rect; appearance?: string };
}
type PaintTarget = { id: number } | { annot: PageAnnotation };
interface Operation {
  page: number;
  rect: Rect;
  frame: Rect;
  key: string;
  order: number;
  target: PaintTarget;
  backdrop: boolean;
}
interface PagePaint {
  bounds: Rect;
  source: PdfPage;
  text: PaintTarget[];
  hasAnnots: boolean;
  operations: Operation[];
}
const hash = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");
const overlaps = (a: Rect, b: Rect) =>
  a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];

function active(pageHandle: number, target: PaintTarget, visible: boolean) {
  if ("id" in target) {
    if (!pdf.FPDFPageObj_SetIsActive(target.id, visible))
      throw new Error("Could not set PDF object visibility");
    return;
  }
  const annot = pdf.FPDFPage_GetAnnot(pageHandle, target.annot.index);
  if (!annot) return;
  try {
    pdf.FPDFAnnot_SetFlags(
      annot,
      visible ? target.annot.flags : target.annot.flags | 2,
    );
  } finally {
    pdf.FPDFPage_CloseAnnot(annot);
  }
}
function without<T>(pageHandle: number, targets: PaintTarget[], render: () => T) {
  let hidden = 0;
  try {
    for (const target of targets) {
      active(pageHandle, target, false);
      hidden++;
    }
    return render();
  } finally {
    while (hidden) active(pageHandle, targets[--hidden], true);
  }
}
function raster(layer: PagePaint, clip: Rect) {
  return without(layer.source.handle, layer.text, () =>
    layer.source.raster(clip, 2, false, true, true, layer.hasAnnots),
  );
}
function collect(document: PdfDocument, page: number): PagePaint {
  const source = document.page(page),
    { bounds, objects, annotations } = source,
    text: PaintTarget[] = [],
    candidates: Operation[] = [];
  for (const [order, object] of objects.entries()) {
    const { id, type, frame } = object;
    if (type === TEXT) {
      text.push({ id });
      continue;
    }
    const rect = intersect(object.rect, bounds);
    if (rect[2] <= rect[0] || rect[3] <= rect[1]) continue;
    candidates.push({
      target: { id },
      page,
      order,
      rect,
      frame,
      key: "",
      backdrop: false,
    });
  }
  for (const [offset, annot] of annotations.entries()) {
    candidates.push({
      target: { annot },
      page,
      order: objects.length + offset,
      rect: annot.rect,
      frame: bounds,
      key: "",
      backdrop: false,
    });
  }
  const operations: Operation[] = [];
  // Leave the enclosing Forms, masks and clipping state intact. Hide the
  // leaves and annotations once and expose one at a time in a translation-independent crop.
  if (candidates.length) {
    const allTargets: PaintTarget[] = [
      ...objects.map((o) => ({ id: o.id })),
      ...annotations.map((annot) => ({ annot })),
    ];
    without(source.handle, allTargets, () => {
      for (const op of candidates) {
        const isAnnot = "annot" in op.target;
        active(source.handle, op.target, true);
        const image = source.raster(op.rect, 2, false, true, true, isAnnot);
        active(source.handle, op.target, false);
        if (isAnnot) {
          let hasInk = false;
          for (let i = 3; i < image.pixels.length; i += 4)
            if (image.pixels[i] > 0) {
              hasInk = true;
              break;
            }
          if (!hasInk) continue;
        }
        op.key = hash(
          JSON.stringify([image.width, image.height, hash(image.pixels)]),
        );
        // A uniform page supplies a viewport background, not coordinates
        // inside a drawing. Test the actual isolated ink, including alpha.
        op.backdrop =
          op.rect.every((v, i) => v === bounds[i]) &&
          image.pixels[3] > 0 &&
          image.pixels.every((v, i) => v === image.pixels[i % 4]);
        operations.push(op);
      }
    });
  }
  const hasAnnots = operations.some((op) => "annot" in op.target);
  return { source, bounds, text, hasAnnots, operations };
}

interface Snapshot {
  area: PaintArea;
  paint: Raster;
  full: Raster;
  without: Raster;
  context: boolean;
  omitted?: PaintTarget[];
}
function snapshot(
  document: PdfDocument,
  page: number,
  layer: PagePaint,
  clip: Rect,
  omitted?: PaintTarget[],
  context = false,
): Snapshot {
  const source = document.page(page),
    paint = raster(layer, clip),
    full = source.raster(clip, 2, false, true, false, layer.hasAnnots);
  return {
    area: {
      page,
      clip,
      label: source.label,
      signature: hash(
        JSON.stringify([
          full.width,
          full.height,
          hash(full.pixels),
          hash(paint.pixels),
        ]),
      ),
    },
    paint,
    full,
    without: omitted
      ? without(source.handle, omitted, () =>
          source.raster(clip, 2, false, true, false, layer.hasAnnots),
        )
      : full,
    context,
    omitted,
  };
}
interface Region {
  page: number;
  rect: Rect;
  context?: boolean;
}
function coalesce(regions: Region[]): Region[] {
  const result: Region[] = [];
  for (let region of regions) {
    let merged = true;
    while (merged) {
      merged = false;
      for (let i = result.length - 1; i >= 0; i--)
        if (
          result[i].page === region.page &&
          overlaps(result[i].rect, region.rect)
        ) {
          region = {
            ...region,
            rect: union(region.rect, result[i].rect),
            context: region.context || result[i].context,
          };
          result.splice(i, 1);
          merged = true;
        }
    }
    result.push(region);
  }
  return result;
}

export function paintChanges(
  old: PdfDocument,
  next: PdfDocument,
  anchors: Iterable<PaintAnchor> = [],
): PaintEffect[] {
  const left: PagePaint[] = [],
    right: PagePaint[] = [];
  for (let n = 0; n < old.length; n++) left.push(collect(old, n));
  for (let n = 0; n < next.length; n++) right.push(collect(next, n));
  const a = left.flatMap((p) => p.operations),
    b = right.flatMap((p) => p.operations),
    paired = new Map<number, number>(),
    used = new Set<number>();
  const position = (item: Operation, delta = [0, 0]) =>
    JSON.stringify([item.page, item.rect.map((v, i) => v - delta[i % 2])]);
  const offsets = new Map<number, number[]>();
  for (let page = 0; page < Math.min(left.length, right.length); page++) {
    const aa = left[page].operations.filter((op) => !op.backdrop),
      bb = right[page].operations.filter((op) => !op.backdrop);
    if (!aa.length || !bb.length) continue;
    const ar = aa.map((op) => op.rect).reduce(union),
      br = bb.map((op) => op.rect).reduce(union),
      delta = [br[0] - ar[0], br[1] - ar[1]],
      keys = new Set(aa.map((op) => op.key + position(op))),
      score = (offset: number[]) =>
        bb.filter((op) => keys.has(op.key + position(op, offset))).length;
    offsets.set(page, score(delta) > score([0, 0]) ? delta : [0, 0]);
  }
  // Match repeated equal objects at their shared-frame positions first.
  // FIFO matching can attach a recoloured first point to a later copy.
  const exact = new Map<string, number[]>(),
    buckets = new Map<string, number[]>();
  b.forEach((item, i) => {
    const key =
      item.key +
      position(item, item.backdrop ? [0, 0] : offsets.get(item.page));
    if (!exact.has(key)) exact.set(key, []);
    exact.get(key)!.push(i);
    if (!buckets.has(item.key)) buckets.set(item.key, []);
    buckets.get(item.key)!.push(i);
  });
  const take = (indices: number[] | undefined) => {
    while (indices?.length) {
      const i = indices.pop()!;
      if (!used.has(i)) return i;
    }
    return undefined;
  };
  a.forEach((item, i) => {
    const j = take(exact.get(item.key + position(item)));
    if (j !== undefined) {
      paired.set(i, j);
      used.add(j);
    }
  });
  a.forEach((item, i) => {
    if (paired.has(i)) return;
    const j = take(buckets.get(item.key));
    if (j !== undefined) {
      paired.set(i, j);
      used.add(j);
    }
  });
  const changedA = new Set(a.map((_, i) => i).filter((i) => !paired.has(i))),
    changedB = new Set(b.map((_, i) => i).filter((i) => !used.has(i))),
    movingA = new Set<number>(),
    movingB = new Set<number>(),
    framesA = new Map<string, Rect>(),
    framesB = new Map<string, Rect>(),
    frameKey = (item: Operation) => JSON.stringify([item.page, item.frame]);
  const movements = new Map<string, [number, number][]>();
  for (const [i, j] of paired) {
    const key = JSON.stringify([a[i].page, a[i].frame, b[j].page, b[j].frame]);
    if (!movements.has(key)) movements.set(key, []);
    movements.get(key)!.push([i, j]);
  }
  for (const pairs of movements.values()) {
    for (const [i, j] of pairs) {
      if (a[i].backdrop && b[j].backdrop && a[i].page !== b[j].page) {
        changedA.add(i);
        changedB.add(j);
        movingA.add(i);
        movingB.add(j);
      }
    }
    const anchored = pairs.filter(([i, j]) => !a[i].backdrop || !b[j].backdrop),
      delta = ([i, j]: [number, number]) => [
        b[j].rect[0] - a[i].rect[0],
        b[j].rect[1] - a[i].rect[1],
      ],
      common =
        new Set(anchored.map((pair) => JSON.stringify(delta(pair)))).size <= 1;
    for (const [i, j] of anchored) {
      if (a[i].page === b[j].page && delta([i, j]).every((v) => v === 0))
        continue;
      changedA.add(i);
      changedB.add(j);
      movingA.add(i);
      movingB.add(j);
      if (!common) {
        // Relative movement stays in the common drawing coordinates,
        // even when the moved primitive never intersects another one.
        const rect = union(a[i].rect, b[j].rect),
          put = (frames: Map<string, Rect>, key: string) =>
            frames.set(key, frames.has(key) ? union(frames.get(key)!, rect) : rect);
        put(framesA, frameKey(a[i]));
        put(framesB, frameKey(b[j]));
      }
    }
  }
  const contextA = new Set(movingA),
    contextB = new Set(movingB);
  type Spatial =
    | { rect: Rect; index: number }
    | { rect: Rect; left: Spatial; right: Spatial };
  const spatial = (items: Operation[]) => {
      const byPage = new Map<number, number[]>(),
        result = new Map<number, Spatial>();
      items.forEach((item, i) => {
        if (item.backdrop) return;
        if (!byPage.has(item.page)) byPage.set(item.page, []);
        byPage.get(item.page)!.push(i);
      });
      const build = (indices: number[]): Spatial => {
        const rect = indices.map((i) => items[i].rect).reduce(union);
        if (indices.length === 1) return { rect, index: indices[0] };
        const axis = rect[2] - rect[0] > rect[3] - rect[1] ? 0 : 1;
        indices.sort((i, j) => items[i].rect[axis] - items[j].rect[axis]);
        const mid = indices.length >> 1;
        return {
          rect,
          left: build(indices.slice(0, mid)),
          right: build(indices.slice(mid)),
        };
      };
      for (const [page, indices] of byPage) result.set(page, build(indices));
      return result;
    },
    indexA = spatial(a),
    indexB = spatial(b),
    touched = (glyph: PaintAnchor["before"], index: Map<number, Spatial>) => {
      const result: number[] = [],
        visit = (node: Spatial | undefined) => {
          if (!node || !overlaps(node.rect, glyph.rect)) return;
          if ("index" in node) result.push(node.index);
          else {
            visit(node.left);
            visit(node.right);
          }
        };
      visit(index.get(glyph.page));
      return result;
    };
  const backdropsA = new Map<number, number[]>(),
    backdropsB = new Map<number, number[]>();
  a.forEach((item, i) => {
    if (!item.backdrop) return;
    if (!backdropsA.has(item.page)) backdropsA.set(item.page, []);
    backdropsA.get(item.page)!.push(i);
  });
  b.forEach((item, i) => {
    if (!item.backdrop) return;
    if (!backdropsB.has(item.page)) backdropsB.set(item.page, []);
    backdropsB.get(item.page)!.push(i);
  });
  const sameRaster = (x: Raster, y: Raster) =>
    x.width === y.width &&
    x.height === y.height &&
    x.channels === y.channels &&
    Buffer.compare(x.pixels, y.pixels) === 0;
  const fullA = new Map<number, Raster>(),
    fullB = new Map<number, Raster>(),
    paintA = new Map<number, Raster>(),
    paintB = new Map<number, Raster>(),
    sameFullPage = new Map<string, boolean>(),
    samePaintPage = new Map<string, boolean>();
  const cached = (
    map: Map<number, Raster>,
    page: number,
    render: () => Raster,
  ) => {
    if (!map.has(page)) {
      if (map.size >= 2) map.delete(map.keys().next().value!);
      map.set(page, render());
    }
    return map.get(page)!;
  };
  const sameSlice = (
    x: Raster,
    y: Raster,
    rect: Rect,
    whole: Map<string, boolean>,
    key: string,
  ) => {
    if (!whole.has(key)) whole.set(key, sameRaster(x, y));
    if (whole.get(key)) return true;
    if (x.width !== y.width || x.height !== y.height || x.channels !== y.channels)
      return false;
    const x0 = Math.max(0, Math.floor(rect[0] * 2)),
      y0 = Math.max(0, Math.floor(rect[1] * 2)),
      x1 = Math.min(x.width, Math.ceil(rect[2] * 2)),
      y1 = Math.min(x.height, Math.ceil(rect[3] * 2));
    for (let row = y0; row < y1; row++) {
      const start = row * x.stride + x0 * x.channels,
        end = row * x.stride + x1 * x.channels;
      if (Buffer.compare(x.pixels.subarray(start, end), y.pixels.subarray(start, end)) !== 0)
        return false;
    }
    return true;
  };
  const sameBox = (rA: Rect, rB: Rect) =>
    rA.every((v, k) => Math.abs(v - rB[k]) < 1e-6);
  // The text comparison supplies physical correspondences. Looking at
  // both paint and glyph anchors makes composition symmetric: either
  // the graphic or its text can move into/out of the other's coverage.
  for (const anchor of anchors) {
    const fgA = touched(anchor.before, indexA),
      fgB = touched(anchor.after, indexB);
    let aa = fgA,
      bb = fgB;
    if (anchor.before.appearance === anchor.after.appearance) {
      const bgA = backdropsA.get(anchor.before.page) ?? [],
        bgB = backdropsB.get(anchor.after.page) ?? [];
      if (bgA.length) aa = [...fgA, ...bgA];
      if (bgB.length) bb = [...fgB, ...bgB];
    }
    if (!aa.length && !bb.length) continue;
    let equalFull: boolean;
    if (sameBox(anchor.before.rect, anchor.after.rect)) {
      equalFull = sameSlice(
        cached(fullA, anchor.before.page, () =>
          old
            .page(anchor.before.page)
            .raster(
              left[anchor.before.page].bounds,
              2,
              false,
              false,
              false,
              left[anchor.before.page].hasAnnots,
            ),
        ),
        cached(fullB, anchor.after.page, () =>
          next
            .page(anchor.after.page)
            .raster(
              right[anchor.after.page].bounds,
              2,
              false,
              false,
              false,
              right[anchor.after.page].hasAnnots,
            ),
        ),
        anchor.before.rect,
        sameFullPage,
        `${anchor.before.page}:${anchor.after.page}`,
      );
    } else {
      // Normalize displaced glyph crop dimensions so floating-point rounding
      // differences on moved identical glyphs do not produce a 1px mismatch.
      const br = anchor.before.rect,
        ar = anchor.after.rect,
        w = Math.max(br[2] - br[0], ar[2] - ar[0]),
        h = Math.max(br[3] - br[1], ar[3] - ar[1]);
      equalFull = sameRaster(
        old
          .page(anchor.before.page)
          .raster(
            [br[0], br[1], br[0] + w, br[1] + h],
            2,
            false,
            true,
            false,
            left[anchor.before.page].hasAnnots,
          ),
        next
          .page(anchor.after.page)
          .raster(
            [ar[0], ar[1], ar[0] + w, ar[1] + h],
            2,
            false,
            true,
            false,
            right[anchor.after.page].hasAnnots,
          ),
      );
    }
    if (equalFull) continue;
    // Changed glyph shapes/colours already belong to the text layer;
    // unchanged glyphs with changed compositing belong to this layer.
    if (
      anchor.before.appearance !== anchor.after.appearance &&
      sameRaster(
        raster(left[anchor.before.page], anchor.before.rect),
        raster(right[anchor.after.page], anchor.after.rect),
      )
    )
      continue;
    const oldRect =
        anchor.before.page === anchor.after.page
          ? union(anchor.before.rect, anchor.after.rect)
          : anchor.before.rect,
      newRect =
        anchor.before.page === anchor.after.page ? oldRect : anchor.after.rect,
      expand = (frames: Map<string, Rect>, key: string, rect: Rect) =>
        frames.set(
          key,
          frames.has(key) ? union(frames.get(key)!, rect) : rect,
        );
    for (const i of aa) {
      expand(framesA, frameKey(a[i]), oldRect);
      changedA.add(i);
      contextA.add(i);
      const j = paired.get(i);
      if (j !== undefined) {
        expand(framesB, frameKey(b[j]), newRect);
        changedB.add(j);
        contextB.add(j);
      }
    }
    for (const j of bb) {
      expand(framesB, frameKey(b[j]), newRect);
      changedB.add(j);
      contextB.add(j);
    }
  }
  fullA.clear();
  fullB.clear();
  // Compare interacting paints in the later paint's local frame. A
  // uniform backdrop covering that entire frame stays the same when the
  // foreground moves; partial occlusion and stacking changes do not.
  const reverse = new Map([...paired].map(([i, j]) => [j, i])),
    tested = new Set<string>();
  const interaction = (i: number, j: number) => {
    if (i === j) return;
    const key = [Math.min(i, j), Math.max(i, j)].join(":");
    if (tested.has(key)) return;
    tested.add(key);
    const x = paired.get(i)!,
      y = paired.get(j)!,
      oldOverlap = a[i].page === a[j].page && overlaps(a[i].rect, a[j].rect),
      newOverlap = b[x].page === b[y].page && overlaps(b[x].rect, b[y].rect);
    if (!oldOverlap && !newOverlap) return;
    const relative = (first: Operation, second: Operation) => {
      if (first.page !== second.page || !overlaps(first.rect, second.rect))
        return null;
      const front = first.order > second.order ? first : second,
        r = intersect(first.rect, second.rect);
      return [
        r[0] - front.rect[0],
        r[1] - front.rect[1],
        r[2] - front.rect[0],
        r[3] - front.rect[1],
      ];
    };
    const inverted = (a[i].order - a[j].order) * (b[x].order - b[y].order) < 0;
    if (
      inverted ||
      JSON.stringify(relative(a[i], a[j])) !==
        JSON.stringify(relative(b[x], b[y]))
    ) {
      changedA.add(i);
      changedA.add(j);
      changedB.add(x);
      changedB.add(y);
      return;
    }
    // Containment and isolated fingerprints are not enough: a translucent
    // foreground can pick up a different part of a backdrop after moving,
    // and a blend-mode change only shows where two objects overlap.
    if (oldOverlap && newOverlap) {
      const oi = a[i].order > a[j].order ? i : j,
        ni = paired.get(oi)!;
      if (!changedA.has(oi) || !changedB.has(ni)) {
        const rA = intersect(a[i].rect, a[j].rect),
          rB = intersect(b[x].rect, b[y].rect);
        if (rA[2] > rA[0] && rA[3] > rA[1] && rB[2] > rB[0] && rB[3] > rB[1]) {
          const equal = sameBox(rA, rB)
            ? sameSlice(
                cached(paintA, a[oi].page, () =>
                  without(left[a[oi].page].source.handle, left[a[oi].page].text, () =>
                    left[a[oi].page].source.raster(
                      left[a[oi].page].bounds,
                      2,
                      false,
                      false,
                      true,
                      left[a[oi].page].hasAnnots,
                    ),
                  ),
                ),
                cached(paintB, b[ni].page, () =>
                  without(right[b[ni].page].source.handle, right[b[ni].page].text, () =>
                    right[b[ni].page].source.raster(
                      right[b[ni].page].bounds,
                      2,
                      false,
                      false,
                      true,
                      right[b[ni].page].hasAnnots,
                    ),
                  ),
                ),
                rA,
                samePaintPage,
                `${a[oi].page}:${b[ni].page}`,
              )
            : sameRaster(
                raster(left[a[oi].page], rA),
                raster(right[b[ni].page], rB),
              );
          if (!equal) {
            changedA.add(oi);
            changedB.add(ni);
          }
        }
      }
    }
  };
  const interactions = (
    items: Operation[],
    indices: number[],
    original: (i: number) => number,
  ) => {
    const ordered = indices.sort(
      (i, j) =>
        items[i].page - items[j].page || items[i].rect[1] - items[j].rect[1],
    );
    let active: number[] = [];
    for (const i of ordered) {
      active = active.filter(
        (j) =>
          items[j].page === items[i].page &&
          items[j].rect[3] >= items[i].rect[1],
      );
      for (const j of active)
        if (overlaps(items[i].rect, items[j].rect))
          interaction(original(i), original(j));
      active.push(i);
    }
  };
  interactions(a, [...paired.keys()], (i) => i);
  interactions(b, [...reverse.keys()], (i) => reverse.get(i)!);
  paintA.clear();
  paintB.clear();
  // An exporter can split one compound path into several paint calls.
  // Compare the composed candidate ink before choosing strip boundaries,
  // so operator granularity cannot manufacture a visible change.
  const batches = (
    items: Operation[],
    selected: Set<number>,
    pages: PagePaint[],
    moving: Set<number>,
  ) => {
    const byPage = new Map<number, { rect: Rect; ids: number[] }>();
    for (const i of selected) {
      const item = items[i],
        entry = byPage.get(item.page);
      if (entry) {
        entry.rect = union(entry.rect, item.rect);
        entry.ids.push(i);
      } else byPage.set(item.page, { rect: item.rect, ids: [i] });
    }
    return [...byPage]
      .filter(([, group]) => !group.ids.some((i) => moving.has(i)))
      .map(([page, { rect, ids }]) => {
        const image = raster(pages[page], rect);
        return {
          ids,
          key: hash(
            JSON.stringify([image.width, image.height, hash(image.pixels)]),
          ),
        };
      });
  };
  const ba = batches(a, changedA, left, contextA),
    bb = batches(b, changedB, right, contextB),
    matchedBatches = new Set<number>();
  for (const batch of ba) {
    const index = bb.findIndex(
      (other, i) => !matchedBatches.has(i) && other.key === batch.key,
    );
    if (index >= 0) {
      matchedBatches.add(index);
      for (const i of batch.ids) changedA.delete(i);
      for (const i of bb[index].ids) changedB.delete(i);
    }
  }
  // Choose physical comparison regions jointly on both sides. This
  // preserves one-to-many equivalence when an exporter splits paths.
  const joint = coalesce(
    (
      [
        [a, changedA, movingA],
        [b, changedB, movingB],
      ] as const
    ).flatMap(([items, selected, moving]) =>
      [...selected]
        .filter((i) => !moving.has(i))
        .map((i) => ({ page: items[i].page, rect: items[i].rect })),
    ),
  );
  const regions = (
    items: Operation[],
    selected: Set<number>,
    doc: PdfDocument,
    pages: PagePaint[],
  ) => {
    const frames = items === a ? framesA : framesB,
      moving = items === a ? movingA : movingB,
      context = items === a ? contextA : contextB;
    const omitted = new Map<number, PaintTarget[]>();
    for (const i of selected) {
      const { page, target } = items[i];
      if (!omitted.has(page)) omitted.set(page, []);
      omitted.get(page)!.push(target);
    }
    const groups = coalesce(
      [...selected].map((i) => {
        const partner = items === a ? paired.get(i) : reverse.get(i),
          key = frameKey(items[i]),
          matchedBackdrop =
            items[i].backdrop &&
            partner !== undefined &&
            (items === a ? b[partner].page : a[partner].page) === items[i].page &&
            !moving.has(i);
        return {
          page: items[i].page,
          rect:
            matchedBackdrop && context.has(i) && frames.has(key)
              ? frames.get(key)!
              : frames.has(key)
                ? union(items[i].rect, frames.get(key)!)
                : moving.has(i)
                  ? items[i].rect
                  : joint.find(
                      (group) =>
                        group.page === items[i].page &&
                        overlaps(group.rect, items[i].rect),
                    )!.rect,
          context: context.has(i),
        };
      }),
    );
    return groups
      .sort(
        (x, y) =>
          x.page - y.page || x.rect[1] - y.rect[1] || x.rect[0] - y.rect[0],
      )
      .map(({ page, rect, context }) => {
        const clip = intersect(
          [rect[0] - 1, rect[1] - 1, rect[2] + 1, rect[3] + 1],
          pages[page].bounds,
        );
        return snapshot(
          doc,
          page,
          pages[page],
          clip,
          omitted.get(page),
          context,
        );
      })
      .filter((item) =>
        item.full.pixels.some((p, i) => p !== item.without.pixels[i]),
      );
  };
  const before = regions(a, changedA, old, left),
    after = regions(b, changedB, next, right),
    result: PaintEffect[] = [];
  const matched = new Set<number>(),
    remaining = before.filter((item) => {
      const i = after.findIndex(
        (other, index) =>
          !matched.has(index) &&
          other.area.signature === item.area.signature &&
          !differentContribution(item, other),
      );
      if (i < 0) return true;
      matched.add(i);
      return false;
    }),
    additions = after.filter((_, i) => !matched.has(i));
  const background = (
    reference: (typeof before)[number] | undefined,
    doc: PdfDocument,
    pages: PagePaint[],
  ) => {
    if (!reference || reference.area.page >= doc.length) return undefined;
    const page = reference.area.page,
      p = doc.page(page),
      clip = intersect(reference.area.clip, p.bounds);
    if (clip[2] <= clip[0] || clip[3] <= clip[1]) return undefined;
    return snapshot(doc, page, pages[page], clip);
  };
  for (let i = 0; i < Math.max(remaining.length, additions.length); i++) {
    let x = remaining[i] ?? background(additions[i], old, left),
      y = additions[i] ?? background(remaining[i], next, right);
    // A translated graphic can reveal/cover different fixed text even
    // when both normalized paint crops are solid white (an eraser).
    // Changed visible contribution supplies a stationary reference.
    if (
      x &&
      y &&
      (x.context || y.context) &&
      x.area.page === y.area.page &&
      (x.area.clip[0] !== y.area.clip[0] ||
        x.area.clip[1] !== y.area.clip[1]) &&
      differentContribution(x, y)
    ) {
      const clip = union(x.area.clip, y.area.clip);
      x = snapshot(
        old,
        x.area.page,
        left[x.area.page],
        clip,
        x.omitted,
        x.context,
      );
      y = snapshot(
        next,
        y.area.page,
        right[y.area.page],
        clip,
        y.omitted,
        y.context,
      );
    }
    if (visibleDifference(x, y))
      result.push({
        kind: "paint",
        before: x ? [x.area] : [],
        after: y ? [y.area] : [],
      });
  }
  return result;
}
function differentContribution(
  a: { full: Raster; without: Raster },
  b: { full: Raster; without: Raster },
) {
  if (a.full.width !== b.full.width || a.full.height !== b.full.height)
    return true;
  return a.full.pixels.some(
    (value, i) =>
      value - a.without.pixels[i] !== b.full.pixels[i] - b.without.pixels[i],
  );
}
function visibleDifference(
  a:
    | { paint: Raster; full: Raster; without: Raster; context: boolean }
    | undefined,
  b:
    | { paint: Raster; full: Raster; without: Raster; context: boolean }
    | undefined,
) {
  if (
    a &&
    b &&
    (a.context || b.context) &&
    differentContribution(a, b) &&
    (a.full.width !== b.full.width ||
      a.full.height !== b.full.height ||
      a.full.pixels.some((v, i) => v !== b.full.pixels[i]))
  )
    return true;
  const width = Math.max(a?.full.width ?? 0, b?.full.width ?? 0),
    height = Math.max(a?.full.height ?? 0, b?.full.height ?? 0);
  const pixel = (
    r: Raster | undefined,
    x: number,
    y: number,
    c: number,
    blank: number,
  ) =>
    r && x < r.width && y < r.height
      ? r.pixels[y * r.stride + x * r.channels + c]
      : blank;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const contributionChanged = [0, 1, 2].some(
        (c) =>
          pixel(a?.full, x, y, c, 255) - pixel(a?.without, x, y, c, 255) !==
          pixel(b?.full, x, y, c, 255) - pixel(b?.without, x, y, c, 255),
      );
      const changed =
        ((a?.context || b?.context) && contributionChanged) ||
        [0, 1, 2, 3].some(
          (c) => pixel(a?.paint, x, y, c, 0) !== pixel(b?.paint, x, y, c, 0),
        );
      if (
        changed &&
        [0, 1, 2].some(
          (c) => pixel(a?.full, x, y, c, 255) !== pixel(b?.full, x, y, c, 255),
        ) &&
        [0, 1, 2].some(
          (c) =>
            pixel(a?.full, x, y, c, 255) !== pixel(a?.without, x, y, c, 255) ||
            pixel(b?.full, x, y, c, 255) !== pixel(b?.without, x, y, c, 255),
        )
      )
        return true;
    }
  return false;
}
