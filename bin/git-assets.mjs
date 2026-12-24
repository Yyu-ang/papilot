import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tarCommand } from './agent-paths.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const GIT_DISTRIBUTION = JSON.parse(fs.readFileSync(path.join(HERE, 'git-distribution.json'), 'utf8'));
export const MANAGED_GIT_VERSION = GIT_DISTRIBUTION.version;
export const DEFAULT_GIT_MAX_BYTES = 160 * 1024 * 1024;
export const DEFAULT_GIT_TIMEOUT_MS = 180_000;
export const DEFAULT_GIT_CONNECT_TIMEOUT_MS = 15_000;
export const DEFAULT_GIT_STALL_TIMEOUT_MS = 20_000;
export const MAX_GIT_REDIRECTS = 5;

function codedError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function verifyGitArchive(bytes, expected) {
  if (sha256Hex(bytes) !== expected) {
    throw codedError('GIT_CHECKSUM_MISMATCH', 'Downloaded Git archive checksum did not match the pinned release.');
  }
}

export function gitAssetFor(platform = process.platform, arch = process.arch, manifest = GIT_DISTRIBUTION) {
  const asset = manifest?.assets?.[`${platform}-${arch}`];
  if (!asset) return null;
  return {
    key: `${platform}-${arch}`,
    version: manifest.version,
    repository: manifest.repository,
    name: asset.name,
    sha256: asset.sha256,
  };
}

export function gitDownloadUrls(asset, env = process.env, manifest = GIT_DISTRIBUTION) {
  if (!asset) return [];
  const urls = [];
  const addBase = raw => {
    const trimmed = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : '';
    if (!trimmed) return;
    const candidate = `${trimmed}/${asset.name}`;
    if (!urls.includes(candidate)) urls.push(candidate);
  };
  const override = env?.PAPILOT_GIT_DOWNLOAD_BASE;
  if (override) {
    for (const part of String(override).split(',')) addBase(part);
  }
  if (Array.isArray(manifest?.mirrors)) {
    for (const mirror of manifest.mirrors) addBase(mirror);
  }
  if (env?.PAPILOT_GIT_DOWNLOAD_MIRRORS_ONLY !== '1' && asset.repository && asset.version) {
    const github = `https://github.com/${asset.repository}/releases/download/${asset.version}/${asset.name}`;
    if (!urls.includes(github)) urls.push(github);
  }
  return urls;
}

export function managedGitRoot(dataDir) {
  return path.join(dataDir, 'tools', 'git');
}

export function managedGitDir(dataDir, version = MANAGED_GIT_VERSION) {
  return path.join(managedGitRoot(dataDir), version);
}

export function managedGitBinary(directory, platform = process.platform) {
  return path.join(directory, platform === 'win32' ? 'cmd/git.exe' : 'bin/git');
}

function pathEntries(env, platform) {
  const windows = platform === 'win32';
  const raw = windows
    ? Object.keys(env || {}).filter(key => key.toLowerCase() === 'path').map(key => env[key] || '').join(';')
    : (env?.PATH || '');
  return raw.split(windows ? ';' : path.delimiter).filter(Boolean).map(dir => windows ? dir.replace(/^"|"$/g, '') : dir);
}

function findGitOnPath(env, platform = process.platform, skipDir = '') {
  const windows = platform === 'win32';
  const paths = windows ? path.win32 : path;
  const suffix = windows ? '.exe' : '';
  const skipPrefix = skipDir ? (windows ? path.win32.resolve(skipDir).toLowerCase() + '\\' : path.resolve(skipDir) + '/') : '';
  for (const dir of pathEntries(env, platform)) {
    const candidate = paths.resolve(dir, 'git' + suffix);
    if (skipPrefix) {
      const normalized = windows ? candidate.toLowerCase() : candidate;
      if (normalized.startsWith(skipPrefix)) continue;
    }
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, windows ? fs.constants.F_OK : fs.constants.X_OK);
      return candidate;
    } catch { /* next directory */ }
  }
  return null;
}

export const probeGitExecutable = (file, args, env, timeout = 5000) => new Promise(resolve => {
  const child = execFile(
    file,
    args,
    { env, cwd: os.homedir(), windowsHide: true, timeout, killSignal: 'SIGKILL', maxBuffer: 128 * 1024 },
    (error, stdout) => resolve(!error && (args[0] !== '--version' || /^git version /m.test(stdout))),
  );
  child.stdin?.end();
});

export const readGitVersion = (file, env, timeout = 5000) => new Promise(resolve => {
  const child = execFile(
    file,
    ['--version'],
    { env, cwd: os.homedir(), windowsHide: true, timeout, killSignal: 'SIGKILL', maxBuffer: 128 * 1024 },
    (error, stdout) => {
      if (error) return resolve(null);
      const match = /^git version (\S+)/m.exec(stdout);
      resolve(match ? match[1] : null);
    },
  );
  child.stdin?.end();
});

const MANAGED_ENV_KEYS = ['PATH', 'GIT_EXEC_PATH', 'GIT_TEMPLATE_DIR', 'GIT_CONFIG_SYSTEM', 'PREFIX', 'GIT_SSL_CAINFO', 'PAPILOT_MANAGED_GIT_DIR'];
const MANAGED_PATH_ENV_KEYS = ['GIT_EXEC_PATH', 'GIT_TEMPLATE_DIR', 'GIT_CONFIG_SYSTEM', 'PREFIX', 'GIT_SSL_CAINFO'];
const savedHostEnvs = new WeakMap();

function isInsideDir(candidate, rootDir, windows) {
  if (!candidate || !rootDir) return false;
  const pathApi = windows ? path.win32 : path.posix;
  const resolvedCandidate = pathApi.resolve(candidate);
  const resolvedRoot = pathApi.resolve(rootDir);
  const normCandidate = windows ? resolvedCandidate.toLowerCase() : resolvedCandidate;
  const normRoot = windows ? resolvedRoot.toLowerCase() : resolvedRoot;
  return normCandidate === normRoot || normCandidate.startsWith(normRoot + pathApi.sep);
}

function stripInheritedManagedEnv(env, platform = process.platform) {
  const managedDir = env?.PAPILOT_MANAGED_GIT_DIR;
  if (!managedDir) return env;
  const windows = platform === 'win32';
  const cleaned = { ...env };
  delete cleaned.PAPILOT_MANAGED_GIT_DIR;
  for (const key of Object.keys(cleaned)) {
    if (key.toLowerCase() !== 'path') continue;
    const filtered = (cleaned[key] || '')
      .split(windows ? ';' : ':')
      .filter(dir => dir && !isInsideDir(dir, managedDir, windows));
    cleaned[key] = filtered.join(windows ? ';' : ':');
  }
  for (const key of MANAGED_PATH_ENV_KEYS) {
    if (isInsideDir(cleaned[key], managedDir, windows)) delete cleaned[key];
  }
  return cleaned;
}

export function originalSystemEnv(env = process.env, platform = process.platform) {
  const saved = savedHostEnvs.get(env);
  if (!saved) return stripInheritedManagedEnv(env, platform);
  const restored = { ...env };
  for (const key of MANAGED_ENV_KEYS) delete restored[key];
  if (platform === 'win32') {
    for (const key of Object.keys(restored)) {
      if (key.toLowerCase() === 'path') delete restored[key];
    }
  }
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete restored[key];
    else restored[key] = value;
  }
  return restored;
}

// All Git callers (including review servers and agents) inherit this environment.
// Keep the complete distribution together: Git's helpers are not relocatable by
// PATH alone. These paths follow desktop/dugite's git-environment.ts.
export function managedGitEnvironment(env, directory, platform = process.platform, arch = process.arch) {
  const windows = platform === 'win32';
  const pathApi = windows ? path.win32 : path.posix;
  const prefix = windows ? pathApi.join(directory, arch === 'arm64' ? 'clangarm64' : 'ucrt64') : directory;
  const binaries = windows
    ? [pathApi.join(directory, 'cmd'), pathApi.join(prefix, 'bin'), pathApi.join(directory, 'usr/bin')]
    : [pathApi.join(directory, 'bin')];
  const result = { ...env };
  const keys = Object.keys(env || {}).filter(key => key.toLowerCase() === 'path');
  if (windows) for (const key of keys) delete result[key];
  const existing = (windows ? keys.map(key => env[key]) : [env?.PATH])
    .flatMap(value => (value || '').split(windows ? ';' : ':'))
    .filter(Boolean);
  const seen = new Set(binaries.map(dir => windows ? dir.toLowerCase() : dir));
  const merged = [...binaries];
  for (const dir of existing) {
    const norm = windows ? dir.toLowerCase() : dir;
    if (seen.has(norm)) continue;
    seen.add(norm);
    merged.push(dir);
  }
  result.PATH = merged.join(windows ? ';' : ':');
  result.GIT_EXEC_PATH = pathApi.join(prefix, 'libexec/git-core');
  if (!windows) {
    result.GIT_TEMPLATE_DIR ||= pathApi.join(directory, 'share/git-core/templates');
    result.GIT_CONFIG_SYSTEM ||= pathApi.join(directory, 'etc/gitconfig');
  }
  if (platform === 'linux') {
    result.PREFIX = directory;
    result.GIT_SSL_CAINFO ||= pathApi.join(directory, 'ssl/cacert.pem');
  }
  result.PAPILOT_MANAGED_GIT_DIR = directory;
  return result;
}

export function applyManagedGitEnvironment(targetEnv, directory, platform = process.platform, arch = process.arch) {
  if (!savedHostEnvs.has(targetEnv)) {
    const cleanSource = stripInheritedManagedEnv(targetEnv, platform);
    const ownKeys = new Set(Object.keys(cleanSource));
    const snapshot = {};
    for (const key of MANAGED_ENV_KEYS) {
      if (platform === 'win32' && key === 'PATH') continue;
      snapshot[key] = ownKeys.has(key) ? cleanSource[key] : undefined;
    }
    if (platform === 'win32') {
      for (const key of ownKeys) {
        if (key.toLowerCase() === 'path') snapshot[key] = cleanSource[key];
      }
    }
    savedHostEnvs.set(targetEnv, snapshot);
  }
  const baseEnv = originalSystemEnv(targetEnv, platform);
  const next = managedGitEnvironment(baseEnv, directory, platform, arch);
  if (platform === 'win32') {
    for (const key of Object.keys(targetEnv)) {
      if (key !== 'PATH' && key.toLowerCase() === 'path') delete targetEnv[key];
    }
  }
  for (const key of MANAGED_ENV_KEYS) {
    if (next[key] !== undefined) targetEnv[key] = next[key];
    else delete targetEnv[key];
  }
  return targetEnv;
}

export function restoreSystemGitEnvironment(targetEnv, platform = process.platform) {
  const saved = savedHostEnvs.get(targetEnv);
  if (!saved) {
    if (!targetEnv?.PAPILOT_MANAGED_GIT_DIR) return false;
    const cleaned = stripInheritedManagedEnv(targetEnv, platform);
    for (const key of MANAGED_ENV_KEYS) {
      if (platform === 'win32' && key === 'PATH') continue;
      if (cleaned[key] !== undefined) targetEnv[key] = cleaned[key];
      else delete targetEnv[key];
    }
    if (platform === 'win32') {
      for (const key of Object.keys(targetEnv)) {
        if (key.toLowerCase() === 'path') targetEnv[key] = cleaned[key];
      }
    }
    return true;
  }
  for (const key of MANAGED_ENV_KEYS) delete targetEnv[key];
  if (platform === 'win32') {
    for (const key of Object.keys(targetEnv)) {
      if (key.toLowerCase() === 'path') delete targetEnv[key];
    }
  }
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete targetEnv[key];
    else targetEnv[key] = value;
  }
  savedHostEnvs.delete(targetEnv);
  return true;
}

export async function detectSystemGit(env = process.env, platform = process.platform, options = {}) {
  const probe = options.probe || probeGitExecutable;
  const hostEnv = originalSystemEnv(env, platform);
  const skipDir = options.skipDir || (options.dataDir ? managedGitRoot(options.dataDir) : '');
  const system = findGitOnPath(hostEnv, platform, skipDir);
  if (!system) return { available: false, path: null, version: null };
  // Apple's placeholder opens an installer instead of running Git on a clean Mac.
  if (platform === 'darwin' && system === '/usr/bin/git') {
    if (!await probe('/usr/bin/xcode-select', ['-p'], hostEnv)) return { available: false, path: null, version: null };
  }
  if (options.probe) {
    const ok = await probe(system, ['--version'], hostEnv);
    return ok ? { available: true, path: system, version: null } : { available: false, path: null, version: null };
  }
  const version = await readGitVersion(system, hostEnv);
  return version ? { available: true, path: system, version } : { available: false, path: null, version: null };
}

export async function hasWorkingSystemGit(env = process.env, platform = process.platform, options = {}) {
  const result = await detectSystemGit(env, platform, options);
  return result.available;
}

export function readGitPreference(dataDir) {
  if (!dataDir) return 'auto';
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(managedGitRoot(dataDir), 'preference.json'), 'utf8'));
    return parsed?.source === 'managed' ? 'managed' : 'auto';
  } catch {
    return 'auto';
  }
}

export function writeGitPreference(dataDir, source) {
  if (!dataDir) return;
  const file = path.join(managedGitRoot(dataDir), 'preference.json');
  if (source !== 'managed') {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify({ source: 'managed' }) + '\n', { mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function sweepQuarantinedGitDirs(parentDir, rm = fs.rmSync) {
  try {
    for (const entry of fs.readdirSync(parentDir)) {
      if (!entry.startsWith('.git-removing-')) continue;
      rm(path.join(parentDir, entry), { recursive: true, force: true });
    }
  } catch { /* best-effort cleanup */ }
}

export function removeManagedGit(dataDir, options = {}) {
  if (!dataDir) return;
  const rootDir = managedGitRoot(dataDir);
  if (!fs.existsSync(rootDir)) return;
  const rename = options.rename ?? fs.renameSync;
  const rm = options.rm ?? fs.rmSync;
  // Atomically quarantine the installation root before deleting files so a
  // locked file (e.g. on Windows) fails without partially deleting an active
  // installation.
  const parentDir = path.dirname(rootDir);
  const quarantineDir = path.join(parentDir, `.git-removing-${randomUUID()}`);
  rename(rootDir, quarantineDir);
  try {
    rm(quarantineDir, { recursive: true, force: true, maxRetries: 5 });
  } catch { /* best-effort cleanup; active installation path is already removed */ }
  sweepQuarantinedGitDirs(parentDir, rm);
}

export function installedManagedGitDir(dataDir, platform = process.platform, version = MANAGED_GIT_VERSION) {
  if (!dataDir) return null;
  const dir = managedGitDir(dataDir, version);
  const bin = managedGitBinary(dir, platform);
  try {
    if (!fs.statSync(bin).isFile()) return null;
    fs.accessSync(bin, platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
    return dir;
  } catch {
    return null;
  }
}

export async function withManagedGit(env, dataDir, options = {}) {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const probe = options.probe ?? probeGitExecutable;
  const version = options.version ?? MANAGED_GIT_VERSION;
  const directory = options.directory ?? installedManagedGitDir(dataDir, platform, version);
  const preference = options.preference ?? readGitPreference(dataDir);
  const cleanEnv = originalSystemEnv(env, platform);
  if (preference !== 'managed' && await hasWorkingSystemGit(cleanEnv, platform, { probe, dataDir, skipDir: directory || '' })) {
    return { env: cleanEnv, source: 'system', directory: null, version: null };
  }
  if (directory) {
    const managedEnv = managedGitEnvironment(cleanEnv, directory, platform, arch);
    const bin = managedGitBinary(directory, platform);
    if (await probe(bin, ['--version'], managedEnv)) {
      return { env: managedEnv, source: 'managed', directory, version };
    }
  }
  if (preference === 'managed' && await hasWorkingSystemGit(cleanEnv, platform, { probe, dataDir, skipDir: directory || '' })) {
    return { env: cleanEnv, source: 'system', directory: null, version: null };
  }
  return { env: cleanEnv, source: 'none', directory: null, version: null };
}

function isLoopbackHost(hostname) {
  const lower = hostname.toLowerCase();
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '[::1]' || lower === '::1';
}

function allowedHop(initialUrl, currentUrl, nextUrl) {
  if (nextUrl.username || nextUrl.password) return false;
  if (currentUrl.protocol === 'https:' && nextUrl.protocol !== 'https:') return false;
  if (nextUrl.protocol === 'http:') {
    return initialUrl.protocol === 'http:' && isLoopbackHost(initialUrl.hostname) && isLoopbackHost(nextUrl.hostname);
  }
  if (nextUrl.protocol !== 'https:') return false;
  if (initialUrl.hostname === 'github.com') {
    return nextUrl.hostname === 'github.com' || nextUrl.hostname.endsWith('.githubusercontent.com');
  }
  return true;
}

function combinedSignal(timeoutMs, signal) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

async function fetchArchiveOnce(url, options) {
  const {
    fetcher = globalThis.fetch,
    timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
    connectTimeoutMs = DEFAULT_GIT_CONNECT_TIMEOUT_MS,
    stallTimeoutMs = DEFAULT_GIT_STALL_TIMEOUT_MS,
    maxBytes = DEFAULT_GIT_MAX_BYTES,
    signal,
    onProgress,
  } = options;
  const initialUrl = new URL(url);
  if (!allowedHop(initialUrl, initialUrl, initialUrl)) {
    throw codedError('GIT_INVALID_URL', `Unsupported Git download URL: ${initialUrl.origin}`);
  }
  let currentUrl = initialUrl;
  const deadline = combinedSignal(timeoutMs, signal);
  for (let hop = 0; hop <= MAX_GIT_REDIRECTS; hop++) {
    if (signal?.aborted) throw codedError('GIT_DOWNLOAD_CANCELED', 'Git download was canceled.');
    const hopController = new AbortController();
    let connectTimedOut = false;
    const onDeadline = () => hopController.abort(deadline.reason);
    if (deadline.aborted) hopController.abort(deadline.reason);
    else deadline.addEventListener('abort', onDeadline, { once: true });
    const connectTimer = setTimeout(() => {
      connectTimedOut = true;
      hopController.abort(codedError('GIT_DOWNLOAD_TIMEOUT', 'Downloading Git timed out. Check your connection or proxy settings and try again.'));
    }, Math.min(connectTimeoutMs, timeoutMs));
    let response;
    try {
      response = await fetcher(currentUrl.href, {
        signal: hopController.signal,
        redirect: 'manual',
        headers: { Accept: 'application/octet-stream', 'User-Agent': 'Papilot' },
      });
    } catch (error) {
      clearTimeout(connectTimer);
      deadline.removeEventListener('abort', onDeadline);
      if (signal?.aborted) throw codedError('GIT_DOWNLOAD_CANCELED', 'Git download was canceled.');
      if (connectTimedOut || error?.code === 'GIT_DOWNLOAD_TIMEOUT' || error?.name === 'TimeoutError' || deadline.aborted) {
        throw codedError('GIT_DOWNLOAD_TIMEOUT', 'Downloading Git timed out. Check your connection or proxy settings and try again.');
      }
      throw error;
    }
    clearTimeout(connectTimer);
    let accepted = false;
    try {
      const location = response.headers?.get?.('location');
      if (response.status >= 300 && response.status < 400 && location) {
        if (hop === MAX_GIT_REDIRECTS) {
          throw codedError('GIT_TOO_MANY_REDIRECTS', 'Could not download Git: too many redirects.');
        }
        const nextUrl = new URL(location, currentUrl);
        if (!allowedHop(initialUrl, currentUrl, nextUrl)) {
          throw codedError('GIT_INVALID_REDIRECT', 'Could not download Git: invalid download redirect.');
        }
        currentUrl = nextUrl;
        continue;
      }
      if (!response.ok) {
        throw codedError('GIT_HTTP_ERROR', `Git download failed (HTTP ${response.status}).`, { status: response.status });
      }
      const total = Number(response.headers?.get?.('content-length') || 0);
      if (Number.isFinite(total) && total > maxBytes) {
        throw codedError('GIT_TOO_LARGE', 'Downloaded Git archive exceeded the maximum allowed size.');
      }
      accepted = true;
      if (total > 0) onProgress?.(0, total);
      if (!response.body || typeof response.body.getReader !== 'function') {
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length > maxBytes) {
          throw codedError('GIT_TOO_LARGE', 'Downloaded Git archive exceeded the maximum allowed size.');
        }
        onProgress?.(bytes.length, total || bytes.length);
        return bytes;
      }
      const reader = response.body.getReader();
      const chunks = [];
      let received = 0;
      const readNext = () => new Promise((resolve, reject) => {
        const stallTimer = setTimeout(() => {
          reader.cancel().catch(() => {});
          reject(codedError('GIT_DOWNLOAD_TIMEOUT', 'Downloading Git timed out. Check your connection or proxy settings and try again.'));
        }, Math.min(stallTimeoutMs, timeoutMs));
        reader.read().then(
          result => { clearTimeout(stallTimer); resolve(result); },
          error => { clearTimeout(stallTimer); reject(error); },
        );
      });
      try {
        while (true) {
          const { done, value } = await readNext();
          if (done) break;
          received += value.byteLength;
          if (received > maxBytes) {
            await reader.cancel().catch(() => {});
            throw codedError('GIT_TOO_LARGE', 'Downloaded Git archive exceeded the maximum allowed size.');
          }
          chunks.push(Buffer.from(value));
          onProgress?.(received, total > 0 ? total : 0);
        }
      } catch (error) {
        if (signal?.aborted) throw codedError('GIT_DOWNLOAD_CANCELED', 'Git download was canceled.');
        if (error?.code === 'GIT_DOWNLOAD_TIMEOUT' || error?.name === 'TimeoutError' || deadline.aborted) {
          throw codedError('GIT_DOWNLOAD_TIMEOUT', 'Downloading Git timed out. Check your connection or proxy settings and try again.');
        }
        throw error;
      }
      return Buffer.concat(chunks, received);
    } finally {
      deadline.removeEventListener('abort', onDeadline);
      if (!accepted) await response.body?.cancel?.().catch(() => {});
    }
  }
  throw codedError('GIT_TOO_MANY_REDIRECTS', 'Could not download Git: too many redirects.');
}

export async function downloadGitArchive(options = {}) {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const manifest = options.manifest ?? GIT_DISTRIBUTION;
  const env = options.env ?? process.env;
  const asset = gitAssetFor(platform, arch, manifest);
  if (!asset) {
    throw codedError('GIT_UNSUPPORTED_PLATFORM', `No lightweight Git download is available for ${platform}-${arch}.`);
  }
  const cacheFile = options.cacheDir ? path.join(options.cacheDir, asset.name) : null;
  if (cacheFile && fs.existsSync(cacheFile)) {
    try {
      const cached = fs.readFileSync(cacheFile);
      if (sha256Hex(cached) === asset.sha256) {
        return { asset, bytes: cached, fromCache: true, sourceUrl: null };
      }
    } catch { /* ignore unreadable cache */ }
  }
  const urls = options.urls ?? gitDownloadUrls(asset, env, manifest);
  if (!urls.length) {
    throw codedError('GIT_NO_DOWNLOAD_SOURCE', 'No download source is configured for Git.');
  }
  const failures = [];
  for (const url of urls) {
    if (options.signal?.aborted) throw codedError('GIT_DOWNLOAD_CANCELED', 'Git download was canceled.');
    try {
      const bytes = await fetchArchiveOnce(url, options);
      verifyGitArchive(bytes, asset.sha256);
      if (cacheFile) {
        try {
          fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
          const tmp = `${cacheFile}.${randomUUID()}.tmp`;
          fs.writeFileSync(tmp, bytes, { mode: 0o644 });
          fs.renameSync(tmp, cacheFile);
        } catch { /* cache persistence is best-effort */ }
      }
      return { asset, bytes, fromCache: false, sourceUrl: url };
    } catch (error) {
      if (error?.code === 'GIT_DOWNLOAD_CANCELED' || options.signal?.aborted) throw error;
      failures.push({ url, error });
    }
  }
  const last = failures[failures.length - 1]?.error;
  throw last || codedError('GIT_DOWNLOAD_FAILED', 'Could not download Git. Check your connection and try again.');
}

function extractTarGz(archivePath, destination, timeoutMs = 120_000, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(codedError('GIT_DOWNLOAD_CANCELED', 'Git download was canceled.'));
      return;
    }
    const child = spawn(tarCommand(), ['-xzf', archivePath, '-C', destination], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    let settled = false;
    child.stderr?.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-16384); });
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve();
    };
    const onAbort = () => {
      child.kill('SIGKILL');
      finish(codedError('GIT_DOWNLOAD_CANCELED', 'Git download was canceled.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(codedError('GIT_EXTRACT_TIMEOUT', 'Extracting the Git archive timed out.'));
    }, timeoutMs);
    child.once('error', error => finish(error));
    child.once('close', code => {
      if (signal?.aborted) finish(codedError('GIT_DOWNLOAD_CANCELED', 'Git download was canceled.'));
      else if (code === 0) finish();
      else finish(codedError('GIT_EXTRACT_FAILED', `Could not extract Git archive: ${stderr.trim() || `tar exited with ${code}`}`));
    });
  });
}

function applyDefaultGitConfig(destination) {
  const defaultsPath = path.join(HERE, 'git-defaults.config');
  if (!fs.existsSync(defaultsPath)) return;
  const defaults = fs.readFileSync(defaultsPath, 'utf8');
  const configPath = path.join(destination, 'etc/gitconfig');
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  // System defaults sit below global and repository settings, and before upstream
  // includes so existing system identities also win.
  const existing = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
  if (!existing.includes('email = papilot@localhost')) {
    fs.writeFileSync(configPath, existing ? `${defaults}\n${existing}` : defaults);
  }
  const licensesDir = path.join(HERE, 'git-licenses');
  if (fs.existsSync(licensesDir)) {
    fs.cpSync(licensesDir, path.join(destination, 'licenses'), { recursive: true });
  }
}

async function replaceDirectoryAtomically(stagingDir, targetDir) {
  const backupDir = `${targetDir}.old-${randomUUID()}`;
  let movedOld = false;
  try {
    if (fs.existsSync(targetDir)) {
      fs.renameSync(targetDir, backupDir);
      movedOld = true;
    }
    fs.renameSync(stagingDir, targetDir);
  } catch (error) {
    if (movedOld && !fs.existsSync(targetDir) && fs.existsSync(backupDir)) {
      try { fs.renameSync(backupDir, targetDir); } catch { /* leave backup for cleanup */ }
    }
    throw error;
  }
  if (movedOld) {
    fs.rmSync(backupDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function installManagedGit(options) {
  const dataDir = options?.dataDir;
  if (!dataDir) throw new Error('dataDir is required to install Git.');
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const manifest = options.manifest ?? GIT_DISTRIBUTION;
  const env = options.env ?? process.env;
  const probe = options.probe ?? probeGitExecutable;
  const rootDir = managedGitRoot(dataDir);
  const cacheDir = options.cacheDir ?? path.join(rootDir, 'cache');
  fs.mkdirSync(rootDir, { recursive: true, mode: options.dirMode ?? 0o700 });

  options.onPhase?.('downloading');
  const { asset, bytes, fromCache, sourceUrl } = await downloadGitArchive({
    platform,
    arch,
    manifest,
    env,
    cacheDir,
    urls: options.urls,
    fetcher: options.fetcher,
    timeoutMs: options.timeoutMs,
    connectTimeoutMs: options.connectTimeoutMs,
    stallTimeoutMs: options.stallTimeoutMs,
    maxBytes: options.maxBytes,
    signal: options.signal,
    onProgress: options.onProgress,
  });

  if (options.signal?.aborted) throw codedError('GIT_DOWNLOAD_CANCELED', 'Git download was canceled.');
  const targetDir = managedGitDir(dataDir, asset.version);
  const stagingDir = path.join(rootDir, `.staging-${randomUUID()}`);
  const tempArchive = path.join(rootDir, `.archive-${randomUUID()}.tar.gz`);
  fs.mkdirSync(stagingDir, { recursive: true });
  try {
    options.onPhase?.('extracting');
    fs.writeFileSync(tempArchive, bytes);
    await extractTarGz(tempArchive, stagingDir, options.extractTimeoutMs ?? 120_000, options.signal);
    if (options.signal?.aborted) throw codedError('GIT_DOWNLOAD_CANCELED', 'Git download was canceled.');
    const executable = managedGitBinary(stagingDir, platform);
    if (!fs.existsSync(executable)) {
      throw codedError('GIT_ARCHIVE_MISSING_BINARY', 'Extracted Git archive did not contain the Git executable.');
    }
    applyDefaultGitConfig(stagingDir);
    if (options.verify !== false) {
      options.onPhase?.('verifying');
      const testEnv = managedGitEnvironment(env, stagingDir, platform, arch);
      if (!await probe(executable, ['--version'], testEnv)) {
        throw codedError('GIT_VERIFY_FAILED', 'Downloaded Git executable could not be started.');
      }
      if (options.signal?.aborted) throw codedError('GIT_DOWNLOAD_CANCELED', 'Git download was canceled.');
    }
    await replaceDirectoryAtomically(stagingDir, targetDir);
  } finally {
    fs.rmSync(tempArchive, { force: true });
    if (fs.existsSync(stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true });
  }

  // Prune older installed version directories best-effort without touching preference.json or cache.
  try {
    for (const entry of fs.readdirSync(rootDir)) {
      if (entry === asset.version || !/^v\d/.test(entry)) continue;
      const full = path.join(rootDir, entry);
      if (fs.statSync(full).isDirectory()) {
        fs.rmSync(full, { recursive: true, force: true });
      }
    }
  } catch { /* best-effort cleanup */ }
  sweepQuarantinedGitDirs(path.dirname(rootDir));

  return {
    directory: targetDir,
    executable: managedGitBinary(targetDir, platform),
    version: asset.version,
    sourceUrl,
    fromCache,
  };
}
