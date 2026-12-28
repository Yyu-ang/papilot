import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HtmlReading } from '../src/server/html-reading.ts';
import { headingKey, headingTitleText } from '../src/server/html-anchors.ts';

// A converter stand-in that writes exactly the HTML a test hands it, shaped
// the way latexml-oxide writes it (division wrappers, heading labels, tags).
function fixture(t: { after: (fn: () => void | Promise<void>) => void }) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-html-completeness-'));
  t.after(async () => {
    for (let attempt = 0; ; attempt++) {
      try { fs.rmSync(base, { recursive: true, force: true }); return; }
      catch (error) {
        if (attempt >= 50 || (error as NodeJS.ErrnoException).code !== 'EBUSY') throw error;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
  });
  const root = path.join(base, 'paper');
  const cacheRoot = path.join(base, 'cache');
  const script = path.join(base, 'converter.mjs');
  fs.mkdirSync(root, { recursive: true });
  const reading = new HtmlReading({
    cacheRoot,
    env: { ...process.env },
    converter: { command: process.execPath, args: [script] },
    timeoutMs: 30_000,
    prewarmDelayMs: 60 * 60 * 1000,
  });
  const render = (html: string) => fs.writeFileSync(script,
    `import fs from 'node:fs';\nfs.writeFileSync(process.argv[3].slice(7), ${JSON.stringify(html)});\n`);
  return { root, reading, render };
}

async function untilState(reading: HtmlReading, root: string, document: string, status: string) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const state = await reading.state('paper-1', root, document);
    if (state.status === status) return state;
    if (Date.now() > deadline) assert.fail(`state stayed ${state.status} (${state.error ?? ''}), wanted ${status}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

test('heading titles compare as text: markup, nested braces, math and wrapped lines', () => {
  assert.equal(headingKey(headingTitleText('Final \\textbf{bold} heading')), 'finalboldheading');
  assert.equal(headingKey(headingTitleText('Using \\emph{emphasis} in titles')), 'usingemphasisintitles');
  assert.equal(headingKey(headingTitleText('Bound for $\\lambda$-terms')), 'boundforterms');
  assert.equal(headingKey(headingTitleText('A heading that wraps\nacross two source lines')), 'aheadingthatwrapsacrosstwosourcelines');
  assert.equal(headingKey(headingTitleText('On \\emph{em} and $x^2$')), 'onemand');
  assert.equal(headingKey(headingTitleText('The \\LaTeX{} build')), 'thelatexbuild');
  assert.equal(headingKey(headingTitleText('Marks \\& notes')), 'marksnotes');
});

test('a section without its own paragraph needs its rendered title, not the raw source', async t => {
  const { root, reading, render } = fixture(t);
  fs.writeFileSync(path.join(root, 'main.tex'), [
    '\\documentclass{article}',
    '\\begin{document}',
    '\\section{First}',
    'First body.',
    '\\section{Final \\textbf{bold} heading}',
    '\\section{Bound for $\\lambda$-terms}',
    '\\section{A heading that wraps',
    'across two source lines}',
    '\\section{On \\emph{em} and $x^2$}',
    '\\end{document}',
    '',
  ].join('\n'));
  const wrapper = (number: number, title: string, body = '') =>
    `<section class="ltx_section"><h2 class="ltx_title ltx_title_section"><span class="ltx_tag ltx_tag_section">${number} </span>${title}</h2>${body}</section>`;
  const complete = [
    wrapper(1, 'First', '<p class="ltx_p">First body.</p>'),
    wrapper(2, 'Final <span class="ltx_text ltx_font_bold">bold</span> heading'),
    wrapper(3, 'Bound for <math alttext="\\lambda" display="inline"><mi>λ</mi></math>-terms'),
    wrapper(4, 'A heading that wraps across two source lines'),
    wrapper(5, 'On <em class="ltx_emph">em</em> and <math alttext="x^{2}" display="inline"><msup><mi>x</mi><mn>2</mn></msup></math>'),
  ].join('');
  render(`<html><body>${complete}</body></html>`);
  const ready = await untilState(reading, root, 'main.tex', 'ready');
  assert.ok(ready.key && !ready.stale);

  // A heading that really differs is still reported missing.
  const wrong = [
    wrapper(1, 'First', '<p class="ltx_p">First body.</p>'),
    wrapper(2, 'Final bold heading'),
    wrapper(3, 'Bound for terms'),
    wrapper(4, 'A heading that wraps across two source lines'),
    wrapper(5, 'Different closing words'),
  ].join('');
  fs.appendFileSync(path.join(root, 'main.tex'), '\n% revision\n');
  render(`<html><body>${wrong}</body></html>`);
  const failed = await untilState(reading, root, 'main.tex', 'failed');
  assert.match(failed.error ?? '', /incomplete.*4 of 5/);
});

test('chapter and part divisions are required like sections', async t => {
  const { root, reading, render } = fixture(t);
  fs.writeFileSync(path.join(root, 'main.tex'), [
    '\\documentclass{book}',
    '\\begin{document}',
    '\\part{First part}',
    '\\chapter{Opening chapter}',
    'Chapter body paragraph.',
    '\\section{Chapter section}',
    'Section body paragraph.',
    '\\chapter{Second chapter}',
    'Second chapter body paragraph.',
    '\\end{document}',
    '',
  ].join('\n'));
  const part = (inner: string) => '<section class="ltx_part"><h2 class="ltx_title ltx_title_part">'
    + '<span class="ltx_tag ltx_tag_part">Part I </span>First part</h2>' + inner + '</section>';
  const chapter = (number: number, title: string, inner: string) => `<section class="ltx_chapter"><h3 class="ltx_title ltx_title_chapter">`
    + `<span class="ltx_tag ltx_tag_chapter">Chapter ${number} </span>${title}</h3>${inner}</section>`;
  const section = '<section class="ltx_section"><h4 class="ltx_title ltx_title_section">'
    + '<span class="ltx_tag ltx_tag_section">1.1 </span>Chapter section</h4><p class="ltx_p">Section body paragraph.</p></section>';
  const opening = chapter(1, 'Opening chapter', '<p class="ltx_p">Chapter body paragraph.</p>' + section);
  const second = chapter(2, 'Second chapter', '<p class="ltx_p">Second chapter body paragraph.</p>');

  render(`<html><body>${part(opening + second)}</body></html>`);
  const ready = await untilState(reading, root, 'main.tex', 'ready');
  assert.ok(ready.key && !ready.stale);

  // Dropping a chapter used to pass as ready: only \section was required.
  fs.appendFileSync(path.join(root, 'main.tex'), '\n% revision\n');
  render(`<html><body>${part(opening)}</body></html>`);
  const failed = await untilState(reading, root, 'main.tex', 'failed');
  assert.match(failed.error ?? '', /incomplete.*3 of 4/);
  assert.match(failed.error ?? '', /Missing: Second chapter\./);
});

test('a nested division body does not stand in for the outer heading', async t => {
  const { root, reading, render } = fixture(t);
  fs.writeFileSync(path.join(root, 'main.tex'), [
    '\\documentclass{article}',
    '\\begin{document}',
    '\\section{Outer}',
    '\\section{Inner}',
    'Inner body paragraph.',
    '\\end{document}',
    '',
  ].join('\n'));
  const nested = (outer: string) => '<section class="ltx_section"><h2 class="ltx_title ltx_title_section">'
    + `<span class="ltx_tag ltx_tag_section">1 </span>${outer}</h2>`
    + '<section class="ltx_section"><h2 class="ltx_title ltx_title_section">'
    + '<span class="ltx_tag ltx_tag_section">1.1 </span>Inner</h2><p class="ltx_p">Inner body paragraph.</p></section></section>';
  render(`<html><body>${nested('Outer')}</body></html>`);
  const ready = await untilState(reading, root, 'main.tex', 'ready');
  assert.ok(ready.key && !ready.stale);

  fs.appendFileSync(path.join(root, 'main.tex'), '\n% revision\n');
  render(`<html><body>${nested('Wrong heading')}</body></html>`);
  const failed = await untilState(reading, root, 'main.tex', 'failed');
  assert.match(failed.error ?? '', /incomplete.*1 of 2/);
});

test('a headingless paper with an empty converted page fails instead of reporting ready', async t => {
  const { root, reading, render } = fixture(t);
  fs.writeFileSync(path.join(root, 'main.tex'),
    '\\documentclass{article}\n\\begin{document}\nJust one paragraph of prose.\n\\end{document}\n');
  render('<html><body></body></html>');
  const failed = await untilState(reading, root, 'main.tex', 'failed');
  assert.match(failed.error ?? '', /no visible content/);
  assert.equal(failed.key, undefined, 'an empty page is never published as a build');

  await reading.state('paper-1', root, 'main.tex', true);
  render('<html><body><p class="ltx_p">Just one paragraph of prose.</p></body></html>');
  const ready = await untilState(reading, root, 'main.tex', 'ready');
  assert.ok(ready.key && !ready.stale);
});

test('a converter failure is a terminal error carrying the converter message', async t => {
  const { root, reading } = fixture(t);
  fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\n\\begin{document}\n\\section{One}\nBody.\n\\end{document}\n');
  const script = path.join(root, '..', 'converter.mjs');
  fs.writeFileSync(script, 'console.error("latexml exploded: undefined control sequence"); process.exit(3);\n');
  const failed = await untilState(reading, root, 'main.tex', 'failed');
  assert.match(failed.error ?? '', /Converting to HTML failed/);
  assert.match(failed.error ?? '', /undefined control sequence/);
  assert.equal(failed.key, undefined);
  const again = await reading.state('paper-1', root, 'main.tex');
  assert.equal(again.status, 'failed', 'the terminal failure is reported without an immediate retry');
});
