#!/usr/bin/env node
// Builds the Android shell APK, and refuses to leave a build behind whose
// launcher pages are missing.
//
// Why this exists: the app's start page (android-shell/www) reaches the APK only
// through `cap sync`, which copies it to android/app/src/main/assets/public -
// a generated, git-ignored directory. A build that skips sync produces an APK
// with nothing for Capacitor's local server to serve at https://localhost/, and
// the phone shows "the page at https://localhost/ could not be loaded
// (net::ERR_CONNECTION_REFUSED)". Both checks below stop that: the assets after
// sync, and the packaged APK itself.
//
// Usage:
//   node scripts/build-android.mjs                 full build: install, sync, check, test, assembleRelease
//   node scripts/build-android.mjs --debug         full build, but assembleDebug (debug key) instead
//   node scripts/build-android.mjs --sync          install, sync and check the assets only
//   node scripts/build-android.mjs --check-assets  check the synced assets only
//   node scripts/build-android.mjs --check-apk <path>   check a built APK only
//   node scripts/build-android.mjs --skip-install  keep the node_modules already there
//
// The APK must be signed to be installable: set PAPILOT_KEYSTORE,
// PAPILOT_KEYSTORE_PASSWORD and optionally PAPILOT_KEY_ALIAS for a signed
// release, otherwise assembleRelease leaves the APK unsigned for the build
// machine that holds the fixed key to sign.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import yauzl from 'yauzl';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHELL_DIR = path.join(ROOT, 'android-shell');
const ANDROID_DIR = path.join(ROOT, 'android');
const ASSET_DIR = path.join(ANDROID_DIR, 'app/src/main/assets/public');
const LAUNCHER_FILE = path.join(ASSET_DIR, 'index.html');
const ICON_FILE = path.join(ASSET_DIR, 'icon.png');
const MIN_NODE = 24;

const args = process.argv.slice(2);
const flag = name => args.includes(name);
const valueOf = name => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

function fail(message) {
  console.error(`\nbuild-android: ${message}\n`);
  process.exit(1);
}

function step(message) {
  console.log(`\n== ${message}`);
}

/**
 * Windows runs .bat/.cmd files and npm through a shell; node itself does not.
 * Every command here is built from constants, so no argument needs quoting.
 */
function needsShell(command) {
  return process.platform === 'win32' && !/\.exe$/i.test(command);
}

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, {
    stdio: 'inherit',
    cwd: options.cwd ?? ROOT,
    env: options.env ?? process.env,
    shell: needsShell(command),
  });
  if (result.error) fail(`could not run ${command}: ${result.error.message}`);
  if (result.status !== 0) fail(`${command} ${commandArgs.join(' ')} exited with ${result.status}`);
}

/** The Capacitor CLI, invoked with node so the same command works everywhere. */
function syncCapacitor() {
  const cli = path.join(SHELL_DIR, 'node_modules/@capacitor/cli/bin/capacitor');
  if (!fs.existsSync(cli)) fail(`the Capacitor CLI is missing at android-shell/node_modules; run npm --prefix android-shell ci (or drop --skip-install)`);
  step('Sync the launcher pages into the Android project');
  run(process.execPath, [cli, 'sync', 'android'], {
    env: { ...process.env, NODE_PATH: path.join(SHELL_DIR, 'node_modules') },
  });
}

/** The generated assets the APK needs before anything else can work. */
function checkAssets() {
  step('Check the synced launcher pages');
  for (const [file, label] of [[LAUNCHER_FILE, 'the launcher page'], [ICON_FILE, 'the launcher icon']]) {
    if (!fs.existsSync(file)) {
      fail(`${label} is missing at android/app/src/main/assets/public. cap sync did not run (or wrote nothing). Run: node scripts/build-android.mjs --sync`);
    }
    const content = fs.readFileSync(file);
    if (content.length === 0) {
      fail(`${label} at android/app/src/main/assets/public is empty. cap sync wrote an empty file; run it again.`);
    }
  }
  const html = fs.readFileSync(LAUNCHER_FILE, 'utf8');
  if (!html.includes('id="servers"')) {
    fail('android/app/src/main/assets/public/index.html is not the Papilot launcher page (it has no server list); check webDir in capacitor.config.json and re-run cap sync.');
  }
  const bytes = fs.statSync(LAUNCHER_FILE).size;
  console.log(`   index.html: ${bytes} bytes, icon.png: ${fs.statSync(ICON_FILE).size} bytes`);
}

/** Reads one entry out of the built APK without unpacking the whole file. */
function readApkEntry(apkPath, entryName) {
  return new Promise((resolve, reject) => {
    yauzl.open(apkPath, { lazyEntries: true }, (error, zip) => {
      if (error) return reject(error);
      zip.on('error', reject);
      zip.readEntry();
      zip.on('entry', entry => {
        if (entry.fileName !== entryName) return zip.readEntry();
        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError) return reject(streamError);
          const chunks = [];
          let size = 0;
          stream.on('data', chunk => { size += chunk.length; if (chunks.length < 512) chunks.push(chunk); });
          stream.on('end', () => { zip.close(); resolve({ size, head: Buffer.concat(chunks).toString('utf8') }); });
          stream.on('error', reject);
        });
      });
    });
  });
}

/** The packaged APK has to carry the launcher pages, or the app opens on an error page. */
async function checkApk(apkPath) {
  step(`Check the built APK carries the launcher pages`);
  const target = path.resolve(apkPath);
  if (!fs.existsSync(target)) fail(`${apkPath} does not exist`);
  for (const entry of ['assets/public/index.html', 'assets/public/icon.png']) {
    let found;
    try {
      found = await readApkEntry(target, entry);
    } catch (error) {
      fail(`could not read ${apkPath} as an APK: ${error.message}`);
    }
    if (!found) {
      fs.rmSync(target, { force: true });
      fail(`${apkPath} has no ${entry} - the APK was built without the launcher pages, so it would open on an error page. Deleted it; run node scripts/build-android.mjs`);
    }
    if (found.size === 0) {
      fs.rmSync(target, { force: true });
      fail(`${apkPath} carries an empty ${entry}. Deleted it; run node scripts/build-android.mjs`);
    }
    console.log(`   ${entry}: ${found.size} bytes`);
  }
  const launcher = await readApkEntry(target, 'assets/public/index.html');
  if (!launcher.head.includes('id="servers"')) {
    fs.rmSync(target, { force: true });
    fail(`assets/public/index.html in ${apkPath} is not the Papilot launcher page. Deleted the APK.`);
  }
  console.log(`   ${path.basename(target)}: ${fs.statSync(target).size} bytes`);
}

function gradle(args_) {
  const wrapper = process.platform === 'win32' ? 'gradlew.bat' : 'gradlew';
  run(path.join(ANDROID_DIR, wrapper), ['--no-daemon', ...args_], { cwd: ANDROID_DIR });
}

async function main() {
  if (flag('--check-apk')) {
    const apk = valueOf('--check-apk');
    if (!apk) fail('--check-apk needs the path of the APK to check');
    await checkApk(apk);
    return;
  }
  if (flag('--check-assets')) {
    checkAssets();
    return;
  }

  const major = Number(process.versions.node.split('.')[0]);
  if (major < MIN_NODE) {
    fail(`the Capacitor CLI requires Node.js >= ${MIN_NODE} (this is ${process.versions.node}). Install Node ${MIN_NODE} and run again.`);
  }

  if (flag('--sync')) {
    if (!flag('--skip-install')) {
      step('Install the shell dependencies');
      run('npm', ['--prefix', 'android-shell', 'ci']);
    }
    syncCapacitor();
    checkAssets();
    return;
  }

  const debug = flag('--debug');
  if (!flag('--skip-install')) {
    step('Install the shell dependencies');
    run('npm', ['--prefix', 'android-shell', 'ci']);
  }
  syncCapacitor();
  checkAssets();

  step('Unit tests and APK');
  gradle(debug ? ['testDebugUnitTest', 'assembleDebug'] : ['testDebugUnitTest', 'assembleRelease']);

  const apkPath = debug
    ? 'android/app/build/outputs/apk/debug/app-debug.apk'
    : 'android/app/build/outputs/apk/release/app-release.apk';
  const unsignedPath = 'android/app/build/outputs/apk/release/app-release-unsigned.apk';
  const built = fs.existsSync(path.join(ROOT, apkPath)) ? apkPath : unsignedPath;
  await checkApk(built);
  console.log(`\nAPK: ${path.join(ROOT, built)} (${fs.statSync(path.join(ROOT, built)).size} bytes)`);
}

main().catch(error => fail(error.stack || String(error)));
