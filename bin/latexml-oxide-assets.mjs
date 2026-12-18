import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { tarCommand } from './agent-paths.mjs';
import { downloadHttpsAssetWithLimits } from './cloudflared-assets.mjs';

// The pinned latexml-oxide release bundled with Papilot Desktop so HTML
// reading works without a separate install. Assets are the upstream
// dginev/latexml-oxide release archives (CC0-1.0); each contains a top-level
// latexml-oxide-<version>-<target>/ directory with the binary, LICENSE and
// THIRD-PARTY-NOTICES. There is no win32-arm64 build upstream, so that
// platform keeps using a converter from PATH. Bump the version, URLs and
// hashes together after verifying the new release assets.
export const LATEXML_OXIDE_VERSION = '0.8.0';
export const DEFAULT_LATEXML_OXIDE_MAX_BYTES = 256 * 1024 * 1024;
export const DEFAULT_LATEXML_OXIDE_TIMEOUT_MS = 120_000;

const RELEASE = `https://github.com/dginev/latexml-oxide/releases/download/${LATEXML_OXIDE_VERSION}`;
const asset = (target, archive, sha256) => ({
  url: `${RELEASE}/latexml-oxide-${LATEXML_OXIDE_VERSION}-${target}.${archive}`,
  sha256,
  archive,
  directory: `latexml-oxide-${LATEXML_OXIDE_VERSION}-${target}`,
});

export const LATEXML_OXIDE_RELEASE_ASSETS = {
  'darwin-arm64': asset('aarch64-apple-darwin', 'tar.gz', '1b61eb8d60cc0aba88f83a7aedb0a5be1f0d75e7293ce83546f530870908a640'),
  'darwin-x64': asset('x86_64-apple-darwin', 'tar.gz', '45b4b8b19be9ea4800e9df7fe107328044fe1fb327c077bed8f5263eb4722348'),
  'linux-arm64': asset('aarch64-unknown-linux-gnu', 'tar.gz', 'ce9280085dea62b74e0ebb0e659f8d4c0c3318e74352263f52c283f3fdfc6ef1'),
  'linux-x64': asset('x86_64-unknown-linux-gnu', 'tar.gz', '2f806c737c063c744fb0c5c3a8e33200dd873c72dc7f998da56e86d8b0f718a2'),
  'win32-x64': asset('x86_64-pc-windows-msvc', 'zip', '1116029fe6b4cb73ac8baf756e06ad42823f867395e88b71d377195caa4aeaad'),
};

function codedError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

export function latexmlOxideBinaryName(platform = process.platform) {
  return platform === 'win32' ? 'latexml_oxide.exe' : 'latexml_oxide';
}

export function latexmlOxideAssetFor(platform = process.platform, arch = process.arch) {
  return LATEXML_OXIDE_RELEASE_ASSETS[`${platform}-${arch}`] ?? null;
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function writeAtomically(filePath, write, mode) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const staging = `${filePath}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    write(staging);
    if (mode !== undefined) fs.chmodSync(staging, mode);
    fs.renameSync(staging, filePath);
    renamed = true;
  } finally {
    if (!renamed) {
      try { fs.rmSync(staging, { force: true }); } catch { /* ignore */ }
    }
  }
}

export async function downloadLatexmlOxideAsset(options = {}) {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const key = `${platform}-${arch}`;
  const releaseAsset = LATEXML_OXIDE_RELEASE_ASSETS[key];
  if (!releaseAsset) {
    throw codedError('LATEXML_OXIDE_UNSUPPORTED_PLATFORM', `No pinned latexml-oxide release asset for ${key}.`);
  }

  const cacheFile = options.cacheDir
    ? path.join(options.cacheDir, `latexml-oxide-${LATEXML_OXIDE_VERSION}-${key}-${releaseAsset.sha256.slice(0, 12)}.${releaseAsset.archive}`)
    : null;
  if (cacheFile && fs.existsSync(cacheFile)) {
    try {
      const cached = fs.readFileSync(cacheFile);
      if (sha256Hex(cached) === releaseAsset.sha256) return { asset: releaseAsset, bytes: cached, fromCache: true };
    } catch {
      // Ignore an unreadable cache file and fall back to a fresh download.
    }
  }

  const bytes = await downloadHttpsAssetWithLimits({
    initialUrl: releaseAsset.url,
    env: options.env ?? process.env,
    fetcher: options.fetcher,
    timeoutMs: options.timeoutMs ?? DEFAULT_LATEXML_OXIDE_TIMEOUT_MS,
    maxBytes: options.maxBytes ?? DEFAULT_LATEXML_OXIDE_MAX_BYTES,
    label: 'latexml-oxide',
    codePrefix: 'LATEXML_OXIDE',
  });
  if (sha256Hex(bytes) !== releaseAsset.sha256) {
    throw codedError('LATEXML_OXIDE_CHECKSUM_MISMATCH', 'Downloaded latexml-oxide checksum did not match the pinned release.');
  }
  if (cacheFile) {
    try {
      writeAtomically(cacheFile, staging => fs.writeFileSync(staging, bytes, { mode: 0o644 }));
    } catch {
      // Cache persistence is best-effort.
    }
  }
  return { asset: releaseAsset, bytes, fromCache: false };
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// Minimal zip reader for the Windows asset: GNU tar cannot read zip, and the
// packaging machine must not need an unzip tool, so the wanted entries are
// inflated here with Node's zlib. Only stored/deflated entries are supported
// (what the pinned archive uses); zip64 and encryption are refused.
function extractZipEntries(bytes, wanted) {
  const fail = detail => { throw codedError('LATEXML_OXIDE_EXTRACT_FAILED', `Could not extract latexml-oxide archive: ${detail}`); };
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 0xffff); i--) {
    if (bytes.readUInt32LE(i) === 0x06054b50 && i + 22 + bytes.readUInt16LE(i + 20) === bytes.length) { eocd = i; break; }
  }
  if (eocd < 0) fail('not a zip archive');
  const count = bytes.readUInt16LE(eocd + 10);
  let offset = bytes.readUInt32LE(eocd + 16);
  if (count === 0xffff || offset === 0xffffffff) fail('zip64 archives are not supported');
  const found = new Map();
  for (let entry = 0; entry < count; entry++) {
    if (offset + 46 > bytes.length || bytes.readUInt32LE(offset) !== 0x02014b50) fail('corrupt central directory');
    const method = bytes.readUInt16LE(offset + 10);
    const crc = bytes.readUInt32LE(offset + 16);
    const compressedSize = bytes.readUInt32LE(offset + 20);
    const size = bytes.readUInt32LE(offset + 24);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const commentLength = bytes.readUInt16LE(offset + 32);
    const localOffset = bytes.readUInt32LE(offset + 42);
    const name = bytes.toString('utf8', offset + 46, offset + 46 + nameLength);
    offset += 46 + nameLength + extraLength + commentLength;
    const base = name.split('/').pop();
    if (!wanted.has(base) || name.endsWith('/') || found.has(base)) continue;
    if (compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) fail('zip64 archives are not supported');
    if (localOffset + 30 > bytes.length || bytes.readUInt32LE(localOffset) !== 0x04034b50) fail('corrupt local header');
    const dataStart = localOffset + 30 + bytes.readUInt16LE(localOffset + 26) + bytes.readUInt16LE(localOffset + 28);
    const compressed = bytes.subarray(dataStart, dataStart + compressedSize);
    if (compressed.length !== compressedSize) fail('truncated entry');
    let data;
    try {
      data = method === 0 ? Buffer.from(compressed) : method === 8 ? inflateRawSync(compressed) : fail(`unsupported compression method ${method}`);
    } catch (error) {
      if (error?.code === 'LATEXML_OXIDE_EXTRACT_FAILED') throw error;
      fail(error.message);
    }
    if (data.length !== size || crc32(data) !== crc) fail(`entry ${name} failed its integrity check`);
    found.set(base, data);
  }
  return found;
}

// Extracts the binary and license files from a verified release archive into
// destDir and returns their paths there. Only the three known file names are
// taken from the archive, whatever else it contains.
export function extractLatexmlOxideArchive(bytes, releaseAsset, destDir, platform = process.platform) {
  const binaryName = latexmlOxideBinaryName(platform);
  const wanted = [binaryName, 'LICENSE', 'THIRD-PARTY-NOTICES'];
  fs.mkdirSync(destDir, { recursive: true });
  const paths = {};
  if (releaseAsset.archive === 'zip') {
    const entries = extractZipEntries(bytes, new Set(wanted));
    for (const name of wanted) {
      const data = entries.get(name);
      if (data) {
        paths[name] = path.join(destDir, name);
        fs.writeFileSync(paths[name], data);
      }
    }
  } else {
    const archivePath = path.join(destDir, 'latexml-oxide.tar.gz');
    fs.writeFileSync(archivePath, bytes);
    try {
      const extract = spawnSync(tarCommand(), ['-xzf', archivePath, '-C', destDir], { encoding: 'utf8', timeout: 60_000 });
      if (extract.status !== 0) {
        throw codedError('LATEXML_OXIDE_EXTRACT_FAILED',
          `Could not extract latexml-oxide archive: ${extract.stderr || extract.stdout || 'tar failed'}`);
      }
    } finally {
      fs.rmSync(archivePath, { force: true });
    }
    for (const name of wanted) {
      const candidate = path.join(destDir, releaseAsset.directory, name);
      if (fs.existsSync(candidate)) paths[name] = candidate;
    }
  }
  if (!paths[binaryName]) {
    throw codedError('LATEXML_OXIDE_ARCHIVE_MISSING_BINARY', 'Extracted latexml-oxide archive did not contain the binary.');
  }
  for (const name of ['LICENSE', 'THIRD-PARTY-NOTICES']) {
    if (!paths[name]) {
      throw codedError('LATEXML_OXIDE_ARCHIVE_MISSING_LICENSE', `Extracted latexml-oxide archive did not contain ${name}.`);
    }
  }
  return { binary: paths[binaryName], license: paths.LICENSE, notices: paths['THIRD-PARTY-NOTICES'] };
}

export async function installLatexmlOxideToPath(options) {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const { asset: releaseAsset, bytes, fromCache } = await downloadLatexmlOxideAsset({
    platform,
    arch,
    cacheDir: options.cacheDir,
    fetcher: options.fetcher,
    env: options.env,
    timeoutMs: options.timeoutMs,
    maxBytes: options.maxBytes,
  });

  const targetPath = options.targetPath;
  const licenseDir = options.licenseDir ?? path.dirname(targetPath);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: options.dirMode ?? 0o755 });
  fs.mkdirSync(licenseDir, { recursive: true, mode: options.dirMode ?? 0o755 });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-latexml-oxide-'));
  try {
    const extracted = extractLatexmlOxideArchive(bytes, releaseAsset, tmpDir, platform);
    writeAtomically(targetPath, staging => fs.copyFileSync(extracted.binary, staging),
      platform === 'win32' ? undefined : 0o755);
    const licensePath = path.join(licenseDir, 'latexml-oxide-LICENSE');
    const noticesPath = path.join(licenseDir, 'latexml-oxide-THIRD-PARTY-NOTICES');
    writeAtomically(licensePath, staging => fs.copyFileSync(extracted.license, staging));
    writeAtomically(noticesPath, staging => fs.copyFileSync(extracted.notices, staging));
    return { targetPath, licensePath, noticesPath, version: LATEXML_OXIDE_VERSION, fromCache };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
