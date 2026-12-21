import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LightMyRequestResponse } from 'fastify';
import type { Codex } from '../src/server/codex.ts';
import type { ReviewClient } from '../src/server/review.ts';
import { RemoteSessionStore } from '../src/server/remote-session-store.ts';
import { isPublicTunnelRoute } from '../src/server/access.ts';

// The endpoint is what the public internet reaches, so a token is only worth
// anything if the route itself checks it: these tests inject HTTP requests
// rather than calling the service, which the other remote MCP tests do.
// The server resolves its data directory when it loads, so point that at a
// throwaway folder before importing it; the sessions below must never land in
// the author's own `.papilot` directory.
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

async function fixture() {
  assert.equal(DATA, data, 'the server must serve this test’s own data directory');
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-remote-mcp-dist-'));
  fs.writeFileSync(path.join(dist, 'index.html'), '<html>app</html>');
  const store = new Store(':memory:');
  for (const id of ['thesis', 'grant']) store.saveProject({ id, name: id, path: `/unused/${id}`, createdAt: 1 });
  store.savePreference('mcp-remote-enabled', true);
  const review: ReviewClient = { url: 'http://127.0.0.1:9', token: 'review-token', get: async () => ({}) as any, post: async () => ({}) as any };
  const workspace = new Workspace(store, new FakeAgent() as unknown as Codex, async () => review, {});
  const app = await buildApp({
    store, workspace, manuscripts: new Manuscripts(), csrf: 'local-csrf', serialGit: gitQueue(), dist, version: '9.9.9',
    listener: { kind: 'local' as const, port: 7274, publicOrigin: 'http://127.0.0.1:7274', owner: 'owner@example' },
  });
  const sessions = new RemoteSessionStore(DATA), post = (token: string | null, payload: Record<string, unknown> | string, extra: Record<string, string> = {}): Promise<LightMyRequestResponse> => app.inject({
    method: 'POST', url: '/mcp', payload,
    headers: token === null ? { ...LOCAL, ...extra } : { ...LOCAL, ...extra, authorization: `Bearer ${token}` },
  });
  return { app, sessions, post };
}

test('the endpoint refuses requests without a live token', async t => {
  const { app, sessions, post } = await fixture();
  t.after(() => app.close());
  // herdr-mcp pattern: loopback on this computer is open, but a forwarded
  // (LAN/Connect) request without OAuth authorization is refused.
  assert.equal((await post(null, ping)).statusCode, 200, 'loopback_open on this computer');
  const anonymous = await post(null, ping, { 'x-papilot-lan-proxy': '1' });
  assert.equal(anonymous.statusCode, 401);
  assert.match(String(anonymous.headers['www-authenticate']), /resource_metadata=/);
  assert.equal((await post('not-a-token', ping)).statusCode, 401);
  assert.equal((await post(sessions.create({ projectId: 'thesis', ttlMs: -1 }).token, ping)).statusCode, 401);
  const live = sessions.create({ projectId: 'thesis' });
  const accepted = await post(live.token, ping);
  assert.equal(accepted.statusCode, 200);
  assert.deepEqual(accepted.json(), { jsonrpc: '2.0', id: 1, result: {} });
});

test('a token revoked while the server runs stops working on the next request', async t => {
  const { app, sessions, post } = await fixture();
  t.after(() => app.close());
  const live = sessions.create({ projectId: 'thesis' });
  assert.equal((await post(live.token, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).statusCode, 200);
  // `papilot mcp revoke` rewrites the session file from another process.
  assert.equal(new RemoteSessionStore(DATA).revoke(live.session.id), true);
  assert.equal((await post(live.token, { jsonrpc: '2.0', id: 3, method: 'tools/list' })).statusCode, 401);
});

test('an authorized session reaches its own paper and nothing else', async t => {
  const { app, sessions, post } = await fixture();
  t.after(() => app.close());
  const token = sessions.create({ projectId: 'thesis' }).token;
  const call = (name: string, args: Record<string, unknown>) => post(token, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name, arguments: args } });
  const listed = (await call('project_list', {})).json().result;
  assert.equal(listed.isError, false);
  assert.deepEqual(JSON.parse(listed.content[0].text).map((paper: { id: string }) => paper.id), ['thesis']);
  const other = (await call('compile', { projectId: 'grant' })).json().result;
  assert.equal(other.isError, true);
  assert.match(other.content[0].text, /limited to project thesis/);
});

test('an anonymous caller cannot make the endpoint buffer a body', async t => {
  const { app, sessions, post } = await fixture();
  t.after(() => app.close());
  const oversized = JSON.stringify({ ...ping, params: { pad: 'x'.repeat(17 * 1024 * 1024) } });
  assert.equal((await post(null, oversized, { 'x-papilot-lan-proxy': '1' })).statusCode, 401, 'authorization is checked before the payload is parsed');
  assert.equal((await post(sessions.create({ projectId: 'thesis' }).token, oversized)).statusCode, 413, 'a body that large is refused even with a token');
});

// A remote MCP client sends its bearer token, not a Connect browser session, so
// the tunnel must keep serving this route without a cookie.
test('the Connect tunnel keeps POST /mcp reachable without a cookie', () => {
  assert.equal(isPublicTunnelRoute('POST', '/mcp'), true);
  assert.equal(isPublicTunnelRoute('GET', '/mcp'), true);
  assert.equal(isPublicTunnelRoute('GET', '/mcp-oauth/authorize'), true);
  assert.equal(isPublicTunnelRoute('POST', '/mcp-oauth/token'), true);
  assert.equal(isPublicTunnelRoute('POST', '/api/tasks'), false);
});
