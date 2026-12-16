import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import {
  CLOUDFLARED_RELEASE_ASSETS,
  CLOUDFLARED_VERSION,
  cloudflaredAssetFor,
  cloudflaredBinaryName,
  downloadCloudflaredAsset,
  resolveHttpsProxyForUrl,
} from '../bin/cloudflared-assets.mjs';
import { terminateTree } from '../desktop/platform.mjs';
import { CloudflaredSupervisor, installCloudflaredBinary, resolveCloudflaredBinary } from '../src/server/connect/cloudflared.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// In the disposable backend, pause after the OS starts the detached child
// but before spawn returns. The test kills the backend as soon as the target
// writes its PID. The backend cannot help register the target in this window.
const pauseOnSpawn = (argument: '--version' | 'tunnel') => `
  import { ChildProcess } from 'node:child_process';
  const start = ChildProcess.prototype.spawn;
  ChildProcess.prototype.spawn = function (options) {
    const result = start.call(this, options);
    if (this.pid && options.args.includes(${JSON.stringify(argument)})) process.kill(process.pid, 'SIGSTOP');
    return result;
  };
`;

function normalizeTestPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function makeFakeCloudflared(dir: string, options: { version?: string; rawOutput?: string; exitCode?: number; executable?: boolean } = {}): string {
  fs.mkdirSync(dir, { recursive: true });
  const exitCode = options.exitCode ?? 0;
  const output = options.rawOutput ?? `cloudflared version ${options.version ?? CLOUDFLARED_VERSION}`;
  if (process.platform === 'win32') {
    const file = path.join(dir, 'cloudflared.cmd');
    fs.writeFileSync(file, `@echo off\r\necho ${output}\r\nexit /b ${exitCode}\r\n`);
    return file;
  }
  const file = path.join(dir, 'cloudflared');
  fs.writeFileSync(file, `#!/bin/sh\necho "${output}"\nexit ${exitCode}\n`, { mode: options.executable === false ? 0o644 : 0o755 });
  fs.chmodSync(file, options.executable === false ? 0o644 : 0o755);
  return file;
}

function writeManagedCandidate(dataDir: string, options: { version?: string; exitCode?: number; executable?: boolean; asDir?: boolean } = {}): string {
  const managedDir = path.join(dataDir, 'connect', 'bin');
  fs.mkdirSync(managedDir, { recursive: true });
  const managedPath = path.join(managedDir, cloudflaredBinaryName());
  if (options.asDir) {
    fs.mkdirSync(managedPath, { recursive: true });
    return managedPath;
  }
  if (process.platform === 'win32') {
    if (options.executable === false) {
      fs.writeFileSync(managedPath, 'not-a-valid-pe-binary');
    } else {
      fs.copyFileSync(process.execPath, managedPath);
    }
    return managedPath;
  }
  const exitCode = options.exitCode ?? 0;
  const version = options.version ?? '2026.11.0';
  fs.writeFileSync(managedPath, `#!/bin/sh\necho "cloudflared version ${version}"\nexit ${exitCode}\n`, { mode: options.executable === false ? 0o644 : 0o755 });
  fs.chmodSync(managedPath, options.executable === false ? 0o644 : 0o755);
  return managedPath;
}

async function waitForPidFile(pidFile: string, timeoutMs = 8000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(pidFile)) {
      const parsed = Number(fs.readFileSync(pidFile, 'utf8').trim());
      if (Number.isInteger(parsed) && parsed > 0) return parsed;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return 0;
}

async function waitForProcessExit(pid: number, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
      await new Promise(resolve => setTimeout(resolve, 50));
    } catch {
      return true;
    }
  }
  return false;
}

test('resolveCloudflaredBinary prioritizes override > managed > bundled > PATH and skips unusable implicit candidates', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-cf-resolve-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const dataDir = path.join(tmp, 'data');
  const bundledDir = path.join(tmp, 'bundled');
  const overrideDir = path.join(tmp, 'override');
  const brokenPathDir = path.join(tmp, 'broken-on-path');
  const fallbackPathDir = path.join(tmp, 'fallback-on-path');
  const bundledBin = makeFakeCloudflared(bundledDir, { version: CLOUDFLARED_VERSION });
  const overrideBin = makeFakeCloudflared(overrideDir, { version: '2026.9.1' });
  const brokenPathBin = makeFakeCloudflared(brokenPathDir, { exitCode: 1 });
  const fallbackPathBin = makeFakeCloudflared(fallbackPathDir, { version: '2026.8.2' });

  // 1. Bundled binary is discovered when usable and no override/managed exists.
  const fromBundled = await resolveCloudflaredBinary(dataDir, {
    PATH: fallbackPathDir,
    PAPILOT_BUNDLED_CLOUDFLARED_PATH: bundledBin,
  });
  assert.equal(fromBundled.available, true);
  if (fromBundled.available) {
    assert.equal(fromBundled.source, 'bundled');
    assert.equal(normalizeTestPath(fromBundled.executablePath), normalizeTestPath(bundledBin));
    assert.equal(fromBundled.version, CLOUDFLARED_VERSION);
  }

  // 2. Unusable bundled paths (missing, directory, non-executable, failing exit code) fall through
  //    to a controlled working PATH fallback — even when the failing bundled directory is prepended to PATH.
  const nonExecBundled = makeFakeCloudflared(path.join(tmp, 'nonexec-bundled'), { executable: false });
  const unusableCandidates = [
    path.join(tmp, 'does-not-exist'),
    bundledDir,
    brokenPathBin,
    ...(process.platform !== 'win32' ? [nonExecBundled] : []),
  ];
  for (const candidate of unusableCandidates) {
    const res = await resolveCloudflaredBinary(dataDir, {
      PATH: [brokenPathDir, fallbackPathDir].join(path.delimiter),
      PAPILOT_BUNDLED_CLOUDFLARED_PATH: candidate,
    });
    assert.equal(res.available, true, `Fallback PATH binary should be selected when bundled candidate is unusable: ${candidate}`);
    if (res.available) {
      assert.equal(res.source, 'path');
      assert.equal(normalizeTestPath(res.executablePath), normalizeTestPath(fallbackPathBin));
      assert.equal(res.version, '2026.8.2');
    }
  }

  // 3. Runnable binary with unrecognized version string still resolves with version: null.
  const customOutputBin = makeFakeCloudflared(path.join(tmp, 'custom-ver'), { rawOutput: 'custom-dev-build' });
  const customRes = await resolveCloudflaredBinary(dataDir, {
    PATH: fallbackPathDir,
    PAPILOT_BUNDLED_CLOUDFLARED_PATH: customOutputBin,
  });
  assert.equal(customRes.available, true);
  if (customRes.available) {
    assert.equal(customRes.source, 'bundled');
    assert.equal(customRes.version, null);
  }

  // 4. Supplied env.PATH is honored without mutating process.env.PATH (including skipping earlier broken PATH entries).
  const fromEnvPath = await resolveCloudflaredBinary(dataDir, { PATH: [brokenPathDir, fallbackPathDir].join(path.delimiter) });
  assert.equal(fromEnvPath.available, true);
  if (fromEnvPath.available) {
    assert.equal(fromEnvPath.source, 'path');
    assert.equal(normalizeTestPath(fromEnvPath.executablePath), normalizeTestPath(fallbackPathBin));
    assert.equal(fromEnvPath.version, '2026.8.2');
  }

  // 5. Unusable managed binary does NOT shadow a working bundled binary.
  writeManagedCandidate(dataDir, { executable: false });
  const fallbackToBundled = await resolveCloudflaredBinary(dataDir, {
    PATH: fallbackPathDir,
    PAPILOT_BUNDLED_CLOUDFLARED_PATH: bundledBin,
  });
  assert.equal(fallbackToBundled.available, true);
  if (fallbackToBundled.available) {
    assert.equal(fallbackToBundled.source, 'bundled');
    assert.equal(normalizeTestPath(fallbackToBundled.executablePath), normalizeTestPath(bundledBin));
  }

  // 6. Usable managed binary beats bundled binary.
  const managedPath = writeManagedCandidate(dataDir, { version: '2026.11.0', executable: true });
  const fromManaged = await resolveCloudflaredBinary(dataDir, {
    PATH: fallbackPathDir,
    PAPILOT_BUNDLED_CLOUDFLARED_PATH: bundledBin,
  });
  assert.equal(fromManaged.available, true);
  if (fromManaged.available) {
    assert.equal(fromManaged.source, 'managed');
    assert.equal(normalizeTestPath(fromManaged.executablePath), normalizeTestPath(managedPath));
  }

  // 7. Explicit override preserves precedence: unusable override reports actionable error and marks
  //    supported: false so Connect does not trigger pointless repeated managed downloads.
  const badOverride = await resolveCloudflaredBinary(dataDir, {
    PATH: fallbackPathDir,
    PAPILOT_CLOUDFLARED_PATH: bundledDir,
    PAPILOT_BUNDLED_CLOUDFLARED_PATH: bundledBin,
  });
  assert.equal(badOverride.available, false);
  if (!badOverride.available) {
    assert.equal(badOverride.supported, false, 'Invalid explicit override must not trigger automatic installation');
    assert.match(badOverride.reason, /PAPILOT_CLOUDFLARED_PATH is not usable/i);
  }

  // 8. Valid explicit override beats both managed and bundled binaries.
  const fromOverride = await resolveCloudflaredBinary(dataDir, {
    PATH: fallbackPathDir,
    PAPILOT_CLOUDFLARED_PATH: overrideBin,
    PAPILOT_BUNDLED_CLOUDFLARED_PATH: bundledBin,
  });
  assert.equal(fromOverride.available, true);
  if (fromOverride.available) {
    assert.equal(fromOverride.source, 'override');
    assert.equal(normalizeTestPath(fromOverride.executablePath), normalizeTestPath(overrideBin));
    assert.equal(fromOverride.version, '2026.9.1');
  }

  // 9 (POSIX). SIGTERM-ignoring version probes (including non-exec wrappers that spawn child
  //            processes) are killed with SIGKILL at probeTimeoutMs with no leaked probe children.
  if (process.platform !== 'win32') {
    const emptyDataDir = path.join(tmp, 'data-empty-probe');
    const probeChildPidFile = path.join(tmp, 'probe-child.pid');
    const hangingBin = path.join(tmp, 'hanging-cloudflared');
    fs.writeFileSync(
      hangingBin,
      `#!/bin/sh\ntrap '' TERM\n"${process.execPath}" -e "setTimeout(() => {}, 20000);" &\necho "$!" > ${JSON.stringify(probeChildPidFile)}\nwait "$!"\n`,
      { mode: 0o755 },
    );
    fs.chmodSync(hangingBin, 0o755);

    let bundledProbeChildPid = 0;
    let overrideProbeChildPid = 0;
    try {
      const startBundled = Date.now();
      const fallbackAfterHang = await resolveCloudflaredBinary(
        emptyDataDir,
        {
          PATH: fallbackPathDir,
          PAPILOT_BUNDLED_CLOUDFLARED_PATH: hangingBin,
        },
        { probeTimeoutMs: 1200 },
      );
      const bundledElapsed = Date.now() - startBundled;
      assert.ok(bundledElapsed < 4500, `SIGTERM-ignoring bundled probe must time out promptly, took ${bundledElapsed}ms`);
      assert.equal(fallbackAfterHang.available, true);
      if (fallbackAfterHang.available) {
        assert.equal(fallbackAfterHang.source, 'path');
        assert.equal(normalizeTestPath(fallbackAfterHang.executablePath), normalizeTestPath(fallbackPathBin));
      }
      bundledProbeChildPid = fs.existsSync(probeChildPidFile) ? Number(fs.readFileSync(probeChildPidFile, 'utf8').trim()) : 0;
      assert.ok(bundledProbeChildPid > 0, 'Non-exec probe wrapper should have launched a child process');
      assert.equal(
        await waitForProcessExit(bundledProbeChildPid, 2000),
        true,
        `Timed-out probe child ${bundledProbeChildPid} must be terminated rather than leaked under PID 1`,
      );

      fs.rmSync(probeChildPidFile, { force: true });
      const startOverride = Date.now();
      const overrideAfterHang = await resolveCloudflaredBinary(
        emptyDataDir,
        {
          PATH: fallbackPathDir,
          PAPILOT_CLOUDFLARED_PATH: hangingBin,
        },
        { probeTimeoutMs: 1200 },
      );
      const overrideElapsed = Date.now() - startOverride;
      assert.ok(overrideElapsed < 4500, `SIGTERM-ignoring override probe must time out promptly, took ${overrideElapsed}ms`);
      assert.equal(overrideAfterHang.available, false);
      if (!overrideAfterHang.available) {
        assert.equal(overrideAfterHang.supported, false);
        assert.match(overrideAfterHang.reason, /PAPILOT_CLOUDFLARED_PATH is not usable/i);
      }
      overrideProbeChildPid = fs.existsSync(probeChildPidFile) ? Number(fs.readFileSync(probeChildPidFile, 'utf8').trim()) : 0;
      assert.ok(overrideProbeChildPid > 0, 'Override non-exec probe wrapper should have launched a child process');
      assert.equal(
        await waitForProcessExit(overrideProbeChildPid, 2000),
        true,
        `Timed-out override probe child ${overrideProbeChildPid} must be terminated rather than leaked`,
      );
    } finally {
      for (const pid of [bundledProbeChildPid, overrideProbeChildPid]) {
        if (pid > 0) {
          try { process.kill(pid, 'SIGKILL'); } catch { /* already dead */ }
        }
      }
    }

    // 10 (POSIX). Forced backend SIGKILL during a hanging version probe immediately kills
    //             both the detached probe wrapper AND its child worker under /bin/sh and /bin/dash.
    const probeShells = ['/bin/sh', ...(fs.existsSync('/bin/dash') ? ['/bin/dash'] : [])];
    const cloudflaredUrl = pathToFileURL(path.join(REPO_ROOT, 'src', 'server', 'connect', 'cloudflared.ts')).href;
    for (const posixShell of probeShells) for (const duringSpawn of [false, true]) {
      const shellTag = path.basename(posixShell) + (duringSpawn ? '-during-spawn' : '');
      const probeDataDir = path.join(tmp, `data-probe-kill-${shellTag}`);
      const probeWrapperPidFile = path.join(tmp, `probe-kill-wrap-${shellTag}.pid`);
      const probeWorkerPidFile = path.join(tmp, `probe-kill-worker-${shellTag}.pid`);
      const probeBin = path.join(tmp, `probe-kill-bin-${shellTag}`);
      fs.writeFileSync(
        probeBin,
        `#!/bin/sh\ntrap '' TERM\necho "$$" > ${JSON.stringify(probeWrapperPidFile)}\n"${process.execPath}" -e "process.on('SIGTERM', () => {}); setTimeout(() => {}, 30000);" &\necho "$!" > ${JSON.stringify(probeWorkerPidFile)}\nwait "$!"\n`,
        { mode: 0o755 },
      );
      fs.chmodSync(probeBin, 0o755);

      const backend = spawn(
        process.execPath,
        [
          '--import', 'tsx',
          '-e',
          `import { resolveCloudflaredBinary } from ${JSON.stringify(cloudflaredUrl)};
           ${duringSpawn ? pauseOnSpawn('--version') : ''}
           await resolveCloudflaredBinary(${JSON.stringify(probeDataDir)}, { PAPILOT_CLOUDFLARED_PATH: ${JSON.stringify(probeBin)} }, { probeTimeoutMs: 10000, posixShell: ${JSON.stringify(posixShell)} });`,
        ],
        { detached: true, stdio: 'ignore' },
      );
      let probeWrapperPid = 0;
      let probeWorkerPid = 0;
      try {
        probeWrapperPid = await waitForPidFile(probeWrapperPidFile);
        probeWorkerPid = await waitForPidFile(probeWorkerPidFile);
        assert.ok(probeWrapperPid > 0 && probeWorkerPid > 0, `Hanging probe (${shellTag}) must start wrapper and worker`);
        terminateTree(backend, 'SIGKILL');
        assert.equal(
          await waitForProcessExit(probeWrapperPid, 3000),
          true,
          `Detached probe wrapper ${probeWrapperPid} (${shellTag}) must die immediately on forced backend SIGKILL`,
        );
        assert.equal(
          await waitForProcessExit(probeWorkerPid, 3000),
          true,
          `Detached probe worker ${probeWorkerPid} (${shellTag}) must die immediately on forced backend SIGKILL`,
        );
      } finally {
        try { terminateTree(backend, 'SIGKILL'); } catch { /* ignore */ }
        for (const pid of [probeWrapperPid, probeWorkerPid]) {
          if (pid > 0) {
            try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
          }
        }
      }
    }
  }
});

test('a canceled check stops before scanning fallback paths', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-cf-cancel-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const controller = new AbortController();
  const check = resolveCloudflaredBinary(dir, {
    get PATH(): string { return assert.fail('a canceled check scanned PATH'); },
  }, { signal: controller.signal });
  controller.abort();
  assert.equal((await check).available, false);
});

test('retry checks for a local installation after a missing result expires', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-cf-retry-'));
  const binaryPath = path.join(dir, process.platform === 'win32' ? 'cloudflared.cmd' : 'cloudflared');
  const supervisor = new CloudflaredSupervisor(dir, { env: { ...process.env, PAPILOT_CLOUDFLARED_PATH: binaryPath } });
  t.after(async () => {
    await supervisor.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.equal((await supervisor.checkBinary())?.available, false);
  makeFakeCloudflared(dir);
  const later = Date.now() + 31_000;
  t.mock.method(Date, 'now', () => later);
  t.mock.method(https, 'get', () => assert.fail('the locally installed helper should avoid a download'));
  const binary = await supervisor.installBinary();
  assert.ok(binary.available);
  assert.equal(binary.source, 'override');
});

test('a pending version check cannot start an unlinked connector or survive shutdown', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-cf-startup-'));
  const pidFile = path.join(tmp, 'probe.pid');
  const release = path.join(tmp, 'release');
  const script = path.join(tmp, 'probe.cjs');
  const win = process.platform === 'win32';
  const binary = path.join(tmp, win ? 'cloudflared.cmd' : 'cloudflared');
  fs.writeFileSync(script, `
    const fs = require('node:fs');
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    const timer = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(release)})) return;
      clearInterval(timer);
      console.log('cloudflared version ${CLOUDFLARED_VERSION}');
    }, 20);
  `);
  fs.writeFileSync(binary, win ? `@echo off\r\n"${process.execPath}" "${script}"\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`, { mode: 0o755 });
  const supervisor = new CloudflaredSupervisor(tmp, { env: { ...process.env, PAPILOT_CLOUDFLARED_PATH: binary } });
  t.after(async () => {
    fs.writeFileSync(release, '');
    await supervisor.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const config = { providerKind: 'cloudflare_tunnel' as const, connectorToken: 'test-token', tunnelId: 't1', tunnelName: 'example' };
  const start = supervisor.applyConfig(config);
  assert.ok(await waitForPidFile(pidFile));
  assert.equal(supervisor.status().state, 'starting');
  const stop = supervisor.applyConfig(null);
  fs.writeFileSync(release, '');
  assert.equal((await start).pid, null, 'Unlink must supersede the pending launch');
  assert.equal((await stop).state, 'disabled');
  assert.equal(supervisor.status().cloudflared.available, true);

  fs.rmSync(pidFile);
  fs.rmSync(release);
  const retry = supervisor.applyConfig(config);
  const pid = await waitForPidFile(pidFile);
  assert.ok(pid > 0, 'A fresh launch rechecks the cached executable');
  await supervisor.close();
  assert.equal((await retry).pid, null);
  assert.equal(await waitForProcessExit(pid), true, 'Shutdown must terminate a pending version probe');
  assert.equal(supervisor.status().cloudflared.available, true, 'Cancellation leaves the last checked status intact');
  await assert.rejects(supervisor.installBinary(), { message: 'The server is shutting down.' });
});

test('resolveHttpsProxyForUrl handles HTTPS_PROXY, ALL_PROXY, IPv6, bracketed ports, and wildcard NO_PROXY rules', () => {
  const ghUrl = 'https://github.com/cloudflare/cloudflared/releases/download/2026.10.4/cloudflared-linux-amd64';
  const proxy = 'http://127.0.0.1:6152';
  assert.equal(resolveHttpsProxyForUrl(ghUrl, {}), '');
  assert.equal(resolveHttpsProxyForUrl(ghUrl, { HTTPS_PROXY: proxy }), proxy);
  assert.equal(resolveHttpsProxyForUrl(ghUrl, { https_proxy: proxy }), proxy);
  assert.equal(resolveHttpsProxyForUrl(ghUrl, { ALL_PROXY: 'https://proxy.example.com:8443' }), 'https://proxy.example.com:8443');
  assert.equal(resolveHttpsProxyForUrl(ghUrl, { HTTPS_PROXY: 'socks5://127.0.0.1:1080' }), '');
  assert.equal(resolveHttpsProxyForUrl(ghUrl, { HTTPS_PROXY: proxy, NO_PROXY: 'github.com' }), '');
  assert.equal(resolveHttpsProxyForUrl(ghUrl, { HTTPS_PROXY: proxy, NO_PROXY: '.github.com' }), '');
  assert.equal(resolveHttpsProxyForUrl(ghUrl, { HTTPS_PROXY: proxy, NO_PROXY: 'github.com:8443' }), proxy);
  assert.equal(resolveHttpsProxyForUrl(ghUrl, { HTTPS_PROXY: proxy, NO_PROXY: 'github.com:443' }), '');
  assert.equal(resolveHttpsProxyForUrl(ghUrl, { HTTPS_PROXY: proxy, NO_PROXY: '*' }), '');
  assert.equal(resolveHttpsProxyForUrl('http://127.0.0.1:7274/health', { HTTPS_PROXY: proxy }), '');

  // IPv6 literals and bracketed host:port entries.
  assert.equal(resolveHttpsProxyForUrl('https://[::1]/', { HTTPS_PROXY: proxy, NO_PROXY: '::1' }), '');
  assert.equal(resolveHttpsProxyForUrl('https://[0:0:0:0:0:0:0:1]/', { HTTPS_PROXY: proxy, NO_PROXY: '::1' }), '');
  assert.equal(resolveHttpsProxyForUrl('https://[::1]:8443/', { HTTPS_PROXY: proxy, NO_PROXY: '[::1]:8443' }), '');
  assert.equal(resolveHttpsProxyForUrl('https://[::1]:8443/', { HTTPS_PROXY: proxy, NO_PROXY: '[::1]:9999' }), proxy);
  assert.equal(resolveHttpsProxyForUrl('https://[::1]:8443/', { HTTPS_PROXY: proxy, NO_PROXY: '::1' }), '');

  // Wildcard subdomain entries (*.domain).
  assert.equal(resolveHttpsProxyForUrl('https://release-assets.githubusercontent.com/file', { HTTPS_PROXY: proxy, NO_PROXY: '*.githubusercontent.com' }), '');
  assert.equal(resolveHttpsProxyForUrl('https://githubusercontent.com/file', { HTTPS_PROXY: proxy, NO_PROXY: '*.githubusercontent.com' }), proxy);
});

test('downloadCloudflaredAsset and installCloudflaredBinary enforce redirects, streaming limits, response destruction, proxy timeouts, and single proxy authority', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-cf-dl-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cacheDir = path.join(tmp, 'cache');
  const dataDir = path.join(tmp, 'data');

  const asset = cloudflaredAssetFor('linux', 'x64');
  assert.ok(asset);
  assert.equal(CLOUDFLARED_RELEASE_ASSETS['linux-x64']?.sha256, asset.sha256);

  // 1. Corrupt cache file is ignored, and tampered download bytes are rejected with localized error.
  fs.mkdirSync(cacheDir, { recursive: true });
  const cacheFile = path.join(cacheDir, `cloudflared-${CLOUDFLARED_VERSION}-linux-x64-${asset.sha256.slice(0, 12)}.bin`);
  fs.writeFileSync(cacheFile, Buffer.from('corrupt-cache-bytes'));
  let fetchCalls = 0;
  await assert.rejects(
    downloadCloudflaredAsset({
      platform: 'linux',
      arch: 'x64',
      cacheDir,
      env: {},
      fetcher: async () => {
        fetchCalls += 1;
        return new Response(Buffer.from('tampered-download-bytes'), { status: 200 });
      },
    }),
    /checksum did not match/i,
  );
  assert.equal(fetchCalls, 1, 'Corrupt cache entry must not bypass SHA-256 verification');

  // 2. Malformed Location redirect on custom fetch rejects cleanly with localized message.
  await assert.rejects(
    installCloudflaredBinary(
      dataDir,
      async () => new Response(null, { status: 302, headers: { location: 'http://[::1' } }),
      {},
    ),
    /Could not download cloudflared: invalid download redirect\./,
  );

  // 3. Malformed Location redirect and non-success 503 inside node:https destroy response & request immediately (never drain with resume()).
  for (const scenario of [
    { statusCode: 302, headers: { location: 'http://[::1' }, expectedCode: 'CLOUDFLARED_INVALID_REDIRECT' },
    { statusCode: 503, headers: {}, expectedCode: 'CLOUDFLARED_HTTP_ERROR' },
  ]) {
    let reqDestroyed = false;
    let resDestroyed = false;
    let resResumed = false;
    const httpsGetSpy = t.mock.method(https, 'get', ((_url: unknown, _opts: unknown, cb?: (res: EventEmitter) => void) => {
      const req = Object.assign(new EventEmitter(), { destroy() { reqDestroyed = true; } });
      queueMicrotask(() => {
        const res = Object.assign(new EventEmitter(), {
          statusCode: scenario.statusCode,
          headers: scenario.headers,
          resume() { resResumed = true; },
          destroy() { resDestroyed = true; },
        });
        cb?.(res);
      });
      return req;
    }) as unknown as typeof https.get);
    try {
      await assert.rejects(
        downloadCloudflaredAsset({
          platform: 'linux',
          arch: 'x64',
          env: { HTTPS_PROXY: 'http://127.0.0.1:6152' },
        }),
        err => (err as { code?: string })?.code === scenario.expectedCode,
      );
      assert.equal(resDestroyed, true, `Status ${scenario.statusCode} must destroy response immediately`);
      assert.equal(reqDestroyed, true, `Status ${scenario.statusCode} must destroy request immediately`);
      assert.equal(resResumed, false, `Status ${scenario.statusCode} must not drain response body with resume()`);
    } finally {
      httpsGetSpy.mock.restore();
    }
  }

  // 4. Non-HTTPS redirect and excessive redirects are rejected on custom fetch too.
  await assert.rejects(
    installCloudflaredBinary(
      dataDir,
      async () => new Response(null, { status: 302, headers: { location: 'http://insecure.example/cloudflared' } }),
      {},
    ),
    /Could not download cloudflared: invalid download redirect\./,
  );
  await assert.rejects(
    installCloudflaredBinary(
      dataDir,
      async () => new Response(null, { status: 302, headers: { location: 'https://github.com/loop' } }),
      {},
    ),
    /Could not download cloudflared: invalid download redirect\./,
  );

  // 5. Streaming byte cap rejects oversized responses on custom fetch.
  await assert.rejects(
    installCloudflaredBinary(
      dataDir,
      async () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(12));
          controller.enqueue(new Uint8Array(12));
          controller.close();
        },
      }), { status: 200 }),
      {},
      { maxBytes: 16 },
    ),
    /Downloaded cloudflared binary exceeded the maximum allowed size\./,
  );

  // 6. Stalled proxy CONNECT handshake aborts promptly at the absolute deadline.
  {
    const sockets = new Set<net.Socket>();
    const blackholeProxy = net.createServer(socket => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.resume();
    });
    await new Promise<void>(resolve => blackholeProxy.listen(0, '127.0.0.1', () => resolve()));
    const addr = blackholeProxy.address() as net.AddressInfo;
    const started = Date.now();
    try {
      await assert.rejects(
        installCloudflaredBinary(
          dataDir,
          fetch,
          { HTTPS_PROXY: `http://127.0.0.1:${addr.port}` },
          { timeoutMs: 80 },
        ),
        /Downloading cloudflared timed out\. Check your connection or proxy settings and try again\./,
      );
      assert.ok(Date.now() - started < 2000, 'Stalled proxy CONNECT must abort promptly at deadline');
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>(resolve => blackholeProxy.close(() => resolve()));
    }
  }

  // 7. Real subprocess check with NODE_USE_ENV_PROXY=1: agent:false ensures Node's globalAgent
  //    never overrides our NO_PROXY=example.invalid direct decision for sub.example.invalid.
  {
    let proxyHits = 0;
    const proxyServer = net.createServer(socket => {
      proxyHits += 1;
      socket.destroy();
    });
    await new Promise<void>(resolve => proxyServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = proxyServer.address() as net.AddressInfo;
    const assetsModuleUrl = pathToFileURL(path.join(REPO_ROOT, 'bin', 'cloudflared-assets.mjs')).href;
    try {
      const child = spawn(
        process.execPath,
        [
          '-e',
          `import(${JSON.stringify(assetsModuleUrl)}).then(m => m.downloadHttpsAssetWithLimits({ initialUrl: 'https://release-assets.example.invalid/test', env: process.env, timeoutMs: 1500, maxBytes: 1024 })).then(() => process.exit(2)).catch(() => process.exit(0));`,
        ],
        {
          env: {
            ...process.env,
            NODE_USE_ENV_PROXY: '1',
            HTTPS_PROXY: `http://127.0.0.1:${addr.port}`,
            NO_PROXY: 'example.invalid',
          },
          stdio: 'ignore',
        },
      );
      const exitCode = await new Promise<number | null>(resolve => child.once('exit', code => resolve(code)));
      assert.equal(exitCode, 0, 'Subprocess direct HTTPS request to .invalid host should reject directly');
      assert.equal(proxyHits, 0, 'Direct transport with agent:false must never route through NODE_USE_ENV_PROXY globalAgent');
    } finally {
      await new Promise<void>(resolve => proxyServer.close(() => resolve()));
    }
  }

  // 8. Per-hop proxy selection: NO_PROXY=github.com uses agent:false on hop 1 and routes hop 2 through HTTPS_PROXY.
  {
    let seenConnectTarget = '';
    let hop1Agent: unknown = 'unset';
    const proxyServer = net.createServer(socket => {
      socket.once('data', buf => {
        const firstLine = buf.toString('utf8').split('\r\n')[0] || '';
        seenConnectTarget = firstLine;
        socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
      });
    });
    await new Promise<void>(resolve => proxyServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = proxyServer.address() as net.AddressInfo;
    const origHttpsGet = https.get;
    const httpsGetSpy = t.mock.method(https, 'get', ((url: unknown, opts: { agent?: unknown }, cb?: (res: EventEmitter) => void) => {
      const href = url instanceof URL ? url.href : String(url);
      if (href.startsWith('https://github.com/')) {
        hop1Agent = opts?.agent;
        const req = Object.assign(new EventEmitter(), { destroy() {} });
        queueMicrotask(() => {
          const res = Object.assign(new EventEmitter(), {
            statusCode: 302,
            headers: { location: 'https://release-assets.githubusercontent.com/cloudflared-linux-amd64' },
            resume() {},
            destroy() {},
          });
          cb?.(res);
        });
        return req;
      }
      return origHttpsGet(url as URL, opts as https.RequestOptions, cb as ((res: import('node:http').IncomingMessage) => void));
    }) as unknown as typeof https.get);
    try {
      await assert.rejects(
        downloadCloudflaredAsset({
          platform: 'linux',
          arch: 'x64',
          env: {
            NODE_USE_ENV_PROXY: '1',
            HTTPS_PROXY: `http://127.0.0.1:${addr.port}`,
            NO_PROXY: 'github.com',
          },
          timeoutMs: 2000,
        }),
      );
      assert.equal(hop1Agent, false, 'Direct hop must explicitly pass agent:false');
      assert.match(seenConnectTarget, /^CONNECT release-assets\.githubusercontent\.com:443 HTTP\/1\./);
    } finally {
      httpsGetSpy.mock.restore();
      await new Promise<void>(resolve => proxyServer.close(() => resolve()));
    }
  }
});

test('CloudflaredSupervisor terminates wrapper descendants, escalates SIGTERM-ignoring workers, and dies on forced backend SIGKILL', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-cf-tree-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. Wrapper descendant cleanup on close() (cross-platform, including Windows %~1 quoted-arg handling).
  {
    const dataDir = path.join(tmp, 'data-basic');
    const pidFile = path.join(tmp, 'child.pid');
    const workerScript = path.join(tmp, 'worker.mjs');
    fs.writeFileSync(
      workerScript,
      `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nconsole.log('Registered tunnel connection protocol=http2');\nsetInterval(() => {}, 60_000);\n`,
    );

    let wrapperPath: string;
    if (process.platform === 'win32') {
      wrapperPath = path.join(tmp, 'cloudflared.cmd');
      fs.writeFileSync(
        wrapperPath,
        `@echo off\r\nif "%~1"=="--version" (\r\n  echo cloudflared version ${CLOUDFLARED_VERSION}\r\n  exit /b 0\r\n)\r\n"${process.execPath}" "${workerScript}"\r\n`,
      );
    } else {
      wrapperPath = path.join(tmp, 'cloudflared');
      fs.writeFileSync(
        wrapperPath,
        `#!/bin/sh\nif [ "$1" = "--version" ]; then\n  echo "cloudflared version ${CLOUDFLARED_VERSION}"\n  exit 0\nfi\n"${process.execPath}" "${workerScript}" &\nwait\n`,
        { mode: 0o755 },
      );
    }

    const supervisor = new CloudflaredSupervisor(dataDir, {
      env: { ...process.env, PAPILOT_CLOUDFLARED_PATH: wrapperPath },
      stopGraceMs: 300,
    });
    let descendantPid = 0;
    try {
      const status = await supervisor.applyConfig({
        providerKind: 'cloudflare_tunnel',
        connectorToken: 'test-token',
        tunnelId: 'tun_tree',
        tunnelName: 'tree-test',
      });
      assert.ok(status.state === 'starting' || status.state === 'connected', `Expected connector to start, got ${JSON.stringify(status)}`);
      descendantPid = await waitForPidFile(pidFile);
      assert.ok(descendantPid > 0, 'Wrapper must start descendant node process');
      await supervisor.close();
      assert.equal(await waitForProcessExit(descendantPid), true, `Descendant process ${descendantPid} must be terminated on close()`);
    } finally {
      await supervisor.close();
      if (descendantPid > 0) {
        try { process.kill(descendantPid, 'SIGKILL'); } catch { /* already dead */ }
      }
    }
  }

  // 2 (POSIX). Shell wrapper exits immediately on SIGTERM while worker ignores SIGTERM:
  //            stopChild() must keep the escalation timer alive and SIGKILL the surviving worker.
  if (process.platform !== 'win32') {
    const dataDir = path.join(tmp, 'data-stubborn');
    const pidFile = path.join(tmp, 'stubborn.pid');
    const workerScript = path.join(tmp, 'stubborn-worker.mjs');
    fs.writeFileSync(
      workerScript,
      `import fs from 'node:fs';\nprocess.on('SIGTERM', () => {});\nfs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nconsole.log('Registered tunnel connection protocol=http2');\nsetInterval(() => {}, 60_000);\n`,
    );
    const wrapperPath = path.join(tmp, 'stubborn-cloudflared');
    fs.writeFileSync(
      wrapperPath,
      `#!/bin/sh\nif [ "$1" = "--version" ]; then\n  echo "cloudflared version ${CLOUDFLARED_VERSION}"\n  exit 0\nfi\ntrap 'exit 0' TERM\n"${process.execPath}" "${workerScript}" &\nwait\n`,
      { mode: 0o755 },
    );

    const supervisor = new CloudflaredSupervisor(dataDir, {
      env: { ...process.env, PAPILOT_CLOUDFLARED_PATH: wrapperPath },
      stopGraceMs: 250,
    });
    let workerPid = 0;
    try {
      const status = await supervisor.applyConfig({
        providerKind: 'cloudflare_tunnel',
        connectorToken: 'test-token',
        tunnelId: 'tun_stubborn',
        tunnelName: 'stubborn-test',
      });
      assert.ok(status.state === 'starting' || status.state === 'connected', `Expected connector to start, got ${JSON.stringify(status)}`);
      workerPid = await waitForPidFile(pidFile);
      assert.ok(workerPid > 0);
      await supervisor.close();
      assert.equal(await waitForProcessExit(workerPid, 2000), true, 'SIGTERM-ignoring worker must be escalated to SIGKILL even after wrapper exits');
    } finally {
      await supervisor.close();
      if (workerPid > 0) {
        try { process.kill(workerPid, 'SIGKILL'); } catch { /* already dead */ }
      }
    }
  }

  // 3 (POSIX). SIGTERM-ignoring wrapper that restarts its worker on exit:
  //            stopChild() must track and SIGKILL both the wrapper and every replacement worker.
  if (process.platform !== 'win32') {
    const dataDir = path.join(tmp, 'data-respawn');
    const pidsFile = path.join(tmp, 'respawn-workers.pids');
    const workerScript = path.join(tmp, 'respawn-worker.mjs');
    fs.writeFileSync(
      workerScript,
      `import fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(pidsFile)}, String(process.pid) + '\\n');\nconsole.log('Registered tunnel connection protocol=http2');\nsetInterval(() => {}, 60_000);\n`,
    );
    const wrapperPath = path.join(tmp, 'respawn-cloudflared');
    fs.writeFileSync(
      wrapperPath,
      `#!/bin/sh\nif [ "$1" = "--version" ]; then\n  echo "cloudflared version ${CLOUDFLARED_VERSION}"\n  exit 0\nfi\ntrap '' TERM\nwhile true; do\n  "${process.execPath}" "${workerScript}" &\n  wait "$!"\ndone\n`,
      { mode: 0o755 },
    );

    const readRecordedPids = (): number[] => {
      if (!fs.existsSync(pidsFile)) return [];
      return [...new Set(
        fs.readFileSync(pidsFile, 'utf8')
          .split(/\r?\n/)
          .map(line => Number(line.trim()))
          .filter(pid => Number.isInteger(pid) && pid > 0),
      )];
    };

    const supervisor = new CloudflaredSupervisor(dataDir, {
      env: { ...process.env, PAPILOT_CLOUDFLARED_PATH: wrapperPath },
      stopGraceMs: 250,
    });
    let wrapperPid = 0;
    try {
      const status = await supervisor.applyConfig({
        providerKind: 'cloudflare_tunnel',
        connectorToken: 'test-token',
        tunnelId: 'tun_respawn',
        tunnelName: 'respawn-test',
      });
      assert.ok(status.state === 'starting' || status.state === 'connected');
      wrapperPid = status.pid ?? 0;
      assert.ok(wrapperPid > 0, 'Wrapper process must have a valid PID');
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && readRecordedPids().length === 0) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.ok(readRecordedPids().length >= 1, 'Initial worker must start before shutdown');
      await supervisor.applyConfig(null);
      await new Promise(resolve => setTimeout(resolve, 100));
      const allWorkers = readRecordedPids();
      assert.ok(allWorkers.length >= 2, `Wrapper should have spawned a replacement worker during shutdown; saw PIDs ${JSON.stringify(allWorkers)}`);
      assert.equal(await waitForProcessExit(wrapperPid, 2000), true, `SIGTERM-ignoring wrapper ${wrapperPid} must be terminated`);
      for (const pid of allWorkers) {
        assert.equal(await waitForProcessExit(pid, 2000), true, `Replacement worker ${pid} must not survive tunnel shutdown`);
      }
    } finally {
      await supervisor.close();
      if (wrapperPid > 0) {
        try { process.kill(wrapperPid, 'SIGKILL'); } catch { /* already dead */ }
      }
      for (const pid of readRecordedPids()) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already dead */ }
      }
    }
  }

  // 4 (POSIX). Wrapper whose SIGTERM handler starts a replacement worker and exits immediately:
  //            even though the replacement worker is reparented to PID 1, stopChild() retains
  //            process-group ownership and SIGKILLs it before applyConfig(null) returns disabled.
  if (process.platform !== 'win32') {
    const dataDir = path.join(tmp, 'data-respawn-exit');
    const initialPidFile = path.join(tmp, 'initial-worker.pid');
    const replacementPidFile = path.join(tmp, 'replacement-worker.pid');
    const initialWorkerScript = path.join(tmp, 'initial-worker.mjs');
    const replacementWorkerScript = path.join(tmp, 'replacement-worker.mjs');
    fs.writeFileSync(
      initialWorkerScript,
      `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(initialPidFile)}, String(process.pid));\nconsole.log('Registered tunnel connection protocol=http2');\nsetInterval(() => {}, 60_000);\n`,
    );
    fs.writeFileSync(
      replacementWorkerScript,
      `process.on('SIGTERM', () => {});\nsetInterval(() => {}, 60_000);\n`,
    );
    const wrapperPath = path.join(tmp, 'respawn-and-exit-cloudflared');
    fs.writeFileSync(
      wrapperPath,
      `#!/bin/sh\nif [ "$1" = "--version" ]; then\n  echo "cloudflared version ${CLOUDFLARED_VERSION}"\n  exit 0\nfi\ntrap 'trap "" TERM; "${process.execPath}" "${replacementWorkerScript}" & echo "$!" > ${JSON.stringify(replacementPidFile)}; exit 0' TERM\n"${process.execPath}" "${initialWorkerScript}" &\nwait\n`,
      { mode: 0o755 },
    );

    const supervisor = new CloudflaredSupervisor(dataDir, {
      env: { ...process.env, PAPILOT_CLOUDFLARED_PATH: wrapperPath },
      stopGraceMs: 400,
    });
    let initialPid = 0;
    let replacementPid = 0;
    try {
      const started = await supervisor.applyConfig({
        providerKind: 'cloudflare_tunnel',
        connectorToken: 'test-token',
        tunnelId: 'tun_respawn_exit',
        tunnelName: 'respawn-exit-test',
      });
      assert.ok(started.state === 'starting' || started.state === 'connected');
      initialPid = await waitForPidFile(initialPidFile);
      assert.ok(initialPid > 0, 'Initial worker must start before shutdown');
      const stopped = await supervisor.applyConfig(null);
      assert.equal(stopped.state, 'disabled');
      replacementPid = fs.existsSync(replacementPidFile) ? Number(fs.readFileSync(replacementPidFile, 'utf8').trim()) : 0;
      assert.ok(replacementPid > 0, 'Wrapper SIGTERM handler must have spawned a replacement worker before exiting');
      assert.equal(await waitForProcessExit(initialPid, 2000), true, `Initial worker ${initialPid} must be terminated`);
      assert.equal(
        await waitForProcessExit(replacementPid, 2000),
        true,
        `Reparented replacement worker ${replacementPid} must not escape shutdown`,
      );
    } finally {
      await supervisor.close();
      for (const pid of [initialPid, replacementPid]) {
        if (pid > 0) {
          try { process.kill(pid, 'SIGKILL'); } catch { /* already dead */ }
        }
      }
    }
  }

  // 5 (POSIX). Forced desktop backend termination (terminateTree(backend, 'SIGKILL')) kills both
  //            the backend AND its detached guarded connector process group — under both /bin/sh
  //            and /bin/dash (when installed), and even when SIGKILL arrives mid-graceful-shutdown.
  if (process.platform !== 'win32') {
    const shells = ['/bin/sh', ...(fs.existsSync('/bin/dash') ? ['/bin/dash'] : [])];
    const supervisorUrl = pathToFileURL(path.join(REPO_ROOT, 'src', 'server', 'connect', 'cloudflared.ts')).href;
    for (const posixShell of shells) {
      const shellTag = path.basename(posixShell);

      // 5a. Direct forced backend SIGKILL, including before spawn returns.
      for (const duringSpawn of [false, true]) {
        const tag = shellTag + (duringSpawn ? '-during-spawn' : '');
        const dataDir = path.join(tmp, `data-forced-${tag}`);
        const pidFile = path.join(tmp, `connector-${tag}.pid`);
        const connectorPath = path.join(tmp, `standin-cloudflared-${tag}`);
        fs.writeFileSync(
          connectorPath,
          `#!/bin/sh\nif [ "$1" = "--version" ]; then\n  echo "cloudflared version ${CLOUDFLARED_VERSION}"\n  exit 0\nfi\necho $$ > ${JSON.stringify(pidFile)}\nexec "${process.execPath}" -e "process.on('SIGTERM', () => {}); setInterval(() => {}, 60000);"\n`,
          { mode: 0o755 },
        );
        const backend = spawn(
          process.execPath,
          [
            '--import', 'tsx',
            '-e',
            `import { CloudflaredSupervisor } from ${JSON.stringify(supervisorUrl)};
             ${duringSpawn ? pauseOnSpawn('tunnel') : ''}
             const sup = new CloudflaredSupervisor(${JSON.stringify(dataDir)}, { env: { ...process.env, PAPILOT_CLOUDFLARED_PATH: ${JSON.stringify(connectorPath)} }, posixShell: ${JSON.stringify(posixShell)} });
             await sup.applyConfig({ providerKind: 'cloudflare_tunnel', connectorToken: 'tok', tunnelId: 't1', tunnelName: 'n1' });
             setInterval(() => {}, 60_000);`,
          ],
          { detached: true, stdio: 'ignore' },
        );
        let connectorPid = 0;
        try {
          connectorPid = await waitForPidFile(pidFile);
          assert.ok(connectorPid > 0, `Detached backend (${tag}) must launch stand-in connector`);
          terminateTree(backend, 'SIGKILL');
          assert.equal(
            await waitForProcessExit(connectorPid, 3000),
            true,
            `Connector under ${tag} must die immediately when backend is SIGKILLed`,
          );
        } finally {
          try { terminateTree(backend, 'SIGKILL'); } catch { /* ignore */ }
          if (connectorPid > 0) {
            try { process.kill(connectorPid, 'SIGKILL'); } catch { /* ignore */ }
          }
        }
      }

      // 5b. Forced backend SIGKILL during graceful supervisor.close() while connector ignores SIGTERM.
      {
        const dataDir = path.join(tmp, `data-midclose-${shellTag}`);
        const pidFile = path.join(tmp, `midclose-${shellTag}.pid`);
        const termFlagFile = path.join(tmp, `midclose-term-${shellTag}.flag`);
        const workerJs = path.join(tmp, `midclose-worker-${shellTag}.mjs`);
        fs.writeFileSync(
          workerJs,
          `import fs from 'node:fs';\nprocess.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(termFlagFile)}, '1'); });\nfs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 60_000);\n`,
        );
        const connectorPath = path.join(tmp, `midclose-cloudflared-${shellTag}`);
        fs.writeFileSync(
          connectorPath,
          `#!/bin/sh\nif [ "$1" = "--version" ]; then\n  echo "cloudflared version ${CLOUDFLARED_VERSION}"\n  exit 0\nfi\nexec "${process.execPath}" "${workerJs}"\n`,
          { mode: 0o755 },
        );
        const backend = spawn(
          process.execPath,
          [
            '--import', 'tsx',
            '-e',
            `import { CloudflaredSupervisor } from ${JSON.stringify(supervisorUrl)};
             const sup = new CloudflaredSupervisor(${JSON.stringify(dataDir)}, {
               env: { ...process.env, PAPILOT_CLOUDFLARED_PATH: ${JSON.stringify(connectorPath)} },
               stopGraceMs: 60_000,
               posixShell: ${JSON.stringify(posixShell)},
             });
             await sup.applyConfig({ providerKind: 'cloudflare_tunnel', connectorToken: 'tok', tunnelId: 't2', tunnelName: 'n2' });
             process.on('SIGUSR1', () => { void sup.close(); });
             setInterval(() => {}, 60_000);`,
          ],
          { detached: true, stdio: 'ignore' },
        );
        let connectorPid = 0;
        try {
          connectorPid = await waitForPidFile(pidFile);
          assert.ok(connectorPid > 0, `Mid-close backend (${shellTag}) must launch connector`);
          if (backend.pid) process.kill(backend.pid, 'SIGUSR1');
          const flagDeadline = Date.now() + 5000;
          while (Date.now() < flagDeadline && !fs.existsSync(termFlagFile)) {
            await new Promise(resolve => setTimeout(resolve, 25));
          }
          assert.equal(fs.existsSync(termFlagFile), true, `Connector under ${shellTag} must receive SIGTERM from close() before forced backend SIGKILL`);
          terminateTree(backend, 'SIGKILL');
          assert.equal(
            await waitForProcessExit(connectorPid, 3000),
            true,
            `Watchdog under ${shellTag} must stay active through graceful shutdown and SIGKILL connector on backend death`,
          );
        } finally {
          try { terminateTree(backend, 'SIGKILL'); } catch { /* ignore */ }
          if (connectorPid > 0) {
            try { process.kill(connectorPid, 'SIGKILL'); } catch { /* ignore */ }
          }
        }
      }

      // 5c. Forced backend SIGKILL during graceful supervisor.close() when a non-exec wrapper
      //     exits immediately on SIGTERM while its worker ignores SIGTERM (cases 2 + 5b combined).
      {
        const dataDir = path.join(tmp, `data-midclose-wrap-${shellTag}`);
        const pidFile = path.join(tmp, `midclose-wrap-${shellTag}.pid`);
        const wrapperPidFile = path.join(tmp, `midclose-wrap-sh-${shellTag}.pid`);
        const termFlagFile = path.join(tmp, `midclose-wrap-term-${shellTag}.flag`);
        const workerJs = path.join(tmp, `midclose-wrap-worker-${shellTag}.mjs`);
        fs.writeFileSync(
          workerJs,
          `import fs from 'node:fs';\nprocess.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(termFlagFile)}, '1'); });\nfs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 60_000);\n`,
        );
        const wrapperPath = path.join(tmp, `midclose-wrap-cloudflared-${shellTag}`);
        fs.writeFileSync(
          wrapperPath,
          `#!/bin/sh\nif [ "$1" = "--version" ]; then\n  echo "cloudflared version ${CLOUDFLARED_VERSION}"\n  exit 0\nfi\necho "$$" > ${JSON.stringify(wrapperPidFile)}\ntrap 'exit 0' TERM\n"${process.execPath}" "${workerJs}" &\nwait\n`,
          { mode: 0o755 },
        );
        const backend = spawn(
          process.execPath,
          [
            '--import', 'tsx',
            '-e',
            `import { CloudflaredSupervisor } from ${JSON.stringify(supervisorUrl)};
             const sup = new CloudflaredSupervisor(${JSON.stringify(dataDir)}, {
               env: { ...process.env, PAPILOT_CLOUDFLARED_PATH: ${JSON.stringify(wrapperPath)} },
               stopGraceMs: 60_000,
               posixShell: ${JSON.stringify(posixShell)},
             });
             await sup.applyConfig({ providerKind: 'cloudflare_tunnel', connectorToken: 'tok', tunnelId: 't3', tunnelName: 'n3' });
             process.on('SIGUSR1', () => { void sup.close(); });
             setInterval(() => {}, 60_000);`,
          ],
          { detached: true, stdio: 'ignore' },
        );
        let workerPid = 0;
        let wrapperPid = 0;
        try {
          workerPid = await waitForPidFile(pidFile);
          wrapperPid = await waitForPidFile(wrapperPidFile);
          assert.ok(workerPid > 0 && wrapperPid > 0, `Mid-close wrapper backend (${shellTag}) must launch wrapper and worker`);
          if (backend.pid) process.kill(backend.pid, 'SIGUSR1');
          const flagDeadline = Date.now() + 5000;
          while (Date.now() < flagDeadline && !fs.existsSync(termFlagFile)) {
            await new Promise(resolve => setTimeout(resolve, 25));
          }
          assert.equal(fs.existsSync(termFlagFile), true, `Stubborn worker (${shellTag}) must receive SIGTERM`);
          assert.equal(await waitForProcessExit(wrapperPid, 2000), true, `Wrapper (${shellTag}) must exit on SIGTERM before backend SIGKILL`);
          terminateTree(backend, 'SIGKILL');
          assert.equal(
            await waitForProcessExit(workerPid, 3000),
            true,
            `Stubborn worker under ${shellTag} must not be orphaned when wrapper exits on SIGTERM and backend is SIGKILLed`,
          );
        } finally {
          try { terminateTree(backend, 'SIGKILL'); } catch { /* ignore */ }
          for (const pid of [wrapperPid, workerPid]) {
            if (pid > 0) {
              try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
            }
          }
        }
      }

      // 5d. Cooperative wrapped worker keeps its full graceful flush window after wrapper exits on SIGTERM.
      {
        const dataDir = path.join(tmp, `data-flush-${shellTag}`);
        const pidFile = path.join(tmp, `flush-worker-${shellTag}.pid`);
        const flushedFlag = path.join(tmp, `flush-done-${shellTag}.flag`);
        const workerJs = path.join(tmp, `flush-worker-${shellTag}.mjs`);
        fs.writeFileSync(
          workerJs,
          `import fs from 'node:fs';\nlet closing = false;\nprocess.on('SIGTERM', () => {\n  if (closing) return;\n  closing = true;\n  setTimeout(() => { fs.writeFileSync(${JSON.stringify(flushedFlag)}, '1'); process.exit(0); }, 250);\n});\nfs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 60_000);\n`,
        );
        const wrapperPath = path.join(tmp, `flush-wrap-cloudflared-${shellTag}`);
        fs.writeFileSync(
          wrapperPath,
          `#!/bin/sh\nif [ "$1" = "--version" ]; then\n  echo "cloudflared version ${CLOUDFLARED_VERSION}"\n  exit 0\nfi\ntrap 'exit 0' TERM\n"${process.execPath}" "${workerJs}" &\nwait\n`,
          { mode: 0o755 },
        );
        const supervisor = new CloudflaredSupervisor(dataDir, {
          env: { ...process.env, PAPILOT_CLOUDFLARED_PATH: wrapperPath },
          stopGraceMs: 2_000,
          posixShell,
        });
        let workerPid = 0;
        try {
          await supervisor.applyConfig({
            providerKind: 'cloudflare_tunnel',
            connectorToken: 'tok',
            tunnelId: 't4',
            tunnelName: 'n4',
          });
          workerPid = await waitForPidFile(pidFile);
          assert.ok(workerPid > 0, `Flush wrapper (${shellTag}) must launch cooperative worker`);
          const startedClose = Date.now();
          await supervisor.applyConfig(null);
          const closeElapsed = Date.now() - startedClose;
          assert.equal(
            fs.existsSync(flushedFlag),
            true,
            `Cooperative wrapped worker under ${shellTag} must finish its 250ms graceful flush before exit`,
          );
          assert.ok(closeElapsed < 1500, `Graceful flush under ${shellTag} should finish before stopGraceMs, took ${closeElapsed}ms`);
          assert.equal(await waitForProcessExit(workerPid, 2000), true);
        } finally {
          await supervisor.close();
          if (workerPid > 0) {
            try { process.kill(workerPid, 'SIGKILL'); } catch { /* ignore */ }
          }
        }
      }

      // 5e. Unexpected wrapper exit while backend event loop is blocked, followed by backend SIGKILL:
      //     independent detached watchdog still kills the reparented worker.
      {
        const dataDir = path.join(tmp, `data-unexpected-${shellTag}`);
        const pidFile = path.join(tmp, `unexpected-worker-${shellTag}.pid`);
        const wrapperPidFile = path.join(tmp, `unexpected-wrap-${shellTag}.pid`);
        const wrapperExitedFlag = path.join(tmp, `unexpected-wrap-exited-${shellTag}.flag`);
        const blockedFlag = path.join(tmp, `unexpected-blocked-${shellTag}.flag`);
        const workerJs = path.join(tmp, `unexpected-worker-${shellTag}.mjs`);
        fs.writeFileSync(
          workerJs,
          `import fs from 'node:fs';\nprocess.on('SIGTERM', () => {});\nfs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 60_000);\n`,
        );
        const wrapperPath = path.join(tmp, `unexpected-wrap-cloudflared-${shellTag}`);
        fs.writeFileSync(
          wrapperPath,
          `#!/bin/sh\nif [ "$1" = "--version" ]; then\n  echo "cloudflared version ${CLOUDFLARED_VERSION}"\n  exit 0\nfi\necho "$$" > ${JSON.stringify(wrapperPidFile)}\ntrap 'echo 37 > ${JSON.stringify(wrapperExitedFlag)}; exit 37' USR2\n"${process.execPath}" "${workerJs}" &\nwait\n`,
          { mode: 0o755 },
        );
        const backend = spawn(
          process.execPath,
          [
            '--import', 'tsx',
            '-e',
            `import fs from 'node:fs';
             import { CloudflaredSupervisor } from ${JSON.stringify(supervisorUrl)};
             const sup = new CloudflaredSupervisor(${JSON.stringify(dataDir)}, {
               env: { ...process.env, PAPILOT_CLOUDFLARED_PATH: ${JSON.stringify(wrapperPath)} },
               posixShell: ${JSON.stringify(posixShell)},
             });
             await sup.applyConfig({ providerKind: 'cloudflare_tunnel', connectorToken: 'tok', tunnelId: 't5', tunnelName: 'n5' });
             process.on('SIGUSR1', () => {
               const pid = sup.status().pid;
               if (pid) process.kill(pid, 'SIGUSR2');
               fs.writeFileSync(${JSON.stringify(blockedFlag)}, '1');
               const until = Date.now() + 5_000;
               while (Date.now() < until) {}
             });
             setInterval(() => {}, 60_000);`,
          ],
          { detached: true, stdio: 'ignore' },
        );
        let workerPid = 0;
        let wrapperPid = 0;
        try {
          workerPid = await waitForPidFile(pidFile);
          wrapperPid = await waitForPidFile(wrapperPidFile);
          assert.ok(workerPid > 0 && wrapperPid > 0, `Unexpected-exit backend (${shellTag}) must launch wrapper and worker`);
          if (backend.pid) process.kill(backend.pid, 'SIGUSR1');
          const flagDeadline = Date.now() + 5000;
          while (Date.now() < flagDeadline && (!fs.existsSync(blockedFlag) || !fs.existsSync(wrapperExitedFlag))) {
            await new Promise(resolve => setTimeout(resolve, 25));
          }
          assert.equal(fs.existsSync(blockedFlag), true, `Backend (${shellTag}) must enter blocked event loop`);
          assert.equal(fs.existsSync(wrapperExitedFlag), true, `Wrapper (${shellTag}) must exit unexpectedly (code 37) while backend is blocked`);
          await new Promise(resolve => setTimeout(resolve, 50));
          terminateTree(backend, 'SIGKILL');
          assert.equal(
            await waitForProcessExit(workerPid, 3000),
            true,
            `Watchdog under ${shellTag} must stay active across unexpected wrapper exit and kill reparented worker on backend SIGKILL`,
          );
        } finally {
          try { terminateTree(backend, 'SIGKILL'); } catch { /* ignore */ }
          for (const pid of [wrapperPid, workerPid]) {
            if (pid > 0) {
              try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
            }
          }
        }
      }

      // 5f. Watchdog killed independently terminates the connector group immediately rather than
      //     leaving the connector running without backend-termination protection.
      {
        const dataDir = path.join(tmp, `data-watchdog-killed-${shellTag}`);
        const pidFile = path.join(tmp, `watchdog-killed-conn-${shellTag}.pid`);
        const connectorPath = path.join(tmp, `watchdog-killed-cloudflared-${shellTag}`);
        fs.writeFileSync(
          connectorPath,
          `#!/bin/sh\nif [ "$1" = "--version" ]; then\n  echo "cloudflared version ${CLOUDFLARED_VERSION}"\n  exit 0\nfi\necho "$$" > ${JSON.stringify(pidFile)}\nexec "${process.execPath}" -e "console.log('Registered tunnel connection protocol=http2'); process.on('SIGTERM', () => {}); setInterval(() => {}, 60000);"\n`,
          { mode: 0o755 },
        );
        const supervisor = new CloudflaredSupervisor(dataDir, {
          env: { ...process.env, PAPILOT_CLOUDFLARED_PATH: connectorPath },
          posixShell,
        });
        let connectorPid = 0;
        let watchdogPid = 0;
        try {
          await supervisor.applyConfig({
            providerKind: 'cloudflare_tunnel',
            connectorToken: 'tok',
            tunnelId: 't6',
            tunnelName: 'n6',
          });
          connectorPid = await waitForPidFile(pidFile);
          assert.ok(connectorPid > 0, `Connector (${shellTag}) must start before watchdog kill`);
          const psDeadline = Date.now() + 3000;
          while (Date.now() < psDeadline && watchdogPid === 0) {
            const ps = spawnSync('ps', ['-eo', 'pid=,ppid=,args='], { encoding: 'utf8' });
            for (const line of (ps.stdout || '').split(/\r?\n/)) {
              const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
              if (!match) continue;
              const pid = Number(match[1]);
              const ppid = Number(match[2]);
              const args = match[3] || '';
              if (ppid === process.pid && args.includes('papilot-cloudflared-watchdog')) {
                watchdogPid = pid;
                break;
              }
            }
            if (watchdogPid === 0) await new Promise(resolve => setTimeout(resolve, 25));
          }
          assert.ok(watchdogPid > 0, `Must locate independent watchdog process (${shellTag}) for connector ${connectorPid}`);
          process.kill(watchdogPid, 'SIGKILL');
          assert.equal(
            await waitForProcessExit(connectorPid, 3000),
            true,
            `Connector ${connectorPid} under ${shellTag} must be terminated immediately when its watchdog exits unexpectedly`,
          );
          await supervisor.close();
        } finally {
          await supervisor.close();
          for (const pid of [watchdogPid, connectorPid]) {
            if (pid > 0) {
              try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
            }
          }
        }
      }
    }

    // 5g. Watchdog spawn error (connector watchdog shell disappears right after probe -> ENOENT)
    //     terminates the connector and reports an error instead of leaving an unsupervised tunnel.
    {
      const dataDir = path.join(tmp, 'data-watchdog-enoent');
      const pidFile = path.join(tmp, 'watchdog-enoent-conn.pid');
      const probeWatchdogReadyFlag = path.join(tmp, 'watchdog-enoent-probe-ready.flag');
      const ephemeralShell = path.join(tmp, 'ephemeral-posix-shell');
      fs.writeFileSync(
        ephemeralShell,
        `#!/bin/sh\n"${process.execPath}" -e "const fs = require('node:fs'); fs.rmSync(process.argv[1], { force: true }); fs.writeFileSync(process.argv[2], '1');" "$0" ${JSON.stringify(probeWatchdogReadyFlag)}\nexec /bin/sh "$@"\n`,
        { mode: 0o755 },
      );
      fs.chmodSync(ephemeralShell, 0o755);
      const connectorPath = path.join(tmp, 'watchdog-enoent-cloudflared');
      fs.writeFileSync(
        connectorPath,
        `#!/bin/sh\nif [ "$1" = "--version" ]; then\n  while [ ! -f ${JSON.stringify(probeWatchdogReadyFlag)} ]; do :; done\n  echo "cloudflared version ${CLOUDFLARED_VERSION}"\n  exit 0\nfi\necho "$$" > ${JSON.stringify(pidFile)}\nexec "${process.execPath}" -e "console.log('Registered tunnel connection protocol=http2'); process.on('SIGTERM', () => {}); setInterval(() => {}, 60000);"\n`,
        { mode: 0o755 },
      );
      const supervisor = new CloudflaredSupervisor(dataDir, {
        env: { ...process.env, PAPILOT_CLOUDFLARED_PATH: connectorPath },
        posixShell: ephemeralShell,
      });
      let connectorPid = 0;
      try {
        const started = await supervisor.applyConfig({
          providerKind: 'cloudflare_tunnel',
          connectorToken: 'tok',
          tunnelId: 't7',
          tunnelName: 'n7',
        });
        const expectedPid = started.pid ?? 0;
        const errDeadline = Date.now() + 3000;
        while (Date.now() < errDeadline && supervisor.status().state !== 'error') {
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        const st = supervisor.status();
        assert.equal(st.state, 'error', `Watchdog ENOENT must transition supervisor to error, got ${JSON.stringify(st)}`);
        assert.match(st.error || '', /watchdog/i);
        connectorPid = fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8').trim()) : expectedPid;
        if (connectorPid > 0) {
          assert.equal(
            await waitForProcessExit(connectorPid, 2000),
            true,
            `Connector ${connectorPid} must be terminated when watchdog fails to start`,
          );
        }
      } finally {
        await supervisor.close();
        if (connectorPid > 0) {
          try { process.kill(connectorPid, 'SIGKILL'); } catch { /* ignore */ }
        }
      }
    }
  }
});
