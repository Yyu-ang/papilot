import type { PageColumnLayout } from "../types.ts";
import { locator, pageReferences, type PlacedChange } from "./paper.ts";

// Two background reads per document leave room for visible page rendering.
export const INDEX_CONCURRENCY = 2;

// The part of a PDF's document the index reads: the page count, the labels
// that place a strip on its page, and the words extracted so far.
export interface IndexableDoc<T extends { items: unknown[] } = { items: unknown[] }> {
  pdf: { numPages: number; getPage(page: number): Promise<{ getTextContent(): Promise<T> }> };
  contents: Map<number, Promise<T>>;
  labels: string[] | null;
  words: (string[] | null)[];
}

// The text layer and the index often request the same page together. Retain
// only a small window of full glyph data; the word index lives with the PDF.
export function pageText<T>(cache: Map<number, Promise<T>>, index: number, page: { getTextContent(): Promise<T> }): Promise<T> {
  const hit = cache.get(index);
  if (hit) {
    cache.delete(index);
    cache.set(index, hit);
    return hit;
  }
  const pending = page.getTextContent();
  cache.set(index, pending);
  pending.then(() => {
    while (cache.size > 8) cache.delete(cache.keys().next().value!);
  }, () => {
    if (cache.get(index) === pending) cache.delete(index);
  });
  return pending;
}

export type IndexSide = "before" | "after";

// The pages whose words a version's change strips sit on, then the rest, in
// ascending order. Those strips' words are needed first so a modification's
// text is ready as soon as it is shown.
export function indexOrder(doc: { pdf: Pick<IndexableDoc["pdf"], "numPages">; labels: string[] | null }, changes: PlacedChange[], side: IndexSide, pageColumns?: readonly PageColumnLayout[], current?: number): number[] {
  const find = locator(doc.pdf.numPages, doc.labels, pageReferences(changes, side, pageColumns));
  const priority = new Set<number>(), selected = new Set<number>();
  for (const { block, index } of changes) {
    if (block.identical) continue;
    for (const strip of block[side]) {
      if (strip.top === undefined) continue;
      const page = find(strip);
      if (page >= 0) { priority.add(page); if (index === current) selected.add(page); }
    }
  }
  return [...priority].sort((a, b) => Number(selected.has(b)) - Number(selected.has(a)) || a - b).concat(Array.from({ length: doc.pdf.numPages }, (_, i) => i).filter((i) => !priority.has(i)));
}

// The words of a page, lowercased: what pairing compares between versions.
export function wordsOfPage(items: unknown[]): string[] {
  return items.flatMap((item) => item && typeof item === "object" && "str" in item && typeof item.str === "string"
    ? item.str.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
    : []);
}

// Two workers per side. Stop taking pages when the comparison is hidden or replaced.
export async function indexDoc(doc: IndexableDoc, order: number[], signal: AbortSignal) {
  let cursor = 0;
  const worker = async () => {
    while (!signal.aborted && cursor < order.length) {
      const index = order[cursor++];
      if (doc.words[index] !== null) continue;
      try {
        const page = await doc.pdf.getPage(index + 1);
        if (signal.aborted) return;
        const content = await pageText(doc.contents, index, page);
        if (!signal.aborted) doc.words[index] = wordsOfPage(content.items);
      } catch (failure) {
        if (signal.aborted) return;
        doc.words[index] = [];
        console.error(failure);
      }
      if (!signal.aborted) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  };
  await Promise.all(Array.from({ length: INDEX_CONCURRENCY }, worker));
}
