import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PDFDocument, PDFName, PDFString, degrees } from "pdf-lib";
import { afterEach, expect, it, vi } from "vitest";
import { pdfBytes, type Resources } from "../pdf.ts";
import { point, transform, type Matrix } from "../../src/render/glyphs.ts";
import { PdfDocument, PdfPage } from "../../src/render/pdf.ts";
import { paintChanges } from "../../src/render/paint.ts";
import { changesOf, shownBy } from "../../src/render/effects.ts";
import { Strips } from "../../src/render/inline.ts";
import type { Build } from "../../src/render/locate.ts";

it("bounds every corner of rotated, mirrored and skewed glyph boxes", () => {
  const matrices: Matrix[] = [
    [1, 0, 0, -1, 0, 792],
    [0, -1, 1, 0, 3, 8],
    [-0.4, 0.7, 0.2, -0.9, 17, -5],
  ];
  for (const m of matrices) {
    const corners = [-2, 11].flatMap(x => [3, 19].map(y => point(m, x, y)));
    const xs = corners.map(([x]) => x), ys = corners.map(([, y]) => y);
    expect(transform(m, [-2, 3, 11, 19])).toEqual([
      Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys),
    ]);
  }
});

const documents: PdfDocument[] = [];
afterEach(() => documents.splice(0).forEach((doc) => doc.close()));

function pdf(content: string, resources?: Resources) {
  const doc = new PdfDocument(
    pdfBytes([content], [300, 300], "Helvetica", resources),
  );
  documents.push(doc);
  return doc;
}

it("keeps one selectable glyph per UTF-16 pair and per ligature cluster", () => {
  const doc = pdf("BT /F 16 Tf 30 200 Td (AB) Tj ET", (ctx) => ({
    Font: {
      F: {
        Type: "Font",
        Subtype: "Type1",
        BaseFont: "Helvetica",
        ToUnicode: ctx.register(
          ctx.stream(`begincmap
1 begincodespacerange
<00> <FF>
endcodespacerange
2 beginbfchar
<41> <D835DC39>
<42> <006600660069>
endbfchar
endcmap`),
        ),
      },
    },
  }));
  const page = doc.page(0);
  expect(page.lines[0].chars.map((c) => c.text)).toEqual(["𝐹", "ffi"]);
  expect(page.lines[0].chars[0]).toMatchObject({ origin: [30, 100], size: 16 });
  expect(page.search("ffi")).toEqual([page.lines[0].chars[1].rect]);
  expect(page.search("𝐹")).toEqual([page.lines[0].chars[0].rect]);
});

it("retains a painted symbol whose font maps code 040 to no Unicode text", () => {
  const symbol = (width: number) =>
    pdf(String.raw`BT /M 20 Tf 30 200 Td (\040) Tj ET`, (ctx) => ({
      Font: {
        M: {
          Type: "Font",
          Subtype: "Type3",
          Name: "M",
          FontBBox: [0, 0, 500, 900],
          FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
          CharProcs: {
            delimiter: ctx.register(
              ctx.stream(`500 0 d0 0 0 ${width} 900 re f`),
            ),
          },
          Encoding: { Type: "Encoding", Differences: [32, "delimiter"] },
          FirstChar: 32,
          LastChar: 32,
          Widths: [500],
          Resources: {},
        },
      },
    })).page(0);
  const left = symbol(200),
    right = symbol(400);
  expect(left.text().trim()).toBe("�");
  expect(left.textInk).toHaveLength(1);
  expect(left.lines[0].chars[0].appearance).not.toBe(
    right.lines[0].chars[0].appearance,
  );
});

it("keeps adjacent columns separate on shared baselines", () => {
  const page = pdf(
    [240, 220, 200]
      .map(
        (y) =>
          `BT /F 9 Tf 30 ${y} Td (one two three four five) Tj ET BT /F 9 Tf 165 ${y} Td (six seven eight nine ten) Tj ET`,
      )
      .join("\n"),
  ).page(0);
  expect(page.twoColumns).toBe(true);
  expect(page.lines.map((line) => page.column(line.rect))).toEqual([
    0, 1, 0, 1, 0, 1,
  ]);
});

it("isolates repeated nested Form placements and restores their visibility", () => {
  const scene = (color: string) =>
    pdf(
      "q 1 0 0 1 20 50 cm /Outer Do Q q 1 0 0 1 160 50 cm /Outer Do Q",
      (ctx) => {
        const inner = ctx.register(
          ctx.stream(color + " rg 0 0 10 20 re f", {
            Type: "XObject",
            Subtype: "Form",
            BBox: [0, 0, 10, 20],
            Resources: {},
          }),
        );
        const outer = ctx.register(
          ctx.stream("q 2 0 0 1 5 10 cm /Inner Do Q", {
            Type: "XObject",
            Subtype: "Form",
            BBox: [0, 0, 30, 40],
            Resources: { XObject: { Inner: inner } },
          }),
        );
        return { XObject: { Outer: outer } };
      },
    );
  const old = scene("1 0 0"),
    next = scene("0 0 1"),
    before = old.page(0).png();
  const changes = paintChanges(old, next);
  expect(changes.map((effect) => effect.before[0].clip)).toEqual([
    [24, 219, 46, 241],
    [164, 219, 186, 241],
  ]);
  expect(old.page(0).png()).toEqual(before);
  expect(paintChanges(old, next)).toEqual(changes);
});

it("fingerprints shading through a soft mask and a text clip", () => {
  const scene = (glyph: string, coverage: number, end: number[]) =>
    pdf(
      `q BT /F 64 Tf 7 Tr 50 150 Td (${glyph}) Tj ET /G gs /Sh sh Q`,
      (ctx) => {
        const mask = ctx.register(
          ctx.stream(`${coverage} g 0 0 300 300 re f`, {
            Type: "XObject",
            Subtype: "Form",
            BBox: [0, 0, 300, 300],
            Resources: {},
            Group: { S: "Transparency", CS: "DeviceRGB", I: true },
          }),
        );
        return {
          ExtGState: { G: { SMask: { S: "Luminosity", G: mask } } },
          Shading: {
            Sh: {
              ShadingType: 2,
              ColorSpace: "DeviceRGB",
              Coords: [0, 0, 100, 0],
              Extend: [true, true],
              Function: {
                FunctionType: 2,
                Domain: [0, 1],
                C0: [1, 0, 0],
                C1: end,
                N: 1,
              },
            },
          },
        };
      },
    );
  const blue = [0, 0, 1],
    green = [0, 1, 0],
    base = scene("A", 1, blue);
  expect(paintChanges(base, scene("B", 1, blue))).toHaveLength(1);
  expect(paintChanges(base, scene("A", 0.5, blue))).toHaveLength(1);
  expect(paintChanges(base, scene("A", 1, green))).toHaveLength(1);
  expect(paintChanges(scene("A", 0, blue), scene("B", 0, green))).toEqual([]);
});

it("places named bookmarks and text in the rotated crop box", async () => {
  const source = await PDFDocument.create(),
    page = source.addPage([310, 420]),
    ctx = source.context;
  page.setCropBox(10, 20, 300, 400);
  page.setRotation(degrees(90));
  page.drawText("Testing", { x: 40, y: 250, size: 14 });
  const name = PDFString.of("my name"),
    dest = ctx.register(ctx.obj([page.ref, "XYZ", 40, 250, null])),
    item = ctx.register(ctx.obj({ Title: PDFString.of("Test"), Dest: name }));
  source.catalog.set(
    PDFName.of("Names"),
    ctx.obj({ Dests: { Names: [name, dest] } }),
  );
  source.catalog.set(
    PDFName.of("Outlines"),
    ctx.obj({ Count: 1, First: item, Last: item }),
  );
  source.catalog.set(
    PDFName.of("PageLabels"),
    ctx.obj({ Nums: [0, { S: "r" }] }),
  );
  const doc = new PdfDocument(await source.save());
  documents.push(doc);
  expect(doc.pageLabel(0)).toBe("i");
  expect(doc.outline).toEqual([
    {
      title: "Test",
      name: "my name",
      uri: "#nameddest=my%20name",
      level: 1,
      page: 0,
      y: 30,
    },
  ]);
  expect(doc.destination(doc.outline[0].uri)).toEqual({
    page: 0,
    x: 230,
    y: 30,
  });
  const printed = doc.page(0);
  expect(printed.bounds).toEqual([0, 0, 400, 300]);
  expect(printed.text()).toBe("Testing");
  const rect = printed.search("Testing")[0];
  expect(printed.raster(rect, 2, true).pixels.some((v) => v < 100)).toBe(true);
});

it("detects blend-mode changes between overlapping matched shapes", () => {
  const scene = (mode: string) =>
    pdf(
      "0 0 1 rg 40 40 120 120 re f /BM gs 1 0 0 rg 80 80 120 120 re f",
      () => ({ ExtGState: { BM: { Type: "ExtGState", BM: mode } } }),
    );
  expect(paintChanges(scene("Normal"), scene("Multiply"))).toHaveLength(1);
  expect(paintChanges(scene("Normal"), scene("Normal"))).toEqual([]);
});

it("uses effective scaled font size for matrix-scaled text", () => {
  const doc = pdf(
    "BT /F 1 Tf 12 0 0 12 30 210 Tm (test here) Tj ET\n" +
      "q 12 0 0 12 30 150 cm BT /F 1 Tf (ctm scaled) Tj ET Q",
  );
  const lines = doc.page(0).lines.map((line) => line.text);
  expect(lines).toEqual(["test here", "ctm scaled"]);
});

it("excludes text wholly outside the displayed CropBox", async () => {
  const make = async (hidden: string) => {
    const source = await PDFDocument.create(),
      page = source.addPage([300, 300]);
    page.setCropBox(50, 50, 200, 200);
    page.drawText("Visible", { x: 80, y: 150, size: 12 });
    page.drawText(hidden, { x: 80, y: 265, size: 12 });
    const doc = new PdfDocument(await source.save());
    documents.push(doc);
    return doc;
  };
  const a = await make("Hidden A"),
    b = await make("Hidden B");
  expect(a.page(0).text()).toBe("Visible");
  expect(b.page(0).text()).toBe("Visible");
  // Also exclude text whose loose font box dips into the CropBox while all ink lies outside.
  const near = async (label: string) => {
    const source = await PDFDocument.create(),
      page = source.addPage([300, 300]);
    page.setCropBox(50, 50, 200, 200);
    page.drawText("Visible", { x: 80, y: 150, size: 12 });
    page.drawText(label, { x: 80, y: 251, size: 16 });
    const doc = new PdfDocument(await source.save());
    documents.push(doc);
    return doc;
  };
  expect((await near("AAA")).page(0).text()).toBe("Visible");
  expect((await near("BBB")).page(0).text()).toBe("Visible");
});

it("transforms rotated bookmark destinations when one coordinate is omitted", async () => {
  const source = await PDFDocument.create(),
    page = source.addPage([310, 420]),
    ctx = source.context;
  page.setCropBox(10, 20, 300, 400);
  page.setRotation(degrees(90));
  const xyz = ctx.register(ctx.obj([page.ref, "XYZ", 40, null, null])),
    fith = ctx.register(ctx.obj([page.ref, "FitH", 250])),
    second = ctx.register(ctx.obj({ Title: PDFString.of("FitH"), Dest: fith })),
    first = ctx.register(
      ctx.obj({ Title: PDFString.of("XYZ"), Dest: xyz, Next: second }),
    );
  source.catalog.set(
    PDFName.of("Outlines"),
    ctx.obj({ Count: 2, First: first, Last: second }),
  );
  const doc = new PdfDocument(await source.save());
  documents.push(doc);
  expect(doc.outline.map((entry) => ({ title: entry.title, y: entry.y }))).toEqual([
    { title: "XYZ", y: 30 },
    { title: "FitH", y: 0 },
  ]);
  expect(doc.destination(doc.outline[0].uri)).toEqual({ page: 0, x: 0, y: 30 });
  expect(doc.destination(doc.outline[1].uri)).toEqual({ page: 0, x: 230, y: 0 });
});

it("resolves rotated FitR destinations to the displayed rectangle top-left", async () => {
  for (const [angle, expected] of [
    [180, { page: 0, x: 150, y: 80 }],
    [270, { page: 0, x: 170, y: 150 }],
  ] as const) {
    const source = await PDFDocument.create(),
      page = source.addPage([310, 420]),
      ctx = source.context;
    page.setCropBox(10, 20, 300, 400);
    page.setRotation(degrees(angle));
    const fitr = ctx.register(ctx.obj([page.ref, "FitR", 40, 100, 160, 250])),
      item = ctx.register(ctx.obj({ Title: PDFString.of("FitR"), Dest: fitr }));
    source.catalog.set(
      PDFName.of("Outlines"),
      ctx.obj({ Count: 1, First: item, Last: item }),
    );
    const doc = new PdfDocument(await source.save());
    documents.push(doc);
    expect(doc.destination(doc.outline[0].uri)).toEqual(expected);
  }
});

it("compares stationary overlapping strokes in linear time without quadratic re-rasterization", () => {
  const strokes = Array.from(
    { length: 40 },
    (_, i) => `0 0 0 RG 1 w ${10 + i * 3} 10 m ${290 - i * 3} 290 l S`,
  ).join("\n");
  const a = pdf(strokes),
    b = pdf(strokes),
    spy = vi.spyOn(PdfPage.prototype, "raster");
  try {
    expect(paintChanges(a, b)).toEqual([]);
    expect(spy.mock.calls.length).toBeLessThanOrEqual(82);
  } finally {
    spy.mockRestore();
  }
});

it("detects blend-mode changes for text over a full-page uniform backdrop", () => {
  const scene = (mode: string, backdrop = "0 0 1", border = "") => {
    const doc = pdf(
      `${backdrop} rg 0 0 300 300 re f ${border} /BM gs 1 0 0 rg BT /F 24 Tf 60 150 Td (TEST) Tj ET`,
      () => ({ ExtGState: { BM: { Type: "ExtGState", BM: mode } } }),
    );
    return { document: doc } as Build;
  };
  expect(changesOf(scene("Normal"), scene("Multiply"), []).length).toBeGreaterThan(0);
  expect(changesOf(scene("Normal"), scene("Normal"), [])).toEqual([]);
  // Also when a foreground graphic overlaps the blended text.
  const frame = "0 G 2 w 40 120 160 100 re S";
  expect(
    changesOf(scene("Normal", "0 0 1", frame), scene("Multiply", "0 0 1", frame), []).length,
  ).toBeGreaterThan(0);
  // Recoloring the full-page backdrop keeps the full-page clip instead of shrinking to the text.
  const recolor = changesOf(scene("Normal", "0 0 1"), scene("Normal", "0 1 0"), []);
  expect(recolor).toHaveLength(1);
  const paintEffect = recolor[0].effect;
  expect(paintEffect.kind).toBe("paint");
  if (paintEffect.kind === "paint")
    expect(paintEffect.before[0].clip).toEqual([0, 0, 300, 300]);

  // Swapping full-page backdrops across two pages keeps full-page clips on both pages,
  // even when foreground text colors also invert with the theme.
  const twoPage = (c0: string, t0: string, c1: string, t1: string) => {
    const doc = new PdfDocument(
      pdfBytes(
        [
          `${c0} rg 0 0 300 300 re f ${t0} rg BT /F 18 Tf 40 240 Td (Introduction) Tj ET`,
          `${c1} rg 0 0 300 300 re f ${t1} rg BT /F 18 Tf 40 240 Td (Conclusion) Tj ET`,
        ],
        [300, 300],
      ),
    );
    documents.push(doc);
    return { document: doc } as Build;
  };
  const swapped = changesOf(
    twoPage("0.95 0.95 0.95", "0 0 0", "0.1 0.1 0.1", "1 1 1"),
    twoPage("0.1 0.1 0.1", "1 1 1", "0.95 0.95 0.95", "0 0 0"),
    [],
  )
    .map((c) => c.effect)
    .filter((e) => e.kind === "paint");
  expect(swapped.length).toBeGreaterThanOrEqual(2);
  for (const effect of swapped)
    expect(effect.before[0].clip).toEqual([0, 0, 300, 300]);
});

it("does not synthesize replacement glyphs for simulated-bold overprints and detects bold changes", () => {
  const plain = pdf("BT /F 12 Tf 40 200 Td (Bold text) Tj ET");
  const bold = pdf(
    "BT /F 12 Tf 40 200 Td (Bold text) Tj ET\n" +
      "BT /F 12 Tf 40.25 200 Td (Bold text) Tj ET\n" +
      "BT /F 12 Tf 40.5 200 Td (Bold text) Tj ET",
  );
  expect(bold.page(0).text()).toBe("Bold text");
  expect(bold.page(0).lines.map((l) => l.text)).toEqual(["Bold text"]);
  expect(
    changesOf({ document: plain } as Build, { document: bold } as Build, []).some(
      (c) => c.effect.kind === "visual",
    ),
  ).toBe(true);
  const tinted = (rgb: string) =>
    pdf(
      `0.5 g BT /F 12 Tf 40 200 Td (Bold text) Tj ET\n` +
        `${rgb} rg BT /F 12 Tf 40.5 200 Td (Bold text) Tj ET`,
    );
  expect(
    changesOf(
      { document: tinted("1 0 0") } as Build,
      { document: tinted("0 0 1") } as Build,
      [],
    ).some((c) => c.effect.kind === "visual"),
  ).toBe(true);
});

it("does not manufacture paint diffs when unchanged text reflows over a uniform backdrop", () => {
  const make = (content: string) =>
    ({ document: pdf(`0.9 g 0 0 300 300 re f 0 g ${content}`) }) as Build;
  const before = make("BT /F 12 Tf 20 220 Td (A thing is fun) Tj ET"),
    after = make("BT /F 12 Tf 20 220 Td (A thing) Tj ET BT /F 12 Tf 20 200 Td (is fun) Tj ET");
  expect(changesOf(before, after, []).filter((c) => c.effect.kind === "paint")).toEqual([]);
});

it("does not synthesize replacement glyphs from whitespace or cropped blank runs", async () => {
  const source = await PDFDocument.create(),
    page = source.addPage([300, 300]);
  page.setCropBox(50, 50, 200, 200);
  page.drawText("A    ", { x: 38, y: 150, size: 16 });
  const cropped = new PdfDocument(await source.save());
  documents.push(cropped);
  expect(cropped.page(0).text()).toBe("");
  expect(cropped.page(0).lines).toEqual([]);

  const oblique = pdf("BT /F 1 Tf 8 8 -8 8 40 150 Tm (ONE) Tj (  ) Tj (TWO) Tj ET");
  expect(oblique.page(0).text()).not.toContain("\ufffd");
  expect(oblique.page(0).words.map((w) => w.text)).toEqual(["ONE", "TWO"]);
});

it("clusters obliquely rotated text along its baseline", () => {
  const doc = pdf("BT /F 1 Tf 8 8 -8 8 40 150 Tm (WWW) Tj ET");
  expect(doc.page(0).lines.map((line) => line.text)).toEqual(["WWW"]);
  expect(doc.page(0).search("WWW")).toHaveLength(1);
});

it("renders visible PDF annotations in page PNGs while isolating paint analysis", async () => {
  const source = await PDFDocument.create(),
    page = source.addPage([200, 200]),
    ctx = source.context;
  const ap = ctx.register(
    ctx.stream("1 0 0 rg 0 0 100 100 re f", {
      Type: "XObject",
      Subtype: "Form",
      BBox: [0, 0, 100, 100],
      Resources: {},
    }),
  );
  page.node.addAnnot(
    ctx.register(
      ctx.obj({
        Type: "Annot",
        Subtype: "Stamp",
        Rect: [50, 50, 150, 150],
        F: 4,
        AP: { N: ap },
      }),
    ),
  );
  const doc = new PdfDocument(await source.save());
  documents.push(doc);
  const rendered = doc.page(0).raster([50, 50, 150, 150], 1, false, true, false, true);
  let red = 0;
  for (let i = 0; i < rendered.pixels.length; i += 3)
    if (rendered.pixels[i] > 200 && rendered.pixels[i + 1] < 50 && rendered.pixels[i + 2] < 50)
      red++;
  expect(red).toBeGreaterThan(5000);
});

it("keeps unchanged text appearance invariant across fractional horizontal shifts", () => {
  const before = {
      document: pdf("BT /F 12 Tf 427.680 200 Td (stays, alpha) Tj ET"),
    } as Build,
    after = {
      document: pdf("BT /F 12 Tf 438.066 200 Td (stays. beta) Tj ET"),
    } as Build;
  const visual = changesOf(before, after, []).filter(
    (c) => c.effect.kind === "visual",
  );
  expect(visual).toEqual([]);
});

it("ignores fractionally translated curved paths without 1px ceil rounding drift", () => {
  const circle =
    "1 0 0 rg 100 100 m 100 110 110 120 120 120 c 130 120 140 110 140 100 c 140 90 130 80 120 80 c 110 80 100 90 100 100 c f";
  expect(
    paintChanges(
      pdf(`q 1 0 0 1 0 0 cm ${circle} Q`),
      pdf(`q 1 0 0 1 0 12.783 cm ${circle} Q`),
    ),
  ).toEqual([]);
});

it("scopes relative-movement paint frames per PDF coordinate frame", () => {
  const scene = (dyBox: number, color: string) =>
    pdf(
      `1 0 0 rg 40 240 40 20 re f 0 1 0 rg 40 ${180 + dyBox} 40 20 re f /F1 Do`,
      (ctx) => ({
        XObject: {
          F1: ctx.register(
            ctx.stream(`${color} rg 200 40 30 30 re f`, {
              Type: "XObject",
              Subtype: "Form",
              BBox: [195, 35, 235, 75],
              Resources: {},
            }),
          ),
        },
      }),
    );
  const effects = paintChanges(scene(0, "0 0 1"), scene(10, "1 1 0"));
  expect(effects).toHaveLength(2);
  expect(effects.every((e) => e.before[0].clip[2] - e.before[0].clip[0] < 100)).toBe(
    true,
  );
});

it("exports cropped vector SVGs with normalized CropBox and page rotation", async () => {
  const source = await PDFDocument.create(),
    page = source.addPage([400, 200]);
  page.setCropBox(40, 20, 320, 160);
  page.setRotation(degrees(90));
  page.drawText("Vector strip", { x: 60, y: 80, size: 14 });
  const doc = new PdfDocument(await source.save());
  documents.push(doc);
  const full = doc.page(0).svg();
  expect(full).toContain('viewBox="0 0 160 320"');
  expect(full).toContain('width="160" height="320"');
  expect(full).toContain("<path ");
  const cropped = doc.page(0).svg([10, 20, 150, 120]);
  expect(cropped).toContain('viewBox="10 20 140 100"');
  expect(cropped).toContain('width="140" height="100"');
});

it("detects visual glyph differences under duplicate ToUnicode mappings and text clip paths", () => {
  const build = (document: PdfDocument) =>
    ({
      document,
      sync: {
        pageAt: () => [],
        find: () => null,
        lineOf: () => null,
        search: () => [],
      },
      source: { file: () => [] },
    }) as unknown as Build;
  const dupToUnicode: Resources = (ctx) => ({
    Font: {
      F: {
        Type: "Font",
        Subtype: "Type1",
        BaseFont: "Helvetica",
        ToUnicode: ctx.register(
          ctx.stream(`begincmap
1 begincodespacerange
<00> <FF>
endcodespacerange
2 beginbfchar
<41> <0041>
<42> <0041>
endbfchar
endcmap`),
        ),
      },
    },
  });
  const duplicateChanges = changesOf(
    build(pdf("BT /F 16 Tf 30 200 Td (A) Tj ET", dupToUnicode)),
    build(pdf("BT /F 16 Tf 30 200 Td (B) Tj ET", dupToUnicode)),
    [],
  );
  expect(duplicateChanges.some((c) => c.effect.kind === "visual")).toBe(true);

  const clipChanges = changesOf(
    build(pdf("BT /F 16 Tf 30 200 Td (AB) Tj ET")),
    build(pdf("q 0 0 48 300 re W n BT /F 16 Tf 30 200 Td (AB) Tj ET Q")),
    [],
  );
  expect(clipChanges.some((c) => c.effect.kind === "visual")).toBe(true);
});

it("generates vector appearances for visible annotations without /AP in SVG strips", async () => {
  const make = async (annotated: boolean) => {
    const source = await PDFDocument.create(),
      page = source.addPage([200, 100]);
    page.drawText("Highlighted", { x: 20, y: 50, size: 12 });
    if (annotated) {
      const annot = source.context.obj({
        Type: "Annot",
        Subtype: "Highlight",
        Rect: [20, 46, 95, 64],
        QuadPoints: [20, 64, 95, 64, 20, 46, 95, 46],
        C: [1, 0, 0],
        F: 4,
      });
      page.node.set(
        PDFName.of("Annots"),
        source.context.obj([source.context.register(annot)]),
      );
    }
    const doc = new PdfDocument(await source.save());
    documents.push(doc);
    return doc.page(0).svg();
  };
  const plain = await make(false),
    highlighted = await make(true);
  expect(highlighted).not.toBe(plain);
  expect(highlighted).toContain('fill="#ff0000"');
});

it("keeps self-closing root SVG elements well-formed when cropping", () => {
  const doc = pdf("BT /F 12 Tf 3 Tr 40 200 Td (invisible) Tj ET");
  const cropped = doc.page(0).svg([10, 20, 150, 120]);
  expect(cropped.trim()).toMatch(/^<svg\b[^>]*\/>$/);
  expect(cropped).not.toContain("/ viewBox=");
  expect(cropped).toContain('viewBox="10 20 140 100"');
});

it("ignores sub-pixel fractional translations near 1000pt coordinates without ceil drift", () => {
  const circle =
    "1 0 0 rg 100 100 m 100 110 110 120 120 120 c 130 120 140 110 140 100 c 140 90 130 80 120 80 c 110 80 100 90 100 100 c f";
  const tall = (dy: number) => {
    const doc = new PdfDocument(
      pdfBytes([`q 1 0 0 1 0 ${dy} cm ${circle} Q`], [300, 1200]),
    );
    documents.push(doc);
    return doc;
  };
  expect(paintChanges(tall(930), tall(930.007))).toEqual([]);
});

it("detects same-bbox duplicate ToUnicode substitutions and parent Form clip changes", () => {
  const build = (document: PdfDocument) =>
    ({
      document,
      sync: {
        pageAt: () => [],
        find: () => null,
        lineOf: () => null,
        search: () => [],
      },
      source: { file: () => [] },
    }) as unknown as Build;
  const dupToUnicode: Resources = (ctx) => ({
    Font: {
      F: {
        Type: "Font",
        Subtype: "Type1",
        BaseFont: "Helvetica",
        ToUnicode: ctx.register(
          ctx.stream(`begincmap
1 begincodespacerange
<00> <FF>
endcodespacerange
4 beginbfchar
<48> <0048>
<4E> <0048>
<36> <0036>
<39> <0036>
endbfchar
endcmap`),
        ),
      },
    },
  });
  expect(
    changesOf(
      build(pdf("BT /F 36 Tf 30 200 Td (H) Tj ET", dupToUnicode)),
      build(pdf("BT /F 36 Tf 30 200 Td (N) Tj ET", dupToUnicode)),
      [],
    ).some((c) => c.effect.kind === "visual"),
  ).toBe(true);
  expect(
    changesOf(
      build(pdf("BT /F 36 Tf 30 200 Td (6) Tj ET", dupToUnicode)),
      build(pdf("BT /F 36 Tf 30 200 Td (9) Tj ET", dupToUnicode)),
      [],
    ).some((c) => c.effect.kind === "visual"),
  ).toBe(true);

  const formResources: Resources = (ctx) => ({
    XObject: {
      X: ctx.register(
        ctx.stream("BT /F 36 Tf 30 200 Td (AB) Tj ET", {
          Type: "XObject",
          Subtype: "Form",
          BBox: [0, 0, 300, 300],
          Resources: {
            Font: {
              F: { Type: "Font", Subtype: "Type1", BaseFont: "Helvetica" },
            },
          },
        }),
      ),
    },
  });
  expect(
    changesOf(
      build(pdf("q 0 0 65 300 re W n /X Do Q", formResources)),
      build(pdf("q 0 0 48 300 re W n /X Do Q", formResources)),
      [],
    ).length,
  ).toBeGreaterThan(0);
  expect(
    changesOf(
      build(pdf("q 0 0 65 300 re W n /X Do Q", formResources)),
      build(pdf("q 0 0 58 300 re W n /X Do Q", formResources)),
      [],
    ).some((c) => c.effect.kind === "visual"),
  ).toBe(true);
});

it("detects annotation-only paint changes, preserves SVG annotations after PNG rendering, and honors Link /BS borders", async () => {
  const makeHighlight = async (opts: {
    text: boolean;
    annot: boolean;
    explicitAp?: boolean;
  }) => {
    const source = await PDFDocument.create(),
      page = source.addPage([200, 200]),
      ctx = source.context;
    if (opts.text) page.drawText("Highlighted", { x: 20, y: 100, size: 12 });
    if (opts.annot) {
      const annot = ctx.obj({
        Type: "Annot",
        Subtype: "Highlight",
        Rect: [20, 96, 95, 114],
        QuadPoints: [20, 114, 95, 114, 20, 96, 95, 96],
        C: [1, 0, 0],
        F: 4,
      });
      if (opts.explicitAp) {
        annot.set(
          PDFName.of("AP"),
          ctx.obj({
            N: ctx.register(
              ctx.stream("1 0 0 rg 0 0 75 18 re f", {
                Type: "XObject",
                Subtype: "Form",
                BBox: [0, 0, 75, 18],
                Resources: {},
              }),
            ),
          }),
        );
      }
      page.node.set(PDFName.of("Annots"), ctx.obj([ctx.register(annot)]));
    }
    const doc = new PdfDocument(await source.save());
    documents.push(doc);
    return doc;
  };

  for (const text of [true, false]) {
    for (const explicitAp of [true, false]) {
      const base = await makeHighlight({ text, annot: false }),
        next = await makeHighlight({ text, annot: true, explicitAp });
      expect(paintChanges(base, next).length).toBeGreaterThan(0);
    }
  }

  // Blank page with annotation-only highlight must emit a non-null SVG strip.
  const blankAnnot = await makeHighlight({
    text: false,
    annot: true,
    explicitAp: false,
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "papilot-strip-"));
  try {
    const strip = new Strips(tmpDir).write(blankAnnot, 0, 80, 115);
    expect(strip).not.toBeNull();
    expect(fs.readFileSync(path.join(tmpDir, strip!.clean), "utf8")).toContain(
      'fill="#ff0000"',
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Rendering PNG first must not lose missing-/AP annotations in subsequent SVG output.
  const pngFirst = await makeHighlight({
    text: true,
    annot: true,
    explicitAp: false,
  });
  pngFirst.page(0).png();
  expect(pngFirst.page(0).svg()).toContain('fill="#ff0000"');

  // Link annotation with Border [0 0 0] but visible /BS width must render in SVG.
  const linkSrc = await PDFDocument.create(),
    linkPage = linkSrc.addPage([200, 200]),
    lctx = linkSrc.context;
  linkPage.node.set(
    PDFName.of("Annots"),
    lctx.obj([
      lctx.register(
        lctx.obj({
          Type: "Annot",
          Subtype: "Link",
          Rect: [50, 50, 150, 150],
          Border: [0, 0, 0],
          BS: { W: 3, S: PDFName.of("S") },
          C: [1, 0, 0],
          F: 4,
        }),
      ),
    ]),
  );
  const linkDoc = new PdfDocument(await linkSrc.save());
  documents.push(linkDoc);
  expect(linkDoc.page(0).svg()).toContain("#ff0000");
});

it("handles overlapping glyphs, fully clipped runs, moving clip windows, and stroked text parameters", () => {
  const build = (document: PdfDocument) =>
    ({
      document,
      sync: {
        pageAt: () => [],
        find: () => null,
        lineOf: () => null,
        search: () => [],
      },
      source: { file: () => [] },
    }) as unknown as Build;

  // Finding 1: overlapping unclipped H and clipped A at identical origin (both draw orders).
  const overlapResources =
    (fontName: string): Resources =>
    () => ({
      Font: {
        F: { Type: "Font", Subtype: "Type1", BaseFont: fontName },
        G: { Type: "Font", Subtype: "Type1", BaseFont: "Helvetica" },
      },
    });
  for (const stream of [
    "BT /F 36 Tf 30 200 Td (H) Tj ET q 0 0 42 300 re W n BT /G 36 Tf 30 200 Td (A) Tj ET Q",
    "q 0 0 42 300 re W n BT /G 36 Tf 30 200 Td (A) Tj ET Q BT /F 36 Tf 30 200 Td (H) Tj ET",
  ]) {
    expect(
      changesOf(
        build(pdf(stream, overlapResources("Helvetica"))),
        build(pdf(stream, overlapResources("Helvetica-Bold"))),
        [],
      ).some((c) => c.effect.kind === "visual"),
    ).toBe(true);
  }

  // Finding 2: fully clipped characters are excluded from text extraction, search, and strips.
  const clipA = pdf("q 0 0 60 300 re W n BT /F 36 Tf 30 200 Td (ABC) Tj ET Q"),
    clipB = pdf("q 0 0 60 300 re W n BT /F 36 Tf 30 200 Td (ABZ) Tj ET Q");
  expect(clipA.page(0).text().trim()).toBe("AB");
  expect(clipB.page(0).text().trim()).toBe("AB");
  expect(changesOf(build(clipA), build(clipB), [])).toEqual([]);

  const hidden = pdf("q 0 0 20 300 re W n BT /F 36 Tf 30 200 Td (ABC) Tj ET Q");
  expect(hidden.page(0).lines).toEqual([]);
  expect(hidden.page(0).search("ABC")).toEqual([]);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "papilot-clip-strip-"));
  try {
    expect(new Strips(tmpDir).write(hidden, 0, 50, 130)).toBeNull();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Finding 4: stroked text detects dash, join, cap, and miter limit changes.
  for (const [beforeStream, afterStream] of [
    [
      "q 3 w [] 0 d BT /F 36 Tf 1 Tr 30 200 Td (A) Tj ET Q",
      "q 3 w [3 3] 0 d BT /F 36 Tf 1 Tr 30 200 Td (A) Tj ET Q",
    ],
    [
      "q 3 w 0 j BT /F 36 Tf 1 Tr 30 200 Td (A) Tj ET Q",
      "q 3 w 1 j BT /F 36 Tf 1 Tr 30 200 Td (A) Tj ET Q",
    ],
    [
      "q 3 w [3 3] 0 d 0 J BT /F 36 Tf 1 Tr 30 200 Td (A) Tj ET Q",
      "q 3 w [3 3] 0 d 1 J BT /F 36 Tf 1 Tr 30 200 Td (A) Tj ET Q",
    ],
    [
      "q 3 w 1 M BT /F 36 Tf 1 Tr 30 200 Td (A) Tj ET Q",
      "q 3 w 10 M BT /F 36 Tf 1 Tr 30 200 Td (A) Tj ET Q",
    ],
  ]) {
    expect(
      changesOf(build(pdf(beforeStream)), build(pdf(afterStream)), []).some(
        (c) => c.effect.kind === "visual",
      ),
    ).toBe(true);
  }

  // Finding 6: moving a clip window within a glyph produces a visual difference.
  expect(
    changesOf(
      build(
        pdf(
          "q 0 202 55 3 re 55 0 245 300 re W n BT /F 36 Tf 30 200 Td (HELLO) Tj ET Q",
        ),
      ),
      build(
        pdf(
          "q 0 216 55 3 re 55 0 245 300 re W n BT /F 36 Tf 30 200 Td (HELLO) Tj ET Q",
        ),
      ),
      [],
    ).some((c) => c.effect.kind === "visual"),
  ).toBe(true);
});

it("renders AcroForm widgets in PNGs/paint diffs and places NoRotate annotations accurately", async () => {
  const makeCheck = async (checked: boolean) => {
    const source = await PDFDocument.create(),
      page = source.addPage([200, 200]),
      box = source.getForm().createCheckBox("approved");
    box.addToPage(page, { x: 30, y: 90, width: 24, height: 24 });
    if (checked) box.check();
    const doc = new PdfDocument(await source.save());
    documents.push(doc);
    return doc;
  };
  const unchecked = await makeCheck(false),
    checked = await makeCheck(true);
  expect(Buffer.compare(unchecked.page(0).png(), checked.page(0).png())).not.toBe(0);
  expect(paintChanges(unchecked, checked).length).toBeGreaterThan(0);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "papilot-widget-strip-"));
  try {
    expect(new Strips(tmpDir).write(checked, 0, 75, 125)).not.toBeNull();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Finding 5: NoRotate (F=20) annotations on 90/180/270 rotated pages.
  for (const rot of [90, 180, 270]) {
    const makeRot = async (withAnnot: boolean) => {
      const source = await PDFDocument.create(),
        page = source.addPage([200, 200]),
        ctx = source.context;
      page.setRotation(degrees(rot));
      if (withAnnot) {
        const ap = ctx.register(
          ctx.stream("1 0 0 rg 0 0 20 20 re f", {
            Type: "XObject",
            Subtype: "Form",
            BBox: [0, 0, 20, 20],
            Resources: {},
          }),
        );
        page.node.set(
          PDFName.of("Annots"),
          ctx.obj([
            ctx.register(
              ctx.obj({
                Type: "Annot",
                Subtype: "Square",
                Rect: [65, 80, 85, 100],
                F: 20,
                AP: { N: ap },
              }),
            ),
          ]),
        );
      }
      const doc = new PdfDocument(await source.save());
      documents.push(doc);
      return doc;
    };
    const plain = await makeRot(false),
      annotated = await makeRot(true);
    expect(paintChanges(plain, annotated).length).toBeGreaterThan(0);
    const svg = annotated.page(0).svg();
    const expectedOrigin =
      rot === 90 ? "100 85" : rot === 180 ? "135 120" : "100 155";
    expect(svg).toContain(`matrix(1 0 0 -1 ${expectedOrigin})`);
  }
});

it("preserves visible duplicates behind fully clipped text, detects fill-and-stroke and stroke-only clip changes, and ignores neighbor ink bleed", () => {
  const build = (document: PdfDocument) =>
    ({
      document,
      sync: {
        pageAt: () => [],
        find: () => null,
        lineOf: () => null,
        search: () => [],
      },
      source: { file: () => [] },
    }) as unknown as Build;

  // Finding 1: fully clipped duplicate HELLO must not suppress visible HELLO or steal its font digest.
  const dupResources =
    (fontName: string): Resources =>
    () => ({
      Font: {
        F: { Type: "Font", Subtype: "Type1", BaseFont: fontName },
        G: { Type: "Font", Subtype: "Type1", BaseFont: "Helvetica" },
      },
    });
  const dupStream =
    "q 0 0 20 300 re W n BT /G 36 Tf 30 200 Td (HELLO) Tj ET Q BT /F 36 Tf 30 200 Td (HELLO) Tj ET";
  const dupBefore = pdf(dupStream, dupResources("Helvetica")),
    dupAfter = pdf(dupStream, dupResources("Helvetica-Bold"));
  expect(dupBefore.page(0).text().trim()).toBe("HELLO");
  expect(dupAfter.page(0).text().trim()).toBe("HELLO");
  expect(
    changesOf(build(dupBefore), build(dupAfter), []).some(
      (c) => c.effect.kind === "visual",
    ),
  ).toBe(true);

  // Finding 2: fill-and-stroke (2 Tr / 6 Tr) detects dash, join, cap, miter, and dash-offset changes.
  for (const [beforeStream, afterStream] of [
    [
      "q 3 w [] 0 d BT /F 36 Tf 2 Tr 30 200 Td (A) Tj ET Q",
      "q 3 w [3 3] 0 d BT /F 36 Tf 2 Tr 30 200 Td (A) Tj ET Q",
    ],
    [
      "q 3 w 0 j BT /F 36 Tf 2 Tr 30 200 Td (A) Tj ET Q",
      "q 3 w 1 j BT /F 36 Tf 2 Tr 30 200 Td (A) Tj ET Q",
    ],
    [
      "q 3 w [3 3] 0 d 0 J BT /F 36 Tf 2 Tr 30 200 Td (A) Tj ET Q",
      "q 3 w [3 3] 0 d 1 J BT /F 36 Tf 2 Tr 30 200 Td (A) Tj ET Q",
    ],
    [
      "q 3 w 1 M BT /F 36 Tf 2 Tr 30 200 Td (A) Tj ET Q",
      "q 3 w 10 M BT /F 36 Tf 2 Tr 30 200 Td (A) Tj ET Q",
    ],
    [
      "q 3 w [3 3] 0 d BT /F 36 Tf 2 Tr 30 200 Td (A) Tj ET Q",
      "q 3 w [3 3] 2 d BT /F 36 Tf 2 Tr 30 200 Td (A) Tj ET Q",
    ],
    [
      "q 3 w [] 0 d BT /F 36 Tf 6 Tr 30 200 Td (A) Tj ET Q",
      "q 3 w [3 3] 0 d BT /F 36 Tf 6 Tr 30 200 Td (A) Tj ET Q",
    ],
  ]) {
    expect(
      changesOf(build(pdf(beforeStream)), build(pdf(afterStream)), []).some(
        (c) => c.effect.kind === "visual",
      ),
    ).toBe(true);
  }

  // Finding 3: visible clipped stroke-only fragment outside unstroked glyph bounds is preserved.
  expect(
    changesOf(
      build(pdf("q 0 0 31 300 re W n 10 w 1 0 0 RG BT /F 36 Tf 1 Tr 30 200 Td (H) Tj ET Q")),
      build(pdf("q 0 0 31 300 re W n 10 w 0 0 1 RG BT /F 36 Tf 1 Tr 30 200 Td (H) Tj ET Q")),
      [],
    ).some((c) => c.effect.kind === "visual"),
  ).toBe(true);

  // Finding 4: neighboring A ink does not resurrect fully clipped V/Y.
  const av = pdf("q 0 0 38 203 re W n BT /F 12 Tf 30 200 Td (AV) Tj ET Q"),
    ay = pdf("q 0 0 38 203 re W n BT /F 12 Tf 30 200 Td (AY) Tj ET Q");
  expect(av.page(0).text().trim()).toBe("A");
  expect(ay.page(0).text().trim()).toBe("A");
  expect(changesOf(build(av), build(ay), [])).toEqual([]);

  // Round 11 Finding 1: changing only a fully clipped duplicate's font produces no diff.
  const hiddenFontBefore = pdf(dupStream, () => ({
      Font: {
        F: { Type: "Font", Subtype: "Type1", BaseFont: "Helvetica" },
        G: { Type: "Font", Subtype: "Type1", BaseFont: "Helvetica" },
      },
    })),
    hiddenFontAfter = pdf(dupStream, () => ({
      Font: {
        F: { Type: "Font", Subtype: "Type1", BaseFont: "Helvetica" },
        G: { Type: "Font", Subtype: "Type1", BaseFont: "Helvetica-Bold" },
      },
    }));
  expect(changesOf(build(hiddenFontBefore), build(hiddenFontAfter), [])).toEqual([]);

  // Round 11 Finding 2: partially clipped duplicate does not suppress remaining visible characters.
  const partialDup = pdf(
    "q 0 0 45 300 re W n BT /F 36 Tf 30 200 Td (HELLO) Tj ET Q BT /F 36 Tf 30 200 Td (HELLO) Tj ET",
  );
  expect(partialDup.page(0).text().trim()).toBe("HELLO");
  expect(partialDup.page(0).search("HELLO")).toHaveLength(1);

  // Round 11 Finding 3: kerned or stroked neighbor ink does not resurrect clipped characters.
  const kernAV = pdf("q 0 0 38 203 re W n BT /F 12 Tf 30 200 Td [(A) 50 (V)] TJ ET Q"),
    kernAY = pdf("q 0 0 38 203 re W n BT /F 12 Tf 30 200 Td [(A) 50 (Y)] TJ ET Q");
  expect(kernAV.page(0).text().trim()).toBe("A");
  expect(kernAY.page(0).text().trim()).toBe("A");
  expect(changesOf(build(kernAV), build(kernAY), [])).toEqual([]);

  const strokeAV = pdf("q 0 0 37 203 re W n 1 w BT /F 12 Tf 2 Tr 30 200 Td (AV) Tj ET Q"),
    strokeAY = pdf("q 0 0 37 203 re W n 1 w BT /F 12 Tf 2 Tr 30 200 Td (AY) Tj ET Q");
  expect(strokeAV.page(0).text().trim()).toBe("A");
  expect(strokeAY.page(0).text().trim()).toBe("A");
  expect(changesOf(build(strokeAV), build(strokeAY), [])).toEqual([]);

  // Round 11 Finding 4: clipped stroke fragment outside unstroked glyph crop is detected.
  expect(
    changesOf(
      build(pdf("q 0 0 28 300 re W n 12 w 1 0 0 RG BT /F 36 Tf 1 Tr 30 200 Td (H) Tj ET Q")),
      build(pdf("q 0 0 28 300 re W n 12 w 0 0 1 RG BT /F 36 Tf 1 Tr 30 200 Td (H) Tj ET Q")),
      [],
    ).some((c) => c.effect.kind === "visual"),
  ).toBe(true);

  // Round 11 Finding 5: clipped mitered stroke tip extending past strokeWidth/2 is detected.
  expect(
    changesOf(
      build(pdf("q 0 0 300 193 re W n 10 w 1 0 0 RG BT /F 36 Tf 1 Tr 30 200 Td (V) Tj ET Q")),
      build(pdf("q 0 0 300 193 re W n 10 w 0 0 1 RG BT /F 36 Tf 1 Tr 30 200 Td (V) Tj ET Q")),
      [],
    ).some((c) => c.effect.kind === "visual"),
  ).toBe(true);
});

it("keeps shared annotation appearance streams independent when counter-rotating NoRotate SVGs", async () => {
  const make = async (rot: number, shared: boolean) => {
    const source = await PDFDocument.create(),
      page = source.addPage([200, 200]),
      ctx = source.context;
    page.setRotation(degrees(rot));
    const mkAp = () =>
      ctx.register(
        ctx.stream("1 0 0 rg 0 8 32 8 re f 0 0 1 rg 0 0 32 8 re f", {
          Type: "XObject",
          Subtype: "Form",
          BBox: [0, 0, 32, 16],
          Resources: {},
        }),
      );
    const ap1 = mkAp(),
      ap2 = shared ? ap1 : mkAp(),
      ap3 = shared ? ap1 : mkAp();
    page.node.set(
      PDFName.of("Annots"),
      ctx.obj([
        ctx.register(ctx.obj({ Type: "Annot", Subtype: "Square", Rect: [65, 84, 97, 100], F: 20, AP: { N: ap1 } })),
        ctx.register(ctx.obj({ Type: "Annot", Subtype: "Square", Rect: [120, 124, 152, 140], F: 20, AP: { N: ap2 } })),
        ctx.register(ctx.obj({ Type: "Annot", Subtype: "Square", Rect: [10, 10, 42, 26], F: 4, AP: { N: ap3 } })),
      ]),
    );
    const doc = new PdfDocument(await source.save());
    documents.push(doc);
    return doc.page(0).svg();
  };
  for (const rot of [90, 180, 270]) {
    const sharedSvg = await make(rot, true),
      separateSvg = await make(rot, false);
    expect(sharedSvg).toContain("#ff0000");
    expect(sharedSvg).toContain("#0000ff");
    expect(sharedSvg).toBe(separateSvg);
  }
});

it("handles multi-duplicate clips, complementary clips, triangular clips, narrow fragments, hairlines, and NoRotate matrix/stacking", async () => {
  const build = (document: PdfDocument) =>
    ({
      document,
      sync: {
        pageAt: () => [],
        find: () => null,
        lineOf: () => null,
        search: () => [],
      },
      source: { file: () => [] },
    }) as unknown as Build;

  // Finding 1: two fully clipped duplicates do not suppress a visible third copy.
  const triple = (color: string) =>
    pdf(
      `q 0 0 20 300 re W n BT /F 36 Tf 30 200 Td (HELLO) Tj ET Q
q 0 0 20 300 re W n BT /F 36 Tf 30 200 Td (HELLO) Tj ET Q
${color} rg BT /F 36 Tf 30 200 Td (HELLO) Tj ET`,
    );
  const t1 = triple("1 0 0"),
    t2 = triple("0 0 1");
  expect(t1.page(0).text().trim()).toBe("HELLO");
  expect(t1.page(0).search("HELLO")).toHaveLength(1);
  expect(
    changesOf(build(t1), build(t2), []).some((c) => c.effect.kind === "visual"),
  ).toBe(true);

  // Finding 2: complementary clips merge split characters without duplicating text.
  const split = pdf(
    "q 0 0 73 300 re W n BT /F 36 Tf 30 200 Td (HELLO) Tj ET Q q 73 0 227 300 re W n BT /F 36 Tf 30 200 Td (HELLO) Tj ET Q",
  );
  const whole = pdf("BT /F 36 Tf 30 200 Td (HELLO) Tj ET");
  expect(split.page(0).text().trim()).toBe("HELLO");
  expect(split.page(0).search("HELLO")).toHaveLength(1);
  expect(
    changesOf(build(split), build(whole), []).filter(
      (c) => c.effect.kind !== "visual",
    ),
  ).toEqual([]);
  expect(changesOf(build(split), build(split), [])).toEqual([]);

  // Finding 3: triangular clip excludes text outside the triangle.
  const triA = pdf(
      "q 0 0 m 300 0 l 300 300 l 0 0 l h W n BT /F 36 Tf 30 200 Td (HELLO) Tj ET Q",
    ),
    triB = pdf(
      "q 0 0 m 300 0 l 300 300 l 0 0 l h W n BT /F 36 Tf 30 200 Td (WORLD) Tj ET Q",
    );
  expect(triA.page(0).text().trim()).toBe("");
  expect(changesOf(build(triA), build(triB), [])).toEqual([]);

  // Finding 4: narrow 1pt clipped fragment of a 200pt glyph is preserved.
  expect(
    changesOf(
      build(pdf("q 51 0 1 300 re W n 1 0 0 rg BT /F 200 Tf 30 80 Td (H) Tj ET Q")),
      build(pdf("q 51 0 1 300 re W n 0 0 1 rg BT /F 200 Tf 30 80 Td (H) Tj ET Q")),
      [],
    ).some((c) => c.effect.kind === "visual"),
  ).toBe(true);

  // Finding 5: clipped zero-width hairline stroke is preserved.
  expect(
    changesOf(
      build(pdf("q 0 0 45 300 re W n 0 w 1 0 0 RG BT /F 36 Tf 1 Tr 30 200 Td (H) Tj ET Q")),
      build(pdf("q 0 0 45 300 re W n 0 w 0 0 1 RG BT /F 36 Tf 1 Tr 30 200 Td (H) Tj ET Q")),
      [],
    ).some((c) => c.effect.kind === "visual"),
  ).toBe(true);

  // Finding 6: NoRotate annotation with non-identity /AP /Matrix renders inside its clip box.
  for (const mat of [
    [0, 1, -1, 0, 16, 0],
    [1, 0, 0, -1, 0, 16],
  ]) {
    const src = await PDFDocument.create(),
      pg = src.addPage([200, 200]),
      ctx = src.context;
    pg.setRotation(degrees(90));
    const ap = ctx.register(
      ctx.stream("1 0 0 rg 0 8 32 8 re f 0 0 1 rg 0 0 32 8 re f", {
        Type: "XObject",
        Subtype: "Form",
        BBox: [0, 0, 32, 16],
        Matrix: mat,
        Resources: {},
      }),
    );
    pg.node.set(
      PDFName.of("Annots"),
      ctx.obj([
        ctx.register(
          ctx.obj({
            Type: "Annot",
            Subtype: "Square",
            Rect: [65, 84, 97, 100],
            F: 20,
            AP: { N: ap },
          }),
        ),
      ]),
    );
    const doc = new PdfDocument(await src.save());
    documents.push(doc);
    const svg = doc.page(0).svg();
    expect(svg).toContain("#ff0000");
    expect(svg).toContain("#0000ff");
    expect(svg).toContain("M100,81 L132,81 L132,65 L100,65 Z");
    // Ensure the inner /AP clip path also lands inside [100..132, 65..81], not outside it.
    expect(svg).not.toContain("L84,49");
    expect(svg).not.toContain("L132,97");
  }

  // Finding 7: NoRotate annotation drawn after an ordinary annotation stays on top in SVG order.
  const stackSrc = await PDFDocument.create(),
    stackPg = stackSrc.addPage([200, 200]),
    sctx = stackSrc.context;
  stackPg.setRotation(degrees(90));
  const greenAp = sctx.register(
      sctx.stream("0 1 0 rg 0 0 32 16 re f", {
        Type: "XObject",
        Subtype: "Form",
        BBox: [0, 0, 32, 16],
        Resources: {},
      }),
    ),
    redAp = sctx.register(
      sctx.stream("1 0 0 rg 0 0 32 16 re f", {
        Type: "XObject",
        Subtype: "Form",
        BBox: [0, 0, 32, 16],
        Resources: {},
      }),
    );
  stackPg.node.set(
    PDFName.of("Annots"),
    sctx.obj([
      sctx.register(
        sctx.obj({
          Type: "Annot",
          Subtype: "Square",
          Rect: [65, 100, 81, 132],
          F: 4,
          AP: { N: greenAp },
        }),
      ),
      sctx.register(
        sctx.obj({
          Type: "Annot",
          Subtype: "Square",
          Rect: [65, 84, 97, 100],
          F: 20,
          AP: { N: redAp },
        }),
      ),
    ]),
  );
  const stackDoc = new PdfDocument(await stackSrc.save());
  documents.push(stackDoc);
  const stackSvg = stackDoc.page(0).svg();
  expect(stackSvg.indexOf("#00ff00")).toBeGreaterThan(-1);
  expect(stackSvg.indexOf("#ff0000")).toBeGreaterThan(stackSvg.indexOf("#00ff00"));
});

it("keeps merged clipped appearances bounded, distinguishes clip height, preserves reading order and spaces, handles intervening text, and rewrites direct NoRotate annotations", async () => {
  const build = (document: PdfDocument) =>
    ({
      document,
      sync: {
        pageAt: () => [],
        find: () => null,
        lineOf: () => null,
        search: () => [],
      },
      source: { file: () => [] },
    }) as unknown as Build;

  // Finding 1: 18 consecutive 1pt-wide clipped copies must keep appearance bounded.
  const slices = (lastColor: string) =>
    pdf(
      Array.from(
        { length: 18 },
        (_, i) =>
          `q ${45 + i} 0 1 300 re W n ${i === 17 ? lastColor : "0 0 0"} rg BT /F 200 Tf 30 80 Td (H) Tj ET Q`,
      ).join("\n"),
    );
  const sliceBlack = slices("0 0 0"),
    sliceRed = slices("1 0 0");
  expect(sliceBlack.page(0).lines.map((l) => l.text)).toEqual(["H"]);
  expect(
    sliceBlack.page(0).lines[0].chars[0].appearance!.length,
  ).toBeLessThanOrEqual(128);
  expect(changesOf(build(sliceBlack), build(sliceRed), []).length).toBeGreaterThan(
    0,
  );

  // Finding 2: changing a clipped glyph's physical height must be detected even
  // when adaptive vertical sampling produces the same sample count.
  const h60 = pdf("q 51 80 10 60 re W n BT /F 200 Tf 30 80 Td (H) Tj ET Q"),
    h120 = pdf("q 51 80 10 120 re W n BT /F 200 Tf 30 80 Td (H) Tj ET Q"),
    h60Moved = pdf("q 66 100 10 60 re W n BT /F 200 Tf 45 100 Td (H) Tj ET Q");
  expect(changesOf(build(h60), build(h120), []).length).toBeGreaterThan(0);
  expect(h60.page(0).lines[0].chars[0].appearance).toBe(
    h60Moved.page(0).lines[0].chars[0].appearance,
  );

  // Finding 3: right-hand clipped copy before complete copy and reversed
  // complementary clips must preserve reading order and searchability.
  const rightThenFull = pdf(
      "q 73 0 227 300 re W n BT /F 36 Tf 30 200 Td (HELLO) Tj ET Q\n" +
        "BT /F 36 Tf 30 200 Td (HELLO) Tj ET",
    ),
    reversedSplit = pdf(
      "q 73 0 227 300 re W n BT /F 36 Tf 30 200 Td (HELLO) Tj ET Q\n" +
        "q 0 0 73 300 re W n BT /F 36 Tf 30 200 Td (HELLO) Tj ET Q",
    );
  for (const doc of [rightThenFull, reversedSplit]) {
    expect(doc.page(0).lines.map((l) => l.text)).toEqual(["HELLO"]);
    expect(doc.page(0).search("HELLO")).toHaveLength(1);
  }

  // Finding 4: partial clipped copy before complete phrase must not duplicate whitespace.
  const partialPhrase = pdf(
    "q 0 0 150 300 re W n BT /F 24 Tf 30 200 Td (HELLO WORLD) Tj ET Q\n" +
      "BT /F 24 Tf 30 200 Td (HELLO WORLD) Tj ET",
  );
  expect(partialPhrase.page(0).lines.map((l) => l.text)).toEqual(["HELLO WORLD"]);
  expect(partialPhrase.page(0).words.map((w) => w.text)).toEqual([
    "HELLO",
    "WORLD",
  ]);

  // Finding 5: direct NoRotate annotation dicts inside direct or indirect /Annots arrays.
  for (const indirectArray of [false, true]) {
    const src = await PDFDocument.create(),
      pg = src.addPage([200, 200]),
      ctx = src.context;
    pg.setRotation(degrees(90));
    const ap = ctx.register(
      ctx.stream("1 0 0 rg 0 0 32 16 re f", {
        Type: "XObject",
        Subtype: "Form",
        BBox: [0, 0, 32, 16],
        Resources: {},
      }),
    );
    const annots = ctx.obj([
      ctx.obj({
        Type: "Annot",
        Subtype: "Square",
        Rect: [65, 84, 97, 100],
        F: 20,
        AP: { N: ap },
      }),
    ]);
    pg.node.set(
      PDFName.of("Annots"),
      indirectArray ? ctx.register(annots) : annots,
    );
    const doc = new PdfDocument(await src.save());
    documents.push(doc);
    const svg = doc.page(0).svg();
    expect(svg).toContain("#ff0000");
    expect(svg).toContain("M100,81 L132,81 L132,65 L100,65 Z");
    expect(svg).not.toContain("M84,97");
  }

  // Finding 6: unrelated intervening text must not let a fully clipped copy
  // suppress a later visible duplicate.
  const intervening = (color: string) =>
    pdf(
      "q 0 0 20 300 re W n BT /F 36 Tf 30 200 Td (HELLO) Tj ET Q\n" +
        "BT /F 36 Tf 30 100 Td (A) Tj ET\n" +
        `${color} rg BT /F 36 Tf 30 200 Td (HELLO) Tj ET`,
    );
  const interRed = intervening("1 0 0"),
    interBlue = intervening("0 0 1");
  expect(interRed.page(0).lines.map((l) => l.text)).toEqual(["A", "HELLO"]);
  expect(interRed.page(0).search("HELLO")).toHaveLength(1);
  expect(changesOf(build(interRed), build(interBlue), []).length).toBeGreaterThan(
    0,
  );

  // Round 14 #1: recovered unclipped duplicate behind a fully clipped copy must
  // still merge with its unclipped twin rather than duplicating text.
  const clippedTwin = pdf(
    "q 0 0 20 300 re W n BT /F 36 Tf 30 200 Td (HELLO) Tj ET Q\n" +
      "BT /F 36 Tf 30 200 Td (HELLO) Tj ET\n" +
      "BT /F 36 Tf 30 200 Td (HELLO) Tj ET",
  );
  const plainTwin = pdf(
    "BT /F 36 Tf 30 200 Td (HELLO) Tj ET\nBT /F 36 Tf 30 200 Td (HELLO) Tj ET",
  );
  expect(clippedTwin.page(0).lines.map((l) => l.text)).toEqual(["HELLO"]);
  expect(clippedTwin.page(0).search("HELLO")).toHaveLength(1);
  expect(changesOf(build(plainTwin), build(clippedTwin), [])).toEqual([]);

  // Round 14 #2: displaced clipped overprint with identical glyph digest must
  // record its relative displacement so visual changes are detected.
  const alignedOverprint = pdf(
      "BT /F 36 Tf 30 200 Td (HELLO) Tj ET\n" +
        "q 0 0 80 300 re W n BT /F 36 Tf 30 200 Td (HELLO) Tj ET Q",
    ),
    shiftedOverprint = pdf(
      "BT /F 36 Tf 30 200 Td (HELLO) Tj ET\n" +
        "q 0 0 80 300 re W n BT /F 36 Tf 30.4 200 Td (HELLO) Tj ET Q",
    );
  expect(
    changesOf(build(alignedOverprint), build(shiftedOverprint), []).length,
  ).toBeGreaterThan(0);

  // Round 14 #3: fractional translation of a half-point clipped glyph keeps
  // its appearance hash invariant so attribution survives reflow.
  const fracRed = pdf(
      "q 51 80 10.5 60 re W n 1 0 0 rg BT /F 200 Tf 30 80 Td (H) Tj ET Q",
    ),
    fracRedMoved = pdf(
      "q 51.3 80 10.5 60 re W n 1 0 0 rg BT /F 200 Tf 30.3 80 Td (H) Tj ET Q",
    );
  expect(fracRed.page(0).lines[0].chars[0].appearance).toBe(
    fracRedMoved.page(0).lines[0].chars[0].appearance,
  );

  // Round 15 #1: 0.2pt clip height change (70.4 vs 70.6) must still produce a diff.
  const h704 = pdf("q 40 80 130 70.4 re W n BT /F 200 Tf 30 80 Td (H) Tj ET Q"),
    h706 = pdf("q 40 80 130 70.6 re W n BT /F 200 Tf 30 80 Td (H) Tj ET Q");
  expect(changesOf(build(h704), build(h706), []).length).toBeGreaterThan(0);

  // Round 15 #2: boundary displacement (0.255pt) survives fractional reflow in shownBy.
  const dispOld = pdf(
      "BT /F 36 Tf 30 200 Td (HELLO) Tj ET\n" +
        "q 0 0 80 300 re W n BT /F 36 Tf 30.255 200 Td (HELLO) Tj ET Q",
    ),
    dispRed = pdf(
      "BT /F 36 Tf 30 200 Td (HELLO) Tj ET\n" +
        "q 0 0 80 300 re W n 1 0 0 rg BT /F 36 Tf 30.255 200 Td (HELLO) Tj ET Q",
    ),
    dispRedMoved = pdf(
      "BT /F 36 Tf 30.3 200 Td (HELLO) Tj ET\n" +
        "q 0.3 0 80 300 re W n 1 0 0 rg BT /F 36 Tf 30.555 200 Td (HELLO) Tj ET Q",
    ),
    dispOldBuild = build(dispOld),
    dispRedBuild = build(dispRed),
    dispRedMovedBuild = build(dispRedMoved),
    dispEffects = changesOf(dispOldBuild, dispRedMovedBuild, []).map(
      (c) => c.effect,
    );
  expect(dispEffects.length).toBeGreaterThan(0);
  expect(
    shownBy(dispOldBuild, dispRedBuild, dispEffects, dispRedMovedBuild),
  ).toEqual(dispEffects.map(() => true));

  // Round 15 #3: 0.5pt simulated-bold duplicate behind a fully clipped copy
  // merges without duplicating searchable text or inventing an insertion.
  const boldPlain = pdf(
      "BT /F 36 Tf 30 200 Td (HELLO) Tj ET\n" +
        "BT /F 36 Tf 30.5 200 Td (HELLO) Tj ET",
    ),
    boldClipped = pdf(
      "q 0 0 20 300 re W n BT /F 36 Tf 30 200 Td (HELLO) Tj ET Q\n" +
        "BT /F 36 Tf 30 200 Td (HELLO) Tj ET\n" +
        "BT /F 36 Tf 30.5 200 Td (HELLO) Tj ET",
    );
  expect(boldClipped.page(0).lines.map((l) => l.text)).toEqual(["HELLO"]);
  expect(boldClipped.page(0).search("HELLO")).toHaveLength(1);
  expect(changesOf(build(boldPlain), build(boldClipped), [])).toEqual([]);

  // Round 16 #1: exact origin-relative clip geometry distinguishes 0.8pt even-odd
  // cutout bands and 0.04pt height changes (70.48 vs 70.52).
  const eoBase = pdf(
      "q 40 80 130 120 re W* n BT /F 200 Tf 30 80 Td (H) Tj ET Q",
    ),
    eoCut = pdf(
      "q 40 80 130 120 re 45 149.6 110 0.8 re W* n BT /F 200 Tf 30 80 Td (H) Tj ET Q",
    );
  expect(changesOf(build(eoBase), build(eoCut), []).length).toBeGreaterThan(0);
  const h7048 = pdf(
      "q 40 80 130 70.48 re W n BT /F 200 Tf 30 80 Td (H) Tj ET Q",
    ),
    h7052 = pdf("q 40 80 130 70.52 re W n BT /F 200 Tf 30 80 Td (H) Tj ET Q");
  expect(changesOf(build(h7048), build(h7052), []).length).toBeGreaterThan(0);

  // Round 16 #2: stationary nearby rule must not break shownBy reflow attribution.
  const rule = "0 195 65 1 re f\n",
    ruleOld = build(
      pdf(
        rule +
          "BT /F 36 Tf 30 200 Td (HELLO) Tj ET\n" +
          "q 0 0 80 300 re W n BT /F 36 Tf 30.255 200 Td (HELLO) Tj ET Q",
      ),
    ),
    ruleRed = build(
      pdf(
        rule +
          "BT /F 36 Tf 30 200 Td (HELLO) Tj ET\n" +
          "q 0 0 80 300 re W n 1 0 0 rg BT /F 36 Tf 30.255 200 Td (HELLO) Tj ET Q",
      ),
    ),
    ruleMoved = build(
      pdf(
        rule +
          "BT /F 36 Tf 30.6 200 Td (HELLO) Tj ET\n" +
          "q 0.6 0 80 300 re W n 1 0 0 rg BT /F 36 Tf 30.855 200 Td (HELLO) Tj ET Q",
      ),
    ),
    ruleEffects = changesOf(ruleOld, ruleMoved, []).map((c) => c.effect);
  expect(ruleEffects.length).toBeGreaterThan(0);
  expect(shownBy(ruleOld, ruleRed, ruleEffects, ruleMoved)).toEqual(
    ruleEffects.map(() => true),
  );

  // Round 16 #3: whole-run matching prevents mid-word splits at tolerance boundaries.
  const smallPlain = pdf(
      "BT /F 9 Tf 30 200 Td (HELLO) Tj ET\nBT /F 9 Tf 30.9 200 Td (HELLO) Tj ET",
    ),
    smallClipped = pdf(
      "q 0 0 20 300 re W n BT /F 9 Tf 30 200 Td (HELLO) Tj ET Q\n" +
        "BT /F 9 Tf 30 200 Td (HELLO) Tj ET\n" +
        "BT /F 9 Tf 30.9 200 Td (HELLO) Tj ET",
    );
  expect(smallClipped.page(0).lines.map((l) => l.text)).toEqual(["HELLO"]);
  expect(smallClipped.page(0).search("HELLO")).toHaveLength(1);
  expect(changesOf(build(smallPlain), build(smallClipped), [])).toEqual([]);

  // Round 17 #1: distinct clipped copies whose unclipped rects overlap must not
  // merge atomically when their origins are far apart.
  const twoClipped = pdf(
    "q 30 0 61 300 re W n BT /F 18 Tf 30 200 Td (HELLO WORLD AGAIN) Tj ET Q\n" +
      "q 100 0 61 300 re W n BT /F 18 Tf 100 200 Td (HELLO WORLD AGAIN) Tj ET Q",
  );
  expect(twoClipped.page(0).search("HELLO")).toHaveLength(2);
  expect(twoClipped.page(0).words.map((w) => w.text)).toEqual(["HELLO", "HELLO"]);

  // Round 17 #2: alpha-aware textRaster distinguishes 50% white from opaque white
  // on a black background inside shownBy.
  const gsRes: Resources = (ctx) => ({
    ExtGState: ctx.obj({ Half: ctx.obj({ ca: 0.5 }) }),
  });
  const bg = "0 0 0 rg 0 0 300 300 re f\n",
    redOnBlack = build(
      pdf(bg + "1 0 0 rg BT /F 36 Tf 30 200 Td (HELLO) Tj ET", gsRes),
    ),
    halfWhiteOnBlack = build(
      pdf(bg + "/Half gs 1 1 1 rg BT /F 36 Tf 30 200 Td (HELLO) Tj ET", gsRes),
    ),
    fullWhiteOnBlack = build(
      pdf(bg + "1 1 1 rg BT /F 36 Tf 30 200 Td (HELLO) Tj ET", gsRes),
    ),
    whiteEffects = changesOf(redOnBlack, fullWhiteOnBlack, []).map(
      (c) => c.effect,
    );
  expect(whiteEffects.length).toBeGreaterThan(0);
  expect(
    shownBy(redOnBlack, halfWhiteOnBlack, whiteEffects, fullWhiteOnBlack),
  ).toEqual(whiteEffects.map(() => false));

  // Round 17 #3: non-rectangular clip strictly containing a glyph leaves the
  // glyph unclipped so fractional reflow near a stationary rule emits no diff.
  const triRuleA = build(
      pdf(
        "0 195 50 1 re f\n" +
          "q 0 0 m 290 0 l 0 300 l h W n BT /F 36 Tf 30 200 Td (H) Tj ET Q",
      ),
    ),
    triRuleB = build(
      pdf(
        "0 195 50 1 re f\n" +
          "q 0 0 m 290 0 l 0 300 l h W n BT /F 36 Tf 30.6 200 Td (H) Tj ET Q",
      ),
    );
  expect(changesOf(triRuleA, triRuleB, [])).toEqual([]);

  // Round 18 #1: simulated-bold duplicate starting with a narrow glyph ('i')
  // merges atomically without duplicating text.
  const narrowPlain = pdf(
      "BT /F 9 Tf 30 200 Td (input) Tj ET\nBT /F 9 Tf 31 200 Td (input) Tj ET",
    ),
    narrowClipped = pdf(
      "q 0 0 20 300 re W n BT /F 9 Tf 30 200 Td (input) Tj ET Q\n" +
        "BT /F 9 Tf 30 200 Td (input) Tj ET\n" +
        "BT /F 9 Tf 31 200 Td (input) Tj ET",
    );
  expect(narrowClipped.page(0).lines.map((l) => l.text)).toEqual(["input"]);
  expect(narrowClipped.page(0).search("input")).toHaveLength(1);
  expect(changesOf(build(narrowPlain), build(narrowClipped), [])).toEqual([]);

  // Round 18 #2: implicitly closed non-rectangular clip (without `h`) keeps
  // enclosed text searchable and detects color changes.
  const openTriRed = pdf(
      "q 0 0 m 290 0 l 0 300 l W n 1 0 0 rg BT /F 36 Tf 30 200 Td (H) Tj ET Q",
    ),
    openTriBlue = pdf(
      "q 0 0 m 290 0 l 0 300 l W n 0 0 1 rg BT /F 36 Tf 30 200 Td (H) Tj ET Q",
    );
  expect(openTriRed.page(0).search("H")).toHaveLength(1);
  expect(
    changesOf(build(openTriRed), build(openTriBlue), []).length,
  ).toBeGreaterThan(0);

  // Round 19 #1: adjacent disjointly clipped glyphs whose unclipped runs overlap
  // must remain distinct rather than merging atomically.
  const adjacentClipped = pdf(
    "q 30 0 4 300 re W n BT /F 20 Tf 30 200 Td (in) Tj ET Q\n" +
      "q 34 0 4 300 re W n BT /F 20 Tf 34 200 Td (in) Tj ET Q",
  );
  expect(adjacentClipped.page(0).lines.map((l) => l.text)).toEqual(["ii"]);
  expect(adjacentClipped.page(0).search("i")).toHaveLength(2);

  // Round 20 #1: complementary clips of a simulated-bold twin reassemble before
  // merging with the unclipped copy so the word is never duplicated.
  const splitBoldPlain = pdf(
      "BT /F 9 Tf 31 200 Td (input) Tj ET\nBT /F 9 Tf 30 200 Td (input) Tj ET",
    ),
    splitBoldClipped = pdf(
      "BT /F 9 Tf 31 200 Td (input) Tj ET\n" +
        "q 0 0 31.8 300 re W n BT /F 9 Tf 30 200 Td (input) Tj ET Q\n" +
        "q 31.8 0 268.2 300 re W n BT /F 9 Tf 30 200 Td (input) Tj ET Q",
    );
  expect(splitBoldClipped.page(0).lines.map((l) => l.text)).toEqual(["input"]);
  expect(splitBoldClipped.page(0).search("input")).toHaveLength(1);
  expect(
    changesOf(build(splitBoldPlain), build(splitBoldClipped), []).filter(
      (c) => c.effect.kind !== "visual",
    ),
  ).toEqual([]);
  expect(
    changesOf(build(splitBoldClipped), build(splitBoldClipped), []),
  ).toEqual([]);

  // Round 21 #1: paint order is preserved when same-origin and displaced
  // overprints interleave (ABC vs ACB).
  const opA = "BT /F 36 Tf 30 200 Td (H) Tj ET",
    opB = "q 0 0 1 rg BT /F 36 Tf 30.5 200 Td (H) Tj ET Q",
    opC = "q 0 0 45 300 re W n 1 0 0 rg BT /F 36 Tf 30 200 Td (H) Tj ET Q",
    orderABC = pdf(`${opA}\n${opB}\n${opC}`),
    orderACB = pdf(`${opA}\n${opC}\n${opB}`);
  expect(changesOf(build(orderABC), build(orderACB), []).length).toBeGreaterThan(
    0,
  );

  // Round 21 #2: incomplete same-origin matches with slightly tracked chars
  // defer to the displaced pass instead of duplicating glyphs.
  const trackedPlain = pdf("BT /F 9 Tf 30 200 Td (ABC) Tj ET"),
    trackedOver = pdf(
      "BT /F 9 Tf 30 200 Td (ABC) Tj ET\n" +
        "q 0 0 40 300 re W n BT /F 9 Tf 30 200 Td 0.02 Tc (AB) Tj ET Q",
    );
  expect(trackedOver.page(0).lines.map((l) => l.text)).toEqual(["ABC"]);
  expect(trackedOver.page(0).search("ABC")).toHaveLength(1);
  expect(
    changesOf(build(trackedPlain), build(trackedOver), []).filter(
      (c) => c.effect.kind !== "visual",
    ),
  ).toEqual([]);

  // Round 22 #1: repeated translucent overprint increases opacity and produces
  // a visual change.
  const halfOp =
      "q /Half gs 0 0 45 300 re W n 1 0 0 rg BT /F 36 Tf 30 200 Td (H) Tj ET Q",
    halfOnce = pdf(`BT /F 36 Tf 30 200 Td (H) Tj ET\n${halfOp}`, gsRes),
    halfTwice = pdf(
      `BT /F 36 Tf 30 200 Td (H) Tj ET\n${halfOp}\n${halfOp}`,
      gsRes,
    );
  expect(changesOf(build(halfOnce), build(halfTwice), []).length).toBeGreaterThan(
    0,
  );

  // Round 22 #2: shorter clipped prefix `(i)` + longer same-origin clipped
  // complement `(input)` reassemble before merging with displaced `(input)`.
  const extBase = pdf(
      "BT /F 9 Tf 31 200 Td (input) Tj ET\n" +
        "q 0 0 31 300 re W n BT /F 9 Tf 30 200 Td (input) Tj ET Q\n" +
        "q 31 0 250 300 re W n BT /F 9 Tf 30 200 Td (input) Tj ET Q",
    ),
    extShort = pdf(
      "BT /F 9 Tf 31 200 Td (input) Tj ET\n" +
        "q 0 0 31 300 re W n BT /F 9 Tf 30 200 Td (i) Tj ET Q\n" +
        "q 31 0 250 300 re W n BT /F 9 Tf 30 200 Td (input) Tj ET Q",
    );
  expect(extShort.page(0).lines.map((l) => l.text)).toEqual(["input"]);
  expect(extShort.page(0).search("input")).toHaveLength(1);
  expect(changesOf(build(extBase), build(extShort), [])).toEqual([]);

  // Round 23 #1: clipped-out glyphs must not trigger same-origin merging and
  // pull visible trailing glyphs ahead of an intervening run.
  const courierDoc = (tail: string) => {
      const doc = new PdfDocument(
        pdfBytes(
          [
            "BT /F 20 Tf 30 200 Td (process) Tj ET\n" +
              "BT /F 20 Tf 114 200 Td (i) Tj ET\n" +
              `q 126 0 170 300 re W n BT /F 20 Tf 30 200 Td (${tail}) Tj ET Q`,
          ],
          [300, 300],
          "Courier",
        ),
      );
      documents.push(doc);
      return doc;
    },
    procOverlap = courierDoc("processXng"),
    procControl = courierDoc("XXXXXXXXng");
  expect(procOverlap.page(0).lines.map((l) => l.text)).toEqual(["processing"]);
  expect(procOverlap.page(0).search("processing")).toHaveLength(1);
  expect(changesOf(build(procControl), build(procOverlap), [])).toEqual([]);

  // Round 24 #1: disjoint clipped prefix `(i)` (0..31.8) + clipped `(input)`
  // (31.8..250) reassemble via clipped anchor before merging with displaced `input`.
  const extDisjointBase = pdf(
      "BT /F 9 Tf 31 200 Td (input) Tj ET\n" +
        "q 0 0 31.8 300 re W n BT /F 9 Tf 30 200 Td (input) Tj ET Q\n" +
        "q 31.8 0 250 300 re W n BT /F 9 Tf 30 200 Td (input) Tj ET Q",
    ),
    extDisjointShort = pdf(
      "BT /F 9 Tf 31 200 Td (input) Tj ET\n" +
        "q 0 0 31.8 300 re W n BT /F 9 Tf 30 200 Td (i) Tj ET Q\n" +
        "q 31.8 0 250 300 re W n BT /F 9 Tf 30 200 Td (input) Tj ET Q",
    );
  expect(extDisjointShort.page(0).lines.map((l) => l.text)).toEqual(["input"]);
  expect(extDisjointShort.page(0).search("input")).toHaveLength(1);
  expect(
    changesOf(build(extDisjointBase), build(extDisjointShort), []),
  ).toEqual([]);

  // Round 24 #2: interior clipping gap still anchors trailing glyphs after
  // matched clipped-out slots (`process` + `p`..`ing` -> `processing`).
  const gapDoc = (first: string) => {
      const doc = new PdfDocument(
        pdfBytes(
          [
            `q 30 0 84 300 re W n BT /F 20 Tf 30 200 Td (${first}) Tj ET Q\n` +
              "q 30 0 12 300 re 114 0 36 300 re W n BT /F 20 Tf 30 200 Td (processing) Tj ET Q",
          ],
          [300, 300],
          "Courier",
        ),
      );
      documents.push(doc);
      return doc;
    },
    gapShort = gapDoc("process"),
    gapFull = gapDoc("processing");
  expect(gapShort.page(0).lines.map((l) => l.text)).toEqual(["processing"]);
  expect(gapShort.page(0).search("processing")).toHaveLength(1);
  expect(changesOf(build(gapFull), build(gapShort), [])).toEqual([]);

  // Round 25 #1: hidden mismatch (`procesXing`) still inserts trailing visible
  // glyphs at their exact baseline position after `process` (`processing`).
  const hiddenMismatch = (second: string) => {
      const doc = new PdfDocument(
        pdfBytes(
          [
            "BT /F 20 Tf 30 200 Td (process) Tj ET\n" +
              `q 114 0 170 300 re W n BT /F 20 Tf 30 200 Td (${second}) Tj ET Q`,
          ],
          [300, 300],
          "Courier",
        ),
      );
      documents.push(doc);
      return doc;
    },
    hmActual = hiddenMismatch("procesXing"),
    hmControl = hiddenMismatch("processing");
  expect(hmActual.page(0).lines.map((l) => l.text)).toEqual(["processing"]);
  expect(hmActual.page(0).search("processing")).toHaveLength(1);
  expect(changesOf(build(hmControl), build(hmActual), [])).toEqual([]);

  // Round 25 #2: baseline gap guard detects low-ink intervening glyphs like `_`.
  const underDoc = (tail: string) => {
      const doc = new PdfDocument(
        pdfBytes(
          [
            "BT /F 20 Tf 30 200 Td (account) Tj ET\n" +
              "BT /F 20 Tf 114 200 Td (_) Tj ET\n" +
              `q 126 0 170 300 re W n BT /F 20 Tf 30 200 Td (${tail}) Tj ET Q`,
          ],
          [300, 300],
          "Courier",
        ),
      );
      documents.push(doc);
      return doc;
    },
    underActual = underDoc("accountXid"),
    underControl = underDoc("XXXXXXXXid");
  expect(underActual.page(0).lines.map((l) => l.text)).toEqual(["account_id"]);
  expect(underActual.page(0).search("account_id")).toHaveLength(1);
  expect(changesOf(build(underControl), build(underActual), [])).toEqual([]);

  // Round 26 #1: oblique/rotated intervening glyph is detected via origin
  // projection without AABB corner inflation.
  const obliqueDoc = (tail: string) => {
      const doc = new PdfDocument(
        pdfBytes(
          [
            "0.96 0.28 -0.28 0.96 60 0 cm\n" +
              "BT /F 20 Tf 30 200 Td (process) Tj ET\n" +
              "BT /F 20 Tf 114 200 Td (i) Tj ET\n" +
              `q 126 0 170 300 re W n BT /F 20 Tf 30 200 Td (${tail}) Tj ET Q`,
          ],
          [300, 300],
          "Courier",
        ),
      );
      documents.push(doc);
      return doc;
    },
    obliqueActual = obliqueDoc("processXng"),
    obliqueControl = obliqueDoc("XXXXXXXXng");
  expect(obliqueActual.page(0).lines.map((l) => l.text)).toEqual([
    "processing",
  ]);
  expect(obliqueActual.page(0).search("processing")).toHaveLength(1);
  expect(changesOf(build(obliqueControl), build(obliqueActual), [])).toEqual(
    [],
  );

  // Round 26 #2: negative font size aligns baseline projection with actual
  // glyph advance rather than reversing merged insertions.
  const negFontDoc = (first: string) => {
      const doc = new PdfDocument(
        pdfBytes(
          [
            `q 0 0 114 300 re W n BT /F -20 Tf -1 0 0 -1 30 200 Tm (${first}) Tj ET Q\n` +
              "q 114 0 170 300 re W n BT /F -20 Tf -1 0 0 -1 30 200 Tm (processing) Tj ET Q",
          ],
          [300, 300],
          "Courier",
        ),
      );
      documents.push(doc);
      return doc;
    },
    negShort = negFontDoc("process"),
    negFull = negFontDoc("processing");
  expect(negShort.page(0).lines.map((l) => l.text)).toEqual(["processing"]);
  expect(negShort.page(0).search("processing")).toHaveLength(1);
  expect(changesOf(build(negFull), build(negShort), [])).toEqual([]);

  // Round 27 #1: displaced 2-char overprint `(in)` is not mistaken for an
  // intervening run between clipped `(i)` and `(in)`.
  const twoCharBase = pdf(
      "BT /F 10 Tf 31 200 Td (in) Tj ET\n" +
        "q 0 0 32 300 re W n BT /F 10 Tf 30 200 Td (in) Tj ET Q\n" +
        "q 32 0 250 300 re W n BT /F 10 Tf 30 200 Td (in) Tj ET Q",
    ),
    twoCharShort = pdf(
      "BT /F 10 Tf 31 200 Td (in) Tj ET\n" +
        "q 0 0 32 300 re W n BT /F 10 Tf 30 200 Td (i) Tj ET Q\n" +
        "q 32 0 250 300 re W n BT /F 10 Tf 30 200 Td (in) Tj ET Q",
    );
  expect(twoCharShort.page(0).lines.map((l) => l.text)).toEqual(["in"]);
  expect(twoCharShort.page(0).search("in")).toHaveLength(1);
  expect(changesOf(build(twoCharBase), build(twoCharShort), [])).toEqual([]);

  // Round 27 #2: clipped-out trailing TJ glyph with huge backward kerning
  // (`[(process) 5000 (X)] TJ`) must not invert baseline direction.
  const kernDoc = (kern: number) => {
      const doc = new PdfDocument(
        pdfBytes(
          [
            `q 28 0 86 300 re W n BT /F 20 Tf 30 200 Td [(process) ${kern} (X)] TJ ET Q\n` +
              "q 114 0 170 300 re W n BT /F 20 Tf 30 200 Td (processing) Tj ET Q",
          ],
          [300, 300],
          "Courier",
        ),
      );
      documents.push(doc);
      return doc;
    },
    kernBack = kernDoc(5000),
    kernForward = kernDoc(-1000);
  expect(kernBack.page(0).lines.map((l) => l.text)).toEqual(["processing"]);
  expect(kernBack.page(0).search("processing")).toHaveLength(1);
  expect(changesOf(build(kernForward), build(kernBack), [])).toEqual([]);

  // Round 28 #1: intervening run whose trailing accent shares the next glyph's
  // origin (`qu´` before `e`) still blocks anchor merging.
  const accentDoc = (tail: string) => {
      const doc = new PdfDocument(
        pdfBytes(
          [
            "BT /F 20 Tf 30 200 Td (communi) Tj ET\n" +
              "BT /F 20 Tf 114 200 Td (qu\\302) Tj ET\n" +
              `q 138 0 120 300 re W n BT /F 20 Tf 30 200 Td (${tail}) Tj ET Q`,
          ],
          [300, 300],
          "Courier",
        ),
      );
      documents.push(doc);
      return doc;
    },
    accActual = accentDoc("communiXXe"),
    accControl = accentDoc("XXXXXXXXXe");
  expect(accActual.page(0).search("communiqu")).toHaveLength(1);
  expect(changesOf(build(accControl), build(accActual), [])).toEqual([]);

  // Round 28 #2: consistently reversed visible advances (`-24 Tc`) preserve
  // insertion order when extending a clipped run.
  const revTcDoc = (first: string) => {
      const doc = new PdfDocument(
        pdfBytes(
          [
            `q 42 0 258 300 re W n BT /F 20 Tf -24 Tc 114 200 Td (${first}) Tj ET Q\n` +
              "q 0 0 42 300 re W n BT /F 20 Tf -24 Tc 114 200 Td (retupmoc) Tj ET Q",
          ],
          [300, 300],
          "Courier",
        ),
      );
      documents.push(doc);
      return doc;
    },
    revShort = revTcDoc("retupmo"),
    revFull = revTcDoc("retupmoc");
  expect(changesOf(build(revFull), build(revShort), [])).toEqual([]);

  // Round 29 #1: displaced overprint with negative Tc (`-0.75 Tc (in)`) does
  // not block clipped `(i)` + `(in)` reassembly.
  const negTcOverBase = pdf(
      "BT /F 10 Tf -0.75 Tc 31 200 Td (in) Tj ET\n" +
        "q 0 0 32 300 re W n BT /F 10 Tf 0 Tc 30 200 Td (in) Tj ET Q\n" +
        "q 32 0 250 300 re W n BT /F 10 Tf 0 Tc 30 200 Td (in) Tj ET Q",
    ),
    negTcOverShort = pdf(
      "BT /F 10 Tf -0.75 Tc 31 200 Td (in) Tj ET\n" +
        "q 0 0 32 300 re W n BT /F 10 Tf 0 Tc 30 200 Td (i) Tj ET Q\n" +
        "q 32 0 250 300 re W n BT /F 10 Tf 0 Tc 30 200 Td (in) Tj ET Q",
    );
  expect(negTcOverShort.page(0).lines.map((l) => l.text)).toEqual(["in"]);
  expect(
    changesOf(build(negTcOverBase), build(negTcOverShort), []),
  ).toEqual([]);

  // Round 29 #2: small backward accent-to-base step (`[(\302) 650 (e)]`) does
  // not reverse the rest of the word (`ecole`).
  const ecoleDoc = (first: string) => {
      const doc = new PdfDocument(
        pdfBytes(
          [
            `q 0 0 42 300 re W n BT /F 20 Tf 30 200 Td [(\\302) 650 (${first})] TJ ET Q\n` +
              "q 42 0 250 300 re W n BT /F 20 Tf 18 200 Td [(X\\302) 650 (ecole)] TJ ET Q",
          ],
          [300, 300],
          "Courier",
        ),
      );
      documents.push(doc);
      return doc;
    },
    ecoleShort = ecoleDoc("e"),
    ecoleFull = ecoleDoc("ecole");
  expect(ecoleShort.page(0).search("ecole")).toHaveLength(1);
  expect(changesOf(build(ecoleFull), build(ecoleShort), [])).toEqual([]);

  // Round 30 #1: distinct repeated letter (`i` in `waterskiing`) with disjoint
  // visible ink is not treated as a displaced twin of the preceding `i`.
  const skiActual = pdf(
      "BT /F 20 Tf 30 200 Td (waterski) Tj ET\n" +
        "BT /F 20 Tf 102.7 200 Td (i) Tj ET\n" +
        "q 107 0 190 300 re W n BT /F 20 Tf 30 200 Td [(waterski) -190 (ng)] TJ ET Q",
    ),
    skiControl = pdf(
      "BT /F 20 Tf 30 200 Td (waterski) Tj ET\n" +
        "BT /F 20 Tf 102.7 200 Td (i) Tj ET\n" +
        "q 107 0 190 300 re W n BT /F 20 Tf 30 200 Td [(xxxxxxxl) -135 (ng)] TJ ET Q",
    );
  expect(skiActual.page(0).lines.map((l) => l.text)).toEqual(["waterskiing"]);
  expect(skiActual.page(0).search("waterskiing")).toHaveLength(1);
  expect(changesOf(build(skiControl), build(skiActual), [])).toEqual([]);

  // Round 30 #2: horizontally scaled (`35 Tz`) reverse advances (`-24 Tc`)
  // preserve logical insertion order without magnitude thresholds.
  const scaledRevDoc = (first: string) => {
      const doc = new PdfDocument(
        pdfBytes(
          [
            `q 42 0 258 300 re W n BT /F 20 Tf 35 Tz -24 Tc 67.2 200 Td (${first}) Tj ET Q\n` +
              "q 0 0 42 300 re W n BT /F 20 Tf 35 Tz -24 Tc 67.2 200 Td (retupmoc) Tj ET Q",
          ],
          [300, 300],
          "Courier",
        ),
      );
      documents.push(doc);
      return doc;
    },
    scaledRevShort = scaledRevDoc("retupmo"),
    scaledRevFull = scaledRevDoc("retupmoc");
  expect(scaledRevShort.page(0).lines.map((l) => l.text)).toEqual(["retupmoc"]);
  expect(changesOf(build(scaledRevFull), build(scaledRevShort), [])).toEqual(
    [],
  );

  // Round 31 #1: TJ-skipped invisible slots (`[(proces) -600 (ing)]`) do not
  // trigger anchor merges and reorder trailing text ahead of `s`.
  const tjSkipActual = new PdfDocument(
      pdfBytes(
        [
          "BT /F 20 Tf 30 200 Td (process) Tj ET\n" +
            "q 114 0 170 300 re W n BT /F 20 Tf 30 200 Td [(proces) -600 (ing)] TJ ET Q",
        ],
        [300, 300],
        "Courier",
      ),
    ),
    tjSkipControl = new PdfDocument(
      pdfBytes(
        [
          "BT /F 20 Tf 30 200 Td (process) Tj ET\n" +
            "q 114 0 170 300 re W n BT /F 20 Tf 30 200 Td (processing) Tj ET Q",
        ],
        [300, 300],
        "Courier",
      ),
    );
  documents.push(tjSkipActual, tjSkipControl);
  expect(tjSkipActual.page(0).lines.map((l) => l.text)).toEqual(["processing"]);
  expect(tjSkipActual.page(0).search("processing")).toHaveLength(1);
  expect(changesOf(build(tjSkipControl), build(tjSkipActual), [])).toEqual([]);

  // Round 31 #2: rotated intervening `i` is never reordered even when axis-aligned
  // bounding boxes overlap heavily.
  const rotInterActual = pdf(
      "0.8 0.6 -0.6 0.8 130 0 cm\n" +
        "BT /F 20 Tf 30 200 Td (process) Tj ET\n" +
        "BT /F 20 Tf 100.02 200 Td (i) Tj ET\n" +
        "q 104.46 0 200 300 re W n BT /F 20 Tf 30 200 Td (processlng) Tj ET Q",
    ),
    rotInterControl = pdf(
      "0.8 0.6 -0.6 0.8 130 0 cm\n" +
        "BT /F 20 Tf 30 200 Td (process) Tj ET\n" +
        "BT /F 20 Tf 100.02 200 Td (i) Tj ET\n" +
        "q 104.46 0 200 300 re W n BT /F 20 Tf 30 200 Td [(xxxxxxxl) -1 (ng)] TJ ET Q",
    );
  expect(rotInterActual.page(0).lines.map((l) => l.text)).toEqual([
    "processing",
  ]);
  expect(rotInterActual.page(0).search("processing")).toHaveLength(1);
  expect(changesOf(build(rotInterControl), build(rotInterActual), [])).toEqual(
    [],
  );

  // Additional edge cases: same-origin duplicate `(i)` + `(input)` + `(input)`,
  // visible-prefix `p` with TJ-skipped or mismatched clipped slots, and
  // same-length runs with large internal TJ shifts.
  const sameOriginTriple = pdf(
      "q 0 0 31.8 300 re W n BT /F 9 Tf 30 200 Td (i) Tj ET Q\n" +
        "q 31.8 0 250 300 re W n BT /F 9 Tf 30 200 Td (input) Tj ET Q\n" +
        "BT /F 9 Tf 30 200 Td (input) Tj ET",
    ),
    sameOriginTripleRef = pdf(
      "q 0 0 31.8 300 re W n BT /F 9 Tf 30 200 Td (input) Tj ET Q\n" +
        "q 31.8 0 250 300 re W n BT /F 9 Tf 30 200 Td (input) Tj ET Q\n" +
        "BT /F 9 Tf 30 200 Td (input) Tj ET",
    );
  expect(sameOriginTriple.page(0).lines.map((l) => l.text)).toEqual(["input"]);
  expect(sameOriginTriple.page(0).search("input")).toHaveLength(1);
  expect(
    changesOf(build(sameOriginTripleRef), build(sameOriginTriple), []),
  ).toEqual([]);

  const visiblePrefixSkip = new PdfDocument(
      pdfBytes(
        [
          "q 30 0 84 300 re W n BT /F 20 Tf 30 200 Td (process) Tj ET Q\n" +
            "q 30 0 12 300 re 114 0 36 300 re W n BT /F 20 Tf 30 200 Td [(proces) -600 (ing)] TJ ET Q",
        ],
        [300, 300],
        "Courier",
      ),
    ),
    visiblePrefixMismatch = new PdfDocument(
      pdfBytes(
        [
          "q 30 0 84 300 re W n BT /F 20 Tf 30 200 Td (process) Tj ET Q\n" +
            "q 30 0 12 300 re 114 0 36 300 re W n BT /F 20 Tf 30 200 Td (procesXing) Tj ET Q",
        ],
        [300, 300],
        "Courier",
      ),
    );
  documents.push(visiblePrefixSkip, visiblePrefixMismatch);
  for (const doc of [visiblePrefixSkip, visiblePrefixMismatch]) {
    expect(doc.page(0).lines.map((l) => l.text)).toEqual(["processing"]);
    expect(doc.page(0).search("processing")).toHaveLength(1);
    expect(changesOf(build(gapFull), build(doc), [])).toEqual([]);
  }

  // Round 32 #1: tracked overprints (`0.02 Tc`) do not duplicate letters when
  // accumulated tracking exceeds 0.05pt (both same-length and partial runs).
  const trackedHelloPlain = pdf("BT /F 9 Tf 30 200 Td (HELLO) Tj ET");
  for (const over of [
    "q 0 0 50 300 re W n BT /F 9 Tf 30 200 Td 0.02 Tc (HELLO) Tj ET Q",
    "q 0 0 50 300 re W n BT /F 9 Tf 30 200 Td 0.02 Tc (HELL) Tj ET Q",
  ]) {
    const trackedDoc = pdf(`BT /F 9 Tf 30 200 Td (HELLO) Tj ET\n${over}`);
    expect(trackedDoc.page(0).lines.map((l) => l.text)).toEqual(["HELLO"]);
    expect(trackedDoc.page(0).search("HELLO")).toHaveLength(1);
    expect(
      changesOf(build(trackedHelloPlain), build(trackedDoc), []).filter(
        (c) => c.effect.kind !== "visual",
      ),
    ).toEqual([]);
  }

  // Round 32 #2: all six paint orders of `(i)` + `31.8..(input)` + `(input)@31`
  // recover PDFium's partially suppressed `i` slot and collapse to one `input`.
  const r32A = "q 0 0 31.8 300 re W n BT /F 9 Tf 30 200 Td (i) Tj ET Q",
    r32AFull = "q 0 0 31.8 300 re W n BT /F 9 Tf 30 200 Td (input) Tj ET Q",
    r32B = "q 31.8 0 250 300 re W n BT /F 9 Tf 30 200 Td (input) Tj ET Q",
    r32C = "BT /F 9 Tf 31 200 Td (input) Tj ET";
  for (const perm of [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ]) {
    const actual = pdf(perm.map((i) => [r32A, r32B, r32C][i]).join("\n")),
      control = pdf(perm.map((i) => [r32AFull, r32B, r32C][i]).join("\n"));
    expect(actual.page(0).lines.map((l) => l.text)).toEqual(["input"]);
    expect(actual.page(0).search("input")).toHaveLength(1);
    expect(changesOf(build(control), build(actual), [])).toEqual([]);
  }

  // Round 32 #3: hidden slots in an earlier clipped run (`AXC`) do not pull
  // later visible text (`C`) ahead of intervening text (`B`).
  const r32HiddenCtrl = new PdfDocument(
    pdfBytes(
      [
        "q 0 0 42 300 re W n BT /F 20 Tf 30 200 Td (A) Tj ET Q\n" +
          "BT /F 20 Tf 42 200 Td (B) Tj ET\n" +
          "BT /F 20 Tf 54 200 Td (C) Tj ET",
      ],
      [300, 300],
      "Courier",
    ),
  );
  documents.push(r32HiddenCtrl);
  for (const third of [
    "BT /F 20 Tf 54 200 Td (C) Tj ET",
    "q 54 0 100 300 re W n BT /F 20 Tf 30 200 Td (AXC) Tj ET Q",
  ]) {
    const r32Hidden = new PdfDocument(
      pdfBytes(
        [
          "q 0 0 42 300 re W n BT /F 20 Tf 30 200 Td (AXC) Tj ET Q\n" +
            "BT /F 20 Tf 42 200 Td (B) Tj ET\n" +
            third,
        ],
        [300, 300],
        "Courier",
      ),
    );
    documents.push(r32Hidden);
    expect(r32Hidden.page(0).lines.map((l) => l.text)).toEqual(["ABC"]);
    expect(r32Hidden.page(0).search("ABC")).toHaveLength(1);
    expect(changesOf(build(r32HiddenCtrl), build(r32Hidden), [])).toEqual([]);
  }

  // Round 32 #4: reversed advances (`50 Tz -24 Tc`) with a TJ-skipped slot
  // advance monotonically along the negative step direction.
  const r32RevSkip = new PdfDocument(
      pdfBytes(
        [
          "q 54 0 200 300 re W n BT /F 20 Tf 50 Tz -24 Tc 90 200 Td (process) Tj ET Q\n" +
            "q 90 0 6 300 re 0 0 54 300 re W n BT /F 20 Tf 50 Tz -24 Tc 90 200 Td [(proces) 600 (ing)] TJ ET Q",
        ],
        [300, 300],
        "Courier",
      ),
    ),
    r32RevCtrl = new PdfDocument(
      pdfBytes(
        [
          "q 54 0 200 300 re W n BT /F 20 Tf 50 Tz -24 Tc 90 200 Td (process) Tj ET Q\n" +
            "q 90 0 6 300 re 0 0 54 300 re W n BT /F 20 Tf 50 Tz -24 Tc 90 200 Td (processing) Tj ET Q",
        ],
        [300, 300],
        "Courier",
      ),
    );
  documents.push(r32RevSkip, r32RevCtrl);
  expect(r32RevSkip.page(0).lines.map((l) => l.text)).toEqual(["processing"]);
  expect(r32RevSkip.page(0).search("processing")).toHaveLength(1);
  expect(changesOf(build(r32RevCtrl), build(r32RevSkip), [])).toEqual([]);

  // Round 33 #1: distinct repeated narrow letters with disjoint visible ink
  // (`(Ai)` + `[(A) -190 (i)]`) do not collapse via clipped `c0` sameOrigin.
  const r33AiActual = pdf(
      "BT /F 20 Tf 30 200 Td (Ai) Tj ET\n" +
        "q 46 0 100 300 re W n BT /F 20 Tf 30 200 Td [(A) -190 (i)] TJ ET Q",
    ),
    r33AiCtrl = pdf(
      "BT /F 20 Tf 30 200 Td (Ai) Tj ET\n" +
        "q 46 0 100 300 re W n BT /F 20 Tf 30 200 Td [(X) -190 (i)] TJ ET Q",
    );
  expect(r33AiActual.page(0).lines.map((l) => l.text)).toEqual(["Aii"]);
  expect(r33AiActual.page(0).search("Aii")).toHaveLength(1);
  expect(changesOf(build(r33AiCtrl), build(r33AiActual), [])).toEqual([]);

  // Round 33 #2: shared visible anchor (`A` in `AXC`) merges its layer into
  // `A` without pulling unmatched `C` ahead of intervening `B` (both with and
  // without a pre-existing `C`).
  const r33SharedActual = new PdfDocument(
      pdfBytes(
        [
          "BT /F 20 Tf 30 200 Td (A) Tj ET\n" +
            "BT /F 20 Tf 42 200 Td (B) Tj ET\n" +
            "q 0 0 42 300 re 54 0 100 300 re W n BT /F 20 Tf 30 200 Td (AXC) Tj ET Q",
        ],
        [300, 300],
        "Courier",
      ),
    ),
    r33SharedCtrl = new PdfDocument(
      pdfBytes(
        [
          "BT /F 20 Tf 30 200 Td (A) Tj ET\n" +
            "BT /F 20 Tf 42 200 Td (B) Tj ET\n" +
            "BT /F 20 Tf 30 200 Td (A) Tj ET\n" +
            "BT /F 20 Tf 54 200 Td (C) Tj ET",
        ],
        [300, 300],
        "Courier",
      ),
    ),
    r33SharedBoth = new PdfDocument(
      pdfBytes(
        [
          "BT /F 20 Tf 30 200 Td (A) Tj ET\n" +
            "BT /F 20 Tf 42 200 Td (B) Tj ET\n" +
            "BT /F 20 Tf 54 200 Td (C) Tj ET\n" +
            "q 0 0 42 300 re 54 0 100 300 re W n BT /F 20 Tf 30 200 Td (AXC) Tj ET Q",
        ],
        [300, 300],
        "Courier",
      ),
    );
  documents.push(r33SharedActual, r33SharedCtrl, r33SharedBoth);
  expect(r33SharedActual.page(0).lines.map((l) => l.text)).toEqual(["ABC"]);
  expect(r33SharedActual.page(0).search("ABC")).toHaveLength(1);
  expect(
    changesOf(build(r33SharedCtrl), build(r33SharedActual), []).filter(
      (c) => c.effect.kind !== "visual",
    ),
  ).toEqual([]);
  expect(r33SharedBoth.page(0).lines.map((l) => l.text)).toEqual(["ABC"]);
  expect(r33SharedBoth.page(0).search("ABC")).toHaveLength(1);

  // Round 33 #3: partial tracked overprints at 0.05 Tc and 0.06 Tc do not hit
  // a floating-point boundary cliff.
  for (const tc of [0.05, 0.06]) {
    const trackedPartial = pdf(
      `BT /F 9 Tf 30 200 Td (HELLO) Tj ET\n` +
        `q 0 0 50 300 re W n BT /F 9 Tf 30 200 Td ${tc} Tc (HELL) Tj ET Q`,
    );
    expect(trackedPartial.page(0).lines.map((l) => l.text)).toEqual(["HELLO"]);
    expect(trackedPartial.page(0).search("HELLO")).toHaveLength(1);
    expect(
      changesOf(build(trackedHelloPlain), build(trackedPartial), []).filter(
        (c) => c.effect.kind !== "visual",
      ),
    ).toEqual([]);
  }

  // Round 33 #4: partial suppression of an earlier object (`input@30.5` /
  // `30.25` followed by `(i)@30`, with or without a clipped third object)
  // recovers full slots.
  for (const x of [30.5, 30.25]) {
    const earlierSupActual = pdf(
        `BT /F 9 Tf ${x} 200 Td (input) Tj ET\n` +
          "q 0 0 31.8 300 re W n BT /F 9 Tf 30 200 Td (i) Tj ET Q\n" +
          "q 31.8 0 250 300 re W n BT /F 9 Tf 30 200 Td (input) Tj ET Q",
      ),
      earlierSupCtrl = pdf(
        `BT /F 9 Tf ${x} 200 Td (input) Tj ET\n` +
          "q 0 0 31.8 300 re W n BT /F 9 Tf 30 200 Td (input) Tj ET Q\n" +
          "q 31.8 0 250 300 re W n BT /F 9 Tf 30 200 Td (input) Tj ET Q",
      );
    expect(earlierSupActual.page(0).lines.map((l) => l.text)).toEqual([
      "input",
    ]);
    expect(earlierSupActual.page(0).search("input")).toHaveLength(1);
    expect(changesOf(build(earlierSupCtrl), build(earlierSupActual), [])).toEqual(
      [],
    );
  }
  const unclippedPartial = pdf(
    "BT /F 9 Tf 30.5 200 Td (input) Tj ET\nBT /F 9 Tf 30 200 Td (i) Tj ET",
  );
  expect(unclippedPartial.page(0).lines.map((l) => l.text)).toEqual(["input"]);
  expect(unclippedPartial.page(0).search("input")).toHaveLength(1);

  // Round 33 #5: right-anchor insertion steps backwards past unanchored skipped
  // slots (`XBC` + `[(A) -600 (C)]` -> `ABC`).
  const r33RightActual = new PdfDocument(
      pdfBytes(
        [
          "q 42 0 100 300 re W n BT /F 20 Tf 30 200 Td (XBC) Tj ET Q\n" +
            "BT /F 20 Tf 30 200 Td [(A) -600 (C)] TJ ET",
        ],
        [300, 300],
        "Courier",
      ),
    ),
    r33RightCtrl = new PdfDocument(
      pdfBytes(
        [
          "q 42 0 100 300 re W n BT /F 20 Tf 30 200 Td (ABC) Tj ET Q\n" +
            "BT /F 20 Tf 30 200 Td [(A) -600 (C)] TJ ET",
        ],
        [300, 300],
        "Courier",
      ),
    );
  documents.push(r33RightActual, r33RightCtrl);
  expect(r33RightActual.page(0).lines.map((l) => l.text)).toEqual(["ABC"]);
  expect(r33RightActual.page(0).search("ABC")).toHaveLength(1);
  expect(changesOf(build(r33RightCtrl), build(r33RightActual), [])).toEqual([]);

  // Round 34 #1: scaled repeated letters (`25 Tz (Ai)` + `[(A) -190 (i)]`)
  // do not collapse via clipped-slot recovery matching visible unmatched glyphs.
  const r34ScaledActual = pdf(
      "BT /F 20 Tf 30 200 Td 25 Tz (Ai) Tj ET\n" +
        "BT /F 20 Tf 30 200 Td 25 Tz [(A) -190 (i)] TJ ET",
    ),
    r34ScaledCtrl = pdf(
      "BT /F 20 Tf 30 200 Td 25 Tz (Ai) Tj ET\n" +
        "BT /F 20 Tf 30 200 Td 25 Tz (A) Tj ET\n" +
        "BT /F 20 Tf 34.285 200 Td 25 Tz (i) Tj ET",
    );
  expect(r34ScaledActual.page(0).lines.map((l) => l.text)).toEqual(["Aii"]);
  expect(r34ScaledActual.page(0).search("Aii")).toHaveLength(1);
  expect(
    changesOf(build(r34ScaledCtrl), build(r34ScaledActual), []).filter(
      (c) => c.effect.kind !== "visual",
    ),
  ).toEqual([]);

  // Round 34 #2: an earlier neighboring run (`A@30.25`) grazing `B`'s loose
  // edge does not block inserting `B` before `C` (`XXC` + `XBC`).
  const r34NeighborActual = new PdfDocument(
      pdfBytes(
        [
          "BT /F 20 Tf 30.25 200 Td (A) Tj ET\n" +
            "q 54 0 100 300 re W n BT /F 20 Tf 30 200 Td (XXC) Tj ET Q\n" +
            "q 42 0 100 300 re W n BT /F 20 Tf 30 200 Td (XBC) Tj ET Q",
        ],
        [300, 300],
        "Courier",
      ),
    ),
    r34NeighborCtrl = new PdfDocument(
      pdfBytes(
        [
          "BT /F 20 Tf 30.25 200 Td (A) Tj ET\n" +
            "q 54 0 100 300 re W n BT /F 20 Tf 30 200 Td (XBC) Tj ET Q\n" +
            "q 42 0 100 300 re W n BT /F 20 Tf 30 200 Td (XBC) Tj ET Q",
        ],
        [300, 300],
        "Courier",
      ),
    );
  documents.push(r34NeighborActual, r34NeighborCtrl);
  expect(r34NeighborActual.page(0).lines.map((l) => l.text)).toEqual(["ABC"]);
  expect(r34NeighborActual.page(0).search("ABC")).toHaveLength(1);
  expect(
    changesOf(build(r34NeighborCtrl), build(r34NeighborActual), []),
  ).toEqual([]);

  // Round 34 #3: shared visible anchor (`A`) does not reorder a matched
  // hidden slot (`C` in `0..42 (AXC)`) ahead of intervening `B`.
  const r34HiddenMatchActual = new PdfDocument(
      pdfBytes(
        [
          "q 0 0 42 300 re W n BT /F 20 Tf 30 200 Td (AXC) Tj ET Q\n" +
            "BT /F 20 Tf 42 200 Td (B) Tj ET\n" +
            "q 0 0 42 300 re 54 0 100 300 re W n BT /F 20 Tf 30 200 Td (AXC) Tj ET Q",
        ],
        [300, 300],
        "Courier",
      ),
    ),
    r34HiddenMatchCtrl = new PdfDocument(
      pdfBytes(
        [
          "q 0 0 42 300 re W n BT /F 20 Tf 30 200 Td (AXX) Tj ET Q\n" +
            "BT /F 20 Tf 42 200 Td (B) Tj ET\n" +
            "q 0 0 42 300 re 54 0 100 300 re W n BT /F 20 Tf 30 200 Td (AXC) Tj ET Q",
        ],
        [300, 300],
        "Courier",
      ),
    );
  documents.push(r34HiddenMatchActual, r34HiddenMatchCtrl);
  expect(r34HiddenMatchActual.page(0).lines.map((l) => l.text)).toEqual([
    "ABC",
  ]);
  expect(r34HiddenMatchActual.page(0).search("ABC")).toHaveLength(1);
  expect(
    changesOf(build(r34HiddenMatchCtrl), build(r34HiddenMatchActual), []),
  ).toEqual([]);

  // Round 34 #4: unclipped partial displaced overprints (`(HELLO)@30.75` +
  // `(HELL)@30`) merge identically to clipped equivalents.
  const r34UnclippedActual = pdf(
      "BT /F 9 Tf 30.75 200 Td (HELLO) Tj ET\n" +
        "BT /F 9 Tf 30 200 Td (HELL) Tj ET",
    ),
    r34UnclippedCtrl = pdf(
      "BT /F 9 Tf 30.75 200 Td (HELLO) Tj ET\n" +
        "q 0 0 55 300 re W n BT /F 9 Tf 30 200 Td [(HELL) -1000 (O)] TJ ET Q",
    );
  expect(r34UnclippedActual.page(0).lines.map((l) => l.text)).toEqual([
    "HELLO",
  ]);
  expect(r34UnclippedActual.page(0).search("HELL")).toHaveLength(1);
  expect(
    changesOf(build(r34UnclippedCtrl), build(r34UnclippedActual), []),
  ).toEqual([]);

  // Round 35 #1: clipped-slot origin recovery respects scaled glyph widths
  // (`25 Tz`) so cleanup does not absorb a distinct third `i` at 34.485.
  const r35ScaledActual = pdf(
      "BT /F 20 Tf 30 200 Td 25 Tz (Ai) Tj ET\n" +
        "q 0 0 33.4 300 re W n BT /F 20 Tf 30.2 200 Td 25 Tz [(A) -190 (i)] TJ ET Q\n" +
        "BT /F 20 Tf 34.485 200 Td 25 Tz (i) Tj ET",
    ),
    r35ScaledCtrl = pdf(
      "BT /F 20 Tf 30 200 Td 25 Tz (Ai) Tj ET\n" +
        "q 0 0 33.4 300 re W n BT /F 20 Tf 30.2 200 Td 25 Tz (A) Tj ET Q\n" +
        "BT /F 20 Tf 34.485 200 Td 25 Tz (i) Tj ET",
    );
  expect(r35ScaledActual.page(0).lines.map((l) => l.text)).toEqual(["Aii"]);
  expect(r35ScaledActual.page(0).search("Aii")).toHaveLength(1);
  expect(changesOf(build(r35ScaledCtrl), build(r35ScaledActual), [])).toEqual(
    [],
  );

  // Round 35 #2: hidden anchor (`X@42`) sharing an origin with an already-
  // merged visible glyph (`B@42`) advances past `B` before inserting `C@54`.
  const r35SameOriginActual = new PdfDocument(
      pdfBytes(
        [
          "q 0 0 42 300 re W n BT /F 20 Tf 30 200 Td (AXX) Tj ET Q\n" +
            "q 0 0 54 300 re W n BT /F 20 Tf 30 200 Td (ABC) Tj ET Q\n" +
            "q 0 0 42 300 re 54 0 100 300 re W n BT /F 20 Tf 30 200 Td (AXC) Tj ET Q",
        ],
        [300, 300],
        "Courier",
      ),
    ),
    r35SameOriginCtrl = new PdfDocument(
      pdfBytes(
        [
          "q 0 0 42 300 re W n BT /F 20 Tf 30 200 Td (AXX) Tj ET Q\n" +
            "q 0 0 54 300 re W n BT /F 20 Tf 30 200 Td (ABC) Tj ET Q\n" +
            "q 0 0 42 300 re 54 0 100 300 re W n BT /F 20 Tf 30 200 Td (ABC) Tj ET Q",
        ],
        [300, 300],
        "Courier",
      ),
    );
  documents.push(r35SameOriginActual, r35SameOriginCtrl);
  expect(r35SameOriginActual.page(0).lines.map((l) => l.text)).toEqual(["ABC"]);
  expect(r35SameOriginActual.page(0).search("ABC")).toHaveLength(1);
  expect(
    changesOf(build(r35SameOriginCtrl), build(r35SameOriginActual), []),
  ).toEqual([]);

  // Round 35 #3: partial displaced overprints (`(input)@31` + `(in)@30` in
  // both orders) link narrow leading `i` via the matched run offset.
  for (const [actualStream, ctrlStream] of [
    [
      "BT /F 9 Tf 31 200 Td (input) Tj ET\nBT /F 9 Tf 30 200 Td (in) Tj ET",
      "BT /F 9 Tf 31 200 Td (input) Tj ET\nq 0 0 37 300 re W n BT /F 9 Tf 30 200 Td (input) Tj ET Q",
    ],
    [
      "BT /F 9 Tf 30 200 Td (in) Tj ET\nBT /F 9 Tf 31 200 Td (input) Tj ET",
      "q 0 0 37 300 re W n BT /F 9 Tf 30 200 Td (input) Tj ET Q\nBT /F 9 Tf 31 200 Td (input) Tj ET",
    ],
  ]) {
    const actual = pdf(actualStream),
      ctrl = pdf(ctrlStream);
    expect(actual.page(0).lines.map((l) => l.text)).toEqual(["input"]);
    expect(actual.page(0).search("input")).toHaveLength(1);
    expect(changesOf(build(ctrl), build(actual), [])).toEqual([]);
  }

  // Round 36 #1: repeated narrow letters (`alligator` + `all` in both orders,
  // and leading-narrow `lligator` + `llig`) match at the run offset instead of
  // greedily stealing an adjacent `l`.
  for (const [actualStream, ctrlStream] of [
    [
      "BT /F 9 Tf 31 200 Td (alligator) Tj ET\nBT /F 9 Tf 30 200 Td (all) Tj ET",
      "BT /F 9 Tf 31 200 Td (alligator) Tj ET\nq 0 0 39 300 re W n BT /F 9 Tf 30 200 Td (alligator) Tj ET Q",
    ],
    [
      "BT /F 9 Tf 30 200 Td (all) Tj ET\nBT /F 9 Tf 31 200 Td (alligator) Tj ET",
      "q 0 0 39 300 re W n BT /F 9 Tf 30 200 Td (alligator) Tj ET Q\nBT /F 9 Tf 31 200 Td (alligator) Tj ET",
    ],
  ]) {
    const actual = pdf(actualStream),
      ctrl = pdf(ctrlStream);
    expect(actual.page(0).lines.map((l) => l.text)).toEqual(["alligator"]);
    expect(actual.page(0).search("alligator")).toHaveLength(1);
    expect(changesOf(build(ctrl), build(actual), [])).toEqual([]);
  }
  const leadNarrow = pdf(
    "BT /F 9 Tf 31 200 Td (lligator) Tj ET\nBT /F 9 Tf 30 200 Td (llig) Tj ET",
  );
  expect(leadNarrow.page(0).lines.map((l) => l.text)).toEqual(["lligator"]);
  expect(leadNarrow.page(0).search("lligator")).toHaveLength(1);

  // Round 36 #2: whole-run matching rejects distinct scaled letters (`25 Tz`
  // `(Ai)@30` + `[(A) -110 (i)]@30.6`) whose per-slot drift exceeds a quarter width.
  const r36ScaledActual = pdf(
      "BT /F 20 Tf 30 200 Td 25 Tz (Ai) Tj ET\n" +
        "BT /F 20 Tf 30.6 200 Td 25 Tz [(A) -110 (i)] TJ ET",
    ),
    r36ScaledCtrl = pdf(
      "BT /F 20 Tf 30 200 Td 25 Tz (Ai) Tj ET\n" +
        "BT /F 20 Tf 30.6 200 Td 25 Tz (A) Tj ET\n" +
        "BT /F 20 Tf 34.485 200 Td 25 Tz (i) Tj ET",
    );
  expect(r36ScaledActual.page(0).lines.map((l) => l.text)).toEqual(["Aii"]);
  expect(r36ScaledActual.page(0).search("Aii")).toHaveLength(1);
  expect(
    changesOf(build(r36ScaledCtrl), build(r36ScaledActual), []),
  ).toEqual([]);

  // Round 36 #3: an interior glyph (`B@42`) filling a clipped gap in an
  // earlier run (`0..42 54..100 (AXC)`) splices into reading order (`ABC`).
  const r36GapActual = new PdfDocument(
      pdfBytes(
        [
          "q 0 0 42 300 re 54 0 100 300 re W n BT /F 20 Tf 30 200 Td (AXC) Tj ET Q\n" +
            "BT /F 20 Tf 42 200 Td (B) Tj ET",
        ],
        [300, 300],
        "Courier",
      ),
    ),
    r36GapCtrl = new PdfDocument(
      pdfBytes(
        [
          "q 0 0 42 300 re 54 0 100 300 re W n BT /F 20 Tf 30 200 Td (ABC) Tj ET Q\n" +
            "BT /F 20 Tf 42 200 Td (B) Tj ET",
        ],
        [300, 300],
        "Courier",
      ),
    );
  documents.push(r36GapActual, r36GapCtrl);
  expect(r36GapActual.page(0).lines.map((l) => l.text)).toEqual(["ABC"]);
  expect(r36GapActual.page(0).search("ABC")).toHaveLength(1);
  expect(changesOf(build(r36GapCtrl), build(r36GapActual), [])).toEqual([]);

  // Round 37 #1: narrow-only partial displaced overprints (`ll@30` +
  // `llama@30.9` in both paint orders) match by consensus displacement.
  for (const [actualStream, ctrlStream] of [
    [
      "BT /F 9 Tf 30 200 Td (ll) Tj ET\nBT /F 9 Tf 30.9 200 Td (llama) Tj ET",
      "q 0 0 33.8 300 re W n BT /F 9 Tf 30 200 Td (llama) Tj ET Q\nBT /F 9 Tf 30.9 200 Td (llama) Tj ET",
    ],
    [
      "BT /F 9 Tf 30.9 200 Td (llama) Tj ET\nBT /F 9 Tf 30 200 Td (ll) Tj ET",
      "BT /F 9 Tf 30.9 200 Td (llama) Tj ET\nq 0 0 33.8 300 re W n BT /F 9 Tf 30 200 Td (llama) Tj ET Q",
    ],
  ]) {
    const actual = pdf(actualStream),
      ctrl = pdf(ctrlStream);
    expect(actual.page(0).lines.map((l) => l.text)).toEqual(["llama"]);
    expect(actual.page(0).search("ll")).toHaveLength(1);
    expect(changesOf(build(ctrl), build(actual), [])).toEqual([]);
  }

  // Round 37 #2: reverse paint order (`B@42` before `0..42 54..100 (AXC)`)
  // also recovers interior gap reading order (`ABC`).
  const r37RevGap = new PdfDocument(
    pdfBytes(
      [
        "BT /F 20 Tf 42 200 Td (B) Tj ET\n" +
          "q 0 0 42 300 re 54 0 100 300 re W n BT /F 20 Tf 30 200 Td (AXC) Tj ET Q",
      ],
      [300, 300],
      "Courier",
    ),
  );
  documents.push(r37RevGap);
  expect(r37RevGap.page(0).lines.map((l) => l.text)).toEqual(["ABC"]);
  expect(r37RevGap.page(0).search("ABC")).toHaveLength(1);
  expect(changesOf(build(r36GapActual), build(r37RevGap), [])).toEqual([]);

  // Round 37 #3: interior-gap splicing preserves explicit spaces inside the
  // filled run (`[(A) -1800 (D)]` + `(B C)` -> `AB CD`).
  const r37SpaceActual = new PdfDocument(
      pdfBytes(
        [
          "BT /F 20 Tf 25 Tz 30 200 Td [(A) -1800 (D)] TJ ET\n" +
            "BT /F 20 Tf 25 Tz 33 200 Td (B C) Tj ET",
        ],
        [300, 300],
        "Courier",
      ),
    ),
    r37SpaceCtrl = new PdfDocument(
      pdfBytes(
        ["BT /F 20 Tf 25 Tz 30 200 Td (AB CD) Tj ET"],
        [300, 300],
        "Courier",
      ),
    );
  documents.push(r37SpaceActual, r37SpaceCtrl);
  expect(r37SpaceActual.page(0).lines.map((l) => l.text)).toEqual(["AB CD"]);
  expect(r37SpaceActual.page(0).search("AB CD")).toHaveLength(1);
  expect(changesOf(build(r37SpaceCtrl), build(r37SpaceActual), [])).toEqual([]);

  // Round 37 #4: scaled repeated letters (`25 Tz (Ai)@30` + `[(A) -50 (i)]@30.7`)
  // do not merge non-self-overlapping narrow `i` via non-rigid drift (`0.25pt`).
  const r37ScaledActual = pdf(
      "BT /F 20 Tf 30 200 Td 25 Tz (Ai) Tj ET\n" +
        "BT /F 20 Tf 30.7 200 Td 25 Tz [(A) -50 (i)] TJ ET",
    ),
    r37ScaledCtrl = pdf(
      "BT /F 20 Tf 30 200 Td 25 Tz (Ai) Tj ET\n" +
        "BT /F 20 Tf 30.7 200 Td 25 Tz (A) Tj ET\n" +
        "BT /F 20 Tf 34.285 200 Td 25 Tz (i) Tj ET",
    );
  expect(r37ScaledActual.page(0).lines.map((l) => l.text)).toEqual(["Aii"]);
  expect(r37ScaledActual.page(0).search("Aii")).toHaveLength(1);
  expect(changesOf(build(r37ScaledCtrl), build(r37ScaledActual), [])).toEqual(
    [],
  );

  // Round 38 #1: isolated single-glyph displaced match requires real ink
  // overlap (`[(ski) -100 (ng)]` + `i@52` -> `skiing` in both paint orders).
  const r38SkiCtrl = pdf("BT /F 20 Tf 30 200 Td [(ski) 122 (ing)] TJ ET");
  for (const actualStream of [
    "BT /F 20 Tf 30 200 Td [(ski) -100 (ng)] TJ ET\nBT /F 20 Tf 52 200 Td (i) Tj ET",
    "BT /F 20 Tf 52 200 Td (i) Tj ET\nBT /F 20 Tf 30 200 Td [(ski) -100 (ng)] TJ ET",
  ]) {
    const actual = pdf(actualStream);
    expect(actual.page(0).lines.map((l) => l.text)).toEqual(["skiing"]);
    expect(actual.page(0).search("skiing")).toHaveLength(1);
    expect(changesOf(build(r38SkiCtrl), build(actual), [])).toEqual([]);
  }

  // Round 38 #2: clipped-out slot origin recording applies the same rigid/drift
  // rule so cleanup does not absorb a distinct scaled `i` (`[(A) -90 (i)]`).
  const r38ScaledActual = pdf(
      "BT /F 20 Tf 30 200 Td 25 Tz (Ai) Tj ET\n" +
        "q 0 0 34 300 re W n BT /F 20 Tf 30.5 200 Td 25 Tz [(A) -90 (i)] TJ ET Q\n" +
        "BT /F 20 Tf 34.285 200 Td 25 Tz (i) Tj ET",
    ),
    r38ScaledCtrl = pdf(
      "BT /F 20 Tf 30 200 Td 25 Tz (Ai) Tj ET\n" +
        "q 0 0 34 300 re W n BT /F 20 Tf 30.5 200 Td 25 Tz (A) Tj ET Q\n" +
        "BT /F 20 Tf 34.285 200 Td 25 Tz (i) Tj ET",
    );
  expect(r38ScaledActual.page(0).lines.map((l) => l.text)).toEqual(["Aii"]);
  expect(r38ScaledActual.page(0).search("Aii")).toHaveLength(1);
  expect(changesOf(build(r38ScaledCtrl), build(r38ScaledActual), [])).toEqual(
    [],
  );

  // Round 38 #3: reverse gap recovery collects and orders multiple earlier
  // fills (`B@42`, `C@54`, `[(A) -1200 (D)]` -> `ABCD`).
  const r38MultiGapActual = new PdfDocument(
      pdfBytes(
        [
          "BT /F 20 Tf 42 200 Td (B) Tj ET\n" +
            "BT /F 20 Tf 54 200 Td (C) Tj ET\n" +
            "BT /F 20 Tf 30 200 Td [(A) -1200 (D)] TJ ET",
        ],
        [300, 300],
        "Courier",
      ),
    ),
    r38MultiGapCtrl = new PdfDocument(
      pdfBytes(
        [
          "BT /F 20 Tf 30 200 Td [(A) -1200 (D)] TJ ET\n" +
            "BT /F 20 Tf 42 200 Td (B) Tj ET\n" +
            "BT /F 20 Tf 54 200 Td (C) Tj ET",
        ],
        [300, 300],
        "Courier",
      ),
    );
  documents.push(r38MultiGapActual, r38MultiGapCtrl);
  expect(r38MultiGapActual.page(0).lines.map((l) => l.text)).toEqual(["ABCD"]);
  expect(r38MultiGapActual.page(0).search("ABCD")).toHaveLength(1);
  expect(
    changesOf(build(r38MultiGapCtrl), build(r38MultiGapActual), []),
  ).toEqual([]);

  // Round 38 #4: narrow-only overprints at 1pt displacement (`ll@30` +
  // `llama@31` in both paint orders) align via rigid multi-glyph consensus.
  for (const [actualStream, ctrlStream] of [
    [
      "BT /F 9 Tf 30 200 Td (ll) Tj ET\nBT /F 9 Tf 31 200 Td (llama) Tj ET",
      "q 0 0 33.8 300 re W n BT /F 9 Tf 30 200 Td (llama) Tj ET Q\nBT /F 9 Tf 31 200 Td (llama) Tj ET",
    ],
    [
      "BT /F 9 Tf 31 200 Td (llama) Tj ET\nBT /F 9 Tf 30 200 Td (ll) Tj ET",
      "BT /F 9 Tf 31 200 Td (llama) Tj ET\nq 0 0 33.8 300 re W n BT /F 9 Tf 30 200 Td (llama) Tj ET Q",
    ],
  ]) {
    const actual = pdf(actualStream),
      ctrl = pdf(ctrlStream);
    expect(actual.page(0).lines.map((l) => l.text)).toEqual(["llama"]);
    expect(actual.page(0).search("ll")).toHaveLength(1);
    expect(changesOf(build(ctrl), build(actual), [])).toEqual([]);
  }

  // Round 38 #5: deduplicated/indexed consensus scoring avoids quadratic blowup
  // on long repeated-character overprints (500 periods).
  const dots = ".".repeat(500);
  const r38PerfDoc = new PdfDocument(
    pdfBytes(
      [
        `BT /F 8 Tf 50 Tz 30 200 Td (${dots}) Tj ET\n` +
          `BT /F 8 Tf 50 Tz 30.25 200 Td (${dots}end) Tj ET`,
      ],
      [612, 792],
    ),
  );
  documents.push(r38PerfDoc);
  const t0 = performance.now();
  expect(r38PerfDoc.page(0).lines.map((l) => l.text)).toEqual([`${dots}end`]);
  expect(performance.now() - t0).toBeLessThan(300);

  // Round 39 #1: shared prefix `sk` does not let disjoint `i@52` collapse into
  // `i@50` (`[(ski) -100 (ng)]` + `[(sk) -100 (i)]` -> `skiing` in both orders).
  const r39SkiSplit = pdf(
    "BT /F 20 Tf 30 200 Td [(ski) -100 (ng)] TJ ET\n" +
      "BT /F 20 Tf 30 200 Td (sk) Tj ET\n" +
      "BT /F 20 Tf 52 200 Td (i) Tj ET",
  );
  for (const stream of [
    "BT /F 20 Tf 30 200 Td [(ski) -100 (ng)] TJ ET\nBT /F 20 Tf 30 200 Td [(sk) -100 (i)] TJ ET",
    "BT /F 20 Tf 30 200 Td [(sk) -100 (i)] TJ ET\nBT /F 20 Tf 30 200 Td [(ski) -100 (ng)] TJ ET",
  ]) {
    const actual = pdf(stream);
    expect(actual.page(0).lines.map((l) => l.text)).toEqual(["skiing"]);
    expect(actual.page(0).search("skiing")).toHaveLength(1);
    expect(
      changesOf(build(r39SkiSplit), build(actual), []).filter(
        (c) => c.effect.kind !== "visual",
      ),
    ).toEqual([]);
  }

  // Round 39 #2: non-contiguous disjoint repeated letters (`[(i) -2510 (i)]`)
  // do not collapse into `[(ski) -120 (ng ski) -120 (ng)]` in either order.
  const r39TwoSkiCtrl = pdf(
    "BT /F 20 Tf 30 200 Td [(ski) -120 (ng ski) -120 (ng)] TJ ET\n" +
      "BT /F 20 Tf 52.4 200 Td (i) Tj ET\n" +
      "BT /F 20 Tf 107.04 200 Td (i) Tj ET",
  );
  for (const stream of [
    "BT /F 20 Tf 30 200 Td [(ski) -120 (ng ski) -120 (ng)] TJ ET\nBT /F 20 Tf 52.4 200 Td [(i) -2510 (i)] TJ ET",
    "BT /F 20 Tf 52.4 200 Td [(i) -2510 (i)] TJ ET\nBT /F 20 Tf 30 200 Td [(ski) -120 (ng ski) -120 (ng)] TJ ET",
  ]) {
    const actual = pdf(stream);
    expect(actual.page(0).lines.map((l) => l.text)).toEqual(["skiing skiing"]);
    expect(actual.page(0).search("skiing skiing")).toHaveLength(1);
    expect(changesOf(build(r39TwoSkiCtrl), build(actual), [])).toEqual([]);
  }

  // Round 39 #3 & #4: forward multi-fill (`[(A) -2400 (F)]` + `B` + `CDE`) and
  // interleaved fills (`[(B) -600 (D)]` + `[(C) -600 (E)]` + `[(A) -2400 (F)]`)
  // both reorder into `ABCDEF`.
  const r39AbcdefCtrl = new PdfDocument(
    pdfBytes(
      ["BT /F 20 Tf 30 200 Td (ABCDEF) Tj ET"],
      [300, 300],
      "Courier",
    ),
  );
  documents.push(r39AbcdefCtrl);
  for (const stream of [
    "BT /F 20 Tf 30 200 Td [(A) -2400 (F)] TJ ET\n" +
      "BT /F 20 Tf 42 200 Td (B) Tj ET\n" +
      "BT /F 20 Tf 54 200 Td (CDE) Tj ET",
    "BT /F 20 Tf 42 200 Td [(B) -600 (D)] TJ ET\n" +
      "BT /F 20 Tf 54 200 Td [(C) -600 (E)] TJ ET\n" +
      "BT /F 20 Tf 30 200 Td [(A) -2400 (F)] TJ ET",
  ]) {
    const actual = new PdfDocument(pdfBytes([stream], [300, 300], "Courier"));
    documents.push(actual);
    expect(actual.page(0).lines.map((l) => l.text)).toEqual(["ABCDEF"]);
    expect(actual.page(0).search("ABCDEF")).toHaveLength(1);
    expect(changesOf(build(r39AbcdefCtrl), build(actual), [])).toEqual([]);
  }

  // Round 39 #5: duplicate anchor `(A)@30` before `[(A) -600 (C)]@30` still
  // interleaves with earlier `(B)@42` into `ABC`.
  const r39DupAnchorActual = new PdfDocument(
      pdfBytes(
        [
          "BT /F 20 Tf 42 200 Td (B) Tj ET\n" +
            "BT /F 20 Tf 30 200 Td (A) Tj ET\n" +
            "BT /F 20 Tf 30 200 Td [(A) -600 (C)] TJ ET",
        ],
        [300, 300],
        "Courier",
      ),
    ),
    r39DupAnchorCtrl = new PdfDocument(
      pdfBytes(
        [
          "BT /F 20 Tf 42 200 Td (B) Tj ET\n" +
            "BT /F 20 Tf 30 200 Td [(A) -600 (C)] TJ ET\n" +
            "BT /F 20 Tf 30 200 Td (A) Tj ET",
        ],
        [300, 300],
        "Courier",
      ),
    );
  documents.push(r39DupAnchorActual, r39DupAnchorCtrl);
  expect(r39DupAnchorActual.page(0).lines.map((l) => l.text)).toEqual(["ABC"]);
  expect(r39DupAnchorActual.page(0).search("ABC")).toHaveLength(1);
  expect(
    changesOf(build(r39DupAnchorCtrl), build(r39DupAnchorActual), []),
  ).toEqual([]);

  // Round 39 #6: explicit spaces in `(A  D)` overwritten by `B@42` and `C@54`
  // are dropped when reordering into `ABCD`.
  const r39OverSpaceActual = new PdfDocument(
    pdfBytes(
      [
        "BT /F 20 Tf 42 200 Td (B) Tj ET\n" +
          "BT /F 20 Tf 54 200 Td (C) Tj ET\n" +
          "BT /F 20 Tf 30 200 Td (A  D) Tj ET",
      ],
      [300, 300],
      "Courier",
    ),
  );
  documents.push(r39OverSpaceActual);
  expect(r39OverSpaceActual.page(0).lines.map((l) => l.text)).toEqual(["ABCD"]);
  expect(r39OverSpaceActual.page(0).search("ABCD")).toHaveLength(1);
  expect(
    changesOf(build(r38MultiGapCtrl), build(r39OverSpaceActual), []),
  ).toEqual([]);

  // Round 40 #1: clipped-slot drift requires real ink overlap so cleanup does
  // not absorb a distinct `i@52` after `q 0..51.5 [(sk) -50 (i)]@31`.
  const r40ClipSkiActual = pdf(
      "BT /F 20 Tf 30 200 Td [(ski) -100 (ng)] TJ ET\n" +
        "q 0 0 51.5 300 re W n BT /F 20 Tf 31 200 Td [(sk) -50 (i)] TJ ET Q\n" +
        "BT /F 20 Tf 52 200 Td (i) Tj ET",
    ),
    r40ClipSkiCtrl = pdf(
      "BT /F 20 Tf 30 200 Td [(ski) -100 (ng)] TJ ET\n" +
        "q 0 0 51.5 300 re W n BT /F 20 Tf 31 200 Td (sk) Tj ET Q\n" +
        "BT /F 20 Tf 52 200 Td (i) Tj ET",
    );
  expect(r40ClipSkiActual.page(0).lines.map((l) => l.text)).toEqual(["skiing"]);
  expect(r40ClipSkiActual.page(0).search("skiing")).toHaveLength(1);
  expect(changesOf(build(r40ClipSkiCtrl), build(r40ClipSkiActual), [])).toEqual(
    [],
  );

  // Round 40 #2: slightly tracked simulated-bold prefix (`0.06 Tc (ll)@30` +
  // `0 Tc (llama)@30.9` in both paint orders) merges to `llama`.
  for (const [actualStream, ctrlStream] of [
    [
      "BT /F 9 Tf 0.06 Tc 30 200 Td (ll) Tj ET\nBT /F 9 Tf 0 Tc 30.9 200 Td (llama) Tj ET",
      "q 0 0 33.8 300 re W n BT /F 9 Tf 0.06 Tc 30 200 Td (llama) Tj ET Q\nBT /F 9 Tf 0 Tc 30.9 200 Td (llama) Tj ET",
    ],
    [
      "BT /F 9 Tf 0 Tc 30.9 200 Td (llama) Tj ET\nBT /F 9 Tf 0.06 Tc 30 200 Td (ll) Tj ET",
      "BT /F 9 Tf 0 Tc 30.9 200 Td (llama) Tj ET\nq 0 0 33.8 300 re W n BT /F 9 Tf 0.06 Tc 30 200 Td (llama) Tj ET Q",
    ],
  ]) {
    const actual = pdf(actualStream),
      ctrl = pdf(ctrlStream);
    expect(actual.page(0).lines.map((l) => l.text)).toEqual(["llama"]);
    expect(actual.page(0).search("ll")).toHaveLength(1);
    expect(changesOf(build(ctrl), build(actual), [])).toEqual([]);
  }

  // Round 40 #3: interleaved baseline sorting keeps backward-stepping accent +
  // base pairs (`[(\302) 650 (e)]`) atomic in both paint orders (`´ecole`).
  const r40AccentCtrl = new PdfDocument(
    pdfBytes(
      ["BT /F 20 Tf 30 200 Td [(\\302) 650 (ecole)] TJ ET"],
      [300, 300],
      "Courier",
    ),
  );
  documents.push(r40AccentCtrl);
  for (const stream of [
    "BT /F 20 Tf 30 200 Td [(\\302) 650 (e) -600 (ole)] TJ ET\nBT /F 20 Tf 41 200 Td (c) Tj ET",
    "BT /F 20 Tf 41 200 Td (c) Tj ET\nBT /F 20 Tf 30 200 Td [(\\302) 650 (e) -600 (ole)] TJ ET",
  ]) {
    const actual = new PdfDocument(pdfBytes([stream], [300, 300], "Courier"));
    documents.push(actual);
    expect(actual.page(0).search("ecole")).toHaveLength(1);
    expect(changesOf(build(r40AccentCtrl), build(actual), [])).toEqual([]);
  }

  // Round 40 #4: an unrelated same-run column gap (`[(A) -600 (C) -4000 (X)]`)
  // does not veto local interior gap recovery (`(B)@42` -> `["ABC", "X"]`).
  const r40ColCtrl = new PdfDocument(
      pdfBytes(
        ["BT /F 20 Tf 30 200 Td [(ABC) -4000 (X)] TJ ET"],
        [300, 300],
        "Courier",
      ),
    ),
    r40ColActual = new PdfDocument(
      pdfBytes(
        [
          "BT /F 20 Tf 30 200 Td [(A) -600 (C) -4000 (X)] TJ ET\n" +
            "BT /F 20 Tf 42 200 Td (B) Tj ET",
        ],
        [300, 300],
        "Courier",
      ),
    );
  documents.push(r40ColCtrl, r40ColActual);
  expect(r40ColActual.page(0).lines.map((l) => l.text)).toEqual(["ABC", "X"]);
  expect(r40ColActual.page(0).search("ABC")).toHaveLength(1);
  expect(changesOf(build(r40ColCtrl), build(r40ColActual), [])).toEqual([]);

  // Round 40 #5: whole-run matching requires real ink overlap for drifted slots
  // (`[(ski) -100 (ng)]@30` + `[(sk) -50 (i) -50 (ng)]@31` -> `skiing`).
  const r40WholeSkiActual = pdf(
      "BT /F 20 Tf 30 200 Td [(ski) -100 (ng)] TJ ET\n" +
        "BT /F 20 Tf 31 200 Td [(sk) -50 (i) -50 (ng)] TJ ET",
    ),
    r40WholeSkiCtrl = pdf(
      "BT /F 20 Tf 30 200 Td [(ski) -100 (ng)] TJ ET\n" +
        "BT /F 20 Tf 31 200 Td [(sk) -50 (i)] TJ ET\n" +
        "BT /F 20 Tf 57.44 200 Td (ng) Tj ET",
    );
  expect(r40WholeSkiActual.page(0).lines.map((l) => l.text)).toEqual([
    "skiing",
  ]);
  expect(r40WholeSkiActual.page(0).search("skiing")).toHaveLength(1);
  expect(
    changesOf(build(r40WholeSkiCtrl), build(r40WholeSkiActual), []),
  ).toEqual([]);

  // Round 40 #6: physically distant adjacent array slots (`[(ski) -2510 (i)]`
  // + `[(i) -2510 (i)]`) do not satisfy contiguous rigid consensus.
  const r40FarPairActual = pdf(
      "BT /F 20 Tf 30 200 Td [(ski) -2510 (i)] TJ ET\n" +
        "BT /F 20 Tf 52.4 200 Td [(i) -2510 (i)] TJ ET\n" +
        "BT /F 20 Tf 56.84 200 Td [(ng sk) -342 (ng)] TJ ET",
    ),
    r40FarPairCtrl = pdf(
      "BT /F 20 Tf 30 200 Td [(ski) -2510 (i)] TJ ET\n" +
        "BT /F 20 Tf 52.4 200 Td (i) Tj ET\n" +
        "BT /F 20 Tf 107.04 200 Td (i) Tj ET\n" +
        "BT /F 20 Tf 56.84 200 Td [(ng sk) -342 (ng)] TJ ET",
    );
  expect(r40FarPairActual.page(0).lines.map((l) => l.text)).toEqual([
    "skiing skiing",
  ]);
  expect(r40FarPairActual.page(0).search("skiing skiing")).toHaveLength(1);
  expect(changesOf(build(r40FarPairCtrl), build(r40FarPairActual), [])).toEqual(
    [],
  );

  // Round 40 #7: spaces overwritten during shared-anchor merging (`(A C)` +
  // `(AB)` in both paint orders) are dropped cleanly -> `ABC`.
  const r40OverAnchorCtrl = new PdfDocument(
    pdfBytes(
      [
        "BT /F 20 Tf 30 200 Td (A C) Tj ET\n" +
          "BT /F 20 Tf 30 200 Td (A) Tj ET\n" +
          "BT /F 20 Tf 42 200 Td (B) Tj ET",
      ],
      [300, 300],
      "Courier",
    ),
  );
  documents.push(r40OverAnchorCtrl);
  for (const stream of [
    "BT /F 20 Tf 30 200 Td (A C) Tj ET\nBT /F 20 Tf 30 200 Td (AB) Tj ET",
    "BT /F 20 Tf 30 200 Td (AB) Tj ET\nBT /F 20 Tf 30 200 Td (A C) Tj ET",
  ]) {
    const actual = new PdfDocument(pdfBytes([stream], [300, 300], "Courier"));
    documents.push(actual);
    expect(actual.page(0).lines.map((l) => l.text)).toEqual(["ABC"]);
    expect(actual.page(0).search("ABC")).toHaveLength(1);
    expect(
      changesOf(build(r40OverAnchorCtrl), build(actual), []).filter(
        (c) => c.effect.kind !== "visual",
      ),
    ).toEqual([]);
  }

  // Round 41 #1: tracked-narrow 0.1pt relaxation only applies to all-narrow
  // runs without ink overlap, so `[(sk) -4 (i)]@31.92` does not collapse
  // disjoint `i@52` into `i@50` of `[(ski) -100 (ng)]@30`.
  const r41SkiCtrl = pdf(
    "BT /F 20 Tf 30 200 Td [(ski) -100 (ng)] TJ ET\n" +
      "BT /F 20 Tf 31.92 200 Td (sk) Tj ET\n" +
      "BT /F 20 Tf 52 200 Td (i) Tj ET",
  );
  for (const stream of [
    "BT /F 20 Tf 30 200 Td [(ski) -100 (ng)] TJ ET\nBT /F 20 Tf 31.92 200 Td [(sk) -4 (i)] TJ ET",
    "BT /F 20 Tf 31.92 200 Td [(sk) -4 (i)] TJ ET\nBT /F 20 Tf 30 200 Td [(ski) -100 (ng)] TJ ET",
  ]) {
    const actual = pdf(stream);
    expect(actual.page(0).lines.map((l) => l.text)).toEqual(["skiing"]);
    expect(actual.page(0).search("skiing")).toHaveLength(1);
    expect(
      changesOf(build(r41SkiCtrl), build(actual), []).filter(
        (c) => c.effect.kind !== "visual",
      ),
    ).toEqual([]);
  }

  // Round 41 #2: atomic accent grouping requires overlapping character cells so
  // backward-stepped distinct letters (`[(A) -1200 (D) 1200 (C)]` + `(B)@42`)
  // still sort cleanly into `ABCD` in both paint orders (even with 0.1pt gap).
  const r41BackCtrl = new PdfDocument(
    pdfBytes(["BT /F 20 Tf 30 200 Td (ABCD) Tj ET"], [300, 300], "Courier"),
  );
  documents.push(r41BackCtrl);
  for (const stream of [
    "BT /F 20 Tf 30 200 Td [(A) -1200 (D) 1200 (C)] TJ ET\nBT /F 20 Tf 42 200 Td (B) Tj ET",
    "BT /F 20 Tf 42 200 Td (B) Tj ET\nBT /F 20 Tf 30 200 Td [(A) -1200 (D) 1200 (C)] TJ ET",
  ]) {
    const actual = new PdfDocument(pdfBytes([stream], [300, 300], "Courier"));
    documents.push(actual);
    expect(actual.page(0).lines.map((l) => l.text)).toEqual(["ABCD"]);
    expect(actual.page(0).search("ABCD")).toHaveLength(1);
    expect(changesOf(build(r41BackCtrl), build(actual), [])).toEqual([]);
  }
  const r41BackGapActual = new PdfDocument(
      pdfBytes(
        [
          "BT /F 20 Tf 30 200 Td [(A) -1205 (D) 1205 (C)] TJ ET\n" +
            "BT /F 20 Tf 42 200 Td (B) Tj ET",
        ],
        [300, 300],
        "Courier",
      ),
    ),
    r41BackGapCtrl = new PdfDocument(
      pdfBytes(
        ["BT /F 20 Tf 30 200 Td [(ABC) -5 (D)] TJ ET"],
        [300, 300],
        "Courier",
      ),
    );
  documents.push(r41BackGapActual, r41BackGapCtrl);
  expect(r41BackGapActual.page(0).lines.map((l) => l.text)).toEqual(["ABCD"]);
  expect(changesOf(build(r41BackGapCtrl), build(r41BackGapActual), [])).toEqual(
    [],
  );

  // Round 41 #3: spaces overwritten during `mergeRuns` are spliced out so a
  // third run (`(A C)` + `(AB)` + `(A CD)`) never resurrects the space.
  const r41ResurrectCtrl = new PdfDocument(
    pdfBytes(
      [
        "BT /F 20 Tf 30 200 Td (A C) Tj ET\n" +
          "BT /F 20 Tf 30 200 Td (AB) Tj ET\n" +
          "BT /F 20 Tf 30 200 Td [(A) -600 (CD)] TJ ET",
      ],
      [300, 300],
      "Courier",
    ),
  );
  documents.push(r41ResurrectCtrl);
  for (const stream of [
    "BT /F 20 Tf 30 200 Td (A C) Tj ET\nBT /F 20 Tf 30 200 Td (AB) Tj ET\nBT /F 20 Tf 30 200 Td (A CD) Tj ET",
    "BT /F 20 Tf 30 200 Td (A CD) Tj ET\nBT /F 20 Tf 30 200 Td (AB) Tj ET\nBT /F 20 Tf 30 200 Td (A C) Tj ET",
    "BT /F 20 Tf 30 200 Td (AB) Tj ET\nBT /F 20 Tf 30 200 Td (A C) Tj ET\nBT /F 20 Tf 30 200 Td (A CD) Tj ET",
  ]) {
    const actual = new PdfDocument(pdfBytes([stream], [300, 300], "Courier"));
    documents.push(actual);
    expect(actual.page(0).lines.map((l) => l.text)).toEqual(["ABCD"]);
    expect(actual.page(0).search("ABCD")).toHaveLength(1);
    expect(
      changesOf(build(r41ResurrectCtrl), build(actual), []).filter(
        (c) => c.effect.kind !== "visual",
      ),
    ).toEqual([]);
  }

  // Round 41 #5: cross-column gaps partition local segments rather than vetoing
  // fills (`[(A) -600 (C) -4000 (X)]@30` + `[(B) -4000 (W)]@42` -> `ABC`, `WX`),
  // while independent floating middle columns stay unmerged.
  const r41TwoColCtrl = new PdfDocument(
    pdfBytes(
      ["BT /F 20 Tf 30 200 Td [(ABC) -3400 (WX)] TJ ET"],
      [300, 300],
      "Courier",
    ),
  );
  documents.push(r41TwoColCtrl);
  for (const stream of [
    "BT /F 20 Tf 30 200 Td [(A) -600 (C) -4000 (X)] TJ ET\nBT /F 20 Tf 42 200 Td [(B) -4000 (W)] TJ ET",
    "BT /F 20 Tf 42 200 Td [(B) -4000 (W)] TJ ET\nBT /F 20 Tf 30 200 Td [(A) -600 (C) -4000 (X)] TJ ET",
  ]) {
    const actual = new PdfDocument(pdfBytes([stream], [300, 300], "Courier"));
    documents.push(actual);
    expect(actual.page(0).lines.map((l) => l.text)).toEqual(["ABC", "WX"]);
    expect(actual.page(0).search("ABC")).toHaveLength(1);
    expect(actual.page(0).search("WX")).toHaveLength(1);
    expect(changesOf(build(r41TwoColCtrl), build(actual), [])).toEqual([]);
  }
  const r41FloatCol = new PdfDocument(
    pdfBytes(
      [
        "BT /F 20 Tf 30 200 Td [(Left) -5000 (Right)] TJ ET\n" +
          "BT /F 20 Tf 115 200 Td (Mid) Tj ET",
      ],
      [300, 300],
      "Courier",
    ),
  );
  documents.push(r41FloatCol);
  expect(r41FloatCol.page(0).lines.map((l) => l.text)).toEqual([
    "Left",
    "Right",
    "Mid",
  ]);

  // Round 41 #6: stale PDFium-generated spaces are cleared when a gap is filled
  // via interleaved clustering or `mergeRuns` (`[(A) -605 (C)]` + `(B)`/`(AB)`).
  const r41GenSpaceCtrl = new PdfDocument(
    pdfBytes(
      ["BT /F 20 Tf 30 200 Td [(AB) -5 (C)] TJ ET"],
      [300, 300],
      "Courier",
    ),
  );
  documents.push(r41GenSpaceCtrl);
  for (const stream of [
    "BT /F 20 Tf 30 200 Td [(A) -605 (C)] TJ ET\nBT /F 20 Tf 42 200 Td (B) Tj ET",
    "BT /F 20 Tf 42 200 Td (B) Tj ET\nBT /F 20 Tf 30 200 Td [(A) -605 (C)] TJ ET",
  ]) {
    const actual = new PdfDocument(pdfBytes([stream], [300, 300], "Courier"));
    documents.push(actual);
    expect(actual.page(0).lines.map((l) => l.text)).toEqual(["ABC"]);
    expect(actual.page(0).search("ABC")).toHaveLength(1);
    expect(changesOf(build(r41GenSpaceCtrl), build(actual), [])).toEqual([]);
  }
  for (const stream of [
    "BT /F 20 Tf 30 200 Td [(A) -605 (C)] TJ ET\nBT /F 20 Tf 30 200 Td (AB) Tj ET",
    "BT /F 20 Tf 30 200 Td (AB) Tj ET\nBT /F 20 Tf 30 200 Td [(A) -605 (C)] TJ ET",
  ]) {
    const actual = new PdfDocument(pdfBytes([stream], [300, 300], "Courier"));
    documents.push(actual);
    expect(actual.page(0).lines.map((l) => l.text)).toEqual(["ABC"]);
    expect(actual.page(0).search("ABC")).toHaveLength(1);
    expect(
      changesOf(build(r41GenSpaceCtrl), build(actual), []).filter(
        (c) => c.effect.kind !== "visual",
      ),
    ).toEqual([]);
  }

  // Round 42 regression guards:
  // 1) Tracked overprints with mixed ink-hitting + narrow letters (`all` + `alligator`).
  for (const stream of [
    "BT /F 9 Tf 0.06 Tc 30 200 Td (all) Tj ET\nBT /F 9 Tf 0 Tc 30.9 200 Td (alligator) Tj ET",
    "BT /F 9 Tf 0 Tc 30.9 200 Td (alligator) Tj ET\nBT /F 9 Tf 0.06 Tc 30 200 Td (all) Tj ET",
  ]) {
    const actual = pdf(stream);
    expect(actual.page(0).lines.map((l) => l.text)).toEqual(["alligator"]);
    expect(actual.page(0).search("alligator")).toHaveLength(1);
  }
  // 2) Unclipped wide-offset duplicates suppressed by PDFium stay a single line.
  for (const stream of [
    "BT /F 9 Tf 30 200 Td (HELLO) Tj ET\nBT /F 9 Tf 32 200 Td (HELLO) Tj ET",
    "BT /F 9 Tf 32 200 Td (HELLO) Tj ET\nBT /F 9 Tf 30 200 Td (HELLO) Tj ET",
  ]) {
    const actual = pdf(stream);
    expect(actual.page(0).lines.map((l) => l.text)).toEqual(["HELLO"]);
    expect(actual.page(0).search("HELLO")).toHaveLength(1);
  }
  // 3) Space clearing preserves genuine tight word boundaries (`0.18 em` in `Go now`).
  const r42WordSpaceCtrl = new PdfDocument(
    pdfBytes(
      ["BT /F 20 Tf 30 200 Td [(Go) -180 (now)] TJ ET"],
      [300, 300],
      "Courier",
    ),
  );
  documents.push(r42WordSpaceCtrl);
  for (const stream of [
    "BT /F 20 Tf 30 200 Td [(G) -780 (now)] TJ ET\nBT /F 20 Tf 42 200 Td (o) Tj ET",
    "BT /F 20 Tf 42 200 Td (o) Tj ET\nBT /F 20 Tf 30 200 Td [(G) -780 (now)] TJ ET",
  ]) {
    const actual = new PdfDocument(pdfBytes([stream], [300, 300], "Courier"));
    documents.push(actual);
    expect(actual.page(0).lines.map((l) => l.text)).toEqual(["Go now"]);
    expect(actual.page(0).search("Go now")).toHaveLength(1);
    expect(changesOf(build(r42WordSpaceCtrl), build(actual), [])).toEqual([]);
  }
  for (const stream of [
    "BT /F 20 Tf 30 200 Td [(G) -780 (now)] TJ ET\nBT /F 20 Tf 30 200 Td (Go) Tj ET",
    "BT /F 20 Tf 30 200 Td (Go) Tj ET\nBT /F 20 Tf 30 200 Td [(G) -780 (now)] TJ ET",
  ]) {
    const actual = new PdfDocument(pdfBytes([stream], [300, 300], "Courier"));
    documents.push(actual);
    expect(actual.page(0).lines.map((l) => l.text)).toEqual(["Go now"]);
    expect(actual.page(0).search("Go now")).toHaveLength(1);
    expect(
      changesOf(build(r42WordSpaceCtrl), build(actual), []).filter(
        (c) => c.effect.kind !== "visual",
      ),
    ).toEqual([]);
  }
});
