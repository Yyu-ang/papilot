import { errorText, t } from '../i18n.ts';
import { createDpopProof, getDpopThumbprint } from './dpop.ts';

export interface RelayEnvironmentRecord {
  environmentId: string;
  label: string;
  endpoint: {
    httpBaseUrl: string;
    wsBaseUrl: string;
    providerKind: 'manual' | 'cloudflare_tunnel' | 't3_relay';
  };
  linkedAt: string;
}

export interface RelayEnvironmentStatus {
  environmentId: string;
  status: 'online' | 'offline';
  checkedAt: string;
  error?: string;
  endpointFailure?: string;
}

export interface RelayEnvironmentConnectResult {
  environmentId: string;
  endpoint: RelayEnvironmentRecord['endpoint'];
  credential: string;
  expiresAt: string;
}

interface CachedDpopToken {
  relayUrl: string;
  scopeKey: string;
  accessToken: string;
  expiresAtMs: number;
}

const dpopTokenCache = new Map<string, CachedDpopToken>();

function normalizeRelayUrl(relayUrl: string): string {
  return relayUrl.trim().replace(/\/+$/, '');
}

async function parseRelayResponse<T>(response: Response): Promise<T> {
  const text = await response.text();
  let json: Record<string, unknown> | null = null;
  try { json = text ? JSON.parse(text) as Record<string, unknown> : null; } catch { /* ignore */ }
  if (!response.ok) {
    const message = typeof json?.detail === 'string' && json.detail.trim()
      ? json.detail.trim()
      : typeof json?.message === 'string'
        ? json.message
        : typeof json?.code === 'string'
          ? `${json.code}${typeof json.reason === 'string' ? ` (${json.reason})` : ''}`
          : t('Relay request failed ({status})', { status: response.status });
    throw Object.assign(new Error(message), { status: response.status, code: json?.code, reason: json?.reason });
  }
  return (json ?? {}) as T;
}

let dpopCacheGeneration = 0;
const activeDpopControllers = new Set<AbortController>();

function decodeJwtSubject(token: string): string {
  const parts = token.split('.');
  if (parts.length !== 3) return '';
  try {
    const padded = parts[1]!.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(parts[1]!.length / 4) * 4, '=');
    const parsed = JSON.parse(atob(padded)) as { sub?: unknown };
    return typeof parsed.sub === 'string' ? parsed.sub.trim() : '';
  } catch {
    return '';
  }
}

export function clearRelayDpopTokenCache(): void {
  dpopCacheGeneration += 1;
  dpopTokenCache.clear();
  for (const controller of activeDpopControllers) {
    controller.abort();
  }
  activeDpopControllers.clear();
}

export const DEFAULT_MANAGED_TUNNEL_LIMIT = 1;

export async function listRelayEnvironments(relayUrl: string, clerkToken: string): Promise<RelayEnvironmentRecord[]> {
  const base = normalizeRelayUrl(relayUrl);
  const response = await fetch(`${base}/v1/environments`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${clerkToken}` },
  });
  const data = await parseRelayResponse<{ environments: RelayEnvironmentRecord[] }>(response);
  if (!Array.isArray(data.environments) || !data.environments.every(env =>
    typeof env?.environmentId === 'string' && env.environmentId && env.environmentId === env.environmentId.trim()
    && typeof env.label === 'string' && typeof env.linkedAt === 'string'
    && typeof env.endpoint?.httpBaseUrl === 'string' && typeof env.endpoint.wsBaseUrl === 'string'
    && ['manual', 'cloudflare_tunnel', 't3_relay'].includes(env.endpoint.providerKind)
  )) {
    throw new Error(t('The server returned an invalid response. Please try again.'));
  }
  return data.environments;
}

export async function getRelayTunnelLimit(relayUrl: string, clerkToken: string): Promise<number> {
  const base = normalizeRelayUrl(relayUrl);
  try {
    const response = await fetch(`${base}/v1/client/t3chat-link`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${clerkToken}` },
    });
    if (!response.ok) return DEFAULT_MANAGED_TUNNEL_LIMIT;
    const data = await response.json().catch(() => null) as { maxTunnelsOverride?: unknown } | null;
    const override = typeof data?.maxTunnelsOverride === 'number' && Number.isInteger(data.maxTunnelsOverride) && data.maxTunnelsOverride > 0
      ? data.maxTunnelsOverride
      : null;
    return override ?? DEFAULT_MANAGED_TUNNEL_LIMIT;
  } catch {
    return DEFAULT_MANAGED_TUNNEL_LIMIT;
  }
}

export async function unlinkRelayEnvironment(relayUrl: string, clerkToken: string, environmentId: string): Promise<void> {
  const base = normalizeRelayUrl(relayUrl);
  const response = await fetch(`${base}/v1/client/environment-links/${encodeURIComponent(environmentId)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${clerkToken}` },
  });
  await parseRelayResponse<{ ok: boolean }>(response);
}

async function getRelayDpopToken(
  relayUrl: string,
  clerkToken: string,
  scopes: readonly ('environment:connect' | 'environment:status')[],
  forceRefresh = false,
  signal?: AbortSignal,
): Promise<string> {
  const base = normalizeRelayUrl(relayUrl);
  const subject = decodeJwtSubject(clerkToken) || 'anon';
  const scope = [...scopes].sort().join(' ');
  const cacheKey = `${base}|${subject}|${scope}`;
  const cacheGen = dpopCacheGeneration;
  const cached = dpopTokenCache.get(cacheKey);
  if (!forceRefresh && cached && cached.expiresAtMs > Date.now() + 15_000) {
    return cached.accessToken;
  }
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  activeDpopControllers.add(controller);
  try {
    const url = `${base}/v1/client/dpop-token`;
    const proof = await createDpopProof({ method: 'POST', url });
    if (controller.signal.aborted || dpopCacheGeneration !== cacheGen) {
      throw new DOMException('Aborted', 'AbortError');
    }
    const form = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      subject_token: clerkToken,
      subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
      requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      resource: base,
      scope,
      client_id: 't3-web',
    });
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        DPoP: proof,
      },
      body: form.toString(),
      signal: controller.signal,
    });
    const data = await parseRelayResponse<{ access_token: string; expires_in: number }>(response);
    if (controller.signal.aborted || dpopCacheGeneration !== cacheGen) {
      throw new DOMException('Aborted', 'AbortError');
    }
    const expiresInSeconds = Number.isFinite(data.expires_in) ? Math.max(30, data.expires_in) : 60;
    dpopTokenCache.set(cacheKey, {
      relayUrl: base,
      scopeKey: scope,
      accessToken: data.access_token,
      expiresAtMs: Date.now() + expiresInSeconds * 1000,
    });
    return data.access_token;
  } finally {
    activeDpopControllers.delete(controller);
    signal?.removeEventListener('abort', onExternalAbort);
  }
}

function requestTimeoutSignal(ms: number, external?: AbortSignal): AbortSignal | undefined {
  const timeout = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(ms)
    : undefined;
  if (external && timeout && typeof AbortSignal.any === 'function') {
    return AbortSignal.any([external, timeout]);
  }
  return external ?? timeout;
}

export async function getRelayEnvironmentStatus(
  relayUrl: string,
  clerkToken: string,
  environmentId: string,
): Promise<RelayEnvironmentStatus> {
  const base = normalizeRelayUrl(relayUrl);
  const url = `${base}/v1/environments/${encodeURIComponent(environmentId)}/status`;
  const send = async (forceRefresh: boolean) => {
    const accessToken = await getRelayDpopToken(base, clerkToken, ['environment:connect', 'environment:status'], forceRefresh);
    const proof = await createDpopProof({ method: 'POST', url, accessToken });
    return fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `DPoP ${accessToken}`,
        DPoP: proof,
      },
      signal: requestTimeoutSignal(30_000),
    });
  };
  let response = await send(false);
  if (response.status === 401) response = await send(true);
  return parseRelayResponse<RelayEnvironmentStatus>(response);
}

export async function connectRelayEnvironment(
  relayUrl: string,
  clerkToken: string,
  environmentId: string,
  signal?: AbortSignal,
): Promise<RelayEnvironmentConnectResult> {
  const base = normalizeRelayUrl(relayUrl);
  const url = `${base}/v1/environments/${encodeURIComponent(environmentId)}/connect`;
  const thumbprint = await getDpopThumbprint();
  const send = async (forceRefresh: boolean) => {
    const accessToken = await getRelayDpopToken(base, clerkToken, ['environment:connect', 'environment:status'], forceRefresh, signal);
    const proof = await createDpopProof({ method: 'POST', url, accessToken });
    return fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `DPoP ${accessToken}`,
        DPoP: proof,
      },
      body: JSON.stringify({ clientProofKeyThumbprint: thumbprint }),
      signal: requestTimeoutSignal(30_000, signal),
    });
  };
  let response = await send(false);
  if (response.status === 401) response = await send(true);
  return parseRelayResponse<RelayEnvironmentConnectResult>(response);
}

export interface RelayAccountEmail {
  id: string;
  email: string;
  primary: boolean;
  verified: boolean;
}

export interface RelayAccountConnectedProvider {
  id: string;
  provider: string;
  email: string | null;
  label: string | null;
}

export interface RelayAccountProfile {
  id: string;
  firstName: string | null;
  lastName: string | null;
  name: string;
  email: string | null;
  imageUrl: string;
  emails: RelayAccountEmail[];
  connectedAccounts: RelayAccountConnectedProvider[];
  hasPassword: boolean;
  activeSessionCount: number;
  createdAt: string;
}

export async function getRelayAccountProfile(
  relayUrl: string,
  clerkToken: string,
): Promise<RelayAccountProfile> {
  const base = normalizeRelayUrl(relayUrl);
  const response = await fetch(`${base}/v1/client/account`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${clerkToken}` },
  });
  return parseRelayResponse<RelayAccountProfile>(response);
}

export async function updateRelayAccountProfile(
  relayUrl: string,
  clerkToken: string,
  input: { firstName?: string | null; lastName?: string | null },
): Promise<RelayAccountProfile> {
  const base = normalizeRelayUrl(relayUrl);
  const response = await fetch(`${base}/v1/client/account`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${clerkToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(input),
  });
  return parseRelayResponse<RelayAccountProfile>(response);
}

export async function deleteRelayAccount(
  relayUrl: string,
  clerkToken: string,
): Promise<void> {
  const base = normalizeRelayUrl(relayUrl);
  const response = await fetch(`${base}/v1/client/account`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${clerkToken}` },
  });
  await parseRelayResponse<{ ok: boolean }>(response);
}

async function postRelayAccountJson<T>(
  relayUrl: string,
  clerkToken: string,
  path: string,
  body: Record<string, unknown>,
): Promise<T> {
  const base = normalizeRelayUrl(relayUrl);
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${clerkToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  return parseRelayResponse<T>(response);
}

export async function addRelayAccountEmail(
  relayUrl: string,
  clerkToken: string,
  email: string,
): Promise<{ emailId: string; profile: RelayAccountProfile }> {
  return postRelayAccountJson(relayUrl, clerkToken, '/v1/client/account/emails', { email });
}

export async function verifyRelayAccountEmail(
  relayUrl: string,
  clerkToken: string,
  emailId: string,
  code: string,
): Promise<RelayAccountProfile> {
  return postRelayAccountJson(relayUrl, clerkToken, '/v1/client/account/emails/verify', { emailId, code });
}

export async function resendRelayAccountEmailCode(
  relayUrl: string,
  clerkToken: string,
  emailId: string,
): Promise<void> {
  await postRelayAccountJson<{ ok: boolean }>(relayUrl, clerkToken, '/v1/client/account/emails/resend', { emailId });
}

export async function setPrimaryRelayAccountEmail(
  relayUrl: string,
  clerkToken: string,
  emailId: string,
): Promise<RelayAccountProfile> {
  return postRelayAccountJson(relayUrl, clerkToken, '/v1/client/account/emails/primary', { emailId });
}

export async function deleteRelayAccountEmail(
  relayUrl: string,
  clerkToken: string,
  emailId: string,
): Promise<RelayAccountProfile> {
  return postRelayAccountJson(relayUrl, clerkToken, '/v1/client/account/emails/delete', { emailId });
}

export async function startRelayExternalAccountConnect(
  relayUrl: string,
  clerkToken: string,
  provider: 'google' | 'github',
): Promise<{ url: string }> {
  return postRelayAccountJson(relayUrl, clerkToken, '/v1/client/account/external-accounts/start', { provider });
}

export async function disconnectRelayExternalAccount(
  relayUrl: string,
  clerkToken: string,
  externalAccountId: string,
): Promise<RelayAccountProfile> {
  return postRelayAccountJson(relayUrl, clerkToken, '/v1/client/account/external-accounts/disconnect', {
    externalAccountId,
  });
}

/** Redeems a Relay-minted one-time bootstrap credential on the current tunnel origin using a fresh DPoP proof. */
export async function redeemTunnelSession(credential: string, signal?: AbortSignal): Promise<{ authenticated: true; expiresAt: string; csrf: string }> {
  const url = `${window.location.origin}/api/connect/session`;
  const proof = await createDpopProof({ method: 'POST', url });
  const response = await fetch('/api/connect/session', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      DPoP: proof,
    },
    body: JSON.stringify({ credential }),
    credentials: 'same-origin',
    ...(signal ? { signal } : {}),
  });
  const data = await response.json().catch(() => ({})) as { authenticated?: boolean; expiresAt?: string; csrf?: string; error?: string };
  if (!response.ok || !data.authenticated) {
    throw new Error(data.error ? errorText(data.error) : t('Could not establish Connect session ({status}).', { status: response.status }));
  }
  return { authenticated: true, expiresAt: data.expiresAt || '', csrf: data.csrf || '' };
}

export interface RemoteBrowserAuthStartResult {
  flowId: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresAt: string;
  intervalSeconds: number;
}

export type RemoteBrowserAuthPollResult =
  | { status: 'pending'; intervalSeconds: number }
  | { status: 'authorized'; credential: string; expiresAt: string }
  | { status: 'expired' | 'denied'; error: string };

async function postRemoteBrowserAuth<T>(path: string, body: Record<string, unknown>): Promise<T> {
  const url = `${window.location.origin}${path}`;
  const proof = await createDpopProof({ method: 'POST', url });
  const response = await fetch(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      DPoP: proof,
    },
    body: JSON.stringify(body),
    credentials: 'same-origin',
  });
  const text = await response.text();
  let data: Record<string, unknown> = {};
  try { data = text ? JSON.parse(text) as Record<string, unknown> : {}; } catch { /* handled below */ }
  if (!response.ok) {
    const message = typeof data.error === 'string' && data.error.trim()
      ? errorText(data.error)
      : t('Request failed. Please try again.');
    throw Object.assign(new Error(message), { status: response.status });
  }
  if (!text.trim() || !data || typeof data !== 'object') {
    throw new Error(t('The server returned an invalid response. Please try again.'));
  }
  return data as T;
}

export async function startRemoteBrowserAuth(): Promise<RemoteBrowserAuthStartResult> {
  return postRemoteBrowserAuth<RemoteBrowserAuthStartResult>('/api/connect/remote-auth/start', {});
}

export async function pollRemoteBrowserAuth(flowId: string): Promise<RemoteBrowserAuthPollResult> {
  return postRemoteBrowserAuth<RemoteBrowserAuthPollResult>('/api/connect/remote-auth/poll', { flowId });
}

export async function cancelRemoteBrowserAuth(flowId: string): Promise<void> {
  await postRemoteBrowserAuth<{ ok: boolean }>('/api/connect/remote-auth/cancel', { flowId }).catch(() => undefined);
}
