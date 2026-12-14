import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

test('the MCP protocol initializes, lists tools and reports tool failures as results', async () => {
  const service = new RemoteMcpService({
    store: { projects: () => [{ id: 'paper-1', name: 'Paper', path: '/tmp/paper' }], project: (id: string) => {
      if (id !== 'paper-1') throw new Error('No such project.');
      return { id, name: 'Paper', path: '/tmp/paper' };
    }, annotations: () => [] } as unknown as Store,
    workspace: {} as Workspace,
    manuscripts: {} as Manuscripts,
    serialGit: (async (_projectId, run) => run()) as SerialGit,
    sessions: new RemoteSessionStore(tempData()),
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
