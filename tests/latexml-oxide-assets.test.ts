import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { deflateRawSync } from 'node:zlib';
import {
  LATEXML_OXIDE_RELEASE_ASSETS,
  LATEXML_OXIDE_VERSION,
  downloadLatexmlOxideAsset,
  extractLatexmlOxideArchive,
  latexmlOxideAssetFor,
  latexmlOxideBinaryName,
} from '../bin/latexml-oxide-assets.mjs';
import { tarCommand } from '../bin/agent-paths.mjs';

test('pinned latexml-oxide assets cover every desktop platform with an upstream build', () => {
  assert.equal(LATEXML_OXIDE_VERSION, '0.8.0');
  for (const key of ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-x64']) {
    const asset = LATEXML_OXIDE_RELEASE_ASSETS[key];
    assert.ok(asset, key);
    assert.match(asset.url, /^https:\/\/github\.com\/dginev\/latexml-oxide\/releases\/download\/0\.8\.0\/latexml-oxide-0\.8\.0-.+\.(tar\.gz|zip)$/);
    assert.match(asset.sha256, /^[a-f0-9]{64}$/);
    assert.ok(asset.directory.startsWith('latexml-oxide-0.8.0-'));
  }
  assert.equal(LATEXML_OXIDE_RELEASE_ASSETS['win32-x64']?.archive, 'zip');
  // Upstream ships no Windows ARM64 build; that platform uses PATH instead.
  assert.equal(latexmlOxideAssetFor('win32', 'arm64'), null);
  assert.equal(latexmlOxideBinaryName('win32'), 'latexml_oxide.exe');
  assert.equal(latexmlOxideBinaryName('linux'), 'latexml_oxide');
});

test('download rejects tampered bytes and unsupported platforms in latexml-oxide terms', async () => {
  await assert.rejects(
    downloadLatexmlOxideAsset({
      platform: 'linux', arch: 'x64', env: {},
      fetcher: async () => new Response(Buffer.from('tampered-download-bytes'), { status: 200 }),
    }),
    /Downloaded latexml-oxide checksum did not match/,
  );
  await assert.rejects(
    downloadLatexmlOxideAsset({ platform: 'win32', arch: 'arm64', env: {} }),
    (error: any) => error?.code === 'LATEXML_OXIDE_UNSUPPORTED_PLATFORM',
  );
  await assert.rejects(
    downloadLatexmlOxideAsset({
      platform: 'linux', arch: 'x64', env: {},
      fetcher: async () => new Response(null, { status: 302, headers: { location: 'http://[::1' } }),
    }),
    /Could not download latexml-oxide: invalid download redirect\./,
  );
});

function fixtureDir(t: { after: (fn: () => void) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-latexml-assets-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('extracts the binary and license files from a tar.gz release archive', async t => {
  const dir = fixtureDir(t);
  const asset = latexmlOxideAssetFor('linux', 'x64');
  assert.ok(asset);
  const staging = path.join(dir, 'staging', asset.directory);
  fs.mkdirSync(staging, { recursive: true });
  fs.writeFileSync(path.join(staging, 'latexml_oxide'), 'fake converter', { mode: 0o755 });
  fs.writeFileSync(path.join(staging, 'LICENSE'), 'CC0');
  fs.writeFileSync(path.join(staging, 'THIRD-PARTY-NOTICES'), 'notices');
  fs.writeFileSync(path.join(staging, 'README.md'), 'extra file that must not be installed');
  const archive = path.join(dir, 'release.tar.gz');
  execFileSync(tarCommand(), ['-czf', archive, '-C', path.join(dir, 'staging'), asset.directory]);

  const extracted = extractLatexmlOxideArchive(fs.readFileSync(archive), asset, path.join(dir, 'out'), 'linux');
  assert.equal(fs.readFileSync(extracted.binary, 'utf8'), 'fake converter');
  assert.equal(fs.readFileSync(extracted.license, 'utf8'), 'CC0');
  assert.equal(fs.readFileSync(extracted.notices, 'utf8'), 'notices');
});

// A stored/deflated zip built by hand, shaped like the Windows release asset.
function zipArchive(entries: { name: string; data: Buffer; deflate?: boolean }[]) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc32 = (bytes: Buffer) => {
    let crc = 0xffffffff;
    for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  };
  const locals: Buffer[] = [], centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const compressed = entry.deflate ? deflateRawSync(entry.data) : entry.data;
    const method = entry.deflate ? 8 : 0;
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10); central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20); central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + compressed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

test('extracts the binary and license files from a zip release archive without an unzip tool', async t => {
  const dir = fixtureDir(t);
  const asset = latexmlOxideAssetFor('win32', 'x64');
  assert.ok(asset);
  const bytes = zipArchive([
    { name: `${asset.directory}/latexml_oxide.exe`, data: Buffer.from('fake converter '.repeat(100)), deflate: true },
    { name: `${asset.directory}/LICENSE`, data: Buffer.from('CC0') },
    { name: `${asset.directory}/THIRD-PARTY-NOTICES`, data: Buffer.from('notices'), deflate: true },
    { name: `${asset.directory}/README.md`, data: Buffer.from('extra') },
  ]);
  const extracted = extractLatexmlOxideArchive(bytes, asset, path.join(dir, 'out'), 'win32');
  assert.equal(fs.readFileSync(extracted.binary, 'utf8'), 'fake converter '.repeat(100));
  assert.equal(fs.readFileSync(extracted.license, 'utf8'), 'CC0');
  assert.equal(fs.readFileSync(extracted.notices, 'utf8'), 'notices');

  const corrupt = Buffer.from(bytes);
  corrupt[bytes.indexOf('CC0')] ^= 0xff;
  assert.throws(() => extractLatexmlOxideArchive(corrupt, asset, path.join(dir, 'out2'), 'win32'),
    /Could not extract latexml-oxide archive/);
  assert.throws(() => extractLatexmlOxideArchive(Buffer.from('not a zip'), asset, path.join(dir, 'out3'), 'win32'),
    /Could not extract latexml-oxide archive/);
});

test('an archive without the binary or license files is refused', async t => {
  const dir = fixtureDir(t);
  const asset = latexmlOxideAssetFor('win32', 'x64');
  assert.ok(asset);
  const noBinary = zipArchive([{ name: `${asset.directory}/LICENSE`, data: Buffer.from('CC0') }]);
  assert.throws(() => extractLatexmlOxideArchive(noBinary, asset, path.join(dir, 'a'), 'win32'),
    /did not contain the binary/);
  const noLicense = zipArchive([{ name: `${asset.directory}/latexml_oxide.exe`, data: Buffer.from('x') }]);
  assert.throws(() => extractLatexmlOxideArchive(noLicense, asset, path.join(dir, 'b'), 'win32'),
    /did not contain LICENSE/);
});
