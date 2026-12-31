import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { appendClientDiagnostic, clientDiagnosticsEnabled, readClientDiagnostics, registerClientDiagnostics, sanitizeClientDiagnostic } from '../src/server/client-diagnostics.ts';
import { isLocalRequest } from '../src/server/security.ts';

const report = (overrides: Record<string, unknown> = {}) => ({
  event: 'pagerendered', build: '0.18.0', ua: 'Mozilla/5.0 (Linux; Android 14) Chrome/117.0',
  inner: [355, 761], visual: [355, 761, 1], dpr: 3.5, container: [355, 700], scroll: [0, 0],
  scale: 0.58, scaleValue: 'page-width', sessionZoom: false, storedZoom: null,
  crop: [0, 0, 1, 1], page: { w: 355, h: 459, left: 0, top: 0 }, canvas: null,
  textLayer: null, noteLayer: null, mark: null, tag: null, ...overrides,
});

test('client diagnostics are off unless PAPILOT_CLIENT_DIAGNOSTICS=1', () => {
  assert.equal(clientDiagnosticsEnabled({}), false);
  assert.equal(clientDiagnosticsEnabled({ PAPILOT_CLIENT_DIAGNOSTICS: '0' }), false);
  assert.equal(clientDiagnosticsEnabled({ PAPILOT_CLIENT_DIAGNOSTICS: 'true' }), false);
  assert.equal(clientDiagnosticsEnabled({ PAPILOT_CLIENT_DIAGNOSTICS: '1' }), true);
});

test('a report keeps only whitelisted geometry fields', () => {
  const clean = sanitizeClientDiagnostic(report({ paper: 'secret text', nested: { x: 1 }, at: 'forged' }));
  assert.deepEqual(Object.keys(clean).sort(), ['build', 'canvas', 'container', 'crop', 'dpr', 'event', 'inner', 'mark', 'noteLayer', 'page', 'scale', 'scaleValue', 'scroll', 'sessionZoom', 'storedZoom', 'tag', 'textLayer', 'ua', 'visual']);
  assert.equal(clean.event, 'pagerendered');
  for (const bad of [null, [], 'x', report({ event: 'click' }), report({ ua: 'x'.repeat(513) }),
    report({ inner: [355] }), report({ inner: [355, '761'] }), report({ scale: Number.NaN }),
    report({ sessionZoom: 'no' }), report({ crop: [0, 0, 1] }), report({ page: { w: 1, h: 2, left: 0 } }),
    report({ page: { w: '355', h: 459, left: 0, top: 0 } })]) {
    assert.throws(() => sanitizeClientDiagnostic(bad), /Invalid diagnostic report/);
  }
});

test('text fields reject control characters, non-ASCII and oversize values', () => {
  const invalid = [
    report({ ua: 'Chrome\n117' }), report({ ua: 'Chrome\t117' }), report({ ua: 'Chrome\u0000' }), report({ ua: 'Chrome 117 ü' }),
    report({ build: '' }), report({ build: '0.18.0\n' }), report({ build: '0.18.0 extra' }), report({ build: 'x'.repeat(65) }),
    report({ storedZoom: 'page-width\n' }), report({ storedZoom: '"1"' }), report({ storedZoom: 'x'.repeat(33) }),
    report({ scaleValue: 'page width' }), report({ scaleValue: '1.25\u0007' }), report({ scaleValue: 'x'.repeat(33) }),
  ];
  for (const bad of invalid) assert.throws(() => sanitizeClientDiagnostic(bad), /Invalid diagnostic report/);
  const boundary = sanitizeClientDiagnostic(report({
    build: '0.18.0-beta.6+abc_123', ua: 'x'.repeat(512), storedZoom: 'x'.repeat(32), scaleValue: 'x'.repeat(32),
  }));
  assert.equal(boundary.build, '0.18.0-beta.6+abc_123');
  assert.equal(boundary.ua.length, 512);
  assert.equal(sanitizeClientDiagnostic(report({ scaleValue: 1.25 })).scaleValue, 1.25);
});

test('the log rotates under its cap and reads back the newest reports', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-diagnostics-'));
  const file = path.join(dir, 'client-diagnostics.log');
  try {
    for (let index = 0; index < 400; index++) {
      await appendClientDiagnostic(file, sanitizeClientDiagnostic(report({ build: `build-${index}`, ua: 'x'.repeat(500) })));
    }
    assert.ok(fs.statSync(file).size <= 256 * 1024, 'log stays under the cap');
    const reports = await readClientDiagnostics(file);
    assert.equal(reports.length, 20);
    assert.equal(reports.at(-1).build, 'build-399');
    assert.ok(reports.every(entry => typeof entry.at === 'string'));
  } finally { fs.rmSync(dir, { recursive: true }); }
});

test('concurrent appends are serialized and byte limits use UTF-8 length', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-diagnostics-'));
  const file = path.join(dir, 'client-diagnostics.log');
  try {
    await Promise.all(Array.from({ length: 40 }, (_, index) =>
      appendClientDiagnostic(file, sanitizeClientDiagnostic(report({ build: `build-${index}`, ua: 'x'.repeat(500) })))));
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    assert.equal(lines.length, 40);
    assert.deepEqual(lines.map(line => JSON.parse(line).build).sort(), Array.from({ length: 40 }, (_, index) => `build-${index}`).sort());
    const wide = { ...sanitizeClientDiagnostic(report()), ua: '中'.repeat(3000) };
    await assert.rejects(appendClientDiagnostic(file, wide as never), /Invalid diagnostic report/);
    assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 40);
  } finally { fs.rmSync(dir, { recursive: true }); }
});

test('reports are readable only from this computer', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-diagnostics-'));
  const file = path.join(dir, 'client-diagnostics.log');
  const app = Fastify();
  registerClientDiagnostics(app, { file, local: request => isLocalRequest(request.headers, 7274, request.raw.socket.remoteAddress) });
  try {
    const posted = await app.inject({ method: 'POST', url: '/api/client-diagnostics', payload: report({ paper: 'secret' }) });
    assert.equal(posted.statusCode, 200);
    assert.equal((await app.inject({ method: 'POST', url: '/api/client-diagnostics', payload: { event: 'pagerendered' } })).statusCode, 400);
    const local = await app.inject({ url: '/api/client-diagnostics', headers: { host: '127.0.0.1:7274' } });
    assert.equal(local.statusCode, 200);
    assert.equal(local.json().reports.length, 1);
    assert.equal(local.json().reports[0].paper, undefined);
    const remote = await app.inject({ url: '/api/client-diagnostics', headers: { host: 'mini.example.ts.net:8443' } });
    assert.equal(remote.statusCode, 403);
    const forgedHost = await app.inject({ url: '/api/client-diagnostics', headers: { host: '127.0.0.1:7274' }, remoteAddress: '203.0.113.5' });
    assert.equal(forgedHost.statusCode, 403);
  } finally { await app.close(); fs.rmSync(dir, { recursive: true }); }
});

test('local request checks reject a forged Host from a non-loopback address', () => {
  assert.equal(isLocalRequest({ host: '127.0.0.1:7274' }, 7274, '127.0.0.1'), true);
  assert.equal(isLocalRequest({ host: 'localhost:7274' }, 7274, '::1'), true);
  assert.equal(isLocalRequest({ host: '127.0.0.1:7274' }, 7274, '::ffff:127.0.0.1'), true);
  assert.equal(isLocalRequest({ host: '127.0.0.1:7274' }, 7274, '203.0.113.5'), false);
  assert.equal(isLocalRequest({ host: '127.0.0.1:7274', 'tailscale-user-login': 'someone' }, 7274, '127.0.0.1'), false);
});

test('posting is rate limited per source IP and resets after the window', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-diagnostics-'));
  const file = path.join(dir, 'client-diagnostics.log');
  const app = Fastify();
  let now = 0;
  registerClientDiagnostics(app, { file, local: () => true, rateLimit: { limit: 2, windowMs: 1000, now: () => now } });
  try {
    const post = (remoteAddress = '127.0.0.1') => app.inject({ method: 'POST', url: '/api/client-diagnostics', payload: report(), remoteAddress });
    assert.equal((await post()).statusCode, 200);
    assert.equal((await post()).statusCode, 200);
    assert.equal((await post()).statusCode, 429);
    assert.equal((await post('203.0.113.5')).statusCode, 200, 'another source IP has its own bucket');
    now = 1000;
    assert.equal((await post()).statusCode, 200, 'the window resets');
  } finally { await app.close(); fs.rmSync(dir, { recursive: true }); }
});
