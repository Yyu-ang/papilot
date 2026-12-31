import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { SERVICE_WORKER_VERSION_TOKEN, serviceWorkerVersion, stampServiceWorker } from '../scripts/service-worker-version.ts';

// The service worker caches the app shell. Its cache name comes from the build
// stamp in public/sw.js, so every build replaces the shell cache instead of
// leaving hashed assets from older builds in place, and /api/ and /review/ are
// never intercepted at all.

const SOURCE = fs.readFileSync('public/sw.js', 'utf8');

test('the shell cache is named after the build', () => {
  const first = serviceWorkerVersion('1.2.3', '<html>build one</html>');
  const second = serviceWorkerVersion('1.2.3', '<html>build two</html>');
  assert.match(first, /^1\.2\.3-[0-9a-f]{12}$/);
  assert.notEqual(first, second, 'a rebuild of the same version gets its own cache');
  assert.equal(serviceWorkerVersion('1.2.3', 'same'), serviceWorkerVersion('1.2.3', 'same'));
});

test('the shipped worker names its cache from the stamp and drops older ones', () => {
  assert.match(SOURCE, new RegExp(`CACHE_VERSION = '${SERVICE_WORKER_VERSION_TOKEN}'`), 'the build stamps this placeholder');
  const stamped = stampServiceWorker(SOURCE, '9.9.9-0123456789ab');
  assert.equal(stamped.includes(SERVICE_WORKER_VERSION_TOKEN), false);
  assert.match(stamped, /CACHE_PREFIX = 'papilot-shell-'/);
  // activate deletes every older shell cache and keeps the current one.
  assert.match(stamped, /key\.startsWith\(CACHE_PREFIX\) && key !== CACHE/);
  assert.match(stamped, /caches\.delete\(key\)/);
});

test('nothing under /api/ or /review/ is intercepted or cached', () => {
  assert.match(SOURCE, /if \(url\.pathname\.startsWith\('\/api\/'\)\) return;/);
  assert.match(SOURCE, /if \(url\.pathname === '\/review' \|\| url\.pathname\.startsWith\('\/review\/'\)\) return;/);
  // Only hashed assets and the shell file list are ever cacheable.
  assert.match(SOURCE, /url\.pathname\.startsWith\('\/assets\/'\) \|\| SHELL_PATHS\.has\(url\.pathname\)/);
});

test('a build leaves no un-stamped worker behind', () => {
  // dist/ exists only after a build, which is exactly what this checks.
  if (!fs.existsSync('dist/sw.js') || !fs.existsSync('dist/index.html')) return;
  const dist = fs.readFileSync('dist/sw.js', 'utf8');
  assert.equal(dist.includes(SERVICE_WORKER_VERSION_TOKEN), false, 'rebuild with npm run build to stamp the worker');
  const version = (JSON.parse(fs.readFileSync('package.json', 'utf8')) as { version: string }).version;
  const expected = serviceWorkerVersion(version, fs.readFileSync('dist/index.html', 'utf8'));
  assert.match(dist, new RegExp(`CACHE_VERSION = '${expected}'`));
});
