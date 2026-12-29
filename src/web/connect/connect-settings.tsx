import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { ConnectSettingsSyncScopes, ConnectSettingsSyncState, ConnectState } from '../../shared.ts';
import { setSwitchingMutationsBlocked } from '../api.ts';
import { initialsFor } from '../host-account-menu.tsx';
import { errorText, locale, t, tn } from '../i18n.ts';
import { ErrorReportView } from '../../../engine/src/web/ErrorReport.tsx';
import { buildErrorReport } from '../../../engine/src/core/error-report.ts';
import { Icon } from '../icons.tsx';
import { PapilotMark } from '../papilot-mark.tsx';
import { setActiveRemoteScope } from '../storage.ts';
import { canUseBrowserClerk, useConnectAuth } from './provider.tsx';
import {
  DEFAULT_MANAGED_TUNNEL_LIMIT,
  getRelayTunnelLimit,
  listRelayEnvironments,
  unlinkRelayEnvironment,
  type RelayEnvironmentRecord,
} from './relay-client.ts';
import {
  beginConnectSwitch,
  clearPendingConnectCleanup,
  isAccountChangedError,
  isCurrentConnectSwitch,
  onPendingConnectCleanupChange,
  pendingCleanupAppliesTo,
  readPendingConnectCleanup,
  savePendingConnectCleanup,
  signOutConnectSession,
  type ConnectApi,
  type PendingConnectCleanup,
} from './session-cleanup.ts';
import {
  clearCloudSync,
  ensureAccountTransitionReady,
  previewCloudSync,
  readClientSyncOwner,
  readLastServerSyncOwner,
  runSettingsSync,
  type ClientSyncStrategy,
  type CloudSyncPreview,
} from './settings-sync.ts';

export {
  clearPendingConnectCleanup,
  pendingCleanupAppliesTo,
  readPendingConnectCleanup,
  savePendingConnectCleanup,
  signOutConnectSession,
  type ConnectApi,
  type PendingConnectCleanup,
};

const DEFAULT_SYNC_SCOPES: ConnectSettingsSyncScopes = {
  preferences: true,
  shortcuts: true,
  quickNotes: true,
  memory: true,
  skills: true,
  statistics: true,
};

const DEFAULT_SYNC_STATE: ConnectSettingsSyncState = {
  enabled: false,
  scopes: DEFAULT_SYNC_SCOPES,
  version: 0,
  lastSyncedAt: null,
  lastSyncedByDevice: null,
  lastError: null,
};

function formatLinkedDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  try {
    const formatted = new Intl.DateTimeFormat(locale(), { dateStyle: 'medium' }).format(date);
    return t('Linked {date}', { date: formatted });
  } catch {
    return '';
  }
}

function formatSyncTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  try {
    const now = Date.now();
    const sameDay = new Date(now).toDateString() === date.toDateString();
    return new Intl.DateTimeFormat(
      locale(),
      sameDay ? { timeStyle: 'short' } : { dateStyle: 'short', timeStyle: 'short' },
    ).format(date);
  } catch {
    return '';
  }
}

function tunnelMetaLine(connect: ConnectState, busy: string, isLinked: boolean): string | null {
  if (busy === 'link') return t('Connecting…');
  if (busy === 'unlink') return t('Disconnecting…');
  if (busy === 'reconnect') return t('Reconnecting…');
  if (!isLinked) return null;
  if (connect.tunnel.state === 'connected') {
    return t('Connected');
  }
  if (connect.tunnel.state === 'starting') return t('Connecting…');
  return null;
}

export function ConnectSettings({
  connect,
  api,
  onChanged,
  onOpenAccount,
}: {
  connect: ConnectState;
  api: ConnectApi;
  onChanged: () => Promise<void>;
  onOpenAccount: () => void;
}) {
  const auth = useConnectAuth();
  const connectSwitchId = useId();
  const connectDetailId = useId();
  const tunnelUsageLabelId = useId();
  const syncSwitchId = useId();
  const syncDetailId = useId();
  const [busy, setBusy] = useState<string>('');
  const [error, setError] = useState<string>('');
  const [pendingCleanup, setPendingCleanup] = useState<PendingConnectCleanup | null>(() => readPendingConnectCleanup());
  const [environments, setEnvironments] = useState<RelayEnvironmentRecord[]>([]);
  const [envLoaded, setEnvLoaded] = useState(false);
  const [envLoading, setEnvLoading] = useState(false);
  const [tunnelLimit, setTunnelLimit] = useState<number>(DEFAULT_MANAGED_TUNNEL_LIMIT);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string>('');
  const [confirmClearSync, setConfirmClearSync] = useState(false);
  const [pendingEnablePreview, setPendingEnablePreview] = useState<(CloudSyncPreview & { accountId: string | null }) | null>(null);
  const [showSignIn, setShowSignIn] = useState(false);

  const syncState: ConnectSettingsSyncState = connect.sync ?? DEFAULT_SYNC_STATE;
  const envLoadSeqRef = useRef(0);
  const syncPreviewSeqRef = useRef(0);
  const ownerOpGenRef = useRef(0);
  const activeUserIdRef = useRef<string | null>(auth.user?.id ?? null);
  activeUserIdRef.current = auth.user?.id ?? null;
  const getRelayTokenRef = useRef(auth.getRelayToken);
  getRelayTokenRef.current = auth.getRelayToken;

  const lastEnvOwnerRef = useRef<string | null>(null);

  const loadEnvironments = useCallback(async (options?: { silentError?: boolean; expectedUserId?: string }) => {
    if (!auth.signedIn || !connect.relayUrl) return;
    const initiatingUserId = options?.expectedUserId ?? (auth.user?.id ?? null);
    if (initiatingUserId && activeUserIdRef.current && activeUserIdRef.current !== initiatingUserId) {
      return;
    }
    const seq = ++envLoadSeqRef.current;
    setEnvLoading(true);
    try {
      const clerkToken = await getRelayTokenRef.current(connect.clerkJwtTemplate, initiatingUserId ?? undefined);
      const [list, limit] = await Promise.all([
        listRelayEnvironments(connect.relayUrl, clerkToken),
        getRelayTunnelLimit(connect.relayUrl, clerkToken),
      ]);
      if (envLoadSeqRef.current !== seq || activeUserIdRef.current !== initiatingUserId) return;
      setEnvironments(list);
      setTunnelLimit(limit);
      setEnvLoaded(true);
      return list;
    } catch (e) {
      if (envLoadSeqRef.current !== seq || activeUserIdRef.current !== initiatingUserId) return;
      if (!options?.silentError) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (envLoadSeqRef.current === seq) setEnvLoading(false);
    }
  }, [auth.signedIn, auth.user?.id, connect.relayUrl, connect.clerkJwtTemplate]);

  useEffect(() => {
    const syncPending = () => setPendingCleanup(readPendingConnectCleanup());
    syncPending();
    const unsub = onPendingConnectCleanupChange(syncPending);
    const onStorage = (event: StorageEvent) => {
      if (!event.key || event.key === 'papilot:connect:pending-cleanup') syncPending();
    };
    window.addEventListener('storage', onStorage);
    return () => {
      unsub();
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  useEffect(() => {
    if (auth.signedIn) {
      setShowSignIn(false);
      try { sessionStorage.removeItem('papilot:reopen-connect'); } catch { /* ignore */ }
    }
  }, [auth.signedIn]);

  useEffect(() => {
    const currentOwner = auth.signedIn ? (auth.user?.id ?? null) : null;
    if (lastEnvOwnerRef.current !== currentOwner) {
      lastEnvOwnerRef.current = currentOwner;
      setError('');
      setEnvironments([]);
      setEnvLoaded(false);
      setTunnelLimit(DEFAULT_MANAGED_TUNNEL_LIMIT);
    }
    if (auth.signedIn && connect.enabled) {
      void loadEnvironments();
    } else {
      setEnvironments([]);
      setEnvLoaded(false);
      setTunnelLimit(DEFAULT_MANAGED_TUNNEL_LIMIT);
      syncPreviewSeqRef.current += 1;
      ownerOpGenRef.current += 1;
      setPendingEnablePreview(null);
      setPendingCleanup(readPendingConnectCleanup());
      setBusy('');
      setConfirmClearSync(false);
      setConfirmRemoveId('');
    }
    return () => { envLoadSeqRef.current += 1; };
  }, [auth.signedIn, auth.user?.id, connect.enabled, connect.linked, loadEnvironments]);

  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;

  useEffect(() => {
    syncPreviewSeqRef.current += 1;
    ownerOpGenRef.current += 1;
    setPendingEnablePreview(null);
    setPendingCleanup(readPendingConnectCleanup());
    setBusy('');
    setConfirmClearSync(false);
    setConfirmRemoveId('');
    const currentUser = auth.user?.id ?? null;
    if (currentUser && !connect.remote) {
      void ensureAccountTransitionReady(currentUser)
        .then((transitioned) => {
          if (transitioned && activeUserIdRef.current === currentUser) {
            void onChangedRef.current().catch(() => undefined);
          }
        })
        .catch((err) => {
          if (activeUserIdRef.current === currentUser) {
            setError(err instanceof Error ? err.message : String(err));
          }
        });
    }
    return () => {
      syncPreviewSeqRef.current += 1;
      ownerOpGenRef.current += 1;
    };
  }, [auth.user?.id, connect.remote]);

  async function handleSignOut(fromPendingBanner = false) {
    const opGen = ownerOpGenRef.current;
    setBusy('signout');
    setError('');
    let clearedRemoteCookie = false;
    const matchingPending =
      pendingCleanup
      && pendingCleanup.environmentId === connect.environmentId
      && (!auth.signedIn || !pendingCleanup.accountId || pendingCleanup.accountId === auth.user?.id)
        ? pendingCleanup
        : null;
    const initiatingAccountId = matchingPending?.accountId ?? auth.user?.id ?? null;
    const canReportOutcome = () => {
      if (ownerOpGenRef.current === opGen) return true;
      if (activeUserIdRef.current !== null) return false;
      const liveOwner = readClientSyncOwner() ?? readLastServerSyncOwner();
      return !initiatingAccountId || !liveOwner || liveOwner === initiatingAccountId;
    };
    try {
      if (fromPendingBanner && pendingCleanup && auth.signedIn && pendingCleanup.accountId && pendingCleanup.accountId !== auth.user?.id) {
        // Never apply a previous account's failed sign-out/unlink to a newly signed-in account.
        clearPendingConnectCleanup();
        setPendingCleanup(null);
        return;
      }
      const result = await signOutConnectSession({
        connect,
        api,
        auth,
        reason: matchingPending?.reason ?? 'signout',
        accountId: initiatingAccountId,
        initialSteps: matchingPending?.steps,
      });
      clearedRemoteCookie = result.clearedRemoteCookie;
      if (canReportOutcome()) {
        setPendingCleanup(readPendingConnectCleanup());
      }
    } catch (e) {
      clearedRemoteCookie = Boolean((e as { clearedRemoteCookie?: boolean })?.clearedRemoteCookie);
      if (canReportOutcome()) {
        setPendingCleanup(readPendingConnectCleanup());
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (clearedRemoteCookie) {
        if (ownerOpGenRef.current === opGen) setBusy('');
        setActiveRemoteScope(null);
        window.location.reload();
      } else {
        if (!connect.remote && canReportOutcome()) await onChanged().catch(() => undefined);
        if (ownerOpGenRef.current === opGen) setBusy('');
      }
    }
  }

  async function toggleThisComputer(nextEnabled: boolean, options?: { allowOtherAccount?: boolean }) {
    const initiatingUserId = auth.user?.id ?? null;
    const opGen = ownerOpGenRef.current;
    const isSameUser = () => ownerOpGenRef.current === opGen && (!initiatingUserId || activeUserIdRef.current === initiatingUserId);
    setBusy(nextEnabled ? 'link' : 'unlink');
    setError('');
    try {
      if (nextEnabled) {
        const clerkToken = await auth.getRelayToken(connect.clerkJwtTemplate, initiatingUserId ?? undefined);
        if (!isSameUser()) return;
        const linked = await api<ConnectState>('/connect/link', {
          clerkToken,
          managedTunnelsEnabled: true,
          ...(initiatingUserId ? { expectedUserId: initiatingUserId } : {}),
        });
        if (!isSameUser()) return;
        if (linked?.tunnel?.cloudflared && !linked.tunnel.cloudflared.available && linked.tunnel.cloudflared.supported) {
          await api('/connect/install-cloudflared', {});
        }
      } else if (options?.allowOtherAccount) {
        await api('/connect/unlink', {
          ...(connect.cloudUserId ? { expectedUserId: connect.cloudUserId } : {}),
        });
      } else {
        const expectedUserId = initiatingUserId ?? undefined;
        let clerkToken: string | undefined;
        if (auth.signedIn) {
          try {
            clerkToken = await auth.getRelayToken(connect.clerkJwtTemplate, expectedUserId);
          } catch (tokenErr) {
            if (isAccountChangedError(tokenErr)) throw tokenErr;
          }
        }
        if (!isSameUser()) return;
        await api('/connect/unlink', {
          ...(clerkToken ? { clerkToken } : {}),
          ...(expectedUserId ? { expectedUserId } : {}),
        });
      }
      if (!isSameUser()) return;
      await onChanged();
      if (!isSameUser()) return;
      if (connect.linked === nextEnabled) {
        await loadEnvironments({ expectedUserId: initiatingUserId ?? undefined });
      }
      if (isSameUser()) {
        window.dispatchEvent(new Event('papilot:connect-environments-changed'));
      }
    } catch (e) {
      if (!isSameUser()) return;
      setError(e instanceof Error ? e.message : String(e));
      await onChanged().catch(() => undefined);
      if (!isSameUser()) return;
      await loadEnvironments({ silentError: true, expectedUserId: initiatingUserId ?? undefined });
      if (isSameUser()) {
        window.dispatchEvent(new Event('papilot:connect-environments-changed'));
      }
    } finally {
      if (isSameUser()) setBusy('');
    }
  }

  async function retryConnection() {
    const opGen = ownerOpGenRef.current;
    setBusy('reconnect');
    setError('');
    try {
      if (!connect.tunnel.cloudflared.available && connect.tunnel.cloudflared.supported) {
        await api('/connect/install-cloudflared', {});
      } else {
        await api('/connect/reconnect', {});
      }
      if (ownerOpGenRef.current === opGen) await onChanged();
    } catch (e) {
      if (ownerOpGenRef.current === opGen) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (ownerOpGenRef.current === opGen) setBusy('');
    }
  }

  async function toggleSettingsSync(nextEnabled: boolean) {
    const initiatingUserId = auth.user?.id ?? null;
    const previewSeq = ++syncPreviewSeqRef.current;
    setBusy('sync');
    setError('');
    setConfirmClearSync(false);
    try {
      await ensureAccountTransitionReady(initiatingUserId ?? undefined);
      if (syncPreviewSeqRef.current !== previewSeq || activeUserIdRef.current !== initiatingUserId) {
        return;
      }
      if (!nextEnabled) {
        setPendingEnablePreview(null);
        await api('/connect/sync/config', {
          enabled: false,
          ...(initiatingUserId ? { expectedUserId: initiatingUserId } : {}),
        });
        await onChanged();
        return;
      }
      const clerkToken = await auth.getRelayToken(connect.clerkJwtTemplate, initiatingUserId ?? undefined);
      if (syncPreviewSeqRef.current !== previewSeq || activeUserIdRef.current !== initiatingUserId) {
        return;
      }
      let expectedClearGeneration: number | undefined;
      if (syncState.version === 0) {
        const preview = await previewCloudSync({ api, clerkToken, expectedUserId: initiatingUserId ?? undefined });
        if (syncPreviewSeqRef.current !== previewSeq || activeUserIdRef.current !== initiatingUserId) {
          return;
        }
        expectedClearGeneration = preview.clearGeneration;
        if (preview.hasCloudData) {
          setPendingEnablePreview({ ...preview, accountId: initiatingUserId });
          return;
        }
      }
      await runSettingsSync({
        api,
        clerkToken,
        accountId: initiatingUserId ?? undefined,
        ...(typeof expectedClearGeneration === 'number' ? { expectedClearGeneration } : {}),
        mode: 'auto',
        strategy: 'merge',
        activate: true,
        isCurrent: () => syncPreviewSeqRef.current === previewSeq && activeUserIdRef.current === initiatingUserId,
      });
      if (syncPreviewSeqRef.current !== previewSeq || activeUserIdRef.current !== initiatingUserId) {
        return;
      }
      await onChanged();
    } catch (e) {
      if (syncPreviewSeqRef.current === previewSeq && activeUserIdRef.current === initiatingUserId) {
        setError(e instanceof Error ? e.message : String(e));
        await onChanged().catch(() => undefined);
      }
    } finally {
      if (syncPreviewSeqRef.current === previewSeq) {
        setBusy('');
      }
    }
  }

  async function confirmEnableSync(strategy: ClientSyncStrategy) {
    const currentUserId = auth.user?.id ?? null;
    const preview = pendingEnablePreview;
    if (!preview || (preview.accountId && preview.accountId !== currentUserId)) {
      syncPreviewSeqRef.current += 1;
      setPendingEnablePreview(null);
      setError(t('The signed-in Papilot Connect account changed. Refresh and try again.'));
      return;
    }
    const previewSeq = ++syncPreviewSeqRef.current;
    setBusy('sync');
    setError('');
    try {
      const clerkToken = await auth.getRelayToken(connect.clerkJwtTemplate, currentUserId ?? undefined);
      if (syncPreviewSeqRef.current !== previewSeq || activeUserIdRef.current !== currentUserId) {
        return;
      }
      await runSettingsSync({
        api,
        clerkToken,
        accountId: currentUserId ?? undefined,
        ...(typeof preview.clearGeneration === 'number'
          ? { expectedClearGeneration: preview.clearGeneration }
          : {}),
        mode: 'auto',
        strategy,
        activate: true,
        isCurrent: () => syncPreviewSeqRef.current === previewSeq && activeUserIdRef.current === currentUserId,
      });
      if (syncPreviewSeqRef.current === previewSeq && activeUserIdRef.current === currentUserId) {
        setPendingEnablePreview(null);
        await onChanged();
      }
    } catch (e) {
      if (syncPreviewSeqRef.current === previewSeq && activeUserIdRef.current === currentUserId) {
        if (isAccountChangedError(e)) {
          setPendingEnablePreview(null);
        }
        setError(e instanceof Error ? e.message : String(e));
        await onChanged().catch(() => undefined);
      }
    } finally {
      if (syncPreviewSeqRef.current === previewSeq) {
        setBusy('');
      }
    }
  }

  async function handleClearCloudSync() {
    const initiatingUserId = auth.user?.id ?? null;
    const opGen = ownerOpGenRef.current;
    const isSameUser = () => ownerOpGenRef.current === opGen && (!initiatingUserId || activeUserIdRef.current === initiatingUserId);
    setBusy('clear-sync');
    setError('');
    try {
      const clerkToken = await auth.getRelayToken(connect.clerkJwtTemplate, initiatingUserId ?? undefined);
      if (!isSameUser()) return;
      await clearCloudSync({ api, clerkToken, expectedUserId: initiatingUserId ?? undefined });
      if (!isSameUser()) return;
      setConfirmClearSync(false);
      setPendingEnablePreview(null);
      await onChanged();
    } catch (e) {
      if (isSameUser()) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (ownerOpGenRef.current === opGen) setBusy('');
    }
  }

  async function toggleSyncScope(scope: keyof ConnectSettingsSyncScopes, checked: boolean) {
    const initiatingUserId = auth.user?.id ?? null;
    const syncSeq = ++syncPreviewSeqRef.current;
    const isCurrent = () => syncPreviewSeqRef.current === syncSeq && activeUserIdRef.current === initiatingUserId;
    setBusy('sync');
    setError('');
    try {
      await api('/connect/sync/config', {
        scopes: { [scope]: checked },
        ...(initiatingUserId ? { expectedUserId: initiatingUserId } : {}),
      });
      if (!isCurrent()) return;
      if (syncState.enabled && checked) {
        const clerkToken = await auth.getRelayToken(connect.clerkJwtTemplate, initiatingUserId ?? undefined);
        if (!isCurrent()) return;
        await runSettingsSync({
          api,
          clerkToken,
          accountId: initiatingUserId ?? undefined,
          mode: 'auto',
          isCurrent,
        });
      }
      if (isCurrent()) await onChanged();
    } catch (e) {
      if (isCurrent()) {
        setError(e instanceof Error ? e.message : String(e));
        await onChanged().catch(() => undefined);
      }
    } finally {
      if (syncPreviewSeqRef.current === syncSeq) setBusy('');
    }
  }

  async function triggerManualSync() {
    const initiatingUserId = auth.user?.id ?? null;
    const syncSeq = ++syncPreviewSeqRef.current;
    const isCurrent = () => syncPreviewSeqRef.current === syncSeq && activeUserIdRef.current === initiatingUserId;
    setBusy('sync');
    setError('');
    try {
      const clerkToken = await auth.getRelayToken(connect.clerkJwtTemplate, initiatingUserId ?? undefined);
      if (!isCurrent()) return;
      await runSettingsSync({
        api,
        clerkToken,
        accountId: initiatingUserId ?? undefined,
        mode: 'auto',
        isCurrent,
      });
      if (isCurrent()) await onChanged();
    } catch (e) {
      if (isCurrent()) {
        setError(e instanceof Error ? e.message : String(e));
        await onChanged().catch(() => undefined);
      }
    } finally {
      if (syncPreviewSeqRef.current === syncSeq) setBusy('');
    }
  }

  async function switchToEnvironment(environmentId: string | null) {
    const initiatingUserId = auth.user?.id ?? null;
    const opGen = ownerOpGenRef.current;
    const { switchId, signal } = beginConnectSwitch();
    const isCurrentSwitch = () =>
      isCurrentConnectSwitch(switchId)
      && ownerOpGenRef.current === opGen
      && (!initiatingUserId || activeUserIdRef.current === initiatingUserId);
    setBusy(environmentId ? `switch:${environmentId}` : 'switch:local');
    setError('');
    const blockToken = setSwitchingMutationsBlocked(t('Switching computers…'));
    try {
      let clerkToken = '';
      if (environmentId && auth.signedIn) {
        try {
          clerkToken = await auth.getRelayToken(connect.clerkJwtTemplate, initiatingUserId ?? undefined);
        } catch (tokenErr) {
          if (isAccountChangedError(tokenErr)) throw tokenErr;
        }
      }
      if (!isCurrentSwitch()) {
        setSwitchingMutationsBlocked('', blockToken);
        return;
      }
      await api('/connect/remote/switch', {
        environmentId,
        ...(clerkToken ? { clerkToken } : {}),
        ...(environmentId && initiatingUserId ? { expectedUserId: initiatingUserId } : {}),
      }, signal);
      if (!isCurrentSwitch()) {
        setSwitchingMutationsBlocked('', blockToken);
        return;
      }
      setActiveRemoteScope(environmentId);
      window.location.reload();
    } catch (e) {
      setSwitchingMutationsBlocked('', blockToken);
      if (isCurrentSwitch()) {
        setError(e instanceof Error ? e.message : String(e));
        setBusy('');
      }
    }
  }

  async function removeRemoteEnvironment(environmentId: string) {
    const initiatingUserId = auth.user?.id ?? null;
    const opGen = ownerOpGenRef.current;
    const isSameUser = () => ownerOpGenRef.current === opGen && (!initiatingUserId || activeUserIdRef.current === initiatingUserId);
    setBusy(`remove:${environmentId}`);
    setError('');
    let refreshed = false;
    try {
      const clerkToken = await auth.getRelayToken(connect.clerkJwtTemplate, initiatingUserId ?? undefined);
      if (!isSameUser()) return;
      if (!connect.remote && environmentId === connect.environmentId) {
        await api('/connect/unlink', {
          clerkToken,
          ...(initiatingUserId ? { expectedUserId: initiatingUserId } : {}),
        });
        if (!isSameUser()) return;
        await onChanged();
      } else {
        try {
          await unlinkRelayEnvironment(connect.relayUrl, clerkToken, environmentId);
        } catch (e) {
          if (!isSameUser()) return;
          const failure = e as { code?: string; reason?: string };
          if (failure?.code !== 'internal_error' || failure.reason !== 'upstream_unavailable') throw e;
          // The link may already be revoked even if tunnel cleanup failed. Never replay the DELETE.
          const list = await loadEnvironments({ silentError: true, expectedUserId: initiatingUserId ?? undefined });
          if (!list || list.some(env => env.environmentId === environmentId)) {
            throw new Error(t('Request failed. Please try again.'));
          }
          refreshed = true;
        }
        if (!isSameUser()) return;
        if (connect.activeRemote?.environmentId === environmentId) {
          const { switchId, signal } = beginConnectSwitch();
          const blockToken = setSwitchingMutationsBlocked(t('Switching computers…'));
          await api('/connect/remote/switch', { environmentId: null }, signal).catch(() => undefined);
          if (!isSameUser() || !isCurrentConnectSwitch(switchId)) {
            setSwitchingMutationsBlocked('', blockToken);
            return;
          }
          setActiveRemoteScope(null);
          window.location.reload();
          return;
        }
      }
      if (!isSameUser()) return;
      setConfirmRemoveId('');
      if (!refreshed) await loadEnvironments({ expectedUserId: initiatingUserId ?? undefined });
      if (isSameUser()) {
        window.dispatchEvent(new Event('papilot:connect-environments-changed'));
      }
    } catch (e) {
      if (isSameUser()) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (isSameUser()) setBusy('');
    }
  }

  if (!connect.enabled) {
    return (
      <div className="settings-page">
        <section className="settings-card settings-card-body connect-empty-card">
          <h3>{t('Papilot Connect is not configured')}</h3>
          <p>{t('Add your Clerk publishable key and relay URL in .env to sign in and reach this computer remotely over Cloudflare Tunnel.')}</p>
        </section>
      </div>
    );
  }

  const remoteDeviceSession = Boolean(connect.remote && !canUseBrowserClerk(connect.clerkPublishableKey));
  const linkedToCurrentUser = Boolean(
    connect.linked
    && !connect.linkRevoked
    && auth.signedIn
    && auth.user?.id
    && connect.cloudUserId === auth.user.id,
  );
  const linkedToOtherAccount = Boolean(
    !connect.remote
    && connect.linked
    && !connect.linkRevoked
    && (!auth.signedIn || !auth.user?.id || connect.cloudUserId !== auth.user.id),
  );
  const isLinked = linkedToCurrentUser;
  const isTunnelBusy = busy === 'link' || busy === 'unlink' || busy === 'reconnect';
  const isConnected = isLinked && connect.tunnel.state === 'connected' && !isTunnelBusy;
  const hasTunnelFailure = isLinked && (connect.tunnel.state === 'error' || connect.tunnel.state === 'missing');
  const connectMeta = tunnelMetaLine(connect, busy, isLinked);
  const safeTunnelLimit = Math.max(1, tunnelLimit);
  const tunnelsUsed = environments.filter(env => env.endpoint.providerKind === 'cloudflare_tunnel').length;
  const tunnelsFull = tunnelsUsed >= safeTunnelLimit;
  const tunnelMeterLabel = tn(tunnelsUsed, '{n}/{limit} tunnel used', '{n}/{limit} tunnels used', { limit: safeTunnelLimit });
  const syncTime = syncState.lastSyncedAt ? formatSyncTime(syncState.lastSyncedAt) : '';
  const syncFromOtherDevice = Boolean(syncState.lastSyncedByDevice && syncState.lastSyncedByDevice !== connect.label);

  const scopeOptions: { key: keyof ConnectSettingsSyncScopes; label: string }[] = [
    { key: 'preferences', label: t('Preferences') },
    { key: 'shortcuts', label: t('Shortcuts') },
    { key: 'quickNotes', label: t('Quick notes') },
    { key: 'memory', label: t('Memory') },
    { key: 'skills', label: t('Skills') },
    { key: 'statistics', label: t('Statistics') },
  ];

  const showPendingCleanupBanner = pendingCleanupAppliesTo(
    pendingCleanup,
    connect.environmentId,
    auth.signedIn,
    auth.user?.id,
  );

  return (
    <div className="connect-settings-page">
      {showPendingCleanupBanner && pendingCleanup ? (
        <div className="connect-banner is-error" role="alert">
          <Icon name="alert" size={15} />
          <span>{pendingCleanup.message || error || t('Request failed. Please try again.')}</span>
          <button
            type="button"
            className="button ghost compact"
            disabled={Boolean(busy)}
            onClick={() => void handleSignOut(true)}
          >
            {t('Try again')}
          </button>
        </div>
      ) : (error || (!auth.signedIn && auth.loadError)) && (
        <>
          <div className="connect-banner is-error" role="alert">
            <Icon name="alert" size={15} />
            <span>{error || auth.loadError}</span>
          </div>
          <ErrorReportView alert={false} report={buildErrorReport({ operation: 'Connect failed', message: error || auth.loadError || '', step: 'Remote connection' })} compact />
        </>
      )}

      <section className="connect-section connect-account-section" aria-label={t('Account')}>
        {remoteDeviceSession ? (
          <div className="connect-account-row">
            <div className="connect-account-profile">
              <span className="settings-account-avatar connect-settings-avatar-fallback" aria-hidden="true">
                <Icon name="cloud" size={16} />
              </span>
              <div className="connect-account-identity">
                <strong>{connect.label || t('Papilot Connect')}</strong>
                <p>{t('Signed in to this remote workspace.')}</p>
              </div>
            </div>
            <div className="connect-row-actions">
              <button type="button" className="connect-ghost-danger-btn" disabled={Boolean(busy)} onClick={() => void handleSignOut()}>{t('Sign out')}</button>
            </div>
          </div>
        ) : !auth.loaded ? (
          <div className="connect-loading-row"><span className="spinner" /><span>{t('Checking account status…')}</span></div>
        ) : auth.signedIn && auth.user ? (
          <div className="connect-account-row">
            <div className="connect-account-profile">
              {auth.user.imageUrl
                ? <img className="connect-settings-avatar" src={auth.user.imageUrl} alt="" />
                : <span className="settings-account-avatar connect-settings-avatar-fallback" aria-hidden="true">{initialsFor(auth.user.name, auth.user.email)}</span>}
              <div className="connect-account-identity">
                <strong>{auth.user.name || auth.user.email}</strong>
                {auth.user.email && auth.user.email !== auth.user.name && <p>{auth.user.email}</p>}
              </div>
            </div>
            <div className="connect-row-actions">
              <button
                type="button"
                className="connect-subtle-btn"
                onClick={onOpenAccount}
              >
                {t('Manage account')}
              </button>
              <button type="button" className="connect-ghost-danger-btn" disabled={Boolean(busy)} onClick={() => void handleSignOut()}>{t('Sign out')}</button>
            </div>
          </div>
        ) : showSignIn && auth.renderSignIn ? (
          <div className="connect-inline-signin">
            <div className="connect-inline-bar">
              <button type="button" className="button ghost compact" onClick={() => setShowSignIn(false)}>
                {t('Cancel')}
              </button>
            </div>
            {auth.renderSignIn()}
          </div>
        ) : (
          <div className="connect-signin-box">
            <div className="connect-signin-emblem" aria-hidden="true">
              <PapilotMark size={26} />
            </div>
            <h3 className="connect-signin-title">{t('Sign in to Papilot Connect')}</h3>
            <p className="connect-signin-lead">{t('Make this computer available to your other devices.')}</p>
            <button
              type="button"
              className="button primary connect-signin-cta"
              disabled={Boolean(auth.loadError)}
              onClick={() => {
                if (auth.renderSignIn) {
                  setShowSignIn(true);
                } else {
                  try { sessionStorage.setItem('papilot:reopen-connect', '1'); } catch { /* ignore */ }
                  auth.openSignIn();
                }
              }}
            >
              {t('Sign in')}
            </button>
            <ul className="connect-signin-features">
              <li>
                <span className="connect-signin-feature-icon" aria-hidden="true">
                  <Icon name="cloud" size={16} />
                </span>
                <div className="connect-signin-feature-text">
                  <strong>{t('Remote access')}</strong>
                  <span>{t('Your other devices can access this computer through Papilot Connect.')}</span>
                </div>
              </li>
              <li>
                <span className="connect-signin-feature-icon" aria-hidden="true">
                  <Icon name="sparkles" size={16} />
                </span>
                <div className="connect-signin-feature-text">
                  <strong>{t('Settings Sync')}</strong>
                  <span>{t('Sync preferences, shortcuts, quick notes, memory, skills, and statistics across your devices.')}</span>
                </div>
              </li>
            </ul>
          </div>
        )}
      </section>

      {linkedToOtherAccount && (
        <section className="connect-group" aria-label={t('Active remote link')}>
          <div className="connect-group-row">
            <div className="connect-group-row-main">
              <div className="connect-group-row-text">
                <div className="connect-row-heading">
                  <span className="connect-row-title">{t('Papilot Connect')}</span>
                  {connect.tunnel.state === 'connected' && (
                    <span className="connect-status-pill is-connected">
                      <span className="connect-dot is-online" aria-hidden="true" />
                      <span>{t('Connected')}</span>
                    </span>
                  )}
                </div>
                <p className="connect-row-desc">
                  {auth.signedIn
                    ? t('This computer is currently linked to another Papilot Connect account.')
                    : t('This computer is still linked to Papilot Connect.')}
                </p>
              </div>
              <div className="connect-row-actions">
                <button
                  type="button"
                  className="connect-ghost-danger-btn"
                  disabled={Boolean(busy)}
                  onClick={() => void toggleThisComputer(false, { allowOtherAccount: true })}
                >
                  {busy === 'unlink' ? t('Disconnecting…') : t('Disconnect this computer')}
                </button>
              </div>
            </div>
          </div>
        </section>
      )}

      {auth.signedIn && !connect.remote && (
        <section className="connect-group" aria-label={t('This computer')}>
          <div className="connect-group-row">
            <div className="connect-group-row-main">
              <div className="connect-group-row-text">
                <div className="connect-row-heading">
                  <label className="connect-row-title" htmlFor={connectSwitchId}>{t('Papilot Connect')}</label>
                  {!hasTunnelFailure && connectMeta && (
                    <span className={'connect-status-pill' + (isConnected ? ' is-connected' : '')}>
                      {isConnected && <span className="connect-dot is-online" aria-hidden="true" />}
                      <span>{connectMeta}</span>
                    </span>
                  )}
                </div>
                <p id={connectDetailId} className="connect-row-desc">{t('Your other devices can access this computer through Papilot Connect.')}</p>
                {connect.linkRevoked && !isTunnelBusy && (
                  <p className="connect-inline-error">{t('Removed from Papilot Connect. Turn on to link again.')}</p>
                )}
                {hasTunnelFailure && (
                  <ErrorReportView report={buildErrorReport({ operation: 'Connect failed', message: connect.tunnel.error ? errorText(connect.tunnel.error) : t('Could not connect this computer.'), step: 'Remote connection' })} compact />
                )}
              </div>
              <div className="connect-row-actions">
                {hasTunnelFailure && (
                  <button
                    type="button"
                    className="connect-subtle-btn"
                    disabled={Boolean(busy)}
                    onClick={() => void retryConnection()}
                  >
                    {busy === 'reconnect' ? t('Reconnecting…') : t('Try again')}
                  </button>
                )}
                <input
                  id={connectSwitchId}
                  type="checkbox"
                  role="switch"
                  className="switch"
                  aria-describedby={connectDetailId}
                  checked={isLinked}
                  disabled={Boolean(busy)}
                  onChange={event => void toggleThisComputer(event.target.checked)}
                />
              </div>
            </div>
            {envLoaded ? (
              <div className="connect-tunnel-usage">
                <div className="connect-tunnel-usage-head">
                  <span
                    id={tunnelUsageLabelId}
                    className={'connect-tunnel-usage-label' + (tunnelsFull ? ' is-full' : '')}
                  >
                    {tunnelMeterLabel}
                  </span>
                </div>
                <div
                  role="meter"
                  aria-labelledby={tunnelUsageLabelId}
                  aria-valuemin={0}
                  aria-valuemax={safeTunnelLimit}
                  aria-valuenow={Math.min(tunnelsUsed, safeTunnelLimit)}
                  aria-valuetext={tunnelMeterLabel}
                  className="connect-tunnel-meter"
                >
                  {safeTunnelLimit <= 10 ? (
                    Array.from({ length: safeTunnelLimit }, (_, index) => (
                      <span
                        key={index}
                        aria-hidden="true"
                        className={
                          'connect-tunnel-segment'
                          + (index < tunnelsUsed ? (tunnelsFull ? ' is-full' : ' is-filled') : '')
                        }
                      />
                    ))
                  ) : (
                    <span aria-hidden="true" className="connect-tunnel-track">
                      <span
                        className={'connect-tunnel-fill' + (tunnelsFull ? ' is-full' : '')}
                        style={{ width: `${Math.min(100, (tunnelsUsed / safeTunnelLimit) * 100)}%` }}
                      />
                    </span>
                  )}
                </div>
              </div>
            ) : envLoading ? (
              <div className="connect-tunnel-usage connect-tunnel-usage-skeleton" aria-hidden="true">
                <span className="connect-tunnel-skeleton-label" />
                <span className="connect-tunnel-skeleton-bar" />
              </div>
            ) : null}
          </div>

          {!connect.remote && !connect.activeRemote && (
            <div className="connect-group-row">
              <div className="connect-group-row-main">
                <div className="connect-group-row-text">
                  <div className="connect-row-heading">
                    <label className="connect-row-title" htmlFor={syncSwitchId}>{t('Settings Sync')}</label>
                    {syncState.enabled && !syncState.lastError && (
                      <span className="connect-inline-timestamp">
                        {busy === 'sync'
                          ? t('Syncing…')
                          : busy === 'clear-sync'
                            ? t('Clearing…')
                            : syncTime
                              ? (syncFromOtherDevice
                                ? t('Synced from {device} · {time}', { device: syncState.lastSyncedByDevice!, time: syncTime })
                                : t('Synced · {time}', { time: syncTime }))
                              : t('Ready to sync')}
                      </span>
                    )}
                  </div>
                  <p id={syncDetailId} className="connect-row-desc">{t('Sync preferences, shortcuts, quick notes, memory, skills, and statistics across your devices.')}</p>
                  {syncState.enabled && syncState.lastError && (
                    <ErrorReportView report={buildErrorReport({ operation: 'Connect failed', message: errorText(syncState.lastError), step: 'Remote connection' })} compact />
                  )}
                </div>
                <input
                  id={syncSwitchId}
                  type="checkbox"
                  role="switch"
                  className="switch"
                  aria-describedby={syncDetailId}
                  checked={syncState.enabled}
                  disabled={Boolean(busy)}
                  onChange={event => void toggleSettingsSync(event.target.checked)}
                />
              </div>

              <div className="connect-sync-controls">
                <div className="connect-scope-row" role="group" aria-label={t('Synced items')}>
                  {scopeOptions.map(option => {
                    const checked = syncState.scopes[option.key];
                    return (
                      <button
                        key={option.key}
                        type="button"
                        aria-pressed={checked}
                        className={'connect-scope-chip' + (checked ? ' is-active' : '')}
                        disabled={Boolean(busy)}
                        onClick={() => void toggleSyncScope(option.key, !checked)}
                      >
                        {checked && <Icon name="check" size={11} />}
                        <span>{option.label}</span>
                      </button>
                    );
                  })}
                </div>

                {pendingEnablePreview && !syncState.enabled && (
                  <div className="connect-sync-choice" role="region" aria-label={t('Choose initial sync strategy')}>
                    <p className="connect-sync-choice-text">
                      {pendingEnablePreview.updatedByDevice
                        ? t('Cloud settings from {device} were found. Choose how to start syncing:', { device: pendingEnablePreview.updatedByDevice })
                        : t('Existing cloud settings were found. Choose how to start syncing:')}
                    </p>
                    <div className="connect-row-actions">
                      <button
                        type="button"
                        className="button primary compact"
                        disabled={Boolean(busy)}
                        onClick={() => void confirmEnableSync('merge')}
                      >
                        {t('Merge')}
                      </button>
                      <button
                        type="button"
                        className="button secondary compact"
                        disabled={Boolean(busy)}
                        onClick={() => void confirmEnableSync('replace-local')}
                      >
                        {t('Use cloud')}
                      </button>
                      <button
                        type="button"
                        className="button secondary compact"
                        disabled={Boolean(busy)}
                        onClick={() => void confirmEnableSync('replace-cloud')}
                      >
                        {t('Use local')}
                      </button>
                      <button
                        type="button"
                        className="button ghost compact"
                        disabled={Boolean(busy)}
                        onClick={() => setPendingEnablePreview(null)}
                      >
                        {t('Cancel')}
                      </button>
                    </div>
                  </div>
                )}

                {syncState.enabled && (
                  <div className="connect-sync-footer">
                    <button
                      type="button"
                      className="connect-link-button"
                      disabled={Boolean(busy)}
                      onClick={() => void triggerManualSync()}
                    >
                      {t('Sync now')}
                    </button>
                    {syncState.version > 0 && (
                      confirmClearSync ? (
                        <>
                          <button
                            type="button"
                            className="connect-link-button danger-text"
                            disabled={Boolean(busy)}
                            onClick={() => void handleClearCloudSync()}
                          >
                            {t('Confirm clear')}
                          </button>
                          <button
                            type="button"
                            className="connect-link-button connect-link-muted"
                            autoFocus
                            disabled={Boolean(busy)}
                            onClick={() => setConfirmClearSync(false)}
                          >
                            {t('Cancel')}
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="connect-link-button connect-link-muted"
                          disabled={Boolean(busy)}
                          onClick={() => setConfirmClearSync(true)}
                        >
                          {t('Clear cloud data')}
                        </button>
                      )
                    )}
                  </div>
                )}
              </div>
            </div>
          )}
        </section>
      )}

      {auth.signedIn && (envLoading || environments.length > 0) && (
        <section className="connect-devices-section" aria-label={t('Linked computers')}>
          <div className="connect-section-head">
            <span className="connect-section-label">{t('Linked computers')}</span>
            {environments.length > 0 && (
              <span className="connect-list-count">{tn(environments.length, '{n} computer', '{n} computers')}</span>
            )}
          </div>
          <div className="connect-group">
            {envLoading && environments.length === 0 ? (
              <div className="connect-group-row">
                <p className="connect-muted">{t('Loading linked computers…')}</p>
              </div>
            ) : (
              <ul className="connect-env-list">
                {environments.map(env => {
                  const isSelf = env.environmentId === connect.environmentId;
                  const isActiveRemote = connect.activeRemote?.environmentId === env.environmentId;
                  const isCurrentView = isActiveRemote || (isSelf && !connect.activeRemote);
                  const isSelfOnline = isSelf && connect.tunnel.state === 'connected';
                  const confirming = confirmRemoveId === env.environmentId;
                  const subtitle = formatLinkedDate(env.linkedAt);
                  const switchingThis = busy === (isSelf ? 'switch:local' : `switch:${env.environmentId}`);
                  return (
                    <li key={env.environmentId} className="connect-env-item">
                      <div className="connect-env-lead">
                        <span className={'connect-env-icon-box' + (isSelfOnline || isActiveRemote ? ' is-online' : '')} aria-hidden="true">
                          <Icon name={isSelf ? 'laptop' : 'cloud'} size={15} />
                          {(isSelfOnline || isActiveRemote) && <span className="connect-env-online-dot" />}
                        </span>
                        <div className="connect-env-info">
                          <div className="connect-env-title">
                            <strong>{env.label}</strong>
                            {isSelf && <span className="connect-self-badge">{t('This computer')}</span>}
                            {isActiveRemote && <span className="connect-self-badge is-active">{t('Connected')}</span>}
                          </div>
                          {subtitle && <p className="connect-env-subtitle">{subtitle}</p>}
                        </div>
                      </div>
                      <div className="connect-row-actions">
                        {!connect.remote && !isCurrentView && (isSelf || env.endpoint.httpBaseUrl.startsWith('https://')) && (
                          <button
                            type="button"
                            className="connect-subtle-btn"
                            disabled={Boolean(busy)}
                            onClick={() => void switchToEnvironment(isSelf ? null : env.environmentId)}
                          >
                            {switchingThis ? t('Switching…') : t('Switch')}
                          </button>
                        )}
                        {!(connect.remote && isSelf) && (confirming ? (
                          <>
                            <button
                              type="button"
                              className="connect-ghost-danger-btn is-confirming"
                              disabled={Boolean(busy)}
                              onClick={() => void removeRemoteEnvironment(env.environmentId)}
                            >
                              {t('Confirm')}
                            </button>
                            <button
                              type="button"
                              className="connect-subtle-btn"
                              autoFocus
                              disabled={Boolean(busy)}
                              onClick={() => setConfirmRemoveId('')}
                            >
                              {t('Cancel')}
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="connect-ghost-danger-btn"
                            disabled={Boolean(busy)}
                            onClick={() => setConfirmRemoveId(env.environmentId)}
                          >
                            {t('Remove')}
                          </button>
                        ))}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
