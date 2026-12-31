import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Manuscripts, workingTree } from '../src/server/manuscript.ts';
import { debounceLatest, ignoredWatchPath, WATCH_DEBOUNCE_MS, WATCH_MAX_WAIT_MS, watchManuscript } from '../src/server/manuscript-watch.ts';
import { Changes } from '../src/server/changes.ts';
import { Builder } from '../engine/src/core/build.ts';
import { loadProject, writeSettings } from '../engine/src/core/config.ts';
import { Repo } from '../engine/src/core/git.ts';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const fixturePdf = () => path.join(process.cwd(), 'examples/papilot-paper/preview/main.pdf');

interface StubBehavior {
  delayMs?: number;
  holdFile?: string;
  gateFile?: string;
  fail?: boolean;
  progress?: boolean;
  pass?: boolean;
  pdfStage?: boolean;
  badPdf?: boolean;
}

/** A compiler stand-in that runs on POSIX shells and Windows alike, so the
 *  scheduling tests below exercise real child processes on both. */
function compilerStub(base: string, options: { slowFirstMs?: number; behaviors?: Record<string, StubBehavior> } = {}) {
  const bin = path.join(base, 'bin'), calls = path.join(base, 'calls'), pidFile = path.join(base, 'first.pid'), eventLog = path.join(base, 'events');
  fs.mkdirSync(bin, { recursive: true });
  const behaviors: Record<string, StubBehavior> = { ...(options.behaviors ?? {}) };
  if (options.slowFirstMs && behaviors.first?.delayMs === undefined) behaviors.first = { ...behaviors.first, delayMs: options.slowFirstMs };
  const script = `
const fs = require("node:fs");
const path = require("node:path");
const source = fs.readFileSync("main.tex", "utf8");
const marked = /^% stub:([\\w-]+)/m.exec(source);
const label = marked ? marked[1] : source.includes("First") ? "first" : source.includes("Second") ? "second" : "third";
const behaviors = ${JSON.stringify(behaviors)};
const behavior = behaviors[label] || {};
const events = ${JSON.stringify(eventLog)};
const logEvent = (kind) => fs.appendFileSync(events, label + "\\t" + kind + "\\t" + process.pid + "\\n");
const waits = Boolean(behavior.holdFile || behavior.gateFile || behavior.delayMs);
if (waits) fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
logEvent("start");
fs.appendFileSync(${JSON.stringify(calls)}, label + "\\t" + (process.env.SOURCE_DATE_EPOCH || "") + "\\n");
if (!behavior.fail) {
  fs.mkdirSync("build", { recursive: true });
  if (behavior.badPdf) fs.writeFileSync("build/main.pdf", "not a pdf");
  else fs.copyFileSync(${JSON.stringify(fixturePdf())}, "build/main.pdf");
  fs.writeFileSync("build/main.log", "");
  fs.writeFileSync("build/main.aux", "");
}
const finish = () => {
  if (behavior.fail) {
    logEvent("fail");
    console.error("stub compile failure");
    process.exitCode = 1;
    return;
  }
  logEvent("done");
};
const emit = () => {
  if (!behavior.fail && behavior.pass) {
    const dir = process.env.PAPILOT_PASS_DIR;
    if (dir) {
      fs.mkdirSync(path.join(dir, "1"), { recursive: true });
      fs.copyFileSync(${JSON.stringify(fixturePdf())}, path.join(dir, "1", "main.pdf"));
    }
  }
  if (!behavior.fail && (behavior.progress || behavior.pass || behavior.pdfStage)) {
    process.stdout.write("Run number 1 of rule 'pdflatex'\\n[1]\\n");
    if (behavior.pass) {
      process.stdout.write("Papilot: pass 1 output saved\\n");
      process.stdout.write("Run number 2 of rule 'pdflatex'\\n");
    }
    if (behavior.pdfStage) process.stdout.write("Run number 1 of rule 'xdvipdfmx'\\n");
  }
  if (behavior.holdFile) {
    const hold = behavior.holdFile;
    const wait = () => fs.existsSync(hold) ? finish() : setTimeout(wait, 20);
    wait();
  } else if (behavior.delayMs) {
    setTimeout(finish, behavior.delayMs);
  } else finish();
};
if (behavior.gateFile) {
  const gate = behavior.gateFile;
  const wait = () => fs.existsSync(gate) ? emit() : setTimeout(wait, 20);
  wait();
} else emit();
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
    events(): { label: string; kind: string; pid: number }[] {
      if (!fs.existsSync(eventLog)) return [];
      return fs.readFileSync(eventLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(line => {
        const [label, kind, pid] = line.split('\t');
        return { label, kind, pid: Number(pid) };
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

async function waitUntil(check: () => boolean | Promise<boolean>, message: string, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(25);
  }
  assert.fail(message);
}

function processAlive(pid: number) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function stubCounts(stub: ReturnType<typeof compilerStub>) {
  const events = stub.events(), finished = new Set(events.filter(event => event.kind === 'done' || event.kind === 'fail').map(event => event.pid));
  const started = events.filter(event => event.kind === 'start');
  return {
    started: started.length,
    done: events.filter(event => event.kind === 'done').length,
    failed: events.filter(event => event.kind === 'fail').length,
    cancelled: started.filter(event => !finished.has(event.pid)).length,
    labels: started.map(event => event.label),
  };
}

const paperText = (wording: string, marker?: string) => `\\documentclass{article}\n\\begin{document}\n${marker ? `% stub:${marker}\n` : ''}${wording}\n\\end{document}\n`;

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

test('watch defaults remain 2.5s debounce and 5s max wait', () => {
  assert.equal(WATCH_DEBOUNCE_MS, 2500);
  assert.equal(WATCH_MAX_WAIT_MS, 5000);
  const manuscripts = new Manuscripts();
  const internal = manuscripts as unknown as { watchOptions: { debounceMs?: number; maxWaitMs?: number } };
  assert.deepEqual(internal.watchOptions, { debounceMs: undefined, maxWaitMs: undefined });
});

test('watchManuscript reports one error and stops watching when its directory disappears', { timeout: 10000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-watch-delete-')), root = path.join(base, 'paper');
  fs.mkdirSync(root);
  let dirty = 0, settled = 0, errors = 0;
  const watch = watchManuscript(root, () => dirty++, () => settled++, () => errors++);
  try {
    await sleep(50);
    fs.rmSync(root, { recursive: true, force: true });
    await waitUntil(() => errors > 0, 'watcher did not report the removed directory', 5000);
    await sleep(150);
    assert.equal(errors, 1, 'watcher failure reported once');
    assert.equal(dirty, 0, 'removed directory did not report dirty edits');
    assert.equal(settled, 0, 'cancelled debounce did not settle');
  } finally {
    await watch.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

for (const outcome of ['ready', 'failed'] as const) test(`closing the initiating session keeps a shared build alive for the remaining session (${outcome})`, { timeout: 30000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-shared-owner-')), root = path.join(base, 'paper'), hold = path.join(base, 'release');
  const stub = compilerStub(base, { behaviors: { first: { holdFile: hold, fail: outcome === 'failed' } } }), restorePath = stub.install();
  const manuscripts = new Manuscripts({ watch: false });
  try {
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'main.tex'), paperText('First wording.'));
    const paper = gitPaper(root); paper.git('add', '.'); paper.commit();
    const internal = manuscripts as unknown as {
      builds: Map<string, { status: string; tree: string; error?: string; stop?: AbortController }>;
      buildSlots: Map<string, { build: { status: string; tree: string; stop?: AbortController }; sessions: Set<string> }>;
      watchers: Map<string, unknown>;
    };
    const changes: { id: string; status: string }[] = [];
    manuscripts.on('change', (id: string) => changes.push({ id, status: internal.builds.get(id)?.status ?? 'removed' }));
    await Promise.all([manuscripts.state('first', root), manuscripts.state('second', root)]);
    await waitUntil(() => stubCounts(stub).started === 1, 'shared compile did not start');
    assert.equal(internal.builds.get('first'), internal.builds.get('second'), 'sessions share one build');
    assert.equal(internal.buildSlots.size, 1);
    const shared = internal.builds.get('first')!;
    assert.equal(shared.status, 'building');
    changes.length = 0;
    manuscripts.forgetProject('first');
    assert.equal(internal.builds.has('first'), false, 'closed session was removed');
    assert.equal(internal.builds.get('second'), shared, 'remaining session keeps the shared build');
    assert.equal(shared.stop?.signal.aborted, false, 'closing one subscriber did not cancel the shared compile');
    assert.equal(internal.watchers.has('first'), false);
    assert.deepEqual([...[...internal.buildSlots.values()][0].sessions], ['second']);
    fs.writeFileSync(hold, 'go');
    const build = await untilReady(manuscripts, 'second', root);
    assert.equal(build.status, outcome, build.error);
    assert.equal(build.tree, shared.tree);
    assert.equal(internal.builds.has('first'), false, 'closed session was not resurrected');
    assert.equal(internal.builds.get('second'), shared);
    assert.ok(changes.some(change => change.id === 'second' && change.status === outcome), 'remaining session received the terminal change');
    assert.equal(changes.some(change => change.id === 'first'), false, 'closed session received no notifications');
    const counts = stubCounts(stub);
    assert.equal(counts.started, 1);
    assert.equal(counts.cancelled, 0);
    assert.equal(outcome === 'ready' ? counts.done : counts.failed, 1);
  } finally {
    manuscripts.forgetProject('first');
    manuscripts.forgetProject('second');
    await sleep(100);
    restorePath();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('forgetting the initiating session while start awaits slot adoption keeps the remaining shared compile', { timeout: 30000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-start-race-')), root = path.join(base, 'paper');
  const stub = compilerStub(base), restorePath = stub.install();
  const manuscripts = new Manuscripts({ watch: false });
  try {
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'main.tex'), paperText('First wording.'));
    const paper = gitPaper(root); paper.git('add', '.'); paper.commit();
    const internal = manuscripts as unknown as {
      builds: Map<string, { status: string; stop?: AbortController }>;
      buildSlots: Map<string, { sessions: Set<string> }>;
      ensureWatch(id: string, root: string): void;
      start(id: string, root: string, tree: string): void;
    };
    // start awaits engine loading before synchronous slot adoption. Close in the same turn.
    const tree = execFileSync('git', ['write-tree'], { cwd: root, encoding: 'utf8' }).trim();
    internal.ensureWatch('first', root);
    internal.start('first', root, tree);
    internal.ensureWatch('second', root);
    internal.start('second', root, tree);
    assert.equal(stubCounts(stub).started, 0, 'compiler started before slot adoption');
    const shared = internal.builds.get('first')!;
    assert.equal(shared, internal.builds.get('second'));
    manuscripts.forgetProject('first');
    assert.equal(internal.builds.has('first'), false);
    assert.equal(internal.builds.get('second'), shared);
    assert.equal(shared.stop?.signal.aborted, false, 'forgetting initiator during async start cancelled remaining compile');
    const build = await untilReady(manuscripts, 'second', root);
    assert.equal(build.status, 'ready', build.error);
    assert.equal(internal.builds.has('first'), false, 'initiator was resurrected by async start');
    assert.equal(internal.builds.get('second'), shared);
    assert.equal(internal.buildSlots.size, 1);
    const counts = stubCounts(stub);
    assert.equal(counts.started, 1);
    assert.equal(counts.done, 1);
  } finally {
    manuscripts.forgetProject('first');
    manuscripts.forgetProject('second');
    restorePath();
    await fs.promises.rm(base, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('forgetting the only session while start awaits slot adoption leaves no orphan slot or compile', { timeout: 30000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-start-orphan-')), root = path.join(base, 'paper');
  const stub = compilerStub(base), restorePath = stub.install();
  const manuscripts = new Manuscripts({ watch: false });
  try {
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'main.tex'), paperText('First wording.'));
    const paper = gitPaper(root); paper.git('add', '.'); paper.commit();
    const internal = manuscripts as unknown as {
      builds: Map<string, unknown>;
      buildSlots: Map<string, unknown>;
      ensureWatch(id: string, root: string): void;
      start(id: string, root: string, tree: string): void;
    };
    // start awaits engine loading before synchronous slot adoption. Close in the same turn.
    const tree = execFileSync('git', ['write-tree'], { cwd: root, encoding: 'utf8' }).trim();
    internal.ensureWatch('solo', root);
    internal.start('solo', root, tree);
    manuscripts.forgetProject('solo');
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(internal.builds.size, 0);
    assert.equal(internal.buildSlots.size, 0, 'closed session left an orphan slot');
    assert.equal(stubCounts(stub).started, 0, 'closed session started a compiler after adoption');
  } finally {
    manuscripts.forgetProject('solo');
    restorePath();
    await fs.promises.rm(base, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('progress, partial pass and completion publish to current slot subscribers only', { timeout: 30000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-shared-publish-')), root = path.join(base, 'paper');
  const gate = path.join(base, 'gate'), hold = path.join(base, 'hold');
  const stub = compilerStub(base, { behaviors: { first: { gateFile: gate, holdFile: hold, progress: true, pass: true } } }), restorePath = stub.install();
  const manuscripts = new Manuscripts({ watch: false });
  try {
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'main.tex'), paperText('First wording.'));
    const paper = gitPaper(root); paper.git('add', '.'); paper.commit();
    const internal = manuscripts as unknown as {
      builds: Map<string, { status: string; tree: string; key?: string; progress?: { pass: number; pages: number }; stop?: AbortController }>;
      buildSlots: Map<string, { build: { stop?: AbortController }; sessions: Set<string> }>;
    };
    const observed: { id: string; status: string; key?: string; pass?: number; pages?: number }[] = [];
    manuscripts.on('change', (id: string) => {
      const build = internal.builds.get(id);
      observed.push({ id, status: build?.status ?? 'removed', key: build?.key, pass: build?.progress?.pass, pages: build?.progress?.pages });
    });
    await Promise.all([manuscripts.state('first', root), manuscripts.state('second', root)]);
    await waitUntil(() => stubCounts(stub).started === 1, 'shared compile did not start');
    const shared = internal.builds.get('first')!;
    assert.equal(shared, internal.builds.get('second'));
    manuscripts.forgetProject('first');
    observed.length = 0;
    assert.equal(shared.stop?.signal.aborted, false);
    assert.equal(internal.builds.has('first'), false);
    fs.writeFileSync(gate, 'go');
    await waitUntil(() => observed.some(event => event.id === 'second' && event.status === 'building' && (event.pass ?? 0) >= 1)
      && observed.some(event => event.id === 'second' && event.status === 'building' && Boolean(event.key)), 'remaining session missed progress or partial pass');
    const passKey = observed.find(event => event.id === 'second' && event.status === 'building' && event.key)!.key!;
    assert.equal(observed.some(event => event.id === 'first'), false, 'closed session received progress or partial pass');
    fs.writeFileSync(hold, 'go');
    const build = await untilReady(manuscripts, 'second', root);
    assert.equal(build.status, 'ready', build.error);
    assert.notEqual(build.key, passKey, 'completion publishes its own final preview');
    assert.ok(observed.some(event => event.id === 'second' && event.status === 'ready'), 'remaining session did not receive completion');
    assert.equal(observed.some(event => event.id === 'first'), false, 'closed session received completion');
    assert.equal(internal.builds.has('first'), false, 'closed session was not resurrected');
    assert.deepEqual([...[...internal.buildSlots.values()][0].sessions], ['second']);
  } finally {
    manuscripts.forgetProject('first');
    manuscripts.forgetProject('second');
    await sleep(100);
    restorePath();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a compile stuck at the PDF output stage times out, stops the compiler and releases the slot', { timeout: 30000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-watchdog-')), root = path.join(base, 'paper');
  const hold = path.join(base, 'never-released');
  const stub = compilerStub(base, { behaviors: { first: { holdFile: hold, progress: true, pdfStage: true } } }), restorePath = stub.install();
  const manuscripts = new Manuscripts({ watch: false, compileWatchdogMs: 500, postStepTimeoutMs: 500 });
  try {
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'main.tex'), paperText('First wording.'));
    const paper = gitPaper(root); paper.git('add', '.'); paper.commit();
    const initial = await manuscripts.state('paper', root);
    assert.equal(initial.build.status, 'building');
    await waitUntil(() => stubCounts(stub).started === 1, 'compile did not start');
    await waitUntil(() => manuscripts.taskCenter.list().some(task => task.logs.some(line => line.message === 'Stage: PDF output.')), 'PDF stage was not reported');
    const failed = await untilReady(manuscripts, 'paper', root);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.errorReport?.kind, 'timeout');
    assert.equal(failed.errorReport?.step, 'PDF output');
    assert.match(failed.errorReport?.message ?? '', /timed out after the PDF output stage/);
    assert.match(failed.errorReport?.next ?? '', /Compile again/);
    const task = manuscripts.taskCenter.list().find(item => item.status === 'failed');
    assert.ok(task, 'stuck task did not reach a terminal state');
    assert.equal(task.errorReport?.kind, 'timeout');
    assert.equal(task.stage, 'failed');
    assert.ok(task.logs.some(line => line.message === 'Stage: PDF output.'));
    assert.ok(task.logs.some(line => /Failed: .*timed out/.test(line.message)));
    await waitUntil(() => stubCounts(stub).cancelled === 1, 'stuck compiler was not stopped');
    // The next compile runs instead of waiting forever for the killed one's slot.
    fs.writeFileSync(path.join(root, 'main.tex'), paperText('Second wording.'));
    await manuscripts.state('paper', root, true);
    const retry = await untilReady(manuscripts, 'paper', root);
    assert.equal(retry.status, 'ready', retry.error);
    assert.equal(stubCounts(stub).started, 2);
    assert.equal(stubCounts(stub).done, 1);
    assert.equal(stubCounts(stub).cancelled, 1);
  } finally {
    manuscripts.forgetProject('paper');
    await sleep(100);
    restorePath();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a compile that stops reporting progress without a PDF stage line times out while running', { timeout: 30000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-watchdog-quiet-')), root = path.join(base, 'paper');
  const hold = path.join(base, 'never-released');
  const stub = compilerStub(base, { behaviors: { first: { holdFile: hold } } }), restorePath = stub.install();
  const manuscripts = new Manuscripts({ watch: false, compileWatchdogMs: 500, postStepTimeoutMs: 500 });
  try {
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'main.tex'), paperText('First wording.'));
    const paper = gitPaper(root); paper.git('add', '.'); paper.commit();
    await manuscripts.state('paper', root);
    await waitUntil(() => stubCounts(stub).started === 1, 'compile did not start');
    const failed = await untilReady(manuscripts, 'paper', root);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.errorReport?.kind, 'timeout');
    assert.equal(failed.errorReport?.step, 'Compile');
    assert.match(failed.errorReport?.message ?? '', /without progress/);
    const task = manuscripts.taskCenter.list().find(item => item.status === 'failed');
    assert.ok(task, 'quiet compile did not reach a terminal state');
    assert.equal(task.errorReport?.kind, 'timeout');
    await waitUntil(() => stubCounts(stub).cancelled === 1, 'quiet compiler was not stopped');
  } finally {
    manuscripts.forgetProject('paper');
    await sleep(100);
    restorePath();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a post-step failure after the PDF exists reports PDF ready, fails the task and releases the slot', { timeout: 30000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-poststep-')), root = path.join(base, 'paper');
  const stub = compilerStub(base, { behaviors: { first: { badPdf: true } } }), restorePath = stub.install();
  const manuscripts = new Manuscripts({ watch: false, compileWatchdogMs: 5000, postStepTimeoutMs: 5000 });
  try {
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'main.tex'), paperText('First wording.'));
    const paper = gitPaper(root); paper.git('add', '.'); paper.commit();
    await manuscripts.state('paper', root);
    await waitUntil(() => stubCounts(stub).started === 1, 'compile did not start');
    const failed = await untilReady(manuscripts, 'paper', root);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.errorReport?.step, 'Preview finalization');
    assert.match(failed.errorReport?.message ?? '', /PDF was produced/);
    assert.match(failed.errorReport?.message ?? '', /finalizing the preview failed/);
    const task = manuscripts.taskCenter.list().find(item => item.status === 'failed');
    assert.ok(task, 'post-step failure did not fail the task');
    assert.equal(task.errorReport?.step, 'Preview finalization');
    assert.ok(task.logs.some(line => line.message === 'PDF ready; preparing preview.'));
    assert.equal(manuscripts.taskCenter.snapshot().active, 0);
    fs.writeFileSync(path.join(root, 'main.tex'), paperText('Second wording.'));
    await manuscripts.state('paper', root, true);
    const retry = await untilReady(manuscripts, 'paper', root);
    assert.equal(retry.status, 'ready', retry.error);
    assert.equal(stubCounts(stub).started, 2);
    assert.equal(stubCounts(stub).done, 2);
    assert.equal(stubCounts(stub).cancelled, 0);
  } finally {
    manuscripts.forgetProject('paper');
    await sleep(100);
    restorePath();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('reconcileTasks clears zombie running compile tasks and leaves active builds alone', { timeout: 30000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-reconcile-')), root = path.join(base, 'paper');
  const hold = path.join(base, 'release');
  const stub = compilerStub(base, { behaviors: { first: { holdFile: hold, progress: true } } }), restorePath = stub.install();
  const manuscripts = new Manuscripts({ watch: false, compileWatchdogMs: 0, postStepTimeoutMs: 0 });
  try {
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'main.tex'), paperText('First wording.'));
    const paper = gitPaper(root); paper.git('add', '.'); paper.commit();
    await manuscripts.state('paper', root);
    await waitUntil(() => stubCounts(stub).started === 1, 'compile did not start');
    await waitUntil(() => manuscripts.taskCenter.list().some(task => task.status === 'running'), 'compile task did not start');
    const live = manuscripts.taskCenter.list().find(task => task.status === 'running')!;
    const internal = manuscripts as unknown as { buildTasks: Set<string> };
    const zombie = manuscripts.taskCenter.begin({ document: 'forgotten.tex', type: 'compile', status: 'running', stage: 'compiling' });
    internal.buildTasks.add(zombie.id);
    manuscripts.reconcileTasks();
    const cleared = manuscripts.taskCenter.get(zombie.id);
    assert.equal(cleared?.status, 'failed');
    assert.equal(cleared?.errorReport?.kind, 'timeout');
    assert.match(cleared?.errorReport?.message ?? '', /stale running task was cleared/);
    assert.match(cleared?.errorReport?.next ?? '', /Compile/);
    assert.equal(manuscripts.taskCenter.get(live.id)?.status, 'running', 'active build task was cleared');
    assert.equal(manuscripts.taskCenter.snapshot().active, 1);
    fs.writeFileSync(hold, 'go');
    const final = await untilReady(manuscripts, 'paper', root);
    assert.equal(final.status, 'ready', final.error);
    assert.equal(manuscripts.taskCenter.get(live.id)?.status, 'succeeded');
    assert.equal(manuscripts.taskCenter.snapshot().active, 0);
  } finally {
    manuscripts.forgetProject('paper');
    await sleep(100);
    restorePath();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('force starts a new compile on a ready shared slot and concurrent forces coalesce', { timeout: 60000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-force-ready-')), root = path.join(base, 'paper');
  const stub = compilerStub(base, { behaviors: { first: { delayMs: 1200 } } }), restorePath = stub.install();
  const manuscripts = new Manuscripts({ watch: false });
  try {
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'main.tex'), paperText('First wording.'));
    const paper = gitPaper(root); paper.git('add', '.'); paper.commit();
    const internal = manuscripts as unknown as { builds: Map<string, { status: string; tree: string; key?: string; forced?: boolean; error?: string }> };
    await Promise.all([manuscripts.state('a', root), manuscripts.state('b', root)]);
    await waitUntil(() => internal.builds.get('a') === internal.builds.get('b'), 'sessions did not share one build');
    const first = await untilReady(manuscripts, 'a', root);
    assert.equal(first.status, 'ready', first.error);
    assert.equal(internal.builds.get('a'), internal.builds.get('b'));
    assert.equal(stubCounts(stub).started, 1);
    const firstKey = first.key;
    const forcing = await manuscripts.state('a', root, true);
    assert.equal(forcing.build.status, 'building');
    await waitUntil(() => stubCounts(stub).started >= 2, 'force did not start a new compile');
    const second = await untilReady(manuscripts, 'a', root);
    assert.equal(second.status, 'ready', second.error);
    assert.notEqual(second.key, firstKey, 'forced compile produced a fresh preview');
    assert.equal(stubCounts(stub).started, 2, 'force on ready same-tree slot started exactly one compile');
    assert.equal(internal.builds.get('a'), internal.builds.get('b'));
    assert.equal(internal.builds.get('a')!.forced, true);
    const secondKey = second.key;
    const [forceA, forceB] = await Promise.all([manuscripts.state('a', root, true), manuscripts.state('b', root, true)]);
    assert.equal(forceA.build.status, 'building');
    assert.equal(forceB.build.status, 'building');
    await waitUntil(() => stubCounts(stub).started >= 3, 'concurrent forced compile did not start');
    const third = await untilReady(manuscripts, 'a', root);
    assert.equal(third.status, 'ready', third.error);
    assert.notEqual(third.key, secondKey);
    assert.equal(stubCounts(stub).started, 3, 'concurrent force requests coalesced into one compile');
    assert.equal(internal.builds.get('a'), internal.builds.get('b'));
    const cached = await new Builder(loadProject(root), new Repo(root)).build(await workingTree(root));
    assert.equal(cached.tree, third.tree, 'ordinary cache lookup reuses the latest forced result');
    assert.equal(stubCounts(stub).started, 3, 'cache lookup did not launch another compile');
    const counts = stubCounts(stub);
    assert.equal(counts.done, 3);
    assert.equal(counts.cancelled, 0);
  } finally {
    manuscripts.forgetProject('a');
    manuscripts.forgetProject('b');
    await sleep(100);
    restorePath();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('force supersedes a building non-forced shared slot and old output cannot overwrite it', { timeout: 30000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-force-building-')), root = path.join(base, 'paper');
  // Both compilers see the same tree. Only release the replacement after the old process exits.
  const hold = path.join(base, 'release');
  const stub = compilerStub(base, { behaviors: { first: { holdFile: hold } } }), restorePath = stub.install();
  const manuscripts = new Manuscripts({ watch: false });
  try {
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'main.tex'), paperText('First wording.'));
    const paper = gitPaper(root); paper.git('add', '.'); paper.commit();
    const internal = manuscripts as unknown as { builds: Map<string, { status: string; tree: string; key?: string; forced?: boolean; stop?: AbortController }> };
    const initial = await manuscripts.state('paper', root);
    assert.equal(initial.build.status, 'building');
    const oldBuild = internal.builds.get('paper')!;
    await waitUntil(() => stubCounts(stub).started === 1, 'initial compile did not start');
    const firstStart = stub.events().find(event => event.kind === 'start')!;
    const forced = await manuscripts.state('paper', root, true);
    assert.equal(forced.build.status, 'building');
    assert.equal(oldBuild.stop?.signal.aborted, true, 'old compiler was not cancelled');
    assert.notEqual(internal.builds.get('paper'), oldBuild, 'forced build did not replace the old build');
    assert.equal(internal.builds.get('paper')?.forced, true);
    await waitUntil(() => stubCounts(stub).started === 2, 'forced compile did not start');
    await waitUntil(() => !processAlive(firstStart.pid), 'superseded compiler did not exit', 5000);
    const replacement = stub.events().filter(event => event.kind === 'start')[1];
    assert.notEqual(replacement.pid, firstStart.pid);
    assert.equal(stubCounts(stub).done, 0, 'a compiler finished before release');
    fs.writeFileSync(hold, '');
    const final = await untilReady(manuscripts, 'paper', root);
    assert.equal(final.status, 'ready', final.error);
    assert.equal(internal.builds.get('paper')?.forced, true);
    assert.equal(internal.builds.get('paper')?.tree, initial.build.tree);
    assert.notEqual(internal.builds.get('paper'), oldBuild, 'old result overwrote the newer forced build');
    assert.equal(stubCounts(stub).started, 2);
    const counts = stubCounts(stub);
    assert.equal(counts.cancelled, 1);
    assert.equal(counts.done, 1);
    assert.equal(counts.failed, 0);
    assert.equal(stub.events().find(event => event.kind === 'done')?.pid, replacement.pid);
  } finally {
    manuscripts.forgetProject('paper');
    await sleep(100);
    restorePath();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('switching documents keeps a shared build for remaining subscribers and cancels it for the last', { timeout: 30000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-doc-switch-')), root = path.join(base, 'paper'), hold = path.join(base, 'release');
  const stub = compilerStub(base, { behaviors: { first: { holdFile: hold } } }), restorePath = stub.install();
  const manuscripts = new Manuscripts({ watch: false });
  try {
    fs.mkdirSync(path.join(root, 'one'), { recursive: true });
    fs.mkdirSync(path.join(root, 'two'), { recursive: true });
    fs.writeFileSync(path.join(root, 'one', 'main.tex'), paperText('First wording.'));
    fs.writeFileSync(path.join(root, 'two', 'main.tex'), paperText('Second wording.'));
    const paper = gitPaper(root); paper.git('add', '.'); paper.commit();
    writeSettings(root, { main: 'one/main.tex', source_dir: '' });
    const internal = manuscripts as unknown as {
      builds: Map<string, { status: string; tree: string; key?: string; document?: string; stop?: AbortController }>;
      buildSlots: Map<string, { build: { status: string; stop?: AbortController }; sessions: Set<string>; closed?: boolean }>;
    };
    await Promise.all([manuscripts.state('a', root), manuscripts.state('b', root)]);
    await waitUntil(() => internal.builds.get('a') === internal.builds.get('b'), 'sessions did not share the old document build');
    const oldBuild = internal.builds.get('a')!;
    await waitUntil(() => stubCounts(stub).started === 1, 'old document compile did not start');
    const firstStart = stub.events().find(event => event.kind === 'start')!;
    writeSettings(root, { main: 'two/main.tex', source_dir: '' });
    await manuscripts.documentChanged('a', root, 'two/main.tex');
    assert.equal(internal.builds.get('b'), oldBuild, 'remaining subscriber keeps the old document build');
    assert.equal(oldBuild.stop?.signal.aborted, false, 'switching one session cancelled the shared build');
    const oldSlot = [...internal.buildSlots.values()].find(slot => slot.build === oldBuild)!;
    assert.deepEqual([...oldSlot.sessions], ['b']);
    assert.equal(processAlive(firstStart.pid), true);
    const changed = await untilReady(manuscripts, 'a', root);
    assert.equal(changed.status, 'ready', changed.error);
    assert.equal(changed.document, 'two/main.tex');
    assert.deepEqual(stub.entries().map(entry => entry.label), ['first', 'second']);
    assert.equal(oldBuild.status, 'building');
    await manuscripts.documentChanged('b', root, 'two/main.tex');
    assert.equal(oldBuild.stop?.signal.aborted, true, 'last subscriber leaving did not cancel the old compile');
    await waitUntil(() => !processAlive(firstStart.pid), 'old document compiler did not exit', 5000);
    assert.equal([...internal.buildSlots.values()].some(slot => slot.build === oldBuild), false, 'old document slot was not retired');
    await waitUntil(() => internal.builds.get('b') === internal.builds.get('a'), 'new document build was not shared', 5000);
    const finalB = await untilReady(manuscripts, 'b', root);
    assert.equal(finalB.status, 'ready', finalB.error);
    assert.equal(internal.buildSlots.size, 1, 'document switches left an orphan slot');
    assert.deepEqual(stub.entries().map(entry => entry.label), ['first', 'second'], 'document switch launched an extra compile');
    const counts = stubCounts(stub);
    assert.equal(counts.started, 2);
    assert.equal(counts.cancelled, 1);
    assert.equal(counts.done, 1);
  } finally {
    manuscripts.forgetProject('a');
    manuscripts.forgetProject('b');
    await sleep(100);
    restorePath();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('forgetProject cancels a shared build only when its last subscriber leaves', { timeout: 30000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-forget-last-')), root = path.join(base, 'paper'), hold = path.join(base, 'release');
  const stub = compilerStub(base, { behaviors: { first: { holdFile: hold } } }), restorePath = stub.install();
  const manuscripts = new Manuscripts({ watch: false });
  try {
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'main.tex'), paperText('First wording.'));
    const paper = gitPaper(root); paper.git('add', '.'); paper.commit();
    const internal = manuscripts as unknown as {
      builds: Map<string, { status: string; stop?: AbortController }>;
      buildSlots: Map<string, { sessions: Set<string> }>;
    };
    await Promise.all([manuscripts.state('a', root), manuscripts.state('b', root)]);
    await waitUntil(() => stubCounts(stub).started === 1, 'shared compile did not start');
    const shared = internal.builds.get('a')!;
    assert.equal(shared, internal.builds.get('b'));
    const pid = stub.events().find(event => event.kind === 'start')!.pid;
    manuscripts.forgetProject('a');
    assert.equal(internal.builds.has('a'), false);
    assert.equal(internal.builds.get('b'), shared);
    assert.equal(shared.stop?.signal.aborted, false, 'forgetting one subscriber cancelled the shared build');
    assert.deepEqual([...[...internal.buildSlots.values()][0].sessions], ['b']);
    assert.equal(processAlive(pid), true);
    manuscripts.forgetProject('b');
    assert.equal(internal.builds.has('b'), false);
    assert.equal(internal.buildSlots.size, 0, 'forgotten project left an orphan slot');
    assert.equal(shared.stop?.signal.aborted, true, 'last subscriber did not cancel the shared compile');
    await waitUntil(() => !processAlive(pid), 'cancelled compiler did not exit', 5000);
    const counts = stubCounts(stub);
    assert.equal(counts.started, 1);
    assert.equal(counts.cancelled, 1);
    assert.equal(counts.done, 0);
  } finally {
    manuscripts.forgetProject('a');
    manuscripts.forgetProject('b');
    await sleep(100);
    restorePath();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a deleted repository falls back to bounded polling and recovers its watcher on the next read after retry', { timeout: 30000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-watch-recover-')), root = path.join(base, 'paper');
  const stub = compilerStub(base), restorePath = stub.install();
  const manuscripts = new Manuscripts({ watchDebounceMs: 50, watchMaxWaitMs: 200, snapshotFallbackMs: 3000 });
  try {
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'main.tex'), paperText('First wording.'));
    const paper = gitPaper(root); paper.git('add', '.'); paper.commit();
    const first = await untilReady(manuscripts, 'paper', root);
    assert.equal(first.status, 'ready', first.error);
    const internal = manuscripts as unknown as {
      watchers: Map<string, { healthy: boolean; retryAt: number; lastSnapshot: number; watch?: { close: () => Promise<void> } }>;
      rootWatches: Map<string, unknown>;
      snapshotResult: (...args: any[]) => Promise<{ tree: string; order: number }>;
    };
    const entry = internal.watchers.get('paper')!;
    assert.ok(entry.watch && entry.healthy);
    assert.equal(internal.rootWatches.size, 1);
    fs.rmSync(root, { recursive: true, force: true });
    await waitUntil(() => !entry.healthy && !entry.watch, 'deleted directory did not mark the watcher unhealthy');
    assert.equal(internal.rootWatches.size, 0, 'deleted directory left the shared watcher behind');
    assert.ok(entry.retryAt > Date.now(), 'watcher retry was not scheduled for a later client read');
    // Hold the retry boundary across real Git and compiler work on busy hosts.
    entry.retryAt = Number.POSITIVE_INFINITY;
    let scans = 0;
    const originalSnapshotResult = internal.snapshotResult.bind(manuscripts);
    internal.snapshotResult = (...args: any[]) => { scans++; return originalSnapshotResult(...args); };
    await sleep(150);
    assert.equal(scans, 0, 'watcher failure started a background retry scan');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'main.tex'), paperText('Second wording.'));
    const recreated = gitPaper(root); recreated.git('add', '.'); recreated.commit();
    while (Date.now() - entry.lastSnapshot < 1000) await sleep(25);
    assert.ok(Date.now() < entry.retryAt, 'fallback polling ran after the watcher retry window');
    await manuscripts.state('paper', root);
    const second = await untilReady(manuscripts, 'paper', root);
    assert.equal(second.status, 'ready', second.error);
    assert.notEqual(second.tree, first.tree);
    assert.equal(entry.healthy, false, 'watcher reopened before retryAt');
    assert.equal(internal.rootWatches.size, 0);
    assert.deepEqual(stub.entries().map(entry => entry.label), ['first', 'second']);
    entry.retryAt = Date.now();
    await manuscripts.state('paper', root);
    assert.equal(entry.healthy, true, 'next read after retryAt did not reopen the watcher');
    assert.ok(entry.watch);
    assert.equal(internal.rootWatches.size, 1);
    fs.writeFileSync(path.join(root, 'main.tex'), paperText('Third wording.'));
    let cached = manuscripts.cachedBuild('paper')!;
    for (let attempt = 0; attempt < 200 && !(cached?.status === 'ready' && cached.tree !== second.tree); attempt++) {
      await sleep(25);
      cached = manuscripts.cachedBuild('paper')!;
    }
    assert.equal(cached.status, 'ready', cached.error ?? undefined);
    assert.notEqual(cached.tree, second.tree, 'recovered watcher did not observe the new edit');
    assert.deepEqual(stub.entries().map(entry => entry.label), ['first', 'second', 'third']);
  } finally {
    manuscripts.forgetProject('paper');
    await sleep(100);
    restorePath();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('edit burst during slow compiles counts cancellations and final preview latency', { timeout: 30000 }, async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-burst-counts-')), root = path.join(base, 'paper');
  const stub = compilerStub(base, { behaviors: {
    // Only cancellation can end the superseded compilers, regardless of host speed.
    v1: { holdFile: path.join(base, 'hold-v1') },
    v2: { holdFile: path.join(base, 'hold-v2') },
    v4: { delayMs: 250 },
  } }), restorePath = stub.install();
  const manuscripts = new Manuscripts({ watchDebounceMs: 100, watchMaxWaitMs: 300 });
  const source = (label: string) => `\\documentclass{article}\n% stub:${label}\n\\begin{document}\n${label} wording.\n\\end{document}\n`;
  try {
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'main.tex'), source('v0'));
    const paper = gitPaper(root); paper.git('add', '.'); paper.commit();
    const initial = await untilReady(manuscripts, 'paper', root);
    assert.equal(initial.status, 'ready', initial.error);
    fs.writeFileSync(path.join(root, 'main.tex'), source('v1'));
    const tree1 = await workingTree(root);
    await waitUntil(() => stub.events().some(event => event.kind === 'start' && event.label === 'v1') && manuscripts.cachedBuild('paper')?.tree === tree1, 'first slow compile did not start');
    assert.equal(manuscripts.cachedBuild('paper')?.status, 'building');
    fs.writeFileSync(path.join(root, 'main.tex'), source('v2'));
    const tree2 = await workingTree(root);
    await waitUntil(() => stub.events().some(event => event.kind === 'start' && event.label === 'v2') && manuscripts.cachedBuild('paper')?.tree === tree2, 'second slow compile did not start');
    fs.writeFileSync(path.join(root, 'main.tex'), source('v3'));
    await sleep(30);
    fs.writeFileSync(path.join(root, 'main.tex'), source('v4'));
    const lastEditAt = Date.now();
    await waitUntil(() => {
      const build = manuscripts.cachedBuild('paper');
      return build?.status === 'ready' && build.tree !== tree1 && build.tree !== tree2 && Boolean(build.key);
    }, 'final preview did not become ready', 10000);
    const latencyMs = Date.now() - lastEditAt;
    const final = manuscripts.cachedBuild('paper')!;
    assert.equal(final.status, 'ready');
    assert.notEqual(final.tree, tree2);
    const counts = stubCounts(stub);
    t.diagnostic(`burst compile counts: started=${counts.started} done=${counts.done} cancelled=${counts.cancelled} labels=${counts.labels.join(',')}; final preview latency=${latencyMs}ms`);
    assert.deepEqual(counts.labels, ['v0', 'v1', 'v2', 'v4'], 'only the initial, superseded and final trees compiled');
    assert.equal(counts.started, 4);
    assert.equal(counts.done, 2);
    assert.equal(counts.cancelled, 2);
    assert.equal(counts.failed, 0);
    assert.ok(latencyMs >= 250, `final preview latency ${latencyMs}ms did not include debounce and compile time`);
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

test('a fresh server session publishes the cached PDF without compiling again', { timeout: 30000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-cache-hit-')), root = path.join(base, 'paper');
  const stub = compilerStub(base), restorePath = stub.install();
  const first = new Manuscripts({ watch: false });
  try {
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'main.tex'), paperText('First wording.'));
    const paper = gitPaper(root); paper.git('add', '.'); paper.commit();
    const built = await untilReady(first, 'paper', root);
    assert.equal(built.status, 'ready', built.error);
    assert.equal(stub.entries().length, 1);
    first.forgetProject('paper');
    await sleep(50);
    const fresh = new Manuscripts({ watch: false });
    try {
      const reopened = await fresh.state('paper', root);
      assert.equal(reopened.build.status, 'ready', 'unchanged source reopened as a ready PDF');
      assert.equal(reopened.build.key, built.key, 'the cached build key is reused');
      assert.equal(stub.entries().length, 1, 'no new compiler process ran');
    } finally { fresh.forgetProject('paper'); await sleep(50); }
  } finally {
    first.forgetProject('paper');
    restorePath();
    await sleep(100);
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a changed source keeps the previous PDF visible while compiling', { timeout: 30000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-previous-pdf-')), root = path.join(base, 'paper'), hold = path.join(base, 'release');
  const stub = compilerStub(base, { behaviors: { second: { holdFile: hold } } }), restorePath = stub.install();
  const manuscripts = new Manuscripts({ watch: false });
  try {
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'main.tex'), paperText('First wording.'));
    const paper = gitPaper(root); paper.git('add', '.'); paper.commit();
    const built = await untilReady(manuscripts, 'paper', root);
    assert.equal(built.status, 'ready', built.error);
    fs.writeFileSync(path.join(root, 'main.tex'), paperText('Second wording.'));
    await manuscripts.refresh('paper', root);
    const compiling = (await manuscripts.state('paper', root)).build;
    assert.equal(compiling.status, 'building');
    assert.equal(compiling.key, built.key, 'the previous PDF key stays available while compiling');
    const internal = manuscripts.cachedBuild('paper')!;
    assert.ok(internal.pdf && fs.existsSync(internal.pdf), 'the previous PDF file stays on disk');
    fs.writeFileSync(hold, '');
    const ready = await untilReady(manuscripts, 'paper', root, build => build.tree !== built.tree);
    assert.equal(ready.status, 'ready', ready.error);
    assert.notEqual(ready.key, built.key);
    assert.deepEqual(stub.entries().map(entry => entry.label), ['first', 'second']);
  } finally {
    manuscripts.forgetProject('paper');
    restorePath();
    await sleep(100);
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('workingTree ignores compiler artifacts but keeps figure PDFs', { timeout: 30000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-snapshot-')), root = path.join(base, 'paper');
  try {
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'main.tex'), paperText('First wording.'));
    const paper = gitPaper(root); paper.git('add', '.'); paper.commit();
    const clean = await workingTree(root);
    fs.writeFileSync(path.join(root, 'main.aux'), 'aux');
    fs.writeFileSync(path.join(root, 'main.log'), 'log');
    fs.writeFileSync(path.join(root, 'main.pdf'), '%PDF');
    fs.writeFileSync(path.join(root, 'main.synctex.gz'), 'sync');
    assert.equal(await workingTree(root), clean, 'unignored build artifacts do not change the tree');
    fs.mkdirSync(path.join(root, 'figures'));
    fs.writeFileSync(path.join(root, 'figures', 'plot.pdf'), '%PDF');
    assert.notEqual(await workingTree(root), clean, 'a figure PDF stays part of the snapshot');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
