import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { Changes, stageLines, stagedLines, unstageLines } from '../src/server/changes.ts';
import { gitCommit, gitDiscard, gitStage, gitStatus } from '../src/server/manuscript.ts';
import { opcodes } from '../engine/src/core/diff.ts';
import { PdfDocument } from '../engine/src/render/pdf.ts';

const lines = (...items: string[]) => items.map(item => item + '\n');
const hasTeX = (() => { try { execFileSync('latexmk', ['-v'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const hasPhitex = (() => { try { execFileSync('phitex', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

test('uncommitted comparisons retain both compiler diagnostics and clear repaired or empty rounds', { skip: !hasTeX && 'needs latexmk' }, async () => {
  const { root, git, commit } = repository();
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-changes-state-')), changes = new Changes(state);
  const main = path.join(root, 'main.tex');
  const paper = (body: string) => `\\documentclass{article}\n\\begin{document}\n${body}\n\\end{document}\n`;
  const baseline = paper('Original text. \\PackageError{fixture}{Baseline diagnostic}{}');
  const nextRound = async (after: number) => {
    for (let tries = 0; tries < 240; tries++) {
      const page = await changes.state('p', root, 'token');
      assert.notEqual(page.state, 'build_failed', JSON.stringify(page.job));
      if (page.latest! > after && page.state !== 'building') return changes.detail('p', page.latest!);
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    throw new Error('Comparison did not finish');
  };
  try {
    fs.writeFileSync(main, baseline); git('add', '.'); commit('Baseline');
    fs.writeFileSync(main, baseline.replace('Original', 'Revised \\undefinedcommand'));
    const first = await nextRound(0);
    assert.match(first.baselineErrors!.join('\n'), /Baseline diagnostic/);
    assert.match(first.revisedErrors!.join('\n'), /Undefined control sequence/);
    assert.match(first.revisedErrors!.join('\n'), /Baseline diagnostic/, 'Shared errors remain on both sides');
    const pdf = new PdfDocument(changes.pdf('p', first.round)!);
    try { assert.match(pdf.page(0).text(), /Revised\s+text/); } finally { pdf.close(); }

    fs.writeFileSync(main, paper('Repaired text.'));
    const repaired = await nextRound(first.round);
    assert.equal(repaired.revisedErrors, undefined);
    assert.deepEqual(repaired.baselineErrors, first.baselineErrors);
    assert.deepEqual(changes.detail('p', first.round).revisedErrors, first.revisedErrors);
    fs.writeFileSync(main, baseline);
    const empty = await nextRound(repaired.round);
    assert.equal(empty.units.length, 0);
    assert.equal(empty.baselineErrors, undefined);
    assert.equal(empty.revisedErrors, undefined);
  } finally {
    for (let tries = 0; changes.busyForUpdate && tries < 240; tries++) await new Promise(resolve => setTimeout(resolve, 500));
    fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(state, { recursive: true, force: true });
  }
});

test('uncommitted comparison compiles when manuscript sources and bibliography are untracked', { skip: !hasTeX && 'needs latexmk', timeout: 120000 }, async () => {
  const { root, git, commit } = repository();
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-changes-state-')), changes = new Changes(state);
  const main = 'src/manuscript/zh/Manuscript_ZH.tex';
  const write = (file: string, text: string) => {
    const full = path.join(root, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  };
  try {
    write('.gitignore', 'src/manuscript/zh/build/\nsrc/manuscript/zh/ignored-artifact.tex\n*.aux\n');
    write('README.md', '# Paper\n');
    write('src/figures/fig.png', 'tracked figure placeholder\n');
    git('add', '.gitignore', 'README.md', 'src/figures/fig.png');
    commit('Tracked figures only');
    write('.git/papilot/settings.json', JSON.stringify({ main, source_dir: 'src' }));
    write(main, '\\documentclass{article}\n\\begin{document}\n\\input{sections/intro}\nSee \\cite{one}.\n\\bibliographystyle{plain}\n\\bibliography{refs}\n\\end{document}\n');
    write('src/manuscript/zh/sections/intro.tex', 'Intro paragraph.\n');
    write('src/manuscript/zh/refs.bib', '@article{one, title={First reference}, author={A}, year={2024}}\n');
    write('src/manuscript/zh/ignored-artifact.tex', 'ignored\n');
    write('src/manuscript/zh/build/aux.tex', 'ignored artifact\n');
    let page: any;
    for (let tries = 0; tries < 240; tries++) {
      page = await changes.state('p', root, 'token');
      if (page.state !== 'building') break;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    assert.equal(page.state, 'reviewing', JSON.stringify(page.job));
    const detail = changes.detail('p', page.latest);
    assert.deepEqual(
      [...new Set(detail.units.map((unit: any) => unit.file))].sort(),
      [main, 'src/manuscript/zh/refs.bib', 'src/manuscript/zh/sections/intro.tex'],
    );
    assert.ok(fs.existsSync(changes.pdf('p', page.latest)));
    const cache = path.join(root, '.git/papilot/cache/builds');
    const snapshots = fs.readdirSync(cache, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => path.join(cache, entry.name, 'src'));
    assert.ok(snapshots.length, 'the comparison compiled a snapshot');
    for (const source of snapshots) {
      assert.ok(fs.existsSync(path.join(source, 'manuscript/zh/Manuscript_ZH.tex')), 'untracked sources are in the snapshot');
      assert.ok(fs.existsSync(path.join(source, 'figures/fig.png')), 'tracked figures stay in the snapshot');
      assert.equal(fs.existsSync(path.join(source, 'manuscript/zh/ignored-artifact.tex')), false, 'ignored files are not copied');
      assert.equal(fs.existsSync(path.join(source, 'manuscript/zh/build/aux.tex')), false, 'ignored build artifacts are not copied');
    }
  } finally {
    for (let tries = 0; changes.busyForUpdate && tries < 240; tries++) await new Promise(resolve => setTimeout(resolve, 500));
    fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(state, { recursive: true, force: true });
  }
});

function cachedPdfRecoveryTest(name: string, compiler: 'latexmk' | 'phitex', available: boolean) {
  test(name, { skip: !available && `needs ${compiler}` }, async () => {
    const previousData = process.env.PAPILOT_DATA, data = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-changes-data-'));
    if (compiler === 'phitex') {
      fs.writeFileSync(path.join(data, 'compiler.json'), JSON.stringify({ compiler }));
      process.env.PAPILOT_DATA = data;
    }
    const { root, git, commit } = repository();
    const state = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-changes-state-')), changes = new Changes(state);
    const paper = (word: string) => `\\documentclass{article}\n\\begin{document}\n${word} text.\n\\end{document}\n`;
    try {
      fs.writeFileSync(path.join(root, 'main.tex'), paper('Original')); git('add', '.'); commit('Baseline');
      fs.writeFileSync(path.join(root, 'main.tex'), paper('Revised'));
      let page: any;
      for (let tries = 0; tries < 240; tries++) {
        page = await changes.state('p', root, 'token');
        if (page.state === 'reviewing' && page.latest) break;
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      assert.equal(page.state, 'reviewing', JSON.stringify(page.job));
      const first = page.latest, pdf = changes.pdf('p', first);
      assert.ok(fs.existsSync(pdf));
      fs.rmSync(pdf);
      let recovered: any;
      for (let tries = 0; tries < 240; tries++) {
        page = await changes.state('p', root, 'token');
        if (page.latest > first && page.state === 'reviewing') { recovered = changes.detail('p', page.latest); break; }
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      assert.ok(recovered, 'The comparison rebuilt after its PDF disappeared');
      assert.ok(fs.existsSync(changes.pdf('p', recovered.round)));
      assert.equal(recovered.units.length, 1);
      assert.equal(recovered.units[0].visual, 'text');
    } finally {
      for (let tries = 0; changes.busyForUpdate && tries < 240; tries++) await new Promise(resolve => setTimeout(resolve, 500));
      fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(state, { recursive: true, force: true }); fs.rmSync(data, { recursive: true, force: true });
      if (compiler === 'phitex') {
        if (previousData === undefined) delete process.env.PAPILOT_DATA; else process.env.PAPILOT_DATA = previousData;
      }
    }
  });
}

cachedPdfRecoveryTest('an uncommitted comparison whose cached PDF disappeared rebuilds on poll', 'latexmk', hasTeX);
cachedPdfRecoveryTest('an uncommitted PhiTeX comparison whose cached PDF disappeared rebuilds on poll', 'phitex', hasPhitex);

function repository() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-changes-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root }).toString().trim();
  git('init', '-q');
  // Papilot's own commits need an identity, which a CI runner lacks.
  for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@localhost'], ['commit.gpgsign', 'false']]) git('config', key, value);
  return { root, git, commit: (message: string) => git('commit', '-qm', message) };
}

test('one change is staged, found staged and unstaged without touching the others', () => {
  const head = lines('a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k');
  const work = lines('a', 'B', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'K', 'l');
  // The working file replaces b and k and adds l; the first change is lines 1–2, the second 10–12.
  const first: [number, number] = [1, 2], second: [number, number] = [10, 12];
  const index = stageLines(head, work, second, opcodes);
  assert.deepEqual(index, lines('a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'K', 'l'));
  assert.equal(stagedLines(index, work, second, opcodes), true);
  assert.equal(stagedLines(index, work, first, opcodes), false);
  assert.deepEqual(unstageLines(head, stageLines(index, work, first, opcodes), [10, 11], opcodes), lines('a', 'B', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k'));
  // A deletion's working range is empty, and still meets its own difference.
  const removed = lines('a', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k');
  assert.equal(stagedLines(head, removed, [1, 1], opcodes), false);
  assert.deepEqual(stageLines(head, removed, [1, 1], opcodes), removed);
});

test('the Git panel stages whole files and commits only what is staged', async () => {
  const { root, git, commit } = repository();
  try {
    fs.writeFileSync(path.join(root, 'main.tex'), 'One.\n'); fs.writeFileSync(path.join(root, 'refs.bib'), '% refs\n');
    git('add', '.'); commit('Initial');
    fs.writeFileSync(path.join(root, 'main.tex'), 'One, revised.\n'); fs.writeFileSync(path.join(root, 'refs.bib'), '% refs, more\n');
    let status = await gitStage(root, ['main.tex'], true);
    assert.deepEqual(status.files.map(file => [file.path, file.staged, file.unstaged]), [['main.tex', true, false], ['refs.bib', false, true]]);
    await gitCommit(root, 'First batch', null);
    assert.equal(git('show', '--name-only', '--format=%s', 'HEAD'), 'First batch\n\nmain.tex');
    status = await gitStatus(root);
    assert.deepEqual(status.files.map(file => file.path), ['refs.bib']);
    await assert.rejects(gitCommit(root, 'Nothing staged', null), /Stage at least one change/);
    status = await gitStage(root, ['refs.bib'], true);
    status = await gitStage(root, ['refs.bib'], false);
    assert.equal(status.files[0].staged, false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('discarding a file keeps its staged part and deletes only untracked files', async () => {
  const { root, git, commit } = repository();
  try {
    fs.writeFileSync(path.join(root, 'main.tex'), 'One.\n'); fs.writeFileSync(path.join(root, 'refs.bib'), '% refs\n');
    git('add', '.'); commit('Initial');
    fs.writeFileSync(path.join(root, 'main.tex'), 'One, staged.\n'); await gitStage(root, ['main.tex'], true);
    fs.writeFileSync(path.join(root, 'main.tex'), 'One, staged, then edited.\n');
    fs.writeFileSync(path.join(root, 'refs.bib'), '% refs, edited\n'); fs.writeFileSync(path.join(root, 'draft.tex'), 'Scratch.\n');
    await assert.rejects(gitDiscard(root, ['missing.tex']), /Select at least one changed file/);
    const status = await gitDiscard(root, ['main.tex', 'refs.bib', 'draft.tex']);
    assert.equal(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), 'One, staged.\n', 'The staged version stays');
    assert.equal(fs.readFileSync(path.join(root, 'refs.bib'), 'utf8'), '% refs\n');
    assert.equal(fs.existsSync(path.join(root, 'draft.tex')), false);
    assert.deepEqual(status.files.map(file => [file.path, file.staged, file.unstaged]), [['main.tex', true, false]]);
    await assert.rejects(gitDiscard(root, ['main.tex']), /Select at least one changed file/, 'Only unstaged changes can be discarded');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the PDF comparison stages, reverts and restores single changes', { skip: !hasTeX && 'needs latexmk' }, async () => {
  const { root, git, commit } = repository();
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-changes-state-'));
  const changes = new Changes(state);
  const paragraphs = (edits: Record<number, string>) => `\\documentclass{article}\n\\begin{document}\n${Array.from({ length: 24 }, (_, i) => `${edits[i] ?? (i === 2 ? 'The method is fast and the result is useful.' : `Paragraph ${i} of the paper.`)}\n\n`).join('')}\\end{document}\n`;
  try {
    fs.writeFileSync(path.join(root, 'main.tex'), paragraphs({}));
    git('add', '.'); commit('Initial');
    fs.writeFileSync(path.join(root, 'main.tex'), paragraphs({ 2: 'The method is efficient and the result is practical.', 20: 'Paragraph 20 of the manuscript.' }));
    fs.writeFileSync(path.join(root, 'main.aux'), 'build output');
    let page: any;
    for (let tries = 0; tries < 240; tries++) {
      page = await changes.state('p', root, 'token');
      if (page.state !== 'building') break;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    assert.equal(page.state, 'reviewing', JSON.stringify(page.job));
    const [early, neighbor, late] = changes.detail('p', page.latest).units;
    assert.deepEqual(changes.detail('p', page.latest).units.map((unit: any) => unit.file), ['main.tex', 'main.tex', 'main.tex'], 'Untracked build output is left out');

    page = await changes.act('p', root, 'token', 'stage', page.latest, [neighbor.id]);
    assert.match(git('show', ':main.tex'), /The method is fast and the result is practical/);
    assert.equal(page.decisions[early.id], 'pending', 'Staging one word leaves its same-line neighbour pending');
    page = await changes.act('p', root, 'token', 'stage', page.latest, [late.id]);
    assert.deepEqual(page.decisions, { [early.id]: 'pending', [neighbor.id]: 'accepted', [late.id]: 'accepted' });
    assert.match(git('diff', '--cached'), /\+Paragraph 20 of the manuscript\./);
    assert.doesNotMatch(git('diff', '--cached'), /efficient/);

    page = await changes.act('p', root, 'token', 'revert', page.latest, [early.id]);
    assert.equal(page.decisions[early.id], 'rejected');
    assert.doesNotMatch(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), /efficient/);
    assert.match(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), /Paragraph 20 of the manuscript\./);

    page = await changes.undo('p', root, 'token', page.undo.id);
    assert.deepEqual(page.restored, [early.id]);
    assert.match(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), /efficient/);
    assert.equal(page.decisions[late.id], 'accepted', 'Undoing a revert keeps what is staged');

    page = await changes.act('p', root, 'token', 'unstage', page.latest, [neighbor.id]);
    assert.doesNotMatch(git('show', ':main.tex'), /practical/);
    assert.equal(page.decisions[late.id], 'accepted');
    page = await changes.act('p', root, 'token', 'unstage', page.latest, [late.id]);
    assert.equal(git('diff', '--cached'), '');

    // Turning on indirect changes compares the same trees again, with them.
    const before = page.latest;
    changes.indirectChanges = () => true;
    for (let tries = 0; tries < 240; tries++) {
      page = await changes.state('p', root, 'token');
      if (page.latest !== before && page.state !== 'building') break;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    assert.notEqual(page.latest, before, 'A new comparison follows the setting');
  } finally {
    // Revert/undo can schedule another comparison. Let its build release the
    // repository lock before deleting the fixture, or it retries a missing path.
    for (let tries = 0; changes.busyForUpdate && tries < 240; tries++) await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(changes.busyForUpdate, false, 'Background comparisons must finish before removing the paper');
    fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(state, { recursive: true, force: true });
  }
});

test('staging, unstaging, reverting and undoing a UTF-8 BOM file preserves the BOM and unshifted text', async () => {
  const { root, git, commit } = repository();
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-changes-bom-state-'));
  const changes = new Changes(state, 'paper.md');
  const file = path.join(root, 'paper.md');
  const head = '\uFEFFHello world is fast and the result is useful.\n';
  const work = '\uFEFFGreetings world is efficient and the result is practical.\n';
  const indexBytes = () => execFileSync('git', ['show', ':paper.md'], { cwd: root });
  try {
    fs.writeFileSync(file, head);
    git('add', '.'); commit('Initial BOM');
    fs.writeFileSync(file, work);

    let page: any;
    for (let tries = 0; tries < 240; tries++) {
      page = await changes.state('p', root, 'token');
      assert.notEqual(page.state, 'build_failed', JSON.stringify(page.job));
      if (page.state !== 'building') break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(page.state, 'reviewing', JSON.stringify(page.job));
    const initialRound = page.latest;
    const units = changes.detail('p', initialRound).units;
    assert.deepEqual(units.map((u: any) => [u.old_text, u.new_text]), [
      ['Hello', 'Greetings'],
      ['fast', 'efficient'],
      ['useful', 'practical'],
    ]);
    const [first, second, third] = units;

    // Stage mid-line edit, then first word right after BOM: Git index keeps BOM and exact text.
    page = await changes.act('p', root, 'token', 'stage', initialRound, [second.id]);
    assert.deepEqual(indexBytes(), Buffer.from('\uFEFFHello world is efficient and the result is useful.\n'));
    assert.deepEqual(page.decisions, { [first.id]: 'pending', [second.id]: 'accepted', [third.id]: 'pending' });

    page = await changes.act('p', root, 'token', 'stage', initialRound, [first.id]);
    assert.deepEqual(indexBytes(), Buffer.from('\uFEFFGreetings world is efficient and the result is useful.\n'));
    assert.deepEqual(page.decisions, { [first.id]: 'accepted', [second.id]: 'accepted', [third.id]: 'pending' });

    // Unstage mid-line edit: BOM stays intact in Git index.
    page = await changes.act('p', root, 'token', 'unstage', initialRound, [second.id]);
    assert.deepEqual(indexBytes(), Buffer.from('\uFEFFGreetings world is fast and the result is useful.\n'));
    assert.deepEqual(page.decisions, { [first.id]: 'accepted', [second.id]: 'pending', [third.id]: 'pending' });

    // Revert unstaged edit on disk: BOM and exact unshifted text survive on disk and in index.
    page = await changes.act('p', root, 'token', 'revert', initialRound, [third.id]);
    assert.deepEqual(fs.readFileSync(file), Buffer.from('\uFEFFGreetings world is efficient and the result is useful.\n'));
    assert.deepEqual(indexBytes(), Buffer.from('\uFEFFGreetings world is fast and the result is useful.\n'));
    assert.equal(page.decisions[third.id], 'rejected');

    // Revert staged first-word edit: both disk and Git index revert cleanly with BOM preserved.
    page = await changes.act('p', root, 'token', 'revert', initialRound, [first.id]);
    assert.deepEqual(fs.readFileSync(file), Buffer.from('\uFEFFHello world is efficient and the result is useful.\n'));
    assert.deepEqual(indexBytes(), Buffer.from(head));

    // Undo restores disk and staged index with BOM intact.
    page = await changes.undo('p', root, 'token', page.undo.id);
    assert.deepEqual(fs.readFileSync(file), Buffer.from('\uFEFFGreetings world is efficient and the result is useful.\n'));
    assert.deepEqual(indexBytes(), Buffer.from('\uFEFFGreetings world is fast and the result is useful.\n'));

    // Unstage remaining staged edit from the updated comparison: index matches HEAD byte-for-byte including BOM.
    for (let tries = 0; tries < 240; tries++) {
      page = await changes.state('p', root, 'token');
      if (page.state !== 'building' && !changes.busyForUpdate) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const restoredFirst = changes.detail('p', page.latest).units.find((u: any) => u.old_text === 'Hello');
    assert.ok(restoredFirst);
    await changes.act('p', root, 'token', 'unstage', page.latest, [restoredFirst.id]);
    assert.deepEqual(indexBytes(), Buffer.from(head));
  } finally {
    for (let tries = 0; changes.busyForUpdate && tries < 240; tries++) await new Promise(resolve => setTimeout(resolve, 50));
    fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(state, { recursive: true, force: true });
  }
});

test('reverting multiple files validates all targets before mutating disk and rolls back on mid-apply errors', async t => {
  const { root, git, commit } = repository();
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-changes-atomic-state-'));
  const changes = new Changes(state, 'a.md');
  const waitReady = async (after = 0) => {
    let page: any;
    for (let tries = 0; tries < 240; tries++) {
      page = await changes.state('p', root, 'token');
      assert.notEqual(page.state, 'build_failed', JSON.stringify(page.job));
      if (page.latest! > after && page.state !== 'building') return page;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('Comparison did not finish');
  };
  try {
    fs.writeFileSync(path.join(root, 'a.md'), 'Original A\n');
    fs.writeFileSync(path.join(root, 'b.md'), 'Original B\n');
    git('add', '.'); commit('Initial');

    // Case 1: second file is non-regular (symlink on POSIX, directory on Windows) -> validation fails before a.md or index is touched.
    fs.writeFileSync(path.join(root, 'a.md'), 'Edited A\n');
    git('add', 'a.md');
    fs.unlinkSync(path.join(root, 'b.md'));
    if (process.platform === 'win32') {
      fs.mkdirSync(path.join(root, 'b.md'));
      fs.writeFileSync(path.join(root, 'b.md', 'nested.txt'), 'x\n');
    } else {
      fs.symlinkSync('a.md', path.join(root, 'b.md'));
    }
    let page = await waitReady();
    let units = changes.detail('p', page.latest).units;
    const unitA = units.find((u: any) => u.file === 'a.md'), unitB = units.find((u: any) => u.file === 'b.md');
    assert.ok(unitA && unitB);
    const pair = [unitA.id, unitB.id];
    await assert.rejects(
      changes.act('p', root, 'token', 'revert', page.latest, pair),
      /not a regular file/,
    );
    assert.equal(fs.readFileSync(path.join(root, 'a.md'), 'utf8'), 'Edited A\n', 'first file on disk must stay untouched');
    assert.equal(git('show', ':a.md'), 'Edited A', 'first file in index must stay untouched');
    assert.equal((await changes.state('p', root, 'token')).undo, null);

    // Case 2: mid-apply write failure on second file rolls back first file's disk content and staged index entry.
    fs.rmSync(path.join(root, 'b.md'), { recursive: true, force: true });
    fs.writeFileSync(path.join(root, 'b.md'), 'Edited B\n');
    git('add', 'b.md');
    page = await waitReady(page.latest);
    units = changes.detail('p', page.latest).units;
    assert.deepEqual(units.map((u: any) => u.file), ['a.md', 'b.md']);
    const originalWrite = fs.writeFileSync;
    t.mock.method(fs, 'writeFileSync', (target: any, ...rest: any[]) => {
      if (path.resolve(String(target)) === path.resolve(root, 'b.md')) throw new Error('simulated disk failure');
      return (originalWrite as any)(target, ...rest);
    });
    await assert.rejects(
      changes.act('p', root, 'token', 'revert', page.latest, units.map((u: any) => u.id)),
      /simulated disk failure/,
    );
    t.mock.restoreAll();
    assert.equal(fs.readFileSync(path.join(root, 'a.md'), 'utf8'), 'Edited A\n', 'first file must roll back after second-file write error');
    assert.equal(git('show', ':a.md'), 'Edited A', 'first file index entry must roll back');
    assert.equal(fs.readFileSync(path.join(root, 'b.md'), 'utf8'), 'Edited B\n');
    assert.equal(git('show', ':b.md'), 'Edited B');
    assert.equal((await changes.state('p', root, 'token')).undo, null);

    // Case 3: undo refuses to write through a symlink or directory replacing the reverted file,
    // even when the symlink target holds the exact post-revert bytes.
    page = await changes.act('p', root, 'token', 'revert', page.latest, [units[0].id]);
    const undoId = page.undo.id;
    const expectedAfterRevert = fs.readFileSync(path.join(root, 'a.md'));
    fs.writeFileSync(path.join(root, 'target.md'), expectedAfterRevert);
    fs.rmSync(path.join(root, 'a.md'), { force: true });
    if (process.platform === 'win32') fs.mkdirSync(path.join(root, 'a.md'));
    else fs.symlinkSync('target.md', path.join(root, 'a.md'));
    await assert.rejects(changes.undo('p', root, 'token', undoId), /changed after the revert/);
    assert.deepEqual(fs.readFileSync(path.join(root, 'target.md')), expectedAfterRevert, 'symlink target must not be overwritten by undo');
  } finally {
    t.mock.restoreAll();
    for (let tries = 0; changes.busyForUpdate && tries < 240; tries++) await new Promise(resolve => setTimeout(resolve, 50));
    fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(state, { recursive: true, force: true });
  }
});

test('reverting multiple files detects concurrent edits mid-apply, keeps staged-addition guards, and preserves executable permissions on rollback and undo', async t => {
  const { root, git, commit } = repository();
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-changes-regressions-state-'));
  const changes = new Changes(state, 'a.md');
  const waitReady = async (after = 0) => {
    let page: any;
    for (let tries = 0; tries < 240; tries++) {
      page = await changes.state('p', root, 'token');
      assert.notEqual(page.state, 'build_failed', JSON.stringify(page.job));
      if (page.latest! > after && page.state !== 'building') return page;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('Comparison did not finish');
  };
  try {
    fs.writeFileSync(path.join(root, 'a.md'), 'Original A\n');
    fs.writeFileSync(path.join(root, 'b.md'), 'Original B\n');
    git('add', '.'); commit('Initial');

    // 1. Concurrent edit to b.md while reverting a.md is detected before mutating b.md; a.md rolls back and b.md keeps the concurrent edit.
    fs.writeFileSync(path.join(root, 'a.md'), 'Edited A\n');
    fs.writeFileSync(path.join(root, 'b.md'), 'Edited B\n');
    git('add', 'a.md', 'b.md');
    let page = await waitReady();
    let units = changes.detail('p', page.latest).units;
    const unitA = units.find((u: any) => u.file === 'a.md'), unitB = units.find((u: any) => u.file === 'b.md');
    assert.ok(unitA && unitB);
    const originalWrite = fs.writeFileSync;
    let injected = false;
    t.mock.method(fs, 'writeFileSync', (target: any, ...rest: any[]) => {
      const result = (originalWrite as any)(target, ...rest);
      if (!injected && path.resolve(String(target)) === path.resolve(root, 'a.md')) {
        injected = true;
        originalWrite(path.join(root, 'b.md'), 'Concurrent edit B\n');
      }
      return result;
    });
    await assert.rejects(
      changes.act('p', root, 'token', 'revert', page.latest, [unitA.id, unitB.id]),
      /b\.md changed on disk/,
    );
    t.mock.restoreAll();
    assert.equal(fs.readFileSync(path.join(root, 'a.md'), 'utf8'), 'Edited A\n', 'first file must roll back after concurrent edit on second file');
    assert.equal(git('show', ':a.md'), 'Edited A', 'first file index entry must roll back');
    assert.equal(fs.readFileSync(path.join(root, 'b.md'), 'utf8'), 'Concurrent edit B\n', 'concurrent edit to second file must not be overwritten');
    assert.equal((await changes.state('p', root, 'token')).undo, null);
    for (let tries = 0; changes.busyForUpdate && tries < 240; tries++) await new Promise(resolve => setTimeout(resolve, 50));
    page = await changes.state('p', root, 'token');

    // 2. Reverting a staged addition that was edited again on disk respects Git's staged-content protection and rolls back earlier files.
    fs.writeFileSync(path.join(root, 'b.md'), 'Original B\n');
    git('reset', '-q', 'HEAD', '--', 'b.md');
    fs.writeFileSync(path.join(root, 'added.md'), 'Staged V1\n');
    git('add', 'added.md');
    fs.writeFileSync(path.join(root, 'added.md'), 'Working V2\n');
    page = await waitReady(page.latest);
    units = changes.detail('p', page.latest).units;
    const revA = units.find((u: any) => u.file === 'a.md'), revAdded = units.find((u: any) => u.file === 'added.md');
    assert.ok(revA && revAdded);
    await assert.rejects(
      changes.act('p', root, 'token', 'revert', page.latest, [revA.id, revAdded.id]),
      /staged content different|rm --cached/i,
    );
    assert.equal(fs.readFileSync(path.join(root, 'a.md'), 'utf8'), 'Edited A\n', 'first file must roll back when git rm --cached rejects second file');
    assert.equal(git('show', ':a.md'), 'Edited A');
    assert.equal(fs.readFileSync(path.join(root, 'added.md'), 'utf8'), 'Working V2\n', 'working file must stay on disk when git rm --cached rejects');
    assert.equal(git('show', ':added.md'), 'Staged V1', 'staged addition must remain protected in index');
    assert.equal((await changes.state('p', root, 'token')).undo, null);
    for (let tries = 0; changes.busyForUpdate && tries < 240; tries++) await new Promise(resolve => setTimeout(resolve, 50));
    page = await changes.state('p', root, 'token');

    // 3. Rollback and undo restore executable permissions on POSIX.
    if (process.platform !== 'win32') {
      git('rm', '-f', '-q', '--cached', 'added.md');
      fs.rmSync(path.join(root, 'added.md'), { force: true });
      const script = path.join(root, 'run.sh');
      fs.writeFileSync(script, '#!/bin/sh\necho hi\n', { mode: 0o755 });
      fs.chmodSync(script, 0o755);
      fs.writeFileSync(path.join(root, 'b.md'), 'Edited B\n');
      page = await waitReady(page.latest);
      units = changes.detail('p', page.latest).units;
      const runUnit = units.find((u: any) => u.file === 'run.sh'), bUnit = units.find((u: any) => u.file === 'b.md');
      assert.ok(runUnit && bUnit);
      t.mock.method(fs, 'writeFileSync', (target: any, ...rest: any[]) => {
        if (path.resolve(String(target)) === path.resolve(root, 'b.md')) throw new Error('simulated disk failure');
        return (originalWrite as any)(target, ...rest);
      });
      await assert.rejects(
        changes.act('p', root, 'token', 'revert', page.latest, [runUnit.id, bUnit.id]),
        /simulated disk failure/,
      );
      t.mock.restoreAll();
      assert.equal(fs.readFileSync(script, 'utf8'), '#!/bin/sh\necho hi\n');
      assert.equal(fs.statSync(script).mode & 0o777, 0o755, 'rollback must preserve executable permissions');

      // Undo also restores executable permissions after reverting the added script.
      page = await changes.act('p', root, 'token', 'revert', page.latest, [runUnit.id]);
      assert.equal(fs.existsSync(script), false);
      await changes.undo('p', root, 'token', page.undo.id);
      assert.equal(fs.readFileSync(script, 'utf8'), '#!/bin/sh\necho hi\n');
      assert.equal(fs.statSync(script).mode & 0o777, 0o755, 'undo must preserve executable permissions');
    }
  } finally {
    t.mock.restoreAll();
    for (let tries = 0; changes.busyForUpdate && tries < 240; tries++) await new Promise(resolve => setTimeout(resolve, 50));
    fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(state, { recursive: true, force: true });
  }
});

test('source-only HTML decisions handle unrenderable LaTeX, stale signatures and undo', async () => {
  const { root, git, commit } = repository();
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-changes-source-')), changes = new Changes(state);
  const main = path.join(root, 'main.tex');
  const paper = (body: string) => `\\documentclass{article}\n\\begin{document}\n${body}\n\\end{document}\n`;
  try {
    fs.writeFileSync(main, paper('Alpha text is fast.\n\nLast paragraph stays.'));
    git('add', '.'); commit('Initial');
    const head = git('rev-parse', 'HEAD');
    fs.writeFileSync(main, paper('Beta \\undefinedcommand text is efficient with $x^2$.\n\nLast paragraph changes.'));
    let page: any = await changes.sourceState('p', root);
    assert.equal(page.decisionLock, null);
    assert.equal(page.units.length, 3, JSON.stringify(page));
    const [first, second, third] = page.units;
    assert.match(first.after, /undefinedcommand/);
    assert.match(second.after, /\$x\^2\$/);

    page = await changes.act('p', root, 'token', 'stage', 0, [`${first.id}:${first.signature}`]);
    assert.equal(page.units.find((unit: any) => unit.id === first.id).decision, 'accepted');
    assert.equal(page.units.find((unit: any) => unit.id === second.id).decision, 'pending');
    assert.equal(page.units.find((unit: any) => unit.id === third.id).decision, 'pending');
    assert.match(git('show', ':main.tex'), /undefinedcommand/);
    assert.doesNotMatch(git('show', ':main.tex'), /Last paragraph changes/);
    assert.match(git('diff', '--cached'), /undefinedcommand/);
    assert.doesNotMatch(git('diff', '--cached'), /Last paragraph changes/);
    assert.match(git('diff'), /Last paragraph changes/);
    assert.equal(git('rev-parse', 'HEAD'), head);

    page = await changes.act('p', root, 'token', 'unstage', 0, [`${first.id}:${first.signature}`]);
    assert.equal(page.units.find((unit: any) => unit.id === first.id).decision, 'pending');
    assert.equal(git('diff', '--cached'), '');

    const stale = `${third.id}:${third.signature}`;
    fs.writeFileSync(main, paper('Beta \\undefinedcommand text is efficient with $x^2$.\n\nLast paragraph changes again.'));
    await assert.rejects(changes.act('p', root, 'token', 'stage', 0, [stale]), /changed since it was shown/);
    assert.equal(git('diff', '--cached'), '');

    page = await changes.sourceState('p', root);
    const formula = page.units.find((unit: any) => /undefinedcommand/.test(unit.after));
    assert.ok(formula);
    page = await changes.act('p', root, 'token', 'revert', 0, [`${formula.id}:${formula.signature}`]);
    assert.ok(page.undo?.id);
    assert.doesNotMatch(fs.readFileSync(main, 'utf8'), /undefinedcommand/);
    assert.match(fs.readFileSync(main, 'utf8'), /changes again/);
    page = await changes.undo('p', root, 'token', page.undo.id, true);
    assert.match(fs.readFileSync(main, 'utf8'), /undefinedcommand/);
    assert.ok(page.restored.length >= 1);
    assert.equal(page.undo, null);
    assert.equal(git('rev-parse', 'HEAD'), head);

    page = await changes.sourceState('p', root);
    const all = page.units.map((unit: any) => `${unit.id}:${unit.signature}`);
    assert.equal(all.length, 3);
    page = await changes.act('p', root, 'token', 'stage', 0, all);
    assert.equal(page.units.filter((unit: any) => unit.decision === 'accepted').length, 3);
    assert.equal(git('diff'), '');
    assert.match(git('diff', '--cached'), /undefinedcommand/);
    assert.match(git('diff', '--cached'), /changes again/);
    assert.equal(git('show', ':main.tex'), fs.readFileSync(main, 'utf8').trim());
    page = await changes.act('p', root, 'token', 'revert', 0, all);
    assert.equal(fs.readFileSync(main, 'utf8'), paper('Alpha text is fast.\n\nLast paragraph stays.'));
    assert.equal(git('diff'), '');
    assert.equal(git('diff', '--cached'), '');
    assert.equal(git('rev-parse', 'HEAD'), head);
    page = await changes.undo('p', root, 'token', page.undo.id, true);
    assert.match(fs.readFileSync(main, 'utf8'), /undefinedcommand/);
    assert.match(git('diff', '--cached'), /changes again/);
    assert.match(git('diff', '--cached'), /undefinedcommand/);
    assert.equal(git('rev-parse', 'HEAD'), head);
  } finally {
    fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(state, { recursive: true, force: true });
  }
});

// A paper under revision can hold hundreds of changes in one file. Reading
// which of them are staged must cost one comparison per file, not one per
// change, or the server stops answering its own health check while it reads.
test('a document with hundreds of changes answers without holding the event loop', async () => {
  const { root, git, commit } = repository();
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-changes-many-')), changes = new Changes(state);
  const main = path.join(root, 'main.tex'), paragraphs = 500, edits = 250;
  const paper = (edit: (i: number) => string) => [
    '\\documentclass{article}', '\\begin{document}',
    ...Array.from({ length: paragraphs }, (_, i) => `Paragraph ${i} of the manuscript describes the method in ordinary prose.${edit(i)}`),
    '\\end{document}', '',
  ].join('\n\n');
  try {
    fs.writeFileSync(main, paper(() => '')); git('add', '.'); commit('Initial');
    fs.writeFileSync(main, paper(i => i % 2 === 0 && i < edits * 2 ? ` Revised phrase ${i}.` : ''));
    const histogram = monitorEventLoopDelay({ resolution: 10 });
    histogram.enable();
    const first = await changes.sourceState('p', root), again = await changes.sourceState('p', root);
    histogram.disable();
    assert.equal(first.units.length, edits);
    assert.ok(first.units.every(unit => unit.decision === 'pending'));
    assert.deepEqual(again.units.map(unit => unit.decision), first.units.map(unit => unit.decision));
    // The server's own health check must be answered within a second, so no
    // request may hold the loop longer than that.
    assert.ok(histogram.max / 1e6 < 1000, `the event loop was held for ${(histogram.max / 1e6).toFixed(0)} ms`);
    const staged = await changes.act('p', root, 'token', 'stage', 0, [`${first.units[3].id}:${first.units[3].signature}`]);
    assert.ok('units' in staged, 'staging a source-only change returns the source state');
    assert.deepEqual(staged.units.filter(unit => unit.decision === 'accepted').map(unit => unit.id), [first.units[3].id]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(state, { recursive: true, force: true });
  }
});

// Two 70 MB changed files overflowed Git's 128 MB output buffer when a
// comparison loaded every blob; oversized files must compare as whole files,
// and an oversized text file must stay text with a truncated excerpt.
test('source-only comparison handles changed files larger than Git\'s output buffer', async () => {
  const { root, git, commit } = repository();
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-changes-large-')), changes = new Changes(state);
  const size = 70 * 1024 * 1024, one = Buffer.alloc(size), two = Buffer.alloc(size); two[0] = 1;
  try {
    fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nHello.\n\\end{document}\n');
    fs.writeFileSync(path.join(root, 'a.bin'), one);
    fs.writeFileSync(path.join(root, 'b.bin'), one);
    fs.writeFileSync(path.join(root, 'big.tex'), 'y'.repeat(9 * 1024 * 1024) + '\n');
    git('add', '.'); commit('Initial');
    fs.writeFileSync(path.join(root, 'a.bin'), two);
    fs.writeFileSync(path.join(root, 'b.bin'), two);
    fs.writeFileSync(path.join(root, 'big.tex'), 'x'.repeat(9 * 1024 * 1024) + '\n');
    let page: any = await changes.sourceState('p', root);
    const byFile = (state: any) => Object.fromEntries(state.units.map((unit: any) => [unit.file, unit]));
    let units = byFile(page);
    assert.deepEqual([units['a.bin'].kind, units['a.bin'].wholeFile, units['a.bin'].truncated], ['binary', true, false]);
    assert.deepEqual([units['b.bin'].kind, units['b.bin'].wholeFile, units['b.bin'].truncated], ['binary', true, false]);
    assert.deepEqual([units['big.tex'].kind, units['big.tex'].wholeFile, units['big.tex'].truncated], ['text', true, true]);
    assert.equal(units['a.bin'].before, '');
    assert.ok(units['big.tex'].before.startsWith('y') && units['big.tex'].before.length > 0, 'oversized text keeps an opening excerpt');
    assert.ok(units['big.tex'].after.startsWith('x') && units['big.tex'].after.length === units['big.tex'].before.length);
    const a = units['a.bin'], b = units['big.tex'];
    page = await changes.act('p', root, 'token', 'stage', 0, [`${a.id}:${a.signature}`]);
    units = byFile(page);
    assert.equal(units['a.bin'].decision, 'accepted');
    assert.equal(units['b.bin'].decision, 'pending');
    assert.equal(units['big.tex'].decision, 'pending');
    assert.equal(git('diff', '--cached', '--name-only'), 'a.bin');
    page = await changes.act('p', root, 'token', 'unstage', 0, [`${a.id}:${a.signature}`]);
    assert.equal(byFile(page)['a.bin'].decision, 'pending');
    assert.equal(git('diff', '--cached', '--name-only'), '');
    page = await changes.act('p', root, 'token', 'revert', 0, [`${b.id}:${b.signature}`]);
    assert.equal(fs.readFileSync(path.join(root, 'big.tex'), 'utf8').startsWith('y'), true);
    assert.equal(fs.readFileSync(path.join(root, 'a.bin')).at(0), 1);
    assert.equal(git('diff', '--name-only'), 'a.bin\nb.bin');
  } finally {
    fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(state, { recursive: true, force: true });
  }
});
