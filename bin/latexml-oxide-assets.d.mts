export declare const LATEXML_OXIDE_VERSION: string;
export declare const DEFAULT_LATEXML_OXIDE_MAX_BYTES: number;
export declare const DEFAULT_LATEXML_OXIDE_TIMEOUT_MS: number;

export interface LatexmlOxideReleaseAsset {
  url: string;
  sha256: string;
  archive: 'tar.gz' | 'zip';
  directory: string;
}

export declare const LATEXML_OXIDE_RELEASE_ASSETS: Partial<Record<string, LatexmlOxideReleaseAsset>>;

export declare function latexmlOxideBinaryName(platform?: NodeJS.Platform): string;
export declare function latexmlOxideAssetFor(platform?: NodeJS.Platform, arch?: string): LatexmlOxideReleaseAsset | null;

export declare function downloadLatexmlOxideAsset(options?: {
  platform?: NodeJS.Platform;
  arch?: string;
  cacheDir?: string;
  fetcher?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxBytes?: number;
}): Promise<{ asset: LatexmlOxideReleaseAsset; bytes: Buffer; fromCache: boolean }>;

export declare function extractLatexmlOxideArchive(
  bytes: Buffer,
  asset: LatexmlOxideReleaseAsset,
  destDir: string,
  platform?: NodeJS.Platform,
): { binary: string; license: string; notices: string };

export declare function installLatexmlOxideToPath(options: {
  targetPath: string;
  licenseDir?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  cacheDir?: string;
  dirMode?: number;
  fetcher?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxBytes?: number;
}): Promise<{ targetPath: string; licensePath: string; noticesPath: string; version: string; fromCache: boolean }>;
