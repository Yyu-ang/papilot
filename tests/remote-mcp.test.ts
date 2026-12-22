import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Store } from '../src/server/store.ts';
import type { Workspace } from '../src/server/workspace.ts';
import type { Manuscripts } from '../src/server/manuscript.ts';
import { StaticMcpBearerStore, authenticateStaticBearer, staticBearerStatus } from '../src/server/remote-session-store.ts';
import { RemoteMcpService, REMOTE_MCP_TOOLS, type SerialGit } from '../src/server/remote-mcp.ts';

// herdr-mcp authorization: one static bearer for this computer, no per-paper
// tokens; sessions are bounded by workspace roots (all papers by default).
const tempData = () => fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-remote-mcp-'));

test('the single static bearer rotates, expires and revokes', () => {
  const dir = tempData(), store = new StaticMcpBearerStore(dir);
  assert.deepEqual(store.status(), { configured: false, createdAt: null, expiresAt: null });
  const secret = store.rotate();
  assert.match(secret, /^[0-9a-f]{64}$/);
  assert.equal(store.authenticate(secret), true);
  assert.equal(store.authenticate(`${secret}0`), false);
  const written = fs.readFileSync(path.join(dir, 'static-mcp-bearer.json'), 'utf8');
  assert.ok(!written.includes(secret), 'the plaintext secret must never be stored');
  // Rotation replaces the one secret; the old one stops working at once,
  // including from another process reading the same file.
  const rotated = new StaticMcpBearerStore(dir).rotate();
  assert.equal(store.authenticate(secret), false);
  assert.equal(store.authenticate(rotated), true);
  // An expiry in the past refuses; no expiry never expires.
  const expired = store.rotate(Date.now() - 1);
  assert.equal(store.authenticate(expired), false);
  const live = store.rotate();
  assert.equal(store.status().expiresAt, null);
  assert.equal(store.revoke(), true);
  assert.equal(store.authenticate(live), false);
  assert.equal(store.revoke(), false);
});

test('the static bearer may come from the environment, with optional expiry', () => {
  const store = new StaticMcpBearerStore(tempData());
  const secretKeys = ['PAPILOT_STATIC_MCP_BEARER_SECRET', 'STATIC_MCP_BEARER_SECRET'] as const;
  const expiryKeys = ['PAPILOT_STATIC_MCP_BEARER_EXPIRES_AT_MS', 'STATIC_MCP_BEARER_EXPIRES_AT_MS'] as const;
  const future = Date.now() + 60_000;

  assert.equal(authenticateStaticBearer(store, 'env-secret', { PAPILOT_STATIC_MCP_BEARER_SECRET: 'env-secret' }), true);
  assert.equal(authenticateStaticBearer(store, 'env-secret', { STATIC_MCP_BEARER_SECRET: 'env-secret' }), true);
  assert.equal(authenticateStaticBearer(store, 'wrong', { PAPILOT_STATIC_MCP_BEARER_SECRET: 'env-secret' }), false);

  for (const secretKey of secretKeys) {
    const absent = { [secretKey]: 'env-secret' };
    assert.equal(authenticateStaticBearer(store, 'env-secret', absent), true, `${secretKey}: absent expiry never expires`);
    assert.equal(staticBearerStatus(store, absent).expiresAt, null, `${secretKey}: absent expiry is null`);
    assert.equal(staticBearerStatus(store, absent).source, 'environment');
    for (const expiryKey of expiryKeys) {
      const empty = { ...absent, [expiryKey]: '' };
      assert.equal(authenticateStaticBearer(store, 'env-secret', empty), true, `${secretKey} + ${expiryKey}: empty expiry is unset`);
      const valid = { ...absent, [expiryKey]: String(future) };
      assert.equal(authenticateStaticBearer(store, 'env-secret', valid), true, `${secretKey} + ${expiryKey}: future expiry is accepted`);
      assert.equal(staticBearerStatus(store, valid).expiresAt, future, `${secretKey} + ${expiryKey}: future expiry is reported`);
      const padded = { ...absent, [expiryKey]: `  ${future}  ` };
      assert.equal(authenticateStaticBearer(store, 'env-secret', padded), true, `${secretKey} + ${expiryKey}: padded numeric expiry is accepted`);
      const past = { ...absent, [expiryKey]: String(Date.now() - 1) };
      assert.equal(authenticateStaticBearer(store, 'env-secret', past), false, `${secretKey} + ${expiryKey}: past expiry is refused`);
      for (const value of ['   ', 'not-a-number', 'NaN', 'Infinity', '-Infinity']) {
        const malformed = { ...absent, [expiryKey]: value };
        assert.equal(authenticateStaticBearer(store, 'env-secret', malformed), false,
          `${secretKey} + ${expiryKey}: malformed expiry ${JSON.stringify(value)} refuses the bearer`);
        assert.equal(staticBearerStatus(store, malformed).configured, false,
          `${secretKey} + ${expiryKey}: malformed expiry ${JSON.stringify(value)} is not configured`);
      }
    }
  }
  assert.equal(staticBearerStatus(store, {}).configured, false);
});

const paperStore = () => ({
  projects: () => [{ id: 'paper-1', name: 'Paper', path: '/tmp/paper' }, { id: 'paper-2', name: 'Other', path: '/tmp/other' }],
  project: (id: string) => {
    if (id !== 'paper-1' && id !== 'paper-2') throw new Error('No such project.');
    return { id, name: id, path: `/tmp/${id}` };
  },
  annotations: () => [],
}) as unknown as Store;

const sessionFor = (projectIds: string[]) => ({
  id: 's', label: 't', projectIds, createdAt: Date.now(), expiresAt: Date.now() + 1000, lastUsedAt: null,
});

test('the MCP protocol initializes, lists tools and bounds sessions to workspace roots', async () => {
  const service = new RemoteMcpService({
    store: paperStore(),
    workspace: {} as Workspace,
    manuscripts: {} as Manuscripts,
    serialGit: (async (_projectId, run) => run()) as SerialGit,
    version: 'test',
  });
  const session = sessionFor(['paper-1']);
  const initialized = await service.handle(session, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(initialized.status, 200);
  assert.equal((initialized.body as any).result.serverInfo.name, 'papilot-remote');
  const listed = await service.handle(session, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual((listed.body as any).result.tools.map((tool: any) => tool.name), REMOTE_MCP_TOOLS.map(tool => tool.name));
  const papers = await service.call(session, 'project_list', {}) as { id: string }[];
  assert.deepEqual(papers.map(paper => paper.id), ['paper-1'], 'only workspace-root papers are listed');
  const failed = await service.handle(session, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'compile', arguments: { projectId: 'paper-2' } } });
  assert.equal((failed.body as any).result.isError, true);
  assert.match((failed.body as any).result.content[0].text, /limited to the configured workspace roots/);
  // An explicit empty subset reaches nothing.
  assert.deepEqual(await service.call(sessionFor([]), 'project_list', {}), []);
  const malformed = await service.handle(session, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'source_write', arguments: { projectId: 'paper-1', file: 'main.tex', text: 'x', revision: 'not-a-hash', id: 'edit-1' } } });
  assert.match((malformed.body as any).result.content[0].text, /revision/);
  const noted = await service.handle(session, { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(noted.status, 202);
});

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
  const conflicted = await service.handle(sessionFor(['paper-1']), { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'source_write', arguments: { projectId: 'paper-1', file: 'main.tex', text: 'x', revision: 'a'.repeat(64), id: 'edit-1' } } });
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
  const ping = (id: number) => ({ jsonrpc: '2.0', id, method: 'ping' });
  const mixed = await service.handle(sessionFor(['paper-1']), [ping(1), { jsonrpc: '2.0', method: 'notifications/initialized' }, ping(2)]);
  assert.equal(mixed.status, 200);
  assert.deepEqual((mixed.body as any[]).map(item => item.id), [1, 2]);
  assert.ok(!JSON.stringify(mixed.body).includes('null'), 'a notification inside a batch leaves no hole');
  const onlyNotifications = await service.handle(sessionFor(['paper-1']), [{ jsonrpc: '2.0', method: 'notifications/initialized' }]);
  assert.equal(onlyNotifications.status, 202);
  assert.equal(onlyNotifications.body, undefined);
  const tooMany = await service.handle(sessionFor(['paper-1']), Array.from({ length: 21 }, (_, id) => ping(id)));
  assert.equal((tooMany.body as any).error.code, -32600);
  assert.match((tooMany.body as any).error.message, /at most 20 requests/);
  const nested = await service.handle(sessionFor(['paper-1']), [[ping(1)]]);
  assert.equal((nested.body as any).error.code, -32600);
  assert.match((nested.body as any).error.message, /cannot contain batches/);
});
