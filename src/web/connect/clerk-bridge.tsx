import { useAuth, useClerk, useUser } from '@clerk/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { t } from '../i18n.ts';
import type { ConnectApiFn, ConnectAuthValue } from './provider.tsx';
import {
  beginClientAccountTransition,
  bindClientSyncAccount,
  readClientSyncOwner,
  readLastServerSyncOwner,
  resolveAccountTransitionProvenance,
  savePendingAccountTransition,
} from './settings-sync.ts';

export function clerkAppearance(dark: boolean) {
  const readToken = (name: string, fallback: string) => {
    if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return fallback;
    const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return /^#[0-9a-f]{3,6}$/i.test(value) ? value : fallback;
  };
  return {
    options: { shimmer: false },
    variables: {
      colorPrimary: readToken('--primary', dark ? '#346bf1' : '#1b4ed8'),
      colorPrimaryForeground: readToken('--primary-fg', '#ffffff'),
      colorBackground: readToken('--raised', dark ? '#111111' : '#ffffff'),
      colorText: readToken('--text', dark ? '#f5f5f5' : '#18181b'),
      colorTextSecondary: readToken('--text-2', dark ? '#a3a3a3' : '#52525b'),
      colorInputBackground: readToken('--field-bg', dark ? '#0a0a0a' : '#f4f4f5'),
      colorInputText: readToken('--text', dark ? '#f5f5f5' : '#18181b'),
      borderRadius: '8px',
    },
    elements: {
      buttonArrowIcon: { display: 'none' },
      footer: { background: 'transparent' },
    },
  };
}

export function ClerkAuthBridge({
  api,
  clerkJwtTemplate,
  onSignOut,
  onAuthChange,
}: {
  api?: ConnectApiFn;
  clerkJwtTemplate?: string;
  onSignOut: () => void;
  onAuthChange: (value: ConnectAuthValue) => void;
}) {
  const { isLoaded, isSignedIn, getToken, signOut } = useAuth();
  const { user, isLoaded: userLoaded } = useUser();
  const clerk = useClerk();
  const previousUserId = useRef<string | null>(null);
  const activeUserIdRef = useRef<string | null>(isSignedIn && user?.id ? user.id : null);
  activeUserIdRef.current = isSignedIn && user?.id ? user.id : null;
  const [timedOut, setTimedOut] = useState(false);
  const fullyLoaded = isLoaded && (!isSignedIn || userLoaded);

  useEffect(() => {
    if (fullyLoaded) {
      setTimedOut(false);
      return;
    }
    const timer = window.setTimeout(() => setTimedOut(true), 10_000);
    return () => window.clearTimeout(timer);
  }, [fullyLoaded]);

  useEffect(() => {
    if (!fullyLoaded) return;
    const nextId = isSignedIn && user?.id ? user.id : null;
    const fallbackPrevId = previousUserId.current ?? readClientSyncOwner() ?? readLastServerSyncOwner();
    const provenance = resolveAccountTransitionProvenance(nextId, fallbackPrevId);
    if (provenance && nextId) {
      if (api) {
        // Persist transition provenance (including uncertain prior targets) BEFORE updating
        // browser sync owner so reloads, returns, or chained switches never lose provenance.
        savePendingAccountTransition({
          previousUserId: provenance.previousUserId,
          previousUserIds: provenance.previousUserIds,
          nextUserId: nextId,
        });
        const runTransition = async () => {
          const token = await getToken({
            ...(clerkJwtTemplate ? { template: clerkJwtTemplate } : {}),
            skipCache: true,
          });
          if (!token) {
            throw new Error(t('Could not obtain a Papilot Connect session token. Sign in and try again.'));
          }
          await api('/connect/account/transition', {
            clerkToken: token,
            expectedUserId: nextId,
            previousUserId: provenance.previousUserId,
            previousUserIds: provenance.previousUserIds,
          });
        };
        bindClientSyncAccount(nextId);
        onSignOut();
        void beginClientAccountTransition({
          previousUserId: provenance.previousUserId,
          previousUserIds: provenance.previousUserIds,
          nextUserId: nextId,
          run: runTransition,
        }).catch(() => undefined);
      } else {
        bindClientSyncAccount(nextId);
        onSignOut();
      }
    } else if (fallbackPrevId && !nextId) {
      bindClientSyncAccount(null);
      onSignOut();
    } else if (nextId) {
      bindClientSyncAccount(nextId);
    }
    previousUserId.current = nextId;
  }, [fullyLoaded, isSignedIn, user?.id, onSignOut, api, clerkJwtTemplate, getToken]);

  const getRelayToken = useCallback(async (template: string, expectedUserId?: string) => {
    const mismatchError = () => Object.assign(
      new Error(t('The signed-in Papilot Connect account changed. Refresh and try again.')),
      { status: 409 },
    );
    if (expectedUserId && user?.id !== expectedUserId) {
      throw mismatchError();
    }
    const token = await getToken({ template, skipCache: true });
    if (!token) throw new Error(t('Could not obtain a Papilot Connect session token. Sign in and try again.'));
    if (expectedUserId) {
      try {
        const parts = token.split('.');
        if (parts.length === 3) {
          const padded = parts[1]!.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(parts[1]!.length / 4) * 4, '=');
          const sub = (JSON.parse(atob(padded)) as { sub?: unknown }).sub;
          if (typeof sub === 'string' && sub.trim() && sub.trim() !== expectedUserId) {
            throw mismatchError();
          }
        }
      } catch (err) {
        if ((err as { status?: number })?.status === 409) {
          throw err;
        }
      }
    }
    return token;
  }, [getToken, user?.id]);

  const openSignIn = useCallback(() => {
    if (!isLoaded) return;
    const href = typeof window !== 'undefined' ? window.location.href : undefined;
    void clerk.redirectToSignIn({
      ...(href ? { signInForceRedirectUrl: href, signUpForceRedirectUrl: href } : {}),
    }).catch(() => undefined);
  }, [clerk, isLoaded]);

  const handleSignOut = useCallback(async (expectedUserId?: string) => {
    if (expectedUserId && activeUserIdRef.current && activeUserIdRef.current !== expectedUserId) {
      throw Object.assign(
        new Error(t('The signed-in Papilot Connect account changed. Refresh and try again.')),
        { status: 409 },
      );
    }
    onSignOut();
    await signOut();
  }, [onSignOut, signOut]);

  const handleUpdateUser = useCallback(async () => {
    try { await user?.reload(); } catch { /* Ignore transient reload failures. */ }
  }, [user]);

  const value = useMemo<ConnectAuthValue>(() => ({
    configured: true,
    loaded: fullyLoaded || timedOut,
    ...(!fullyLoaded && timedOut ? { loadError: t('Could not load Papilot Connect sign-in. Check your network and try again.') } : {}),
    signedIn: Boolean(fullyLoaded && isSignedIn),
    user: fullyLoaded && isSignedIn && user ? {
      id: user.id,
      name: user.fullName || user.username || user.primaryEmailAddress?.emailAddress || '',
      email: user.primaryEmailAddress?.emailAddress || '',
      imageUrl: user.imageUrl || '',
    } : null,
    getRelayToken,
    openSignIn,
    renderSignIn: null,
    updateUser: handleUpdateUser,
    signOut: handleSignOut,
  }), [fullyLoaded, timedOut, isSignedIn, user, getRelayToken, openSignIn, handleUpdateUser, handleSignOut]);

  useEffect(() => {
    onAuthChange(value);
  }, [value, onAuthChange]);

  return null;
}
