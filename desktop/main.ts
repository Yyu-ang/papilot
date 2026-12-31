import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, net, Notification, screen, session, shell } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { backendEnvironment, desktopRelaunchOptions, layerFiles, refreshWindowsPath, startBackend, startServer, switchServer, writeJson, type Bundle } from './runtime.js';
import { portFile, readSavedPort, recordPort } from './port-file.js';
import { activateDesktopInstaller, createElectronFetch, detectDesktopInstall, openDownloadedInstaller, stageDesktopInstaller, type StagedInstaller } from './desktop-update.js';
import { isUpdateCanceled } from './update-download.mjs';
import { desktopNotifications } from './notifications.js';
import { chooseEnvironment } from './environment-window.js';
import { readEnvironment, saveEnvironment, prepareWsl, startWsl, linuxPath, type Environment } from './wsl.js';
import { overleafSignIn } from './overleaf-sign-in.js';
import { typelessControl } from './typeless-control.js';
import { detectWindowButtons, windowButtonsArgument, type WindowButtons } from './window-buttons.js';
import { isPopout, isZoom, popoutBounds, popoutPlaces, slimPopout, trafficLights } from './popout-windows.js';
import { asBrowserBounds, BrowserAutomation, BrowserBridgeServer, BrowserManager, isValidBrowserKey, readSafeDownloadPdf, resolveSafeDownloadPath, type BrowserTabAction } from './browser/index.js';

const nix = process.env.PAPILOT_INSTALL_METHOD === 'nix';
const packageUpdates = process.env.PAPILOT_DESKTOP_PACKAGE_UPDATES === '1' ||
  (process.platform === 'linux' && app.isPackaged && fs.existsSync(path.join(process.resourcesPath, 'package-managed')));

app.setName('Papilot');
if (process.platform === 'win32') app.setAppUserModelId('ai.papilot.desktop');
if (process.env.PAPILOT_DESKTOP_DATA) app.setPath('userData', path.resolve(process.env.PAPILOT_DESKTOP_DATA));
let window: BrowserWindow | null = null;
let browser: BrowserManager | null = null;
let browserAutomation: BrowserAutomation | null = null;
let browserBridge: BrowserBridgeServer | null = null;
let backend: ReturnType<typeof startBackend> | Awaited<ReturnType<typeof startWsl>> | undefined;
let environment: Environment = { kind: 'native' };
let quitting = false, stopping = false, stopped = false, switching = false, origin = '';
const notifications = desktopNotifications({
  supported: () => Notification.isSupported(),
  create: options => {
    const notification = new Notification(options);
    notification.on('failed', (_event, error) => console.warn('Could not show a desktop notification:', error));
    return notification;
  },
  open: taskId => {
    showWindow();
    if (taskId) window?.webContents.send('papilot:open-task', taskId);
  },
});
const typeless = typelessControl();
let typelessSending = false;
// The running instance reads the desktop's window button layout while the
// backend starts; the first window waits for it (see launch).
let windowButtonsLayout: Promise<WindowButtons | null> = Promise.resolve(null);
let windowButtons: WindowButtons | null = null;
// papilot://new?template=<id>&version=<version> starts a paper from a Universe template.
let pendingTemplate: { id: string; version: string } | null = null;
function templateLink(url: string) {
  try {
    const link = new URL(url), id = link.searchParams.get('template') || '', version = link.searchParams.get('version') || '';
    if (link.protocol !== 'papilot:' || link.hostname !== 'new') return null;
    return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) && id.length <= 80 && /^\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.]+)?$/.test(version) && version.length <= 40 ? { id, version } : null;
  } catch { return null; }
}
function openLink(url: string | undefined) {
  const choice = url ? templateLink(url) : null;
  if (!choice) return false;
  pendingTemplate = choice;
  showWindow();
  window?.webContents.send('papilot:new-paper');
  return true;
}
function external(url: string) {
  try { if (['https:', 'http:'].includes(new URL(url).protocol)) void shell.openExternal(url); } catch { /* invalid link */ }
}
function zoom(direction: 'in' | 'out' | 'reset') {
  window?.webContents.send('papilot:zoom', direction);
}
// Ask the focused window's tabs before closing that window. This also
// reaches tab groups portaled into a pop-out's document.
const closingTabs = new Set<BrowserWindow>();
async function closeActiveTab(target: BrowserWindow | undefined) {
  if (!target || target.isDestroyed() || closingTabs.has(target)) return;
  closingTabs.add(target);
  try {
    const handled = await target.webContents.executeJavaScript("!window.dispatchEvent(new Event('papilot:close-tab', { cancelable: true }))");
    if (!handled && !target.isDestroyed()) target.close();
  } catch (error) { console.warn('Could not close the active tab:', error); }
  finally { closingTabs.delete(target); }
}
// The workspace's pop-out windows, which take its interface size.
// Each pop-out, with how it saves its place.
const popouts = new Map<BrowserWindow, () => void>();
// Pop-outs without a title bar, whose traffic lights follow the interface size.
const slimPopouts = new Set<BrowserWindow>();
function showWindow() {
  if (window) { if (window.isMinimized()) window.restore(); window.show(); window.focus(); return; }
  if (!origin) return;
  window = new BrowserWindow({ title: 'Papilot', width: 1380, height: 900, minWidth: 900, minHeight: 620,
    titleBarStyle: 'hidden', trafficLightPosition: { x: 18, y: 16 },
    autoHideMenuBar: process.platform !== 'darwin',
    icon: process.platform === 'win32'
      ? path.join(nix && process.env.PAPILOT_DESKTOP_ROOT ? process.env.PAPILOT_DESKTOP_ROOT : app.isPackaged ? process.resourcesPath : path.resolve(fileURLToPath(new URL('../..', import.meta.url))), 'desktop/assets/icon.ico')
      : process.platform === 'linux' ? path.join(nix && process.env.PAPILOT_DESKTOP_ROOT ? process.env.PAPILOT_DESKTOP_ROOT : app.isPackaged ? process.resourcesPath : path.resolve(fileURLToPath(new URL('../..', import.meta.url))), 'desktop/assets/icon.png') : undefined,
    show: false, backgroundColor: '#ffffff', webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true,
      preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)),
      additionalArguments: windowButtons ? [windowButtonsArgument(windowButtons)] : [] } });
  // A pop-out of the workspace, such as the source editor, opens as a framed
  // window where it was last closed; any other window opens in the browser.
  const places = popoutPlaces(app.getPath('userData'));
  let restore: { frameName: string; place: ReturnType<typeof popoutBounds> } | undefined;
  window.webContents.setWindowOpenHandler(({ url, frameName, features }) => {
    if (!isPopout(url, frameName)) { external(url); return { action: 'deny' }; }
    const zoom = window?.webContents.getZoomFactor() ?? 1;
    const place = popoutBounds(features, zoom, places.read(frameName), screen.getAllDisplays().map(display => display.workArea));
    // Only a menu reopen has a saved position without explicit drop coordinates.
    restore = process.platform === 'win32' && place.x !== undefined && !/(?:^|,)(?:left|top)=/.test(features)
      ? { frameName, place } : undefined;
    const slim = slimPopout(frameName, process.platform) ? { titleBarStyle: 'hidden' as const, trafficLightPosition: trafficLights(zoom) } : { titleBarStyle: 'default' as const };
    return { action: 'allow', overrideBrowserWindowOptions: { ...place, minWidth: 360, minHeight: 300, ...slim, autoHideMenuBar: process.platform !== 'darwin' } };
  });
  window.webContents.on('did-create-window', (child, { url, frameName }) => {
    // Only the workspace itself, not a frame within it, opens a pop-out.
    if (!isPopout(url, frameName) || child.webContents.opener !== window?.webContents.mainFrame) { child.destroy(); return; }
    // Windows can enlarge a framed window at fractional DPI during construction.
    // Reapply the display-clipped bounds before the new window can save them.
    if (restore?.frameName === frameName) child.setBounds(restore.place);
    restore = undefined;
    const remember = () => { if (!child.isDestroyed() && !child.isMinimized() && !child.isFullScreen()) places.save(frameName, child.getNormalBounds()); };
    popouts.set(child, remember);
    // While a pop-out shows the workspace, the page behind it keeps its pace
    // even when its own window is hidden.
    window?.webContents.setBackgroundThrottling(false);
    child.on('closed', () => { popouts.delete(child); slimPopouts.delete(child); if (!popouts.size && window && !window.isDestroyed()) window.webContents.setBackgroundThrottling(true); });
    // Its blank page resets the zoom as it loads.
    if (slimPopout(frameName, process.platform)) slimPopouts.add(child);
    const size = () => {
      if (!window || child.isDestroyed()) return;
      const zoom = window.webContents.getZoomFactor();
      child.webContents.setZoomFactor(zoom);
      if (slimPopouts.has(child)) child.setWindowButtonPosition(trafficLights(zoom));
    };
    size(); child.webContents.on('did-finish-load', size);
    child.webContents.setWindowOpenHandler(({ url }) => { external(url); return { action: 'deny' }; });
    child.webContents.on('will-navigate', (event, url) => { event.preventDefault(); external(url); });
    child.webContents.on('will-attach-webview', event => event.preventDefault());
    child.on('close', remember);
  });
  window.webContents.on('will-navigate', (event, url) => {
    if (new URL(url).origin !== origin) { event.preventDefault(); external(url); }
  });
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  // Forward hardware/mouse browser-back & browser-forward commands to the
  // renderer's PDF jump history instead of navigating the desktop shell.
  window.on('app-command', (event, command) => {
    if (command !== 'browser-backward' && command !== 'browser-forward') return;
    event.preventDefault();
    window?.webContents.send('papilot:navigate', command === 'browser-backward' ? 'back' : 'forward');
  });
  // macOS keeps tasks running after Close. Keep their notification observer too.
  window.on('close', event => {
    if (process.platform === 'darwin' && !quitting) { event.preventDefault(); window?.hide(); }
  });
  // Destroying skips a pop-out's close event, so its place is saved first.
  window.on('closed', () => {
    const closedWindow = window;
    window = null;
    if (closedWindow) browser?.detachHost(closedWindow);
    for (const [child, remember] of popouts) { remember(); child.destroy(); }
  });
  window.webContents.on('context-menu', (_event, params) => {
    if (!params.isEditable && !params.selectionText.trim()) return;
    const template: Electron.MenuItemConstructorOptions[] = params.isEditable
      ? [
        { role: 'undo', enabled: params.editFlags.canUndo },
        { role: 'redo', enabled: params.editFlags.canRedo },
        { type: 'separator' },
        { role: 'cut', enabled: params.editFlags.canCut },
        { role: 'copy', enabled: params.editFlags.canCopy },
        { role: 'paste', enabled: params.editFlags.canPaste },
        { role: 'pasteAndMatchStyle', enabled: params.editFlags.canPaste },
        { role: 'selectAll', enabled: params.editFlags.canSelectAll },
      ]
      : [{ role: 'copy' }];
    Menu.buildFromTemplate(template).popup({ window: window || undefined });
  });
  browser?.attachHost(window);
  window.once('ready-to-show', () => window?.show());
  void window.loadURL(origin).catch(error => { if (!quitting) dialog.showErrorBox('Could not open Papilot', String(error)); });
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  if (process.platform === 'linux') windowButtonsLayout = detectWindowButtons();
  // macOS delivers links as events; Windows and Linux pass them as arguments.
  app.on('open-url', (event, url) => { event.preventDefault(); openLink(url); });
  app.on('second-instance', (_event, argv) => { if (!openLink(argv.find(arg => arg.startsWith('papilot://')))) showWindow(); });
  openLink(process.argv.find(arg => arg.startsWith('papilot://')));
  if (app.isPackaged && !nix) app.setAsDefaultProtocolClient('papilot');
  app.on('activate', showWindow);
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.on('before-quit', event => {
    quitting = true;
    browserBridge?.close();
    browserBridge = null;
    browserAutomation?.dispose();
    browserAutomation = null;
    browser?.dispose();
    browser = null;
    notifications.close();
    if (stopped || !backend) return;
    event.preventDefault();
    if (stopping) return;
    stopping = true;
    void backend.stop()
      .catch(error => console.error('Could not stop the local server cleanly:', error))
      .finally(() => { stopped = true; app.quit(); });
  });
  void app.whenReady().then(async () => {
    const data = app.getPath('userData'), log = path.join(app.getPath('logs'), 'backend.log');
    const wslAssets = app.isPackaged ? path.join(process.resourcesPath, 'wsl') : path.resolve(fileURLToPath(new URL('../wsl', import.meta.url)));
    const openEnvironment = (error?: string) => chooseEnvironment({ parent: window || undefined, current: readEnvironment(data), assets: wslAssets, root: app.isPackaged ? path.join(process.resourcesPath, 'server') : path.resolve(fileURLToPath(new URL('../..', import.meta.url))), data, error,
      apply: async value => {
        if (backend && !await backend.idle()) throw new Error('Finish or stop running tasks and builds before switching environments.');
        saveEnvironment(data, value);
        const relaunch = desktopRelaunchOptions();
        if (relaunch) app.relaunch(relaunch);
        else app.relaunch();
        app.quit();
      },
    });
    const appPage = (event: Electron.IpcMainInvokeEvent) => window && event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame && event.senderFrame && new URL(event.senderFrame.url).origin === origin;
    ipcMain.handle('papilot:typeless-status', event => process.platform === 'darwin' && appPage(event) ? typeless.status() : { status: 'unavailable' });
    ipcMain.handle('papilot:typeless-shortcut', async (event, inputId: unknown) => {
      if (process.platform !== 'darwin' || !appPage(event) || typeof inputId !== 'string' || inputId.length > 200) return { status: 'unavailable' };
      if (typelessSending) return { status: 'busy' };
      typelessSending = true;
      const contents = event.sender, swallow = (event: Electron.Event) => event.preventDefault();
      // The global Typeless listener still receives the chord. Papilot must
      // not treat an unconsumed Return/Escape/Cmd+Q as a note or menu action.
      contents.on('before-input-event', swallow);
      contents.setIgnoreMenuShortcuts(true);
      try {
        return await typeless.send(async () => {
          if (!appPage(event) || !window?.isFocused()) return false;
          return await event.senderFrame!.executeJavaScript(`document.hasFocus() && document.activeElement?.id === ${JSON.stringify(inputId)} && document.activeElement.matches('textarea.pdf-note-input:not([readonly]):not([disabled])')`) === true;
        });
      } finally {
        typelessSending = false;
        if (!contents.isDestroyed()) { contents.removeListener('before-input-event', swallow); contents.setIgnoreMenuShortcuts(false); }
      }
    });
    ipcMain.handle('papilot:open-environment', event => { if (process.platform === 'win32' && appPage(event)) openEnvironment(); });
    ipcMain.handle('papilot:take-new-paper', event => { if (!appPage(event)) return null; const choice = pendingTemplate; pendingTemplate = null; return choice; });
    ipcMain.handle('papilot:current-environment', event => appPage(event) ? environment.kind === 'wsl' ? `WSL · ${environment.distribution}` : 'Windows' : '');
    if (process.platform === 'win32') {
      const saved = readEnvironment(data);
      if (!saved) { openEnvironment(); return; }
      environment = saved;
    }
    ipcMain.handle('papilot:notify', (event, alert: unknown) => {
      if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) return false;
      if (!event.senderFrame || new URL(event.senderFrame.url).origin !== origin) return false;
      return notifications.show(alert);
    });
    ipcMain.handle('papilot:clipboard-write', (event, text: unknown) => {
      if (!appPage(event) || typeof text !== 'string' || text.length > 100_000) return false;
      try { clipboard.writeText(text); return true; } catch { return false; }
    });
    const choosePath = async (parent: BrowserWindow, options: Pick<Electron.OpenDialogOptions, 'properties' | 'filters'>) => {
      const result = await dialog.showOpenDialog(parent, { ...options,
        ...(environment.kind === 'wsl' ? { defaultPath: `\\\\wsl.localhost\\${environment.distribution}\\home` } : {}) });
      const selected = result.canceled ? null : result.filePaths[0] || null;
      return selected && environment.kind === 'wsl' ? linuxPath(environment.distribution, selected) : selected;
    };
    const chooseDirectory = (parent: BrowserWindow) => choosePath(parent, { properties: ['openDirectory'] });
    // A Markdown file opens on its own, without its folder (see documents.ts).
    const chooseMarkdown = (parent: BrowserWindow) => choosePath(parent, { properties: ['openFile'], filters: [{ name: 'Markdown', extensions: ['md', 'markdown'] }] });
    ipcMain.handle('papilot:overleaf-sign-in', async (event, server: unknown) => {
      if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) return null;
      if (!event.senderFrame || new URL(event.senderFrame.url).origin !== origin || typeof server !== 'string') return null;
      try { return await overleafSignIn(new URL(server).origin, window); } catch { return null; }
    });
    ipcMain.handle('papilot:choose-directory', async event => {
      if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) return null;
      if (!event.senderFrame || new URL(event.senderFrame.url).origin !== origin) return null;
      return chooseDirectory(window);
    });
    // Like an editor's File › Open Paper…: the chosen folder opens as a paper.
    const openFolder = async (markdown = false) => {
      showWindow();
      const target = window;
      if (!target || !target.webContents.getURL().startsWith(origin + '/')) return;
      try {
        const folder = await (markdown ? chooseMarkdown : chooseDirectory)(target);
        if (folder && window === target) target.webContents.send('papilot:open-folder', folder);
      } catch (error) { dialog.showErrorBox('Could not open folder', error instanceof Error ? error.message : String(error)); }
    };
    ipcMain.on('papilot:zoomed', (event, factor: unknown) => {
      if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || !isZoom(factor)) return;
      for (const child of popouts.keys()) if (!child.isDestroyed()) { child.webContents.setZoomFactor(factor); if (slimPopouts.has(child)) child.setWindowButtonPosition(trafficLights(factor)); }
      browser?.syncHostZoom();
    });
    browser = new BrowserManager({
      userDataDir: data,
      downloadsDir: () => app.getPath('downloads'),
      onProjectStateChange: snapshot => {
        if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
          window.webContents.send('papilot:browser:state', snapshot);
        }
      },
      onDownloadChange: record => {
        if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
          window.webContents.send('papilot:browser:download', record);
        }
      },
      onContextCapture: request => {
        if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return;
        if (request.kind === 'picker') {
          window.webContents.send('papilot:browser:start-picker', {
            projectId: request.projectId,
            tabId: request.tabId,
          });
          return;
        }
        if (!browserAutomation) return;
        void browserAutomation
          .captureElementAtPointForUser(request.projectId, request.tabId, request.x, request.y, request.preferMedia)
          .then(result => {
            if (result.status !== 'picked') return;
            if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
              window.webContents.send('papilot:browser:captured-resource', {
                projectId: request.projectId,
                tabId: request.tabId,
                capture: result.capture,
              });
            }
          })
          .catch(() => {});
      },
    });
    browserAutomation = new BrowserAutomation({
      manager: browser,
      onControlChange: snapshot => {
        if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
          window.webContents.send('papilot:browser:control', snapshot);
        }
      },
      onDialogsChange: (projectId, dialogs) => {
        if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
          window.webContents.send('papilot:browser:dialogs', { projectId, dialogs });
        }
      },
      onRevealTab: (projectId, tabId) => {
        if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
          window.webContents.send('papilot:browser:reveal-tab', { projectId, tabId });
        }
      },
    });
    const MAX_LIBRARY_IMPORT_BYTES = 100 * 1024 * 1024;
    const readVerifiedPdfDownload = (projectId: string, downloadId: string): { filename: string; url: string; data: Uint8Array } | null => {
      if (!browser || !isValidBrowserKey(projectId) || !isValidBrowserKey(downloadId)) return null;
      const record = browser.getDownload(projectId, downloadId);
      if (!record || record.status !== 'completed') return null;
      const isPdf = record.mimeType.toLowerCase().includes('pdf') || record.filename.toLowerCase().endsWith('.pdf') || Boolean(record.savePath?.toLowerCase().endsWith('.pdf'));
      if (!isPdf) return null;
      const bytes = readSafeDownloadPdf(app.getPath('downloads'), record.savePath, MAX_LIBRARY_IMPORT_BYTES);
      if (!bytes) return null;
      return {
        filename: record.filename || path.basename(record.savePath || 'download.pdf'),
        url: record.url || '',
        data: bytes,
      };
    };
    let bridgeEndpoint: { url: string; token: string } | null = null;
    if (environment.kind === 'native') {
      browserBridge = new BrowserBridgeServer({
        run: (projectId, turnId, request, signal) => browserAutomation!.run(projectId, turnId, request, signal),
        releaseTurn: turnId => browserAutomation!.releaseTurn(turnId),
        readDownload: (projectId, downloadId) => readVerifiedPdfDownload(projectId, downloadId),
      });
      bridgeEndpoint = await browserBridge.start();
    }
    const VALID_BROWSER_ACTIONS = new Set<BrowserTabAction>(['back', 'forward', 'reload', 'stop']);
    ipcMain.handle('papilot:browser:list', (event, projectId: unknown) => {
      if (!appPage(event) || !browser || !isValidBrowserKey(projectId)) return { projectId: '', tabs: [], activeTabId: null };
      return browser.listProject(projectId);
    });
    ipcMain.handle('papilot:browser:create-tab', async (event, projectId: unknown, options: unknown) => {
      if (!appPage(event) || !browser || !isValidBrowserKey(projectId)) throw new Error('Invalid browser request.');
      const raw = options && typeof options === 'object' ? options as Record<string, unknown> : {};
      return browser.createTab(projectId, {
        ...(typeof raw.url === 'string' ? { url: raw.url } : {}),
        ...(typeof raw.background === 'boolean' ? { background: raw.background } : {}),
      });
    });
    ipcMain.handle('papilot:browser:select-tab', (event, projectId: unknown, tabId: unknown) => {
      if (!appPage(event) || !browser || !isValidBrowserKey(projectId) || !isValidBrowserKey(tabId)) throw new Error('Invalid browser request.');
      return browser.selectTab(projectId, tabId);
    });
    ipcMain.handle('papilot:browser:close-tab', (event, projectId: unknown, tabId: unknown) => {
      if (!appPage(event) || !browser || !isValidBrowserKey(projectId) || !isValidBrowserKey(tabId)) throw new Error('Invalid browser request.');
      return browser.closeTab(projectId, tabId);
    });
    ipcMain.handle('papilot:browser:navigate', async (event, projectId: unknown, tabId: unknown, address: unknown) => {
      if (!appPage(event) || !browser || !isValidBrowserKey(projectId) || !isValidBrowserKey(tabId) || typeof address !== 'string') {
        throw new Error('Invalid browser request.');
      }
      return browser.navigate(projectId, tabId, address);
    });
    ipcMain.handle('papilot:browser:action', (event, projectId: unknown, tabId: unknown, action: unknown) => {
      if (!appPage(event) || !browser || !isValidBrowserKey(projectId) || !isValidBrowserKey(tabId) || !VALID_BROWSER_ACTIONS.has(action as BrowserTabAction)) {
        throw new Error('Invalid browser request.');
      }
      return browser.tabAction(projectId, tabId, action as BrowserTabAction);
    });
    ipcMain.handle('papilot:browser:set-layout', (event, rawLayout: unknown) => {
      if (!appPage(event) || !browser || !rawLayout || typeof rawLayout !== 'object') return;
      const raw = rawLayout as Record<string, unknown>;
      const bounds = asBrowserBounds(raw.bounds) ?? { x: 0, y: 0, width: 0, height: 0 };
      browser.setPanelLayout({
        projectId: isValidBrowserKey(raw.projectId) ? raw.projectId : null,
        tabId: isValidBrowserKey(raw.tabId) ? raw.tabId : null,
        visible: raw.visible === true,
        occluded: raw.occluded === true,
        bounds,
      });
    });
    ipcMain.handle('papilot:browser:downloads', (event, projectId: unknown) => {
      if (!appPage(event) || !browser) return [];
      return browser.listDownloads(isValidBrowserKey(projectId) ? projectId : undefined);
    });
    ipcMain.handle('papilot:browser:control-state', (event, projectId: unknown) => {
      if (!appPage(event) || !browserAutomation || !isValidBrowserKey(projectId)) return { projectId: '', tabs: [] };
      return browserAutomation.getControlSnapshot(projectId);
    });
    ipcMain.handle('papilot:browser:take-over', (event, projectId: unknown, tabId: unknown) => {
      if (!appPage(event) || !browserAutomation || !isValidBrowserKey(projectId)) return { projectId: '', tabs: [] };
      return browserAutomation.takeOver(projectId, isValidBrowserKey(tabId) ? tabId : undefined);
    });
    ipcMain.handle('papilot:browser:dialogs', (event, projectId: unknown) => {
      if (!appPage(event) || !browserAutomation || !isValidBrowserKey(projectId)) return [];
      return browserAutomation.getDialogs(projectId);
    });
    ipcMain.handle('papilot:browser:dialog-respond', async (event, projectId: unknown, dialogId: unknown, accept: unknown, text: unknown) => {
      if (!appPage(event) || !browserAutomation || !isValidBrowserKey(projectId) || typeof dialogId !== 'string' || typeof accept !== 'boolean') {
        return false;
      }
      return browserAutomation.respondDialog(projectId, dialogId, accept, typeof text === 'string' ? text : undefined);
    });
    ipcMain.handle('papilot:browser:show-download', (event, projectId: unknown, downloadId: unknown) => {
      if (!appPage(event) || !browser || !isValidBrowserKey(projectId) || !isValidBrowserKey(downloadId)) return false;
      const record = browser.getDownload(projectId, downloadId);
      if (!record || record.status !== 'completed') return false;
      const safePath = resolveSafeDownloadPath(app.getPath('downloads'), record.savePath);
      if (!safePath) return false;
      shell.showItemInFolder(safePath);
      return true;
    });
    ipcMain.handle('papilot:browser:read-download', (event, projectId: unknown, downloadId: unknown) => {
      if (!appPage(event) || typeof projectId !== 'string' || typeof downloadId !== 'string') return null;
      const file = readVerifiedPdfDownload(projectId, downloadId);
      if (!file) return null;
      return { filename: file.filename, data: file.data };
    });
    ipcMain.handle('papilot:browser:academic-snapshot', async (event, projectId: unknown, tabId: unknown, rawOptions: unknown) => {
      if (!appPage(event) || !browserAutomation || !isValidBrowserKey(projectId) || !isValidBrowserKey(tabId)) {
        return null;
      }
      const raw = rawOptions && typeof rawOptions === 'object' ? rawOptions as Record<string, unknown> : {};
      return browserAutomation.readAcademicSnapshotForUser(projectId, tabId, {
        ...(typeof raw.includeFullText === 'boolean' ? { includeFullText: raw.includeFullText } : {}),
        ...(typeof raw.includeReviews === 'boolean' ? { includeReviews: raw.includeReviews } : {}),
        ...(typeof raw.includeReferences === 'boolean' ? { includeReferences: raw.includeReferences } : {}),
        ...(typeof raw.sectionQuery === 'string' ? { sectionQuery: raw.sectionQuery.slice(0, 160) } : {}),
        ...(typeof raw.maxResults === 'number' && Number.isInteger(raw.maxResults) ? { maxResults: Math.max(1, Math.min(40, raw.maxResults)) } : {}),
        ...(typeof raw.maxChars === 'number' && Number.isInteger(raw.maxChars) ? { maxChars: Math.max(500, Math.min(32_000, raw.maxChars)) } : {}),
      });
    });
    ipcMain.handle('papilot:browser:pick-element', async (event, projectId: unknown, tabId: unknown) => {
      if (!appPage(event) || !browserAutomation || !isValidBrowserKey(projectId) || !isValidBrowserKey(tabId)) {
        return { status: 'cancelled' };
      }
      return browserAutomation.pickElementForUser(projectId, tabId);
    });
    ipcMain.handle('papilot:browser:cancel-picker', async (event, projectId: unknown, tabId: unknown) => {
      if (!appPage(event) || !browserAutomation || !isValidBrowserKey(projectId) || !isValidBrowserKey(tabId)) return;
      await browserAutomation.cancelPickerForUser(projectId, tabId);
    });
    ipcMain.on('papilot:window', (event, action: unknown) => {
      if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) return;
      if (!event.senderFrame || new URL(event.senderFrame.url).origin !== origin) return;
      if (action === 'minimize') window.minimize();
      else if (action === 'maximize') { if (window.isMaximized()) window.unmaximize(); else window.maximize(); }
      else if (action === 'close') window.close();
    });
    const root = nix && process.env.PAPILOT_DESKTOP_ROOT ? process.env.PAPILOT_DESKTOP_ROOT : app.isPackaged ? path.join(process.resourcesPath, 'server') : path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
    const node = nix ? process.env.PAPILOT_DESKTOP_NODE : app.isPackaged ? path.join(process.resourcesPath, 'runtime/bin', process.platform === 'win32' ? 'node.exe' : 'node') : process.env.PAPILOT_DESKTOP_NODE;
    if (!node) throw new Error('Use npm run desktop to start the development app.');
    const bundledCloudflaredCandidate = !nix && app.isPackaged
      ? path.join(process.resourcesPath, 'runtime/bin', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared')
      : '';
    const bundledCloudflared = bundledCloudflaredCandidate && fs.existsSync(bundledCloudflaredCandidate) ? bundledCloudflaredCandidate : '';
    const bundledLatexmlOxideCandidate = !nix && app.isPackaged
      ? path.join(process.resourcesPath, 'runtime/bin', process.platform === 'win32' ? 'latexml_oxide.exe' : 'latexml_oxide')
      : '';
    const bundledLatexmlOxide = bundledLatexmlOxideCandidate && fs.existsSync(bundledLatexmlOxideCandidate) ? bundledLatexmlOxideCandidate : '';
    const read = (file: string) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
    // Only packaged apps know their shell and install update layers or host installers.
    const bundle: Bundle = { root, version: read(path.join(root, 'package.json'))?.version || '',
      fingerprint: !nix && !packageUpdates && app.isPackaged ? String(read(path.join(app.getAppPath(), 'package.json'))?.desktopFingerprint || '') : '' };
    const updatePaths = layerFiles(data);
    const pending = read(updatePaths.status);
    if (app.isPackaged && pending?.phase === 'restarting' && pending.installerHandoff === true
      && Number.isInteger(pending.pid) && pending.pid > 0 && pending.pid !== process.pid
      && typeof pending.checkedAt === 'number' && Date.now() - pending.checkedAt < 10 * 60_000) {
      // Prevent a manual reopen from racing the detached installer helper while it replaces this app.
      try {
        process.kill(pending.pid, 0);
        app.quit();
        return;
      } catch { /* Normal interrupted-update recovery will report the failure. */ }
    }
    const wslResultFile = path.join(updatePaths.folder, 'installer-result.json');
    let pendingWslResult: { phase: 'updated' | 'failed'; version?: string | null; error?: string | null } | undefined;
    let hasWslResultFile = false;
    if (environment.kind === 'wsl') {
      const previousResult = read(wslResultFile);
      if (previousResult) {
        hasWslResultFile = true;
        if (previousResult.succeeded === true) {
          pendingWslResult = {
            phase: 'updated',
            version: typeof previousResult.version === 'string' ? previousResult.version : null,
          };
        } else if (previousResult.succeeded === false) {
          pendingWslResult = {
            phase: 'failed',
            error: typeof previousResult.error === 'string' && previousResult.error.trim()
              ? previousResult.error.trim()
              : 'Could not start the desktop installer.',
          };
        }
      }
    }
    // A stable localhost origin preserves renderer drafts and preferences.
    const portPath = portFile(data, environment);
    let saved = readSavedPort(portPath);
    let port = saved.state === 'saved' ? saved.port : 0;
    // Run startup host probes concurrently so update capability detection adds no launch latency.
    const canHostInstall = Boolean(bundle.fingerprint) && process.env.PAPILOT_INSTALL_METHOD !== 'managed';
    const [proxy, inheritedEnv, desktopInstall] = await Promise.all([
      (!process.env.HTTPS_PROXY && !process.env.https_proxy && !process.env.HTTP_PROXY && !process.env.http_proxy && !process.env.ALL_PROXY && !process.env.all_proxy)
        ? session.defaultSession.resolveProxy('https://api.openai.com').then(resolved => {
          const address = /^PROXY ([^; ]+)/.exec(resolved)?.[1];
          return address ? `http://${address}` : '';
        }).catch(() => '')
        : Promise.resolve(''),
      environment.kind === 'native' ? refreshWindowsPath() : Promise.resolve(process.env),
      detectDesktopInstall(data, { isPackaged: app.isPackaged && canHostInstall }),
    ]);
    const installerMode = canHostInstall && (desktopInstall.mode === 'auto-installer' || desktopInstall.mode === 'open-installer')
      ? desktopInstall.mode : undefined;
    const installerAssetKey = installerMode ? desktopInstall.assetKey : null;
    const directAssetKey = desktopInstall.directAssetKey;
    const backendEnv = (server: string) => {
      const env: NodeJS.ProcessEnv = backendEnvironment(node, server, data, inheritedEnv);
      if (port) env.PAPILOT_PORT = String(port);
      if (saved.state === 'saved') env.PAPILOT_DESKTOP_CONFIGURED_PORT = String(saved.port);
      if (packageUpdates) env.PAPILOT_DESKTOP_PACKAGE_UPDATES = '1';
      if (proxy) env.HTTPS_PROXY = env.HTTP_PROXY = proxy;
      env.NO_PROXY = [env.NO_PROXY || env.no_proxy, 'localhost', '127.0.0.1', '::1'].filter(Boolean).join(',');
      // Node's fetch and SDK HTTP clients can use the system proxy as well.
      env.NODE_USE_ENV_PROXY = '1';
      if (bundle.fingerprint) { env.PAPILOT_DESKTOP_BUNDLE = root; env.PAPILOT_DESKTOP_FINGERPRINT = bundle.fingerprint; }
      if (bundledCloudflared) env.PAPILOT_BUNDLED_CLOUDFLARED_PATH = bundledCloudflared;
      if (bundledLatexmlOxide) env.PAPILOT_BUNDLED_LATEXML_OXIDE_PATH = bundledLatexmlOxide;
      if (installerMode && installerAssetKey) {
        env.PAPILOT_DESKTOP_INSTALLER_MODE = installerMode;
        env.PAPILOT_DESKTOP_ASSET_KEY = installerAssetKey;
      }
      if (directAssetKey) env.PAPILOT_DESKTOP_DIRECT_ASSET_KEY = directAssetKey;
      if (bridgeEndpoint?.url && bridgeEndpoint.token) {
        env.PAPILOT_BROWSER_BRIDGE_URL = bridgeEndpoint.url;
        env.PAPILOT_BROWSER_BRIDGE_TOKEN = bridgeEndpoint.token;
      }
      return env;
    };
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { label: 'Papilot', submenu: [
        { role: 'about' },
        ...(process.platform === 'darwin' ? [{
          id: 'open-settings', label: 'Settings…', accelerator: 'Cmd+,',
          click: () => { showWindow(); window?.webContents.send('papilot:open-settings'); },
        }] : []),
        {
          id: 'check-updates',
          label: nix ? 'Updates managed by Nix' : packageUpdates ? 'Updates managed outside Papilot' : 'Check for Updates…',
          enabled: !nix && !packageUpdates,
          click: () => { showWindow(); window?.webContents.send('papilot:open-settings', 'updates'); },
        },
        { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' },
      ] },
      { label: 'File', submenu: [
        { id: 'open-folder', label: 'Open Document…', accelerator: 'CmdOrCtrl+O', click: () => void openFolder() },
        { id: 'open-markdown', label: 'Open Markdown File…', accelerator: 'CmdOrCtrl+Shift+O', click: () => void openFolder(true) }, { type: 'separator' },
        { id: 'print', label: 'Print…', accelerator: 'CmdOrCtrl+P', click: (_item, target) => { if (target instanceof BrowserWindow && !target.isDestroyed()) target.webContents.print(); } }, { type: 'separator' },
        { id: 'close-tab', label: 'Close Tab', accelerator: 'CmdOrCtrl+W', click: (_item, target) => { if (target instanceof BrowserWindow) void closeActiveTab(target); else target?.close(); } },
        { id: 'close-window', role: 'close', label: 'Close Window', accelerator: 'CmdOrCtrl+Shift+W' },
        ...(process.platform === 'darwin' ? [] : [{ role: 'quit' as const }]),
      ] },
      ...(process.platform === 'win32' ? [{ label: 'Environment', submenu: [{ label: environment.kind === 'wsl' ? `WSL · ${environment.distribution}…` : 'Windows…', click: () => openEnvironment() }] }] : []),
      { role: 'editMenu' },
      // Zoom steps the interface size saved in Settings › Appearance, so the
      // setting, the menu and the next launch agree.
      { label: 'View', submenu: [
        { role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' }, { type: 'separator' },
        { id: 'zoom-reset', label: 'Actual Size', accelerator: 'CmdOrCtrl+0', click: () => zoom('reset') },
        { id: 'zoom-in', label: 'Zoom In', accelerator: 'CmdOrCtrl+=', click: () => zoom('in') },
        { label: 'Zoom In', accelerator: 'CmdOrCtrl+Plus', visible: false, acceleratorWorksWhenHidden: true, click: () => zoom('in') },
        { id: 'zoom-out', label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', click: () => zoom('out') },
        { type: 'separator' }, { role: 'togglefullscreen' },
      ] },
      { role: 'windowMenu' },
      { role: 'help', submenu: [{ label: 'Papilot Guide', click: () => external('https://github.com/PapilotAI/papilot#readme') }, { label: 'Show Logs', click: () => shell.showItemInFolder(log) }] },
    ]));
    let server = root;
    let stagedInstaller: StagedInstaller | null = null;
    const stageControllers = new Map<string, AbortController>();
    let lastStage: Promise<void> = Promise.resolve();
    const electronFetch = createElectronFetch(options => net.request(options));
    if (process.env.PAPILOT_UPDATE_PROBE === '1') (globalThis as Record<string, unknown>).__papilotElectronFetch = electronFetch;
    const installerFetch: typeof fetch = process.env.PAPILOT_DESKTOP_UPDATE_SOURCE ? fetch : electronFetch;
    const fatal = (message: string) => { dialog.showErrorBox('Papilot stopped', `${message}\n\nLog: ${log}`); app.quit(); };
    // The saved port stays authoritative: a busy port only moves this launch and
    // a failed read never rewrites the file. Both are reported in the log.
    let portNotice = '';
    const keepPort = (bound: number) => {
      const recorded = recordPort(portPath, saved, bound);
      port = bound;
      if (recorded.written) saved = { state: 'saved', port: bound };
      const line = recorded.conflict
        ? `Local MCP port ${recorded.saved} is in use, so this launch uses port ${bound}; the next launch will try ${recorded.saved} again.`
        : recorded.error ? `Could not keep the saved port file when binding ${bound} (${recorded.error}).` : '';
      if (!line || line === portNotice) return;
      portNotice = line;
      console.warn(line);
      try { fs.appendFileSync(log, `${new Date().toISOString()} ${line}\n`); } catch { /* the log is best effort */ }
    };
    // Starts a backend and resolves once it serves requests. The window follows
    // it if an occupied port moved it to a new origin.
    const launch = async (folder: string) => {
      const wslResult = pendingWslResult;
      pendingWslResult = undefined;
      const next = environment.kind === 'wsl'
        ? await startWsl({
          distribution: environment.distribution,
          assets: wslAssets,
          fingerprint: bundle.fingerprint,
          nodeMajor: read(path.join(wslAssets, 'manifest.json'))?.nodeMajor || '',
          port,
          configuredPort: saved.state === 'saved' ? saved.port : null,
          log,
          installerMode,
          assetKey: installerAssetKey,
          directAssetKey,
          installerResult: wslResult,
        })
        : startBackend({ node, root: folder, data, log, env: backendEnv(folder) });
      backend = next;
      let url: string;
      try { url = await next.ready; } catch (error) { await next.stop(); throw error; }
      next.child.once('exit', () => { if (!quitting && !switching && backend === next) fatal('The local server stopped unexpectedly. Reopen Papilot to continue.'); });
      // The backend asks for installer staging or activation once ready/idle.
      next.child.on('message', message => {
        const request = message as Record<string, any> | null;
        if (environment.kind === 'wsl' && request?.type === 'papilot:ready') {
          const url = new URL(request.url);
          if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !Number(url.port)) return;
          keepPort(Number(url.port));
          if (origin && url.origin !== origin) { origin = url.origin; void window?.loadURL(origin); }
          return;
        }
        if (nix || packageUpdates || backend !== next || quitting || !request) return;
        if (request.type === 'papilot:installer-cancel' && typeof request.requestId === 'string') {
          stageControllers.get(request.requestId)?.abort();
          return;
        }
        if (request.type === 'papilot:installer-stage' && typeof request.requestId === 'string' && installerMode && installerAssetKey) {
          const requestId = request.requestId;
          const controller = new AbortController();
          stageControllers.set(requestId, controller);
          const previous = lastStage;
          const run = previous.catch(() => {}).then(async () => {
            if (controller.signal.aborted || quitting) return;
            const staged = await stageDesktopInstaller(data, desktopInstall, request.target, {
              fetcher: installerFetch,
              signal: controller.signal,
              onProgress: (downloaded, total) => {
                if (backend === next && !quitting) next.send({ type: 'papilot:installer-progress', requestId, downloaded, total });
              },
            });
            if (controller.signal.aborted || quitting) return;
            if (desktopInstall.mode === 'open-installer') {
              const opened = await openDownloadedInstaller(staged, {
                downloadsDir: app.getPath('downloads'),
                openPath: filePath => shell.openPath(filePath),
                showItemInFolder: filePath => shell.showItemInFolder(filePath),
              });
              if (backend === next && !quitting) next.send({ type: 'papilot:installer-opened', requestId, filename: opened.filename });
            } else {
              stagedInstaller = staged;
              if (backend === next && !quitting) next.send({ type: 'papilot:installer-staged', requestId });
            }
          }).catch(error => {
            if (backend !== next || quitting) return;
            next.send({
              type: 'papilot:installer-error',
              requestId,
              canceled: isUpdateCanceled(error) || controller.signal.aborted,
              error: error instanceof Error ? error.message : 'The desktop installer could not be verified.',
            });
          }).finally(() => { stageControllers.delete(requestId); });
          lastStage = run;
          return;
        }
        if (switching) return;
        if (request.type === 'papilot:installer-activate' && desktopInstall.mode === 'auto-installer') {
          switching = true;
          void activateDesktopInstaller({
            data,
            capability: desktopInstall,
            staged: stagedInstaller,
            currentVersion: bundle.version,
            request,
            readStatus: () => read(updatePaths.status),
            writeStatus: value => writeJson(updatePaths.status, value),
            removeLock: () => fs.rmSync(updatePaths.lock, { force: true }),
            stop: () => next.stop(),
            notifyError: error => backend === next && !quitting && next.send({ type: 'papilot:installer-activate-error', error }),
            launch: () => launch(server),
            isQuitting: () => quitting,
            onHandoffStarted: () => { stopped = true; app.quit(); },
            onFailureAfterStop: message => { if (environment.kind === 'wsl') pendingWslResult = { phase: 'failed', error: message }; },
            resultPath: environment.kind === 'wsl' ? wslResultFile : undefined,
          })
            .catch(error => fatal(`Papilot could not restart after the update: ${error instanceof Error ? error.message : error}`))
            .finally(() => { switching = false; });
          return;
        }
        if (environment.kind === 'wsl' || request.type !== 'papilot:activate') return;
        switching = true;
        void switchServer(data, bundle, request, server, () => next.stop(), launch).then(running => { server = running; })
          .catch(error => fatal(`Papilot could not restart after the update: ${error instanceof Error ? error.message : error}`))
          .finally(() => { switching = false; });
      });
      keepPort(Number(new URL(url).port));
      // A window opens only once the origin is known; by then the layout has
      // long been read, so this rarely waits.
      windowButtons = await windowButtonsLayout;
      if (url !== origin) { const moved = Boolean(origin); origin = url; if (moved) void window?.loadURL(origin); }
    };
    // Legacy npm activations (updates/active.json) are never used.
    try {
      if (environment.kind === 'wsl') {
        // After a Windows installer update, the bundled WSL server archive ID changed;
        // run the idempotent WSL preparation step before starting the new runtime.
        if (pendingWslResult?.phase === 'updated') {
          await prepareWsl(environment.distribution, wslAssets, text => {
            try { fs.appendFileSync(log, text); } catch {}
          });
        }
        await launch(root);
        if (hasWslResultFile) {
          fs.rmSync(wslResultFile, { force: true });
          hasWslResultFile = false;
        }
      } else {
        server = await startServer(data, bundle, launch);
      }
    } catch (error) {
      if (process.platform !== 'win32') throw error;
      await backend?.stop(); backend = undefined;
      openEnvironment(error instanceof Error ? error.message : String(error)); return;
    }
    showWindow();
  }).catch(error => {
    dialog.showErrorBox('Could not start Papilot', `${error instanceof Error ? error.message : error}\n\nSee backend.log in ${app.getPath('logs')}.`);
    app.quit();
  });
}
