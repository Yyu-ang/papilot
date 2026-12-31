import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bibQuoteFragments, findBibEntrySource, findBibliographyCommand, findQuoteSource } from '../src/server/manuscript.ts';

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

test('a printed bibliography entry is found in the .bib file by author and title', async t => {
  const { root, write } = paper(t);
  write('appendix/reference.tex', 'A table of segment types and their joint counts.\n');
  write('refs.bib',
    '@article{barth2019tunnels,\n' +
    '  author = {Barth, Adam and Doe, Jane},\n' +
    '  title = {Longitudinal stiffness of segmental tunnel rings},\n' +
    '  journal = {Tunnelling Journal},\n' +
    '  year = {2019},\n' +
    '}\n' +
    '@article{barth2021joints,\n' +
    '  author = {Barth, Adam},\n' +
    '  title = {Joint opening under earth pressure},\n' +
    '  year = {2021},\n' +
    '}\n' +
    '@book{smith2018rings,\n' +
    '  author = {Smith, John},\n' +
    '  title = {Longitudinal stiffness of segmental tunnel rings},\n' +
    '  year = {2018},\n' +
    '}\n');
  // As HTML reading quotes it: printed number first, citing sections last.
  const found = await findBibEntrySource(root,
    '[1] Adam Barth and Jane Doe. Longitudinal stiffness of segmental tunnel rings. Tunnelling Journal, 2019. Cited by: §12.1.');
  assert.equal(found?.file, 'refs.bib');
  assert.deepEqual(found?.lines, [1, 6], 'the whole entry, not the title line alone');
  assert.match(found?.excerpt ?? '', /@article\{barth2019tunnels,/);
  assert.match(found?.excerpt ?? '', /year = \{2019\}/);
  // A citation key led quote names its entry directly.
  const keyed = await findBibEntrySource(root, '[@barth2021joints] [2] Adam Barth. Joint opening under earth pressure. 2021.');
  assert.deepEqual(keyed?.lines, [7, 11]);
  // An entry the .bib files do not hold is not invented.
  assert.equal(await findBibEntrySource(root, '[9] Nobody Here. A study of nothing in particular. Cited by: §1.'), null);
  assert.equal(await findBibEntrySource(path.join(root, 'missing'), '[1] Adam Barth. Longitudinal stiffness.'), null);
});

test('the bibliography command and PDF search fragments come from the quote and sources', async t => {
  const { root, write } = paper(t);
  write('main.tex', '\\documentclass{article}\n\\begin{document}\nText.\n% \\bibliography{old}\n\\bibliography{refs}\n\\end{document}\n');
  write('appendix/reference.tex', 'A table. \\printbibliography\n');
  assert.deepEqual(await findBibliographyCommand(root), { file: 'main.tex', lines: [5, 5] },
    'the root document wins and a commented command does not count');
  const fragments = bibQuoteFragments('[1] Adam Barth and Jane Doe. Longitudinal stiffness of segmental tunnel rings. Cited by: §12.1.');
  assert.equal(fragments[0], 'Longitudinal stiffness of segmental tunnel rings');
  assert.ok(fragments.every(fragment => !fragment.includes('Cited by')));
});

test('a quote repeated across paragraphs is not silently anchored to the first copy', async t => {
  const { root, write } = paper(t);
  const repeated = 'The segment joints govern the longitudinal stiffness of the tunnel ring.';
  write('sections/intro.tex',
    'First paragraph introduces the model.\n' + repeated + '\n' +
    'A paragraph between the two copies.\n' + repeated + '\n');
  assert.equal(await findQuoteSource(root, repeated), null,
    'without PDF geometry or SyncTeX a repeated quote stays unanchored instead of picking the first copy');
  // A unique sentence in the same paper still anchors normally.
  assert.deepEqual((await findQuoteSource(root, 'A paragraph between the two copies.'))?.lines, [3, 3]);
});

test('two identical bibliography entries without a citation key stay unanchored', async t => {
  const { root, write } = paper(t);
  write('refs.bib',
    '@article{dup1,\n  author = {Barth, Adam},\n  title = {Longitudinal stiffness of segmental tunnel rings},\n  year = {2019},\n}\n' +
    '@article{dup2,\n  author = {Barth, Adam},\n  title = {Longitudinal stiffness of segmental tunnel rings},\n  year = {2019},\n}\n');
  assert.equal(await findBibEntrySource(root, '[1] Adam Barth. Longitudinal stiffness of segmental tunnel rings. 2019.'), null,
    'two entries with the same author and title cannot be told apart without the citation key');
  assert.deepEqual((await findBibEntrySource(root, '[@dup2] [1] Adam Barth. Longitudinal stiffness of segmental tunnel rings. 2019.'))?.lines, [6, 10],
    'a citation key in the quote still names its entry');
});