/**
 * Papilot Cloudflare Edge core.
 *
 * Authorization / device-registration rules follow the whshang/herdr-mcp
 * edge design (reimplemented here, zero third-party dependencies, WebCrypto
 * only). The core is decoupled from Durable Object storage through the
 * KvStore interface and from the workstation link through LinkDirectory, so
 * Node tests can inject a fake KV and a fake link socket. In production the
 * OAuthService runs inside OAuthStoreDO, the DeviceService inside
 * DeviceRegistryDO, and each workstation link inside its WorkstationDO
 * (see index.ts); the Worker handler below only orchestrates them.
 */

// ---------------------------------------------------------------------------
// Config + KV
// ---------------------------------------------------------------------------

export interface EdgeConfig {
  /** Canonical OAuth issuer, fixed by configuration. Missing => fail closed. */
  oauthIssuer?: string;
  /**
   * One secret, three uses (as in herdr-mcp): legacy link fallback for the
   * unregistered DEFAULT_WORKSTATION_ID, HMAC pepper for pairing codes, and
   * HMAC key for connector approval codes.
   */
  linkSharedSecret?: string;
  /** Operator static MCP bearer; also a fleet-admin (operator) credential. */
  staticMcpBearerSecret?: string;
  /** Optional dev operator bearer, same authority as the static bearer. */
  devMcpBearerSecret?: string;
  /** Absolute Unix-ms expiry for the static bearer; unset = never expires,
   *  invalid/past = the static bearer path is fully disabled. */
  staticMcpBearerExpiresAtMs?: string;
  defaultWorkstationId?: string;
  /** off = bearer only, accept = bearer + Ed25519 (default), enforce = Ed25519 only. */
  deviceAuthMode?: string;
  edgeEnv?: string;
  edgeProject?: string;
  edgeVersion?: string;
  /** workers.dev origin returned on pairing consume for link fallback. */
  linkUpstreamOrigin?: string;
  toolTimeoutMs?: number;
}

export interface KvStore {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  list<T>(prefix: string): Promise<Map<string, T>>;
}

export class MemoryKv implements KvStore {
  readonly map = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | undefined> {
    const v = this.map.get(key);
    return v === undefined ? undefined : (structuredClone(v) as T);
  }
  async put(key: string, value: unknown): Promise<void> {
    this.map.set(key, structuredClone(value));
  }
  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }
  async list<T>(prefix: string): Promise<Map<string, T>> {
    const out = new Map<string, T>();
    for (const [k, v] of this.map) {
      if (k.startsWith(prefix)) out.set(k, structuredClone(v) as T);
    }
    return out;
  }
}

/** Serializes async critical sections within one service instance (one DO). */
export class Mutex {
  private tail: Promise<void> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn, fn);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

// ---------------------------------------------------------------------------
// Crypto / encoding helpers (WebCrypto only)
// ---------------------------------------------------------------------------

const enc = new TextEncoder();
const dec = new TextDecoder();

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

export function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

export function base64urlEncode(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64urlDecode(s: string): Uint8Array {
  if (typeof s !== "string" || s.length === 0) throw new Error("empty base64url");
  const norm = s.replace(/-/g, "+").replace(/_/g, "/");
  const padded = norm + "=".repeat((4 - (norm.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** 32 random bytes -> 43-char base64url token (request_id, resume, refresh…). */
export function randomToken(): string {
  const buf = new Uint8Array(32);
  crypto.getRandomValues(buf);
  return base64urlEncode(buf);
}

/** Six decimal digits, uniform via rejection sampling, leading zeros kept. */
export function randomSixDigitCode(): string {
  const limit = Math.floor(0x1_0000_0000 / 1_000_000) * 1_000_000;
  const value = new Uint32Array(1);
  do {
    crypto.getRandomValues(value);
  } while ((value[0] as number) >= limit);
  return String((value[0] as number) % 1_000_000).padStart(6, "0");
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(value));
  return bytesToHex(new Uint8Array(digest));
}

export async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return bytesToHex(new Uint8Array(digest));
}

/** Opaque-token storage hash: SHA-256("herdr-mcp-oauth:" + token). */
export async function hashOpaqueToken(token: string): Promise<string> {
  return sha256Hex(`herdr-mcp-oauth:${token}`);
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return bytesToHex(new Uint8Array(mac));
}

/** Approval code stored only as HMAC(secret, "herdr-mcp-oauth-approval:{request_id}:{code}"). */
export async function hashApprovalCode(
  secret: string,
  requestId: string,
  code: string,
): Promise<string> {
  if (!secret) throw new Error("approval secret is required");
  return hmacHex(secret, `herdr-mcp-oauth-approval:${requestId}:${code}`);
}

/** Pairing verifier: HMAC(pepper, "herdr-pairing-v1:{pairing_id}:{worker_context}:{code}"). */
export async function pairingVerifier(
  pepper: string,
  pairingId: string,
  workerContext: string,
  code: string,
): Promise<string> {
  return hmacHex(pepper, `herdr-pairing-v1:${pairingId}:${workerContext}:${code}`);
}

export function constantTimeEqual(a: string, b: string): boolean {
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= (ab[i] as number) ^ (bb[i] as number);
  return diff === 0;
}

export const EMPTY_BODY_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export type DeviceAuthPurpose = "authenticate" | "ws_link" | "self_claim";

/** Exact Ed25519 device-auth signing input (newline-joined, no trailing LF). */
export function buildDeviceAuthSigningInput(params: {
  purpose: DeviceAuthPurpose;
  host: string;
  method: string;
  path: string;
  workstationId: string;
  challengeId: string;
  nonce: string;
  bodySha256: string;
}): Uint8Array {
  return enc.encode(
    [
      "herdr-device-auth-v1",
      `purpose=${params.purpose}`,
      `host=${params.host.toLowerCase()}`,
      `method=${params.method.toUpperCase()}`,
      `path=${params.path}`,
      `workstation_id=${params.workstationId}`,
      `challenge_id=${params.challengeId}`,
      `nonce=${params.nonce}`,
      `body_sha256=${params.bodySha256.toLowerCase()}`,
    ].join("\n"),
  );
}

/** Exact direct-pairing proof-of-possession signing input. */
export function buildDirectPairPopSigningInput(params: {
  host: string;
  workerContext: string;
  pairingId: string;
  publicKeyB64u: string;
}): Uint8Array {
  return enc.encode(
    [
      "herdr-direct-pair-pop-v1",
      `host=${params.host.toLowerCase()}`,
      `worker_context=${params.workerContext}`,
      `pairing_id=${params.pairingId}`,
      `public_key=${params.publicKeyB64u}`,
    ].join("\n"),
  );
}

export function parseEd25519PublicKey(value: unknown): Uint8Array | null {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  try {
    const bytes = base64urlDecode(value);
    return bytes.length === 32 ? bytes : null;
  } catch {
    return null;
  }
}

export function parseEd25519Signature(value: unknown): Uint8Array | null {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(value)) return null;
  try {
    const bytes = base64urlDecode(value);
    return bytes.length === 64 ? bytes : null;
  } catch {
    return null;
  }
}

export async function verifyEd25519(
  publicKeyBytes: Uint8Array,
  signatureBytes: Uint8Array,
  message: Uint8Array,
): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      new Uint8Array(publicKeyBytes),
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      { name: "Ed25519" },
      key,
      new Uint8Array(signatureBytes),
      new Uint8Array(message),
    );
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Shared constants / record shapes
// ---------------------------------------------------------------------------

export const OAUTH_SCOPE = "mcp";
export const ACCESS_TTL_SEC = 86400; // 24h
export const REFRESH_TTL_SEC = 2592000; // 30 days
export const CODE_TTL_MS = 5 * 60_000;
export const APPROVAL_TTL_MS = 10 * 60_000;
export const MAX_PENDING_TOTAL = 128;
export const MAX_PENDING_PER_CLIENT = 4;
export const MAX_UNAPPROVED_DCR_CLIENTS = 256;
export const UNAPPROVED_DCR_TTL_MS = 60 * 60_000;
export const CONNECTOR_USAGE_TOUCH_MS = 24 * 60 * 60_000;
export const INACTIVE_MS = 30 * 24 * 60 * 60_000;
export const PAIRING_TTL_DEFAULT_MS = 600_000;
export const PAIRING_TTL_MIN_MS = 60_000;
export const PAIRING_TTL_MAX_MS = 600_000;
export const CHALLENGE_TTL_DEFAULT_MS = 60_000;
export const CHALLENGE_TTL_MIN_MS = 15_000;
export const CHALLENGE_TTL_MAX_MS = 120_000;
export const MAX_CHALLENGES_PER_WORKSTATION = 8;
export const MAX_CHALLENGES_TOTAL = 256;

export type ClientAuthMethod = "none" | "client_secret_post" | "client_secret_basic";

export interface ClientRecord {
  client_secret_hash: string | null;
  redirect_uris: string[];
  token_endpoint_auth_method: ClientAuthMethod;
  grant_types: string[];
  scope: string;
  client_name?: string;
  issued_at: number; // epoch seconds
  client_kind?: "dcr" | "managed";
  status?: "active" | "revoked";
  created_by?: string;
  created_at_ms?: number;
  last_rotated_at_ms?: number;
  last_rotated_by?: string;
  revoked_at_ms?: number;
  revoked_by?: string;
}

export interface ApprovalRecord {
  client_id: string;
  connector_id: string;
  auth_source: "dcr" | "cimd" | "chatgpt_cimd" | "managed";
  client_name?: string;
  redirect_uri: string;
  code_challenge: string;
  resource: string;
  scope: string;
  state: string;
  approval_code_hash: string;
  resume_hash: string;
  created_at_ms: number;
  expires_at_ms: number;
  attempts: number;
  status: "pending" | "approved" | "locked";
  approved_at_ms?: number;
  approved_by?: string;
}

export interface ConnectorRecord {
  connector_id: string;
  client_id: string;
  client_name?: string;
  name: string;
  status: "active" | "revoked";
  principal_type: "connector";
  capabilities: ["mcp_access"];
  resource: string;
  scope: string;
  redirect_uri: string;
  auth_source: string;
  grant_generation: number;
  request_id?: string;
  approved_at_ms: number;
  approved_by: string;
  last_used_at_ms?: number;
  last_token_issued_at_ms?: number;
  token_issue_count: number;
  revoked_at_ms?: number;
  revoked_by?: string;
  revocation_reason?: string;
}

export interface GrantRecord {
  client_id: string;
  status: "active" | "revoked";
  revocation_scope?: "client";
  connector_id?: string;
  grant_generation?: number;
  approved_at_ms?: number;
  approved_by?: string;
  revoked_at_ms?: number;
  revoked_by?: string;
}

export interface CodeRecord {
  client_id: string;
  connector_id: string;
  grant_generation: number;
  redirect_uri: string;
  code_challenge: string;
  resource: string;
  expires_at: number; // ms
}

export interface RefreshRecord {
  client_id: string;
  connector_id: string;
  grant_generation: number;
  resource: string;
  scope: string;
  expires_at: number; // epoch seconds
}

export interface AuditRecord {
  action: "approve" | "revoke" | "revoke-client" | "cancel" | "recycle";
  at_ms: number;
  actor: string;
  connector_id?: string;
  client_id?: string;
  request_id?: string;
  name?: string;
  approved_at_ms?: number;
  last_used_at_ms?: number | null;
  revoked_at_ms?: number;
  reason?: string;
}

export type DeviceAuthorization = "active" | "suspended" | "revoked";
export type DeviceScheduling = "enabled" | "draining" | "paused";

export interface DeviceRecord {
  device_id: string;
  workstation_id: string;
  name: string;
  authorization: DeviceAuthorization;
  scheduling: DeviceScheduling;
  credential_id: string | null;
  enrolled_at_ms: number;
  updated_at_ms: number;
  revoked_at_ms: number | null;
  public_key_b64u?: string;
  public_key_alg?: "ed25519";
  public_key_fingerprint?: string;
  public_key_bound_at_ms?: number;
  last_auth_method?: "bearer" | "ed25519";
  last_auth_at_ms?: number;
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
function encodeBase32(value: bigint, length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) {
    out = CROCKFORD[Number(value & 31n)] + out;
    value >>= 5n;
  }
  return out;
}

/** dev_ + ULID (48-bit ms timestamp + 80-bit randomness, Crockford base32). */
export function newDeviceId(nowMs: number): string {
  const bytes = new Uint8Array(10);
  crypto.getRandomValues(bytes);
  let random = 0n;
  for (const b of bytes) random = (random << 8n) | BigInt(b);
  return `dev_${encodeBase32(BigInt(nowMs), 10)}${encodeBase32(random, 16)}`;
}

export function isDeviceId(v: unknown): v is string {
  return typeof v === "string" && /^dev_[0-7][0-9A-HJKMNP-TV-Z]{25}$/i.test(v);
}
export function isWorkstationId(v: unknown): v is string {
  return typeof v === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(v);
}
export function isConnectorId(v: unknown): v is string {
  return typeof v === "string" && /^conn_[A-Za-z0-9_-]{8,128}$/.test(v);
}

export function issuerOf(config: EdgeConfig): string | null {
  const raw = config.oauthIssuer?.trim().replace(/\/+$/, "");
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" && u.hostname !== "localhost" && u.hostname !== "127.0.0.1") {
      return null;
    }
    return raw;
  } catch {
    return null;
  }
}

export function workerContextOf(config: EdgeConfig): string {
  return `${config.edgeProject ?? "papilot-edge"}@${config.edgeEnv ?? "dev"}`;
}

export type DeviceAuthMode = "off" | "accept" | "enforce";
export function resolveDeviceAuthMode(
  config: EdgeConfig,
): { ok: true; mode: DeviceAuthMode } | { ok: false; code: "invalid_device_auth_mode" } {
  const raw = config.deviceAuthMode?.trim();
  if (!raw) return { ok: true, mode: "accept" };
  if (raw === "off" || raw === "accept" || raw === "enforce") return { ok: true, mode: raw };
  return { ok: false, code: "invalid_device_auth_mode" };
}

// ---------------------------------------------------------------------------
// OAuth service (runs inside OAuthStoreDO in production)
// ---------------------------------------------------------------------------

const CLIENT_PREFIX = "client:";
const APPROVAL_PREFIX = "approval:";
const CONNECTOR_PREFIX = "connector:";
const GRANT_PREFIX = "grant:";
const CODE_PREFIX = "code:";
const REFRESH_PREFIX = "refresh:";
const AUDIT_PREFIX = "audit:";
const SIGNING_KEY = "signing:key:v1";

interface SigningKeyRecord {
  kid: string;
  private_jwk: JsonWebKey & { kid: string; alg: string; use: string };
  public_jwk: JsonWebKey & { kid: string; alg: string; use: string };
  created_at: number;
}

export interface TokenPair {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}

export interface AccessClaims {
  client_id: string;
  connector_id: string;
  grant_generation: number;
  scope: string;
}

export class OAuthService {
  private readonly mutex = new Mutex();
  private signingPromise: Promise<SigningKeyRecord> | undefined;
  private keyCache: { kid: string; sign: CryptoKey; verify: CryptoKey } | undefined;

  constructor(
    private readonly kv: KvStore,
    private readonly config: EdgeConfig,
  ) {}

  private async audit(record: AuditRecord): Promise<void> {
    await this.kv.put(`${AUDIT_PREFIX}${record.at_ms}:${randomHex(6)}`, record);
  }

  /** RS256 signing key is generated by the DO itself and persisted at
   *  signing:key:v1 — there is no OAUTH_JWT_PRIVATE_PEM secret. */
  private ensureSigningKey(): Promise<SigningKeyRecord> {
    if (!this.signingPromise) {
      this.signingPromise = (async () => {
        const existing = await this.kv.get<SigningKeyRecord>(SIGNING_KEY);
        if (existing?.kid && existing.private_jwk && existing.public_jwk) return existing;
        const pair = (await crypto.subtle.generateKey(
          {
            name: "RSASSA-PKCS1-v1_5",
            modulusLength: 2048,
            publicExponent: new Uint8Array([1, 0, 1]),
            hash: "SHA-256",
          },
          true,
          ["sign", "verify"],
        )) as CryptoKeyPair;
        const kid = randomToken().slice(0, 22);
        const decorate = (jwk: JsonWebKey) => ({ ...jwk, kid, alg: "RS256", use: "sig" });
        const record: SigningKeyRecord = {
          kid,
          private_jwk: decorate(await crypto.subtle.exportKey("jwk", pair.privateKey)),
          public_jwk: decorate(await crypto.subtle.exportKey("jwk", pair.publicKey)),
          created_at: Math.floor(Date.now() / 1000),
        };
        await this.kv.put(SIGNING_KEY, record);
        return record;
      })();
      this.signingPromise.catch(() => {
        this.signingPromise = undefined;
      });
    }
    return this.signingPromise;
  }

  private async keys(): Promise<{ kid: string; sign: CryptoKey; verify: CryptoKey }> {
    const record = await this.ensureSigningKey();
    if (this.keyCache?.kid === record.kid) return this.keyCache;
    const alg = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
    const sign = await crypto.subtle.importKey("jwk", record.private_jwk, alg, false, ["sign"]);
    const verify = await crypto.subtle.importKey("jwk", record.public_jwk, alg, false, ["verify"]);
    this.keyCache = { kid: record.kid, sign, verify };
    return this.keyCache;
  }

  // -- clients ---------------------------------------------------------------

  async getClient(clientId: string): Promise<ClientRecord | null> {
    return (await this.kv.get<ClientRecord>(CLIENT_PREFIX + clientId)) ?? null;
  }

  async getGrant(clientId: string): Promise<GrantRecord | null> {
    return (await this.kv.get<GrantRecord>(GRANT_PREFIX + clientId)) ?? null;
  }

  /** DCR registration. Unapproved DCR clients are capped at 256 and expire
   *  after 1h unless a connector approval lands (then they are retained). */
  registerClient(
    clientId: string,
    record: ClientRecord,
    nowMs: number,
  ): Promise<{ ok: true } | { ok: false; status: number; code: string }> {
    return this.mutex.run(async () => {
      const clients = await this.kv.list<ClientRecord>(CLIENT_PREFIX);
      const connectors = await this.kv.list<ConnectorRecord>(CONNECTOR_PREFIX);
      const approvedClients = new Set(
        [...connectors.values()].filter((c) => c.status === "active").map((c) => c.client_id),
      );
      let unapproved = 0;
      for (const [key, client] of clients) {
        const id = key.slice(CLIENT_PREFIX.length);
        if (client.client_kind === "managed" || approvedClients.has(id)) continue;
        if (nowMs - client.issued_at * 1000 >= UNAPPROVED_DCR_TTL_MS) {
          await this.kv.delete(key);
          continue;
        }
        unapproved += 1;
      }
      if (unapproved >= MAX_UNAPPROVED_DCR_CLIENTS) {
        return { ok: false as const, status: 429, code: "dcr_capacity_reached" };
      }
      await this.kv.put(CLIENT_PREFIX + clientId, record);
      return { ok: true as const };
    });
  }

  managedCreate(
    clientId: string,
    record: ClientRecord,
  ): Promise<{ ok: true } | { ok: false; status: number; code: string }> {
    return this.mutex.run(async () => {
      if (await this.kv.get(CLIENT_PREFIX + clientId)) {
        return { ok: false as const, status: 409, code: "oauth_client_exists" };
      }
      await this.kv.put(CLIENT_PREFIX + clientId, record);
      return { ok: true as const };
    });
  }

  async managedList(includeRevoked: boolean): Promise<Record<string, unknown>[]> {
    const clients = await this.kv.list<ClientRecord>(CLIENT_PREFIX);
    const out: Record<string, unknown>[] = [];
    for (const [key, client] of clients) {
      if (client.client_kind !== "managed") continue;
      if (!includeRevoked && client.status === "revoked") continue;
      out.push(publicClient(key.slice(CLIENT_PREFIX.length), client));
    }
    out.sort((a, b) => Number(b.created_at_ms ?? 0) - Number(a.created_at_ms ?? 0));
    return out.slice(0, 256);
  }

  async managedInspect(clientId: string): Promise<Record<string, unknown> | null> {
    const client = await this.getClient(clientId);
    if (!client || client.client_kind !== "managed") return null;
    return publicClient(clientId, client);
  }

  managedRotate(
    clientId: string,
    secretHash: string,
    actor: string,
    nowMs: number,
  ): Promise<{ ok: true } | { ok: false; status: number; code: string }> {
    return this.mutex.run(async () => {
      const client = await this.getClient(clientId);
      if (!client || client.client_kind !== "managed") {
        return { ok: false as const, status: 404, code: "oauth_client_not_found" };
      }
      if (client.status === "revoked") {
        return { ok: false as const, status: 409, code: "oauth_client_revoked" };
      }
      await this.kv.put(CLIENT_PREFIX + clientId, {
        ...client,
        client_secret_hash: secretHash,
        last_rotated_at_ms: nowMs,
        last_rotated_by: actor,
      });
      return { ok: true as const };
    });
  }

  managedRevoke(
    clientId: string,
    actor: string,
    nowMs: number,
  ): Promise<{ ok: true; already_revoked: boolean } | { ok: false; status: number; code: string }> {
    return this.mutex.run(async () => {
      const client = await this.getClient(clientId);
      if (!client || client.client_kind !== "managed") {
        return { ok: false as const, status: 404, code: "oauth_client_not_found" };
      }
      const already = client.status === "revoked";
      if (!already) {
        await this.kv.put(CLIENT_PREFIX + clientId, {
          ...client,
          status: "revoked",
          revoked_at_ms: nowMs,
          revoked_by: actor,
        });
        await this.revokeClientLocked(clientId, actor, nowMs);
      }
      return { ok: true as const, already_revoked: already };
    });
  }

  // -- approvals ---------------------------------------------------------------

  putApproval(
    requestId: string,
    record: ApprovalRecord,
    nowMs: number,
  ): Promise<
    | { ok: true }
    | { ok: false; status: number; code: string; existing_request_id?: string; expires_at_ms?: number }
  > {
    return this.mutex.run(async () => {
      const rows = await this.kv.list<ApprovalRecord>(APPROVAL_PREFIX);
      let totalPending = 0;
      let clientPending = 0;
      for (const [key, raw] of rows) {
        if (!raw || raw.expires_at_ms <= nowMs) {
          await this.kv.delete(key);
          continue;
        }
        const sameAttempt =
          raw.client_id === record.client_id &&
          raw.redirect_uri === record.redirect_uri &&
          raw.code_challenge === record.code_challenge &&
          raw.resource === record.resource &&
          raw.scope === record.scope &&
          raw.state === record.state &&
          raw.auth_source === record.auth_source;
        if (sameAttempt && raw.status === "pending") {
          return {
            ok: false as const,
            status: 409,
            code: "duplicate_pending",
            existing_request_id: key.slice(APPROVAL_PREFIX.length),
            expires_at_ms: raw.expires_at_ms,
          };
        }
        if (raw.status !== "pending" && raw.status !== "locked") continue;
        totalPending += 1;
        if (raw.client_id === record.client_id) clientPending += 1;
      }
      if (clientPending >= MAX_PENDING_PER_CLIENT) {
        return { ok: false as const, status: 429, code: "client_pending_limit" };
      }
      if (totalPending >= MAX_PENDING_TOTAL) {
        return { ok: false as const, status: 429, code: "pending_capacity_reached" };
      }
      await this.kv.put(APPROVAL_PREFIX + requestId, record);
      return { ok: true as const };
    });
  }

  approveApproval(
    requestId: string,
    codeHash: string,
    approver: string,
    nowMs: number,
  ): Promise<
    | { ok: true; record: ApprovalRecord }
    | { ok: false; code: "not_found" | "expired" | "invalid_code" | "locked" }
  > {
    return this.mutex.run(async () => {
      const key = APPROVAL_PREFIX + requestId;
      const current = await this.kv.get<ApprovalRecord>(key);
      if (!current) return { ok: false as const, code: "not_found" as const };
      if (current.expires_at_ms <= nowMs) {
        await this.kv.delete(key);
        return { ok: false as const, code: "expired" as const };
      }
      if (current.status === "locked") return { ok: false as const, code: "locked" as const };
      if (!constantTimeEqual(current.approval_code_hash, codeHash)) {
        const attempts = Math.min(5, current.attempts + 1);
        const locked = attempts >= 5;
        await this.kv.put(key, {
          ...current,
          attempts,
          status: locked ? "locked" : current.status,
        });
        return { ok: false as const, code: locked ? ("locked" as const) : ("invalid_code" as const) };
      }
      if (current.status === "approved") return { ok: true as const, record: current };
      const approved: ApprovalRecord = {
        ...current,
        status: "approved",
        approved_at_ms: nowMs,
        approved_by: approver,
      };
      const connector: ConnectorRecord = {
        connector_id: current.connector_id,
        client_id: current.client_id,
        ...(current.client_name ? { client_name: current.client_name } : {}),
        name: current.client_name ?? current.client_id,
        status: "active",
        principal_type: "connector",
        capabilities: ["mcp_access"],
        resource: current.resource,
        scope: current.scope,
        redirect_uri: current.redirect_uri,
        auth_source: current.auth_source,
        grant_generation: 1,
        request_id: requestId,
        approved_at_ms: nowMs,
        approved_by: approver,
        token_issue_count: 0,
      };
      await this.kv.put(key, approved);
      await this.kv.put(CONNECTOR_PREFIX + connector.connector_id, connector);
      await this.kv.put(GRANT_PREFIX + current.client_id, {
        client_id: current.client_id,
        status: "active",
        connector_id: connector.connector_id,
        grant_generation: 1,
        approved_at_ms: nowMs,
        approved_by: approver,
      } satisfies GrantRecord);
      await this.audit({
        action: "approve",
        at_ms: nowMs,
        actor: approver,
        connector_id: connector.connector_id,
        client_id: current.client_id,
        request_id: requestId,
        name: connector.name,
        approved_at_ms: nowMs,
      });
      return { ok: true as const, record: approved };
    });
  }

  pollApproval(
    requestId: string,
    resumeHash: string,
    nowMs: number,
  ): Promise<
    | { ok: true; record: ApprovalRecord }
    | { ok: false; code: "not_found" | "expired" | "pending" | "locked" | "invalid_resume" }
  > {
    return this.mutex.run(async () => {
      const key = APPROVAL_PREFIX + requestId;
      const current = await this.kv.get<ApprovalRecord>(key);
      if (!current) return { ok: false as const, code: "not_found" as const };
      if (current.expires_at_ms <= nowMs) {
        await this.kv.delete(key);
        return { ok: false as const, code: "expired" as const };
      }
      if (!constantTimeEqual(current.resume_hash, resumeHash)) {
        return { ok: false as const, code: "invalid_resume" as const };
      }
      if (current.status === "pending") return { ok: false as const, code: "pending" as const };
      if (current.status === "locked") return { ok: false as const, code: "locked" as const };
      // Approved stays replayable by the same resume token until expiry, so
      // concurrent browser tabs cannot steal the completion from each other.
      return { ok: true as const, record: current };
    });
  }

  cancelApproval(
    requestId: string,
    actor: string,
    nowMs: number,
  ): Promise<{ ok: true; connector_deleted: boolean } | { ok: false; code: string }> {
    return this.mutex.run(async () => {
      const key = APPROVAL_PREFIX + requestId;
      const current = await this.kv.get<ApprovalRecord>(key);
      if (!current) return { ok: false as const, code: "not_found" };
      let connectorDeleted = false;
      const connector = await this.kv.get<ConnectorRecord>(
        CONNECTOR_PREFIX + current.connector_id,
      );
      if (connector && connector.token_issue_count > 0) {
        return { ok: false as const, code: "already_used" };
      }
      if (connector) {
        await this.kv.delete(CONNECTOR_PREFIX + current.connector_id);
        connectorDeleted = true;
      }
      await this.kv.delete(key);
      await this.audit({
        action: "cancel",
        at_ms: nowMs,
        actor,
        connector_id: current.connector_id,
        client_id: current.client_id,
        request_id: requestId,
        name: current.client_name ?? current.client_id,
      });
      return { ok: true as const, connector_deleted: connectorDeleted };
    });
  }

  async getConnector(connectorId: string): Promise<ConnectorRecord | null> {
    return (await this.kv.get<ConnectorRecord>(CONNECTOR_PREFIX + connectorId)) ?? null;
  }

  async inspect(targetId: string, nowMs: number): Promise<Record<string, unknown> | null> {
    const connector = await this.getConnector(targetId);
    if (connector) return { ok: true, kind: "connector", connector: publicConnector(connector) };
    const approval = await this.kv.get<ApprovalRecord>(APPROVAL_PREFIX + targetId);
    if (approval && approval.expires_at_ms > nowMs) {
      const { approval_code_hash: _a, resume_hash: _r, ...rest } = approval;
      return { ok: true, kind: "approval", request_id: targetId, approval: rest };
    }
    const rows = await this.kv.list<ConnectorRecord>(CONNECTOR_PREFIX);
    for (const c of rows.values()) {
      if (c.request_id === targetId) {
        return { ok: true, kind: "connector", connector: publicConnector(c) };
      }
    }
    return null;
  }

  async inventory(nowMs: number): Promise<Record<string, unknown>> {
    const connectors = [...(await this.kv.list<ConnectorRecord>(CONNECTOR_PREFIX)).values()]
      .sort((a, b) => b.approved_at_ms - a.approved_at_ms)
      .slice(0, 256)
      .map(publicConnector);
    const approvals = await this.kv.list<ApprovalRecord>(APPROVAL_PREFIX);
    const pending: Record<string, unknown>[] = [];
    for (const [key, a] of approvals) {
      if (a.expires_at_ms <= nowMs || a.status === "approved") continue;
      pending.push({
        request_id: key.slice(APPROVAL_PREFIX.length),
        connector_id: a.connector_id,
        client_id: a.client_id,
        client_name: a.client_name ?? null,
        status: a.status,
        attempts: a.attempts,
        created_at_ms: a.created_at_ms,
        expires_at_ms: a.expires_at_ms,
      });
    }
    const audit = [...(await this.kv.list<AuditRecord>(AUDIT_PREFIX)).values()]
      .sort((a, b) => b.at_ms - a.at_ms)
      .slice(0, 256);
    return { ok: true, connectors, pending, audit };
  }

  // -- revocation ---------------------------------------------------------------

  private async deleteTokensFor(match: (r: RefreshRecord) => boolean): Promise<number> {
    const rows = await this.kv.list<RefreshRecord>(REFRESH_PREFIX);
    let deleted = 0;
    for (const [key, record] of rows) {
      if (match(record)) {
        await this.kv.delete(key);
        deleted += 1;
      }
    }
    return deleted;
  }

  private async revokeConnectorLocked(
    connectorId: string,
    actor: string,
    nowMs: number,
    reason?: string,
    action: AuditRecord["action"] = "revoke",
  ): Promise<ConnectorRecord | null> {
    const key = CONNECTOR_PREFIX + connectorId;
    const current = await this.kv.get<ConnectorRecord>(key);
    if (!current) return null;
    if (current.status !== "revoked") {
      const revoked: ConnectorRecord = {
        ...current,
        status: "revoked",
        grant_generation: current.grant_generation + 1,
        revoked_at_ms: nowMs,
        revoked_by: actor,
        ...(reason ? { revocation_reason: reason } : {}),
      };
      await this.kv.put(key, revoked);
      await this.deleteTokensFor((r) => r.connector_id === connectorId);
      await this.audit({
        action,
        at_ms: nowMs,
        actor,
        connector_id: connectorId,
        client_id: current.client_id,
        ...(current.request_id ? { request_id: current.request_id } : {}),
        name: current.name,
        approved_at_ms: current.approved_at_ms,
        last_used_at_ms: current.last_used_at_ms ?? null,
        revoked_at_ms: nowMs,
        ...(reason ? { reason } : {}),
      });
      return revoked;
    }
    return current;
  }

  revokeConnector(
    connectorId: string,
    actor: string,
    nowMs: number,
  ): Promise<{ ok: boolean }> {
    return this.mutex.run(async () => ({
      ok: (await this.revokeConnectorLocked(connectorId, actor, nowMs)) !== null,
    }));
  }

  private async revokeClientLocked(
    clientId: string,
    actor: string,
    nowMs: number,
  ): Promise<{ revoked_connectors: number; deleted_tokens: number; revoked_connector_ids: string[] }> {
    const rows = await this.kv.list<ConnectorRecord>(CONNECTOR_PREFIX);
    let revokedConnectors = 0;
    const revokedConnectorIds: string[] = [];
    for (const connector of rows.values()) {
      if (connector.client_id !== clientId || connector.status === "revoked") continue;
      await this.revokeConnectorLocked(connector.connector_id, actor, nowMs, undefined, "revoke-client");
      revokedConnectors += 1;
      revokedConnectorIds.push(connector.connector_id);
    }
    // Client-wide tombstone: future authorize for this client_id is denied
    // even if no connector record exists.
    const grant = await this.getGrant(clientId);
    await this.kv.put(GRANT_PREFIX + clientId, {
      ...(grant ?? { client_id: clientId }),
      status: "revoked",
      revocation_scope: "client",
      revoked_at_ms: nowMs,
      revoked_by: actor,
    } satisfies GrantRecord);
    const deleted = await this.deleteTokensFor((r) => r.client_id === clientId);
    await this.audit({
      action: "revoke-client",
      at_ms: nowMs,
      actor,
      client_id: clientId,
      revoked_at_ms: nowMs,
    });
    return { revoked_connectors: revokedConnectors, deleted_tokens: deleted, revoked_connector_ids: revokedConnectorIds };
  }

  revokeClient(
    clientId: string,
    actor: string,
    nowMs: number,
  ): Promise<{ ok: true; revoked_connectors: number; deleted_tokens: number; revoked_connector_ids: string[] }> {
    return this.mutex.run(async () => ({
      ok: true as const,
      ...(await this.revokeClientLocked(clientId, actor, nowMs)),
    }));
  }

  /** Daily inactivity sweep: activity = max(approved, last token, last used);
   *  at most 64 revocations per run, records retained for audit. */
  sweepInactive(nowMs: number): Promise<Record<string, unknown>> {
    return this.mutex.run(async () => {
      const rows = await this.kv.list<ConnectorRecord>(CONNECTOR_PREFIX);
      const stale: { connector_id: string; activity_ms: number }[] = [];
      let scanned = 0;
      for (const connector of rows.values()) {
        if (connector.status !== "active") continue;
        scanned += 1;
        const activity = Math.max(
          connector.approved_at_ms,
          connector.last_token_issued_at_ms ?? 0,
          connector.last_used_at_ms ?? 0,
        );
        if (nowMs - activity >= INACTIVE_MS) {
          stale.push({ connector_id: connector.connector_id, activity_ms: activity });
        }
      }
      stale.sort((a, b) => a.activity_ms - b.activity_ms);
      let revoked = 0;
      for (const candidate of stale.slice(0, 64)) {
        const done = await this.revokeConnectorLocked(
          candidate.connector_id,
          "worker:inactivity_gc",
          nowMs,
          "inactive_30d",
          "recycle",
        );
        if (done) revoked += 1;
      }
      return {
        ok: true,
        scanned,
        eligible: stale.length,
        revoked,
        remaining_eligible: Math.max(0, stale.length - revoked),
        inactivity_ms: INACTIVE_MS,
      };
    });
  }

  // -- codes + tokens -------------------------------------------------------------

  async putCode(hash: string, record: CodeRecord): Promise<boolean> {
    await this.kv.put(CODE_PREFIX + hash, record);
    return true;
  }

  /** One-use: the code is consumed before any validation of its contents. */
  consumeCode(
    hash: string,
    nowMs: number,
  ): Promise<{ ok: true; record: CodeRecord } | { ok: false; code: "not_found" | "expired" }> {
    return this.mutex.run(async () => {
      const key = CODE_PREFIX + hash;
      const record = await this.kv.get<CodeRecord>(key);
      if (!record) return { ok: false as const, code: "not_found" as const };
      await this.kv.delete(key);
      if (record.expires_at <= nowMs) return { ok: false as const, code: "expired" as const };
      return { ok: true as const, record };
    });
  }

  private async fenceOk(connectorId: string, generation: number): Promise<ConnectorRecord | null> {
    const connector = await this.getConnector(connectorId);
    if (!connector || connector.status !== "active") return null;
    if (connector.grant_generation !== generation) return null;
    return connector;
  }

  private async mintPair(input: {
    clientId: string;
    connector: ConnectorRecord;
    resource: string;
    nowMs: number;
  }): Promise<TokenPair | null> {
    const issuer = issuerOf(this.config);
    if (!issuer) return null;
    const { kid, sign } = await this.keys();
    const nowSec = Math.floor(input.nowMs / 1000);
    const header = { alg: "RS256", typ: "at+jwt" }; // no kid header, as in herdr
    const payload = {
      key_id: kid,
      connector_id: input.connector.connector_id,
      grant_generation: input.connector.grant_generation,
      client_id: input.clientId,
      scope: OAUTH_SCOPE,
      iss: issuer,
      aud: input.resource,
      sub: input.clientId,
      jti: randomHex(16),
      iat: nowSec,
      exp: nowSec + ACCESS_TTL_SEC,
    };
    const signingInput = `${base64urlEncode(enc.encode(JSON.stringify(header)))}.${base64urlEncode(enc.encode(JSON.stringify(payload)))}`;
    const signature = new Uint8Array(
      await crypto.subtle.sign("RSASSA-PKCS1-v1_5", sign, enc.encode(signingInput)),
    );
    const refreshToken = randomToken();
    await this.kv.put(REFRESH_PREFIX + (await hashOpaqueToken(refreshToken)), {
      client_id: input.clientId,
      connector_id: input.connector.connector_id,
      grant_generation: input.connector.grant_generation,
      resource: input.resource,
      scope: OAUTH_SCOPE,
      expires_at: nowSec + REFRESH_TTL_SEC,
    } satisfies RefreshRecord);
    await this.kv.put(CONNECTOR_PREFIX + input.connector.connector_id, {
      ...input.connector,
      last_token_issued_at_ms: input.nowMs,
      token_issue_count: input.connector.token_issue_count + 1,
    });
    return {
      access_token: `${signingInput}.${base64urlEncode(signature)}`,
      token_type: "Bearer",
      expires_in: ACCESS_TTL_SEC,
      refresh_token: refreshToken,
      scope: OAUTH_SCOPE,
    };
  }

  issueTokens(input: {
    client_id: string;
    connector_id: string;
    grant_generation: number;
    resource: string;
    now_ms: number;
  }): Promise<TokenPair | null> {
    return this.mutex.run(async () => {
      const connector = await this.fenceOk(input.connector_id, input.grant_generation);
      if (!connector || connector.client_id !== input.client_id) return null;
      return this.mintPair({
        clientId: input.client_id,
        connector,
        resource: input.resource,
        nowMs: input.now_ms,
      });
    });
  }

  /** Refresh rotation: old token deleted first; a client mismatch also
   *  deletes it (replay / cross-client use burns the token). */
  exchangeRefresh(input: {
    hash: string;
    client_id: string;
    resource: string;
    now_ms: number;
  }): Promise<TokenPair | null> {
    return this.mutex.run(async () => {
      const key = REFRESH_PREFIX + input.hash;
      const record = await this.kv.get<RefreshRecord>(key);
      if (!record) return null;
      await this.kv.delete(key);
      const nowSec = Math.floor(input.now_ms / 1000);
      if (record.expires_at <= nowSec) return null;
      if (record.client_id !== input.client_id) return null;
      if (record.resource !== input.resource) return null;
      const connector = await this.fenceOk(record.connector_id, record.grant_generation);
      if (!connector) return null;
      return this.mintPair({
        clientId: input.client_id,
        connector,
        resource: input.resource,
        nowMs: input.now_ms,
      });
    });
  }

  /** RFC 7009: possession of a refresh/access token revokes its connector. */
  revokeToken(
    token: string,
    clientId: string,
    actor: string,
    nowMs: number,
  ): Promise<{ ok: boolean; connector_id: string | null }> {
    return this.mutex.run(async () => {
      const key = REFRESH_PREFIX + (await hashOpaqueToken(token));
      const record = await this.kv.get<RefreshRecord>(key);
      if (record) {
        if (record.client_id !== clientId) return { ok: false, connector_id: null };
        await this.kv.delete(key);
        await this.revokeConnectorLocked(record.connector_id, actor, nowMs);
        return { ok: true, connector_id: record.connector_id };
      }
      const claims = await this.verifyJwt(token, nowMs);
      if (claims && claims.client_id === clientId) {
        await this.revokeConnectorLocked(claims.connector_id, actor, nowMs);
        return { ok: true, connector_id: claims.connector_id };
      }
      return { ok: false, connector_id: null };
    });
  }

  private async verifyJwt(token: string, nowMs: number): Promise<AccessClaims | null> {
    const issuer = issuerOf(this.config);
    if (!issuer) return null;
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    let header: Record<string, unknown>;
    let payload: Record<string, unknown>;
    try {
      header = JSON.parse(dec.decode(base64urlDecode(parts[0] as string))) as Record<string, unknown>;
      payload = JSON.parse(dec.decode(base64urlDecode(parts[1] as string))) as Record<string, unknown>;
    } catch {
      return null;
    }
    if (header.alg !== "RS256") return null;
    const { verify } = await this.keys();
    let signature: Uint8Array;
    try {
      signature = base64urlDecode(parts[2] as string);
    } catch {
      return null;
    }
    const valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      verify,
      new Uint8Array(signature),
      enc.encode(`${parts[0]}.${parts[1]}`),
    );
    if (!valid) return null;
    const nowSec = Math.floor(nowMs / 1000);
    if (payload.iss !== issuer) return null;
    if (payload.aud !== `${issuer}/mcp`) return null;
    if (payload.scope !== OAUTH_SCOPE) return null;
    if (typeof payload.exp !== "number" || payload.exp <= nowSec) return null;
    if (typeof payload.nbf === "number" && payload.nbf > nowSec) return null;
    if (typeof payload.client_id !== "string" || !payload.client_id) return null;
    if (!isConnectorId(payload.connector_id)) return null;
    if (!Number.isSafeInteger(payload.grant_generation) || (payload.grant_generation as number) <= 0) {
      return null;
    }
    return {
      client_id: payload.client_id,
      connector_id: payload.connector_id,
      grant_generation: payload.grant_generation as number,
      scope: OAUTH_SCOPE,
    };
  }

  /** /mcp fence: signature + claims, then connector must still be active at
   *  the same grant_generation (revocation takes effect immediately).
   *  last_used_at_ms is touched at most once per 24h. */
  verifyAccess(token: string, nowMs: number): Promise<AccessClaims | null> {
    return this.mutex.run(async () => {
      const claims = await this.verifyJwt(token, nowMs);
      if (!claims) return null;
      const connector = await this.fenceOk(claims.connector_id, claims.grant_generation);
      if (!connector || connector.client_id !== claims.client_id) return null;
      if (
        connector.last_used_at_ms === undefined ||
        nowMs - connector.last_used_at_ms >= CONNECTOR_USAGE_TOUCH_MS
      ) {
        await this.kv.put(CONNECTOR_PREFIX + connector.connector_id, {
          ...connector,
          last_used_at_ms: nowMs,
        });
      }
      return claims;
    });
  }
}

function publicClient(clientId: string, client: ClientRecord): Record<string, unknown> {
  const { client_secret_hash: _hash, ...rest } = client;
  return { client_id: clientId, ...rest, status: client.status ?? "active" };
}

function publicConnector(connector: ConnectorRecord): Record<string, unknown> {
  return {
    ...connector,
    client_name: connector.client_name ?? null,
    connector_name: connector.name,
    created_at_ms: connector.approved_at_ms,
    last_used_at_ms: connector.last_used_at_ms ?? null,
    grant_origin: "explicit_approval",
  };
}

export type OAuthServiceLike = Pick<
  OAuthService,
  | "getClient" | "getGrant" | "registerClient" | "managedCreate" | "managedList"
  | "managedInspect" | "managedRotate" | "managedRevoke" | "putApproval"
  | "approveApproval" | "pollApproval" | "cancelApproval" | "getConnector"
  | "inspect" | "inventory" | "revokeConnector" | "revokeClient" | "sweepInactive"
  | "putCode" | "consumeCode" | "issueTokens" | "exchangeRefresh" | "revokeToken"
  | "verifyAccess"
>;

// ---------------------------------------------------------------------------
// Device service (runs inside DeviceRegistryDO in production)
// ---------------------------------------------------------------------------

const DEVICE_PREFIX = "device:";
const WORKSTATION_PREFIX = "workstation:";
const CREDENTIAL_PREFIX = "credential:";
const PAIRING_PREFIX = "pairing:";
const CHALLENGE_PREFIX = "challenge:";

interface PairingRecord {
  verifier_sha256: string;
  created_at_ms: number;
  expires_at_ms: number;
  attempts: number;
  state: "pending" | "locked";
  name: string | null;
  transport_policy: "any" | "direct_only";
  bound_host: string | null;
}

interface CredentialRecord {
  credential_id: string;
  device_id: string;
  workstation_id: string;
  verifier_sha256: string; // SHA-256(device_secret); the secret itself is never stored
  created_at_ms: number;
}

interface ChallengeRecord {
  challenge_id_sha256: string;
  nonce: string;
  workstation_id: string;
  bound_host: string;
  purpose: DeviceAuthPurpose;
  issued_at_ms: number;
  expires_at_ms: number;
}

export interface DeviceAuthInput {
  workstation_id: string;
  credential?: string; // devsec_ bearer
  challenge_id?: string;
  signature_b64u?: string;
  host: string;
  method: string;
  path: string;
  purpose: DeviceAuthPurpose;
  body_sha256: string;
  now_ms: number;
  allow_inactive?: boolean;
}

export type DeviceAuthResult =
  | { ok: true; device: DeviceRecord; method: "bearer" | "ed25519" }
  | { ok: false; code: string };

export class DeviceService {
  private readonly mutex = new Mutex();

  constructor(
    private readonly kv: KvStore,
    private readonly config: EdgeConfig,
  ) {}

  private pepper(): string | null {
    const candidate = this.config.linkSharedSecret;
    if (!candidate || candidate.length > 4096) return null;
    for (const ch of candidate) {
      const code = ch.charCodeAt(0);
      if (code < 0x20 || code === 0x7f) return null;
    }
    return candidate;
  }

  async listDevices(): Promise<DeviceRecord[]> {
    const rows = await this.kv.list<DeviceRecord>(DEVICE_PREFIX);
    return [...rows.values()].sort((a, b) => a.device_id.localeCompare(b.device_id));
  }

  async getByWorkstation(workstationId: string): Promise<DeviceRecord | null> {
    const deviceId = await this.kv.get<string>(WORKSTATION_PREFIX + workstationId);
    if (!deviceId) return null;
    return (await this.kv.get<DeviceRecord>(DEVICE_PREFIX + deviceId)) ?? null;
  }

  async getDevice(deviceId: string): Promise<DeviceRecord | null> {
    return (await this.kv.get<DeviceRecord>(DEVICE_PREFIX + deviceId)) ?? null;
  }

  // -- pairing -----------------------------------------------------------------

  createPairing(input: {
    ttl_seconds?: number;
    name?: string;
    require_empty_fleet?: boolean;
    transport_policy?: "any" | "direct_only";
    bound_host?: string;
    now_ms: number;
  }): Promise<
    | { ok: true; pairing_id: string; code: string; expires_at_ms: number; transport_policy: string }
    | { ok: false; status: number; code: string }
  > {
    return this.mutex.run(async () => {
      const ttlMs =
        input.ttl_seconds === undefined
          ? PAIRING_TTL_DEFAULT_MS
          : typeof input.ttl_seconds === "number" && Number.isFinite(input.ttl_seconds)
            ? input.ttl_seconds * 1000
            : null;
      if (ttlMs === null || ttlMs < PAIRING_TTL_MIN_MS || ttlMs > PAIRING_TTL_MAX_MS) {
        return { ok: false as const, status: 400, code: "invalid_pairing_ttl" };
      }
      const name = input.name?.trim() ? input.name.trim() : null;
      if (input.name !== undefined && (name === null || name.length > 128)) {
        return { ok: false as const, status: 400, code: "invalid_device_name" };
      }
      if (input.require_empty_fleet === true) {
        // Revoked rows are audit history, not a live fleet.
        const live = (await this.listDevices()).filter((d) => d.authorization !== "revoked");
        if (live.length > 0) {
          return { ok: false as const, status: 409, code: "first_fleet_not_empty" };
        }
      }
      const transportPolicy = input.transport_policy ?? "any";
      if (transportPolicy !== "any" && transportPolicy !== "direct_only") {
        return { ok: false as const, status: 400, code: "invalid_transport_policy" };
      }
      const boundHost = input.bound_host?.trim().toLowerCase() || null;
      if (transportPolicy === "direct_only" && !boundHost) {
        return { ok: false as const, status: 400, code: "bad_request" };
      }
      const pepper = this.pepper();
      if (pepper === null) {
        return { ok: false as const, status: 503, code: "pairing_unavailable" };
      }
      const pairingId = `pair_${randomHex(32)}`;
      const code = randomSixDigitCode();
      const record: PairingRecord = {
        verifier_sha256: await pairingVerifier(
          pepper,
          pairingId,
          workerContextOf(this.config),
          code,
        ),
        created_at_ms: input.now_ms,
        expires_at_ms: input.now_ms + ttlMs,
        attempts: 0,
        state: "pending",
        name,
        transport_policy: transportPolicy,
        bound_host: boundHost,
      };
      // At most one unconsumed pairing per Worker: creating a new session
      // atomically invalidates any prior one. Storage key is
      // pairing: + SHA-256(pairing_id); raw id/code are returned once only.
      const prior = await this.kv.list<PairingRecord>(PAIRING_PREFIX);
      for (const key of prior.keys()) await this.kv.delete(key);
      await this.kv.put(PAIRING_PREFIX + (await sha256Hex(pairingId)), record);
      return {
        ok: true as const,
        pairing_id: pairingId,
        code,
        expires_at_ms: record.expires_at_ms,
        transport_policy: transportPolicy,
      };
    });
  }

  consumePairing(input: {
    pairing_id: string;
    code: string;
    name?: string;
    public_key?: string;
    public_key_proof?: string;
    request_host: string;
    via_relay?: boolean;
    enforce_direct_only?: boolean;
    now_ms: number;
  }): Promise<Record<string, unknown> & { ok: boolean; status?: number; code?: string }> {
    return this.mutex.run(async () => {
      const rejected = { ok: false, status: 401, code: "pairing_rejected" };
      if (!/^pair_[0-9a-f]{64}$/.test(input.pairing_id) || !/^[0-9]{6}$/.test(input.code)) {
        return { ok: false, status: 400, code: "invalid_pairing_request" };
      }
      const requestedName = input.name?.trim() ? input.name.trim() : null;
      if (input.name !== undefined && (requestedName === null || requestedName.length > 128)) {
        return { ok: false, status: 400, code: "invalid_device_name" };
      }
      const pepper = this.pepper();
      if (pepper === null) return rejected;
      const storageKey = PAIRING_PREFIX + (await sha256Hex(input.pairing_id));
      const record = await this.kv.get<PairingRecord>(storageKey);
      if (!record || record.state === "locked") return rejected;
      if (record.expires_at_ms <= input.now_ms) {
        await this.kv.delete(storageKey);
        return rejected;
      }
      const expected = await pairingVerifier(
        pepper,
        input.pairing_id,
        workerContextOf(this.config),
        input.code,
      );
      if (!constantTimeEqual(record.verifier_sha256, expected)) {
        const attempts = record.attempts + 1;
        await this.kv.put(storageKey, {
          ...record,
          attempts,
          state: attempts >= 5 ? "locked" : record.state,
        });
        return rejected; // failures are indistinguishable
      }
      const policy = record.transport_policy ?? "any";
      if (input.enforce_direct_only && policy !== "direct_only") {
        return { ok: false, status: 403, code: "direct_only_pairing_required", fallback_allowed: false };
      }
      const now = input.now_ms;
      const deviceId = newDeviceId(now);
      // workstation_id of a newly paired device is its device_id.
      const base: DeviceRecord = {
        device_id: deviceId,
        workstation_id: deviceId,
        name: record.name ?? requestedName ?? deviceId,
        authorization: "active",
        scheduling: "enabled",
        credential_id: null,
        enrolled_at_ms: now,
        updated_at_ms: now,
        revoked_at_ms: null,
      };
      if (policy === "direct_only") {
        if (input.via_relay) {
          return { ok: false, status: 403, code: "direct_only_pairing_required", fallback_allowed: false };
        }
        if (record.bound_host && input.request_host.toLowerCase() !== record.bound_host) {
          return { ok: false, status: 403, code: "direct_only_host_mismatch", fallback_allowed: false };
        }
        if (input.public_key === undefined || input.public_key_proof === undefined) {
          return { ok: false, status: 400, code: "direct_only_public_key_required", fallback_allowed: false };
        }
        const pubBytes = parseEd25519PublicKey(input.public_key);
        const sigBytes = parseEd25519Signature(input.public_key_proof);
        if (!pubBytes || !sigBytes) {
          return { ok: false, status: 401, code: "invalid_public_key_proof", fallback_allowed: false };
        }
        const canonicalPub = base64urlEncode(pubBytes);
        const pop = buildDirectPairPopSigningInput({
          host: record.bound_host ?? input.request_host,
          workerContext: workerContextOf(this.config),
          pairingId: input.pairing_id,
          publicKeyB64u: canonicalPub,
        });
        if (!(await verifyEd25519(pubBytes, sigBytes, pop))) {
          return { ok: false, status: 401, code: "invalid_public_key_proof", fallback_allowed: false };
        }
        const fingerprint = await sha256HexBytes(pubBytes);
        const device: DeviceRecord = {
          ...base,
          public_key_b64u: canonicalPub,
          public_key_alg: "ed25519",
          public_key_fingerprint: fingerprint,
          public_key_bound_at_ms: now,
        };
        await this.kv.delete(storageKey);
        await this.kv.put(DEVICE_PREFIX + deviceId, device);
        await this.kv.put(WORKSTATION_PREFIX + deviceId, deviceId);
        // Direct-only pairing issues no devsec_; credential_id stays null.
        return {
          ok: true,
          device_id: deviceId,
          workstation_id: deviceId,
          credential_id: null,
          public_key_bound: true,
          public_key_fingerprint: fingerprint,
          auth_mode: "ed25519",
          transport_policy: "direct_only",
          recovered_existing: false,
        };
      }
      const credentialId = `cred_${randomHex(16)}`;
      const deviceSecret = `devsec_${randomHex(32)}`;
      const device: DeviceRecord = { ...base, credential_id: credentialId };
      await this.kv.delete(storageKey);
      await this.kv.put(DEVICE_PREFIX + deviceId, device);
      await this.kv.put(WORKSTATION_PREFIX + deviceId, deviceId);
      await this.kv.put(CREDENTIAL_PREFIX + credentialId, {
        credential_id: credentialId,
        device_id: deviceId,
        workstation_id: deviceId,
        verifier_sha256: await sha256Hex(deviceSecret),
        created_at_ms: now,
      } satisfies CredentialRecord);
      return {
        ok: true,
        device_id: deviceId,
        workstation_id: deviceId,
        credential_id: credentialId,
        device_secret: deviceSecret, // returned exactly once
        recovered_existing: false,
      };
    });
  }

  // -- challenges + authentication ----------------------------------------------

  issueChallenge(input: {
    workstation_id: string;
    purpose?: DeviceAuthPurpose;
    ttl_seconds?: number;
    bound_host: string;
    now_ms: number;
  }): Promise<Record<string, unknown> & { ok: boolean; status?: number; code?: string }> {
    return this.mutex.run(async () => {
      if (!isWorkstationId(input.workstation_id)) {
        return { ok: false, status: 400, code: "bad_request" };
      }
      const purpose = input.purpose ?? "authenticate";
      if (purpose !== "authenticate" && purpose !== "ws_link" && purpose !== "self_claim") {
        return { ok: false, status: 400, code: "invalid_challenge_purpose" };
      }
      const ttlMs =
        input.ttl_seconds === undefined
          ? CHALLENGE_TTL_DEFAULT_MS
          : typeof input.ttl_seconds === "number" && Number.isFinite(input.ttl_seconds)
            ? input.ttl_seconds * 1000
            : null;
      if (ttlMs === null || ttlMs < CHALLENGE_TTL_MIN_MS || ttlMs > CHALLENGE_TTL_MAX_MS) {
        return { ok: false, status: 400, code: "bad_request" };
      }
      const boundHost = input.bound_host.trim().toLowerCase();
      if (!boundHost || boundHost.length > 253) {
        return { ok: false, status: 400, code: "bad_request" };
      }
      const now = input.now_ms;
      const challengeId = `chl_${randomHex(16)}`;
      const nonceBytes = new Uint8Array(32);
      crypto.getRandomValues(nonceBytes);
      const nonce = base64urlEncode(nonceBytes);
      const expiresAtMs = now + ttlMs;
      const body = {
        ok: true,
        challenge_id: challengeId,
        nonce,
        workstation_id: input.workstation_id,
        host: boundHost,
        purpose,
        issued_at_ms: now,
        expires_at_ms: expiresAtMs,
      };
      // Unregistered workstation ids get an identically shaped synthetic
      // challenge with zero storage writes (no enumeration, no quota burn).
      const device = await this.getByWorkstation(input.workstation_id);
      if (!device) return body;
      const rows = await this.kv.list<ChallengeRecord>(CHALLENGE_PREFIX);
      const activeForWs: { key: string; issued_at_ms: number }[] = [];
      let activeTotal = 0;
      for (const [key, item] of rows) {
        if (!item || item.expires_at_ms <= now) {
          await this.kv.delete(key);
          continue;
        }
        activeTotal += 1;
        if (item.workstation_id === input.workstation_id) {
          activeForWs.push({ key, issued_at_ms: item.issued_at_ms });
        }
      }
      if (activeForWs.length >= MAX_CHALLENGES_PER_WORKSTATION) {
        activeForWs.sort((a, b) => a.issued_at_ms - b.issued_at_ms);
        const evict = activeForWs.length - MAX_CHALLENGES_PER_WORKSTATION + 1;
        for (let i = 0; i < evict; i++) {
          await this.kv.delete((activeForWs[i] as { key: string }).key);
          activeTotal = Math.max(0, activeTotal - 1);
        }
      }
      if (activeTotal >= MAX_CHALLENGES_TOTAL) {
        return { ok: false, status: 429, code: "challenge_capacity_exceeded" };
      }
      const challengeIdSha256 = await sha256Hex(challengeId);
      await this.kv.put(CHALLENGE_PREFIX + challengeIdSha256, {
        challenge_id_sha256: challengeIdSha256,
        nonce,
        workstation_id: input.workstation_id,
        bound_host: boundHost,
        purpose,
        issued_at_ms: now,
        expires_at_ms: expiresAtMs,
      } satisfies ChallengeRecord);
      return body;
    });
  }

  /** Consumes the challenge (single-use) and verifies the signature against
   *  the device's bound public key. Returns the device on success. */
  private async consumeChallenge(
    device: DeviceRecord,
    input: DeviceAuthInput,
  ): Promise<{ ok: true } | { ok: false; code: string }> {
    if (!input.challenge_id || !/^chl_[0-9a-f]{32}$/.test(input.challenge_id)) {
      return { ok: false, code: "challenge_not_found" };
    }
    const key = CHALLENGE_PREFIX + (await sha256Hex(input.challenge_id));
    const challenge = await this.kv.get<ChallengeRecord>(key);
    if (!challenge) return { ok: false, code: "challenge_not_found" };
    await this.kv.delete(key); // single-use, whatever happens next
    if (challenge.expires_at_ms <= input.now_ms) return { ok: false, code: "challenge_expired" };
    if (challenge.bound_host !== input.host.toLowerCase()) {
      return { ok: false, code: "challenge_host_mismatch" };
    }
    if (challenge.purpose !== input.purpose) {
      return { ok: false, code: "challenge_purpose_mismatch" };
    }
    if (challenge.workstation_id !== input.workstation_id) {
      return { ok: false, code: "challenge_workstation_mismatch" };
    }
    const pubBytes = parseEd25519PublicKey(device.public_key_b64u);
    const sigBytes = parseEd25519Signature(input.signature_b64u);
    if (!pubBytes || !sigBytes) return { ok: false, code: "link_auth_failed" };
    const message = buildDeviceAuthSigningInput({
      purpose: challenge.purpose,
      host: challenge.bound_host,
      method: input.method,
      path: input.path,
      workstationId: input.workstation_id,
      challengeId: input.challenge_id,
      nonce: challenge.nonce,
      bodySha256: input.body_sha256,
    });
    if (!(await verifyEd25519(pubBytes, sigBytes, message))) {
      return { ok: false, code: "link_auth_failed" };
    }
    return { ok: true };
  }

  authenticate(input: DeviceAuthInput): Promise<DeviceAuthResult> {
    return this.mutex.run(async () => {
      const device = await this.getByWorkstation(input.workstation_id);
      if (!device) return { ok: false as const, code: "device_not_found" };
      let method: "bearer" | "ed25519";
      if (input.challenge_id !== undefined) {
        const verdict = await this.consumeChallenge(device, input);
        if (!verdict.ok) return { ok: false as const, code: verdict.code };
        method = "ed25519";
      } else if (input.credential !== undefined) {
        if (!device.credential_id) {
          return { ok: false as const, code: "device_credential_missing" };
        }
        const credential = await this.kv.get<CredentialRecord>(
          CREDENTIAL_PREFIX + device.credential_id,
        );
        if (!credential) return { ok: false as const, code: "device_credential_missing" };
        const presented = await sha256Hex(input.credential);
        if (!constantTimeEqual(credential.verifier_sha256, presented)) {
          return { ok: false as const, code: "link_auth_failed" };
        }
        method = "bearer";
      } else {
        return { ok: false as const, code: "link_auth_failed" };
      }
      if (!input.allow_inactive) {
        if (device.authorization === "revoked") return { ok: false as const, code: "device_revoked" };
        if (device.authorization === "suspended") {
          return { ok: false as const, code: "device_suspended" };
        }
      }
      const updated: DeviceRecord = {
        ...device,
        last_auth_method: method,
        last_auth_at_ms: input.now_ms,
      };
      await this.kv.put(DEVICE_PREFIX + device.device_id, updated);
      return { ok: true as const, device: updated, method };
    });
  }

  /** Dual presentation: existing devsec_ bearer + Ed25519 challenge signed by
   *  the new key binds the public key to an already-paired device. */
  selfClaim(input: {
    workstation_id: string;
    credential: string;
    challenge_id: string;
    signature_b64u: string;
    public_key: string;
    host: string;
    path: string;
    body_sha256: string;
    now_ms: number;
  }): Promise<Record<string, unknown> & { ok: boolean; status?: number; code?: string }> {
    return this.mutex.run(async () => {
      const device = await this.getByWorkstation(input.workstation_id);
      if (!device) return { ok: false, status: 401, code: "link_auth_failed" };
      if (!device.credential_id) return { ok: false, status: 401, code: "link_auth_failed" };
      const credential = await this.kv.get<CredentialRecord>(
        CREDENTIAL_PREFIX + device.credential_id,
      );
      if (!credential) return { ok: false, status: 401, code: "link_auth_failed" };
      const presented = await sha256Hex(input.credential);
      if (!constantTimeEqual(credential.verifier_sha256, presented)) {
        return { ok: false, status: 401, code: "link_auth_failed" };
      }
      const pubBytes = parseEd25519PublicKey(input.public_key);
      if (!pubBytes) return { ok: false, status: 400, code: "invalid_public_key" };
      const canonicalPub = base64urlEncode(pubBytes);
      const fingerprint = await sha256HexBytes(pubBytes);
      if (device.public_key_b64u && device.public_key_b64u !== canonicalPub) {
        return {
          ok: false,
          status: 409,
          code: "public_key_already_bound",
          existing_key_fingerprint: device.public_key_fingerprint ?? null,
          attempted_key_fingerprint: fingerprint,
        };
      }
      const candidate: DeviceRecord = { ...device, public_key_b64u: canonicalPub };
      const verdict = await this.consumeChallenge(candidate, {
        workstation_id: input.workstation_id,
        challenge_id: input.challenge_id,
        signature_b64u: input.signature_b64u,
        host: input.host,
        method: "POST",
        path: input.path,
        purpose: "self_claim",
        body_sha256: input.body_sha256,
        now_ms: input.now_ms,
      });
      if (!verdict.ok) return { ok: false, status: 401, code: verdict.code };
      if (device.authorization !== "active") {
        return { ok: false, status: 403, code: `device_${device.authorization}` };
      }
      const updated: DeviceRecord = {
        ...device,
        public_key_b64u: canonicalPub,
        public_key_alg: "ed25519",
        public_key_fingerprint: fingerprint,
        public_key_bound_at_ms: input.now_ms,
        updated_at_ms: input.now_ms,
      };
      await this.kv.put(DEVICE_PREFIX + device.device_id, updated);
      return {
        ok: true,
        device_id: device.device_id,
        workstation_id: device.workstation_id,
        public_key_bound: true,
        public_key_fingerprint: fingerprint,
      };
    });
  }

  revokeDevice(
    deviceId: string,
    nowMs: number,
  ): Promise<{ ok: true; device_id: string; revoked_at_ms: number } | { ok: false; code: string }> {
    return this.mutex.run(async () => {
      const device = await this.getDevice(deviceId);
      if (!device) return { ok: false as const, code: "device_not_found" };
      if (device.authorization !== "revoked") {
        if (device.credential_id) {
          await this.kv.delete(CREDENTIAL_PREFIX + device.credential_id);
        }
        await this.kv.put(DEVICE_PREFIX + deviceId, {
          ...device,
          authorization: "revoked",
          credential_id: null,
          revoked_at_ms: nowMs,
          updated_at_ms: nowMs,
        });
      }
      return { ok: true as const, device_id: deviceId, revoked_at_ms: device.revoked_at_ms ?? nowMs };
    });
  }

  rename(
    workstationId: string,
    name: string,
    nowMs: number,
  ): Promise<{ ok: true; device: DeviceRecord } | { ok: false; code: string }> {
    return this.mutex.run(async () => {
      const device = await this.getByWorkstation(workstationId);
      if (!device) return { ok: false as const, code: "device_not_found" };
      if (device.authorization === "revoked") return { ok: false as const, code: "device_revoked" };
      const updated = { ...device, name, updated_at_ms: nowMs };
      await this.kv.put(DEVICE_PREFIX + device.device_id, updated);
      return { ok: true as const, device: updated };
    });
  }

  /** Internal-only authorization change (suspend/resume). No public route. */
  setAuthorization(
    deviceId: string,
    authorization: DeviceAuthorization,
    nowMs: number,
  ): Promise<boolean> {
    return this.mutex.run(async () => {
      const device = await this.getDevice(deviceId);
      if (!device) return false;
      await this.kv.put(DEVICE_PREFIX + deviceId, {
        ...device,
        authorization,
        revoked_at_ms: authorization === "revoked" ? nowMs : null,
        updated_at_ms: nowMs,
      });
      return true;
    });
  }

  /** Legacy single-workstation installs: first LINK_SHARED_SECRET use for the
   *  configured DEFAULT_WORKSTATION_ID registers a credential-less device. */
  ensureLegacy(
    workstationId: string,
    nowMs: number,
  ): Promise<{ device: DeviceRecord; created: boolean }> {
    return this.mutex.run(async () => {
      const existing = await this.getByWorkstation(workstationId);
      if (existing) return { device: existing, created: false };
      const device: DeviceRecord = {
        device_id: newDeviceId(nowMs),
        workstation_id: workstationId,
        name: workstationId,
        authorization: "active",
        scheduling: "enabled",
        credential_id: null,
        enrolled_at_ms: nowMs,
        updated_at_ms: nowMs,
        revoked_at_ms: null,
      };
      await this.kv.put(DEVICE_PREFIX + device.device_id, device);
      await this.kv.put(WORKSTATION_PREFIX + workstationId, device.device_id);
      return { device, created: true };
    });
  }
}

export type DeviceServiceLike = Pick<
  DeviceService,
  | "listDevices" | "getByWorkstation" | "getDevice" | "createPairing" | "consumePairing"
  | "issueChallenge" | "authenticate" | "selfClaim" | "revokeDevice" | "rename" | "ensureLegacy"
>;

// ---------------------------------------------------------------------------
// Workstation link directory
// ---------------------------------------------------------------------------

export interface ToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface LinkStatus {
  workstation_id: string;
  online: boolean;
  tools: ToolInfo[];
  last_seen_at_ms: number | null;
}

export type ToolCallResult =
  | { ok: true; result: unknown }
  | { ok: false; code: "tool_error"; message: string }
  | { ok: false; code: "workstation_offline" | "tool_timeout"; message: string; delivery_state: "not_delivered" | "delivery_uncertain" };

export interface LinkDirectory {
  status(workstationId: string): Promise<LinkStatus>;
  listOnline(): Promise<LinkStatus[]>;
  callTool(
    workstationId: string,
    tool: string,
    args: Record<string, unknown>,
    connectorId: string | null,
    timeoutMs: number,
  ): Promise<ToolCallResult>;
  /** Best-effort push telling linked devices to stop a revoked connector's work. */
  notifyConnectorRevoked?(connectorId: string | null): Promise<void> | void;
}

async function notifyConnectorRevoked(deps: EdgeDeps, connectorId: string | null): Promise<void> {
  try {
    await deps.links.notifyConnectorRevoked?.(connectorId);
  } catch {
    /* A notification failure must not turn a completed revocation into an error. */
  }
}

export interface LinkSocket {
  send(data: string): void;
  close?(code?: number, reason?: string): void;
}

/**
 * In-memory link directory used by tests (fake socket injection) and as the
 * reference for the wire protocol. Production uses WorkstationDO instead.
 * Wire frames (snake_case, protocol_version = 1):
 *   link -> edge: hello{workstation_id, tools}, heartbeat, tool_result, tool_error
 *   edge -> link: hello_ack, tool_request{request_id, tool, args, connector_id}
 */
export class MemoryLinkDirectory implements LinkDirectory {
  private readonly links = new Map<
    string,
    {
      socket: LinkSocket;
      tools: ToolInfo[];
      lastSeen: number;
      pending: Map<string, { resolve: (r: ToolCallResult) => void; timer: unknown }>;
    }
  >();

  /** Register a socket; returns a message handler the socket feeds frames into. */
  attach(workstationId: string, socket: LinkSocket): (data: string) => void {
    const entry = {
      socket,
      tools: [] as ToolInfo[],
      lastSeen: Date.now(),
      pending: new Map<string, { resolve: (r: ToolCallResult) => void; timer: unknown }>(),
    };
    this.detach(workstationId);
    this.links.set(workstationId, entry);
    return (data: string) => {
      if (this.links.get(workstationId) === entry) this.handleMessage(workstationId, data);
    };
  }

  detach(workstationId: string): void {
    const entry = this.links.get(workstationId);
    if (!entry) return;
    for (const pending of entry.pending.values()) {
      pending.resolve({ ok: false, code: "workstation_offline", message: "link closed", delivery_state: "delivery_uncertain" });
    }
    this.links.delete(workstationId);
  }

  notifyConnectorRevoked(connectorId: string | null): void {
    for (const [workstationId, entry] of this.links) {
      try {
        entry.socket.send(JSON.stringify({
          type: "connector_revoked",
          kind: "connector_revoked",
          protocol_version: 1,
          workstation_id: workstationId,
          connector_id: connectorId,
        }));
      } catch {
        /* A closed socket needs no notification. */
      }
    }
  }

  handleMessage(workstationId: string, data: string): void {
    const entry = this.links.get(workstationId);
    if (!entry) return;
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return;
    }
    entry.lastSeen = Date.now();
    if (frame.type === "hello") {
      if (frame.protocol_version !== 1 || frame.workstation_id !== workstationId) {
        entry.socket.close?.(1008, "hello mismatch");
        this.detach(workstationId);
        return;
      }
      entry.tools = Array.isArray(frame.tools) ? (frame.tools as ToolInfo[]) : [];
      entry.socket.send(
        JSON.stringify({ type: "hello_ack", protocol_version: 1, workstation_id: workstationId }),
      );
      return;
    }
    if (frame.type === "tool_result" || frame.type === "tool_error") {
      const requestId = typeof frame.request_id === "string" ? frame.request_id : "";
      const pending = entry.pending.get(requestId);
      if (!pending) return;
      entry.pending.delete(requestId);
      if (frame.type === "tool_result") {
        pending.resolve({ ok: true, result: frame.result ?? null });
      } else {
        pending.resolve({
          ok: false,
          code: "tool_error",
          message: typeof frame.message === "string" ? frame.message : "tool error",
        });
      }
    }
  }

  async status(workstationId: string): Promise<LinkStatus> {
    const entry = this.links.get(workstationId);
    return {
      workstation_id: workstationId,
      online: Boolean(entry),
      tools: entry?.tools ?? [],
      last_seen_at_ms: entry?.lastSeen ?? null,
    };
  }

  async listOnline(): Promise<LinkStatus[]> {
    return Promise.all([...this.links.keys()].map((id) => this.status(id)));
  }

  async callTool(
    workstationId: string,
    tool: string,
    args: Record<string, unknown>,
    connectorId: string | null,
    timeoutMs: number,
  ): Promise<ToolCallResult> {
    const entry = this.links.get(workstationId);
    if (!entry) {
      return { ok: false, code: "workstation_offline", message: "workstation is offline", delivery_state: "not_delivered" };
    }
    const requestId = randomHex(16);
    return new Promise<ToolCallResult>((resolve) => {
      const timer = setTimeout(() => {
        entry.pending.delete(requestId);
        resolve({ ok: false, code: "tool_timeout", message: "tool call timed out", delivery_state: "delivery_uncertain" });
      }, timeoutMs);
      entry.pending.set(requestId, {
        timer,
        resolve: (r) => {
          clearTimeout(timer as ReturnType<typeof setTimeout>);
          resolve(r);
        },
      });
      try {
        entry.socket.send(
          JSON.stringify({
            type: "tool_request",
            protocol_version: 1,
            workstation_id: workstationId,
            request_id: requestId,
            tool,
            args,
            connector_id: connectorId,
          }),
        );
      } catch (error) {
        clearTimeout(timer);
        entry.pending.delete(requestId);
        throw error;
      }
    });
  }
}

// ---------------------------------------------------------------------------
// HTTP handler factory
// ---------------------------------------------------------------------------

export interface EdgeDeps {
  config: EdgeConfig;
  oauth: OAuthServiceLike;
  devices: DeviceServiceLike;
  links: LinkDirectory;
  fetchFn?: typeof fetch;
  now?: () => number;
}

const METADATA_PATHS = new Set([
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-authorization-server/mcp",
  "/.well-known/openid-configuration",
  "/.well-known/openid-configuration/mcp",
  "/mcp/.well-known/oauth-authorization-server",
  "/mcp/.well-known/openid-configuration",
]);
const PROTECTED_RESOURCE_PATHS = new Map<string, "issuer" | "resource">([
  ["/.well-known/oauth-protected-resource", "issuer"],
  ["/.well-known/oauth-protected-resource/mcp", "resource"],
  ["/mcp/.well-known/oauth-protected-resource", "resource"],
]);
const REGISTER_PATHS = new Set([
  "/oauth/register",
  "/register",
  "/register/",
  "/mcp/register",
  "/mcp/register/",
  "/mcp/oauth/register",
]);

function json(payload: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...extra },
  });
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

async function readBody(
  request: Request,
  maxBytes = 256 * 1024,
): Promise<{ ok: true; value: Record<string, unknown>; raw: string } | { ok: false; status: number; code: string }> {
  const text = await request.text().catch(() => "");
  if (enc.encode(text).byteLength > maxBytes) {
    return { ok: false, status: 413, code: "payload_too_large" };
  }
  if (!text.trim()) return { ok: true, value: {}, raw: text };
  const ctype = (request.headers.get("content-type") ?? "").toLowerCase();
  if (ctype.includes("application/json") || ctype.includes("+json")) {
    try {
      const value = JSON.parse(text) as unknown;
      if (isRecord(value)) return { ok: true, value, raw: text };
      return { ok: false, status: 400, code: "bad_request" };
    } catch {
      return { ok: false, status: 400, code: "bad_request" };
    }
  }
  const params = new URLSearchParams(text);
  const value: Record<string, unknown> = {};
  for (const [k, v] of params) if (!(k in value)) value[k] = v;
  return { ok: true, value, raw: text };
}

function firstString(v: unknown): string {
  if (Array.isArray(v)) return typeof v[0] === "string" ? v[0] : "";
  return typeof v === "string" ? v : "";
}

function bearerToken(request: Request): string | null {
  const raw = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+([^\s]+)$/i.exec(raw.trim());
  return match ? (match[1] as string) : null;
}

function validateRedirectUri(rawUri: string): boolean {
  if (!rawUri || rawUri.includes("*") || /\s/.test(rawUri)) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUri);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password || parsed.hash) return false;
  if (parsed.protocol === "https:") return Boolean(parsed.hostname);
  if (parsed.protocol === "http:") {
    return parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]" || parsed.hostname === "localhost";
  }
  return false;
}

function isChatgptClientId(clientId: string): boolean {
  try {
    if (!/^https:\/\//i.test(clientId)) return false;
    const host = new URL(clientId).hostname.toLowerCase();
    return host === "chatgpt.com" || host === "www.chatgpt.com";
  } catch {
    return false;
  }
}

function isChatgptRedirectUri(uri: string): boolean {
  try {
    const u = new URL(uri);
    if (u.protocol !== "https:") return false;
    const host = u.hostname.toLowerCase();
    if (host !== "chatgpt.com" && host !== "www.chatgpt.com") return false;
    return (
      u.pathname === "/connector_platform_oauth_redirect" ||
      u.pathname.startsWith("/connector/oauth") ||
      u.pathname.startsWith("/oauth/")
    );
  } catch {
    return false;
  }
}

/** CIMD SSRF guard: https only, no credentials, port 443 only, no localhost /
 *  .local / .internal, no IP literals. */
function isSafeCimdClientId(clientId: string): boolean {
  try {
    const u = new URL(clientId);
    if (u.protocol !== "https:" || u.username || u.password) return false;
    if (u.port && u.port !== "443") return false;
    const host = u.hostname.toLowerCase().replace(/\.$/, "");
    if (
      !host ||
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal")
    ) {
      return false;
    }
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(":")) return false;
    return true;
  } catch {
    return false;
  }
}

export function createEdgeHandler(deps: EdgeDeps): {
  fetch: (request: Request) => Promise<Response>;
  scheduled: (nowMs: number) => Promise<void>;
} {
  const config = deps.config;
  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const now = deps.now ?? (() => Date.now());
  const toolTimeoutMs = config.toolTimeoutMs ?? 30_000;

  const operatorPrincipal = (request: Request, nowMs: number): string | null => {
    const token = bearerToken(request);
    if (!token) return null;
    if (config.devMcpBearerSecret && constantTimeEqual(token, config.devMcpBearerSecret)) {
      return "operator:dev_bearer";
    }
    if (config.staticMcpBearerSecret) {
      const raw = config.staticMcpBearerExpiresAtMs?.trim();
      // Unset expiry = never expires; invalid/past expiry disables the path.
      const active = !raw ? true : Number.isSafeInteger(Number(raw)) && Number(raw) > nowMs;
      if (active && constantTimeEqual(token, config.staticMcpBearerSecret)) {
        return "operator:static_bearer";
      }
    }
    return null;
  };

  /** Device presentation from headers / WS subprotocols. Mixing bearer and
   *  Ed25519 presentations is rejected. */
  const devicePresentation = (
    request: Request,
  ):
    | { kind: "bearer"; credential: string }
    | { kind: "ed25519"; challenge_id: string; signature_b64u: string }
    | { kind: "none" }
    | { kind: "invalid" } => {
    const scheme = request.headers.get("x-herdr-auth-scheme")?.trim() ?? null;
    const challenge = request.headers.get("x-herdr-auth-challenge")?.trim() ?? null;
    const signature = request.headers.get("x-herdr-auth-signature")?.trim() ?? null;
    const protocols = (request.headers.get("sec-websocket-protocol") ?? "")
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    const wsBearer = protocols.filter((p) => p.startsWith("herdr-auth."));
    const wsSig = protocols.filter((p) => p.startsWith("herdr-sig.v1."));
    const hasEdHeaders = scheme !== null || challenge !== null || signature !== null;
    const token = bearerToken(request);
    const hasBearer = token !== null || wsBearer.length > 0;
    const hasEd = hasEdHeaders || wsSig.length > 0;
    if (hasBearer && hasEd) return { kind: "invalid" };
    if (hasEd) {
      if (hasEdHeaders && wsSig.length > 0) return { kind: "invalid" };
      if (hasEdHeaders) {
        if (
          scheme !== "ed25519-v1" ||
          !challenge ||
          !/^chl_[0-9a-f]{32}$/.test(challenge) ||
          !signature ||
          !/^[A-Za-z0-9_-]{86}$/.test(signature)
        ) {
          return { kind: "invalid" };
        }
        return { kind: "ed25519", challenge_id: challenge, signature_b64u: signature };
      }
      if (wsSig.length !== 1) return { kind: "invalid" };
      const rest = (wsSig[0] as string).slice("herdr-sig.v1.".length);
      const dot = rest.indexOf(".");
      if (dot <= 0) return { kind: "invalid" };
      const challengeId = rest.slice(0, dot);
      const sig = rest.slice(dot + 1);
      if (!/^chl_[0-9a-f]{32}$/.test(challengeId) || !/^[A-Za-z0-9_-]{86}$/.test(sig)) {
        return { kind: "invalid" };
      }
      return { kind: "ed25519", challenge_id: challengeId, signature_b64u: sig };
    }
    if (token !== null) return { kind: "bearer", credential: token };
    if (wsBearer.length === 1) {
      const hex = (wsBearer[0] as string).slice("herdr-auth.".length);
      if (!hex || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return { kind: "invalid" };
      const bytes = new Uint8Array(hex.length / 2);
      for (let i = 0; i < bytes.length; i++) {
        bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
      }
      try {
        return { kind: "bearer", credential: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
      } catch {
        return { kind: "invalid" };
      }
    }
    if (wsBearer.length > 1) return { kind: "invalid" };
    return { kind: "none" };
  };

  /** Authenticate an enrolled device for a workstation id, honoring
   *  DEVICE_AUTH_MODE and the legacy LINK_SHARED_SECRET fallback (only for
   *  the configured default workstation while it has no credential). */
  const authenticateDevice = async (
    request: Request,
    workstationId: string,
    opts: { purpose: DeviceAuthPurpose; bodySha256?: string; allowLegacy?: boolean },
  ): Promise<
    | { ok: true; device: DeviceRecord; via: "device" | "legacy" }
    | { ok: false; code: string; status: number }
  > => {
    const modeRes = resolveDeviceAuthMode(config);
    if (!modeRes.ok) return { ok: false, code: modeRes.code, status: 503 };
    const presentation = devicePresentation(request);
    if (presentation.kind === "invalid" || presentation.kind === "none") {
      return { ok: false, code: "link_auth_failed", status: 401 };
    }
    if (modeRes.mode === "off" && presentation.kind === "ed25519") {
      return { ok: false, code: "ed25519_auth_disabled", status: 503 };
    }
    if (modeRes.mode === "enforce" && presentation.kind === "bearer") {
      return { ok: false, code: "bearer_auth_disabled", status: 403 };
    }
    const url = new URL(request.url);
    const result = await deps.devices.authenticate({
      workstation_id: workstationId,
      ...(presentation.kind === "bearer"
        ? { credential: presentation.credential }
        : { challenge_id: presentation.challenge_id, signature_b64u: presentation.signature_b64u }),
      host: url.hostname.toLowerCase(),
      method: request.method,
      path: `${url.pathname}${url.search}`,
      purpose: opts.purpose,
      body_sha256: opts.bodySha256 ?? EMPTY_BODY_SHA256,
      now_ms: now(),
    });
    if (result.ok) return { ok: true, device: result.device, via: "device" };
    // Legacy fallback: shared secret, default workstation only, and only
    // while no per-device credential exists for it. Never in enforce mode,
    // never after an Ed25519 presentation (challenges are single-use).
    if (
      opts.allowLegacy !== false &&
      presentation.kind === "bearer" &&
      modeRes.mode !== "enforce" &&
      (result.code === "device_not_found" || result.code === "device_credential_missing") &&
      config.defaultWorkstationId &&
      workstationId === config.defaultWorkstationId &&
      config.linkSharedSecret &&
      constantTimeEqual(presentation.credential, config.linkSharedSecret)
    ) {
      const { device } = await deps.devices.ensureLegacy(workstationId, now());
      if (device.authorization === "active") return { ok: true, device, via: "legacy" };
    }
    return { ok: false, code: result.code, status: 401 };
  };

  /** Fleet-admin = operator bearer, or any active enrolled device presenting
   *  x-herdr-workstation + its credential. No hierarchy; OAuth connectors
   *  never qualify. */
  const authenticateFleetAdmin = async (
    request: Request,
    bodySha256?: string,
  ): Promise<string | null> => {
    const operator = operatorPrincipal(request, now());
    if (operator) return operator;
    const workstationId = request.headers.get("x-herdr-workstation")?.trim() ?? "";
    if (!isWorkstationId(workstationId)) return null;
    const auth = await authenticateDevice(request, workstationId, {
      purpose: "authenticate",
      bodySha256,
    });
    return auth.ok ? `device:${auth.device.device_id}` : null;
  };

  const resolveClient = async (clientId: string): Promise<ClientRecord | null> => {
    const existing = await deps.oauth.getClient(clientId);
    if (existing) return existing.status === "revoked" ? null : existing;
    if (isChatgptClientId(clientId)) {
      return {
        client_secret_hash: "",
        redirect_uris: [],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        scope: OAUTH_SCOPE,
        client_name: "ChatGPT CIMD",
        issued_at: Math.floor(now() / 1000),
      };
    }
    if (!clientId.startsWith("https://")) return null;
    return resolveCimdClient(clientId);
  };

  const resolveCimdClient = async (clientId: string): Promise<ClientRecord | null> => {
    if (!isSafeCimdClientId(clientId)) return null;
    let response: Response;
    try {
      response = await fetchFn(clientId, {
        method: "GET",
        headers: { accept: "application/json, application/*+json" },
        redirect: "manual", // 3xx stays visible and fails the 200 gate
      });
    } catch {
      return null;
    }
    if (response.status !== 200) return null;
    const ctype = (response.headers.get("content-type") ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
    if (!(ctype === "application/json" || (ctype.startsWith("application/") && ctype.endsWith("+json")))) {
      return null;
    }
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > 64 * 1024) return null;
    const text = await response.text().catch(() => "");
    if (enc.encode(text).byteLength > 64 * 1024) return null;
    let metadata: Record<string, unknown>;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!isRecord(parsed)) return null;
      metadata = parsed;
    } catch {
      return null;
    }
    if (metadata.client_id !== clientId) return null;
    if (metadata.client_secret !== undefined || metadata.client_secret_expires_at !== undefined) {
      return null;
    }
    if (metadata.token_endpoint_auth_method !== "none") return null;
    const redirects = metadata.redirect_uris;
    if (!Array.isArray(redirects) || redirects.length === 0 || redirects.length > 32) return null;
    const redirectUris: string[] = [];
    for (const uri of redirects) {
      if (typeof uri !== "string" || !uri || uri.length > 4096) return null;
      redirectUris.push(uri);
    }
    const grantsRaw = metadata.grant_types;
    const grantTypes = Array.isArray(grantsRaw)
      ? grantsRaw.filter((g): g is string => g === "authorization_code" || g === "refresh_token")
      : ["authorization_code", "refresh_token"];
    if (!grantTypes.includes("authorization_code")) return null;
    return {
      client_secret_hash: "",
      redirect_uris: redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: grantTypes,
      scope: OAUTH_SCOPE,
      ...(typeof metadata.client_name === "string" && metadata.client_name.length <= 4096
        ? { client_name: metadata.client_name }
        : {}),
      issued_at: Math.floor(now() / 1000),
    };
  };

  /** ChatGPT private_key_jwt: RS256 assertion verified against
   *  {client origin}/oauth/jwks.json (kid-selected, ≤64KiB, ≤16 keys). */
  const verifyPrivateKeyJwt = async (
    assertion: string,
    clientId: string,
    issuer: string,
    extraAudiences: string[],
  ): Promise<boolean> => {
    const parts = assertion.split(".");
    if (parts.length !== 3) return false;
    let header: Record<string, unknown>;
    let payload: Record<string, unknown>;
    try {
      header = JSON.parse(dec.decode(base64urlDecode(parts[0] as string))) as Record<string, unknown>;
      payload = JSON.parse(dec.decode(base64urlDecode(parts[1] as string))) as Record<string, unknown>;
    } catch {
      return false;
    }
    if (header.alg !== "RS256") return false;
    let origin: string;
    try {
      const u = new URL(clientId);
      if (u.protocol !== "https:") return false;
      const host = u.hostname.toLowerCase();
      if (host !== "chatgpt.com" && host !== "www.chatgpt.com") return false;
      origin = u.origin;
    } catch {
      return false;
    }
    let jwksResponse: Response;
    try {
      jwksResponse = await fetchFn(new URL("/oauth/jwks.json", origin).href);
    } catch {
      return false;
    }
    if (!jwksResponse.ok) return false;
    const body = await jwksResponse.arrayBuffer().catch(() => null);
    if (!body || body.byteLength > 65536) return false;
    let keys: unknown[];
    try {
      const parsed = JSON.parse(dec.decode(new Uint8Array(body))) as { keys?: unknown[] };
      if (!Array.isArray(parsed.keys) || parsed.keys.length === 0 || parsed.keys.length > 16) {
        return false;
      }
      keys = parsed.keys;
    } catch {
      return false;
    }
    const eligible = keys.filter((k): k is Record<string, unknown> => {
      if (!isRecord(k) || k.kty !== "RSA") return false;
      return k.alg === undefined || k.alg === "RS256";
    });
    const kid = typeof header.kid === "string" && header.kid ? header.kid : undefined;
    const jwk = kid ? eligible.find((k) => k.kid === kid) : eligible[0];
    if (!jwk) return false;
    let publicKey: CryptoKey;
    try {
      publicKey = await crypto.subtle.importKey(
        "jwk",
        jwk as JsonWebKey,
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      );
    } catch {
      return false;
    }
    let signature: Uint8Array;
    try {
      signature = base64urlDecode(parts[2] as string);
    } catch {
      return false;
    }
    const valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      publicKey,
      new Uint8Array(signature),
      enc.encode(`${parts[0]}.${parts[1]}`),
    );
    if (!valid) return false;
    if (payload.iss !== clientId) return false;
    const accepted = new Set([`${issuer}/oauth/token`, issuer, ...extraAudiences]);
    const audOk = Array.isArray(payload.aud)
      ? payload.aud.some((v) => typeof v === "string" && accepted.has(v))
      : typeof payload.aud === "string" && accepted.has(payload.aud);
    if (!audOk) return false;
    if (payload.sub !== undefined && payload.sub !== null && payload.sub !== clientId) return false;
    const nowSec = Math.floor(now() / 1000);
    if (payload.exp !== undefined && payload.exp !== null) {
      if (typeof payload.exp !== "number" || payload.exp <= nowSec) return false;
    }
    if (payload.nbf !== undefined && payload.nbf !== null) {
      if (typeof payload.nbf !== "number" || payload.nbf > nowSec) return false;
    }
    return true;
  };

  interface ClientCreds {
    clientId: string;
    secret: string;
    method: "basic" | "post" | "assertion" | "none";
    assertion: string;
    assertionType: string;
    hasBasic: boolean;
  }

  const extractClientCreds = (
    request: Request,
    body: Record<string, unknown>,
  ): { ok: true; creds: ClientCreds } | { ok: false; error: string; description: string; hasBasic: boolean } => {
    const bodyClientId = firstString(body.client_id);
    const bodySecret = firstString(body.client_secret);
    const assertion = firstString(body.client_assertion);
    const assertionType = firstString(body.client_assertion_type);
    const rawAuth = (request.headers.get("authorization") ?? "").trim();
    const hasBasic = /^basic(?:$|\s)/i.test(rawAuth);
    if (hasBasic) {
      const match = /^basic\s+([A-Za-z0-9+/=]+)$/i.exec(rawAuth);
      if (!match) {
        return { ok: false, error: "invalid_client", description: "malformed HTTP Basic authorization header", hasBasic };
      }
      let decoded: string;
      try {
        decoded = atob(match[1] as string);
      } catch {
        return { ok: false, error: "invalid_client", description: "malformed HTTP Basic authorization header", hasBasic };
      }
      const colon = decoded.indexOf(":");
      if (colon < 0) {
        return { ok: false, error: "invalid_client", description: "malformed HTTP Basic credentials", hasBasic };
      }
      const decodePart = (s: string): string | null => {
        try {
          return decodeURIComponent(s.replace(/\+/g, "%20"));
        } catch {
          return null;
        }
      };
      const basicClientId = decodePart(decoded.slice(0, colon));
      const basicSecret = decodePart(decoded.slice(colon + 1));
      if (!basicClientId || basicSecret === null) {
        return { ok: false, error: "invalid_client", description: "invalid HTTP Basic client credentials", hasBasic };
      }
      if (bodySecret !== "" || assertion !== "") {
        return { ok: false, error: "invalid_request", description: "multiple client authentication methods are not allowed", hasBasic };
      }
      if (bodyClientId !== "" && bodyClientId !== basicClientId) {
        return { ok: false, error: "invalid_request", description: "conflicting client_id between HTTP Basic and request body", hasBasic };
      }
      return {
        ok: true,
        creds: { clientId: basicClientId, secret: basicSecret, method: "basic", assertion: "", assertionType: "", hasBasic },
      };
    }
    if (assertion !== "" && bodySecret !== "") {
      return { ok: false, error: "invalid_request", description: "multiple client authentication methods are not allowed", hasBasic };
    }
    return {
      ok: true,
      creds: {
        clientId: bodyClientId,
        secret: bodySecret,
        method: assertion !== "" ? "assertion" : bodySecret !== "" ? "post" : "none",
        assertion,
        assertionType,
        hasBasic,
      },
    };
  };

  const authenticateClient = async (
    client: ClientRecord,
    creds: ClientCreds,
    issuer: string,
    extraAudiences: string[],
  ): Promise<{ ok: true } | { ok: false; description: string }> => {
    if (creds.method === "assertion") {
      if (
        creds.assertionType &&
        creds.assertionType !== "urn:ietf:params:oauth:client-assertion-type:jwt-bearer"
      ) {
        return { ok: false, description: "unsupported client_assertion_type" };
      }
      if (!isChatgptClientId(creds.clientId)) {
        return { ok: false, description: "client_assertion requires CIMD client_id" };
      }
      const ok = await verifyPrivateKeyJwt(creds.assertion, creds.clientId, issuer, extraAudiences);
      return ok ? { ok: true } : { ok: false, description: "client_assertion verification failed" };
    }
    if (client.token_endpoint_auth_method === "none") {
      if (creds.method !== "none") {
        return {
          ok: false,
          description: "public client registered with auth_method 'none' must not present a client_secret",
        };
      }
      return { ok: true };
    }
    if (client.token_endpoint_auth_method === "client_secret_basic" && creds.method !== "basic") {
      return { ok: false, description: "client requires HTTP Basic authentication (client_secret_basic)" };
    }
    if (client.token_endpoint_auth_method === "client_secret_post" && creds.method !== "post") {
      return { ok: false, description: "client requires form/body secret authentication (client_secret_post)" };
    }
    if (!creds.secret || !client.client_secret_hash) {
      return { ok: false, description: "client authentication failed" };
    }
    const hash = await sha256Hex(creds.secret);
    return constantTimeEqual(client.client_secret_hash, hash)
      ? { ok: true }
      : { ok: false, description: "client authentication failed" };
  };

  const oauthError = (error: string, description: string, status = 400): Response =>
    json({ error, error_description: description }, status, { pragma: "no-cache" });

  const approvalPage = (input: {
    issuer: string;
    requestId: string;
    code: string;
    resumeToken: string;
    expiresAtMs: number;
    clientName?: string;
    redirectUri: string;
  }): Response => {
    const command = `papilot connector approve ${input.requestId}`;
    const host = (() => {
      try {
        return new URL(input.redirectUri).hostname;
      } catch {
        return "";
      }
    })();
    const label = `${input.clientName ?? "this app"}${host ? ` · ${host}` : ""}`;
    const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Papilot connector approval</title>
<style>body{font-family:ui-sans-serif,system-ui,sans-serif;margin:40px auto;max-width:640px;padding:0 16px;line-height:1.55}code{font-family:ui-monospace,monospace;overflow-wrap:anywhere}.code{font-size:28px;letter-spacing:.15em;font-weight:700}.card{border:1px solid #8884;border-radius:12px;padding:16px;margin:12px 0}</style></head>
<body><h1>Approve connector access?</h1>
<p><strong>${escapeHtml(label)}</strong> is asking to connect to your Papilot workstation over MCP (scope: mcp).</p>
<div class="card"><p>1. On your enrolled computer, open Papilot Settings → MCP. This request is waiting there under “Approve a connector”.</p>
<p>2. Enter this approval code there and choose Approve:</p><p class="code">${escapeHtml(input.code)}</p>
<p>Or run <code>${escapeHtml(command)}</code> in a terminal and enter the code when prompted.</p></div>
<p id="status">Waiting for approval… this request expires at ${escapeHtml(new Date(input.expiresAtMs).toISOString())}.</p>
<p><a id="continue" href="#" hidden>Continue</a></p>
<script>
const endpoint=${JSON.stringify(`${input.issuer}/oauth/authorize/poll`)};
const requestId=${JSON.stringify(input.requestId)};
const resumeToken=${JSON.stringify(input.resumeToken)};
async function poll(){
  try{
    const u=new URL(endpoint);u.searchParams.set('request_id',requestId);u.searchParams.set('resume_token',resumeToken);
    const r=await fetch(u.toString(),{cache:'no-store'});const p=await r.json();
    if(p.status==='approved'&&p.redirect){const a=document.getElementById('continue');a.href=p.redirect;a.hidden=false;document.getElementById('status').textContent='Approved. Returning…';window.location.assign(p.redirect);return}
    if(p.status==='pending'){setTimeout(poll,1500);return}
    document.getElementById('status').textContent='Approval failed, expired, or was locked. Restart the connection.';
  }catch{setTimeout(poll,2500)}
}poll();
</script></body></html>`;
    return new Response(html, {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy":
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
        "x-frame-options": "DENY",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      },
    });
  };

  const pendingPage = (requestId: string, expiresAtMs: number): Response => {
    const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Approval already pending</title></head>
<body><h1>Approval already pending</h1>
<p>The same authorization request is already waiting for approval. Use the original approval page if it is still open; if it was closed, run <code>papilot connector cancel ${escapeHtml(requestId)}</code> on the enrolled computer, then restart the connector authorization.</p>
<p>Request ID: <code>${escapeHtml(requestId)}</code><br>Expires: ${escapeHtml(new Date(expiresAtMs).toISOString())}</p>
</body></html>`;
    return new Response(html, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });
  };

  const fetchHandler = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const path = url.pathname;
    const nowMs = now();
    const issuer = issuerOf(config);
    const modeRes = resolveDeviceAuthMode(config);

    if (request.method === "GET" && path === "/health") {
      return json({
        ok: true,
        service: config.edgeProject ?? "papilot-edge",
        version: config.edgeVersion ?? "0.1.0",
        env: config.edgeEnv ?? "dev",
        oauth_configured: issuer !== null,
        device_auth_mode: modeRes.ok ? modeRes.mode : "invalid",
      });
    }
    if (request.method === "GET" && path === "/info") {
      return json({
        ok: true,
        service: config.edgeProject ?? "papilot-edge",
        version: config.edgeVersion ?? "0.1.0",
        issuer,
        resource: issuer ? `${issuer}/mcp` : null,
        routes: [
          "/health", "/info", "/status/:workstationId", "/ws/:workstationId", "/mcp",
          "/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource",
          "/oauth/register", "/oauth/authorize", "/oauth/authorize/poll", "/oauth/token",
          "/oauth/revoke", "/connectors", "/connectors/approve", "/connectors/inspect",
          "/connectors/cancel", "/connectors/revoke", "/connectors/clients",
          "/auth/challenge", "/devices", "/devices/pairings", "/devices/pairings/consume",
          "/devices/revoke", "/devices/revoke-self", "/devices/rename-self", "/devices/self-claim",
        ],
      });
    }
    const statusMatch = /^\/status\/([^/]+)$/.exec(path);
    if (request.method === "GET" && statusMatch) {
      const workstationId = decodeURIComponent(statusMatch[1] as string);
      const status = await deps.links.status(workstationId);
      const device = await deps.devices.getByWorkstation(workstationId);
      return json({
        ok: true,
        workstation_id: workstationId,
        online: status.online,
        last_seen_at_ms: status.last_seen_at_ms,
        tools: status.tools.map((t) => t.name),
        device: device
          ? {
              device_id: device.device_id,
              name: device.name,
              authorization: device.authorization,
              scheduling: device.scheduling,
            }
          : null,
      });
    }

    // ---- OAuth discovery (issuer is configuration, never derived from Host)
    if (METADATA_PATHS.has(path) || PROTECTED_RESOURCE_PATHS.has(path) || path === "/.well-known/mcp.json") {
      if (!issuer) return json({ ok: false, code: "oauth_not_configured" }, 503);
      if (path === "/.well-known/mcp.json") {
        return json({ serverUrl: `${issuer}/mcp`, name: "papilot", version: config.edgeVersion ?? "0.1.0" });
      }
      if (METADATA_PATHS.has(path)) {
        return json({
          issuer,
          authorization_endpoint: `${issuer}/oauth/authorize`,
          token_endpoint: `${issuer}/oauth/token`,
          revocation_endpoint: `${issuer}/oauth/revoke`,
          registration_endpoint: `${issuer}/oauth/register`,
          scopes_supported: [OAUTH_SCOPE],
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          token_endpoint_auth_methods_supported: [
            "none", "private_key_jwt", "client_secret_post", "client_secret_basic",
          ],
          revocation_endpoint_auth_methods_supported: [
            "none", "private_key_jwt", "client_secret_post", "client_secret_basic",
          ],
          code_challenge_methods_supported: ["S256"],
          authorization_response_iss_parameter_supported: true,
          client_id_metadata_document_supported: true,
          protected_resources: [`${issuer}/mcp`],
        });
      }
      const kind = PROTECTED_RESOURCE_PATHS.get(path);
      return json({
        resource: kind === "resource" ? `${issuer}/mcp` : issuer,
        authorization_servers: [issuer],
        scopes_supported: [OAUTH_SCOPE],
        bearer_methods_supported: ["header"],
        resource_name: "papilot",
      });
    }

    // ---- DCR: registration only; approval still happens per authorization.
    if (request.method === "POST" && REGISTER_PATHS.has(path)) {
      if (!issuer) return oauthError("server_error", "oauth not configured", 503);
      const body = await readBody(request);
      if (!body.ok) return oauthError("invalid_request", body.code, body.status);
      const rawRedirects = body.value.redirect_uris;
      const redirectUris = Array.isArray(rawRedirects)
        ? rawRedirects.filter((u): u is string => typeof u === "string" && u.length > 0 && u.length <= 4096)
        : [];
      if (redirectUris.length === 0 || redirectUris.length > 32) {
        return oauthError("invalid_client_metadata", "redirect_uris must contain 1-32 URIs");
      }
      for (const uri of redirectUris) {
        if (!validateRedirectUri(uri)) {
          return oauthError(
            "invalid_client_metadata",
            "redirect_uris must be exact HTTPS URLs (or loopback HTTP) with no fragments, credentials, or wildcards",
          );
        }
      }
      const rawAuthMethod = body.value.token_endpoint_auth_method;
      if (
        rawAuthMethod !== undefined &&
        rawAuthMethod !== "none" &&
        rawAuthMethod !== "client_secret_post" &&
        rawAuthMethod !== "client_secret_basic"
      ) {
        return oauthError(
          "invalid_client_metadata",
          "token_endpoint_auth_method must be none, client_secret_post, or client_secret_basic",
        );
      }
      const authMethod: ClientAuthMethod =
        rawAuthMethod === "client_secret_post"
          ? "client_secret_post"
          : rawAuthMethod === "client_secret_basic"
            ? "client_secret_basic"
            : "none";
      const scopeRaw = firstString(body.value.scope);
      if (scopeRaw && scopeRaw !== OAUTH_SCOPE) {
        return oauthError("invalid_client_metadata", `unsupported scope '${scopeRaw}'`);
      }
      const grantTypes = (
        Array.isArray(body.value.grant_types)
          ? body.value.grant_types.filter((g): g is string => typeof g === "string")
          : ["authorization_code", "refresh_token"]
      ).filter((g) => g === "authorization_code" || g === "refresh_token");
      const clientName =
        typeof body.value.client_name === "string" && body.value.client_name.length <= 4096
          ? body.value.client_name
          : undefined;
      const clientId = `dcr-${randomHex(8)}`;
      const clientSecret = randomToken();
      const nowSec = Math.floor(nowMs / 1000);
      const persisted = await deps.oauth.registerClient(
        clientId,
        {
          client_secret_hash: await sha256Hex(clientSecret),
          redirect_uris: redirectUris,
          token_endpoint_auth_method: authMethod,
          grant_types: grantTypes,
          scope: OAUTH_SCOPE,
          ...(clientName !== undefined ? { client_name: clientName } : {}),
          issued_at: nowSec,
          client_kind: "dcr",
          status: "active",
        },
        nowMs,
      );
      if (!persisted.ok) {
        return oauthError("temporarily_unavailable", "dynamic client registration capacity reached", 429);
      }
      return json(
        {
          client_id: clientId,
          client_secret: clientSecret,
          ...(clientName !== undefined ? { client_name: clientName } : {}),
          redirect_uris: redirectUris,
          grant_types: grantTypes,
          token_endpoint_auth_method: authMethod,
          scope: OAUTH_SCOPE,
          client_id_issued_at: nowSec,
          client_secret_expires_at: 0,
        },
        201,
      );
    }

    // ---- Authorize: every fresh authorization needs fleet approval.
    if (request.method === "GET" && path === "/oauth/authorize") {
      if (!issuer) return json({ ok: false, code: "oauth_not_configured" }, 503);
      if (!config.linkSharedSecret) {
        return json({ ok: false, code: "connector_approval_not_configured" }, 503);
      }
      const q = url.searchParams;
      const clientId = q.get("client_id") ?? "";
      const redirectUri = q.get("redirect_uri") ?? "";
      const state = q.get("state") ?? "";
      const responseType = q.get("response_type") || "code";
      const codeChallenge = q.get("code_challenge") ?? "";
      const codeChallengeMethod = q.get("code_challenge_method") || "S256";
      const scopeParam = q.get("scope") ?? "";
      const resourceParam = (q.get("resource") ?? "").replace(/\/+$/, "");
      const client = clientId ? await resolveClient(clientId) : null;
      if (!client) return oauthError("invalid_request", "unknown client_id");
      const redirectAllowed =
        client.redirect_uris.includes(redirectUri) ||
        (client.redirect_uris.length === 0 &&
          isChatgptClientId(clientId) &&
          isChatgptRedirectUri(redirectUri));
      if (!redirectUri || !redirectAllowed) {
        return oauthError("invalid_request", "redirect_uri is not registered for this client");
      }
      const redirectError = (error: string, description: string): Response => {
        const params = new URLSearchParams({ error, error_description: description, iss: issuer });
        if (state) params.set("state", state);
        const sep = redirectUri.includes("?") ? "&" : "?";
        return new Response(null, { status: 302, headers: { location: `${redirectUri}${sep}${params}` } });
      };
      if (!client.grant_types.includes("authorization_code")) {
        return redirectError("unauthorized_client", "client does not support authorization_code");
      }
      if (responseType !== "code") {
        return redirectError("unsupported_response_type", "only response_type=code is supported");
      }
      if (!codeChallenge) return redirectError("invalid_request", "PKCE code_challenge is required (S256)");
      if (codeChallengeMethod !== "S256") {
        return redirectError("invalid_request", "only code_challenge_method=S256 is supported");
      }
      if (scopeParam && scopeParam !== OAUTH_SCOPE) {
        return redirectError("invalid_scope", `unsupported scope '${scopeParam}'`);
      }
      if (resourceParam && resourceParam !== issuer && resourceParam !== `${issuer}/mcp`) {
        return redirectError("invalid_target", "unsupported resource");
      }
      const grant = await deps.oauth.getGrant(clientId);
      if (grant?.status === "revoked") {
        return redirectError("access_denied", "client grant is revoked");
      }
      const requestId = randomToken();
      const connectorId = `conn_${randomToken().slice(0, 22)}`;
      const authSource = isChatgptClientId(clientId)
        ? "chatgpt_cimd"
        : clientId.startsWith("dcr-")
          ? "dcr"
          : client.client_kind === "managed"
            ? "managed"
            : "cimd";
      const approvalCode = randomSixDigitCode();
      const resumeToken = randomToken();
      const expiresAtMs = nowMs + APPROVAL_TTL_MS;
      const persisted = await deps.oauth.putApproval(
        requestId,
        {
          client_id: clientId,
          connector_id: connectorId,
          auth_source: authSource,
          ...(client.client_name ? { client_name: client.client_name } : {}),
          redirect_uri: redirectUri,
          code_challenge: codeChallenge,
          resource: `${issuer}/mcp`,
          scope: OAUTH_SCOPE,
          state,
          approval_code_hash: await hashApprovalCode(config.linkSharedSecret, requestId, approvalCode),
          resume_hash: await hashOpaqueToken(`${requestId}:${resumeToken}`),
          created_at_ms: nowMs,
          expires_at_ms: expiresAtMs,
          attempts: 0,
          status: "pending",
        },
        nowMs,
      );
      if (!persisted.ok) {
        if (persisted.code === "duplicate_pending" && persisted.existing_request_id) {
          return pendingPage(persisted.existing_request_id, persisted.expires_at_ms ?? expiresAtMs);
        }
        return oauthError(
          "temporarily_unavailable",
          "Connector approval capacity reached; retry after existing requests expire or are handled",
          429,
        );
      }
      return approvalPage({
        issuer,
        requestId,
        code: approvalCode,
        resumeToken,
        expiresAtMs,
        clientName: client.client_name,
        redirectUri,
      });
    }

    if (request.method === "GET" && path === "/oauth/authorize/poll") {
      if (!issuer) return json({ status: "error", code: "oauth_not_configured" }, 503);
      const requestId = url.searchParams.get("request_id") ?? "";
      const resumeToken = url.searchParams.get("resume_token") ?? "";
      if (!requestId || !resumeToken) {
        return json({ status: "error", message: "invalid approval resume request" }, 400);
      }
      const result = await deps.oauth.pollApproval(
        requestId,
        await hashOpaqueToken(`${requestId}:${resumeToken}`),
        nowMs,
      );
      if (!result.ok) {
        if (result.code === "pending") return json({ status: "pending" }, 202);
        const status =
          result.code === "invalid_resume" ? 403 : result.code === "locked" ? 423 : 410;
        return json(
          { status: "error", code: result.code, message: "approval failed, expired, or was already consumed" },
          status,
        );
      }
      const record = result.record;
      const connector = await deps.oauth.getConnector(record.connector_id);
      if (!connector || connector.status !== "active" || connector.client_id !== record.client_id) {
        return json({ status: "error", code: "connector_unavailable" }, 500);
      }
      const code = randomToken();
      await deps.oauth.putCode(await hashOpaqueToken(code), {
        client_id: record.client_id,
        connector_id: connector.connector_id,
        grant_generation: connector.grant_generation,
        redirect_uri: record.redirect_uri,
        code_challenge: record.code_challenge,
        resource: record.resource,
        expires_at: nowMs + CODE_TTL_MS,
      });
      const params = new URLSearchParams({ code, iss: issuer });
      if (record.state) params.set("state", record.state);
      const sep = record.redirect_uri.includes("?") ? "&" : "?";
      return json({ status: "approved", redirect: `${record.redirect_uri}${sep}${params}` });
    }

    // ---- Token + revoke
    if (request.method === "POST" && (path === "/oauth/token" || path === "/oauth/revoke")) {
      if (!issuer) return oauthError("server_error", "oauth not configured", 503);
      const body = await readBody(request);
      if (!body.ok) return oauthError("invalid_request", body.code, body.status);
      const extracted = extractClientCreds(request, body.value);
      if (!extracted.ok) {
        return oauthError(
          extracted.error,
          extracted.description,
          extracted.error === "invalid_client" && extracted.hasBasic ? 401 : 400,
        );
      }
      const creds = extracted.creds;
      const client = creds.clientId ? await resolveClient(creds.clientId) : null;
      if (!creds.clientId || !client) {
        return oauthError("invalid_client", "unknown client_id", creds.hasBasic ? 401 : 400);
      }
      const authVerdict = await authenticateClient(
        client,
        creds,
        issuer,
        path === "/oauth/revoke" ? [`${issuer}/oauth/revoke`] : [],
      );
      if (!authVerdict.ok) {
        return oauthError("invalid_client", authVerdict.description, creds.hasBasic ? 401 : 400);
      }
      if (path === "/oauth/revoke") {
        const token = firstString(body.value.token);
        if (!token) return oauthError("invalid_request", "token is required");
        const revoked = await deps.oauth.revokeToken(token, creds.clientId, `oauth:revocation:${creds.clientId}`, nowMs);
        if (revoked.ok) await notifyConnectorRevoked(deps, revoked.connector_id);
        return json({});
      }
      const grantType = firstString(body.value.grant_type);
      const scopeParam = firstString(body.value.scope);
      if (scopeParam && scopeParam !== OAUTH_SCOPE) {
        return oauthError("invalid_scope", `unsupported scope '${scopeParam}'`);
      }
      const resourceParam = firstString(body.value.resource).replace(/\/+$/, "");
      if (resourceParam && resourceParam !== issuer && resourceParam !== `${issuer}/mcp`) {
        return oauthError("invalid_target", `resource must be ${issuer} or ${issuer}/mcp`);
      }
      const resource = `${issuer}/mcp`;
      if (grantType === "authorization_code") {
        if (!client.grant_types.includes("authorization_code")) {
          return oauthError("unauthorized_client", "client does not support authorization_code");
        }
        const code = firstString(body.value.code);
        const redirectUri = firstString(body.value.redirect_uri);
        const codeVerifier = firstString(body.value.code_verifier);
        if (!code) return oauthError("invalid_grant", "code is required");
        const consumed = await deps.oauth.consumeCode(await hashOpaqueToken(code), nowMs);
        if (!consumed.ok) {
          return oauthError(
            "invalid_grant",
            consumed.code === "expired"
              ? "authorization code expired"
              : "unknown or already-used authorization code",
          );
        }
        const entry = consumed.record;
        if (!constantTimeEqual(entry.client_id, creds.clientId)) {
          return oauthError("invalid_grant", "code was issued to a different client");
        }
        if (!constantTimeEqual(entry.redirect_uri, redirectUri)) {
          return oauthError("invalid_grant", "redirect_uri mismatch");
        }
        if (entry.resource !== resource) return oauthError("invalid_target", "resource mismatch");
        if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(codeVerifier)) {
          return oauthError("invalid_grant", "PKCE verification failed");
        }
        const digest = await crypto.subtle.digest("SHA-256", enc.encode(codeVerifier));
        if (!constantTimeEqual(base64urlEncode(new Uint8Array(digest)), entry.code_challenge)) {
          return oauthError("invalid_grant", "PKCE verification failed");
        }
        const pair = await deps.oauth.issueTokens({
          client_id: creds.clientId,
          connector_id: entry.connector_id,
          grant_generation: entry.grant_generation,
          resource,
          now_ms: nowMs,
        });
        if (!pair) return oauthError("invalid_grant", "grant revoked or token issuance failed");
        return json(pair, 200, { pragma: "no-cache" });
      }
      if (grantType === "refresh_token") {
        if (!client.grant_types.includes("refresh_token")) {
          return oauthError("unauthorized_client", "client does not support refresh_token");
        }
        const refreshToken = firstString(body.value.refresh_token);
        if (!refreshToken) return oauthError("invalid_grant", "refresh_token is required");
        const pair = await deps.oauth.exchangeRefresh({
          hash: await hashOpaqueToken(refreshToken),
          client_id: creds.clientId,
          resource,
          now_ms: nowMs,
        });
        if (!pair) return oauthError("invalid_grant", "unknown, expired or already-used refresh_token");
        return json(pair, 200, { pragma: "no-cache" });
      }
      return oauthError("unsupported_grant_type", `unsupported grant_type '${grantType}'`);
    }

    // ---- Connector administration (fleet-admin only)
    if (path === "/connectors" || path.startsWith("/connectors/")) {
      const rawBody = request.method === "POST" ? await readBody(request, 16 * 1024) : null;
      if (rawBody && !rawBody.ok) return json({ ok: false, code: rawBody.code }, rawBody.status);
      const bodySha = rawBody ? await sha256Hex(rawBody.raw) : EMPTY_BODY_SHA256;
      const fleetAdmin = await authenticateFleetAdmin(request, bodySha);
      if (!fleetAdmin) return json({ ok: false, code: "fleet_admin_required" }, 401);
      const body = rawBody?.value ?? {};

      if (request.method === "GET" && path === "/connectors") {
        return json(await deps.oauth.inventory(nowMs));
      }
      if (request.method === "POST" && path === "/connectors/inspect") {
        const target =
          firstString(body.target_id) || firstString(body.connector_id) || firstString(body.request_id);
        if (!target || target.length > 256) {
          return json({ ok: false, code: "invalid_connector_approval" }, 400);
        }
        const found = await deps.oauth.inspect(target.trim(), nowMs);
        return found ? json(found) : json({ ok: false, code: "connector_not_found" }, 404);
      }
      if (request.method === "POST" && path === "/connectors/approve") {
        const requestId = firstString(body.request_id).trim();
        const code = firstString(body.code).trim();
        if (!requestId || requestId.length > 256 || !/^\d{6}$/.test(code)) {
          return json({ ok: false, code: "invalid_connector_approval" }, 400);
        }
        if (!config.linkSharedSecret) {
          return json({ ok: false, code: "connector_approval_not_configured" }, 503);
        }
        const result = await deps.oauth.approveApproval(
          requestId,
          await hashApprovalCode(config.linkSharedSecret, requestId, code),
          fleetAdmin,
          nowMs,
        );
        if (!result.ok) {
          const status = result.code === "invalid_code" ? 403 : result.code === "locked" ? 423 : 404;
          return json({ ok: false, code: result.code }, status);
        }
        return json({
          ok: true,
          action: "connector_approve",
          client_id: result.record.client_id,
          connector_id: result.record.connector_id,
          approved_at_ms: result.record.approved_at_ms ?? null,
        });
      }
      if (request.method === "POST" && path === "/connectors/cancel") {
        const requestId = firstString(body.request_id).trim();
        if (!requestId || requestId.length > 256) {
          return json({ ok: false, code: "invalid_connector_approval" }, 400);
        }
        const result = await deps.oauth.cancelApproval(requestId, fleetAdmin, nowMs);
        return result.ok
          ? json({ ok: true, action: "connector_cancel", request_id: requestId, connector_deleted: result.connector_deleted })
          : json({ ok: false, code: result.code }, result.code === "already_used" ? 409 : 404);
      }
      if (request.method === "POST" && path === "/connectors/revoke") {
        const connectorId = firstString(body.connector_id).trim();
        const clientId = firstString(body.client_id).trim();
        if ((connectorId.length > 0) === (clientId.length > 0)) {
          return json({ ok: false, code: "invalid_connector_revoke" }, 400);
        }
        if (connectorId) {
          if (!isConnectorId(connectorId)) {
            return json({ ok: false, code: "invalid_connector_id" }, 400);
          }
          const result = await deps.oauth.revokeConnector(connectorId, fleetAdmin, nowMs);
          if (result.ok) await notifyConnectorRevoked(deps, connectorId);
          return result.ok
            ? json({ ok: true, action: "connector_revoke", connector_id: connectorId })
            : json({ ok: false, code: "connector_not_found" }, 404);
        }
        const result = await deps.oauth.revokeClient(clientId, fleetAdmin, nowMs);
        for (const id of result.revoked_connector_ids) await notifyConnectorRevoked(deps, id);
        return json({
          ok: true,
          action: "connector_client_revoke",
          client_id: clientId,
          revoked_connectors: result.revoked_connectors,
          deleted_tokens: result.deleted_tokens,
        });
      }
      if (request.method === "GET" && path === "/connectors/clients") {
        const includeRevoked = url.searchParams.get("all") === "1" || url.searchParams.get("all") === "true";
        return json({ ok: true, clients: await deps.oauth.managedList(includeRevoked) });
      }
      if (request.method === "POST" && path === "/connectors/clients") {
        const name = firstString(body.name).trim();
        if (!name || name.length > 256) {
          return json({ ok: false, code: "invalid_oauth_client_name" }, 400);
        }
        const rawRedirects = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
        if (rawRedirects.length === 0 || rawRedirects.length > 16) {
          return json({ ok: false, code: "invalid_redirect_uri" }, 400);
        }
        const redirectUris: string[] = [];
        for (const item of rawRedirects) {
          if (typeof item !== "string" || !validateRedirectUri(item) || !item.startsWith("https://")) {
            return json({ ok: false, code: "invalid_redirect_uri" }, 400);
          }
          if (!redirectUris.includes(item)) redirectUris.push(item);
        }
        const authMethodRaw = body.token_endpoint_auth_method ?? "client_secret_post";
        if (authMethodRaw !== "client_secret_post" && authMethodRaw !== "client_secret_basic") {
          return json({ ok: false, code: "invalid_token_auth_method" }, 400);
        }
        const clientId = `ocl_${randomToken().slice(0, 22)}`;
        const clientSecret = randomToken();
        const created = await deps.oauth.managedCreate(clientId, {
          client_secret_hash: await sha256Hex(clientSecret),
          redirect_uris: redirectUris,
          token_endpoint_auth_method: authMethodRaw,
          grant_types: ["authorization_code", "refresh_token"],
          scope: OAUTH_SCOPE,
          client_name: name,
          issued_at: Math.floor(nowMs / 1000),
          client_kind: "managed",
          status: "active",
          created_by: fleetAdmin,
          created_at_ms: nowMs,
        });
        if (!created.ok) return json({ ok: false, code: created.code }, created.status);
        return json(
          {
            ok: true,
            action: "oauth_client_create",
            client_id: clientId,
            client_secret: clientSecret,
            name,
            redirect_uris: redirectUris,
            token_endpoint_auth_method: authMethodRaw,
            scope: OAUTH_SCOPE,
          },
          201,
        );
      }
      if (request.method === "POST" && path === "/connectors/clients/inspect") {
        const clientId = firstString(body.client_id).trim();
        if (!clientId) return json({ ok: false, code: "invalid_client_id" }, 400);
        const found = await deps.oauth.managedInspect(clientId);
        return found
          ? json({ ok: true, client: found })
          : json({ ok: false, code: "oauth_client_not_found" }, 404);
      }
      if (request.method === "POST" && path === "/connectors/clients/rotate") {
        const clientId = firstString(body.client_id).trim();
        if (!clientId) return json({ ok: false, code: "invalid_client_id" }, 400);
        const clientSecret = randomToken();
        const result = await deps.oauth.managedRotate(
          clientId,
          await sha256Hex(clientSecret),
          fleetAdmin,
          nowMs,
        );
        return result.ok
          ? json({ ok: true, action: "oauth_client_rotate", client_id: clientId, client_secret: clientSecret })
          : json({ ok: false, code: result.code }, result.status);
      }
      if (request.method === "POST" && path === "/connectors/clients/revoke") {
        const clientId = firstString(body.client_id).trim();
        if (!clientId) return json({ ok: false, code: "invalid_client_id" }, 400);
        const result = await deps.oauth.managedRevoke(clientId, fleetAdmin, nowMs);
        return result.ok
          ? json({ ok: true, action: "oauth_client_revoke", client_id: clientId, already_revoked: result.already_revoked })
          : json({ ok: false, code: result.code }, result.status);
      }
      return json({ ok: false, code: "not_found" }, 404);
    }

    // ---- Device challenge
    if (request.method === "POST" && path === "/auth/challenge") {
      if (!modeRes.ok) return json({ ok: false, code: modeRes.code }, 503);
      if (modeRes.mode === "off") return json({ ok: false, code: "ed25519_auth_disabled" }, 503);
      const body = await readBody(request, 4 * 1024);
      if (!body.ok || typeof body.value.workstation_id !== "string") {
        return json({ ok: false, code: "bad_request" }, 400);
      }
      for (const key of Object.keys(body.value)) {
        if (key !== "workstation_id" && key !== "purpose" && key !== "ttl_seconds") {
          return json({ ok: false, code: "bad_request" }, 400);
        }
      }
      const issued = await deps.devices.issueChallenge({
        workstation_id: body.value.workstation_id,
        ...(body.value.purpose !== undefined
          ? { purpose: body.value.purpose as DeviceAuthPurpose }
          : {}),
        ...(body.value.ttl_seconds !== undefined
          ? { ttl_seconds: body.value.ttl_seconds as number }
          : {}),
        bound_host: url.hostname.toLowerCase(),
        now_ms: nowMs,
      });
      const { status, ...payload } = issued;
      return json(payload, issued.ok ? 200 : (status ?? 400));
    }

    // ---- Devices
    if (request.method === "POST" && path === "/devices/self-claim") {
      if (!modeRes.ok) return json({ ok: false, code: modeRes.code }, 503);
      if (modeRes.mode === "off") return json({ ok: false, code: "ed25519_auth_disabled" }, 503);
      if (modeRes.mode === "enforce") return json({ ok: false, code: "bearer_auth_disabled" }, 403);
      const body = await readBody(request, 4 * 1024);
      if (!body.ok || typeof body.value.public_key !== "string") {
        return json({ ok: false, code: "bad_request" }, 400);
      }
      const headerWs = request.headers.get("x-herdr-workstation")?.trim() ?? "";
      if (!isWorkstationId(headerWs)) return json({ ok: false, code: "bad_request" }, 400);
      const bodyWs = typeof body.value.workstation_id === "string" ? body.value.workstation_id.trim() : null;
      if (bodyWs !== null && bodyWs !== headerWs) {
        return json({ ok: false, code: "workstation_id_mismatch" }, 400);
      }
      const token = bearerToken(request);
      const scheme = request.headers.get("x-herdr-auth-scheme")?.trim();
      const challengeId = request.headers.get("x-herdr-auth-challenge")?.trim() ?? "";
      const signature = request.headers.get("x-herdr-auth-signature")?.trim() ?? "";
      if (!token || scheme !== "ed25519-v1" || !challengeId || !signature) {
        return json({ ok: false, code: "link_auth_failed" }, 401);
      }
      const claimed = await deps.devices.selfClaim({
        workstation_id: headerWs,
        credential: token,
        challenge_id: challengeId,
        signature_b64u: signature,
        public_key: body.value.public_key,
        host: url.hostname.toLowerCase(),
        path: `${url.pathname}${url.search}`,
        body_sha256: await sha256Hex(body.raw),
        now_ms: nowMs,
      });
      const { status, ...payload } = claimed;
      return json(payload, claimed.ok ? 200 : (status ?? 400));
    }

    if (request.method === "GET" && path === "/devices") {
      const fleetAdmin = await authenticateFleetAdmin(request);
      if (!fleetAdmin) return json({ ok: false, code: "device_inventory_admin_required" }, 401);
      const devices = await deps.devices.listDevices();
      const online = new Map((await deps.links.listOnline()).map((s) => [s.workstation_id, s]));
      return json({
        ok: true,
        devices: devices.map((d) => ({
          ...d,
          online: online.get(d.workstation_id)?.online ?? false,
          last_seen_at_ms: online.get(d.workstation_id)?.last_seen_at_ms ?? null,
        })),
        observed_at_ms: nowMs,
      });
    }

    if (request.method === "POST" && path === "/devices/pairings") {
      const body = await readBody(request, 8 * 1024);
      if (!body.ok) return json({ ok: false, code: body.code }, body.status);
      const fleetAdmin = await authenticateFleetAdmin(request, await sha256Hex(body.raw));
      if (!fleetAdmin) return json({ ok: false, code: "pairing_admin_required" }, 401);
      if (!modeRes.ok) return json({ ok: false, code: modeRes.code }, 503);
      const transportPolicy = body.value.transport_policy ?? "any";
      if (transportPolicy !== "any" && transportPolicy !== "direct_only") {
        return json({ ok: false, code: "invalid_transport_policy" }, 400);
      }
      if (transportPolicy === "direct_only" && modeRes.mode === "off") {
        return json({ ok: false, code: "ed25519_auth_disabled" }, 503);
      }
      if (transportPolicy !== "direct_only" && modeRes.mode === "enforce") {
        return json({ ok: false, code: "direct_only_pairing_required" }, 403);
      }
      const result = await deps.devices.createPairing({
        ...(body.value.ttl_seconds !== undefined
          ? { ttl_seconds: body.value.ttl_seconds as number }
          : {}),
        ...(typeof body.value.name === "string" ? { name: body.value.name } : {}),
        ...(body.value.require_empty_fleet === true ? { require_empty_fleet: true } : {}),
        transport_policy: transportPolicy,
        ...(transportPolicy === "direct_only" ? { bound_host: url.hostname.toLowerCase() } : {}),
        now_ms: nowMs,
      });
      if (!result.ok) return json({ ok: false, code: result.code }, result.status);
      return json({
        ok: true,
        pairing_id: result.pairing_id,
        code: result.code,
        expires_at_ms: result.expires_at_ms,
        worker_origin: url.origin,
        ...(result.transport_policy === "direct_only"
          ? { transport_policy: "direct_only", window_max_ttl_seconds: 600 }
          : {}),
      });
    }

    if (request.method === "POST" && path === "/devices/pairings/consume") {
      if (!modeRes.ok) return json({ ok: false, code: modeRes.code }, 503);
      const body = await readBody(request, 8 * 1024);
      if (
        !body.ok ||
        typeof body.value.pairing_id !== "string" ||
        typeof body.value.code !== "string"
      ) {
        return json({ ok: false, code: "bad_request" }, 400);
      }
      const hasPublicKey =
        body.value.public_key !== undefined || body.value.public_key_proof !== undefined;
      if (modeRes.mode === "off" && hasPublicKey) {
        return json({ ok: false, code: "ed25519_auth_disabled", fallback_allowed: false }, 503);
      }
      const result = await deps.devices.consumePairing({
        pairing_id: body.value.pairing_id,
        code: body.value.code,
        ...(typeof body.value.name === "string" ? { name: body.value.name } : {}),
        ...(typeof body.value.public_key === "string" ? { public_key: body.value.public_key } : {}),
        ...(typeof body.value.public_key_proof === "string"
          ? { public_key_proof: body.value.public_key_proof }
          : {}),
        request_host: url.hostname.toLowerCase(),
        enforce_direct_only: modeRes.mode === "enforce",
        now_ms: nowMs,
      });
      const { status, ...payload } = result;
      if (!result.ok) return json(payload, status ?? 401);
      return json({
        ...payload,
        ...(config.linkUpstreamOrigin ? { link_upstream_origin: config.linkUpstreamOrigin } : {}),
      });
    }

    if (request.method === "POST" && path === "/devices/revoke") {
      const body = await readBody(request, 8 * 1024);
      if (!body.ok || typeof body.value.device_id !== "string") {
        return json({ ok: false, code: "bad_request" }, 400);
      }
      const fleetAdmin = await authenticateFleetAdmin(request, await sha256Hex(body.raw));
      if (!fleetAdmin) return json({ ok: false, code: "revoke_admin_required" }, 401);
      const revoked = await deps.devices.revokeDevice(body.value.device_id.trim(), nowMs);
      return revoked.ok
        ? json({ ok: true, device_id: revoked.device_id, revoked_at_ms: revoked.revoked_at_ms })
        : json({ ok: false, code: revoked.code }, 404);
    }

    if (request.method === "POST" && (path === "/devices/revoke-self" || path === "/devices/rename-self")) {
      const body = await readBody(request, 8 * 1024);
      if (!body.ok || typeof body.value.workstation_id !== "string") {
        return json({ ok: false, code: "bad_request" }, 400);
      }
      const workstationId = body.value.workstation_id.trim();
      if (!isWorkstationId(workstationId)) return json({ ok: false, code: "bad_request" }, 400);
      const auth = await authenticateDevice(request, workstationId, {
        purpose: "authenticate",
        bodySha256: await sha256Hex(body.raw),
      });
      if (!auth.ok) return json({ ok: false, code: auth.code }, auth.status);
      if (path === "/devices/revoke-self") {
        const revoked = await deps.devices.revokeDevice(auth.device.device_id, nowMs);
        return revoked.ok
          ? json({ ok: true, device_id: revoked.device_id })
          : json({ ok: false, code: revoked.code }, 404);
      }
      const name = firstString(body.value.name).trim();
      if (!name || name.length > 128) return json({ ok: false, code: "invalid_device_name" }, 400);
      const renamed = await deps.devices.rename(workstationId, name, nowMs);
      return renamed.ok
        ? json({
            ok: true,
            device_id: renamed.device.device_id,
            name: renamed.device.name,
            updated_at_ms: renamed.device.updated_at_ms,
          })
        : json({ ok: false, code: renamed.code }, renamed.code === "device_not_found" ? 404 : 409);
    }

    // ---- Workstation link upgrade. In production index.ts intercepts this
    // before the core handler and forwards to WorkstationDO after the same
    // authentication; the core path exists so tests can assert auth rules.
    const wsMatch = /^\/ws\/([^/]+)$/.exec(path);
    if (wsMatch) {
      const workstationId = decodeURIComponent(wsMatch[1] as string);
      const protocols = (request.headers.get("sec-websocket-protocol") ?? "")
        .split(",")
        .map((p) => p.trim());
      if (!protocols.includes("herdr-link.v1")) {
        return json({ ok: false, code: "link_protocol_required" }, 400);
      }
      const auth = await authenticateDevice(request, workstationId, { purpose: "ws_link" });
      if (!auth.ok) return json({ ok: false, code: auth.code }, auth.status);
      return json(
        { ok: false, code: "websocket_upgrade_required", workstation_id: workstationId },
        426,
      );
    }

    // ---- MCP
    if (path === "/mcp" || path === "/mcp/") {
      if (request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: {
            "access-control-allow-origin": "*",
            "access-control-allow-methods": "POST, OPTIONS",
            "access-control-allow-headers":
              "Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, x-papilot-workstation, x-herdr-workstation",
          },
        });
      }
      if (request.method !== "POST") return json({ ok: false, code: "method_not_allowed" }, 405);
      const token = bearerToken(request);
      let connectorId: string | null = null;
      let authorized = false;
      if (token && operatorPrincipal(request, nowMs)) {
        authorized = true;
      } else if (token && issuer) {
        const claims = await deps.oauth.verifyAccess(token, nowMs);
        if (claims) {
          authorized = true;
          connectorId = claims.connector_id;
        }
      }
      if (!authorized) {
        const resourceMetadata = issuer
          ? `${issuer}/.well-known/oauth-protected-resource/mcp`
          : "/.well-known/oauth-protected-resource/mcp";
        return json({ ok: false, code: "mcp_auth_failed" }, 401, {
          "www-authenticate": `Bearer resource_metadata="${resourceMetadata}", scope="mcp"`,
        });
      }
      const body = await readBody(request, 1024 * 1024);
      if (!body.ok) return json({ ok: false, code: body.code }, body.status);
      const rpcId = body.value.id ?? null;
      const method = firstString(body.value.method);
      const params = isRecord(body.value.params) ? body.value.params : {};
      const rpcResult = (result: unknown): Response =>
        json({ jsonrpc: "2.0", id: rpcId, result });
      const rpcError = (code: number, message: string, data?: unknown): Response =>
        json({ jsonrpc: "2.0", id: rpcId, error: { code, message, ...(data ? { data } : {}) } });

      const selectWorkstation = async (): Promise<
        { ok: true; status: LinkStatus } | { ok: false; code: string; message: string }
      > => {
        const header =
          request.headers.get("x-papilot-workstation")?.trim() ||
          request.headers.get("x-herdr-workstation")?.trim() ||
          "";
        if (header) {
          const status = await deps.links.status(header);
          return status.online
            ? { ok: true, status }
            : { ok: false, code: "workstation_offline", message: `workstation ${header} is offline` };
        }
        const online = await deps.links.listOnline();
        const live = online.filter((s) => s.online);
        if (live.length === 1) return { ok: true, status: live[0] as LinkStatus };
        if (live.length === 0) {
          return { ok: false, code: "workstation_offline", message: "no workstation is online" };
        }
        return {
          ok: false,
          code: "workstation_ambiguous",
          message: "multiple workstations online; set x-papilot-workstation",
        };
      };

      if (method === "initialize") {
        const requested = firstString(params.protocolVersion);
        const supported = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"];
        return rpcResult({
          protocolVersion: supported.includes(requested) ? requested : "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "papilot", version: config.edgeVersion ?? "0.1.0" },
        });
      }
      if (method === "notifications/initialized" || method === "ping") {
        return method === "ping" ? rpcResult({}) : new Response(null, { status: 202 });
      }
      if (method === "tools/list") {
        const selected = await selectWorkstation();
        return rpcResult({ tools: selected.ok ? selected.status.tools : [] });
      }
      if (method === "tools/call") {
        const tool = firstString(params.name);
        const args = isRecord(params.arguments) ? params.arguments : {};
        if (!tool) return rpcError(-32602, "tool name is required");
        const selected = await selectWorkstation();
        if (!selected.ok) {
          return rpcResult({
            isError: true,
            content: [{ type: "text", text: `${selected.code}: ${selected.message}` }],
            structuredContent: { code: selected.code, delivery_state: "not_delivered", retryable: true },
          });
        }
        const outcome = await deps.links.callTool(
          selected.status.workstation_id,
          tool,
          args,
          connectorId,
          toolTimeoutMs,
        ).catch((): ToolCallResult => ({
          ok: false, code: "workstation_offline", message: "link request failed", delivery_state: "delivery_uncertain",
        }));
        if (!outcome.ok) {
          // Device tools are dynamic. Only explicit pre-dispatch failures are safe to retry.
          const delivery = outcome.code === "tool_error" ? undefined : outcome.delivery_state ?? "delivery_uncertain";
          const warning = delivery === "delivery_uncertain" ? ". Execution unknown. Do not retry before checking state." : "";
          return rpcResult({
            isError: true,
            content: [{ type: "text", text: `${outcome.code}: ${outcome.message}${warning}` }],
            structuredContent: { code: outcome.code, delivery_state: delivery, retryable: delivery === "not_delivered" },
          });
        }
        const result = outcome.result;
        if (isRecord(result) && Array.isArray(result.content)) return rpcResult(result);
        return rpcResult({
          content: [
            { type: "text", text: typeof result === "string" ? result : JSON.stringify(result) },
          ],
          ...(isRecord(result) ? { structuredContent: result } : {}),
        });
      }
      return rpcError(-32601, `method not found: ${method}`);
    }

    return json({ ok: false, code: "not_found", path }, 404);
  };

  return {
    fetch: fetchHandler,
    scheduled: async (nowMs: number) => {
      // Cron runs every 10 minutes; the inactivity sweep uses the single
      // deterministic daily tick at 03:00 UTC.
      const date = new Date(nowMs);
      if (date.getUTCHours() !== 3 || date.getUTCMinutes() !== 0) return;
      await deps.oauth.sweepInactive(nowMs);
    },
  };
}

/** Convenience factory for tests / local use over plain KV stores. */
export function createEdgeFromKv(input: {
  config: EdgeConfig;
  oauthKv?: KvStore;
  deviceKv?: KvStore;
  links?: LinkDirectory;
  fetchFn?: typeof fetch;
  now?: () => number;
}): ReturnType<typeof createEdgeHandler> & {
  oauth: OAuthService;
  devices: DeviceService;
  links: LinkDirectory;
} {
  const oauth = new OAuthService(input.oauthKv ?? new MemoryKv(), input.config);
  const devices = new DeviceService(input.deviceKv ?? new MemoryKv(), input.config);
  const links = input.links ?? new MemoryLinkDirectory();
  const handler = createEdgeHandler({
    config: input.config,
    oauth,
    devices,
    links,
    fetchFn: input.fetchFn,
    now: input.now,
  });
  return { ...handler, oauth, devices, links };
}
