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

function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-lfs-')), root = path.join(base, 'repo');
  fs.mkdirSync(path.join(root, 'figures'), { recursive: true });
  const repo = new Repo(root);
  repo.run(['init', '-q']);
  repo.run(['config', 'user.name', 'Test']);
  repo.run(['config', 'user.email', 'test@localhost']);
  repo.run(['config', 'commit.gpgsign', 'false']);
  // The filters `git lfs install --local` writes, without its hooks.
  for (const [key, value] of [
    ['filter.lfs.clean', 'git-lfs clean -- %f'],
    ['filter.lfs.smudge', 'git-lfs smudge -- %f'],
    ['filter.lfs.process', 'git-lfs filter-process'],
    ['filter.lfs.required', 'true'],
  ]) repo.run(['config', key, value]);
  fs.writeFileSync(path.join(root, '.gitattributes'), '*.png filter=lfs diff=lfs merge=lfs -text\n');
  const figure = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(64 * 1024, 7)]);
  fs.writeFileSync(path.join(root, 'figures/plot.png'), figure);
  fs.writeFileSync(path.join(root, 'main.tex'), 'Original.\\n');
  repo.run(['add', '.']);
  repo.run(['commit', '-qm', 'Paper with an LFS figure']);
  return { base, root, repo, figure, close: () => fs.rmSync(base, { recursive: true, force: true }) };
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

test('a snapshot of an LFS paper keeps pointers, and missing objects fail clearly', { skip }, async () => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.root, 'main.tex'), 'Edited.\\n');
    const snapshot = await f.repo.snapshotAsync([''], []);
    assert.ok(parseLfsPointer(f.repo.blob(snapshot, 'figures/plot.png')));
    assert.equal(f.repo.blob(snapshot, 'main.tex')?.toString(), 'Edited.\\n');
    // Remove the object: export must refuse rather than write the pointer.
    const pointer = parseLfsPointer(f.repo.blob(snapshot, 'figures/plot.png'))!;
    const object = path.join(f.root, '.git/lfs/objects', pointer.oid.slice(0, 2), pointer.oid.slice(2, 4), pointer.oid);
    fs.rmSync(object);
    await assert.rejects(f.repo.export(snapshot, '', path.join(f.base, 'missing')), /Git LFS/);
  } finally { f.close(); }
});

test('snapshotting an LFS paper without filters is refused before history is polluted', { skip }, async () => {
  const f = fixture();
  try {
    f.repo.run(['config', '--unset', 'filter.lfs.clean'], { check: false });
    // Environment-provided filter configuration would mask the missing one.
    const saved = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('GIT_CONFIG')));
    for (const key of Object.keys(saved)) delete process.env[key];
    try { assert.throws(() => f.repo.snapshot([''], []), /git lfs install/); }
    finally { Object.assign(process.env, saved); }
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
