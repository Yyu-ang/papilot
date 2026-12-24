import type { SourcePlace } from '../../shared.ts';

type Rect = SourcePlace['rect'];
interface Box extends SourcePlace { file: string; line: number }
const unit = (value: number) => Math.max(0, Math.min(1, value));

// BusyTeX runs in a virtual project directory and records absolute input paths.
export function sourcePath(input: string) {
  return input.replace(/^.*\/project_dir\//, '').replace(/^\.\//, '');
}

// pdfTeX records horizontal boxes at their baseline. The x records name the
// source line at the *end* of each run of text. Track its previous position
// within the box so two source lines sharing a printed line stay distinct.
export function parseSyncTeX(text: string, pages: [number, number][]) {
  const files = new Map<number, string>(), boxes: Box[] = [];
  const stack: { x: number; height: number; depth: number }[] = [];
  let page = -1, magnification = 1000, scale = 1, offsetX = 0, offsetY = 0;
  for (const record of text.split('\n')) {
    if (record.startsWith('Input:')) {
      const match = record.match(/^Input:(\d+):(.*)$/);
      if (!match) continue;
      const [, tag, input] = match;
      const file = sourcePath(input);
      if (file === 'main.tex' || file === 'assets/agents.tex') files.set(+tag, file);
      continue;
    }
    if (record.startsWith('Magnification:')) magnification = +record.slice(14);
    if (record.startsWith('Unit:')) scale = +record.slice(5) * magnification / 1000 / 65781.76;
    if (record.startsWith('X Offset:')) offsetX = +record.slice(9);
    if (record.startsWith('Y Offset:')) offsetY = +record.slice(9);
    if (record[0] === '{') { page = +record.slice(1) - 1; continue; }
    if (record[0] === '}') { page = -1; continue; }
    if (!pages[page]) continue;
    if (record[0] === ')') { stack.pop(); continue; }
    const node = /^([(xgkh$])(\d+),(\d+)(?:,-?\d+)?:(-?\d+),(-?\d+)(?::(-?\d+)(?:,(-?\d+),(-?\d+))?)?/.exec(record);
    if (!node) continue;
    const [, kind, tag, line, x, y, width, height, depth] = node, parent = stack.at(-1);
    if (kind === '(') {
      if (parent) parent.x = +x + +width;
      stack.push({ x: +x, height: +height, depth: +depth });
      continue;
    }
    if (!parent) continue;
    const left = parent.x;
    parent.x = kind === 'h' ? +x + +width : +x;
    const file = files.get(+tag);
    if (!file || kind !== 'x' || +x <= left) continue;
    const [w, h] = pages[page];
    const px = (v: number) => unit((v + offsetX) * scale / w);
    const py = (v: number) => unit((v + offsetY) * scale / h);
    const rect: Rect = [px(left), py(+y - parent.height), px(+x), py(+y + parent.depth)];
    boxes.push({ page, file, line: +line - 1, rect });
  }

  function locate(page: number, rect: Rect) {
    if (!pages[page]) return;
    const [width, height] = pages[page];
    const x = (rect[0] + rect[2]) / 2, y = (rect[1] + rect[3]) / 2;
    let closest: Box | undefined, distance = Infinity;
    for (const box of boxes) {
      if (box.page !== page) continue;
      const [l, t, r, b] = box.rect;
      const gap = Math.hypot(Math.max(l - x, x - r, 0) * width, Math.max(t - y, y - b, 0) * height);
      if (gap < distance) { distance = gap; closest = box; }
    }
    return closest;
  }
  function place(file: string, start: number, end: number, near: number): SourcePlace | null {
    let result: SourcePlace | null = null;
    for (const { page, line, rect, file: input } of boxes) {
      if (file !== input || line < start || line >= end) continue;
      if (!result || Math.abs(page - near) < Math.abs(result.page - near)) result = { page, rect: [...rect] };
      else if (result.page === page) {
        const [l, t, r, b] = result.rect;
        result.rect = [Math.min(l, rect[0]), Math.min(t, rect[1]), Math.max(r, rect[2]), Math.max(b, rect[3])];
      }
    }
    return result;
  }
  return boxes.length ? { locate, place } : null;
}
