import { createRuntime, ensureSinglePaper, resumeTasks, RUNTIME_SHUTDOWN_TIMEOUT_MS } from './runtime.ts';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { ROOT, DATA, PORT, PUBLIC_ORIGIN, OWNER, VERSION } from './paths.ts';
import { buildApp, gitQueue } from './app.ts';
import { readHostChromeConfig } from './host-chrome.ts';
import { isHeadlessEnvironment, readConnectPublicConfig, readEnvWithFilesAndData } from './connect/config.ts';
import { acquireConnectOwnershipLock } from './connect/lock.ts';
import { ConnectService } from './connect/service.ts';
import { Updates, type DesktopInstallerAsset, type DesktopInstallerBridge } from './updates.ts';
import { readJson } from '../../bin/installation.mjs';
import { DESKTOP_ASSET_SUFFIXES, UpdateCanceledError, type DesktopAssetKey } from '../../bin/update-download.mjs';
import { desktopDemo } from './desktop-demo.ts';
import { LanAccess } from './lan.ts';
import { ensureManagedGitOnStartup } from './managed-git.ts';
import { CliRpcServer } from './cli-rpc.ts';
import { createCliDispatcher } from './cli-handlers.ts';
import { bindLocalPort, type LocalPortConflict } from './local-port.ts';
import type { LibraryAccess, PaperTools } from './paper-tools.ts';

// Acquire exclusive DATA directory ownership BEFORE any side-effecting runtime
// initialization (SQLite migrations, Changes directory cleanup, single-paper or
// demo registration, and even update probes) so a second process can never corrupt
// a running instance.
let connectOwnerLock: { release: () => void } | null = null;
{
  const lockAttempt = acquireConnectOwnershipLock(DATA, { kind: 'server', port: PORT });
  if (!lockAttempt.ok) {
    if (lockAttempt.error) {
      console.error(`Cannot start Papilot: could not acquire ownership lock for ${DATA} (${lockAttempt.error}).`);
    } else {
      const holder = lockAttempt.holder;
      const detail = holder?.kind === 'cli'
        ? `a \`papilot ${holder.command || 'cli'}\` process (pid ${holder.pid})`
        : holder?.pid ? `another Papilot process (pid ${holder.pid})` : 'another Papilot operation';
      console.error(`Cannot start Papilot: ${detail} currently holds ownership for ${DATA}. Wait for it to finish and try again.`);
    }
    process.exit(1);
  }
  connectOwnerLock = lockAttempt.lock;
}

// One TeX pool for this installation: the review engines this server starts
// inherit the folder, so their builds and the manuscript's share two slots.
process.env.PAPILOT_TEX_POOL ||= path.join(DATA, 'tex-pool');
// If the user previously downloaded Papilot's lightweight Git fallback and the
// host still has no system Git, activate it before starting the runtime.
let runtime: Awaited<ReturnType<typeof createRuntime>>;
let prepareDemo: (() => Promise<void>) | undefined;
const singlePaperPath = process.env.PAPILOT_SINGLE_PAPER?.trim();
const hostChrome = readHostChromeConfig(process.env);
const desktop = process.env.PAPILOT_DESKTOP === '1';
try {
  await ensureManagedGitOnStartup(DATA);
  runtime = await createRuntime(DATA);
  if (singlePaperPath) await ensureSinglePaper(runtime.workspace, singlePaperPath, process.env.PAPILOT_SINGLE_PAPER_NAME);
  prepareDemo = desktop && !singlePaperPath
    ? await desktopDemo(ROOT, DATA, runtime.store, runtime.workspace, runtime.manuscripts).catch(error => { console.error('Could not prepare the demo paper:', error); return undefined; })
    : undefined;
} catch (error) {
  connectOwnerLock?.release();
  throw error;
}
const { store, workspace, manuscripts, changes } = runtime;
// Packaged desktop updates hand activation to Electron. npm updates belong
// to the web server.
const bundleRoot = desktop && process.send ? process.env.PAPILOT_DESKTOP_BUNDLE : undefined, fingerprint = process.env.PAPILOT_DESKTOP_FINGERPRINT || '';
const bundle = bundleRoot && fingerprint ? { root: bundleRoot, version: readJson(path.join(bundleRoot, 'package.json'))?.version || '', fingerprint } : undefined;
const validAssetKey = (value: string | undefined): DesktopAssetKey | null => (value && value in DESKTOP_ASSET_SUFFIXES ? value as DesktopAssetKey : null);
const installerMode = process.env.PAPILOT_DESKTOP_INSTALLER_MODE === 'auto-installer' || process.env.PAPILOT_DESKTOP_INSTALLER_MODE === 'open-installer'
  ? process.env.PAPILOT_DESKTOP_INSTALLER_MODE : undefined;
const installerAssetKey = validAssetKey(process.env.PAPILOT_DESKTOP_ASSET_KEY);
const directAssetKey = validAssetKey(process.env.PAPILOT_DESKTOP_DIRECT_ASSET_KEY);
const initialInstallerError = process.env.PAPILOT_DESKTOP_INSTALLER_ERROR?.trim() || undefined;
const initialInstallerResult = (() => {
  const raw = process.env.PAPILOT_DESKTOP_INSTALLER_RESULT;
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && (parsed.phase === 'updated' || parsed.phase === 'failed')) {
      return {
        phase: parsed.phase as 'updated' | 'failed',
        version: typeof parsed.version === 'string' ? parsed.version : null,
        error: typeof parsed.error === 'string' ? parsed.error : null,
      };
    }
  } catch {}
  return undefined;
})();
const pendingStages = new Map<string, {
  onProgress: (downloaded: number, total: number) => void;
  resolve: (result: { opened?: string }) => void;
  reject: (error: Error) => void;
}>();
const desktopInstaller: DesktopInstallerBridge | undefined = bundle && process.send && installerMode && installerAssetKey ? {
  mode: installerMode,
  assetKey: installerAssetKey,
  directAssetKey,
  stage(target: DesktopInstallerAsset, onProgress, signal) {
    return new Promise((resolve, reject) => {
      if (signal.aborted) { reject(new UpdateCanceledError()); return; }
      const requestId = randomUUID();
      const onAbort = () => {
        pendingStages.delete(requestId);
        process.send?.({ type: 'papilot:installer-cancel', requestId });
        reject(new UpdateCanceledError());
      };
      const finish = (cb: () => void) => {
        signal.removeEventListener('abort', onAbort);
        pendingStages.delete(requestId);
        cb();
      };
      pendingStages.set(requestId, {
        onProgress,
        resolve: result => finish(() => resolve(result)),
        reject: error => finish(() => reject(error)),
      });
      signal.addEventListener('abort', onAbort, { once: true });
      process.send!({ type: 'papilot:installer-stage', requestId, target }, error => {
        if (error) finish(() => reject(error));
      });
    });
  },
  activate(target: DesktopInstallerAsset) {
    return new Promise<void>((resolve, reject) => {
      process.send!({ type: 'papilot:installer-activate', target }, error => (error ? reject(error) : resolve()));
    });
  },
} : undefined;
const updates = new Updates({ root: ROOT, data: DATA, version: VERSION, port: PORT, desktop, bundle,
  desktopHost: directAssetKey ? { directAssetKey } : undefined,
  desktopInstaller,
  initialInstallerError,
  initialInstallerResult,
  ...(bundle ? { restart: async (root: string, version: string) => { process.send!({ type: 'papilot:activate', root, version }); } } : {}),
  busy: () => workspace.busyForUpdate || manuscripts.busyForUpdate || changes.busyForUpdate, shutdown: () => shutdown() });
const activation = desktop ? null : readJson(path.join(DATA, 'updates/active.json'));
const updateInstance = typeof activation?.root === 'string' && fs.existsSync(activation.root) && fs.realpathSync(activation.root) === fs.realpathSync(ROOT) ? activation.id : undefined;
const shared = {
  prepareDemo: prepareDemo || undefined,
  desktopInstance: desktop ? process.env.PAPILOT_DESKTOP_INSTANCE : undefined,
  singlePaper: Boolean(singlePaperPath),
  hostChrome,
  store, workspace, manuscripts, changes, updates, updateInstance, csrf: randomBytes(32).toString('base64url'), serialGit: gitQueue(),
  dist: fs.existsSync(path.join(ROOT, 'dist/index.html')) ? path.join(ROOT, 'dist') : null, version: VERSION,
};
// The persisted desktop preference is passed separately so a relaunch that
// reuses a fallback port still reports configured vs actual.
const envConfiguredPort = Number(process.env.PAPILOT_DESKTOP_CONFIGURED_PORT || 0);
const configuredLocalPort = Number.isInteger(envConfiguredPort) && envConfiguredPort >= 1 && envConfiguredPort <= 65535
  ? envConfiguredPort
  : PORT >= 1 && Number.isInteger(PORT) && PORT <= 65535 ? PORT : null;
const localListener = {
  kind: 'local' as const,
  port: PORT,
  publicOrigin: PUBLIC_ORIGIN,
  owner: OWNER,
  configuredPort: configuredLocalPort,
  portConflict: null as LocalPortConflict | null,
};
const headless = isHeadlessEnvironment(process.env);
if (headless && process.env.PAPILOT_HEADLESS !== '1') {
  process.env.PAPILOT_HEADLESS = '1';
}
const serverRuntimeFile = path.join(DATA, 'server.json');
const writeServerRuntimeFile = (port: number, environmentId: string | null) => {
  if (process.env.PAPILOT_UPDATE_PROBE) return;
  const tmp = `${serverRuntimeFile}.${randomUUID()}.tmp`;
  try {
    fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, JSON.stringify({
      pid: process.pid,
      port,
      environmentId,
      startedAt: new Date().toISOString(),
    }, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, serverRuntimeFile);
  } catch {
    // Non-fatal runtime metadata.
  } finally {
    fs.rmSync(tmp, { force: true });
  }
};
const clearServerRuntimeFile = () => {
  try {
    const existing = JSON.parse(fs.readFileSync(serverRuntimeFile, 'utf8')) as { pid?: unknown };
    if (existing?.pid === process.pid) fs.rmSync(serverRuntimeFile, { force: true });
  } catch {
    // Already removed or replaced by another process.
  }
};
let cliRpc: CliRpcServer | null = null;
let app: Awaited<ReturnType<typeof buildApp>> | null = null;
let connect: ConnectService | undefined;
let lan: LanAccess | undefined;
let localUrl: string;
try {
  writeServerRuntimeFile(PORT, null);
  const connectEnv = readEnvWithFilesAndData(ROOT, DATA, process.env);
  connect = !hostChrome && !singlePaperPath
    ? new ConnectService({
      dataDir: DATA,
      version: VERSION,
      label: connectEnv.PAPILOT_CONNECT_LABEL,
      env: connectEnv,
      config: readConnectPublicConfig(connectEnv),
      getLocalOrigin: () => `http://127.0.0.1:${localListener.port}`,
    })
    : undefined;
  lan = !hostChrome && !singlePaperPath && !process.env.PAPILOT_UPDATE_PROBE
    ? new LanAccess(DATA, () => localListener.port)
    : undefined;
  let cliWired: { paperTools: PaperTools; library: LibraryAccess; syncDocument: (projectId: string) => void } | null = null;
  app = await buildApp({
    ...shared,
    ...(connect ? { connect } : {}),
    ...(lan ? { lan } : {}),
    listener: localListener,
    onCliReady: wired => { cliWired = wired; },
  });

  // Bind first: agent SDKs and the PDF engine load in the background below
  // (see the connect kickoff), so health and the first page do not wait on
  // SDK evaluation. They still load before agents connect, not in the
  // middle of a task.
  const binding = await bindLocalPort({
    requestedPort: PORT,
    configuredPort: configuredLocalPort,
    desktop,
    listen: port => app!.listen({ host: '127.0.0.1', port }),
  });
  localUrl = binding.url;
  // Desktop requests an OS-assigned port on first launch and falls back to one
  // when its configured port is occupied. Keep Host/Origin checks exact after bind.
  localListener.port = Number(new URL(localUrl).port);
  localListener.configuredPort = binding.configuredPort;
  localListener.portConflict = binding.conflict;
  if (binding.conflict) {
    console.warn(`Local MCP port ${binding.conflict.configuredPort} is in use; this launch uses port ${binding.conflict.boundPort}. The saved port preference stays ${binding.conflict.configuredPort}.`);
  }
  writeServerRuntimeFile(localListener.port, connect?.identity.environmentId ?? null);
  if (lan) void lan.startOnBoot().then(() => {
    const status = lan!.status();
    if (status.listening) console.log(`Local network access: ${status.addresses.join(', ') || `port ${status.port}`}`);
    else if (status.enabled && status.error) console.error(`Local network access could not start: ${status.error}`);
  });

  // Start dedicated loopback CLI RPC server (never published during update probes).
  if (!process.env.PAPILOT_UPDATE_PROBE && cliWired) {
    const wired = cliWired as { paperTools: PaperTools; library: LibraryAccess; syncDocument: (projectId: string) => void };
    cliRpc = new CliRpcServer({
      dataDir: DATA,
      runtimeKind: desktop ? 'desktop' : 'server',
      dispatch: createCliDispatcher({
        store,
        workspace,
        manuscripts,
        changes,
        paperTools: wired.paperTools,
        library: wired.library,
        updates,
        serialGit: shared.serialGit,
        getUiOrigin: () => `http://127.0.0.1:${localListener.port}`,
        syncDocument: wired.syncDocument,
      }),
    });
    await cliRpc.start().catch(error => {
      console.warn(`Papilot CLI RPC failed to start: ${error instanceof Error ? error.message : String(error)}`);
      cliRpc = null;
    });
  }

  store.recover();
  void resumeTasks(store, workspace);
} catch (error) {
  await Promise.allSettled([
    cliRpc ? cliRpc.close() : Promise.resolve(),
    app ? app.close() : Promise.resolve(),
    connect ? connect.close() : Promise.resolve(),
    lan ? lan.close() : Promise.resolve(),
  ]);
  try { store.close(); } catch { /* ignore */ }
  clearServerRuntimeFile();
  connectOwnerLock?.release();
  throw error;
}
console.log(`Papilot is running at ${localUrl}${PUBLIC_ORIGIN ? `\nRemote: ${PUBLIC_ORIGIN}` : ''}`);
if (headless && !process.env.PAPILOT_UPDATE_PROBE) {
  const status = connect?.status();
  if (status?.linked && status.tunnelUrl) {
    console.log(`Headless mode · Papilot Connect: ${status.label} (${status.tunnelUrl})`);
  } else if (connect) {
    console.log('Headless mode · Run "papilot connect login" to link this computer for remote access.');
  }
}
if (!process.env.PAPILOT_UPDATE_PROBE) {
  const fastStart = Boolean(hostChrome || singlePaperPath || process.env.PAPILOT_FAST_START === '1');
  // A short head start for health and the first page: SDK evaluation and
  // the PDF engine block the event loop in stretches, and answering first
  // is worth agents reporting connected half a second later.
  setTimeout(() => {
    void manuscripts.warm().catch(() => undefined);
    // Managed web hosts and single-paper sessions skip SDK preload entirely;
    // everyone else preloads, then connects (connect caps its own fan-out).
    // Nothing here may reject into an unhandled rejection that ends the
    // process: per-agent failures are reported on the agent instead, and the
    // server keeps answering either way.
    if (fastStart) void workspace.connect().catch(() => undefined);
    else void workspace.preload().catch(() => undefined).then(() => workspace.connect()).catch(() => undefined);
  }, 500).unref();
  if (connect) void connect.startOnBoot().catch(() => undefined);
  updates.start();
}
let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return; shuttingDown = true; updates.close();
  const agentsClosed = workspace.close();
  const connectClosed = connect ? connect.close() : Promise.resolve();
  if (lan) void lan.close();
  const cliClosed = cliRpc ? cliRpc.close() : Promise.resolve();
  void manuscripts.stop().catch(() => undefined);
  const releaseAndExit = () => {
    clearServerRuntimeFile();
    connectOwnerLock?.release();
    process.exit(0);
  };
  void Promise.allSettled([agentsClosed, connectClosed, cliClosed, app ? app.close() : Promise.resolve()]).then(() => { store.close(); releaseAndExit(); });
  setTimeout(() => releaseAndExit(), RUNTIME_SHUTDOWN_TIMEOUT_MS).unref();
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, shutdown);
if (process.platform !== 'win32') process.on('SIGHUP', shutdown);
if (desktop && process.send) {
  process.on('disconnect', shutdown);
  process.on('message', message => {
    const value = message as Record<string, any> | null;
    if (value?.type === 'papilot:shutdown') shutdown();
    if (value?.type === 'papilot:can-switch' && typeof value.id === 'string') process.send?.({ type: value.type, id: value.id,
      busy: workspace.busyForUpdate || manuscripts.busyForUpdate || changes.busyForUpdate || ['installing', 'waiting', 'restarting'].includes(updates.snapshot().phase) });
    if (value?.type === 'papilot:installer-activate-error') {
      updates.failInstallerActivation(typeof value.error === 'string' ? value.error : 'Could not start the desktop installer.');
      return;
    }
    if (typeof value?.requestId === 'string') {
      const pending = pendingStages.get(value.requestId);
      if (!pending) return;
      if (value.type === 'papilot:installer-progress' && typeof value.downloaded === 'number' && typeof value.total === 'number') {
        pending.onProgress(value.downloaded, value.total);
      } else if (value.type === 'papilot:installer-staged') {
        pending.resolve({});
      } else if (value.type === 'papilot:installer-opened' && typeof value.filename === 'string') {
        pending.resolve({ opened: value.filename });
      } else if (value.type === 'papilot:installer-error') {
        pending.reject(value.canceled ? new UpdateCanceledError() : new Error(typeof value.error === 'string' ? value.error : 'The desktop installer could not be verified.'));
      }
    }
  });
  process.send({ type: 'papilot:ready', url: localUrl });
}
