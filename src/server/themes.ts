import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import yauzl from 'yauzl';
import {
  pairImportedThemes,
  parseJsonc,
  parseVsCodeTheme,
  type CustomTheme,
  type ImportedThemeEntry,
} from '../theme-import.ts';

export const OPEN_VSX_SEARCH_URL = 'https://open-vsx.org/api/-/search';
export const SUPPORTED_LICENSES: ReadonlySet<string> = new Set([
  '0BSD',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'CC0-1.0',
  'ISC',
  'MIT',
  'MPL-2.0',
  'Unlicense',
]);

const VALID_SORTS = new Set(['relevance', 'downloadCount', 'rating', 'timestamp']);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const EXTENSION_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

const SEARCH_TIMEOUT_MS = 10_000;
const DOWNLOAD_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 3;
const MAX_SEARCH_BYTES = 512 * 1024;
const MAX_DETAIL_BYTES = 256 * 1024;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_SHA256_BYTES = 256;
const MAX_VSIX_BYTES = 20 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 5_000;
const MAX_UNCOMPRESSED_BYTES = 100 * 1024 * 1024;
const MAX_COMPRESSION_RATIO = 200;
const MAX_THEMES_PER_EXTENSION = 40;
const MAX_THEME_BYTES = 256 * 1024;
const MAX_INCLUDE_DEPTH = 8;
const MAX_RESOLVED_THEME_FILES = MAX_THEMES_PER_EXTENSION * MAX_INCLUDE_DEPTH;
const MAX_PACKAGE_PATH_LENGTH = 1_024;
const MAX_COLOR_VALUE_LENGTH = 128;
const SEARCH_CONCURRENCY = 4;

export type OpenVsxSort = 'relevance' | 'downloadCount' | 'rating' | 'timestamp';

export interface OpenVsxSearchResult {
  namespace: string;
  name: string;
  displayName: string;
  publisher: string;
  version: string;
  license: string;
  description: string;
  downloadCount: number;
  iconUrl?: string;
  homepage?: string;
  themeCount: number;
}

export interface OpenVsxRequestOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export class OpenVsxError extends Error {
  readonly statusCode: 400 | 502;

  constructor(message: string, statusCode: 400 | 502 = 400) {
    super(message);
    this.name = 'OpenVsxError';
    this.statusCode = statusCode;
  }
}

interface ThemeContribution {
  label?: unknown;
  uiTheme?: unknown;
  path?: unknown;
}

interface OpenVsxDetail {
  namespace: string;
  name: string;
  displayName: string;
  publisher: string;
  version: string;
  license: string;
  description: string;
  downloadCount: number;
  iconUrl?: string;
  homepage?: string;
  manifestUrl: string;
  downloadUrl: string;
  sha256Url: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function cancelBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

export function trustedOpenVsxUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:') return null;
    if (url.hostname.toLowerCase() !== 'open-vsx.org') return null;
    if (url.username || url.password) return null;
    if (url.port !== '') return null;
    return url.toString();
  } catch {
    return null;
  }
}

export function publicSourceUrl(raw: unknown): string | undefined {
  const candidate =
    typeof raw === 'string'
      ? raw
      : isRecord(raw) && typeof raw.url === 'string'
        ? raw.url
        : null;
  if (!candidate) return undefined;
  try {
    const url = new URL(candidate.trim());
    if (url.protocol !== 'https:' || url.username || url.password) return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

function validateExtensionSegment(raw: unknown, field: string): string {
  if (typeof raw !== 'string') {
    throw new OpenVsxError(`Invalid Open VSX ${field}.`, 400);
  }
  const trimmed = raw.trim();
  if (!EXTENSION_SEGMENT_PATTERN.test(trimmed) || trimmed.includes('..')) {
    throw new OpenVsxError(`Invalid Open VSX ${field}.`, 400);
  }
  return trimmed;
}

export function normalizePackagePath(filePath: string, relativeTo = 'extension/'): string {
  if (
    typeof filePath !== 'string' ||
    filePath.length === 0 ||
    filePath.length > MAX_PACKAGE_PATH_LENGTH ||
    filePath.includes('\0') ||
    filePath.startsWith('/') ||
    filePath.startsWith('\\') ||
    /^[a-zA-Z]:/.test(filePath)
  ) {
    throw new OpenVsxError('Theme path is not a safe relative package path.', 400);
  }

  const normalizedInput = filePath.replaceAll('\\', '/');
  const normalizedBase = relativeTo.replaceAll('\\', '/');
  const baseSegments = normalizedBase.split('/').slice(0, -1).filter(Boolean);
  const segments = baseSegments[0] === 'extension' ? [...baseSegments] : ['extension', ...baseSegments];

  for (const segment of normalizedInput.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (segments.length <= 1) {
        throw new OpenVsxError('Theme path escapes the extension package.', 400);
      }
      segments.pop();
      continue;
    }
    segments.push(segment);
  }

  if (segments.length < 2 || segments[0] !== 'extension') {
    throw new OpenVsxError('Theme path escapes the extension package.', 400);
  }

  return segments.join('/');
}

function normalizeZipEntryName(rawName: string): string {
  if (
    typeof rawName !== 'string' ||
    rawName.length === 0 ||
    rawName.length > MAX_PACKAGE_PATH_LENGTH ||
    rawName.includes('\0') ||
    rawName.startsWith('/') ||
    rawName.startsWith('\\') ||
    /^[a-zA-Z]:/.test(rawName)
  ) {
    throw new OpenVsxError('Extension package contains an unsafe file path.', 400);
  }

  const normalized = rawName.replaceAll('\\', '/');
  const isDir = normalized.endsWith('/');
  const segments: string[] = [];
  for (const segment of normalized.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      throw new OpenVsxError('Extension package contains a path traversal entry.', 400);
    }
    segments.push(segment);
  }
  if (segments.length === 0) {
    throw new OpenVsxError('Extension package contains an invalid entry path.', 400);
  }
  return isDir ? `${segments.join('/')}/` : segments.join('/');
}

function themeContributions(manifest: Record<string, unknown>): ThemeContribution[] {
  const contributes = isRecord(manifest.contributes) ? manifest.contributes : null;
  return Array.isArray(contributes?.themes)
    ? (contributes.themes.filter(isRecord) as ThemeContribution[])
    : [];
}

function manifestLicenseMatches(manifest: Record<string, unknown>, license: string): boolean {
  return (
    typeof manifest.license === 'string' &&
    manifest.license.trim().toLowerCase() === license.toLowerCase()
  );
}

function openVsxThemeId(extensionId: string, source: string): string {
  const digest = createHash('sha256').update(`${extensionId}:${source}`).digest('hex');
  return `ovx-theme-${digest.slice(0, 12)}`;
}

async function withTimeout<T>(
  timeoutMs: number,
  operation: (signal: AbortSignal) => Promise<T>,
  parentSignal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort(parentSignal?.reason);
  if (parentSignal?.aborted) {
    abort();
  } else {
    parentSignal?.addEventListener('abort', abort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await operation(controller.signal);
  } catch (error) {
    if (controller.signal.aborted && !parentSignal?.aborted) {
      throw new OpenVsxError('Open VSX request timed out.', 502);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener('abort', abort);
  }
}

async function fetchTrustedOpenVsx(
  rawUrl: string,
  init: { method?: 'GET' | 'HEAD'; signal?: AbortSignal },
  fetchImpl: typeof fetch,
): Promise<Response> {
  let currentUrl = trustedOpenVsxUrl(rawUrl);
  if (!currentUrl) {
    throw new OpenVsxError('Untrusted Open VSX URL.', 400);
  }

  for (let redirects = 0; ; redirects += 1) {
    let response: Response;
    try {
      response = await fetchImpl(currentUrl, {
        method: init.method ?? 'GET',
        signal: init.signal,
        redirect: 'manual',
      });
    } catch (error) {
      if (init.signal?.aborted) throw error;
      throw new OpenVsxError('Open VSX is unavailable right now.', 502);
    }

    if (!REDIRECT_STATUSES.has(response.status)) {
      return response;
    }

    await response.body?.cancel().catch(() => undefined);

    if (redirects >= MAX_REDIRECTS) {
      throw new OpenVsxError('Open VSX redirected too many times.', 502);
    }
    const location = response.headers.get('location');
    if (!location) {
      throw new OpenVsxError('Open VSX returned an invalid redirect.', 502);
    }

    let resolved: string;
    try {
      resolved = new URL(location, currentUrl).toString();
    } catch {
      throw new OpenVsxError('Open VSX returned an invalid redirect target.', 400);
    }

    const trustedTarget = trustedOpenVsxUrl(resolved);
    if (!trustedTarget) {
      throw new OpenVsxError('Blocked redirect to untrusted host.', 400);
    }
    currentUrl = trustedTarget;
  }
}

async function readCappedResponse(
  response: Response,
  limit: number,
  tooLargeMessage: string,
): Promise<Buffer> {
  const contentLength = response.headers.get('content-length');
  if (contentLength && Number(contentLength) > limit) {
    await response.body?.cancel().catch(() => undefined);
    throw new OpenVsxError(tooLargeMessage, 400);
  }

  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength > limit) {
      throw new OpenVsxError(tooLargeMessage, 400);
    }
    return buffer;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > limit) {
        await reader.cancel().catch(() => undefined);
        throw new OpenVsxError(tooLargeMessage, 400);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, totalBytes);
}

function parseDetailRecord(raw: unknown, allowUnsupportedLicense: boolean): OpenVsxDetail | null {
  if (!isRecord(raw) || !isRecord(raw.files)) {
    throw new OpenVsxError('Open VSX returned malformed extension details.', 502);
  }

  const namespace = typeof raw.namespace === 'string' ? raw.namespace.trim() : '';
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  const displayName =
    (typeof raw.displayName === 'string' ? raw.displayName.trim() : '') || name;
  const version = typeof raw.version === 'string' ? raw.version.trim() : '';
  const license = typeof raw.license === 'string' ? raw.license.trim() : '';

  if (!namespace || !name || !version) {
    throw new OpenVsxError('Open VSX returned incomplete extension details.', 502);
  }

  if (!SUPPORTED_LICENSES.has(license)) {
    if (allowUnsupportedLicense) return null;
    throw new OpenVsxError(`Extension license "${license || 'unknown'}" is not supported.`, 400);
  }

  const manifestUrl = trustedOpenVsxUrl(raw.files.manifest);
  const downloadUrl = trustedOpenVsxUrl(raw.files.download);
  const sha256Url = trustedOpenVsxUrl(raw.files.sha256);
  if (!manifestUrl || !downloadUrl || !sha256Url) {
    if (allowUnsupportedLicense) return null;
    throw new OpenVsxError('Open VSX extension URLs or checksum failed trust verification.', 400);
  }

  const iconUrl = trustedOpenVsxUrl(raw.files.icon) ?? undefined;
  const homepage =
    publicSourceUrl(raw.homepage) ??
    publicSourceUrl(raw.repository) ??
    publicSourceUrl(raw.url);

  return {
    namespace,
    name,
    displayName,
    publisher: namespace,
    version,
    license,
    description: typeof raw.description === 'string' ? raw.description : '',
    downloadCount:
      typeof raw.downloadCount === 'number' && Number.isFinite(raw.downloadCount)
        ? raw.downloadCount
        : 0,
    ...(iconUrl ? { iconUrl } : {}),
    ...(homepage ? { homepage } : {}),
    manifestUrl,
    downloadUrl,
    sha256Url,
  };
}

async function mapWithConcurrency<T, R>(
  items: ReadonlyArray<T>,
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let nextIndex = 0;
  const runWorker = async () => {
    while (nextIndex < items.length) {
      const current = nextIndex;
      nextIndex += 1;
      try {
        const value = await worker(items[current]!, current);
        results[current] = { status: 'fulfilled', value };
      } catch (reason) {
        results[current] = { status: 'rejected', reason };
      }
    }
  };
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

export async function searchOpenVsxThemes(
  query: string,
  sort: OpenVsxSort = 'relevance',
  options: OpenVsxRequestOptions = {},
): Promise<OpenVsxSearchResult[]> {
  if (!VALID_SORTS.has(sort)) {
    throw new OpenVsxError('Unsupported Open VSX sort order.', 400);
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const searchUrl = new URL(OPEN_VSX_SEARCH_URL);
  searchUrl.searchParams.set('query', query.trim());
  searchUrl.searchParams.set('category', 'Themes');
  searchUrl.searchParams.set('sortBy', sort);
  searchUrl.searchParams.set('sortOrder', 'desc');
  searchUrl.searchParams.set('size', '16');

  const searchPayload = await withTimeout(
    SEARCH_TIMEOUT_MS,
    async requestSignal => {
      const response = await fetchTrustedOpenVsx(
        searchUrl.toString(),
        { method: 'GET', signal: requestSignal },
        fetchImpl,
      );
      if (!response.ok) {
        await cancelBody(response);
        throw new OpenVsxError('Open VSX search is unavailable right now.', 502);
      }
      const bytes = await readCappedResponse(
        response,
        MAX_SEARCH_BYTES,
        'Open VSX returned an unexpectedly large search response.',
      );
      try {
        return JSON.parse(bytes.toString('utf8')) as unknown;
      } catch {
        throw new OpenVsxError('Open VSX returned an unreadable search response.', 502);
      }
    },
    options.signal,
  );

  if (!isRecord(searchPayload) || !Array.isArray(searchPayload.extensions)) {
    throw new OpenVsxError('Open VSX returned an unreadable search response.', 502);
  }

  const candidates: Array<[string, string]> = [];
  for (const item of searchPayload.extensions) {
    if (!isRecord(item)) continue;
    if (typeof item.namespace !== 'string' || typeof item.name !== 'string') continue;
    const ns = item.namespace.trim();
    const ext = item.name.trim();
    if (
      EXTENSION_SEGMENT_PATTERN.test(ns) &&
      !ns.includes('..') &&
      EXTENSION_SEGMENT_PATTERN.test(ext) &&
      !ext.includes('..')
    ) {
      candidates.push([ns, ext]);
    }
    if (candidates.length >= 16) break;
  }

  if (candidates.length === 0) return [];

  const settled = await mapWithConcurrency(
    candidates,
    SEARCH_CONCURRENCY,
    async ([namespace, name]): Promise<OpenVsxSearchResult | null> =>
      withTimeout(
        SEARCH_TIMEOUT_MS,
        async requestSignal => {
          const detailUrl = `https://open-vsx.org/api/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}`;
          const detailResponse = await fetchTrustedOpenVsx(
            detailUrl,
            { method: 'GET', signal: requestSignal },
            fetchImpl,
          );
          if (!detailResponse.ok) {
            await cancelBody(detailResponse);
            throw new OpenVsxError('Open VSX extension details are unavailable.', 502);
          }
          const detailBytes = await readCappedResponse(
            detailResponse,
            MAX_DETAIL_BYTES,
            'Open VSX returned an unexpectedly large detail response.',
          );
          let detailJson: unknown;
          try {
            detailJson = JSON.parse(detailBytes.toString('utf8'));
          } catch {
            throw new OpenVsxError('Open VSX returned unreadable extension details.', 502);
          }

          const detail = parseDetailRecord(detailJson, true);
          if (!detail) return null;

          const [manifestResponse, headResponse] = await Promise.all([
            fetchTrustedOpenVsx(
              detail.manifestUrl,
              { method: 'GET', signal: requestSignal },
              fetchImpl,
            ),
            fetchTrustedOpenVsx(
              detail.downloadUrl,
              { method: 'HEAD', signal: requestSignal },
              fetchImpl,
            ),
          ]);

          const contentLength = headResponse.headers.get('content-length');
          await cancelBody(headResponse);

          if (!manifestResponse.ok || !headResponse.ok) {
            await cancelBody(manifestResponse);
            return null;
          }

          if (contentLength) {
            const parsedLength = Number(contentLength);
            if (Number.isFinite(parsedLength) && parsedLength > MAX_VSIX_BYTES) {
              await cancelBody(manifestResponse);
              return null;
            }
          }

          const manifestBytes = await readCappedResponse(
            manifestResponse,
            MAX_MANIFEST_BYTES,
            'Open VSX returned an unexpectedly large manifest.',
          );
          const manifest = parseJsonc(manifestBytes.toString('utf8'));
          if (!isRecord(manifest)) return null;

          const themes = themeContributions(manifest);
          if (themes.length === 0 || !manifestLicenseMatches(manifest, detail.license)) {
            return null;
          }

          return {
            namespace: detail.namespace,
            name: detail.name,
            displayName: detail.displayName,
            publisher: detail.publisher,
            version: detail.version,
            license: detail.license,
            description: detail.description,
            downloadCount: detail.downloadCount,
            ...(detail.iconUrl ? { iconUrl: detail.iconUrl } : {}),
            ...(detail.homepage ? { homepage: detail.homepage } : {}),
            themeCount: themes.length,
          };
        },
        options.signal,
      ),
  );

  if (options.signal?.aborted) {
    throw options.signal.reason ?? new Error('The operation was aborted.');
  }

  const fulfilled = settled.filter(
    (entry): entry is PromiseFulfilledResult<OpenVsxSearchResult | null> =>
      entry.status === 'fulfilled',
  );
  if (fulfilled.length === 0) {
    const firstRejected = settled.find(
      (entry): entry is PromiseRejectedResult => entry.status === 'rejected',
    );
    if (firstRejected?.reason instanceof OpenVsxError) {
      throw firstRejected.reason;
    }
    throw new OpenVsxError('Open VSX theme details are unavailable right now.', 502);
  }

  return fulfilled
    .flatMap(entry => (entry.value ? [entry.value] : []))
    .slice(0, 8);
}

interface OpenedVsixZip {
  zip: yauzl.ZipFile;
  entries: Map<string, yauzl.Entry>;
}

async function openAndInspectVsix(buffer: Buffer, signal?: AbortSignal): Promise<OpenedVsixZip> {
  signal?.throwIfAborted();
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) => {
    yauzl.fromBuffer(
      buffer,
      { lazyEntries: true, autoClose: false, validateEntrySizes: true },
      (error, value) => {
        if (error || !value) {
          reject(
            new OpenVsxError(
              error?.message
                ? `Extension package is not a safe ZIP archive: ${error.message}`
                : 'Extension package could not be opened as a ZIP archive.',
              400,
            ),
          );
          return;
        }
        resolve(value);
      },
    );
  });

  const entries = new Map<string, yauzl.Entry>();
  let entryCount = 0;
  let totalUncompressed = 0;

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      const succeed = () => {
        if (settled) return;
        settled = true;
        resolve();
      };

      zip.on('error', error => {
        fail(
          error instanceof OpenVsxError
            ? error
            : new OpenVsxError(`Extension package ZIP error: ${error.message}`, 400),
        );
      });
      zip.on('end', succeed);
      zip.on('entry', (entry: yauzl.Entry) => {
        try {
          signal?.throwIfAborted();
          entryCount += 1;
          if (entryCount > MAX_ZIP_ENTRIES) {
            throw new OpenVsxError('Extension package contains too many files.', 400);
          }

          const normalizedName = normalizeZipEntryName(entry.fileName);

          const unixMode = (entry.externalFileAttributes >>> 16) & 0o170000;
          if (unixMode && unixMode !== 0o100000 && unixMode !== 0o040000) {
            throw new OpenVsxError('Extension package contains unsupported special files.', 400);
          }

          totalUncompressed += entry.uncompressedSize;
          if (totalUncompressed > MAX_UNCOMPRESSED_BYTES) {
            throw new OpenVsxError(
              'Extension package uncompressed size exceeds the safe limit.',
              400,
            );
          }

          if (
            entry.uncompressedSize > 1024 &&
            (entry.compressedSize === 0 ||
              entry.uncompressedSize / entry.compressedSize > MAX_COMPRESSION_RATIO)
          ) {
            throw new OpenVsxError(
              'Extension package has an unsafe compression ratio.',
              400,
            );
          }

          if (!normalizedName.endsWith('/')) {
            if (entries.has(normalizedName)) {
              throw new OpenVsxError(
                'Extension package contains duplicate file entries.',
                400,
              );
            }
            entries.set(normalizedName, entry);
          }

          zip.readEntry();
        } catch (error) {
          fail(error);
        }
      });

      zip.readEntry();
    });
  } catch (error) {
    zip.close();
    throw error;
  }

  return { zip, entries };
}

async function readZipEntryText(
  zip: yauzl.ZipFile,
  entries: ReadonlyMap<string, yauzl.Entry>,
  entryPath: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  const entry = entries.get(entryPath);
  if (!entry) {
    throw new OpenVsxError(`File "${entryPath}" is missing from the extension package.`, 400);
  }
  if (entry.uncompressedSize > maxBytes) {
    throw new OpenVsxError(`File "${entryPath}" exceeds the maximum safe size.`, 400);
  }

  const stream = await new Promise<NodeJS.ReadableStream>((resolve, reject) => {
    zip.openReadStream(entry, (error, readable) => {
      if (error || !readable) {
        reject(
          new OpenVsxError(
            error?.message
              ? `Could not read "${entryPath}" from extension package: ${error.message}`
              : `Could not read "${entryPath}" from extension package.`,
            400,
          ),
        );
        return;
      }
      resolve(readable);
    });
  });

  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };
    const destroyStream = () => {
      const destroyable = stream as NodeJS.ReadableStream & { destroy?: () => void };
      destroyable.destroy?.();
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      destroyStream();
      reject(signal?.reason ?? new Error('The operation was aborted.'));
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    stream.on('data', (chunk: Buffer | Uint8Array) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        settled = true;
        cleanup();
        destroyStream();
        reject(new OpenVsxError(`File "${entryPath}" exceeds the maximum safe size.`, 400));
        return;
      }
      chunks.push(buf);
    });
    stream.on('error', error => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new OpenVsxError(`Failed to read "${entryPath}": ${error.message}`, 400));
    });
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, totalBytes).toString('utf8'));
    });
  });
}

export function sanitizeThemeObject(raw: Record<string, unknown>): Record<string, unknown> {
  const colors: Record<string, string> = Object.create(null);
  if (isRecord(raw.colors)) {
    for (const [key, value] of Object.entries(raw.colors)) {
      if (
        key !== '__proto__' &&
        key !== 'constructor' &&
        key !== 'prototype' &&
        typeof value === 'string' &&
        value.length <= MAX_COLOR_VALUE_LENGTH
      ) {
        colors[key] = value;
      }
    }
  }
  const clean: Record<string, unknown> = { colors };
  if (typeof raw.type === 'string') clean.type = raw.type;
  if (typeof raw.name === 'string') clean.name = raw.name;
  if (typeof raw.displayName === 'string') clean.displayName = raw.displayName;
  if (typeof raw.include === 'string') clean.include = raw.include;
  return clean;
}

async function loadThemeObject(
  zip: yauzl.ZipFile,
  entries: ReadonlyMap<string, yauzl.Entry>,
  themePath: string,
  cache: Map<string, Record<string, unknown>>,
  budget: { files: number },
  ancestors: ReadonlySet<string> = new Set(),
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  signal?.throwIfAborted();
  if (ancestors.has(themePath)) {
    throw new OpenVsxError('Theme includes contain a cycle.', 400);
  }
  if (ancestors.size >= MAX_INCLUDE_DEPTH) {
    throw new OpenVsxError('Theme includes are nested too deeply.', 400);
  }

  const cached = cache.get(themePath);
  if (cached) return cached;

  budget.files += 1;
  if (budget.files > MAX_RESOLVED_THEME_FILES) {
    throw new OpenVsxError('Extension references too many theme files.', 400);
  }

  const text = await readZipEntryText(zip, entries, themePath, MAX_THEME_BYTES, signal);
  let parsed: unknown;
  try {
    parsed = parseJsonc(text);
  } catch (error) {
    throw new OpenVsxError(
      error instanceof Error ? error.message : `Theme file "${themePath}" is not valid JSON.`,
      400,
    );
  }
  if (!isRecord(parsed)) {
    throw new OpenVsxError(`Theme file "${themePath}" must contain a JSON object.`, 400);
  }

  const sanitized = sanitizeThemeObject(parsed);
  if (typeof sanitized.include !== 'string' || !sanitized.include.trim()) {
    delete sanitized.include;
    cache.set(themePath, sanitized);
    return sanitized;
  }

  const includePath = normalizePackagePath(sanitized.include.trim(), themePath);
  const nextAncestors = new Set(ancestors);
  nextAncestors.add(themePath);
  const base = await loadThemeObject(
    zip,
    entries,
    includePath,
    cache,
    budget,
    nextAncestors,
    signal,
  );

  const mergedColors: Record<string, string> = Object.create(null);
  if (isRecord(base.colors)) {
    for (const [key, value] of Object.entries(base.colors)) {
      if (typeof value === 'string') mergedColors[key] = value;
    }
  }
  if (isRecord(sanitized.colors)) {
    for (const [key, value] of Object.entries(sanitized.colors)) {
      if (typeof value === 'string') mergedColors[key] = value;
    }
  }

  const resolved: Record<string, unknown> = {
    ...base,
    ...sanitized,
    colors: mergedColors,
  };
  delete resolved.include;
  cache.set(themePath, resolved);
  return resolved;
}

export async function importOpenVsxTheme(
  namespace: string,
  name: string,
  options: OpenVsxRequestOptions = {},
): Promise<{ collection: NonNullable<CustomTheme['collection']>; themes: CustomTheme[] }> {
  const validNamespace = validateExtensionSegment(namespace, 'namespace');
  const validName = validateExtensionSegment(name, 'name');
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  const detailUrl = `https://open-vsx.org/api/${encodeURIComponent(validNamespace)}/${encodeURIComponent(validName)}`;
  const detailJson = await withTimeout(
    SEARCH_TIMEOUT_MS,
    async requestSignal => {
      const response = await fetchTrustedOpenVsx(
        detailUrl,
        { method: 'GET', signal: requestSignal },
        fetchImpl,
      );
      if (!response.ok) {
        await cancelBody(response);
        throw new OpenVsxError('Open VSX extension details are unavailable.', 502);
      }
      const bytes = await readCappedResponse(
        response,
        MAX_DETAIL_BYTES,
        'Open VSX returned an unexpectedly large detail response.',
      );
      try {
        return JSON.parse(bytes.toString('utf8')) as unknown;
      } catch {
        throw new OpenVsxError('Open VSX returned unreadable extension details.', 502);
      }
    },
    options.signal,
  );

  const detail = parseDetailRecord(detailJson, false)!;
  if (
    detail.namespace.toLowerCase() !== validNamespace.toLowerCase() ||
    detail.name.toLowerCase() !== validName.toLowerCase()
  ) {
    throw new OpenVsxError('Open VSX extension details did not match the requested extension.', 502);
  }

  const vsixBytes = await withTimeout(
    DOWNLOAD_TIMEOUT_MS,
    async requestSignal => {
      const response = await fetchTrustedOpenVsx(
        detail.downloadUrl,
        { method: 'GET', signal: requestSignal },
        fetchImpl,
      );
      if (!response.ok) {
        await cancelBody(response);
        throw new OpenVsxError('Open VSX theme package could not be downloaded.', 502);
      }
      return readCappedResponse(
        response,
        MAX_VSIX_BYTES,
        'Extension package exceeds the 20 MB download limit.',
      );
    },
    options.signal,
  );

  options.signal?.throwIfAborted();

  const shaText = await withTimeout(
    SEARCH_TIMEOUT_MS,
    async requestSignal => {
      const response = await fetchTrustedOpenVsx(
        detail.sha256Url,
        { method: 'GET', signal: requestSignal },
        fetchImpl,
      );
      if (!response.ok) {
        await cancelBody(response);
        throw new OpenVsxError('Open VSX checksum could not be downloaded.', 502);
      }
      const bytes = await readCappedResponse(
        response,
        MAX_SHA256_BYTES,
        'Open VSX checksum response is too large.',
      );
      return bytes.toString('utf8');
    },
    options.signal,
  );

  const expectedHash = shaText.trim().split(/\s+/)[0] ?? '';
  if (!/^[a-f\d]{64}$/i.test(expectedHash)) {
    throw new OpenVsxError('Open VSX returned an invalid SHA-256 checksum.', 502);
  }

  const actualHash = createHash('sha256').update(vsixBytes).digest('hex');
  if (actualHash.toLowerCase() !== expectedHash.toLowerCase()) {
    throw new OpenVsxError('Extension package failed SHA-256 integrity verification.', 400);
  }

  const { zip, entries } = await openAndInspectVsix(vsixBytes, options.signal);
  try {
    const packageText = await readZipEntryText(
      zip,
      entries,
      'extension/package.json',
      MAX_MANIFEST_BYTES,
      options.signal,
    );
    let pkg: unknown;
    try {
      pkg = parseJsonc(packageText);
    } catch {
      throw new OpenVsxError('Extension package.json is not valid JSON.', 400);
    }
    if (!isRecord(pkg)) {
      throw new OpenVsxError('Extension package.json must be a JSON object.', 400);
    }

    if (
      typeof pkg.publisher !== 'string' ||
      pkg.publisher.trim().toLowerCase() !== detail.namespace.toLowerCase() ||
      typeof pkg.name !== 'string' ||
      pkg.name.trim().toLowerCase() !== detail.name.toLowerCase() ||
      pkg.version !== detail.version
    ) {
      throw new OpenVsxError(
        'Extension package.json identity does not match the Open VSX metadata.',
        400,
      );
    }

    if (!manifestLicenseMatches(pkg, detail.license)) {
      throw new OpenVsxError(
        'Extension package.json license does not match the advertised Open VSX license.',
        400,
      );
    }

    const contributions = themeContributions(pkg);
    if (contributions.length === 0) {
      throw new OpenVsxError('Extension does not contribute any color themes.', 400);
    }
    if (contributions.length > MAX_THEMES_PER_EXTENSION) {
      throw new OpenVsxError('Extension contains too many color themes to import safely.', 400);
    }

    const cache = new Map<string, Record<string, unknown>>();
    const budget = { files: 0 };
    const rawEntries: Array<{ entry: ImportedThemeEntry; sourcePath: string }> = [];

    for (const contribution of contributions) {
      options.signal?.throwIfAborted();
      if (typeof contribution.path !== 'string' || !contribution.path.trim()) {
        throw new OpenVsxError('A contributed theme is missing its path.', 400);
      }

      const themePath = normalizePackagePath(contribution.path.trim(), 'extension/');
      const themeObject = await loadThemeObject(
        zip,
        entries,
        themePath,
        cache,
        budget,
        new Set(),
        options.signal,
      );

      const label =
        typeof contribution.label === 'string' && contribution.label.trim()
          ? contribution.label.trim()
          : detail.displayName;
      const uiTheme =
        typeof contribution.uiTheme === 'string' ? contribution.uiTheme : undefined;

      let parsed: ReturnType<typeof parseVsCodeTheme>;
      try {
        parsed = parseVsCodeTheme(
          { ...themeObject, displayName: label },
          label,
          uiTheme,
        );
      } catch (error) {
        throw new OpenVsxError(
          error instanceof Error ? error.message : 'Theme file could not be parsed.',
          400,
        );
      }

      rawEntries.push({
        sourcePath: themePath,
        entry: {
          name: parsed.name,
          mode: parsed.mode,
          palette: parsed.palette,
        },
      });
    }

    const extensionId = `${detail.namespace}.${detail.name}`.toLowerCase();
    const pathCounts = new Map<string, number>();
    for (const item of rawEntries) {
      pathCounts.set(item.sourcePath, (pathCounts.get(item.sourcePath) ?? 0) + 1);
    }
    const pathSeen = new Map<string, number>();

    const identifiedEntries: ImportedThemeEntry[] = rawEntries.map(({ entry, sourcePath }) => {
      const count = pathCounts.get(sourcePath) ?? 1;
      let identity = sourcePath;
      if (count > 1) {
        const occurrence = pathSeen.get(sourcePath) ?? 0;
        pathSeen.set(sourcePath, occurrence + 1);
        identity = occurrence === 0 ? sourcePath : `${sourcePath}\0${occurrence}`;
      }
      return {
        ...entry,
        idHint: openVsxThemeId(extensionId, identity),
      };
    });

    const collection: NonNullable<CustomTheme['collection']> = {
      id: `open-vsx:${extensionId}`,
      label: detail.displayName.trim().slice(0, 48) || extensionId.slice(0, 48),
      publisher: detail.publisher,
      version: detail.version,
    };

    const themes = pairImportedThemes(identifiedEntries, collection, 'open-vsx', {
      pairedId: (light, dark) =>
        openVsxThemeId(extensionId, [light.idHint ?? light.name, dark.idHint ?? dark.name].sort().join(':')),
    });

    return { collection, themes };
  } finally {
    zip.close();
  }
}

export function registerThemeRoutes(app: FastifyInstance, options: { fetchImpl?: typeof fetch } = {}) {
  app.register(async themes => {
    await themes.register(rateLimit, { global: false });

    themes.get<{ Querystring: { q?: string; sort?: string } }>(
      '/api/themes/openvsx/search',
      {
        config: {
          rateLimit: {
            max: 30,
            timeWindow: 60_000,
            keyGenerator: () => 'openvsx-search',
          },
        },
      },
      async (request, reply) => {
        const q = typeof request.query?.q === 'string' ? request.query.q : '';
        const rawSort = request.query?.sort;
        if (rawSort !== undefined && (typeof rawSort !== 'string' || !VALID_SORTS.has(rawSort))) {
          return reply.code(400).send({ error: 'Unsupported Open VSX sort order.' });
        }
        const sort = (rawSort as OpenVsxSort | undefined) ?? 'relevance';
        const controller = new AbortController();
        const abort = () => controller.abort();
        const onClose = () => {
          if (!reply.raw.writableFinished) abort();
        };
        request.raw.on('aborted', abort);
        reply.raw.on('close', onClose);
        if (request.raw.aborted || (request.raw.destroyed && !request.raw.complete) || (reply.raw.destroyed && !reply.raw.writableFinished)) {
          abort();
        }
        try {
          const results = await searchOpenVsxThemes(q, sort, {
            ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
            signal: controller.signal,
          });
          return { results };
        } catch (error) {
          if (controller.signal.aborted) return;
          if (error instanceof OpenVsxError) {
            return reply.code(error.statusCode).send({ error: error.message });
          }
          return reply.code(502).send({ error: 'Open VSX search failed.' });
        } finally {
          request.raw.off('aborted', abort);
          reply.raw.off('close', onClose);
        }
      },
    );

    themes.post<{ Body: { namespace?: unknown; name?: unknown } }>(
      '/api/themes/openvsx/import',
      {
        config: {
          rateLimit: {
            max: 15,
            timeWindow: 60_000,
            keyGenerator: () => 'openvsx-import',
          },
        },
      },
      async (request, reply) => {
        const body = isRecord(request.body) ? request.body : {};
        const controller = new AbortController();
        const abort = () => controller.abort();
        const onClose = () => {
          if (!reply.raw.writableFinished) abort();
        };
        request.raw.on('aborted', abort);
        reply.raw.on('close', onClose);
        if (request.raw.aborted || (request.raw.destroyed && !request.raw.complete) || (reply.raw.destroyed && !reply.raw.writableFinished)) {
          abort();
        }
        try {
          const imported = await importOpenVsxTheme(
            body.namespace as string,
            body.name as string,
            {
              ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
              signal: controller.signal,
            },
          );
          return imported;
        } catch (error) {
          if (controller.signal.aborted) return;
          if (error instanceof OpenVsxError) {
            return reply.code(error.statusCode).send({ error: error.message });
          }
          return reply.code(502).send({ error: 'Open VSX theme import failed.' });
        } finally {
          request.raw.off('aborted', abort);
          reply.raw.off('close', onClose);
        }
      },
    );
  });
}
