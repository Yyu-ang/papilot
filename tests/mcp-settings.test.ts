import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Codex } from '../src/server/codex.ts';
import type { ReviewClient } from '../src/server/review.ts';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-mcp-settings-'));
process.env.PAPILOT_DATA = data;
const { buildApp, gitQueue } = await import('../src/server/app.ts');
const { Store } = await import('../src/server/store.ts');
const { Workspace } = await import('../src/server/workspace.ts');
const { Manuscripts } = await import('../src/server/manuscript.ts');

const LOCAL = { host: '127.0.0.1:7274', 'content-type': 'application/json' };
const OWNER = { ...LOCAL, origin: 'http://127.0.0.1:7274', 'x-papilot-token': 'local-csrf' };
class FakeAgent extends EventEmitter { ready = false; async request() { return {}; } respond() {} reject() {} close() {} }

async function fixture() {
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-mcp-settings-dist-'));
  fs.writeFileSync(path.join(dist, 'index.html'), '<html>app</html>');
  const store = new Store(':memory:');
  store.saveProject({ id: 'thesis', name: 'Thesis', path: '/unused/thesis', createdAt: 1 });
  const review: ReviewClient = { url: 'http://127.0.0.1:9', token: 'review-token', get: async () => ({}) as any, post: async () => ({}) as any };
  const workspace = new Workspace(store, new FakeAgent() as unknown as Codex, async () => review, {});
  const app = await buildApp({
    store, workspace, manuscripts: new Manuscripts(), csrf: 'local-csrf', serialGit: gitQueue(), dist, version: '9.9.9',
    listener: { kind: 'local' as const, port: 7274, publicOrigin: 'http://127.0.0.1:7274', owner: 'owner@example' },
  });
  const post = (url: string, payload: unknown, headers = OWNER) => app.inject({ method: 'POST', url, headers, payload: payload as never });
  const mcp = (token: string | null, payload: unknown) => app.inject({
    method: 'POST', url: '/mcp', payload: payload as never,
    headers: token === null ? LOCAL : { ...LOCAL, authorization: `Bearer ${token}` },
  });
  return { app, store, workspace, post, mcp };
}

test('local MCP defaults on, remote defaults off, and the switches are independent', async t => {
  const { app, workspace, post, mcp } = await fixture();
  t.after(() => app.close());
  const initial = (await app.inject({ url: '/api/mcp-settings', headers: LOCAL })).json();
  assert.equal(initial.localEnabled, true);
  assert.equal(initial.remoteEnabled, false);
  assert.deepEqual(initial.endpoints, ['http://127.0.0.1:7274/mcp']);
  assert.equal(workspace.localMcpEnabled(), true);

  const created = (await post('/api/mcp-settings/tokens', { projectId: 'thesis', label: 'ChatGPT' })).json();
  assert.ok(created.token, 'token shown once at creation');
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
  assert.equal((await mcp(created.token, ping)).statusCode, 403, 'remote off refuses even a valid token');

  await post('/api/mcp-settings', { remoteEnabled: true });
  assert.equal((await mcp(created.token, ping)).statusCode, 200);
  assert.equal(workspace.localMcpEnabled(), true, 'remote switch does not touch local');

  await post('/api/mcp-settings', { localEnabled: false });
  assert.equal(workspace.localMcpEnabled(), false);
  assert.equal((await mcp(created.token, ping)).statusCode, 200, 'local switch does not touch remote');
});

test('tokens are created, listed without secrets, and revoked', async t => {
  const { app, post, mcp } = await fixture();
  t.after(() => app.close());
  await post('/api/mcp-settings', { remoteEnabled: true });
  assert.equal((await post('/api/mcp-settings/tokens', { projectId: 'nope' })).statusCode, 400);

  const created = (await post('/api/mcp-settings/tokens', { projectId: 'thesis', label: 'Claude' })).json();
  const mine = created.sessions.find((session: { id: string }) => session.id === created.sessionId);
  assert.equal(mine.label, 'Claude');
  assert.equal(mine.projectName, 'Thesis');
  assert.ok(!JSON.stringify(created.sessions).includes(created.token), 'listing never repeats the token');

  const tools = (await mcp(created.token, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
  assert.ok(tools.result.tools.some((tool: { name: string }) => tool.name === 'source_read'));

  const revoked = (await post('/api/mcp-settings/tokens/revoke', { id: created.sessionId })).json();
  assert.ok(!revoked.sessions.some((session: { id: string }) => session.id === created.sessionId));
  assert.equal((await mcp(created.token, { jsonrpc: '2.0', id: 4, method: 'ping' })).statusCode, 401);
});

test('MCP settings are refused away from this computer', async t => {
  const { app } = await fixture();
  t.after(() => app.close());
  const remote = { host: 'example.com', 'content-type': 'application/json', origin: 'https://example.com', 'x-papilot-token': 'local-csrf' };
  assert.equal((await app.inject({ url: '/api/mcp-settings', headers: remote })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/mcp-settings/tokens', headers: remote, payload: { projectId: '*' } })).statusCode, 403);
});
