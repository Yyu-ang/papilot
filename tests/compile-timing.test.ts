import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Manuscripts, workingTree } from '../src/server/manuscript.ts';
import { debounceLatest, ignoredWatchPath } from '../src/server/manuscript-watch.ts';
import { Changes } from '../src/server/changes.ts';
import { Builder } from '../engine/src/core/build.ts';
import { loadProject, writeSettings } from '../engine/src/core/config.ts';
import { Repo } from '../engine/src/core/git.ts';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const fixturePdf = () => path.join(process.cwd(), 'examples/papilot-paper/preview/main.pdf');

/** A compiler stand-in that runs on POSIX shells and Windows alike, so the
 *  scheduling tests below exercise real child processes on both. */
function compilerStub(base: string, options: { slowFirstMs?: number } = {}) {
  const bin = path.join(base, 'bin'), calls = path.join(base, 'calls'), pidFile = path.join(base, 'first.pid');
  fs.mkdirSync(bin, { recursive: true });
  const script = `
const fs = require("node:fs");
const source = fs.readFileSync("main.tex", "utf8");
const label = source.includes("First") ? "first" : source.includes("Second") ? "second" : "third";
fs.appendFileSync(${JSON.stringify(calls)}, label + "\\t" + (process.env.SOURCE_DATE_EPOCH || "") + "\\n");
const finish = () => {
  fs.mkdirSync("build", { recursive: true });
  fs.copyFileSync(${JSON.stringify(fixturePdf())}, "build/main.pdf");
  fs.writeFileSync("build/main.log", "");
  fs.writeFileSync("build/main.aux", "");
};
const slow = source.includes("First") ? ${options.slowFirstMs ?? 0} : 0;
if (slow) { fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(finish, slow); } else finish();
`;
  const latexmkJs = path.join(bin, 'latexmk.js'), pdflatexJs = path.join(bin, 'pdflatex.js');
  fs.writeFileSync(pdflatexJs, 'if (process.argv.includes("--version")) console.log("pdfTeX stub"); else console.log("pdfTeX stub");\n');
  if (process.platform === 'win32') {
    fs.writeFileSync(latexmkJs, script);
    fs.writeFileSync(path.join(bin, 'latexmk.cmd'), `@echo off\r\n"${process.execPath}" "%dp0%\\latexmk.js" %*\r\n`);
    fs.writeFileSync(path.join(bin, 'pdflatex.cmd'), `@echo off\r\n"${process.execPath}" "%dp0%\\pdflatex.js" %*\r\n`);
  } else {
    const latexmk = path.join(bin, 'latexmk');
    fs.writeFileSync(latexmk, `#!${process.execPath}\n` + script, { mode: 0o755 });
    fs.writeFileSync(latexmkJs, script);
    fs.writeFileSync(path.join(bin, 'pdflatex'), '#!/bin/sh\necho "pdfTeX stub"\n', { mode: 0o755 });
  }
  return {
    calls, pidFile,
    install() {
      const previousPath = process.env.PATH, previousPathKey = process.env.Path;
      process.env.PATH = bin + path.delimiter + (previousPath ?? '');
      if (process.platform === 'win32' || previousPathKey !== undefined) process.env.Path = process.env.PATH;
      return () => {
        if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
        if (previousPathKey === undefined) delete process.env.Path; else process.env.Path = previousPathKey;
      };
    },
    entries(): { label: string; epoch: string }[] {
      if (!fs.existsSync(calls)) return [];
      return fs.readFileSync(calls, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(line => {
        const [label, epoch] = line.split('\t');
        return { label, epoch };
      });
    },
  };
}

async function untilReady(manuscripts: Manuscripts, projectId: string, root: string, predicate: (build: Awaited<ReturnType<Manuscripts['state']>>['build']) => boolean = () => true) {
  let page = await manuscripts.state(projectId, root);
  for (let attempt = 0; attempt < 400 && (page.build.status === 'building' || !predicate(page.build)); attempt++) {
    await sleep(25);
    page = await manuscripts.state(projectId, root);
  }
  return page.build;
}

function gitPaper(root: string) {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
  git('init', '-q');
  return {
    git,
    commit: () => git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Paper'),
  };
}

test('debounce coalesces an edit burst into one latest run', async () => {
  let runs = 0;
  const debounced = debounceLatest(() => { runs++; }, 150, 2000);
  debounced.schedule();
  await sleep(40);
  debounced.schedule();
  await sleep(40);
  debounced.schedule();
  assert.equal(runs, 0, 'nothing runs while edits keep arriving');
  await sleep(250);
  assert.equal(runs, 1, 'the burst runs once, after it settles');
  debounced.schedule();
  debounced.cancel();
  await sleep(250);
  assert.equal(runs, 1, 'a cancelled run never fires');
});

test('debounce maxWait bounds a continuous edit burst', async () => {
  let runs = 0;
  const debounced = debounceLatest(() => { runs++; }, 200, 300);
  const started = Date.now();
  while (Date.now() - started < 280) {
    debounced.schedule();
    await sleep(40);
  }
  await sleep(150);
  assert.equal(runs, 1, 'the run fires at maxWait instead of waiting for quiet');
});

test('watcher ignores Git internals and compiler output, not sources or figures', () => {
  const root = path.join(os.tmpdir(), 'paper');
  for (const file of ['.git/index', '.git/refs/heads/main', 'main.aux', 'build/main.log', 'build/main.synctex.gz', 'main.fdb_latexmk', 'node_modules/pkg/index.js'])
    assert.equal(ignoredWatchPath(root, path.join(root, file)), true, file);
  for (const file of ['main.tex', 'chapters/intro.tex', 'refs.bib', 'figures/plot.pdf', 'figures/plot.png', 'notes.md'])
    assert.equal(ignoredWatchPath(root, path.join(root, file)), false, file);
});

test('an external edit compiles through the watcher without a state poll', { timeout: 30000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-watch-')), root = path.join(base, 'paper');
  const manuscripts = new Manuscripts({ watchDebounceMs: 50, watchMaxWaitMs: 200 });
  try {
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'notes.md'), '# Notes\n\nFirst wording.\n');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
    git('init', '-q');
    writeSettings(root, { main: 'notes.md', source_dir: '' });
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Paper');
    const first = await untilReady(manuscripts, 'paper', root);
    assert.equal(first.status, 'ready', first.error);
    const firstTree = first.tree;
    // An edit by another editor: nobody polls state() after this, so only
    // the watcher can start the next build.
    fs.writeFileSync(path.join(root, 'notes.md'), '# Notes\n\nSecond wording.\n');
    let cached = manuscripts.cachedBuild('paper');
    for (let attempt = 0; attempt < 200 && !(cached?.status === 'ready' && cached.tree !== firstTree); attempt++) {
      await sleep(25);
      cached = manuscripts.cachedBuild('paper');
    }
    assert.equal(cached?.status, 'ready');
    assert.notEqual(cached?.tree, firstTree, 'the watcher compiled the external edit');
  } finally {
    manuscripts.forgetProject('paper');
    await sleep(100);
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('polling state during an external edit burst waits for the debounce', { timeout: 30000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-burst-')), root = path.join(base, 'paper');
  const manuscripts = new Manuscripts({ watchDebounceMs: 500, watchMaxWaitMs: 2000 });
  try {
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'notes.md'), '# Notes\n\nFirst wording.\n');
    const paper = gitPaper(root);
    writeSettings(root, { main: 'notes.md', source_dir: '' });
    paper.git('add', '.');
    paper.commit();
    const first = await untilReady(manuscripts, 'paper', root);
    assert.equal(first.status, 'ready', first.error);
    const editedAt = Date.now();
    fs.writeFileSync(path.join(root, 'notes.md'), '# Notes\n\nSecond wording.\n');
    // Poll well inside the debounce window: the read must not start the
    // compile early just because the watcher marked the paper dirty.
    let changedEarly = false;
    while (Date.now() - editedAt < 280) {
      await manuscripts.state('paper', root);
      if (manuscripts.cachedBuild('paper')!.tree !== first.tree) changedEarly = true;
      await sleep(25);
    }
    assert.equal(changedEarly, false, 'polling did not bypass the debounce');
    let build = manuscripts.cachedBuild('paper')!;
    for (let attempt = 0; attempt < 200 && !(build.status === 'ready' && build.tree !== first.tree); attempt++) {
      await sleep(25);
      build = manuscripts.cachedBuild('paper')!;
    }
    assert.equal(build.status, 'ready');
    assert.notEqual(build.tree, first.tree, 'the edit compiled after the debounce');
    assert.ok(Date.now() - editedAt >= 450, 'the compile waited for the debounce');
  } finally {
    manuscripts.forgetProject('paper');
    await sleep(100);
    fs.rmSync(base, { recursive: true, force: true });
  }
});

for (const mode of ['watcher', 'poll'] as const) test(`an edit mid-compile supersedes the running build and cancels the old compiler (${mode})`, { timeout: 60000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-supersede-')), root = path.join(base, 'paper');
  const stub = compilerStub(base, { slowFirstMs: 10000 }), restorePath = stub.install();
  const manuscripts = new Manuscripts(mode === 'watcher' ? { watchDebounceMs: 50, watchMaxWaitMs: 200 } : { watch: false });
  const paperText = (wording: string) => `\\documentclass{article}\n\\begin{document}\n${wording}\n\\end{document}\n`;
  try {
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'main.tex'), paperText('First wording.'));
    const paper = gitPaper(root);
    paper.git('add', '.');
    paper.commit();
    const started = Date.now();
    const first = (await manuscripts.state('paper', root)).build;
    assert.equal(first.status, 'building');
    for (let attempt = 0; attempt < 200 && !fs.existsSync(stub.calls); attempt++) await sleep(25);
    assert.ok(fs.existsSync(stub.calls), 'the first compile started');
    const firstPid = Number(fs.readFileSync(stub.pidFile, 'utf8'));
    fs.writeFileSync(path.join(root, 'main.tex'), paperText('Second wording.'));
    if (mode === 'poll') {
      // No watcher: a state poll during the compile must notice the edit,
      // cancel the old build and start the newest tree.
      let build = manuscripts.cachedBuild('paper');
      for (let attempt = 0; attempt < 400 && build?.status === 'building'; attempt++) {
        await sleep(25);
        await manuscripts.state('paper', root);
        build = manuscripts.cachedBuild('paper');
      }
    }
    let build = manuscripts.cachedBuild('paper');
    for (let attempt = 0; attempt < 400 && build?.status === 'building'; attempt++) {
      await sleep(25);
      build = manuscripts.cachedBuild('paper');
    }
    assert.equal(build?.status, 'ready', build?.error ?? undefined);
    assert.notEqual(build?.tree, first.tree, 'the ready build is the edited tree');
    assert.deepEqual(stub.entries().map(entry => entry.label), ['first', 'second'], 'only the newest tree compiled after the old one was cancelled');
    assert.ok(Date.now() - started < 9000, 'the edit did not wait for the slow compile to finish');
    let exited = false;
    for (let attempt = 0; attempt < 100 && !exited; attempt++) {
      try { process.kill(firstPid, 0); await sleep(25); } catch { exited = true; }
    }
    assert.ok(exited, 'the superseded compiler process exited');
    const buildsDir = path.join(loadProject(root).state, 'cache/builds');
    for (const entry of fs.readdirSync(buildsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const source = path.join(buildsDir, entry.name, 'src/main.tex');
      if (fs.existsSync(source)) assert.ok(!fs.readFileSync(source, 'utf8').includes('First wording'), 'a cancelled build left no cached source behind');
    }
  } finally {
    restorePath();
    manuscripts.forgetProject('paper');
    await sleep(100);
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('watchers keep the 32 most recently used sessions', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-lru-')), root = path.join(base, 'paper');
  const manuscripts = new Manuscripts({ watch: false });
  try {
    fs.mkdirSync(root);
    const internal = manuscripts as unknown as { watchers: Map<string, { closed: boolean }>; ensureWatch: (id: string, root: string) => unknown };
    const evicted: { closed: boolean }[] = [];
    for (let index = 0; index < 33; index++) {
      const entry = internal.ensureWatch(`p${index}`, root) as { closed: boolean };
      if (index === 0) evicted.push(entry);
    }
    assert.equal(internal.watchers.size, 32);
    assert.equal(internal.watchers.has('p0'), false, 'the oldest session was evicted');
    assert.equal(evicted[0].closed, true);
    internal.ensureWatch('p1', root);
    internal.ensureWatch('p33', root);
    assert.equal(internal.watchers.size, 32);
    assert.equal(internal.watchers.has('p1'), true, 'a recently accessed session survives');
    assert.equal(internal.watchers.has('p2'), false, 'the least recently used session was evicted');
  } finally {
    manuscripts.forgetProject('p1');
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('watcher failures fall back to polling, retry later and a closed watcher is not revived', { timeout: 30000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-lifecycle-')), root = path.join(base, 'paper');
  const manuscripts = new Manuscripts({ watchDebounceMs: 60, watchMaxWaitMs: 200, snapshotFallbackMs: 150 });
  try {
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'notes.md'), '# Notes\n\nFirst wording.\n');
    const paper = gitPaper(root);
    writeSettings(root, { main: 'notes.md', source_dir: '' });
    paper.git('add', '.');
    paper.commit();
    const first = await untilReady(manuscripts, 'paper', root);
    assert.equal(first.status, 'ready', first.error);
    const internal = manuscripts as unknown as { watchers: Map<string, { healthy: boolean; retryAt: number; watch?: { close: () => Promise<void> } }>; builds: Map<string, unknown> };
    const entry = internal.watchers.get('paper')!;
    assert.ok(entry.watch && entry.healthy);
    // Simulate a watcher failure: it stops reporting and the retry window opens.
    await entry.watch!.close();
    entry.watch = undefined; entry.healthy = false; entry.retryAt = Date.now() + 100000;
    fs.writeFileSync(path.join(root, 'notes.md'), '# Notes\n\nSecond wording.\n');
    let second = await manuscripts.state('paper', root);
    for (let attempt = 0; attempt < 200 && !(second.build.status === 'ready' && second.build.tree !== first.tree); attempt++) {
      await sleep(25);
      second = await manuscripts.state('paper', root);
    }
    assert.equal(second.build.status, 'ready', second.build.error);
    assert.notEqual(second.build.tree, first.tree, 'polling still compiles while the watcher is unavailable');
    // The next read after the retry window starts watching again.
    entry.retryAt = 0;
    await manuscripts.state('paper', root);
    assert.ok(entry.watch && entry.healthy, 'the watcher was recreated after its retry window');
    // A project closed while watcher callbacks are pending must stay closed.
    fs.writeFileSync(path.join(root, 'notes.md'), '# Notes\n\nThird wording.\n');
    await sleep(10);
    manuscripts.forgetProject('paper');
    await sleep(400);
    assert.equal(internal.watchers.has('paper'), false, 'a closed watcher was not recreated by a pending callback');
    assert.equal(internal.builds.has('paper'), false, 'a closed project did not start a build');
  } finally {
    manuscripts.forgetProject('paper');
    await sleep(100);
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a stale snapshot cannot supersede a newer build from state, refresh or written', { timeout: 60000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-order-')), root = path.join(base, 'paper');
  const stub = compilerStub(base), restorePath = stub.install();
  const manuscripts = new Manuscripts({ watch: false });
  const paperText = (wording: string) => `\\documentclass{article}\n\\begin{document}\n${wording}\n\\end{document}\n`;
  try {
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'main.tex'), paperText('First wording.'));
    const paper = gitPaper(root);
    paper.git('add', '.');
    paper.commit();
    const first = await untilReady(manuscripts, 'paper', root);
    assert.equal(first.status, 'ready', first.error);
    const firstTree = first.tree!;
    const internal = manuscripts as unknown as {
      watchers: Map<string, { lastSnapshot: number }>;
      builds: Map<string, { tree: string; treeOrder?: number }>;
      snapshotTree: (...args: any[]) => Promise<{ tree: string; order: number }>;
      gitStatus: (...args: any[]) => Promise<unknown>;
    };
    internal.watchers.get('paper')!.lastSnapshot = Date.now();
    // state() reads the old build's tree and then waits on gitStatus; while it
    // waits, a newer edit is snapshotted and compiled by written().
    let releaseGit!: () => void, enteredGit!: () => void;
    const gitGate = new Promise<void>(resolve => { releaseGit = resolve; });
    const gitEntered = new Promise<void>(resolve => { enteredGit = resolve; });
    const originalGitStatus = internal.gitStatus.bind(manuscripts);
    let blocked = false;
    internal.gitStatus = async (...args: any[]) => {
      if (!blocked) { blocked = true; enteredGit(); await gitGate; }
      return originalGitStatus(...args);
    };
    fs.writeFileSync(path.join(root, 'main.tex'), paperText('Second wording.'));
    const staleState = manuscripts.state('paper', root);
    await gitEntered;
    const writtenTree = await manuscripts.written('paper', root);
    releaseGit();
    const page = await staleState;
    assert.notEqual(writtenTree, first.tree);
    assert.equal(page.build.tree, writtenTree, 'state reported the newer tree instead of regressing');
    const second = await untilReady(manuscripts, 'paper', root);
    assert.equal(second.status, 'ready', second.error);
    assert.equal(second.tree, writtenTree);
    assert.deepEqual(stub.entries().map(entry => entry.label), ['first', 'second'], 'the stale state read did not restart the old tree');

    // The same ordering guard protects refresh and written when their snapshot
    // resolves after a newer build is already in place.
    internal.snapshotTree = async () => ({ tree: firstTree, order: 1 });
    await manuscripts.refresh('paper', root);
    await manuscripts.written('paper', root);
    assert.deepEqual(stub.entries().map(entry => entry.label), ['first', 'second'], 'stale refresh/written snapshots did not supersede the newer build');
    assert.equal(internal.builds.get('paper')!.tree, writtenTree);
  } finally {
    manuscripts.forgetProject('paper');
    await sleep(100);
    restorePath();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a session forgotten while state awaits its snapshot cannot restart a build', { timeout: 30000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-closed-')), root = path.join(base, 'paper');
  const stub = compilerStub(base), restorePath = stub.install();
  const manuscripts = new Manuscripts({ watchDebounceMs: 50, watchMaxWaitMs: 200 });
  try {
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nFirst wording.\n\\end{document}\n');
    const paper = gitPaper(root);
    paper.git('add', '.');
    paper.commit();
    const internal = manuscripts as unknown as {
      watchers: Map<string, unknown>;
      builds: Map<string, unknown>;
      rootWatches: Map<string, unknown>;
      snapshotTree: (...args: any[]) => Promise<{ tree: string; order: number }>;
    };
    const originalSnapshotTree = internal.snapshotTree.bind(manuscripts);
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const waitEntered = new Promise<void>(resolve => { entered = resolve; });
    internal.snapshotTree = async (...args: any[]) => {
      entered();
      await gate;
      return originalSnapshotTree(...args);
    };
    const pending = manuscripts.state('paper', root);
    await waitEntered;
    manuscripts.forgetProject('paper');
    release();
    await pending;
    await sleep(100);
    assert.equal(internal.builds.has('paper'), false, 'closed session did not start a build');
    assert.equal(internal.watchers.has('paper'), false, 'closed session watcher was not revived');
    assert.equal(internal.rootWatches.size, 0, 'closed session left a shared watcher behind');
    assert.deepEqual(stub.entries(), [], 'closed session did not invoke the compiler');
  } finally {
    manuscripts.forgetProject('paper');
    await sleep(100);
    restorePath();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('an unhealthy watcher bounds fallback scans without delaying edits', { timeout: 30000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-unhealthy-')), root = path.join(base, 'paper');
  const stub = compilerStub(base), restorePath = stub.install();
  const manuscripts = new Manuscripts({ watchDebounceMs: 50, watchMaxWaitMs: 200 });
  try {
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'notes.md'), '# Notes\n\nFirst wording.\n');
    const paper = gitPaper(root);
    writeSettings(root, { main: 'notes.md', source_dir: '' });
    paper.git('add', '.');
    paper.commit();
    const first = await untilReady(manuscripts, 'paper', root);
    assert.equal(first.status, 'ready', first.error);
    const internal = manuscripts as unknown as {
      watchers: Map<string, { healthy: boolean; retryAt: number; lastSnapshot: number; watch?: { close: () => Promise<void> } }>;
      snapshotResult: (...args: any[]) => Promise<{ tree: string; order: number }>;
    };
    const entry = internal.watchers.get('paper')!;
    await entry.watch!.close();
    entry.watch = undefined; entry.healthy = false; entry.retryAt = Date.now() + 100000;
    entry.lastSnapshot = Date.now();
    let scans = 0;
    const originalSnapshotResult = internal.snapshotResult.bind(manuscripts);
    internal.snapshotResult = (...args: any[]) => { scans++; return originalSnapshotResult(...args); };
    fs.writeFileSync(path.join(root, 'notes.md'), '# Notes\n\nSecond wording.\n');
    for (let index = 0; index < 3; index++) await manuscripts.state('paper', root);
    assert.equal(scans, 0, 'rapid polls did not rescan while the unhealthy fallback interval was still fresh');
    assert.equal(manuscripts.cachedBuild('paper')!.tree, first.tree, 'the edit was not compiled early by rapid polling');
    await sleep(1100);
    await manuscripts.state('paper', root);
    assert.equal(scans, 1, 'the unhealthy watcher fell back to one bounded scan');
    let build = manuscripts.cachedBuild('paper')!;
    for (let attempt = 0; attempt < 200 && !(build.status === 'ready' && build.tree !== first.tree); attempt++) {
      await sleep(25);
      build = manuscripts.cachedBuild('paper')!;
    }
    assert.equal(build.status, 'ready', build.error ?? undefined);
    assert.notEqual(build.tree, first.tree, 'the edit compiled after the bounded fallback interval');
  } finally {
    manuscripts.forgetProject('paper');
    await sleep(100);
    restorePath();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('document sessions sharing a root share one watcher and one build per document', { timeout: 30000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-shared-')), root = path.join(base, 'paper');
  const stub = compilerStub(base), restorePath = stub.install();
  const manuscripts = new Manuscripts({ watchDebounceMs: 50, watchMaxWaitMs: 200 });
  try {
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nFirst wording.\n\\end{document}\n');
    const paper = gitPaper(root);
    paper.git('add', '.');
    paper.commit();
    const documentSession = manuscripts.session('paper', 'main.tex');
    const internal = manuscripts as unknown as {
      builds: Map<string, { tree: string }>;
      rootWatches: Map<string, unknown>;
    };
    await Promise.all([manuscripts.state('paper', root), manuscripts.state(documentSession, root)]);
    const first = await untilReady(manuscripts, 'paper', root);
    const firstDocument = await untilReady(manuscripts, documentSession, root);
    assert.equal(first.status, 'ready', first.error);
    assert.equal(firstDocument.status, 'ready', firstDocument.error);
    assert.equal(internal.builds.get('paper'), internal.builds.get(documentSession), 'same root/document sessions share one build');
    assert.equal(internal.rootWatches.size, 1, 'sessions sharing a root share one native watcher');
    assert.deepEqual(stub.entries().map(entry => entry.label), ['first'], 'the shared root/document compiled once');
    fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nSecond wording.\n\\end{document}\n');
    let cached = manuscripts.cachedBuild('paper')!;
    for (let attempt = 0; attempt < 200 && !(cached.status === 'ready' && cached.tree !== first.tree); attempt++) {
      await sleep(25);
      cached = manuscripts.cachedBuild('paper')!;
    }
    assert.equal(cached.status, 'ready');
    assert.notEqual(cached.tree, first.tree);
    const secondDocument = await untilReady(manuscripts, documentSession, root);
    assert.equal(secondDocument.tree, cached.tree, 'both sessions observe the shared rebuild');
    assert.deepEqual(stub.entries().map(entry => entry.label), ['first', 'second'], 'one shared rebuild ran for both sessions');
    assert.equal(internal.builds.get('paper'), internal.builds.get(documentSession));
    assert.equal(internal.rootWatches.size, 1);
  } finally {
    manuscripts.forgetProject('paper');
    await sleep(100);
    restorePath();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('uncommitted comparisons pin one build date for both sides and reuse only same-day caches', { timeout: 120000 }, async t => {  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-dates-')), root = path.join(base, 'paper');
  const stub = compilerStub(base), restorePath = stub.install();
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 10, 6, 12) });
  const paperText = (wording: string) => `\\documentclass{article}\n\\begin{document}\n${wording} Date: \\today.\n\\end{document}\n`;
  const dateEpoch = (year: number, month: number, day: number) => String(Date.UTC(year, month, day, 12) / 1000);
  try {
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'main.tex'), paperText('First wording.'));
    const paper = gitPaper(root);
    paper.git('add', '.');
    paper.commit();
    // The ordinary preview compiles the committed tree under its undated key on day 1.
    const builder = new Builder(loadProject(root), new Repo(root));
    await builder.build(await workingTree(root));
    const preview = stub.entries();
    assert.deepEqual(preview.map(entry => entry.label), ['first']);
    assert.equal(preview[0].epoch, dateEpoch(2026, 10, 6));
    // Day 2: both sides of the uncommitted comparison must use day 2's date,
    // including the baseline, instead of mixing yesterday's preview PDF in.
    t.mock.timers.setTime(new Date(2026, 10, 7, 23, 59).getTime());
    fs.writeFileSync(path.join(root, 'main.tex'), paperText('Second wording.'));
    const changes = new Changes(path.join(base, 'changes'));
    let page = await changes.state('paper', root, 'csrf');
    for (let attempt = 0; attempt < 400 && page.state === 'building'; attempt++) {
      await sleep(25);
      page = await changes.state('paper', root, 'csrf');
    }
    assert.notEqual(page.state, 'build_failed', JSON.stringify(page.job));
    const day2 = stub.entries().slice(preview.length);
    assert.deepEqual(day2.map(entry => entry.label).sort(), ['first', 'second'], 'both sides compiled for the comparison');
    assert.equal(new Set(day2.map(entry => entry.epoch)).size, 1, 'baseline and revision share one date');
    assert.equal(day2[0].epoch, dateEpoch(2026, 10, 7), 'the comparison uses its own day, not the preview cache date');
    // Re-reading the same comparison on the same day reuses its dated cache.
    const beforeRepeat = stub.entries().length;
    page = await changes.state('paper', root, 'csrf');
    await sleep(100);
    assert.equal(stub.entries().length, beforeRepeat, 'same-day comparison builds are reused');
    assert.notEqual(page.state, 'build_failed', JSON.stringify(page.job));
    // Day 3 with a new edit: both sides compile under the new shared day again.
    t.mock.timers.setTime(new Date(2026, 10, 8, 12).getTime());
    fs.writeFileSync(path.join(root, 'main.tex'), paperText('Third wording.'));
    page = await changes.state('paper', root, 'csrf');
    for (let attempt = 0; attempt < 400 && page.state === 'building'; attempt++) {
      await sleep(25);
      page = await changes.state('paper', root, 'csrf');
    }
    assert.notEqual(page.state, 'build_failed', JSON.stringify(page.job));
    const day3 = stub.entries().slice(beforeRepeat);
    assert.deepEqual(day3.map(entry => entry.label).sort(), ['first', 'third']);
    assert.equal(new Set(day3.map(entry => entry.epoch)).size, 1, 'new comparison still shares one date');
    assert.equal(day3[0].epoch, dateEpoch(2026, 10, 8));
  } finally {
    t.mock.timers.reset();
    restorePath();
    await sleep(100);
    fs.rmSync(base, { recursive: true, force: true });
  }
});
