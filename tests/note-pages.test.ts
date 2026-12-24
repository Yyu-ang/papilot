import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pdf-lib/cjs/utils/png.js';
import { PdfDocument } from '../engine/src/render/pdf.ts';
import { encodePng } from '../engine/src/render/pdfium.ts';
import { markedPage, withNotePages } from '../src/server/note-pages.ts';
import { reviewNotesInstructions } from '../src/notes.ts';
import type { NoteSummary } from '../src/shared.ts';

const pdf = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/outline.pdf');

test('a commented page is drawn with its passage highlighted and boxed', () => {
  const png = markedPage({ PdfDocument, encodePng }, pdf, 0, [[0.2, 0.3, 0.6, 0.33]]);
  assert.deepEqual([...png.subarray(1, 4)], [...Buffer.from('PNG')]);
  const { width, height, rgbChannel } = PNG.load(png);
  const at = (x: number, y: number) => {
    const start = (Math.round(y * height) * width + Math.round(x * width)) * 3;
    return [...rgbChannel.subarray(start, start + 3)];
  };
  // Inside the passage the page is tinted yellow: more red and green than blue.
  const [r, g, b] = at(0.4, 0.315);
  assert.ok(r > b + 40 && g > b + 20, `tinted ${[r, g, b]}`);
  // Far from it, the page is as printed.
  assert.deepEqual(at(0.9, 0.9), [255, 255, 255]);
  assert.deepEqual(at(0.4, 0.3 - 8 / height), [220, 38, 38]);
  assert.throws(() => markedPage({ PdfDocument, encodePng }, pdf, 99, [[0, 0, 1, 1]]), /not in the PDF/);
});

test('a comment on the PDF reader goes to the agent with its page image and source lines', async () => {
  const notes: NoteSummary[] = [
    { id: 'a', where: 'PDF page 2', quote: 'binding power', comment: 'Explain this', paper: { page: 1, rects: [[0.1, 0.2, 0.5, 0.22], [0.1, 0.22, 0.3, 0.24]], key: 'f'.repeat(16) } },
    { id: 'b', where: 'Round 1 · PDF page 3 · After', quote: 'strip text', comment: 'Shorter' },
  ];
  const attached: string[] = [];
  const { notes: sent, attachments } = await withNotePages(notes, {
    pdf: async () => pdf,
    locate: async () => ({ file: 'sections/pratt.tex', lines: [40, 42] }),
    render: async () => Buffer.from('png'),
    attach: async name => { attached.push(name); return 'id-' + name; },
  }, 10);
  assert.deepEqual(attached, ['comment-1-page-2.png']);
  assert.deepEqual(attachments, ['id-comment-1-page-2.png']);
  assert.equal(sent[0].where, 'PDF page 2 · sections/pratt.tex lines 40–42');
  assert.deepEqual(sent[0].anchor?.sources, [{ file: 'sections/pratt.tex', lines: [40, 42] }]);
  assert.equal(sent[1], notes[1]);
  const prompt = reviewNotesInstructions(sent);
  assert.match(prompt, /1\. PDF page 2 · sections\/pratt\.tex lines 40–42\n {3}Marked lines on the page \(left, top, right, bottom\): 10%, 20%, 50%, 24%\n {3}Page image: comment-1-page-2\.png, with the passage highlighted and boxed in red\n {3}PDF text: "binding power"/);
  assert.match(prompt, /attached page image shows where/);
  // Without room for more attachments, the comment keeps its text and place.
  const full = await withNotePages(notes.slice(0, 1), { pdf: async () => pdf, locate: async () => null, render: async () => Buffer.from('png'), attach: async () => { throw new Error('full'); } }, 10);
  assert.deepEqual(full.attachments, []);
  assert.doesNotMatch(full.notes[0].context!.join('\n'), /Page image/);
});

test('a review note with noImage locates LaTeX via SyncTeX without attaching a page image', async () => {
  const locatedSides: Array<'before' | 'after' | undefined> = [];
  let rendered = 0, attached = 0;
  const notes: NoteSummary[] = [
    {
      id: 'before-note',
      where: 'Round 1 · PDF page 2 · Before',
      quote: 'original phrasing',
      comment: 'Keep the original sentence',
      context: ['Color group instruction: Preserve technical terms'],
      paper: { page: 1, rects: [[0.15, 0.25, 0.55, 0.28]], round: 1, side: 'before', noImage: true },
    },
    {
      id: 'unlocated-note',
      where: 'Round 1 · PDF page 3 · After',
      quote: '',
      comment: 'Check figure margin',
      paper: { page: 2, rects: [[0.2, 0.4, 0.8, 0.6]], round: 1, side: 'after', noImage: true },
    },
  ];
  const { notes: sent, attachments } = await withNotePages(notes, {
    pdf: async () => pdf,
    locate: async paper => {
      locatedSides.push(paper.side);
      return paper.side === 'before' ? { file: 'sections/intro.tex', lines: [12, 15] } : null;
    },
    render: async () => { rendered++; return Buffer.from('png'); },
    attach: async () => { attached++; return 'unexpected'; },
  }, 10);
  assert.deepEqual(locatedSides, ['before', 'after']);
  assert.equal(rendered, 0);
  assert.equal(attached, 0);
  assert.deepEqual(attachments, []);
  assert.equal(sent[0].where, 'Round 1 · PDF page 2 · Before · sections/intro.tex lines 12–15');
  assert.deepEqual(sent[0].anchor?.sources, [{ file: 'sections/intro.tex', lines: [12, 15] }]);
  assert.deepEqual(sent[0].context, ['Color group instruction: Preserve technical terms']);
  // When SyncTeX cannot locate a region, fall back to page coordinates without an image.
  assert.equal(sent[1].where, 'Round 1 · PDF page 3 · After');
  assert.deepEqual(sent[1].context, ['Marked lines on the page (left, top, right, bottom): 20%, 40%, 80%, 60%']);
  const prompt = reviewNotesInstructions(sent);
  assert.doesNotMatch(prompt, /attached page image/);
  assert.doesNotMatch(prompt, /Page image:/);
  assert.match(prompt, /1\. Round 1 · PDF page 2 · Before · sections\/intro\.tex lines 12–15/);
});

test('pre-revision SyncTeX fallback labels before-revision lines in context without polluting anchor.sources', async () => {
  const notes: NoteSummary[] = [
    {
      id: 'deleted-before-note',
      where: 'Round 1 · PDF page 2 · Before',
      quote: 'deleted sentence',
      comment: 'Bring this back',
      paper: { page: 1, rects: [[0.1, 0.2, 0.5, 0.24]], round: 1, side: 'before', noImage: true },
    },
  ];
  const { notes: sent, attachments } = await withNotePages(notes, {
    pdf: async () => pdf,
    locate: async () => ({ compiled: { file: 'sections/old.tex', lines: [8, 10] } }),
    render: async () => { throw new Error('must not render'); },
    attach: async () => { throw new Error('must not attach'); },
  }, 10);
  assert.deepEqual(attachments, []);
  assert.equal(sent[0].where, 'Round 1 · PDF page 2 · Before');
  assert.deepEqual(sent[0].anchor?.sources, []);
  assert.deepEqual(sent[0].context, ['Before-revision LaTeX source (lines shifted or edited in current file): sections/old.tex lines 8–10']);
});
