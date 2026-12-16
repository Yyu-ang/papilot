import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findQuoteSource } from '../src/server/manuscript.ts';

function paper(t: { after: (fn: () => void) => void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-quote-source-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  return { root, write };
}

test('a quote is found in the source through markup, comments and line breaks', async t => {
  const { root, write } = paper(t);
  write('main.tex', '\\documentclass{article}\n\\begin{document}\n\\input{sections/intro}\n\\end{document}\n');
  write('sections/intro.tex',
    '\\section{Introduction}\n' +
    'The \\emph{segment} joints govern the\n' +
    'longitudinal stiffness of the tunnel ring. % a remark\n' +
    'Another sentence follows here.\n');
  const found = await findQuoteSource(root, 'The segment joints govern the longitudinal stiffness of the tunnel ring.');
  assert.deepEqual(found, {
    file: 'sections/intro.tex', lines: [2, 3],
    excerpt: 'The \\emph{segment} joints govern the\nlongitudinal stiffness of the tunnel ring. % a remark',
  });
  // A comment's words are not printed, so they cannot anchor a note.
  assert.equal(await findQuoteSource(root, 'a remark Another sentence follows'), null);
});

test('a long quote whose tail prints differently still matches by its head', async t => {
  const { root, write } = paper(t);
  write('main.tex', 'The measured convergence of the segmental tunnel ring during the first month of monitoring reached twelve millimetres.\n');
  const found = await findQuoteSource(root,
    'The measured convergence of the segmental tunnel ring during the first month of monitoring reached 12 mm [4].');
  assert.deepEqual(found?.lines, [1, 1]);
  assert.equal(found?.file, 'main.tex');
});

test('bibliography and Markdown sources match, build output does not', async t => {
  const { root, write } = paper(t);
  write('refs.bib', '@article{doe2020,\n  author = {Doe, Jane},\n  title = {Segmental lining behaviour under earth pressure},\n  year = {2020},\n}\n');
  write('notes.md', '# Notes\nSee [the lining study](https://example.com/lining) for the full discussion of joints.\n');
  write('build/main.tex', 'A generated copy holds this exact sentence about segment joints.\n');
  write('.papilot/cache.tex', 'A cached copy holds this exact sentence about segment joints.\n');

  const bib = await findQuoteSource(root, 'Segmental lining behaviour under earth pressure');
  assert.equal(bib?.file, 'refs.bib');
  assert.deepEqual(bib?.lines, [3, 3]);

  const md = await findQuoteSource(root, 'See the lining study for the full discussion of joints.');
  assert.equal(md?.file, 'notes.md');
  assert.deepEqual(md?.lines, [2, 2]);

  assert.equal(await findQuoteSource(root, 'A generated copy holds this exact sentence about segment joints.'), null,
    'build output is not a source anchor');
  assert.equal(await findQuoteSource(root, 'A cached copy holds this exact sentence about segment joints.'), null,
    'hidden tooling folders are not a source anchor');
});

test('a quote that is too short or stands nowhere finds nothing', async t => {
  const { root, write } = paper(t);
  write('main.tex', 'Figure 1 shows the ring.\n');
  assert.equal(await findQuoteSource(root, 'Figure 1'), null, 'too short to name a place');
  assert.equal(await findQuoteSource(root, 'This sentence was never written in the paper.'), null);
  assert.equal(await findQuoteSource(path.join(root, 'missing'), 'The segment joints govern the ring.'), null,
    'a missing paper folder is not an error');
});
