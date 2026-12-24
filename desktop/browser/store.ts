import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  asBrowserFavicon,
  BROWSER_DOWNLOADS_MAX,
  BROWSER_TITLE_MAX,
  isBrowserZoomFactor,
  isValidBrowserKey,
  type BrowserDownloadRecord,
  type BrowserDownloadStatus,
} from './types.js';
import { isRestorableBrowserUrl } from './url.js';

export interface SavedBrowserPage {
  url: string;
  title: string;
  zoomFactor: number;
  favicon?: string;
}

export interface SavedProjectLayout {
  tabIds: string[];
  activeTabId: string | null;
}

interface PersistedSessions {
  version: 1;
  projects: Record<string, SavedProjectLayout>;
  pages: Record<string, SavedBrowserPage>;
}

const VALID_DOWNLOAD_STATUS = new Set<BrowserDownloadStatus>(['progressing', 'completed', 'cancelled', 'interrupted']);

function atomicWriteJson(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function preserveCorruptFile(file: string): void {
  try {
    fs.renameSync(file, `${file}.invalid-${randomUUID()}`);
  } catch { /* best effort */ }
}

/**
 * Persists per-project browser tab lists and saved page metadata.
 * Tabs are strictly isolated by projectId while sharing one global login session.
 */
export class BrowserSessionStore {
  private projects: Record<string, SavedProjectLayout> = Object.create(null);
  private pages: Record<string, SavedBrowserPage> = Object.create(null);
  private writeTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly file: string) {
    try {
      this.load();
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      preserveCorruptFile(file);
      this.projects = Object.create(null);
      this.pages = Object.create(null);
    }
  }

  private load(): void {
    let raw: string;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new SyntaxError('Invalid browser sessions root');
    }
    const record = parsed as Record<string, unknown>;
    if (record.version !== 1 || !record.projects || typeof record.projects !== 'object' || Array.isArray(record.projects)) {
      throw new SyntaxError('Invalid browser sessions format');
    }

    const seenTabs = new Set<string>();
    const rawProjects = record.projects as Record<string, unknown>;
    for (const [projectId, value] of Object.entries(rawProjects)) {
      if (!isValidBrowserKey(projectId) || !value || typeof value !== 'object' || Array.isArray(value)) continue;
      const entry = value as Record<string, unknown>;
      if (!Array.isArray(entry.tabIds)) continue;
      const tabIds: string[] = [];
      for (const tabId of entry.tabIds) {
        if (isValidBrowserKey(tabId) && !seenTabs.has(tabId)) {
          seenTabs.add(tabId);
          tabIds.push(tabId);
        }
      }
      if (!tabIds.length) continue;
      const active = typeof entry.activeTabId === 'string' && tabIds.includes(entry.activeTabId)
        ? entry.activeTabId
        : tabIds[0] ?? null;
      this.projects[projectId] = { tabIds, activeTabId: active };
    }

    const rawPages = record.pages;
    if (rawPages && typeof rawPages === 'object' && !Array.isArray(rawPages)) {
      for (const tabId of seenTabs) {
        const page = (rawPages as Record<string, unknown>)[tabId];
        if (!page || typeof page !== 'object' || Array.isArray(page)) continue;
        const p = page as Record<string, unknown>;
        if (!isRestorableBrowserUrl(p.url)) continue;
        const favicon = asBrowserFavicon(p.favicon);
        this.pages[tabId] = {
          url: p.url,
          title: typeof p.title === 'string' ? p.title.slice(0, BROWSER_TITLE_MAX) : '',
          zoomFactor: isBrowserZoomFactor(p.zoomFactor) ? p.zoomFactor : 1,
          ...(favicon ? { favicon } : {}),
        };
      }
    }
  }

  getProjectLayout(projectId: string): SavedProjectLayout | undefined {
    if (!isValidBrowserKey(projectId)) return undefined;
    const layout = this.projects[projectId];
    return layout ? { tabIds: [...layout.tabIds], activeTabId: layout.activeTabId } : undefined;
  }

  listProjectIds(): string[] {
    return Object.keys(this.projects);
  }

  saveProjectLayout(projectId: string, layout: SavedProjectLayout): void {
    if (!isValidBrowserKey(projectId)) return;
    const tabIds = [...new Set(layout.tabIds.filter(isValidBrowserKey))];
    if (!tabIds.length) {
      if (projectId in this.projects) {
        delete this.projects[projectId];
        this.scheduleWrite();
      }
      return;
    }
    const activeTabId = layout.activeTabId && tabIds.includes(layout.activeTabId) ? layout.activeTabId : tabIds[0];
    const next: SavedProjectLayout = { tabIds, activeTabId };
    const prev = this.projects[projectId];
    if (prev && prev.activeTabId === next.activeTabId && prev.tabIds.length === next.tabIds.length && prev.tabIds.every((id, i) => id === next.tabIds[i])) {
      return;
    }
    this.projects[projectId] = next;
    this.scheduleWrite();
  }

  getPage(tabId: string): SavedBrowserPage | undefined {
    if (!isValidBrowserKey(tabId)) return undefined;
    const page = this.pages[tabId];
    return page ? { ...page } : undefined;
  }

  savePage(tabId: string, page: SavedBrowserPage): void {
    if (!isValidBrowserKey(tabId) || !isRestorableBrowserUrl(page.url)) return;
    const favicon = asBrowserFavicon(page.favicon);
    const next: SavedBrowserPage = {
      url: page.url,
      title: page.title.slice(0, BROWSER_TITLE_MAX),
      zoomFactor: isBrowserZoomFactor(page.zoomFactor) ? page.zoomFactor : 1,
      ...(favicon ? { favicon } : {}),
    };
    const prev = this.pages[tabId];
    if (prev && prev.url === next.url && prev.title === next.title && prev.zoomFactor === next.zoomFactor && prev.favicon === next.favicon) {
      return;
    }
    this.pages[tabId] = next;
    this.scheduleWrite();
  }

  deleteTab(projectId: string, tabId: string): void {
    let changed = false;
    if (isValidBrowserKey(tabId) && tabId in this.pages) {
      delete this.pages[tabId];
      changed = true;
    }
    if (isValidBrowserKey(projectId) && projectId in this.projects) {
      const current = this.projects[projectId];
      const remaining = current.tabIds.filter(id => id !== tabId);
      if (remaining.length !== current.tabIds.length) {
        if (remaining.length === 0) {
          delete this.projects[projectId];
        } else {
          const activeTabId = current.activeTabId === tabId ? remaining[0] : current.activeTabId;
          this.projects[projectId] = { tabIds: remaining, activeTabId };
        }
        changed = true;
      }
    }
    if (changed) this.scheduleWrite();
  }

  private scheduleWrite(): void {
    if (this.writeTimer !== undefined) return;
    this.writeTimer = setTimeout(() => {
      this.writeTimer = undefined;
      try { this.flush(); } catch { /* ignore transient background disk error */ }
    }, 250);
    this.writeTimer.unref?.();
  }

  flush(): void {
    if (this.writeTimer !== undefined) {
      clearTimeout(this.writeTimer);
      this.writeTimer = undefined;
    }
    const payload: PersistedSessions = { version: 1, projects: this.projects, pages: this.pages };
    atomicWriteJson(this.file, payload);
  }
}

/**
 * Persists recent browser download records across restarts.
 */
export class BrowserDownloadStore {
  private records: BrowserDownloadRecord[] = [];
  private writeTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly file: string) {
    try {
      this.load();
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      preserveCorruptFile(file);
      this.records = [];
    }
  }

  private load(): void {
    let raw: string;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new SyntaxError('Invalid downloads store');
    const obj = parsed as Record<string, unknown>;
    if (obj.version !== 1 || !Array.isArray(obj.downloads)) throw new SyntaxError('Invalid downloads format');
    const loaded: BrowserDownloadRecord[] = [];
    for (const item of obj.downloads.slice(0, BROWSER_DOWNLOADS_MAX)) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const r = item as Record<string, unknown>;
      if (!isValidBrowserKey(r.id) || typeof r.url !== 'string' || typeof r.filename !== 'string') continue;
      const rawStatus = VALID_DOWNLOAD_STATUS.has(r.status as BrowserDownloadStatus) ? (r.status as BrowserDownloadStatus) : 'interrupted';
      // Any download still marked progressing from an earlier process was interrupted.
      const status: BrowserDownloadStatus = rawStatus === 'progressing' ? 'interrupted' : rawStatus;
      loaded.push({
        id: r.id,
        projectId: isValidBrowserKey(r.projectId) ? r.projectId : null,
        tabId: isValidBrowserKey(r.tabId) ? r.tabId : null,
        url: r.url,
        filename: r.filename,
        mimeType: typeof r.mimeType === 'string' ? r.mimeType : '',
        savePath: typeof r.savePath === 'string' ? r.savePath : null,
        status,
        receivedBytes: typeof r.receivedBytes === 'number' && Number.isFinite(r.receivedBytes) ? r.receivedBytes : 0,
        totalBytes: typeof r.totalBytes === 'number' && Number.isFinite(r.totalBytes) ? r.totalBytes : 0,
        startedAt: typeof r.startedAt === 'number' && Number.isFinite(r.startedAt) ? r.startedAt : 0,
        ...(typeof r.finishedAt === 'number' && Number.isFinite(r.finishedAt) ? { finishedAt: r.finishedAt } : {}),
      });
    }
    this.records = loaded;
  }

  list(projectId?: string): BrowserDownloadRecord[] {
    const items = projectId ? this.records.filter(r => r.projectId === projectId) : this.records;
    return items.map(r => ({ ...r }));
  }

  upsert(record: BrowserDownloadRecord): void {
    const index = this.records.findIndex(r => r.id === record.id);
    if (index >= 0) {
      this.records[index] = { ...record };
    } else {
      this.records.unshift({ ...record });
      if (this.records.length > BROWSER_DOWNLOADS_MAX) {
        this.records.length = BROWSER_DOWNLOADS_MAX;
      }
    }
    this.scheduleWrite();
  }

  private scheduleWrite(): void {
    if (this.writeTimer !== undefined) return;
    this.writeTimer = setTimeout(() => {
      this.writeTimer = undefined;
      try { this.flush(); } catch { /* ignore */ }
    }, 250);
    this.writeTimer.unref?.();
  }

  flush(): void {
    if (this.writeTimer !== undefined) {
      clearTimeout(this.writeTimer);
      this.writeTimer = undefined;
    }
    atomicWriteJson(this.file, { version: 1, downloads: this.records });
  }
}
