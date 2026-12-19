import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Manuscripts } from '../src/server/manuscript.ts';
import { debounceLatest, ignoredWatchPath } from '../src/server/manuscript-watch.ts';
import { writeSettings } from '../engine/src/core/config.ts';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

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
    let build = (await manuscripts.state('paper', root)).build;
    for (let attempt = 0; build.status === 'building' && attempt < 100; attempt++) {
      await sleep(25);
      build = (await manuscripts.state('paper', root)).build;
    }
    assert.equal(build.status, 'ready', build.error);
    const firstTree = build.tree;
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
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('an edit mid-compile supersedes the running build instead of queueing behind it', { skip: process.platform === 'win32' && 'uses a POSIX compiler stub', timeout: 60000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-supersede-')), root = path.join(base, 'paper'), bin = path.join(base, 'bin');
  const calls = path.join(base, 'calls'), previousPath = process.env.PATH;
  const manuscripts = new Manuscripts({ watch: false });
  const paper = (wording: string) => `\\documentclass{article}\n\\begin{document}\n${wording}\n\\end{document}\n`;
  try {
    fs.mkdirSync(root); fs.mkdirSync(bin);
    fs.writeFileSync(path.join(root, 'main.tex'), paper('First wording.'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
    git('init', '-q'); git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Paper');
    // A compiler stub: the first wording compiles slowly, later ones at
    // once, each producing the bundled example PDF and an empty log.
    const fixturePdf = path.join(process.cwd(), 'examples/papilot-paper/preview/main.pdf');
    fs.writeFileSync(path.join(bin, 'pdflatex'), '#!/bin/sh\necho "pdfTeX stub"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'latexmk'), `#!${process.execPath}
const fs = require('node:fs');
const source = fs.readFileSync('main.tex', 'utf8');
fs.appendFileSync(${JSON.stringify(calls)}, (source.includes('First') ? 'first' : 'second') + '\\n');
const finish = () => {
  fs.mkdirSync('build', { recursive: true });
  fs.copyFileSync(${JSON.stringify(fixturePdf)}, 'build/main.pdf');
  fs.writeFileSync('build/main.log', '');
  fs.writeFileSync('build/main.aux', '');
};
if (source.includes('First')) setTimeout(finish, 10000); else finish();
`, { mode: 0o755 });
    process.env.PATH = bin + path.delimiter + previousPath;
    const started = Date.now();
    const first = (await manuscripts.state('paper', root)).build;
    assert.equal(first.status, 'building');
    // Wait until the slow compile is actually running, then edit.
    for (let attempt = 0; attempt < 200 && !(fs.existsSync(calls) && fs.readFileSync(calls, 'utf8').includes('first')); attempt++) await sleep(25);
    assert.ok(fs.existsSync(calls), 'the first compile started');
    fs.writeFileSync(path.join(root, 'main.tex'), paper('Second wording.'));
    await manuscripts.refresh('paper', root);
    let build = manuscripts.cachedBuild('paper');
    for (let attempt = 0; attempt < 400 && build?.status === 'building'; attempt++) {
      await sleep(25);
      build = manuscripts.cachedBuild('paper');
    }
    assert.equal(build?.status, 'ready', build?.error ?? undefined);
    assert.notEqual(build?.tree, first.tree, 'the ready build is the edited tree');
    assert.deepEqual(fs.readFileSync(calls, 'utf8').trim().split('\n'), ['first', 'second'],
      'the superseded compile was cancelled and only the newest tree compiled after it');
    assert.ok(Date.now() - started < 9000, 'the edit did not wait for the slow compile to finish');
  } finally {
    process.env.PATH = previousPath;
    manuscripts.forgetProject('paper');
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('the uncommitted comparison reuses the preview build instead of recompiling under a dated key', { skip: process.platform === 'win32' && 'uses a POSIX compiler stub', timeout: 60000 }, async () => {
  const { Changes } = await import('../src/server/changes.ts');
  const { workingTree } = await import('../src/server/manuscript.ts');
  const { Builder } = await import('../engine/src/core/build.ts');
  const { loadProject } = await import('../engine/src/core/config.ts');
  const { Repo } = await import('../engine/src/core/git.ts');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-shared-cache-')), root = path.join(base, 'paper'), bin = path.join(base, 'bin');
  const calls = path.join(base, 'calls'), previousPath = process.env.PATH;
  const paper = (wording: string) => `\\documentclass{article}\n\\begin{document}\n${wording}\n\\end{document}\n`;
  try {
    fs.mkdirSync(root); fs.mkdirSync(bin);
    fs.writeFileSync(path.join(root, 'main.tex'), paper('First wording.'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
    git('init', '-q'); git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Paper');
    const fixturePdf = path.join(process.cwd(), 'examples/papilot-paper/preview/main.pdf');
    fs.writeFileSync(path.join(bin, 'pdflatex'), '#!/bin/sh\necho "pdfTeX stub"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'latexmk'), `#!${process.execPath}
const fs = require('node:fs');
const source = fs.readFileSync('main.tex', 'utf8');
fs.appendFileSync(${JSON.stringify(calls)}, (source.includes('First') ? 'first' : 'second') + '\\n');
fs.mkdirSync('build', { recursive: true });
fs.copyFileSync(${JSON.stringify(fixturePdf)}, 'build/main.pdf');
fs.writeFileSync('build/main.log', '');
fs.writeFileSync('build/main.aux', '');
`, { mode: 0o755 });
    process.env.PATH = bin + path.delimiter + previousPath;
    // The ordinary preview compiles the committed tree once.
    const builder = new Builder(loadProject(root), new Repo(root));
    await builder.build(await workingTree(root));
    assert.deepEqual(fs.readFileSync(calls, 'utf8').trim().split('\n'), ['first']);
    fs.writeFileSync(path.join(root, 'main.tex'), paper('Second wording.'));
    const changes = new Changes(path.join(base, 'changes'));
    let page = await changes.state('paper', root, 'token');
    for (let attempt = 0; attempt < 400 && page.state === 'building'; attempt++) {
      await sleep(25);
      page = await changes.state('paper', root, 'token');
    }
    assert.notEqual(page.state, 'build_failed', JSON.stringify(page.job));
    assert.deepEqual(fs.readFileSync(calls, 'utf8').trim().split('\n'), ['first', 'second'],
      'only the edited side compiled; the baseline came from the preview cache');
  } finally {
    process.env.PATH = previousPath;
    fs.rmSync(base, { recursive: true, force: true });
  }
});
