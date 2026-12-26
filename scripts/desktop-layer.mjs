import { npmCli } from '../engine/src/core/platform.mjs';
// A desktop installer is a shell (Electron, Node and the production
// dependencies) around Papilot's own code. Updates download only that code, a
// few megabytes, when it was built for an identical shell. Anything else needs
// a new installer.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { tarCommand } from '../bin/agent-paths.mjs';

// The release manifest and layer layout are read by older installed apps:
// keep them compatible, or raise `format` so those apps ask for an installer.
export const LAYER_FORMAT = 1;
export const MANIFEST = 'desktop.json';
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
// Packaging-only and source artwork files under desktop/ do not affect whether
// a code layer can run inside an already-installed Electron shell.
const SHELL_IGNORED_FILES = new Set([
  'desktop/builder.cjs',
  'desktop/tsconfig.json',
  'desktop/package-managed',
  'desktop/assets/icon-preview.png',
  'desktop/assets/dmg-preview.png',
]);
function isShellRuntimeFile(relative) {
  if (relative.endsWith('.md') || path.basename(relative) === '.DS_Store') return false;
  if (SHELL_IGNORED_FILES.has(relative)) return false;
  if (relative.startsWith('desktop/assets/dmg-')) return false;
  if (relative.startsWith('desktop/assets/icon-composer/')) return false;
  if (relative.startsWith('desktop/assets/icon.iconset/')) return false;
  if (relative.startsWith('desktop/assets/') && relative.endsWith('.svg')) return false;
  return true;
}
function files(folder, root) {
  return fs.readdirSync(folder, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(folder, entry.name);
    if (entry.isDirectory()) return files(file, root);
    if (!entry.isFile()) return [];
    const relative = path.relative(root, file).split(path.sep).join('/');
    return isShellRuntimeFile(relative) ? [file] : [];
  });
}
// npm installs every lockfile entry not marked dev with --omit=dev.
const production = lock => Object.entries(read(lock).packages || {}).filter(([name, entry]) => name && !entry.dev)
  .map(([name, entry]) => [name, `${entry.version || ''} ${entry.integrity || entry.resolved || ''} ${entry.link ? 'link' : ''}`.trim()]).sort(([a], [b]) => a.localeCompare(b));

// Everything the installer provides that the layer does not.
export function shellFingerprint(root = process.cwd(), node = process.versions.node) {
  const pkg = read(path.join(root, 'package.json'));
  const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  // These sources stage the runtime or are copied into Electron, so a layer
  // cannot replace their effects. Older checkouts may not contain every helper.
  const copied = ['scripts/desktop.mjs', 'scripts/desktop-dedupe.mjs', 'scripts/desktop-agent-paths.mjs', 'bin/agent-paths.mjs', 'bin/cloudflared-assets.mjs', 'bin/latexml-oxide-assets.mjs', 'bin/git-assets.mjs', 'bin/git-distribution.json', 'bin/git-defaults.config', 'bin/update-download.mjs', 'engine/src/core/platform.mjs'].map(file => path.join(root, file)).filter(file => fs.existsSync(file));
  const shell = [...files(path.join(root, 'desktop'), root), ...copied]
    .map(file => [path.relative(root, file).split(path.sep).join('/'), hash(file)]).sort(([a], [b]) => a.localeCompare(b));
  const inputs = {
    format: LAYER_FORMAT, node: node.split('.')[0],
    // Codex is a host tool, not part of the installer; electron-builder only
    // produces the installer and does not affect layer compatibility.
    electron: pkg.devDependencies?.electron,
    dependencies: production(path.join(root, 'package-lock.json')), engine: production(path.join(root, 'engine/package-lock.json')), shell,
  };
  return createHash('sha256').update(JSON.stringify(inputs)).digest('hex');
}

// Nightly dev builds carry the commit, like the web server's GitHub dev channel.
export function desktopVersion(version, revision = process.env.PAPILOT_DESKTOP_REVISION) {
  if (!revision) return version;
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error('PAPILOT_DESKTOP_REVISION must be a full commit hash.');
  // The dev channel accepts one prerelease suffix, even when built from a Yu beta.
  const base = version.replace(/^(\d+\.\d+\.\d+)-beta\.yu\.\d+$/, '$1');
  return `${base}-dev.${revision}`;
}
export const layerName = version => `papilot-app-${version}.tgz`;
export const INSTALLER_ASSETS = {
  'mac-arm64-dmg': 'mac-arm64.dmg',
  'mac-arm64-zip': 'mac-arm64.zip',
  'mac-x64-dmg': 'mac-x64.dmg',
  'mac-x64-zip': 'mac-x64.zip',
  'linux-x64-appimage': 'linux-x86_64.AppImage',
  'linux-x64-deb': 'linux-amd64.deb',
  'win-x64-nsis': 'win-x64.exe',
  'win-x64-portable': 'win-x64-portable.exe',
  'win-arm64-nsis': 'win-arm64.exe',
  'win-arm64-portable': 'win-arm64-portable.exe',
};
export const INSTALLER_SUFFIXES = Object.values(INSTALLER_ASSETS);
// Computes verified { name, size, sha256 } entries for every platform installer
// in `folder`, matched by `Papilot-<label>-<suffix>`.
export function collectInstallerAssets(folder, label) {
  const result = {};
  for (const [key, suffix] of Object.entries(INSTALLER_ASSETS)) {
    const name = `Papilot-${label}-${suffix}`;
    const file = path.join(folder, name);
    if (!fs.existsSync(file)) throw new Error(`Missing the tested installer ${name}.`);
    const bytes = fs.readFileSync(file);
    if (!bytes.length) throw new Error(`Empty installer ${name}.`);
    result[key] = { name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  }
  return result;
}
// Merges verified installer metadata into desktop.json without breaking
// older apps that only read format, version, fingerprint and layer.
export function attachInstallerAssets(folder, label) {
  const manifestPath = path.join(folder, MANIFEST);
  const manifest = read(manifestPath);
  const targetLabel = label || manifest.version;
  const assets = collectInstallerAssets(folder, targetLabel);
  const updated = { ...manifest, assets };
  fs.writeFileSync(manifestPath, JSON.stringify(updated, null, 2) + '\n');
  return updated;
}
export function reusableAssets(previous, existingAssets, installers) {
  if (!previous?.assets || typeof previous.assets !== 'object') return null;
  const result = {};
  for (const [key, suffix] of Object.entries(INSTALLER_ASSETS)) {
    const entry = previous.assets[key];
    if (!entry || typeof entry.name !== 'string' || !entry.name.endsWith('-' + suffix)
      || !installers.includes(entry.name) || !existingAssets.includes(entry.name)
      || !Number.isSafeInteger(entry.size) || entry.size <= 0 || !/^[a-f0-9]{64}$/.test(entry.sha256)) return null;
    result[key] = { name: entry.name, size: entry.size, sha256: entry.sha256 };
  }
  return result;
}
// A nightly build whose shell matches the published dev build keeps its
// installers and uploads only the layer.
export function reusableInstallers(previous, assets, fingerprint) {
  const installers = previous?.format === LAYER_FORMAT && previous.fingerprint === fingerprint && Array.isArray(previous.installers) ? previous.installers : [];
  const complete = INSTALLER_SUFFIXES.every(suffix => installers.some(name => typeof name === 'string' && name.endsWith('-' + suffix)));
  return complete && installers.every(name => assets.includes(name)) ? installers : null;
}

// Packs the files npm would publish, which is exactly the server the installer
// bundles, and records the shell it was built for.
export function buildLayer(root = process.cwd(), output = path.join(root, 'release/desktop'), revision = process.env.PAPILOT_DESKTOP_REVISION) {
  const run = (command, args, options = {}) => {
    const result = spawnSync(command, args, { cwd: root, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', ...options });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${path.basename(command)} exited with ${result.status ?? result.signal}`);
    return result.stdout;
  };
  const pkg = read(path.join(root, 'package.json')), version = desktopVersion(pkg.version, revision);
  for (const file of ['dist/index.html', 'engine/dist']) if (!fs.existsSync(path.join(root, file))) throw new Error('Run npm run build and npm run setup:review before building the desktop layer.');
  const stage = path.join(root, '.desktop/layer');
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(stage, { recursive: true });
  const npm = npmCli();
  run(process.execPath, [npm, 'pack', '--ignore-scripts', '--pack-destination', stage, '--loglevel=error']);
  const packed = path.join(stage, `${pkg.name}-${pkg.version}.tgz`);
  run(tarCommand(), ['-xzf', packed, '-C', stage]);
  fs.rmSync(packed);
  const manifest = path.join(stage, 'package/package.json');
  fs.writeFileSync(manifest, JSON.stringify({ ...read(manifest), version }, null, 2) + '\n');
  const fingerprint = shellFingerprint(root);
  fs.writeFileSync(path.join(stage, 'package/desktop-layer.json'), JSON.stringify({ format: LAYER_FORMAT, version, fingerprint }, null, 2) + '\n');
  fs.mkdirSync(output, { recursive: true });
  const name = layerName(version), archive = path.join(output, name);
  // macOS tar would otherwise add AppleDouble files for extended attributes.
  run(tarCommand(), ['-czf', archive, '-C', stage, 'package'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  const bytes = fs.readFileSync(archive);
  const release = { format: LAYER_FORMAT, version, fingerprint, layer: { name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') } };
  fs.writeFileSync(path.join(output, MANIFEST), JSON.stringify(release, null, 2) + '\n');
  fs.rmSync(stage, { recursive: true, force: true });
  return release;
}
