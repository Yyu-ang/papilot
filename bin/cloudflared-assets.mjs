import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { tarCommand } from './agent-paths.mjs';

export const CLOUDFLARED_VERSION = '2026.10.4';
export const DEFAULT_CLOUDFLARED_MAX_BYTES = 128 * 1024 * 1024;
export const DEFAULT_CLOUDFLARED_TIMEOUT_MS = 120_000;
export const MAX_CLOUDFLARED_REDIRECTS = 5;

export const CLOUDFLARED_RELEASE_ASSETS = {
  'darwin-arm64': {
    url: 'https://github.com/cloudflare/cloudflared/releases/download/2026.10.4/cloudflared-darwin-arm64.tgz',
    sha256: '68b6bc4080ac1330234db2a9002d07f98b000537a1bd531a687b660d4160fa7f',
    archive: 'tgz',
  },
  'darwin-x64': {
    url: 'https://github.com/cloudflare/cloudflared/releases/download/2026.10.4/cloudflared-darwin-amd64.tgz',
    sha256: 'f11fbef4207d715892331917dafd437f032cf4b7137ed64dea3008338c1c613d',
    archive: 'tgz',
  },
  'linux-arm64': {
    url: 'https://github.com/cloudflare/cloudflared/releases/download/2026.10.4/cloudflared-linux-arm64',
    sha256: '2b7203b4fb0ba28a0c1e12f8855ce2c25f76d266a8d5edafac5540b6812acff6',
    archive: 'binary',
  },
  'linux-x64': {
    url: 'https://github.com/cloudflare/cloudflared/releases/download/2026.10.4/cloudflared-linux-amd64',
    sha256: 'ae5e8add7884b0531d66bbca4570d1de491ff6da51e4ebe7eb160cdf241d9e42',
    archive: 'binary',
  },
  'win32-x64': {
    url: 'https://github.com/cloudflare/cloudflared/releases/download/2026.10.4/cloudflared-windows-amd64.exe',
    sha256: '411b16d40c8d872243efeb52c550053d00af0a8a97fbb32e730fb8aba429eaa8',
    archive: 'binary',
  },
  'win32-arm64': {
    url: 'https://github.com/cloudflare/cloudflared/releases/download/2026.10.4/cloudflared-windows-amd64.exe',
    sha256: '411b16d40c8d872243efeb52c550053d00af0a8a97fbb32e730fb8aba429eaa8',
    archive: 'binary',
  },
};

function codedError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

export function cloudflaredBinaryName(platform = process.platform) {
  return platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
}

export function cloudflaredAssetFor(platform = process.platform, arch = process.arch) {
  return CLOUDFLARED_RELEASE_ASSETS[`${platform}-${arch}`] ?? null;
}

function normalizeHostLiteral(rawHost) {
  const stripped = rawHost.replace(/^\[|\]$/g, '').toLowerCase();
  if (stripped.includes(':')) {
    try {
      return new URL(`http://[${stripped}]/`).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    } catch {
      return stripped;
    }
  }
  return stripped;
}

function parseNoProxyEntry(rawEntry) {
  const entry = rawEntry.trim().toLowerCase();
  if (!entry) return null;
  if (entry === '*') return { wildcardAll: true };

  let rawHost = entry;
  let port = '';
  if (entry.startsWith('[')) {
    const closeIdx = entry.indexOf(']');
    if (closeIdx < 0) return null;
    rawHost = entry.slice(1, closeIdx);
    const rest = entry.slice(closeIdx + 1);
    if (rest.startsWith(':')) port = rest.slice(1);
    else if (rest) return null;
  } else {
    const firstColon = entry.indexOf(':');
    const lastColon = entry.lastIndexOf(':');
    if (firstColon > 0 && firstColon === lastColon) {
      rawHost = entry.slice(0, firstColon);
      port = entry.slice(firstColon + 1);
    }
  }

  let subdomainOnly = false;
  if (rawHost.startsWith('*.')) {
    subdomainOnly = true;
    rawHost = rawHost.slice(2);
  } else if (rawHost.startsWith('.')) {
    rawHost = rawHost.slice(1);
  }
  if (!rawHost) return null;
  const isIpv6 = rawHost.includes(':');
  return {
    wildcardAll: false,
    host: normalizeHostLiteral(rawHost),
    port,
    subdomainOnly,
    isIpv6,
  };
}

function isBypassedByNoProxy(hostname, port, noProxyRaw) {
  const raw = (noProxyRaw || '').trim();
  if (!raw) return false;
  const targetHost = normalizeHostLiteral(hostname);
  for (const token of raw.split(',')) {
    const parsed = parseNoProxyEntry(token);
    if (!parsed) continue;
    if (parsed.wildcardAll) return true;
    if (parsed.port && parsed.port !== port) continue;
    if (parsed.isIpv6) {
      if (targetHost === parsed.host) return true;
      continue;
    }
    if (parsed.subdomainOnly) {
      if (targetHost.endsWith(`.${parsed.host}`)) return true;
    } else if (targetHost === parsed.host || targetHost.endsWith(`.${parsed.host}`)) {
      return true;
    }
  }
  return false;
}

export function resolveHttpsProxyForUrl(targetUrl, env = process.env) {
  const parsed = new URL(targetUrl);
  if (parsed.protocol !== 'https:') return '';
  const port = parsed.port || '443';
  if (isBypassedByNoProxy(parsed.hostname, port, env.NO_PROXY || env.no_proxy)) return '';
  const candidate = (env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy || '').trim();
  return /^https?:\/\//i.test(candidate) ? candidate : '';
}

function parseRedirectUrl(location, currentUrl, label, codePrefix) {
  let nextUrl;
  try {
    nextUrl = new URL(location, currentUrl);
  } catch {
    throw codedError(`${codePrefix}_INVALID_REDIRECT`, `Could not download ${label}: invalid download redirect.`);
  }
  if (nextUrl.protocol !== 'https:') {
    throw codedError(`${codePrefix}_INSECURE_REDIRECT`, `Refusing non-HTTPS ${label} redirect: ${nextUrl.protocol}`);
  }
  return nextUrl;
}

async function fetchHopViaHttps({ currentUrl, proxy, signal, maxBytes, label, codePrefix }) {
  const agent = proxy ? new HttpsProxyAgent(proxy, { signal }) : false;
  try {
    return await new Promise((resolve, reject) => {
      let settled = false;
      let activeRes = null;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        fn(value);
      };
      const req = https.get(currentUrl, {
        agent,
        signal,
        headers: { 'User-Agent': 'Papilot', Accept: 'application/octet-stream' },
      }, res => {
        activeRes = res;
        const status = res.statusCode ?? 0;
        const location = res.headers.location;
        if (status >= 300 && status < 400 && location) {
          res.destroy();
          req.destroy();
          try {
            finish(resolve, { redirect: parseRedirectUrl(location, currentUrl, label, codePrefix) });
          } catch (error) {
            finish(reject, error);
          }
          return;
        }
        if (status < 200 || status >= 300) {
          res.destroy();
          req.destroy();
          finish(reject, codedError(`${codePrefix}_HTTP_ERROR`, `Could not download ${label} (${status}).`, { status }));
          return;
        }
        const declaredLength = Number(res.headers['content-length'] || 0);
        if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
          res.destroy();
          req.destroy();
          finish(reject, codedError(`${codePrefix}_TOO_LARGE`, `Downloaded ${label} binary exceeded the maximum allowed size.`));
          return;
        }
        const chunks = [];
        let total = 0;
        res.on('data', chunk => {
          total += chunk.length;
          if (total > maxBytes) {
            const err = codedError(`${codePrefix}_TOO_LARGE`, `Downloaded ${label} binary exceeded the maximum allowed size.`);
            res.destroy(err);
            req.destroy(err);
            finish(reject, err);
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => finish(resolve, { bytes: Buffer.concat(chunks) }));
        res.on('error', error => finish(reject, signal.aborted ? signal.reason : error));
      });
      const onAbort = () => {
        const reason = signal.reason instanceof Error
          ? signal.reason
          : codedError(`${codePrefix}_DOWNLOAD_TIMEOUT`, `Downloading ${label} timed out. Check your connection or proxy settings and try again.`);
        try { activeRes?.destroy(reason); } catch { /* ignore */ }
        try { req.destroy(reason); } catch { /* ignore */ }
        try { if (agent) agent.destroy(); } catch { /* ignore */ }
        finish(reject, reason);
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      req.on('error', error => {
        finish(reject, signal.aborted ? (signal.reason instanceof Error ? signal.reason : error) : error);
      });
    });
  } finally {
    try { if (agent) agent.destroy(); } catch { /* ignore */ }
  }
}

async function fetchHopViaFetch({ currentUrl, activeFetch, signal, maxBytes, label, codePrefix }) {
  let response;
  try {
    response = await activeFetch(currentUrl.href, {
      redirect: 'manual',
      signal,
      headers: { 'User-Agent': 'Papilot', Accept: 'application/octet-stream' },
    });
  } catch (error) {
    if (signal.aborted && signal.reason instanceof Error) throw signal.reason;
    throw error;
  }

  const status = response.status;
  const location = response.headers?.get?.('location') ?? null;
  if (status >= 300 && status < 400 && location) {
    await response.body?.cancel?.().catch(() => {});
    return { redirect: parseRedirectUrl(location, currentUrl, label, codePrefix) };
  }
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {});
    throw codedError(`${codePrefix}_HTTP_ERROR`, `Could not download ${label} (${status}).`, { status });
  }
  const declaredLength = Number(response.headers?.get?.('content-length') || 0);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await response.body?.cancel?.().catch(() => {});
    throw codedError(`${codePrefix}_TOO_LARGE`, `Downloaded ${label} binary exceeded the maximum allowed size.`);
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        total += buf.length;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw codedError(`${codePrefix}_TOO_LARGE`, `Downloaded ${label} binary exceeded the maximum allowed size.`);
        }
        chunks.push(buf);
      }
      return { bytes: Buffer.concat(chunks) };
    } catch (error) {
      await reader.cancel().catch(() => {});
      if (signal.aborted && signal.reason instanceof Error) throw signal.reason;
      throw error;
    }
  }

  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > maxBytes) {
    throw codedError(`${codePrefix}_TOO_LARGE`, `Downloaded ${label} binary exceeded the maximum allowed size.`);
  }
  return { bytes };
}

// Shared by the pinned-binary bundles (cloudflared, latexml-oxide): `label`
// and `codePrefix` name the asset in errors, defaulting to cloudflared.
export async function downloadHttpsAssetWithLimits({
  initialUrl,
  env = process.env,
  fetcher,
  timeoutMs = DEFAULT_CLOUDFLARED_TIMEOUT_MS,
  maxBytes = DEFAULT_CLOUDFLARED_MAX_BYTES,
  label = 'cloudflared',
  codePrefix = 'CLOUDFLARED',
}) {
  let currentUrl = new URL(initialUrl);
  const controller = new AbortController();
  const timeoutError = codedError(
    `${codePrefix}_DOWNLOAD_TIMEOUT`,
    `Downloading ${label} timed out. Check your connection or proxy settings and try again.`,
  );
  const deadlineTimer = setTimeout(() => {
    controller.abort(timeoutError);
  }, timeoutMs);
  deadlineTimer.unref?.();

  const hasCustomFetcher = typeof fetcher === 'function' && fetcher !== fetch;
  const activeFetch = fetcher ?? fetch;

  try {
    for (let hop = 0; hop <= MAX_CLOUDFLARED_REDIRECTS; hop++) {
      if (controller.signal.aborted) throw controller.signal.reason;
      if (currentUrl.protocol !== 'https:') {
        throw codedError(`${codePrefix}_INSECURE_REDIRECT`, `Refusing non-HTTPS ${label} redirect: ${currentUrl.protocol}`);
      }
      // Always use direct/proxied node:https when no custom fetcher is injected so
      // NODE_USE_ENV_PROXY=1 on Node 22/24 never overrides our per-hop NO_PROXY decision.
      const outcome = hasCustomFetcher
        ? await fetchHopViaFetch({ currentUrl, activeFetch, signal: controller.signal, maxBytes, label, codePrefix })
        : await fetchHopViaHttps({
            currentUrl,
            proxy: resolveHttpsProxyForUrl(currentUrl.href, env),
            signal: controller.signal,
            maxBytes,
            label,
            codePrefix,
          });
      if (outcome.redirect) {
        currentUrl = outcome.redirect;
        continue;
      }
      return outcome.bytes;
    }
    throw codedError(`${codePrefix}_TOO_MANY_REDIRECTS`, `Could not download ${label}: invalid download redirect.`);
  } finally {
    clearTimeout(deadlineTimer);
  }
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function writeBufferAtomically(filePath, bytes, mode = 0o644) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    fs.writeFileSync(tmp, bytes, { mode });
    fs.renameSync(tmp, filePath);
    renamed = true;
  } finally {
    if (!renamed) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    }
  }
}

export async function downloadCloudflaredAsset(options = {}) {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLOUDFLARED_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_CLOUDFLARED_MAX_BYTES;
  const key = `${platform}-${arch}`;
  const asset = CLOUDFLARED_RELEASE_ASSETS[key];
  if (!asset) {
    throw codedError('CLOUDFLARED_UNSUPPORTED_PLATFORM', `No pinned cloudflared release asset for ${key}.`);
  }

  const cacheFile = options.cacheDir
    ? path.join(options.cacheDir, `cloudflared-${CLOUDFLARED_VERSION}-${key}-${asset.sha256.slice(0, 12)}.${asset.archive === 'tgz' ? 'tgz' : 'bin'}`)
    : null;
  if (cacheFile && fs.existsSync(cacheFile)) {
    try {
      const cached = fs.readFileSync(cacheFile);
      if (sha256Hex(cached) === asset.sha256) {
        return { asset, bytes: cached, fromCache: true };
      }
    } catch {
      // Ignore unreadable cache file and fall back to fresh download.
    }
  }

  const bytes = await downloadHttpsAssetWithLimits({
    initialUrl: asset.url,
    env,
    fetcher: options.fetcher,
    timeoutMs,
    maxBytes,
  });

  if (sha256Hex(bytes) !== asset.sha256) {
    throw codedError('CLOUDFLARED_CHECKSUM_MISMATCH', 'Downloaded cloudflared checksum did not match the pinned release.');
  }
  if (cacheFile) {
    try {
      writeBufferAtomically(cacheFile, bytes, 0o644);
    } catch {
      // Cache persistence is best-effort.
    }
  }
  return { asset, bytes, fromCache: false };
}

export async function installCloudflaredToPath(options) {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const { asset, bytes, fromCache } = await downloadCloudflaredAsset({
    platform,
    arch,
    cacheDir: options.cacheDir,
    fetcher: options.fetcher,
    env: options.env,
    timeoutMs: options.timeoutMs,
    maxBytes: options.maxBytes,
  });

  const binaryName = cloudflaredBinaryName(platform);
  const targetPath = options.targetPath;
  fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: options.dirMode ?? 0o755 });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-cloudflared-'));
  try {
    let extractedPath;
    if (asset.archive === 'tgz') {
      const archivePath = path.join(tmpDir, 'cloudflared.tgz');
      fs.writeFileSync(archivePath, bytes);
      const extract = spawnSync(tarCommand(), ['-xzf', archivePath, '-C', tmpDir], { encoding: 'utf8', timeout: 30_000 });
      if (extract.status !== 0) {
        throw codedError('CLOUDFLARED_EXTRACT_FAILED', `Could not extract cloudflared archive: ${extract.stderr || extract.stdout || 'tar failed'}`);
      }
      extractedPath = path.join(tmpDir, binaryName);
      if (!fs.existsSync(extractedPath)) {
        throw codedError('CLOUDFLARED_ARCHIVE_MISSING_BINARY', 'Extracted cloudflared archive did not contain the binary.');
      }
    } else {
      extractedPath = path.join(tmpDir, binaryName);
      fs.writeFileSync(extractedPath, bytes);
    }
    if (platform !== 'win32') fs.chmodSync(extractedPath, 0o755);
    const stagingPath = `${targetPath}.${randomUUID()}.tmp`;
    let renamed = false;
    try {
      fs.copyFileSync(extractedPath, stagingPath);
      if (platform !== 'win32') fs.chmodSync(stagingPath, 0o755);
      fs.renameSync(stagingPath, targetPath);
      renamed = true;
    } finally {
      if (!renamed) {
        try { fs.rmSync(stagingPath, { force: true }); } catch { /* ignore */ }
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  return { targetPath, version: CLOUDFLARED_VERSION, fromCache };
}
