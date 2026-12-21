import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// OAuth 2.1 authorization for the remote MCP endpoint, following the
// whshang/herdr-mcp model: dynamic client registration only records who a
// connector claims to be, it grants nothing. A new connector becomes usable
// only after the local operator approves it with the 6-digit code shown on
// the authorization page, and the approval is scoped to one project.
// Connectors can be listed and revoked, and one that goes unused for 30 days
// is reclaimed with its tokens. Only SHA-256 digests of approval codes, auth
// codes and tokens are stored, so reading the file leaks no credential.
export interface OAuthConnector {
  id: string;
  clientId: string;
  name: string;
  projectId: string;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface PendingApproval {
  id: string;
  clientName: string;
  createdAt: number;
  expiresAt: number;
}

interface StoredClient {
  clientId: string;
  name: string;
  redirectUris: string[];
  createdAt: number;
}

interface StoredPending {
  id: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  /** Digest of the 6-digit approval code; the code itself is never stored. */
  codeHash: string;
  attempts: number;
  createdAt: number;
  expiresAt: number;
}

interface StoredAuthCode {
  codeHash: string;
  connectorId: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  expiresAt: number;
}

interface StoredToken {
  tokenHash: string;
  kind: 'access' | 'refresh';
  connectorId: string;
  clientId: string;
  expiresAt: number;
}

interface FileShape {
  version: 1;
  clients: StoredClient[];
  pendings: StoredPending[];
  authCodes: StoredAuthCode[];
  connectors: OAuthConnector[];
  tokens: StoredToken[];
}

const APPROVAL_TTL_MS = 10 * 60 * 1000;
const MAX_APPROVAL_ATTEMPTS = 5;
const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const INACTIVITY_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// Use is recorded at most once a day per connector, so an authorized request
// does not rewrite the whole file (same throttle as herdr-mcp).
const TOUCH_INTERVAL_MS = 24 * 60 * 60 * 1000;
// Registration and authorization requests are unauthenticated, so both queues
// are bounded; the oldest entries fall off instead of growing the file.
const MAX_CLIENTS = 500;
const MAX_PENDINGS = 100;

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const secret = () => randomBytes(32).toString('hex');
const emptyFile = (): FileShape => ({ version: 1, clients: [], pendings: [], authCodes: [], connectors: [], tokens: [] });

function digestEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex'), right = Buffer.from(b, 'hex');
  return left.length === right.length && timingSafeEqual(left, right);
}

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}

function validateRedirectUri(uri: unknown): string {
  if (typeof uri !== 'string' || !uri) throw new Error('redirectUris must contain non-empty strings');
  let url: URL;
  try { url = new URL(uri); } catch { throw new Error(`Invalid redirect URI: ${uri}`); }
  if (url.hash) throw new Error('Redirect URIs must not contain a fragment');
  if (url.protocol === 'https:') return uri;
  if (url.protocol === 'http:' && isLoopback(url.hostname)) return uri;
  throw new Error('Redirect URIs must use https (http is allowed only for localhost)');
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const hasStrings = (item: Record<string, unknown>, keys: string[]) =>
  keys.every(key => typeof item[key] === 'string');

/** Keeps only well-formed records, so a damaged file degrades to empty state. */
function sanitize(parsed: unknown): FileShape {
  if (!isRecord(parsed)) return emptyFile();
  const pick = <T>(value: unknown, keys: string[]): T[] =>
    Array.isArray(value) ? value.filter(item => isRecord(item) && hasStrings(item, keys)) as T[] : [];
  const clients = pick<StoredClient>(parsed.clients, ['clientId', 'name'])
    .filter(item => Array.isArray(item.redirectUris) && item.redirectUris.every(uri => typeof uri === 'string'));
  const connectors = pick<OAuthConnector>(parsed.connectors, ['id', 'clientId', 'name', 'projectId'])
    .filter(item => typeof item.createdAt === 'number');
  return {
    version: 1,
    clients,
    pendings: pick<StoredPending>(parsed.pendings, ['id', 'clientId', 'clientName', 'redirectUri', 'codeChallenge', 'codeHash'])
      .filter(item => typeof item.expiresAt === 'number' && typeof item.attempts === 'number'),
    authCodes: pick<StoredAuthCode>(parsed.authCodes, ['codeHash', 'connectorId', 'clientId', 'redirectUri', 'codeChallenge'])
      .filter(item => typeof item.expiresAt === 'number'),
    connectors: connectors.map(item => ({ ...item, lastUsedAt: typeof item.lastUsedAt === 'number' ? item.lastUsedAt : null })),
    tokens: pick<StoredToken>(parsed.tokens, ['tokenHash', 'connectorId', 'clientId'])
      .filter(item => (item.kind === 'access' || item.kind === 'refresh') && typeof item.expiresAt === 'number'),
  };
}

/** Reads, creates, approves and revokes remote MCP OAuth state in one JSON file. */
export class RemoteOAuthStore {
  private file: string;
  // Another process may rewrite this file (e.g. a CLI revoke) while the server
  // runs, so the version behind `cache` is checked before every use rather
  // than trusting one parse for the life of the process.
  private version: string | null = null;
  private cache: FileShape = emptyFile();

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'remote-mcp-oauth.json');
  }

  /** The file's modification time and size, which change whenever anyone rewrites it. */
  private stamp(): string | null {
    try {
      const stat = fs.statSync(this.file, { bigint: true });
      return `${stat.mtimeNs}:${stat.size}`;
    } catch { return null; } // Missing yet: an empty file and an empty cache agree.
  }

  private read(): FileShape {
    const stamp = this.stamp();
    if (stamp === this.version) return this.cache;
    let parsed: unknown = null;
    try { parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { /* missing or unreadable */ }
    this.version = stamp;
    this.cache = sanitize(parsed);
    return this.cache;
  }

  private write(value: FileShape) {
    this.cache = value;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
    fs.renameSync(temporary, this.file);
    this.version = this.stamp();
    try { fs.chmodSync(this.file, 0o600); } catch { /* Windows has no POSIX mode bits */ }
  }

  /** Drops expired approvals, auth codes and tokens; true when anything went. */
  private pruneExpired(value: FileShape, now: number): boolean {
    const before = value.pendings.length + value.authCodes.length + value.tokens.length;
    value.pendings = value.pendings.filter(item => item.expiresAt > now);
    value.authCodes = value.authCodes.filter(item => item.expiresAt > now);
    value.tokens = value.tokens.filter(item => item.expiresAt > now);
    return value.pendings.length + value.authCodes.length + value.tokens.length !== before;
  }

  /** Reclaims connectors unused for 30 days, with their tokens and auth codes. */
  private pruneInactive(value: FileShape, now: number): boolean {
    const stale = new Set(value.connectors
      .filter(item => (item.lastUsedAt ?? item.createdAt) <= now - INACTIVITY_TTL_MS)
      .map(item => item.id));
    if (!stale.size) return false;
    value.connectors = value.connectors.filter(item => !stale.has(item.id));
    value.tokens = value.tokens.filter(item => !stale.has(item.connectorId));
    value.authCodes = value.authCodes.filter(item => !stale.has(item.connectorId));
    return true;
  }

  /** Issues an access/refresh pair for a connector; digests only are stored. */
  private issueTokens(value: FileShape, connector: OAuthConnector, now: number) {
    const accessToken = secret(), refreshToken = secret();
    value.tokens.push(
      { tokenHash: digest(accessToken), kind: 'access', connectorId: connector.id, clientId: connector.clientId, expiresAt: now + ACCESS_TOKEN_TTL_MS },
      { tokenHash: digest(refreshToken), kind: 'refresh', connectorId: connector.id, clientId: connector.clientId, expiresAt: now + REFRESH_TOKEN_TTL_MS },
    );
    return { accessToken, refreshToken, connector: { ...connector } };
  }

  /**
   * Dynamic client registration. This records the connector's name and
   * redirect URIs only; it authorizes nothing until an operator approves.
   */
  registerClient(input: { clientName?: string; redirectUris: string[] }): { clientId: string } {
    if (!Array.isArray(input?.redirectUris) || input.redirectUris.length === 0) {
      throw new Error('redirectUris must be a non-empty array');
    }
    const redirectUris = [...new Set(input.redirectUris.map(validateRedirectUri))];
    const name = typeof input.clientName === 'string' ? input.clientName.trim().slice(0, 120) : '';
    const value = this.read();
    const client: StoredClient = {
      clientId: `client_${randomBytes(16).toString('hex')}`,
      name: name || 'Unnamed connector',
      redirectUris,
      createdAt: Date.now(),
    };
    value.clients.push(client);
    if (value.clients.length > MAX_CLIENTS) value.clients = value.clients.slice(-MAX_CLIENTS);
    this.write(value);
    return { clientId: client.clientId };
  }

  client(clientId: string): { clientId: string; name: string; redirectUris: string[] } | null {
    const found = this.read().clients.find(item => item.clientId === clientId);
    return found ? { clientId: found.clientId, name: found.name, redirectUris: [...found.redirectUris] } : null;
  }

  /**
   * Starts an authorization request and returns the 6-digit approval code to
   * show on the authorization page. The code is single-purpose: it only lets
   * the operator approve this one request, within 10 minutes and 5 attempts.
   */
  beginAuthorize(input: { clientId: string; redirectUri: string; codeChallenge: string; state?: string }): { approvalId: string; code: string } {
    const value = this.read();
    const client = value.clients.find(item => item.clientId === input?.clientId);
    if (!client) throw new Error('Unknown client');
    if (!client.redirectUris.includes(input.redirectUri)) throw new Error('redirectUri is not registered for this client');
    if (typeof input.codeChallenge !== 'string' || !input.codeChallenge) {
      throw new Error('codeChallenge is required (PKCE S256)');
    }
    const now = Date.now();
    this.pruneExpired(value, now);
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const pending: StoredPending = {
      id: `appr_${randomBytes(16).toString('hex')}`,
      clientId: client.clientId,
      clientName: client.name,
      redirectUri: input.redirectUri,
      codeChallenge: input.codeChallenge,
      ...(typeof input.state === 'string' && input.state ? { state: input.state } : {}),
      codeHash: digest(code),
      attempts: 0,
      createdAt: now,
      expiresAt: now + APPROVAL_TTL_MS,
    };
    value.pendings.push(pending);
    if (value.pendings.length > MAX_PENDINGS) value.pendings = value.pendings.slice(-MAX_PENDINGS);
    this.write(value);
    return { approvalId: pending.id, code };
  }

  /** Authorization requests still waiting for the operator, oldest first. */
  pending(): PendingApproval[] {
    const now = Date.now();
    return this.read().pendings
      .filter(item => item.expiresAt > now)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(item => ({ id: item.id, clientName: item.clientName, createdAt: item.createdAt, expiresAt: item.expiresAt }));
  }

  /**
   * Operator approval: checks the 6-digit code, creates the connector scoped
   * to `projectId`, and returns the auth code to redirect back to the
   * connector. A wrong code counts against the attempt limit even though this
   * throws, and the request is void once the limit is reached.
   */
  approve(input: { approvalId: string; code: string; projectId: string }):
    { connector: OAuthConnector; code: string; redirectUri: string; state?: string } {
    if (typeof input?.projectId !== 'string' || !input.projectId) throw new Error('projectId is required');
    if (typeof input.code !== 'string' || !input.code) throw new Error('Approval code is required');
    const value = this.read();
    const index = value.pendings.findIndex(item => item.id === input.approvalId);
    if (index < 0) throw new Error('Approval request not found');
    const pending = value.pendings[index];
    const now = Date.now();
    if (pending.expiresAt <= now) {
      value.pendings.splice(index, 1);
      this.write(value);
      throw new Error('Approval code expired');
    }
    if (!digestEquals(digest(input.code), pending.codeHash)) {
      pending.attempts += 1;
      if (pending.attempts >= MAX_APPROVAL_ATTEMPTS) value.pendings.splice(index, 1);
      this.write(value);
      throw new Error(pending.attempts >= MAX_APPROVAL_ATTEMPTS
        ? 'Too many incorrect approval attempts; request voided'
        : 'Incorrect approval code');
    }
    const connector: OAuthConnector = {
      id: `conn_${randomBytes(16).toString('hex')}`,
      clientId: pending.clientId,
      name: pending.clientName,
      projectId: input.projectId,
      createdAt: now,
      lastUsedAt: null,
    };
    const code = secret();
    value.connectors.push(connector);
    value.authCodes.push({
      codeHash: digest(code),
      connectorId: connector.id,
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      expiresAt: now + AUTH_CODE_TTL_MS,
    });
    value.pendings.splice(index, 1);
    this.pruneExpired(value, now);
    this.write(value);
    return {
      connector: { ...connector },
      code,
      redirectUri: pending.redirectUri,
      ...(pending.state !== undefined ? { state: pending.state } : {}),
    };
  }

  /** Operator refusal; true when a waiting request was actually removed. */
  reject(approvalId: string): boolean {
    const value = this.read();
    const index = value.pendings.findIndex(item => item.id === approvalId);
    if (index < 0) return false;
    value.pendings.splice(index, 1);
    this.write(value);
    return true;
  }

  /**
   * Exchanges an auth code for tokens. The code is consumed on success and
   * cannot be replayed; any mismatch (client, redirect URI, PKCE verifier,
   * expiry, revoked connector) returns null.
   */
  exchangeCode(input: { code: string; clientId: string; redirectUri: string; codeVerifier: string }):
    { accessToken: string; refreshToken: string; connector: OAuthConnector } | null {
    if (typeof input?.code !== 'string' || !input.code
      || typeof input.codeVerifier !== 'string' || !input.codeVerifier) return null;
    const value = this.read(), now = Date.now();
    const pruned = this.pruneExpired(value, now);
    const hash = digest(input.code);
    const index = value.authCodes.findIndex(item => item.codeHash === hash);
    const authCode = index >= 0 ? value.authCodes[index] : null;
    const connector = authCode ? value.connectors.find(item => item.id === authCode.connectorId) : undefined;
    const challenge = createHash('sha256').update(input.codeVerifier).digest('base64url');
    const challengeOk = !!authCode
      && challenge.length === authCode.codeChallenge.length
      && timingSafeEqual(Buffer.from(challenge), Buffer.from(authCode.codeChallenge));
    if (!authCode || !connector || authCode.clientId !== input.clientId
      || authCode.redirectUri !== input.redirectUri || !challengeOk) {
      if (authCode && !connector) value.authCodes.splice(index, 1); // connector revoked meanwhile
      if (pruned || (authCode && !connector)) this.write(value);
      return null;
    }
    value.authCodes.splice(index, 1);
    connector.lastUsedAt = now;
    const issued = this.issueTokens(value, connector, now);
    this.write(value);
    return issued;
  }

  /** Rotates a refresh token: the presented one is voided, a fresh pair issued. */
  refresh(input: { refreshToken: string; clientId: string }):
    { accessToken: string; refreshToken: string; connector: OAuthConnector } | null {
    if (typeof input?.refreshToken !== 'string' || !input.refreshToken) return null;
    const value = this.read(), now = Date.now();
    const pruned = this.pruneExpired(value, now);
    const hash = digest(input.refreshToken);
    const index = value.tokens.findIndex(item => item.kind === 'refresh' && item.tokenHash === hash);
    const token = index >= 0 ? value.tokens[index] : null;
    const connector = token ? value.connectors.find(item => item.id === token.connectorId) : undefined;
    if (!token || !connector || token.clientId !== input.clientId) {
      if (pruned) this.write(value);
      return null;
    }
    value.tokens.splice(index, 1);
    connector.lastUsedAt = now;
    const issued = this.issueTokens(value, connector, now);
    this.write(value);
    return issued;
  }

  /**
   * Resolves an access token to its connector, or null when unknown/expired.
   * Also reclaims connectors unused for 30 days, and records use at most
   * once a day so requests do not rewrite the file.
   */
  authenticate(accessToken: string): OAuthConnector | null {
    if (typeof accessToken !== 'string' || !accessToken) return null;
    const value = this.read(), now = Date.now();
    let dirty = this.pruneExpired(value, now);
    dirty = this.pruneInactive(value, now) || dirty;
    const hash = digest(accessToken);
    const token = value.tokens.find(item => item.kind === 'access' && item.tokenHash === hash);
    const connector = token ? value.connectors.find(item => item.id === token.connectorId) : undefined;
    if (!token || !connector) {
      if (dirty) this.write(value);
      return null;
    }
    if (connector.lastUsedAt === null || now - connector.lastUsedAt > TOUCH_INTERVAL_MS) {
      connector.lastUsedAt = now;
      dirty = true;
    }
    if (dirty) this.write(value);
    return { ...connector };
  }

  /** Approved connectors, oldest first; 30-day-inactive ones are reclaimed. */
  connectors(): OAuthConnector[] {
    const value = this.read(), now = Date.now();
    let dirty = this.pruneExpired(value, now);
    dirty = this.pruneInactive(value, now) || dirty;
    if (dirty) this.write(value);
    return value.connectors
      .slice()
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(item => ({ ...item }));
  }

  /** Removes a connector with all its tokens and unused auth codes. */
  revoke(connectorId: string): boolean {
    const value = this.read();
    const index = value.connectors.findIndex(item => item.id === connectorId);
    if (index < 0) return false;
    value.connectors.splice(index, 1);
    value.tokens = value.tokens.filter(item => item.connectorId !== connectorId);
    value.authCodes = value.authCodes.filter(item => item.connectorId !== connectorId);
    this.write(value);
    return true;
  }

  /**
   * RFC 7009 token revocation; accepts an access or a refresh token.
   * Revoking a refresh token also revokes the access tokens of the same
   * grant, as RFC 7009 recommends.
   */
  revokeToken(token: string): boolean {
    if (typeof token !== 'string' || !token) return false;
    const value = this.read();
    const hash = digest(token);
    const found = value.tokens.find(item => item.tokenHash === hash);
    if (!found) return false;
    value.tokens = found.kind === 'refresh'
      ? value.tokens.filter(item => item.connectorId !== found.connectorId)
      : value.tokens.filter(item => item.tokenHash !== hash);
    this.write(value);
    return true;
  }
}
