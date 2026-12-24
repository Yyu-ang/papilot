import type { AcademicSnapshot, AcademicSnapshotOptions } from './academic-reader.js';
import type { BrowserManager } from './manager.js';
import { BrowserControlTracker, TAKEOVER_MESSAGE } from './control.js';
import { isBrowserInputActive } from './debugger.js';
import { BrowserDialogStore } from './dialog-store.js';
import { attachBrowserPageDialogs } from './page-dialogs.js';
import {
  cancelBrowserPicker,
  captureBrowserElementAtPoint,
  pickBrowserElement,
  type BrowserPickResult,
} from './picker.js';
import {
  captureVisualSnapshot,
  clearTabSnapshots,
  cropVisualSnapshot,
  performElementClick,
  performElementFill,
  performElementPressKey,
  performElementScrollIntoView,
  performElementSelect,
  performElementSetChecked,
  performElementType,
  performVisualClick,
  performVisualPressKey,
  performVisualScroll,
  performVisualType,
  readAcademicSnapshot,
  readElementsSnapshot,
  readTextSnapshot,
  waitForPageCondition,
  type PageTarget,
} from './page.js';
import {
  activityKeyForOperation,
  BrowserProtocolError,
  validateBrowserOperation,
  type BrowserControlSnapshot,
  type BrowserOperationRequest,
  type BrowserOperationResult,
  type BrowserPendingDialog,
  type BrowserStatePayload,
} from './protocol.js';
import { isValidBrowserKey } from './types.js';

export interface BrowserAutomationOptions {
  manager: BrowserManager;
  onControlChange?: (snapshot: BrowserControlSnapshot) => void;
  onDialogsChange?: (projectId: string, dialogs: BrowserPendingDialog[]) => void;
  onRevealTab?: (projectId: string, tabId: string) => void;
  translateDownloadPath?: (savePath: string) => Promise<string>;
}

const READ_ONLY_OPERATIONS = new Set(['get_state', 'get_downloads', 'dialog_get', 'release_tab']);

/**
 * Coordinates validated Papilot Writer `browser` operations against the
 * project's built-in tabs, enforcing human Take Over and non-blocking dialogs.
 */
export class BrowserAutomation {
  readonly control = new BrowserControlTracker();
  readonly dialogs = new BrowserDialogStore();
  private readonly tabDialogSync = new Map<string, () => void>();
  private readonly inflightByTurn = new Map<string, Set<AbortController>>();
  private readonly unsubscribers: Array<() => void> = [];

  constructor(private readonly options: BrowserAutomationOptions) {
    this.unsubscribers.push(
      this.control.onChange(snapshot => {
        for (const sync of this.tabDialogSync.values()) {
          sync();
        }
        for (const [turnId, controllers] of [...this.inflightByTurn.entries()]) {
          if (!this.control.isTurnTakenOver(turnId)) continue;
          for (const controller of controllers) controller.abort();
        }
        this.options.onControlChange?.(snapshot);
      }),
      this.dialogs.onChange((projectId, list) => {
        this.options.onDialogsChange?.(projectId, list);
      }),
      this.options.manager.onWebContentsCreated(({ projectId, tabId, contents }) => {
        const { syncControl } = attachBrowserPageDialogs(contents, {
          projectId,
          tabId,
          dialogs: this.dialogs,
          isAgentControlled: () => this.control.isTabControlled(tabId),
        });
        this.tabDialogSync.set(tabId, syncControl);

        const handleHumanTakeover = () => {
          if (isBrowserInputActive(contents)) return;
          if (!this.control.isTabControlled(tabId)) return;
          this.control.takeOver(projectId, tabId);
        };
        contents.on('before-input-event', (_event, input) => {
          if (input.type === 'keyDown') handleHumanTakeover();
        });
        contents.on('before-mouse-event', (_event, mouse) => {
          if (mouse.type === 'mouseDown') handleHumanTakeover();
        });
        contents.once('destroyed', () => {
          this.tabDialogSync.delete(tabId);
        });
      }),
      this.options.manager.onTabClosed(({ tabId }) => {
        this.tabDialogSync.delete(tabId);
        this.dialogs.discardForTab(tabId);
        this.control.handleTabClosed(tabId);
        clearTabSnapshots(tabId);
      }),
    );
  }

  getControlSnapshot(projectId: string): BrowserControlSnapshot {
    return isValidBrowserKey(projectId) ? this.control.snapshot(projectId) : { projectId: '', tabs: [] };
  }

  getDialogs(projectId: string): BrowserPendingDialog[] {
    return isValidBrowserKey(projectId) ? this.dialogs.list(projectId) : [];
  }

  takeOver(projectId: string, tabId?: string): BrowserControlSnapshot {
    if (!isValidBrowserKey(projectId)) return { projectId: '', tabs: [] };
    this.control.takeOver(projectId, tabId && isValidBrowserKey(tabId) ? tabId : undefined);
    return this.control.snapshot(projectId);
  }

  async respondDialog(projectId: string, dialogId: string, accept: boolean, text?: string): Promise<boolean> {
    if (!isValidBrowserKey(projectId) || typeof dialogId !== 'string' || !dialogId) return false;
    const answered = await this.dialogs.respond(projectId, dialogId, { accept, ...(text !== undefined ? { text } : {}) });
    return Boolean(answered);
  }

  private userPageTarget(projectId: string, tabId: string): { target: PageTarget; favicon?: string } {
    if (!isValidBrowserKey(projectId) || !isValidBrowserKey(tabId)) {
      throw new BrowserProtocolError('INVALID_REQUEST', 'Invalid projectId or tabId.');
    }
    const info = this.options.manager.getTabLiveInfo(projectId, tabId);
    const tabState = this.options.manager.listProject(projectId).tabs.find(t => t.tabId === tabId);
    return {
      favicon: tabState?.favicon,
      target: {
        tabId: info.tabId,
        webContents: info.webContents,
        generation: info.generation,
        committed: info.committed,
        url: info.url,
        title: info.title,
        keepRendering: () => this.options.manager.keepPageRendering(projectId, tabId),
        assertAllowed: () => {},
        hasBlockingDialog: () => this.dialogs.hasBlocking(tabId),
      },
    };
  }

  async readAcademicSnapshotForUser(
    projectId: string,
    tabId: string,
    options: AcademicSnapshotOptions = {},
  ): Promise<AcademicSnapshot> {
    const { target } = this.userPageTarget(projectId, tabId);
    return readAcademicSnapshot(target, options);
  }

  async pickElementForUser(projectId: string, tabId: string): Promise<BrowserPickResult> {
    const { target, favicon } = this.userPageTarget(projectId, tabId);
    return pickBrowserElement(target, favicon);
  }

  async cancelPickerForUser(projectId: string, tabId: string): Promise<void> {
    if (!isValidBrowserKey(projectId) || !isValidBrowserKey(tabId)) return;
    try {
      const info = this.options.manager.getTabLiveInfo(projectId, tabId);
      await cancelBrowserPicker(info.webContents);
    } catch {
      // Tab already closed or unloaded.
    }
  }

  async captureElementAtPointForUser(
    projectId: string,
    tabId: string,
    x: number,
    y: number,
    preferMedia: boolean,
  ): Promise<BrowserPickResult> {
    const { target, favicon } = this.userPageTarget(projectId, tabId);
    return captureBrowserElementAtPoint(target, x, y, preferMedia, favicon);
  }

  releaseTurn(turnId: string): void {
    if (typeof turnId === 'string' && turnId) {
      const controllers = this.inflightByTurn.get(turnId);
      if (controllers) {
        for (const controller of controllers) controller.abort();
      }
      this.control.releaseTurn(turnId);
    }
  }

  private resolveTargetTabId(projectId: string, requestedTabId?: string): string {
    const project = this.options.manager.listProject(projectId);
    if (requestedTabId) {
      if (!project.tabs.some(tab => tab.tabId === requestedTabId)) {
        throw new BrowserProtocolError(
          'TAB_NOT_FOUND',
          `Tab "${requestedTabId}" does not exist in this project. Call get_state to see open tabs.`,
        );
      }
      return requestedTabId;
    }
    const active = project.activeTabId && project.tabs.some(t => t.tabId === project.activeTabId)
      ? project.activeTabId
      : project.tabs[0]?.tabId;
    if (!active) {
      throw new BrowserProtocolError(
        'NO_ACTIVE_TAB',
        'No browser tab is open in this project yet. Call create_tab with a url first.',
      );
    }
    return active;
  }

  private pageTarget(projectId: string, tabId: string, turnId: string): PageTarget {
    const info = this.options.manager.getTabLiveInfo(projectId, tabId);
    return {
      tabId: info.tabId,
      webContents: info.webContents,
      generation: info.generation,
      committed: info.committed,
      url: info.url,
      title: info.title,
      keepRendering: () => this.options.manager.keepPageRendering(projectId, tabId),
      assertAllowed: () => this.control.assertAllowed(turnId),
      hasBlockingDialog: () => this.dialogs.hasBlocking(tabId),
    };
  }

  private async formatDownloads(projectId: string, limit = 20) {
    const records = this.options.manager.listDownloads(projectId).slice(0, limit);
    if (!this.options.translateDownloadPath) return records;
    return Promise.all(records.map(async record => {
      if (!record.savePath) return record;
      try {
        return { ...record, savePath: await this.options.translateDownloadPath!(record.savePath) };
      } catch {
        return record;
      }
    }));
  }

  async run(
    projectId: string,
    turnId: string,
    rawRequest: unknown,
    signal?: AbortSignal,
  ): Promise<BrowserOperationResult> {
    if (!isValidBrowserKey(projectId)) {
      return { ok: false, code: 'INVALID_REQUEST', message: 'Invalid projectId.' };
    }
    if (typeof turnId !== 'string' || !turnId.trim() || turnId.length > 160) {
      return { ok: false, code: 'INVALID_REQUEST', message: 'Invalid turnId.' };
    }

    let request: BrowserOperationRequest;
    try {
      request = validateBrowserOperation(rawRequest);
    } catch (error) {
      const err = error instanceof BrowserProtocolError ? error : new BrowserProtocolError('INVALID_REQUEST', String(error));
      return { ok: false, code: err.code, message: err.message };
    }

    let controlledTabId: string | null = null;
    const opAbort = new AbortController();
    const forwardAbort = () => opAbort.abort();
    if (signal?.aborted) opAbort.abort();
    else signal?.addEventListener('abort', forwardAbort, { once: true });
    let turnSet = this.inflightByTurn.get(turnId);
    if (!turnSet) {
      turnSet = new Set();
      this.inflightByTurn.set(turnId, turnSet);
    }
    turnSet.add(opAbort);

    try {
      if (!READ_ONLY_OPERATIONS.has(request.operation)) {
        this.control.assertAllowed(turnId);
      }

      const result = await this.dispatch(projectId, turnId, request, tabId => {
        if (this.control.isTurnTakenOver(turnId)) {
          throw new BrowserProtocolError('BROWSER_USER_TAKEOVER', TAKEOVER_MESSAGE);
        }
        if (opAbort.signal.aborted) {
          throw new BrowserProtocolError('OPERATION_ABORTED', 'Browser operation was aborted.');
        }
        controlledTabId = tabId;
        this.control.beginOperation(projectId, tabId, turnId, activityKeyForOperation(request));
      }, opAbort.signal);

      if (!READ_ONLY_OPERATIONS.has(request.operation) && this.control.isTurnTakenOver(turnId)) {
        throw new BrowserProtocolError('BROWSER_USER_TAKEOVER', TAKEOVER_MESSAGE);
      }

      const pendingDialogs = this.dialogs.list(projectId);
      const notices = this.dialogs.drainNotices(projectId);
      return {
        ok: true,
        operation: request.operation,
        ...(result.tabId ? { tabId: result.tabId } : {}),
        data: result.data,
        ...(result.image ? { image: result.image } : {}),
        ...(pendingDialogs.length ? { pendingDialogs } : {}),
        ...(notices.length ? { notices } : {}),
      };
    } catch (error) {
      const pendingDialogs = this.dialogs.list(projectId);
      const notices = this.dialogs.drainNotices(projectId);
      if (this.control.isTurnTakenOver(turnId) && !READ_ONLY_OPERATIONS.has(request.operation)) {
        return {
          ok: false,
          operation: request.operation,
          code: 'BROWSER_USER_TAKEOVER',
          message: TAKEOVER_MESSAGE,
          ...(pendingDialogs.length ? { pendingDialogs } : {}),
          ...(notices.length ? { notices } : {}),
        };
      }
      if (error instanceof BrowserProtocolError) {
        return {
          ok: false,
          operation: request.operation,
          code: error.code,
          message: error.message,
          ...(pendingDialogs.length ? { pendingDialogs } : {}),
          ...(notices.length ? { notices } : {}),
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        operation: request.operation,
        code: 'INTERNAL_ERROR',
        message,
        ...(pendingDialogs.length ? { pendingDialogs } : {}),
        ...(notices.length ? { notices } : {}),
      };
    } finally {
      signal?.removeEventListener('abort', forwardAbort);
      const active = this.inflightByTurn.get(turnId);
      if (active) {
        active.delete(opAbort);
        if (active.size === 0) this.inflightByTurn.delete(turnId);
      }
      if (controlledTabId && !opAbort.signal.aborted) {
        this.control.finishOperation(controlledTabId, turnId);
      } else if (controlledTabId && opAbort.signal.aborted) {
        this.control.releaseTab(projectId, controlledTabId, turnId);
      }
    }
  }

  private async dispatch(
    projectId: string,
    turnId: string,
    request: BrowserOperationRequest,
    claimTab: (tabId: string) => void,
    signal?: AbortSignal,
  ): Promise<{ tabId?: string; data: Record<string, unknown>; image?: { mimeType: 'image/png'; data: string; width: number; height: number } }> {
    const manager = this.options.manager;

    switch (request.operation) {
      case 'get_state': {
        const snapshot = manager.listProject(projectId);
        const downloads = await this.formatDownloads(projectId, 10);
        const payload: BrowserStatePayload = {
          projectId,
          activeTabId: snapshot.activeTabId,
          tabs: snapshot.tabs,
          controlledTabs: this.control.snapshot(projectId).tabs,
          pendingDialogs: this.dialogs.list(projectId),
          recentDownloads: downloads,
        };
        return { data: payload as unknown as Record<string, unknown> };
      }

      case 'create_tab': {
        // Claim control immediately before awaiting network load so Take Over
        // and file-chooser protection are active during initial navigation.
        const created = await manager.createTab(projectId, {
          ...(request.background !== undefined ? { background: request.background } : {}),
        });
        claimTab(created.tabId);
        const tab = request.url ? await manager.navigate(projectId, created.tabId, request.url, signal) : created;
        return { tabId: tab.tabId, data: { tab } };
      }

      case 'activate_tab': {
        const tabId = this.resolveTargetTabId(projectId, request.tabId);
        claimTab(tabId);
        const snapshot = manager.selectTab(projectId, tabId);
        return { tabId, data: { activeTabId: snapshot.activeTabId, tab: snapshot.tabs.find(t => t.tabId === tabId) } };
      }

      case 'switch_tab': {
        const tabId = this.resolveTargetTabId(projectId, request.tabId);
        claimTab(tabId);
        const snapshot = manager.selectTab(projectId, tabId);
        this.options.onRevealTab?.(projectId, tabId);
        return { tabId, data: { activeTabId: snapshot.activeTabId, revealed: true, tab: snapshot.tabs.find(t => t.tabId === tabId) } };
      }

      case 'close_tab': {
        const tabId = this.resolveTargetTabId(projectId, request.tabId);
        const snapshot = manager.closeTab(projectId, tabId);
        return { tabId, data: { closedTabId: tabId, activeTabId: snapshot.activeTabId, remainingTabs: snapshot.tabs.length } };
      }

      case 'release_tab': {
        const released = this.control.releaseTab(projectId, request.tabId, turnId);
        return { ...(request.tabId ? { tabId: request.tabId } : {}), data: { released } };
      }

      case 'navigate': {
        const tabId = this.resolveTargetTabId(projectId, request.tabId);
        claimTab(tabId);
        const tab = await manager.navigate(projectId, tabId, request.url, signal);
        return { tabId, data: { tab } };
      }

      case 'go_back':
      case 'go_forward':
      case 'reload': {
        const tabId = this.resolveTargetTabId(projectId, request.tabId);
        claimTab(tabId);
        const action = request.operation === 'go_back' ? 'back' : request.operation === 'go_forward' ? 'forward' : 'reload';
        const tab = manager.tabAction(projectId, tabId, action);
        return { tabId, data: { tab } };
      }

      case 'wait_for_load': {
        const tabId = this.resolveTargetTabId(projectId, request.tabId);
        claimTab(tabId);
        const tab = await manager.waitForLoad(projectId, tabId, request.state ?? 'complete', request.timeoutMs ?? 30_000, signal);
        return { tabId, data: { tab } };
      }

      case 'get_downloads': {
        const downloads = await this.formatDownloads(projectId, request.limit ?? 20);
        return { data: { downloads } };
      }

      case 'dialog_get': {
        const list = this.dialogs.list(projectId, request.tabId);
        return { ...(request.tabId ? { tabId: request.tabId } : {}), data: { dialogs: list } };
      }

      case 'dialog_respond': {
        const answered = await this.dialogs.respond(projectId, request.dialogId, {
          accept: request.accept,
          ...(request.text !== undefined ? { text: request.text } : {}),
        });
        if (!answered) {
          throw new BrowserProtocolError('DIALOG_NOT_FOUND', `No pending dialog "${request.dialogId}" found in this project. Call dialog_get to inspect active dialogs.`);
        }
        return { tabId: answered.tabId, data: { answered } };
      }

      case 'academic_snapshot': {
        const tabId = this.resolveTargetTabId(projectId, request.tabId);
        claimTab(tabId);
        const snap = await readAcademicSnapshot(this.pageTarget(projectId, tabId, turnId), {
          includeFullText: request.includeFullText,
          includeReviews: request.includeReviews,
          includeReferences: request.includeReferences,
          sectionQuery: request.sectionQuery,
          maxResults: request.maxResults,
          maxChars: request.maxChars,
        }, signal);
        return { tabId, data: snap as unknown as Record<string, unknown> };
      }

      case 'text_snapshot': {
        const tabId = this.resolveTargetTabId(projectId, request.tabId);
        claimTab(tabId);
        const snap = await readTextSnapshot(this.pageTarget(projectId, tabId, turnId), {
          scope: request.scope,
          snapshotId: request.snapshotId,
          ref: request.ref,
          cursor: request.cursor,
          maxChars: request.maxChars,
        }, signal);
        return { tabId, data: snap as unknown as Record<string, unknown> };
      }

      case 'elements_snapshot': {
        const tabId = this.resolveTargetTabId(projectId, request.tabId);
        claimTab(tabId);
        const snap = await readElementsSnapshot(this.pageTarget(projectId, tabId, turnId), {
          scope: request.scope,
          role: request.role,
          text: request.text,
          cursor: request.cursor,
          limit: request.limit,
          maxChars: request.maxChars,
        }, signal);
        return { tabId, data: snap as unknown as Record<string, unknown> };
      }

      case 'visual_snapshot': {
        const tabId = this.resolveTargetTabId(projectId, request.tabId);
        claimTab(tabId);
        const { meta, image } = await captureVisualSnapshot(this.pageTarget(projectId, tabId, turnId), signal);
        return { tabId, data: meta as unknown as Record<string, unknown>, image };
      }

      case 'visual_crop': {
        const tabId = this.resolveTargetTabId(projectId, request.tabId);
        claimTab(tabId);
        const { meta, image } = cropVisualSnapshot(this.pageTarget(projectId, tabId, turnId), {
          snapshotId: request.snapshotId,
          x: request.x,
          y: request.y,
          width: request.width,
          height: request.height,
        });
        return { tabId, data: meta, image };
      }

      case 'wait_for': {
        const tabId = this.resolveTargetTabId(projectId, request.tabId);
        claimTab(tabId);
        const data = await waitForPageCondition(
          () => this.pageTarget(projectId, tabId, turnId),
          {
            kind: request.kind,
            text: request.text,
            match: request.match,
            role: request.role,
            name: request.name,
            exact: request.exact,
            state: request.state,
            url: request.url,
            timeoutMs: request.timeoutMs,
          },
          signal,
        );
        return { tabId, data };
      }

      case 'element_click': {
        const tabId = this.resolveTargetTabId(projectId, request.tabId);
        claimTab(tabId);
        const data = await performElementClick(this.pageTarget(projectId, tabId, turnId), request, signal);
        return { tabId, data };
      }

      case 'element_fill': {
        const tabId = this.resolveTargetTabId(projectId, request.tabId);
        claimTab(tabId);
        const data = await performElementFill(this.pageTarget(projectId, tabId, turnId), request, signal);
        return { tabId, data };
      }

      case 'element_type': {
        const tabId = this.resolveTargetTabId(projectId, request.tabId);
        claimTab(tabId);
        const data = await performElementType(this.pageTarget(projectId, tabId, turnId), request, signal);
        return { tabId, data };
      }

      case 'element_select': {
        const tabId = this.resolveTargetTabId(projectId, request.tabId);
        claimTab(tabId);
        const data = await performElementSelect(this.pageTarget(projectId, tabId, turnId), request, signal);
        return { tabId, data };
      }

      case 'element_set_checked': {
        const tabId = this.resolveTargetTabId(projectId, request.tabId);
        claimTab(tabId);
        const data = await performElementSetChecked(this.pageTarget(projectId, tabId, turnId), request, signal);
        return { tabId, data };
      }

      case 'element_press_key': {
        const tabId = this.resolveTargetTabId(projectId, request.tabId);
        claimTab(tabId);
        const data = await performElementPressKey(this.pageTarget(projectId, tabId, turnId), request, signal);
        return { tabId, data };
      }

      case 'element_scroll_into_view': {
        const tabId = this.resolveTargetTabId(projectId, request.tabId);
        claimTab(tabId);
        const data = await performElementScrollIntoView(this.pageTarget(projectId, tabId, turnId), request, signal);
        return { tabId, data };
      }

      case 'visual_click': {
        const tabId = this.resolveTargetTabId(projectId, request.tabId);
        claimTab(tabId);
        const data = await performVisualClick(this.pageTarget(projectId, tabId, turnId), request, signal);
        return { tabId, data };
      }

      case 'visual_scroll': {
        const tabId = this.resolveTargetTabId(projectId, request.tabId);
        claimTab(tabId);
        const data = await performVisualScroll(this.pageTarget(projectId, tabId, turnId), request, signal);
        return { tabId, data };
      }

      case 'visual_type': {
        const tabId = this.resolveTargetTabId(projectId, request.tabId);
        claimTab(tabId);
        const data = await performVisualType(this.pageTarget(projectId, tabId, turnId), request, signal);
        return { tabId, data };
      }

      case 'visual_press_key': {
        const tabId = this.resolveTargetTabId(projectId, request.tabId);
        claimTab(tabId);
        const data = await performVisualPressKey(this.pageTarget(projectId, tabId, turnId), request, signal);
        return { tabId, data };
      }
    }
  }

  dispose(): void {
    for (const controllers of this.inflightByTurn.values()) {
      for (const controller of controllers) controller.abort();
    }
    this.inflightByTurn.clear();
    for (const off of this.unsubscribers) {
      try { off(); } catch { /* ignore */ }
    }
    this.unsubscribers.length = 0;
    this.tabDialogSync.clear();
    this.dialogs.dispose();
  }
}
