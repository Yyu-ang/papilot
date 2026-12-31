import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Codex } from '../src/server/codex.ts';
import type { ReviewClient } from '../src/server/review.ts';
import { EdgeDeviceClient, type EdgeFetch } from '../src/server/edge-device.ts';
import type { Listener } from '../src/server/access.ts';
import { CliRpcServer } from '../src/server/cli-rpc.ts';
import { LanAccess } from '../src/server/lan.ts';
import { bindLocalPort } from '../src/server/local-port.ts';
import { portFile, readSavedPort, recordPort, writePortFile } from '../desktop/port-file.ts';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-mcp-settings-'));
process.env.PAPILOT_DATA = data;
const { buildApp, gitQueue } = await import('../src/server/app.ts');
const { Store } = await import('../src/server/store.ts');
const { Workspace } = await import('../src/server/workspace.ts');
const { Manuscripts } = await import('../src/server/manuscript.ts');

const LOCAL = { host: '127.0.0.1:7274', 'content-type': 'application/json' };
const OWNER = { ...LOCAL, origin: 'http://127.0.0.1:7274', 'x-papilot-token': 'local-csrf' };
class FakeAgent extends EventEmitter { ready = false; async request() { return {}; } respond() {} reject() {} close() {} }

// A fake Edge speaking the herdr-mcp device routes.
function fakeEdge() {
  const calls: { url: string; method: string; headers: Record<string, string>; body: any }[] = [];
  let pendingRows: Record<string, unknown>[] = [{
    request_id: 'req_abc', connector_id: 'conn_pending', client_id: 'dcr-1', client_name: 'ChatGPT',
    status: 'pending', attempts: 0, created_at_ms: 1_700_000_000_000, expires_at_ms: 1_700_000_600_000,
    approval_code_hash: 'must-not-leak', resume_hash: 'must-not-leak',
  }, {
    request_id: 'req_xyz', connector_id: 'conn_pending2', client_id: 'dcr-2', client_name: 'Claude',
    status: 'pending', attempts: 0, created_at_ms: 1_700_000_100_000, expires_at_ms: 1_700_000_700_000,
  }];
  const fetchImpl: EdgeFetch = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, method: init.method, headers: init.headers, body });
    const reply = (payload: unknown, status = 200) => ({ ok: status < 300, status, json: async () => payload });
    if (url.endsWith('/devices/pairings/consume')) {
      return body.code === '123456'
        ? reply({ ok: true, device_id: 'dev_1', workstation_id: 'dev_1', credential_id: 'cred_1', device_secret: 'devsec_test' })
        : reply({ ok: false, code: 'pairing_rejected' }, 401);
    }
    if (url.endsWith('/auth/challenge')) return reply({ ok: true, challenge_id: 'chl_1', nonce: 'nonce_1' });
    if (url.endsWith('/devices/self-claim')) return reply({ ok: true });
    if (url.endsWith('/devices/pairings')) return reply({ ok: true, pairing_id: 'pair_new', code: '654321', expires_at_ms: Date.now() + 600_000 });
    if (url.endsWith('/connectors') && init.method === 'GET') {
      return reply({ ok: true, connectors: [], pending: pendingRows, audit: [] });
    }
    if (url.endsWith('/connectors/approve')) {
      if (body.code !== '246810') return reply({ ok: false, code: 'invalid_code' }, 401);
      pendingRows = pendingRows.filter(row => row.request_id !== body.request_id);
      return reply({ ok: true, connector_id: 'conn_1' });
    }
    if (url.endsWith('/connectors/cancel')) {
      pendingRows = pendingRows.filter(row => row.request_id !== body.request_id);
      return reply({ ok: true });
    }
    return reply({ ok: false, code: 'not_found' }, 404);
  };
  return { calls, fetchImpl };
}

async function fixture(options: { listener?: Listener; dataDir?: string; lan?: boolean } = {}) {
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-mcp-settings-dist-'));
  fs.writeFileSync(path.join(dist, 'index.html'), '<html>app</html>');
  const store = new Store(':memory:');
  const paper = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-thesis-'));
  store.saveProject({ id: 'thesis', name: 'Thesis', path: paper, createdAt: 1 });
  store.saveProject({ id: 'home-paper', name: 'Home', path: os.homedir(), createdAt: 1 });
  const review: ReviewClient = { url: 'http://127.0.0.1:9', token: 'review-token', get: async () => ({}) as any, post: async () => ({}) as any };
  const workspace = new Workspace(store, new FakeAgent() as unknown as Codex, async () => review, {});
  const edge = fakeEdge();
  const edgeData = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-edge-device-'));
  const dataDir = options.dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-mcp-settings-data-'));
  const listener: Listener = options.listener ?? { kind: 'local' as const, port: 7274, publicOrigin: 'http://127.0.0.1:7274', owner: 'owner@example', configuredPort: 7274, portConflict: null };
  const lan = options.lan ? new LanAccess(dataDir, () => listener.port) : undefined;
  const app = await buildApp({
    store, workspace, manuscripts: new Manuscripts(), csrf: 'local-csrf', serialGit: gitQueue(), dist, version: '9.9.9',
    listener,
    ...(lan ? { lan } : {}),
    edgeDevice: new EdgeDeviceClient(edgeData, edge.fetchImpl),
  });
  const post = (url: string, payload: unknown, headers = OWNER) => app.inject({ method: 'POST', url, headers, payload: payload as never });
  const mcp = (token: string | null, payload: unknown) => app.inject({
    method: 'POST', url: '/mcp', payload: payload as never,
    headers: token === null ? LOCAL : { ...LOCAL, authorization: `Bearer ${token}` },
  });
  return { app, store, workspace, post, mcp, edge, edgeData, listener, dataDir, lan };
}

test('switches default local on / remote off, and workspace roots bound the local endpoint', async t => {
  const { app, workspace, post, mcp } = await fixture();
  t.after(() => app.close());
  const initial = (await app.inject({ url: '/api/mcp-settings', headers: LOCAL })).json();
  assert.equal(initial.localEnabled, true);
  assert.equal(initial.remoteEnabled, false);
  assert.equal(initial.workspaceAllPapers, true, 'all papers reachable by default');
  assert.deepEqual(initial.workspaceRootIds, ['thesis'], 'unsafe HOME paper excluded from the default');
  assert.match(initial.workspaceRootsError, /Excluded/);
  assert.equal(initial.edge.enrolled, false);
  assert.equal(initial.toolHealth.ok, true, 'no tool failures yet');
  assert.equal(initial.staticBearer.configured, false);
  assert.equal(initial.localEndpoint, 'http://127.0.0.1:7274/mcp');
  assert.equal(initial.localMcpPort, 7274);
  assert.equal(initial.configuredLocalMcpPort, 7274);
  assert.equal(initial.localMcpPortConflict, null);
  assert.deepEqual(initial.endpoints, ['http://127.0.0.1:7274/mcp']);
  assert.equal(workspace.localMcpEnabled(), true);

  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
  assert.equal((await mcp(null, ping)).statusCode, 403, 'remote off refuses loopback too');
  await post('/api/mcp-settings', { remoteEnabled: true, workspaceRootIds: ['thesis'] });
  assert.equal((await mcp(null, ping)).statusCode, 200);

  const failedRead = await mcp(null, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'source_read', arguments: { projectId: 'thesis', file: 'missing.tex' } } });
  const failedText = (failedRead.json() as any).result.content[0].text;
  assert.equal((failedRead.json() as any).result.isError, true);
  assert.match(failedText, /at step "read source file"/, 'client sees which step failed');
  assert.match(failedText, /Next:/, 'client sees the next action');
  assert.ok(!failedText.includes('could not complete this tool call. Its audit log'), 'no generic failure text');
  const degraded = (await app.inject({ url: '/api/mcp-settings', headers: LOCAL })).json();
  assert.equal(degraded.toolHealth.ok, false, 'settings reflect the failed tool call');
  assert.equal(degraded.toolHealth.lastError.tool, 'source_read');
  assert.match(degraded.toolHealth.lastError.message, /at step "read source file"/);
  await mcp(null, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'project_list', arguments: {} } });
  const recovered = (await app.inject({ url: '/api/mcp-settings', headers: LOCAL })).json();
  assert.equal(recovered.toolHealth.ok, true, 'a later success restores tool health');
  assert.equal(recovered.toolHealth.consecutiveFailures, 0);
  assert.equal(workspace.localMcpEnabled(), true, 'remote switch does not touch local');
  await post('/api/mcp-settings', { localEnabled: false });
  assert.equal(workspace.localMcpEnabled(), false);
  assert.equal((await mcp(null, ping)).statusCode, 200, 'local switch does not touch remote');

  // Unknown papers and unsafe folders are refused as workspace roots.
  assert.equal((await post('/api/mcp-settings', { workspaceRootIds: ['nope'] })).statusCode, 400);
  const homeRoot = await post('/api/mcp-settings', { workspaceRootIds: ['home-paper'] });
  assert.equal(homeRoot.statusCode, 400);
  assert.match(homeRoot.json().error, /HOME/);
});

test('an occupied desktop port keeps its owner and reports configured vs actual', async t => {
  const owner = http.createServer((_request, response) => response.end('owner'));
  await new Promise<void>(resolve => owner.listen(0, '127.0.0.1', resolve));
  const occupied = (owner.address() as { port: number }).port;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-mcp-port-'));
  const file = portFile(dataDir, { kind: 'native' });
  writePortFile(file, occupied);
  const listener: Listener = { kind: 'local', port: occupied, publicOrigin: '', owner: '', configuredPort: occupied, portConflict: null };
  const { app } = await fixture({ listener, dataDir });
  t.after(async () => {
    await app.close();
    owner.closeAllConnections?.();
    await new Promise<void>(resolve => owner.close(() => resolve()));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const binding = await bindLocalPort({ requestedPort: occupied, configuredPort: occupied, desktop: true, listen: port => app.listen({ host: '127.0.0.1', port }) });
  listener.port = Number(new URL(binding.url).port);
  listener.configuredPort = binding.configuredPort;
  listener.portConflict = binding.conflict;

  assert.notEqual(listener.port, occupied, 'desktop launch falls back to another port');
  assert.deepEqual(binding.conflict, { configuredPort: occupied, boundPort: listener.port, reason: 'in-use' });
  assert.equal(owner.listening, true, 'owner socket stays listening');
  assert.equal(await fetch(`http://127.0.0.1:${occupied}/`).then(response => response.text()), 'owner', 'owner still answers');

  const recorded = recordPort(file, readSavedPort(file), listener.port);
  assert.deepEqual(recorded, { saved: occupied, written: false, conflict: true });
  assert.deepEqual(readSavedPort(file), { state: 'saved', port: occupied }, 'saved preference must not change');

  const state = await fetch(`http://127.0.0.1:${listener.port}/api/mcp-settings`).then(response => response.json()) as Record<string, any>;
  assert.equal(state.localMcpPort, listener.port);
  assert.equal(state.configuredLocalMcpPort, occupied);
  assert.equal(state.localEndpoint, `http://127.0.0.1:${listener.port}/mcp`);
  assert.deepEqual(state.localMcpPortConflict, { configuredPort: occupied, boundPort: listener.port, reason: 'in-use' });
});

test('a saved desktop port is reused on reload and recovers once it is free', async t => {
  const probe = http.createServer();
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
  const savedPort = (probe.address() as { port: number }).port;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-mcp-port-reload-'));
  const file = portFile(dataDir, { kind: 'native' });
  writePortFile(file, savedPort);
  const saved = readSavedPort(file);
  assert.deepEqual(saved, { state: 'saved', port: savedPort });
  const configured = saved.state === 'saved' ? saved.port : null;
  const listener: Listener = { kind: 'local', port: savedPort, publicOrigin: '', owner: '', configuredPort: configured, portConflict: null };
  const { app } = await fixture({ listener, dataDir });
  t.after(async () => {
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const binding = await bindLocalPort({ requestedPort: configured!, configuredPort: configured, desktop: true, listen: port => app.listen({ host: '127.0.0.1', port }) });
  listener.port = Number(new URL(binding.url).port);
  listener.configuredPort = binding.configuredPort;
  listener.portConflict = binding.conflict;
  assert.equal(listener.port, savedPort, 'saved port is reused after reload/upgrade');
  assert.equal(binding.conflict, null);
  assert.deepEqual(recordPort(file, saved, listener.port), { saved: savedPort, written: false, conflict: false });

  const state = await fetch(`http://127.0.0.1:${listener.port}/api/mcp-settings`).then(response => response.json()) as Record<string, any>;
  assert.equal(state.localMcpPort, savedPort);
  assert.equal(state.configuredLocalMcpPort, savedPort);
  assert.equal(state.localMcpPortConflict, null);
  assert.equal(state.localEndpoint, `http://127.0.0.1:${savedPort}/mcp`);
});

test('local MCP port is distinct from the LAN and CLI RPC ports', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-mcp-ports-'));
  fs.writeFileSync(path.join(dataDir, 'lan.json'), JSON.stringify({ enabled: false, port: 7391, devices: [] }));
  const listener: Listener = { kind: 'local', port: 7381, publicOrigin: '', owner: '', configuredPort: 7381, portConflict: null };
  const { app } = await fixture({ listener, dataDir, lan: true });
  const rpcData = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-mcp-rpc-'));
  const rpc = new CliRpcServer({ dataDir: rpcData, runtimeKind: 'desktop', dispatch: async () => ({}) });
  assert.equal(await rpc.start(), true);
  const rpcPort = rpc.address.port;
  assert.equal((JSON.parse(fs.readFileSync(path.join(rpcData, 'cli.json'), 'utf8')) as { port: number }).port, rpcPort);
  t.after(async () => {
    await rpc.close();
    await app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(rpcData, { recursive: true, force: true });
  });

  const headers = { host: '127.0.0.1:7381', origin: 'http://127.0.0.1:7381', 'content-type': 'application/json', 'x-papilot-token': 'local-csrf' };
  const state = (await app.inject({ url: '/api/mcp-settings', headers })).json() as Record<string, any>;
  const lan = (await app.inject({ url: '/api/lan', headers })).json() as Record<string, any>;
  assert.equal(state.localMcpPort, 7381);
  assert.equal(state.localEndpoint, 'http://127.0.0.1:7381/mcp');
  assert.equal(lan.port, 7391);
  assert.notEqual(rpcPort, 7381);
  assert.notEqual(rpcPort, 7391);
  assert.ok(!JSON.stringify(state).includes(`:${rpcPort}`), 'the ephemeral CLI RPC port never appears in MCP settings');

  const changed = (await app.inject({ method: 'POST', url: '/api/lan', headers, payload: { port: 7392 } })).json() as Record<string, any>;
  assert.equal(changed.port, 7392);
  const after = (await app.inject({ url: '/api/mcp-settings', headers })).json() as Record<string, any>;
  assert.equal(after.localMcpPort, 7381);
  assert.equal(after.localEndpoint, 'http://127.0.0.1:7381/mcp');
});

test('the static bearer is generated once, rotated and revoked from Settings', async t => {
  const { app, post, mcp } = await fixture();
  t.after(() => app.close());
  await post('/api/mcp-settings', { remoteEnabled: true, workspaceRootIds: ['thesis'] });
  const created = (await post('/api/mcp-settings/static-bearer/rotate', {})).json();
  assert.ok(created.staticBearerSecret, 'secret shown once at generation');
  assert.equal(created.staticBearer.configured, true);
  assert.ok(Number.isFinite(created.staticBearer.expiresAt) && created.staticBearer.expiresAt > Date.now(), 'finite default expiry');
  assert.equal((await post('/api/mcp-settings/static-bearer/rotate', { expiresAt: null })).statusCode, 400);
  assert.equal((await post('/api/mcp-settings/static-bearer/rotate', { expiresAt: Date.now() - 1 })).statusCode, 400);
  assert.equal((await post('/api/mcp-settings/static-bearer/rotate', { expiresAt: 'soon' })).statusCode, 400);
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
  assert.equal((await mcp(created.staticBearerSecret, ping)).statusCode, 200);
  const state = (await app.inject({ url: '/api/mcp-settings', headers: LOCAL })).json();
  assert.ok(!JSON.stringify(state).includes(created.staticBearerSecret), 'state never repeats the secret');
  const rotated = (await post('/api/mcp-settings/static-bearer/rotate', {})).json();
  assert.equal((await mcp(created.staticBearerSecret, ping)).statusCode, 401, 'rotation kills the old secret');
  assert.equal((await mcp(rotated.staticBearerSecret, ping)).statusCode, 200);
  await post('/api/mcp-settings/static-bearer/revoke', {});
  assert.equal((await mcp(rotated.staticBearerSecret, ping)).statusCode, 401);
});

test('device enrollment and pairing go through the Edge client', async t => {
  const { app, post, edge, edgeData } = await fixture();
  t.after(() => app.close());
  const enrolled = (await post('/api/mcp-settings/device/enroll', {
    pairingAddress: 'https://edge.example/pair#pair_abc', code: '123456', name: 'office',
  })).json();
  assert.equal(enrolled.edge.enrolled, true);
  assert.equal(enrolled.edge.deviceId, 'dev_1');
  assert.equal(enrolled.edge.origin, 'https://edge.example');
  assert.deepEqual(enrolled.endpoints, ['http://127.0.0.1:7274/mcp', 'https://edge.example/mcp']);
  const consume = edge.calls.find(call => call.url.endsWith('/devices/pairings/consume'));
  assert.deepEqual(consume?.body, { pairing_id: 'pair_abc', code: '123456', name: 'office' });
  const identity = JSON.parse(fs.readFileSync(path.join(edgeData, 'edge-device.json'), 'utf8'));
  assert.equal(identity.publicKeyBound, true, 'Ed25519 key bound via self-claim');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(edgeData, 'edge-device.json')).mode & 0o777, 0o600);
  }
  const pairing = (await post('/api/mcp-settings/device/pairing', {})).json();
  assert.equal(pairing.pairingId, 'pair_new');
  assert.equal(pairing.code, '654321');
  assert.equal(pairing.pairingAddress, 'https://edge.example/pair#pair_new');
  const create = edge.calls.find(call => call.url.endsWith('/devices/pairings'));
  assert.equal(create?.headers.authorization, 'Bearer devsec_test');
  assert.equal(create?.headers['x-papilot-workstation'], 'dev_1');
});

test('pending connectors approve and reject inside Settings with the enrolled-device credential', async t => {
  const { app, post, edge } = await fixture();
  t.after(() => app.close());
  // Not enrolled yet: empty list, no Edge call needed.
  const before = (await app.inject({ url: '/api/mcp-settings/connectors', headers: LOCAL })).json();
  assert.deepEqual(before, { enrolled: false, pending: [], connectors: [] });
  await post('/api/mcp-settings/device/enroll', {
    pairingAddress: 'https://edge.example/pair#pair_abc', code: '123456', name: 'office',
  });
  const listed = (await app.inject({ url: '/api/mcp-settings/connectors', headers: LOCAL })).json();
  assert.equal(listed.enrolled, true);
  assert.equal(listed.pending.length, 2);
  assert.deepEqual(listed.pending[0], {
    requestId: 'req_abc', clientName: 'ChatGPT', status: 'pending',
    createdAt: 1_700_000_000_000, expiresAt: 1_700_000_600_000,
  }, 'only display fields forwarded, hashes stripped');
  // Wrong code is refused by the Edge and the request stays pending.
  assert.equal((await post('/api/mcp-settings/connectors/approve', { requestId: 'req_abc', code: '000000' })).statusCode, 400);
  assert.equal((await app.inject({ url: '/api/mcp-settings/connectors', headers: LOCAL })).json().pending.length, 2);
  // Malformed input never reaches the Edge.
  assert.equal((await post('/api/mcp-settings/connectors/approve', { requestId: 'req_abc', code: '12' })).statusCode, 400);
  assert.equal((await post('/api/mcp-settings/connectors/approve', { requestId: '../etc', code: '246810' })).statusCode, 400);
  // Right code approves through the device credential.
  assert.equal((await post('/api/mcp-settings/connectors/approve', { requestId: 'req_abc', code: '246810' })).statusCode, 200);
  const approve = edge.calls.find(call => call.url.endsWith('/connectors/approve') && call.body.code === '246810');
  assert.match(approve?.headers.authorization ?? '', /^Bearer devsec_/);
  assert.equal(approve?.headers['x-papilot-workstation'], 'dev_1');
  assert.equal((await app.inject({ url: '/api/mcp-settings/connectors', headers: LOCAL })).json().pending.length, 1);
  // Reject cancels the other request.
  assert.equal((await post('/api/mcp-settings/connectors/cancel', { requestId: 'req_xyz' })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/mcp-settings/connectors', headers: LOCAL })).json().pending.length, 0);
});

test('MCP settings are refused away from this computer', async t => {
  const { app, post } = await fixture();
  t.after(() => app.close());
  const remote = { host: 'example.com', 'content-type': 'application/json', origin: 'https://example.com', 'x-papilot-token': 'local-csrf' };
  assert.equal((await post('/api/mcp-settings/edge/reconnect', {}, remote)).statusCode, 403);
  assert.equal((await app.inject({ url: '/api/mcp-settings', headers: remote })).statusCode, 403);
  assert.equal((await post('/api/mcp-settings/static-bearer/rotate', {}, remote)).statusCode, 403);
  assert.equal((await post('/api/mcp-settings/device/enroll', { pairingId: 'x', code: '123456' }, remote)).statusCode, 403);
  assert.equal((await app.inject({ url: '/api/mcp-settings/connectors', headers: remote })).statusCode, 403);
  assert.equal((await post('/api/mcp-settings/connectors/approve', { requestId: 'req_abc', code: '246810' }, remote)).statusCode, 403);
  assert.equal((await post('/api/mcp-settings/connectors/cancel', { requestId: 'req_abc' }, remote)).statusCode, 403);
  const lan = { ...OWNER, 'x-papilot-lan-proxy': '1' };
  assert.equal((await app.inject({ url: '/api/mcp-settings', headers: lan })).statusCode, 403, 'LAN-forwarded settings refused');
  assert.equal((await post('/api/mcp-settings/edge/reconnect', {}, OWNER)).statusCode, 200, 'local reconnect reports the current connection state');
});

test('default all-papers scope, explicit subset and existing sessions across the remote switch', async t => {
  const { app, store, post, mcp } = await fixture();
  t.after(() => app.close());
  store.saveProject({ id: 'paper2', name: 'Paper Two', path: fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-paper2-')), createdAt: 1 });
  const initial = (await app.inject({ url: '/api/mcp-settings', headers: LOCAL })).json();
  assert.equal(initial.workspaceAllPapers, true, 'all valid papers are reachable by default');
  assert.deepEqual(initial.workspaceRootIds, ['thesis', 'paper2'], 'HOME paper excluded from default scope');
  await post('/api/mcp-settings', { remoteEnabled: true });
  const created = (await post('/api/mcp-settings/static-bearer/rotate', {})).json();
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
  const listedIds = async (token: string | null) => {
    const listed = (await mcp(token, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'project_list', arguments: {} } })).json().result;
    assert.equal(listed.isError, false);
    return JSON.parse(listed.content[0].text).map((paper: { id: string }) => paper.id);
  };
  assert.equal((await mcp(null, ping)).statusCode, 200, 'trusted local loopback works');
  assert.deepEqual(await listedIds(created.staticBearerSecret), ['thesis', 'paper2'], 'default all reachable');
  await post('/api/mcp-settings', { workspaceRootIds: ['thesis'] });
  assert.deepEqual(await listedIds(created.staticBearerSecret), ['thesis'], 'explicit subset restricts');  await post('/api/mcp-settings', { remoteEnabled: false });
  assert.equal((await mcp(created.staticBearerSecret, ping)).statusCode, 403, 'existing static bearer is refused while off');
  assert.equal((await mcp(null, ping)).statusCode, 403, 'existing loopback access is refused while off');
  await post('/api/mcp-settings', { remoteEnabled: true });
  assert.equal((await mcp(created.staticBearerSecret, ping)).statusCode, 200, 'existing static bearer works once remote is back on');
  assert.equal((await mcp(null, ping)).statusCode, 200, 'loopback works once remote is back on');
});