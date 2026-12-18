import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { appendClientDiagnostic, clientDiagnosticsEnabled, readClientDiagnostics, registerClientDiagnostics, sanitizeClientDiagnostic } from '../src/server/client-diagnostics.ts';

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

test('the log rotates under its cap and reads back the newest reports', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-diagnostics-'));
  const file = path.join(dir, 'client-diagnostics.log');
  try {
    for (let index = 0; index < 400; index++) {
      appendClientDiagnostic(file, sanitizeClientDiagnostic(report({ build: `build-${index}`, ua: 'x'.repeat(500) })));
    }
    assert.ok(fs.statSync(file).size <= 256 * 1024, 'log stays under the cap');
    const reports = readClientDiagnostics(file);
    assert.equal(reports.length, 20);
    assert.equal(reports.at(-1).build, 'build-399');
    assert.ok(reports.every(entry => typeof entry.at === 'string'));
  } finally { fs.rmSync(dir, { recursive: true }); }
});

test('reports are readable only from this computer', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-diagnostics-'));
  const file = path.join(dir, 'client-diagnostics.log');
  const app = Fastify();
  registerClientDiagnostics(app, { file, local: request => request.headers.host === '127.0.0.1:7274' });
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
  } finally { await app.close(); fs.rmSync(dir, { recursive: true }); }
});
