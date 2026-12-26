import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LightMyRequestResponse } from 'fastify';
import type { Codex } from '../src/server/codex.ts';
import type { ReviewClient } from '../src/server/review.ts';
import { StaticMcpBearerStore } from '../src/server/remote-session-store.ts';
import { guard, isPublicTunnelRoute } from '../src/server/access.ts';

// OAuth lives at the Cloudflare Edge (herdr-mcp pattern). The local /mcp
// endpoint recognizes only true-loopback loopback_open and the one static
// bearer, both bounded by the configured workspace roots. These tests inject
// HTTP requests rather than calling the service.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-remote-mcp-http-'));
process.env.PAPILOT_DATA = data;
const { buildApp, gitQueue } = await import('../src/server/app.ts');
const { Store } = await import('../src/server/store.ts');
const { Workspace } = await import('../src/server/workspace.ts');
const { Manuscripts } = await import('../src/server/manuscript.ts');
const { DATA } = await import('../src/server/paths.ts');

const LOCAL = { host: '127.0.0.1:7274', 'content-type': 'application/json' };
const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
class FakeAgent extends EventEmitter { ready = false; async request() { return {}; } respond() {} reject() {} close() {} }

async function fixture(remoteEnabled = true) {
  assert.equal(DATA, data, 'the server must serve this test’s own data directory');
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-remote-mcp-dist-'));
  fs.writeFileSync(path.join(dist, 'index.html'), '<html>app</html>');
  const store = new Store(':memory:');
  for (const id of ['thesis', 'grant']) {
    const paper = fs.mkdtempSync(path.join(os.tmpdir(), `papilot-${id}-`));
    store.saveProject({ id, name: id, path: paper, createdAt: 1 });
  }
  store.savePreference('mcp-remote-enabled', remoteEnabled);
  store.savePreference('mcp-workspace-roots', ['thesis']);
  const review: ReviewClient = { url: 'http://127.0.0.1:9', token: 'review-token', get: async () => ({}) as any, post: async () => ({}) as any };
  const workspace = new Workspace(store, new FakeAgent() as unknown as Codex, async () => review, {});
  const app = await buildApp({
    store, workspace, manuscripts: new Manuscripts(), csrf: 'local-csrf', serialGit: gitQueue(), dist, version: '9.9.9',
    listener: { kind: 'local' as const, port: 7274, publicOrigin: 'http://127.0.0.1:7274', owner: 'owner@example' },
  });
  const post = (token: string | null, payload: Record<string, unknown> | string, extra: Record<string, string> = {}): Promise<LightMyRequestResponse> => app.inject({
    method: 'POST', url: '/mcp', payload,
    headers: token === null ? { ...LOCAL, ...extra } : { ...LOCAL, ...extra, authorization: `Bearer ${token}` },
  });
  const call = (token: string | null, name: string, args: Record<string, unknown>, extra: Record<string, string> = {}) =>
    post(token, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name, arguments: args } }, extra);
  return { app, store, post, call };
}

test('loopback_open and the static bearer work only on this computer, bounded by workspace roots', async t => {
  const { app, post, call } = await fixture();
  t.after(() => app.close());
  const bearer = new StaticMcpBearerStore(DATA);
  const secret = bearer.rotate();
  assert.equal((await post(null, ping)).statusCode, 200, 'loopback_open on this computer');
  assert.equal((await post(secret, ping)).statusCode, 200, 'static bearer on this computer');
  assert.equal((await post('not-the-secret', ping)).statusCode, 401);
  // Forwarded requests (LAN/Connect markers) get neither path, and the
  // static bearer is never honored from the public internet.
  for (const marker of [{ 'x-papilot-lan-proxy': '1' }, { 'x-forwarded-for': '203.0.113.9' }] as Record<string, string>[]) {
    // The LAN marker reaches the endpoint and gets 401; x-forwarded-for is
    // refused even earlier by the access guard (403). Either way: refused.
    assert.ok([401, 403].includes((await post(null, ping, marker)).statusCode), 'forwarded loopback_open refused');
    assert.ok([401, 403].includes((await post(secret, ping, marker)).statusCode), 'forwarded static bearer refused');
  }
  // Both local paths see only the workspace-root paper.
  for (const token of [null, secret]) {
    const listed = (await call(token, 'project_list', {})).json().result;
    assert.equal(listed.isError, false);
    assert.deepEqual(JSON.parse(listed.content[0].text).map((paper: { id: string }) => paper.id), ['thesis']);
    const other = (await call(token, 'compile', { projectId: 'grant' })).json().result;
    assert.equal(other.isError, true);
    assert.match(other.content[0].text, /limited to the configured workspace roots/);
  }
  // Revoking the bearer in another process applies on the next request.
  assert.equal(new StaticMcpBearerStore(DATA).revoke(), true);
  assert.equal((await post(secret, ping)).statusCode, 401);
});

test('remote off refuses everything, and no local OAuth routes exist', async t => {
  const { app, post } = await fixture(false);
  t.after(() => app.close());
  const secret = new StaticMcpBearerStore(DATA).rotate();
  assert.equal((await post(null, ping)).statusCode, 403);
  assert.equal((await post(secret, ping)).statusCode, 403);
  assert.equal((await app.inject({ url: '/mcp', headers: LOCAL })).statusCode, 403);
  for (const url of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server', '/mcp-oauth/authorize']) {
    const response = await app.inject({ url, headers: LOCAL });
    // Unknown paths may fall through to the app shell; what matters is that
    // no OAuth handler answers: no metadata, no approval page.
    assert.ok(!response.body.includes('authorization_servers'), `${url} serves no OAuth metadata`);
    assert.ok(!response.body.includes('Approve this connector'), `${url} serves no approval page`);
  }
  const tokenResponse = await app.inject({ method: 'POST', url: '/mcp-oauth/token', headers: LOCAL, payload: {} as never });
  assert.ok(!tokenResponse.body.includes('access_token'), 'no local token endpoint issues tokens');
  new StaticMcpBearerStore(DATA).revoke();
});

test('an anonymous forwarded caller cannot make the endpoint buffer a body', async t => {
  const { app, post } = await fixture();
  t.after(() => app.close());
  const oversized = JSON.stringify({ ...ping, params: { pad: 'x'.repeat(17 * 1024 * 1024) } });
  assert.equal((await post(null, oversized, { 'x-papilot-lan-proxy': '1' })).statusCode, 401, 'authorization is checked before the payload is parsed');
  assert.equal((await post(null, oversized)).statusCode, 413, 'a body that large is refused even on loopback');
});

// Outside connectors use OAuth at the Edge, never the Connect tunnel; the
// tunnel keeps only /mcp reachable so the endpoint itself can refuse it.
test('the Connect tunnel exposes no OAuth routes', () => {
  assert.equal(isPublicTunnelRoute('POST', '/mcp'), true);
  assert.equal(isPublicTunnelRoute('GET', '/mcp'), true);
  assert.equal(isPublicTunnelRoute('GET', '/mcp-oauth/authorize'), false);
  assert.equal(isPublicTunnelRoute('POST', '/mcp-oauth/token'), false);
  assert.equal(isPublicTunnelRoute('GET', '/.well-known/oauth-protected-resource'), false);
  assert.equal(isPublicTunnelRoute('POST', '/api/tasks'), false);
});

test('all papers are reachable by default; an explicit subset restricts the session', async t => {
  const { app, store, call } = await fixture();
  t.after(() => app.close());
  const listedIds = async () => {
    const listed = (await call(null, 'project_list', {})).json().result;
    assert.equal(listed.isError, false);
    return JSON.parse(listed.content[0].text).map((paper: { id: string }) => paper.id);
  };
  // Nothing checked (unset, then the legacy empty list) reaches every paper.
  store.savePreference('mcp-workspace-roots', undefined);
  assert.deepEqual(await listedIds(), ['thesis', 'grant']);
  store.savePreference('mcp-workspace-roots', []);
  assert.deepEqual(await listedIds(), ['thesis', 'grant']);
  store.savePreference('mcp-workspace-roots', { all: true });
  assert.deepEqual(await listedIds(), ['thesis', 'grant']);
  // Checking a subset is the restriction.
  store.savePreference('mcp-workspace-roots', { all: false, ids: ['grant'] });
  assert.deepEqual(await listedIds(), ['grant']);
  const other = (await call(null, 'compile', { projectId: 'thesis' })).json().result;
  assert.equal(other.isError, true);
  // Reading a paper outside the subset is refused; inside it works.
  const inside = (await call(null, 'fs_list', { projectId: 'grant', path: '.' })).json().result;
  assert.equal(inside.isError, false);
});

test('PDF Range/ETag responses stay behind the access guard and stop when a LAN session or static bearer is revoked', async t => {
  const Fastify = (await import('fastify')).default;
  const fastifyStatic = (await import('@fastify/static')).default;
  const { PDF_SEND_OPTIONS } = await import('../src/server/pdf-send.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-pdf-range-'));
  const file = path.join(dir, 'paper.pdf');
  const bytes = Buffer.from('%PDF-1.4\n' + '0123456789abcdef'.repeat(40) + '\n%%EOF\n');
  fs.writeFileSync(file, bytes);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const listener = { kind: 'local' as const, port: 7274, publicOrigin: '', owner: '' };
  const app = Fastify({ logger: false });
  await app.register(fastifyStatic, { root: dir, serve: false });
  guard(app, { listener, csrf: 'local-csrf' });
  app.get('/paper.pdf', async (_request, reply) => reply.type('application/pdf').header('Cache-Control', 'private, max-age=31536000, immutable').sendFile('paper.pdf', dir, PDF_SEND_OPTIONS));
  t.after(() => app.close());
  // Local owner: the PDF answers with Range/ETag headers.
  const full = await app.inject({ url: '/paper.pdf', headers: { host: '127.0.0.1:7274' } });
  assert.equal(full.statusCode, 200);
  assert.ok(full.headers.etag, 'full PDF carries an ETag');
  assert.equal(full.headers['accept-ranges'], 'bytes');
  const range = await app.inject({ url: '/paper.pdf', headers: { host: '127.0.0.1:7274', range: 'bytes=0-7' } });
  assert.equal(range.statusCode, 206);
  assert.equal(range.headers['content-range'], `bytes 0-7/${bytes.length}`);
  assert.equal(range.headers.etag, full.headers.etag, '206 keeps the same version ETag');
  assert.equal(range.rawPayload.toString(), '%PDF-1.4');
  // Range edge cases: suffix, unsatisfiable/out-of-bounds, malformed and If-Range.
  const suffix = await app.inject({ url: '/paper.pdf', headers: { host: '127.0.0.1:7274', range: 'bytes=-8' } });
  assert.equal(suffix.statusCode, 206);
  assert.equal(suffix.headers['content-range'], `bytes ${bytes.length - 8}-${bytes.length - 1}/${bytes.length}`);
  assert.equal(suffix.headers.etag, full.headers.etag);
  assert.ok(suffix.rawPayload.equals(bytes.subarray(-8)));
  const outOfBounds = await app.inject({ url: '/paper.pdf', headers: { host: '127.0.0.1:7274', range: `bytes=${bytes.length}-${bytes.length + 10}` } });
  assert.equal(outOfBounds.statusCode, 416);
  assert.equal(outOfBounds.headers['content-range'], `bytes */${bytes.length}`);
  assert.ok(!outOfBounds.rawPayload.includes(Buffer.from('%PDF-')), '416 sends no PDF bytes');
  // @fastify/send treats a malformed bytes range as unsatisfiable, while an
  // unsupported range unit is ignored and returns the full PDF.
  const malformedBytes = await app.inject({ url: '/paper.pdf', headers: { host: '127.0.0.1:7274', range: 'bytes=abc' } });
  assert.equal(malformedBytes.statusCode, 416);
  assert.equal(malformedBytes.headers['content-range'], `bytes */${bytes.length}`);
  const unsupportedUnit = await app.inject({ url: '/paper.pdf', headers: { host: '127.0.0.1:7274', range: 'items=0-3' } });
  assert.equal(unsupportedUnit.statusCode, 200);
  assert.equal(unsupportedUnit.headers['content-range'], undefined);
  assert.ok(unsupportedUnit.rawPayload.equals(bytes));
  // If-Range keeps the 206 slice for the matching ETag and falls back to the
  // whole PDF for a stale validator.
  const ifRange = await app.inject({ url: '/paper.pdf', headers: { host: '127.0.0.1:7274', range: 'bytes=0-7', 'if-range': String(full.headers.etag) } });
  assert.equal(ifRange.statusCode, 206);
  assert.equal(ifRange.headers['content-range'], `bytes 0-7/${bytes.length}`);
  assert.equal(ifRange.headers.etag, full.headers.etag);
  assert.equal(ifRange.rawPayload.toString(), '%PDF-1.4');
  const staleIfRange = await app.inject({ url: '/paper.pdf', headers: { host: '127.0.0.1:7274', range: 'bytes=0-7', 'if-range': 'W/"stale"' } });
  assert.equal(staleIfRange.statusCode, 200);
  assert.equal(staleIfRange.headers['content-range'], undefined);
  assert.ok(staleIfRange.rawPayload.equals(bytes));
  // Same guard as every workspace route: a forwarded request is refused, so
  // the Range path cannot be used to reach a PDF that the normal route denies.
  assert.equal((await app.inject({ url: '/paper.pdf', headers: { host: '127.0.0.1:7274', 'x-forwarded-for': '203.0.113.9', range: 'bytes=0-7' } })).statusCode, 403);
  assert.equal((await app.inject({ url: '/paper.pdf', headers: { host: '127.0.0.1:7274', 'cf-connecting-ip': '203.0.113.9', range: 'bytes=0-7' } })).statusCode, 403);
  assert.equal((await app.inject({ url: '/paper.pdf', headers: { host: 'evil.example', range: 'bytes=0-7' } })).statusCode, 403);
  // Authorization runs before Range negotiation: denied callers get 403 even
  // for suffix, unsatisfiable, malformed and If-Range edge requests.
  for (const headers of [
    { host: '127.0.0.1:7274', 'x-forwarded-for': '203.0.113.9' },
    { host: '127.0.0.1:7274', 'cf-connecting-ip': '203.0.113.9' },
    { host: 'evil.example' },
  ]) {
    for (const range of ['bytes=-8', `bytes=${bytes.length}-${bytes.length + 10}`, 'bytes=abc', 'items=0-3']) {
      assert.equal((await app.inject({ url: '/paper.pdf', headers: { ...headers, range } })).statusCode, 403);
    }
  }

  // The static bearer still authenticates and stops authenticating when revoked.
  const { app: mcpApp, post } = await fixture();
  t.after(() => mcpApp.close());
  const bearer = new StaticMcpBearerStore(DATA);
  const secret = bearer.rotate();
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
  assert.equal((await post(secret, ping)).statusCode, 200);
  assert.equal(new StaticMcpBearerStore(DATA).revoke(), true);
  assert.equal((await post(secret, ping)).statusCode, 401);

  // A LAN-paired device keeps its PDF access until the device is revoked.
  const lanDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-pdf-lan-'));
  const lanApp = Fastify({ logger: false });
  await lanApp.register(fastifyStatic, { root: dir, serve: false });
  const lanListener = { kind: 'local' as const, port: 0, publicOrigin: '', owner: '' };
  guard(lanApp, { listener: lanListener, csrf: 'lan-csrf' });
  lanApp.get('/paper.pdf', async (_request, reply) => reply.type('application/pdf').header('Cache-Control', 'private, max-age=31536000, immutable').sendFile('paper.pdf', dir, PDF_SEND_OPTIONS));
  const { LanAccess, registerLanRoutes } = await import('../src/server/lan.ts');
  const lan = new LanAccess(lanDir, () => lanListener.port);
  registerLanRoutes(lanApp, lan, () => lanListener.port);
  await lanApp.listen({ host: '127.0.0.1', port: 0 });
  lanListener.port = (lanApp.server.address() as { port: number }).port;
  t.after(async () => { await lan.close(); await lanApp.close(); fs.rmSync(lanDir, { recursive: true, force: true }); });
  const lanJson = (route: string, body?: unknown) => fetch(`http://127.0.0.1:${lanListener.port}${route}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', 'x-papilot-token': 'lan-csrf' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const status = await (await lanJson('/api/lan', { enabled: true })).json() as any;
  const base = `http://127.0.0.1:${status.port}`;
  const paired = await fetch(`${base}/api/lan/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: status.pairingCode }) });
  const setCookie = paired.headers.get('set-cookie') || '';
  assert.match(setCookie, /papilot_lan_session=plan_/, 'the paired device received its cookie');
  const session = setCookie.split(';')[0];
  const pairedRange = await fetch(`${base}/paper.pdf`, { headers: { cookie: session, range: 'bytes=0-7' } });
  assert.equal(pairedRange.status, 206);
  assert.equal(pairedRange.headers.get('content-range'), `bytes 0-7/${bytes.length}`);
  assert.equal(pairedRange.headers.get('etag'), String(full.headers.etag), 'the LAN proxy preserves the ETag');
  const pairedSuffix = await fetch(`${base}/paper.pdf`, { headers: { cookie: session, range: 'bytes=-8' } });
  assert.equal(pairedSuffix.status, 206);
  assert.equal(pairedSuffix.headers.get('content-range'), `bytes ${bytes.length - 8}-${bytes.length - 1}/${bytes.length}`);
  assert.equal(pairedSuffix.headers.get('etag'), String(full.headers.etag));
  const devices = (await (await lanJson('/api/lan')).json() as any).devices;
  assert.equal(devices.length, 1);
  await lanJson('/api/lan/devices/revoke', { id: devices[0].id });
  // After revocation the same cookie can no longer range-read the PDF: the
  // LAN proxy answers with the pairing page instead of the 206 slice or a 416.
  const afterRevoke = await fetch(`${base}/paper.pdf`, { headers: { cookie: session, range: 'bytes=0-7' } });
  assert.equal(afterRevoke.status, 200);
  assert.equal(afterRevoke.headers.get('content-range'), null);
  assert.match(await afterRevoke.text(), /Pair this device/, 'revoking the device ends PDF Range access too');
  const afterRevokeOutOfBounds = await fetch(`${base}/paper.pdf`, { headers: { cookie: session, range: `bytes=${bytes.length}-${bytes.length + 10}` } });
  assert.equal(afterRevokeOutOfBounds.status, 200, 'revocation is checked before range negotiation');
  assert.equal(afterRevokeOutOfBounds.headers.get('content-range'), null);
  assert.match(await afterRevokeOutOfBounds.text(), /Pair this device/);
});
