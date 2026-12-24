export const BROWSER_PARTITION = 'persist:papilot-browser';

export const BROWSER_URL_MAX = 4096;
export const BROWSER_TITLE_MAX = 512;
export const BROWSER_FAVICON_MAX = 128 * 1024;
export const BROWSER_DOWNLOADS_MAX = 100;
export const BROWSER_DEFAULT_WIDTH = 1280;
export const BROWSER_DEFAULT_HEIGHT = 720;

export interface BrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserTabState {
  tabId: string;
  projectId: string;
  url: string;
  title: string;
  favicon?: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error?: string;
  zoomFactor: number;
  visible: boolean;
}

export interface ProjectBrowserSnapshot {
  projectId: string;
  tabs: BrowserTabState[];
  activeTabId: string | null;
}

export type BrowserDownloadStatus = 'progressing' | 'completed' | 'cancelled' | 'interrupted';

export interface BrowserDownloadRecord {
  id: string;
  projectId: string | null;
  tabId: string | null;
  url: string;
  filename: string;
  mimeType: string;
  savePath: string | null;
  status: BrowserDownloadStatus;
  receivedBytes: number;
  totalBytes: number;
  startedAt: number;
  finishedAt?: number;
}

export interface BrowserPanelLayout {
  projectId: string | null;
  tabId: string | null;
  visible: boolean;
  occluded?: boolean;
  bounds: BrowserBounds;
}

export type BrowserTabAction = 'back' | 'forward' | 'reload' | 'stop';
export type BrowserLoadState = 'committed' | 'dom_ready' | 'complete';

export interface CreateTabOptions {
  url?: string;
  background?: boolean;
}

const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isValidBrowserKey(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 160 && !RESERVED_KEYS.has(value) && !/[\u0000-\u001f\u007f]/.test(value);
}

export function isBrowserZoomFactor(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0.25 && value <= 5;
}

export function asBrowserFavicon(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > BROWSER_FAVICON_MAX) return undefined;
  if (value.startsWith('data:image/')) return value;
  try {
    const protocol = new URL(value).protocol;
    return protocol === 'http:' || protocol === 'https:' ? value : undefined;
  } catch {
    return undefined;
  }
}

export function asBrowserBounds(value: unknown): BrowserBounds | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const { x, y, width, height } = raw;
  if (
    typeof x !== 'number' || !Number.isFinite(x) ||
    typeof y !== 'number' || !Number.isFinite(y) ||
    typeof width !== 'number' || !Number.isFinite(width) || width < 0 ||
    typeof height !== 'number' || !Number.isFinite(height) || height < 0
  ) {
    return null;
  }
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}

/** Scales renderer CSS bounds by the host window's interface zoom factor. */
export function scaleBrowserBounds(bounds: BrowserBounds, zoomFactor: number): BrowserBounds {
  const zoom = Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1;
  if (Math.abs(zoom - 1) < 0.001) return { ...bounds };
  const left = Math.floor(bounds.x * zoom);
  const top = Math.floor(bounds.y * zoom);
  return {
    x: left,
    y: top,
    width: Math.max(0, Math.ceil((bounds.x + bounds.width) * zoom) - left),
    height: Math.max(0, Math.ceil((bounds.y + bounds.height) * zoom) - top),
  };
}
