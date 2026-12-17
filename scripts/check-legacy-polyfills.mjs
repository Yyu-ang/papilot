import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';
import { readyRequirements } from './required-tools-fixture.mjs';

// Older Android WebViews lack APIs pdfjs-dist 6 calls unguarded
// (Promise.withResolvers first of all). Simulate one by deleting the APIs
// before any app code runs, in the page and in the pdf.js worker, and check
// the shims reinstall working versions.
const DELETE_APIS = `
  delete Promise.withResolvers; delete Promise.try; delete Promise.allSettled;
  delete Array.fromAsync;
  for (const name of ['at','findLast','findLastIndex','toReversed','toSorted','toSpliced','with']) delete Array.prototype[name];
  delete Object.hasOwn; delete Object.groupBy; delete Map.groupBy;
  delete Map.prototype.getOrInsert; delete Map.prototype.getOrInsertComputed;
  for (const name of ['union','intersection','difference','symmetricDifference','isSubsetOf','isSupersetOf','isDisjointFrom']) delete Set.prototype[name];
  delete RegExp.escape;
  delete Uint8Array.prototype.toBase64; delete Uint8Array.fromBase64;
  delete Uint8Array.prototype.toHex; delete Uint8Array.fromHex;
  if (typeof Response !== 'undefined') delete Response.prototype.bytes;
  if (typeof Blob !== 'undefined') delete Blob.prototype.bytes;
  if (typeof AbortSignal !== 'undefined') { delete AbortSignal.timeout; delete AbortSignal.any; }
  delete globalThis.structuredClone;
`;

fs.mkdirSync('test-results', { recursive: true });
const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const origin = `http://127.0.0.1:${server.server.address().port}`;
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const snapshot = { version: 'test', csrf: 'fixture', projects: [{ id: 'paper', name: 'Paper', path: '/tmp/paper' }], tasks: [], requests: [], runtime: { connected: true, authenticated: true, models: [] } };
const manuscript = { git: { branch: 'main', files: [] }, build: { status: 'ready', key: 'fixture-key', document: 'main.tex' }, document: 'main.tex', annotations: [] };

try {
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  await context.addInitScript(DELETE_APIS);
  // The worker has its own global scope: strip the APIs there too.
  await context.route('**/assets/pdf-worker-*.js', async route => {
    const response = await route.fetch();
    const body = `${DELETE_APIS}\n${await response.text()}`;
    return route.fulfill({ response, body });
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url()), json = value => route.fulfill({ json: value });
    if (url.pathname === '/api/runtime/requirements') return json(readyRequirements);
    if (url.pathname === '/api/state') return json(snapshot);
    if (url.pathname === '/api/updates') return json({ phase: 'idle', currentVersion: 'test', latestVersion: 'test', canUpdate: false });
    if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (url.pathname.endsWith('/manuscript')) return json(manuscript);
    if (url.pathname.endsWith('/git')) return json(manuscript.git);
    if (url.pathname.endsWith('/skills')) return json({ skills: [] });
    return json({});
  });
  await page.goto(origin);
  await expect(page.locator('.boot-splash')).toHaveCount(0, { timeout: 20000 });

  const checks = await page.evaluate(async () => {
    const { promise, resolve } = Promise.withResolvers();
    resolve(42);
    const workerAsset = performance.getEntriesByType('resource').map(entry => entry.name).find(name => name.includes('pdf-worker'));
    return {
      withResolvers: await promise,
      promiseTry: await Promise.try(() => 7),
      fromAsync: await Array.fromAsync([1, 2], async value => value * 2),
      at: [1, 2, 3].at(-1),
      findLast: [1, 2, 3].findLast(value => value < 3),
      toReversed: [1, 2].toReversed(),
      toSpliced: [1, 2, 3].toSpliced(1, 1, 9),
      hasOwn: Object.hasOwn({ a: 1 }, 'a'),
      groupBy: Object.groupBy([1, 2, 3], value => value % 2),
      getOrInsertComputed: new Map().getOrInsertComputed('k', () => 'v'),
      intersection: [...new Set([1, 2]).intersection(new Set([2, 3]))],
      regexpEscape: RegExp.escape('a.b'),
      base64: new Uint8Array([104, 105]).toBase64(),
      fromBase64: [...Uint8Array.fromBase64('aGk=')],
      hex: new Uint8Array([255]).toHex(),
      responseBytes: [...await new Response(new Uint8Array([1, 2])).bytes()],
      abortAny: AbortSignal.any([new AbortController().signal]).aborted,
      structuredClone: structuredClone({ nested: [1] }).nested[0],
      workerAsset: workerAsset ?? null,
    };
  });
  assert.equal(checks.withResolvers, 42);
  assert.equal(checks.promiseTry, 7);
  assert.deepEqual(checks.fromAsync, [2, 4]);
  assert.equal(checks.at, 3);
  assert.equal(checks.findLast, 2);
  assert.deepEqual(checks.toReversed, [2, 1]);
  assert.deepEqual(checks.toSpliced, [1, 9, 3]);
  assert.equal(checks.hasOwn, true);
  assert.deepEqual(checks.groupBy, { 0: [2], 1: [1, 3] });
  assert.equal(checks.getOrInsertComputed, 'v');
  assert.deepEqual(checks.intersection, [2]);
  assert.equal(checks.regexpEscape, 'a\\.b');
  assert.equal(checks.base64, 'aGk=');
  assert.deepEqual(checks.fromBase64, [104, 105]);
  assert.equal(checks.hex, 'ff');
  assert.deepEqual(checks.responseBytes, [1, 2]);
  assert.equal(checks.abortAny, false);
  assert.equal(checks.structuredClone, 1);

  // The stripped worker must still load its shims and announce readiness.
  const workerAsset = fs.readdirSync('dist/assets').find(name => name.startsWith('pdf-worker-') && name.endsWith('.js'));
  assert.ok(workerAsset, 'built pdf worker asset exists');
  const workerReady = await page.evaluate(async asset => {
    const worker = new Worker(`/assets/${asset}`, { type: 'module' });
    try {
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('worker did not announce readiness')), 15000);
        worker.addEventListener('message', event => { clearTimeout(timer); resolve(event.data?.action ?? 'message'); });
        worker.addEventListener('error', event => { clearTimeout(timer); reject(new Error(event.message || 'worker error')); });
      });
    } finally { worker.terminate(); }
  }, workerAsset);
  assert.equal(workerReady, 'ready');
  assert.deepEqual(errors, [], `page errors: ${errors.join('; ')}`);
  await page.screenshot({ path: 'test-results/legacy-polyfills.png' });
  await context.close();
  console.log('legacy polyfills check passed');
} finally {
  await browser.close();
  await server.close();
}
