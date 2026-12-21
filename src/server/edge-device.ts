import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Papilot as an enrolled device + operator of a Cloudflare Edge, following
// whshang/herdr-mcp: OAuth and device registration live at the Edge; this
// computer only holds its device identity and approves connectors as fleet
// admin. Enrollment choice (herdr DEVICE_AUTH_MODE): Papilot enrolls on the
// bearer route — POST /devices/pairings/consume without a public key, so the
// Edge issues a devsec_ device secret — then binds its Ed25519 key with
// POST /devices/self-claim (challenge-signed) when the Edge runs in accept
// mode. Link and operator calls therefore authenticate with the device
// secret (Authorization: Bearer devsec_… plus the workstation header; the
// WebSocket carries it as the herdr-auth.<hex> subprotocol). A direct_only /
// enforce-mode Edge, which issues no device secret, is not supported yet.

export interface EdgeDeviceIdentity {
  version: 1;
  edgeOrigin: string;
  deviceId: string;
  workstationId: string;
  credentialId: string | null;
  deviceSecret: string;
  /** Raw 32-byte Ed25519 public key, base64url. */
  publicKey: string;
  /** SHA-256 hex fingerprint of the raw public key. */
  publicKeyFingerprint: string;
  /** PKCS#8 PEM; the identity file is 0600 and never leaves this computer. */
  privateKeyPem: string;
  publicKeyBound: boolean;
  name: string;
  enrolledAt: number;
}

export class EdgeDeviceError extends Error {
  constructor(message: string, readonly status = 0, readonly code = '') { super(message); }
}

export type EdgeFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{
  ok: boolean; status: number; json: () => Promise<unknown>;
}>;

const defaultFetch: EdgeFetch = async (url, init) => {
  const response = await fetch(url, { ...init, redirect: 'manual' });
  return { ok: response.ok, status: response.status, json: () => response.json().catch(() => null) };
};

export function normalizeEdgeOrigin(raw: string): string {
  let url: URL;
  try { url = new URL(raw.trim()); } catch { throw new EdgeDeviceError(`Invalid Edge origin '${raw}'.`); }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new EdgeDeviceError('The Edge origin must be https (http is allowed only for localhost development).');
  }
  if (url.username || url.password || url.search || url.hash) throw new EdgeDeviceError('The Edge origin must not carry credentials, a query or a fragment.');
  return url.origin;
}

/** Pairing addresses look like {edge_origin}/pair#{pairing_id} (herdr-mcp). */
export function pairingAddress(edgeOrigin: string, pairingId: string): string {
  return `${normalizeEdgeOrigin(edgeOrigin)}/pair#${pairingId}`;
}

export function parsePairingAddress(address: string): { edgeOrigin: string; pairingId: string } {
  let url: URL;
  try { url = new URL(address.trim()); } catch { throw new EdgeDeviceError('Invalid pairing address.'); }
  const pairingId = decodeURIComponent(url.hash.replace(/^#/, ''));
  if (url.pathname !== '/pair' || !/^[A-Za-z0-9_-]{1,256}$/.test(pairingId)) {
    throw new EdgeDeviceError('Invalid pairing address; expected {edge_origin}/pair#{pairing_id}.');
  }
  return { edgeOrigin: normalizeEdgeOrigin(url.origin), pairingId };
}

const b64u = (bytes: Buffer) => bytes.toString('base64url');
const sha256Hex = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

export function generateDeviceKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string };
  const rawPublicKey = Buffer.from(jwk.x, 'base64url');
  return {
    publicKey: b64u(rawPublicKey),
    publicKeyFingerprint: sha256Hex(rawPublicKey),
    privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }) as string,
  };
}

/**
 * Ed25519 device-auth signing input (herdr-mcp), one `key=value` per line:
 * herdr-device-auth-v1 / purpose= / host= / method= / path= /
 * workstation_id= / challenge_id= / nonce= / body_sha256=
 */
export function deviceAuthSigningInput(fields: {
  purpose: string; host: string; method: string; path: string;
  workstationId: string; challengeId: string; nonce: string; bodySha256: string;
}): string {
  return [
    'herdr-device-auth-v1',
    `purpose=${fields.purpose}`,
    `host=${fields.host}`,
    `method=${fields.method}`,
    `path=${fields.path}`,
    `workstation_id=${fields.workstationId}`,
    `challenge_id=${fields.challengeId}`,
    `nonce=${fields.nonce}`,
    `body_sha256=${fields.bodySha256}`,
  ].join('\n');
}

interface PairingCreated { pairingId: string; code: string; expiresAt: number | null; pairingAddress: string }

export class EdgeDeviceClient {
  private file: string;
  constructor(dataDir: string, private fetchImpl: EdgeFetch = defaultFetch) {
    this.file = path.join(dataDir, 'edge-device.json');
  }

  identity(): EdgeDeviceIdentity | null {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) as EdgeDeviceIdentity;
      return parsed && parsed.deviceId && parsed.deviceSecret && parsed.edgeOrigin ? parsed : null;
    } catch { return null; }
  }

  private save(identity: EdgeDeviceIdentity) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(identity, null, 2), { mode: 0o600 });
    fs.renameSync(temporary, this.file);
    try { fs.chmodSync(this.file, 0o600); } catch { /* Windows has no POSIX mode bits */ }
  }

  private requireIdentity(): EdgeDeviceIdentity {
    const identity = this.identity();
    if (!identity) throw new EdgeDeviceError('This computer is not enrolled with an Edge yet. Run worker bootstrap or worker connect first.');
    return identity;
  }

  private async request(edgeOrigin: string, method: string, route: string, body?: unknown, auth?: { secret: string; workstationId?: string }): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (auth) {
      headers.authorization = `Bearer ${auth.secret}`;
      if (auth.workstationId) {
        headers['x-papilot-workstation'] = auth.workstationId;
        headers['x-herdr-workstation'] = auth.workstationId;
      }
    }
    let response;
    try {
      response = await this.fetchImpl(`${edgeOrigin}${route}`, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (error) {
      throw new EdgeDeviceError(`Cannot reach the Edge at ${edgeOrigin}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
    if (!response.ok || !payload || payload.ok === false) {
      const code = typeof payload?.code === 'string' ? payload.code : '';
      throw new EdgeDeviceError(`Edge ${method} ${route} failed with HTTP ${response.status}${code ? ` (${code})` : ''}.`, response.status, code);
    }
    return payload;
  }

  private deviceRequest(method: string, route: string, body?: unknown) {
    const identity = this.requireIdentity();
    return this.request(identity.edgeOrigin, method, route, body, { secret: identity.deviceSecret, workstationId: identity.workstationId });
  }

  /**
   * Consumes a one-time pairing and writes the identity file. The 6-digit
   * code comes from the operator interactively, never from argv.
   */
  async enrollWithPairing(edgeOriginRaw: string, pairingId: string, code: string, name?: string): Promise<EdgeDeviceIdentity> {
    const edgeOrigin = normalizeEdgeOrigin(edgeOriginRaw);
    if (!/^\d{6}$/.test(code.trim())) throw new EdgeDeviceError('The pairing code is 6 digits.');
    const keypair = generateDeviceKeypair();
    const result = await this.request(edgeOrigin, 'POST', '/devices/pairings/consume', {
      pairing_id: pairingId, code: code.trim(), ...(name ? { name } : {}),
    });
    const deviceId = String(result.device_id || '');
    const deviceSecret = String(result.device_secret || '');
    if (!deviceId || !deviceSecret) {
      throw new EdgeDeviceError('The Edge issued no device secret (direct_only/enforce mode); Papilot enrolls on the bearer route with an Ed25519 self-claim and cannot use this Edge yet.');
    }
    const identity: EdgeDeviceIdentity = {
      version: 1,
      edgeOrigin,
      deviceId,
      workstationId: String(result.workstation_id || deviceId),
      credentialId: typeof result.credential_id === 'string' ? result.credential_id : null,
      deviceSecret,
      publicKey: keypair.publicKey,
      publicKeyFingerprint: keypair.publicKeyFingerprint,
      privateKeyPem: keypair.privateKeyPem,
      publicKeyBound: false,
      name: name || '',
      enrolledAt: Date.now(),
    };
    this.save(identity);
    // Best effort: bind the Ed25519 key while the Edge is in accept mode.
    // An Edge with Ed25519 auth off refuses; the bearer identity still works.
    try { await this.selfClaim(); } catch { /* bearer-only identity */ }
    return this.identity() ?? identity;
  }

  async enrollWithPairingAddress(address: string, code: string, name?: string): Promise<EdgeDeviceIdentity> {
    const { edgeOrigin, pairingId } = parsePairingAddress(address);
    return this.enrollWithPairing(edgeOrigin, pairingId, code, name);
  }

  /**
   * Binds this device's Ed25519 public key at the Edge: fetch a challenge
   * (POST /auth/challenge), sign the herdr-device-auth-v1 input over the
   * exact request body, and present scheme/challenge/signature headers with
   * the device bearer on POST /devices/self-claim.
   */
  async selfClaim(): Promise<void> {
    const identity = this.requireIdentity();
    const challenge = await this.request(identity.edgeOrigin, 'POST', '/auth/challenge', {
      workstation_id: identity.workstationId, purpose: 'self_claim', ttl_seconds: 60,
    }, { secret: identity.deviceSecret, workstationId: identity.workstationId });
    const challengeId = String(challenge.challenge_id || challenge.id || '');
    const nonce = String(challenge.nonce || '');
    if (!challengeId || !nonce) throw new EdgeDeviceError('The Edge returned no usable auth challenge.');
    const body = JSON.stringify({ public_key: identity.publicKey, workstation_id: identity.workstationId });
    const input = deviceAuthSigningInput({
      purpose: 'self_claim',
      host: new URL(identity.edgeOrigin).hostname.toLowerCase(),
      method: 'POST',
      path: '/devices/self-claim',
      workstationId: identity.workstationId,
      challengeId,
      nonce,
      bodySha256: sha256Hex(body),
    });
    const signature = b64u(sign(null, Buffer.from(input, 'utf8'), identity.privateKeyPem));
    const headers: Record<string, string> = {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${identity.deviceSecret}`,
      'x-papilot-workstation': identity.workstationId,
      'x-herdr-workstation': identity.workstationId,
      'x-herdr-auth-scheme': 'ed25519-v1',
      'x-herdr-auth-challenge': challengeId,
      'x-herdr-auth-signature': signature,
      'x-papilot-auth-scheme': 'ed25519-v1',
      'x-papilot-auth-challenge': challengeId,
      'x-papilot-auth-signature': signature,
    };
    const response = await this.fetchImpl(`${identity.edgeOrigin}/devices/self-claim`, { method: 'POST', headers, body });
    const payload = await response.json().catch(() => null) as Record<string, unknown> | null;
    if (!response.ok || !payload || payload.ok === false) {
      const code = typeof payload?.code === 'string' ? payload.code : '';
      throw new EdgeDeviceError(`Edge POST /devices/self-claim failed with HTTP ${response.status}${code ? ` (${code})` : ''}.`, response.status, code);
    }
    this.save({ ...identity, publicKeyBound: true });
  }

  /** Creates a one-time pairing for another computer (fleet-admin device auth). */
  async createPairing(options: { name?: string; ttlSeconds?: number; requireEmptyFleet?: boolean; operatorSecret?: string; edgeOrigin?: string } = {}): Promise<PairingCreated> {
    const identity = options.operatorSecret ? null : this.requireIdentity();
    const edgeOrigin = normalizeEdgeOrigin(options.edgeOrigin || identity?.edgeOrigin || '');
    const result = await this.request(edgeOrigin, 'POST', '/devices/pairings', {
      ...(options.ttlSeconds ? { ttl_seconds: options.ttlSeconds } : {}),
      ...(options.name ? { name: options.name } : {}),
      ...(options.requireEmptyFleet ? { require_empty_fleet: true } : {}),
    }, options.operatorSecret
      ? { secret: options.operatorSecret }
      : { secret: identity!.deviceSecret, workstationId: identity!.workstationId });
    const pairingId = String(result.pairing_id || ''), code = String(result.code || '');
    if (!pairingId || !code) throw new EdgeDeviceError('The Edge returned no pairing.');
    return {
      pairingId,
      code,
      expiresAt: typeof result.expires_at_ms === 'number' ? result.expires_at_ms : null,
      pairingAddress: pairingAddress(edgeOrigin, pairingId),
    };
  }

  /**
   * First-device bootstrap against an already-deployed Edge: a temporary
   * operator static bearer (600 s expiry at the Edge) creates a
   * require_empty_fleet pairing, this computer consumes it, and the caller
   * then deletes the temporary operator secret at the Edge, keeping
   * LINK_SHARED_SECRET. Deploying the Worker itself needs the owner's
   * Cloudflare account and is not done here.
   */
  async bootstrapFirstDevice(edgeOrigin: string, operatorSecret: string, name?: string): Promise<EdgeDeviceIdentity> {
    const pairing = await this.createPairing({ edgeOrigin, operatorSecret, requireEmptyFleet: true, ttlSeconds: 600, name });
    return this.enrollWithPairing(edgeOrigin, pairing.pairingId, pairing.code, name);
  }

  connectorInspect(requestId: string) {
    return this.deviceRequest('POST', '/connectors/inspect', { request_id: requestId });
  }
  connectorApprove(requestId: string, code: string) {
    return this.deviceRequest('POST', '/connectors/approve', { request_id: requestId, code });
  }
  connectorList() {
    return this.deviceRequest('GET', '/connectors');
  }
  connectorRevoke(connectorId: string) {
    return this.deviceRequest('POST', '/connectors/revoke', { connector_id: connectorId });
  }
  connectorRevokeClient(clientId: string) {
    return this.deviceRequest('POST', '/connectors/revoke', { client_id: clientId });
  }
  connectorCancel(requestId: string) {
    return this.deviceRequest('POST', '/connectors/cancel', { request_id: requestId });
  }
  deviceList() {
    return this.deviceRequest('GET', '/devices');
  }
  revokeDevice(deviceId: string) {
    return this.deviceRequest('POST', '/devices/revoke', { device_id: deviceId });
  }
  async revokeSelf(): Promise<void> {
    const identity = this.requireIdentity();
    await this.deviceRequest('POST', '/devices/revoke-self', { workstation_id: identity.workstationId });
    try { fs.unlinkSync(this.file); } catch { /* already gone */ }
  }
}
