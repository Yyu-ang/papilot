import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import { guard } from '../src/server/access.ts';
import { LanAccess, registerLanRoutes } from '../src/server/lan.ts';

// The Android launcher page (https://localhost) probes /api/health cross-origin
// before navigating. That single read is the only cross-origin response the
// server gives, so these tests pin both halves: the launcher origin can read
// health, and nothing else - no other origin, path, host, method or CSRF bypass.

type Response = { status: number; headers: http.IncomingHttpHeaders; body: string };

function request(port: number, path: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Response> {
  const { method = 'GET', headers = {}, body } = options;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function fixture(t: { after: (fn: () => Promise<void>) => void }) {
  const csrf = 'health-cors-token';
  const app = Fastify({ logger: false });
  const listener = { kind: 'local' as const, port: 0, publicOrigin: '', owner: '' };
  guard(app, { listener, csrf });
  app.get('/api/health', async () => ({ ok: true, name: 'Papilot', version: 'test' }));
  app.get('/api/state', async () => ({ ok: true }));
  app.post('/api/echo', async req => ({ body: req.body }));
  await app.listen({ host: '127.0.0.1', port: 0 });
  const port = (app.server.address() as { port: number }).port;
  listener.port = port;
  t.after(async () => { await app.close(); });
  const localHost = `127.0.0.1:${port}`;
  return {
    port,
    csrf,
    localHost,
    get: (path: string, headers: Record<string, string>) => request(port, path, { headers }),
    send: (method: string, path: string, headers: Record<string, string>, body?: string) => request(port, path, { method, headers, body }),
  };
}

test('the Android launcher origin may read /api/health', async t => {
  const f = await fixture(t);
  const response = await f.get('/api/health', { host: f.localHost, origin: 'https://localhost' });
  assert.equal(response.status, 200);
  assert.equal(response.headers['access-control-allow-origin'], 'https://localhost');
  assert.match(String(response.headers.vary), /Origin/);
  assert.equal(JSON.parse(response.body).name, 'Papilot');
});

test('no other origin may read /api/health', async t => {
  const f = await fixture(t);
  for (const origin of ['https://evil.example', 'http://192.0.2.10:7275', 'null', 'https://localhost.evil.example']) {
    const response = await f.get('/api/health', { host: f.localHost, origin });
    assert.equal(response.status, 403, origin);
    assert.equal(response.headers['access-control-allow-origin'], undefined, origin);
  }
  // Without an Origin header at all the health read stays a plain same-origin call.
  const sameOrigin = await f.get('/api/health', { host: f.localHost });
  assert.equal(sameOrigin.status, 200);
  assert.equal(sameOrigin.headers['access-control-allow-origin'], undefined);
});

test('the launcher origin unlocks nothing but /api/health', async t => {
  const f = await fixture(t);
  const response = await f.get('/api/state', { host: f.localHost, origin: 'https://localhost' });
  assert.equal(response.status, 403);
  assert.equal(response.headers['access-control-allow-origin'], undefined);
  // A POST to health is not the probe either.
  const posted = await f.send('POST', '/api/health', { host: f.localHost, origin: 'https://localhost' });
  assert.equal(posted.status, 403);
  assert.equal(posted.headers['access-control-allow-origin'], undefined);
});

test('the probe does not skip the Host check', async t => {
  const f = await fixture(t);
  const response = await f.get('/api/health', { host: 'papilot.evil.example', origin: 'https://localhost' });
  assert.equal(response.status, 403);
  assert.equal(response.headers['access-control-allow-origin'], undefined);
});

test('CSRF is unchanged for every cross-origin caller', async t => {
  const f = await fixture(t);
  const headers = { host: f.localHost, 'content-type': 'application/json' };
  const rejected = await f.send('POST', '/api/echo', { ...headers, origin: `http://${f.localHost}`, 'x-papilot-token': 'nope' }, '{}');
  assert.equal(rejected.status, 403);
  const accepted = await f.send('POST', '/api/echo', { ...headers, origin: `http://${f.localHost}`, 'x-papilot-token': f.csrf }, '{}');
  assert.equal(accepted.status, 200);
  // The launcher origin is not a browser page origin, so it cannot mutate either.
  const launcher = await f.send('POST', '/api/echo', { ...headers, origin: 'https://localhost', 'x-papilot-token': f.csrf }, '{}');
  assert.equal(launcher.status, 403);
});

// The launcher probes the server over the LAN listener, which is the address a
// self-hosted phone actually uses (plain http on the local network).
async function lanFixture(t: { after: (fn: () => Promise<void>) => void }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-health-cors-lan-'));
  const csrf = 'lan-health-cors-token';
  const app = Fastify({ logger: false });
  const listener = { kind: 'local' as const, port: 0, publicOrigin: '', owner: '' };
  guard(app, { listener, csrf });
  app.get('/api/health', async () => ({ ok: true, name: 'Papilot', version: 'test' }));
  const lan = new LanAccess(dataDir, () => listener.port);
  registerLanRoutes(app, lan, () => listener.port);
  await app.listen({ host: '127.0.0.1', port: 0 });
  listener.port = (app.server.address() as { port: number }).port;
  t.after(async () => { await lan.close(); await app.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });

  const local = (route: string, body?: unknown) => fetch(`http://127.0.0.1:${listener.port}${route}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Papilot-Token': csrf },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  // A user picks the port; 0 is not a choice, so find one that is free first.
  const probe = http.createServer();
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
  const lanPort = (probe.address() as { port: number }).port;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  await local('/api/lan', { port: lanPort });
  const enabled = await local('/api/lan', { enabled: true });
  assert.equal(enabled.status, 200);
  return { lanPort, localHost: `localhost:${lanPort}` };
}

test('the launcher origin can read health over the LAN listener', async t => {
  const f = await lanFixture(t);
  const response = await request(f.lanPort, '/api/health', { headers: { host: f.localHost, origin: 'https://localhost' } });
  assert.equal(response.status, 200);
  assert.equal(response.headers['access-control-allow-origin'], 'https://localhost');
  assert.match(String(response.headers.vary), /Origin/);
  assert.equal(JSON.parse(response.body).name, 'Papilot');
});

test('the LAN listener gives nothing else to the launcher origin', async t => {
  const f = await lanFixture(t);
  // Another origin never reaches the launcher exemption.
  const other = await request(f.lanPort, '/api/health', { headers: { host: f.localHost, origin: 'https://evil.example' } });
  assert.equal(other.status, 403);
  assert.equal(other.headers['access-control-allow-origin'], undefined);
  // Any other path still needs the LAN pairing cookie and a same-origin caller.
  const pairing = await request(f.lanPort, '/api/state', { headers: { host: f.localHost, origin: 'https://localhost' } });
  assert.equal(pairing.status, 403);
  assert.equal(pairing.headers['access-control-allow-origin'], undefined);
});
