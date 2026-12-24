import { useEffect, useState, useSyncExternalStore, type RefObject } from 'react';
import type { FollowUpBehavior } from '../shared.ts';
import { viewOf } from './owner-window.ts';
import type { SendKeyPreference } from './send-key-preferences.ts';
import { browserStorage, storageKey } from './storage.ts';

export type { FollowUpBehavior };
export type ComposerDispatchMode = 'send' | 'queue' | 'steer';

export const FOLLOW_UP_BEHAVIOR_KEY = 'papilot:follow-up-behavior';

export function parseFollowUpBehavior(raw: string | null | undefined): FollowUpBehavior {
  return raw === 'steer' ? 'steer' : 'queue';
}

export function alternateFollowUpBehavior(behavior: FollowUpBehavior): FollowUpBehavior {
  return behavior === 'queue' ? 'steer' : 'queue';
}

export function resolveComposerDispatchMode(input: {
  running: boolean;
  defaultBehavior: FollowUpBehavior;
  alternateModifier: boolean;
}): ComposerDispatchMode {
  if (!input.running) return 'send';
  return input.alternateModifier ? alternateFollowUpBehavior(input.defaultBehavior) : input.defaultBehavior;
}

export function isMacPlatform(platform?: string): boolean {
  const value = platform ?? (typeof navigator !== 'undefined' ? navigator.platform : '');
  return /mac|iphone|ipad|ipod/i.test(value);
}

export function isAlternateDispatchModifier(
  event: Pick<KeyboardEvent | MouseEvent, 'metaKey' | 'ctrlKey'>,
  isMac = isMacPlatform(),
): boolean {
  return isMac ? Boolean(event.metaKey) : Boolean(event.ctrlKey);
}

/** Whether a keyboard submit event asks for the opposite follow-up action.
 *  With Enter-to-send: Cmd/Ctrl+Enter flips.
 *  With Cmd/Ctrl+Enter-to-send: Shift+Cmd/Ctrl+Enter flips. */
export function isAlternateSubmitKey(
  event: Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>,
  sendKey: SendKeyPreference,
  isMac = isMacPlatform(),
): boolean {
  const mod = isAlternateDispatchModifier(event, isMac);
  if (!mod || event.altKey) return false;
  return sendKey === 'mod-enter' ? Boolean(event.shiftKey) : !event.shiftKey;
}

function readFollowUpBehavior(): FollowUpBehavior {
  return parseFollowUpBehavior(browserStorage.getItem(FOLLOW_UP_BEHAVIOR_KEY));
}

let followUpBehavior: FollowUpBehavior = readFollowUpBehavior();
const listeners = new Set<() => void>();

function apply(value: FollowUpBehavior) {
  if (value === followUpBehavior) return;
  followUpBehavior = value;
  listeners.forEach(listener => listener());
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', event => {
    if (event.key === storageKey(FOLLOW_UP_BEHAVIOR_KEY) || event.key === null) {
      apply(readFollowUpBehavior());
    }
  });
}

export function saveFollowUpBehavior(value: FollowUpBehavior) {
  const normalized = parseFollowUpBehavior(value);
  if (normalized === 'queue') browserStorage.removeItem(FOLLOW_UP_BEHAVIOR_KEY);
  else browserStorage.setItem(FOLLOW_UP_BEHAVIOR_KEY, normalized);
  apply(normalized);
}

export const loadFollowUpBehavior = () => followUpBehavior;

export function useFollowUpBehavior(): FollowUpBehavior {
  return useSyncExternalStore(
    listener => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    loadFollowUpBehavior,
  );
}

/** Tracks whether the alternate-dispatch modifier is held in the host window (including pop-outs). */
export function useAlternateModifier(
  active: boolean,
  isMac = isMacPlatform(),
  sendKey: SendKeyPreference = 'enter',
  hostRef?: RefObject<HTMLElement | null>,
): boolean {
  const [pressed, setPressed] = useState(false);
  useEffect(() => {
    if (!active) {
      setPressed(false);
      return;
    }
    const win = hostRef?.current ? viewOf(hostRef.current) : (typeof window !== 'undefined' ? window : null);
    if (!win) return;
    const isHeld = (event: KeyboardEvent) => {
      const mod = isMac ? event.metaKey : event.ctrlKey;
      if (sendKey === 'mod-enter') return mod && event.shiftKey;
      return mod && !event.shiftKey;
    };
    const onKeyChange = (event: KeyboardEvent) => setPressed(isHeld(event));
    const reset = () => setPressed(false);
    win.addEventListener('keydown', onKeyChange);
    win.addEventListener('keyup', onKeyChange);
    win.addEventListener('blur', reset);
    win.document.addEventListener('visibilitychange', reset);
    return () => {
      win.removeEventListener('keydown', onKeyChange);
      win.removeEventListener('keyup', onKeyChange);
      win.removeEventListener('blur', reset);
      win.document.removeEventListener('visibilitychange', reset);
    };
  }, [active, isMac, sendKey, hostRef]);
  return pressed;
}
