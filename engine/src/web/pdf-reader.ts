import type { PDFDocumentProxy } from 'pdfjs-dist';

// Shared by the manuscript reader and the PDF with inline review changes.
export interface OutlineItem { title: string; level: number; dest: unknown; page: number; top: number | null; left?: number | null }
export const DEFAULT_PDF_ZOOM = 'page-width';
export const PDF_ZOOM_STORAGE = 'papilot:pdf-zoom';
export const PDF_ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
export const PHONE_PDF_MAX_WIDTH = 760;
/** Phone-width opening is unconditionally fit-width. Any persisted state —
 *  numeric pinch zoom, page-fit/page-height/auto presets, or garbage from an
 *  older build — can reopen cropped on a phone, where the zoom controls are
 *  hidden and there is no way back. In-session pinch still works; it is
 *  simply never the opening state. Desktop keeps its stored zoom. */
export function pdfZoom(value?: string | number | null, containerWidth?: number) {
  if (containerWidth && containerWidth <= PHONE_PDF_MAX_WIDTH) return DEFAULT_PDF_ZOOM;
  if (value === 'page-width' || value === 'page-fit' || value === 'page-height' || value === 'auto') return value;
  if (value !== null && value !== undefined && value !== '' && Number(value) >= 0.1 && Number(value) <= 10) return String(value);
  return DEFAULT_PDF_ZOOM;
}
/** Effective width for the phone check: the narrowest positive measurement.
 *  A container measured before layout can report 0 or a desktop-like width;
 *  the viewport cannot exceed the phone screen, so taking the minimum keeps
 *  the check honest in both directions. */
export function pdfEffectiveWidth(...widths: Array<number | undefined | null>) {
  const positive = widths.filter((w): w is number => typeof w === 'number' && w > 0);
  return positive.length ? Math.min(...positive) : undefined;
}

export async function readOutline(document: PDFDocumentProxy) {
  const items: OutlineItem[] = [];
  async function walk(nodes: Awaited<ReturnType<PDFDocumentProxy['getOutline']>> | undefined, level: number) {
    for (const node of nodes || []) {
      const dest = typeof node.dest === 'string' ? await document.getDestination(node.dest).catch(() => null) : node.dest;
      let page = 0, top: number | null = null, left: number | null = null;
      if (Array.isArray(dest) && dest[0] !== undefined && dest[0] !== null) {
        page = typeof dest[0] === 'number' ? dest[0] + 1 : await document.getPageIndex(dest[0]).then(index => index + 1, () => 0);
        const kind = (dest[1] as { name?: string } | undefined)?.name;
        top = kind === 'XYZ' && typeof dest[3] === 'number' ? dest[3] : (kind === 'FitH' || kind === 'FitBH') && typeof dest[2] === 'number' ? dest[2] : null;
        left = (kind === 'XYZ' || kind === 'FitV' || kind === 'FitBV') && typeof dest[2] === 'number' ? dest[2] : null;
      }
      if (page) items.push({ title: node.title.trim(), level, dest: node.dest, page, top, ...(left !== null ? { left } : {}) });
      await walk(node.items, level + 1);
    }
  }
  await walk(await document.getOutline(), 0);
  return items;
}

// The embedded review supplies a reader adapter; Papilot renders exactly the
// same controls as for the manuscript. No PDF or review data crosses origins.
export const PDF_READER_STATE = 'papilot:review:pdf-reader-state';
export const PDF_READER_COMMAND = 'papilot:review:pdf-reader-command';
export type PdfReaderCrop = [left: number, top: number, right: number, bottom: number];
export interface PdfReaderPosition { page: number; left: number; top: number }
export interface PdfReaderState {
  pages: number; page: number; zoom: { value: string; scale: number };
  outline: OutlineItem[]; section: number;
  find?: { current: number; total: number; notFound: boolean };
  /** An earlier version is shown while the complete PDF compiles, since this time (ms). */
  preparing?: number;
  /** Live PDF document for same-origin host dialogs (e.g. margin crop preview). */
  pdf?: PDFDocumentProxy;
  /** Reads the current scroll position in PDF points (1-based page, top from bottom). */
  capture?: () => PdfReaderPosition | null;
}
export type PdfReaderCommand =
  | { type: 'state' }
  | { type: 'page'; page: number }
  | { type: 'jump'; page: number; left: number; top: number }
  | { type: 'outline'; index: number }
  | { type: 'zoom'; value: string }
  | { type: 'zoomBy'; factor: number }
  | { type: 'crop'; crop: PdfReaderCrop }
  | { type: 'find'; query: string; again: boolean; previous: boolean }
  | { type: 'closeFind' };
