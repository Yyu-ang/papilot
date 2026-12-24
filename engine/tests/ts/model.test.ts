import { it, expect } from "vitest";
import {
  nextPending,
  pendingUnits,
  progress,
  mixedKey,
  resolvedSide,
  stopState,
  visibleStop,
  wordDiff,
  buildStops,
  changeKinds,
  commentScope,
  stripQuote,
  waitingDiffPreview,
} from "../../src/web/model.ts";
import type { RenderedRound, Decision, ChangeBlock, Unit } from "../../src/types.ts";
const change = (units: string[]): ChangeBlock => ({
  kind: "change",
  units,
  before: [],
  after: [],
  identical: false,
});
const detail: RenderedRound = {
  units: {},
  sections: [
    {
      node: "one",
      number: "1",
      title: "One",
      blocks: [change(["c002"]), { kind: "gap" }, change(["c001", "c003"])],
    },
    { node: "two", number: "2", title: "Two", blocks: [change(["c003"])] },
  ],
  loose: [change(["c004"])],
};
it("navigates in document order with unique stops and wraps pending edits", () => {
  const stops = buildStops(detail),
    decisions: Record<string, Decision> = {
      c001: "pending",
      c002: "accepted",
      c003: "commented",
      c004: "pending",
    };
  expect(stops.map((s) => s.units)).toEqual([
    ["c002"],
    ["c001", "c003"],
    ["c003"],
    ["c004"],
  ]);
  expect(new Set(stops.map((s) => s.key)).size).toBe(4);
  expect(nextPending(stops, decisions)).toBe(1);
  expect(nextPending(stops, decisions, 1)).toBe(3);
  expect(nextPending(stops, decisions, 3)).toBe(1);
  expect(pendingUnits(stops[1], decisions)).toEqual(["c001"]);
});
it("a block decided with accepted and rejected edits builds with each accepted option's wording", () => {
  const decisions: Record<string, Decision> = { a: "accepted", b: "rejected", c: "accepted", d: "pending" };
  expect(mixedKey(3, 0, ["a"], decisions)).toBeNull();
  expect(mixedKey(3, 0, ["b"], decisions)).toBeNull();
  expect(mixedKey(3, 0, ["a", "c"], decisions, { c: "Procedure" })).toBeNull();
  expect(mixedKey(3, 0, ["a", "d"], decisions)).toBeNull();
  expect(mixedKey(3, 0, ["b", "a"], decisions)).toBe("3:0:a");
  // Choosing another option asks for another build.
  const worded = mixedKey(3, 1, ["a", "b"], decisions, { a: "Procedure" });
  expect(worded).toBe('3:1:a:[["a","Procedure"]]');
  expect(mixedKey(3, 1, ["a", "b"], decisions, { a: "Technique" })).not.toBe(worded);
  expect(mixedKey(3, 1, ["a", "b"], decisions, { b: "unused" })).toBe("3:1:a");
});
it("resolved blocks show chosen versions and counts remain source-unit based", () => {
  const decisions: Record<string, Decision> = {
    a: "accepted",
    b: "rejected",
    c: "commented",
    d: "pending",
  };
  expect(resolvedSide(["a"], decisions)).toBe("after");
  expect(resolvedSide(["b"], decisions)).toBe("before");
  expect(resolvedSide(["a", "b"], decisions)).toBeUndefined();
  expect(stopState(["a", "b"], decisions)).toBe("mixed");
  expect(stopState(["a", "d"], decisions)).toBe("pending");
  expect(progress(decisions)).toEqual({
    accepted: 1,
    rejected: 1,
    commented: 1,
    pending: 1,
    total: 4,
    decided: 3,
  });
});
it("pending navigation wraps within the focused units and skips unrelated pending edits", () => {
  const stops = buildStops(detail), decisions: Record<string, Decision> = {
    c001: "pending", c002: "pending", c003: "accepted", c004: "pending",
  };
  expect(nextPending(stops, decisions, -1, ["c001", "c004"])).toBe(1);
  expect(nextPending(stops, decisions, 1, ["c001", "c004"])).toBe(3);
  expect(nextPending(stops, decisions, 3, ["c001", "c004"])).toBe(1);
  expect(nextPending(stops, decisions, 0, ["c003"])).toBe(-1);
  expect(nextPending(stops, decisions, 0, [])).toBe(-1);
});
it("scoped comments quote only the selected source units, including deletions", () => {
  const unit = { id: "c001", file: "main.tex", status: "modified", old_start: 9, old_end: 9, new_start: 10, new_end: 10, old_text: "fast", new_text: "efficient" } as Unit;
  expect(commentScope([unit])).toEqual({ where: "After · main.tex:10", quote: "efficient" });
  expect(commentScope([{ ...unit, new_text: "" }])).toEqual({ where: "Before · main.tex:9", quote: "fast" });
});
it("keeps selected stop during scrolling when it remains visible", () => {
  const regions = [
    { index: 0, top: 85, bottom: 276 },
    { index: 1, top: 427, bottom: 618 },
  ];
  expect(visibleStop(regions, 1, 70, 645)).toBe(1);
  expect(visibleStop(regions, 1, 70, 400)).toBe(0);
  expect(visibleStop(regions, 0, 300, 645)).toBe(1);
});
it("source diff scales to long changes without marking shared context", () => {
  const text = Array.from({ length: 2000 }, (_, i) => `w${i}`).join(" ");
  expect(
    wordDiff(text, text.replace("w1000", "changed"))
      .filter((p) => p.type !== "equal")
      .map((p) => p.text),
  ).toEqual(["w1000", "changed"]);
});
it("labels a change invisible only when none of its edits shows", () => {
  expect(changeKinds([{ visual: "text" }, { visual: "identical" }])).toEqual([]);
  expect(changeKinds([{ visual: "layout" }, { visual: "unmapped" }])).toEqual(["layout"]);
  expect(changeKinds([{ visual: "identical" }])).toEqual(["identical"]);
  expect(changeKinds([{ visual: "identical" }, {}])).toEqual(["identical", "unmapped"]);
  // Moved text is marked on the page, so the change is visible.
  expect(changeKinds([{ visual: "position" }, { visual: "identical" }])).toEqual([]);
  // An unmapped edit whose effects show elsewhere is not "Source only".
  expect(changeKinds([{ visual: "unmapped", effects: { total: 1, shown: [] } }])).toEqual([]);
});

it("quotes the words a change's crops print, line by line", () => {
  const line = (text: string) => ({ text, chars: [] });
  const strip = (text: string[] | undefined, src = "crop.png") => ({ src, clean: "", width: 1, height: 1, page: 0, label: "1", text: text?.map(line) });
  expect(stripQuote([strip(["The NEW wording of", "this  sentence "]), strip(["continues here."])]))
    .toBe("The NEW wording of this sentence continues here.");
  // A word TeX broke at a line end reads whole where the source has it so;
  // a hyphenated word keeps its hyphen, and a spaced dash its spaces.
  expect(stripQuote([strip(["the algo-", "rithm keeps sub-", "typing and a dash -", "here"])], "The \\emph{algorithm} keeps sub-typing"))
    .toBe("the algorithm keeps sub-typing and a dash - here");
  expect(stripQuote([strip(["shown"]), strip(["blanked under a preview"], "")])).toBe("shown");
  // A line reads as its glyphs when it has them.
  expect(stripQuote([{ ...strip(undefined), text: [{ chars: [{ text: "G" }, { text: "o" }] } as never] }])).toBe("Go");
  // A shown crop without a text layer leaves the quote to the source.
  expect(stripQuote([strip(["half of it"]), strip(undefined)])).toBe("");
});

it("builds bounded, Unicode-safe waiting diff previews that keep both sides of long replacements", () => {
  // Long CJK replacement must not crowd out the insertion or drop truncation ellipsis.
  const cjk = waitingDiffPreview([
    { kind: "text", old_text: "甲".repeat(180), new_text: "乙" },
  ]);
  expect(cjk.some((part) => part.type === "del" && part.text.endsWith("…"))).toBe(true);
  expect(cjk.some((part) => part.type === "ins" && part.text === "乙")).toBe(true);

  // Very long replacements on both sides stay bounded and preserve both del and ins.
  const longProse = waitingDiffPreview([
    {
      kind: "text",
      old_text: "old sentence with many words ".repeat(20),
      new_text: "new revised wording with details ".repeat(20),
    },
  ]);
  expect(longProse.some((part) => part.type === "del" && part.text.endsWith("…"))).toBe(true);
  expect(longProse.some((part) => part.type === "ins" && part.text.endsWith("…"))).toBe(true);

  // Astral Unicode characters (surrogate pairs) must never be split at prefix or cap boundaries.
  const hasLoneSurrogate = (text: string) =>
    /(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?:[^\uDC00-\uDFFF]|$)/.test(text);
  const astralPrefix = waitingDiffPreview([
    { kind: "text", old_text: `${"𝐀".repeat(40)} alpha`, new_text: `${"𝐀".repeat(40)} beta` },
  ]);
  expect(astralPrefix.every((part) => !hasLoneSurrogate(part.text))).toBe(true);
  expect(astralPrefix.some((part) => part.type === "del" && part.text.includes("alpha"))).toBe(true);
  expect(astralPrefix.some((part) => part.type === "ins" && part.text.includes("beta"))).toBe(true);

  const astralInsert = waitingDiffPreview([
    { kind: "text", old_text: "", new_text: "🎉".repeat(200) },
  ]);
  expect(astralInsert).toHaveLength(1);
  expect(astralInsert[0].type).toBe("ins");
  expect(hasLoneSurrogate(astralInsert[0].text)).toBe(false);
  expect(astralInsert[0].text.endsWith("…")).toBe(true);

  // Binary units produce no text preview so the card keeps its visible waiting label.
  expect(waitingDiffPreview([{ kind: "binary", old_text: "x", new_text: "y" }])).toEqual([]);

  // Preview output must strictly respect the 180-code-point budget, even when 1 code point remains.
  const tightBudget = waitingDiffPreview([
    {
      kind: "text",
      old_text: `${"x".repeat(70)} ${"b".repeat(60)}`,
      new_text: `${"y".repeat(90)} ${"b".repeat(60)} now`,
    },
  ]);
  const codePointLength = (parts: { text: string }[]) =>
    parts.reduce((sum, part) => sum + Array.from(part.text).length, 0);
  expect(codePointLength(tightBudget)).toBeLessThanOrEqual(180);
  expect(codePointLength(cjk)).toBeLessThanOrEqual(180);
  expect(codePointLength(longProse)).toBeLessThanOrEqual(180);
});
