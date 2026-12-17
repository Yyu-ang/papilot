import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type { BaseCanvasFactory } from 'pdfjs-dist/types/src/display/canvas_factory';
import type { Annotation } from '../../shared.ts';
import { mergeLines, type Rect } from '../note-geometry.ts';
import { setDemoDownloadProgress } from '../playground-mode.ts';
import { parseSyncTeX } from './synctex.ts';

interface Result { type: 'result'; id: string; success: boolean; pdf?: ArrayBuffer; synctex?: ArrayBuffer; log: string; error?: string }
interface Progress { type: 'progress'; id: string; phase: 'init' | 'download' | 'compile' | 'ready'; percent?: number }
type Message = { type: 'ready' } | Progress | Result;
declare global { interface Window { __papilotDemoCompilerUrl?: string } }

export async function paperAsset(name: string) {
  const response = await fetch(import.meta.env.BASE_URL + 'paper-assets/' + name);
  if (!response.ok) throw new Error(`Cannot load ${name} (${response.status}).`);
  return response;
}

export interface TextSpan { str: string; rect: Rect }
const tokens = (text: string) => text.matchAll(/[\p{L}\p{M}\p{N}]+|\S/gu);
const unit = (value: number) => Math.min(1, Math.max(0, value));

export function projectNote(note: Annotation, key: string, text: TextSpan[][]) {
  if (note.key === key || !text.length) return note;
  const raw = note.quote.normalize('NFKC');
  const caret = note.kind === 'point' ? raw.indexOf('‸') : -1;
  let quote: string[], caretAt = -1, splitFraction = -1, stick: 'left' | 'right' | 'mid' = 'mid';
  if (caret >= 0) {
    const left = raw.slice(0, caret), right = raw.slice(caret + 1);
    const before = Array.from(tokens(left), match => match[0]);
    const after = Array.from(tokens(right), match => match[0]);
    if (before.length && after.length && /[\p{L}\p{M}\p{N}]$/u.test(left) && /^[\p{L}\p{M}\p{N}]/u.test(right)) {
      const head = before.pop()!, tail = after.shift()!;
      caretAt = before.length;
      splitFraction = head.length / (head.length + tail.length);
      quote = [...before, head + tail, ...after];
    } else {
      caretAt = before.length;
      if (before.length && /\S$/.test(left)) stick = 'left';
      else if (after.length && /^\S/.test(right)) stick = 'right';
      quote = [...before, ...after];
    }
  } else {
    quote = Array.from(tokens(raw.replace('‸', ' ')), match => match[0]);
  }
  if (!quote.length) return note;
  let best = note, distance = Infinity;
  for (const [page, spans] of text.entries()) {
    for (let i = 0; i <= spans.length - quote.length; i++) {
      if (!quote.every((word, j) => spans[i + j].str === word)) continue;
      let rect: Rect, rects: Rect[] | undefined;
      if (note.kind === 'point') {
        let x: number, y: number;
        if (splitFraction >= 0) {
          const s = spans[i + caretAt].rect;
          x = s[0] + (s[2] - s[0]) * splitFraction;
          y = (s[1] + s[3]) / 2;
        } else if (caretAt > 0 && caretAt < quote.length) {
          const l = spans[i + caretAt - 1].rect, r = spans[i + caretAt].rect;
          if (stick === 'left') { x = l[2]; y = (l[1] + l[3]) / 2; }
          else if (stick === 'right' || Math.abs(l[1] - r[1]) >= 0.02) { x = r[0]; y = (r[1] + r[3]) / 2; }
          else { x = (l[2] + r[0]) / 2; y = (Math.min(l[1], r[1]) + Math.max(l[3], r[3])) / 2; }
        } else if (caretAt > 0) {
          const l = spans[i + caretAt - 1].rect;
          x = l[2]; y = (l[1] + l[3]) / 2;
        } else if (caretAt === 0) {
          const r = spans[i].rect;
          x = r[0]; y = (r[1] + r[3]) / 2;
        } else {
          const merged = mergeLines(spans.slice(i, i + quote.length).map(span => span.rect));
          const box = merged.reduce<Rect>(([l, t, r, b], [x0, y0, x1, y1]) =>
            [Math.min(l, x0), Math.min(t, y0), Math.max(r, x1), Math.max(b, y1)], merged[0]);
          x = (box[0] + box[2]) / 2; y = (box[1] + box[3]) / 2;
        }
        rect = [x, y, x, y];
      } else {
        rects = mergeLines(spans.slice(i, i + quote.length).map(span => span.rect));
        rect = rects.reduce<Rect>(([l, t, r, b], [x0, y0, x1, y1]) =>
          [Math.min(l, x0), Math.min(t, y0), Math.max(r, x1), Math.max(b, y1)], rects[0]);
      }
      const score = (page === note.page ? 0 : 2) + Math.hypot(rect[0] - note.rect[0], rect[1] - note.rect[1]);
      if (score >= distance) continue;
      distance = score;
      best = rects ? { ...note, key, page, rect, rects } : { ...note, key, page, rect };
    }
  }
  return best;
}

export async function readPdf(pdf: ArrayBuffer, synctex?: ArrayBuffer) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  // PDF.js transfers the buffer to its worker. Keep the immutable blob for the viewer.
  const blob = new Blob([pdf], { type: 'application/pdf' }), key = bytesToHex(sha256(new Uint8Array(pdf)));
  const task = getDocument({ data: new Uint8Array(pdf) });
  const pages: [number, number][] = [], text: TextSpan[][] = [];
  try {
    const document = await task.promise;
    // PDF.js can return a whole line as one item. Scale proportional word
    // advances to its measured width so a short quote selects only its words.
    const ctx: CanvasRenderingContext2D = (document.canvasFactory as BaseCanvasFactory).create(1, 1).context;
    ctx.font = '100px serif';
    for (let i = 1; i <= document.numPages; i++) {
      const page = await document.getPage(i), viewport = page.getViewport({ scale: 1 });
      const { width, height } = viewport, spans: TextSpan[] = [];
      pages.push([width, height]);
      const { items, styles } = await page.getTextContent();
      for (const item of items) {
        if (!('str' in item) || !item.str.trim()) continue;
        const [left, baseline] = viewport.convertToViewportPoint(item.transform[4], item.transform[5]);
        const style = styles[item.fontName], str = item.str.normalize('NFKC');
        const top = unit((baseline - item.height * style.ascent) / height);
        const bottom = unit((baseline - item.height * style.descent) / height);
        const advance = ctx.measureText(str).width;
        if (!advance) continue;
        const scale = item.width / advance;
        const x = (end: number) => unit((left + ctx.measureText(str.slice(0, end)).width * scale) / width);
        for (const match of tokens(str)) {
          spans.push({ str: match[0], rect: [x(match.index), top, x(match.index + match[0].length), bottom] });
        }
      }
      text.push(spans);
    }
  } finally { await task.destroy(); }
  let sync = null;
  if (synctex?.byteLength && typeof DecompressionStream !== 'undefined') {
    try {
      const stream = new Blob([synctex]).stream().pipeThrough(new DecompressionStream('gzip'));
      sync = parseSyncTeX(await new Response(stream).text(), pages);
    } catch { /* Source navigation is optional. Keep the PDF and its log. */ }
  }
  return { key, pages, blob, sync, text };
}

export function createCompiler() {
  const url = new URL(window.__papilotDemoCompilerUrl || import.meta.env.VITE_PLAYGROUND_COMPILER_URL || 'https://papilotai.github.io/texlyre-busytex/embed.html', location.href);
  const frame = document.createElement('iframe');
  frame.title = 'LaTeX compiler';
  frame.hidden = true;
  frame.src = url.href;
  let active: { id: string; finish: (result?: Result) => void } | undefined;
  let ready!: () => void;
  const loaded = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('The LaTeX compiler did not load.')), 30000);
    ready = () => { clearTimeout(timer); resolve(); };
  });
  function receive({ source, origin, data }: MessageEvent<Message>) {
    if (source !== frame.contentWindow || origin === 'null' || origin !== url.origin || !data) return;
    if (data.type === 'ready') ready();
    else if (data.type === 'progress' && (data.id === 'warmup' || (active && data.id === active.id))) {
      if (data.phase === 'init' || data.phase === 'download') setDemoDownloadProgress({ phase: data.phase, percent: data.percent });
      else setDemoDownloadProgress(null);
    } else if (data.type === 'result' && active && data.id === active.id) {
      setDemoDownloadProgress(null);
      active.finish(data);
    }
  }
  window.addEventListener('message', receive);
  document.body.append(frame);
  const send = (message: unknown) => frame.contentWindow!.postMessage(message, url.origin);
  function cancel() {
    if (!active) return;
    setDemoDownloadProgress(null);
    send({ type: 'cancel', id: active.id });
    active.finish();
    active = undefined;
  }
  const inputs = ['wordmark.pdf', 'agents.pdf', 'agents.tex', 'review.png', 'notes.png'];
  const assets = Promise.all(inputs.map(async name => ({
    path: 'assets/' + name, content: await (await paperAsset(name)).arrayBuffer(),
  })));
  async function compile(id: string, files: Record<string, string>) {
    cancel();
    const result = new Promise<Result | undefined>(finish => { active = { id, finish }; });
    const [images] = await Promise.all([assets, loaded]);
    if (active?.id !== id) return;
    const { 'main.tex': input, ...other } = files;
    const additionalFiles = [
      ...images.filter(item => !Object.hasOwn(other, item.path)),
      ...Object.entries(other).map(([path, content]) => ({ path, content })),
    ];
    send({ type: 'compile', id, input, additionalFiles });
    const answer = await result;
    if (!answer) return;
    const document = answer.success && answer.pdf ? await readPdf(answer.pdf, answer.synctex) : null;
    if (active?.id !== id) return;
    active = undefined;
    return { document, log: answer.log, error: answer.error };
  }
  let disposed = false;
  async function warmup() {
    await loaded;
    if (!disposed && !active) send({ type: 'warmup' });
  }
  function dispose() {
    disposed = true;
    setDemoDownloadProgress(null);
    cancel();
    ready();
    frame.remove();
    window.removeEventListener('message', receive);
  }
  return { compile, warmup, cancel, dispose };
}
