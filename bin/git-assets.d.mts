export interface GitDistributionAsset {
  name: string;
  sha256: string;
}

export interface GitDistributionManifest {
  repository: string;
  version: string;
  mirrors?: string[];
  assets: Record<string, GitDistributionAsset>;
}

export interface ResolvedGitAsset {
  key: string;
  version: string;
  repository: string;
  name: string;
  sha256: string;
}

export type GitProbe = (file: string, args: string[], env: NodeJS.ProcessEnv, timeout?: number) => Promise<boolean>;

export const GIT_DISTRIBUTION: GitDistributionManifest;
export const MANAGED_GIT_VERSION: string;
export const DEFAULT_GIT_MAX_BYTES: number;
export const DEFAULT_GIT_TIMEOUT_MS: number;
export const DEFAULT_GIT_CONNECT_TIMEOUT_MS: number;
export const DEFAULT_GIT_STALL_TIMEOUT_MS: number;
export const MAX_GIT_REDIRECTS: number;

export function sha256Hex(bytes: Buffer | Uint8Array): string;
export function verifyGitArchive(bytes: Buffer | Uint8Array, expected: string): void;
export function gitAssetFor(platform?: NodeJS.Platform, arch?: string, manifest?: GitDistributionManifest): ResolvedGitAsset | null;
export function gitDownloadUrls(asset: ResolvedGitAsset | null, env?: NodeJS.ProcessEnv, manifest?: GitDistributionManifest): string[];
export function managedGitRoot(dataDir: string): string;
export function managedGitDir(dataDir: string, version?: string): string;
export function managedGitBinary(directory: string, platform?: NodeJS.Platform): string;
export function probeGitExecutable(file: string, args: string[], env: NodeJS.ProcessEnv, timeout?: number): Promise<boolean>;
export function readGitVersion(file: string, env: NodeJS.ProcessEnv, timeout?: number): Promise<string | null>;
export function originalSystemEnv(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform): NodeJS.ProcessEnv;
export function managedGitEnvironment(env: NodeJS.ProcessEnv, directory: string, platform?: NodeJS.Platform, arch?: string): NodeJS.ProcessEnv;
export function applyManagedGitEnvironment(targetEnv: NodeJS.ProcessEnv, directory: string, platform?: NodeJS.Platform, arch?: string): NodeJS.ProcessEnv;
export function restoreSystemGitEnvironment(targetEnv: NodeJS.ProcessEnv, platform?: NodeJS.Platform): boolean;
export function detectSystemGit(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, options?: { probe?: GitProbe; dataDir?: string; skipDir?: string }): Promise<{ available: boolean; path: string | null; version: string | null }>;
export function hasWorkingSystemGit(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, options?: { probe?: GitProbe; dataDir?: string; skipDir?: string }): Promise<boolean>;
export function readGitPreference(dataDir: string): 'auto' | 'managed';
export function writeGitPreference(dataDir: string, source: 'auto' | 'managed'): void;
export function removeManagedGit(dataDir: string, options?: {
  rename?: (oldPath: string, newPath: string) => void;
  rm?: (targetPath: string, options?: { recursive?: boolean; force?: boolean; maxRetries?: number }) => void;
}): void;
export function installedManagedGitDir(dataDir: string, platform?: NodeJS.Platform, version?: string): string | null;
export function withManagedGit(env: NodeJS.ProcessEnv, dataDir: string, options?: {
  platform?: NodeJS.Platform;
  arch?: string;
  probe?: GitProbe;
  version?: string;
  directory?: string | null;
  preference?: 'auto' | 'managed';
}): Promise<{ env: NodeJS.ProcessEnv; source: 'system' | 'managed' | 'none'; directory: string | null; version: string | null }>;

export interface GitDownloadOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  manifest?: GitDistributionManifest;
  env?: NodeJS.ProcessEnv;
  cacheDir?: string;
  urls?: string[];
  fetcher?: typeof fetch;
  timeoutMs?: number;
  connectTimeoutMs?: number;
  stallTimeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
  onProgress?: (downloaded: number, total: number) => void;
}

export function downloadGitArchive(options?: GitDownloadOptions): Promise<{
  asset: ResolvedGitAsset;
  bytes: Buffer;
  fromCache: boolean;
  sourceUrl: string | null;
}>;

export interface GitInstallOptions extends GitDownloadOptions {
  dataDir: string;
  dirMode?: number;
  extractTimeoutMs?: number;
  probe?: GitProbe;
  verify?: boolean;
  onPhase?: (phase: 'downloading' | 'extracting' | 'verifying') => void;
}

export function installManagedGit(options: GitInstallOptions): Promise<{
  directory: string;
  executable: string;
  version: string;
  sourceUrl: string | null;
  fromCache: boolean;
}>;
