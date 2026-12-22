export declare const CLOUDFLARED_VERSION: string;
export declare const DEFAULT_CLOUDFLARED_MAX_BYTES: number;
export declare const DEFAULT_CLOUDFLARED_TIMEOUT_MS: number;
export declare const MAX_CLOUDFLARED_REDIRECTS: number;

export interface CloudflaredReleaseAsset {
  url: string;
  sha256: string;
  archive: 'binary' | 'tgz';
}

export declare const CLOUDFLARED_RELEASE_ASSETS: Partial<Record<string, CloudflaredReleaseAsset>>;

export declare function cloudflaredBinaryName(platform?: NodeJS.Platform): string;
export declare function cloudflaredAssetFor(platform?: NodeJS.Platform, arch?: string): CloudflaredReleaseAsset | null;
export declare function resolveHttpsProxyForUrl(targetUrl: string, env?: NodeJS.ProcessEnv): string;

export declare function downloadHttpsAssetWithLimits(options: {
  initialUrl: string;
  env?: NodeJS.ProcessEnv;
  fetcher?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
  label?: string;
  codePrefix?: string;
}): Promise<Buffer>;

export declare function downloadCloudflaredAsset(options?: {
  platform?: NodeJS.Platform;
  arch?: string;
  cacheDir?: string;
  fetcher?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxBytes?: number;
}): Promise<{ asset: CloudflaredReleaseAsset; bytes: Buffer; fromCache: boolean }>;

export declare function installCloudflaredToPath(options: {
  targetPath: string;
  platform?: NodeJS.Platform;
  arch?: string;
  cacheDir?: string;
  dirMode?: number;
  fetcher?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxBytes?: number;
}): Promise<{ targetPath: string; version: string; fromCache: boolean }>;
