import { createPublicKey, generateKeyPairSync, randomUUID } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import os from 'node:os';
import { normalizeSecureRelayUrl, readConnectPublicConfig, type ConnectPublicConfig } from './config.ts';
import {
  computeDpopJwkThumbprint,
  createAndPersistEnvironmentIdentity,
  decodeRelayJwtUnverified,
  hasBoundedCloudProofLifetime,
  normalizePem,
  normalizeRelayIssuer,
  RELAY_HEALTH_REQUEST_TYP,
  RELAY_HEALTH_RESPONSE_TYP,
  RELAY_LINK_PROOF_TYP,
  RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
  RELAY_MINT_REQUEST_TYP,
  RELAY_MINT_RESPONSE_TYP,
  sha256Hex,
  signDpopProof,
  signRelayJwt,
  verifyDpopProof,
  verifyRelayJwt,
  type DpopPublicJwk,
  type EnvironmentIdentity,
  type ReadEnvironmentIdentityResult,
} from './crypto.ts';
import { CloudflaredSupervisor, type TunnelRuntimeStatus, type TunnelSupervisor } from './cloudflared.ts';
import { ConnectOAuthManager, type ConnectOAuthUser, type OAuthFileProbe } from './oauth.ts';
import {
  ConnectFilesystemError,
  normalizeRelayKey,
  preserveOrphanLinkBeforeIdentityRegen,
  upsertPendingUnlink,
  type LinkFileProbe,
} from './pending-unlink.ts';
import { normalizeRemoteHttpsBaseUrl, RemoteEnvironmentProxy } from './remote-proxy.ts';
import { SettingsSyncService } from './settings-sync.ts';
import type { ConnectSettingsSyncState } from '../../shared.ts';
import type { Store } from '../store.ts';
import type { Memory } from '../memory.ts';
import type { SkillLibrary } from '../skill-library.ts';
import {
  ConnectStore,
  type ConnectSessionRecord,
  type PersistedConnectLink,
  type RelayManagedEndpoint,
  type RelayManagedEndpointRuntimeConfig,
} from './store.ts';

export const CONNECT_SESSION_COOKIE_SECURE = '__Host-papilot_connect';
export const CONNECT_SESSION_COOKIE_PLAIN = 'papilot_connect';

export interface ExecutionEnvironmentDescriptor {
  environmentId: string;
  label: string;
  platform: {
    os: 'darwin' | 'linux' | 'windows' | 'unknown';
    arch: 'arm64' | 'x64' | 'other';
  };
  serverVersion: string;
  capabilities: {
    repositoryIdentity: false;
  };
}

export interface ConnectStatusSnapshot {
  enabled: boolean;
  environmentId: string;
  label: string;
  clerkPublishableKey: string;
  clerkJwtTemplate: string;
  relayUrl: string;
  hostedAppUrl: string;
  linked: boolean;
  linkRevoked: boolean;
  cloudUserId: string | null;
  linkedAt: string | null;
  tunnelUrl: string | null;
  tunnelHostname: string | null;
  activeSessions: number;
  tunnel: TunnelRuntimeStatus;
  sync: ConnectSettingsSyncState;
  syncRevision: number;
}

export interface ConnectServiceOptions {
  dataDir: string;
  version: string;
  label?: string;
  env?: Record<string, string | undefined>;
  config?: ConnectPublicConfig;
  getLocalOrigin: () => string;
  fetcher?: typeof fetch;
  tunnel?: TunnelSupervisor;
  store?: Store;
  getMemory?: () => Memory | null;
  skillLibrary?: SkillLibrary;
  beforeOAuthPersist?: (user: ConnectOAuthUser) => Promise<void> | void;
  commitOAuthPersist?: (user: ConnectOAuthUser, persistOAuth: () => void) => void;
  preReadIdentity?: ReadEnvironmentIdentityResult;
  preLinkProbe?: LinkFileProbe;
  preOAuthProbe?: OAuthFileProbe;
  initialLink?: PersistedConnectLink | null;
}

function platformOs(): 'darwin' | 'linux' | 'windows' | 'unknown' {
  if (process.platform === 'darwin') return 'darwin';
  if (process.platform === 'linux') return 'linux';
  if (process.platform === 'win32') return 'windows';
  return 'unknown';
}

function platformArch(): 'arm64' | 'x64' | 'other' {
  if (process.arch === 'arm64') return 'arm64';
  if (process.arch === 'x64') return 'x64';
  return 'other';
}

function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!header) return result;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key) {
      try { result[key] = decodeURIComponent(value); } catch { result[key] = value; }
    }
  }
  return result;
}

function parseLocalLoopbackOrigin(localOrigin: string): { httpBaseUrl: string; wsBaseUrl: string; origin: { localHttpHost: string; localHttpPort: number } } {
  const parsed = new URL(localOrigin);
  const host = parsed.hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1');
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !['127.0.0.1', '::1', 'localhost'].includes(host)) {
    throw Object.assign(new Error('Papilot Connect only exposes the local loopback server origin.'), { statusCode: 400 });
  }
  const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw Object.assign(new Error('Invalid local server port.'), { statusCode: 400 });
  }
  const ws = new URL(parsed.origin);
  ws.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  return {
    httpBaseUrl: parsed.origin,
    wsBaseUrl: ws.origin,
    origin: { localHttpHost: host === 'localhost' ? '127.0.0.1' : host, localHttpPort: port },
  };
}

export function extractConnectCookie(headers: IncomingHttpHeaders, options?: { requireSecure?: boolean }): string | null {
  const raw = typeof headers.cookie === 'string' ? headers.cookie : '';
  if (!raw) return null;
  const cookies = parseCookies(raw);
  if (options?.requireSecure) {
    return cookies[CONNECT_SESSION_COOKIE_SECURE] || null;
  }
  return cookies[CONNECT_SESSION_COOKIE_SECURE] || cookies[CONNECT_SESSION_COOKIE_PLAIN] || null;
}

export class ConnectService {
  readonly identity: EnvironmentIdentity;
  readonly config: ConnectPublicConfig;
  readonly store: ConnectStore;
  readonly oauth: ConnectOAuthManager;
  readonly sync: SettingsSyncService;
  readonly remoteProxy: RemoteEnvironmentProxy;
  private readonly dataDir: string;
  private readonly tunnel: TunnelSupervisor;
  private readonly fetcher: typeof fetch;
  private readonly version: string;
  private readonly label: string;
  private readonly getLocalOrigin: () => string;
  private settingsStore: Store | null = null;
  private settingsGetMemory: () => Memory | null = () => null;
  private settingsSkillLibrary: SkillLibrary | null = null;
  private onServerPreferencesChanged: (() => void) | null = null;
  private recoveryInFlight = false;
  private linkGeneration = 0;
  private accountTransitionGeneration = 0;
  private confirmedBrowserAccountId: string | null = null;
  private syncRevision = 0;
  private bootRetryTimer: NodeJS.Timeout | null = null;
  private closed = false;
  private linkOpQueue: Promise<void> = Promise.resolve();
  private signOutLockCount = 0;
  private readonly signOutHolds = new Map<string, NodeJS.Timeout>();
  private readonly pendingRelayUnlinks = new Map<string, {
    relayUrl: string;
    cloudUserId: string | null;
    environmentId: string;
    error: Error | null;
  }>();
  private readonly remoteAuthFlows = new Map<string, {
    flowId: string;
    deviceCode: string;
    browserThumbprint: string;
    expiresAtMs: number;
    intervalSeconds: number;
  }>();

  private clearBootRetryTimer(): void {
    if (this.bootRetryTimer) {
      clearTimeout(this.bootRetryTimer);
      this.bootRetryTimer = null;
    }
  }

  private isSignOutInProgress(): boolean {
    return this.signOutLockCount > 0 || this.signOutHolds.size > 0;
  }

  isSignOutLocked(): boolean {
    return this.isSignOutInProgress();
  }

  hasPendingRelayUnlinkFor(userId?: string | null): boolean {
    const key = userId?.trim() || '';
    if (key) return this.pendingRelayUnlinks.has(key);
    return this.pendingRelayUnlinks.size > 0;
  }

  private decodeJwtSubUnverified(token: string | undefined): string | null {
    if (!token) return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    try {
      const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as { sub?: unknown };
      return typeof payload.sub === 'string' && payload.sub.trim() ? payload.sub.trim() : null;
    } catch {
      return null;
    }
  }

  assertTokenMatchesActiveSession(clerkToken: string | undefined, expectedUserId?: string): void {
    const mismatchError = () => Object.assign(
      new Error('The signed-in Papilot Connect account changed. Refresh and try again.'),
      { statusCode: 409 },
    );
    const expected = expectedUserId?.trim() || '';
    const sub = this.decodeJwtSubUnverified(clerkToken);
    if (expected && sub && sub !== expected) throw mismatchError();
    const activeOAuthId = this.oauth.getSession().user?.id ?? null;
    if (activeOAuthId) {
      if (expected && activeOAuthId !== expected) throw mismatchError();
      if (sub && sub !== activeOAuthId) throw mismatchError();
    } else if (expected) {
      const pendingClearId = this.oauth.pendingCredentialRemovalAccountId();
      if (pendingClearId && pendingClearId !== expected) throw mismatchError();
    }
  }

  assertTokenMatchesActiveOwners(clerkToken: string | undefined, expectedUserId?: string): void {
    this.assertTokenMatchesActiveSession(clerkToken, expectedUserId);
    const sub = this.decodeJwtSubUnverified(clerkToken) || expectedUserId?.trim() || '';
    if (!sub) return;
    this.assertSyncAccountAllowed(sub, {
      expectedUserId,
      strictActiveSync: true,
    });
    // Independently enforce enabled sync ownership even when OAuth is active (e.g. a mixed
    // host state where another account still owns an enabled sync cursor), while preserving
    // OAuth's intended cursor-rebinding behavior inside settings sync itself.
    const syncStatus = this.sync.status();
    const syncAccountId = this.sync.accountId();
    if (syncStatus.enabled && syncAccountId && syncAccountId !== sub) {
      throw Object.assign(
        new Error('The signed-in Papilot Connect account changed. Refresh and try again.'),
        { statusCode: 409 },
      );
    }
  }

  assertSyncAccountAllowed(
    accountId: string,
    opts?: { expectedUserId?: string; strictActiveSync?: boolean },
  ): void {
    const mismatchError = () => Object.assign(
      new Error('The signed-in Papilot Connect account changed. Refresh and try again.'),
      { statusCode: 409, bypassStaleCheck: true },
    );
    const expected = opts?.expectedUserId?.trim() || '';
    if (expected && accountId && accountId !== expected) throw mismatchError();
    const activeOAuthId = this.oauth.getSession().user?.id ?? null;
    if (activeOAuthId && accountId && activeOAuthId !== accountId) throw mismatchError();
    const activeLink = this.store.getLink();
    if (activeLink && !activeLink.revoked && activeLink.cloudUserId && accountId && activeLink.cloudUserId !== accountId) {
      throw mismatchError();
    }
    if (opts?.strictActiveSync) {
      const syncAccountId = this.sync.accountId();
      if (
        syncAccountId
        && accountId
        && syncAccountId !== accountId
        && !activeOAuthId
      ) {
        throw mismatchError();
      }
      if (
        this.confirmedBrowserAccountId
        && accountId
        && this.confirmedBrowserAccountId !== accountId
        && !activeOAuthId
      ) {
        throw mismatchError();
      }
    }
  }

  private async verifyClerkTokenWithRelay(clerkToken: string): Promise<void> {
    const relayUrl = this.config.relayUrl.replace(/\/+$/, '');
    if (!this.config.enabled || !relayUrl) {
      throw Object.assign(new Error('Papilot Connect relay URL is not configured.'), { statusCode: 400 });
    }
    const res = await this.fetcher(`${relayUrl}/v1/client/settings-sync`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${clerkToken}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 401 || res.status === 403) {
      throw Object.assign(new Error('Sign in to Papilot Connect first.'), { statusCode: 401 });
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw Object.assign(new Error(text || `Settings sync failed (${res.status}).`), { statusCode: 502 });
    }
  }

  /**
   * Confirms an explicit browser Clerk account transition (e.g. A -> B without an intermediate
   * sign-out). Validates the new account's live token authoritatively against Relay, re-checks
   * ownership invariants after the async call, invalidates any in-flight link/sync operations
   * and outbound proxy sessions (even when no sync cursor existed yet), resets the previous
   * sync cursor for fresh consent, and binds confirmed browser ownership to the new account so
   * delayed requests from the previous account cannot race into the gap.
   */
  clearConfirmedBrowserAccount(): void {
    this.confirmedBrowserAccountId = null;
  }

  async confirmAccountTransition(input: {
    clerkToken?: string;
    expectedUserId?: string;
    previousUserId?: string;
    previousUserIds?: string[];
  }): Promise<{ status: ConnectStatusSnapshot; sync: ReturnType<SettingsSyncService['status']> }> {
    const mismatchError = () => Object.assign(
      new Error('The signed-in Papilot Connect account changed. Refresh and try again.'),
      { statusCode: 409 },
    );
    const clerkToken = input.clerkToken?.trim() || '';
    const sub = this.decodeJwtSubUnverified(clerkToken);
    const expected = input.expectedUserId?.trim() || '';
    if (!clerkToken || !sub) {
      throw Object.assign(new Error('Sign in to Papilot Connect first.'), { statusCode: 401 });
    }
    const newUserId = sub;
    if (expected && sub !== expected) throw mismatchError();
    const allowedPrevIds = new Set<string>();
    const singlePrev = input.previousUserId?.trim() || '';
    if (singlePrev) allowedPrevIds.add(singlePrev);
    if (Array.isArray(input.previousUserIds)) {
      for (const candidate of input.previousUserIds.slice(0, 8)) {
        if (typeof candidate === 'string' && candidate.trim()) {
          allowedPrevIds.add(candidate.trim());
        }
      }
    }

    const validatePreconditions = () => {
      if (this.isSignOutInProgress()) {
        throw Object.assign(new Error('Sign-out is in progress. Try again in a moment.'), { statusCode: 409 });
      }
      this.assertTokenMatchesActiveSession(clerkToken, newUserId);
      const activeLink = this.store.getLink();
      if (activeLink && !activeLink.revoked && activeLink.cloudUserId && activeLink.cloudUserId !== newUserId) {
        throw mismatchError();
      }
      const currentOwner = this.sync.accountId() ?? this.confirmedBrowserAccountId;
      if (currentOwner && currentOwner !== newUserId) {
        if (!allowedPrevIds.has(currentOwner)) {
          throw mismatchError();
        }
      }
    };

    const startGen = this.accountTransitionGeneration;
    validatePreconditions();
    await this.verifyClerkTokenWithRelay(clerkToken);
    if (this.accountTransitionGeneration !== startGen) {
      throw mismatchError();
    }
    validatePreconditions();

    const currentOwner = this.sync.accountId() ?? this.confirmedBrowserAccountId;
    const isIdentityChange = !currentOwner || currentOwner !== newUserId;
    this.accountTransitionGeneration += 1;
    if (isIdentityChange) {
      this.linkGeneration += 1;
      this.clearBootRetryTimer();
      this.remoteProxy.clearAll();
      this.sync.resetSyncCursor();
    }
    this.confirmedBrowserAccountId = newUserId;
    return { status: this.status(), sync: this.sync.status() };
  }

  assertExpectedAccount(
    expectedUserId: string | undefined,
    opts?: { checkLink?: boolean; checkOAuth?: boolean; checkSync?: boolean; clerkToken?: string },
  ): void {
    const expected = expectedUserId?.trim() || '';
    if (!expected) return;
    const mismatchError = () => Object.assign(
      new Error('The signed-in Papilot Connect account changed. Refresh and try again.'),
      { statusCode: 409 },
    );
    if (opts?.clerkToken) {
      const sub = this.decodeJwtSubUnverified(opts.clerkToken);
      if (sub && sub !== expected) throw mismatchError();
    }
    if (opts?.checkOAuth) {
      const activeOAuthId = this.oauth.getSession().user?.id ?? null;
      if (activeOAuthId && activeOAuthId !== expected) throw mismatchError();
      const pendingClearId = this.oauth.pendingCredentialRemovalAccountId();
      if (!activeOAuthId && pendingClearId && pendingClearId !== expected) throw mismatchError();
    }
    if (opts?.checkLink) {
      // Only validate against the active link; historical pending Relay cleanups belong to their
      // own cloudUserId and must never block a newly signed-in account from signing out.
      const activeLink = this.store.getLink();
      if (activeLink?.cloudUserId && activeLink.cloudUserId !== expected) throw mismatchError();
    }
    if (opts?.checkSync) {
      const syncAccountId = this.sync.accountId();
      if (syncAccountId && syncAccountId !== expected) throw mismatchError();
      const activeOAuthId = this.oauth.getSession().user?.id ?? null;
      if (!activeOAuthId && this.confirmedBrowserAccountId && this.confirmedBrowserAccountId !== expected) {
        throw mismatchError();
      }
    }
  }

  private serializeLinkOp<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.linkOpQueue.then(fn, fn);
    this.linkOpQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  constructor(options: ConnectServiceOptions) {
    this.dataDir = options.dataDir;
    const config = options.config ?? readConnectPublicConfig(process.env);
    const prepared = preserveOrphanLinkBeforeIdentityRegen(options.dataDir, {
      fallbackRelayUrl: config.relayUrl,
      recordUnreadableAsPending: true,
      preReadIdentity: options.preReadIdentity,
      preLinkProbe: options.preLinkProbe,
    });
    if (prepared.identityIoError) {
      throw new ConnectFilesystemError(`Could not read saved identity.json (${prepared.identityIoError}).`);
    }
    if (prepared.pendingWriteError) {
      throw new ConnectFilesystemError(`Could not preserve pending Relay cleanup before regenerating identity.json (${prepared.pendingWriteError}).`);
    }
    if (prepared.clearError) {
      throw new ConnectFilesystemError(`Could not clear orphaned link.json before regenerating identity.json (${prepared.clearError}).`);
    }
    if (prepared.unreadableLinkReason) {
      throw new ConnectFilesystemError(`Could not read saved link.json before regenerating identity.json (${prepared.unreadableLinkReason}).`);
    }
    this.identity = prepared.identity ?? createAndPersistEnvironmentIdentity(options.dataDir);
    this.config = config;
    this.store = prepared.orphaned
      ? new ConnectStore(options.dataDir, { initialLink: null })
      : (options.initialLink !== undefined
        ? new ConnectStore(options.dataDir, { initialLink: options.initialLink })
        : new ConnectStore(options.dataDir));
    this.version = options.version;
    this.label = (options.label || options.env?.PAPILOT_CONNECT_LABEL || process.env.PAPILOT_CONNECT_LABEL || os.hostname() || 'Papilot').trim().slice(0, 64) || 'Papilot';
    this.getLocalOrigin = options.getLocalOrigin;
    this.fetcher = options.fetcher ?? fetch;
    this.settingsStore = options.store ?? null;
    this.settingsGetMemory = options.getMemory ?? (() => null);
    this.settingsSkillLibrary = options.skillLibrary ?? null;
    this.oauth = new ConnectOAuthManager(options.dataDir, this.config, this.fetcher, {
      ...(options.preOAuthProbe ? { preOAuthProbe: options.preOAuthProbe } : {}),
      ...(options.beforeOAuthPersist ? { beforeAccountPersist: (user) => options.beforeOAuthPersist!(user) } : {}),
      ...(options.commitOAuthPersist ? { commitAccountPersist: (user, persistOAuth) => options.commitOAuthPersist!(user, persistOAuth) } : {}),
      onSessionCleared: () => {
        this.accountTransitionGeneration += 1;
        this.linkGeneration += 1;
        this.confirmedBrowserAccountId = null;
        this.clearBootRetryTimer();
        this.remoteProxy.clearAll();
        this.sync.resetSyncCursor();
      },
      onAccountSignedIn: (user, previousUserId) => {
        this.accountTransitionGeneration += 1;
        this.confirmedBrowserAccountId = null;
        // Always revoke the previous account's inbound link/sessions first so a sync cursor
        // write error can never leave the previous account's tunnel active.
        const activeLink = this.store.getLink();
        if (activeLink && activeLink.cloudUserId !== user.id) {
          void this.unlink().catch(() => undefined);
        }
        const syncAccountId = this.sync.accountId();
        if ((previousUserId && previousUserId !== user.id) || (syncAccountId && syncAccountId !== user.id)) {
          this.linkGeneration += 1;
          this.clearBootRetryTimer();
          this.remoteProxy.clearAll();
          try {
            this.sync.resetSyncCursor();
          } catch {
            // In-memory account switch and previous-account unlink already ran.
          }
        }
      },
    });
    this.sync = new SettingsSyncService({
      dataDir: options.dataDir,
      getRelayUrl: () => this.config.relayUrl,
      getDeviceLabel: () => this.label,
      getCloudUserId: () => this.oauth.getSession().user?.id || this.store.getLink()?.cloudUserId || null,
      getStore: () => this.settingsStore,
      getMemory: () => this.settingsGetMemory(),
      getSkillLibrary: () => this.settingsSkillLibrary,
      onServerPreferencesChanged: () => this.onServerPreferencesChanged?.(),
      isSignOutLocked: () => this.isSignOutInProgress(),
      assertSyncAccountAllowed: (accountId, opts) => this.assertSyncAccountAllowed(accountId, opts),
      fetcher: this.fetcher,
    });
    this.remoteProxy = new RemoteEnvironmentProxy({
      getRelayUrl: () => this.config.relayUrl,
      getLocalEnvironmentId: () => this.identity.environmentId,
      isSignOutLocked: () => this.isSignOutInProgress(),
      ...(options.fetcher ? { fetcher: options.fetcher } : {}),
    });
    this.tunnel = options.tunnel ?? new CloudflaredSupervisor(options.dataDir, {
      env: options.env,
      onRecoveryNeeded: () => {
        void this.recoverManagedTunnel().catch(error => {
          console.warn('Papilot Connect tunnel recovery failed:', error instanceof Error ? error.message : String(error));
        });
      },
    });
  }

  bindSettingsSources(sources: {
    store: Store;
    getMemory: () => Memory | null;
    skillLibrary: SkillLibrary;
    onServerPreferencesChanged?: () => void;
  }) {
    this.settingsStore = sources.store;
    this.settingsGetMemory = sources.getMemory;
    this.settingsSkillLibrary = sources.skillLibrary;
    this.onServerPreferencesChanged = sources.onServerPreferencesChanged ?? null;
  }

  buildDescriptor(): ExecutionEnvironmentDescriptor {
    return {
      environmentId: this.identity.environmentId,
      label: this.label,
      platform: { os: platformOs(), arch: platformArch() },
      serverVersion: this.version,
      capabilities: { repositoryIdentity: false },
    };
  }

  tunnelHostname(): string | null {
    const link = this.store.getLink();
    if (!link || link.revoked || !link.endpoint?.httpBaseUrl) return null;
    try {
      const parsed = new URL(link.endpoint.httpBaseUrl);
      if (parsed.protocol !== 'https:') return null;
      return parsed.host.toLowerCase();
    } catch {
      return null;
    }
  }

  /** Lightweight public bootstrap status (avoids invoking tunnel/binary probes on public routes). */
  sessionBootstrapStatus() {
    const link = this.store.getLink();
    return {
      enabled: this.config.enabled,
      environmentId: this.identity.environmentId,
      label: this.label,
      clerkPublishableKey: this.config.clerkPublishableKey,
      clerkJwtTemplate: this.config.clerkJwtTemplate,
      relayUrl: link?.relayUrl || this.config.relayUrl,
      remoteOAuthAvailable: Boolean(this.config.clerkFrontendApiUrl && this.config.clerkOAuthClientId),
    };
  }

  bumpSyncRevision(): void {
    this.syncRevision += 1;
  }

  onSessionRevoked(listener: (sessionId: string | null) => void): () => void {
    return this.store.onSessionRevoked(listener);
  }

  async checkedStatus(): Promise<ConnectStatusSnapshot> {
    await this.tunnel.checkBinary?.();
    return this.status();
  }

  status(): ConnectStatusSnapshot {
    const link = this.store.getLink();
    const hostname = this.tunnelHostname();
    return {
      enabled: this.config.enabled,
      environmentId: this.identity.environmentId,
      label: this.label,
      clerkPublishableKey: this.config.clerkPublishableKey,
      clerkJwtTemplate: this.config.clerkJwtTemplate,
      relayUrl: link?.relayUrl || this.config.relayUrl,
      hostedAppUrl: this.config.hostedAppUrl,
      linked: Boolean(link && !link.revoked),
      linkRevoked: Boolean(link?.revoked),
      cloudUserId: link?.cloudUserId ?? null,
      linkedAt: link?.linkedAt ?? null,
      tunnelUrl: link && !link.revoked ? link.endpoint.httpBaseUrl : null,
      tunnelHostname: hostname,
      activeSessions: this.store.activeSessionCount(),
      tunnel: this.tunnel.status(),
      sync: this.sync.status(),
      syncRevision: this.syncRevision,
    };
  }

  private async relayPost<T>(input: {
    url: string;
    token: string;
    body: unknown;
    timeoutMs?: number;
  }): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? 15_000);
    timer.unref();
    try {
      const response = await this.fetcher(input.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${input.token}`,
        },
        body: JSON.stringify(input.body),
        redirect: 'manual',
        signal: controller.signal,
      });
      const text = await response.text();
      let json: Record<string, unknown> | null = null;
      try { json = text ? JSON.parse(text) as Record<string, unknown> : null; } catch { /* non-json */ }
      if (!response.ok) {
        if (json?.code === 'environment_link_limit_exceeded') {
          throw Object.assign(new Error('Tunnel limit reached. Remove an unused computer in Linked computers and try again.'), {
            statusCode: response.status >= 400 && response.status < 600 ? response.status : 403,
            relayCode: 'environment_link_limit_exceeded',
          });
        }
        const message = typeof json?.message === 'string' ? json.message
          : typeof json?.code === 'string' ? `Relay error: ${json.code}${typeof json.reason === 'string' ? ` (${json.reason})` : ''}`
          : `Relay request failed (${response.status}).`;
        throw Object.assign(new Error(message), {
          statusCode: response.status >= 400 && response.status < 600 ? response.status : 502,
          relayCode: typeof json?.code === 'string' ? json.code : undefined,
        });
      }
      return (json ?? {}) as T;
    } finally {
      clearTimeout(timer);
    }
  }

  private async deleteRelayEnvironmentLink(relayUrl: string, clerkToken: string): Promise<{ ok: true } | { ok: false; error: Error }> {
    try {
      const response = await this.fetcher(`${normalizeRelayIssuer(relayUrl)}/v1/client/environment-links/${encodeURIComponent(this.identity.environmentId)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${clerkToken}` },
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      });
      if (response.ok || response.status === 404) {
        return { ok: true };
      }
      return {
        ok: false,
        error: Object.assign(new Error(`Could not unlink this computer on Papilot Connect (HTTP ${response.status}).`), {
          statusCode: response.status >= 400 && response.status < 600 ? response.status : 502,
        }),
      };
    } catch (error) {
      return {
        ok: false,
        error: Object.assign(
          error instanceof Error ? error : new Error(String(error)),
          { statusCode: 502 },
        ),
      };
    }
  }

  /** Links this Papilot server to the signed-in Clerk user via the live Relay and starts cloudflared. */
  async linkWithClerkToken(input: {
    clerkToken: string;
    managedTunnelsEnabled?: boolean;
    expectedUserId?: string;
  }): Promise<ConnectStatusSnapshot> {
    if (this.isSignOutInProgress()) {
      throw Object.assign(new Error('Sign-out is in progress. Try again in a moment.'), { statusCode: 409 });
    }
    this.assertTokenMatchesActiveOwners(input.clerkToken, input.expectedUserId);
    // Capture generation synchronously BEFORE queueing so any subsequent unlink / sign-out /
    // newer link invalidates this queued operation before it even starts.
    const generation = ++this.linkGeneration;
    return this.serializeLinkOp(async () => {
      if (this.closed || this.isSignOutInProgress() || this.linkGeneration !== generation) return this.status();
      const relayUrl = normalizeSecureRelayUrl(this.config.relayUrl, { allowHttpLocalhost: true });
      if (!relayUrl) {
        throw Object.assign(new Error('Papilot Connect relay URL is not configured.'), { statusCode: 400 });
      }
      const clerkToken = input.clerkToken.trim();
      if (!clerkToken) {
        throw Object.assign(new Error('Sign in with Papilot Connect before linking this computer.'), { statusCode: 401 });
      }
      this.assertTokenMatchesActiveOwners(clerkToken, input.expectedUserId);
      const managedTunnelsEnabled = input.managedTunnelsEnabled !== false;
      const local = parseLocalLoopbackOrigin(this.getLocalOrigin());

      const challengeRes = await this.relayPost<{ challenge: string; expiresAt: string }>({
        url: `${relayUrl}/v1/client/environment-link-challenges`,
        token: clerkToken,
        body: {
          notificationsEnabled: false,
          liveActivitiesEnabled: false,
          managedTunnelsEnabled,
        },
      });
      if (!challengeRes.challenge) {
        throw Object.assign(new Error('Relay did not return a link challenge.'), { statusCode: 502 });
      }
      if (this.closed || this.linkGeneration !== generation) {
        return this.status();
      }
      // Recheck active owners after awaiting challenge and BEFORE provisioning on Relay so
      // an account change during challenge never creates an unnecessary Relay link allocation.
      this.assertTokenMatchesActiveOwners(clerkToken, input.expectedUserId);

      const nowSeconds = Math.floor(Date.now() / 1000);
      const challengeClaims = decodeRelayJwtUnverified(challengeRes.challenge);
      const issuedAt = typeof challengeClaims?.iat === 'number' && Number.isSafeInteger(challengeClaims.iat) && challengeClaims.iat > 0
        ? challengeClaims.iat
        : nowSeconds;
      const descriptor = this.buildDescriptor();
      const proof = signRelayJwt({
        privateKeyPem: this.identity.privateKeyPem,
        typ: RELAY_LINK_PROOF_TYP,
        payload: {
          iss: `t3-env:${descriptor.environmentId}`,
          aud: relayUrl,
          sub: descriptor.environmentId,
          jti: randomUUID(),
          iat: issuedAt,
          exp: issuedAt + 5 * 60,
          challenge: challengeRes.challenge,
          descriptor,
          environmentId: descriptor.environmentId,
          environmentPublicKey: normalizePem(this.identity.publicKeyPem),
          endpoint: {
            httpBaseUrl: local.httpBaseUrl,
            wsBaseUrl: local.wsBaseUrl,
            providerKind: managedTunnelsEnabled ? 'cloudflare_tunnel' : 'manual',
          },
          origin: local.origin,
          scopes: managedTunnelsEnabled ? ['agent_activity_notifications', 'managed_tunnels'] : ['agent_activity_notifications'],
        },
      });

      const linkRes = await this.relayPost<{
        ok: boolean;
        cloudUserId: string;
        environmentId: string;
        endpoint: RelayManagedEndpoint;
        endpointRuntime: RelayManagedEndpointRuntimeConfig | null;
        relayIssuer: string;
        environmentCredential: string;
        cloudMintPublicKey: string;
      }>({
        url: `${relayUrl}/v1/client/environment-links`,
        token: clerkToken,
        body: {
          proof,
          notificationsEnabled: false,
          liveActivitiesEnabled: false,
          managedTunnelsEnabled,
        },
        timeoutMs: 45_000,
      });

      const cloudUserId = typeof linkRes.cloudUserId === 'string' ? linkRes.cloudUserId.trim() : '';
      const environmentCredential = typeof linkRes.environmentCredential === 'string' ? linkRes.environmentCredential.trim() : '';
      const cloudMintPublicKey = typeof linkRes.cloudMintPublicKey === 'string' ? normalizePem(linkRes.cloudMintPublicKey) : '';
      const endpointHttpUrl = normalizeRemoteHttpsBaseUrl(linkRes.endpoint?.httpBaseUrl);
      if (!cloudUserId || !environmentCredential || !cloudMintPublicKey || !endpointHttpUrl) {
        throw Object.assign(new Error('Relay returned an invalid link response.'), { statusCode: 502 });
      }
      let validEd25519 = false;
      try {
        validEd25519 = createPublicKey(cloudMintPublicKey).asymmetricKeyType === 'ed25519';
      } catch {
        validEd25519 = false;
      }
      if (!validEd25519) {
        throw Object.assign(new Error('Relay returned an invalid signing key.'), { statusCode: 502 });
      }

      let ownerMismatchError: Error | null = null;
      try {
        this.assertTokenMatchesActiveOwners(clerkToken, input.expectedUserId);
        this.assertTokenMatchesActiveOwners(clerkToken, cloudUserId);
      } catch (error) {
        ownerMismatchError = error instanceof Error ? error : new Error(String(error));
      }

      if (this.closed || this.isSignOutInProgress() || this.linkGeneration !== generation || ownerMismatchError) {
        // Reconcile the newly provisioned Relay environment inside this serialized operation
        // before any queued unlink or replacement link runs so tunnel quota is never orphaned.
        const deleted = await this.deleteRelayEnvironmentLink(relayUrl, clerkToken);
        if (!deleted.ok) {
          this.pendingRelayUnlinks.set(cloudUserId, {
            relayUrl,
            cloudUserId,
            environmentId: this.identity.environmentId,
            error: deleted.error,
          });
          throw ownerMismatchError ?? deleted.error;
        }
        this.pendingRelayUnlinks.delete(cloudUserId);
        if (ownerMismatchError) throw ownerMismatchError;
        return this.status();
      }

      const persisted: PersistedConnectLink = {
        cloudUserId,
        relayUrl,
        relayIssuer: normalizeRelayIssuer(linkRes.relayIssuer || relayUrl),
        environmentCredential,
        cloudMintPublicKey,
        endpoint: { ...linkRes.endpoint, httpBaseUrl: endpointHttpUrl },
        endpointRuntime: linkRes.endpointRuntime,
        originPort: local.origin.localHttpPort,
        linkedAt: new Date().toISOString(),
        revoked: false,
      };
      this.pendingRelayUnlinks.delete(cloudUserId);
      // Advance linkGeneration on commit so any recovery started against the previous link while
      // this replacement was awaiting Relay can never overwrite or revoke the new link.
      const committedGeneration = ++this.linkGeneration;
      this.clearBootRetryTimer();
      this.store.revokeAllSessions();
      const previousLinkBeforeSave = this.store.getLink();
      try {
        this.store.saveLink(persisted);
      } catch (saveError) {
        // Compensate the newly provisioned Relay allocation immediately if local persistence fails
        // so tunnel quota is never leaked without a cleanup record.
        const deleted = await this.deleteRelayEnvironmentLink(relayUrl, clerkToken);
        if (deleted.ok) {
          // If compensating DELETE also removed a previously linked same-Relay environment,
          // reconcile local link state so the deleted link is not left marked active.
          if (
            previousLinkBeforeSave
            && !previousLinkBeforeSave.revoked
            && normalizeRelayKey(previousLinkBeforeSave.relayUrl) === normalizeRelayKey(relayUrl)
          ) {
            try {
              this.store.clearLink();
            } catch {
              try {
                // clearLink() cleared in-memory linkCache before rmSync threw; persist revoked:true
                // directly from previousLinkBeforeSave so disk status no longer reports linked:true.
                this.store.saveLink({ ...previousLinkBeforeSave, revoked: true });
              } catch {
                // In-memory linkCache remains cleared.
              }
            }
            await this.tunnel.applyConfig(null).catch(() => undefined);
          }
        } else {
          this.pendingRelayUnlinks.set(cloudUserId, {
            relayUrl,
            cloudUserId,
            environmentId: this.identity.environmentId,
            error: deleted.error,
          });
          try {
            upsertPendingUnlink(this.dataDir, {
              environmentId: this.identity.environmentId,
              relayUrl,
              cloudUserId,
              reason: deleted.error.message,
              recordedAt: new Date().toISOString(),
            });
          } catch (pendingError) {
            const saveMsg = saveError instanceof Error ? saveError.message : String(saveError);
            const pendingMsg = pendingError instanceof Error ? pendingError.message : String(pendingError);
            throw new ConnectFilesystemError(
              `${saveMsg} Remote Relay cleanup also failed (${deleted.error.message}) and could not be recorded to pending-unlink.json (${pendingMsg}); remove environment ${this.identity.environmentId} manually in Papilot Connect.`,
            );
          }
        }
        throw saveError;
      }
      await this.tunnel.applyConfig(persisted.endpointRuntime);
      if (!this.closed && this.linkGeneration === committedGeneration && persisted.endpointRuntime?.providerKind === 'cloudflare_tunnel' && persisted.endpointRuntime.tunnelId) {
        void this.registerManagedTunnelRecovery().catch(() => undefined);
      }
      return this.status();
    });
  }

  /** Unlinks this machine locally (and on the Relay when a Clerk token is available) and revokes all remote sessions. */
  async unlink(options?: { clerkToken?: string; expectedUserId?: string }): Promise<ConnectStatusSnapshot> {
    this.assertExpectedAccount(options?.expectedUserId, {
      checkLink: true,
      clerkToken: options?.clerkToken,
    });
    this.accountTransitionGeneration += 1;
    this.linkGeneration += 1;
    this.clearBootRetryTimer();
    const link = this.store.getLink();
    // Synchronously record the Relay cleanup obligation keyed by cloudUserId BEFORE clearing local
    // link state so overlapping unlink calls never drop Relay DELETE and another account's pending
    // cleanup never interferes with a newly signed-in account.
    if (link?.relayUrl) {
      const ownerKey = link.cloudUserId || '';
      const existing = this.pendingRelayUnlinks.get(ownerKey);
      this.pendingRelayUnlinks.set(ownerKey, {
        relayUrl: link.relayUrl,
        cloudUserId: link.cloudUserId,
        environmentId: this.identity.environmentId,
        error: existing?.error ?? null,
      });
    }
    const tokenSub = this.decodeJwtSubUnverified(options?.clerkToken);
    const targetOwnerKey = (link?.cloudUserId || options?.expectedUserId?.trim() || tokenSub || '');
    // Clear link & revoke all remote sessions synchronously so no stale session can authenticate
    // while cloudflared shuts down or while prior Relay operations drain in the queue.
    // Still stop the tunnel and reconcile Relay before surfacing any persistent disk removal error.
    let clearError: unknown = null;
    try {
      this.store.clearLink();
    } catch (error) {
      clearError = error;
    }
    const stopTunnel = this.tunnel.applyConfig(null);
    return this.serializeLinkOp(async () => {
      await stopTunnel;
      let relayCleanupError: Error | null = null;
      const pendingKey = targetOwnerKey
        ? (this.pendingRelayUnlinks.has(targetOwnerKey) ? targetOwnerKey : null)
        : (this.pendingRelayUnlinks.size === 1 ? [...this.pendingRelayUnlinks.keys()][0]! : null);
      const pending = pendingKey !== null ? this.pendingRelayUnlinks.get(pendingKey) ?? null : null;
      if (!this.closed && !this.store.getLink() && pending?.relayUrl && pendingKey !== null) {
        const clerkToken = options?.clerkToken?.trim() || '';
        const tokenMatchesOwner = !pending.cloudUserId || !tokenSub || tokenSub === pending.cloudUserId;
        if (clerkToken && tokenMatchesOwner) {
          const deleted = await this.deleteRelayEnvironmentLink(pending.relayUrl, clerkToken);
          if (deleted.ok) {
            if (this.pendingRelayUnlinks.get(pendingKey) === pending) {
              this.pendingRelayUnlinks.delete(pendingKey);
            }
          } else {
            // Retain and surface EVERY failed Relay unlink (both ordinary and superseded) so
            // orphaned Relay allocations are never silently discarded.
            this.pendingRelayUnlinks.set(pendingKey, {
              relayUrl: pending.relayUrl,
              cloudUserId: pending.cloudUserId,
              environmentId: pending.environmentId,
              error: deleted.error,
            });
            relayCleanupError = deleted.error;
          }
        } else if (pending.error && (targetOwnerKey === pendingKey || !pending.cloudUserId)) {
          relayCleanupError = pending.error;
        }
      }
      if (clearError) throw clearError;
      if (relayCleanupError) throw relayCleanupError;
      return this.status();
    });
  }

  /**
   * Begins an authoritative server-side sign-out teardown and acquires a tracked sign-out hold
   * (`lockId`) that rejects concurrent linking, remote session switching, and sync activation
   * across all tabs until `completeSignOutHold(lockId)` is called (or the 60s safety TTL expires).
   * Always revalidates live server state on retries so reappeared links/sync/sessions are revoked.
   */
  async beginSignOutSession(options?: {
    clerkToken?: string;
    expectedUserId?: string;
    includeOAuth?: boolean;
    steps?: {
      unlinked?: boolean;
      proxyCleared?: boolean;
      syncReset?: boolean;
      oauthSignedOut?: boolean;
    };
  }): Promise<{
    ok: boolean;
    lockId: string;
    steps: {
      unlinked: boolean;
      proxyCleared: boolean;
      syncReset: boolean;
      oauthSignedOut: boolean;
    };
    error: string | null;
  }> {
    this.assertExpectedAccount(options?.expectedUserId, {
      checkLink: true,
      checkOAuth: true,
      checkSync: true,
      clerkToken: options?.clerkToken,
    });
    const lockId = randomUUID();
    const timer = setTimeout(() => {
      this.signOutHolds.delete(lockId);
    }, 60_000);
    timer.unref();
    this.signOutHolds.set(lockId, timer);
    this.accountTransitionGeneration += 1;
    this.linkGeneration += 1;
    this.clearBootRetryTimer();
    // Synchronously invalidate all in-flight syncs (including pending activations and activity
    // uploads) and outbound remote sessions BEFORE awaiting unlink so nothing can commit during
    // or after sign-out.
    this.sync.invalidateInFlight();
    this.remoteProxy.clearAll();

    const expectedUser = options?.expectedUserId?.trim() || this.oauth.getSession().user?.id || this.decodeJwtSubUnverified(options?.clerkToken) || null;
    const steps = {
      unlinked: Boolean(options?.steps?.unlinked),
      proxyCleared: Boolean(options?.steps?.proxyCleared),
      syncReset: Boolean(options?.steps?.syncReset),
      oauthSignedOut: Boolean(options?.steps?.oauthSignedOut),
    };
    const cleanupErrors: Error[] = [];

    // Always revalidate live server state before trusting previously completed step flags so a
    // retry after failed Clerk sign-out tears down any link, session, or sync recreated in between.
    const needsUnlink =
      !steps.unlinked
      || Boolean(this.store.getLink())
      || (expectedUser ? this.pendingRelayUnlinks.has(expectedUser) : this.pendingRelayUnlinks.size > 0);
    if (needsUnlink) {
      steps.unlinked = false;
      try {
        await this.unlink({
          ...(options?.clerkToken ? { clerkToken: options.clerkToken } : {}),
          ...(options?.expectedUserId ? { expectedUserId: options.expectedUserId } : {}),
        });
        steps.unlinked = true;
      } catch (error) {
        cleanupErrors.push(error instanceof Error ? error : new Error(String(error)));
      }
    }
    try {
      this.remoteProxy.clearAll();
      steps.proxyCleared = true;
    } catch (error) {
      steps.proxyCleared = false;
      cleanupErrors.push(error instanceof Error ? error : new Error(String(error)));
    }
    const syncState = this.sync.status();
    const needsSyncReset =
      !steps.syncReset
      || syncState.enabled
      || syncState.version > 0
      || Boolean(this.sync.accountId())
      || Boolean(this.confirmedBrowserAccountId);
    if (needsSyncReset) {
      steps.syncReset = false;
      try {
        this.sync.resetSyncCursor();
        this.confirmedBrowserAccountId = null;
        steps.syncReset = true;
      } catch (error) {
        cleanupErrors.push(error instanceof Error ? error : new Error(String(error)));
      }
    }
    const needsOAuthSignOut = Boolean(options?.includeOAuth) && (
      !steps.oauthSignedOut
      || this.oauth.hasSession()
      || Boolean(this.oauth.pendingCredentialRemovalAccountId())
    );
    if (needsOAuthSignOut) {
      steps.oauthSignedOut = false;
      try {
        await this.oauth.signOut({
          skipHooks: true,
          ...(options?.expectedUserId ? { expectedUserId: options.expectedUserId } : {}),
        });
        steps.oauthSignedOut = true;
      } catch (error) {
        cleanupErrors.push(error instanceof Error ? error : new Error(String(error)));
      }
    } else if (!options?.includeOAuth) {
      steps.oauthSignedOut = true;
    }

    return {
      ok: cleanupErrors.length === 0,
      lockId,
      steps,
      error: cleanupErrors.length > 0 ? cleanupErrors.map(e => e.message).join(' ') : null,
    };
  }

  completeSignOutHold(lockId: string): void {
    const timer = this.signOutHolds.get(lockId);
    if (timer) {
      // Re-enforce teardown invariants while the hold is still active before releasing it.
      this.linkGeneration += 1;
      this.sync.invalidateInFlight();
      this.remoteProxy.clearAll();
      this.confirmedBrowserAccountId = null;
      if (this.sync.status().enabled) {
        try {
          this.sync.resetSyncCursor();
        } catch {
          // Best-effort invariant check on hold release.
        }
      }
      clearTimeout(timer);
      this.signOutHolds.delete(lockId);
    }
  }

  /**
   * Authoritative local OAuth sign-out teardown: establishes a synchronous sign-out lock before
   * awaiting any cleanup so concurrent link requests cannot complete during or after sign-out,
   * isolates every revocation step, and aggregates any cleanup failures.
   */
  async signOutLocalSession(options?: { clerkToken?: string; expectedUserId?: string }): Promise<void> {
    this.signOutLockCount += 1;
    let lockId = '';
    try {
      const result = await this.beginSignOutSession({
        ...(options?.clerkToken ? { clerkToken: options.clerkToken } : {}),
        ...(options?.expectedUserId ? { expectedUserId: options.expectedUserId } : {}),
        includeOAuth: true,
      });
      lockId = result.lockId;
      if (!result.ok) {
        throw Object.assign(new Error(result.error || 'Could not complete sign-out.'), { statusCode: 500 });
      }
    } finally {
      if (lockId) this.completeSignOutHold(lockId);
      this.signOutLockCount = Math.max(0, this.signOutLockCount - 1);
    }
  }

  async startOnBoot(): Promise<void> {
    if (!this.config.enabled || this.closed) return;
    const link = this.store.getLink();
    if (!link || link.revoked || !link.endpointRuntime || link.endpointRuntime.providerKind !== 'cloudflare_tunnel') {
      return;
    }
    await this.reconcileTunnelOnBoot(this.linkGeneration, 0);
  }

  private async reconcileTunnelOnBoot(generation: number, attempt: number): Promise<void> {
    this.clearBootRetryTimer();
    if (!this.config.enabled || this.closed || this.linkGeneration !== generation) return;
    const link = this.store.getLink();
    if (!link || link.revoked || !link.endpointRuntime || link.endpointRuntime.providerKind !== 'cloudflare_tunnel') {
      return;
    }
    // Always reconcile the current loopback port with Relay BEFORE starting cloudflared so
    // an OS-reassigned desktop port can never expose an unrelated process on the previous port.
    try {
      const status = await this.registerManagedTunnelRecovery();
      if (this.closed || this.linkGeneration !== generation) return;
      if (status === 'ready') {
        const latest = this.store.getLink();
        if (latest && !latest.revoked && latest.endpointRuntime?.providerKind === 'cloudflare_tunnel') {
          await this.tunnel.applyConfig(latest.endpointRuntime);
        }
        return;
      }
      if (status === 'recovery_required') {
        await this.recoverManagedTunnel();
        return;
      }
      await this.tunnel.applyConfig(null);
    } catch {
      if (this.closed || this.linkGeneration !== generation) return;
      // Keep the connector stopped while origin reconciliation fails, and retry with backoff.
      await this.tunnel.applyConfig(null).catch(() => undefined);
      const delayMs = Math.min(60_000, 5_000 * 2 ** Math.min(attempt, 4));
      this.bootRetryTimer = setTimeout(() => {
        this.bootRetryTimer = null;
        void this.reconcileTunnelOnBoot(generation, attempt + 1);
      }, delayMs);
      this.bootRetryTimer.unref();
    }
  }

  private signRecoveryProof(link: PersistedConnectLink, input: { action: 'register'; tunnelId: string } | { action: 'recover' }): { proof: string; origin: { localHttpHost: string; localHttpPort: number } } {
    const local = parseLocalLoopbackOrigin(this.getLocalOrigin());
    const nowSeconds = Math.floor(Date.now() / 1000);
    const base = {
      iss: `t3-env:${this.identity.environmentId}`,
      aud: normalizeRelayIssuer(link.relayIssuer || link.relayUrl),
      sub: this.identity.environmentId,
      jti: randomUUID(),
      iat: nowSeconds,
      exp: nowSeconds + 60,
      environmentId: this.identity.environmentId,
      cloudUserId: link.cloudUserId,
      origin: local.origin,
    };
    const payload = input.action === 'register'
      ? { ...base, action: 'register', tunnelId: input.tunnelId }
      : { ...base, action: 'recover' };
    return {
      proof: signRelayJwt({ privateKeyPem: this.identity.privateKeyPem, typ: RELAY_MANAGED_TUNNEL_RECOVERY_TYP, payload }),
      origin: local.origin,
    };
  }

  private matchesCapturedLink(
    captured: PersistedConnectLink,
    latest: PersistedConnectLink | null,
  ): latest is PersistedConnectLink {
    return Boolean(
      latest
      && !latest.revoked
      && latest.environmentCredential === captured.environmentCredential
      && latest.cloudUserId === captured.cloudUserId
      && latest.linkedAt === captured.linkedAt,
    );
  }

  async registerManagedTunnelRecovery(): Promise<'ready' | 'recovery_required' | 'not_linked' | 'revoked'> {
    const link = this.store.getLink();
    if (!link || link.revoked || !link.endpointRuntime?.tunnelId) return 'not_linked';
    const generation = this.linkGeneration;
    const { proof, origin } = this.signRecoveryProof(link, { action: 'register', tunnelId: link.endpointRuntime.tunnelId });
    try {
      const response = await this.relayPost<{ status: 'ready' | 'recovery_required' }>({
        url: `${normalizeRelayIssuer(link.relayUrl)}/v1/environments/${encodeURIComponent(this.identity.environmentId)}/tunnel/recovery`,
        token: link.environmentCredential,
        body: { cloudUserId: link.cloudUserId, tunnelId: link.endpointRuntime.tunnelId, origin, proof },
      });
      const latest = this.store.getLink();
      if (this.closed || this.linkGeneration !== generation || !this.matchesCapturedLink(link, latest)) return 'not_linked';
      if (response.status === 'ready' && latest.originPort !== origin.localHttpPort) {
        this.store.saveLink({ ...latest, originPort: origin.localHttpPort });
      }
      return response.status;
    } catch (error) {
      const latest = this.store.getLink();
      if (this.linkGeneration !== generation || !this.matchesCapturedLink(link, latest)) return 'not_linked';
      if ((error as { statusCode?: number })?.statusCode === 401) {
        // Advance linkGeneration immediately on revocation so any concurrent recovery in flight
        // cannot overwrite `revoked: true` or restart the tunnel after revocation.
        this.linkGeneration += 1;
        this.clearBootRetryTimer();
        let revokePersistError: unknown = null;
        try {
          this.store.markLinkRevoked();
        } catch (persistErr) {
          revokePersistError = persistErr;
        }
        await this.tunnel.applyConfig(null);
        if (revokePersistError) throw revokePersistError;
        return 'revoked';
      }
      throw error;
    }
  }

  async recoverManagedTunnel(): Promise<ConnectStatusSnapshot> {
    const link = this.store.getLink();
    if (!link || link.revoked) return this.status();
    if (this.recoveryInFlight) return this.status();
    const generation = this.linkGeneration;
    this.recoveryInFlight = true;
    try {
      const { proof, origin } = this.signRecoveryProof(link, { action: 'recover' });
      const recovered = await this.relayPost<{
        endpoint: RelayManagedEndpoint;
        endpointRuntime: RelayManagedEndpointRuntimeConfig;
      }>({
        url: `${normalizeRelayIssuer(link.relayUrl)}/v1/environments/${encodeURIComponent(this.identity.environmentId)}/tunnel`,
        token: link.environmentCredential,
        body: { cloudUserId: link.cloudUserId, origin, proof },
        timeoutMs: 30_000,
      });
      const latest = this.store.getLink();
      if (this.closed || this.linkGeneration !== generation || !this.matchesCapturedLink(link, latest)) {
        return this.status();
      }
      const recoveredHttpUrl = normalizeRemoteHttpsBaseUrl(recovered.endpoint?.httpBaseUrl);
      if (!recoveredHttpUrl) {
        throw Object.assign(new Error('Relay returned an invalid tunnel endpoint.'), { statusCode: 502 });
      }
      const updated: PersistedConnectLink = {
        ...latest,
        endpoint: { ...recovered.endpoint, httpBaseUrl: recoveredHttpUrl },
        endpointRuntime: recovered.endpointRuntime,
        originPort: origin.localHttpPort,
        revoked: false,
      };
      this.clearBootRetryTimer();
      this.store.saveLink(updated);
      if (this.closed || this.linkGeneration !== generation || !this.matchesCapturedLink(updated, this.store.getLink())) {
        return this.status();
      }
      await this.tunnel.applyConfig(updated.endpointRuntime);
      return this.status();
    } catch (error) {
      const latest = this.store.getLink();
      if (
        this.linkGeneration === generation
        && this.matchesCapturedLink(link, latest)
        && (error as { statusCode?: number })?.statusCode === 401
      ) {
        this.linkGeneration += 1;
        this.clearBootRetryTimer();
        let revokePersistError: unknown = null;
        try {
          this.store.markLinkRevoked();
        } catch (persistErr) {
          revokePersistError = persistErr;
        }
        await this.tunnel.applyConfig(null);
        if (revokePersistError) throw revokePersistError;
      }
      throw error;
    } finally {
      this.recoveryInFlight = false;
    }
  }

  /** Relay callback: `POST /api/t3-connect/health` */
  answerHealthRequest(body: { proof?: string }): {
    environmentId: string;
    status: 'online';
    descriptor: ExecutionEnvironmentDescriptor;
    checkedAt: string;
    proof: string;
  } {
    const link = this.store.getLink();
    if (!link || link.revoked) {
      throw Object.assign(new Error('Environment is not linked to Papilot Connect.'), { statusCode: 401 });
    }
    if (!body?.proof || typeof body.proof !== 'string') {
      throw Object.assign(new Error('Missing relay health proof.'), { statusCode: 400 });
    }
    const nowMs = Date.now();
    const nowSeconds = Math.floor(nowMs / 1000);
    const verified = verifyRelayJwt<{
      iss: string; aud: string; sub: string; jti: string; iat: number; exp: number;
      environmentId: string; nonce: string; scope: string[];
    }>({
      publicKeyPem: link.cloudMintPublicKey,
      token: body.proof,
      typ: RELAY_HEALTH_REQUEST_TYP,
      issuer: normalizeRelayIssuer(link.relayIssuer || link.relayUrl),
      audience: `t3-env:${this.identity.environmentId}`,
      nowSeconds,
    });
    if (
      !verified.ok ||
      verified.claims.environmentId !== this.identity.environmentId ||
      verified.claims.sub !== link.cloudUserId ||
      typeof verified.claims.nonce !== 'string' || !verified.claims.nonce.trim() ||
      !Array.isArray(verified.claims.scope) || verified.claims.scope.length !== 1 || verified.claims.scope[0] !== 'environment:status' ||
      !hasBoundedCloudProofLifetime({ iat: verified.claims.iat, exp: verified.claims.exp, nowSeconds })
    ) {
      throw Object.assign(new Error('Invalid relay health proof.'), { statusCode: 401 });
    }
    const replayOk = this.store.consumeReplayKeys([
      `health-jti:${sha256Hex(verified.claims.jti)}`,
      `health-nonce:${sha256Hex(verified.claims.nonce)}`,
    ], nowMs);
    if (!replayOk) {
      throw Object.assign(new Error('Replayed relay health proof.'), { statusCode: 401 });
    }

    const descriptor = this.buildDescriptor();
    const checkedAt = new Date(nowMs).toISOString();
    const responseProof = signRelayJwt({
      privateKeyPem: this.identity.privateKeyPem,
      typ: RELAY_HEALTH_RESPONSE_TYP,
      payload: {
        iss: `t3-env:${this.identity.environmentId}`,
        aud: normalizeRelayIssuer(link.relayIssuer || link.relayUrl),
        sub: this.identity.environmentId,
        jti: randomUUID(),
        iat: nowSeconds,
        exp: nowSeconds + 5 * 60,
        environmentId: this.identity.environmentId,
        requestNonce: verified.claims.nonce,
        status: 'online',
        descriptor,
        checkedAt,
      },
    });
    return {
      environmentId: this.identity.environmentId,
      status: 'online',
      descriptor,
      checkedAt,
      proof: responseProof,
    };
  }

  /** Relay callback: `POST /api/t3-connect/mint-credential` */
  mintCredential(body: { proof?: string }): {
    credential: string;
    expiresAt: string;
    proof: string;
  } {
    const link = this.store.getLink();
    if (!link || link.revoked) {
      throw Object.assign(new Error('Environment is not linked to Papilot Connect.'), { statusCode: 401 });
    }
    if (!body?.proof || typeof body.proof !== 'string') {
      throw Object.assign(new Error('Missing relay mint proof.'), { statusCode: 400 });
    }
    const nowMs = Date.now();
    const nowSeconds = Math.floor(nowMs / 1000);
    const verified = verifyRelayJwt<{
      iss: string; aud: string; sub: string; jti: string; iat: number; exp: number;
      environmentId: string; clientProofKeyThumbprint: string; cnf: { jkt: string }; nonce: string; scope: string[];
    }>({
      publicKeyPem: link.cloudMintPublicKey,
      token: body.proof,
      typ: RELAY_MINT_REQUEST_TYP,
      issuer: normalizeRelayIssuer(link.relayIssuer || link.relayUrl),
      audience: `t3-env:${this.identity.environmentId}`,
      nowSeconds,
    });
    if (
      !verified.ok ||
      verified.claims.environmentId !== this.identity.environmentId ||
      verified.claims.sub !== link.cloudUserId ||
      typeof verified.claims.clientProofKeyThumbprint !== 'string' || !verified.claims.clientProofKeyThumbprint.trim() ||
      verified.claims.cnf?.jkt !== verified.claims.clientProofKeyThumbprint ||
      typeof verified.claims.nonce !== 'string' || !verified.claims.nonce.trim() ||
      !Array.isArray(verified.claims.scope) || verified.claims.scope.length !== 1 || verified.claims.scope[0] !== 'environment:connect' ||
      !hasBoundedCloudProofLifetime({ iat: verified.claims.iat, exp: verified.claims.exp, nowSeconds })
    ) {
      throw Object.assign(new Error('Invalid relay mint proof.'), { statusCode: 401 });
    }
    const replayOk = this.store.consumeReplayKeys([
      `mint-jti:${sha256Hex(verified.claims.jti)}`,
      `mint-nonce:${sha256Hex(verified.claims.nonce)}`,
    ], nowMs);
    if (!replayOk) {
      throw Object.assign(new Error('Replayed relay mint proof.'), { statusCode: 401 });
    }

    const issued = this.store.issueBootstrapCredential({
      proofKeyThumbprint: verified.claims.clientProofKeyThumbprint,
      cloudUserId: link.cloudUserId,
      nowMs,
    });
    const responseProof = signRelayJwt({
      privateKeyPem: this.identity.privateKeyPem,
      typ: RELAY_MINT_RESPONSE_TYP,
      payload: {
        iss: `t3-env:${this.identity.environmentId}`,
        aud: normalizeRelayIssuer(link.relayIssuer || link.relayUrl),
        sub: this.identity.environmentId,
        jti: randomUUID(),
        iat: nowSeconds,
        exp: issued.expiresAtSeconds,
        environmentId: this.identity.environmentId,
        clientProofKeyThumbprint: verified.claims.clientProofKeyThumbprint,
        requestNonce: verified.claims.nonce,
        credential: issued.credential,
      },
    });
    return {
      credential: issued.credential,
      expiresAt: issued.expiresAt,
      proof: responseProof,
    };
  }

  /** Redeems a one-time DPoP-bound bootstrap credential for a 1-hour Connect session. */
  redeemBootstrapCredential(input: {
    credential: string;
    dpopProof: string | undefined;
    method: string;
    url: string;
    kind: 'cookie' | 'dpop';
    userAgent?: string;
  }): { token: string; session: ConnectSessionRecord } {
    const link = this.store.getLink();
    if (!link || link.revoked) {
      throw Object.assign(new Error('Environment is not linked to Papilot Connect.'), { statusCode: 401 });
    }
    const nowMs = Date.now();
    const dpop = verifyDpopProof({
      proof: input.dpopProof,
      method: input.method,
      url: input.url,
      nowEpochSeconds: Math.floor(nowMs / 1000),
    });
    if (!dpop.ok) {
      throw Object.assign(new Error(dpop.reason), { statusCode: 401, dpopFailureReason: dpop.code });
    }
    // Validate the bootstrap credential BEFORE recording replay markers so unauthenticated floods
    // with bogus credentials cannot evict legitimate replay entries.
    if (!this.store.peekBootstrapCredential(input.credential, dpop.thumbprint, nowMs)) {
      throw Object.assign(new Error('Connect credential is invalid, expired, or already used.'), { statusCode: 401 });
    }
    const replayKey = `dpop:${sha256Hex(`${dpop.thumbprint}:${dpop.jti}`)}`;
    if (!this.store.consumeReplayKeys([replayKey], nowMs)) {
      throw Object.assign(new Error('DPoP proof replayed.'), { statusCode: 401, dpopFailureReason: 'replay' });
    }
    const consumed = this.store.consumeBootstrapCredential(input.credential, dpop.thumbprint, nowMs);
    if (!consumed) {
      throw Object.assign(new Error('Connect credential is invalid, expired, or already used.'), { statusCode: 401 });
    }
    return this.store.createSession({
      kind: input.kind,
      proofKeyThumbprint: consumed.proofKeyThumbprint,
      cloudUserId: consumed.cloudUserId,
      userAgent: input.userAgent,
      nowMs,
    });
  }

  /** Authenticates an incoming HTTP request arriving over the Cloudflare Tunnel via session cookie or DPoP token. */
  authenticateRequest(
    headers: IncomingHttpHeaders,
    method: string,
    url: string,
    options?: { requireSecureCookie?: boolean },
  ): ConnectSessionRecord | null {
    const link = this.store.getLink();
    if (!link || link.revoked) return null;

    const authHeader = typeof headers.authorization === 'string' ? headers.authorization.trim() : '';
    if (/^DPoP\s+/i.test(authHeader)) {
      const token = authHeader.replace(/^DPoP\s+/i, '').trim();
      const session = this.store.lookupSession(token, 'dpop');
      if (!session || session.cloudUserId !== link.cloudUserId) return null;
      const nowMs = Date.now();
      const dpop = verifyDpopProof({
        proof: typeof headers.dpop === 'string' ? headers.dpop : undefined,
        method,
        url,
        nowEpochSeconds: Math.floor(nowMs / 1000),
        expectedThumbprint: session.proofKeyThumbprint,
        expectedAccessToken: token,
      });
      if (!dpop.ok) return null;
      const replayKey = `dpop:${sha256Hex(`${dpop.thumbprint}:${dpop.jti}`)}`;
      if (!this.store.consumeReplayKeys([replayKey], nowMs)) return null;
      return session;
    }

    const cookieToken = extractConnectCookie(headers, { requireSecure: options?.requireSecureCookie });
    if (cookieToken) {
      const session = this.store.lookupSession(cookieToken, 'cookie');
      return session && session.cloudUserId === link.cloudUserId ? session : null;
    }
    return null;
  }

  async installCloudflared(): Promise<ConnectStatusSnapshot> {
    await this.tunnel.installBinary();
    return this.status();
  }

  revokeAllSessions(): number {
    return this.store.revokeAllSessions();
  }

  private pruneRemoteAuthFlows(nowMs = Date.now()): void {
    for (const [id, flow] of this.remoteAuthFlows) {
      if (flow.expiresAtMs <= nowMs) this.remoteAuthFlows.delete(id);
    }
    while (this.remoteAuthFlows.size >= 32) {
      const oldest = this.remoteAuthFlows.keys().next().value;
      if (!oldest) break;
      this.remoteAuthFlows.delete(oldest);
    }
  }

  /**
   * Starts a DPoP-bound RFC 8628 Clerk OAuth Device Flow for browsers visiting a remote
   * tunnel origin (e.g. `https://relay-*.papilot.app`) where production `clerk.papilot.ai`
   * browser JS cannot run directly. Ephemeral in memory only; never persisted to host disk.
   */
  async startRemoteBrowserAuth(input: {
    dpopProof: string | undefined;
    method: string;
    url: string;
  }): Promise<{
    flowId: string;
    userCode: string;
    verificationUri: string;
    verificationUriComplete: string;
    expiresAt: string;
    intervalSeconds: number;
  }> {
    const link = this.store.getLink();
    if (!link || link.revoked) {
      throw Object.assign(new Error('Environment is not linked to Papilot Connect.'), { statusCode: 401 });
    }
    const frontendApiUrl = this.config.clerkFrontendApiUrl.replace(/\/+$/, '');
    const clientId = this.config.clerkOAuthClientId.trim();
    if (!frontendApiUrl || !clientId) {
      throw Object.assign(new Error('Papilot Connect OAuth is not configured. Set PAPILOT_CLERK_OAUTH_CLIENT_ID in .env.'), { statusCode: 400 });
    }
    const nowMs = Date.now();
    const dpop = verifyDpopProof({
      proof: input.dpopProof,
      method: input.method,
      url: input.url,
      nowEpochSeconds: Math.floor(nowMs / 1000),
    });
    if (!dpop.ok) {
      throw Object.assign(new Error(dpop.reason), { statusCode: 401, dpopFailureReason: dpop.code });
    }
    const replayKey = `remote-auth-dpop:${sha256Hex(`${dpop.thumbprint}:${dpop.jti}`)}`;
    if (!this.store.consumeReplayKeys([replayKey], nowMs)) {
      throw Object.assign(new Error('DPoP proof replayed.'), { statusCode: 401, dpopFailureReason: 'replay' });
    }

    this.pruneRemoteAuthFlows(nowMs);
    const body = new URLSearchParams({
      client_id: clientId,
      scope: 'openid profile email',
    });
    const res = await this.fetcher(`${frontendApiUrl}/oauth/device_authorization`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
    const payload = (await res.json().catch(() => ({}))) as {
      device_code?: string;
      user_code?: string;
      verification_uri?: string;
      verification_uri_complete?: string;
      expires_in?: number;
      interval?: number;
      error_description?: string;
    };
    if (!res.ok || !payload.device_code || !payload.user_code || !payload.verification_uri) {
      throw Object.assign(new Error(payload.error_description || `Could not start sign-in (HTTP ${res.status}).`), { statusCode: 502 });
    }
    const flowId = randomUUID();
    const expiresInSeconds = typeof payload.expires_in === 'number' && payload.expires_in > 0 ? payload.expires_in : 600;
    const intervalSeconds = typeof payload.interval === 'number' && payload.interval > 0 ? payload.interval : 5;
    const expiresAtMs = Date.now() + expiresInSeconds * 1000;
    this.remoteAuthFlows.set(flowId, {
      flowId,
      deviceCode: payload.device_code,
      browserThumbprint: dpop.thumbprint,
      expiresAtMs,
      intervalSeconds,
    });
    return {
      flowId,
      userCode: payload.user_code,
      verificationUri: payload.verification_uri,
      verificationUriComplete: payload.verification_uri_complete || payload.verification_uri,
      expiresAt: new Date(expiresAtMs).toISOString(),
      intervalSeconds,
    };
  }

  /**
   * Polls a DPoP-bound remote browser device flow; once approved by the user, exchanges the
   * ephemeral Clerk OAuth token with Relay (verifying account ownership of this environment)
   * to obtain a one-time bootstrap credential bound to the browser's DPoP thumbprint.
   */
  async pollRemoteBrowserAuth(input: {
    flowId: string;
    dpopProof: string | undefined;
    method: string;
    url: string;
  }): Promise<
    | { status: 'pending'; intervalSeconds: number }
    | { status: 'authorized'; credential: string; expiresAt: string }
    | { status: 'expired' | 'denied'; error: string }
  > {
    const link = this.store.getLink();
    if (!link || link.revoked) {
      throw Object.assign(new Error('Environment is not linked to Papilot Connect.'), { statusCode: 401 });
    }
    const frontendApiUrl = this.config.clerkFrontendApiUrl.replace(/\/+$/, '');
    const clientId = this.config.clerkOAuthClientId.trim();
    if (!frontendApiUrl || !clientId) {
      throw Object.assign(new Error('Papilot Connect OAuth is not configured. Set PAPILOT_CLERK_OAUTH_CLIENT_ID in .env.'), { statusCode: 400 });
    }
    const nowMs = Date.now();
    this.pruneRemoteAuthFlows(nowMs);
    const flow = this.remoteAuthFlows.get(input.flowId);
    if (!flow) {
      return { status: 'expired', error: 'Sign-in code expired. Start again.' };
    }
    const dpop = verifyDpopProof({
      proof: input.dpopProof,
      method: input.method,
      url: input.url,
      nowEpochSeconds: Math.floor(nowMs / 1000),
      expectedThumbprint: flow.browserThumbprint,
    });
    if (!dpop.ok) {
      throw Object.assign(new Error(dpop.reason), { statusCode: 401, dpopFailureReason: dpop.code });
    }
    const replayKey = `remote-auth-dpop:${sha256Hex(`${dpop.thumbprint}:${dpop.jti}`)}`;
    if (!this.store.consumeReplayKeys([replayKey], nowMs)) {
      throw Object.assign(new Error('DPoP proof replayed.'), { statusCode: 401, dpopFailureReason: 'replay' });
    }
    if (flow.expiresAtMs <= nowMs) {
      this.remoteAuthFlows.delete(input.flowId);
      return { status: 'expired', error: 'Sign-in code expired. Start again.' };
    }

    const tokenBody = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: flow.deviceCode,
      client_id: clientId,
    });
    const tokenRes = await this.fetcher(`${frontendApiUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: tokenBody.toString(),
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
    const tokenData = (await tokenRes.json().catch(() => ({}))) as {
      access_token?: string;
      error?: string;
      error_description?: string;
    };
    if (!tokenRes.ok) {
      if (tokenData.error === 'authorization_pending') {
        return { status: 'pending', intervalSeconds: flow.intervalSeconds };
      }
      if (tokenData.error === 'slow_down') {
        flow.intervalSeconds = Math.min(30, flow.intervalSeconds + 5);
        return { status: 'pending', intervalSeconds: flow.intervalSeconds };
      }
      this.remoteAuthFlows.delete(input.flowId);
      if (tokenData.error === 'access_denied') {
        return { status: 'denied', error: 'Sign-in was cancelled.' };
      }
      return { status: 'expired', error: tokenData.error_description || 'Sign-in code expired. Start again.' };
    }
    if (!tokenData.access_token) {
      this.remoteAuthFlows.delete(input.flowId);
      return { status: 'expired', error: 'Clerk did not return an access token.' };
    }
    // Consume the flow immediately so it cannot be replayed.
    this.remoteAuthFlows.delete(input.flowId);

    // Ask Relay to verify the signed-in user owns this environment using an ephemeral DPoP keypair
    // whose thumbprint matches Relay's DPoP binding requirement, then verify & consume the
    // Relay-minted credential locally and issue a one-time bootstrap credential bound to the
    // browser's own DPoP thumbprint.
    const relayBase = normalizeRelayIssuer(link.relayUrl || this.config.relayUrl);
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const ephemeralPrivPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const rawJwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
    const ephemeralPubJwk: DpopPublicJwk = {
      kty: 'EC',
      crv: 'P-256',
      x: String(rawJwk.x || ''),
      y: String(rawJwk.y || ''),
    };
    const ephemeralThumbprint = computeDpopJwkThumbprint(ephemeralPubJwk);

    const dpopTokenUrl = `${relayBase}/v1/client/dpop-token`;
    const dpopTokenProof = signDpopProof({
      privateKeyPem: ephemeralPrivPem,
      publicJwk: ephemeralPubJwk,
      method: 'POST',
      url: dpopTokenUrl,
    });
    const exchangeForm = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      subject_token: tokenData.access_token,
      subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
      requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      resource: relayBase,
      scope: 'environment:connect',
      client_id: 't3-web',
    });
    const exchangeRes = await this.fetcher(dpopTokenUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        dpop: dpopTokenProof,
      },
      body: exchangeForm.toString(),
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
    });
    const exchangeData = (await exchangeRes.json().catch(() => ({}))) as { access_token?: string; message?: string };
    if (!exchangeRes.ok || !exchangeData.access_token) {
      return { status: 'denied', error: exchangeData.message || 'Sign-in could not be verified with Papilot Connect.' };
    }

    const connectUrl = `${relayBase}/v1/environments/${encodeURIComponent(this.identity.environmentId)}/connect`;
    const connectProof = signDpopProof({
      privateKeyPem: ephemeralPrivPem,
      publicJwk: ephemeralPubJwk,
      method: 'POST',
      url: connectUrl,
      accessToken: exchangeData.access_token,
    });
    const connectRes = await this.fetcher(connectUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `DPoP ${exchangeData.access_token}`,
        dpop: connectProof,
      },
      body: JSON.stringify({ clientProofKeyThumbprint: ephemeralThumbprint }),
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
    });
    const connectData = (await connectRes.json().catch(() => ({}))) as { credential?: string; expiresAt?: string; message?: string };
    if (!connectRes.ok || !connectData.credential) {
      return {
        status: 'denied',
        error: connectData.message || 'This account does not have access to this computer.',
      };
    }

    // Consume the Relay-minted credential bound to our ephemeral keypair to prove Relay verified
    // account ownership and minted it against this host, then re-bind a fresh one-time bootstrap
    // credential strictly to the requesting browser's DPoP thumbprint.
    const latestLink = this.store.getLink();
    const verifyNowMs = Date.now();
    const consumed = this.store.consumeBootstrapCredential(connectData.credential, ephemeralThumbprint, verifyNowMs);
    if (!latestLink || latestLink.revoked || !consumed || consumed.cloudUserId !== latestLink.cloudUserId) {
      return {
        status: 'denied',
        error: 'This account does not have access to this computer.',
      };
    }
    const browserBound = this.store.issueBootstrapCredential({
      proofKeyThumbprint: flow.browserThumbprint,
      cloudUserId: consumed.cloudUserId,
      nowMs: verifyNowMs,
    });
    return {
      status: 'authorized',
      credential: browserBound.credential,
      expiresAt: browserBound.expiresAt,
    };
  }

  cancelRemoteBrowserAuth(input: {
    flowId: string;
    dpopProof: string | undefined;
    method: string;
    url: string;
  }): void {
    const flow = this.remoteAuthFlows.get(input.flowId);
    if (!flow) return;
    const dpop = verifyDpopProof({
      proof: input.dpopProof,
      method: input.method,
      url: input.url,
      nowEpochSeconds: Math.floor(Date.now() / 1000),
      expectedThumbprint: flow.browserThumbprint,
    });
    if (dpop.ok) {
      this.remoteAuthFlows.delete(input.flowId);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.accountTransitionGeneration += 1;
    this.linkGeneration += 1;
    this.clearBootRetryTimer();
    this.oauth.invalidateInFlight();
    this.sync.invalidateInFlight();
    for (const timer of this.signOutHolds.values()) clearTimeout(timer);
    this.signOutHolds.clear();
    this.remoteAuthFlows.clear();
    this.remoteProxy.clearAll();
    await this.tunnel.close();
  }
}
