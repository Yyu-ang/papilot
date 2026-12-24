import { useSyncExternalStore } from 'react';
import { browserStorage, storageKey } from './storage.ts';

export type SendKeyPreference = 'enter' | 'mod-enter';
const KEY = 'papilot:send-key';

function readSendKey(): SendKeyPreference {
  return browserStorage.getItem(KEY) === 'mod-enter' ? 'mod-enter' : 'enter';
}

let sendKey: SendKeyPreference = readSendKey();
const listeners = new Set<() => void>();

function apply(value: SendKeyPreference) {
  if (value === sendKey) return;
  sendKey = value;
  listeners.forEach(listener => listener());
}

if (typeof window !== 'undefined') window.addEventListener('storage', event => {
  if (event.key === storageKey(KEY) || event.key === null) apply(readSendKey());
});

export function saveSendKeyPreference(value: SendKeyPreference) {
  if (value === 'enter') browserStorage.removeItem(KEY);
  else browserStorage.setItem(KEY, value);
  apply(value);
}

export const loadSendKeyPreference = () => sendKey;

export function useSendKeyPreference() {
  return useSyncExternalStore(
    listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    loadSendKeyPreference,
  );
}
