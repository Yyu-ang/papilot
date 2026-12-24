import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  app,
  BaseWindow,
  BrowserWindow,
  clipboard,
  Menu,
  session,
  shell,
  WebContentsView,
  type MenuItemConstructorOptions,
  type Rectangle,
  type Session,
  type WebContents,
} from 'electron';
import { buildBrowserContextMenuTemplate } from './context-menu.js';
import { attachDownloadHandler } from './downloads.js';
import { BrowserProtocolError } from './protocol.js';
import { BrowserDownloadStore, BrowserSessionStore } from './store.js';
import {
  asBrowserFavicon,
  BROWSER_DEFAULT_HEIGHT,
  BROWSER_DEFAULT_WIDTH,
  BROWSER_PARTITION,
  BROWSER_TITLE_MAX,
  isValidBrowserKey,
  scaleBrowserBounds,
  type BrowserBounds,
  type BrowserDownloadRecord,
  type BrowserLoadState,
  type BrowserPanelLayout,
  type BrowserTabAction,
  type BrowserTabState,
  type CreateTabOptions,
  type ProjectBrowserSnapshot,
} from './types.js';
import { isAllowedBrowserUrl, normalizeBrowserAddress } from './url.js';
import { rewriteBrowserHeaders, stripElectronUserAgent } from './user-agent.js';

interface ProjectState {
  tabIds: string[];
  activeTabId: string | null;
}

interface LoadWaiter {
  state: BrowserLoadState;
  generation: number;
  resolve: (state: BrowserTabState) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort: () => void;
}

interface TabEntry {
  tabId: string;
  projectId: string;
  view: WebContentsView | null;
  restoreUrl: string;
  hasNavigated: boolean;
  state: BrowserTabState;
  lastViewport: { width: number; height: number };
  generation: number;
  committedGeneration: number;
  domReadyGeneration: number;
  completeGeneration: number;
  waiters: Set<LoadWaiter>;
}

export type BrowserContextCaptureRequest =
  | { projectId: string; tabId: string; kind: 'point'; x: number; y: number; preferMedia: boolean }
  | { projectId: string; tabId: string; kind: 'picker' };

export interface BrowserManagerOptions {
  userDataDir: string;
  downloadsDir: () => string;
  onProjectStateChange?: (snapshot: ProjectBrowserSnapshot) => void;
  onDownloadChange?: (record: BrowserDownloadRecord) => void;
  onContextCapture?: (request: BrowserContextCaptureRequest) => void;
}

export interface BrowserTabLiveInfo {
  tabId: string;
  projectId: string;
  webContents: WebContents;
  generation: number;
  committed: boolean;
  url: string;
  title: string;
}

const ALLOWED_PERMISSIONS = new Set(['clipboard-sanitized-write', 'fullscreen']);
const configuredSessions = new WeakSet<object>();

export class BrowserManager {
  private readonly sessionStore: BrowserSessionStore;
  private readonly downloadStore: BrowserDownloadStore;
  private readonly projects = new Map<string, ProjectState>();
  private readonly entries = new Map<string, TabEntry>();
  private readonly popups = new Set<BrowserWindow>();
  private readonly popupOwners = new WeakMap<BrowserWindow, { projectId: string; tabId: string }>();
  private readonly frameHolds = new WeakMap<WebContents, number>();
  private readonly webContentsListeners = new Set<(info: { projectId: string; tabId: string; contents: WebContents }) => void>();
  private readonly tabClosedListeners = new Set<(info: { projectId: string; tabId: string }) => void>();

  private hostWindow: BrowserWindow | null = null;
  private detachHostListeners: (() => void) | null = null;
  private backgroundWindow: BaseWindow | null = null;
  private disposed = false;

  // Per-tab mounted layout, allowing multiple split browser tabs side-by-side.
  private readonly tabLayouts = new Map<string, { projectId: string; visible: boolean; occluded: boolean; bounds: BrowserBounds }>();

  constructor(private readonly options: BrowserManagerOptions) {
    this.sessionStore = new BrowserSessionStore(path.join(options.userDataDir, 'browser-sessions.json'));
    this.downloadStore = new BrowserDownloadStore(path.join(options.userDataDir, 'browser-downloads.json'));
    this.hydrateSavedSessions();
  }

  private hydrateSavedSessions(): void {
    for (const projectId of this.sessionStore.listProjectIds()) {
      const saved = this.sessionStore.getProjectLayout(projectId);
      if (!saved || !saved.tabIds.length) continue;
      const tabIds: string[] = [];
      for (const tabId of saved.tabIds) {
        if (this.entries.has(tabId)) continue;
        const page = this.sessionStore.getPage(tabId);
        const url = page?.url ?? '';
        const entry: TabEntry = {
          tabId,
          projectId,
          view: null,
          restoreUrl: url,
          hasNavigated: false,
          lastViewport: { width: BROWSER_DEFAULT_WIDTH, height: BROWSER_DEFAULT_HEIGHT },
          state: {
            tabId,
            projectId,
            url,
            title: page?.title ?? '',
            ...(page?.favicon ? { favicon: page.favicon } : {}),
            loading: false,
            canGoBack: false,
            canGoForward: false,
            zoomFactor: page?.zoomFactor ?? 1,
            visible: false,
          },
          generation: 0,
          committedGeneration: -1,
          domReadyGeneration: -1,
          completeGeneration: -1,
          waiters: new Set(),
        };
        this.entries.set(tabId, entry);
        tabIds.push(tabId);
      }
      if (!tabIds.length) continue;
      const activeTabId = saved.activeTabId && tabIds.includes(saved.activeTabId) ? saved.activeTabId : tabIds[0];
      this.projects.set(projectId, { tabIds, activeTabId });
    }
  }

  private getSession(): Session {
    const browserSession = session.fromPartition(BROWSER_PARTITION);
    if (!configuredSessions.has(browserSession)) {
      configuredSessions.add(browserSession);
      const cleanUa = stripElectronUserAgent(app.userAgentFallback);
      browserSession.setUserAgent(cleanUa);
      browserSession.webRequest.onBeforeSendHeaders((details, callback) => {
        const rewritten = rewriteBrowserHeaders(details.requestHeaders, app.userAgentFallback);
        callback(rewritten ? { requestHeaders: rewritten } : {});
      });
      browserSession.setPermissionRequestHandler((_contents, permission, callback) => {
        callback(ALLOWED_PERMISSIONS.has(permission));
      });
      browserSession.setPermissionCheckHandler((_contents, permission) => ALLOWED_PERMISSIONS.has(permission));
      attachDownloadHandler(browserSession, {
        downloadsDir: this.options.downloadsDir,
        store: this.downloadStore,
        attribute: contents => this.attributeContents(contents),
        onUpdate: record => this.options.onDownloadChange?.(record),
      });
    }
    return browserSession;
  }

  private attributeContents(contents: WebContents | null | undefined): { projectId: string | null; tabId: string | null } {
    if (!contents) return { projectId: null, tabId: null };
    for (const entry of this.entries.values()) {
      if (entry.view && !entry.view.webContents.isDestroyed() && entry.view.webContents === contents) {
        return { projectId: entry.projectId, tabId: entry.tabId };
      }
    }
    for (const popup of this.popups) {
      if (!popup.isDestroyed() && popup.webContents === contents) {
        return this.popupOwners.get(popup) ?? { projectId: null, tabId: null };
      }
    }
    return { projectId: null, tabId: null };
  }

  private ensureBackgroundWindow(): BaseWindow {
    if (!this.backgroundWindow || this.backgroundWindow.isDestroyed()) {
      this.backgroundWindow = new BaseWindow({
        show: false,
        focusable: false,
        skipTaskbar: true,
        frame: false,
        width: BROWSER_DEFAULT_WIDTH,
        height: BROWSER_DEFAULT_HEIGHT,
      });
    }
    return this.backgroundWindow;
  }

  private liveHost(): BrowserWindow | null {
    return this.hostWindow && !this.hostWindow.isDestroyed() ? this.hostWindow : null;
  }

  private liveView(entry: TabEntry): WebContentsView | null {
    if (!entry.view || entry.view.webContents.isDestroyed()) {
      entry.view = null;
      return null;
    }
    return entry.view;
  }

  private parkView(entry: TabEntry): void {
    const view = this.liveView(entry);
    if (!view || this.disposed) return;
    const host = this.liveHost();
    if (host && host.contentView.children.includes(view)) {
      const wasFocused = view.webContents.isFocused();
      host.contentView.removeChildView(view);
      if (wasFocused && host.isFocused() && !host.webContents.isDestroyed()) {
        host.webContents.focus();
      }
    }
    const bg = this.ensureBackgroundWindow();
    const width = Math.max(320, entry.lastViewport.width);
    const height = Math.max(200, entry.lastViewport.height);
    const [bgW = BROWSER_DEFAULT_WIDTH, bgH = BROWSER_DEFAULT_HEIGHT] = bg.getContentSize();
    if (width > bgW || height > bgH) {
      bg.setContentSize(Math.max(bgW, width), Math.max(bgH, height));
    }
    if (!bg.contentView.children.includes(view)) {
      bg.contentView.addChildView(view);
    }
    view.setBounds({ x: 0, y: 0, width, height });
    // Keeping the parked view marked visible inside the hidden BaseWindow keeps
    // Chromium's compositor, timers, and DOM alive for background agent reads.
    view.setVisible(true);
  }

  private mountOnHost(host: BrowserWindow, entry: TabEntry, bounds: BrowserBounds): void {
    const view = this.liveView(entry);
    if (!view) return;
    if (this.backgroundWindow && !this.backgroundWindow.isDestroyed() && this.backgroundWindow.contentView.children.includes(view)) {
      this.backgroundWindow.contentView.removeChildView(view);
    }
    const zoom = host.webContents.isDestroyed() ? 1 : host.webContents.getZoomFactor();
    const scaled = scaleBrowserBounds(bounds, zoom);
    entry.lastViewport = {
      width: Math.max(320, scaled.width),
      height: Math.max(200, scaled.height),
    };
    if (!host.contentView.children.includes(view)) {
      host.contentView.addChildView(view);
    }
    view.setBounds(scaled as Rectangle);
    view.setVisible(true);
  }

  attachHost(window: BrowserWindow): void {
    if (this.disposed) return;
    if (this.hostWindow === window) return;
    if (this.hostWindow) this.detachHost(this.hostWindow);
    this.hostWindow = window;
    const refresh = () => {
      if (this.hostWindow === window) this.applyLayout();
    };
    window.on('hide', refresh);
    window.on('minimize', refresh);
    window.on('show', refresh);
    window.on('restore', refresh);
    this.detachHostListeners = () => {
      window.removeListener('hide', refresh);
      window.removeListener('minimize', refresh);
      window.removeListener('show', refresh);
      window.removeListener('restore', refresh);
    };
    this.applyLayout();
  }

  detachHost(window: BrowserWindow): void {
    if (this.hostWindow !== window) return;
    this.detachHostListeners?.();
    this.detachHostListeners = null;
    for (const entry of this.entries.values()) {
      const view = this.liveView(entry);
      if (view && !window.isDestroyed() && window.contentView.children.includes(view)) {
        window.contentView.removeChildView(view);
      }
      if (entry.state.visible) {
        entry.state = { ...entry.state, visible: false };
      }
      if (!this.disposed) this.parkView(entry);
    }
    this.hostWindow = null;
  }

  syncHostZoom(): void {
    this.applyLayout();
  }

  setPanelLayout(next: BrowserPanelLayout): void {
    const projectId = isValidBrowserKey(next.projectId) ? next.projectId : null;
    const tabId = isValidBrowserKey(next.tabId) ? next.tabId : null;
    const visible = Boolean(next.visible);
    const occluded = Boolean(next.occluded);

    if (tabId) {
      if (visible && projectId) {
        this.tabLayouts.set(tabId, { projectId, visible: true, occluded, bounds: { ...next.bounds } });
      } else {
        this.tabLayouts.delete(tabId);
      }
    } else if (!visible) {
      if (projectId) {
        for (const [id, layout] of [...this.tabLayouts.entries()]) {
          if (layout.projectId === projectId) this.tabLayouts.delete(id);
        }
      } else {
        this.tabLayouts.clear();
      }
    }
    this.applyLayout();
  }

  private applyLayout(): void {
    if (this.disposed) return;
    const host = this.liveHost();
    const hostReady = Boolean(host && host.isVisible() && !host.isMinimized());
    const changedProjects = new Set<string>();

    for (const entry of this.entries.values()) {
      const requested = this.tabLayouts.get(entry.tabId);
      const shouldShow = Boolean(
        hostReady &&
        requested &&
        requested.projectId === entry.projectId &&
        requested.visible &&
        !requested.occluded &&
        requested.bounds.width > 0 &&
        requested.bounds.height > 0,
      );

      if (shouldShow && host && requested) {
        this.ensureView(entry);
        this.mountOnHost(host, entry, requested.bounds);
        if (!entry.state.visible) {
          entry.state = { ...entry.state, visible: true };
          changedProjects.add(entry.projectId);
        }
      } else {
        const view = this.liveView(entry);
        const onHost = Boolean(view && host && host.contentView.children.includes(view));
        if (onHost) this.parkView(entry);
        if (entry.state.visible) {
          entry.state = { ...entry.state, visible: false };
          changedProjects.add(entry.projectId);
        }
      }
    }

    for (const projectId of changedProjects) {
      this.emitProjectState(projectId);
    }
  }

  private ensureProject(projectId: string): ProjectState {
    if (!isValidBrowserKey(projectId)) throw new Error('Invalid project ID.');
    let project = this.projects.get(projectId);
    if (!project) {
      project = { tabIds: [], activeTabId: null };
      this.projects.set(projectId, project);
    }
    return project;
  }

  private ensureView(entry: TabEntry, skipRestore = false): WebContentsView {
    const existing = this.liveView(entry);
    if (existing) return existing;
    if (this.disposed) throw new Error('Browser manager is closed.');

    const browserSession = this.getSession();
    const cleanUa = stripElectronUserAgent(app.userAgentFallback);
    const view = new WebContentsView({
      webPreferences: {
        session: browserSession,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: true,
        backgroundThrottling: false,
      },
    });
    entry.view = view;
    const contents = view.webContents;
    contents.setUserAgent(cleanUa);
    contents.setZoomFactor(entry.state.zoomFactor);

    this.attachWebContentsHandlers(entry, contents, browserSession, cleanUa);
    for (const listener of [...this.webContentsListeners]) {
      try { listener({ projectId: entry.projectId, tabId: entry.tabId, contents }); } catch { /* ignore */ }
    }
    this.parkView(entry);

    if (!skipRestore && !entry.hasNavigated && entry.restoreUrl && isAllowedBrowserUrl(entry.restoreUrl)) {
      entry.hasNavigated = true;
      void this.loadUrlIntoEntry(entry, entry.restoreUrl).catch(() => {});
    }
    return view;
  }

  private attachWebContentsHandlers(
    entry: TabEntry,
    contents: WebContents,
    browserSession: Session,
    cleanUa: string,
  ): void {
    contents.on('will-attach-webview', event => event.preventDefault());

    contents.on('will-navigate', (event, url) => {
      if (!isAllowedBrowserUrl(url)) event.preventDefault();
    });

    contents.on('will-redirect', (event, url, _isInPlace, isMainFrame) => {
      if (isMainFrame && !isAllowedBrowserUrl(url)) event.preventDefault();
    });

    contents.setWindowOpenHandler(({ url, disposition }) => {
      if (!isAllowedBrowserUrl(url)) return { action: 'deny' };
      // OAuth / institutional SSO popups often depend on window.opener.
      if (disposition === 'new-window') {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            width: 540,
            height: 740,
            autoHideMenuBar: true,
            webPreferences: {
              session: browserSession,
              contextIsolation: true,
              nodeIntegration: false,
              sandbox: true,
            },
          },
        };
      }
      void this.createTab(entry.projectId, { url, background: disposition === 'background-tab' }).catch(() => {});
      return { action: 'deny' };
    });

    contents.on('did-create-window', child => {
      this.popups.add(child);
      this.popupOwners.set(child, { projectId: entry.projectId, tabId: entry.tabId });
      const popupContents = child.webContents;
      popupContents.setUserAgent(cleanUa);
      popupContents.on('will-attach-webview', event => event.preventDefault());
      popupContents.setWindowOpenHandler(({ url: nestedUrl, disposition }) => {
        if (!isAllowedBrowserUrl(nestedUrl)) return { action: 'deny' };
        void this.createTab(entry.projectId, { url: nestedUrl, background: disposition === 'background-tab' }).catch(() => {});
        return { action: 'deny' };
      });
      popupContents.on('will-navigate', (event, url) => {
        if (!isAllowedBrowserUrl(url)) event.preventDefault();
      });
      popupContents.on('will-redirect', (event, url, _isInPlace, isMainFrame) => {
        if (isMainFrame && !isAllowedBrowserUrl(url)) event.preventDefault();
      });
      this.attachContextMenu(popupContents, entry.projectId, null, () => (child.isDestroyed() ? null : child));
      child.once('closed', () => {
        this.popups.delete(child);
      });
    });

    this.attachContextMenu(contents, entry.projectId, entry.tabId, () => this.liveHost());

    const syncHistoryFlags = () => {
      if (contents.isDestroyed()) return;
      const canGoBack = contents.navigationHistory.canGoBack();
      const canGoForward = contents.navigationHistory.canGoForward();
      if (entry.state.canGoBack !== canGoBack || entry.state.canGoForward !== canGoForward) {
        entry.state = { ...entry.state, canGoBack, canGoForward };
      }
    };

    contents.on('did-start-loading', () => {
      entry.state = { ...entry.state, loading: true, error: undefined };
      syncHistoryFlags();
      this.emitProjectState(entry.projectId);
    });

    contents.on('did-start-navigation', (_event, url, isInPlace, isMainFrame) => {
      if (!isMainFrame || isInPlace) return;
      entry.generation += 1;
      if (isAllowedBrowserUrl(url)) {
        entry.state = { ...entry.state, url, error: undefined };
        this.emitProjectState(entry.projectId);
      }
    });

    contents.on('did-navigate', (_event, url) => {
      entry.committedGeneration = Math.max(entry.committedGeneration, entry.generation);
      if (isAllowedBrowserUrl(url)) {
        entry.restoreUrl = url;
        entry.state = { ...entry.state, url, favicon: undefined, error: undefined };
      }
      syncHistoryFlags();
      this.persistTabPage(entry);
      this.settleLoadWaiters(entry);
      this.emitProjectState(entry.projectId);
    });

    contents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (!isMainFrame) return;
      if (isAllowedBrowserUrl(url)) {
        entry.restoreUrl = url;
        entry.state = { ...entry.state, url };
      }
      syncHistoryFlags();
      this.persistTabPage(entry);
      this.emitProjectState(entry.projectId);
    });

    contents.on('dom-ready', () => {
      entry.domReadyGeneration = Math.max(entry.domReadyGeneration, entry.generation);
      this.settleLoadWaiters(entry);
    });

    contents.on('did-finish-load', () => {
      entry.completeGeneration = Math.max(entry.completeGeneration, entry.generation);
      const url = contents.getURL();
      const title = contents.getTitle().slice(0, BROWSER_TITLE_MAX);
      entry.state = {
        ...entry.state,
        ...(isAllowedBrowserUrl(url) ? { url } : {}),
        ...(title ? { title } : {}),
        loading: false,
      };
      syncHistoryFlags();
      this.persistTabPage(entry);
      this.settleLoadWaiters(entry);
      this.emitProjectState(entry.projectId);
    });

    contents.on('did-stop-loading', () => {
      entry.completeGeneration = Math.max(entry.completeGeneration, entry.generation);
      const url = contents.getURL();
      const title = contents.getTitle().slice(0, BROWSER_TITLE_MAX);
      entry.state = {
        ...entry.state,
        ...(isAllowedBrowserUrl(url) ? { url } : {}),
        ...(title ? { title } : {}),
        loading: false,
      };
      syncHistoryFlags();
      this.persistTabPage(entry);
      this.settleLoadWaiters(entry);
      this.emitProjectState(entry.projectId);
    });

    contents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      // -3 is ERR_ABORTED (superseded navigation or download handoff).
      if (!isMainFrame || errorCode === -3) return;
      entry.completeGeneration = Math.max(entry.completeGeneration, entry.generation);
      entry.state = {
        ...entry.state,
        ...(isAllowedBrowserUrl(validatedURL) ? { url: validatedURL } : {}),
        loading: false,
        error: errorDescription || `Load failed (${errorCode})`,
      };
      syncHistoryFlags();
      this.settleLoadWaiters(entry);
      this.emitProjectState(entry.projectId);
    });

    contents.on('page-title-updated', (_event, title) => {
      const nextTitle = (title || '').slice(0, BROWSER_TITLE_MAX);
      if (entry.state.title !== nextTitle) {
        entry.state = { ...entry.state, title: nextTitle };
        this.persistTabPage(entry);
        this.emitProjectState(entry.projectId);
      }
    });

    contents.on('page-favicon-updated', (_event, favicons) => {
      const favicon = favicons.map(asBrowserFavicon).find(Boolean);
      if (favicon && entry.state.favicon !== favicon) {
        entry.state = { ...entry.state, favicon };
        this.persistTabPage(entry);
        this.emitProjectState(entry.projectId);
      }
    });
  }

  private attachContextMenu(
    contents: WebContents,
    projectId: string,
    tabId: string | null,
    getWindow: () => BrowserWindow | null,
  ): void {
    contents.on('context-menu', (_event, params) => {
      if (contents.isDestroyed()) return;
      const win = getWindow();
      const descriptors = buildBrowserContextMenuTemplate(
        {
          x: params.x,
          y: params.y,
          pageURL: params.pageURL || contents.getURL(),
          linkURL: params.linkURL,
          srcURL: params.srcURL,
          mediaType: params.mediaType,
          selectionText: params.selectionText,
          isEditable: params.isEditable,
          misspelledWord: params.misspelledWord,
          dictionarySuggestions: params.dictionarySuggestions,
          editFlags: params.editFlags,
        },
        {
          canGoBack: contents.navigationHistory.canGoBack(),
          canGoForward: contents.navigationHistory.canGoForward(),
          isPackaged: app.isPackaged,
          canCaptureToPaper: Boolean(tabId && this.options.onContextCapture),
        },
      );
      const template: MenuItemConstructorOptions[] = descriptors.map(item => {
        if ('type' in item) return { type: 'separator' };
        const action = item.action;
        return {
          label: item.label,
          ...(item.enabled !== undefined ? { enabled: item.enabled } : {}),
          click: () => {
            if (contents.isDestroyed()) return;
            switch (action.kind) {
              case 'replace-misspelling':
                contents.replaceMisspelling(action.suggestion);
                break;
              case 'open-tab':
                void this.createTab(projectId, { url: action.url, background: action.background }).catch(() => {});
                break;
              case 'copy-text':
                clipboard.writeText(action.text);
                break;
              case 'copy-image':
                contents.copyImageAt(action.x, action.y);
                break;
              case 'capture-element':
                if (tabId) {
                  this.options.onContextCapture?.({
                    projectId,
                    tabId,
                    kind: 'point',
                    x: action.x,
                    y: action.y,
                    preferMedia: action.preferMedia,
                  });
                }
                break;
              case 'start-picker':
                if (tabId) {
                  this.options.onContextCapture?.({
                    projectId,
                    tabId,
                    kind: 'picker',
                  });
                }
                break;
              case 'undo':
                contents.undo();
                break;
              case 'redo':
                contents.redo();
                break;
              case 'cut':
                contents.cut();
                break;
              case 'copy':
                contents.copy();
                break;
              case 'paste':
                contents.paste();
                break;
              case 'paste-plain':
                contents.pasteAndMatchStyle();
                break;
              case 'select-all':
                contents.selectAll();
                break;
              case 'back':
                if (contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
                break;
              case 'forward':
                if (contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
                break;
              case 'reload':
                contents.reload();
                break;
              case 'open-external':
                void shell.openExternal(action.url).catch(() => {});
                break;
              case 'inspect':
                contents.inspectElement(action.x, action.y);
                break;
            }
          },
        };
      });
      Menu.buildFromTemplate(template).popup({ ...(win && !win.isDestroyed() ? { window: win } : {}) });
    });
  }

  private persistTabPage(entry: TabEntry): void {
    this.sessionStore.savePage(entry.tabId, {
      url: entry.state.url,
      title: entry.state.title,
      zoomFactor: entry.state.zoomFactor,
      ...(entry.state.favicon ? { favicon: entry.state.favicon } : {}),
    });
  }

  private persistProject(projectId: string): void {
    const project = this.projects.get(projectId);
    if (!project) {
      this.sessionStore.saveProjectLayout(projectId, { tabIds: [], activeTabId: null });
      return;
    }
    this.sessionStore.saveProjectLayout(projectId, {
      tabIds: project.tabIds,
      activeTabId: project.activeTabId,
    });
  }

  private settleLoadWaiters(entry: TabEntry): void {
    for (const waiter of [...entry.waiters]) {
      const reached = waiter.state === 'committed'
        ? entry.committedGeneration >= waiter.generation
        : waiter.state === 'dom_ready'
          ? entry.domReadyGeneration >= waiter.generation
          : entry.completeGeneration >= waiter.generation;
      if (!reached) continue;
      entry.waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.cleanupAbort();
      waiter.resolve({ ...entry.state });
    }
  }

  private rejectWaiters(entry: TabEntry, message: string): void {
    for (const waiter of [...entry.waiters]) {
      entry.waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.cleanupAbort();
      waiter.reject(new Error(message));
    }
  }

  private async loadUrlIntoEntry(entry: TabEntry, url: string, signal?: AbortSignal): Promise<BrowserTabState> {
    const view = this.ensureView(entry, true);
    if (signal?.aborted) {
      throw new BrowserProtocolError('OPERATION_ABORTED', 'Browser navigation was aborted.');
    }
    entry.hasNavigated = true;
    entry.restoreUrl = url;
    entry.state = { ...entry.state, url, favicon: undefined, error: undefined, loading: true };
    this.persistTabPage(entry);
    this.emitProjectState(entry.projectId);
    const onAbort = () => {
      if (!view.webContents.isDestroyed()) view.webContents.stop();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await view.webContents.loadURL(url);
    } catch (error) {
      // Electron rejects loadURL with ERR_ABORTED (-3) on redirects, downloads, or stop().
      const code = (error as { code?: string; errno?: number } | null)?.errno;
      if (signal?.aborted) {
        throw new BrowserProtocolError('OPERATION_ABORTED', 'Browser navigation was aborted.');
      }
      if (code !== -3) {
        entry.state = {
          ...entry.state,
          loading: false,
          error: error instanceof Error ? error.message : String(error),
        };
        this.emitProjectState(entry.projectId);
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    return { ...entry.state };
  }

  private requireProjectEntry(projectId: string, tabId: string): TabEntry {
    if (!isValidBrowserKey(projectId) || !isValidBrowserKey(tabId)) {
      throw new Error('Invalid project or tab ID.');
    }
    const entry = this.entries.get(tabId);
    if (!entry || entry.projectId !== projectId) {
      throw new Error(`Browser tab "${tabId}" does not exist in project "${projectId}".`);
    }
    return entry;
  }

  private emitProjectState(projectId: string): void {
    this.options.onProjectStateChange?.(this.listProject(projectId));
  }

  listProject(projectId: string): ProjectBrowserSnapshot {
    if (!isValidBrowserKey(projectId)) {
      return { projectId: String(projectId || ''), tabs: [], activeTabId: null };
    }
    const project = this.projects.get(projectId);
    if (!project) {
      return { projectId, tabs: [], activeTabId: null };
    }
    const tabs: BrowserTabState[] = [];
    for (const tabId of project.tabIds) {
      const entry = this.entries.get(tabId);
      if (entry) tabs.push({ ...entry.state });
    }
    return { projectId, tabs, activeTabId: project.activeTabId };
  }

  async createTab(projectId: string, options: CreateTabOptions = {}): Promise<BrowserTabState> {
    const project = this.ensureProject(projectId);
    const tabId = `tab-${randomUUID()}`;
    const targetUrl = options.url ? normalizeBrowserAddress(options.url) : '';
    const entry: TabEntry = {
      tabId,
      projectId,
      view: null,
      restoreUrl: targetUrl,
      hasNavigated: false,
      lastViewport: {
        width: BROWSER_DEFAULT_WIDTH,
        height: BROWSER_DEFAULT_HEIGHT,
      },
      state: {
        tabId,
        projectId,
        url: targetUrl,
        title: '',
        loading: Boolean(targetUrl),
        canGoBack: false,
        canGoForward: false,
        zoomFactor: 1,
        visible: false,
      },
      generation: 0,
      committedGeneration: -1,
      domReadyGeneration: -1,
      completeGeneration: -1,
      waiters: new Set(),
    };

    this.entries.set(tabId, entry);
    project.tabIds.push(tabId);
    if (!options.background || !project.activeTabId) {
      project.activeTabId = tabId;
    }

    this.persistProject(projectId);
    this.persistTabPage(entry);

    // Materialize eagerly into the background window so the page is immediately
    // alive and readable even if the side panel is currently collapsed.
    this.ensureView(entry, true);
    this.applyLayout();
    this.emitProjectState(projectId);

    if (targetUrl) {
      return this.loadUrlIntoEntry(entry, targetUrl);
    }
    return { ...entry.state };
  }

  selectTab(projectId: string, tabId: string): ProjectBrowserSnapshot {
    const entry = this.requireProjectEntry(projectId, tabId);
    const project = this.projects.get(projectId)!;
    project.activeTabId = entry.tabId;
    this.persistProject(projectId);
    this.ensureView(entry);
    this.applyLayout();
    this.emitProjectState(projectId);
    return this.listProject(projectId);
  }

  closeTab(projectId: string, tabId: string): ProjectBrowserSnapshot {
    const entry = this.requireProjectEntry(projectId, tabId);
    const project = this.projects.get(projectId)!;
    this.rejectWaiters(entry, 'Browser tab was closed.');

    const index = project.tabIds.indexOf(tabId);
    if (index >= 0) project.tabIds.splice(index, 1);
    if (project.activeTabId === tabId) {
      project.activeTabId = project.tabIds[Math.min(index, project.tabIds.length - 1)] ?? null;
    }
    if (!project.tabIds.length) {
      this.projects.delete(projectId);
    }
    this.entries.delete(tabId);

    const view = this.liveView(entry);
    if (view) {
      const host = this.liveHost();
      if (host && host.contentView.children.includes(view)) host.contentView.removeChildView(view);
      if (this.backgroundWindow && !this.backgroundWindow.isDestroyed() && this.backgroundWindow.contentView.children.includes(view)) {
        this.backgroundWindow.contentView.removeChildView(view);
      }
      if (!view.webContents.isDestroyed()) {
        view.webContents.close({ waitForBeforeUnload: false });
      }
    }

    this.sessionStore.deleteTab(projectId, tabId);
    this.tabLayouts.delete(tabId);
    for (const listener of [...this.tabClosedListeners]) {
      try { listener({ projectId, tabId }); } catch { /* ignore */ }
    }
    this.applyLayout();
    this.emitProjectState(projectId);
    return this.listProject(projectId);
  }

  async navigate(projectId: string, tabId: string, address: string, signal?: AbortSignal): Promise<BrowserTabState> {
    const entry = this.requireProjectEntry(projectId, tabId);
    let url: string;
    try {
      url = normalizeBrowserAddress(address);
    } catch (error) {
      throw new BrowserProtocolError('INVALID_REQUEST', error instanceof Error ? error.message : String(error));
    }
    return this.loadUrlIntoEntry(entry, url, signal);
  }

  tabAction(projectId: string, tabId: string, action: BrowserTabAction): BrowserTabState {
    const entry = this.requireProjectEntry(projectId, tabId);
    const view = this.ensureView(entry);
    const contents = view.webContents;
    if (action === 'back' && contents.navigationHistory.canGoBack()) {
      contents.navigationHistory.goBack();
    } else if (action === 'forward' && contents.navigationHistory.canGoForward()) {
      contents.navigationHistory.goForward();
    } else if (action === 'reload') {
      contents.reload();
    } else if (action === 'stop') {
      contents.stop();
    }
    return { ...entry.state };
  }

  waitForLoad(
    projectId: string,
    tabId: string,
    state: BrowserLoadState = 'complete',
    timeoutMs = 30_000,
    signal?: AbortSignal,
  ): Promise<BrowserTabState> {
    const entry = this.requireProjectEntry(projectId, tabId);
    this.ensureView(entry);
    const targetGeneration = Math.max(1, entry.generation);
    const already = state === 'committed'
      ? entry.committedGeneration >= targetGeneration
      : state === 'dom_ready'
        ? entry.domReadyGeneration >= targetGeneration
        : entry.completeGeneration >= targetGeneration;
    if (already && (state !== 'complete' || !entry.state.loading)) {
      return Promise.resolve({ ...entry.state });
    }

    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new BrowserProtocolError('OPERATION_ABORTED', 'Wait cancelled.'));
        return;
      }
      const onAbort = () => {
        entry.waiters.delete(waiter);
        clearTimeout(waiter.timer);
        reject(new BrowserProtocolError('OPERATION_ABORTED', 'Wait cancelled.'));
      };
      const timer = setTimeout(() => {
        entry.waiters.delete(waiter);
        waiter.cleanupAbort();
        reject(new BrowserProtocolError('WAIT_TIMEOUT', `Timed out waiting for page load (${state}).`));
      }, Math.max(100, Math.min(120_000, timeoutMs)));
      const waiter: LoadWaiter = {
        state,
        generation: targetGeneration,
        resolve,
        reject,
        timer,
        cleanupAbort: () => signal?.removeEventListener('abort', onAbort),
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      entry.waiters.add(waiter);
    });
  }

  /**
   * Returns the live WebContents for a project's tab (materializing and
   * keeping it alive in the background window when collapsed). Used by Phase 3
   * automation and verification checks.
   */
  getTabWebContents(projectId: string, tabId: string): WebContents {
    const entry = this.requireProjectEntry(projectId, tabId);
    return this.ensureView(entry).webContents;
  }

  getTabLiveInfo(projectId: string, tabId: string): BrowserTabLiveInfo {
    const entry = this.requireProjectEntry(projectId, tabId);
    const contents = this.ensureView(entry).webContents;
    return {
      tabId: entry.tabId,
      projectId: entry.projectId,
      webContents: contents,
      generation: entry.generation,
      committed: entry.committedGeneration >= entry.generation && entry.generation > 0,
      url: entry.state.url,
      title: entry.state.title,
    };
  }

  onWebContentsCreated(listener: (info: { projectId: string; tabId: string; contents: WebContents }) => void): () => void {
    this.webContentsListeners.add(listener);
    for (const entry of this.entries.values()) {
      const view = this.liveView(entry);
      if (view) {
        try { listener({ projectId: entry.projectId, tabId: entry.tabId, contents: view.webContents }); } catch { /* ignore */ }
      }
    }
    return () => { this.webContentsListeners.delete(listener); };
  }

  onTabClosed(listener: (info: { projectId: string; tabId: string }) => void): () => void {
    this.tabClosedListeners.add(listener);
    return () => { this.tabClosedListeners.delete(listener); };
  }

  getDownload(projectId: string, downloadId: string): BrowserDownloadRecord | null {
    if (!isValidBrowserKey(projectId) || !isValidBrowserKey(downloadId)) return null;
    return this.downloadStore.list(projectId).find(item => item.id === downloadId) ?? null;
  }

  /**
   * Holds a frame subscription on a parked/background WebContents so visual
   * capture and DOM/layout observation continue producing frames while hidden.
   */
  keepPageRendering(projectId: string, tabId: string): () => void {
    const contents = this.getTabWebContents(projectId, tabId);
    const count = this.frameHolds.get(contents) ?? 0;
    this.frameHolds.set(contents, count + 1);
    if (count === 0 && !contents.isDestroyed()) {
      contents.beginFrameSubscription(false, () => {});
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.frameHolds.get(contents) ?? 1) - 1;
      if (remaining > 0) {
        this.frameHolds.set(contents, remaining);
        return;
      }
      this.frameHolds.delete(contents);
      if (!contents.isDestroyed()) contents.endFrameSubscription();
    };
  }

  listDownloads(projectId?: string): BrowserDownloadRecord[] {
    return this.downloadStore.list(projectId && isValidBrowserKey(projectId) ? projectId : undefined);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    try { this.sessionStore.flush(); } catch { /* ignore */ }
    try { this.downloadStore.flush(); } catch { /* ignore */ }

    for (const popup of [...this.popups]) {
      if (!popup.isDestroyed()) popup.destroy();
    }
    this.popups.clear();

    this.detachHostListeners?.();
    this.detachHostListeners = null;
    const host = this.liveHost();
    for (const entry of this.entries.values()) {
      this.rejectWaiters(entry, 'Papilot is closing.');
      const view = this.liveView(entry);
      if (view) {
        if (host && host.contentView.children.includes(view)) host.contentView.removeChildView(view);
        if (this.backgroundWindow && !this.backgroundWindow.isDestroyed() && this.backgroundWindow.contentView.children.includes(view)) {
          this.backgroundWindow.contentView.removeChildView(view);
        }
        if (!view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false });
      }
    }
    this.tabLayouts.clear();
    this.entries.clear();
    this.projects.clear();

    if (this.backgroundWindow && !this.backgroundWindow.isDestroyed()) {
      this.backgroundWindow.destroy();
    }
    this.backgroundWindow = null;
    this.hostWindow = null;
  }
}
