import { createContext, useContext } from 'react';
import { MAX_FAVORITE_MODELS, normalizeFavoriteModels, type AgentId, type FavoriteModel, type RuntimeStatus } from '../shared.ts';
import { readFavoriteModels, saveFavoriteModels, useAgentPreferenceChanges } from './agent-preferences.ts';

/** Provider descriptor used by the picker rail and favorite resolution.
 *  Today id === agent (single instance per agent); badge and providerId
 *  reserve the shape for multi-instance providers later. */
export interface AgentProvider {
  id: string;
  agent: AgentId;
  label: string;
  badge?: string;
  runtime?: RuntimeStatus;
  allowUnknownDefault?: boolean;
}

export function favoriteKey(agent: AgentId, model: string, providerId?: string) {
  return `${providerId || agent}\0${model}`;
}

export function isFavoriteModel(favorites: readonly FavoriteModel[], agent: AgentId, model: string, providerId?: string) {
  const key = favoriteKey(agent, model, providerId);
  return favorites.some(item => favoriteKey(item.agent, item.model, item.providerId) === key);
}

export function favoriteIndex(favorites: readonly FavoriteModel[], agent: AgentId, model: string, providerId?: string) {
  const key = favoriteKey(agent, model, providerId);
  return favorites.findIndex(item => favoriteKey(item.agent, item.model, item.providerId) === key);
}

export function toggleFavoriteModel(favorites: readonly FavoriteModel[], agent: AgentId, model: string, providerId?: string): FavoriteModel[] {
  const key = favoriteKey(agent, model, providerId);
  if (favorites.some(item => favoriteKey(item.agent, item.model, item.providerId) === key)) {
    return favorites.filter(item => favoriteKey(item.agent, item.model, item.providerId) !== key);
  }
  if (favorites.length >= MAX_FAVORITE_MODELS) return [...favorites];
  return normalizeFavoriteModels([...favorites, { agent, ...(providerId && providerId !== agent ? { providerId } : {}), model }], null);
}

export function moveFavoriteModel(favorites: readonly FavoriteModel[], from: number, to: number): FavoriteModel[] {
  if (from < 0 || from >= favorites.length || to < 0 || to >= favorites.length || from === to) return [...favorites];
  const next = [...favorites];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

export function isApplePlatform() {
  if (typeof navigator === 'undefined') return false;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');
}

/** Display label for a 0-based favorite shortcut slot (0..8 -> ⌘1..⌘9 / Ctrl+1..9). */
export function favoriteShortcutLabel(index: number) {
  if (index < 0 || index >= 9) return '';
  return isApplePlatform() ? `⌘${index + 1}` : `Ctrl+${index + 1}`;
}

/** Returns 0..8 when the event matches Cmd+1..9 (Apple) or Ctrl+1..9 (other), else -1. */
export function favoriteShortcutIndex(event: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>): number {
  if (event.altKey || event.shiftKey) return -1;
  const apple = isApplePlatform();
  const mod = apple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!mod) return -1;
  if (/^[1-9]$/.test(event.key)) return Number(event.key) - 1;
  if (/^Digit[1-9]$/.test(event.code)) return Number(event.code.slice(5)) - 1;
  return -1;
}

export type PickerShortcutCommand = 'toggle' | 'permissions' | 'previousProvider' | 'nextProvider';

/** Matches T3 Code's Mod+Shift picker keybindings:
 *  - Mod+Shift+M: open/toggle model picker
 *  - Mod+Shift+A: open permissions menu
 *  - Mod+Shift+ArrowUp / ArrowDown: switch provider rail tab while open */
export function pickerShortcutCommand(
  event: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>,
): PickerShortcutCommand | null {
  if (event.altKey || !event.shiftKey) return null;
  const apple = isApplePlatform();
  const mod = apple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!mod) return null;
  const key = event.key.toLowerCase();
  if (key === 'm' || event.code === 'KeyM') return 'toggle';
  if (key === 'a' || event.code === 'KeyA') return 'permissions';
  if (event.key === 'ArrowUp') return 'previousProvider';
  if (event.key === 'ArrowDown') return 'nextProvider';
  return null;
}

/** Display label for the picker toggle shortcut (⌘⇧M on Apple, Ctrl+Shift+M elsewhere). */
export function pickerToggleShortcutLabel(): string {
  return isApplePlatform() ? '⌘⇧M' : 'Ctrl+Shift+M';
}

export interface FavoriteModelsContextValue {
  favorites: FavoriteModel[];
  setFavorites: (next: FavoriteModel[]) => void;
  toggleFavorite: (agent: AgentId, model: string, providerId?: string) => void;
}

export const FavoriteModelsContext = createContext<FavoriteModelsContextValue | null>(null);

/** Reads and updates favorite models through the host context when mounted,
 *  falling back to browserStorage when rendered standalone or in tests. */
export function useFavoriteModels(): FavoriteModelsContextValue {
  const ctx = useContext(FavoriteModelsContext);
  useAgentPreferenceChanges();
  if (ctx) return ctx;
  const favorites = readFavoriteModels();
  return {
    favorites,
    setFavorites: next => saveFavoriteModels(next),
    toggleFavorite: (agent, model, providerId) => saveFavoriteModels(toggleFavoriteModel(readFavoriteModels(), agent, model, providerId)),
  };
}
