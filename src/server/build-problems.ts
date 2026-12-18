import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PdfDocument } from '../../engine/src/render/pdf.ts';
import { normalizeQuoteText, passageOccurrences, passageRects, type PassageOccurrence } from './annotation-placement.ts';
import { countProblems, type BuildProblem, type SourcePlace } from '../shared.ts';
import { parseLatexLog } from '../latex-log.ts';
import { SynctexIndex, windowsEncoding, type SynctexOptions, type ViewResult } from '../../engine/src/render/synctex.ts';

export { parseLatexLog, sortProblems, unwrapLog, OVERFULL_MIN_PT, type LogProblem } from '../latex-log.ts';
export { countProblems };
export interface StoredProblem extends BuildProblem { source?: string; occurrence?: number }

// Locating runs SyncTeX once or twice per problem; a paper with more problems
// lists the rest without a page, starting with the least important.
export const LOCATE_LIMIT = 300;

// The log without the build folder's path or the home directory.
export function scrubLog(text: string, folder?: string, home = os.homedir()) {
  if (folder && folder.length > 1) text = text.split(folder).join('…');
  if (home && home.length > 1) text = text.split(home + path.sep).join('~' + path.sep);
  return text;
}

const stripComments = (line: string) => line.replace(/(^|[^\\])%.*$/, '$1');
// Files TeX writes for itself: the build folder and auxiliary files. A problem
// reported in one has no place in the manuscript to show.
const GENERATED = new Set(['.aux', '.bbl', '.toc', '.lof', '.lot', '.loa', '.out', '.ind', '.idx', '.gls', '.glo', '.nls', '.brf', '.nav', '.snm', '.vrb', '.bcf']);

// Where every problem is in the manuscript. TeX names files relative to the
// directory it ran in; the paper shows them relative to its repository, like
// note sources. A label defined twice is listed at each definition among the
// files TeX read.
export function collectProblems(log: string | Buffer, { cwd, root, sourceDir, outDir = path.join(cwd, 'build'), encoding }: { cwd: string; root: string; sourceDir: string; outDir?: string; encoding?: () => string }): StoredProblem[] {
  const resolve = (name: string) => path.resolve(cwd, name), known = new Map<string, boolean>(), opened = new Set<string>();
  const isFile = (name: string) => {
    let result = known.get(name);
    if (result === undefined) { try { result = fs.statSync(resolve(name)).isFile(); } catch { result = false; } known.set(name, result); }
    return result;
  };
  const parsed = parseLatexLog(log, isFile, opened, encoding ?? (process.platform === 'win32' ? windowsEncoding : undefined));
  const display = (absolute: string) => {
    const relative = path.relative(root, absolute);
    return !relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ? undefined : path.posix.join(sourceDir || '', relative.split(path.sep).join('/'));
  };
  const generated = (absolute: string) => {
    const inside = path.relative(outDir, absolute);
    return (inside !== '..' && !inside.startsWith('..' + path.sep) && !path.isAbsolute(inside)) || GENERATED.has(path.extname(absolute)) || absolute.endsWith('.run.xml');
  };
  let sources: { file: string; lines: string[] }[] | null = null;
  const output: StoredProblem[] = [];
  for (const { input, ...problem } of parsed) {
    if (problem.kind === 'label' && problem.key) {
      sources ??= [...opened].map(resolve).filter(file => file.endsWith('.tex') && display(file) !== undefined && !generated(file)).flatMap(file => {
        try { return [{ file, lines: fs.readFileSync(file, 'utf8').split('\n') }]; } catch { return []; }
      });
      const needle = `\\label{${problem.key}}`, places: StoredProblem[] = [];
      for (const { file, lines } of sources) lines.forEach((text, index) => {
        if (stripComments(text).includes(needle)) places.push({ ...problem, file: display(file), line: index + 1, source: file });
      });
      output.push(...(places.length ? places : [problem]));
      continue;
    }
    const absolute = input ? resolve(input) : undefined;
    if (absolute && generated(absolute)) {
      // An error in, say, the .bbl names that file so its cause can be traced.
      const named = problem.severity === 'error' ? { message: `${path.basename(absolute)}${problem.line ? ':' + problem.line : ''}: ${problem.message}` } : {};
      output.push({ ...problem, ...named, line: undefined, end: undefined });
      continue;
    }
    const file = absolute ? display(absolute) : undefined;
    output.push(file ? { ...problem, file, source: absolute } : { ...problem, line: undefined, end: undefined });
  }
  return output;
}

/** The problems in Typst's short diagnostics (`file:line:column: error:
 *  message`), with files named like collectProblems names them. */
export function typstProblems(lines: string[], { cwd, root, sourceDir }: { cwd: string; root: string; sourceDir: string }): StoredProblem[] {
  return lines.flatMap((line): StoredProblem[] => {
    const match = /^(.+?):(\d+):\d+: (error|warning): (.*)$/.exec(line.trim());
    if (!match) return [];
    const absolute = path.resolve(cwd, match[1]), relative = path.relative(root, absolute);
    const inside = relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
    const problem: StoredProblem = { kind: match[3] === 'error' ? 'error' : 'other', severity: match[3] === 'error' ? 'error' : 'warning', message: match[4] };
    return [inside ? { ...problem, file: path.posix.join(sourceDir || '', relative.split(path.sep).join('/')), line: Number(match[2]), source: absolute } : problem];
  });
}

interface SyncBox { page: number; x: number; y: number; h: number; v: number; W: number; H: number }
// `synctex view` lists one record per box: the point it names (x, y) and the
// box itself, h from the left and v at its baseline, W wide and H tall.
export function parseSynctexView(output: string): SyncBox[] {
  const boxes: Partial<SyncBox>[] = [];
  for (const line of output.split('\n')) {
    const match = /^(Page|x|y|h|v|W|H):(-?[\d.]+)\s*$/.exec(line);
    if (!match) continue;
    if (match[1] === 'Page') boxes.push({ page: Number(match[2]) - 1 });
    else if (boxes.length) (boxes[boxes.length - 1] as Record<string, number>)[match[1]] = Number(match[2]);
  }
  return boxes.filter((box): box is SyncBox => ['page', 'x', 'y', 'h', 'v', 'W', 'H'].every(key => Number.isFinite((box as Record<string, number>)[key])));
}

interface PageText { width: number; height: number; bounds: number[]; search(needle: string): number[][]; occurrences?(needle: string): PassageOccurrence[] }
// Put each problem on the page SyncTeX names. A missing reference or citation
// is narrowed to its "??" or "?" in that line; everything else marks its lines.
// Which problems get a place when there are more than `limit`: errors, then
// warnings, then typesetting, each in the order TeX reported them.
export function placementOrder(problems: Pick<BuildProblem, 'severity'>[], limit = LOCATE_LIMIT) {
  const rank = { error: 0, warning: 1, minor: 2 };
  return new Set(problems.map((problem, index) => index).sort((a, b) => rank[problems[a].severity] - rank[problems[b].severity] || a - b).slice(0, limit));
}

const toSyncBox = ([page, x, y, h, v, W, H]: ViewResult): SyncBox => ({ page: page - 1, x, y, h, v, W, H });

export function syncViewFrom(index: SynctexIndex, file: string, line: number): SyncBox[] {
  return index.view(file, line)
    .map(toSyncBox)
    .filter(box => [box.page, box.x, box.y, box.h, box.v, box.W, box.H].every(Number.isFinite) && box.page >= 0);
}

// The boxes one source line printed, as `synctex view` lists them.
export const syncView = async (pdf: string, file: string, line: number, options?: SynctexOptions): Promise<SyncBox[]> => {
  const index = new SynctexIndex(pdf, options);
  try { return syncViewFrom(index, file, line); }
  catch { return []; }
  finally { index.close(); }
};

// The box around what source lines printed on one page, in page points.
// Boxes taller than a good part of the page are whole floats or pages, so
// they count only when nothing else was printed there.
function boxRect(boxes: SyncBox[], page: number, text: Pick<PageText, 'bounds' | 'height'>) {
  const [x0, y0] = text.bounds;
  const onPage = boxes.filter(box => box.page === page), tidy = onPage.filter(box => box.H > 0 && box.H < text.height * 0.4);
  const rect = tidy.length
    ? [Math.min(...tidy.map(b => b.h)), Math.min(...tidy.map(b => b.v - b.H)), Math.max(...tidy.map(b => b.h + b.W)), Math.max(...tidy.map(b => b.v))]
    : [onPage[0].x - 6, onPage[0].y - 10, onPage[0].x + 6, onPage[0].y + 2];
  return { onPage, rect: [rect[0] + x0, rect[1] + y0, rect[2] + x0, rect[3] + y0] };
}

// A rectangle in page points as fractions of the page, as the PDF view places marks.
function pageFraction(rect: number[], text: Pick<PageText, 'bounds' | 'width' | 'height'>): [number, number, number, number] {
  const [x0, y0] = text.bounds, unit = (value: number) => Math.min(1, Math.max(0, Math.round(value * 10000) / 10000));
  return [unit((rect[0] - x0) / text.width), unit((rect[1] - y0) / text.height), unit((rect[2] - x0) / text.width), unit((rect[3] - y0) / text.height)];
}

/** A word selection to narrow a passage box to: the selected words plus
 *  the text that stood around them in the HTML element, for telling a
 *  repeated quote apart. */
export interface NarrowRequest { quote: string; before?: string; after?: string }

// How many normalized characters of the stored context an occurrence's own
// surroundings reproduce, counting outward from the quote on both sides.
function contextScore(hit: PassageOccurrence, narrow: NarrowRequest) {
  const before = normalizeQuoteText(narrow.before || ''), after = normalizeQuoteText(narrow.after || '');
  let score = 0;
  while (score < before.length && score < hit.before.length
    && hit.before[hit.before.length - score - 1] === before[before.length - score - 1]) score++;
  let tail = 0;
  while (tail < after.length && tail < hit.after.length && hit.after[tail] === after[tail]) tail++;
  return score + tail;
}

/** Where source lines were printed: of the pages that show them, the one
 *  nearest `near` (a section title also prints in the contents), and the box
 *  around them there, as fractions of the page. With `narrow`, the box is
 *  shrunk to the selected words as printed: the quote is searched in the
 *  text of every page the lines printed on, an occurrence inside the
 *  passage box beats one outside it, and the stored context breaks the
 *  remaining ties. Words found nowhere — or repeated with nothing to tell
 *  them apart — keep the passage box, with `narrowed: false` so the caller
 *  can mark the precision down. */
export async function placeLines(index: SynctexIndex, source: string, lines: number[], near: number, openPage: (page: number) => (Pick<PageText, 'bounds' | 'width' | 'height'> & Partial<Pick<PageText, 'search' | 'occurrences'>>) | null, quote?: string, narrow?: NarrowRequest): Promise<SourcePlace | null> {
  const boxes = lines.flatMap(line => syncViewFrom(index, source, line));
  if (!boxes.length) return null;
  const pages = [...new Set(boxes.map(box => box.page))].sort((a, b) => Math.abs(a - near) - Math.abs(b - near) || a - b);
  if (narrow?.quote) {
    type Candidate = { page: number; rect: [number, number, number, number]; rects: [number, number, number, number][]; inside: boolean; score: number };
    const candidates: Candidate[] = [];
    let fallback: { page: number; rect: [number, number, number, number] } | null = null;
    for (const page of pages) {
      const text = openPage(page);
      if (!text) continue;
      const passage = pageFraction(boxRect(boxes, page, text).rect, text);
      fallback ??= { page, rect: passage };
      for (const hit of text.occurrences?.(narrow.quote) || []) {
        const rect = pageFraction(hit.rect, text);
        // SyncTeX boxes hug the printed lines loosely; a small tolerance
        // keeps words on the passage's first or last line inside it.
        const inside = rect[0] >= passage[0] - 0.01 && rect[2] <= passage[2] + 0.01
          && rect[1] >= passage[1] - 0.01 && rect[3] <= passage[3] + 0.01;
        candidates.push({ page, rect, rects: hit.rects.map(line => pageFraction(line, text)), inside, score: contextScore(hit, narrow) });
      }
    }
    candidates.sort((a, b) => Number(b.inside) - Number(a.inside) || b.score - a.score);
    const best = candidates[0], tied = candidates[1]
      && candidates[1].inside === best?.inside && candidates[1].score === best?.score;
    if (best && !tied) return { page: best.page, rect: best.rect, rects: best.rects, narrowed: true };
    return fallback ? { ...fallback, rects: [fallback.rect], narrowed: false } : null;
  }
  if (quote !== undefined && pages.length > 1) {
    // One TeX line can span several pages (or print in both a heading and
    // the contents). An anchor must identify its passage, not pick the old page.
    if (!quote) return null;
    const matches = pages.flatMap(page => {
      const text = openPage(page);
      return text ? (text.search?.(quote) || []).map(rect => ({ page, rect: pageFraction(rect, text) })) : [];
    });
    return matches.length === 1 ? matches[0] : null;
  }
  const page = pages[0], text = openPage(page);
  if (!text) return null;
  return { page, rect: pageFraction(boxRect(boxes, page, text).rect, text) };
}

/** Where a span printed, when one source line's boxes cover whole pages:
 *  the `\bibliography` line owns every References page, so no single box
 *  names an entry. The quote fragments (best first, usually the title) are
 *  searched in each covered page's text in page order — a fragment found
 *  on several pages takes its first hit, and a weaker fragment never
 *  outranks a stronger one's hit on a later page. Only when nothing is
 *  found does the mark fall back to a band across the middle of the first
 *  covered page, never the last. */
export function placeSpan(boxes: SyncBox[], fragments: string[], openPage: (page: number) => (Pick<PageText, 'bounds' | 'width' | 'height'> & Partial<Pick<PageText, 'search'>>) | null) {
  const pages = [...new Set(boxes.map(box => box.page))].filter(page => page >= 0).sort((a, b) => a - b);
  if (!pages.length) return null;
  // SyncTeX may only box the span's last page (the bibliography line owns
  // the final References page alone), so after the covered pages search
  // backwards page by page — the entry sits on an earlier References page,
  // and the nearest hit below the span beats a mention in the body text.
  const order = [...pages];
  for (let page = pages[0] - 1; page >= Math.max(0, pages[0] - 200); page--) order.push(page);
  for (let page = pages[pages.length - 1] + 1; page <= pages[pages.length - 1] + 200 && openPage(page); page++) order.push(page);
  const texts = new Map<number, ReturnType<typeof openPage>>();
  const textOf = (page: number) => {
    if (!texts.has(page)) texts.set(page, openPage(page));
    return texts.get(page);
  };
  for (const fragment of fragments) {
    if (!fragment) continue;
    for (const page of order) {
      const text = textOf(page);
      if (!text?.search) continue;
      const hits = text.search(fragment).map(rect => pageFraction(rect, text))
        .sort((a, b) => a[1] - b[1] || a[0] - b[0]);
      if (hits.length) return { page, rect: hits[0] };
    }
  }
  const first = pages.find(page => textOf(page));
  if (first === undefined) return null;
  const text = textOf(first)!, [x0, , x1] = pageFraction(boxRect(boxes, first, text).rect, text);
  const rect: [number, number, number, number] = [x1 - x0 > 0.2 ? x0 : 0.08, 0.42, x1 - x0 > 0.2 ? x1 : 0.92, 0.58];
  return { page: first, rect };
}

/** Source lines of a compiled file, `input`, to place on its PDF. With
 *  `fragments`, the lines print a whole span (the bibliography) and the
 *  fragments are searched page by page over every page they cover. */
export interface PassageRequest { pdf: string; input: string; lines: number[]; near: number; quote?: string; narrow?: NarrowRequest; fragments?: string[]; root?: string; cwd?: string }
/** Where a passage of `request.input` printed on an open PDF. */
export function placePassage(document: PdfDocument, index: SynctexIndex, { input, lines, near, quote, narrow, fragments }: PassageRequest) {
  const openPage = (page: number) => {
    if (!Number.isInteger(page) || page < 0 || page >= document.length) return null;
    const loaded = document.page(page);
    return { bounds: loaded.bounds, width: loaded.width, height: loaded.height, search: (needle: string) => passageRects(loaded, needle), occurrences: (needle: string) => passageOccurrences(loaded, needle) };
  };
  if (fragments) return placeSpan(lines.flatMap(line => syncViewFrom(index, input, line)), fragments, openPage);
  return placeLines(index, input, lines, near, openPage, quote, narrow);
}

export async function locateProblems(problems: StoredProblem[], pdf: string, openPage: (page: number) => PageText | null, limit = LOCATE_LIMIT, synctexOptions?: SynctexOptions): Promise<BuildProblem[]> {
  const index = new SynctexIndex(pdf, synctexOptions);
  const views = new Map<string, SyncBox[]>();
  const view = (file: string, line: number) => {
    const id = `${line}:${file}`;
    if (!views.has(id)) views.set(id, syncViewFrom(index, file, line));
    return views.get(id)!;
  };
  // TeX warns about the missing references of one source line in reading
  // order, so the second warning for a line belongs to its second "??".
  const ordinal = new Map<StoredProblem, number>(), counted = new Map<string, number>();
  for (const problem of problems) {
    const id = JSON.stringify([problem.source, problem.line, problem.kind]), seen = counted.get(id) || 0;
    ordinal.set(problem, problem.occurrence ?? seen); counted.set(id, (problem.occurrence ?? seen) + 1);
  }
  const place = (problem: StoredProblem): BuildProblem => {
    const { source, occurrence: _occurrence, ...shown } = problem;
    if (!source || !problem.line) return shown;
    const lines = problem.end && problem.end !== problem.line ? [problem.line, problem.end] : [problem.line];
    const boxes = lines.flatMap(line => view(source, line));
    if (!boxes.length) return shown;
    const page = boxes[0].page, text = openPage(page);
    if (!text) return shown;
    const [x0, y0] = text.bounds, placed = boxRect(boxes, page, text), onPage = placed.onPage;
    let rect = placed.rect;
    if (problem.kind === 'reference' || problem.kind === 'citation') {
      // A citation prints "?" or its key; the "?" of a missing reference's "??" is not one.
      const pairs = text.search('??'), inside = (mark: number[], outer: number[]) => mark[0] >= outer[0] - 0.5 && mark[2] <= outer[2] + 0.5 && mark[1] >= outer[1] - 0.5 && mark[3] <= outer[3] + 0.5;
      const marks = (problem.kind === 'reference' ? pairs : [...text.search('?').filter(mark => !pairs.some(pair => inside(mark, pair))), ...(problem.key ? text.search(problem.key) : [])])
        .filter(mark => { const middle = (mark[1] + mark[3]) / 2; return onPage.some(box => middle >= box.v - box.H + y0 - 3 && middle <= box.v + y0 + 3); })
        .sort((a, b) => Math.abs(a[1] - b[1]) > 2 ? a[1] - b[1] : a[0] - b[0]);
      // SyncTeX's points sit on the nodes this source line printed, so a mark
      // that starts beside one came from this line, not from its neighbours.
      const gap = (mark: number[]) => Math.min(...onPage.map(box => Math.abs(mark[0] - (box.x + x0))));
      const own = marks.filter(mark => gap(mark) <= 6);
      let best: number[] | undefined = own[ordinal.get(problem) || 0];
      if (!best && marks.length) best = marks.reduce((a, b) => gap(b) < gap(a) ? b : a);
      if (best) rect = [best[0] - 2, best[1] - 1, best[2] + 2, best[3] + 1];
    }
    return { ...shown, page, rect: pageFraction(rect, text) };
  };
  try {
    const output: BuildProblem[] = new Array(problems.length), chosen = placementOrder(problems, limit);
    for (let index = 0; index < problems.length; index++) {
      if (!chosen.has(index)) { const { source: _source, occurrence: _occurrence, ...shown } = problems[index]; output[index] = shown; continue; }
      output[index] = place(problems[index]);
    }
    return output;
  } finally {
    index.close();
  }
}
