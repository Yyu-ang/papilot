import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Codex } from '../src/server/codex.ts';
import type { ReviewClient } from '../src/server/review.ts';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-remote-ws-'));
process.env.PAPILOT_DATA = data;
const { buildApp, gitQueue } = await import('../src/server/app.ts');
const { Store } = await import('../src/server/store.ts');
const { Workspace } = await import('../src/server/workspace.ts');
const { Manuscripts } = await import('../src/server/manuscript.ts');
const { RemoteWorkspace } = await import('../src/server/remote-workspace.ts');

const LOCAL = { host: '127.0.0.1:7274', 'content-type': 'application/json' };
const OWNER = { ...LOCAL, origin: 'http://127.0.0.1:7274', 'x-papilot-token': 'local-csrf' };
// A request forwarded from the local network: loopback-looking host, marked.
const LAN = { ...LOCAL, 'x-papilot-lan-proxy': '1' };
class FakeAgent extends EventEmitter { ready = false; async request() { return {}; } respond() {} reject() {} close() {} }

async function fixture() {
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-remote-ws-dist-'));
  fs.writeFileSync(path.join(dist, 'index.html'), '<html>app</html>');
  const paper = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-paper-'));
  fs.writeFileSync(path.join(paper, 'main.tex'), 'Hello paper\n');
  execFileSync('git', ['init', '-q'], { cwd: paper });
  execFileSync('git', ['add', '.'], { cwd: paper });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: paper });
  const store = new Store(':memory:');
  store.saveProject({ id: 'thesis', name: 'Thesis', path: paper, createdAt: 1 });
  const review: ReviewClient = { url: 'http://127.0.0.1:9', token: 'review-token', get: async () => ({}) as any, post: async () => ({}) as any };
  const workspace = new Workspace(store, new FakeAgent() as unknown as Codex, async () => review, {});
  const app = await buildApp({
    store, workspace, manuscripts: new Manuscripts(), csrf: 'local-csrf', serialGit: gitQueue(), dist, version: '9.9.9',
    listener: { kind: 'local' as const, port: 7274, publicOrigin: 'http://127.0.0.1:7274', owner: 'owner@example' },
  });
  const post = (url: string, payload: unknown, headers = OWNER) => app.inject({ method: 'POST', url, headers, payload: payload as never });
  const call = (token: string | null, name: string, args: Record<string, unknown>, headers: Record<string, string> = LAN) => app.inject({
    method: 'POST', url: '/mcp', headers: token ? { ...headers, authorization: `Bearer ${token}` } : headers,
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { projectId: 'thesis', ...args } } } as never,
  });
  const result = (response: { json: () => any }) => {
    const body = response.json();
    assert.equal(body.result.isError, false, body.result.content?.[0]?.text);
    return JSON.parse(body.result.content[0].text);
  };
  return { app, paper, post, call, result };
}

/** Registers a connector, approves it in Settings, and exchanges the code. */
async function approveConnector(fx: Awaited<ReturnType<typeof fixture>>) {
  const registered = await fx.app.inject({
    method: 'POST', url: '/mcp-oauth/register', headers: LAN,
    payload: { client_name: 'ChatGPT', redirect_uris: ['https://chatgpt.com/connector/oauth/callback'] } as never,
  });
  assert.equal(registered.statusCode, 201, registered.body);
  const clientId = registered.json().client_id;
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const authorize = await fx.app.inject({
    method: 'GET', headers: LAN,
    url: `/mcp-oauth/authorize?response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent('https://chatgpt.com/connector/oauth/callback')}&code_challenge=${challenge}&code_challenge_method=S256&state=xyz`,
  });
  assert.equal(authorize.statusCode, 200);
  const code = /class="code">(\d{6})</.exec(authorize.body)?.[1];
  assert.ok(code, 'authorize page shows the 6-digit approval code');
  const settings = (await fx.app.inject({ url: '/api/mcp-settings', headers: LOCAL })).json();
  assert.equal(settings.pendingApprovals.length, 1);
  assert.equal(settings.pendingApprovals[0].clientName, 'ChatGPT');
  // A wrong code does not approve.
  const wrong = code === '000000' ? '000001' : '000000';
  assert.equal((await fx.post('/api/mcp-settings/connectors/approve', { approvalId: settings.pendingApprovals[0].id, code: wrong, projectId: 'thesis' })).statusCode, 400);
  const approved = (await fx.post('/api/mcp-settings/connectors/approve', { approvalId: settings.pendingApprovals[0].id, code, projectId: 'thesis' })).json();
  assert.equal(approved.connectors.length, 1);
  const status = (await fx.app.inject({ url: `/mcp-oauth/authorize/status?approvalId=${settings.pendingApprovals[0].id}`, headers: LAN })).json();
  assert.equal(status.status, 'approved');
  const token = await fx.app.inject({
    method: 'POST', url: '/mcp-oauth/token', headers: LAN,
    payload: { grant_type: 'authorization_code', code: status.code, client_id: clientId, redirect_uri: 'https://chatgpt.com/connector/oauth/callback', code_verifier: verifier } as never,
  });
  assert.equal(token.statusCode, 200, token.body);
  return { accessToken: token.json().access_token as string, refreshToken: token.json().refresh_token as string, clientId, connectorId: approved.connectors[0].id as string };
}

test('OAuth approval gates the workspace tools, which stay inside the paper folder', async t => {
  const fx = await fixture();
  t.after(() => fx.app.close());
  // Remote off: registration and MCP both refused.
  assert.equal((await fx.app.inject({ method: 'POST', url: '/mcp-oauth/register', headers: LAN, payload: { redirect_uris: ['https://x.example/cb'] } as never })).statusCode, 403);
  await fx.post('/api/mcp-settings', { remoteEnabled: true });

  // No authorization from the LAN, and a static token does not work there.
  assert.equal((await fx.call(null, 'inspect', {})).statusCode, 401);
  const created = (await fx.post('/api/mcp-settings/tokens', { projectId: 'thesis', label: 'local' })).json();
  assert.equal((await fx.call(created.token, 'inspect', {})).statusCode, 401, 'static bearer is loopback-only');
  assert.equal((await fx.call(created.token, 'inspect', {}, LOCAL)).statusCode, 200, 'static bearer works on this computer');
  assert.equal((await fx.call(null, 'inspect', {}, LOCAL)).statusCode, 200, 'loopback_open on this computer');

  const { accessToken, refreshToken, clientId, connectorId } = await approveConnector(fx);
  const tools = (await fx.app.inject({
    method: 'POST', url: '/mcp', headers: { ...LAN, authorization: `Bearer ${accessToken}` },
    payload: { jsonrpc: '2.0', id: 2, method: 'tools/list' } as never,
  })).json().result.tools.map((tool: { name: string }) => tool.name);
  for (const name of ['inspect', 'fs_read', 'fs_list', 'fs_grep', 'fs_write', 'fs_edit', 'fs_patch', 'fs_delete', 'fs_mkdir', 'fs_move', 'git', 'exec', 'exec_start', 'exec_read', 'exec_kill']) {
    assert.ok(tools.includes(name), `tools/list includes ${name}`);
  }

  // File CRUD lands on disk.
  fx.result(await fx.call(accessToken, 'fs_write', { path: 'chapters/intro.tex', text: 'Intro text\n' }));
  assert.equal(fs.readFileSync(path.join(fx.paper, 'chapters/intro.tex'), 'utf8'), 'Intro text\n');
  fx.result(await fx.call(accessToken, 'fs_edit', { path: 'chapters/intro.tex', oldText: 'Intro', newText: 'Opening' }));
  assert.match(fs.readFileSync(path.join(fx.paper, 'chapters/intro.tex'), 'utf8'), /Opening text/);
  const grep = fx.result(await fx.call(accessToken, 'fs_grep', { query: 'Opening' }));
  assert.equal(grep.matches[0].path, 'chapters/intro.tex');
  fx.result(await fx.call(accessToken, 'fs_move', { from: 'chapters/intro.tex', to: 'chapters/opening.tex' }));
  assert.ok(fs.existsSync(path.join(fx.paper, 'chapters/opening.tex')));
  // Terminal in the paper folder.
  const exec = fx.result(await fx.call(accessToken, 'exec', { command: 'echo from-terminal > terminal.txt' }));
  assert.equal(exec.exitCode, 0);
  assert.match(fs.readFileSync(path.join(fx.paper, 'terminal.txt'), 'utf8'), /from-terminal/);
  const git = fx.result(await fx.call(accessToken, 'git', { args: ['status', '--porcelain'] }));
  assert.match(git.stdout, /terminal\.txt/);
  fx.result(await fx.call(accessToken, 'fs_delete', { path: 'terminal.txt' }));
  assert.ok(!fs.existsSync(path.join(fx.paper, 'terminal.txt')));

  // Escapes are refused.
  for (const attempt of [
    () => fx.call(accessToken, 'fs_read', { path: '../outside.txt' }),
    () => fx.call(accessToken, 'fs_write', { path: '/tmp/papilot-escape.txt', text: 'x' }),
    () => fx.call(accessToken, 'fs_write', { path: '.git/config', text: 'x' }),
    () => fx.call(accessToken, 'fs_delete', { path: '.' }),
  ]) {
    const response = await attempt();
    assert.equal(response.json().result.isError, true, response.body);
  }
  assert.ok(!fs.existsSync('/tmp/papilot-escape.txt'));
  // Symlink escape.
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-outside-'));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
  fs.symlinkSync(outside, path.join(fx.paper, 'link'));
  assert.equal((await fx.call(accessToken, 'fs_read', { path: 'link/secret.txt' })).json().result.isError, true);

  // Refresh rotates; revoking the connector kills access.
  const refreshed = await fx.app.inject({
    method: 'POST', url: '/mcp-oauth/token', headers: LAN,
    payload: { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId } as never,
  });
  assert.equal(refreshed.statusCode, 200, refreshed.body);
  assert.equal((await fx.call(refreshed.json().access_token, 'inspect', {})).statusCode, 200);
  await fx.post('/api/mcp-settings/connectors/revoke', { id: connectorId });
  assert.equal((await fx.call(refreshed.json().access_token, 'inspect', {})).statusCode, 401);
  assert.equal((await fx.call(accessToken, 'inspect', {})).statusCode, 401);
});

test('workspace exec background lifecycle', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-ws-exec-'));
  const workspace = new RemoteWorkspace(root);
  const started = await workspace.call('exec_start', { projectId: 'x', command: 'echo bg > bg.txt' }) as { id: string };
  assert.ok(started.id);
  let read = await workspace.call('exec_read', { projectId: 'x', id: started.id }) as { running: boolean; exitCode: number | null };
  for (let i = 0; i < 50 && read.running; i++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    read = await workspace.call('exec_read', { projectId: 'x', id: started.id }) as typeof read;
  }
  assert.equal(read.running, false);
  assert.match(fs.readFileSync(path.join(root, 'bg.txt'), 'utf8'), /bg/);
});
