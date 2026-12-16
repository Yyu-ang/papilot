import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  applyManagedGitEnvironment,
  downloadGitArchive,
  gitDownloadUrls,
  installManagedGit,
  managedGitBinary,
  managedGitDir,
  managedGitEnvironment,
  managedGitRoot,
  readGitPreference,
  removeManagedGit,
  restoreSystemGitEnvironment,
  verifyGitArchive,
  withManagedGit,
  writeGitPreference,
} from '../bin/git-assets.mjs';
import { tarCommand } from '../bin/agent-paths.mjs';
import { ManagedGitInstaller, createProxyAwareFetcher, ensureManagedGitOnStartup } from '../src/server/managed-git.ts';
import { buildApp, gitQueue } from '../src/server/app.ts';
import { createRuntime } from '../src/server/runtime.ts';

function createFixtureTarball(t: test.TestContext, platform: NodeJS.Platform = process.platform) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-git-tar-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stage = path.join(root, 'stage');
  const relBin = platform === 'win32' ? 'cmd/git.exe' : 'bin/git';
  const binPath = path.join(stage, relBin);
  fs.mkdirSync(path.dirname(binPath), { recursive: true });
  fs.writeFileSync(binPath, platform === 'win32' ? 'fixture' : '#!/bin/sh\necho "git version 2.56.1.fixture"\n', { mode: 0o755 });
  fs.mkdirSync(path.join(stage, 'etc'), { recursive: true });
  fs.writeFileSync(path.join(stage, 'etc/gitconfig'), '[core]\n  autocrlf = false\n');
  const archivePath = path.join(root, 'fixture-git.tar.gz');
  execFileSync(tarCommand(), ['-czf', archivePath, '-C', stage, '.']);
  const bytes = fs.readFileSync(archivePath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { root, bytes, sha256 };
}

test('gitDownloadUrls prefers env override, then CDN mirrors, then GitHub Releases', () => {
  const manifest = {
    repository: 'desktop/dugite-native',
    version: 'v2.56.1',
    mirrors: ['https://cdn.papilot.ai/tools/git/v2.56.1/', 'https://backup.papilot.ai/git'],
    assets: { 'darwin-arm64': { name: 'dugite.tar.gz', sha256: 'abc' } },
  };
  const asset = { key: 'darwin-arm64', version: 'v2.56.1', repository: 'desktop/dugite-native', name: 'dugite.tar.gz', sha256: 'abc' };
  const urls = gitDownloadUrls(asset, { PAPILOT_GIT_DOWNLOAD_BASE: 'https://override.papilot.ai/git/,https://cdn.papilot.ai/tools/git/v2.56.1' }, manifest);
  assert.deepEqual(urls, [
    'https://override.papilot.ai/git/dugite.tar.gz',
    'https://cdn.papilot.ai/tools/git/v2.56.1/dugite.tar.gz',
    'https://backup.papilot.ai/git/dugite.tar.gz',
    'https://github.com/desktop/dugite-native/releases/download/v2.56.1/dugite.tar.gz',
  ]);
  const mirrorsOnly = gitDownloadUrls(asset, { PAPILOT_GIT_DOWNLOAD_MIRRORS_ONLY: '1' }, manifest);
  assert.deepEqual(mirrorsOnly, [
    'https://cdn.papilot.ai/tools/git/v2.56.1/dugite.tar.gz',
    'https://backup.papilot.ai/git/dugite.tar.gz',
  ]);
});

test('relocated Git environments configure helpers per platform and deduplicate PATH', () => {
  const base = { PATH: '/tools', Path: 'C:\\tools', GIT_TEMPLATE_DIR: '/templates', GIT_SSL_CAINFO: '/company/ca.pem', GIT_CONFIG_SYSTEM: '/company/gitconfig' };
  for (const platform of ['darwin', 'linux', 'win32'] as const) for (const arch of ['x64', 'arm64'] as const) {
    const pathApi = platform === 'win32' ? path.win32 : path.posix;
    const directory = platform === 'win32' ? 'C:\\with spaces\\Git' : '/with spaces/Git';
    const env = managedGitEnvironment(base, directory, platform, arch);
    assert.equal(env.GIT_CONFIG_SYSTEM, base.GIT_CONFIG_SYSTEM);
    assert.equal(env.GIT_TEMPLATE_DIR, base.GIT_TEMPLATE_DIR);
    assert.equal(env.GIT_SSL_CAINFO, base.GIT_SSL_CAINFO);
    assert.equal(env.PAPILOT_MANAGED_GIT_DIR, directory);
    if (platform === 'win32') {
      assert.equal(env.Path, undefined);
      assert.equal(env.GIT_EXEC_PATH, pathApi.join(directory, arch === 'arm64' ? 'clangarm64' : 'ucrt64', 'libexec/git-core'));
      assert.ok(env.PATH!.includes(pathApi.join(directory, 'usr/bin')));
    } else {
      assert.equal(env.GIT_EXEC_PATH, pathApi.join(directory, 'libexec/git-core'));
    }
    if (platform === 'linux') assert.equal(env.PREFIX, directory);
    // Repeated application does not duplicate prepended directories.
    const twice = managedGitEnvironment(env, directory, platform, arch);
    assert.equal(twice.PATH, env.PATH);
  }
  const linux = managedGitEnvironment({}, '/with spaces/Git', 'linux');
  assert.equal(linux.GIT_TEMPLATE_DIR, '/with spaces/Git/share/git-core/templates');
  assert.equal(linux.GIT_SSL_CAINFO, '/with spaces/Git/ssl/cacert.pem');
});

test('withManagedGit prefers working system Git, skips macOS stub, and activates managed fallback', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-with-git-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const dir = managedGitDir(dataDir, 'v2.56.1');
  for (const rel of ['bin/git', 'cmd/git.exe']) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '#!/bin/sh\necho "git version 2.56.1"\n', { mode: 0o755 });
  }

  // Missing system Git activates managed Git using the native host platform layout.
  const hostPlatform = process.platform;
  const fallback = await withManagedGit({ PATH: '' }, dataDir, { platform: hostPlatform, arch: process.arch, probe: async () => true });
  assert.equal(fallback.source, 'managed');
  assert.equal(fallback.directory, dir);
  const expectedBinDir = hostPlatform === 'win32' ? path.win32.join(dir, 'cmd') : path.posix.join(dir, 'bin');
  assert.ok(fallback.env.PATH!.startsWith(expectedBinDir));

  // Working system Git wins over managed Git.
  if (process.platform !== 'win32') {
    const system = path.join(root, 'system');
    fs.mkdirSync(system);
    fs.writeFileSync(path.join(system, 'git'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const seen: string[] = [];
    const kept = await withManagedGit({ PATH: system }, dataDir, { platform: 'linux', arch: 'x64', probe: async file => { seen.push(file); return true; } });
    assert.equal(kept.source, 'system');
    assert.deepEqual(seen, [path.join(system, 'git')]);
  }

  // macOS placeholder never executes /usr/bin/git without developer tools.
  if (process.platform === 'darwin') {
    const seen: string[] = [];
    const mac = await withManagedGit({ PATH: '/usr/bin' }, dataDir, {
      platform: 'darwin',
      arch: 'arm64',
      probe: async file => {
        seen.push(file);
        return file !== '/usr/bin/xcode-select';
      },
    });
    assert.equal(mac.source, 'managed');
    assert.deepEqual(seen, ['/usr/bin/xcode-select', managedGitBinary(dir, 'darwin')]);
  }
});

test('installManagedGit falls back from a failing CDN mirror to the next source, verifies SHA-256, caches, and prunes old versions', async t => {
  const { bytes, sha256 } = createFixtureTarball(t);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-git-install-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const oldDir = managedGitDir(dataDir, 'v2.40.0');
  fs.mkdirSync(oldDir, { recursive: true });
  fs.writeFileSync(path.join(oldDir, 'stale'), 'old');

  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url || '');
    if (req.url === '/cdn-error/fixture.tar.gz') {
      res.writeHead(503);
      res.end('cdn down');
      return;
    }
    if (req.url === '/cdn-corrupt/fixture.tar.gz') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end('tampered bytes');
      return;
    }
    if (req.url === '/fallback/fixture.tar.gz') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes.length) });
      res.end(bytes);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;
  const manifest = {
    repository: 'desktop/dugite-native',
    version: 'v2.56.1-test',
    mirrors: [
      `http://127.0.0.1:${port}/cdn-error`,
      `http://127.0.0.1:${port}/cdn-corrupt`,
      `http://127.0.0.1:${port}/fallback`,
    ],
    assets: {
      [`${process.platform}-${process.arch}`]: { name: 'fixture.tar.gz', sha256 },
    },
  };

  let progressCalls = 0;
  const installed = await installManagedGit({
    dataDir,
    manifest,
    env: { PAPILOT_GIT_DOWNLOAD_MIRRORS_ONLY: '1' },
    verify: process.platform !== 'win32',
    onProgress: () => { progressCalls++; },
  });
  assert.equal(installed.fromCache, false);
  assert.equal(installed.sourceUrl, `http://127.0.0.1:${port}/fallback/fixture.tar.gz`);
  assert.ok(progressCalls > 0);
  assert.deepEqual(hits, [
    '/cdn-error/fixture.tar.gz',
    '/cdn-corrupt/fixture.tar.gz',
    '/fallback/fixture.tar.gz',
  ]);
  assert.ok(fs.existsSync(installed.executable));
  assert.equal(fs.existsSync(oldDir), false, 'Old installed version is pruned');
  const gitconfig = fs.readFileSync(path.join(installed.directory, 'etc/gitconfig'), 'utf8');
  assert.match(gitconfig, /email = papilot@localhost/);
  assert.match(gitconfig, /autocrlf = false/);
  assert.ok(fs.existsSync(path.join(installed.directory, 'licenses/Git-COPYING.txt')));

  // Second install reuses verified cached archive without hitting the network.
  hits.length = 0;
  const cached = await installManagedGit({
    dataDir,
    manifest,
    env: { PAPILOT_GIT_DOWNLOAD_MIRRORS_ONLY: '1' },
    verify: process.platform !== 'win32',
  });
  assert.equal(cached.fromCache, true);
  assert.deepEqual(hits, []);
});

test('downloadGitArchive rejects corrupted archives and insecure HTTPS-to-HTTP redirects', async () => {
  verifyGitArchive(Buffer.from('ok'), createHash('sha256').update('ok').digest('hex'));
  assert.throws(() => verifyGitArchive(Buffer.from('bad'), '0'.repeat(64)), /checksum/);

  const manifest = {
    repository: 'desktop/dugite-native',
    version: 'v2.56.1',
    mirrors: ['https://cdn.papilot.ai/git'],
    assets: { 'darwin-arm64': { name: 'a.tar.gz', sha256: '0'.repeat(64) } },
  };
  await assert.rejects(
    () => downloadGitArchive({
      platform: 'darwin',
      arch: 'arm64',
      manifest,
      env: { PAPILOT_GIT_DOWNLOAD_MIRRORS_ONLY: '1' },
      fetcher: (async () => new Response(null, { status: 302, headers: { location: 'http://insecure.example/a.tar.gz' } })) as typeof fetch,
    }),
    /invalid download redirect/i,
  );
  await assert.rejects(
    () => downloadGitArchive({
      platform: 'darwin',
      arch: 'arm64',
      manifest: { ...manifest, mirrors: [] },
      env: {},
      fetcher: (async () => new Response(null, { status: 302, headers: { location: 'https://evil.example/a.tar.gz' } })) as typeof fetch,
    }),
    /invalid download redirect/i,
  );
});

test('ManagedGitInstaller deduplicates concurrent installs and hot-activates env on startup and install', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-git-hot-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const targetDir = managedGitDir(dataDir);
  const binPath = managedGitBinary(targetDir);
  fs.mkdirSync(path.dirname(binPath), { recursive: true });
  fs.writeFileSync(binPath, '#!/bin/sh\necho "git version 2.56.1"\n', { mode: 0o755 });

  const env: NodeJS.ProcessEnv = { PATH: '' };
  const installer = new ManagedGitInstaller(dataDir, { env, probe: async () => true });
  const [a, b] = await Promise.all([installer.install(), installer.install()]);
  assert.equal(a.source, 'managed');
  assert.equal(b.source, 'managed');
  assert.equal(env.PAPILOT_MANAGED_GIT_DIR, targetDir);
  assert.ok(env.PATH!.includes(path.dirname(binPath)));

  // Startup activation reuses previously installed managed Git.
  const freshEnv: NodeJS.ProcessEnv = { PATH: '' };
  const startup = await ensureManagedGitOnStartup(dataDir, freshEnv, { probe: async () => true });
  assert.equal(startup.source, 'managed');
  assert.equal(freshEnv.PAPILOT_MANAGED_GIT_DIR, targetDir);
  applyManagedGitEnvironment(freshEnv, targetDir);
  assert.equal(freshEnv.PAPILOT_MANAGED_GIT_DIR, targetDir);

  // Restoring system Git reverts the exact original environment keys.
  assert.equal(restoreSystemGitEnvironment(freshEnv), true);
  assert.equal(freshEnv.PATH, '');
  assert.equal(freshEnv.PAPILOT_MANAGED_GIT_DIR, undefined);
  assert.equal(freshEnv.GIT_EXEC_PATH, undefined);
});

test('ManagedGitInstaller switches between system and lightweight Git and removes managed files', async t => {
  if (process.platform === 'win32') return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-git-switch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const systemBin = path.join(root, 'system');
  fs.mkdirSync(systemBin, { recursive: true });
  fs.writeFileSync(path.join(systemBin, 'git'), '#!/bin/sh\necho "git version 2.49.0"\n', { mode: 0o755 });
  const managedDir = managedGitDir(dataDir);
  const managedBin = managedGitBinary(managedDir);
  fs.mkdirSync(path.dirname(managedBin), { recursive: true });
  fs.writeFileSync(managedBin, '#!/bin/sh\necho "git version 2.56.1"\n', { mode: 0o755 });

  const env: NodeJS.ProcessEnv = { PATH: systemBin };
  const installer = new ManagedGitInstaller(dataDir, { env, probe: async () => true });

  // Initially system Git is active even when lightweight Git is on disk.
  const initial = await installer.inspect();
  assert.equal(initial.source, 'system');
  assert.equal(initial.systemAvailable, true);
  assert.equal(initial.managedInstalled, true);

  // Switch to lightweight Git without restarting.
  const toManaged = await installer.switchSource('managed');
  assert.equal(toManaged.source, 'managed');
  assert.equal(env.PAPILOT_MANAGED_GIT_DIR, managedDir);
  assert.equal(readGitPreference(dataDir), 'managed');
  const afterManaged = await installer.inspect();
  assert.equal(afterManaged.source, 'managed');
  assert.equal(afterManaged.systemAvailable, true);

  // Restart with saved 'managed' preference stays on lightweight Git.
  const restartManaged = await withManagedGit({ PATH: systemBin }, dataDir, { probe: async () => true });
  assert.equal(restartManaged.source, 'managed');

  // Switch back to system Git without restarting.
  const toSystem = await installer.switchSource('system');
  assert.equal(toSystem.source, 'system');
  assert.equal(env.PATH, systemBin);
  assert.equal(env.PAPILOT_MANAGED_GIT_DIR, undefined);
  assert.equal(readGitPreference(dataDir), 'auto');

  // Switch to managed again, then remove lightweight Git: restores system Git & deletes files.
  await installer.switchSource('managed');
  const removed = await installer.remove();
  assert.equal(removed.source, 'system');
  assert.equal(env.PATH, systemBin);
  assert.equal(env.PAPILOT_MANAGED_GIT_DIR, undefined);
  assert.equal(fs.existsSync(managedDir), false);

  // Force-installing re-activates lightweight Git even when system Git is available.
  fs.mkdirSync(path.dirname(managedBin), { recursive: true });
  fs.writeFileSync(managedBin, '#!/bin/sh\necho "git version 2.56.1"\n', { mode: 0o755 });
  const forced = await installer.install({ force: true });
  assert.equal(forced.source, 'managed');
  assert.equal(env.PAPILOT_MANAGED_GIT_DIR, managedDir);
  assert.equal(readGitPreference(dataDir), 'managed');
});

test('POST /api/runtime/git/install enforces local requests and returns updated requirements', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-git-route-'));
  const runtime = await createRuntime(dataDir);
  let app: Awaited<ReturnType<typeof buildApp>> | null = null;
  t.after(async () => {
    try {
      await app?.close();
    } finally {
      try {
        await runtime.workspace.close();
      } finally {
        runtime.store.close();
        fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
      }
    }
  });
  let installed = false;
  let calls = 0;
  let cancelNextInstall = false;
  app = await buildApp({
    listener: { kind: 'local', port: 4321, publicOrigin: 'https://remote.example', owner: 'owner@example.com' },
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    csrf: 'test-csrf',
    serialGit: gitQueue(),
    dist: null,
    version: '0.17.1',
    systemRequirements: async () => ({
      platform: 'darwin',
      checks: [
        { id: 'git', ok: installed },
        { id: 'latexmk', ok: true },
        { id: 'synctex', ok: true },
        { id: 'tex-engine', ok: true },
      ],
      gitInstall: { supported: true, ...(installed ? { source: 'managed' as const, version: 'v2.56.1' } : {}) },
    }),
    gitInstaller: {
      supported: true,
      installing: false,
      progress: null,
      status() {
        return {
          supported: true,
          installing: false,
          version: 'v2.56.1',
          progress: installed ? null : { phase: 'downloading' as const, downloaded: 1024, total: 4096 },
        };
      },
      async install() {
        calls++;
        if (cancelNextInstall) {
          cancelNextInstall = false;
          throw Object.assign(new Error('Git download was canceled.'), { code: 'GIT_DOWNLOAD_CANCELED' });
        }
        installed = true;
        return { ok: true, source: 'managed', version: 'v2.56.1' };
      },
      async switchSource(source: 'system' | 'managed') {
        return { ok: true, source, version: source === 'managed' ? 'v2.56.1' : '2.49.0' };
      },
      async remove() {
        installed = false;
        return { ok: true, source: 'none' as const };
      },
    },
  });
  t.after(() => app.close());

  const statusBefore = await app.inject({
    method: 'GET',
    url: '/api/runtime/git/status',
    remoteAddress: '127.0.0.1',
    headers: { host: '127.0.0.1:4321' },
  });
  assert.equal(statusBefore.statusCode, 200);
  assert.deepEqual(statusBefore.json().progress, { phase: 'downloading', downloaded: 1024, total: 4096 });

  const remote = await app.inject({
    method: 'POST',
    url: '/api/runtime/git/install',
    remoteAddress: '127.0.0.1',
    headers: {
      host: 'remote.example',
      origin: 'https://remote.example',
      'tailscale-user-login': 'owner@example.com',
      'x-papilot-token': 'test-csrf',
      'content-type': 'application/json',
    },
    payload: {},
  });
  assert.equal(remote.statusCode, 403);
  assert.equal(calls, 0);

  const local = await app.inject({
    method: 'POST',
    url: '/api/runtime/git/install',
    remoteAddress: '127.0.0.1',
    headers: {
      host: '127.0.0.1:4321',
      origin: 'http://127.0.0.1:4321',
      'x-papilot-token': 'test-csrf',
      'content-type': 'application/json',
    },
    payload: {},
  });
  assert.equal(local.statusCode, 200);
  const body = local.json();
  assert.equal(calls, 1);
  assert.equal(body.ok, true);
  assert.equal(body.source, 'managed');
  assert.equal(body.requirements.checks[0].ok, true);
  assert.equal(body.requirements.gitInstall.source, 'managed');

  const switched = await app.inject({
    method: 'POST',
    url: '/api/runtime/git/source',
    remoteAddress: '127.0.0.1',
    headers: {
      host: '127.0.0.1:4321',
      origin: 'http://127.0.0.1:4321',
      'x-papilot-token': 'test-csrf',
      'content-type': 'application/json',
    },
    payload: { source: 'system' },
  });
  assert.equal(switched.statusCode, 200);
  assert.equal(switched.json().source, 'system');

  const removed = await app.inject({
    method: 'POST',
    url: '/api/runtime/git/remove',
    remoteAddress: '127.0.0.1',
    headers: {
      host: '127.0.0.1:4321',
      origin: 'http://127.0.0.1:4321',
      'x-papilot-token': 'test-csrf',
      'content-type': 'application/json',
    },
    payload: {},
  });
  assert.equal(removed.statusCode, 200);
  assert.equal(removed.json().source, 'none');
  assert.equal(removed.json().requirements.checks[0].ok, false);

  // Cancellation preserves a machine-readable code for non-English locales.
  cancelNextInstall = true;
  const canceled = await app.inject({
    method: 'POST',
    url: '/api/runtime/git/install',
    remoteAddress: '127.0.0.1',
    headers: {
      host: '127.0.0.1:4321',
      origin: 'http://127.0.0.1:4321',
      'x-papilot-token': 'test-csrf',
      'content-type': 'application/json',
    },
    payload: {},
  });
  assert.equal(canceled.statusCode, 409);
  assert.equal(canceled.json().code, 'GIT_DOWNLOAD_CANCELED');
});

test('connectTimeoutMs only guards response headers and does not abort slow body streaming', async t => {
  const payload = Buffer.alloc(64 * 1024, 0x61);
  const sha256 = createHash('sha256').update(payload).digest('hex');
  const manifest = {
    repository: 'desktop/dugite-native',
    version: 'v2.56.1',
    mirrors: [],
    assets: { 'darwin-arm64': { name: 'slow.tar.gz', sha256 } },
  };
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(payload.length) });
    const half = payload.subarray(0, payload.length / 2);
    const rest = payload.subarray(payload.length / 2);
    res.write(half);
    setTimeout(() => res.end(rest), 120);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address() as { port: number };

  const result = await downloadGitArchive({
    platform: 'darwin',
    arch: 'arm64',
    manifest,
    urls: [`http://127.0.0.1:${port}/slow.tar.gz`],
    connectTimeoutMs: 50,
    stallTimeoutMs: 500,
    timeoutMs: 2000,
  });
  assert.deepEqual(result.bytes, payload);
});

test('inherited managed Git env vars strip cleanly after restart and Windows Path is not doubled', async () => {
  const managedDir = '/tmp/papilot-git-inherit/tools/git/v2.56.1';
  const inheritedEnv: NodeJS.ProcessEnv = {
    PATH: `${managedDir}/bin:/usr/local/bin:/usr/bin`,
    GIT_EXEC_PATH: `${managedDir}/libexec/git-core`,
    GIT_TEMPLATE_DIR: `${managedDir}/share/git-core/templates`,
    GIT_CONFIG_SYSTEM: `${managedDir}/etc/gitconfig`,
    PREFIX: managedDir,
    GIT_SSL_CAINFO: '/etc/ssl/custom-ca.pem',
    PAPILOT_MANAGED_GIT_DIR: managedDir,
  };
  const restored = restoreSystemGitEnvironment(inheritedEnv, 'linux');
  assert.equal(restored, true);
  assert.equal(inheritedEnv.PATH, '/usr/local/bin:/usr/bin');
  assert.equal(inheritedEnv.GIT_EXEC_PATH, undefined);
  assert.equal(inheritedEnv.GIT_TEMPLATE_DIR, undefined);
  assert.equal(inheritedEnv.GIT_CONFIG_SYSTEM, undefined);
  assert.equal(inheritedEnv.PREFIX, undefined);
  assert.equal(inheritedEnv.PAPILOT_MANAGED_GIT_DIR, undefined);
  // Unrelated user-configured CA bundle outside the managed dir stays intact.
  assert.equal(inheritedEnv.GIT_SSL_CAINFO, '/etc/ssl/custom-ca.pem');

  // Windows mixed-case Path must not double entries across apply/restore cycles.
  const winEnv: NodeJS.ProcessEnv = { Path: 'C:\\Windows\\System32;C:\\Tools' };
  applyManagedGitEnvironment(winEnv, 'C:\\papilot\\tools\\git\\v2.56.1', 'win32', 'x64');
  const winEntries = (winEnv.PATH || '').split(';');
  assert.equal(winEntries.filter(entry => entry.toLowerCase() === 'c:\\windows\\system32').length, 1);
  assert.equal(winEntries.filter(entry => entry.toLowerCase() === 'c:\\tools').length, 1);
  restoreSystemGitEnvironment(winEnv, 'win32');
  assert.equal(winEnv.Path, 'C:\\Windows\\System32;C:\\Tools');
  assert.equal(winEnv.PATH, undefined);
});

test('installManagedGit honors abort during verify and ManagedGitInstaller serializes switch and remove', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-git-race-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const archive = createFixtureTarball(t, 'darwin');
  const manifest = {
    repository: 'desktop/dugite-native',
    version: 'v2.56.1',
    mirrors: [],
    assets: { 'darwin-arm64': { name: 'fixture.tar.gz', sha256: archive.sha256 } },
  };
  const controller = new AbortController();
  await assert.rejects(
    () => installManagedGit({
      dataDir,
      platform: 'darwin',
      arch: 'arm64',
      manifest,
      urls: ['https://cdn.papilot.test/fixture.tar.gz'],
      fetcher: (async () => new Response(archive.bytes, { status: 200 })) as typeof fetch,
      signal: controller.signal,
      probe: async () => {
        controller.abort();
        return true;
      },
    }),
    (err: { code?: string }) => err.code === 'GIT_DOWNLOAD_CANCELED',
  );
  assert.equal(fs.existsSync(managedGitDir(dataDir, 'v2.56.1')), false);

  // Serialize concurrent switchSource('managed') and remove() so switch cannot activate a removed directory.
  const dir = managedGitDir(dataDir, 'v2.56.1');
  const bin = managedGitBinary(dir, 'darwin');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '#!/bin/sh\necho "git version 2.56.1"\n', { mode: 0o755 });
  const env: NodeJS.ProcessEnv = { PATH: '' };
  let releaseProbe!: () => void;
  const probeGate = new Promise<void>(resolve => { releaseProbe = resolve; });
  const installer = new ManagedGitInstaller(dataDir, {
    env,
    platform: 'darwin',
    arch: 'arm64',
    probe: async file => {
      if (file === bin) {
        await probeGate;
        return fs.existsSync(file);
      }
      return false;
    },
  });
  const switching = installer.switchSource('managed');
  const removing = installer.remove();
  releaseProbe();
  await switching;
  const removedResult = await removing;
  assert.equal(removedResult.source, 'none');
  assert.equal(env.PAPILOT_MANAGED_GIT_DIR, undefined);
  assert.equal(fs.existsSync(dir), false);
});

test('stalled HTTPS proxy CONNECT honors connectTimeoutMs, cancellation, and mirror fallback', async t => {
  const sockets = new Set<net.Socket>();
  const stalledProxy = net.createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('data', () => { /* intentionally withhold CONNECT response */ });
  });
  await new Promise<void>(resolve => stalledProxy.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const s of sockets) s.destroy();
    stalledProxy.close();
  });
  const { port: proxyPort } = stalledProxy.address() as { port: number };

  const payload = Buffer.from('mirror-fallback-payload');
  const sha256 = createHash('sha256').update(payload).digest('hex');
  const manifest = {
    repository: 'desktop/dugite-native',
    version: 'v2.56.1',
    mirrors: [],
    assets: { 'darwin-arm64': { name: 'fixture.tar.gz', sha256 } },
  };
  const fetcher = createProxyAwareFetcher(
    { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`, NO_PROXY: 'direct.papilot.test' },
    (async (url: string | URL | Request) => {
      const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      if (href.startsWith('https://direct.papilot.test/')) return new Response(payload, { status: 200 });
      throw new Error(`Unexpected direct fetch: ${href}`);
    }) as typeof fetch,
  );

  // 1. Timeout aborts a stalled CONNECT promptly instead of hanging.
  const startedAt = Date.now();
  await assert.rejects(
    () => downloadGitArchive({
      platform: 'darwin',
      arch: 'arm64',
      manifest,
      urls: ['https://stalled.papilot.test/fixture.tar.gz'],
      fetcher,
      connectTimeoutMs: 60,
      timeoutMs: 300,
    }),
    (err: { code?: string }) => err.code === 'GIT_DOWNLOAD_TIMEOUT',
  );
  assert.ok(Date.now() - startedAt < 280, 'stalled CONNECT should fail on connectTimeoutMs');

  // 2. Explicit AbortController cancels a stalled CONNECT immediately.
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 40);
  const cancelStart = Date.now();
  await assert.rejects(
    () => downloadGitArchive({
      platform: 'darwin',
      arch: 'arm64',
      manifest,
      urls: ['https://stalled.papilot.test/fixture.tar.gz'],
      fetcher,
      signal: controller.signal,
      connectTimeoutMs: 5000,
      timeoutMs: 5000,
    }),
    (err: { code?: string }) => err.code === 'GIT_DOWNLOAD_CANCELED',
  );
  assert.ok(Date.now() - cancelStart < 400, 'explicit cancel should abort stalled CONNECT promptly');

  // 3. Mirror fallback succeeds on the second URL after the first stalls behind the proxy.
  const fallback = await downloadGitArchive({
    platform: 'darwin',
    arch: 'arm64',
    manifest,
    urls: ['https://stalled.papilot.test/fixture.tar.gz', 'https://direct.papilot.test/fixture.tar.gz'],
    fetcher,
    connectTimeoutMs: 60,
    timeoutMs: 1000,
  });
  assert.deepEqual(fallback.bytes, payload);
  assert.equal(fallback.sourceUrl, 'https://direct.papilot.test/fixture.tar.gz');
});

test('reinstalling managed Git preserves preference.json and overlapping forced install activates managed Git', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-git-pref-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const archive = createFixtureTarball(t, 'darwin');
  const manifest = {
    repository: 'desktop/dugite-native',
    version: 'v2.56.1',
    mirrors: [],
    assets: { 'darwin-arm64': { name: 'fixture.tar.gz', sha256: archive.sha256 } },
  };
  writeGitPreference(dataDir, 'managed');
  fs.mkdirSync(managedGitDir(dataDir, 'v2.55.0'), { recursive: true });
  await installManagedGit({
    dataDir,
    platform: 'darwin',
    arch: 'arm64',
    manifest,
    urls: ['https://cdn.papilot.test/fixture.tar.gz'],
    fetcher: (async () => new Response(archive.bytes, { status: 200 })) as typeof fetch,
    probe: async () => true,
  });
  assert.equal(readGitPreference(dataDir), 'managed');
  assert.equal(fs.existsSync(managedGitDir(dataDir, 'v2.55.0')), false);

  // Overlapping forced install arriving while a non-forced install probes system Git still activates managed Git.
  const hostPlatform = process.platform;
  const hostArch = process.arch;
  const hostManagedDir = managedGitDir(dataDir, 'v2.56.1');
  const hostManagedBin = managedGitBinary(hostManagedDir, hostPlatform);
  fs.mkdirSync(path.dirname(hostManagedBin), { recursive: true });
  fs.writeFileSync(hostManagedBin, hostPlatform === 'win32' ? 'fixture' : '#!/bin/sh\necho "git version 2.56.1"\n', { mode: 0o755 });
  const sysDir = path.join(dataDir, 'sysbin');
  fs.mkdirSync(sysDir, { recursive: true });
  const sysGit = path.join(sysDir, hostPlatform === 'win32' ? 'git.exe' : 'git');
  fs.writeFileSync(sysGit, hostPlatform === 'win32' ? 'fixture' : '#!/bin/sh\necho "git version 2.49.0"\n', { mode: 0o755 });
  const env: NodeJS.ProcessEnv = { PATH: sysDir };
  let releaseSystemProbe!: () => void;
  let markSystemProbeStarted!: () => void;
  const systemProbeGate = new Promise<void>(resolve => { releaseSystemProbe = resolve; });
  const systemProbeStarted = new Promise<void>(resolve => { markSystemProbeStarted = resolve; });
  const installer = new ManagedGitInstaller(dataDir, {
    env,
    platform: hostPlatform,
    arch: hostArch,
    probe: async file => {
      if (file === sysGit) {
        markSystemProbeStarted();
        await systemProbeGate;
        return true;
      }
      return true;
    },
  });
  const first = installer.install({ force: false });
  await systemProbeStarted;
  const second = installer.install({ force: true });
  assert.equal(first, second);
  releaseSystemProbe();
  const result = await first;
  assert.equal(result.source, 'managed');
  assert.equal(env.PAPILOT_MANAGED_GIT_DIR, hostManagedDir);
  assert.equal(readGitPreference(dataDir), 'managed');
});

test('removeManagedGit quarantines atomically so locked-file or partial-deletion failures never leave a broken active Git', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-git-quarantine-'));
  t.after(() => {
    try { fs.chmodSync(path.join(dataDir, 'tools'), 0o700); } catch { /* ignore */ }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const dir = managedGitDir(dataDir, 'v2.56.1');
  const bin = managedGitBinary(dir, process.platform);
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, process.platform === 'win32' ? 'fixture' : '#!/bin/sh\necho "git version 2.56.1"\n', { mode: 0o755 });
  writeGitPreference(dataDir, 'managed');

  // 1. If atomic quarantine rename fails (e.g. Windows EBUSY lock), nothing is deleted.
  assert.throws(
    () => removeManagedGit(dataDir, {
      rename: () => { throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }); },
    }),
    /EBUSY/,
  );
  assert.equal(fs.existsSync(bin), true);
  assert.equal(readGitPreference(dataDir), 'managed');

  // 2. If ManagedGitInstaller.remove() fails before quarantine completes, active env stays intact.
  if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
    const toolsDir = path.dirname(managedGitRoot(dataDir));
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
    applyManagedGitEnvironment(env, dir, process.platform, process.arch);
    const installer = new ManagedGitInstaller(dataDir, { env, platform: process.platform, arch: process.arch, probe: async () => true });
    fs.chmodSync(toolsDir, 0o500);
    try {
      await assert.rejects(() => installer.remove(), /EACCES|EPERM/);
      assert.equal(env.PAPILOT_MANAGED_GIT_DIR, dir);
      assert.equal(fs.existsSync(bin), true);
      assert.equal(readGitPreference(dataDir), 'managed');
    } finally {
      fs.chmodSync(toolsDir, 0o700);
    }
  }

  // 3. If quarantine rename succeeds but rm fails, active path is already gone and quarantine is cleaned on retry.
  removeManagedGit(dataDir, {
    rm: () => { throw Object.assign(new Error('EPERM: locked during cleanup'), { code: 'EPERM' }); },
  });
  assert.equal(fs.existsSync(managedGitRoot(dataDir)), false);
  const toolsDir = path.dirname(managedGitRoot(dataDir));
  const quarantined = fs.readdirSync(toolsDir).filter(name => name.startsWith('.git-removing-'));
  assert.equal(quarantined.length, 1);
  // A subsequent removal sweeps leftover quarantine directories.
  fs.mkdirSync(managedGitRoot(dataDir), { recursive: true });
  removeManagedGit(dataDir);
  assert.deepEqual(fs.readdirSync(toolsDir).filter(name => name.startsWith('.git-removing-')), []);
});
