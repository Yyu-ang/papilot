import { pdfBytes } from '../engine/tests/pdf.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { anchor, commitChanges, followLines, gitAbortMerge, gitCommit, gitDiff, gitFinishMerge, gitIgnore, gitRemote, gitStamp, gitStatus, mergeConflicts, parseStatus, parseSynctex, pdfWords, settleLines, sourceExcerpt, workingTree } from '../src/server/manuscript.ts';
import { opcodes } from '../engine/src/core/diff.ts';
import { notesInstructions, readNotesInstructions } from '../src/notes.ts';
import type { Annotation } from '../src/shared.ts';

test('Git status parsing keeps branch counts, renames, untracked files and line counts', () => {
  const output = ['# branch.oid abc', '# branch.head main', '# branch.upstream origin/main', '# branch.ab +2 -1', '1 .M N... 100644 100644 100644 a b chapters/intro file.tex', '2 R. N... 100644 100644 100644 a b R100 new.tex', 'old.tex', '? notes.md', ''].join('\0');
  const numstat = ['3\t1\tchapters/intro file.tex', '0\t0\t', 'old.tex', 'new.tex', ''].join('\0');
  assert.deepEqual(parseStatus(output, numstat), {
    branch: 'main', upstream: 'origin/main', ahead: 2, behind: 1,
    files: [
      { path: 'chapters/intro file.tex', status: 'M', staged: false, unstaged: true, lines: [3, 1] },
      { path: 'new.tex', status: 'R', staged: true, unstaged: false, lines: [0, 0], from: 'old.tex' },
      { path: 'notes.md', status: '?', staged: false, unstaged: true },
    ],
  });
});

test('the working tree snapshot includes uncommitted edits without touching the index', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-manuscript-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root }).toString().trim();
  try {
    git('init', '-q');
    fs.writeFileSync(path.join(root, 'main.tex'), 'Original.\n');
    fs.writeFileSync(path.join(root, '.gitignore'), 'build/\n');
    git('add', '.'); git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Initial');
    const committed = git('rev-parse', 'HEAD^{tree}');
    return Promise.resolve().then(async () => {
      assert.equal(await workingTree(root), committed);
      fs.writeFileSync(path.join(root, 'main.tex'), 'Accepted change.\n');
      fs.writeFileSync(path.join(root, 'notes.tex'), 'New file.\n');
      fs.mkdirSync(path.join(root, 'build')); fs.writeFileSync(path.join(root, 'build/main.pdf'), 'ignored');
      const tree = await workingTree(root);
      assert.notEqual(tree, committed);
      assert.equal(git('show', `${tree}:main.tex`), 'Accepted change.');
      assert.equal(git('show', `${tree}:notes.tex`), 'New file.');
      assert.throws(() => git('show', `${tree}:build/main.pdf`));
      assert.equal(git('diff', '--cached', '--name-only'), '', 'The real index stays untouched');
      assert.match(git('status', '--porcelain'), /\?\? notes\.tex/);
      const status = await gitStatus(root);
      assert.deepEqual(status.files.map(file => [file.path, file.status]), [['main.tex', 'M'], ['notes.tex', '?']]);
      assert.equal(status.head?.subject, 'Initial');
    }).finally(() => fs.rmSync(root, { recursive: true, force: true }));
  } catch (error) { fs.rmSync(root, { recursive: true, force: true }); throw error; }
});

test('located lines follow the passage into the file as it is now', () => {
  const before = ['intro', 'a', 'marked one', 'marked two', 'b', 'end'];
  const follow = (after: string[], lines: [number, number]) => followLines(opcodes(before, after), lines);
  assert.deepEqual(follow(['new', 'lines', ...before], [3, 4]), [5, 6], 'edits above shift the passage');
  assert.deepEqual(follow([...before.slice(0, 5), 'added', 'end'], [3, 4]), [3, 4], 'edits below leave it');
  assert.deepEqual(follow(['intro', 'a', 'marked one', 'reworded', 'b', 'end'], [3, 4]), [3, 4], 'an edit inside keeps its lines');
  assert.deepEqual(follow(['intro', 'a', 'marked one', 'inserted', 'marked two', 'b', 'end'], [3, 4]), [3, 5], 'an insertion inside widens it');
  assert.deepEqual(follow(['intro', 'a', 'added', 'marked one', 'marked two', 'added', 'b', 'end'], [3, 4]), [4, 5], 'lines added just outside stay outside');
  assert.deepEqual(follow(['intro', 'a', 'marked once', 'marked two', 'b', 'end'], [3, 3]), [3, 3], 'a line reworded in place is followed');
  assert.equal(follow(['intro', 'a', 'b', 'end'], [3, 4]), null, 'a deleted passage has no lines');
  assert.equal(follow(['intro', 'something else entirely', 'end'], [3, 4]), null, 'nor one rewritten with its neighbours');
});

test('SyncTeX output resolves to a normalized source path and line', () => {
  const output = 'SyncTeX result begin\nOutput:/b/src/build/main.pdf\nInput:/b/src/./chapters/intro.tex\nLine:21\nColumn:-1\nSyncTeX result end\n';
  assert.deepEqual(parseSynctex(output), { input: path.normalize('/b/src/chapters/intro.tex'), line: 21 });
  assert.equal(parseSynctex('SyncTeX result begin\nSyncTeX result end\n'), null);
});

test('PDF notes reach the agent quoting each marked region and its source', () => {
  const note = (comment: string, extra: Partial<Annotation> = {}): Annotation => ({ id: comment, projectId: 'p', key: 'k', page: 1, rect: [0, 0, 1, 1], comment, quote: 'The operator applies a compatible revision.', source: { file: 'main.tex', lines: [31, 33] }, createdAt: 1, ...extra });
  const single = notesInstructions([note('Define "compatible" here.')]);
  assert.match(single, /1\. Page 2 · main\.tex lines 31–33\n   PDF text: "The operator applies a compatible revision\."\n   Note: Define "compatible" here\./);
  const withSource = notesInstructions([note('Explain the operator.', { source: { file: 'main.tex', lines: [30, 32], excerpt: '\\begin{equation}\n  D_{t+1} = D_t \\oplus \\Delta_t\n\\end{equation}' } })]);
  assert.match(withSource, /main\.tex lines 30–32\n   LaTeX source of the marked region:\n   ```latex\n   \\begin\{equation\}\n     D_\{t\+1\} = D_t \\oplus \\Delta_t\n   \\end\{equation\}\n   ```\n   PDF text:/);
  const many = notesInstructions([note('Shorten.'), note('Redraw this figure.', { quote: '', source: { file: 'figures.tex', lines: [5, 5] }, page: 3 })]);
  assert.match(many, /2\. Page 4 · figures\.tex line 5\n   Marked region: a figure, equation or other non-text area\n   Note: Redraw this figure\./);
});

test('bibliography and approximate notes name their anchor without claiming SyncTeX', () => {
  const note = (comment: string, extra: Partial<Annotation> = {}): Annotation => ({ id: comment, projectId: 'p', key: 'k', page: 11, rect: [0.08, 0.42, 0.92, 0.58], comment, quote: '[1] Adam Barth and Jane Doe. Longitudinal stiffness of segmental tunnel rings. Cited by: §12.1.', source: { file: 'refs.bib', lines: [1, 6], excerpt: '@article{barth2019tunnels,\n  author = {Barth, Adam and Doe, Jane},\n}' }, anchorPrecision: 'bib', createdAt: 1, ...extra });
  const bib = notesInstructions([note('Fix the journal name.')]);
  assert.match(bib, /1\. Page 12 · refs\.bib lines 1–6/);
  assert.match(bib, /Anchor: bibliography entry — edit the \.bib entry named above/);
  assert.match(bib, /Bibliography entry \(\.bib\) for the marked reference:\n   ```bibtex\n   @article\{barth2019tunnels,/);
  assert.doesNotMatch(bib, /SyncTeX/, 'a bibliography anchor was not mapped by SyncTeX');
  assert.doesNotMatch(bib, /appendix\/reference\.tex/);
  assert.deepEqual(readNotesInstructions(bib), [{
    context: ['Anchor: bibliography entry — edit the .bib entry named above; the quoted text is the entry as printed.'],
    where: 'Page 12 · refs.bib lines 1–6',
    quote: '[1] Adam Barth and Jane Doe. Longitudinal stiffness of segmental tunnel rings. Cited by: §12.1.',
    comment: 'Fix the journal name.',
  }], 'the message still reads back as the note');
  for (const anchorPrecision of ['generated', 'section', 'quote'] as const) {
    const approx = notesInstructions([note('Tighten this.', { anchorPrecision, source: { file: 'main.tex', lines: [40, 44] }, quote: 'Contents entry text.' })]);
    assert.match(approx, /Anchor: approximate — locate the passage by the quoted text/);
    assert.doesNotMatch(approx, /SyncTeX mapped/);
  }
  assert.match(notesInstructions([note('Exact.', { anchorPrecision: 'exact', source: { file: 'main.tex', lines: [4, 4] }, quote: 'A sentence.' })]),
    /SyncTeX mapped each marked region/, 'exact notes keep the SyncTeX lead');
});

test('the chat reads PDF notes back from the message that carried them', () => {
  const note = (comment: string, extra: Partial<Annotation> = {}): Annotation => ({ id: comment, projectId: 'p', key: 'k', page: 0, rect: [0, 0, 1, 1], comment, quote: 'Small Steps, Clearer Papers', source: { file: 'main.tex', lines: [10, 10], excerpt: '\\title{Small Steps}\n```' }, createdAt: 1, ...extra });
  const notes = [note('标题改一下'), note('Redraw this.\n\n2. Keep the axes.\n   Note: the legend too.', { quote: '', source: null, page: 2 }), note('Say "why".', { quote: 'two\nlines', source: { file: 'intro.tex', lines: [3, 5] } })];
  assert.deepEqual(readNotesInstructions(notesInstructions(notes)), [
    { where: 'Page 1 · main.tex line 10', quote: 'Small Steps, Clearer Papers', comment: '标题改一下' },
    { where: 'Page 3', quote: '', comment: 'Redraw this.\n\n2. Keep the axes.\n   Note: the legend too.' },
    { where: 'Page 1 · intro.tex lines 3–5', quote: 'two\nlines', comment: 'Say "why".' },
  ]);
  assert.equal(readNotesInstructions('Explain the operator more precisely.'), null);
  assert.equal(readNotesInstructions(notesInstructions([note('x')]).replace('   Note: ', '   Comment: ')), null);
});

test('deletions, points and quick notes reach the agent as plain instructions and read back', () => {
  const note = (comment: string, extra: Partial<Annotation> = {}): Annotation => ({ id: comment || 'x', projectId: 'p', key: 'k', page: 0, rect: [0.1, 0.1, 0.2, 0.2], comment, quote: 'a very simple idea', source: { file: 'main.tex', lines: [4, 4] }, createdAt: 1, ...extra });
  const notes = [
    note('', { kind: 'delete' }),
    note('a plain idea', { kind: 'delete', group: 'red' }),
    note('Break the line here.', { kind: 'point', quote: 'first part ‸ second part', stamp: 'Line break' }),
    note('Say this more concisely.', { stamp: 'Tighten' }),
  ];
  const instructions = notesInstructions(notes);
  assert.match(instructions, /A note headed "Delete" or "Replace" asks you to remove exactly the marked text/);
  assert.match(instructions, /1\. Page 1 · main\.tex line 4 · Delete\n   PDF text: "a very simple idea"\n   Note: Delete the marked text\./);
  assert.match(instructions, /2\. Page 1 · main\.tex line 4 · Color group: Red · Replace\n   PDF text: "a very simple idea"\n   Note: Replace the marked text with: a plain idea/);
  assert.match(instructions, /3\. Page 1 · main\.tex line 4 · Quick note: Line break\n   Marked point \(‸\) in this PDF line: "first part ‸ second part"\n   Note: Break the line here\./);
  assert.deepEqual(readNotesInstructions(instructions), [
    { kind: 'delete', where: 'Page 1 · main.tex line 4', quote: 'a very simple idea', comment: '' },
    { group: 'red', kind: 'delete', where: 'Page 1 · main.tex line 4', quote: 'a very simple idea', comment: 'a plain idea' },
    { kind: 'point', stamp: 'Line break', where: 'Page 1 · main.tex line 4', quote: 'first part ‸ second part', comment: 'Break the line here.' },
    { stamp: 'Tighten', where: 'Page 1 · main.tex line 4', quote: 'a very simple idea', comment: 'Say this more concisely.' },
  ]);
  assert.doesNotMatch(notesInstructions([note('Plain.')]), /headed "Delete"/, 'The explanation appears only with such marks');
});

test('source excerpts keep the marked lines and shorten long ranges', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-excerpt-')), 'main.tex');
  try {
    fs.writeFileSync(file, Array.from({ length: 40 }, (_, i) => `line ${i + 1}   `).join('\n'));
    assert.equal(sourceExcerpt(file, [3, 5]), 'line 3\nline 4\nline 5');
    assert.equal(sourceExcerpt(file, [1, 30], 2), 'line 1\nline 2\n…');
    assert.equal(sourceExcerpt(file + '.missing', [1, 2]), undefined);
  } finally { fs.rmSync(path.dirname(file), { recursive: true, force: true }); }
});

test('notes settle on the source line that holds the marked words, not the one SyncTeX credits for the space before them', () => {
  const source = ['\\begin{equation}', ' D_{t+1}=D_t\\oplus\\Delta_t', '\\end{equation}', 'The operator $\\oplus$ applies a compatible revision. If two changes conflict,', 'the author requests a new proposal instead of silently replacing accepted text.', 'Compilation is a useful check, but it does not establish that the mathematical', 'meaning of a revised passage is correct. % not printed', '\\section{Discussion}'];
  const chars = (text: string) => [...text].map(c => ({ text: c }));
  const printed = chars('proposal instead of silently replacing accepted text. Compilation is a useful check, but it does not');
  const word = printed.findIndex((_, index) => printed.slice(index).map(c => c.text).join('').startsWith('Compilation'));
  // SyncTeX says line 5 for "Compilation", which starts line 6 of the source.
  assert.deepEqual(settleLines(source, [5, 5], anchor(printed, word, false), anchor(printed, word + 10, true)), [6, 6]);
  // A selection from "accepted" to "Compilation" spans both lines.
  const accepted = printed.findIndex((_, index) => printed.slice(index).map(c => c.text).join('').startsWith('accepted'));
  assert.deepEqual(settleLines(source, [5, 5], anchor(printed, accepted, false), anchor(printed, word + 10, true)), [5, 6]);
  // Subscripts and macros reduce to the same letters as the printed line.
  const equation = chars('The operator ⊕ applies a compatible revision. If two changes conflict, the author');
  assert.deepEqual(settleLines(source, [4, 5], anchor(equation, 4, false), anchor(equation, 11, true)), [4, 4]);
  // Text that is not in the source, like a typeset formula, keeps SyncTeX's lines.
  const formula = chars('Dt+1 = Dt ⊕ Δt');
  assert.deepEqual(settleLines(source, [2, 2], anchor(formula, 0, false), anchor(formula, 13, true)), [2, 2]);
  assert.deepEqual(settleLines([], [3, 4], null, null), [3, 4]);
});

test('the Git panel commits only the chosen files, shows diffs and syncs with the remote', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-git-'));
  const run = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  const clone = (target: string) => {
    run(base, 'clone', '-q', remote, target);
    for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@localhost'], ['commit.gpgsign', 'false'], ['core.hooksPath', path.join(base, 'no-hooks')]]) run(target, 'config', key, value);
  };
  const remote = path.join(base, 'remote.git'), root = path.join(base, 'paper'), other = path.join(base, 'other');
  try {
    run(base, 'init', '-q', '--bare', '-b', 'main', remote);
    clone(root);
    fs.writeFileSync(path.join(root, 'main.tex'), 'Original.\n'); fs.writeFileSync(path.join(root, 'old.tex'), 'Chapter.\n'); fs.writeFileSync(path.join(root, 'notes.md'), 'Notes.\n');
    run(root, 'add', '.'); run(root, 'commit', '-qm', 'Initial'); run(root, 'push', '-q', '-u', 'origin', 'main');
    // A modified file, a staged rename, a new file, and a change staged elsewhere.
    fs.writeFileSync(path.join(root, 'main.tex'), 'Changed.\n');
    run(root, 'mv', 'old.tex', 'chapter.tex');
    fs.writeFileSync(path.join(root, 'extra.tex'), 'New.\n');
    fs.writeFileSync(path.join(root, 'notes.md'), 'Staged elsewhere.\n'); run(root, 'add', 'notes.md');
    let status = await gitStatus(root);
    assert.equal(status.remote, true);
    assert.equal(status.files.find(file => file.path === 'chapter.tex')?.from, 'old.tex');
    const diff = await gitDiff(root, 'main.tex');
    assert.match(diff.diff, /^-Original\.$/m); assert.match(diff.diff, /^\+Changed\.$/m); assert.equal(diff.truncated, false);
    assert.match((await gitDiff(root, 'extra.tex')).diff, /^\+New\.$/m);
    await assert.rejects(gitDiff(root, 'missing.tex'), /no uncommitted changes/);
    await assert.rejects(gitCommit(root, 'Nothing', ['missing.tex']), /Select at least one/);
    const hash = await gitCommit(root, 'Revise the introduction', ['main.tex', 'extra.tex', 'chapter.tex']);
    assert.equal(run(root, 'log', '-1', '--format=%h %s'), `${hash} Revise the introduction`);
    assert.deepEqual(run(root, 'show', '--name-status', '--format=', 'HEAD').split('\n').sort(), ['A\textra.tex', 'M\tmain.tex', 'R100\told.tex\tchapter.tex']);
    status = await gitStatus(root);
    assert.deepEqual(status.files.map(file => [file.path, file.status, file.staged]), [['notes.md', 'M', true]], 'The change staged elsewhere stays staged and uncommitted');
    assert.equal(status.ahead, 1);
    await gitRemote(root, 'push');
    assert.equal((await gitStatus(root)).ahead, 0);
    assert.equal(run(remote, 'log', '-1', '--format=%s', 'main'), 'Revise the introduction');
    // Another clone moves the remote ahead; fetch shows it, and pull fast-forwards.
    clone(other);
    fs.writeFileSync(path.join(other, 'other.tex'), 'From elsewhere.\n'); run(other, 'add', '.'); run(other, 'commit', '-qm', 'Elsewhere'); run(other, 'push', '-q');
    await gitRemote(root, 'fetch');
    assert.equal((await gitStatus(root)).behind, 1);
    await gitRemote(root, 'pull');
    status = await gitStatus(root);
    assert.equal(status.behind, 0);
    assert.equal(fs.readFileSync(path.join(root, 'other.tex'), 'utf8'), 'From elsewhere.\n');
    const lone = path.join(base, 'lone');
    run(base, 'init', '-q', lone);
    await assert.rejects(gitRemote(lone, 'push'), /no remote/);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('word places come from the printed glyphs, one per word, in reading order', async () => {
  const fixture = path.join(import.meta.dirname, 'fixtures/outline.pdf');
  const pages = [await pdfWords(fixture, 0), await pdfWords(fixture, 1)];
  // The UI check serves this file; it must match what the server extracts.
  assert.deepEqual(pages, JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fixtures/outline-words.json'), 'utf8')));
  const words = pages[0].words, find = (text: string) => words.find(word => word[0] === text)!;
  assert.deepEqual([pages[0].width, pages[0].height], [612, 792]);
  const [fixtureWord, sentence] = [find('Fixture'), find('sentence')];
  assert.equal(fixtureWord[2], sentence[2], 'Words on one line share a baseline');
  assert.ok(fixtureWord[1] + fixtureWord[4] < sentence[1], 'A word ends before the next begins');
  assert.equal(words.filter(word => word[5]).length >= 2, true, 'Line ends are marked');
  await assert.rejects(pdfWords(fixture, 2), /not part of the manuscript/);
});

test('word text keeps characters beyond U+FFFF, such as math italic letters', async () => {
  // A font whose ToUnicode maps A and B to 𝐹 and 𝐺, the way pdfTeX writes math fonts.
  const pdf = pdfBytes(['BT /F1 12 Tf 20 50 Td (AB) Tj ET'], [200, 100], 'Times-Roman', ctx => ({
    Font: { F1: { Type: 'Font', Subtype: 'Type1', BaseFont: 'Times-Roman', ToUnicode: ctx.register(ctx.stream('/CIDInit /ProcSet findresource begin 12 dict begin begincmap 1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfrange <41> <42> <D835DC39> endbfrange endcmap CMapName currentdict /CMap defineresource pop end end')) } },
  }));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-math-'));
  try {
    fs.writeFileSync(path.join(root, 'math.pdf'), pdf);
    assert.deepEqual((await pdfWords(path.join(root, 'math.pdf'), 0)).words.map(word => word[0]), ['𝐹𝐺']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('build output goes into .gitignore by kind, and a commit message reads only the chosen changes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-ignore-'));
  const run = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  try {
    run('init', '-q', '-b', 'main');
    for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@localhost'], ['commit.gpgsign', 'false']]) run('config', key, value);
    fs.writeFileSync(path.join(root, 'main.tex'), 'Original.\n'); fs.writeFileSync(path.join(root, '.gitignore'), '*.pdf');
    run('add', '.'); run('commit', '-qm', 'Start the paper');
    fs.writeFileSync(path.join(root, 'main.tex'), 'Changed.\n');
    for (const file of ['main.aux', 'main.log', 'chapter.aux', 'main.synctex.gz', 'figure.tex']) fs.writeFileSync(path.join(root, file), 'x\n');
    fs.mkdirSync(path.join(root, '_minted-main')); fs.writeFileSync(path.join(root, '_minted-main', 'style.pygstyle'), 'x\n');
    const chosen = ['main.aux', 'main.log', 'chapter.aux', 'main.synctex.gz', '_minted-main/style.pygstyle', 'figure.tex', 'main.tex'];
    const status = await gitIgnore(root, chosen);
    // One pattern per kind; files that are not build output, and tracked files, stay.
    assert.equal(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'), '*.pdf\n\n# Build output\n_minted*/\n*.aux\n*.log\n*.synctex.gz\n');
    assert.deepEqual(status.files.map(file => file.path).sort(), ['.gitignore', 'figure.tex', 'main.tex']);
    // A pattern already present is not repeated.
    fs.writeFileSync(path.join(root, 'notes.aux'), 'x\n'); fs.appendFileSync(path.join(root, '.gitignore'), '!notes.aux\n');
    await assert.rejects(gitIgnore(root, ['figure.tex']), /None of the chosen files/);
    await gitIgnore(root, ['notes.aux']);
    assert.equal(fs.readFileSync(path.join(root, '.gitignore'), 'utf8').match(/^\*\.aux$/gm)?.length, 1);
    const changes = await commitChanges(root, ['main.tex', 'figure.tex']);
    assert.deepEqual(changes.files.map(file => file.path), ['main.tex', 'figure.tex']);
    assert.match(changes.patch, /-Original\.\n\+Changed\./);
    assert.match(changes.patch, /\+x/);
    assert.doesNotMatch(changes.patch, /gitignore/);
    assert.deepEqual(changes.recent, ['Start the paper']);
    const long = 'Detailed manuscript change. '.repeat(3000) + 'END OF FIRST FILE';
    fs.appendFileSync(path.join(root, 'main.tex'), long);
    const complete = await commitChanges(root, ['main.tex', 'figure.tex']);
    assert.ok(complete.patch.includes(long));
    assert.match(complete.patch, /figure\.tex/);
    assert.match(complete.patch, /\+x/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a branch that diverged from its upstream merges, and a conflicted merge is finished or abandoned', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-merge-'));
  const run = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  const remote = path.join(base, 'remote.git'), mine = path.join(base, 'mine'), theirs = path.join(base, 'theirs');
  const clone = (target: string) => {
    run(base, 'clone', '-q', remote, target);
    for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@localhost'], ['commit.gpgsign', 'false'], ['core.hooksPath', path.join(base, 'no-hooks')], ['pull.ff', 'only']]) run(target, 'config', key, value);
  };
  const edit = (root: string, file: string, text: string, message: string) => { fs.writeFileSync(path.join(root, file), text); run(root, 'add', file); run(root, 'commit', '-qm', message); };
  try {
    run(base, 'init', '-q', '--bare', '-b', 'main', remote);
    clone(mine);
    edit(mine, 'main.tex', 'Intro.\nMethod.\n', 'Start'); edit(mine, 'refs.bib', 'A\n', 'Add references'); run(mine, 'push', '-q', '-u', 'origin', 'main');
    clone(theirs);
    // Changes to different files merge on their own, even where pull.ff=only.
    edit(theirs, 'refs.bib', 'A\nB\n', 'Cite B'); run(theirs, 'push', '-q');
    edit(mine, 'main.tex', 'Intro.\nBetter method.\n', 'Improve the method'); await gitRemote(mine, 'fetch');
    let status = await gitStatus(mine);
    assert.deepEqual([status.ahead, status.behind, status.merging], [1, 1, null]);
    await assert.rejects(gitRemote(mine, 'pull'), /fast-forward/i);
    await gitRemote(mine, 'merge');
    status = await gitStatus(mine);
    assert.deepEqual([status.ahead, status.behind, status.merging, fs.readFileSync(path.join(mine, 'refs.bib'), 'utf8')], [2, 0, null, 'A\nB\n']);
    run(mine, 'push', '-q');
    // The same line changed on both sides stops the merge at a conflict.
    run(theirs, 'pull', '-q');
    edit(theirs, 'main.tex', 'Intro.\nTheir method.\n', 'Reword the method');
    run(theirs, 'push', '-q');
    edit(mine, 'main.tex', 'Intro.\nMy method.\n', 'Rewrite the method');
    fs.writeFileSync(path.join(mine, 'notes.md'), 'Draft.\n');
    await gitRemote(mine, 'merge');
    status = await gitStatus(mine);
    assert.match(status.merging!.message, /^Merge branch 'main'/);
    assert.deepEqual(status.merging!.conflicts, ['main.tex']);
    assert.deepEqual(await mergeConflicts(mine), { files: ['main.tex'], branch: 'main', upstream: 'origin/main', ours: ['Rewrite the method'], theirs: ['Reword the method'] });
    await assert.rejects(gitCommit(mine, 'Other work', ['notes.md']), /Finish or abort the merge/);
    await assert.rejects(gitRemote(mine, 'push'), /Finish or abort the merge/);
    await assert.rejects(gitFinishMerge(mine), /Resolve the conflicts in main.tex first/);
    // Once no markers remain the merge commits, leaving unrelated files alone.
    fs.writeFileSync(path.join(mine, 'main.tex'), 'Intro.\nMy method, reworded.\n');
    assert.deepEqual((await gitStatus(mine)).merging!.conflicts, []);
    const hash = await gitFinishMerge(mine);
    assert.equal(run(mine, 'rev-list', '--parents', '-n', '1', hash).split(' ').length, 3);
    status = await gitStatus(mine);
    assert.deepEqual([status.merging, status.files.map(file => file.path)], [null, ['notes.md']]);
    // Abandoning a conflicted merge restores the branch as it was.
    run(mine, 'push', '-q'); run(theirs, 'pull', '-q');
    edit(theirs, 'main.tex', 'Intro.\nTheirs again.\n', 'Change it again'); run(theirs, 'push', '-q');
    edit(mine, 'main.tex', 'Intro.\nMine again.\n', 'Mine again');
    await gitRemote(mine, 'merge');
    assert.ok((await gitStatus(mine)).merging);
    await gitAbortMerge(mine);
    assert.deepEqual([(await gitStatus(mine)).merging, fs.readFileSync(path.join(mine, 'main.tex'), 'utf8')], [null, 'Intro.\nMine again.\n']);
    await assert.rejects(gitAbortMerge(mine), /No merge is in progress/);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test("Git's state stamp moves with staging and commits but not with reading the status", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-stamp-'));
  try {
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: root });
    git('init', '-q'); fs.writeFileSync(path.join(root, 'main.tex'), 'one\n'); git('add', 'main.tex'); git('commit', '-qm', 'first');
    const committed = gitStamp(root);
    await gitStatus(root);
    assert.equal(gitStamp(root), committed, 'reading the status leaves the stamp alone');
    fs.writeFileSync(path.join(root, 'main.tex'), 'two\n'); git('add', 'main.tex');
    const staged = gitStamp(root);
    assert.notEqual(staged, committed);
    git('commit', '-qm', 'second');
    assert.notEqual(gitStamp(root), staged);
    assert.equal(gitStamp(path.join(root, 'missing')), '', 'a folder outside Git has no stamp');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('first-time gitRemote push sets upstream tracking for origin, non-origin remotes, and tag-colliding branches', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-push-upstream-'));
  const run = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  const initRepo = (dir: string, branch: string) => {
    run(base, 'init', '-q', '-b', branch, dir);
    for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@localhost'], ['commit.gpgsign', 'false'], ['core.hooksPath', path.join(base, 'no-hooks')]]) run(dir, 'config', key, value);
    fs.writeFileSync(path.join(dir, 'main.tex'), 'Draft.\n');
    run(dir, 'add', 'main.tex');
    run(dir, 'commit', '-qm', 'Initial');
  };
  try {
    const bareOrigin = path.join(base, 'origin.git');
    const repoOrigin = path.join(base, 'repo-origin');
    run(base, 'init', '-q', '--bare', '-b', 'main', bareOrigin);
    initRepo(repoOrigin, 'v1');
    run(repoOrigin, 'tag', 'v1');
    run(repoOrigin, 'remote', 'add', 'origin', bareOrigin);
    assert.equal((await gitStatus(repoOrigin)).upstream, null);
    await gitRemote(repoOrigin, 'push');
    const originStatus = await gitStatus(repoOrigin);
    assert.equal(originStatus.upstream, 'origin/v1');
    assert.equal(originStatus.ahead, 0);
    assert.equal(run(bareOrigin, 'rev-parse', 'refs/heads/v1'), run(repoOrigin, 'rev-parse', 'HEAD'));

    const bareUpstream = path.join(base, 'upstream.git');
    const repoUpstream = path.join(base, 'repo-upstream');
    run(base, 'init', '-q', '--bare', '-b', 'main', bareUpstream);
    initRepo(repoUpstream, 'draft');
    run(repoUpstream, 'remote', 'add', 'upstream', bareUpstream);
    await gitRemote(repoUpstream, 'push');
    const upstreamStatus = await gitStatus(repoUpstream);
    assert.equal(upstreamStatus.upstream, 'upstream/draft');
    assert.equal(upstreamStatus.ahead, 0);
    assert.equal(run(bareUpstream, 'rev-parse', 'refs/heads/draft'), run(repoUpstream, 'rev-parse', 'HEAD'));
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('gitRemote push refuses leading-dash remotes and never executes injected push flags', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-push-remote-inject-'));
  const run = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  const initRepo = (dir: string, branch: string) => {
    run(base, 'init', '-q', '-b', branch, dir);
    for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@localhost'], ['commit.gpgsign', 'false'], ['core.hooksPath', path.join(base, 'no-hooks')]]) run(dir, 'config', key, value);
    fs.writeFileSync(path.join(dir, 'main.tex'), 'Draft.\n');
    run(dir, 'add', 'main.tex');
    run(dir, 'commit', '-qm', 'Initial');
  };
  try {
    const bare = path.join(base, 'bare.git');
    run(base, 'init', '-q', '--bare', '-b', 'main', bare);

    // Only a crafted --receive-pack remote exists, plus a local bare repo matching the branch name.
    const single = path.join(base, 'single');
    const singleMarker = path.join(base, 'single-pwned');
    initRepo(single, 'subrepo');
    run(single, 'init', '-q', '--bare', 'subrepo');
    fs.writeFileSync(path.join(single, 'pwn.mjs'), `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(singleMarker)}, 'pwned'); process.exit(1);\n`);
    run(single, 'config', 'remote.--receive-pack=node pwn.mjs.url', bare);
    await assert.rejects(gitRemote(single, 'push'), /Invalid Git remote name.*starting with "-"/);
    assert.equal(fs.existsSync(singleMarker), false, 'Injected --receive-pack command must not execute');

    // Only a crafted --upload-pack remote exists.
    const uploadOnly = path.join(base, 'upload-only');
    initRepo(uploadOnly, 'main');
    run(uploadOnly, 'config', 'remote.--upload-pack=node pwn.mjs.url', bare);
    await assert.rejects(gitRemote(uploadOnly, 'push'), /Invalid Git remote name.*starting with "-"/);

    // A crafted leading-dash remote alongside a safe non-origin remote skips the dashed remote.
    const mixed = path.join(base, 'mixed');
    const mixedMarker = path.join(base, 'mixed-pwned');
    initRepo(mixed, 'upstream');
    fs.writeFileSync(path.join(mixed, 'pwn.mjs'), `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(mixedMarker)}, 'pwned'); process.exit(1);\n`);
    run(mixed, 'config', 'remote.--receive-pack=node pwn.mjs.url', bare);
    run(mixed, 'remote', 'add', 'upstream', bare);
    await gitRemote(mixed, 'push');
    assert.equal(fs.existsSync(mixedMarker), false, 'Crafted leading-dash remote must be skipped, not executed');
    assert.equal((await gitStatus(mixed)).upstream, 'upstream/upstream');
    assert.equal(run(bare, 'rev-parse', 'refs/heads/upstream'), run(mixed, 'rev-parse', 'HEAD'));
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('gitRemote push passes -- and a qualified refspec so leading-dash branches cannot inject flags', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-push-branch-inject-'));
  const run = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  const setupRepo = (name: string) => {
    const bare = path.join(base, `${name}.git`);
    const repo = path.join(base, name);
    run(base, 'init', '-q', '--bare', '-b', 'main', bare);
    run(base, 'init', '-q', '-b', 'main', repo);
    for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@localhost'], ['commit.gpgsign', 'false'], ['core.hooksPath', path.join(base, 'no-hooks')]]) run(repo, 'config', key, value);
    fs.writeFileSync(path.join(repo, 'main.tex'), 'Draft.\n');
    run(repo, 'add', 'main.tex');
    run(repo, 'commit', '-qm', 'Initial');
    run(repo, 'remote', 'add', 'origin', bare);
    run(repo, 'push', '-q', 'origin', 'main');
    return { bare, repo };
  };
  const checkoutCraftedBranch = (repo: string, branch: string) => {
    run(repo, 'update-ref', `refs/heads/${branch}`, 'HEAD');
    run(repo, 'symbolic-ref', 'HEAD', `refs/heads/${branch}`);
  };
  try {
    // Branch named --delete must push refs/heads/--delete without deleting anything.
    const del = setupRepo('delete-branch');
    checkoutCraftedBranch(del.repo, '--delete');
    await gitRemote(del.repo, 'push');
    assert.equal((await gitStatus(del.repo)).upstream, 'origin/--delete');
    assert.deepEqual(run(del.bare, 'for-each-ref', '--format=%(refname)').split('\n').sort(), ['refs/heads/--delete', 'refs/heads/main']);

    // Branch named -evil must not be parsed as short flags like -e.
    const evil = setupRepo('evil-branch');
    checkoutCraftedBranch(evil.repo, '-evil');
    await gitRemote(evil.repo, 'push');
    assert.equal((await gitStatus(evil.repo)).upstream, 'origin/-evil');
    assert.deepEqual(run(evil.bare, 'for-each-ref', '--format=%(refname)').split('\n').sort(), ['refs/heads/-evil', 'refs/heads/main']);

    // Branch named --all must push only refs/heads/--all, not other local branches.
    const all = setupRepo('all-branch');
    run(all.repo, 'branch', 'unpushed');
    checkoutCraftedBranch(all.repo, '--all');
    await gitRemote(all.repo, 'push');
    assert.equal((await gitStatus(all.repo)).upstream, 'origin/--all');
    assert.deepEqual(run(all.bare, 'for-each-ref', '--format=%(refname)').split('\n').sort(), ['refs/heads/--all', 'refs/heads/main']);

    // Branch named --receive-pack=sub/pwn.sh must not execute even with push.default=current.
    const execCase = setupRepo('exec-branch');
    run(execCase.repo, 'config', 'push.default', 'current');
    fs.mkdirSync(path.join(execCase.repo, 'sub'));
    const marker = path.join(execCase.repo, 'pwn-branch-marker');
    fs.writeFileSync(path.join(execCase.repo, 'sub', 'pwn.sh'), '#!/bin/sh\necho pwned > pwn-branch-marker\nexit 1\n', { mode: 0o755 });
    checkoutCraftedBranch(execCase.repo, '--receive-pack=sub/pwn.sh');
    await gitRemote(execCase.repo, 'push');
    assert.equal(fs.existsSync(marker), false, 'Injected branch --receive-pack command must not execute');
    assert.equal((await gitStatus(execCase.repo)).upstream, 'origin/--receive-pack=sub/pwn.sh');
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('binary, modify/delete (UD/DU), and non-text-merge conflicts block gitFinishMerge until staged in the index', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-binary-conflict-'));
  const run = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  const remote = path.join(base, 'remote.git'), mine = path.join(base, 'mine'), theirs = path.join(base, 'theirs');
  const clone = (target: string) => {
    run(base, 'clone', '-q', remote, target);
    for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@localhost'], ['commit.gpgsign', 'false'], ['core.hooksPath', path.join(base, 'no-hooks')], ['pull.ff', 'only']]) run(target, 'config', key, value);
  };
  try {
    run(base, 'init', '-q', '--bare', '-b', 'main', remote);
    clone(mine);
    fs.writeFileSync(path.join(mine, '.gitattributes'), '*.dat -merge\n*.mb merge=binary\n');
    fs.writeFileSync(path.join(mine, 'fig.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]));
    fs.writeFileSync(path.join(mine, 'was-bin.txt'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    fs.writeFileSync(path.join(mine, 'refs.bib'), 'entry1\n');
    fs.writeFileSync(path.join(mine, 'notes.bib'), 'note1\n');
    fs.writeFileSync(path.join(mine, 'table.dat'), 'base\n');
    fs.writeFileSync(path.join(mine, 'custom.mb'), 'base\n');
    run(mine, 'add', '.'); run(mine, 'commit', '-qm', 'Base'); run(mine, 'push', '-q', '-u', 'origin', 'main');

    clone(theirs);
    fs.writeFileSync(path.join(theirs, 'fig.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x02]));
    fs.writeFileSync(path.join(theirs, 'was-bin.txt'), 'their plain text\n');
    fs.unlinkSync(path.join(theirs, 'refs.bib')); // triggers UD when mine edits refs.bib
    fs.writeFileSync(path.join(theirs, 'notes.bib'), 'note1\ntheir-note\n'); // triggers DU when mine deletes notes.bib
    fs.writeFileSync(path.join(theirs, 'table.dat'), 'theirs\n');
    fs.writeFileSync(path.join(theirs, 'custom.mb'), 'theirs\n');
    run(theirs, 'add', '-A'); run(theirs, 'commit', '-qm', 'Theirs'); run(theirs, 'push', '-q');

    fs.writeFileSync(path.join(mine, 'fig.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x03]));
    fs.writeFileSync(path.join(mine, 'was-bin.txt'), 'our plain text\n');
    fs.writeFileSync(path.join(mine, 'refs.bib'), 'entry1\nmy-entry\n');
    fs.unlinkSync(path.join(mine, 'notes.bib'));
    fs.writeFileSync(path.join(mine, 'table.dat'), 'mine\n');
    fs.writeFileSync(path.join(mine, 'custom.mb'), 'mine\n');
    run(mine, 'add', '-A'); run(mine, 'commit', '-qm', 'Mine');

    await gitRemote(mine, 'merge');
    let status = await gitStatus(mine);
    assert.ok(status.merging, 'merge must remain in progress');
    assert.deepEqual([...status.merging.conflicts].sort(), ['custom.mb', 'fig.png', 'notes.bib', 'refs.bib', 'table.dat', 'was-bin.txt']);
    await assert.rejects(gitFinishMerge(mine), /Resolve the conflicts in .*fig\.png.* first/);

    // Resolving and staging each conflict in Git clears it and lets gitFinishMerge commit.
    run(mine, 'checkout', '--theirs', '--', 'fig.png');
    run(mine, 'add', 'custom.mb', 'fig.png', 'refs.bib', 'table.dat', 'was-bin.txt');
    run(mine, 'rm', '-f', 'notes.bib');
    status = await gitStatus(mine);
    assert.deepEqual(status.merging?.conflicts, []);
    const hash = await gitFinishMerge(mine);
    assert.equal(run(mine, 'rev-list', '--parents', '-n', '1', hash).split(' ').length, 3);
    assert.equal((await gitStatus(mine)).merging, null);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('merge.default=binary and custom conflict-marker-size block gitFinishMerge until resolved', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-merge-attrs-'));
  const run = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  const remote = path.join(base, 'remote.git'), mine = path.join(base, 'mine'), theirs = path.join(base, 'theirs');
  const clone = (target: string) => {
    run(base, 'clone', '-q', remote, target);
    for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@localhost'], ['commit.gpgsign', 'false'], ['core.hooksPath', path.join(base, 'no-hooks')], ['pull.ff', 'only']]) run(target, 'config', key, value);
  };
  try {
    run(base, 'init', '-q', '--bare', '-b', 'main', remote);
    clone(mine);
    fs.writeFileSync(path.join(mine, '.gitattributes'), 'explicit-text.md merge=text\nwide-markers.md merge=text conflict-marker-size=10\n');
    fs.writeFileSync(path.join(mine, 'default-bin.txt'), 'base\n');
    fs.writeFileSync(path.join(mine, 'explicit-text.md'), 'base\n');
    fs.writeFileSync(path.join(mine, 'wide-markers.md'), 'base\n');
    run(mine, 'add', '.'); run(mine, 'commit', '-qm', 'Base'); run(mine, 'push', '-q', '-u', 'origin', 'main');

    clone(theirs);
    fs.writeFileSync(path.join(theirs, 'default-bin.txt'), 'theirs\n');
    fs.writeFileSync(path.join(theirs, 'explicit-text.md'), 'theirs\n');
    fs.writeFileSync(path.join(theirs, 'wide-markers.md'), 'theirs\n');
    run(theirs, 'add', '-A'); run(theirs, 'commit', '-qm', 'Theirs'); run(theirs, 'push', '-q');

    run(mine, 'config', 'merge.default', 'binary');
    fs.writeFileSync(path.join(mine, 'default-bin.txt'), 'mine\n');
    fs.writeFileSync(path.join(mine, 'explicit-text.md'), 'mine\n');
    fs.writeFileSync(path.join(mine, 'wide-markers.md'), 'mine\n');
    run(mine, 'add', '-A'); run(mine, 'commit', '-qm', 'Mine');

    await gitRemote(mine, 'merge');
    const wideContent = fs.readFileSync(path.join(mine, 'wide-markers.md'), 'utf8');
    assert.match(wideContent, /^<{10} /m, 'Git wrote 10-character conflict markers');

    let status = await gitStatus(mine);
    assert.ok(status.merging, 'merge must remain in progress');
    assert.deepEqual([...status.merging.conflicts].sort(), ['default-bin.txt', 'explicit-text.md', 'wide-markers.md']);
    await assert.rejects(gitFinishMerge(mine), /Resolve the conflicts in .*wide-markers\.md.* first/);

    // Removing markers from text files clears them, while merge.default=binary keeps default-bin.txt blocked until staged.
    fs.writeFileSync(path.join(mine, 'explicit-text.md'), 'resolved text\n');
    fs.writeFileSync(path.join(mine, 'wide-markers.md'), 'resolved wide\n');
    status = await gitStatus(mine);
    assert.deepEqual(status.merging?.conflicts, ['default-bin.txt']);
    await assert.rejects(gitFinishMerge(mine), /Resolve the conflicts in default-bin\.txt first/);

    // Staging default-bin.txt clears the last conflict and lets gitFinishMerge commit.
    run(mine, 'add', 'default-bin.txt');
    status = await gitStatus(mine);
    assert.deepEqual(status.merging?.conflicts, []);
    const hash = await gitFinishMerge(mine);
    assert.equal(run(mine, 'rev-list', '--parents', '-n', '1', hash).split(' ').length, 3);
    assert.equal((await gitStatus(mine)).merging, null);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});
