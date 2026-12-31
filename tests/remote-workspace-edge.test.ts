import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, verify } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Codex } from '../src/server/codex.ts';
import type { ReviewClient } from '../src/server/review.ts';
import { EdgeDeviceClient, parsePairingAddress, type EdgeFetch } from '../src/server/edge-device.ts';
import { EdgeLink, type EdgeLinkSocket } from '../src/server/edge-link.ts';
import { validateWorkspaceRoot, resolveWorkspaceRootIds } from '../src/server/workspace-roots.ts';
import { assertNoCodeFlag, validateRequestId } from '../bin/papilot-connector.ts';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-remote-edge-'));
process.env.PAPILOT_DATA = data;
const { buildApp, gitQueue } = await import('../src/server/app.ts');
const { Store } = await import('../src/server/store.ts');
const { Workspace } = await import('../src/server/workspace.ts');
const { Manuscripts } = await import('../src/server/manuscript.ts');
const { RemoteWorkspace } = await import('../src/server/remote-workspace.ts');

const LOCAL = { host: '127.0.0.1:7274', 'content-type': 'application/json' };
const OWNER = { ...LOCAL, origin: 'http://127.0.0.1:7274', 'x-papilot-token': 'local-csrf' };
const LAN = { ...LOCAL, 'x-papilot-lan-proxy': '1' };
class FakeAgent extends EventEmitter { ready = false; async request() { return {}; } respond() {} reject() {} close() {} }

async function fixture() {
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-remote-edge-dist-'));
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
  const call = (name: string, args: Record<string, unknown>, headers: Record<string, string> = LOCAL) => app.inject({
    method: 'POST', url: '/mcp', headers,
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { projectId: 'thesis', ...args } } } as never,
  });
  const result = (response: { json: () => any }) => {
    const body = response.json();
    assert.equal(body.result.isError, false, body.result.content?.[0]?.text);
    return JSON.parse(body.result.content[0].text);
  };
  return { app, paper, post, call, result };
}

test('workspace tools serve the workspace-root paper and stay inside its folder', async t => {
  const fx = await fixture();
  t.after(() => fx.app.close());
  // Remote off refuses; on with nothing checked reaches all papers by default.
  assert.equal((await fx.call('inspect', {})).statusCode, 403);
  await fx.post('/api/mcp-settings', { remoteEnabled: true });
  assert.equal((await fx.call('inspect', {})).json().result.isError, false, 'all papers reachable by default');
  await fx.post('/api/mcp-settings', { workspaceRootIds: ['thesis'] });
  assert.equal((await fx.call('inspect', {}, LAN)).statusCode, 401, 'forwarded requests get no loopback_open');
  const tools = (await fx.app.inject({
    method: 'POST', url: '/mcp', headers: LOCAL,
    payload: { jsonrpc: '2.0', id: 2, method: 'tools/list' } as never,
  })).json().result.tools.map((tool: { name: string }) => tool.name);
  for (const name of ['inspect', 'fs_read', 'fs_list', 'fs_grep', 'fs_write', 'fs_edit', 'fs_patch', 'fs_delete', 'fs_mkdir', 'fs_move', 'git', 'exec', 'exec_start', 'exec_read', 'exec_kill']) {
    assert.ok(tools.includes(name), `tools/list includes ${name}`);
  }
  fx.result(await fx.call('fs_write', { path: 'chapters/intro.tex', text: 'Intro text\n' }));
  assert.equal(fs.readFileSync(path.join(fx.paper, 'chapters/intro.tex'), 'utf8'), 'Intro text\n');
  fx.result(await fx.call('fs_edit', { path: 'chapters/intro.tex', oldText: 'Intro', newText: 'Opening' }));
  assert.match(fs.readFileSync(path.join(fx.paper, 'chapters/intro.tex'), 'utf8'), /Opening text/);
  const grep = fx.result(await fx.call('fs_grep', { query: 'Opening' }));
  assert.equal(grep.matches[0].path, 'chapters/intro.tex');
  fx.result(await fx.call('fs_move', { from: 'chapters/intro.tex', to: 'chapters/opening.tex' }));
  assert.ok(fs.existsSync(path.join(fx.paper, 'chapters/opening.tex')));
  const exec = fx.result(await fx.call('exec', { command: 'echo from-terminal > terminal.txt' }));
  assert.equal(exec.exitCode, 0);
  assert.match(fs.readFileSync(path.join(fx.paper, 'terminal.txt'), 'utf8'), /from-terminal/);
  const git = fx.result(await fx.call('git', { args: ['status', '--porcelain'] }));
  assert.match(git.stdout, /terminal\.txt/);
  fx.result(await fx.call('fs_delete', { path: 'terminal.txt' }));
  assert.ok(!fs.existsSync(path.join(fx.paper, 'terminal.txt')));
  for (const attempt of [
    () => fx.call('fs_read', { path: '../outside.txt' }),
    () => fx.call('fs_write', { path: '/tmp/papilot-escape.txt', text: 'x' }),
    () => fx.call('fs_write', { path: '.git/config', text: 'x' }),
    () => fx.call('fs_delete', { path: '.' }),
  ]) {
    const response = await attempt();
    assert.equal(response.json().result.isError, true, response.body);
  }
  assert.ok(!fs.existsSync('/tmp/papilot-escape.txt'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-outside-'));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
  fs.symlinkSync(outside, path.join(fx.paper, 'link'));
  assert.equal((await fx.call('fs_read', { path: 'link/secret.txt' })).json().result.isError, true);
});

test('turning Remote MCP off stops running commands and refuses existing local access', async t => {
  const fx = await fixture();
  t.after(() => fx.app.close());
  await fx.post('/api/mcp-settings', { remoteEnabled: true });
  const command = `${JSON.stringify(process.execPath)} -e "setTimeout(()=>require('fs').writeFileSync('late-off.txt','x'),1500)"`;
  fx.result(await fx.call('exec_start', { command }));
  await new Promise(resolve => setTimeout(resolve, 150));
  await fx.post('/api/mcp-settings', { remoteEnabled: false });
  assert.equal((await fx.call('inspect', {})).statusCode, 403, 'existing loopback access is refused');
  await new Promise(resolve => setTimeout(resolve, 1800));
  assert.ok(!fs.existsSync(path.join(fx.paper, 'late-off.txt')), 'turning remote off kills running commands');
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

test('workspace dispose stops a background command before it can run later', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-ws-dispose-'));
  const workspace = new RemoteWorkspace(root);
  const command = `${JSON.stringify(process.execPath)} -e "setTimeout(()=>require('fs').writeFileSync('late.txt','x'),1500)"`;
  const started = await workspace.call('exec_start', { projectId: 'x', command }) as { id: string };
  assert.ok(started.id);
  await new Promise(resolve => setTimeout(resolve, 150));
  workspace.dispose();
  await new Promise(resolve => setTimeout(resolve, 1800));
  assert.ok(!fs.existsSync(path.join(root, 'late.txt')), 'dispose kills the running command tree');
});

test('workspace root validation follows the herdr-mcp rules and fails closed', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-home-'));
  const paper = path.join(home, 'papers', 'thesis');
  fs.mkdirSync(paper, { recursive: true });
  assert.equal(validateWorkspaceRoot(paper, { home, platform: 'linux' }), fs.realpathSync(paper));
  assert.throws(() => validateWorkspaceRoot(home, { home, platform: 'linux' }), /HOME/);
  assert.throws(() => validateWorkspaceRoot(path.dirname(home), { home, platform: 'linux' }), /HOME|ancestor/);
  assert.throws(() => validateWorkspaceRoot('relative/dir', { home }), /absolute/);
  assert.throws(() => validateWorkspaceRoot(`${paper}/../thesis`, { home }), /\.\./);
  assert.throws(() => validateWorkspaceRoot(path.join(home, 'missing'), { home }), /does not exist/);
  const ssh = path.join(home, '.ssh', 'paper');
  fs.mkdirSync(ssh, { recursive: true });
  assert.throws(() => validateWorkspaceRoot(ssh, { home, platform: 'linux' }), /secret/);
  const documents = path.join(home, 'Documents', 'thesis');
  fs.mkdirSync(documents, { recursive: true });
  assert.throws(() => validateWorkspaceRoot(documents, { home, platform: 'darwin' }), /TCC/);
  assert.equal(validateWorkspaceRoot(documents, { home, platform: 'win32' }), fs.realpathSync(documents),
    'TCC folders are a macOS rule; Windows papers may live in Documents');
  // One bad entry fails the whole list closed; empty stays empty.
  const projects = [{ id: 'a', name: 'A', path: paper }, { id: 'b', name: 'B', path: home }];
  const all = resolveWorkspaceRootIds([], projects, { home });
  assert.equal(all.allPapers, true, 'empty selection means all papers');
  assert.deepEqual(all.ids, ['a'], 'unsafe folders excluded from the default');
  assert.match(all.error ?? '', /Excluded/);
  assert.deepEqual(resolveWorkspaceRootIds({ all: false, ids: [] }, projects, { home }).ids, [], 'explicit empty subset reaches nothing');
  assert.deepEqual(resolveWorkspaceRootIds(['a'], projects, { home, platform: 'linux' }).ids, ['a']);
  const mixed = resolveWorkspaceRootIds(['a', 'b'], projects, { home, platform: 'linux' });
  assert.deepEqual(mixed.ids, []);
  assert.match(mixed.error ?? '', /HOME/);
  assert.deepEqual(resolveWorkspaceRootIds(['ghost'], projects, { home }).ids, []);
});

// A fake Edge recording request shapes for the operator client.
function fakeEdge() {
  const calls: { url: string; method: string; headers: Record<string, string>; body: any }[] = [];
  const fetchImpl: EdgeFetch = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, method: init.method, headers: init.headers, body });
    const reply = (payload: unknown, status = 200) => ({ ok: status < 300, status, json: async () => payload });
    if (url.endsWith('/devices/pairings/consume')) return reply({ ok: true, device_id: 'dev_1', workstation_id: 'dev_1', credential_id: 'cred_1', device_secret: 'devsec_test' });
    if (url.endsWith('/auth/challenge')) return reply({ ok: true, challenge_id: 'chl_1', nonce: 'nonce_1' });
    if (url.endsWith('/devices/self-claim')) return reply({ ok: true });
    if (url.endsWith('/devices/pairings')) return reply({ ok: true, pairing_id: 'pair_1', code: '123456', expires_at_ms: 1 });
    if (url.endsWith('/connectors/inspect')) return reply({ ok: true, client_name: 'ChatGPT', redirect_uri: 'https://chatgpt.com/cb', resource: 'https://edge.example/mcp', scope: 'mcp', expires_at_ms: 2 });
    return reply({ ok: true });
  };
  return { calls, fetchImpl };
}

test('the Edge device client enrolls, self-claims and operates with device auth', async () => {
  const edge = fakeEdge();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-edge-client-'));
  const client = new EdgeDeviceClient(dir, edge.fetchImpl);
  assert.deepEqual(parsePairingAddress('https://edge.example/pair#pair_abc'), { edgeOrigin: 'https://edge.example', pairingId: 'pair_abc' });
  assert.throws(() => parsePairingAddress('https://edge.example/pair'), /pairing address/);
  const identity = await client.enrollWithPairingAddress('https://edge.example/pair#pair_abc', '123456', 'office');
  assert.equal(identity.deviceId, 'dev_1');
  assert.equal(identity.publicKeyBound, true);
  assert.match(identity.publicKeyFingerprint, /^[0-9a-f]{64}$/);
  // Self-claim signature verifies against the stored Ed25519 key.
  const claim = edge.calls.find(call => call.url.endsWith('/devices/self-claim'))!;
  assert.equal(claim.headers['x-herdr-auth-scheme'], 'ed25519-v1');
  assert.equal(claim.headers.authorization, 'Bearer devsec_test');
  assert.equal(claim.headers['x-papilot-workstation'], 'dev_1');
  const bodySha = createHash('sha256').update(JSON.stringify(claim.body)).digest('hex');
  const input = ['herdr-device-auth-v1', 'purpose=self_claim', 'host=edge.example', 'method=POST', 'path=/devices/self-claim',
    'workstation_id=dev_1', 'challenge_id=chl_1', 'nonce=nonce_1', `body_sha256=${bodySha}`].join('\n');
  const publicKey = { key: Buffer.from(identity.publicKey, 'base64url'), format: 'der', type: 'spki' } as never;
  // Rebuild the SPKI wrapper for the raw Ed25519 key to verify.
  const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(identity.publicKey, 'base64url')]);
  assert.equal(verify(null, Buffer.from(input), { key: spki, format: 'der', type: 'spki' }, Buffer.from(claim.headers['x-herdr-auth-signature'], 'base64url')), true);
  void publicKey;
  await client.connectorInspect('req_1');
  await client.connectorApprove('req_1', '123456');
  await client.connectorList();
  await client.connectorRevoke('conn_1');
  await client.connectorRevokeClient('client_1');
  await client.connectorCancel('req_2');
  await client.deviceList();
  await client.revokeDevice('dev_2');
  const shapes = edge.calls.slice(3).map(call => `${call.method} ${new URL(call.url).pathname} ${JSON.stringify(call.body ?? null)}`);
  assert.deepEqual(shapes, [
    'POST /connectors/inspect {"request_id":"req_1"}',
    'POST /connectors/approve {"request_id":"req_1","code":"123456"}',
    'GET /connectors null',
    'POST /connectors/revoke {"connector_id":"conn_1"}',
    'POST /connectors/revoke {"client_id":"client_1"}',
    'POST /connectors/cancel {"request_id":"req_2"}',
    'GET /devices null',
    'POST /devices/revoke {"device_id":"dev_2"}',
  ]);
  for (const call of edge.calls.slice(3)) {
    assert.equal(call.headers.authorization, 'Bearer devsec_test');
    assert.equal(call.headers['x-herdr-workstation'], 'dev_1');
  }
  // First-device bootstrap: temporary operator creates a require_empty_fleet
  // pairing, then this computer consumes it.
  const bootEdge = fakeEdge();
  const bootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-edge-boot-'));
  const boot = new EdgeDeviceClient(bootDir, bootEdge.fetchImpl);
  await boot.bootstrapFirstDevice('https://edge.example', 'operator-secret', 'first');
  assert.deepEqual(bootEdge.calls[0].body, { ttl_seconds: 600, name: 'first', require_empty_fleet: true });
  assert.equal(bootEdge.calls[0].headers.authorization, 'Bearer operator-secret');
  assert.deepEqual(bootEdge.calls[1].body, { pairing_id: 'pair_1', code: '123456', name: 'first' });
});

test('the Edge link says hello, answers tool_request and reports status', async () => {
  const sent: any[] = [];
  const listeners = new Map<string, (event: never) => void>();
  let socketUrl = '', socketProtocols: string[] = [];
  const socket: EdgeLinkSocket = {
    send: data => sent.push(JSON.parse(data)),
    close: () => listeners.get('close')?.({ code: 1000 } as never),
    addEventListener: (type, listener) => { listeners.set(type, listener); },
  };
  const identity = {
    version: 1 as const, edgeOrigin: 'https://edge.example', deviceId: 'dev_1', workstationId: 'dev_1',
    credentialId: 'cred_1', deviceSecret: 'devsec_test', publicKey: 'x', publicKeyFingerprint: 'y',
    privateKeyPem: '', publicKeyBound: true, name: 'office', enrolledAt: 1,
  };
  const calls: { session: any; tool: string; args: unknown }[] = [];
  const dropped: string[] = [];
  const link = new EdgeLink({
    identity: () => identity,
    workspaceRootIds: () => ['thesis'],
    service: {
      call: async (session, tool, args) => { calls.push({ session, tool, args }); if (tool === 'boom') throw new Error('nope'); return { ok: true }; },
      tools: () => [{ name: 'project_list', description: 'List papers', inputSchema: {} }],
      dropSession: (id: string) => { dropped.push(id); },
    },
    version: '9.9.9',
    socketFactory: (url, protocols) => { socketUrl = url; socketProtocols = protocols; return socket; },
    heartbeatMs: 10,
    reconnectBaseMs: 5,
  });
  link.start();
  listeners.get('open')?.({} as never);
  assert.equal(socketUrl, 'wss://edge.example/ws/dev_1');
  assert.deepEqual(socketProtocols, ['herdr-link.v1', `herdr-auth.${Buffer.from('devsec_test', 'utf8').toString('hex')}`]);
  const hello = sent.find(frame => frame.kind === 'hello');
  assert.equal(hello.protocol_version, 1);
  assert.equal(hello.workstation_id, 'dev_1');
  assert.equal(hello.device_id, 'dev_1');
  assert.ok(hello.tools.some((tool: any) => tool.name === 'project_list'));
  assert.equal(link.status().connected, true);
  listeners.get('message')?.({ data: JSON.stringify({ protocol_version: 1, kind: 'tool_request', request_id: 'r1', operation: 'project_list', arguments: {}, connector_id: 'conn_9' }) } as never);
  listeners.get('message')?.({ data: JSON.stringify({ protocol_version: 1, type: 'tool_request', request_id: 'r2', tool: 'boom', args: {}, connector_id: 'conn_9' }) } as never);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(calls[0].session.id, 'conn_9');
  assert.deepEqual(calls[0].session.projectIds, ['thesis']);
  assert.deepEqual(sent.find(frame => frame.kind === 'tool_result'), {
    protocol_version: 1, kind: 'tool_result', type: 'tool_result', workstation_id: 'dev_1', request_id: 'r1', result: { ok: true },
  });
  const toolError = sent.find(frame => frame.kind === 'tool_error');
  assert.equal(toolError.request_id, 'r2');
  assert.match(toolError.error.message, /nope/);
  assert.ok(sent.some(frame => frame.kind === 'heartbeat'), 'heartbeat frames flow');
  listeners.get('message')?.({ data: JSON.stringify({ protocol_version: 1, kind: 'connector_revoked', connector_id: 'conn_9' }) } as never);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(dropped, ['conn_9'], 'revocation frame stops that connector session');
  link.stop();
  assert.equal(link.status().connected, false);
});

test('the Edge link turns a workspace-root failure into a structured tool_error', async () => {
  const sent: any[] = [];
  const listeners = new Map<string, (event: never) => void>();
  const socket: EdgeLinkSocket = {
    send: data => sent.push(JSON.parse(data)),
    close: () => listeners.get('close')?.({ code: 1000 } as never),
    addEventListener: (type, listener) => { listeners.set(type, listener); },
  };
  const identity = {
    version: 1 as const, edgeOrigin: 'https://edge.example', deviceId: 'dev_2', workstationId: 'dev_2',
    credentialId: 'cred_2', deviceSecret: 'devsec_test', publicKey: 'x', publicKeyFingerprint: 'y',
    privateKeyPem: '', publicKeyBound: true, name: 'office', enrolledAt: 1,
  };
  const recorded: string[] = [];
  const link = new EdgeLink({
    identity: () => identity,
    workspaceRootIds: () => { throw new Error('database busy at C:\\Users\\owner\\Papilot\\papilot.sqlite'); },
    service: {
      call: async () => { throw new Error('should not be reached'); },
      recordFailure: (tool: string) => { recorded.push(tool); return {} as never; },
    },
    version: '9.9.9',
    socketFactory: () => socket,
    heartbeatMs: 60_000,
  });
  let unhandled: unknown = null;
  const onUnhandled = (reason: unknown) => { unhandled = reason; };
  process.on('unhandledRejection', onUnhandled);
  try {
    link.start();
    listeners.get('open')?.({} as never);
    listeners.get('message')?.({ data: JSON.stringify({ protocol_version: 1, kind: 'tool_request', request_id: 'r9', tool: 'project_list', args: {}, connector_id: 'conn_9' }) } as never);
    await new Promise(resolve => setTimeout(resolve, 30));
  } finally {
    process.off('unhandledRejection', onUnhandled);
    link.stop();
  }
  assert.equal(unhandled, null, 'a root lookup failure must not become an unhandled rejection');
  const errorFrame = sent.find(frame => frame.kind === 'tool_error');
  assert.ok(errorFrame, 'the Edge gets a tool_error instead of timing out');
  assert.equal(errorFrame.request_id, 'r9');
  assert.match(errorFrame.error.message, /at step "list projects": database busy at <path>/);
  assert.match(errorFrame.error.message, /Next:/);
  assert.ok(!errorFrame.error.message.includes('C:\\Users'), 'no absolute path reaches the Edge');
  assert.deepEqual(recorded, ['project_list'], 'health records the pre-call failure');
});

test('operator CLI argument rules: one request id, code never in argv', () => {
  assert.equal(validateRequestId('req_abc-123'), 'req_abc-123');
  assert.throws(() => validateRequestId(undefined), /exactly one/);
  assert.throws(() => validateRequestId('bad id!'), /valid/);
  assert.throws(() => validateRequestId('x'.repeat(257)), /valid/);
  assert.throws(() => assertNoCodeFlag(['approve', 'req_1', '--code', '123456']), /interactively/);
  assert.throws(() => assertNoCodeFlag(['--code=123456']), /interactively/);
  assertNoCodeFlag(['approve', 'req_1']);
});
