import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildApp, gitQueue } from '../src/server/app.ts';
import { buildActivityReport } from '../src/server/activity.ts';
import { Memory } from '../src/server/memory.ts';
import { SkillLibrary } from '../src/server/skill-library.ts';
import {
  clerkFrontendApiFromPublishableKey,
  DEFAULT_PROD_CLERK_PUBLISHABLE_KEY,
  DEFAULT_PROD_OAUTH_CLIENT_ID,
  DEFAULT_PROD_RELAY_URL,
  DEFAULT_STAGING_RELAY_URL,
  parseDotEnv,
  readConnectPublicConfig,
  readEnvWithFiles,
} from '../src/server/connect/config.ts';
import {
  computeDpopJwkThumbprint,
  loadOrCreateEnvironmentIdentity,
  RELAY_HEALTH_REQUEST_TYP,
  RELAY_HEALTH_RESPONSE_TYP,
  RELAY_LINK_PROOF_TYP,
  RELAY_MINT_REQUEST_TYP,
  RELAY_MINT_RESPONSE_TYP,
  signDpopProof,
  signRelayJwt,
  verifyDpopProof,
  verifyRelayJwt,
  type DpopPublicJwk,
} from '../src/server/connect/crypto.ts';
import type { CloudflaredBinaryStatus, TunnelRuntimeStatus, TunnelSupervisor } from '../src/server/connect/cloudflared.ts';
import { ConnectOAuthManager } from '../src/server/connect/oauth.ts';
import {
  deriveRemoteCsrf,
  normalizeRemoteHttpsBaseUrl,
  RemoteEnvironmentProxy,
  resolvePublicRemoteAddresses,
  validateRemoteProxyRequestUrl,
} from '../src/server/connect/remote-proxy.ts';
import { ConnectService } from '../src/server/connect/service.ts';
import { ConnectStore, type RelayManagedEndpointRuntimeConfig } from '../src/server/connect/store.ts';
import { createRuntime } from '../src/server/runtime.ts';
import { authorize, isLocalRequest } from '../src/server/security.ts';

function generateEd25519Pem() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString().trim(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString().trim(),
  };
}

function generateDpopKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' }) as Record<string, string>;
  const publicJwk: DpopPublicJwk = { kty: 'EC', crv: 'P-256', x: jwk.x!, y: jwk.y! };
  return {
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicJwk,
    thumbprint: computeDpopJwkThumbprint(publicJwk),
  };
}

class FakeTunnelSupervisor implements TunnelSupervisor {
  activeConfig: RelayManagedEndpointRuntimeConfig | null = null;
  closed = false;
  cloudflared: CloudflaredBinaryStatus = { available: true, executablePath: '/usr/local/bin/cloudflared', source: 'path', version: '2026.10.4' };

  async applyConfig(config: RelayManagedEndpointRuntimeConfig | null): Promise<TunnelRuntimeStatus> {
    this.activeConfig = config;
    return this.status();
  }

  status(): TunnelRuntimeStatus {
    return {
      state: this.activeConfig ? 'connected' : 'disabled',
      pid: this.activeConfig ? 4242 : null,
      protocol: this.activeConfig ? 'quic' : null,
      readyConnections: this.activeConfig ? 4 : 0,
      tunnelId: this.activeConfig?.tunnelId ?? null,
      tunnelName: this.activeConfig?.tunnelName ?? null,
      error: null,
      cloudflared: this.cloudflared,
    };
  }

  async installBinary(): Promise<CloudflaredBinaryStatus> {
    this.cloudflared = { available: true, executablePath: '/tmp/managed/cloudflared', source: 'managed', version: '2026.10.4' };
    return this.cloudflared;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.activeConfig = null;
  }
}

test('workspace polls never run or wait for the Connect binary probe', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-startup-'));
  const started = path.join(dataDir, 'probes');
  const release = path.join(dataDir, 'release');
  const script = path.join(dataDir, 'version.cjs');
  const win = process.platform === 'win32';
  const binary = path.join(dataDir, win ? 'cloudflared.cmd' : 'cloudflared');
  fs.writeFileSync(script, `
    const fs = require('node:fs');
    fs.appendFileSync(${JSON.stringify(started)}, '1');
    const timer = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(release)})) return;
      clearInterval(timer);
      console.log('cloudflared version 2026.10.4');
    }, 20);
  `);
  fs.writeFileSync(binary, win ? `@echo off\r\n"${process.execPath}" "${script}"\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`, { mode: 0o755 });
  const runtime = await createRuntime(dataDir);
  const listener = { kind: 'local' as const, port: 7274, publicOrigin: '', owner: '' };
  const connect = new ConnectService({
    dataDir, version: 'test', getLocalOrigin: () => 'http://127.0.0.1:7274',
    env: { ...process.env, PAPILOT_CLOUDFLARED_PATH: binary },
  });
  const app = await buildApp({ ...runtime, listener, connect, csrf: 'test', serialGit: gitQueue(), dist: null, version: 'test' });
  t.after(async () => {
    fs.writeFileSync(release, '');
    await connect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const get = async (url: string) => {
    const res = await app.inject({ method: 'GET', url, headers: { host: '127.0.0.1:7274' } });
    assert.equal(res.statusCode, 200);
    return res.json();
  };
  const initial = await get('/api/state');
  assert.equal(fs.existsSync(started), false, 'Opening a workspace should not launch cloudflared');
  assert.equal(initial.connect.tunnel.cloudflared.available, null);

  // Hold an explicit check open until unrelated requests have completed.
  const checks = Promise.all([get('/api/connect/status'), get('/api/connect/status')]);
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(started) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(fs.existsSync(started));
  await get('/api/health');
  assert.equal((await get('/api/state')).connect.tunnel.cloudflared.available, null);
  fs.writeFileSync(release, '');
  for (const check of await checks) assert.equal(check.tunnel.cloudflared.version, '2026.10.4');
  assert.equal((await get('/api/state')).connect.tunnel.cloudflared.source, 'override');
  assert.equal(fs.readFileSync(started, 'utf8'), '1', 'Concurrent checks share one probe');
});

test('Connect config parses .env precedence and decodes Clerk publishable keys', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-env-'));
  try {
    const pk = 'pk_test_dXNhYmxlLXRvdWNhbi0xMjUyLmNsZXJrLmFjY291bnRzLmRldiQ';
    assert.deepEqual(clerkFrontendApiFromPublishableKey(pk), {
      hostname: 'usable-toucan-1252.clerk.accounts.dev',
      url: 'https://usable-toucan-1252.clerk.accounts.dev',
    });

    const prodDefaults = readConnectPublicConfig({});
    assert.equal(prodDefaults.enabled, true);
    assert.equal(prodDefaults.clerkPublishableKey, DEFAULT_PROD_CLERK_PUBLISHABLE_KEY);
    assert.equal(prodDefaults.relayUrl, DEFAULT_PROD_RELAY_URL);
    assert.equal(prodDefaults.clerkOAuthClientId, DEFAULT_PROD_OAUTH_CLIENT_ID);
    assert.equal(readConnectPublicConfig({ PAPILOT_CONNECT_DISABLED: '1' }).enabled, false);
    assert.equal(readConnectPublicConfig({ PAPILOT_CONNECT_ENABLED: '0' }).enabled, false);
    assert.equal(readConnectPublicConfig({ PAPILOT_CLERK_PUBLISHABLE_KEY: 'invalid-key' }).enabled, false);
    const defaultEnabled = readConnectPublicConfig({ PAPILOT_CLERK_PUBLISHABLE_KEY: pk });
    assert.equal(defaultEnabled.enabled, true);
    assert.equal(defaultEnabled.relayUrl, DEFAULT_STAGING_RELAY_URL);
    assert.equal(defaultEnabled.clerkJwtTemplate, 'papilot-relay');

    // Insecure relay URLs are rejected.
    const insecure = readConnectPublicConfig({ PAPILOT_CLERK_PUBLISHABLE_KEY: pk, PAPILOT_RELAY_URL: 'http://relay.example.com' });
    assert.equal(insecure.enabled, false);

    // Precedence: process env > .env.local > .env
    fs.writeFileSync(path.join(dir, '.env'), `PAPILOT_CLERK_PUBLISHABLE_KEY=${pk}\nPAPILOT_RELAY_URL=https://relay.papilot.ai\n`);
    fs.writeFileSync(path.join(dir, '.env.local'), 'PAPILOT_RELAY_URL=https://relay-staging.papilot.ai\n');
    const merged = readEnvWithFiles(dir, { PAPILOT_CLERK_JWT_TEMPLATE: 'custom-tpl' });
    const cfg = readConnectPublicConfig(merged);
    assert.equal(cfg.relayUrl, 'https://relay-staging.papilot.ai');
    assert.equal(cfg.clerkJwtTemplate, 'custom-tpl');
    assert.deepEqual(parseDotEnv('export FOO="bar"\n# comment\nBAZ=qux # trailing'), { FOO: 'bar', BAZ: 'qux' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Ed25519 Relay JWT and ES256 DPoP proofs verify and reject tampering', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-crypto-'));
  try {
    const first = loadOrCreateEnvironmentIdentity(dir);
    const second = loadOrCreateEnvironmentIdentity(dir);
    assert.deepEqual(first, second);
    assert.match(first.environmentId, /^env_[a-f0-9]{32}$/);

    const now = Math.floor(Date.now() / 1000);
    const jwt = signRelayJwt({
      privateKeyPem: first.privateKeyPem,
      typ: RELAY_LINK_PROOF_TYP,
      payload: {
        iss: `t3-env:${first.environmentId}`,
        aud: 'https://relay-staging.papilot.ai',
        sub: first.environmentId,
        jti: randomUUID(),
        iat: now,
        exp: now + 120,
      },
    });
    const ok = verifyRelayJwt({
      publicKeyPem: first.publicKeyPem,
      token: jwt,
      typ: RELAY_LINK_PROOF_TYP,
      issuer: `t3-env:${first.environmentId}`,
      audience: 'https://relay-staging.papilot.ai',
      nowSeconds: now,
    });
    assert.equal(ok.ok, true);

    const wrongTyp = verifyRelayJwt({
      publicKeyPem: first.publicKeyPem,
      token: jwt,
      typ: RELAY_MINT_REQUEST_TYP,
      issuer: `t3-env:${first.environmentId}`,
      audience: 'https://relay-staging.papilot.ai',
      nowSeconds: now,
    });
    assert.equal(wrongTyp.ok, false);

    // DPoP proof checks
    const clientKey = generateDpopKeyPair();
    const otherKey = generateDpopKeyPair();
    const proof = signDpopProof({
      privateKeyPem: clientKey.privateKeyPem,
      publicJwk: clientKey.publicJwk,
      method: 'POST',
      url: 'https://staging-abc.papilot.app/api/connect/session?ignored=1',
      accessToken: 'pcs_sample_token',
      iat: now,
    });
    const dpopOk = verifyDpopProof({
      proof,
      method: 'POST',
      url: 'https://staging-abc.papilot.app/api/connect/session',
      nowEpochSeconds: now,
      expectedThumbprint: clientKey.thumbprint,
      expectedAccessToken: 'pcs_sample_token',
    });
    assert.equal(dpopOk.ok, true);

    const wrongKey = verifyDpopProof({
      proof,
      method: 'POST',
      url: 'https://staging-abc.papilot.app/api/connect/session',
      nowEpochSeconds: now,
      expectedThumbprint: otherKey.thumbprint,
    });
    assert.equal(wrongKey.ok, false);
    if (!wrongKey.ok) assert.equal(wrongKey.code, 'key_mismatch');

    const wrongAth = verifyDpopProof({
      proof,
      method: 'POST',
      url: 'https://staging-abc.papilot.app/api/connect/session',
      nowEpochSeconds: now,
      expectedAccessToken: 'different_token',
    });
    assert.equal(wrongAth.ok, false);
    if (!wrongAth.ok) assert.equal(wrongAth.code, 'access_token_hash_mismatch');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Full Papilot Connect link, Relay health/mint, DPoP cookie & token exchange, and unlink', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-e2e-'));
  const relayKeys = generateEd25519Pem();
  const relayUrl = 'https://relay-staging.papilot.ai';
  const tunnelHost = 'staging-test123.papilot.app';
  const tunnelOrigin = `https://${tunnelHost}`;
  const cloudUserId = 'user_clerk_test_001';
  const tunnel = new FakeTunnelSupervisor();
  let linkedEnvPublicKey = '';
  let unlinkedOnRelay = false;
  let recoveryRegistered = false;
  let resolveRecoveryRegistered: (() => void) | null = null;
  const recoveryRegisteredPromise = new Promise<void>(resolve => { resolveRecoveryRegistered = resolve; });

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = (init?.method || 'GET').toUpperCase();
    const body = typeof init?.body === 'string' && init.body ? JSON.parse(init.body) : {};

    if (method === 'POST' && url === `${relayUrl}/v1/client/environment-link-challenges`) {
      assert.equal((init?.headers as Record<string, string>)?.Authorization, 'Bearer clerk_jwt_valid');
      const challenge = signRelayJwt({
        privateKeyPem: relayKeys.privateKeyPem,
        typ: 't3-link-challenge+jwt',
        payload: { iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300 },
      });
      return new Response(JSON.stringify({ challenge, expiresAt: new Date(Date.now() + 300_000).toISOString() }), { status: 200 });
    }

    if (method === 'POST' && url === `${relayUrl}/v1/client/environment-links`) {
      // Verify the environment-signed link proof exactly like infra/relay EnvironmentLinker does.
      assert.equal(body.managedTunnelsEnabled, true);
      const parts = String(body.proof).split('.');
      const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as {
        environmentId: string; environmentPublicKey: string; scopes: string[]; origin: { localHttpHost: string; localHttpPort: number };
      };
      const verified = verifyRelayJwt({
        publicKeyPem: payload.environmentPublicKey,
        token: body.proof,
        typ: RELAY_LINK_PROOF_TYP,
        issuer: `t3-env:${payload.environmentId}`,
        audience: relayUrl,
      });
      assert.equal(verified.ok, true);
      assert.ok(payload.scopes.includes('managed_tunnels'));
      assert.equal(payload.origin.localHttpHost, '127.0.0.1');
      linkedEnvPublicKey = payload.environmentPublicKey;
      return new Response(JSON.stringify({
        ok: true,
        cloudUserId,
        environmentId: payload.environmentId,
        endpoint: { httpBaseUrl: tunnelOrigin, wsBaseUrl: `wss://${tunnelHost}`, providerKind: 'cloudflare_tunnel' },
        endpointRuntime: { providerKind: 'cloudflare_tunnel', connectorToken: 'cf_token_secret', tunnelId: 'tun_123', tunnelName: 'staging-test123' },
        relayIssuer: relayUrl,
        environmentCredential: 'env_cred_secret',
        cloudMintPublicKey: relayKeys.publicKeyPem,
      }), { status: 200 });
    }

    if (method === 'POST' && url.endsWith('/tunnel/recovery')) {
      recoveryRegistered = true;
      resolveRecoveryRegistered?.();
      return new Response(JSON.stringify({ status: 'ready' }), { status: 200 });
    }

    if (method === 'DELETE' && url.includes('/v1/client/environment-links/')) {
      unlinkedOnRelay = true;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }

    return new Response(JSON.stringify({ error: 'unexpected_url', url }), { status: 404 });
  };

  const runtime = await createRuntime(dataDir);
  const csrf = 'csrf_test_token';
  const listener = { kind: 'local' as const, port: 7274, publicOrigin: '', owner: '' };
  const connect = new ConnectService({
    dataDir,
    version: '0.16.0',
    label: 'Lab MacBook',
    config: readConnectPublicConfig({
      PAPILOT_CLERK_PUBLISHABLE_KEY: 'pk_test_dXNhYmxlLXRvdWNhbi0xMjUyLmNsZXJrLmFjY291bnRzLmRldiQ',
      PAPILOT_RELAY_URL: relayUrl,
    }),
    getLocalOrigin: () => `http://127.0.0.1:${listener.port}`,
    fetcher: mockFetch,
    tunnel,
  });
  const app = await buildApp({
    listener,
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    connect,
    csrf,
    serialGit: gitQueue(),
    dist: null,
    version: '0.16.0',
  });

  try {
    // 1. Link this computer from local owner UI.
    const linkRes = await app.inject({
      method: 'POST',
      url: '/api/connect/link',
      headers: { host: '127.0.0.1:7274', 'x-papilot-token': csrf },
      payload: { clerkToken: 'clerk_jwt_valid', managedTunnelsEnabled: true },
    });
    assert.equal(linkRes.statusCode, 200);
    const linkedStatus = linkRes.json();
    assert.equal(linkedStatus.linked, true);
    assert.equal(linkedStatus.tunnelHostname, tunnelHost);
    assert.equal(tunnel.activeConfig?.connectorToken, 'cf_token_secret');
    assert.ok(linkedEnvPublicKey.includes('BEGIN PUBLIC KEY'));
    await recoveryRegisteredPromise;
    assert.equal(recoveryRegistered, true);

    // 2. Security boundary: tunnel request is never local, rejects cross-origin, and gates /api/state.
    assert.equal(isLocalRequest({ host: '127.0.0.1:7274', 'cf-ray': 'abc' }, 7274), false);
    assert.ok(authorize({ host: '127.0.0.1:7274', 'cf-connecting-ip': '1.2.3.4' }, '127.0.0.1', 7274, '', '', tunnelHost));

    const badOrigin = await app.inject({
      method: 'GET',
      url: '/api/state',
      headers: { host: tunnelHost, origin: 'https://evil.example', 'cf-ray': 'ray-1' },
    });
    assert.equal(badOrigin.statusCode, 403);

    const unauthState = await app.inject({
      method: 'GET',
      url: '/api/state',
      headers: { host: tunnelHost, 'cf-ray': 'ray-2' },
    });
    assert.equal(unauthState.statusCode, 401);
    assert.equal(unauthState.json().connectAuthRequired, true);

    const unauthReview = await app.inject({
      method: 'GET',
      url: '/review/some-paper/',
      headers: { host: tunnelHost, 'cf-ray': 'ray-3' },
    });
    assert.equal(unauthReview.statusCode, 401);

    const sessionProbe = await app.inject({
      method: 'GET',
      url: '/api/connect/session',
      headers: { host: tunnelHost, 'cf-ray': 'ray-4' },
    });
    assert.equal(sessionProbe.statusCode, 200);
    assert.equal(sessionProbe.json().authenticated, false);
    assert.equal(sessionProbe.json().remote, true);

    // 3. Relay health check callback (mutual Ed25519 JWT + replay rejection).
    const now = Math.floor(Date.now() / 1000);
    const healthNonce = randomUUID();
    const healthProof = signRelayJwt({
      privateKeyPem: relayKeys.privateKeyPem,
      typ: RELAY_HEALTH_REQUEST_TYP,
      payload: {
        iss: relayUrl,
        aud: `t3-env:${connect.identity.environmentId}`,
        sub: cloudUserId,
        jti: randomUUID(),
        iat: now,
        exp: now + 60,
        environmentId: connect.identity.environmentId,
        nonce: healthNonce,
        scope: ['environment:status'],
      },
    });
    const healthRes = await app.inject({
      method: 'POST',
      url: '/api/t3-connect/health',
      headers: { host: tunnelHost },
      payload: { proof: healthProof },
    });
    assert.equal(healthRes.statusCode, 200);
    const healthBody = healthRes.json();
    assert.equal(healthBody.status, 'online');
    const verifiedHealth = verifyRelayJwt<{ requestNonce: string }>({
      publicKeyPem: linkedEnvPublicKey,
      token: healthBody.proof,
      typ: RELAY_HEALTH_RESPONSE_TYP,
      issuer: `t3-env:${connect.identity.environmentId}`,
      audience: relayUrl,
    });
    assert.equal(verifiedHealth.ok, true);
    if (verifiedHealth.ok) assert.equal(verifiedHealth.claims.requestNonce, healthNonce);

    // Replay of the same health proof must fail.
    const healthReplay = await app.inject({
      method: 'POST',
      url: '/api/t3-connect/health',
      headers: { host: tunnelHost },
      payload: { proof: healthProof },
    });
    assert.equal(healthReplay.statusCode, 401);

    // 4. Relay mint credential -> redeem into browser HttpOnly cookie session via DPoP.
    const browserKey = generateDpopKeyPair();
    const wrongBrowserKey = generateDpopKeyPair();
    const mintNonce = randomUUID();
    const mintProof = signRelayJwt({
      privateKeyPem: relayKeys.privateKeyPem,
      typ: RELAY_MINT_REQUEST_TYP,
      payload: {
        iss: relayUrl,
        aud: `t3-env:${connect.identity.environmentId}`,
        sub: cloudUserId,
        jti: randomUUID(),
        iat: now,
        exp: now + 60,
        environmentId: connect.identity.environmentId,
        clientProofKeyThumbprint: browserKey.thumbprint,
        cnf: { jkt: browserKey.thumbprint },
        nonce: mintNonce,
        scope: ['environment:connect'],
      },
    });
    const mintRes = await app.inject({
      method: 'POST',
      url: '/api/t3-connect/mint-credential',
      headers: { host: tunnelHost },
      payload: { proof: mintProof },
    });
    assert.equal(mintRes.statusCode, 200);
    const minted = mintRes.json();
    const verifiedMint = verifyRelayJwt<{ credential: string; exp: number; requestNonce: string; clientProofKeyThumbprint: string }>({
      publicKeyPem: linkedEnvPublicKey,
      token: minted.proof,
      typ: RELAY_MINT_RESPONSE_TYP,
      issuer: `t3-env:${connect.identity.environmentId}`,
      audience: relayUrl,
    });
    assert.equal(verifiedMint.ok, true);
    if (verifiedMint.ok) {
      assert.equal(verifiedMint.claims.credential, minted.credential);
      assert.equal(verifiedMint.claims.requestNonce, mintNonce);
      assert.equal(verifiedMint.claims.clientProofKeyThumbprint, browserKey.thumbprint);
      assert.equal(Math.floor(Date.parse(minted.expiresAt) / 1000), verifiedMint.claims.exp);
    }

    // Wrong DPoP key cannot redeem the bootstrap credential (and must not consume it for the legitimate key? Wait: thumbprint mismatch rejects without consuming!).
    const wrongRedeem = await app.inject({
      method: 'POST',
      url: '/api/connect/session',
      headers: {
        host: tunnelHost,
        dpop: signDpopProof({
          privateKeyPem: wrongBrowserKey.privateKeyPem,
          publicJwk: wrongBrowserKey.publicJwk,
          method: 'POST',
          url: `${tunnelOrigin}/api/connect/session`,
        }),
      },
      payload: { credential: minted.credential },
    });
    assert.equal(wrongRedeem.statusCode, 401);

    // Legitimate DPoP key redeems once into __Host-papilot_connect HttpOnly Secure cookie.
    const redeem = await app.inject({
      method: 'POST',
      url: '/api/connect/session',
      headers: {
        host: tunnelHost,
        dpop: signDpopProof({
          privateKeyPem: browserKey.privateKeyPem,
          publicJwk: browserKey.publicJwk,
          method: 'POST',
          url: `${tunnelOrigin}/api/connect/session`,
        }),
      },
      payload: { credential: minted.credential },
    });
    assert.equal(redeem.statusCode, 200);
    const setCookie = String(redeem.headers['set-cookie'] || '');
    assert.match(setCookie, /^__Host-papilot_connect=/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /Secure/);
    const cookiePair = setCookie.split(';')[0]!;

    // Percent-encoded path traversal / bypass attempts over tunnel must be rejected with 401.
    const encodedBypass = await app.inject({
      method: 'GET',
      url: '/%61pi/state',
      headers: { host: tunnelHost },
    });
    assert.equal(encodedBypass.statusCode, 401);

    // Plain (non-__Host-) connect cookie is rejected on HTTPS tunnel requests.
    const plainCookieToken = cookiePair.split('=').slice(1).join('=');
    const plainCookieRes = await app.inject({
      method: 'GET',
      url: '/api/state',
      headers: { host: tunnelHost, cookie: `papilot_connect=${plainCookieToken}` },
    });
    assert.equal(plainCookieRes.statusCode, 401);

    // Authenticated tunnel requests cannot access local-only management / sync / switch routes (403).
    const remoteSyncBlocked = await app.inject({
      method: 'GET',
      url: '/api/connect/sync/state',
      headers: { host: tunnelHost, cookie: cookiePair },
    });
    assert.equal(remoteSyncBlocked.statusCode, 403);
    const remoteUnlinkBlocked = await app.inject({
      method: 'POST',
      url: '/api/connect/unlink',
      headers: { host: tunnelHost, cookie: cookiePair, 'x-papilot-token': csrf },
      payload: {},
    });
    assert.equal(remoteUnlinkBlocked.statusCode, 403);

    // Reusing the one-time credential fails.
    const reuse = await app.inject({
      method: 'POST',
      url: '/api/connect/session',
      headers: {
        host: tunnelHost,
        dpop: signDpopProof({
          privateKeyPem: browserKey.privateKeyPem,
          publicJwk: browserKey.publicJwk,
          method: 'POST',
          url: `${tunnelOrigin}/api/connect/session`,
        }),
      },
      payload: { credential: minted.credential },
    });
    assert.equal(reuse.statusCode, 401);

    // Authenticated GET /api/state over tunnel succeeds with cookie.
    const authState = await app.inject({
      method: 'GET',
      url: '/api/state',
      headers: { host: tunnelHost, cookie: cookiePair },
    });
    assert.equal(authState.statusCode, 200);
    assert.equal(authState.json().connect.remote, true);

    // Cookie POST without CSRF token is rejected with 403.
    const missingCsrf = await app.inject({
      method: 'POST',
      url: '/api/connect/revoke-sessions',
      headers: { host: tunnelHost, cookie: cookiePair },
      payload: {},
    });
    assert.equal(missingCsrf.statusCode, 403);

    // Logout revokes the cookie session and emits Clear-Site-Data.
    const logout = await app.inject({
      method: 'POST',
      url: '/api/connect/logout',
      headers: { host: tunnelHost, cookie: cookiePair },
    });
    assert.equal(logout.statusCode, 200);
    assert.ok(String(logout.headers['clear-site-data'] || '').includes('"cookies"'));
    const afterLogout = await app.inject({
      method: 'GET',
      url: '/api/state',
      headers: { host: tunnelHost, cookie: cookiePair },
    });
    assert.equal(afterLogout.statusCode, 401);

    // 5. T3-compatible /oauth/token DPoP exchange & per-request DPoP auth + replay guard.
    const dpopClientKey = generateDpopKeyPair();
    const mint2Proof = signRelayJwt({
      privateKeyPem: relayKeys.privateKeyPem,
      typ: RELAY_MINT_REQUEST_TYP,
      payload: {
        iss: relayUrl,
        aud: `t3-env:${connect.identity.environmentId}`,
        sub: cloudUserId,
        jti: randomUUID(),
        iat: now,
        exp: now + 60,
        environmentId: connect.identity.environmentId,
        clientProofKeyThumbprint: dpopClientKey.thumbprint,
        cnf: { jkt: dpopClientKey.thumbprint },
        nonce: randomUUID(),
        scope: ['environment:connect'],
      },
    });
    const minted2 = (await app.inject({
      method: 'POST',
      url: '/api/t3-connect/mint-credential',
      headers: { host: tunnelHost },
      payload: { proof: mint2Proof },
    })).json();

    const tokenRes = await app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: {
        host: tunnelHost,
        'content-type': 'application/x-www-form-urlencoded',
        dpop: signDpopProof({
          privateKeyPem: dpopClientKey.privateKeyPem,
          publicJwk: dpopClientKey.publicJwk,
          method: 'POST',
          url: `${tunnelOrigin}/oauth/token`,
        }),
      },
      payload: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        subject_token: minted2.credential,
      }).toString(),
    });
    assert.equal(tokenRes.statusCode, 200);
    const accessToken = tokenRes.json().access_token as string;
    assert.equal(tokenRes.json().token_type, 'DPoP');

    const apiProof = signDpopProof({
      privateKeyPem: dpopClientKey.privateKeyPem,
      publicJwk: dpopClientKey.publicJwk,
      method: 'GET',
      url: `${tunnelOrigin}/api/state`,
      accessToken,
    });
    const dpopApiOk = await app.inject({
      method: 'GET',
      url: '/api/state',
      headers: { host: tunnelHost, authorization: `DPoP ${accessToken}`, dpop: apiProof },
    });
    assert.equal(dpopApiOk.statusCode, 200);

    // Replaying the same DPoP proof fails.
    const dpopApiReplay = await app.inject({
      method: 'GET',
      url: '/api/state',
      headers: { host: tunnelHost, authorization: `DPoP ${accessToken}`, dpop: apiProof },
    });
    assert.equal(dpopApiReplay.statusCode, 401);

    // 6. Unlink stops tunnel, removes link on Relay, and revokes all sessions.
    const unlinkRes = await app.inject({
      method: 'POST',
      url: '/api/connect/unlink',
      headers: { host: '127.0.0.1:7274', 'x-papilot-token': csrf },
      payload: { clerkToken: 'clerk_jwt_valid' },
    });
    assert.equal(unlinkRes.statusCode, 200);
    assert.equal(unlinkRes.json().linked, false);
    assert.equal(tunnel.activeConfig, null);
    assert.equal(unlinkedOnRelay, true);
    assert.equal(connect.store.activeSessionCount(), 0);
  } finally {
    await connect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Connect device OAuth flow persists session, refreshes token, blocks tunnel access, and revokes on sign-out', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-oauth-'));
  const clerkApi = 'https://clerk.papilot.ai';
  let pollAttempt = 0;
  let refreshCount = 0;
  let revokedToken = '';

  const mockFetcher: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const form = new URLSearchParams(typeof init?.body === 'string' ? init.body : '');
    if (url === `${clerkApi}/oauth/device_authorization`) {
      assert.equal(form.get('client_id'), '2BkqyZw2BSho5PCV');
      return new Response(JSON.stringify({
        device_code: 'dev_code_1',
        user_code: 'ABCD-EFGH',
        verification_uri: 'https://accounts.papilot.ai/device',
        verification_uri_complete: 'https://accounts.papilot.ai/device?user_code=ABCD-EFGH',
        expires_in: 600,
        interval: 5,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url === `${clerkApi}/oauth/token`) {
      const grantType = form.get('grant_type');
      if (grantType === 'urn:ietf:params:oauth:grant-type:device_code') {
        pollAttempt += 1;
        if (pollAttempt === 1) {
          return new Response(JSON.stringify({ error: 'authorization_pending' }), { status: 400, headers: { 'content-type': 'application/json' } });
        }
        if (pollAttempt === 2) {
          return new Response(JSON.stringify({ error: 'slow_down' }), { status: 400, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({
          access_token: 'oat_initial_token',
          refresh_token: 'ort_refresh_1',
          expires_in: 60,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (grantType === 'refresh_token') {
        refreshCount += 1;
        assert.equal(form.get('refresh_token'), 'ort_refresh_1');
        return new Response(JSON.stringify({
          access_token: 'oat_refreshed_token',
          refresh_token: 'ort_refresh_2',
          expires_in: 3600,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    }
    if (url === `${clerkApi}/oauth/userinfo`) {
      return new Response(JSON.stringify({
        sub: 'user_oauth_1',
        name: 'Research Author',
        email: 'author@papilot.ai',
        picture: 'https://img.clerk.com/avatar.png',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url === `${clerkApi}/oauth/token/revoke`) {
      revokedToken = form.get('token') || '';
      return new Response('', { status: 200 });
    }
    throw new Error(`Unexpected OAuth fetch: ${url}`);
  };

  const config = readConnectPublicConfig({
    PAPILOT_CLERK_PUBLISHABLE_KEY: 'pk_live_Y2xlcmsucGFwaWxvdC5haSQ',
  });
  assert.equal(config.relayUrl, 'https://relay.papilot.ai');
  assert.equal(config.clerkOAuthClientId, '2BkqyZw2BSho5PCV');

  const tunnel = new FakeTunnelSupervisor();
  const connect = new ConnectService({
    dataDir,
    version: '0.16.0',
    label: 'OAuth Mac',
    config,
    getLocalOrigin: () => 'http://127.0.0.1:7274',
    fetcher: mockFetcher,
    tunnel,
  });

  const csrf = 'csrf_oauth_test';
  const runtime = await createRuntime(dataDir);
  const listener = { kind: 'local' as const, port: 7274, publicOrigin: '', owner: '' };
  const app = await buildApp({
    listener,
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    connect,
    csrf,
    serialGit: gitQueue(),
    dist: null,
    version: '0.16.0',
  });

  try {
    const startRes = await app.inject({
      method: 'POST',
      url: '/api/connect/oauth/device/start',
      headers: { host: '127.0.0.1:7274', 'x-papilot-token': csrf },
      payload: {},
    });
    assert.equal(startRes.statusCode, 200);
    const started = startRes.json();
    assert.equal(started.userCode, 'ABCD-EFGH');
    assert.equal(started.verificationUriComplete, 'https://accounts.papilot.ai/device?user_code=ABCD-EFGH');

    const poll1 = await app.inject({
      method: 'POST',
      url: '/api/connect/oauth/device/poll',
      headers: { host: '127.0.0.1:7274', 'x-papilot-token': csrf },
      payload: { flowId: started.flowId },
    });
    assert.deepEqual(poll1.json(), { status: 'pending', intervalSeconds: 5 });

    const poll2 = await app.inject({
      method: 'POST',
      url: '/api/connect/oauth/device/poll',
      headers: { host: '127.0.0.1:7274', 'x-papilot-token': csrf },
      payload: { flowId: started.flowId },
    });
    assert.deepEqual(poll2.json(), { status: 'pending', intervalSeconds: 10 });

    const poll3 = await app.inject({
      method: 'POST',
      url: '/api/connect/oauth/device/poll',
      headers: { host: '127.0.0.1:7274', 'x-papilot-token': csrf },
      payload: { flowId: started.flowId },
    });
    assert.equal(poll3.json().status, 'authorized');
    assert.equal(poll3.json().user.email, 'author@papilot.ai');

    // Because expires_in was 60s (< 5m early refresh window), requesting a token refreshes cleanly.
    const tokenRes = await app.inject({
      method: 'POST',
      url: '/api/connect/oauth/token',
      headers: { host: '127.0.0.1:7274', 'x-papilot-token': csrf },
      payload: {},
    });
    assert.equal(tokenRes.statusCode, 200);
    assert.equal(tokenRes.json().token, 'oat_refreshed_token');
    assert.equal(refreshCount, 1);

    // Reloading a new ConnectService from the same dataDir preserves the OAuth session.
    const reloaded = new ConnectService({
      dataDir,
      version: '0.16.0',
      label: 'OAuth Mac',
      config,
      getLocalOrigin: () => 'http://127.0.0.1:7274',
      fetcher: mockFetcher,
      tunnel: new FakeTunnelSupervisor(),
    });
    assert.equal(reloaded.oauth.getSession().signedIn, true);
    assert.equal(reloaded.oauth.getSession().user?.id, 'user_oauth_1');
    await reloaded.close();

    // Sign out revokes refresh token and clears disk state.
    const signOutRes = await app.inject({
      method: 'POST',
      url: '/api/connect/oauth/sign-out',
      headers: { host: '127.0.0.1:7274', 'x-papilot-token': csrf },
      payload: {},
    });
    assert.equal(signOutRes.statusCode, 200);
    assert.equal(revokedToken, 'ort_refresh_2');
    assert.equal(connect.oauth.getSession().signedIn, false);
  } finally {
    await connect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Settings Sync pushes, pulls, merges across two devices, strips secrets, and blocks tunnel access', async () => {
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-sync-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-sync-b-'));
  const memDirA = path.join(dirA, 'user-home');
  const memDirB = path.join(dirB, 'user-home');
  const skillsDirA = path.join(dirA, 'user-skills');
  const skillsDirB = path.join(dirB, 'user-skills');
  const relayUrl = 'https://relay.example.test';
  const csrf = 'csrf_sync_test';

  // Stateful mock Relay settings-sync backend with optimistic concurrency (409).
  let cloudVersion = 0;
  let cloudPayload: Record<string, unknown> | null = null;
  let cloudUpdatedAt: string | null = null;
  let cloudUpdatedByDevice: string | null = null;
  let cloudActivitySeq = 0;
  const cloudActivityEvents = new Map<string, {
    seq: number;
    key: string;
    at: number;
    kind: string;
    projectId: string | null;
    projectName: string | null;
    taskId: string | null;
    agent: string | null;
    model: string | null;
    undoneAt: number | null;
    data: Record<string, unknown>;
    sourceDevice: string | null;
    updatedAt: string;
  }>();
  let onBeforeSettingsPush: (() => void) | null = null;

  const mockRelayFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsedUrl = new URL(url);
    const method = (init?.method || 'GET').toUpperCase();
    const authHeader = new Headers(init?.headers).get('authorization');
    if (authHeader !== 'Bearer clerk_sync_token') {
      return new Response(JSON.stringify({ code: 'auth_invalid' }), { status: 401 });
    }
    if (parsedUrl.pathname === '/v1/client/activity-sync' && method === 'GET') {
      const afterSeq = Number.parseInt(parsedUrl.searchParams.get('afterSeq') || '0', 10) || 0;
      const limit = Number.parseInt(parsedUrl.searchParams.get('limit') || '500', 10) || 500;
      const all = [...cloudActivityEvents.values()].sort((a, b) => a.seq - b.seq);
      const filtered = all.filter(row => row.seq > afterSeq);
      const page = filtered.slice(0, limit);
      return new Response(JSON.stringify({
        events: page,
        nextSeq: page.length ? page[page.length - 1]!.seq : afterSeq,
        hasMore: filtered.length > limit,
        totalCount: all.length,
      }), { status: 200 });
    }
    if (parsedUrl.pathname === '/v1/client/activity-sync' && method === 'POST') {
      const body = JSON.parse(String(init?.body || '{}')) as {
        deviceLabel?: string;
        events: Array<{
          key: string;
          at: number;
          kind: string;
          projectId?: string | null;
          projectName?: string | null;
          taskId?: string | null;
          agent?: string | null;
          model?: string | null;
          undoneAt?: number | null;
          data: Record<string, unknown>;
        }>;
      };
      for (const ev of body.events || []) {
        cloudActivitySeq += 1;
        cloudActivityEvents.set(ev.key, {
          seq: cloudActivitySeq,
          key: ev.key,
          at: ev.at,
          kind: ev.kind,
          projectId: ev.projectId ?? null,
          projectName: ev.projectName ?? null,
          taskId: ev.taskId ?? null,
          agent: ev.agent ?? null,
          model: ev.model ?? null,
          undoneAt: ev.undoneAt ?? null,
          data: ev.data,
          sourceDevice: body.deviceLabel ?? null,
          updatedAt: new Date().toISOString(),
        });
      }
      return new Response(JSON.stringify({ accepted: (body.events || []).length, latestSeq: cloudActivitySeq }), { status: 200 });
    }
    if (parsedUrl.pathname === '/v1/client/activity-sync' && method === 'DELETE') {
      cloudActivityEvents.clear();
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url === `${relayUrl}/v1/client/settings-sync` && method === 'GET') {
      return new Response(JSON.stringify({
        version: cloudVersion,
        payload: cloudPayload,
        updatedAt: cloudUpdatedAt,
        updatedByDevice: cloudUpdatedByDevice,
      }), { status: 200 });
    }
    if (url === `${relayUrl}/v1/client/settings-sync` && method === 'POST') {
      if (onBeforeSettingsPush) {
        const hook = onBeforeSettingsPush;
        onBeforeSettingsPush = null;
        hook();
      }
      const body = JSON.parse(String(init?.body || '{}')) as {
        expectedVersion?: number | null;
        updatedByDevice?: string;
        payload: Record<string, unknown>;
      };
      if (body.expectedVersion !== undefined && body.expectedVersion !== null && body.expectedVersion !== cloudVersion) {
        return new Response(JSON.stringify({
          code: 'settings_sync_conflict',
          version: cloudVersion,
          payload: cloudPayload,
          updatedAt: cloudUpdatedAt,
          updatedByDevice: cloudUpdatedByDevice,
        }), { status: 409 });
      }
      cloudVersion += 1;
      cloudPayload = body.payload;
      cloudUpdatedAt = new Date().toISOString();
      cloudUpdatedByDevice = body.updatedByDevice ?? null;
      return new Response(JSON.stringify({
        version: cloudVersion,
        updatedAt: cloudUpdatedAt,
        updatedByDevice: cloudUpdatedByDevice,
      }), { status: 200 });
    }
    if (url === `${relayUrl}/v1/client/settings-sync` && method === 'DELETE') {
      cloudVersion = 0;
      cloudPayload = null;
      cloudUpdatedAt = null;
      cloudUpdatedByDevice = null;
      cloudActivityEvents.clear();
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 });
  };

  const config = readConnectPublicConfig({
    PAPILOT_CLERK_PUBLISHABLE_KEY: 'pk_live_Y2xlcmsucGFwaWxvdC5haSQ',
    PAPILOT_RELAY_URL: relayUrl,
  });

  const runtimeA = await createRuntime(dirA);
  const runtimeB = await createRuntime(dirB);
  const memoryA = new Memory({ user: memDirA, file: 'memory.md' });
  const memoryB = new Memory({ user: memDirB, file: 'memory.md' });
  const skillsA = new SkillLibrary({ builtin: path.join(dirA, 'builtin'), user: skillsDirA });
  const skillsB = new SkillLibrary({ builtin: path.join(dirB, 'builtin'), user: skillsDirB });

  const connectA = new ConnectService({
    dataDir: dirA,
    version: '0.16.0',
    label: 'MacBook-Pro',
    config,
    getLocalOrigin: () => 'http://127.0.0.1:7281',
    fetcher: mockRelayFetch,
    tunnel: new FakeTunnelSupervisor(),
  });
  const connectB = new ConnectService({
    dataDir: dirB,
    version: '0.16.0',
    label: 'Windows-Laptop',
    config,
    getLocalOrigin: () => 'http://127.0.0.1:7282',
    fetcher: mockRelayFetch,
    tunnel: new FakeTunnelSupervisor(),
  });

  const appA = await buildApp({
    listener: { kind: 'local', port: 7281, publicOrigin: '', owner: '' },
    store: runtimeA.store,
    workspace: runtimeA.workspace,
    manuscripts: runtimeA.manuscripts,
    changes: runtimeA.changes,
    connect: connectA,
    csrf,
    serialGit: gitQueue(),
    dist: null,
    version: '0.16.0',
  });
  const appB = await buildApp({
    listener: { kind: 'local', port: 7282, publicOrigin: '', owner: '' },
    store: runtimeB.store,
    workspace: runtimeB.workspace,
    manuscripts: runtimeB.manuscripts,
    changes: runtimeB.changes,
    connect: connectB,
    csrf,
    serialGit: gitQueue(),
    dist: null,
    version: '0.16.0',
  });
  // Override memory and skill roots to isolated temp directories.
  connectA.bindSettingsSources({ store: runtimeA.store, getMemory: () => memoryA, skillLibrary: skillsA, onServerPreferencesChanged: () => runtimeA.workspace.syncPreferenceRuntimes() });
  connectB.bindSettingsSources({ store: runtimeB.store, getMemory: () => memoryB, skillLibrary: skillsB, onServerPreferencesChanged: () => runtimeB.workspace.syncPreferenceRuntimes() });

  try {
    // Seed Device A (Mac) with whitelisted preferences, quick notes, memory, custom skill, AND a secret/non-whitelisted pref.
    runtimeA.store.savePreference('indirect-changes', true);
    runtimeA.store.savePreference('memory-language', 'zh-CN');
    runtimeA.store.savePreference('quick-notes', [{ id: 'custom-tighten', label: 'Tighten', instruction: 'Tighten prose.' }]);
    runtimeA.store.savePreference('note-options:secret-task', { secret: 'must-not-sync' });
    fs.mkdirSync(memDirA, { recursive: true });
    fs.writeFileSync(path.join(memDirA, 'memory.md'), '# Papilot memory\n\n- Prefer active voice.\n', 'utf8');
    skillsA.save('user', 'ieee-style', '---\nname: IEEE Style\ndescription: Format citations for IEEE.\n---\nUse IEEE style.', undefined);
    // Record local usage statistics on Device A (Mac).
    const nowMs = Date.now();
    runtimeA.store.recordActivity({
      key: 'usage:mac-1',
      at: nowMs - 60_000,
      kind: 'token_usage',
      projectId: 'proj-mac',
      agent: 'codex',
      model: 'gpt-5.4',
      data: {
        projectName: 'NeurIPS Paper',
        tokens: { input: 1000, cached: 0, cacheWrite: 0, output: 500, reasoning: 0, total: 1500 },
        costUsd: 0.05,
        costSource: 'reported',
      },
    });

    // Enable sync on Device A and push.
    const cfgA = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/config',
      headers: { host: '127.0.0.1:7281', 'x-papilot-token': csrf },
      payload: { enabled: true },
    });
    assert.equal(cfgA.statusCode, 200);
    assert.equal(cfgA.json().enabled, true);

    const syncA = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7281', 'x-papilot-token': csrf },
      payload: {
        clerkToken: 'clerk_sync_token',
        mode: 'auto',
        clientSettings: {
          'papilot:theme': 'dark',
          'papilot:language': 'zh-CN',
          'papilot:review:shortcuts': JSON.stringify({ accept: 'a' }),
          'papilot:overleaf-cookie': 'SHOULD_BE_STRIPPED',
          'papilot:new-task': 'draft-must-not-sync',
        },
      },
    });
    assert.equal(syncA.statusCode, 200);
    assert.equal(syncA.json().action, 'pushed');
    assert.equal(syncA.json().state.version, 1);

    // Verify secrets and non-whitelisted keys were stripped from cloud payload.
    const cloudJson = JSON.stringify(cloudPayload);
    assert.ok(!cloudJson.includes('SHOULD_BE_STRIPPED'));
    assert.ok(!cloudJson.includes('draft-must-not-sync'));
    assert.ok(!cloudJson.includes('must-not-sync'));

    // Seed Device B (Windows) with its own extra custom skill and usage statistics before enabling sync.
    skillsB.save('user', 'win-local-skill', '---\nname: Windows Helper\ndescription: Local skill.\n---\nKeep tables compact.', undefined);
    runtimeB.store.recordActivity({
      key: 'usage:win-1',
      at: nowMs - 30_000,
      kind: 'token_usage',
      projectId: 'proj-win',
      agent: 'claude',
      model: 'claude-sonnet-4-6',
      data: {
        projectName: 'ICML Paper',
        tokens: { input: 2000, cached: 0, cacheWrite: 0, output: 1000, reasoning: 0, total: 3000 },
        costUsd: 0.1,
        costSource: 'reported',
      },
    });

    // Enable sync on Device B -> auto mode pulls Mac's settings AND merges Windows's extra skill!
    await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/config',
      headers: { host: '127.0.0.1:7282', 'x-papilot-token': csrf },
      payload: { enabled: true },
    });
    const syncB = await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7282', 'x-papilot-token': csrf },
      payload: {
        clerkToken: 'clerk_sync_token',
        mode: 'auto',
        clientSettings: { 'papilot:theme': 'light', 'papilot:language': 'en' },
      },
    });
    assert.equal(syncB.statusCode, 200);
    const bodyB = syncB.json();
    assert.equal(bodyB.action, 'merged');
    assert.equal(bodyB.state.version, 2);
    assert.equal(bodyB.appliedClientSettings['papilot:theme'], 'dark');
    assert.equal(bodyB.appliedClientSettings['papilot:language'], 'zh-CN');
    assert.equal(bodyB.appliedClientSettings['papilot:review:shortcuts'], JSON.stringify({ accept: 'a' }));
    assert.equal(runtimeB.store.preference('indirect-changes'), true);
    assert.equal(runtimeB.store.preference('memory-language'), 'zh-CN');
    assert.deepEqual(runtimeB.store.preference('quick-notes'), [{ id: 'custom-tighten', label: 'Tighten', instruction: 'Tighten prose.' }]);
    assert.equal(fs.readFileSync(path.join(memDirB, 'memory.md'), 'utf8'), '# Papilot memory\n\n- Prefer active voice.\n');
    assert.ok(skillsB.read('user', 'ieee-style').content.includes('Use IEEE style.'));
    assert.ok(skillsB.read('user', 'win-local-skill').content.includes('Keep tables compact.'));
    // Device B's combined statistics include BOTH Mac (1500) and Windows (3000) tokens = 4500, with paper names intact!
    const reportB = buildActivityReport(runtimeB.store, { range: '30d', now: nowMs });
    assert.equal(reportB.totals.tokens.total, 4500);
    assert.ok(reportB.projects.some(p => p.id === 'proj-mac' && p.name === 'NeurIPS Paper'));
    assert.ok(reportB.projects.some(p => p.id === 'proj-win' && p.name === 'ICML Paper'));

    // Device A pulls v2 -> receives Windows's custom skill AND Windows's usage statistics!
    const pullA = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7281', 'x-papilot-token': csrf },
      payload: { clerkToken: 'clerk_sync_token', mode: 'pull' },
    });
    assert.equal(pullA.statusCode, 200);
    assert.equal(pullA.json().action, 'pulled');
    assert.equal(pullA.json().state.version, 2);
    assert.ok(skillsA.read('user', 'win-local-skill').content.includes('Keep tables compact.'));
    const reportA = buildActivityReport(runtimeA.store, { range: '30d', now: nowMs });
    assert.equal(reportA.totals.tokens.total, 4500);

    // SQL LEFT JOIN dirty invalidation + concurrent push cursor race regression:
    // 1. Undoing usage:mac-1 on Device A invalidates only its ledger entry.
    assert.equal(runtimeA.store.undoActivity('usage:mac-1', nowMs + 1000), true);
    const dirtyA = runtimeA.store.unsyncedActivityEvents(event => JSON.stringify(event));
    assert.deepEqual(dirtyA.map(item => item.event.key), ['usage:mac-1']);
    // 2. Device B concurrently records and pushes usage:win-concurrent (advancing cloud latestSeq)
    //    before Device A pushes usage:mac-1. Device A's push MUST NOT jump its activityCursor past Device B's event.
    runtimeB.store.recordActivity({
      key: 'usage:win-concurrent',
      at: nowMs - 10_000,
      kind: 'token_usage',
      projectId: 'proj-win',
      agent: 'claude',
      model: 'claude-sonnet-4-6',
      data: {
        projectName: 'ICML Paper',
        tokens: { input: 500, cached: 0, cacheWrite: 0, output: 500, reasoning: 0, total: 1000 },
        costUsd: 0.02,
        costSource: 'reported',
      },
    });
    const pushWinConcurrent = await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7282', 'x-papilot-token': csrf },
      payload: { clerkToken: 'clerk_sync_token', mode: 'push' },
    });
    assert.equal(pushWinConcurrent.statusCode, 200);
    // Device A pushes its undone event WITHOUT pulling first.
    const pushMacUndo = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7281', 'x-papilot-token': csrf },
      payload: { clerkToken: 'clerk_sync_token', mode: 'push' },
    });
    assert.equal(pushMacUndo.statusCode, 200);
    // Device A's subsequent pull MUST still receive usage:win-concurrent (not skipped by push latestSeq).
    const pullAfterRace = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7281', 'x-papilot-token': csrf },
      payload: { clerkToken: 'clerk_sync_token', mode: 'pull' },
    });
    assert.equal(pullAfterRace.statusCode, 200);
    assert.ok(runtimeA.store.activityEvent('usage:win-concurrent'), 'Device A must pull concurrent Device B event after push');
    // Device B's subsequent pull receives Device A's undone usage:mac-1.
    const pullBUndo = await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7282', 'x-papilot-token': csrf },
      payload: { clerkToken: 'clerk_sync_token', mode: 'pull' },
    });
    assert.equal(pullBUndo.statusCode, 200);
    assert.ok(runtimeB.store.activityEvent('usage:mac-1')?.undoneAt !== null, 'Device B must receive undone event from Device A');

    // Pull-clobber & push-in-flight race regressions:
    // A locally dirty row must NOT be overwritten by an older cloud copy during pull,
    // and markActivitySynced must NOT mark a row clean if it changed while push was in flight.
    runtimeA.store.recordActivity({
      key: 'usage:mac-race',
      at: nowMs - 5_000,
      kind: 'token_usage',
      projectId: 'proj-mac',
      agent: 'codex',
      model: 'gpt-5.4',
      data: { projectName: 'NeurIPS Paper', tokens: { input: 100, cached: 0, cacheWrite: 0, output: 100, reasoning: 0, total: 200 }, costUsd: 0.01, costSource: 'reported' },
    });
    const fp = (event: { key: string; at: number; kind: string; undoneAt: number | null; data: Record<string, unknown> }) =>
      JSON.stringify({ key: event.key, at: event.at, kind: event.kind, undoneAt: event.undoneAt, data: event.data });
    const snapshotBeforeUndo = runtimeA.store.unsyncedActivityEvents(fp);
    const raceEntry = snapshotBeforeUndo.find(item => item.event.key === 'usage:mac-race')!;
    assert.ok(raceEntry);
    // Simulate local undo arriving while push was in flight.
    runtimeA.store.undoActivity('usage:mac-race', nowMs + 2000);
    runtimeA.store.markActivitySynced([{ key: raceEntry.event.key, fingerprint: raceEntry.fingerprint }], fp);
    assert.ok(
      runtimeA.store.unsyncedActivityEvents(fp).some(item => item.event.key === 'usage:mac-race'),
      'markActivitySynced must keep row dirty if it mutated while push was in flight',
    );
    // Simulate older cloud copy arriving on pull before the local undo is pushed.
    const clobbered = runtimeA.store.importSyncedActivityEvents([{ ...raceEntry.event, undoneAt: null }], fp);
    assert.equal(clobbered, 0);
    assert.ok(runtimeA.store.activityEvent('usage:mac-race')?.undoneAt !== null, 'Pull must not clobber locally dirty undone row');

    // Preview detects existing cloud data without modifying local state.
    const previewB = await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/preview',
      headers: { host: '127.0.0.1:7282', 'x-papilot-token': csrf },
      payload: { clerkToken: 'clerk_sync_token' },
    });
    assert.equal(previewB.statusCode, 200);
    assert.equal(previewB.json().hasCloudData, true);
    assert.equal(previewB.json().version, 2);

    // Strategy 'replace-cloud' ("Use local") overwrites cloud with Device A's local settings.
    skillsA.remove('user', 'win-local-skill', skillsA.read('user', 'win-local-skill').revision);
    const replaceCloudA = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7281', 'x-papilot-token': csrf },
      payload: { clerkToken: 'clerk_sync_token', mode: 'auto', strategy: 'replace-cloud', clientSettings: { 'papilot:theme': 'light', 'papilot:language': 'zh-CN' } },
    });
    assert.equal(replaceCloudA.statusCode, 200);
    assert.equal(replaceCloudA.json().state.version, 3);

    // Strategy 'replace-local' ("Use cloud") overwrites Device B's local skills & client settings with cloud v3.
    const replaceLocalB = await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7282', 'x-papilot-token': csrf },
      payload: { clerkToken: 'clerk_sync_token', mode: 'auto', strategy: 'replace-local' },
    });
    assert.equal(replaceLocalB.statusCode, 200);
    assert.equal(replaceLocalB.json().action, 'pulled');
    assert.equal(replaceLocalB.json().appliedClientSettings['papilot:theme'], 'light');
    assert.equal(skillsB.list().skills.filter(s => s.source === 'user').map(s => s.id).join(','), 'ieee-style');

    // Resetting Quick Notes to defaults on Device A syncs `quickNotes: null` and clears Device B's custom quick notes.
    runtimeA.store.savePreference('quick-notes', undefined);
    const pushResetNotesA = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7281', 'x-papilot-token': csrf },
      payload: { clerkToken: 'clerk_sync_token', mode: 'push' },
    });
    assert.equal(pushResetNotesA.statusCode, 200);
    assert.equal(pushResetNotesA.json().state.version, 4);
    const pullResetNotesB = await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7282', 'x-papilot-token': csrf },
      payload: { clerkToken: 'clerk_sync_token', mode: 'pull' },
    });
    assert.equal(pullResetNotesB.statusCode, 200);
    assert.equal(runtimeB.store.preference('quick-notes'), undefined);

    // Cloud-ahead `mode: 'push'` performs a true 3-way merge against lastSyncedPayload:
    // preserves Device A's local client & memory edits while adopting Device B's unseen language/skill/server prefs,
    // and synced `collaboration` + `chatgpt-pro` immediately update `runtimes.*.hidden` without restart.
    assert.equal(runtimeA.workspace.snapshot().runtimes?.collaboration?.hidden, true);
    assert.equal(runtimeA.workspace.snapshot().runtimes?.chatgpt?.hidden, true);
    skillsB.save('user', 'win-ahead-skill', '---\nname: Win Ahead\ndescription: Added on Windows.\n---\nPreserve me.', undefined);
    runtimeB.store.savePreference('collaboration', true);
    runtimeB.store.savePreference('chatgpt-pro', true);
    const pushAheadB = await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7282', 'x-papilot-token': csrf },
      payload: { clerkToken: 'clerk_sync_token', mode: 'push', clientSettings: { 'papilot:theme': 'light', 'papilot:language': 'ja' } },
    });
    assert.equal(pushAheadB.statusCode, 200);
    assert.equal(pushAheadB.json().state.version, 5);
    // Device A (still at version 4!) edits theme + memory.md and pushes FULL clientSettings (including stale language='zh-CN').
    fs.writeFileSync(path.join(memDirA, 'memory.md'), '# Papilot memory\n\n- Prefer active voice.\n- Mac local edit.\n', 'utf8');
    const pushBehindA = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7281', 'x-papilot-token': csrf },
      payload: { clerkToken: 'clerk_sync_token', mode: 'push', clientSettings: { 'papilot:theme': 'dark', 'papilot:language': 'zh-CN' } },
    });
    assert.equal(pushBehindA.statusCode, 200);
    assert.equal(pushBehindA.json().action, 'merged');
    assert.equal(pushBehindA.json().state.version, 6);
    // 3-way merge: Device A receives Device B's unseen language='ja' without losing Device A's theme='dark' or memory.md edit!
    assert.equal(pushBehindA.json().appliedClientSettings?.['papilot:language'], 'ja');
    assert.equal(pushBehindA.json().appliedClientSettings?.['papilot:theme'], undefined);
    assert.ok(fs.readFileSync(path.join(memDirA, 'memory.md'), 'utf8').includes('Mac local edit.'));
    assert.ok(skillsA.read('user', 'win-ahead-skill').content.includes('Preserve me.'));
    assert.equal(runtimeA.workspace.snapshot().runtimes?.collaboration?.hidden, false);
    assert.equal(runtimeA.workspace.snapshot().runtimes?.chatgpt?.hidden, false);
    assert.equal((cloudPayload as unknown as { preferences?: { client?: Record<string, string> } } | null)?.preferences?.client?.['papilot:theme'], 'dark');
    assert.equal((cloudPayload as unknown as { preferences?: { client?: Record<string, string> } } | null)?.preferences?.client?.['papilot:language'], 'ja');
    assert.ok((cloudPayload as unknown as { skills?: Record<string, unknown> } | null)?.skills?.['win-ahead-skill']);

    // Real HTTP 409 conflict retry in merge mode imports concurrent remote skill locally and keeps it in cloud.
    onBeforeSettingsPush = () => {
      cloudVersion += 1;
      const current = (cloudPayload ?? {}) as Record<string, unknown> & { skills?: Record<string, unknown> };
      cloudPayload = {
        ...current,
        skills: {
          ...(current.skills ?? {}),
          'conflict-skill': '---\nname: Conflict Skill\ndescription: Concurrent.\n---\nKeep conflict skill.',
        },
      };
    };
    const push409A = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7281', 'x-papilot-token': csrf },
      payload: { clerkToken: 'clerk_sync_token', mode: 'auto', clientSettings: { 'papilot:theme': 'light', 'papilot:language': 'ja' } },
    });
    assert.equal(push409A.statusCode, 200);
    assert.equal(push409A.json().state.version, 8);
    assert.ok(skillsA.read('user', 'conflict-skill').content.includes('Keep conflict skill.'));
    assert.ok((cloudPayload as unknown as { skills?: Record<string, unknown> } | null)?.skills?.['conflict-skill']);

    // 409 after concurrent cloud clear ({ version: 0, payload: null }) respects the clear tombstone
    // boundary: disables sync locally, preserves unmodified local prefs/skills, and does NOT recreate cloud data.
    onBeforeSettingsPush = () => {
      cloudVersion = 0;
      cloudPayload = null;
    };
    const push409AfterClearA = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7281', 'x-papilot-token': csrf },
      payload: { clerkToken: 'clerk_sync_token', mode: 'push', clientSettings: { 'papilot:theme': 'dark', 'papilot:language': 'ja' } },
    });
    assert.equal(push409AfterClearA.statusCode, 200);
    assert.equal(push409AfterClearA.json().action, 'noop');
    assert.equal(push409AfterClearA.json().state.enabled, false);
    assert.equal(push409AfterClearA.json().state.version, 0);
    assert.equal(push409AfterClearA.json().hasPendingLocalChanges, false);
    assert.equal(runtimeA.store.preference('indirect-changes'), true);
    assert.equal(push409AfterClearA.json().appliedClientSettings, null);
    assert.equal(cloudPayload, null);

    // Clear cloud data deletes cloud snapshot, turns off sync cursor, and keeps local files intact.
    const clearedA = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/clear',
      headers: { host: '127.0.0.1:7281', 'x-papilot-token': csrf },
      payload: { clerkToken: 'clerk_sync_token' },
    });
    assert.equal(clearedA.statusCode, 200);
    assert.equal(clearedA.json().enabled, false);
    assert.equal(clearedA.json().version, 0);
    assert.equal(cloudVersion, 0);
    assert.equal(cloudActivityEvents.size, 0);
    assert.ok(skillsA.read('user', 'ieee-style').content.includes('Use IEEE style.'));

    // After cloud is cleared and re-synced at version 1, Device B (still at old version 5!) pulls version 1 cleanly.
    await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/config',
      headers: { host: '127.0.0.1:7281', 'x-papilot-token': csrf },
      payload: { enabled: true },
    });
    const rePushA = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7281', 'x-papilot-token': csrf },
      payload: { clerkToken: 'clerk_sync_token', mode: 'auto', clientSettings: { 'papilot:theme': 'dark' } },
    });
    assert.equal(rePushA.statusCode, 200);
    assert.equal(rePushA.json().state.version, 1);
    const pullAfterClearB = await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7282', 'x-papilot-token': csrf },
      payload: { clerkToken: 'clerk_sync_token', mode: 'pull' },
    });
    assert.equal(pullAfterClearB.statusCode, 200);
    assert.equal(pullAfterClearB.json().action, 'pulled');
    assert.equal(pullAfterClearB.json().state.version, 1);
    assert.equal(pullAfterClearB.json().appliedClientSettings['papilot:theme'], 'dark');

    // Re-enabling a previously disabled snapshot scope merges cloud data instead of wiping it with empty local state.
    await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/config',
      headers: { host: '127.0.0.1:7282', 'x-papilot-token': csrf },
      payload: { scopes: { memory: false } },
    });
    fs.writeFileSync(path.join(memDirB, 'memory.md'), '', 'utf8');
    // Re-enable memory scope on Device B while remote.version === file.version (both at v1) -> must pull Mac's memory!
    const reenableMemoryB = await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/config',
      headers: { host: '127.0.0.1:7282', 'x-papilot-token': csrf },
      payload: { scopes: { memory: true } },
    });
    assert.equal(reenableMemoryB.statusCode, 200);
    // P2 #12: Re-enabling one scope preserves the version/baseline of unrelated scopes and marks only memory for initial merge.
    assert.equal(reenableMemoryB.json().version, 1);
    const syncAfterReenableB = await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7282', 'x-papilot-token': csrf },
      payload: { clerkToken: 'clerk_sync_token', mode: 'auto' },
    });
    assert.equal(syncAfterReenableB.statusCode, 200);
    assert.ok(fs.readFileSync(path.join(memDirB, 'memory.md'), 'utf8').includes('Mac local edit.'));
    assert.ok(((cloudPayload as unknown as { memory?: string } | null)?.memory || '').includes('Mac local edit.'));

    // Resetting local sync config on sign-out / account deletion disables sync and zeroes version & activity ledger.
    const resetB = await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/config',
      headers: { host: '127.0.0.1:7282', 'x-papilot-token': csrf },
      payload: { enabled: false, reset: true },
    });
    assert.equal(resetB.statusCode, 200);
    assert.equal(resetB.json().enabled, false);
    assert.equal(resetB.json().version, 0);

    // Tunnel requests to /api/connect/sync/* are strictly blocked with 403.
    connectA.store.saveLink({
      cloudUserId: 'user_sync',
      relayUrl,
      relayIssuer: relayUrl,
      cloudMintPublicKey: 'pk',
      environmentCredential: 'cred',
      endpoint: { httpBaseUrl: 'https://e-sync-a.papilot.app', wsBaseUrl: 'wss://e-sync-a.papilot.app', providerKind: 'cloudflare_tunnel' },
      endpointRuntime: null,
      linkedAt: new Date().toISOString(),
    });
    const blockedSync = await appA.inject({
      method: 'GET',
      url: '/api/connect/sync/state',
      headers: { host: 'e-sync-a.papilot.app' },
    });
    assert.equal(blockedSync.statusCode, 401); // Unauthenticated tunnel request rejected before route
  } finally {
    await connectA.close();
    await connectB.close();
    await appA.close();
    await appB.close();
    await runtimeA.workspace.close();
    await runtimeB.workspace.close();
    runtimeA.store.close();
    runtimeB.store.close();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test('In-window remote environment proxy switches between local Mac and remote Windows over DPoP without popups', async () => {
  const dirMac = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-proxy-mac-'));
  const dirWin = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-proxy-win-'));
  const macPaperDir = path.join(dirMac, 'mac-paper');
  const winPaperDir = path.join(dirWin, 'win-paper');
  fs.mkdirSync(macPaperDir, { recursive: true });
  fs.mkdirSync(winPaperDir, { recursive: true });
  fs.writeFileSync(path.join(macPaperDir, 'main.tex'), '\\documentclass{article}\\begin{document}Mac\\end{document}\n');
  fs.writeFileSync(path.join(winPaperDir, 'main.tex'), '\\documentclass{article}\\begin{document}Win\\end{document}\n');

  const relayUrl = 'https://relay.example.test';
  const relayKeys = generateEd25519Pem();
  const winTunnelHost = 'e-win-remote.papilot.app';
  const winTunnelOrigin = `https://${winTunnelHost}`;
  const macCsrf = 'csrf_mac_local';
  const winCsrf = 'csrf_win_remote';

  const runtimeMac = await createRuntime(dirMac);
  const runtimeWin = await createRuntime(dirWin);
  runtimeMac.store.saveProject({ id: 'p_mac', name: 'Mac Paper', path: macPaperDir, createdAt: 1 });
  runtimeWin.store.saveProject({ id: 'p_win', name: 'Windows Paper', path: winPaperDir, createdAt: 1 });

  const connectWin = new ConnectService({
    dataDir: dirWin,
    version: '0.16.0',
    label: 'Windows Workstation',
    config: { enabled: true, clerkPublishableKey: 'pk_test_proxy', clerkJwtTemplate: 'papilot-relay', clerkFrontendApiUrl: '', clerkOAuthClientId: '', relayUrl, hostedAppUrl: '' },
    getLocalOrigin: () => 'http://127.0.0.1:7292',
    tunnel: new FakeTunnelSupervisor(),
  });
  connectWin.store.saveLink({
    cloudUserId: 'user_proxy',
    relayUrl,
    relayIssuer: relayUrl,
    cloudMintPublicKey: relayKeys.publicKeyPem,
    environmentCredential: 'env_cred_win',
    endpoint: { httpBaseUrl: winTunnelOrigin, wsBaseUrl: `wss://${winTunnelHost}`, providerKind: 'cloudflare_tunnel' },
    endpointRuntime: null,
    linkedAt: new Date().toISOString(),
  });

  const appWin = await buildApp({
    listener: { kind: 'local', port: 7292, publicOrigin: '', owner: '' },
    store: runtimeWin.store,
    workspace: runtimeWin.workspace,
    manuscripts: runtimeWin.manuscripts,
    changes: runtimeWin.changes,
    connect: connectWin,
    csrf: winCsrf,
    serialGit: gitQueue(),
    dist: null,
    version: '0.16.0',
  });

  let winOffline: false | 'network' | 'html530' = false;
  let lastForwardedReviewToken: string | null = null;
  const mockFetcher: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method || 'GET').toUpperCase();
    const headers = new Headers(init?.headers);

    if (parsed.origin === relayUrl) {
      if (parsed.pathname === '/v1/environments' && method === 'GET') {
        assert.equal(headers.get('authorization'), 'Bearer clerk_switch_token');
        return new Response(JSON.stringify({
          environments: [{
            environmentId: connectWin.identity.environmentId,
            label: 'Windows Workstation',
            linkedAt: new Date().toISOString(),
            endpoint: { httpBaseUrl: winTunnelOrigin, wsBaseUrl: `wss://${winTunnelHost}`, providerKind: 'cloudflare_tunnel' },
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname === '/v1/client/dpop-token' && method === 'POST') {
        return new Response(JSON.stringify({
          access_token: 'relay_dpop_token_1',
          token_type: 'DPoP',
          expires_in: 300,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname === `/v1/environments/${connectWin.identity.environmentId}/connect` && method === 'POST') {
        assert.equal(headers.get('authorization'), 'DPoP relay_dpop_token_1');
        assert.ok(headers.get('dpop'));
        const body = JSON.parse(String(init?.body || '{}')) as { clientProofKeyThumbprint: string };
        const now = Math.floor(Date.now() / 1000);
        const mintProof = signRelayJwt({
          typ: RELAY_MINT_REQUEST_TYP,
          privateKeyPem: relayKeys.privateKeyPem,
          payload: {
            iss: relayUrl,
            sub: 'user_proxy',
            aud: `t3-env:${connectWin.identity.environmentId}`,
            iat: now,
            exp: now + 60,
            jti: randomUUID(),
            environmentId: connectWin.identity.environmentId,
            clientProofKeyThumbprint: body.clientProofKeyThumbprint,
            cnf: { jkt: body.clientProofKeyThumbprint },
            nonce: randomUUID(),
            scope: ['environment:connect'],
          },
        });
        const mintRes = await appWin.inject({
          method: 'POST',
          url: '/api/t3-connect/mint-credential',
          headers: { host: winTunnelHost, 'content-type': 'application/json' },
          payload: { proof: mintProof },
        });
        assert.equal(mintRes.statusCode, 200);
        const mintData = mintRes.json() as { credential: string };
        return new Response(JSON.stringify({ credential: mintData.credential }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`Unexpected relay fetch: ${method} ${url}`);
    }

    if (parsed.origin === winTunnelOrigin) {
      if (winOffline === 'network') {
        throw new TypeError('fetch failed: remote tunnel offline');
      }
      if (winOffline === 'html530') {
        return new Response('<html><body>Error 530: Cloudflare Tunnel Offline</body></html>', {
          status: 530,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      const injectHeaders: Record<string, string> = { host: winTunnelHost };
      headers.forEach((value, key) => { injectHeaders[key] = value; });
      if (parsed.pathname.startsWith('/review/')) {
        lastForwardedReviewToken = injectHeaders['x-review-token'] ?? null;
      }
      const rawBody = init?.body instanceof Uint8Array
        ? Buffer.from(init.body)
        : typeof init?.body === 'string'
          ? init.body
          : undefined;
      const res = await appWin.inject({
        method: method as 'GET' | 'POST',
        url: `${parsed.pathname}${parsed.search}`,
        headers: injectHeaders,
        ...(rawBody !== undefined ? { payload: rawBody } : {}),
      });
      const resHeaders = new Headers();
      for (const [key, value] of Object.entries(res.headers)) {
        if (typeof value === 'string') resHeaders.set(key, value);
      }
      return new Response(new Uint8Array(res.rawPayload), { status: res.statusCode, headers: resHeaders });
    }

    throw new Error(`Unexpected fetch: ${method} ${url}`);
  };

  const connectMac = new ConnectService({
    dataDir: dirMac,
    version: '0.16.0',
    label: 'Mac Studio',
    config: { enabled: true, clerkPublishableKey: 'pk_test_proxy', clerkJwtTemplate: 'papilot-relay', clerkFrontendApiUrl: '', clerkOAuthClientId: '', relayUrl, hostedAppUrl: '' },
    getLocalOrigin: () => 'http://127.0.0.1:7291',
    fetcher: mockFetcher,
    tunnel: new FakeTunnelSupervisor(),
  });

  const appMac = await buildApp({
    listener: { kind: 'local', port: 7291, publicOrigin: '', owner: '' },
    store: runtimeMac.store,
    workspace: runtimeMac.workspace,
    manuscripts: runtimeMac.manuscripts,
    changes: runtimeMac.changes,
    connect: connectMac,
    csrf: macCsrf,
    serialGit: gitQueue(),
    dist: null,
    version: '0.16.0',
  });

  try {
    // 1. Default local /api/state serves Mac Paper.
    const localState = await appMac.inject({
      method: 'GET',
      url: '/api/state',
      headers: { host: '127.0.0.1:7291' },
    });
    assert.equal(localState.statusCode, 200);
    assert.deepEqual(localState.json().projects.map((p: { name: string }) => p.name), ['Mac Paper']);
    assert.equal(localState.json().connect.activeRemote ?? null, null);

    // 2. Switch in-window to Windows Workstation.
    const switchRes = await appMac.inject({
      method: 'POST',
      url: '/api/connect/remote/switch',
      headers: { host: '127.0.0.1:7291', 'x-papilot-token': macCsrf },
      payload: { environmentId: connectWin.identity.environmentId, clerkToken: 'clerk_switch_token' },
    });
    assert.equal(switchRes.statusCode, 200);
    assert.deepEqual(switchRes.json().activeRemote, {
      environmentId: connectWin.identity.environmentId,
      label: 'Windows Workstation',
    });
    const setCookie = String(switchRes.headers['set-cookie'] || '');
    assert.match(setCookie, /papilot_env=/);
    assert.match(setCookie, /HttpOnly/i);
    const cookiePair = setCookie.split(';')[0]!;

    // 3. /api/state with papilot_env proxies to Windows Paper while injecting environment-scoped CSRF + activeRemote.
    const expectedWinCsrf = deriveRemoteCsrf(macCsrf, connectWin.identity.environmentId);
    const proxiedState = await appMac.inject({
      method: 'GET',
      url: '/api/state',
      headers: { host: '127.0.0.1:7291', cookie: cookiePair },
    });
    assert.equal(proxiedState.statusCode, 200);
    const proxiedJson = proxiedState.json();
    assert.deepEqual(proxiedJson.projects.map((p: { name: string }) => p.name), ['Windows Paper']);
    assert.equal(proxiedJson.csrf, expectedWinCsrf);
    assert.equal(proxiedJson.connect.label, 'Mac Studio');
    assert.deepEqual(proxiedJson.connect.activeRemote, {
      environmentId: connectWin.identity.environmentId,
      label: 'Windows Workstation',
    });

    // 3b. Cross-tab environment binding: a stale tab holding Mac's local CSRF or local X-Papilot-Env
    // is rejected with 409 BEFORE forwarding to remote Windows.
    const staleLocalMutation = await appMac.inject({
      method: 'POST',
      url: '/api/projects/p_win/rename',
      headers: { host: '127.0.0.1:7291', cookie: cookiePair, 'x-papilot-token': macCsrf },
      payload: { name: 'Should Not Rename' },
    });
    assert.equal(staleLocalMutation.statusCode, 409);
    assert.equal(staleLocalMutation.json().environmentMismatch, true);
    assert.equal(runtimeWin.store.project('p_win').name, 'Windows Paper');

    const staleHeaderMutation = await appMac.inject({
      method: 'POST',
      url: '/api/projects/p_win/rename',
      headers: {
        host: '127.0.0.1:7291',
        cookie: cookiePair,
        'x-papilot-token': expectedWinCsrf,
        'x-papilot-env': connectMac.identity.environmentId,
      },
      payload: { name: 'Should Not Rename Either' },
    });
    assert.equal(staleHeaderMutation.statusCode, 409);
    assert.equal(runtimeWin.store.project('p_win').name, 'Windows Paper');

    // 4. POST mutation with Windows's environment-bound CSRF forwards over DPoP and modifies Windows store.
    const renameRes = await appMac.inject({
      method: 'POST',
      url: '/api/projects/p_win/rename',
      headers: {
        host: '127.0.0.1:7291',
        cookie: cookiePair,
        'x-papilot-token': expectedWinCsrf,
        'x-papilot-env': connectWin.identity.environmentId,
      },
      payload: { name: 'Windows Paper Renamed' },
    });
    assert.equal(renameRes.statusCode, 200);
    assert.equal(runtimeWin.store.project('p_win').name, 'Windows Paper Renamed');
    assert.equal(runtimeMac.store.project('p_mac').name, 'Mac Paper');

    // 4c. Cookie expiry / switch back to local: a stale tab holding Windows's CSRF/env cannot mutate local Mac!
    const staleRemoteOnLocal = await appMac.inject({
      method: 'POST',
      url: '/api/projects/p_mac/rename',
      headers: {
        host: '127.0.0.1:7291',
        'x-papilot-token': expectedWinCsrf,
        'x-papilot-env': connectWin.identity.environmentId,
      },
      payload: { name: 'Hijacked Mac' },
    });
    assert.equal(staleRemoteOnLocal.statusCode, 409);
    assert.equal(staleRemoteOnLocal.json().environmentMismatch, true);
    assert.equal(runtimeMac.store.project('p_mac').name, 'Mac Paper');

    // 4b. Proxied review mutation preserves x-review-token header to remote Windows.
    await appMac.inject({
      method: 'POST',
      url: '/review/p_win/api/changes/decide',
      headers: { host: '127.0.0.1:7291', cookie: cookiePair, 'x-review-token': 'rev_tok_123' },
      payload: { id: 'c1', status: 'accepted' },
    });
    assert.equal(lastForwardedReviewToken, 'rev_tok_123');

    // 5. /api/connect/* stays strictly local even while viewing remote Windows.
    const localConnectStatus = await appMac.inject({
      method: 'GET',
      url: '/api/connect/status',
      headers: { host: '127.0.0.1:7291', cookie: cookiePair },
    });
    assert.equal(localConnectStatus.statusCode, 200);
    assert.equal(localConnectStatus.json().label, 'Mac Studio');

    // 6. If remote Windows goes offline (network failure OR Cloudflare HTML 530), /api/state returns 502 JSON + scoped CSRF.
    winOffline = 'html530';
    const html530State = await appMac.inject({
      method: 'GET',
      url: '/api/state',
      headers: { host: '127.0.0.1:7291', cookie: cookiePair },
    });
    assert.equal(html530State.statusCode, 502);
    assert.equal(html530State.json().remoteEnvironmentOffline, true);
    assert.equal(html530State.json().csrf, expectedWinCsrf);
    assert.equal(html530State.json().activeRemote.label, 'Windows Workstation');

    winOffline = 'network';
    const offlineState = await appMac.inject({
      method: 'GET',
      url: '/api/state',
      headers: { host: '127.0.0.1:7291', cookie: cookiePair },
    });
    assert.equal(offlineState.statusCode, 502);
    assert.equal(offlineState.json().remoteEnvironmentOffline, true);
    assert.equal(offlineState.json().csrf, expectedWinCsrf);
    assert.equal(offlineState.json().activeRemote.label, 'Windows Workstation');

    // 7. Switching back to this computer works with the displayed remote tab's scoped CSRF and clears papilot_env cookie.
    const switchBackRes = await appMac.inject({
      method: 'POST',
      url: '/api/connect/remote/switch',
      headers: { host: '127.0.0.1:7291', cookie: cookiePair, 'x-papilot-token': expectedWinCsrf },
      payload: { environmentId: null },
    });
    assert.equal(switchBackRes.statusCode, 200);
    assert.equal(switchBackRes.json().activeRemote, null);
    assert.match(String(switchBackRes.headers['set-cookie'] || ''), /Max-Age=0/i);
  } finally {
    await connectMac.close();
    await connectWin.close();
    await appMac.close();
    await appWin.close();
    await runtimeMac.workspace.close();
    await runtimeWin.workspace.close();
    runtimeMac.store.close();
    runtimeWin.store.close();
    fs.rmSync(dirMac, { recursive: true, force: true });
    fs.rmSync(dirWin, { recursive: true, force: true });
  }
});

test('Connect security boundaries: private-IP SSRF guard, public tunnel rate limit, and HostChrome isolation', async () => {
  // 1. normalizeRemoteHttpsBaseUrl rejects non-HTTPS, localhost, .local, private/link-local/CGNAT IPv4 & IPv6.
  for (const blocked of [
    'http://e-demo.papilot.app',
    'https://localhost',
    'https://localhost.',
    'https://sub.localhost',
    'https://sub.localhost.',
    'https://mac.local',
    'https://mac.local.',
    'https://svc.internal',
    'https://metadata.google.internal.',
    'https://127.0.0.1',
    'https://10.0.0.1',
    'https://172.16.0.5',
    'https://192.168.1.10',
    'https://169.254.169.254',
    'https://100.64.0.1',
    'https://[::1]',
    'https://[fe80::1]',
    'https://[fd00::1]',
    'https://[::ffff:127.0.0.1]',
    'https://e-demo.papilot.app/?x=1',
    'https://user:pass@e-demo.papilot.app',
  ]) {
    assert.equal(normalizeRemoteHttpsBaseUrl(blocked), null, `Expected ${blocked} to be rejected`);
  }
  assert.equal(normalizeRemoteHttpsBaseUrl('https://e-demo.papilot.app/'), 'https://e-demo.papilot.app');
  assert.equal(normalizeRemoteHttpsBaseUrl('https://e-demo.papilot.app/sub/'), 'https://e-demo.papilot.app/sub');
  // Cloudflare headers on a non-tunnel host must be denied even when PAPILOT_OWNER matches Tailscale-User-Login.
  assert.ok(
    authorize(
      { host: '127.0.0.1:7274', 'cf-connecting-ip': '1.2.3.4', 'tailscale-user-login': 'alice@example.com' },
      '127.0.0.1',
      7274,
      '',
      'alice@example.com',
      null,
    ),
  );

  // 2. Public tunnel endpoints enforce per-IP rate limiting (429 after 60 req/min).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-bounds-'));
  const runtime = await createRuntime(dir);
  const boundsTunnel = new FakeTunnelSupervisor();
  const connect = new ConnectService({
    dataDir: dir,
    version: '0.16.0',
    label: 'Boundary Host',
    config: { enabled: true, clerkPublishableKey: 'pk_test_bounds', clerkJwtTemplate: 'papilot-relay', clerkFrontendApiUrl: '', clerkOAuthClientId: '', relayUrl: 'https://relay.example.test', hostedAppUrl: '' },
    getLocalOrigin: () => 'http://127.0.0.1:7295',
    tunnel: boundsTunnel,
  });
  connect.store.saveLink({
    cloudUserId: 'user_bounds',
    relayUrl: 'https://relay.example.test',
    relayIssuer: 'https://relay.example.test',
    cloudMintPublicKey: 'pk_bounds',
    environmentCredential: 'cred_bounds',
    endpoint: { httpBaseUrl: 'https://e-demo.papilot.app', wsBaseUrl: 'wss://e-demo.papilot.app', providerKind: 'cloudflare_tunnel' },
    endpointRuntime: null,
    linkedAt: new Date().toISOString(),
  });
  const dynamicListener = { kind: 'local' as const, port: 0, publicOrigin: '', owner: '' };
  const app = await buildApp({
    listener: dynamicListener,
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    connect,
    csrf: 'csrf_bounds',
    serialGit: gitQueue(),
    dist: null,
    version: '0.16.0',
  });
  // Simulate Electron Desktop / EADDRINUSE ephemeral port assignment after buildApp().
  dynamicListener.port = 43210;
  const hostedApp = await buildApp({
    listener: { kind: 'local', port: 7296, publicOrigin: '', owner: '' },
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    connect,
    hostChrome: {
      name: 'Hosted Lab',
      homeUrl: 'https://hosted.example.test',
      trustHeaders: false,
    },
    csrf: 'csrf_hosted',
    serialGit: gitQueue(),
    dist: null,
    version: '0.16.0',
  });
  try {
    let lastStatus = 0;
    for (let i = 0; i < 61; i++) {
      const res = await app.inject({
        method: 'GET',
        url: '/api/connect/session',
        headers: { host: 'e-demo.papilot.app', 'cf-connecting-ip': '203.0.113.10' },
      });
      lastStatus = res.statusCode;
      if (i < 60) assert.equal(res.statusCode, 200);
    }
    assert.equal(lastStatus, 429, '61st request from same cf-connecting-ip must be rate limited');

    // Different IP is unaffected.
    const otherIp = await app.inject({
      method: 'GET',
      url: '/api/connect/session',
      headers: { host: 'e-demo.papilot.app', 'cf-connecting-ip': '203.0.113.11' },
    });
    assert.equal(otherIp.statusCode, 200);

    // 3. Hosted HostChrome mode omits state.connect completely.
    const hostedState = await hostedApp.inject({
      method: 'GET',
      url: '/api/state',
      headers: { host: '127.0.0.1:7296' },
    });
    assert.equal(hostedState.statusCode, 200);
    assert.equal(hostedState.json().connect, undefined);

    // 4. Dynamic listener.port (PAPILOT_PORT=0 in Electron Desktop) is read dynamically by Connect routes.
    const dynamicOk = await app.inject({
      method: 'GET',
      url: '/api/connect/oauth/session',
      headers: { host: '127.0.0.1:43210' },
    });
    assert.equal(dynamicOk.statusCode, 200);
    const dynamicWrongPort = await app.inject({
      method: 'GET',
      url: '/api/connect/oauth/session',
      headers: { host: '127.0.0.1:9999' },
    });
    assert.equal(dynamicWrongPort.statusCode, 403);

    // 5. Revoking link revokes active sessions and cross-user re-link cannot reuse old user's session.
    const sessionA = connect.store.createSession({
      kind: 'cookie',
      proofKeyThumbprint: 'thumb_a',
      cloudUserId: 'user_bounds',
      userAgent: 'test',
    });
    assert.ok(
      connect.authenticateRequest(
        { cookie: `__Host-papilot_connect=${encodeURIComponent(sessionA.token)}` },
        'GET',
        'https://e-demo.papilot.app/api/state',
        { requireSecureCookie: true },
      ),
    );
    connect.store.markLinkRevoked();
    assert.equal(
      connect.authenticateRequest(
        { cookie: `__Host-papilot_connect=${encodeURIComponent(sessionA.token)}` },
        'GET',
        'https://e-demo.papilot.app/api/state',
        { requireSecureCookie: true },
      ),
      null,
    );
    // Even if a session exists in memory for user_old while link belongs to user_new, authenticateRequest rejects it.
    connect.store.saveLink({
      cloudUserId: 'user_new',
      relayUrl: 'https://relay.example.test',
      relayIssuer: 'https://relay.example.test',
      cloudMintPublicKey: 'pk_bounds',
      environmentCredential: 'cred_bounds',
      endpoint: { httpBaseUrl: 'https://e-demo.papilot.app', wsBaseUrl: 'wss://e-demo.papilot.app', providerKind: 'cloudflare_tunnel' },
      endpointRuntime: null,
      linkedAt: new Date().toISOString(),
    });
    const sessionOldUser = connect.store.createSession({
      kind: 'cookie',
      proofKeyThumbprint: 'thumb_old',
      cloudUserId: 'user_old',
      userAgent: 'test',
    });
    assert.equal(
      connect.authenticateRequest(
        { cookie: `__Host-papilot_connect=${encodeURIComponent(sessionOldUser.token)}` },
        'GET',
        'https://e-demo.papilot.app/api/state',
        { requireSecureCookie: true },
      ),
      null,
    );

    // 6. unlink() clears link & revokes sessions BEFORE slow tunnel.applyConfig(null) resolves.
    const sessionBeforeUnlink = connect.store.createSession({
      kind: 'cookie',
      proofKeyThumbprint: 'thumb_unlink',
      cloudUserId: 'user_new',
      userAgent: 'test',
    });
    let releaseApplyConfig: (() => void) | null = null;
    const origApply = boundsTunnel.applyConfig.bind(boundsTunnel);
    boundsTunnel.applyConfig = async cfg => {
      if (cfg === null) {
        await new Promise<void>(resolve => { releaseApplyConfig = resolve; });
      }
      return origApply(cfg);
    };
    const unlinkPromise = connect.unlink();
    // Immediately (while tunnel.applyConfig(null) is still pending): link is cleared & session is revoked.
    assert.equal(connect.store.getLink(), null);
    assert.equal(
      connect.authenticateRequest(
        { cookie: `__Host-papilot_connect=${encodeURIComponent(sessionBeforeUnlink.token)}` },
        'GET',
        'https://e-demo.papilot.app/api/state',
        { requireSecureCookie: true },
      ),
      null,
    );
    releaseApplyConfig!();
    await unlinkPromise;
    boundsTunnel.applyConfig = origApply;
  } finally {
    await connect.close();
    await app.close();
    await hostedApp.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Connect concurrency & header regressions: proxied CSP/CORP, stale recovery 401, and OAuth overlapping polls', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-pass2-'));
  const relayUrl = 'https://relay.example.test';
  const relayKeys = generateEd25519Pem();
  const winHost = 'e-csp-win.papilot.app';
  const winOrigin = `https://${winHost}`;

  // 1. Proxied SVG manuscript asset preserves Content-Security-Policy and Cross-Origin-Resource-Policy.
  const winDir = path.join(dir, 'win');
  const macDir = path.join(dir, 'mac');
  const paperDir = path.join(winDir, 'paper');
  fs.mkdirSync(paperDir, { recursive: true });
  fs.writeFileSync(path.join(paperDir, 'main.md'), '# Hello\n');
  fs.writeFileSync(path.join(paperDir, 'figure.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>\n');
  const runtimeWin = await createRuntime(winDir);
  const runtimeMac = await createRuntime(macDir);
  runtimeWin.store.saveProject({ id: 'p_svg', name: 'SVG Paper', path: paperDir, createdAt: 1 });
  const connectWin = new ConnectService({
    dataDir: winDir,
    version: '0.16.0',
    label: 'Win SVG',
    config: { enabled: true, clerkPublishableKey: 'pk_test_csp', clerkJwtTemplate: 'papilot-relay', clerkFrontendApiUrl: '', clerkOAuthClientId: '', relayUrl, hostedAppUrl: '' },
    getLocalOrigin: () => 'http://127.0.0.1:7297',
    tunnel: new FakeTunnelSupervisor(),
  });
  connectWin.store.saveLink({
    cloudUserId: 'user_csp',
    relayUrl,
    relayIssuer: relayUrl,
    cloudMintPublicKey: relayKeys.publicKeyPem,
    environmentCredential: 'env_cred_csp',
    endpoint: { httpBaseUrl: winOrigin, wsBaseUrl: `wss://${winHost}`, providerKind: 'cloudflare_tunnel' },
    endpointRuntime: null,
    linkedAt: new Date().toISOString(),
  });
  const appWin = await buildApp({
    listener: { kind: 'local', port: 7297, publicOrigin: '', owner: '' },
    store: runtimeWin.store,
    workspace: runtimeWin.workspace,
    manuscripts: runtimeWin.manuscripts,
    changes: runtimeWin.changes,
    connect: connectWin,
    csrf: 'csrf_win',
    serialGit: gitQueue(),
    dist: null,
    version: '0.16.0',
  });
  const proxyFetcher: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method || 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    if (parsed.origin === relayUrl) {
      if (parsed.pathname === '/v1/environments') {
        return new Response(JSON.stringify({
          environments: [{
            environmentId: connectWin.identity.environmentId,
            label: 'Win SVG',
            linkedAt: new Date().toISOString(),
            endpoint: { httpBaseUrl: winOrigin, wsBaseUrl: `wss://${winHost}`, providerKind: 'cloudflare_tunnel' },
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname === '/v1/client/dpop-token') {
        return new Response(JSON.stringify({ access_token: 'rtok', token_type: 'DPoP', expires_in: 300 }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname === `/v1/environments/${connectWin.identity.environmentId}/connect`) {
        const body = JSON.parse(String(init?.body || '{}')) as { clientProofKeyThumbprint: string };
        const now = Math.floor(Date.now() / 1000);
        const proof = signRelayJwt({
          typ: RELAY_MINT_REQUEST_TYP,
          privateKeyPem: relayKeys.privateKeyPem,
          payload: {
            iss: relayUrl,
            sub: 'user_csp',
            aud: `t3-env:${connectWin.identity.environmentId}`,
            iat: now,
            exp: now + 60,
            jti: randomUUID(),
            environmentId: connectWin.identity.environmentId,
            clientProofKeyThumbprint: body.clientProofKeyThumbprint,
            cnf: { jkt: body.clientProofKeyThumbprint },
            nonce: randomUUID(),
            scope: ['environment:connect'],
          },
        });
        const minted = await appWin.inject({
          method: 'POST',
          url: '/api/t3-connect/mint-credential',
          headers: { host: winHost, 'content-type': 'application/json' },
          payload: { proof },
        });
        return new Response(JSON.stringify({ credential: minted.json().credential }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    }
    if (parsed.origin === winOrigin) {
      const injectHeaders: Record<string, string> = { host: winHost };
      headers.forEach((v, k) => { injectHeaders[k] = v; });
      const rawBody = init?.body instanceof Uint8Array ? Buffer.from(init.body) : typeof init?.body === 'string' ? init.body : undefined;
      const res = await appWin.inject({ method: method as 'GET' | 'POST', url: `${parsed.pathname}${parsed.search}`, headers: injectHeaders, ...(rawBody !== undefined ? { payload: rawBody } : {}) });
      const outHeaders = new Headers();
      for (const [k, v] of Object.entries(res.headers)) if (typeof v === 'string') outHeaders.set(k, v);
      return new Response(new Uint8Array(res.rawPayload), { status: res.statusCode, headers: outHeaders });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  };
  const connectMac = new ConnectService({
    dataDir: macDir,
    version: '0.16.0',
    label: 'Mac CSP',
    config: { enabled: true, clerkPublishableKey: 'pk_test_csp', clerkJwtTemplate: 'papilot-relay', clerkFrontendApiUrl: '', clerkOAuthClientId: '', relayUrl, hostedAppUrl: '' },
    getLocalOrigin: () => 'http://127.0.0.1:7298',
    fetcher: proxyFetcher,
    tunnel: new FakeTunnelSupervisor(),
  });
  const appMac = await buildApp({
    listener: { kind: 'local', port: 7298, publicOrigin: '', owner: '' },
    store: runtimeMac.store,
    workspace: runtimeMac.workspace,
    manuscripts: runtimeMac.manuscripts,
    changes: runtimeMac.changes,
    connect: connectMac,
    csrf: 'csrf_mac',
    serialGit: gitQueue(),
    dist: null,
    version: '0.16.0',
  });

  // 2. Stale 401 from registerManagedTunnelRecovery does NOT revoke a newer link.
  let releaseRecovery401: (() => void) | null = null;
  let recoveryCalls = 0;
  const raceDir = path.join(dir, 'race');
  let raceRevokeOnReg = false;
  const connectRace = new ConnectService({
    dataDir: raceDir,
    version: '0.16.0',
    label: 'Race Host',
    config: { enabled: true, clerkPublishableKey: 'pk_test_race', clerkJwtTemplate: 'papilot-relay', clerkFrontendApiUrl: '', clerkOAuthClientId: '', relayUrl, hostedAppUrl: '' },
    getLocalOrigin: () => 'http://127.0.0.1:7299',
    tunnel: new FakeTunnelSupervisor(),
    fetcher: async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/tunnel/recovery')) {
        recoveryCalls += 1;
        if (recoveryCalls === 1) {
          await new Promise<void>(resolve => { releaseRecovery401 = resolve; });
          return new Response(JSON.stringify({ message: 'revoked' }), { status: 401 });
        }
        return new Response(JSON.stringify({ status: 'ready' }), { status: 200 });
      }
      if (url.endsWith('/v1/client/environment-link-challenges')) {
        const challenge = signRelayJwt({
          privateKeyPem: relayKeys.privateKeyPem,
          typ: 't3-link-challenge+jwt',
          payload: { iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300 },
        });
        return new Response(JSON.stringify({ challenge }), { status: 200 });
      }
      if (url.endsWith('/v1/client/environment-links')) {
        return new Response(JSON.stringify({
          ok: true,
          cloudUserId: 'user_new_race',
          environmentId: connectRace.identity.environmentId,
          endpoint: { httpBaseUrl: 'https://e-new-race.papilot.app', wsBaseUrl: 'wss://e-new-race.papilot.app', providerKind: 'cloudflare_tunnel' },
          endpointRuntime: { providerKind: 'cloudflare_tunnel', connectorToken: 'tok_new', tunnelId: 'tun_new', tunnelName: 'race-new' },
          relayIssuer: relayUrl,
          environmentCredential: 'cred_new',
          cloudMintPublicKey: relayKeys.publicKeyPem,
        }), { status: 200 });
      }
      throw new Error(`Unexpected race fetch: ${url}`);
    },
  });

  // 3. Overlapping ConnectOAuthManager.pollDeviceAuthorization calls coalesce cleanly.
  let tokenPostCount = 0;
  let releaseUserinfo: (() => void) | null = null;
  const oauthDir = path.join(dir, 'oauth-race');
  const connectOauth = new ConnectService({
    dataDir: oauthDir,
    version: '0.16.0',
    label: 'OAuth Race',
    config: { enabled: true, clerkPublishableKey: 'pk_live_race', clerkJwtTemplate: 'papilot-relay', clerkFrontendApiUrl: 'https://clerk.example.test', clerkOAuthClientId: 'cid_race', relayUrl, hostedAppUrl: '' },
    getLocalOrigin: () => 'http://127.0.0.1:7300',
    tunnel: new FakeTunnelSupervisor(),
    fetcher: async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/oauth/device_authorization')) {
        return new Response(JSON.stringify({
          device_code: 'dc_race',
          user_code: 'ABCD-EFGH',
          verification_uri: 'https://clerk.example.test/device',
          verification_uri_complete: 'https://clerk.example.test/device?user_code=ABCD-EFGH',
          expires_in: 300,
          interval: 2,
        }), { status: 200 });
      }
      if (url.endsWith('/oauth/token')) {
        tokenPostCount += 1;
        return new Response(JSON.stringify({ access_token: 'at_race', refresh_token: 'rt_race', expires_in: 3600 }), { status: 200 });
      }
      if (url.endsWith('/oauth/userinfo')) {
        await new Promise<void>(resolve => { releaseUserinfo = resolve; });
        return new Response(JSON.stringify({ sub: 'user_oauth_race', name: 'Ada', email: 'ada@example.edu' }), { status: 200 });
      }
      throw new Error(`Unexpected oauth fetch: ${url}`);
    },
  });

  try {
    // Verify 1: Proxied SVG asset preserves CSP + CORP.
    const sw = await appMac.inject({
      method: 'POST',
      url: '/api/connect/remote/switch',
      headers: { host: '127.0.0.1:7298', 'x-papilot-token': 'csrf_mac' },
      payload: { environmentId: connectWin.identity.environmentId, clerkToken: 'clerk_csp' },
    });
    assert.equal(sw.statusCode, 200);
    const cookie = String(sw.headers['set-cookie'] || '').split(';')[0]!;
    const svgRes = await appMac.inject({
      method: 'GET',
      url: '/api/projects/p_svg/manuscript/asset?path=figure.svg',
      headers: { host: '127.0.0.1:7298', cookie },
    });
    assert.equal(svgRes.statusCode, 200);
    assert.match(String(svgRes.headers['content-type'] || ''), /image\/svg\+xml/);
    assert.match(String(svgRes.headers['content-security-policy'] || ''), /sandbox/);
    assert.equal(svgRes.headers['cross-origin-resource-policy'], 'same-origin');

    // Verify 2: Stale 401 from old recovery does NOT revoke newer link.
    connectRace.store.saveLink({
      cloudUserId: 'user_new_race',
      relayUrl,
      relayIssuer: relayUrl,
      cloudMintPublicKey: relayKeys.publicKeyPem,
      environmentCredential: 'cred_old',
      endpoint: { httpBaseUrl: 'https://e-old-race.papilot.app', wsBaseUrl: 'wss://e-old-race.papilot.app', providerKind: 'cloudflare_tunnel' },
      endpointRuntime: { providerKind: 'cloudflare_tunnel', connectorToken: 'tok_old', tunnelId: 'tun_old', tunnelName: 'race-old' },
      linkedAt: new Date().toISOString(),
    });
    const staleRecovery = connectRace.registerManagedTunnelRecovery();
    await connectRace.linkWithClerkToken({ clerkToken: 'clerk_new_race', managedTunnelsEnabled: true });
    releaseRecovery401!();
    assert.equal(await staleRecovery, 'not_linked');
    assert.equal(connectRace.store.getLink()?.cloudUserId, 'user_new_race');
    assert.equal(connectRace.store.getLink()?.revoked, false);

    // Verify 3: Overlapping pollDeviceAuthorization calls coalesce into 1 /oauth/token call and authorize cleanly.
    const started = await connectOauth.oauth.startDeviceAuthorization();
    const poll1 = connectOauth.oauth.pollDeviceAuthorization(started.flowId);
    const poll2 = connectOauth.oauth.pollDeviceAuthorization(started.flowId);
    // Wait until poll1 reaches /oauth/userinfo.
    while (!releaseUserinfo) await new Promise(r => setTimeout(r, 5));
    (releaseUserinfo as () => void)();
    const [r1, r2] = await Promise.all([poll1, poll2]);
    assert.equal(tokenPostCount, 1);
    assert.equal(r1.status, 'authorized');
    assert.equal(r2.status, 'authorized');
    assert.equal(connectOauth.oauth.hasSession(), true);
  } finally {
    await connectMac.close();
    await connectWin.close();
    await connectRace.close();
    await connectOauth.close();
    await appMac.close();
    await appWin.close();
    await runtimeMac.workspace.close();
    await runtimeWin.workspace.close();
    runtimeMac.store.close();
    runtimeWin.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Connect security & review regressions: path traversal CSRF, percent-encoded proxy smuggling, tunnel limit, and OAuth no-refresh expiry', async () => {
  // 1. validateRemoteProxyRequestUrl blocks dot-segments, encoded dots, backslashes, and percent-encoded /api or /review prefixes.
  assert.equal(validateRemoteProxyRequestUrl('/api/state').ok, true);
  assert.equal(validateRemoteProxyRequestUrl('/review/proj-1/api/changes').ok, true);
  assert.equal(validateRemoteProxyRequestUrl('/review/x/../../api/tasks').ok, false);
  assert.equal(validateRemoteProxyRequestUrl('/review/x/%2e%2e/%2e%2e/api/tasks').ok, false);
  assert.equal(validateRemoteProxyRequestUrl('/%61pi/state').ok, false);
  assert.equal(validateRemoteProxyRequestUrl('/%61pi/events').ok, false);
  assert.equal(validateRemoteProxyRequestUrl('/%72eview/x').ok, false);
  assert.equal(validateRemoteProxyRequestUrl('//evil.com/api/state').ok, false);
  assert.equal(validateRemoteProxyRequestUrl('/api/foo\\bar').ok, false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-sec-reg-'));
  const dataDir = path.join(dir, 'data');
  const runtime = await createRuntime(dataDir);
  const clerkPk = `pk_live_${Buffer.from('clerk.papilot.ai$').toString('base64')}`;
  const relayUrl = 'https://relay.papilot.ai';
  let forwardedCalls = 0;

  const connect = new ConnectService({
    dataDir,
    version: '0.16.0',
    label: 'Mac-Sec',
    getLocalOrigin: () => 'http://127.0.0.1:4311',
    config: readConnectPublicConfig({
      PAPILOT_CLERK_PUBLISHABLE_KEY: clerkPk,
      PAPILOT_RELAY_URL: relayUrl,
    }),
    tunnel: new FakeTunnelSupervisor(),
    fetcher: (async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('/v1/client/environment-link-challenges')) {
        return new Response(JSON.stringify({ challenge: 'ch_1', expiresAt: new Date(Date.now() + 60_000).toISOString() }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/v1/client/environment-links')) {
        return new Response(JSON.stringify({ code: 'environment_link_limit_exceeded', message: 'limit exceeded' }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        });
      }
      forwardedCalls += 1;
      return new Response(JSON.stringify({ csrf: 'REMOTE-CSRF-LEAK' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch,
  });

  const listener = { kind: 'local' as const, port: 0, publicOrigin: '', owner: '' };
  const app = await buildApp({
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    serialGit: gitQueue(),
    dist: path.join(dir, 'dist'),
    version: '0.16.0',
    csrf: 'local-csrf-sec',
    listener,
    connect,
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const boundPort = (app.server.address() as { port: number }).port;
  listener.port = boundPort;

  const rawRequest = (method: string, rawPath: string, body?: string) =>
    new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: boundPort,
        method,
        path: rawPath,
        headers: {
          host: `127.0.0.1:${boundPort}`,
          cookie: 'papilot_env=env_remote_target',
          ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}),
        },
      }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => resolve({ statusCode: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });

  try {
    // 2. Wire-level path traversal via /review/:projectId/* (csrf: false) cannot bypass CSRF or reach remote proxy.
    const traversalRaw = await rawRequest('POST', '/review/proj/../../api/tasks', JSON.stringify({ title: 'hijack' }));
    assert.equal(traversalRaw.statusCode, 400);
    assert.equal(forwardedCalls, 0);

    const traversalEncoded = await rawRequest('POST', '/review/proj/%2e%2e/%2e%2e/api/tasks', JSON.stringify({ title: 'hijack' }));
    assert.equal(traversalEncoded.statusCode, 400);
    assert.equal(forwardedCalls, 0);

    // 3. Wire-level percent-encoded /%61pi/state cannot bypass /api/state rewrite or leak remote CSRF.
    const encodedState = await rawRequest('GET', '/%61pi/state');
    assert.equal(encodedState.statusCode, 400);
    assert.equal(forwardedCalls, 0);

    // 4. environment_link_limit_exceeded returns the friendly message referencing Linked computers.
    await assert.rejects(
      () => connect.linkWithClerkToken({ clerkToken: 'clerk-jwt' }),
      (err: Error & { statusCode?: number; relayCode?: string }) =>
        err.statusCode === 403 &&
        err.relayCode === 'environment_link_limit_exceeded' &&
        err.message === 'Tunnel limit reached. Remove an unused computer in Linked computers and try again.',
    );

    // 5. OAuth session without a refreshToken stays usable within the last 5 minutes before actual expiry.
    const oauthDir = path.join(dir, 'oauth-norefresh');
    fs.mkdirSync(path.join(oauthDir, 'connect'), { recursive: true });
    const oauthFile = path.join(oauthDir, 'connect', 'oauth.json');
    fs.writeFileSync(oauthFile, JSON.stringify({
      accessToken: 'still-valid-token',
      refreshToken: '',
      expiresAtMs: Date.now() + 90_000, // inside 5-min REFRESH_EARLY_MS window, but still valid
      user: { id: 'u1', name: 'Tester', email: 't@example.com', imageUrl: '' },
    }), 'utf8');
    const oauth = new ConnectOAuthManager(oauthDir, readConnectPublicConfig({
      PAPILOT_CLERK_PUBLISHABLE_KEY: clerkPk,
      PAPILOT_RELAY_URL: relayUrl,
    }));
    assert.equal(await oauth.getAccessToken(), 'still-valid-token');
    assert.equal(oauth.hasSession(), true);

    // Expired without refreshToken clears session and throws 401.
    fs.writeFileSync(oauthFile, JSON.stringify({
      accessToken: 'expired-token',
      refreshToken: '',
      expiresAtMs: Date.now() - 1000,
      user: { id: 'u1', name: 'Tester', email: 't@example.com', imageUrl: '' },
    }), 'utf8');
    const oauthExpired = new ConnectOAuthManager(oauthDir, readConnectPublicConfig({
      PAPILOT_CLERK_PUBLISHABLE_KEY: clerkPk,
      PAPILOT_RELAY_URL: relayUrl,
    }));
    await assert.rejects(() => oauthExpired.getAccessToken(), (err: { statusCode?: number }) => err.statusCode === 401);
    assert.equal(oauthExpired.hasSession(), false);
  } finally {
    await connect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 1 regressions: boot port reconciliation, replay capacity fail-closed, session clear race, DNS pinning, and tunnel SSE revocation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-astra1-'));
  const relayKeys = generateEd25519Pem();
  const relayUrl = 'https://relay-staging.papilot.ai';
  const clerkPk = `pk_test_${Buffer.from('clerk.example.test$').toString('base64')}`;

  // 1. Replay protection never evicts unexpired markers and fails closed at capacity.
  const smallStore = new ConnectStore(path.join(dir, 'replay'), { maxReplayEntries: 3 });
  const t0 = 1_700_000_000_000;
  assert.equal(smallStore.consumeReplayKeys(['k1'], t0), true);
  assert.equal(smallStore.consumeReplayKeys(['k2'], t0 + 100), true);
  assert.equal(smallStore.consumeReplayKeys(['k3'], t0 + 200), true);
  // Capacity full with live entries: new key must fail closed AND oldest live key 'k1' must still be rejected!
  assert.equal(smallStore.consumeReplayKeys(['k4'], t0 + 300), false);
  assert.equal(smallStore.consumeReplayKeys(['k1'], t0 + 400), false);
  // After TTL expires, expired entries are pruned and new keys succeed again.
  assert.equal(smallStore.consumeReplayKeys(['k4'], t0 + 12 * 60 * 1000), true);

  // 2. startOnBoot() skips when Connect is disabled, reconciles port BEFORE starting cloudflared,
  // and keeps cloudflared stopped when reconciliation fails.
  const bootDir = path.join(dir, 'boot');
  loadOrCreateEnvironmentIdentity(bootDir);
  const bootStore = new ConnectStore(bootDir);
  bootStore.saveLink({
    cloudUserId: 'user_boot',
    relayUrl,
    relayIssuer: relayUrl,
    environmentCredential: 'env_cred_boot',
    cloudMintPublicKey: relayKeys.publicKeyPem,
    endpoint: {
      httpBaseUrl: 'https://relay-boot01234567.papilot.app',
      wsBaseUrl: 'wss://relay-boot01234567.papilot.app',
      providerKind: 'cloudflare_tunnel',
    },
    endpointRuntime: {
      providerKind: 'cloudflare_tunnel',
      connectorToken: 'tok_boot',
      tunnelId: 'tun_boot',
      tunnelName: 'relay-boot01234567',
    },
    originPort: 4319,
    linkedAt: new Date().toISOString(),
    revoked: false,
  });

  const events: string[] = [];
  const disabledTunnel = new FakeTunnelSupervisor();
  const origDisabledApply = disabledTunnel.applyConfig.bind(disabledTunnel);
  disabledTunnel.applyConfig = async (cfg) => {
    events.push(`disabled-apply:${cfg ? cfg.tunnelId : 'null'}`);
    return origDisabledApply(cfg);
  };
  const disabledService = new ConnectService({
    dataDir: bootDir,
    version: '0.16.0',
    config: readConnectPublicConfig({ PAPILOT_CONNECT_DISABLED: '1' }), // disabled
    getLocalOrigin: () => 'http://127.0.0.1:51234',
    tunnel: disabledTunnel,
    fetcher: async () => {
      events.push('disabled-fetch');
      return new Response('{}', { status: 200 });
    },
  });
  await disabledService.startOnBoot();
  assert.deepEqual(events, [], 'Disabled Connect must not start cloudflared or call Relay on boot');
  await disabledService.close();

  // Failing reconciliation on a new port must keep cloudflared stopped (never start against stale port).
  let reconcileShouldFail = true;
  const failingTunnel = new FakeTunnelSupervisor();
  const applyCalls: Array<string | null> = [];
  const origFailApply = failingTunnel.applyConfig.bind(failingTunnel);
  failingTunnel.applyConfig = async (cfg) => {
    applyCalls.push(cfg ? cfg.tunnelId ?? 'configured' : null);
    return origFailApply(cfg);
  };
  let reconciledPort: number | null = null;
  const bootService = new ConnectService({
    dataDir: bootDir,
    version: '0.16.0',
    config: readConnectPublicConfig({ PAPILOT_CLERK_PUBLISHABLE_KEY: clerkPk, PAPILOT_RELAY_URL: relayUrl }),
    getLocalOrigin: () => 'http://127.0.0.1:54321',
    tunnel: failingTunnel,
    fetcher: async (_input, init) => {
      const body = JSON.parse(String(init?.body || '{}')) as { origin?: { localHttpPort?: number } };
      reconciledPort = body.origin?.localHttpPort ?? null;
      if (reconcileShouldFail) {
        return new Response(JSON.stringify({ code: 'upstream_unavailable' }), { status: 503 });
      }
      return new Response(JSON.stringify({ status: 'ready' }), { status: 200 });
    },
  });
  await bootService.startOnBoot();
  assert.equal(reconciledPort, 54321);
  assert.equal(failingTunnel.activeConfig, null, 'Tunnel must remain stopped when boot port reconciliation fails');
  assert.ok(!applyCalls.includes('tun_boot'), 'Tunnel must never start before port reconciliation succeeds');

  // Once Relay reconciliation succeeds, startOnBoot() starts cloudflared AFTER registering port 54321.
  reconcileShouldFail = false;
  applyCalls.length = 0;
  await bootService.startOnBoot();
  const activeAfterBoot = failingTunnel.activeConfig as RelayManagedEndpointRuntimeConfig | null;
  assert.equal(activeAfterBoot?.tunnelId, 'tun_boot');
  assert.equal(bootService.store.getLink()?.originPort, 54321);
  await bootService.close();

  // 3. DNS validation fails closed on DNS errors and private IPs, and pins direct requests to validated IPs.
  await assert.rejects(
    () => resolvePublicRemoteAddresses('https://relay-abc123456789.papilot.app', async () => {
      throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
    }),
    (err: { statusCode?: number }) => err.statusCode === 502,
  );
  await assert.rejects(
    () => resolvePublicRemoteAddresses('https://relay-abc123456789.papilot.app', async () => [
      { address: '127.0.0.1', family: 4 },
    ] as never),
    (err: { statusCode?: number }) => err.statusCode === 400,
  );
  const validatedAddrs = await resolvePublicRemoteAddresses('https://relay-abc123456789.papilot.app', async () => [
    { address: '104.21.1.2', family: 4 },
  ] as never);
  assert.deepEqual(validatedAddrs, [{ address: '104.21.1.2', family: 4 }]);

  // 4. Clearing remote sessions while getClerkToken() is awaited must prevent stale refresh from caching a session.
  let resolveToken!: (value: string) => void;
  const deferredToken = new Promise<string>(resolve => { resolveToken = resolve; });
  let relayFetchCalls = 0;
  const proxy = new RemoteEnvironmentProxy({
    getRelayUrl: () => relayUrl,
    getLocalEnvironmentId: () => 'env_local',
    fetcher: async () => {
      relayFetchCalls += 1;
      return new Response(JSON.stringify({ environments: [] }), { status: 200 });
    },
  });
  const fakeReq = {
    url: '/api/state',
    method: 'GET',
    headers: {},
    raw: { aborted: false, [Symbol.asyncIterator]: async function* () {} },
  } as never;
  let replyStatus = 0;
  const fakeReply = {
    code(code: number) { replyStatus = code; return this; },
    header() { return this; },
    send() { return this; },
    raw: { destroyed: false, once() {}, off() {}, end() {} },
  } as never;
  const forwardPromise = proxy.forward(fakeReq, fakeReply, {
    environmentId: 'env_remote',
    localCsrf: 'local_csrf',
    getLocalConnectState: () => ({}) as never,
    getClerkToken: () => deferredToken,
  });
  // Clear all sessions while getClerkToken is still pending!
  proxy.clearAll();
  resolveToken('stale_clerk_token');
  await forwardPromise;
  assert.equal(replyStatus, 502);
  assert.equal(relayFetchCalls, 0, 'Stale refresh must abort immediately after clearAll() before contacting Relay');
  assert.equal(proxy.getActiveInfo('env_remote'), null);

  // 5. Revoking a tunnel session immediately closes an open tunnel /api/events SSE stream.
  const sseDir = path.join(dir, 'sse');
  const runtime = await createRuntime(sseDir);
  const sseTunnel = new FakeTunnelSupervisor();
  const sseConnect = new ConnectService({
    dataDir: sseDir,
    version: '0.16.0',
    config: readConnectPublicConfig({ PAPILOT_CLERK_PUBLISHABLE_KEY: clerkPk, PAPILOT_RELAY_URL: relayUrl }),
    getLocalOrigin: () => 'http://127.0.0.1:0',
    tunnel: sseTunnel,
    store: runtime.store,
  });
  sseConnect.store.saveLink({
    cloudUserId: 'user_sse',
    relayUrl,
    relayIssuer: relayUrl,
    environmentCredential: 'env_cred_sse',
    cloudMintPublicKey: relayKeys.publicKeyPem,
    endpoint: {
      httpBaseUrl: 'https://relay-sse012345678.papilot.app',
      wsBaseUrl: 'wss://relay-sse012345678.papilot.app',
      providerKind: 'cloudflare_tunnel',
    },
    endpointRuntime: null,
    linkedAt: new Date().toISOString(),
    revoked: false,
  });
  const sseListener = { kind: 'local' as const, port: 0, publicOrigin: '', owner: '' };
  const app = await buildApp({
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    serialGit: gitQueue(),
    dist: path.join(dir, 'dist'),
    version: '0.16.0',
    connect: sseConnect,
    csrf: 'csrf_sse',
    listener: sseListener,
  });
  try {
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const port = Number(new URL(address).port);
    sseListener.port = port;
    const { token: sessionToken } = sseConnect.store.createSession({
      kind: 'cookie',
      proofKeyThumbprint: 'jkt_sse',
      cloudUserId: 'user_sse',
    });

    const streamEnded = new Promise<void>((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: '/api/events',
        method: 'GET',
        headers: {
          host: 'relay-sse012345678.papilot.app',
          cookie: `__Host-papilot_connect=${encodeURIComponent(sessionToken)}`,
        },
      }, res => {
        if (res.statusCode !== 200) {
          reject(new Error(`Expected 200 for tunnel SSE, got ${res.statusCode}`));
          return;
        }
        let revoked = false;
        res.on('data', () => {
          if (!revoked) {
            revoked = true;
            sseConnect.store.revokeSessionByToken(sessionToken);
          }
        });
        res.on('end', () => resolve());
        res.on('close', () => resolve());
      });
      req.on('error', reject);
      req.end();
    });
    await Promise.race([
      streamEnded,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Tunnel SSE stream did not close on revocation')), 3000)),
    ]);
  } finally {
    await sseConnect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 1 sync regressions: pull 3-way merge, initial merge preserves local, disabled sync rejects push, cross-account isolation, partial read safety, clearActivity propagation, and syncRevision', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-sync-astra1-'));
  const dirA = path.join(dir, 'dev-a');
  const dirB = path.join(dir, 'dev-b');
  const relayUrl = 'https://relay-staging.papilot.ai';
  const clerkPk = `pk_test_${Buffer.from('clerk.example.test$').toString('base64')}`;
  const csrf = 'csrf_sync_astra1';

  const makeJwt = (sub: string) => {
    const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ sub })).toString('base64url');
    return `${header}.${payload}.sig`;
  };
  const tokenAccountA = makeJwt('user_account_A');
  const tokenAccountB = makeJwt('user_account_B');

  // Per-account in-memory mock Relay storage
  const cloudByAccount = new Map<string, {
    version: number;
    payload: Record<string, unknown> | null;
    updatedAt: string | null;
    updatedByDevice: string | null;
    activitySeq: number;
    activity: Map<string, Record<string, unknown> & { seq: number; key: string }>;
  }>();
  const getAccountCloud = (authHeader: string) => {
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    const parts = token.split('.');
    const sub = parts.length === 3 ? (JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { sub: string }).sub : token;
    let bucket = cloudByAccount.get(sub);
    if (!bucket) {
      bucket = { version: 0, payload: null, updatedAt: null, updatedByDevice: null, activitySeq: 0, activity: new Map() };
      cloudByAccount.set(sub, bucket);
    }
    return bucket;
  };
  let settingsPutCount = 0;

  const mockFetcher: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method || 'GET').toUpperCase();
    const auth = new Headers(init?.headers).get('authorization') || '';
    const bucket = getAccountCloud(auth);

    if (url.endsWith('/v1/client/settings-sync') && method === 'GET') {
      return new Response(JSON.stringify({
        version: bucket.version,
        payload: bucket.payload,
        updatedAt: bucket.updatedAt,
        updatedByDevice: bucket.updatedByDevice,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.endsWith('/v1/client/settings-sync') && method === 'POST') {
      settingsPutCount += 1;
      const body = JSON.parse(String(init?.body || '{}')) as {
        expectedVersion?: number;
        updatedByDevice?: string;
        payload: Record<string, unknown>;
      };
      if (body.expectedVersion !== undefined && body.expectedVersion !== bucket.version) {
        return new Response(JSON.stringify({
          version: bucket.version,
          payload: bucket.payload,
          updatedAt: bucket.updatedAt,
          updatedByDevice: bucket.updatedByDevice,
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      bucket.version += 1;
      bucket.payload = body.payload;
      bucket.updatedAt = new Date().toISOString();
      bucket.updatedByDevice = body.updatedByDevice ?? null;
      return new Response(JSON.stringify({
        version: bucket.version,
        updatedAt: bucket.updatedAt,
        updatedByDevice: bucket.updatedByDevice,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('/v1/client/activity-sync') && method === 'GET') {
      const afterSeq = Number(new URL(url).searchParams.get('afterSeq') || '0');
      const rows = [...bucket.activity.values()].filter(r => r.seq > afterSeq).sort((a, b) => a.seq - b.seq);
      const nextSeq = rows.length ? rows[rows.length - 1]!.seq : afterSeq;
      return new Response(JSON.stringify({ events: rows, nextSeq, hasMore: false, totalCount: bucket.activity.size }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    if (url.endsWith('/v1/client/activity-sync') && method === 'POST') {
      const body = JSON.parse(String(init?.body || '{}')) as { events?: Array<Record<string, unknown> & { key: string }> };
      for (const ev of body.events ?? []) {
        bucket.activitySeq += 1;
        bucket.activity.set(ev.key, { ...ev, seq: bucket.activitySeq });
      }
      return new Response(JSON.stringify({ accepted: (body.events ?? []).length, latestSeq: bucket.activitySeq }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ error: 'unexpected' }), { status: 404 });
  };

  const runtimeA = await createRuntime(dirA);
  const runtimeB = await createRuntime(dirB);
  const memDirA = path.join(dirA, 'memory-user');
  const memDirB = path.join(dirB, 'memory-user');
  const skillsDirA = path.join(dirA, 'skills-user');
  const skillsDirB = path.join(dirB, 'skills-user');
  fs.mkdirSync(memDirA, { recursive: true });
  fs.mkdirSync(memDirB, { recursive: true });
  fs.mkdirSync(skillsDirA, { recursive: true });
  fs.mkdirSync(skillsDirB, { recursive: true });

  const memoryA = new Memory({ user: memDirA, file: 'memory.md' });
  const memoryB = new Memory({ user: memDirB, file: 'memory.md' });
  const skillsA = new SkillLibrary({ builtin: path.join(dirA, 'b'), user: skillsDirA });
  const skillsB = new SkillLibrary({ builtin: path.join(dirB, 'b'), user: skillsDirB });

  const connectA = new ConnectService({
    dataDir: dirA,
    version: '0.16.0',
    label: 'Mac A',
    config: readConnectPublicConfig({ PAPILOT_CLERK_PUBLISHABLE_KEY: clerkPk, PAPILOT_RELAY_URL: relayUrl }),
    getLocalOrigin: () => 'http://127.0.0.1:7301',
    fetcher: mockFetcher,
    tunnel: new FakeTunnelSupervisor(),
    store: runtimeA.store,
    getMemory: () => memoryA,
    skillLibrary: skillsA,
  });
  const connectB = new ConnectService({
    dataDir: dirB,
    version: '0.16.0',
    label: 'Win B',
    config: readConnectPublicConfig({ PAPILOT_CLERK_PUBLISHABLE_KEY: clerkPk, PAPILOT_RELAY_URL: relayUrl }),
    getLocalOrigin: () => 'http://127.0.0.1:7302',
    fetcher: mockFetcher,
    tunnel: new FakeTunnelSupervisor(),
    store: runtimeB.store,
    getMemory: () => memoryB,
    skillLibrary: skillsB,
  });

  const appA = await buildApp({
    store: runtimeA.store,
    workspace: runtimeA.workspace,
    manuscripts: runtimeA.manuscripts,
    changes: runtimeA.changes,
    serialGit: gitQueue(),
    dist: path.join(dirA, 'dist'),
    version: '0.16.0',
    connect: connectA,
    csrf,
    listener: { kind: 'local', port: 7301, publicOrigin: '', owner: '' },
  });
  const appB = await buildApp({
    store: runtimeB.store,
    workspace: runtimeB.workspace,
    manuscripts: runtimeB.manuscripts,
    changes: runtimeB.changes,
    serialGit: gitQueue(),
    dist: path.join(dirB, 'dist'),
    version: '0.16.0',
    connect: connectB,
    csrf,
    listener: { kind: 'local', port: 7302, publicOrigin: '', owner: '' },
  });
  connectA.bindSettingsSources({ store: runtimeA.store, getMemory: () => memoryA, skillLibrary: skillsA });
  connectB.bindSettingsSources({ store: runtimeB.store, getMemory: () => memoryB, skillLibrary: skillsB });

  try {
    // 1. P1 #5: Background push while sync is disabled MUST be a no-op (zero Relay PUTs).
    const disabledPush = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7301', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenAccountA, mode: 'push', clientSettings: { 'papilot:theme': 'dark' } },
    });
    assert.equal(disabledPush.statusCode, 200);
    assert.equal(disabledPush.json().action, 'noop');
    assert.equal(disabledPush.json().state.enabled, false);
    assert.equal(settingsPutCount, 0);

    // 2. Explicit activation enables sync and pushes Device A's baseline.
    runtimeA.store.savePreference('quick-notes', [{ id: 'qn-a', label: 'Note A', instruction: 'From A' }]);
    fs.writeFileSync(path.join(memDirA, 'memory.md'), 'Memory from A.', 'utf8');
    skillsA.save('user', 'skill-a', '---\nname: Skill A\ndescription: A.\n---\nBody A.', undefined);
    const activateA = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7301', 'x-papilot-token': csrf },
      payload: {
        clerkToken: tokenAccountA,
        mode: 'auto',
        strategy: 'merge',
        activate: true,
        clientSettings: { 'papilot:theme': 'light', 'papilot:language': 'en' },
      },
    });
    assert.equal(activateA.statusCode, 200);
    assert.equal(activateA.json().state.enabled, true);
    assert.equal(activateA.json().state.version, 1);

    // 3. P1 #4 (initial merge): Device B has local-only pref, quick note, memory, and skill before enabling Merge.
    runtimeB.store.savePreference('quick-notes', [{ id: 'qn-b', label: 'Note B', instruction: 'From B' }]);
    fs.writeFileSync(path.join(memDirB, 'memory.md'), 'Memory from B.', 'utf8');
    skillsB.save('user', 'skill-b', '---\nname: Skill B\ndescription: B.\n---\nBody B.', undefined);
    const activateB = await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7302', 'x-papilot-token': csrf },
      payload: {
        clerkToken: tokenAccountA,
        mode: 'auto',
        strategy: 'merge',
        activate: true,
        clientSettings: { 'papilot:agent': 'codex', 'papilot:theme': null, 'papilot:language': null },
      },
    });
    assert.equal(activateB.statusCode, 200);
    assert.equal(activateB.json().action, 'merged');
    // Both Device A and Device B's quick notes, memory, skills, and local-only client pref survive!
    const mergedNotesB = runtimeB.store.preference<Array<{ id: string }>>('quick-notes') ?? [];
    assert.deepEqual(mergedNotesB.map(n => n.id).sort(), ['qn-a', 'qn-b']);
    const mergedMemB = fs.readFileSync(path.join(memDirB, 'memory.md'), 'utf8');
    assert.ok(mergedMemB.includes('Memory from A.') && mergedMemB.includes('Memory from B.'));
    assert.deepEqual(skillsB.list().skills.filter(s => s.source === 'user').map(s => s.id).sort(), ['skill-a', 'skill-b']);
    const cloudAfterMerge = cloudByAccount.get('user_account_A')!.payload as { preferences?: { client?: Record<string, string> } };
    assert.equal(cloudAfterMerge.preferences?.client?.['papilot:agent'], 'codex');
    assert.equal(cloudAfterMerge.preferences?.client?.['papilot:theme'], 'light');

    // Sync Device A up to v2 so both share baseline v2.
    await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7301', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenAccountA, mode: 'pull', clientSettings: { 'papilot:theme': 'light', 'papilot:language': 'en' } },
    });

    // 4. P1 #4 (automatic pull 3-way merge): Device A edits quickNotes locally (unsynced),
    // while Device B edits theme -> 'dark' and pushes v3. Device A's focus pull MUST NOT wipe quickNotes!
    runtimeA.store.savePreference('quick-notes', [{ id: 'qn-local-dirty', label: 'Dirty', instruction: 'Keep me!' }]);
    await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7302', 'x-papilot-token': csrf },
      payload: {
        clerkToken: tokenAccountA,
        mode: 'push',
        clientSettings: { 'papilot:agent': 'codex', 'papilot:theme': 'dark', 'papilot:language': 'en' },
      },
    });
    const focusPullA = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7301', 'x-papilot-token': csrf },
      payload: {
        clerkToken: tokenAccountA,
        mode: 'pull',
        clientSettings: { 'papilot:agent': 'codex', 'papilot:theme': 'light', 'papilot:language': 'en' },
      },
    });
    assert.equal(focusPullA.statusCode, 200);
    assert.equal(focusPullA.json().appliedClientSettings?.['papilot:theme'], 'dark');
    assert.equal(focusPullA.json().hasPendingLocalChanges, true);
    assert.deepEqual(
      runtimeA.store.preference<Array<{ id: string }>>('quick-notes')?.map(n => n.id),
      ['qn-local-dirty'],
      'Automatic pull must preserve unsynced local quickNotes edit',
    );

    // 5. P2 #11 (partial/oversized read safety): oversized memory.md must NOT overwrite cloud with empty string!
    const cloudMemBefore = (cloudByAccount.get('user_account_A')!.payload as { memory?: string }).memory;
    fs.writeFileSync(path.join(memDirA, 'memory.md'), 'X'.repeat(300_000), 'utf8'); // > 256 KiB limit
    const pushOversizedA = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7301', 'x-papilot-token': csrf },
      payload: {
        clerkToken: tokenAccountA,
        mode: 'push',
        clientSettings: { 'papilot:agent': 'codex', 'papilot:theme': 'dark', 'papilot:language': 'en' },
      },
    });
    assert.equal(pushOversizedA.statusCode, 200);
    assert.equal((cloudByAccount.get('user_account_A')!.payload as { memory?: string }).memory, cloudMemBefore, 'Oversized memory must not erase cloud memory');
    assert.match(String(pushOversizedA.json().state.lastError || ''), /memory/i);
    // Restore valid memory for subsequent checks.
    fs.writeFileSync(path.join(memDirA, 'memory.md'), cloudMemBefore || 'Memory from A.', 'utf8');

    // 6. P2 #12 (clearActivity propagation): clearing a synced acceptance propagates to Relay & Device B
    // without phantom undos and is NOT resurrected on subsequent pulls.
    const nowMs = Date.now();
    runtimeA.store.recordActivity({
      key: 'decision:changes:p1:base:sig1',
      at: nowMs,
      kind: 'review_decision',
      projectId: 'p1',
      data: { action: 'accept', count: 1, source: 'changes', projectName: 'Paper 1' },
    }, true);
    await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7301', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenAccountA, mode: 'push' },
    });
    await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7302', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenAccountA, mode: 'pull' },
    });
    assert.equal(buildActivityReport(runtimeB.store, { tz: 'UTC', range: '7d', now: nowMs + 1000 }).totals.accepted, 1);

    // Unstage on Device A -> clearActivity creates tombstone -> syncs to Device B!
    const cleared = runtimeA.store.clearActivity('decision:changes:p1:base:sig1', nowMs + 500);
    assert.ok(cleared);
    assert.equal(runtimeA.store.activityEvent('decision:changes:p1:base:sig1'), null);
    await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7301', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenAccountA, mode: 'push' },
    });
    await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7302', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenAccountA, mode: 'pull' },
    });
    const reportBAfterClear = buildActivityReport(runtimeB.store, { tz: 'UTC', range: '7d', now: nowMs + 2000 });
    assert.equal(reportBAfterClear.totals.accepted, 0, 'Cleared acceptance must be removed on Device B');
    assert.equal(reportBAfterClear.totals.undone, 0, 'Cleared acceptance must not create phantom undos');
    // Pull again on Device A to verify it is never resurrected.
    await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7301', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenAccountA, mode: 'pull' },
    });
    assert.equal(runtimeA.store.activityEvent('decision:changes:p1:base:sig1'), null);

    // 7. P1 #7 (cross-account imported activity isolation):
    // Device B imported Account A's activity (`usage:secret-a`). After signing out and signing into
    // Account B, Account A's imported activity MUST NOT be uploaded to Account B!
    runtimeA.store.recordActivity({
      key: 'usage:secret-a',
      at: nowMs + 100,
      kind: 'token_usage',
      projectId: 'proj-secret-a',
      agent: 'codex',
      model: 'gpt-5.4',
      data: { projectName: 'Secret Account A Paper', tokens: { input: 500, cached: 0, cacheWrite: 0, output: 100, reasoning: 0, total: 600 } },
    });
    await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7301', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenAccountA, mode: 'push' },
    });
    await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7302', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenAccountA, mode: 'pull' },
    });
    assert.ok(runtimeB.store.activityEvent('usage:secret-a'), 'Device B imported Account A activity');
    // Device B also has its own local activity.
    runtimeB.store.recordActivity({
      key: 'usage:local-b',
      at: nowMs + 200,
      kind: 'token_usage',
      projectId: 'proj-local-b',
      agent: 'codex',
      model: 'gpt-5.4',
      data: { projectName: 'Local B Paper', tokens: { input: 100, cached: 0, cacheWrite: 0, output: 50, reasoning: 0, total: 150 } },
    });
    // Sign out of Account A on Device B, then enable sync under Account B.
    connectB.sync.resetSyncCursor();
    assert.equal(runtimeB.store.activityEvent('usage:secret-a'), null, 'Sign-out must remove Account A imported activity');
    assert.ok(runtimeB.store.activityEvent('usage:local-b'), 'Sign-out must keep locally authored activity');
    await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7302', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenAccountB, mode: 'auto', strategy: 'merge', activate: true },
    });
    const accountBActivityKeys = [...(cloudByAccount.get('user_account_B')?.activity.keys() ?? [])];
    assert.ok(accountBActivityKeys.includes('usage:local-b'), 'Local activity uploads to Account B');
    assert.ok(!accountBActivityKeys.includes('usage:secret-a'), 'Account A imported activity must NEVER upload to Account B');

    // 8. P2 #8 (polled syncRevision): both synced server writes AND local activity writes increment connect.syncRevision.
    const stateBefore = (await appA.inject({
      method: 'GET',
      url: '/api/state',
      headers: { host: '127.0.0.1:7301' },
    })).json();
    const rev0 = stateBefore.connect.syncRevision as number;
    await appA.inject({
      method: 'POST',
      url: '/api/indirect-changes',
      headers: { host: '127.0.0.1:7301', 'x-papilot-token': csrf },
      payload: { indirectChanges: true },
    });
    const rev1 = (await appA.inject({
      method: 'GET',
      url: '/api/state',
      headers: { host: '127.0.0.1:7301' },
    })).json().connect.syncRevision as number;
    assert.ok(rev1 > rev0, 'Synced server preference write must increment connect.syncRevision');
    runtimeA.store.recordActivity({
      key: 'usage:rev-bump',
      at: nowMs + 300,
      kind: 'token_usage',
      data: { tokens: { input: 10, cached: 0, cacheWrite: 0, output: 10, reasoning: 0, total: 20 } },
    });
    const rev2 = (await appA.inject({
      method: 'GET',
      url: '/api/state',
      headers: { host: '127.0.0.1:7301' },
    })).json().connect.syncRevision as number;
    assert.ok(rev2 > rev1, 'Local activity write must increment connect.syncRevision');
  } finally {
    await connectA.close();
    await connectB.close();
    await appA.close();
    await appB.close();
    await runtimeA.workspace.close();
    await runtimeB.workspace.close();
    runtimeA.store.close();
    runtimeB.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 2 account, tunnel ownership, remote browser OAuth, and proxy regressions', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-astra2-auth-'));
  const memDir = path.join(dir, 'memory');
  const skillsDir = path.join(dir, 'skills');
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  const memory = new Memory({ user: memDir });
  const skills = new SkillLibrary({ builtin: path.join(dir, 'builtin'), user: skillsDir });
  const runtime = await createRuntime(dir);
  const relayUrl = 'https://relay.papilot.app';
  const relayKeys = generateEd25519Pem();
  const csrf = 'csrf_astra2_auth';
  const tunnelHost = 'relay-374165446130.papilot.app';
  const tunnelOrigin = `https://${tunnelHost}`;
  const fakeJwt = (sub: string) => {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
    return `${header}.${payload}.sig`;
  };
  const tokenAccountA = fakeJwt('user_A');
  const tokenAccountB = fakeJwt('user_B');

  const uploadedByAccount = new Map<string, Record<string, unknown>>();
  let clerkDevicePollReady = false;
  let clerkPollUser: { sub: string; name: string; email: string } = { sub: 'user_A', name: 'Alice', email: 'alice@example.com' };
  let clerkRefreshFails = false;
  let remoteMintCalls = 0;

  let connectRef: ConnectService | null = null;
  const mockFetcher: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method || 'GET').toUpperCase();
    const headers = new Headers(init?.headers);

    if (parsed.origin === 'https://clerk.papilot.ai') {
      if (parsed.pathname === '/oauth/device_authorization' && method === 'POST') {
        return new Response(JSON.stringify({
          device_code: `dev_${randomUUID()}`,
          user_code: 'ABCD-1234',
          verification_uri: 'https://accounts.papilot.ai/device',
          verification_uri_complete: 'https://accounts.papilot.ai/device?user_code=ABCD-1234',
          expires_in: 300,
          interval: 1,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname === '/oauth/token' && method === 'POST') {
        const body = String(init?.body || '');
        if (body.includes('grant_type=refresh_token') && clerkRefreshFails) {
          return new Response(JSON.stringify({ error: 'invalid_grant' }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (body.includes('device_code') && !clerkDevicePollReady) {
          return new Response(JSON.stringify({ error: 'authorization_pending' }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          });
        }
        const sub = clerkPollUser.sub;
        const accessToken = fakeJwt(sub);
        return new Response(JSON.stringify({
          access_token: accessToken,
          refresh_token: `rt_${sub}`,
          expires_in: 60,
          id_token: Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url') + '.'
            + Buffer.from(JSON.stringify({ sub, name: clerkPollUser.name, email: clerkPollUser.email })).toString('base64url')
            + '.sig',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname === '/oauth/userinfo') {
        return new Response(JSON.stringify(clerkPollUser), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname === '/oauth/token/revoke') {
        return new Response('', { status: 200 });
      }
    }

    if (parsed.origin === relayUrl) {
      if (parsed.pathname === '/v1/client/settings-sync') {
        const auth = headers.get('authorization') || '';
        const token = auth.replace(/^Bearer\s+/i, '');
        const sub = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).sub as string;
        if (method === 'GET') {
          const existing = uploadedByAccount.get(sub);
          return new Response(JSON.stringify(existing ?? { version: 0, payload: null, updatedAt: null, updatedByDevice: null }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (method === 'PUT' || method === 'POST') {
          const body = JSON.parse(String(init?.body || '{}')) as { payload: Record<string, unknown>; updatedByDevice?: string };
          const prev = (uploadedByAccount.get(sub) as { version?: number } | undefined)?.version ?? 0;
          const next = { version: prev + 1, payload: body.payload, updatedAt: new Date().toISOString(), updatedByDevice: body.updatedByDevice ?? null };
          uploadedByAccount.set(sub, next);
          return new Response(JSON.stringify(next), { status: 200, headers: { 'content-type': 'application/json' } });
        }
      }
      if (parsed.pathname === '/v1/client/activity-sync') {
        if (method === 'GET') {
          return new Response(JSON.stringify({ events: [], latestSeq: 0, hasMore: false }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ accepted: 0, latestSeq: 0 }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname === '/v1/client/dpop-token' && method === 'POST') {
        const dpopVerify = verifyDpopProof({
          proof: headers.get('dpop') ?? undefined,
          method: 'POST',
          url,
          nowEpochSeconds: Math.floor(Date.now() / 1000),
        });
        assert.equal(dpopVerify.ok, true, 'Relay /v1/client/dpop-token requires valid DPoP proof');
        return new Response(JSON.stringify({
          access_token: `relay_dpop:${dpopVerify.ok ? dpopVerify.thumbprint : ''}`,
          token_type: 'DPoP',
          expires_in: 120,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname === `/v1/environments/${connectRef?.identity.environmentId}/connect` && method === 'POST') {
        remoteMintCalls += 1;
        const body = JSON.parse(String(init?.body || '{}')) as { clientProofKeyThumbprint: string };
        const authHeader = headers.get('authorization') || '';
        const token = authHeader.replace(/^DPoP\s+/i, '').trim();
        const boundThumbprint = token.replace(/^relay_dpop:/, '');
        // Enforce Relay Api.ts:1641 exact DPoP thumbprint equality check!
        const dpopVerify = verifyDpopProof({
          proof: headers.get('dpop') ?? undefined,
          method: 'POST',
          url,
          nowEpochSeconds: Math.floor(Date.now() / 1000),
          expectedThumbprint: boundThumbprint,
          expectedAccessToken: token,
        });
        if (!dpopVerify.ok || body.clientProofKeyThumbprint !== boundThumbprint) {
          return new Response(JSON.stringify({ message: 'DPoP thumbprint mismatch' }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          });
        }
        const now = Math.floor(Date.now() / 1000);
        const mintProof = signRelayJwt({
          typ: RELAY_MINT_REQUEST_TYP,
          privateKeyPem: relayKeys.privateKeyPem,
          payload: {
            iss: relayUrl,
            sub: 'user_A',
            aud: `t3-env:${connectRef!.identity.environmentId}`,
            iat: now,
            exp: now + 60,
            jti: randomUUID(),
            nonce: randomUUID(),
            environmentId: connectRef!.identity.environmentId,
            clientProofKeyThumbprint: body.clientProofKeyThumbprint,
            cnf: { jkt: body.clientProofKeyThumbprint },
            scope: ['environment:connect'],
          },
        });
        const minted = connectRef!.mintCredential({ proof: mintProof });
        return new Response(JSON.stringify({
          environmentId: connectRef!.identity.environmentId,
          credential: minted.credential,
          expiresAt: minted.expiresAt,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname.startsWith('/v1/client/environment-links/') && method === 'DELETE') {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  };

  const tunnel = new FakeTunnelSupervisor();
  const connect = new ConnectService({
    dataDir: dir,
    version: '0.16.0',
    label: 'MacBook Pro',
    config: {
      enabled: true,
      // Production key for clerk.papilot.ai (different domain from *.papilot.app tunnel!)
      clerkPublishableKey: 'pk_live_Y2xlcmsucGFwaWxvdC5haSQ',
      clerkJwtTemplate: 't3-relay',
      clerkFrontendApiUrl: 'https://clerk.papilot.ai',
      clerkOAuthClientId: '2BkqyZw2BSho5PCV',
      relayUrl,
      hostedAppUrl: '',
    },
    getLocalOrigin: () => 'http://127.0.0.1:7311',
    tunnel,
    fetcher: mockFetcher,
  });
  connectRef = connect;

  const app = await buildApp({
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    serialGit: gitQueue(),
    dist: path.join(dir, 'dist'),
    version: '0.16.0',
    connect,
    csrf,
    listener: { kind: 'local', port: 7311, publicOrigin: '', owner: '' },
  });
  connect.bindSettingsSources({ store: runtime.store, getMemory: () => memory, skillLibrary: skills });

  try {
    // 1. P1 #3: Production tunnel browser sign-in via DPoP-bound RFC 8628 remote browser Device Flow.
    connect.store.saveLink({
      cloudUserId: 'user_A',
      relayUrl,
      relayIssuer: relayUrl,
      cloudMintPublicKey: relayKeys.publicKeyPem,
      environmentCredential: 'env_cred_a',
      endpoint: { httpBaseUrl: tunnelOrigin, wsBaseUrl: `wss://${tunnelHost}`, providerKind: 'cloudflare_tunnel' },
      endpointRuntime: { providerKind: 'cloudflare_tunnel', tunnelId: 'tun_a', connectorToken: 'tok_a' },
      linkedAt: new Date().toISOString(),
    });
    await tunnel.applyConfig(connect.store.getLink()!.endpointRuntime);

    const bootRes = await app.inject({
      method: 'GET',
      url: '/api/connect/session',
      headers: { host: tunnelHost, 'x-forwarded-proto': 'https' },
    });
    assert.equal(bootRes.statusCode, 200);
    assert.equal(bootRes.json().remote, true);
    assert.equal(bootRes.json().authenticated, false);
    assert.equal(bootRes.json().remoteOAuthAvailable, true);

    const browserKey = generateDpopKeyPair();
    const attackerKey = generateDpopKeyPair();
    const startUrl = `${tunnelOrigin}/api/connect/remote-auth/start`;
    const startRes = await app.inject({
      method: 'POST',
      url: '/api/connect/remote-auth/start',
      headers: {
        host: tunnelHost,
        'x-forwarded-proto': 'https',
        dpop: signDpopProof({ privateKeyPem: browserKey.privateKeyPem, publicJwk: browserKey.publicJwk, method: 'POST', url: startUrl }),
      },
      payload: {},
    });
    assert.equal(startRes.statusCode, 200);
    const { flowId, userCode } = startRes.json() as { flowId: string; userCode: string };
    assert.equal(userCode, 'ABCD-1234');

    // Different browser DPoP keypair cannot hijack the pending remote auth flow.
    const pollUrl = `${tunnelOrigin}/api/connect/remote-auth/poll`;
    const hijackPoll = await app.inject({
      method: 'POST',
      url: '/api/connect/remote-auth/poll',
      headers: {
        host: tunnelHost,
        'x-forwarded-proto': 'https',
        dpop: signDpopProof({ privateKeyPem: attackerKey.privateKeyPem, publicJwk: attackerKey.publicJwk, method: 'POST', url: pollUrl }),
      },
      payload: { flowId },
    });
    assert.equal(hijackPoll.statusCode, 401);

    // Legitimate browser polls once while pending, then completes authorization & redeems session cookie.
    const pendingPoll = await app.inject({
      method: 'POST',
      url: '/api/connect/remote-auth/poll',
      headers: {
        host: tunnelHost,
        'x-forwarded-proto': 'https',
        dpop: signDpopProof({ privateKeyPem: browserKey.privateKeyPem, publicJwk: browserKey.publicJwk, method: 'POST', url: pollUrl }),
      },
      payload: { flowId },
    });
    assert.equal(pendingPoll.statusCode, 200);
    assert.equal(pendingPoll.json().status, 'pending');

    clerkDevicePollReady = true;
    const authPoll = await app.inject({
      method: 'POST',
      url: '/api/connect/remote-auth/poll',
      headers: {
        host: tunnelHost,
        'x-forwarded-proto': 'https',
        dpop: signDpopProof({ privateKeyPem: browserKey.privateKeyPem, publicJwk: browserKey.publicJwk, method: 'POST', url: pollUrl }),
      },
      payload: { flowId },
    });
    assert.equal(authPoll.statusCode, 200, authPoll.body);
    assert.equal(authPoll.json().status, 'authorized');
    assert.equal(remoteMintCalls, 1);
    const credential = authPoll.json().credential as string;
    assert.ok(credential);
    // Remote browser auth must NEVER persist the browser's Clerk OAuth session to host disk!
    assert.equal(connect.oauth.getSession().signedIn, false);

    // Redeem bootstrap credential with the SAME browser DPoP keypair -> receive session cookie -> load /api/state!
    const redeemUrl = `${tunnelOrigin}/api/connect/session`;
    const redeemRes = await app.inject({
      method: 'POST',
      url: '/api/connect/session',
      headers: {
        host: tunnelHost,
        'x-forwarded-proto': 'https',
        dpop: signDpopProof({ privateKeyPem: browserKey.privateKeyPem, publicJwk: browserKey.publicJwk, method: 'POST', url: redeemUrl }),
      },
      payload: { credential },
    });
    assert.equal(redeemRes.statusCode, 200);
    const setCookie = String(redeemRes.headers['set-cookie'] || '').split(';')[0];
    assert.ok(setCookie.startsWith('__Host-papilot_connect=') || setCookie.startsWith('papilot_connect='), setCookie);
    const remoteState = await app.inject({
      method: 'GET',
      url: '/api/state',
      headers: { host: tunnelHost, 'x-forwarded-proto': 'https', cookie: setCookie },
    });
    assert.equal(remoteState.statusCode, 200);

    // 2. P1 #2: Local sign-out via /api/connect/oauth/sign-out stops the tunnel connector and revokes inbound sessions!
    const localSignOut = await app.inject({
      method: 'POST',
      url: '/api/connect/oauth/sign-out',
      headers: { host: '127.0.0.1:7311', 'x-papilot-token': csrf },
      payload: {},
    });
    assert.equal(localSignOut.statusCode, 200);
    assert.equal(connect.store.getLink(), null, 'Local sign-out must clear persisted link');
    assert.equal(tunnel.activeConfig, null, 'Local sign-out must stop cloudflared connector');
    const remoteAfterSignOut = await app.inject({
      method: 'GET',
      url: '/api/state',
      headers: { host: tunnelHost, 'x-forwarded-proto': 'https', cookie: setCookie },
    });
    assert.ok(remoteAfterSignOut.statusCode === 401 || remoteAfterSignOut.statusCode === 403, `Inbound tunnel session must be revoked on local sign-out (got ${remoteAfterSignOut.statusCode})`);

    // 3. P1 #1: Account A enables sync with personal memory "A-only". OAuth expires permanently -> sync is disabled
    // and switching to Account B MUST NOT silently upload "A-only" to Account B!
    fs.writeFileSync(path.join(memDir, 'memory.md'), 'A-only personal memory', 'utf8');
    uploadedByAccount.set('user_B', {
      version: 1,
      payload: { memory: 'B-only cloud memory' },
      updatedAt: new Date().toISOString(),
      updatedByDevice: 'Other Device',
    });
    // Sign in as Account A via host OAuth device flow and activate sync.
    clerkPollUser = { sub: 'user_A', name: 'Alice', email: 'alice@example.com' };
    clerkDevicePollReady = true;
    const hostStartA = await app.inject({ method: 'POST', url: '/api/connect/oauth/device/start', headers: { host: '127.0.0.1:7311', 'x-papilot-token': csrf }, payload: {} });
    const hostPollA = await app.inject({ method: 'POST', url: '/api/connect/oauth/device/poll', headers: { host: '127.0.0.1:7311', 'x-papilot-token': csrf }, payload: { flowId: hostStartA.json().flowId } });
    assert.equal(hostPollA.json().status, 'authorized');
    const syncA = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7311', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenAccountA, mode: 'auto', strategy: 'merge', activate: true },
    });
    assert.equal(syncA.statusCode, 200);
    assert.equal(syncA.json().state.enabled, true);

    // Simulate permanent OAuth token expiry (refresh returns invalid_grant -> clearDisk() -> onSessionCleared hook).
    clerkRefreshFails = true;
    await assert.rejects(() => connect.oauth.getAccessToken());
    assert.equal(connect.sync.status().enabled, false, 'Permanent OAuth expiry must disable sync consent');

    // Re-enable sync under A (browser-Clerk mode, no OAuth session) and test direct account mismatch:
    // a stale pull/push from B MUST return 409 without resetting A's active sync or uploading to B!
    await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7311', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenAccountA, mode: 'auto', strategy: 'merge', activate: true },
    });
    const autoPullAsB = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7311', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenAccountB, mode: 'pull' },
    });
    assert.equal(autoPullAsB.statusCode, 409, 'Stale browser pull for another account must be rejected 409');
    assert.equal(connect.sync.status().enabled, true, 'Stale browser pull must not reset active account sync');
    const autoPushAsB = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7311', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenAccountB, mode: 'push' },
    });
    assert.equal(autoPushAsB.statusCode, 409);
    assert.equal((uploadedByAccount.get('user_B') as { payload?: { memory?: string } })?.payload?.memory, 'B-only cloud memory');

    // Also verify signing into Account B via Device OAuth when Account A's link was active unlinks Account A!
    clerkRefreshFails = false;
    connect.store.saveLink({
      cloudUserId: 'user_A',
      relayUrl,
      relayIssuer: relayUrl,
      cloudMintPublicKey: relayKeys.publicKeyPem,
      environmentCredential: 'env_cred_a2',
      endpoint: { httpBaseUrl: tunnelOrigin, wsBaseUrl: `wss://${tunnelHost}`, providerKind: 'cloudflare_tunnel' },
      endpointRuntime: null,
      linkedAt: new Date().toISOString(),
    });
    clerkPollUser = { sub: 'user_B', name: 'Bob', email: 'bob@example.com' };
    const hostStartB = await app.inject({ method: 'POST', url: '/api/connect/oauth/device/start', headers: { host: '127.0.0.1:7311', 'x-papilot-token': csrf }, payload: {} });
    const hostPollB = await app.inject({ method: 'POST', url: '/api/connect/oauth/device/poll', headers: { host: '127.0.0.1:7311', 'x-papilot-token': csrf }, payload: { flowId: hostStartB.json().flowId } });
    assert.equal(hostPollB.json().status, 'authorized');
    assert.equal(connect.store.getLink(), null, 'Signing in as Account B must unlink previous Account A tunnel');

    // 4. P2 #7 & P2 #8: RemoteEnvironmentProxy aborts buffered writes on clearAll() AND enforces DNS validation under HTTPS_PROXY.
    let forwardedUpstreamCount = 0;
    let lastProxyUrlPassed: string | null | undefined;
    const dnsCheckedHosts: string[] = [];
    const savedHttpsProxy = process.env.HTTPS_PROXY;
    const savedNoProxy = process.env.NO_PROXY;
    try {
      process.env.HTTPS_PROXY = 'http://127.0.0.1:6152';
      process.env.NO_PROXY = 'no-proxy.papilot.app';

      // P2 #8a: Even with HTTPS_PROXY set, loopback/private DNS target MUST be rejected!
      const blockedProxy = new RemoteEnvironmentProxy({
        getRelayUrl: () => relayUrl,
        getLocalEnvironmentId: () => 'env_local_host',
        fetcher: async input => {
          const u = String(input);
          if (u.endsWith('/v1/environments')) {
            return new Response(JSON.stringify({
              environments: [{
                environmentId: 'env_private',
                label: 'Private',
                linkedAt: new Date().toISOString(),
                endpoint: { httpBaseUrl: 'https://private.papilot.app', wsBaseUrl: 'wss://private.papilot.app', providerKind: 'cloudflare_tunnel' },
              }],
            }), { status: 200, headers: { 'content-type': 'application/json' } });
          }
          if (u.endsWith('/v1/client/dpop-token')) {
            return new Response(JSON.stringify({ access_token: 'tok', expires_in: 120 }), { status: 200, headers: { 'content-type': 'application/json' } });
          }
          if (u.endsWith('/connect')) {
            return new Response(JSON.stringify({ credential: 'cred', expiresAt: new Date(Date.now() + 60_000).toISOString() }), { status: 200, headers: { 'content-type': 'application/json' } });
          }
          throw new Error(`Unexpected blockedProxy fetch: ${u}`);
        },
        dnsLookup: (async (host: string) => {
          dnsCheckedHosts.push(host);
          return [{ address: '127.0.0.1', family: 4 }];
        }) as unknown as typeof import('node:dns/promises').lookup,
      });
      await assert.rejects(
        () => blockedProxy.connect('env_private', tokenAccountA),
        /public address|private/i,
      );
      assert.ok(dnsCheckedHosts.includes('private.papilot.app'), 'DNS validation must run even when HTTPS_PROXY is set');

      // P2 #8b & P2 #7: Public target passes proxyUrl (honoring NO_PROXY) AND clearAll() aborts/cancels buffered write!
      const proxy = new RemoteEnvironmentProxy({
        getRelayUrl: () => relayUrl,
        getLocalEnvironmentId: () => 'env_local_host',
        dnsLookup: (async () => [{ address: '93.184.216.34', family: 4 }]) as unknown as typeof import('node:dns/promises').lookup,
        pinnedFetch: async (url, init, _addresses, proxyUrl) => {
          lastProxyUrlPassed = proxyUrl;
          if (url.endsWith('/oauth/token')) {
            return new Response(JSON.stringify({ access_token: 'dpop_tok', expires_in: 3600 }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          forwardedUpstreamCount += 1;
          if (init.signal?.aborted) throw new Error('aborted');
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        },
        fetcher: async input => {
          const u = String(input);
          if (u.endsWith('/v1/environments')) {
            return new Response(JSON.stringify({
              environments: [{
                environmentId: 'env_pub',
                label: 'Public Mac',
                linkedAt: new Date().toISOString(),
                endpoint: { httpBaseUrl: 'https://pub.papilot.app', wsBaseUrl: 'wss://pub.papilot.app', providerKind: 'cloudflare_tunnel' },
              }],
            }), { status: 200, headers: { 'content-type': 'application/json' } });
          }
          if (u.endsWith('/v1/client/dpop-token')) {
            return new Response(JSON.stringify({ access_token: 'tok', expires_in: 120 }), { status: 200, headers: { 'content-type': 'application/json' } });
          }
          if (u.endsWith('/connect')) {
            return new Response(JSON.stringify({ credential: 'cred', expiresAt: new Date(Date.now() + 60_000).toISOString() }), { status: 200, headers: { 'content-type': 'application/json' } });
          }
          throw new Error(`Unexpected proxy fetch: ${u}`);
        },
      });

      await proxy.connect('env_pub', tokenAccountA);
      assert.equal(lastProxyUrlPassed, 'http://127.0.0.1:6152', 'HTTPS_PROXY must be passed to pinnedFetch for non-NO_PROXY host');

      // Simulate P2 #7: clearAll() occurs while a POST request body is streaming in -> upstream MUST NOT be called!
      forwardedUpstreamCount = 0;
      const { Readable } = await import('node:stream');
      const slowBody = new Readable({ read() {} });
      const fakeReq = {
        method: 'POST',
        url: '/api/tasks',
        headers: { 'content-type': 'application/json' },
        raw: slowBody,
      };
      let replyCode = 0;
      const fakeReply = {
        code(c: number) { replyCode = c; return this; },
        header() { return this; },
        send() { return this; },
        raw: { destroyed: false, once() {}, off() {}, end() {} },
      };
      const forwardPromise = proxy.forward(
        fakeReq as never,
        fakeReply as never,
        {
          environmentId: 'env_pub',
          localCsrf: csrf,
          getLocalConnectState: () => ({}) as never,
          getClerkToken: async () => tokenAccountA,
        },
      );
      // Wait a tick for ensureSession() to resolve and body reading to begin, then clearAll() before body ends!
      await new Promise(resolve => setTimeout(resolve, 20));
      proxy.clearAll();
      slowBody.push(JSON.stringify({ prompt: 'should not forward' }));
      slowBody.push(null);
      await forwardPromise;
      assert.equal(forwardedUpstreamCount, 0, 'Buffered write must NOT forward to upstream after clearAll()');
      assert.equal(replyCode, 401);
    } finally {
      if (savedHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = savedHttpsProxy;
      if (savedNoProxy === undefined) delete process.env.NO_PROXY;
      else process.env.NO_PROXY = savedNoProxy;
    }
  } finally {
    await connect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 2 sync regressions: oversize memory, unreadable skills dir, offline dirty pull, monotonic clear, scoped re-enable, quick-note cap, and statistics privacy', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-astra2-sync-'));
  const dirA = path.join(dir, 'a');
  const dirB = path.join(dir, 'b');
  const memDirA = path.join(dirA, 'memory');
  const memDirB = path.join(dirB, 'memory');
  const skillsDirA = path.join(dirA, 'skills');
  const skillsDirB = path.join(dirB, 'skills');
  fs.mkdirSync(memDirA, { recursive: true });
  fs.mkdirSync(memDirB, { recursive: true });
  fs.mkdirSync(skillsDirA, { recursive: true });
  fs.mkdirSync(skillsDirB, { recursive: true });
  const memoryA = new Memory({ user: memDirA });
  const memoryB = new Memory({ user: memDirB });
  const skillsA = new SkillLibrary({ builtin: path.join(dirA, 'builtin'), user: skillsDirA });
  const skillsB = new SkillLibrary({ builtin: path.join(dirB, 'builtin'), user: skillsDirB });
  const runtimeA = await createRuntime(dirA);
  const runtimeB = await createRuntime(dirB);
  const relayUrl = 'https://relay.example.test';
  const csrf = 'csrf_astra2_sync';
  const fakeJwt = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url')}.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.sig`;
  const token = fakeJwt('user_sync_2');

  // Monotonic cloud state matching Relay SettingsSyncService P2 #11 behavior.
  let cloudVersion = 0;
  let cloudPayload: Record<string, unknown> | null = null;
  let cloudUpdatedByDevice: string | null = null;
  const uploadedActivity: Array<{ key: string; kind: string; data: Record<string, unknown> }> = [];

  const mockFetcher: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method || 'GET').toUpperCase();
    if (parsed.pathname === '/v1/client/settings-sync') {
      if (method === 'GET') {
        return new Response(JSON.stringify({
          version: cloudVersion,
          payload: cloudPayload,
          updatedAt: cloudPayload ? new Date().toISOString() : null,
          updatedByDevice: cloudUpdatedByDevice,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (method === 'PUT' || method === 'POST') {
        const body = JSON.parse(String(init?.body || '{}')) as { expectedVersion?: number; payload: Record<string, unknown>; updatedByDevice?: string };
        const expected = body.expectedVersion;
        const allowed = expected === undefined || expected === cloudVersion || (!cloudPayload && expected === 0);
        if (!allowed) {
          return new Response(JSON.stringify({
            version: cloudVersion,
            payload: cloudPayload,
            updatedAt: cloudPayload ? new Date().toISOString() : null,
            updatedByDevice: cloudUpdatedByDevice,
          }), { status: 409, headers: { 'content-type': 'application/json' } });
        }
        cloudVersion += 1;
        cloudPayload = body.payload;
        cloudUpdatedByDevice = body.updatedByDevice ?? null;
        return new Response(JSON.stringify({
          version: cloudVersion,
          payload: cloudPayload,
          updatedAt: new Date().toISOString(),
          updatedByDevice: cloudUpdatedByDevice,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (method === 'DELETE') {
        // Monotonic clear: advance version and set payload to null (never resets to 0).
        cloudVersion += 1;
        cloudPayload = null;
        cloudUpdatedByDevice = null;
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    }
    if (parsed.pathname === '/v1/client/activity-sync') {
      if (method === 'GET') {
        return new Response(JSON.stringify({ events: [], latestSeq: uploadedActivity.length, hasMore: false }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'POST') {
        const body = JSON.parse(String(init?.body || '{}')) as { events: Array<{ key: string; kind: string; data: Record<string, unknown> }> };
        uploadedActivity.push(...body.events);
        return new Response(JSON.stringify({ accepted: body.events.length, latestSeq: uploadedActivity.length }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'DELETE') {
        uploadedActivity.length = 0;
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  };

  const makeConnect = (d: string, label: string, port: number) => new ConnectService({
    dataDir: d,
    version: '0.16.0',
    label,
    config: { enabled: true, clerkPublishableKey: 'pk_test_a2', clerkJwtTemplate: 'papilot-relay', clerkFrontendApiUrl: '', clerkOAuthClientId: '', relayUrl, hostedAppUrl: '' },
    getLocalOrigin: () => `http://127.0.0.1:${port}`,
    tunnel: new FakeTunnelSupervisor(),
    fetcher: mockFetcher,
  });

  const connectA = makeConnect(dirA, 'Device A', 7321);
  const connectB = makeConnect(dirB, 'Device B', 7322);
  const appA = await buildApp({ store: runtimeA.store, workspace: runtimeA.workspace, manuscripts: runtimeA.manuscripts, changes: runtimeA.changes, serialGit: gitQueue(), dist: path.join(dirA, 'dist'), version: '0.16.0', connect: connectA, csrf, listener: { kind: 'local', port: 7321, publicOrigin: '', owner: '' } });
  const appB = await buildApp({ store: runtimeB.store, workspace: runtimeB.workspace, manuscripts: runtimeB.manuscripts, changes: runtimeB.changes, serialGit: gitQueue(), dist: path.join(dirB, 'dist'), version: '0.16.0', connect: connectB, csrf, listener: { kind: 'local', port: 7322, publicOrigin: '', owner: '' } });
  connectA.bindSettingsSources({ store: runtimeA.store, getMemory: () => memoryA, skillLibrary: skillsA });
  connectB.bindSettingsSources({ store: runtimeB.store, getMemory: () => memoryB, skillLibrary: skillsB });

  try {
    // 1. P1 #5 (oversize initial memory merge) & P2 #13 (quick notes > 8 invariant):
    // Device A has 70 KiB memory and 6 valid quick notes; Device B has 70 KiB memory and 6 different valid quick notes.
    const mem70A = 'A'.repeat(70 * 1024);
    const mem70B = 'B'.repeat(70 * 1024);
    const notesA = Array.from({ length: 6 }, (_, i) => ({ id: `note-a-${i}`, label: `Note A${i}`, instruction: `Do A${i}` }));
    const notesB = Array.from({ length: 6 }, (_, i) => ({ id: `note-b-${i}`, label: `Note B${i}`, instruction: `Do B${i}` }));
    fs.writeFileSync(path.join(memDirA, 'memory.md'), mem70A, 'utf8');
    runtimeA.store.savePreference('quick-notes', notesA);
    skillsA.save('user', 'cloud-skill-1', '---\nname: Cloud Skill\ndescription: Keep me.\n---\nImportant skill.', undefined);
    await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7321', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'auto', strategy: 'merge', activate: true, clientSettings: { 'papilot:theme': 'light' } },
    });

    fs.writeFileSync(path.join(memDirB, 'memory.md'), mem70B, 'utf8');
    runtimeB.store.savePreference('quick-notes', notesB);
    const mergeB = await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7322', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'auto', strategy: 'merge', activate: true, clientSettings: { 'papilot:theme': 'light' } },
    });
    assert.equal(mergeB.statusCode, 200, mergeB.body);
    // Both 70 KiB memory copies MUST be preserved untouched (local stays B, cloud stays A) and warning recorded!
    const cloudSnap = () => cloudPayload as unknown as {
      memory?: string;
      quickNotes?: unknown[];
      skills?: Record<string, string>;
      preferences?: { client?: Record<string, string> };
    } | null;
    assert.equal(fs.readFileSync(path.join(memDirB, 'memory.md'), 'utf8'), mem70B, 'Oversize initial memory merge must preserve local copy');
    assert.equal(cloudSnap()?.memory, mem70A, 'Oversize initial memory merge must preserve cloud copy');
    // Both 6-note collections (>8 union) MUST be preserved untouched and warning recorded!
    assert.equal((runtimeB.store.preference<unknown[]>('quick-notes') ?? []).length, 6, 'Over-limit quick notes merge must preserve local copy');
    assert.equal((cloudSnap()?.quickNotes ?? []).length, 6, 'Over-limit quick notes merge must preserve cloud copy');
    assert.ok(String(mergeB.json().state.lastError || '').includes('Personal memory exceeds the sync size limit.'), mergeB.body);
    assert.ok(String(mergeB.json().state.lastError || '').includes('Quick notes exceed the sync limit.'));

    // Bring Device B memory & quick notes back to small valid values so subsequent checks proceed cleanly.
    fs.writeFileSync(path.join(memDirA, 'memory.md'), 'Small A memory', 'utf8');
    fs.writeFileSync(path.join(memDirB, 'memory.md'), 'Small A memory', 'utf8');
    runtimeA.store.savePreference('quick-notes', notesA.slice(0, 2));
    runtimeB.store.savePreference('quick-notes', notesA.slice(0, 2));
    await appA.inject({ method: 'POST', url: '/api/connect/sync/now', headers: { host: '127.0.0.1:7321', 'x-papilot-token': csrf }, payload: { clerkToken: token, mode: 'push', clientSettings: { 'papilot:theme': 'light' } } });
    await appB.inject({ method: 'POST', url: '/api/connect/sync/now', headers: { host: '127.0.0.1:7322', 'x-papilot-token': csrf }, payload: { clerkToken: token, mode: 'pull', clientSettings: { 'papilot:theme': 'light' } } });

    // 2. P1 #6: Unreadable/invalid skills directory (a regular file instead of directory) MUST NOT erase cloud skills!
    const badSkillsFile = path.join(dirB, 'not-a-dir');
    fs.writeFileSync(badSkillsFile, 'oops', 'utf8');
    connectB.bindSettingsSources({ store: runtimeB.store, getMemory: () => memoryB, skillLibrary: new SkillLibrary({ builtin: path.join(dirB, 'builtin'), user: badSkillsFile }) });
    const badSkillsPush = await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7322', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'push', clientSettings: { 'papilot:theme': 'dark' } },
    });
    assert.equal(badSkillsPush.statusCode, 200);
    assert.ok(cloudSnap()?.skills?.['cloud-skill-1'], 'Unreadable skills root must preserve cloud skills collection');
    assert.ok(String(badSkillsPush.json().state.lastError || '').includes('Could not read all personal skills for sync.'), badSkillsPush.body);
    connectB.bindSettingsSources({ store: runtimeB.store, getMemory: () => memoryB, skillLibrary: skillsB });

    // 3. P2 #9: Offline local edits (client pref or local activity) are detected on equal-version pull (`hasPendingLocalChanges: true`).
    await appA.inject({ method: 'POST', url: '/api/connect/sync/now', headers: { host: '127.0.0.1:7321', 'x-papilot-token': csrf }, payload: { clerkToken: token, mode: 'pull', clientSettings: { 'papilot:theme': 'dark' } } });
    const offlinePullPref = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7321', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'pull', clientSettings: { 'papilot:theme': 'light' } },
    });
    assert.equal(offlinePullPref.statusCode, 200);
    assert.equal(offlinePullPref.json().action, 'noop');
    assert.equal(offlinePullPref.json().hasPendingLocalChanges, true, 'Equal-version pull must flag dirty local preference for follow-up push');

    // 4. P2 #12: Re-enabling one scope (`memory`) preserves 3-way merge baseline for unrelated scopes (`preferences`)!
    await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/config',
      headers: { host: '127.0.0.1:7321', 'x-papilot-token': csrf },
      payload: { scopes: { memory: false } },
    });
    // Device A edits `papilot:theme` locally ('light' vs cloud 'dark') BEFORE re-enabling memory.
    const reenableA = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/config',
      headers: { host: '127.0.0.1:7321', 'x-papilot-token': csrf },
      payload: { scopes: { memory: true } },
    });
    assert.equal(reenableA.statusCode, 200);
    assert.ok(reenableA.json().version > 0, 'Re-enabling memory must NOT zero version for unrelated scopes');
    const syncAfterReenable = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7321', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'auto', clientSettings: { 'papilot:theme': 'light' } },
    });
    assert.equal(syncAfterReenable.statusCode, 200);
    // Device A's local edit (`light`) MUST win over cloud (`dark`) instead of being clobbered by initial-merge!
    assert.equal(syncAfterReenable.json().appliedClientSettings?.['papilot:theme'], undefined);
    assert.equal(cloudSnap()?.preferences?.client?.['papilot:theme'], 'light');

    // 5. P2 #11: Monotonic cloud clear + recreate (version advances across clear) is cleanly detected & pulled by Device A!
    const clearedB = await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/clear',
      headers: { host: '127.0.0.1:7322', 'x-papilot-token': csrf },
      payload: { clerkToken: token },
    });
    assert.equal(clearedB.statusCode, 200);
    const versionAfterClear = cloudVersion;
    assert.ok(versionAfterClear > 0 && cloudPayload === null);
    // Device B re-enables and pushes a new snapshot (version advances monotonically!).
    await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7322', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'auto', strategy: 'merge', activate: true, clientSettings: { 'papilot:theme': 'dark', 'papilot:language': 'ja' } },
    });
    assert.equal(cloudVersion, versionAfterClear + 1);
    const pullAfterMonotonicClearA = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7321', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'pull', clientSettings: { 'papilot:theme': 'light' } },
    });
    assert.equal(pullAfterMonotonicClearA.statusCode, 200);
    assert.equal(pullAfterMonotonicClearA.json().action, 'pulled');
    assert.equal(pullAfterMonotonicClearA.json().state.version, cloudVersion);
    assert.equal(pullAfterMonotonicClearA.json().appliedClientSettings?.['papilot:language'], 'ja');

    // 6. P2 #14: Statistics uploads omit prompt-derived text (`task_started.data.title`) and `review_decision.data.restores`.
    uploadedActivity.length = 0;
    const nowMs = Date.now();
    runtimeA.store.recordActivity({
      key: 'task:secret-prompt-1',
      at: nowMs,
      kind: 'task_started',
      projectId: 'proj-1',
      agent: 'codex',
      model: 'gpt-5.4',
      data: {
        projectName: 'My Paper',
        title: 'CONFIDENTIAL UNPUBLISHED MANUSCRIPT PROMPT',
        mode: 'edit',
        extraSecret: 'must-not-upload',
      },
    });
    runtimeA.store.recordActivity({
      key: 'decision:secret-restore-1',
      at: nowMs + 1,
      kind: 'review_decision',
      projectId: 'proj-1',
      data: {
        projectName: 'My Paper',
        action: 'accept',
        count: 1,
        source: 'task',
        restores: [{ file: 'sec.tex', text: 'CONFIDENTIAL LATEX BODY' }],
      },
    });
    runtimeA.store.recordActivity({
      key: 'turn:duration-1',
      at: nowMs + 2,
      kind: 'agent_turn',
      projectId: 'proj-1',
      agent: 'codex',
      model: 'gpt-5.4',
      data: {
        projectName: 'My Paper',
        role: 'edit',
        finishedAt: nowMs + 4202,
        status: 'completed',
        promptLeak: 'must-not-upload',
      },
    });
    const pushStatsA = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7321', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'push' },
    });
    assert.equal(pushStatsA.statusCode, 200);
    const taskEv = uploadedActivity.find(e => e.key === 'task:secret-prompt-1');
    assert.ok(taskEv);
    assert.equal(taskEv.data.projectName, 'My Paper');
    assert.equal(taskEv.data.mode, 'edit');
    assert.equal('title' in taskEv.data, false, 'task_started upload must omit prompt-derived title');
    assert.equal('extraSecret' in taskEv.data, false, 'task_started upload must omit unknown fields');
    const decEv = uploadedActivity.find(e => e.key === 'decision:secret-restore-1');
    assert.ok(decEv);
    assert.equal(decEv.data.action, 'accept');
    assert.equal(decEv.data.count, 1);
    assert.equal('restores' in decEv.data, false, 'review_decision upload must omit restores payload');
    const turnEv = uploadedActivity.find(e => e.key === 'turn:duration-1');
    assert.ok(turnEv);
    assert.equal(turnEv.data.role, 'edit');
    assert.equal(turnEv.data.status, 'completed');
    assert.equal(turnEv.data.finishedAt, nowMs + 4202);
    assert.equal('promptLeak' in turnEv.data, false);
  } finally {
    await connectA.close();
    await connectB.close();
    await appA.close();
    await appB.close();
    await runtimeA.workspace.close();
    await runtimeB.workspace.close();
    runtimeA.store.close();
    runtimeB.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 2 & Pass 3 client regressions: atomic env credentials, independent switching/offline blocks, strict snapshot validation, and intervening sync edits', async () => {
  const {
    getActiveEnvironmentId,
    requestApi,
    requestApiWithCredentials,
    requestState,
    setActiveEnvironmentId,
    setOfflineMutationsBlocked,
    setSwitchingMutationsBlocked,
  } = await import('../src/web/api.ts');
  const { applyRemoteClientSettings, clearClientSyncBaseline, runSettingsSync } = await import('../src/web/connect/settings-sync.ts');
  const { browserStorage } = await import('../src/web/storage.ts');

  const origFetch = globalThis.fetch;
  try {
    // 1. P1 #4: requestState MUST NOT mutate activeEnvironmentId on either error OR success (caller commits atomically).
    setActiveEnvironmentId('env_A');
    setOfflineMutationsBlocked('');
    setSwitchingMutationsBlocked('');
    globalThis.fetch = async () => new Response(JSON.stringify({
      error: 'Could not reach Computer B.',
      remoteEnvironmentOffline: true,
      csrf: 'csrf_B',
      activeRemote: { environmentId: 'env_B', label: 'Computer B' },
    }), { status: 502, headers: { 'content-type': 'application/json' } });
    await assert.rejects(
      () => requestState('csrf_A', ''),
      (err: unknown) => (err as { remoteEnvironmentOffline?: boolean; csrf?: string }).remoteEnvironmentOffline === true
        && (err as { csrf?: string }).csrf === 'csrf_B',
    );
    assert.equal(getActiveEnvironmentId(), 'env_A', 'Failed state poll must NOT overwrite activeEnvironmentId');

    // Blocking workspace mutations rejects non-/connect/ POSTs while still allowing offline recovery via requestApiWithCredentials.
    setOfflineMutationsBlocked('Could not reach Computer B.');
    let fetchCalls = 0;
    let lastHeaders: Record<string, string> = {};
    globalThis.fetch = async (_input, init) => {
      fetchCalls += 1;
      lastHeaders = Object.fromEntries(new Headers(init?.headers).entries());
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    await assert.rejects(() => requestApi('/tasks', 'csrf_A', { prompt: 'blocked' }), /Could not reach Computer B/);
    assert.equal(fetchCalls, 0, 'Blocked workspace mutation must not issue network request');
    await requestApiWithCredentials('/connect/remote/switch', 'csrf_B', 'env_B', { environmentId: null });
    assert.equal(fetchCalls, 1);
    assert.equal(lastHeaders['x-papilot-token'], 'csrf_B');
    assert.equal(lastHeaders['x-papilot-env'], 'env_B');

    // Pass 3 P2 #12: Clearing offline state (e.g. a successful poll) MUST NOT clear an active switching block!
    setSwitchingMutationsBlocked('Switching computers…');
    setOfflineMutationsBlocked('');
    await assert.rejects(() => requestApi('/tasks', 'csrf_A', { prompt: 'still blocked' }), /Switching computers/);
    assert.equal(fetchCalls, 1, 'Successful poll clearing offline block must not unblock mutations during active switch');
    setSwitchingMutationsBlocked('');

    // 2. P2 #15 & Pass 3 P2 #13: Malformed HTTP 200 JSON & incomplete snapshots throw instead of succeeding; AbortError propagates.
    globalThis.fetch = async () => new Response('{"truncated":', { status: 200, headers: { 'content-type': 'application/json' } });
    await assert.rejects(() => requestApi('/tasks', 'csrf_A', { prompt: 'x' }), /invalid response/i);
    await assert.rejects(() => requestState('csrf_A', ''), /invalid response/i);

    globalThis.fetch = async () => new Response(JSON.stringify({ notASnapshot: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    await assert.rejects(() => requestState('csrf_A', ''), /invalid response/i);

    // Missing `requests` or `runtime` MUST be rejected before main.tsx reads `state.requests.filter`.
    globalThis.fetch = async () => new Response(JSON.stringify({ csrf: 'c', projects: [], tasks: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    await assert.rejects(() => requestState('csrf_A', ''), /invalid response/i);
    globalThis.fetch = async () => new Response(JSON.stringify({ csrf: 'c', projects: [], tasks: [], requests: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    await assert.rejects(() => requestState('csrf_A', ''), /invalid response/i);

    globalThis.fetch = async () => {
      throw new DOMException('Aborted', 'AbortError');
    };
    await assert.rejects(() => requestApi('/state', 'csrf_A'), (err: unknown) => (err as { name?: string }).name === 'AbortError');

    globalThis.fetch = async () => new Response('<html>502 Bad Gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } });
    await assert.rejects(() => requestApi('/tasks', 'csrf_A', { prompt: 'x' }), /Request failed/i);

    // 3. P2 #10: Client edits made while a sync pull is in flight MUST NOT be overwritten by the arriving cloud value.
    browserStorage.setItem('papilot:theme', 'light');
    browserStorage.setItem('papilot:language', 'en');
    const syncRes = await runSettingsSync({
      mode: 'pull',
      clerkToken: 'tok',
      api: (async () => {
        // User switches theme to 'dark' while the sync request is in flight!
        browserStorage.setItem('papilot:theme', 'dark');
        return {
          action: 'pulled',
          state: { enabled: true, scopes: { preferences: true, shortcuts: true, quickNotes: true, memory: true, skills: true, statistics: true }, version: 2, lastSyncedAt: null, lastSyncedByDevice: null, lastError: null },
          appliedClientSettings: { 'papilot:theme': 'system', 'papilot:language': 'ja' },
          serverChanged: false,
        };
      }) as <T = any>() => Promise<T>,
    });
    assert.equal(browserStorage.getItem('papilot:theme'), 'dark', 'In-flight user edit must survive arriving cloud pull');
    assert.equal(browserStorage.getItem('papilot:language'), 'ja', 'Unchanged preference must still adopt cloud value');
    assert.equal(syncRes.hadInterveningClientEdits, true, 'Intervening client edit must schedule follow-up push');
    // Direct helper check as well.
    const direct = applyRemoteClientSettings({ 'papilot:theme': 'light' }, { 'papilot:theme': 'system' });
    assert.equal(direct.skippedDirty, true);
    assert.equal(browserStorage.getItem('papilot:theme'), 'dark');
    clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });
  } finally {
    globalThis.fetch = origFetch;
    setOfflineMutationsBlocked('');
    setSwitchingMutationsBlocked('');
    setActiveEnvironmentId('');
  }
});

test('Astra Pass 3 regressions: production DNS pinning, in-flight link sign-out cancellation, 409 skip preservation, recovered skills reconcile, merged skills cap, clear tombstone boundary, controller map identity, local restores preservation, and replace-local quickNotes validation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-astra3-'));
  const dirA = path.join(dir, 'a');
  const dirB = path.join(dir, 'b');
  const memDirA = path.join(dirA, 'memory');
  const memDirB = path.join(dirB, 'memory');
  const skillsDirA = path.join(dirA, 'skills');
  const skillsDirB = path.join(dirB, 'skills');
  fs.mkdirSync(memDirA, { recursive: true });
  fs.mkdirSync(memDirB, { recursive: true });
  fs.mkdirSync(skillsDirA, { recursive: true });
  fs.mkdirSync(skillsDirB, { recursive: true });
  const memoryA = new Memory({ user: memDirA });
  const memoryB = new Memory({ user: memDirB });
  const skillsA = new SkillLibrary({ builtin: path.join(dirA, 'builtin'), user: skillsDirA });
  const skillsB = new SkillLibrary({ builtin: path.join(dirB, 'builtin'), user: skillsDirB });
  const runtimeA = await createRuntime(dirA);
  const runtimeB = await createRuntime(dirB);
  const relayUrl = 'https://relay.example.test';
  const csrf = 'csrf_astra3';
  const fakeJwt = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url')}.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.sig`;
  const token = fakeJwt('user_astra3');

  // 1. Pass 3 P1 #2: Default production ConnectService construction (without injected fetcher) MUST keep DNS pinning enabled!
  const prodConnect = new ConnectService({
    dataDir: path.join(dir, 'prod-default'),
    version: '0.16.0',
    label: 'Prod Default',
    config: { enabled: true, clerkPublishableKey: 'pk_live_Y2xlcmsucGFwaWxvdC5haSQ', clerkJwtTemplate: 't3-relay', clerkFrontendApiUrl: 'https://clerk.papilot.ai', clerkOAuthClientId: '2BkqyZw2BSho5PCV', relayUrl, hostedAppUrl: '' },
    getLocalOrigin: () => 'http://127.0.0.1:7330',
    tunnel: new FakeTunnelSupervisor(),
  });
  assert.equal(
    (prodConnect.remoteProxy as unknown as { useCustomEndpointFetcher: boolean }).useCustomEndpointFetcher,
    false,
    'Default production ConnectService must NOT bypass DNS validation and pinning in RemoteEnvironmentProxy',
  );
  await prodConnect.close();

  // 2. Pass 3 P1 #4: Signing out while an initial linkWithClerkToken() is in flight (no persisted link yet)
  // MUST invalidate the in-flight link so it never saves or starts the tunnel afterward.
  let resolveSlowLink!: (res: Response) => void;
  const slowLinkPromise = new Promise<Response>(resolve => { resolveSlowLink = resolve; });
  const linkDir = path.join(dir, 'inflight-link');
  const linkRuntime = await createRuntime(linkDir);
  const linkTunnel = new FakeTunnelSupervisor();
  const linkConnect = new ConnectService({
    dataDir: linkDir,
    version: '0.16.0',
    label: 'Inflight',
    config: { enabled: true, clerkPublishableKey: 'pk_test_link', clerkJwtTemplate: 'papilot-relay', clerkFrontendApiUrl: '', clerkOAuthClientId: '', relayUrl, hostedAppUrl: '' },
    getLocalOrigin: () => 'http://127.0.0.1:7333',
    tunnel: linkTunnel,
    fetcher: async (input, init) => {
      const u = String(input);
      if (u.endsWith('/v1/client/environment-link-challenges') && init?.method === 'POST') {
        return new Response(JSON.stringify({
          challenge: 'challenge_inflight_1',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.endsWith('/v1/client/environment-links') && init?.method === 'POST') return slowLinkPromise;
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  const linkApp = await buildApp({
    store: linkRuntime.store,
    workspace: linkRuntime.workspace,
    manuscripts: linkRuntime.manuscripts,
    changes: linkRuntime.changes,
    serialGit: gitQueue(),
    dist: path.join(linkDir, 'dist'),
    version: '0.16.0',
    connect: linkConnect,
    csrf,
    listener: { kind: 'local', port: 7333, publicOrigin: '', owner: '' },
  });
  try {
    const linkStart = linkConnect.linkWithClerkToken({ clerkToken: token, managedTunnelsEnabled: true });
    await new Promise(resolve => setTimeout(resolve, 15));
    // No link is persisted yet when the user signs out from another tab!
    assert.equal(linkConnect.store.getLink(), null);
    const signOutPromise = linkApp.inject({
      method: 'POST',
      url: '/api/connect/oauth/sign-out',
      headers: { host: '127.0.0.1:7333', 'x-papilot-token': csrf },
      payload: {},
    });
    await new Promise(resolve => setTimeout(resolve, 15));
    // Now Relay responds with link credentials for the superseded in-flight link.
    resolveSlowLink(new Response(JSON.stringify({
      environmentId: linkConnect.identity.environmentId,
      cloudUserId: 'user_astra3',
      environmentCredential: 'env_cred',
      cloudMintPublicKey: generateEd25519Pem().publicKeyPem,
      endpoint: { httpBaseUrl: 'https://relay-112233445566.papilot.app', wsBaseUrl: 'wss://relay-112233445566.papilot.app', providerKind: 'cloudflare_tunnel' },
      endpointRuntime: { providerKind: 'cloudflare_tunnel', tunnelId: 'tun_stale', connectorToken: 'tok_stale' },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const [, signOutRes] = await Promise.all([linkStart.catch(() => undefined), signOutPromise]);
    assert.equal(signOutRes.statusCode, 200);
    assert.equal(linkConnect.store.getLink(), null, 'Superseded in-flight link must NOT persist after sign-out');
    assert.equal(linkTunnel.activeConfig, null, 'Superseded in-flight link must NOT start cloudflared after sign-out');
  } finally {
    await linkConnect.close();
    await linkApp.close();
    await linkRuntime.workspace.close();
    linkRuntime.store.close();
  }

  // 3. Pass 3 P2 #9: Old controller cleanup after clearSession() + reconnect must NOT unregister newer controller!
  {
    const ctrlProxy = new RemoteEnvironmentProxy({
      getRelayUrl: () => relayUrl,
      getLocalEnvironmentId: () => 'env_local',
    });
    const track = (ctrlProxy as unknown as {
      trackController: (envId: string, controller: AbortController) => () => void;
    }).trackController.bind(ctrlProxy);
    const oldCtrl = new AbortController();
    const cleanupOld = track('env_x', oldCtrl);
    ctrlProxy.clearSession('env_x');
    assert.equal(oldCtrl.signal.aborted, true);
    const newCtrl = new AbortController();
    track('env_x', newCtrl);
    // Delayed cleanup from the old aborted request runs AFTER the new request registered!
    cleanupOld();
    ctrlProxy.clearAll();
    assert.equal(newCtrl.signal.aborted, true, 'Delayed old cleanup must NOT unregister the replacement controller set');
  }

  // 4. Sync Pass 3 regressions (#5, #6, #7, #8, #10, #11)
  let cloudVersion = 0;
  let cloudPayload: Record<string, unknown> | null = null;
  let forceNextPut409 = false;
  const cloudActivity: Array<{
    seq: number;
    key: string;
    at: number;
    kind: string;
    projectId: string | null;
    projectName: string | null;
    taskId: string | null;
    agent: string | null;
    model: string | null;
    undoneAt: number | null;
    data: Record<string, unknown>;
  }> = [];

  const mockFetcher: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method || 'GET').toUpperCase();
    if (parsed.pathname === '/v1/client/settings-sync') {
      if (method === 'GET') {
        return new Response(JSON.stringify({
          version: cloudVersion,
          payload: cloudPayload,
          updatedAt: cloudPayload ? new Date().toISOString() : null,
          updatedByDevice: cloudPayload ? 'Device A' : null,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (method === 'POST' || method === 'PUT') {
        const body = JSON.parse(String(init?.body || '{}')) as { expectedVersion?: number; payload: Record<string, unknown> };
        if (forceNextPut409) {
          forceNextPut409 = false;
          // Simulate a concurrent unrelated edit on cloud before returning 409!
          cloudVersion += 1;
          cloudPayload = {
            ...(cloudPayload ?? {}),
            preferences: {
              ...((cloudPayload as { preferences?: Record<string, unknown> } | null)?.preferences ?? {}),
              client: {
                ...((cloudPayload as { preferences?: { client?: Record<string, string> } } | null)?.preferences?.client ?? {}),
                'papilot:language': 'fr',
              },
            },
          };
          return new Response(JSON.stringify({
            version: cloudVersion,
            payload: cloudPayload,
            updatedAt: new Date().toISOString(),
            updatedByDevice: 'Device A',
          }), { status: 409, headers: { 'content-type': 'application/json' } });
        }
        if (body.expectedVersion !== undefined && body.expectedVersion !== cloudVersion && !(!cloudPayload && body.expectedVersion === 0)) {
          return new Response(JSON.stringify({
            version: cloudVersion,
            payload: cloudPayload,
            updatedAt: cloudPayload ? new Date().toISOString() : null,
            updatedByDevice: 'Device A',
          }), { status: 409, headers: { 'content-type': 'application/json' } });
        }
        cloudVersion += 1;
        cloudPayload = body.payload;
        return new Response(JSON.stringify({
          version: cloudVersion,
          payload: cloudPayload,
          updatedAt: new Date().toISOString(),
          updatedByDevice: 'Device',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (method === 'DELETE') {
        cloudVersion += 1;
        cloudPayload = null;
        cloudActivity.length = 0;
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    }
    if (parsed.pathname === '/v1/client/activity-sync') {
      if (method === 'GET') {
        const afterSeq = Number(parsed.searchParams.get('afterSeq') || '0');
        const events = cloudActivity.filter(e => e.seq > afterSeq);
        const nextSeq = events.length > 0 ? events.at(-1)!.seq : afterSeq;
        return new Response(JSON.stringify({ events, nextSeq, latestSeq: cloudActivity.length, hasMore: false }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'POST') {
        const body = JSON.parse(String(init?.body || '{}')) as { events: Array<Omit<(typeof cloudActivity)[number], 'seq'>> };
        for (const ev of body.events) {
          cloudActivity.push({ ...ev, seq: cloudActivity.length + 1 });
        }
        return new Response(JSON.stringify({ accepted: body.events.length, latestSeq: cloudActivity.length }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'DELETE') {
        cloudActivity.length = 0;
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  };

  const makeConnect = (d: string, label: string, port: number) => new ConnectService({
    dataDir: d,
    version: '0.16.0',
    label,
    config: { enabled: true, clerkPublishableKey: 'pk_test_a3', clerkJwtTemplate: 'papilot-relay', clerkFrontendApiUrl: '', clerkOAuthClientId: '', relayUrl, hostedAppUrl: '' },
    getLocalOrigin: () => `http://127.0.0.1:${port}`,
    tunnel: new FakeTunnelSupervisor(),
    fetcher: mockFetcher,
  });

  const connectA = makeConnect(dirA, 'Device A', 7341);
  const connectB = makeConnect(dirB, 'Device B', 7342);
  const appA = await buildApp({ store: runtimeA.store, workspace: runtimeA.workspace, manuscripts: runtimeA.manuscripts, changes: runtimeA.changes, serialGit: gitQueue(), dist: path.join(dirA, 'dist'), version: '0.16.0', connect: connectA, csrf, listener: { kind: 'local', port: 7341, publicOrigin: '', owner: '' } });
  const appB = await buildApp({ store: runtimeB.store, workspace: runtimeB.workspace, manuscripts: runtimeB.manuscripts, changes: runtimeB.changes, serialGit: gitQueue(), dist: path.join(dirB, 'dist'), version: '0.16.0', connect: connectB, csrf, listener: { kind: 'local', port: 7342, publicOrigin: '', owner: '' } });
  connectA.bindSettingsSources({ store: runtimeA.store, getMemory: () => memoryA, skillLibrary: skillsA });
  connectB.bindSettingsSources({ store: runtimeB.store, getMemory: () => memoryB, skillLibrary: skillsB });

  try {
    // 4a. Pass 3 P1 #5 (409 retry with skipped oversize memory & over-limit quick notes) AND P1 #7 (merged skills > 64 cap):
    const mem70A = 'A'.repeat(70 * 1024);
    const mem70B = 'B'.repeat(70 * 1024);
    const notesA = Array.from({ length: 6 }, (_, i) => ({ id: `na-${i}`, label: `A${i}`, instruction: `Do A${i}` }));
    const notesB = Array.from({ length: 6 }, (_, i) => ({ id: `nb-${i}`, label: `B${i}`, instruction: `Do B${i}` }));
    fs.writeFileSync(path.join(memDirA, 'memory.md'), mem70A, 'utf8');
    runtimeA.store.savePreference('quick-notes', notesA);
    for (let i = 0; i < 40; i += 1) {
      skillsA.save('user', `skill-a-${i}`, `---\nname: Skill A ${i}\ndescription: A ${i}.\n---\nBody A ${i}.`, undefined);
    }
    await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7341', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'auto', strategy: 'merge', activate: true, clientSettings: { 'papilot:theme': 'light' } },
    });

    fs.writeFileSync(path.join(memDirB, 'memory.md'), mem70B, 'utf8');
    runtimeB.store.savePreference('quick-notes', notesB);
    for (let i = 0; i < 40; i += 1) {
      skillsB.save('user', `skill-b-${i}`, `---\nname: Skill B ${i}\ndescription: B ${i}.\n---\nBody B ${i}.`, undefined);
    }
    // Force a real 409 conflict on Device B's merge push while an unrelated preference (`papilot:agent`) triggers a PUT!
    forceNextPut409 = true;
    const merge409B = await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7342', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'auto', strategy: 'merge', activate: true, clientSettings: { 'papilot:agent': 'codex' } },
    });
    assert.equal(merge409B.statusCode, 200, merge409B.body);
    const snap = () => cloudPayload as unknown as {
      memory?: string;
      quickNotes?: unknown[];
      skills?: Record<string, string>;
    } | null;
    assert.equal(snap()?.memory, mem70A, '409 retry must NOT overwrite cloud oversize memory');
    assert.equal(fs.readFileSync(path.join(memDirB, 'memory.md'), 'utf8'), mem70B, '409 retry must preserve local oversize memory');
    assert.deepEqual(snap()?.quickNotes, notesA, '409 retry must NOT overwrite cloud over-limit quick notes');
    assert.deepEqual(runtimeB.store.preference('quick-notes'), notesB, '409 retry must preserve local over-limit quick notes');
    assert.equal(Object.keys(snap()?.skills ?? {}).length, 40, 'Merged 80 skills must NOT upload or truncate cloud 40 skills');
    assert.equal(skillsB.list().skills.filter(s => s.source === 'user').length, 40, 'Merged 80 skills must preserve local 40 skills');
    assert.ok(String(merge409B.json().state.lastError || '').includes('Personal skills exceed the sync count limit.'));

    // 4b. Pass 3 P2 #11 ("Use cloud" / replace-local validates quickNotes):
    const invalidNineNotes = Array.from({ length: 9 }, (_, i) => ({ id: `cloud-n-${i}`, label: `N${i}`, instruction: `Do ${i}` }));
    cloudVersion += 1;
    cloudPayload = {
      schemaVersion: 1,
      quickNotes: invalidNineNotes,
      memory: 'Small clean memory',
      skills: { 'skill-a-0': skillsA.read('user', 'skill-a-0').content },
      preferences: { client: { 'papilot:theme': 'dark' }, server: {} },
    };
    const replaceLocalB = await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7342', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'auto', strategy: 'replace-local' },
    });
    assert.equal(replaceLocalB.statusCode, 200);
    assert.equal((runtimeB.store.preference<unknown[]>('quick-notes') ?? []).length, 6, 'replace-local must reject 9-note cloud collection');
    assert.ok(String(replaceLocalB.json().state.lastError || '').includes('Quick notes exceed the sync limit.'));

    // 4c. Pass 3 P1 #6: Unreadable skills dir during pull -> recovers -> equal-version pull merges unseen cloud skill `skill-b-new`!
    // Reset both devices to clean baseline `{ 'skill-a-0' }`.
    for (const s of skillsA.list().skills.filter(item => item.source === 'user' && item.id !== 'skill-a-0')) {
      skillsA.remove('user', s.id, skillsA.read('user', s.id).revision);
    }
    for (const s of skillsB.list().skills.filter(item => item.source === 'user' && item.id !== 'skill-a-0')) {
      skillsB.remove('user', s.id, skillsB.read('user', s.id).revision);
    }
    runtimeA.store.savePreference('quick-notes', notesA.slice(0, 2));
    runtimeB.store.savePreference('quick-notes', notesA.slice(0, 2));
    fs.writeFileSync(path.join(memDirA, 'memory.md'), 'Small clean memory', 'utf8');
    fs.writeFileSync(path.join(memDirB, 'memory.md'), 'Small clean memory', 'utf8');
    await appA.inject({ method: 'POST', url: '/api/connect/sync/now', headers: { host: '127.0.0.1:7341', 'x-papilot-token': csrf }, payload: { clerkToken: token, mode: 'auto', strategy: 'replace-cloud', clientSettings: { 'papilot:theme': 'dark' } } });
    await appB.inject({ method: 'POST', url: '/api/connect/sync/now', headers: { host: '127.0.0.1:7342', 'x-papilot-token': csrf }, payload: { clerkToken: token, mode: 'pull', clientSettings: { 'papilot:theme': 'dark' } } });
    // Device A adds `skill-added-in-cloud` and pushes.
    skillsA.save('user', 'skill-added-in-cloud', '---\nname: Added\ndescription: Added.\n---\nKeep me!', undefined);
    await appA.inject({ method: 'POST', url: '/api/connect/sync/now', headers: { host: '127.0.0.1:7341', 'x-papilot-token': csrf }, payload: { clerkToken: token, mode: 'push', clientSettings: { 'papilot:theme': 'dark' } } });
    // Device B has unreadable skills root during pull -> skips skills, advances version, records pendingReconcileScopes: ['skills'].
    const badSkillsFile = path.join(dirB, 'broken-skills-root');
    fs.writeFileSync(badSkillsFile, 'not a dir', 'utf8');
    connectB.bindSettingsSources({ store: runtimeB.store, getMemory: () => memoryB, skillLibrary: new SkillLibrary({ builtin: path.join(dirB, 'builtin'), user: badSkillsFile }) });
    await appB.inject({ method: 'POST', url: '/api/connect/sync/now', headers: { host: '127.0.0.1:7342', 'x-papilot-token': csrf }, payload: { clerkToken: token, mode: 'pull', clientSettings: { 'papilot:theme': 'dark' } } });
    // Skills root recovers! Equal-version pull on Device B MUST reconcile & import `skill-added-in-cloud`, and next push must keep it!
    connectB.bindSettingsSources({ store: runtimeB.store, getMemory: () => memoryB, skillLibrary: skillsB });
    await appB.inject({ method: 'POST', url: '/api/connect/sync/now', headers: { host: '127.0.0.1:7342', 'x-papilot-token': csrf }, payload: { clerkToken: token, mode: 'pull', clientSettings: { 'papilot:theme': 'dark' } } });
    assert.ok(skillsB.read('user', 'skill-added-in-cloud').content.includes('Keep me!'), 'Recovered skills dir must import unseen cloud skill on equal-version pull');
    await appB.inject({ method: 'POST', url: '/api/connect/sync/now', headers: { host: '127.0.0.1:7342', 'x-papilot-token': csrf }, payload: { clerkToken: token, mode: 'push', clientSettings: { 'papilot:theme': 'light' } } });
    assert.ok(snap()?.skills?.['skill-added-in-cloud'], 'Subsequent push after recovery must NOT erase unseen cloud skill');

    // 4d. Pass 3 P2 #10: Locally authored review_decision `restores` survives push + sanitized cloud echo pull!
    const nowMs = Date.now();
    const restorePayload = [{ key: 'decision:changes:p1:base:sigA', kind: 'change' }];
    runtimeA.store.recordActivity({
      key: 'decision:undo-preserve-1',
      at: nowMs,
      kind: 'review_decision',
      projectId: 'p1',
      data: { projectName: 'Paper 1', action: 'accept', count: 1, source: 'task', restores: restorePayload },
    });
    await appA.inject({ method: 'POST', url: '/api/connect/sync/now', headers: { host: '127.0.0.1:7341', 'x-papilot-token': csrf }, payload: { clerkToken: token, mode: 'push' } });
    // Device A pulls back its own sanitized echo from cloudActivity -> local `restores` MUST remain intact!
    await appA.inject({ method: 'POST', url: '/api/connect/sync/now', headers: { host: '127.0.0.1:7341', 'x-papilot-token': csrf }, payload: { clerkToken: token, mode: 'pull' } });
    assert.deepEqual(
      runtimeA.store.activityEvent('decision:undo-preserve-1')?.data.restores,
      restorePayload,
      'Sanitized cloud echo must NOT destroy locally authored undo `restores` metadata',
    );
    // Even if another device marks that decision undone, pulling `undoneAt` still preserves local `restores`!
    const lastEv = cloudActivity.find(e => e.key === 'decision:undo-preserve-1')!;
    cloudActivity.push({ ...lastEv, seq: cloudActivity.length + 1, undoneAt: nowMs + 500 });
    await appA.inject({ method: 'POST', url: '/api/connect/sync/now', headers: { host: '127.0.0.1:7341', 'x-papilot-token': csrf }, payload: { clerkToken: token, mode: 'pull' } });
    assert.equal(runtimeA.store.activityEvent('decision:undo-preserve-1')?.undoneAt, nowMs + 500);
    assert.deepEqual(runtimeA.store.activityEvent('decision:undo-preserve-1')?.data.restores, restorePayload);

    // 4e. Pass 3 P1 #8: Peer observing a cloud clear tombstone MUST disable sync locally and NOT auto-recreate cloud data!
    await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/clear',
      headers: { host: '127.0.0.1:7341', 'x-papilot-token': csrf },
      payload: { clerkToken: token },
    });
    assert.equal(cloudPayload, null);
    assert.equal(cloudActivity.length, 0);
    const peerPullAfterClear = await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7342', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'pull', clientSettings: { 'papilot:theme': 'light' } },
    });
    assert.equal(peerPullAfterClear.statusCode, 200);
    assert.equal(peerPullAfterClear.json().action, 'noop');
    assert.equal(peerPullAfterClear.json().state.enabled, false, 'Peer observing cloud clear tombstone must turn off sync locally');
    assert.equal(peerPullAfterClear.json().hasPendingLocalChanges, false, 'Peer must NOT schedule auto-push after cloud clear');
    assert.equal(cloudPayload, null, 'Cloud snapshot must remain cleared');
    assert.equal(cloudActivity.length, 0, 'Cloud activity must remain cleared');
    // Local files on Device B remain intact.
    assert.ok(skillsB.read('user', 'skill-a-0').content.length > 0);
  } finally {
    await connectA.close();
    await connectB.close();
    await appA.close();
    await appB.close();
    await runtimeA.workspace.close();
    await runtimeB.workspace.close();
    runtimeA.store.close();
    runtimeB.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 4 regressions: queued link cancellation, clear-generation activity guard, oversized incoming skills, rejected quick notes persistence, initial-merge retry dedup, and incomplete remote state recovery', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-astra4-'));
  const dirA = path.join(dir, 'a');
  const dirB = path.join(dir, 'b');
  const dirLink = path.join(dir, 'link');
  const dirProxy = path.join(dir, 'proxy');
  const memDirA = path.join(dirA, 'memory');
  const memDirB = path.join(dirB, 'memory');
  const skillsDirA = path.join(dirA, 'skills');
  const skillsDirB = path.join(dirB, 'skills');
  for (const d of [dirA, dirB, dirLink, dirProxy, memDirA, memDirB, skillsDirA, skillsDirB]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const memoryA = new Memory({ user: memDirA });
  const memoryB = new Memory({ user: memDirB });
  const skillsA = new SkillLibrary({ builtin: path.join(dirA, 'builtin'), user: skillsDirA });
  const skillsB = new SkillLibrary({ builtin: path.join(dirB, 'builtin'), user: skillsDirB });
  const runtimeA = await createRuntime(dirA);
  const runtimeB = await createRuntime(dirB);
  const runtimeProxy = await createRuntime(dirProxy);
  const relayUrl = 'https://relay.example.test';
  const csrf = 'csrf_astra4';
  const fakeJwt = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url')}.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.sig`;
  const token = fakeJwt('user_pass4');

  // --- 1. Pass 4 P1 #1: Queued link B behind in-flight link A must be invalidated by unlink() ---
  let releaseChallengeA!: () => void;
  const challengeAStarted = new Promise<void>(resolve => {
    (releaseChallengeA as unknown) = resolve;
  });
  let unblockChallengeA!: () => void;
  const challengeAGate = new Promise<void>(resolve => {
    unblockChallengeA = resolve;
  });
  let linkChallengeCount = 0;
  const linkTunnel = new FakeTunnelSupervisor();
  const linkConnect = new ConnectService({
    dataDir: dirLink,
    version: '0.16.0',
    label: 'Link Race Mac',
    config: { enabled: true, clerkPublishableKey: 'pk_test_p4', clerkJwtTemplate: 'papilot-relay', clerkFrontendApiUrl: '', clerkOAuthClientId: '', relayUrl, hostedAppUrl: '' },
    getLocalOrigin: () => 'http://127.0.0.1:7350',
    tunnel: linkTunnel,
    fetcher: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(url);
      if (parsed.pathname === '/v1/client/environment-link-challenges') {
        linkChallengeCount += 1;
        if (linkChallengeCount === 1) {
          releaseChallengeA();
          await challengeAGate;
        }
        return new Response(JSON.stringify({ challenge: `chal_${linkChallengeCount}`, expiresAt: new Date(Date.now() + 60_000).toISOString() }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (parsed.pathname === '/v1/client/environments/link') {
        return new Response(JSON.stringify({
          environmentId: 'env_race',
          cloudUserId: 'user_pass4',
          environmentToken: 'env_tok_race',
          relayHostname: 'relay-race.papilot.app',
          tunnelToken: 'cf_tok_race',
          managedTunnel: true,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname.endsWith('/revoke') || (init?.method || 'GET').toUpperCase() === 'DELETE') {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`Unexpected link race fetch: ${url}`);
    },
  });

  // --- 2. Sync mock with monotonic version + clearGeneration + transactional ActivitySync 409 ---
  let cloudVersion = 0;
  let cloudClearGeneration = 0;
  let cloudPayload: Record<string, unknown> | null = null;
  let cloudUpdatedByDevice: string | null = null;
  const cloudActivity: Array<{
    seq: number;
    key: string;
    at: number;
    kind: string;
    projectId: string | null;
    projectName: string | null;
    taskId: string | null;
    agent: string | null;
    model: string | null;
    undoneAt: number | null;
    data: Record<string, unknown>;
  }> = [];
  let onBeforePut: (() => void) | null = null;
  let onBeforeActivityPost: (() => void) | null = null;

  const mockSyncFetcher: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method || 'GET').toUpperCase();
    if (parsed.pathname === '/v1/client/settings-sync') {
      if (method === 'GET') {
        return new Response(JSON.stringify({
          version: cloudVersion,
          clearGeneration: cloudClearGeneration,
          payload: cloudPayload,
          updatedAt: cloudPayload ? new Date().toISOString() : null,
          updatedByDevice: cloudUpdatedByDevice,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (method === 'PUT' || method === 'POST') {
        if (onBeforePut) {
          const hook = onBeforePut;
          onBeforePut = null;
          hook();
        }
        const body = JSON.parse(String(init?.body || '{}')) as { expectedVersion?: number; payload: Record<string, unknown>; updatedByDevice?: string };
        const expected = body.expectedVersion;
        const allowed = expected === undefined || expected === cloudVersion || (!cloudPayload && expected === 0);
        if (!allowed) {
          return new Response(JSON.stringify({
            version: cloudVersion,
            clearGeneration: cloudClearGeneration,
            payload: cloudPayload,
            updatedAt: cloudPayload ? new Date().toISOString() : null,
            updatedByDevice: cloudUpdatedByDevice,
          }), { status: 409, headers: { 'content-type': 'application/json' } });
        }
        cloudVersion += 1;
        cloudPayload = body.payload;
        cloudUpdatedByDevice = body.updatedByDevice ?? null;
        return new Response(JSON.stringify({
          version: cloudVersion,
          clearGeneration: cloudClearGeneration,
          payload: cloudPayload,
          updatedAt: new Date().toISOString(),
          updatedByDevice: cloudUpdatedByDevice,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (method === 'DELETE') {
        cloudVersion += 1;
        cloudClearGeneration += 1;
        cloudPayload = null;
        cloudUpdatedByDevice = null;
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    }
    if (parsed.pathname === '/v1/client/activity-sync') {
      if (method === 'GET') {
        const afterSeq = Number(parsed.searchParams.get('afterSeq') || '0');
        const events = cloudActivity.filter(e => e.seq > afterSeq);
        const nextSeq = events.length > 0 ? events.at(-1)!.seq : afterSeq;
        return new Response(JSON.stringify({ events, nextSeq, totalCount: cloudActivity.length, hasMore: false }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'POST') {
        if (onBeforeActivityPost) {
          const hook = onBeforeActivityPost;
          onBeforeActivityPost = null;
          hook();
        }
        const body = JSON.parse(String(init?.body || '{}')) as {
          expectedClearGeneration?: number;
          events: Array<Omit<(typeof cloudActivity)[number], 'seq'>>;
        };
        if (
          body.expectedClearGeneration !== undefined &&
          (cloudPayload === null || body.expectedClearGeneration !== cloudClearGeneration)
        ) {
          return new Response(JSON.stringify({
            message: 'Cloud activity was cleared on another device.',
            clearGeneration: cloudClearGeneration,
          }), { status: 409, headers: { 'content-type': 'application/json' } });
        }
        for (const ev of body.events) {
          cloudActivity.push({ ...ev, seq: cloudActivity.length + 1 });
        }
        return new Response(JSON.stringify({ accepted: body.events.length, latestSeq: cloudActivity.length }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'DELETE') {
        cloudActivity.length = 0;
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    }
    throw new Error(`Unexpected sync fetch: ${method} ${url}`);
  };

  const makeSyncConnect = (d: string, label: string, port: number) => new ConnectService({
    dataDir: d,
    version: '0.16.0',
    label,
    config: { enabled: true, clerkPublishableKey: 'pk_test_p4', clerkJwtTemplate: 'papilot-relay', clerkFrontendApiUrl: '', clerkOAuthClientId: '', relayUrl, hostedAppUrl: '' },
    getLocalOrigin: () => `http://127.0.0.1:${port}`,
    tunnel: new FakeTunnelSupervisor(),
    fetcher: mockSyncFetcher,
  });

  // --- 3. Proxy mock for Pass 4 P2 #8 (incomplete remote HTTP 200 /api/state -> structured 502 recovery) ---
  let remoteStatePayload: unknown = { csrf: 'remote_only_csrf' };
  const proxyConnect = new ConnectService({
    dataDir: dirProxy,
    version: '0.16.0',
    label: 'Local Host',
    config: { enabled: true, clerkPublishableKey: 'pk_test_p4', clerkJwtTemplate: 'papilot-relay', clerkFrontendApiUrl: '', clerkOAuthClientId: '', relayUrl, hostedAppUrl: '' },
    getLocalOrigin: () => 'http://127.0.0.1:7353',
    tunnel: new FakeTunnelSupervisor(),
    fetcher: async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(url);
      if (parsed.pathname === '/v1/environments') {
        return new Response(JSON.stringify({
          environments: [{
            environmentId: 'env_incomplete',
            label: 'Remote Box',
            linkedAt: new Date().toISOString(),
            endpoint: {
              httpBaseUrl: 'https://relay-incomplete.papilot.app',
              wsBaseUrl: 'wss://relay-incomplete.papilot.app',
              providerKind: 'cloudflare_tunnel',
            },
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname === '/v1/client/dpop-token') {
        return new Response(JSON.stringify({
          access_token: 'relay_dpop_incomplete',
          token_type: 'DPoP',
          expires_in: 300,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname === '/v1/environments/env_incomplete/connect') {
        return new Response(JSON.stringify({
          credential: 'cred_incomplete',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.hostname === 'relay-incomplete.papilot.app' && parsed.pathname === '/oauth/token') {
        return new Response(JSON.stringify({
          access_token: 'remote_dpop_access_incomplete',
          token_type: 'DPoP',
          expires_in: 3600,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.hostname === 'relay-incomplete.papilot.app' && parsed.pathname === '/api/state') {
        return new Response(JSON.stringify(remoteStatePayload), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`Unexpected proxy fetch: ${url}`);
    },
  });

  const connectA = makeSyncConnect(dirA, 'Device A', 7351);
  const connectB = makeSyncConnect(dirB, 'Device B', 7352);
  const appA = await buildApp({ store: runtimeA.store, workspace: runtimeA.workspace, manuscripts: runtimeA.manuscripts, changes: runtimeA.changes, serialGit: gitQueue(), dist: path.join(dirA, 'dist'), version: '0.16.0', connect: connectA, csrf, listener: { kind: 'local', port: 7351, publicOrigin: '', owner: '' } });
  const appB = await buildApp({ store: runtimeB.store, workspace: runtimeB.workspace, manuscripts: runtimeB.manuscripts, changes: runtimeB.changes, serialGit: gitQueue(), dist: path.join(dirB, 'dist'), version: '0.16.0', connect: connectB, csrf, listener: { kind: 'local', port: 7352, publicOrigin: '', owner: '' } });
  const appProxy = await buildApp({ store: runtimeProxy.store, workspace: runtimeProxy.workspace, manuscripts: runtimeProxy.manuscripts, changes: runtimeProxy.changes, serialGit: gitQueue(), dist: path.join(dirProxy, 'dist'), version: '0.16.0', connect: proxyConnect, csrf, listener: { kind: 'local', port: 7353, publicOrigin: '', owner: '' } });
  connectA.bindSettingsSources({ store: runtimeA.store, getMemory: () => memoryA, skillLibrary: skillsA });
  connectB.bindSettingsSources({ store: runtimeB.store, getMemory: () => memoryB, skillLibrary: skillsB });

  try {
    // --- Verify P1 #1: Queued Link B is cancelled by unlink() ---
    const linkA = linkConnect.linkWithClerkToken({ clerkToken: token });
    await challengeAStarted;
    const linkB = linkConnect.linkWithClerkToken({ clerkToken: token });
    const unlinkPromise = linkConnect.unlink();
    unblockChallengeA();
    const [, , unlinkStatus] = await Promise.all([linkA, linkB, unlinkPromise]);
    assert.equal(unlinkStatus.linked, false, 'unlink() must win over both in-flight Link A and queued Link B');
    assert.equal(linkConnect.status().linked, false, 'Queued Link B must never persist a link after unlink()');
    assert.equal(linkChallengeCount, 1, 'Queued Link B must abort before issuing a Relay challenge');
    assert.equal(linkTunnel.status().state, 'disabled', 'Tunnel must never start after unlink()');

    // --- Verify P2 #6: Initial-merge 409 retry does NOT duplicate personal memory ---
    fs.writeFileSync(path.join(memDirA, 'memory.md'), 'cloud', 'utf8');
    await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7351', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'auto', strategy: 'merge', activate: true, clientSettings: { 'papilot:theme': 'dark' } },
    });
    fs.writeFileSync(path.join(memDirB, 'memory.md'), 'local', 'utf8');
    onBeforePut = () => {
      // Unrelated cloud edit bumps version while Device B's first initial-merge PUT is in flight!
      cloudVersion += 1;
      cloudPayload = {
        ...(cloudPayload ?? {}),
        preferences: { client: { 'papilot:theme': 'dark', 'papilot:language': 'ja' }, server: {} },
      };
    };
    const mergeRetryB = await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7352', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'auto', strategy: 'merge', activate: true, clientSettings: { 'papilot:theme': 'light' } },
    });
    assert.equal(mergeRetryB.statusCode, 200, mergeRetryB.body);
    assert.equal(fs.readFileSync(path.join(memDirB, 'memory.md'), 'utf8'), 'cloud\n\nlocal', '409 retry must merge initial memory once without duplicating cloud text');
    assert.equal((cloudPayload as { memory?: string } | null)?.memory, 'cloud\n\nlocal');

    // --- Verify P1 #3: Concurrent activity upload gets 409 on stale clearGeneration and disables sync ---
    await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7351', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'pull', clientSettings: { 'papilot:theme': 'dark', 'papilot:language': 'ja' } },
    });
    runtimeB.store.recordActivity({
      key: 'task:concurrent-clear-1',
      at: Date.now(),
      kind: 'task_started',
      projectId: 'p1',
      data: { projectName: 'Paper 1' },
    });
    // Simulate Device A clearing cloud settings + activity right AFTER Device B's GET and BEFORE Device B's activity POST!
    onBeforeActivityPost = () => {
      cloudVersion += 1;
      cloudClearGeneration += 1;
      cloudPayload = null;
      cloudActivity.length = 0;
    };
    const activityRaceB = await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7352', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'push', clientSettings: { 'papilot:theme': 'dark', 'papilot:language': 'ja' } },
    });
    assert.equal(activityRaceB.statusCode, 200, activityRaceB.body);
    assert.equal(activityRaceB.json().action, 'noop');
    assert.equal(activityRaceB.json().state.enabled, false, 'Activity 409 on stale clearGeneration must disable sync locally');
    assert.equal(cloudActivity.length, 0, 'Cleared cloud activity must NOT be repopulated by stale peer');
    assert.equal(cloudPayload, null, 'Cleared cloud settings must remain cleared');

    // Fresh explicit activation after clear pushes settings first and succeeds with the new clearGeneration.
    const freshActivateA = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7351', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'auto', strategy: 'merge', activate: true, clientSettings: { 'papilot:theme': 'dark' } },
    });
    assert.equal(freshActivateA.statusCode, 200, freshActivateA.body);
    assert.equal(freshActivateA.json().state.enabled, true);
    assert.ok(cloudPayload !== null);

    // --- Verify P1 #4 & P1 #5: Oversized incoming 65 skills + rejected 9 quick notes on "Use cloud" ---
    const sixtyFiveSkills: Record<string, string> = {};
    for (let i = 0; i < 65; i += 1) {
      sixtyFiveSkills[`cloud-skill-${i}`] = `---\nname: Cloud Skill ${i}\ndescription: Desc ${i}.\n---\nBody ${i}.`;
    }
    const nineCloudNotes = Array.from({ length: 9 }, (_, i) => ({ id: `cn-${i}`, label: `CN${i}`, instruction: `Do CN${i}` }));
    const twoLocalNotes = Array.from({ length: 2 }, (_, i) => ({ id: `ln-${i}`, label: `LN${i}`, instruction: `Do LN${i}` }));
    cloudVersion += 1;
    cloudPayload = {
      schemaVersion: 1,
      preferences: { client: { 'papilot:theme': 'dark' }, server: {} },
      shortcuts: { client: {} },
      quickNotes: nineCloudNotes,
      memory: 'clean cloud',
      skills: sixtyFiveSkills,
    };
    skillsB.save('user', 'local-keep-me', '---\nname: Keep Local\ndescription: Keep.\n---\nLocal body.', undefined);
    runtimeB.store.savePreference('quick-notes', twoLocalNotes);
    await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/config',
      headers: { host: '127.0.0.1:7352', 'x-papilot-token': csrf },
      payload: { scopes: { statistics: false } },
    });

    // First-time "Use cloud" (replace-local) must reject both 65 skills (NO truncation to 64, NO local skill deletion!)
    // and 9 quick notes (local 2 notes preserved!).
    const useCloudB = await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7352', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'auto', strategy: 'replace-local', activate: true, clientSettings: { 'papilot:theme': 'light' } },
    });
    assert.equal(useCloudB.statusCode, 200, useCloudB.body);
    assert.ok(String(useCloudB.json().state.lastError || '').includes('Personal skills exceed the sync count limit.'), useCloudB.body);
    assert.ok(String(useCloudB.json().state.lastError || '').includes('Quick notes exceed the sync limit.'), useCloudB.body);
    assert.ok(skillsB.read('user', 'local-keep-me').content.includes('Local body.'), 'Rejected 65-skill replace-local must NOT delete local skills');
    assert.equal(skillsB.list().skills.filter(s => s.source === 'user').length, 1, 'Rejected 65-skill replace-local must NOT write truncated 64 skills');
    assert.deepEqual(runtimeB.store.preference('quick-notes'), twoLocalNotes);

    // Next background pull MUST keep both warnings, preserve both local and cloud collections, and NOT schedule an overwrite push!
    const followUpPullB = await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7352', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'pull', clientSettings: { 'papilot:theme': 'dark' } },
    });
    assert.equal(followUpPullB.statusCode, 200, followUpPullB.body);
    assert.equal(followUpPullB.json().hasPendingLocalChanges, false, 'Rejected first-time quickNotes/skills must NOT schedule a push overwriting cloud');
    assert.ok(String(followUpPullB.json().state.lastError || '').includes('Quick notes exceed the sync limit.'), followUpPullB.body);
    assert.ok(String(followUpPullB.json().state.lastError || '').includes('Personal skills exceed the sync count limit.'), followUpPullB.body);

    // An unrelated preference push MUST preserve all 65 cloud skills AND all 9 cloud quick notes untouched!
    const unrelatedPushB = await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7352', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'push', clientSettings: { 'papilot:theme': 'light' } },
    });
    assert.equal(unrelatedPushB.statusCode, 200, unrelatedPushB.body);
    const afterPushCloud = cloudPayload as {
      skills?: Record<string, string>;
      quickNotes?: unknown[];
      preferences?: { client?: Record<string, string> };
    };
    assert.equal(afterPushCloud.preferences?.client?.['papilot:theme'], 'light');
    assert.equal(Object.keys(afterPushCloud.skills ?? {}).length, 65, 'Unrelated push must preserve all 65 original cloud skills without truncation');
    assert.equal((afterPushCloud.quickNotes ?? []).length, 9, 'Unrelated push must preserve all 9 original cloud quick notes');

    // --- Verify P2 #8: Proxied incomplete HTTP 200 /api/state returns structured 502 recovery payload ---
    const switched = await appProxy.inject({
      method: 'POST',
      url: '/api/connect/remote/switch',
      headers: { host: '127.0.0.1:7353', 'x-papilot-token': csrf },
      payload: { environmentId: 'env_incomplete', clerkToken: token },
    });
    assert.equal(switched.statusCode, 200, switched.body);
    const setCookie = switched.headers['set-cookie'];
    const cookieHeader = Array.isArray(setCookie) ? setCookie.map(c => c.split(';')[0]).join('; ') : String(setCookie || '').split(';')[0];

    const badState1 = await appProxy.inject({
      method: 'GET',
      url: '/api/state',
      headers: { host: '127.0.0.1:7353', cookie: cookieHeader },
    });
    assert.equal(badState1.statusCode, 502, badState1.body);
    assert.equal(badState1.json().remoteEnvironmentOffline, true);
    assert.equal(badState1.json().activeRemote?.environmentId, 'env_incomplete');
    assert.equal(typeof badState1.json().csrf, 'string');
    assert.ok(badState1.json().csrf.length > 0);

    // Array `runtime` is also rejected with structured recovery payload.
    remoteStatePayload = { csrf: 'remote_only_csrf', projects: [], tasks: [], requests: [], runtime: [] };
    const badState2 = await appProxy.inject({
      method: 'GET',
      url: '/api/state',
      headers: { host: '127.0.0.1:7353', cookie: cookieHeader },
    });
    assert.equal(badState2.statusCode, 502, badState2.body);
    assert.equal(badState2.json().remoteEnvironmentOffline, true);
  } finally {
    await linkConnect.close();
    await connectA.close();
    await connectB.close();
    await proxyConnect.close();
    await appA.close();
    await appB.close();
    await appProxy.close();
    await runtimeA.workspace.close();
    await runtimeB.workspace.close();
    await runtimeProxy.workspace.close();
    runtimeA.store.close();
    runtimeB.store.close();
    runtimeProxy.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 5 regressions: clear-generation recreation boundary, atomic clear, intervening local edits, raw rejected scopes, pendingScopeInit retry dedup, discarded browser patch, persistent credential error surfacing, delayed state body revocation, and superseded Relay link cleanup', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-astra5-'));
  const dirA = path.join(dir, 'a');
  const dirB = path.join(dir, 'b');
  const dirC = path.join(dir, 'c');
  const dirLink = path.join(dir, 'link');
  const dirErr = path.join(dir, 'err');
  const dirProxy = path.join(dir, 'proxy');
  const memDirA = path.join(dirA, 'memory');
  const memDirB = path.join(dirB, 'memory');
  const memDirC = path.join(dirC, 'memory');
  const skillsDirA = path.join(dirA, 'skills');
  const skillsDirB = path.join(dirB, 'skills');
  const skillsDirC = path.join(dirC, 'skills');
  for (const d of [dirA, dirB, dirC, dirLink, dirErr, dirProxy, memDirA, memDirB, memDirC, skillsDirA, skillsDirB, skillsDirC]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const memoryA = new Memory({ user: memDirA });
  const memoryB = new Memory({ user: memDirB });
  const memoryC = new Memory({ user: memDirC });
  const skillsA = new SkillLibrary({ builtin: path.join(dirA, 'builtin'), user: skillsDirA });
  const skillsB = new SkillLibrary({ builtin: path.join(dirB, 'builtin'), user: skillsDirB });
  const skillsC = new SkillLibrary({ builtin: path.join(dirC, 'builtin'), user: skillsDirC });
  const runtimeA = await createRuntime(dirA);
  const runtimeB = await createRuntime(dirB);
  const runtimeC = await createRuntime(dirC);
  const runtimeErr = await createRuntime(dirErr);
  const runtimeProxy = await createRuntime(dirProxy);
  const relayUrl = 'https://relay.example.test';
  const csrf = 'csrf_astra5';
  const fakeJwt = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url')}.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.sig`;
  const token = fakeJwt('user_pass5');
  const relayKeys = generateKeyPairSync('ed25519');
  const relayPubPem = relayKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString();

  // --- Shared sync mock with atomic clear + clearGeneration enforcement ---
  let cloudVersion = 0;
  let cloudClearGen = 0;
  let cloudPayload: Record<string, unknown> | null = null;
  const cloudActivity: Array<{
    seq: number;
    key: string;
    at: number;
    kind: string;
    projectId: string | null;
    projectName: string | null;
    taskId: string | null;
    agent: string | null;
    model: string | null;
    undoneAt: number | null;
    data: Record<string, unknown>;
  }> = [];
  let activityDeleteCount = 0;
  let settingsDeleteCount = 0;
  let onBeforePut: (() => void) | null = null;

  const mockSyncFetcher: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method || 'GET').toUpperCase();
    if (parsed.pathname === '/v1/client/settings-sync') {
      if (method === 'GET') {
        return new Response(JSON.stringify({
          version: cloudVersion,
          clearGeneration: cloudClearGen,
          payload: cloudPayload,
          updatedAt: cloudPayload ? new Date().toISOString() : null,
          updatedByDevice: 'Device A',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (method === 'PUT' || method === 'POST') {
        if (onBeforePut) {
          const hook = onBeforePut;
          onBeforePut = null;
          hook();
        }
        const body = JSON.parse(String(init?.body || '{}')) as { expectedVersion?: number; payload: Record<string, unknown> };
        const allowed = body.expectedVersion === undefined || body.expectedVersion === cloudVersion || (!cloudPayload && body.expectedVersion === 0);
        if (!allowed) {
          return new Response(JSON.stringify({
            version: cloudVersion,
            clearGeneration: cloudClearGen,
            payload: cloudPayload,
            updatedAt: cloudPayload ? new Date().toISOString() : null,
            updatedByDevice: 'Device A',
          }), { status: 409, headers: { 'content-type': 'application/json' } });
        }
        cloudVersion += 1;
        cloudPayload = body.payload;
        return new Response(JSON.stringify({
          version: cloudVersion,
          clearGeneration: cloudClearGen,
          payload: cloudPayload,
          updatedAt: new Date().toISOString(),
          updatedByDevice: 'Device',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (method === 'DELETE') {
        settingsDeleteCount += 1;
        cloudVersion += 1;
        cloudClearGen += 1;
        cloudPayload = null;
        cloudActivity.length = 0;
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    }
    if (parsed.pathname === '/v1/client/activity-sync') {
      if (method === 'GET') {
        const afterSeq = Number(parsed.searchParams.get('afterSeq') || '0');
        const events = cloudActivity.filter(e => e.seq > afterSeq);
        const nextSeq = events.length > 0 ? events.at(-1)!.seq : afterSeq;
        return new Response(JSON.stringify({ events, nextSeq, totalCount: cloudActivity.length, hasMore: false }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'POST') {
        const body = JSON.parse(String(init?.body || '{}')) as {
          expectedClearGeneration?: number;
          events: Array<Omit<(typeof cloudActivity)[number], 'seq'>>;
        };
        const expected = body.expectedClearGeneration ?? 0;
        if (cloudPayload === null || expected !== cloudClearGen) {
          return new Response(JSON.stringify({ message: 'Cleared', clearGeneration: cloudClearGen }), {
            status: 409,
            headers: { 'content-type': 'application/json' },
          });
        }
        for (const ev of body.events) {
          cloudActivity.push({ ...ev, seq: cloudActivity.length + 1 });
        }
        return new Response(JSON.stringify({ accepted: body.events.length, latestSeq: cloudActivity.length }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'DELETE') {
        activityDeleteCount += 1;
        cloudActivity.length = 0;
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    }
    throw new Error(`Unexpected Pass 5 sync fetch: ${method} ${url}`);
  };

  const makeSyncConnect = (d: string, label: string, port: number) => new ConnectService({
    dataDir: d,
    version: '0.16.0',
    label,
    config: { enabled: true, clerkPublishableKey: 'pk_test_p5', clerkJwtTemplate: 'papilot-relay', clerkFrontendApiUrl: '', clerkOAuthClientId: '', relayUrl, hostedAppUrl: '' },
    getLocalOrigin: () => `http://127.0.0.1:${port}`,
    tunnel: new FakeTunnelSupervisor(),
    fetcher: mockSyncFetcher,
  });

  // --- Superseded POST /v1/client/environment-links Relay cleanup (P2 #10) ---
  let linkPostStartedResolve!: () => void;
  const linkPostStarted = new Promise<void>(resolve => { linkPostStartedResolve = resolve; });
  let unblockLinkPost!: () => void;
  const linkPostGate = new Promise<void>(resolve => { unblockLinkPost = resolve; });
  const deletedEnvIds: string[] = [];
  const linkConnect = new ConnectService({
    dataDir: dirLink,
    version: '0.16.0',
    label: 'Orphan Race Mac',
    config: { enabled: true, clerkPublishableKey: 'pk_test_p5', clerkJwtTemplate: 'papilot-relay', clerkFrontendApiUrl: '', clerkOAuthClientId: '', relayUrl, hostedAppUrl: '' },
    getLocalOrigin: () => 'http://127.0.0.1:7360',
    tunnel: new FakeTunnelSupervisor(),
    fetcher: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(url);
      const method = (init?.method || 'GET').toUpperCase();
      if (parsed.pathname === '/v1/client/environment-link-challenges') {
        return new Response(JSON.stringify({ challenge: 'chal_p5', expiresAt: new Date(Date.now() + 60_000).toISOString() }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (parsed.pathname === '/v1/client/environment-links' && method === 'POST') {
        linkPostStartedResolve();
        await linkPostGate;
        return new Response(JSON.stringify({
          ok: true,
          cloudUserId: 'user_pass5',
          environmentId: linkConnect.identity.environmentId,
          endpoint: { httpBaseUrl: 'https://relay-orphan.papilot.app', wsBaseUrl: 'wss://relay-orphan.papilot.app', providerKind: 'cloudflare_tunnel' },
          endpointRuntime: null,
          relayIssuer: relayUrl,
          environmentCredential: 'env_cred_orphan',
          cloudMintPublicKey: relayPubPem,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname.startsWith('/v1/client/environment-links/') && method === 'DELETE') {
        deletedEnvIds.push(decodeURIComponent(parsed.pathname.split('/').pop() || ''));
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`Unexpected link cleanup fetch: ${method} ${url}`);
    },
  });

  // --- Delayed /api/state body aborted on clearAll() (P2 #9) ---
  let stateHeadersSentResolve!: () => void;
  const stateHeadersSent = new Promise<void>(resolve => { stateHeadersSentResolve = resolve; });
  let releaseDelayedStateBody!: () => void;
  const delayedStateBodyGate = new Promise<void>(resolve => { releaseDelayedStateBody = resolve; });
  const proxyConnect = new ConnectService({
    dataDir: dirProxy,
    version: '0.16.0',
    label: 'Local Host',
    config: { enabled: true, clerkPublishableKey: 'pk_test_p5', clerkJwtTemplate: 'papilot-relay', clerkFrontendApiUrl: '', clerkOAuthClientId: '', relayUrl, hostedAppUrl: '' },
    getLocalOrigin: () => 'http://127.0.0.1:7365',
    tunnel: new FakeTunnelSupervisor(),
    fetcher: async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(url);
      if (parsed.pathname === '/v1/environments') {
        return new Response(JSON.stringify({
          environments: [{
            environmentId: 'env_slow_body',
            label: 'Slow Remote',
            linkedAt: new Date().toISOString(),
            endpoint: { httpBaseUrl: 'https://relay-slow.papilot.app', wsBaseUrl: 'wss://relay-slow.papilot.app', providerKind: 'cloudflare_tunnel' },
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname === '/v1/client/dpop-token') {
        return new Response(JSON.stringify({ access_token: 'relay_dpop_slow', token_type: 'DPoP', expires_in: 300 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (parsed.pathname === '/v1/environments/env_slow_body/connect') {
        return new Response(JSON.stringify({ credential: 'cred_slow' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.hostname === 'relay-slow.papilot.app' && parsed.pathname === '/oauth/token') {
        return new Response(JSON.stringify({ access_token: 'remote_slow_tok', token_type: 'DPoP', expires_in: 3600 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (parsed.hostname === 'relay-slow.papilot.app' && parsed.pathname === '/api/state') {
        const stream = new ReadableStream({
          async start(controller) {
            stateHeadersSentResolve();
            await delayedStateBodyGate;
            controller.enqueue(new TextEncoder().encode(JSON.stringify({
              csrf: 'stale_remote_csrf',
              projects: [],
              tasks: [],
              requests: [],
              runtime: { version: '0.16.0' },
            })));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`Unexpected slow proxy fetch: ${url}`);
    },
  });

  const errConnect = new ConnectService({
    dataDir: dirErr,
    version: '0.16.0',
    label: 'Err Box',
    config: { enabled: true, clerkPublishableKey: 'pk_test_p5', clerkJwtTemplate: 'papilot-relay', clerkFrontendApiUrl: '', clerkOAuthClientId: '', relayUrl, hostedAppUrl: '' },
    getLocalOrigin: () => 'http://127.0.0.1:7364',
    tunnel: new FakeTunnelSupervisor(),
    fetcher: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
  });

  const connectA = makeSyncConnect(dirA, 'Device A', 7361);
  const connectB = makeSyncConnect(dirB, 'Device B', 7362);
  const connectC = makeSyncConnect(dirC, 'Device C', 7363);
  const appA = await buildApp({ store: runtimeA.store, workspace: runtimeA.workspace, manuscripts: runtimeA.manuscripts, changes: runtimeA.changes, serialGit: gitQueue(), dist: path.join(dirA, 'dist'), version: '0.16.0', connect: connectA, csrf, listener: { kind: 'local', port: 7361, publicOrigin: '', owner: '' } });
  const appB = await buildApp({ store: runtimeB.store, workspace: runtimeB.workspace, manuscripts: runtimeB.manuscripts, changes: runtimeB.changes, serialGit: gitQueue(), dist: path.join(dirB, 'dist'), version: '0.16.0', connect: connectB, csrf, listener: { kind: 'local', port: 7362, publicOrigin: '', owner: '' } });
  const appC = await buildApp({ store: runtimeC.store, workspace: runtimeC.workspace, manuscripts: runtimeC.manuscripts, changes: runtimeC.changes, serialGit: gitQueue(), dist: path.join(dirC, 'dist'), version: '0.16.0', connect: connectC, csrf, listener: { kind: 'local', port: 7363, publicOrigin: '', owner: '' } });
  const appErr = await buildApp({ store: runtimeErr.store, workspace: runtimeErr.workspace, manuscripts: runtimeErr.manuscripts, changes: runtimeErr.changes, serialGit: gitQueue(), dist: path.join(dirErr, 'dist'), version: '0.16.0', connect: errConnect, csrf, listener: { kind: 'local', port: 7364, publicOrigin: '', owner: '' } });
  const appProxy = await buildApp({ store: runtimeProxy.store, workspace: runtimeProxy.workspace, manuscripts: runtimeProxy.manuscripts, changes: runtimeProxy.changes, serialGit: gitQueue(), dist: path.join(dirProxy, 'dist'), version: '0.16.0', connect: proxyConnect, csrf, listener: { kind: 'local', port: 7365, publicOrigin: '', owner: '' } });
  connectA.bindSettingsSources({ store: runtimeA.store, getMemory: () => memoryA, skillLibrary: skillsA });
  connectB.bindSettingsSources({ store: runtimeB.store, getMemory: () => memoryB, skillLibrary: skillsB });
  connectC.bindSettingsSources({ store: runtimeC.store, getMemory: () => memoryC, skillLibrary: skillsC });

  try {
    // --- 1. P1 #1 & P1 #2: Clear followed by recreation STILL triggers sync boundary on stale peer + single atomic DELETE ---
    fs.writeFileSync(path.join(memDirA, 'memory.md'), 'initial A', 'utf8');
    await appA.inject({ method: 'POST', url: '/api/connect/sync/now', headers: { host: '127.0.0.1:7361', 'x-papilot-token': csrf }, payload: { clerkToken: token, mode: 'auto', strategy: 'merge', activate: true, clientSettings: { 'papilot:theme': 'dark' } } });
    await appB.inject({ method: 'POST', url: '/api/connect/sync/now', headers: { host: '127.0.0.1:7362', 'x-papilot-token': csrf }, payload: { clerkToken: token, mode: 'auto', strategy: 'merge', activate: true, clientSettings: { 'papilot:theme': 'dark' } } });
    // Device B edits locally & records unsynced local activity while offline.
    fs.writeFileSync(path.join(memDirB, 'memory.md'), 'stale pre-clear B', 'utf8');
    runtimeB.store.recordActivity({ key: 'task:stale-b-1', at: Date.now(), kind: 'task_started', projectId: 'p1', data: { projectName: 'Old Paper' } });
    // Device A clears cloud (SINGLE atomic DELETE — no separate /activity-sync DELETE!) and recreates fresh settings at clearGen=1!
    const clearRes = await appA.inject({ method: 'POST', url: '/api/connect/sync/clear', headers: { host: '127.0.0.1:7361', 'x-papilot-token': csrf }, payload: { clerkToken: token } });
    assert.equal(clearRes.statusCode, 200);
    assert.equal(settingsDeleteCount, 1, 'clearCloud must issue one atomic settings-sync DELETE');
    assert.equal(activityDeleteCount, 0, 'clearCloud must NOT issue a separate non-atomic activity-sync DELETE');
    fs.writeFileSync(path.join(memDirA, 'memory.md'), 'fresh post-clear A', 'utf8');
    await appA.inject({ method: 'POST', url: '/api/connect/sync/now', headers: { host: '127.0.0.1:7361', 'x-papilot-token': csrf }, payload: { clerkToken: token, mode: 'auto', strategy: 'merge', activate: true, clientSettings: { 'papilot:theme': 'light' } } });
    assert.equal(cloudClearGen, 1);
    assert.equal(cloudVersion, 3);
    // Stale Device B (still at version 1, clearGeneration 0) tries to push -> MUST disable sync without uploading old memory or activity!
    const stalePushB = await appB.inject({ method: 'POST', url: '/api/connect/sync/now', headers: { host: '127.0.0.1:7362', 'x-papilot-token': csrf }, payload: { clerkToken: token, mode: 'push', clientSettings: { 'papilot:theme': 'dark' } } });
    assert.equal(stalePushB.statusCode, 200, stalePushB.body);
    assert.equal(stalePushB.json().action, 'noop');
    assert.equal(stalePushB.json().state.enabled, false, 'Stale peer must disable sync when clearGeneration advanced even after recreation');
    assert.equal((cloudPayload as { memory?: string } | null)?.memory, 'fresh post-clear A');
    assert.equal(cloudActivity.length, 0, 'Stale peer must NOT upload pre-clear activity after recreation');

    // --- 2. P1 #3 & P2 #7: Initial merge 409 retry preserves intervening local edit AND discards superseded Attempt 1 browser patch ---
    fs.writeFileSync(path.join(memDirA, 'memory.md'), 'cloud', 'utf8');
    await appA.inject({ method: 'POST', url: '/api/connect/sync/now', headers: { host: '127.0.0.1:7361', 'x-papilot-token': csrf }, payload: { clerkToken: token, mode: 'push', clientSettings: { 'papilot:theme': 'dark' } } });
    fs.writeFileSync(path.join(memDirC, 'memory.md'), 'local', 'utf8');
    onBeforePut = () => {
      // Intervening local edit while Attempt 1 PUT is in flight + remote changes memory to `new-cloud` AND theme back to `light`!
      fs.writeFileSync(path.join(memDirC, 'memory.md'), 'intervening edit', 'utf8');
      cloudVersion += 1;
      cloudPayload = {
        schemaVersion: 1,
        preferences: { client: { 'papilot:theme': 'light' }, server: {} },
        shortcuts: { client: {} },
        memory: 'new-cloud',
        skills: {},
      };
    };
    const mergeInterveningC = await appC.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7363', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'auto', strategy: 'merge', activate: true, clientSettings: { 'papilot:theme': 'light' } },
    });
    assert.equal(mergeInterveningC.statusCode, 200, mergeInterveningC.body);
    assert.equal(fs.readFileSync(path.join(memDirC, 'memory.md'), 'utf8'), 'new-cloud\n\nintervening edit', 'Intervening local edit during Attempt 1 PUT must survive 409 retry');
    assert.equal((cloudPayload as { memory?: string } | null)?.memory, 'new-cloud\n\nintervening edit');
    assert.equal(mergeInterveningC.json().appliedClientSettings, null, 'Superseded Attempt 1 browser patch (dark) must be discarded when Attempt 2 matches light');

    // --- 3. P2 #6: pendingScopeInit=['memory'] 409 retry does NOT duplicate memory ---
    await appC.inject({ method: 'POST', url: '/api/connect/sync/config', headers: { host: '127.0.0.1:7363', 'x-papilot-token': csrf }, payload: { scopes: { memory: false } } });
    fs.writeFileSync(path.join(memDirA, 'memory.md'), 'cloud-re', 'utf8');
    await appA.inject({ method: 'POST', url: '/api/connect/sync/now', headers: { host: '127.0.0.1:7361', 'x-papilot-token': csrf }, payload: { clerkToken: token, mode: 'push', clientSettings: { 'papilot:theme': 'light' } } });
    fs.writeFileSync(path.join(memDirC, 'memory.md'), 'local-re', 'utf8');
    await appC.inject({ method: 'POST', url: '/api/connect/sync/config', headers: { host: '127.0.0.1:7363', 'x-papilot-token': csrf }, payload: { scopes: { memory: true } } });
    onBeforePut = () => {
      cloudVersion += 1;
      cloudPayload = {
        ...(cloudPayload ?? {}),
        preferences: { client: { 'papilot:theme': 'light', 'papilot:language': 'ja' }, server: {} },
      };
    };
    const reenable409C = await appC.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7363', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'auto', clientSettings: { 'papilot:theme': 'light' } },
    });
    assert.equal(reenable409C.statusCode, 200, reenable409C.body);
    assert.equal(fs.readFileSync(path.join(memDirC, 'memory.md'), 'utf8'), 'cloud-re\n\nlocal-re', 'pendingScopeInit 409 retry must merge memory ONCE without duplication');
    assert.equal((cloudPayload as { memory?: string } | null)?.memory, 'cloud-re\n\nlocal-re');

    // --- 4. P1 #4: Rejected raw cloud collections (33 notes, empty [], invalid skill entry, >128KiB memory) preserved without destructive replacement ---
    const thirtyThreeNotes = Array.from({ length: 33 }, (_, i) => ({ id: `n33-${i}`, label: `N${i}`, instruction: `Do ${i}` }));
    const hugeCloudMem = 'M'.repeat(130 * 1024);
    const badCloudSkills = { 'bad-skill': 'abc\0def' };
    cloudVersion += 1;
    cloudPayload = {
      schemaVersion: 1,
      preferences: { client: { 'papilot:theme': 'dark' }, server: {} },
      shortcuts: { client: {} },
      quickNotes: thirtyThreeNotes,
      memory: hugeCloudMem,
      skills: badCloudSkills,
    };
    const oneLocalNote = [{ id: 'local-1', label: 'Local 1', instruction: 'Keep local 1' }];
    runtimeB.store.savePreference('quick-notes', oneLocalNote);
    fs.writeFileSync(path.join(memDirB, 'memory.md'), 'small local mem', 'utf8');
    skillsB.save('user', 'keep-valid-local', '---\nname: Keep Valid\ndescription: Must survive.\n---\nKeep.', undefined);
    await appB.inject({ method: 'POST', url: '/api/connect/sync/config', headers: { host: '127.0.0.1:7362', 'x-papilot-token': csrf }, payload: { scopes: { statistics: false } } });
    const useCloudRejected = await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7362', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'auto', strategy: 'replace-local', activate: true, clientSettings: { 'papilot:theme': 'light' } },
    });
    assert.equal(useCloudRejected.statusCode, 200, useCloudRejected.body);
    const errText = String(useCloudRejected.json().state.lastError || '');
    assert.ok(errText.includes('Quick notes exceed the sync limit.'), errText);
    assert.ok(errText.includes('Personal memory exceeds the sync size limit.'), errText);
    assert.ok(errText.includes('Could not read all personal skills for sync.'), errText);
    assert.ok(skillsB.read('user', 'keep-valid-local').content.includes('Keep.'), 'Invalid cloud skills map must NEVER delete valid local skills');
    assert.deepEqual(runtimeB.store.preference('quick-notes'), oneLocalNote);
    assert.equal(fs.readFileSync(path.join(memDirB, 'memory.md'), 'utf8'), 'small local mem');
    // Follow-up pull reports hasPendingLocalChanges: false and unrelated push preserves ALL 3 rejected raw cloud values!
    const pullAfterRejected = await appB.inject({ method: 'POST', url: '/api/connect/sync/now', headers: { host: '127.0.0.1:7362', 'x-papilot-token': csrf }, payload: { clerkToken: token, mode: 'pull', clientSettings: { 'papilot:theme': 'dark' } } });
    assert.equal(pullAfterRejected.json().hasPendingLocalChanges, false);
    await appB.inject({ method: 'POST', url: '/api/connect/sync/now', headers: { host: '127.0.0.1:7362', 'x-papilot-token': csrf }, payload: { clerkToken: token, mode: 'push', clientSettings: { 'papilot:theme': 'light' } } });
    const rawCloudAfter = cloudPayload as { quickNotes?: unknown[]; memory?: string; skills?: Record<string, string> };
    assert.equal((rawCloudAfter.quickNotes ?? []).length, 33, '33 cloud quick notes must survive unrelated push');
    assert.equal(rawCloudAfter.memory, hugeCloudMem, 'Oversized cloud memory must survive unrelated push');
    assert.deepEqual(rawCloudAfter.skills, badCloudSkills, 'Invalid cloud skills map must survive unrelated push');
    // Empty array `quickNotes: []` is also rejected and NOT treated as absent on follow-up pull/push!
    cloudVersion += 1;
    cloudPayload = { ...rawCloudAfter, quickNotes: [] };
    const pullEmptyArr = await appB.inject({ method: 'POST', url: '/api/connect/sync/now', headers: { host: '127.0.0.1:7362', 'x-papilot-token': csrf }, payload: { clerkToken: token, mode: 'pull', clientSettings: { 'papilot:theme': 'light' } } });
    assert.equal(pullEmptyArr.json().hasPendingLocalChanges, false, 'Empty quickNotes array must be rejected, not treated as absent');
    assert.ok(String(pullEmptyArr.json().state.lastError || '').includes('Quick notes exceed the sync limit.'));

    // --- 5. P1 #5: Persistent credential file deletion error surfaces HTTP 500 while revoking in-memory access ---
    const connectDirErr = path.join(dirErr, 'connect');
    fs.mkdirSync(connectDirErr, { recursive: true });
    // Create a non-empty directory at link.json so fs.rmSync(link.json, { force: true }) throws EISDIR/ENOTEMPTY!
    const stuckLinkDir = path.join(connectDirErr, 'link.json');
    fs.mkdirSync(stuckLinkDir, { recursive: true });
    fs.writeFileSync(path.join(stuckLinkDir, 'blocker'), 'x', 'utf8');
    const unlinkFailRes = await appErr.inject({
      method: 'POST',
      url: '/api/connect/unlink',
      headers: { host: '127.0.0.1:7364', 'x-papilot-token': csrf },
      payload: {},
    });
    assert.equal(unlinkFailRes.statusCode, 500, 'unlink must surface persistent credential deletion failure instead of silent 200');
    assert.equal(errConnect.status().linked, false, 'In-memory link state must still be cleared immediately');
    fs.rmSync(stuckLinkDir, { recursive: true, force: true });

    // --- 6. P2 #9: Delayed /api/state upstream body rejected with 401 when clearAll() runs mid-body ---
    const switchedSlow = await appProxy.inject({
      method: 'POST',
      url: '/api/connect/remote/switch',
      headers: { host: '127.0.0.1:7365', 'x-papilot-token': csrf },
      payload: { environmentId: 'env_slow_body', clerkToken: token },
    });
    assert.equal(switchedSlow.statusCode, 200, switchedSlow.body);
    const slowCookie = Array.isArray(switchedSlow.headers['set-cookie'])
      ? switchedSlow.headers['set-cookie'].map(c => c.split(';')[0]).join('; ')
      : String(switchedSlow.headers['set-cookie'] || '').split(';')[0];
    const slowStatePromise = appProxy.inject({
      method: 'GET',
      url: '/api/state',
      headers: { host: '127.0.0.1:7365', cookie: slowCookie },
    });
    await stateHeadersSent;
    proxyConnect.remoteProxy.clearAll();
    releaseDelayedStateBody();
    const slowStateRes = await slowStatePromise;
    assert.equal(slowStateRes.statusCode, 401, `Delayed /api/state body must NOT return 200 after clearAll() (got ${slowStateRes.statusCode}: ${slowStateRes.body})`);

    // --- 7. P2 #10: Superseded environment-link POST reconciles orphaned Relay link via DELETE ---
    const orphanLinkPromise = linkConnect.linkWithClerkToken({ clerkToken: token });
    await linkPostStarted;
    const orphanUnlinkPromise = linkConnect.unlink({ clerkToken: token });
    unblockLinkPost();
    await Promise.all([orphanLinkPromise, orphanUnlinkPromise]);
    assert.equal(linkConnect.status().linked, false);
    assert.deepEqual(deletedEnvIds, [linkConnect.identity.environmentId], 'Superseded environment-link POST must DELETE its orphaned Relay environment');
  } finally {
    await linkConnect.close();
    await errConnect.close();
    await connectA.close();
    await connectB.close();
    await connectC.close();
    await proxyConnect.close();
    await appA.close();
    await appB.close();
    await appC.close();
    await appErr.close();
    await appProxy.close();
    await runtimeA.workspace.close();
    await runtimeB.workspace.close();
    await runtimeC.workspace.close();
    await runtimeErr.workspace.close();
    await runtimeProxy.workspace.close();
    runtimeA.store.close();
    runtimeB.store.close();
    runtimeC.store.close();
    runtimeErr.store.close();
    runtimeProxy.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 6 regressions: clear-gen replace-cloud & stale replace-local, same-key intervening 409 edits, activity 500 baseline durability, duplicate/invalid local skills, fresh browser equal-version pull, isolated OAuth sign-out, deleted server prefs, replace-cloud repair, queued clear 409, and failed superseded Relay DELETE', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-astra6-'));
  const dirA = path.join(dir, 'a');
  const dirB = path.join(dir, 'b');
  const dirC = path.join(dir, 'c');
  const dirSignout = path.join(dir, 'signout');
  const dirLink = path.join(dir, 'link');
  const memDirA = path.join(dirA, 'memory');
  const memDirB = path.join(dirB, 'memory');
  const memDirC = path.join(dirC, 'memory');
  const skillsDirA = path.join(dirA, 'skills');
  const skillsDirB = path.join(dirB, 'skills');
  const skillsDirC = path.join(dirC, 'skills');
  for (const d of [dirA, dirB, dirC, dirSignout, dirLink, memDirA, memDirB, memDirC, skillsDirA, skillsDirB, skillsDirC]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const memoryA = new Memory({ user: memDirA });
  const memoryB = new Memory({ user: memDirB });
  const memoryC = new Memory({ user: memDirC });
  const skillsA = new SkillLibrary({ builtin: path.join(dirA, 'builtin'), user: skillsDirA });
  const skillsB = new SkillLibrary({ builtin: path.join(dirB, 'builtin'), user: skillsDirB });
  const skillsC = new SkillLibrary({ builtin: path.join(dirC, 'builtin'), user: skillsDirC });
  const runtimeA = await createRuntime(dirA);
  const runtimeB = await createRuntime(dirB);
  const runtimeC = await createRuntime(dirC);
  const runtimeSignout = await createRuntime(dirSignout);
  const relayUrl = 'https://relay.example.test';
  const csrf = 'csrf_astra6';
  const fakeJwt = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url')}.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.sig`;
  const token = fakeJwt('user_pass6');
  const relayKeys = generateKeyPairSync('ed25519');
  const relayPubPem = relayKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString();

  let cloudVersion = 0;
  let cloudClearGen = 0;
  let cloudPayload: Record<string, unknown> | null = null;
  let failActivityStatus = 0;
  let deleteCount = 0;
  let onBeforeGet: (() => Promise<void> | void) | null = null;
  let onBeforePut: (() => void) | null = null;

  const mockSyncFetcher: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method || 'GET').toUpperCase();
    if (parsed.pathname === '/v1/client/settings-sync') {
      if (method === 'GET') {
        if (onBeforeGet) {
          const hook = onBeforeGet;
          onBeforeGet = null;
          await hook();
        }
        return new Response(JSON.stringify({
          version: cloudVersion,
          clearGeneration: cloudClearGen,
          payload: cloudPayload,
          updatedAt: cloudPayload ? new Date().toISOString() : null,
          updatedByDevice: 'Device A',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (method === 'PUT' || method === 'POST') {
        if (onBeforePut) {
          const hook = onBeforePut;
          onBeforePut = null;
          hook();
        }
        const body = JSON.parse(String(init?.body || '{}')) as { expectedVersion?: number; payload: Record<string, unknown> };
        if (body.expectedVersion !== undefined && body.expectedVersion !== cloudVersion) {
          return new Response(JSON.stringify({
            version: cloudVersion,
            clearGeneration: cloudClearGen,
            payload: cloudPayload,
            updatedAt: cloudPayload ? new Date().toISOString() : null,
            updatedByDevice: 'Device A',
          }), { status: 409, headers: { 'content-type': 'application/json' } });
        }
        cloudVersion += 1;
        cloudPayload = body.payload;
        return new Response(JSON.stringify({
          version: cloudVersion,
          clearGeneration: cloudClearGen,
          payload: cloudPayload,
          updatedAt: new Date().toISOString(),
          updatedByDevice: 'Device',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (method === 'DELETE') {
        deleteCount += 1;
        cloudVersion += 1;
        cloudClearGen += 1;
        cloudPayload = null;
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    }
    if (parsed.pathname === '/v1/client/activity-sync') {
      if (failActivityStatus > 0) {
        return new Response('Activity service unavailable', { status: failActivityStatus });
      }
      if (method === 'GET') {
        return new Response(JSON.stringify({ events: [], nextSeq: 0, totalCount: 0, hasMore: false }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (method === 'POST') {
        return new Response(JSON.stringify({ accepted: 0, latestSeq: 0 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
    }
    throw new Error(`Unexpected Pass 6 fetch: ${method} ${url}`);
  };

  const makeSyncConnect = (d: string, label: string, port: number) => new ConnectService({
    dataDir: d,
    version: '0.16.0',
    label,
    config: { enabled: true, clerkPublishableKey: 'pk_test_p6', clerkJwtTemplate: 'papilot-relay', clerkFrontendApiUrl: '', clerkOAuthClientId: '', relayUrl, hostedAppUrl: '' },
    getLocalOrigin: () => `http://127.0.0.1:${port}`,
    tunnel: new FakeTunnelSupervisor(),
    fetcher: mockSyncFetcher,
  });

  // --- Failed superseded Relay DELETE (503 -> retained & surfaced, retry succeeds) (P2 #12) ---
  let post503StartedResolve!: () => void;
  const post503Started = new Promise<void>(resolve => { post503StartedResolve = resolve; });
  let unblockPost503!: () => void;
  const post503Gate = new Promise<void>(resolve => { unblockPost503 = resolve; });
  let relayDeleteShouldFail = true;
  let relayDeleteCalls = 0;
  const linkConnect = new ConnectService({
    dataDir: dirLink,
    version: '0.16.0',
    label: 'Delete503 Mac',
    config: { enabled: true, clerkPublishableKey: 'pk_test_p6', clerkJwtTemplate: 'papilot-relay', clerkFrontendApiUrl: '', clerkOAuthClientId: '', relayUrl, hostedAppUrl: '' },
    getLocalOrigin: () => 'http://127.0.0.1:7375',
    tunnel: new FakeTunnelSupervisor(),
    fetcher: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(url);
      const method = (init?.method || 'GET').toUpperCase();
      if (parsed.pathname === '/v1/client/environment-link-challenges') {
        return new Response(JSON.stringify({ challenge: 'chal_p6', expiresAt: new Date(Date.now() + 60_000).toISOString() }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (parsed.pathname === '/v1/client/environment-links' && method === 'POST') {
        post503StartedResolve();
        await post503Gate;
        return new Response(JSON.stringify({
          ok: true,
          cloudUserId: 'user_pass6',
          environmentId: linkConnect.identity.environmentId,
          endpoint: { httpBaseUrl: 'https://relay-503.papilot.app', wsBaseUrl: 'wss://relay-503.papilot.app', providerKind: 'cloudflare_tunnel' },
          endpointRuntime: null,
          relayIssuer: relayUrl,
          environmentCredential: 'env_cred_503',
          cloudMintPublicKey: relayPubPem,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname.startsWith('/v1/client/environment-links/') && method === 'DELETE') {
        relayDeleteCalls += 1;
        if (relayDeleteShouldFail) {
          return new Response(JSON.stringify({ error: 'temporarily unavailable' }), { status: 503 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      throw new Error(`Unexpected 503 link fetch: ${method} ${url}`);
    },
  });

  const signoutConnect = new ConnectService({
    dataDir: dirSignout,
    version: '0.16.0',
    label: 'Signout Mac',
    config: { enabled: true, clerkPublishableKey: 'pk_test_p6', clerkJwtTemplate: 'papilot-relay', clerkFrontendApiUrl: '', clerkOAuthClientId: '', relayUrl, hostedAppUrl: '' },
    getLocalOrigin: () => 'http://127.0.0.1:7374',
    tunnel: new FakeTunnelSupervisor(),
    fetcher: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
  });

  const connectA = makeSyncConnect(dirA, 'Device A', 7371);
  const connectB = makeSyncConnect(dirB, 'Device B', 7372);
  const connectC = makeSyncConnect(dirC, 'Device C', 7373);
  const appA = await buildApp({ store: runtimeA.store, workspace: runtimeA.workspace, manuscripts: runtimeA.manuscripts, changes: runtimeA.changes, serialGit: gitQueue(), dist: path.join(dirA, 'dist'), version: '0.16.0', connect: connectA, csrf, listener: { kind: 'local', port: 7371, publicOrigin: '', owner: '' } });
  const appB = await buildApp({ store: runtimeB.store, workspace: runtimeB.workspace, manuscripts: runtimeB.manuscripts, changes: runtimeB.changes, serialGit: gitQueue(), dist: path.join(dirB, 'dist'), version: '0.16.0', connect: connectB, csrf, listener: { kind: 'local', port: 7372, publicOrigin: '', owner: '' } });
  const appC = await buildApp({ store: runtimeC.store, workspace: runtimeC.workspace, manuscripts: runtimeC.manuscripts, changes: runtimeC.changes, serialGit: gitQueue(), dist: path.join(dirC, 'dist'), version: '0.16.0', connect: connectC, csrf, listener: { kind: 'local', port: 7373, publicOrigin: '', owner: '' } });
  const appSignout = await buildApp({ store: runtimeSignout.store, workspace: runtimeSignout.workspace, manuscripts: runtimeSignout.manuscripts, changes: runtimeSignout.changes, serialGit: gitQueue(), dist: path.join(dirSignout, 'dist'), version: '0.16.0', connect: signoutConnect, csrf, listener: { kind: 'local', port: 7374, publicOrigin: '', owner: '' } });
  connectA.bindSettingsSources({ store: runtimeA.store, getMemory: () => memoryA, skillLibrary: skillsA });
  connectB.bindSettingsSources({ store: runtimeB.store, getMemory: () => memoryB, skillLibrary: skillsB });
  connectC.bindSettingsSources({ store: runtimeC.store, getMemory: () => memoryC, skillLibrary: skillsC });

  try {
    // --- 1. P1 #1: Non-activating `replace-cloud` respects clear+recreation boundary AND stale `replace-local` stays disabled ---
    fs.writeFileSync(path.join(memDirA, 'memory.md'), 'v1 A', 'utf8');
    runtimeA.store.savePreference('memory-language', 'en');
    await appA.inject({ method: 'POST', url: '/api/connect/sync/now', headers: { host: '127.0.0.1:7371', 'x-papilot-token': csrf }, payload: { clerkToken: token, mode: 'auto', strategy: 'merge', activate: true, clientSettings: { 'papilot:theme': 'dark', 'papilot:language': 'zh-CN' } } });
    await appB.inject({ method: 'POST', url: '/api/connect/sync/now', headers: { host: '127.0.0.1:7372', 'x-papilot-token': csrf }, payload: { clerkToken: token, mode: 'auto', strategy: 'merge', activate: true, clientSettings: { 'papilot:theme': 'dark', 'papilot:language': 'zh-CN' } } });

    // Non-activating replace-cloud on Device B hits a 409 after concurrent clear+recreation -> MUST abort & disable sync!
    fs.writeFileSync(path.join(memDirB, 'memory.md'), 'old B memory', 'utf8');
    onBeforePut = () => {
      cloudVersion += 2;
      cloudClearGen += 1;
      cloudPayload = { schemaVersion: 1, preferences: { client: { 'papilot:theme': 'light' }, server: {} }, shortcuts: { client: {} }, memory: 'fresh post-clear A', skills: {} };
    };
    const staleReplaceCloudB = await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7372', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'push', strategy: 'replace-cloud', clientSettings: { 'papilot:theme': 'dark' } },
    });
    assert.equal(staleReplaceCloudB.statusCode, 200);
    assert.equal(staleReplaceCloudB.json().action, 'noop');
    assert.equal(staleReplaceCloudB.json().state.enabled, false, 'Non-activating replace-cloud must respect clearGeneration boundary');
    assert.equal((cloudPayload as { memory?: string } | null)?.memory, 'fresh post-clear A');

    // "Use cloud" (replace-local) when cloud disappeared before confirmation keeps sync disabled!
    const savedPayload = cloudPayload;
    cloudPayload = null;
    const staleUseCloudC = await appC.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7373', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'auto', strategy: 'replace-local', activate: true },
    });
    assert.equal(staleUseCloudC.statusCode, 200);
    assert.equal(staleUseCloudC.json().state.enabled, false, 'replace-local on vanished cloud snapshot must stay disabled');
    cloudPayload = savedPayload;

    // --- 2. P1 #5: Fresh browser (`clientUninitialized: true`) with empty localStorage adopts synced prefs on equal-version pull ---
    cloudVersion += 1;
    cloudPayload = {
      schemaVersion: 1,
      preferences: { client: { 'papilot:theme': 'dark', 'papilot:language': 'zh-CN' }, server: { 'memory-language': 'en' } },
      shortcuts: { client: {} },
      memory: 'v1 A',
      skills: {},
    };
    await appA.inject({ method: 'POST', url: '/api/connect/sync/now', headers: { host: '127.0.0.1:7371', 'x-papilot-token': csrf }, payload: { clerkToken: token, mode: 'auto', strategy: 'replace-local', activate: true } });
    // Now a fresh browser connects to backend A (same version!) with all-null clientSettings and clientUninitialized: true!
    const freshBrowserPull = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7371', 'x-papilot-token': csrf },
      payload: {
        clerkToken: token,
        mode: 'pull',
        clientUninitialized: true,
        clientSettings: { 'papilot:theme': null, 'papilot:language': null },
      },
    });
    assert.equal(freshBrowserPull.statusCode, 200);
    assert.equal(freshBrowserPull.json().action, 'pulled');
    assert.equal(freshBrowserPull.json().appliedClientSettings?.['papilot:theme'], 'dark', 'Fresh browser must adopt synced theme');
    assert.equal(freshBrowserPull.json().appliedClientSettings?.['papilot:language'], 'zh-CN', 'Fresh browser must adopt synced language');
    assert.equal(freshBrowserPull.json().hasPendingLocalChanges, false, 'Fresh browser empty localStorage must NOT schedule destructive push');

    // --- 3. P1 #3 & P2 #8: Activity HTTP 500 does NOT roll back accepted settings baseline; deleted server pref commits undefined ---
    // Peer updates memory to `peer-1` AND deletes `memory-language` server pref!
    cloudVersion += 1;
    cloudPayload = {
      schemaVersion: 1,
      preferences: { client: { 'papilot:theme': 'dark', 'papilot:language': 'zh-CN' }, server: {} },
      shortcuts: { client: {} },
      memory: 'peer-1',
      skills: {},
    };
    failActivityStatus = 500;
    const pullWithActivity500 = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7371', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'auto', clientSettings: { 'papilot:theme': 'dark', 'papilot:language': 'zh-CN' } },
    });
    assert.equal(pullWithActivity500.statusCode, 200, 'Activity 500 still delivers committed settings patch and baseline with state.lastError');
    const pullWithActivity500Body = pullWithActivity500.json();
    assert.ok(pullWithActivity500Body.state.lastError, 'Activity 500 must be recorded in state.lastError');
    assert.equal(pullWithActivity500Body.syncedClientBaseline?.['papilot:theme'], 'dark');
    assert.equal(fs.readFileSync(path.join(memDirA, 'memory.md'), 'utf8'), 'peer-1', 'Settings update applied locally');
    assert.equal(runtimeA.store.preference('memory-language'), undefined, 'Deleted server preference must be removed locally (P2 #8)');
    // Now activity recovers and peer updates memory to `peer-2`! Because v2 baseline persisted BEFORE activity failed, `peer-1` is NOT misclassified as a local edit!
    failActivityStatus = 0;
    cloudVersion += 1;
    cloudPayload = {
      ...(cloudPayload ?? {}),
      memory: 'peer-2',
    };
    const nextSyncA = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7371', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'auto', clientSettings: { 'papilot:theme': 'dark', 'papilot:language': 'zh-CN' } },
    });
    assert.equal(nextSyncA.statusCode, 200, nextSyncA.body);
    assert.equal(fs.readFileSync(path.join(memDirA, 'memory.md'), 'utf8'), 'peer-2', 'Peer update peer-2 must win cleanly without peer-1 rollback resurrection');
    assert.equal((cloudPayload as { memory?: string }).memory, 'peer-2');
    assert.equal((cloudPayload as { preferences?: { server?: Record<string, unknown> } }).preferences?.server?.['memory-language'], undefined, 'Deleted server preference must NOT be resurrected on push');

    // --- 4. P1 #2: Initial 409 retry preserves intervening same-key skill, same-ID quick note, and server pref ---
    const sameNoteOrig = [{ id: 'qn-same', label: 'Orig', instruction: 'Orig local' }];
    const sameNoteEdited = [{ id: 'qn-same', label: 'Edited', instruction: 'Intervening local edit' }];
    const sameNoteCloud = [{ id: 'qn-same', label: 'Cloud', instruction: 'Cloud note' }];
    cloudVersion += 1;
    cloudPayload = {
      schemaVersion: 1,
      preferences: { client: { 'papilot:theme': 'dark' }, server: { 'indirect-changes': false } },
      shortcuts: { client: {} },
      quickNotes: sameNoteCloud,
      memory: 'cloud-m',
      skills: { 'shared-skill': '---\nname: Cloud\ndescription: Cloud.\n---\nCloud body.' },
    };
    skillsC.save('user', 'shared-skill', '---\nname: LocalOrig\ndescription: LocalOrig.\n---\nLocal orig.', undefined);
    runtimeC.store.savePreference('quick-notes', sameNoteOrig);
    runtimeC.store.savePreference('indirect-changes', false);
    fs.writeFileSync(path.join(memDirC, 'memory.md'), 'local-m', 'utf8');
    onBeforePut = () => {
      // Intervening same-key edits while Attempt 1 PUT is in flight + remote bumps version!
      skillsC.save('user', 'shared-skill', '---\nname: Intervening\ndescription: Intervening.\n---\nIntervening skill body.', skillsC.read('user', 'shared-skill').revision);
      runtimeC.store.savePreference('quick-notes', sameNoteEdited);
      runtimeC.store.savePreference('indirect-changes', true);
      cloudVersion += 1;
      cloudPayload = {
        ...(cloudPayload ?? {}),
        skills: { 'shared-skill': '---\nname: CloudV2\ndescription: CloudV2.\n---\nCloud v2 body.' },
      };
    };
    const sameKeyRetryC = await appC.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7373', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'auto', strategy: 'merge', activate: true, clientSettings: { 'papilot:theme': 'dark' } },
    });
    assert.equal(sameKeyRetryC.statusCode, 200, sameKeyRetryC.body);
    assert.ok(skillsC.read('user', 'shared-skill').content.includes('Intervening skill body.'), 'Intervening same-key skill edit must survive 409 retry');
    assert.deepEqual(runtimeC.store.preference('quick-notes'), sameNoteEdited, 'Intervening same-ID quick note edit must survive 409 retry');
    assert.equal(runtimeC.store.preference('indirect-changes'), true, 'Intervening server preference edit must survive 409 retry');

    // --- 5. P1 #4: Duplicate normalized local skill IDs (`dup.md` + `dup/SKILL.md`) and invalid local skill file reject skills scope ---
    fs.writeFileSync(path.join(skillsDirC, 'dup.md'), '---\nname: Dup Flat\ndescription: Flat.\n---\nFlat.', 'utf8');
    fs.mkdirSync(path.join(skillsDirC, 'dup'), { recursive: true });
    fs.writeFileSync(path.join(skillsDirC, 'dup', 'SKILL.md'), '---\nname: Dup Dir\ndescription: Dir.\n---\nDir.', 'utf8');
    const dupPushC = await appC.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7373', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'push', clientSettings: { 'papilot:theme': 'light' } },
    });
    assert.equal(dupPushC.statusCode, 200);
    assert.ok(String(dupPushC.json().state.lastError || '').includes('Could not read all personal skills for sync.'), dupPushC.body);
    assert.ok(fs.readFileSync(path.join(skillsDirC, 'dup.md'), 'utf8').includes('Flat.'), 'dup.md must remain untouched');
    assert.ok(fs.readFileSync(path.join(skillsDirC, 'dup', 'SKILL.md'), 'utf8').includes('Dir.'), 'dup/SKILL.md must remain untouched');
    assert.ok((cloudPayload as { skills?: Record<string, string> }).skills?.['shared-skill'], 'Cloud skills must be preserved when local skills are ambiguous');
    fs.rmSync(path.join(skillsDirC, 'dup.md'), { force: true });
    fs.rmSync(path.join(skillsDirC, 'dup'), { recursive: true, force: true });
    // Empty/NUL local skill file also rejects skills scope instead of silently omitting it and erasing cloud copy!
    fs.writeFileSync(path.join(skillsDirC, 'broken.md'), '   ', 'utf8');
    const brokenPushC = await appC.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7373', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'push', clientSettings: { 'papilot:theme': 'dark' } },
    });
    assert.ok(String(brokenPushC.json().state.lastError || '').includes('Could not read all personal skills for sync.'));
    assert.ok((cloudPayload as { skills?: Record<string, string> }).skills?.['shared-skill']);
    fs.rmSync(path.join(skillsDirC, 'broken.md'), { force: true });

    // --- 6. P2 #9: Explicit "Use local" (`replace-cloud`) repairs cloud `quickNotes: []` AND numeric `skills: { bad: 123 }` ---
    cloudVersion += 1;
    cloudPayload = {
      schemaVersion: 1,
      preferences: { client: { 'papilot:theme': 'dark' }, server: {} },
      shortcuts: { client: {} },
      quickNotes: [],
      memory: 'ok',
      skills: { bad: 123 } as unknown as Record<string, string>,
    };
    const repairCloudC = await appC.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7373', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'auto', strategy: 'replace-cloud', activate: true, clientSettings: { 'papilot:theme': 'dark' } },
    });
    assert.equal(repairCloudC.statusCode, 200, repairCloudC.body);
    assert.deepEqual((cloudPayload as { quickNotes?: unknown }).quickNotes, sameNoteEdited, 'replace-cloud must repair cloud empty quickNotes []');
    assert.ok((cloudPayload as { skills?: Record<string, string> }).skills?.['shared-skill'], 'replace-cloud must repair numeric cloud skills without TypeError');

    // --- 7. P2 #10: Queued clearCloud superseded by scope toggle returns HTTP 409 and sends zero DELETEs ---
    let releaseBlockedGet!: () => void;
    const blockedGetStarted = new Promise<void>(resolve => {
      onBeforeGet = () => {
        resolve();
        return new Promise<void>(r => { releaseBlockedGet = r; });
      };
    });
    const inFlightPull = appC.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7373', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'pull' },
    });
    await blockedGetStarted;
    deleteCount = 0;
    const queuedClear = appC.inject({
      method: 'POST',
      url: '/api/connect/sync/clear',
      headers: { host: '127.0.0.1:7373', 'x-papilot-token': csrf },
      payload: { clerkToken: token },
    });
    // Wait a tick so clearCloud() captures its generation and enqueues behind inFlightPull.
    await new Promise(resolve => setTimeout(resolve, 20));
    // Toggle a scope while clear is queued behind inFlightPull!
    await appC.inject({
      method: 'POST',
      url: '/api/connect/sync/config',
      headers: { host: '127.0.0.1:7373', 'x-papilot-token': csrf },
      payload: { scopes: { memory: false } },
    });
    releaseBlockedGet();
    const [, clearResp] = await Promise.all([inFlightPull, queuedClear]);
    assert.equal(clearResp.statusCode, 409, `Superseded queued clearCloud must return 409 (got ${clearResp.statusCode}: ${clearResp.body})`);
    assert.equal(deleteCount, 0, 'Superseded queued clearCloud must send zero DELETE requests');

    // --- 8. P1 #6: Sync cursor write failure during /api/connect/oauth/sign-out STILL deletes oauth-account.json ---
    const signoutConnectDir = path.join(dirSignout, 'connect');
    fs.mkdirSync(signoutConnectDir, { recursive: true });
    const oauthFile = path.join(signoutConnectDir, 'oauth.json');
    fs.writeFileSync(oauthFile, JSON.stringify({
      accessToken: 'tok_a',
      refreshToken: 'ref_a',
      expiresAtMs: Date.now() + 3600_000,
      user: { id: 'u_signout', name: 'Test', email: 't@example.com', imageUrl: '' },
    }), 'utf8');
    // Put a non-empty directory at settings-sync.json so resetSyncCursor()'s atomic rename fails!
    const stuckSyncPath = path.join(signoutConnectDir, 'settings-sync.json');
    fs.mkdirSync(stuckSyncPath, { recursive: true });
    fs.writeFileSync(path.join(stuckSyncPath, 'blocker'), 'x', 'utf8');
    const signoutFailRes = await appSignout.inject({
      method: 'POST',
      url: '/api/connect/oauth/sign-out',
      headers: { host: '127.0.0.1:7374', 'x-papilot-token': csrf },
      payload: {},
    });
    assert.equal(signoutFailRes.statusCode, 500, 'Sign-out must surface sync reset failure');
    assert.equal(fs.existsSync(oauthFile), false, 'oauth-account.json MUST still be deleted even when sync cursor reset fails');
    fs.rmSync(stuckSyncPath, { recursive: true, force: true });

    // --- 9. P2 #12: Failed superseded Relay DELETE (503) surfaces error on BOTH link and unlink, and retry succeeds ---
    const link503 = linkConnect.linkWithClerkToken({ clerkToken: token });
    await post503Started;
    const unlink503 = linkConnect.unlink({ clerkToken: token });
    unblockPost503();
    await assert.rejects(link503, /HTTP 503/);
    await assert.rejects(unlink503, /HTTP 503/);
    assert.equal(relayDeleteCalls, 2);
    // Retry unlink succeeds and cleans up pending Relay allocation!
    relayDeleteShouldFail = false;
    const retryUnlink = await linkConnect.unlink({ clerkToken: token });
    assert.equal(retryUnlink.linked, false);
    assert.equal(relayDeleteCalls, 3);
  } finally {
    await linkConnect.close();
    await signoutConnect.close();
    await connectA.close();
    await connectB.close();
    await connectC.close();
    await appA.close();
    await appB.close();
    await appC.close();
    await appSignout.close();
    await runtimeA.workspace.close();
    await runtimeB.workspace.close();
    await runtimeC.workspace.close();
    await runtimeSignout.workspace.close();
    runtimeA.store.close();
    runtimeB.store.close();
    runtimeC.store.close();
    runtimeSignout.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 7 regressions: expectedUserId 409, sign-out lock vs link, failed revocation persistence, multi-browser clientBaseline & activity 500 patch delivery, clientUninitialized push & explicit null, 3-way quick-notes by ID, initial 409 intervening deletions, invalid skill filenames, ordinary Relay DELETE 503 retry, and isolated Clerk cleanup', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-pass7-'));
  const dirA = path.join(dir, 'a');
  const dirB = path.join(dir, 'b');
  const dirSignout = path.join(dir, 'signout');
  const dirRevoke = path.join(dir, 'revoke');
  const dirUnlink503 = path.join(dir, 'unlink503');
  const memDirA = path.join(dirA, 'mem');
  const memDirB = path.join(dirB, 'mem');
  const skillsDirA = path.join(dirA, 'skills');
  const skillsDirB = path.join(dirB, 'skills');
  for (const d of [dirA, dirB, dirSignout, dirRevoke, dirUnlink503, memDirA, memDirB, skillsDirA, skillsDirB]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const runtimeA = await createRuntime(dirA);
  const runtimeB = await createRuntime(dirB);
  const runtimeSignout = await createRuntime(dirSignout);
  const memoryA = new Memory({ user: memDirA });
  const memoryB = new Memory({ user: memDirB });
  const skillsA = new SkillLibrary({ builtin: path.join(dirA, 'builtin'), user: skillsDirA });
  const skillsB = new SkillLibrary({ builtin: path.join(dirB, 'builtin'), user: skillsDirB });
  const csrf = 'csrf-pass7';
  const relayUrl = 'https://relay.papilot.test';
  const relayKeys = generateEd25519Pem();
  const makeJwt = (sub: string) => {
    const hdr = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const pl = Buffer.from(JSON.stringify({ sub })).toString('base64url');
    return `${hdr}.${pl}.sig`;
  };
  const token = makeJwt('user_pass7');

  let cloudVersion = 0;
  const cloudClearGen = 0;
  let cloudPayload: Record<string, unknown> | null = null;
  let failActivityStatus = 0;
  let onBeforePut: (() => void) | null = null;

  const mockSyncFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.startsWith(`${relayUrl}/v1/client/activity-sync`)) {
      if (failActivityStatus > 0) {
        return new Response('activity boom', { status: failActivityStatus });
      }
      if (method === 'GET') {
        return new Response(JSON.stringify({ events: [], latestSeq: 0, totalCount: 0 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ acceptedCount: 0, latestSeq: 0 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === `${relayUrl}/v1/client/settings-sync` && method === 'GET') {
      return new Response(JSON.stringify({
        version: cloudVersion,
        clearGeneration: cloudClearGen,
        payload: cloudPayload,
        updatedAt: cloudVersion > 0 ? new Date().toISOString() : null,
        updatedByDevice: cloudVersion > 0 ? 'Peer' : null,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url === `${relayUrl}/v1/client/settings-sync` && method === 'POST') {
      const hook = onBeforePut;
      onBeforePut = null;
      hook?.();
      const body = JSON.parse(String(init?.body ?? '{}')) as { expectedVersion: number; payload: Record<string, unknown> };
      if (body.expectedVersion !== cloudVersion) {
        return new Response(JSON.stringify({
          error: 'conflict',
          version: cloudVersion,
          clearGeneration: cloudClearGen,
          payload: cloudPayload,
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      cloudVersion += 1;
      cloudPayload = body.payload;
      return new Response(JSON.stringify({
        version: cloudVersion,
        clearGeneration: cloudClearGen,
        updatedAt: new Date().toISOString(),
        updatedByDevice: 'Device',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`Unexpected sync fetch: ${method} ${url}`);
  };

  const makeFakeSupervisor = (opts?: { onStop?: () => Promise<void> }): TunnelSupervisor & { stopCalls: number } => {
    const cloudflared: CloudflaredBinaryStatus = { available: true, executablePath: '/bin/cloudflared', version: '2026.1.0', source: 'path' };
    let status: TunnelRuntimeStatus = {
      state: 'disabled',
      pid: null,
      protocol: null,
      readyConnections: 0,
      tunnelId: null,
      tunnelName: null,
      error: null,
      cloudflared,
    };
    const sup = {
      stopCalls: 0,
      status: () => status,
      installBinary: async (): Promise<CloudflaredBinaryStatus> => cloudflared,
      applyConfig: async (cfg: RelayManagedEndpointRuntimeConfig | null) => {
        if (!cfg) {
          sup.stopCalls += 1;
          await opts?.onStop?.();
          status = { state: 'disabled', pid: null, protocol: null, readyConnections: 0, tunnelId: null, tunnelName: null, error: null, cloudflared };
        } else {
          status = { state: 'connected', pid: 4321, protocol: 'http2', readyConnections: 4, tunnelId: 'tun', tunnelName: 'papilot', error: null, cloudflared };
        }
        return status;
      },
      close: async () => {
        sup.stopCalls += 1;
        await opts?.onStop?.();
        status = { state: 'disabled', pid: null, protocol: null, readyConnections: 0, tunnelId: null, tunnelName: null, error: null, cloudflared };
      },
    };
    return sup;
  };

  const connectA = new ConnectService({
    dataDir: dirA,
    version: '0.16.0',
    config: { enabled: true, relayUrl, clerkPublishableKey: '', clerkFrontendApiUrl: '', clerkJwtTemplate: 'papilot-relay', clerkOAuthClientId: '', hostedAppUrl: '' },
    getLocalOrigin: () => 'http://127.0.0.1:7471',
    fetcher: mockSyncFetch,
    tunnel: makeFakeSupervisor(),
    store: runtimeA.store,
    getMemory: () => memoryA,
    skillLibrary: skillsA,
  });
  const connectB = new ConnectService({
    dataDir: dirB,
    version: '0.16.0',
    config: { enabled: true, relayUrl, clerkPublishableKey: '', clerkFrontendApiUrl: '', clerkJwtTemplate: 'papilot-relay', clerkOAuthClientId: '', hostedAppUrl: '' },
    getLocalOrigin: () => 'http://127.0.0.1:7472',
    fetcher: mockSyncFetch,
    tunnel: makeFakeSupervisor(),
    store: runtimeB.store,
    getMemory: () => memoryB,
    skillLibrary: skillsB,
  });

  let releaseSignoutStop!: () => void;
  let signoutStopStarted!: () => void;
  const signoutStopPromise = new Promise<void>(resolve => { signoutStopStarted = resolve; });
  let blockNextStop = false;
  const signoutSupervisor = makeFakeSupervisor({
    onStop: async () => {
      if (blockNextStop) {
        blockNextStop = false;
        signoutStopStarted();
        await new Promise<void>(resolve => { releaseSignoutStop = resolve; });
      }
    },
  });
  let signoutLinkPostCount = 0;
  const signoutFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (parsed.pathname === '/v1/client/environment-link-challenges' && method === 'POST') {
      return new Response(JSON.stringify({ challenge: 'chal_signout', expiresAt: new Date(Date.now() + 60_000).toISOString() }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (parsed.pathname === '/v1/client/environment-links' && method === 'POST') {
      signoutLinkPostCount += 1;
      return new Response(JSON.stringify({
        ok: true,
        cloudUserId: 'user_B_active',
        environmentId: connectSignout.identity.environmentId,
        endpoint: { httpBaseUrl: 'https://relay-signout.papilot.app', wsBaseUrl: 'wss://relay-signout.papilot.app', providerKind: 'cloudflare_tunnel' },
        endpointRuntime: { providerKind: 'cloudflare_tunnel', tunnelId: 'tun-signout', tunnelName: 'papilot', tunnelToken: 'tok-signout', originUrl: 'http://127.0.0.1:7473' },
        relayIssuer: relayUrl,
        environmentCredential: 'env_cred_signout',
        cloudMintPublicKey: relayKeys.publicKeyPem,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname.startsWith('/v1/client/environment-links/') && method === 'DELETE') {
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`Unexpected signout fetch: ${method} ${url}`);
  };
  const signoutConnectDir = path.join(dirSignout, 'connect');
  fs.mkdirSync(signoutConnectDir, { recursive: true });
  fs.writeFileSync(path.join(signoutConnectDir, 'oauth.json'), JSON.stringify({
    accessToken: makeJwt('user_B_active'),
    refreshToken: 'ref_B',
    expiresAtMs: Date.now() + 3600_000,
    user: { id: 'user_B_active', name: 'User B', email: 'b@example.com', imageUrl: '' },
  }), 'utf8');
  const connectSignout = new ConnectService({
    dataDir: dirSignout,
    version: '0.16.0',
    config: { enabled: true, relayUrl, clerkPublishableKey: '', clerkFrontendApiUrl: '', clerkJwtTemplate: 'papilot-relay', clerkOAuthClientId: '', hostedAppUrl: '' },
    getLocalOrigin: () => 'http://127.0.0.1:7473',
    fetcher: signoutFetch,
    tunnel: signoutSupervisor,
    store: runtimeSignout.store,
  });

  // ConnectService for P1 #4 (failed revocation persistence)
  const revokeSupervisor = makeFakeSupervisor();
  const connectRevoke = new ConnectService({
    dataDir: dirRevoke,
    version: '0.16.0',
    config: { enabled: true, relayUrl, clerkPublishableKey: '', clerkFrontendApiUrl: '', clerkJwtTemplate: 'papilot-relay', clerkOAuthClientId: '', hostedAppUrl: '' },
    getLocalOrigin: () => 'http://127.0.0.1:7474',
    fetcher: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(url);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (parsed.pathname === '/v1/client/environment-link-challenges' && method === 'POST') {
        return new Response(JSON.stringify({ challenge: 'chal_rev', expiresAt: new Date(Date.now() + 60_000).toISOString() }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (parsed.pathname === '/v1/client/environment-links' && method === 'POST') {
        return new Response(JSON.stringify({
          ok: true,
          cloudUserId: 'user_revoke',
          environmentId: connectRevoke.identity.environmentId,
          endpoint: { httpBaseUrl: 'https://relay-revoke.papilot.app', wsBaseUrl: 'wss://relay-revoke.papilot.app', providerKind: 'cloudflare_tunnel' },
          endpointRuntime: { providerKind: 'cloudflare_tunnel', tunnelId: 'tun-revoke', tunnelName: 'papilot', tunnelToken: 'tok-revoke', originUrl: 'http://127.0.0.1:7474' },
          relayIssuer: relayUrl,
          environmentCredential: 'env_cred_revoke',
          cloudMintPublicKey: relayKeys.publicKeyPem,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname.endsWith('/tunnel') && method === 'POST') {
        return new Response(JSON.stringify({ error: 'revoked' }), { status: 401, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`Unexpected revoke fetch: ${method} ${url}`);
    },
    tunnel: revokeSupervisor,
  });

  // ConnectService for P2 #13 (ordinary Relay unlink HTTP 503 failure & retry)
  let unlink503ShouldFail = true;
  let unlink503DeleteCalls = 0;
  const connectUnlink503 = new ConnectService({
    dataDir: dirUnlink503,
    version: '0.16.0',
    config: { enabled: true, relayUrl, clerkPublishableKey: '', clerkFrontendApiUrl: '', clerkJwtTemplate: 'papilot-relay', clerkOAuthClientId: '', hostedAppUrl: '' },
    getLocalOrigin: () => 'http://127.0.0.1:7475',
    fetcher: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(url);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (parsed.pathname === '/v1/client/environment-link-challenges' && method === 'POST') {
        return new Response(JSON.stringify({ challenge: 'chal_u503', expiresAt: new Date(Date.now() + 60_000).toISOString() }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (parsed.pathname === '/v1/client/environment-links' && method === 'POST') {
        return new Response(JSON.stringify({
          ok: true,
          cloudUserId: 'user_u503',
          environmentId: connectUnlink503.identity.environmentId,
          endpoint: { httpBaseUrl: 'https://relay-u503.papilot.app', wsBaseUrl: 'wss://relay-u503.papilot.app', providerKind: 'cloudflare_tunnel' },
          endpointRuntime: { providerKind: 'cloudflare_tunnel', tunnelId: 'tun-u503', tunnelName: 'papilot', tunnelToken: 'tok-u503', originUrl: 'http://127.0.0.1:7475' },
          relayIssuer: relayUrl,
          environmentCredential: 'env_cred_u503',
          cloudMintPublicKey: relayKeys.publicKeyPem,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname.startsWith('/v1/client/environment-links/') && method === 'DELETE') {
        unlink503DeleteCalls += 1;
        if (unlink503ShouldFail) {
          return new Response('relay unavailable', { status: 503 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`Unexpected unlink503 fetch: ${method} ${url}`);
    },
    tunnel: makeFakeSupervisor(),
  });

  const appA = await buildApp({ store: runtimeA.store, workspace: runtimeA.workspace, manuscripts: runtimeA.manuscripts, changes: runtimeA.changes, serialGit: gitQueue(), dist: path.join(dirA, 'dist'), version: '0.16.0', connect: connectA, csrf, listener: { kind: 'local', port: 7471, publicOrigin: '', owner: '' } });
  const appB = await buildApp({ store: runtimeB.store, workspace: runtimeB.workspace, manuscripts: runtimeB.manuscripts, changes: runtimeB.changes, serialGit: gitQueue(), dist: path.join(dirB, 'dist'), version: '0.16.0', connect: connectB, csrf, listener: { kind: 'local', port: 7472, publicOrigin: '', owner: '' } });
  const appSignout = await buildApp({ store: runtimeSignout.store, workspace: runtimeSignout.workspace, manuscripts: runtimeSignout.manuscripts, changes: runtimeSignout.changes, serialGit: gitQueue(), dist: path.join(dirSignout, 'dist'), version: '0.16.0', connect: connectSignout, csrf, listener: { kind: 'local', port: 7473, publicOrigin: '', owner: '' } });
  connectA.bindSettingsSources({ store: runtimeA.store, getMemory: () => memoryA, skillLibrary: skillsA });
  connectB.bindSettingsSources({ store: runtimeB.store, getMemory: () => memoryB, skillLibrary: skillsB });

  try {
    // --- 1. P1 #1: POST /api/connect/oauth/token rejects mismatched expectedUserId with HTTP 409 ---
    const mismatchTokenRes = await appSignout.inject({
      method: 'POST',
      url: '/api/connect/oauth/token',
      headers: { host: '127.0.0.1:7473', 'x-papilot-token': csrf },
      payload: { expectedUserId: 'user_A_stale' },
    });
    assert.equal(mismatchTokenRes.statusCode, 409, 'Mismatched expectedUserId must return HTTP 409');
    const matchedTokenRes = await appSignout.inject({
      method: 'POST',
      url: '/api/connect/oauth/token',
      headers: { host: '127.0.0.1:7473', 'x-papilot-token': csrf },
      payload: { expectedUserId: 'user_B_active' },
    });
    assert.equal(matchedTokenRes.statusCode, 200);
    assert.equal(matchedTokenRes.json().token, makeJwt('user_B_active'));

    // --- 2. P1 #3: Link started while /api/connect/oauth/sign-out awaits tunnel shutdown is rejected (409) ---
    await connectSignout.linkWithClerkToken({ clerkToken: makeJwt('user_B_active') });
    assert.equal(connectSignout.status().linked, true);
    blockNextStop = true;
    const signoutInFlight = appSignout.inject({
      method: 'POST',
      url: '/api/connect/oauth/sign-out',
      headers: { host: '127.0.0.1:7473', 'x-papilot-token': csrf },
      payload: {},
    });
    await signoutStopPromise;
    const postCountBefore = signoutLinkPostCount;
    const concurrentLinkRes = await appSignout.inject({
      method: 'POST',
      url: '/api/connect/link',
      headers: { host: '127.0.0.1:7473', 'x-papilot-token': csrf },
      payload: { clerkToken: makeJwt('user_B_active') },
    });
    assert.equal(concurrentLinkRes.statusCode, 409, `Concurrent link during sign-out must be rejected with 409 (got ${concurrentLinkRes.statusCode}: ${concurrentLinkRes.body})`);
    assert.equal(signoutLinkPostCount, postCountBefore, 'Rejected concurrent link must NOT call Relay');
    releaseSignoutStop();
    const signoutDone = await signoutInFlight;
    assert.equal(signoutDone.statusCode, 200, signoutDone.body);
    assert.equal(connectSignout.status().linked, false, 'Computer must remain unlinked after sign-out finishes');

    // --- 3. P1 #4: Failed markLinkRevoked persistence STILL revokes in-memory sessions and stops tunnel ---
    await connectRevoke.linkWithClerkToken({ clerkToken: makeJwt('user_revoke') });
    const revokeStore = (connectRevoke as unknown as { store: ConnectStore }).store;
    revokeStore.createSession({
      kind: 'dpop',
      cloudUserId: 'user_revoke',
      proofKeyThumbprint: 'thumb-1',
    });
    assert.equal(revokeStore.activeSessionCount(), 1, 'Session should be active before revocation');
    // Sabotage link.json persistence by replacing it with a non-empty directory so atomic rename fails!
    const revokeLinkPath = path.join(dirRevoke, 'connect', 'link.json');
    fs.rmSync(revokeLinkPath, { force: true });
    fs.mkdirSync(revokeLinkPath, { recursive: true });
    fs.writeFileSync(path.join(revokeLinkPath, 'blocker'), 'x', 'utf8');
    const stopCallsBefore = revokeSupervisor.stopCalls;
    await assert.rejects(() => connectRevoke.recoverManagedTunnel(), /EISDIR|EEXIST|ENOTEMPTY|EPERM|rename/i);
    assert.equal(revokeStore.getLink()?.revoked, true, 'In-memory linkCache must be marked revoked even when saveLink fails');
    assert.equal(revokeStore.activeSessionCount(), 0, 'All inbound sessions must be revoked in memory even when saveLink fails');
    assert.ok(revokeSupervisor.stopCalls > stopCallsBefore, 'Tunnel MUST still be stopped when markLinkRevoked persistence fails');
    fs.rmSync(revokeLinkPath, { recursive: true, force: true });

    // --- 4. P2 #13: Ordinary Relay unlink HTTP 503 throws error AND retains pendingRelayUnlink for retry ---
    await connectUnlink503.linkWithClerkToken({ clerkToken: makeJwt('user_u503') });
    assert.equal(connectUnlink503.status().linked, true);
    await assert.rejects(() => connectUnlink503.unlink({ clerkToken: makeJwt('user_u503') }), /HTTP 503/);
    assert.equal(unlink503DeleteCalls, 1);
    assert.equal(connectUnlink503.status().linked, false, 'Local link is still cleared immediately');
    unlink503ShouldFail = false;
    const retryOrdinaryUnlink = await connectUnlink503.unlink({ clerkToken: makeJwt('user_u503') });
    assert.equal(retryOrdinaryUnlink.linked, false);
    assert.equal(unlink503DeleteCalls, 2, 'Retry unlink MUST issue Relay DELETE for pendingRelayUnlink');

    // --- 5. P1 #7 (both cases) & P1 #8 (both cases): multi-browser clientBaseline, activity 500 patch delivery, fresh browser push & explicit cloud null ---
    // Activate Device A with theme='dark', lang='en'
    const actA = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7471', 'x-papilot-token': csrf },
      payload: {
        clerkToken: token,
        mode: 'auto',
        activate: true,
        clientSettings: { 'papilot:theme': 'dark', 'papilot:language': 'en' },
      },
    });
    assert.equal(actA.statusCode, 200, actA.body);
    assert.equal(actA.json().syncedClientBaseline?.['papilot:theme'], 'dark');
    const browserBBaseline = actA.json().syncedClientBaseline as Record<string, string | null>;

    // Browser A (same backend) changes theme to 'light' and pushes -> v2
    const pushBrowserA = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7471', 'x-papilot-token': csrf },
      payload: {
        clerkToken: token,
        mode: 'push',
        clientBaseline: browserBBaseline,
        clientSettings: { 'papilot:theme': 'light', 'papilot:language': 'en' },
      },
    });
    assert.equal(pushBrowserA.statusCode, 200, pushBrowserA.body);
    assert.equal(pushBrowserA.json().syncedClientBaseline?.['papilot:theme'], 'light');

    // Browser B (sharing appA backend, still holding old theme='dark' & clientBaseline theme='dark') runs equal-version pull!
    const pullBrowserB = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7471', 'x-papilot-token': csrf },
      payload: {
        clerkToken: token,
        mode: 'pull',
        clientBaseline: browserBBaseline,
        clientSettings: { 'papilot:theme': 'dark', 'papilot:language': 'en' },
      },
    });
    assert.equal(pullBrowserB.statusCode, 200, pullBrowserB.body);
    assert.equal(pullBrowserB.json().appliedClientSettings?.['papilot:theme'], 'light', 'Second browser on shared backend MUST receive Browser A theme update');
    assert.equal(pullBrowserB.json().syncedClientBaseline?.['papilot:theme'], 'light');
    assert.equal(pullBrowserB.json().hasPendingLocalChanges, false, 'Second browser must NOT schedule stale dark push');

    // Fresh browser (clientUninitialized: true) running `push` BEFORE pull completes still receives appliedClientSettings + syncedClientBaseline!
    const freshPush = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7471', 'x-papilot-token': csrf },
      payload: {
        clerkToken: token,
        mode: 'push',
        clientUninitialized: true,
        clientSettings: { 'papilot:theme': null, 'papilot:language': null },
      },
    });
    assert.equal(freshPush.statusCode, 200, freshPush.body);
    assert.equal(freshPush.json().appliedClientSettings?.['papilot:theme'], 'light', 'Fresh browser push before pull MUST return appliedClientSettings');
    assert.equal(freshPush.json().appliedClientSettings?.['papilot:language'], 'en');
    assert.equal(freshPush.json().syncedClientBaseline?.['papilot:theme'], 'light');

    // Explicit cloud null (`theme: null`) with clientUninitialized=true over an older baseline ('light') must NOT resurrect 'light'!
    cloudVersion += 1;
    cloudPayload = {
      ...(cloudPayload ?? {}),
      preferences: { client: { 'papilot:theme': null, 'papilot:language': 'en' }, server: {} },
    };
    const explicitNullPull = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7471', 'x-papilot-token': csrf },
      payload: {
        clerkToken: token,
        mode: 'pull',
        clientUninitialized: true,
        clientSettings: { 'papilot:theme': 'light', 'papilot:language': 'en' },
      },
    });
    assert.equal(explicitNullPull.statusCode, 200, explicitNullPull.body);
    assert.equal(explicitNullPull.json().appliedClientSettings?.['papilot:theme'], null, 'Explicit cloud null MUST apply null instead of resurrecting prior baseline');
    assert.equal(explicitNullPull.json().syncedClientBaseline?.['papilot:theme'], null);
    assert.equal(explicitNullPull.json().hasPendingLocalChanges, false);

    // Activity HTTP 500 during pull with a remote preference change STILL returns 200 + appliedClientSettings + state.lastError!
    cloudVersion += 1;
    cloudPayload = {
      ...(cloudPayload ?? {}),
      preferences: { client: { 'papilot:theme': 'dark', 'papilot:language': 'ja' }, server: {} },
    };
    failActivityStatus = 500;
    const pullAct500 = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7471', 'x-papilot-token': csrf },
      payload: {
        clerkToken: token,
        mode: 'pull',
        clientBaseline: { 'papilot:theme': null, 'papilot:language': 'en' },
        clientSettings: { 'papilot:theme': null, 'papilot:language': 'en' },
      },
    });
    failActivityStatus = 0;
    assert.equal(pullAct500.statusCode, 200, 'Activity 500 must STILL deliver HTTP 200 with appliedClientSettings');
    assert.equal(pullAct500.json().appliedClientSettings?.['papilot:theme'], 'dark');
    assert.equal(pullAct500.json().appliedClientSettings?.['papilot:language'], 'ja');
    assert.equal(pullAct500.json().syncedClientBaseline?.['papilot:language'], 'ja');
    assert.ok(pullAct500.json().state.lastError, 'Activity error must be surfaced in state.lastError');

    // --- 6. P1 #9: Three-way quick notes merge merges concurrent additions by ID without dropping peer additions ---
    const noteA = { id: 'qn-a', label: 'A', instruction: 'Note A' };
    const noteB = { id: 'qn-b', label: 'B', instruction: 'Local B' };
    const noteC = { id: 'qn-c', label: 'C', instruction: 'Peer C' };
    runtimeA.store.savePreference('quick-notes', [noteA]);
    const pushBaseNotes = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7471', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'push' },
    });
    assert.equal(pushBaseNotes.statusCode, 200, pushBaseNotes.body);
    // Peer adds C while local adds B!
    cloudVersion += 1;
    cloudPayload = { ...(cloudPayload ?? {}), quickNotes: [noteA, noteC] };
    runtimeA.store.savePreference('quick-notes', [noteA, noteB]);
    const mergeNotesRes = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7471', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'auto' },
    });
    assert.equal(mergeNotesRes.statusCode, 200, mergeNotesRes.body);
    const mergedIds = ((cloudPayload as { quickNotes?: Array<{ id: string }> }).quickNotes ?? []).map(n => n.id);
    assert.deepEqual(mergedIds, ['qn-a', 'qn-c', 'qn-b'], '3-way quick-notes merge must preserve both peer C and local B');

    // --- 7. P2 #11: Invalid local skill filename rejects skills scope with warning instead of erasing cloud skills ---
    skillsA.save('user', 'valid-skill', '---\nname: Valid\ndescription: Valid.\n---\nValid body.', undefined);
    const pushValidSkill = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7471', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'push' },
    });
    assert.equal(pushValidSkill.statusCode, 200, pushValidSkill.body);
    assert.ok((cloudPayload as { skills?: Record<string, string> }).skills?.['valid-skill']);
    // Rename valid-skill.md (or valid-skill dir) to invalid_name (underscore is invalid ID)
    if (fs.existsSync(path.join(skillsDirA, 'valid-skill.md'))) {
      fs.renameSync(path.join(skillsDirA, 'valid-skill.md'), path.join(skillsDirA, 'invalid_name.md'));
    } else {
      fs.renameSync(path.join(skillsDirA, 'valid-skill'), path.join(skillsDirA, 'invalid_name'));
    }
    const invalidNamePush = await appA.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7471', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'push' },
    });
    assert.equal(invalidNamePush.statusCode, 200, invalidNamePush.body);
    assert.ok((cloudPayload as { skills?: Record<string, string> }).skills?.['valid-skill'], 'Invalid skill filename must NOT erase cloud valid-skill');
    assert.match(String(invalidNamePush.json().state.lastError ?? ''), /personal skills/i, 'Invalid skill filename must surface a warning');

    // --- 8. P2 #10: Initial 409 retry preserves intervening local DELETION of shared skill AND shared quick note ---
    cloudVersion += 1;
    cloudPayload = {
      schemaVersion: 1,
      preferences: { client: { 'papilot:theme': 'dark' }, server: {} },
      shortcuts: { client: {} },
      quickNotes: [
        { id: 'qn-del', label: 'Shared', instruction: 'Shared note' },
        { id: 'qn-keep', label: 'Keep', instruction: 'Keep note' },
      ],
      memory: 'cloud-m',
      skills: {
        'del-skill': '---\nname: Del\ndescription: Del.\n---\nDel body.',
        'keep-skill': '---\nname: Keep\ndescription: Keep.\n---\nKeep body.',
      },
    };
    skillsB.save('user', 'del-skill', '---\nname: Del\ndescription: Del.\n---\nDel body.', undefined);
    skillsB.save('user', 'keep-skill', '---\nname: Keep\ndescription: Keep.\n---\nKeep body.', undefined);
    runtimeB.store.savePreference('quick-notes', [
      { id: 'qn-del', label: 'Shared', instruction: 'Shared note' },
      { id: 'qn-keep', label: 'Keep', instruction: 'Keep note' },
    ]);
    fs.writeFileSync(path.join(memDirB, 'memory.md'), 'local-b', 'utf8');
    onBeforePut = () => {
      // Intervening local DELETIONS while Attempt 1 PUT is in flight + remote bumps version!
      fs.rmSync(path.join(skillsDirB, 'del-skill.md'), { force: true });
      fs.rmSync(path.join(skillsDirB, 'del-skill'), { recursive: true, force: true });
      runtimeB.store.savePreference('quick-notes', [{ id: 'qn-keep', label: 'Keep', instruction: 'Keep note' }]);
      cloudVersion += 1;
    };
    const retryDelB = await appB.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7472', 'x-papilot-token': csrf },
      payload: { clerkToken: token, mode: 'auto', activate: true },
    });
    assert.equal(retryDelB.statusCode, 200, retryDelB.body);
    assert.equal((cloudPayload as { skills?: Record<string, string> }).skills?.['del-skill'], undefined, 'Intervening skill deletion during initial 409 must NOT be resurrected');
    assert.ok((cloudPayload as { skills?: Record<string, string> }).skills?.['keep-skill']);
    const finalNoteIdsB = ((cloudPayload as { quickNotes?: Array<{ id: string }> }).quickNotes ?? []).map(n => n.id);
    assert.deepEqual(finalNoteIdsB, ['qn-keep'], 'Intervening quick-note deletion during initial 409 must NOT be resurrected');

    // --- 9. P1 #2 & P2 #12: Browser Clerk sign-out still calls auth.signOut() when sync reset fails, and pending cleanup is scoped per account ---
    const {
      clearPendingConnectCleanup,
      pendingCleanupAppliesTo,
      readPendingConnectCleanup,
      signOutConnectSession,
    } = await import('../src/web/connect/session-cleanup.ts');
    clearPendingConnectCleanup();
    let authSignOutCalls = 0;
    let beginCalls = 0;
    let completeCalls = 0;
    await assert.rejects(() => signOutConnectSession({
      api: (async (route: string, body?: unknown) => {
        if (route === '/connect/sign-out') {
          const payload = (body || {}) as { phase?: string };
          if (payload.phase === 'begin') {
            beginCalls += 1;
            return {
              ok: false,
              lockId: 'lock-7',
              steps: { unlinked: true, proxyCleared: true, syncReset: false, oauthSignedOut: true },
              error: 'disk full',
            };
          }
          if (payload.phase === 'complete') {
            completeCalls += 1;
            return { ok: true };
          }
        }
        return {};
      }) as <T = any>(route: string, body?: unknown) => Promise<T>,
      connect: {
        enabled: true,
        remote: false,
        environmentId: 'env-local-7',
        label: 'Mac',
        relayUrl,
        hostedAppUrl: '',
        clerkPublishableKey: 'pk_test_Y2xlcmsucGFwaWxvdC50ZXN0JA',
        clerkJwtTemplate: 'papilot-relay',
        linked: true,
        linkRevoked: false,
        cloudUserId: 'user_A',
        linkedAt: new Date().toISOString(),
        tunnelUrl: 'https://relay-7.papilot.app',
        tunnelHostname: 'relay-7.papilot.app',
        activeSessions: 0,
        tunnel: {
          state: 'connected',
          pid: 4321,
          protocol: 'http2',
          readyConnections: 4,
          tunnelId: 'tun-7',
          tunnelName: 'papilot',
          error: null,
          cloudflared: {
            available: true,
            executablePath: '/bin/cloudflared',
            source: 'path',
            version: '2026.1.0',
          },
        },
        sync: {
          enabled: true,
          version: 1,
          scopes: { preferences: true, shortcuts: true, quickNotes: true, memory: true, skills: true, statistics: true },
          lastSyncedAt: null,
          lastSyncedByDevice: null,
          lastError: null,
        },
        syncRevision: 1,
        activeRemote: null,
      },
      auth: {
        signedIn: true,
        user: { id: 'user_A', name: 'A', email: 'a@example.com', imageUrl: '' },
        getRelayToken: async () => makeJwt('user_A'),
        signOut: async () => { authSignOutCalls += 1; },
      },
    }), /disk full/);
    assert.equal(authSignOutCalls, 1, 'auth.signOut() MUST still run even when sync reset fails');
    assert.equal(beginCalls, 1, 'authoritative /connect/sign-out begin MUST run');
    assert.equal(completeCalls, 1, 'authoritative /connect/sign-out complete MUST release lock');
    const pending = readPendingConnectCleanup();
    assert.ok(pending, 'Pending cleanup must be persisted for retry');
    assert.equal(pending.accountId, 'user_A');
    assert.ok(!pending.steps.syncReset);
    assert.equal(pending.steps.unlinked, true);
    assert.equal(pending.steps.proxyCleared, true);
    assert.equal(pending.steps.authSignedOut, true);
    assert.equal(pendingCleanupAppliesTo(pending, 'env-local-7', true, 'user_A'), true, 'Pending cleanup applies to the same account & env');
    assert.equal(pendingCleanupAppliesTo(pending, 'env-local-7', false, null), true, 'Pending cleanup remains retryable while signed out on same env');
    assert.equal(pendingCleanupAppliesTo(pending, 'env-local-7', true, 'user_B'), false, 'Pending cleanup must NOT apply to a different signed-in account');
    assert.equal(pendingCleanupAppliesTo(pending, 'env-other', true, 'user_A'), false, 'Pending cleanup must NOT apply to a different environment');
    clearPendingConnectCleanup();
  } finally {
    await connectUnlink503.close();
    await connectRevoke.close();
    await connectSignout.close();
    await connectA.close();
    await connectB.close();
    await appA.close();
    await appB.close();
    await appSignout.close();
    await runtimeA.workspace.close();
    await runtimeB.workspace.close();
    await runtimeSignout.workspace.close();
    runtimeA.store.close();
    runtimeB.store.close();
    runtimeSignout.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 8 regressions: account guards on destructive routes, OAuth disk-removal retry, Browser Clerk sign-out hold vs relink, concurrent recovery vs revocation, fresh-browser merge reactivation, activation vs concurrent clear, intervening quick-note merge, overlapping unlinks, quick-note reorder preservation, transient auth loadError baseline safety, and failed skill unlink reconciliation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-pass8-'));
  const dirGuard = path.join(dir, 'guard');
  const dirRace = path.join(dir, 'race');
  const dirOverlap = path.join(dir, 'overlap');
  const dirSync = path.join(dir, 'sync');
  const dirAct = path.join(dir, 'act');
  const memDirSync = path.join(dirSync, 'mem');
  const skillsDirSync = path.join(dirSync, 'skills');
  const memDirAct = path.join(dirAct, 'mem');
  const skillsDirAct = path.join(dirAct, 'skills');
  for (const d of [dirGuard, dirRace, dirOverlap, dirSync, dirAct, memDirSync, skillsDirSync, memDirAct, skillsDirAct]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const runtimeGuard = await createRuntime(dirGuard);
  const runtimeSync = await createRuntime(dirSync);
  const runtimeAct = await createRuntime(dirAct);
  const memorySync = new Memory({ user: memDirSync });
  const skillsSync = new SkillLibrary({ builtin: path.join(dirSync, 'builtin'), user: skillsDirSync });
  const memoryAct = new Memory({ user: memDirAct });
  const skillsAct = new SkillLibrary({ builtin: path.join(dirAct, 'builtin'), user: skillsDirAct });

  const csrf = 'csrf-pass8';
  const relayUrl = 'https://relay.papilot.test';
  const relayKeys = generateEd25519Pem();
  const makeJwt = (sub: string) => {
    const hdr = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const pl = Buffer.from(JSON.stringify({ sub })).toString('base64url');
    return `${hdr}.${pl}.sig`;
  };
  const tokenA = makeJwt('user_A');
  const tokenB = makeJwt('user_B');

  const makeSupervisor = (): TunnelSupervisor & { applyConfigs: Array<RelayManagedEndpointRuntimeConfig | null> } => {
    const cloudflared: CloudflaredBinaryStatus = { available: true, executablePath: '/bin/cloudflared', version: '2026.1.0', source: 'path' };
    let status: TunnelRuntimeStatus = { state: 'disabled', pid: null, protocol: null, readyConnections: 0, tunnelId: null, tunnelName: null, error: null, cloudflared };
    const applyConfigs: Array<RelayManagedEndpointRuntimeConfig | null> = [];
    return {
      applyConfigs,
      status: () => status,
      installBinary: async () => cloudflared,
      applyConfig: async (cfg) => {
        applyConfigs.push(cfg);
        status = cfg
          ? { state: 'connected', pid: 100, protocol: 'http2', readyConnections: 4, tunnelId: 't1', tunnelName: 'p', error: null, cloudflared }
          : { state: 'disabled', pid: null, protocol: null, readyConnections: 0, tunnelId: null, tunnelName: null, error: null, cloudflared };
        return status;
      },
      close: async () => {
        status = { state: 'disabled', pid: null, protocol: null, readyConnections: 0, tunnelId: null, tunnelName: null, error: null, cloudflared };
      },
    };
  };

  // --- Guard + Browser Clerk hold service ---
  const guardConnectDir = path.join(dirGuard, 'connect');
  fs.mkdirSync(guardConnectDir, { recursive: true });
  fs.writeFileSync(path.join(guardConnectDir, 'oauth.json'), JSON.stringify({
    accessToken: tokenB,
    refreshToken: 'ref_B',
    expiresAtMs: Date.now() + 3600_000,
    user: { id: 'user_B', name: 'B', email: 'b@example.com', imageUrl: '' },
  }), 'utf8');
  let guardLinkCalls = 0;
  let guardDeleteCalls = 0;
  const connectGuard = new ConnectService({
    dataDir: dirGuard,
    version: '0.16.0',
    config: { enabled: true, relayUrl, clerkPublishableKey: 'pk_test_Y2xlcmsucGFwaWxvdC50ZXN0JA', clerkFrontendApiUrl: '', clerkJwtTemplate: 'papilot-relay', clerkOAuthClientId: '', hostedAppUrl: '' },
    getLocalOrigin: () => 'http://127.0.0.1:7571',
    tunnel: makeSupervisor(),
    store: runtimeGuard.store,
    fetcher: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(url);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (parsed.pathname === '/v1/client/environment-link-challenges') {
        return new Response(JSON.stringify({ challenge: 'c8', expiresAt: new Date(Date.now() + 60_000).toISOString() }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname === '/v1/client/environment-links' && method === 'POST') {
        guardLinkCalls += 1;
        return new Response(JSON.stringify({
          ok: true,
          cloudUserId: 'user_B',
          environmentId: connectGuard.identity.environmentId,
          endpoint: { httpBaseUrl: 'https://relay-guard.papilot.app', wsBaseUrl: 'wss://relay-guard.papilot.app', providerKind: 'cloudflare_tunnel' },
          endpointRuntime: { providerKind: 'cloudflare_tunnel', tunnelId: 'tun-g', tunnelName: 'p', tunnelToken: 'tok-g', originUrl: 'http://127.0.0.1:7571' },
          relayIssuer: relayUrl,
          environmentCredential: 'cred-g',
          cloudMintPublicKey: relayKeys.publicKeyPem,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname.startsWith('/v1/client/environment-links/') && method === 'DELETE') {
        guardDeleteCalls += 1;
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`Unexpected guard fetch: ${method} ${url}`);
    },
  });
  const appGuard = await buildApp({ store: runtimeGuard.store, workspace: runtimeGuard.workspace, manuscripts: runtimeGuard.manuscripts, changes: runtimeGuard.changes, serialGit: gitQueue(), dist: path.join(dirGuard, 'dist'), version: '0.16.0', connect: connectGuard, csrf, listener: { kind: 'local', port: 7571, publicOrigin: '', owner: '' } });

  // --- Concurrent recovery vs revocation service (P1 #4) ---
  const raceSup = makeSupervisor();
  let releaseRecovery!: () => void;
  let recoveryStarted!: () => void;
  const recoveryStartedPromise = new Promise<void>(resolve => { recoveryStarted = resolve; });
  let raceRevokeOnReg = false;
  const connectRace = new ConnectService({
    dataDir: dirRace,
    version: '0.16.0',
    config: { enabled: true, relayUrl, clerkPublishableKey: '', clerkFrontendApiUrl: '', clerkJwtTemplate: 'papilot-relay', clerkOAuthClientId: '', hostedAppUrl: '' },
    getLocalOrigin: () => 'http://127.0.0.1:7572',
    tunnel: raceSup,
    fetcher: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(url);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (parsed.pathname === '/v1/client/environment-link-challenges') {
        return new Response(JSON.stringify({ challenge: 'cr', expiresAt: new Date(Date.now() + 60_000).toISOString() }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname === '/v1/client/environment-links' && method === 'POST') {
        return new Response(JSON.stringify({
          ok: true,
          cloudUserId: 'user_R',
          environmentId: connectRace.identity.environmentId,
          endpoint: { httpBaseUrl: 'https://relay-race.papilot.app', wsBaseUrl: 'wss://relay-race.papilot.app', providerKind: 'cloudflare_tunnel' },
          endpointRuntime: { providerKind: 'cloudflare_tunnel', tunnelId: 'tun-r', tunnelName: 'p', tunnelToken: 'tok-r', originUrl: 'http://127.0.0.1:7572' },
          relayIssuer: relayUrl,
          environmentCredential: 'cred-r',
          cloudMintPublicKey: relayKeys.publicKeyPem,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname.endsWith('/tunnel/recovery') && method === 'POST') {
        if (!raceRevokeOnReg) {
          return new Response(JSON.stringify({ status: 'ready' }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ error: 'revoked' }), { status: 401, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname.endsWith('/tunnel') && method === 'POST') {
        recoveryStarted();
        await new Promise<void>(resolve => { releaseRecovery = resolve; });
        return new Response(JSON.stringify({
          endpoint: { httpBaseUrl: 'https://relay-race-new.papilot.app', wsBaseUrl: 'wss://relay-race-new.papilot.app', providerKind: 'cloudflare_tunnel' },
          endpointRuntime: { providerKind: 'cloudflare_tunnel', tunnelId: 'tun-r2', tunnelName: 'p', tunnelToken: 'tok-r2', originUrl: 'http://127.0.0.1:7572' },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`Unexpected race fetch: ${method} ${url}`);
    },
  });

  // --- Overlapping unlink service (P2 #8) ---
  let overlapDeleteCalls = 0;
  const connectOverlap = new ConnectService({
    dataDir: dirOverlap,
    version: '0.16.0',
    config: { enabled: true, relayUrl, clerkPublishableKey: '', clerkFrontendApiUrl: '', clerkJwtTemplate: 'papilot-relay', clerkOAuthClientId: '', hostedAppUrl: '' },
    getLocalOrigin: () => 'http://127.0.0.1:7573',
    tunnel: makeSupervisor(),
    fetcher: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(url);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (parsed.pathname === '/v1/client/environment-link-challenges') {
        return new Response(JSON.stringify({ challenge: 'co', expiresAt: new Date(Date.now() + 60_000).toISOString() }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname === '/v1/client/environment-links' && method === 'POST') {
        return new Response(JSON.stringify({
          ok: true,
          cloudUserId: 'user_O',
          environmentId: connectOverlap.identity.environmentId,
          endpoint: { httpBaseUrl: 'https://relay-overlap.papilot.app', wsBaseUrl: 'wss://relay-overlap.papilot.app', providerKind: 'cloudflare_tunnel' },
          endpointRuntime: { providerKind: 'cloudflare_tunnel', tunnelId: 'tun-o', tunnelName: 'p', tunnelToken: 'tok-o', originUrl: 'http://127.0.0.1:7573' },
          relayIssuer: relayUrl,
          environmentCredential: 'cred-o',
          cloudMintPublicKey: relayKeys.publicKeyPem,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname.startsWith('/v1/client/environment-links/') && method === 'DELETE') {
        overlapDeleteCalls += 1;
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`Unexpected overlap fetch: ${method} ${url}`);
    },
  });

  // --- Shared Settings Sync Relay mock for P1 #5, #6, #7, P2 #9, #11 ---
  let cloudVersion = 0;
  let cloudClearGen = 0;
  let cloudPayload: Record<string, unknown> | null = null;
  let onBeforePut: (() => void) | null = null;

  const mockSyncFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.startsWith(`${relayUrl}/v1/client/activity-sync`)) {
      return new Response(JSON.stringify(method === 'GET' ? { events: [], latestSeq: 0, totalCount: 0 } : { acceptedCount: 0, latestSeq: 0 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === `${relayUrl}/v1/client/settings-sync` && method === 'GET') {
      return new Response(JSON.stringify({
        version: cloudVersion,
        clearGeneration: cloudClearGen,
        payload: cloudPayload,
        updatedAt: cloudVersion > 0 ? new Date().toISOString() : null,
        updatedByDevice: cloudVersion > 0 ? 'Peer' : null,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url === `${relayUrl}/v1/client/settings-sync` && method === 'POST') {
      const hook = onBeforePut;
      onBeforePut = null;
      hook?.();
      const body = JSON.parse(String(init?.body ?? '{}')) as { expectedVersion: number; payload: Record<string, unknown> };
      if (body.expectedVersion !== cloudVersion) {
        return new Response(JSON.stringify({
          error: 'conflict',
          version: cloudVersion,
          clearGeneration: cloudClearGen,
          payload: cloudPayload,
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      cloudVersion += 1;
      cloudPayload = body.payload;
      return new Response(JSON.stringify({
        version: cloudVersion,
        clearGeneration: cloudClearGen,
        updatedAt: new Date().toISOString(),
        updatedByDevice: 'Device',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`Unexpected pass8 sync fetch: ${method} ${url}`);
  };

  const connectSync = new ConnectService({
    dataDir: dirSync,
    version: '0.16.0',
    config: { enabled: true, relayUrl, clerkPublishableKey: '', clerkFrontendApiUrl: '', clerkJwtTemplate: 'papilot-relay', clerkOAuthClientId: '', hostedAppUrl: '' },
    getLocalOrigin: () => 'http://127.0.0.1:7574',
    fetcher: mockSyncFetch,
    tunnel: makeSupervisor(),
    store: runtimeSync.store,
    getMemory: () => memorySync,
    skillLibrary: skillsSync,
  });
  const connectAct = new ConnectService({
    dataDir: dirAct,
    version: '0.16.0',
    config: { enabled: true, relayUrl, clerkPublishableKey: '', clerkFrontendApiUrl: '', clerkJwtTemplate: 'papilot-relay', clerkOAuthClientId: '', hostedAppUrl: '' },
    getLocalOrigin: () => 'http://127.0.0.1:7575',
    fetcher: mockSyncFetch,
    tunnel: makeSupervisor(),
    store: runtimeAct.store,
    getMemory: () => memoryAct,
    skillLibrary: skillsAct,
  });
  const appSync = await buildApp({ store: runtimeSync.store, workspace: runtimeSync.workspace, manuscripts: runtimeSync.manuscripts, changes: runtimeSync.changes, serialGit: gitQueue(), dist: path.join(dirSync, 'dist'), version: '0.16.0', connect: connectSync, csrf, listener: { kind: 'local', port: 7574, publicOrigin: '', owner: '' } });
  const appAct = await buildApp({ store: runtimeAct.store, workspace: runtimeAct.workspace, manuscripts: runtimeAct.manuscripts, changes: runtimeAct.changes, serialGit: gitQueue(), dist: path.join(dirAct, 'dist'), version: '0.16.0', connect: connectAct, csrf, listener: { kind: 'local', port: 7575, publicOrigin: '', owner: '' } });
  connectSync.bindSettingsSources({ store: runtimeSync.store, getMemory: () => memorySync, skillLibrary: skillsSync });
  connectAct.bindSettingsSources({ store: runtimeAct.store, getMemory: () => memoryAct, skillLibrary: skillsAct });

  try {
    // --- 1. P1 #1: Stale tab A cannot unlink or sign out user B ---
    await connectGuard.linkWithClerkToken({ clerkToken: tokenB, expectedUserId: 'user_B' });
    assert.equal(connectGuard.status().linked, true);
    const staleUnlink = await appGuard.inject({
      method: 'POST',
      url: '/api/connect/unlink',
      headers: { host: '127.0.0.1:7571', 'x-papilot-token': csrf },
      payload: { expectedUserId: 'user_A' },
    });
    assert.equal(staleUnlink.statusCode, 409, 'Stale tab A unlink must return 409 instead of falling back to B token');
    assert.equal(connectGuard.status().linked, true, 'User B link must survive stale tab A unlink');
    assert.equal(guardDeleteCalls, 0);

    const staleOAuthSignOut = await appGuard.inject({
      method: 'POST',
      url: '/api/connect/oauth/sign-out',
      headers: { host: '127.0.0.1:7571', 'x-papilot-token': csrf },
      payload: { expectedUserId: 'user_A' },
    });
    assert.equal(staleOAuthSignOut.statusCode, 409, 'Stale tab A oauth sign-out must return 409');
    assert.equal(connectGuard.oauth.getSession().user?.id, 'user_B', 'User B OAuth session must remain active');
    assert.equal(connectGuard.status().linked, true);

    // --- 2. P1 #3: Browser Clerk sign-out holds server lock across auth.signOut(), blocking concurrent Tab 2 relink ---
    const {
      clearPendingConnectCleanup,
      signOutConnectSession,
    } = await import('../src/web/connect/session-cleanup.ts');
    clearPendingConnectCleanup();
    let releaseClerkSignOut!: () => void;
    let clerkSignOutStarted!: () => void;
    const clerkSignOutStartedPromise = new Promise<void>(resolve => { clerkSignOutStarted = resolve; });
    const browserClerkSignOut = signOutConnectSession({
      api: (async (route: string, body?: unknown) => {
        const res = await appGuard.inject({
          method: 'POST',
          url: `/api${route}`,
          headers: { host: '127.0.0.1:7571', 'x-papilot-token': csrf },
          payload: (body ?? {}) as Record<string, unknown>,
        });
        const data = res.json();
        if (res.statusCode >= 400) {
          throw Object.assign(new Error(data.error || `HTTP ${res.statusCode}`), { status: res.statusCode });
        }
        return data;
      }) as <T = any>(route: string, body?: unknown) => Promise<T>,
      connect: {
        ...connectGuard.status(),
        remote: false,
        activeRemote: null,
      },
      auth: {
        signedIn: true,
        user: { id: 'user_B', name: 'B', email: 'b@example.com', imageUrl: '' },
        getRelayToken: async () => tokenB,
        signOut: async () => {
          clerkSignOutStarted();
          await new Promise<void>(resolve => { releaseClerkSignOut = resolve; });
        },
      },
    });
    await clerkSignOutStartedPromise;
    const linkCallsBeforeHold = guardLinkCalls;
    const tab2Relink = await appGuard.inject({
      method: 'POST',
      url: '/api/connect/link',
      headers: { host: '127.0.0.1:7571', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenB, expectedUserId: 'user_B' },
    });
    assert.equal(tab2Relink.statusCode, 409, 'Tab 2 relink during Browser Clerk sign-out MUST be rejected 409');
    assert.equal(guardLinkCalls, linkCallsBeforeHold);
    releaseClerkSignOut();
    await browserClerkSignOut;
    assert.equal(connectGuard.status().linked, false, 'Computer must remain unlinked after Browser Clerk sign-out');

    // --- 3. P1 #2: Device OAuth credential-removal retry invokes /connect/oauth/sign-out even when auth.signedIn is false ---
    let oauthRetryCalls = 0;
    let oauthRetryAccount: string | undefined;
    await signOutConnectSession({
      api: (async (route: string, body?: unknown) => {
        if (route === '/connect/oauth/sign-out') {
          oauthRetryCalls += 1;
          oauthRetryAccount = (body as { expectedUserId?: string })?.expectedUserId;
          return { ok: true };
        }
        return {};
      }) as <T = any>(route: string, body?: unknown) => Promise<T>,
      connect: {
        ...connectGuard.status(),
        clerkPublishableKey: 'pk_live_Y2xlcmsucGFwaWxvdC5haSQ', // forces Device OAuth path
        remote: false,
        activeRemote: null,
      },
      auth: {
        signedIn: false, // in-memory session already cleared after prior disk failure!
        user: null,
        getRelayToken: async () => { throw new Error('signed out'); },
        signOut: async () => undefined,
      },
      accountId: 'user_A',
      initialSteps: { unlinked: true, proxyCleared: true, syncReset: true, authSignedOut: false },
    });
    assert.equal(oauthRetryCalls, 1, 'Device OAuth retry MUST call /connect/oauth/sign-out even when auth.signedIn is false');
    assert.equal(oauthRetryAccount, 'user_A', 'Device OAuth retry MUST pass expectedUserId guard');

    // --- 4. P1 #4: Concurrent recovery cannot undo revocation ---
    await connectRace.linkWithClerkToken({ clerkToken: makeJwt('user_R') });
    await new Promise(resolve => setTimeout(resolve, 10));
    raceRevokeOnReg = true;
    const recoveryPromise = connectRace.recoverManagedTunnel();
    await recoveryStartedPromise;
    const regResult = await connectRace.registerManagedTunnelRecovery();
    assert.equal(regResult, 'revoked');
    const applyCountAfterRevoke = raceSup.applyConfigs.length;
    releaseRecovery();
    await recoveryPromise;
    assert.equal(connectRace.status().linkRevoked, true, 'Revocation MUST survive concurrent recovery resolving later');
    assert.equal(raceSup.applyConfigs.length, applyCountAfterRevoke, 'Concurrent recovery MUST NOT restart tunnel after revocation');

    // --- 5. P2 #8: Overlapping unlink() calls coalesce cleanly and issue Relay DELETE ---
    await connectOverlap.linkWithClerkToken({ clerkToken: makeJwt('user_O') });
    overlapDeleteCalls = 0;
    await Promise.all([
      connectOverlap.unlink({ clerkToken: makeJwt('user_O') }),
      connectOverlap.unlink({ clerkToken: makeJwt('user_O') }),
    ]);
    assert.equal(overlapDeleteCalls, 1, 'Overlapping unlink() calls must issue Relay DELETE instead of dropping cleanup');

    // --- 6. P1 #5: Re-enabling sync with merge from a fresh browser hydrates cloud preferences instead of erasing them ---
    const { clearClientSyncBaseline, runSettingsSync, shouldClearClientSyncBaseline } = await import('../src/web/connect/settings-sync.ts');
    const { browserStorage } = await import('../src/web/storage.ts');
    const actV1 = await appSync.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7574', 'x-papilot-token': csrf },
      payload: {
        clerkToken: tokenA,
        mode: 'auto',
        activate: true,
        clientSettings: { 'papilot:theme': 'dark', 'papilot:language': 'zh-CN' },
      },
    });
    assert.equal(actV1.statusCode, 200, actV1.body);
    // Disable sync on backend (stays at v1 with dark theme)
    await appSync.inject({
      method: 'POST',
      url: '/api/connect/sync/config',
      headers: { host: '127.0.0.1:7574', 'x-papilot-token': csrf },
      payload: { enabled: false },
    });
    // Fresh browser with empty localStorage re-enables sync with merge!
    clearClientSyncBaseline();
    browserStorage.removeItem('papilot:theme');
    browserStorage.removeItem('papilot:language');
    const reactivateRes = await runSettingsSync({
      api: (async (route: string, body?: unknown) => {
        const res = await appSync.inject({
          method: 'POST',
          url: `/api${route}`,
          headers: { host: '127.0.0.1:7574', 'x-papilot-token': csrf },
          payload: (body ?? {}) as Record<string, unknown>,
        });
        return res.json();
      }) as <T = any>(route: string, body?: unknown) => Promise<T>,
      clerkToken: tokenA,
      accountId: 'user_A',
      mode: 'auto',
      strategy: 'merge',
      activate: true,
    });
    assert.equal(reactivateRes.appliedClientSettings?.['papilot:theme'], 'dark', 'Fresh browser merge reactivation MUST hydrate dark theme');
    assert.equal((cloudPayload as unknown as { preferences?: { client?: Record<string, unknown> } } | null)?.preferences?.client?.['papilot:theme'], 'dark', 'Fresh browser merge reactivation must NOT erase cloud theme to null');
    assert.equal(browserStorage.getItem('papilot:theme'), 'dark');
    clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });

    // --- 7. P2 #10: Transient auth loadError does NOT clear browser sync baseline ---
    assert.equal(
      shouldClearClientSyncBaseline(connectSync.status(), { configured: true, loaded: true, loadError: 'timeout', signedIn: false }),
      false,
      'Transient session error must NOT clear browser baseline',
    );
    assert.equal(
      shouldClearClientSyncBaseline(connectSync.status(), { configured: true, loaded: true, signedIn: false }),
      true,
      'Confirmed sign-out clears browser baseline',
    );

    // --- 8. P1 #7 & P2 #9: Intervening quick-note edit merges per ID without deleting peer C, and unilateral local reorder is preserved ---
    const qA = { id: 'qa', label: 'A', instruction: 'A' };
    const qB = { id: 'qb', label: 'B', instruction: 'B' };
    const qC = { id: 'qc', label: 'C', instruction: 'C' };
    const qD = { id: 'qd', label: 'D', instruction: 'D' };
    runtimeSync.store.savePreference('quick-notes', [qA]);
    await appSync.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7574', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenA, mode: 'push' },
    });
    // Peer adds C -> cloud has [A, C]; local adds B -> [A, B]; during PUT local ALSO adds D -> [A, B, D]!
    cloudVersion += 1;
    cloudPayload = { ...(cloudPayload ?? {}), quickNotes: [qA, qC] };
    runtimeSync.store.savePreference('quick-notes', [qA, qB]);
    onBeforePut = () => {
      runtimeSync.store.savePreference('quick-notes', [qA, qB, qD]);
    };
    const interveningRes = await appSync.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7574', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenA, mode: 'auto' },
    });
    assert.equal(interveningRes.statusCode, 200, interveningRes.body);
    assert.equal(interveningRes.json().hasPendingLocalChanges, true);
    const localAfterIntervening = (runtimeSync.store.preference('quick-notes') as Array<{ id: string }>).map(n => n.id);
    assert.deepEqual(localAfterIntervening, ['qa', 'qc', 'qb', 'qd'], 'Local disk must preserve BOTH peer C and intervening local D');
    const followupPush = await appSync.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7574', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenA, mode: 'push' },
    });
    assert.equal(followupPush.statusCode, 200);
    const cloudAfterFollowup = ((cloudPayload as { quickNotes?: Array<{ id: string }> }).quickNotes ?? []).map(n => n.id);
    assert.deepEqual(cloudAfterFollowup, ['qa', 'qc', 'qb', 'qd'], 'Follow-up push must keep peer C alongside local D');

    // Unilateral local reorder [B, A] survives unrelated peer update (P2 #9)
    runtimeSync.store.savePreference('quick-notes', [qA, qB]);
    await appSync.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7574', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenA, mode: 'push' },
    });
    runtimeSync.store.savePreference('quick-notes', [qB, qA]);
    cloudVersion += 1;
    cloudPayload = { ...(cloudPayload ?? {}), memory: 'unrelated peer change' };
    const reorderMerge = await appSync.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7574', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenA, mode: 'auto' },
    });
    assert.equal(reorderMerge.statusCode, 200);
    assert.deepEqual(
      ((cloudPayload as { quickNotes?: Array<{ id: string }> }).quickNotes ?? []).map(n => n.id),
      ['qb', 'qa'],
      'Unilateral local quick-note reorder must survive 3-way merge',
    );

    // --- 9. P2 #11: Failed local skill unlink (non-ENOENT) retains pending reconciliation instead of resurrecting deleted cloud skill ---
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      skillsSync.save('user', 'ephemeral-skill', '---\nname: Ephemeral\ndescription: Ephemeral.\n---\nBody.', undefined);
      await appSync.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7574', 'x-papilot-token': csrf },
        payload: { clerkToken: tokenA, mode: 'push' },
      });
      assert.ok((cloudPayload as { skills?: Record<string, string> }).skills?.['ephemeral-skill']);
      // Peer deletes ephemeral-skill, while local skill directory denies unlink (0500)!
      cloudVersion += 1;
      cloudPayload = { ...(cloudPayload ?? {}), skills: {} };
      const skillFolder = path.join(skillsDirSync, 'ephemeral-skill');
      const lockTarget = fs.existsSync(skillFolder) ? skillFolder : skillsDirSync;
      fs.chmodSync(lockTarget, 0o500);
      try {
        const failedDelPull = await appSync.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7574', 'x-papilot-token': csrf },
          payload: { clerkToken: tokenA, mode: 'pull' },
        });
        assert.equal(failedDelPull.statusCode, 200);
        assert.ok(failedDelPull.json().state.lastError, 'Failed local skill deletion must record warning');
      } finally {
        fs.chmodSync(lockTarget, 0o700);
      }
      // After permissions recover, next sync deletes the local skill cleanly and MUST NOT resurrect it in cloud!
      const recoveredSync = await appSync.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7574', 'x-papilot-token': csrf },
        payload: { clerkToken: tokenA, mode: 'auto' },
      });
      assert.equal(recoveredSync.statusCode, 200);
      assert.equal((cloudPayload as { skills?: Record<string, string> }).skills?.['ephemeral-skill'], undefined, 'Deleted skill must NOT be resurrected in cloud after failed unlink recovers');
    }

    // --- 10. P1 #6: Concurrent cloud clear during activation aborts with 409 instead of recreating over tombstone ---
    fs.writeFileSync(path.join(memDirAct, 'memory.md'), 'local act', 'utf8');
    onBeforePut = () => {
      // Another device clears cloud data between GET and PUT!
      cloudVersion += 1;
      cloudClearGen += 1;
      cloudPayload = null;
    };
    const actVsClear = await appAct.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7575', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenA, mode: 'auto', strategy: 'merge', activate: true },
    });
    assert.equal(actVsClear.statusCode, 409, `Activation hitting concurrent cloud clear must return 409 (got ${actVsClear.statusCode}: ${actVsClear.body})`);
    assert.equal(cloudPayload, null, 'Cloud tombstone MUST remain cleared instead of being reversed by activation');
    assert.equal(connectAct.sync.status().enabled, false, 'Sync must remain disabled until user confirms again');
  } finally {
    await connectGuard.close();
    await connectRace.close();
    await connectOverlap.close();
    await connectSync.close();
    await connectAct.close();
    await appGuard.close();
    await appSync.close();
    await appAct.close();
    await runtimeGuard.workspace.close();
    await runtimeSync.workspace.close();
    await runtimeAct.workspace.close();
    runtimeGuard.store.close();
    runtimeSync.store.close();
    runtimeAct.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 9 regressions: stale sync 409 guards, sign-out hold blocking remote switch & sync activation, Clerk retry revalidating relinked state, decoupled per-account pending Relay unlink, preview clearGeneration guard, replacement link vs stale recovery, OAuth sign-out retrying failed Relay DELETE without active link, and replace-local failed skill deletion persistence', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-pass9-'));
  const dirMain = path.join(dir, 'main');
  const dirReplace = path.join(dir, 'replace');
  const dirOAuth503 = path.join(dir, 'oauth503');
  const dirReplaceLocal = path.join(dir, 'replacelocal');
  const memMain = path.join(dirMain, 'mem');
  const skillsMain = path.join(dirMain, 'skills');
  const memRL = path.join(dirReplaceLocal, 'mem');
  const skillsRL = path.join(dirReplaceLocal, 'skills');
  for (const d of [dirMain, dirReplace, dirOAuth503, dirReplaceLocal, memMain, skillsMain, memRL, skillsRL]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const runtimeMain = await createRuntime(dirMain);
  const runtimeOAuth503 = await createRuntime(dirOAuth503);
  const runtimeRL = await createRuntime(dirReplaceLocal);
  const memoryMain = new Memory({ user: memMain });
  const skillsLibMain = new SkillLibrary({ builtin: path.join(dirMain, 'builtin'), user: skillsMain });
  const memoryRL = new Memory({ user: memRL });
  const skillsLibRL = new SkillLibrary({ builtin: path.join(dirReplaceLocal, 'builtin'), user: skillsRL });

  const csrf = 'csrf-pass9';
  const relayUrl = 'https://relay.papilot.test';
  const relayKeys = generateEd25519Pem();
  const makeJwt = (sub: string) => {
    const hdr = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const pl = Buffer.from(JSON.stringify({ sub })).toString('base64url');
    return `${hdr}.${pl}.sig`;
  };
  const tokenA = makeJwt('user_A');
  const tokenB = makeJwt('user_B');

  const makeSupervisor = (): TunnelSupervisor & { applied: Array<RelayManagedEndpointRuntimeConfig | null> } => {
    const cloudflared: CloudflaredBinaryStatus = { available: true, executablePath: '/bin/cloudflared', version: '2026.1.0', source: 'path' };
    let status: TunnelRuntimeStatus = { state: 'disabled', pid: null, protocol: null, readyConnections: 0, tunnelId: null, tunnelName: null, error: null, cloudflared };
    const applied: Array<RelayManagedEndpointRuntimeConfig | null> = [];
    return {
      applied,
      status: () => status,
      installBinary: async () => cloudflared,
      applyConfig: async (cfg) => {
        applied.push(cfg);
        status = cfg
          ? { state: 'connected', pid: 200, protocol: 'http2', readyConnections: 4, tunnelId: cfg.tunnelId ?? null, tunnelName: 'p', error: null, cloudflared }
          : { state: 'disabled', pid: null, protocol: null, readyConnections: 0, tunnelId: null, tunnelName: null, error: null, cloudflared };
        return status;
      },
      close: async () => {
        status = { state: 'disabled', pid: null, protocol: null, readyConnections: 0, tunnelId: null, tunnelName: null, error: null, cloudflared };
      },
    };
  };

  // --- Shared cloud sync state for Main & ReplaceLocal ---
  const cloudByUser = new Map<string, { version: number; clearGeneration: number; payload: Record<string, unknown> | null }>();
  const getCloud = (sub: string) => {
    let entry = cloudByUser.get(sub);
    if (!entry) {
      entry = { version: 0, clearGeneration: 0, payload: null };
      cloudByUser.set(sub, entry);
    }
    return entry;
  };
  const decodeAuthSub = (init?: RequestInit) => {
    const hdrs = new Headers(init?.headers);
    const tok = (hdrs.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const parts = tok.split('.');
    if (parts.length !== 3) return 'unknown';
    return (JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { sub: string }).sub;
  };

  let mainRelayDeleteCalls = 0;
  const mainConnectDir = path.join(dirMain, 'connect');
  fs.mkdirSync(mainConnectDir, { recursive: true });
  fs.writeFileSync(path.join(mainConnectDir, 'oauth.json'), JSON.stringify({
    accessToken: tokenB,
    refreshToken: 'ref_B',
    expiresAtMs: Date.now() + 3600_000,
    user: { id: 'user_B', name: 'B', email: 'b@example.com', imageUrl: '' },
  }), 'utf8');

  const connectMain = new ConnectService({
    dataDir: dirMain,
    version: '0.16.0',
    config: { enabled: true, relayUrl, clerkPublishableKey: 'pk_test_Y2xlcmsucGFwaWxvdC50ZXN0JA', clerkFrontendApiUrl: '', clerkJwtTemplate: 'papilot-relay', clerkOAuthClientId: '', hostedAppUrl: '' },
    getLocalOrigin: () => 'http://127.0.0.1:7671',
    tunnel: makeSupervisor(),
    store: runtimeMain.store,
    getMemory: () => memoryMain,
    skillLibrary: skillsLibMain,
    fetcher: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(url);
      const method = (init?.method ?? 'GET').toUpperCase();
      const sub = decodeAuthSub(init);
      if (parsed.pathname === '/v1/client/environment-link-challenges') {
        return new Response(JSON.stringify({ challenge: 'c9', expiresAt: new Date(Date.now() + 60_000).toISOString() }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname === '/v1/client/environment-links' && method === 'POST') {
        return new Response(JSON.stringify({
          ok: true,
          cloudUserId: sub,
          environmentId: connectMain.identity.environmentId,
          endpoint: { httpBaseUrl: 'https://relay-main.papilot.app', wsBaseUrl: 'wss://relay-main.papilot.app', providerKind: 'cloudflare_tunnel' },
          endpointRuntime: { providerKind: 'cloudflare_tunnel', tunnelId: `tun-${sub}`, tunnelName: 'p', tunnelToken: `tok-${sub}`, originUrl: 'http://127.0.0.1:7671' },
          relayIssuer: relayUrl,
          environmentCredential: `cred-${sub}-${Math.random()}`,
          cloudMintPublicKey: relayKeys.publicKeyPem,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname.startsWith('/v1/client/environment-links/') && method === 'DELETE') {
        mainRelayDeleteCalls += 1;
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname.endsWith('/tunnel/recovery')) {
        return new Response(JSON.stringify({ status: 'ready' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname === '/v1/client/activity-sync') {
        return new Response(JSON.stringify(method === 'GET' ? { events: [], latestSeq: 0, totalCount: 0 } : { acceptedCount: 0, latestSeq: 0 }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname === '/v1/client/settings-sync') {
        const c = getCloud(sub);
        if (method === 'GET') {
          return new Response(JSON.stringify({ version: c.version, clearGeneration: c.clearGeneration, payload: c.payload, updatedAt: c.version ? new Date().toISOString() : null, updatedByDevice: c.version ? 'Peer' : null }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (method === 'POST') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { expectedVersion: number; payload: Record<string, unknown> };
          if (body.expectedVersion !== c.version) {
            return new Response(JSON.stringify({ version: c.version, clearGeneration: c.clearGeneration, payload: c.payload }), { status: 409, headers: { 'content-type': 'application/json' } });
          }
          c.version += 1;
          c.payload = body.payload;
          return new Response(JSON.stringify({ version: c.version, clearGeneration: c.clearGeneration, updatedAt: new Date().toISOString(), updatedByDevice: 'Device' }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (method === 'DELETE') {
          c.version += 1;
          c.clearGeneration += 1;
          c.payload = null;
          return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
      }
      throw new Error(`Unexpected main fetch: ${method} ${url}`);
    },
  });
  const appMain = await buildApp({ store: runtimeMain.store, workspace: runtimeMain.workspace, manuscripts: runtimeMain.manuscripts, changes: runtimeMain.changes, serialGit: gitQueue(), dist: path.join(dirMain, 'dist'), version: '0.16.0', connect: connectMain, csrf, listener: { kind: 'local', port: 7671, publicOrigin: '', owner: '' } });
  connectMain.bindSettingsSources({ store: runtimeMain.store, getMemory: () => memoryMain, skillLibrary: skillsLibMain });

  // --- Replacement link vs stale recovery service (P2 #6) ---
  const replaceSup = makeSupervisor();
  let blockLinkB = false;
  let linkBStarted!: () => void;
  let linkBStartedPromise = new Promise<void>(resolve => { linkBStarted = resolve; });
  let releaseLinkB!: () => void;
  let recoveryResolveMode: '200' | '401' = '200';
  let recoveryAStarted!: () => void;
  let recoveryAStartedPromise = new Promise<void>(resolve => { recoveryAStarted = resolve; });
  let releaseRecoveryA!: () => void;
  let replaceLinkSeq = 0;
  const connectReplace = new ConnectService({
    dataDir: dirReplace,
    version: '0.16.0',
    config: { enabled: true, relayUrl, clerkPublishableKey: '', clerkFrontendApiUrl: '', clerkJwtTemplate: 'papilot-relay', clerkOAuthClientId: '', hostedAppUrl: '' },
    getLocalOrigin: () => 'http://127.0.0.1:7672',
    tunnel: replaceSup,
    fetcher: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(url);
      const method = (init?.method ?? 'GET').toUpperCase();
      const sub = decodeAuthSub(init);
      if (parsed.pathname === '/v1/client/environment-link-challenges') {
        return new Response(JSON.stringify({ challenge: `cr-${sub}`, expiresAt: new Date(Date.now() + 60_000).toISOString() }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname === '/v1/client/environment-links' && method === 'POST') {
        if (blockLinkB) {
          blockLinkB = false;
          linkBStarted();
          await new Promise<void>(resolve => { releaseLinkB = resolve; });
        }
        replaceLinkSeq += 1;
        return new Response(JSON.stringify({
          ok: true,
          cloudUserId: sub,
          environmentId: connectReplace.identity.environmentId,
          endpoint: { httpBaseUrl: `https://relay-${sub}-${replaceLinkSeq}.papilot.app`, wsBaseUrl: `wss://relay-${sub}-${replaceLinkSeq}.papilot.app`, providerKind: 'cloudflare_tunnel' },
          endpointRuntime: { providerKind: 'cloudflare_tunnel', tunnelId: `tun-${sub}-${replaceLinkSeq}`, tunnelName: 'p', tunnelToken: `tok-${sub}-${replaceLinkSeq}`, originUrl: 'http://127.0.0.1:7672' },
          relayIssuer: relayUrl,
          environmentCredential: `cred-${sub}-${replaceLinkSeq}`,
          cloudMintPublicKey: relayKeys.publicKeyPem,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname.endsWith('/tunnel/recovery')) {
        return new Response(JSON.stringify({ status: 'ready' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname.endsWith('/tunnel') && method === 'POST') {
        recoveryAStarted();
        await new Promise<void>(resolve => { releaseRecoveryA = resolve; });
        if (recoveryResolveMode === '401') {
          return new Response(JSON.stringify({ error: 'revoked' }), { status: 401, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({
          endpoint: { httpBaseUrl: 'https://relay-stale-A.papilot.app', wsBaseUrl: 'wss://relay-stale-A.papilot.app', providerKind: 'cloudflare_tunnel' },
          endpointRuntime: { providerKind: 'cloudflare_tunnel', tunnelId: 'tun-stale-A', tunnelName: 'p', tunnelToken: 'tok-stale-A', originUrl: 'http://127.0.0.1:7672' },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`Unexpected replace fetch: ${method} ${url}`);
    },
  });

  // --- Device OAuth 503 retry service (P2 #7 + P1 #4) ---
  let oauth503FailDelete = true;
  let oauth503DeleteCalls = 0;
  const oauth503Dir = path.join(dirOAuth503, 'connect');
  fs.mkdirSync(oauth503Dir, { recursive: true });
  const writeOAuthSession = (sub: string, tok: string) => {
    fs.writeFileSync(path.join(oauth503Dir, 'oauth.json'), JSON.stringify({
      accessToken: tok,
      refreshToken: `ref_${sub}`,
      expiresAtMs: Date.now() + 3600_000,
      user: { id: sub, name: sub, email: `${sub}@example.com`, imageUrl: '' },
    }), 'utf8');
  };
  writeOAuthSession('user_A', tokenA);
  const connectOAuth503: ConnectService = new ConnectService({
    dataDir: dirOAuth503,
    version: '0.16.0',
    config: { enabled: true, relayUrl, clerkPublishableKey: '', clerkFrontendApiUrl: '', clerkJwtTemplate: 'papilot-relay', clerkOAuthClientId: '', hostedAppUrl: '' },
    getLocalOrigin: () => 'http://127.0.0.1:7673',
    tunnel: makeSupervisor(),
    store: runtimeOAuth503.store,
    fetcher: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(url);
      const method = (init?.method ?? 'GET').toUpperCase();
      const sub = decodeAuthSub(init);
      if (parsed.pathname === '/v1/client/environment-link-challenges') {
        return new Response(JSON.stringify({ challenge: 'c503', expiresAt: new Date(Date.now() + 60_000).toISOString() }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname === '/v1/client/environment-links' && method === 'POST') {
        return new Response(JSON.stringify({
          ok: true,
          cloudUserId: sub,
          environmentId: connectOAuth503.identity.environmentId,
          endpoint: { httpBaseUrl: 'https://relay-503.papilot.app', wsBaseUrl: 'wss://relay-503.papilot.app', providerKind: 'cloudflare_tunnel' },
          endpointRuntime: { providerKind: 'cloudflare_tunnel', tunnelId: 'tun-503', tunnelName: 'p', tunnelToken: 'tok-503', originUrl: 'http://127.0.0.1:7673' },
          relayIssuer: relayUrl,
          environmentCredential: 'cred-503',
          cloudMintPublicKey: relayKeys.publicKeyPem,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname.endsWith('/tunnel/recovery')) {
        return new Response(JSON.stringify({ status: 'ready' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname.startsWith('/v1/client/environment-links/') && method === 'DELETE') {
        oauth503DeleteCalls += 1;
        if (oauth503FailDelete) {
          return new Response('unavailable', { status: 503 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`Unexpected oauth503 fetch: ${method} ${url}`);
    },
  });
  const appOAuth503 = await buildApp({ store: runtimeOAuth503.store, workspace: runtimeOAuth503.workspace, manuscripts: runtimeOAuth503.manuscripts, changes: runtimeOAuth503.changes, serialGit: gitQueue(), dist: path.join(dirOAuth503, 'dist'), version: '0.16.0', connect: connectOAuth503, csrf, listener: { kind: 'local', port: 7673, publicOrigin: '', owner: '' } });

  // --- Replace-local failed skill deletion service (P2 #8) ---
  const connectRL = new ConnectService({
    dataDir: dirReplaceLocal,
    version: '0.16.0',
    config: { enabled: true, relayUrl, clerkPublishableKey: '', clerkFrontendApiUrl: '', clerkJwtTemplate: 'papilot-relay', clerkOAuthClientId: '', hostedAppUrl: '' },
    getLocalOrigin: () => 'http://127.0.0.1:7674',
    tunnel: makeSupervisor(),
    store: runtimeRL.store,
    getMemory: () => memoryRL,
    skillLibrary: skillsLibRL,
    fetcher: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(url);
      const method = (init?.method ?? 'GET').toUpperCase();
      const sub = decodeAuthSub(init);
      if (parsed.pathname === '/v1/client/activity-sync') {
        return new Response(JSON.stringify(method === 'GET' ? { events: [], latestSeq: 0, totalCount: 0 } : { acceptedCount: 0, latestSeq: 0 }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (parsed.pathname === '/v1/client/settings-sync') {
        const c = getCloud(sub);
        if (method === 'GET') {
          return new Response(JSON.stringify({ version: c.version, clearGeneration: c.clearGeneration, payload: c.payload, updatedAt: c.version ? new Date().toISOString() : null, updatedByDevice: 'Peer' }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (method === 'POST') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { expectedVersion: number; payload: Record<string, unknown> };
          c.version += 1;
          c.payload = body.payload;
          return new Response(JSON.stringify({ version: c.version, clearGeneration: c.clearGeneration, updatedAt: new Date().toISOString(), updatedByDevice: 'Device' }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
      }
      throw new Error(`Unexpected RL fetch: ${method} ${url}`);
    },
  });
  const appRL = await buildApp({ store: runtimeRL.store, workspace: runtimeRL.workspace, manuscripts: runtimeRL.manuscripts, changes: runtimeRL.changes, serialGit: gitQueue(), dist: path.join(dirReplaceLocal, 'dist'), version: '0.16.0', connect: connectRL, csrf, listener: { kind: 'local', port: 7674, publicOrigin: '', owner: '' } });
  connectRL.bindSettingsSources({ store: runtimeRL.store, getMemory: () => memoryRL, skillLibrary: skillsLibRL });

  try {
    // --- 1. P1 #1: Stale A sync requests rejected 409 while B is active ---
    skillsLibMain.save('user', 'b-private-skill', '---\nname: BPrivate\ndescription: B private.\n---\nSecret B.', undefined);
    const actB = await appMain.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7671', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenB, expectedUserId: 'user_B', mode: 'auto', activate: true },
    });
    assert.equal(actB.statusCode, 200, actB.body);
    assert.equal(connectMain.sync.status().enabled, true);

    const stalePreviewA = await appMain.inject({
      method: 'POST',
      url: '/api/connect/sync/preview',
      headers: { host: '127.0.0.1:7671', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenA },
    });
    assert.equal(stalePreviewA.statusCode, 409, 'Stale A preview must be rejected 409 while B OAuth is active');

    const stalePullA = await appMain.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7671', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenA, mode: 'pull' },
    });
    assert.equal(stalePullA.statusCode, 409, 'Stale A pull must return 409 and NOT disable B sync');
    assert.equal(connectMain.sync.status().enabled, true, 'B sync MUST stay enabled after stale A pull');

    const staleActA = await appMain.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7671', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenA, mode: 'auto', activate: true },
    });
    assert.equal(staleActA.statusCode, 409, 'Stale A activation must return 409');
    assert.equal(getCloud('user_A').payload, null, 'B local skills must NEVER be uploaded to A');

    const staleClearA = await appMain.inject({
      method: 'POST',
      url: '/api/connect/sync/clear',
      headers: { host: '127.0.0.1:7671', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenA },
    });
    assert.equal(staleClearA.statusCode, 409, 'Stale A clear must return 409 and NOT reset B cursor');
    assert.equal(connectMain.sync.status().enabled, true);

    // --- 2. P1 #5: Cloud clear between preview and confirmation returns 409 and does NOT reverse tombstone ---
    const cloudB = getCloud('user_B');
    cloudB.version = 1;
    cloudB.clearGeneration = 0;
    cloudB.payload = { schemaVersion: 1, preferences: { client: { 'papilot:theme': 'dark' }, server: {} }, shortcuts: { client: {} }, memory: 'v1', skills: {} };
    connectMain.sync.resetSyncCursor();
    const previewB = await appMain.inject({
      method: 'POST',
      url: '/api/connect/sync/preview',
      headers: { host: '127.0.0.1:7671', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenB, expectedUserId: 'user_B' },
    });
    assert.equal(previewB.statusCode, 200);
    assert.equal(previewB.json().clearGeneration, 0);
    // Peer clears cloud between preview and confirm!
    cloudB.version = 2;
    cloudB.clearGeneration = 1;
    cloudB.payload = null;
    const staleConfirmB = await appMain.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7671', 'x-papilot-token': csrf },
      payload: {
        clerkToken: tokenB,
        expectedUserId: 'user_B',
        expectedClearGeneration: previewB.json().clearGeneration,
        mode: 'auto',
        strategy: 'merge',
        activate: true,
      },
    });
    assert.equal(staleConfirmB.statusCode, 409, 'Activation after pre-confirmation cloud clear must return 409');
    assert.equal(cloudB.payload, null, 'Cloud tombstone MUST stay cleared');
    assert.equal(connectMain.sync.status().enabled, false);

    // --- 3. P1 #2: Browser sign-out hold blocks remote switch AND sync activation ---
    const beginHold = await appMain.inject({
      method: 'POST',
      url: '/api/connect/sign-out',
      headers: { host: '127.0.0.1:7671', 'x-papilot-token': csrf },
      payload: { phase: 'begin', expectedUserId: 'user_B', clerkToken: tokenB },
    });
    assert.equal(beginHold.statusCode, 200);
    const holdLockId = beginHold.json().lockId as string;
    const blockedSwitch = await appMain.inject({
      method: 'POST',
      url: '/api/connect/remote/switch',
      headers: { host: '127.0.0.1:7671', 'x-papilot-token': csrf },
      payload: { environmentId: 'env-remote-peer', clerkToken: tokenB, expectedUserId: 'user_B' },
    });
    assert.equal(blockedSwitch.statusCode, 409, 'Remote switch during sign-out hold MUST be rejected 409');
    const blockedSyncAct = await appMain.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7671', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenB, expectedUserId: 'user_B', mode: 'auto', activate: true },
    });
    assert.equal(blockedSyncAct.statusCode, 409, 'Sync activation during sign-out hold MUST be rejected 409');
    const blockedSyncEnable = await appMain.inject({
      method: 'POST',
      url: '/api/connect/sync/config',
      headers: { host: '127.0.0.1:7671', 'x-papilot-token': csrf },
      payload: { enabled: true, expectedUserId: 'user_B' },
    });
    assert.equal(blockedSyncEnable.statusCode, 409, 'Sync enable during sign-out hold MUST be rejected 409');
    await appMain.inject({
      method: 'POST',
      url: '/api/connect/sign-out',
      headers: { host: '127.0.0.1:7671', 'x-papilot-token': csrf },
      payload: { phase: 'complete', lockId: holdLockId },
    });

    // --- 4. P1 #3: Retrying failed Clerk sign-out revalidates live state and tears down relinked computer ---
    await connectMain.linkWithClerkToken({ clerkToken: tokenB, expectedUserId: 'user_B' });
    assert.equal(connectMain.status().linked, true);
    const { signOutConnectSession, clearPendingConnectCleanup } = await import('../src/web/connect/session-cleanup.ts');
    clearPendingConnectCleanup();
    mainRelayDeleteCalls = 0;
    await signOutConnectSession({
      api: (async (route: string, body?: unknown) => {
        const res = await appMain.inject({
          method: 'POST',
          url: `/api${route}`,
          headers: { host: '127.0.0.1:7671', 'x-papilot-token': csrf },
          payload: (body ?? {}) as Record<string, unknown>,
        });
        const data = res.json();
        if (res.statusCode >= 400) throw Object.assign(new Error(data.error || `HTTP ${res.statusCode}`), { status: res.statusCode });
        return data;
      }) as <T = any>(route: string, body?: unknown) => Promise<T>,
      connect: { ...connectMain.status(), remote: false, activeRemote: null },
      auth: {
        signedIn: true,
        user: { id: 'user_B', name: 'B', email: 'b@example.com', imageUrl: '' },
        getRelayToken: async () => tokenB,
        signOut: async () => undefined,
      },
      accountId: 'user_B',
      // Persisted steps from Attempt 1 where server cleanup had succeeded before Clerk signOut failed,
      // and Tab 2 relinked the computer in between!
      initialSteps: { unlinked: true, proxyCleared: true, syncReset: true, authSignedOut: false },
    });
    assert.equal(connectMain.status().linked, false, 'Retry MUST re-unlink a computer that relinked after Attempt 1');
    assert.equal(mainRelayDeleteCalls, 1, 'Retry MUST fetch token and delete relinked Relay allocation');

    // --- 5. P1 #4 & P2 #7: A's pending Relay unlink does NOT block B's sign-out, AND A's re-sign-in retries Relay DELETE without active link ---
    await connectOAuth503.linkWithClerkToken({ clerkToken: tokenA, expectedUserId: 'user_A' });
    assert.equal(connectOAuth503.status().linked, true);
    // Attempt 1: Device OAuth sign-out hits Relay DELETE 503 -> local link cleared, oauth.json cleared, pendingRelayUnlinks['user_A'] kept!
    const failSignOutA = await appOAuth503.inject({
      method: 'POST',
      url: '/api/connect/oauth/sign-out',
      headers: { host: '127.0.0.1:7673', 'x-papilot-token': csrf },
      payload: { expectedUserId: 'user_A' },
    });
    assert.equal(failSignOutA.statusCode, 500);
    assert.equal(oauth503DeleteCalls, 1);
    assert.equal(connectOAuth503.status().linked, false);
    assert.equal(connectOAuth503.hasPendingRelayUnlinkFor('user_A'), true);

    // Account B signs in (simulated OAuth session B) and signs out -> MUST succeed 200 (NOT 409!) and preserve A's pending cleanup!
    (connectOAuth503.oauth as unknown as { account: unknown }).account = {
      accessToken: tokenB,
      refreshToken: 'ref_B',
      expiresAtMs: Date.now() + 3600_000,
      user: { id: 'user_B', name: 'B', email: 'b@example.com', imageUrl: '' },
    };
    writeOAuthSession('user_B', tokenB);
    const signOutB = await appOAuth503.inject({
      method: 'POST',
      url: '/api/connect/oauth/sign-out',
      headers: { host: '127.0.0.1:7673', 'x-papilot-token': csrf },
      payload: { expectedUserId: 'user_B' },
    });
    assert.equal(signOutB.statusCode, 200, `Account B sign-out must NOT be blocked by A pending unlink (got ${signOutB.statusCode}: ${signOutB.body})`);
    assert.equal(fs.existsSync(path.join(oauth503Dir, 'oauth.json')), false, 'Account B oauth.json must be removed');
    assert.equal(connectOAuth503.hasPendingRelayUnlinkFor('user_A'), true, 'Account A pending Relay unlink must still be preserved');

    // Now Relay recovers and Account A signs back in -> A's sign-out obtains A's token despite activeLink=null and succeeds!
    oauth503FailDelete = false;
    (connectOAuth503.oauth as unknown as { account: unknown }).account = {
      accessToken: tokenA,
      refreshToken: 'ref_A',
      expiresAtMs: Date.now() + 3600_000,
      user: { id: 'user_A', name: 'A', email: 'a@example.com', imageUrl: '' },
    };
    writeOAuthSession('user_A', tokenA);
    const retrySignOutA = await appOAuth503.inject({
      method: 'POST',
      url: '/api/connect/oauth/sign-out',
      headers: { host: '127.0.0.1:7673', 'x-papilot-token': csrf },
      payload: { expectedUserId: 'user_A' },
    });
    assert.equal(retrySignOutA.statusCode, 200, `Account A retry sign-out must succeed (got ${retrySignOutA.statusCode}: ${retrySignOutA.body})`);
    assert.equal(oauth503DeleteCalls, 2, 'Account A retry MUST obtain token and issue Relay DELETE even without active link');
    assert.equal(connectOAuth503.hasPendingRelayUnlinkFor('user_A'), false);

    // --- 6. P2 #6: Old recovery against Link 1 cannot overwrite OR revoke replacement Link 2 ---
    // Case 6a: Old recovery resolves with 200 after replacement Link 2 commits
    await connectReplace.linkWithClerkToken({ clerkToken: tokenA });
    blockLinkB = true;
    const linkBPromise = connectReplace.linkWithClerkToken({ clerkToken: tokenA });
    await linkBStartedPromise;
    // Start recovery while Link 2 is awaiting Relay (Link 1 is still on disk, same generation!)
    recoveryResolveMode = '200';
    const staleRec200 = connectReplace.recoverManagedTunnel();
    await recoveryAStartedPromise;
    // Let Link 2 commit!
    releaseLinkB();
    await linkBPromise;
    assert.equal(connectReplace.status().cloudUserId, 'user_A');
    assert.equal(connectReplace.status().tunnelUrl, 'https://relay-user_a-2.papilot.app');
    const appliedAfterB = replaceSup.applied.length;
    // Now resolve stale recovery from Link 1 with 200!
    releaseRecoveryA();
    await staleRec200;
    assert.equal(connectReplace.status().tunnelUrl, 'https://relay-user_a-2.papilot.app', 'Stale recovery 200 from previous link MUST NOT overwrite replacement link tunnel');
    assert.equal(replaceSup.applied.length, appliedAfterB, 'Stale recovery 200 from previous link MUST NOT restart tunnel with stale config');

    // Case 6b: Old recovery resolves with 401 after Link 3 commits -> MUST NOT revoke Link 3!
    linkBStartedPromise = new Promise<void>(resolve => { linkBStarted = resolve; });
    recoveryAStartedPromise = new Promise<void>(resolve => { recoveryAStarted = resolve; });
    blockLinkB = true;
    const linkB2Promise = connectReplace.linkWithClerkToken({ clerkToken: tokenA });
    await linkBStartedPromise;
    recoveryResolveMode = '401';
    const staleRec401 = connectReplace.recoverManagedTunnel();
    await recoveryAStartedPromise;
    releaseLinkB();
    await linkB2Promise;
    assert.equal(connectReplace.status().cloudUserId, 'user_A');
    assert.equal(connectReplace.status().tunnelUrl, 'https://relay-user_a-3.papilot.app');
    assert.equal(connectReplace.status().linkRevoked, false);
    releaseRecoveryA();
    await assert.rejects(staleRec401, /revoked|401/i);
    assert.equal(connectReplace.status().linkRevoked, false, 'Stale recovery 401 from previous link MUST NOT revoke replacement link');

    // --- 7. P2 #8 & Pass 10: Failed skill deletion during replace-local ("Use cloud") retries ONLY the failed ID,
    // NEVER resurrects it, and NEVER queues a newly created local skill for deletion ---
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const rlCloud = getCloud('user_RL');
      rlCloud.version = 1;
      rlCloud.clearGeneration = 0;
      rlCloud.payload = {
        schemaVersion: 1,
        preferences: { client: {}, server: {} },
        shortcuts: { client: {} },
        memory: 'cloud-rl',
        skills: { 'cloud-skill': '---\nname: Cloud\ndescription: Cloud.\n---\nCloud skill.' },
      };
      skillsLibRL.save('user', 'unwanted-local', '---\nname: Unwanted\ndescription: Unwanted.\n---\nLocal only.', undefined);
      const unwantedDir = path.join(skillsRL, 'unwanted-local');
      const lockDir = fs.existsSync(unwantedDir) ? unwantedDir : skillsRL;
      fs.chmodSync(lockDir, 0o500);
      try {
        const replaceFail = await appRL.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7674', 'x-papilot-token': csrf },
          payload: { clerkToken: makeJwt('user_RL'), mode: 'auto', strategy: 'replace-local', activate: true },
        });
        assert.equal(replaceFail.statusCode, 200, replaceFail.body);
        assert.ok(replaceFail.json().state.lastError, 'Failed replace-local skill deletion must record warning');
      } finally {
        fs.chmodSync(lockDir, 0o700);
      }
      // User creates a brand-new local skill BEFORE the retry sync runs!
      skillsLibRL.save('user', 'newly-created-skill', '---\nname: NewlyCreated\ndescription: Brand new.\n---\nKeep me.', undefined);
      const afterRecover = await appRL.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7674', 'x-papilot-token': csrf },
        payload: { clerkToken: makeJwt('user_RL'), mode: 'auto' },
      });
      assert.equal(afterRecover.statusCode, 200, afterRecover.body);
      assert.equal(
        (rlCloud.payload as { skills?: Record<string, string> }).skills?.['unwanted-local'],
        undefined,
        'Unwanted local skill MUST NOT be uploaded to cloud after replace-local unlink recovers',
      );
      assert.equal(fs.existsSync(path.join(skillsRL, 'unwanted-local', 'SKILL.md')), false, 'Unwanted local skill MUST be deleted locally');
      assert.equal(fs.existsSync(path.join(skillsRL, 'newly-created-skill', 'SKILL.md')), true, 'Newly created local skill MUST NOT be deleted by replacement retry');
      assert.ok((rlCloud.payload as { skills?: Record<string, string> }).skills?.['newly-created-skill'], 'Newly created local skill MUST sync cleanly to cloud');
    }

    // --- 8. Pass 10 (P2 #9): Browser Clerk mode (no OAuth, no link) rejects delayed activation/preview from A
    // while B is synced — establish user_RL unconditionally so Windows/root CI exercises this check too. ---
    if (!connectRL.sync.status().enabled) {
      const rlCloud = getCloud('user_RL');
      rlCloud.version = 1;
      rlCloud.clearGeneration = 0;
      rlCloud.payload = {
        schemaVersion: 1,
        preferences: { client: {}, server: {} },
        shortcuts: { client: {} },
        memory: 'cloud-rl',
        skills: {},
      };
      const initRL = await appRL.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7674', 'x-papilot-token': csrf },
        payload: { clerkToken: makeJwt('user_RL'), mode: 'auto', strategy: 'merge', activate: true },
      });
      assert.equal(initRL.statusCode, 200, initRL.body);
    }
    const delayedBrowserActA = await appRL.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7674', 'x-papilot-token': csrf },
      payload: { clerkToken: makeJwt('user_stale_browser'), expectedUserId: 'user_stale_browser', mode: 'auto', activate: true },
    });
    assert.equal(delayedBrowserActA.statusCode, 409, 'Delayed browser activation for another account MUST return 409 even without OAuth/link');
    assert.equal(getCloud('user_stale_browser').payload, null, 'Active user skills MUST NEVER be uploaded to stale browser account');
    assert.equal(connectRL.sync.status().enabled, true, 'Active user sync must stay enabled');
    const delayedBrowserPreviewA = await appRL.inject({
      method: 'POST',
      url: '/api/connect/sync/preview',
      headers: { host: '127.0.0.1:7674', 'x-papilot-token': csrf },
      payload: { clerkToken: makeJwt('user_stale_browser'), expectedUserId: 'user_stale_browser' },
    });
    assert.equal(delayedBrowserPreviewA.statusCode, 409, 'Delayed browser preview for another account MUST return 409 while active user is synced');
  } finally {
    await connectMain.close();
    await connectReplace.close();
    await connectOAuth503.close();
    await connectRL.close();
    await appMain.close();
    await appOAuth503.close();
    await appRL.close();
    await runtimeMain.workspace.close();
    await runtimeOAuth503.workspace.close();
    await runtimeRL.workspace.close();
    runtimeMain.store.close();
    runtimeOAuth503.store.close();
    runtimeRL.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 10 regressions: browser pull guard, remote switch ownership, in-flight sign-out invalidation, fingerprinted skill retries, live Clerk sign-out, and stale preview preservation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-p10-'));
  const relayUrl = 'https://relay-p10.papilot.test';
  const csrf = 'csrf_p10';
  const makeJwt = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.sig`;
  const decodeSub = (authHeader: string): string => {
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    const parts = token.split('.');
    return parts.length === 3 ? String((JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { sub?: string }).sub || '') : 'unknown';
  };
  const tokenA = makeJwt('user_A');
  const tokenB = makeJwt('user_B');

  interface CloudState {
    version: number;
    clearGeneration: number;
    payload: Record<string, unknown> | null;
    activity: Array<Record<string, unknown>>;
  }
  const clouds = new Map<string, CloudState>();
  const getCloud = (sub: string): CloudState => {
    let entry = clouds.get(sub);
    if (!entry) {
      entry = { version: 0, clearGeneration: 0, payload: null, activity: [] };
      clouds.set(sub, entry);
    }
    return entry;
  };

  let blockSettingsGet = false;
  let settingsGetStarted!: () => void;
  let settingsGetStartedPromise = new Promise<void>(resolve => { settingsGetStarted = resolve; });
  let releaseSettingsGet!: () => void;
  let releaseSettingsGetPromise = new Promise<void>(resolve => { releaseSettingsGet = resolve; });

  let blockActivityPull = false;
  let activityPullStarted!: () => void;
  let activityPullStartedPromise = new Promise<void>(resolve => { activityPullStarted = resolve; });
  let releaseActivityPull!: () => void;
  let releaseActivityPullPromise = new Promise<void>(resolve => { releaseActivityPull = resolve; });
  let activityPushCount = 0;

  let blockRelayDelete = false;
  let relayDeleteStarted!: () => void;
  let relayDeleteStartedPromise = new Promise<void>(resolve => { relayDeleteStarted = resolve; });
  let releaseRelayDelete!: () => void;
  let releaseRelayDeletePromise = new Promise<void>(resolve => { releaseRelayDelete = resolve; });

  let remoteProxyFetchCalls = 0;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method || 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const sub = decodeSub(headers.get('authorization') || '');
    if (url.endsWith('/v1/client/settings-sync') && method === 'GET') {
      if (blockSettingsGet) {
        blockSettingsGet = false;
        settingsGetStarted();
        await releaseSettingsGetPromise;
      }
      const c = getCloud(sub);
      return new Response(JSON.stringify({
        version: c.version,
        clearGeneration: c.clearGeneration,
        payload: c.payload,
        updatedAt: c.version > 0 ? new Date().toISOString() : null,
        updatedByDevice: c.version > 0 ? 'Peer' : null,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.endsWith('/v1/client/settings-sync') && method === 'POST') {
      const c = getCloud(sub);
      const body = JSON.parse(String(init?.body || '{}')) as { expectedVersion: number; payload: Record<string, unknown>; updatedByDevice?: string };
      if (body.expectedVersion !== c.version) {
        return new Response(JSON.stringify({
          version: c.version,
          clearGeneration: c.clearGeneration,
          payload: c.payload,
          updatedAt: new Date().toISOString(),
          updatedByDevice: 'Peer',
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      c.version += 1;
      c.payload = body.payload;
      return new Response(JSON.stringify({
        version: c.version,
        clearGeneration: c.clearGeneration,
        updatedAt: new Date().toISOString(),
        updatedByDevice: body.updatedByDevice ?? 'Local',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('/v1/client/activity-sync') && method === 'GET') {
      if (blockActivityPull) {
        blockActivityPull = false;
        activityPullStarted();
        await releaseActivityPullPromise;
      }
      return new Response(JSON.stringify({
        events: [],
        nextSeq: 0,
        hasMore: false,
        totalCount: 0,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('/v1/client/activity-sync') && method === 'POST') {
      activityPushCount += 1;
      return new Response(JSON.stringify({ accepted: 1, latestSeq: activityPushCount }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('/v1/client/environment-links/') && method === 'DELETE') {
      if (blockRelayDelete) {
        blockRelayDelete = false;
        relayDeleteStarted();
        await releaseRelayDeletePromise;
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.endsWith('/v1/client/dpop-token')) {
      remoteProxyFetchCalls += 1;
      return new Response(JSON.stringify({ access_token: 'dpop_tok', expires_in: 300 }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: `unexpected ${method} ${url}` }), { status: 404, headers: { 'content-type': 'application/json' } });
  };

  const makeHost = async (name: string, port: number) => {
    const dataDir = path.join(dir, name);
    const memDir = path.join(dataDir, 'memory');
    const skillsDir = path.join(dataDir, 'skills');
    fs.mkdirSync(memDir, { recursive: true });
    fs.mkdirSync(skillsDir, { recursive: true });
    const runtime = await createRuntime(dataDir);
    const memory = new Memory({ user: memDir });
    const skillsLib = new SkillLibrary({ builtin: path.join(dataDir, 'builtin'), user: skillsDir });
    const connect = new ConnectService({
      dataDir,
      version: '0.16.0',
      label: `Host-${name}`,
      getLocalOrigin: () => `http://127.0.0.1:${port}`,
      config: {
        enabled: true,
        relayUrl,
        clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
        clerkFrontendApiUrl: '',
        clerkJwtTemplate: 'papilot-relay',
        clerkOAuthClientId: '',
        hostedAppUrl: '',
      },
      store: runtime.store,
      getMemory: () => memory,
      skillLibrary: skillsLib,
      fetcher: mockFetch,
    });
    const app = await buildApp({
      store: runtime.store,
      workspace: runtime.workspace,
      manuscripts: runtime.manuscripts,
      changes: runtime.changes,
      serialGit: gitQueue(),
      dist: path.join(dataDir, 'dist'),
      version: '0.16.0',
      connect,
      csrf,
      listener: { kind: 'local', port, publicOrigin: '', owner: '' },
    });
    connect.bindSettingsSources({
      store: runtime.store,
      getMemory: () => memory,
      skillLibrary: skillsLib,
    });
    return { dataDir, memDir, skillsDir, runtime, memory, skillsLib, connect, app, port };
  };

  const host1 = await makeHost('h1', 7681);
  const host2 = await makeHost('h2', 7682);
  const host3 = await makeHost('h3', 7683);

  try {
    // --- 1. P1 #1: Stale browser pull MUST NOT defeat the active sync account guard ---
    host1.skillsLib.save('user', 'b-secret', '---\nname: BSecret\ndescription: Private to B.\n---\nSecret B skill.', undefined);
    const actB = await host1.app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7681', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenB, expectedUserId: 'user_B', mode: 'auto', activate: true },
    });
    assert.equal(actB.statusCode, 200, actB.body);
    assert.equal(host1.connect.sync.status().enabled, true);
    const stalePullA = await host1.app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7681', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenA, expectedUserId: 'user_A', mode: 'pull' },
    });
    assert.equal(stalePullA.statusCode, 409, 'Stale browser pull from A while B is synced MUST return 409');
    assert.equal(host1.connect.sync.status().enabled, true, 'B active sync cursor MUST remain intact after stale pull from A');
    assert.equal(host1.connect.sync.accountId(), 'user_B');
    const staleActA = await host1.app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7681', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenA, expectedUserId: 'user_A', mode: 'auto', activate: true },
    });
    assert.equal(staleActA.statusCode, 409, 'Subsequent stale activation from A MUST STILL return 409');
    assert.equal(getCloud('user_A').payload, null, 'B personal skills MUST NEVER be uploaded to A');

    // --- 2. P1 #2: Remote switch validates active link and sync owners in browser Clerk mode ---
    host1.connect.store.saveLink({
      cloudUserId: 'user_B',
      relayUrl,
      relayIssuer: relayUrl,
      cloudMintPublicKey: 'pk',
      environmentCredential: 'cred_B',
      endpoint: { httpBaseUrl: 'https://b.papilot.test', wsBaseUrl: 'wss://b.papilot.test', providerKind: 'cloudflare_tunnel' },
      endpointRuntime: null,
      linkedAt: new Date().toISOString(),
    });
    const staleSwitchA = await host1.app.inject({
      method: 'POST',
      url: '/api/connect/remote/switch',
      headers: { host: '127.0.0.1:7681', 'x-papilot-token': csrf },
      payload: { environmentId: 'env_peer_A', clerkToken: tokenA, expectedUserId: 'user_A' },
    });
    assert.equal(staleSwitchA.statusCode, 409, 'Remote switch for A while B owns link/sync MUST return 409');
    assert.equal(staleSwitchA.headers['set-cookie'], undefined, 'Rejected remote switch MUST NOT set remote cookie');
    assert.equal(remoteProxyFetchCalls, 0, 'Rejected remote switch MUST NOT contact Relay');

    // --- 3. P1 #3a: In-flight activation GET invalidated synchronously on sign-out retry even with syncReset=true & empty cursor ---
    blockSettingsGet = true;
    const inflightAct = host2.app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7682', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenA, expectedUserId: 'user_A', mode: 'auto', activate: true },
    });
    await settingsGetStartedPromise;
    const retrySignOut = await host2.app.inject({
      method: 'POST',
      url: '/api/connect/sign-out',
      headers: { host: '127.0.0.1:7682', 'x-papilot-token': csrf },
      payload: { phase: 'begin', includeOAuth: false, expectedUserId: 'user_A', steps: { syncReset: true, unlinked: true, proxyCleared: true } },
    });
    assert.equal(retrySignOut.statusCode, 200, retrySignOut.body);
    const completeRetry = await host2.app.inject({
      method: 'POST',
      url: '/api/connect/sign-out',
      headers: { host: '127.0.0.1:7682', 'x-papilot-token': csrf },
      payload: { phase: 'complete', lockId: retrySignOut.json().lockId },
    });
    assert.equal(completeRetry.statusCode, 200);
    releaseSettingsGet();
    const actAfterSignOut = await inflightAct;
    assert.equal(actAfterSignOut.statusCode, 200);
    assert.equal(actAfterSignOut.json().action, 'noop', 'In-flight activation must turn into noop after sign-out hold');
    assert.equal(host2.connect.sync.status().enabled, false, 'Sync MUST stay disabled after sign-out');
    assert.equal(getCloud('user_A').payload, null, 'Invalidated activation MUST NOT upload to cloud');

    // --- 4. P1 #3b: In-flight activity sync stops immediately when sign-out begins (even while unlink awaits Relay) ---
    host2.connect.store.saveLink({
      cloudUserId: 'user_act',
      relayUrl,
      relayIssuer: relayUrl,
      cloudMintPublicKey: 'pk',
      environmentCredential: 'cred_act',
      endpoint: { httpBaseUrl: 'https://act.papilot.test', wsBaseUrl: 'wss://act.papilot.test', providerKind: 'cloudflare_tunnel' },
      endpointRuntime: null,
      linkedAt: new Date().toISOString(),
    });
    host2.runtime.store.recordActivity({
      key: 'act-event-1',
      at: Date.now(),
      kind: 'task_started',
      projectId: null,
      taskId: null,
      agent: null,
      model: null,
      data: { ok: true },
    });
    blockActivityPull = true;
    const tokenAct = makeJwt('user_act');
    const actSyncWithActivity = host2.app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7682', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenAct, expectedUserId: 'user_act', mode: 'auto', activate: true },
    });
    await activityPullStartedPromise;
    blockRelayDelete = true;
    const signOutBlockedUnlink = host2.app.inject({
      method: 'POST',
      url: '/api/connect/sign-out',
      headers: { host: '127.0.0.1:7682', 'x-papilot-token': csrf },
      payload: { phase: 'begin', includeOAuth: false, clerkToken: tokenAct, expectedUserId: 'user_act', steps: {} },
    });
    await relayDeleteStartedPromise;
    releaseActivityPull();
    const actSyncRes = await actSyncWithActivity;
    assert.equal(actSyncRes.statusCode, 200);
    assert.equal(activityPushCount, 0, 'In-flight activity push MUST stop immediately once sign-out begins');
    releaseRelayDelete();
    const signOutBlockedRes = await signOutBlockedUnlink;
    assert.equal(signOutBlockedRes.statusCode, 200);
    await host2.app.inject({
      method: 'POST',
      url: '/api/connect/sign-out',
      headers: { host: '127.0.0.1:7682', 'x-papilot-token': csrf },
      payload: { phase: 'complete', lockId: signOutBlockedRes.json().lockId },
    });

    // --- 5. P1 #6: Clerk cleanup revalidates live auth.signedIn even when cached authSignedOut=true ---
    const { signOutConnectSession } = await import('../src/web/connect/session-cleanup.ts');
    let clerkSignOutCalls = 0;
    const prevStorage = (globalThis as { localStorage?: Storage }).localStorage;
    const memStorage = new Map<string, string>();
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => memStorage.get(k) ?? null,
      setItem: (k: string, v: string) => { memStorage.set(k, v); },
      removeItem: (k: string) => { memStorage.delete(k); },
    };
    try {
      await signOutConnectSession({
        connect: {
          ...host2.connect.status(),
          remote: false,
        },
        api: async <T,>(_url: string, body?: unknown) => {
          const b = (body || {}) as { phase?: string };
          if (b.phase === 'begin') {
            return { ok: true, lockId: 'lock_1', steps: { unlinked: true, proxyCleared: true, syncReset: true } } as unknown as T;
          }
          return { ok: true } as unknown as T;
        },
        auth: {
          signedIn: true,
          user: { id: 'user_A', name: 'Alice', email: 'a@example.com', imageUrl: '' },
          getRelayToken: async () => tokenA,
          signOut: async () => { clerkSignOutCalls += 1; },
        },
        accountId: 'user_A',
        initialSteps: { authSignedOut: true, unlinked: false, proxyCleared: true, syncReset: true },
      });
      assert.equal(clerkSignOutCalls, 1, 'Clerk cleanup MUST call auth.signOut() whenever live auth.signedIn is true');
    } finally {
      (globalThis as { localStorage?: unknown }).localStorage = prevStorage;
    }

    // --- 6. P2 #8: Stale preview confirmation MUST NOT disable/reset a newer valid sync cursor ---
    const tokenPreview = makeJwt('user_prev');
    const cPrev = getCloud('user_prev');
    cPrev.version = 1;
    cPrev.clearGeneration = 0;
    cPrev.payload = { schemaVersion: 1, memory: 'gen0-cloud', preferences: { client: {}, server: {} }, shortcuts: { client: {} }, skills: {} };
    const prev0 = await host2.app.inject({
      method: 'POST',
      url: '/api/connect/sync/preview',
      headers: { host: '127.0.0.1:7682', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenPreview, expectedUserId: 'user_prev' },
    });
    assert.equal(prev0.json().clearGeneration, 0);
    // Cloud is cleared & recreated at clearGeneration = 1, and Tab B activates at gen 1!
    cPrev.clearGeneration = 1;
    cPrev.version = 3;
    cPrev.payload = { schemaVersion: 1, memory: 'gen1-cloud', preferences: { client: {}, server: {} }, shortcuts: { client: {} }, skills: {} };
    const tabBAct = await host2.app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7682', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenPreview, expectedUserId: 'user_prev', expectedClearGeneration: 1, mode: 'auto', strategy: 'merge', activate: true },
    });
    assert.equal(tabBAct.statusCode, 200, tabBAct.body);
    assert.equal(host2.connect.sync.status().enabled, true);
    // Tab A confirms its stale gen 0 preview -> MUST return 409 WITHOUT disabling Tab B's gen 1 sync!
    const tabAStale = await host2.app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7682', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenPreview, expectedUserId: 'user_prev', expectedClearGeneration: 0, mode: 'auto', strategy: 'merge', activate: true },
    });
    assert.equal(tabAStale.statusCode, 409, 'Stale preview confirmation must return 409');
    assert.equal(host2.connect.sync.status().enabled, true, 'Stale preview 409 MUST NOT disable Tab B active gen-1 sync');
    assert.equal(host2.connect.sync.status().version, tabBAct.json().state.version, 'Tab B cursor version MUST stay intact');

    // --- 7. P1 #4, P1 #5, P2 #7: Fingerprinted skill deletion retries, peer-recreated skills, unreadable dir retention, and initial unreadable replace-local ---
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const tokenSk = makeJwt('user_skills_p10');
      const cSk = getCloud('user_skills_p10');
      const v1Draft = '---\nname: Draft\ndescription: Draft v1.\n---\nOld draft content.';
      const v1Recreated = '---\nname: Recreated\ndescription: Recreated v1.\n---\nOld recreated content.';
      const v1Keep = '---\nname: Keep\ndescription: Keep.\n---\nKeep me.';
      const v1Drop = '---\nname: Drop\ndescription: Drop.\n---\nDrop me.';
      cSk.version = 1;
      cSk.clearGeneration = 0;
      cSk.payload = {
        schemaVersion: 1,
        preferences: { client: {}, server: {} },
        shortcuts: { client: {} },
        memory: 'm',
        skills: { draft: v1Draft, recreated: v1Recreated, keep: v1Keep, drop: v1Drop },
      };
      const initSk = await host3.app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7683', 'x-papilot-token': csrf },
        payload: { clerkToken: tokenSk, expectedUserId: 'user_skills_p10', mode: 'auto', strategy: 'replace-local', activate: true },
      });
      assert.equal(initSk.statusCode, 200, initSk.body);

      // Peer deletes draft, recreated, and drop in v2 while local dirs are read-only (0500) -> all 3 enter pendingSkillRemovals with fingerprints.
      cSk.version = 2;
      cSk.payload = {
        schemaVersion: 1,
        preferences: { client: {}, server: {} },
        shortcuts: { client: {} },
        memory: 'm',
        skills: { keep: v1Keep },
      };
      const draftDir = path.join(host3.skillsDir, 'draft');
      const recreatedDir = path.join(host3.skillsDir, 'recreated');
      const dropDir = path.join(host3.skillsDir, 'drop');
      fs.chmodSync(draftDir, 0o500);
      fs.chmodSync(recreatedDir, 0o500);
      fs.chmodSync(dropDir, 0o500);
      try {
        const pullDelFail = await host3.app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7683', 'x-papilot-token': csrf },
          payload: { clerkToken: tokenSk, expectedUserId: 'user_skills_p10', mode: 'pull' },
        });
        assert.equal(pullDelFail.statusCode, 200, pullDelFail.body);
        assert.ok(pullDelFail.json().state.lastError);
      } finally {
        fs.chmodSync(draftDir, 0o700);
        fs.chmodSync(recreatedDir, 0o700);
        fs.chmodSync(dropDir, 0o700);
      }

      // P2 #7a: Make entire skillsDir unreadable (0000) during a retry sync -> MUST NOT discard pendingSkillRemovals!
      fs.chmodSync(host3.skillsDir, 0o000);
      try {
        const unreadableRetry = await host3.app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7683', 'x-papilot-token': csrf },
          payload: { clerkToken: tokenSk, expectedUserId: 'user_skills_p10', mode: 'pull' },
        });
        assert.equal(unreadableRetry.statusCode, 200, unreadableRetry.body);
        assert.ok(unreadableRetry.json().state.lastError);
      } finally {
        fs.chmodSync(host3.skillsDir, 0o700);
      }

      // P1 #4: User edits `draft` locally with NEW content -> MUST be preserved & synced, NEVER deleted!
      const v2DraftEdited = '---\nname: Draft\ndescription: User edited.\n---\nBrand new local edit.';
      fs.writeFileSync(path.join(draftDir, 'SKILL.md'), v2DraftEdited, 'utf8');

      // P1 #5: Peer recreates `recreated` in cloud v3 with NEW content while local still holds obsolete `v1Recreated`!
      const v3RecreatedPeer = '---\nname: Recreated\ndescription: Peer recreated.\n---\nFresh peer replacement.';
      cSk.version = 3;
      cSk.payload = {
        schemaVersion: 1,
        preferences: { client: {}, server: {} },
        shortcuts: { client: {} },
        memory: 'm',
        skills: { keep: v1Keep, recreated: v3RecreatedPeer },
      };

      // Now run auto sync after directory is readable again:
      // - `drop` (still obsolete v1Drop) MUST be deleted locally and NOT uploaded!
      // - `draft` (edited locally) MUST survive locally AND upload `v2DraftEdited` to cloud!
      // - `recreated` (obsolete locally, recreated in cloud) MUST be overwritten locally with `v3RecreatedPeer` and cloud MUST keep `v3RecreatedPeer`!
      const afterAll = await host3.app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7683', 'x-papilot-token': csrf },
        payload: { clerkToken: tokenSk, expectedUserId: 'user_skills_p10', mode: 'auto' },
      });
      assert.equal(afterAll.statusCode, 200, afterAll.body);
      const finalCloudSkills = (cSk.payload as { skills?: Record<string, string> }).skills ?? {};
      assert.equal(fs.existsSync(path.join(dropDir, 'SKILL.md')), false, 'P2 #7a: Unchanged pending deletion MUST survive unreadable dir and delete once readable');
      assert.equal(finalCloudSkills.drop, undefined, 'P2 #7a: Deleted pending skill MUST NOT be uploaded');
      assert.equal(fs.readFileSync(path.join(draftDir, 'SKILL.md'), 'utf8'), v2DraftEdited, 'P1 #4: Edited local skill MUST NOT be deleted by pending removal retry');
      assert.equal(finalCloudSkills.draft, v2DraftEdited, 'P1 #4: Edited local skill MUST reconcile to cloud');
      assert.equal(fs.readFileSync(path.join(recreatedDir, 'SKILL.md'), 'utf8'), v3RecreatedPeer, 'P1 #5: Peer-recreated cloud skill MUST overwrite obsolete local copy');
      assert.equal(finalCloudSkills.recreated, v3RecreatedPeer, 'P1 #5: Obsolete local copy MUST NOT overwrite peer-recreated cloud skill');

      // P2 #7b: Initial unreadable replace-local retains replacement intent and removes local-only skill once readable!
      host3.connect.sync.resetSyncCursor();
      const tokenRL2 = makeJwt('user_rl_unreadable');
      const cRL2 = getCloud('user_rl_unreadable');
      cRL2.version = 1;
      cRL2.clearGeneration = 0;
      cRL2.payload = {
        schemaVersion: 1,
        preferences: { client: {}, server: {} },
        shortcuts: { client: {} },
        memory: 'rl-cloud',
        skills: { keep: v1Keep },
      };
      host3.skillsLib.save('user', 'local-extra', '---\nname: LocalExtra\ndescription: Extra.\n---\nShould be replaced.', undefined);
      fs.chmodSync(host3.skillsDir, 0o000);
      try {
        const initRLUnreadable = await host3.app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7683', 'x-papilot-token': csrf },
          payload: { clerkToken: tokenRL2, expectedUserId: 'user_rl_unreadable', mode: 'auto', strategy: 'replace-local', activate: true },
        });
        assert.equal(initRLUnreadable.statusCode, 200, initRLUnreadable.body);
        assert.ok(initRLUnreadable.json().state.lastError);
      } finally {
        fs.chmodSync(host3.skillsDir, 0o700);
      }
      const afterRLReadable = await host3.app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7683', 'x-papilot-token': csrf },
        payload: { clerkToken: tokenRL2, expectedUserId: 'user_rl_unreadable', mode: 'pull' },
      });
      assert.equal(afterRLReadable.statusCode, 200, afterRLReadable.body);
      assert.equal(fs.existsSync(path.join(host3.skillsDir, 'local-extra', 'SKILL.md')), false, 'P2 #7b: Deferred replace-local MUST delete local-only skill once skills dir becomes readable');
      assert.equal(fs.existsSync(path.join(host3.skillsDir, 'draft', 'SKILL.md')), false, 'P2 #7b: Deferred replace-local MUST complete full cloud replacement');
    }
  } finally {
    await host1.connect.close();
    await host2.connect.close();
    await host3.connect.close();
    await host1.app.close();
    await host2.app.close();
    await host3.app.close();
    await host1.runtime.workspace.close();
    await host2.runtime.workspace.close();
    await host3.runtime.workspace.close();
    host1.runtime.store.close();
    host2.runtime.store.close();
    host3.runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 11 regressions: intervening pending skill edits, unreadable disk commit preservation, partial replace-local retries, browser link ownership, OAuth mixed-state switch, and clear-gen imported activity cleanup', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-p11-'));
  const relayUrl = 'https://relay-p11.papilot.test';
  const csrf = 'csrf_p11';
  const relayKeys = generateEd25519Pem();
  const makeJwt = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.sig`;
  const decodeSub = (authHeader: string): string => {
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    const parts = token.split('.');
    return parts.length === 3 ? String((JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { sub?: string }).sub || '') : 'unknown';
  };
  const tokenA = makeJwt('user_A');
  const tokenB = makeJwt('user_B');

  interface CloudState {
    version: number;
    clearGeneration: number;
    payload: Record<string, unknown> | null;
    activity: Array<{
      seq: number;
      key: string;
      at: number;
      kind: string;
      projectId: string | null;
      projectName: string | null;
      taskId: string | null;
      agent: string | null;
      model: string | null;
      undoneAt: number | null;
      data: Record<string, unknown>;
      sourceDevice: string | null;
      updatedAt: string;
    }>;
  }
  const clouds = new Map<string, CloudState>();
  const getCloud = (sub: string): CloudState => {
    let entry = clouds.get(sub);
    if (!entry) {
      entry = { version: 0, clearGeneration: 0, payload: null, activity: [] };
      clouds.set(sub, entry);
    }
    return entry;
  };

  let onSettingsPost: (() => Promise<void> | void) | null = null;
  let blockLinkProvision = false;
  let linkProvisionStarted!: () => void;
  let linkProvisionStartedPromise = new Promise<void>(resolve => { linkProvisionStarted = resolve; });
  let releaseLinkProvision!: () => void;
  let linkProvisionCalls = 0;
  let linkDeleteCalls = 0;
  let remoteDpopCalls = 0;

  const makeSupervisor = (): TunnelSupervisor => {
    const cloudflared: CloudflaredBinaryStatus = { available: true, executablePath: '/bin/cloudflared', version: '2026.1.0', source: 'path' };
    let status: TunnelRuntimeStatus = { state: 'disabled', pid: null, protocol: null, readyConnections: 0, tunnelId: null, tunnelName: null, error: null, cloudflared };
    return {
      status: () => status,
      installBinary: async () => cloudflared,
      applyConfig: async (cfg) => {
        status = cfg
          ? { state: 'connected', pid: 211, protocol: 'http2', readyConnections: 4, tunnelId: cfg.tunnelId ?? null, tunnelName: 'p', error: null, cloudflared }
          : { state: 'disabled', pid: null, protocol: null, readyConnections: 0, tunnelId: null, tunnelName: null, error: null, cloudflared };
        return status;
      },
      close: async () => {
        status = { state: 'disabled', pid: null, protocol: null, readyConnections: 0, tunnelId: null, tunnelName: null, error: null, cloudflared };
      },
    };
  };

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const parsed = new URL(url);
    const method = (init?.method || 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const sub = decodeSub(headers.get('authorization') || '');

    if (parsed.pathname === '/v1/client/settings-sync' && method === 'GET') {
      const c = getCloud(sub);
      return new Response(JSON.stringify({
        version: c.version,
        clearGeneration: c.clearGeneration,
        payload: c.payload,
        updatedAt: c.version > 0 ? new Date().toISOString() : null,
        updatedByDevice: c.version > 0 ? 'Peer' : null,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'POST') {
      if (onSettingsPost) {
        const hook = onSettingsPost;
        onSettingsPost = null;
        await hook();
      }
      const c = getCloud(sub);
      const body = JSON.parse(String(init?.body || '{}')) as { expectedVersion: number; payload: Record<string, unknown>; updatedByDevice?: string };
      if (body.expectedVersion !== c.version) {
        return new Response(JSON.stringify({
          version: c.version,
          clearGeneration: c.clearGeneration,
          payload: c.payload,
          updatedAt: new Date().toISOString(),
          updatedByDevice: 'Peer',
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      c.version += 1;
      c.payload = body.payload;
      return new Response(JSON.stringify({
        version: c.version,
        clearGeneration: c.clearGeneration,
        updatedAt: new Date().toISOString(),
        updatedByDevice: body.updatedByDevice ?? 'Local',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync' && method === 'GET') {
      const c = getCloud(sub);
      const since = Number(parsed.searchParams.get('since') || '0');
      const events = c.activity.filter(ev => ev.seq > since);
      const nextSeq = events.length > 0 ? events[events.length - 1]!.seq : since;
      return new Response(JSON.stringify({
        events,
        nextSeq,
        hasMore: false,
        totalCount: c.activity.length,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync' && method === 'POST') {
      const c = getCloud(sub);
      const body = JSON.parse(String(init?.body || '{}')) as { events?: Array<Record<string, unknown>> };
      const incoming = body.events ?? [];
      return new Response(JSON.stringify({ accepted: incoming.length, latestSeq: c.activity.length }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/environment-link-challenges' && method === 'POST') {
      linkProvisionCalls += 1;
      return new Response(JSON.stringify({ challenge: `c-p11-${sub}`, expiresAt: new Date(Date.now() + 60_000).toISOString() }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/environment-links' && method === 'POST') {
      if (blockLinkProvision) {
        blockLinkProvision = false;
        linkProvisionStarted();
        await new Promise<void>(resolve => { releaseLinkProvision = resolve; });
      }
      return new Response(JSON.stringify({
        ok: true,
        cloudUserId: sub,
        environmentId: 'env-p11',
        endpoint: { httpBaseUrl: `https://relay-${sub}.papilot.app`, wsBaseUrl: `wss://relay-${sub}.papilot.app`, providerKind: 'cloudflare_tunnel' },
        endpointRuntime: { providerKind: 'cloudflare_tunnel', tunnelId: `tun-${sub}`, tunnelName: 'p', tunnelToken: `tok-${sub}`, originUrl: 'http://127.0.0.1:7691' },
        relayIssuer: relayUrl,
        environmentCredential: `cred-${sub}`,
        cloudMintPublicKey: relayKeys.publicKeyPem,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname.startsWith('/v1/client/environment-links/') && method === 'DELETE') {
      linkDeleteCalls += 1;
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname.endsWith('/tunnel/recovery')) {
      return new Response(JSON.stringify({ status: 'ready' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/dpop-token') {
      remoteDpopCalls += 1;
      return new Response(JSON.stringify({ access_token: 'dpop', expires_in: 300 }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: `unexpected ${method} ${url}` }), { status: 404, headers: { 'content-type': 'application/json' } });
  };

  const makeHost = async (name: string, port: number) => {
    const dataDir = path.join(dir, name);
    const memDir = path.join(dataDir, 'memory');
    const skillsDir = path.join(dataDir, 'skills');
    fs.mkdirSync(memDir, { recursive: true });
    fs.mkdirSync(skillsDir, { recursive: true });
    const runtime = await createRuntime(dataDir);
    const memory = new Memory({ user: memDir });
    const skillsLib = new SkillLibrary({ builtin: path.join(dataDir, 'builtin'), user: skillsDir });
    const connect = new ConnectService({
      dataDir,
      version: '0.16.0',
      label: `Host-${name}`,
      getLocalOrigin: () => `http://127.0.0.1:${port}`,
      config: {
        enabled: true,
        relayUrl,
        clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
        clerkFrontendApiUrl: '',
        clerkJwtTemplate: 'papilot-relay',
        clerkOAuthClientId: '',
        hostedAppUrl: '',
      },
      tunnel: makeSupervisor(),
      store: runtime.store,
      getMemory: () => memory,
      skillLibrary: skillsLib,
      fetcher: mockFetch,
    });
    const app = await buildApp({
      store: runtime.store,
      workspace: runtime.workspace,
      manuscripts: runtime.manuscripts,
      changes: runtime.changes,
      serialGit: gitQueue(),
      dist: path.join(dataDir, 'dist'),
      version: '0.16.0',
      connect,
      csrf,
      listener: { kind: 'local', port, publicOrigin: '', owner: '' },
    });
    connect.bindSettingsSources({ store: runtime.store, getMemory: () => memory, skillLibrary: skillsLib });
    return { dataDir, memDir, skillsDir, runtime, memory, skillsLib, connect, app, port };
  };

  const hOwner = await makeHost('owner', 7691);
  const hMixed = await makeHost('mixed', 7692);
  const hAct = await makeHost('act', 7693);
  const hDisk = await makeHost('disk', 7694);

  try {
    // --- 1. P1 #4: Browser linking validates active sync ownership before provisioning AND before persisting ---
    const actB = await hOwner.app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7691', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenB, expectedUserId: 'user_B', mode: 'auto', activate: true },
    });
    assert.equal(actB.statusCode, 200, actB.body);
    const linkABlocked = await hOwner.app.inject({
      method: 'POST',
      url: '/api/connect/link',
      headers: { host: '127.0.0.1:7691', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenA, expectedUserId: 'user_A', managedTunnelsEnabled: true },
    });
    assert.equal(linkABlocked.statusCode, 409, 'Linking as A while B owns browser sync MUST return 409');
    assert.equal(linkProvisionCalls, 0, 'Conflicting browser link MUST NOT contact Relay');
    assert.equal(hOwner.connect.store.getLink(), null);

    // Mid-flight race: reset sync, start linking as A, activate sync as B while A awaits Relay -> A must DELETE provisioned link & reject 409!
    hOwner.connect.sync.resetSyncCursor();
    blockLinkProvision = true;
    const inflightLinkA = hOwner.app.inject({
      method: 'POST',
      url: '/api/connect/link',
      headers: { host: '127.0.0.1:7691', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenA, expectedUserId: 'user_A', managedTunnelsEnabled: true },
    });
    await linkProvisionStartedPromise;
    const concurrentActB = await hOwner.app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7691', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenB, expectedUserId: 'user_B', mode: 'auto', activate: true },
    });
    assert.equal(concurrentActB.statusCode, 200);
    releaseLinkProvision();
    const linkARaceRes = await inflightLinkA;
    assert.equal(linkARaceRes.statusCode, 409, 'In-flight link for A MUST fail 409 when B activated sync mid-flight');
    assert.equal(linkDeleteCalls, 1, 'Rejected in-flight link MUST reconcile its provisioned Relay environment via DELETE');
    assert.equal(hOwner.connect.store.getLink(), null, 'Conflicting link MUST NOT be persisted');

    // --- 2. P2 #5: Remote switch enforces enabled sync owner even when OAuth is active ---
    const actBMixed = await hMixed.app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7692', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenB, expectedUserId: 'user_B', mode: 'auto', activate: true },
    });
    assert.equal(actBMixed.statusCode, 200);
    // Simulate mixed state: active OAuth A on disk while enabled sync still belongs to B.
    (hMixed.connect.oauth as unknown as { account: unknown }).account = {
      accessToken: tokenA,
      refreshToken: 'ref_A',
      expiresAtMs: Date.now() + 3600_000,
      user: { id: 'user_A', name: 'A', email: 'a@example.com', imageUrl: '' },
    };
    const mixedSwitch = await hMixed.app.inject({
      method: 'POST',
      url: '/api/connect/remote/switch',
      headers: { host: '127.0.0.1:7692', 'x-papilot-token': csrf },
      payload: { environmentId: 'env_peer_A', clerkToken: tokenA, expectedUserId: 'user_A' },
    });
    assert.equal(mixedSwitch.statusCode, 409, 'Remote switch for OAuth A MUST return 409 while B owns enabled sync');
    assert.equal(mixedSwitch.headers['set-cookie'], undefined);
    assert.equal(remoteDpopCalls, 0);

    // --- 3. P2 #6: Reactivation after cloud clear removes obsolete imported activity while preserving local events ---
    const tokenAct = makeJwt('user_act_p11');
    const cAct = getCloud('user_act_p11');
    cAct.version = 1;
    cAct.clearGeneration = 0;
    cAct.payload = { schemaVersion: 1, memory: 'gen0', preferences: { client: {}, server: {} }, shortcuts: { client: {} }, skills: {} };
    cAct.activity = [
      { seq: 1, key: 'imp-1', at: 1_700_000_001_000, kind: 'task_started', projectId: null, projectName: null, taskId: null, agent: 'codex', model: 'm1', undoneAt: null, data: { note: 'v0' }, sourceDevice: 'Peer', updatedAt: new Date().toISOString() },
      { seq: 2, key: 'imp-2', at: 1_700_000_002_000, kind: 'task_started', projectId: null, projectName: null, taskId: null, agent: 'codex', model: 'm1', undoneAt: null, data: { note: 'to-delete' }, sourceDevice: 'Peer', updatedAt: new Date().toISOString() },
    ];
    hAct.runtime.store.recordActivity({
      key: 'local-own-1',
      at: 1_700_000_003_000,
      kind: 'task_started',
      projectId: null,
      taskId: null,
      agent: 'codex',
      model: 'm1',
      data: { note: 'local-authored' },
    });
    const actInit = await hAct.app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7693', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenAct, expectedUserId: 'user_act_p11', mode: 'auto', activate: true },
    });
    assert.equal(actInit.statusCode, 200, actInit.body);
    assert.equal(hAct.runtime.store.activityEvents().map(e => e.key).sort().join(','), 'imp-1,imp-2,local-own-1');

    // Disable sync locally, then peer clears & recreates cloud at clearGeneration=1 with imp-1 modified and imp-2 removed!
    hAct.connect.sync.updateConfig({ enabled: false });
    cAct.version = 3;
    cAct.clearGeneration = 1;
    cAct.payload = { schemaVersion: 1, memory: 'gen1', preferences: { client: {}, server: {} }, shortcuts: { client: {} }, skills: {} };
    cAct.activity = [
      { seq: 1, key: 'imp-1', at: 1_700_000_001_000, kind: 'task_started', projectId: null, projectName: null, taskId: null, agent: 'codex', model: 'm2-updated', undoneAt: null, data: { note: 'v1-updated' }, sourceDevice: 'Peer', updatedAt: new Date().toISOString() },
    ];
    const reactivate = await hAct.app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7693', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenAct, expectedUserId: 'user_act_p11', expectedClearGeneration: 1, mode: 'auto', strategy: 'merge', activate: true },
    });
    assert.equal(reactivate.statusCode, 200, reactivate.body);
    const afterEvents = hAct.runtime.store.activityEvents();
    const byKey = new Map(afterEvents.map(e => [e.key, e]));
    assert.equal(byKey.has('imp-2'), false, 'P2 #6: Obsolete pre-clear imported activity row MUST be cleared on reactivation');
    assert.equal(byKey.get('imp-1')?.model, 'm2-updated', 'P2 #6: Modified post-clear imported row MUST update cleanly');
    assert.equal(byKey.has('local-own-1'), true, 'P2 #6: Locally authored activity row MUST be preserved');

    // --- 4. P1 #1, P1 #2, P1 #3: Disk permission & intervening edit regressions ---
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const tokenD = makeJwt('user_disk_p11');
      const cD = getCloud('user_disk_p11');
      const skOld = '---\nname: Rec\ndescription: Old.\n---\nOld content.';
      const skPeer = '---\nname: Rec\ndescription: Peer.\n---\nPeer replacement.';
      const skUserEdit = '---\nname: Rec\ndescription: UserEdit.\n---\nIntervening local edit.';
      const skKeep = '---\nname: Keep\ndescription: Keep.\n---\nKeep v1.';
      const skKeepV2 = '---\nname: Keep\ndescription: Keep.\n---\nKeep v2 from peer.';

      // 4a. P1 #1a: Peer-recreated pending skill edited during an unrelated settings upload MUST NOT be overwritten!
      cD.version = 1;
      cD.clearGeneration = 0;
      cD.payload = {
        schemaVersion: 1,
        preferences: { client: {}, server: {} },
        shortcuts: { client: {} },
        memory: 'mem-1',
        skills: { rec: skOld, keep: skKeep },
      };
      await hDisk.app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7694', 'x-papilot-token': csrf },
        payload: { clerkToken: tokenD, expectedUserId: 'user_disk_p11', mode: 'auto', strategy: 'replace-local', activate: true },
      });
      // Peer deletes `rec` in v2 while local `rec` dir is read-only -> enters pendingSkillRemovals.
      cD.version = 2;
      cD.payload = {
        schemaVersion: 1,
        preferences: { client: {}, server: {} },
        shortcuts: { client: {} },
        memory: 'mem-1',
        skills: { keep: skKeep },
      };
      const recDir = path.join(hDisk.skillsDir, 'rec');
      fs.chmodSync(recDir, 0o500);
      try {
        await hDisk.app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7694', 'x-papilot-token': csrf },
          payload: { clerkToken: tokenD, expectedUserId: 'user_disk_p11', mode: 'pull' },
        });
      } finally {
        fs.chmodSync(recDir, 0o700);
      }
      // Peer recreates `rec` in v3, while local memory ALSO changes so auto-sync triggers a POST upload.
      // During the POST upload, the user edits `rec/SKILL.md` to `skUserEdit`!
      cD.version = 3;
      cD.payload = {
        schemaVersion: 1,
        preferences: { client: {}, server: {} },
        shortcuts: { client: {} },
        memory: 'mem-1',
        skills: { keep: skKeep, rec: skPeer },
      };
      fs.writeFileSync(path.join(hDisk.memDir, 'memory.md'), 'mem-local-change', 'utf8');
      onSettingsPost = () => {
        fs.writeFileSync(path.join(recDir, 'SKILL.md'), skUserEdit, 'utf8');
      };
      const duringEditSync = await hDisk.app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7694', 'x-papilot-token': csrf },
        payload: { clerkToken: tokenD, expectedUserId: 'user_disk_p11', mode: 'auto' },
      });
      assert.equal(duringEditSync.statusCode, 200, duringEditSync.body);
      assert.equal(fs.readFileSync(path.join(recDir, 'SKILL.md'), 'utf8'), skUserEdit, 'P1 #1a: Intervening local edit to pending peer-recreated skill MUST survive');
      assert.equal(duringEditSync.json().hasPendingLocalChanges, true, 'P1 #1a: Preserved intervening edit must schedule reconciliation');
      // Follow-up sync pushes the user's edit cleanly to cloud.
      await hDisk.app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7694', 'x-papilot-token': csrf },
        payload: { clerkToken: tokenD, expectedUserId: 'user_disk_p11', mode: 'auto' },
      });
      assert.equal((cD.payload as { skills?: Record<string, string> }).skills?.rec, skUserEdit);

      // 4b. P1 #1b: Unreadable pending file (file 0000 while parent dir 0700) MUST NOT be overwritten!
      const curVer = cD.version;
      cD.version = curVer + 1;
      cD.payload = { ...(cD.payload as Record<string, unknown>), skills: { keep: skKeep } };
      fs.chmodSync(recDir, 0o500);
      try {
        await hDisk.app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7694', 'x-papilot-token': csrf },
          payload: { clerkToken: tokenD, expectedUserId: 'user_disk_p11', mode: 'pull' },
        });
      } finally {
        fs.chmodSync(recDir, 0o700);
      }
      // Peer recreates `rec`, while `rec/SKILL.md` is chmod 0000 (unreadable) with writable parent dir `rec/` (0700).
      cD.version += 1;
      cD.payload = { ...(cD.payload as Record<string, unknown>), skills: { keep: skKeep, rec: skPeer } };
      const recFile = path.join(recDir, 'SKILL.md');
      fs.chmodSync(recFile, 0o000);
      try {
        const unreadablePendingRes = await hDisk.app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7694', 'x-papilot-token': csrf },
          payload: { clerkToken: tokenD, expectedUserId: 'user_disk_p11', mode: 'pull' },
        });
        assert.equal(unreadablePendingRes.statusCode, 200);
        assert.ok(unreadablePendingRes.json().state.lastError, 'P1 #1b: Unreadable pending file must record warning');
      } finally {
        fs.chmodSync(recFile, 0o600);
      }
      assert.equal(fs.readFileSync(recFile, 'utf8'), skUserEdit, 'P1 #1b: Unreadable pending file MUST NOT be overwritten while unreadable');

      // 4c. P1 #2: Temporary unreadable skills dir right before commitAcceptedMergeToDisk MUST NOT advance baseline and overwrite peer skill on recovery!
      await hDisk.app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7694', 'x-papilot-token': csrf },
        payload: { clerkToken: tokenD, expectedUserId: 'user_disk_p11', mode: 'pull' },
      });
      cD.version += 1;
      cD.payload = { ...(cD.payload as Record<string, unknown>), skills: { keep: skKeepV2, rec: skPeer } };
      fs.writeFileSync(path.join(hDisk.memDir, 'memory.md'), 'mem-p1-2-edit', 'utf8');
      onSettingsPost = () => {
        fs.chmodSync(hDisk.skillsDir, 0o000);
      };
      try {
        const commitUnreadableRes = await hDisk.app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7694', 'x-papilot-token': csrf },
          payload: { clerkToken: tokenD, expectedUserId: 'user_disk_p11', mode: 'auto' },
        });
        assert.equal(commitUnreadableRes.statusCode, 200);
        assert.ok(commitUnreadableRes.json().state.lastError, 'P1 #2: Unreadable disk commit must record warning');
      } finally {
        fs.chmodSync(hDisk.skillsDir, 0o700);
      }
      // Once skillsDir is readable again, next equal-version auto sync MUST adopt `skKeepV2` (NOT overwrite cloud with obsolete `skKeep`)!
      const recoverP12 = await hDisk.app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7694', 'x-papilot-token': csrf },
        payload: { clerkToken: tokenD, expectedUserId: 'user_disk_p11', mode: 'auto' },
      });
      assert.equal(recoverP12.statusCode, 200, recoverP12.body);
      assert.equal(fs.readFileSync(path.join(hDisk.skillsDir, 'keep', 'SKILL.md'), 'utf8'), skKeepV2, 'P1 #2: Peer skill update MUST be applied locally once readability returns');
      assert.equal((cD.payload as { skills?: Record<string, string> }).skills?.keep, skKeepV2, 'P1 #2: Obsolete local skill MUST NOT overwrite peer update in cloud');

      // 4d. P1 #3: Partial write + deletion failure during replace-local ("Use cloud") MUST preserve newly created AND edited local skills on retry!
      hDisk.connect.sync.resetSyncCursor();
      const tokenP3 = makeJwt('user_p11_p3');
      const cP3 = getCloud('user_p11_p3');
      const skBlockedCloud = '---\nname: Blocked\ndescription: Blocked.\n---\nCloud blocked skill.';
      const skGoodCloud = '---\nname: Good\ndescription: Good.\n---\nCloud good skill.';
      const skStuckOrig = '---\nname: Stuck\ndescription: Stuck.\n---\nStuck original.';
      const skStuckEdited = '---\nname: Stuck\ndescription: Stuck edited.\n---\nUser edited stuck skill.';
      const skBrandNew = '---\nname: BrandNew\ndescription: Brand new.\n---\nCreated after partial replace.';
      // Clean skillsDir and set up `blocked/` (read-only so write fails) and `stuck/` (read-only so unlink fails).
      fs.rmSync(hDisk.skillsDir, { recursive: true, force: true });
      fs.mkdirSync(path.join(hDisk.skillsDir, 'blocked'), { recursive: true });
      fs.mkdirSync(path.join(hDisk.skillsDir, 'stuck'), { recursive: true });
      fs.writeFileSync(path.join(hDisk.skillsDir, 'stuck', 'SKILL.md'), skStuckOrig, 'utf8');
      cP3.version = 1;
      cP3.clearGeneration = 0;
      cP3.payload = {
        schemaVersion: 1,
        preferences: { client: {}, server: {} },
        shortcuts: { client: {} },
        memory: 'p3-cloud',
        skills: { good: skGoodCloud, blocked: skBlockedCloud },
      };
      const blockedDir = path.join(hDisk.skillsDir, 'blocked');
      const stuckDir = path.join(hDisk.skillsDir, 'stuck');
      fs.chmodSync(blockedDir, 0o500);
      fs.chmodSync(stuckDir, 0o500);
      try {
        const partialRL = await hDisk.app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7694', 'x-papilot-token': csrf },
          payload: { clerkToken: tokenP3, expectedUserId: 'user_p11_p3', mode: 'auto', strategy: 'replace-local', activate: true },
        });
        assert.equal(partialRL.statusCode, 200, partialRL.body);
        assert.ok(partialRL.json().state.lastError);
      } finally {
        fs.chmodSync(blockedDir, 0o700);
        fs.chmodSync(stuckDir, 0o700);
      }
      // User creates `brandnew` AND edits `stuck` before retry!
      hDisk.skillsLib.save('user', 'brandnew', skBrandNew, undefined);
      fs.writeFileSync(path.join(stuckDir, 'SKILL.md'), skStuckEdited, 'utf8');
      const retryP3 = await hDisk.app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7694', 'x-papilot-token': csrf },
        payload: { clerkToken: tokenP3, expectedUserId: 'user_p11_p3', mode: 'auto' },
      });
      assert.equal(retryP3.statusCode, 200, retryP3.body);
      assert.equal(fs.readFileSync(path.join(blockedDir, 'SKILL.md'), 'utf8'), skBlockedCloud, 'P1 #3: Previously failed incoming skill MUST be written on retry');
      assert.equal(fs.readFileSync(path.join(hDisk.skillsDir, 'brandnew', 'SKILL.md'), 'utf8'), skBrandNew, 'P1 #3: Brand-new local skill MUST NOT be deleted on partial replace-local retry');
      assert.equal(fs.readFileSync(path.join(stuckDir, 'SKILL.md'), 'utf8'), skStuckEdited, 'P1 #3: Edited fingerprinted skill MUST NOT be deleted on partial replace-local retry');
      const p3CloudSkills = (cP3.payload as { skills?: Record<string, string> }).skills ?? {};
      assert.equal(p3CloudSkills.brandnew, skBrandNew);
      assert.equal(p3CloudSkills.stuck, skStuckEdited);
    }
  } finally {
    await hOwner.connect.close();
    await hMixed.connect.close();
    await hAct.connect.close();
    await hDisk.connect.close();
    await hOwner.app.close();
    await hMixed.app.close();
    await hAct.app.close();
    await hDisk.app.close();
    await hOwner.runtime.workspace.close();
    await hMixed.runtime.workspace.close();
    await hAct.runtime.workspace.close();
    await hDisk.runtime.workspace.close();
    hOwner.runtime.store.close();
    hMixed.runtime.store.close();
    hAct.runtime.store.close();
    hDisk.runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 12 regressions: post-POST sync/link coordination, failed overwrite fingerprints, per-skill baselines, deferred-replace 409 intervening skills, safe final reads, initial memory retry dedup, challenge recheck, and stale browser sync guard', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-p12-'));
  const relayUrl = 'https://relay-p12.papilot.test';
  const csrf = 'csrf_p12';
  const relayKeys = generateEd25519Pem();
  const makeJwt = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.sig`;
  const decodeSub = (authHeader: string): string => {
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    const parts = token.split('.');
    return parts.length === 3 ? String((JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { sub?: string }).sub || '') : 'unknown';
  };
  const tokenA = makeJwt('user_A');
  const tokenB = makeJwt('user_B');

  interface CloudState {
    version: number;
    clearGeneration: number;
    payload: Record<string, unknown> | null;
  }
  const clouds = new Map<string, CloudState>();
  const getCloud = (sub: string): CloudState => {
    let entry = clouds.get(sub);
    if (!entry) {
      entry = { version: 0, clearGeneration: 0, payload: null };
      clouds.set(sub, entry);
    }
    return entry;
  };

  let onSettingsPost: ((body: { expectedVersion: number; payload: Record<string, unknown> }) => Promise<Response | void> | Response | void) | null = null;
  let blockChallenge = false;
  let challengeStarted!: () => void;
  let challengeStartedPromise = new Promise<void>(resolve => { challengeStarted = resolve; });
  let releaseChallenge!: () => void;
  let provisionPostCalls = 0;

  const makeSupervisor = (): TunnelSupervisor => {
    const cloudflared: CloudflaredBinaryStatus = { available: true, executablePath: '/bin/cloudflared', version: '2026.1.0', source: 'path' };
    let status: TunnelRuntimeStatus = { state: 'disabled', pid: null, protocol: null, readyConnections: 0, tunnelId: null, tunnelName: null, error: null, cloudflared };
    return {
      status: () => status,
      installBinary: async () => cloudflared,
      applyConfig: async (cfg) => {
        status = cfg
          ? { state: 'connected', pid: 212, protocol: 'http2', readyConnections: 4, tunnelId: cfg.tunnelId ?? null, tunnelName: 'p', error: null, cloudflared }
          : { state: 'disabled', pid: null, protocol: null, readyConnections: 0, tunnelId: null, tunnelName: null, error: null, cloudflared };
        return status;
      },
      close: async () => {
        status = { state: 'disabled', pid: null, protocol: null, readyConnections: 0, tunnelId: null, tunnelName: null, error: null, cloudflared };
      },
    };
  };

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const parsed = new URL(url);
    const method = (init?.method || 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const sub = decodeSub(headers.get('authorization') || '');

    if (parsed.pathname === '/v1/client/settings-sync' && method === 'GET') {
      const c = getCloud(sub);
      return new Response(JSON.stringify({
        version: c.version,
        clearGeneration: c.clearGeneration,
        payload: c.payload,
        updatedAt: c.version > 0 ? new Date().toISOString() : null,
        updatedByDevice: c.version > 0 ? 'Peer' : null,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'POST') {
      const body = JSON.parse(String(init?.body || '{}')) as { expectedVersion: number; payload: Record<string, unknown>; updatedByDevice?: string };
      if (onSettingsPost) {
        const hook = onSettingsPost;
        onSettingsPost = null;
        const customRes = await hook(body);
        if (customRes) return customRes;
      }
      const c = getCloud(sub);
      if (body.expectedVersion !== c.version) {
        return new Response(JSON.stringify({
          version: c.version,
          clearGeneration: c.clearGeneration,
          payload: c.payload,
          updatedAt: new Date().toISOString(),
          updatedByDevice: 'Peer',
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      c.version += 1;
      c.payload = body.payload;
      return new Response(JSON.stringify({
        version: c.version,
        clearGeneration: c.clearGeneration,
        updatedAt: new Date().toISOString(),
        updatedByDevice: body.updatedByDevice ?? 'Local',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync') {
      return new Response(JSON.stringify(method === 'GET' ? { events: [], nextSeq: 0, hasMore: false, totalCount: 0 } : { accepted: 0, latestSeq: 0 }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/environment-link-challenges' && method === 'POST') {
      if (blockChallenge) {
        blockChallenge = false;
        challengeStarted();
        await new Promise<void>(resolve => { releaseChallenge = resolve; });
      }
      return new Response(JSON.stringify({ challenge: `ch-p12-${sub}`, expiresAt: new Date(Date.now() + 60_000).toISOString() }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/environment-links' && method === 'POST') {
      provisionPostCalls += 1;
      return new Response(JSON.stringify({
        ok: true,
        cloudUserId: sub,
        environmentId: 'env-p12',
        endpoint: { httpBaseUrl: `https://relay-${sub}.papilot.app`, wsBaseUrl: `wss://relay-${sub}.papilot.app`, providerKind: 'cloudflare_tunnel' },
        endpointRuntime: { providerKind: 'cloudflare_tunnel', tunnelId: `tun-${sub}`, tunnelName: 'p', tunnelToken: `tok-${sub}`, originUrl: 'http://127.0.0.1:7701' },
        relayIssuer: relayUrl,
        environmentCredential: `cred-${sub}`,
        cloudMintPublicKey: relayKeys.publicKeyPem,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname.startsWith('/v1/client/environment-links/') && method === 'DELETE') {
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname.endsWith('/tunnel/recovery')) {
      return new Response(JSON.stringify({ status: 'ready' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: `unexpected ${method} ${url}` }), { status: 404, headers: { 'content-type': 'application/json' } });
  };

  const makeHost = async (name: string, port: number) => {
    const dataDir = path.join(dir, name);
    const memDir = path.join(dataDir, 'memory');
    const skillsDir = path.join(dataDir, 'skills');
    fs.mkdirSync(memDir, { recursive: true });
    fs.mkdirSync(skillsDir, { recursive: true });
    const runtime = await createRuntime(dataDir);
    const memory = new Memory({ user: memDir });
    const skillsLib = new SkillLibrary({ builtin: path.join(dataDir, 'builtin'), user: skillsDir });
    const connect = new ConnectService({
      dataDir,
      version: '0.16.0',
      label: `Host-${name}`,
      getLocalOrigin: () => `http://127.0.0.1:${port}`,
      config: {
        enabled: true,
        relayUrl,
        clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
        clerkFrontendApiUrl: '',
        clerkJwtTemplate: 'papilot-relay',
        clerkOAuthClientId: '',
        hostedAppUrl: '',
      },
      tunnel: makeSupervisor(),
      store: runtime.store,
      getMemory: () => memory,
      skillLibrary: skillsLib,
      fetcher: mockFetch,
    });
    const app = await buildApp({
      store: runtime.store,
      workspace: runtime.workspace,
      manuscripts: runtime.manuscripts,
      changes: runtime.changes,
      serialGit: gitQueue(),
      dist: path.join(dataDir, 'dist'),
      version: '0.16.0',
      connect,
      csrf,
      listener: { kind: 'local', port, publicOrigin: '', owner: '' },
    });
    connect.bindSettingsSources({ store: runtime.store, getMemory: () => memory, skillLibrary: skillsLib });
    return { dataDir, memDir, skillsDir, runtime, memory, skillsLib, connect, app, port };
  };

  const hCoord = await makeHost('coord', 7701);
  const hChal = await makeHost('chal', 7702);
  const hDisk = await makeHost('disk', 7703);

  try {
    // --- 1. P1 #1: Sync activation for B pauses its settings POST -> A links -> B MUST fail 409 without committing ---
    let postBStarted!: () => void;
    const postBStartedPromise = new Promise<void>(resolve => { postBStarted = resolve; });
    let releasePostB!: () => void;
    fs.writeFileSync(path.join(hCoord.memDir, 'memory.md'), 'b-local', 'utf8');
    onSettingsPost = async () => {
      postBStarted();
      await new Promise<void>(resolve => { releasePostB = resolve; });
    };
    const actBInFlight = hCoord.app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7701', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenB, expectedUserId: 'user_B', mode: 'auto', activate: true },
    });
    await postBStartedPromise;
    const linkA = await hCoord.app.inject({
      method: 'POST',
      url: '/api/connect/link',
      headers: { host: '127.0.0.1:7701', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenA, expectedUserId: 'user_A', managedTunnelsEnabled: true },
    });
    assert.equal(linkA.statusCode, 200, linkA.body);
    releasePostB();
    const actBRes = await actBInFlight;
    assert.equal(actBRes.statusCode, 409, 'P1 #1: Sync activation for B MUST reject 409 when A linked before POST completed');
    assert.equal(hCoord.connect.status().cloudUserId, 'user_A');
    assert.equal(hCoord.connect.sync.status().enabled, false, 'P1 #1: Conflicting sync activation MUST NOT enable sync');
    assert.equal(hCoord.connect.sync.accountId(), null);

    // --- 2. P2 #7: Link ownership rechecked right after challenge BEFORE provisioning on Relay ---
    const provisionBefore = provisionPostCalls;
    blockChallenge = true;
    const chalLinkA = hChal.app.inject({
      method: 'POST',
      url: '/api/connect/link',
      headers: { host: '127.0.0.1:7702', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenA, expectedUserId: 'user_A', managedTunnelsEnabled: true },
    });
    await challengeStartedPromise;
    const chalActB = await hChal.app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7702', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenB, expectedUserId: 'user_B', mode: 'auto', activate: true },
    });
    assert.equal(chalActB.statusCode, 200);
    releaseChallenge();
    const chalLinkARes = await chalLinkA;
    assert.equal(chalLinkARes.statusCode, 409, 'P2 #7: Link must reject 409 when ownership changed during challenge');
    assert.equal(provisionPostCalls, provisionBefore, 'P2 #7: Link MUST NOT call POST /v1/client/environment-links after ownership changed during challenge');

    // --- 3. P2 #8: Late runSettingsSync response with isCurrent()=false MUST NOT overwrite another account's prefs/baseline ---
    const { runSettingsSync } = await import('../src/web/connect/settings-sync.ts');
    const prevStorage = (globalThis as { localStorage?: Storage }).localStorage;
    const memStorage = new Map<string, string>();
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => memStorage.get(k) ?? null,
      setItem: (k: string, v: string) => { memStorage.set(k, v); },
      removeItem: (k: string) => { memStorage.delete(k); },
    };
    try {
      let currentUser = 'user_A';
      let releaseDelayedA!: () => void;
      const delayedAPromise = runSettingsSync({
        api: async <T,>() => {
          await new Promise<void>(resolve => { releaseDelayedA = resolve; });
          return {
            action: 'pulled',
            state: { enabled: true, scopes: { preferences: true, shortcuts: true, quickNotes: true, memory: true, skills: true, statistics: true }, version: 1, lastSyncedAt: new Date().toISOString(), lastSyncedByDevice: 'Peer', lastError: null },
            appliedClientSettings: { 'papilot:theme': 'dark' },
            syncedClientBaseline: { 'papilot:theme': 'dark' },
            serverChanged: false,
          } as unknown as T;
        },
        clerkToken: tokenA,
        accountId: 'user_A',
        mode: 'pull',
        isCurrent: () => currentUser === 'user_A',
      });
      // Switch to B and complete B's activation with light theme!
      currentUser = 'user_B';
      await runSettingsSync({
        api: async <T,>() => ({
          action: 'pulled',
          state: { enabled: true, scopes: { preferences: true, shortcuts: true, quickNotes: true, memory: true, skills: true, statistics: true }, version: 2, lastSyncedAt: new Date().toISOString(), lastSyncedByDevice: 'PeerB', lastError: null },
          appliedClientSettings: { 'papilot:theme': 'light' },
          syncedClientBaseline: { 'papilot:theme': 'light' },
          serverChanged: false,
        } as unknown as T),
        clerkToken: tokenB,
        accountId: 'user_B',
        mode: 'auto',
        activate: true,
        isCurrent: () => currentUser === 'user_B',
      });
      assert.equal(memStorage.get('papilot:theme'), 'light');
      // Now release A's stale dark-theme response!
      releaseDelayedA();
      const staleARes = await delayedAPromise;
      assert.equal(staleARes.action, 'noop', 'P2 #8: Stale runSettingsSync response must be ignored');
      assert.equal(memStorage.get('papilot:theme'), 'light', 'P2 #8: Stale A response MUST NOT overwrite B theme');
      const storedBaseline = JSON.parse(memStorage.get('papilot:connect:sync-client-baseline') || '{}') as { accountId?: string; values?: Record<string, string | null> };
      assert.equal(storedBaseline.accountId, 'user_B', 'P2 #8: Stale A response MUST NOT overwrite B baseline owner');
      assert.equal(storedBaseline.values?.['papilot:theme'], 'light', 'P2 #8: Stale A response MUST NOT overwrite B baseline');
    } finally {
      (globalThis as { localStorage?: unknown }).localStorage = prevStorage;
    }

    // --- 4. P1 #2, P1 #3, P1 #4, P1 #5, P2 #6: Filesystem permission & merge regressions ---
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const skX1 = '---\nname: SkillX\ndescription: X1.\n---\nSkill X v1.';
      const skX2 = '---\nname: SkillX\ndescription: X2.\n---\nSkill X v2 from peer.';
      const skXLocal = '---\nname: SkillX\ndescription: XLocal.\n---\nSkill X local old.';
      const skXEdit = '---\nname: SkillX\ndescription: XEdit.\n---\nSkill X edited during POST.';
      const skY0 = '---\nname: SkillY\ndescription: Y0.\n---\nSkill Y baseline v0.';
      const skY1 = '---\nname: SkillY\ndescription: Y1.\n---\nSkill Y cloud v1.';
      const skYNew = '---\nname: SkillY\ndescription: YNew.\n---\nSkill Y created during POST.';

      // 4a. P1 #2: Initial Merge with same-ID local & cloud skill where writing cloud copy fails -> retry installs cloud copy (NOT uploading stale local)!
      const tokP2 = makeJwt('user_p12_p2');
      const cP2 = getCloud('user_p12_p2');
      cP2.version = 1;
      cP2.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'm', skills: { skillx: skX1 } };
      hDisk.skillsLib.save('user', 'skillx', skXLocal, undefined);
      const skillXDir = path.join(hDisk.skillsDir, 'skillx');
      fs.chmodSync(skillXDir, 0o500);
      try {
        const mergeFail = await hDisk.app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7703', 'x-papilot-token': csrf },
          payload: { clerkToken: tokP2, expectedUserId: 'user_p12_p2', mode: 'auto', strategy: 'merge', activate: true },
        });
        assert.equal(mergeFail.statusCode, 200, mergeFail.body);
        assert.ok(mergeFail.json().state.lastError);
      } finally {
        fs.chmodSync(skillXDir, 0o700);
      }
      const afterP2 = await hDisk.app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7703', 'x-papilot-token': csrf },
        payload: { clerkToken: tokP2, expectedUserId: 'user_p12_p2', mode: 'auto' },
      });
      assert.equal(afterP2.statusCode, 200, afterP2.body);
      assert.equal(fs.readFileSync(path.join(skillXDir, 'SKILL.md'), 'utf8'), skX1, 'P1 #2: Retry must install accepted cloud skill');
      assert.equal((cP2.payload as { skills?: Record<string, string> }).skills?.skillx, skX1, 'P1 #2: Stale local skill MUST NOT overwrite cloud on retry');

      // 4b. P1 #3a & #3b: Partial write preserves baseline for successful skill X AND never deletes failed-overwrite skill Y with existing baseline!
      hDisk.connect.sync.resetSyncCursor();
      fs.rmSync(hDisk.skillsDir, { recursive: true, force: true });
      fs.mkdirSync(path.join(hDisk.skillsDir, 'skilly'), { recursive: true });
      const tokP3 = makeJwt('user_p12_p3');
      const cP3 = getCloud('user_p12_p3');
      cP3.version = 1;
      cP3.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'm', skills: { skillx: skX1, skilly: skY1 } };
      const skillYDir = path.join(hDisk.skillsDir, 'skilly');
      fs.chmodSync(skillYDir, 0o500);
      try {
        await hDisk.app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7703', 'x-papilot-token': csrf },
          payload: { clerkToken: tokP3, expectedUserId: 'user_p12_p3', mode: 'auto', strategy: 'replace-local', activate: true },
        });
      } finally {
        fs.chmodSync(skillYDir, 0o700);
      }
      // Peer updates X to skX2 BEFORE retry!
      cP3.version = 2;
      cP3.payload = { ...(cP3.payload as Record<string, unknown>), skills: { skillx: skX2, skilly: skY1 } };
      const retryP3a = await hDisk.app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7703', 'x-papilot-token': csrf },
        payload: { clerkToken: tokP3, expectedUserId: 'user_p12_p3', mode: 'auto' },
      });
      assert.equal(retryP3a.statusCode, 200, retryP3a.body);
      assert.equal(fs.readFileSync(path.join(hDisk.skillsDir, 'skillx', 'SKILL.md'), 'utf8'), skX2, 'P1 #3a: Peer update to X MUST be adopted (not overwritten by X1)');
      assert.equal((cP3.payload as { skills?: Record<string, string> }).skills?.skillx, skX2);
      assert.equal(fs.readFileSync(path.join(skillYDir, 'SKILL.md'), 'utf8'), skY1);

      // P1 #3b: Existing baseline Y=skY0 -> peer updates Y=skY1 -> overwrite fails -> retry MUST NOT delete Y from cloud!
      cP3.version = 3;
      cP3.payload = { ...(cP3.payload as Record<string, unknown>), skills: { skillx: skX2, skilly: skY0 } };
      await hDisk.app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7703', 'x-papilot-token': csrf },
        payload: { clerkToken: tokP3, expectedUserId: 'user_p12_p3', mode: 'pull' },
      });
      cP3.version = 4;
      cP3.payload = { ...(cP3.payload as Record<string, unknown>), skills: { skillx: skX2, skilly: skY1 } };
      fs.chmodSync(skillYDir, 0o500);
      try {
        await hDisk.app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7703', 'x-papilot-token': csrf },
          payload: { clerkToken: tokP3, expectedUserId: 'user_p12_p3', mode: 'pull' },
        });
      } finally {
        fs.chmodSync(skillYDir, 0o700);
      }
      const retryP3b = await hDisk.app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7703', 'x-papilot-token': csrf },
        payload: { clerkToken: tokP3, expectedUserId: 'user_p12_p3', mode: 'auto' },
      });
      assert.equal(retryP3b.statusCode, 200, retryP3b.body);
      assert.equal((cP3.payload as { skills?: Record<string, string> }).skills?.skilly, skY1, 'P1 #3b: Excluded failed overwrite MUST NOT be treated as local deletion');
      assert.equal(fs.readFileSync(path.join(skillYDir, 'SKILL.md'), 'utf8'), skY1);

      // 4c. P1 #4: 409 retry during deferred replacement preserves intervening skill edit X and newly created skill Y!
      hDisk.connect.sync.resetSyncCursor();
      fs.rmSync(hDisk.skillsDir, { recursive: true, force: true });
      fs.mkdirSync(hDisk.skillsDir, { recursive: true });
      hDisk.skillsLib.save('user', 'skillx', skXLocal, undefined);
      hDisk.skillsLib.save('user', 'obsolete', skY0, undefined);
      const tokP4 = makeJwt('user_p12_p4');
      const cP4 = getCloud('user_p12_p4');
      cP4.version = 1;
      cP4.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'm1', skills: { skillx: skX1 } };
      fs.chmodSync(hDisk.skillsDir, 0o000);
      try {
        await hDisk.app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7703', 'x-papilot-token': csrf },
          payload: { clerkToken: tokP4, expectedUserId: 'user_p12_p4', mode: 'auto', strategy: 'replace-local', activate: true },
        });
      } finally {
        fs.chmodSync(hDisk.skillsDir, 0o700);
      }
      // Make memory dirty so auto sync triggers Attempt 1 POST; during Attempt 1 edit X, create Y, and return 409!
      fs.writeFileSync(path.join(hDisk.memDir, 'memory.md'), 'm-local-dirty', 'utf8');
      onSettingsPost = () => {
        fs.writeFileSync(path.join(hDisk.skillsDir, 'skillx', 'SKILL.md'), skXEdit, 'utf8');
        hDisk.skillsLib.save('user', 'skilly', skYNew, undefined);
        cP4.version = 2;
        cP4.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'm1', skills: { skillx: skX2 } };
        return new Response(JSON.stringify({
          version: cP4.version,
          clearGeneration: cP4.clearGeneration,
          payload: cP4.payload,
          updatedAt: new Date().toISOString(),
          updatedByDevice: 'Peer',
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      };
      const retry409P4 = await hDisk.app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7703', 'x-papilot-token': csrf },
        payload: { clerkToken: tokP4, expectedUserId: 'user_p12_p4', mode: 'auto' },
      });
      assert.equal(retry409P4.statusCode, 200, retry409P4.body);
      assert.equal(fs.readFileSync(path.join(hDisk.skillsDir, 'skillx', 'SKILL.md'), 'utf8'), skXEdit, 'P1 #4: Intervening edit to X during deferred-replace 409 MUST survive');
      assert.equal(fs.readFileSync(path.join(hDisk.skillsDir, 'skilly', 'SKILL.md'), 'utf8'), skYNew, 'P1 #4: Intervening creation of Y during deferred-replace 409 MUST survive');
      assert.equal(fs.existsSync(path.join(hDisk.skillsDir, 'obsolete', 'SKILL.md')), false, 'P1 #4: Unmodified pre-POST local-only skill should still be removed');

      // 4d. P2 #6: Failed initial memory commit MUST NOT duplicate content on subsequent retries!
      hDisk.connect.sync.resetSyncCursor();
      fs.rmSync(hDisk.skillsDir, { recursive: true, force: true });
      fs.mkdirSync(hDisk.skillsDir, { recursive: true });
      const tokP6 = makeJwt('user_p12_p6');
      const cP6 = getCloud('user_p12_p6');
      cP6.version = 1;
      cP6.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'theirs', skills: {} };
      const memFile = path.join(hDisk.memDir, 'memory.md');
      fs.writeFileSync(memFile, 'mine', 'utf8');
      // Make memDir read-only right when POST runs so cloud accepts `theirs\n\nmine` but local write fails!
      onSettingsPost = () => {
        fs.chmodSync(hDisk.memDir, 0o500);
      };
      try {
        const initMemFail = await hDisk.app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7703', 'x-papilot-token': csrf },
          payload: { clerkToken: tokP6, expectedUserId: 'user_p12_p6', mode: 'auto', strategy: 'merge', activate: true },
        });
        assert.equal(initMemFail.statusCode, 200, initMemFail.body);
        assert.equal((cP6.payload as { memory?: string }).memory, 'theirs\n\nmine');
        // Retry while memDir is STILL read-only -> cloud MUST NOT become `theirs\n\nmine\n\nmine`!
        const retryStillRO = await hDisk.app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7703', 'x-papilot-token': csrf },
          payload: { clerkToken: tokP6, expectedUserId: 'user_p12_p6', mode: 'auto' },
        });
        assert.equal(retryStillRO.statusCode, 200);
        assert.equal((cP6.payload as { memory?: string }).memory, 'theirs\n\nmine', 'P2 #6: Retry while still unwritable MUST NOT duplicate memory in cloud');
      } finally {
        fs.chmodSync(hDisk.memDir, 0o700);
      }
      // Permissions recover -> retry installs exact `theirs\n\nmine` without duplication!
      const retryMemRecover = await hDisk.app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7703', 'x-papilot-token': csrf },
        payload: { clerkToken: tokP6, expectedUserId: 'user_p12_p6', mode: 'auto' },
      });
      assert.equal(retryMemRecover.statusCode, 200, retryMemRecover.body);
      assert.equal(fs.readFileSync(memFile, 'utf8'), 'theirs\n\nmine', 'P2 #6: Recovered memory commit MUST NOT duplicate content locally');
      assert.equal((cP6.payload as { memory?: string }).memory, 'theirs\n\nmine', 'P2 #6: Recovered memory commit MUST NOT duplicate content in cloud');

      // 4e. P1 #5: Unreadable memory.md during applyLocalMemory MUST NOT be overwritten!
      cP6.version += 1;
      cP6.payload = { ...(cP6.payload as Record<string, unknown>), memory: 'peer-mem-overwrite' };
      fs.chmodSync(memFile, 0o000);
      try {
        const unreadableMemPull = await hDisk.app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7703', 'x-papilot-token': csrf },
          payload: { clerkToken: tokP6, expectedUserId: 'user_p12_p6', mode: 'pull' },
        });
        assert.equal(unreadableMemPull.statusCode, 200);
        assert.ok(unreadableMemPull.json().state.lastError, 'P1 #5: Unreadable memory must record warning');
      } finally {
        fs.chmodSync(memFile, 0o600);
      }
      assert.equal(fs.readFileSync(memFile, 'utf8'), 'theirs\n\nmine', 'P1 #5: Unreadable memory file MUST NOT be overwritten');
    }
  } finally {
    await hCoord.connect.close();
    await hChal.connect.close();
    await hDisk.connect.close();
    await hCoord.app.close();
    await hChal.app.close();
    await hDisk.app.close();
    await hCoord.runtime.workspace.close();
    await hChal.runtime.workspace.close();
    await hDisk.runtime.workspace.close();
    hCoord.runtime.store.close();
    hChal.runtime.store.close();
    hDisk.runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 13 regressions: 409 retry ownership check, recovered memory vs newer cloud, nested partial skill init, rejected-skills non-deletion, Use cloud memory edit preservation, epoch guard on unmount, final-read intervening checks, and initial-merge memory deletion', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-p13-'));
  const relayUrl = 'https://relay-p13.papilot.test';
  const csrf = 'csrf_p13';
  const relayKeys = generateEd25519Pem();
  const makeJwt = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.sig`;
  const decodeSub = (authHeader: string): string => {
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    const parts = token.split('.');
    return parts.length === 3 ? String((JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { sub?: string }).sub || '') : 'unknown';
  };
  const tokenA = makeJwt('user_A');
  const tokenB = makeJwt('user_B');

  interface CloudState {
    version: number;
    clearGeneration: number;
    payload: Record<string, unknown> | null;
  }
  const clouds = new Map<string, CloudState>();
  const getCloud = (sub: string): CloudState => {
    let entry = clouds.get(sub);
    if (!entry) {
      entry = { version: 0, clearGeneration: 0, payload: null };
      clouds.set(sub, entry);
    }
    return entry;
  };

  let onSettingsPost: ((body: { expectedVersion: number; payload: Record<string, unknown> }) => Promise<Response | void> | Response | void) | null = null;
  let settingsPostCount = 0;

  const makeSupervisor = (): TunnelSupervisor => {
    const cloudflared: CloudflaredBinaryStatus = { available: true, executablePath: '/bin/cloudflared', version: '2026.1.0', source: 'path' };
    let status: TunnelRuntimeStatus = { state: 'disabled', pid: null, protocol: null, readyConnections: 0, tunnelId: null, tunnelName: null, error: null, cloudflared };
    return {
      status: () => status,
      installBinary: async () => cloudflared,
      applyConfig: async (cfg) => {
        status = cfg
          ? { state: 'connected', pid: 213, protocol: 'http2', readyConnections: 4, tunnelId: cfg.tunnelId ?? null, tunnelName: 'p', error: null, cloudflared }
          : { state: 'disabled', pid: null, protocol: null, readyConnections: 0, tunnelId: null, tunnelName: null, error: null, cloudflared };
        return status;
      },
      close: async () => {
        status = { state: 'disabled', pid: null, protocol: null, readyConnections: 0, tunnelId: null, tunnelName: null, error: null, cloudflared };
      },
    };
  };

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const parsed = new URL(url);
    const method = (init?.method || 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const sub = decodeSub(headers.get('authorization') || '');

    if (parsed.pathname === '/v1/client/settings-sync' && method === 'GET') {
      const c = getCloud(sub);
      return new Response(JSON.stringify({
        version: c.version,
        clearGeneration: c.clearGeneration,
        payload: c.payload,
        updatedAt: c.version > 0 ? new Date().toISOString() : null,
        updatedByDevice: c.version > 0 ? 'Peer' : null,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'POST') {
      settingsPostCount += 1;
      const body = JSON.parse(String(init?.body || '{}')) as { expectedVersion: number; payload: Record<string, unknown>; updatedByDevice?: string };
      if (onSettingsPost) {
        const hook = onSettingsPost;
        onSettingsPost = null;
        const customRes = await hook(body);
        if (customRes) return customRes;
      }
      const c = getCloud(sub);
      if (body.expectedVersion !== c.version) {
        return new Response(JSON.stringify({
          version: c.version,
          clearGeneration: c.clearGeneration,
          payload: c.payload,
          updatedAt: new Date().toISOString(),
          updatedByDevice: 'Peer',
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      c.version += 1;
      c.payload = body.payload;
      return new Response(JSON.stringify({
        version: c.version,
        clearGeneration: c.clearGeneration,
        updatedAt: new Date().toISOString(),
        updatedByDevice: body.updatedByDevice ?? 'Local',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync') {
      return new Response(JSON.stringify(method === 'GET' ? { events: [], nextSeq: 0, hasMore: false, totalCount: 0 } : { accepted: 0, latestSeq: 0 }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/environment-link-challenges' && method === 'POST') {
      return new Response(JSON.stringify({ challenge: `ch-p13-${sub}`, expiresAt: new Date(Date.now() + 60_000).toISOString() }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/environment-links' && method === 'POST') {
      return new Response(JSON.stringify({
        ok: true,
        cloudUserId: sub,
        environmentId: 'env-p13',
        endpoint: { httpBaseUrl: `https://relay-${sub}.papilot.app`, wsBaseUrl: `wss://relay-${sub}.papilot.app`, providerKind: 'cloudflare_tunnel' },
        endpointRuntime: { providerKind: 'cloudflare_tunnel', tunnelId: `tun-${sub}`, tunnelName: 'p', tunnelToken: `tok-${sub}`, originUrl: 'http://127.0.0.1:7711' },
        relayIssuer: relayUrl,
        environmentCredential: `cred-${sub}`,
        cloudMintPublicKey: relayKeys.publicKeyPem,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname.startsWith('/v1/client/environment-links/') && method === 'DELETE') {
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname.endsWith('/tunnel/recovery')) {
      return new Response(JSON.stringify({ status: 'ready' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: `unexpected ${method} ${url}` }), { status: 404, headers: { 'content-type': 'application/json' } });
  };

  const makeHost = async (name: string, port: number) => {
    const dataDir = path.join(dir, name);
    const memDir = path.join(dataDir, 'memory');
    const skillsDir = path.join(dataDir, 'skills');
    fs.mkdirSync(memDir, { recursive: true });
    fs.mkdirSync(skillsDir, { recursive: true });
    const runtime = await createRuntime(dataDir);
    const memory = new Memory({ user: memDir });
    const skillsLib = new SkillLibrary({ builtin: path.join(dataDir, 'builtin'), user: skillsDir });
    const connect = new ConnectService({
      dataDir,
      version: '0.16.0',
      label: `Host-${name}`,
      getLocalOrigin: () => `http://127.0.0.1:${port}`,
      config: {
        enabled: true,
        relayUrl,
        clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
        clerkFrontendApiUrl: '',
        clerkJwtTemplate: 'papilot-relay',
        clerkOAuthClientId: '',
        hostedAppUrl: '',
      },
      tunnel: makeSupervisor(),
      store: runtime.store,
      getMemory: () => memory,
      skillLibrary: skillsLib,
      fetcher: mockFetch,
    });
    const app = await buildApp({
      store: runtime.store,
      workspace: runtime.workspace,
      manuscripts: runtime.manuscripts,
      changes: runtime.changes,
      serialGit: gitQueue(),
      dist: path.join(dataDir, 'dist'),
      version: '0.16.0',
      connect,
      csrf,
      listener: { kind: 'local', port, publicOrigin: '', owner: '' },
    });
    connect.bindSettingsSources({ store: runtime.store, getMemory: () => memory, skillLibrary: skillsLib });
    return { dataDir, memDir, skillsDir, runtime, memory, skillsLib, connect, app, port };
  };

  const h1 = await makeHost('h1', 7711);
  const h2 = await makeHost('h2', 7712);

  try {
    // --- 1. P1 #1: 409 retry MUST revalidate ownership immediately after Attempt 1 POST and issue ZERO second POST ---
    const cB = getCloud('user_B');
    cB.version = 1;
    cB.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'cloud-b-v1', skills: {} };
    fs.writeFileSync(path.join(h1.memDir, 'memory.md'), 'local-initial', 'utf8');
    let post1Started!: () => void;
    const post1StartedPromise = new Promise<void>(resolve => { post1Started = resolve; });
    let releasePost1!: () => void;
    settingsPostCount = 0;
    onSettingsPost = async () => {
      post1Started();
      await new Promise<void>(resolve => { releasePost1 = resolve; });
      cB.version = 2;
      cB.payload = { ...(cB.payload as Record<string, unknown>), memory: 'cloud-b-v2' };
      return new Response(JSON.stringify({
        version: cB.version,
        clearGeneration: 0,
        payload: cB.payload,
        updatedAt: new Date().toISOString(),
        updatedByDevice: 'Peer',
      }), { status: 409, headers: { 'content-type': 'application/json' } });
    };
    const actB = h1.app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7711', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenB, expectedUserId: 'user_B', mode: 'auto', activate: true },
    });
    await post1StartedPromise;
    // Switch ownership to A while B's first POST is in flight, then edit local memory!
    const linkA = await h1.app.inject({
      method: 'POST',
      url: '/api/connect/link',
      headers: { host: '127.0.0.1:7711', 'x-papilot-token': csrf },
      payload: { clerkToken: tokenA, expectedUserId: 'user_A', managedTunnelsEnabled: true },
    });
    assert.equal(linkA.statusCode, 200);
    fs.writeFileSync(path.join(h1.memDir, 'memory.md'), 'secret-a-memory', 'utf8');
    releasePost1();
    const actBRes = await actB;
    assert.equal(actBRes.statusCode, 409, 'P1 #1: B activation must fail 409 immediately after Attempt 1');
    assert.equal(settingsPostCount, 1, 'P1 #1: 409 retry MUST NOT issue a second POST after ownership switched to A');
    assert.equal((cB.payload as { memory?: string }).memory, 'cloud-b-v2', 'P1 #1: A memory MUST NEVER be uploaded to B');

    // --- 2. P2 #7: Module-level epoch blocks late response even when caller's isCurrent() still returns true (unmounted component) ---
    const { runSettingsSync, clearClientSyncBaseline } = await import('../src/web/connect/settings-sync.ts');
    const prevStorage = (globalThis as { localStorage?: Storage }).localStorage;
    const memStorage = new Map<string, string>();
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => memStorage.get(k) ?? null,
      setItem: (k: string, v: string) => { memStorage.set(k, v); },
      removeItem: (k: string) => { memStorage.delete(k); },
    };
    try {
      clearClientSyncBaseline();
      let releaseUnmountedA!: () => void;
      const unmountedA = runSettingsSync({
        api: async <T,>() => {
          await new Promise<void>(resolve => { releaseUnmountedA = resolve; });
          return {
            action: 'pulled',
            state: { enabled: true, scopes: { preferences: true, shortcuts: true, quickNotes: true, memory: true, skills: true, statistics: true }, version: 1, lastSyncedAt: new Date().toISOString(), lastSyncedByDevice: 'Peer', lastError: null },
            appliedClientSettings: { 'papilot:theme': 'dark' },
            syncedClientBaseline: { 'papilot:theme': 'dark' },
            serverChanged: false,
          } as unknown as T;
        },
        clerkToken: tokenA,
        accountId: 'user_A',
        mode: 'auto',
        // Simulate an unmounted component whose ref was never updated for account B:
        isCurrent: () => true,
      });
      clearClientSyncBaseline();
      await runSettingsSync({
        api: async <T,>() => ({
          action: 'pulled',
          state: { enabled: true, scopes: { preferences: true, shortcuts: true, quickNotes: true, memory: true, skills: true, statistics: true }, version: 2, lastSyncedAt: new Date().toISOString(), lastSyncedByDevice: 'PeerB', lastError: null },
          appliedClientSettings: { 'papilot:theme': 'light' },
          syncedClientBaseline: { 'papilot:theme': 'light' },
          serverChanged: false,
        } as unknown as T),
        clerkToken: tokenB,
        accountId: 'user_B',
        mode: 'auto',
        activate: true,
        isCurrent: () => true,
      });
      releaseUnmountedA();
      const staleRes = await unmountedA;
      assert.equal(staleRes.action, 'noop', 'P2 #7: Epoch guard must discard stale response even if caller ref stayed true');
      assert.equal(memStorage.get('papilot:theme'), 'light', 'P2 #7: Unmounted A response MUST NOT flip B theme to dark');
      const storedB = JSON.parse(memStorage.get('papilot:connect:sync-client-baseline') || '{}') as { accountId?: string; values?: Record<string, string | null> };
      assert.equal(storedB.accountId, 'user_B', 'P2 #7: Unmounted A response MUST NOT overwrite B baseline');
    } finally {
      (globalThis as { localStorage?: unknown }).localStorage = prevStorage;
    }

    // --- 3. P2 #10: Initial Merge 409 retry preserves explicit intervening local memory deletion ---
    const tokP10 = makeJwt('user_p13_p10');
    const cP10 = getCloud('user_p13_p10');
    cP10.version = 1;
    cP10.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'cloud-v1', skills: {} };
    const mem2 = path.join(h2.memDir, 'memory.md');
    fs.writeFileSync(mem2, 'local-v1', 'utf8');
    onSettingsPost = () => {
      // User explicitly clears local memory during Attempt 1 POST, and cloud advances to cloud-v2!
      fs.writeFileSync(mem2, '', 'utf8');
      cP10.version = 2;
      cP10.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'cloud-v2', skills: {} };
      return new Response(JSON.stringify({
        version: cP10.version,
        clearGeneration: 0,
        payload: cP10.payload,
        updatedAt: new Date().toISOString(),
        updatedByDevice: 'Peer',
      }), { status: 409, headers: { 'content-type': 'application/json' } });
    };
    const delMemRetry = await h2.app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7712', 'x-papilot-token': csrf },
      payload: { clerkToken: tokP10, expectedUserId: 'user_p13_p10', mode: 'auto', strategy: 'merge', activate: true },
    });
    assert.equal(delMemRetry.statusCode, 200, delMemRetry.body);
    assert.equal(fs.readFileSync(mem2, 'utf8'), '', 'P2 #10: Intervening local memory deletion MUST NOT be resurrected locally');
    assert.equal((cP10.payload as { memory?: string }).memory, '', 'P2 #10: Intervening local memory deletion MUST be preserved in cloud');

    // --- 4. P1 #2, #3, #5, #6: Permission-based recovery & reconciliation regressions ---
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      // 4a. P1 #2: Recovered memory write MUST NOT overwrite newer cloud v3!
      h2.connect.sync.resetSyncCursor();
      const tokP2 = makeJwt('user_p13_p2');
      const cP2 = getCloud('user_p13_p2');
      cP2.version = 1;
      cP2.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'v1', skills: {} };
      fs.writeFileSync(mem2, 'v1', 'utf8');
      await h2.app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7712', 'x-papilot-token': csrf },
        payload: { clerkToken: tokP2, expectedUserId: 'user_p13_p2', mode: 'auto', activate: true },
      });
      // Fail local write of cloud v2, then pull cloud v3 while STILL unwritable!
      cP2.version = 2;
      cP2.payload = { ...(cP2.payload as Record<string, unknown>), memory: 'v2' };
      fs.chmodSync(h2.memDir, 0o500);
      try {
        await h2.app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7712', 'x-papilot-token': csrf },
          payload: { clerkToken: tokP2, expectedUserId: 'user_p13_p2', mode: 'pull' },
        });
        cP2.version = 3;
        cP2.payload = { ...(cP2.payload as Record<string, unknown>), memory: 'v3-newer' };
        await h2.app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7712', 'x-papilot-token': csrf },
          payload: { clerkToken: tokP2, expectedUserId: 'user_p13_p2', mode: 'pull' },
        });
      } finally {
        fs.chmodSync(h2.memDir, 0o700);
      }
      // Permissions restored -> equal-version auto sync MUST adopt `v3-newer`, NOT push `v2` over `v3-newer`!
      const recoverV3 = await h2.app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7712', 'x-papilot-token': csrf },
        payload: { clerkToken: tokP2, expectedUserId: 'user_p13_p2', mode: 'auto' },
      });
      assert.equal(recoverV3.statusCode, 200, recoverV3.body);
      assert.equal(fs.readFileSync(mem2, 'utf8'), 'v3-newer', 'P1 #2: Recovered memory MUST adopt newer cloud v3 locally');
      assert.equal((cP2.payload as { memory?: string }).memory, 'v3-newer', 'P1 #2: Recovered memory v2 MUST NOT overwrite newer cloud v3');

      // 4b. P1 #3: Re-enabling skills with partial install (X succeeds, Y fails) preserves subsequent edits to X!
      h2.connect.sync.resetSyncCursor();
      fs.rmSync(h2.skillsDir, { recursive: true, force: true });
      fs.mkdirSync(path.join(h2.skillsDir, 'skilly'), { recursive: true });
      const tokP3 = makeJwt('user_p13_p3');
      const cP3 = getCloud('user_p13_p3');
      const skX = '---\nname: X\ndescription: X.\n---\nCloud X.';
      const skXEdited = '---\nname: X\ndescription: X edited.\n---\nUser edited X after install.';
      const skY = '---\nname: Y\ndescription: Y.\n---\nCloud Y.';
      cP3.version = 1;
      cP3.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'm', skills: { skillx: skX, skilly: skY } };
      // Activate with skills disabled, then re-enable skills so skills enters `pendingScopeInit`!
      h2.connect.sync.updateConfig({ scopes: { skills: false } });
      await h2.app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7712', 'x-papilot-token': csrf },
        payload: { clerkToken: tokP3, expectedUserId: 'user_p13_p3', mode: 'auto', activate: true },
      });
      h2.connect.sync.updateConfig({ scopes: { skills: true } });
      const skYDir = path.join(h2.skillsDir, 'skilly');
      fs.chmodSync(skYDir, 0o500);
      try {
        await h2.app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7712', 'x-papilot-token': csrf },
          payload: { clerkToken: tokP3, expectedUserId: 'user_p13_p3', mode: 'pull' },
        });
      } finally {
        fs.chmodSync(skYDir, 0o700);
      }
      assert.equal(fs.readFileSync(path.join(h2.skillsDir, 'skillx', 'SKILL.md'), 'utf8'), skX);
      // User edits X locally before retry!
      fs.writeFileSync(path.join(h2.skillsDir, 'skillx', 'SKILL.md'), skXEdited, 'utf8');
      const afterReenableRetry = await h2.app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7712', 'x-papilot-token': csrf },
        payload: { clerkToken: tokP3, expectedUserId: 'user_p13_p3', mode: 'auto' },
      });
      assert.equal(afterReenableRetry.statusCode, 200, afterReenableRetry.body);
      assert.equal(fs.readFileSync(path.join(h2.skillsDir, 'skillx', 'SKILL.md'), 'utf8'), skXEdited, 'P1 #3: Subsequent edit to successfully installed X MUST NOT revert');
      assert.equal((cP3.payload as { skills?: Record<string, string> }).skills?.skillx, skXEdited, 'P1 #3: Subsequent edit to X must upload to cloud');
      assert.equal(fs.readFileSync(path.join(skYDir, 'SKILL.md'), 'utf8'), skY, 'P1 #3: Previously failed Y must install cleanly');

      // 4c. P1 #5: Rejected cloud `skills: null` MUST NOT unlink a skill with a pending failed-overwrite fingerprint!
      h2.connect.sync.resetSyncCursor();
      fs.rmSync(h2.skillsDir, { recursive: true, force: true });
      fs.mkdirSync(h2.skillsDir, { recursive: true });
      h2.skillsLib.save('user', 'skillx', skXEdited, undefined);
      const tokP5 = makeJwt('user_p13_p5');
      const cP5 = getCloud('user_p13_p5');
      cP5.version = 1;
      cP5.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'm', skills: { skillx: skX } };
      const skXDir = path.join(h2.skillsDir, 'skillx');
      fs.chmodSync(skXDir, 0o500);
      try {
        await h2.app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7712', 'x-papilot-token': csrf },
          payload: { clerkToken: tokP5, expectedUserId: 'user_p13_p5', mode: 'auto', strategy: 'merge', activate: true },
        });
      } finally {
        fs.chmodSync(skXDir, 0o700);
      }
      // Return invalid `skills: null` in v2 -> MUST NOT delete local `skillx`!
      cP5.version = 2;
      cP5.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'm', skills: null };
      const rejectedNullPull = await h2.app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7712', 'x-papilot-token': csrf },
        payload: { clerkToken: tokP5, expectedUserId: 'user_p13_p5', mode: 'pull' },
      });
      assert.equal(rejectedNullPull.statusCode, 200);
      assert.equal(fs.existsSync(path.join(skXDir, 'SKILL.md')), true, 'P1 #5: Rejected `skills: null` MUST NOT delete local skill with pending overwrite fingerprint');

      // 4d. P1 #6: Failed Use cloud memory write preserves later user edit after permissions recover!
      h2.connect.sync.resetSyncCursor();
      const tokP6 = makeJwt('user_p13_p6');
      const cP6 = getCloud('user_p13_p6');
      cP6.version = 1;
      cP6.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'cloud-replace-mem', skills: {} };
      fs.writeFileSync(mem2, 'local-before-replace', 'utf8');
      fs.chmodSync(h2.memDir, 0o500);
      try {
        const rlMemFail = await h2.app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7712', 'x-papilot-token': csrf },
          payload: { clerkToken: tokP6, expectedUserId: 'user_p13_p6', mode: 'auto', strategy: 'replace-local', activate: true },
        });
        assert.equal(rlMemFail.statusCode, 200, rlMemFail.body);
        assert.ok(rlMemFail.json().state.lastError);
      } finally {
        fs.chmodSync(h2.memDir, 0o700);
      }
      // User edits memory after restoring permissions -> next pull MUST preserve user's edit!
      fs.writeFileSync(mem2, 'user-edit-after-failed-replace', 'utf8');
      const pullAfterEdit = await h2.app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7712', 'x-papilot-token': csrf },
        payload: { clerkToken: tokP6, expectedUserId: 'user_p13_p6', mode: 'pull' },
      });
      assert.equal(pullAfterEdit.statusCode, 200, pullAfterEdit.body);
      assert.equal(fs.readFileSync(mem2, 'utf8'), 'user-edit-after-failed-replace', 'P1 #6: Subsequent user edit MUST NOT be overwritten after failed Use cloud memory write');
    }
  } finally {
    await h1.connect.close();
    await h2.connect.close();
    await h1.app.close();
    await h2.app.close();
    await h1.runtime.workspace.close();
    await h2.runtime.workspace.close();
    h1.runtime.store.close();
    h2.runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 14 regressions: pull-only memory recovery, deferred Use cloud edit/clear preservation, blocked skill ENOTDIR safety, deleted pending overwrites, direct account switch & cross-tab storage guards, legacy kind migration, and final-read intervening checks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-p14-'));
  const relayUrl = 'https://relay-p14.papilot.test';
  const csrf = 'csrf_p14';
  const makeJwt = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.sig`;
  const decodeSub = (authHeader: string): string => {
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    const parts = token.split('.');
    return parts.length === 3 ? String((JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { sub?: string }).sub || '') : 'unknown';
  };
  const tokenA = makeJwt('user_A');
  const tokenB = makeJwt('user_B');

  interface CloudState {
    version: number;
    clearGeneration: number;
    payload: Record<string, unknown> | null;
  }
  const clouds = new Map<string, CloudState>();
  const getCloud = (sub: string): CloudState => {
    let entry = clouds.get(sub);
    if (!entry) {
      entry = { version: 0, clearGeneration: 0, payload: null };
      clouds.set(sub, entry);
    }
    return entry;
  };

  let onSettingsPost: (() => Promise<void> | void) | null = null;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const parsed = new URL(url);
    const method = (init?.method || 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const sub = decodeSub(headers.get('authorization') || '');

    if (parsed.pathname === '/v1/client/settings-sync' && method === 'GET') {
      const c = getCloud(sub);
      return new Response(JSON.stringify({
        version: c.version,
        clearGeneration: c.clearGeneration,
        payload: c.payload,
        updatedAt: c.version > 0 ? new Date().toISOString() : null,
        updatedByDevice: c.version > 0 ? 'Peer' : null,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'POST') {
      if (onSettingsPost) {
        const hook = onSettingsPost;
        onSettingsPost = null;
        await hook();
      }
      const body = JSON.parse(String(init?.body || '{}')) as { expectedVersion: number; payload: Record<string, unknown>; updatedByDevice?: string };
      const c = getCloud(sub);
      if (body.expectedVersion !== c.version) {
        return new Response(JSON.stringify({
          version: c.version,
          clearGeneration: c.clearGeneration,
          payload: c.payload,
          updatedAt: new Date().toISOString(),
          updatedByDevice: 'Peer',
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      c.version += 1;
      c.payload = body.payload;
      return new Response(JSON.stringify({
        version: c.version,
        clearGeneration: c.clearGeneration,
        updatedAt: new Date().toISOString(),
        updatedByDevice: body.updatedByDevice ?? 'Local',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync') {
      return new Response(JSON.stringify(method === 'GET' ? { events: [], nextSeq: 0, hasMore: false, totalCount: 0 } : { accepted: 0, latestSeq: 0 }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: `unexpected ${method} ${url}` }), { status: 404, headers: { 'content-type': 'application/json' } });
  };

  const dataDir = path.join(dir, 'host');
  const memDir = path.join(dataDir, 'memory');
  const skillsDir = path.join(dataDir, 'skills');
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  const runtime = await createRuntime(dataDir);
  const memory = new Memory({ user: memDir });
  const skillsLib = new SkillLibrary({ builtin: path.join(dataDir, 'builtin'), user: skillsDir });
  const connect = new ConnectService({
    dataDir,
    version: '0.16.0',
    label: 'Host-P14',
    getLocalOrigin: () => 'http://127.0.0.1:7721',
    config: {
      enabled: true,
      relayUrl,
      clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
      clerkFrontendApiUrl: '',
      clerkJwtTemplate: 'papilot-relay',
      clerkOAuthClientId: '',
      hostedAppUrl: '',
    },
    store: runtime.store,
    getMemory: () => memory,
    skillLibrary: skillsLib,
    fetcher: mockFetch,
  });
  const app = await buildApp({
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    serialGit: gitQueue(),
    dist: path.join(dataDir, 'dist'),
    version: '0.16.0',
    connect,
    csrf,
    listener: { kind: 'local', port: 7721, publicOrigin: '', owner: '' },
  });
  connect.bindSettingsSources({ store: runtime.store, getMemory: () => memory, skillLibrary: skillsLib });

  const memFile = path.join(memDir, 'memory.md');
  const skFooCloud = '---\nname: Foo\ndescription: Cloud Foo.\n---\nCloud foo content.';
  const skFooLocal = '---\nname: Foo\ndescription: Local Foo.\n---\nLocal foo content.';

  try {
    // --- 1. P1 #3: Blocked skill installation (extensionless regular file `foo` -> ENOTDIR) MUST warn & NOT delete cloud `foo` on next push ---
    const tok3 = makeJwt('user_p14_p3');
    const c3 = getCloud('user_p14_p3');
    c3.version = 1;
    c3.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'm', skills: { foo: skFooCloud } };
    fs.writeFileSync(path.join(skillsDir, 'foo'), 'blocking regular file', 'utf8');
    const blockedRL = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7721', 'x-papilot-token': csrf },
      payload: { clerkToken: tok3, expectedUserId: 'user_p14_p3', mode: 'auto', strategy: 'replace-local', activate: true },
    });
    assert.equal(blockedRL.statusCode, 200, blockedRL.body);
    assert.ok(blockedRL.json().state.lastError, 'P1 #3: Blocked skill destination must record warning');
    const pushAfterBlocked = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7721', 'x-papilot-token': csrf },
      payload: { clerkToken: tok3, expectedUserId: 'user_p14_p3', mode: 'push' },
    });
    assert.equal(pushAfterBlocked.statusCode, 200, pushAfterBlocked.body);
    assert.equal((c3.payload as { skills?: Record<string, string> }).skills?.foo, skFooCloud, 'P1 #3: Blocked skill installation MUST NOT delete cloud skill on next push');
    fs.rmSync(path.join(skillsDir, 'foo'), { force: true });

    // --- 2. P2 #8: Legacy pendingSkillRemovals entry without `kind` migrates conservatively to `overwrite` and NEVER unlinks local file ---
    connect.sync.resetSyncCursor();
    const tok8 = makeJwt('user_p14_p8');
    const c8 = getCloud('user_p14_p8');
    c8.version = 1;
    c8.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'm', skills: {} };
    skillsLib.save('user', 'legacy', skFooLocal, undefined);
    const { createHash } = await import('node:crypto');
    const legacyHash = createHash('sha256').update(skFooLocal, 'utf8').digest('hex');
    const syncFilePath = path.join(dataDir, 'connect', 'settings-sync.json');
    fs.writeFileSync(syncFilePath, JSON.stringify({
      enabled: true,
      accountId: 'user_p14_p8',
      clearGeneration: 0,
      scopes: { preferences: true, shortcuts: true, quickNotes: true, memory: true, skills: true, statistics: true },
      version: 1,
      lastSyncedAt: new Date().toISOString(),
      lastSyncedByDevice: 'Peer',
      lastError: null,
      lastSyncedSkillIds: [],
      lastSyncedPayload: { schemaVersion: 1, skills: {} },
      pendingScopeInit: [],
      pendingReconcileScopes: ['skills'],
      pendingReplaceLocalScopes: [],
      pendingSkillRemovals: [{ id: 'legacy', contentHash: legacyHash }],
      activityLastSeq: 0,
    }), 'utf8');
    // Force reload from disk by clearing cache
    (connect.sync as unknown as { fileCache: unknown }).fileCache = null;
    const legacyPull = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7721', 'x-papilot-token': csrf },
      payload: { clerkToken: tok8, expectedUserId: 'user_p14_p8', mode: 'pull' },
    });
    assert.equal(legacyPull.statusCode, 200, legacyPull.body);
    assert.equal(fs.existsSync(path.join(skillsDir, 'legacy', 'SKILL.md')), true, 'P2 #8: Legacy pending entry without kind MUST NOT unlink local skill');
    fs.rmSync(path.join(skillsDir, 'legacy'), { recursive: true, force: true });

    // --- 3. P2 #6 & P2 #7: Direct A -> B transition works without intermediate clear AND cross-tab shared storage rejects stale Tab A ---
    const { runSettingsSync, clearClientSyncBaseline } = await import('../src/web/connect/settings-sync.ts');
    const prevStorage = (globalThis as { localStorage?: Storage }).localStorage;
    const memStorage = new Map<string, string>();
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => memStorage.get(k) ?? null,
      setItem: (k: string, v: string) => { memStorage.set(k, v); },
      removeItem: (k: string) => { memStorage.delete(k); },
    };
    try {
      clearClientSyncBaseline();
      // P2 #6: Complete A sync, then transition DIRECTLY to B without calling clearClientSyncBaseline()!
      await runSettingsSync({
        api: async <T,>() => ({
          action: 'pulled',
          state: { enabled: true, scopes: { preferences: true, shortcuts: true, quickNotes: true, memory: true, skills: true, statistics: true }, version: 1, lastSyncedAt: new Date().toISOString(), lastSyncedByDevice: 'PeerA', lastError: null },
          appliedClientSettings: { 'papilot:theme': 'dark' },
          syncedClientBaseline: { 'papilot:theme': 'dark' },
          serverChanged: false,
        } as unknown as T),
        clerkToken: tokenA,
        accountId: 'user_A',
        mode: 'pull',
      });
      assert.equal(memStorage.get('papilot:theme'), 'dark');
      const directB = await runSettingsSync({
        api: async <T,>() => ({
          action: 'pulled',
          state: { enabled: true, scopes: { preferences: true, shortcuts: true, quickNotes: true, memory: true, skills: true, statistics: true }, version: 2, lastSyncedAt: new Date().toISOString(), lastSyncedByDevice: 'PeerB', lastError: null },
          appliedClientSettings: { 'papilot:theme': 'light' },
          syncedClientBaseline: { 'papilot:theme': 'light' },
          serverChanged: false,
        } as unknown as T),
        clerkToken: tokenB,
        accountId: 'user_B',
        mode: 'pull',
      });
      assert.equal(directB.action, 'pulled', 'P2 #6: Direct account transition A -> B MUST NOT permanently suppress B');
      assert.equal(memStorage.get('papilot:theme'), 'light');

      // P2 #7: Cross-tab race — Tab A starts delayed pull, Tab B writes baseline & owner to shared localStorage (simulating another tab without touching Tab A's module epoch), Tab A resolves!
      clearClientSyncBaseline();
      let releaseTabA!: () => void;
      const tabAPull = runSettingsSync({
        api: async <T,>() => {
          await new Promise<void>(resolve => { releaseTabA = resolve; });
          return {
            action: 'pulled',
            state: { enabled: true, scopes: { preferences: true, shortcuts: true, quickNotes: true, memory: true, skills: true, statistics: true }, version: 1, lastSyncedAt: new Date().toISOString(), lastSyncedByDevice: 'PeerA', lastError: null },
            appliedClientSettings: { 'papilot:theme': 'dark' },
            syncedClientBaseline: { 'papilot:theme': 'dark' },
            serverChanged: false,
          } as unknown as T;
        },
        clerkToken: tokenA,
        accountId: 'user_A',
        mode: 'pull',
      });
      // Simulate Tab B (separate browser tab, separate JS module) completing sync & writing shared localStorage directly!
      memStorage.set('papilot:theme', 'light');
      memStorage.set('papilot:connect:sync-client-baseline', JSON.stringify({ accountId: 'user_B', version: 2, values: { 'papilot:theme': 'light' } }));
      memStorage.set('papilot:connect:sync-client-owner', JSON.stringify({ accountId: 'user_B', epoch: 99 }));
      releaseTabA();
      const tabARes = await tabAPull;
      assert.equal(tabARes.action, 'noop', 'P2 #7: Delayed Tab A response MUST be ignored after Tab B updated shared storage');
      assert.equal(memStorage.get('papilot:theme'), 'light', 'P2 #7: Tab A MUST NOT overwrite Tab B theme');
      const finalBase = JSON.parse(memStorage.get('papilot:connect:sync-client-baseline') || '{}') as { accountId?: string };
      assert.equal(finalBase.accountId, 'user_B', 'P2 #7: Tab A MUST NOT overwrite Tab B baseline');
    } finally {
      (globalThis as { localStorage?: unknown }).localStorage = prevStorage;
    }

    // --- 4. Pass 13 #9 deterministic checks: applyLocalMemory & applyLocalUserSkills preflight verification ---
    fs.writeFileSync(memFile, 'user-edited-after-preflight', 'utf8');
    const memIntervening = (connect.sync as unknown as { applyLocalMemory: (t: string, e?: string) => string }).applyLocalMemory('cloud-text', 'preflight-old');
    assert.equal(memIntervening, 'intervening', 'Pass 13 #9: applyLocalMemory must detect intervening edit against preflight');
    assert.equal(fs.readFileSync(memFile, 'utf8'), 'user-edited-after-preflight');
    skillsLib.save('user', 'appeared', skFooLocal, undefined);
    const skillOutcome: { preservedIntervening?: boolean } = {};
    (connect.sync as unknown as {
      applyLocalUserSkills: (
        inc: Record<string, string>,
        prev: string[],
        allow: boolean,
        replaceAll: boolean,
        w?: string[],
        s?: Set<string>,
        o?: { preservedIntervening?: boolean },
        pre?: Record<string, string>,
      ) => boolean;
    }).applyLocalUserSkills({}, [], true, true, [], new Set(), skillOutcome, {});
    assert.equal(skillOutcome.preservedIntervening, true, 'Pass 13 #9: Newly appearing skill absent from preflight must be preserved');
    assert.equal(fs.existsSync(path.join(skillsDir, 'appeared', 'SKILL.md')), true);
    fs.rmSync(path.join(skillsDir, 'appeared'), { recursive: true, force: true });

    // --- 5. P1 #1, P1 #2, P2 #4, P2 #5: Permission-based recovery & deletion regressions ---
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      // 5a. P1 #1: Failed pull-only memory merge MUST upload combined `CLOUD\n\nLOCAL` on push once writable!
      connect.sync.resetSyncCursor();
      const tok1 = makeJwt('user_p14_p1');
      const c1 = getCloud('user_p14_p1');
      c1.version = 1;
      c1.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'CLOUD', skills: {} };
      fs.writeFileSync(memFile, 'LOCAL', 'utf8');
      connect.sync.updateConfig({ scopes: { memory: false } });
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7721', 'x-papilot-token': csrf },
        payload: { clerkToken: tok1, expectedUserId: 'user_p14_p1', mode: 'auto', activate: true },
      });
      connect.sync.updateConfig({ scopes: { memory: true } });
      fs.chmodSync(memDir, 0o500);
      try {
        await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7721', 'x-papilot-token': csrf },
          payload: { clerkToken: tok1, expectedUserId: 'user_p14_p1', mode: 'pull' },
        });
      } finally {
        fs.chmodSync(memDir, 0o700);
      }
      const pushAfterPullMerge = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7721', 'x-papilot-token': csrf },
        payload: { clerkToken: tok1, expectedUserId: 'user_p14_p1', mode: 'push' },
      });
      assert.equal(pushAfterPullMerge.statusCode, 200, pushAfterPullMerge.body);
      assert.equal(fs.readFileSync(memFile, 'utf8'), 'CLOUD\n\nLOCAL', 'P1 #1: Disk must retain combined CLOUD\\n\\nLOCAL');
      assert.equal((c1.payload as { memory?: string }).memory, 'CLOUD\n\nLOCAL', 'P1 #1: Pull-only pending merge MUST upload local text to cloud on recovery');

      // 5b. P1 #2: Deferred Use cloud memory write -> user writes USER-EDIT -> pull MUST preserve USER-EDIT!
      connect.sync.resetSyncCursor();
      const tok2 = makeJwt('user_p14_p2');
      const c2 = getCloud('user_p14_p2');
      c2.version = 1;
      c2.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'CLOUD-DEF', skills: {} };
      fs.writeFileSync(memFile, 'ORIG-DEF', 'utf8');
      fs.chmodSync(memFile, 0o000);
      try {
        await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7721', 'x-papilot-token': csrf },
          payload: { clerkToken: tok2, expectedUserId: 'user_p14_p2', mode: 'auto', strategy: 'replace-local', activate: true },
        });
      } finally {
        fs.chmodSync(memFile, 0o600);
      }
      // Make memDir unwritable (0500) with readable memFile, run auto -> deferred commit fails & records fingerprint!
      fs.chmodSync(memDir, 0o500);
      try {
        await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7721', 'x-papilot-token': csrf },
          payload: { clerkToken: tok2, expectedUserId: 'user_p14_p2', mode: 'auto' },
        });
      } finally {
        fs.chmodSync(memDir, 0o700);
      }
      fs.writeFileSync(memFile, 'USER-EDIT', 'utf8');
      const pullAfterDeferredEdit = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7721', 'x-papilot-token': csrf },
        payload: { clerkToken: tok2, expectedUserId: 'user_p14_p2', mode: 'pull' },
      });
      assert.equal(pullAfterDeferredEdit.statusCode, 200, pullAfterDeferredEdit.body);
      assert.equal(fs.readFileSync(memFile, 'utf8'), 'USER-EDIT', 'P1 #2: Deferred Use cloud MUST NOT overwrite subsequent USER-EDIT');
      assert.equal(pullAfterDeferredEdit.json().hasPendingLocalChanges, true);

      // 5c. P2 #4: Explicitly clearing memory to '' after failed first Use cloud write MUST be preserved on pull!
      connect.sync.resetSyncCursor();
      const tok4 = makeJwt('user_p14_p4');
      const c4 = getCloud('user_p14_p4');
      c4.version = 1;
      c4.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'CLOUD-CLR', skills: {} };
      fs.writeFileSync(memFile, 'LOCAL-NONEMPTY', 'utf8');
      fs.chmodSync(memDir, 0o500);
      try {
        await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7721', 'x-papilot-token': csrf },
          payload: { clerkToken: tok4, expectedUserId: 'user_p14_p4', mode: 'auto', strategy: 'replace-local', activate: true },
        });
      } finally {
        fs.chmodSync(memDir, 0o700);
      }
      fs.writeFileSync(memFile, '', 'utf8');
      const pullAfterClear = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7721', 'x-papilot-token': csrf },
        payload: { clerkToken: tok4, expectedUserId: 'user_p14_p4', mode: 'pull' },
      });
      assert.equal(pullAfterClear.statusCode, 200, pullAfterClear.body);
      assert.equal(fs.readFileSync(memFile, 'utf8'), '', 'P2 #4: Explicitly cleared memory after failed Use cloud MUST stay empty');
      assert.equal(pullAfterClear.json().hasPendingLocalChanges, true, 'P2 #4: Explicit clear must report pending local changes');

      // 5d. P2 #5a & #5b: Deleting a skill after failed overwrite MUST NOT resurrect it on pull OR during an unrelated upload!
      connect.sync.resetSyncCursor();
      const tok5 = makeJwt('user_p14_p5');
      const c5 = getCloud('user_p14_p5');
      c5.version = 1;
      c5.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'm5', skills: { foo: skFooCloud } };
      skillsLib.save('user', 'foo', skFooLocal, undefined);
      const fooDir = path.join(skillsDir, 'foo');
      fs.chmodSync(fooDir, 0o500);
      try {
        await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7721', 'x-papilot-token': csrf },
          payload: { clerkToken: tok5, expectedUserId: 'user_p14_p5', mode: 'auto', strategy: 'merge', activate: true },
        });
      } finally {
        fs.chmodSync(fooDir, 0o700);
      }
      // P2 #5b: Delete `foo` during an unrelated memory upload -> MUST NOT recreate `foo`!
      fs.writeFileSync(memFile, 'm5-local-edit', 'utf8');
      onSettingsPost = () => {
        fs.rmSync(fooDir, { recursive: true, force: true });
      };
      const delDuringPost = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7721', 'x-papilot-token': csrf },
        payload: { clerkToken: tok5, expectedUserId: 'user_p14_p5', mode: 'auto' },
      });
      assert.equal(delDuringPost.statusCode, 200, delDuringPost.body);
      assert.equal(fs.existsSync(path.join(fooDir, 'SKILL.md')), false, 'P2 #5b: User-deleted pending overwrite MUST NOT be recreated during upload');
      assert.equal(delDuringPost.json().hasPendingLocalChanges, true);

      // P2 #5a: Fail overwrite of `foo` again, delete `foo` BEFORE retry pull -> pull MUST NOT reinstall `foo`!
      connect.sync.resetSyncCursor();
      const tok5a = makeJwt('user_p14_p5a');
      const c5a = getCloud('user_p14_p5a');
      c5a.version = 1;
      c5a.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'm5a', skills: { foo: skFooCloud } };
      skillsLib.save('user', 'foo', skFooLocal, undefined);
      fs.chmodSync(fooDir, 0o500);
      try {
        await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7721', 'x-papilot-token': csrf },
          payload: { clerkToken: tok5a, expectedUserId: 'user_p14_p5a', mode: 'auto', strategy: 'merge', activate: true },
        });
      } finally {
        fs.chmodSync(fooDir, 0o700);
      }
      fs.rmSync(fooDir, { recursive: true, force: true });
      const pullAfterDelOverwrite = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7721', 'x-papilot-token': csrf },
        payload: { clerkToken: tok5a, expectedUserId: 'user_p14_p5a', mode: 'pull' },
      });
      assert.equal(pullAfterDelOverwrite.statusCode, 200, pullAfterDelOverwrite.body);
      assert.equal(fs.existsSync(path.join(fooDir, 'SKILL.md')), false, 'P2 #5a: Deleting a failed-overwrite skill before retry MUST NOT reinstall it on pull');
      assert.equal(pullAfterDelOverwrite.json().hasPendingLocalChanges, true, 'P2 #5a: Deleted failed-overwrite skill must flag pending changes');
    }
  } finally {
    await connect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 15 regressions: pull-only memory recovery, legacy migrations, skipped-reconcile deletions, same-account cross-tab guard, and direct Clerk account transition', async () => {
  const { createHash } = await import('node:crypto');
  const { runSettingsSync, bindClientSyncAccount, readClientSyncOwner } = await import('../src/web/connect/settings-sync.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-pass15-'));
  const relayUrl = 'https://relay.papilot.test';
  const csrf = 'csrf-pass15';

  const cloudByUser = new Map<string, { version: number; clearGeneration: number; payload: Record<string, unknown> | null }>();
  const getCloud = (sub: string) => {
    let entry = cloudByUser.get(sub);
    if (!entry) {
      entry = { version: 0, clearGeneration: 0, payload: null };
      cloudByUser.set(sub, entry);
    }
    return entry;
  };
  const makeJwt = (sub: string) => {
    const hdr = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
    return `${hdr}.${body}.sig`;
  };
  const subFromAuth = (headers: HeadersInit | undefined): string => {
    const h = new Headers(headers);
    const auth = h.get('authorization') || '';
    const tok = auth.replace(/^Bearer\s+/i, '');
    const parts = tok.split('.');
    return parts.length === 3 ? (JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { sub: string }).sub : '';
  };

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method || 'GET').toUpperCase();
    const sub = subFromAuth(init?.headers);
    const c = getCloud(sub);
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'GET') {
      return new Response(JSON.stringify({
        version: c.version,
        clearGeneration: c.clearGeneration,
        updatedAt: c.version > 0 ? new Date().toISOString() : null,
        updatedByDevice: c.version > 0 ? 'Peer' : null,
        payload: c.payload,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'POST') {
      const body = JSON.parse(String(init?.body || '{}')) as {
        expectedVersion?: number;
        payload?: Record<string, unknown>;
        updatedByDevice?: string;
      };
      if (body.expectedVersion !== undefined && body.expectedVersion !== c.version) {
        return new Response(JSON.stringify({
          error: 'version_conflict',
          version: c.version,
          clearGeneration: c.clearGeneration,
          payload: c.payload,
          updatedAt: new Date().toISOString(),
          updatedByDevice: 'Peer',
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      c.version += 1;
      c.payload = body.payload ?? null;
      return new Response(JSON.stringify({
        version: c.version,
        clearGeneration: c.clearGeneration,
        updatedAt: new Date().toISOString(),
        updatedByDevice: body.updatedByDevice ?? 'Local',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync') {
      return new Response(JSON.stringify(
        method === 'GET' ? { events: [], nextSeq: 0, hasMore: false, totalCount: 0 } : { accepted: 0, latestSeq: 0 },
      ), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: `unexpected ${method} ${url}` }), { status: 404, headers: { 'content-type': 'application/json' } });
  };

  const dataDir = path.join(dir, 'host');
  const memDir = path.join(dataDir, 'memory');
  const skillsDir = path.join(dataDir, 'skills');
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  const runtime = await createRuntime(dataDir);
  const memory = new Memory({ user: memDir });
  const skillsLib = new SkillLibrary({ builtin: path.join(dataDir, 'builtin'), user: skillsDir });
  const connect = new ConnectService({
    dataDir,
    version: '0.16.0',
    label: 'Host-P15',
    getLocalOrigin: () => 'http://127.0.0.1:7722',
    config: {
      enabled: true,
      relayUrl,
      clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
      clerkFrontendApiUrl: '',
      clerkJwtTemplate: 'papilot-relay',
      clerkOAuthClientId: '',
      hostedAppUrl: '',
    },
    store: runtime.store,
    getMemory: () => memory,
    skillLibrary: skillsLib,
    fetcher: mockFetch,
  });
  const app = await buildApp({
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    serialGit: gitQueue(),
    dist: path.join(dataDir, 'dist'),
    version: '0.16.0',
    connect,
    csrf,
    listener: { kind: 'local', port: 7722, publicOrigin: '', owner: '' },
  });
  connect.bindSettingsSources({ store: runtime.store, getMemory: () => memory, skillLibrary: skillsLib });

  const memFile = path.join(memDir, 'memory.md');
  const syncFilePath = path.join(dataDir, 'connect', 'settings-sync.json');
  const skFooCloud = '---\nname: Foo\ndescription: Cloud Foo.\n---\nCloud foo content.';
  const skFooLocal = '---\nname: Foo\ndescription: Local Foo.\n---\nLocal foo content.';
  const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

  try {
    // --- 1. P1 #2: Legacy pendingMemoryCommit without provenance/cloudAccepted MUST NOT lose LOCAL ---
    connect.sync.resetSyncCursor();
    const tokLegMem = makeJwt('user_p15_legmem');
    const cLegMem = getCloud('user_p15_legmem');
    cLegMem.version = 1;
    cLegMem.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'REMOTE', skills: {} };
    fs.writeFileSync(memFile, 'LOCAL', 'utf8');
    // Persist legacy f55fc610-format pendingMemoryCommit (only targetText + localHash, no provenance/cloudAccepted).
    const legacyMemState = {
      enabled: true,
      accountId: 'user_p15_legmem',
      clearGeneration: 0,
      version: 1,
      lastSyncedAt: new Date().toISOString(),
      lastSyncedByDevice: 'peer',
      lastError: 'Could not write personal memory.',
      scopes: { preferences: true, shortcuts: true, quickNotes: true, memory: true, skills: true, statistics: true },
      lastSyncedSkillIds: [],
      lastSyncedPayload: { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: '', skills: {} },
      pendingScopeInit: [],
      pendingReconcileScopes: ['memory'],
      pendingReplaceLocalScopes: [],
      pendingSkillRemovals: [],
      pendingMemoryCommit: {
        targetText: 'REMOTE\n\nLOCAL',
        localHash: sha256('LOCAL'),
      },
      activityLastSeq: 0,
    };
    fs.writeFileSync(syncFilePath, JSON.stringify(legacyMemState), 'utf8');
    (connect.sync as unknown as { fileCache: unknown }).fileCache = null;
    const legMemPush = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7722', 'x-papilot-token': csrf },
      payload: { clerkToken: tokLegMem, expectedUserId: 'user_p15_legmem', mode: 'push' },
    });
    assert.equal(legMemPush.statusCode, 200, legMemPush.body);
    assert.equal(fs.readFileSync(memFile, 'utf8'), 'REMOTE\n\nLOCAL', 'P1 #2: Legacy pendingMemoryCommit MUST preserve LOCAL on disk');
    assert.equal((cLegMem.payload as { memory?: string }).memory, 'REMOTE\n\nLOCAL', 'P1 #2: Legacy pendingMemoryCommit MUST upload combined REMOTE\\n\\nLOCAL to cloud');

    // --- 2. P1 #3: Legacy pendingSkillRemovals without kind MUST migrate as ambiguous and NOT delete peer-recreated cloud skill ---
    connect.sync.resetSyncCursor();
    const tokLegSkill = makeJwt('user_p15_legskill');
    const cLegSkill = getCloud('user_p15_legskill');
    cLegSkill.version = 2;
    cLegSkill.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: '', skills: { foo: skFooCloud } };
    fs.rmSync(path.join(skillsDir, 'foo'), { recursive: true, force: true });
    const legacySkillState = {
      enabled: true,
      accountId: 'user_p15_legskill',
      clearGeneration: 0,
      version: 1,
      lastSyncedAt: new Date().toISOString(),
      lastSyncedByDevice: 'peer',
      lastError: 'Could not update skills.',
      scopes: { preferences: true, shortcuts: true, quickNotes: true, memory: true, skills: true, statistics: true },
      lastSyncedSkillIds: [],
      lastSyncedPayload: { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: '', skills: {} },
      pendingScopeInit: [],
      pendingReconcileScopes: ['skills'],
      pendingReplaceLocalScopes: [],
      pendingSkillRemovals: [{ id: 'foo', contentHash: sha256(skFooLocal) }],
      pendingMemoryCommit: null,
      activityLastSeq: 0,
    };
    fs.writeFileSync(syncFilePath, JSON.stringify(legacySkillState), 'utf8');
    (connect.sync as unknown as { fileCache: unknown }).fileCache = null;
    const legSkillPush = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7722', 'x-papilot-token': csrf },
      payload: { clerkToken: tokLegSkill, expectedUserId: 'user_p15_legskill', mode: 'push' },
    });
    assert.equal(legSkillPush.statusCode, 200, legSkillPush.body);
    assert.equal((cLegSkill.payload as { skills?: Record<string, string> }).skills?.foo, skFooCloud, 'P1 #3: Legacy pendingSkillRemovals without kind MUST NOT delete peer-recreated cloud skill');
    assert.equal(fs.readFileSync(path.join(skillsDir, 'foo', 'SKILL.md'), 'utf8'), skFooCloud, 'P1 #3: Peer-recreated cloud skill MUST be installed on disk');
    fs.rmSync(path.join(skillsDir, 'foo'), { recursive: true, force: true });

    // --- 3. P2 #5: Same-account delayed v2 response MUST NOT roll back Tab B's v3 baseline/preferences ---
    const memStorage = new Map<string, string>();
    const prevStorage = (globalThis as { localStorage?: unknown }).localStorage;
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => memStorage.get(k) ?? null,
      setItem: (k: string, v: string) => { memStorage.set(k, v); },
      removeItem: (k: string) => { memStorage.delete(k); },
      clear: () => { memStorage.clear(); },
      get length() { return memStorage.size; },
      key: (i: number) => [...memStorage.keys()][i] ?? null,
    };
    try {
      bindClientSyncAccount('user_same_tab');
      memStorage.set('papilot:theme', 'dark');
      memStorage.set('papilot:connect:sync-client-baseline', JSON.stringify({
        accountId: 'user_same_tab',
        version: 1,
        values: { 'papilot:theme': 'dark' },
      }));
      let releaseTabA!: () => void;
      const tabAGate = new Promise<void>(resolve => { releaseTabA = resolve; });
      const tabAPull = runSettingsSync({
        api: (async () => {
          await tabAGate;
          return {
            action: 'pulled',
            state: {
              enabled: true,
              version: 2,
              lastSyncedAt: '2026-01-01T00:00:00Z',
              lastSyncedByDevice: 'peer',
              lastError: null,
              scopes: { preferences: true, shortcuts: true, quickNotes: true, memory: true, skills: true, statistics: true },
            },
            appliedClientSettings: { 'papilot:theme': 'light' },
            syncedClientBaseline: { 'papilot:theme': 'light' },
            serverChanged: false,
          };
        }) as never,
        accountId: 'user_same_tab',
        mode: 'pull',
      });
      await new Promise(resolve => setTimeout(resolve, 10));
      // Simulate Tab B committing v3 with dark theme while Tab A's v2 pull is in flight.
      memStorage.set('papilot:theme', 'dark');
      memStorage.set('papilot:connect:sync-client-baseline', JSON.stringify({
        accountId: 'user_same_tab',
        version: 3,
        values: { 'papilot:theme': 'dark' },
      }));
      releaseTabA();
      const tabARes = await tabAPull;
      assert.equal(tabARes.action, 'noop', 'P2 #5: Delayed same-account v2 response MUST be discarded after Tab B committed v3');
      assert.equal(memStorage.get('papilot:theme'), 'dark', 'P2 #5: Delayed v2 response MUST NOT overwrite Tab B dark theme');
      const finalBase = JSON.parse(memStorage.get('papilot:connect:sync-client-baseline') || '{}') as { version?: number };
      assert.equal(finalBase.version, 3, 'P2 #5: Delayed v2 response MUST NOT roll back v3 baseline');
      assert.equal(readClientSyncOwner(), 'user_same_tab');
    } finally {
      (globalThis as { localStorage?: unknown }).localStorage = prevStorage;
    }

    // --- 4. P2 #6: Direct Clerk account transition A -> B unlocks server sync while preserving stale-tab 409 ---
    connect.sync.resetSyncCursor();
    const tokA = makeJwt('user_p15_A');
    const tokB = makeJwt('user_p15_B');
    const cA = getCloud('user_p15_A');
    cA.version = 1;
    cA.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'mem-A', skills: {} };
    const cB = getCloud('user_p15_B');
    cB.version = 1;
    cB.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'mem-B', skills: {} };
    fs.writeFileSync(memFile, 'mem-A', 'utf8');
    const actA = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7722', 'x-papilot-token': csrf },
      payload: { clerkToken: tokA, expectedUserId: 'user_p15_A', mode: 'auto', strategy: 'merge', activate: true },
    });
    assert.equal(actA.statusCode, 200, actA.body);
    // Unconfirmed stale request from B without transition MUST still be rejected with 409.
    const blockedPreview = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/preview',
      headers: { host: '127.0.0.1:7722', 'x-papilot-token': csrf },
      payload: { clerkToken: tokB, expectedUserId: 'user_p15_B' },
    });
    assert.equal(blockedPreview.statusCode, 409, 'P2 #6: Unconfirmed B preview while A owns cursor must still return 409');
    // Transition with wrong previousUserId MUST be rejected with 409.
    const badTrans = await app.inject({
      method: 'POST',
      url: '/api/connect/account/transition',
      headers: { host: '127.0.0.1:7722', 'x-papilot-token': csrf },
      payload: { clerkToken: tokB, expectedUserId: 'user_p15_B', previousUserId: 'user_wrong' },
    });
    assert.equal(badTrans.statusCode, 409, 'P2 #6: Transition with mismatched previousUserId must return 409');
    // Explicit confirmed transition A -> B succeeds, disables sync and clears cursor for fresh consent.
    const goodTrans = await app.inject({
      method: 'POST',
      url: '/api/connect/account/transition',
      headers: { host: '127.0.0.1:7722', 'x-papilot-token': csrf },
      payload: { clerkToken: tokB, expectedUserId: 'user_p15_B', previousUserId: 'user_p15_A' },
    });
    assert.equal(goodTrans.statusCode, 200, goodTrans.body);
    assert.equal(goodTrans.json().sync.enabled, false, 'P2 #6: Transition must disable sync and require fresh consent');
    assert.equal(connect.sync.accountId(), null, 'P2 #6: Transition must reset previous sync owner');
    // Now B's preview, config, and activation all succeed cleanly!
    const okPreviewB = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/preview',
      headers: { host: '127.0.0.1:7722', 'x-papilot-token': csrf },
      payload: { clerkToken: tokB, expectedUserId: 'user_p15_B' },
    });
    assert.equal(okPreviewB.statusCode, 200, okPreviewB.body);
    assert.equal(okPreviewB.json().hasCloudData, true);
    const okConfigB = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/config',
      headers: { host: '127.0.0.1:7722', 'x-papilot-token': csrf },
      payload: { expectedUserId: 'user_p15_B', scopes: { memory: true } },
    });
    assert.equal(okConfigB.statusCode, 200, okConfigB.body);
    const okActB = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7722', 'x-papilot-token': csrf },
      payload: { clerkToken: tokB, expectedUserId: 'user_p15_B', mode: 'auto', strategy: 'replace-local', activate: true },
    });
    assert.equal(okActB.statusCode, 200, okActB.body);
    assert.equal(fs.readFileSync(memFile, 'utf8'), 'mem-B');

    // --- 5. Permission-based tests for P1 #1 and P2 #4 ---
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      // 5a. P1 #1: Pull-only memory merge fails write -> peer edits cloud to REMOTE-EDIT -> retry push MUST preserve BOTH!
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const tokP1a = makeJwt('user_p15_p1a');
      const cP1a = getCloud('user_p15_p1a');
      cP1a.version = 1;
      cP1a.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'REMOTE', skills: {} };
      fs.writeFileSync(memFile, 'LOCAL', 'utf8');
      connect.sync.updateConfig({ scopes: { memory: false } });
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7722', 'x-papilot-token': csrf },
        payload: { clerkToken: tokP1a, expectedUserId: 'user_p15_p1a', mode: 'auto', activate: true },
      });
      connect.sync.updateConfig({ scopes: { memory: true } });
      fs.chmodSync(memDir, 0o500);
      try {
        await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7722', 'x-papilot-token': csrf },
          payload: { clerkToken: tokP1a, expectedUserId: 'user_p15_p1a', mode: 'pull' },
        });
      } finally {
        fs.chmodSync(memDir, 0o700);
      }
      // Peer changes cloud memory to REMOTE-EDIT while local disk write had failed.
      cP1a.version = 2;
      cP1a.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'REMOTE-EDIT', skills: {} };
      const retryPush1a = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7722', 'x-papilot-token': csrf },
        payload: { clerkToken: tokP1a, expectedUserId: 'user_p15_p1a', mode: 'push' },
      });
      assert.equal(retryPush1a.statusCode, 200, retryPush1a.body);
      assert.equal(fs.readFileSync(memFile, 'utf8'), 'REMOTE-EDIT\n\nLOCAL', 'P1 #1: Disk must contain REMOTE-EDIT\\n\\nLOCAL');
      assert.equal((cP1a.payload as { memory?: string }).memory, 'REMOTE-EDIT\n\nLOCAL', 'P1 #1: Cloud must preserve peer REMOTE-EDIT and LOCAL');

      // 5b. P1 #1 (intervening local edit): Pull-only merge fails write -> user edits LOCAL-EDIT -> retry push preserves BOTH!
      connect.sync.resetSyncCursor();
      const tokP1b = makeJwt('user_p15_p1b');
      const cP1b = getCloud('user_p15_p1b');
      cP1b.version = 1;
      cP1b.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'REMOTE', skills: {} };
      fs.writeFileSync(memFile, 'LOCAL', 'utf8');
      connect.sync.updateConfig({ scopes: { memory: false } });
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7722', 'x-papilot-token': csrf },
        payload: { clerkToken: tokP1b, expectedUserId: 'user_p15_p1b', mode: 'auto', activate: true },
      });
      connect.sync.updateConfig({ scopes: { memory: true } });
      fs.chmodSync(memDir, 0o500);
      try {
        await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7722', 'x-papilot-token': csrf },
          payload: { clerkToken: tokP1b, expectedUserId: 'user_p15_p1b', mode: 'pull' },
        });
      } finally {
        fs.chmodSync(memDir, 0o700);
      }
      fs.writeFileSync(memFile, 'LOCAL-EDIT', 'utf8');
      const retryPush1b = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7722', 'x-papilot-token': csrf },
        payload: { clerkToken: tokP1b, expectedUserId: 'user_p15_p1b', mode: 'push' },
      });
      assert.equal(retryPush1b.statusCode, 200, retryPush1b.body);
      assert.equal(fs.readFileSync(memFile, 'utf8'), 'REMOTE\n\nLOCAL-EDIT', 'P1 #1: Intervening local edit must merge with REMOTE');
      assert.equal((cP1b.payload as { memory?: string }).memory, 'REMOTE\n\nLOCAL-EDIT', 'P1 #1: Cloud must preserve REMOTE and LOCAL-EDIT');

      // 5c. P2 #4: Deleted failed-overwrite skill MUST survive a skipped skills reconciliation (invalid bad.md)!
      connect.sync.resetSyncCursor();
      const tokP4 = makeJwt('user_p15_p4');
      const cP4 = getCloud('user_p15_p4');
      cP4.version = 1;
      cP4.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: '', skills: { foo: skFooCloud } };
      const fooDir = path.join(skillsDir, 'foo');
      const badFile = path.join(skillsDir, 'bad.md');
      fs.rmSync(fooDir, { recursive: true, force: true });
      fs.rmSync(badFile, { force: true });
      skillsLib.save('user', 'foo', skFooLocal, undefined);
      fs.chmodSync(fooDir, 0o500);
      try {
        await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7722', 'x-papilot-token': csrf },
          payload: { clerkToken: tokP4, expectedUserId: 'user_p15_p4', mode: 'auto', strategy: 'merge', activate: true },
        });
      } finally {
        fs.chmodSync(fooDir, 0o700);
      }
      // Delete foo AND introduce invalid bad.md so skills reconciliation is skipped on pull.
      fs.rmSync(fooDir, { recursive: true, force: true });
      fs.writeFileSync(badFile, '', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7722', 'x-papilot-token': csrf },
        payload: { clerkToken: tokP4, expectedUserId: 'user_p15_p4', mode: 'pull' },
      });
      // Fix bad.md and pull again: foo MUST NOT be reinstalled!
      fs.rmSync(badFile, { force: true });
      const pullAfterFixBad = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7722', 'x-papilot-token': csrf },
        payload: { clerkToken: tokP4, expectedUserId: 'user_p15_p4', mode: 'pull' },
      });
      assert.equal(pullAfterFixBad.statusCode, 200, pullAfterFixBad.body);
      assert.equal(fs.existsSync(path.join(fooDir, 'SKILL.md')), false, 'P2 #4: Deleted overwrite skill MUST NOT be reinstalled after fixing unrelated bad.md');
      assert.equal(pullAfterFixBad.json().hasPendingLocalChanges, true, 'P2 #4: Deleted overwrite skill must still flag pending local changes');
      const pushAfterFixBad = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7722', 'x-papilot-token': csrf },
        payload: { clerkToken: tokP4, expectedUserId: 'user_p15_p4', mode: 'push' },
      });
      assert.equal(pushAfterFixBad.statusCode, 200, pushAfterFixBad.body);
      assert.equal((cP4.payload as { skills?: Record<string, string> }).skills?.foo, undefined, 'P2 #4: Subsequent push must delete foo from cloud');
    }
  } finally {
    await connect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 16 regressions: populated-baseline legacy skills, initial-merge intervening memory edits, confirmed account ownership & token freshness, quick-note preset conflict retry, lost-POST memory dedup, recreated-skill 409 retry, concurrent same-account pulls, and persistent browser transition retry', async () => {
  const { createHash } = await import('node:crypto');
  const {
    runSettingsSync,
    bindClientSyncAccount,
    beginClientAccountTransition,
    ensureAccountTransitionReady,
    readPendingAccountTransition,
    clearPendingAccountTransition,
  } = await import('../src/web/connect/settings-sync.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-pass16-'));
  const relayUrl = 'https://relay.papilot.test';
  const csrf = 'csrf-pass16';

  const cloudByUser = new Map<string, { version: number; clearGeneration: number; payload: Record<string, unknown> | null }>();
  const getCloud = (sub: string) => {
    let entry = cloudByUser.get(sub);
    if (!entry) {
      entry = { version: 0, clearGeneration: 0, payload: null };
      cloudByUser.set(sub, entry);
    }
    return entry;
  };
  const makeJwt = (sub: string, extra?: Record<string, unknown>) => {
    const hdr = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600, ...extra })).toString('base64url');
    return `${hdr}.${body}.sig`;
  };
  const parseToken = (headers: HeadersInit | undefined): { sub: string; invalid?: boolean } => {
    const h = new Headers(headers);
    const tok = (h.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const parts = tok.split('.');
    if (parts.length !== 3) return { sub: '' };
    return JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { sub: string; invalid?: boolean };
  };

  let onGetHook: ((sub: string) => Promise<void> | void) | null = null;
  let onPostHook: ((sub: string, body: { expectedVersion?: number; payload?: Record<string, unknown> }) => Promise<Response | void> | Response | void) | null = null;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method || 'GET').toUpperCase();
    const claims = parseToken(init?.headers);
    if (claims.invalid) {
      return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { 'content-type': 'application/json' } });
    }
    const c = getCloud(claims.sub);
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'GET') {
      if (onGetHook) await onGetHook(claims.sub);
      return new Response(JSON.stringify({
        version: c.version,
        clearGeneration: c.clearGeneration,
        updatedAt: c.version > 0 ? new Date().toISOString() : null,
        updatedByDevice: c.version > 0 ? 'Peer' : null,
        payload: c.payload,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'POST') {
      const body = JSON.parse(String(init?.body || '{}')) as {
        expectedVersion?: number;
        payload?: Record<string, unknown>;
        updatedByDevice?: string;
      };
      if (onPostHook) {
        const custom = await onPostHook(claims.sub, body);
        if (custom) return custom;
      }
      if (body.expectedVersion !== undefined && body.expectedVersion !== c.version) {
        return new Response(JSON.stringify({
          error: 'version_conflict',
          version: c.version,
          clearGeneration: c.clearGeneration,
          payload: c.payload,
          updatedAt: new Date().toISOString(),
          updatedByDevice: 'Peer',
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      c.version += 1;
      c.payload = body.payload ?? null;
      return new Response(JSON.stringify({
        version: c.version,
        clearGeneration: c.clearGeneration,
        updatedAt: new Date().toISOString(),
        updatedByDevice: body.updatedByDevice ?? 'Local',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync') {
      return new Response(JSON.stringify(
        method === 'GET' ? { events: [], nextSeq: 0, hasMore: false, totalCount: 0 } : { accepted: 0, latestSeq: 0 },
      ), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: `unexpected ${method} ${url}` }), { status: 404, headers: { 'content-type': 'application/json' } });
  };

  const dataDir = path.join(dir, 'host');
  const memDir = path.join(dataDir, 'memory');
  const skillsDir = path.join(dataDir, 'skills');
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  const runtime = await createRuntime(dataDir);
  const memory = new Memory({ user: memDir });
  const skillsLib = new SkillLibrary({ builtin: path.join(dataDir, 'builtin'), user: skillsDir });
  const connect = new ConnectService({
    dataDir,
    version: '0.16.0',
    label: 'Host-P16',
    getLocalOrigin: () => 'http://127.0.0.1:7723',
    config: {
      enabled: true,
      relayUrl,
      clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
      clerkFrontendApiUrl: '',
      clerkJwtTemplate: 'papilot-relay',
      clerkOAuthClientId: '',
      hostedAppUrl: '',
    },
    store: runtime.store,
    getMemory: () => memory,
    skillLibrary: skillsLib,
    fetcher: mockFetch,
  });
  const app = await buildApp({
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    serialGit: gitQueue(),
    dist: path.join(dataDir, 'dist'),
    version: '0.16.0',
    connect,
    csrf,
    listener: { kind: 'local', port: 7723, publicOrigin: '', owner: '' },
  });
  connect.bindSettingsSources({ store: runtime.store, getMemory: () => memory, skillLibrary: skillsLib });

  const memFile = path.join(memDir, 'memory.md');
  const syncFilePath = path.join(dataDir, 'connect', 'settings-sync.json');
  const skFooCloud = '---\nname: Foo\ndescription: Cloud Foo.\n---\nCloud foo content.';
  const skFooLocal = '---\nname: Foo\ndescription: Local Foo.\n---\nLocal foo content.';
  const skFooRecreated = '---\nname: Foo\ndescription: Recreated Foo.\n---\nRecreated foo content.';
  const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

  try {
    // --- 1. P1 #1: Populated previous skill baseline MUST NOT delete in either direction ---
    // 1a: Missing kind (ambiguous), local absent, peer-recreated in cloud, foo in previous baseline -> MUST keep cloud foo!
    connect.sync.resetSyncCursor();
    const tok1a = makeJwt('user_p16_1a');
    const c1a = getCloud('user_p16_1a');
    c1a.version = 2;
    c1a.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: '', skills: { foo: skFooCloud } };
    fs.rmSync(path.join(skillsDir, 'foo'), { recursive: true, force: true });
    fs.writeFileSync(syncFilePath, JSON.stringify({
      enabled: true,
      accountId: 'user_p16_1a',
      clearGeneration: 0,
      version: 1,
      lastSyncedAt: new Date().toISOString(),
      lastSyncedByDevice: 'Peer',
      lastError: null,
      scopes: { preferences: true, shortcuts: true, quickNotes: true, memory: true, skills: true, statistics: true },
      lastSyncedSkillIds: ['foo'],
      lastSyncedPayload: { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: '', skills: { foo: skFooLocal } },
      pendingScopeInit: [],
      pendingReconcileScopes: ['skills'],
      pendingReplaceLocalScopes: [],
      pendingSkillRemovals: [{ id: 'foo', contentHash: sha256(skFooLocal) }],
      pendingDeletedSkills: [],
      pendingMemoryCommit: null,
      activityLastSeq: 0,
    }), 'utf8');
    (connect.sync as unknown as { fileCache: unknown }).fileCache = null;
    const res1a = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7723', 'x-papilot-token': csrf },
      payload: { clerkToken: tok1a, expectedUserId: 'user_p16_1a', mode: 'push' },
    });
    assert.equal(res1a.statusCode, 200, res1a.body);
    assert.equal((c1a.payload as { skills?: Record<string, string> }).skills?.foo, skFooCloud, 'P1 #1a: Ambiguous legacy record with populated baseline MUST NOT delete cloud foo');
    assert.equal(fs.readFileSync(path.join(skillsDir, 'foo', 'SKILL.md'), 'utf8'), skFooCloud);
    fs.rmSync(path.join(skillsDir, 'foo'), { recursive: true, force: true });

    // 1b: Both ambiguous AND explicit overwrite, local unchanged, cloud absent, foo in previous baseline -> pull MUST NOT unlink local foo!
    for (const kindField of [undefined, 'overwrite'] as const) {
      connect.sync.resetSyncCursor();
      const uid = `user_p16_1b_${kindField ?? 'legacy'}`;
      const tok1b = makeJwt(uid);
      const c1b = getCloud(uid);
      c1b.version = 2;
      c1b.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: '', skills: {} };
      fs.rmSync(path.join(skillsDir, 'foo'), { recursive: true, force: true });
      skillsLib.save('user', 'foo', skFooLocal, undefined);
      fs.writeFileSync(syncFilePath, JSON.stringify({
        enabled: true,
        accountId: uid,
        clearGeneration: 0,
        version: 1,
        lastSyncedAt: new Date().toISOString(),
        lastSyncedByDevice: 'Peer',
        lastError: null,
        scopes: { preferences: true, shortcuts: true, quickNotes: true, memory: true, skills: true, statistics: true },
        lastSyncedSkillIds: ['foo'],
        lastSyncedPayload: { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: '', skills: { foo: skFooLocal } },
        pendingScopeInit: [],
        pendingReconcileScopes: ['skills'],
        pendingReplaceLocalScopes: [],
        pendingSkillRemovals: [{ id: 'foo', contentHash: sha256(skFooLocal), ...(kindField ? { kind: kindField } : {}) }],
        pendingDeletedSkills: [],
        pendingMemoryCommit: null,
        activityLastSeq: 0,
      }), 'utf8');
      (connect.sync as unknown as { fileCache: unknown }).fileCache = null;
      const res1b = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7723', 'x-papilot-token': csrf },
        payload: { clerkToken: tok1b, expectedUserId: uid, mode: 'pull' },
      });
      assert.equal(res1b.statusCode, 200, res1b.body);
      assert.equal(fs.readFileSync(path.join(skillsDir, 'foo', 'SKILL.md'), 'utf8'), skFooLocal, `P1 #1b (${kindField ?? 'legacy'}): Pull MUST NOT unlink protected local foo`);
      fs.rmSync(path.join(skillsDir, 'foo'), { recursive: true, force: true });
    }

    // --- 2. P1 #2: Intervening local edit during successful initial-merge memory push MUST NOT erase NEW_REMOTE ---
    connect.sync.resetSyncCursor();
    const tok2 = makeJwt('user_p16_2');
    const c2 = getCloud('user_p16_2');
    c2.version = 2;
    c2.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'NEW_REMOTE', skills: {} };
    fs.writeFileSync(memFile, 'LOCAL', 'utf8');
    onPostHook = (sub) => {
      if (sub === 'user_p16_2') {
        onPostHook = null;
        fs.writeFileSync(memFile, 'LOCAL-EDIT', 'utf8');
      }
    };
    const res2 = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7723', 'x-papilot-token': csrf },
      payload: { clerkToken: tok2, expectedUserId: 'user_p16_2', mode: 'auto', strategy: 'merge', activate: true },
    });
    assert.equal(res2.statusCode, 200, res2.body);
    assert.equal(fs.readFileSync(memFile, 'utf8'), 'NEW_REMOTE\n\nLOCAL-EDIT', 'P1 #2: Intervening edit must reconcile with NEW_REMOTE on disk');
    assert.equal(res2.json().hasPendingLocalChanges, true);
    const res2FollowUp = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7723', 'x-papilot-token': csrf },
      payload: { clerkToken: tok2, expectedUserId: 'user_p16_2', mode: 'push' },
    });
    assert.equal(res2FollowUp.statusCode, 200, res2FollowUp.body);
    assert.equal((c2.payload as { memory?: string }).memory, 'NEW_REMOTE\n\nLOCAL-EDIT', 'P1 #2: Follow-up push MUST preserve NEW_REMOTE alongside LOCAL-EDIT');

    // --- 3. P1 #3 & P2 #9: Confirmed transition closes ownership gap, invalidates in-flight A with no cursor, and enforces Relay token freshness ---
    connect.sync.resetSyncCursor();
    const tok3A = makeJwt('user_p16_3A');
    const tok3B = makeJwt('user_p16_3B');
    const tok3BInvalid = makeJwt('user_p16_3B', { invalid: true });
    getCloud('user_p16_3A').version = 1;
    getCloud('user_p16_3A').payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'mA', skills: {} };
    getCloud('user_p16_3B').version = 1;
    getCloud('user_p16_3B').payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'mB', skills: {} };
    fs.writeFileSync(memFile, 'mA', 'utf8');
    await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7723', 'x-papilot-token': csrf },
      payload: { clerkToken: tok3A, expectedUserId: 'user_p16_3A', mode: 'auto', strategy: 'merge', activate: true },
    });
    // P2 #9: Relay-rejected token MUST fail with 401 and leave A's sync cursor untouched!
    const badFresh = await app.inject({
      method: 'POST',
      url: '/api/connect/account/transition',
      headers: { host: '127.0.0.1:7723', 'x-papilot-token': csrf },
      payload: { clerkToken: tok3BInvalid, expectedUserId: 'user_p16_3B', previousUserId: 'user_p16_3A' },
    });
    assert.equal(badFresh.statusCode, 401, 'P2 #9: Relay-rejected token must return 401');
    assert.equal(connect.sync.accountId(), 'user_p16_3A', 'P2 #9: Rejected transition must not reset A cursor');

    // P1 #3a: Confirmed A -> B resets cursor AND binds confirmed browser ownership to B so delayed A activation gets 409!
    const okTrans3 = await app.inject({
      method: 'POST',
      url: '/api/connect/account/transition',
      headers: { host: '127.0.0.1:7723', 'x-papilot-token': csrf },
      payload: { clerkToken: tok3B, expectedUserId: 'user_p16_3B', previousUserId: 'user_p16_3A' },
    });
    assert.equal(okTrans3.statusCode, 200, okTrans3.body);
    assert.equal(connect.sync.accountId(), null);
    const delayedActA = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7723', 'x-papilot-token': csrf },
      payload: { clerkToken: tok3A, expectedUserId: 'user_p16_3A', mode: 'auto', strategy: 'merge', activate: true },
    });
    assert.equal(delayedActA.statusCode, 409, 'P1 #3a: Delayed A activation after A->B transition MUST return 409');
    const previewB3 = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/preview',
      headers: { host: '127.0.0.1:7723', 'x-papilot-token': csrf },
      payload: { clerkToken: tok3B, expectedUserId: 'user_p16_3B' },
    });
    assert.equal(previewB3.statusCode, 200, 'P1 #3a: B preview must succeed after confirmed A->B transition');

    // P1 #3b: A's first activation is still fetching (no cursor yet) when B confirms transition -> A MUST NOT commit!
    connect.clearConfirmedBrowserAccount();
    connect.sync.resetSyncCursor();
    let releaseAGet!: () => void;
    let aGetStarted!: () => void;
    const aGetReady = new Promise<void>(resolve => { aGetStarted = resolve; });
    const aGetGate = new Promise<void>(resolve => { releaseAGet = resolve; });
    onGetHook = async (sub) => {
      if (sub === 'user_p16_3A') {
        onGetHook = null;
        aGetStarted();
        await aGetGate;
      }
    };
    const inFlightActA = app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7723', 'x-papilot-token': csrf },
      payload: { clerkToken: tok3A, expectedUserId: 'user_p16_3A', mode: 'auto', strategy: 'merge', activate: true },
    });
    await aGetReady;
    const transWhileNoCursor = await app.inject({
      method: 'POST',
      url: '/api/connect/account/transition',
      headers: { host: '127.0.0.1:7723', 'x-papilot-token': csrf },
      payload: { clerkToken: tok3B, expectedUserId: 'user_p16_3B', previousUserId: 'user_p16_3A' },
    });
    assert.equal(transWhileNoCursor.statusCode, 200, transWhileNoCursor.body);
    releaseAGet();
    await inFlightActA;
    assert.equal(connect.sync.status().enabled, false, 'P1 #3b: In-flight A activation MUST NOT enable sync after B transition');
    assert.equal(connect.sync.accountId(), null, 'P1 #3b: In-flight A activation MUST NOT claim cursor after B transition');

    // --- 4. P1 #4: Initial-merge quick-notes conflict retry MUST preserve peer notes when user restores presets ---
    connect.clearConfirmedBrowserAccount();
    connect.sync.resetSyncCursor();
    const tok4 = makeJwt('user_p16_4');
    const c4 = getCloud('user_p16_4');
    const qLocal = { id: 'local', label: 'Local', instruction: 'Local inst', color: 'amber', kind: 'comment' };
    const qPeer = { id: 'peer', label: 'Peer', instruction: 'Peer inst', color: 'blue', kind: 'comment' };
    const qAdded = { id: 'added', label: 'Added', instruction: 'Added inst', color: 'green', kind: 'comment' };
    c4.version = 1;
    c4.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, quickNotes: [qPeer], memory: '', skills: {} };
    runtime.store.savePreference('quick-notes', [qLocal]);
    let post4Count = 0;
    let attempt1NoteIds: string[] = [];
    onPostHook = (sub, body) => {
      if (sub === 'user_p16_4' && post4Count === 0) {
        post4Count += 1;
        attempt1NoteIds = (((body.payload as { quickNotes?: Array<{ id: string }> })?.quickNotes) ?? []).map(n => n.id);
        // User restores presets locally AND peer adds `added` -> triggers 409!
        runtime.store.savePreference('quick-notes', undefined);
        c4.version = 2;
        c4.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, quickNotes: [qPeer, qAdded], memory: '', skills: {} };
      }
    };
    const res4 = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7723', 'x-papilot-token': csrf },
      payload: { clerkToken: tok4, expectedUserId: 'user_p16_4', mode: 'auto', strategy: 'merge', activate: true },
    });
    onPostHook = null;
    assert.equal(res4.statusCode, 200, res4.body);
    assert.ok(attempt1NoteIds.includes('local'), 'P1 #4: Attempt 1 MUST include the local quick note');
    const finalNotes4 = ((c4.payload as { quickNotes?: Array<{ id: string }> }).quickNotes ?? []).map(n => n.id);
    assert.deepEqual(finalNotes4, ['peer', 'added'], 'P1 #4: Restoring presets during initial 409 MUST preserve peer and added notes');

    // --- 5. P2 #5: Idempotent initial-merge retry when cloud already contains REMOTE\n\nLOCAL ---
    connect.sync.resetSyncCursor();
    const tok5 = makeJwt('user_p16_5');
    const c5 = getCloud('user_p16_5');
    c5.version = 2;
    c5.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'REMOTE\n\nLOCAL', skills: {} };
    fs.writeFileSync(memFile, 'LOCAL', 'utf8');
    const res5 = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7723', 'x-papilot-token': csrf },
      payload: { clerkToken: tok5, expectedUserId: 'user_p16_5', mode: 'auto', strategy: 'merge', activate: true },
    });
    assert.equal(res5.statusCode, 200, res5.body);
    assert.equal(fs.readFileSync(memFile, 'utf8'), 'REMOTE\n\nLOCAL', 'P2 #5: Must NOT duplicate LOCAL');
    assert.equal((c5.payload as { memory?: string }).memory, 'REMOTE\n\nLOCAL');

    // --- 6. P2 #6: Recreating a pendingDeletedSkill during a 409 retry MUST preserve it in cloud ---
    connect.sync.resetSyncCursor();
    const tok6 = makeJwt('user_p16_6');
    const c6 = getCloud('user_p16_6');
    c6.version = 1;
    c6.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'm6', skills: { foo: skFooCloud } };
    fs.rmSync(path.join(skillsDir, 'foo'), { recursive: true, force: true });
    fs.writeFileSync(memFile, 'm6', 'utf8');
    fs.writeFileSync(syncFilePath, JSON.stringify({
      enabled: true,
      accountId: 'user_p16_6',
      clearGeneration: 0,
      version: 1,
      lastSyncedAt: new Date().toISOString(),
      lastSyncedByDevice: 'Peer',
      lastError: null,
      scopes: { preferences: true, shortcuts: true, quickNotes: true, memory: true, skills: true, statistics: true },
      lastSyncedSkillIds: ['foo'],
      lastSyncedPayload: { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'm6', skills: { foo: skFooCloud } },
      pendingScopeInit: [],
      pendingReconcileScopes: ['skills'],
      pendingReplaceLocalScopes: [],
      pendingSkillRemovals: [],
      pendingDeletedSkills: ['foo'],
      pendingMemoryCommit: null,
      activityLastSeq: 0,
    }), 'utf8');
    (connect.sync as unknown as { fileCache: unknown }).fileCache = null;
    let post6Count = 0;
    onPostHook = (sub) => {
      if (sub === 'user_p16_6' && post6Count === 0) {
        post6Count += 1;
        // User recreates foo locally AND peer bumps version -> triggers 409!
        skillsLib.save('user', 'foo', skFooRecreated, undefined);
        c6.version = 2;
        c6.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'm6-peer', skills: { foo: skFooCloud } };
      }
    };
    const res6 = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7723', 'x-papilot-token': csrf },
      payload: { clerkToken: tok6, expectedUserId: 'user_p16_6', mode: 'push' },
    });
    onPostHook = null;
    assert.equal(res6.statusCode, 200, res6.body);
    assert.equal((c6.payload as { skills?: Record<string, string> }).skills?.foo, skFooRecreated, 'P2 #6: Recreated skill during 409 retry MUST be preserved and uploaded');
    fs.rmSync(path.join(skillsDir, 'foo'), { recursive: true, force: true });

    // --- 7. P2 #7 & P2 #8: Concurrent same-account pulls (v1->v2->v3) + persistent browser transition retry ---
    const memStorage = new Map<string, string>();
    const prevStorage = (globalThis as { localStorage?: unknown }).localStorage;
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => memStorage.get(k) ?? null,
      setItem: (k: string, v: string) => { memStorage.set(k, v); },
      removeItem: (k: string) => { memStorage.delete(k); },
      clear: () => { memStorage.clear(); },
      get length() { return memStorage.size; },
      key: (i: number) => [...memStorage.keys()][i] ?? null,
    };
    try {
      // P2 #7: Two pulls start at v1 ('en'); Pull 1 applies v2 ('fr'); Pull 2 returns v3 ('de') -> MUST apply 'de' cleanly!
      bindClientSyncAccount('user_p16_7');
      memStorage.set('papilot:language', 'en');
      memStorage.set('papilot:connect:sync-client-baseline', JSON.stringify({
        accountId: 'user_p16_7',
        version: 1,
        values: { 'papilot:language': 'en' },
      }));
      let releasePull2!: () => void;
      const pull2Gate = new Promise<void>(resolve => { releasePull2 = resolve; });
      const pull1 = runSettingsSync({
        api: (async () => ({
          action: 'pulled',
          state: {
            enabled: true,
            version: 2,
            lastSyncedAt: '2026-01-01T00:00:00Z',
            lastSyncedByDevice: 'peer',
            lastError: null,
            scopes: { preferences: true, shortcuts: true, quickNotes: true, memory: true, skills: true, statistics: true },
          },
          appliedClientSettings: { 'papilot:language': 'fr' },
          syncedClientBaseline: { 'papilot:language': 'fr' },
          serverChanged: false,
        })) as never,
        accountId: 'user_p16_7',
        mode: 'pull',
      });
      const pull2 = runSettingsSync({
        api: (async () => {
          await pull2Gate;
          return {
            action: 'pulled',
            state: {
              enabled: true,
              version: 3,
              lastSyncedAt: '2026-01-01T00:00:01Z',
              lastSyncedByDevice: 'peer',
              lastError: null,
              scopes: { preferences: true, shortcuts: true, quickNotes: true, memory: true, skills: true, statistics: true },
            },
            appliedClientSettings: { 'papilot:language': 'de' },
            syncedClientBaseline: { 'papilot:language': 'de' },
            serverChanged: false,
          };
        }) as never,
        accountId: 'user_p16_7',
        mode: 'pull',
      });
      await pull1;
      assert.equal(memStorage.get('papilot:language'), 'fr');
      releasePull2();
      const resPull2 = await pull2;
      assert.equal(memStorage.get('papilot:language'), 'de', 'P2 #7: Pull 2 (v3) MUST apply de over intermediate synced v2 fr');
      assert.equal(resPull2.hadInterveningClientEdits, false, 'P2 #7: Intermediate synced v2 value MUST NOT be flagged as intervening edit');

      // P2 #8: Failed transition preserves provenance across retry and propagates errors until succeeded!
      let transAttempts = 0;
      await assert.rejects(
        () => beginClientAccountTransition({
          previousUserId: 'user_orig_A',
          nextUserId: 'user_next_B',
          run: async () => {
            transAttempts += 1;
            if (transAttempts === 1) throw new Error('transient network failure');
          },
        }),
        /transient network failure/,
      );
      const pendingP16 = readPendingAccountTransition();
      assert.ok(pendingP16?.attemptId, 'P2 #8: Pending transition must carry unique attemptId');
      assert.deepEqual(
        { previousUserId: pendingP16.previousUserId, previousUserIds: pendingP16.previousUserIds, nextUserId: pendingP16.nextUserId },
        { previousUserId: 'user_orig_A', previousUserIds: ['user_orig_A'], nextUserId: 'user_next_B' },
        'P2 #8: Failed transition MUST retain previousUserId provenance for retry/reload',
      );
      const retriedOk = await ensureAccountTransitionReady('user_next_B');
      assert.equal(retriedOk, true, 'P2 #8: Retry must re-run pending transition');
      assert.equal(transAttempts, 2);
      assert.equal(readPendingAccountTransition(), null, 'P2 #8: Successful retry must clear pending transition');
      clearPendingAccountTransition();
    } finally {
      (globalThis as { localStorage?: unknown }).localStorage = prevStorage;
    }
  } finally {
    onGetHook = null;
    onPostHook = null;
    await connect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 17 regressions: confirmed ownership across cloud clear, 409 protected-skill revalidation, lost initial-merge POST checkpoint, intervening superseded-memory avoidance, reverted concurrent pull reconciliation, lost transition response recovery, and sync-disable owner preservation', async () => {
  const { createHash } = await import('node:crypto');
  const {
    runSettingsSync,
    bindClientSyncAccount,
    clearClientSyncBaseline,
    readClientSyncOwner,
    savePendingAccountTransition,
    resolveAccountTransitionProvenance,
    clearPendingAccountTransition,
  } = await import('../src/web/connect/settings-sync.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-pass17-'));
  const relayUrl = 'https://relay.papilot.test';
  const csrf = 'csrf-pass17';

  const cloudByUser = new Map<string, { version: number; clearGeneration: number; payload: Record<string, unknown> | null }>();
  const getCloud = (sub: string) => {
    let entry = cloudByUser.get(sub);
    if (!entry) {
      entry = { version: 0, clearGeneration: 0, payload: null };
      cloudByUser.set(sub, entry);
    }
    return entry;
  };
  const makeJwt = (sub: string) => {
    const hdr = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
    return `${hdr}.${body}.sig`;
  };
  const subFromAuth = (headers: HeadersInit | undefined): string => {
    const h = new Headers(headers);
    const tok = (h.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const parts = tok.split('.');
    return parts.length === 3 ? (JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { sub: string }).sub : '';
  };

  let onPostHook: ((sub: string, body: { expectedVersion?: number; payload?: Record<string, unknown> }) => Promise<Response | void> | Response | void) | null = null;
  let losePostResponseFor: string | null = null;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method || 'GET').toUpperCase();
    const sub = subFromAuth(init?.headers);
    const c = getCloud(sub);
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'GET') {
      return new Response(JSON.stringify({
        version: c.version,
        clearGeneration: c.clearGeneration,
        updatedAt: c.version > 0 ? new Date().toISOString() : null,
        updatedByDevice: c.version > 0 ? 'Peer' : null,
        payload: c.payload,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'DELETE') {
      c.version += 1;
      c.clearGeneration += 1;
      c.payload = null;
      return new Response(JSON.stringify({ version: c.version, clearGeneration: c.clearGeneration }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'POST') {
      const body = JSON.parse(String(init?.body || '{}')) as {
        expectedVersion?: number;
        payload?: Record<string, unknown>;
        updatedByDevice?: string;
      };
      if (onPostHook) {
        const custom = await onPostHook(sub, body);
        if (custom) return custom;
      }
      if (body.expectedVersion !== undefined && body.expectedVersion !== c.version) {
        return new Response(JSON.stringify({
          error: 'version_conflict',
          version: c.version,
          clearGeneration: c.clearGeneration,
          payload: c.payload,
          updatedAt: new Date().toISOString(),
          updatedByDevice: 'Peer',
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      c.version += 1;
      c.payload = body.payload ?? null;
      if (losePostResponseFor === sub) {
        losePostResponseFor = null;
        throw new Error('simulated lost HTTP response after Relay commit');
      }
      return new Response(JSON.stringify({
        version: c.version,
        clearGeneration: c.clearGeneration,
        updatedAt: new Date().toISOString(),
        updatedByDevice: body.updatedByDevice ?? 'Local',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync') {
      return new Response(JSON.stringify(
        method === 'GET' ? { events: [], nextSeq: 0, hasMore: false, totalCount: 0 } : { accepted: 0, latestSeq: 0 },
      ), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: `unexpected ${method} ${url}` }), { status: 404, headers: { 'content-type': 'application/json' } });
  };

  const dataDir = path.join(dir, 'host');
  const memDir = path.join(dataDir, 'memory');
  const skillsDir = path.join(dataDir, 'skills');
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  const runtime = await createRuntime(dataDir);
  const memory = new Memory({ user: memDir });
  const skillsLib = new SkillLibrary({ builtin: path.join(dataDir, 'builtin'), user: skillsDir });
  const connect = new ConnectService({
    dataDir,
    version: '0.16.0',
    label: 'Host-P17',
    getLocalOrigin: () => 'http://127.0.0.1:7724',
    config: {
      enabled: true,
      relayUrl,
      clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
      clerkFrontendApiUrl: '',
      clerkJwtTemplate: 'papilot-relay',
      clerkOAuthClientId: '',
      hostedAppUrl: '',
    },
    store: runtime.store,
    getMemory: () => memory,
    skillLibrary: skillsLib,
    fetcher: mockFetch,
  });
  const app = await buildApp({
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    serialGit: gitQueue(),
    dist: path.join(dataDir, 'dist'),
    version: '0.16.0',
    connect,
    csrf,
    listener: { kind: 'local', port: 7724, publicOrigin: '', owner: '' },
  });
  connect.bindSettingsSources({ store: runtime.store, getMemory: () => memory, skillLibrary: skillsLib });

  const memFile = path.join(memDir, 'memory.md');
  const syncFilePath = path.join(dataDir, 'connect', 'settings-sync.json');
  const skFooOld = '---\nname: Foo\ndescription: Old Foo.\n---\nOld foo content.';
  const skFooPeer = '---\nname: Foo\ndescription: Peer Foo.\n---\nPeer foo content.';
  const skFooRecreated = '---\nname: Foo\ndescription: Recreated Foo.\n---\nRecreated foo content.';
  const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

  try {
    // --- 1. P1 #1: Clearing cloud sync (locally OR via peer pull) MUST preserve confirmedBrowserAccountId ---
    const tok1A = makeJwt('user_p17_1A');
    const tok1B = makeJwt('user_p17_1B');
    const c1B = getCloud('user_p17_1B');
    c1B.version = 1;
    c1B.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'B-secret', skills: {} };
    fs.writeFileSync(memFile, 'B-secret', 'utf8');
    await app.inject({
      method: 'POST',
      url: '/api/connect/account/transition',
      headers: { host: '127.0.0.1:7724', 'x-papilot-token': csrf },
      payload: { clerkToken: tok1B, expectedUserId: 'user_p17_1B', previousUserId: 'user_p17_1A' },
    });
    await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7724', 'x-papilot-token': csrf },
      payload: { clerkToken: tok1B, expectedUserId: 'user_p17_1B', mode: 'auto', strategy: 'merge', activate: true },
    });
    // Local cloud clear for B:
    const clearB = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/clear',
      headers: { host: '127.0.0.1:7724', 'x-papilot-token': csrf },
      payload: { clerkToken: tok1B, expectedUserId: 'user_p17_1B' },
    });
    assert.equal(clearB.statusCode, 200, clearB.body);
    const staleAfterLocalClear = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7724', 'x-papilot-token': csrf },
      payload: { clerkToken: tok1A, expectedUserId: 'user_p17_1A', mode: 'auto', strategy: 'merge', activate: true },
    });
    assert.equal(staleAfterLocalClear.statusCode, 409, 'P1 #1: Delayed A activation MUST stay blocked after B clears cloud locally');
    // Re-activate B, then simulate peer clear during pull:
    await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7724', 'x-papilot-token': csrf },
      payload: { clerkToken: tok1B, expectedUserId: 'user_p17_1B', mode: 'auto', strategy: 'merge', activate: true },
    });
    c1B.version += 1;
    c1B.clearGeneration += 1;
    c1B.payload = null;
    await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7724', 'x-papilot-token': csrf },
      payload: { clerkToken: tok1B, expectedUserId: 'user_p17_1B', mode: 'pull' },
    });
    const staleAfterPeerClear = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7724', 'x-papilot-token': csrf },
      payload: { clerkToken: tok1A, expectedUserId: 'user_p17_1A', mode: 'auto', strategy: 'merge', activate: true },
    });
    assert.equal(staleAfterPeerClear.statusCode, 409, 'P1 #1: Delayed A activation MUST stay blocked after B observes peer cloud clear');

    // --- 2. P1 #2: 409 retry revalidates protected skills in BOTH directions ---
    // 2a: Recreate foo locally during Attempt 1 (409) -> Attempt 2 MUST preserve recreated local foo!
    connect.clearConfirmedBrowserAccount();
    connect.sync.resetSyncCursor();
    const tok2a = makeJwt('user_p17_2a');
    const c2a = getCloud('user_p17_2a');
    c2a.version = 2;
    c2a.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'm2a', skills: { foo: skFooPeer } };
    fs.writeFileSync(memFile, 'm2a-dirty', 'utf8');
    fs.rmSync(path.join(skillsDir, 'foo'), { recursive: true, force: true });
    fs.writeFileSync(syncFilePath, JSON.stringify({
      enabled: true,
      accountId: 'user_p17_2a',
      clearGeneration: 0,
      version: 1,
      lastSyncedAt: new Date().toISOString(),
      lastSyncedByDevice: 'Peer',
      lastError: null,
      scopes: { preferences: true, shortcuts: true, quickNotes: true, memory: true, skills: true, statistics: true },
      lastSyncedSkillIds: ['foo'],
      lastSyncedPayload: { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'm2a', skills: { foo: skFooOld } },
      pendingScopeInit: [],
      pendingReconcileScopes: ['skills'],
      pendingReplaceLocalScopes: [],
      pendingSkillRemovals: [{ id: 'foo', contentHash: sha256(skFooOld) }],
      pendingDeletedSkills: [],
      pendingMemoryCommit: null,
      activityLastSeq: 0,
    }), 'utf8');
    (connect.sync as unknown as { fileCache: unknown }).fileCache = null;
    let p2aCount = 0;
    onPostHook = (sub) => {
      if (sub === 'user_p17_2a' && p2aCount === 0) {
        p2aCount += 1;
        skillsLib.save('user', 'foo', skFooRecreated, undefined);
        c2a.version = 3;
      }
    };
    const res2a = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7724', 'x-papilot-token': csrf },
      payload: { clerkToken: tok2a, expectedUserId: 'user_p17_2a', mode: 'push' },
    });
    onPostHook = null;
    assert.equal(res2a.statusCode, 200, res2a.body);
    assert.equal(fs.readFileSync(path.join(skillsDir, 'foo', 'SKILL.md'), 'utf8'), skFooRecreated, 'P1 #2a: Recreated local foo must survive 409 retry on disk');
    assert.equal((c2a.payload as { skills?: Record<string, string> }).skills?.foo, skFooRecreated, 'P1 #2a: Recreated local foo must upload to cloud on 409 retry');
    fs.rmSync(path.join(skillsDir, 'foo'), { recursive: true, force: true });

    // 2b (inverse): Both absent initially; peer recreates foo during Attempt 1 (409) -> Attempt 2 MUST preserve peer foo!
    connect.clearConfirmedBrowserAccount();
    connect.sync.resetSyncCursor();
    const tok2b = makeJwt('user_p17_2b');
    const c2b = getCloud('user_p17_2b');
    c2b.version = 2;
    c2b.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'm2b', skills: {} };
    fs.writeFileSync(memFile, 'm2b-dirty', 'utf8');
    fs.rmSync(path.join(skillsDir, 'foo'), { recursive: true, force: true });
    fs.writeFileSync(syncFilePath, JSON.stringify({
      enabled: true,
      accountId: 'user_p17_2b',
      clearGeneration: 0,
      version: 1,
      lastSyncedAt: new Date().toISOString(),
      lastSyncedByDevice: 'Peer',
      lastError: null,
      scopes: { preferences: true, shortcuts: true, quickNotes: true, memory: true, skills: true, statistics: true },
      lastSyncedSkillIds: ['foo'],
      lastSyncedPayload: { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'm2b', skills: { foo: skFooOld } },
      pendingScopeInit: [],
      pendingReconcileScopes: ['skills'],
      pendingReplaceLocalScopes: [],
      pendingSkillRemovals: [{ id: 'foo', contentHash: sha256(skFooOld) }],
      pendingDeletedSkills: [],
      pendingMemoryCommit: null,
      activityLastSeq: 0,
    }), 'utf8');
    (connect.sync as unknown as { fileCache: unknown }).fileCache = null;
    let p2bCount = 0;
    onPostHook = (sub) => {
      if (sub === 'user_p17_2b' && p2bCount === 0) {
        p2bCount += 1;
        c2b.version = 3;
        c2b.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'm2b', skills: { foo: skFooPeer } };
      }
    };
    const res2b = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7724', 'x-papilot-token': csrf },
      payload: { clerkToken: tok2b, expectedUserId: 'user_p17_2b', mode: 'push' },
    });
    onPostHook = null;
    assert.equal(res2b.statusCode, 200, res2b.body);
    assert.equal((c2b.payload as { skills?: Record<string, string> }).skills?.foo, skFooPeer, 'P1 #2b: Peer-recreated foo during 409 MUST NOT be deleted from cloud');
    assert.equal(fs.readFileSync(path.join(skillsDir, 'foo', 'SKILL.md'), 'utf8'), skFooPeer);
    fs.rmSync(path.join(skillsDir, 'foo'), { recursive: true, force: true });

    // --- 3. P2 #3: Lost initial-merge POST response MUST NOT duplicate LOCAL on retry activation ---
    connect.clearConfirmedBrowserAccount();
    connect.sync.resetSyncCursor();
    const tok3 = makeJwt('user_p17_3');
    const c3 = getCloud('user_p17_3');
    c3.version = 1;
    c3.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'REMOTE', skills: {} };
    fs.writeFileSync(memFile, 'LOCAL', 'utf8');
    losePostResponseFor = 'user_p17_3';
    const lostPost3 = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7724', 'x-papilot-token': csrf },
      payload: { clerkToken: tok3, expectedUserId: 'user_p17_3', mode: 'auto', strategy: 'merge', activate: true },
    });
    assert.notEqual(lostPost3.statusCode, 200, 'Simulated lost POST response must error');
    assert.equal((c3.payload as { memory?: string }).memory, 'REMOTE\n\nLOCAL', 'Cloud already committed REMOTE\\n\\nLOCAL');
    const retryAct3 = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7724', 'x-papilot-token': csrf },
      payload: { clerkToken: tok3, expectedUserId: 'user_p17_3', mode: 'auto', strategy: 'merge', activate: true },
    });
    assert.equal(retryAct3.statusCode, 200, retryAct3.body);
    assert.equal(fs.readFileSync(memFile, 'utf8'), 'REMOTE\n\nLOCAL', 'P2 #3: Retry after lost POST must NOT duplicate LOCAL on disk');
    assert.equal((c3.payload as { memory?: string }).memory, 'REMOTE\n\nLOCAL', 'P2 #3: Retry after lost POST must NOT duplicate LOCAL in cloud');

    // --- 4. P2 #4a: Shared initial memory edited during POST MUST NOT resurrect superseded text ---
    connect.clearConfirmedBrowserAccount();
    connect.sync.resetSyncCursor();
    const tok4a = makeJwt('user_p17_4a');
    const c4a = getCloud('user_p17_4a');
    c4a.version = 1;
    c4a.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'Use old API', skills: {} };
    fs.writeFileSync(memFile, 'Use old API', 'utf8');
    onPostHook = (sub) => {
      if (sub === 'user_p17_4a') {
        onPostHook = null;
        fs.writeFileSync(memFile, 'Use new API', 'utf8');
      }
    };
    const res4a = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7724', 'x-papilot-token': csrf },
      payload: {
        clerkToken: tok4a,
        expectedUserId: 'user_p17_4a',
        mode: 'auto',
        strategy: 'merge',
        activate: true,
        clientSettings: { 'papilot:theme': 'dark' },
      },
    });
    assert.equal(res4a.statusCode, 200, res4a.body);
    assert.equal(fs.readFileSync(memFile, 'utf8'), 'Use new API', 'P2 #4a: Intervening edit of shared initial memory MUST NOT prepend superseded Use old API');
    const push4a = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7724', 'x-papilot-token': csrf },
      payload: { clerkToken: tok4a, expectedUserId: 'user_p17_4a', mode: 'push' },
    });
    assert.equal(push4a.statusCode, 200, push4a.body);
    assert.equal((c4a.payload as { memory?: string }).memory, 'Use new API', 'P2 #4a: Follow-up push must store Use new API without Use old API');

    // --- 6. P2 #5, #6, #7: Concurrent revert pull, lost transition response return/chain, and sync-disable owner preservation ---
    const memStorage = new Map<string, string>();
    const prevStorage = (globalThis as { localStorage?: unknown }).localStorage;
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => memStorage.get(k) ?? null,
      setItem: (k: string, v: string) => { memStorage.set(k, v); },
      removeItem: (k: string) => { memStorage.delete(k); },
      clear: () => { memStorage.clear(); },
      get length() { return memStorage.size; },
      key: (i: number) => [...memStorage.keys()][i] ?? null,
    };
    try {
      // P2 #5: Pull 1 applies v2 ('fr'), Pull 2 receives v3 ('en') with appliedClientSettings: null -> MUST revert storage to 'en'!
      bindClientSyncAccount('user_p17_5');
      memStorage.set('papilot:language', 'en');
      memStorage.set('papilot:connect:sync-client-baseline', JSON.stringify({
        accountId: 'user_p17_5',
        version: 1,
        values: { 'papilot:language': 'en' },
      }));
      let releasePull2!: () => void;
      const pull2Gate = new Promise<void>(resolve => { releasePull2 = resolve; });
      const pull1 = runSettingsSync({
        api: (async () => ({
          action: 'pulled',
          state: {
            enabled: true,
            version: 2,
            lastSyncedAt: '2026-01-01T00:00:00Z',
            lastSyncedByDevice: 'peer',
            lastError: null,
            scopes: { preferences: true, shortcuts: true, quickNotes: true, memory: true, skills: true, statistics: true },
          },
          appliedClientSettings: { 'papilot:language': 'fr' },
          syncedClientBaseline: { 'papilot:language': 'fr' },
          serverChanged: false,
        })) as never,
        accountId: 'user_p17_5',
        mode: 'pull',
      });
      const pull2 = runSettingsSync({
        api: (async () => {
          await pull2Gate;
          return {
            action: 'pulled',
            state: {
              enabled: true,
              version: 3,
              lastSyncedAt: '2026-01-01T00:00:01Z',
              lastSyncedByDevice: 'peer',
              lastError: null,
              scopes: { preferences: true, shortcuts: true, quickNotes: true, memory: true, skills: true, statistics: true },
            },
            appliedClientSettings: null,
            syncedClientBaseline: { 'papilot:language': 'en' },
            serverChanged: false,
          };
        }) as never,
        accountId: 'user_p17_5',
        mode: 'pull',
      });
      await pull1;
      assert.equal(memStorage.get('papilot:language'), 'fr');
      releasePull2();
      const resPull2 = await pull2;
      assert.equal(memStorage.get('papilot:language'), 'en', 'P2 #5: Reverted v3 en MUST overwrite intermediate v2 fr even when appliedClientSettings is null');
      assert.equal(resPull2.hadInterveningClientEdits, false);

      // P2 #7: Disabling sync preserves browser owner while clearing baseline; sign-out clears owner!
      bindClientSyncAccount('user_p17_7A');
      clearClientSyncBaseline();
      assert.equal(readClientSyncOwner(), 'user_p17_7A', 'P2 #7: Disabling sync MUST preserve signed-in browser owner');
      clearClientSyncBaseline({ clearOwner: true });
      assert.equal(readClientSyncOwner(), null, 'P2 #7: Confirmed sign-out must clear browser owner');

      // P2 #6: Lost transition response A -> B leaves server owning B; both returning to A AND chaining to C succeed cleanly!
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const tok6A = makeJwt('user_p17_6A');
      const tok6B = makeJwt('user_p17_6B');
      const tok6C = makeJwt('user_p17_6C');
      // Server commits A -> B, browser simulates lost response by retaining pending { A -> B }.
      await app.inject({
        method: 'POST',
        url: '/api/connect/account/transition',
        headers: { host: '127.0.0.1:7724', 'x-papilot-token': csrf },
        payload: { clerkToken: tok6B, expectedUserId: 'user_p17_6B', previousUserId: 'user_p17_6A' },
      });
      savePendingAccountTransition({ previousUserId: 'user_p17_6A', nextUserId: 'user_p17_6B' });
      // Case 6a: User returns to A -> resolves candidate ['user_p17_6B'] and reconciles server back to A!
      const provReturnA = resolveAccountTransitionProvenance('user_p17_6A', 'user_p17_6B');
      assert.ok(provReturnA && provReturnA.previousUserIds.includes('user_p17_6B'));
      const resReturnA = await app.inject({
        method: 'POST',
        url: '/api/connect/account/transition',
        headers: { host: '127.0.0.1:7724', 'x-papilot-token': csrf },
        payload: {
          clerkToken: tok6A,
          expectedUserId: 'user_p17_6A',
          previousUserId: provReturnA.previousUserId,
          previousUserIds: provReturnA.previousUserIds,
        },
      });
      assert.equal(resReturnA.statusCode, 200, `P2 #6a: Returning to A after lost A->B response must succeed: ${resReturnA.body}`);
      // Case 6b: Server commits A -> B again, response lost, user chains to C -> resolves ['user_p17_6A', 'user_p17_6B'] and succeeds!
      await app.inject({
        method: 'POST',
        url: '/api/connect/account/transition',
        headers: { host: '127.0.0.1:7724', 'x-papilot-token': csrf },
        payload: { clerkToken: tok6B, expectedUserId: 'user_p17_6B', previousUserId: 'user_p17_6A' },
      });
      savePendingAccountTransition({ previousUserId: 'user_p17_6A', nextUserId: 'user_p17_6B' });
      const provChainC = resolveAccountTransitionProvenance('user_p17_6C', 'user_p17_6B');
      assert.ok(provChainC && provChainC.previousUserIds.includes('user_p17_6A') && provChainC.previousUserIds.includes('user_p17_6B'));
      const resChainC = await app.inject({
        method: 'POST',
        url: '/api/connect/account/transition',
        headers: { host: '127.0.0.1:7724', 'x-papilot-token': csrf },
        payload: {
          clerkToken: tok6C,
          expectedUserId: 'user_p17_6C',
          previousUserId: provChainC.previousUserId,
          previousUserIds: provChainC.previousUserIds,
        },
      });
      assert.equal(resChainC.statusCode, 200, `P2 #6b: Chaining to C after lost A->B response must succeed: ${resChainC.body}`);
      clearPendingAccountTransition();
    } finally {
      (globalThis as { localStorage?: unknown }).localStorage = prevStorage;
    }
  } finally {
    onPostHook = null;
    losePostResponseFor = null;
    await connect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 18 regressions: unfiltered 409 excluded-skill revalidation, skipped oversized memory lost-POST safety, lost-POST memory recovery with peer/local edits & clear, shared initial memory 409 retry, transition attemptId isolation, and account-bound OAuth user cache updates', async () => {
  const {
    beginClientAccountTransition,
    readPendingAccountTransition,
    clearPendingAccountTransition,
    resolveAccountTransitionProvenance,
  } = await import('../src/web/connect/settings-sync.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-pass18-'));
  const relayUrl = 'https://relay.papilot.test';
  const csrf = 'csrf-pass18';

  const cloudByUser = new Map<string, { version: number; clearGeneration: number; payload: Record<string, unknown> | null }>();
  const getCloud = (sub: string) => {
    let entry = cloudByUser.get(sub);
    if (!entry) {
      entry = { version: 0, clearGeneration: 0, payload: null };
      cloudByUser.set(sub, entry);
    }
    return entry;
  };
  const makeJwt = (sub: string) => {
    const hdr = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
    return `${hdr}.${body}.sig`;
  };
  const subFromAuth = (headers: HeadersInit | undefined): string => {
    const h = new Headers(headers);
    const tok = (h.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const parts = tok.split('.');
    return parts.length === 3 ? (JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { sub: string }).sub : '';
  };

  let onPostHook: ((sub: string, body: { expectedVersion?: number; payload?: Record<string, unknown> }) => Promise<Response | void> | Response | void) | null = null;
  let losePostResponseFor: string | null = null;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method || 'GET').toUpperCase();
    const sub = subFromAuth(init?.headers);
    const c = getCloud(sub);
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'GET') {
      return new Response(JSON.stringify({
        version: c.version,
        clearGeneration: c.clearGeneration,
        updatedAt: c.version > 0 ? new Date().toISOString() : null,
        updatedByDevice: c.version > 0 ? 'Peer' : null,
        payload: c.payload,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'POST') {
      const body = JSON.parse(String(init?.body || '{}')) as {
        expectedVersion?: number;
        payload?: Record<string, unknown>;
        updatedByDevice?: string;
      };
      if (onPostHook) {
        const custom = await onPostHook(sub, body);
        if (custom) return custom;
      }
      if (body.expectedVersion !== undefined && body.expectedVersion !== c.version) {
        return new Response(JSON.stringify({
          error: 'version_conflict',
          version: c.version,
          clearGeneration: c.clearGeneration,
          payload: c.payload,
          updatedAt: new Date().toISOString(),
          updatedByDevice: 'Peer',
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      c.version += 1;
      c.payload = body.payload ?? null;
      if (losePostResponseFor === sub) {
        losePostResponseFor = null;
        throw new Error('simulated lost HTTP response after Relay commit');
      }
      return new Response(JSON.stringify({
        version: c.version,
        clearGeneration: c.clearGeneration,
        updatedAt: new Date().toISOString(),
        updatedByDevice: body.updatedByDevice ?? 'Local',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync') {
      return new Response(JSON.stringify(
        method === 'GET' ? { events: [], nextSeq: 0, hasMore: false, totalCount: 0 } : { accepted: 0, latestSeq: 0 },
      ), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: `unexpected ${method} ${url}` }), { status: 404, headers: { 'content-type': 'application/json' } });
  };

  const dataDir = path.join(dir, 'host');
  const memDir = path.join(dataDir, 'memory');
  const skillsDir = path.join(dataDir, 'skills');
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  const runtime = await createRuntime(dataDir);
  const memory = new Memory({ user: memDir });
  const skillsLib = new SkillLibrary({ builtin: path.join(dataDir, 'builtin'), user: skillsDir });
  const connect = new ConnectService({
    dataDir,
    version: '0.16.0',
    label: 'Host-P18',
    getLocalOrigin: () => 'http://127.0.0.1:7725',
    config: {
      enabled: true,
      relayUrl,
      clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
      clerkFrontendApiUrl: '',
      clerkJwtTemplate: 'papilot-relay',
      clerkOAuthClientId: '',
      hostedAppUrl: '',
    },
    store: runtime.store,
    getMemory: () => memory,
    skillLibrary: skillsLib,
    fetcher: mockFetch,
  });
  const app = await buildApp({
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    serialGit: gitQueue(),
    dist: path.join(dataDir, 'dist'),
    version: '0.16.0',
    connect,
    csrf,
    listener: { kind: 'local', port: 7725, publicOrigin: '', owner: '' },
  });
  connect.bindSettingsSources({ store: runtime.store, getMemory: () => memory, skillLibrary: skillsLib });

  const memFile = path.join(memDir, 'memory.md');
  const skFooOld = '---\nname: Foo\ndescription: Old Foo.\n---\nOld foo content.';
  const skFooPeer = '---\nname: Foo\ndescription: Peer Foo.\n---\nPeer foo content.';

  try {
    // --- 1. P1 #1: 409 retry MUST NOT overwrite peer skill with obsolete excluded local copy ---
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const tok1 = makeJwt('user_p18_1');
      const c1 = getCloud('user_p18_1');
      c1.version = 1;
      c1.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'm1', skills: { foo: skFooPeer } };
      fs.writeFileSync(memFile, 'm1', 'utf8');
      const fooDir = path.join(skillsDir, 'foo');
      fs.rmSync(fooDir, { recursive: true, force: true });
      skillsLib.save('user', 'foo', skFooOld, undefined);
      fs.chmodSync(fooDir, 0o500);
      try {
        await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7725', 'x-papilot-token': csrf },
          payload: { clerkToken: tok1, expectedUserId: 'user_p18_1', mode: 'auto', strategy: 'replace-local', activate: true },
        });
      } finally {
        fs.chmodSync(fooDir, 0o700);
      }
      // Restore writability, edit unrelated memory, push, and inject a 409 from an unrelated peer update.
      fs.writeFileSync(memFile, 'm1-local-edit', 'utf8');
      let p1Count = 0;
      onPostHook = (sub) => {
        if (sub === 'user_p18_1' && p1Count === 0) {
          p1Count += 1;
          c1.version = 2;
          c1.payload = {
            schemaVersion: 1,
            preferences: { client: { 'papilot:theme': 'dark' }, server: {} },
            shortcuts: { client: {} },
            memory: 'm1',
            skills: { foo: skFooPeer },
          };
        }
      };
      const res1 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7725', 'x-papilot-token': csrf },
        payload: { clerkToken: tok1, expectedUserId: 'user_p18_1', mode: 'push' },
      });
      onPostHook = null;
      assert.equal(res1.statusCode, 200, res1.body);
      assert.equal((c1.payload as { skills?: Record<string, string> }).skills?.foo, skFooPeer, 'P1 #1: 409 retry MUST keep peer skill instead of uploading obsolete excluded local copy');
      assert.equal(fs.readFileSync(path.join(fooDir, 'SKILL.md'), 'utf8'), skFooPeer);
      fs.rmSync(fooDir, { recursive: true, force: true });
    }

    // --- 2. P1 #2: Lost POST MUST NOT erase local memory that was deliberately skipped for >128 KiB ---
    connect.clearConfirmedBrowserAccount();
    connect.sync.resetSyncCursor();
    const tok2 = makeJwt('user_p18_2');
    const c2 = getCloud('user_p18_2');
    const local70k = 'L'.repeat(70_000);
    const remote70k = 'R'.repeat(70_000);
    c2.version = 1;
    c2.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: remote70k, skills: {} };
    fs.writeFileSync(memFile, local70k, 'utf8');
    losePostResponseFor = 'user_p18_2';
    const lost2 = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7725', 'x-papilot-token': csrf },
      payload: {
        clerkToken: tok2,
        expectedUserId: 'user_p18_2',
        mode: 'auto',
        strategy: 'merge',
        activate: true,
        clientSettings: { 'papilot:theme': 'dark' },
      },
    });
    assert.notEqual(lost2.statusCode, 200);
    const retry2 = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7725', 'x-papilot-token': csrf },
      payload: {
        clerkToken: tok2,
        expectedUserId: 'user_p18_2',
        mode: 'auto',
        strategy: 'merge',
        activate: true,
        clientSettings: { 'papilot:theme': 'dark' },
      },
    });
    assert.equal(retry2.statusCode, 200, retry2.body);
    assert.equal(fs.readFileSync(memFile, 'utf8'), local70k, 'P1 #2: Retry after lost POST MUST preserve skipped 70 KB local memory');
    assert.equal((c2.payload as { memory?: string }).memory, remote70k, 'P1 #2: Cloud must retain its 70 KB remote memory');
    assert.ok(retry2.json().state.lastError, 'P1 #2: Retry must still report the merge size-limit warning');

    // --- 3. P2 #3: Lost-POST memory recovery across peer append, local edit, and explicit clear ---
    // 3a: Peer appends PEER before retry -> REMOTE\n\nLOCAL\n\nPEER (no duplicate LOCAL!)
    connect.clearConfirmedBrowserAccount();
    connect.sync.resetSyncCursor();
    const tok3a = makeJwt('user_p18_3a');
    const c3a = getCloud('user_p18_3a');
    c3a.version = 1;
    c3a.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'REMOTE', skills: {} };
    fs.writeFileSync(memFile, 'LOCAL', 'utf8');
    losePostResponseFor = 'user_p18_3a';
    await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7725', 'x-papilot-token': csrf },
      payload: { clerkToken: tok3a, expectedUserId: 'user_p18_3a', mode: 'auto', strategy: 'merge', activate: true },
    });
    c3a.version += 1;
    c3a.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'REMOTE\n\nLOCAL\n\nPEER', skills: {} };
    const retry3a = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7725', 'x-papilot-token': csrf },
      payload: { clerkToken: tok3a, expectedUserId: 'user_p18_3a', mode: 'auto', strategy: 'merge', activate: true },
    });
    assert.equal(retry3a.statusCode, 200, retry3a.body);
    assert.equal(fs.readFileSync(memFile, 'utf8'), 'REMOTE\n\nLOCAL\n\nPEER', 'P2 #3a: Peer append after lost POST must NOT duplicate LOCAL on disk');
    assert.equal((c3a.payload as { memory?: string }).memory, 'REMOTE\n\nLOCAL\n\nPEER', 'P2 #3a: Peer append after lost POST must NOT duplicate LOCAL in cloud');

    // --- 4. P2 #4: Shared initial memory edited during Attempt 1 + 409 MUST NOT resurrect Use old API ---
    connect.clearConfirmedBrowserAccount();
    connect.sync.resetSyncCursor();
    const tok4 = makeJwt('user_p18_4');
    const c4 = getCloud('user_p18_4');
    c4.version = 1;
    c4.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'Use old API', skills: {} };
    fs.writeFileSync(memFile, 'Use old API', 'utf8');
    let p4Count = 0;
    onPostHook = (sub) => {
      if (sub === 'user_p18_4' && p4Count === 0) {
        p4Count += 1;
        fs.writeFileSync(memFile, 'Use new API', 'utf8');
        c4.version = 2;
        c4.payload = {
          schemaVersion: 1,
          preferences: { client: { 'papilot:language': 'fr' }, server: {} },
          shortcuts: { client: {} },
          memory: 'Use old API',
          skills: {},
        };
      }
    };
    const res4 = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7725', 'x-papilot-token': csrf },
      payload: {
        clerkToken: tok4,
        expectedUserId: 'user_p18_4',
        mode: 'auto',
        strategy: 'merge',
        activate: true,
        clientSettings: { 'papilot:theme': 'dark' },
      },
    });
    onPostHook = null;
    assert.equal(res4.statusCode, 200, res4.body);
    assert.equal(fs.readFileSync(memFile, 'utf8'), 'Use new API', 'P2 #4: 409 retry must NOT prepend superseded shared Use old API on disk');
    assert.equal((c4.payload as { memory?: string }).memory, 'Use new API', 'P2 #4: 409 retry must NOT upload superseded shared Use old API');

    // --- 5. P2 #5: Delayed transition A -> B completion MUST NOT clear newer pending [A, C] -> B record ---
    const memStorage = new Map<string, string>();
    const prevStorage = (globalThis as { localStorage?: unknown }).localStorage;
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => memStorage.get(k) ?? null,
      setItem: (k: string, v: string) => { memStorage.set(k, v); },
      removeItem: (k: string) => { memStorage.delete(k); },
      clear: () => { memStorage.clear(); },
      get length() { return memStorage.size; },
      key: (i: number) => [...memStorage.keys()][i] ?? null,
    };
    try {
      let resolveOldAB!: () => void;
      const oldABPromise = beginClientAccountTransition({
        previousUserId: 'user_A',
        nextUserId: 'user_B',
        run: () => new Promise<void>(resolve => { resolveOldAB = resolve; }),
      });
      // B -> C loses response:
      const provBC = resolveAccountTransitionProvenance('user_C', 'user_B');
      assert.ok(provBC);
      await assert.rejects(() => beginClientAccountTransition({
        previousUserId: provBC.previousUserId,
        previousUserIds: provBC.previousUserIds,
        nextUserId: 'user_C',
        run: async () => { throw new Error('lost B->C'); },
      }));
      // C -> B offline:
      const provCB = resolveAccountTransitionProvenance('user_B', 'user_C');
      assert.ok(provCB && provCB.previousUserIds.includes('user_A') && provCB.previousUserIds.includes('user_C'));
      await assert.rejects(() => beginClientAccountTransition({
        previousUserId: provCB.previousUserId,
        previousUserIds: provCB.previousUserIds,
        nextUserId: 'user_B',
        run: async () => { throw new Error('offline C->B'); },
      }));
      const beforeDelayed = readPendingAccountTransition();
      assert.ok(beforeDelayed && beforeDelayed.attemptId);
      // Release delayed original A -> B success:
      resolveOldAB();
      await oldABPromise;
      const afterDelayed = readPendingAccountTransition();
      assert.deepEqual(afterDelayed, beforeDelayed, 'P2 #5: Delayed A->B resolution MUST NOT erase newer pending C->B provenance');
      clearPendingAccountTransition();
    } finally {
      (globalThis as { localStorage?: unknown }).localStorage = prevStorage;
    }

    // --- 6. P2 #6: POST /api/connect/oauth/user requires expectedUserId and rejects mismatched account with 409 ---
    (connect.oauth as unknown as {
      account: {
        accessToken: string;
        refreshToken: string;
        expiresAt: number;
        user: { id: string; name: string; email: string; imageUrl: string };
      } | null;
    }).account = {
      accessToken: 'tok-b',
      refreshToken: 'ref-b',
      expiresAt: Date.now() + 3600_000,
      user: { id: 'user_B', name: 'Account B', email: 'b@example.com', imageUrl: '' },
    };
    const missingIdRes = await app.inject({
      method: 'POST',
      url: '/api/connect/oauth/user',
      headers: { host: '127.0.0.1:7725', 'x-papilot-token': csrf },
      payload: { name: 'Stale A' },
    });
    assert.equal(missingIdRes.statusCode, 400, 'P2 #6: /connect/oauth/user must require expectedUserId');
    const mismatchRes = await app.inject({
      method: 'POST',
      url: '/api/connect/oauth/user',
      headers: { host: '127.0.0.1:7725', 'x-papilot-token': csrf },
      payload: { expectedUserId: 'user_A', name: 'Stale A', email: 'a@example.com' },
    });
    assert.equal(mismatchRes.statusCode, 409, 'P2 #6: /connect/oauth/user must reject mismatched account with 409');
    assert.equal(connect.oauth.getSession().user?.name, 'Account B', 'P2 #6: Active OAuth user cache must remain Account B');
    const matchingRes = await app.inject({
      method: 'POST',
      url: '/api/connect/oauth/user',
      headers: { host: '127.0.0.1:7725', 'x-papilot-token': csrf },
      payload: { expectedUserId: 'user_B', name: 'Account B Updated' },
    });
    assert.equal(matchingRes.statusCode, 200, matchingRes.body);
    assert.equal(connect.oauth.getSession().user?.name, 'Account B Updated');
  } finally {
    onPostHook = null;
    losePostResponseFor = null;
    await connect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 19 regressions: 409 failed-deletion non-resurrection, acknowledged initial-merge failed-write remote preservation, lost first empty-cloud upload recovery, simultaneous peer-append + local-replace recovery, and strict expectedUserId cache guard', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-pass19-'));
  const relayUrl = 'https://relay.papilot.test';
  const csrf = 'csrf-pass19';

  const cloudByUser = new Map<string, { version: number; clearGeneration: number; payload: Record<string, unknown> | null }>();
  const getCloud = (sub: string) => {
    let entry = cloudByUser.get(sub);
    if (!entry) {
      entry = { version: 0, clearGeneration: 0, payload: null };
      cloudByUser.set(sub, entry);
    }
    return entry;
  };
  const makeJwt = (sub: string) => {
    const hdr = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
    return `${hdr}.${body}.sig`;
  };
  const subFromAuth = (headers: HeadersInit | undefined): string => {
    const h = new Headers(headers);
    const tok = (h.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const parts = tok.split('.');
    return parts.length === 3 ? (JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { sub: string }).sub : '';
  };

  let onPostHook: ((sub: string, body: { expectedVersion?: number; payload?: Record<string, unknown> }) => Promise<Response | void> | Response | void) | null = null;
  let losePostResponseFor: string | null = null;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method || 'GET').toUpperCase();
    const sub = subFromAuth(init?.headers);
    const c = getCloud(sub);
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'GET') {
      return new Response(JSON.stringify({
        version: c.version,
        clearGeneration: c.clearGeneration,
        updatedAt: c.version > 0 ? new Date().toISOString() : null,
        updatedByDevice: c.version > 0 ? 'Peer' : null,
        payload: c.payload,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'POST') {
      const body = JSON.parse(String(init?.body || '{}')) as {
        expectedVersion?: number;
        payload?: Record<string, unknown>;
        updatedByDevice?: string;
      };
      if (onPostHook) {
        const custom = await onPostHook(sub, body);
        if (custom) return custom;
      }
      if (body.expectedVersion !== undefined && body.expectedVersion !== c.version) {
        return new Response(JSON.stringify({
          error: 'version_conflict',
          version: c.version,
          clearGeneration: c.clearGeneration,
          payload: c.payload,
          updatedAt: new Date().toISOString(),
          updatedByDevice: 'Peer',
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      c.version += 1;
      c.payload = body.payload ?? null;
      if (losePostResponseFor === sub) {
        losePostResponseFor = null;
        throw new Error('simulated lost HTTP response after Relay commit');
      }
      return new Response(JSON.stringify({
        version: c.version,
        clearGeneration: c.clearGeneration,
        updatedAt: new Date().toISOString(),
        updatedByDevice: body.updatedByDevice ?? 'Local',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync') {
      return new Response(JSON.stringify(
        method === 'GET' ? { events: [], nextSeq: 0, hasMore: false, totalCount: 0 } : { accepted: 0, latestSeq: 0 },
      ), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: `unexpected ${method} ${url}` }), { status: 404, headers: { 'content-type': 'application/json' } });
  };

  const dataDir = path.join(dir, 'host');
  const memDir = path.join(dataDir, 'memory');
  const skillsDir = path.join(dataDir, 'skills');
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  const runtime = await createRuntime(dataDir);
  const memory = new Memory({ user: memDir });
  const skillsLib = new SkillLibrary({ builtin: path.join(dataDir, 'builtin'), user: skillsDir });
  const connect = new ConnectService({
    dataDir,
    version: '0.16.0',
    label: 'Host-P19',
    getLocalOrigin: () => 'http://127.0.0.1:7726',
    config: {
      enabled: true,
      relayUrl,
      clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
      clerkFrontendApiUrl: '',
      clerkJwtTemplate: 'papilot-relay',
      clerkOAuthClientId: '',
      hostedAppUrl: '',
    },
    store: runtime.store,
    getMemory: () => memory,
    skillLibrary: skillsLib,
    fetcher: mockFetch,
  });
  const app = await buildApp({
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    serialGit: gitQueue(),
    dist: path.join(dataDir, 'dist'),
    version: '0.16.0',
    connect,
    csrf,
    listener: { kind: 'local', port: 7726, publicOrigin: '', owner: '' },
  });
  connect.bindSettingsSources({ store: runtime.store, getMemory: () => memory, skillLibrary: skillsLib });

  const memFile = path.join(memDir, 'memory.md');
  const syncFilePath = path.join(dataDir, 'connect', 'settings-sync.json');
  const skFooObsolete = '---\nname: Foo\ndescription: Obsolete Foo.\n---\nObsolete foo content.';

  try {
    // --- 1. P1 #1 & P1 #2 (permission-based) ---
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      // 1a. P1 #1: Failed skill deletion (EACCES) MUST NOT be resurrected during a 409 retry!
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const tok1 = makeJwt('user_p19_1');
      const c1 = getCloud('user_p19_1');
      c1.version = 1;
      c1.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'm1', skills: {} };
      fs.writeFileSync(memFile, 'm1', 'utf8');
      const fooDir = path.join(skillsDir, 'foo');
      fs.rmSync(fooDir, { recursive: true, force: true });
      skillsLib.save('user', 'foo', skFooObsolete, undefined);
      fs.chmodSync(fooDir, 0o500);
      try {
        await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7726', 'x-papilot-token': csrf },
          payload: { clerkToken: tok1, expectedUserId: 'user_p19_1', mode: 'auto', strategy: 'replace-local', activate: true },
        });
        // Keep fooDir 0500 (still undeletable), edit unrelated memory, push, and trigger a 409!
        fs.writeFileSync(memFile, 'm1-edited', 'utf8');
        let p1Count = 0;
        onPostHook = (sub) => {
          if (sub === 'user_p19_1' && p1Count === 0) {
            p1Count += 1;
            c1.version = 2;
            c1.payload = {
              schemaVersion: 1,
              preferences: { client: { 'papilot:theme': 'dark' }, server: {} },
              shortcuts: { client: {} },
              memory: 'm1',
              skills: {},
            };
          }
        };
        const res1 = await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7726', 'x-papilot-token': csrf },
          payload: { clerkToken: tok1, expectedUserId: 'user_p19_1', mode: 'push' },
        });
        onPostHook = null;
        assert.equal(res1.statusCode, 200, res1.body);
        assert.deepEqual((c1.payload as { skills?: Record<string, string> }).skills, {}, 'P1 #1: 409 retry MUST NOT resurrect undeletable obsolete skill into cloud');
        const savedAfter1 = JSON.parse(fs.readFileSync(syncFilePath, 'utf8')) as { pendingSkillRemovals?: Array<{ id: string; kind: string }> };
        assert.ok(savedAfter1.pendingSkillRemovals?.some(e => e.id === 'foo' && e.kind === 'remove'), 'P1 #1: Pending removal record must survive 409 retry until unlink succeeds');
      } finally {
        fs.chmodSync(fooDir, 0o700);
        fs.rmSync(fooDir, { recursive: true, force: true });
      }

    }

    // --- 4. Strict expectedUserId-only requirement on /api/connect/oauth/user & updateCachedUser ---
    (connect.oauth as unknown as {
      account: {
        accessToken: string;
        refreshToken: string;
        expiresAt: number;
        user: { id: string; name: string; email: string; imageUrl: string };
      } | null;
    }).account = {
      accessToken: 'tok-b',
      refreshToken: 'ref-b',
      expiresAt: Date.now() + 3600_000,
      user: { id: 'user_B', name: 'Account B', email: 'b@example.com', imageUrl: '' },
    };
    const bareIdOnly = await app.inject({
      method: 'POST',
      url: '/api/connect/oauth/user',
      headers: { host: '127.0.0.1:7726', 'x-papilot-token': csrf },
      payload: { id: 'user_B', name: 'Should Reject' },
    });
    assert.equal(bareIdOnly.statusCode, 400, 'Pass 19: /connect/oauth/user must require expectedUserId (not bare id)');
    assert.throws(() => connect.oauth.updateCachedUser({ name: 'X' }, ''), /Sign in/);
  } finally {
    onPostHook = null;
    losePostResponseFor = null;
    await connect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 20 regressions: 409 peer-recreated skill overwrite persistence, acknowledged memory recovery with peer replace/prepend/clear, expired-session last-server-owner provenance, shared-memory 409 lost-POST non-resurrection, final-read intervening memory checkpoint, and cross-account sign-out cleanup guard', async () => {
  const { createHash } = await import('node:crypto');
  const {
    bindClientSyncAccount,
    clearClientSyncBaseline,
    readClientSyncOwner,
    readLastServerSyncOwner,
    resolveAccountTransitionProvenance,
  } = await import('../src/web/connect/settings-sync.ts');
  const { signOutConnectSession } = await import('../src/web/connect/session-cleanup.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-pass20-'));
  const relayUrl = 'https://relay.papilot.test';
  const csrf = 'csrf-pass20';

  const cloudByUser = new Map<string, { version: number; clearGeneration: number; payload: Record<string, unknown> | null }>();
  const getCloud = (sub: string) => {
    let entry = cloudByUser.get(sub);
    if (!entry) {
      entry = { version: 0, clearGeneration: 0, payload: null };
      cloudByUser.set(sub, entry);
    }
    return entry;
  };
  const makeJwt = (sub: string) => {
    const hdr = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
    return `${hdr}.${body}.sig`;
  };
  const subFromAuth = (headers: HeadersInit | undefined): string => {
    const h = new Headers(headers);
    const tok = (h.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const parts = tok.split('.');
    return parts.length === 3 ? (JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { sub: string }).sub : '';
  };

  let onPostHook: ((sub: string, body: { expectedVersion?: number; payload?: Record<string, unknown> }) => Promise<Response | void> | Response | void) | null = null;
  let losePostResponseFor: string | null = null;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method || 'GET').toUpperCase();
    const sub = subFromAuth(init?.headers);
    const c = getCloud(sub);
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'GET') {
      return new Response(JSON.stringify({
        version: c.version,
        clearGeneration: c.clearGeneration,
        updatedAt: c.version > 0 ? new Date().toISOString() : null,
        updatedByDevice: c.version > 0 ? 'Peer' : null,
        payload: c.payload,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'POST') {
      const body = JSON.parse(String(init?.body || '{}')) as {
        expectedVersion?: number;
        payload?: Record<string, unknown>;
        updatedByDevice?: string;
      };
      if (onPostHook) {
        const custom = await onPostHook(sub, body);
        if (custom) return custom;
      }
      if (body.expectedVersion !== undefined && body.expectedVersion !== c.version) {
        return new Response(JSON.stringify({
          error: 'version_conflict',
          version: c.version,
          clearGeneration: c.clearGeneration,
          payload: c.payload,
          updatedAt: new Date().toISOString(),
          updatedByDevice: 'Peer',
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      c.version += 1;
      c.payload = body.payload ?? null;
      if (losePostResponseFor === sub) {
        losePostResponseFor = null;
        throw new Error('simulated lost HTTP response after Relay commit');
      }
      return new Response(JSON.stringify({
        version: c.version,
        clearGeneration: c.clearGeneration,
        updatedAt: new Date().toISOString(),
        updatedByDevice: body.updatedByDevice ?? 'Local',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync') {
      return new Response(JSON.stringify(
        method === 'GET' ? { events: [], nextSeq: 0, hasMore: false, totalCount: 0 } : { accepted: 0, latestSeq: 0 },
      ), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: `unexpected ${method} ${url}` }), { status: 404, headers: { 'content-type': 'application/json' } });
  };

  const dataDir = path.join(dir, 'host');
  const memDir = path.join(dataDir, 'memory');
  const skillsDir = path.join(dataDir, 'skills');
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  const runtime = await createRuntime(dataDir);
  const memory = new Memory({ user: memDir });
  const skillsLib = new SkillLibrary({ builtin: path.join(dataDir, 'builtin'), user: skillsDir });
  const connect = new ConnectService({
    dataDir,
    version: '0.16.0',
    label: 'Host-P20',
    getLocalOrigin: () => 'http://127.0.0.1:7727',
    config: {
      enabled: true,
      relayUrl,
      clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
      clerkFrontendApiUrl: '',
      clerkJwtTemplate: 'papilot-relay',
      clerkOAuthClientId: '',
      hostedAppUrl: '',
    },
    store: runtime.store,
    getMemory: () => memory,
    skillLibrary: skillsLib,
    fetcher: mockFetch,
  });
  const app = await buildApp({
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    serialGit: gitQueue(),
    dist: path.join(dataDir, 'dist'),
    version: '0.16.0',
    connect,
    csrf,
    listener: { kind: 'local', port: 7727, publicOrigin: '', owner: '' },
  });
  connect.bindSettingsSources({ store: runtime.store, getMemory: () => memory, skillLibrary: skillsLib });

  const memFile = path.join(memDir, 'memory.md');
  const syncFilePath = path.join(dataDir, 'connect', 'settings-sync.json');
  const skFooOld = '---\nname: Foo\ndescription: Old Foo.\n---\nOld foo content.';
  const skFooPeer = '---\nname: Foo\ndescription: Peer Foo.\n---\nPeer foo content.';
  const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

  try {
    // --- 1. P1 #1: Peer recreates skill during 409 while pending overwrite has unchanged obsolete local copy ---
    connect.clearConfirmedBrowserAccount();
    connect.sync.resetSyncCursor();
    const tok1 = makeJwt('user_p20_1');
    const c1 = getCloud('user_p20_1');
    c1.version = 2;
    c1.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'm1', skills: {} };
    fs.writeFileSync(memFile, 'm1-dirty', 'utf8');
    fs.rmSync(path.join(skillsDir, 'foo'), { recursive: true, force: true });
    skillsLib.save('user', 'foo', skFooOld, undefined);
    fs.writeFileSync(syncFilePath, JSON.stringify({
      enabled: true,
      accountId: 'user_p20_1',
      clearGeneration: 0,
      version: 1,
      lastSyncedAt: new Date().toISOString(),
      lastSyncedByDevice: 'Peer',
      lastError: null,
      scopes: { preferences: true, shortcuts: true, quickNotes: true, memory: true, skills: true, statistics: true },
      lastSyncedSkillIds: [],
      lastSyncedPayload: { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'm1', skills: {} },
      pendingScopeInit: [],
      pendingReconcileScopes: ['skills'],
      pendingReplaceLocalScopes: [],
      pendingSkillRemovals: [{ id: 'foo', contentHash: sha256(skFooOld), kind: 'overwrite' }],
      pendingDeletedSkills: [],
      pendingMemoryCommit: null,
      activityLastSeq: 0,
    }), 'utf8');
    (connect.sync as unknown as { fileCache: unknown }).fileCache = null;
    let p1Count = 0;
    onPostHook = (sub) => {
      if (sub === 'user_p20_1' && p1Count === 0) {
        p1Count += 1;
        c1.version = 3;
        c1.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'm1', skills: { foo: skFooPeer } };
      }
    };
    const res1 = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7727', 'x-papilot-token': csrf },
      payload: { clerkToken: tok1, expectedUserId: 'user_p20_1', mode: 'push' },
    });
    onPostHook = null;
    assert.equal(res1.statusCode, 200, res1.body);
    assert.equal(fs.readFileSync(path.join(skillsDir, 'foo', 'SKILL.md'), 'utf8'), skFooPeer, 'P1 #1: Disk must receive peer recreated skill');
    assert.equal((c1.payload as { skills?: Record<string, string> }).skills?.foo, skFooPeer, 'P1 #1: Cloud must keep peer skill on Attempt 2');
    // Follow-up push MUST also preserve peer skill (not overwrite with obsolete OLD!).
    const res1FollowUp = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7727', 'x-papilot-token': csrf },
      payload: { clerkToken: tok1, expectedUserId: 'user_p20_1', mode: 'push' },
    });
    assert.equal(res1FollowUp.statusCode, 200, res1FollowUp.body);
    assert.equal((c1.payload as { skills?: Record<string, string> }).skills?.foo, skFooPeer, 'P1 #1: Follow-up push must still preserve peer skill');
    fs.rmSync(path.join(skillsDir, 'foo'), { recursive: true, force: true });

    // --- 5. P1 #3 & P2 #6/#7: Expired-session provenance retention & cross-account sign-out guard ---
    const memStorage = new Map<string, string>();
    const prevStorage = (globalThis as { localStorage?: unknown }).localStorage;
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => memStorage.get(k) ?? null,
      setItem: (k: string, v: string) => { memStorage.set(k, v); },
      removeItem: (k: string) => { memStorage.delete(k); },
      clear: () => { memStorage.clear(); },
      get length() { return memStorage.size; },
      key: (i: number) => [...memStorage.keys()][i] ?? null,
    };
    try {
      // P1 #3: External session expiry clears active owner & baseline, but preserves last server owner A for B's transition!
      bindClientSyncAccount('user_A');
      assert.equal(readClientSyncOwner(), 'user_A');
      assert.equal(readLastServerSyncOwner(), 'user_A');
      bindClientSyncAccount(null);
      assert.equal(readClientSyncOwner(), null, 'Active browser owner cleared on external sign-out');
      assert.equal(readLastServerSyncOwner(), 'user_A', 'P1 #3: Last server owner MUST survive external signed-out interval');
      const provAfterExpiry = resolveAccountTransitionProvenance('user_B', readClientSyncOwner() ?? readLastServerSyncOwner());
      assert.deepEqual(provAfterExpiry, { previousUserId: 'user_A', previousUserIds: ['user_A'] }, 'P1 #3: B must recover A provenance after expired session');
      clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });
      assert.equal(readLastServerSyncOwner(), null, 'Authoritative sign-out teardown clears last server owner');

      // P2 #6/#7: Stale signOutConnectSession for A MUST NOT sign out B or clear B's browser baseline!
      bindClientSyncAccount('user_B');
      memStorage.set('papilot:connect:sync-client-baseline', JSON.stringify({
        accountId: 'user_B',
        version: 3,
        values: { 'papilot:theme': 'dark' },
      }));
      let signOutCalls = 0;
      await assert.rejects(
        () => signOutConnectSession({
          connect: {
            enabled: true,
            remote: false,
            linked: false,
            relayUrl,
            clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
            clerkJwtTemplate: 'papilot-relay',
            environmentId: 'env-1',
            cloudUserId: null,
            activeRemote: null,
          } as never,
          api: (async (route: string) => {
            if (route === '/connect/sign-out') return { ok: true, lockId: 'lock-1', steps: { unlinked: true, proxyCleared: true, syncReset: true, oauthSignedOut: true } };
            return { ok: true };
          }) as never,
          auth: {
            signedIn: true,
            user: { id: 'user_B', name: 'B', email: 'b@example.com', imageUrl: '' },
            getRelayToken: async () => makeJwt('user_A'),
            signOut: async () => { signOutCalls += 1; },
          },
          accountId: 'user_A',
        }),
        /account changed/i,
      );
      assert.equal(signOutCalls, 0, 'P2 #7: Stale A sign-out MUST NOT invoke auth.signOut while B is active');
      assert.equal(readClientSyncOwner(), 'user_B', 'P2 #6: B browser owner must stay intact');
      assert.ok(memStorage.get('papilot:connect:sync-client-baseline')?.includes('user_B'), 'P2 #6: B sync baseline must stay intact');
    } finally {
      (globalThis as { localStorage?: unknown }).localStorage = prevStorage;
    }
  } finally {
    onPostHook = null;
    losePostResponseFor = null;
    await connect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 21 regressions: checkpoint replay intervening edit, pull-only initial intervening edit, double/oversized remerge, failed 409 shared-baseline retry, and delayed sign-out ownership guards', async () => {
  const {
    signOutConnectSession,
    readPendingConnectCleanup,
    savePendingConnectCleanup,
    clearPendingConnectCleanup,
  } = await import('../src/web/connect/session-cleanup.ts');
  const {
    bindClientSyncAccount,
    readClientSyncOwner,
    readLastServerSyncOwner,
  } = await import('../src/web/connect/settings-sync.ts');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-p21-'));
  const relayUrl = 'https://relay.pass21.local';
  const csrf = 'csrf-p21';
  const makeJwt = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')}.${Buffer.from(
      JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 }),
    ).toString('base64url')}.sig`;
  const decodeSub = (auth: string | null) => {
    if (!auth?.startsWith('Bearer ')) return 'unknown';
    try {
      return (JSON.parse(Buffer.from(auth.slice(7).split('.')[1]!, 'base64url').toString('utf8')) as { sub?: string }).sub ?? 'unknown';
    } catch { return 'unknown'; }
  };

  interface CloudBox {
    version: number;
    clearGeneration: number;
    payload: Record<string, unknown> | null;
  }
  const clouds = new Map<string, CloudBox>();
  const getCloud = (sub: string): CloudBox => {
    let box = clouds.get(sub);
    if (!box) {
      box = { version: 0, clearGeneration: 0, payload: null };
      clouds.set(sub, box);
    }
    return box;
  };
  let onPostHook: ((sub: string, body: { expectedVersion: number; payload: Record<string, unknown> }) => '500' | void) | null = null;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const sub = decodeSub(headers.get('authorization'));
    const box = getCloud(sub);
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'GET') {
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        payload: box.payload,
        updatedAt: box.version > 0 ? new Date().toISOString() : null,
        updatedByDevice: box.version > 0 ? 'Peer' : null,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { expectedVersion: number; payload: Record<string, unknown> };
      const hookResult = onPostHook?.(sub, body);
      if (hookResult === '500') {
        return new Response(JSON.stringify({ error: 'temporary relay outage' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (body.expectedVersion !== box.version) {
        return new Response(JSON.stringify({
          error: 'version conflict',
          version: box.version,
          clearGeneration: box.clearGeneration,
          payload: box.payload,
          updatedAt: new Date().toISOString(),
          updatedByDevice: 'Peer',
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      box.version += 1;
      box.payload = body.payload;
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        updatedAt: new Date().toISOString(),
        updatedByDevice: 'ThisMac',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync') {
      return new Response(JSON.stringify(
        method === 'GET' ? { events: [], nextSeq: 0, hasMore: false, totalCount: 0 } : { accepted: 0, latestSeq: 0 },
      ), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: `unexpected ${method} ${url}` }), { status: 404, headers: { 'content-type': 'application/json' } });
  };

  const dataDir = path.join(dir, 'host');
  const memDir = path.join(dataDir, 'memory');
  const skillsDir = path.join(dataDir, 'skills');
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  const runtime = await createRuntime(dataDir);
  const memory = new Memory({ user: memDir });
  const skillsLib = new SkillLibrary({ builtin: path.join(dataDir, 'builtin'), user: skillsDir });
  const connect = new ConnectService({
    dataDir,
    version: '0.16.0',
    label: 'Host-P21',
    getLocalOrigin: () => 'http://127.0.0.1:7728',
    config: {
      enabled: true,
      relayUrl,
      clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
      clerkFrontendApiUrl: '',
      clerkJwtTemplate: 'papilot-relay',
      clerkOAuthClientId: '',
      hostedAppUrl: '',
    },
    store: runtime.store,
    getMemory: () => memory,
    skillLibrary: skillsLib,
    fetcher: mockFetch,
  });
  const app = await buildApp({
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    serialGit: gitQueue(),
    dist: path.join(dataDir, 'dist'),
    version: '0.16.0',
    connect,
    csrf,
    listener: { kind: 'local', port: 7728, publicOrigin: '', owner: '' },
  });
  connect.bindSettingsSources({ store: runtime.store, getMemory: () => memory, skillLibrary: skillsLib });

  const memFile = path.join(memDir, 'memory.md');
  const syncAny = connect.sync as unknown as { applyLocalMemory: (t: string, e?: string) => string };
  const origApplyMem = syncAny.applyLocalMemory.bind(connect.sync);

  try {
    // --- 2. P1 #2: Pull-only initial merge intervening edit retains pending init and preserves REMOTE ---
    connect.clearConfirmedBrowserAccount();
    connect.sync.resetSyncCursor();
    const tok2 = makeJwt('user_p21_2');
    const c2 = getCloud('user_p21_2');
    c2.version = 1;
    c2.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: 'REMOTE', skills: {} };
    fs.writeFileSync(memFile, 'LOCAL', 'utf8');
    let injectedPullIntervening = false;
    syncAny.applyLocalMemory = (text: string, expectedPrev?: string) => {
      if (!injectedPullIntervening && text === 'REMOTE\n\nLOCAL') {
        injectedPullIntervening = true;
        fs.writeFileSync(memFile, 'REVISED', 'utf8');
      }
      return origApplyMem(text, expectedPrev);
    };
    try {
      const pull2 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7728', 'x-papilot-token': csrf },
        payload: { clerkToken: tok2, expectedUserId: 'user_p21_2', mode: 'pull', strategy: 'merge', activate: true },
      });
      assert.equal(pull2.statusCode, 200, pull2.body);
      assert.equal(injectedPullIntervening, true);
      assert.equal(pull2.json().hasPendingLocalChanges, true);
    } finally {
      syncAny.applyLocalMemory = origApplyMem;
    }
    const push2 = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7728', 'x-papilot-token': csrf },
      payload: { clerkToken: tok2, expectedUserId: 'user_p21_2', mode: 'push' },
    });
    assert.equal(push2.statusCode, 200, push2.body);
    assert.equal(fs.readFileSync(memFile, 'utf8'), 'REMOTE\n\nREVISED', 'P1 #2: Follow-up push must preserve REMOTE with REVISED on disk');
    assert.equal((c2.payload as { memory?: string }).memory, 'REMOTE\n\nREVISED', 'P1 #2: Follow-up push must upload REMOTE\\n\\nREVISED');

    // --- 5. P2 #5: Delayed sign-out failure/completion must NOT clobber B's deferred cleanup or lastServerOwner ---
    const memStorage = new Map<string, string>();
    const prevStorage = (globalThis as { localStorage?: unknown }).localStorage;
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => memStorage.get(k) ?? null,
      setItem: (k: string, v: string) => { memStorage.set(k, v); },
      removeItem: (k: string) => { memStorage.delete(k); },
      clear: () => { memStorage.clear(); },
      get length() { return memStorage.size; },
      key: (i: number) => [...memStorage.keys()][i] ?? null,
    };
    try {
      clearPendingConnectCleanup();
      // Case 5a: Tab A (stale closure with auth.user = user_A) begins signing out; while auth.signOut is
      // in flight, Tab B signs in as user_B and records a deferred delete-account cleanup, then Tab A's
      // signOut fails with a non-409 network error -> MUST NOT overwrite B's deferred cleanup record!
      bindClientSyncAccount('user_A');
      await assert.rejects(
        () => signOutConnectSession({
          connect: {
            enabled: true,
            remote: false,
            linked: false,
            relayUrl,
            clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
            clerkJwtTemplate: 'papilot-relay',
            environmentId: 'env-1',
            cloudUserId: null,
            activeRemote: null,
          } as never,
          api: (async (route: string) => {
            if (route === '/connect/sign-out') return { ok: true, lockId: 'lock-5a', steps: { unlinked: true, proxyCleared: true, syncReset: true, oauthSignedOut: true } };
            return { ok: true };
          }) as never,
          auth: {
            signedIn: true,
            user: { id: 'user_A', name: 'A', email: 'a@example.com', imageUrl: '' },
            getRelayToken: async () => makeJwt('user_A'),
            signOut: async () => {
              // Another tab signs in as B and records B's deferred delete-account cleanup while A's signOut is in flight!
              bindClientSyncAccount('user_B');
              savePendingConnectCleanup({
                reason: 'delete-account',
                accountId: 'user_B',
                environmentId: 'env-1',
                steps: { unlinked: true, proxyCleared: true, syncReset: true, authSignedOut: false },
                message: 'Clerk delete pending',
              });
              throw Object.assign(new Error('network error'), { status: 500 });
            },
          },
          accountId: 'user_A',
        }),
        /network error/i,
      );
      const survivingCleanup = readPendingConnectCleanup();
      assert.equal(survivingCleanup?.accountId, 'user_B', 'P2 #5a: Delayed A failure must NOT overwrite B pending cleanup');
      assert.equal(survivingCleanup?.reason, 'delete-account', 'P2 #5a: B deferred delete-account cleanup must stay intact');

      // Case 5b: B is externally signed out (active owner null, lastServerOwner = user_B); delayed A sign-out succeeds -> MUST NOT clear B's lastServerOwner!
      clearPendingConnectCleanup();
      bindClientSyncAccount('user_B');
      bindClientSyncAccount(null);
      assert.equal(readClientSyncOwner(), null);
      assert.equal(readLastServerSyncOwner(), 'user_B');
      await signOutConnectSession({
        connect: {
          enabled: true,
          remote: false,
          linked: false,
          relayUrl,
          clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
          clerkJwtTemplate: 'papilot-relay',
          environmentId: 'env-1',
          cloudUserId: null,
          activeRemote: null,
        } as never,
        api: (async (route: string) => {
          if (route === '/connect/sign-out') return { ok: true, lockId: 'lock-p21', steps: { unlinked: true, proxyCleared: true, syncReset: true, oauthSignedOut: true } };
          return { ok: true };
        }) as never,
        auth: {
          signedIn: false,
          user: null,
          getRelayToken: async () => '',
          signOut: async () => undefined,
        },
        accountId: 'user_A',
      });
      assert.equal(readLastServerSyncOwner(), 'user_B', 'P2 #5b: Delayed A sign-out completion must NOT clear B lastServerOwner');
    } finally {
      (globalThis as { localStorage?: unknown }).localStorage = prevStorage;
    }
  } finally {
    onPostHook = null;
    await connect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 22 regressions: checkpoint replay peer append/replace, failed intervening remerge peer append, shared-baseline shorten/clear & lost first POST, pre-existing takeover sign-out guard, switch mutation block ownership, and project rename activity sync', async () => {
  const {
    signOutConnectSession,
    readPendingConnectCleanup,
    savePendingConnectCleanup,
    clearPendingConnectCleanup,
  } = await import('../src/web/connect/session-cleanup.ts');
  const {
    bindClientSyncAccount,
    clearClientSyncBaseline,
  } = await import('../src/web/connect/settings-sync.ts');
  const {
    requestApi,
    setSwitchingMutationsBlocked,
  } = await import('../src/web/api.ts');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-p22-'));
  const relayUrl = 'https://relay.pass22.local';
  const csrf = 'csrf-p22';
  const makeJwt = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')}.${Buffer.from(
      JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 }),
    ).toString('base64url')}.sig`;
  const decodeSub = (auth: string | null) => {
    if (!auth?.startsWith('Bearer ')) return 'unknown';
    try {
      return (JSON.parse(Buffer.from(auth.slice(7).split('.')[1]!, 'base64url').toString('utf8')) as { sub?: string }).sub ?? 'unknown';
    } catch { return 'unknown'; }
  };

  interface CloudBox {
    version: number;
    clearGeneration: number;
    payload: Record<string, unknown> | null;
    activity: Array<{
      seq: number;
      key: string;
      at: number;
      kind: string;
      projectId: string | null;
      projectName: string | null;
      taskId: string | null;
      agent: string | null;
      model: string | null;
      undoneAt: number | null;
      data: Record<string, unknown>;
      sourceDevice: string | null;
      updatedAt: string;
    }>;
  }
  const clouds = new Map<string, CloudBox>();
  const getCloud = (sub: string): CloudBox => {
    let box = clouds.get(sub);
    if (!box) {
      box = { version: 0, clearGeneration: 0, payload: null, activity: [] };
      clouds.set(sub, box);
    }
    return box;
  };
  let onPostHook: ((sub: string, body: { expectedVersion: number; payload: Record<string, unknown> }) => '500' | 'lose-after-commit' | void) | null = null;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const sub = decodeSub(headers.get('authorization'));
    const box = getCloud(sub);
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'GET') {
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        payload: box.payload,
        updatedAt: box.version > 0 ? new Date().toISOString() : null,
        updatedByDevice: box.version > 0 ? 'Peer' : null,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { expectedVersion: number; payload: Record<string, unknown> };
      const hookResult = onPostHook?.(sub, body);
      if (hookResult === '500') {
        return new Response(JSON.stringify({ error: 'temporary relay outage' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (body.expectedVersion !== box.version) {
        return new Response(JSON.stringify({
          error: 'version conflict',
          version: box.version,
          clearGeneration: box.clearGeneration,
          payload: box.payload,
          updatedAt: new Date().toISOString(),
          updatedByDevice: 'Peer',
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      box.version += 1;
      box.payload = body.payload;
      if (hookResult === 'lose-after-commit') {
        throw new Error('simulated connection reset after relay commit');
      }
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        updatedAt: new Date().toISOString(),
        updatedByDevice: 'ThisMac',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync' && method === 'GET') {
      const afterSeq = Number(parsed.searchParams.get('afterSeq') ?? '0');
      const events = box.activity.filter(ev => ev.seq > afterSeq);
      const nextSeq = box.activity.length > 0 ? box.activity[box.activity.length - 1]!.seq : afterSeq;
      return new Response(JSON.stringify({
        events,
        nextSeq,
        hasMore: false,
        totalCount: box.activity.length,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        events?: Array<{
          key: string;
          at: number;
          kind: string;
          projectId: string | null;
          projectName: string | null;
          taskId: string | null;
          agent: string | null;
          model: string | null;
          undoneAt: number | null;
          data: Record<string, unknown>;
        }>;
      };
      const incoming = body.events ?? [];
      for (const ev of incoming) {
        const nextSeq = (box.activity[box.activity.length - 1]?.seq ?? 0) + 1;
        const existingIdx = box.activity.findIndex(item => item.key === ev.key);
        const stored = {
          ...ev,
          seq: nextSeq,
          sourceDevice: 'ThisMac',
          updatedAt: new Date().toISOString(),
        };
        if (existingIdx >= 0) box.activity[existingIdx] = stored;
        else box.activity.push(stored);
      }
      const latestSeq = box.activity[box.activity.length - 1]?.seq ?? 0;
      return new Response(JSON.stringify({ accepted: incoming.length, latestSeq }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ error: `unexpected ${method} ${url}` }), { status: 404, headers: { 'content-type': 'application/json' } });
  };

  const dataDir = path.join(dir, 'host');
  const memDir = path.join(dataDir, 'memory');
  const skillsDir = path.join(dataDir, 'skills');
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  const runtime = await createRuntime(dataDir);
  const memory = new Memory({ user: memDir });
  const skillsLib = new SkillLibrary({ builtin: path.join(dataDir, 'builtin'), user: skillsDir });
  const connect = new ConnectService({
    dataDir,
    version: '0.16.0',
    label: 'Host-P22',
    getLocalOrigin: () => 'http://127.0.0.1:7729',
    config: {
      enabled: true,
      relayUrl,
      clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
      clerkFrontendApiUrl: '',
      clerkJwtTemplate: 'papilot-relay',
      clerkOAuthClientId: '',
      hostedAppUrl: '',
    },
    store: runtime.store,
    getMemory: () => memory,
    skillLibrary: skillsLib,
    fetcher: mockFetch,
  });
  const app = await buildApp({
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    serialGit: gitQueue(),
    dist: path.join(dataDir, 'dist'),
    version: '0.16.0',
    connect,
    csrf,
    listener: { kind: 'local', port: 7729, publicOrigin: '', owner: '' },
  });
  connect.bindSettingsSources({ store: runtime.store, getMemory: () => memory, skillLibrary: skillsLib });

  const memFile = path.join(memDir, 'memory.md');
  const syncAny = connect.sync as unknown as { applyLocalMemory: (t: string, e?: string) => string };
  const origApplyMem = syncAny.applyLocalMemory.bind(connect.sync);

  try {
    // --- 5. P2 #6: Pre-existing browser takeover blocks stale sign-out before invoking Clerk or server teardown ---
    const memStorage = new Map<string, string>();
    const prevStorage = (globalThis as { localStorage?: unknown }).localStorage;
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => memStorage.get(k) ?? null,
      setItem: (k: string, v: string) => { memStorage.set(k, v); },
      removeItem: (k: string) => { memStorage.delete(k); },
      clear: () => { memStorage.clear(); },
      get length() { return memStorage.size; },
      key: (i: number) => [...memStorage.keys()][i] ?? null,
    };
    try {
      clearPendingConnectCleanup();
      clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });
      bindClientSyncAccount('user_B');
      savePendingConnectCleanup({
        reason: 'delete-account',
        accountId: 'user_B',
        environmentId: 'env-1',
        steps: { unlinked: true, proxyCleared: true, syncReset: true, authSignedOut: false },
        message: 'B pending cleanup',
      });
      let clerkSignOutCalls = 0;
      let serverSignOutCalls = 0;
      await assert.rejects(
        () => signOutConnectSession({
          connect: {
            enabled: true,
            remote: false,
            linked: false,
            relayUrl,
            clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
            clerkJwtTemplate: 'papilot-relay',
            environmentId: 'env-1',
            cloudUserId: null,
            activeRemote: null,
          } as never,
          api: (async () => { serverSignOutCalls += 1; return { ok: true }; }) as never,
          auth: {
            signedIn: true,
            user: { id: 'user_A', name: 'A', email: 'a@example.com', imageUrl: '' },
            getRelayToken: async () => makeJwt('user_A'),
            signOut: async () => { clerkSignOutCalls += 1; },
          },
          accountId: 'user_A',
        }),
        /account changed/i,
      );
      assert.equal(clerkSignOutCalls, 0, 'P2 #6: Stale A closure MUST NOT invoke Clerk signOut when B is already bound');
      assert.equal(serverSignOutCalls, 0, 'P2 #6: Stale A closure MUST NOT run server teardown when B is already bound');
      assert.equal(readPendingConnectCleanup()?.accountId, 'user_B', 'P2 #5/#6: B pending cleanup must survive');

      // --- 6. P2 #7: Switching mutation block token ensures stale switch cannot release a newer switch's block ---
      const tokenA = setSwitchingMutationsBlocked('Switching to A…');
      const tokenB = setSwitchingMutationsBlocked('Switching to B…');
      setSwitchingMutationsBlocked('', tokenA);
      await assert.rejects(
        () => requestApi('/settings', 'tok', { foo: 1 }),
        /Switching to B/,
        'P2 #7: Releasing stale tokenA must NOT unblock mutations owned by tokenB',
      );
      setSwitchingMutationsBlocked('', tokenB);
    } finally {
      setSwitchingMutationsBlocked('');
      (globalThis as { localStorage?: unknown }).localStorage = prevStorage;
    }

    // --- 7. P2 #9: Renaming a project invalidates synced activity ledger, notifies sync, and re-uploads updated projectName ---
    connect.clearConfirmedBrowserAccount();
    connect.sync.resetSyncCursor();
    const tok9 = makeJwt('user_p22_9');
    const c9 = getCloud('user_p22_9');
    const projPath = path.join(dir, 'paper-rename');
    fs.mkdirSync(projPath, { recursive: true });
    const projId = 'proj-rename-1';
    runtime.store.saveProject({
      id: projId,
      name: 'Old Paper',
      path: projPath,
      createdAt: Date.now(),
    });
    const evKey = 'turn:rename-test-1';
    runtime.store.recordActivity({
      key: evKey,
      at: Date.now(),
      kind: 'agent_turn',
      projectId: projId,
      taskId: 'task-1',
      agent: 'codex',
      model: 'gpt-5',
      data: { role: 'edit', status: 'done' },
    });
    const act9 = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7729', 'x-papilot-token': csrf },
      payload: { clerkToken: tok9, expectedUserId: 'user_p22_9', mode: 'auto', strategy: 'merge', activate: true },
    });
    assert.equal(act9.statusCode, 200, act9.body);
    assert.equal(c9.activity.find(e => e.key === evKey)?.projectName, 'Old Paper');

    let activityChangeCount = 0;
    const onActChange = () => { activityChangeCount += 1; };
    runtime.store.on('activity-change', onActChange);
    try {
      runtime.store.saveProject({
        id: projId,
        name: 'New Paper',
        path: projPath,
        createdAt: Date.now(),
      });
    } finally {
      runtime.store.off('activity-change', onActChange);
    }
    assert.equal(activityChangeCount, 1, 'P2 #9: Renaming a project with synced activity must emit activity-change');
    const push9 = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7729', 'x-papilot-token': csrf },
      payload: { clerkToken: tok9, expectedUserId: 'user_p22_9', mode: 'push' },
    });
    assert.equal(push9.statusCode, 200, push9.body);
    assert.equal(push9.json().action, 'pushed', 'P2 #9: Manual push after project rename must upload updated activity (not noop)');
    assert.equal(c9.activity.find(e => e.key === evKey)?.projectName, 'New Paper', 'P2 #9: Relay must receive renamed projectName');
  } finally {
    onPostHook = null;
    await connect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 23 regressions: boundary-aware memory matching, initial 409 shared baseline peer edits, shared-baseline checkpoint peer changes, consecutive failed reconciliation, overlapping switch blocks, pending-cleanup notifications, and rename during first activity upload', async () => {
  const {
    beginConnectSwitch,
    clearPendingConnectCleanup,
    isCurrentConnectSwitch,
    onPendingConnectCleanupChange,
    readPendingConnectCleanup,
    savePendingConnectCleanup,
  } = await import('../src/web/connect/session-cleanup.ts');
  const {
    requestApi,
    setSwitchingMutationsBlocked,
  } = await import('../src/web/api.ts');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-p23-'));
  const relayUrl = 'https://relay.pass23.local';
  const csrf = 'csrf-p23';
  const makeJwt = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')}.${Buffer.from(
      JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 }),
    ).toString('base64url')}.sig`;
  const decodeSub = (auth: string | null) => {
    if (!auth?.startsWith('Bearer ')) return 'unknown';
    try {
      return (JSON.parse(Buffer.from(auth.slice(7).split('.')[1]!, 'base64url').toString('utf8')) as { sub?: string }).sub ?? 'unknown';
    } catch { return 'unknown'; }
  };

  interface CloudBox {
    version: number;
    clearGeneration: number;
    payload: Record<string, unknown> | null;
    activity: Array<{
      seq: number;
      key: string;
      at: number;
      kind: string;
      projectId: string | null;
      projectName: string | null;
      taskId: string | null;
      agent: string | null;
      model: string | null;
      undoneAt: number | null;
      data: Record<string, unknown>;
      sourceDevice: string | null;
      updatedAt: string;
    }>;
  }
  const clouds = new Map<string, CloudBox>();
  const getCloud = (sub: string): CloudBox => {
    let box = clouds.get(sub);
    if (!box) {
      box = { version: 0, clearGeneration: 0, payload: null, activity: [] };
      clouds.set(sub, box);
    }
    return box;
  };
  let onPostHook: ((sub: string, body: { expectedVersion: number; payload: Record<string, unknown> }) => '500' | 'lose-after-commit' | void) | null = null;
  let onActivityPostHook: ((sub: string) => Promise<void> | void) | null = null;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const sub = decodeSub(headers.get('authorization'));
    const box = getCloud(sub);
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'GET') {
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        payload: box.payload,
        updatedAt: box.version > 0 ? new Date().toISOString() : null,
        updatedByDevice: box.version > 0 ? 'Peer' : null,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { expectedVersion: number; payload: Record<string, unknown> };
      const hookResult = onPostHook?.(sub, body);
      if (hookResult === '500') {
        return new Response(JSON.stringify({ error: 'temporary relay outage' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (body.expectedVersion !== box.version) {
        return new Response(JSON.stringify({
          error: 'version conflict',
          version: box.version,
          clearGeneration: box.clearGeneration,
          payload: box.payload,
          updatedAt: new Date().toISOString(),
          updatedByDevice: 'Peer',
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      box.version += 1;
      box.payload = body.payload;
      if (hookResult === 'lose-after-commit') {
        throw new Error('simulated connection reset after relay commit');
      }
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        updatedAt: new Date().toISOString(),
        updatedByDevice: 'ThisMac',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync' && method === 'GET') {
      const afterSeq = Number(parsed.searchParams.get('afterSeq') ?? '0');
      const events = box.activity.filter(ev => ev.seq > afterSeq);
      const nextSeq = box.activity.length > 0 ? box.activity[box.activity.length - 1]!.seq : afterSeq;
      return new Response(JSON.stringify({
        events,
        nextSeq,
        hasMore: false,
        totalCount: box.activity.length,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync' && method === 'POST') {
      await onActivityPostHook?.(sub);
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        events?: Array<{
          key: string;
          at: number;
          kind: string;
          projectId: string | null;
          projectName: string | null;
          taskId: string | null;
          agent: string | null;
          model: string | null;
          undoneAt: number | null;
          data: Record<string, unknown>;
        }>;
      };
      const incoming = body.events ?? [];
      for (const ev of incoming) {
        const nextSeq = (box.activity[box.activity.length - 1]?.seq ?? 0) + 1;
        const existingIdx = box.activity.findIndex(item => item.key === ev.key);
        const stored = {
          ...ev,
          seq: nextSeq,
          sourceDevice: 'ThisMac',
          updatedAt: new Date().toISOString(),
        };
        if (existingIdx >= 0) box.activity[existingIdx] = stored;
        else box.activity.push(stored);
      }
      const latestSeq = box.activity[box.activity.length - 1]?.seq ?? 0;
      return new Response(JSON.stringify({ accepted: incoming.length, latestSeq }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ error: `unexpected ${method} ${url}` }), { status: 404, headers: { 'content-type': 'application/json' } });
  };

  const dataDir = path.join(dir, 'host');
  const memDir = path.join(dataDir, 'memory');
  const skillsDir = path.join(dataDir, 'skills');
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  const runtime = await createRuntime(dataDir);
  const memory = new Memory({ user: memDir });
  const skillsLib = new SkillLibrary({ builtin: path.join(dataDir, 'builtin'), user: skillsDir });
  const connect = new ConnectService({
    dataDir,
    version: '0.16.0',
    label: 'Host-P23',
    getLocalOrigin: () => 'http://127.0.0.1:7730',
    config: {
      enabled: true,
      relayUrl,
      clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
      clerkFrontendApiUrl: '',
      clerkJwtTemplate: 'papilot-relay',
      clerkOAuthClientId: '',
      hostedAppUrl: '',
    },
    store: runtime.store,
    getMemory: () => memory,
    skillLibrary: skillsLib,
    fetcher: mockFetch,
  });
  const app = await buildApp({
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    serialGit: gitQueue(),
    dist: path.join(dataDir, 'dist'),
    version: '0.16.0',
    connect,
    csrf,
    listener: { kind: 'local', port: 7730, publicOrigin: '', owner: '' },
  });
  connect.bindSettingsSources({ store: runtime.store, getMemory: () => memory, skillLibrary: skillsLib });

  const memFile = path.join(memDir, 'memory.md');
  const syncAny = connect.sync as unknown as { applyLocalMemory: (t: string, e?: string) => string };
  const origApplyMem = syncAny.applyLocalMemory.bind(connect.sync);

  try {
    // --- 5. P2 #5: Overlapping switches keep mutations blocked until ALL active switches release AND supersede older switch ---
    const { switchId: switchX, signal: signalX } = beginConnectSwitch();
    const tokenX = setSwitchingMutationsBlocked('Switching to X…');
    const { switchId: switchY } = beginConnectSwitch();
    const tokenY = setSwitchingMutationsBlocked('Switching to Y…');
    assert.equal(signalX.aborted, true, 'P2 #5: Starting switch Y must abort superseded switch X signal');
    assert.equal(isCurrentConnectSwitch(switchX), false, 'P2 #5: Older switch X must be superseded by newer switch Y');
    assert.equal(isCurrentConnectSwitch(switchY), true);
    // Reverse completion order: Y fails and releases tokenY while X is still pending!
    setSwitchingMutationsBlocked('', tokenY);
    await assert.rejects(
      () => requestApi('/settings', 'tok', { foo: 1 }),
      /Switching to X/,
      'P2 #5: Releasing Y must keep mutations blocked while X is still pending',
    );
    setSwitchingMutationsBlocked('', tokenX);

    // --- 6. P2 #6: Same-tab pending-cleanup subscription notifies immediately on save and clear ---
    const memStorage = new Map<string, string>();
    const prevStorage = (globalThis as { localStorage?: unknown }).localStorage;
    const prevWindow = (globalThis as { window?: unknown }).window;
    const listeners = new Map<string, Set<() => void>>();
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => memStorage.get(k) ?? null,
      setItem: (k: string, v: string) => { memStorage.set(k, v); },
      removeItem: (k: string) => { memStorage.delete(k); },
      clear: () => { memStorage.clear(); },
      get length() { return memStorage.size; },
      key: (i: number) => [...memStorage.keys()][i] ?? null,
    };
    (globalThis as { window?: unknown }).window = {
      addEventListener: (ev: string, fn: () => void) => {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev)!.add(fn);
      },
      removeEventListener: (ev: string, fn: () => void) => { listeners.get(ev)?.delete(fn); },
      dispatchEvent: (ev: Event) => {
        for (const fn of listeners.get(ev.type) ?? []) fn();
        return true;
      },
    };
    try {
      const seen: Array<string | null> = [];
      const unsub = onPendingConnectCleanupChange(() => {
        seen.push(readPendingConnectCleanup()?.message ?? null);
      });
      savePendingConnectCleanup({
        reason: 'signout',
        accountId: 'user_A',
        environmentId: 'env-1',
        steps: { authSignedOut: true },
        message: 'Unlink failed',
      });
      clearPendingConnectCleanup();
      unsub();
      assert.deepEqual(seen, ['Unlink failed', null], 'P2 #6: Pending cleanup change notifications must fire on save and clear');
    } finally {
      (globalThis as { localStorage?: unknown }).localStorage = prevStorage;
      (globalThis as { window?: unknown }).window = prevWindow;
    }

    // --- 7. P2 #7: Project rename during first activity upload emits activity-change AND prevents stale acknowledgment ---
    connect.clearConfirmedBrowserAccount();
    connect.sync.resetSyncCursor();
    const tok7 = makeJwt('user_p23_7');
    const c7 = getCloud('user_p23_7');
    const projPath7 = path.join(dir, 'paper-rename-p23');
    fs.mkdirSync(projPath7, { recursive: true });
    const projId7 = 'proj-rename-p23';
    runtime.store.saveProject({
      id: projId7,
      name: 'Old First',
      path: projPath7,
      createdAt: Date.now(),
    });
    const evKey7 = 'turn:rename-first-upload';
    runtime.store.recordActivity({
      key: evKey7,
      at: Date.now(),
      kind: 'agent_turn',
      projectId: projId7,
      taskId: 'task-7',
      agent: 'codex',
      model: 'gpt-5',
      data: { role: 'edit', status: 'done' },
    });
    let activityChanges7 = 0;
    const onActChange7 = () => { activityChanges7 += 1; };
    runtime.store.on('activity-change', onActChange7);
    let renamedDuringFirstUpload = false;
    onActivityPostHook = (sub) => {
      if (sub === 'user_p23_7' && !renamedDuringFirstUpload) {
        renamedDuringFirstUpload = true;
        runtime.store.saveProject({
          id: projId7,
          name: 'New First',
          path: projPath7,
          createdAt: Date.now(),
        });
      }
    };
    try {
      const act7 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7730', 'x-papilot-token': csrf },
        payload: { clerkToken: tok7, expectedUserId: 'user_p23_7', mode: 'auto', strategy: 'merge', activate: true },
      });
      assert.equal(act7.statusCode, 200, act7.body);
      assert.equal(renamedDuringFirstUpload, true);
      assert.equal(activityChanges7, 1, 'P2 #7: Project rename during first upload must emit activity-change even with empty ledger');
      assert.equal(c7.activity.find(e => e.key === evKey7)?.projectName, 'Old First');
    } finally {
      onActivityPostHook = null;
      runtime.store.off('activity-change', onActChange7);
    }
    const push7 = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7730', 'x-papilot-token': csrf },
      payload: { clerkToken: tok7, expectedUserId: 'user_p23_7', mode: 'push' },
    });
    assert.equal(push7.statusCode, 200, push7.body);
    assert.equal(push7.json().action, 'pushed', 'P2 #7: Follow-up push must upload renamed projectName because stale acknowledgment was skipped');
    assert.equal(c7.activity.find(e => e.key === evKey7)?.projectName, 'New First');
  } finally {
    setSwitchingMutationsBlocked('');
    onPostHook = null;
    onActivityPostHook = null;
    await connect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 24 regressions: failed second POST peer adoption, simultaneous-edit shared provenance, Attempt 2 intervening replacement, re-enabled memory dedup, and superseded switch Set-Cookie guard', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-p24-'));
  const relayUrl = 'https://relay.pass24.local';
  const csrf = 'csrf-p24';
  const makeJwt = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')}.${Buffer.from(
      JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 }),
    ).toString('base64url')}.sig`;
  const decodeSub = (auth: string | null) => {
    if (!auth?.startsWith('Bearer ')) return 'unknown';
    try {
      return (JSON.parse(Buffer.from(auth.slice(7).split('.')[1]!, 'base64url').toString('utf8')) as { sub?: string }).sub ?? 'unknown';
    } catch { return 'unknown'; }
  };

  interface CloudBox {
    version: number;
    clearGeneration: number;
    payload: Record<string, unknown> | null;
  }
  const clouds = new Map<string, CloudBox>();
  const getCloud = (sub: string): CloudBox => {
    let box = clouds.get(sub);
    if (!box) {
      box = { version: 0, clearGeneration: 0, payload: null };
      clouds.set(sub, box);
    }
    return box;
  };
  let onPostHook: ((sub: string, body: { expectedVersion: number; payload: Record<string, unknown> }) => '500' | 'lose-after-commit' | void) | null = null;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const sub = decodeSub(headers.get('authorization'));
    const box = getCloud(sub);
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'GET') {
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        payload: box.payload,
        updatedAt: box.version > 0 ? new Date().toISOString() : null,
        updatedByDevice: box.version > 0 ? 'Peer' : null,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { expectedVersion: number; payload: Record<string, unknown> };
      const hookResult = onPostHook?.(sub, body);
      if (hookResult === '500') {
        return new Response(JSON.stringify({ error: 'temporary relay outage' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (body.expectedVersion !== box.version) {
        return new Response(JSON.stringify({
          error: 'version conflict',
          version: box.version,
          clearGeneration: box.clearGeneration,
          payload: box.payload,
          updatedAt: new Date().toISOString(),
          updatedByDevice: 'Peer',
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      box.version += 1;
      box.payload = body.payload;
      if (hookResult === 'lose-after-commit') {
        throw new Error('simulated connection reset after relay commit');
      }
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        updatedAt: new Date().toISOString(),
        updatedByDevice: 'ThisMac',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync') {
      return new Response(JSON.stringify(
        method === 'GET' ? { events: [], nextSeq: 0, hasMore: false, totalCount: 0 } : { accepted: 0, latestSeq: 0 },
      ), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: `unexpected ${method} ${url}` }), { status: 404, headers: { 'content-type': 'application/json' } });
  };

  const dataDir = path.join(dir, 'host');
  const memDir = path.join(dataDir, 'memory');
  const skillsDir = path.join(dataDir, 'skills');
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  const runtime = await createRuntime(dataDir);
  const memory = new Memory({ user: memDir });
  const skillsLib = new SkillLibrary({ builtin: path.join(dataDir, 'builtin'), user: skillsDir });
  const connect = new ConnectService({
    dataDir,
    version: '0.16.0',
    label: 'Host-P24',
    getLocalOrigin: () => 'http://127.0.0.1:7731',
    config: {
      enabled: true,
      relayUrl,
      clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
      clerkFrontendApiUrl: '',
      clerkJwtTemplate: 'papilot-relay',
      clerkOAuthClientId: '',
      hostedAppUrl: '',
    },
    store: runtime.store,
    getMemory: () => memory,
    skillLibrary: skillsLib,
    fetcher: mockFetch,
  });
  const app = await buildApp({
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    serialGit: gitQueue(),
    dist: path.join(dataDir, 'dist'),
    version: '0.16.0',
    connect,
    csrf,
    listener: { kind: 'local', port: 7731, publicOrigin: '', owner: '' },
  });
  connect.bindSettingsSources({ store: runtime.store, getMemory: () => memory, skillLibrary: skillsLib });

  const memFile = path.join(memDir, 'memory.md');

  try {
    // --- 4. P2 #4: Re-enabling memory sync must NOT duplicate already incorporated blocks in either direction ---
    // Direction A: remote appended PEER (`OLD\n\nPEER`) while local stayed `OLD`
    connect.clearConfirmedBrowserAccount();
    connect.sync.resetSyncCursor();
    const tok4a = makeJwt('user_p24_4a');
    const c4a = getCloud('user_p24_4a');
    fs.writeFileSync(memFile, 'OLD', 'utf8');
    await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7731', 'x-papilot-token': csrf },
      payload: { clerkToken: tok4a, expectedUserId: 'user_p24_4a', mode: 'auto', strategy: 'merge', activate: true },
    });
    connect.sync.updateConfig({ scopes: { memory: false } });
    c4a.version += 1;
    c4a.payload = { ...(c4a.payload ?? {}), memory: 'OLD\n\nPEER' };
    connect.sync.updateConfig({ scopes: { memory: true } });
    const reenable4a = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7731', 'x-papilot-token': csrf },
      payload: { clerkToken: tok4a, expectedUserId: 'user_p24_4a', mode: 'auto' },
    });
    assert.equal(reenable4a.statusCode, 200, reenable4a.body);
    assert.equal(fs.readFileSync(memFile, 'utf8'), 'OLD\n\nPEER', 'P2 #4a: Re-enabling memory must NOT duplicate OLD on disk');
    assert.equal((c4a.payload as { memory?: string }).memory, 'OLD\n\nPEER', 'P2 #4a: Cloud must stay OLD\\n\\nPEER without duplicating OLD');

    // Direction B: local appended MINE (`OLD\n\nMINE`) while cloud stayed `OLD`
    connect.clearConfirmedBrowserAccount();
    connect.sync.resetSyncCursor();
    const tok4b = makeJwt('user_p24_4b');
    const c4b = getCloud('user_p24_4b');
    fs.writeFileSync(memFile, 'OLD', 'utf8');
    await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7731', 'x-papilot-token': csrf },
      payload: { clerkToken: tok4b, expectedUserId: 'user_p24_4b', mode: 'auto', strategy: 'merge', activate: true },
    });
    connect.sync.updateConfig({ scopes: { memory: false } });
    fs.writeFileSync(memFile, 'OLD\n\nMINE', 'utf8');
    connect.sync.updateConfig({ scopes: { memory: true } });
    const reenable4b = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7731', 'x-papilot-token': csrf },
      payload: { clerkToken: tok4b, expectedUserId: 'user_p24_4b', mode: 'auto' },
    });
    assert.equal(reenable4b.statusCode, 200, reenable4b.body);
    assert.equal(fs.readFileSync(memFile, 'utf8'), 'OLD\n\nMINE', 'P2 #4b: Re-enabling memory must NOT duplicate OLD on disk');
    assert.equal((c4b.payload as { memory?: string }).memory, 'OLD\n\nMINE', 'P2 #4b: Cloud must become OLD\\n\\nMINE without duplicating OLD');

    // --- 5. P2 #5: Superseded server /api/connect/remote/switch MUST NOT emit Set-Cookie (both when Y succeeds and when Y fails) ---
    connect.clearConfirmedBrowserAccount();
    connect.sync.resetSyncCursor();
    const tok5 = makeJwt('user_p24_5');
    const proxyAny = connect.remoteProxy as unknown as {
      connect: (envId: string, token: string) => Promise<{ environmentId: string; label: string; tunnelUrl: string }>;
    };
    const origProxyConnect = proxyAny.connect.bind(connect.remoteProxy);
    let releaseX!: () => void;
    let xEntered!: () => void;
    let xEnteredPromise = new Promise<void>(resolve => { xEntered = resolve; });
    let xGate = new Promise<void>(resolve => { releaseX = resolve; });
    let failY = false;
    proxyAny.connect = async (envId: string) => {
      if (envId === 'env-X') {
        xEntered();
        await xGate;
        return { environmentId: 'env-X', label: 'Computer X', tunnelUrl: 'https://relay-x.papilot.app' };
      }
      if (envId === 'env-Y') {
        if (failY) throw Object.assign(new Error('Computer Y offline'), { statusCode: 502 });
        return { environmentId: 'env-Y', label: 'Computer Y', tunnelUrl: 'https://relay-y.papilot.app' };
      }
      throw new Error(`unexpected env ${envId}`);
    };
    try {
      // Sub-case 5a: Y succeeds before slow X finishes -> Y sets cookie Y, X returns 409 with NO Set-Cookie!
      const reqX = app.inject({
        method: 'POST',
        url: '/api/connect/remote/switch',
        headers: { host: '127.0.0.1:7731', 'x-papilot-token': csrf },
        payload: { environmentId: 'env-X', clerkToken: tok5, expectedUserId: 'user_p24_5' },
      });
      await xEnteredPromise;
      const resY = await app.inject({
        method: 'POST',
        url: '/api/connect/remote/switch',
        headers: { host: '127.0.0.1:7731', 'x-papilot-token': csrf },
        payload: { environmentId: 'env-Y', clerkToken: tok5, expectedUserId: 'user_p24_5' },
      });
      assert.equal(resY.statusCode, 200, resY.body);
      assert.ok(String(resY.headers['set-cookie'] ?? '').includes('papilot_env=env-Y'));
      releaseX();
      const resX = await reqX;
      assert.equal(resX.statusCode, 409, 'P2 #5a: Superseded switch X must return 409');
      assert.equal(resX.headers['set-cookie'], undefined, 'P2 #5a: Superseded switch X MUST NOT emit Set-Cookie');

      // Sub-case 5b: Y FAILS before slow X finishes -> X STILL returns 409 with NO Set-Cookie!
      failY = true;
      xEnteredPromise = new Promise<void>(resolve => { xEntered = resolve; });
      xGate = new Promise<void>(resolve => { releaseX = resolve; });
      const reqX2 = app.inject({
        method: 'POST',
        url: '/api/connect/remote/switch',
        headers: { host: '127.0.0.1:7731', 'x-papilot-token': csrf },
        payload: { environmentId: 'env-X', clerkToken: tok5, expectedUserId: 'user_p24_5' },
      });
      await xEnteredPromise;
      const resY2 = await app.inject({
        method: 'POST',
        url: '/api/connect/remote/switch',
        headers: { host: '127.0.0.1:7731', 'x-papilot-token': csrf },
        payload: { environmentId: 'env-Y', clerkToken: tok5, expectedUserId: 'user_p24_5' },
      });
      assert.equal(resY2.statusCode, 502);
      releaseX();
      const resX2 = await reqX2;
      assert.equal(resX2.statusCode, 409, 'P2 #5b: Superseded switch X must STILL return 409 even when Y failed');
      assert.equal(resX2.headers['set-cookie'], undefined, 'P2 #5b: Superseded switch X MUST NOT emit Set-Cookie after failed Y');
    } finally {
      proxyAny.connect = origProxyConnect;
    }
  } finally {
    onPostHook = null;
    await connect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 25 regressions: intentional restoration after lost clear, recovery POST peer preservation, clear-generation checkpoint discard, lost combined-target dedup, re-enable 409 shared replacement, disabled-scope baseline merge, and early switch-generation supersession', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-p25-'));
  const relayUrl = 'https://relay.pass25.local';
  const csrf = 'csrf-p25';
  const makeJwt = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')}.${Buffer.from(
      JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 }),
    ).toString('base64url')}.sig`;
  const decodeSub = (auth: string | null) => {
    if (!auth?.startsWith('Bearer ')) return 'unknown';
    try {
      return (JSON.parse(Buffer.from(auth.slice(7).split('.')[1]!, 'base64url').toString('utf8')) as { sub?: string }).sub ?? 'unknown';
    } catch { return 'unknown'; }
  };

  interface CloudBox {
    version: number;
    clearGeneration: number;
    payload: Record<string, unknown> | null;
  }
  const clouds = new Map<string, CloudBox>();
  const getCloud = (sub: string): CloudBox => {
    let box = clouds.get(sub);
    if (!box) {
      box = { version: 0, clearGeneration: 0, payload: null };
      clouds.set(sub, box);
    }
    return box;
  };
  let onPostHook: ((sub: string, body: { expectedVersion: number; payload: Record<string, unknown> }) => '500' | 'lose-after-commit' | void) | null = null;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const sub = decodeSub(headers.get('authorization'));
    const box = getCloud(sub);
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'GET') {
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        payload: box.payload,
        updatedAt: box.version > 0 ? new Date().toISOString() : null,
        updatedByDevice: box.version > 0 ? 'Peer' : null,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { expectedVersion: number; payload: Record<string, unknown> };
      const hookResult = onPostHook?.(sub, body);
      if (hookResult === '500') {
        return new Response(JSON.stringify({ error: 'temporary relay outage' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (body.expectedVersion !== box.version) {
        return new Response(JSON.stringify({
          error: 'version conflict',
          version: box.version,
          clearGeneration: box.clearGeneration,
          payload: box.payload,
          updatedAt: new Date().toISOString(),
          updatedByDevice: 'Peer',
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      box.version += 1;
      box.payload = body.payload;
      if (hookResult === 'lose-after-commit') {
        throw new Error('simulated connection reset after relay commit');
      }
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        updatedAt: new Date().toISOString(),
        updatedByDevice: 'ThisMac',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync') {
      return new Response(JSON.stringify(
        method === 'GET' ? { events: [], nextSeq: 0, hasMore: false, totalCount: 0 } : { accepted: 0, latestSeq: 0 },
      ), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: `unexpected ${method} ${url}` }), { status: 404, headers: { 'content-type': 'application/json' } });
  };

  const dataDir = path.join(dir, 'host');
  const memDir = path.join(dataDir, 'memory');
  const skillsDir = path.join(dataDir, 'skills');
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  const runtime = await createRuntime(dataDir);
  const memory = new Memory({ user: memDir });
  const skillsLib = new SkillLibrary({ builtin: path.join(dataDir, 'builtin'), user: skillsDir });
  const connect = new ConnectService({
    dataDir,
    version: '0.16.0',
    label: 'Host-P25',
    getLocalOrigin: () => 'http://127.0.0.1:7732',
    config: {
      enabled: true,
      relayUrl,
      clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
      clerkFrontendApiUrl: '',
      clerkJwtTemplate: 'papilot-relay',
      clerkOAuthClientId: '',
      hostedAppUrl: '',
    },
    store: runtime.store,
    getMemory: () => memory,
    skillLibrary: skillsLib,
    fetcher: mockFetch,
  });
  const app = await buildApp({
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    serialGit: gitQueue(),
    dist: path.join(dataDir, 'dist'),
    version: '0.16.0',
    connect,
    csrf,
    listener: { kind: 'local', port: 7732, publicOrigin: '', owner: '' },
  });
  connect.bindSettingsSources({ store: runtime.store, getMemory: () => memory, skillLibrary: skillsLib });

  const memFile = path.join(memDir, 'memory.md');

  try {
    // --- 6. P2 #3: Re-enabling after both devices appended to shared OLD must NOT duplicate OLD ---
    connect.clearConfirmedBrowserAccount();
    connect.sync.resetSyncCursor();
    const tok6 = makeJwt('user_p25_6');
    const c6 = getCloud('user_p25_6');
    fs.writeFileSync(memFile, 'OLD', 'utf8');
    await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7732', 'x-papilot-token': csrf },
      payload: { clerkToken: tok6, expectedUserId: 'user_p25_6', mode: 'auto', strategy: 'merge', activate: true },
    });
    connect.sync.updateConfig({ scopes: { memory: false } });
    fs.writeFileSync(memFile, 'OLD\n\nMINE', 'utf8');
    c6.version += 1;
    c6.payload = { ...(c6.payload ?? {}), memory: 'OLD\n\nPEER' };
    connect.sync.updateConfig({ scopes: { memory: true } });
    const res6 = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7732', 'x-papilot-token': csrf },
      payload: { clerkToken: tok6, expectedUserId: 'user_p25_6', mode: 'auto' },
    });
    assert.equal(res6.statusCode, 200, res6.body);
    assert.equal(fs.readFileSync(memFile, 'utf8'), 'OLD\n\nMINE\n\nPEER', 'P2 #3: Re-enable after dual appends must preserve single OLD');
    assert.equal((c6.payload as { memory?: string }).memory, 'OLD\n\nMINE\n\nPEER');

    // --- 7. P2 #4: Switch generation allocated before validation/sign-out token await, and superseded errors normalize to 409 ---
    connect.clearConfirmedBrowserAccount();
    connect.sync.resetSyncCursor();
    const tok7 = makeJwt('user_p25_7');
    const proxyAny = connect.remoteProxy as unknown as {
      connect: (envId: string, token: string) => Promise<{ environmentId: string; label: string; tunnelUrl: string }>;
    };
    const origProxyConnect = proxyAny.connect.bind(connect.remoteProxy);
    let releaseX!: () => void;
    let xEntered!: () => void;
    let xEnteredPromise = new Promise<void>(resolve => { xEntered = resolve; });
    let xGate = new Promise<void>(resolve => { releaseX = resolve; });
    let failX = false;
    proxyAny.connect = async (envId: string) => {
      if (envId === 'env-X') {
        xEntered();
        await xGate;
        if (failX) throw Object.assign(new Error('Computer X offline'), { statusCode: 502 });
        return { environmentId: 'env-X', label: 'Computer X', tunnelUrl: 'https://relay-x.papilot.app' };
      }
      return { environmentId: envId, label: envId, tunnelUrl: `https://relay-${envId}.papilot.app` };
    };
    try {
      // 7a: Newer switch Y fails synchronous account validation (409 mismatch) -> X MUST return 409 with NO Set-Cookie!
      const reqX1 = app.inject({
        method: 'POST',
        url: '/api/connect/remote/switch',
        headers: { host: '127.0.0.1:7732', 'x-papilot-token': csrf },
        payload: { environmentId: 'env-X', clerkToken: tok7, expectedUserId: 'user_p25_7' },
      });
      await xEnteredPromise;
      const resYBadAuth = await app.inject({
        method: 'POST',
        url: '/api/connect/remote/switch',
        headers: { host: '127.0.0.1:7732', 'x-papilot-token': csrf },
        payload: { environmentId: 'env-Y', clerkToken: tok7, expectedUserId: 'user_OTHER' },
      });
      assert.equal(resYBadAuth.statusCode, 409);
      releaseX();
      const resX1 = await reqX1;
      assert.equal(resX1.statusCode, 409, 'P2 #4a: Sync-failing Y must still supersede X');
      assert.equal(resX1.headers['set-cookie'], undefined, 'P2 #4a: Superseded X MUST NOT emit Set-Cookie');

      // 7b: Superseded X throws 502 -> normalized to 409 { superseded: true } with NO Set-Cookie!
      failX = true;
      xEnteredPromise = new Promise<void>(resolve => { xEntered = resolve; });
      xGate = new Promise<void>(resolve => { releaseX = resolve; });
      const reqX2 = app.inject({
        method: 'POST',
        url: '/api/connect/remote/switch',
        headers: { host: '127.0.0.1:7732', 'x-papilot-token': csrf },
        payload: { environmentId: 'env-X', clerkToken: tok7, expectedUserId: 'user_p25_7' },
      });
      await xEnteredPromise;
      const resY2 = await app.inject({
        method: 'POST',
        url: '/api/connect/remote/switch',
        headers: { host: '127.0.0.1:7732', 'x-papilot-token': csrf },
        payload: { environmentId: 'env-Y', clerkToken: tok7, expectedUserId: 'user_p25_7' },
      });
      assert.equal(resY2.statusCode, 200);
      releaseX();
      const resX2 = await reqX2;
      assert.equal(resX2.statusCode, 409, 'P2 #4b: Superseded X error must normalize to 409 (not 502)');
      assert.equal(resX2.json().superseded, true);
      assert.equal(resX2.headers['set-cookie'], undefined);
    } finally {
      proxyAny.connect = origProxyConnect;
    }
  } finally {
    onPostHook = null;
    await connect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 26 regressions: ordinary push failure non-resurrection, failed re-enable empty-local adoption, recovery 409 peer preservation, unrelated 409 re-enable merge, whole-value re-enable containment, and same-gen checkpoint retention across cursor reset', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-p26-'));
  const relayUrl = 'https://relay.pass26.local';
  const csrf = 'csrf-p26';
  const makeJwt = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')}.${Buffer.from(
      JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 }),
    ).toString('base64url')}.sig`;
  const decodeSub = (auth: string | null) => {
    if (!auth?.startsWith('Bearer ')) return 'unknown';
    try {
      return (JSON.parse(Buffer.from(auth.slice(7).split('.')[1]!, 'base64url').toString('utf8')) as { sub?: string }).sub ?? 'unknown';
    } catch { return 'unknown'; }
  };

  interface CloudBox {
    version: number;
    clearGeneration: number;
    payload: Record<string, unknown> | null;
  }
  const clouds = new Map<string, CloudBox>();
  const getCloud = (sub: string): CloudBox => {
    let box = clouds.get(sub);
    if (!box) {
      box = { version: 0, clearGeneration: 0, payload: null };
      clouds.set(sub, box);
    }
    return box;
  };
  let onPostHook: ((sub: string, body: { expectedVersion: number; payload: Record<string, unknown> }) => '500' | 'lose-after-commit' | void) | null = null;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const sub = decodeSub(headers.get('authorization'));
    const box = getCloud(sub);
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'GET') {
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        payload: box.payload,
        updatedAt: box.version > 0 ? new Date().toISOString() : null,
        updatedByDevice: box.version > 0 ? 'Peer' : null,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { expectedVersion: number; payload: Record<string, unknown> };
      const hookResult = onPostHook?.(sub, body);
      if (hookResult === '500') {
        return new Response(JSON.stringify({ error: 'temporary relay outage' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (body.expectedVersion !== box.version) {
        return new Response(JSON.stringify({
          error: 'version conflict',
          version: box.version,
          clearGeneration: box.clearGeneration,
          payload: box.payload,
          updatedAt: new Date().toISOString(),
          updatedByDevice: 'Peer',
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      box.version += 1;
      box.payload = body.payload;
      if (hookResult === 'lose-after-commit') {
        throw new Error('simulated connection reset after relay commit');
      }
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        updatedAt: new Date().toISOString(),
        updatedByDevice: 'ThisMac',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync') {
      return new Response(JSON.stringify(
        method === 'GET' ? { events: [], nextSeq: 0, hasMore: false, totalCount: 0 } : { accepted: 0, latestSeq: 0 },
      ), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: `unexpected ${method} ${url}` }), { status: 404, headers: { 'content-type': 'application/json' } });
  };

  const dataDir = path.join(dir, 'host');
  const memDir = path.join(dataDir, 'memory');
  const skillsDir = path.join(dataDir, 'skills');
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  const runtime = await createRuntime(dataDir);
  const memory = new Memory({ user: memDir });
  const skillsLib = new SkillLibrary({ builtin: path.join(dataDir, 'builtin'), user: skillsDir });
  const connect = new ConnectService({
    dataDir,
    version: '0.16.0',
    label: 'Host-P26',
    getLocalOrigin: () => 'http://127.0.0.1:7733',
    config: {
      enabled: true,
      relayUrl,
      clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
      clerkFrontendApiUrl: '',
      clerkJwtTemplate: 'papilot-relay',
      clerkOAuthClientId: '',
      hostedAppUrl: '',
    },
    store: runtime.store,
    getMemory: () => memory,
    skillLibrary: skillsLib,
    fetcher: mockFetch,
  });
  const app = await buildApp({
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    serialGit: gitQueue(),
    dist: path.join(dataDir, 'dist'),
    version: '0.16.0',
    connect,
    csrf,
    listener: { kind: 'local', port: 7733, publicOrigin: '', owner: '' },
  });
  connect.bindSettingsSources({ store: runtime.store, getMemory: () => memory, skillLibrary: skillsLib });

  const memFile = path.join(memDir, 'memory.md');

  try {
    // --- 1. P1 #1: Failed ordinary push after replace or clear must NOT resurrect synced OLD ---
    for (const [label, nextMem] of [['replace', 'MINE'], ['clear', '']] as const) {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = `user_p26_1_${label}`;
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, 'OLD', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7733', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      fs.writeFileSync(memFile, nextMem, 'utf8');
      onPostHook = (s) => (s === sub ? '500' : undefined);
      try {
        const fail1 = await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7733', 'x-papilot-token': csrf },
          payload: { clerkToken: tok, expectedUserId: sub, mode: 'push' },
        });
        assert.equal(fail1.statusCode, 502);
      } finally {
        onPostHook = null;
      }
      const retry1 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7733', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'push' },
      });
      assert.equal(retry1.statusCode, 200, retry1.body);
      assert.equal(fs.readFileSync(memFile, 'utf8'), nextMem, `P1 #1 (${label}): Disk must stay ${JSON.stringify(nextMem)}`);
      assert.equal((box.payload as { memory?: string }).memory, nextMem, `P1 #1 (${label}): Cloud must NOT resurrect OLD`);
    }

    // --- 2. P1 #2: Failed/lost re-enable retry with pre-existing empty local memory must NOT erase cloud memory ---
    for (const failMode of ['500', 'lose-after-commit'] as const) {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = `user_p26_2_${failMode}`;
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, 'OLD', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7733', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      connect.sync.updateConfig({ scopes: { memory: false } });
      fs.writeFileSync(memFile, '', 'utf8');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: 'OLD\n\nPEER' };
      connect.sync.updateConfig({ scopes: { memory: true } });
      let count = 0;
      onPostHook = (s) => {
        if (s !== sub) return;
        count += 1;
        if (count === 1) {
          box.version += 1;
          box.payload = { ...(box.payload ?? {}), preferences: { client: { 'papilot:language': 'fr' }, server: {} }, memory: 'OLD\n\nPEER' };
        } else if (count === 2) {
          return failMode;
        }
      };
      try {
        const failed = await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7733', 'x-papilot-token': csrf },
          payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', clientSettings: { 'papilot:theme': 'dark' } },
        });
        assert.notEqual(failed.statusCode, 200);
      } finally {
        onPostHook = null;
      }
      const retry2 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7733', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', clientSettings: { 'papilot:theme': 'dark' } },
      });
      assert.equal(retry2.statusCode, 200, retry2.body);
      assert.equal(fs.readFileSync(memFile, 'utf8'), 'OLD\n\nPEER', `P1 #2 (${failMode}): Disk must adopt OLD\\n\\nPEER`);
      assert.equal((box.payload as { memory?: string }).memory, 'OLD\n\nPEER', `P1 #2 (${failMode}): Cloud must NOT be wiped empty`);
    }

    // --- 4. P1 #4: Preference-only 409 during re-enable must preserve non-destructive merge (not wipe local OLD) ---
    for (const [label, peerMem, expectedFinal] of [
      ['replaced', 'PEER', 'PEER\n\nOLD'],
      ['empty', '', 'OLD'],
    ] as const) {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = `user_p26_4_${label}`;
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, 'OLD', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7733', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      connect.sync.updateConfig({ scopes: { memory: false } });
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: peerMem };
      connect.sync.updateConfig({ scopes: { memory: true } });
      let fired = false;
      onPostHook = (s) => {
        if (s === sub && !fired) {
          fired = true;
          box.version += 1;
          box.payload = { ...(box.payload ?? {}), preferences: { client: { 'papilot:language': 'de' }, server: {} }, memory: peerMem };
        }
      };
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7733', 'x-papilot-token': csrf },
          payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
        });
        assert.equal(res.statusCode, 200, res.body);
        assert.equal(fired, true);
      } finally {
        onPostHook = null;
      }
      assert.equal(fs.readFileSync(memFile, 'utf8'), expectedFinal, `P1 #4 (${label}): Disk must preserve non-destructive merge`);
      assert.equal((box.payload as { memory?: string }).memory, expectedFinal, `P1 #4 (${label}): Cloud must keep ${JSON.stringify(expectedFinal)}`);
    }

    // --- 5. P2 #5: Re-enable with local `OLD\n\nMINE` and cloud `OLD\n\nMINE\n\nPEER` must NOT duplicate MINE ---
    connect.clearConfirmedBrowserAccount();
    connect.sync.resetSyncCursor();
    const tok5 = makeJwt('user_p26_5');
    const c5 = getCloud('user_p26_5');
    fs.writeFileSync(memFile, 'OLD', 'utf8');
    await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7733', 'x-papilot-token': csrf },
      payload: { clerkToken: tok5, expectedUserId: 'user_p26_5', mode: 'auto', strategy: 'merge', activate: true },
    });
    connect.sync.updateConfig({ scopes: { memory: false } });
    fs.writeFileSync(memFile, 'OLD\n\nMINE', 'utf8');
    c5.version += 1;
    c5.payload = { ...(c5.payload ?? {}), memory: 'OLD\n\nMINE\n\nPEER' };
    connect.sync.updateConfig({ scopes: { memory: true } });
    const res5 = await app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7733', 'x-papilot-token': csrf },
      payload: { clerkToken: tok5, expectedUserId: 'user_p26_5', mode: 'auto' },
    });
    assert.equal(res5.statusCode, 200, res5.body);
    assert.equal(fs.readFileSync(memFile, 'utf8'), 'OLD\n\nMINE\n\nPEER', 'P2 #5: Whole-value containment must prevent duplicating MINE on disk');
    assert.equal((c5.payload as { memory?: string }).memory, 'OLD\n\nMINE\n\nPEER');
  } finally {
    onPostHook = null;
    await connect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 27 regressions: pre-recovery replacement 409 peer preservation, retry-discovered peer preservation during Attempt 2, preference-only re-enable 409 consistency, concurrent clear/replace on OLD|PEER, quick-note refresh & stale-editor 3-way merge, intervening whole-value containment, and re-enable retry specific shared block', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-p27-'));
  const relayUrl = 'https://relay.pass27.local';
  const csrf = 'csrf-p27';
  const makeJwt = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')}.${Buffer.from(
      JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 }),
    ).toString('base64url')}.sig`;
  const decodeSub = (auth: string | null) => {
    if (!auth?.startsWith('Bearer ')) return 'unknown';
    try {
      return (JSON.parse(Buffer.from(auth.slice(7).split('.')[1]!, 'base64url').toString('utf8')) as { sub?: string }).sub ?? 'unknown';
    } catch { return 'unknown'; }
  };

  interface CloudBox {
    version: number;
    clearGeneration: number;
    payload: Record<string, unknown> | null;
  }
  const clouds = new Map<string, CloudBox>();
  const getCloud = (sub: string): CloudBox => {
    let box = clouds.get(sub);
    if (!box) {
      box = { version: 0, clearGeneration: 0, payload: null };
      clouds.set(sub, box);
    }
    return box;
  };
  let onPostHook: ((sub: string, body: { expectedVersion: number; payload: Record<string, unknown> }) => '500' | 'lose-after-commit' | void) | null = null;
  let afterPostCommitHook: ((sub: string, body: { expectedVersion: number; payload: Record<string, unknown> }) => void) | null = null;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const sub = decodeSub(headers.get('authorization'));
    const box = getCloud(sub);
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'GET') {
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        payload: box.payload,
        updatedAt: box.version > 0 ? new Date().toISOString() : null,
        updatedByDevice: box.version > 0 ? 'Peer' : null,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { expectedVersion: number; payload: Record<string, unknown> };
      const hookResult = onPostHook?.(sub, body);
      if (hookResult === '500') {
        return new Response(JSON.stringify({ error: 'temporary relay outage' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (body.expectedVersion !== box.version) {
        return new Response(JSON.stringify({
          error: 'version conflict',
          version: box.version,
          clearGeneration: box.clearGeneration,
          payload: box.payload,
          updatedAt: new Date().toISOString(),
          updatedByDevice: 'Peer',
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      box.version += 1;
      box.payload = body.payload;
      afterPostCommitHook?.(sub, body);
      if (hookResult === 'lose-after-commit') {
        throw new Error('simulated connection reset after relay commit');
      }
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        updatedAt: new Date().toISOString(),
        updatedByDevice: 'Local',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync') {
      return new Response(JSON.stringify(
        method === 'GET' ? { events: [], nextSeq: 0, hasMore: false, totalCount: 0 } : { accepted: 0, latestSeq: 0 },
      ), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: `unexpected ${method} ${url}` }), { status: 404, headers: { 'content-type': 'application/json' } });
  };

  const dataDir = path.join(dir, 'host');
  const memDir = path.join(dataDir, 'memory');
  const skillsDir = path.join(dataDir, 'skills');
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  const runtime = await createRuntime(dataDir);
  const memory = new Memory({ user: memDir });
  const skillsLib = new SkillLibrary({ builtin: path.join(dataDir, 'builtin'), user: skillsDir });
  const connect = new ConnectService({
    dataDir,
    version: '0.16.0',
    label: 'Host-P27',
    getLocalOrigin: () => 'http://127.0.0.1:7734',
    config: {
      enabled: true,
      relayUrl,
      clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
      clerkFrontendApiUrl: '',
      clerkJwtTemplate: 'papilot-relay',
      clerkOAuthClientId: '',
      hostedAppUrl: '',
    },
    store: runtime.store,
    getMemory: () => memory,
    skillLibrary: skillsLib,
    fetcher: mockFetch,
  });
  const app = await buildApp({
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    serialGit: gitQueue(),
    dist: path.join(dataDir, 'dist'),
    version: '0.16.0',
    connect,
    csrf,
    listener: { kind: 'local', port: 7734, publicOrigin: '', owner: '' },
  });
  connect.bindSettingsSources({ store: runtime.store, getMemory: () => memory, skillLibrary: skillsLib });
  const memFile = path.join(memDir, 'memory.md');

  try {
    // --- 5. P1 #5: Background quick-note sync refreshes stamps cache (superseding stale in-flight GET) AND stale-editor save preserves peer notes ---
    {
      const { connectStamps, loadStamps, refreshStamps, saveStamps } = await import('../src/web/stamps.ts');
      const { runSettingsSync, clearClientSyncBaseline } = await import('../src/web/connect/settings-sync.ts');
      const { browserStorage } = await import('../src/web/storage.ts');

      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });
      const sub = 'user_p27_5';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      const polishOnly = [{ id: 'polish', label: 'Polish', instruction: 'Polish sentence.' }];
      const polishAndVerify = [
        { id: 'polish', label: 'Polish', instruction: 'Polish sentence.' },
        { id: 'verify', label: 'Verify', instruction: 'Check citations.' },
      ];
      runtime.store.savePreference('quick-notes', polishOnly);
      const init5 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7734', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      assert.equal(init5.statusCode, 200, init5.body);

      // 5a. Simulate an older in-flight GET /quick-notes resolving AFTER refreshStamps() starts.
      let resolveStaleGet!: (value: { quickNotes: typeof polishOnly }) => void;
      let getCount = 0;
      const appApi = async <T,>(route: string, body?: unknown): Promise<T> => {
        const res = await app.inject({
          method: body !== undefined ? 'POST' : 'GET',
          url: `/api${route}`,
          headers: { host: '127.0.0.1:7734', 'x-papilot-token': csrf },
          ...(body !== undefined ? { payload: body as Record<string, unknown> } : {}),
        });
        assert.equal(res.statusCode, 200, res.body);
        return res.json() as T;
      };
      connectStamps(async <T,>(route: string, body?: unknown): Promise<T> => {
        if (route === '/quick-notes' && body === undefined) {
          getCount += 1;
          if (getCount === 1) {
            return await new Promise<T>(resolve => { resolveStaleGet = resolve as (v: { quickNotes: typeof polishOnly }) => void; });
          }
        }
        return appApi<T>(route, body);
      });

      // Start stale focus load BEFORE sync pull finishes.
      const staleLoad = loadStamps();
      // Peer adds `verify` on cloud.
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), quickNotes: polishAndVerify };
      // Background sync pull installs [polish, verify] on server and calls refreshStamps().
      const syncRes = await runSettingsSync({
        api: appApi,
        clerkToken: tok,
        accountId: sub,
        mode: 'pull',
      });
      assert.equal(syncRes.serverChanged, true);
      // Resolve the older stale focus fetch AFTER refreshStamps() completed — must NOT overwrite cache!
      resolveStaleGet({ quickNotes: polishOnly });
      await staleLoad;
      const cachedAfterSync = JSON.parse(browserStorage.getItem('papilot:quick-notes') || 'null') as Array<{ id: string }>;
      assert.deepEqual(cachedAfterSync.map(n => n.id), ['polish', 'verify'], 'P1 #5a: Sync pull must refresh stamps cache and discard older in-flight GET');

      // 5b. Even if an open editor still submits a stale edit based on [polish] after server already has [polish, verify],
      // server-side 3-way merge preserves peer's `verify`!
      const staleSaveRes = await app.inject({
        method: 'POST',
        url: '/api/quick-notes',
        headers: { host: '127.0.0.1:7734', 'x-papilot-token': csrf },
        payload: {
          quickNotes: [{ id: 'polish', label: 'Polish Renamed', instruction: 'Polish sentence.' }],
          baseQuickNotes: polishOnly,
        },
      });
      assert.equal(staleSaveRes.statusCode, 200, staleSaveRes.body);
      const mergedFromStale = (staleSaveRes.json() as { quickNotes: Array<{ id: string; label?: string }> }).quickNotes;
      assert.deepEqual(
        mergedFromStale.map(n => ({ id: n.id, label: n.label })),
        [
          { id: 'polish', label: 'Polish Renamed' },
          { id: 'verify', label: 'Verify' },
        ],
        'P1 #5b: Stale-editor save must preserve peer-added verify note',
      );
      // Also verify saveStamps() works end-to-end with refreshStamps().
      await refreshStamps();
      await saveStamps([
        { id: 'polish', icon: 'sparkles', label: 'Polish Final', instruction: 'Polish sentence.' },
        { id: 'verify', icon: 'verify', label: 'Verify', instruction: 'Check citations.' },
      ]);
      const finalSaved = runtime.store.preference<Array<{ id: string; label?: string }>>('quick-notes');
      assert.deepEqual(finalSaved?.map((n: { id: string }) => n.id), ['polish', 'verify']);
      clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });
      browserStorage.removeItem('papilot:quick-notes');
    }
  } finally {
    onPostHook = null;
    afterPostCommitHook = null;
    await connect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 28 regressions: failed peer-adoption non-resurrection, preference-only 409 peer replacement preservation, recovery 409 peer removal/clear/replace & partial overlap dedup, explicit quick-note save/undo/drag base & delayed-save cross-tab guard, and default quick-note 3-way merge', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-p28-'));
  const relayUrl = 'https://relay.pass28.local';
  const csrf = 'csrf-p28';
  const makeJwt = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')}.${Buffer.from(
      JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 }),
    ).toString('base64url')}.sig`;
  const decodeSub = (auth: string | null) => {
    if (!auth?.startsWith('Bearer ')) return 'unknown';
    try {
      return (JSON.parse(Buffer.from(auth.slice(7).split('.')[1]!, 'base64url').toString('utf8')) as { sub?: string }).sub ?? 'unknown';
    } catch { return 'unknown'; }
  };

  interface CloudBox {
    version: number;
    clearGeneration: number;
    payload: Record<string, unknown> | null;
  }
  const clouds = new Map<string, CloudBox>();
  const getCloud = (sub: string): CloudBox => {
    let box = clouds.get(sub);
    if (!box) {
      box = { version: 0, clearGeneration: 0, payload: null };
      clouds.set(sub, box);
    }
    return box;
  };
  let onPostHook: ((sub: string, body: { expectedVersion: number; payload: Record<string, unknown> }) => '500' | 'lose-after-commit' | void) | null = null;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const sub = decodeSub(headers.get('authorization'));
    const box = getCloud(sub);
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'GET') {
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        payload: box.payload,
        updatedAt: box.version > 0 ? new Date().toISOString() : null,
        updatedByDevice: box.version > 0 ? 'Peer' : null,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { expectedVersion: number; payload: Record<string, unknown> };
      const hookResult = onPostHook?.(sub, body);
      if (hookResult === '500') {
        return new Response(JSON.stringify({ error: 'temporary relay outage' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (body.expectedVersion !== box.version) {
        return new Response(JSON.stringify({
          error: 'version conflict',
          version: box.version,
          clearGeneration: box.clearGeneration,
          payload: box.payload,
          updatedAt: new Date().toISOString(),
          updatedByDevice: 'Peer',
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      box.version += 1;
      box.payload = body.payload;
      if (hookResult === 'lose-after-commit') {
        throw new Error('simulated connection reset after relay commit');
      }
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        updatedAt: new Date().toISOString(),
        updatedByDevice: 'Local',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync') {
      return new Response(JSON.stringify(
        method === 'GET' ? { events: [], nextSeq: 0, hasMore: false, totalCount: 0 } : { accepted: 0, latestSeq: 0 },
      ), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: `unexpected ${method} ${url}` }), { status: 404, headers: { 'content-type': 'application/json' } });
  };

  const dataDir = path.join(dir, 'host');
  const memDir = path.join(dataDir, 'memory');
  const skillsDir = path.join(dataDir, 'skills');
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  const runtime = await createRuntime(dataDir);
  const memory = new Memory({ user: memDir });
  const skillsLib = new SkillLibrary({ builtin: path.join(dataDir, 'builtin'), user: skillsDir });
  const connect = new ConnectService({
    dataDir,
    version: '0.16.0',
    label: 'Host-P28',
    getLocalOrigin: () => 'http://127.0.0.1:7735',
    config: {
      enabled: true,
      relayUrl,
      clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
      clerkFrontendApiUrl: '',
      clerkJwtTemplate: 'papilot-relay',
      clerkOAuthClientId: '',
      hostedAppUrl: '',
    },
    store: runtime.store,
    getMemory: () => memory,
    skillLibrary: skillsLib,
    fetcher: mockFetch,
  });
  const app = await buildApp({
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    serialGit: gitQueue(),
    dist: path.join(dataDir, 'dist'),
    version: '0.16.0',
    connect,
    csrf,
    listener: { kind: 'local', port: 7735, publicOrigin: '', owner: '' },
  });
  connect.bindSettingsSources({ store: runtime.store, getMemory: () => memory, skillLibrary: skillsLib });
  const memFile = path.join(memDir, 'memory.md');

  try {
    // --- 4 & 7. P1 #4 & P2 #7: Explicit quick-note save base (drag/undo) + delayed save response must not revert cross-tab storage refresh ---
    {
      const { connectStamps, handleStampsStorageEvent, refreshStamps, saveStamps, storedStamps, resolveStamps } = await import('../src/web/stamps.ts');
      const { browserStorage } = await import('../src/web/storage.ts');
      const appApi = async <T,>(route: string, body?: unknown): Promise<T> => {
        const res = await app.inject({
          method: body !== undefined ? 'POST' : 'GET',
          url: `/api${route}`,
          headers: { host: '127.0.0.1:7735', 'x-papilot-token': csrf },
          ...(body !== undefined ? { payload: body as Record<string, unknown> } : {}),
        });
        assert.equal(res.statusCode, 200, res.body);
        return res.json() as T;
      };
      connectStamps(appApi);

      // 4a. Drag reorder started on [polish, verify]; peer adds `tighten` mid-drag and refreshes stamps; release passes captured startBase!
      const twoNotes = [
        { id: 'polish', label: 'Polish', instruction: 'Polish sentence.' },
        { id: 'verify', label: 'Verify', instruction: 'Check citations.' },
      ];
      const threeNotes = [
        ...twoNotes,
        { id: 'tighten', label: 'Shorten', instruction: 'Be concise.' },
      ];
      runtime.store.savePreference('quick-notes', twoNotes);
      await refreshStamps();
      const startStamps = resolveStamps(twoNotes);
      const startBase = storedStamps(startStamps);
      // Peer adds `tighten` and cache refreshes mid-drag
      runtime.store.savePreference('quick-notes', threeNotes);
      await refreshStamps();
      // Release drag: reorder [verify, polish] with original `startBase`
      const reordered = [startStamps[1]!, startStamps[0]!];
      await saveStamps(reordered, startBase);
      const afterDrag = runtime.store.preference<Array<{ id: string }>>('quick-notes');
      assert.deepEqual(afterDrag?.map(n => n.id), ['verify', 'polish', 'tighten'], 'P1 #4a: Drag reorder with captured base must preserve mid-drag peer note');

      // 4b. Undo after delete: delete `polish` from [polish, verify], peer adds `tighten`, click Undo with post-delete base -> restores `polish` AND keeps `tighten`!
      runtime.store.savePreference('quick-notes', twoNotes);
      await refreshStamps();
      const beforeDeleteStamps = resolveStamps(twoNotes);
      const persistedAfterDelete = await saveStamps([beforeDeleteStamps[1]!], storedStamps(beforeDeleteStamps));
      assert.deepEqual(persistedAfterDelete?.map(n => n.id), ['verify']);
      // Peer adds `tighten` and refreshes stamps before Undo is clicked
      runtime.store.savePreference('quick-notes', [twoNotes[1]!, threeNotes[2]!]);
      await refreshStamps();
      // Click Undo with `persistedAfterDelete` as base
      await saveStamps(beforeDeleteStamps, persistedAfterDelete);
      const afterUndo = runtime.store.preference<Array<{ id: string }>>('quick-notes');
      assert.deepEqual(new Set(afterUndo?.map(n => n.id)), new Set(['polish', 'verify', 'tighten']), 'P1 #4b: Undo with post-delete base must restore polish AND keep tighten');

      // 7. Delayed POST response in Tab A after overlapping cross-tab storage refresh must NOT overwrite cache and must trigger authoritative reload!
      runtime.store.savePreference('quick-notes', twoNotes);
      await refreshStamps();
      let releaseDelayedSave!: (val: { quickNotes: typeof twoNotes }) => void;
      let reloadTriggered = false;
      connectStamps(async <T,>(route: string, body?: unknown): Promise<T> => {
        if (route === '/quick-notes' && body !== undefined) {
          return await new Promise<T>(resolve => {
            releaseDelayedSave = resolve as (val: { quickNotes: typeof twoNotes }) => void;
          });
        }
        if (route === '/quick-notes' && body === undefined) {
          reloadTriggered = true;
        }
        return appApi<T>(route, body);
      });
      const pendingSave = saveStamps(resolveStamps(twoNotes), storedStamps(resolveStamps(twoNotes)));
      // Tab B saves `threeNotes` on server + writes shared storage + fires storage event in Tab A
      runtime.store.savePreference('quick-notes', threeNotes);
      browserStorage.setItem('papilot:quick-notes', JSON.stringify(threeNotes));
      handleStampsStorageEvent('papilot:quick-notes');
      // Now Tab A's stale POST response returns with `twoNotes`
      releaseDelayedSave({ quickNotes: twoNotes });
      await pendingSave;
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(reloadTriggered, true, 'P2 #7: Overlapping cross-tab storage update must trigger authoritative reload');
      const cachedAfterOverlap = JSON.parse(browserStorage.getItem('papilot:quick-notes') || 'null') as Array<{ id: string }>;
      assert.deepEqual(cachedAfterOverlap.map(n => n.id), ['polish', 'verify', 'tighten'], 'P2 #7: Delayed save response must NOT revert newer cross-tab cache');
      browserStorage.removeItem('papilot:quick-notes');
    }

    // --- 5. P1 #5: Cloud 3-way quick-note merge preserves independent edits, deletes, and reorders on default presets ---
    for (const [label, remoteNotes, expectedIds, checkVerifyLabel] of [
      [
        'independent-rename',
        [{ id: 'polish' }, { id: 'tighten' }, { id: 'runt' }, { id: 'connect' }, { id: 'verify', label: 'Peer Verify' }],
        ['polish', 'tighten', 'runt', 'connect', 'verify'],
        'Peer Verify',
      ],
      [
        'independent-delete',
        [{ id: 'polish' }, { id: 'tighten' }, { id: 'runt' }, { id: 'connect' }],
        ['polish', 'tighten', 'runt', 'connect'],
        undefined,
      ],
      [
        'independent-reorder',
        [{ id: 'verify' }, { id: 'polish' }, { id: 'tighten' }, { id: 'runt' }, { id: 'connect' }],
        ['verify', 'polish', 'tighten', 'runt', 'connect'],
        undefined,
      ],
    ] as const) {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = `user_p28_5_${label}`;
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      // Both devices start synced on the 5 default presets (`quickNotes: null`)
      runtime.store.savePreference('quick-notes', undefined);
      const init5 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7735', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      assert.equal(init5.statusCode, 200, init5.body);
      // Local renames `polish`
      runtime.store.savePreference('quick-notes', [
        { id: 'polish', label: 'Local Polish' },
        { id: 'tighten' },
        { id: 'runt' },
        { id: 'connect' },
        { id: 'verify' },
      ]);
      // Remote applies independent edit/delete/reorder on defaults
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), quickNotes: remoteNotes };
      const sync5 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7735', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
      });
      assert.equal(sync5.statusCode, 200, sync5.body);
      const mergedLocal = runtime.store.preference<Array<{ id: string; label?: string }>>('quick-notes') ?? [];
      assert.deepEqual(mergedLocal.map(n => n.id), [...expectedIds], `P1 #5 (${label}): Expected merged IDs`);
      assert.equal(mergedLocal.find(n => n.id === 'polish')?.label, 'Local Polish', `P1 #5 (${label}): Must preserve local rename`);
      if (checkVerifyLabel) {
        assert.equal(mergedLocal.find(n => n.id === 'verify')?.label, checkVerifyLabel, `P1 #5 (${label}): Must preserve remote rename`);
      }
      const mergedCloud = ((box.payload as { quickNotes?: Array<{ id: string; label?: string }> }).quickNotes) ?? [];
      assert.deepEqual(mergedCloud.map(n => n.id), [...expectedIds], `P1 #5 (${label}): Cloud must match merged IDs`);
    }
  } finally {
    onPostHook = null;
    await connect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 29 regressions: undo preserves concurrently merged peer quick notes, ordinary concurrent Memory.add() preserves both rules across auto/push/pull+push, recovery intervening edit strips removed peer text, persisted recovery metadata survives 2nd failed/lost POST, initial-sync 409 default-preset edits, bidirectional memory containment dedup, restore-presets order, and synced review preference stores refresh', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-p29-'));
  const relayUrl = 'https://relay.pass29.local';
  const csrf = 'csrf-p29';
  const makeJwt = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')}.${Buffer.from(
      JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 }),
    ).toString('base64url')}.sig`;
  const decodeSub = (auth: string | null) => {
    if (!auth?.startsWith('Bearer ')) return 'unknown';
    try {
      return (JSON.parse(Buffer.from(auth.slice(7).split('.')[1]!, 'base64url').toString('utf8')) as { sub?: string }).sub ?? 'unknown';
    } catch { return 'unknown'; }
  };

  interface CloudBox {
    version: number;
    clearGeneration: number;
    payload: Record<string, unknown> | null;
  }
  const clouds = new Map<string, CloudBox>();
  const getCloud = (sub: string): CloudBox => {
    let box = clouds.get(sub);
    if (!box) {
      box = { version: 0, clearGeneration: 0, payload: null };
      clouds.set(sub, box);
    }
    return box;
  };
  let onPostHook: ((sub: string, body: { expectedVersion: number; payload: Record<string, unknown> }) => '500' | 'lose-after-commit' | void) | null = null;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const sub = decodeSub(headers.get('authorization'));
    const box = getCloud(sub);
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'GET') {
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        payload: box.payload,
        updatedAt: box.version > 0 ? new Date().toISOString() : null,
        updatedByDevice: box.version > 0 ? 'Peer' : null,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { expectedVersion: number; payload: Record<string, unknown> };
      const hookResult = onPostHook?.(sub, body);
      if (hookResult === '500') {
        return new Response(JSON.stringify({ error: 'temporary relay outage' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (body.expectedVersion !== box.version) {
        return new Response(JSON.stringify({
          error: 'version conflict',
          version: box.version,
          clearGeneration: box.clearGeneration,
          payload: box.payload,
          updatedAt: new Date().toISOString(),
          updatedByDevice: 'Peer',
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      box.version += 1;
      box.payload = body.payload;
      if (hookResult === 'lose-after-commit') {
        throw new Error('simulated connection reset after relay commit');
      }
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        updatedAt: new Date().toISOString(),
        updatedByDevice: 'Local',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync') {
      return new Response(JSON.stringify(
        method === 'GET' ? { events: [], nextSeq: 0, hasMore: false, totalCount: 0 } : { accepted: 0, latestSeq: 0 },
      ), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: `unexpected ${method} ${url}` }), { status: 404, headers: { 'content-type': 'application/json' } });
  };

  const dataDir = path.join(dir, 'host');
  const memDir = path.join(dataDir, 'memory');
  const skillsDir = path.join(dataDir, 'skills');
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  const runtime = await createRuntime(dataDir);
  const memory = new Memory({ user: memDir });
  const skillsLib = new SkillLibrary({ builtin: path.join(dataDir, 'builtin'), user: skillsDir });
  const connect = new ConnectService({
    dataDir,
    version: '0.16.0',
    label: 'Host-P29',
    getLocalOrigin: () => 'http://127.0.0.1:7736',
    config: {
      enabled: true,
      relayUrl,
      clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
      clerkFrontendApiUrl: '',
      clerkJwtTemplate: 'papilot-relay',
      clerkOAuthClientId: '',
      hostedAppUrl: '',
    },
    store: runtime.store,
    getMemory: () => memory,
    skillLibrary: skillsLib,
    fetcher: mockFetch,
  });
  const app = await buildApp({
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    serialGit: gitQueue(),
    dist: path.join(dataDir, 'dist'),
    version: '0.16.0',
    connect,
    csrf,
    listener: { kind: 'local', port: 7736, publicOrigin: '', owner: '' },
  });
  connect.bindSettingsSources({ store: runtime.store, getMemory: () => memory, skillLibrary: skillsLib });
  const memFile = path.join(memDir, 'memory.md');

  try {
    // --- 1. P1 #1: Undo preserves peer notes merged during the original delete save ---
    {
      const { connectStamps, refreshStamps, saveStamps, storedStamps, resolveStamps } = await import('../src/web/stamps.ts');
      const { browserStorage } = await import('../src/web/storage.ts');
      const appApi = async <T,>(route: string, body?: unknown): Promise<T> => {
        const res = await app.inject({
          method: body !== undefined ? 'POST' : 'GET',
          url: `/api${route}`,
          headers: { host: '127.0.0.1:7736', 'x-papilot-token': csrf },
          ...(body !== undefined ? { payload: body as Record<string, unknown> } : {}),
        });
        assert.equal(res.statusCode, 200, res.body);
        return res.json() as T;
      };
      connectStamps(appApi);
      const twoNotes = [
        { id: 'polish', label: 'Polish', instruction: 'Polish sentence.' },
        { id: 'verify', label: 'Verify', instruction: 'Check citations.' },
      ];
      const threeNotes = [
        ...twoNotes,
        { id: 'tighten', label: 'Shorten', instruction: 'Be concise.' },
      ];
      runtime.store.savePreference('quick-notes', twoNotes);
      await refreshStamps();
      const previousStamps = resolveStamps(twoNotes);
      const submittedNext = [previousStamps[1]!];
      // Peer adds `tighten` BEFORE local delete of `polish` reaches server
      runtime.store.savePreference('quick-notes', threeNotes);
      const mergedAfterDelete = await saveStamps(submittedNext, storedStamps(previousStamps));
      assert.deepEqual(mergedAfterDelete?.map(n => n.id), ['verify', 'tighten']);
      // Undo uses `storedStamps(submittedNext)` (`[verify]`) as baseline, NOT `mergedAfterDelete`
      await saveStamps(previousStamps, storedStamps(submittedNext));
      const afterUndo = runtime.store.preference<Array<{ id: string }>>('quick-notes');
      assert.deepEqual(new Set(afterUndo?.map(n => n.id)), new Set(['polish', 'verify', 'tighten']), 'P1 #1: Undo must preserve concurrently merged peer note `tighten`');
      browserStorage.removeItem('papilot:quick-notes');
    }

    // --- 2. P1 #2: Ordinary concurrent Memory.add() rules merge across auto, push, and pull+push ---
    for (const mode of ['auto', 'push', 'pull-then-push'] as const) {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = `user_p29_2_${mode}`;
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.rmSync(memFile, { force: true });
      await memory.add('personal', 'Shared rule A.');
      const init2 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7736', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      assert.equal(init2.statusCode, 200, init2.body);
      const baseText = fs.readFileSync(memFile, 'utf8');
      // Peer independently adds Rule C on cloud
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: `${baseText.trimEnd()}\n- Peer rule C.\n` };
      // Local independently adds Rule B via Memory.add()
      await memory.add('personal', 'Local rule B.');

      if (mode === 'pull-then-push') {
        const pullRes = await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7736', 'x-papilot-token': csrf },
          payload: { clerkToken: tok, expectedUserId: sub, mode: 'pull' },
        });
        assert.equal(pullRes.statusCode, 200, pullRes.body);
        const pushRes = await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7736', 'x-papilot-token': csrf },
          payload: { clerkToken: tok, expectedUserId: sub, mode: 'push' },
        });
        assert.equal(pushRes.statusCode, 200, pushRes.body);
      } else {
        const syncRes = await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7736', 'x-papilot-token': csrf },
          payload: { clerkToken: tok, expectedUserId: sub, mode },
        });
        assert.equal(syncRes.statusCode, 200, syncRes.body);
      }
      const finalDisk = fs.readFileSync(memFile, 'utf8');
      const finalCloud = String((box.payload as { memory?: string }).memory ?? '');
      for (const expectedRule of ['Shared rule A.', 'Local rule B.', 'Peer rule C.']) {
        assert.ok(finalDisk.includes(expectedRule), `P1 #2 (${mode}): Disk missing ${expectedRule}: ${finalDisk}`);
        assert.ok(finalCloud.includes(expectedRule), `P1 #2 (${mode}): Cloud missing ${expectedRule}: ${finalCloud}`);
      }
    }

    // --- 5. P1 #5: Initial-sync 409 preserves cloud default-preset rename when local renames another preset ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p29_5';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      runtime.store.savePreference('quick-notes', undefined);
      box.version = 1;
      box.payload = {
        schemaVersion: 1,
        preferences: { client: {}, server: {} },
        shortcuts: { client: {} },
        quickNotes: [
          { id: 'polish' },
          { id: 'tighten' },
          { id: 'runt' },
          { id: 'connect' },
          { id: 'verify', label: 'Cloud Verify' },
        ],
        memory: '',
        skills: {},
      };
      let fired5 = false;
      onPostHook = (s) => {
        if (s === sub && !fired5) {
          fired5 = true;
          runtime.store.savePreference('quick-notes', [
            { id: 'polish', label: 'Local Polish' },
            { id: 'tighten' },
            { id: 'runt' },
            { id: 'connect' },
            { id: 'verify' },
          ]);
          box.version = 2;
          box.payload = { ...(box.payload ?? {}), preferences: { client: { 'papilot:language': 'ja' }, server: {} } };
        }
      };
      try {
        const res5 = await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7736', 'x-papilot-token': csrf },
          payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true, clientSettings: { 'papilot:theme': 'dark' } },
        });
        assert.equal(res5.statusCode, 200, res5.body);
        assert.equal(fired5, true);
      } finally {
        onPostHook = null;
      }
      const notes5 = runtime.store.preference<Array<{ id: string; label?: string }>>('quick-notes') ?? [];
      assert.equal(notes5.find(n => n.id === 'polish')?.label, 'Local Polish');
      assert.equal(notes5.find(n => n.id === 'verify')?.label, 'Cloud Verify', 'P1 #5: Must preserve cloud verify rename on initial 409');
    }

    // --- 7. P2 #7: Restore presets from [verify] while peer edits only a preference preserves preset order [polish..verify] (null) ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p29_7';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      runtime.store.savePreference('quick-notes', [{ id: 'verify' }]);
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7736', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      // Local restores presets (`undefined`), peer changes only a preference
      runtime.store.savePreference('quick-notes', undefined);
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), preferences: { client: { 'papilot:language': 'de' }, server: {} } };
      const res7 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7736', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
      });
      assert.equal(res7.statusCode, 200, res7.body);
      assert.equal(runtime.store.preference('quick-notes'), undefined, 'P2 #7: Restored presets must keep canonical default order (undefined/null)');
      assert.equal((box.payload as { quickNotes?: unknown }).quickNotes, null);
    }

    // --- 8. P2 #8: runSettingsSync refreshes indirect-changes and note-alternatives browser caches on serverChanged ---
    {
      const { connectIndirectChanges } = await import('../src/web/effect-preferences.ts');
      const { connectNoteAlternatives } = await import('../src/web/note-option-preferences.ts');
      const { runSettingsSync, clearClientSyncBaseline } = await import('../src/web/connect/settings-sync.ts');
      const { browserStorage } = await import('../src/web/storage.ts');
      const { EFFECTS_STORAGE } = await import('../engine/src/web/effect-preferences.ts');

      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });
      const sub = 'user_p29_8';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      runtime.store.savePreference('indirect-changes', false);
      runtime.store.savePreference('note-alternatives', false);
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7736', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      const appApi = async <T,>(route: string, body?: unknown): Promise<T> => {
        const res = await app.inject({
          method: body !== undefined ? 'POST' : 'GET',
          url: `/api${route}`,
          headers: { host: '127.0.0.1:7736', 'x-papilot-token': csrf },
          ...(body !== undefined ? { payload: body as Record<string, unknown> } : {}),
        });
        assert.equal(res.statusCode, 200, res.body);
        return res.json() as T;
      };
      connectIndirectChanges(appApi);
      connectNoteAlternatives(appApi);
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(browserStorage.getItem(EFFECTS_STORAGE), 'off');
      assert.equal(browserStorage.getItem('papilot:note-alternatives'), 'off');

      // Peer enables both server preferences on cloud
      box.version += 1;
      box.payload = {
        ...(box.payload ?? {}),
        preferences: {
          client: {},
          server: { 'indirect-changes': true, 'note-alternatives': true, 'note-alternative-range': 'many' },
        },
      };
      const pull8 = await runSettingsSync({ api: appApi, clerkToken: tok, accountId: sub, mode: 'pull' });
      assert.equal(pull8.serverChanged, true);
      assert.equal(browserStorage.getItem(EFFECTS_STORAGE), 'on', 'P2 #8: Indirect changes store must refresh after sync pull');
      assert.equal(browserStorage.getItem('papilot:note-alternatives'), 'on', 'P2 #8: Note alternatives store must refresh after sync pull');
      assert.equal(browserStorage.getItem('papilot:note-alternative-range'), 'many');
      clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });
      browserStorage.removeItem(EFFECTS_STORAGE);
      browserStorage.removeItem('papilot:note-alternatives');
      browserStorage.removeItem('papilot:note-alternative-range');
    }
  } finally {
    onPostHook = null;
    await connect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 30 regressions: pull+peer-append ordered addition merge, recovery honors explicit local removal/edit of installed peer, Attempt-2 edit strips cleared/replaced peer text, initial-sync 409 preset restore preserves cloud rename, overlapping additions dedup, failed ordinary merge preserves baseline, first recovery containment dedup, initial-sync 409 preserves local quick-note reorder, and same-account superseded pull refreshes server-backed stores', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-p30-'));
  const relayUrl = 'https://relay.pass30.local';
  const csrf = 'csrf-p30';
  const makeJwt = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')}.${Buffer.from(
      JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 }),
    ).toString('base64url')}.sig`;
  const decodeSub = (auth: string | null) => {
    if (!auth?.startsWith('Bearer ')) return 'unknown';
    try {
      return (JSON.parse(Buffer.from(auth.slice(7).split('.')[1]!, 'base64url').toString('utf8')) as { sub?: string }).sub ?? 'unknown';
    } catch { return 'unknown'; }
  };

  interface CloudBox {
    version: number;
    clearGeneration: number;
    payload: Record<string, unknown> | null;
  }
  const clouds = new Map<string, CloudBox>();
  const getCloud = (sub: string): CloudBox => {
    let box = clouds.get(sub);
    if (!box) {
      box = { version: 0, clearGeneration: 0, payload: null };
      clouds.set(sub, box);
    }
    return box;
  };
  let onPostHook: ((sub: string, body: { expectedVersion: number; payload: Record<string, unknown> }) => '500' | 'lose-after-commit' | void) | null = null;
  let afterPostCommitHook: ((sub: string, body: { expectedVersion: number; payload: Record<string, unknown> }) => void) | null = null;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const sub = decodeSub(headers.get('authorization'));
    const box = getCloud(sub);
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'GET') {
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        payload: box.payload,
        updatedAt: box.version > 0 ? new Date().toISOString() : null,
        updatedByDevice: box.version > 0 ? 'Peer' : null,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { expectedVersion: number; payload: Record<string, unknown> };
      const hookResult = onPostHook?.(sub, body);
      if (hookResult === '500') {
        return new Response(JSON.stringify({ error: 'temporary relay outage' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (body.expectedVersion !== box.version) {
        return new Response(JSON.stringify({
          error: 'version conflict',
          version: box.version,
          clearGeneration: box.clearGeneration,
          payload: box.payload,
          updatedAt: new Date().toISOString(),
          updatedByDevice: 'Peer',
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      box.version += 1;
      box.payload = body.payload;
      afterPostCommitHook?.(sub, body);
      if (hookResult === 'lose-after-commit') {
        throw new Error('simulated connection reset after relay commit');
      }
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        updatedAt: new Date().toISOString(),
        updatedByDevice: 'Local',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync') {
      return new Response(JSON.stringify(
        method === 'GET' ? { events: [], nextSeq: 0, hasMore: false, totalCount: 0 } : { accepted: 0, latestSeq: 0 },
      ), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: `unexpected ${method} ${url}` }), { status: 404, headers: { 'content-type': 'application/json' } });
  };

  const dataDir = path.join(dir, 'host');
  const memDir = path.join(dataDir, 'memory');
  const skillsDir = path.join(dataDir, 'skills');
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  const runtime = await createRuntime(dataDir);
  const memory = new Memory({ user: memDir });
  const skillsLib = new SkillLibrary({ builtin: path.join(dataDir, 'builtin'), user: skillsDir });
  const connect = new ConnectService({
    dataDir,
    version: '0.16.0',
    label: 'Host-P30',
    getLocalOrigin: () => 'http://127.0.0.1:7737',
    config: {
      enabled: true,
      relayUrl,
      clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
      clerkFrontendApiUrl: '',
      clerkJwtTemplate: 'papilot-relay',
      clerkOAuthClientId: '',
      hostedAppUrl: '',
    },
    store: runtime.store,
    getMemory: () => memory,
    skillLibrary: skillsLib,
    fetcher: mockFetch,
  });
  const app = await buildApp({
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    serialGit: gitQueue(),
    dist: path.join(dataDir, 'dist'),
    version: '0.16.0',
    connect,
    csrf,
    listener: { kind: 'local', port: 7737, publicOrigin: '', owner: '' },
  });
  connect.bindSettingsSources({ store: runtime.store, getMemory: () => memory, skillLibrary: skillsLib });
  const memFile = path.join(memDir, 'memory.md');

  try {
    // --- 1. P1 #1: Pull producing A|B|C with baseline A|C followed by peer appending D preserves D on push ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p30_1';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.rmSync(memFile, { force: true });
      await memory.add('personal', 'Rule A.');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7737', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      const baseText = fs.readFileSync(memFile, 'utf8');
      await memory.add('personal', 'Rule B.');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: `${baseText.trimEnd()}\n- Rule C.\n` };
      const pull1 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7737', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'pull' },
      });
      assert.equal(pull1.statusCode, 200, pull1.body);
      // Peer appends Rule D before local push!
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: `${baseText.trimEnd()}\n- Rule C.\n- Rule D.\n` };
      const push1 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7737', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'push' },
      });
      assert.equal(push1.statusCode, 200, push1.body);
      const disk1 = fs.readFileSync(memFile, 'utf8');
      const cloud1 = String((box.payload as { memory?: string }).memory ?? '');
      for (const rule of ['Rule A.', 'Rule B.', 'Rule C.', 'Rule D.']) {
        assert.ok(disk1.includes(rule), `P1 #1: Disk missing ${rule}: ${disk1}`);
        assert.ok(cloud1.includes(rule), `P1 #1: Cloud missing ${rule}: ${cloud1}`);
      }
    }

    // --- 4. P1 #4: Restoring presets during initial-sync 409 preserves independent cloud rename ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p30_4';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      runtime.store.savePreference('quick-notes', [
        { id: 'polish', label: 'Local Polish' },
        { id: 'tighten' },
        { id: 'runt' },
        { id: 'connect' },
        { id: 'verify' },
      ]);
      box.version = 1;
      box.payload = {
        schemaVersion: 1,
        preferences: { client: {}, server: {} },
        shortcuts: { client: {} },
        quickNotes: [
          { id: 'polish' },
          { id: 'tighten' },
          { id: 'runt' },
          { id: 'connect' },
          { id: 'verify', label: 'Cloud Verify' },
        ],
        memory: '',
        skills: {},
      };
      let fired4 = false;
      onPostHook = (s) => {
        if (s === sub && !fired4) {
          fired4 = true;
          runtime.store.savePreference('quick-notes', undefined);
          box.version = 2;
          box.payload = { ...(box.payload ?? {}), preferences: { client: { 'papilot:language': 'fr' }, server: {} } };
        }
      };
      try {
        const res4 = await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7737', 'x-papilot-token': csrf },
          payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true, clientSettings: { 'papilot:theme': 'dark' } },
        });
        assert.equal(res4.statusCode, 200, res4.body);
        assert.equal(fired4, true);
      } finally {
        onPostHook = null;
      }
      const notes4 = runtime.store.preference<Array<{ id: string; label?: string }>>('quick-notes') ?? [];
      assert.equal(notes4.find(n => n.id === 'polish')?.label, undefined, 'P1 #4: Restored polish should reset to default');
      assert.equal(notes4.find(n => n.id === 'verify')?.label, 'Cloud Verify', 'P1 #4: Restoring presets must preserve cloud verify rename');
    }

    // --- 5. P2 #5: Overlapping ordinary additions (A, local A|B, remote A|B|C) must not duplicate B ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p30_5';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, 'A', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7737', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      fs.writeFileSync(memFile, 'A\n\nB', 'utf8');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: 'A\n\nB\n\nC' };
      const res5 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7737', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
      });
      assert.equal(res5.statusCode, 200, res5.body);
      assert.equal(fs.readFileSync(memFile, 'utf8'), 'A\n\nB\n\nC', 'P2 #5: Must not duplicate B on disk');
      assert.equal((box.payload as { memory?: string }).memory, 'A\n\nB\n\nC');
    }

    // --- 6. P2 #6: Failed ordinary merge followed by peer append preserves baseline without duplicating header ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p30_6';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.rmSync(memFile, { force: true });
      await memory.add('personal', 'Rule A.');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7737', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      const base6 = fs.readFileSync(memFile, 'utf8');
      await memory.add('personal', 'Rule B.');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: `${base6.trimEnd()}\n- Rule C.\n` };
      onPostHook = (s) => (s === sub ? '500' : undefined);
      try {
        const fail6 = await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7737', 'x-papilot-token': csrf },
          payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
        });
        assert.notEqual(fail6.statusCode, 200);
      } finally {
        onPostHook = null;
      }
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: `${base6.trimEnd()}\n- Rule C.\n- Rule D.\n` };
      const retry6 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7737', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
      });
      assert.equal(retry6.statusCode, 200, retry6.body);
      const disk6 = fs.readFileSync(memFile, 'utf8');
      const headerMatches = disk6.match(/# Papilot memory/g) ?? [];
      assert.equal(headerMatches.length, 1, `P2 #6: Must not duplicate header: ${disk6}`);
      for (const rule of ['Rule A.', 'Rule B.', 'Rule C.', 'Rule D.']) {
        assert.ok(disk6.includes(rule), `P2 #6: Disk missing ${rule}`);
      }
    }

    // --- 8. P2 #8: Initial-sync 409 preserves intervening local quick-note reorder alongside cloud rename ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p30_8';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      runtime.store.savePreference('quick-notes', undefined);
      box.version = 1;
      box.payload = {
        schemaVersion: 1,
        preferences: { client: {}, server: {} },
        shortcuts: { client: {} },
        quickNotes: [
          { id: 'polish' },
          { id: 'tighten' },
          { id: 'runt' },
          { id: 'connect' },
          { id: 'verify', label: 'Cloud Verify' },
        ],
        memory: '',
        skills: {},
      };
      let fired8 = false;
      onPostHook = (s) => {
        if (s === sub && !fired8) {
          fired8 = true;
          // Swap polish and tighten locally during Attempt 1!
          runtime.store.savePreference('quick-notes', [
            { id: 'tighten' },
            { id: 'polish' },
            { id: 'runt' },
            { id: 'connect' },
            { id: 'verify' },
          ]);
          box.version = 2;
          box.payload = { ...(box.payload ?? {}), preferences: { client: { 'papilot:language': 'de' }, server: {} } };
        }
      };
      try {
        const res8 = await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7737', 'x-papilot-token': csrf },
          payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true, clientSettings: { 'papilot:theme': 'dark' } },
        });
        assert.equal(res8.statusCode, 200, res8.body);
        assert.equal(fired8, true);
      } finally {
        onPostHook = null;
      }
      const notes8 = runtime.store.preference<Array<{ id: string; label?: string }>>('quick-notes') ?? [];
      assert.deepEqual(notes8.map(n => n.id), ['tighten', 'polish', 'runt', 'connect', 'verify'], 'P2 #8: Must preserve local reorder on initial-sync 409');
      assert.equal(notes8.find(n => n.id === 'verify')?.label, 'Cloud Verify', 'P2 #8: Must also preserve cloud verify rename');
    }

    // --- 9. P2 #9: Overlapping same-account superseded pull with serverChanged=true still refreshes server-backed browser stores ---
    {
      const { connectIndirectChanges } = await import('../src/web/effect-preferences.ts');
      const { connectNoteAlternatives } = await import('../src/web/note-option-preferences.ts');
      const { runSettingsSync, clearClientSyncBaseline } = await import('../src/web/connect/settings-sync.ts');
      const { browserStorage } = await import('../src/web/storage.ts');
      const { EFFECTS_STORAGE } = await import('../engine/src/web/effect-preferences.ts');

      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });
      const sub = 'user_p30_9';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      runtime.store.savePreference('indirect-changes', false);
      runtime.store.savePreference('note-alternatives', false);
      const appApi = async <T,>(route: string, body?: unknown): Promise<T> => {
        const res = await app.inject({
          method: body !== undefined ? 'POST' : 'GET',
          url: `/api${route}`,
          headers: { host: '127.0.0.1:7737', 'x-papilot-token': csrf },
          ...(body !== undefined ? { payload: body as Record<string, unknown> } : {}),
        });
        assert.equal(res.statusCode, 200, res.body);
        return res.json() as T;
      };
      // Activate at v1 with both disabled
      await runSettingsSync({ api: appApi, clerkToken: tok, accountId: sub, mode: 'auto', strategy: 'merge', activate: true });
      connectIndirectChanges(appApi);
      connectNoteAlternatives(appApi);
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(browserStorage.getItem(EFFECTS_STORAGE), 'off');

      // Peer updates cloud to v2 enabling indirect-changes
      box.version += 1;
      box.payload = {
        ...(box.payload ?? {}),
        preferences: {
          client: {},
          server: { 'indirect-changes': true, 'note-alternatives': true, 'note-alternative-range': 'balanced' },
        },
      };
      // Pull 1 runs on server (updates server to v2, serverChanged=true), but its HTTP response is delayed!
      let releasePull1!: () => void;
      const pull1Api = async <T,>(route: string, body?: unknown): Promise<T> => {
        const result = await appApi<T>(route, body);
        if (route === '/connect/sync/now') {
          await new Promise<void>(resolve => { releasePull1 = resolve; });
        }
        return result;
      };
      const pull1Promise = runSettingsSync({ api: pull1Api, clerkToken: tok, accountId: sub, mode: 'pull' });
      // Wait briefly until pull 1 has finished on the server and is waiting on `releasePull1`
      for (let i = 0; i < 50 && !releasePull1; i++) await new Promise(resolve => setTimeout(resolve, 5));
      assert.ok(releasePull1, 'Pull 1 should have completed on server and paused before returning');
      // Pull 2 completes FIRST while Pull 1 is paused: sees v2 with serverChanged=false and writes v2 baseline!
      const pull2Res = await runSettingsSync({ api: appApi, clerkToken: tok, accountId: sub, mode: 'pull' });
      assert.equal(pull2Res.serverChanged, false);
      assert.equal(browserStorage.getItem(EFFECTS_STORAGE), 'off');
      // Now release Pull 1 — even though superseded for client patches, its `serverChanged: true` MUST refresh server-backed stores!
      releasePull1();
      const pull1Res = await pull1Promise;
      assert.equal(pull1Res.action, 'noop');
      assert.equal(browserStorage.getItem(EFFECTS_STORAGE), 'on', 'P2 #9: Superseded same-account pull with serverChanged=true must still refresh indirect-changes');
      assert.equal(browserStorage.getItem('papilot:note-alternatives'), 'on', 'P2 #9: Superseded same-account pull must still refresh note-alternatives');
      assert.equal(browserStorage.getItem('papilot:note-alternative-range'), 'balanced');
      clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });
      browserStorage.removeItem(EFFECTS_STORAGE);
      browserStorage.removeItem('papilot:note-alternatives');
      browserStorage.removeItem('papilot:note-alternative-range');
    }
  } finally {
    onPostHook = null;
    afterPostCommitHook = null;
    await connect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 31 regressions: ordered LCS overlapping additions, intervening append ordered remerge, failed merge baseline-edit peer preservation, dismissed recovered-peer provenance across 409/500, transient disk failure during Attempt 2, empty remainder after local deletion, exact standard header match, empty-baseline overlapping additions, initial-sync 409 preset restore membership/order, and remote clear browser baseline reset', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-p31-'));
  const relayUrl = 'https://relay.pass31.local';
  const csrf = 'csrf-p31';
  const makeJwt = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')}.${Buffer.from(
      JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 }),
    ).toString('base64url')}.sig`;
  const decodeSub = (auth: string | null) => {
    if (!auth?.startsWith('Bearer ')) return 'unknown';
    try {
      return (JSON.parse(Buffer.from(auth.slice(7).split('.')[1]!, 'base64url').toString('utf8')) as { sub?: string }).sub ?? 'unknown';
    } catch { return 'unknown'; }
  };

  interface CloudBox {
    version: number;
    clearGeneration: number;
    payload: Record<string, unknown> | null;
  }
  const clouds = new Map<string, CloudBox>();
  const getCloud = (sub: string): CloudBox => {
    let box = clouds.get(sub);
    if (!box) {
      box = { version: 0, clearGeneration: 0, payload: null };
      clouds.set(sub, box);
    }
    return box;
  };
  let onPostHook: ((sub: string, body: { expectedVersion: number; payload: Record<string, unknown> }) => '500' | 'lose-after-commit' | void) | null = null;
  let afterPostCommitHook: ((sub: string, body: { expectedVersion: number; payload: Record<string, unknown> }) => void) | null = null;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const sub = decodeSub(headers.get('authorization'));
    const box = getCloud(sub);
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'GET') {
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        payload: box.payload,
        updatedAt: box.version > 0 ? new Date().toISOString() : null,
        updatedByDevice: box.version > 0 ? 'Peer' : null,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { expectedVersion: number; payload: Record<string, unknown> };
      const hookResult = onPostHook?.(sub, body);
      if (hookResult === '500') {
        return new Response(JSON.stringify({ error: 'temporary relay outage' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (body.expectedVersion !== box.version) {
        return new Response(JSON.stringify({
          error: 'version conflict',
          version: box.version,
          clearGeneration: box.clearGeneration,
          payload: box.payload,
          updatedAt: new Date().toISOString(),
          updatedByDevice: 'Peer',
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      box.version += 1;
      box.payload = body.payload;
      afterPostCommitHook?.(sub, body);
      if (hookResult === 'lose-after-commit') {
        throw new Error('simulated connection reset after relay commit');
      }
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        updatedAt: new Date().toISOString(),
        updatedByDevice: 'Local',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync') {
      return new Response(JSON.stringify(
        method === 'GET' ? { events: [], nextSeq: 0, hasMore: false, totalCount: 0 } : { accepted: 0, latestSeq: 0 },
      ), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: `unexpected ${method} ${url}` }), { status: 404, headers: { 'content-type': 'application/json' } });
  };

  const dataDir = path.join(dir, 'host');
  const memDir = path.join(dataDir, 'memory');
  const skillsDir = path.join(dataDir, 'skills');
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  const runtime = await createRuntime(dataDir);
  const memory = new Memory({ user: memDir });
  const skillsLib = new SkillLibrary({ builtin: path.join(dataDir, 'builtin'), user: skillsDir });
  const connect = new ConnectService({
    dataDir,
    version: '0.16.0',
    label: 'Host-P31',
    getLocalOrigin: () => 'http://127.0.0.1:7738',
    config: {
      enabled: true,
      relayUrl,
      clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
      clerkFrontendApiUrl: '',
      clerkJwtTemplate: 'papilot-relay',
      clerkOAuthClientId: '',
      hostedAppUrl: '',
    },
    store: runtime.store,
    getMemory: () => memory,
    skillLibrary: skillsLib,
    fetcher: mockFetch,
  });
  const app = await buildApp({
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    serialGit: gitQueue(),
    dist: path.join(dataDir, 'dist'),
    version: '0.16.0',
    connect,
    csrf,
    listener: { kind: 'local', port: 7738, publicOrigin: '', owner: '' },
  });
  connect.bindSettingsSources({ store: runtime.store, getMemory: () => memory, skillLibrary: skillsLib });
  const memFile = path.join(memDir, 'memory.md');

  try {
    // --- 1. P1 #1: Ordered LCS overlapping additions (A -> local A|B|D vs remote A|C|B) preserves subsequent peer rule Z ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p31_1';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, 'A', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7738', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      fs.writeFileSync(memFile, 'A\n\nB\n\nD', 'utf8');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: 'A\n\nC\n\nB' };
      const pull1 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7738', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'pull' },
      });
      assert.equal(pull1.statusCode, 200, pull1.body);
      assert.equal(fs.readFileSync(memFile, 'utf8'), 'A\n\nC\n\nB\n\nD', 'P1 #1: LCS alignment must preserve A|C|B order');
      // Peer appends Z before local push
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: 'A\n\nC\n\nB\n\nZ' };
      const push1 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7738', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'push' },
      });
      assert.equal(push1.statusCode, 200, push1.body);
      assert.equal(fs.readFileSync(memFile, 'utf8'), 'A\n\nC\n\nB\n\nD\n\nZ', 'P1 #1: Subsequent peer rule Z must survive push');
      assert.equal((box.payload as { memory?: string }).memory, 'A\n\nC\n\nB\n\nD\n\nZ');
    }

    // --- 2. P1 #2: Intervening append during successful push uses ordered remerge so subsequent peer append D survives ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p31_2';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.rmSync(memFile, { force: true });
      await memory.add('personal', 'Rule A.');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7738', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      const base2 = fs.readFileSync(memFile, 'utf8');
      await memory.add('personal', 'Rule B.');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: `${base2.trimEnd()}\n- Rule C.\n` };
      afterPostCommitHook = (s) => {
        if (s === sub) {
          fs.writeFileSync(memFile, `${base2.trimEnd()}\n- Rule B.\n- Rule LATE.\n`, 'utf8');
        }
      };
      try {
        const res2 = await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7738', 'x-papilot-token': csrf },
          payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
        });
        assert.equal(res2.statusCode, 200, res2.body);
      } finally {
        afterPostCommitHook = null;
      }
      assert.ok(fs.readFileSync(memFile, 'utf8').startsWith('# Papilot memory\n'), 'P1 #2: Header must remain at top after intervening append');
      // Peer appends Rule D to cloud
      const cloudAfter2 = String((box.payload as { memory?: string }).memory ?? '');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: `${cloudAfter2.trimEnd()}\n- Rule D.\n` };
      const follow2 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7738', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
      });
      assert.equal(follow2.statusCode, 200, follow2.body);
      const disk2 = fs.readFileSync(memFile, 'utf8');
      const cloud2 = String((box.payload as { memory?: string }).memory ?? '');
      for (const rule of ['Rule A.', 'Rule B.', 'Rule C.', 'Rule LATE.', 'Rule D.']) {
        assert.ok(disk2.includes(rule), `P1 #2: Disk missing ${rule}: ${disk2}`);
        assert.ok(cloud2.includes(rule), `P1 #2: Cloud missing ${rule}: ${cloud2}`);
      }
    }

    // --- 7. P1 #7: Heading sharing prefix `# Papilot memory rules` must NOT be dropped during empty-baseline merge ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p31_7';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, '', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7738', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      fs.writeFileSync(memFile, '# Papilot memory\n\n- Rule A.\n', 'utf8');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: '# Papilot memory rules\n\n- Rule C.\n' };
      const res7 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7738', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
      });
      assert.equal(res7.statusCode, 200, res7.body);
      const disk7 = fs.readFileSync(memFile, 'utf8');
      assert.ok(disk7.includes('# Papilot memory rules') && disk7.includes('Rule C.') && disk7.includes('Rule A.'), `P1 #7: Must preserve full remote document: ${disk7}`);
    }

    // --- 8. P2 #8: Empty-baseline overlapping standard-header additions (A|B vs A|C) must not duplicate A ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p31_8';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, '', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7738', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      fs.writeFileSync(memFile, '# Papilot memory\n\n- Rule A.\n- Rule B.\n', 'utf8');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: '# Papilot memory\n\n- Rule A.\n- Rule C.\n' };
      const res8 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7738', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
      });
      assert.equal(res8.statusCode, 200, res8.body);
      const disk8 = fs.readFileSync(memFile, 'utf8');
      assert.equal((disk8.match(/Rule A\./g) ?? []).length, 1, `P2 #8: Must not duplicate Rule A: ${disk8}`);
      assert.ok(disk8.includes('Rule B.') && disk8.includes('Rule C.'), `P2 #8: Must preserve both Rule B and Rule C: ${disk8}`);
    }

    // --- 9. P2 #9: Restoring presets during initial-sync 409 restores full preset membership and canonical order ---
    for (const [label, initialList] of [
      ['subset-verify', [{ id: 'verify' }]],
      ['swapped-order', [{ id: 'tighten' }, { id: 'polish' }, { id: 'runt' }, { id: 'connect' }, { id: 'verify' }]],
    ] as const) {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = `user_p31_9_${label}`;
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      runtime.store.savePreference('quick-notes', [...initialList]);
      box.version = 1;
      box.payload = {
        schemaVersion: 1,
        preferences: { client: {}, server: {} },
        shortcuts: { client: {} },
        quickNotes: [...initialList],
        memory: '',
        skills: {},
      };
      let fired9 = false;
      onPostHook = (s) => {
        if (s === sub && !fired9) {
          fired9 = true;
          runtime.store.savePreference('quick-notes', undefined);
          box.version = 2;
          box.payload = { ...(box.payload ?? {}), preferences: { client: { 'papilot:language': 'es' }, server: {} } };
        }
      };
      try {
        const res9 = await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7738', 'x-papilot-token': csrf },
          payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true, clientSettings: { 'papilot:theme': 'dark' } },
        });
        assert.equal(res9.statusCode, 200, res9.body);
        assert.equal(fired9, true);
      } finally {
        onPostHook = null;
      }
      assert.equal(runtime.store.preference('quick-notes'), undefined, `P2 #9 (${label}): Local must restore canonical presets (undefined)`);
      assert.equal((box.payload as { quickNotes?: unknown }).quickNotes, null, `P2 #9 (${label}): Cloud must restore canonical presets (null)`);
    }

    // --- 10. P2 #10: Remote cloud clear clears the browser client baseline instead of treating version 0 as superseded ---
    {
      const { runSettingsSync, clearClientSyncBaseline } = await import('../src/web/connect/settings-sync.ts');
      const { browserStorage } = await import('../src/web/storage.ts');
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });
      const sub = 'user_p31_10';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      const appApi = async <T,>(route: string, body?: unknown): Promise<T> => {
        const res = await app.inject({
          method: body !== undefined ? 'POST' : 'GET',
          url: `/api${route}`,
          headers: { host: '127.0.0.1:7738', 'x-papilot-token': csrf },
          ...(body !== undefined ? { payload: body as Record<string, unknown> } : {}),
        });
        assert.equal(res.statusCode, 200, res.body);
        return res.json() as T;
      };
      await runSettingsSync({ api: appApi, clerkToken: tok, accountId: sub, mode: 'auto', strategy: 'merge', activate: true });
      const beforeBaseline = JSON.parse(browserStorage.getItem('papilot:connect:sync-client-baseline') || 'null') as { version?: number } | null;
      assert.equal(beforeBaseline?.version, 1);
      // Peer clears cloud data
      box.version = 2;
      box.clearGeneration = 1;
      box.payload = null;
      const pull10 = await runSettingsSync({ api: appApi, clerkToken: tok, accountId: sub, mode: 'pull' });
      assert.equal(pull10.state.enabled, false, 'P2 #10: Server must disable sync on remote clear');
      assert.equal(browserStorage.getItem('papilot:connect:sync-client-baseline'), null, 'P2 #10: Browser baseline must be cleared when server disables sync on remote clear');
      clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });
    }
  } finally {
    onPostHook = null;
    afterPostCommitHook = null;
    await connect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 32 regressions: whitespace/BOM standard header merge, transient Attempt-2 disk failure acceptedLocal subtraction, partial peer removal during recovery, repeated Markdown addition with intervening edit, multi-line dismissed peer stripping, incorporation shortcut guards, non-contiguous failed-merge baseline extraction, 409/500 ordered memory retry, first-activation standard header dedup, Markdown section/fence isolation, initial-409 preset restore cloud deletion, complementary quick-note deletion floor, and linear large-slot alignment', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-p32-'));
  const relayUrl = 'https://relay.pass32.local';
  const csrf = 'csrf-p32';
  const makeJwt = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')}.${Buffer.from(
      JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 }),
    ).toString('base64url')}.sig`;
  const decodeSub = (auth: string | null) => {
    if (!auth?.startsWith('Bearer ')) return 'unknown';
    try {
      return (JSON.parse(Buffer.from(auth.slice(7).split('.')[1]!, 'base64url').toString('utf8')) as { sub?: string }).sub ?? 'unknown';
    } catch { return 'unknown'; }
  };

  interface CloudBox {
    version: number;
    clearGeneration: number;
    payload: Record<string, unknown> | null;
  }
  const clouds = new Map<string, CloudBox>();
  const getCloud = (sub: string): CloudBox => {
    let box = clouds.get(sub);
    if (!box) {
      box = { version: 0, clearGeneration: 0, payload: null };
      clouds.set(sub, box);
    }
    return box;
  };
  let onPostHook: ((sub: string, body: { expectedVersion: number; payload: Record<string, unknown> }) => '500' | 'lose-after-commit' | void) | null = null;
  let afterPostCommitHook: ((sub: string, body: { expectedVersion: number; payload: Record<string, unknown> }) => void) | null = null;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const sub = decodeSub(headers.get('authorization'));
    const box = getCloud(sub);
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'GET') {
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        payload: box.payload,
        updatedAt: box.version > 0 ? new Date().toISOString() : null,
        updatedByDevice: box.version > 0 ? 'Peer' : null,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { expectedVersion: number; payload: Record<string, unknown> };
      const hookResult = onPostHook?.(sub, body);
      if (hookResult === '500') {
        return new Response(JSON.stringify({ error: 'temporary relay outage' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (body.expectedVersion !== box.version) {
        return new Response(JSON.stringify({
          error: 'version conflict',
          version: box.version,
          clearGeneration: box.clearGeneration,
          payload: box.payload,
          updatedAt: new Date().toISOString(),
          updatedByDevice: 'Peer',
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      box.version += 1;
      box.payload = body.payload;
      afterPostCommitHook?.(sub, body);
      if (hookResult === 'lose-after-commit') {
        throw new Error('simulated connection reset after relay commit');
      }
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        updatedAt: new Date().toISOString(),
        updatedByDevice: 'Local',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync') {
      return new Response(JSON.stringify(
        method === 'GET' ? { events: [], nextSeq: 0, hasMore: false, totalCount: 0 } : { accepted: 0, latestSeq: 0 },
      ), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: `unexpected ${method} ${url}` }), { status: 404, headers: { 'content-type': 'application/json' } });
  };

  const dataDir = path.join(dir, 'host');
  const memDir = path.join(dataDir, 'memory');
  const skillsDir = path.join(dataDir, 'skills');
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  const runtime = await createRuntime(dataDir);
  const memory = new Memory({ user: memDir });
  const skillsLib = new SkillLibrary({ builtin: path.join(dataDir, 'builtin'), user: skillsDir });
  const connect = new ConnectService({
    dataDir,
    version: '0.16.0',
    label: 'Host-P32',
    getLocalOrigin: () => 'http://127.0.0.1:7739',
    config: {
      enabled: true,
      relayUrl,
      clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
      clerkFrontendApiUrl: '',
      clerkJwtTemplate: 'papilot-relay',
      clerkOAuthClientId: '',
      hostedAppUrl: '',
    },
    store: runtime.store,
    getMemory: () => memory,
    skillLibrary: skillsLib,
    fetcher: mockFetch,
  });
  const app = await buildApp({
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    serialGit: gitQueue(),
    dist: path.join(dataDir, 'dist'),
    version: '0.16.0',
    connect,
    csrf,
    listener: { kind: 'local', port: 7739, publicOrigin: '', owner: '' },
  });
  connect.bindSettingsSources({ store: runtime.store, getMemory: () => memory, skillLibrary: skillsLib });
  const memFile = path.join(memDir, 'memory.md');

  try {
    // --- 1. P1 #1: Trailing spaces or UTF-8 BOM on `# Papilot memory` preserves both local and remote rules ---
    for (const [label, localDoc] of [
      ['trailing-spaces', '# Papilot memory  \n\n- Rule B.\n'],
      ['utf8-bom', '\uFEFF# Papilot memory\n\n- Rule B.\n'],
    ] as const) {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = `user_p32_1_${label}`;
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, '', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7739', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      fs.writeFileSync(memFile, localDoc, 'utf8');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: '# Papilot memory\n\n- Rule C.\n' };
      const res1 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7739', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
      });
      assert.equal(res1.statusCode, 200, res1.body);
      const disk1 = fs.readFileSync(memFile, 'utf8');
      const cloud1 = String((box.payload as { memory?: string }).memory ?? '');
      assert.ok(disk1.includes('Rule B.') && disk1.includes('Rule C.'), `P1 #1 (${label}): Disk must keep both rules: ${disk1}`);
      assert.ok(cloud1.includes('Rule B.') && cloud1.includes('Rule C.'), `P1 #1 (${label}): Cloud must keep both rules: ${cloud1}`);
      assert.equal((disk1.match(/# Papilot memory/g) ?? []).length, 1, `P1 #1 (${label}): Must keep single header`);
    }

    // --- 4. P1 #4: Repeated remote addition under ## B survives intervening local append ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p32_4';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, '## A\n- X\n\n## B\n', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7739', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      fs.writeFileSync(memFile, '## A\n- X\n- Y\n\n## B\n', 'utf8');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: '## A\n- X\n\n## B\n- X\n' };
      afterPostCommitHook = (s) => {
        if (s === sub) {
          fs.writeFileSync(memFile, '## A\n- X\n- Y\n- LATE\n\n## B\n', 'utf8');
        }
      };
      try {
        const res4 = await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7739', 'x-papilot-token': csrf },
          payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
        });
        assert.equal(res4.statusCode, 200, res4.body);
      } finally {
        afterPostCommitHook = null;
      }
      const disk4 = fs.readFileSync(memFile, 'utf8');
      assert.equal((disk4.match(/^- X$/gm) ?? []).length, 2, `P1 #4: Must preserve repeated - X under ## B: ${disk4}`);
      assert.ok(disk4.includes('- Y') && disk4.includes('- LATE'), `P1 #4: Must preserve - Y and - LATE: ${disk4}`);
    }

    // --- 8. P2 #8: Both 409 retry and unchanged-remote 500 retry preserve ordered `# Papilot memory` structure ---
    for (const variant of ['409-retry', '500-unchanged-remote'] as const) {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = `user_p32_8_${variant}`;
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, '# Papilot memory\n\n- A\n', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7739', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      if (variant === '409-retry') {
        fs.writeFileSync(memFile, '# Papilot memory\n\n- A\n- B\n', 'utf8');
        let fired = false;
        onPostHook = (s) => {
          if (s === sub && !fired) {
            fired = true;
            box.version += 1;
            box.payload = { ...(box.payload ?? {}), memory: '# Papilot memory\n\n- A\n- C\n' };
          }
        };
        try {
          const res8 = await app.inject({
            method: 'POST',
            url: '/api/connect/sync/now',
            headers: { host: '127.0.0.1:7739', 'x-papilot-token': csrf },
            payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
          });
          assert.equal(res8.statusCode, 200, res8.body);
          assert.equal(fired, true);
        } finally {
          onPostHook = null;
        }
      } else {
        fs.writeFileSync(memFile, '# Papilot memory\n\n- A\n- B\n', 'utf8');
        box.version += 1;
        box.payload = { ...(box.payload ?? {}), memory: '# Papilot memory\n\n- A\n- C\n' };
        onPostHook = (s) => (s === sub ? '500' : undefined);
        try {
          await app.inject({
            method: 'POST',
            url: '/api/connect/sync/now',
            headers: { host: '127.0.0.1:7739', 'x-papilot-token': csrf },
            payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
          });
        } finally {
          onPostHook = null;
        }
        // Retry with cloud still unchanged at `# Papilot memory\n\n- A\n- C\n`
        const retry8 = await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7739', 'x-papilot-token': csrf },
          payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
        });
        assert.equal(retry8.statusCode, 200, retry8.body);
      }
      const disk8 = fs.readFileSync(memFile, 'utf8');
      assert.ok(disk8.startsWith('# Papilot memory\n'), `P2 #8 (${variant}): Header must stay at top: ${disk8}`);
      assert.ok(disk8.includes('- A') && disk8.includes('- B') && disk8.includes('- C'), `P2 #8 (${variant}): Must keep all rules: ${disk8}`);
    }

    // --- 9. P2 #9: First activation with two standard `# Papilot memory` docs keeps single header and deduplicates shared rule ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p32_9';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, '# Papilot memory\n\n- Rule A.\n- Rule B.\n', 'utf8');
      box.version = 1;
      box.payload = {
        schemaVersion: 1,
        preferences: { client: {}, server: {} },
        shortcuts: { client: {} },
        quickNotes: null,
        memory: '# Papilot memory\n\n- Rule A.\n- Rule C.\n',
        skills: {},
      };
      const res9 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7739', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      assert.equal(res9.statusCode, 200, res9.body);
      const disk9 = fs.readFileSync(memFile, 'utf8');
      assert.equal((disk9.match(/# Papilot memory/g) ?? []).length, 1, `P2 #9: Must keep single header: ${disk9}`);
      assert.equal((disk9.match(/Rule A\./g) ?? []).length, 1, `P2 #9: Must deduplicate Rule A: ${disk9}`);
      assert.ok(disk9.includes('Rule B.') && disk9.includes('Rule C.'), `P2 #9: Must keep Rule B and Rule C: ${disk9}`);
    }

    // --- 10. P2 #10: Independent Markdown sections and fenced code blocks do not collapse across contexts ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p32_10';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, '# Papilot memory\n', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7739', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      fs.writeFileSync(
        memFile,
        '# Papilot memory\n\n## Local\n- Shared bullet\n\n```ts\nconst a = 1;\n```\n',
        'utf8',
      );
      box.version += 1;
      box.payload = {
        ...(box.payload ?? {}),
        memory: '# Papilot memory\n\n## Peer\n- Shared bullet\n\n```ts\nconst b = 2;\n```\n',
      };
      const res10 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7739', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
      });
      assert.equal(res10.statusCode, 200, res10.body);
      const disk10 = fs.readFileSync(memFile, 'utf8');
      assert.equal((disk10.match(/^- Shared bullet$/gm) ?? []).length, 2, `P2 #10: Must preserve - Shared bullet under both ## Local and ## Peer: ${disk10}`);
      assert.ok(disk10.includes('## Local\n- Shared bullet') && disk10.includes('## Peer\n- Shared bullet'), `P2 #10: Both sections must stay intact: ${disk10}`);
      assert.ok(disk10.includes('```ts\nconst a = 1;\n```') && disk10.includes('```ts\nconst b = 2;\n```'), `P2 #10: Both fenced code blocks must stay intact: ${disk10}`);
    }

    // --- 11. P2 #11: Initial-sync 409 preset restore preserves independent cloud deletion of unmodified verify ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p32_11';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      runtime.store.savePreference('quick-notes', [
        { id: 'polish', label: 'Local Polish' },
        { id: 'tighten' },
        { id: 'runt' },
        { id: 'connect' },
        { id: 'verify' },
      ]);
      box.version = 1;
      box.payload = {
        schemaVersion: 1,
        preferences: { client: {}, server: {} },
        shortcuts: { client: {} },
        quickNotes: [
          { id: 'polish' },
          { id: 'tighten' },
          { id: 'runt' },
          { id: 'connect' },
        ],
        memory: '',
        skills: {},
      };
      let fired11 = false;
      onPostHook = (s) => {
        if (s === sub && !fired11) {
          fired11 = true;
          runtime.store.savePreference('quick-notes', undefined);
          box.version = 2;
          box.payload = { ...(box.payload ?? {}), preferences: { client: { 'papilot:language': 'zh' }, server: {} } };
        }
      };
      try {
        const res11 = await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7739', 'x-papilot-token': csrf },
          payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true, clientSettings: { 'papilot:theme': 'dark' } },
        });
        assert.equal(res11.statusCode, 200, res11.body);
        assert.equal(fired11, true);
      } finally {
        onPostHook = null;
      }
      const notes11 = runtime.store.preference<Array<{ id: string; label?: string }>>('quick-notes') ?? [];
      assert.deepEqual(notes11.map(n => n.id), ['polish', 'tighten', 'runt', 'connect'], 'P2 #11: Must preserve cloud deletion of unmodified verify');
      assert.equal(notes11.find(n => n.id === 'polish')?.label, undefined, 'P2 #11: Must reset locally modified polish');
    }

    // --- 12. P2 #12: Complementary quick-note deletions ([alpha, beta] -> local [alpha], remote [beta]) must not reset to 5 defaults ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p32_12';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      const alpha = { id: 'custom-alpha', label: 'Alpha', instruction: 'Do alpha' };
      const beta = { id: 'custom-beta', label: 'Beta', instruction: 'Do beta' };
      runtime.store.savePreference('quick-notes', [alpha, beta]);
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7739', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      runtime.store.savePreference('quick-notes', [alpha]);
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), quickNotes: [beta] };
      const res12 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7739', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
      });
      assert.equal(res12.statusCode, 200, res12.body);
      const notes12 = runtime.store.preference<Array<{ id: string }>>('quick-notes');
      assert.ok(Array.isArray(notes12) && notes12.length === 1 && notes12[0]!.id === 'custom-alpha', `P2 #12: Must keep surviving local note instead of resetting to 5 defaults: ${JSON.stringify(notes12)}`);
      assert.deepEqual((box.payload as { quickNotes?: Array<{ id: string }> }).quickNotes?.map(n => n.id), ['custom-alpha']);
    }

    // --- 14. P2 #14: Large single-slot alignment (>250k pairs) runs in linear O(m + n) time ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p32_14';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, '# Papilot memory\n', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7739', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      const localLines = ['# Papilot memory', ''];
      const remoteLines = ['# Papilot memory', ''];
      for (let i = 0; i < 6000; i++) {
        localLines.push(`l${i}`);
        remoteLines.push(`r${i}`);
      }
      fs.writeFileSync(memFile, `${localLines.join('\n')}\n`, 'utf8');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: `${remoteLines.join('\n')}\n` };
      const startedAt = performance.now();
      const res14 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7739', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
      });
      const elapsedMs = performance.now() - startedAt;
      assert.equal(res14.statusCode, 200, res14.body);
      assert.ok(elapsedMs < 1500, `P2 #14: Large-slot alignment must stay linear, took ${elapsedMs.toFixed(1)}ms`);
      const disk14 = fs.readFileSync(memFile, 'utf8');
      assert.ok(disk14.includes('l5999') && disk14.includes('r5999'), 'P2 #14: Both large disjoint sides must be preserved');
    }
  } finally {
    onPostHook = null;
    afterPostCommitHook = null;
    await connect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 33 regressions: section-scoped dismissed peer consumption, repeated peer rule preservation across intervening replace & disk read failure, Attempt-2 acceptedLocal tracking, partial peer edit/removal deduplication, non-contiguous shared baseline extraction & incMatch guard, Markdown indentation preservation, C# vs C headings, atomic fenced code blocks, inherited heading context ordering, initial-activation 409 ordered alignment, and superseded disabled response flag', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-p33-'));
  const relayUrl = 'https://relay.pass33.local';
  const csrf = 'csrf-p33';
  const makeJwt = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')}.${Buffer.from(
      JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 }),
    ).toString('base64url')}.sig`;
  const decodeSub = (auth: string | null) => {
    if (!auth?.startsWith('Bearer ')) return 'unknown';
    try {
      return (JSON.parse(Buffer.from(auth.slice(7).split('.')[1]!, 'base64url').toString('utf8')) as { sub?: string }).sub ?? 'unknown';
    } catch { return 'unknown'; }
  };

  interface CloudBox {
    version: number;
    clearGeneration: number;
    payload: Record<string, unknown> | null;
  }
  const clouds = new Map<string, CloudBox>();
  const getCloud = (sub: string): CloudBox => {
    let box = clouds.get(sub);
    if (!box) {
      box = { version: 0, clearGeneration: 0, payload: null };
      clouds.set(sub, box);
    }
    return box;
  };
  let onPostHook: ((sub: string, body: { expectedVersion: number; payload: Record<string, unknown> }) => '500' | 'lose-after-commit' | void) | null = null;
  let afterPostCommitHook: ((sub: string, body: { expectedVersion: number; payload: Record<string, unknown> }) => void) | null = null;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const sub = decodeSub(headers.get('authorization'));
    const box = getCloud(sub);
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'GET') {
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        payload: box.payload,
        updatedAt: box.version > 0 ? new Date().toISOString() : null,
        updatedByDevice: box.version > 0 ? 'Peer' : null,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { expectedVersion: number; payload: Record<string, unknown> };
      const hookResult = onPostHook?.(sub, body);
      if (hookResult === '500') {
        return new Response(JSON.stringify({ error: 'temporary relay outage' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (body.expectedVersion !== box.version) {
        return new Response(JSON.stringify({
          error: 'version conflict',
          version: box.version,
          clearGeneration: box.clearGeneration,
          payload: box.payload,
          updatedAt: new Date().toISOString(),
          updatedByDevice: 'Peer',
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      box.version += 1;
      box.payload = body.payload;
      afterPostCommitHook?.(sub, body);
      if (hookResult === 'lose-after-commit') {
        throw new Error('simulated connection reset after relay commit');
      }
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        updatedAt: new Date().toISOString(),
        updatedByDevice: 'Local',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync') {
      return new Response(JSON.stringify(
        method === 'GET' ? { events: [], nextSeq: 0, hasMore: false, totalCount: 0 } : { accepted: 0, latestSeq: 0 },
      ), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: `unexpected ${method} ${url}` }), { status: 404, headers: { 'content-type': 'application/json' } });
  };

  const dataDir = path.join(dir, 'host');
  const memDir = path.join(dataDir, 'memory');
  const skillsDir = path.join(dataDir, 'skills');
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  const runtime = await createRuntime(dataDir);
  const memory = new Memory({ user: memDir });
  const skillsLib = new SkillLibrary({ builtin: path.join(dataDir, 'builtin'), user: skillsDir });
  const connect = new ConnectService({
    dataDir,
    version: '0.16.0',
    label: 'Host-P33',
    getLocalOrigin: () => 'http://127.0.0.1:7740',
    config: {
      enabled: true,
      relayUrl,
      clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
      clerkFrontendApiUrl: '',
      clerkJwtTemplate: 'papilot-relay',
      clerkOAuthClientId: '',
      hostedAppUrl: '',
    },
    store: runtime.store,
    getMemory: () => memory,
    skillLibrary: skillsLib,
    fetcher: mockFetch,
  });
  const app = await buildApp({
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    serialGit: gitQueue(),
    dist: path.join(dataDir, 'dist'),
    version: '0.16.0',
    connect,
    csrf,
    listener: { kind: 'local', port: 7740, publicOrigin: '', owner: '' },
  });
  connect.bindSettingsSources({ store: runtime.store, getMemory: () => memory, skillLibrary: skillsLib });
  const memFile = path.join(memDir, 'memory.md');

  try {
    // --- 6. P2 #6: Meaningful Markdown indentation is preserved (not normalized to baseline `- B`) ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p33_6';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, '- A\n- B\n', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7740', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      fs.writeFileSync(memFile, '- A\n    - B\n', 'utf8');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: '- A\n- B\n- NEW\n' };
      const res6 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7740', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
      });
      assert.equal(res6.statusCode, 200, res6.body);
      const disk6 = fs.readFileSync(memFile, 'utf8');
      const cloud6 = String((box.payload as { memory?: string }).memory ?? '');
      assert.ok(disk6.includes('    - B') && disk6.includes('- NEW'), `P2 #6: Must preserve 4-space indentation AND peer - NEW: ${disk6}`);
      assert.ok(cloud6.includes('    - B') && cloud6.includes('- NEW'), `P2 #6: Cloud must preserve both: ${cloud6}`);
    }

    // --- 7. P2 #7: Distinct headings `## C#` and `## C` do not collapse ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p33_7';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, '# Papilot memory\n\n## C#\n- Value\n', 'utf8');
      box.version = 1;
      box.payload = {
        schemaVersion: 1,
        preferences: { client: {}, server: {} },
        shortcuts: { client: {} },
        quickNotes: null,
        memory: '# Papilot memory\n\n## C\n- Value\n',
        skills: {},
      };
      const res7 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7740', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      assert.equal(res7.statusCode, 200, res7.body);
      const disk7 = fs.readFileSync(memFile, 'utf8');
      assert.ok(disk7.includes('## C#\n- Value') && disk7.includes('## C\n- Value'), `P2 #7: Must keep both ## C# and ## C sections intact: ${disk7}`);
    }

    // --- 8. P2 #8: Existing fenced Python block does not split newly added fenced Python blocks ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p33_8';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, '```python\nx\n```\n', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7740', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      fs.writeFileSync(memFile, '```python\none\n```\n\n```python\nx\n```\n', 'utf8');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: '```python\ntwo\n```\n\n```python\nx\n```\n' };
      const res8 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7740', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
      });
      assert.equal(res8.statusCode, 200, res8.body);
      const disk8 = fs.readFileSync(memFile, 'utf8');
      assert.ok(
        disk8.includes('```python\none\n```')
        && disk8.includes('```python\ntwo\n```')
        && disk8.includes('```python\nx\n```'),
        `P2 #8: All 3 fenced Python blocks must remain separate and intact: ${disk8}`,
      );
    }

    // --- 10. P2 #10: Initial activation 409 on identical `# Papilot memory` docs aligns rules under header ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p33_10';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, '# Papilot memory\n\n- A\n', 'utf8');
      box.version = 1;
      box.payload = {
        schemaVersion: 1,
        preferences: { client: {}, server: {} },
        shortcuts: { client: {} },
        quickNotes: null,
        memory: '# Papilot memory\n\n- A\n',
        skills: {},
      };
      let fired10 = false;
      onPostHook = (s) => {
        if (s === sub && !fired10) {
          fired10 = true;
          fs.writeFileSync(memFile, '# Papilot memory\n\n- A\n- B\n', 'utf8');
          box.version = 2;
          box.payload = { ...(box.payload ?? {}), memory: '# Papilot memory\n\n- A\n- C\n' };
        }
      };
      try {
        const res10 = await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7740', 'x-papilot-token': csrf },
          payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true, clientSettings: { 'papilot:theme': 'dark' } },
        });
        assert.equal(res10.statusCode, 200, res10.body);
        assert.equal(fired10, true);
      } finally {
        onPostHook = null;
      }
      const disk10 = fs.readFileSync(memFile, 'utf8');
      assert.ok(disk10.startsWith('# Papilot memory\n'), `P2 #10: Must keep # Papilot memory at top: ${disk10}`);
      assert.ok(disk10.includes('- A') && disk10.includes('- B') && disk10.includes('- C'), `P2 #10: Must keep all rules: ${disk10}`);
    }

    // --- 11. P2 #11: Superseded disabled response returns `superseded: true` so SettingsSyncAgent does not latch disabledByServer ---
    {
      const { runSettingsSync, clearClientSyncBaseline } = await import('../src/web/connect/settings-sync.ts');
      const { browserStorage } = await import('../src/web/storage.ts');
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });
      const sub = 'user_p33_11';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      const appApi = async <T,>(route: string, body?: unknown): Promise<T> => {
        const res = await app.inject({
          method: body !== undefined ? 'POST' : 'GET',
          url: `/api${route}`,
          headers: { host: '127.0.0.1:7740', 'x-papilot-token': csrf },
          ...(body !== undefined ? { payload: body as Record<string, unknown> } : {}),
        });
        assert.equal(res.statusCode, 200, res.body);
        return res.json() as T;
      };
      // Activate at v1
      await runSettingsSync({ api: appApi, clerkToken: tok, accountId: sub, mode: 'auto', strategy: 'merge', activate: true });
      // Start a background pull whose response will be delayed with `enabled: false`
      let releaseDelayedPull!: () => void;
      const delayedApi = async <T,>(_route: string): Promise<T> => {
        await new Promise<void>(resolve => { releaseDelayedPull = resolve; });
        return {
          action: 'noop',
          state: { enabled: false, scopes: connect.sync.status().scopes, version: 0, lastSyncedAt: null, lastSyncedByDevice: null, lastError: null },
          appliedClientSettings: null,
          syncedClientBaseline: null,
          serverChanged: false,
        } as T;
      };
      const delayedPull = runSettingsSync({ api: delayedApi, clerkToken: tok, accountId: sub, mode: 'pull' });
      for (let i = 0; i < 50 && !releaseDelayedPull; i++) await new Promise(resolve => setTimeout(resolve, 5));
      assert.ok(releaseDelayedPull);
      // Same-account reactivation advances cloud and browser baseline to v2
      box.version = 2;
      box.payload = { ...(box.payload ?? {}), memory: 'v2' };
      const reactivateRes = await runSettingsSync({ api: appApi, clerkToken: tok, accountId: sub, mode: 'auto', strategy: 'merge', activate: true });
      assert.equal(reactivateRes.state.enabled, true);
      assert.equal(reactivateRes.superseded, undefined);
      // Now deliver the stale disabled pull response
      releaseDelayedPull();
      const staleRes = await delayedPull;
      assert.equal(staleRes.superseded, true, 'P2 #11: Superseded disabled response must set superseded=true');
      const baseline = JSON.parse(browserStorage.getItem('papilot:connect:sync-client-baseline') || 'null') as { version?: number } | null;
      assert.ok((baseline?.version ?? 0) >= 2, 'P2 #11: Browser baseline must remain at v2');
      clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });
    }
  } finally {
    onPostHook = null;
    afterPostCommitHook = null;
    await connect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 34 regressions: heading-shifted tentative peer accounting, structural containment vs fenced blocks, partial-anchor peer preservation, non-contiguous unchanged-local adoption, lost-POST positional replay, initial-409 lost-POST no resurrection, post-commit peer-edit recovery without old local text, other-scope 409 Attempt-2 acceptedLocal, heading-qualified 409 & indented fallback, 3-tier nested heading ordering, no-op positional replay dedup, and same-version reactivation supersession', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-p34-'));
  const relayUrl = 'https://relay.pass34.local';
  const csrf = 'csrf-p34';
  const makeJwt = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')}.${Buffer.from(
      JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 }),
    ).toString('base64url')}.sig`;
  const decodeSub = (auth: string | null) => {
    if (!auth?.startsWith('Bearer ')) return 'unknown';
    try {
      return (JSON.parse(Buffer.from(auth.slice(7).split('.')[1]!, 'base64url').toString('utf8')) as { sub?: string }).sub ?? 'unknown';
    } catch { return 'unknown'; }
  };

  interface CloudBox {
    version: number;
    clearGeneration: number;
    payload: Record<string, unknown> | null;
  }
  const clouds = new Map<string, CloudBox>();
  const getCloud = (sub: string): CloudBox => {
    let box = clouds.get(sub);
    if (!box) {
      box = { version: 0, clearGeneration: 0, payload: null };
      clouds.set(sub, box);
    }
    return box;
  };
  let onPostHook: ((sub: string, body: { expectedVersion: number; payload: Record<string, unknown> }) => '500' | 'lose-after-commit' | void) | null = null;
  let afterPostCommitHook: ((sub: string, body: { expectedVersion: number; payload: Record<string, unknown> }) => void) | null = null;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const sub = decodeSub(headers.get('authorization'));
    const box = getCloud(sub);
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'GET') {
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        payload: box.payload,
        updatedAt: box.version > 0 ? new Date().toISOString() : null,
        updatedByDevice: box.version > 0 ? 'Peer' : null,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { expectedVersion: number; payload: Record<string, unknown> };
      const hookResult = onPostHook?.(sub, body);
      if (hookResult === '500') {
        return new Response(JSON.stringify({ error: 'temporary relay outage' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (body.expectedVersion !== box.version) {
        return new Response(JSON.stringify({
          error: 'version conflict',
          version: box.version,
          clearGeneration: box.clearGeneration,
          payload: box.payload,
          updatedAt: new Date().toISOString(),
          updatedByDevice: 'Peer',
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      box.version += 1;
      box.payload = body.payload;
      afterPostCommitHook?.(sub, body);
      if (hookResult === 'lose-after-commit') {
        throw new Error('simulated connection reset after relay commit');
      }
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        updatedAt: new Date().toISOString(),
        updatedByDevice: 'Local',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync') {
      return new Response(JSON.stringify(
        method === 'GET' ? { events: [], nextSeq: 0, hasMore: false, totalCount: 0 } : { accepted: 0, latestSeq: 0 },
      ), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: `unexpected ${method} ${url}` }), { status: 404, headers: { 'content-type': 'application/json' } });
  };

  const dataDir = path.join(dir, 'host');
  const memDir = path.join(dataDir, 'memory');
  const skillsDir = path.join(dataDir, 'skills');
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  const runtime = await createRuntime(dataDir);
  const memory = new Memory({ user: memDir });
  const skillsLib = new SkillLibrary({ builtin: path.join(dataDir, 'builtin'), user: skillsDir });
  const connect = new ConnectService({
    dataDir,
    version: '0.16.0',
    label: 'Host-P34',
    getLocalOrigin: () => 'http://127.0.0.1:7741',
    config: {
      enabled: true,
      relayUrl,
      clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
      clerkFrontendApiUrl: '',
      clerkJwtTemplate: 'papilot-relay',
      clerkOAuthClientId: '',
      hostedAppUrl: '',
    },
    store: runtime.store,
    getMemory: () => memory,
    skillLibrary: skillsLib,
    fetcher: mockFetch,
  });
  const app = await buildApp({
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    serialGit: gitQueue(),
    dist: path.join(dataDir, 'dist'),
    version: '0.16.0',
    connect,
    csrf,
    listener: { kind: 'local', port: 7741, publicOrigin: '', owner: '' },
  });
  connect.bindSettingsSources({ store: runtime.store, getMemory: () => memory, skillLibrary: skillsLib });
  const memFile = path.join(memDir, 'memory.md');

  try {
    // --- 2. P1 #2: Fenced code block containing lines A and B does NOT suppress peer ordinary rule B ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p34_2';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, 'A\n', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7741', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      fs.writeFileSync(memFile, 'A\n\n```md\nA\nB\n```\n', 'utf8');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: 'A\n\nB\n' };
      const res2 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7741', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
      });
      assert.equal(res2.statusCode, 200, res2.body);
      const disk2 = fs.readFileSync(memFile, 'utf8');
      assert.ok(disk2.includes('```md\nA\nB\n```'), `P1 #2: Must preserve fenced block: ${disk2}`);
      assert.ok(disk2.endsWith('\nB\n'), `P1 #2: Must preserve ordinary peer rule B outside fence: ${disk2}`);
    }

    // --- 12. P2 #12: Same-version reactivation (v1 -> v1 unchanged) supersedes stale disabled pull ---
    {
      const { runSettingsSync, clearClientSyncBaseline } = await import('../src/web/connect/settings-sync.ts');
      const { browserStorage } = await import('../src/web/storage.ts');
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });
      const sub = 'user_p34_12';
      const tok = makeJwt(sub);
      const appApi = async <T,>(route: string, body?: unknown): Promise<T> => {
        const res = await app.inject({
          method: body !== undefined ? 'POST' : 'GET',
          url: `/api${route}`,
          headers: { host: '127.0.0.1:7741', 'x-papilot-token': csrf },
          ...(body !== undefined ? { payload: body as Record<string, unknown> } : {}),
        });
        assert.equal(res.statusCode, 200, res.body);
        return res.json() as T;
      };
      // Activate at v1
      const init12 = await runSettingsSync({ api: appApi, clerkToken: tok, accountId: sub, mode: 'auto', strategy: 'merge', activate: true });
      assert.equal(init12.state.version, 1);
      // Delay a disabled background pull at v1
      let releaseDelayed!: () => void;
      const delayedApi = async <T,>(): Promise<T> => {
        await new Promise<void>(resolve => { releaseDelayed = resolve; });
        return {
          action: 'noop',
          state: { enabled: false, scopes: connect.sync.status().scopes, version: 0, lastSyncedAt: null, lastSyncedByDevice: null, lastError: null },
          appliedClientSettings: null,
          syncedClientBaseline: null,
          serverChanged: false,
        } as T;
      };
      const delayedPull = runSettingsSync({ api: delayedApi, clerkToken: tok, accountId: sub, mode: 'pull' });
      for (let i = 0; i < 50 && !releaseDelayed; i++) await new Promise(resolve => setTimeout(resolve, 5));
      assert.ok(releaseDelayed);
      // Same-account reactivation with UNCHANGED settings keeps version === 1
      const reactivated = await runSettingsSync({ api: appApi, clerkToken: tok, accountId: sub, mode: 'auto', strategy: 'merge', activate: true });
      assert.equal(reactivated.state.enabled, true);
      assert.equal(reactivated.state.version, 1);
      // Release delayed disabled pull — MUST be superseded and MUST NOT clear baseline!
      releaseDelayed();
      const staleRes = await delayedPull;
      assert.equal(staleRes.superseded, true, 'P2 #12: Same-version reactivation must supersede stale disabled pull');
      const storedBaseline = JSON.parse(browserStorage.getItem('papilot:connect:sync-client-baseline') || 'null') as { version?: number } | null;
      assert.equal(storedBaseline?.version, 1, 'P2 #12: Browser baseline must NOT be cleared by stale disabled response');
      clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });
    }
  } finally {
    onPostHook = null;
    afterPostCommitHook = null;
    await connect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 35 regressions: line-boundary peer partition (MINEPEER vs PEER), empty-baseline structural fence isolation, zero-anchor ordinary peer addition preservation, lost-POST positional replay before ordinary merge, positional recovery 409 tentative-peer provenance, advanced-cloud 3-way unit merge & duplicate occurrence identity, initial-activation unchanged-local 409 positional metadata, re-enable partial-anchor alignment, deleted-section heading preservation, common-ancestor-depth heading ordering, indented incorporation replay, and pre-reactivation disabled-pull supersession', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-p35-'));
  const relayUrl = 'https://relay.pass35.local';
  const csrf = 'csrf-p35';
  const makeJwt = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')}.${Buffer.from(
      JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 }),
    ).toString('base64url')}.sig`;
  const decodeSub = (auth: string | null) => {
    if (!auth?.startsWith('Bearer ')) return 'unknown';
    try {
      return (JSON.parse(Buffer.from(auth.slice(7).split('.')[1]!, 'base64url').toString('utf8')) as { sub?: string }).sub ?? 'unknown';
    } catch { return 'unknown'; }
  };

  interface CloudBox {
    version: number;
    clearGeneration: number;
    payload: Record<string, unknown> | null;
  }
  const clouds = new Map<string, CloudBox>();
  const getCloud = (sub: string): CloudBox => {
    let box = clouds.get(sub);
    if (!box) {
      box = { version: 0, clearGeneration: 0, payload: null };
      clouds.set(sub, box);
    }
    return box;
  };
  let onPostHook: ((sub: string, body: { expectedVersion: number; payload: Record<string, unknown> }) => '500' | 'lose-after-commit' | void) | null = null;
  let afterPostCommitHook: ((sub: string, body: { expectedVersion: number; payload: Record<string, unknown> }) => void) | null = null;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const sub = decodeSub(headers.get('authorization'));
    const box = getCloud(sub);
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'GET') {
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        payload: box.payload,
        updatedAt: box.version > 0 ? new Date().toISOString() : null,
        updatedByDevice: box.version > 0 ? 'Peer' : null,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { expectedVersion: number; payload: Record<string, unknown> };
      const hookResult = onPostHook?.(sub, body);
      if (hookResult === '500') {
        return new Response(JSON.stringify({ error: 'temporary relay outage' }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (body.expectedVersion !== box.version) {
        return new Response(JSON.stringify({
          error: 'version conflict',
          version: box.version,
          clearGeneration: box.clearGeneration,
          payload: box.payload,
          updatedAt: new Date().toISOString(),
          updatedByDevice: 'Peer',
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      box.version += 1;
      box.payload = body.payload;
      afterPostCommitHook?.(sub, body);
      if (hookResult === 'lose-after-commit') {
        throw new Error('simulated connection reset after relay commit');
      }
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        updatedAt: new Date().toISOString(),
        updatedByDevice: 'Local',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync') {
      return new Response(JSON.stringify(
        method === 'GET' ? { events: [], nextSeq: 0, hasMore: false, totalCount: 0 } : { accepted: 0, latestSeq: 0 },
      ), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: `unexpected ${method} ${url}` }), { status: 404, headers: { 'content-type': 'application/json' } });
  };

  const dataDir = path.join(dir, 'host');
  const memDir = path.join(dataDir, 'memory');
  const skillsDir = path.join(dataDir, 'skills');
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  const runtime = await createRuntime(dataDir);
  const memory = new Memory({ user: memDir });
  const skillsLib = new SkillLibrary({ builtin: path.join(dataDir, 'builtin'), user: skillsDir });
  const connect = new ConnectService({
    dataDir,
    version: '0.16.0',
    label: 'Host-P35',
    getLocalOrigin: () => 'http://127.0.0.1:7742',
    config: {
      enabled: true,
      relayUrl,
      clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
      clerkFrontendApiUrl: '',
      clerkJwtTemplate: 'papilot-relay',
      clerkOAuthClientId: '',
      hostedAppUrl: '',
    },
    store: runtime.store,
    getMemory: () => memory,
    skillLibrary: skillsLib,
    fetcher: mockFetch,
  });
  const app = await buildApp({
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    serialGit: gitQueue(),
    dist: path.join(dataDir, 'dist'),
    version: '0.16.0',
    connect,
    csrf,
    listener: { kind: 'local', port: 7742, publicOrigin: '', owner: '' },
  });
  connect.bindSettingsSources({ store: runtime.store, getMemory: () => memory, skillLibrary: skillsLib });
  const memFile = path.join(memDir, 'memory.md');

  try {
    // --- 2. P1 #2: Empty-baseline merge does NOT suppress ordinary peer rule `B` inside tilde fence ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p35_2';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, '', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7742', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      fs.writeFileSync(memFile, '~~~\nB\n~~~\n', 'utf8');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: 'B\n' };
      const res2 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7742', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
      });
      assert.equal(res2.statusCode, 200, res2.body);
      const disk2 = fs.readFileSync(memFile, 'utf8');
      assert.ok(disk2.includes('~~~\nB\n~~~') && disk2.startsWith('B\n'), `P1 #2: Must preserve both ordinary B and tilde fence: ${disk2}`);
    }

    // --- 8. P1 #8: Re-enabling memory sync uses partial-anchor alignment (A|Z -> local A2|Z, cloud A|C|Z) ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p35_8';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, 'A\n\nZ', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7742', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      connect.sync.updateConfig({ scopes: { memory: false } });
      fs.writeFileSync(memFile, 'A2\n\nZ', 'utf8');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: 'A\n\nC\n\nZ' };
      connect.sync.updateConfig({ scopes: { memory: true } });
      const res8 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7742', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
      });
      assert.equal(res8.statusCode, 200, res8.body);
      assert.equal(fs.readFileSync(memFile, 'utf8'), 'A2\n\nC\n\nZ', 'P1 #8: Re-enable must produce A2|C|Z');
      assert.equal((box.payload as { memory?: string }).memory, 'A2\n\nC\n\nZ');
    }

    // --- 12. P2 #12: Disabled pull arriving BEFORE same-version reactivation response must NOT cancel reactivation ---
    {
      const { runSettingsSync, clearClientSyncBaseline } = await import('../src/web/connect/settings-sync.ts');
      const { browserStorage } = await import('../src/web/storage.ts');
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });
      const sub = 'user_p35_12';
      const tok = makeJwt(sub);
      const appApi = async <T,>(route: string, body?: unknown): Promise<T> => {
        const res = await app.inject({
          method: body !== undefined ? 'POST' : 'GET',
          url: `/api${route}`,
          headers: { host: '127.0.0.1:7742', 'x-papilot-token': csrf },
          ...(body !== undefined ? { payload: body as Record<string, unknown> } : {}),
        });
        assert.equal(res.statusCode, 200, res.body);
        return res.json() as T;
      };
      // Activate at v1, then disable via config endpoint
      const init12 = await runSettingsSync({ api: appApi, clerkToken: tok, accountId: sub, mode: 'auto', strategy: 'merge', activate: true });
      assert.equal(init12.state.version, 1);
      connect.sync.updateConfig({ enabled: false });

      // Queue background pull (will return disabled) AND pause it
      let releaseDisabledPull!: () => void;
      const disabledPullApi = async <T,>(): Promise<T> => {
        await new Promise<void>(resolve => { releaseDisabledPull = resolve; });
        return {
          action: 'noop',
          state: { enabled: false, scopes: connect.sync.status().scopes, version: 1, lastSyncedAt: null, lastSyncedByDevice: null, lastError: null },
          appliedClientSettings: null,
          syncedClientBaseline: null,
          serverChanged: false,
        } as T;
      };
      const disabledPullPromise = runSettingsSync({ api: disabledPullApi, clerkToken: tok, accountId: sub, mode: 'pull' });
      for (let i = 0; i < 50 && !releaseDisabledPull; i++) await new Promise(resolve => setTimeout(resolve, 5));
      assert.ok(releaseDisabledPull);

      // Start same-version reactivation AND pause its HTTP response AFTER server completes reactivation
      let releaseReactivate!: () => void;
      const reactivateApi = async <T,>(route: string, body?: unknown): Promise<T> => {
        const result = await appApi<T>(route, body);
        await new Promise<void>(resolve => { releaseReactivate = resolve; });
        return result;
      };
      const reactivatePromise = runSettingsSync({ api: reactivateApi, clerkToken: tok, accountId: sub, mode: 'auto', strategy: 'merge', activate: true });
      for (let i = 0; i < 50 && !releaseReactivate; i++) await new Promise(resolve => setTimeout(resolve, 5));
      assert.ok(releaseReactivate);

      // Deliver disabled pull response FIRST — must be superseded by the in-flight reactivation!
      releaseDisabledPull();
      const disabledRes = await disabledPullPromise;
      assert.equal(disabledRes.superseded, true, 'P2 #12: Older disabled pull must be superseded once reactivation starts');

      // Now deliver reactivation response — must SUCCEED (NOT superseded!) and keep browser baseline intact!
      releaseReactivate();
      const reactivatedRes = await reactivatePromise;
      assert.equal(reactivatedRes.superseded, undefined, 'P2 #12: Reactivation must NOT be cancelled by earlier disabled pull');
      assert.equal(reactivatedRes.state.enabled, true);
      const storedBaseline = JSON.parse(browserStorage.getItem('papilot:connect:sync-client-baseline') || 'null') as { version?: number } | null;
      assert.equal(storedBaseline?.version, 1, 'P2 #12: Browser baseline must be preserved at v1');
      clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });
    }
  } finally {
    onPostHook = null;
    afterPostCommitHook = null;
    await connect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 36 regressions: ordinary 3-way peer edits, one-sided re-enable baseline, fenced lost-POST recovery, slot-scoped positional stripping, 2nd lost recovery POST restart, section-qualified installedPeerKeys, peer-deleted anchor recovery, zero-common-anchor 3-way merge, child/zero-anchor heading restoration, surviving-descendant heading retention, Attempt-2 intervening positional remerge, indented non-positional recovery, and in-flight activation disabled-pull deferral', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-p36-'));
  const relayUrl = 'https://relay-p36.example.test';
  const csrf = 'csrf-p36-test';
  const makeJwt = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')}.${Buffer.from(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.sig`;

  type CloudBox = { version: number; clearGeneration: number; payload: Record<string, unknown> | null };
  const clouds = new Map<string, CloudBox>();
  const getCloud = (sub: string): CloudBox => {
    let box = clouds.get(sub);
    if (!box) {
      box = { version: 0, clearGeneration: 0, payload: null };
      clouds.set(sub, box);
    }
    return box;
  };
  let onPostHook: ((sub: string, body: { expectedVersion: number; payload: Record<string, unknown> }) => '500' | 'lost' | void) | null = null;
  let afterPostCommitHook: ((sub: string, payload: Record<string, unknown>) => void) | null = null;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method || 'GET').toUpperCase();
    const auth = String((init?.headers as Record<string, string> | undefined)?.authorization || '');
    const token = auth.replace(/^Bearer\s+/i, '');
    const sub = (() => {
      try {
        const parts = token.split('.');
        return JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')).sub as string;
      } catch {
        return 'unknown';
      }
    })();
    if (parsed.pathname === '/v1/client/settings-sync') {
      const box = getCloud(sub);
      if (method === 'GET') {
        return new Response(JSON.stringify({
          version: box.version,
          clearGeneration: box.clearGeneration,
          payload: box.payload,
          updatedAt: box.version > 0 ? new Date().toISOString() : null,
          updatedByDevice: box.version > 0 ? 'Peer' : null,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      const body = JSON.parse(String(init?.body || '{}')) as { expectedVersion: number; payload: Record<string, unknown> };
      const hookResult = onPostHook?.(sub, body);
      if (hookResult === '500') {
        return new Response(JSON.stringify({ error: 'simulated post failure' }), { status: 500, headers: { 'content-type': 'application/json' } });
      }
      if (body.expectedVersion !== box.version) {
        return new Response(JSON.stringify({
          error: 'version_conflict',
          version: box.version,
          clearGeneration: box.clearGeneration,
          payload: box.payload,
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      box.version += 1;
      box.payload = body.payload;
      afterPostCommitHook?.(sub, body.payload);
      if (hookResult === 'lost') {
        throw new Error('simulated lost response after cloud commit');
      }
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        updatedAt: new Date().toISOString(),
        updatedByDevice: 'Local',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync') {
      return new Response(JSON.stringify(
        method === 'GET' ? { events: [], nextSeq: 0, hasMore: false, totalCount: 0 } : { accepted: 0, latestSeq: 0 },
      ), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ error: `unexpected ${method} ${url}` }), { status: 404, headers: { 'content-type': 'application/json' } });
  };

  const dataDir = path.join(dir, 'host');
  const memDir = path.join(dataDir, 'memory');
  const skillsDir = path.join(dataDir, 'skills');
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  const runtime = await createRuntime(dataDir);
  const memory = new Memory({ user: memDir });
  const skillsLib = new SkillLibrary({ builtin: path.join(dataDir, 'builtin'), user: skillsDir });
  const makeConnect = () => new ConnectService({
    dataDir,
    version: '0.16.0',
    label: 'Host-P36',
    getLocalOrigin: () => 'http://127.0.0.1:7743',
    config: {
      enabled: true,
      relayUrl,
      clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
      clerkFrontendApiUrl: '',
      clerkJwtTemplate: 'papilot-relay',
      clerkOAuthClientId: '',
      hostedAppUrl: '',
    },
    store: runtime.store,
    getMemory: () => memory,
    skillLibrary: skillsLib,
    fetcher: mockFetch,
  });
  let connect = makeConnect();
  let app = await buildApp({
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    serialGit: gitQueue(),
    dist: path.join(dataDir, 'dist'),
    version: '0.16.0',
    connect,
    csrf,
    listener: { kind: 'local', port: 7743, publicOrigin: '', owner: '' },
  });
  connect.bindSettingsSources({ store: runtime.store, getMemory: () => memory, skillLibrary: skillsLib });
  const memFile = path.join(memDir, 'memory.md');

  const syncReq = (sub: string, tok: string, payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: '/api/connect/sync/now',
      headers: { host: '127.0.0.1:7743', 'x-papilot-token': csrf },
      payload: { clerkToken: tok, expectedUserId: sub, ...payload },
    });

  try {
    // --- 1. P1 #1: Ordinary sync preserves independent peer edits (`A|Z`, local `A|B|Z`, peer `A|C|Z2`) across auto AND pull+push ---
    for (const flow of ['auto', 'pull-then-push'] as const) {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = `user_p36_1_${flow}`;
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, 'A\nZ', 'utf8');
      await syncReq(sub, tok, { mode: 'auto', strategy: 'merge', activate: true });
      fs.writeFileSync(memFile, 'A\nB\nZ', 'utf8');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: 'A\nC\nZ2' };
      if (flow === 'auto') {
        const res = await syncReq(sub, tok, { mode: 'auto' });
        assert.equal(res.statusCode, 200, res.body);
      } else {
        const pullRes = await syncReq(sub, tok, { mode: 'pull' });
        assert.equal(pullRes.statusCode, 200, pullRes.body);
        const pushRes = await syncReq(sub, tok, { mode: 'push' });
        assert.equal(pushRes.statusCode, 200, pushRes.body);
      }
      assert.equal(fs.readFileSync(memFile, 'utf8'), 'A\nB\nC\nZ2', `P1 #1 (${flow}): Must preserve B, C, and Z2`);
      assert.equal((box.payload as { memory?: string }).memory, 'A\nB\nC\nZ2');
    }

    // --- 2. P1 #2: Re-enabling memory with one-sided change does NOT duplicate or resurrect baseline ---
    for (const [label, localAfter, peerAfter, expected] of [
      ['peer-added', 'A\nZ', 'A\nC\nZ', 'A\nC\nZ'],
      ['local-edited', 'A2\nZ', 'A\nZ', 'A2\nZ'],
      ['local-shortened', 'A', 'A\nZ', 'A'],
    ] as const) {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = `user_p36_2_${label}`;
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, 'A\nZ', 'utf8');
      await syncReq(sub, tok, { mode: 'auto', strategy: 'merge', activate: true });
      connect.sync.updateConfig({ scopes: { memory: false } });
      fs.writeFileSync(memFile, localAfter, 'utf8');
      if (peerAfter !== 'A\nZ') {
        box.version += 1;
        box.payload = { ...(box.payload ?? {}), memory: peerAfter };
      }
      connect.sync.updateConfig({ scopes: { memory: true } });
      const res = await syncReq(sub, tok, { mode: 'auto' });
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(fs.readFileSync(memFile, 'utf8'), expected, `P1 #2 (${label}): disk mismatch`);
      assert.equal((box.payload as { memory?: string }).memory, expected, `P1 #2 (${label}): cloud mismatch`);
    }

    // --- 3. Stateless diff3 contract: zero common anchors (`A|Z` -> `A2|Z` vs `A|Z2`), peer-deleted anchor (`A|B|Z` vs `A`), conflicting delete-vs-append local-wins without section migration, idempotent lost ordinary POST, and failed disk write keeping baseline intact ---
    {
      // 3a: zero common anchors (`A|Z` -> local `A2|Z`, peer `A|Z2`) -> `A2|Z2`
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub3a = 'user_p36_3a';
      const tok3a = makeJwt(sub3a);
      const box3a = getCloud(sub3a);
      fs.writeFileSync(memFile, 'A\nZ', 'utf8');
      await syncReq(sub3a, tok3a, { mode: 'auto', strategy: 'merge', activate: true });
      fs.writeFileSync(memFile, 'A2\nZ', 'utf8');
      box3a.version += 1;
      box3a.payload = { ...(box3a.payload ?? {}), memory: 'A\nZ2' };
      const res3a = await syncReq(sub3a, tok3a, { mode: 'auto' });
      assert.equal(res3a.statusCode, 200, res3a.body);
      assert.equal(fs.readFileSync(memFile, 'utf8'), 'A2\nZ2');
      assert.equal((box3a.payload as { memory?: string }).memory, 'A2\nZ2');

      // 3b: peer deletes `Z` while local inserts `B` before `Z` (`A|Z` -> `A|B|Z` vs `A`) -> `A|B`
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub3b = 'user_p36_3b';
      const tok3b = makeJwt(sub3b);
      const box3b = getCloud(sub3b);
      fs.writeFileSync(memFile, 'A\nZ', 'utf8');
      await syncReq(sub3b, tok3b, { mode: 'auto', strategy: 'merge', activate: true });
      fs.writeFileSync(memFile, 'A\nB\nZ', 'utf8');
      box3b.version += 1;
      box3b.payload = { ...(box3b.payload ?? {}), memory: 'A' };
      const res3b = await syncReq(sub3b, tok3b, { mode: 'auto' });
      assert.equal(res3b.statusCode, 200, res3b.body);
      assert.equal(fs.readFileSync(memFile, 'utf8'), 'A\nB');
      assert.equal((box3b.payload as { memory?: string }).memory, 'A\nB');

      // 3c: local deletes `## B\nY` while peer appends `Z` under `## B` -> conflicting hunk keeps local deletion (no migration into `## A`)
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub3c = 'user_p36_3c';
      const tok3c = makeJwt(sub3c);
      const box3c = getCloud(sub3c);
      fs.writeFileSync(memFile, '## A\nX\n\n## B\nY', 'utf8');
      await syncReq(sub3c, tok3c, { mode: 'auto', strategy: 'merge', activate: true });
      fs.writeFileSync(memFile, '## A\nX', 'utf8');
      box3c.version += 1;
      box3c.payload = { ...(box3c.payload ?? {}), memory: '## A\nX\n\n## B\nY\nZ' };
      const res3c = await syncReq(sub3c, tok3c, { mode: 'auto' });
      assert.equal(res3c.statusCode, 200, res3c.body);
      assert.equal(fs.readFileSync(memFile, 'utf8'), '## A\nX');
      assert.equal((box3c.payload as { memory?: string }).memory, '## A\nX');

      // 3d: lost ordinary merge POST (`A|B|C|Z` over `A|Z`) is idempotent on retry without duplicating `B`
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub3d = 'user_p36_3d';
      const tok3d = makeJwt(sub3d);
      const box3d = getCloud(sub3d);
      fs.writeFileSync(memFile, 'A\nZ', 'utf8');
      await syncReq(sub3d, tok3d, { mode: 'auto', strategy: 'merge', activate: true });
      fs.writeFileSync(memFile, 'A\nB\nZ', 'utf8');
      box3d.version += 1;
      box3d.payload = { ...(box3d.payload ?? {}), memory: 'A\nC\nZ' };
      onPostHook = (s) => (s === sub3d ? 'lost' : undefined);
      try {
        await syncReq(sub3d, tok3d, { mode: 'auto' });
      } finally {
        onPostHook = null;
      }
      assert.equal((box3d.payload as { memory?: string }).memory, 'A\nB\nC\nZ');
      const retry3d = await syncReq(sub3d, tok3d, { mode: 'auto' });
      assert.equal(retry3d.statusCode, 200, retry3d.body);
      assert.equal(fs.readFileSync(memFile, 'utf8'), 'A\nB\nC\nZ');
      assert.equal((box3d.payload as { memory?: string }).memory, 'A\nB\nC\nZ');

      // 3e: failed local write after cloud update keeps old baseline so next sync adopts cloud cleanly
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub3e = 'user_p36_3e';
      const tok3e = makeJwt(sub3e);
      const box3e = getCloud(sub3e);
      fs.writeFileSync(memFile, 'v1', 'utf8');
      await syncReq(sub3e, tok3e, { mode: 'auto', strategy: 'merge', activate: true });
      box3e.version += 1;
      box3e.payload = { ...(box3e.payload ?? {}), memory: 'v2' };
      const syncAny36 = connect.sync as unknown as {
        applyLocalMemory: (text: string, expectedLocalText?: string) => 'written' | 'unchanged' | 'intervening';
      };
      const origApply36 = syncAny36.applyLocalMemory.bind(connect.sync);
      let failWrite3e = true;
      syncAny36.applyLocalMemory = (text, expected) => {
        if (failWrite3e) {
          failWrite3e = false;
          throw Object.assign(new Error('EACCES: write failed'), { code: 'EACCES' });
        }
        return origApply36(text, expected);
      };
      try {
        await syncReq(sub3e, tok3e, { mode: 'pull' });
      } finally {
        syncAny36.applyLocalMemory = origApply36;
      }
      assert.equal(fs.readFileSync(memFile, 'utf8'), 'v1');
      box3e.version += 1;
      box3e.payload = { ...(box3e.payload ?? {}), memory: 'v3' };
      const rec3e = await syncReq(sub3e, tok3e, { mode: 'auto' });
      assert.equal(rec3e.statusCode, 200, rec3e.body);
      assert.equal(fs.readFileSync(memFile, 'utf8'), 'v3');
      assert.equal((box3e.payload as { memory?: string }).memory, 'v3');
    }

    // --- 13. P2 #13: Disabled pull started DURING activation defers invalidation across separate tabs ---
    {
      const tabA = await import('../src/web/connect/settings-sync.ts');
      const tabBUrl = new URL('../src/web/connect/settings-sync.ts?tab=p36_b', import.meta.url).href;
      const tabB = (await import(tabBUrl)) as typeof tabA;
      const { browserStorage } = await import('../src/web/storage.ts');
      const appApi = async <T,>(route: string, body?: unknown): Promise<T> => {
        const res = await app.inject({
          method: body !== undefined ? 'POST' : 'GET',
          url: `/api${route}`,
          headers: { host: '127.0.0.1:7743', 'x-papilot-token': csrf },
          ...(body !== undefined ? { payload: body as Record<string, unknown> } : {}),
        });
        assert.equal(res.statusCode, 200, res.body);
        return res.json() as T;
      };

      // 13a: Succeeding same-version reactivation is NOT cancelled by disabled pull started during activation
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      tabA.clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });
      const sub13a = 'user_p36_13a';
      const tok13a = makeJwt(sub13a);
      const init13a = await tabA.runSettingsSync({ api: appApi, clerkToken: tok13a, accountId: sub13a, mode: 'auto', strategy: 'merge', activate: true });
      assert.equal(init13a.state.version, 1);
      connect.sync.updateConfig({ enabled: false });

      let releaseReactivateA!: () => void;
      const delayedReactivateApi = async <T,>(route: string, body?: unknown): Promise<T> => {
        await new Promise<void>(resolve => { releaseReactivateA = resolve; });
        return appApi<T>(route, body);
      };
      const reactivatePromise = tabA.runSettingsSync({ api: delayedReactivateApi, clerkToken: tok13a, accountId: sub13a, mode: 'auto', strategy: 'merge', activate: true });
      for (let i = 0; i < 50 && !releaseReactivateA; i++) await new Promise(resolve => setTimeout(resolve, 5));
      assert.ok(releaseReactivateA);

      // Tab B starts pull AFTER Tab A started activation (capturing same generation!) and receives disabled first
      const disabledPullRes = await tabB.runSettingsSync({ api: appApi, clerkToken: tok13a, accountId: sub13a, mode: 'pull' });
      assert.equal(disabledPullRes.superseded, true, 'P2 #13a: Disabled pull during in-flight activation must defer');
      assert.ok(browserStorage.getItem('papilot:connect:sync-client-baseline'), 'P2 #13a: Baseline must stay intact while activation is in flight');

      releaseReactivateA();
      const reactivatedRes = await reactivatePromise;
      assert.equal(reactivatedRes.superseded, undefined, 'P2 #13a: Same-version reactivation must succeed');
      assert.equal(reactivatedRes.state.enabled, true);
      const baseline13a = JSON.parse(browserStorage.getItem('papilot:connect:sync-client-baseline') || 'null') as { version?: number } | null;
      assert.equal(baseline13a?.version, 1, 'P2 #13a: Baseline must remain at v1');

      // 13b: Failed activation flushes deferred disabled invalidation and clears baseline
      connect.sync.updateConfig({ enabled: false });
      let failReactivateA!: (err: Error) => void;
      const failingReactivateApi = async <T,>(): Promise<T> =>
        new Promise<T>((_, reject) => { failReactivateA = reject; });
      const failingPromise = tabA.runSettingsSync({ api: failingReactivateApi, clerkToken: tok13a, accountId: sub13a, mode: 'auto', strategy: 'merge', activate: true });
      for (let i = 0; i < 50 && !failReactivateA; i++) await new Promise(resolve => setTimeout(resolve, 5));
      assert.ok(failReactivateA);
      const deferredPull = await tabB.runSettingsSync({ api: appApi, clerkToken: tok13a, accountId: sub13a, mode: 'pull' });
      assert.equal(deferredPull.superseded, true);
      failReactivateA(new Error('network failure'));
      await assert.rejects(failingPromise, /network failure/);
      assert.equal(browserStorage.getItem('papilot:connect:sync-client-baseline'), null, 'P2 #13b: Failed activation must flush deferred baseline clear');

      // 13c: Explicit clearClientSyncBaseline during activation supersedes the in-flight activation
      const init13c = await tabA.runSettingsSync({ api: appApi, clerkToken: tok13a, accountId: sub13a, mode: 'auto', strategy: 'merge', activate: true });
      assert.equal(init13c.state.enabled, true);
      connect.sync.updateConfig({ enabled: false });
      tabA.clearClientSyncBaseline();
      let releaseReactivateC!: () => void;
      const delayedC = async <T,>(route: string, body?: unknown): Promise<T> => {
        const result = await appApi<T>(route, body);
        await new Promise<void>(resolve => { releaseReactivateC = resolve; });
        return result;
      };
      const actC = tabA.runSettingsSync({ api: delayedC, clerkToken: tok13a, accountId: sub13a, mode: 'auto', strategy: 'merge', activate: true });
      for (let i = 0; i < 50 && !releaseReactivateC; i++) await new Promise(resolve => setTimeout(resolve, 5));
      tabB.clearClientSyncBaseline();
      releaseReactivateC();
      const resC = await actC;
      assert.equal(resC.superseded, true, 'P2 #13c: Newer explicit clear must supersede in-flight activation');
      assert.equal(browserStorage.getItem('papilot:connect:sync-client-baseline'), null);
      tabA.clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });
    }
  } finally {
    onPostHook = null;
    afterPostCommitHook = null;
    await connect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 37 regressions: failed disk commit retry, transient Use-cloud read failure, sibling section preservation, heading-scoped insertions, large-doc Patience LCS, initial-409 shared base, and browser deferred-disable races', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-p37-'));
  const relayUrl = 'https://relay-p37.example.test';
  const csrf = 'csrf-p37';
  const makeJwt = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')}.${Buffer.from(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.sig`;

  const clouds = new Map<string, { version: number; clearGeneration: number; payload: Record<string, unknown> | null }>();
  const getCloud = (sub: string) => {
    let box = clouds.get(sub);
    if (!box) {
      box = { version: 0, clearGeneration: 0, payload: null };
      clouds.set(sub, box);
    }
    return box;
  };
  let onPostHook: ((sub: string) => void) | null = null;
  let afterPostCommitHook: ((sub: string) => void) | null = null;
  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const auth = String((init?.headers as Record<string, string> | undefined)?.authorization ?? '');
    const token = auth.replace(/^Bearer\s+/i, '');
    const sub = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')).sub as string;
    const box = getCloud(sub);
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'GET') {
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        payload: box.payload,
        updatedAt: box.version > 0 ? new Date().toISOString() : null,
        updatedByDevice: box.version > 0 ? 'Peer' : null,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/settings-sync' && (method === 'PUT' || method === 'POST')) {
      if (onPostHook) onPostHook(sub);
      const body = JSON.parse(String(init?.body ?? '{}')) as { expectedVersion: number; payload: Record<string, unknown> };
      if (body.expectedVersion !== box.version) {
        return new Response(JSON.stringify({
          error: 'version_conflict',
          version: box.version,
          clearGeneration: box.clearGeneration,
          payload: box.payload,
          updatedAt: box.version > 0 ? new Date().toISOString() : null,
          updatedByDevice: 'Peer',
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      box.version += 1;
      box.payload = body.payload;
      if (afterPostCommitHook) afterPostCommitHook(sub);
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        updatedAt: new Date().toISOString(),
        updatedByDevice: 'Local',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync') {
      return new Response(JSON.stringify(
        method === 'GET' ? { events: [], nextSeq: 0, hasMore: false, totalCount: 0 } : { accepted: 0, latestSeq: 0 },
      ), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  const dataDir = path.join(dir, 'host');
  const memDir = path.join(dataDir, 'memory');
  const skillsDir = path.join(dataDir, 'skills');
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  const runtime = await createRuntime(dataDir);
  const memory = new Memory({ user: memDir });
  const skillsLib = new SkillLibrary({ builtin: path.join(dataDir, 'builtin'), user: skillsDir });
  const connect = new ConnectService({
    dataDir,
    version: '0.16.0',
    label: 'Host-P37',
    getLocalOrigin: () => 'http://127.0.0.1:7744',
    config: {
      enabled: true,
      relayUrl,
      clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
      clerkFrontendApiUrl: '',
      clerkJwtTemplate: 'papilot-relay',
      clerkOAuthClientId: '',
      hostedAppUrl: '',
    },
    store: runtime.store,
    getMemory: () => memory,
    skillLibrary: skillsLib,
    fetcher: mockFetch,
  });
  const app = await buildApp({
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    serialGit: gitQueue(),
    dist: path.join(dataDir, 'dist'),
    version: '0.16.0',
    connect,
    csrf,
    listener: { kind: 'local', port: 7744, publicOrigin: '', owner: '' },
  });
  connect.bindSettingsSources({ store: runtime.store, getMemory: () => memory, skillLibrary: skillsLib });
  const memFile = path.join(memDir, 'memory.md');
  const syncAny = connect.sync as unknown as {
    applyLocalMemory: (text: string, expectedLocalText?: string) => 'written' | 'unchanged' | 'intervening';
    readLocalMemory: () => { ok: true; value: string } | { ok: false; error: string };
  };
  const origApply = syncAny.applyLocalMemory.bind(connect.sync);
  const origRead = syncAny.readLocalMemory.bind(connect.sync);

  try {
    // --- 1a. P1 #1a: Retrying after failed disk commit preserves accepted peer edit (A|Z -> A2|Z vs A|Z2) ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p37_1a';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, 'A\nZ\n', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7744', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      fs.writeFileSync(memFile, 'A2\nZ\n', 'utf8');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: 'A\nZ2\n' };
      let failWriteOnce = true;
      syncAny.applyLocalMemory = (text, expected) => {
        if (failWriteOnce) {
          failWriteOnce = false;
          throw Object.assign(new Error('EACCES: write failed'), { code: 'EACCES' });
        }
        return origApply(text, expected);
      };
      try {
        const res1 = await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7744', 'x-papilot-token': csrf },
          payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
        });
        assert.equal(res1.statusCode, 200, res1.body);
        assert.equal((box.payload as { memory?: string }).memory, 'A2\nZ2\n');
        assert.equal(fs.readFileSync(memFile, 'utf8'), 'A2\nZ\n');
        const res2 = await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7744', 'x-papilot-token': csrf },
          payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
        });
        assert.equal(res2.statusCode, 200, res2.body);
        assert.equal(fs.readFileSync(memFile, 'utf8'), 'A2\nZ2\n', 'P1 #1a: Retry must install A2|Z2 on disk');
        assert.equal((box.payload as { memory?: string }).memory, 'A2\nZ2\n', 'P1 #1a: Retry must keep A2|Z2 in cloud');
      } finally {
        syncAny.applyLocalMemory = origApply;
      }
    }

    // --- 1b. P1 #1b: Retrying after failed disk commit of A|B|C|Z2 against local A|B|Z must not duplicate B ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p37_1b';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, 'A\nZ\n', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7744', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      fs.writeFileSync(memFile, 'A\nB\nZ\n', 'utf8');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: 'A\nC\nZ2\n' };
      let failWriteOnce = true;
      syncAny.applyLocalMemory = (text, expected) => {
        if (failWriteOnce) {
          failWriteOnce = false;
          throw Object.assign(new Error('EACCES: write failed'), { code: 'EACCES' });
        }
        return origApply(text, expected);
      };
      try {
        await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7744', 'x-papilot-token': csrf },
          payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
        });
        assert.equal((box.payload as { memory?: string }).memory, 'A\nB\nC\nZ2\n');
        await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7744', 'x-papilot-token': csrf },
          payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
        });
        assert.equal(fs.readFileSync(memFile, 'utf8'), 'A\nB\nC\nZ2\n', 'P1 #1b: Retry must not duplicate B');
        assert.equal((box.payload as { memory?: string }).memory, 'A\nB\nC\nZ2\n');
      } finally {
        syncAny.applyLocalMemory = origApply;
      }
    }

    // --- 2. P1 #2: Deferred "Use cloud" with transient read failure must not overwrite USER-EDIT ---
    for (const mode of ['auto', 'pull'] as const) {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = `user_p37_2_${mode}`;
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      box.version = 1;
      box.payload = {
        schemaVersion: 1,
        preferences: { client: {}, server: {} },
        shortcuts: { client: {} },
        memory: 'CLOUD',
        skills: {},
      };
      fs.writeFileSync(memFile, 'OLD', 'utf8');
      let failWriteOnce = true;
      syncAny.applyLocalMemory = (text, expected) => {
        if (failWriteOnce) {
          failWriteOnce = false;
          throw Object.assign(new Error('EACCES: write failed'), { code: 'EACCES' });
        }
        return origApply(text, expected);
      };
      try {
        await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7744', 'x-papilot-token': csrf },
          payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'replace-local', activate: true },
        });
      } finally {
        syncAny.applyLocalMemory = origApply;
      }
      fs.writeFileSync(memFile, 'USER-EDIT', 'utf8');
      let failReadOnce = true;
      syncAny.readLocalMemory = () => {
        if (failReadOnce) {
          failReadOnce = false;
          return { ok: false, error: 'Could not read personal memory for sync.' };
        }
        return origRead();
      };
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7744', 'x-papilot-token': csrf },
          payload: { clerkToken: tok, expectedUserId: sub, mode },
        });
        assert.equal(res.statusCode, 200, res.body);
        assert.equal(fs.readFileSync(memFile, 'utf8'), 'USER-EDIT', `P1 #2 (${mode}): Transient read failure must NOT overwrite USER-EDIT`);
      } finally {
        syncAny.readLocalMemory = origRead;
      }
      // Once readable again, USER-EDIT must still be preserved (not replaced by CLOUD)
      const resRecover = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7744', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode },
      });
      assert.equal(resRecover.statusCode, 200, resRecover.body);
      assert.equal(fs.readFileSync(memFile, 'utf8'), 'USER-EDIT', `P1 #2 (${mode}): Follow-up sync must preserve USER-EDIT`);
    }

    // --- 3. P1 #3: Deleting heading ## B drops Z under ## B but preserves unrelated sibling section ## C|W ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p37_3';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, '## A\nX\n\n## B\nY\n', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7744', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      fs.writeFileSync(memFile, '## A\nX\n', 'utf8');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: '## A\nX\n\n## B\nY\nZ\n\n## C\nW\n' };
      const res = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7744', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
      });
      assert.equal(res.statusCode, 200, res.body);
      const disk = fs.readFileSync(memFile, 'utf8');
      assert.equal(disk, '## A\nX\n\n## C\nW\n', `P1 #3: Must drop Z under deleted ## B while keeping ## C|W: ${disk}`);
      assert.equal((box.payload as { memory?: string }).memory, '## A\nX\n\n## C\nW\n');
    }

    // --- 4. P2 #4: Concurrent insertions under ## A keep peer rule under ## A before new ## B section ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p37_4';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, '## A\n- Base\n', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7744', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      fs.writeFileSync(memFile, '## A\n- Base\n\n## B\n- Local\n', 'utf8');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: '## A\n- Base\n- Added to A\n' };
      const res = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7744', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
      });
      assert.equal(res.statusCode, 200, res.body);
      const disk = fs.readFileSync(memFile, 'utf8');
      assert.ok(
        disk.indexOf('- Added to A') > disk.indexOf('## A') && disk.indexOf('- Added to A') < disk.indexOf('## B'),
        `P2 #4: Peer rule - Added to A must stay under ## A before ## B: ${disk}`,
      );
      assert.ok(disk.includes('## B\n- Local'), `P2 #4: Local section ## B must stay intact: ${disk}`);
    }

    // --- 5. P2 #5: Large document (>500 rules) with repeated first/last rules preserves local deletion + peer middle edit ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p37_5';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      const middle = Array.from({ length: 505 }, (_, i) => `- Unique rule ${i + 1}`);
      const baseLines = ['- Repeated bookend', ...middle, '- Repeated bookend'];
      const localLines = [...middle, '- Repeated bookend'];
      const peerLines = [...baseLines];
      peerLines[251] = '- Unique rule 251 (peer edited)';
      fs.writeFileSync(memFile, `${baseLines.join('\n')}\n`, 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7744', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      fs.writeFileSync(memFile, `${localLines.join('\n')}\n`, 'utf8');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: `${peerLines.join('\n')}\n` };
      const res = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7744', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
      });
      assert.equal(res.statusCode, 200, res.body);
      const disk = fs.readFileSync(memFile, 'utf8');
      assert.ok(disk.startsWith('- Unique rule 1\n'), 'P2 #5: Must preserve deletion of first repeated bookend');
      assert.ok(disk.includes('- Unique rule 251 (peer edited)\n'), 'P2 #5: Must preserve middle peer edit');
      assert.ok(disk.endsWith('- Repeated bookend\n'), 'P2 #5: Must keep trailing bookend');
    }

    // --- 6. P2 #6: Initial activation 409 with identical starting memory uses shared document as diff3 base ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p37_6';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      box.version = 1;
      box.payload = {
        schemaVersion: 1,
        preferences: { client: { 'papilot:language': 'en' }, server: {} },
        shortcuts: { client: {} },
        memory: 'A\nZ\n',
        skills: {},
      };
      fs.writeFileSync(memFile, 'A\nZ\n', 'utf8');
      let fired = false;
      onPostHook = (s) => {
        if (s === sub && !fired) {
          fired = true;
          fs.writeFileSync(memFile, 'A2\nZ\n', 'utf8');
          box.version += 1;
          box.payload = { ...(box.payload ?? {}), memory: 'A\nZ2\n' };
        }
      };
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7744', 'x-papilot-token': csrf },
          payload: {
            clerkToken: tok,
            expectedUserId: sub,
            mode: 'auto',
            strategy: 'merge',
            activate: true,
            clientSettings: { 'papilot:theme': 'dark' },
          },
        });
        assert.equal(res.statusCode, 200, res.body);
        assert.equal(fired, true);
      } finally {
        onPostHook = null;
      }
      assert.equal(fs.readFileSync(memFile, 'utf8'), 'A2\nZ2\n', 'P2 #6: Initial-activation 409 must 3-way merge against identical pre-attempt base');
      assert.equal((box.payload as { memory?: string }).memory, 'A2\nZ2\n');
    }

    // --- 7 & 8. P2 #7 & P2 #8: Overlapping failed activations & stale disabled pull freshness ---
    {
      const tabA = await import('../src/web/connect/settings-sync.ts');
      const tabBUrl = new URL('../src/web/connect/settings-sync.ts?tab=p37_b', import.meta.url).href;
      const tabB = (await import(tabBUrl)) as typeof tabA;
      const { browserStorage } = await import('../src/web/storage.ts');
      const appApi = async <T,>(route: string, body?: unknown): Promise<T> => {
        const res = await app.inject({
          method: body !== undefined ? 'POST' : 'GET',
          url: `/api${route}`,
          headers: { host: '127.0.0.1:7744', 'x-papilot-token': csrf },
          ...(body !== undefined ? { payload: body as Record<string, unknown> } : {}),
        });
        if (res.statusCode >= 400) throw new Error(res.body);
        return res.json() as T;
      };

      // P2 #7: Two overlapping activations + disabled pull, newer rejects then older rejects -> clears stale baseline
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      tabA.clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });
      const sub7 = 'user_p37_7';
      const tok7 = makeJwt(sub7);
      await tabA.runSettingsSync({ api: appApi, clerkToken: tok7, accountId: sub7, mode: 'auto', strategy: 'merge', activate: true });
      assert.ok(browserStorage.getItem('papilot:connect:sync-client-baseline'));
      connect.sync.updateConfig({ enabled: false });

      let rejectOlder!: (err: Error) => void;
      let rejectNewer!: (err: Error) => void;
      const olderAct = tabA.runSettingsSync({
        api: async <T,>() => new Promise<T>((_, reject) => { rejectOlder = reject; }),
        clerkToken: tok7,
        accountId: sub7,
        mode: 'auto',
        strategy: 'merge',
        activate: true,
      });
      for (let i = 0; i < 50 && !rejectOlder; i++) await new Promise(resolve => setTimeout(resolve, 5));
      const newerAct = tabB.runSettingsSync({
        api: async <T,>() => new Promise<T>((_, reject) => { rejectNewer = reject; }),
        clerkToken: tok7,
        accountId: sub7,
        mode: 'auto',
        strategy: 'merge',
        activate: true,
      });
      for (let i = 0; i < 50 && !rejectNewer; i++) await new Promise(resolve => setTimeout(resolve, 5));
      const pull7 = await tabB.runSettingsSync({ api: appApi, clerkToken: tok7, accountId: sub7, mode: 'pull' });
      assert.equal(pull7.superseded, true);

      rejectNewer(new Error('newer failed'));
      await assert.rejects(newerAct, /newer failed/);
      assert.ok(browserStorage.getItem('papilot:connect:sync-client-baseline'), 'P2 #7: Baseline stays while older activation is still in flight');
      rejectOlder(new Error('older failed'));
      await assert.rejects(olderAct, /older failed/);
      assert.equal(browserStorage.getItem('papilot:connect:sync-client-baseline'), null, 'P2 #7: Last failing activation must flush deferred disable even when newer failed first');

      // P2 #8: Already-superseded disabled pull must NOT poison a newer activation started after clear + v2 activation
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      tabA.clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });
      const sub8 = 'user_p37_8';
      const tok8 = makeJwt(sub8);
      await tabA.runSettingsSync({ api: appApi, clerkToken: tok8, accountId: sub8, mode: 'auto', strategy: 'merge', activate: true });
      connect.sync.updateConfig({ enabled: false });
      let releaseStalePull!: () => void;
      const stalePullPromise = tabB.runSettingsSync({
        api: async <T,>(route: string, body?: unknown) => {
          const result = await appApi<T>(route, body);
          await new Promise<void>(resolve => { releaseStalePull = resolve; });
          return result;
        },
        clerkToken: tok8,
        accountId: sub8,
        mode: 'pull',
      });
      for (let i = 0; i < 50 && !releaseStalePull; i++) await new Promise(resolve => setTimeout(resolve, 5));
      // Explicit clear, then valid v2 activation succeeds, then another activation starts
      tabA.clearClientSyncBaseline();
      getCloud(sub8).version = 2;
      getCloud(sub8).payload = {
        schemaVersion: 1,
        preferences: { client: { 'papilot:language': 'fr' }, server: {} },
        shortcuts: { client: {} },
        memory: '',
        skills: {},
      };
      const v2Act = await tabA.runSettingsSync({ api: appApi, clerkToken: tok8, accountId: sub8, mode: 'auto', strategy: 'merge', activate: true });
      assert.equal(v2Act.state.version, 2);
      let rejectLaterAct!: (err: Error) => void;
      const laterAct = tabA.runSettingsSync({
        api: async <T,>() => new Promise<T>((_, reject) => { rejectLaterAct = reject; }),
        clerkToken: tok8,
        accountId: sub8,
        mode: 'auto',
        strategy: 'merge',
        activate: true,
      });
      for (let i = 0; i < 50 && !rejectLaterAct; i++) await new Promise(resolve => setTimeout(resolve, 5));
      // Release old v1 disabled pull; it MUST NOT mark laterAct as deferredDisable
      releaseStalePull();
      const staleRes = await stalePullPromise;
      assert.equal(staleRes.superseded, true);
      rejectLaterAct(new Error('later failed'));
      await assert.rejects(laterAct, /later failed/);
      const baseline8 = JSON.parse(browserStorage.getItem('papilot:connect:sync-client-baseline') || 'null') as { version?: number } | null;
      assert.equal(baseline8?.version, 2, 'P2 #8: Stale disabled pull must not poison later activation to clear valid v2 baseline');
      tabA.clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });
    }
  } finally {
    onPostHook = null;
    afterPostCommitHook = null;
    syncAny.applyLocalMemory = origApply;
    syncAny.readLocalMemory = origRead;
    await connect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 38 regressions: agreed-replacement peer additions, 409 Use-cloud read failure, section-replacement sibling preservation, explicit deletion provenance, adjacent replacement heading order, Myers repeated-rule LCS, initial-409 failed-write shared base, and browser deferred-disable propagation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-p38-'));
  const relayUrl = 'https://relay-p38.example.test';
  const csrf = 'csrf-p38';
  const makeJwt = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')}.${Buffer.from(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.sig`;

  const clouds = new Map<string, { version: number; clearGeneration: number; payload: Record<string, unknown> | null }>();
  const getCloud = (sub: string) => {
    let box = clouds.get(sub);
    if (!box) {
      box = { version: 0, clearGeneration: 0, payload: null };
      clouds.set(sub, box);
    }
    return box;
  };
  let onPostHook: ((sub: string) => void) | null = null;
  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const auth = String((init?.headers as Record<string, string> | undefined)?.authorization ?? '');
    const token = auth.replace(/^Bearer\s+/i, '');
    const sub = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')).sub as string;
    const box = getCloud(sub);
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'GET') {
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        payload: box.payload,
        updatedAt: box.version > 0 ? new Date().toISOString() : null,
        updatedByDevice: box.version > 0 ? 'Peer' : null,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/settings-sync' && (method === 'PUT' || method === 'POST')) {
      if (onPostHook) onPostHook(sub);
      const body = JSON.parse(String(init?.body ?? '{}')) as { expectedVersion: number; payload: Record<string, unknown> };
      if (body.expectedVersion !== box.version) {
        return new Response(JSON.stringify({
          error: 'version_conflict',
          version: box.version,
          clearGeneration: box.clearGeneration,
          payload: box.payload,
          updatedAt: box.version > 0 ? new Date().toISOString() : null,
          updatedByDevice: 'Peer',
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      box.version += 1;
      box.payload = body.payload;
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        updatedAt: new Date().toISOString(),
        updatedByDevice: 'Local',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync') {
      return new Response(JSON.stringify(
        method === 'GET' ? { events: [], nextSeq: 0, hasMore: false, totalCount: 0 } : { accepted: 0, latestSeq: 0 },
      ), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  const dataDir = path.join(dir, 'host');
  const memDir = path.join(dataDir, 'memory');
  const skillsDir = path.join(dataDir, 'skills');
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  const runtime = await createRuntime(dataDir);
  const memory = new Memory({ user: memDir });
  const skillsLib = new SkillLibrary({ builtin: path.join(dataDir, 'builtin'), user: skillsDir });
  const connect = new ConnectService({
    dataDir,
    version: '0.16.0',
    label: 'Host-P38',
    getLocalOrigin: () => 'http://127.0.0.1:7745',
    config: {
      enabled: true,
      relayUrl,
      clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
      clerkFrontendApiUrl: '',
      clerkJwtTemplate: 'papilot-relay',
      clerkOAuthClientId: '',
      hostedAppUrl: '',
    },
    store: runtime.store,
    getMemory: () => memory,
    skillLibrary: skillsLib,
    fetcher: mockFetch,
  });
  const app = await buildApp({
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    serialGit: gitQueue(),
    dist: path.join(dataDir, 'dist'),
    version: '0.16.0',
    connect,
    csrf,
    listener: { kind: 'local', port: 7745, publicOrigin: '', owner: '' },
  });
  connect.bindSettingsSources({ store: runtime.store, getMemory: () => memory, skillLibrary: skillsLib });
  const memFile = path.join(memDir, 'memory.md');
  const syncAny = connect.sync as unknown as {
    applyLocalMemory: (text: string, expectedLocalText?: string) => 'written' | 'unchanged' | 'intervening';
    readLocalMemory: () => { ok: true; value: string } | { ok: false; error: string };
  };
  const origApply = syncAny.applyLocalMemory.bind(connect.sync);
  const origRead = syncAny.readLocalMemory.bind(connect.sync);

  try {
    // --- 1. P1 #1: Retrying accepted A2|B|Z after disk write failure preserves peer addition B ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p38_1';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, 'A\nZ\n', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7745', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      fs.writeFileSync(memFile, 'A2\nZ\n', 'utf8');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: 'A\nB\nZ\n' };
      let failWriteOnce = true;
      syncAny.applyLocalMemory = (text, expected) => {
        if (failWriteOnce) {
          failWriteOnce = false;
          throw Object.assign(new Error('EACCES: write failed'), { code: 'EACCES' });
        }
        return origApply(text, expected);
      };
      try {
        await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7745', 'x-papilot-token': csrf },
          payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
        });
        assert.equal((box.payload as { memory?: string }).memory, 'A2\nB\nZ\n');
        await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7745', 'x-papilot-token': csrf },
          payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
        });
        assert.equal(fs.readFileSync(memFile, 'utf8'), 'A2\nB\nZ\n', 'P1 #1: Retry must preserve B on disk');
        assert.equal((box.payload as { memory?: string }).memory, 'A2\nB\nZ\n', 'P1 #1: Retry must preserve B in cloud');
      } finally {
        syncAny.applyLocalMemory = origApply;
      }
    }

    // --- 2. P1 #2: Deferred Use-cloud 409 retry read failure must skip memory and preserve USER-EDIT ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p38_2';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      box.version = 1;
      box.payload = {
        schemaVersion: 1,
        preferences: { client: { 'papilot:language': 'en' }, server: {} },
        shortcuts: { client: {} },
        memory: 'CLOUD',
        skills: {},
      };
      fs.writeFileSync(memFile, 'OLD', 'utf8');
      let failWriteOnce = true;
      syncAny.applyLocalMemory = (text, expected) => {
        if (failWriteOnce) {
          failWriteOnce = false;
          throw Object.assign(new Error('EACCES: write failed'), { code: 'EACCES' });
        }
        return origApply(text, expected);
      };
      try {
        await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7745', 'x-papilot-token': csrf },
          payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'replace-local', activate: true },
        });
      } finally {
        syncAny.applyLocalMemory = origApply;
      }
      let readsAfterConflict = 0;
      let fired = false;
      onPostHook = (s) => {
        if (s === sub && !fired) {
          fired = true;
          fs.writeFileSync(memFile, 'USER-EDIT', 'utf8');
          box.version += 1;
          box.payload = { ...(box.payload ?? {}), preferences: { client: { 'papilot:language': 'de' }, server: {} } };
          syncAny.readLocalMemory = () => {
            readsAfterConflict += 1;
            // Allow preRetryLocal capture (call 1), fail inside deferred replacement reconciliation (call 2).
            if (readsAfterConflict === 2) {
              return { ok: false, error: 'Could not read personal memory for sync.' };
            }
            return origRead();
          };
        }
      };
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7745', 'x-papilot-token': csrf },
          payload: {
            clerkToken: tok,
            expectedUserId: sub,
            mode: 'auto',
            clientSettings: { 'papilot:theme': 'dark' },
          },
        });
        assert.equal(res.statusCode, 200, res.body);
        assert.equal(fired, true);
        assert.equal(fs.readFileSync(memFile, 'utf8'), 'USER-EDIT', 'P1 #2: 409 retry read failure must NOT overwrite USER-EDIT with CLOUD');
        assert.ok(res.json().state.lastError, 'P1 #2: Read failure must be surfaced in lastError');
      } finally {
        onPostHook = null;
        syncAny.readLocalMemory = origRead;
      }
    }

    // --- 3. P1 #3: Replacing deleted section ## B with ## D|Q still preserves unrelated sibling ## C|W ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p38_3';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, '## A\nX\n\n## B\nY\n', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7745', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      fs.writeFileSync(memFile, '## A\nX\n\n## D\nQ\n', 'utf8');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: '## A\nX\n\n## B\nY\nZ\n\n## C\nW\n' };
      const res = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7745', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
      });
      assert.equal(res.statusCode, 200, res.body);
      const disk = fs.readFileSync(memFile, 'utf8');
      assert.ok(disk.includes('## D\nQ') && disk.includes('## C\nW') && !disk.includes('\nZ\n'), `P1 #3: Must keep ## D|Q and ## C|W while dropping Z: ${disk}`);
    }

    // --- 4. P1 #4: Explicit local deletion of Y is not overridden by remote replacing X|Y with X2|Y2 ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p38_4';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, 'Intro\nX\nY\n', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7745', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      fs.writeFileSync(memFile, 'Intro\nX\n', 'utf8');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: 'Intro\nX2\nY2\n' };
      const res = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7745', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
      });
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(fs.readFileSync(memFile, 'utf8'), 'Intro\nX\n', 'P1 #4: Local deletion of Y must win over conflicting remote X2|Y2');
      assert.equal((box.payload as { memory?: string }).memory, 'Intro\nX\n');
    }

    // --- 5. P2 #5: Adjacent replacement ending with new heading ## B|Y does not migrate peer rule R under ## B ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p38_5';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, '## A\nX\n', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7745', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      fs.writeFileSync(memFile, '## A\nX2\n\n## B\nY\n', 'utf8');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: '## A\nX\nR\n' };
      const res = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7745', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
      });
      assert.equal(res.statusCode, 200, res.body);
      const disk = fs.readFileSync(memFile, 'utf8');
      assert.ok(
        disk.indexOf('R') > disk.indexOf('X2') && disk.indexOf('R') < disk.indexOf('## B'),
        `P2 #5: Peer rule R must remain under ## A before ## B: ${disk}`,
      );
    }

    // --- 6. P2 #6: Large repeated-rule document (600+ lines, zero unique anchors) preserves both edits via Myers ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p38_6';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      const middle: string[] = [];
      for (let i = 1; i <= 300; i++) {
        middle.push(`- Pair rule ${i}`, `- Pair rule ${i}`);
      }
      const baseLines = ['- Bookend', ...middle, '- Bookend', '- Tail'];
      const localLines = [...middle, '- Bookend', '- Tail edited'];
      const peerLines = [...baseLines];
      peerLines[301] = '- Pair rule 151 (peer edited)';
      fs.writeFileSync(memFile, `${baseLines.join('\n')}\n`, 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7745', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      fs.writeFileSync(memFile, `${localLines.join('\n')}\n`, 'utf8');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: `${peerLines.join('\n')}\n` };
      const res = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7745', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
      });
      assert.equal(res.statusCode, 200, res.body);
      const disk = fs.readFileSync(memFile, 'utf8');
      assert.ok(disk.startsWith('- Pair rule 1\n'), 'P2 #6: First bookend deletion preserved');
      assert.ok(disk.includes('- Pair rule 151 (peer edited)\n'), 'P2 #6: Middle peer edit preserved despite zero unique anchors');
      assert.ok(disk.endsWith('- Tail edited\n'), 'P2 #6: Tail edit preserved');
    }

    // --- 7. P2 #7: Initial-activation 409 followed by failed disk commit retains shared A|Z baseline on retry ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p38_7';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      box.version = 1;
      box.payload = {
        schemaVersion: 1,
        preferences: { client: { 'papilot:language': 'en' }, server: {} },
        shortcuts: { client: {} },
        memory: 'A\nZ\n',
        skills: {},
      };
      fs.writeFileSync(memFile, 'A\nZ\n', 'utf8');
      let fired = false;
      onPostHook = (s) => {
        if (s === sub && !fired) {
          fired = true;
          fs.writeFileSync(memFile, 'A2\nZ\n', 'utf8');
          box.version += 1;
          box.payload = { ...(box.payload ?? {}), memory: 'A\nZ2\n' };
        }
      };
      let failWriteOnce = true;
      syncAny.applyLocalMemory = (text, expected) => {
        if (failWriteOnce) {
          failWriteOnce = false;
          throw Object.assign(new Error('EACCES: write failed'), { code: 'EACCES' });
        }
        return origApply(text, expected);
      };
      try {
        const res1 = await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7745', 'x-papilot-token': csrf },
          payload: {
            clerkToken: tok,
            expectedUserId: sub,
            mode: 'auto',
            strategy: 'merge',
            activate: true,
            clientSettings: { 'papilot:theme': 'dark' },
          },
        });
        assert.equal(res1.statusCode, 200, res1.body);
        assert.equal(fired, true);
        assert.equal((box.payload as { memory?: string }).memory, 'A2\nZ2\n');
        assert.equal(fs.readFileSync(memFile, 'utf8'), 'A2\nZ\n');
      } finally {
        onPostHook = null;
        syncAny.applyLocalMemory = origApply;
      }
      const res2 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7745', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
      });
      assert.equal(res2.statusCode, 200, res2.body);
      assert.equal(fs.readFileSync(memFile, 'utf8'), 'A2\nZ2\n', 'P2 #7: Retry must converge to A2|Z2 without resurrecting Z');
      assert.equal((box.payload as { memory?: string }).memory, 'A2\nZ2\n');
    }

    // --- 8 & 9. P2 #8 & P2 #9: Browser deferred-disable propagation & delayed disabled pull after failed activation ---
    {
      const tabA = await import('../src/web/connect/settings-sync.ts');
      const tabBUrl = new URL('../src/web/connect/settings-sync.ts?tab=p38_b', import.meta.url).href;
      const tabB = (await import(tabBUrl)) as typeof tabA;
      const { browserStorage } = await import('../src/web/storage.ts');
      const appApi = async <T,>(route: string, body?: unknown): Promise<T> => {
        const res = await app.inject({
          method: body !== undefined ? 'POST' : 'GET',
          url: `/api${route}`,
          headers: { host: '127.0.0.1:7745', 'x-papilot-token': csrf },
          ...(body !== undefined ? { payload: body as Record<string, unknown> } : {}),
        });
        if (res.statusCode >= 400) throw new Error(res.body);
        return res.json() as T;
      };

      // P2 #8: Start A -> disabled pull marks A -> start B -> reject A -> reject B -> clears stale baseline
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      tabA.clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });
      const sub8 = 'user_p38_8';
      const tok8 = makeJwt(sub8);
      await tabA.runSettingsSync({ api: appApi, clerkToken: tok8, accountId: sub8, mode: 'auto', strategy: 'merge', activate: true });
      connect.sync.updateConfig({ enabled: false });
      let rejectA!: (err: Error) => void;
      let rejectB!: (err: Error) => void;
      const actA = tabA.runSettingsSync({
        api: async <T,>() => new Promise<T>((_, reject) => { rejectA = reject; }),
        clerkToken: tok8,
        accountId: sub8,
        mode: 'auto',
        strategy: 'merge',
        activate: true,
      });
      for (let i = 0; i < 50 && !rejectA; i++) await new Promise(resolve => setTimeout(resolve, 5));
      const pull8 = await tabB.runSettingsSync({ api: appApi, clerkToken: tok8, accountId: sub8, mode: 'pull' });
      assert.equal(pull8.superseded, true);
      const actB = tabB.runSettingsSync({
        api: async <T,>() => new Promise<T>((_, reject) => { rejectB = reject; }),
        clerkToken: tok8,
        accountId: sub8,
        mode: 'auto',
        strategy: 'merge',
        activate: true,
      });
      for (let i = 0; i < 50 && !rejectB; i++) await new Promise(resolve => setTimeout(resolve, 5));
      rejectA(new Error('A failed'));
      await assert.rejects(actA, /A failed/);
      assert.ok(browserStorage.getItem('papilot:connect:sync-client-baseline'), 'P2 #8: Baseline stays while B is in flight');
      rejectB(new Error('B failed'));
      await assert.rejects(actB, /B failed/);
      assert.equal(browserStorage.getItem('papilot:connect:sync-client-baseline'), null, 'P2 #8: Inherited deferred disable must clear baseline when B fails');

      // P2 #9: Delayed disabled pull arrives AFTER an activation started and failed -> clears stale baseline
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      tabA.clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });
      const sub9 = 'user_p38_9';
      const tok9 = makeJwt(sub9);
      await tabA.runSettingsSync({ api: appApi, clerkToken: tok9, accountId: sub9, mode: 'auto', strategy: 'merge', activate: true });
      connect.sync.updateConfig({ enabled: false });
      let releasePull9!: () => void;
      const delayedPull9 = tabB.runSettingsSync({
        api: async <T,>(route: string, body?: unknown) => {
          const result = await appApi<T>(route, body);
          await new Promise<void>(resolve => { releasePull9 = resolve; });
          return result;
        },
        clerkToken: tok9,
        accountId: sub9,
        mode: 'pull',
      });
      for (let i = 0; i < 50 && !releasePull9; i++) await new Promise(resolve => setTimeout(resolve, 5));
      await assert.rejects(
        tabA.runSettingsSync({
          api: async () => { throw new Error('activation failed'); },
          clerkToken: tok9,
          accountId: sub9,
          mode: 'auto',
          strategy: 'merge',
          activate: true,
        }),
        /activation failed/,
      );
      releasePull9();
      const res9 = await delayedPull9;
      assert.equal(res9.superseded, undefined, 'P2 #9: Failed activation must not supersede delayed disabled pull');
      assert.equal(browserStorage.getItem('papilot:connect:sync-client-baseline'), null, 'P2 #9: Delayed disabled pull must clear stale baseline after failed activation');
      tabA.clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });
    }
  } finally {
    onPostHook = null;
    syncAny.applyLocalMemory = origApply;
    syncAny.readLocalMemory = origRead;
    await connect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 39 regressions: unreadable pre-POST Use-cloud snapshot, shared-boundary cluster edits, ancestor-qualified heading removal, peer-only initial-409 shared base, leading sibling heading order, disjoint initial merge structure, absent-baseline deferred disable, and expired activation deferred disable', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-p39-'));
  const relayUrl = 'https://relay-p39.example.test';
  const csrf = 'csrf-p39';
  const makeJwt = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')}.${Buffer.from(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.sig`;

  const clouds = new Map<string, { version: number; clearGeneration: number; payload: Record<string, unknown> | null }>();
  const getCloud = (sub: string) => {
    let box = clouds.get(sub);
    if (!box) {
      box = { version: 0, clearGeneration: 0, payload: null };
      clouds.set(sub, box);
    }
    return box;
  };
  let onPostHook: ((sub: string) => void) | null = null;
  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const auth = String((init?.headers as Record<string, string> | undefined)?.authorization ?? '');
    const token = auth.replace(/^Bearer\s+/i, '');
    const sub = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')).sub as string;
    const box = getCloud(sub);
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'GET') {
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        payload: box.payload,
        updatedAt: box.version > 0 ? new Date().toISOString() : null,
        updatedByDevice: box.version > 0 ? 'Peer' : null,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/settings-sync' && (method === 'PUT' || method === 'POST')) {
      if (onPostHook) onPostHook(sub);
      const body = JSON.parse(String(init?.body ?? '{}')) as { expectedVersion: number; payload: Record<string, unknown> };
      if (body.expectedVersion !== box.version) {
        return new Response(JSON.stringify({
          error: 'version_conflict',
          version: box.version,
          clearGeneration: box.clearGeneration,
          payload: box.payload,
          updatedAt: box.version > 0 ? new Date().toISOString() : null,
          updatedByDevice: 'Peer',
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      box.version += 1;
      box.payload = body.payload;
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        updatedAt: new Date().toISOString(),
        updatedByDevice: 'Local',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync') {
      return new Response(JSON.stringify(
        method === 'GET' ? { events: [], nextSeq: 0, hasMore: false, totalCount: 0 } : { accepted: 0, latestSeq: 0 },
      ), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  const dataDir = path.join(dir, 'host');
  const memDir = path.join(dataDir, 'memory');
  const skillsDir = path.join(dataDir, 'skills');
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  const runtime = await createRuntime(dataDir);
  const memory = new Memory({ user: memDir });
  const skillsLib = new SkillLibrary({ builtin: path.join(dataDir, 'builtin'), user: skillsDir });
  const connect = new ConnectService({
    dataDir,
    version: '0.16.0',
    label: 'Host-P39',
    getLocalOrigin: () => 'http://127.0.0.1:7746',
    config: {
      enabled: true,
      relayUrl,
      clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
      clerkFrontendApiUrl: '',
      clerkJwtTemplate: 'papilot-relay',
      clerkOAuthClientId: '',
      hostedAppUrl: '',
    },
    store: runtime.store,
    getMemory: () => memory,
    skillLibrary: skillsLib,
    fetcher: mockFetch,
  });
  const app = await buildApp({
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    serialGit: gitQueue(),
    dist: path.join(dataDir, 'dist'),
    version: '0.16.0',
    connect,
    csrf,
    listener: { kind: 'local', port: 7746, publicOrigin: '', owner: '' },
  });
  connect.bindSettingsSources({ store: runtime.store, getMemory: () => memory, skillLibrary: skillsLib });
  const memFile = path.join(memDir, 'memory.md');
  const syncAny = connect.sync as unknown as {
    applyLocalMemory: (text: string, expectedLocalText?: string) => 'written' | 'unchanged' | 'intervening';
    readLocalMemory: () => { ok: true; value: string } | { ok: false; error: string };
  };
  const origApply = syncAny.applyLocalMemory.bind(connect.sync);
  const origRead = syncAny.readLocalMemory.bind(connect.sync);

  try {
    // --- 1. P1 #1: Failed pre-POST captureLocalDiskSnapshot memory read must not let deferred Use-cloud overwrite USER-EDIT ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p39_1';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      box.version = 1;
      box.payload = {
        schemaVersion: 1,
        preferences: { client: { 'papilot:language': 'en' }, server: {} },
        shortcuts: { client: {} },
        memory: 'CLOUD',
        skills: {},
      };
      fs.writeFileSync(memFile, 'OLD', 'utf8');
      let failWriteOnce = true;
      syncAny.applyLocalMemory = (text, expected) => {
        if (failWriteOnce) {
          failWriteOnce = false;
          throw Object.assign(new Error('EACCES: write failed'), { code: 'EACCES' });
        }
        return origApply(text, expected);
      };
      try {
        await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7746', 'x-papilot-token': csrf },
          payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'replace-local', activate: true },
        });
      } finally {
        syncAny.applyLocalMemory = origApply;
      }
      let readCount = 0;
      syncAny.readLocalMemory = () => {
        readCount += 1;
        // Call 1: fingerprint validation succeeds; Call 2: prePutLocal capture fails.
        if (readCount === 2) {
          return { ok: false, error: 'Could not read personal memory for sync.' };
        }
        return origRead();
      };
      let fired = false;
      onPostHook = (s) => {
        if (s === sub && !fired) {
          fired = true;
          fs.writeFileSync(memFile, 'USER-EDIT', 'utf8');
          box.version += 1;
          box.payload = { ...(box.payload ?? {}), preferences: { client: { 'papilot:language': 'de' }, server: {} } };
        }
      };
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7746', 'x-papilot-token': csrf },
          payload: {
            clerkToken: tok,
            expectedUserId: sub,
            mode: 'auto',
            clientSettings: { 'papilot:theme': 'dark' },
          },
        });
        assert.equal(res.statusCode, 200, res.body);
        assert.equal(fired, true);
        assert.equal(fs.readFileSync(memFile, 'utf8'), 'USER-EDIT', 'P1 #1: Unreadable pre-POST snapshot must NOT overwrite USER-EDIT');
        assert.ok(res.json().state.lastError, 'P1 #1: Must report read error warning');
      } finally {
        onPostHook = null;
        syncAny.readLocalMemory = origRead;
      }
    }

    // --- 2. P1 #2: Shared boundary heading ## B preserves remote replacement X2 and peer addition Y ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p39_2';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, '## A\nX\n', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7746', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      fs.writeFileSync(memFile, '## A\nX\nR\n\n## B\nW\n', 'utf8');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: '## A\nX2\n\n## B\nY\n' };
      const res = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7746', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
      });
      assert.equal(res.statusCode, 200, res.body);
      const disk = fs.readFileSync(memFile, 'utf8');
      assert.ok(
        disk.includes('X2') && !disk.includes('\nX\n') && disk.includes('R') && disk.includes('## B') && disk.includes('W') && disk.includes('Y'),
        `P1 #2: Must preserve X2, R under ## A and both W, Y under ## B: ${disk}`,
      );
      assert.ok(disk.indexOf('R') < disk.indexOf('## B'), `P1 #2: R must stay under ## A before ## B: ${disk}`);
    }

    // --- 3. P1 #3: Removing ### Notes under ## A must not strip W under ## C / ### Notes ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p39_3';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, '## A\n### Notes\nX\n', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7746', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      fs.writeFileSync(memFile, '## A\n', 'utf8');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: '## A\n### Notes\nX\nY\n\n## C\n### Notes\nW\n' };
      const res = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7746', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
      });
      assert.equal(res.statusCode, 200, res.body);
      const disk = fs.readFileSync(memFile, 'utf8');
      assert.ok(disk.includes('## C\n### Notes\nW') && !disk.includes('\nY\n'), `P1 #3: Must drop Y under deleted ## A/### Notes while keeping W under ## C/### Notes: ${disk}`);
    }

    // --- 4. P2 #4: Peer-only edit during initial 409 followed by failed disk write preserves shared A|Z base ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p39_4';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      box.version = 1;
      box.payload = {
        schemaVersion: 1,
        preferences: { client: { 'papilot:language': 'en' }, server: {} },
        shortcuts: { client: {} },
        memory: 'A\nZ\n',
        skills: {},
      };
      fs.writeFileSync(memFile, 'A\nZ\n', 'utf8');
      let fired = false;
      onPostHook = (s) => {
        if (s === sub && !fired) {
          fired = true;
          box.version += 1;
          box.payload = { ...(box.payload ?? {}), memory: 'A\nZ2\n' };
        }
      };
      let failWriteOnce = true;
      syncAny.applyLocalMemory = (text, expected) => {
        if (failWriteOnce) {
          failWriteOnce = false;
          throw Object.assign(new Error('EACCES: write failed'), { code: 'EACCES' });
        }
        return origApply(text, expected);
      };
      try {
        const res1 = await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7746', 'x-papilot-token': csrf },
          payload: {
            clerkToken: tok,
            expectedUserId: sub,
            mode: 'auto',
            strategy: 'merge',
            activate: true,
            clientSettings: { 'papilot:theme': 'dark' },
          },
        });
        assert.equal(res1.statusCode, 200, res1.body);
        assert.equal(fired, true);
      } finally {
        onPostHook = null;
        syncAny.applyLocalMemory = origApply;
      }
      const res2 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7746', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
      });
      assert.equal(res2.statusCode, 200, res2.body);
      assert.equal(fs.readFileSync(memFile, 'utf8'), 'A\nZ2\n', 'P2 #4: Retry must adopt A|Z2 without resurrecting Z');
      assert.equal((box.payload as { memory?: string }).memory, 'A\nZ2\n');
    }

    // --- 5. P2 #5: Leading sibling insertion ## C|W does not move peer rule R out of ## A ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p39_5';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, '## A\nX\n\n## B\nY\n', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7746', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      fs.writeFileSync(memFile, '## A\nX\n\n## C\nW\n\n## B\nY\n', 'utf8');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: '## A\nX\nR\n\n## D\nQ\n' };
      const res = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7746', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
      });
      assert.equal(res.statusCode, 200, res.body);
      const disk = fs.readFileSync(memFile, 'utf8');
      assert.ok(
        disk.indexOf('R') > disk.indexOf('## A') && disk.indexOf('R') < disk.indexOf('## C') && disk.indexOf('R') < disk.indexOf('## D'),
        `P2 #5: Peer rule R must stay under ## A before ## C and ## D: ${disk}`,
      );
    }

    // --- 6. P2 #6: Disjoint initial merges keep standard header at top and global rules before remote headings ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub6a = 'user_p39_6a';
      const tok6a = makeJwt(sub6a);
      const box6a = getCloud(sub6a);
      box6a.version = 1;
      box6a.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: '## Peer\n- Remote\n', skills: {} };
      fs.writeFileSync(memFile, '- Local\n', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7746', 'x-papilot-token': csrf },
        payload: { clerkToken: tok6a, expectedUserId: sub6a, mode: 'auto', strategy: 'merge', activate: true },
      });
      const disk6a = fs.readFileSync(memFile, 'utf8');
      assert.ok(disk6a.indexOf('- Local') < disk6a.indexOf('## Peer'), `P2 #6a: Global - Local must precede ## Peer: ${disk6a}`);

      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub6b = 'user_p39_6b';
      const tok6b = makeJwt(sub6b);
      const box6b = getCloud(sub6b);
      box6b.version = 1;
      box6b.payload = { schemaVersion: 1, preferences: { client: {}, server: {} }, shortcuts: { client: {} }, memory: '## Peer\n- Remote\n', skills: {} };
      fs.writeFileSync(memFile, '# Papilot memory\n\n- Local\n', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7746', 'x-papilot-token': csrf },
        payload: { clerkToken: tok6b, expectedUserId: sub6b, mode: 'auto', strategy: 'merge', activate: true },
      });
      const disk6b = fs.readFileSync(memFile, 'utf8');
      assert.ok(disk6b.startsWith('# Papilot memory\n'), `P2 #6b: Standard header must remain at top: ${disk6b}`);
      assert.ok(disk6b.indexOf('- Local') < disk6b.indexOf('## Peer'), `P2 #6b: Global - Local must precede ## Peer: ${disk6b}`);
    }

    // --- 7 & 8. P2 #7 & P2 #8: Absent-baseline deferred disable & expired activation entry deferred disable ---
    {
      const tabA = await import('../src/web/connect/settings-sync.ts');
      const tabBUrl = new URL('../src/web/connect/settings-sync.ts?tab=p39_b', import.meta.url).href;
      const tabB = (await import(tabBUrl)) as typeof tabA;
      const { browserStorage } = await import('../src/web/storage.ts');
      const appApi = async <T,>(route: string, body?: unknown): Promise<T> => {
        const res = await app.inject({
          method: body !== undefined ? 'POST' : 'GET',
          url: `/api${route}`,
          headers: { host: '127.0.0.1:7746', 'x-papilot-token': csrf },
          ...(body !== undefined ? { payload: body as Record<string, unknown> } : {}),
        });
        if (res.statusCode >= 400) throw new Error(res.body);
        return res.json() as T;
      };

      // P2 #7: Fresh browser (no baseline) with delayed enabled pull -> server disables -> activation fails after deferred disabled pull -> old enabled pull must be superseded
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      tabA.clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });
      browserStorage.removeItem('papilot:theme');
      const sub7 = 'user_p39_7';
      const tok7 = makeJwt(sub7);
      const box7 = getCloud(sub7);
      box7.version = 1;
      box7.payload = {
        schemaVersion: 1,
        preferences: { client: { 'papilot:theme': 'dark' }, server: {} },
        shortcuts: { client: {} },
        memory: '',
        skills: {},
      };
      // Enable sync on server directly without populating browser baseline
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7746', 'x-papilot-token': csrf },
        payload: { clerkToken: tok7, expectedUserId: sub7, mode: 'auto', strategy: 'merge', activate: true },
      });
      let releaseOldEnabledPull!: () => void;
      const oldEnabledPull = tabA.runSettingsSync({
        api: async <T,>(route: string, body?: unknown) => {
          const result = await appApi<T>(route, body);
          await new Promise<void>(resolve => { releaseOldEnabledPull = resolve; });
          return result;
        },
        clerkToken: tok7,
        accountId: sub7,
        mode: 'pull',
      });
      for (let i = 0; i < 50 && !releaseOldEnabledPull; i++) await new Promise(resolve => setTimeout(resolve, 5));
      connect.sync.updateConfig({ enabled: false });
      let rejectAct7!: (err: Error) => void;
      const act7 = tabB.runSettingsSync({
        api: async <T,>() => new Promise<T>((_, reject) => { rejectAct7 = reject; }),
        clerkToken: tok7,
        accountId: sub7,
        mode: 'auto',
        strategy: 'merge',
        activate: true,
      });
      for (let i = 0; i < 50 && !rejectAct7; i++) await new Promise(resolve => setTimeout(resolve, 5));
      const disabledPull7 = await tabB.runSettingsSync({ api: appApi, clerkToken: tok7, accountId: sub7, mode: 'pull' });
      assert.equal(disabledPull7.superseded, true);
      rejectAct7(new Error('act7 failed'));
      await assert.rejects(act7, /act7 failed/);
      releaseOldEnabledPull();
      const oldRes7 = await oldEnabledPull;
      assert.equal(oldRes7.superseded, true, 'P2 #7: Deferred disable on absent baseline must bump clearGen to supersede stale enabled pull');
      assert.equal(browserStorage.getItem('papilot:connect:sync-client-baseline'), null);
      assert.equal(browserStorage.getItem('papilot:theme'), null);

      // P2 #8: Expired (>5min) activation entry with deferredDisable must still clear stale baseline on rejection
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      tabA.clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });
      const sub8 = 'user_p39_8';
      const tok8 = makeJwt(sub8);
      await tabA.runSettingsSync({ api: appApi, clerkToken: tok8, accountId: sub8, mode: 'auto', strategy: 'merge', activate: true });
      assert.ok(browserStorage.getItem('papilot:connect:sync-client-baseline'));
      connect.sync.updateConfig({ enabled: false });
      let rejectAct8!: (err: Error) => void;
      const act8 = tabA.runSettingsSync({
        api: async <T,>() => new Promise<T>((_, reject) => { rejectAct8 = reject; }),
        clerkToken: tok8,
        accountId: sub8,
        mode: 'auto',
        strategy: 'merge',
        activate: true,
      });
      for (let i = 0; i < 50 && !rejectAct8; i++) await new Promise(resolve => setTimeout(resolve, 5));
      const disabledPull8 = await tabB.runSettingsSync({ api: appApi, clerkToken: tok8, accountId: sub8, mode: 'pull' });
      assert.equal(disabledPull8.superseded, true);
      // Advance Date.now() by 301s (past 5-minute TTL) before activation rejects
      const realNow = Date.now;
      const futureNow = realNow() + 301_000;
      Date.now = () => futureNow;
      try {
        rejectAct8(new Error('suspended tab timeout'));
        await assert.rejects(act8, /suspended tab timeout/);
      } finally {
        Date.now = realNow;
      }
      assert.equal(browserStorage.getItem('papilot:connect:sync-client-baseline'), null, 'P2 #8: Expired activation entry must still flush deferred baseline clear');
      tabA.clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });
    }
  } finally {
    onPostHook = null;
    syncAny.applyLocalMemory = origApply;
    syncAny.readLocalMemory = origRead;
    await connect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Astra Pass 40 regressions: unreadable pre-POST Use-cloud skills snapshot, remote section deletion vs local append, shared-boundary peer deletion, initial-409 peer clear/replace recovery, outer-inherited conflict ordering, partial-overlap header normalization, enabled-pull deferred-disable guard, and pre-capture TTL pruning', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-connect-p40-'));
  const relayUrl = 'https://relay-p40.example.test';
  const csrf = 'csrf-p40';
  const makeJwt = (sub: string) =>
    `${Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')}.${Buffer.from(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.sig`;

  const clouds = new Map<string, { version: number; clearGeneration: number; payload: Record<string, unknown> | null }>();
  const getCloud = (sub: string) => {
    let box = clouds.get(sub);
    if (!box) {
      box = { version: 0, clearGeneration: 0, payload: null };
      clouds.set(sub, box);
    }
    return box;
  };
  let onPostHook: ((sub: string) => void) | null = null;
  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const auth = String((init?.headers as Record<string, string> | undefined)?.authorization ?? '');
    const token = auth.replace(/^Bearer\s+/i, '');
    const sub = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')).sub as string;
    const box = getCloud(sub);
    if (parsed.pathname === '/v1/client/settings-sync' && method === 'GET') {
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        payload: box.payload,
        updatedAt: box.version > 0 ? new Date().toISOString() : null,
        updatedByDevice: box.version > 0 ? 'Peer' : null,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/settings-sync' && (method === 'PUT' || method === 'POST')) {
      if (onPostHook) onPostHook(sub);
      const body = JSON.parse(String(init?.body ?? '{}')) as { expectedVersion: number; payload: Record<string, unknown> };
      if (body.expectedVersion !== box.version) {
        return new Response(JSON.stringify({
          error: 'version_conflict',
          version: box.version,
          clearGeneration: box.clearGeneration,
          payload: box.payload,
          updatedAt: box.version > 0 ? new Date().toISOString() : null,
          updatedByDevice: 'Peer',
        }), { status: 409, headers: { 'content-type': 'application/json' } });
      }
      box.version += 1;
      box.payload = body.payload;
      return new Response(JSON.stringify({
        version: box.version,
        clearGeneration: box.clearGeneration,
        updatedAt: new Date().toISOString(),
        updatedByDevice: 'Local',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/v1/client/activity-sync') {
      return new Response(JSON.stringify(
        method === 'GET' ? { events: [], nextSeq: 0, hasMore: false, totalCount: 0 } : { accepted: 0, latestSeq: 0 },
      ), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  const dataDir = path.join(dir, 'host');
  const memDir = path.join(dataDir, 'memory');
  const skillsDir = path.join(dataDir, 'skills');
  fs.mkdirSync(memDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });
  const runtime = await createRuntime(dataDir);
  const memory = new Memory({ user: memDir });
  const skillsLib = new SkillLibrary({ builtin: path.join(dataDir, 'builtin'), user: skillsDir });
  const connect = new ConnectService({
    dataDir,
    version: '0.16.0',
    label: 'Host-P40',
    getLocalOrigin: () => 'http://127.0.0.1:7747',
    config: {
      enabled: true,
      relayUrl,
      clerkPublishableKey: 'pk_test_Y2xlcmsuZXhhbXBsZS5jb20k',
      clerkFrontendApiUrl: '',
      clerkJwtTemplate: 'papilot-relay',
      clerkOAuthClientId: '',
      hostedAppUrl: '',
    },
    store: runtime.store,
    getMemory: () => memory,
    skillLibrary: skillsLib,
    fetcher: mockFetch,
  });
  const app = await buildApp({
    store: runtime.store,
    workspace: runtime.workspace,
    manuscripts: runtime.manuscripts,
    changes: runtime.changes,
    serialGit: gitQueue(),
    dist: path.join(dataDir, 'dist'),
    version: '0.16.0',
    connect,
    csrf,
    listener: { kind: 'local', port: 7747, publicOrigin: '', owner: '' },
  });
  connect.bindSettingsSources({ store: runtime.store, getMemory: () => memory, skillLibrary: skillsLib });
  const memFile = path.join(memDir, 'memory.md');
  const syncAny = connect.sync as unknown as {
    applyLocalMemory: (text: string, expectedLocalText?: string) => 'written' | 'unchanged' | 'intervening';
    readLocalUserSkills: (opts?: { includeExcluded?: boolean }) => { ok: true; value: Record<string, string> } | { ok: false; error: string };
  };
  const origApply = syncAny.applyLocalMemory.bind(connect.sync);
  const origReadSkills = syncAny.readLocalUserSkills.bind(connect.sync);
  const skillMd = (name: string, body: string) => `---\nname: ${name}\ndescription: Test ${name}\n---\n\n${body}\n`;

  try {
    // --- 1. P1 #1: Unreadable pre-POST skills snapshot must not let deferred Use-cloud destroy intervening skill edits ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p40_1';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      box.version = 1;
      box.payload = {
        schemaVersion: 1,
        preferences: { client: { 'papilot:language': 'en' }, server: {} },
        shortcuts: { client: {} },
        memory: '',
        skills: { alpha: skillMd('alpha', 'CLOUD-ALPHA') },
      };
      skillsLib.save('user', 'alpha', skillMd('alpha', 'OLD-ALPHA'), undefined);
      // Fail initial replace-local skills read so 'skills' enters pendingReplaceLocalScopes (cross-platform, no chmod)
      let failInitialSkillsRead = true;
      syncAny.readLocalUserSkills = (opts) => {
        if (failInitialSkillsRead) {
          failInitialSkillsRead = false;
          return { ok: false, error: 'Could not read all personal skills for sync.' };
        }
        return origReadSkills(opts);
      };
      try {
        await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7747', 'x-papilot-token': csrf },
          payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'replace-local', activate: true },
        });
      } finally {
        syncAny.readLocalUserSkills = origReadSkills;
      }
      // Next sync: fail captureLocalDiskSnapshot's skills read (call 1), then during POST user edits alpha & creates beta + 409 conflict
      let failPrePostSkills = true;
      syncAny.readLocalUserSkills = (opts) => {
        if (failPrePostSkills) {
          failPrePostSkills = false;
          return { ok: false, error: 'Could not read all personal skills for sync.' };
        }
        return origReadSkills(opts);
      };
      let fired = false;
      onPostHook = (s) => {
        if (s === sub && !fired) {
          fired = true;
          fs.writeFileSync(path.join(skillsDir, 'alpha', 'SKILL.md'), skillMd('alpha', 'EDITED-ALPHA'), 'utf8');
          skillsLib.save('user', 'beta', skillMd('beta', 'NEW-BETA'), undefined);
          box.version += 1;
          box.payload = { ...(box.payload ?? {}), preferences: { client: { 'papilot:language': 'de' }, server: {} } };
        }
      };
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7747', 'x-papilot-token': csrf },
          payload: {
            clerkToken: tok,
            expectedUserId: sub,
            mode: 'auto',
            clientSettings: { 'papilot:theme': 'dark' },
          },
        });
        assert.equal(res.statusCode, 200, res.body);
        assert.equal(fired, true);
        assert.ok(fs.readFileSync(path.join(skillsDir, 'alpha', 'SKILL.md'), 'utf8').includes('EDITED-ALPHA'), 'P1 #1: Edited alpha must not be overwritten');
        assert.ok(fs.existsSync(path.join(skillsDir, 'beta', 'SKILL.md')), 'P1 #1: Newly created beta must not be deleted');
        assert.ok(res.json().state.lastError, 'P1 #1: Unreadable pre-POST skills snapshot must surface warning');
      } finally {
        onPostHook = null;
        syncAny.readLocalUserSkills = origReadSkills;
        fs.rmSync(path.join(skillsDir, 'alpha'), { recursive: true, force: true });
        fs.rmSync(path.join(skillsDir, 'beta'), { recursive: true, force: true });
      }
    }

    // --- 2. P1 #2: Remote section deletion vs local append preserves locally edited section ## B ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p40_2';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, '## A\nX\n\n## B\nY\n', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7747', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      fs.writeFileSync(memFile, '## A\nX\n\n## B\nY\nZ\n', 'utf8');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: '## A\nX\n' };
      const res = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7747', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
      });
      assert.equal(res.statusCode, 200, res.body);
      const disk = fs.readFileSync(memFile, 'utf8');
      assert.equal(disk, '## A\nX\n\n## B\nY\nZ\n', `P1 #2: Local section addition must preserve ## B instead of migrating Z into ## A: ${disk}`);
    }

    // --- 3. P1 #3: Shared-boundary merge honors peer deletion of X while keeping local R and both W, Y ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p40_3';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, '## A\nX\n', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7747', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      fs.writeFileSync(memFile, '## A\nX\nR\n\n## B\nW\n', 'utf8');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: '## A\n\n## B\nY\n' };
      const res = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7747', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
      });
      assert.equal(res.statusCode, 200, res.body);
      const disk = fs.readFileSync(memFile, 'utf8');
      assert.ok(!disk.includes('\nX\n') && disk.includes('R') && disk.includes('W') && disk.includes('Y'), `P1 #3: Must honor peer deletion of X while keeping R, W, Y: ${disk}`);
    }

    // --- 4. P2 #4: Initial 409 peer clear / complete replacement + failed disk write converges without resurrecting A|Z ---
    for (const [label, peerMem] of [['clear', ''], ['replace', 'REPLACED\n']] as const) {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = `user_p40_4_${label}`;
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      box.version = 1;
      box.payload = {
        schemaVersion: 1,
        preferences: { client: { 'papilot:language': 'en' }, server: {} },
        shortcuts: { client: {} },
        memory: 'A\nZ\n',
        skills: {},
      };
      fs.writeFileSync(memFile, 'A\nZ\n', 'utf8');
      let fired = false;
      onPostHook = (s) => {
        if (s === sub && !fired) {
          fired = true;
          box.version += 1;
          box.payload = { ...(box.payload ?? {}), memory: peerMem };
        }
      };
      let failWriteOnce = true;
      syncAny.applyLocalMemory = (text, expected) => {
        if (failWriteOnce) {
          failWriteOnce = false;
          throw Object.assign(new Error('EACCES: write failed'), { code: 'EACCES' });
        }
        return origApply(text, expected);
      };
      try {
        await app.inject({
          method: 'POST',
          url: '/api/connect/sync/now',
          headers: { host: '127.0.0.1:7747', 'x-papilot-token': csrf },
          payload: {
            clerkToken: tok,
            expectedUserId: sub,
            mode: 'auto',
            strategy: 'merge',
            activate: true,
            clientSettings: { 'papilot:theme': 'dark' },
          },
        });
        assert.equal(fired, true);
      } finally {
        onPostHook = null;
        syncAny.applyLocalMemory = origApply;
      }
      const res2 = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7747', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
      });
      assert.equal(res2.statusCode, 200, res2.body);
      assert.equal(fs.readFileSync(memFile, 'utf8'), peerMem, `P2 #4 (${label}): Must adopt ${JSON.stringify(peerMem)} without resurrecting A|Z`);
      assert.equal((box.payload as { memory?: string }).memory, peerMem);
    }

    // --- 5. P2 #5: Shared-boundary cluster inherits outer ## A context so R stays under ## A before ## C ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p40_5';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      fs.writeFileSync(memFile, '## A\nX\n', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7747', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      fs.writeFileSync(memFile, '## A\nX\nR\n\n## B\nW\n', 'utf8');
      box.version += 1;
      box.payload = { ...(box.payload ?? {}), memory: '## A\nX2\n\n## C\nQ\n\n## B\nY\n' };
      const res = await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7747', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto' },
      });
      assert.equal(res.statusCode, 200, res.body);
      const disk = fs.readFileSync(memFile, 'utf8');
      assert.ok(
        disk.indexOf('R') > disk.indexOf('X2') && disk.indexOf('R') < disk.indexOf('## C') && disk.indexOf('## C') < disk.indexOf('## B'),
        `P2 #5: R must stay under ## A before ## C and ## B: ${disk}`,
      );
    }

    // --- 6. P2 #6: Partially overlapping initial merge keeps # Papilot memory at the very top ---
    {
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      const sub = 'user_p40_6';
      const tok = makeJwt(sub);
      const box = getCloud(sub);
      box.version = 1;
      box.payload = {
        schemaVersion: 1,
        preferences: { client: {}, server: {} },
        shortcuts: { client: {} },
        memory: '# Papilot memory\n\n- both\n',
        skills: {},
      };
      fs.writeFileSync(memFile, '- local\n- both\n', 'utf8');
      await app.inject({
        method: 'POST',
        url: '/api/connect/sync/now',
        headers: { host: '127.0.0.1:7747', 'x-papilot-token': csrf },
        payload: { clerkToken: tok, expectedUserId: sub, mode: 'auto', strategy: 'merge', activate: true },
      });
      const disk = fs.readFileSync(memFile, 'utf8');
      assert.ok(disk.startsWith('# Papilot memory\n') && disk.includes('- local') && disk.includes('- both'), `P2 #6: Header must be at top: ${disk}`);
    }

    // --- 7 & 8. P2 #7 & P2 #8: Enabled pull blocked by pending deferred disable & pre-capture TTL pruning ---
    {
      const tabA = await import('../src/web/connect/settings-sync.ts');
      const tabBUrl = new URL('../src/web/connect/settings-sync.ts?tab=p40_b', import.meta.url).href;
      const tabB = (await import(tabBUrl)) as typeof tabA;
      const { browserStorage } = await import('../src/web/storage.ts');
      const appApi = async <T,>(route: string, body?: unknown): Promise<T> => {
        const res = await app.inject({
          method: body !== undefined ? 'POST' : 'GET',
          url: `/api${route}`,
          headers: { host: '127.0.0.1:7747', 'x-papilot-token': csrf },
          ...(body !== undefined ? { payload: body as Record<string, unknown> } : {}),
        });
        if (res.statusCode >= 400) throw new Error(res.body);
        return res.json() as T;
      };

      // P2 #7: Enabled pull releasing BEFORE activation rejects must NOT bypass deferred disable
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      tabA.clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });
      browserStorage.removeItem('papilot:theme');
      const sub7 = 'user_p40_7';
      const tok7 = makeJwt(sub7);
      const box7 = getCloud(sub7);
      box7.version = 1;
      box7.payload = {
        schemaVersion: 1,
        preferences: { client: { 'papilot:theme': 'dark' }, server: {} },
        shortcuts: { client: {} },
        memory: '',
        skills: {},
      };
      await tabA.runSettingsSync({ api: appApi, clerkToken: tok7, accountId: sub7, mode: 'auto', strategy: 'merge', activate: true });
      assert.ok(browserStorage.getItem('papilot:connect:sync-client-baseline'));
      let releaseOldPull7!: () => void;
      const oldPull7 = tabA.runSettingsSync({
        api: async <T,>(route: string, body?: unknown) => {
          const result = await appApi<T>(route, body);
          await new Promise<void>(resolve => { releaseOldPull7 = resolve; });
          return result;
        },
        clerkToken: tok7,
        accountId: sub7,
        mode: 'pull',
      });
      for (let i = 0; i < 50 && !releaseOldPull7; i++) await new Promise(resolve => setTimeout(resolve, 5));
      connect.sync.updateConfig({ enabled: false });
      let rejectAct7!: (err: Error) => void;
      const act7 = tabB.runSettingsSync({
        api: async <T,>() => new Promise<T>((_, reject) => { rejectAct7 = reject; }),
        clerkToken: tok7,
        accountId: sub7,
        mode: 'auto',
        strategy: 'merge',
        activate: true,
      });
      for (let i = 0; i < 50 && !rejectAct7; i++) await new Promise(resolve => setTimeout(resolve, 5));
      const disabledPull7 = await tabB.runSettingsSync({ api: appApi, clerkToken: tok7, accountId: sub7, mode: 'pull' });
      assert.equal(disabledPull7.superseded, true);
      // Release older enabled pull BEFORE rejecting activation
      releaseOldPull7();
      const oldPull7Res = await oldPull7;
      assert.equal(oldPull7Res.superseded, true, 'P2 #7: Enabled pull must be superseded while deferred disable is pending');
      rejectAct7(new Error('act7 failed'));
      await assert.rejects(act7, /act7 failed/);
      assert.equal(browserStorage.getItem('papilot:connect:sync-client-baseline'), null, 'P2 #7: Stale baseline must be cleared when activation rejects');

      // P2 #8: Fresh activation pruning an expired deferred entry must NOT supersede itself
      connect.clearConfirmedBrowserAccount();
      connect.sync.resetSyncCursor();
      tabA.clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });
      const sub8 = 'user_p40_8';
      const tok8 = makeJwt(sub8);
      await tabA.runSettingsSync({ api: appApi, clerkToken: tok8, accountId: sub8, mode: 'auto', strategy: 'merge', activate: true });
      connect.sync.updateConfig({ enabled: false });
      let rejectStaleAct8!: (err: Error) => void;
      const staleAct8 = tabA.runSettingsSync({
        api: async <T,>() => new Promise<T>((_, reject) => { rejectStaleAct8 = reject; }),
        clerkToken: tok8,
        accountId: sub8,
        mode: 'auto',
        strategy: 'merge',
        activate: true,
      });
      for (let i = 0; i < 50 && !rejectStaleAct8; i++) await new Promise(resolve => setTimeout(resolve, 5));
      await tabB.runSettingsSync({ api: appApi, clerkToken: tok8, accountId: sub8, mode: 'pull' });
      // Advance clock > 5 min so staleAct8 expires; fresh activation prunes it and must succeed cleanly
      const realNow = Date.now;
      const futureNow = realNow() + 301_000;
      Date.now = () => futureNow;
      try {
        const freshRes = await tabB.runSettingsSync({
          api: appApi,
          clerkToken: tok8,
          accountId: sub8,
          mode: 'auto',
          strategy: 'merge',
          activate: true,
        });
        assert.equal(freshRes.superseded, undefined, 'P2 #8: Fresh activation performing TTL pruning must NOT supersede itself');
        assert.equal(freshRes.state.enabled, true);
        assert.ok(browserStorage.getItem('papilot:connect:sync-client-baseline'), 'P2 #8: Fresh activation must persist its baseline');
      } finally {
        Date.now = realNow;
        rejectStaleAct8(new Error('cleanup'));
        await staleAct8.catch(() => {});
      }
      tabA.clearClientSyncBaseline({ clearOwner: true, clearLastServerOwner: true });
    }
  } finally {
    onPostHook = null;
    syncAny.applyLocalMemory = origApply;
    syncAny.readLocalUserSkills = origReadSkills;
    await connect.close();
    await app.close();
    await runtime.workspace.close();
    runtime.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
