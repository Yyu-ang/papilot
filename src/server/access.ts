import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ConnectService } from './connect/service.ts';
import type { ConnectSessionRecord } from './connect/store.ts';
import { deriveRemoteCsrf, parseRemoteEnvCookie, shouldProxyToRemote, validateRemoteProxyRequestUrl } from './connect/remote-proxy.ts';
import { authorize, isConnectTunnelRequest } from './security.ts';
import type { LocalPortConflict } from './local-port.ts';

const tunnelSessions = new WeakMap<FastifyRequest, ConnectSessionRecord>();

export function getTunnelSession(request: FastifyRequest): ConnectSessionRecord | null {
  return tunnelSessions.get(request) ?? null;
}

export interface Listener {
  kind: 'local';
  port: number;
  publicOrigin: string;
  owner: string;
  /** Local HTTP/MCP port configured for this launch; absent when the launch asked for an OS-assigned port. */
  configuredPort?: number | null;
  /** Reported when the configured local MCP port was occupied and this launch bound another port. */
  portConflict?: LocalPortConflict | null;
}

declare module 'fastify' {
  // Resource metadata holds the paper's request lock while a route runs.
  interface FastifyContextConfig {
    resource?: { project: string; from?: 'body' } | { task: string } | { request: string };
    csrf?: false;
  }
}

export const equals = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

const PUBLIC_CONNECT_TUNNEL_ROUTES = new Set([
  'POST /api/t3-connect/health',
  'POST /api/t3-connect/mint-credential',
  'GET /api/connect/session',
  'POST /api/connect/session',
  'POST /api/connect/logout',
  'POST /api/connect/remote-auth/start',
  'POST /api/connect/remote-auth/poll',
  'POST /api/connect/remote-auth/cancel',
  'POST /oauth/token',
  'POST /mcp',
  'GET /mcp',
]);

/** Routes a Connect tunnel serves without its browser cookie, because each one
 *  carries its own credential (`/mcp` checks a bearer token, the others mint one). */
export const isPublicTunnelRoute = (method: string, matchedRoute: string | undefined) =>
  Boolean(matchedRoute) && PUBLIC_CONNECT_TUNNEL_ROUTES.has(`${method} ${matchedRoute}`);

/** Origins the Android shell's bundled launcher page is served from
 *  (see capacitor.config.json: androidScheme https, host localhost). */
export const ANDROID_LAUNCHER_ORIGINS = new Set(['https://localhost', 'http://localhost']);

/** Pathname of a request URL, or '' when it cannot be parsed. */
function pathnameOf(url: string): string {
  try {
    return new URL(url, 'http://localhost').pathname;
  } catch {
    return '';
  }
}

function isPublicTunnelAssetOrShell(method: string, pathname: string, matchedRoute: string | undefined, is404: boolean): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false;
  // Reject percent-encoded characters, traversal segments, backslashes, or double slashes
  // so percent-encoded routes like `/%61pi/state` can never bypass tunnel auth.
  if (pathname.includes('%') || pathname.includes('..') || pathname.includes('\\') || pathname.includes('//')) return false;
  // Never treat a matched API/review/oauth route as a public SPA shell.
  if (!is404 && matchedRoute && matchedRoute !== '/' && matchedRoute !== '/*' && !matchedRoute.startsWith('/assets/')) return false;
  if (pathname === '/' || pathname === '/favicon.png' || pathname === '/apple-touch-icon.png' || pathname === '/manifest.webmanifest') return true;
  if (/^\/assets(?:\/[A-Za-z0-9_-][\w.-]*)+$/.test(pathname)) return true;
  // Allow SPA navigation routes (excluding /api, /review, /oauth, /invite, /sign-in) so the browser can render the Connect sign-in gate.
  if (!/^\/(api|review|oauth|invite|sign-in)(\/|$)/.test(pathname)) return true;
  return false;
}

export function guard(app: FastifyInstance, { listener, csrf, connect }: { listener: Listener; csrf: string; connect?: ConnectService }) {
  app.addHook('onRequest', async (request, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff').header('Referrer-Policy', 'same-origin').header('X-Frame-Options', 'SAMEORIGIN').header('Cache-Control', 'no-store');
    const tunnelHost = connect?.tunnelHostname() ?? null;
    const requestOrigin = typeof request.headers.origin === 'string' ? request.headers.origin.toLowerCase() : '';
    // The Android launcher probes /api/health from the page Capacitor serves
    // (https://localhost) before navigating to the server the user entered.
    // That single read is the only cross-origin request the server answers:
    // it gets the CORS header for that origin, and its origin header is set
    // aside so the launcher's own origin is not mistaken for a browser page's.
    // Every other request keeps its origin header, so authorize() applies its
    // local/Tailscale/Connect origin checks as usual, the CSRF checks below
    // never change, and nothing but /api/health is readable cross-origin.
    // Health reveals only the app name and version.
    const launcherHealthProbe = request.method.toUpperCase() === 'GET'
      && pathnameOf(request.url) === '/api/health'
      && ANDROID_LAUNCHER_ORIGINS.has(requestOrigin);
    const authHeaders = launcherHealthProbe ? { ...request.headers, origin: undefined } : request.headers;
    const denied = authorize(authHeaders, request.raw.socket.remoteAddress, listener.port, listener.publicOrigin, listener.owner, tunnelHost);
    if (denied) return reply.code(403).send({ error: denied });
    // Only a request the server is actually answering gets the CORS header, so a
    // refused probe (wrong Host, no listener, another path) leaks nothing to it.
    if (launcherHealthProbe) reply.header('Access-Control-Allow-Origin', requestOrigin).header('Vary', 'Origin');
    // Serve authenticates the owner; Funnel must never expose the workspace.
    if (request.headers['tailscale-funnel-request']) return reply.code(403).send({ error: 'Use your authorized Tailscale account to access Papilot.' });

    const method = request.method.toUpperCase();
    let rawPathname: string;
    try {
      rawPathname = new URL(request.url, 'http://localhost').pathname;
    } catch {
      return reply.code(400).send({ error: 'Invalid request URL.' });
    }
    const matchedRoute = request.routeOptions.url;

    if (connect && tunnelHost && isConnectTunnelRequest(request.headers, request.raw.socket.remoteAddress, tunnelHost)) {
      const publicRouteKey = matchedRoute && !rawPathname.includes('%') ? `${method} ${matchedRoute}` : '';
      if ((publicRouteKey && isPublicTunnelRoute(method, matchedRoute)) || isPublicTunnelAssetOrShell(method, rawPathname, matchedRoute, request.is404)) {
        return;
      }
      const fullUrl = `https://${tunnelHost}${request.url}`;
      const session = connect.authenticateRequest(request.headers, request.method, fullUrl, { requireSecureCookie: true });
      if (!session) {
        if (/^DPoP\s+/i.test(String(request.headers.authorization || ''))) {
          reply.header('WWW-Authenticate', 'DPoP');
        }
        return reply.code(401).send({ error: 'Sign in with Papilot Connect to access this workspace.', connectAuthRequired: true });
      }
      tunnelSessions.set(request, session);
      // Browser cookie sessions still enforce CSRF on mutating routes; DPoP sessions are cryptographically bound per request.
      if (session.kind === 'cookie' && !request.is404 && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && request.routeOptions.config.csrf !== false && !equals(String(request.headers['x-papilot-token'] || ''), csrf)) {
        return reply.code(403).send({ error: 'This page has expired. Refresh it and try again.' });
      }
      return;
    }

    // Enforce environment-bound CSRF on all mutating routes, plus any 404 that the remote proxy will forward
    // to another computer, unless the matched route explicitly opted out with `config: { csrf: false }`
    // AND the raw request path cannot traverse out of that route's prefix.
    const cookieEnvId = connect ? parseRemoteEnvCookie(request.headers.cookie) : null;
    const isRemoteActive = Boolean(connect && cookieEnvId && cookieEnvId !== connect.identity.environmentId);
    const activeEnvId = isRemoteActive ? cookieEnvId! : (connect?.identity.environmentId || '');
    const validatedProxyUrl = isRemoteActive ? validateRemoteProxyRequestUrl(request.url) : null;
    if (isRemoteActive && validatedProxyUrl && !validatedProxyUrl.ok) {
      return reply.code(400).send({ error: 'Invalid request path.' });
    }
    let decodedPathname = rawPathname;
    try { decodedPathname = decodeURIComponent(rawPathname); } catch { /* keep raw */ }
    const isWorkspaceRoute = shouldProxyToRemote(decodedPathname);
    const isProxiedApiOrReview = isRemoteActive && isWorkspaceRoute;
    const isMutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
    const routeOptedOutCsrf = request.routeOptions.config.csrf === false && (
      !isProxiedApiOrReview ||
      (Boolean(validatedProxyUrl?.ok) && (!matchedRoute?.startsWith('/review/') || decodedPathname.startsWith('/review/')))
    );
    const needsCsrf = (!request.is404 || isProxiedApiOrReview)
      && isMutating
      && !routeOptedOutCsrf;

    const headerEnvId = typeof request.headers['x-papilot-env'] === 'string' ? request.headers['x-papilot-env'].trim() : '';
    if (connect && isMutating && isWorkspaceRoute && headerEnvId && headerEnvId !== activeEnvId) {
      return reply.code(409).send({
        error: 'Another tab switched computers. Refresh this page before making changes.',
        environmentMismatch: true,
      });
    }

    if (needsCsrf) {
      const sentToken = String(request.headers['x-papilot-token'] || '');
      if (connect && isWorkspaceRoute) {
        const expectedToken = isRemoteActive ? deriveRemoteCsrf(csrf, activeEnvId) : csrf;
        if (!equals(sentToken, expectedToken)) {
          const matchesStaleEnv =
            (isRemoteActive && equals(sentToken, csrf)) ||
            (Boolean(headerEnvId) && headerEnvId !== activeEnvId && equals(sentToken, deriveRemoteCsrf(csrf, headerEnvId)));
          if (matchesStaleEnv) {
            return reply.code(409).send({
              error: 'Another tab switched computers. Refresh this page before making changes.',
              environmentMismatch: true,
            });
          }
          return reply.code(403).send({ error: 'This page has expired. Refresh it and try again.' });
        }
      } else {
        const validLocal = equals(sentToken, csrf);
        const validActiveRemote = Boolean(isRemoteActive && equals(sentToken, deriveRemoteCsrf(csrf, activeEnvId)));
        const validStaleRemote = Boolean(connect && headerEnvId && equals(sentToken, deriveRemoteCsrf(csrf, headerEnvId)));
        if (!validLocal && !validActiveRemote && !validStaleRemote) {
          return reply.code(403).send({ error: 'This page has expired. Refresh it and try again.' });
        }
      }
    }
  });
}
