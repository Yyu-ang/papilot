import { errorText, t } from './i18n.ts';

let activeEnvironmentId = '';
let offlineMutationsBlockedReason = '';
let switchingMutationsBlockedReason = '';
let switchingMutationsBlockToken = 0;
const switchingMutationBlocks = new Map<number, string>();

export function getActiveEnvironmentId(): string {
  return activeEnvironmentId;
}

export function setActiveEnvironmentId(environmentId: string): void {
  activeEnvironmentId = environmentId;
}

export function setOfflineMutationsBlocked(reason: string): void {
  offlineMutationsBlockedReason = reason;
}

export function setSwitchingMutationsBlocked(reason: string, ownerToken?: number): number {
  if (reason) {
    switchingMutationsBlockToken += 1;
    switchingMutationBlocks.set(switchingMutationsBlockToken, reason);
    switchingMutationsBlockedReason = reason;
    return switchingMutationsBlockToken;
  }
  if (ownerToken === undefined) {
    switchingMutationBlocks.clear();
    switchingMutationsBlockedReason = '';
    return switchingMutationsBlockToken;
  }
  switchingMutationBlocks.delete(ownerToken);
  const remaining = [...switchingMutationBlocks.values()];
  switchingMutationsBlockedReason = remaining.length > 0 ? remaining[remaining.length - 1]! : '';
  return switchingMutationsBlockToken;
}

async function parseResponseJson(response: Response): Promise<any> {
  const text = await response.text();
  if (!response.ok) {
    if (!text.trim()) return {};
    try {
      return JSON.parse(text);
    } catch {
      return {};
    }
  }
  if (!text.trim()) {
    if (response.status === 204 || response.headers.get('Content-Length') === '0') return {};
    throw new Error(t('The server returned an invalid response. Please try again.'));
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(t('The server returned an invalid response. Please try again.'));
  }
}

export type ApiMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

async function sendApiRequest<T = any>(
  route: string,
  token: string,
  environmentId: string,
  body?: unknown,
  signal?: AbortSignal,
  priority?: RequestPriority,
  method?: ApiMethod,
): Promise<T> {
  const file = body instanceof File, form = body instanceof FormData;
  const resolvedMethod: ApiMethod = method ?? (body === undefined ? 'GET' : 'POST');
  const isMutating = resolvedMethod !== 'GET';
  const response = await fetch('/api' + route, {
    method: resolvedMethod,
    headers: {
      ...((body !== undefined || resolvedMethod === 'GET') && !form ? { 'Content-Type': file ? 'application/octet-stream' : 'application/json' } : {}),
      'X-Papilot-Token': token,
      ...(isMutating && environmentId ? { 'X-Papilot-Env': environmentId } : {}),
      ...(file ? { 'X-Papilot-Filename': encodeURIComponent(body.name) } : {}),
    },
    ...(body === undefined ? {} : { body: file || form ? body : JSON.stringify(body) }),
    signal,
    ...(priority ? { priority } : {}),
  });
  const value = await parseResponseJson(response);
  // An Overleaf request that needs a sign-in names the server to sign in to.
  if (!response.ok) {
    if (response.status === 409 && value.environmentMismatch && typeof window !== 'undefined') {
      window.dispatchEvent(new Event('papilot:environment-mismatch'));
    }
    throw Object.assign(
      new Error(value.error ? errorText(value.error, value.errorValues) : t('Request failed. Please try again.')),
      { status: response.status },
      typeof value.code === 'string' ? { code: value.code } : {},
      typeof value.signIn === 'string' ? { signIn: value.signIn } : {},
      value.environmentMismatch ? { environmentMismatch: true } : {},
    );
  }
  return value;
}

// Long operations wait for the server. The caller may cancel a request when
// its view closes or a newer selection replaces it.
export async function requestApi<T = any>(route: string, token: string, body?: unknown, signal?: AbortSignal, priority?: RequestPriority, method?: ApiMethod): Promise<T> {
  const blockedReason = switchingMutationsBlockedReason || offlineMutationsBlockedReason;
  const isMutating = method ? method !== 'GET' : body !== undefined;
  if (isMutating && blockedReason && !route.startsWith('/connect/')) {
    throw new Error(blockedReason);
  }
  return sendApiRequest<T>(route, token, activeEnvironmentId, body, signal, priority, method);
}

// Used exclusively by offline-recovery actions (e.g. switching back to the local computer)
// without mutating the active workspace's committed CSRF token or environment ID.
export async function requestApiWithCredentials<T = any>(
  route: string,
  token: string,
  environmentId: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  return sendApiRequest<T>(route, token, environmentId, body, signal);
}

// The state the app polls. Sending the tag of the state it shows lets the
// server answer an unchanged one with an empty 304, returned here as null.
// Never mutates global CSRF/environment credentials here; the caller commits them
// atomically only when accepting the returned workspace snapshot.
export async function requestState<T>(token: string, tag: string, signal?: AbortSignal): Promise<{ value: T | null; tag: string }> {
  const response = await fetch('/api/state', { headers: { 'X-Papilot-Token': token, ...(tag ? { 'If-None-Match': tag } : {}) }, cache: 'no-store', signal });
  if (response.status === 304) return { value: null, tag };
  const value = await parseResponseJson(response);
  if (!response.ok) {
    throw Object.assign(
      new Error(value.error ? errorText(value.error) : t('Request failed. Please try again.')),
      {
        status: response.status,
        ...(value.connectAuthRequired ? { connectAuthRequired: true } : {}),
        ...(value.remoteEnvironmentOffline ? { remoteEnvironmentOffline: true } : {}),
        ...(typeof value.csrf === 'string' && value.csrf ? { csrf: value.csrf } : {}),
        ...(value.activeRemote && typeof value.activeRemote === 'object' ? { activeRemote: value.activeRemote } : {}),
      },
    );
  }
  if (
    !value
    || typeof value !== 'object'
    || (value.csrf !== undefined && typeof value.csrf !== 'string')
    || !Array.isArray(value.projects)
    || !Array.isArray(value.tasks)
    || !Array.isArray(value.requests)
    || !value.runtime
    || typeof value.runtime !== 'object'
    || Array.isArray(value.runtime)
  ) {
    throw new Error(t('The server returned an invalid response. Please try again.'));
  }
  return { value: value as T, tag: response.headers.get('ETag') || '' };
}
