import type { WebContents } from 'electron';
import type { AcademicSnapshot } from './academic-reader.js';
import { readAcademicSnapshot, type PageTarget } from './page.js';
import { buildInteractivePickerScript, buildPointCaptureScript } from './picker-script.js';
import { BrowserProtocolError } from './protocol.js';
import { isAllowedBrowserUrl } from './url.js';

export { buildInteractivePickerScript, buildPointCaptureScript } from './picker-script.js';

const PICKER_WORLD_ID = 1001;
const MAX_CAPTURE_EDGE_PX = 1600;
const CAPTURE_TIMEOUT_MS = 10_000;
const ACADEMIC_ENRICH_TIMEOUT_MS = 2500;

export interface BrowserCapturedElement {
  kind: 'figure' | 'element' | 'region';
  title: string;
  url: string;
  host: string;
  site?: string;
  favicon?: string;
  tabId: string;
  subtitle?: string;
  badge?: string;
  excerpt?: string;
  content?: string;
  pngData: Uint8Array;
  imageWidth: number;
  imageHeight: number;
  meta: {
    authors?: string[];
    venue?: string;
    publisher?: string;
    year?: string;
    doi?: string;
    arxiv?: string;
    pdfUrl?: string;
    tagName?: string;
    role?: string;
    selector?: string;
    caption?: string;
    alt?: string;
    imgSrc?: string;
    dimensions: { width: number; height: number };
  };
}

export type BrowserPickResult =
  | { status: 'picked'; capture: BrowserCapturedElement }
  | { status: 'cancelled' };

interface RawPickedElementInfo {
  tagName?: string;
  role?: string;
  label?: string;
  caption?: string;
  alt?: string;
  imgSrc?: string;
  selector?: string;
  text?: string;
  heading?: string;
}

interface RawPickScriptResult {
  status: 'picked' | 'cancelled';
  kind?: 'figure' | 'element' | 'region';
  rect?: { x: number; y: number; width: number; height: number };
  viewport?: { width: number; height: number };
  pageTitle?: string;
  pageUrl?: string;
  element?: RawPickedElementInfo;
}

export async function cancelBrowserPicker(contents: WebContents): Promise<void> {
  if (contents.isDestroyed()) return;
  await contents.executeJavaScriptInIsolatedWorld(
    PICKER_WORLD_ID,
    [{ code: 'if (typeof globalThis.__papilotPickerCancel === "function") globalThis.__papilotPickerCancel();' }],
    true,
  ).catch(() => {});
}

function clipText(value: unknown, max: number): string {
  const cleaned = String(value ?? '').replace(/\s+/g, ' ').trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

function deriveCaptureTitle(
  kind: 'figure' | 'element' | 'region',
  info: RawPickedElementInfo,
  pageTitle: string,
  host: string,
): string {
  if (info.caption) return clipText(info.caption, 140);
  if (info.alt && info.alt.length >= 3) return clipText(info.alt, 140);
  if (info.heading) return clipText(info.heading, 140);
  if (info.text && kind !== 'figure') {
    const firstLine = info.text.split('\n').map(l => l.trim()).find(Boolean) || '';
    if (firstLine) return clipText(firstLine, 120);
  }
  const prefix = info.label || (kind === 'figure' ? 'Figure' : kind === 'region' ? 'Selected region' : 'Page element');
  const source = clipText(pageTitle, 80) || host;
  return `${prefix} · ${source}`;
}

function safePublicUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  return isAllowedBrowserUrl(raw) ? raw : undefined;
}

function samePageOriginPath(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    return ua.origin === ub.origin && ua.pathname === ub.pathname;
  } catch {
    return false;
  }
}

async function capturePageWithTimeout(contents: WebContents): Promise<Electron.NativeImage> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const capture = contents.capturePage();
  capture.catch(() => {});
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new BrowserProtocolError('PAGE_NOT_READY', 'Timed out capturing browser screenshot.'));
    }, CAPTURE_TIMEOUT_MS);
  });
  timeout.catch(() => {});
  try {
    return await Promise.race([capture, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function finalizeCapture(
  target: PageTarget,
  raw: RawPickScriptResult,
  favicon: string | undefined,
): Promise<BrowserPickResult> {
  if (!raw || raw.status !== 'picked' || !raw.rect || !raw.viewport) {
    return { status: 'cancelled' };
  }
  if (target.webContents.isDestroyed()) {
    return { status: 'cancelled' };
  }
  const pageUrl = safePublicUrl(raw.pageUrl) || safePublicUrl(target.url);
  if (!pageUrl) {
    return { status: 'cancelled' };
  }
  const fullImage = await capturePageWithTimeout(target.webContents);
  if (fullImage.isEmpty()) {
    throw new BrowserProtocolError('PAGE_NOT_READY', 'Could not capture screenshot from this browser page.');
  }
  const fullSize = fullImage.getSize();
  const vw = Math.max(1, raw.viewport.width);
  const vh = Math.max(1, raw.viewport.height);
  const scaleX = fullSize.width / vw;
  const scaleY = fullSize.height / vh;

  const cropX = Math.max(0, Math.min(fullSize.width - 1, Math.floor(raw.rect.x * scaleX)));
  const cropY = Math.max(0, Math.min(fullSize.height - 1, Math.floor(raw.rect.y * scaleY)));
  const cropW = Math.max(1, Math.min(fullSize.width - cropX, Math.ceil(raw.rect.width * scaleX)));
  const cropH = Math.max(1, Math.min(fullSize.height - cropY, Math.ceil(raw.rect.height * scaleY)));

  let cropped = fullImage.crop({ x: cropX, y: cropY, width: cropW, height: cropH });
  if (cropped.isEmpty()) cropped = fullImage;
  const croppedSize = cropped.getSize();
  const longest = Math.max(croppedSize.width, croppedSize.height);
  if (longest > MAX_CAPTURE_EDGE_PX) {
    const scale = MAX_CAPTURE_EDGE_PX / longest;
    cropped = cropped.resize({
      width: Math.max(1, Math.round(croppedSize.width * scale)),
      height: Math.max(1, Math.round(croppedSize.height * scale)),
      quality: 'good',
    });
  }
  const finalSize = cropped.getSize();
  const pngBuffer = cropped.toPNG();
  const pngData = new Uint8Array(pngBuffer.buffer, pngBuffer.byteOffset, pngBuffer.byteLength);

  // Best-effort academic metadata enrichment; ignore if the tab navigated away mid-capture.
  let academic: AcademicSnapshot | null = null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ACADEMIC_ENRICH_TIMEOUT_MS);
    try {
      const candidate = await readAcademicSnapshot(target, { maxChars: 1500 }, controller.signal);
      if (samePageOriginPath(candidate?.url, pageUrl)) {
        academic = candidate;
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {
    academic = null;
  }

  let host = '';
  try {
    host = new URL(pageUrl).hostname.toLowerCase();
  } catch {
    host = '';
  }
  const pageTitle = clipText(academic?.title || raw.pageTitle || target.title, 240);
  const info = raw.element ?? {};
  const kind = raw.kind === 'figure' || raw.kind === 'region' ? raw.kind : 'element';
  const title = deriveCaptureTitle(kind, info, pageTitle, host);

  const cssWidth = Math.max(1, Math.round(raw.rect.width));
  const cssHeight = Math.max(1, Math.round(raw.rect.height));
  const badge = info.label || (kind === 'figure' ? 'Figure' : kind === 'region' ? 'Region' : 'Element');
  const subtitleParts = [
    host,
    `${cssWidth}×${cssHeight}`,
    academic?.identifiers?.arxiv ? `arXiv:${academic.identifiers.arxiv}` : academic?.identifiers?.doi ? `DOI:${academic.identifiers.doi}` : '',
  ].filter(Boolean);

  const contentParts: string[] = [];
  if (pageTitle) contentParts.push(`Source page: ${pageTitle}`);
  if (info.caption) contentParts.push(`Caption: ${info.caption}`);
  if (info.alt && info.alt !== info.caption) contentParts.push(`Alt text: ${info.alt}`);
  if (info.text && info.text !== info.caption) contentParts.push(info.text);
  const content = contentParts.join('\n\n').slice(0, 12_000) || undefined;
  const excerpt = clipText(info.caption || info.text || info.alt || pageTitle, 220) || undefined;

  return {
    status: 'picked',
    capture: {
      kind,
      title,
      url: pageUrl,
      host,
      ...(academic?.site && academic.site !== 'generic' ? { site: academic.site } : {}),
      ...(favicon ? { favicon } : {}),
      tabId: target.tabId,
      subtitle: subtitleParts.join(' · '),
      badge,
      ...(excerpt ? { excerpt } : {}),
      ...(content ? { content } : {}),
      pngData,
      imageWidth: finalSize.width,
      imageHeight: finalSize.height,
      meta: {
        ...(academic?.authors?.length ? { authors: academic.authors.slice(0, 12) } : {}),
        ...(academic?.venue ? { venue: academic.venue } : {}),
        ...(academic?.publisher ? { publisher: academic.publisher } : {}),
        ...(academic?.year || academic?.date ? { year: academic.year || academic.date } : {}),
        ...(academic?.identifiers?.doi ? { doi: academic.identifiers.doi } : {}),
        ...(academic?.identifiers?.arxiv ? { arxiv: academic.identifiers.arxiv } : {}),
        ...(safePublicUrl(academic?.access?.pdfUrl) ? { pdfUrl: safePublicUrl(academic?.access?.pdfUrl) } : {}),
        ...(info.tagName ? { tagName: info.tagName } : {}),
        ...(info.role ? { role: info.role } : {}),
        ...(info.selector ? { selector: info.selector } : {}),
        ...(info.caption ? { caption: info.caption } : {}),
        ...(info.alt ? { alt: info.alt } : {}),
        ...(safePublicUrl(info.imgSrc) ? { imgSrc: safePublicUrl(info.imgSrc) } : {}),
        dimensions: { width: cssWidth, height: cssHeight },
      },
    },
  };
}

/**
 * Starts interactive element/region selection on the given browser tab and
 * returns the captured PNG + rich semantic & academic context.
 */
export async function pickBrowserElement(
  target: PageTarget,
  favicon?: string,
): Promise<BrowserPickResult> {
  if (target.hasBlockingDialog()) {
    throw new BrowserProtocolError('DIALOG_BLOCKING', 'Respond to the open page dialog first.');
  }
  const contents = target.webContents;
  if (contents.isDestroyed()) return { status: 'cancelled' };

  const release = target.keepRendering();
  try {
    contents.focus();
    const raw = await contents.executeJavaScriptInIsolatedWorld(
      PICKER_WORLD_ID,
      [{ code: buildInteractivePickerScript() }],
      true,
    ) as RawPickScriptResult;
    return await finalizeCapture(target, raw, favicon);
  } catch (error) {
    if (error instanceof BrowserProtocolError) throw error;
    return { status: 'cancelled' };
  } finally {
    release();
  }
}

/**
 * Immediately captures the element under a viewport DIP coordinate `(x, y)`
 * (used by right-click "Send Image / Element to Paper").
 */
export async function captureBrowserElementAtPoint(
  target: PageTarget,
  x: number,
  y: number,
  preferMedia: boolean,
  favicon?: string,
): Promise<BrowserPickResult> {
  if (target.hasBlockingDialog()) {
    throw new BrowserProtocolError('DIALOG_BLOCKING', 'Respond to the open page dialog first.');
  }
  const contents = target.webContents;
  if (contents.isDestroyed()) return { status: 'cancelled' };

  const release = target.keepRendering();
  try {
    const zoom = contents.getZoomFactor() || 1;
    const cssX = x / zoom;
    const cssY = y / zoom;
    const raw = await contents.executeJavaScriptInIsolatedWorld(
      PICKER_WORLD_ID,
      [{ code: buildPointCaptureScript(cssX, cssY, preferMedia) }],
      true,
    ) as RawPickScriptResult;
    return await finalizeCapture(target, raw, favicon);
  } finally {
    release();
  }
}
