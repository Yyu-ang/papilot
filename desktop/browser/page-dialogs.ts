import type { WebContents } from 'electron';
import { ensureBrowserDebugger, observeDebuggerDetach, releaseBrowserDebugger } from './debugger.js';
import type { BrowserDialogStore } from './dialog-store.js';
import type { BrowserPendingDialogKind } from './protocol.js';

interface HookState {
  projectId: string;
  tabId: string;
  initialized: boolean;
  initializing: Promise<void> | null;
  fileChooserIntercepted: boolean;
  isAgentControlled: () => boolean;
}

const hooks = new WeakMap<WebContents, HookState>();

function originOf(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.origin === 'null' ? `${parsed.protocol}//` : parsed.origin;
  } catch {
    return '';
  }
}

async function sendCdp(contents: WebContents, method: string, params?: Record<string, unknown>): Promise<unknown> {
  if (contents.isDestroyed() || !contents.debugger.isAttached()) return undefined;
  return contents.debugger.sendCommand(method, params);
}

async function ensureCdpEnabled(contents: WebContents, state: HookState): Promise<void> {
  if (contents.isDestroyed() || state.initialized) return;
  if (state.initializing) return state.initializing;
  let init!: Promise<void>;
  init = (async () => {
    try {
      ensureBrowserDebugger(contents, 'dialogs');
      await sendCdp(contents, 'Page.enable');
      state.initialized = true;
      await syncFileChooserInterception(contents, state);
    } catch {
      releaseBrowserDebugger(contents, 'dialogs');
    } finally {
      if (state.initializing === init) state.initializing = null;
    }
  })();
  state.initializing = init;
  return init;
}

async function syncFileChooserInterception(contents: WebContents, state: HookState): Promise<void> {
  if (contents.isDestroyed() || !state.initialized || !contents.debugger.isAttached()) return;
  const want = state.isAgentControlled();
  if (want === state.fileChooserIntercepted) return;
  try {
    await sendCdp(contents, 'Page.setInterceptFileChooserDialog', { enabled: want });
    state.fileChooserIntercepted = want;
  } catch { /* ignore */ }
}

/**
 * Installs non-blocking JS dialog interception (alert/confirm/prompt/beforeunload)
 * and agent-mode file-chooser protection on a browser tab's WebContents.
 */
export function attachBrowserPageDialogs(
  contents: WebContents,
  options: {
    projectId: string;
    tabId: string;
    dialogs: BrowserDialogStore;
    isAgentControlled: () => boolean;
  },
): { syncControl: () => void } {
  const state: HookState = {
    projectId: options.projectId,
    tabId: options.tabId,
    initialized: false,
    initializing: null,
    fileChooserIntercepted: false,
    isAgentControlled: options.isAgentControlled,
  };
  hooks.set(contents, state);

  const onMessage = (_event: Electron.Event, method: string, params: Record<string, unknown>) => {
    if (method === 'Page.javascriptDialogOpening') {
      const rawType = String(params.type || 'alert');
      const kind: BrowserPendingDialogKind =
        rawType === 'confirm' || rawType === 'prompt' || rawType === 'beforeunload' ? rawType : 'alert';
      const url = typeof params.url === 'string' ? params.url : contents.getURL();
      const message = typeof params.message === 'string' ? params.message : '';
      const defaultPrompt = typeof params.defaultPrompt === 'string' ? params.defaultPrompt : undefined;
      options.dialogs.open({
        projectId: options.projectId,
        tabId: options.tabId,
        kind,
        origin: originOf(url),
        message,
        ...(kind === 'prompt' ? { defaultValue: defaultPrompt ?? '' } : {}),
        onRespond: async answer => {
          if (contents.isDestroyed() || !contents.debugger.isAttached()) return;
          const accept = answer ? (kind === 'alert' ? true : answer.accept) : false;
          const promptText = kind === 'prompt' && accept ? (answer?.text ?? defaultPrompt ?? '') : undefined;
          await sendCdp(contents, 'Page.handleJavaScriptDialog', {
            accept,
            ...(promptText !== undefined ? { promptText } : {}),
          }).catch(() => {});
        },
      });
      return;
    }

    if (method === 'Page.javascriptDialogClosed') {
      options.dialogs.discardForTab(options.tabId);
      return;
    }

    if (method === 'Page.fileChooserOpened') {
      if (!state.isAgentControlled()) return;
      const backendNodeId = typeof params.backendNodeId === 'number' ? params.backendNodeId : undefined;
      if (backendNodeId !== undefined) {
        void (async () => {
          try {
            const resolved = await sendCdp(contents, 'DOM.resolveNode', { backendNodeId }) as { object?: { objectId?: string } } | undefined;
            const objectId = resolved?.object?.objectId;
            if (objectId) {
              await sendCdp(contents, 'Runtime.callFunctionOn', {
                objectId,
                functionDeclaration: 'function() { this.dispatchEvent(new Event("cancel", { bubbles: true })); }',
              }).catch(() => {});
              await sendCdp(contents, 'Runtime.releaseObject', { objectId }).catch(() => {});
            }
          } catch { /* ignore */ }
        })();
      }
      options.dialogs.pushNotice(
        options.projectId,
        `${originOf(contents.getURL()) || 'The page'} opened a file upload picker while Papilot Writer controlled the tab. File pickers cannot be filled automatically; ask the user to upload the file in the browser panel.`,
      );
    }
  };

  contents.debugger.on('message', onMessage);
  const stopDetach = observeDebuggerDetach(contents, () => {
    state.initialized = false;
    state.fileChooserIntercepted = false;
    options.dialogs.discardForTab(options.tabId);
  });

  contents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) {
      void ensureCdpEnabled(contents, state);
    }
  });
  contents.on('did-navigate', () => {
    options.dialogs.discardForTab(options.tabId);
  });
  contents.on('render-process-gone', () => {
    options.dialogs.discardForTab(options.tabId);
  });
  contents.on('will-prevent-unload', event => {
    if (options.isAgentControlled()) {
      event.preventDefault();
      options.dialogs.pushNotice(options.projectId, 'Bypassed a page leave confirmation (beforeunload) during navigation.');
    }
  });
  contents.on('select-bluetooth-device', (event, _devices, callback) => {
    event.preventDefault();
    callback('');
    options.dialogs.pushNotice(options.projectId, 'Cancelled a Bluetooth device picker request (not supported in the built-in browser).');
  });
  contents.on('login', (_event, details, authInfo) => {
    const site = authInfo.isProxy ? `proxy ${authInfo.host}` : originOf(details.url) || authInfo.host;
    options.dialogs.pushNotice(
      options.projectId,
      `${site} requested HTTP basic/digest authentication, which is not supported in the built-in browser.`,
    );
  });
  contents.once('destroyed', () => {
    stopDetach();
    releaseBrowserDebugger(contents, 'dialogs');
    options.dialogs.discardForTab(options.tabId);
  });

  void ensureCdpEnabled(contents, state);

  return {
    syncControl: () => {
      if (contents.isDestroyed()) return;
      if (state.initialized) {
        void syncFileChooserInterception(contents, state);
      } else if (state.isAgentControlled()) {
        void ensureCdpEnabled(contents, state);
      }
    },
  };
}
