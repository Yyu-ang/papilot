import { useEffect, useRef } from 'react';
import type { ConnectSettingsSyncState, ConnectState } from '../../shared.ts';
import { browserStorage, onBrowserStorageWrite, storageKey, withoutBrowserStorageNotify } from '../storage.ts';
import { refreshStamps } from '../stamps.ts';
import { refreshIndirectChanges } from '../effect-preferences.ts';
import { refreshNoteAlternatives } from '../note-option-preferences.ts';
import { useConnectAuth } from './provider.tsx';

export const SYNCED_CLIENT_PREFERENCE_KEYS = [
  'papilot:language',
  'papilot:send-key',
  'papilot:follow-up-behavior',
  'papilot:theme',
  'papilot:appearance',
  'papilot:custom-themes',
  'papilot:editor-font-size',
  'papilot:notifications',
  'papilot:review:references',
  'papilot:advanced-git',
  'papilot:commit-message-language',
  'papilot:commit-message-agent',
  'papilot:conflict-resolution-agent',
  'papilot:note-sort',
  'papilot:agent',
] as const;

export const SYNCED_CLIENT_SHORTCUT_KEYS = [
  'papilot:review:shortcuts',
  'papilot:review:shortcut-bindings',
] as const;

const CLIENT_PREFERENCE_SET = new Set<string>(SYNCED_CLIENT_PREFERENCE_KEYS);
const CLIENT_SHORTCUT_SET = new Set<string>(SYNCED_CLIENT_SHORTCUT_KEYS);
const ALL_SYNCED_CLIENT_KEYS = new Set<string>([
  ...SYNCED_CLIENT_PREFERENCE_KEYS,
  ...SYNCED_CLIENT_SHORTCUT_KEYS,
]);

export type ClientSyncStrategy = 'merge' | 'replace-local' | 'replace-cloud';

export interface CloudSyncPreview {
  hasCloudData: boolean;
  version: number;
  clearGeneration: number;
  updatedAt: string | null;
  updatedByDevice: string | null;
}

export interface ClientSyncNowResponse {
  action: 'pulled' | 'pushed' | 'merged' | 'noop';
  state: ConnectSettingsSyncState;
  appliedClientSettings: Record<string, string | null> | null;
  syncedClientBaseline?: Record<string, string | null> | null;
  serverChanged: boolean;
  hasPendingLocalChanges?: boolean;
  hadInterveningClientEdits?: boolean;
  superseded?: boolean;
}

const CLIENT_SYNC_BASELINE_KEY = 'papilot:connect:sync-client-baseline';
const CLIENT_SYNC_OWNER_KEY = 'papilot:connect:sync-client-owner';
const CLIENT_SYNC_ACTIVATION_KEY = 'papilot:connect:sync-activation-gen';
const CLIENT_SYNC_INFLIGHT_ACTIVATION_KEY = 'papilot:connect:sync-inflight-activations';
const CLIENT_SYNC_CLEAR_GEN_KEY = 'papilot:connect:sync-clear-gen';
const CLIENT_LAST_SERVER_OWNER_KEY = 'papilot:connect:sync-last-server-owner';
const CLIENT_PENDING_TRANSITION_KEY = 'papilot:connect:sync-pending-transition';
const INFLIGHT_ACTIVATION_TTL_MS = 5 * 60_000;
let clientSyncEpoch = 0;

export interface PendingAccountTransition {
  attemptId?: string;
  previousUserId: string;
  previousUserIds: string[];
  nextUserId: string;
}

let transitionAttemptSeq = 0;
function createTransitionAttemptId(): string {
  transitionAttemptSeq += 1;
  const rand = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return `${transitionAttemptSeq}:${rand}`;
}

let pendingAccountTransition: Promise<void> | null = null;
let pendingTransitionExecutor: {
  attemptId: string;
  nextUserId: string;
  previousUserId: string;
  previousUserIds: string[];
  run: () => Promise<unknown>;
} | null = null;

function normalizePreviousUserIds(primary: string, extras?: readonly string[], exclude?: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of [primary, ...(extras ?? [])]) {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (!id || id === exclude || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= 8) break;
  }
  return out;
}

export function readPendingAccountTransition(): PendingAccountTransition | null {
  try {
    const raw = browserStorage.getItem(CLIENT_PENDING_TRANSITION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingAccountTransition>;
    const next = typeof parsed.nextUserId === 'string' ? parsed.nextUserId.trim() : '';
    const primaryPrev = typeof parsed.previousUserId === 'string' ? parsed.previousUserId.trim() : '';
    const list = normalizePreviousUserIds(
      primaryPrev,
      Array.isArray(parsed.previousUserIds) ? parsed.previousUserIds : undefined,
      next,
    );
    const attemptId = typeof parsed.attemptId === 'string' && parsed.attemptId.trim()
      ? parsed.attemptId.trim()
      : undefined;
    if (next && list.length > 0) {
      return {
        ...(attemptId ? { attemptId } : {}),
        previousUserId: list[0]!,
        previousUserIds: list,
        nextUserId: next,
      };
    }
  } catch { /* ignore */ }
  return null;
}

export function savePendingAccountTransition(record: {
  attemptId?: string;
  previousUserId: string;
  previousUserIds?: readonly string[];
  nextUserId: string;
}): string {
  const next = record.nextUserId.trim();
  const list = normalizePreviousUserIds(record.previousUserId, record.previousUserIds, next);
  const attemptId = record.attemptId?.trim() || createTransitionAttemptId();
  if (!next || list.length === 0) return attemptId;
  withoutBrowserStorageNotify(() => {
    browserStorage.setItem(CLIENT_PENDING_TRANSITION_KEY, JSON.stringify({
      attemptId,
      previousUserId: list[0]!,
      previousUserIds: list,
      nextUserId: next,
    }));
  });
  return attemptId;
}

/**
 * Computes the candidate previous server owners for a browser account transition to `nextId`,
 * preserving both sides of any unacknowledged prior transition (`previousUserIds` and
 * `nextUserId`) so returning to A or chaining to C after a lost transition response still
 * reconciles authoritatively with the server.
 */
export function resolveAccountTransitionProvenance(
  nextId: string | null,
  fallbackPrevId: string | null,
): { previousUserId: string; previousUserIds: string[] } | null {
  const normalizedNext = nextId?.trim() || null;
  if (!normalizedNext) return null;
  const pending = readPendingAccountTransition();
  if (pending) {
    const candidates = pending.nextUserId === normalizedNext
      ? normalizePreviousUserIds(pending.previousUserId, pending.previousUserIds, normalizedNext)
      : normalizePreviousUserIds(
          pending.previousUserId,
          [...pending.previousUserIds, pending.nextUserId, ...(fallbackPrevId ? [fallbackPrevId] : [])],
          normalizedNext,
        );
    if (candidates.length > 0) {
      return { previousUserId: candidates[0]!, previousUserIds: candidates };
    }
  }
  const fallback = fallbackPrevId?.trim() || '';
  if (fallback && fallback !== normalizedNext) {
    return { previousUserId: fallback, previousUserIds: [fallback] };
  }
  return null;
}

export function clearPendingAccountTransition(): void {
  pendingTransitionExecutor = null;
  withoutBrowserStorageNotify(() => {
    browserStorage.removeItem(CLIENT_PENDING_TRANSITION_KEY);
  });
}

export function beginClientAccountTransition(input: {
  previousUserId: string;
  previousUserIds?: readonly string[];
  nextUserId: string;
  run: () => Promise<unknown>;
}): Promise<void> {
  const next = input.nextUserId.trim();
  const list = normalizePreviousUserIds(input.previousUserId, input.previousUserIds, next);
  const prev = list[0] || input.previousUserId.trim();
  const attemptId = savePendingAccountTransition({ previousUserId: prev, previousUserIds: list, nextUserId: next });
  pendingTransitionExecutor = { attemptId, previousUserId: prev, previousUserIds: list, nextUserId: next, run: input.run };
  const tracked = Promise.resolve()
    .then(() => input.run())
    .then(() => {
      const current = readPendingAccountTransition();
      if (current && current.attemptId === attemptId) {
        if (pendingTransitionExecutor?.attemptId === attemptId) {
          pendingTransitionExecutor = null;
        }
        withoutBrowserStorageNotify(() => {
          browserStorage.removeItem(CLIENT_PENDING_TRANSITION_KEY);
        });
      }
    })
    .finally(() => {
      if (pendingAccountTransition === tracked) {
        pendingAccountTransition = null;
      }
    });
  pendingAccountTransition = tracked;
  return tracked;
}

export async function ensureAccountTransitionReady(accountId?: string): Promise<boolean> {
  if (pendingAccountTransition) {
    await pendingAccountTransition;
    return true;
  }
  const pending = readPendingAccountTransition();
  if (!pending) return false;
  if (accountId && pending.nextUserId !== accountId) return false;
  if (
    pendingTransitionExecutor
    && (!pending.attemptId || pendingTransitionExecutor.attemptId === pending.attemptId)
    && pendingTransitionExecutor.previousUserId === pending.previousUserId
    && pendingTransitionExecutor.nextUserId === pending.nextUserId
  ) {
    await beginClientAccountTransition(pendingTransitionExecutor);
    return true;
  }
  return false;
}

function hasPendingTransitionFor(accountId?: string): boolean {
  if (pendingAccountTransition) return true;
  const pending = readPendingAccountTransition();
  if (!pending) return false;
  if (accountId && pending.nextUserId !== accountId) return false;
  return Boolean(
    pendingTransitionExecutor
    && pendingTransitionExecutor.previousUserId === pending.previousUserId
    && pendingTransitionExecutor.nextUserId === pending.nextUserId,
  );
}

interface StoredClientBaseline {
  accountId: string;
  version: number;
  writeSeq?: number;
  values: Record<string, string | null>;
}

interface StoredClientSyncOwner {
  accountId: string | null;
  epoch: number;
}

function decodeJwtSubject(token: string | undefined): string {
  if (!token) return '';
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

function readAnyStoredClientBaseline(): StoredClientBaseline | null {
  try {
    const raw = browserStorage.getItem(CLIENT_SYNC_BASELINE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredClientBaseline>;
    if (
      typeof parsed.accountId === 'string'
      && typeof parsed.version === 'number'
      && parsed.values
      && typeof parsed.values === 'object'
    ) {
      return {
        accountId: parsed.accountId,
        version: parsed.version,
        ...(typeof parsed.writeSeq === 'number' && Number.isFinite(parsed.writeSeq)
          ? { writeSeq: parsed.writeSeq }
          : {}),
        values: parsed.values as Record<string, string | null>,
      };
    }
  } catch { /* ignore */ }
  return null;
}

function readStoredClientBaseline(accountId: string): StoredClientBaseline | null {
  const baseline = readAnyStoredClientBaseline();
  return baseline && baseline.accountId === accountId ? baseline : null;
}

function readActivationGeneration(accountId: string): number {
  try {
    const raw = browserStorage.getItem(CLIENT_SYNC_ACTIVATION_KEY);
    if (!raw) return 0;
    const parsed = JSON.parse(raw) as { accountId?: unknown; gen?: unknown };
    if (parsed.accountId === accountId && typeof parsed.gen === 'number' && Number.isFinite(parsed.gen)) {
      return parsed.gen;
    }
  } catch { /* ignore */ }
  return 0;
}

function bumpActivationGeneration(accountId: string): number {
  const next = readActivationGeneration(accountId) + 1;
  withoutBrowserStorageNotify(() => {
    browserStorage.setItem(CLIENT_SYNC_ACTIVATION_KEY, JSON.stringify({ accountId, gen: next }));
  });
  return next;
}

interface DeferredDisableSnapshot {
  clearGen: number;
  baselineVersion: number | null;
  baselineWriteSeq: number | null;
  ownerEpoch: number | null;
}

interface InflightActivationEntry {
  accountId: string;
  id: string;
  gen: number;
  startedAt: number;
  deferredDisable?: DeferredDisableSnapshot;
}

function readRawInflightActivations(): InflightActivationEntry[] {
  try {
    const raw = browserStorage.getItem(CLIENT_SYNC_INFLIGHT_ACTIVATION_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is InflightActivationEntry => (
      Boolean(entry)
      && typeof entry === 'object'
      && typeof (entry as InflightActivationEntry).accountId === 'string'
      && typeof (entry as InflightActivationEntry).id === 'string'
      && typeof (entry as InflightActivationEntry).gen === 'number'
      && Number.isFinite((entry as InflightActivationEntry).gen)
      && typeof (entry as InflightActivationEntry).startedAt === 'number'
      && Number.isFinite((entry as InflightActivationEntry).startedAt)
    ));
  } catch {
    return [];
  }
}

function writeInflightActivations(entries: InflightActivationEntry[]): void {
  withoutBrowserStorageNotify(() => {
    if (entries.length === 0) {
      browserStorage.removeItem(CLIENT_SYNC_INFLIGHT_ACTIVATION_KEY);
    } else {
      browserStorage.setItem(CLIENT_SYNC_INFLIGHT_ACTIVATION_KEY, JSON.stringify(entries));
    }
  });
}

function isDeferredDisableStillValid(accountId: string, d: DeferredDisableSnapshot): boolean {
  const afterOwnerNow = readStoredSyncOwner();
  const afterBaselineNow = readAnyStoredClientBaseline();
  const afterClearGenNow = readClearGeneration();
  const baselineUnadvanced =
    d.baselineVersion === null
      ? afterBaselineNow === null
      : (
          afterBaselineNow?.accountId === accountId
          && afterBaselineNow.version === d.baselineVersion
          && (afterBaselineNow.writeSeq ?? 0) === (d.baselineWriteSeq ?? 0)
        );
  const ownerUnadvanced =
    (!afterOwnerNow?.accountId || afterOwnerNow.accountId === accountId)
    && !(
      afterOwnerNow?.accountId === accountId
      && (d.ownerEpoch === null || afterOwnerNow.epoch > d.ownerEpoch)
    );
  return baselineUnadvanced && ownerUnadvanced && afterClearGenNow === d.clearGen;
}

function flushExpiredDeferredDisables(
  expired: readonly InflightActivationEntry[],
  active: readonly InflightActivationEntry[],
  skipAccountId?: string,
): void {
  const activeAccounts = new Set(active.map(e => e.accountId));
  const flushedAccounts = new Set<string>();
  for (const entry of expired) {
    if (!entry.deferredDisable) continue;
    if (entry.accountId === skipAccountId || activeAccounts.has(entry.accountId) || flushedAccounts.has(entry.accountId)) {
      continue;
    }
    if (isDeferredDisableStillValid(entry.accountId, entry.deferredDisable)) {
      clearClientSyncBaseline();
      flushedAccounts.add(entry.accountId);
    }
  }
}

function readInflightActivations(now = Date.now()): InflightActivationEntry[] {
  const all = readRawInflightActivations();
  if (all.length === 0) return [];
  const active: InflightActivationEntry[] = [];
  const expired: InflightActivationEntry[] = [];
  for (const entry of all) {
    if (now - entry.startedAt <= INFLIGHT_ACTIVATION_TTL_MS) {
      active.push(entry);
    } else {
      expired.push(entry);
    }
  }
  if (expired.length > 0) {
    writeInflightActivations(active);
    flushExpiredDeferredDisables(expired, active);
  }
  return active;
}

function hasPendingDeferredDisable(accountId: string): boolean {
  return readInflightActivations().some(
    entry =>
      entry.accountId === accountId
      && entry.deferredDisable
      && isDeferredDisableStillValid(accountId, entry.deferredDisable),
  );
}

function registerInflightActivation(accountId: string, gen: number): string {
  const id = createTransitionAttemptId();
  const entries = readInflightActivations();
  const inheritedDeferred = entries.find(
    entry =>
      entry.accountId === accountId
      && entry.deferredDisable
      && isDeferredDisableStillValid(accountId, entry.deferredDisable),
  )?.deferredDisable;
  entries.push({
    accountId,
    id,
    gen,
    startedAt: Date.now(),
    ...(inheritedDeferred ? { deferredDisable: inheritedDeferred } : {}),
  });
  writeInflightActivations(entries);
  return id;
}

function markDeferredDisableOnInflightActivations(accountId: string): boolean {
  const entries = readInflightActivations();
  const currentBaseline = readAnyStoredClientBaseline();
  const currentOwner = readStoredSyncOwner();
  const snapshot: DeferredDisableSnapshot = {
    clearGen: readClearGeneration(),
    baselineVersion: currentBaseline?.accountId === accountId ? currentBaseline.version : null,
    baselineWriteSeq: currentBaseline?.accountId === accountId ? (currentBaseline.writeSeq ?? 0) : null,
    ownerEpoch: currentOwner?.accountId === accountId ? currentOwner.epoch : null,
  };
  let matched = false;
  const updated = entries.map(entry => {
    if (entry.accountId !== accountId) return entry;
    matched = true;
    return { ...entry, deferredDisable: snapshot };
  });
  if (matched) {
    writeInflightActivations(updated);
  }
  return matched;
}

function unregisterInflightActivation(id: string, now = Date.now()): {
  removed: InflightActivationEntry | null;
  remainingForAccount: number;
} {
  const entries = readRawInflightActivations();
  let removed: InflightActivationEntry | null = null;
  const activeRemaining: InflightActivationEntry[] = [];
  const otherExpired: InflightActivationEntry[] = [];
  for (const entry of entries) {
    if (entry.id === id && !removed) {
      removed = entry;
    } else if (now - entry.startedAt <= INFLIGHT_ACTIVATION_TTL_MS) {
      activeRemaining.push(entry);
    } else {
      otherExpired.push(entry);
    }
  }
  if (removed || otherExpired.length > 0) {
    writeInflightActivations(activeRemaining);
  }
  if (otherExpired.length > 0) {
    flushExpiredDeferredDisables(otherExpired, activeRemaining, removed?.accountId);
  }
  const remainingForAccount = removed
    ? activeRemaining.filter(entry => entry.accountId === removed!.accountId).length
    : 0;
  return { removed, remainingForAccount };
}

function readClearGeneration(): number {
  try {
    const raw = browserStorage.getItem(CLIENT_SYNC_CLEAR_GEN_KEY);
    if (!raw) return 0;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

function bumpClearGeneration(): number {
  const next = readClearGeneration() + 1;
  withoutBrowserStorageNotify(() => {
    browserStorage.setItem(CLIENT_SYNC_CLEAR_GEN_KEY, String(next));
  });
  return next;
}

function readStoredSyncOwner(): StoredClientSyncOwner | null {
  try {
    const raw = browserStorage.getItem(CLIENT_SYNC_OWNER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredClientSyncOwner>;
    if (
      (parsed.accountId === null || typeof parsed.accountId === 'string')
      && typeof parsed.epoch === 'number'
      && Number.isFinite(parsed.epoch)
    ) {
      return { accountId: parsed.accountId, epoch: parsed.epoch };
    }
  } catch { /* ignore */ }
  return null;
}

export function readClientSyncOwner(): string | null {
  return readStoredSyncOwner()?.accountId ?? null;
}

export function readLastServerSyncOwner(): string | null {
  try {
    const raw = browserStorage.getItem(CLIENT_LAST_SERVER_OWNER_KEY);
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

function writeLastServerSyncOwner(accountId: string | null): void {
  withoutBrowserStorageNotify(() => {
    if (accountId && accountId.trim()) {
      browserStorage.setItem(CLIENT_LAST_SERVER_OWNER_KEY, accountId.trim());
    } else {
      browserStorage.removeItem(CLIENT_LAST_SERVER_OWNER_KEY);
    }
  });
}

function writeStoredSyncOwner(accountId: string | null): void {
  const prev = readStoredSyncOwner();
  const nextEpoch = (prev?.epoch ?? 0) + 1;
  withoutBrowserStorageNotify(() => {
    browserStorage.setItem(CLIENT_SYNC_OWNER_KEY, JSON.stringify({ accountId, epoch: nextEpoch }));
  });
  // Record the last non-null signed-in owner separately so an externally expired browser session
  // (which clears active owner to `null` without authoritative server teardown) still retains
  // server-owner provenance when the next account signs in.
  if (accountId && accountId.trim()) {
    writeLastServerSyncOwner(accountId);
  }
}

/**
 * Authoritatively binds browser sync state to `accountId` (or `null` when signed out),
 * advancing both the in-tab epoch and shared cross-tab storage owner so in-flight responses
 * from any previous account are discarded while the new account's requests proceed cleanly.
 */
export function bindClientSyncAccount(accountId: string | null): void {
  const normalized = accountId?.trim() || null;
  const prevOwner = readStoredSyncOwner();
  const prevBaseline = readAnyStoredClientBaseline();
  const ownerDiffers = prevOwner?.accountId !== normalized;
  const baselineDiffers = Boolean(prevBaseline && prevBaseline.accountId !== normalized);
  if (ownerDiffers || baselineDiffers) {
    clientSyncEpoch += 1;
    writeStoredSyncOwner(normalized);
    if (normalized === null || baselineDiffers) {
      withoutBrowserStorageNotify(() => {
        browserStorage.removeItem(CLIENT_SYNC_BASELINE_KEY);
        browserStorage.removeItem('papilot:connect:sync-client-init');
      });
    }
  }
}

function writeStoredClientBaseline(record: StoredClientBaseline): void {
  const prevOwner = readStoredSyncOwner();
  const prevBaseline = readAnyStoredClientBaseline();
  if (
    (prevOwner && prevOwner.accountId !== record.accountId)
    || (prevBaseline && prevBaseline.accountId !== record.accountId)
  ) {
    clientSyncEpoch += 1;
  }
  const nextRecord: StoredClientBaseline = {
    ...record,
    writeSeq: (prevBaseline?.accountId === record.accountId ? (prevBaseline.writeSeq ?? 0) : 0) + 1,
  };
  withoutBrowserStorageNotify(() => {
    browserStorage.setItem(CLIENT_SYNC_BASELINE_KEY, JSON.stringify(nextRecord));
  });
  writeStoredSyncOwner(record.accountId);
}

export function clearClientSyncBaseline(opts?: { clearOwner?: boolean; clearLastServerOwner?: boolean }): void {
  clientSyncEpoch += 1;
  bumpClearGeneration();
  withoutBrowserStorageNotify(() => {
    browserStorage.removeItem(CLIENT_SYNC_BASELINE_KEY);
    browserStorage.removeItem('papilot:connect:sync-client-init');
    if (opts?.clearOwner) {
      browserStorage.removeItem(CLIENT_SYNC_INFLIGHT_ACTIVATION_KEY);
    }
  });
  // Preserve the signed-in browser account owner when disabling sync so a subsequent account
  // switch across reload still retains provenance; clear owner on sign-out, and clear the
  // last server owner ONLY after authoritative server teardown completes.
  if (opts?.clearOwner) {
    writeStoredSyncOwner(null);
  }
  if (opts?.clearLastServerOwner) {
    writeLastServerSyncOwner(null);
  }
}

export function readLocalClientSettings(): Record<string, string | null> {
  const result: Record<string, string | null> = {};
  for (const key of ALL_SYNCED_CLIENT_KEYS) {
    result[key] = browserStorage.getItem(key);
  }
  return result;
}

export function applyRemoteClientSettings(
  incoming: Record<string, string | null> | null | undefined,
  expectedCurrent?: Record<string, string | null>,
): { changed: boolean; skippedDirty: boolean } {
  if (!incoming) return { changed: false, skippedDirty: false };
  const changedKeys: string[] = [];
  let skippedDirty = false;
  withoutBrowserStorageNotify(() => {
    for (const [key, value] of Object.entries(incoming)) {
      if (!ALL_SYNCED_CLIENT_KEYS.has(key)) continue;
      const current = browserStorage.getItem(key);
      if (
        expectedCurrent
        && Object.prototype.hasOwnProperty.call(expectedCurrent, key)
        && current !== expectedCurrent[key]
      ) {
        // The user changed this preference while the sync request was in flight; preserve it.
        skippedDirty = true;
        continue;
      }
      if (value === null) {
        if (current !== null) {
          browserStorage.removeItem(key);
          changedKeys.push(key);
        }
      } else if (typeof value === 'string' && current !== value) {
        browserStorage.setItem(key, value);
        changedKeys.push(key);
      }
    }
  });
  if (typeof window !== 'undefined') {
    for (const key of changedKeys) {
      try {
        window.dispatchEvent(new StorageEvent('storage', { key: storageKey(key) }));
      } catch {
        window.dispatchEvent(new Event('storage'));
      }
    }
  }
  return { changed: changedKeys.length > 0, skippedDirty };
}

export type SyncApiCaller = <T = any>(route: string, body?: unknown) => Promise<T>;

export async function previewCloudSync({
  api,
  clerkToken,
  expectedUserId,
}: {
  api: SyncApiCaller;
  clerkToken?: string;
  expectedUserId?: string;
}): Promise<CloudSyncPreview> {
  if (hasPendingTransitionFor(expectedUserId)) {
    await ensureAccountTransitionReady(expectedUserId);
  }
  return api<CloudSyncPreview>('/connect/sync/preview', {
    ...(clerkToken ? { clerkToken } : {}),
    ...(expectedUserId ? { expectedUserId } : {}),
  });
}

export async function clearCloudSync({
  api,
  clerkToken,
  expectedUserId,
}: {
  api: SyncApiCaller;
  clerkToken?: string;
  expectedUserId?: string;
}): Promise<ConnectSettingsSyncState> {
  return api<ConnectSettingsSyncState>('/connect/sync/clear', {
    ...(clerkToken ? { clerkToken } : {}),
    ...(expectedUserId ? { expectedUserId } : {}),
  });
}

export async function runSettingsSync({
  api,
  clerkToken,
  accountId,
  expectedClearGeneration,
  mode,
  strategy,
  activate,
  isCurrent,
}: {
  api: SyncApiCaller;
  clerkToken?: string;
  accountId?: string;
  expectedClearGeneration?: number;
  mode: 'auto' | 'pull' | 'push';
  strategy?: ClientSyncStrategy;
  activate?: boolean;
  isCurrent?: () => boolean;
}): Promise<ClientSyncNowResponse> {
  const accountKey = accountId || decodeJwtSubject(clerkToken) || 'default';
  if (hasPendingTransitionFor(accountId || decodeJwtSubject(clerkToken) || undefined)) {
    await ensureAccountTransitionReady(accountId || decodeJwtSubject(clerkToken) || undefined);
  }
  // Prune any expired in-flight activations (and flush their deferred disables) BEFORE
  // capturing this request's epoch/baseline/clearGen guards so cleanup cannot supersede us.
  readInflightActivations();
  const clientSettings = readLocalClientSettings();
  const startEpoch = clientSyncEpoch;
  const startOwner = readStoredSyncOwner();
  const startBaseline = readAnyStoredClientBaseline();
  const startClearGen = readClearGeneration();
  const startActivationGen = readActivationGeneration(accountKey);
  let activationId: string | null = activate
    ? registerInflightActivation(accountKey, startActivationGen)
    : null;
  // Preserve browser initialization semantics during merge activation so re-enabling sync
  // from a fresh browser hydrates cloud preferences instead of replacing them with nulls.
  const storedBaseline = strategy !== 'replace-cloud' ? readStoredClientBaseline(accountKey) : null;
  const clientUninitialized = strategy !== 'replace-cloud' && !storedBaseline;
  let result: ClientSyncNowResponse;
  try {
    result = await api<ClientSyncNowResponse>('/connect/sync/now', {
      ...(clerkToken ? { clerkToken } : {}),
      ...(accountId ? { expectedUserId: accountId } : {}),
      ...(typeof expectedClearGeneration === 'number' ? { expectedClearGeneration } : {}),
      mode,
      ...(strategy ? { strategy } : {}),
      ...(activate ? { activate: true } : {}),
      ...(storedBaseline ? { clientBaseline: storedBaseline.values } : {}),
      ...(clientUninitialized ? { clientUninitialized: true } : {}),
      clientSettings,
    });
  } catch (err) {
    if (activationId) {
      const { removed, remainingForAccount } = unregisterInflightActivation(activationId);
      activationId = null;
      if (
        removed?.deferredDisable
        && remainingForAccount === 0
        && isDeferredDisableStillValid(accountKey, removed.deferredDisable)
      ) {
        clearClientSyncBaseline();
      }
    }
    throw err;
  }
  if (activationId) {
    unregisterInflightActivation(activationId);
    activationId = null;
  } else {
    readInflightActivations();
  }
  const afterOwner = readStoredSyncOwner();
  const afterBaseline = readAnyStoredClientBaseline();
  const afterActivationGen = readActivationGeneration(accountKey);
  const afterClearGen = readClearGeneration();
  const epochChanged = clientSyncEpoch !== startEpoch;
  const clearGenAdvanced = afterClearGen > startClearGen;
  const ownerChangedToOther =
    (afterOwner?.epoch !== startOwner?.epoch || afterOwner?.accountId !== startOwner?.accountId)
    && afterOwner?.accountId !== accountKey;
  const baselineChangedToOther =
    (afterBaseline?.accountId !== startBaseline?.accountId || afterBaseline?.version !== startBaseline?.version)
    && afterBaseline?.accountId !== accountKey;
  const ownBaselineCleared = afterBaseline === null && startBaseline?.accountId === accountKey;
  const ownerEpochAdvanced =
    afterOwner?.accountId === accountKey
    && (startOwner?.accountId !== accountKey || afterOwner.epoch > startOwner.epoch);
  const activationGenAdvanced = afterActivationGen > startActivationGen;
  const baselineWriteAdvanced =
    afterBaseline?.accountId === accountKey
    && (
      startBaseline?.accountId !== accountKey
      || afterBaseline.version > startBaseline.version
      || (afterBaseline.writeSeq ?? 0) > (startBaseline.writeSeq ?? 0)
    );
  const stillCurrentSameAccount =
    (!isCurrent || isCurrent())
    && !epochChanged
    && !clearGenAdvanced
    && !ownerChangedToOther
    && !baselineChangedToOther
    && !ownBaselineCleared;
  // If another tab is currently activating sync for this account and this disabled pull
  // itself is still fresh (not already superseded by an explicit clear, baseline write, or
  // owner advance), defer baseline invalidation until those activations settle.
  const deferredToInflightActivation =
    !result.state.enabled
    && stillCurrentSameAccount
    && !baselineWriteAdvanced
    && !ownerEpochAdvanced
    && markDeferredDisableOnInflightActivations(accountKey);
  const blockedByDeferredDisable =
    result.state.enabled && !activate && hasPendingDeferredDisable(accountKey);
  const sameAccountSuperseded =
    result.state.enabled
      ? Boolean(
          blockedByDeferredDisable
          || (
            afterBaseline?.accountId === accountKey
            && (
              afterBaseline.version > result.state.version
              || (afterBaseline.version === result.state.version && baselineWriteAdvanced)
            )
          ),
        )
      : (baselineWriteAdvanced || ownerEpochAdvanced || activationGenAdvanced || deferredToInflightActivation);
  if (!stillCurrentSameAccount || sameAccountSuperseded) {
    if (stillCurrentSameAccount && sameAccountSuperseded && result.serverChanged) {
      await Promise.all([
        refreshStamps().catch(() => {}),
        refreshIndirectChanges().catch(() => {}),
        refreshNoteAlternatives().catch(() => {}),
      ]);
    }
    return {
      ...result,
      action: 'noop',
      appliedClientSettings: null,
      syncedClientBaseline: null,
      serverChanged: false,
      hasPendingLocalChanges: false,
      hadInterveningClientEdits: false,
      superseded: true,
    };
  }
  let hadInterveningClientEdits = false;
  // If a concurrent same-account sync advanced the shared baseline to an intermediate version
  // while this request was in flight, compare current storage against that intermediate synced
  // baseline AND reconcile keys in `syncedClientBaseline` that reverted back to our pre-request
  // value (so `appliedClientSettings` omitted them even though storage still holds the v2 value).
  const intermediateBaseline =
    afterBaseline?.accountId === accountKey
    && (startBaseline?.accountId !== accountKey || afterBaseline.version > startBaseline.version)
      ? afterBaseline.values
      : null;
  let effectivePatch: Record<string, string | null> | null = result.appliedClientSettings
    ? { ...result.appliedClientSettings }
    : null;
  if (intermediateBaseline && result.syncedClientBaseline) {
    for (const [key, value] of Object.entries(result.syncedClientBaseline)) {
      if (!ALL_SYNCED_CLIENT_KEYS.has(key)) continue;
      if (effectivePatch && Object.prototype.hasOwnProperty.call(effectivePatch, key)) continue;
      const interVal = Object.prototype.hasOwnProperty.call(intermediateBaseline, key)
        ? (intermediateBaseline[key] ?? null)
        : (clientSettings[key] ?? null);
      const nextVal = value ?? null;
      if (interVal !== nextVal) {
        if (!effectivePatch) effectivePatch = {};
        effectivePatch[key] = nextVal;
      }
    }
  }
  if (effectivePatch) {
    const expectedCurrent = intermediateBaseline
      ? Object.fromEntries(
          Object.keys(clientSettings).map(k => [
            k,
            Object.prototype.hasOwnProperty.call(intermediateBaseline, k)
              ? (intermediateBaseline[k] ?? null)
              : clientSettings[k],
          ]),
        )
      : clientSettings;
    const applied = applyRemoteClientSettings(effectivePatch, expectedCurrent);
    hadInterveningClientEdits = applied.skippedDirty;
  }
  if (activate && result.state.enabled) {
    bumpActivationGeneration(accountKey);
  }
  if (result.state.enabled && result.state.version > 0 && result.syncedClientBaseline) {
    writeStoredClientBaseline({
      accountId: accountKey,
      version: result.state.version,
      values: result.syncedClientBaseline,
    });
  } else if (activate && result.state.enabled) {
    writeStoredSyncOwner(accountKey);
  } else if (!result.state.enabled) {
    clearClientSyncBaseline();
  }
  if (result.serverChanged && (!isCurrent || isCurrent())) {
    await Promise.all([
      refreshStamps().catch(() => {}),
      refreshIndirectChanges().catch(() => {}),
      refreshNoteAlternatives().catch(() => {}),
    ]);
  }
  return { ...result, hadInterveningClientEdits };
}

const FOCUS_PULL_MIN_INTERVAL_MS = 60_000;
const PUSH_DEBOUNCE_MS = 2_500;

export function shouldClearClientSyncBaseline(
  connect: ConnectState | undefined,
  auth: { configured: boolean; loaded: boolean; loadError?: string; signedIn: boolean },
): boolean {
  return Boolean(
    connect?.enabled
    && !connect.remote
    && !connect.activeRemote
    && auth.configured
    && auth.loaded
    && !auth.loadError
    && (!auth.signedIn || connect.sync?.enabled === false),
  );
}

export function SettingsSyncAgent({
  connect,
  api,
  onChanged,
}: {
  connect?: ConnectState;
  api: SyncApiCaller;
  onChanged: () => Promise<void>;
}) {
  const auth = useConnectAuth();
  const lastSyncRevision = useRef<number | null>(null);
  const pushTimer = useRef<number | null>(null);
  const schedulePushRef = useRef<(() => void) | null>(null);
  const latestRef = useRef({ api, auth, onChanged, connect });
  latestRef.current = { api, auth, onChanged, connect };

  const active = Boolean(
    connect?.enabled &&
    !connect.remote &&
    !connect.activeRemote &&
    connect.sync?.enabled &&
    auth.loaded &&
    auth.signedIn,
  );
  const syncRevision = connect?.syncRevision ?? 0;

  useEffect(() => {
    if (!active) {
      lastSyncRevision.current = null;
      // Preserve the per-browser baseline during initial startup, remote viewing, or transient
      // auth refresh errors; clear only on confirmed local sign-out or confirmed local sync disable.
      if (shouldClearClientSyncBaseline(connect, auth)) {
        clearClientSyncBaseline({ clearOwner: !auth.signedIn });
      }
      return;
    }
    // Scope in-flight state, queued pushes, and focus pull throttling strictly to this active
    // account generation so an old cancelled request can never suppress the next account's pull.
    const activeAccountId = auth.user?.id ?? null;
    if (activeAccountId) {
      bindClientSyncAccount(activeAccountId);
    }
    let cancelled = false;
    let disabledByServer = false;
    let inFlight = false;
    let pendingPush = false;
    let lastPullAt = 0;

    const triggerSync = async (mode: 'pull' | 'push') => {
      const current = latestRef.current;
      if (cancelled || disabledByServer || !current.connect?.sync?.enabled || current.connect.activeRemote) return;
      if (typeof navigator !== 'undefined' && !navigator.onLine) return;
      if (inFlight) {
        if (mode === 'push' && !disabledByServer) pendingPush = true;
        return;
      }
      inFlight = true;
      if (mode === 'pull') lastPullAt = Date.now();
      try {
        const initiatingUserId = current.auth.user?.id ?? null;
        const isCurrent = () =>
          !cancelled
          && !disabledByServer
          && latestRef.current.auth.signedIn
          && (latestRef.current.auth.user?.id ?? null) === initiatingUserId
          && Boolean(latestRef.current.connect?.sync?.enabled)
          && !latestRef.current.connect?.activeRemote;
        const clerkToken = await current.auth.getRelayToken(current.connect.clerkJwtTemplate, initiatingUserId ?? undefined).catch(() => null);
        if (!clerkToken || !isCurrent()) return;
        const result = await runSettingsSync({
          api: current.api,
          clerkToken,
          accountId: initiatingUserId ?? undefined,
          mode,
          isCurrent,
        });
        if (!isCurrent() || result.superseded) return;
        if (!result.state.enabled) {
          disabledByServer = true;
          pendingPush = false;
          if (pushTimer.current !== null) {
            window.clearTimeout(pushTimer.current);
            pushTimer.current = null;
          }
          void current.onChanged();
          return;
        }
        if (result.hadInterveningClientEdits || (mode === 'pull' && result.hasPendingLocalChanges)) {
          pendingPush = true;
        }
        if (result.serverChanged || result.action !== 'noop') {
          void current.onChanged();
        }
      } catch {
        // Background sync errors are recorded in sync.lastError on the server.
      } finally {
        inFlight = false;
        if (!cancelled && !disabledByServer && pendingPush) {
          pendingPush = false;
          void triggerSync('push');
        }
      }
    };

    const schedulePush = () => {
      if (cancelled || disabledByServer) return;
      if (pushTimer.current !== null) window.clearTimeout(pushTimer.current);
      pushTimer.current = window.setTimeout(() => {
        pushTimer.current = null;
        if (!cancelled && !disabledByServer) void triggerSync('push');
      }, PUSH_DEBOUNCE_MS);
    };
    schedulePushRef.current = schedulePush;

    // Initial background pull on startup / sign-in.
    void triggerSync('pull');

    // Pull on window focus (throttled).
    const onFocus = () => {
      if (document.visibilityState === 'hidden') return;
      if (Date.now() - lastPullAt < FOCUS_PULL_MIN_INTERVAL_MS) return;
      void triggerSync('pull');
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);

    // Pull (and push any offline local changes) immediately when network connectivity returns.
    const onOnline = () => {
      void triggerSync('pull');
    };
    window.addEventListener('online', onOnline);

    // Push on local client preference/shortcut writes (only for enabled scopes).
    const offStorage = onBrowserStorageWrite(key => {
      const scopes = latestRef.current.connect?.sync?.scopes;
      if (CLIENT_PREFERENCE_SET.has(key) && scopes?.preferences) schedulePush();
      else if (CLIENT_SHORTCUT_SET.has(key) && scopes?.shortcuts) schedulePush();
    });

    // Push on local server preference/memory/skill/statistics writes notified via SSE.
    const onServerDirty = () => {
      const scopes = latestRef.current.connect?.sync?.scopes;
      if (scopes?.preferences || scopes?.quickNotes || scopes?.memory || scopes?.skills || scopes?.statistics) schedulePush();
    };
    window.addEventListener('papilot:settings-sync-dirty', onServerDirty);

    // Cancel outstanding background work if another browser tab switches account or clears sync.
    const onCrossTabStorage = (event: StorageEvent) => {
      if (event.key !== CLIENT_SYNC_OWNER_KEY && event.key !== CLIENT_SYNC_BASELINE_KEY) return;
      const owner = readStoredSyncOwner();
      if (activeAccountId && owner && owner.accountId !== activeAccountId) {
        cancelled = true;
        pendingPush = false;
      }
    };
    window.addEventListener('storage', onCrossTabStorage);

    return () => {
      cancelled = true;
      pendingPush = false;
      schedulePushRef.current = null;
      if (pushTimer.current !== null) {
        window.clearTimeout(pushTimer.current);
        pushTimer.current = null;
      }
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('papilot:settings-sync-dirty', onServerDirty);
      window.removeEventListener('storage', onCrossTabStorage);
      offStorage();
    };
  }, [active, auth.user?.id]);

  // Also observe server-side synced writes (preferences, notes, memory, skills, activity)
  // via the polled `connect.syncRevision` counter so HTTP/1 desktop sessions without SSE still sync.
  useEffect(() => {
    if (!active) return;
    if (lastSyncRevision.current === null) {
      lastSyncRevision.current = syncRevision;
      return;
    }
    if (syncRevision > lastSyncRevision.current) {
      lastSyncRevision.current = syncRevision;
      const scopes = latestRef.current.connect?.sync?.scopes;
      if (scopes?.preferences || scopes?.quickNotes || scopes?.memory || scopes?.skills || scopes?.statistics) {
        schedulePushRef.current?.();
      }
    }
  }, [active, syncRevision]);

  return null;
}
