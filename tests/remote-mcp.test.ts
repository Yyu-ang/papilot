import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { Store } from '../src/server/store.ts';
import type { Workspace } from '../src/server/workspace.ts';
import type { Manuscripts } from '../src/server/manuscript.ts';
import { RemoteSessionStore } from '../src/server/remote-session-store.ts';
import { RemoteMcpService, REMOTE_MCP_TOOLS, type SerialGit } from '../src/server/remote-mcp.ts';

// The remote endpoint must keep a token usable across requests, never store it in
// plaintext, expire it on time, and refuse work outside its project.
const tempData = () => fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-remote-mcp-'));

test('remote sessions authenticate only with the one-time token and expire', () => {
  const dir = tempData(), store = new RemoteSessionStore(dir);
  const created = store.create({ projectId: 'paper-1', label: 'ChatGPT' });
  assert.equal(created.session.projectId, 'paper-1');
  assert.match(created.token, /^[0-9a-f]{64}$/);
  assert.deepEqual(store.authenticate(created.token), created.session);
  const written = fs.readFileSync(path.join(dir, 'remote-mcp-sessions.json'), 'utf8');
  assert.ok(!written.includes(created.token), 'the plaintext token must never be stored');
  assert.equal(store.authenticate(`${created.token}0`), null);
  store.touch(created.session);
  assert.ok(store.list().some(session => session.lastUsedAt !== null));
  const expired = store.create({ projectId: 'paper-1', ttlMs: -1 });
  assert.equal(store.authenticate(expired.token), null);
  assert.equal(store.revoke(created.session.id), true);
  assert.equal(store.revoke(created.session.id), false);
  assert.deepEqual(store.list(), []);
});

// `papilot mcp revoke` runs in another process while the server keeps serving.
test('a session revoked by another process stops authenticating at once', () => {
  const dir = tempData(), server = new RemoteSessionStore(dir), cli = new RemoteSessionStore(dir);
  const created = server.create({ projectId: 'paper-1' });
  assert.ok(server.authenticate(created.token), 'the running server accepts the token it minted');
  assert.equal(cli.revoke(created.session.id), true);
  assert.equal(server.authenticate(created.token), null, 'a revocation applies to the server that already loaded the file');
  server.touch(created.session);
  assert.equal(new RemoteSessionStore(dir).authenticate(created.token), null, 'recording use must not write the revoked session back');
});

test('the session file keeps only live sessions, and rewrites it sparingly', () => {
  const dir = tempData(), store = new RemoteSessionStore(dir), file = path.join(dir, 'remote-mcp-sessions.json');
  const created = store.create({ projectId: 'paper-1' });
  store.touch(created.session);
  assert.ok(store.list()[0].lastUsedAt !== null);
  const stamped = fs.statSync(file, { bigint: true }).mtimeNs;
  store.touch(created.session);
  assert.equal(fs.statSync(file, { bigint: true }).mtimeNs, stamped, 'a request within the minute leaves the file alone');
  // A session that expires while the server runs leaves the file on the next read.
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  stored.sessions.push({ ...created.session, id: 'expired', expiresAt: Date.now() - 1, lastUsedAt: null, tokenHash: createHash('sha256').update('expired-token').digest('hex') });
  fs.writeFileSync(file, JSON.stringify(stored));
  assert.deepEqual(store.list().map(session => session.id), [created.session.id]);
  assert.equal(store.authenticate('expired-token'), null);
});

test('the session file is bounded, keeping the most recently used sessions', () => {
  const dir = tempData(), store = new RemoteSessionStore(dir);
  const first = store.create({ projectId: 'paper-1' });
  for (let index = 0; index < 205; index += 1) store.create({ projectId: 'paper-1' });
  assert.equal(store.list().length, 200, 'the file holds at most 200 sessions');
  assert.equal(new RemoteSessionStore(dir).authenticate(first.token), null, 'the oldest session is dropped from disk, not only from memory');
});

test('the MCP protocol initializes, lists tools and reports tool failures as results', async () => {
  const service = new RemoteMcpService({
    store: { projects: () => [{ id: 'paper-1', name: 'Paper', path: '/tmp/paper' }], project: (id: string) => {
      if (id !== 'paper-1') throw new Error('No such project.');
      return { id, name: 'Paper', path: '/tmp/paper' };
    }, annotations: () => [] } as unknown as Store,
    workspace: {} as Workspace,
    manuscripts: {} as Manuscripts,
    serialGit: (async (_projectId, run) => run()) as SerialGit,
    version: 'test',
  });
  const session = { id: 's', label: 't', projectId: 'paper-1', createdAt: Date.now(), expiresAt: Date.now() + 1000, lastUsedAt: null };
  const initialized = await service.handle(session, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(initialized.status, 200);
  assert.equal((initialized.body as any).result.serverInfo.name, 'papilot-remote');
  const listed = await service.handle(session, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual((listed.body as any).result.tools.map((tool: any) => tool.name), REMOTE_MCP_TOOLS.map(tool => tool.name));
  const failed = await service.handle(session, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'compile', arguments: { projectId: 'other' } } });
  assert.equal((failed.body as any).result.isError, true);
  assert.match((failed.body as any).result.content[0].text, /limited to project paper-1/);
  const malformed = await service.handle(session, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'source_write', arguments: { projectId: 'paper-1', file: 'main.tex', text: 'x', revision: 'not-a-hash', id: 'edit-1' } } });
  assert.match((malformed.body as any).result.content[0].text, /revision/);
  const noted = await service.handle(session, { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(noted.status, 202);
});

const paperStore = () => ({
  projects: () => [{ id: 'paper-1', name: 'Paper', path: '/tmp/paper' }],
  project: (id: string) => { if (id !== 'paper-1') throw new Error('No such project.'); return { id, name: 'Paper', path: '/tmp/paper' }; },
  annotations: () => [],
}) as unknown as Store;

// A failing tool must never hand the middleware's own message to the model: it
// names absolute paths and quotes raw Git output.
test('a tool failure the middleware raised reports a fixed reason and keeps the cause', async () => {
  const dir = tempData(), auditLog = path.join(dir, 'remote-mcp-audit.jsonl');
  const service = new RemoteMcpService({
    store: paperStore(),
    workspace: {
      exclusiveCommit: async () => { throw Object.assign(new Error('/home/owner/papers/thesis/main.tex is locked'), { statusCode: 409 }); },
    } as unknown as Workspace,
    manuscripts: {} as Manuscripts,
    serialGit: (async (_projectId, run) => run()) as SerialGit,
    version: 'test',
    auditLog,
  });
  const session = { id: 's', label: 't', projectId: 'paper-1', createdAt: Date.now(), expiresAt: Date.now() + 1000, lastUsedAt: null };
  const conflicted = await service.handle(session, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'source_write', arguments: { projectId: 'paper-1', file: 'main.tex', text: 'x', revision: 'a'.repeat(64), id: 'edit-1' } } });
  const text = (conflicted.body as any).result.content[0].text;
  assert.equal((conflicted.body as any).result.isError, true);
  assert.match(text, /The file changed since it was read/);
  assert.ok(!text.includes('/home/owner'), 'the client never sees the server’s absolute paths');
  assert.match(fs.readFileSync(auditLog, 'utf8'), /\/home\/owner\/papers\/thesis\/main\.tex is locked/, 'the cause is kept in the audit trail');
});

test('a batch is bounded, cannot nest, and leaves notifications out of the answer', async () => {
  const service = new RemoteMcpService({
    store: paperStore(), workspace: {} as Workspace, manuscripts: {} as Manuscripts,
    serialGit: (async (_projectId, run: () => Promise<unknown>) => run()) as SerialGit, version: 'test',
  });
  const session = { id: 's', label: 't', projectId: 'paper-1', createdAt: Date.now(), expiresAt: Date.now() + 1000, lastUsedAt: null };
  const ping = (id: number) => ({ jsonrpc: '2.0', id, method: 'ping' });
  const mixed = await service.handle(session, [ping(1), { jsonrpc: '2.0', method: 'notifications/initialized' }, ping(2)]);
  assert.equal(mixed.status, 200);
  assert.deepEqual((mixed.body as any[]).map(item => item.id), [1, 2]);
  assert.ok(!JSON.stringify(mixed.body).includes('null'), 'a notification inside a batch leaves no hole');
  const onlyNotifications = await service.handle(session, [{ jsonrpc: '2.0', method: 'notifications/initialized' }]);
  assert.equal(onlyNotifications.status, 202);
  assert.equal(onlyNotifications.body, undefined);
  const tooMany = await service.handle(session, Array.from({ length: 21 }, (_, id) => ping(id)));
  assert.equal((tooMany.body as any).error.code, -32600);
  assert.match((tooMany.body as any).error.message, /at most 20 requests/);
  const nested = await service.handle(session, [[ping(1)]]);
  assert.equal((nested.body as any).error.code, -32600);
  assert.match((nested.body as any).error.message, /cannot contain batches/);
});
