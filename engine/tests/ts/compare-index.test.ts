import { expect, it } from "vitest";
import {
  INDEX_CONCURRENCY,
  indexDoc,
  indexOrder,
  pageText,
  wordsOfPage,
  type IndexableDoc,
} from "../../src/web/compare-index.ts";
import type { PlacedChange } from "../../src/web/paper.ts";
import type { Rect, Strip } from "../../src/types.ts";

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
const change = (index: number, before: Strip[], after: Strip[]): PlacedChange => ({
  index,
  block: { kind: "change", units: [String(index)], before, after, identical: false },
});

// A fake PDF whose pages hand out their words after a delay, recording how
// many extractions are in flight at once and in what order pages start.
function fakeDoc(pages: string[][], delay = 0) {
  let inFlight = 0, peak = 0;
  const started: number[] = [];
  const doc: IndexableDoc = {
    pdf: {
      numPages: pages.length,
      async getPage(number) {
        await new Promise((resolve) => setTimeout(resolve, delay));
        return {
          async getTextContent() {
            inFlight++;
            peak = Math.max(peak, inFlight);
            started.push(number - 1);
            await new Promise((resolve) => setTimeout(resolve, delay));
            inFlight--;
            return { items: pages[number - 1].map((str) => ({ str })) };
          },
        };
      },
    },
    contents: new Map(),
    labels: null,
    words: new Array(pages.length).fill(null),
  };
  return { doc, peak: () => peak, started };
}

it("extracts the change pages first, then the rest in ascending order", () => {
  const doc = { pdf: { numPages: 6 }, labels: null };
  const changes = [change(0, [strip([0, 10, 50, 30], 5)], [strip([0, 10, 50, 30], 2)]), change(1, [strip([0, 40, 50, 60], 5)], [])];
  expect(indexOrder(doc, changes, "before")).toEqual([4, 0, 1, 2, 3, 5]);
  expect(indexOrder(doc, changes, "after")).toEqual([1, 0, 2, 3, 4, 5]);
});

it("ignores identical changes and strips without a page position", () => {
  const doc = { pdf: { numPages: 4 }, labels: null };
  const placed = { ...change(0, [strip([0, 10, 50, 30], 3)], [strip([0, 10, 50, 30], 3)]), block: { ...change(0, [], []).block, identical: true } };
  const unplaced = { ...change(1, [], [strip([0, 10, 50, 30], 2)]), block: { ...change(1, [], []).block, after: [{ ...strip([0, 10, 50, 30], 2), top: undefined }] } };
  expect(indexOrder(doc, [placed, unplaced], "after")).toEqual([0, 1, 2, 3]);
});

it("uses page labels to place a strip, as the full paper does", () => {
  const doc = { pdf: { numPages: 4 }, labels: ["cover", "1", "2", "3"] };
  const changes = [change(0, [], [strip([0, 10, 50, 30], 1, "2")])];
  expect(indexOrder(doc, changes, "after")).toEqual([2, 0, 1, 3]);
});

it("bounds how many pages are extracted at once", async () => {
  const { doc, peak, started } = fakeDoc(Array.from({ length: 10 }, (_, i) => [`page${i + 1}`]), 5);
  await indexDoc(doc, indexOrder(doc, [], "after"), new AbortController().signal);
  expect(peak()).toBeLessThanOrEqual(INDEX_CONCURRENCY);
  expect(peak()).toBeGreaterThan(1);
  expect(doc.words).toEqual(Array.from({ length: 10 }, (_, i) => [`page${i + 1}`]));
  // Every page of the first batch starts before any page of the second.
  expect(started.slice(0, INDEX_CONCURRENCY).sort((a, b) => a - b)).toEqual([0, 1]);
  expect(started[INDEX_CONCURRENCY]).toBe(2);
});

it("extracts the pages of the changes before the pages without them", async () => {
  const { doc, started } = fakeDoc(Array.from({ length: 6 }, (_, i) => [`page${i + 1}`]), 2);
  const changes = [change(0, [], [strip([0, 10, 50, 30], 5)])];
  await indexDoc(doc, indexOrder(doc, changes, "after"), new AbortController().signal);
  expect(started[0]).toBe(4);
  expect(started.slice(0, 2).sort((a, b) => a - b)).toEqual([0, 4]);
  expect(started.slice(2).sort((a, b) => a - b)).toEqual([1, 2, 3, 5]);
});

it("reuses the pages already indexed instead of extracting them again", async () => {
  const { doc, started } = fakeDoc([["one"], ["two"], ["three"]]);
  doc.words[0] = ["one"];
  await indexDoc(doc, indexOrder(doc, [], "before"), new AbortController().signal);
  expect(started).not.toContain(0);
  expect(doc.words).toEqual([["one"], ["two"], ["three"]]);
});

it("counts a page whose text cannot be extracted as an empty page", async () => {
  const doc: IndexableDoc = {
    pdf: {
      numPages: 2,
      async getPage(number) {
        if (number === 2) throw new Error("broken page");
        return { async getTextContent() { return { items: [{ str: "Ok" }] }; } };
      },
    },
    contents: new Map(),
    labels: null,
    words: [null, null],
  };
  const original = console.error;
  console.error = () => {};
  try {
    await indexDoc(doc, indexOrder(doc, [], "after"), new AbortController().signal);
    expect(doc.words).toEqual([["ok"], []]);
  } finally {
    console.error = original;
  }
});

it("lowercases page words and drops punctuation and non-text items", () => {
  expect(wordsOfPage([{ str: "Hello, World!" }, { str: "中文 42" }, { width: 10 }, { str: 7 }])).toEqual(["hello", "world", "中文", "42"]);
});

it("prioritizes the current change and respects repeated physical labels", () => {
  const doc = { pdf: { numPages: 4 }, labels: ["1", "2", "1", "2"] };
  const changes = [change(0, [], [strip([0, 0, 20, 20], 1)]), change(1, [], [strip([0, 0, 20, 20], 3, "1")])];
  expect(indexOrder(doc, changes, "after", undefined, 1)).toEqual([2, 0, 1, 3]);
});

it("stops between opening a page and extracting its text", async () => {
  const { doc, started } = fakeDoc([["one"], ["two"], ["three"]]);
  const controller = new AbortController();
  const pending = indexDoc(doc, [0, 1, 2], controller.signal);
  controller.abort();
  await pending;
  expect(started).toEqual([]);
  expect(doc.words).toEqual([null, null, null]);
});

it("shares concurrent text reads, retries failures and bounds the glyph cache", async () => {
  const cache = new Map<number, Promise<number>>();
  let calls = 0;
  const page = { getTextContent: async () => ++calls };
  const first = pageText(cache, 0, page);
  expect(pageText(cache, 0, page)).toBe(first);
  await expect(first).resolves.toBe(1);
  await expect(pageText(cache, 1, { getTextContent: async () => { throw Error("failed"); } })).rejects.toThrow();
  await expect(pageText(cache, 1, page)).resolves.toBe(2);
  for (let i = 2; i < 20; i++) await pageText(cache, i, page);
  expect(cache.size).toBe(8);
  expect(cache.has(0)).toBe(false);
});
