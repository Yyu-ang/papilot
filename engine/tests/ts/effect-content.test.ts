import { pdfBytes } from "../pdf.ts";
import { afterEach, expect, it } from "vitest";
import { PdfDocument } from "../../src/render/pdf.ts";
import {
  allDifferences,
  differences,
  shownBy,
  words,
} from "../../src/render/effects.ts";
import type { Build } from "../../src/render/locate.ts";

const documents: PdfDocument[] = [];
afterEach(() => documents.splice(0).forEach((document) => document.close()));

function build(
  pages: string[][],
  color = "0 0 0",
  fontName = "Helvetica",
  paint = 0,
) {
  const streams: string[] = [];
  for (const lines of pages) {
    const content =
      `BT /F 12 Tf ${paint} Tr ${color} rg 40 500 Td 20 TL ` +
      lines
        .map(
          (line, i) =>
            (i ? "T* " : "") + "(" + line.replace(/[()\\]/g, "\\$&") + ") Tj",
        )
        .join("\n") +
      " ET";
    streams.push(content);
  }
  const document = new PdfDocument(pdfBytes(streams, undefined, fontName));
  documents.push(document);
  return { document } as Build;
}
const changedText = (a: Build, b: Build) => {
  const left = words(a),
    right = words(b);
  return differences(left, right).map((e) => ({
    old: left.tokens
      .slice(...e.old)
      .map((t) => t.text)
      .join(" "),
    new: right.tokens
      .slice(...e.new)
      .map((t) => t.text)
      .join(" "),
  }));
};
function math(content: string) {
  const document = new PdfDocument(
    pdfBytes([`BT /F 12 Tf 40 500 Td ${content} ET`]),
  );
  documents.push(document);
  return { document } as Build;
}
it("does not change the appearance of existing glyphs when added math shifts the modal baseline", () => {
  const old = math("(base ) Tj 6 Ts (n ) Tj"),
    next = math("(base ) Tj 6 Ts (n +abc) Tj");
  const effects = allDifferences(words(old), words(next));
  expect(effects.length).toBeGreaterThan(0);
  expect(effects.some((e) => e.kind === "visual")).toBe(false);
});
it("distinguishes two different script placements during attribution", () => {
  const script = (rise: number) =>
      math(
        `(The stable base x) Tj /F 8 Tf ${rise} Ts (2) Tj 0 Ts /F 12 Tf ( stays here.) Tj`,
      ),
    old = script(5),
    variant = script(2),
    final = script(-3),
    effects = allDifferences(words(old), words(final));
  expect(effects.some((e) => e.kind === "visual")).toBe(true);
  expect(shownBy(old, variant, effects, final).every((s) => !s)).toBe(true);
  expect(shownBy(old, final, effects, final).every(Boolean)).toBe(true);
});
it.each([false, true])(
  "retains repeated edge body text, including page-label-like numbers (%s)",
  (numbered) => {
    const pages = (word: string) =>
      [1, 2].map((n) => [
        `Statement ${numbered ? n + " " : ""}${word}.`,
        "Distinct body context.",
      ]);
    expect(changedText(build(pages("holds")), build(pages("fails")))).toEqual([
      { old: "holds", new: "fails" },
      { old: "holds", new: "fails" },
    ]);
  },
);
it("retains the unchanged page when repeated body text stops recurring", () => {
  expect(
    changedText(
      build([["The statement holds."], ["The statement holds."]]),
      build([["The statement fails."], ["The statement holds."]]),
    ),
  ).toEqual([{ old: "holds", new: "fails" }]);
});
it("keeps exact marks when an edge-like body line changes classification", () => {
  expect(
    changedText(
      build([
        ["Statement 1 holds.", "Alpha body."],
        ["Statement 2 holds.", "Beta body."],
      ]),
      build([
        ["Statement 1 fails.", "Alpha body."],
        ["Statement 2 holds.", "Beta body."],
      ]),
    ),
  ).toEqual([{ old: "holds", new: "fails" }]);
});
it("compares running-header edits instead of deleting their text", () => {
  expect(
    changedText(
      build([
        ["1 OLD", "First body."],
        ["2 OLD", "Second body."],
      ]),
      build([
        ["1 NEW", "First body."],
        ["2 NEW", "Second body."],
      ]),
    ),
  ).toEqual([
    { old: "OLD", new: "NEW" },
    { old: "OLD", new: "NEW" },
  ]);
});
it("requires the exact final effect when assigning an indirect change", () => {
  const old = build([["The statement is stable."]]),
    variant = build([["The statement is broken."]]),
    final = build([["The statement is final."]]),
    effects = allDifferences(words(old), words(final));
  expect(shownBy(old, variant, effects, final)).toEqual([false]);
  expect(shownBy(old, final, effects, final)).toEqual([true]);
});
it("reports color and font changes independently of unchanged words and wrapping", () => {
  const old = build([["The statement remains readable."]]);
  expect(
    allDifferences(
      words(old),
      words(build([["The statement", "remains readable."]])),
    ),
  ).toEqual([]);
  for (const next of [
    build([["The statement", "remains readable."]], "1 0 0"),
    build([["The statement", "remains readable."]], "0 0 0", "Helvetica-Bold"),
  ]) {
    const effects = allDifferences(words(old), words(next));
    expect(effects.length).toBeGreaterThan(0);
    expect(effects.every((e) => e.kind === "visual")).toBe(true);
  }
});
it("checks actual glyphs when distinct fonts report the same name", () => {
  const sameNamedFont = (glyphProgram: string) => {
    const document = new PdfDocument(
      pdfBytes(["BT /F 16 Tf 40 500 Td (A) Tj ET"], [600, 600], "Helvetica", (ctx) => ({
        Font: {
          F: {
            Type: "Font",
            Subtype: "Type3",
            Name: "SharedFont",
            FontBBox: [0, 0, 700, 700],
            FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
            CharProcs: { A: ctx.register(ctx.stream(`700 0 d0 ${glyphProgram}`)) },
            Encoding: { Type: "Encoding", Differences: [65, "A"] },
            FirstChar: 65,
            LastChar: 65,
            Widths: [700],
            Resources: {},
            ToUnicode: ctx.register(
              ctx.stream("begincmap\n1 begincodespacerange\n<00> <FF>\nendcodespacerange\n1 beginbfchar\n<41> <0041>\nendbfchar\nendcmap"),
            ),
          },
        },
      })),
    );
    documents.push(document);
    return { document } as Build;
  };
  const old = sameNamedFont("0 0 600 700 re f"),
    next = sameNamedFont("0 0 250 700 re f");
  expect(
    allDifferences(words(old), words(next)).some((e) => e.kind === "visual"),
  ).toBe(true);
});
it("does not report a font change when the visible ink is unchanged", () => {
  expect(
    allDifferences(
      words(build([["Invisible words."]], "1 1 1")),
      words(build([["Invisible words."]], "1 1 1", "Helvetica-Bold")),
    ),
  ).toEqual([]);
});
it("retains small visible color changes without a contrast cutoff", () => {
  expect(
    allDifferences(
      words(build([["A small color change."]])),
      words(build([["A small color change."]], "0.01 0.01 0.01")),
    ).some((e) => e.kind === "visual"),
  ).toBe(true);
});
it("retains text paint changes even when the words and font are identical", () => {
  const old = build([["The visible statement remains here."]]),
    next = build(
      [["The visible statement remains here."]],
      "0 0 0",
      "Helvetica",
      1,
    );
  expect(
    allDifferences(words(old), words(next)).some((e) => e.kind === "visual"),
  ).toBe(true);
});
