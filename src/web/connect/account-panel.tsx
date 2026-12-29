import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { ConnectState } from '../../shared.ts';
import {
  readPendingConnectCleanup,
  savePendingConnectCleanup,
  signOutConnectSession,
  type ConnectApi,
} from './connect-settings.tsx';
import { readClientSyncOwner, readLastServerSyncOwner } from './settings-sync.ts';
import { ActionMenu, type MenuAction } from '../action-menu.tsx';
import { initialsFor } from '../host-account-menu.tsx';
import { t, tn } from '../i18n.ts';
import { ErrorReportView } from '../../../engine/src/web/ErrorReport.tsx';
import { buildErrorReport } from '../../../engine/src/core/error-report.ts';
import { Icon } from '../icons.tsx';
import { setActiveRemoteScope } from '../storage.ts';
import { useConnectAuth } from './provider.tsx';
import {
  addRelayAccountEmail,
  deleteRelayAccount,
  deleteRelayAccountEmail,
  disconnectRelayExternalAccount,
  getRelayAccountProfile,
  resendRelayAccountEmailCode,
  setPrimaryRelayAccountEmail,
  startRelayExternalAccountConnect,
  updateRelayAccountProfile,
  verifyRelayAccountEmail,
  type RelayAccountProfile,
} from './relay-client.ts';

type OAuthProvider = 'google' | 'github';

const SUPPORTED_PROVIDERS: readonly OAuthProvider[] = ['google', 'github'];

function GoogleMark() {
  return (
    <svg className="connect-provider-icon" viewBox="0 0 18 18" width="16" height="16" aria-hidden="true">
      <path fill="#4285F4" d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.7-1.57 2.68-3.88 2.68-6.62Z" />
      <path fill="#34A853" d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.8.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.03-3.7H.96v2.33A9 9 0 0 0 9 18Z" />
      <path fill="#FBBC05" d="M3.97 10.72a5.4 5.4 0 0 1 0-3.44V4.95H.96a9 9 0 0 0 0 8.1l3.01-2.33Z" />
      <path fill="#EA4335" d="M9 3.58c1.32 0 2.51.45 3.44 1.35l2.58-2.58C13.46.89 11.43 0 9 0A9 9 0 0 0 .96 4.95l3.01 2.33C4.68 5.16 6.66 3.58 9 3.58Z" />
    </svg>
  );
}

function ProviderMark({ provider }: { provider: string }) {
  const key = provider.toLowerCase();
  if (key === 'google') return <GoogleMark />;
  if (key === 'github') return <Icon name="github" size={16} />;
  return <Icon name="cloud" size={15} />;
}

function providerDisplayName(provider: string): string {
  const key = provider.toLowerCase();
  if (key === 'google') return 'Google';
  if (key === 'github') return 'GitHub';
  if (key === 'apple') return 'Apple';
  return provider.charAt(0).toUpperCase() + provider.slice(1);
}

export function AccountSettingsPage({
  connect,
  api,
  onChanged,
  onBack,
}: {
  connect: ConnectState;
  api?: ConnectApi;
  onChanged: () => Promise<void>;
  onBack: () => void;
}) {
  const auth = useConnectAuth();
  const firstId = useId();
  const lastId = useId();
  const addEmailId = useId();
  const verifyCodeId = useId();
  const profileTabId = useId();
  const securityTabId = useId();
  const profilePanelId = useId();
  const securityPanelId = useId();
  const profileTabRef = useRef<HTMLButtonElement>(null);
  const securityTabRef = useRef<HTMLButtonElement>(null);
  const [tab, setTab] = useState<'profile' | 'security'>('profile');
  const [profile, setProfile] = useState<RelayAccountProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Profile name edit state
  const [editingProfile, setEditingProfile] = useState(false);
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [saving, setSaving] = useState(false);

  // Email add / verify / manage state
  const [addingEmail, setAddingEmail] = useState(false);
  const [newEmail, setNewEmail] = useState('');
  const [verifyingEmail, setVerifyingEmail] = useState<{ id: string; email: string } | null>(null);
  const [verifyCode, setVerifyCode] = useState('');
  const [emailBusy, setEmailBusy] = useState(false);

  // External account connect / disconnect state
  const [connectingProvider, setConnectingProvider] = useState<OAuthProvider | null>(null);
  const [disconnectingId, setDisconnectingId] = useState<string | null>(null);
  const waitingOAuthUntilRef = useRef(0);

  // Security actions
  const [signingOut, setSigningOut] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // Keep refs for unstable callbacks/flags so SettingsDialog re-renders never wipe active forms.
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const getRelayTokenRef = useRef(auth.getRelayToken);
  getRelayTokenRef.current = auth.getRelayToken;
  const editingProfileRef = useRef(editingProfile);
  editingProfileRef.current = editingProfile;
  const activeAccountIdRef = useRef<string | null>(auth.user?.id ?? null);
  activeAccountIdRef.current = auth.user?.id ?? null;
  const loadSeqRef = useRef(0);
  const mutationEpochRef = useRef(0);

  const syncUserCache = useCallback(async (updated: RelayAccountProfile, expectedUserId: string | null) => {
    const targetId = expectedUserId || updated.id || null;
    if (!targetId || activeAccountIdRef.current !== targetId) return;
    await auth.updateUser?.({
      id: targetId,
      name: updated.name,
      email: updated.email ?? '',
      imageUrl: updated.imageUrl,
    });
  }, [auth.updateUser]);

  const load = useCallback(async (silent = false) => {
    if (!auth.signedIn || !connect.relayUrl) {
      setLoading(false);
      return;
    }
    const initiatingUserId = auth.user?.id ?? null;
    const seq = ++loadSeqRef.current;
    if (!silent) setLoading(true);
    setError('');
    try {
      const token = await getRelayTokenRef.current(connect.clerkJwtTemplate, initiatingUserId ?? undefined);
      const data = await getRelayAccountProfile(connect.relayUrl, token);
      if (loadSeqRef.current !== seq || activeAccountIdRef.current !== initiatingUserId) return;
      setProfile(data);
      if (!editingProfileRef.current) {
        setFirstName(data.firstName ?? '');
        setLastName(data.lastName ?? '');
      }
    } catch (e) {
      if (loadSeqRef.current !== seq || activeAccountIdRef.current !== initiatingUserId) return;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (loadSeqRef.current === seq) setLoading(false);
    }
  }, [auth.signedIn, auth.user?.id, connect.relayUrl, connect.clerkJwtTemplate]);

  useEffect(() => {
    mutationEpochRef.current += 1;
    waitingOAuthUntilRef.current = 0;
    setProfile(null);
    setFirstName('');
    setLastName('');
    setNewEmail('');
    setVerifyCode('');
    setError('');
    setNotice('');
    setSaving(false);
    setEmailBusy(false);
    setSigningOut(false);
    setDeleting(false);
    setConnectingProvider(null);
    setDisconnectingId(null);
    setConfirmDelete(false);
    setAddingEmail(false);
    setVerifyingEmail(null);
    setEditingProfile(false);
    if (auth.loaded && !auth.signedIn) {
      onBackRef.current();
      return;
    }
    if (auth.loaded && auth.signedIn) {
      void load();
    }
    return () => {
      loadSeqRef.current += 1;
      mutationEpochRef.current += 1;
    };
  }, [auth.loaded, auth.signedIn, auth.user?.id, load]);

  useEffect(() => {
    let expectedRelayOrigin = '';
    try {
      if (connect.relayUrl) expectedRelayOrigin = new URL(connect.relayUrl).origin;
    } catch { /* ignore */ }
    const refreshAfterOAuth = (disarm: boolean) => {
      if (Date.now() > waitingOAuthUntilRef.current) {
        waitingOAuthUntilRef.current = 0;
        return;
      }
      if (disarm) waitingOAuthUntilRef.current = 0;
      setConnectingProvider(null);
      void load(true);
    };
    const onMessage = (event: MessageEvent) => {
      if (!expectedRelayOrigin || (event.origin !== expectedRelayOrigin && event.origin !== window.location.origin)) {
        return;
      }
      const payload = event.data as { type?: string } | null;
      if (payload?.type === 'papilot-account-oauth-complete') {
        refreshAfterOAuth(true);
      }
    };
    const onFocus = () => {
      if (Date.now() <= waitingOAuthUntilRef.current) {
        refreshAfterOAuth(false);
      }
    };
    window.addEventListener('message', onMessage);
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('message', onMessage);
      window.removeEventListener('focus', onFocus);
    };
  }, [connect.relayUrl, load]);

  const dirty = Boolean(
    profile && (
      firstName.trim() !== (profile.firstName ?? '') ||
      lastName.trim() !== (profile.lastName ?? '')
    ),
  );

  async function handleSaveName(event: FormEvent) {
    event.preventDefault();
    if (!dirty || saving) return;
    const initiatingUserId = profile?.id || auth.user?.id || null;
    const epoch = mutationEpochRef.current;
    const isCurrent = () =>
      mutationEpochRef.current === epoch && (!initiatingUserId || activeAccountIdRef.current === initiatingUserId);
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const token = await auth.getRelayToken(connect.clerkJwtTemplate, initiatingUserId ?? undefined);
      const updated = await updateRelayAccountProfile(connect.relayUrl, token, {
        firstName: firstName.trim(),
        lastName: lastName.trim(),
      });
      if (!isCurrent()) return;
      setProfile(updated);
      setFirstName(updated.firstName ?? '');
      setLastName(updated.lastName ?? '');
      setEditingProfile(false);
      await syncUserCache(updated, initiatingUserId);
    } catch (e) {
      if (isCurrent()) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (mutationEpochRef.current === epoch) setSaving(false);
    }
  }

  async function handleAddEmail(event: FormEvent) {
    event.preventDefault();
    const trimmed = newEmail.trim();
    if (!trimmed || emailBusy) return;
    const initiatingUserId = profile?.id || auth.user?.id || null;
    const epoch = mutationEpochRef.current;
    const isCurrent = () =>
      mutationEpochRef.current === epoch && (!initiatingUserId || activeAccountIdRef.current === initiatingUserId);
    setEmailBusy(true);
    setError('');
    setNotice('');
    try {
      const token = await auth.getRelayToken(connect.clerkJwtTemplate, initiatingUserId ?? undefined);
      const result = await addRelayAccountEmail(connect.relayUrl, token, trimmed);
      if (!isCurrent()) return;
      setProfile(result.profile);
      setAddingEmail(false);
      setNewEmail('');
      setVerifyingEmail({ id: result.emailId, email: trimmed });
      setVerifyCode('');
    } catch (e) {
      if (isCurrent()) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (mutationEpochRef.current === epoch) setEmailBusy(false);
    }
  }

  async function handleVerifyEmail(event: FormEvent) {
    event.preventDefault();
    if (!verifyingEmail || !verifyCode.trim() || emailBusy) return;
    const initiatingUserId = profile?.id || auth.user?.id || null;
    const epoch = mutationEpochRef.current;
    const isCurrent = () =>
      mutationEpochRef.current === epoch && (!initiatingUserId || activeAccountIdRef.current === initiatingUserId);
    setEmailBusy(true);
    setError('');
    setNotice('');
    try {
      const token = await auth.getRelayToken(connect.clerkJwtTemplate, initiatingUserId ?? undefined);
      const updated = await verifyRelayAccountEmail(
        connect.relayUrl,
        token,
        verifyingEmail.id,
        verifyCode.trim(),
      );
      if (!isCurrent()) return;
      setProfile(updated);
      setVerifyingEmail(null);
      setVerifyCode('');
    } catch (e) {
      if (isCurrent()) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (mutationEpochRef.current === epoch) setEmailBusy(false);
    }
  }

  async function handleResendEmailCode(emailId: string) {
    if (emailBusy) return;
    const initiatingUserId = profile?.id || auth.user?.id || null;
    const epoch = mutationEpochRef.current;
    const isCurrent = () =>
      mutationEpochRef.current === epoch && (!initiatingUserId || activeAccountIdRef.current === initiatingUserId);
    setEmailBusy(true);
    setError('');
    setNotice('');
    try {
      const token = await auth.getRelayToken(connect.clerkJwtTemplate, initiatingUserId ?? undefined);
      await resendRelayAccountEmailCode(connect.relayUrl, token, emailId);
      if (isCurrent()) setNotice(t('Verification code sent.'));
    } catch (e) {
      if (isCurrent()) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (mutationEpochRef.current === epoch) setEmailBusy(false);
    }
  }

  async function handleSetPrimaryEmail(emailId: string) {
    if (emailBusy) return;
    const initiatingUserId = profile?.id || auth.user?.id || null;
    const epoch = mutationEpochRef.current;
    const isCurrent = () =>
      mutationEpochRef.current === epoch && (!initiatingUserId || activeAccountIdRef.current === initiatingUserId);
    setEmailBusy(true);
    setError('');
    setNotice('');
    try {
      const token = await auth.getRelayToken(connect.clerkJwtTemplate, initiatingUserId ?? undefined);
      const updated = await setPrimaryRelayAccountEmail(connect.relayUrl, token, emailId);
      if (!isCurrent()) return;
      setProfile(updated);
      await syncUserCache(updated, initiatingUserId);
    } catch (e) {
      if (isCurrent()) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (mutationEpochRef.current === epoch) setEmailBusy(false);
    }
  }

  async function handleDeleteEmail(emailId: string) {
    if (emailBusy) return;
    const initiatingUserId = profile?.id || auth.user?.id || null;
    const epoch = mutationEpochRef.current;
    const isCurrent = () =>
      mutationEpochRef.current === epoch && (!initiatingUserId || activeAccountIdRef.current === initiatingUserId);
    setEmailBusy(true);
    setError('');
    setNotice('');
    try {
      const token = await auth.getRelayToken(connect.clerkJwtTemplate, initiatingUserId ?? undefined);
      const updated = await deleteRelayAccountEmail(connect.relayUrl, token, emailId);
      if (!isCurrent()) return;
      setProfile(updated);
      if (verifyingEmail?.id === emailId) {
        setVerifyingEmail(null);
        setVerifyCode('');
      }
    } catch (e) {
      if (isCurrent()) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (mutationEpochRef.current === epoch) setEmailBusy(false);
    }
  }

  async function handleStartConnectProvider(provider: OAuthProvider) {
    if (connectingProvider) return;
    const initiatingUserId = profile?.id || auth.user?.id || null;
    const epoch = mutationEpochRef.current;
    const isCurrent = () =>
      mutationEpochRef.current === epoch && (!initiatingUserId || activeAccountIdRef.current === initiatingUserId);
    setConnectingProvider(provider);
    setError('');
    setNotice('');
    const popup = window.open('about:blank', 'papilot-account-oauth', 'popup,width=520,height=680');
    try {
      const token = await auth.getRelayToken(connect.clerkJwtTemplate, initiatingUserId ?? undefined);
      const { url } = await startRelayExternalAccountConnect(connect.relayUrl, token, provider);
      if (!isCurrent()) {
        if (popup && !popup.closed) popup.close();
        return;
      }
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw new Error(t('Could not start sign-in.'));
      }
      if (parsed.protocol !== 'https:') {
        throw new Error(t('Could not start sign-in.'));
      }
      waitingOAuthUntilRef.current = Date.now() + 5 * 60_000;
      if (popup && !popup.closed) {
        popup.location.href = parsed.toString();
        popup.focus();
      } else {
        window.open(parsed.toString(), '_blank', 'noopener,noreferrer');
      }
      setConnectingProvider(null);
    } catch (e) {
      if (popup && !popup.closed) popup.close();
      if (isCurrent()) {
        waitingOAuthUntilRef.current = 0;
        setConnectingProvider(null);
        setError(e instanceof Error ? e.message : String(e));
      }
    }
  }

  async function handleDisconnectProvider(externalAccountId: string) {
    if (disconnectingId) return;
    const initiatingUserId = profile?.id || auth.user?.id || null;
    const epoch = mutationEpochRef.current;
    const isCurrent = () =>
      mutationEpochRef.current === epoch && (!initiatingUserId || activeAccountIdRef.current === initiatingUserId);
    setDisconnectingId(externalAccountId);
    setError('');
    setNotice('');
    try {
      const token = await auth.getRelayToken(connect.clerkJwtTemplate, initiatingUserId ?? undefined);
      const updated = await disconnectRelayExternalAccount(connect.relayUrl, token, externalAccountId);
      if (!isCurrent()) return;
      setProfile(updated);
    } catch (e) {
      if (isCurrent()) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (mutationEpochRef.current === epoch) setDisconnectingId(null);
    }
  }

  async function handleSignOut() {
    if (signingOut) return;
    const initiatingUserId = profile?.id || auth.user?.id || null;
    const epoch = mutationEpochRef.current;
    const isCurrent = () =>
      mutationEpochRef.current === epoch && (!initiatingUserId || activeAccountIdRef.current === initiatingUserId);
    setSigningOut(true);
    setError('');
    let clearedRemoteCookie = false;
    try {
      const result = await signOutConnectSession({ connect, api, auth, accountId: initiatingUserId });
      clearedRemoteCookie = result.clearedRemoteCookie;
      if (!clearedRemoteCookie && isCurrent()) {
        if (!connect.remote) await onChanged().catch(() => undefined);
        if (isCurrent()) onBackRef.current();
      }
    } catch (e) {
      clearedRemoteCookie = Boolean((e as { clearedRemoteCookie?: boolean })?.clearedRemoteCookie);
      if (isCurrent()) {
        if (!connect.remote && !clearedRemoteCookie) await onChanged().catch(() => undefined);
        if (isCurrent()) {
          setError(e instanceof Error ? e.message : String(e));
          setSigningOut(false);
        }
      }
    } finally {
      if (clearedRemoteCookie) {
        setActiveRemoteScope(null);
        window.location.reload();
      } else if (mutationEpochRef.current === epoch) {
        setSigningOut(false);
      }
    }
  }

  async function handleDeleteAccount() {
    if (deleting) return;
    const expectedAccountId = profile?.id || auth.user?.id || null;
    const epoch = mutationEpochRef.current;
    const isCurrent = () =>
      mutationEpochRef.current === epoch && (!expectedAccountId || activeAccountIdRef.current === expectedAccountId);
    setDeleting(true);
    setError('');
    let clearedRemoteCookie = false;
    try {
      // Only resume an already-completed remote deletion when it belongs to THIS exact account
      // and environment; never reuse another account's pending cleanup record.
      const existingPending = readPendingConnectCleanup();
      const matchesCurrentDeletion = Boolean(
        existingPending
        && existingPending.reason === 'delete-account'
        && existingPending.steps.relayDeleted === true
        && expectedAccountId
        && existingPending.accountId === expectedAccountId
        && existingPending.environmentId === connect.environmentId,
      );
      let initialSteps: Record<string, boolean> = matchesCurrentDeletion ? { ...existingPending!.steps } : {};
      if (!matchesCurrentDeletion) {
        const token = await auth.getRelayToken(connect.clerkJwtTemplate, expectedAccountId ?? undefined);
        if (!isCurrent()) return;
        await deleteRelayAccount(connect.relayUrl, token);
        initialSteps = { relayDeleted: true };
        const latestPending = readPendingConnectCleanup();
        const currentOwner = readClientSyncOwner() ?? readLastServerSyncOwner();
        const otherAccountActive = Boolean(expectedAccountId && currentOwner && currentOwner !== expectedAccountId);
        if (!otherAccountActive && (!latestPending || !latestPending.accountId || latestPending.accountId === expectedAccountId)) {
          savePendingConnectCleanup({
            reason: 'delete-account',
            accountId: expectedAccountId,
            environmentId: connect.environmentId,
            message: '',
            steps: initialSteps,
          });
        }
        if (!isCurrent()) return;
      }
      const result = await signOutConnectSession({
        connect,
        api,
        auth,
        reason: 'delete-account',
        accountId: expectedAccountId,
        initialSteps,
      });
      clearedRemoteCookie = result.clearedRemoteCookie;
      if (!clearedRemoteCookie && isCurrent()) {
        await onChanged().catch(() => undefined);
        if (isCurrent()) onBackRef.current();
      }
    } catch (e) {
      clearedRemoteCookie = Boolean((e as { clearedRemoteCookie?: boolean })?.clearedRemoteCookie);
      if (isCurrent()) {
        if (!connect.remote && !clearedRemoteCookie) await onChanged().catch(() => undefined);
        if (isCurrent()) setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (clearedRemoteCookie) {
        setActiveRemoteScope(null);
        window.location.reload();
      }
      if (mutationEpochRef.current === epoch) setDeleting(false);
    }
  }

  if (loading) {
    return (
      <div className="settings-page">
        <section className="settings-card settings-card-body">
          <div className="connect-loading-row">
            <span className="spinner" />
            <span>{t('Loading account details…')}</span>
          </div>
        </section>
      </div>
    );
  }

  if (!profile) {
    return (
      <div className="settings-page">
        <section className="settings-card settings-card-body">
          <ErrorReportView report={buildErrorReport({ operation: 'Connect failed', message: error || t('Could not load account details.'), step: 'Remote connection' })} compact />
          <button type="button" className="button secondary compact" onClick={() => void load()}>
            {t('Try again')}
          </button>
        </section>
      </div>
    );
  }

  const displayName = profile.name || profile.email || t('Account');
  const connectedProviderSet = new Set(profile.connectedAccounts.map(item => item.provider.toLowerCase()));
  const availableProviders = SUPPORTED_PROVIDERS.filter(provider => !connectedProviderSet.has(provider));

  const connectMenuActions: MenuAction[] = availableProviders.map(provider => ({
    id: provider,
    label: providerDisplayName(provider),
    icon: <ProviderMark provider={provider} />,
    disabled: Boolean(connectingProvider),
    select: () => void handleStartConnectProvider(provider),
  }));

  return (
    <div className="settings-page connect-account-page" role="region" aria-label={t('Account settings')}>
      {error && <div className="connect-banner is-error" role="alert"><Icon name="alert" size={15} /><ErrorReportView alert={false} report={buildErrorReport({ operation: 'Connect failed', message: error, step: 'Remote connection' })} compact /></div>}
      {notice && !error && <div className="connect-banner is-info" role="status"><span>{notice}</span></div>}

      <div
        className="connect-account-nav"
        role="tablist"
        aria-label={t('Account settings')}
        onKeyDown={event => {
          if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
            event.preventDefault();
            const next = tab === 'profile' ? 'security' : 'profile';
            setTab(next);
            (next === 'profile' ? profileTabRef : securityTabRef).current?.focus();
          } else if (event.key === 'Home') {
            event.preventDefault();
            setTab('profile');
            profileTabRef.current?.focus();
          } else if (event.key === 'End') {
            event.preventDefault();
            setTab('security');
            securityTabRef.current?.focus();
          }
        }}
      >
        <button
          ref={profileTabRef}
          id={profileTabId}
          type="button"
          role="tab"
          aria-selected={tab === 'profile'}
          aria-controls={profilePanelId}
          tabIndex={tab === 'profile' ? 0 : -1}
          className={'connect-account-pill' + (tab === 'profile' ? ' is-active' : '')}
          onClick={() => setTab('profile')}
        >
          <Icon name="people" size={14} />
          <span>{t('Profile')}</span>
        </button>
        <button
          ref={securityTabRef}
          id={securityTabId}
          type="button"
          role="tab"
          aria-selected={tab === 'security'}
          aria-controls={securityPanelId}
          tabIndex={tab === 'security' ? 0 : -1}
          className={'connect-account-pill' + (tab === 'security' ? ' is-active' : '')}
          onClick={() => setTab('security')}
        >
          <Icon name="shield" size={14} />
          <span>{t('Security')}</span>
        </button>
      </div>

      {tab === 'profile' ? (
        <section id={profilePanelId} className="settings-card connect-clerk-card" role="tabpanel" aria-labelledby={profileTabId}>
          <h3 className="connect-clerk-card-title">{t('Profile details')}</h3>

          <div className={'connect-clerk-row' + (!editingProfile ? ' is-centered' : '')}>
            <div className="connect-clerk-row-label">{t('Profile')}</div>
            <div className="connect-clerk-row-body">
              {editingProfile ? (
                <form className="connect-clerk-inline-form" onSubmit={event => void handleSaveName(event)}>
                  <div className="connect-clerk-form-title">{t('Update profile')}</div>
                  <div className="connect-clerk-fields">
                    <label className="connect-clerk-field" htmlFor={firstId}>
                      <span>{t('First name')}</span>
                      <input
                        id={firstId}
                        type="text"
                        autoFocus
                        value={firstName}
                        maxLength={64}
                        disabled={saving}
                        onChange={event => setFirstName(event.target.value)}
                      />
                    </label>
                    <label className="connect-clerk-field" htmlFor={lastId}>
                      <span>{t('Last name')}</span>
                      <input
                        id={lastId}
                        type="text"
                        value={lastName}
                        maxLength={64}
                        disabled={saving}
                        onChange={event => setLastName(event.target.value)}
                      />
                    </label>
                  </div>
                  <div className="connect-clerk-form-actions">
                    <button
                      type="button"
                      className="button ghost compact"
                      disabled={saving}
                      onClick={() => {
                        setFirstName(profile.firstName ?? '');
                        setLastName(profile.lastName ?? '');
                        setEditingProfile(false);
                      }}
                    >
                      {t('Cancel')}
                    </button>
                    <button type="submit" className="button primary compact" disabled={!dirty || saving}>
                      {saving ? t('Saving…') : t('Save')}
                    </button>
                  </div>
                </form>
              ) : (
                <div className="connect-clerk-profile-line">
                  <div className="connect-clerk-avatar-group">
                    {profile.imageUrl
                      ? <img className="connect-clerk-avatar" src={profile.imageUrl} alt="" />
                      : <span className="settings-account-avatar connect-clerk-avatar-fallback" aria-hidden="true">{initialsFor(profile.name, profile.email ?? '')}</span>}
                    <strong className="connect-clerk-name">{displayName}</strong>
                  </div>
                  <button
                    type="button"
                    className="connect-clerk-action-btn"
                    onClick={() => setEditingProfile(true)}
                  >
                    {t('Update profile')}
                  </button>
                </div>
              )}
            </div>
          </div>

          <div className="connect-clerk-row">
            <div className="connect-clerk-row-label">{t('Email addresses')}</div>
            <div className="connect-clerk-row-body">
              <ul className="connect-clerk-list">
                {profile.emails.map(item => {
                  const emailActions: MenuAction[] = item.primary
                    ? []
                    : [
                        item.verified
                          ? {
                              id: 'primary',
                              label: t('Set as primary'),
                              disabled: emailBusy,
                              select: () => void handleSetPrimaryEmail(item.id),
                            }
                          : {
                              id: 'verify',
                              label: t('Verify'),
                              disabled: emailBusy,
                              select: () => {
                                setAddingEmail(false);
                                setVerifyingEmail({ id: item.id, email: item.email });
                                setVerifyCode('');
                              },
                            },
                        {
                          id: 'remove',
                          label: t('Remove'),
                          danger: true,
                          disabled: emailBusy,
                          select: () => void handleDeleteEmail(item.id),
                        },
                      ];
                  return (
                    <li key={item.id} className="connect-clerk-list-row">
                      <div className="connect-clerk-list-item">
                        <span>{item.email}</span>
                        {item.primary && <span className="connect-clerk-tag">{t('Primary')}</span>}
                        {!item.verified && <span className="connect-clerk-tag">{t('Unverified')}</span>}
                      </div>
                      {emailActions.length > 0 && (
                        <ActionMenu
                          label={item.email}
                          actions={emailActions}
                          className="icon-button connect-clerk-more"
                          disabled={emailBusy}
                        />
                      )}
                    </li>
                  );
                })}
              </ul>

              {verifyingEmail ? (
                <form className="connect-clerk-inline-form connect-clerk-inline-spaced" onSubmit={event => void handleVerifyEmail(event)}>
                  <div className="connect-clerk-form-title">{t('Verify email address')}</div>
                  <p className="connect-clerk-helper">
                    {t('Enter the verification code sent to {email}.', { email: verifyingEmail.email })}
                  </p>
                  <label className="connect-clerk-field" htmlFor={verifyCodeId}>
                    <span>{t('Verification code')}</span>
                    <input
                      id={verifyCodeId}
                      type="text"
                      autoFocus
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      value={verifyCode}
                      maxLength={12}
                      disabled={emailBusy}
                      onChange={event => setVerifyCode(event.target.value)}
                    />
                  </label>
                  <div className="connect-clerk-form-actions is-split">
                    <button
                      type="button"
                      className="connect-link-button"
                      disabled={emailBusy}
                      onClick={() => void handleResendEmailCode(verifyingEmail.id)}
                    >
                      {t('Resend code')}
                    </button>
                    <div className="connect-clerk-form-actions">
                      <button
                        type="button"
                        className="button ghost compact"
                        disabled={emailBusy}
                        onClick={() => {
                          setVerifyingEmail(null);
                          setVerifyCode('');
                        }}
                      >
                        {t('Cancel')}
                      </button>
                      <button type="submit" className="button primary compact" disabled={!verifyCode.trim() || emailBusy}>
                        {emailBusy ? t('Verifying…') : t('Verify')}
                      </button>
                    </div>
                  </div>
                </form>
              ) : addingEmail ? (
                <form className="connect-clerk-inline-form connect-clerk-inline-spaced" onSubmit={event => void handleAddEmail(event)}>
                  <div className="connect-clerk-form-title">{t('Add email address')}</div>
                  <p className="connect-clerk-helper">
                    {t('We will send a verification code to confirm this email address.')}
                  </p>
                  <label className="connect-clerk-field" htmlFor={addEmailId}>
                    <span>{t('Email address')}</span>
                    <input
                      id={addEmailId}
                      type="email"
                      autoFocus
                      autoComplete="email"
                      value={newEmail}
                      disabled={emailBusy}
                      onChange={event => setNewEmail(event.target.value)}
                    />
                  </label>
                  <div className="connect-clerk-form-actions">
                    <button
                      type="button"
                      className="button ghost compact"
                      disabled={emailBusy}
                      onClick={() => {
                        setAddingEmail(false);
                        setNewEmail('');
                      }}
                    >
                      {t('Cancel')}
                    </button>
                    <button type="submit" className="button primary compact" disabled={!newEmail.trim() || emailBusy}>
                      {emailBusy ? t('Sending…') : t('Continue')}
                    </button>
                  </div>
                </form>
              ) : (
                <button
                  type="button"
                  className="connect-clerk-add-button"
                  disabled={emailBusy}
                  onClick={() => {
                    setError('');
                    setNotice('');
                    setAddingEmail(true);
                  }}
                >
                  <Icon name="plus" size={14} />
                  <span>{t('Add email address')}</span>
                </button>
              )}
            </div>
          </div>

          <div className="connect-clerk-row">
            <div className="connect-clerk-row-label">{t('Connected accounts')}</div>
            <div className="connect-clerk-row-body">
              {profile.connectedAccounts.length > 0 && (
                <ul className="connect-clerk-list">
                  {profile.connectedAccounts.map(account => (
                    <li key={account.id} className="connect-clerk-list-row">
                      <div className="connect-clerk-list-item">
                        <ProviderMark provider={account.provider} />
                        <span>{providerDisplayName(account.provider)}</span>
                        {account.label && <span className="connect-clerk-subtext">· {account.label}</span>}
                      </div>
                      <ActionMenu
                        label={providerDisplayName(account.provider)}
                        className="icon-button connect-clerk-more"
                        disabled={Boolean(disconnectingId)}
                        actions={[
                          {
                            id: 'remove',
                            label: disconnectingId === account.id ? t('Removing…') : t('Remove'),
                            danger: true,
                            disabled: Boolean(disconnectingId),
                            select: () => void handleDisconnectProvider(account.id),
                          },
                        ]}
                      />
                    </li>
                  ))}
                </ul>
              )}

              {connectMenuActions.length > 0 && (
                <div className={'connect-clerk-add-wrap' + (profile.connectedAccounts.length === 0 ? ' is-flush' : '')}>
                  <ActionMenu
                    label={t('Connect account')}
                    align="start"
                    className="connect-clerk-add-button is-flush"
                    actions={connectMenuActions}
                    disabled={Boolean(connectingProvider)}
                  >
                    <Icon name="plus" size={14} />
                    <span>{t('Connect account')}</span>
                  </ActionMenu>
                </div>
              )}
            </div>
          </div>
        </section>
      ) : (
        <section id={securityPanelId} className="settings-card connect-clerk-card" role="tabpanel" aria-labelledby={securityTabId}>
          <h3 className="connect-clerk-card-title">{t('Security')}</h3>

          <div className="connect-clerk-row is-centered">
            <div className="connect-clerk-row-label">{t('Active devices')}</div>
            <div className="connect-clerk-row-body">
              <div className="connect-clerk-profile-line">
                <span>{tn(Math.max(1, profile.activeSessionCount), '{n} active session', '{n} active sessions')}</span>
                <button
                  type="button"
                  className="connect-clerk-action-btn"
                  disabled={signingOut || deleting}
                  onClick={() => void handleSignOut()}
                >
                  {t('Sign out')}
                </button>
              </div>
            </div>
          </div>

          <div className={'connect-clerk-row' + (!confirmDelete ? ' is-centered' : '')}>
            <div className="connect-clerk-row-label">{t('Delete account')}</div>
            <div className="connect-clerk-row-body">
              {confirmDelete ? (
                <div className="connect-clerk-inline-form">
                  <div className="connect-clerk-form-title">{t('Delete account')}</div>
                  <p className="connect-clerk-helper">
                    {t('Permanently delete your cloud account, tunnels, and synced settings? Local files stay on this computer.')}
                  </p>
                  <div className="connect-clerk-form-actions">
                    <button
                      type="button"
                      className="button ghost compact"
                      autoFocus
                      disabled={deleting}
                      onClick={() => setConfirmDelete(false)}
                    >
                      {t('Cancel')}
                    </button>
                    <button
                      type="button"
                      className="button secondary compact danger-text"
                      disabled={deleting}
                      onClick={() => void handleDeleteAccount()}
                    >
                      {deleting ? t('Deleting…') : t('Confirm delete')}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="connect-clerk-profile-line">
                  <span className="connect-clerk-subtext">{t('Remove your cloud account and synced data.')}</span>
                  <button
                    type="button"
                    className="connect-clerk-action-btn danger-text"
                    disabled={signingOut || deleting}
                    onClick={() => setConfirmDelete(true)}
                  >
                    {t('Delete account')}
                  </button>
                </div>
              )}
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
