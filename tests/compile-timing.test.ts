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
