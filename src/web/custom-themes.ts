import { useSyncExternalStore } from 'react';
import {
  RESERVED_THEME_IDS,
  isValidThemeId,
  normalizeHexColor,
  type CustomTheme,
  type ImportedThemeMode,
} from '../theme-import.ts';
import { browserStorage, storageKey } from './storage.ts';

export const CUSTOM_THEMES_KEY = 'papilot:custom-themes';
// Stay under Settings Sync's 32 KB per-key limit with room for UTF-8 expansion.
export const MAX_CUSTOM_THEMES_BYTES = 28 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeMode(raw: unknown): ImportedThemeMode | undefined {
  if (!isRecord(raw)) return undefined;
  const bg = normalizeHexColor(raw.bg);
  const sidebar = normalizeHexColor(raw.sidebar);
  const canvas = normalizeHexColor(raw.canvas);
  const raised = normalizeHexColor(raw.raised);
  const text = normalizeHexColor(raw.text);
  const accent = normalizeHexColor(raw.accent);
  const primary = normalizeHexColor(raw.primary);
  if (!bg || !sidebar || !canvas || !raised || !text || !accent || !primary) return undefined;
  const line = raw.line !== undefined ? (normalizeHexColor(raw.line) ?? undefined) : undefined;
  const previewRecord = isRecord(raw.preview) ? raw.preview : null;
  const previewCanvas = (previewRecord && normalizeHexColor(previewRecord.canvas)) || bg;
  const previewAccent = (previewRecord && normalizeHexColor(previewRecord.accent)) || accent;
  const previewAction = (previewRecord && normalizeHexColor(previewRecord.action)) || primary;
  return {
    bg,
    sidebar,
    canvas,
    raised,
    text,
    accent,
    primary,
    ...(line ? { line } : {}),
    preview: { canvas: previewCanvas, accent: previewAccent, action: previewAction },
  };
}

function sanitizeTheme(raw: unknown): CustomTheme | null {
  if (!isRecord(raw)) return null;
  if (!isValidThemeId(raw.id) || RESERVED_THEME_IDS.has(raw.id)) return null;
  if (typeof raw.name !== 'string') return null;
  const name = raw.name.trim().slice(0, 48);
  if (!name) return null;
  const light = sanitizeMode(raw.light);
  const dark = sanitizeMode(raw.dark);
  if (!light && !dark) return null;

  let collection: CustomTheme['collection'];
  if (isRecord(raw.collection) && typeof raw.collection.id === 'string' && typeof raw.collection.label === 'string') {
    const id = raw.collection.id.trim().slice(0, 128);
    const label = raw.collection.label.trim().slice(0, 48);
    if (id && label) {
      collection = {
        id,
        label,
        ...(typeof raw.collection.publisher === 'string' && raw.collection.publisher.trim()
          ? { publisher: raw.collection.publisher.trim().slice(0, 64) }
          : {}),
        ...(typeof raw.collection.version === 'string' && raw.collection.version.trim()
          ? { version: raw.collection.version.trim().slice(0, 32) }
          : {}),
      };
    }
  }

  const source =
    raw.source === 'custom' || raw.source === 'imported' || raw.source === 'open-vsx'
      ? raw.source
      : undefined;

  return {
    id: raw.id,
    name,
    ...(light ? { light } : {}),
    ...(dark ? { dark } : {}),
    ...(collection ? { collection } : {}),
    ...(source ? { source } : {}),
  };
}

export function parseCustomThemes(raw: string | null): CustomTheme[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: CustomTheme[] = [];
    for (const item of parsed) {
      const theme = sanitizeTheme(item);
      if (!theme || seen.has(theme.id)) continue;
      seen.add(theme.id);
      out.push(theme);
    }
    return out;
  } catch {
    return [];
  }
}

let cachedRaw: string | null | undefined;
let cachedThemes: CustomTheme[] = [];
const listeners = new Set<() => void>();

function notifyListeners() {
  for (const listener of listeners) listener();
}

export function loadCustomThemes(): CustomTheme[] {
  const raw = browserStorage.getItem(CUSTOM_THEMES_KEY);
  if (raw === cachedRaw) return cachedThemes;
  cachedRaw = raw;
  cachedThemes = parseCustomThemes(raw);
  return cachedThemes;
}

export function saveCustomThemes(themes: readonly CustomTheme[]): CustomTheme[] {
  const sanitized = parseCustomThemes(JSON.stringify(themes));
  const serialized = JSON.stringify(sanitized);
  if (new TextEncoder().encode(serialized).byteLength > MAX_CUSTOM_THEMES_BYTES) {
    throw new Error('Theme library limit reached. Remove an existing theme before adding more.');
  }
  if (sanitized.length === 0) {
    browserStorage.removeItem(CUSTOM_THEMES_KEY);
    cachedRaw = null;
  } else {
    browserStorage.setItem(CUSTOM_THEMES_KEY, serialized);
    cachedRaw = serialized;
  }
  cachedThemes = sanitized;
  notifyListeners();
  return sanitized;
}

export function upsertCustomTheme(theme: CustomTheme): CustomTheme[] {
  const current = loadCustomThemes();
  const index = current.findIndex(item => item.id === theme.id);
  const next = index >= 0
    ? current.map((item, i) => (i === index ? theme : item))
    : [...current, theme];
  return saveCustomThemes(next);
}

export function replaceCustomThemeCollection(collectionId: string, themes: readonly CustomTheme[]): CustomTheme[] {
  const current = loadCustomThemes();
  const incomingIds = new Set(themes.map(item => item.id));
  const preserved = current.filter(
    item => item.collection?.id !== collectionId && !incomingIds.has(item.id),
  );
  return saveCustomThemes([...preserved, ...themes]);
}

export function removeCustomTheme(id: string): CustomTheme[] {
  const current = loadCustomThemes();
  const next = current.filter(item => item.id !== id);
  return saveCustomThemes(next);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (typeof window === 'undefined') {
    return () => { listeners.delete(listener); };
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== storageKey(CUSTOM_THEMES_KEY)) return;
    cachedRaw = undefined;
    listener();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

export function useCustomThemes(): CustomTheme[] {
  return useSyncExternalStore(subscribe, loadCustomThemes, loadCustomThemes);
}
