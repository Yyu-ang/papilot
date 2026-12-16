import { execFile } from 'node:child_process';
import https from 'node:https';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { resolveHttpsProxyForUrl } from '../../bin/cloudflared-assets.mjs';
import {
  MANAGED_GIT_VERSION,
  applyManagedGitEnvironment,
  detectSystemGit,
  gitAssetFor,
  hasWorkingSystemGit,
  installManagedGit,
  installedManagedGitDir,
  managedGitBinary,
  managedGitEnvironment,
  probeGitExecutable,
  removeManagedGit,
  restoreSystemGitEnvironment,
  withManagedGit,
  writeGitPreference,
  type GitProbe,
} from '../../bin/git-assets.mjs';
import { clearSystemRequirementsCache } from './system-requirements.ts';
import type { GitInstallProgress, GitInstallStatus, SystemRequirements } from '../shared.ts';

export interface ManagedGitInstallResult {
  ok: true;
  source: 'system' | 'managed';
  version?: string;
  directory?: string;
  fromCache?: boolean;
}

interface MacProxyConfig {
  proxy: string;
  exceptions: string[];
}

let cachedMacProxy: { value: MacProxyConfig; at: number } | null = null;

function isBypassedByMacExceptions(hostname: string, exceptions: string[]): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  for (const raw of exceptions) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    if (entry.startsWith('*.')) {
      const suffix = entry.slice(1);
      if (host.endsWith(suffix) || host === entry.slice(2)) return true;
      continue;
    }
    if (entry.startsWith('.')) {
      if (host.endsWith(entry) || host === entry.slice(1)) return true;
      continue;
    }
    if (entry.endsWith('/16') && entry.startsWith('169.254')) {
      if (host.startsWith('169.254.')) return true;
      continue;
    }
    if (host === entry) return true;
  }
  return false;
}

function parseMacProxyOutput(output: string): MacProxyConfig {
  const enabled = /\bHTTPSEnable\s*:\s*1\b/.test(output);
  const proxyHost = /\bHTTPSProxy\s*:\s*(\S+)/.exec(output)?.[1];
  const proxyPort = /\bHTTPSPort\s*:\s*(\d+)/.exec(output)?.[1];
  const bracketedHost = proxyHost && proxyHost.includes(':') && !proxyHost.startsWith('[') ? `[${proxyHost}]` : proxyHost;
  const proxy = enabled && bracketedHost && proxyPort ? `http://${bracketedHost}:${proxyPort}` : '';
  const exceptions: string[] = [];
  const listMatch = /ExceptionsList\s*:\s*<array>\s*\{([\s\S]*?)\}/m.exec(output);
  if (listMatch) {
    for (const line of listMatch[1].split('\n')) {
      const item = /^\s*\d+\s*:\s*(.+?)\s*$/.exec(line)?.[1];
      if (item) exceptions.push(item);
    }
  }
  return { proxy, exceptions };
}

function isBypassedByEnvNoProxy(targetUrl: string, env: NodeJS.ProcessEnv): boolean {
  if (!env.NO_PROXY && !env.no_proxy) return false;
  return resolveHttpsProxyForUrl(targetUrl, {
    NO_PROXY: env.NO_PROXY,
    no_proxy: env.no_proxy,
    HTTPS_PROXY: 'http://127.0.0.1:1',
  }) === '';
}

async function detectMacSystemHttpsProxy(targetUrl: string, env: NodeJS.ProcessEnv): Promise<string> {
  if (process.platform !== 'darwin') return '';
  let parsed: URL;
  try { parsed = new URL(targetUrl); } catch { return ''; }
  if (parsed.protocol !== 'https:') return '';
  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') return '';
  if (isBypassedByEnvNoProxy(targetUrl, env)) return '';
  const now = Date.now();
  let config = cachedMacProxy && now - cachedMacProxy.at < 30_000 ? cachedMacProxy.value : null;
  if (!config) {
    const output = await new Promise<string>(resolve => {
      execFile('/usr/sbin/scutil', ['--proxy'], { timeout: 2000, maxBuffer: 64 * 1024 }, (err, stdout) => resolve(err ? '' : stdout));
    });
    config = parseMacProxyOutput(output);
    cachedMacProxy = { value: config, at: now };
  }
  if (!config.proxy || isBypassedByMacExceptions(parsed.hostname, config.exceptions)) return '';
  return config.proxy;
}

// Node's global fetch does not automatically honor HTTPS_PROXY without opting
// in globally, so proxy HTTPS requests through HttpsProxyAgent while delegating
// direct requests to globalThis.fetch. On macOS, also fall back to the OS
// system HTTPS proxy when no proxy environment variable is configured.
export function createProxyAwareFetcher(env: NodeJS.ProcessEnv = process.env, baseFetch: typeof fetch = globalThis.fetch): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const proxy = resolveHttpsProxyForUrl(url, env) || await detectMacSystemHttpsProxy(url, env);
    if (!proxy) return baseFetch(input, init);
    return new Promise<Response>((resolve, reject) => {
      const target = new URL(url);
      const signal = init?.signal;
      if (signal?.aborted) return reject(signal.reason ?? new DOMException('Request aborted', 'AbortError'));
      const headers: Record<string, string> = {};
      if (init?.headers) {
        new Headers(init.headers).forEach((value, key) => { headers[key] = value; });
      }
      const agent = new HttpsProxyAgent(proxy, signal ? { signal } : undefined);
      let settled = false;
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
        agent.destroy();
      };
      const req = https.request({
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || undefined,
        path: `${target.pathname}${target.search}`,
        method: init?.method || 'GET',
        headers,
        agent,
      }, res => {
        const status = res.statusCode ?? 0;
        const responseHeaders = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (Array.isArray(value)) for (const item of value) responseHeaders.append(key, item);
          else if (typeof value === 'string') responseHeaders.set(key, value);
        }
        const nullBody = status < 200 || status === 204 || status === 205 || status === 304;
        if (nullBody) {
          res.resume();
          res.once('end', cleanup);
          res.once('close', cleanup);
          settled = true;
          resolve(new Response(null, { status, headers: responseHeaders }));
          return;
        }
        let streamDone = false;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            res.on('data', (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)));
            res.on('end', () => {
              if (streamDone) return;
              streamDone = true;
              cleanup();
              controller.close();
            });
            res.on('error', err => {
              if (streamDone) return;
              streamDone = true;
              cleanup();
              controller.error(err);
            });
            res.on('aborted', () => {
              if (streamDone) return;
              streamDone = true;
              cleanup();
              controller.error(new Error('Connection aborted before response completed.'));
            });
            res.on('close', () => {
              if (streamDone) return;
              streamDone = true;
              cleanup();
              if (!res.complete) controller.error(new Error('Connection closed before response completed.'));
              else controller.close();
            });
          },
          cancel() {
            streamDone = true;
            res.destroy();
            cleanup();
          },
        });
        settled = true;
        resolve(new Response(stream, { status, headers: responseHeaders }));
      });
      const onAbort = () => {
        const reason = signal?.reason instanceof Error ? signal.reason : new DOMException('Request aborted', 'AbortError');
        req.destroy(reason);
        cleanup();
        if (!settled) {
          settled = true;
          reject(reason);
        }
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      req.once('error', err => {
        cleanup();
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
      req.end();
    });
  }) as typeof fetch;
}

export async function ensureManagedGitOnStartup(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: { platform?: NodeJS.Platform; arch?: string; probe?: GitProbe },
) {
  const result = await withManagedGit(env, dataDir, options);
  if (result.source === 'managed' && result.directory) {
    applyManagedGitEnvironment(env, result.directory, options?.platform, options?.arch);
  } else if (env.PAPILOT_MANAGED_GIT_DIR) {
    restoreSystemGitEnvironment(env, options?.platform);
  }
  return result;
}

export class ManagedGitInstaller {
  private active: Promise<ManagedGitInstallResult> | null = null;
  private activeController: AbortController | null = null;
  private activeForce = false;
  private progressState: GitInstallProgress | null = null;
  private mutationQueue: Promise<void> = Promise.resolve();

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.mutationQueue.then(fn, fn);
    this.mutationQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  constructor(
    private readonly dataDir: string,
    private readonly options: {
      env?: NodeJS.ProcessEnv;
      platform?: NodeJS.Platform;
      arch?: string;
      fetcher?: typeof fetch;
      probe?: GitProbe;
      onActivated?: () => void;
    } = {},
  ) {}

  get supported() {
    return Boolean(gitAssetFor(this.options.platform ?? process.platform, this.options.arch ?? process.arch));
  }

  get installing() {
    return this.active !== null;
  }

  get progress(): GitInstallProgress | null {
    return this.progressState ? { ...this.progressState } : null;
  }

  status(): GitInstallStatus {
    return {
      supported: this.supported,
      installing: this.installing,
      version: MANAGED_GIT_VERSION,
      progress: this.progress,
    };
  }

  async inspect(): Promise<NonNullable<SystemRequirements['gitInstall']>> {
    const env = this.options.env ?? process.env;
    const platform = this.options.platform ?? process.platform;
    const probe = this.options.probe;
    const system = await detectSystemGit(env, platform, { dataDir: this.dataDir, ...(probe ? { probe } : {}) });
    const managedDir = installedManagedGitDir(this.dataDir, platform, MANAGED_GIT_VERSION);
    const managedActive = Boolean(env.PAPILOT_MANAGED_GIT_DIR && managedDir);
    const activeSource = managedActive ? 'managed' as const : system.available ? 'system' as const : undefined;
    const activePath = managedActive
      ? managedGitBinary(managedDir!, platform)
      : system.available ? (system.path ?? undefined) : undefined;
    const activeVersion = managedActive
      ? MANAGED_GIT_VERSION.replace(/^v/, '')
      : system.available ? (system.version ?? undefined) : undefined;
    return {
      supported: this.supported,
      installing: this.installing,
      version: MANAGED_GIT_VERSION,
      ...(activeSource ? { source: activeSource } : {}),
      ...(activeVersion ? { activeVersion } : {}),
      ...(activePath ? { activePath } : {}),
      systemAvailable: system.available,
      ...(system.version ? { systemVersion: system.version } : {}),
      ...(system.path ? { systemPath: system.path } : {}),
      managedInstalled: Boolean(managedDir),
      progress: this.progress,
    };
  }

  switchSource(source: 'system' | 'managed'): Promise<ManagedGitInstallResult> {
    if (this.active) return Promise.reject(new Error('Wait for the current Git download to finish.'));
    return this.runSerialized(async () => {
      if (this.active) throw new Error('Wait for the current Git download to finish.');
      const env = this.options.env ?? process.env;
      const platform = this.options.platform ?? process.platform;
      const arch = this.options.arch ?? process.arch;
      const probe = this.options.probe;
      if (source === 'system') {
        const system = await detectSystemGit(env, platform, { dataDir: this.dataDir, ...(probe ? { probe } : {}) });
        if (!system.available) {
          throw new Error('No system Git installation was found on this computer.');
        }
        writeGitPreference(this.dataDir, 'auto');
        restoreSystemGitEnvironment(env, platform);
        clearSystemRequirementsCache();
        this.options.onActivated?.();
        return { ok: true, source: 'system', ...(system.version ? { version: system.version } : {}) };
      }
      const existing = installedManagedGitDir(this.dataDir, platform, MANAGED_GIT_VERSION);
      if (!existing) {
        throw new Error('Lightweight Git is not installed.');
      }
      const check = this.options.probe ?? probeGitExecutable;
      const candidateEnv = managedGitEnvironment(env, existing, platform, arch);
      if (!await check(managedGitBinary(existing, platform), ['--version'], candidateEnv)) {
        throw new Error('Lightweight Git is not installed.');
      }
      writeGitPreference(this.dataDir, 'managed');
      applyManagedGitEnvironment(env, existing, platform, arch);
      clearSystemRequirementsCache();
      this.options.onActivated?.();
      return { ok: true, source: 'managed', version: MANAGED_GIT_VERSION, directory: existing };
    });
  }

  remove(): Promise<{ ok: true; source: 'system' | 'none' }> {
    if (this.active) return Promise.reject(new Error('Wait for the current Git download to finish.'));
    return this.runSerialized(async () => {
      if (this.active) throw new Error('Wait for the current Git download to finish.');
      const env = this.options.env ?? process.env;
      const platform = this.options.platform ?? process.platform;
      const probe = this.options.probe;
      removeManagedGit(this.dataDir);
      restoreSystemGitEnvironment(env, platform);
      clearSystemRequirementsCache();
      this.options.onActivated?.();
      const system = await detectSystemGit(env, platform, { dataDir: this.dataDir, ...(probe ? { probe } : {}) });
      return { ok: true, source: system.available ? 'system' : 'none' };
    });
  }

  cancel(): boolean {
    if (!this.activeController) return false;
    this.activeController.abort();
    return true;
  }

  install(options?: { force?: boolean }): Promise<ManagedGitInstallResult> {
    if (this.active) {
      if (options?.force) this.activeForce = true;
      return this.active;
    }
    const controller = new AbortController();
    this.activeController = controller;
    this.activeForce = Boolean(options?.force);
    this.progressState = { phase: 'downloading', downloaded: 0, total: 0 };
    this.active = this.runSerialized(() => this.run(controller.signal)).finally(() => {
      this.active = null;
      this.activeController = null;
      this.activeForce = false;
      this.progressState = null;
    });
    return this.active;
  }

  private async run(signal?: AbortSignal): Promise<ManagedGitInstallResult> {
    const env = this.options.env ?? process.env;
    const platform = this.options.platform ?? process.platform;
    const arch = this.options.arch ?? process.arch;
    const probe = this.options.probe ?? probeGitExecutable;
    if (signal?.aborted) throw Object.assign(new Error('Git download was canceled.'), { code: 'GIT_DOWNLOAD_CANCELED' });
    if (!this.activeForce) {
      const hasSystem = await hasWorkingSystemGit(env, platform, { probe, dataDir: this.dataDir });
      if (signal?.aborted) throw Object.assign(new Error('Git download was canceled.'), { code: 'GIT_DOWNLOAD_CANCELED' });
      if (hasSystem && !this.activeForce) {
        return { ok: true, source: 'system' };
      }
    }
    const existing = installedManagedGitDir(this.dataDir, platform, MANAGED_GIT_VERSION);
    if (existing) {
      const candidateEnv = managedGitEnvironment(env, existing, platform, arch);
      if (await probe(managedGitBinary(existing, platform), ['--version'], candidateEnv)) {
        if (signal?.aborted) throw Object.assign(new Error('Git download was canceled.'), { code: 'GIT_DOWNLOAD_CANCELED' });
        if (this.activeForce) writeGitPreference(this.dataDir, 'managed');
        applyManagedGitEnvironment(env, existing, platform, arch);
        clearSystemRequirementsCache();
        this.options.onActivated?.();
        return { ok: true, source: 'managed', version: MANAGED_GIT_VERSION, directory: existing, fromCache: true };
      }
    }
    const fetcher = this.options.fetcher ?? createProxyAwareFetcher(env);
    const installed = await installManagedGit({
      dataDir: this.dataDir,
      platform,
      arch,
      env,
      fetcher,
      probe,
      signal,
      onPhase: phase => {
        const previous = this.progressState;
        this.progressState = {
          phase,
          downloaded: phase === 'downloading' ? 0 : (previous?.downloaded ?? 0),
          total: phase === 'downloading' ? 0 : (previous?.total ?? 0),
        };
      },
      onProgress: (downloaded, total) => {
        this.progressState = { phase: 'downloading', downloaded, total };
      },
    });
    if (signal?.aborted) throw Object.assign(new Error('Git download was canceled.'), { code: 'GIT_DOWNLOAD_CANCELED' });
    if (this.activeForce) writeGitPreference(this.dataDir, 'managed');
    applyManagedGitEnvironment(env, installed.directory, platform, arch);
    clearSystemRequirementsCache();
    this.options.onActivated?.();
    return {
      ok: true,
      source: 'managed',
      version: installed.version,
      directory: installed.directory,
      fromCache: installed.fromCache,
    };
  }
}
