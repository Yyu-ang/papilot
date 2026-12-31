import { findCommand } from '../engine/src/core/platform.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectProblems, countProblems, locateProblems, parseLatexLog, parseSynctexView, placeLines, placeSpan, placementOrder, scrubLog, unwrapLog } from '../src/server/build-problems.ts';
import { passageOccurrences } from '../src/server/annotation-placement.ts';
import { Manuscripts, workingTree } from '../src/server/manuscript.ts';
import { PdfDocument } from '../engine/src/render/pdf.ts';
import { writeSettings } from '../engine/src/core/config.ts';

const fixture = fs.readFileSync(new URL('./fixtures/problems.log', import.meta.url), 'utf8');
const methods = './chapters/a-rather-long-directory-name-for-wrapping/methods-and-a-long-file-name.tex';
const files = new Set(['./main.tex', methods, './chapters/results.tex', 'build/main.aux', 'build/main.out']);
const isFile = (name: string) => files.has(name) || name.startsWith('/usr/');
const brief = (problems: ReturnType<typeof parseLatexLog>) => problems.map(p => [p.kind, p.key ?? p.amount ?? null, p.input ?? null, p.line ?? null, p.end ?? null]);

test('a pdfTeX log yields each problem with the file and line it came from', () => {
  assert.deepEqual(brief(parseLatexLog(fixture, isFile)), [
    ['label', 'sec:intro', null, null, null],
    ['reference', 'sec:missing', './main.tex', 6, null],
    ['citation', 'knuth84', './main.tex', 6, null],
    // TeX broke this file name across two log lines.
    ['overfull', 285.5, methods, 2, 4],
    ['citation', 'missing2020', methods, 5, null],
    ['overfull', 157.2, './chapters/results.tex', 2, 3],
    ['overfull', 251.1, './chapters/results.tex', 4, 7],
    ['reference', 'sec:nope', './chapters/results.tex', 11, null],
    // Reported after results.tex closed, so it belongs to main.tex.
    ['reference', 'fig:nothing', './main.tex', 10, null],
  ]);
});

test('box contents and messages with parentheses do not change the current file', () => {
  const log = [
    '(./main.tex (./a.tex',
    'Overfull \\hbox (3.2pt too wide) in paragraph at lines 4--5',
    '\\OT1/cmr/m/n/10 an aside (which never closes',
    ' []',
    '',
    'Underfull \\hbox (badness 10000) in paragraph at lines 7--7',
    '[]\\OT1/cmr/m/n/10 text)',
    '',
    'Package natbib Warning: Citation `smith (2020)\' on page 2 undefined on input line',
    '(natbib)                9.',
    '',
    'LaTeX Warning: Reference `a\' on page 2 undefined on input line 12.',
    ') (fig. 2) (./b.tex',
    'Overfull \\hbox (0.4pt too wide) in paragraph at lines 3--3',
    '[]',
    '',
    'LaTeX Font Warning: Font shape `OT1/cmr/bx/sc\' undefined',
    '(Font)              using `OT1/cmr/bx/n\' instead on input line 2.',
    '',
    'Package hyperref Warning: Token not allowed in a PDF string (Unicode):',
    '(hyperref)                removing `math shift\' on input line 6.',
    '',
    'LaTeX Warning: There were undefined references.',
    '))',
  ].join('\n');
  const known = new Set(['./main.tex', './a.tex', './b.tex']);
  assert.deepEqual(brief(parseLatexLog(log, name => known.has(name))), [
    ['overfull', 3.2, './a.tex', 4, 5],
    ['citation', 'smith (2020)', './a.tex', 9, null],
    ['reference', 'a', './a.tex', 12, null],
    // Below the 1pt threshold: dropped. Font substitutions and summaries are ignored.
    ['other', null, './b.tex', 6, null],
  ]);
});

test('a failed build reports its error at the file and line TeX names', () => {
  const log = [
    '(./main.tex (./chapters/fig.tex',
    '',
    './chapters/fig.tex:2: LaTeX Error: File `figures/missing-plot\' not found.',
    '',
    'See the LaTeX manual or LaTeX Companion for explanation.',
    'Type  H <return>  for immediate help.',
    ' ...                                              ',
    '',
    'l.2 \\includegraphics{figures/missing-plot}',
    '                                          ',
    'I could not locate the file with any of these extensions: (and more',
    '.pdf,.png,.jpg',
    '',
    './chapters/fig.tex:2:  ==> Fatal error occurred, no output PDF file produced!',
  ].join('\n');
  const problems = parseLatexLog(log, name => ['./main.tex', './chapters/fig.tex'].includes(name));
  assert.deepEqual(brief(problems), [['missing-file', 'figures/missing-plot', './chapters/fig.tex', 2, null]]);
  assert.deepEqual(countProblems(problems), { errors: 1, warnings: 0, minor: 0 });
});

test('a remark repeated for many objects is listed once, and cleveref copies of labels are skipped', () => {
  const log = [
    '(./main.tex',
    ...[1, 2, 3].map(n => `pdfTeX warning (ext4): destination with the same identifier (name{equation.${n}}) has been already used, duplicate ignored`),
    '',
    "LaTeX Warning: Label `s:one' multiply defined.",
    '',
    "LaTeX Warning: Label `s:one@cref' multiply defined.",
    ')',
  ].join('\n');
  const problems = parseLatexLog(log, name => name === './main.tex');
  assert.deepEqual(problems.map(p => [p.kind, p.key ?? null, p.count ?? 1]), [['other', null, 3], ['label', 's:one', 1]]);
});

test('the source context after a pdfTeX warning cannot close the current file', () => {
  // hyperref's duplicate page anchor quotes the line from its left edge, so
  // the ")" of a parenthetical remark arrives without its "(".
  const log = [
    '(./main.tex (./chap.tex [1]',
    'pdfTeX warning (ext4): destination with the same identifier (name{page.1}) has ',
    'been already used, duplicate ignored',
    '<to be read again> ',
    '                   \\relax ',
    'l.4 ...that goes on and on and on and on) \\newpage',
    '                                                   [1]',
    '',
    "LaTeX Warning: Reference `c:missing' on page 2 undefined on input line 5.",
    '',
    ')',
    '',
    "LaTeX Warning: Reference `m:after' on page 2 undefined on input line 5.",
    ')',
  ].join('\n');
  const problems = parseLatexLog(log, name => ['./main.tex', './chap.tex'].includes(name));
  assert.deepEqual(problems.filter(p => p.kind === 'reference').map(p => [p.key, p.input]), [['c:missing', './chap.tex'], ['m:after', './main.tex']]);
  // TeX goes on printing after the context's indented second half, so a file
  // that ends there closes, and the next one opens, on that line.
  const next = [
    '(./main.tex (./a.tex',
    'pdfTeX warning (ext4): destination with the same identifier (name{equation.5}) ',
    'has been already used, duplicate ignored',
    '<to be read again> ',
    '                   \\relax ',
    'l.105 \\begin{equation}',
    '                      ) (./b.tex',
    "LaTeX Warning: Reference `b:one' on page 3 undefined on input line 4.",
    '',
    '))',
  ].join('\n');
  assert.deepEqual(parseLatexLog(next, name => ['./main.tex', './a.tex', './b.tex'].includes(name)).filter(p => p.kind === 'reference').map(p => [p.key, p.input]), [['b:one', './b.tex']]);
});

test('file names TeX wrapped inside a character, or with spaces, keep their file', () => {
  const name = './章节目录/第一部分的很长的目录名称用于测试/引言和背景介绍.tex', opened = Buffer.from('(' + name);
  // pdfTeX cuts at 79 bytes, here inside 背; LuaTeX breaks before a character that would not fit.
  let lua = 79; while ((opened[lua] & 0xc0) === 0x80) lua--;
  const isFile = (file: string) => ['./main.tex', name, './sub dir/my chapter.tex'].includes(file);
  for (const cut of [79, lua]) {
    const log = Buffer.concat([Buffer.from('(./main.tex\n'), opened.subarray(0, cut), Buffer.from('\n'), opened.subarray(cut), Buffer.from("\n\nLaTeX Warning: Reference `a:inside' on page 1 undefined on input line 3.\n\n)\n)\n")]);
    assert.deepEqual(brief(parseLatexLog(log, isFile)), [['reference', 'a:inside', name, 3, null]], `cut at ${cut} bytes`);
  }
  // pdfTeX prints a name with spaces without quotes.
  const spaced = "(./main.tex (./sub dir/my chapter.tex\n\nLaTeX Warning: Reference `c:in' on page 1 undefined on input line 1.\n\n)\n)";
  assert.deepEqual(brief(parseLatexLog(spaced, isFile)), [['reference', 'c:in', './sub dir/my chapter.tex', 1, null]]);
});

test('labels are looked up only in files TeX read, count once, and generated files are named rather than shown', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-labels-'));
  try {
    fs.mkdirSync(path.join(root, 'build'));
    fs.writeFileSync(path.join(root, 'main.tex'), '\\section{A}\\label{dup}\n\\input{chap}\n');
    fs.writeFileSync(path.join(root, 'chap.tex'), 'Text.\n\\section{B}\\label{dup}\n');
    fs.writeFileSync(path.join(root, 'main_old.tex'), '\\label{dup}\n');
    fs.writeFileSync(path.join(root, 'build/main.bbl'), '\\begin{thebibliography}{1}\n');
    const log = [
      '(./main.tex (build/main.aux',
      '',
      "LaTeX Warning: Label `dup' multiply defined.",
      '',
      ') (./chap.tex) (build/main.bbl',
      '',
      'Package biblatex Warning: The following entry could not be found',
      '(biblatex)                in the database: knuth',
      '',
      'build/main.bbl:5: Misplaced alignment tab character &.',
      'l.5 \\newblock {\\em Tables &',
      '                            ',
      '))',
    ].join('\n');
    const problems = collectProblems(log, { cwd: root, root, sourceDir: 'paper' });
    assert.deepEqual(problems.map(p => [p.kind, p.file ?? null, p.line ?? null]), [['label', 'paper/main.tex', 1], ['label', 'paper/chap.tex', 2], ['other', null, null], ['error', null, null]]);
    assert.equal(problems[3].message, 'main.bbl:5: Misplaced alignment tab character &.');
    assert.deepEqual(countProblems(problems), { errors: 1, warnings: 1, minor: 1 });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('errors and warnings are placed before typesetting remarks when there are too many', () => {
  const severities = ['minor', 'minor', 'warning', 'minor', 'error'] as const;
  assert.deepEqual([...placementOrder(severities.map(severity => ({ severity })), 2)].sort(), [2, 4]);
});

test('the served log hides the build folder and home, even when home is the root', () => {
  const separator = path.sep, build = ['', 'data', 'build'].join(separator), home = ['', 'Users', 'me'].join(separator);
  assert.equal(scrubLog(`${build}${separator}x.tex in ${home}${separator}paper`, build, home), `…${separator}x.tex in ~${separator}paper`);
  assert.equal(scrubLog('(/usr/share/a.sty)', undefined, separator), '(/usr/share/a.sty)');
});

test('log lines TeX wrapped at 79 characters are joined again', () => {
  const long = 'x'.repeat(79);
  assert.deepEqual(unwrapLog(`${long}\nend\nshort\n`), [`${long}end`, 'short', '']);
});

test('synctex view records become boxes on zero-based pages', () => {
  assert.deepEqual(parseSynctexView('SyncTeX result begin\nOutput:main.pdf\nPage:2\nx:257.4\ny:134.7\nh:133.7\nv:136.7\nW:343.7\nH:8.8\nbefore:\nSyncTeX result end\n'),
    [{ page: 1, x: 257.4, y: 134.7, h: 133.7, v: 136.7, W: 343.7, H: 8.8 }]);
});

test('a bibliography span is searched page by page, not placed on its last page', () => {
  // The \bibliography line's boxes cover References pages 25–27 (0-based
  // 24–26); entry [1] stands at the top of the first of them.
  const box = (page: number) => ({ page, x: 59, y: 90, h: 59, v: 100, W: 382, H: 10 });
  const boxes = [box(26), box(24), box(25), box(24)];
  const hits: Record<number, Record<string, number[][]>> = {
    24: { 'Segmental lining behaviour': [[59, 70, 441, 84]], 'Adam Barth': [[59, 56, 200, 70]] },
    25: { 'Adam Barth': [[59, 300, 200, 314]] },
    26: { 'Segmental lining behaviour': [[59, 500, 441, 514]] },
  };
  const openPage = (page: number) => ({
    bounds: [0, 0, 500, 700], width: 500, height: 700,
    search: (needle: string) => hits[page]?.[needle] ?? [],
  });
  // The title fragment hits two pages; the first hit is the entry's page,
  // not the span's last page.
  assert.deepEqual(placeSpan(boxes, ['Segmental lining behaviour', 'Adam Barth'], openPage),
    { page: 24, rect: [0.118, 0.1, 0.882, 0.12] });
  // A weaker fragment's earlier hit never outranks the title's later one:
  // the same author stands in an earlier entry too.
  const laterTitle = (page: number) => ({
    bounds: [0, 0, 500, 700], width: 500, height: 700,
    search: (needle: string) => needle === 'Adam Barth' && page === 24 ? [[59, 56, 200, 70]]
      : needle === 'Segmental lining behaviour' && page === 26 ? [[59, 500, 441, 514]] : [],
  });
  assert.equal(placeSpan(boxes, ['Segmental lining behaviour', 'Adam Barth'], laterTitle)?.page, 26);
  // A one-page bibliography is searched too, not banded.
  assert.deepEqual(placeSpan([box(24)], ['Adam Barth'], openPage),
    { page: 24, rect: [0.118, 0.08, 0.4, 0.1] });
  // Nothing found: a band across the middle of the first covered page.
  assert.deepEqual(placeSpan(boxes, ['No such entry anywhere'], openPage),
    { page: 24, rect: [0.118, 0.42, 0.882, 0.58] });
  assert.equal(placeSpan([], ['Adam Barth'], openPage), null);
  assert.equal(placeSpan(boxes, ['Adam Barth'], () => null), null);
});

test('a quote printed on several pages is placed only when it names one occurrence', async () => {
  // One source line prints on two pages (a heading also listed in the
  // contents). A quote found on both is ambiguous, not the first hit; a
  // quote found on one page still narrows to that page.
  const index = { view: () => [[1, 50, 110, 50, 110, 400, 60], [2, 50, 110, 50, 110, 400, 60]] } as never;
  const open = (hits: Record<number, Record<string, number[][]>>) => (page: number) => ({
    bounds: [0, 0, 500, 700], width: 500, height: 700,
    search: (needle: string) => hits[page]?.[needle] ?? [],
  });
  const title = 'Segmental lining behaviour';
  assert.equal(await placeLines(index, 'main.tex', [4], 0,
    open({ 0: { [title]: [[50, 100, 300, 120]] }, 1: { [title]: [[50, 200, 300, 220]] } }), title), null,
    'a repeated quote across pages is not silently placed on the first page');
  assert.deepEqual(await placeLines(index, 'main.tex', [4], 0,
    open({ 1: { [title]: [[250, 350, 500, 400]] } }), title),
    { page: 1, rect: [0.5, 0.5, 1, 0.5714] });
});

test('a word selection narrows the passage box to its printed words', async () => {
  // One printed page, 500x700pt; the passage box SyncTeX names for the
  // source line is x 50..450, y 50..110. Glyphs are 5pt wide, 10pt tall.
  const printed = (rows: [string, number][]) => ({
    bounds: [0, 0, 500, 700] as [number, number, number, number],
    lines: rows.map(([text, y]) => ({ chars: [...text].map((char, column) => ({ text: char, rect: [50 + column * 5, y, 55 + column * 5, y + 10] as [number, number, number, number] })) })),
    raster: () => ({ width: 500, height: 700, pixels: new Uint8Array() }),
  });
  const index = { view: () => [[1, 50, 110, 50, 110, 400, 60]] } as never;
  const open = (rows: [string, number][]) => () => {
    const page = printed(rows);
    return { bounds: page.bounds, width: 500, height: 700, occurrences: (needle: string) => passageOccurrences(page, needle) };
  };
  const narrow = (rows: [string, number][], quote: string, context: { before?: string; after?: string } = {}) =>
    placeLines(index, 'main.tex', [4], 0, open(rows), undefined, { quote, ...context });

  // The same words print above the passage too; the occurrence inside
  // the passage box wins, as one line box, not the whole paragraph.
  const inside = await narrow([
    ['personal workspace for everyone', 20],
    ['a personal workspace for tunnels and rings', 60],
  ], 'personal workspace for');
  assert.equal(inside?.narrowed, true);
  assert.deepEqual(inside?.rects, [[0.12, 0.0857, 0.34, 0.1]]);
  assert.deepEqual(inside?.rect, inside?.rects?.[0]);

  // A selection wrapping onto the next printed line keeps a box per line.
  const wrapped = await narrow([
    ['a personal workspace', 60],
    ['for tunnels and rings', 80],
  ], 'personal workspace for');
  assert.equal(wrapped?.narrowed, true);
  assert.equal(wrapped?.rects?.length, 2);
  assert.deepEqual(wrapped?.rect, [0.1, 0.0857, 0.3, 0.1286]);

  // Repeated inside the passage, the stored context tells them apart.
  const repeated = await narrow([
    ['alpha personal workspace for tunnels', 60],
    ['beta personal workspace for segments', 80],
  ], 'personal workspace for', { before: 'beta ', after: ' segments' });
  assert.equal(repeated?.narrowed, true);
  assert.equal(repeated?.rect[1], 0.1143, 'the beta occurrence, on the second line');

  // Nothing to tell two occurrences apart, or words the page does not
  // print: the passage box stands, marked as not narrowed.
  for (const rows of [
    [['personal workspace for tunnels', 60], ['personal workspace for tunnels', 80]] as [string, number][],
    [['a passage about tunnels and rings', 60]] as [string, number][],
  ]) {
    const fallback = await narrow(rows, 'personal workspace for');
    assert.equal(fallback?.narrowed, false);
    assert.deepEqual(fallback?.rect, [0.1, 0.0714, 0.9, 0.1571]);
    assert.deepEqual(fallback?.rects, [fallback?.rect]);
  }

  // The same selection printed on both pages the passage's lines map to:
  // stored context picks the right page; without it the first passage box
  // stands as not narrowed.
  const twoLines = { view: (_file: string, line: number) => line === 1
    ? [[1, 50, 110, 50, 110, 400, 60]] : [[2, 50, 110, 50, 110, 400, 60]] } as never;
  const pageText = (rows: [string, number][]) => {
    const page = printed(rows);
    return { bounds: page.bounds, width: 500, height: 700, occurrences: (needle: string) => passageOccurrences(page, needle) };
  };
  const acrossPages = (context: { before?: string; after?: string } = {}) => placeLines(twoLines, 'main.tex', [1, 2], 0,
    page => page === 0 ? pageText([['alpha personal workspace for tunnels', 60]])
      : pageText([['beta personal workspace for segments', 60]]),
    undefined, { quote: 'personal workspace for', ...context });
  assert.equal((await acrossPages())?.narrowed, false, 'a cross-page repeat without context is not narrowed');
  const acrossChosen = await acrossPages({ before: 'beta ', after: ' segments' });
  assert.equal(acrossChosen?.narrowed, true);
  assert.equal(acrossChosen?.page, 1);
});

const latexmk = (() => {
  try { execFileSync('pdflatex', ['--version'], { stdio: 'ignore' }); execFileSync('synctex', ['help'], { stdio: 'ignore' }); return findCommand('latexmk') ?? ''; } catch { return ''; }
})();

test('a usable PDF keeps compiler errors visible by default and stop-on-error remains available', { skip: !latexmk && 'needs TeX and SyncTeX', timeout: 60000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-continue-errors-')), manuscripts = new Manuscripts();
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  async function settled() {
    const expected = await workingTree(root);
    for (let attempt = 0; attempt < 600; attempt++) {
      const { build } = await manuscripts.state('paper', root);
      if (build.tree === expected && build.status !== 'building') return build;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('Compilation did not finish');
  }
  try {
    fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nBefore. \\PackageError{fixture}{Highlighting unavailable}{} After.\n\\end{document}\n');
    git('init', '-q'); git('add', '.'); git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Paper');
    const built = await settled();
    assert.equal(built.status, 'ready', built.error);
    assert.equal(built.current, true);
    assert.equal(built.problems?.errors, 1);
    const problems = await manuscripts.problems('paper');
    assert.match(problems.problems.find(p => p.severity === 'error')!.message, /Highlighting unavailable/);
    const pdf = new PdfDocument(manuscripts.pdf('paper', built.key!));
    try { assert.match(pdf.page(0).text(), /Before\.[\s\S]*After\./); } finally { pdf.close(); }

    const review = await manuscripts.captureReview(root, root, 'recovered-review');
    assert.match(review.errors?.join('\n') ?? '', /Highlighting unavailable/);
    assert.ok(review.lines.length && review.pdf && fs.existsSync(review.pdf));
    assert.deepEqual((await manuscripts.captureReview(root, root, 'cached-review')).errors, review.errors, 'Cached PDF text must retain the build diagnostics');

    writeSettings(root, { halt_on_error: true });
    await manuscripts.state('paper', root, true);
    const failed = await settled();
    assert.equal(failed.status, 'failed');
    assert.equal(failed.key, built.key, 'A failed strict build preserves the earlier preview');

    // Errors from a helper can accompany a PDF without appearing in the TeX log.
    writeSettings(root, { halt_on_error: false });
    fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nHello \\cite{knuth}.\n\\bibliographystyle{plain}\n\\bibliography{refs}\n\\end{document}\n');
    fs.writeFileSync(path.join(root, 'refs.bib'), '@book{knuth, author={Donald Knuth}, title={The TeXbook}, year={1984}, publisher={AW}}\n@article{broken, author = {A, title = {unterminated\n');
    const bibliography = await settled();
    assert.equal(bibliography.status, 'ready', bibliography.error);
    assert.notEqual(bibliography.key, built.key);
    assert.match((await manuscripts.problems('paper')).problems.filter(p => p.severity === 'error').map(p => p.message).join('\n'), /Illegal end of database file/);
  } finally { manuscripts.forgetProject('paper'); fs.rmSync(root, { recursive: true, force: true }); }
});

test('duplicate references on one source line do not shift the next problem to an earlier mark', { skip: !latexmk && 'needs TeX and SyncTeX' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-repeat-reference-'));
  try {
    fs.writeFileSync(path.join(root, 'main.tex'), String.raw`\documentclass{article}
\begin{document}
First \ref{a}; second \ref{a}; third \ref{b}.
\end{document}
`);
    execFileSync(latexmk, ['-pdf', '-synctex=1', '-interaction=nonstopmode', 'main.tex'], { cwd: root, stdio: 'ignore' });
    const problems = collectProblems(fs.readFileSync(path.join(root, 'main.log')), { cwd: root, root, sourceDir: '' });
    assert.deepEqual(problems.filter(p => p.kind === 'reference').map(p => [p.key, p.occurrence]), [['a', 0], ['b', 2]]);
    const pdf = path.join(root, 'main.pdf'), document = new PdfDocument(pdf), page = document.page(0);
    try {
      const located = await locateProblems(problems, pdf, () => page);
      const marks = page.search('??').sort((a, b) => a[0] - b[0]);
      assert.equal(marks.length, 3);
      const b = located.find(p => p.key === 'b')!, center = (marks[2][0] + marks[2][2]) / 2;
      assert.ok(b.rect && b.rect[0] * page.width + page.bounds[0] < center && b.rect[2] * page.width + page.bounds[0] > center, JSON.stringify(b));
      assert.equal('occurrence' in b, false);
      assert.equal(countProblems(located).warnings, 2);
    } finally { document.close(); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a compiled paper lists its problems on the pages where they appear', { skip: !latexmk && 'needs latexmk, pdflatex and synctex', timeout: 120000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-problems-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root }).toString().trim();
  const manuscripts = new Manuscripts();
  async function settled() {
    const expected = await workingTree(root);
    for (let attempt = 0; attempt < 600; attempt++) {
      const { build } = await manuscripts.state('paper', root);
      if (build.tree === expected && build.status !== 'building') return build;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('Compilation did not finish');
  }
  try {
    fs.mkdirSync(path.join(root, 'chapters'));
    fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\n\\begin{document}\n\\section{One}\\label{s:one}\nSee \\ref{s:missing} and \\cite{nobody}.\n\\input{chapters/two}\n\\end{document}\n');
    fs.writeFileSync(path.join(root, 'chapters/two.tex'), '\\section{Two}\\label{s:one}\n\\newpage\nLater \\ref{s:gone} here.\n\n\\noindent\\hbox{\\rule{1.2\\textwidth}{1pt}}\n\nThe end.\n');
    git('init', '-q'); git('add', '.'); git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Paper');
    writeSettings(root, { halt_on_error: true });
    const build = await settled();
    assert.equal(build.status, 'ready', build.error);
    // The label defined twice is listed at both places but counts once.
    assert.deepEqual(build.problems, { errors: 0, warnings: 4, minor: 1 });
    const result = await manuscripts.problems('paper');
    assert.equal(result.key, build.key);
    const brief = result.problems.map(p => [p.kind, p.key ?? null, p.file, p.line, p.page]);
    assert.deepEqual(brief, [
      ['label', 's:one', 'main.tex', 3, 0],
      ['reference', 's:missing', 'main.tex', 4, 0],
      ['citation', 'nobody', 'main.tex', 4, 0],
      ['label', 's:one', 'chapters/two.tex', 1, 0],
      ['reference', 's:gone', 'chapters/two.tex', 3, 1],
      ['overfull', null, 'chapters/two.tex', 5, 1],
    ]);
    for (const problem of result.problems) assert.ok(problem.rect && problem.rect.every(value => value >= 0 && value <= 1), problem.kind);
    // The reference's mark is its "??", far narrower than the line.
    const missing = result.problems.find(p => p.key === 's:missing')!.rect!;
    assert.ok(missing[2] - missing[0] < 0.08, String(missing));
    assert.match(manuscripts.log('paper'), /Reference `s:missing'/);
    assert.doesNotMatch(manuscripts.log('paper'), new RegExp(os.homedir().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

    // A failure lists its error. TeX stopped before references resolved, so
    // its own warnings are dropped; the previous PDF stays, with its warnings.
    fs.writeFileSync(path.join(root, 'chapters/two.tex'), '\\section{Two}\n\\includegraphics{nowhere}\n');
    const failed = await settled();
    assert.equal(failed.status, 'failed');
    assert.equal(failed.key, build.key);
    assert.deepEqual(failed.problems, { errors: 1, warnings: 4, minor: 1 });
    const errors = await manuscripts.problems('paper');
    assert.equal(errors.key, build.key);
    assert.deepEqual(errors.problems.map(p => [p.kind, p.file, p.line, p.page]), [['error', 'chapters/two.tex', 2, undefined], ...brief.map(([kind, , file, line, page]) => [kind, file, line, page])]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a failure outside TeX, or in a file TeX generated, still says what went wrong', { skip: !latexmk && 'needs latexmk, pdflatex and bibtex', timeout: 120000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-bib-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root }).toString().trim();
  const manuscripts = new Manuscripts();
  async function settled() {
    const expected = await workingTree(root);
    for (let attempt = 0; attempt < 600; attempt++) {
      const { build } = await manuscripts.state('paper', root);
      if (build.tree === expected && build.status !== 'building') return build;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('Compilation did not finish');
  }
  try {
    fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nHello \\cite{knuth}.\n\\bibliographystyle{plain}\n\\bibliography{refs}\n\\end{document}\n');
    fs.writeFileSync(path.join(root, 'refs.bib'), '@book{knuth, author={Donald Knuth}, title={The TeXbook}, year={1984}, publisher={AW}}\n@article{broken, author = {A, title = {unterminated\n');
    git('init', '-q'); git('add', '.'); git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Paper');
    writeSettings(root, { halt_on_error: true });
    // BibTeX fails; the TeX log has no error at all.
    assert.equal((await settled()).status, 'failed');
    const bibtex = (await manuscripts.problems('paper')).problems.filter(p => p.severity === 'error');
    assert.equal(bibtex.length, 1);
    assert.match(bibtex[0].message, /Illegal end of database file---line 2 of file refs\.bib/);
    assert.doesNotMatch(bibtex[0].message, /cache\/builds/);
    // TeX fails inside the .bbl that BibTeX wrote.
    fs.writeFileSync(path.join(root, 'refs.bib'), '@book{knuth, author={Donald Knuth}, title={Tables & Alignment}, year={1984}, publisher={AW}}\n');
    assert.equal((await settled()).status, 'failed');
    const bbl = (await manuscripts.problems('paper')).problems.filter(p => p.severity === 'error');
    assert.deepEqual(bbl.map(p => [p.message, p.file]), [['main.bbl:5: Misplaced alignment tab character &.', undefined]]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
