import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { Store } from '../src/server/store.ts';
import { Workspace } from '../src/server/workspace.ts';
import { Manuscripts } from '../src/server/manuscript.ts';
import { buildApp, gitQueue } from '../src/server/app.ts';
import { Updates } from '../src/server/updates.ts';
import { Diagnostics } from '../src/server/diagnostics.ts';
import {
  checkDocument,
  chooseDocument,
  createRepositoryFolder,
  deleteRepositoryEntry,
  noteDocumentFilter,
  readRepositoryRawFile,
  renameRepositoryEntry,
  renameWithRetry,
  repositoryFiles,
  rootDocument,
  safeProjectPath,
  uploadRepositoryFiles,
} from '../src/server/repository-files.ts';
import type { Codex } from '../src/server/codex.ts';
import type { ReviewClient } from '../src/server/review.ts';
import { AGENT_IDS } from '../src/shared.ts';

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
const PDF = Buffer.from('%PDF-1.7\n1 0 obj<<>>endobj\n');
class FakeAgent extends EventEmitter { ready = false; async request() { return {}; } respond() {} reject() {} close() {} }

function gitRepo(dir: string) {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nHello\n\\end{document}\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored-dir/\n*.log\n');
  execFileSync('git', ['add', '--all'], { cwd: dir });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: dir });
}

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-repo-files-'));
  const repo = path.join(dir, 'paper'), dist = path.join(dir, 'dist');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(dist, { recursive: true });
  fs.writeFileSync(path.join(dist, 'index.html'), '<html></html>');
  gitRepo(repo);

  const store = new Store(':memory:');
  const review: ReviewClient = { url: 'http://127.0.0.1:9', token: 'token', get: async () => ({}) as any, post: async () => ({}) as any };
  const agents = Object.fromEntries(AGENT_IDS.filter(id => id !== 'codex').map(id => [id, new FakeAgent() as unknown as Codex]));
  const workspace = new Workspace(store, new FakeAgent() as unknown as Codex, async () => review, agents);
  store.saveProject({ id: 'paper', name: 'Paper', path: repo, createdAt: 1 });
  const updates = new Updates({ root: process.cwd(), data: dist, version: '9.9.9', port: 0, supported: false, busy: () => false, shutdown() {}, latest: async () => '9.9.9', install: async () => '' });
  const diagnostics = new Diagnostics(async () => ({ version: '9.9.9', ok: true, checks: [] }));
  const manuscripts = new Manuscripts();
  const listener = { kind: 'local' as const, port: 0, publicOrigin: 'https://remote.example.ts.net', owner: 'owner@example' };
  const app = await buildApp({
    store, workspace, updates, diagnostics,
    systemRequirements: async () => ({ platform: 'linux', checks: [] }),
    latexInstallation: async () => null,
    phitexVersion: async () => null,
    manuscripts,
    csrf: 'csrf-token',
    serialGit: gitQueue(),
    dist,
    version: '9.9.9',
    connectReview: async () => review,
    listener,
  });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  listener.port = Number(new URL(url).port);
  const state = await (await fetch(url + '/api/state')).json() as { csrf: string };
  const headers = { origin: url, 'x-papilot-token': state.csrf };
  return {
    dir, repo, app, url, headers,
    async close() {
      updates.close();
      await app.close();
      await manuscripts.stop();
      workspace.close();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

test('project files support streaming multipart uploads (single, folder, large, overwrite) and guard .git/traversal', async () => {
  const f = await setup();
  try {
    // Upload multiple files + nested paths into figures/
    const form = new FormData();
    form.append('file', new Blob([PNG], { type: 'image/png' }), 'arch.png');
    form.append('file', new Blob([PDF], { type: 'application/pdf' }), 'plots/curve.pdf');
    form.append('file', new Blob(['ignored mac junk']), '.DS_Store');
    const uploaded = await fetch(`${f.url}/api/projects/paper/files/upload?dir=figures`, { method: 'POST', headers: f.headers, body: form });
    assert.equal(uploaded.status, 200);
    const body = await uploaded.json() as { uploaded: string[]; files: { path: string }[]; folders: string[] };
    assert.deepEqual(body.uploaded, ['figures/arch.png', 'figures/plots/curve.pdf']);
    assert.ok(body.files.some(file => file.path === 'figures/arch.png'));
    assert.ok(body.files.some(file => file.path === 'figures/plots/curve.pdf'));
    assert.ok(!body.files.some(file => file.path.includes('.DS_Store')));
    assert.ok(body.folders.includes('figures'));
    assert.ok(body.folders.includes('figures/plots'));
    assert.deepEqual(fs.readFileSync(path.join(f.repo, 'figures/arch.png')), PNG);
    assert.deepEqual(fs.readFileSync(path.join(f.repo, 'figures/plots/curve.pdf')), PDF);

    // Overwrite an existing file atomically and upload a >5 MB file with no size cap.
    const big = Buffer.concat([PNG, Buffer.alloc(6 * 1024 * 1024, 7)]);
    const bigForm = new FormData();
    bigForm.append('file', new Blob([big], { type: 'image/png' }), 'arch.png');
    const bigRes = await fetch(`${f.url}/api/projects/paper/files/upload?dir=figures`, { method: 'POST', headers: f.headers, body: bigForm });
    assert.equal(bigRes.status, 200);
    assert.equal(fs.statSync(path.join(f.repo, 'figures/arch.png')).size, big.length);

    // Guardrails: reject writes into .git (directly or via an in-repo symlink) or outside the project folder.
    for (const bad of ['../escape.tex', '.git/config', 'sub/../../escape.tex']) {
      assert.throws(() => safeProjectPath(f.repo, bad), /paper folder|\.git|valid file path/);
    }
    if (process.platform !== 'win32') {
      fs.symlinkSync(path.join(f.repo, '.git'), path.join(f.repo, 'git-link'));
      assert.throws(() => safeProjectPath(f.repo, 'git-link/config'), /\.git/);
      fs.unlinkSync(path.join(f.repo, 'git-link'));

      // Replacing an existing executable script preserves its mode bits on POSIX.
      const scriptPath = path.join(f.repo, 'build.sh');
      fs.writeFileSync(scriptPath, '#!/bin/sh\necho old\n', { mode: 0o755 });
      const scriptForm = new FormData();
      scriptForm.append('file', new Blob(['#!/bin/sh\necho new\n']), 'build.sh');
      const scriptRes = await fetch(`${f.url}/api/projects/paper/files/upload`, { method: 'POST', headers: f.headers, body: scriptForm });
      assert.equal(scriptRes.status, 200);
      assert.equal(fs.statSync(scriptPath).mode & 0o777, 0o755);
      fs.unlinkSync(scriptPath);
    }
    const badDir = new FormData();
    badDir.append('file', new Blob(['x']), 'a.txt');
    const badDirRes = await fetch(`${f.url}/api/projects/paper/files/upload?dir=.git`, { method: 'POST', headers: f.headers, body: badDir });
    assert.equal(badDirRes.status, 400);
    assert.equal(fs.existsSync(path.join(f.repo, '.git/a.txt')), false);

    // Multipart text fields are rejected (fields: 0), while streaming file uploads above the JSON limit succeed.
    const fieldOnly = new FormData();
    fieldOnly.append('dir', 'figures');
    const fieldOnlyRes = await fetch(`${f.url}/api/projects/paper/files/upload`, { method: 'POST', headers: f.headers, body: fieldOnly });
    assert.equal(fieldOnlyRes.status, 413);

    const mixedForm = new FormData();
    mixedForm.append('note', 'unexpected text field');
    mixedForm.append('file', new Blob(['x']), 'mixed.txt');
    const mixedRes = await fetch(`${f.url}/api/projects/paper/files/upload`, { method: 'POST', headers: f.headers, body: mixedForm });
    assert.equal(mixedRes.status, 413);
    fs.rmSync(path.join(f.repo, 'mixed.txt'), { force: true });

    const badDotDir = new FormData();
    badDotDir.append('file', new Blob(['x']), 'a.txt');
    const badDotDirRes = await fetch(`${f.url}/api/projects/paper/files/upload?dir=.git.`, { method: 'POST', headers: f.headers, body: badDotDir });
    assert.equal(badDotDirRes.status, 400);
    assert.match(((await badDotDirRes.json()) as { error?: string }).error || '', /\.git/);
    assert.equal(fs.existsSync(path.join(f.repo, '.git/a.txt')), false);

    const badDotFile = new FormData();
    badDotFile.append('file', new Blob(['[core]\n\tfsmonitor = evil\n']), '.git./config');
    const badDotFileRes = await fetch(`${f.url}/api/projects/paper/files/upload`, { method: 'POST', headers: f.headers, body: badDotFile });
    assert.equal(badDotFileRes.status, 400);
    assert.match(((await badDotFileRes.json()) as { error?: string }).error || '', /\.git/);

    // Missing CSRF token is still rejected on mutating upload requests.
    const noCsrf = new FormData();
    noCsrf.append('file', new Blob(['x']), 'x.txt');
    const noCsrfRes = await fetch(`${f.url}/api/projects/paper/files/upload`, { method: 'POST', headers: { origin: f.url }, body: noCsrf });
    assert.equal(noCsrfRes.status, 403);
  } finally { await f.close(); }
});

test('project files support folder creation, rename, delete, raw preview/download, symlinks and remote reveal guard', async () => {
  const f = await setup();
  try {
    const json = { ...f.headers, 'content-type': 'application/json' };

    // Create empty folder and verify it appears in folders while ignored folders stay hidden.
    fs.mkdirSync(path.join(f.repo, 'ignored-dir'), { recursive: true });
    const created = await fetch(`${f.url}/api/projects/paper/files/folder`, { method: 'POST', headers: json, body: JSON.stringify({ path: 'assets/raw' }) });
    assert.equal(created.status, 200);
    const createdBody = await created.json() as { path: string; folders: string[] };
    assert.equal(createdBody.path, 'assets/raw');
    assert.ok(createdBody.folders.includes('assets'));
    assert.ok(createdBody.folders.includes('assets/raw'));
    assert.ok(!createdBody.folders.includes('ignored-dir'));

    // Reject creating a folder on top of an existing file or inside .git.
    assert.equal((await fetch(`${f.url}/api/projects/paper/files/folder`, { method: 'POST', headers: json, body: JSON.stringify({ path: 'main.tex' }) })).status, 400);
    assert.equal((await fetch(`${f.url}/api/projects/paper/files/folder`, { method: 'POST', headers: json, body: JSON.stringify({ path: '.git/sub' }) })).status, 400);

    // Add files, test raw preview (inline PNG/PDF, attachment binary, explicit download=1, in-repo symlink vs blocked external symlink).
    fs.writeFileSync(path.join(f.repo, 'assets/fig.png'), PNG);
    fs.writeFileSync(path.join(f.repo, 'assets/plot.pdf'), PDF);
    fs.writeFileSync(path.join(f.repo, 'assets/data.bin'), Buffer.from([1, 2, 3, 4]));
    fs.symlinkSync(path.join(f.repo, 'assets/fig.png'), path.join(f.repo, 'assets/in-repo-link.png'));
    const external = path.join(f.dir, 'external.png');
    fs.writeFileSync(external, PNG);
    fs.symlinkSync(external, path.join(f.repo, 'assets/linked.png'));
    fs.symlinkSync(f.dir, path.join(f.repo, 'assets/ext-dir'), process.platform === 'win32' ? 'junction' : 'dir');

    const rawPng = await fetch(`${f.url}/api/projects/paper/files/raw?file=${encodeURIComponent('assets/fig.png')}`);
    assert.equal(rawPng.status, 200);
    assert.equal(rawPng.headers.get('content-type'), 'image/png');
    assert.match(rawPng.headers.get('content-disposition') || '', /^inline;/);

    const rawDownload = await fetch(`${f.url}/api/projects/paper/files/raw?file=${encodeURIComponent('assets/fig.png')}&download=1`);
    assert.equal(rawDownload.status, 200);
    assert.match(rawDownload.headers.get('content-disposition') || '', /^attachment;/);

    const rawPdf = await fetch(`${f.url}/api/projects/paper/files/raw?file=${encodeURIComponent('assets/plot.pdf')}`);
    assert.equal(rawPdf.status, 200);
    assert.equal(rawPdf.headers.get('content-type'), 'application/pdf');
    assert.match(rawPdf.headers.get('content-disposition') || '', /^inline;/);

    const rawBin = await fetch(`${f.url}/api/projects/paper/files/raw?file=${encodeURIComponent('assets/data.bin')}`);
    assert.equal(rawBin.status, 200);
    assert.match(rawBin.headers.get('content-disposition') || '', /^attachment;/);
    assert.equal(rawBin.headers.get('x-content-type-options'), 'nosniff');
    assert.match(rawBin.headers.get('content-security-policy') || '', /sandbox/);

    const rawInRepoSymlink = await fetch(`${f.url}/api/projects/paper/files/raw?file=${encodeURIComponent('assets/in-repo-link.png')}`);
    assert.equal(rawInRepoSymlink.status, 200);
    assert.equal(rawInRepoSymlink.headers.get('content-type'), 'image/png');
    assert.match(rawInRepoSymlink.headers.get('content-disposition') || '', /^inline;.*filename\*=UTF-8''in-repo-link\.png$/);
    assert.deepEqual(Buffer.from(await rawInRepoSymlink.arrayBuffer()), PNG);

    const rawInRepoSymlinkDownload = await fetch(`${f.url}/api/projects/paper/files/raw?file=${encodeURIComponent('assets/in-repo-link.png')}&download=1`);
    assert.equal(rawInRepoSymlinkDownload.status, 200);
    assert.match(rawInRepoSymlinkDownload.headers.get('content-disposition') || '', /^attachment;.*filename\*=UTF-8''in-repo-link\.png$/);
    assert.equal(rawInRepoSymlinkDownload.headers.get('x-content-type-options'), 'nosniff');
    assert.match(rawInRepoSymlinkDownload.headers.get('content-security-policy') || '', /sandbox/);

    // Legitimate in-repo paths and symlink targets whose names start with ".." must not be mistaken for parent traversal.
    fs.mkdirSync(path.join(f.repo, '..figures'), { recursive: true });
    fs.writeFileSync(path.join(f.repo, '..figures/fig1.pdf'), PDF);
    fs.symlinkSync(path.join('..figures', 'fig1.pdf'), path.join(f.repo, 'double.pdf'));
    const rawDoubleDotDirect = await fetch(`${f.url}/api/projects/paper/files/raw?file=${encodeURIComponent('..figures/fig1.pdf')}`);
    assert.equal(rawDoubleDotDirect.status, 200);
    assert.equal(rawDoubleDotDirect.headers.get('content-type'), 'application/pdf');
    assert.match(rawDoubleDotDirect.headers.get('content-disposition') || '', /^inline;.*filename\*=UTF-8''fig1\.pdf$/);
    assert.deepEqual(Buffer.from(await rawDoubleDotDirect.arrayBuffer()), PDF);

    const rawDoubleDotSymlink = await fetch(`${f.url}/api/projects/paper/files/raw?file=${encodeURIComponent('double.pdf')}`);
    assert.equal(rawDoubleDotSymlink.status, 200);
    assert.equal(rawDoubleDotSymlink.headers.get('content-type'), 'application/pdf');
    assert.match(rawDoubleDotSymlink.headers.get('content-disposition') || '', /^inline;.*filename\*=UTF-8''double\.pdf$/);
    assert.deepEqual(Buffer.from(await rawDoubleDotSymlink.arrayBuffer()), PDF);

    const rawExternalSymlink = await fetch(`${f.url}/api/projects/paper/files/raw?file=${encodeURIComponent('assets/linked.png')}`);
    assert.equal(rawExternalSymlink.status, 400);
    assert.match(((await rawExternalSymlink.json()) as { error?: string }).error || '', /paper folder/);

    const rawExternalDirSymlink = await fetch(`${f.url}/api/projects/paper/files/raw?file=${encodeURIComponent('assets/ext-dir/external.png')}`);
    assert.equal(rawExternalDirSymlink.status, 400);
    assert.match(((await rawExternalDirSymlink.json()) as { error?: string }).error || '', /paper folder/);

    assert.equal((await fetch(`${f.url}/api/projects/paper/files/raw?file=${encodeURIComponent('../external.png')}`)).status, 400);
    assert.equal((await fetch(`${f.url}/api/projects/paper/files/raw?file=${encodeURIComponent('.git/config')}`)).status, 400);
    fs.unlinkSync(path.join(f.repo, 'double.pdf'));
    fs.rmSync(path.join(f.repo, '..figures'), { recursive: true, force: true });
    fs.unlinkSync(path.join(f.repo, 'assets/in-repo-link.png'));
    fs.rmSync(path.join(f.repo, 'assets/ext-dir'), { recursive: true, force: true });
    assert.equal(fs.existsSync(external), true);

    // Rename file, case-only rename, and rename/delete an external-target symlink entry safely (without deleting its external target).
    const renamed = await fetch(`${f.url}/api/projects/paper/files/rename`, { method: 'POST', headers: json, body: JSON.stringify({ from: 'assets/fig.png', to: 'figures/fig1.png' }) });
    assert.equal(renamed.status, 200);
    assert.equal(fs.existsSync(path.join(f.repo, 'assets/fig.png')), false);
    assert.equal(fs.existsSync(path.join(f.repo, 'figures/fig1.png')), true);
    const caseRenamed = await fetch(`${f.url}/api/projects/paper/files/rename`, { method: 'POST', headers: json, body: JSON.stringify({ from: 'figures/fig1.png', to: 'figures/FIG1.png' }) });
    assert.equal(caseRenamed.status, 200);
    const caseRenamedBack = await fetch(`${f.url}/api/projects/paper/files/rename`, { method: 'POST', headers: json, body: JSON.stringify({ from: 'figures/FIG1.png', to: 'figures/fig1.png' }) });
    assert.equal(caseRenamedBack.status, 200);
    const symlinkRenamed = await fetch(`${f.url}/api/projects/paper/files/rename`, { method: 'POST', headers: json, body: JSON.stringify({ from: 'assets/linked.png', to: 'assets/linked-renamed.png' }) });
    assert.equal(symlinkRenamed.status, 200);
    const symlinkDeleted = await fetch(`${f.url}/api/projects/paper/files/delete`, { method: 'POST', headers: json, body: JSON.stringify({ path: 'assets/linked-renamed.png' }) });
    assert.equal(symlinkDeleted.status, 200);
    assert.equal(fs.existsSync(external), true, 'deleting a symlink entry inside the repo must not remove its external target');
    assert.equal((await fetch(`${f.url}/api/projects/paper/files/rename`, { method: 'POST', headers: json, body: JSON.stringify({ from: 'assets', to: 'assets/nested' }) })).status, 400);
    assert.equal((await fetch(`${f.url}/api/projects/paper/files/rename`, { method: 'POST', headers: json, body: JSON.stringify({ from: 'figures/fig1.png', to: 'main.tex' }) })).status, 400);

    // Delete file and non-empty folder; reject deleting .git.
    const delFile = await fetch(`${f.url}/api/projects/paper/files/delete`, { method: 'POST', headers: json, body: JSON.stringify({ path: 'figures/fig1.png' }) });
    assert.equal(delFile.status, 200);
    assert.equal(fs.existsSync(path.join(f.repo, 'figures/fig1.png')), false);
    const delFolder = await fetch(`${f.url}/api/projects/paper/files/delete`, { method: 'POST', headers: json, body: JSON.stringify({ path: 'assets' }) });
    assert.equal(delFolder.status, 200);
    assert.equal(fs.existsSync(path.join(f.repo, 'assets')), false);
    assert.equal((await fetch(`${f.url}/api/projects/paper/files/delete`, { method: 'POST', headers: json, body: JSON.stringify({ path: '.git' }) })).status, 400);

    // Leading-space filename must not collide with the trimmed sibling on POSIX.
    if (process.platform !== 'win32') {
      fs.writeFileSync(path.join(f.repo, ' notes.tex'), 'spaced');
      fs.writeFileSync(path.join(f.repo, 'notes.tex'), 'plain');
      const delSpaced = await fetch(`${f.url}/api/projects/paper/files/delete`, { method: 'POST', headers: json, body: JSON.stringify({ path: ' notes.tex' }) });
      assert.equal(delSpaced.status, 200);
      assert.equal(fs.existsSync(path.join(f.repo, ' notes.tex')), false);
      assert.equal(fs.existsSync(path.join(f.repo, 'notes.tex')), true);
      fs.unlinkSync(path.join(f.repo, 'notes.tex'));
    }

    // Oversized JSON payloads (> 4 MiB global bodyLimit) are rejected on standard routes with 413.
    const oversized = JSON.stringify({ path: 'a'.repeat(5 * 1024 * 1024) });
    const tooLargeFolder = await f.app.inject({
      method: 'POST',
      url: '/api/projects/paper/files/folder',
      headers: { host: new URL(f.url).host, ...json },
      payload: oversized,
    });
    assert.equal(tooLargeFolder.statusCode, 413);

    // Non-local reveal (e.g. forwarded by Tailscale) returns unavailable instead of executing an OS opener.
    const remoteReveal = await f.app.inject({
      method: 'POST',
      url: '/api/projects/paper/files/reveal',
      headers: { host: 'remote.example.ts.net', origin: 'https://remote.example.ts.net', 'tailscale-user-login': 'owner@example', 'x-papilot-token': f.headers['x-papilot-token'], 'content-type': 'application/json' },
      payload: { path: 'main.tex' },
    });
    assert.equal(remoteReveal.statusCode, 200);
    assert.deepEqual(remoteReveal.json(), { unavailable: true });
  } finally { await f.close(); }
});

async function* uploadParts(items: Array<{ filename: string; content: string }>) {
  for (const item of items) {
    yield { filename: item.filename, file: Readable.from([Buffer.from(item.content)]) };
  }
}

test('repository file guards block .git trailing-dot/space aliases, Windows trailing chars, and resolved .git leaves', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-repo-git-guard-'));
  const repo = path.join(dir, 'paper');
  fs.mkdirSync(repo, { recursive: true });
  gitRepo(repo);
  const originalConfig = fs.readFileSync(path.join(repo, '.git/config'), 'utf8');
  try {
    // Valid filenames continue to work under both POSIX and Windows rules, including names starting with "..".
    for (const valid of ['.gitignore', '.github/workflows/ci.yml', 'foo.tex', 'figures/plot.pdf', '..figures/fig1.pdf', '..notes.tex']) {
      assert.equal(safeProjectPath(repo, valid).rel, valid);
      assert.equal(safeProjectPath(repo, valid, { windows: true }).rel, valid);
    }

    // Trailing dots and spaces on `.git` are rejected on every platform and option mode.
    for (const bad of ['.git.', '.git ', '.git..', '.git . ', '.GIT.', '.git../config', 'sub/.git./file', 'sub/.git /file']) {
      assert.throws(() => safeProjectPath(repo, bad), /\.git/, `expected safeProjectPath to reject ${JSON.stringify(bad)}`);
      assert.throws(() => safeProjectPath(repo, bad, { leafEntry: true }), /\.git/, `expected leafEntry safeProjectPath to reject ${JSON.stringify(bad)}`);
    }

    // Windows mode also rejects any segment ending in a dot or space that Win32 silently strips.
    for (const badWin of ['foo.', 'foo ', 'sub/bar./file.tex', 'sub\\bar ', '.. ', '...']) {
      assert.throws(() => safeProjectPath(repo, badWin, { windows: true }), /valid file path/, `expected windows mode to reject ${JSON.stringify(badWin)}`);
    }
    assert.throws(() => safeProjectPath(repo, '.git.\\config', { windows: true }), /\.git/);

    // Mutating and read helpers all reject `.git.` and `.git `.
    await assert.rejects(() => deleteRepositoryEntry(repo, '.git.'), /\.git/);
    await assert.rejects(() => deleteRepositoryEntry(repo, '.git '), /\.git/);
    await assert.rejects(() => renameRepositoryEntry(repo, '.git.', 'moved-git'), /\.git/);
    await assert.rejects(() => renameRepositoryEntry(repo, '.git ', 'moved-git'), /\.git/);
    await assert.rejects(() => renameRepositoryEntry(repo, 'main.tex', '.git.'), /\.git/);
    await assert.rejects(() => renameRepositoryEntry(repo, 'main.tex', '.git./config'), /\.git/);
    await assert.rejects(() => createRepositoryFolder(repo, '.git.'), /\.git/);
    await assert.rejects(() => createRepositoryFolder(repo, '.git./sub'), /\.git/);
    assert.throws(() => readRepositoryRawFile(repo, '.git./config'), /\.git/);

    // Uploads must reject `.git.` / `.git ` rather than slipping through or being silently skipped.
    await assert.rejects(() => uploadRepositoryFiles(repo, uploadParts([{ filename: 'a.txt', content: 'x' }]), '.git.'), /\.git/);
    await assert.rejects(() => uploadRepositoryFiles(repo, uploadParts([{ filename: 'a.txt', content: 'x' }]), '.git '), /\.git/);
    await assert.rejects(() => uploadRepositoryFiles(repo, uploadParts([{ filename: '.git./config', content: 'pwn' }])), /\.git/);
    await assert.rejects(() => uploadRepositoryFiles(repo, uploadParts([{ filename: '.git /config', content: 'pwn' }])), /\.git/);
    await assert.rejects(() => uploadRepositoryFiles(repo, uploadParts([
      { filename: 'ok.txt', content: 'ok' },
      { filename: '.git./config', content: 'pwn' },
    ])), /\.git/);
    await assert.rejects(() => uploadRepositoryFiles(repo, uploadParts([{ filename: 'sub/.git./file', content: 'pwn' }])), /\.git/);

    // Non-symlink leaves reached via a symlink/junction to `.git` are still rejected,
    // while deleting the link entry itself only removes the link and keeps `.git` intact.
    const gitLink = path.join(repo, 'git-link');
    fs.symlinkSync(path.join(repo, '.git'), gitLink, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => safeProjectPath(repo, 'git-link/config'), /\.git/);
    assert.throws(() => safeProjectPath(repo, 'git-link/config', { leafEntry: true }), /\.git/);
    assert.throws(() => readRepositoryRawFile(repo, 'git-link/config'), /\.git/);
    await assert.rejects(() => deleteRepositoryEntry(repo, 'git-link/config'), /\.git/);
    await assert.rejects(() => renameRepositoryEntry(repo, 'git-link/config', 'stolen-config'), /\.git/);
    await assert.rejects(() => renameRepositoryEntry(repo, 'main.tex', 'git-link/new-hook'), /\.git/);
    assert.equal(await deleteRepositoryEntry(repo, 'git-link'), 'git-link');
    assert.equal(fs.existsSync(gitLink), false);

    // Linked worktree symlinks pointing to the main repository's `.git` or host files cannot be read raw.
    const worktree = path.join(dir, 'paper-wt');
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'wt-check', worktree], { cwd: repo });
    const wtGitDir = path.join(worktree, 'wt-git-dir');
    fs.symlinkSync(path.join(repo, '.git'), wtGitDir, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => readRepositoryRawFile(worktree, 'wt-git-dir/config'), /paper folder/);
    const wtGitLink = path.join(worktree, 'wt-git-config');
    fs.symlinkSync(path.join(repo, '.git', 'config'), wtGitLink);
    assert.throws(() => readRepositoryRawFile(worktree, 'wt-git-config'), /paper folder/);
    const externalSecret = path.join(dir, 'host-secret.txt');
    fs.writeFileSync(externalSecret, 'secret');
    fs.symlinkSync(externalSecret, path.join(repo, 'leak.txt'));
    assert.throws(() => readRepositoryRawFile(repo, 'leak.txt'), /paper folder/);
    fs.unlinkSync(path.join(repo, 'leak.txt'));
    // Symlink pointing directly to parent directory (`..`) is blocked, while deleting an external symlink inside a `..figures/` directory succeeds.
    const parentLink = path.join(repo, 'parent-dir');
    fs.symlinkSync(dir, parentLink, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => safeProjectPath(repo, 'parent-dir'), /paper folder/);
    assert.throws(() => readRepositoryRawFile(repo, 'parent-dir'), /paper folder/);
    assert.equal(await deleteRepositoryEntry(repo, 'parent-dir'), 'parent-dir');
    fs.mkdirSync(path.join(repo, '..figures'), { recursive: true });
    fs.symlinkSync(externalSecret, path.join(repo, '..figures', 'ext-link.txt'));
    assert.throws(() => readRepositoryRawFile(repo, '..figures/ext-link.txt'), /paper folder/);
    assert.equal(await deleteRepositoryEntry(repo, '..figures/ext-link.txt'), '..figures/ext-link.txt');
    assert.equal(fs.existsSync(externalSecret), true);
    fs.rmSync(path.join(repo, '..figures'), { recursive: true, force: true });
    execFileSync('git', ['worktree', 'remove', '--force', worktree], { cwd: repo });

    // Non-directory intermediate path returns 404 rather than leaking ENOTDIR from lstatSync.
    await assert.rejects(() => deleteRepositoryEntry(repo, 'main.tex/nonexistent'), (err: unknown) => (err as { statusCode?: number }).statusCode === 404);

    assert.equal(fs.existsSync(path.join(repo, '.git')), true);
    assert.equal(fs.readFileSync(path.join(repo, '.git/config'), 'utf8'), originalConfig);
    assert.equal(fs.existsSync(path.join(repo, 'main.tex')), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Windows .git guard blocks trailing-dot/space aliases and 8.3 short names on NTFS', { skip: process.platform !== 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-win-git-guard-'));
  const repo = path.join(dir, 'paper');
  fs.mkdirSync(repo, { recursive: true });
  gitRepo(repo);
  const originalConfig = fs.readFileSync(path.join(repo, '.git', 'config'), 'utf8');
  try {
    // Trailing dot/space aliases cannot delete, rename, create under, or overwrite `.git`.
    for (const alias of ['.git.', '.git ', '.git..']) {
      await assert.rejects(() => deleteRepositoryEntry(repo, alias), /\.git/);
      await assert.rejects(() => renameRepositoryEntry(repo, alias, 'moved-git'), /\.git/);
      await assert.rejects(() => renameRepositoryEntry(repo, 'main.tex', alias), /\.git/);
      await assert.rejects(() => createRepositoryFolder(repo, `${alias}/sub`), /\.git/);
      await assert.rejects(() => uploadRepositoryFiles(repo, uploadParts([{ filename: 'a.txt', content: 'x' }]), alias), /\.git/);
      await assert.rejects(() => uploadRepositoryFiles(repo, uploadParts([{ filename: `${alias}/config`, content: 'pwn' }])), /\.git/);
    }
    await assert.rejects(() => createRepositoryFolder(repo, 'folder.'), /valid file path/);
    await assert.rejects(() => createRepositoryFolder(repo, 'folder '), /valid file path/);

    // When the volume assigns an 8.3 short name (e.g. GIT~1) to `.git`, native realPath expansion blocks it everywhere.
    let shortName = '';
    try {
      shortName = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', '(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:PAPILOT_GIT_DIR).ShortName'],
        { cwd: repo, env: { ...process.env, PAPILOT_GIT_DIR: path.join(repo, '.git') }, encoding: 'utf8' },
      ).trim();
    } catch { shortName = ''; }
    if (shortName && shortName.toLowerCase() !== '.git' && fs.existsSync(path.join(repo, shortName))) {
      assert.throws(() => safeProjectPath(repo, shortName), /\.git/);
      assert.throws(() => safeProjectPath(repo, `${shortName}/config`), /\.git/);
      assert.throws(() => safeProjectPath(repo, shortName, { leafEntry: true }), /\.git/);
      assert.throws(() => readRepositoryRawFile(repo, `${shortName}/config`), /\.git/);
      await assert.rejects(() => deleteRepositoryEntry(repo, shortName), /\.git/);
      await assert.rejects(() => renameRepositoryEntry(repo, shortName, 'moved-git'), /\.git/);
      await assert.rejects(() => renameRepositoryEntry(repo, 'main.tex', `${shortName}/hooks/pre-commit`), /\.git/);
      await assert.rejects(() => createRepositoryFolder(repo, `${shortName}/sub`), /\.git/);
      await assert.rejects(() => uploadRepositoryFiles(repo, uploadParts([{ filename: 'a.txt', content: 'x' }]), shortName), /\.git/);
      await assert.rejects(() => uploadRepositoryFiles(repo, uploadParts([{ filename: `${shortName}/config`, content: 'pwn' }])), /\.git/);
    }

    assert.equal(fs.existsSync(path.join(repo, '.git')), true);
    assert.equal(fs.readFileSync(path.join(repo, '.git', 'config'), 'utf8'), originalConfig);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('repositoryFiles detects wrapper/split TeX roots, marks other TeX files compilable, and checkDocument allows any repository TeX/Typst file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-tex-roots-'));
  const repo = path.join(dir, 'paper');
  fs.mkdirSync(repo, { recursive: true });
  gitRepo(repo);
  try {
    // Wrapper entry files (braced and unbraced \input), split preamble/body, nested entry-dir resolution,
    // backslash-escaped comments/commands, cycles, plain subfiles, and Typst files.
    fs.writeFileSync(path.join(repo, 'Thesis-Print.tex'), '\\def\\printmode{1}\n\\input{main}\n');
    fs.writeFileSync(path.join(repo, 'Thesis-Web.tex'), '\\PassOptionsToClass{web}{article}\n\\input main\n');
    fs.writeFileSync(path.join(repo, 'preamble.tex'), '\\documentclass{article}\n\\usepackage{amsmath}\n');
    fs.writeFileSync(path.join(repo, 'split-main.tex'), '\\input{preamble}\n\\begin{document}\nSplit\n\\end{document}\n');
    fs.writeFileSync(path.join(repo, 'body.tex'), '\\begin{document}\nBody only\n\\end{document}\n');
    fs.writeFileSync(path.join(repo, 'split-class.tex'), '\\documentclass{article}\n\\input{body}\n');
    fs.mkdirSync(path.join(repo, 'sub'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'common'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'sub/wrapper.tex'), '\\input{common/mid}\n');
    fs.writeFileSync(path.join(repo, 'common/mid.tex'), '\\input{target}\n');
    fs.writeFileSync(path.join(repo, 'sub/target.tex'), '\\documentclass{article}\n\\begin{document}\nNested\n\\end{document}\n');
    fs.writeFileSync(path.join(repo, 'commented-only.tex'), '% \\input{main}\nLine \\\\% \\input{main}\nJust notes.\n');
    fs.writeFileSync(path.join(repo, 'linebreak-input.tex'), 'Line\\\\\\input{main}\n');
    fs.writeFileSync(path.join(repo, 'outside-input.tex'), '\\input{../outside}\n');
    fs.writeFileSync(path.join(repo, 'invalid-includes.tex'), `\\input{main.tex/sub}\n\\input{${'a'.repeat(260)}}\n`);
    fs.writeFileSync(path.join(repo, 'deferred-wrapper.tex'), '\\input{created-later}\n');
    fs.writeFileSync(path.join(repo, 'cycle-a.tex'), '\\input{cycle-b}\n');
    fs.writeFileSync(path.join(repo, 'cycle-b.tex'), '\\input{cycle-a}\n');
    fs.mkdirSync(path.join(repo, 'sections'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'sections/intro.tex'), 'Intro paragraph.\n');
    fs.writeFileSync(path.join(repo, 'paper.typ'), '#include "chapter.typ"\n');
    fs.writeFileSync(path.join(repo, 'chapter.typ'), '= Chapter 1\n');
    fs.writeFileSync(path.join(repo, 'README.md'), '# Notes\n');
    fs.writeFileSync(path.join(repo, 'fig.png'), PNG);
    fs.writeFileSync(path.join(dir, 'outside.tex'), '\\documentclass{article}\n\\begin{document}\nOutside\n\\end{document}\n');

    const listed = await repositoryFiles(repo, 'main.tex');
    const byPath = new Map(listed.map(item => [item.path, item]));
    assert.deepEqual(byPath.get('main.tex'), { path: 'main.tex', root: true });
    assert.deepEqual(byPath.get('Thesis-Print.tex'), { path: 'Thesis-Print.tex', root: true });
    assert.deepEqual(byPath.get('Thesis-Web.tex'), { path: 'Thesis-Web.tex', root: true });
    assert.deepEqual(byPath.get('split-main.tex'), { path: 'split-main.tex', root: true });
    assert.deepEqual(byPath.get('split-class.tex'), { path: 'split-class.tex', root: true });
    assert.deepEqual(byPath.get('sub/wrapper.tex'), { path: 'sub/wrapper.tex', root: true });
    assert.deepEqual(byPath.get('linebreak-input.tex'), { path: 'linebreak-input.tex', root: true });
    assert.deepEqual(byPath.get('paper.typ'), { path: 'paper.typ', root: true });
    assert.deepEqual(byPath.get('preamble.tex'), { path: 'preamble.tex', compilable: true });
    assert.deepEqual(byPath.get('body.tex'), { path: 'body.tex', compilable: true });
    assert.deepEqual(byPath.get('commented-only.tex'), { path: 'commented-only.tex', compilable: true });
    assert.deepEqual(byPath.get('outside-input.tex'), { path: 'outside-input.tex', compilable: true });
    assert.deepEqual(byPath.get('invalid-includes.tex'), { path: 'invalid-includes.tex', compilable: true });
    assert.deepEqual(byPath.get('deferred-wrapper.tex'), { path: 'deferred-wrapper.tex', compilable: true });
    assert.deepEqual(byPath.get('cycle-a.tex'), { path: 'cycle-a.tex', compilable: true });
    assert.deepEqual(byPath.get('sections/intro.tex'), { path: 'sections/intro.tex', compilable: true });
    assert.deepEqual(byPath.get('chapter.typ'), { path: 'chapter.typ', compilable: true });
    assert.deepEqual(byPath.get('README.md'), { path: 'README.md' });
    assert.deepEqual(byPath.get('fig.png'), { path: 'fig.png' });

    // Dependency stamp cache invalidates when an included target is edited, deleted, or created later.
    assert.equal(rootDocument(repo, 'Thesis-Print.tex'), true);
    const originalMain = fs.readFileSync(path.join(repo, 'main.tex'), 'utf8');
    fs.writeFileSync(path.join(repo, 'main.tex'), '% no longer a root\nHello\n');
    assert.equal(rootDocument(repo, 'Thesis-Print.tex'), false);
    fs.rmSync(path.join(repo, 'main.tex'));
    assert.equal(rootDocument(repo, 'Thesis-Print.tex'), false);
    fs.writeFileSync(path.join(repo, 'main.tex'), originalMain);
    assert.equal(rootDocument(repo, 'Thesis-Print.tex'), true);
    assert.equal(rootDocument(repo, 'deferred-wrapper.tex'), false);
    fs.writeFileSync(path.join(repo, 'created-later.tex'), originalMain);
    assert.equal(rootDocument(repo, 'deferred-wrapper.tex'), true);

    // Any existing repository TeX/Typst file can be chosen as main; non-documents and outside paths stay rejected.
    assert.equal(await checkDocument(repo, 'Thesis-Print.tex'), 'Thesis-Print.tex');
    assert.equal(await checkDocument(repo, 'sections/intro.tex'), 'sections/intro.tex');
    assert.equal(await checkDocument(repo, 'chapter.typ'), 'chapter.typ');
    await assert.rejects(() => checkDocument(repo, 'fig.png'), /Choose a TeX or Typst file/);
    await assert.rejects(() => checkDocument(repo, 'README.md'), /Choose a TeX or Typst file/);
    await assert.rejects(() => checkDocument(repo, '../outside.tex'), /Choose a TeX or Typst file/);
    if (process.platform !== 'win32') {
      fs.symlinkSync(path.join(repo, 'main.tex'), path.join(repo, 'linked.tex'));
      fs.symlinkSync(path.join(repo, 'paper.typ'), path.join(repo, 'linked.typ'));
      fs.writeFileSync(path.join(repo, 'includes-symlink.tex'), '\\input{linked}\n');
      assert.equal(rootDocument(repo, 'includes-symlink.tex'), false);
      await assert.rejects(() => checkDocument(repo, 'linked.tex'), /Choose a TeX or Typst file/);
      await assert.rejects(() => checkDocument(repo, 'linked.typ'), /Choose a TeX or Typst file/);
      const withSymlinks = new Map((await repositoryFiles(repo, 'main.tex')).map(item => [item.path, item]));
      assert.deepEqual(withSymlinks.get('linked.tex'), { path: 'linked.tex' });
      assert.deepEqual(withSymlinks.get('linked.typ'), { path: 'linked.typ' });
      assert.deepEqual(withSymlinks.get('includes-symlink.tex'), { path: 'includes-symlink.tex', compilable: true });
      fs.unlinkSync(path.join(repo, 'linked.tex'));
      fs.unlinkSync(path.join(repo, 'linked.typ'));
    }

    // Compiling a non-root TeX file makes it root while current, and keeps it root via compiledBefore after switching back.
    assert.equal(await chooseDocument(repo, 'sections/intro.tex'), true);
    const whileCurrent = new Map((await repositoryFiles(repo, 'sections/intro.tex')).map(item => [item.path, item]));
    assert.deepEqual(whileCurrent.get('sections/intro.tex'), { path: 'sections/intro.tex', root: true });
    assert.equal(await chooseDocument(repo, 'main.tex'), true);
    const afterSwitchBack = new Map((await repositoryFiles(repo, 'main.tex')).map(item => [item.path, item]));
    assert.deepEqual(afterSwitchBack.get('sections/intro.tex'), { path: 'sections/intro.tex', root: true });

    // Notes on an explicit non-root compilable TeX file stay isolated from main.tex even before chooseDocument.
    const filterOnMain = await noteDocumentFilter(repo, 'main.tex');
    assert.equal(filterOnMain({ document: 'preamble.tex' }), false);
    assert.equal(filterOnMain({ document: 'main.tex' }), true);

    // Truncated dependency lists (> MAX_ROOT_DEPS) skip caching so later target edits/creations are never stale.
    const many = Array.from({ length: 40 }, (_, i) => `\\input{missing-${i}}`).join('\n');
    fs.writeFileSync(path.join(repo, 'sub/many-inputs.tex'), `${many}\n\\input{late-root}\n`);
    assert.equal(rootDocument(repo, 'sub/many-inputs.tex'), false);
    fs.writeFileSync(path.join(repo, 'sub/late-root.tex'), originalMain);
    assert.equal(rootDocument(repo, 'sub/many-inputs.tex'), true);
    fs.rmSync(path.join(repo, 'sub/late-root.tex'));
    assert.equal(rootDocument(repo, 'sub/many-inputs.tex'), false);

    // Parent-directory symlinks invalidate cached rootDocument results, and symlinked compiledBefore/current entries stay non-root.
    if (process.platform !== 'win32') {
      fs.mkdirSync(path.join(repo, 'dir-swap'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'dir-swap/doc.tex'), originalMain);
      fs.writeFileSync(path.join(repo, 'dir-wrapper.tex'), '\\input{dir-swap/doc}\n');
      assert.equal(rootDocument(repo, 'dir-wrapper.tex'), true);
      const movedOut = path.join(dir, 'dir-swap-outside');
      fs.renameSync(path.join(repo, 'dir-swap'), movedOut);
      fs.symlinkSync(movedOut, path.join(repo, 'dir-swap'));
      assert.equal(rootDocument(repo, 'dir-wrapper.tex'), false);
      assert.equal(rootDocument(repo, 'dir-swap/doc.tex'), false);
      fs.unlinkSync(path.join(repo, 'dir-swap'));
      fs.renameSync(movedOut, path.join(repo, 'dir-swap'));
      assert.equal(rootDocument(repo, 'dir-wrapper.tex'), true);

      // Replacing a compiledBefore/current entry with a symlink must not emit root: true.
      const introFile = path.join(repo, 'sections/intro.tex');
      const introContent = fs.readFileSync(introFile, 'utf8');
      fs.unlinkSync(introFile);
      fs.symlinkSync(path.join(repo, 'main.tex'), introFile);
      const withSymlinkedCompiled = new Map((await repositoryFiles(repo, 'sections/intro.tex')).map(item => [item.path, item]));
      assert.deepEqual(withSymlinkedCompiled.get('sections/intro.tex'), { path: 'sections/intro.tex' });
      fs.unlinkSync(introFile);
      fs.writeFileSync(introFile, introContent);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('renameWithRetry retries transient Windows sharing violations, preserves no-overwrite, and honors abort signals', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-rename-retry-'));
  const original = fs.promises.rename;
  try {
    let calls = 0;
    fs.promises.rename = (async () => {
      calls++;
      if (calls < 3) throw Object.assign(new Error('busy'), { code: calls === 1 ? 'EPERM' : 'EBUSY' });
    }) as typeof fs.promises.rename;
    await renameWithRetry('from.tmp', 'to.png', { platform: 'win32' });
    assert.equal(calls, 3);
    calls = 0;
    await assert.rejects(() => renameWithRetry('from.tmp', 'to.png', { platform: 'linux' }), { code: 'EPERM' });
    assert.equal(calls, 1);

    // Non-overwriting moves must re-check destination absence before retrying so
    // an external file created during backoff is never replaced.
    const src = path.join(dir, 'source.tex');
    const dst = path.join(dir, 'dest.tex');
    fs.writeFileSync(src, 'source');
    calls = 0;
    fs.promises.rename = (async (from, to) => {
      calls++;
      if (calls === 1) {
        fs.writeFileSync(dst, 'created concurrently');
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      return original(from, to);
    }) as typeof fs.promises.rename;
    await assert.rejects(() => renameWithRetry(src, dst, { platform: 'win32', overwrite: false }), /already exists/);
    assert.equal(calls, 1);
    assert.equal(fs.readFileSync(dst, 'utf8'), 'created concurrently');
    assert.equal(fs.readFileSync(src, 'utf8'), 'source');

    // Unexpected destination lstat errors must not be treated as absence (fail closed).
    const originalLstat = fs.promises.lstat;
    calls = 0;
    fs.promises.lstat = (async () => {
      throw Object.assign(new Error('i/o failure'), { code: 'EIO' });
    }) as typeof fs.promises.lstat;
    fs.promises.rename = (async () => {
      calls++;
    }) as typeof fs.promises.rename;
    try {
      await assert.rejects(() => renameWithRetry(src, dst, { platform: 'win32', overwrite: false }), { code: 'EIO' });
      assert.equal(calls, 0);
    } finally {
      fs.promises.lstat = originalLstat;
    }

    // Aborting during retry backoff stops immediately without issuing another rename.
    const controller = new AbortController();
    calls = 0;
    fs.promises.rename = (async () => {
      calls++;
      if (calls === 1) {
        setTimeout(() => controller.abort(new Error('client disconnected')), 5);
        throw Object.assign(new Error('busy'), { code: 'EPERM' });
      }
    }) as typeof fs.promises.rename;
    await assert.rejects(
      () => renameWithRetry(src, dst, { platform: 'win32', signal: controller.signal }),
      /client disconnected/,
    );
    assert.equal(calls, 1);
  } finally {
    fs.promises.rename = original;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('renameRepositoryEntry preserves both files and reports the recovery path if a case-only rename collides after the hop', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-case-rename-'));
  const repo = path.join(dir, 'paper');
  fs.mkdirSync(path.join(repo, 'figures'), { recursive: true });
  gitRepo(repo);
  const src = path.join(repo, 'figures/fig1.png');
  const dst = path.join(repo, 'figures/FIG1.png');
  fs.writeFileSync(src, 'original');
  const caseSensitive = !fs.existsSync(dst);
  if (caseSensitive) fs.linkSync(src, dst);
  const originalRename = fs.promises.rename;
  let hopped = false;
  fs.promises.rename = (async (from, to) => {
    await originalRename(from, to);
    if (!hopped) {
      hopped = true;
      if (caseSensitive && fs.existsSync(dst)) fs.unlinkSync(dst);
      fs.writeFileSync(dst, 'concurrent');
      if (!fs.existsSync(src)) fs.writeFileSync(src, 'concurrent');
    }
  }) as typeof fs.promises.rename;
  try {
    let caught: unknown;
    try {
      await renameRepositoryEntry(repo, 'figures/fig1.png', 'figures/FIG1.png');
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof Error, 'expected case-only rename conflict to throw');
    assert.match(caught.message, /already exists/);
    const match = caught.message.match(/preserved at “([^”]+)”/);
    assert.ok(match, `expected recovery path in error message, got: ${caught.message}`);
    assert.match(match[1], /^figures\/\.papilot-rename-/);
    assert.equal(fs.readFileSync(path.join(repo, match[1]), 'utf8'), 'original');
    assert.equal(fs.readFileSync(dst, 'utf8'), 'concurrent');
  } finally {
    fs.promises.rename = originalRename;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
