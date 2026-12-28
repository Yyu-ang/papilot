import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
async function processState(pid: string | number): Promise<string | null> {
  const value = String(pid).trim();
  if (!/^[1-9]\d*$/.test(value)) return null;
  try {
    const stat = (await execFileAsync('ps', ['-o', 'stat=', '-p', value])).stdout.trim();
    return stat || null;
  } catch (error) {
    // `ps -p <pid>` exits with status 1 when the process does not exist.
    if ((error as { code?: unknown } | null)?.code === 1) return null;
    throw error;
  }
}
const isStopped = (stat: string | null) => stat !== null && /T/.test(stat);
const isRunning = (stat: string | null) => stat !== null && !/[TZ]/.test(stat);
import { Repo } from '../engine/src/core/git.ts';
import { Builder } from '../engine/src/core/build.ts';
import { loadProject, saveBuildOverrides } from '../engine/src/core/config.ts';
import { findCommand } from '../engine/src/core/platform.mjs';

const { Fixture, METHOD, fakeRound } = await import(new URL('../engine/tests/ts/helpers.ts', import.meta.url).href);
const tex = (() => {
  try { execFileSync('latexmk', ['--version'], { stdio: 'ignore' }); execFileSync('pdflatex', ['--version'], { stdio: 'ignore' }); return true; }
  catch { return false; }
})();
const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@localhost'];

function paper(files: Record<string, string>) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-fast-')), root = path.join(base, 'paper');
  fs.mkdirSync(root, { recursive: true });
  const repo = new Repo(root);
  repo.run(['init', '-q']);
  const write = (contents: Record<string, string>) => {
    for (const [file, text] of Object.entries(contents)) { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text); }
  };
  const commit = (contents: Record<string, string>, message = 'Edit') => {
    write(contents);
    repo.run(['add', '-A']); repo.run([...identity, 'commit', '-qm', message]);
    return repo.rev('HEAD');
  };
  commit({ '.git/papilot/settings.json': JSON.stringify({ main: 'main.tex', engine: 'pdflatex' }), ...files }, 'Fixture');
  return { base, root, repo, write, commit, close: () => fs.rmSync(base, { recursive: true, force: true }) };
}
const tree = (repo: Repo, commit: string) => repo.text(['rev-parse', `${commit}^{tree}`]);

test('engine snapshots continue from their saved index, in the main checkout and in a linked worktree', async () => {
  const f = paper({ 'main.tex': 'One.\n', 'notes/keep.txt': 'Kept.\n', 'old.tex': 'Old.\n' });
  try {
    const index = fs.readFileSync(path.join(f.root, '.git/index'));
    const first = f.repo.snapshot(['']);
    assert.ok(fs.existsSync(path.join(f.root, '.git/papilot/snapshot-index')));
    f.write({ 'main.tex': 'Two.\n', 'added.tex': 'New.\n', 'build/main.aux': 'Generated.\n' });
    fs.rmSync(path.join(f.root, 'old.tex'));
    const second = f.repo.snapshot([''], ['.aux']);
    assert.notEqual(tree(f.repo, second), tree(f.repo, first));
    assert.equal(f.repo.blob(second, 'main.tex')?.toString(), 'Two.\n');
    assert.equal(f.repo.blob(second, 'added.tex')?.toString(), 'New.\n');
    assert.equal(f.repo.blob(second, 'old.tex'), null);
    assert.equal(f.repo.blob(second, 'build/main.aux'), null, 'excluded suffixes stay out');
    assert.equal(tree(f.repo, await f.repo.snapshotAsync([''], ['.aux'])), tree(f.repo, second), 'the asynchronous snapshot is the same');
    fs.rmSync(path.join(f.root, '.git/papilot/snapshot-index'));
    assert.equal(tree(f.repo, f.repo.snapshot([''], ['.aux'])), tree(f.repo, second), 'a snapshot from scratch is the same');
    fs.writeFileSync(path.join(f.root, '.git/papilot/snapshot-index'), 'corrupt');
    assert.equal(tree(f.repo, await f.repo.snapshotAsync([''], ['.aux'])), tree(f.repo, second), 'an unreadable saved index falls back to a fresh one');
    // A new commit moves HEAD; the saved index still describes the old one.
    f.commit({ 'main.tex': 'Three.\n' });
    assert.equal(f.repo.blob(f.repo.snapshot(['']), 'main.tex')?.toString(), 'Three.\n');
    assert.notDeepEqual(fs.readFileSync(path.join(f.root, '.git/index')), index, 'the commit changed the real index');
    const before = fs.readFileSync(path.join(f.root, '.git/index'));
    f.repo.snapshot(['']);
    assert.deepEqual(fs.readFileSync(path.join(f.root, '.git/index')), before, 'snapshots never touch the real index');
    // A linked worktree keeps its own saved index.
    const worktree = path.join(f.base, 'task');
    f.repo.run(['worktree', 'add', '--detach', worktree, 'HEAD']);
    fs.writeFileSync(path.join(worktree, 'main.tex'), 'In the task.\n');
    const task = new Repo(worktree), snapshot = await task.snapshotAsync(['']);
    assert.equal(task.blob(snapshot, 'main.tex')?.toString(), 'In the task.\n');
    assert.ok(fs.existsSync(path.join(f.root, '.git/worktrees/task/papilot/snapshot-index')));
    assert.equal(f.repo.blob(f.repo.snapshot(['']), 'main.tex')?.toString(), 'Three.\n', 'the main checkout is unaffected');
  } finally { f.close(); }
});

const document = (sections: string) => `\\documentclass{article}\n\\begin{document}\n\\tableofcontents\n${sections}\n\\end{document}\n`;

test('a build continues from the recent build whose sources differ least, not only the newest', { skip: !tex && 'needs latexmk and pdflatex', timeout: 180000 }, async () => {
  const f = paper({ 'main.tex': document('\\input{one}\n\\input{two}'), 'one.tex': '\\section{One}\\label{one}First.\n', 'two.tex': '\\section{Two}See~\\ref{one}.\n' });
  try {
    const builder = new Builder(loadProject(f.root), f.repo), base = f.repo.rev('HEAD');
    await builder.build(base);
    // Another version far from the base becomes the newest build.
    const other = f.commit({ 'two.tex': '\\section{Two}\\label{two}Rewritten.\n\\section{Three}More.\n', 'three.tex': 'Unused.\n' });
    await builder.build(other);
    f.repo.run(['checkout', '-q', base]);
    const close = f.commit({ 'one.tex': '\\section{One}\\label{one}First, edited.\n' });
    const result = await builder.build(close);
    const log = fs.readFileSync(path.join(path.dirname(result.root), 'latexmk.log'), 'utf8'), changed = log.slice(log.indexOf('Changed files'), log.indexOf('------------', log.indexOf('Changed files')));
    assert.match(changed, /one\.tex/);
    assert.doesNotMatch(changed, /two\.tex/, 'it continued from the base build, where only one.tex differs');
    assert.ok(fs.existsSync(path.join(path.dirname(path.dirname(result.root)), 'recent.json')));
  } finally { f.close(); }
});

test('each TeX pass that latexmk follows with more work is shown before the build ends', { skip: !tex && 'needs latexmk and pdflatex', timeout: 180000 }, async () => {
  const f = paper({ 'main.tex': document('\\section{One}\\label{one}See page~\\pageref{two}.\n\\section{Two}\\label{two}Text.\n') });
  try {
    const shown: { pass: number; pdf: string; exists: boolean }[] = [];
    const result = await new Builder(loadProject(f.root), f.repo).build(f.repo.rev('HEAD'), ['full'], null, {
      pass: preview => shown.push({ pass: preview.pass, pdf: preview.pdf, exists: fs.existsSync(preview.pdf) && fs.existsSync(preview.pdf.replace(/\.pdf$/, '.synctex.gz')) }),
    });
    const passes = (fs.readFileSync(path.join(path.dirname(result.root), 'latexmk.log'), 'utf8').match(/^Running 'pdflatex/gm) || []).length;
    assert.ok(passes >= 2, 'the table of contents needs another pass');
    assert.deepEqual(shown.map(s => s.pass), Array.from({ length: passes - 1 }, (_, i) => i + 1), 'every pass but the last one');
    assert.ok(shown.every(s => s.exists), 'each shown pass has its PDF and SyncTeX data');
    assert.ok(!fs.existsSync(path.join(path.dirname(result.root), 'passes', String(passes))), 'the last pass is the result itself');
    // A build that someone waits for without previews runs no hook.
    const plain = await new Builder(loadProject(f.root), f.repo).build(f.commit({ 'main.tex': document('\\section{One}Plain.\n') }));
    assert.doesNotMatch(fs.readFileSync(path.join(path.dirname(plain.root), 'latexmk.log'), 'utf8'), /Papilot: pass/);
  } finally { f.close(); }
});

test('a background build compiles beside another at full speed, lends its slot only when none is free, and gets it back once someone waits for it', { skip: process.platform === 'win32' && 'uses POSIX signals', timeout: 60000 }, async () => {
  const f = paper({ 'main.tex': document('Text.\n') });
  const bin = path.join(f.base, 'bin'), previousPath = process.env.PATH, previousPool = process.env.PAPILOT_TEX_POOL;
  const pool = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-pool-'));
  const pending: Promise<unknown>[] = [];
  try {
    // A latexmk that records its process ID and finishes when told to, or
    // after a minute, so that a test stopped midway leaves nothing running.
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'pdflatex'), '#!/bin/sh\necho "pdfTeX 3.14 (fake)"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'latexmk'), `#!/bin/sh\nkey=$(basename "$(dirname "$PWD")")\necho $$ > "${f.base}/tmp-pid-$key" && mv "${f.base}/tmp-pid-$key" "${f.base}/pid-$key"\ni=0; while [ ! -e "${f.base}/go-$key" ] && [ $i -lt 1200 ]; do sleep 0.05; i=$((i+1)); done\nmkdir -p build && echo pdf > build/main.pdf\n`, { mode: 0o755 });
    process.env.PATH = `${bin}:${previousPath}`;
    process.env.PAPILOT_TEX_POOL = pool;
    const builder = new Builder(loadProject(f.root), f.repo), keyOf = (folder: string) => path.basename(path.dirname(folder));
    const waitFor = async (check: () => boolean | Promise<boolean>, timeoutMs = 30000) => {
      for (const end = Date.now() + timeoutMs; !(await check()) && Date.now() < end; ) await new Promise(r => setTimeout(r, 50));
      assert.ok(await check());
    };
    const pidOf = (key: string) => { try { return fs.readFileSync(path.join(f.base, `pid-${key}`), 'utf8').trim(); } catch { return ''; } };
    const pids = () => fs.readdirSync(f.base).filter(n => n.startsWith('pid-')).map(n => n.slice(4));
    const background = builder.build(f.repo.rev('HEAD'), ['full'], null, { priority: 'background' }); pending.push(background);
    await waitFor(() => pids().length === 1);
    const [speculative] = pids();
    // Another build takes the free slot; both compile.
    const other = f.commit({ 'main.tex': document('Other.\n') });
    const normal = builder.build(other); pending.push(normal);
    await waitFor(() => pids().length === 2);
    const [busy] = pids().filter(key => key !== speculative);
    await new Promise(r => setTimeout(r, 400));
    assert.ok(isRunning(await processState(pidOf(speculative))), 'a free slot is used at full speed');
    // A third finds no free slot and borrows the background build's.
    const third = builder.build(f.commit({ 'main.tex': document('Third.\n') })); pending.push(third);
    await waitFor(() => pids().length === 3);
    const [borrower] = pids().filter(key => key !== speculative && key !== busy);
    await waitFor(async () => isStopped(await processState(pidOf(speculative))));
    // Someone starts waiting for the lent build: it gets its slot back, and
    // the borrower waits, stopped, for a slot of its own.
    f.repo.run(['checkout', '-q', 'HEAD~2']);
    const waiting = builder.build(f.repo.rev('HEAD'), ['full'], null, { priority: 'foreground' }); pending.push(waiting);
    await waitFor(async () => isRunning(await processState(pidOf(speculative))));
    await waitFor(async () => isStopped(await processState(pidOf(borrower))));
    fs.writeFileSync(path.join(f.base, `go-${speculative}`), '');
    const [first, again] = await Promise.all([background, waiting]);
    assert.equal(first.key, again.key, 'the foreground request received the speculative build');
    // The borrower continues on the slot that became free.
    await waitFor(async () => isRunning(await processState(pidOf(borrower))));
    fs.writeFileSync(path.join(f.base, `go-${busy}`), '');
    assert.equal(keyOf((await normal).root), busy);
    fs.writeFileSync(path.join(f.base, `go-${borrower}`), '');
    await third;
  } finally {
    for (const key of fs.readdirSync(f.base).filter(n => n.startsWith('pid-')).map(n => n.slice(4))) {
      fs.writeFileSync(path.join(f.base, `go-${key}`), '');
      const pid = Number(fs.readFileSync(path.join(f.base, `pid-${key}`), 'utf8').trim());
      if (pid > 0) try { process.kill(-pid, 'SIGCONT'); } catch { /* Already finished. */ }
    }
    await Promise.allSettled(pending);
    process.env.PATH = previousPath;
    if (previousPool === undefined) delete process.env.PAPILOT_TEX_POOL; else process.env.PAPILOT_TEX_POOL = previousPool;
    f.close(); fs.rmSync(pool, { recursive: true, force: true });
  }
});

test('a foreground waiter promotes recovery of a pruned preferred build and receives its progress', { skip: process.platform === 'win32' && 'uses POSIX signals', timeout: 60000 }, async () => {
  const f = paper({ 'main.tex': document('Original.\n') });
  const bin = path.join(f.base, 'bin'), gates = path.join(f.base, 'gates'), previousPath = process.env.PATH, previousGates = process.env.PAPILOT_RECOVERY_GATES, previousPool = process.env.PAPILOT_TEX_POOL;
  const pool = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-pool-'));
  const pending: Promise<unknown>[] = [];
  fs.mkdirSync(bin); fs.mkdirSync(gates);
  const pids = () => fs.readdirSync(gates).filter(file => file.endsWith('.pid')).map(file => ({ key: file.slice(0, -4), pid: Number(fs.readFileSync(path.join(gates, file), 'utf8')) }));
  const waitFor = async (check: () => boolean | Promise<boolean>, timeoutMs = 30000) => {
    for (const end = Date.now() + timeoutMs; !(await check()) && Date.now() < end; ) await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(await check());
  };
  try {
    fs.writeFileSync(path.join(bin, 'pdflatex'), '#!/bin/sh\necho "pdfTeX recovery test"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'latexmk'), `#!/bin/sh
key=$(basename "$(dirname "$PWD")")
echo $$ > "$PAPILOT_RECOVERY_GATES/$key.pid.tmp" && mv "$PAPILOT_RECOVERY_GATES/$key.pid.tmp" "$PAPILOT_RECOVERY_GATES/$key.pid"
echo "Run number 1 of rule 'pdflatex'"
if [ -f "$PAPILOT_RECOVERY_GATES/block" ]; then
  i=0; while [ ! -f "$PAPILOT_RECOVERY_GATES/$key.go" ] && [ $i -lt 1200 ]; do sleep 0.05; i=$((i+1)); done
fi
mkdir -p build
echo result > build/main.pdf
`, { mode: 0o755 });
    process.env.PATH = `${bin}${path.delimiter}${previousPath}`;
    process.env.PAPILOT_RECOVERY_GATES = gates;
    process.env.PAPILOT_TEX_POOL = pool;
    const builder = new Builder(loadProject(f.root), f.repo), rev = f.repo.rev('HEAD');
    const first = await builder.build(rev), refreshed = await builder.build(rev, ['full'], null, { force: true });
    const other = f.commit({ 'main.tex': document('Other.\n') });
    fs.rmSync(path.dirname(refreshed.root), { recursive: true });
    for (const file of fs.readdirSync(gates)) fs.rmSync(path.join(gates, file));
    fs.writeFileSync(path.join(gates, 'block'), '');
    const background = builder.build(rev, ['full'], null, { priority: 'background' }); pending.push(background);
    await waitFor(() => pids().length === 1);
    const target = pids()[0];
    assert.notEqual(target.key, first.key, 'Recovery writes fresh immutable output');
    const competing = builder.build(other); pending.push(competing);
    await waitFor(() => pids().length === 2);
    // Both compile, each on its own slot.
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.ok(isRunning(await processState(target.pid)));
    const progress: number[] = [];
    const foreground = builder.build(rev, ['full'], null, { priority: 'foreground', progress: value => progress.push(value.pass) }); pending.push(foreground);
    await waitFor(async () => isRunning(await processState(target.pid)));
    await waitFor(() => progress.includes(1));
    fs.writeFileSync(path.join(gates, target.key + '.go'), '');
    const [recovered, shown] = await Promise.all([background, foreground]);
    assert.equal(recovered.key, shown.key);
    assert.equal(shown.key, target.key);
    assert.equal((await builder.build(rev)).key, recovered.key);
  } finally {
    for (const { key, pid } of pids()) {
      fs.writeFileSync(path.join(gates, key + '.go'), '');
      if (pid > 0) try { process.kill(-pid, 'SIGCONT'); } catch { /* Already finished. */ }
    }
    await Promise.allSettled(pending);
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    if (previousGates === undefined) delete process.env.PAPILOT_RECOVERY_GATES; else process.env.PAPILOT_RECOVERY_GATES = previousGates;
    if (previousPool === undefined) delete process.env.PAPILOT_TEX_POOL; else process.env.PAPILOT_TEX_POOL = previousPool;
    f.close(); fs.rmSync(pool, { recursive: true, force: true });
  }
});

test('a build runs at the highest priority of everyone waiting for it, also of those who asked before it started', { skip: process.platform === 'win32' && 'uses POSIX signals', timeout: 60000 }, async () => {
  const f = paper({ 'main.tex': document('Text.\n') });
  const bin = path.join(f.base, 'bin'), previousPath = process.env.PATH, previousPool = process.env.PAPILOT_TEX_POOL;
  const pool = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-pool-'));
  const pending: Promise<unknown>[] = [];
  try {
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'pdflatex'), '#!/bin/sh\necho "pdfTeX 3.14 (fake)"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'latexmk'), `#!/bin/sh\nkey=$(basename "$(dirname "$PWD")")\necho $$ > "${f.base}/tmp-pid-$key" && mv "${f.base}/tmp-pid-$key" "${f.base}/pid-$key"\ni=0; while [ ! -e "${f.base}/go-$key" ] && [ $i -lt 1200 ]; do sleep 0.05; i=$((i+1)); done\nmkdir -p build && echo pdf > build/main.pdf\n`, { mode: 0o755 });
    process.env.PATH = `${bin}:${previousPath}`;
    process.env.PAPILOT_TEX_POOL = pool;
    const builder = new Builder(loadProject(f.root), f.repo), rev = f.repo.rev('HEAD');
    const waitFor = async (check: () => boolean | Promise<boolean>, timeoutMs = 30000) => {
      for (const end = Date.now() + timeoutMs; !(await check()) && Date.now() < end; ) await new Promise(r => setTimeout(r, 50));
      assert.ok(await check());
    };
    const pidOf = (key: string) => { try { return fs.readFileSync(path.join(f.base, `pid-${key}`), 'utf8').trim(); } catch { return ''; } };
    const pids = () => fs.readdirSync(f.base).filter(n => n.startsWith('pid-')).map(n => n.slice(4));
    // Both ask at once, before anything compiles: whichever starts it, it is
    // the build someone waits for, and another build does not stop it.
    const speculative = builder.build(rev, ['full'], null, { priority: 'background' }); pending.push(speculative);
    const waiting = builder.build(rev, ['full'], null, { priority: 'foreground' }); pending.push(waiting);
    await waitFor(() => pids().length === 1);
    const [shared] = pids();
    const other = builder.build(f.commit({ 'main.tex': document('Other.\n') })); pending.push(other);
    await waitFor(() => pids().length === 2);
    await new Promise(r => setTimeout(r, 400));
    assert.ok(isRunning(await processState(pidOf(shared))), 'the build that someone waits for keeps compiling');
    for (const key of pids()) fs.writeFileSync(path.join(f.base, `go-${key}`), '');
    const [first, again] = await Promise.all([speculative, waiting, other]);
    assert.equal(first.key, again.key);
  } finally {
    for (const key of fs.readdirSync(f.base).filter(n => n.startsWith('pid-')).map(n => n.slice(4))) {
      fs.writeFileSync(path.join(f.base, `go-${key}`), '');
      const pid = Number(fs.readFileSync(path.join(f.base, `pid-${key}`), 'utf8').trim());
      if (pid > 0) try { process.kill(-pid, 'SIGCONT'); } catch { /* Already finished. */ }
    }
    await Promise.allSettled(pending);
    process.env.PATH = previousPath;
    if (previousPool === undefined) delete process.env.PAPILOT_TEX_POOL; else process.env.PAPILOT_TEX_POOL = previousPool;
    f.close(); fs.rmSync(pool, { recursive: true, force: true });
  }
});

test('the whole paper of a version compiles ahead, and the review shows each of its passes until the complete PDF is ready', { skip: !tex && 'needs latexmk and pdflatex', timeout: 180000 }, async () => {
  const { preparePaper, nextPass, passPdf, paperPdf } = await import('../src/server/pdf.ts');
  const f = paper({ 'main.tex': document('\\section{One}\\label{one}See page~\\pageref{two}.\n\\section{Two}\\label{two}Text.\n') });
  const teX = slowTeX(f.base);
  try {
    const rev = f.repo.rev('HEAD');
    preparePaper(f.root, rev, 'background');
    // The reviewer opens the full paper once the first pass is over.
    for (let i = 0; i < 400 && teX.runs() < 2; i++) await new Promise(r => setTimeout(r, 25));
    const shown: number[] = [];
    for (let after = 0; ;) {
      const next = await nextPass(f.root, rev, after, 60000);
      if (next.pass === null) break;
      if (typeof next.pass === 'number') {
        assert.ok(fs.existsSync(passPdf(f.root, rev, next.pass)));
        shown.push(next.pass);
        after = next.pass;
      }
    }
    assert.ok(shown.length >= 1 && shown[0] === 1, `the pass before the reviewer came is shown first: ${shown}`);
    const pdf = await paperPdf(f.root, rev);
    assert.ok(fs.existsSync(pdf));
    const builds = path.join(f.root, '.git/papilot/cache/builds');
    assert.equal(fs.readdirSync(builds).filter(name => fs.existsSync(path.join(builds, name, 'result.json'))).length, 1, 'the reviewer waited for the build started ahead');
    // Once it is complete, the paper is answered at once and its passes stay.
    assert.deepEqual(await nextPass(f.root, rev, 0, 0), { pass: null, key: path.relative(fs.realpathSync(builds), fs.realpathSync(pdf)).split(path.sep)[0] });
    assert.ok(fs.existsSync(passPdf(f.root, rev, shown[0])));
    assert.throws(() => passPdf(f.root, rev, 99), /Review resource not found/);
  } finally { teX.restore(); f.close(); }
});

test('task source maps to the exact PDF of its published document', { skip: (!tex || !findCommand('synctex')) && 'needs latexmk, pdflatex, and synctex', timeout: 120000 }, async () => {
  const { fullPaperSource, paperBuildPdf } = await import('../src/server/pdf.ts');
  const { placeCompiledSource } = await import('../src/server/manuscript-source.ts');
  const { PdfReader } = await import('../src/server/pdf-reader.ts');
  const reader = new PdfReader();
  const slides = 'slides/talk.tex', f = paper({ 'main.tex': document('The manuscript.'), [slides]: document('The original slide.') });
  try {
    const before = f.repo.rev('HEAD'), worktree = path.join(f.base, 'task');
    f.repo.run(['worktree', 'add', '--detach', worktree, before]);
    const revised = '\\documentclass{article}\n\\begin{document}\nFirst slide.\n\\newpage\nTask text on the second slide.\n\\end{document}\n';
    const file = path.join(worktree, slides);
    fs.writeFileSync(file, revised);
    const after = await new Repo(worktree).snapshotAsync(['']);
    const connect = async () => ({ get: async <T>() => ({ before, after, document: slides }) as T });
    const build = await fullPaperSource(connect, f.root, 'task', 1);
    assert.equal(build.pdf, await paperBuildPdf(connect, f.root, 'task', 1, build.key));
    const beforeBuild = await fullPaperSource(connect, f.root, 'task', 1, 'before');
    assert.equal(beforeBuild.pdf, await paperBuildPdf(connect, f.root, 'task', 1, beforeBuild.key, 'before'));
    assert.notEqual(beforeBuild.key, build.key);
    const beforeLocated = await reader.locate({ pdf: beforeBuild.pdf, page: 0, rect: [0.1, 0.1, 0.9, 0.5], rects: [[0.1, 0.1, 0.9, 0.5]], selected: 'The original slide.', root: beforeBuild.root, cwd: beforeBuild.cwd, sourceDir: beforeBuild.sourceDir, working: worktree });
    assert.equal((beforeLocated?.source ?? beforeLocated?.compiled)?.file, slides);
    const result = await placeCompiledSource(reader, build, slides, 4, 5, 0, undefined, worktree);
    assert.equal(result.place?.page, 1);
    assert.match(fs.readFileSync(path.join(f.root, slides), 'utf8'), /The original slide/);
    fs.writeFileSync(file, revised.replace('Task text', '% Inserted line\nTask text'));
    assert.deepEqual(await placeCompiledSource(reader, build, slides, 5, 6, 0, undefined, worktree), { place: null, stale: true });
  } finally { await reader.stop(); f.close(); }
});

test('the review full paper shows the round\'s changed chapters at once, then each pass of the whole paper, then the complete PDF', { skip: !tex && 'needs latexmk and pdflatex', timeout: 180000 }, async () => {
  const { nextPaperPass, paperPassPdf, fullPaperPdf, retainedPaperBuild, paperBuildPdf } = await import('../src/server/pdf.ts');
  const f = paper({ 'main.tex': document('\\section{One}\\label{one}See page~\\pageref{two}.\n\\section{Two}\\label{two}Text.\n') });
  const teX = slowTeX(f.base);
  try {
    const rev = f.repo.rev('HEAD');
    // The round compiled only its changed chapters; that PDF is in the build cache.
    const key = 'c'.repeat(32), folder = path.join(f.root, '.git/papilot/cache/builds', key), chapters = path.join(folder, 'chapters.pdf');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(chapters, '%PDF-1.4 chapters');
    const errors = ['main.tex:3: Undefined control sequence.'];
    fs.writeFileSync(path.join(folder, 'result.json'), JSON.stringify({ key, tree: tree(f.repo, rev), targets: ['one'], pdf: chapters, errors }));
    const connect = async () => ({ get: async () => ({ before: rev, after: rev, build: { key, targets: ['one'] } }) as any });
    assert.deepEqual(await retainedPaperBuild(connect, f.root, 'p-task', 1), { key, pdf: chapters, errors });
    assert.equal(await paperBuildPdf(connect, f.root, 'p-task', 1, key), chapters);
    const versions: number[] = [], files: string[] = [];
    for (let after = 0; ;) {
      const next = await nextPaperPass(connect, f.root, 'p-task', 1, after, 60000);
      if (next.pass === null) break;
      if (typeof next.pass !== 'number') continue;
      assert.deepEqual(next, next.pass === 1 ? { pass: 1, key, errors } : { pass: next.pass }, 'raw TeX previews carry no saved diagnostics or build key');
      versions.push(next.pass);
      files.push(await paperPassPdf(connect, f.root, 'p-task', 1, next.pass));
      after = next.pass;
    }
    assert.deepEqual([versions[0], files[0]], [1, chapters], 'the changed chapters come first');
    assert.ok(versions.length >= 2, `then a pass of the whole paper: ${versions}`);
    assert.ok(files.slice(1).every(file => file !== chapters && fs.existsSync(file)));
    const full = await fullPaperPdf(connect, f.root, 'p-task', 1, 'after');
    assert.ok(fs.existsSync(full));
    // Once the whole paper is there, it is shown right away.
    const fullKey = path.relative(fs.realpathSync(path.join(f.root, '.git/papilot/cache/builds')), fs.realpathSync(full)).split(path.sep)[0];
    assert.deepEqual(await nextPaperPass(connect, f.root, 'p-task', 1, 0, 0), { pass: null, key: fullKey });
    assert.deepEqual(await retainedPaperBuild(connect, f.root, 'p-task', 1), { key: fullKey, pdf: full }, 'the completed full PDF replaces the chapter PDF and its errors together');
    fs.rmSync(full);
    await assert.rejects(paperBuildPdf(connect, f.root, 'p-task', 1, fullKey), { statusCode: 404 });
    assert.deepEqual(await nextPaperPass(connect, f.root, 'p-task', 1, 0, 0), { pass: 1, key, errors }, 'the fast-final path falls back to chapters while rebuilding a missing full PDF');
    assert.equal(await fullPaperPdf(connect, f.root, 'p-task', 1, 'after'), full);
    assert.ok(fs.existsSync(full));
    assert.deepEqual(await nextPaperPass(connect, f.root, 'p-task', 1, 0, 0), { pass: null, key: fullKey });
  } finally { teX.restore(); f.close(); }
});

test('the full paper retains recovered errors absent from clean chapter comparisons, including adopted PDFs and repair', { skip: !tex && 'needs latexmk and pdflatex', timeout: 180000 }, async () => {
  const { preparePaper, nextPass, nextPaperPass, fullPaperPdf, retainedPaperBuild, retainedPaperPdf, paperBuildPdf } = await import('../src/server/pdf.ts');
  const { PdfDocument } = await import('../engine/src/render/pdf.ts');
  const f = paper({
    'main.tex': '\\documentclass{book}\n\\begin{document}\n\\include{a}\n\\include{b}\n\\end{document}\n',
    'a.tex': '\\chapter{A}\nOriginal chapter A.\n',
    'b.tex': '\\newcommand{\\shared}{B}\n\\chapter{B}\nOriginal chapter B.\n',
  });
  const text = (file: string) => {
    const pdf = new PdfDocument(file);
    try { return Array.from({ length: pdf.length }, (_, page) => pdf.page(page).text()).join(' ').replace(/\s+/g, ' '); }
    finally { pdf.close(); }
  };
  try {
    const builder = new Builder(loadProject(f.root), f.repo), before = f.repo.rev('HEAD'), seed = await builder.buildSeed(before);
    assert.equal(seed.errors, undefined);
    const after = f.commit({ 'a.tex': '\\newcommand{\\shared}{A}\n\\chapter{A}\nRevised chapter A.\n' });
    const targets = await builder.planAsync(before, after, ['a.tex']);
    assert.deepEqual(targets, ['a']);
    const [old, revised] = await Promise.all([before, after].map(rev => builder.build(rev, targets, seed)));
    assert.equal(old.errors, undefined);
    assert.equal(revised.errors, undefined, 'the conflict exists only when both chapters are compiled');
    const connect = async () => ({ get: async () => ({ before, after, builds: [seed.key, old.key, revised.key], build: { key: revised.key, targets } }) as any });
    assert.deepEqual(await retainedPaperBuild(connect, f.root, 'chapter-errors', 1), { key: revised.key, pdf: revised.pdf });
    assert.equal(await paperBuildPdf(connect, f.root, 'chapter-errors', 1, revised.key), revised.pdf);
    const pending = preparePaper(f.root, after, 'foreground', true, revised.key);
    await pending.done;
    assert.equal(pending.failure, null);
    assert.match(pending.errors?.join('\n') ?? '', /already defined/);
    const completed = { pass: null, key: pending.key, errors: pending.errors };
    assert.deepEqual(await nextPass(f.root, after, 0, 0, revised.key), completed);
    assert.deepEqual(await nextPaperPass(connect, f.root, 'chapter-errors', 1, 0, 0), completed, 'the fast-final path keeps the diagnostics');
    assert.deepEqual(await nextPaperPass(connect, f.root, 'chapter-errors', 1, 1, 0), completed, 'the normal completion path keeps the diagnostics');
    const full = await fullPaperPdf(connect, f.root, 'chapter-errors', 1, 'after');
    assert.equal(full, pending.pdf);
    assert.match(text(full), /Revised chapter A\.[\s\S]*Original chapter B\./);
    assert.deepEqual(await retainedPaperBuild(connect, f.root, 'chapter-errors', 1), { key: pending.key, pdf: full, errors: pending.errors });
    assert.equal(await retainedPaperPdf(connect, f.root, 'chapter-errors', 1), full);
    assert.equal(await paperBuildPdf(connect, f.root, 'chapter-errors', 1, pending.key!), full);

    const otherChapters = await builder.build(after, ['b'], seed);
    const missing = (error: unknown) => (error as { statusCode?: number }).statusCode === 404;
    for (const key of ['../result.json', '0'.repeat(32), seed.key, old.key, otherChapters.key]) {
      await assert.rejects(paperBuildPdf(connect, f.root, 'chapter-errors', 1, key), missing, 'only a full build of this revision or the round\'s exact chapter build is readable');
    }
    assert.equal(await paperBuildPdf(connect, f.root, 'chapter-errors', 1, old.key, 'before'), old.pdf);
    await assert.rejects(paperBuildPdf(connect, f.root, 'chapter-errors', 1, revised.key, 'before'), missing);

    fs.rmSync(full);
    await assert.rejects(paperBuildPdf(connect, f.root, 'chapter-errors', 1, pending.key!), missing, 'an immutable read cannot substitute a replacement PDF');
    for (let afterPass = 0; ;) {
      const next = await nextPass(f.root, after, afterPass, 60000, revised.key);
      if (next.pass === null) { assert.deepEqual(next, completed); break; }
      if (typeof next.pass === 'number') afterPass = next.pass;
    }
    assert.ok(fs.existsSync(full), 'completion rebuilds a PDF removed from the cache');

    // A whole-paper round adopts its published PDF without another compile.
    const published = await builder.build(after, ['full'], null, { date: { SOURCE_DATE_EPOCH: '1700000000', FORCE_SOURCE_DATE: '1' } });
    const adopted = async () => ({ get: async () => ({ before, after, build: { key: published.key, targets: ['full'] } }) as any });
    assert.deepEqual(await nextPaperPass(adopted, f.root, 'adopted-errors', 1, 0, 0), { pass: null, key: published.key, errors: published.errors });
    assert.equal(await fullPaperPdf(adopted, f.root, 'adopted-errors', 1, 'after'), published.pdf);
    assert.deepEqual(await retainedPaperBuild(adopted, f.root, 'adopted-errors', 1), { key: published.key, pdf: published.pdf, errors: published.errors });

    const fixed = f.commit({ 'a.tex': '\\chapter{A}\nRepaired chapter A.\n' });
    const repaired = await builder.build(fixed, ['full'], null, { date: { SOURCE_DATE_EPOCH: '1700000000', FORCE_SOURCE_DATE: '1' } });
    assert.equal(repaired.errors, undefined);
    const repair = async () => ({ get: async () => ({ before: after, after: fixed, builds: [published.key, repaired.key], build: { key: repaired.key, targets: ['full'] } }) as any });
    assert.deepEqual(await nextPaperPass(repair, f.root, 'repaired-errors', 2, 0, 0), { pass: null, key: repaired.key });
    assert.equal(await fullPaperPdf(repair, f.root, 'repaired-errors', 2, 'before'), published.pdf);
    assert.deepEqual(await nextPass(f.root, after, 0, 0, published.key), { pass: null, key: published.key, errors: published.errors }, 'the retained baseline keeps its own errors');
    assert.match(text(await fullPaperPdf(repair, f.root, 'repaired-errors', 2, 'after')), /Repaired chapter A\.[\s\S]*Original chapter B\./);
    assert.deepEqual(await retainedPaperBuild(repair, f.root, 'repaired-errors', 2), { key: repaired.key, pdf: repaired.pdf });
    assert.equal(await paperBuildPdf(repair, f.root, 'repaired-errors', 2, published.key, 'before'), published.pdf);
    await assert.rejects(paperBuildPdf(repair, f.root, 'repaired-errors', 2, published.key), missing);
  } finally { f.close(); }
});

test('a task\'s full paper compiles the root document the task was started on', { skip: !tex && 'needs latexmk and pdflatex', timeout: 180000 }, async () => {
  const { fullPaperPdf } = await import('../src/server/pdf.ts');
  // The paper compiles its thesis now; the task was started on the letter.
  const f = paper({ 'main.tex': document('Thesis.\n'), 'letter/response.tex': document('Letter.\n') });
  try {
    const rev = f.repo.rev('HEAD');
    const connect = async () => ({ get: async () => ({ before: rev, after: rev, document: 'letter/response.tex' }) as any });
    const pdf = await fullPaperPdf(connect, f.root, 'letter-task', 1, 'after');
    assert.equal(path.basename(pdf), 'response.pdf');
    // A round of a main file renamed since compiles as the current document, as the engine does.
    const renamed = async () => ({ get: async () => ({ before: rev, after: rev, document: 'letter/old.tex' }) as any });
    assert.equal(path.basename(await fullPaperPdf(renamed, f.root, 'renamed-task', 1, 'after')), 'main.pdf');
  } finally { f.close(); }
});

test('the full paper of a round that compiled the whole paper is that round\'s own PDF', { skip: process.platform === 'win32' && 'uses a POSIX shell script', timeout: 60000 }, async () => {
  const { nextPaperPass, fullPaperPdf } = await import('../src/server/pdf.ts');
  const f = paper({ 'main.tex': document('Text.\n') });
  const bin = path.join(f.base, 'bin'), calls = path.join(f.base, 'calls'), previousPath = process.env.PATH;
  try {
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'pdflatex'), '#!/bin/sh\necho "pdfTeX 3.14 (fake)"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'latexmk'), `#!/bin/sh\necho run >> "${calls}"\nmkdir -p build && echo pdf > build/main.pdf\n`, { mode: 0o755 });
    process.env.PATH = `${bin}${path.delimiter}${previousPath}`;
    const project = loadProject(f.root), rev = f.repo.rev('HEAD'), other = f.commit({ 'main.tex': document('Other.\n') });
    // A build the round published, with its own date, as the publisher leaves it.
    const publish = async (key: string, revision: string) => {
      const folder = path.join(project.state, 'cache/builds', key), pdf = path.join(folder, 'src/build/main.pdf');
      fs.mkdirSync(path.dirname(pdf), { recursive: true });
      fs.writeFileSync(pdf, '%PDF-1.4 round');
      fs.writeFileSync(path.join(folder, 'result.json'), JSON.stringify({ key, tree: await f.repo.treeIdAsync(revision, project.source_dir), targets: ['full'], root: path.join(folder, 'src'), cwd: path.join(folder, 'src'), pdf, seconds: 1, warnings: [] }));
      return pdf;
    };
    const round = (after: string, key: string) => async () => ({ get: async () => ({ before: after, after, build: { key, targets: ['full'] } }) as any });
    const published = await publish('d'.repeat(32), rev), whole = round(rev, 'd'.repeat(32));
    assert.deepEqual(await nextPaperPass(whole, f.root, 'p-task', 1, 0, 0), { pass: null, key: 'd'.repeat(32) }, 'the complete PDF is there at once');
    assert.equal(await fullPaperPdf(whole, f.root, 'p-task', 1, 'after'), published);
    const baseline = await publish('b'.repeat(32), other);
    const both = async () => ({ get: async () => ({ before: other, after: rev, builds: ['b'.repeat(32), 'd'.repeat(32)], build: { key: 'd'.repeat(32), targets: ['full'] } }) as any });
    assert.equal(await fullPaperPdf(both, f.root, 'p-task', 3, 'before'), baseline, 'the before side adopts its dated baseline PDF too');
    assert.ok(!fs.existsSync(calls), 'nothing compiled that version again');
    // A published build of another version, such as an empty round's
    // baseline, is not shown for this one.
    const different = f.commit({ 'main.tex': document('Different.\n') });
    const stray = round(different, 'e'.repeat(32));
    await publish('e'.repeat(32), rev);
    assert.notEqual(await fullPaperPdf(stray, f.root, 'p-task', 2, 'after'), published);
    assert.equal(fs.readFileSync(calls, 'utf8').trim().split('\n').length, 1);
  } finally { process.env.PATH = previousPath; f.close(); }
});

test('round PDFs keep their own builds when repaired settings change without changing either revision', async () => {
  const { fullPaperPdf, retainedPaperPdf, nextPaperPass } = await import('../src/server/pdf.ts');
  const f = paper({ 'main.tex': document('Before.\n') }), previousData = process.env.PAPILOT_DATA;
  process.env.PAPILOT_DATA = path.join(f.base, 'data');
  try {
    const before = f.repo.rev('HEAD'), after = f.commit({ 'main.tex': document('After.\n') }), project = loadProject(f.root);
    const publish = async (key: string, revision: string) => {
      const folder = path.join(project.state, 'cache/builds', key), pdf = path.join(folder, 'src/build/main.pdf');
      fs.mkdirSync(path.dirname(pdf), { recursive: true });
      fs.writeFileSync(pdf, `%PDF-1.4 ${key}`);
      fs.writeFileSync(path.join(folder, 'result.json'), JSON.stringify({ key, tree: await f.repo.treeIdAsync(revision, project.source_dir), targets: ['full'], root: path.join(folder, 'src'), cwd: path.join(folder, 'src'), pdf, seconds: 1, warnings: [] }));
      return pdf;
    };
    const keys = ['1', '2', '3', '4'].map(value => value.repeat(32));
    const first = [await publish(keys[0], before), await publish(keys[1], after)];
    const connect = async () => ({ get: async (route: string) => {
      const builds = route.endsWith('/1') ? keys.slice(0, 2) : keys.slice(2);
      return { before, after, builds, build: { key: builds[1], targets: ['full'] } } as any;
    } });
    assert.equal(await fullPaperPdf(connect, f.root, 'p-task', 1, 'before'), first[0]);
    assert.equal(await fullPaperPdf(connect, f.root, 'p-task', 1, 'after'), first[1]);
    saveBuildOverrides(f.root, { engine: 'xelatex' });
    const second = [await publish(keys[2], before), await publish(keys[3], after)];
    assert.equal(await fullPaperPdf(connect, f.root, 'p-task', 2, 'before'), second[0], 'the unchanged baseline uses the repaired build');
    assert.equal(await retainedPaperPdf(connect, f.root, 'p-task', 2), second[1], 'the retained reader uses the repaired build');
    assert.deepEqual(await nextPaperPass(connect, f.root, 'p-task', 2, 0, 0), { pass: null, key: keys[3] });
    assert.deepEqual(await Promise.all([1, 2, 1, 2].map(async round => [
      await fullPaperPdf(connect, f.root, 'p-task', round, 'before'),
      await fullPaperPdf(connect, f.root, 'p-task', round, 'after'),
    ])), [first, second, first, second], 'concurrent readers of old and new rounds retain their exact PDFs');
  } finally {
    if (previousData === undefined) delete process.env.PAPILOT_DATA; else process.env.PAPILOT_DATA = previousData;
    f.close();
  }
});

test('a repaired chapter round does not reuse the prior round\'s full paper or passes', { skip: !tex && 'needs latexmk and pdflatex', timeout: 180000 }, async () => {
  const { fullPaperPdf, retainedPaperPdf, nextPaperPass, paperPassPdf } = await import('../src/server/pdf.ts');
  const f = paper({ 'main.tex': document('Unused.\n'), 'src/main.tex': document('\\section{One}\\label{one}See page~\\pageref{two}.\n\\section{Two}\\label{two}Text.\n') });
  const previousData = process.env.PAPILOT_DATA, teX = slowTeX(f.base);
  process.env.PAPILOT_DATA = path.join(f.base, 'data');
  try {
    f.write({ '.git/papilot/settings.json': JSON.stringify({ main: 'src/main.tex', engine: 'pdflatex' }) });
    const rev = f.repo.rev('HEAD'), keys = ['5', '6'].map(value => value.repeat(32));
    const chapters = keys.map(key => {
      const folder = path.join(loadProject(f.root).state, 'cache/builds', key), pdf = path.join(folder, 'chapters.pdf');
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(pdf, `%PDF-1.4 ${key}`);
      fs.writeFileSync(path.join(folder, 'result.json'), JSON.stringify({ pdf }));
      return pdf;
    });
    const connect = async () => ({ get: async (route: string) => ({ before: rev, after: rev, build: { key: keys[route.endsWith('/1') ? 0 : 1], targets: ['one'] } }) as any });
    const original = await fullPaperPdf(connect, f.root, 'p-task', 1, 'after');
    saveBuildOverrides(f.root, { source_dir: '' });
    assert.equal(await retainedPaperPdf(connect, f.root, 'p-task', 2), chapters[1], 'the new chapter PDF precedes the newly requested full build');
    const shown: string[] = [];
    for (let after = 0; ;) {
      const next = await nextPaperPass(connect, f.root, 'p-task', 2, after, 60000);
      if (next.pass === null) break;
      if (typeof next.pass !== 'number') continue;
      shown.push(await paperPassPdf(connect, f.root, 'p-task', 2, next.pass));
      after = next.pass;
    }
    assert.equal(shown[0], chapters[1]);
    assert.ok(shown.length > 1, 'the repaired full build exposes its own intermediate passes');
    const repaired = await fullPaperPdf(connect, f.root, 'p-task', 2, 'after');
    assert.notEqual(repaired, original);
    assert.equal(await fullPaperPdf(connect, f.root, 'p-task', 1, 'after'), original);
    assert.ok(shown.every(pdf => fs.existsSync(pdf)));
  } finally {
    teX.restore();
    if (previousData === undefined) delete process.env.PAPILOT_DATA; else process.env.PAPILOT_DATA = previousData;
    f.close();
  }
});

test('a delivery preview is exactly what applying the task writes, with pending changes accepted', async () => {
  const disk = new Fixture(), app = disk.app();
  try {
    const task = app.tasks.create('preview', 'Review', [], ['paper'], true);
    disk.edit(task, METHOD, 'Method sentence 2.', 'First accepted sentence.');
    disk.edit(task, METHOD, 'Detail sentence 2.', 'Rejected sentence.');
    disk.edit(task, 'paper/main.tex', 'Intro sentence 2.', 'Pending introduction.');
    const round = fakeRound(app, task.name);
    // An independent hand edit in the manuscript is merged, as applying merges it.
    disk.write(METHOD, disk.read(METHOD).replace('Detail sentence 19.', 'A hand edit.'));
    const all = await app.delivery.preview(task.name);
    assert.match(all[METHOD].toString(), /First accepted sentence[\s\S]*Rejected sentence[\s\S]*A hand edit/);
    assert.match(all['paper/main.tex'].toString(), /Pending introduction/);
    const decide = (action: string, units: any[]) => app.review.decide(task.name, { id: crypto.randomUUID(), round: round.number, action, changes: units.map(unit => unit.id) });
    const rejected = round.units.find((unit: any) => unit.new_text.includes('Rejected'));
    await decide('reject', [rejected]);
    const preview = await app.delivery.preview(task.name);
    assert.doesNotMatch(preview[METHOD].toString(), /Rejected sentence/);
    await decide('accept', round.units.filter((unit: any) => unit !== rejected));
    assert.deepEqual(await app.delivery.preview(task.name), preview, 'accepting what was pending changes nothing');
    await app.delivery.deliver(task.name, 'workspace');
    for (const [file, data] of Object.entries(preview)) assert.equal(disk.read(file), (data as Buffer).toString());
  } finally { await disk.close(); }
});

// A pdflatex that takes a moment per pass, so a build can be watched while it runs.
function slowTeX(base: string) {
  const bin = path.join(base, 'bin'), real = findCommand('pdflatex')!, latexmk = findCommand('latexmk')!, runs = path.join(base, 'runs');
  fs.mkdirSync(bin, { recursive: true });
  const wrapper = (name: string, source: string) => {
    const script = path.join(bin, name + '.cjs'); fs.writeFileSync(script, source);
    if (process.platform === 'win32') fs.writeFileSync(path.join(bin, name + '.cmd'), `@echo off\r\n"${process.execPath}" "%~dp0\\${name}.cjs" %*\r\n`);
    else fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
    return script.split(path.sep).join('/');
  };
  const slow = wrapper('pdflatex', `const args=process.argv.slice(2);if(args[0]!=='--version'){require('fs').appendFileSync(${JSON.stringify(runs)},'run\\n');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,600);}const r=require('child_process').spawnSync(${JSON.stringify(real)},args,{stdio:'inherit'});process.exit(r.status??1);`);
  // -usepretex resets the compiler command. Override it afterwards and retain its %P preamble.
  const command = `-pdflatex="${process.execPath.split(path.sep).join('/')}" "${slow}" %O %P`;
  wrapper('latexmk', `const r=require('child_process').spawnSync(${JSON.stringify(latexmk)},[...process.argv.slice(2,-1),${JSON.stringify(command)},process.argv.at(-1)],{stdio:'inherit'});process.exit(r.status??1);`);
  const previous = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${previous}`;
  return { runs: () => fs.existsSync(runs) ? fs.readFileSync(runs, 'utf8').trim().split('\n').length : 0, restore: () => { process.env.PATH = previous; } };
}

test('the manuscript compiles what applying a task will write ahead of time, and shows each pass while it builds', { skip: !tex && 'needs latexmk and pdflatex', timeout: 180000 }, async t => {
  const { Manuscripts } = await import('../src/server/manuscript.ts');
  const f = paper({ 'main.tex': document('\\section{One}\\label{one}See page~\\pageref{two}.\n\\section{Two}\\label{two}Text.\n') });
  const teX = slowTeX(f.base);
  const manuscripts = new Manuscripts(), changes: string[] = [], refreshing = new Set<Promise<void>>();
  const refresh = manuscripts.refresh.bind(manuscripts);
  // A stale build schedules refresh before its next build is marked busy.
  // Track that snapshot too, so teardown cannot remove its working directory.
  manuscripts.refresh = (...args) => {
    const pending = refresh(...args); refreshing.add(pending);
    void pending.then(() => refreshing.delete(pending), () => refreshing.delete(pending));
    return pending;
  };
  try {
    manuscripts.on('change', id => changes.push(id));
    const settled = async (current = false) => {
      const deadline = performance.now() + 60000;
      let last;
      while (performance.now() < deadline) {
        const { build } = await manuscripts.state('paper', f.root); last = build;
        if (build.status === 'failed' || build.status === 'ready' && (!current || build.current)) return build;
        await new Promise(r => setTimeout(r, 50));
      }
      throw new Error(`The build did not finish: ${JSON.stringify(last)}`);
    };
    const first = await settled();
    assert.equal(first.status, 'ready', first.error);
    assert.ok(changes.length >= 2, 'the start and the end of a build are announced');
    // A task that is about to be applied: its files compile in the background.
    const applied = document('\\section{One}\\label{one}See page~\\pageref{two}, now revised.\n\\section{Two}\\label{two}Text.\n');
    await manuscripts.predict('paper', f.root, { 'main.tex': Buffer.from(applied) });
    const before = teX.runs();
    assert.ok(before > 0, 'the delayed compiler recorded real TeX passes');
    fs.writeFileSync(path.join(f.root, 'main.tex'), applied);
    await manuscripts.refresh('paper', f.root);
    const ready = await settled(true);
    assert.equal(ready.status, 'ready', ready.error);
    assert.ok(ready.current);
    assert.equal(teX.runs(), before, 'applying the task needed no TeX run: its build was already done');
    // An edit needing several passes keeps the last complete PDF while the
    // newer tree compiles; only the finished build replaces it.
    fs.writeFileSync(path.join(f.root, 'main.tex'), document('\\section{One}\\label{one}See page~\\pageref{three}.\n\\section{Two}\\label{two}Text.\n\\section{Three}\\label{three}More.\n'));
    await manuscripts.refresh('paper', f.root);
    let observedOld: string | undefined, observed = ready;
    const previewDeadline = performance.now() + 60000;
    while (!observedOld && performance.now() < previewDeadline) {
      const { build } = await manuscripts.state('paper', f.root); observed = build;
      if (build.status === 'building' && build.key === ready.key) observedOld = build.key;
      else if (build.status !== 'building') break;
      await new Promise(r => setTimeout(r, 25));
    }
    assert.equal(observedOld, ready.key, `the last complete PDF stays while compiling: ${JSON.stringify(observed)}`);
    assert.equal(observed.version, 'old');
    assert.ok(fs.existsSync(manuscripts.pdf('paper', ready.key!)));
    const done = await settled(true);
    assert.equal(done.status, 'ready', done.error);
    assert.notEqual(done.key, ready.key, 'the finished build replaces the old complete PDF');
    assert.equal(done.version, 'current');
    // An edit made while a build runs is compiled right after it, unasked.
    fs.writeFileSync(path.join(f.root, 'main.tex'), document('\\section{One}First edit.\n'));
    await manuscripts.refresh('paper', f.root);
    fs.writeFileSync(path.join(f.root, 'main.tex'), document('\\section{One}Second edit.\n'));
    await manuscripts.refresh('paper', f.root);
    const final = await settled(true);
    assert.equal(final.status, 'ready', final.error);
    assert.ok(final.current, `the second edit was compiled: ${JSON.stringify(final)}`);
  } finally {
    t.after(async () => {
      try {
        const deadline = performance.now() + 90000;
        while (manuscripts.busyForUpdate || refreshing.size) {
          if (performance.now() >= deadline) throw new Error(`Manuscript cleanup timed out; retained ${f.base}`);
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        await fs.promises.rm(f.base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } finally { teX.restore(); }
    });
  }
});

test('someone who starts waiting for a background build sees its passes from the latest one on', { skip: !tex && 'needs latexmk and pdflatex', timeout: 180000 }, async () => {
  const f = paper({ 'main.tex': document('\\section{One}\\label{one}See page~\\pageref{two}.\n\\section{Two}\\label{two}Text.\n') });
  const teX = slowTeX(f.base);
  try {
    const builder = new Builder(loadProject(f.root), f.repo), rev = f.repo.rev('HEAD');
    const background = builder.build(rev, ['full'], null, { priority: 'background' });
    // The waiter arrives once the first pass is over.
    for (let i = 0; i < 400 && teX.runs() < 2; i++) await new Promise(r => setTimeout(r, 25));
    const shown: number[] = [];
    const waited = await builder.build(rev, ['full'], null, { priority: 'foreground', pass: preview => { assert.ok(fs.existsSync(preview.pdf)); shown.push(preview.pass); } });
    const done = await background;
    assert.equal(waited.key, done.key);
    assert.ok(shown.length >= 1 && shown[0] === 1, `the pass before the waiter came is shown first: ${shown}`);
    const passes = teX.runs();
    assert.ok(shown.every(pass => pass < passes), 'the last pass is the result itself');
    // A background build nobody waited for keeps no passes.
    const alone = await builder.build(f.commit({ 'main.tex': document('\\section{One}\\label{one}See~\\pageref{two}.\n\\section{Two}\\label{two}Again.\n') }), ['full'], null, { priority: 'background' });
    assert.ok(!fs.existsSync(path.join(path.dirname(alone.root), 'passes')) || !fs.readdirSync(path.join(path.dirname(alone.root), 'passes')).length);
  } finally { teX.restore(); f.close(); }
});

test('the review engine creates tasks while it answers requests, and concurrent ones get their own names', async () => {
  const disk = new Fixture(), app = disk.app();
  try {
    const [a, b] = await Promise.all([app.tasks.createAsync(undefined, 'Same title', [], ['paper'], true), app.tasks.createAsync(undefined, 'Same title', [], ['paper'], true)]);
    assert.notEqual(a.name, b.name);
    assert.ok(fs.existsSync(a.worktree) && fs.existsSync(b.worktree));
    const sync = app.tasks.create('sync', 'Sync', [], ['paper'], true), treeOf = (rev: string) => disk.repo.text(['rev-parse', `${rev}^{tree}`]);
    assert.equal(treeOf(a.base), treeOf(sync.base), 'the same snapshot as a synchronous creation');
    assert.equal((await app.tasks.createAsync(a.name, 'Again', [], ['paper'], true)).name, a.name, 'the same request returns the open task');
    const named = app.tasks.createAsync('named', 'Named', [], ['paper'], true);
    await assert.rejects(app.tasks.createAsync('named', 'Named', [], ['paper'], true), /being created/);
    assert.equal((await named).name, 'named');
  } finally { await disk.close(); }
});

test('decisions and commits let the review engine answer meanwhile, and concurrent ones never interleave', async () => {
  const disk = new Fixture(), app = disk.app();
  try {
    const task = app.tasks.create('concurrent', 'Review', [], ['paper'], true);
    disk.edit(task, METHOD, 'Method sentence 2.', 'First accepted sentence.');
    disk.edit(task, METHOD, 'Detail sentence 2.', 'Second accepted sentence.');
    const round = fakeRound(app, task.name);
    // While a decision runs Git, other work gets turns.
    let turned = false;
    setImmediate(() => { turned = true; });
    const decisions = round.units.map((unit: any) => app.review.decide(task.name, { id: crypto.randomUUID(), round: round.number, action: 'accept', changes: [unit.id] }));
    await Promise.all(decisions);
    assert.ok(turned, 'the event loop turned during the decisions');
    // Both took effect: neither overwrote the other's accepted text.
    const accepted = disk.repo.blob(app.tasks.get(task.name).accepted, METHOD)!.toString();
    assert.match(accepted, /First accepted sentence[\s\S]*Second accepted sentence/);
    turned = false;
    setImmediate(() => { turned = true; });
    const [first, second] = await Promise.all([app.delivery.apply(task.name, false, 'commit', 'Both sentences'), app.delivery.apply(task.name, false, 'commit', 'Both sentences')]);
    assert.ok(turned, 'the event loop turned during the commit');
    assert.equal(first.delivery?.commit, second.delivery?.commit, 'the second request finds the first one done');
    assert.equal(disk.repo.text(['log', '-1', '--format=%s']), 'Both sentences');
    assert.equal(disk.repo.text(['rev-list', '--count', 'HEAD~1..HEAD']), '1');
  } finally { await disk.close(); }
});

test('a partial chapter round adopts its full baseline seed, refreshes repaired source-only rounds, and bounds adopted cache retention', { skip: process.platform === 'win32' && 'uses a POSIX shell script', timeout: 60000 }, async () => {
  const { fullPaperPdf, speculateRound, cancelSpeculativePapers } = await import('../src/server/pdf.ts');
  const f = paper({ 'main.tex': document('Base.\n') });
  const bin = path.join(f.base, 'bin'), calls = path.join(f.base, 'calls'), previousPath = process.env.PATH, previousData = process.env.PAPILOT_DATA;
  process.env.PAPILOT_DATA = path.join(f.base, 'data');
  const owner = {};
  try {
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'pdflatex'), '#!/bin/sh\necho "pdfTeX 3.14 (fake)"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'latexmk'), `#!/bin/sh\necho run >> "${calls}"\nmkdir -p build && printf '%%PDF-1.4\\n' > build/main.pdf\n`, { mode: 0o755 });
    process.env.PATH = `${bin}${path.delimiter}${previousPath}`;
    const project = loadProject(f.root), base = f.repo.rev('HEAD');
    const rev1 = f.commit({ 'main.tex': document('Round 1.\n') }), rev2 = f.commit({ 'main.tex': document('Round 2.\n') });
    const writeBuild = async (key: string, revision: string, label: string) => {
      const folder = path.join(project.state, 'cache/builds', key), pdf = path.join(folder, `src/build/${label}.pdf`);
      fs.mkdirSync(path.dirname(pdf), { recursive: true });
      fs.writeFileSync(pdf, `%PDF-1.4 ${label}`);
      fs.writeFileSync(path.join(folder, 'result.json'), JSON.stringify({ key, tree: await f.repo.treeIdAsync(revision, project.source_dir), targets: ['full'], root: path.join(folder, 'src'), cwd: path.join(folder, 'src'), pdf, seconds: 1, warnings: [] }));
      return pdf;
    };
    const seedKey = '1'.repeat(32), old1 = '2'.repeat(32), next1 = '3'.repeat(32), old2 = '4'.repeat(32), next2 = '5'.repeat(32);
    const seedPdf = await writeBuild(seedKey, base, 'seed');

    const connect = async () => ({ get: async (route: string) => (
      route.endsWith('/1')
        ? { before: base, after: rev1, builds: [seedKey, old1, next1], build: { key: next1, targets: ['ch1'] } }
        : { before: rev1, after: rev2, builds: [seedKey, old2, next2], build: { key: next2, targets: ['ch1'] } }
    ) as any });
    // Round 1's before matches the full baseline seed: zero TeX runs needed.
    assert.equal(await fullPaperPdf(connect, f.root, 'seed-task', 1, 'before'), seedPdf);
    assert.ok(!fs.existsSync(calls), 'adopting the baseline seed compiled nothing');
    // Round 2's before diverged from the seed after accepting Round 1: compiles once.
    const round2Before = await fullPaperPdf(connect, f.root, 'seed-task', 2, 'before');
    assert.notEqual(round2Before, seedPdf);
    assert.ok(fs.existsSync(round2Before));
    assert.equal(fs.readFileSync(calls, 'utf8').trim().split('\n').length, 1);

    // Same-round repair: a round initially published as sourceOnly is not cached
    // across publications; once repaired, speculation and foreground adopt it.
    const repairedOldKey = '6'.repeat(32), repairedNextKey = '7'.repeat(32);
    const repairedOldPdf = await writeBuild(repairedOldKey, base, 'repaired-old');
    const repairedNextPdf = await writeBuild(repairedNextKey, rev1, 'repaired-next');
    let repaired = false, fetches = 0;
    const repairConnect = async () => ({ get: async () => {
      fetches++;
      return (repaired
        ? { before: base, after: rev1, builds: [repairedOldKey, repairedNextKey], build: { key: repairedNextKey, targets: ['full'] } }
        : { before: base, after: rev1, sourceOnly: true, builds: [repairedNextKey], build: { key: repairedNextKey, targets: ['full'] } }) as any;
    } });
    await speculateRound(repairConnect, f.root, 'repair-same-round', 1, ['after', 'before'], owner);
    assert.equal(fetches, 1);
    assert.equal(fs.readFileSync(calls, 'utf8').trim().split('\n').length, 1, 'sourceOnly round starts no speculative compile');
    repaired = true;
    await speculateRound(repairConnect, f.root, 'repair-same-round', 1, ['after', 'before'], owner);
    assert.equal(fetches, 2, 'repaired round re-fetches metadata instead of keeping stale sourceOnly');
    assert.equal(await fullPaperPdf(repairConnect, f.root, 'repair-same-round', 1, 'before'), repairedOldPdf);
    assert.equal(await fullPaperPdf(repairConnect, f.root, 'repair-same-round', 1, 'after'), repairedNextPdf);
    assert.equal(fs.readFileSync(calls, 'utf8').trim().split('\n').length, 1, 'repaired round adopted both PDFs without recompiling');

    // Overlapping metadata responses: a late sourceOnly response must not evict
    // newer authoritative metadata stored by rememberRoundInfo(), including when
    // guarded by a superseded navigation generation.
    const { rememberRoundInfo, reserveRoundSpeculation } = await import('../src/server/pdf.ts');
    let resolveLate!: (value: unknown) => void;
    let lateFetches = 0;
    const lateConnect = async () => ({ get: async () => (
      lateFetches++ === 0
        ? new Promise(resolve => { resolveLate = resolve; })
        : { before: base, after: rev1, builds: [repairedOldKey, repairedNextKey], build: { key: repairedNextKey, targets: ['full'] } }
    ) as any });
    const pendingSpec = speculateRound(lateConnect, f.root, 'overlap-round', 1, ['before'], owner);
    while (!resolveLate) await new Promise(r => setTimeout(r, 5));
    const staleGen = reserveRoundSpeculation(f.root, ['before'], owner, 'overlap-round');
    const freshGen = reserveRoundSpeculation(f.root, ['before'], owner, 'overlap-round');
    rememberRoundInfo(f.root, 'overlap-round', 1, { before: base, after: rev1, builds: [repairedOldKey, repairedNextKey], build: { key: repairedNextKey, targets: ['full'] } }, owner, freshGen);
    // Late same-round sourceOnly GET carrying staleGen must be ignored.
    rememberRoundInfo(f.root, 'overlap-round', 1, { before: base, after: rev1, sourceOnly: true, builds: [repairedNextKey], build: { key: repairedNextKey, targets: ['full'] } }, owner, staleGen);
    resolveLate({ before: base, after: rev1, sourceOnly: true, builds: [repairedNextKey], build: { key: repairedNextKey, targets: ['full'] } });
    await pendingSpec;
    assert.equal(await fullPaperPdf(lateConnect, f.root, 'overlap-round', 1, 'before'), repairedOldPdf);
    assert.equal(lateFetches, 1, 'authoritative round metadata survived late sourceOnly responses');

    // Adopted PDFs obey the 32-entry retention cap.
    const keyOf = (n: number) => n.toString(16).padStart(32, '0');
    const firstKey = keyOf(100);
    const firstPdf = await writeBuild(firstKey, base, 'adopt-100');
    const firstConnect = async () => ({ get: async () => ({ before: base, after: rev1, builds: [firstKey, keyOf(101)], build: { key: keyOf(101), targets: ['full'] } }) as any });
    assert.equal(await fullPaperPdf(firstConnect, f.root, 'lru-first', 1, 'before'), firstPdf);
    for (let i = 0; i < 34; i++) {
      const k = keyOf(200 + i * 2), n = keyOf(201 + i * 2);
      await writeBuild(k, base, `adopt-${200 + i * 2}`);
      const c = async () => ({ get: async () => ({ before: base, after: rev1, builds: [k, n], build: { key: n, targets: ['full'] } }) as any });
      await fullPaperPdf(c, f.root, `lru-${i}`, 1, 'before');
    }
    // Replace build 100's result.json target: if it was evicted from `papers`,
    // reading it again re-adopts the updated PDF path instead of returning stale firstPdf.
    const updatedFirstPdf = await writeBuild(firstKey, base, 'adopt-100-updated');
    assert.equal(await fullPaperPdf(firstConnect, f.root, 'lru-first', 1, 'before'), updatedFirstPdf);
  } finally {
    cancelSpeculativePapers(owner, true);
    process.env.PATH = previousPath;
    if (previousData === undefined) delete process.env.PAPILOT_DATA; else process.env.PAPILOT_DATA = previousData;
    f.close();
  }
});

test('speculative round PDFs handle supersession, A->B->A, multi-owner sharing, pinning, no-retry promotion, and concurrency caps', { skip: process.platform === 'win32' && 'uses a POSIX shell script', timeout: 60000 }, async () => {
  const { speculateRound, speculateRoundPapers, reserveRoundSpeculation, releaseRoundSpeculation, cancelSpeculativePapers, cancelTaskSpeculations, cancelProjectSpeculations, fullPaperPdf, nextPass, setSpeculativeConcurrency } = await import('../src/server/pdf.ts');
  const f = paper({ 'main.tex': document('V0.\n') });
  const bin = path.join(f.base, 'bin'), calls = path.join(f.base, 'calls'), activeLog = path.join(f.base, 'active'), peakFile = path.join(f.base, 'peak'), startedDir = path.join(f.base, 'started'), gateDir = path.join(f.base, 'gates'), failOnceFlag = path.join(f.base, 'fail-once'), previousPath = process.env.PATH, previousData = process.env.PAPILOT_DATA;
  process.env.PAPILOT_DATA = path.join(f.base, 'data');
  const owner = {}, owner2 = {};
  try {
    fs.mkdirSync(bin);
    fs.mkdirSync(startedDir);
    fs.mkdirSync(gateDir);
    fs.writeFileSync(path.join(bin, 'pdflatex'), '#!/bin/sh\necho "pdfTeX 3.14 (fake)"\n', { mode: 0o755 });
    // Fake latexmk tags each run by the document body (V0..V12), waits on its per-tag gate,
    // tracks concurrent runs, and writes the tag into the PDF.
    fs.writeFileSync(path.join(bin, 'latexmk'), `#!/bin/sh
tag=$(sed -n 's/.*\\(V[0-9][0-9]*\\).*/\\1/p' main.tex | head -n 1)
echo "$tag" >> "${calls}"
mkdir -p "${activeLog}"
touch "${activeLog}/$$"
count=$(ls -1 "${activeLog}" | wc -l | tr -d ' ')
prev=$(cat "${peakFile}" 2>/dev/null || echo 0)
if [ "$count" -gt "$prev" ]; then echo "$count" > "${peakFile}"; fi
cleanup() { rm -f "${activeLog}/$$"; }
trap cleanup EXIT
touch "${startedDir}/$tag"
while [ ! -f "${gateDir}/$tag" ] && [ ! -f "${gateDir}/all" ]; do sleep 0.02; done
if [ -f "${failOnceFlag}-term-$tag" ]; then
  rm -f "${failOnceFlag}-term-$tag"
  trap - EXIT
  rm -f "${activeLog}/$$"
  kill -TERM $$
fi
if [ -f "${failOnceFlag}-$tag" ]; then
  rm -f "${failOnceFlag}-$tag"
  echo "! Undefined control sequence." >&2
  exit 1
fi
mkdir -p build && printf '%%PDF-1.4 %s\\n' "$tag" > build/main.pdf
`, { mode: 0o755 });
    process.env.PATH = `${bin}${path.delimiter}${previousPath}`;
    const v0 = f.repo.rev('HEAD');
    const v1 = f.commit({ 'main.tex': document('V1.\n') });
    const v2 = f.commit({ 'main.tex': document('V2.\n') });
    const v3 = f.commit({ 'main.tex': document('V3.\n') });
    const v4 = f.commit({ 'main.tex': document('V4.\n') });
    const v5 = f.commit({ 'main.tex': document('V5.\n') });
    const runs = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean) : []);
    const waitStarted = async (tag: string) => {
      const file = path.join(startedDir, tag);
      for (let i = 0; i < 1200 && !fs.existsSync(file); i++) await new Promise(r => setTimeout(r, 25));
      assert.ok(fs.existsSync(file), `timed out waiting for ${tag} to start`);
    };
    const openGate = (tag: string) => fs.writeFileSync(path.join(gateDir, tag), '');
    const roundOf = (before: string, after: string, id: string) => ({
      before, after, builds: ['0'.repeat(32), id.repeat(32), 'f'.repeat(32)], build: { key: 'f'.repeat(32), targets: ['ch1'] },
    });

    // Pending, source-only, and identical-revision rounds do not start compilation.
    await speculateRoundPapers(f.root, { before: v0, after: v1, rendering: 'pending' }, ['before'], owner);
    await speculateRoundPapers(f.root, { before: v0, after: v1, sourceOnly: true }, ['before'], owner);
    await speculateRoundPapers(f.root, { before: v0, after: v1, markdown: true }, ['before'], owner);
    await speculateRoundPapers(f.root, { before: v0, after: v0 }, ['before'], owner);
    assert.deepEqual(runs(), []);

    // 1. Real supersession (A -> B): starting B cancels unpinned A and finishes B.
    const r0 = roundOf(v0, v1, '1'), r1 = roundOf(v1, v2, '2');
    const specA = speculateRoundPapers(f.root, r0, ['before'], owner);
    await waitStarted('V0');
    const specB = speculateRoundPapers(f.root, r1, ['before'], owner);
    await waitStarted('V1');
    openGate('V1');
    await Promise.all([specA, specB]);
    assert.deepEqual(runs(), ['V0', 'V1']);

    // 2. Rapid A -> B -> A navigation keeps A running instead of cancelling it.
    const r2 = roundOf(v2, v3, '3'), r3 = roundOf(v3, v4, '4');
    const navA1 = speculateRoundPapers(f.root, r2, ['before'], owner);
    await waitStarted('V2');
    // Immediately replace with B, then jump straight back to A before B finishes.
    const navB = speculateRoundPapers(f.root, r3, ['before'], owner);
    const navA2 = speculateRoundPapers(f.root, r2, ['before'], owner);
    openGate('V2');
    await Promise.all([navA1, navB, navA2]);
    // V2 was only compiled once and completed cleanly.
    const v2Connect = async () => ({ get: async () => r2 as any });
    const v2Pdf = await fullPaperPdf(v2Connect, f.root, 'nav-task', 1, 'before');
    assert.match(fs.readFileSync(v2Pdf, 'utf8'), /%PDF-1\.4 V2/);
    assert.equal(runs().filter(r => r === 'V2').length, 1, 'A->B->A kept the original A build alive');

    // 3. Multi-owner sharing + deterministic pinning + foreground immediately after abort.
    const r4 = roundOf(v4, v5, '5');
    fs.rmSync(path.join(startedDir, 'V4'), { force: true });
    const share1 = speculateRoundPapers(f.root, r4, ['before'], owner);
    await waitStarted('V4');
    const share2 = speculateRoundPapers(f.root, r4, ['before'], owner2);
    // Cancel owner1: owner2 still holds interest, so V4 stays alive.
    cancelSpeculativePapers(owner);
    let roundRead!: () => void;
    const roundReady = new Promise<void>(resolve => { roundRead = resolve; });
    const v4Connect = async () => ({ get: async () => { roundRead(); return r4 as any; } });
    const fgV4 = fullPaperPdf(v4Connect, f.root, 'pin-task', 1, 'before');
    await roundReady;
    // Wait one microtask turn past adopt() so ready() has synchronously pinned V4.
    await new Promise(resolve => setImmediate(resolve));
    cancelSpeculativePapers(owner2);
    openGate('V4');
    const [v4Pdf] = await Promise.all([fgV4, share1, share2]);
    assert.match(fs.readFileSync(v4Pdf, 'utf8'), /%PDF-1\.4 V4/);
    assert.equal(runs().filter(r => r === 'V4').length, 1, 'multi-owner sharing and foreground pinning avoided restarting V4');

    // 4. Foreground promotion (including pass following) of a failing speculative
    //    build never spawns an ignored second retry; deterministic BuildError
    //    suppresses repeat speculation until a foreground build recovers.
    const rFail = roundOf(v5, v0, '6');
    fs.writeFileSync(`${failOnceFlag}-V5`, '');
    const specFail = speculateRoundPapers(f.root, rFail, ['before'], owner);
    await waitStarted('V5');
    const fgFollow = nextPass(f.root, v5, 0, 10000, '6'.repeat(32));
    openGate('V5');
    await assert.rejects(fgFollow, err => err instanceof Error && err.name === 'BuildError');
    await specFail;
    assert.equal(runs().filter(r => r === 'V5').length, 1, 'promoting a failing speculative build with follow must not trigger an ignored second attempt');
    // Repeat speculation for the same deterministic BuildError is suppressed.
    await speculateRoundPapers(f.root, rFail, ['before'], owner);
    assert.equal(runs().filter(r => r === 'V5').length, 1, 'deterministic BuildError suppresses immediate repeat speculation');
    // Subsequent foreground retry succeeds and clears failure suppression.
    const failConnect = async () => ({ get: async () => rFail as any });
    const recoveredPdf = await fullPaperPdf(failConnect, f.root, 'fail-task', 1, 'before');
    assert.match(fs.readFileSync(recoveredPdf, 'utf8'), /%PDF-1\.4 V5/);
    assert.equal(runs().filter(r => r === 'V5').length, 2);
    // Once pruned from disk, speculation is allowed again because recovery cleared suppression.
    fs.rmSync(recoveredPdf);
    await speculateRoundPapers(f.root, rFail, ['before'], owner);
    assert.equal(runs().filter(r => r === 'V5').length, 3, 'successful recovery cleared failure suppression');

    // 5. Non-preemptive concurrency cap (Windows limit = 1):
    //    - speculating both sides runs at most 1 speculative compile at a time;
    //    - foreground bypasses the cap;
    //    - two owners queued for the same key share interest without duplicating runs or retrying failures;
    //    - superseding while at cap cancels the running build without deadlocking.
    const v6 = f.commit({ 'main.tex': document('V6.\n') });
    const v7 = f.commit({ 'main.tex': document('V7.\n') });
    const v8 = f.commit({ 'main.tex': document('V8.\n') });
    const v9 = f.commit({ 'main.tex': document('V9.\n') });
    const v10 = f.commit({ 'main.tex': document('V10.\n') });
    const v11 = f.commit({ 'main.tex': document('V11.\n') });
    const v12 = f.commit({ 'main.tex': document('V12.\n') });
    fs.rmSync(peakFile, { force: true });
    setSpeculativeConcurrency(1);
    const capRound = roundOf(v6, v7, '7');
    const capRun = speculateRoundPapers(f.root, capRound, ['after', 'before'], owner);
    // 'after' (V7) starts first; 'before' (V6) waits behind the concurrency=1 semaphore.
    await waitStarted('V7');
    await new Promise(r => setTimeout(r, 80));
    assert.ok(!fs.existsSync(path.join(startedDir, 'V6')), 'second speculative side waits under non-preemptive concurrency cap');
    // Meanwhile, an unrelated foreground build (V8) is NOT blocked by the speculative cap.
    const fgConnect = async () => ({ get: async () => roundOf(v8, v0, '8') as any });
    const fgV8 = fullPaperPdf(fgConnect, f.root, 'fg-during-cap', 1, 'before');
    await waitStarted('V8');
    openGate('V8');
    assert.match(fs.readFileSync(await fgV8, 'utf8'), /%PDF-1\.4 V8/);
    // Two owners queue for the same PDF (V9) while V7 holds the single slot;
    // cancelling owner2 while queued leaves owner3's shared build intact (1 run total).
    const owner3 = {}, r9 = roundOf(v9, v0, '9');
    const q1 = speculateRoundPapers(f.root, r9, ['before'], owner2);
    const q2 = speculateRoundPapers(f.root, r9, ['before'], owner3);
    cancelSpeculativePapers(owner2);
    openGate('V7');
    await waitStarted('V6');
    openGate('V6');
    await capRun;
    await waitStarted('V9');
    openGate('V9');
    await Promise.all([q1, q2]);
    assert.equal(runs().filter(r => r === 'V9').length, 1, 'queued multi-owner speculation shared one build without restarting');

    // Superseding at capacity=1 cancels V10 (whose gate is never opened) and runs V11 without deadlocking.
    const r10 = roundOf(v10, v0, 'a'), r11 = roundOf(v11, v0, 'b');
    const stuckAtCap = speculateRoundPapers(f.root, r10, ['before'], owner);
    await waitStarted('V10');
    const supersedeAtCap = speculateRoundPapers(f.root, r11, ['before'], owner);
    await waitStarted('V11');
    openGate('V11');
    await Promise.all([stuckAtCap, supersedeAtCap]);
    assert.equal(runs().filter(r => r === 'V11').length, 1, 'superseding at concurrency=1 freed the slot and completed');

    // 6. Queued speculation under concurrency=1 does not retry a foreground build
    //    that failed while the speculative request was waiting for capacity.
    const v13 = f.commit({ 'main.tex': document('V13.\n') });
    const v14 = f.commit({ 'main.tex': document('V14.\n') });
    const rQueueFail = roundOf(v14, v13, 'd');
    fs.writeFileSync(`${failOnceFlag}-V14`, '');
    const queuedBoth = speculateRoundPapers(f.root, rQueueFail, ['after', 'before'], owner);
    await waitStarted('V13');
    // While V14 is queued behind V13, foreground runs V14 and fails deterministically.
    const fgQueueFailConnect = async () => ({ get: async () => rQueueFail as any });
    const fgV14 = fullPaperPdf(fgQueueFailConnect, f.root, 'queued-fg-fail', 1, 'before');
    await waitStarted('V14');
    openGate('V14');
    await assert.rejects(fgV14, err => err instanceof Error && err.name === 'BuildError' && (err as { transient?: boolean }).transient === false);
    // Releasing V13 frees the slot; queued V14 must NOT start a second compile.
    openGate('V13');
    await queuedBoth;
    assert.equal(runs().filter(r => r === 'V14').length, 1, 'queued speculation did not retry a build that just failed in foreground');

    // Signal-terminated compiler (SIGTERM -> failed (null)) is classified as transient.
    const v15 = f.commit({ 'main.tex': document('V15.\n') });
    const rTerm = roundOf(v15, v0, 'e');
    fs.writeFileSync(`${failOnceFlag}-term-V15`, '');
    openGate('V15');
    await assert.rejects(
      fullPaperPdf(async () => ({ get: async () => rTerm as any }), f.root, 'sigterm-task', 1, 'before'),
      err => err instanceof Error && err.name === 'BuildError' && (err as { transient?: boolean }).transient === true,
      'signal-terminated compiler must be classified as transient',
    );

    // 7. Delayed publication metadata cannot supersede newer navigation of the same task.
    let resolveDelayed!: (value: unknown) => void;
    const delayedConnect = async () => ({ get: async () => new Promise(resolve => { resolveDelayed = resolve; }) as any });
    const stalePub = speculateRound(delayedConnect, f.root, 'delayed-pub', 1, ['before'], owner);
    while (!resolveDelayed) await new Promise(r => setTimeout(r, 5));
    const r12 = roundOf(v12, v0, 'c');
    const newerNav = speculateRoundPapers(f.root, r12, ['before'], owner, undefined, { task: 'delayed-pub' });
    await waitStarted('V12');
    // Stale publication resolves now with V10: must be discarded without aborting V12.
    resolveDelayed(r10);
    await stalePub;
    openGate('V12');
    await newerNav;
    assert.equal(runs().filter(r => r === 'V10').length, 1, 'late publication metadata was discarded and did not restart V10');
    assert.equal(runs().filter(r => r === 'V12').length, 1, 'newer navigation V12 completed undisturbed');

    // 8. Parallel distinct tasks in the same project never cancel each other;
    //    they queue cleanly, an urgent navigation jumps ahead of un-opened queued
    //    tasks, and cancelTaskSpeculations() only cancels its own task.
    const v16 = f.commit({ 'main.tex': document('V16.\n') });
    const v17 = f.commit({ 'main.tex': document('V17.\n') });
    const v18 = f.commit({ 'main.tex': document('V18.\n') });
    const v19 = f.commit({ 'main.tex': document('V19.\n') });
    const r16 = roundOf(v16, v0, '1'), r17 = roundOf(v17, v0, '2'), r18 = roundOf(v18, v0, '3'), r19 = roundOf(v19, v0, '4');
    // At concurrency=1: task-a starts V16, task-b queues V17, task-c queues V18,
    // then urgent task-d queues V19 at the front; cancelling task-c drops only V18.
    const tA = speculateRoundPapers(f.root, r16, ['before'], owner, undefined, { task: 'task-a' });
    await waitStarted('V16');
    const tB = speculateRoundPapers(f.root, r17, ['before'], owner, undefined, { task: 'task-b' });
    const tC = speculateRoundPapers(f.root, r18, ['before'], owner, undefined, { task: 'task-c' });
    const tD = speculateRoundPapers(f.root, r19, ['before'], owner, undefined, { task: 'task-d', urgent: true });
    // Let tB, tC, tD finish adopt() and queue behind V16.
    await new Promise(r => setTimeout(r, 80));
    cancelTaskSpeculations(owner, f.root, 'task-c');
    // V16 was NOT cancelled by task-b/c/d; release V16 -> urgent V19 runs BEFORE V17, and V18 never runs.
    openGate('V16');
    await waitStarted('V19');
    assert.ok(!fs.existsSync(path.join(startedDir, 'V17')), 'urgent task-d jumped ahead of queued background task-b');
    openGate('V19');
    await waitStarted('V17');
    openGate('V17');
    await Promise.all([tA, tB, tC, tD]);
    assert.equal(runs().filter(r => r === 'V16').length, 1);
    assert.equal(runs().filter(r => r === 'V19').length, 1);
    assert.equal(runs().filter(r => r === 'V17').length, 1);
    assert.equal(runs().filter(r => r === 'V18').length, 0, 'cancelled task-c never compiled while sibling tasks finished');
    // All three surviving tasks are cached for instant fullPaperPdf reads.
    assert.match(fs.readFileSync(await fullPaperPdf(async () => ({ get: async () => r16 as any }), f.root, 'task-a', 1, 'before'), 'utf8'), /%PDF-1\.4 V16/);
    assert.match(fs.readFileSync(await fullPaperPdf(async () => ({ get: async () => r17 as any }), f.root, 'task-b', 1, 'before'), 'utf8'), /%PDF-1\.4 V17/);
    assert.match(fs.readFileSync(await fullPaperPdf(async () => ({ get: async () => r19 as any }), f.root, 'task-d', 1, 'before'), 'utf8'), /%PDF-1\.4 V19/);

    // 9. Urgent promotion works both for an already-queued speculation and for
    //    one whose `adopt()` check is still pending.
    const v20 = f.commit({ 'main.tex': document('V20.\n') });
    const v21 = f.commit({ 'main.tex': document('V21.\n') });
    const v22 = f.commit({ 'main.tex': document('V22.\n') });
    const v23 = f.commit({ 'main.tex': document('V23.\n') });
    const r20 = roundOf(v20, v0, '1'), r21 = roundOf(v21, v0, '2'), r22 = roundOf(v22, v0, '3'), r23 = roundOf(v23, v0, '4');
    const hold20 = speculateRoundPapers(f.root, r20, ['before'], owner, undefined, { task: 'promo-hold' });
    await waitStarted('V20');
    const norm21 = speculateRoundPapers(f.root, r21, ['before'], owner, undefined, { task: 'promo-norm' });
    const queued22 = speculateRoundPapers(f.root, r22, ['before'], owner, undefined, { task: 'promo-queued' });
    // Let norm21 and queued22 finish adopt() and enter normalWaiters behind V20.
    await new Promise(r => setTimeout(r, 80));
    // Promote the already-queued V22 to urgent (awaits completion instead of resolving early).
    let promo22Settled = false;
    const promo22 = speculateRoundPapers(f.root, r22, ['before'], owner, undefined, { task: 'promo-queued', urgent: true }).then(res => { promo22Settled = true; return res; });
    // Start V23 normally (with builds[] so it awaits async adopt()) and IMMEDIATELY
    // promote it synchronously while adopt() is still in flight; make V23 fail transiently
    // (SIGTERM) to verify same-key promotion propagates delayed failure instead of reporting done.
    fs.writeFileSync(`${failOnceFlag}-term-V23`, '');
    const adopt23 = speculateRoundPapers(f.root, r23, ['before'], owner, undefined, { task: 'promo-adopt' });
    const promo23 = speculateRoundPapers(f.root, r23, ['before'], owner, undefined, { task: 'promo-adopt', urgent: true });
    // Wait for V23's adopt() to complete and queue in navigation queue.
    await new Promise(r => setTimeout(r, 80));
    assert.equal(promo22Settled, false, 'same-key promotion waits for compilation to finish');
    openGate('V20');
    await waitStarted('V22');
    assert.ok(!fs.existsSync(path.join(startedDir, 'V21')), 'promoted queued V22 ran before normal V21');
    openGate('V22');
    await waitStarted('V23');
    assert.ok(!fs.existsSync(path.join(startedDir, 'V21')), 'promoted adopting V23 ran before normal V21');
    openGate('V23');
    await waitStarted('V21');
    openGate('V21');
    const [, , , promo22Res, , promo23Res] = await Promise.all([hold20, norm21, queued22, promo22, adopt23, promo23]);
    assert.deepEqual(promo22Res, { yielded: false, failed: false });
    assert.deepEqual(promo23Res, { yielded: false, failed: true }, 'same-key promotion propagated delayed transient failure');

    // 10. Multiple urgent waiters preserve strict FIFO order (no reversal).
    const v24 = f.commit({ 'main.tex': document('V24.\n') });
    const v25 = f.commit({ 'main.tex': document('V25.\n') });
    const v26 = f.commit({ 'main.tex': document('V26.\n') });
    const v27 = f.commit({ 'main.tex': document('V27.\n') });
    const v28 = f.commit({ 'main.tex': document('V28.\n') });
    // Omit builds[] so adopt() resolves synchronously on the microtask queue,
    // ensuring deterministic enqueue order U1 -> U2 -> U3 -> U4.
    const plainRound = (before: string, after: string) => ({ before, after, build: { key: 'a'.repeat(32), targets: ['ch1'] } });
    const hold24 = speculateRoundPapers(f.root, plainRound(v24, v0), ['before'], owner, undefined, { task: 'fifo-0' });
    await waitStarted('V24');
    const u1 = speculateRoundPapers(f.root, plainRound(v25, v0), ['before'], owner, undefined, { task: 'fifo-1', urgent: true });
    await new Promise(r => setTimeout(r, 10));
    const u2 = speculateRoundPapers(f.root, plainRound(v26, v0), ['before'], owner, undefined, { task: 'fifo-2', urgent: true });
    await new Promise(r => setTimeout(r, 10));
    const u3 = speculateRoundPapers(f.root, plainRound(v27, v0), ['before'], owner, undefined, { task: 'fifo-3', urgent: true });
    await new Promise(r => setTimeout(r, 10));
    const u4 = speculateRoundPapers(f.root, plainRound(v28, v0), ['before'], owner, undefined, { task: 'fifo-4', urgent: true });
    await new Promise(r => setTimeout(r, 10));
    const fifoOrder: string[] = [];
    openGate('V24');
    for (const tag of ['V25', 'V26', 'V27', 'V28']) {
      // Wait for whichever of V25..V28 starts next, then record and release it.
      let started: string | undefined;
      for (let i = 0; i < 400 && !started; i++) {
        started = ['V25', 'V26', 'V27', 'V28'].find(t => !fifoOrder.includes(t) && fs.existsSync(path.join(startedDir, t)));
        if (!started) await new Promise(r => setTimeout(r, 10));
      }
      assert.equal(started, tag, `expected ${tag} next in urgent FIFO order, got ${started}`);
      fifoOrder.push(started!);
      openGate(started!);
    }
    await Promise.all([hold24, u1, u2, u3, u4]);
    assert.deepEqual(fifoOrder, ['V25', 'V26', 'V27', 'V28']);

    // 11. `ifIdle: true` warm-up yields per-side to pending navigation
    //     reservations and running navigation builds (warming the un-conflicting
    //     other side while reporting `'busy'`), and resumes once idle again.
    const v29 = f.commit({ 'main.tex': document('V29.\n') });
    const v30 = f.commit({ 'main.tex': document('V30.\n') });
    const v36 = f.commit({ 'main.tex': document('V36.\n') });
    const r29 = plainRound(v29, v0), r30 = plainRound(v30, v36);
    let warmConnectCalls = 0;
    const warmConnect = async () => { warmConnectCalls++; return { get: async () => r30 as any }; };
    // (a) Conflicting side yields without calling connect; requesting both sides
    //     warms only the non-conflicting `after` side (V36) and returns 'busy'.
    const navGens = reserveRoundSpeculation(f.root, ['before'], owner, 'idle-task');
    assert.equal(await speculateRound(warmConnect, f.root, 'idle-task', 2, ['before'], owner, { ifIdle: true, priority: 'warmup' }), 'busy');
    assert.equal(warmConnectCalls, 0, 'ifIdle warm-up yielded to pending navigation reservation on same side');
    openGate('V36');
    assert.equal(await speculateRound(warmConnect, f.root, 'idle-task', 2, ['after', 'before'], owner, { ifIdle: true, priority: 'warmup' }), 'busy');
    assert.equal(warmConnectCalls, 1, 'ifIdle warm-up still warmed non-conflicting after side');
    assert.equal(runs().filter(r => r === 'V36').length, 1);
    assert.equal(runs().filter(r => r === 'V30').length, 0, 'conflicting before side did not start');
    // (b) Navigation resolves and starts V29; releasing reservation leaves active slot;
    //     ifIdle warm-up still yields on `before` and never aborts V29.
    const navRun = speculateRoundPapers(f.root, r29, ['before'], owner, navGens, { task: 'idle-task', priority: 'navigation' });
    releaseRoundSpeculation(f.root, navGens, owner, 'idle-task');
    await waitStarted('V29');
    assert.equal(await speculateRound(warmConnect, f.root, 'idle-task', 2, ['before'], owner, { ifIdle: true, priority: 'warmup' }), 'busy');
    assert.equal(warmConnectCalls, 1, 'ifIdle warm-up yielded to running navigation build');
    openGate('V29');
    await navRun;
    assert.equal(runs().filter(r => r === 'V29').length, 1);
    // (c) Once idle again, ifIdle warm-up reuses cached round metadata, compiles V30, and returns 'done'.
    openGate('V30');
    assert.equal(await speculateRound(warmConnect, f.root, 'idle-task', 2, ['before'], owner, { ifIdle: true, priority: 'warmup' }), 'done');
    assert.equal(warmConnectCalls, 1, 'ifIdle warm-up reused cached round metadata without a redundant fetch');
    assert.equal(runs().filter(r => r === 'V30').length, 1);

    // 12. cancelProjectSpeculations() cancels running builds and pending
    //     reservations for the target root without affecting sibling projects.
    const f2 = paper({ 'main.tex': document('V0.\n') });
    try {
      const v31 = f.commit({ 'main.tex': document('V31.\n') });
      const v32 = f2.commit({ 'main.tex': document('V32.\n') });
      const r31 = plainRound(v31, v0), r32 = plainRound(v32, v0);
      setSpeculativeConcurrency(2);
      const pendingProjGens = reserveRoundSpeculation(f.root, ['before'], owner, 'proj-pending');
      const proj1Run = speculateRoundPapers(f.root, r31, ['before'], owner, undefined, { task: 'proj-running' });
      const proj2Run = speculateRoundPapers(f2.root, r32, ['before'], owner, undefined, { task: 'proj2-running' });
      await waitStarted('V31');
      await waitStarted('V32');
      cancelProjectSpeculations(owner, f.root);
      // Pending reservation for f.root is invalidated and does not start.
      await speculateRoundPapers(f.root, r31, ['before'], owner, pendingProjGens, { task: 'proj-pending' });
      // proj1Run settles without opening V31's gate because it was aborted.
      await proj1Run;
      // Sibling project f2 finishes normally when its gate opens.
      openGate('V32');
      await proj2Run;
      assert.equal(runs().filter(r => r === 'V32').length, 1, 'sibling project build completed undisturbed');
    } finally {
      f2.close();
    }

    // 13. Cancelling a task while a replacement is still in `adopt()` synchronously
    //     propagates cancellation to its queued predecessor too.
    const v33 = f.commit({ 'main.tex': document('V33.\n') });
    const v34 = f.commit({ 'main.tex': document('V34.\n') });
    const v35 = f.commit({ 'main.tex': document('V35.\n') });
    setSpeculativeConcurrency(1);
    const hold33 = speculateRoundPapers(f.root, plainRound(v33, v0), ['before'], owner, undefined, { task: 'chain-hold' });
    await waitStarted('V33');
    const queued34 = speculateRoundPapers(f.root, plainRound(v34, v0), ['before'], owner, undefined, { task: 'chain-task' });
    await new Promise(r => setTimeout(r, 30));
    // Replacement V35 uses builds[] so it awaits async adopt(); cancel immediately
    // BEFORE adopt() finishes and release V33 so queued V34 would start if not aborted.
    const adopting35 = speculateRoundPapers(f.root, roundOf(v35, v0, '5'), ['before'], owner, undefined, { task: 'chain-task' });
    cancelTaskSpeculations(owner, f.root, 'chain-task');
    assert.equal(
      await Promise.race([queued34.then(() => 34), adopting35.then(() => 35)]),
      34,
      'queued predecessor should settle before slow adoption',
    );
    openGate('V33');
    await Promise.all([hold33, queued34, adopting35]);
    assert.equal(runs().filter(r => r === 'V34').length, 0, 'queued predecessor V34 was aborted synchronously through replacement V35');
    assert.equal(runs().filter(r => r === 'V35').length, 0, 'adopting replacement V35 was aborted');

    // 14. Live reservations are never evicted by unrelated concurrent reservations.
    const liveNav = reserveRoundSpeculation(f.root, ['before'], owner, 'live-nav');
    const manyReservations: Array<[string, Map<'before' | 'after', number>]> = [];
    for (let i = 0; i < 300; i++) {
      const name = `many-${i}`;
      manyReservations.push([name, reserveRoundSpeculation(f.root, ['after', 'before'], owner, name)]);
    }
    let unexpectedWarmCalls = 0;
    assert.equal(await speculateRound(async () => { unexpectedWarmCalls++; return { get: async () => r30 as any }; }, f.root, 'live-nav', 2, ['before'], owner, { ifIdle: true }), 'busy');
    assert.equal(unexpectedWarmCalls, 0, 'live reservation survived >512 unrelated concurrent reservations');
    for (const [name, gens] of manyReservations) releaseRoundSpeculation(f.root, gens, owner, name);
    releaseRoundSpeculation(f.root, liveNav, owner, 'live-nav');

    // 15. Three-tier scheduling priority: navigation > publish > warmup, and
    //     demotion when a navigation caller leaves a shared warmup build.
    const v37 = f.commit({ 'main.tex': document('V37.\n') });
    const v38 = f.commit({ 'main.tex': document('V38.\n') });
    const v39 = f.commit({ 'main.tex': document('V39.\n') });
    const v40 = f.commit({ 'main.tex': document('V40.\n') });
    const v41 = f.commit({ 'main.tex': document('V41.\n') });
    const hold37 = speculateRoundPapers(f.root, plainRound(v37, v0), ['before'], owner, undefined, { task: 'tier-hold' });
    await waitStarted('V37');
    const warm38 = speculateRoundPapers(f.root, plainRound(v38, v0), ['before'], owner, undefined, { task: 'tier-warm', priority: 'warmup' });
    await new Promise(r => setTimeout(r, 10));
    // Owner2 joins warm38 at navigation priority, then leaves to request V41 at
    // navigation priority: warm38 must demote back to warmup behind publish V39 and V41.
    const navJoin38 = speculateRoundPapers(f.root, plainRound(v38, v0), ['before'], owner2, undefined, { task: 'tier-nav-leave', priority: 'navigation' });
    await new Promise(r => setTimeout(r, 10));
    const pub39 = speculateRoundPapers(f.root, plainRound(v39, v0), ['before'], owner, undefined, { task: 'tier-pub', priority: 'publish' });
    await new Promise(r => setTimeout(r, 10));
    const nav40 = speculateRoundPapers(f.root, plainRound(v40, v0), ['before'], owner, undefined, { task: 'tier-nav', priority: 'navigation' });
    await new Promise(r => setTimeout(r, 10));
    const nav41 = speculateRoundPapers(f.root, plainRound(v41, v0), ['before'], owner2, undefined, { task: 'tier-nav-leave', priority: 'navigation' });
    await new Promise(r => setTimeout(r, 10));
    const tierOrder: string[] = [];
    openGate('V37');
    for (const expected of ['V40', 'V41', 'V39', 'V38']) {
      let started: string | undefined;
      for (let i = 0; i < 400 && !started; i++) {
        started = ['V38', 'V39', 'V40', 'V41'].find(t => !tierOrder.includes(t) && fs.existsSync(path.join(startedDir, t)));
        if (!started) await new Promise(r => setTimeout(r, 10));
      }
      assert.equal(started, expected, `expected ${expected} next in tier order, got ${started}`);
      tierOrder.push(started!);
      openGate(started!);
    }
    await Promise.all([hold37, warm38, navJoin38, pub39, nav40, nav41]);
    assert.deepEqual(tierOrder, ['V40', 'V41', 'V39', 'V38']);
    cancelSpeculativePapers(owner3, true);
  } finally {
    setSpeculativeConcurrency(undefined);
    cancelSpeculativePapers(owner, true);
    cancelSpeculativePapers(owner2, true);
    fs.writeFileSync(path.join(gateDir, 'all'), '');
    process.env.PATH = previousPath;
    if (previousData === undefined) delete process.env.PAPILOT_DATA; else process.env.PAPILOT_DATA = previousData;
    f.close();
  }
});

test('a partial chapter round with baselineErrors compiles the before PDF with pastErrors recovery', { skip: !tex && 'needs latexmk and pdflatex', timeout: 180000 }, async () => {
  const { fullPaperPdf, speculateRoundPapers, cancelSpeculativePapers } = await import('../src/server/pdf.ts');
  const f = paper({
    'main.tex': '\\documentclass{book}\n\\begin{document}\n\\include{a}\n\\include{b}\n\\end{document}\n',
    'a.tex': '\\chapter{A}\nOriginal A.\n',
    'b.tex': '\\chapter{B}\nOriginal B.\n',
  });
  const previousData = process.env.PAPILOT_DATA, owner = {};
  process.env.PAPILOT_DATA = path.join(f.base, 'data');
  try {
    // Enable strict halt_on_error; accepted round introduced a recoverable error in chapter A.
    f.write({ '.git/papilot/settings.json': JSON.stringify({ main: 'main.tex', engine: 'pdflatex', halt_on_error: true }) });
    const brokenBefore = f.commit({ 'a.tex': '\\chapter{A}\nBroken \\undefinedmacro A.\n' });
    const repairedAfter = f.commit({ 'a.tex': '\\chapter{A}\nRepaired A.\n' });
    const detail = {
      before: brokenBefore,
      after: repairedAfter,
      builds: ['1'.repeat(32), '2'.repeat(32), '3'.repeat(32)],
      build: { key: '3'.repeat(32), targets: ['a'] },
      baselineErrors: ['a.tex:2: Undefined control sequence.'],
    };
    const connect = async () => ({ get: async () => detail as any });
    await speculateRoundPapers(f.root, detail, ['before'], owner);
    const pdf = await fullPaperPdf(connect, f.root, 'past-errors-task', 2, 'before');
    assert.ok(fs.existsSync(pdf));
    // Strict after build still compiles normally without pastErrors.
    const afterPdf = await fullPaperPdf(connect, f.root, 'past-errors-task', 2, 'after');
    assert.ok(fs.existsSync(afterPdf));
    assert.notEqual(pdf, afterPdf);
  } finally {
    cancelSpeculativePapers(owner, true);
    if (previousData === undefined) delete process.env.PAPILOT_DATA; else process.env.PAPILOT_DATA = previousData;
    f.close();
  }
});

test('speculative round metadata outcomes, per-side idle yielding, and project cancellation work cross-platform', async () => {
  const { speculateRound, reserveRoundSpeculation, releaseRoundSpeculation, cancelProjectSpeculations, cancelSpeculativePapers } = await import('../src/server/pdf.ts');
  const owner = {};
  const winRoot = 'C:\\Users\\author\\paper';
  const siblingRoot = 'C:\\Users\\author\\paper-2';
  try {
    // Transient connect error reports 'failed'; rendering reports 'pending'; sourceOnly reports 'done'.
    assert.equal(await speculateRound(async () => { throw new Error('ECONNREFUSED'); }, winRoot, 'task-a', 1, ['after', 'before'], owner, { ifIdle: true, priority: 'warmup' }), 'failed');
    assert.equal(await speculateRound(async () => ({ get: async () => ({ before: 'a', after: 'b', rendering: 'running' }) as any }), winRoot, 'task-a', 1, ['after', 'before'], owner, { ifIdle: true, priority: 'warmup' }), 'pending');
    assert.equal(await speculateRound(async () => ({ get: async () => ({ before: 'a', after: 'b', sourceOnly: true }) as any }), winRoot, 'task-a', 1, ['after', 'before'], owner, { ifIdle: true, priority: 'warmup' }), 'done');

    // Reserving `before` yields only `before` for ifIdle while allowing `after` to run.
    const navBefore = reserveRoundSpeculation(winRoot, ['before'], owner, 'task-b');
    assert.equal(await speculateRound(async () => ({ get: async () => ({ before: 'a', after: 'b', sourceOnly: true }) as any }), winRoot, 'task-b', 2, ['before'], owner, { ifIdle: true, priority: 'warmup' }), 'busy');
    let afterChecked = false;
    assert.equal(await speculateRound(async () => ({ get: async () => { afterChecked = true; return { before: 'a', after: 'b', markdown: true } as any; } }), winRoot, 'task-b', 2, ['after', 'before'], owner, { ifIdle: true, priority: 'warmup' }), 'done');
    assert.equal(afterChecked, true, 'non-conflicting side still ran');
    releaseRoundSpeculation(winRoot, navBefore, owner, 'task-b');

    // cancelProjectSpeculations clears winRoot reservations without disturbing siblingRoot.
    const resWin = reserveRoundSpeculation(winRoot, ['before'], owner, 'task-c');
    const resSib = reserveRoundSpeculation(siblingRoot, ['before'], owner, 'task-c');
    cancelProjectSpeculations(owner, winRoot);
    assert.equal(await speculateRound(async () => ({ get: async () => ({ before: 'a', after: 'b', sourceOnly: true }) as any }), winRoot, 'task-c', 1, ['before'], owner, { ifIdle: true }), 'done');
    assert.equal(await speculateRound(async () => ({ get: async () => ({ before: 'a', after: 'b', sourceOnly: true }) as any }), siblingRoot, 'task-c', 1, ['before'], owner, { ifIdle: true }), 'busy');
    releaseRoundSpeculation(winRoot, resWin, owner, 'task-c');
    releaseRoundSpeculation(siblingRoot, resSib, owner, 'task-c');
  } finally {
    cancelSpeculativePapers(owner, true);
  }
});
