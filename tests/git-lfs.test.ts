import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Repo, parseLfsPointer } from '../engine/src/core/git.ts';

// Git LFS papers: history holds pointers, exports and manuscript writes
// hold real bytes, and nothing Papilot commits puts a figure body into
// Git history. Skipped where git-lfs is not installed; CI asserts git-lfs
// is present so this coverage cannot silently drop there.
const lfs = spawnSync('git', ['lfs', 'version'], { encoding: 'utf8' }).status === 0;
const skip = lfs ? false : 'git-lfs is not installed';

// A real 1x1 PNG: a figure a compiler can include.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

function fixture(figure = PNG, storage: 'default' | 'absolute' | 'relative' = 'default') {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-lfs-')), root = path.join(base, 'repo');
  fs.mkdirSync(path.join(root, 'figures'), { recursive: true });
  // Keep the host's global and system Git config (filters, attribute
  // includes) out of the fixtures, so a missing local filter is missing.
  const savedEnv = Object.fromEntries(['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'].map(k => [k, process.env[k]]));
  process.env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  const restore = () => {
    for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  };
  const repo = new Repo(root);
  repo.run(['init', '-q']);
  repo.run(['config', 'user.name', 'Test']);
  repo.run(['config', 'user.email', 'test@localhost']);
  repo.run(['config', 'commit.gpgsign', 'false']);
  if (storage !== 'default') repo.run(['config', '--local', 'lfs.storage', storage === 'absolute' ? path.join(base, 'custom storage') : 'custom-lfs']);
  // The filters `git lfs install --local` writes, without its hooks.
  for (const [key, value] of [
    ['filter.lfs.clean', 'git-lfs clean -- %f'],
    ['filter.lfs.smudge', 'git-lfs smudge -- %f'],
    ['filter.lfs.process', 'git-lfs filter-process'],
    ['filter.lfs.required', 'true'],
  ]) repo.run(['config', key, value]);
  fs.writeFileSync(path.join(root, '.gitattributes'), '*.png filter=lfs diff=lfs merge=lfs -text\n');
  fs.writeFileSync(path.join(root, 'figures/plot.png'), figure);
  fs.writeFileSync(path.join(root, 'main.tex'), 'Original.\\n');
  repo.run(['add', '.']);
  repo.run(['commit', '-qm', 'Paper with an LFS figure']);
  return { base, root, repo, figure, close: () => { restore(); fs.rmSync(base, { recursive: true, force: true }); fs.rmSync(path.join(path.dirname(base), path.basename(base) + '-peer'), { recursive: true, force: true }); } };
}

function objectPath(repo: Repo, oid: string) {
  return path.join(repo.gitDir(), 'lfs', 'objects', oid.slice(0, 2), oid.slice(2, 4), oid);
}

function pointerOf(repo: Repo, rev: string, file = 'figures/plot.png') {
  return parseLfsPointer(repo.blob(rev, file))!;
}

function writePeer(f: ReturnType<typeof fixture>) {
  // A peer checkout with its own LFS store, as a remote holds objects.
  const peer = path.join(path.dirname(f.base), path.basename(f.base) + '-peer');
  fs.cpSync(f.root, peer, { recursive: true });
  // Make sure the object is in the peer's store (some Git for Windows
  // setups clean lazily or keep it under a different root).
  fs.mkdirSync(path.join(peer, '.git/lfs/objects'), { recursive: true });
  const head = f.repo.rev('HEAD'), pointer = pointerOf(f.repo, head);
  const target = path.join(peer, '.git/lfs/objects', pointer.oid.slice(0, 2), pointer.oid.slice(2, 4), pointer.oid);
  if (!fs.existsSync(target)) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, f.figure);
  }
  return peer;
}

test('parseLfsPointer accepts pointers and rejects ordinary content', () => {
  const pointer = Buffer.from('version https://git-lfs.github.com/spec/v1\noid sha256:' + 'a'.repeat(64) + '\nsize 123\n');
  assert.deepEqual(parseLfsPointer(pointer), { oid: 'a'.repeat(64), size: 123 });
  assert.equal(parseLfsPointer(Buffer.from('version https://git-lfs.github.com/spec/v1\nnot a pointer\n')), null);
  assert.equal(parseLfsPointer(Buffer.alloc(2048, 1)), null);
  assert.equal(parseLfsPointer(null), null);
  // Extension lines sort before oid in the pointer format.
  const extended = Buffer.from('version https://git-lfs.github.com/spec/v1\next-0-foo 1 sha256:' + 'b'.repeat(64) + '\noid sha256:' + 'a'.repeat(64) + '\nsize 123\n');
  assert.deepEqual(parseLfsPointer(extended), { oid: 'a'.repeat(64), size: 123 });
});

test('a pointer change is one whole diff unit, never separable lines', async () => {
  const { unitsOf } = await import('../engine/src/core/changes.ts');
  const pointer = (oid: string, size: number) => Buffer.from(`version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize ${size}\n`);
  const units = unitsOf(['plot.png'],
    { 'plot.png': pointer('a'.repeat(64), 100) },
    { 'plot.png': pointer('b'.repeat(64), 200) }, () => false);
  assert.equal(units.length, 1);
  assert.equal(units[0].whole_file, true);
  assert.equal(units[0].kind, 'binary');
});

for (const storage of ['default', 'absolute', 'relative'] as const) {
  test(`LFS ${storage} storage serves manuscript and task exports without shadow objects`, { skip }, async () => {
    const { App } = await import('../engine/src/server.ts');
    const f = fixture(PNG, storage), saved = process.env.PAPILOT_WORKTREES;
    process.env.PAPILOT_WORKTREES = path.join(f.base, 'tasks');
    let app: InstanceType<typeof App> | undefined;
    try {
      const file = 'figures/plot.png', head = f.repo.rev('HEAD');
      const pointer = pointerOf(f.repo, head);
      const offline = new Repo(f.root);
      offline.lfsBinary = () => null;
      assert.deepEqual(offline.expandLfs(f.repo.blob(head, file), file, false), PNG);
      assert.throws(() => offline.treeWith(head, { [file]: PNG }), /git-lfs is not installed/);
      fs.writeFileSync(path.join(f.root, 'main.tex'), '\\documentclass{article}\n\\begin{document}Paper.\\end{document}\n');
      app = new App(f.root);
      await app.ready;
      const task = await app.tasks.createAsync('figure', 'Edit figure', [], ['figures'], true);
      const repo = new Repo(task.worktree);
      assert.deepEqual(fs.readFileSync(path.join(task.worktree, file)), PNG);
      const edited = Buffer.concat([PNG, Buffer.from('task')]);
      fs.writeFileSync(path.join(task.worktree, file), edited);
      const snap = await app.tasks.snapshotAsync(task);
      assert.notEqual(pointerOf(repo, snap).oid, pointer.oid);
      const before = path.join(f.base, 'before'), after = path.join(f.base, 'after');
      await Promise.all([f.repo.export(head, '', before), repo.export(snap, '', after)]);
      assert.deepEqual(fs.readFileSync(path.join(before, file)), PNG);
      assert.deepEqual(fs.readFileSync(path.join(after, file)), edited);
      assert.deepEqual((await f.repo.materializedBlobsAsync(snap, [file]))[file], edited);
      const data = Buffer.alloc(256 * 1024, 7);
      const tree = await repo.treeWithAsync(snap, { [file]: data });
      assert.deepEqual(f.repo.expandLfs(repo.blob(tree, file), file, false), data);
      if (storage !== 'default') {
        for (const rev of [head, snap, tree]) assert.equal(fs.existsSync(objectPath(f.repo, pointerOf(repo, rev).oid)), false);
      }
      assert.deepEqual(fs.readFileSync(path.join(f.root, file)), PNG);
      assert.equal(f.repo.rev('HEAD'), head);
    } finally {
      if (saved === undefined) delete process.env.PAPILOT_WORKTREES; else process.env.PAPILOT_WORKTREES = saved;
      await app?.close();
      f.close();
    }
  });
}

test('LFS batches resolve storage once, observe changes and propagate configuration errors', { skip }, async () => {
  const f = fixture(PNG, 'relative');
  try {
    const run = f.repo.run.bind(f.repo), file = 'figures/plot.png', other = 'figures/other.png';
    const contents = { [file]: Buffer.alloc(4096, 1), [other]: Buffer.alloc(4096, 2) };
    const head = f.repo.rev('HEAD');
    let lookups = 0, fail = false;
    f.repo.run = (args, options) => {
      if (args.includes('lfs.storage')) {
        lookups++;
        if (fail) throw new Error('storage lookup failed');
      }
      return run(args, options);
    };
    const tree = await f.repo.treeWithAsync(head, contents);
    assert.equal(lookups, 1);
    lookups = 0;
    assert.deepEqual(await f.repo.materializedBlobsAsync(tree, [file, other]), contents);
    assert.equal(lookups, 1);
    const next = path.join(f.base, 'moved storage');
    fs.renameSync(path.join(f.repo.gitDir(), 'custom-lfs'), next);
    run(['config', '--local', 'lfs.storage', next]);
    lookups = 0;
    await f.repo.export(tree, '', path.join(f.base, 'moved'));
    assert.equal(lookups, 1);
    assert.deepEqual(fs.readFileSync(path.join(f.base, 'moved', other)), contents[other]);
    fail = true;
    await assert.rejects(f.repo.materializedBlobsAsync(tree, [file]), /storage lookup failed/);
    await assert.rejects(f.repo.treeWithAsync(head, contents), /storage lookup failed/);
  } finally { f.close(); }
});

test('a tracked .lfsconfig cannot redirect object writes', { skip }, async () => {
  const f = fixture();
  try {
    const target = path.join(f.base, 'untrusted');
    fs.writeFileSync(path.join(f.root, '.lfsconfig'), `[lfs]\n  storage = ${target.split(path.sep).join('/')}\n`);
    f.repo.run(['add', '.lfsconfig']);
    f.repo.run(['commit', '-qm', 'Include an untrusted LFS configuration']);
    const file = 'figures/plot.png', data = Buffer.concat([PNG, Buffer.from('changed')]);
    const tree = await f.repo.treeWithAsync(f.repo.rev('HEAD'), { [file]: data });
    assert.deepEqual(fs.readFileSync(objectPath(f.repo, pointerOf(f.repo, tree).oid)), data);
    assert.equal(fs.existsSync(target), false);
  } finally { f.close(); }
});

test('exports expand LFS pointers to real content, including from an earlier export', { skip }, async () => {
  const f = fixture();
  try {
    const head = f.repo.rev('HEAD');
    assert.ok(parseLfsPointer(f.repo.blob(head, 'figures/plot.png')), 'history holds a pointer');
    const first = path.join(f.base, 'first');
    await f.repo.export(head, '', first);
    assert.deepEqual(fs.readFileSync(path.join(first, 'figures/plot.png')), f.figure);
    // A second export reusing the first keeps the real bytes, and a
    // rewritten copy is never trusted over the LFS object.
    fs.writeFileSync(path.join(first, 'figures/plot.png'), 'rewritten');
    const second = path.join(f.base, 'second');
    await f.repo.export(head, '', second, { root: first, tree: f.repo.treeId(head) });
    assert.deepEqual(fs.readFileSync(path.join(second, 'figures/plot.png')), f.figure);
    const materialized = await f.repo.materializedBlobsAsync(head, ['figures/plot.png', 'main.tex']);
    assert.deepEqual(materialized['figures/plot.png'], f.figure);
    assert.equal(materialized['main.tex']?.toString(), 'Original.\\n');
  } finally { f.close(); }
});

test('a same-size rewritten export is not reused, for an LFS figure or an ordinary file', { skip }, async () => {
  const f = fixture();
  try {
    const head = f.repo.rev('HEAD'), tree = f.repo.treeId(head);
    const first = path.join(f.base, 'first');
    await f.repo.export(head, '', first);
    // Same size as the figure, different bytes.
    const corrupt = Buffer.from(f.figure);
    corrupt[corrupt.length - 1] ^= 0xff;
    assert.equal(corrupt.length, f.figure.length);
    fs.writeFileSync(path.join(first, 'figures/plot.png'), corrupt);
    // Same size as main.tex, different bytes.
    fs.writeFileSync(path.join(first, 'main.tex'), 'Original.\\n'.replace('O', 'C'));
    assert.equal(fs.statSync(path.join(first, 'main.tex')).size, 'Original.\\n'.length);
    const second = path.join(f.base, 'second');
    await f.repo.export(head, '', second, { root: first, tree });
    assert.deepEqual(fs.readFileSync(path.join(second, 'figures/plot.png')), f.figure);
    assert.equal(fs.readFileSync(path.join(second, 'main.tex'), 'utf8'), 'Original.\\n');
  } finally { f.close(); }
});

test('a same-size corrupt LFS object is refused, and verification is redone after it changes', { skip }, async () => {
  const f = fixture();
  try {
    const head = f.repo.rev('HEAD'), object = objectPath(f.repo, pointerOf(f.repo, head).oid);
    // An ordinary export verifies the object and caches that verification.
    await f.repo.export(head, '', path.join(f.base, 'ok'));
    const saved = fs.readFileSync(object);
    const corrupt = Buffer.from(saved);
    corrupt[0] ^= 0xff;
    assert.equal(corrupt.length, saved.length);
    const stamp = fs.statSync(object);
    fs.writeFileSync(object, corrupt);
    // Even with the original timestamps (a swap that leaves no stat trace),
    // the changed bytes are found and refused.
    fs.utimesSync(object, stamp.atime, stamp.mtime);
    await assert.rejects(f.repo.export(head, '', path.join(f.base, 'bad')), /corrupt[\s\S]*Remove that one file/);
    const materialized = f.repo.materializedBlobsAsync(head, ['figures/plot.png']);
    await assert.rejects(materialized, /corrupt/);
    assert.throws(() => f.repo.expandLfs(f.repo.blob(head, 'figures/plot.png'), 'figures/plot.png', false), /corrupt/);
    await assert.rejects(f.repo.treeWithAsync(head, { 'figures/plot.png': saved }), /corrupt/);
    assert.deepEqual(fs.readFileSync(object), corrupt);
    // The message names the object and does not ask to delete the store.
    await assert.rejects(f.repo.export(head, '', path.join(f.base, 'bad2')), (error: Error) => {
      assert.match(error.message, new RegExp(object.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      assert.doesNotMatch(error.message, /Delete \.git\/lfs\/objects/);
      return true;
    });
    // Restoring the original bytes makes the same Repo accept it again.
    fs.writeFileSync(object, saved);
    const again = path.join(f.base, 'again');
    await f.repo.export(head, '', again);
    assert.deepEqual(fs.readFileSync(path.join(again, 'figures/plot.png')), f.figure);
  } finally { f.close(); }
});

test('concurrent downloads of one missing object share a single fetch', { skip }, async () => {
  const f = fixture();
  try {
    const head = f.repo.rev('HEAD'), pointer = pointerOf(f.repo, head), object = objectPath(f.repo, pointer.oid);
    const peer = writePeer(f);
    fs.rmSync(object);
    f.repo.run(['remote', 'add', 'origin', peer]);
    // A slow git-lfs: the first fetch holds a gate while running, so the
    // second caller arrives while the object is still downloading.
    const bin = path.join(f.base, 'bin'), calls = path.join(f.base, 'calls'), gate = path.join(f.base, 'gate'), wait = path.join(f.base, 'wait');
    fs.mkdirSync(bin);
    const real = (f.repo as unknown as { lfsBinary(): string }).lfsBinary();
    const body = `const fs = require('node:fs');\n` +
      `fs.appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(' ') + '\\n');\n` +
      `if (process.argv.includes('fetch')) { fs.writeFileSync(${JSON.stringify(gate)}, '1'); const until = Date.now() + 6000; while (fs.existsSync(${JSON.stringify(wait)}) && Date.now() < until) {} }\n` +
      `process.exit(require('node:child_process').spawnSync(${JSON.stringify(real)}, process.argv.slice(2), { stdio: 'inherit' }).status ?? 1);\n`;
    const js = path.join(bin, 'lfs.js');
    fs.writeFileSync(js, body);
    // Windows finds git-lfs through a .cmd shim, other systems through a shebang script.
    fs.writeFileSync(path.join(bin, 'git-lfs.cmd'), `@"${process.execPath}" "${js}" %*\r\n`);
    fs.writeFileSync(path.join(bin, 'git-lfs'), `#!${process.execPath}\n${body}`, { mode: 0o755 });
    const savedPath = process.env.PATH;
    process.env.PATH = bin + path.delimiter + savedPath;
    try {
      fs.writeFileSync(wait, '1');
      const first = f.repo.export(head, '', path.join(f.base, 'first'));
      for (let i = 0; i < 300 && !fs.existsSync(gate); i++) await new Promise(resolve => setTimeout(resolve, 20));
      assert.ok(fs.existsSync(gate), 'the first fetch is running');
      const second = f.repo.export(head, '', path.join(f.base, 'second'));
      await new Promise(resolve => setTimeout(resolve, 200));
      fs.rmSync(wait);
      await Promise.all([first, second]);
      assert.deepEqual(fs.readFileSync(path.join(f.base, 'first', 'figures/plot.png')), f.figure);
      assert.deepEqual(fs.readFileSync(path.join(f.base, 'second', 'figures/plot.png')), f.figure);
      const fetches = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').filter(line => line.includes('fetch')) : [];
      assert.equal(fetches.length, 1, 'one fetch for both callers');
    } finally { process.env.PATH = savedPath; }
  } finally { f.close(); }
});

test('LFS fetches are scoped to the ref holding the figure, not every object of the remote', { skip }, async () => {
  const f = fixture();
  try {
    // A big figure that is not needed stays on the remote.
    const big = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(2048, 3)]);
    fs.writeFileSync(path.join(f.root, 'figures/big.png'), big);
    const head0 = f.repo.rev('HEAD');
    f.repo.run(['add', '.']);
    f.repo.run(['commit', '-qm', 'Add a big figure']);
    const bigPointer = pointerOf(f.repo, f.repo.rev('HEAD'), 'figures/big.png');
    const smallPointer = pointerOf(f.repo, head0);
    const peer = writePeer(f);
    // A clone-like checkout with no objects: the remote holds them.
    const clone = path.join(f.base, 'clone');
    fs.mkdirSync(clone, { recursive: true });
    const cloneRepo0 = new Repo(clone);
    cloneRepo0.run(['init', '-q']);
    cloneRepo0.run(['remote', 'add', 'origin', peer]);
    cloneRepo0.run(['fetch', '-q', 'origin']);
    const cloneRepo = new Repo(clone);
    for (const [key, value] of [
      ['filter.lfs.clean', 'git-lfs clean -- %f'], ['filter.lfs.smudge', 'git-lfs smudge -- %f'],
      ['filter.lfs.process', 'git-lfs filter-process'], ['filter.lfs.required', 'true'],
    ]) cloneRepo.run(['config', key, value]);
    fs.rmSync(path.join(clone, '.git/lfs/objects'), { recursive: true, force: true });
    await cloneRepo.export(head0, '', path.join(f.base, 'out'));
    assert.deepEqual(fs.readFileSync(path.join(f.base, 'out', 'figures/plot.png')), f.figure);
    assert.ok(fs.existsSync(objectPath(cloneRepo, smallPointer.oid)));
    // The big figure was neither fetched nor asked for.
    assert.equal(fs.existsSync(objectPath(cloneRepo, bigPointer.oid)), false);
  } finally { f.close(); }
});

test('trees built from real bytes store pointers for LFS-tracked files', { skip }, async () => {
  const f = fixture();
  try {
    const head = f.repo.rev('HEAD');
    const changed = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(32 * 1024, 9)]);
    const tree = await f.repo.treeWithAsync(head, { 'figures/plot.png': changed, 'main.tex': Buffer.from('Revised.\\n') });
    const blob = f.repo.blob(tree, 'figures/plot.png');
    assert.ok(parseLfsPointer(blob), 'the tree holds a pointer, not the figure body');
    assert.equal(parseLfsPointer(blob)?.size, changed.length);
    const out = path.join(f.base, 'out');
    await f.repo.export(tree, '', out);
    assert.deepEqual(fs.readFileSync(path.join(out, 'figures/plot.png')), changed);
    // The synchronous path agrees.
    const syncTree = f.repo.treeWith(head, { 'figures/plot.png': changed });
    assert.ok(parseLfsPointer(f.repo.blob(syncTree, 'figures/plot.png')));
  } finally { f.close(); }
});

test('LFS detection checks staged and working rules before the first matching file exists', { skip }, () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-lfs-rules-'));
  try {
    const repo = new Repo(base);
    repo.run(['init', '-q']);
    const file = path.join(base, '.gitattributes');
    fs.writeFileSync(file, 'assets/*/*.png filter=lfs\n');
    repo.run(['add', '.gitattributes']);
    fs.writeFileSync(file, '# staged rules only\n');
    assert.equal(repo.lfsInUse(), true);
    repo.run(['add', '.gitattributes']);
    assert.equal(repo.lfsInUse(), false);
    fs.writeFileSync(file, '*.png filter=lfs\nprobe.png -filter\n');
    assert.equal(repo.lfsInUse(), true);
    fs.appendFileSync(file, 'papilot-lfs-check.png -filter\n');
    assert.equal(repo.lfsInUse(), true);
    fs.appendFileSync(file, '*.png -filter\n');
    assert.equal(repo.lfsInUse(), false);
    for (const pattern of ['assets/**/a[0-9].png', '"big files/*.png"']) {
      fs.writeFileSync(file, pattern + ' filter=lfs\n');
      assert.equal(repo.lfsInUse(), true);
    }
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

test('attribute changes: subfolder rules and later cancellation', { skip }, async () => {
  const f = fixture();
  try {
    const head = f.repo.rev('HEAD');
    // A later `-filter` line in the root .gitattributes cancels LFS for a
    // folder: writing real bytes there stays an ordinary file.
    fs.writeFileSync(path.join(f.root, '.gitattributes'), '*.png filter=lfs diff=lfs merge=lfs -text\nfigures/** -filter\n');
    const plain = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const tree = await f.repo.treeWithAsync(head, { 'figures/plot.png': plain, 'top.png': plain });
    assert.equal(parseLfsPointer(f.repo.blob(tree, 'figures/plot.png')), null, 'cancelled rule stores the bytes');
    assert.deepEqual(f.repo.blob(tree, 'figures/plot.png'), plain);
    assert.ok(parseLfsPointer(f.repo.blob(tree, 'top.png')), 'the root rule still tracks top.png');
    // A subfolder .gitattributes committed ahead of the figures it covers:
    // a new image in its folder is tracked too.
    fs.writeFileSync(path.join(f.root, '.gitattributes'), '# no LFS at the root\n');
    f.repo.run(['add', '.gitattributes']);
    f.repo.run(['commit', '-qm', 'Drop the root rule']);
    fs.mkdirSync(path.join(f.root, 'figures/plots'), { recursive: true });
    fs.writeFileSync(path.join(f.root, 'figures/plots/.gitattributes'), '*.png filter=lfs diff=lfs merge=lfs -text\n');
    f.repo.run(['add', '.']);
    f.repo.run(['commit', '-qm', 'Subfolder rules']);
    const head2 = f.repo.rev('HEAD');
    const tree2 = await f.repo.treeWithAsync(head2, { 'figures/plots/new.png': plain });
    assert.ok(parseLfsPointer(f.repo.blob(tree2, 'figures/plots/new.png')), 'a subfolder rule tracks a new figure');
    // A snapshot still refuses to run without filters while the subfolder
    // rule is in force.
    f.repo.run(['config', '--unset', 'filter.lfs.clean'], { check: false });
    assert.throws(() => f.repo.snapshot([''], []), /git lfs install/);
  } finally { f.close(); }
});

test('a paper whose LFS rules were removed keeps refusing snapshots until filters work', { skip }, async () => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.root, '.gitattributes'), '# LFS rules removed\n');
    f.repo.run(['add', '.gitattributes']);
    f.repo.run(['commit', '-qm', 'Stop tracking figures']);
    // The history still holds pointers, so a snapshot needs the filters.
    assert.equal(f.repo.lfsInUse(), true);
    f.repo.run(['config', '--unset', 'filter.lfs.clean'], { check: false });
    assert.throws(() => f.repo.snapshot([''], []), /git lfs install/);
  } finally { f.close(); }
});

test('a snapshot of an LFS paper keeps pointers, and missing objects fail clearly', { skip }, async () => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.root, 'main.tex'), 'Edited.\\n');
    const snapshot = await f.repo.snapshotAsync([''], []);
    assert.ok(parseLfsPointer(f.repo.blob(snapshot, 'figures/plot.png')));
    assert.equal(f.repo.blob(snapshot, 'main.tex')?.toString(), 'Edited.\\n');
    // Remove the object: export must refuse rather than write the pointer.
    const pointer = parseLfsPointer(f.repo.blob(snapshot, 'figures/plot.png'))!;
    fs.rmSync(objectPath(f.repo, pointer.oid));
    await assert.rejects(f.repo.export(snapshot, '', path.join(f.base, 'missing')), /Git LFS/);
  } finally { f.close(); }
});

test('snapshotting an LFS paper without filters is refused before history is polluted', { skip }, async () => {
  const f = fixture();
  try {
    f.repo.run(['config', '--unset', 'filter.lfs.clean'], { check: false });
    assert.throws(() => f.repo.snapshot([''], []), /git lfs install/);
  } finally { f.close(); }
});

test('a failed LFS fetch retries after its cooldown instead of latching for the Repo lifetime', { skip }, async () => {
  const f = fixture();
  try {
    const head = f.repo.rev('HEAD');
    const pointer = parseLfsPointer(f.repo.blob(head, 'figures/plot.png'))!;
    // A peer checkout holding the object is a fetchable local remote.
    const peer = path.join(path.dirname(f.base), path.basename(f.base) + '-peer');
    fs.cpSync(f.root, peer, { recursive: true });
    fs.rmSync(objectPath(f.repo, pointer.oid));
    f.repo.run(['remote', 'add', 'origin', path.join(f.base, 'nonexistent.git')]);
    await assert.rejects(f.repo.export(head, '', path.join(f.base, 'unreachable')), /Could not download the Git LFS content/);
    // Fixing the remote does not refetch inside the cooldown: a paper with
    // many missing figures must not fetch once per file.
    f.repo.run(['remote', 'set-url', 'origin', peer]);
    await assert.rejects(f.repo.export(head, '', path.join(f.base, 'cooling')), /Could not download the Git LFS content/);
    // Once the cooldown has passed the same long-lived Repo fetches again.
    (f.repo as unknown as { lastLfsFetch: number }).lastLfsFetch = 0;
    (f.repo as unknown as { failedLfs: Set<string> }).failedLfs.clear();
    const recovered = path.join(f.base, 'recovered');
    await f.repo.export(head, '', recovered);
    assert.deepEqual(fs.readFileSync(path.join(recovered, 'figures/plot.png')), f.figure);
  } finally { f.close(); }
});

// Real TeX: the exported LFS figure compiles through the PDF build.
const latex = (() => {
  try {
    const probe = spawnSync('pdflatex', ['--version'], { encoding: 'utf8' });
    const probe2 = spawnSync('latexmk', ['--version'], { encoding: 'utf8' });
    return probe.status === 0 && probe2.status === 0;
  } catch { return false; }
})();
test('a paper with an LFS figure compiles to a PDF from the exported real bytes', { skip: skip || (!latex && 'pdflatex and latexmk are not installed'), timeout: 120000 }, async () => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.root, 'main.tex'),
      '\\documentclass{article}\n\\usepackage{graphicx}\n\\pagestyle{empty}\n\\begin{document}\n' +
      '\\includegraphics[width=2cm]{figures/plot.png}\n\\end{document}\n');
    f.repo.run(['add', '.']);
    f.repo.run(['commit', '-qm', 'Paper with figure']);
    const head = f.repo.rev('HEAD');
    const exported = path.join(f.base, 'export');
    await f.repo.export(head, '', exported);
    assert.deepEqual(fs.readFileSync(path.join(exported, 'figures/plot.png')), f.figure);
    // Compile the export directly with latexmk.
    const built = spawnSync('latexmk', ['-pdf', '-interaction=nonstopmode', '-halt-on-error', 'main.tex'], { cwd: exported, encoding: 'utf8' });
    assert.equal(built.status, 0, built.stdout?.slice(-2000));
    const pdf = fs.readFileSync(path.join(exported, 'main.pdf'));
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  } finally { f.close(); }
});

test('a failed LFS fetch retries after its cooldown instead of latching for the Repo lifetime', { skip }, async () => {
  const f = fixture();
  try {
    const head = f.repo.rev('HEAD');
    const pointer = parseLfsPointer(f.repo.blob(head, 'figures/plot.png'))!;
    const object = path.join(f.root, '.git/lfs/objects', pointer.oid.slice(0, 2), pointer.oid.slice(2, 4), pointer.oid);
    // A peer checkout holding the object is a fetchable local remote.
    const peer = path.join(f.base, 'peer');
    fs.cpSync(f.root, peer, { recursive: true });
    fs.rmSync(object);
    f.repo.run(['remote', 'add', 'origin', path.join(f.base, 'nonexistent.git')]);
    await assert.rejects(f.repo.export(head, '', path.join(f.base, 'unreachable')), /Could not download the Git LFS content/);
    // Fixing the remote does not refetch inside the cooldown: a paper with
    // many missing figures must not fetch once per file.
    f.repo.run(['remote', 'set-url', 'origin', peer]);
    await assert.rejects(f.repo.export(head, '', path.join(f.base, 'cooling')), /Could not download the Git LFS content/);
    // Once the cooldown has passed the same long-lived Repo fetches again.
    (f.repo as unknown as { lastLfsFetch: number }).lastLfsFetch = 0;
    const recovered = path.join(f.base, 'recovered');
    await f.repo.export(head, '', recovered);
    assert.deepEqual(fs.readFileSync(path.join(recovered, 'figures/plot.png')), f.figure);
  } finally { f.close(); }
});
