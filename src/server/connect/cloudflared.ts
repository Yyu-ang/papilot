import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { findExecutables, killTree, spawnCommand } from '../../../bin/agent-paths.mjs';
import {
  CLOUDFLARED_RELEASE_ASSETS,
  CLOUDFLARED_VERSION,
  cloudflaredBinaryName,
  installCloudflaredToPath,
} from '../../../bin/cloudflared-assets.mjs';
import type { ConnectTunnelInfo } from '../../shared.ts';
import type { RelayManagedEndpointRuntimeConfig } from './store.ts';

export { CLOUDFLARED_VERSION };

export type CloudflaredBinaryStatus = Exclude<ConnectTunnelInfo['cloudflared'], { available: null }>;
export type TunnelRuntimeStatus = ConnectTunnelInfo;

export interface TunnelSupervisor {
  applyConfig(config: RelayManagedEndpointRuntimeConfig | null): Promise<TunnelRuntimeStatus>;
  status(): TunnelRuntimeStatus;
  checkBinary?(): Promise<CloudflaredBinaryStatus | undefined>;
  installBinary(): Promise<CloudflaredBinaryStatus>;
  close(): Promise<void>;
}

const VERSION_PATTERN = /\b(\d{4}\.\d{1,2}\.\d+)\b/;
const PROTOCOL_PATTERN = /\bprotocol=(quic|http2)\b/i;
const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const PROBE_MAX_OUTPUT_BYTES = 64 * 1024;

// Runs in its own detached process group separate from the target so it stays alive
// across graceful shutdown, wrapper exit, and blocked backend event loops. Spawned
// before the target. It reads the target PGID on line 1, then kills the entire
// group when the backend's end of the pipe closes.
const POSIX_WATCHDOG_SCRIPT = [
  'trap \'\' TERM INT',
  'target_pid=',
  'IFS= read -r target_pid <&0',
  '[ -n "$target_pid" ] || exit 0',
  'while IFS= read -r _ <&0; do :; done',
  'kill -KILL "-$target_pid" 2>/dev/null',
].join('\n');

function spawnCloudflared(executable: string, args: string[], env: NodeJS.ProcessEnv, watchdog?: ChildProcess | null) {
  if (!watchdog) return spawnCommand(executable, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

  // The backend can be killed before spawn returns. Let the detached group
  // leader register itself through fd 3, then close its copy of the pipe so
  // only the backend keeps the watchdog alive. exec preserves the group ID.
  return spawn('/bin/sh', [
    '-c', 'echo "$$" >&3 || exit 1; exec 3>&-; exec "$@"',
    'papilot-cloudflared-start', path.resolve(executable), ...args,
  ], { env, detached: true, stdio: ['ignore', 'pipe', 'pipe', watchdog.stdin!] });
}

type BinaryCheck = { usable: true; version: string | null } | { usable: false; reason: string };

async function inspectBinary(
  executablePath: string,
  env: NodeJS.ProcessEnv,
  probeTimeoutMs: number,
  posixShell: string,
  signal?: AbortSignal,
): Promise<BinaryCheck> {
  if (signal?.aborted) return { usable: false, reason: 'Probe canceled' };
  let stat: fs.Stats;
  try {
    stat = fs.statSync(executablePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return { usable: false, reason: code === 'ENOENT' ? 'does not exist' : (error instanceof Error ? error.message : String(error)) };
  }
  if (!stat.isFile()) {
    return { usable: false, reason: 'is not a regular file' };
  }
  if (process.platform !== 'win32') {
    try {
      fs.accessSync(executablePath, fs.constants.X_OK);
    } catch {
      return { usable: false, reason: 'is not executable' };
    }
  }

  // Watch the detached probe group directly. The backend remains free to serve
  // requests while --version runs, and an abrupt exit still closes the watchdog pipe.
  return new Promise(resolve => {
    const posix = process.platform !== 'win32';
    let watchdog: ChildProcess | undefined;
    let probe: ChildProcess | undefined;
    let settled = false;
    const chunks: Buffer[] = [];
    let size = 0;
    const finish = (result: BinaryCheck) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      if (probe?.pid) {
        if (posix) signalPosixProcessGroup(probe.pid, 'SIGKILL');
        else if (probe.exitCode === null && probe.signalCode === null) killTree(probe.pid, 'SIGKILL');
      }
      if (watchdog?.pid && watchdog.exitCode === null && watchdog.signalCode === null) {
        try { watchdog.kill('SIGKILL'); } catch { /* Already gone. */ }
      }
      watchdog?.stdin?.destroy();
      resolve(result);
    };
    const fail = (reason: string) => finish({ usable: false, reason });
    const cancel = () => fail('Probe canceled');
    const timer = setTimeout(() => fail('Version check timed out'), probeTimeoutMs);
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      if (posix) {
        watchdog = spawn(posixShell, ['-c', POSIX_WATCHDOG_SCRIPT, 'papilot-cloudflared-probe-watchdog'], {
          env: { PATH: '' }, detached: true, stdio: ['pipe', 'ignore', 'ignore'],
        });
        watchdog.on('error', error => fail(`Failed to start probe watchdog: ${error.message}`));
        watchdog.on('exit', () => fail('Probe watchdog exited unexpectedly'));
        watchdog.stdin?.on('error', error => fail(error.message));
        if (!watchdog.pid || !watchdog.stdin) return fail('Failed to start probe watchdog');
      }
      probe = spawnCloudflared(executablePath, ['--version'], env, watchdog);
      probe.on('error', error => fail(error.message));
      const pid = probe.pid;
      if (pid && watchdog) {
        // A wrapper may exit while a descendant still holds the output pipes.
        probe.on('exit', () => signalPosixProcessGroup(pid, 'SIGKILL'));
      }
      const collect = (chunk: Buffer) => {
        if (settled) return;
        size += chunk.length;
        if (size > PROBE_MAX_OUTPUT_BYTES) return fail('maxBuffer length exceeded');
        chunks.push(chunk);
      };
      probe.stdout?.on('data', collect);
      probe.stderr?.on('data', collect);
      probe.on('close', (code, signal) => {
        if (code !== 0) return fail(`exited with status ${code ?? signal ?? 'unknown'}`);
        finish({ usable: true, version: VERSION_PATTERN.exec(Buffer.concat(chunks).toString('utf8'))?.[1] ?? null });
      });
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  });
}

function canonicalBinaryKey(filePath: string): string {
  let resolved = path.resolve(filePath);
  try {
    resolved = fs.realpathSync(filePath);
  } catch {
    // Keep resolved path when realpath fails.
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export async function resolveCloudflaredBinary(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: { probeTimeoutMs?: number; posixShell?: string; signal?: AbortSignal },
): Promise<CloudflaredBinaryStatus> {
  const probeTimeoutMs = Math.max(50, options?.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);
  const posixShell = options?.posixShell || '/bin/sh';
  const canceled = { available: false, supported: false, reason: 'Probe canceled' } as const;
  const inspect = (file: string) => inspectBinary(file, env, probeTimeoutMs, posixShell, options?.signal);
  const override = env.PAPILOT_CLOUDFLARED_PATH?.trim();
  if (override) {
    const check = await inspect(override);
    if (check.usable) {
      return { available: true, executablePath: override, source: 'override', version: check.version };
    }
    return {
      available: false,
      supported: false,
      reason: check.reason === 'does not exist'
        ? `PAPILOT_CLOUDFLARED_PATH does not exist: ${override}`
        : `PAPILOT_CLOUDFLARED_PATH is not usable (${check.reason}): ${override}`,
    };
  }
  const rejected = new Set<string>();
  const managedPath = path.join(dataDir, 'connect', 'bin', cloudflaredBinaryName());
  const managedCheck = await inspect(managedPath);
  if (options?.signal?.aborted) return canceled;
  if (managedCheck.usable) {
    return { available: true, executablePath: managedPath, source: 'managed', version: managedCheck.version };
  }
  rejected.add(canonicalBinaryKey(managedPath));

  const bundled = env.PAPILOT_BUNDLED_CLOUDFLARED_PATH?.trim();
  if (bundled) {
    const bundledCheck = await inspect(bundled);
    if (options?.signal?.aborted) return canceled;
    if (bundledCheck.usable) {
      return { available: true, executablePath: bundled, source: 'bundled', version: bundledCheck.version };
    }
    rejected.add(canonicalBinaryKey(bundled));
  }

  for (const candidate of findExecutables('cloudflared', env)) {
    const key = canonicalBinaryKey(candidate);
    if (rejected.has(key)) continue;
    const pathCheck = await inspect(candidate);
    if (options?.signal?.aborted) return canceled;
    if (pathCheck.usable) {
      return { available: true, executablePath: candidate, source: 'path', version: pathCheck.version };
    }
    rejected.add(key);
  }
  const key = `${process.platform}-${process.arch}`;
  const supported = Boolean(CLOUDFLARED_RELEASE_ASSETS[key]);
  return {
    available: false,
    supported,
    reason: supported ? 'cloudflared is not installed yet.' : `cloudflared is not available for ${key}.`,
  };
}

export async function installCloudflaredBinary(
  dataDir: string,
  fetcher: typeof fetch = fetch,
  env: NodeJS.ProcessEnv = process.env,
  options?: { timeoutMs?: number; maxBytes?: number; signal?: AbortSignal },
): Promise<CloudflaredBinaryStatus> {
  const targetPath = path.join(dataDir, 'connect', 'bin', cloudflaredBinaryName());
  try {
    await installCloudflaredToPath({
      targetPath,
      dirMode: 0o700,
      fetcher,
      env,
      timeoutMs: options?.timeoutMs,
      maxBytes: options?.maxBytes,
    });
  } catch (error) {
    const code = (error as { code?: string; status?: number } | null)?.code;
    if (code === 'CLOUDFLARED_CHECKSUM_MISMATCH') {
      throw new Error('Downloaded cloudflared checksum did not match the pinned release.');
    }
    if (code === 'CLOUDFLARED_ARCHIVE_MISSING_BINARY') {
      throw new Error('Extracted cloudflared archive did not contain the binary.');
    }
    if (code === 'CLOUDFLARED_DOWNLOAD_TIMEOUT') {
      throw new Error('Downloading cloudflared timed out. Check your connection or proxy settings and try again.');
    }
    if (code === 'CLOUDFLARED_INVALID_REDIRECT' || code === 'CLOUDFLARED_INSECURE_REDIRECT' || code === 'CLOUDFLARED_TOO_MANY_REDIRECTS') {
      throw new Error('Could not download cloudflared: invalid download redirect.');
    }
    if (code === 'CLOUDFLARED_TOO_LARGE') {
      throw new Error('Downloaded cloudflared binary exceeded the maximum allowed size.');
    }
    throw error;
  }
  return resolveCloudflaredBinary(dataDir, env, { signal: options?.signal });
}

function isRejectedTunnelOutput(line: string): boolean {
  return (
    /\bRegister tunnel error from server side\b/i.test(line) &&
    /error="(?:Unauthorized:[^"]*|Failed to get tunnel|Tunnel not found|Record for tunnel not found|Invalid tunnel secret)"/i.test(line)
  );
}

function isQuicRegistrationFailure(line: string): boolean {
  return (
    (line.includes('initial tunnel connection failed') &&
      /context deadline exceeded|rpc: connection closed/i.test(line)) ||
    /\btimeout: (?:no recent network activity|handshake did not complete in time)\b/i.test(line) ||
    /\bFailed to dial a quic connection\b/i.test(line)
  );
}

const QUIC_STARTUP_FALLBACK_MS = 12_000;
const DEFAULT_STOP_GRACE_MS = 4_000;

function isProcessGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function signalPosixProcessGroup(pgid: number, signal: NodeJS.Signals): void {
  if (!Number.isInteger(pgid) || pgid <= 0 || pgid === process.pid) return;
  try {
    process.kill(-pgid, signal);
  } catch {
    // Process group already gone.
  }
}

export class CloudflaredSupervisor implements TunnelSupervisor {
  private child: ChildProcess | null = null;
  private watchdog: ChildProcess | null = null;
  private readonly stoppedWatchdogs = new WeakSet<ChildProcess>();
  private config: RelayManagedEndpointRuntimeConfig | null = null;
  private configKey = '';
  private state: TunnelRuntimeStatus['state'] = 'disabled';
  private protocol: string | null = null;
  private readyConnections = 0;
  private lastError: string | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private quicFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private restartDelayMs = 1500;
  private quicFailures = 0;
  private useHttp2Fallback = false;
  private rejectedRegistrations = 0;
  private readonly shutdown = new AbortController();
  private get closed() { return this.shutdown.signal.aborted; }
  private onRecoveryNeeded?: (config: RelayManagedEndpointRuntimeConfig) => void;
  private readonly env?: Record<string, string | undefined>;
  private readonly stopGraceMs: number;
  private readonly posixShell: string;
  private cachedBinary: { value: CloudflaredBinaryStatus; at: number } | null = null;
  private binaryProbe?: Promise<CloudflaredBinaryStatus | undefined>;
  private configRevision = 0;
  private lifecycleQueue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly dataDir: string,
    options?: {
      env?: Record<string, string | undefined>;
      onRecoveryNeeded?: (config: RelayManagedEndpointRuntimeConfig) => void;
      stopGraceMs?: number;
      posixShell?: string;
    },
  ) {
    this.env = options?.env;
    this.onRecoveryNeeded = options?.onRecoveryNeeded;
    this.stopGraceMs = Math.max(50, options?.stopGraceMs ?? DEFAULT_STOP_GRACE_MS);
    this.posixShell = options?.posixShell || '/bin/sh';
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.lifecycleQueue.then(work, work);
    this.lifecycleQueue = next.catch(() => undefined);
    return next;
  }

  async checkBinary(forceRefresh = false): Promise<CloudflaredBinaryStatus | undefined> {
    if (this.closed) return;
    if (this.binaryProbe) return this.binaryProbe;
    const previous = this.cachedBinary;
    if (!forceRefresh && previous && Date.now() - previous.at < 30_000) return previous.value;
    this.binaryProbe = resolveCloudflaredBinary(this.dataDir, this.env, {
      posixShell: this.posixShell, signal: this.shutdown.signal,
    }).then(value => {
      // An install may have supplied a newer result while this probe was running.
      if (!this.closed && this.cachedBinary === previous) this.cachedBinary = { value, at: Date.now() };
      return this.cachedBinary?.value;
    }).finally(() => { this.binaryProbe = undefined; });
    return this.binaryProbe;
  }

  private clearRestartTimer(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.quicFallbackTimer) {
      clearTimeout(this.quicFallbackTimer);
      this.quicFallbackTimer = null;
    }
  }

  private switchToHttp2Now(): void {
    if (this.closed || !this.config || this.useHttp2Fallback || process.env.TUNNEL_TRANSPORT_PROTOCOL) return;
    this.useHttp2Fallback = true;
    this.quicFailures = 0;
    const revision = this.configRevision;
    void this.enqueue(async () => {
      if (this.closed || revision !== this.configRevision) return;
      await this.stopChild();
      await this.spawnConnector(revision);
    });
  }

  private stopWatchdog(watchdog: ChildProcess | null): void {
    if (!watchdog) return;
    this.stoppedWatchdogs.add(watchdog);
    if (this.watchdog === watchdog) this.watchdog = null;
    try {
      if (watchdog.exitCode === null && watchdog.signalCode === null) {
        watchdog.kill('SIGKILL');
      }
    } catch { /* already exited */ }
    watchdog.stdin?.destroy();
  }

  private async stopChild(): Promise<void> {
    this.clearRestartTimer();
    const child = this.child;
    const watchdog = this.watchdog;
    this.child = null;
    this.watchdog = null;
    this.readyConnections = 0;
    this.protocol = null;
    if (!child) {
      this.stopWatchdog(watchdog);
      return;
    }
    const isChildExited = () => child.exitCode !== null || child.signalCode !== null;
    const rootPid = child.pid ?? 0;
    if (isChildExited() && (process.platform === 'win32' || !isProcessGroupAlive(rootPid))) {
      this.stopWatchdog(watchdog);
      return;
    }

    if (process.platform === 'win32') {
      await new Promise<void>(resolve => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        const killer = setTimeout(() => {
          try {
            if (rootPid) killTree(rootPid, 'SIGKILL');
            else child.kill('SIGKILL');
          } catch { /* ignore */ }
          done();
        }, this.stopGraceMs);
        killer.unref();
        child.once('exit', () => {
          clearTimeout(killer);
          done();
        });
        try {
          if (rootPid) killTree(rootPid, 'SIGTERM');
          else child.kill('SIGTERM');
        } catch {
          clearTimeout(killer);
          done();
        }
      });
      return;
    }

    // On POSIX, the connector runs in its own detached process group while an independent
    // detached watchdog monitors the backend stdin pipe. Keep the watchdog alive until the
    // entire connector process group is gone so forced backend SIGKILL always cleans up.
    try {
      if (rootPid > 0) {
        signalPosixProcessGroup(rootPid, 'SIGTERM');
      } else if (!isChildExited()) {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
      }

      const deadline = Date.now() + this.stopGraceMs;
      while (Date.now() < deadline) {
        const groupAlive = rootPid > 0 && isProcessGroupAlive(rootPid);
        if (isChildExited() && !groupAlive) return;
        await new Promise(resolve => setTimeout(resolve, 25));
      }

      if (rootPid > 0 && (isProcessGroupAlive(rootPid) || !isChildExited())) {
        signalPosixProcessGroup(rootPid, 'SIGKILL');
        if (!isChildExited()) {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }
        const killDeadline = Date.now() + 1_000;
        while (Date.now() < killDeadline) {
          if (isChildExited() && !isProcessGroupAlive(rootPid)) return;
          await new Promise(resolve => setTimeout(resolve, 25));
        }
      } else if (!isChildExited()) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
    } finally {
      this.stopWatchdog(watchdog);
    }
  }

  async applyConfig(config: RelayManagedEndpointRuntimeConfig | null): Promise<TunnelRuntimeStatus> {
    const revision = ++this.configRevision;
    return this.enqueue(async () => {
      if (this.closed) return this.status();
      if (!config || config.providerKind !== 'cloudflare_tunnel') {
        this.config = null;
        this.configKey = '';
        this.state = 'disabled';
        this.lastError = null;
        await this.stopChild();
        return this.status();
      }
      if (revision !== this.configRevision) return this.status();
      const nextKey = JSON.stringify({
        providerKind: config.providerKind,
        connectorToken: config.connectorToken,
        tunnelId: config.tunnelId ?? null,
        tunnelName: config.tunnelName ?? null,
      });
      if (nextKey === this.configKey && this.child && this.child.exitCode === null) {
        return this.status();
      }
      this.config = config;
      this.configKey = nextKey;
      this.restartDelayMs = 1500;
      this.rejectedRegistrations = 0;
      await this.stopChild();
      await this.spawnConnector(revision);
      return this.status();
    });
  }

  private async spawnConnector(revision: number, installed?: CloudflaredBinaryStatus): Promise<void> {
    if (this.closed || !this.config || revision !== this.configRevision) return;
    this.clearRestartTimer();
    this.state = 'starting';
    this.lastError = null;
    const binary = installed ?? await this.checkBinary(true);
    // A queued unlink or replacement must not start an obsolete connector.
    if (this.closed || revision !== this.configRevision || !binary) return;
    if (!binary.available) {
      this.state = 'missing';
      this.lastError = binary.reason;
      return;
    }
    const config = this.config;
    const args = [
      'tunnel',
      '--no-autoupdate',
      '--loglevel', 'info',
      '--output', 'default',
      '--metrics', '127.0.0.1:0',
      ...(this.useHttp2Fallback && !process.env.TUNNEL_TRANSPORT_PROTOCOL ? ['--protocol', 'http2'] : []),
      'run',
    ];
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(process.env.TUNNEL_POST_QUANTUM?.trim() ? {} : { TUNNEL_POST_QUANTUM: 'true' }),
      TUNNEL_TOKEN: config.connectorToken,
    };
    this.readyConnections = 0;
    this.protocol = null;

    let watchdog: ChildProcess | null = null;
    let connectorPid = 0;
    let child: ChildProcess | null = null;
    if (process.platform !== 'win32') {
      try {
        watchdog = spawn(this.posixShell, ['-c', POSIX_WATCHDOG_SCRIPT, 'papilot-cloudflared-watchdog'], {
          env: { PATH: '' },
          detached: true,
          stdio: ['pipe', 'ignore', 'ignore'],
        });
        watchdog.stdin?.on('error', () => {});
        const spawnedWatchdog = watchdog;
        spawnedWatchdog.on('error', error => {
          if (this.stoppedWatchdogs.has(spawnedWatchdog)) return;
          this.stoppedWatchdogs.add(spawnedWatchdog);
          spawnedWatchdog.stdin?.destroy();
          const isCurrentWatchdog = this.watchdog === spawnedWatchdog;
          if (isCurrentWatchdog) this.watchdog = null;
          if (isCurrentWatchdog || (child && this.child === child)) {
            this.clearRestartTimer();
            this.child = null;
            this.readyConnections = 0;
            this.protocol = null;
            this.state = 'error';
            this.lastError = `Failed to start tunnel watchdog: ${error.message}`;
          }
          if (connectorPid > 0) signalPosixProcessGroup(connectorPid, 'SIGKILL');
        });
        spawnedWatchdog.on('exit', () => {
          if (this.stoppedWatchdogs.has(spawnedWatchdog)) return;
          this.stoppedWatchdogs.add(spawnedWatchdog);
          spawnedWatchdog.stdin?.destroy();
          if (this.watchdog === spawnedWatchdog) this.watchdog = null;
          // Never leave a detached connector running without its backend-death watchdog:
          // terminate the group so child.on('exit') restarts supervision with backoff.
          if (connectorPid > 0) signalPosixProcessGroup(connectorPid, 'SIGKILL');
        });
        watchdog.unref();
      } catch (error) {
        this.state = 'error';
        this.lastError = `Failed to start tunnel watchdog: ${error instanceof Error ? error.message : String(error)}`;
        return;
      }
      if (!watchdog.pid || !watchdog.stdin) {
        // spawn() will emit 'error' asynchronously (for example ENOENT); avoid launching
        // an unsupervised connector while waiting for the error handler.
        this.watchdog = watchdog;
        return;
      }
    }

    try {
      child = spawnCloudflared(binary.executablePath, args, env, watchdog);
    } catch (error) {
      this.stopWatchdog(watchdog);
      this.state = 'error';
      this.lastError = error instanceof Error ? error.message : String(error);
      return;
    }
    connectorPid = child.pid ?? 0;
    if (watchdog && !connectorPid) {
      this.stopWatchdog(watchdog);
      watchdog = null;
    }
    this.child = child;
    this.watchdog = watchdog;
    const startedAt = Date.now();
    if (!this.useHttp2Fallback && !process.env.TUNNEL_TRANSPORT_PROTOCOL) {
      this.quicFallbackTimer = setTimeout(() => {
        this.quicFallbackTimer = null;
        if (this.child === child && this.readyConnections === 0) {
          this.switchToHttp2Now();
        }
      }, QUIC_STARTUP_FALLBACK_MS);
      this.quicFallbackTimer.unref();
    }
    const createLineHandler = () => {
      let remainder = '';
      return (chunk: Buffer) => {
        if (this.child !== child) return;
        const text = remainder + chunk.toString('utf8');
        const lines = text.split(/\r?\n/);
        remainder = lines.pop() ?? '';
        for (const raw of lines) {
          const line = raw.trim();
          if (!line) continue;
          if (/\bRegistered tunnel connection\b/i.test(line)) {
            if (this.quicFallbackTimer) {
              clearTimeout(this.quicFallbackTimer);
              this.quicFallbackTimer = null;
            }
            this.readyConnections += 1;
            this.rejectedRegistrations = 0;
            this.quicFailures = 0;
            const proto = PROTOCOL_PATTERN.exec(line)?.[1]?.toLowerCase() ?? null;
            if (proto) this.protocol = proto;
            this.state = 'connected';
            this.lastError = null;
          } else if (/\bUnregistered tunnel connection\b/i.test(line)) {
            this.readyConnections = Math.max(0, this.readyConnections - 1);
            if (this.readyConnections === 0 && this.state === 'connected') this.state = 'starting';
          } else if (isRejectedTunnelOutput(line)) {
            this.rejectedRegistrations += 1;
            this.lastError = 'Cloudflare rejected the tunnel token; requesting recovery.';
            if (this.rejectedRegistrations >= 4 && this.config) {
              this.rejectedRegistrations = 0;
              this.onRecoveryNeeded?.(this.config);
            }
          } else if (isQuicRegistrationFailure(line)) {
            this.quicFailures += 1;
            if (this.quicFailures >= 2 && !this.useHttp2Fallback) {
              this.switchToHttp2Now();
            }
          }
        }
      };
    };
    child.stdout?.on('data', createLineHandler());
    child.stderr?.on('data', createLineHandler());
    child.on('error', error => {
      this.stopWatchdog(watchdog);
      if (this.child !== child) return;
      this.clearRestartTimer();
      this.child = null;
      this.state = 'error';
      this.lastError = error.message;
    });
    child.on('exit', (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      this.readyConnections = 0;
      if (process.platform !== 'win32' && child.pid) {
        signalPosixProcessGroup(child.pid, 'SIGKILL');
      }
      this.stopWatchdog(watchdog);
      if (this.closed || !this.config) return;
      const uptime = Date.now() - startedAt;
      if (uptime > 30_000) this.restartDelayMs = 1500;
      this.state = 'error';
      this.lastError = `cloudflared exited (${signal || (code ?? 'unknown')}). Reconnecting…`;
      const delay = this.restartDelayMs;
      this.restartDelayMs = Math.min(this.restartDelayMs * 2, 60_000);
      this.clearRestartTimer();
      const restartRevision = this.configRevision;
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        void this.enqueue(async () => {
          if (!this.child) await this.spawnConnector(restartRevision);
        });
      }, delay);
      this.restartTimer.unref();
    });
  }

  status(): TunnelRuntimeStatus {
    return {
      state: this.state,
      pid: this.child?.pid ?? null,
      protocol: this.protocol,
      readyConnections: this.readyConnections,
      tunnelId: this.config?.tunnelId ?? null,
      tunnelName: this.config?.tunnelName ?? null,
      error: this.lastError,
      cloudflared: this.cachedBinary?.value ?? { available: null },
    };
  }

  async installBinary(): Promise<CloudflaredBinaryStatus> {
    // A retry may come from an old workspace snapshot. Recheck an expired
    // "missing" result in case the helper has since been installed locally.
    const local = await this.checkBinary();
    if (this.closed || !local) throw new Error('The server is shutting down.');
    const installed = local.available ? local : await installCloudflaredBinary(this.dataDir, fetch, this.env, { signal: this.shutdown.signal });
    if (this.closed) return installed;
    this.cachedBinary = { value: installed, at: Date.now() };
    const revision = this.configRevision;
    await this.enqueue(async () => {
      if (installed.available && (!this.child || this.child.exitCode !== null)) {
        await this.spawnConnector(revision, installed);
      }
    });
    return installed;
  }

  async close(): Promise<void> {
    this.shutdown.abort();
    await Promise.all([this.binaryProbe, this.enqueue(() => this.stopChild())]);
  }
}
