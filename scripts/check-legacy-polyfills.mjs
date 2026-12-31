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
  delete globalThis.Iterator; delete globalThis.AsyncIterator;
  { const proto = Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]()));
    for (const name of ['map','filter','take','drop','flatMap','toArray','forEach','some','every','find','reduce','join']) delete proto[name]; }
  { const proto = Object.getPrototypeOf(Object.getPrototypeOf((async function* () {})()));
    for (const name of ['map','filter','take','drop','flatMap','toArray','forEach','some','every','find','reduce']) delete proto[name]; }
  delete Math.sumPrecise;
  delete String.prototype.isWellFormed; delete String.prototype.toWellFormed;
  delete URL.canParse; delete URL.parse; delete Error.isError;
  delete ArrayBuffer.prototype.transfer; delete ArrayBuffer.prototype.transferToFixedLength;
  delete Intl.Segmenter;
  if (typeof Element !== 'undefined') delete Element.prototype.checkVisibility;
  if (typeof HTMLElement !== 'undefined') { delete HTMLElement.prototype.showPopover; delete HTMLElement.prototype.hidePopover; delete HTMLElement.prototype.togglePopover; }
  if (typeof CSS !== 'undefined') { const supports = CSS.supports.bind(CSS); CSS.supports = (...args) => args.join(' ').includes('mask-image') ? false : supports(...args); }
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
    if (url.pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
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
    const errorName = fn => {
      try { fn(); } catch (error) { return error.name; }
    };
    const rejectionName = async promise => promise.then(() => 'resolved', error => error.name);
    const { promise, resolve } = Promise.withResolvers();
    resolve(42);
    const workerAsset = performance.getEntriesByType('resource').map(entry => entry.name).find(name => name.includes('pdf-worker'));
    const setLike = { size: 2, has: value => [1, 2].includes(value), keys: () => [1, 2][Symbol.iterator]() };
    const abortedController = new AbortController();
    abortedController.abort('stopped');
    const timeoutSignal = AbortSignal.timeout(1);
    await new Promise(resolve => setTimeout(resolve, 30));
    const cyclic = { nested: 1 }; cyclic.self = cyclic;
    const cyclicClone = structuredClone(cyclic);
    const mapClone = structuredClone(new Map([['k', new Set([1, 2])]]));
    const view = new DataView(new Uint8Array([7, 8, 9]).buffer, 1, 2);
    return {
      withResolvers: await promise,
      promiseTry: await Promise.try(() => 7),
      promiseTryReject: await rejectionName(Promise.try(() => { throw new RangeError('x'); })),
      promiseTryInvalid: await rejectionName(Promise.try(123)),
      allSettled: (await Promise.allSettled([1, Promise.reject('x')])).map(entry => entry.status),
      allSettledInvalid: await rejectionName(Promise.allSettled(1)),
      fromAsync: await Array.fromAsync([1, 2], async value => value * 2),
      fromAsyncInvalid: await rejectionName(Array.fromAsync([1], 123)),
      at: [1, 2, 3].at(-1),
      atDefault: [1, 2].at(),
      atInfinity: [1, 2].at(Infinity) === undefined,
      findLast: [1, 2, 3].findLast(value => value < 3),
      findLastIndex: [1, 2, 3].findLastIndex(value => value < 3),
      arrayErrors: [
        errorName(() => [].findLast()), errorName(() => [].findLastIndex()),
        errorName(() => [1, 2].with(2, 9)), errorName(() => [1, 2].with(-3, 9)),
      ],
      toReversed: [1, 2].toReversed(),
      toSpliced: [1, 2, 3].toSpliced(1, 1, 9),
      toSplicedDefaults: [[1, 2, 3].toSpliced(), [1, 2, 3].toSpliced(1), [1, 2, 3].toSpliced(1, undefined)],
      withIndex: [1, 2].with(-1, 9),
      hasOwn: Object.hasOwn({ a: 1 }, 'a'),
      groupBy: Object.groupBy([1, 2, 3], value => value % 2),
      groupByErrors: [errorName(() => Object.groupBy([], null)), errorName(() => Map.groupBy([], null))],
      getOrInsertComputed: new Map().getOrInsertComputed('k', () => 'v'),
      getOrInsertComputedError: errorName(() => new Map([[1, 2]]).getOrInsertComputed(1, null)),
      intersection: [...new Set([1, 2]).intersection(new Set([2, 3]))],
      setLikeUnion: [...new Set([2, 3]).union(setLike)].sort(),
      setLikeChecks: [new Set([1]).isSubsetOf(setLike), new Set([1, 2]).isSupersetOf(setLike), new Set([3]).isDisjointFrom(setLike)],
      setErrors: [errorName(() => new Set([1]).union(null)), errorName(() => new Set([1]).union({})), errorName(() => new Set([1]).isSubsetOf({ size: 1, has: 1 }))],
      regexpEscape: RegExp.escape('a.b'),
      regexpEscapeSpecial: [RegExp.escape('\n'), RegExp.escape(' a '), errorName(() => RegExp.escape(12))],
      base64: new Uint8Array([104, 105]).toBase64(),
      fromBase64: [...Uint8Array.fromBase64('aGk=')],
      base64Error: errorName(() => Uint8Array.fromBase64('!!!!')),
      hex: new Uint8Array([255]).toHex(),
      fromHex: [...Uint8Array.fromHex('00aF')],
      hexErrors: ['gg', 'fg', 'abc', 12].map(input => errorName(() => Uint8Array.fromHex(input))),
      responseBytes: [...await new Response(new Uint8Array([1, 2])).bytes()],
      abortAny: AbortSignal.any([new AbortController().signal]).aborted,
      abortAnyReason: (() => { const signal = AbortSignal.any([abortedController.signal]); return signal.aborted && signal.reason === 'stopped'; })(),
      abortErrors: [errorName(() => AbortSignal.timeout(-1)), errorName(() => AbortSignal.timeout(NaN)), errorName(() => AbortSignal.any([{}]))],
      timeoutAborted: timeoutSignal.aborted,
      timeoutReason: timeoutSignal.reason?.name ?? null,
      structuredClone: structuredClone({ nested: [1] }).nested[0],
      structuredCloneCyclic: cyclicClone !== cyclic && cyclicClone.self === cyclicClone,
      structuredCloneCollections: mapClone.get('k') instanceof Set && mapClone.get('k').has(2),
      structuredCloneRegExp: (() => { const copy = structuredClone(/a.b/gi); return copy instanceof RegExp && copy.source === 'a.b' && copy.flags === 'gi'; })(),
      structuredCloneView: [...new Uint8Array(structuredClone(view).buffer)],
      structuredCloneError: errorName(() => structuredClone(() => {})),
      iteratorFrom: Iterator.from([1, 2, 3]).map(value => value * 2).filter(value => value > 2).toArray(),
      iteratorFlatMap: Iterator.from([1, 2]).flatMap(value => [value, value * 10]).toArray(),
      iteratorJoin: [1, 2].values().join('-'),
      iteratorReduce: Iterator.from([1, 2, 3]).take(2).reduce((a, b) => a + b),
      iteratorErrors: [
        errorName(() => Iterator.from(123)), errorName(() => [1].values().take(-1)), errorName(() => [1].values().drop(-1)),
        errorName(() => [].values().map()), errorName(() => [1].values().reduce()), errorName(() => Iterator.from([]).reduce((a, b) => a + b)),
        errorName(() => Iterator.from([1]).flatMap(() => 42).toArray()),
      ],
      asyncIterator: await AsyncIterator.from((async function* () { yield 1; yield 2; })()).map(value => value + 1).toArray(),
      asyncFlatMap: await AsyncIterator.from((async function* () { yield 1; yield 2; })()).flatMap(async value => [value, value * 10]).toArray(),
      asyncReduce: await AsyncIterator.from((async function* () { yield 1; yield 2; })()).reduce((a, b) => a + b, 10),
      asyncFind: await AsyncIterator.from((async function* () { yield 1; yield 2; })()).find(value => value === 2),
      asyncChecks: [await AsyncIterator.from((async function* () { yield 1; yield 2; })()).some(value => value === 2), await AsyncIterator.from((async function* () { yield 1; yield 2; })()).every(value => value > 0)],
      asyncErrors: [
        errorName(() => AsyncIterator.from(123)), errorName(() => AsyncIterator.from((async function* () {})()).take(-1)),
        await rejectionName(AsyncIterator.from((async function* () {})()).reduce((a, b) => a + b)),
      ],
      wellFormed: 'a\uD800'.isWellFormed(),
      wellFormedPair: '\uD83D\uDE00'.isWellFormed(),
      toWellFormed: 'a\uD800'.toWellFormed(),
      toWellFormedLow: '\uDC00'.toWellFormed(),
      maskFallback: (() => { const el = document.createElement('div'); el.className = 'settings-categories'; document.body.append(el); const value = getComputedStyle(el).webkitMaskImage || getComputedStyle(el).maskImage; el.remove(); return value; })(),
      canParse: URL.canParse('https://example.com'),
      urlParse: URL.parse('https://example.com/a?b=1')?.pathname,
      urlParseInvalid: URL.parse('not a url'),
      urlParseBase: URL.parse('c', 'https://example.com/a/b')?.href,
      isError: Error.isError(new Error('x')),
      transfer: new Uint8Array(new Uint8Array([9]).buffer.transfer(2))[0],
      segmenter: [...new Intl.Segmenter(undefined, { granularity: 'word' }).segment('hi there')].filter(part => part.isWordLike).length,
      segmenterGrapheme: [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment('e\u0301x')].map(part => part.segment),
      segmenterContaining: (() => { const segments = new Intl.Segmenter(undefined, { granularity: 'word' }).segment('hi there'); return [segments.containing(0)?.segment ?? null, segments.containing(3)?.segment ?? null, segments.containing(999) ?? null, segments.containing(-1) ?? null]; })(),
      checkVisibility: (() => { const el = document.createElement('div'); el.textContent = 'x'; document.body.append(el); const visible = el.checkVisibility(); el.remove(); return visible; })(),
      popover: (() => { const el = document.createElement('div'); el.setAttribute('popover', 'auto'); document.body.append(el);
        const hiddenBefore = getComputedStyle(el).display === 'none';
        el.showPopover(); const open = el.matches(':popover-open') && el.classList.contains('papilot-popover-open');
        el.hidePopover(); const closed = !el.matches(':popover-open'); el.remove();
        return hiddenBefore && open && closed; })(),
      workerAsset: workerAsset ?? null,
    };
  });
  assert.equal(checks.withResolvers, 42);
  assert.equal(checks.promiseTry, 7);
  assert.equal(checks.promiseTryReject, 'RangeError');
  assert.equal(checks.promiseTryInvalid, 'TypeError');
  assert.deepEqual(checks.allSettled, ['fulfilled', 'rejected']);
  assert.equal(checks.allSettledInvalid, 'TypeError');
  assert.deepEqual(checks.fromAsync, [2, 4]);
  assert.equal(checks.fromAsyncInvalid, 'TypeError');
  assert.equal(checks.at, 3);
  assert.equal(checks.atDefault, 1);
  assert.equal(checks.atInfinity, true);
  assert.equal(checks.findLast, 2);
  assert.equal(checks.findLastIndex, 1);
  assert.deepEqual(checks.arrayErrors, ['TypeError', 'TypeError', 'RangeError', 'RangeError']);
  assert.deepEqual(checks.toReversed, [2, 1]);
  assert.deepEqual(checks.toSpliced, [1, 9, 3]);
  assert.deepEqual(checks.toSplicedDefaults, [[1, 2, 3], [1], [1, 2, 3]]);
  assert.deepEqual(checks.withIndex, [1, 9]);
  assert.equal(checks.hasOwn, true);
  assert.deepEqual(checks.groupBy, { 0: [2], 1: [1, 3] });
  assert.deepEqual(checks.groupByErrors, ['TypeError', 'TypeError']);
  assert.equal(checks.getOrInsertComputed, 'v');
  assert.equal(checks.getOrInsertComputedError, 'TypeError');
  assert.deepEqual(checks.intersection, [2]);
  assert.deepEqual(checks.setLikeUnion, [1, 2, 3]);
  assert.deepEqual(checks.setLikeChecks, [true, true, true]);
  assert.deepEqual(checks.setErrors, ['TypeError', 'TypeError', 'TypeError']);
  const literal = new RegExp('^' + checks.regexpEscape + '$');
  assert.ok(literal.test('a.b'));
  assert.ok(!literal.test('axb'));
  assert.deepEqual(checks.regexpEscapeSpecial, ['\\n', '\\x20a\\x20', 'TypeError']);
  assert.equal(checks.base64, 'aGk=');
  assert.deepEqual(checks.fromBase64, [104, 105]);
  assert.equal(checks.base64Error, 'SyntaxError');
  assert.equal(checks.hex, 'ff');
  assert.deepEqual(checks.fromHex, [0, 175]);
  assert.deepEqual(checks.hexErrors, ['SyntaxError', 'SyntaxError', 'SyntaxError', 'TypeError']);
  assert.deepEqual(checks.responseBytes, [1, 2]);
  assert.equal(checks.abortAny, false);
  assert.equal(checks.abortAnyReason, true);
  assert.deepEqual(checks.abortErrors, ['TypeError', 'TypeError', 'TypeError']);
  assert.equal(checks.timeoutAborted, true);
  assert.equal(checks.timeoutReason, 'TimeoutError');
  assert.equal(checks.structuredClone, 1);
  assert.equal(checks.structuredCloneCyclic, true);
  assert.equal(checks.structuredCloneCollections, true);
  assert.equal(checks.structuredCloneRegExp, true);
  assert.deepEqual(checks.structuredCloneView, [8, 9]);
  assert.equal(checks.structuredCloneError, 'DataCloneError');
  assert.deepEqual(checks.iteratorFrom, [4, 6]);
  assert.deepEqual(checks.iteratorFlatMap, [1, 10, 2, 20]);
  assert.equal(checks.iteratorJoin, '1-2');
  assert.equal(checks.iteratorReduce, 3);
  assert.deepEqual(checks.iteratorErrors, ['TypeError', 'RangeError', 'RangeError', 'TypeError', 'TypeError', 'TypeError', 'TypeError']);
  assert.deepEqual(checks.asyncIterator, [2, 3]);
  assert.deepEqual(checks.asyncFlatMap, [1, 10, 2, 20]);
  assert.equal(checks.asyncReduce, 13);
  assert.equal(checks.asyncFind, 2);
  assert.deepEqual(checks.asyncChecks, [true, true]);
  assert.deepEqual(checks.asyncErrors, ['TypeError', 'RangeError', 'TypeError']);
  // Only PDF.js needs precise sums. Its lazy legacy bundle installs the standard implementation.
  await page.waitForFunction(() => typeof Math.sumPrecise === 'function');
  assert.equal(await page.evaluate(() => Math.sumPrecise([1e16, 1, -1e16])), 1);
  assert.ok(await page.evaluate(() => Object.is(Math.sumPrecise([]), -0)));
  await assert.rejects(page.evaluate(() => Math.sumPrecise(['1'])), /TypeError/);
  assert.equal(checks.wellFormed, false);
  assert.equal(checks.wellFormedPair, true);
  assert.equal(checks.toWellFormed, 'a\uFFFD');
  assert.equal(checks.toWellFormedLow, '\uFFFD');
  assert.equal(checks.canParse, true);
  assert.equal(checks.urlParse, '/a');
  assert.equal(checks.urlParseInvalid, null);
  assert.equal(checks.urlParseBase, 'https://example.com/a/c');
  assert.equal(checks.isError, true);
  assert.equal(checks.transfer, 9);
  assert.equal(checks.segmenter, 2);
  assert.deepEqual(checks.segmenterGrapheme, ['e\u0301', 'x']);
  assert.deepEqual(checks.segmenterContaining, ['hi', 'there', null, null]);
  assert.equal(checks.checkVisibility, true);
  assert.equal(checks.popover, true);
  assert.equal(checks.maskFallback, 'none');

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
  // Chrome 117 WebView has no standard mask-image and paints the
  // -webkit-mask fade gradient as an opaque black layer over the settings
  // list, so the built assets must disable those masks where the standard
  // property is missing.
  const builtAssets = fs.readdirSync('dist/assets').filter(name => /\.(?:css|js)$/.test(name))
    .map(name => fs.readFileSync(path.join('dist/assets', name), 'utf8')).join('\n');
  assert.match(builtAssets, /mask-image: linear-gradient\(black, transparent\)/,
    'legacy WebView mask feature check is in the built assets');
  assert.match(builtAssets, /\.settings-categories[^{]*\{-webkit-mask-image:none\}/,
    'legacy WebView mask override for the settings list is in the built assets');

  assert.deepEqual(errors, [], `page errors: ${errors.join('; ')}`);
  await page.screenshot({ path: 'test-results/legacy-polyfills.png' });
  await context.unrouteAll({ behavior: 'wait' });
  await context.close();
  console.log('legacy polyfills check passed');
} finally {
  await browser.close();
  await server.close();
}
