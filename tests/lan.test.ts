import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import Fastify from 'fastify';
import { LanAccess, isLanAddress, registerLanRoutes } from '../src/server/lan.ts';
import { guard } from '../src/server/access.ts';

// A stand-in main server behind the real guard: loopback Host/Origin checks
// and CSRF behave exactly as in production.
async function fixture(t: { after: (fn: () => Promise<void>) => void }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-lan-'));
  const csrf = 'test-csrf';
  const app = Fastify({ logger: false });
  const listener = { kind: 'local' as const, port: 0, publicOrigin: '', owner: '' };
  guard(app, { listener, csrf });
  app.setErrorHandler((error, _request, reply) => reply.code((error as { statusCode?: number }).statusCode || 400).send({ error: (error as Error).message }));
  app.get('/', async () => '<html>workspace</html>');
  app.get('/api/health', async () => ({ ok: true, name: 'Papilot' }));
  app.get('/api/state', async request => ({ host: request.headers.host, cookie: request.headers.cookie || null }));
  app.post('/api/echo', async request => ({ body: request.body }));
  app.get('/api/live', async (_request, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream' });
    reply.raw.write('data: live\\n\\n');
  });
  app.get('/api/events', async (_request, reply) => {
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream' });
    reply.raw.write('data: one\n\n');
    reply.raw.end('data: two\n\n');
    return reply;
  });
  app.get('/api/pdf-range', async (request, reply) => {
    const body = Buffer.from('%PDF-1.4-payload');
    reply.header('Accept-Ranges', 'bytes').header('ETag', '"pdf-range-fixture-v1"');
    if (request.headers.range === 'bytes=0-3') {
      return reply.code(206).type('application/pdf').header('Content-Range', 'bytes 0-3/16').send(body.subarray(0, 4));
    }
    return reply.type('application/pdf').send(body);
  });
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
  return { app, lan, listener, dataDir, local };
}

async function enableWithFreePort(f: Awaited<ReturnType<typeof fixture>>) {
  // Port 0 is not a user choice; pick a free port first, then enable.
  const probe = http.createServer();
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  await f.local('/api/lan', { port });
  const response = await f.local('/api/lan', { enabled: true });
  assert.equal(response.status, 200);
  const status = await response.json() as any;
  assert.equal(status.listening, true);
  assert.match(status.pairingCode, /^\d{6}$/);
  return status;
}

test('LAN access is off by default and refuses connections until enabled', async t => {
  const f = await fixture(t);
  const status = await (await f.local('/api/lan')).json() as any;
  assert.equal(status.enabled, false);
  assert.equal(status.listening, false);
  assert.equal(status.port, 7275);
  assert.ok(status.addresses.every((address: string) => address.startsWith('http://') && address.endsWith(`:${status.port}`)), 'every listed LAN address includes the explicit port');
  await assert.rejects(fetch(`http://127.0.0.1:${status.port}/api/health`));
  // The local workspace is unaffected.
  assert.equal((await fetch(`http://127.0.0.1:${f.listener.port}/api/health`)).status, 200);
});

test('unauthorized LAN requests get the pairing page, 401 for APIs, and health stays open', async t => {
  const f = await fixture(t);
  const status = await enableWithFreePort(f);
  const base = `http://127.0.0.1:${status.port}`;
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Pair this device/);
  const api = await fetch(`${base}/api/state`);
  assert.equal(api.status, 401);
  assert.equal((await api.json() as any).lanAuthRequired, true);
  assert.equal((await fetch(`${base}/api/echo`, { method: 'POST', body: '{}' })).status, 401);
  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 200);
  assert.equal((await health.json() as any).ok, true);
  // LAN settings are never reachable through the proxy, paired or not.
  assert.equal((await fetch(`${base}/api/lan`)).status, 403);
  assert.equal((await fetch(`${base}/api/%6can`)).status, 403);
});

test('pairing with the code grants page and API access; the code is one-time', async t => {
  const f = await fixture(t);
  const status = await enableWithFreePort(f);
  const base = `http://127.0.0.1:${status.port}`;
  const wrong = await fetch(`${base}/api/lan/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: status.pairingCode === '000000' ? '111111' : '000000' }) });
  assert.equal(wrong.status, 401);
  const paired = await fetch(`${base}/api/lan/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0 (iPhone)' }, body: JSON.stringify({ code: status.pairingCode }) });
  assert.equal(paired.status, 200);
  const cookie = paired.headers.get('set-cookie') || '';
  assert.match(cookie, /papilot_lan_session=plan_/);
  assert.match(cookie, /HttpOnly/);
  const session = cookie.split(';')[0];
  // Reusing the consumed code fails.
  const reuse = await fetch(`${base}/api/lan/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: status.pairingCode }) });
  assert.equal(reuse.status, 401);
  const foreign = await fetch(`${base}/api/state`, { headers: { Cookie: session, Origin: 'https://example.invalid' } });
  assert.equal(foreign.status, 403);
  const page = await fetch(`${base}/`, { headers: { Cookie: session } });
  assert.match(await page.text(), /workspace/);
  const state = await (await fetch(`${base}/api/state`, { headers: { Cookie: session, 'X-Forwarded-For': '203.0.113.9', 'Cf-Ray': 'x' } })).json() as any;
  assert.equal(state.host, `127.0.0.1:${f.listener.port}`);
  assert.equal(state.cookie, null); // the LAN session cookie is not forwarded
  // Mutations still need the workspace CSRF token, exactly as locally.
  const noCsrf = await fetch(`${base}/api/echo`, { method: 'POST', headers: { Cookie: session, 'Content-Type': 'application/json', Origin: base }, body: '{"a":1}' });
  assert.equal(noCsrf.status, 403);
  const echo = await fetch(`${base}/api/echo`, { method: 'POST', headers: { Cookie: session, 'Content-Type': 'application/json', Origin: base, 'X-Papilot-Token': 'test-csrf' }, body: '{"a":1}' });
  assert.equal(echo.status, 200);
  // SSE streams through the proxy.
  const events = await fetch(`${base}/api/events`, { headers: { Cookie: session } });
  assert.match(await events.text(), /data: two/);
  // A paired device still cannot change LAN settings.
  assert.equal((await fetch(`${base}/api/lan`, { headers: { Cookie: session } })).status, 403);
  const after = await (await f.local('/api/lan')).json() as any;
  assert.equal(after.devices.length, 1);
  assert.equal(after.devices[0].name, 'iPhone');
  assert.equal(after.pairingCode, null);
});

test('repeated wrong codes are rate limited', async t => {
  const f = await fixture(t);
  const status = await enableWithFreePort(f);
  const base = `http://127.0.0.1:${status.port}`;
  const wrongCode = status.pairingCode === '000000' ? '111111' : '000000';
  let last = 0;
  for (let attempt = 0; attempt < 5; attempt++) {
    last = (await fetch(`${base}/api/lan/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: wrongCode }) })).status;
  }
  assert.equal(last, 429);
  // Even the right code is refused while locked out.
  const locked = await fetch(`${base}/api/lan/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: status.pairingCode }) });
  assert.equal(locked.status, 429);
  // Regenerating invalidates the old code but must not clear the lockout:
  // a fresh code is not a fresh guessing budget.
  const regenerated = await (await f.local('/api/lan/pairing-code', {})).json() as any;
  assert.match(regenerated.pairingCode, /^\d{6}$/);
  const stillLocked = await fetch(`${base}/api/lan/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: regenerated.pairingCode }) });
  assert.equal(stillLocked.status, 429);
});

function pairFrom(localAddress: string, port: number, code: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { host: '127.0.0.1', port, path: '/api/lan/pair', method: 'POST', localAddress, headers: { 'Content-Type': 'application/json' } },
      response => { response.resume(); response.on('end', () => resolve(response.statusCode || 0)); },
    );
    request.on('error', reject);
    request.end(JSON.stringify({ code }));
  });
}

test('pairing failures also count toward a global lockout across addresses', async t => {
  const f = await fixture(t);
  const status = await enableWithFreePort(f);
  const wrongCode = status.pairingCode === '000000' ? '111111' : '000000';
  // Five failures from each of two source addresses: neither rotation nor a
  // regenerated code resets the shared budget.
  for (const source of ['127.0.0.2', '127.0.0.3']) {
    for (let attempt = 0; attempt < 5; attempt++) await pairFrom(source, status.port, wrongCode);
  }
  const regenerated = await (await f.local('/api/lan/pairing-code', {})).json() as any;
  // A third, never-seen address with the correct new code is still locked out.
  assert.equal(await pairFrom('127.0.0.4', status.port, regenerated.pairingCode), 429);
});

test('only private, CGNAT and link-local addresses are listed', () => {
  for (const address of ['192.168.1.20', '10.0.0.5', '172.16.0.1', '172.31.255.254', '100.64.0.2', '100.127.0.1', '169.254.10.1']) {
    assert.equal(isLanAddress(address), true, address);
  }
  for (const address of ['8.8.8.8', '203.0.113.9', '172.32.0.1', '172.15.0.1', '100.128.0.1', '100.63.0.1', '127.0.0.1', '0.0.0.0', '192.169.1.1', 'not-an-address', '192.168.1', '192.168.1.999']) {
    assert.equal(isLanAddress(address), false, address);
  }
});

test('revoking a device ends its access; turning LAN off refuses connections', async t => {
  const f = await fixture(t);
  const status = await enableWithFreePort(f);
  const base = `http://127.0.0.1:${status.port}`;
  const paired = await fetch(`${base}/api/lan/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: status.pairingCode }) });
  const session = (paired.headers.get('set-cookie') || '').split(';')[0];
  assert.equal((await fetch(`${base}/api/state`, { headers: { Cookie: session } })).status, 200);
  const devices = (await (await f.local('/api/lan')).json() as any).devices;
  await f.local('/api/lan/devices/revoke', { id: devices[0].id });
  assert.equal((await fetch(`${base}/api/state`, { headers: { Cookie: session } })).status, 401);
  await f.local('/api/lan', { enabled: false });
  await assert.rejects(fetch(`${base}/api/health`));
  // Local access keeps working throughout.
  assert.equal((await fetch(`http://127.0.0.1:${f.listener.port}/api/state`)).status, 200);
});

test('port changes restart the listener and persist with the enabled state', async t => {
  const f = await fixture(t);
  const status = await enableWithFreePort(f);
  const probe = http.createServer();
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
  const nextPort = (probe.address() as { port: number }).port;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  const moved = await (await f.local('/api/lan', { port: nextPort })).json() as any;
  assert.equal(moved.port, nextPort);
  assert.equal(moved.listening, true);
  await assert.rejects(fetch(`http://127.0.0.1:${status.port}/api/health`));
  assert.equal((await fetch(`http://127.0.0.1:${nextPort}/api/health`)).status, 200);
  const saved = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'lan.json'), 'utf8'));
  assert.equal(saved.enabled, true);
  assert.equal(saved.port, nextPort);
  // Windows exposes a read-only flag, not Unix owner/group permission bits.
  const file = path.join(f.dataDir, 'lan.json');
  if (process.platform === 'win32') fs.accessSync(file, fs.constants.R_OK | fs.constants.W_OK);
  else assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  // A fresh instance restores the enabled listener on boot.
  await f.lan.close();
  const restored = new LanAccess(f.dataDir, () => f.listener.port);
  t.after(() => restored.close());
  await restored.startOnBoot();
  assert.equal(restored.status().listening, true);
  assert.equal((await fetch(`http://127.0.0.1:${nextPort}/api/health`)).status, 200);
});


test('a LAN port conflict is reported explicitly and keeps the current listener', async t => {
  const f = await fixture(t);
  const status = await enableWithFreePort(f);
  const blocker = http.createServer();
  await new Promise<void>(resolve => blocker.listen(0, '0.0.0.0', resolve));
  const busyPort = (blocker.address() as { port: number }).port;
  try {
    const response = await f.local('/api/lan', { port: busyPort });
    assert.equal(response.status, 409);
    const body = await response.json() as any;
    assert.match(body.error, /Could not listen on port/);
    const after = await (await f.local('/api/lan')).json() as any;
    assert.equal(after.port, status.port, 'the port is not silently changed');
    assert.equal(after.listening, true, 'the previous listener stays reachable');
    assert.equal((await fetch(`http://127.0.0.1:${status.port}/api/health`)).status, 200);
    const saved = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'lan.json'), 'utf8'));
    assert.equal(saved.port, status.port);
  } finally {
    await new Promise<void>(resolve => blocker.close(() => resolve()));
  }
});

test('a ranged PDF keeps its 206/Content-Range/ETag through the LAN proxy', async t => {
  const f = await fixture(t);
  const status = await enableWithFreePort(f);
  const base = `http://127.0.0.1:${status.port}`;
  const paired = await fetch(`${base}/api/lan/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: status.pairingCode }) });
  const session = (paired.headers.get('set-cookie') || '').split(';')[0];
  // Capture the ETag from a full response first, then verify the same version
  // reaches the client on a 206 slice through the LAN proxy.
  const full = await fetch(`${base}/api/pdf-range`, { headers: { Cookie: session } });
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  const etag = full.headers.get('etag');
  assert.ok(etag, 'the full PDF response carries an ETag');
  assert.equal(await full.text(), '%PDF-1.4-payload');
  // HTTP Range reaches the server and the 206 slice with its ETag survives the way back.
  const ranged = await fetch(`${base}/api/pdf-range`, { headers: { Cookie: session, Range: 'bytes=0-3' } });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get('content-range'), 'bytes 0-3/16');
  assert.equal(ranged.headers.get('accept-ranges'), 'bytes');
  assert.equal(ranged.headers.get('etag'), etag, 'the same ETag survives the ranged response through the LAN proxy');
  assert.equal(await ranged.text(), '%PDF');
});

test('LAN settings require a local request and CSRF', async t => {
  const f = await fixture(t);
  // A Tailscale-style forwarded request is not local.
  const forwarded = await fetch(`http://127.0.0.1:${f.listener.port}/api/lan`, { headers: { 'X-Forwarded-For': '100.64.0.2' } });
  assert.equal(forwarded.status, 403);
  const noCsrf = await fetch(`http://127.0.0.1:${f.listener.port}/api/lan`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"enabled":true}' });
  assert.equal(noCsrf.status, 403);
  const status = await (await f.local('/api/lan')).json() as any;
  assert.equal(status.enabled, false);
  assert.ok(Array.isArray(status.addresses));
});

test('LAN shutdown waits for a pending listener and clears its pairing code', async t => {
  const f = await fixture(t);
  const { port } = await enableWithFreePort(f);
  await f.lan.setEnabled(false);
  const [, stopped] = await Promise.all([f.lan.setEnabled(true), f.lan.setEnabled(false)]);
  assert.equal(stopped.enabled, false);
  assert.equal(stopped.listening, false);
  assert.equal(stopped.pairingCode, null);
  await assert.rejects(fetch(`http://127.0.0.1:${port}/api/health`));
});

test('revoking a device closes its active event stream', async t => {
  const f = await fixture(t);
  const { port, pairingCode } = await enableWithFreePort(f);
  const base = `http://127.0.0.1:${port}`;
  const paired = await fetch(base + '/api/lan/pair', { method: 'POST', body: JSON.stringify({code: pairingCode}) });
  const cookie = paired.headers.get('set-cookie')!.split(';')[0];
  await paired.text();
  const stream = await fetch(base + '/api/live', { headers: { cookie }, signal: AbortSignal.timeout(5000) });
  const reader = stream.body!.getReader();
  assert.equal((await reader.read()).done, false);
  f.lan.revokeDevice(f.lan.status().devices[0].id);
  await assert.rejects(reader.read(), /terminated|socket/i);
});

test('a pairing request rechecks the budget after waiting for its body', async t => {
  const f = await fixture(t);
  const status = await enableWithFreePort(f);
  const request = new http.IncomingMessage(new (await import('node:net')).Socket());
  const response = new http.ServerResponse(request);
  const pending = (f.lan as any).pair(request, response);
  (f.lan as any).globalFailures = { count: 0, lockedUntilMs: Date.now() + 10000 };
  request.emit('data', Buffer.from(JSON.stringify({code: status.pairingCode})));
  request.emit('end');
  await pending;
  assert.equal(response.statusCode, 429);
  assert.equal(f.lan.status().devices.length, 0);
  request.destroy();
});

test('LAN pairing codes and device sessions expire at their deadlines', async t => {
  const f = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { port, pairingCode } = await enableWithFreePort(f);
  const base = `http://127.0.0.1:${port}`;
  const pair = (code: string | null) => fetch(base + '/api/lan/pair', { method: 'POST', body: JSON.stringify({ code }) });
  now += 10 * 60_000;
  assert.equal((await pair(pairingCode)).status, 401);
  assert.equal(f.lan.status().pairingCode, null);
  const paired = await pair(f.lan.regeneratePairingCode().pairingCode);
  assert.equal(paired.status, 200);
  const cookie = paired.headers.get('set-cookie')!.split(';')[0];
  const state = () => fetch(base + '/api/state', { headers: { cookie } });
  now += 90 * 86_400_000 - 1;
  assert.equal((await state()).status, 200);
  now++;
  assert.equal((await state()).status, 401);
  assert.equal(f.lan.status().devices.length, 0);
});

test('LAN checks WebSocket origin before forwarding and disconnects revoked devices', async t => {
  const f = await fixture(t);
  const { port, pairingCode } = await enableWithFreePort(f);
  const base = `http://127.0.0.1:${port}`;
  const paired = await fetch(base + '/api/lan/pair', { method: 'POST', body: JSON.stringify({ code: pairingCode }) });
  const cookie = paired.headers.get('set-cookie')!.split(';')[0];
  const server = new WebSocketServer({ server: f.app.server });
  t.after(() => { server.close(); });
  const connect = (origin: string) => new WebSocket(`ws://127.0.0.1:${port}/live`, { origin, headers: { cookie } });
  await assert.rejects(once(connect('https://foreign.invalid'), 'open'), /401/);
  const accepted = once(server, 'connection');
  const client = connect(base);
  await once(client, 'open', { signal: AbortSignal.timeout(5000) });
  const [, request] = await accepted;
  assert.equal(request.headers.origin, `http://127.0.0.1:${f.listener.port}`);
  assert.ok(!request.headers.cookie);
  const closed = once(client, 'close', { signal: AbortSignal.timeout(5000) });
  f.lan.revokeDevice(f.lan.status().devices[0].id);
  await closed;
  await assert.rejects(once(connect(base), 'open'), /401/);
});
