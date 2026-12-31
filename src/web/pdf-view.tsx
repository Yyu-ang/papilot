import type { NoteGroup } from '../note-groups.ts';
import { GroupPicker, GroupAction, groupName, groupStyle } from './note-groups.tsx';
import { flightStatus, hasPdfAnchor, tagLabel, tagSpots } from './note-marks.ts';
import { forwardRef, Fragment, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import { EventBus, FindState, LinkTarget, PDFFindController, PDFLinkService, PDFViewer } from 'pdfjs-dist/legacy/web/pdf_viewer.mjs';
import viewerStyles from 'pdfjs-dist/legacy/web/pdf_viewer.css?inline';
import worker from '../../engine/src/web/pdf-worker.ts?worker&url';
import { isTaskReviewNote, type Annotation, type InFlightMark, type MarkKind, type SourcePlace } from '../shared.ts';
import { loadStamps, useStamps, type Stamp } from './stamps.ts';
import { StampWheel } from './stamp-wheel.tsx';
import { PdfToolRail, TOOL_KEYS, type PdfTool, type PdfToolRailHandle } from './pdf-tool-rail.tsx';
import { PdfContents, PdfHistoryControls, PdfPageControls, PdfFind, PdfFindButton } from './pdf-controls.tsx';
import { PdfAnchors, type PdfAnchorsHandle } from './pdf-anchors.tsx';
import type { PdfAnchor, PdfPosition } from './pdf-anchors.ts';
import { clampPdfHistory, createSideButtonDeduplicator, emptyPdfHistory, jumpThresholdForViewport, pdfDocumentIdentity, pdfHistoryMouseButtonDirection, pdfHistoryShortcutDirection, recordPdfJump, stepPdfHistory, type PdfJumpHistory } from './pdf-history.ts';
import { readOutline, pdfZoom, pdfEffectiveWidth, PHONE_PDF_MAX_WIDTH, PDF_ZOOM_STORAGE, type OutlineItem } from '../../engine/src/web/pdf-reader.ts';
import { Icon } from './icons.tsx';
import { browserStorage } from './storage.ts';
import { isPlayground } from './playground-mode.ts';
import { readPlace, savePlace } from './places.ts';
import { mergeLines } from './note-geometry.ts';
import { touchSelection } from './touch-select.ts';
import { t } from './i18n.ts';
import { PdfNoteCard, type PdfNoteActions, type PdfNoteHandle } from './pdf-suggestion.tsx';
import { cMapData } from '../../engine/src/web/pdf-cmaps.ts';
import { cropDocument, cropLayerStyle, fullPageViewport, isCropped, originalPageRect, readPdfCrop, savePdfCrop, type PdfCrop } from './pdf-crop.ts';
import { PdfCropDialog } from './pdf-crop-dialog.tsx';
import { PdfSelectionActions } from './pdf-selection-actions.tsx';
import { PdfPeek } from './pdf-peek.tsx';
import { resolvePdfDestination } from './pdf-destination.ts';
import { isFindShortcut, pdfOwnsFind, trackFindScope } from './find-scope.ts';
import { scopePdfViewerStyles } from './pdf-viewer-styles.ts';
import { clientDiagnosticsBuild, clientDiagnosticsOn, reportClientDiagnostic } from './client-diagnostics.ts';
import { OpeningStatus } from './opening-status.tsx';

pdfjs.GlobalWorkerOptions.workerSrc = worker;
const CMapData = cMapData(import.meta.glob<string>('../../node_modules/pdfjs-dist/cmaps/*.bcmap', { eager: true, import: 'default', query: '?url&no-inline' }));
// Fetch the 90MB+ PDF in 64KB ranges as pages become visible instead of
// streaming the rest in the background while page 1 is still rendering.
const PDF_LOAD_OPTIONS = { enableXfa: false, disableAutoFetch: true, rangeChunkSize: 65536 } as const;

// Keep pdf.js's stylesheet inside the viewer without @scope, which older
// WebViews drop wholesale (see pdf-viewer-styles.ts).
const styles = document.createElement('style');
styles.textContent = scopePdfViewerStyles(viewerStyles);
document.head.append(styles);

// pdf.js sizes each page with the CSS round() function
// (`round(down, var(--total-scale-factor) * 612px, var(--scale-round-x))`),
// which only shipped in Chrome 125. On an older WebView (Chrome 117) the
// inline width/height are dropped, the page collapses to the container
// width by zero height, and the canvas, text and note layers collapse with
// it — a blank reader with the number tags stranded at the top corners.
// Where round() is missing, write the same dimensions as plain pixels from
// each page view's viewport whenever the scale settles.
const pageDimensionsNeedFallback = typeof CSS === 'undefined' || !CSS.supports?.('width', 'round(down, 10px, 1px)');
function applyPageDimensions(viewer: PDFViewer) {
  if (!pageDimensionsNeedFallback) return;
  for (let index = 0; index < viewer.pagesCount; index++) {
    const view = viewer.getPageView(index);
    if (!view?.div || !view.viewport) continue;
    view.div.style.width = `${Math.floor(view.viewport.width)}px`;
    view.div.style.height = `${Math.floor(view.viewport.height)}px`;
  }
}

export type { PdfTool } from './pdf-tool-rail.tsx';
export type Rect = [number, number, number, number];
export type { OutlineItem } from '../../engine/src/web/pdf-reader.ts';
// `showPlace` scrolls a place into view and marks it briefly; with `keep`,
// a place already in view is marked without moving the pages.
export interface PdfHandle { goTo: (item: OutlineItem) => void; goToNote: (note: Annotation) => void; showPlace: (page: number, rect: Rect, options?: { keep?: boolean }) => void; focus: () => void; fitWidth: () => void; save: () => Promise<boolean>; takeNewNoteDraft: () => string | null }
// A touch selection also has its ends: the edge of its first and last word, with that line's top and bottom.
// A passage quoted in an unsent chat message, numbered as in the message.
export interface PdfComment { id: string; page: number; rects: Rect[]; number: number }
interface Selection { page: number; rects: Rect[]; quote: string; handles?: { from: [number, number, number]; to: [number, number, number] } }
// What a tool marks: selected text, a region, or a point (a small box quoted
// by the line at or beside it, with the word clicked and the words before it
// on that line).
export interface Target { page: number; rect: Rect; rects: Rect[]; quote: string; point?: boolean; word?: { text: string; context: string } }
// A passage the viewer's owner is working on, marked on its page.
export interface PdfPassage { page: number; marks: Rect[] }
const unit = (value: number) => Math.min(1, Math.max(0, value));
const percent = ([x0, y0, x1, y1]: Rect): React.CSSProperties => ({ left: `${x0 * 100}%`, top: `${y0 * 100}%`, width: `${(x1 - x0) * 100}%`, height: `${(y1 - y0) * 100}%` });
const bounds = (rects: Rect[]): Rect => [Math.min(...rects.map(r => r[0])), Math.min(...rects.map(r => r[1])), Math.max(...rects.map(r => r[2])), Math.max(...rects.map(r => r[3]))];
const center = (rect: Rect): React.CSSProperties => ({ left: `${(rect[0] + rect[2]) * 50}%`, top: `${(rect[1] + rect[3]) * 50}%` });
const typing = (target: EventTarget | null) => target instanceof Element && Boolean(target.closest('input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="combobox"]'));

// Two readers can share a comparison dialog. Its shortcuts belong to the
// focused reader; a nested dialog, such as the crop editor, keeps its own.
function dialogOwnsKeys(root: HTMLElement | null) {
  if (!document.querySelector('dialog[open]')) return false;
  const focus = document.activeElement, owner = root?.closest('dialog[open]');
  return !owner || !root?.contains(focus) || owner !== focus?.closest('dialog[open]');
}

const BLOCKING_OVERLAY_SELECTOR = '[aria-modal="true"], .stamp-wheel-overlay, .pdf-anchors-menu[data-open]';
const POPOVER_OVERLAY_SELECTOR = '[popover]:popover-open:not(.rail-tip):not([role="tooltip"])';

// Pointer navigation (mouse side buttons / desktop app-command) follows the
// hovered reader, including an unfocused sibling pane inside a comparison
// dialog, while yielding to any modal dialog, menu, popover or wheel above it.
function overlayBlocksReader(root: HTMLElement | null) {
  if (!root) return true;
  for (const dialog of document.querySelectorAll('dialog[open]')) {
    if (!dialog.contains(root)) return true;
  }
  for (const overlay of document.querySelectorAll(BLOCKING_OVERLAY_SELECTOR)) {
    if (!overlay.contains(root)) return true;
  }
  if ('popover' in HTMLElement.prototype) {
    for (const overlay of document.querySelectorAll(POPOVER_OVERLAY_SELECTOR)) {
      if (!overlay.contains(root)) return true;
    }
  }
  return false;
}

function closeDocument(task?: PDFDocumentLoadingTask) {
  void task?.destroy().catch(failure => console.error('Unable to close PDF', failure));
}

// A point is a small box where the author clicked. Its quote is the line of
// text at or beside it, with ‸ where the point falls, so the agent can find it.
function pointAt(pageDiv: HTMLElement, clientX: number, clientY: number): Target | null {
  if (!pageDiv.isConnected) return null;
  const frame = originalPageRect(pageDiv);
  if (frame.width <= 0 || frame.height <= 0) return null;
  const pageNumber = Number(pageDiv.dataset.pageNumber);
  if (!Number.isInteger(pageNumber) || pageNumber < 1) return null;
  const x = unit((clientX - frame.left) / frame.width), y = unit((clientY - frame.top) / frame.height);
  const words = Array.from(pageDiv.querySelectorAll<HTMLElement>('.textLayer span')).filter(span => !span.firstElementChild && span.textContent?.trim()).map(span => {
    const box = span.getBoundingClientRect();
    return { span, text: span.textContent!.trim(), left: (box.left - frame.left) / frame.width, right: (box.right - frame.left) / frame.width, top: (box.top - frame.top) / frame.height, bottom: (box.bottom - frame.top) / frame.height };
  }).filter(word => word.bottom > word.top);
  // Prefer the line the point is on over a word straight above or below it.
  let nearest: typeof words[number] | undefined, distance = Infinity;
  for (const word of words) {
    const dy = y < word.top ? word.top - y : y > word.bottom ? y - word.bottom : 0, dx = x < word.left ? word.left - x : x > word.right ? x - word.right : 0;
    if (dy * 4 + dx < distance) { distance = dy * 4 + dx; nearest = word; }
  }
  let quote = '', word: Target['word'];
  if (nearest && distance < 0.12) {
    const middle = (nearest.top + nearest.bottom) / 2, height = nearest.bottom - nearest.top;
    const line = words.filter(word => Math.abs((word.top + word.bottom) / 2 - middle) < height / 2).sort((a, b) => a.left - b.left);
    quote = [...line.filter(word => (word.left + word.right) / 2 < x).map(word => word.text), '‸', ...line.filter(word => (word.left + word.right) / 2 >= x).map(word => word.text)].join(' ');
    const away = (word: typeof line[number]) => x < word.left ? word.left - x : x > word.right ? x - word.right : 0;
    const clicked = line.reduce((best, word) => away(word) < away(best) ? word : best, line[0]);
    if (clicked) {
      const context = line.slice(0, line.indexOf(clicked)).map(word => word.text).join(' ');
      word = { text: clicked.text, context };
      // Without the server's word boxes, one PDF.js span can cover several
      // source lines. Use the word under the pointer to choose the right one.
      const node = clicked.span.firstChild;
      if (isPlayground && node instanceof Text && /\s/.test(clicked.text)) {
        const range = new Range();
        for (const match of node.data.matchAll(/\S+/g)) {
          range.setStart(node, match.index);
          range.setEnd(node, match.index + match[0].length);
          word = { text: match[0], context: context + ' ' + node.data.slice(0, match.index) };
          if (range.getBoundingClientRect().right >= clientX) break;
        }
      }
    }
  }
  return { page: pageNumber - 1, rect: [Math.max(0, x - 0.006), Math.max(0, y - 0.004), Math.min(1, x + 0.006), Math.min(1, y + 0.004)], rects: [], quote, point: true, ...(word ? { word } : {}) };
}

// A note covers whole words: a drag that starts or ends inside a word takes
// all of it, so the quote is readable and the highlight matches it. Only a
// boundary that cuts through a word widens; one already beside a word (the
// browser often ends a drag at the start of the next word) stays. Returns the
// widened range and the word pieces it added at each end.
function wholeWords(selected: Range) {
  const range = selected.cloneRange(), letter = /[\p{L}\p{N}]/u, start = range.startContainer, end = range.endContainer;
  let before = '', after = '';
  if (start.nodeType === Node.TEXT_NODE) {
    const text = start.textContent || ''; let at = range.startOffset;
    if (letter.test(text[at] || '')) while (at > 0 && letter.test(text[at - 1])) at--;
    before = text.slice(at, range.startOffset); range.setStart(start, at);
  }
  if (end.nodeType === Node.TEXT_NODE) {
    const text = end.textContent || ''; let at = range.endOffset;
    if (at > 0 && letter.test(text[at - 1])) while (at < text.length && letter.test(text[at])) at++;
    after = text.slice(range.endOffset, at); range.setEnd(end, at);
  }
  return { range, before, after };
}

// pdf.js lays each line of text out as one run in a stand-in font, which
// drifts from the printed words mid-line, so a drag selects other words than
// the ones under the pointer. The server reads each word's printed place from
// the PDF; selection and search use one run per word from it, placed on the
// word's baseline, and fall back to pdf.js's own text if that is unavailable.
type Words = { words: [string, number, number, number, number, number][] };
function exactText(document: PDFDocumentProxy, source: string) {
  const getPage = document.getPage.bind(document), pages = new Map<number, Promise<PDFPageProxy>>();
  document.getPage = (number: number) => {
    if (!pages.has(number)) pages.set(number, getPage(number).then(page => {
      if (page.rotate % 360 !== 0) return page;
      const own = page.streamTextContent.bind(page);
      let exact: Promise<ReturnType<typeof textContent> | null> | null = null;
      const content = () => exact ??= fetch(`${source}&page=${number - 1}`).then(response => response.ok ? response.json() : null).then((data: Words | null) => data ? textContent(data, page.view) : null, () => null);
      // pdf.js's getTextContent reads this stream, so it gets the word places
      // too. Without them the stream falls back to pdf.js's own stream: its
      // getTextContent would read this one again, forever, and freeze the tab.
      page.streamTextContent = ((params?: Parameters<PDFPageProxy['streamTextContent']>[0]) => {
        let fallback: ReadableStreamDefaultReader | null = null;
        return new ReadableStream({
          async pull(controller) {
            if (!fallback) {
              const words = await content();
              if (words) { controller.enqueue(words); controller.close(); return; }
              fallback = own(params).getReader();
            }
            const chunk = await fallback.read();
            if (chunk.done) controller.close(); else controller.enqueue(chunk.value);
          },
          cancel: reason => fallback?.cancel(reason),
        });
      }) as PDFPageProxy['streamTextContent'];
      return page;
    }));
    return pages.get(number)!;
  };
}
// A word followed by another on its line carries the space and reaches the
// next word's start, so a drag can begin in the gap between words.
function textContent({ words }: Words, view: number[]) {
  const items = words.map(([str, left, baseline, size, width, eol], index) => {
    const next = words[index + 1], joined = !eol && next && next[1] > left;
    return { str: joined ? str + ' ' : str, dir: 'ltr', width: joined ? next[1] - left : width, height: size, transform: [size, 0, 0, size, view[0] + left, view[3] - baseline], fontName: 'exact', hasEOL: Boolean(eol) };
  });
  return { items, styles: { exact: { fontFamily: 'serif', ascent: 0.8, descent: -0.2, vertical: false } }, lang: null };
}

// A pdf.js viewer that behaves like a local PDF reader: continuous pages,
// crisp zoom, selectable text, search, links and bookmarks. Notes live in a
// layer above each page; pdf.js clears unknown children when it redraws a
// page, so each layer is re-attached after rendering.
export interface PdfHistoryActions {
  canUndo: boolean; canRedo: boolean;
  undo: () => void; redo: () => void;
}

/** The first page of a PDF, drawn small, as a reference manager shows a
 * work on its shelf. Decorative: the work's title says what it is. */
/** A page of a PDF drawn small: the first by default, with the given marks
 * on it. Lazy thumbnails wait until they scroll into view. */
export function PdfThumbnail({ url, width, page: number = 1, marks, lazy }: { url: string; width: number; page?: number; marks?: Rect[]; lazy?: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null), [failed, setFailed] = useState(false), [visible, setVisible] = useState(!lazy);
  useEffect(() => {
    if (visible || !canvas.current) return;
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) { setVisible(true); observer.disconnect(); } }, { rootMargin: '200px' });
    observer.observe(canvas.current);
    return () => observer.disconnect();
  }, [visible]);
  useEffect(() => {
    if (!visible) return;
    let cancelled = false, render: { cancel(): void } | undefined;
    const task = pdfjs.getDocument({ url, ...PDF_LOAD_OPTIONS, BinaryDataFactory: CMapData });
    void (async () => {
      const page = await (await task.promise).getPage(number), element = canvas.current;
      if (cancelled || !element) return;
      const ratio = window.devicePixelRatio || 1, base = page.getViewport({ scale: 1 }), viewport = page.getViewport({ scale: width / base.width * ratio });
      element.width = Math.round(viewport.width); element.height = Math.round(viewport.height);
      element.style.aspectRatio = `${base.width} / ${base.height}`;
      const drawing = page.render({ canvas: element, canvasContext: element.getContext('2d')!, viewport });
      render = drawing;
      await drawing.promise;
    })().catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; render?.cancel(); void task.destroy(); };
  }, [url, width, number, visible]);
  if (failed) return null;
  const drawn = <canvas ref={canvas} className="pdf-thumbnail" style={{ width, aspectRatio: '612 / 792' }} aria-hidden="true"/>;
  return marks?.length ? <span className="pdf-thumbnail-marked" style={{ width }}>{drawn}{marks.map((rect, index) => <span key={index} className="pdf-thumbnail-mark" style={percent(rect)}/>)}</span> : drawn;
}

export const PdfView = forwardRef<PdfHandle, {
  readOnly?: boolean;
  inFlightMarks?: InFlightMark[]; onOpenTask?: (id: string) => void;
  group?: NoteGroup | null; onGroupChange?: (group: NoteGroup | null) => void; markingDisabled?: boolean;
  url: string; words?: string; notes: { note: Annotation; number: number }[]; active: string; region: boolean; setRegion: (on: boolean) => void;
  /** Describes an immutable PDF URL and the compilation problems belonging to it. */
  sourceInfo?: string;
  /** The build `url` shows; new marks name the build whose pages they were made on. */
  pdfKey?: string;
  /** `notes` span builds, each naming the build it was made on in `key`;
   *  the reader shows those of the build on screen, also while a replacement
   *  downloads or after it fails. */
  keyedNotes?: boolean; revealNote?: string; onNoteShown?: (id: string) => void;
  /** Text retained after a comparison changed, to be placed at a newly chosen passage. */
  recoveredDraft?: { text: string; placed: () => void };
  /** Source binding is available for a live manuscript; task PDFs are immutable snapshots. */
  anchorApi?: (action: 'capture' | 'resolve', body: unknown) => Promise<any>;
  onCreate: (page: number, rect: Rect, rects: Rect[], quote: string, comment: string, group?: NoteGroup, options?: { reveal?: boolean; quote?: boolean; kind?: MarkKind; stamp?: string; key?: string }) => Promise<void>;
  onSelect: (note: Annotation) => void; outline: OutlineItem[]; section: number;
  noteActions?: PdfNoteActions; onDeselect?: () => void;
  history?: PdfHistoryActions;
  onOutline: (items: OutlineItem[]) => void; onSection: (index: number) => void;
  lead?: ReactNode;
  tools?: ReactNode;
  /** Remembers the page and position under this name, and opens there next time. */
  place?: string;
  /** Keep reading state mounted while another workspace view is in front. */
  suspended?: boolean;
  /** Another manuscript mode is in front; keep the loaded PDF but skip fetching and hide its toolbar. */
  parked?: boolean;
  /** Offers the source tool; a click or drag with it names a passage, on the PDF named `key`. */
  onSource?: (target: Target, key?: string) => void;
  passage?: PdfPassage;
  /** In a read-only reader: offers "Comment" beside a selection; the comment,
   *  written in a popover there, goes to the chat with the passage. */
  onComment?: (target: Target, comment: string, key?: string) => void;
  /** Passages commented on in the chat's unsent message, kept marked. */
  comments?: PdfComment[];
  /** What a page shows in its margin, such as checked citations, drawn in
   *  the page's layer; with `pdfKey`, only on that build's pages. */
  margin?: (page: number) => ReactNode;
  /** Compile timing already spent before this PDF view mounted. */
  openingCompile?: { startedAt?: number; endedAt?: number };
  openingStartedAt?: number;
}>(function PdfView(props, ref) {
  const latest = useRef(props); latest.current = props;
  const root = useRef<HTMLDivElement>(null), container = useRef<HTMLDivElement>(null), inner = useRef<HTMLDivElement>(null), findInput = useRef<HTMLInputElement>(null);
  const anchorControls = useRef<PdfAnchorsHandle>(null), railControls = useRef<PdfToolRailHandle>(null);
  const tools = useRef<{ bus: EventBus; links: PDFLinkService; find: PDFFindController; viewer: PDFViewer; cropTo: (crop: PdfCrop) => void } | null>(null);
  const [crop, setCrop] = useState(() => readPdfCrop(props.place)), cropRef = useRef(crop);
  const [cropping, setCropping] = useState(false);
  const loaded = useRef<PDFDocumentProxy | null>(null), restore = useRef<{ scale: string; top: number; left: number } | null>(null);
  const layerMap = useRef(new Map<number, HTMLElement>());
  const [layers, setLayers] = useState(new Map<number, HTMLElement>());
  const [, relayoutTags] = useState(0);
  // pdf.js resizes page layers after its scale event. Recalculate marker
  // positions from their final dimensions, including phone rotation.
  useEffect(() => {
    const observer = new ResizeObserver(() => relayoutTags(value => value + 1));
    // Read the live map so long-lived viewer callbacks sharing this render's
    // scope cannot retain old page portals through the layers snapshot.
    for (const layer of layerMap.current.values()) observer.observe(layer);
    return () => observer.disconnect();
  }, [layers]);
  const [pages, setPages] = useState(0), [page, setPage] = useState(1);
  const [zoom, setZoom] = useState({ value: 'page-width', scale: 1 });
  // True only after the reader deliberately pinches/wheels in this session;
  // a numeric scale without it is restored state and must not crop a phone.
  const sessionZoom = useRef(false);
  const [loading, setLoading] = useState(true), [error, setError] = useState('');
  const openingStart = useRef(Date.now());
  const [opening, setOpening] = useState<{ active?: 'download' | 'render'; downloadStart: number; downloadEnd?: number; renderStart?: number; renderEnd?: number; loaded?: number; total?: number } | null>(null);
  const [findOpen, setFindOpen] = useState(false), [query, setQuery] = useState(''), [matches, setMatches] = useState({ current: 0, total: 0 }), [notFound, setNotFound] = useState(false);
  const queryRef = useRef(query); queryRef.current = query;
  const [selection, setSelection] = useState<Selection | null>(null);
  // A place shown from elsewhere, such as a compilation problem, marked briefly.
  const [flash, setFlash] = useState<{ url: string; page: number; rect: Rect; id: number } | null>(null);
  // A place asked for while a new PDF opens is shown once its pages have a size.
  const pagesReady = useRef(false), pendingPlace = useRef<{ url: string; page: number; rect: Rect; keep?: boolean } | null>(null);
  const position = useRef<PdfPosition | null>(null);
  const jumpHistory = useRef<PdfJumpHistory>(emptyPdfHistory());
  const [jumpNav, setJumpNav] = useState({ canBack: false, canForward: false });
  const documentIdentity = useRef(pdfDocumentIdentity(props.place, props.url));
  const navigatingHistory = useRef(false);
  const pendingFindOrigin = useRef<PdfPosition | null>(null);
  const findGeneration = useRef<number | null>(null);
  const explicitLinkPage = useRef(false);
  const pendingSmoothTarget = useRef<PdfPosition | null>(null);
  const smoothTargetTimer = useRef<number | undefined>(undefined);
  const navGeneration = useRef(0);
  const [anchorsReady, setAnchorsReady] = useState(false);
  const [editing, setEditing] = useState<(Target & { actionPoint?: { x: number; y: number }; key?: string }) | null>(null), editingRef = useRef(editing); editingRef.current = editing;
  // A recompiled manuscript waits while a note is being written: replacing the
  // pages would close the card and lose its place. The pages on screen, their
  // notes and their key stay together until the card closes.
  const [shown, setShown] = useState<{ url: string; words?: string; key?: string; errors?: string[] }>({ url: props.url, words: props.words, key: props.pdfKey }), shownRef = useRef(shown); shownRef.current = shown;
  const heldNotes = useRef(props.notes), held = shown.url !== props.url;
  if (!held) heldNotes.current = props.notes;
  const shownNotes = useMemo(() => props.keyedNotes ? props.notes.flatMap(entry => {
    if (entry.note.key === (shown.key ?? '')) return [entry];
    const previous = held ? heldNotes.current.find(old => old.note.id === entry.note.id && old.note.key === shown.key) : undefined;
    return previous ? [{ ...entry, note: { ...entry.note, key: previous.note.key, page: previous.note.page, rect: previous.note.rect, rects: previous.note.rects } }] : [];
  }) : null, [props.keyedNotes, props.notes, shown.key, held]);
  const notes = shownNotes ?? (held ? heldNotes.current : props.notes), notesRef = useRef(notes); notesRef.current = notes;
  const heldInFlight = useRef<InFlightMark[]>([]);
  // Keep positions on the PDF still on screen, but update status and remove
  // delivered/deleted tasks even if the replacement PDF cannot be downloaded.
  const inFlight = (props.inFlightMarks || []).flatMap(mark => {
    const position = mark.note.key === shown.key ? mark.note : heldInFlight.current.find(old => old.note.id === mark.note.id && old.note.key === shown.key)?.note
      ?? heldNotes.current.find(old => old.note.id === mark.note.id && old.note.key === shown.key)?.note;
    return position ? [{ ...mark, note: position }] : [];
  });
  heldInFlight.current = inFlight;
  const inFlightRef = useRef(inFlight); inFlightRef.current = inFlight;
  const selectNote = (note: Annotation) => {
    const mark = inFlightRef.current.find(mark => mark.note.id === note.id);
    if (mark) latest.current.onOpenTask?.(mark.taskId); else latest.current.onSelect(note);
  };
  const picking = useRef<ReturnType<typeof touchSelection> | null>(null);
  const [draft, updateDraft] = useState<{ page: number; rect: Rect } | null>(null), draftRef = useRef(draft);
  const setDraft = (value: typeof draft) => { draftRef.current = value; updateDraft(value); };
  const origin = useRef<{ page: number; x: number; y: number; box: DOMRect } | null>(null);
  const [noteBusy, setNoteBusy] = useState(false), [noteError, setNoteError] = useState('');
  // Keep drafts available when a save fails or a blank edit is closed.
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});
  const [newNoteDraft, setNewNoteDraft] = useState('');
  const draftText = useRef(newNoteDraft); draftText.current = newNoteDraft;
  const noteCard = useRef<PdfNoteHandle>(null);
  const [dismissedNote, setDismissedNote] = useState<Annotation | null>(null);
  // The chosen tool; holding Space borrows the hand without changing it.
  const [tool, setTool] = useState<PdfTool>(props.region ? 'region' : 'select'), [spaceHand, setSpaceHand] = useState(false);
  const active: PdfTool = spaceHand ? 'hand' : tool, toolRef = useRef(active); toolRef.current = active;
  const spaceRef = useRef({ held: false, used: false }); spaceRef.current.held = spaceHand;
  // A number key keeps one quick note on the magic pen until 0 or Escape.
  const [locked, setLocked] = useState<number | null>(null), lockedRef = useRef(locked); lockedRef.current = locked;
  const [wheel, setWheel] = useState<{ x: number; y: number; target: Target; key?: string } | null>(null);
  const [markError, setMarkError] = useState(''), pressed = useRef({ card: false });
  const stamps = useStamps(), markable = !props.readOnly;
  // The magic pen fetches this person's quick notes the first time it is
  // picked; a lock on a slot that no longer exists ends.
  useEffect(() => { if (tool === 'magic') loadStamps(); }, [tool]);
  useEffect(() => { if (locked !== null && !stamps[locked]) setLocked(null); }, [stamps, locked]);
  // Color groups belong to the note and region tools, like a brush's color.
  const groupFor = (tool: PdfTool) => tool === 'note' || tool === 'region' ? latest.current.group || null : null;
  useEffect(() => { setTool(current => props.region ? 'region' : current === 'region' ? 'select' : current); }, [props.region]);
  useEffect(() => { if (!markError) return; const timer = setTimeout(() => setMarkError(''), 6000); return () => clearTimeout(timer); }, [markError]);
  const suggestions = notes.filter(({ note }) => note.aiReview && hasPdfAnchor(note)).sort((a, b) => a.note.page - b.note.page || a.note.rect[1] - b.note.rect[1] || a.note.rect[0] - b.note.rect[0]);
  const suggestionIndex = suggestions.findIndex(({ note }) => note.id === props.active);
  const activeSuggestion = suggestions[suggestionIndex];
  const personal = notes.filter(({ note }) => !note.aiReview && hasPdfAnchor(note)).sort((a, b) => a.note.page - b.note.page || a.note.rect[1] - b.note.rect[1]);
  const personalIndex = personal.findIndex(({ note }) => note.id === props.active);
  const activeNote = activeSuggestion || personal[personalIndex];
  const noteIndex = activeSuggestion ? suggestionIndex : personalIndex, peers = activeSuggestion ? suggestions : personal;
  const noteLocked = noteBusy || Boolean(props.noteActions?.disabled);
  const onNoteBusy = props.noteActions?.onBusy;
  useEffect(() => { onNoteBusy?.(noteBusy); return () => onNoteBusy?.(false); }, [noteBusy, onNoteBusy]);
  useEffect(() => { setNoteError(''); }, [props.active]);
  useEffect(() => { if (dismissedNote && notes.some(({ note }) => note.id === dismissedNote.id)) setDismissedNote(null); }, [notes, dismissedNote]);
  function closeNote(restoreFocus = true) {
    if (latest.current.active !== props.active) return;
    const tag = container.current?.querySelector<HTMLButtonElement>(`.note-tag[data-note="${props.active}"]`);
    props.onDeselect?.(); if (restoreFocus) (tag || container.current)?.focus({ preventScroll: true });
  }
  function adjacentNote(direction: -1 | 1) {
    const next = peers[noteIndex + direction];
    if (!next || noteLocked) return;
    // The next card may still be offscreen during a cross-page scroll. Keep
    // focus in the PDF so repeated arrow keys continue to reach the viewer.
    container.current?.focus({ preventScroll: true });
    props.onSelect(next.note);
  }
  async function dismissNote(note: Annotation) {
    if (!props.noteActions || noteLocked) return;
    setNoteBusy(true); setNoteError('');
    try { await props.noteActions.remove(note); setDismissedNote(note); if (latest.current.active === note.id) latest.current.onDeselect?.(); }
    catch (error) { setNoteError(error instanceof Error ? error.message : String(error)); }
    finally { setNoteBusy(false); }
  }
  async function restoreNote() {
    if (!props.noteActions || !dismissedNote || noteLocked) return;
    setNoteBusy(true); setNoteError('');
    try { await props.noteActions.restore(dismissedNote); setDismissedNote(null); }
    catch (error) { setNoteError(error instanceof Error ? error.message : String(error)); }
    finally { setNoteBusy(false); }
  }

  async function copyNote(note: Annotation) {
    if (!props.noteActions?.copy || noteLocked) return;
    setNoteBusy(true); setNoteError('');
    try { await props.noteActions.copy(note); }
    catch (error) { setNoteError(error instanceof Error ? error.message : String(error)); }
    finally { setNoteBusy(false); }
  }

  function clearSmoothTarget() {
    pendingSmoothTarget.current = null;
    if (smoothTargetTimer.current !== undefined) { clearTimeout(smoothTargetTimer.current); smoothTargetTimer.current = undefined; }
  }
  function trackSmoothTarget(target: PdfPosition | null) {
    clearSmoothTarget();
    if (!target) return;
    pendingSmoothTarget.current = target;
    smoothTargetTimer.current = window.setTimeout(() => { smoothTargetTimer.current = undefined; pendingSmoothTarget.current = null; }, 1200);
  }
  function startNavigation(): number {
    pendingFindOrigin.current = null;
    clearSmoothTarget();
    return ++navGeneration.current;
  }
  function capturePosition(): PdfPosition | null {
    if (!container.current?.clientHeight) return null;
    tools.current?.viewer.update();
    return position.current ? { ...position.current } : null;
  }
  function setJumpHistory(next: PdfJumpHistory) {
    jumpHistory.current = next;
    const canBack = next.back.length > 0, canForward = next.forward.length > 0;
    setJumpNav(current => current.canBack === canBack && current.canForward === canForward ? current : { canBack, canForward });
  }
  function jumpThreshold(): number {
    const box = container.current, viewer = tools.current?.viewer;
    return jumpThresholdForViewport(box?.clientHeight ?? 0, viewer?.currentScale ?? 1);
  }
  function recordJump(from: PdfPosition | null | undefined, to: PdfPosition | null | undefined, explicit = false): boolean {
    if (navigatingHistory.current || !pagesReady.current) return false;
    const next = recordPdfJump(jumpHistory.current, from, to, { threshold: jumpThreshold(), explicit });
    if (next === jumpHistory.current) return false;
    setJumpHistory(next);
    return true;
  }
  function recordJumpFrom(from: PdfPosition | null | undefined): boolean {
    if (!from) return false;
    return recordJump(from, capturePosition());
  }
  function navigateFrom(from: PdfPosition | null, move: () => void) {
    const origin = from ?? capturePosition();
    move();
    recordJump(origin, capturePosition(), true);
  }
  function navigate(move: () => void) {
    startNavigation();
    navigateFrom(capturePosition(), move);
  }
  function clampedScrollPosition(box: HTMLElement, targetTop: number, targetLeft: number): { top: number; left: number } {
    const maxTop = Math.max(0, box.scrollHeight - box.clientHeight);
    const maxLeft = Math.max(0, box.scrollWidth - box.clientWidth);
    return {
      top: Math.min(maxTop, Math.max(0, targetTop)),
      left: Math.min(maxLeft, Math.max(0, targetLeft)),
    };
  }
  function positionForScrollTarget(pageIndex: number, targetTop: number, targetLeft: number, box: HTMLElement, from: PdfPosition): PdfPosition {
    const clamped = clampedScrollPosition(box, targetTop, targetLeft);
    const thresholdPx = box.clientHeight * 0.25;
    if (Math.abs(clamped.top - box.scrollTop) <= thresholdPx && Math.abs(clamped.left - box.scrollLeft) <= thresholdPx) {
      return from;
    }
    const view = tools.current?.viewer.getPageView(pageIndex);
    const div = view?.div;
    const viewport = view?.pdfPage && fullPageViewport(view.pdfPage, { scale: view.viewport.scale, rotation: view.viewport.rotation });
    if (!div || !viewport) return { page: pageIndex + 1, left: from.left, top: 0 };
    const pageBox = originalPageRect(div, cropRef.current), boxRect = box.getBoundingClientRect();
    const vx = boxRect.left - pageBox.left + (clamped.left - box.scrollLeft);
    const vy = boxRect.top - pageBox.top + (clamped.top - box.scrollTop);
    const [left, top] = viewport.convertToPdfPoint(vx, vy);
    return { page: pageIndex + 1, left, top };
  }
  const anchorTarget = useRef<{ position: PdfPosition; reading: PdfPosition; target: Target; key?: string } | null>(null);
  function prepareAnchor() {
    anchorTarget.current = null;
    const position = capturePosition(), box = container.current?.getBoundingClientRect();
    if (!position || !box) return;
    let target = selection ? selected(selection) : null;
    if (!target) {
      // Bind the first readable line near the top of the viewport. A margin or
      // page-number click would otherwise make SyncTeX choose unrelated source.
      const word = Array.from(container.current!.querySelectorAll<HTMLElement>('.textLayer span')).find(span => {
        const rect = span.getBoundingClientRect(), page = span.closest('.page')!.getBoundingClientRect();
        const x = (rect.left + rect.right) / 2, y = (rect.top + rect.bottom) / 2;
        return !span.firstElementChild && span.textContent?.trim() && !/^\d+$/.test(span.textContent.trim()) && rect.top >= box.top + 24 && rect.bottom <= box.bottom && rect.right > box.left && rect.left < box.right
          && x >= page.left && x <= page.right && y >= page.top && y <= page.bottom;
      });
      if (word) {
        const rect = word.getBoundingClientRect();
        target = pointAt(word.closest<HTMLElement>('.page')!, (rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2);
      }
    }
    if (target) {
      const reading = { ...position };
      // A viewport can start in the blank tail of the previous page. Name
      // the page containing the source passage, not that preceding margin.
      if (target.page + 1 !== position.page) {
        const view = tools.current?.viewer.getPageView(target.page);
        const viewport = view?.pdfPage && fullPageViewport(view.pdfPage, { scale: view.viewport.scale, rotation: view.viewport.rotation });
        if (viewport) {
          const [left, top] = viewport.convertToPdfPoint(target.rect[0] * viewport.width, Math.max(0, target.rect[1] * viewport.height - 24));
          Object.assign(position, { page: target.page + 1, left, top });
        }
      }
      anchorTarget.current = { position, reading, target, key: shownRef.current.key };
    }
  }
  async function captureAnchor(): Promise<Omit<PdfAnchor, 'id' | 'name'> | null> {
    if (!props.anchorApi) return capturePosition();
    const current = capturePosition(), prepared = anchorTarget.current;
    if (!prepared || prepared.key !== shownRef.current.key || !current || prepared.reading.page !== current.page || prepared.reading.left !== current.left || prepared.reading.top !== current.top) prepareAnchor();
    const captured = anchorTarget.current;
    if (!captured?.key) throw new Error(t('No source was found here. Click a line of text instead.'));
    const { source } = await props.anchorApi('capture', { ...captured.target, key: captured.key });
    if (!source) throw new Error(t('No source was found here. Click a line of text instead.'));
    return { ...captured.position, source, key: captured.key };
  }
  async function resolveAnchors(anchors: PdfAnchor[]) {
    const doc = loaded.current, key = shownRef.current.key;
    const results: { id: string; place: SourcePlace | null }[] = await props.anchorApi!('resolve', { key, anchors: anchors.map(anchor => ({ id: anchor.id, source: anchor.source, near: Math.max(0, (anchor.page ?? 1) - 1) })) });
    return Promise.all(results.map(async ({ id, place }) => {
      if (!place || !doc || place.page < 0 || place.page >= doc.numPages) return { id, position: null };
      const page = await doc.getPage(place.page + 1), viewport = fullPageViewport(page, { scale: 1 });
      const [left, top] = viewport.convertToPdfPoint(place.rect[0] * viewport.width, Math.max(0, place.rect[1] * viewport.height - 24));
      return { id, position: { page: place.page + 1, left, top } };
    }));
  }
  function restorePosition(target: PdfPosition) {
    const viewer = tools.current?.viewer;
    if (!viewer || !viewer.pagesCount) return;
    const pageNumber = Math.min(viewer.pagesCount, Math.max(1, target.page));
    viewer.scrollPageIntoView({ pageNumber, destArray: [null, { name: 'XYZ' }, target.left, target.top, null], allowNegativeOffset: !isCropped(cropRef.current) });
  }
  function travel(direction: 'back' | 'forward'): boolean {
    if (!pagesReady.current || !tools.current) return false;
    const hasEntries = direction === 'back' ? jumpHistory.current.back.length > 0 : jumpHistory.current.forward.length > 0;
    if (!hasEntries) return false;
    const smoothTarget = pendingSmoothTarget.current;
    const current = smoothTarget ?? capturePosition();
    const pageCount = loaded.current?.numPages ?? tools.current.viewer.pagesCount;
    const stepped = stepPdfHistory(jumpHistory.current, direction, current, { pageCount, threshold: jumpThreshold() });
    if (!stepped) {
      setJumpHistory(direction === 'back'
        ? { ...jumpHistory.current, back: [] }
        : { ...jumpHistory.current, forward: [] });
      return false;
    }
    startNavigation();
    if (container.current) container.current.scrollTo({ top: container.current.scrollTop, left: container.current.scrollLeft, behavior: 'instant' });
    setJumpHistory(stepped.history);
    navigatingHistory.current = true;
    try { restorePosition(stepped.target); }
    finally { navigatingHistory.current = false; }
    container.current?.focus({ preventScroll: true });
    return true;
  }
  function revealPlace(page: number, rect: Rect, options?: { keep?: boolean }, recordHistory = true) {
    const div = tools.current?.viewer.getPageView(page)?.div, box = container.current;
    if (!div || !box) return;
    const pageBox = originalPageRect(div, cropRef.current), view = box.getBoundingClientRect();
    const visible = pageBox.top + rect[1] * pageBox.height >= view.top + 8 && pageBox.top + rect[3] * pageBox.height <= view.bottom - 8;
    if (options?.keep && visible) { setFlash({ url: shownRef.current.url, page, rect, id: Date.now() }); return; }
    startNavigation();
    const from = recordHistory ? capturePosition() : null;
    const top = box.scrollTop + pageBox.top - view.top + rect[1] * pageBox.height - box.clientHeight / 3;
    const middle = box.scrollLeft + pageBox.left - view.left + (rect[0] + rect[2]) / 2 * pageBox.width - box.clientWidth / 2;
    const targetLeft = box.scrollWidth > box.clientWidth ? middle : box.scrollLeft;
    const clamped = clampedScrollPosition(box, top, targetLeft);
    const instant = Math.abs(clamped.top - box.scrollTop) > box.clientHeight * 2;
    const smoothTarget = from && !instant ? positionForScrollTarget(page, top, targetLeft, box, from) : null;
    // A far jump lands at once, so the mark is still showing on arrival.
    box.scrollTo({ top, left: targetLeft, behavior: instant ? 'instant' : 'smooth' });
    if (from) {
      if (instant) recordJumpFrom(from);
      else if (recordJump(from, smoothTarget)) trackSmoothTarget(smoothTarget);
    }
    setFlash({ url: shownRef.current.url, page, rect, id: Date.now() });
  }
  const historyApiRef = useRef({ startNavigation, capturePosition, navigate, navigateFrom, recordJump, recordJumpFrom, positionForScrollTarget, trackSmoothTarget, travel, revealPlace });
  historyApiRef.current = { startNavigation, capturePosition, navigate, navigateFrom, recordJump, recordJumpFrom, positionForScrollTarget, trackSmoothTarget, travel, revealPlace };
  const handle = useRef<PdfHandle | null>(null);
  useImperativeHandle(ref, () => handle.current = ({
    async save() { return await noteCard.current?.save() ?? true; },
    takeNewNoteDraft() {
      if (!editingRef.current) return null;
      editingRef.current = null; setEditing(null);
      return draftText.current;
    },
    focus() { container.current?.focus({ preventScroll: true }); },
    fitWidth() { sessionZoom.current = false; const viewer = tools.current?.viewer; if (viewer && viewer.currentScaleValue !== 'page-width') viewer.currentScaleValue = 'page-width'; },
    // Scroll to the section without pdf.js's link service, which focuses the
    // page's text layer the next time that page renders, possibly long after,
    // taking focus from wherever the author is by then.
    goTo(item) {
      latest.current.onSection(latest.current.outline.indexOf(item));
      void (async () => {
        const viewer = tools.current?.viewer, doc = viewer?.pdfDocument;
        if (!viewer || !doc) return;
        const generation = historyApiRef.current.startNavigation();
        const from = historyApiRef.current.capturePosition();
        const dest = typeof item.dest === 'string' ? await doc.getDestination(item.dest) : item.dest as unknown[] | null;
        const ref = Array.isArray(dest) ? dest[0] : null;
        const index = ref && typeof ref === 'object' ? await doc.getPageIndex(ref as Parameters<typeof doc.getPageIndex>[0]) : Number.isInteger(ref) ? ref as number : -1;
        if (index < 0 || viewer.pdfDocument !== doc || navGeneration.current !== generation) return;
        historyApiRef.current.navigateFrom(from, () => viewer.scrollPageIntoView({ pageNumber: index + 1, destArray: dest as unknown[] }));
        container.current?.focus({ preventScroll: true });
      })().catch(() => { /* A broken outline entry stays where it is. */ });
    },
    goToNote(note) {
      if (!hasPdfAnchor(note)) return;
      const div = tools.current?.viewer.getPageView(note.page)?.div, box = container.current;
      if (!div || !box) return;
      historyApiRef.current.startNavigation();
      const from = historyApiRef.current.capturePosition();
      const frame = originalPageRect(div, cropRef.current);
      const targetTop = box.scrollTop + frame.top - box.getBoundingClientRect().top + note.rect[1] * frame.height - 96;
      const target = from ? historyApiRef.current.positionForScrollTarget(note.page, targetTop, box.scrollLeft, box, from) : null;
      box.scrollTo({ top: targetTop, behavior: 'smooth' });
      if (from && historyApiRef.current.recordJump(from, target)) historyApiRef.current.trackSmoothTarget(target);
      box.focus({ preventScroll: true });
    },
    showPlace(page, rect, options) {
      const { url } = latest.current;
      if (!pagesReady.current || shownRef.current.url !== url) { pendingPlace.current = { url, page, rect, ...options }; return; }
      historyApiRef.current.revealPlace(page, rect, options, true);
    },
  }), []);
  useEffect(() => {
    if (!props.revealNote || props.active !== props.revealNote || !anchorsReady || loading || shown.url !== props.url) return;
    const note = notes.find(entry => entry.note.id === props.revealNote && entry.note.key === props.pdfKey)?.note;
    if (note && handle.current) { if (hasPdfAnchor(note)) handle.current.showPlace(note.page, note.rect); props.onNoteShown?.(note.id); }
  }, [props.revealNote, props.onNoteShown, props.active, props.pdfKey, props.url, shown.url, notes, anchorsReady, loading]);
  useEffect(() => {
    if (!flash) return;
    const timer = setTimeout(() => setFlash(current => current?.id === flash.id ? null : current), 2400);
    return () => clearTimeout(timer);
  }, [flash]);

  useEffect(() => {
    const box = container.current!, bus = new EventBus(), lifetime = new AbortController();
    const links = new PDFLinkService({ eventBus: bus, externalLinkTarget: LinkTarget.BLANK, externalLinkRel: 'noopener noreferrer' });
    const find = new PDFFindController({ eventBus: bus, linkService: links });
    // Papilot owns notes and clipboard attachments. The built-in PDF editor
    // installs document-wide paste/drop handlers even in its default NONE mode.
    // PDF.js 6 accepts abortSignal at runtime but omits it from its option type.
    const viewerOptions = { container: box, viewer: inner.current!, eventBus: bus, linkService: links, findController: find, removePageBorders: true, annotationMode: pdfjs.AnnotationMode.ENABLE,
      annotationEditorMode: pdfjs.AnnotationEditorType.DISABLE, enableSelectionRendering: false, maxCanvasPixels: 2_000_000, abortSignal: lifetime.signal };
    const viewer = new PDFViewer(viewerOptions);
    links.setViewer(viewer);
    // Geometry-only diagnostics (no paper content), off unless the server
    // opted in with PAPILOT_CLIENT_DIAGNOSTICS=1: a cropped phone reader
    // that simulation cannot reproduce reports its real measurements, so the
    // next fix is based on the device's numbers instead of a guess.
    let reported = '';
    const reportGeometry = (event: string) => {
      if (!clientDiagnosticsOn()) return;
      const page = viewer.pagesCount ? viewer.getPageView(Math.max(0, viewer.currentPageNumber - 1))?.div : undefined;
      const size = (element?: Element | null) => element ? { w: Math.round(element.getBoundingClientRect().width), h: Math.round(element.getBoundingClientRect().height),
        left: Math.round(element.getBoundingClientRect().left), top: Math.round(element.getBoundingClientRect().top) } : null;
      const body = { event, build: clientDiagnosticsBuild(), ua: navigator.userAgent,
        inner: [window.innerWidth, window.innerHeight], visual: window.visualViewport ? [Math.round(window.visualViewport.width), Math.round(window.visualViewport.height), window.visualViewport.scale] : null,
        dpr: window.devicePixelRatio, container: [box.clientWidth, box.clientHeight], scroll: [Math.round(box.scrollLeft), Math.round(box.scrollTop)],
        scale: viewer.currentScale, scaleValue: viewer.currentScaleValue, sessionZoom: sessionZoom.current,
        storedZoom: browserStorage.getItem(PDF_ZOOM_STORAGE), crop: cropRef.current,
        page: size(page), canvas: size(page?.querySelector('canvas')), textLayer: size(page?.querySelector('.textLayer')),
        noteLayer: size(page?.querySelector('.note-layer')), mark: size(page?.querySelector('.note-mark')), tag: size(page?.querySelector('.note-tag')) };
      const key = JSON.stringify(body);
      if (key === reported) return;
      reported = key;
      reportClientDiagnostic(body);
    };
    const settle = (event: string) => { applyPageDimensions(viewer); requestAnimationFrame(() => { applyPageDimensions(viewer); requestAnimationFrame(() => reportGeometry(event)); }); };
    bus.on('pagesinit', () => settle('pagesinit'));
    bus.on('pagerendered', () => settle('pagerendered'));
    bus.on('scalechanging', () => settle('scalechanging'));
    // pdf.js moves focus into the target page's text layer the next time that
    // page renders. For a page already on screen that happens later, on any
    // zoom or resize, and takes focus from wherever the author is typing.
    // Contents entries and links in the PDF scroll the same way, without it.
    links.goToDestination = async (dest: string | unknown[]) => {
      const document = loaded.current;
      if (!document) return;
      const generation = historyApiRef.current.startNavigation();
      const from = historyApiRef.current.capturePosition();
      const target = await resolvePdfDestination(document, dest);
      if (loaded.current !== document || navGeneration.current !== generation || !target) return;
      historyApiRef.current.navigateFrom(from, () => viewer.scrollPageIntoView({ pageNumber: target.pageNumber, destArray: target.explicit }));
    };
    const originalGoToPage = links.goToPage.bind(links);
    links.goToPage = (value: number | string) => {
      historyApiRef.current.navigate(() => {
        explicitLinkPage.current = true;
        try { originalGoToPage(value); }
        finally { explicitLinkPage.current = false; }
      });
    };
    const originalNamedAction = links.executeNamedAction.bind(links);
    links.executeNamedAction = (action: string) => {
      if (action === 'GoBack') { historyApiRef.current.travel('back'); return; }
      if (action === 'GoForward') { historyApiRef.current.travel('forward'); return; }
      if (action === 'FirstPage' || action === 'LastPage' || action === 'NextPage' || action === 'PrevPage') {
        historyApiRef.current.navigate(() => {
          explicitLinkPage.current = true;
          try { originalNamedAction(action); }
          finally { explicitLinkPage.current = false; }
        });
        return;
      }
      originalNamedAction(action);
    };
    let findSettleFrame = 0;
    const scheduleFindSettle = (origin: PdfPosition, generation: number) => {
      cancelAnimationFrame(findSettleFrame);
      findSettleFrame = requestAnimationFrame(() => {
        findSettleFrame = 0;
        if (pendingFindOrigin.current === origin && navGeneration.current === generation) {
          historyApiRef.current.recordJumpFrom(origin);
          pendingFindOrigin.current = null;
        }
      });
    };
    const pageDescriptor = Object.getOwnPropertyDescriptor(PDFLinkService.prototype, 'page');
    if (pageDescriptor?.get && pageDescriptor?.set) {
      Object.defineProperty(links, 'page', {
        configurable: true,
        get: () => pageDescriptor.get!.call(links),
        set: (value: number) => {
          if (!explicitLinkPage.current && findGeneration.current !== null && navGeneration.current !== findGeneration.current) {
            return;
          }
          const origin = pendingFindOrigin.current;
          const generation = navGeneration.current;
          pageDescriptor.set!.call(links, value);
          // Defer committing Find history until the match scroll settles so
          // temporary page-top resets during same-page Find never record a
          // spurious Back entry or clear existing Forward history.
          if (origin && !explicitLinkPage.current) {
            scheduleFindSettle(origin, generation);
          }
        },
      });
    }
    const originalScrollMatchIntoView = find.scrollMatchIntoView.bind(find);
    find.scrollMatchIntoView = (params: Parameters<PDFFindController['scrollMatchIntoView']>[0]) => {
      if (findGeneration.current !== null && navGeneration.current !== findGeneration.current) {
        return;
      }
      const matched = Boolean(params?.element && find.selected && params.pageIndex === find.selected.pageIdx && params.matchIndex === find.selected.matchIdx);
      const origin = pendingFindOrigin.current;
      const generation = navGeneration.current;
      cancelAnimationFrame(findSettleFrame);
      findSettleFrame = 0;
      originalScrollMatchIntoView(params);
      if (origin && matched) {
        if (historyApiRef.current.recordJumpFrom(origin)) {
          pendingFindOrigin.current = null;
        } else {
          scheduleFindSettle(origin, generation);
        }
      }
    };
    let location: { page: number; left: number; top: number } | undefined;
    tools.current = { bus, links, find, viewer, cropTo(next) {
      const document = loaded.current;
      if (!document || !pagesReady.current) return;
      historyApiRef.current.startNavigation();
      cropRef.current = next; setCrop(next); savePdfCrop(latest.current.place, next);
      returning = { ...(location ?? { page: viewer.currentPageNumber, left: 0, top: 0 }), scale: 'page-width' };
      restore.current = null; pagesReady.current = false;
      layerMap.current.clear(); setLayers(new Map()); setSelection(null); picking.current?.reset();
      setMatches({ current: 0, total: 0 }); setNotFound(false);
      viewer.setDocument(document);
    } };
    const attach = ({ pageNumber, source }: { pageNumber: number; source?: { div?: HTMLElement } }) => {
      const div = source?.div ?? viewer.getPageView(pageNumber - 1)?.div;
      if (!div) return;
      let layer = layerMap.current.get(pageNumber);
      if (!layer) { layer = document.createElement('div'); layer.className = 'note-layer'; layerMap.current.set(pageNumber, layer); setLayers(new Map(layerMap.current)); }
      Object.assign(layer.style, cropLayerStyle(cropRef.current));
      if (layer.parentElement !== div) div.append(layer);
      return div;
    };
    bus.on('pagerendered', attach); bus.on('textlayerrendered', attach);
    bus.on('annotationlayerrendered', (event: Parameters<typeof attach>[0]) => {
      const page: HTMLElement | undefined = attach(event);
      // PDF.js puts the underlying words in title on otherwise empty links.
      // Keep their accessible name without a browser tooltip over PdfPeek.
      for (const link of page?.querySelectorAll<HTMLAnchorElement>('.linkAnnotation[data-internal-link] a[href*="#"][title]') ?? []) {
        if (!link.hasAttribute('aria-label') && !link.hasAttribute('aria-labelledby') && !link.textContent) link.ariaLabel = link.title;
        link.removeAttribute('title');
      }
    });
    // Coming back to this PDF opens it where the author left it, as soon as
    // its pages have a size (a hidden panel has none yet).
    const place = latest.current.place;
    let returning = place ? readPlace<{ page: number; left: number; top: number; scale?: string }>(place) : undefined;
    const goBack = () => {
      if (!returning || !box.clientHeight || !viewer.pagesCount) return;
      const { page, left, top } = returning; returning = undefined;
      if (page >= 1 && page <= viewer.pagesCount) viewer.scrollPageIntoView({ pageNumber: page, destArray: [null, { name: 'XYZ' }, left, top, null], allowNegativeOffset: !isCropped(cropRef.current) });
    };
    bus.on('pagesinit', () => {
      const keep = restore.current; restore.current = null;
      if (!keep && !returning && !box.clientHeight && place) returning = readPlace(place);
      // keep is this session's own zoom across a recompile; a stored numeric
      // zoom is not restored on phone-width containers (see pdfZoom).
      const width = pdfEffectiveWidth(box.clientWidth, window.innerWidth, window.visualViewport?.width);
      viewer.currentScaleValue = keep && sessionZoom.current ? pdfZoom(keep.scale) : pdfZoom(returning?.scale || browserStorage.getItem(PDF_ZOOM_STORAGE), width);
      // Clear a trapped stored zoom so no later open can restore it.
      if (width && width <= PHONE_PDF_MAX_WIDTH) browserStorage.setItem(PDF_ZOOM_STORAGE, 'page-width');
      if (keep) { returning = undefined; box.scrollTop = keep.top; box.scrollLeft = keep.left; }
      else goBack();
      pagesReady.current = true;
      setAnchorsReady(true);
      const pending = pendingPlace.current;
      if (pending?.url !== latest.current.url) pendingPlace.current = null;
      else if (pending.url === shownRef.current.url) {
        pendingPlace.current = null;
        requestAnimationFrame(() => {
          if (pending.url === latest.current.url && !pendingPlace.current) historyApiRef.current.revealPlace(pending.page, pending.rect, { keep: pending.keep }, false);
        });
      }
    });
    bus.on('pagechanging', ({ pageNumber }: { pageNumber: number }) => { setPage(pageNumber); });
    // setDocument resets PDF.js's find controller on a crop or recompilation.
    // Wait until it is attached again before restoring the visible query.
    bus.on('pagesloaded', () => { if (queryRef.current) search(false, false, queryRef.current, false); });
    bus.on('scalechanging', ({ scale, presetValue }: { scale: number; presetValue?: string }) => {
      setZoom({ value: presetValue || String(scale), scale });
      // Phone-width pinch zoom is for this session only: persisting it would
      // reopen cropped with the zoom controls hidden (see pdfZoom).
      const width = pdfEffectiveWidth(box.clientWidth, window.innerWidth, window.visualViewport?.width);
      if (presetValue) { if (!width || width > PHONE_PDF_MAX_WIDTH || presetValue === 'page-width') browserStorage.setItem(PDF_ZOOM_STORAGE, presetValue); }
      else if (width && width > PHONE_PDF_MAX_WIDTH) browserStorage.setItem(PDF_ZOOM_STORAGE, String(Math.round(scale * 100) / 100));
    });
    // Resizing a panel does not resize the window. Reapply fit presets to the
    // viewer's actual bounds, while preserving an explicitly chosen percentage.
    let resizeFrame = 0;
    const resize = new ResizeObserver(() => {
      if (!box.clientWidth || !box.clientHeight) { if (!returning && place) returning = readPlace(place); return; }
      cancelAnimationFrame(resizeFrame);
      resizeFrame = requestAnimationFrame(() => {
        if (!viewer.pagesCount || !box.clientWidth || !box.clientHeight) return;
        // Navigation may have scrolled since PDF.js last saved its location.
        // Refresh it before fitting, which restores that saved location.
        viewer.update();
        const scale = viewer.currentScaleValue;
        const width = pdfEffectiveWidth(box.clientWidth, window.innerWidth, window.visualViewport?.width);
        if (width && width <= PHONE_PDF_MAX_WIDTH && !sessionZoom.current && scale !== 'page-width') viewer.currentScaleValue = 'page-width';
        else if (scale === 'page-width' || scale === 'page-fit' || scale === 'page-height' || scale === 'auto') viewer.currentScaleValue = scale;
        goBack();
      });
    });
    resize.observe(box);
    // The current section is the last bookmark above a line 40% down the view
    // (PDF units grow upwards); at the end of the document it is the last one.
    bus.on('updateviewarea', ({ location: current }: { location?: { pageNumber: number; top: number; left: number; scale: number } }) => {
      if (!current || !box.clientHeight) return;
      position.current = { page: current.pageNumber, left: current.left, top: current.top };
      location = { page: current.pageNumber, left: current.left, top: current.top };
      if (place && !returning) savePlace(place, { ...location, scale: viewer.currentScaleValue });
      const items = latest.current.outline, reading = current.top - box.clientHeight * 0.4 / (viewer.currentScale * 96 / 72);
      let section = -1;
      items.forEach((item, index) => { if (item.page < current.pageNumber || (item.page === current.pageNumber && (item.top === null || item.top >= reading))) section = index; });
      if (box.scrollTop + box.clientHeight >= box.scrollHeight - 2 && items.length) section = items.length - 1;
      if (section !== latest.current.section) latest.current.onSection(section);
    });
    bus.on('updatefindmatchescount', ({ matchesCount }: { matchesCount: { current: number; total: number } }) => setMatches(matchesCount));
    bus.on('updatefindcontrolstate', ({ state, matchesCount }: { state: number; matchesCount?: { current: number; total: number } }) => {
      if (state === FindState.NOT_FOUND) pendingFindOrigin.current = null;
      setNotFound(state === FindState.NOT_FOUND);
      if (matchesCount) setMatches(matchesCount);
    });
    // Trackpad pinches arrive as ctrl+wheel; touch pinches are handled here so
    // the page zooms instead of the whole workspace.
    const wheel = (e: WheelEvent) => {
      clearSmoothTarget();
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault(); sessionZoom.current = true; viewer.updateScale({ drawingDelay: 250, scaleFactor: Math.exp(-e.deltaY / 100), origin: [e.clientX, e.clientY] });
    };
    const clearSmooth = () => clearSmoothTarget();
    const clearSmoothPointer = (e: PointerEvent) => { if (!pdfHistoryMouseButtonDirection(e.button)) clearSmoothTarget(); };
    let pinch: number | null = null, pinchScale = 0;
    const spread = (t: TouchList) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    const touchStart = (e: TouchEvent) => { clearSmoothTarget(); if (e.touches.length === 2) { pinch = spread(e.touches); pinchScale = viewer.currentScale; } };
    const touchMove = (e: TouchEvent) => {
      if (pinch === null || e.touches.length !== 2) return;
      e.preventDefault();
      const distance = spread(e.touches);
      // A two-finger touch that barely moves is a tap or scroll, not a zoom:
      // only mark the session zoomed once the scale really changes, so the
      // phone fit-width restore is not disabled by an accidental touch.
      viewer.updateScale({ drawingDelay: 250, scaleFactor: distance / pinch, origin: [(e.touches[0].clientX + e.touches[1].clientX) / 2, (e.touches[0].clientY + e.touches[1].clientY) / 2] });
      if (pinchScale && Math.abs(viewer.currentScale / pinchScale - 1) > 0.02) sessionZoom.current = true;
      pinch = distance;
    };
    const touchEnd = (e: TouchEvent) => { if (e.touches.length < 2) pinch = null; };
    box.addEventListener('wheel', wheel, { passive: false });
    box.addEventListener('scrollend', clearSmooth);
    box.addEventListener('pointerdown', clearSmoothPointer);
    box.addEventListener('touchstart', touchStart, { passive: true });
    box.addEventListener('touchmove', touchMove, { passive: false });
    box.addEventListener('touchend', touchEnd);
    // A text selection on one page offers "Add note" beside it.
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const select = () => {
      if (picking.current?.active()) return;
      const current = document.getSelection();
      if (!current || current.isCollapsed || !current.rangeCount) { setSelection(null); return; }
      const { range, before, after } = wholeWords(current.getRangeAt(0)), node = range.startContainer, element = node instanceof Element ? node : node.parentElement;
      const pageDiv = element?.closest<HTMLElement>('.page');
      if (!pageDiv || !box.contains(pageDiv) || element?.closest('.pdf-note-card')) { setSelection(null); return; }
      const frame = originalPageRect(pageDiv);
      if (frame.width <= 0 || frame.height <= 0) { setSelection(null); return; }
      const rects = mergeLines(Array.from(range.getClientRects()).filter(r => r.width > 1 && r.height > 1 && r.top >= frame.top - 1 && r.bottom <= frame.bottom + 1)
        .map(r => [unit((r.left - frame.left) / frame.width), unit((r.top - frame.top) / frame.height), unit((r.right - frame.left) / frame.width), unit((r.bottom - frame.top) / frame.height)] as Rect));
      // The selection's own text keeps pdf.js's line breaks as spaces.
      const quote = (before + current.toString() + after).replace(/\s+/g, ' ').trim();
      const value = rects.length && quote ? { page: Number(pageDiv.dataset.pageNumber) - 1, rects, quote } : null;
      setSelection(value); return value;
    };
    const selectionChange = () => { clearTimeout(timer); timer = setTimeout(select, 120); };
    document.addEventListener('selectionchange', selectionChange);
    // The note, delete, magic and source tools act when a drag over text
    // ends; a plain click on the page gives the magic pen and the source
    // tool a point instead. The click waits a moment, so a double click
    // still selects a word.
    // A click that closes an open card does only that. The card closes on
    // the same press, so whether one was open is read before anything else.
    let down: { x: number; y: number; time: number } | null = null, pointTimer: ReturnType<typeof setTimeout> | undefined, pressSeq = 0;
    const pressStart = (event: PointerEvent) => {
      pressed.current.card = Boolean(latest.current.active || editingRef.current);
      pressSeq++; clearTimeout(pointTimer); down = event.button === 0 && box.contains(event.target as Node) ? { x: event.clientX, y: event.clientY, time: performance.now() } : null;
    };
    const clearDown = () => { down = null; };
    const finishMark = (event: PointerEvent) => {
      const tool = toolRef.current, start = down, seq = pressSeq; down = null;
      const touchMagic = event.pointerType === 'touch' && tool === 'magic' && !picking.current?.active() && Boolean(start && performance.now() - start.time < 450);
      if ((tool !== 'note' && tool !== 'delete' && tool !== 'magic' && tool !== 'source') || latest.current.readOnly || (tool !== 'source' && latest.current.markingDisabled) || editingRef.current || (event.pointerType === 'touch' && !touchMagic) || event.button !== 0
        || !box.contains(event.target as Node) || (event.target as Element).closest('button,a,input,textarea,select,.pdf-note-card')) return;
      const at = { x: event.clientX, y: event.clientY }, page = (event.target as Element).closest<HTMLElement>('.page');
      const click = Boolean(start && !pressed.current.card && Math.hypot(at.x - start.x, at.y - start.y) < (event.pointerType === 'touch' ? 10 : 5)), onNote = Boolean(noteAt(event));
      // Measure point clicks now, while the clicked page is still connected and
      // at the scroll/zoom the author saw: a background PDF reload may swap the
      // page DOM during the 220ms double-click wait.
      const shownKey = shownRef.current.key;
      const point = (tool === 'magic' || tool === 'source') && page && click && !onNote ? pointAt(page, at.x, at.y) : null;
      setTimeout(() => {
        if (disposed || seq !== pressSeq || (event.pointerType === 'touch' && picking.current?.active())) return;
        const value = event.pointerType === 'touch' ? null : select();
        if (value) { markRef.current({ page: value.page, rect: bounds(value.rects), rects: value.rects, quote: value.quote }, at); return; }
        if (point) {
          if (event.pointerType === 'touch') markRef.current(point, at, shownKey);
          else pointTimer = setTimeout(() => { if (!disposed && !editingRef.current && seq === pressSeq) markRef.current(point, at, shownKey); }, 220);
        }
      }, 0);
    };
    window.addEventListener('pointerdown', pressStart, true);
    window.addEventListener('pointercancel', clearDown, true);
    document.addEventListener('pointerup', finishMark);
    // The hand drags the pages, whichever tool is chosen while Space is held.
    let pan: { id: number; x: number; y: number; left: number; top: number } | null = null;
    const panStart = (event: PointerEvent) => {
      if (toolRef.current !== 'hand' || event.button !== 0 || event.pointerType === 'touch' || (event.target as Element).closest('button,a,input,textarea,select,.pdf-note-card')) return;
      event.preventDefault(); spaceRef.current.used = true;
      pan = { id: event.pointerId, x: event.clientX, y: event.clientY, left: box.scrollLeft, top: box.scrollTop };
      box.setPointerCapture(event.pointerId); box.classList.add('panning');
    };
    const panMove = (event: PointerEvent) => {
      if (!pan || event.pointerId !== pan.id) return;
      box.scrollLeft = pan.left - (event.clientX - pan.x); box.scrollTop = pan.top - (event.clientY - pan.y);
    };
    const panEnd = (event: PointerEvent) => { if (pan?.id === event.pointerId) { pan = null; box.classList.remove('panning'); } };
    box.addEventListener('pointerdown', panStart); box.addEventListener('pointermove', panMove); box.addEventListener('pointerup', panEnd); box.addEventListener('pointercancel', panEnd);
    // Keep marks transparent to pointer events so dragging still selects the
    // underlying text. A click/tap on a mark selects its note after the native
    // selection gesture has finished; drags, scrolling and long presses do not.
    const noteAt = (event: MouseEvent) => {
      if (latest.current.region || editingRef.current || toolRef.current === 'point' || toolRef.current === 'source') return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('button,a,input,textarea,select,[contenteditable],.select-handle,.pdf-note-card')) return;
      const page = target?.closest<HTMLElement>('.page');
      if (!page || !box.contains(page)) return;
      const frame = originalPageRect(page);
      if (frame.width <= 0 || frame.height <= 0) return;
      const x = (event.clientX - frame.left) / frame.width, y = (event.clientY - frame.top) / frame.height;
      let hit: Annotation | undefined, area = Infinity;
      for (const { note } of [...inFlightRef.current, ...notesRef.current]) {
        if (!hasPdfAnchor(note) || note.page !== Number(page.dataset.pageNumber) - 1) continue;
        for (const [left, top, right, bottom] of note.rects?.length ? note.rects : [note.rect]) {
          // Prefer the more specific mark when text and a larger region overlap.
          const size = (right - left) * (bottom - top);
          if (x >= left && x <= right && y >= top && y <= bottom && size <= area) { hit = note; area = size; }
        }
      }
      return hit;
    };
    let press: { id: string; x: number; y: number; time: number; touch: boolean } | null = null;
    const cancelPress = () => { press = null; };
    const pressNote = (event: PointerEvent) => {
      press = null;
      if (!event.isPrimary || event.button !== 0) return;
      const note = noteAt(event);
      if (note) press = { id: note.id, x: event.clientX, y: event.clientY, time: event.timeStamp, touch: event.pointerType !== 'mouse' };
    };
    const moveNote = (event: PointerEvent) => {
      if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > (press.touch ? 10 : 4)) cancelPress();
    };
    const releaseNote = (event: PointerEvent) => {
      const start = press; press = null;
      if (!start || event.defaultPrevented || event.button !== 0 || (start.touch && event.timeStamp - start.time >= 450)
        || document.getSelection()?.isCollapsed === false) return;
      const note = noteAt(event);
      if (note?.id !== start.id) return;
      // pdf.js can remove its blank-page hit target on mouseup, suppressing
      // click entirely. Touch taps first let touchend clear any old handles.
      if (start.touch) setTimeout(() => { if (!disposed && !picking.current?.active()) selectNote(note); }, 0);
      else selectNote(note);
    };
    box.addEventListener('pointerdown', pressNote); box.addEventListener('scroll', cancelPress);
    document.addEventListener('pointermove', moveNote); document.addEventListener('pointerup', releaseNote); document.addEventListener('pointercancel', cancelPress);
    // Touch screens select words with Papilot's own handles and menu (style.css
    // turns native selection off there). Each text run is one word.
    picking.current = touchSelection<HTMLElement>(box, {
      target: element => element.closest('.textLayer')?.closest<HTMLElement>('.page') ?? undefined,
      units: page => ({ units: Array.from(page.querySelectorAll<HTMLElement>('.textLayer span')).filter(span => !span.firstElementChild), line: (_, index) => index }),
      blocked: () => latest.current.region || Boolean(editingRef.current),
      menu: '.add-note',
      onSelect: ({ target: pageDiv, units, from, to }) => {
        const frame = originalPageRect(pageDiv);
        if (frame.width <= 0 || frame.height <= 0) return;
        const range = document.createRange(), last = units[to].firstChild;
        // A word followed by another carries the space; the selection stops before it.
        range.setStart(units[from], 0);
        if (last?.nodeType === Node.TEXT_NODE) range.setEnd(last, (last.textContent || '').trimEnd().length); else range.setEnd(units[to], units[to].childNodes.length);
        const rects = mergeLines(Array.from(range.getClientRects()).filter(r => r.width > 1 && r.height > 1)
          .map(r => [unit((r.left - frame.left) / frame.width), unit((r.top - frame.top) / frame.height), unit((r.right - frame.left) / frame.width), unit((r.bottom - frame.top) / frame.height)] as Rect));
        // Words that end a line carry no space, so the runs are joined with one.
        const quote = units.slice(from, to + 1).map(span => span.textContent).join(' ').replace(/\s+/g, ' ').trim();
        if (!rects.length || !quote) return;
        const [first, end] = [rects[0], rects[rects.length - 1]];
        setSelection({ page: Number(pageDiv.dataset.pageNumber) - 1, rects, quote, handles: { from: [first[0], first[1], first[3]], to: [end[2], end[1], end[3]] } });
      },
      onClear: () => setSelection(null),
    });
    return () => {
      disposed = true; clearTimeout(timer); clearTimeout(pointTimer); clearSmoothTarget(); picking.current?.stop(); picking.current = null;
      resize.disconnect(); cancelAnimationFrame(resizeFrame); cancelAnimationFrame(findSettleFrame);
      document.removeEventListener('selectionchange', selectionChange); document.removeEventListener('pointerup', finishMark); window.removeEventListener('pointerdown', pressStart, true); window.removeEventListener('pointercancel', clearDown, true);
      box.removeEventListener('pointerdown', panStart); box.removeEventListener('pointermove', panMove); box.removeEventListener('pointerup', panEnd); box.removeEventListener('pointercancel', panEnd);
      box.removeEventListener('pointerdown', pressNote); box.removeEventListener('scroll', cancelPress);
      document.removeEventListener('pointermove', moveNote); document.removeEventListener('pointerup', releaseNote); document.removeEventListener('pointercancel', cancelPress);
      box.removeEventListener('wheel', wheel); box.removeEventListener('scrollend', clearSmooth); box.removeEventListener('pointerdown', clearSmoothPointer); box.removeEventListener('touchstart', touchStart); box.removeEventListener('touchmove', touchMove); box.removeEventListener('touchend', touchEnd);
      viewer.setDocument(null); lifetime.abort(); closeDocument(loaded.current?.loadingTask); loaded.current = null; tools.current = null; layerMap.current.clear();
    };
  }, []);

  // A recompiled manuscript opens at the same place and zoom. A card opened
  // during its download cancels that replacement until the card closes.
  useEffect(() => {
    if (props.parked || editing || cropping || (loaded.current && shownRef.current.url === props.url)) return;
    const next: typeof shown = { url: props.url, words: props.words, key: props.pdfKey };
    const current = tools.current!, box = container.current!;
    const controller = new AbortController();
    let task: PDFDocumentLoadingTask | undefined;
    let cancelled = false, attached = false;
    const firstOpen = !loaded.current, downloadStart = Date.now();
    let downloadEnd = downloadStart, renderStart = downloadStart;
    if (loaded.current && box.clientHeight > 0) restore.current = { scale: current.viewer.currentScaleValue, top: box.scrollTop, left: box.scrollLeft };
    setLoading(firstOpen); setError('');
    if (firstOpen) setOpening({ active: 'download', downloadStart }); else setOpening(null);
    const onRendered = ({ pageNumber }: { pageNumber: number }) => {
      if (pageNumber !== 1 || !firstOpen) return;
      current.bus.off('pagerendered', onRendered);
      const renderEnd = Date.now();
      setOpening(prev => prev ? { ...prev, active: undefined, renderEnd } : null);
      const compile = latest.current.openingCompile;
      const compileMs = compile?.startedAt !== undefined && compile?.endedAt !== undefined ? Math.max(0, compile.endedAt - compile.startedAt) : undefined;
      const renderMs = Math.max(0, renderEnd - renderStart);
      const totalMs = Math.max(0, renderEnd - (latest.current.openingStartedAt ?? openingStart.current));
      window.dispatchEvent(new CustomEvent('papilot:opening-timings', { detail: {
        downloadMs: Math.max(0, totalMs - renderMs - (compileMs ?? 0)), compileMs, renderMs, totalMs,
      } }));
    };
    void (async () => {
      let url = next.url;
      if (props.sourceInfo) {
        const response = await fetch(props.sourceInfo, { signal: controller.signal, cache: 'no-store' });
        const source = await response.json() as { url: string; errors?: string[]; error?: string };
        if (!response.ok) throw new Error(source.error || t('Request failed. Please try again.'));
        url = source.url; next.errors = source.errors;
      }
      if (cancelled) return;
      task = pdfjs.getDocument({ url, ...PDF_LOAD_OPTIONS, BinaryDataFactory: CMapData });
      if (firstOpen) task.onProgress = (progress: { loaded: number; total: number }) => {
        setOpening(prev => prev ? { ...prev, loaded: progress.loaded, total: progress.total } : prev);
      };
      const document = await task.promise;
      if (cancelled) return;
      downloadEnd = Date.now();
      if (firstOpen) {
        renderStart = downloadEnd;
        setOpening(prev => prev ? { ...prev, active: 'render', downloadEnd, renderStart, total: prev.total || document.numPages } : prev);
      }
      // PDFViewer's first-page rejection handler can outlive setDocument(null)
      // and reject its replacement state. Keep that request in our cancellable
      // load phase, before the viewer takes ownership of the document.
      await document.getPage(1);
      if (cancelled || editingRef.current) { restore.current = null; closeDocument(task); return; }
      const previous = loaded.current;
      position.current = null; setAnchorsReady(false);
      startNavigation();
      const nextIdentity = pdfDocumentIdentity(latest.current.place, next.url);
      if (nextIdentity !== documentIdentity.current) {
        documentIdentity.current = nextIdentity;
        setJumpHistory(emptyPdfHistory());
      } else {
        setJumpHistory(clampPdfHistory(jumpHistory.current, document.numPages, { threshold: jumpThreshold() }));
      }
      loaded.current = document; attached = true; layerMap.current.clear(); setLayers(new Map()); setSelection(null); setEditing(null);
      // Marks always name the pages actually attached, never a pending fetch.
      shownRef.current = next; setShown(next);
      if (next.words) exactText(document, next.words);
      cropDocument(document, () => cropRef.current);
      // The displayed PDF stays ready during the download, including when
      // opening Crop pauses the replacement and rebuilds its current pages.
      pagesReady.current = false;
      if (firstOpen) current.bus.on('pagerendered', onRendered);
      current.viewer.setDocument(document); current.links.setDocument(document, null);
      setPages(document.numPages); setLoading(false);
      closeDocument(previous?.loadingTask);
      const items = await readOutline(document).catch(() => []);
      if (loaded.current === document) latest.current.onOutline(items);
    })().catch(failure => {
      if (cancelled) return;
      if (!attached) { restore.current = null; closeDocument(task); }
      if (!loaded.current) setError(failure instanceof Error ? failure.message : String(failure));
      setOpening(null);
      setLoading(false);
    });
    return () => { cancelled = true; controller.abort(); if (firstOpen) current.bus.off('pagerendered', onRendered); if (!attached) { restore.current = null; closeDocument(task); } };
  }, [props.url, props.sourceInfo, props.words, props.pdfKey, editing, cropping, props.parked]);

  // Opening a suggestion from the task or navigation reveals its passage.
  // Page views exist after pagesinit even when their canvases have not rendered.
  useEffect(() => {
    const reveal = (recordHistory: boolean) => {
      const entry = notesRef.current.find(({ note }) => note.id === latest.current.active && hasPdfAnchor(note));
      const viewer = tools.current?.viewer, box = container.current;
      const div = entry && viewer?.getPageView(entry.note.page)?.div;
      if (!entry || !div || !box) return;
      const page = originalPageRect(div, cropRef.current), view = box.getBoundingClientRect();
      const top = page.top + entry.note.rect[1] * page.height, bottom = page.top + entry.note.rect[3] * page.height;
      if (top < view.top + 16 || bottom > view.bottom - 240) {
        const move = () => box.scrollTo({ top: box.scrollTop + top - view.top - 72 });
        if (recordHistory) historyApiRef.current.navigate(move); else move();
      }
    };
    const onPagesInit = () => reveal(false);
    const bus = tools.current?.bus;
    bus?.on('pagesinit', onPagesInit); reveal(true);
    return () => bus?.off('pagesinit', onPagesInit);
  }, [props.active, shown.url, loading]);

  useEffect(() => {
    trackFindScope(root.current?.ownerDocument ?? document);
    const key = (e: KeyboardEvent) => {
      const viewer = tools.current?.viewer;
      if (!viewer || e.defaultPrevented || latest.current.suspended || !container.current?.clientHeight || dialogOwnsKeys(root.current)) return;
      // Ctrl/⌘ +/−/0 stay with the window zoom, as in other apps; the PDF
      // zooms with its toolbar, a pinch or Ctrl/⌘ + scroll.
      if (isFindShortcut(e) && pdfOwnsFind(root.current, e)) { e.preventDefault(); if (findInput.current) findInput.current.select(); else setFindOpen(true); }
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, []);

  // Single keys pick tools while the PDF has focus (V T Q M P D H), number
  // keys keep a quick note on the magic pen, Space borrows the hand (a tap
  // still turns the page), and Escape steps back: unlock, then Select.
  useEffect(() => {
    const keyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.metaKey || event.ctrlKey || event.altKey || latest.current.readOnly || latest.current.suspended || !container.current?.clientHeight) return;
      const focus = document.activeElement;
      if (typing(event.target) || focus?.closest('.pdf-peek') || (focus && focus !== document.body && !root.current?.contains(focus)) || dialogOwnsKeys(root.current)) return;
      if (event.key === ' ') {
        if (focus?.closest('button,a,[role="button"]') || toolRef.current === 'hand' && !spaceRef.current.held) return;
        event.preventDefault();
        if (!event.repeat && !spaceRef.current.held) { spaceRef.current.used = false; setSpaceHand(true); }
        return;
      }
      if (event.key === 'Escape') {
        if (lockedRef.current !== null) { event.preventDefault(); setLocked(null); }
        else if (toolRef.current !== 'select' && !spaceRef.current.held) { event.preventDefault(); keys.current.pickTool('select'); }
        return;
      }
      if (event.shiftKey) return;
      const tool = TOOL_KEYS[event.key.toLowerCase()];
      if (tool) { event.preventDefault(); keys.current.pickTool(tool); }
      else if (/^[0-9]$/.test(event.key)) { event.preventDefault(); const slot = (Number(event.key) + 9) % 10; keys.current.lock(lockedRef.current === slot ? null : slot); }
    };
    const keyUp = (event: KeyboardEvent) => {
      if (event.key !== ' ' || !spaceRef.current.held) return;
      setSpaceHand(false);
      if (latest.current.suspended || !container.current?.clientHeight) return;
      const box = container.current;
      if (!spaceRef.current.used && box) box.scrollBy({ top: (event.shiftKey ? -0.9 : 0.9) * box.clientHeight });
    };
    const blur = () => setSpaceHand(false);
    document.addEventListener('keydown', keyDown); document.addEventListener('keyup', keyUp); window.addEventListener('blur', blur);
    return () => { document.removeEventListener('keydown', keyDown); document.removeEventListener('keyup', keyUp); window.removeEventListener('blur', blur); };
  }, []);

  useEffect(() => {
    let focusFrame: number | undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229 || event.metaKey || event.ctrlKey || event.altKey
        || latest.current.suspended || !container.current?.clientHeight || !anchorControls.current) return;
      const focus = document.activeElement;
      if (typing(event.target) || !focus || !root.current?.contains(focus) || dialogOwnsKeys(root.current)
        || (event.target instanceof Element && event.target.closest('[role="dialog"],[role="menu"],[role="listbox"]'))) return;
      const key = event.key.toLowerCase();
      if (key === 'b') {
        event.preventDefault(); railControls.current?.expand();
        if (event.shiftKey) anchorControls.current.add();
        else focusFrame = requestAnimationFrame(() => anchorControls.current?.focus());
      } else if (!event.shiftKey && (key === '[' || key === ']')) {
        event.preventDefault(); anchorControls.current.travel(key === '[' ? -1 : 1);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('keydown', onKey); if (focusFrame !== undefined) cancelAnimationFrame(focusFrame); };
  }, []);

  useEffect(() => {
    const mac = /Mac|iPhone|iPad/.test(navigator.platform);
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229
        || latest.current.suspended || !container.current?.clientHeight) return;
      const direction = pdfHistoryShortcutDirection(event, mac);
      if (!direction) return;
      const focus = document.activeElement;
      if (typing(event.target) || !focus || !root.current?.contains(focus) || dialogOwnsKeys(root.current)
        || (event.target instanceof Element && event.target.closest('[role="dialog"]:not(.pdf-note-card),[role="menu"],[role="listbox"],.stamp-wheel'))) return;
      event.preventDefault();
      historyApiRef.current.travel(direction);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    const element = root.current;
    if (!element) return;
    const dedup = createSideButtonDeduplicator();
    const pointerInReader = (event: MouseEvent) => {
      if (latest.current.suspended || !container.current?.clientHeight || overlayBlocksReader(element)) return false;
      const target = event.target instanceof Element ? event.target : null;
      if (!target || !element.contains(target)) return false;
      if (target.closest('[role="menu"],[role="listbox"],.stamp-wheel')) return false;
      return true;
    };
    const onMouseDown = (event: MouseEvent) => {
      const direction = pdfHistoryMouseButtonDirection(event.button);
      if (!direction || !pointerInReader(event)) return;
      event.preventDefault();
      dedup.onMouseDown(direction, performance.now());
    };
    const onMouseUp = (event: MouseEvent) => {
      const direction = pdfHistoryMouseButtonDirection(event.button);
      if (!direction || !pointerInReader(event)) return;
      event.preventDefault();
      if (!dedup.shouldHandleMouseUp(direction, performance.now())) return;
      historyApiRef.current.travel(direction);
    };
    const onAuxClick = (event: MouseEvent) => {
      const direction = pdfHistoryMouseButtonDirection(event.button);
      if (!direction || !pointerInReader(event)) return;
      event.preventDefault();
    };
    const onBlur = () => dedup.reset();
    element.addEventListener('mousedown', onMouseDown);
    element.addEventListener('mouseup', onMouseUp);
    element.addEventListener('auxclick', onAuxClick);
    window.addEventListener('blur', onBlur);
    const stopDesktop = window.papilotDesktop?.onNavigate?.(direction => {
      if (latest.current.suspended || !container.current?.clientHeight || overlayBlocksReader(element)) return;
      const hoveredViews = Array.from(document.querySelectorAll<HTMLElement>('.pdf-view:hover'))
        .filter(view => !overlayBlocksReader(view) && Boolean(view.querySelector('.pdf-container')?.clientHeight));
      const hovered = hoveredViews.at(-1) ?? null;
      const active = hovered ? hovered === element : Boolean(document.activeElement && element.contains(document.activeElement));
      if (!active) return;
      if (!dedup.shouldHandleDesktop(direction, performance.now())) return;
      historyApiRef.current.travel(direction);
    });
    return () => {
      element.removeEventListener('mousedown', onMouseDown);
      element.removeEventListener('mouseup', onMouseUp);
      element.removeEventListener('auxclick', onAuxClick);
      window.removeEventListener('blur', onBlur);
      stopDesktop?.();
    };
  }, []);

  function search(again: boolean, previous = false, text = query, recordHistory = true) {
    if (recordHistory) {
      if (again) {
        clearSmoothTarget();
        findGeneration.current = ++navGeneration.current;
        pendingFindOrigin.current = capturePosition();
      } else if (text.trim()) {
        clearSmoothTarget();
        findGeneration.current = ++navGeneration.current;
        pendingFindOrigin.current = pendingFindOrigin.current ?? capturePosition();
      } else {
        pendingFindOrigin.current = null;
        findGeneration.current = -1;
      }
    } else {
      findGeneration.current = text.trim() ? navGeneration.current : -1;
    }
    tools.current?.bus.dispatch('find', { source: null, type: again ? 'again' : '', query: text, caseSensitive: false, entireWord: false, highlightAll: true, findPrevious: previous, matchDiacritics: false });
  }
  function closeFind() { pendingFindOrigin.current = null; findGeneration.current = -1; setFindOpen(false); setQuery(''); setMatches({ current: 0, total: 0 }); setNotFound(false); tools.current?.bus.dispatch('findbarclose', { source: null }); container.current?.focus({ preventScroll: true }); }
  function clearSelection() { document.getSelection()?.removeAllRanges(); picking.current?.reset(); setSelection(null); }
  const selected = (value: Selection): Target => ({ page: value.page, rect: bounds(value.rects), rects: value.rects, quote: value.quote });
  // Saved at once, without a card: a color group's mark, a deletion, a quick note.
  function createMark(target: Target, comment: string, options: { group?: NoteGroup; kind?: MarkKind; stamp?: string; key?: string } = {}) {
    if (latest.current.markingDisabled) return;
    clearSelection();
    const kind = options.kind || (target.point ? 'point' : undefined);
    void latest.current.onCreate(target.page, target.rect, target.rects, target.quote, comment, options.group, { reveal: false, ...(kind ? { kind } : {}), ...(options.stamp ? { stamp: options.stamp } : {}), key: options.key ?? shownRef.current.key })
      .catch(error => setMarkError(error instanceof Error ? error.message : String(error)));
  }
  function openCard(target: Target, at?: { x: number; y: number }, key = shownRef.current.key) {
    if (latest.current.markingDisabled || (latest.current.readOnly && !latest.current.onComment)) return;
    const page = tools.current?.viewer.getPageView(target.page)?.div;
    const box = page && at && window.matchMedia('(pointer: fine)').matches ? originalPageRect(page, cropRef.current) : null;
    const actionPoint = box && box.width > 0 && box.height > 0 && at ? { x: (at.x - box.left) / box.width, y: (at.y - box.top) / box.height } : undefined;
    clearSelection(); setNewNoteDraft(latest.current.recoveredDraft?.text ?? ''); setNoteError(''); setEditing({ ...target, actionPoint, key });
  }
  // Where on screen a target ends, for the wheel when a key, not the pointer, asked for it.
  function screenPoint(target: Target) {
    const div = tools.current?.viewer.getPageView(target.page)?.div, box = div && originalPageRect(div, cropRef.current), end = target.rects.at(-1) || target.rect;
    return box ? { x: box.left + end[2] * box.width, y: box.top + end[3] * box.height } : { x: window.innerWidth / 2, y: window.innerHeight / 2 };
  }
  // Each tool's response to what was marked with it.
  function mark(target: Target, at?: { x: number; y: number }, key = shownRef.current.key) {
    const tool = toolRef.current;
    if (tool === 'hand') return;
    if (tool === 'delete') { if (!target.point) createMark(target, '', { kind: 'delete', key }); return; }
    if (tool === 'source') { clearSelection(); latest.current.onSource?.(target, key); return; }
    if (tool === 'magic') {
      const slot = lockedRef.current, stamp = slot === null ? undefined : stamps[slot];
      if (stamp) createMark(target, stamp.instruction, { stamp: stamp.label, key });
      else { clearSelection(); setWheel({ ...(at || screenPoint(target)), target, key }); }
      return;
    }
    const group = target.point ? null : groupFor(tool);
    if (group) createMark(target, '', { group, key }); else openCard(target, at, key);
  }
  const markRef = useRef(mark); markRef.current = mark;
  function choose(next: PdfTool) {
    setTool(next); setWheel(null);
    if (next !== 'magic') setLocked(null);
    if ((next === 'region') !== latest.current.region) latest.current.setRegion(next === 'region');
  }
  // A selection made first is marked by the tool picked next.
  function pickTool(next: PdfTool) {
    if (next === 'source' && !latest.current.onSource) return;
    const pending = selection && !selection.handles && !editing ? selection : null;
    choose(next);
    if (pending && (next === 'note' || next === 'delete' || next === 'magic' || next === 'source')) { toolRef.current = next; mark(selected(pending)); }
  }
  function lock(slot: number | null) {
    if (slot === null || !stamps[slot]) { setLocked(null); return; }
    const pending = selection && !selection.handles && !editing ? selection : null;
    choose('magic'); setLocked(slot);
    if (pending) createMark(selected(pending), stamps[slot].instruction, { stamp: stamps[slot].label });
  }
  const keys = useRef({ pickTool, lock }); keys.current = { pickTool, lock };
  function pickStamp(stamp: Stamp) {
    const picked = wheel; setWheel(null); container.current?.focus({ preventScroll: true });
    if (picked) createMark(picked.target, stamp.instruction, { stamp: stamp.label, key: picked.key });
  }
  function startNote(at?: { x: number; y: number }) {
    if (!selection) return;
    // The button beside a selection: on touch screens it also carries the note tool's color.
    const group = groupFor(toolRef.current), target = selected(selection);
    if (group) createMark(target, '', { group }); else openCard(target, at);
  }
  function closeNewNote(restoreFocus = true) {
    setEditing(null);
    if (restoreFocus) container.current?.focus({ preventScroll: true });
  }
  async function saveNewNote(comment: string, action: 'keep' | 'close' | 'quote') {
    if (!editing) return false;
    const key = editing.key ?? shownRef.current.key;
    if (!markable && latest.current.onComment) { latest.current.onComment(editing, comment, key); setEditing(null); return true; }
    setNoteBusy(true); setNoteError('');
    try {
      await latest.current.onCreate(editing.page, editing.rect, editing.rects, editing.quote, comment, undefined, { reveal: action === 'keep', quote: action === 'quote', ...(editing.point ? { kind: 'point' as const } : {}), key });
      latest.current.recoveredDraft?.placed(); setEditing(null); return true;
    } catch (error) { setNoteError(error instanceof Error ? error.message : String(error)); return false; }
    finally { setNoteBusy(false); }
  }
  const pillGroup = active === 'note' || active === 'region' ? props.group || null : null;
  // On touch screens the button beside a selection does what the chosen tool does.
  const pillTool = active === 'delete' || active === 'magic' ? active : null;
  const lockedStamp = locked === null ? undefined : stamps[locked];

  const cropTool = (className: string) => <button type="button" className={className + ' pdf-crop-toggle' + (isCropped(crop) ? ' active' : '')} aria-label={t('Crop margins')} title={t('Crop margins')} aria-haspopup="dialog" disabled={loading || Boolean(error) || Boolean(editing) || noteLocked} onClick={() => { clearSelection(); setCropping(true); }}><Icon name="crop" size={16}/></button>;
  const findTool = (className: string) => <PdfFindButton className={className} open={findOpen} onClick={() => { if (findOpen) closeFind(); else setFindOpen(true); }}/>;
  const anchorTools = props.place ? <PdfAnchors key={props.place} ref={anchorControls} place={props.place} pages={pages} ready={anchorsReady && !loading && !error} title={props.outline[props.section]?.title}
    buildKey={shown.key} prepare={prepareAnchor} resolve={props.anchorApi ? resolveAnchors : undefined}
    capture={captureAnchor} jump={target => { navigate(() => restorePosition(target)); container.current?.focus({ preventScroll: true }); }}/> : null;

  return <div ref={root} className={'pdf-view' + (isCropped(crop) ? ' pdf-cropped' : '') + (props.region ? ' marking' : '') + (selection ? ' has-selection-actions' : '') + (markable ? ` tool-${active}` : '')} onKeyDown={event => {
    if (!activeSuggestion || noteLocked || editing || props.region || event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target || target.closest('input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="combobox"],[role="menu"],[role="listbox"]')) return;
    const dialog = target.closest('dialog,[role="dialog"]');
    if (dialog && !dialog.classList.contains('pdf-suggestion')) return;
    if (window.getSelection()?.isCollapsed === false) return;
    event.preventDefault(); event.stopPropagation();
    adjacentNote(event.key === 'ArrowLeft' ? -1 : 1);
  }}>
    {props.parked ? <div className="pdf-toolbar-stub" aria-hidden="true"/> : <div className="pdf-toolbar" role="toolbar" aria-label={t('PDF controls')}>
      {props.lead}
      <PdfContents outline={props.outline} section={props.section} ready={!loading} onSelect={item => { void tools.current?.links.goToDestination(item.dest as string | unknown[]); }}/>
      <PdfHistoryControls canBack={jumpNav.canBack} canForward={jumpNav.canForward} onBack={() => { travel('back'); }} onForward={() => { travel('forward'); }}/>
      <div className="pdf-toolbar-spacer"/>
      <PdfPageControls page={page} pages={pages} zoom={zoom} onPage={number => { navigate(() => { if (tools.current) tools.current.viewer.currentPageNumber = number; }); }} onZoom={value => { if (tools.current) tools.current.viewer.currentScaleValue = value; }} onZoomBy={factor => tools.current?.viewer.updateScale({ scaleFactor: factor })}/>
      {!markable && <>{findTool('icon-button')}{cropTool('icon-button')}</>}

      {/* Narrow desktop panes keep compact tools; phones show a collapsible bottom capsule. */}
      {markable && !props.place && <span className="pdf-compact-tools">
        {findTool('icon-button')}
        <button type="button" className={'icon-button region-toggle' + (props.region ? ' active' : '')} aria-label={t('Mark region')} aria-pressed={props.region} title={t('Mark a figure or region')} onClick={() => pickTool(props.region ? 'select' : 'region')}><Icon name="region" size={16}/></button>
        {props.onGroupChange && <GroupPicker value={props.group || null} onChange={group => { props.onGroupChange!(group); if (group && tool !== 'region') choose('note'); }} disabled={props.markingDisabled || Boolean(editing)}/>}
        {cropTool('icon-button')}
      </span>}
      {suggestions.length > 0 && <button type="button" className="pdf-suggestion-trigger" aria-label={t('AI suggestions')} title={t('AI suggestions')} aria-pressed={Boolean(activeSuggestion)} disabled={noteLocked} onClick={() => activeSuggestion ? closeNote() : props.onSelect(suggestions.find(({ note }) => note.page >= page - 1)?.note || suggestions[0].note)}><Icon name="spark" size={15}/><span>{suggestions.length}</span></button>}
      {props.tools}
    </div>}
    {!props.parked && findOpen && <PdfFind inputRef={findInput} query={query} matches={matches} notFound={notFound} onQuery={text => { setQuery(text); search(false, false, text); }} onNext={previous => search(true, previous)} onClose={closeFind}/>}
    {!!shown.errors?.length && <details className="pdf-compilation-problems">
      <summary>{t('Compilation problems')}</summary>
      <pre tabIndex={0} role="region" aria-label={t('Compilation problems')}>{shown.errors.join('\n\n')}</pre>
    </details>}
    <div className="pdf-body">
    {markable && <PdfToolRail controller={railControls} tool={tool} onTool={pickTool} group={props.group || null} onGroup={props.onGroupChange} disabled={props.markingDisabled} suspended={props.suspended} editing={Boolean(editing)} stamps={stamps} locked={locked} onLock={slot => slot === null ? setLocked(null) : lock(slot)} history={props.history} sourceTool={Boolean(props.onSource)} anchors={anchorTools} readingTools={findTool('rail-tool')} endTools={cropTool('rail-tool')}/>}
    {!markable && anchorTools && <div className="pdf-rail" data-anchors role="group" aria-label={t('PDF controls')}><div className="rail-items"><div className="rail-anchors">{anchorTools}</div></div></div>}
    <div className="pdf-scroll-host">
      <div ref={container} className="pdf-container" tabIndex={0} aria-label={t('PDF pages')}>
        <div ref={inner} className="pdfViewer"/>
      </div>
      {lockedStamp && <div className="stamp-lock" role="status"><Icon name="toolMagic" size={14}/><span>{t('Magic pen: {name}', { name: lockedStamp.label })}</span><button type="button" onClick={() => setLocked(null)} title={t('Unlock (Esc)')} aria-label={t('Unlock quick note')}><Icon name="close" size={12}/></button></div>}
      {markError && <div className="pdf-suggestion-undo" role="alert">{markError}<button type="button" onClick={() => setMarkError('')}>{t('Close')}</button></div>}
      {error ? <div className="review-loading"><p role="alert">{t('The PDF could not be opened: {error}', { error })}</p></div>
        : (loading || opening?.active) ? <div className="review-loading"><OpeningStatus active={opening?.active ?? 'download'} timings={{
          download: { startedAt: opening?.downloadStart ?? props.openingStartedAt ?? openingStart.current, endedAt: opening?.downloadEnd },
          compile: props.openingCompile,
          render: opening?.renderStart ? { startedAt: opening.renderStart, endedAt: opening.renderEnd } : undefined,
        }} detail={opening?.active === 'download' && opening.total ? `${Math.round((opening.loaded ?? 0) / opening.total * 100)}%` : undefined}/></div> : null}
      {dismissedNote && <div className="pdf-suggestion-undo" role="status">{dismissedNote.aiReview ? t('Suggestion ignored.') : t('Note deleted.')}<button type="button" disabled={noteLocked} onClick={() => void restoreNote()}>{t('Undo')}</button>{noteError && <p role="alert">{noteError}</p>}</div>}
    </div>
    </div>
    {loaded.current && <PdfPeek container={container} document={loaded.current} disabled={Boolean(props.suspended || editing || cropping || props.region || wheel)}/>}
    {wheel && markable && !props.markingDisabled && <StampWheel host={root.current?.closest('dialog[open]')} x={wheel.x} y={wheel.y} stamps={stamps} onPick={pickStamp} onClose={() => { setWheel(null); container.current?.focus({ preventScroll: true }); }}
      onFree={() => { const picked = wheel; setWheel(null); openCard(picked.target, undefined, picked.key); }}/>}
    {cropping && loaded.current && <PdfCropDialog document={loaded.current} page={page} crop={crop} onApply={next => tools.current?.cropTo(next)} onClose={() => {
      setCropping(false);
      // A resize can move the entry between the rail and compact toolbar.
      const buttons = root.current?.querySelectorAll<HTMLButtonElement>('.pdf-crop-toggle');
      [...buttons || []].find(button => button.getClientRects().length)?.focus({ preventScroll: true });
    }}/>}
    {[...layers].map(([number, layer]) => createPortal(<Fragment>
      {(() => {
        const width = crop[2] - crop[0], height = crop[3] - crop[1], compact = layer.clientWidth * width <= 680;
        const entries: { note: Annotation; number: number; flight?: InFlightMark }[] = [...notesRef.current, ...inFlightRef.current.map(flight => ({ note: flight.note, number: 0, flight }))];
        const notes = entries.filter(({ note }) => hasPdfAnchor(note) && note.page === number - 1 && note.rect[2] >= crop[0] && note.rect[0] <= crop[2] && note.rect[3] >= crop[1] && note.rect[1] <= crop[3]);
        const spots = tagSpots(notes.map(({ note }) => {
          const rect = (note.rects?.length ? note.rects : [note.rect])[0];
          return { rect: [(rect[0] - crop[0]) / width, (rect[1] - crop[1]) / height, (rect[2] - crop[0]) / width, (rect[3] - crop[1]) / height] as Rect, name: note.stamp };
        }), compact ? layer.clientHeight * height : undefined).map(spot => ({ ...spot,
          left: spot.left === undefined ? undefined : `calc(${crop[0] * 100}% + ${spot.left}px)`,
          right: spot.right === undefined ? undefined : `calc(${(1 - crop[2]) * 100}% + ${spot.right}px)`,
          top: `${crop[1] * 100 + Number.parseFloat(String(spot.top)) * height}%`,
        }));
        return notes.map(({ note, number: label, flight }, index) => flight ? <Fragment key={note.id}>
          {(note.rects?.length ? note.rects : [note.rect]).map((rect, part) => <div key={part} className="in-flight-mark" data-note={note.id} style={percent(rect)}/>)}
          <button type="button" className="in-flight-tag" data-note={note.id} data-status={flight.ready ? 'reviewing' : flight.status} data-side={spots[index].left === undefined ? 'right' : 'left'} style={spots[index]}
            aria-label={`${t('Review')} · ${flight.title} · ${flightStatus(flight)}`} onClick={() => props.onOpenTask?.(flight.taskId)}>
            <span className="in-flight-dot" aria-hidden="true"/>
            <span className="in-flight-label" aria-hidden="true">{flight.title} · {flightStatus(flight)}</span>
          </button>
        </Fragment> : <Fragment key={note.id}>
          {note.kind === 'point' ? <div className={'note-point' + (props.active === note.id ? ' active' : '')} data-note={note.id} data-group={note.group} data-stamp={note.stamp ? true : undefined} style={{ ...center(note.rect), ...groupStyle(note.group) }}/>
            : (note.rects?.length ? note.rects : [note.rect]).map((rect, part) => <div key={part} className={(note.rects?.length ? 'note-mark' : 'note-box') + (props.active === note.id ? ' active' : '')} data-note={note.id} data-group={note.group} data-kind={note.kind} data-stamp={note.stamp ? true : undefined} data-review={note.aiReview ? true : undefined} style={{ ...percent(rect), ...groupStyle(note.group) }}/>) }
          <button type="button" className={'note-tag' + (props.active === note.id ? ' active' : '')} data-note={note.id} data-group={note.group} data-kind={note.kind} data-stamp={note.stamp ? true : undefined} data-review={note.aiReview ? true : undefined} style={{ ...spots[index], ...groupStyle(note.group) }} aria-label={tagLabel(note, label)} aria-expanded={props.noteActions ? props.active === note.id : undefined} title={note.group ? t('Annotation groups') : note.comment} onClick={() => props.onSelect(note)}>{label}{note.stamp && <span className="note-tag-stamp" hidden={compact}>{note.stamp}</span>}</button>
        </Fragment>);
      })()}
      {activeNote?.note.page === number - 1 && props.noteActions && !editing && !wheel && !props.region && <PdfNoteCard anchorLayer={isCropped(crop) ? layer : undefined} controller={noteCard} key={activeNote.note.id} note={activeNote.note} number={activeNote.number} index={noteIndex} total={peers.length} selected={props.noteActions.has(activeNote.note.id)} busy={noteLocked} error={noteError}
        draft={noteDrafts[activeNote.note.id] ?? null} onDraftChange={draft => setNoteDrafts(current => {
          const next = { ...current };
          if (draft === null) delete next[activeNote.note.id]; else next[activeNote.note.id] = draft;
          return next;
        })}
        onGroupChange={props.noteActions.regroup && !isTaskReviewNote(activeNote.note) ? async group => {
          setNoteBusy(true); setNoteError('');
          try { await props.noteActions!.regroup!(activeNote.note, group); }
          catch (error) { setNoteError(error instanceof Error ? error.message : String(error)); }
          finally { setNoteBusy(false); }
        } : undefined}
        destination={props.noteActions.copy ? 'manuscript' : undefined}
        onToggle={() => props.noteActions!.copy ? void copyNote(activeNote.note) : props.noteActions!.toggle(activeNote.note)} onDismiss={() => void dismissNote(activeNote.note)} onClose={closeNote}
        onEditing={props.noteActions.onEditing} onSave={async (comment, action) => {
          setNoteBusy(true); setNoteError('');
          try {
            await props.noteActions!.edit(activeNote.note, comment);
            if (action === 'quote') props.noteActions!.toggle(activeNote.note);
            return true;
          }
          catch (error) { setNoteError(error instanceof Error ? error.message : String(error)); return false; }
          finally { setNoteBusy(false); }
        }} onPrevious={() => adjacentNote(-1)} onNext={() => adjacentNote(1)}/>}
      {/* Holding Space lends the hand, so the page drags instead of boxing. */}
      {props.region && markable && !props.markingDisabled && active !== 'hand' && <div className="region-capture"
        onPointerDown={e => {
          if (editing || e.button > 0) return;
          e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId);
          const box = e.currentTarget.getBoundingClientRect(), x = unit((e.clientX - box.left) / box.width), y = unit((e.clientY - box.top) / box.height);
          origin.current = { page: number - 1, x, y, box }; setDraft({ page: number - 1, rect: [x, y, x, y] });
        }}
        onPointerMove={e => { const start = origin.current; if (!start) return; const x = unit((e.clientX - start.box.left) / start.box.width), y = unit((e.clientY - start.box.top) / start.box.height); setDraft({ page: start.page, rect: [Math.min(start.x, x), Math.min(start.y, y), Math.max(start.x, x), Math.max(start.y, y)] }); }}
        onPointerUp={event => {
          const current = draftRef.current; origin.current = null; setDraft(null);
          if (current && (current.rect[2] - current.rect[0] > 0.015 || current.rect[3] - current.rect[1] > 0.01)) mark({ page: current.page, rect: current.rect, rects: [], quote: '' }, event.pointerType === 'touch' ? undefined : { x: event.clientX, y: event.clientY });
        }}/>}
      {active === 'point' && markable && !editing && <div className="point-capture" onClick={event => {
        const page = event.currentTarget.closest<HTMLElement>('.page');
        const point = page && !props.markingDisabled && !pressed.current.card ? pointAt(page, event.clientX, event.clientY) : null;
        if (point) mark(point, event.detail ? { x: event.clientX, y: event.clientY } : undefined);
      }}/>}
      {wheel?.target.page === number - 1 && (wheel.target.point ? <div className="note-point draft" style={center(wheel.target.rect)}/>
        : (wheel.target.rects.length ? wheel.target.rects : [wheel.target.rect]).map((rect, index) => <div key={index} className={(wheel.target.rects.length ? 'note-mark' : 'note-box') + ' draft'} style={percent(rect)}/>))}
      {draft?.page === number - 1 && <div className="note-box draft" style={percent(draft.rect)}/>}
      {props.comments?.filter(comment => comment.page === number - 1).map(comment => <Fragment key={comment.id}>
        {comment.rects.map((rect, index) => <div key={index} className="pdf-comment-mark" data-comment={comment.id} style={percent(rect)}/>)}
        <span className="pdf-comment-tag" style={{ left: `${comment.rects[0][0] * 100}%`, top: `${comment.rects[0][1] * 100}%` }} aria-hidden>{comment.number}</span>
      </Fragment>)}
      {props.margin && (!props.pdfKey || shown.key === props.pdfKey) && props.margin(number - 1)}
      {props.passage?.page === number - 1 && props.passage.marks.map((rect, index) => <div key={index} className="source-mark" style={percent(rect)}/>)}
      {flash?.url === shown.url && flash.page === number - 1 && <div key={flash.id} className="problem-flash" style={percent(flash.rect)}/>}
      {selection?.handles && selection.page === number - 1 && !editing && <>
        {selection.rects.map((rect, index) => <div key={index} className="note-mark draft" style={percent(rect)}/>)}
        {(['from', 'to'] as const).map(end => { const [x, top, bottom] = selection.handles![end]; return <span key={end} className="select-handle" data-end={end}
          data-inset={isCropped(crop) && (end === 'from' ? (top - crop[1]) * layer.clientHeight < 12 : (crop[3] - bottom) * layer.clientHeight < 12) || undefined}
          style={{ left: `${Math.max(crop[0] + 6 / layer.clientWidth, Math.min(x, crop[2] - 6 / layer.clientWidth)) * 100}%`, top: `${top * 100}%`, height: `${(bottom - top) * 100}%` }}/>; })}
      </>}
      {selection?.page === number - 1 && <PdfSelectionActions layer={layer} crop={crop} rect={bounds(selection.rects)} touch={Boolean(selection.handles)}>
      {markable && !props.markingDisabled && selection?.page === number - 1 && !editing && (active === 'select' || active === 'note' || selection.handles) && <button type="button" className={'add-note' + (selection.handles ? ' touch' : '')} aria-label={pillTool === 'delete' ? t('Delete') : pillTool === 'magic' ? t('Quick notes') : pillGroup ? t('Add to {group}', { group: groupName(pillGroup) }) : t('Add note')} style={{ left: `${selection.rects[selection.rects.length - 1][2] * 100}%`, top: `${selection.rects[selection.rects.length - 1][3] * 100}%` }} onPointerDown={e => e.preventDefault()} onMouseDown={e => e.preventDefault()} onClick={event => { const at = event.detail ? { x: event.clientX, y: event.clientY } : undefined; if (pillTool) mark(selected(selection), at); else startNote(at); }}>{pillTool === 'delete' ? <><Icon name="toolStrike" size={14}/>{t('Delete')}</> : pillTool === 'magic' ? <><Icon name="toolMagic" size={14}/>{t('Quick notes')}</> : <><Icon name="pencil" size={14}/><GroupAction group={pillGroup}/></>}</button>}
      {!markable && props.onComment && selection?.page === number - 1 && <button type="button" className={'add-note' + (selection.handles ? ' touch' : '')} aria-label={t('Comment')} style={{ left: `${selection.rects[selection.rects.length - 1][2] * 100}%`, top: `${selection.rects[selection.rects.length - 1][3] * 100}%` }} onPointerDown={e => e.preventDefault()} onMouseDown={e => e.preventDefault()} onClick={() => openCard(selected(selection))}><Icon name="chat" size={14}/>{t('Comment')}</button>}
      {/* Beside "Add note", the Select tool also offers the passage's LaTeX. */}
      {markable && props.onSource && selection?.page === number - 1 && !selection.handles && !editing && active === 'select' && <button type="button" className="add-source" aria-label={t('Edit source')} title={t('Edit source')} style={{ left: `${selection.rects[selection.rects.length - 1][2] * 100}%`, top: `${selection.rects[selection.rects.length - 1][3] * 100}%` }} onPointerDown={e => e.preventDefault()} onMouseDown={e => e.preventDefault()} onClick={() => { const target = selected(selection); clearSelection(); props.onSource!(target, shownRef.current.key); }}><Icon name="toolSource" size={15}/></button>}
      </PdfSelectionActions>}
      {editing?.page === number - 1 && <>
        {editing.point ? <div className="note-point draft" style={center(editing.rect)}/> : (editing.rects.length ? editing.rects : [editing.rect]).map((rect, index) => <div key={index} className={(editing.rects.length ? 'note-mark' : 'note-box') + ' draft'} style={percent(rect)}/>)}
        <PdfNoteCard anchorLayer={isCropped(crop) ? layer : undefined} actionPoint={editing.actionPoint} controller={noteCard} note={{ rect: editing.rect, comment: '', ...(editing.point ? { kind: 'point' as const } : {}) }} number={notes.length + 1} index={0} total={1} selected={false} busy={noteLocked} error={noteError}
          draft={newNoteDraft} onDraftChange={value => setNewNoteDraft(value ?? '')} onDismiss={closeNewNote} onClose={closeNewNote}
          onEditing={props.noteActions?.onEditing} onSave={saveNewNote}/>
      </>}
    </Fragment>, layer, `layer-${number}`))}
  </div>;
});
