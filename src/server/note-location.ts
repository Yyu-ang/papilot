// Where a note on the PDF comes from in the LaTeX source. Reading the page
// takes a long paper hundreds of milliseconds, so this runs in the PDF
// reader's worker thread (see pdf-reader.ts), never on the server's event loop.
import fs from 'node:fs';
import path from 'node:path';
import { SynctexIndex } from '../../engine/src/render/synctex.ts';
import { comparableLines, sameLines } from '../../engine/src/core/eol.ts';

type Rect = [number, number, number, number];

const isWindowsPath = (value: string) => /^[a-z]:[\\/]/i.test(value) || value.startsWith('\\\\') || value.startsWith('//');
const pathApi = (a: string, b?: string) => (process.platform === 'win32' || isWindowsPath(a) || (b ? isWindowsPath(b) : false) ? path.win32 : path);

export function resolveSynctexInput(input: string, base: string) {
  const api = pathApi(input, base);
  return api.resolve(base, input);
}

export function relativeInside(root: string, target: string) {
  const api = pathApi(root, target);
  const inside = (base: string, file: string) => {
    const relative = api.relative(base, file);
    if (!relative || relative === '..' || relative.startsWith('..' + api.sep) || api.isAbsolute(relative)) return null;
    return relative.split(api.sep).join('/');
  };
  const direct = inside(root, target);
  if (direct) return direct;
  // Handle filesystem aliases such as macOS /var -> /private/var when TeX
  // records the canonical path while the caller passes the symlinked root.
  try { return inside(fs.realpathSync(root), fs.realpathSync(target)); }
  catch { return null; }
}

const samePath = (a: string, b: string) => {
  const api = pathApi(a, b);
  const left = api.resolve(a), right = api.resolve(b);
  return api === path.win32 ? left.toLowerCase() === right.toLowerCase() : left === right;
};

// `synctex edit` maps a PDF position (big points from the top-left corner) to
// the source file and line that produced it.
export function parseSynctex(output: string) {
  const input = /^Input:(.*)$/m.exec(output)?.[1], line = Number(/^Line:(\d+)$/m.exec(output)?.[1]);
  return input && line > 0 ? { input: path.normalize(input), line } : null;
}

// The LaTeX the marked region came from, read from the exact tree that was
// compiled. Long ranges keep their first lines.
// Where one end of a selection sits in its printed line: the line's letters and
// the index of the marked letter among them.
export interface Anchor { line: string; at: number }
const letters = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

// The printed line around a marked character, for settleLines.
export function anchor(chars: { text: string }[], index: number, end: boolean): Anchor | null {
  const line = letters(chars.map(c => c.text).join(''));
  if (!line) return null;
  const at = end ? letters(chars.slice(0, index + 1).map(c => c.text).join('')).length - 1 : letters(chars.slice(0, index).map(c => c.text).join('')).length;
  return { line, at: Math.min(Math.max(at, 0), line.length - 1) };
}

// SyncTeX records spaces and boxes rather than characters, so a word that
// starts a printed line is often credited to the source line before it, whose
// line break made the space. Settle each end of the selection by finding its
// printed line among the source lines around SyncTeX's answer; text that does
// not match, such as formulas, keeps SyncTeX's lines.
export function settleLines(source: string[], [start, end]: [number, number], first: Anchor | null, last: Anchor | null): [number, number] {
  const low = Math.max(1, start - 4), high = Math.min(source.length, end + 4);
  let text = '';
  const owner: number[] = [];
  for (let number = low; number <= high; number++) {
    const plain = letters(source[number - 1].replace(/(^|[^\\])%.*$/, '$1').replace(/\\[a-zA-Z@]+\*?/g, ' '));
    text += plain; owner.push(...Array<number>(plain.length).fill(number));
  }
  const distance = (line: number) => Math.max(0, start - line, line - end);
  const locate = (mark: Anchor | null) => {
    if (!mark) return null;
    // The whole printed line pins the place best; shorter context around the
    // mark still matches when part of the line does not appear in the source.
    for (const reach of [Infinity, 24, 10]) {
      const from = Math.max(0, mark.at - reach), needle = mark.line.slice(from, mark.at + reach + 1);
      let best: number | null = null;
      for (let index = text.indexOf(needle); index >= 0; index = text.indexOf(needle, index + 1)) {
        const line = owner[index + mark.at - from];
        if (best === null || distance(line) < distance(best)) best = line;
      }
      if (best !== null) return best;
    }
    return null;
  };
  const from = locate(first) ?? start, to = locate(last) ?? end;
  return from <= to ? [from, to] : [start, end];
}

export type LineOp = [string, number, number, number, number];
/** Lines `[start, end]` (1-based, inclusive) of `before`, followed into
 *  `after` through the opcodes between them. Edits elsewhere shift them; an
 *  edit inside stays inside, and lines added just outside stay outside. Null
 *  when the passage is gone, or when an edit crosses its first or last line:
 *  then the text that replaced it may be something else. */
export function followLines(ops: LineOp[], [start, end]: [number, number]): [number, number] | null {
  const map = (at: number, right: boolean) => {
    const places: number[] = [];
    for (const [kind, a, b, x, y] of ops) {
      if (at < a || at > b) continue;
      if (kind === 'equal') places.push(x + at - a);
      else if (a < at && at < b) return null;
      else places.push(...(a === b ? [x, y] : [at === a ? x : y]));
    }
    return places.length ? (right ? Math.min(...places) : Math.max(...places)) : null;
  };
  const from = map(start - 1, false), to = map(end, true);
  return from === null || to === null || to <= from ? null : [from + 1, to];
}

export function sourceExcerpt(file: string, [start, end]: [number, number], limit = 20) {
  if (!fs.existsSync(file)) return undefined;
  const lines = fs.readFileSync(file, 'utf8').split('\n').slice(start - 1, end).map(line => line.trimEnd());
  return (lines.length > limit ? [...lines.slice(0, limit), '…'] : lines).join('\n');
}

export interface MarkPage {
  bounds: Rect;
  lines: { chars: { text: string; rect: Rect }[] }[];
  text(clip: Rect): string;
}
export interface MarkRequest {
  pdf: string; page: number; rect: Rect; rects: Rect[]; selected: string;
  point?: boolean;
  // The compiled copy's source folder, the directory TeX ran in, the paper's
  // source folder within the project, and the working tree the lines are followed into.
  root?: string; cwd?: string; sourceDir?: string; working?: string;
}
// `compiled` is where the mark is in the compiled copy of its file, before
// following it into the working tree, for callers that follow it themselves.
export interface Located { quote: string; source: { file: string; lines: [number, number]; excerpt?: string } | null; compiled?: { file: string; input: string; lines: [number, number] } }

// Match `pointAt` in `src/web/pdf-view.tsx`: find the nearest word to a point
// mark and quote its printed line with `‸` where the point falls.
function pointLineQuote(page: MarkPage, rect: Rect): { quote: string; center?: [number, number] } {
  const [x0, y0, x1, y1] = page.bounds;
  const width = x1 - x0, height = y1 - y0;
  if (width <= 0 || height <= 0) return { quote: '' };
  const x = (rect[0] + rect[2]) / 2, y = (rect[1] + rect[3]) / 2;
  const words: { text: string; left: number; right: number; top: number; bottom: number; pageCenter: [number, number] }[] = [];
  for (const line of page.lines) {
    let word: (typeof words)[number] | undefined;
    for (const { text, rect: r } of line.chars) {
      if (/\s/u.test(text)) { word = undefined; continue; }
      const left = (r[0] - x0) / width, right = (r[2] - x0) / width;
      const top = (r[1] - y0) / height, bottom = (r[3] - y0) / height;
      if (!word) {
        word = { text: '', left, right, top, bottom, pageCenter: [(r[0] + r[2]) / 2, (r[1] + r[3]) / 2] };
        words.push(word);
      }
      word.text += text;
      word.left = Math.min(word.left, left);
      word.right = Math.max(word.right, right);
      word.top = Math.min(word.top, top);
      word.bottom = Math.max(word.bottom, bottom);
      word.pageCenter = [x0 + ((word.left + word.right) / 2) * width, y0 + ((word.top + word.bottom) / 2) * height];
    }
  }
  const clean = (text: string) => text.replace(/\uFFFD/g, '').trim();
  const valid = words.filter(word => clean(word.text) && word.bottom > word.top);
  let nearest: (typeof valid)[number] | undefined, distance = Infinity;
  for (const word of valid) {
    const dy = y < word.top ? word.top - y : y > word.bottom ? y - word.bottom : 0;
    const dx = x < word.left ? word.left - x : x > word.right ? x - word.right : 0;
    if (dy * 4 + dx < distance) { distance = dy * 4 + dx; nearest = word; }
  }
  if (!nearest || distance >= 0.12) return { quote: '' };
  const middle = (nearest.top + nearest.bottom) / 2, lineHeight = nearest.bottom - nearest.top;
  const line = valid
    .filter(word => Math.abs((word.top + word.bottom) / 2 - middle) < lineHeight / 2)
    .sort((a, b) => a.left - b.left);
  const quote = [
    ...line.filter(word => (word.left + word.right) / 2 < x).map(word => clean(word.text)),
    '‸',
    ...line.filter(word => (word.left + word.right) / 2 >= x).map(word => clean(word.text)),
  ].filter(Boolean).join(' ');
  return { quote, center: nearest.pageCenter };
}

/** The text under the marked region of a PDF page and the source lines it
 *  came from: SyncTeX's answer for the first and last marked character of
 *  every line, settled on the printed text and followed into the working
 *  tree when that moved on since the build. Null when the page does not exist. */
export async function locateMark(
  document: { length: number; page(index: number): MarkPage },
  request: MarkRequest,
  { containsCenter, opcodesWithin, synctex }: { containsCenter: (clip: Rect, rect: Rect) => boolean; opcodesWithin: (a: string[], b: string[], timeout: number) => LineOp[] | null; synctex?: SynctexIndex },
): Promise<Located | null> {
  const { pdf, page, rect, rects, selected } = request;
  if (!Number.isInteger(page) || page < 0 || page >= document.length) return null;
  const current = document.page(page), [x0, y0, x1, y1] = current.bounds, width = x1 - x0, height = y1 - y0;
  const toPage = (r: Rect): Rect => [x0 + r[0] * width, y0 + r[1] * height, x0 + r[2] * width, y0 + r[3] * height];
  const clips = (rects.length ? rects : [rect]).map(toPage);
  const pointInfo = request.point && !selected ? pointLineQuote(current, rect) : null;
  const quote = (selected || (pointInfo ? pointInfo.quote : clips.map(clip => current.text(clip)).join(' '))).replace(/�/g, '').replace(/\s+/g, ' ').trim();
  // Ask SyncTeX about the first and last marked character of every line, so
  // the source range covers the whole selection rather than its first line.
  const points: [number, number][] = [], centre = (r: Rect): [number, number] => [(r[0] + r[2]) / 2, (r[1] + r[3]) / 2];
  let first: Anchor | null = null, last: Anchor | null = null;
  for (const line of current.lines) {
    const marked = line.chars.flatMap((c, index) => clips.some(clip => containsCenter(clip, c.rect)) ? [index] : []);
    if (!marked.length) continue;
    if (!first && !last) first = anchor(line.chars, marked[0], false);
    last = anchor(line.chars, marked[marked.length - 1], true);
    if (points.length >= 24) continue;
    points.push(centre(line.chars[marked[0]].rect));
    if (marked.length > 1) points.push(centre(line.chars[marked[marked.length - 1]].rect));
  }
  if (!points.length) points.push(...(pointInfo?.center ? [pointInfo.center] : clips.slice(0, 12).map(centre)));
  const ownIndex = !synctex;
  const index = synctex ?? new SynctexIndex(pdf, { root: request.root, cwd: request.cwd });
  const base = request.cwd || request.root || path.dirname(pdf);
  const files = new Map<string, { input: string; lines: number[]; exists: boolean }>();
  try {
    for (const [x, y] of points) {
      let chosen: { file: string; input: string; line: number; exists: boolean } | null = null;
      for (const hit of index.edit(page + 1, x - x0, y - y0)) {
        const input = resolveSynctexInput(hit.input, base);
        if (request.root) {
          const relative = relativeInside(request.root, input);
          if (!relative) continue;
          const exists = fs.existsSync(input);
          const file = path.posix.join(request.sourceDir || '', relative);
          if (exists) { chosen = { file, input, line: hit.line, exists: true }; break; }
          chosen ??= { file, input, line: hit.line, exists: false };
        } else {
          const file = path.posix.join(request.sourceDir || '', pathApi(input).basename(input));
          chosen = { file, input, line: hit.line, exists: fs.existsSync(input) };
          break;
        }
      }
      if (!chosen) continue;
      const prev = files.get(chosen.file);
      files.set(chosen.file, {
        input: prev?.exists ? prev.input : chosen.input,
        lines: [...(prev?.lines || []), chosen.line],
        exists: Boolean(prev?.exists || chosen.exists),
      });
    }
  } finally {
    if (ownIndex) index.close();
  }
  const [file, found] = [...files].sort((a, b) => Number(b[1].exists) - Number(a[1].exists) || b[1].lines.length - a[1].lines.length)[0] || [];
  if (!file || !found) return { quote, source: null };
  const source = fs.existsSync(found.input) ? fs.readFileSync(found.input, 'utf8').split('\n') : [];
  const lines = settleLines(source, [Math.min(...found.lines), Math.max(...found.lines)], first, last);
  const compiled = { file, input: found.input, lines };
  // The build compiled a copy of the source; the working tree may have
  // moved on since, by later edits or because these are older pages.
  const working = request.working && path.join(request.working, ...file.split('/'));
  if (working && !samePath(working, found.input)) {
    if (!fs.existsSync(working)) return { quote, source: null, compiled };
    const before = comparableLines(source), now = comparableLines(fs.readFileSync(working, 'utf8').split('\n'));
    if (!sameLines(before, now)) {
      const ops = opcodesWithin(before, now, 1000);
      // A timed-out comparison cannot establish current source coordinates.
      const followed = ops && followLines(ops, lines);
      return { quote, source: followed && { file, lines: followed, excerpt: sourceExcerpt(working, followed) }, compiled };
    }
  }
  return { quote, source: { file, lines, excerpt: sourceExcerpt(found.input, lines) }, compiled };
}
