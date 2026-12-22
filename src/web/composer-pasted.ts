import { browserStorage } from './storage.ts';

export const PASTED_TEXT_CHAR_THRESHOLD = 1500;
export const PASTED_TEXT_LINE_THRESHOLD = 25;
export const MAX_PASTED_CHUNKS = 20;

export interface PastedTextChunk {
  readonly id: string;
  readonly text: string;
  readonly createdAt: number;
}

export type PastedDraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const textEncoder = new TextEncoder();

function defaultNewId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `paste-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

export function countPastedLines(text: string): number {
  if (!text) return 0;
  return normalizeLineEndings(text).split('\n').length;
}

export function pastedByteSize(text: string): number {
  if (!text) return 0;
  return textEncoder.encode(text).byteLength;
}

export function formatPastedSize(bytes: number): string {
  if (bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`;
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024;
    return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function shouldChipPastedText(
  text: string,
  options?: { readonly bypass?: boolean },
): boolean {
  if (options?.bypass || !text) return false;
  if (text.length >= PASTED_TEXT_CHAR_THRESHOLD) return true;
  return countPastedLines(text) >= PASTED_TEXT_LINE_THRESHOLD;
}

/** Non-Latin layouts may report a localized key; fall back to physical KeyV. */
function isVKey(event: { readonly key: string; readonly code?: string }): boolean {
  const key = event.key.toLowerCase();
  return /^[a-z]$/.test(key) ? key === 'v' : event.code === 'KeyV';
}

/** Cmd+Shift+V or Option+Shift+Cmd+V (macOS) / Ctrl+Shift+V (other platforms) bypasses auto-chipping. */
export function isPasteAsPlainTextShortcut(
  event: {
    readonly key: string;
    readonly code?: string;
    readonly metaKey: boolean;
    readonly ctrlKey: boolean;
    readonly altKey: boolean;
    readonly shiftKey: boolean;
  },
  macPlatform: boolean,
): boolean {
  return (
    isVKey(event) &&
    event.shiftKey &&
    (macPlatform ? event.metaKey && !event.ctrlKey : !event.altKey && event.ctrlKey && !event.metaKey)
  );
}

export interface PastedChunkSummary {
  readonly lines: number;
  readonly bytes: number;
  readonly sizeLabel: string;
  readonly preview: string;
}

export function pastedChunkSummary(chunk: Pick<PastedTextChunk, 'text'>): PastedChunkSummary {
  const normalized = normalizeLineEndings(chunk.text);
  const lines = countPastedLines(normalized);
  const bytes = pastedByteSize(normalized);
  const firstLine = normalized
    .split('\n')
    .map(line => line.trim())
    .find(line => line.length > 0) || '';
  const collapsed = firstLine.replace(/\s+/g, ' ');
  const preview = collapsed.length > 56 ? `${collapsed.slice(0, 56).trimEnd()}…` : collapsed;
  return {
    lines,
    bytes,
    sizeLabel: formatPastedSize(bytes),
    preview,
  };
}

/** Seamlessly joins typed composer text with any pasted-text chips on submit. */
export function joinDraftWithPastedText(
  draftText: string,
  chunks: readonly Pick<PastedTextChunk, 'text'>[],
): string {
  const validChunks = chunks.map(chunk => chunk.text).filter(text => text.length > 0);
  if (!validChunks.length) return draftText;
  const joinedChunks = validChunks.join('\n\n');
  if (!draftText.trim()) return joinedChunks;
  return `${draftText.trimEnd()}\n\n${joinedChunks}`;
}

/** Expands a pasted-text chip back into the textarea draft at the caret or end. */
export function inlinePastedChunkIntoDraft(
  draftText: string,
  chunkText: string,
  selection?: { readonly start: number; readonly end: number },
): { readonly text: string; readonly cursor: number } {
  if (!draftText) {
    return { text: chunkText, cursor: chunkText.length };
  }
  if (selection) {
    const start = Math.max(0, Math.min(draftText.length, selection.start));
    const end = Math.max(start, Math.min(draftText.length, selection.end));
    const before = draftText.slice(0, start);
    const after = draftText.slice(end);
    const leadingSep = before.length > 0 && !before.endsWith('\n') ? '\n' : '';
    const trailingSep = after.length > 0 && !after.startsWith('\n') ? '\n' : '';
    const inserted = `${leadingSep}${chunkText}${trailingSep}`;
    const text = `${before}${inserted}${after}`;
    return { text, cursor: start + leadingSep.length + chunkText.length };
  }
  const base = draftText.trimEnd();
  const text = base ? `${base}\n\n${chunkText}` : chunkText;
  return { text, cursor: text.length };
}

function parseStoredChunks(raw: string | null): PastedTextChunk[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: PastedTextChunk[] = [];
    for (const item of parsed) {
      if (
        item &&
        typeof item === 'object' &&
        typeof (item as PastedTextChunk).id === 'string' &&
        typeof (item as PastedTextChunk).text === 'string' &&
        (item as PastedTextChunk).text.length > 0
      ) {
        out.push({
          id: (item as PastedTextChunk).id,
          text: (item as PastedTextChunk).text,
          createdAt: typeof (item as PastedTextChunk).createdAt === 'number'
            ? (item as PastedTextChunk).createdAt
            : Date.now(),
        });
      }
      if (out.length >= MAX_PASTED_CHUNKS) break;
    }
    return out;
  } catch {
    return [];
  }
}

export class PastedTextDraft {
  private chunks: PastedTextChunk[];
  private listeners = new Set<() => void>();
  private snapshot: { readonly chunks: readonly PastedTextChunk[] };

  constructor(
    private readonly key: string,
    private readonly storage: PastedDraftStorage = browserStorage,
    private readonly newId: () => string = defaultNewId,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.chunks = parseStoredChunks(storage.getItem(key));
    this.snapshot = { chunks: this.chunks };
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = () => this.snapshot;

  private commit(next: PastedTextChunk[]) {
    this.chunks = next.slice(0, MAX_PASTED_CHUNKS);
    this.snapshot = { chunks: this.chunks };
    if (this.chunks.length) {
      this.storage.setItem(this.key, JSON.stringify(this.chunks));
    } else {
      this.storage.removeItem(this.key);
    }
    for (const listener of this.listeners) listener();
  }

  add(text: string): PastedTextChunk | null {
    const normalized = normalizeLineEndings(text);
    if (!normalized) return null;
    if (this.chunks.length >= MAX_PASTED_CHUNKS) return null;
    const chunk: PastedTextChunk = {
      id: this.newId(),
      text: normalized,
      createdAt: this.now(),
    };
    this.commit([...this.chunks, chunk]);
    return chunk;
  }

  update(id: string, text: string): boolean {
    const normalized = normalizeLineEndings(text);
    const idx = this.chunks.findIndex(chunk => chunk.id === id);
    if (idx === -1) return false;
    if (!normalized.trim()) {
      this.remove(id);
      return true;
    }
    const next = [...this.chunks];
    next[idx] = { ...next[idx], text: normalized };
    this.commit(next);
    return true;
  }

  remove(id: string): PastedTextChunk | null {
    const existing = this.chunks.find(chunk => chunk.id === id) ?? null;
    if (!existing) return null;
    this.commit(this.chunks.filter(chunk => chunk.id !== id));
    return existing;
  }

  replaceAll(chunks: readonly PastedTextChunk[]) {
    const valid = chunks
      .filter(chunk => chunk.text.length > 0)
      .slice(0, MAX_PASTED_CHUNKS)
      .map(chunk => ({
        id: chunk.id || this.newId(),
        text: normalizeLineEndings(chunk.text),
        createdAt: typeof chunk.createdAt === 'number' ? chunk.createdAt : this.now(),
      }));
    this.commit(valid);
  }

  clear(subset?: readonly PastedTextChunk[]) {
    if (!subset) {
      if (this.chunks.length) this.commit([]);
      return;
    }
    const removeIds = new Set(subset.map(chunk => chunk.id));
    const next = this.chunks.filter(chunk => !removeIds.has(chunk.id));
    if (next.length !== this.chunks.length) this.commit(next);
  }
}

export const pastedTextDrafts = new Map<string, PastedTextDraft>();

export function getPastedTextDraft(key: string): PastedTextDraft {
  let draft = pastedTextDrafts.get(key);
  if (!draft) {
    draft = new PastedTextDraft(key, browserStorage);
    pastedTextDrafts.set(key, draft);
  }
  return draft;
}

export function clearTaskPastedStorage(taskId: string) {
  const key = `papilot:draft:pasted:${taskId}`;
  pastedTextDrafts.delete(key);
  browserStorage.removeItem(key);
}
