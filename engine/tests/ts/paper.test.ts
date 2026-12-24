import { expect, it } from "vitest";
import { alignPages, BAR_HEIGHT, BAR_SPACING, blockReadableInCrop, carveContext, freeSlot, inferSpanning, inferTwoColumns, locator, pageReferences, paperPlan, resolvePageColumns, scope, stripMatchesPhysicalPage, stripReadableInCrop, type PageBand, type PlacedChange } from "../../src/web/paper.ts";
import { DEFAULT_COMPARE_ZOOM, DEFAULT_PDF_ZOOM, PDF_COMPARE_ZOOM_STORAGE, PDF_ZOOM_STORAGE, pdfZoom } from "../../src/web/pdf-reader.ts";
import type { PageColumnLayout, Rect, Strip } from "../../src/types.ts";

const strip = ([left, top, right, bottom]: Rect, page = 1, label = String(page)): Strip => ({
  left,
  top,
  width: right - left,
  height: bottom - top,
  page,
  label,
  src: "crop.svg",
  clean: "crop.svg",
});
const change = (index: number, after: Strip[], before: Strip[] = []): PlacedChange => ({
  index,
  block: {
    kind: "change",
    units: [String(index)],
    before,
    after,
    identical: false,
  },
});
const plan = (
  changes: PlacedChange[],
  count = 1,
  labels: string[] | null = null,
  pageColumns?: readonly PageColumnLayout[],
  visibleX?: readonly [number, number],
) => paperPlan({ count, labels, changes, width: 600, height: 800, pageColumns, visibleX });

const allCuts = (bands: PageBand[]) =>
  bands.flatMap((band) =>
    band.kind === "full"
      ? band.cuts
      : band.columns.flatMap((col) => col.cuts),
  );

it("keeps the adjacent column unbroken in its own track when a change occupies only one column", () => {
  const result = plan([change(0, [strip([30, 100, 280, 140])])]);
  expect(result.pages[0]).toHaveLength(1);
  const band = result.pages[0][0];
  expect(band.kind).toBe("columns");
  if (band.kind !== "columns") return;
  expect(band.columns[0].cuts.flatMap((c) => c.shown.map((s) => s.index))).toEqual([0]);
  expect(band.columns[1].cuts.flatMap((c) => c.shown)).toEqual([]);
  // Right column stays a single continuous unbroken context slice.
  expect(band.columns[1].cuts).toHaveLength(1);
  expect(band.columns[1].cuts[0].context).toEqual([[300, 0, 600, 800]]);
  const context = allCuts(result.pages[0]).flatMap((p) => p.context);
  const covers = (x: number, y: number) =>
    context.filter((r) => r[0] < x && r[2] > x && r[1] < y && r[3] > y).length;
  expect(covers(400, 120)).toBe(1);
  expect(covers(100, 120)).toBe(0);
  expect(covers(100, 50)).toBe(1);
  expect(covers(100, 200)).toBe(1);
});

it("covers every point once with context or changes when column vertical ranges overlap", () => {
  const rects: Rect[] = [
    [0, 100, 300, 200],
    [300, 150, 600, 250],
  ];
  const result = plan(rects.map((r, i) => change(i, [strip(r)])));
  const context = allCuts(result.pages[0]).flatMap((p) => p.context);
  for (let y = 5; y < 800; y += 10)
    for (let x = 5; x < 600; x += 10)
      expect(
        [...rects, ...context].filter(
          (r) => r[0] <= x && r[2] > x && r[1] <= y && r[3] > y,
        ),
      ).toHaveLength(1);
  expect(allCuts(result.pages[0]).flatMap((p) => p.shown.map((c) => c.index))).toEqual([
    0, 1,
  ]);
});

it("preserves spanning title/footer bands and left-then-right column reading order", () => {
  // Change 0 is at the bottom of the left column; Change 1 is higher up in the right column.
  const result = plan(
    [
      change(0, [strip([40, 680, 300, 692])]),
      change(1, [strip([300, 350, 560, 362])]),
    ],
    1,
    ["1"],
    [{ page: 1, label: "1", split: 300, spanning: [[50, 180], [760, 775]] }],
  );
  expect(result.pages[0].map((b) => [b.kind, b.top, b.bottom])).toEqual([
    ["full", 0, 180],
    ["columns", 180, 760],
    ["full", 760, 800],
  ]);
  // DOM order follows left column then right column (0 then 1), never inverted by y.
  expect(allCuts(result.pages[0]).flatMap((c) => c.shown.map((s) => s.index))).toEqual([0, 1]);
});

it("keeps full-width edits in full bands beside column edits on the same page", () => {
  const result = plan(
    [
      change(0, [strip([100, 60, 500, 100])]),
      change(1, [strip([40, 400, 300, 430])]),
    ],
    1,
    ["1"],
    [{ page: 1, label: "1", split: 300, spanning: [[50, 180]] }],
  );
  expect(result.pages[0].map((b) => [b.kind, b.top, b.bottom])).toEqual([
    ["full", 0, 180],
    ["columns", 180, 800],
  ]);
  expect(allCuts(result.pages[0]).flatMap((c) => c.shown.map((s) => s.index))).toEqual([0, 1]);
});

it("keeps every change and preserves opposite-column context after cascading barrier promotions", () => {
  // Change 0 has a full-width before strip; Change 2 overlaps it and expands
  // the barrier across Change 1. None may be dropped and no unchanged ink may vanish.
  const rects: Rect[] = [
    [0, 100, 300, 125],
    [0, 140, 300, 160],
    [300, 120, 600, 170],
  ];
  const result = plan([
    change(0, [strip(rects[0])], [strip([0, 100, 600, 125])]),
    change(1, [strip(rects[1])]),
    change(2, [strip(rects[2])]),
  ]);
  const shown = allCuts(result.pages[0]).flatMap((c) => c.shown.map((s) => s.index));
  expect(shown).toEqual([0, 1, 2]);
  const context = allCuts(result.pages[0]).flatMap((c) => c.context);
  const covers = (x: number, y: number) =>
    context.filter((r) => r[0] <= x && r[2] > x && r[1] <= y && r[3] > y).length;
  // Unchanged right-column ink beside Change 0 and left-column ink between Change 0 and 1 survive.
  expect(covers(450, 110)).toBe(1);
  expect(covers(150, 132)).toBe(1);
  expect(covers(150, 165)).toBe(1);
  // Every point on the page is covered exactly once by a change rect or a context slice.
  for (let y = 5; y < 800; y += 10)
    for (let x = 5; x < 600; x += 10)
      expect(
        [...rects, ...context].filter(
          (r) => r[0] <= x && r[2] > x && r[1] <= y && r[3] > y,
        ),
      ).toHaveLength(1);
});

it("places wide deletions at full width without collapsing surrounding column tracks, and promotes hosts for unpositioned wide deletions", () => {
  // Positioned wide deletion at y=740 keeps left (y=650) and right (y=80)
  // edits in their column tracks and preserves reading order [0, 1, 2].
  const positioned = plan([
    change(0, [strip([30, 650, 280, 680])]),
    change(1, [strip([320, 80, 560, 110])]),
    change(2, [], [strip([0, 740, 600, 780])]),
  ]);
  expect(positioned.pages[0].map((b) => [b.kind, b.top, b.bottom])).toEqual([
    ["columns", 0, 800],
    ["full", 800, 800],
  ]);
  expect(allCuts(positioned.pages[0]).flatMap((c) => c.shown.map((s) => s.index))).toEqual([0, 1, 2]);
  // Wide deletion at y=80 above the first left-column edit at y=200 must stay
  // present in the plan without collapsing the column zone below it or cutting
  // through revised interior text.
  const aboveColumn = plan([
    change(0, [strip([30, 200, 280, 230])]),
    change(1, [], [strip([0, 80, 600, 120])]),
  ]);
  expect(aboveColumn.pages[0].map((b) => [b.kind, b.top, b.bottom])).toEqual([
    ["full", 0, 0],
    ["columns", 0, 800],
  ]);
  expect(allCuts(aboveColumn.pages[0]).flatMap((c) => c.shown.map((s) => s.index))).toEqual([1, 0]);
  // Unpositioned wide deletion attached to a column change still promotes its host.
  const unpositioned = plan([
    change(0, [strip([30, 200, 280, 220])]),
    change(1, [], [{ ...strip([0, 230, 600, 320]), top: undefined }]),
  ]);
  expect(unpositioned.pages[0].every((b) => b.kind === "full")).toBe(true);
  expect(allCuts(unpositioned.pages[0]).flatMap((c) => c.shown.map((s) => s.index))).toEqual([0, 1]);
});

it("places every change strictly once across seeded combinations of column edits, wide deletions, spanning bands, and crops", () => {
  let seed = 42;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  for (let trial = 0; trial < 200; trial++) {
    const count = 1 + Math.floor(rand() * 6);
    const changes: PlacedChange[] = [];
    for (let i = 0; i < count; i++) {
      const kind = Math.floor(rand() * 5);
      const y = [0, 80, 150, 200, 350, 500, 740, 800][Math.floor(rand() * 8)];
      const h = Math.min(800 - y, 20 + Math.floor(rand() * 30));
      if (kind === 0 && h > 0) {
        changes.push(change(i, [strip([30, y, 285, y + h])]));
      } else if (kind === 1 && h > 0) {
        changes.push(change(i, [strip([315, y, 570, y + h])]));
      } else if (kind === 2 && h > 0) {
        changes.push(change(i, [strip([20, y, 580, y + h])]));
      } else if (kind === 3) {
        // Positioned wide deletion (including at y=0, y=80, y=800).
        changes.push(change(i, [], [strip([0, y, 600, Math.min(800, y + 30)])]));
      } else {
        // Stripless or opposite-column deletion.
        changes.push(
          change(i, [], rand() < 0.5 ? [] : [strip([315, y, 570, Math.min(800, y + 25)])]),
        );
      }
    }
    const spanning: [number, number][] =
      rand() < 0.5 ? [[40, 120], [720, 760]] : [];
    const visibleX: readonly [number, number] | undefined =
      rand() < 0.3 ? [300, 600] : rand() < 0.3 ? [0, 300] : undefined;
    const result = plan(
      changes,
      1,
      ["1"],
      spanning.length ? [{ page: 1, label: "1", split: 300, spanning }] : undefined,
      visibleX,
    );
    const placed = [
      ...result.before.map((c) => c.index),
      ...allCuts(result.pages[0]).flatMap((c) => c.shown.map((s) => s.index)),
    ].sort((a, b) => a - b);
    expect(placed).toEqual(Array.from({ length: count }, (_, i) => i));
  }
});

it("resolves duplicate page labels to distinct physical pages without colliding", () => {
  const entries: PageColumnLayout[] = [
    { page: 1, label: "1", split: 300, spanning: [[50, 180]] },
    { page: 3, label: "1", split: 300, spanning: [[40, 90]] },
  ];
  const full = resolvePageColumns(3, ["1", "2", "1"], entries);
  expect(full.get(0)?.spanning).toEqual([[50, 180]]);
  expect(full.has(1)).toBe(false);
  expect(full.get(2)?.spanning).toEqual([[40, 90]]);
  // Partial-chapter build whose page 1 & 2 correspond to labels "1" (page 0) and "1" (page 2).
  const partial = resolvePageColumns(3, ["1", "2", "1"], [
    { page: 1, label: "1", split: 300, spanning: [[50, 180]] },
    { page: 2, label: "1", split: 300, spanning: [[40, 90]] },
  ]);
  expect(partial.get(0)?.spanning).toEqual([[50, 180]]);
  expect(partial.get(2)?.spanning).toEqual([[40, 90]]);
});

it("never trims an actual full-width footprint when overlapping a column change", () => {
  // 2pt-tall left strip promoted by a full-width before strip overlaps a right strip.
  const rects: Rect[] = [
    [40, 100, 300, 102],
    [300, 100, 560, 120],
  ];
  const result = plan([
    change(0, [strip(rects[0])], [strip([0, 100, 600, 102])]),
    change(1, [strip(rects[1])]),
  ]);
  expect(allCuts(result.pages[0]).flatMap((c) => c.shown.map((s) => s.index))).toEqual([0, 1]);
  // Merged cut preserves per-region stop ownership so hiding stop 0 restores
  // stop 0's revised PDF region while keeping stop 1 carved out.
  const mergedCut = allCuts(result.pages[0]).find((c) => c.replaced && c.regions && c.regions.length >= 2)!;
  expect(mergedCut.regions?.map((r) => r.stop).sort((a, b) => a - b)).toEqual([0, 1]);
  const partialRestore = carveContext(
    0,
    [0, mergedCut.top, 600, mergedCut.bottom],
    mergedCut.regions!.filter((r) => r.stop !== 0).map((r) => r.rect),
  );
  // Left-column point inside stop 0 is restored; right-column point inside stop 1 stays carved out.
  expect(partialRestore.some((r) => r[0] <= 150 && r[2] >= 150 && r[1] <= 101 && r[3] >= 101)).toBe(true);
  expect(partialRestore.some((r) => r[0] <= 400 && r[2] >= 400 && r[1] <= 110 && r[3] >= 110)).toBe(false);
  const context = allCuts(result.pages[0]).flatMap((c) => c.context);
  // Every point in the overlapped band is covered strictly once (no dropped change or duplicated context).
  for (let y = 100.5; y < 120; y += 1)
    for (let x = 5; x < 600; x += 10)
      expect(
        [...rects, ...context].filter(
          (r) => r[0] <= x && r[2] > x && r[1] <= y && r[3] > y,
        ),
      ).toHaveLength(1);
});

it("keeps exact horizontal complements in column and full-width cuts so margin graphics survive", () => {
  // Strip starts at x=37, leaving outer margin [0, 37] where marginalia/graphics may sit.
  const rect: Rect = [37, 190, 300, 210];
  const result = plan([change(0, [strip(rect)])]);
  const context = allCuts(result.pages[0]).flatMap((c) => c.context);
  expect(
    context.some((r) => r[0] <= 12 && r[2] >= 22 && r[1] <= 196 && r[3] >= 202),
  ).toBe(true);
  // Every point on the page is covered strictly once by change regions or context slices.
  for (let y = 5; y < 800; y += 10)
    for (let x = 5; x < 600; x += 10)
      expect(
        [rect, ...context].filter(
          (r) => r[0] <= x && r[2] > x && r[1] <= y && r[3] > y,
        ),
      ).toHaveLength(1);
});

it("places strips on the right physical page when page labels repeat", () => {
  const labels = ["1", "2", "1"];
  const columns: PageColumnLayout[] = [
    { page: 1, label: "1", split: 300, spanning: [[40, 160]] },
    { page: 3, label: "1", split: 300, spanning: [[40, 90]] },
  ];
  // Change only on physical page 3 (second "1") must land on pages[2], not pages[0].
  const onlyThird = plan([change(0, [strip([40, 200, 290, 230], 3, "1")])], 3, labels, columns);
  expect(allCuts(onlyThird.pages[0]).flatMap((c) => c.shown)).toEqual([]);
  expect(allCuts(onlyThird.pages[2]).flatMap((c) => c.shown.map((s) => s.index))).toEqual([0]);
  expect(onlyThird.pages[2][0]).toMatchObject({ kind: "full", top: 0, bottom: 90 });

  // Changes on both physical pages 1 and 3 must stay on their distinct physical pages.
  const both = plan(
    [
      change(0, [strip([40, 200, 290, 230], 1, "1")]),
      change(1, [strip([310, 200, 560, 230], 3, "1")]),
    ],
    3,
    labels,
    columns,
  );
  expect(allCuts(both.pages[0]).flatMap((c) => c.shown.map((s) => s.index))).toEqual([0]);
  expect(allCuts(both.pages[1]).flatMap((c) => c.shown)).toEqual([]);
  expect(allCuts(both.pages[2]).flatMap((c) => c.shown.map((s) => s.index))).toEqual([1]);

  // Partial-chapter build aligns both strips and pageColumns through the same forward locator.
  const partial = plan(
    [
      change(0, [strip([40, 200, 290, 230], 1, "1")]),
      change(1, [strip([310, 200, 560, 230], 2, "1")]),
    ],
    4,
    ["i", "1", "2", "1"],
    [
      { page: 1, label: "1", split: 300, spanning: [[40, 120]] },
      { page: 2, label: "1", split: 300, spanning: [[40, 80]] },
    ],
  );
  expect(allCuts(partial.pages[1]).flatMap((c) => c.shown.map((s) => s.index))).toEqual([0]);
  expect(allCuts(partial.pages[3]).flatMap((c) => c.shown.map((s) => s.index))).toEqual([1]);
  expect(partial.pages[3][0]).toMatchObject({ kind: "full", top: 0, bottom: 80 });

  // Locator must never wrap backward or collide distinct source pages when
  // repeated labels exceed available occurrences.
  const find = locator(3, ["1", "2", "1"], [
    { page: 1, label: "1" },
    { page: 2, label: "1" },
    { page: 3, label: "1" },
  ]);
  expect(find({ page: 1, label: "1" })).toBe(0);
  expect(find({ page: 2, label: "1" })).toBe(2);
  expect(find({ page: 3, label: "1" })).toBe(-1);

  // Shared pageReferences includes identical blocks so inline and compare views
  // align duplicate labels on the same physical page.
  const identicalOnP1: PlacedChange = {
    index: 0,
    block: { kind: "change", units: ["0"], before: [], after: [strip([40, 100, 560, 120], 1, "1")], identical: true },
  };
  const changedOnP2 = change(1, [strip([40, 200, 290, 230], 2, "1")]);
  const sharedFind = locator(4, ["i", "1", "2", "1"], pageReferences([identicalOnP1, changedOnP2], "after"));
  expect(sharedFind(changedOnP2.block.after[0])).toBe(3);

  // Find reuses paperPlan's resolved page mapping so a partial-build strip on
  // source page 2 ("1") matches strictly physical page 4 (index 3), never page 2.
  const partialPlan = plan([identicalOnP1, changedOnP2], 4, ["i", "1", "2", "1"]);
  expect(stripMatchesPhysicalPage({ page: 2, label: "1" }, 3, "1", partialPlan.resolvePage)).toBe(true);
  expect(stripMatchesPhysicalPage({ page: 2, label: "1" }, 1, "1", partialPlan.resolvePage)).toBe(false);
  expect(stripMatchesPhysicalPage({ page: 1, label: "1" }, 1, "1", partialPlan.resolvePage)).toBe(true);
  expect(stripMatchesPhysicalPage({ page: 1, label: "1" }, 3, "1", partialPlan.resolvePage)).toBe(false);
});

it("treats trailing whitespace slivers as unreadable in crop while keeping real content readable", () => {
  const paddedLeft: Strip = {
    ...strip([35, 100, 300, 120]),
    text: [{ text: "LEFT", chars: [{ text: "LEFT", rect: [2, 2, 162, 14] }] }],
  };
  // At [0.49, 0, 1, 1] (x=294..600), only 6pt of trailing whitespace remains.
  expect(stripReadableInCrop(paddedLeft, 294, 600)).toBe(false);
  expect(stripReadableInCrop(paddedLeft, 36, 564)).toBe(true);
  // Figure strip without text still requires meaningful visible width.
  expect(stripReadableInCrop(strip([35, 100, 300, 120]), 294, 600)).toBe(false);
  expect(stripReadableInCrop(strip([35, 100, 565, 120]), 294, 600)).toBe(true);
  // Reflow blocks omit Before in the inline viewer, so a right-column Before
  // must not keep a clipped left-column After readable.
  const reflowBlock = {
    kind: "change" as const,
    units: ["r"],
    before: [strip([310, 100, 560, 120])],
    after: [paddedLeft],
    identical: false,
    reflow: true,
  };
  expect(blockReadableInCrop(reflowBlock, 210, 600)).toBe(false);
  expect(blockReadableInCrop({ ...reflowBlock, reflow: false }, 210, 600)).toBe(true);
});

it("keeps right-column deletions and stripless changes visible when a preceding left-column host is cropped away", () => {
  const result = plan(
    [
      change(0, [strip([35, 100, 290, 130])]),
      change(1, [], [strip([310, 200, 560, 230])]),
      change(2, [], []),
    ],
    1,
    null,
    undefined,
    [300, 600],
  );
  const band = result.pages[0][0];
  expect(band.kind).toBe("columns");
  if (band.kind === "columns") {
    expect(band.columns[0].cuts.flatMap((c) => c.shown.map((s) => s.index))).toEqual([0]);
    expect(band.columns[1].cuts.flatMap((c) => c.shown.map((s) => s.index))).toEqual([1, 2]);
  }
  // Even a stripless change directly following a hidden left change moves into
  // the visible right column instead of disappearing with the left host.
  const striplessAfterLeft = plan(
    [change(0, [strip([35, 100, 290, 130])]), change(1, [], [])],
    1,
    null,
    undefined,
    [300, 600],
  );
  const sBand = striplessAfterLeft.pages[0][0];
  expect(sBand.kind).toBe("columns");
  if (sBand.kind === "columns") {
    expect(sBand.columns[0].cuts.flatMap((c) => c.shown.map((s) => s.index))).toEqual([0]);
    expect(sBand.columns[1].cuts.flatMap((c) => c.shown.map((s) => s.index))).toEqual([1]);
  }
  // Cross-column deletion (left + right Before strips) anchors onto its
  // readable right-column strip when the left column is cropped away.
  const crossDeletion = plan(
    [
      change(0, [], [
        strip([35, 600, 290, 640]),
        strip([310, 80, 560, 120]),
      ]),
    ],
    1,
    null,
    [{ page: 1, label: "1", split: 300, spanning: [] }],
    [300, 600],
  );
  const cdBand = crossDeletion.pages[0][0];
  expect(cdBand.kind).toBe("columns");
  if (cdBand.kind === "columns") {
    expect(cdBand.columns[0].cuts.flatMap((c) => c.shown)).toEqual([]);
    expect(cdBand.columns[1].cuts.flatMap((c) => c.shown.map((s) => s.index))).toEqual([0]);
  }
});

it("rehomes a multi-column change onto its visible continuation when cropping hides, slivers, or deep-clips its host", () => {
  const paddedLeft: Strip = {
    ...strip([35, 600, 300, 640]),
    text: [{ text: "LEFT", chars: [{ text: "LEFT", rect: [2, 2, 162, 14] }] }],
  };
  const multi = change(0, [
    paddedLeft,
    strip([310, 80, 560, 120]),
  ]);
  const uncropped = plan([multi]);
  const uncroppedBand = uncropped.pages[0][0];
  expect(uncroppedBand.kind).toBe("columns");
  if (uncroppedBand.kind === "columns") {
    expect(uncroppedBand.columns[0].cuts.flatMap((c) => c.shown.map((s) => s.index))).toEqual([0]);
    expect(uncroppedBand.columns[1].cuts.flatMap((c) => c.shown)).toEqual([]);
  }
  for (const visibleX of [[300, 600], [294, 600], [210, 600]] as const) {
    const cropped = plan([multi], 1, null, undefined, visibleX);
    const band = cropped.pages[0][0];
    expect(band.kind).toBe("columns");
    if (band.kind === "columns") {
      expect(band.columns[0].cuts.flatMap((c) => c.shown)).toEqual([]);
      expect(band.columns[1].cuts.flatMap((c) => c.shown.map((s) => s.index))).toEqual([0]);
    }
  }
  // Cross-column edit with Before in the left column and After in the right
  // column rehomes onto the visible left column under [0, 300] crop while
  // keeping the right-column revised-region exclusion intact.
  const crossSide = change(
    0,
    [strip([315, 100, 560, 125])],
    [strip([35, 100, 280, 125])],
  );
  const leftCrop = plan([crossSide], 1, null, [{ page: 1, label: "1", split: 300, spanning: [] }], [0, 300]);
  const lcBand = leftCrop.pages[0][0];
  expect(lcBand.kind).toBe("columns");
  if (lcBand.kind === "columns") {
    expect(lcBand.columns[0].cuts.flatMap((c) => c.shown.map((s) => s.index))).toEqual([0]);
    expect(lcBand.columns[1].cuts.flatMap((c) => c.shown)).toEqual([]);
    expect(lcBand.columns[1].cuts.some((c) => c.replaced && c.regions?.some((r) => r.stop === 0))).toBe(true);
  }
  // Cross-page Before (on removed baseline page 2) with After on page 1 right
  // column still rehomes onto page 1 left column under both [0, 300] and
  // narrow [30, 90] crops while keeping the right-column exclusion intact.
  const crossPageSide = change(
    0,
    [strip([315, 100, 560, 125], 1, "1")],
    [strip([35, 100, 280, 125], 2, "2")],
  );
  for (const visibleX of [[0, 300], [30, 90]] as const) {
    const cpCrop = plan([crossPageSide], 1, ["1"], [{ page: 1, label: "1", split: 300, spanning: [] }], visibleX);
    const cpBand = cpCrop.pages[0][0];
    expect(cpBand.kind).toBe("columns");
    if (cpBand.kind === "columns") {
      expect(cpBand.columns[0].cuts.flatMap((c) => c.shown.map((s) => s.index))).toEqual([0]);
      expect(cpBand.columns[1].cuts.flatMap((c) => c.shown)).toEqual([]);
      expect(cpBand.columns[1].cuts.some((c) => c.replaced && c.regions?.some((r) => r.stop === 0))).toBe(true);
    }
  }
  // Under a narrow right-column crop ([330, 390], < 72pt host minimum), both a
  // cross-column deletion and a cross-column partial-rejection continuation
  // rehome into the visible right column instead of staying trapped in the
  // hidden left column.
  const narrowDel = change(
    0,
    [],
    [strip([35, 600, 290, 640]), strip([310, 80, 560, 120])],
  );
  const narrowDelPlan = plan(
    [narrowDel],
    1,
    ["1"],
    [{ page: 1, label: "1", split: 300, spanning: [] }],
    [330, 390],
  );
  const ndBand = narrowDelPlan.pages[0][0];
  expect(ndBand.kind).toBe("columns");
  if (ndBand.kind === "columns") {
    expect(ndBand.columns[0].cuts.flatMap((c) => c.shown)).toEqual([]);
    expect(ndBand.columns[1].cuts.flatMap((c) => c.shown.map((s) => s.index))).toEqual([0]);
  }
  const narrowPartial = change(
    0,
    [strip([35, 600, 290, 640]), strip([310, 80, 560, 120])],
    [strip([35, 600, 290, 640])],
  );
  const narrowPartialPlan = plan(
    [narrowPartial],
    1,
    ["1"],
    [{ page: 1, label: "1", split: 300, spanning: [] }],
    [330, 390],
  );
  const npBand = narrowPartialPlan.pages[0][0];
  expect(npBand.kind).toBe("columns");
  if (npBand.kind === "columns") {
    expect(npBand.columns[0].cuts.flatMap((c) => c.shown)).toEqual([]);
    expect(npBand.columns[1].cuts.flatMap((c) => c.shown.map((s) => s.index))).toEqual([0]);
    expect(npBand.columns[1].cuts.some((c) => c.replaced && c.regions?.some((r) => r.stop === 0))).toBe(true);
  }
  // A cross-page deletion whose second Before strip lived on a removed page 2
  // left column still rehomes onto page 1's visible left column under both
  // [0, 300] and narrow [30, 90] crops.
  const crossPageDel = change(
    0,
    [],
    [strip([310, 600, 560, 640], 1, "1"), strip([35, 80, 290, 120], 2, "2")],
  );
  for (const visibleX of [[0, 300], [30, 90]] as const) {
    const cpdPlan = plan(
      [crossPageDel],
      1,
      ["1"],
      [{ page: 1, label: "1", split: 300, spanning: [] }],
      visibleX,
    );
    const cpdBand = cpdPlan.pages[0][0];
    expect(cpdBand.kind).toBe("columns");
    if (cpdBand.kind === "columns") {
      expect(cpdBand.columns[0].cuts.flatMap((c) => c.shown.map((s) => s.index))).toEqual([0]);
      expect(cpdBand.columns[1].cuts.flatMap((c) => c.shown)).toEqual([]);
    }
  }
});

it("shows a multi-page change once and preserves source-only change placement", () => {
  const first = change(0, []),
    across = change(1, [
      strip([0, 100, 600, 140]),
      strip([0, 200, 300, 240], 2),
    ]),
    last = change(2, []);
  const result = plan([first, across, last], 2, ["1", "2"]);
  expect(result.before.map((c) => c.index)).toEqual([0]);
  expect(
    result.pages.flatMap((p) => allCuts(p).flatMap((c) => c.shown.map((s) => s.index))),
  ).toEqual([1, 2]);
  expect(
    allCuts(result.pages[1])
      .flatMap((p) => p.context)
      .some((r) => r[0] <= 400 && r[2] >= 400 && r[1] <= 220 && r[3] >= 220),
  ).toBe(true);
});

it("infers spanning title and footer bands while ignoring two-column prose", () => {
  const boxes = [
    { rect: [110, 50, 500, 75] as Rect, words: 6 },
    { rect: [150, 80, 460, 105] as Rect, words: 4 },
    { rect: [45, 210, 295, 222] as Rect, words: 8 },
    { rect: [315, 210, 565, 222] as Rect, words: 8 },
    { rect: [45, 230, 295, 242] as Rect, words: 8 },
    { rect: [315, 230, 565, 242] as Rect, words: 8 },
    { rect: [45, 250, 295, 262] as Rect, words: 8 },
    { rect: [315, 250, 565, 262] as Rect, words: 8 },
    { rect: [298, 760, 314, 772] as Rect, words: 1 },
  ];
  expect(inferTwoColumns(boxes, 612, 306)).toBe(true);
  expect(
    inferTwoColumns(
      [
        { rect: [60, 100, 550, 114] as Rect, words: 12 },
        { rect: [60, 120, 550, 134] as Rect, words: 12 },
        { rect: [60, 140, 220, 154] as Rect, words: 5 },
      ],
      612,
      306,
    ),
  ).toBe(false);
  expect(inferSpanning(boxes, 612, 306)).toEqual([
    [50, 105],
    [760, 772],
  ]);
});

it("keeps a baseline-only deletion full-width on an unconfirmed single-column revised page without cutting revised prose", () => {
  const narrowDel = change(0, [], [strip([40, 240, 280, 260])]);
  const singleCol = plan([narrowDel], 1, ["1"]);
  expect(singleCol.before).toEqual([]);
  expect(singleCol.pages[0]).toHaveLength(1);
  expect(singleCol.pages[0][0].kind).toBe("full");
  expect(allCuts(singleCol.pages[0]).flatMap((c) => c.shown.map((s) => s.index))).toEqual([0]);
  // The entire revised page stays a single unbroken context slice (no cut at y=240).
  expect(allCuts(singleCol.pages[0]).flatMap((c) => c.context)).toEqual([[0, 0, 600, 800]]);

  const twoCol = plan([narrowDel], 1, ["1"], [{ page: 1, label: "1", split: 300, spanning: [] }]);
  expect(twoCol.pages[0][0].kind).toBe("columns");
  if (twoCol.pages[0][0].kind === "columns") {
    expect(twoCol.pages[0][0].columns[0].cuts.flatMap((c) => c.shown.map((s) => s.index))).toEqual([0]);
    expect(twoCol.pages[0][0].columns[0].cuts.flatMap((c) => c.context)).toEqual([[0, 0, 300, 800]]);
    expect(twoCol.pages[0][0].columns[1].cuts.flatMap((c) => c.shown)).toEqual([]);
    expect(twoCol.pages[0][0].columns[1].cuts.flatMap((c) => c.context)).toEqual([[300, 0, 600, 800]]);
  }
});

it("pairs old and new pages by what they say, with blank pages where one version has more", () => {
  const page = (...words: string[]) => words.flatMap((word) => Array(10).fill(word));
  const [a, b, c, d, x] = [page("alpha"), page("beta"), page("gamma"), page("delta"), page("inserted")];
  // The same pages pair one to one.
  expect(alignPages([a, b, c], [a, b, c])).toEqual([[0, 0], [1, 1], [2, 2]]);
  // A page only the new version has sits beside a blank page, where it is.
  expect(alignPages([a, b, c], [a, x, b, c])).toEqual([[0, 0], [null, 1], [1, 2], [2, 3]]);
  // A page only the old version had.
  expect(alignPages([a, b, x, c], [a, b, c])).toEqual([[0, 0], [1, 1], [2, null], [3, 2]]);
  // Text pushed down by part of a page keeps the pages paired one to one,
  // with no blank pages, as long as both have as many pages.
  const shifted = [page("alpha", "beta"), page("beta", "gamma"), page("gamma", "delta")];
  expect(alignPages([a.concat(b), b.concat(c), c.concat(d)], [page("alpha", "alpha", "beta"), ...shifted.slice(1)])).toEqual([[0, 0], [1, 1], [2, 2]]);
  // One more page at the end.
  expect(alignPages([a, b], [a, b, c])).toEqual([[0, 0], [1, 1], [null, 2]]);
  // A long thesis with a page inserted in its middle: the search keeps near
  // the diagonal and still finds it.
  const long = Array.from({ length: 240 }, (_, i) => page(`p${i}`, `q${i}`)), inserted = page("appendix");
  const rows = alignPages(long, [...long.slice(0, 120), inserted, ...long.slice(120)]);
  expect(rows).toHaveLength(241);
  expect(rows[120]).toEqual([null, 120]);
  expect(rows.every(([b, a], i) => b === null || a === (i < 120 ? b : b + 1))).toBe(true);
});

it("shades exactly a crop's lines, or the whole crop when it has no words", () => {
  const crop: Strip = { ...strip([0, 100, 600, 160]), text: [
    { text: "ab", chars: [{ text: "a", rect: [72, 10, 80, 20] }, { text: "b", rect: [80, 10, 88, 20] }] },
    { text: "c", chars: [{ text: "c", rect: [72, 30, 300, 42] }] },
  ] };
  expect(scope(crop)).toEqual([69, 8, 303, 44]);
  expect(scope(strip([0, 100, 600, 160]))).toEqual([0, 0, 600, 60]);
});

it("puts the bars of changes with nothing to mark in free places, never on another bar", () => {
  // A change near the page's foot, then two with nothing to mark after it.
  // The row also holds a bar beside the other version's page.
  const bars = [{ top: 0.9, bottom: 0.98 }, { top: 0.8, bottom: 0.83 }];
  for (let i = 0; i < 2; i++) {
    const top = freeSlot(bars, 0.98 + BAR_SPACING);
    bars.push({ top, bottom: top + BAR_HEIGHT });
  }
  bars.sort((a, b) => a.top - b.top);
  for (let i = 1; i < bars.length; i++) expect(bars[i].top).toBeGreaterThanOrEqual(bars[i - 1].bottom + BAR_SPACING - 1e-9);
  for (const bar of bars) expect(bar.bottom).toBeLessThanOrEqual(1);
  // On an empty page, the first goes where it was asked.
  expect(freeSlot([], 0.03)).toBeCloseTo(BAR_SPACING);
  expect(freeSlot([], 0.5)).toBeCloseTo(0.5);
});

it("defaults side-by-side zoom to fit page separately from single-page zoom", () => {
  expect(DEFAULT_PDF_ZOOM).toBe("page-width");
  expect(DEFAULT_COMPARE_ZOOM).toBe("page-fit");
  expect(PDF_COMPARE_ZOOM_STORAGE).not.toBe(PDF_ZOOM_STORAGE);
  expect(pdfZoom(null)).toBe("page-width");
  expect(pdfZoom(null, DEFAULT_COMPARE_ZOOM)).toBe("page-fit");
  expect(pdfZoom("invalid", DEFAULT_COMPARE_ZOOM)).toBe("page-fit");
  expect(pdfZoom("page-width", DEFAULT_COMPARE_ZOOM)).toBe("page-width");
  expect(pdfZoom("1.25", DEFAULT_COMPARE_ZOOM)).toBe("1.25");
});
