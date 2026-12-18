import { useSyncExternalStore } from 'react';
import { isPlayground } from './playground-mode.ts';

// Installable-app support. Everything here is a progressive enhancement that
// only exists in a secure context (HTTPS, or localhost): over plain HTTP on a
// LAN address the browser offers no service worker and no install prompt, and
// Papilot simply runs as a normal web page. The manifest itself is still
// readable there; it just cannot make the page installable.

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

let deferredPrompt: BeforeInstallPromptEvent | null = null;
let installed = false;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach(listener => listener());

function runningInstalled(): boolean {
  return installed
    || (typeof window !== 'undefined'
      && (window.matchMedia('(display-mode: standalone)').matches
        || (navigator as { standalone?: boolean }).standalone === true));
}

let started = false;

/** Register the shell service worker and capture the install prompt, if the
 *  browser offers either. Failures are silent: neither is load-bearing. */
export function initPwa() {
  // The desktop app is already installed and serves its own shell; a
  // service worker there only risks stale-shell and restart surprises.
  if (started || isPlayground || typeof window === 'undefined' || window.papilotDesktop) return;
  started = true;
  window.addEventListener('beforeinstallprompt', event => {
    // Keep the browser's own mini-infobar away; Settings → About Papilot
    // offers the install entry instead, only while prompting is possible.
    event.preventDefault();
    deferredPrompt = event as BeforeInstallPromptEvent;
    notify();
  });
  window.addEventListener('appinstalled', () => {
    installed = true;
    deferredPrompt = null;
    notify();
  });
  if (window.isSecureContext && 'serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => undefined);
  }
}

/** Whether an install entry should be shown, and the action behind it. The
 *  entry stays hidden when already installed or when the browser never
 *  offered a prompt (unsupported browser, or plain HTTP). */
export function useInstallPrompt(): { canInstall: boolean; install: () => Promise<void> } {
  const canInstall = useSyncExternalStore(
    listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    () => deferredPrompt !== null && !runningInstalled(),
    () => false,
  );
  return {
    canInstall,
    install: async () => {
      // The captured event is single-use: take it before prompting so the
      // entry hides unless the browser offers a fresh prompt.
      const prompt = deferredPrompt;
      deferredPrompt = null;
      notify();
      if (!prompt) return;
      try {
        await prompt.prompt();
        if ((await prompt.userChoice).outcome === 'accepted') installed = true;
      } catch {
        // Dismissed or refused by the browser; nothing to surface.
      }
      notify();
    },
  };
}
