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
  // Rotating without an expiry uses the finite 30-day default; invalid or
  // past expiry values are refused instead of creating a permanent secret.
  const live = store.rotate();
  const expiresAt = store.status().expiresAt;
  assert.ok(expiresAt !== null && Number.isFinite(expiresAt) && expiresAt > Date.now());
  assert.ok(expiresAt <= Date.now() + 30 * 24 * 60 * 60 * 1000 + 5000);
  assert.throws(() => store.rotate(Date.now() - 1), /finite future/);
  assert.throws(() => store.rotate(Number.NaN), /finite future/);
  assert.throws(() => store.rotate(Number.POSITIVE_INFINITY), /finite future/);
  assert.equal(store.revoke(), true);
  assert.equal(store.authenticate(live), false);
  assert.equal(store.revoke(), false);
});

test('a stored static bearer with a missing or non-finite expiry is rejected', () => {
  const dir = tempData(), store = new StaticMcpBearerStore(dir);
  fs.writeFileSync(path.join(dir, 'static-mcp-bearer.json'), JSON.stringify({ version: 1, digest: 'a'.repeat(64), createdAt: 1, expiresAt: null }));
  assert.equal(store.status().configured, false);
  assert.equal(store.authenticate('anything'), false);
  fs.writeFileSync(path.join(dir, 'static-mcp-bearer.json'), JSON.stringify({ version: 1, digest: 'a'.repeat(64), createdAt: 1, expiresAt: 1 }));
  assert.equal(store.status().configured, false);
});
test('the static bearer may come from the environment only with a finite expiry', () => {
  const store = new StaticMcpBearerStore(tempData());
  const future = String(Date.now() + 60_000);
  const env = { PAPILOT_STATIC_MCP_BEARER_SECRET: 'env-secret', PAPILOT_STATIC_MCP_BEARER_EXPIRES_AT_MS: future };
  assert.equal(authenticateStaticBearer(store, 'env-secret', { PAPILOT_STATIC_MCP_BEARER_SECRET: 'env-secret' }), false, 'expiry is required');
  assert.equal(authenticateStaticBearer(store, 'env-secret', env), true);
  assert.equal(authenticateStaticBearer(store, 'env-secret', { STATIC_MCP_BEARER_SECRET: 'env-secret', STATIC_MCP_BEARER_EXPIRES_AT_MS: future }), true);
  assert.equal(authenticateStaticBearer(store, 'wrong', env), false);
  assert.equal(authenticateStaticBearer(store, 'env-secret', { ...env, PAPILOT_STATIC_MCP_BEARER_EXPIRES_AT_MS: String(Date.now() - 1) }), false, 'an expired environment bearer is refused');
  assert.equal(authenticateStaticBearer(store, 'env-secret', { ...env, PAPILOT_STATIC_MCP_BEARER_EXPIRES_AT_MS: 'not-a-number' }), false, 'non-numeric expiry is rejected');
  assert.equal(authenticateStaticBearer(store, 'env-secret', { ...env, PAPILOT_STATIC_MCP_BEARER_EXPIRES_AT_MS: 'Infinity' }), false, 'non-finite expiry is rejected');
  assert.equal(staticBearerStatus(store, env).source, 'environment');
  assert.equal(staticBearerStatus(store, { PAPILOT_STATIC_MCP_BEARER_SECRET: 'x' }).configured, false);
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
  const health = service.health();
  assert.equal(health.ok, false);
  assert.equal(health.totalFailures, 1);
  assert.equal(health.lastError?.tool, 'source_write');
  assert.equal(health.lastError?.step, 'save source file');
  assert.match(health.lastError?.message ?? '', /Next:/);
  const failedAudit = fs.readFileSync(auditLog, 'utf8').trim().split('\n').map(line => JSON.parse(line)).at(-1);
  assert.equal(failedAudit.failed, true);
  assert.equal(failedAudit.step, 'save source file');
  assert.equal(failedAudit.next, 'Run source_read again and retry with the new revision.');
});

test('an unexpected middleware failure names the step, hides absolute paths and records health', async () => {
  const dir = tempData(), auditLog = path.join(dir, 'remote-mcp-audit.jsonl');
  const service = new RemoteMcpService({
    store: paperStore(),
    workspace: {
      exclusiveCommit: async () => { throw new Error('disk full while writing C:\\Users\\owner\\secret\\main.tex'); },
    } as unknown as Workspace,
    manuscripts: {} as Manuscripts,
    serialGit: (async (_projectId, run) => run()) as SerialGit,
    version: 'test',
    auditLog,
  });
  const failed = await service.handle(sessionFor(['paper-1']), { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'source_write', arguments: { projectId: 'paper-1', file: 'main.tex', text: 'x', revision: 'a'.repeat(64), id: 'edit-2' } } });
  const text = (failed.body as any).result.content[0].text;
  assert.match(text, /Papilot could not complete source_write at step "save source file": disk full while writing <path>/);
  assert.match(text, /Next: Retry the call once/);
  assert.ok(!text.includes('C:\\Users'), 'no absolute path reaches the client');
  assert.equal(service.health().lastError?.cause, 'disk full while writing <path>');
  assert.match(fs.readFileSync(auditLog, 'utf8'), /C:\\\\Users\\\\owner\\\\secret\\\\main\.tex/, 'the raw cause stays in the audit log');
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

test('annotation_resolve hides a fixed note from the list and unresolve brings it back', async () => {
  const { Store } = await import('../src/server/store.ts');
  const dir = tempData(), store = new Store(path.join(dir, 'papilot.sqlite'));
  try {
    store.saveProject({ id: 'paper-1', name: 'Paper', path: dir, createdAt: 1 });
    store.saveAnnotation({
      id: 'note-1', projectId: 'paper-1', key: 'build-1', page: 0,
      rect: [0.1, 0.1, 0.5, 0.2], comment: 'Fix the units here.', quote: '10 m/s',
      source: null, createdAt: 2,
    });
    const service = new RemoteMcpService({
      store,
      workspace: { annotationSending: () => false } as unknown as Workspace,
      manuscripts: { cachedBuild: () => null, emit: () => true } as unknown as Manuscripts,
      serialGit: (async (_projectId, run) => run()) as SerialGit,
      version: 'test',
    });
    const session = sessionFor(['paper-1']);
    type Listed = { id: string; revision: string; contentRevision: string; resolved: boolean }[];
    const listed = await service.call(session, 'annotations_list', { projectId: 'paper-1' }) as Listed;
    assert.deepEqual(listed.map(item => item.id), ['note-1']);
    assert.equal(listed[0].resolved, false);
    // A stale revision is refused, like the local annotation tools.
    await assert.rejects(
      service.call(session, 'annotation_resolve', { projectId: 'paper-1', id: 'note-1', revision: 'stale' }),
      /changed\. List annotations again/);
    const resolved = await service.call(session, 'annotation_resolve', {
      projectId: 'paper-1', id: 'note-1', revision: listed[0].contentRevision, note: 'Units fixed.',
    }) as { resolved: boolean; note: { resolution?: { actor: string; note?: string } } };
    assert.equal(resolved.resolved, true);
    assert.equal(resolved.note.resolution?.actor, 'remote-mcp');
    assert.equal(resolved.note.resolution?.note, 'Units fixed.');
    // Gone from the default list, still there (not deleted) when asked for.
    assert.deepEqual(await service.call(session, 'annotations_list', { projectId: 'paper-1' }), []);
    const withResolved = await service.call(session, 'annotations_list', { projectId: 'paper-1', includeResolved: true }) as Listed;
    assert.deepEqual(withResolved.map(item => [item.id, item.resolved]), [['note-1', true]]);
    assert.equal(store.annotation('paper-1', 'note-1').deletedAt, undefined);
    // Retrying the resolve is a no-op, and unresolve restores the note.
    const again = await service.call(session, 'annotation_resolve', {
      projectId: 'paper-1', id: 'note-1', revision: withResolved[0].revision,
    }) as { alreadyResolved?: boolean };
    assert.equal(again.alreadyResolved, true);
    const reopened = await service.call(session, 'annotation_unresolve', {
      projectId: 'paper-1', id: 'note-1', revision: withResolved[0].revision,
    }) as { resolved: boolean };
    assert.equal(reopened.resolved, false);
    assert.deepEqual(
      (await service.call(session, 'annotations_list', { projectId: 'paper-1' }) as Listed).map(item => item.id),
      ['note-1']);
    // A read-only connector cannot resolve.
    const readOnly = new RemoteMcpService({
      store,
      workspace: { annotationSending: () => false } as unknown as Workspace,
      manuscripts: { cachedBuild: () => null, emit: () => true } as unknown as Manuscripts,
      serialGit: (async (_projectId, run) => run()) as SerialGit,
      version: 'test', readOnly: true,
    });
    await assert.rejects(
      readOnly.call(session, 'annotation_resolve', { projectId: 'paper-1', id: 'note-1', revision: 'x' }),
      /Remote writing is disabled/);
  } finally {
    store.close?.();
  }
});
