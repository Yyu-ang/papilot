import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  formatRemoteEnvCookie,
  parseRemoteEnvCookie,
  shouldProxyToRemote,
  validateRemoteProxyRequestUrl,
} from './remote-proxy.ts';
import {
  CONNECT_SESSION_COOKIE_PLAIN,
  CONNECT_SESSION_COOKIE_SECURE,
  extractConnectCookie,
  type ConnectService,
} from './service.ts';
import { isConnectTunnelRequest, isLocalRequest } from '../security.ts';

function requestIsHttps(request: FastifyRequest, tunnelHost: string | null): boolean {
  if (isConnectTunnelRequest(request.headers, request.raw.socket.remoteAddress, tunnelHost)) return true;
  const proto = String(request.headers['x-forwarded-proto'] || '').split(',')[0]?.trim().toLowerCase();
  return proto === 'https';
}

function externalRequestUrl(request: FastifyRequest, tunnelHost: string | null): string {
  const isTunnel = isConnectTunnelRequest(request.headers, request.raw.socket.remoteAddress, tunnelHost);
  const proto = isTunnel || requestIsHttps(request, tunnelHost) ? 'https' : 'http';
  const host = (isTunnel && tunnelHost) ? tunnelHost : (request.headers.host || '127.0.0.1');
  return `${proto}://${host}${request.url}`;
}

function formatSessionCookie(name: string, value: string, options: { secure: boolean; expiresAtMs?: number; clear?: boolean }): string {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (options.secure) parts.push('Secure');
  if (options.clear) parts.push('Max-Age=0', 'Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  else if (options.expiresAtMs !== undefined) parts.push(`Expires=${new Date(options.expiresAtMs).toUTCString()}`);
  return parts.join('; ');
}

const PUBLIC_CONNECT_BODY_LIMIT = 64 * 1024;
const remoteProxiedRequests = new WeakSet<FastifyRequest>();

export function isRemoteProxiedRequest(request: FastifyRequest): boolean {
  return remoteProxiedRequests.has(request);
}

export async function registerConnectRoutes(
  app: FastifyInstance,
  connect: ConnectService,
  csrf: string,
  getLocalPort: () => number,
) {
  // Public tunnel endpoints run inside a rate-limited Fastify scope so internet floods
  // cannot exhaust memory or CPU on the host machine.
  await app.register(async publicConnect => {
    publicConnect.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_request, body, done) => {
      try {
        const params = new URLSearchParams(typeof body === 'string' ? body : body.toString('utf8'));
        const parsed: Record<string, string> = {};
        for (const [key, value] of params.entries()) parsed[key] = value;
        done(null, parsed);
      } catch (error) {
        done(error as Error);
      }
    });

    await publicConnect.register(rateLimit, {
      max: 60,
      timeWindow: 60_000,
      keyGenerator: request => {
        const link = connect.store.getLink();
        const isCloudflareTunnel =
          link?.endpoint.providerKind === 'cloudflare_tunnel' &&
          isConnectTunnelRequest(request.headers, request.raw.socket.remoteAddress, connect.tunnelHostname());
        if (isCloudflareTunnel) {
          const cfIp = typeof request.headers['cf-connecting-ip'] === 'string' ? request.headers['cf-connecting-ip'].trim() : '';
          if (cfIp) return cfIp;
        }
        return request.ip || 'connect-public';
      },
    });

    // Relay-authenticated tunnel health check (mutual Ed25519 JWT + replay guard).
    publicConnect.post('/api/t3-connect/health', { config: { csrf: false }, bodyLimit: PUBLIC_CONNECT_BODY_LIMIT }, async (request, reply) => {
      reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
      return connect.answerHealthRequest((request.body || {}) as { proof?: string });
    });

    // Relay-authenticated one-time DPoP bootstrap credential minting.
    publicConnect.post('/api/t3-connect/mint-credential', { config: { csrf: false }, bodyLimit: PUBLIC_CONNECT_BODY_LIMIT }, async (request, reply) => {
      reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
      return connect.mintCredential((request.body || {}) as { proof?: string });
    });

    // Public bootstrap probe so browsers opening a tunnel URL know whether Connect sign-in is required.
    publicConnect.get('/api/connect/session', async (request, reply) => {
      reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
      const tunnelHost = connect.tunnelHostname();
      const remote = isConnectTunnelRequest(request.headers, request.raw.socket.remoteAddress, tunnelHost);
      const fullUrl = externalRequestUrl(request, tunnelHost);
      const session = remote ? connect.authenticateRequest(request.headers, request.method, fullUrl, { requireSecureCookie: true }) : null;
      const status = connect.sessionBootstrapStatus();
      return {
        authenticated: remote ? Boolean(session) : true,
        remote,
        enabled: status.enabled,
        environmentId: status.environmentId,
        label: status.label,
        clerkPublishableKey: status.clerkPublishableKey,
        clerkJwtTemplate: status.clerkJwtTemplate,
        relayUrl: status.relayUrl,
        remoteOAuthAvailable: status.remoteOAuthAvailable,
        expiresAt: session ? new Date(session.expiresAtMs).toISOString() : null,
      };
    });

    // DPoP-bound RFC 8628 Device Flow for browsers visiting production `*.papilot.app` tunnel URLs.
    publicConnect.post('/api/connect/remote-auth/start', { config: { csrf: false }, bodyLimit: PUBLIC_CONNECT_BODY_LIMIT }, async (request, reply) => {
      reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
      const tunnelHost = connect.tunnelHostname();
      const fullUrl = externalRequestUrl(request, tunnelHost);
      try {
        return await connect.startRemoteBrowserAuth({
          dpopProof: typeof request.headers.dpop === 'string' ? request.headers.dpop : undefined,
          method: request.method,
          url: fullUrl,
        });
      } catch (error) {
        const err = error as Error & { statusCode?: number; dpopFailureReason?: string };
        if (err.dpopFailureReason) reply.header('WWW-Authenticate', 'DPoP');
        return reply.code(err.statusCode || 401).send({ error: err.message });
      }
    });

    publicConnect.post('/api/connect/remote-auth/poll', { config: { csrf: false }, bodyLimit: PUBLIC_CONNECT_BODY_LIMIT }, async (request, reply) => {
      reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
      const body = (request.body || {}) as { flowId?: string };
      const flowId = typeof body.flowId === 'string' ? body.flowId.trim() : '';
      if (!flowId) return reply.code(400).send({ error: 'Missing device authorization flow ID.' });
      const tunnelHost = connect.tunnelHostname();
      const fullUrl = externalRequestUrl(request, tunnelHost);
      try {
        return await connect.pollRemoteBrowserAuth({
          flowId,
          dpopProof: typeof request.headers.dpop === 'string' ? request.headers.dpop : undefined,
          method: request.method,
          url: fullUrl,
        });
      } catch (error) {
        const err = error as Error & { statusCode?: number; dpopFailureReason?: string };
        if (err.dpopFailureReason) reply.header('WWW-Authenticate', 'DPoP');
        return reply.code(err.statusCode || 401).send({ error: err.message });
      }
    });

    publicConnect.post('/api/connect/remote-auth/cancel', { config: { csrf: false }, bodyLimit: PUBLIC_CONNECT_BODY_LIMIT }, async (request, reply) => {
      reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
      const body = (request.body || {}) as { flowId?: string };
      const flowId = typeof body.flowId === 'string' ? body.flowId.trim() : '';
      if (flowId) {
        const tunnelHost = connect.tunnelHostname();
        const fullUrl = externalRequestUrl(request, tunnelHost);
        connect.cancelRemoteBrowserAuth({
          flowId,
          dpopProof: typeof request.headers.dpop === 'string' ? request.headers.dpop : undefined,
          method: request.method,
          url: fullUrl,
        });
      }
      return { ok: true };
    });

    // Redeems a one-time DPoP-bound bootstrap credential into a 1-hour HttpOnly browser session cookie.
    publicConnect.post('/api/connect/session', { config: { csrf: false }, bodyLimit: PUBLIC_CONNECT_BODY_LIMIT }, async (request, reply) => {
      reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
      const body = (request.body || {}) as { credential?: string };
      const credential = typeof body.credential === 'string' ? body.credential.trim() : '';
      if (!credential) {
        return reply.code(400).send({ error: 'Missing Connect bootstrap credential.' });
      }
      const tunnelHost = connect.tunnelHostname();
      const fullUrl = externalRequestUrl(request, tunnelHost);
      try {
        const { token, session } = connect.redeemBootstrapCredential({
          credential,
          dpopProof: typeof request.headers.dpop === 'string' ? request.headers.dpop : undefined,
          method: request.method,
          url: fullUrl,
          kind: 'cookie',
          userAgent: typeof request.headers['user-agent'] === 'string' ? request.headers['user-agent'] : undefined,
        });
        const secure = requestIsHttps(request, tunnelHost);
        const cookieName = secure ? CONNECT_SESSION_COOKIE_SECURE : CONNECT_SESSION_COOKIE_PLAIN;
        reply.header('Set-Cookie', formatSessionCookie(cookieName, token, { secure, expiresAtMs: session.expiresAtMs }));
        return {
          authenticated: true,
          expiresAt: new Date(session.expiresAtMs).toISOString(),
          csrf,
        };
      } catch (error) {
        const err = error as Error & { statusCode?: number; dpopFailureReason?: string };
        if (err.dpopFailureReason) reply.header('WWW-Authenticate', 'DPoP');
        return reply.code(err.statusCode || 401).send({ error: err.message });
      }
    });

    // Revokes the current Connect browser session cookie and clears client session state.
    publicConnect.post('/api/connect/logout', { config: { csrf: false }, bodyLimit: PUBLIC_CONNECT_BODY_LIMIT }, async (request, reply) => {
      const tunnelHost = connect.tunnelHostname();
      const secure = requestIsHttps(request, tunnelHost);
      const token = extractConnectCookie(request.headers, { requireSecure: secure });
      if (token) connect.store.revokeSessionByToken(token);
      reply.header('Set-Cookie', [
        formatSessionCookie(CONNECT_SESSION_COOKIE_SECURE, '', { secure: true, clear: true }),
        formatSessionCookie(CONNECT_SESSION_COOKIE_PLAIN, '', { secure: false, clear: true }),
      ]);
      if (secure) reply.header('Clear-Site-Data', '"cookies", "storage", "cache"');
      return { ok: true };
    });

    // T3-compatible RFC 8693 DPoP token exchange endpoint for non-browser / mobile DPoP clients.
    publicConnect.post('/oauth/token', { config: { csrf: false }, bodyLimit: PUBLIC_CONNECT_BODY_LIMIT }, async (request, reply) => {
      reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
      const body = (request.body || {}) as Record<string, unknown>;
      const subjectToken = typeof body.subject_token === 'string' ? body.subject_token.trim() : '';
      if (!subjectToken) {
        return reply.code(400).send({ error: 'invalid_request', error_description: 'Missing subject_token.' });
      }
      const tunnelHost = connect.tunnelHostname();
      const fullUrl = externalRequestUrl(request, tunnelHost);
      try {
        const { token, session } = connect.redeemBootstrapCredential({
          credential: subjectToken,
          dpopProof: typeof request.headers.dpop === 'string' ? request.headers.dpop : undefined,
          method: request.method,
          url: fullUrl,
          kind: 'dpop',
          userAgent: typeof request.headers['user-agent'] === 'string' ? request.headers['user-agent'] : undefined,
        });
        const expiresIn = Math.max(1, Math.floor((session.expiresAtMs - Date.now()) / 1000));
        return {
          access_token: token,
          token_type: 'DPoP',
          expires_in: expiresIn,
          scope: 'environment:connect',
        };
      } catch (error) {
        const err = error as Error & { statusCode?: number; dpopFailureReason?: string };
        reply.header('WWW-Authenticate', 'DPoP');
        return reply.code(err.statusCode || 401).send({
          error: 'invalid_grant',
          error_description: err.message,
          ...(err.dpopFailureReason ? { dpopFailureReason: err.dpopFailureReason } : {}),
        });
      }
    });
  });

  let remoteSwitchGeneration = 0;

  const assertLocalRequest = (request: FastifyRequest) => {
    if (
      isConnectTunnelRequest(request.headers, request.raw.socket.remoteAddress, connect.tunnelHostname()) ||
      !isLocalRequest(request.headers, getLocalPort())
    ) {
      throw Object.assign(new Error('Device sign-in is only available from the local workspace.'), { statusCode: 403 });
    }
  };

  // Authenticated management routes for the Papilot UI.
  app.get('/api/connect/status', async () => connect.checkedStatus());

  app.get('/api/connect/oauth/session', async (request, reply) => {
    assertLocalRequest(request);
    reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
    return connect.oauth.getSession();
  });

  app.post('/api/connect/oauth/device/start', async (request, reply) => {
    assertLocalRequest(request);
    reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
    return connect.oauth.startDeviceAuthorization();
  });

  app.post('/api/connect/oauth/device/poll', async (request, reply) => {
    assertLocalRequest(request);
    reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
    const body = (request.body || {}) as { flowId?: string };
    const flowId = typeof body.flowId === 'string' ? body.flowId.trim() : '';
    if (!flowId) return reply.code(400).send({ error: 'Missing device authorization flow ID.' });
    return connect.oauth.pollDeviceAuthorization(flowId);
  });

  app.post('/api/connect/oauth/device/cancel', async request => {
    assertLocalRequest(request);
    const body = (request.body || {}) as { flowId?: string };
    if (typeof body.flowId === 'string' && body.flowId.trim()) {
      connect.oauth.cancelDeviceAuthorization(body.flowId.trim());
    }
    return { ok: true };
  });

  app.post('/api/connect/oauth/token', async (request, reply) => {
    assertLocalRequest(request);
    reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
    const body = (request.body || {}) as { expectedUserId?: string };
    const expectedUserId = typeof body.expectedUserId === 'string' ? body.expectedUserId.trim() : '';
    const sessionUserId = connect.oauth.getSession().user?.id ?? null;
    if (expectedUserId && sessionUserId !== expectedUserId) {
      throw Object.assign(
        new Error('The signed-in Papilot Connect account changed. Refresh and try again.'),
        { statusCode: 409 },
      );
    }
    const token = await connect.oauth.getAccessToken();
    const afterUserId = connect.oauth.getSession().user?.id ?? null;
    if (expectedUserId && afterUserId !== expectedUserId) {
      throw Object.assign(
        new Error('The signed-in Papilot Connect account changed. Refresh and try again.'),
        { statusCode: 409 },
      );
    }
    return { token };
  });

  app.post('/api/connect/oauth/sign-out', async (request, reply) => {
    assertLocalRequest(request);
    const body = (request.body || {}) as { expectedUserId?: string };
    const expectedUserId = typeof body.expectedUserId === 'string' ? body.expectedUserId.trim() : '';
    connect.assertExpectedAccount(expectedUserId || undefined, {
      checkLink: true,
      checkOAuth: true,
      checkSync: true,
    });
    remoteSwitchGeneration += 1;
    reply.header('Set-Cookie', formatRemoteEnvCookie(null));
    const activeLink = connect.store.getLink();
    const sessionUserId = connect.oauth.getSession().user?.id ?? null;
    const needsRelayToken = Boolean(activeLink || connect.hasPendingRelayUnlinkFor(sessionUserId));
    const canUseOAuthToken = Boolean(
      needsRelayToken
      && connect.oauth.hasSession()
      && (!expectedUserId || sessionUserId === expectedUserId),
    );
    const clerkToken = canUseOAuthToken
      ? await connect.oauth.getAccessToken().catch(() => undefined)
      : undefined;
    if (expectedUserId && clerkToken) {
      connect.assertExpectedAccount(expectedUserId, { clerkToken, checkOAuth: true });
    }
    await connect.signOutLocalSession({
      ...(clerkToken ? { clerkToken } : {}),
      ...(expectedUserId ? { expectedUserId } : {}),
    });
    return { ok: true };
  });

  app.post('/api/connect/sign-out', async (request, reply) => {
    assertLocalRequest(request);
    reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
    const body = (request.body || {}) as {
      phase?: 'begin' | 'complete';
      lockId?: string;
      clerkToken?: string;
      expectedUserId?: string;
      includeOAuth?: boolean;
      steps?: {
        unlinked?: boolean;
        proxyCleared?: boolean;
        syncReset?: boolean;
        oauthSignedOut?: boolean;
      };
    };
    if (body.phase === 'complete') {
      if (typeof body.lockId === 'string' && body.lockId.trim()) {
        connect.completeSignOutHold(body.lockId.trim());
      }
      return { ok: true };
    }
    const expectedUserId = typeof body.expectedUserId === 'string' ? body.expectedUserId.trim() : '';
    let clerkToken = typeof body.clerkToken === 'string' ? body.clerkToken.trim() : '';
    connect.assertExpectedAccount(expectedUserId || undefined, {
      checkLink: true,
      checkOAuth: true,
      checkSync: true,
      clerkToken: clerkToken || undefined,
    });
    remoteSwitchGeneration += 1;
    if (!clerkToken && body.includeOAuth && connect.oauth.hasSession()) {
      const sessionUserId = connect.oauth.getSession().user?.id ?? null;
      const needsRelayToken = Boolean(connect.store.getLink() || connect.hasPendingRelayUnlinkFor(sessionUserId));
      if (needsRelayToken && (!expectedUserId || sessionUserId === expectedUserId)) {
        clerkToken = await connect.oauth.getAccessToken().catch(() => '');
      }
    }
    if (expectedUserId && clerkToken) {
      connect.assertExpectedAccount(expectedUserId, { clerkToken, checkOAuth: true });
    }
    reply.header('Set-Cookie', formatRemoteEnvCookie(null));
    return connect.beginSignOutSession({
      ...(clerkToken ? { clerkToken } : {}),
      ...(expectedUserId ? { expectedUserId } : {}),
      includeOAuth: body.includeOAuth === true,
      steps: body.steps,
    });
  });

  app.post('/api/connect/oauth/user', async (request, reply) => {
    assertLocalRequest(request);
    reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
    const body = (request.body || {}) as { expectedUserId?: string; name?: string; email?: string; imageUrl?: string };
    const expectedUserId = typeof body.expectedUserId === 'string' ? body.expectedUserId.trim() : '';
    if (!expectedUserId) {
      throw Object.assign(new Error('Sign in to Papilot Connect first.'), { statusCode: 400 });
    }
    connect.assertExpectedAccount(expectedUserId, { checkOAuth: true });
    const user = connect.oauth.updateCachedUser({
      ...(typeof body.name === 'string' ? { name: body.name } : {}),
      ...(typeof body.email === 'string' ? { email: body.email } : {}),
      ...(typeof body.imageUrl === 'string' ? { imageUrl: body.imageUrl } : {}),
    }, expectedUserId);
    return { user };
  });

  app.post('/api/connect/link', async request => {
    assertLocalRequest(request);
    const body = (request.body || {}) as { clerkToken?: string; managedTunnelsEnabled?: boolean; expectedUserId?: string };
    const expectedUserId = typeof body.expectedUserId === 'string' ? body.expectedUserId.trim() : '';
    let clerkToken = typeof body.clerkToken === 'string' ? body.clerkToken.trim() : '';
    if (expectedUserId) {
      connect.assertExpectedAccount(expectedUserId, { checkOAuth: !clerkToken && connect.oauth.hasSession(), clerkToken: clerkToken || undefined });
    }
    if (!clerkToken && connect.oauth.hasSession()) {
      clerkToken = await connect.oauth.getAccessToken();
    }
    return connect.linkWithClerkToken({
      clerkToken,
      managedTunnelsEnabled: body.managedTunnelsEnabled,
      ...(expectedUserId ? { expectedUserId } : {}),
    });
  });

  app.post('/api/connect/unlink', async request => {
    assertLocalRequest(request);
    const body = (request.body || {}) as { clerkToken?: string; expectedUserId?: string };
    const expectedUserId = typeof body.expectedUserId === 'string' ? body.expectedUserId.trim() : '';
    let clerkToken = typeof body.clerkToken === 'string' ? body.clerkToken.trim() : '';
    connect.assertExpectedAccount(expectedUserId || undefined, {
      checkLink: true,
      checkOAuth: !clerkToken && connect.oauth.hasSession(),
      clerkToken: clerkToken || undefined,
    });
    if (!clerkToken && connect.oauth.hasSession()) {
      const sessionUserId = connect.oauth.getSession().user?.id ?? null;
      const activeLinkUserId = connect.store.getLink()?.cloudUserId ?? null;
      const canReuse = (!expectedUserId || sessionUserId === expectedUserId)
        && (!activeLinkUserId || sessionUserId === activeLinkUserId)
        && (Boolean(activeLinkUserId) || connect.hasPendingRelayUnlinkFor(sessionUserId));
      if (canReuse) {
        clerkToken = await connect.oauth.getAccessToken().catch(() => '');
      }
    }
    return connect.unlink({
      clerkToken: clerkToken || undefined,
      ...(expectedUserId ? { expectedUserId } : {}),
    });
  });

  app.post('/api/connect/reconnect', async request => {
    assertLocalRequest(request);
    return connect.recoverManagedTunnel();
  });

  app.post('/api/connect/install-cloudflared', async request => {
    assertLocalRequest(request);
    return connect.installCloudflared();
  });

  app.post('/api/connect/revoke-sessions', async request => {
    assertLocalRequest(request);
    return {
      revoked: connect.revokeAllSessions(),
      status: connect.status(),
    };
  });

  app.post('/api/connect/account/transition', async (request, reply) => {
    assertLocalRequest(request);
    reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
    const body = (request.body || {}) as {
      clerkToken?: string;
      expectedUserId?: string;
      previousUserId?: string;
      previousUserIds?: unknown;
    };
    const previousUserIds = Array.isArray(body.previousUserIds)
      ? body.previousUserIds.filter((id): id is string => typeof id === 'string' && Boolean(id.trim())).map(id => id.trim())
      : undefined;
    return await connect.confirmAccountTransition({
      clerkToken: typeof body.clerkToken === 'string' ? body.clerkToken.trim() : undefined,
      expectedUserId: typeof body.expectedUserId === 'string' ? body.expectedUserId.trim() : undefined,
      previousUserId: typeof body.previousUserId === 'string' ? body.previousUserId.trim() : undefined,
      ...(previousUserIds && previousUserIds.length > 0 ? { previousUserIds } : {}),
    });
  });

  // Local-only VS Code-style Settings Sync routes (never exposed over remote tunnel).
  app.get('/api/connect/sync/state', async (request, reply) => {
    assertLocalRequest(request);
    reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
    return connect.sync.status();
  });

  app.post('/api/connect/sync/config', async (request, reply) => {
    assertLocalRequest(request);
    reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
    const body = (request.body || {}) as {
      enabled?: boolean;
      reset?: boolean;
      expectedUserId?: string;
      scopes?: Partial<Record<'preferences' | 'shortcuts' | 'quickNotes' | 'memory' | 'skills' | 'statistics', boolean>>;
    };
    const expectedUserId = typeof body.expectedUserId === 'string' ? body.expectedUserId.trim() : '';
    if (body.enabled === true && connect.isSignOutLocked()) {
      throw Object.assign(new Error('Sign-out is in progress. Try again in a moment.'), { statusCode: 409 });
    }
    if (expectedUserId) {
      connect.assertExpectedAccount(expectedUserId, { checkSync: true, checkOAuth: true });
    }
    if (body.reset === true) {
      connect.sync.resetSyncCursor();
    }
    return connect.sync.updateConfig({
      ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
      ...(body.scopes && typeof body.scopes === 'object' ? { scopes: body.scopes } : {}),
    });
  });

  app.post('/api/connect/sync/preview', async (request, reply) => {
    assertLocalRequest(request);
    reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
    const body = (request.body || {}) as { clerkToken?: string; expectedUserId?: string };
    const expectedUserId = typeof body.expectedUserId === 'string' ? body.expectedUserId.trim() : '';
    let clerkToken = typeof body.clerkToken === 'string' ? body.clerkToken.trim() : '';
    connect.assertTokenMatchesActiveSession(clerkToken || undefined, expectedUserId || undefined);
    if (!clerkToken && connect.oauth.hasSession()) {
      clerkToken = await connect.oauth.getAccessToken();
      connect.assertTokenMatchesActiveSession(clerkToken, expectedUserId || undefined);
    }
    return connect.sync.previewCloud(clerkToken, {
      ...(expectedUserId ? { expectedUserId } : {}),
    });
  });

  app.post('/api/connect/sync/now', async (request, reply) => {
    assertLocalRequest(request);
    reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
    const body = (request.body || {}) as {
      clerkToken?: string;
      expectedUserId?: string;
      expectedClearGeneration?: number;
      mode?: 'auto' | 'pull' | 'push';
      strategy?: 'merge' | 'replace-local' | 'replace-cloud';
      activate?: boolean;
      clientSettings?: Record<string, string | null>;
      clientBaseline?: Record<string, string | null>;
      clientUninitialized?: boolean;
    };
    if (connect.isSignOutLocked()) {
      throw Object.assign(new Error('Sign-out is in progress. Try again in a moment.'), { statusCode: 409 });
    }
    const expectedUserId = typeof body.expectedUserId === 'string' ? body.expectedUserId.trim() : '';
    let clerkToken = typeof body.clerkToken === 'string' ? body.clerkToken.trim() : '';
    connect.assertTokenMatchesActiveSession(clerkToken || undefined, expectedUserId || undefined);
    if (!clerkToken && connect.oauth.hasSession()) {
      clerkToken = await connect.oauth.getAccessToken();
      connect.assertTokenMatchesActiveSession(clerkToken, expectedUserId || undefined);
    }
    const mode = body.mode === 'pull' || body.mode === 'push' ? body.mode : 'auto';
    const strategy = body.strategy === 'replace-local' || body.strategy === 'replace-cloud' ? body.strategy : 'merge';
    return connect.sync.syncNow({
      clerkToken,
      ...(expectedUserId ? { expectedUserId } : {}),
      ...(typeof body.expectedClearGeneration === 'number' && Number.isInteger(body.expectedClearGeneration) && body.expectedClearGeneration >= 0
        ? { expectedClearGeneration: body.expectedClearGeneration }
        : {}),
      mode,
      strategy,
      activate: body.activate === true,
      clientSettings: body.clientSettings && typeof body.clientSettings === 'object' ? body.clientSettings : undefined,
      clientBaseline: body.clientBaseline && typeof body.clientBaseline === 'object' ? body.clientBaseline : undefined,
      clientUninitialized: body.clientUninitialized === true,
    });
  });

  app.post('/api/connect/sync/clear', async (request, reply) => {
    assertLocalRequest(request);
    reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
    const body = (request.body || {}) as { clerkToken?: string; expectedUserId?: string };
    const expectedUserId = typeof body.expectedUserId === 'string' ? body.expectedUserId.trim() : '';
    let clerkToken = typeof body.clerkToken === 'string' ? body.clerkToken.trim() : '';
    connect.assertTokenMatchesActiveSession(clerkToken || undefined, expectedUserId || undefined);
    if (!clerkToken && connect.oauth.hasSession()) {
      clerkToken = await connect.oauth.getAccessToken();
      connect.assertTokenMatchesActiveSession(clerkToken, expectedUserId || undefined);
    }
    return connect.sync.clearCloud(clerkToken, {
      ...(expectedUserId ? { expectedUserId } : {}),
    });
  });

  // In-window remote environment switcher (local-only, never exposed over tunnel).
  app.post('/api/connect/remote/switch', async (request, reply) => {
    assertLocalRequest(request);
    reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
    // Allocate a switch generation immediately after local-request validation so ANY newer
    // switch attempt — even one that later fails account/lock checks — supersedes older in-flight
    // switches and prevents them from emitting a stale Set-Cookie header.
    const switchGen = ++remoteSwitchGeneration;
    const body = (request.body || {}) as {
      environmentId?: string | null;
      clerkToken?: string;
      expectedUserId?: string;
      clearCache?: boolean;
    };
    const envId = typeof body.environmentId === 'string' ? body.environmentId.trim() : '';
    if (!envId || envId === connect.identity.environmentId) {
      reply.header('Set-Cookie', formatRemoteEnvCookie(null));
      if (body.clearCache) connect.remoteProxy.clearAll();
      return { activeRemote: null };
    }
    if (connect.isSignOutLocked()) {
      throw Object.assign(new Error('Sign-out is in progress. Try again in a moment.'), { statusCode: 409 });
    }
    const expectedUserId = typeof body.expectedUserId === 'string' ? body.expectedUserId.trim() : '';
    let clerkToken = typeof body.clerkToken === 'string' ? body.clerkToken.trim() : '';
    connect.assertTokenMatchesActiveOwners(clerkToken || undefined, expectedUserId || undefined);
    if (!clerkToken && connect.oauth.hasSession()) {
      try {
        clerkToken = await connect.oauth.getAccessToken();
      } catch (error) {
        if (remoteSwitchGeneration !== switchGen) {
          return reply.code(409).send({ superseded: true });
        }
        throw error;
      }
      if (remoteSwitchGeneration !== switchGen) {
        return reply.code(409).send({ superseded: true });
      }
      connect.assertTokenMatchesActiveOwners(clerkToken, expectedUserId || undefined);
    }
    let activeRemote: Awaited<ReturnType<typeof connect.remoteProxy.connect>>;
    try {
      activeRemote = await connect.remoteProxy.connect(envId, clerkToken);
    } catch (error) {
      if (remoteSwitchGeneration !== switchGen) {
        return reply.code(409).send({ superseded: true });
      }
      throw error;
    }
    if (remoteSwitchGeneration !== switchGen) {
      return reply.code(409).send({ superseded: true });
    }
    try {
      if (connect.isSignOutLocked()) {
        connect.remoteProxy.clearAll();
        throw Object.assign(new Error('Sign-out is in progress. Try again in a moment.'), { statusCode: 409 });
      }
      connect.assertTokenMatchesActiveOwners(clerkToken, expectedUserId || undefined);
    } catch (error) {
      connect.remoteProxy.clearSession(envId);
      if (remoteSwitchGeneration !== switchGen) {
        return reply.code(409).send({ superseded: true });
      }
      throw error;
    }
    if (remoteSwitchGeneration !== switchGen) {
      return reply.code(409).send({ superseded: true });
    }
    reply.header('Set-Cookie', formatRemoteEnvCookie(activeRemote.environmentId));
    return { activeRemote };
  });

  // Transparently proxy workspace /api/* and /review/* traffic when this browser tab selected a remote computer.
  app.addHook('onRequest', async (request, reply) => {
    if (
      isConnectTunnelRequest(request.headers, request.raw.socket.remoteAddress, connect.tunnelHostname()) ||
      !isLocalRequest(request.headers, getLocalPort())
    ) {
      return;
    }
    const envId = parseRemoteEnvCookie(request.headers.cookie);
    if (!envId || envId === connect.identity.environmentId) return;
    const validated = validateRemoteProxyRequestUrl(request.url);
    if (!validated.ok) {
      reply.code(400).send({ error: 'Invalid request path.' });
      return reply;
    }
    const decodedPathname = validated.pathname;
    const matchedRoute = request.routeOptions.url;
    if (!shouldProxyToRemote(decodedPathname) || (matchedRoute && !shouldProxyToRemote(matchedRoute))) return;
    remoteProxiedRequests.add(request);
    await connect.remoteProxy.forward(request, reply, {
      environmentId: envId,
      localCsrf: csrf,
      getLocalConnectState: () => ({ ...connect.status(), remote: false }),
      getClerkToken: async () => {
        if (connect.oauth.hasSession()) {
          return connect.oauth.getAccessToken();
        }
        throw Object.assign(new Error('Sign in to Papilot Connect to reconnect.'), { statusCode: 401 });
      },
    });
    return reply;
  });
}
