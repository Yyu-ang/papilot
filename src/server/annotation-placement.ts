import { createHash } from 'node:crypto';
import type { Annotation } from '../shared.ts';

type Rect = Annotation['rect'];
interface Page {
  bounds: Rect;
  lines: { chars: { text: string; rect: Rect }[] }[];
  raster(clip: Rect, scale: number): { width: number; height: number; pixels: Uint8Array };
}
interface Document { length: number; page(index: number): Page }
export type AnnotationPlacement = Pick<Annotation, 'page' | 'rect' | 'rects'>;
/** The one folding quote searches share: compatibility forms (ligatures)
 *  unfold, whitespace and soft hyphens vanish, so a quote taken from HTML
 *  matches the same words set across printed lines. */
export const normalizeQuoteText = (text: string) => text.normalize('NFKC').replace(/[\s\u00ad]/gu, '');
const normalize = normalizeQuoteText;
const contains = (rect: Rect, glyph: Rect) => {
  const x = (glyph[0] + glyph[2]) / 2, y = (glyph[1] + glyph[3]) / 2;
  return x >= rect[0] && x <= rect[2] && y >= rect[1] && y <= rect[3];
};
const union = (rects: Rect[]): Rect => [Math.min(...rects.map(r => r[0])), Math.min(...rects.map(r => r[1])), Math.max(...rects.map(r => r[2])), Math.max(...rects.map(r => r[3]))];

function readText(page: Page) {
  const glyphs: { rect: Rect; line: number }[] = [];
  let text = '';
  page.lines.forEach((line, number) => line.chars.forEach(char => {
    const value = normalize(char.text);
    text += value;
    // String.indexOf uses UTF-16 offsets, including for supplementary glyphs.
    for (let unit = 0; unit < value.length; unit++) glyphs.push({ rect: char.rect, line: number });
  }));
  return { text, glyphs, bounds: page.bounds };
}

/** One printed occurrence of a quote: its bounding box, one box per
 *  printed line it crosses, and the normalized text around it, so a
 *  repeated quote can be told apart by the context the note stored. */
export interface PassageOccurrence { rect: Rect; rects: Rect[]; before: string; after: string }
export function passageOccurrences(page: Page, quote: string): PassageOccurrence[] {
  const needle = normalize(quote), hits: PassageOccurrence[] = [];
  if (!needle) return hits;
  const { text, glyphs } = readText(page);
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) {
    const lines = new Map<number, Rect[]>();
    for (const glyph of glyphs.slice(at, at + needle.length))
      lines.set(glyph.line, [...(lines.get(glyph.line) || []), glyph.rect]);
    const rects = [...lines.values()].map(union);
    hits.push({
      rect: union(rects), rects,
      before: text.slice(Math.max(0, at - 64), at),
      after: text.slice(at + needle.length, at + needle.length + 64),
    });
  }
  return hits;
}

// A quote can cross printed lines. Return one box for the whole occurrence.
export function passageRects(page: Page, quote: string) {
  return passageOccurrences(page, quote).map(hit => hit.rect);
}

// Cache page evidence for the lifetime of one reconciliation batch. Pixel
// fingerprints ignore PDF timestamps and IDs but include figures and colors.
export class AnnotationPages {
  private hashes = new Map<number, string>();
  private texts = new Map<number, ReturnType<typeof readText>>();
  constructor(readonly document: Document) {}
  hash(index: number) {
    let hash = this.hashes.get(index);
    if (!hash) {
      const page = this.document.page(index), raster = page.raster(page.bounds, 1);
      hash = createHash('sha256').update(JSON.stringify([page.bounds, raster.width, raster.height])).update(raster.pixels).digest('hex');
      this.hashes.set(index, hash);
    }
    return hash;
  }
  text(index: number) {
    if (!this.texts.has(index)) this.texts.set(index, readText(this.document.page(index)));
    return this.texts.get(index)!;
  }
}

// Reading a page's text or pixels takes milliseconds, and a search may read
// every page of a long PDF, so the server answers other requests between pages.
const breather = () => new Promise<void>(resolve => setImmediate(resolve));

export async function placeAnnotation(note: Annotation, previous: AnnotationPages, current: AnnotationPages): Promise<AnnotationPlacement | null> {
  if (note.page < 0 || note.page >= previous.document.length) return null;
  const samePage = (page: number) => previous.hash(note.page) === current.hash(page);
  if (note.page < current.document.length) {
    // Each fingerprint renders a page, so they take turns with other requests.
    previous.hash(note.page);
    await breather();
    if (samePage(note.page)) return { page: note.page, rect: note.rect, rects: note.rects };
    await breather();
  }

  // A box may contain a figure rather than text. Only move it automatically
  // when the entire original page still exists, exactly once, in the new PDF.
  if (!note.rects?.length) {
    const pages: number[] = [];
    for (let index = 0; index < current.document.length; index++) {
      if (index % 2 === 1) await breather();
      if (samePage(index)) pages.push(index);
    }
    return pages.length === 1 ? { page: pages[0], rect: note.rect, rects: note.rects } : null;
  }

  const old = previous.text(note.page), [x, y, right, bottom] = old.bounds;
  const clips = note.rects.map(([l, t, r, b]): Rect => [x + l * (right - x), y + t * (bottom - y), x + r * (right - x), y + b * (bottom - y)]);
  const selected = old.glyphs.flatMap((glyph, index) => clips.some(clip => contains(clip, glyph.rect)) ? [index] : []);
  if (!selected.length) return null;
  const start = selected[0], last = selected.at(-1)!, quote = normalize(note.quote);
  let end = last + 1;
  // A browser selection can stop inside the final glyph, just before its centre.
  const tail = old.glyphs[end];
  if (tail && tail.line === old.glyphs[last].line && quote.length === end - start + 1
      && old.text.startsWith(quote, start)
      && clips.some(clip => contains(clip, old.glyphs[last].rect) && clip[2] > tail.rect[0]
        && clip[2] <= tail.rect[2] && clip[1] < tail.rect[3] && clip[3] > tail.rect[1])) end++;
  const needle = old.text.slice(start, end);
  // The stored quote can be truncated; the original PDF retains the full range.
  if (!quote || !needle.startsWith(quote)) return null;
  const before = old.text.slice(Math.max(0, start - 32), start), after = old.text.slice(end, end + 32);
  const matches: { page: number; start: number }[] = [];
  for (let page = 0; page < current.document.length; page++) {
    if (page % 2 === 1) await breather();
    const text = current.text(page).text;
    for (let from = 0; from <= text.length - needle.length;) {
      const found = text.indexOf(needle, from);
      if (found < 0) break;
      matches.push({ page, start: found }); from = found + 1;
    }
  }
  let match = matches.length === 1 && needle.length >= 12 ? matches[0] : undefined;
  if (!match && before.length + after.length >= 24) {
    const contextual = matches.filter(candidate => {
      const text = current.text(candidate.page).text;
      return text.slice(Math.max(0, candidate.start - before.length), candidate.start) === before
        && text.slice(candidate.start + needle.length, candidate.start + needle.length + after.length) === after;
    });
    if (contextual.length === 1) match = contextual[0];
  }
  if (!match) return null;
  const next = current.text(match.page), lines = new Map<number, Rect[]>();
  for (const glyph of next.glyphs.slice(match.start, match.start + needle.length)) lines.set(glyph.line, [...(lines.get(glyph.line) || []), glyph.rect]);
  const [left, top, r, b] = next.bounds;
  const rects = [...lines.values()].map(rectangles => {
    const [x0, y0, x1, y1] = union(rectangles);
    return [(x0 - left) / (r - left), (y0 - top) / (b - top), (x1 - left) / (r - left), (y1 - top) / (b - top)] as Rect;
  });
  return { page: match.page, rect: union(rects), rects };
}
