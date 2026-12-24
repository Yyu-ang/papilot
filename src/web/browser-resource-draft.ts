import type { Attachment, BrowserResource, BrowserResourceInput, BrowserResourceKind } from '../shared.ts';
import type { UploadAttachment } from './attachment-draft.ts';
import { safeHttpUrl } from './browser-workflows.ts';
import { t } from './i18n.ts';

export const MAX_DRAFT_BROWSER_RESOURCES = 8;
const VALID_KINDS = new Set<BrowserResourceKind>(['figure', 'element', 'region', 'paper', 'reviews']);

export interface DraftBrowserResourceEntry {
  key: string;
  resource: BrowserResource;
  file?: File;
  localPreviewUrl?: string;
  uploading: boolean;
  error?: string;
}

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem' | 'removeItem'>;

function isSafeFavicon(value: unknown): boolean {
  if (value === undefined) return true;
  if (typeof value !== 'string' || !value || value.length > 16_384) return false;
  if (/^data:image\/(?:png|jpeg|gif|webp|x-icon|vnd\.microsoft\.icon);base64,[A-Za-z0-9+/=]+$/i.test(value)) return true;
  return Boolean(safeHttpUrl(value));
}

function isValidImageAttachment(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object') return false;
  const img = value as Record<string, unknown>;
  return typeof img.id === 'string'
    && typeof img.projectId === 'string'
    && typeof img.name === 'string'
    && typeof img.size === 'number'
    && typeof img.mime === 'string'
    && img.mime.startsWith('image/');
}

function isPersistedResource(value: unknown): value is BrowserResource {
  if (!value || typeof value !== 'object') return false;
  const r = value as Record<string, unknown>;
  return typeof r.id === 'string'
    && typeof r.kind === 'string'
    && VALID_KINDS.has(r.kind as BrowserResourceKind)
    && typeof r.title === 'string'
    && Boolean(safeHttpUrl(r.url))
    && typeof r.host === 'string'
    && typeof r.capturedAt === 'number'
    && isSafeFavicon(r.favicon)
    && isValidImageAttachment(r.image);
}

export function toBrowserResourceInput(resource: BrowserResource): BrowserResourceInput {
  const { image, ...rest } = resource;
  return {
    ...rest,
    ...(image ? { imageAttachmentId: image.id } : {}),
  };
}

/**
 * Per-composer draft store for captured Browser Resources (figures, elements,
 * regions, papers, and peer reviews). Mirrors AttachmentDraft so switching
 * tabs or tasks never mixes drafts or loses in-flight PNG uploads.
 */
export class BrowserResourceDraft {
  private entries: DraftBrowserResourceEntry[] = [];
  private error = '';
  private requests = new Map<string, AbortController>();
  private listeners = new Set<() => void>();
  private snapshot = {
    entries: this.entries,
    resources: [] as BrowserResource[],
    blocked: false,
    hasImages: false,
    error: '',
  };

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = () => this.snapshot;

  constructor(private key: string, private storage: Storage) {
    try {
      const saved: unknown = JSON.parse(storage.getItem(key) || '[]');
      if (Array.isArray(saved)) {
        this.entries = saved
          .filter(isPersistedResource)
          .slice(0, MAX_DRAFT_BROWSER_RESOURCES)
          .map(resource => ({ key: resource.id, resource, uploading: false }));
      }
    } catch {
      /* Damaged draft storage must not block the composer. */
    }
    this.changed();
  }

  private changed() {
    const ready = this.entries
      .filter(entry => !entry.uploading && !entry.error)
      .map(entry => entry.resource);
    this.snapshot = {
      entries: this.entries,
      resources: ready,
      blocked: this.entries.some(entry => entry.uploading || Boolean(entry.error)),
      hasImages: this.entries.some(entry => Boolean(entry.resource.image || entry.file)),
      error: this.error,
    };
    if (ready.length) {
      try {
        this.storage.setItem(this.key, JSON.stringify(ready));
      } catch {
        /* Ignore storage quota errors — the in-memory draft remains intact. */
      }
    } else {
      this.storage.removeItem(this.key);
    }
    for (const listener of this.listeners) listener();
  }

  async add(
    resource: BrowserResource,
    options?: { pngData?: Uint8Array; pngFilename?: string; upload?: UploadAttachment },
  ): Promise<void> {
    this.error = '';
    const safeUrl = safeHttpUrl(resource.url);
    if (!safeUrl) return;
    const normalized: BrowserResource = {
      ...resource,
      url: safeUrl,
      host: new URL(safeUrl).hostname.toLowerCase(),
      ...(resource.favicon && isSafeFavicon(resource.favicon) ? { favicon: resource.favicon } : { favicon: undefined }),
    };
    if (this.entries.length >= MAX_DRAFT_BROWSER_RESOURCES) {
      this.error = t('You can attach up to {n} browser resources per message.', { n: MAX_DRAFT_BROWSER_RESOURCES });
      this.changed();
      return;
    }
    if (options?.pngData && options.pngData.byteLength > 0 && options.upload) {
      const bytes = new Uint8Array(options.pngData.byteLength);
      bytes.set(options.pngData);
      const file = new File([bytes], options.pngFilename || 'browser-capture.png', { type: 'image/png' });
      const localPreviewUrl = typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
        ? URL.createObjectURL(file)
        : undefined;
      const entry: DraftBrowserResourceEntry = {
        key: normalized.id,
        resource: normalized,
        file,
        localPreviewUrl,
        uploading: true,
      };
      this.entries = [...this.entries, entry];
      this.changed();
      await this.upload(entry.key, options.upload);
      return;
    }
    this.entries = [...this.entries, { key: normalized.id, resource: normalized, uploading: false }];
    this.changed();
  }

  async upload(key: string, send: UploadAttachment): Promise<void> {
    const entry = this.entries.find(item => item.key === key);
    if (!entry?.file || this.requests.has(key)) return;
    const controller = new AbortController();
    this.requests.set(key, controller);
    this.entries = this.entries.map(item => item.key === key ? { ...item, uploading: true, error: undefined } : item);
    this.changed();
    try {
      const attachment: Attachment = await send(entry.file, controller.signal);
      let revokeUrl: string | undefined;
      this.entries = this.entries.map(item => {
        if (item.key !== key) return item;
        revokeUrl = item.localPreviewUrl;
        return {
          key: item.key,
          resource: { ...item.resource, image: attachment },
          uploading: false,
        };
      });
      if (revokeUrl) URL.revokeObjectURL(revokeUrl);
    } catch (error) {
      this.entries = this.entries.map(item => item.key === key
        ? { ...item, uploading: false, error: error instanceof Error ? error.message : t('Preview upload failed. Please retry.') }
        : item);
    } finally {
      this.requests.delete(key);
      this.changed();
    }
  }

  remove(key: string): Attachment | undefined {
    this.requests.get(key)?.abort();
    const removed = this.entries.find(item => item.key === key);
    if (removed?.localPreviewUrl) URL.revokeObjectURL(removed.localPreviewUrl);
    this.entries = this.entries.filter(item => item.key !== key);
    this.error = '';
    this.changed();
    return removed?.resource.image;
  }

  toInputs(): BrowserResourceInput[] {
    return this.snapshot.resources.map(toBrowserResourceInput);
  }

  clear(sent: BrowserResource[]): void {
    const ids = new Set(sent.map(item => item.id));
    for (const entry of this.entries) {
      if (ids.has(entry.resource.id) && entry.localPreviewUrl) {
        URL.revokeObjectURL(entry.localPreviewUrl);
      }
    }
    this.entries = this.entries.filter(entry => !ids.has(entry.resource.id));
    this.error = '';
    this.changed();
  }
}

export const browserResourceDrafts = new Map<string, BrowserResourceDraft>();

export function getBrowserResourceDraft(key: string, storage: Storage): BrowserResourceDraft {
  let draft = browserResourceDrafts.get(key);
  if (!draft) {
    draft = new BrowserResourceDraft(key, storage);
    browserResourceDrafts.set(key, draft);
  }
  return draft;
}
