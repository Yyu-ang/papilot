import { browserStorage } from './storage.ts';
import { normalizeLineEndings, type PastedTextChunk } from './composer-pasted.ts';

export const MAX_STASH_ENTRIES = 100;
const STASH_SCHEMA_VERSION = 1;
const SNIPPET_MAX_CHARS = 90;

export interface ComposerStashEntry {
  readonly id: string;
  readonly createdAt: number;
  readonly text: string;
  readonly skillId?: string;
  readonly pasted?: readonly PastedTextChunk[];
}

export interface ComposerStashPayload {
  readonly text: string;
  readonly skillId?: string | null;
  readonly pasted?: readonly PastedTextChunk[];
}

export type StashStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function defaultNewId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `stash-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const graphemeSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;

export function hasStashableContent(payload: ComposerStashPayload): boolean {
  return Boolean(
    payload.text.trim().length > 0 ||
    (payload.skillId && payload.skillId.trim().length > 0) ||
    (payload.pasted && payload.pasted.some(chunk => chunk.text.length > 0)),
  );
}

function normalizePayload(payload: ComposerStashPayload): {
  readonly text: string;
  readonly skillId?: string;
  readonly pasted?: readonly PastedTextChunk[];
} {
  const text = normalizeLineEndings(payload.text).trimEnd();
  const skillId = payload.skillId?.trim() || undefined;
  const pasted = payload.pasted
    ?.filter(chunk => chunk.text.length > 0)
    .map(chunk => ({
      id: chunk.id,
      text: normalizeLineEndings(chunk.text),
      createdAt: chunk.createdAt,
    }));
  return {
    text,
    ...(skillId ? { skillId } : {}),
    ...(pasted && pasted.length > 0 ? { pasted } : {}),
  };
}

export function stashPayloadSignature(payload: ComposerStashPayload): string {
  const normalized = normalizePayload(payload);
  return JSON.stringify([
    normalized.text,
    normalized.skillId ?? '',
    (normalized.pasted ?? []).map(chunk => chunk.text),
  ]);
}

export function truncateSnippet(text: string, maxChars = SNIPPET_MAX_CHARS): string {
  const collapsed = text.trim().replace(/\s+/g, ' ');
  if (collapsed.length <= maxChars) return collapsed;
  const end = graphemeSegmenter?.segment(collapsed).containing(maxChars)?.index ?? maxChars;
  return `${collapsed.slice(0, end).trimEnd()}…`;
}

export function stashEntrySnippet(entry: Pick<ComposerStashEntry, 'text' | 'pasted'>): string {
  const trimmed = entry.text.trim();
  if (trimmed.length > 0) return truncateSnippet(trimmed);
  const firstPasted = entry.pasted?.find(chunk => chunk.text.trim().length > 0);
  if (firstPasted) return truncateSnippet(firstPasted.text);
  return '';
}

function isSKey(event: { readonly key: string; readonly code?: string }): boolean {
  if (event.code === 'KeyS') return true;
  return event.key.toLowerCase() === 's';
}

/** Matches Alt+Shift+S or Ctrl+Shift+S (without Meta) to stash or open stash. */
export function isStashShortcut(event: {
  readonly key: string;
  readonly code?: string;
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly metaKey: boolean;
}): boolean {
  if (!event.shiftKey || event.metaKey || !isSKey(event)) return false;
  return (event.altKey && !event.ctrlKey) || (event.ctrlKey && !event.altKey);
}

function parseEntry(raw: unknown): ComposerStashEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.id !== 'string' || !candidate.id) return null;
  if (typeof candidate.text !== 'string') return null;
  const createdAt = typeof candidate.createdAt === 'number' && Number.isFinite(candidate.createdAt)
    ? candidate.createdAt
    : Date.now();
  const skillId = typeof candidate.skillId === 'string' && candidate.skillId.trim()
    ? candidate.skillId.trim()
    : undefined;
  let pasted: PastedTextChunk[] | undefined;
  if (Array.isArray(candidate.pasted)) {
    const valid: PastedTextChunk[] = [];
    for (const item of candidate.pasted) {
      if (
        item &&
        typeof item === 'object' &&
        typeof (item as PastedTextChunk).id === 'string' &&
        typeof (item as PastedTextChunk).text === 'string' &&
        (item as PastedTextChunk).text.length > 0
      ) {
        valid.push({
          id: (item as PastedTextChunk).id,
          text: normalizeLineEndings((item as PastedTextChunk).text),
          createdAt: typeof (item as PastedTextChunk).createdAt === 'number'
            ? (item as PastedTextChunk).createdAt
            : createdAt,
        });
      }
    }
    if (valid.length > 0) pasted = valid;
  }
  const entry: ComposerStashEntry = {
    id: candidate.id,
    createdAt,
    text: normalizeLineEndings(candidate.text),
    ...(skillId ? { skillId } : {}),
    ...(pasted ? { pasted } : {}),
  };
  return hasStashableContent(entry) ? entry : null;
}

function readStoredEntries(raw: string | null): ComposerStashEntry[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    const list = Array.isArray(parsed)
      ? parsed
      : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { entries?: unknown }).entries))
        ? (parsed as { entries: unknown[] }).entries
        : [];
    const entries: ComposerStashEntry[] = [];
    const seen = new Set<string>();
    for (const item of list) {
      const entry = parseEntry(item);
      if (!entry || seen.has(entry.id)) continue;
      seen.add(entry.id);
      entries.push(entry);
      if (entries.length >= MAX_STASH_ENTRIES) break;
    }
    return entries;
  } catch {
    return [];
  }
}

export interface StashWriteResult {
  readonly written: boolean;
  readonly full: boolean;
  readonly deduplicated: boolean;
  readonly entry: ComposerStashEntry | null;
}

export interface StashRestoreResult {
  readonly restored: ComposerStashEntry | null;
  readonly swapped: boolean;
  readonly swappedEntry: ComposerStashEntry | null;
  readonly failed?: boolean;
}

export class ComposerStashStore {
  private entries: ComposerStashEntry[];
  private listeners = new Set<() => void>();
  private snapshot: { readonly entries: readonly ComposerStashEntry[] };

  private readStorage(): string | null {
    try {
      return this.storage.getItem(this.key);
    } catch {
      return null;
    }
  }

  constructor(
    private readonly key: string,
    private readonly storage: StashStorage = browserStorage,
    private readonly newId: () => string = defaultNewId,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.entries = readStoredEntries(this.readStorage());
    this.snapshot = { entries: this.entries };
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = () => this.snapshot;

  syncFromStorage() {
    const next = readStoredEntries(this.readStorage());
    if (JSON.stringify(next) === JSON.stringify(this.entries)) return;
    this.entries = next;
    this.snapshot = { entries: this.entries };
    for (const listener of this.listeners) listener();
  }

  private persist(next: ComposerStashEntry[]): boolean {
    try {
      if (next.length === 0) {
        this.storage.removeItem(this.key);
      } else {
        const serialized = JSON.stringify({ version: STASH_SCHEMA_VERSION, entries: next });
        // Verify durable localStorage write when backed by browserStorage so a
        // QuotaExceededError never silently degrades into a volatile fallback map
        // and tricks the caller into clearing the durable composer draft.
        if (this.storage === browserStorage && typeof globalThis.localStorage !== 'undefined') {
          globalThis.localStorage.setItem(this.key, serialized);
        }
        this.storage.setItem(this.key, serialized);
      }
      this.entries = next;
      this.snapshot = { entries: this.entries };
      for (const listener of this.listeners) listener();
      return true;
    } catch {
      return false;
    }
  }

  stash(payload: ComposerStashPayload): StashWriteResult {
    if (!hasStashableContent(payload)) {
      return { written: false, full: false, deduplicated: false, entry: null };
    }
    this.syncFromStorage();
    const normalized = normalizePayload(payload);
    const sig = stashPayloadSignature(normalized);
    const existingIdx = this.entries.findIndex(item => stashPayloadSignature(item) === sig);
    if (existingIdx !== -1) {
      const updated: ComposerStashEntry = {
        ...this.entries[existingIdx],
        ...normalized,
        createdAt: this.now(),
      };
      const next = [updated, ...this.entries.filter((_, idx) => idx !== existingIdx)];
      const ok = this.persist(next);
      return { written: ok, full: false, deduplicated: true, entry: ok ? updated : null };
    }
    if (this.entries.length >= MAX_STASH_ENTRIES) {
      return { written: false, full: true, deduplicated: false, entry: null };
    }
    const entry: ComposerStashEntry = {
      id: this.newId(),
      createdAt: this.now(),
      ...normalized,
    };
    const next = [entry, ...this.entries];
    const ok = this.persist(next);
    return { written: ok, full: false, deduplicated: false, entry: ok ? entry : null };
  }

  restore(id: string, currentDraft?: ComposerStashPayload): StashRestoreResult {
    this.syncFromStorage();
    const target = this.entries.find(item => item.id === id) ?? null;
    if (!target) {
      return { restored: null, swapped: false, swappedEntry: null };
    }
    let next = this.entries.filter(item => item.id !== id);
    let swappedEntry: ComposerStashEntry | null = null;
    if (currentDraft && hasStashableContent(currentDraft)) {
      const normalized = normalizePayload(currentDraft);
      const sig = stashPayloadSignature(normalized);
      const dupIdx = next.findIndex(item => stashPayloadSignature(item) === sig);
      if (dupIdx !== -1) {
        swappedEntry = {
          ...next[dupIdx],
          ...normalized,
          createdAt: this.now(),
        };
        next = [swappedEntry, ...next.filter((_, idx) => idx !== dupIdx)];
      } else if (next.length < MAX_STASH_ENTRIES) {
        swappedEntry = {
          id: this.newId(),
          createdAt: this.now(),
          ...normalized,
        };
        next = [swappedEntry, ...next];
      }
    }
    const ok = this.persist(next);
    if (!ok) {
      return {
        restored: null,
        swapped: false,
        swappedEntry: null,
        failed: true,
      };
    }
    return {
      restored: target,
      swapped: swappedEntry !== null,
      swappedEntry,
    };
  }

  remove(id: string): ComposerStashEntry | null {
    this.syncFromStorage();
    const target = this.entries.find(item => item.id === id) ?? null;
    if (!target) return null;
    this.persist(this.entries.filter(item => item.id !== id));
    return target;
  }
}

export const composerStashStores = new Map<string, ComposerStashStore>();

export function clearTaskStashStorage(taskId: string) {
  const key = `papilot:draft:stash:${taskId}`;
  composerStashStores.delete(key);
  browserStorage.removeItem(key);
}

export function getComposerStashStore(key: string): ComposerStashStore {
  let store = composerStashStores.get(key);
  if (!store) {
    store = new ComposerStashStore(key, browserStorage);
    composerStashStores.set(key, store);
  }
  return store;
}
