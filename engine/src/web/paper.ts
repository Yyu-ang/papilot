import type { ChangeBlock, PageColumnLayout, Rect, Span, Strip } from "../types.ts";
import { partition } from "../core/rectangles.ts";
import { lineRect } from "../text-lines.ts";

// A change block in the numbering of the changes view, for the full paper.
export interface PlacedChange {
  block: ChangeBlock;
  index: number;
}

// The full paper can show the changes when at least one strip knows where
// it starts on its page; a change whose strips do not follows the change
// before it.
export const placeable = (changes: PlacedChange[]) =>
  changes.some((c) => c.block.after.some((s) => s.top !== undefined));

export interface Cut {
  top: number;
  bottom: number;
  // Changes shown at this cut: the one whose new lines start here, and
  // changes without new lines of their own that follow it.
  shown: PlacedChange[];
  context: Rect[];
  /** True when change regions were carved out of this cut's band. */
  replaced?: boolean;
  /** Change regions carved out of this cut, tagged with their owning stop index. */
  regions?: { rect: Rect; stop: number }[];
}

// Compute the exact geometric complement of `regions` inside `bounds` on `page`.
export function carveContext(page: number, bounds: Rect, regions: readonly Rect[]): Rect[] {
  if (bounds[3] <= bounds[1] || bounds[2] <= bounds[0]) return [];
  if (!regions.length) return [bounds];
  return partition(
    [
      { page, rect: bounds, value: false },
      ...regions.map((rect) => ({ page, rect, value: true })),
    ],
    (values) => (values.includes(true) ? undefined : false),
  ).map((tile) => tile.rect);
}

export interface ColumnTrack {
  /** PDF x-range owned by this column: [0, split] or [split, width]. */
  left: number;
  right: number;
  cuts: Cut[];
}

export type PageBand =
  | { kind: "full"; top: number; bottom: number; cuts: Cut[] }
  | {
      kind: "columns";
      top: number;
      bottom: number;
      split: number;
      columns: [ColumnTrack, ColumnTrack];
    };

// True when text line boxes show genuine two-column prose (mirroring pdf.ts
// `twoColumns`), preventing single-column revised pages from being split when
// backend pageColumns metadata is absent.
export function inferTwoColumns(
  boxes: readonly { rect: Rect; words: number }[],
  width: number,
  split = width / 2,
): boolean {
  const prose = boxes.filter(
    (b) => b.words >= 5 && b.rect[2] - b.rect[0] > width * 0.25,
  );
  const left = prose.filter((b) => b.rect[2] < split),
    right = prose.filter((b) => b.rect[0] > split);
  return (
    left.filter((a) =>
      right.some(
        (b) =>
          Math.min(a.rect[3], b.rect[3]) - Math.max(a.rect[1], b.rect[1]) > 3,
      ),
    ).length >= 3 && 2 * (left.length + right.length) > prose.length
  );
}

// Infer spanning [top, bottom] bands (titles, abstracts, wide figures/tables,
// centered footers) from text line boxes when backend pageColumns metadata is
// absent (e.g. older stored rounds or synthetic test fixtures).
export function inferSpanning(
  boxes: readonly { rect: Rect; words: number }[],
  width: number,
  split = width / 2,
): Span[] {
  const gutter = (r: Rect) => r[0] < split + 4 && r[2] > split - 4;
  const inked: Span[] = boxes
    .filter((b) => gutter(b.rect))
    .map((b): Span => [b.rect[1], b.rect[3]])
    .sort((a, b) => a[0] - b[0]);
  if (!inked.length) return [];
  const prose = boxes.filter(
    (b) =>
      (b.rect[2] <= split || b.rect[0] >= split) &&
      b.words >= 5 &&
      b.rect[2] - b.rect[0] > width * 0.25,
  );
  const bands: Span[] = [];
  for (const [y0, y1] of inked) {
    const last = bands.at(-1);
    if (
      last &&
      (y0 <= last[1] ||
        !prose.some((l) => l.rect[1] >= last[1] - 1 && l.rect[3] <= y0 + 1))
    ) {
      last[1] = Math.max(last[1], y1);
    } else {
      bands.push([y0, y1]);
    }
  }
  return bands;
}

// A page reference from the round's PDF (strip or pageColumns entry).
export interface PageRef {
  page: number;
  label: string;
}

// Minimum visible width (in PDF points) required for a column track to host
// a readable change card; narrower crops are treated as clipped gutter slivers.
export const minColumnHostWidth = (colSpan: number) => Math.min(colSpan * 0.25, 72);

// Strips that the inline change card actually displays (identical and reflow
// blocks omit their Before side in review.tsx).
export function renderedStrips(block: ChangeBlock): Strip[] {
  return [
    ...(!block.identical && !block.reflow ? block.before : []),
    ...block.after,
  ];
}

// True when a strip's actual content box (text glyphs when available, else the
// strip box) retains enough visible width inside [visLeft, visRight] to be read
// and acted on instead of exposing only trailing margin/gutter whitespace.
export function stripReadableInCrop(
  strip: Strip,
  visLeft: number,
  visRight: number,
): boolean {
  const stripLeft = strip.left ?? 0;
  const [sx0, , sx1] = scope(strip);
  const contentLeft = stripLeft + sx0,
    contentRight = stripLeft + sx1,
    contentWidth = Math.max(0, contentRight - contentLeft),
    overlap = Math.min(contentRight, visRight) - Math.max(contentLeft, visLeft),
    minOverlap = Math.min(Math.max(0.5, contentWidth * 0.25), 24);
  return overlap >= minOverlap;
}

// True when a change card displays at least one strip with readable content
// inside [visLeft, visRight], or has no displayed strips (source-only change).
export function blockReadableInCrop(
  block: ChangeBlock,
  visLeft: number,
  visRight: number,
): boolean {
  const strips = renderedStrips(block);
  if (!strips.length) return true;
  return strips.some((s) => stripReadableInCrop(s, visLeft, visRight));
}

// Shared round-page reference list for locator() so inline full-paper and
// side-by-side compare views resolve duplicate page labels identically,
// including pages whose only strips belong to identical/moved blocks.
export function pageReferences(
  changes: readonly PlacedChange[],
  side: "before" | "after",
  pageColumns?: readonly PageColumnLayout[],
): PageRef[] {
  return [
    ...(side === "after" ? (pageColumns ?? []) : []),
    ...changes.flatMap(({ block }) =>
      block[side].filter((s) => s.top !== undefined),
    ),
  ];
}

// The page of this PDF that shows a strip or column-layout entry of the
// round's PDF. Full builds map directly by physical index when every reference's
// physical page carries its exact label (preventing duplicate page labels like
// ["1", "2", "1"] from colliding); partial-chapter builds align distinct source
// pages monotonically forward without backward wraparound or collisions.
export function locator(
  count: number,
  labels: string[] | null,
  references?: readonly PageRef[],
) {
  if (!labels) {
    return (ref: PageRef) => (ref.page - 1 >= 0 && ref.page - 1 < count ? ref.page - 1 : -1);
  }
  const exactPhysical =
    references && references.length > 0
      ? references.every((ref) => {
          const idx = ref.page - 1;
          return idx >= 0 && idx < count && labels[idx] === ref.label;
        })
      : false;
  if (exactPhysical) {
    return (ref: PageRef) => {
      const idx = ref.page - 1;
      return idx >= 0 && idx < count && labels[idx] === ref.label ? idx : -1;
    };
  }
  const bySourcePage = new Map<number, number>();
  const claimed = new Set<number>();
  let cursor = 0;
  if (references?.length) {
    const distinct = new Map<number, string>();
    for (const ref of references) {
      if (!distinct.has(ref.page)) distinct.set(ref.page, ref.label);
    }
    for (const [srcPage, label] of [...distinct.entries()].sort((a, b) => a[0] - b[0])) {
      const found = labels.indexOf(label, cursor);
      if (found >= 0) {
        bySourcePage.set(srcPage, found);
        claimed.add(found);
        cursor = found + 1;
      }
    }
  }
  return (ref: PageRef) => {
    const known = bySourcePage.get(ref.page);
    if (known !== undefined) return known;
    if (references?.length) return -1;
    // Ad-hoc calls without a reference list: accept an unclaimed exact physical
    // match, otherwise search monotonically within neighbor bounds.
    const idx = ref.page - 1;
    if (idx >= 0 && idx < count && labels[idx] === ref.label && !claimed.has(idx)) {
      bySourcePage.set(ref.page, idx);
      claimed.add(idx);
      return idx;
    }
    let minIdx = 0, maxIdx = count;
    for (const [srcPage, mapped] of bySourcePage) {
      if (srcPage < ref.page) minIdx = Math.max(minIdx, mapped + 1);
      else if (srcPage > ref.page) maxIdx = Math.min(maxIdx, mapped);
    }
    for (let i = minIdx; i < maxIdx; i++) {
      if (labels[i] === ref.label && !claimed.has(i)) {
        bySourcePage.set(ref.page, i);
        claimed.add(i);
        return i;
      }
    }
    return -1;
  };
}

function stripColumn(left: number, right: number, split: number): -1 | 0 | 1 {
  if (right <= split + 2) return 0;
  if (left >= split - 2) return 1;
  return -1;
}

function mergeSpans(spans: Span[]): Span[] {
  const sorted = spans
    .filter(([a, b]) => b > a)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: Span[] = [];
  for (const [a, b] of sorted) {
    const prev = out.at(-1);
    if (prev && a <= prev[1]) prev[1] = Math.max(prev[1], b);
    else out.push([a, b]);
  }
  return out;
}

// Match a rendered strip against a physical 0-based PDF page index using the
// planner's resolved page locator when available (preventing cross-page or
// duplicate-label partial-build continuations from matching the wrong page).
export function stripMatchesPhysicalPage(
  strip: { page?: number; label?: string },
  pageIndex: number,
  pageLabel?: string,
  resolvePage?: (ref: PageRef) => number,
): boolean {
  const label = strip.label ?? "";
  if (resolvePage && strip.page !== undefined && Number.isFinite(strip.page)) {
    return resolvePage({ page: strip.page, label }) === pageIndex;
  }
  if (pageLabel && label && label !== pageLabel) return false;
  if (strip.page !== undefined && Number.isFinite(strip.page)) {
    return strip.page - 1 === pageIndex;
  }
  return Boolean(pageLabel && label === pageLabel);
}

// Resolve per-page column layouts from the rendered build onto the full PDF's
// 0-based page indices using the same physical/label alignment as strip placement.
export function resolvePageColumns(
  count: number,
  labels: string[] | null,
  entries?: readonly PageColumnLayout[],
  find?: (ref: PageRef) => number,
): Map<number, PageColumnLayout> {
  const map = new Map<number, PageColumnLayout>();
  if (!entries?.length) return map;
  const resolve = find ?? locator(count, labels, entries);
  for (const entry of entries) {
    const idx = resolve(entry);
    if (idx >= 0 && idx < count) map.set(idx, entry);
  }
  return map;
}

export function paperPlan({
  count,
  labels,
  changes,
  width,
  height,
  pageColumns,
  inferredColumns,
  visibleX,
}: {
  count: number;
  labels: string[] | null;
  changes: PlacedChange[];
  width: number;
  height: number;
  pageColumns?: readonly PageColumnLayout[];
  /** Fallback column layouts already indexed by 0-based full-PDF page index. */
  inferredColumns?: ReadonlyMap<number, PageColumnLayout>;
  /** Visible horizontal PDF range [visLeft, visRight] when cropping hides a column. */
  visibleX?: readonly [number, number];
}) {
  type Footprint = {
    page: number;
    top: number;
    bottom: number;
    shown: PlacedChange[];
    regions: { rect: Rect; stop: number }[];
    column: -1 | 0 | 1;
  };
  const pages: Footprint[][] = Array.from({ length: count }, () => []),
    before: PlacedChange[] = [],
    refs = pageReferences(changes, "after", pageColumns),
    find = locator(count, labels, refs),
    resolvedColumns = resolvePageColumns(count, labels, pageColumns, find);
  if (inferredColumns) {
    for (const [pageIdx, entry] of inferredColumns) {
      if (!resolvedColumns.has(pageIdx)) resolvedColumns.set(pageIdx, entry);
    }
  }
  const splitOf = (page: number) => resolvedColumns.get(page)?.split ?? width / 2;
  const afterColumnPages = new Set<number>();
  for (const change of changes) {
    for (const strip of change.block.after) {
      if (strip.top === undefined) continue;
      const page = find(strip);
      if (page < 0) continue;
      const left = strip.left ?? 0,
        right = left + strip.width;
      if (stripColumn(left, right, splitOf(page)) >= 0) {
        afterColumnPages.add(page);
      }
    }
  }
  // Only split a page on a baseline-only deletion when the revised page is
  // confirmed to be two-column (by metadata, inference, or column After edits).
  const hasTwoColumns = (page: number) =>
    resolvedColumns.has(page) || afterColumnPages.has(page);
  const maxColWidth = (page: number) => {
    const split = splitOf(page);
    return Math.max(split, width - split) + 4;
  };
  const fitsColumn = (change: PlacedChange, page: number) => {
    const limit = maxColWidth(page);
    return renderedStrips(change.block).every((s) => s.width <= limit);
  };
  const isColumnHostable = (column: -1 | 0 | 1, page: number) => {
    if (!visibleX || column < 0) return true;
    const split = splitOf(page),
      colLeft = column === 0 ? 0 : split,
      colRight = column === 0 ? split : width;
    return Math.min(colRight, visibleX[1]) - Math.max(colLeft, visibleX[0]) >= minColumnHostWidth(colRight - colLeft);
  };
  const isColumnVisible = (column: -1 | 0 | 1, page: number) => {
    if (!visibleX || column < 0) return true;
    const split = splitOf(page),
      colLeft = column === 0 ? 0 : split,
      colRight = column === 0 ? split : width;
    return Math.min(colRight, visibleX[1]) - Math.max(colLeft, visibleX[0]) > 0.5;
  };
  const isSpotHostable = (
    spot: { page: number; strip: Strip; left: number; right: number; column: -1 | 0 | 1 },
    effectiveCol: -1 | 0 | 1 = spot.column,
  ) => {
    if (!visibleX || effectiveCol < 0) return true;
    return (
      isColumnHostable(effectiveCol, spot.page) &&
      stripReadableInCrop(spot.strip, visibleX[0], visibleX[1])
    );
  };
  const isSpotVisible = (
    spot: { page: number; strip: Strip; left: number; right: number; column: -1 | 0 | 1 },
    effectiveCol: -1 | 0 | 1 = spot.column,
  ) => {
    if (!visibleX || effectiveCol < 0) return true;
    return (
      isColumnVisible(effectiveCol, spot.page) &&
      stripReadableInCrop(spot.strip, visibleX[0], visibleX[1])
    );
  };
  let last: Footprint | null = null;
  for (const change of changes) {
    const spots = change.block.after.map((strip) => ({
      strip,
      page: strip.top === undefined ? -1 : find(strip),
    }));
    if (!spots.length || spots.some((s) => s.page < 0)) {
      // No new lines here (a deletion), or none this PDF has. Keep readable
      // deletions and stripless changes independent of a hidden or opposite
      // preceding column so cropping away `last` never hides them.
      const beforeStrips = !change.block.identical && !change.block.reflow ? change.block.before : [];
      const mappedBefore = beforeStrips.map((strip) => ({
        strip,
        page: strip.top === undefined ? -1 : find(strip),
      }));
      const firstResolvedBefore = mappedBefore.find((item) => item.page >= 0);
      const beforeCandidates = firstResolvedBefore
        ? mappedBefore.map(({ strip, page }) => ({
            strip,
            page: page >= 0 ? page : firstResolvedBefore.page,
          }))
        : [];
      const chosenBefore =
        (visibleX && beforeCandidates.length > 1
          ? beforeCandidates.find(({ strip, page }) => {
              const split = splitOf(page),
                left = strip.left ?? 0,
                right = left + strip.width,
                col =
                  hasTwoColumns(page) && fitsColumn(change, page)
                    ? stripColumn(left, right, split)
                    : -1;
              return isColumnHostable(col, page) && stripReadableInCrop(strip, visibleX[0], visibleX[1]);
            }) ??
            beforeCandidates.find(({ strip, page }) => {
              const split = splitOf(page),
                left = strip.left ?? 0,
                right = left + strip.width,
                col =
                  hasTwoColumns(page) && fitsColumn(change, page)
                    ? stripColumn(left, right, split)
                    : -1;
              return isColumnVisible(col, page) && stripReadableInCrop(strip, visibleX[0], visibleX[1]);
            })
          : undefined) ?? firstResolvedBefore;
      if (chosenBefore) {
        const { strip: firstBefore, page: beforePage } = chosenBefore;
        const split = splitOf(beforePage),
          left = firstBefore.left ?? 0,
          right = left + firstBefore.width,
          beforeCol =
            hasTwoColumns(beforePage) && fitsColumn(change, beforePage)
              ? stripColumn(left, right, split)
              : -1;
        const lastHidden = Boolean(
          visibleX && last && last.column >= 0 && !isColumnHostable(last.column, last.page),
        );
        if (!last || last.page !== beforePage || beforeCol !== last.column || lastHidden) {
          // Anchor at a safe page edge rather than an arbitrary baseline Y so
          // a deletion never slices horizontally through revised PDF glyphs.
          const y = (firstBefore.top ?? 0) < height / 2 ? 0 : height;
          const anchor: Footprint = {
            page: beforePage,
            top: y,
            bottom: y,
            shown: [change],
            regions: [],
            column: beforeCol,
          };
          pages[beforePage].push(anchor);
          last = anchor;
          continue;
        }
      }
      if (last) {
        const otherCol: 0 | 1 = last.column === 0 ? 1 : 0;
        const lastHidden = Boolean(
          visibleX &&
            last.column >= 0 &&
            (!isColumnVisible(last.column, last.page) ||
              (!isColumnHostable(last.column, last.page) &&
                (isColumnHostable(otherCol, last.page) || !beforeStrips.length))) &&
            blockReadableInCrop(change.block, visibleX[0], visibleX[1]),
        );
        if (lastHidden) {
          const targetCol: -1 | 0 | 1 =
            fitsColumn(change, last.page) &&
            (isColumnHostable(otherCol, last.page) ||
              (beforeStrips.length > 0 && isColumnVisible(otherCol, last.page)))
              ? otherCol
              : -1;
          const y = last.bottom < height / 2 ? 0 : height;
          pages[last.page].push({
            page: last.page,
            top: y,
            bottom: y,
            shown: [change],
            regions: [],
            column: targetCol,
          });
          continue;
        }
        last.shown.push(change);
        // A wide deletion attached to a column change cannot be squeezed into
        // half the page; promote the host footprint to full width.
        if (last.column >= 0 && !fitsColumn(change, last.page)) {
          last.column = -1;
        }
      } else {
        before.push(change);
      }
      continue;
    }
    const planned = spots.map(({ strip, page }) => {
      const top = Math.max(0, strip.top!),
        bottom = Math.min(height, strip.top! + strip.height),
        left = strip.left ?? 0,
        right = left + strip.width,
        split = splitOf(page),
        column = stripColumn(left, right, split);
      return { page, strip, top, bottom, left, right, column };
    });
    // When horizontal cropping hides the first spot's column of a multi-spot
    // change, rehome the single actionable card onto its first visible spot so
    // the visible continuation neither vanishes nor leaves a blank hole.
    let hostIndex = 0;
    const effectiveCol = (spot: (typeof planned)[number]): -1 | 0 | 1 =>
      spot.column >= 0 && !fitsColumn(change, spot.page) ? -1 : spot.column;
    if (visibleX && !isSpotHostable(planned[0], effectiveCol(planned[0]))) {
      const hostableSpot = planned.findIndex((p) => isSpotHostable(p, effectiveCol(p)));
      if (hostableSpot >= 0) {
        hostIndex = hostableSpot;
      } else {
        // Every After spot is outside a sufficiently wide host column. Prefer a
        // hostable Before column first; if none exists under a narrow crop, fall
        // back to a readable After continuation or Before strip in a visible
        // column (>0.5pt) so rejected/partial cards never disappear while pending
        // suppression in narrow columns remains enforced in FullPaper.
        const beforeStrips = !change.block.identical && !change.block.reflow ? change.block.before : [];
        const beforeCandidates = beforeStrips.map((strip) => {
          const resolved = strip.top === undefined ? -1 : find(strip);
          const page = resolved >= 0 ? resolved : planned[0].page;
          const split = splitOf(page),
            left = strip.left ?? 0,
            right = left + strip.width,
            col = hasTwoColumns(page) && fitsColumn(change, page) ? stripColumn(left, right, split) : -1;
          return { strip, page, col };
        });
        const hostableBefore = beforeCandidates.find(
          ({ strip, page, col }) =>
            isColumnHostable(col, page) && stripReadableInCrop(strip, visibleX[0], visibleX[1]),
        );
        const visibleSpot = hostableBefore
          ? -1
          : planned.findIndex((p) => isSpotVisible(p, effectiveCol(p)));
        const chosenBeforeFallback =
          hostableBefore ??
          (visibleSpot >= 0
            ? undefined
            : beforeCandidates.find(
                ({ strip, page, col }) =>
                  isColumnVisible(col, page) && stripReadableInCrop(strip, visibleX[0], visibleX[1]),
              ));
        if (visibleSpot >= 0) {
          hostIndex = visibleSpot;
        } else if (chosenBeforeFallback) {
          hostIndex = -1;
          const { strip: firstBefore, page: beforePage, col: beforeCol } = chosenBeforeFallback;
          const y = firstBefore.top !== undefined && firstBefore.top < height / 2 ? 0 : height;
          const anchor: Footprint = {
            page: beforePage,
            top: y,
            bottom: y,
            shown: [change],
            regions: [],
            column: beforeCol,
          };
          pages[beforePage].push(anchor);
          last = anchor;
        }
      }
    }
    for (const [k, spot] of planned.entries()) {
      let column = spot.column;
      if (k === hostIndex && column >= 0 && !fitsColumn(change, spot.page)) {
        column = -1;
      }
      const cut: Footprint = {
        page: spot.page,
        top: spot.top,
        bottom: spot.bottom,
        shown: k === hostIndex ? [change] : [],
        regions: [{ rect: [spot.left, spot.top, spot.right, spot.bottom], stop: change.index }],
        column,
      };
      pages[spot.page].push(cut);
      if (k === hostIndex) last = cut;
    }
  }
  const buildCuts = (
    page: number,
    bandTop: number,
    bandBottom: number,
    xLeft: number,
    xRight: number,
    list: Footprint[],
  ): Cut[] => {
    const merged: Footprint[] = [];
    for (const raw of list.sort((a, b) => a.top - b.top)) {
      const top = Math.max(bandTop, raw.top),
        bottom = Math.min(bandBottom, raw.bottom);
      if (bottom < top) continue;
      const previous = merged.at(-1);
      if (previous && top <= previous.bottom) {
        previous.bottom = Math.max(previous.bottom, bottom);
        previous.shown.push(...raw.shown);
        previous.regions.push(...raw.regions);
      } else {
        merged.push({
          page,
          top,
          bottom,
          shown: [...raw.shown],
          regions: [...raw.regions],
          column: raw.column,
        });
      }
    }
    const result: Cut[] = [];
    const emit = (
      top: number,
      bottom: number,
      shown: PlacedChange[] = [],
      regions: { rect: Rect; stop: number }[] = [],
    ) => {
      if (bottom <= top && !shown.length) return;
      // Always keep the exact geometric complement of change regions so no
      // unchanged margin graphic, ruler, or opposite-column ink is ever erased.
      const context = carveContext(
        page,
        [xLeft, top, xRight, bottom],
        regions.map((r) => r.rect),
      );
      result.push({
        top,
        bottom,
        shown: shown.sort((a, b) => a.index - b.index),
        context,
        ...(regions.length ? { replaced: true, regions } : {}),
      });
    };
    let cursor = bandTop;
    for (const cut of merged) {
      emit(cursor, cut.top);
      emit(cut.top, cut.bottom, cut.shown, cut.regions);
      cursor = cut.bottom;
    }
    emit(cursor, bandBottom);
    return result;
  };
  return {
    before,
    resolvePage: find,
    pages: pages.map((footprints, page): PageBand[] => {
      const hasColumn = footprints.some((f) => f.column >= 0);
      if (!hasColumn) {
        return [
          {
            kind: "full",
            top: 0,
            bottom: height,
            cuts: buildCuts(page, 0, height, 0, width, footprints),
          },
        ];
      }
      const layout = resolvedColumns.get(page),
        split = layout?.split ?? width / 2;
      let colFootprints = footprints.filter((f) => f.column >= 0);
      const fullFootprints = footprints.filter((f) => f.column < 0);
      // Only metadata spanning padding may be trimmed by <= 3pt against column
      // footprints; actual full-width footprints are never trimmed.
      const trimmedMeta: Span[] = [];
      for (let [a, b] of mergeSpans(
        (layout?.spanning ?? []).map(
          ([y0, y1]): Span => [Math.max(0, y0), Math.min(height, y1)],
        ),
      )) {
        for (const fp of colFootprints) {
          const overlap = Math.min(b, fp.bottom) - Math.max(a, fp.top);
          if (overlap > 0 && overlap <= 3) {
            if (fp.top >= a && fp.bottom > b) b = Math.min(b, fp.top);
            else if (fp.bottom <= b && fp.top < a) a = Math.max(a, fp.bottom);
          }
        }
        if (b > a) trimmedMeta.push([a, b]);
      }
      const matchesZone = (
        f: Footprint,
        zoneTop: number,
        zoneBottom: number,
        isLastZone: boolean,
      ) =>
        f.bottom > f.top
          ? f.bottom > zoneTop && f.top < zoneBottom
          : f.top >= zoneTop && (isLastZone ? f.top <= zoneBottom : f.top < zoneBottom);
      const overlapsSpan = (fp: Footprint, a: number, b: number) =>
        fp.bottom > fp.top
          ? Math.min(b, fp.bottom) - Math.max(a, fp.top) > 0
          : fp.top >= a && (b >= height ? fp.top <= b : fp.top < b);
      // Iterate to a fixed point so promoting any overlapping column footprint
      // that expands a full-width barrier also promotes newly overlapped column
      // footprints, without ever trimming or discarding an actual footprint.
      let fullSpans = mergeSpans([
        ...trimmedMeta,
        ...fullFootprints.map((f): Span => [f.top, f.bottom]),
      ]);
      let changed = true;
      while (changed) {
        changed = false;
        const nextSpans: Span[] = [];
        for (let [a, b] of fullSpans) {
          const nextCol: Footprint[] = [];
          for (const fp of colFootprints) {
            if (overlapsSpan(fp, a, b)) {
              fullFootprints.push({ ...fp, column: -1 });
              a = Math.min(a, fp.top);
              b = Math.max(b, fp.bottom);
              changed = true;
            } else {
              nextCol.push(fp);
            }
          }
          colFootprints = nextCol;
          if (b > a) nextSpans.push([a, b]);
        }
        // Promote any column footprint that strictly straddles or shares the y
        // of a zero-height full-width anchor (e.g. a wide deletion) so the
        // anchor splits cleanly between column tracks without collapsing the page.
        const pointYs = [
          ...new Set(
            fullFootprints.filter((f) => f.top === f.bottom).map((f) => f.top),
          ),
        ];
        if (pointYs.length) {
          const nextCol: Footprint[] = [];
          for (const fp of colFootprints) {
            const hitsPoint = pointYs.some((y) =>
              fp.bottom > fp.top ? fp.top < y && fp.bottom > y : fp.top === y,
            );
            if (hitsPoint) {
              fullFootprints.push({ ...fp, column: -1 });
              if (fp.bottom > fp.top) nextSpans.push([fp.top, fp.bottom]);
              changed = true;
            } else {
              nextCol.push(fp);
            }
          }
          colFootprints = nextCol;
        }
        fullSpans = mergeSpans(nextSpans);
      }
      if (!colFootprints.length) {
        return [
          {
            kind: "full",
            top: 0,
            bottom: height,
            cuts: buildCuts(page, 0, height, 0, width, fullFootprints),
          },
        ];
      }
      // Absorb empty top/bottom margins outside column footprints into adjacent
      // spanning barriers so headers/footers don't create empty column bands.
      if (
        fullSpans.length &&
        fullSpans[0][0] > 0 &&
        !colFootprints.some((f) => f.top < fullSpans[0][0])
      ) {
        fullSpans[0][0] = 0;
      }
      const tail = fullSpans.at(-1);
      if (
        tail &&
        tail[1] < height &&
        !colFootprints.some((f) => f.bottom > tail[1] || (f.top === f.bottom && f.top >= tail[1]))
      ) {
        tail[1] = height;
      }
      // Partition [0, height] into alternating full-width and two-column zones,
      // splitting around zero-height full-width anchors (such as wide deletions)
      // so surrounding column tracks remain intact.
      const zones: { kind: "full" | "columns"; top: number; bottom: number }[] =
        [];
      const pushZone = (
        kind: "full" | "columns",
        top: number,
        bottom: number,
        allowZeroFull = false,
      ) => {
        if (bottom < top || (bottom === top && !(allowZeroFull && kind === "full"))) return;
        const prev = zones.at(-1);
        if (prev && prev.kind === "full" && kind === "full") {
          prev.bottom = Math.max(prev.bottom, bottom);
        } else {
          zones.push({ kind, top, bottom });
        }
      };
      const zeroFullYs = [
        ...new Set(
          fullFootprints.filter((f) => f.top === f.bottom).map((f) => f.top),
        ),
      ].sort((a, b) => a - b);
      const pushGap = (start: number, end: number, isTail: boolean) => {
        const splits = zeroFullYs.filter(
          (y) => y >= start && (isTail ? y <= end : y < end),
        );
        let g = start;
        for (const y of splits) {
          if (y > g) {
            const hasCol = colFootprints.some((f) => matchesZone(f, g, y, false));
            pushZone(hasCol ? "columns" : "full", g, y);
          }
          pushZone("full", y, y, true);
          g = y;
        }
        if (g < end) {
          const hasCol = colFootprints.some((f) => matchesZone(f, g, end, isTail));
          pushZone(hasCol ? "columns" : "full", g, end);
        }
      };
      let cursor = 0;
      for (const [a, b] of fullSpans) {
        if (a > cursor) pushGap(cursor, a, false);
        pushZone("full", a, b);
        cursor = b;
      }
      if (cursor < height) pushGap(cursor, height, true);
      const claimedFull = new Set<Footprint>();
      return zones.map((zone, zoneIndex): PageBand => {
        const isLastZone = zoneIndex === zones.length - 1;
        if (zone.kind === "full") {
          const inside = fullFootprints.filter((f) => {
            if (claimedFull.has(f)) return false;
            // Zero-height anchors (such as wide deletions) may be merged onto
            // either endpoint of an adjacent full band, so match inclusively
            // while `claimedFull` guarantees strictly-once placement.
            const hit =
              f.top === f.bottom
                ? f.top >= zone.top && f.top <= zone.bottom
                : matchesZone(f, zone.top, zone.bottom, isLastZone);
            if (hit) claimedFull.add(f);
            return hit;
          });
          return {
            kind: "full",
            top: zone.top,
            bottom: zone.bottom,
            cuts: buildCuts(
              page,
              zone.top,
              zone.bottom,
              0,
              width,
              inside,
            ),
          };
        }
        const leftItems = colFootprints.filter(
          (f) => f.column === 0 && matchesZone(f, zone.top, zone.bottom, isLastZone),
        );
        const rightItems = colFootprints.filter(
          (f) => f.column === 1 && matchesZone(f, zone.top, zone.bottom, isLastZone),
        );
        return {
          kind: "columns",
          top: zone.top,
          bottom: zone.bottom,
          split,
          columns: [
            {
              left: 0,
              right: split,
              cuts: buildCuts(
                page,
                zone.top,
                zone.bottom,
                0,
                split,
                leftItems,
              ),
            },
            {
              left: split,
              right: width,
              cuts: buildCuts(
                page,
                zone.top,
                zone.bottom,
                split,
                width,
                rightItems,
              ),
            },
          ],
        };
      });
    }),
  };
}

// Both versions side by side (ComparePages).

// The lines a crop shows, within it: its words' box, a little wider, or the
// whole crop when it has no words, such as a figure.
export function scope(strip: Strip): [number, number, number, number] {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const line of strip.text ?? []) {
    const rect = lineRect(line);
    if (!rect) continue;
    x0 = Math.min(x0, rect[0]); y0 = Math.min(y0, rect[1]); x1 = Math.max(x1, rect[2]); y1 = Math.max(y1, rect[3]);
  }
  if (!(x1 > x0 && y1 > y0)) return [0, 0, strip.width, strip.height];
  return [Math.max(0, x0 - 3), Math.max(0, y0 - 2), Math.min(strip.width, x1 + 3), Math.min(strip.height, y1 + 2)];
}

// Old and new pages, paired by what they say, as Draftable's comparison
// export does. Each page is its words; two pages score the share of words
// they have in common, and a global alignment (Needleman–Wunsch) pairs them
// in order, so that text that only moved down a little keeps its pages
// paired, and a page one version alone has (null on the other side) is left
// beside a blank page, where the versions part.
export type PagePair = [number | null, number | null];
const GAP = 0.4;
function bag(words: string[]) {
  const counts = new Map<string, number>();
  for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1);
  return { counts, size: words.length };
}
export function alignPages(before: string[][], after: string[][]): PagePair[] {
  const old = before.map(bag), next = after.map(bag), n = old.length, m = next.length;
  // Pages a long way off the diagonal never pair: the search keeps to a band
  // around it, wide enough for the difference in length and a margin, so a
  // long thesis aligns in time linear in its length.
  const band = Math.abs(n - m) + 24, near = (i: number, j: number) => Math.abs(i * Math.max(1, m) - j * Math.max(1, n)) <= band * Math.max(n, m, 1);
  const likes = new Map<number, number>();
  const like = (i: number, j: number) => {
    const key = i * (m + 1) + j, known = likes.get(key);
    if (known !== undefined) return known;
    const a = old[i], b = next[j];
    let shared = 0;
    if (a.size && b.size) for (const [word, count] of a.counts) shared += Math.min(count, b.counts.get(word) ?? 0);
    const value = !a.size && !b.size ? 1 : (2 * shared) / (a.size + b.size);
    likes.set(key, value);
    return value;
  };
  const score = Array.from({ length: n + 1 }, () => new Float64Array(m + 1).fill(-Infinity));
  score[0][0] = 0;
  for (let i = 0; i <= n; i++)
    for (let j = 0; j <= m; j++) {
      if (!i && !j) continue;
      if (!near(i, j) && i && j) continue;
      score[i][j] = Math.max(
        i && j ? score[i - 1][j - 1] + like(i - 1, j - 1) : -Infinity,
        i ? score[i - 1][j] - GAP : -Infinity,
        j ? score[i][j - 1] - GAP : -Infinity,
      );
    }
  const rows: PagePair[] = [];
  let i = n, j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && score[i][j] === score[i - 1][j - 1] + like(i - 1, j - 1)) rows.push([--i, --j]);
    else if (i > 0 && (j === 0 || score[i][j] === score[i - 1][j] - GAP)) rows.push([--i, null]);
    else rows.push([null, --j]);
  }
  return rows.reverse();
}

// The nearest place in a row of pages, as shares of their height, for a short
// bar that keeps clear of the row's other bars (`taken`, from either page)
// and of their numbers above them: below `from` while there is room,
// otherwise above it.
export const BAR_HEIGHT = 0.02, BAR_SPACING = 0.025;
export function freeSlot(taken: { top: number; bottom: number }[], from: number) {
  const fits = (top: number) => taken.every((extent) => top + BAR_HEIGHT + BAR_SPACING <= extent.top || top >= extent.bottom + BAR_SPACING);
  for (let top = Math.max(BAR_SPACING, from); top + BAR_HEIGHT <= 1; top += 0.005) if (fits(top)) return top;
  for (let top = Math.min(from, 1 - BAR_HEIGHT); top >= BAR_SPACING; top -= 0.005) if (fits(top)) return top;
  return Math.min(Math.max(from, BAR_SPACING), 1 - BAR_HEIGHT);
}
