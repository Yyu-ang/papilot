import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pdfBytes } from '../engine/tests/pdf.ts';
import type { BuildInfo, Rect } from '../engine/src/types.ts';
import { PdfReader } from '../src/server/pdf-reader.ts';

function pdf(root: string, name: string, pages: string[]): BuildInfo {
  const file = path.join(root, name + '.pdf');
  fs.writeFileSync(file, pdfBytes(pages, [300, 300]));
  return { pdf: file, root, cwd: root, key: name, tree: name, warnings: [], seconds: 0, targets: ['full'] };
}
const line = (text: string, y = 230) => `BT /F 12 Tf 30 ${y} Td (${text}) Tj ET\n`;
const covers = (rects: Rect[], x: number, y: number) => rects.some(r => r[0] < x && x < r[2] && r[1] < y && y < r[3]);

test('cancelling history comparisons releases their worker and leaves other PDF reads available', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-pdf-cancel-')), reader = new PdfReader();
  t.after(async () => { await reader.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  const before = pdf(root, 'before', [line('First result.')]), after = pdf(root, 'after', [line('Revised result.')]);
  const compare = (signal?: AbortSignal) => reader.differences(before, after, 'main.tex', '', signal);
  const active = new AbortController(), queued = new AbortController();
  // Drain any startup worker notification queued on nextTick (e.g. tsx loader on Node 24)
  // before listening for the comparison worker created below.
  await new Promise<void>(resolve => setImmediate(resolve));
  const started = once(process, 'worker');
  const first = compare(active.signal);
  const [worker] = await started;
  const outline = reader.sections({ pdf: after.pdf, root, sourceDir: '' }, after.key, []);
  const second = compare(queued.signal), refreshed = compare();
  const cancelled = Promise.all([first, second].map(job => assert.rejects(job, { name: 'AbortError' })));
  queued.abort();
  active.abort();
  await cancelled;
  assert.ok((await refreshed).length);
  assert.equal(worker.threadId, -1, 'the cancelled worker exited before the refreshed comparison finished');
  assert.deepEqual((await outline).sections, []);
  await assert.rejects(compare(active.signal), { name: 'AbortError' });
});

test('PDF comparisons pair changed words, preserve one-sided edits and use page fractions', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-pdf-words-')), reader = new PdfReader();
  t.after(async () => { await reader.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  const before = pdf(root, 'before', [line('Early evidence stays.'), line('Shared ending.')]);
  const after = pdf(root, 'after', [line('Later evidence stays.'), line('Shared ending.'), line('Extra page.')]);
  const compare = (a: BuildInfo, b: BuildInfo) => reader.differences(a, b, 'main.tex', '');
  const edits = await compare(before, after);
  const replacement = edits.find(edit => edit.before[0]?.page === 0 && edit.after[0]?.page === 0);
  assert.ok(replacement);
  for (const side of [replacement.before, replacement.after]) {
    assert.equal(side.length, 1);
    assert.ok(covers(side[0].rects, 0.14, 0.22), 'the changed first word is marked');
    assert.ok(!covers(side[0].rects, 0.30, 0.22), 'the unchanged word stays clear');
  }
  assert.ok(edits.some(edit => edit.before.length === 0 && edit.after.some(mark => mark.page === 2)));
  assert.ok((await compare(after, before)).some(edit => edit.before.some(mark => mark.page === 2) && edit.after.length === 0));
  assert.deepEqual(await compare(before, pdf(root, 'same', [line('Early evidence stays.'), line('Shared ending.')])), []);
});

test('PDF comparisons locate changes to glyph colour, vector fills and embedded images', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-pdf-paint-')), reader = new PdfReader();
  t.after(async () => { await reader.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  const image = (hex: string) => `q 40 0 0 40 40 100 cm BI /W 1 /H 1 /CS /RGB /BPC 8 /F /AHx ID ${hex}> EI Q`;
  const before = pdf(root, 'before', ['1 0 0 rg ' + line('Results'), '1 0 0 rg 40 110 100 10 re f', image('FF0000')]);
  const after = pdf(root, 'after', ['0 0 1 rg ' + line('Results'), '0 0 1 rg 40 110 100 10 re f', image('0000FF')]);
  const edits = await reader.differences(before, after, 'main.tex', '');
  for (const [page, x, y] of [[0, 0.14, 0.22], [1, 0.27, 0.61], [2, 0.20, 0.60]]) {
    assert.ok(edits.some(edit => [edit.before, edit.after].every(side => side.some(mark => mark.page === page && covers(mark.rects, x, y)))),
      `the visible difference on page ${page + 1} has a location on both versions`);
  }
});

test('PDF comparisons mark a reordered passage but leave ordinary repagination clear', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-pdf-order-')), reader = new PdfReader();
  t.after(async () => { await reader.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  const opening = 'Anchored opening statement', ending = 'Anchored concluding statement';
  const first = 'Completely distinct first observation', second = 'Independent paragraph about calibrations';
  const before = pdf(root, 'before', [[line(opening, 270), line(first, 230), line(second, 170), line(ending, 130)].join('')]);
  const reordered = pdf(root, 'reordered', [[line(opening, 270), line(second, 230), line(first, 170), line(ending, 130)].join('')]);
  const reflow = pdf(root, 'reflow', [line(opening, 270) + line(first, 230), line(second, 230) + line(ending, 130)]);
  const edits = await reader.differences(before, reordered, 'main.tex', '');
  assert.ok(edits.some(edit => edit.before[0]?.page === 0 && edit.after[0]?.page === 0 &&
    Math.abs(edit.before[0].rects[0][1] - edit.after[0].rects[0][1]) > 0.1));
  assert.deepEqual(await reader.differences(before, reflow, 'main.tex', ''), []);
});
