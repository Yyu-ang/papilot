import { forwardRef, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './icons.tsx';
import { errorText, t } from './i18n.ts';
import { browserStorage } from './storage.ts';
import { AGENT_NAMES, isTaskReviewNote, type Annotation, type EvidenceMark, type HtmlReadingState, type InFlightMark, type MarkKind } from '../shared.ts';
import { CitedSentence, VerdictLabel, verdictName, type EvidenceActions } from './evidence-marks.tsx';
import type { NoteGroup } from '../note-groups.ts';
import { PdfToolRail, TOOL_KEYS, type PdfTool } from './pdf-tool-rail.tsx';
import { PdfContents, PdfFind, PdfFindButton, PdfHistoryControls } from './pdf-controls.tsx';
import { loadStamps, useStamps, type Stamp } from './stamps.ts';
import { StampWheel } from './stamp-wheel.tsx';
import { changeCards, type HtmlChangeCard } from './html-change-cards.ts';
import { groupName, GroupPicker } from './note-groups.tsx';
import { markText } from './note-content.tsx';
import { flightStatus } from './note-marks.ts';
import { sendsMessage } from './composer.ts';
import { useTypelessNote } from './typeless.tsx';
import './html-reading.css';
import './pdf-anchors.css';

// The manuscript as a single HTML column, for reading on a phone. The server
// builds the document (LaTeXML) and serves it same-origin with its assets
// rewritten; this view polls the build state, shows the last good build while
// a new one runs, and frames the result without scripts. Same-origin access
// lets the parent set the reading size and theme inside the frame, keep wide
// formulas and tables scrolling sideways, and open figures full-screen.
// A place in the source an HTML element came from, stamped by the server as
// data-papilot-file / data-papilot-lines / data-papilot-kind. Elements
// without the stamp are read-only: no note entry point opens for them.
export interface HtmlAnchor { file: string; lines: [number, number]; kind: string }
interface Draft { anchor: HtmlAnchor; quote: string; kind?: MarkKind; opened?: number }
interface SelectionOffer extends Draft { x: number; y: number }
export interface HtmlNoteOptions { group?: NoteGroup; stamp?: string; kind?: MarkKind; /** Include the new note in the task, like Enter in the PDF card. */ quote?: boolean }
export interface HtmlNoteActions {
  edit: (note: Annotation, comment: string) => Promise<void>;
  remove: (note: Annotation) => Promise<void>;
  restore: (note: Annotation) => Promise<void>;
  regroup: (note: Annotation, group: NoteGroup | null) => Promise<void>;
  has: (note: Annotation) => boolean;
  toggle: (note: Annotation) => void;
  disabled?: boolean;
}
interface TapInfo extends Draft { x: number; y: number; image?: { src: string; alt: string }; pointQuote?: string }
const overlaps = (a: [number, number], b: [number, number]) => a[0] <= b[1] && b[0] <= a[1];
const anchorKey = (anchor: HtmlAnchor) => `${anchor.file}:${anchor.lines[0]}-${anchor.lines[1]}`;
// Problem and evidence files are named from the repository root, stamped
// passages from the source folder; either may carry the other's prefix.
const sameFile = (a: string, b: string) => a === b || a.endsWith('/' + b) || b.endsWith('/' + a);

/** What the page can ask of the reading view: show a source place in it. */
export interface HtmlReadingHandle { showSource: (file: string, line: number, end?: number) => boolean }

// A saved place, as on the PDF: a name and where it was, bound to the source
// passage nearest the top of the view so a rebuilt document relocates it by
// source line. The scroll fraction is the fallback when the passage is gone.
interface HtmlBookmark { id: string; name: string; fraction: number; source?: HtmlAnchor }
const bookmarkId = () => crypto.randomUUID?.()
  || Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
function readBookmarks(key: string): HtmlBookmark[] {
  try {
    const value: unknown = JSON.parse(browserStorage.getItem(key) || '[]');
    if (!Array.isArray(value)) return [];
    const ids = new Set<string>();
    return value.flatMap((item): HtmlBookmark[] => {
      if (!item || typeof item !== 'object') return [];
      const { id, name, fraction, source } = item as Partial<HtmlBookmark>;
      if (typeof name !== 'string' || !name.trim() || !Number.isFinite(fraction)) return [];
      const own = typeof id === 'string' && id && !ids.has(id) ? id : bookmarkId();
      ids.add(own);
      const bound = source && typeof source.file === 'string' && source.file
        && Array.isArray(source.lines) && source.lines.length === 2
        && source.lines.every(line => Number.isSafeInteger(line) && line > 0) && source.lines[1] >= source.lines[0]
        ? { file: source.file, lines: source.lines as [number, number], kind: typeof source.kind === 'string' ? source.kind : 'para' }
        : undefined;
      return [{ id: own, name, fraction: Math.min(1, Math.max(0, fraction!)), ...(bound ? { source: bound } : {}) }];
    });
  } catch { return []; }
}
interface Peek { title: string; body: string; x: number; y: number; above: boolean }

const SIZE_KEY = 'papilot:html-reading-size';
const SIZES = [70, 80, 90, 100, 110, 125, 140, 160, 180];
function savedSize(): number {
  const value = Number(browserStorage.getItem(SIZE_KEY));
  return SIZES.includes(value) ? value : 100;
}

// Reading styles injected into the framed document: one centred column, the
// reader's text size, sideways scrolling for wide material, and the workspace
// theme's colours so the page matches the interface around it (including in
// Safari, where an iframe's prefers-color-scheme follows the system, not the
// embedding page). Paragraphs keep a papilot-para class so a later change can
// anchor notes to them.
function readingStyle(): string {
  const root = getComputedStyle(document.documentElement);
  const dark = document.documentElement.dataset.theme === 'dark';
  const page = root.getPropertyValue('--pdf-page').trim() || (dark ? '#292929' : '#ffffff');
  const text = root.getPropertyValue('--text').trim() || (dark ? '#f0f0f0' : '#1e1e1e');
  const accent = root.getPropertyValue('--accent').trim() || '#0b8af0';
  const line = root.getPropertyValue('--line').trim() || (dark ? '#444444' : '#e6e6e6');
  return `
:root{color-scheme:${dark ? 'dark' : 'light'}}
html{background:${page}}
body{max-width:var(--papilot-column,44rem);margin:0 auto;padding:1.25rem 1.1rem 4rem;background:${page};color:${text};
  font-size:calc(1.0625rem * var(--papilot-reading-scale,1));line-height:1.65;overflow-wrap:break-word}
.ltx_page_main,.ltx_page_content,.ltx_document{max-width:100%!important;width:auto!important;margin-inline:auto}
a{color:${accent}}
.ltx_tocentry a,.ltx_ref{text-decoration:none}
img,svg,video{max-width:100%;height:auto}
img{cursor:zoom-in${dark ? ';background:#fff;border-radius:4px' : ''}}
.papilot-scroll{overflow-x:auto;-webkit-overflow-scrolling:touch;margin:1em 0}
.papilot-scroll>table{margin:0 auto}
table{border-collapse:collapse}
th,td{border-color:${line}}
.math.display,.katex-display,mjx-container[display="true"],.ltx_equation,.ltx_eqn_table{
  display:block;overflow-x:auto;overflow-y:hidden;padding:.35em 0;-webkit-overflow-scrolling:touch}
pre{overflow-x:auto}
[data-papilot-file][data-papilot-lines]{cursor:pointer;border-radius:4px}
[data-papilot-file][data-papilot-lines]:active{background:color-mix(in srgb,${accent} 14%,transparent)}
.papilot-annotated{background:color-mix(in srgb,${accent} 9%,transparent);box-shadow:inset 3px 0 ${accent};padding-left:.45em}
[data-papilot-notes]::after{content:attr(data-papilot-notes);display:inline-block;margin-left:.5em;padding:.05em .45em;
  border-radius:999px;background:${accent};color:#fff;font-size:.72em;font-weight:600;vertical-align:super;white-space:nowrap}
.papilot-changed{box-shadow:inset 3px 0 #d97706;padding-left:.45em}
.papilot-annotated.papilot-changed{box-shadow:inset 3px 0 ${accent},inset 6px 0 #d97706;padding-left:.7em}
.papilot-active{background:color-mix(in srgb,${accent} 22%,transparent)!important;outline:2px solid ${accent};outline-offset:2px}
.papilot-find{background:color-mix(in srgb,#eab308 35%,transparent)}
.papilot-find-current{background:color-mix(in srgb,#f97316 45%,transparent);outline:2px solid #f97316}
.papilot-inflight{box-shadow:inset 3px 0 #9333ea;padding-left:.45em}
.papilot-deleted{text-decoration:line-through;text-decoration-thickness:2px}
body.papilot-hand{cursor:grab;user-select:none}
body.papilot-hand:active{cursor:grabbing}
body.papilot-region{cursor:crosshair;touch-action:none;user-select:none;-webkit-user-select:none}
body.papilot-region [data-papilot-file][data-papilot-lines]{cursor:crosshair}
.papilot-region-box{position:fixed;z-index:9999;pointer-events:none;border:2px solid ${accent};border-radius:4px;background:color-mix(in srgb,${accent} 16%,transparent)}
.papilot-inflight{cursor:pointer}
[data-papilot-inflight]::before{content:attr(data-papilot-inflight);display:inline-block;margin-right:.5em;padding:.05em .45em;
  border-radius:999px;background:#9333ea;color:#fff;font-size:.72em;font-weight:600;vertical-align:super;white-space:nowrap}
@keyframes papilot-flash{0%,60%{background:color-mix(in srgb,#eab308 45%,transparent)}100%{background:transparent}}
.papilot-flash{animation:papilot-flash 1.6s ease-out;border-radius:4px}
@media (prefers-reduced-motion:reduce){.papilot-flash{animation:none;outline:2px solid #eab308;outline-offset:2px}}
.papilot-evidence-tag{display:inline-flex;gap:2px;vertical-align:super;margin-left:.45em;padding:2px 3px;border:1px solid ${line};
  border-radius:999px;background:${page};cursor:pointer}
.papilot-evidence-tag>span{width:7px;height:7px;border-radius:50%;background:#888}
.papilot-evidence-tag>[data-verdict=supported]{background:#16a34a}
.papilot-evidence-tag>[data-verdict=partial]{background:#d97706}
.papilot-evidence-tag>[data-verdict=unsupported]{background:#dc2626}
.papilot-evidence-tag>[data-verdict=suggested]{background:${accent}}
.papilot-evidence-tag:focus-visible{outline:2px solid ${accent};outline-offset:1px}
`;
}

interface FrameHandlers {
  onImage: (src: string, alt: string) => void;
  onTap: (tap: TapInfo) => void;
  onRegion: (draft: Draft, point: { x: number; y: number }) => void;
  onSelection: (offer: SelectionOffer | null) => void;
  onScroll: () => void;
  tool: () => PdfTool;
  /** Reference preview, as PdfPeek on the PDF: null closes, 'leave' bridges. */
  onPeek: (peek: Peek | null) => void;
  onPeekLeave: () => void;
  peekEnabled: () => boolean;
  onEvidence: (ids: string[]) => void;
}
function anchorOf(element: Element | null): HtmlAnchor | null {
  const stamped = element?.closest?.('[data-papilot-file][data-papilot-lines]');
  const file = stamped?.getAttribute('data-papilot-file'), range = stamped?.getAttribute('data-papilot-lines');
  const match = range && /^(\d+)(?:-(\d+))?$/.exec(range.trim());
  if (!stamped || !file || !match) return null;
  const first = Number(match[1]);
  return { file, lines: [first, Math.max(first, Number(match[2] ?? match[1]))], kind: stamped.getAttribute('data-papilot-kind') || 'para' };
}
const quoteOf = (element: Element) => (element.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 500);
// A sticky point's quote carries the words around the tap with ‸ where the
// point falls, as the PDF point tool quotes its line.
function pointQuoteOf(doc: Document, stamped: Element, clientX: number, clientY: number): string {
  const fallback = ('\u2038 ' + quoteOf(stamped)).slice(0, 500);
  try {
    const anyDoc = doc as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null;
      caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null };
    let node: Node | null = null, offset = 0;
    const range = anyDoc.caretRangeFromPoint?.(clientX, clientY);
    if (range) { node = range.startContainer; offset = range.startOffset; }
    else { const pos = anyDoc.caretPositionFromPoint?.(clientX, clientY); if (pos) { node = pos.offsetNode; offset = pos.offset; } }
    if (!node || !stamped.contains(node)) return fallback;
    const before = doc.createRange(); before.selectNodeContents(stamped); before.setEnd(node, offset);
    const after = doc.createRange(); after.selectNodeContents(stamped); after.setStart(node, offset);
    const head = before.toString().replace(/\s+/g, ' ').trim().slice(-200);
    const tail = after.toString().replace(/\s+/g, ' ').trim().slice(0, 300);
    return [head, '\u2038', tail].filter(Boolean).join(' ').slice(0, 500) || fallback;
  } catch { return fallback; }
}

function prepareDocument(doc: Document, size: number, handlers: () => FrameHandlers, frame: () => HTMLIFrameElement | null) {
  doc.documentElement.style.setProperty('--papilot-reading-scale', String(size / 100));
  let style = doc.getElementById('papilot-reading-style') as HTMLStyleElement | null;
  if (!style) {
    style = doc.createElement('style');
    style.id = 'papilot-reading-style';
    doc.head.append(style);
  }
  style.textContent = readingStyle();
  for (const paragraph of doc.querySelectorAll('p')) paragraph.classList.add('papilot-para');
  // A wide table scrolls inside its own box instead of stretching the column.
  for (const table of doc.querySelectorAll('table')) {
    if (table.parentElement?.classList.contains('papilot-scroll')) continue;
    const box = doc.createElement('div');
    box.className = 'papilot-scroll';
    table.replaceWith(box);
    box.append(table);
  }
  if (!doc.documentElement.dataset.papilotReading) {
    doc.documentElement.dataset.papilotReading = '1';
    doc.addEventListener('scroll', () => handlers().onScroll(), { passive: true });
    // Hand tool: drag anywhere to move around the document, as on the PDF.
    let drag: { x: number; y: number; left: number; top: number } | null = null;
    doc.addEventListener('pointerdown', event => {
      if (handlers().tool() !== 'hand') return;
      drag = { x: event.clientX, y: event.clientY, left: doc.documentElement.scrollLeft, top: doc.documentElement.scrollTop };
      doc.body.classList.add('papilot-hand');
    });
    doc.addEventListener('pointermove', event => {
      if (!drag) return;
      doc.documentElement.scrollTo(drag.left - (event.clientX - drag.x), drag.top - (event.clientY - drag.y));
    });
    doc.addEventListener('pointerup', () => { drag = null; doc.body.classList.remove('papilot-hand'); });
    // Region tool: drag a box over the column; the stamped passages it
    // intersects become the note, quoted by their text. Document-level
    // listeners keep the drag alive outside the box (modern-web-guidance
    // "drag": primary button only, touch-action none while the tool is on).
    let regionDrag: { x: number; y: number; box: HTMLDivElement } | null = null;
    const endRegion = (event: PointerEvent, commit: boolean) => {
      const start = regionDrag; regionDrag = null;
      start?.box.remove();
      if (!start || !commit) return;
      const left = Math.min(start.x, event.clientX), right = Math.max(start.x, event.clientX);
      const top = Math.min(start.y, event.clientY), bottom = Math.max(start.y, event.clientY);
      if (right - left <= 8 && bottom - top <= 8) return;
      const hit = [...doc.querySelectorAll('[data-papilot-file][data-papilot-lines]')].filter(element => {
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && rect.left < right && rect.right > left && rect.top < bottom && rect.bottom > top;
      });
      const leaf = hit.filter(element => !hit.some(other => other !== element && element.contains(other)));
      const anchors = leaf.map(element => anchorOf(element)).filter((anchor): anchor is HtmlAnchor => Boolean(anchor));
      if (!leaf.length || !anchors.length) return;
      const first = anchors[0]!;
      const anchor = anchors.every(item => item.file === first.file)
        ? { ...first, lines: [Math.min(...anchors.map(item => item.lines[0])), Math.max(...anchors.map(item => item.lines[1]))] as [number, number] }
        : first;
      const quote = leaf.map(element => quoteOf(element)).filter(Boolean).join(' ').slice(0, 500);
      const frameBox = frame()?.getBoundingClientRect();
      handlers().onRegion({ anchor, quote }, { x: (frameBox?.left ?? 0) + event.clientX, y: (frameBox?.top ?? 0) + event.clientY });
    };
    doc.addEventListener('pointerdown', event => {
      if (handlers().tool() !== 'region' || event.button !== 0) return;
      event.preventDefault();
      const box = doc.createElement('div');
      box.className = 'papilot-region-box';
      box.style.left = event.clientX + 'px'; box.style.top = event.clientY + 'px';
      doc.body.append(box);
      regionDrag = { x: event.clientX, y: event.clientY, box };
    });
    doc.addEventListener('pointermove', event => {
      if (!regionDrag) return;
      const { x, y, box } = regionDrag;
      box.style.left = Math.min(x, event.clientX) + 'px';
      box.style.top = Math.min(y, event.clientY) + 'px';
      box.style.width = Math.abs(event.clientX - x) + 'px';
      box.style.height = Math.abs(event.clientY - y) + 'px';
    });
    doc.addEventListener('pointerup', event => endRegion(event, true));
    doc.addEventListener('pointercancel', event => endRegion(event, false));
    // Reference preview: hovering an internal link (or focusing it, or
    // Alt-clicking) shows where it leads without leaving the passage, as
    // PdfPeek does on the PDF. Marking tools own the pointer instead.
    let peekTimer: ReturnType<typeof setTimeout> | undefined, peekLink: HTMLAnchorElement | null = null;
    const internalTarget = (link: HTMLAnchorElement | null) => {
      const href = link?.getAttribute('href') || '';
      if (!link || !href.startsWith('#') || href.length < 2) return null;
      let id = href.slice(1);
      try { id = decodeURIComponent(id); } catch { /* keep the raw id */ }
      const target = doc.getElementById(id);
      return target ? { link, target } : null;
    };
    const showPeek = (link: HTMLAnchorElement) => {
      const found = internalTarget(link);
      if (!found || !handlers().peekEnabled()) return;
      const { target } = found;
      const heading = /^H[1-6]$/.test(target.tagName) ? target
        : target.querySelector('h1,h2,h3,h4,h5,h6') || target.closest('section,article,div')?.querySelector(':scope > h1,:scope > h2,:scope > h3,:scope > h4');
      const title = (heading?.textContent || link.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 160);
      const first = [...target.querySelectorAll('p,li,td')].find(element => (element.textContent || '').trim().length > 20);
      let body = ((first || target).textContent || '').replace(/\s+/g, ' ').trim();
      if (title && body.startsWith(title)) body = body.slice(title.length).trim();
      const rect = link.getBoundingClientRect(), box = frame()?.getBoundingClientRect();
      const y = (box?.top ?? 0) + rect.bottom;
      handlers().onPeek({ title: title || t('Preview'), body: body.slice(0, 600),
        x: (box?.left ?? 0) + rect.left, y, above: y > window.innerHeight - 240 });
    };
    const schedulePeek = (link: HTMLAnchorElement | null, immediate = false) => {
      clearTimeout(peekTimer);
      if (!link || !internalTarget(link) || !handlers().peekEnabled()) { peekLink = null; return; }
      peekLink = link;
      if (immediate) showPeek(link);
      else peekTimer = setTimeout(() => { if (peekLink === link) showPeek(link); }, 400);
    };
    doc.addEventListener('pointerover', event => {
      if (event.pointerType !== 'mouse' || event.buttons) return;
      const link = (event.target as Element).closest?.('a[href^="#"]') as HTMLAnchorElement | null;
      if (link && link !== peekLink) schedulePeek(link);
    });
    doc.addEventListener('pointerout', event => {
      if (!peekLink || !peekLink.contains(event.target as Node)) return;
      if (event.relatedTarget instanceof Node && peekLink.contains(event.relatedTarget)) return;
      clearTimeout(peekTimer); peekLink = null;
      handlers().onPeekLeave();
    });
    doc.addEventListener('focusin', event => {
      const link = (event.target as Element).closest?.('a[href^="#"]') as HTMLAnchorElement | null;
      if (link?.matches(':focus-visible')) schedulePeek(link);
    });
    doc.addEventListener('focusout', event => {
      if (peekLink && event.target === peekLink && !(event.relatedTarget instanceof Node && peekLink.contains(event.relatedTarget))) {
        clearTimeout(peekTimer); peekLink = null; handlers().onPeek(null);
      }
    });
    doc.addEventListener('keydown', event => {
      if (event.key === 'Escape' && peekLink) { clearTimeout(peekTimer); peekLink = null; handlers().onPeek(null); }
    });
    doc.addEventListener('click', event => {
      const target = event.target as Element;
      const evidenceTag = target.closest?.('.papilot-evidence-tag') as HTMLElement | null;
      if (evidenceTag) {
        event.preventDefault(); event.stopPropagation();
        handlers().onEvidence((evidenceTag.dataset.marks || '').split(' ').filter(Boolean));
        return;
      }
      const peeked = target.closest?.('a[href^="#"]') as HTMLAnchorElement | null;
      if (peeked && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && internalTarget(peeked) && handlers().peekEnabled()) {
        event.preventDefault(); event.stopPropagation();
        schedulePeek(peeked, true);
        return;
      }
      handlers().onPeek(null);
      const image = target.closest?.('img');
      const box = frame()?.getBoundingClientRect();
      const point = { x: (box?.left ?? 0) + event.clientX, y: (box?.top ?? 0) + event.clientY };
      if (image && !anchorOf(target)) {
        event.preventDefault();
        handlers().onImage((image as HTMLImageElement).currentSrc || (image as HTMLImageElement).src, (image as HTMLImageElement).alt || '');
        return;
      }
      // References and citations stay in the document; links out open a tab
      // instead of replacing the reading view inside the frame.
      const link = target.closest?.('a[href]') as HTMLAnchorElement | null;
      if (link && /^https?:\/\//i.test(link.href) && new URL(link.href).origin !== location.origin) {
        event.preventDefault();
        window.open(link.href, '_blank', 'noopener');
        return;
      }
      if (link) return;
      // The region tool only marks by dragging a box; a plain tap is not a note.
      if (handlers().tool() === 'region') return;
      // A tap on a stamped passage opens its note sheet; a live selection is
      // the selection flow's, and unstamped passages stay read-only.
      if (doc.getSelection()?.toString().trim()) return;
      let stamped = target.closest?.('[data-papilot-file][data-papilot-lines]');
      if (!stamped && handlers().tool() === 'point') {
        // A sticky note lands on the nearest stamped passage.
        let best = Infinity;
        for (const element of doc.querySelectorAll('[data-papilot-file][data-papilot-lines]')) {
          const rect = element.getBoundingClientRect();
          const distance = Math.abs(rect.top + rect.height / 2 - event.clientY);
          if (distance < best) { best = distance; stamped = element; }
        }
      }
      const anchor = stamped ? anchorOf(stamped) : null;
      if (stamped && anchor) handlers().onTap({ anchor, quote: quoteOf(stamped),
        ...(handlers().tool() === 'point' ? { pointQuote: pointQuoteOf(doc, stamped, event.clientX, event.clientY) } : {}), ...point,
        ...(image ? { image: { src: (image as HTMLImageElement).currentSrc || (image as HTMLImageElement).src, alt: (image as HTMLImageElement).alt || '' } } : {}) });
    });
    // Selected text offers a note on the passage it sits in. The offer is
    // placed in the parent page, so the frame's offset is added here.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const offerSelection = () => {
      const selection = doc.getSelection(), quote = selection?.toString().replace(/\s+/g, ' ').trim() || '';
      const node = selection?.anchorNode;
      const element = node instanceof Element ? node : node?.parentElement;
      const anchor = handlers().tool() !== 'region' && quote.length >= 2 && selection && !selection.isCollapsed ? anchorOf(element ?? null) : null;
      if (!anchor || !selection) { handlers().onSelection(null); return; }
      const rect = selection.getRangeAt(0).getBoundingClientRect();
      const box = frame()?.getBoundingClientRect();
      handlers().onSelection({ anchor, quote: quote.slice(0, 500),
        x: (box?.left ?? 0) + rect.left + rect.width / 2, y: (box?.top ?? 0) + rect.top });
    };
    doc.addEventListener('selectionchange', () => { clearTimeout(timer); timer = setTimeout(offerSelection, 250); });
    doc.addEventListener('touchend', () => { clearTimeout(timer); timer = setTimeout(offerSelection, 350); });
  }
}

export const HtmlReading = forwardRef<HtmlReadingHandle, {
  projectId: string;
  /** The PDF build on screen; a new build may mean a new reading view. */
  buildKey?: string;
  load: () => Promise<HtmlReadingState>;
  lead?: ReactNode;
  tools?: ReactNode;
  onBackToPdf: () => void;
  /** The manuscript's notes, shared with the PDF side. */
  notes?: Annotation[];
  onAnnotate?: (quote: string, comment: string, anchor: HtmlAnchor, htmlKey: string, options?: HtmlNoteOptions) => Promise<void>;
  /** The note selected in the sidebar/library, shared with the PDF side. */
  active?: string;
  /** Ask to scroll a note into view (sidebar/library click), even if already active. */
  locate?: { id: string; at: number } | null;
  onSelectNote?: (note: Annotation) => void;
  onDeselect?: () => void;
  group?: NoteGroup | null;
  onGroupChange?: (group: NoteGroup | null) => void;
  history?: { canUndo: boolean; canRedo: boolean; undo: () => void; redo: () => void };
  markingDisabled?: boolean;
  onSource?: (anchor: HtmlAnchor) => void;
  noteActions?: HtmlNoteActions;
  inFlightMarks?: InFlightMark[];
  /** Open the task an in-flight mark belongs to, as its PDF tag does. */
  onOpenTask?: (taskId: string) => void;
  onViewInPdf?: (anchor: HtmlAnchor) => void;
  /** Working-tree diffs of the manuscript sources, for the change cards. */
  loadDiffs?: () => Promise<{ path: string; diff: string }[]>;
  onOpenChanges?: () => void;
  /** Citation-check marks, shared with the PDF margin (PaperEvidence). */
  evidence?: EvidenceMark[];
  evidenceActions?: EvidenceActions;
  evidenceFocus?: { id: string; at: number } | null;
}>(function HtmlReading({ projectId, buildKey, load, lead, tools, onBackToPdf, notes = [], onAnnotate, onViewInPdf, loadDiffs, onOpenChanges,
  active = '', locate, onSelectNote, onDeselect, group = null, onGroupChange, history, markingDisabled, onSource, noteActions, inFlightMarks = [], onOpenTask,
  evidence = [], evidenceActions, evidenceFocus }, ref) {
  const [state, setState] = useState<HtmlReadingState | null>(null);
  const [loadError, setLoadError] = useState('');
  const [shownKey, setShownKey] = useState('');
  const [size, setSize] = useState(savedSize);
  const [zoom, setZoom] = useState<{ src: string; alt: string } | null>(null);
  const [retry, setRetry] = useState(0);
  const frame = useRef<HTMLIFrameElement>(null);
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const zoomRef = useRef(setZoom);
  zoomRef.current = setZoom;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [comment, setComment] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [offer, setOffer] = useState<SelectionOffer | null>(null);
  const [cards, setCards] = useState<HtmlChangeCard[]>([]);
  const [showCards, setShowCards] = useState(false);
  // Notes saved here mark their passage at once, before the shared notes
  // list comes back with the source anchor on the saved note.
  const [savedHere, setSavedHere] = useState<{ key: string; quote: string }[]>([]);
  // The same marking tools as the PDF rail, adapted to stamped passages.
  const [tool, setTool] = useState<PdfTool>('select');
  const toolRef = useRef(tool); toolRef.current = tool;
  const stamps = useStamps();
  const [locked, setLocked] = useState<number | null>(null);
  const [wheel, setWheel] = useState<{ x: number; y: number; draft: Draft } | null>(null);
  const [markError, setMarkError] = useState('');
  const [dismissed, setDismissed] = useState<Annotation | null>(null);
  const [editingNote, setEditingNote] = useState<{ id: string; value: string } | null>(null);
  const [busyNote, setBusyNote] = useState('');
  const [suggestionId, setSuggestionId] = useState('');
  const draftSeq = useRef(0);
  const typelessPending = useRef<{ current: boolean } | null>(null);
  // The sheet obeys the same lock as the PDF card: while a task is being
  // sent (or note actions are disabled) nothing in it can save.
  const sheetLocked = Boolean(markingDisabled || noteActions?.disabled);
  const [outline, setOutline] = useState<{ title: string; level: number; page: number; top: number | null; dest: unknown }[]>([]);
  const [section, setSection] = useState(-1);
  const [progress, setProgress] = useState(0);
  const navStack = useRef<{ back: number[]; forward: number[] }>({ back: [], forward: [] });
  const [, setNavTick] = useState(0);
  const [findOpen, setFindOpen] = useState(false);
  const [wide, setWide] = useState(false);
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState<Element[]>([]);
  const [matchIndex, setMatchIndex] = useState(0);
  const findInput = useRef<HTMLInputElement>(null);
  const bookmarkKey = 'papilot:html-anchors:' + projectId;
  const [bookmarks, setBookmarks] = useState<HtmlBookmark[]>(() => readBookmarks(bookmarkKey));
  const [anchorsOpen, setAnchorsOpen] = useState(false);
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  // Which saved places the current document still holds, by source line;
  // null until the frame is read. The rest fall back to their fraction.
  const [relocated, setRelocated] = useState<Set<string> | null>(null);
  const anchorsId = useId(), anchorsTrigger = useRef<HTMLButtonElement>(null), anchorsPanel = useRef<HTMLDivElement>(null);
  const anchorsFocus = useRef<string | null>(null), currentBookmark = useRef<string | null>(null);
  const [peek, setPeek] = useState<Peek | null>(null);
  const peekLeave = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [evidenceOpen, setEvidenceOpen] = useState<string[] | null>(null);
  const suggestions = notes.filter(note => note.aiReview);
  const lockedStamp = locked === null ? undefined : stamps[locked];
  const saveNote = useCallback(async (draft: Draft, comment: string, options?: HtmlNoteOptions) => {
    if (!onAnnotate) return;
    setMarkError('');
    try {
      await onAnnotate(draft.quote, comment, draft.anchor, shownKey, options);
      setSavedHere(current => [...current, { key: anchorKey(draft.anchor), quote: draft.quote }]);
    } catch (error) { setMarkError(error instanceof Error ? error.message : String(error)); }
  }, [onAnnotate, shownKey]);
  const openDraft = useCallback((next: Draft) => {
    setDraft({ ...next, opened: ++draftSeq.current });
    setComment(''); setSaveError(''); setEditingNote(null); setOffer(null); setSuggestionId('');
  }, []);
  const mark = useCallback((draft: Draft, chosen: PdfTool, point?: { x: number; y: number }) => {
    if (!onAnnotate || markingDisabled) return;
    if (chosen === 'delete') { void saveNote(draft, '', { kind: 'delete' }); return; }
    if (chosen === 'source') { onSource?.(draft.anchor); return; }
    if (chosen === 'magic') {
      if (lockedStamp) void saveNote(draft, lockedStamp.instruction, { stamp: lockedStamp.label });
      else setWheel({ x: point?.x ?? window.innerWidth / 2, y: point?.y ?? window.innerHeight / 2, draft });
      return;
    }
    if ((chosen === 'note' || chosen === 'region') && group) { void saveNote(draft, '', { group }); return; }
    // A sticky point never takes the group color, as on the PDF.
    if (chosen === 'point') { openDraft({ ...draft, kind: 'point' }); return; }
    openDraft(draft);
  }, [onAnnotate, markingDisabled, lockedStamp, group, onSource, saveNote, openDraft]);
  const chooseTool = useCallback((next: PdfTool) => {
    setTool(next); setWheel(null);
    if (next === 'magic') loadStamps();
    if (next !== 'magic') setLocked(null);
  }, []);
  const lockSlot = useCallback((slot: number | null) => {
    if (slot === null || !stamps[slot]) { setLocked(null); return; }
    setTool('magic'); setLocked(slot);
  }, [stamps]);

  const handlersRef = useRef<FrameHandlers>(null as unknown as FrameHandlers);
  handlersRef.current = {
    onImage: (src, alt) => setZoom({ src, alt }),
    tool: () => toolRef.current,
    onScroll: () => {
      setPeek(current => current ? null : current);
      const doc = frame.current?.contentDocument;
      if (!doc?.documentElement) return;
      const el = doc.documentElement;
      const max = el.scrollHeight - el.clientHeight;
      setProgress(max > 0 ? Math.min(1, el.scrollTop / max) : 0);
      let current = -1;
      doc.querySelectorAll('h1,h2,h3,h4').forEach((heading, index) => {
        if (heading.getBoundingClientRect().top <= 80) current = index;
      });
      setSection(current);
    },
    onRegion: (regionDraft, point) => mark(regionDraft, 'region', point),
    onTap: tap => {
      if (toolRef.current === 'hand') return;
      if (toolRef.current === 'select' && tap.image) { setZoom(tap.image); return; }
      if (toolRef.current === 'select') {
        // The purple in-flight bar opens its task, as its PDF tag does.
        const flight = inFlightMarks.find(item => item.note.source?.file === tap.anchor.file && overlaps(item.note.source.lines, tap.anchor.lines));
        if (flight && onOpenTask) { onOpenTask(flight.taskId); return; }
        const placed = notes.find(note => note.source?.file === tap.anchor.file && overlaps(note.source.lines, tap.anchor.lines));
        if (placed) onSelectNote?.(placed); else onDeselect?.();
      }
      if (toolRef.current === 'point') { mark({ anchor: tap.anchor, quote: tap.pointQuote || tap.quote }, 'point', tap); return; }
      mark(tap, toolRef.current, tap);
    },
    onSelection: next => {
      if (!next || !onAnnotate) { setOffer(null); return; }
      const chosen = toolRef.current;
      if (chosen === 'magic' || chosen === 'delete' || chosen === 'source') { mark(next, chosen, next); setOffer(null); }
      else if (chosen === 'note' && group) { mark(next, chosen, next); setOffer(null); }
      else setOffer(next);
    },
    onPeek: next => { clearTimeout(peekLeave.current); setPeek(next); },
    // A short bridge lets the pointer cross from the link to the preview.
    onPeekLeave: () => { clearTimeout(peekLeave.current); peekLeave.current = setTimeout(() => setPeek(null), 300); },
    peekEnabled: () => toolRef.current === 'select' && !draft && !wheel,
    onEvidence: ids => { if (ids.length) setEvidenceOpen(ids); },
  };
  const marksRef = useRef({ notes, savedHere, cards, active, inFlightMarks, evidence });
  marksRef.current = { notes, savedHere, cards, active, inFlightMarks, evidence };

  // Note counts and changed passages are stamped back onto the framed
  // document: a note belongs to a passage when its source anchor overlaps.
  const syncMarks = useCallback(() => {
    const doc = frame.current?.contentDocument;
    if (!doc?.body) return;
    const { notes: current, savedHere: local, cards: changed, active: activeId, inFlightMarks: flying, evidence: checked } = marksRef.current;
    for (const element of doc.querySelectorAll('[data-papilot-file][data-papilot-lines]')) {
      const anchor = anchorOf(element);
      if (!anchor) continue;
      const placed = current.filter(note => note.source?.file === anchor.file && overlaps(note.source.lines, anchor.lines));
      const extra = local.filter(entry => entry.key === anchorKey(anchor) && !placed.some(note => note.quote === entry.quote)).length;
      const count = placed.length + extra;
      element.classList.toggle('papilot-annotated', count > 0);
      if (count > 0) element.setAttribute('data-papilot-notes', `\u270e ${count}`);
      else element.removeAttribute('data-papilot-notes');
      element.classList.toggle('papilot-changed',
        changed.some(card => card.file === anchor.file && overlaps(card.lines, anchor.lines)));
      element.classList.toggle('papilot-active', placed.some(note => note.id === activeId));
      element.classList.toggle('papilot-deleted', placed.some(note => note.kind === 'delete'));
      const flight = flying.find(mark => mark.note.source?.file === anchor.file && overlaps(mark.note.source.lines, anchor.lines));
      element.classList.toggle('papilot-inflight', Boolean(flight));
      if (flight) {
        element.setAttribute('data-papilot-inflight', '\u25b6 ' + t('Review'));
        element.setAttribute('title', `${flight.title} \u00b7 ${flightStatus(flight)}`);
      } else {
        element.removeAttribute('data-papilot-inflight');
        element.removeAttribute('title');
      }
      // Citation-check marks beside their paragraph, as in the PDF margin:
      // one dot per checked citation, coloured by verdict; clicking opens
      // the same findings the PDF card shows.
      const marks = checked.filter(mark => sameFile(mark.file, anchor.file)
        && mark.line >= anchor.lines[0] && mark.line <= anchor.lines[1]
        && ![...element.querySelectorAll('[data-papilot-file][data-papilot-lines]')].some(child => {
          const inner = anchorOf(child);
          return inner && sameFile(inner.file, anchor.file) && mark.line >= inner.lines[0] && mark.line <= inner.lines[1];
        }));
      let tag = element.querySelector(':scope > .papilot-evidence-tag') as HTMLButtonElement | null;
      if (!marks.length) { tag?.remove(); continue; }
      const ids = marks.map(mark => mark.id).join(' ');
      if (!tag) {
        tag = doc.createElement('button');
        tag.type = 'button';
        tag.className = 'papilot-evidence-tag';
        element.append(tag);
      }
      if (tag.dataset.marks !== ids) {
        tag.dataset.marks = ids;
        tag.setAttribute('aria-label', t('Citation check: {verdicts}', {
          verdicts: marks.flatMap(mark => mark.suggestion
            ? [`${mark.suggestion.key} ${verdictName('suggested')}`]
            : mark.findings.map(finding => `${finding.key} ${verdictName(finding.verdict)}`)).join(', '),
        }));
        tag.replaceChildren(...marks.flatMap(mark => mark.suggestion ? ['suggested'] : mark.findings.map(finding => finding.verdict))
          .map(verdict => { const dot = doc.createElement('span'); dot.dataset.verdict = verdict; return dot; }));
      }
    }
  }, []);
  useEffect(() => { syncMarks(); }, [notes, savedHere, cards, shownKey, active, inFlightMarks, evidence, syncMarks]);

  const refreshCards = useCallback(async () => {
    if (!loadDiffs) return;
    try {
      const diffs = await loadDiffs();
      setCards(diffs.flatMap(entry => changeCards(entry.path, entry.diff)));
    } catch { /* The cards are an entry point; Changes mode reports errors. */ }
  }, [loadDiffs]);
  useEffect(() => { void refreshCards(); }, [refreshCards, buildKey]);

  const closeDraft = useCallback(() => {
    setDraft(null); setComment(''); setSaveError(''); setEditingNote(null);
  }, []);
  // Enter saves and includes the note in the task ('quote'); Escape or a
  // click outside saves without including it ('close'). Empty text is
  // discarded either way, and a locked sheet keeps its text, as the PDF
  // card does while busy.
  const saveDraft = async (action: 'quote' | 'close') => {
    if (!draft || !onAnnotate || saving || typelessPending.current?.current) return;
    const text = comment.trim();
    if (!text) { closeDraft(); return; }
    if (sheetLocked) return;
    setSaving(true); setSaveError('');
    try {
      await onAnnotate(draft.quote, text, draft.anchor, shownKey,
        { ...(draft.kind ? { kind: draft.kind } : {}), ...(action === 'quote' ? { quote: true } : {}) });
      setSavedHere(current => [...current, { key: anchorKey(draft.anchor), quote: draft.quote }]);
      closeDraft();
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally { setSaving(false); }
  };
  const noteNumber = (note: Annotation) => notes.findIndex(item => item.id === note.id) + 1;
  // Editing follows the PDF card: a delete mark's text is its replacement
  // (empty deletes), a group highlight can stand empty, and clearing any
  // other note discards the edit instead of saving an empty comment.
  const saveEdit = async (note: Annotation, action: 'quote' | 'keep') => {
    if (!noteActions || busyNote) return;
    const value = (editingNote?.id === note.id ? editingNote.value : note.comment).trim();
    if (!value && note.kind !== 'delete' && !note.group) { setEditingNote(null); return; }
    if (sheetLocked) return;
    setBusyNote(note.id); setSaveError('');
    try {
      await noteActions.edit(note, value);
      if (action === 'quote' && !noteActions.has(note)) noteActions.toggle(note);
      setEditingNote(null);
    } catch (error) { setSaveError(error instanceof Error ? error.message : String(error)); }
    finally { setBusyNote(''); }
  };
  const regroupNote = async (note: Annotation, next: NoteGroup | null) => {
    if (!noteActions || sheetLocked || busyNote) return;
    setBusyNote(note.id); setSaveError('');
    try { await noteActions.regroup(note, next); }
    catch (error) { setSaveError(error instanceof Error ? error.message : String(error)); }
    finally { setBusyNote(''); }
  };
  const removeNote = async (note: Annotation) => {
    if (!noteActions || sheetLocked || busyNote) return;
    setBusyNote(note.id); setSaveError('');
    try {
      await noteActions.remove(note);
      setDismissed(note);
      if (editingNote?.id === note.id) setEditingNote(null);
      if (suggestionId === note.id) {
        const rest = suggestions.filter(item => item.id !== note.id);
        const index = suggestions.findIndex(item => item.id === note.id);
        const next = rest[Math.min(index, rest.length - 1)];
        if (next) { setSuggestionId(next.id); onSelectNote?.(next); locateNote(next); }
        else { setSuggestionId(''); onDeselect?.(); }
      }
    } catch (error) { setSaveError(error instanceof Error ? error.message : String(error)); }
    finally { setBusyNote(''); }
  };
  const draftNotes = draft ? notes.filter(note => note.source?.file === draft.anchor.file && overlaps(note.source.lines, draft.anchor.lines)) : [];

  useEffect(() => {
    let cancelled = false, timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const next = await load();
        if (cancelled) return;
        setLoadError('');
        setState(next);
        if (next.key && (next.status === 'ready' || next.status === 'building')) setShownKey(next.key);
        // Building polls fast; a failed or unavailable conversion with an old
        // copy showing retries slowly instead of hashing sources every 2s;
        // ready rechecks occasionally so external source edits refresh.
        const delay = next.status === 'building' ? 2000
          : next.status === 'ready' ? 30_000
          : next.stale ? 30_000 : 0;
        if (delay) timer = setTimeout(poll, delay);
      } catch (error) {
        if (cancelled) return;
        setLoadError(error instanceof Error ? error.message : String(error));
        timer = setTimeout(poll, 5000);
      }
    };
    void poll();
    return () => { cancelled = true; clearTimeout(timer); };
    // A new PDF build or an explicit retry asks the server again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, buildKey, retry]);

  const applyToFrame = useCallback(() => {
    const doc = frame.current?.contentDocument;
    if (doc?.body) {
      prepareDocument(doc, sizeRef.current, () => handlersRef.current, () => frame.current);
      doc.body.classList.toggle('papilot-region', toolRef.current === 'region');
      syncMarks();
      setOutline([...doc.querySelectorAll('h1,h2,h3,h4')].map((heading, index) => ({
        title: (heading.textContent || '').replace(/\s+/g, ' ').trim(),
        level: Number(heading.tagName[1]) - 1, page: index + 1, top: null, dest: index,
      })).filter(item => item.title));
      handlersRef.current.onScroll();
    }
  }, [syncMarks]);

  const scrollFraction = () => {
    const el = frame.current?.contentDocument?.documentElement;
    if (!el) return 0;
    const max = el.scrollHeight - el.clientHeight;
    return max > 0 ? el.scrollTop / max : 0;
  };
  const goFraction = (fraction: number, record = true) => {
    const el = frame.current?.contentDocument?.documentElement;
    if (!el) return;
    if (record) { navStack.current.back.push(scrollFraction()); navStack.current.forward = []; setNavTick(v => v + 1); }
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollTo({ top: fraction * Math.max(0, el.scrollHeight - el.clientHeight), behavior: reduced ? 'auto' : 'smooth' });
  };
  const goElement = (element: Element | null | undefined) => {
    if (!element) return;
    navStack.current.back.push(scrollFraction()); navStack.current.forward = []; setNavTick(v => v + 1);
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    element.scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' });
  };
  const travel = (direction: 'back' | 'forward') => {
    const from = direction === 'back' ? navStack.current.back : navStack.current.forward;
    const to = direction === 'back' ? navStack.current.forward : navStack.current.back;
    const target = from.pop();
    if (target === undefined) return;
    to.push(scrollFraction()); setNavTick(v => v + 1);
    goFraction(target, false);
  };
  // Sidebar/library click: scroll the note's passage into view and flash it.
  const locateNote = useCallback((note: Annotation) => {
    const doc = frame.current?.contentDocument;
    if (!doc || !note.source) return;
    for (const element of doc.querySelectorAll('[data-papilot-file][data-papilot-lines]')) {
      const anchor = anchorOf(element);
      if (anchor && anchor.file === note.source.file && overlaps(anchor.lines, note.source.lines)) {
        goElement(element);
        element.classList.add('papilot-active');
        setTimeout(() => syncMarks(), 1600);
        return;
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncMarks]);
  useEffect(() => {
    if (!locate) return;
    const note = notes.find(item => item.id === locate.id);
    if (note) locateNote(note);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locate]);
  useEffect(() => {
    if (!active) return;
    const note = notes.find(item => item.id === active);
    if (note) locateNote(note);
    // Only when the selection changes, not on every notes refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);
  // A suggestion selected elsewhere (sidebar, library) opens its card here,
  // like the active PDF suggestion card.
  useEffect(() => {
    if (active && suggestions.some(note => note.id === active)) setSuggestionId(active);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);
  const suggestionIndex = suggestions.findIndex(note => note.id === suggestionId);
  const suggestion = !draft && suggestionIndex >= 0 ? suggestions[suggestionIndex] : undefined;
  const stepSuggestion = useCallback((direction: -1 | 1) => {
    if (sheetLocked) return;
    const index = suggestions.findIndex(note => note.id === suggestionId);
    const next = suggestions[index + direction];
    if (!next) return;
    setSuggestionId(next.id);
    onSelectNote?.(next);
    locateNote(next);
  }, [sheetLocked, suggestions, suggestionId, onSelectNote, locateNote]);
  // Arrow keys step through suggestions while the card is open, as on the
  // PDF. A keyboard module elsewhere can drive the same navigation by
  // dispatching window CustomEvent('papilot:html-suggestion-nav',
  // { detail: { direction: -1 | 1 } }); it is honoured only while the
  // suggestion card is open.
  useEffect(() => {
    if (!suggestion) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key === 'Escape') {
        const target = event.target as Element | null;
        if (target?.closest('input,textarea,select,[contenteditable]')) return;
        event.preventDefault(); event.stopPropagation();
        const close = () => { setSuggestionId(''); setEditingNote(null); onDeselect?.(); };
        if (editingNote?.id === suggestion.id) void saveEdit(suggestion, 'keep').then(close);
        else close();
        return;
      }
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      const target = event.target as Element | null;
      if (target?.closest('input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="combobox"],[role="menu"],[role="listbox"]')) return;
      if (window.getSelection()?.isCollapsed === false) return;
      event.preventDefault(); event.stopPropagation();
      stepSuggestion(event.key === 'ArrowLeft' ? -1 : 1);
    };
    const onEvent = (event: Event) => {
      const direction = (event as CustomEvent<{ direction?: number }>).detail?.direction;
      if (direction === -1 || direction === 1) stepSuggestion(direction);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('papilot:html-suggestion-nav', onEvent);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('papilot:html-suggestion-nav', onEvent);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [suggestion, stepSuggestion, editingNote]);
  useEffect(() => {
    if (!draft) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      const target = event.target as Element | null;
      if (target?.closest('input,textarea,select,[contenteditable]')) return;
      event.preventDefault();
      void saveDraft('close');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // saveDraft reads the current draft/comment; rebind when they change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, comment, sheetLocked, saving]);
  // The region tool owns touch drags inside the frame.
  useEffect(() => {
    frame.current?.contentDocument?.body?.classList.toggle('papilot-region', tool === 'region');
  }, [tool, shownKey]);

  // Find in the framed document, mirroring the PDF find bar.
  const runFind = useCallback((text: string) => {
    setQuery(text);
    const doc = frame.current?.contentDocument;
    if (!doc) { setMatches([]); return; }
    for (const element of doc.querySelectorAll('.papilot-find,.papilot-find-current'))
      element.classList.remove('papilot-find', 'papilot-find-current');
    const needle = text.trim().toLowerCase();
    if (needle.length < 2) { setMatches([]); setMatchIndex(0); return; }
    const found = [...doc.querySelectorAll('[data-papilot-file][data-papilot-lines],p,li,td,th,h1,h2,h3,h4')]
      .filter(element => (element.textContent || '').toLowerCase().includes(needle));
    const leaf = found.filter(element => !found.some(other => other !== element && element.contains(other)));
    leaf.forEach(element => element.classList.add('papilot-find'));
    setMatches(leaf); setMatchIndex(0);
    if (leaf[0]) { leaf[0].classList.add('papilot-find-current'); goElement(leaf[0]); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const stepFind = (previous: boolean) => {
    if (!matches.length) return;
    const next = (matchIndex + (previous ? -1 : 1) + matches.length) % matches.length;
    matches.forEach((element, index) => element.classList.toggle('papilot-find-current', index === next));
    setMatchIndex(next);
    goElement(matches[next]);
  };
  const closeFind = () => {
    setFindOpen(false); runFind('');
    frame.current?.focus();
  };

  const saveBookmarks = useCallback((next: HtmlBookmark[]) => {
    setBookmarks(next);
    if (next.length) browserStorage.setItem(bookmarkKey, JSON.stringify(next));
    else browserStorage.removeItem(bookmarkKey);
  }, [bookmarkKey]);
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key !== null && !event.key.endsWith(bookmarkKey)) return;
      setBookmarks(readBookmarks(bookmarkKey));
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, [bookmarkKey]);
  // The stamped passage a source place belongs to: an overlapping one, else
  // the nearest in the same file, so a moved paragraph still lands close.
  const elementForSource = useCallback((file: string, lines: [number, number], nearest = false) => {
    const doc = frame.current?.contentDocument;
    if (!doc) return null;
    let best: Element | null = null, bestScore = Infinity;
    for (const element of doc.querySelectorAll('[data-papilot-file][data-papilot-lines]')) {
      const anchor = anchorOf(element);
      if (!anchor || !sameFile(anchor.file, file)) continue;
      const score = overlaps(anchor.lines, lines)
        ? (anchor.lines[1] - anchor.lines[0]) * 1000 + Math.abs(anchor.lines[0] - lines[0])
        : nearest ? 1e9 + Math.min(Math.abs(anchor.lines[0] - lines[1]), Math.abs(lines[0] - anchor.lines[1])) : Infinity;
      if (score < bestScore) { bestScore = score; best = element; }
    }
    return best;
  }, []);
  const refreshRelocated = useCallback(() => {
    if (!frame.current?.contentDocument?.body) return;
    setRelocated(new Set(readBookmarks(bookmarkKey)
      .filter(bookmark => bookmark.source && elementForSource(bookmark.source.file, bookmark.source.lines))
      .map(bookmark => bookmark.id)));
  }, [bookmarkKey, elementForSource]);
  useEffect(() => { refreshRelocated(); }, [bookmarks, shownKey, refreshRelocated]);
  const flash = (element: Element) => {
    element.classList.remove('papilot-flash');
    void (element as HTMLElement).offsetWidth;
    element.classList.add('papilot-flash');
    setTimeout(() => element.classList.remove('papilot-flash'), 1700);
  };
  // A compilation problem (or any source place) shown in the reading view:
  // scroll its passage into view and flash it, as showPlace does on the PDF.
  useImperativeHandle(ref, () => ({
    showSource: (file, line, end) => {
      const element = elementForSource(file, [line, Math.max(line, end ?? line)], true);
      if (!element) return false;
      goElement(element);
      flash(element);
      return true;
    },
  }));
  const jumpBookmark = (bookmark: HtmlBookmark) => {
    currentBookmark.current = bookmark.id;
    const element = bookmark.source ? elementForSource(bookmark.source.file, bookmark.source.lines) : null;
    if (element) { goElement(element); flash(element); }
    else goFraction(bookmark.fraction);
  };
  const addBookmark = () => {
    // Bind to the stamped passage at the top of the view, like the PDF
    // anchor binds to the source under the page's top.
    const doc = frame.current?.contentDocument;
    let bound: HtmlAnchor | undefined, boundElement: Element | null = null, best = Infinity;
    if (doc) for (const element of doc.querySelectorAll('[data-papilot-file][data-papilot-lines]')) {
      const rect = element.getBoundingClientRect();
      if (rect.bottom < 0) continue;
      const distance = Math.abs(rect.top - 64);
      if (distance < best) { best = distance; boundElement = element; bound = anchorOf(element) ?? undefined; }
      if (rect.top > 64) break;
    }
    const heading = boundElement && /^H[1-6]$/.test(boundElement.tagName) ? quoteOf(boundElement) : '';
    const name = (heading || outline[section]?.title || (boundElement ? quoteOf(boundElement).slice(0, 60) : '')
      || t('Anchors') + ' ' + (bookmarks.length + 1)).slice(0, 80);
    const bookmark: HtmlBookmark = { id: bookmarkId(), name, fraction: scrollFraction(), ...(bound ? { source: bound } : {}) };
    currentBookmark.current = bookmark.id;
    saveBookmarks([...bookmarks, bookmark]);
    if (anchorsOpen) anchorsFocus.current = anchorsId + '-' + bookmark.id;
  };
  const removeBookmark = (bookmark: HtmlBookmark) => {
    if (renaming?.id === bookmark.id) setRenaming(null);
    const index = bookmarks.findIndex(item => item.id === bookmark.id);
    const next = bookmarks[index + 1] || bookmarks[index - 1];
    anchorsFocus.current = anchorsOpen ? anchorsId + '-' + (next?.id ?? 'add')
      : next ? anchorsId + '-slot-' + next.id : anchorsId + '-quick-add';
    if (currentBookmark.current === bookmark.id) currentBookmark.current = null;
    saveBookmarks(bookmarks.filter(item => item.id !== bookmark.id));
  };
  const finishRename = (save = true) => {
    if (!renaming) return;
    if (save && renaming.name.trim())
      saveBookmarks(bookmarks.map(bookmark => bookmark.id === renaming.id ? { ...bookmark, name: renaming.name.trim() } : bookmark));
    anchorsFocus.current = anchorsId + '-' + renaming.id;
    setRenaming(null);
  };
  const travelBookmark = (direction: -1 | 1) => {
    if (!bookmarks.length) return;
    const current = bookmarks.findIndex(bookmark => bookmark.id === currentBookmark.current);
    const index = current < 0 ? direction === 1 ? 0 : bookmarks.length - 1
      : (current + direction + bookmarks.length) % bookmarks.length;
    jumpBookmark(bookmarks[index]!);
  };
  const anchorsNative = typeof HTMLElement !== 'undefined' && 'popover' in HTMLElement.prototype;
  const positionAnchors = useCallback(() => {
    const element = anchorsPanel.current, trigger = anchorsTrigger.current;
    if (!element || !trigger) return;
    const viewport = window.visualViewport;
    element.style.maxHeight = `${Math.max(0, (viewport?.height ?? window.innerHeight) - 16)}px`;
    element.style.setProperty('--anchor-keyboard-inset', `${Math.max(0, window.innerHeight - (viewport?.height ?? window.innerHeight) - (viewport?.offsetTop ?? 0))}px`);
    if (window.matchMedia('(max-width: 680px)').matches) { element.style.left = ''; element.style.top = ''; return; }
    const rect = trigger.getBoundingClientRect(), right = rect.right + 6, left = rect.left - element.offsetWidth - 6;
    element.style.left = `${right + element.offsetWidth <= window.innerWidth - 8 || left < 8 ? Math.max(8, Math.min(right, window.innerWidth - element.offsetWidth - 8)) : left}px`;
    element.style.top = `${Math.max(8, Math.min(rect.top - 5, window.innerHeight - element.offsetHeight - 8))}px`;
  }, []);
  const closeAnchors = (restoreFocus = false) => {
    if (renaming) finishRename();
    if (restoreFocus) anchorsFocus.current = anchorsId + '-trigger';
    if (anchorsNative && anchorsPanel.current?.matches(':popover-open')) anchorsPanel.current.hidePopover();
    setAnchorsOpen(false);
  };
  const showAnchors = () => {
    if (anchorsOpen) { positionAnchors(); return; }
    if (anchorsNative) anchorsPanel.current?.showPopover();
    anchorsFocus.current = anchorsId + '-add';
    setAnchorsOpen(true);
  };
  useLayoutEffect(() => {
    if (anchorsOpen) positionAnchors();
    if (anchorsFocus.current) {
      document.getElementById(anchorsFocus.current)?.focus();
      anchorsFocus.current = null;
    }
  }, [anchorsOpen, bookmarks, renaming, positionAnchors]);
  useEffect(() => {
    if (!anchorsOpen) return;
    const outside = (event: PointerEvent) => {
      if (!anchorsNative && event.target instanceof Node
        && !anchorsPanel.current?.contains(event.target) && !anchorsTrigger.current?.contains(event.target)) closeAnchors();
    };
    window.addEventListener('resize', positionAnchors);
    document.addEventListener('pointerdown', outside);
    return () => { window.removeEventListener('resize', positionAnchors); document.removeEventListener('pointerdown', outside); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anchorsOpen, anchorsNative, positionAnchors]);
  // A mark shown from elsewhere: its paragraph into view, its card open.
  useEffect(() => {
    if (!evidenceFocus) return;
    const mark = evidence.find(item => item.id === evidenceFocus.id);
    if (!mark) return;
    const element = elementForSource(mark.file, [mark.line, mark.line], true);
    if (element) { goElement(element); flash(element); }
    setEvidenceOpen([mark.id]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [evidenceFocus]);

  // Same single-key tool shortcuts as the PDF rail.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as Element | null;
      if (target?.closest('input,textarea,select,[contenteditable]')) return;
      if (event.key === 'Escape') {
        if (peek) setPeek(null);
        else if (evidenceOpen) setEvidenceOpen(null);
        else if (anchorsOpen) closeAnchors(true);
        else if (locked !== null) setLocked(null);
        else if (tool !== 'select') setTool('select');
        return;
      }
      // Anchors, as on the PDF: B reaches them, Shift+B adds, [ ] travel.
      if (event.key.toLowerCase() === 'b') {
        event.preventDefault();
        if (event.shiftKey) addBookmark();
        else if (window.matchMedia('(max-width: 680px)').matches) showAnchors();
        else document.getElementById(bookmarks.length ? anchorsId + '-slot-' + bookmarks[0]!.id : anchorsId + '-quick-add')?.focus();
        return;
      }
      if (!event.shiftKey && (event.key === '[' || event.key === ']')) {
        event.preventDefault();
        travelBookmark(event.key === '[' ? -1 : 1);
        return;
      }
      if (tool === 'magic' && /^[1-9]$/.test(event.key)) { lockSlot(Number(event.key) - 1); return; }
      const next = TOOL_KEYS[event.key.toLowerCase()];
      if (next) chooseTool(next);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // Text size and theme reach into the frame without reloading it.
  useEffect(() => {
    const doc = frame.current?.contentDocument;
    doc?.documentElement.style.setProperty('--papilot-column', wide ? 'none' : '44rem');
  }, [wide, shownKey]);
  useEffect(() => {
    browserStorage.setItem(SIZE_KEY, String(size));
    const doc = frame.current?.contentDocument;
    doc?.documentElement.style.setProperty('--papilot-reading-scale', String(size / 100));
  }, [size]);
  useEffect(() => {
    const observer = new MutationObserver(applyToFrame);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style'] });
    return () => observer.disconnect();
  }, [applyToFrame]);
  useEffect(() => {
    if (!zoom) return;
    const close = (event: KeyboardEvent) => { if (event.key === 'Escape') setZoom(null); };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [zoom]);

  const stepSize = (direction: 1 | -1) => {
    const index = SIZES.indexOf(size);
    setSize(SIZES[Math.min(SIZES.length - 1, Math.max(0, index + direction))]!);
  };

  const noteText = (note: Annotation) => note.kind === 'delete' ? markText(note)
    : note.comment || (note.group ? t('Highlighted in {group}', { group: groupName(note.group) }) : note.quote);
  const noteEditForm = (note: Annotation) => editingNote?.id === note.id && <span className="html-reading-note-edit">
    <textarea rows={2} autoFocus value={editingNote.value} readOnly={sheetLocked || busyNote === note.id}
      aria-label={t('Edit')} placeholder={note.kind === 'delete' ? t('Replace with… (leave empty to delete)') : t('Write a note…')}
      onChange={event => setEditingNote({ id: note.id, value: event.target.value })}
      onKeyDown={event => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setEditingNote(null); }
        else if (sendsMessage(event.nativeEvent, window.matchMedia('(pointer: coarse)').matches)) { event.preventDefault(); void saveEdit(note, 'quote'); }
      }}/>
    <button type="button" className="button ghost compact" onClick={() => setEditingNote(null)}>{t('Cancel')}</button>
    <button type="button" className="button compact html-reading-save" disabled={sheetLocked || busyNote === note.id}
      onClick={() => void saveEdit(note, 'keep')}>{t('Save')}</button>
  </span>;
  const noteTools = (note: Annotation) => noteActions && <span className="html-reading-note-actions">
    {!isTaskReviewNote(note) && <GroupPicker forNote value={note.group ?? null} disabled={sheetLocked || busyNote === note.id || editingNote?.id === note.id}
      onChange={next => void regroupNote(note, next)}/>}
    <label><input type="checkbox" checked={noteActions.has(note)} disabled={sheetLocked}
      onChange={() => noteActions.toggle(note)}/>{t('Select')}</label>
    {!isTaskReviewNote(note) && <button type="button" className="note-link" disabled={sheetLocked || Boolean(busyNote)}
      onClick={() => setEditingNote({ id: note.id, value: note.comment })}>{t('Edit')}</button>}
    <button type="button" className="note-link" disabled={sheetLocked || Boolean(busyNote)}
      onClick={() => void removeNote(note)}>{note.aiReview ? t('Ignore') : t('Delete')}</button>
  </span>;
  const stampChip = (note: Annotation) => note.stamp &&
    <span className="html-reading-stamp"><Icon name="spark" size={12}/>{note.stamp}</span>;

  const status = state?.status;
  const blocked = status === 'failed' || status === 'unsupported' || status === 'unavailable' || Boolean(loadError && !shownKey);
  const banner = shownKey && status === 'building'
    ? t('Updating the HTML reading view…')
    : shownKey && state?.stale
      ? t('Showing an earlier version while the reading view updates.')
      : shownKey && status === 'failed'
        ? (state?.error ? errorText(state.error) : t('The HTML reading view could not be built.'))
        : '';
  const blockedTitle = status === 'unsupported'
    ? t('HTML reading is not supported for this document.')
    : status === 'unavailable'
      ? t('HTML reading is not available for this document.')
      : t('The HTML reading view could not be built.');

  const bookmarkStale = (bookmark: HtmlBookmark) =>
    Boolean(bookmark.source && relocated && !relocated.has(bookmark.id));
  const bookmarkNote = (bookmark: HtmlBookmark) => bookmarkStale(bookmark)
    ? t('Source unavailable') : bookmark.source?.file;
  const anchorsPanelContent = <div ref={anchorsPanel} id={anchorsId} popover={anchorsNative ? 'auto' : undefined}
      hidden={!anchorsNative && !anchorsOpen} role="dialog" aria-label={t('Anchors')} tabIndex={-1}
      className="action-menu pdf-anchors-menu" data-open={anchorsOpen || undefined}
      onToggle={event => { const shown = (event.nativeEvent as ToggleEvent).newState === 'open'; if (!shown && renaming) finishRename(); setAnchorsOpen(shown); }}
      onKeyDown={event => {
        event.stopPropagation();
        if ((event.target as Element).closest('input')) return;
        if (event.key === 'Escape' || event.key === 'ArrowLeft') { event.preventDefault(); closeAnchors(true); }
        else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
          event.preventDefault();
          const buttons = Array.from(anchorsPanel.current!.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
          const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
          const index = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
            : (current + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
          buttons[index]?.focus();
        }
      }}>
      <div className="pdf-anchors-heading">{t('Anchors')}</div>
      {bookmarks.length ? <ul className="pdf-anchor-list">{bookmarks.map((bookmark, index) => {
        const isRenaming = renaming?.id === bookmark.id, note = bookmarkNote(bookmark);
        return <li key={bookmark.id} className="pdf-anchor-row"
          onBlur={event => { if (renaming?.id === bookmark.id && !event.currentTarget.contains(event.relatedTarget as Node | null)) finishRename(); }}>
          <span className="pdf-anchor-page" aria-hidden="true">{index + 1}</span>
          {isRenaming ? <input autoFocus className="pdf-anchor-name" aria-label={t('Edit anchor: {name}', { name: bookmark.name })} value={renaming.name}
            onFocus={event => event.currentTarget.select()}
            onChange={event => setRenaming({ id: bookmark.id, name: event.target.value })}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === 'Enter' || event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finishRename(event.key === 'Enter'); }
            }}/>
            : <button id={anchorsId + '-' + bookmark.id} className="pdf-anchor-jump" type="button" aria-label={bookmark.name}
              aria-description={bookmarkStale(bookmark) ? t('Source unavailable') : undefined}
              onClick={() => { closeAnchors(); jumpBookmark(bookmark); }}>
              <span>{bookmark.name}</span>{note && <small>{note}</small>}
            </button>}
          <button type="button" className="pdf-anchor-action"
            aria-label={isRenaming ? t('Save') : t('Edit anchor: {name}', { name: bookmark.name })}
            title={isRenaming ? t('Save') : t('Edit anchor: {name}', { name: bookmark.name })}
            onClick={() => { if (isRenaming) finishRename(); else setRenaming({ id: bookmark.id, name: bookmark.name }); }}>
            <Icon name={isRenaming ? 'check' : 'pencil'} size={15}/></button>
          <button type="button" className="pdf-anchor-action pdf-anchor-remove"
            aria-label={t('Delete') + ': ' + bookmark.name} title={t('Delete')}
            onClick={() => removeBookmark(bookmark)}><Icon name="trash" size={15}/></button>
        </li>;
      })}</ul> : <p className="pdf-anchors-empty">{t('Save a place to return to later.')}</p>}
      <button id={anchorsId + '-add'} type="button" className="pdf-anchor-add" onClick={addBookmark}>
        <Icon name="plus" size={16}/>{t('Add anchor')}</button>
    </div>;
  const anchorsRail = <div className="pdf-anchor-tools" role="group" aria-label={t('Anchors')}>
    <span className="menu-anchor">
      <button ref={anchorsTrigger} id={anchorsId + '-trigger'} type="button" className="rail-tool pdf-anchors-trigger"
        aria-label={t('Anchors')} title={anchorsNative ? undefined : t('Anchors')} aria-haspopup="dialog"
        aria-expanded={anchorsOpen} aria-controls={anchorsId} popoverTarget={anchorsNative ? anchorsId : undefined}
        onClick={event => { event.preventDefault(); if (anchorsOpen) closeAnchors(); else showAnchors(); }}
        onKeyDown={event => { if (['ArrowDown', 'ArrowUp', 'ArrowRight'].includes(event.key)) { event.preventDefault(); showAnchors(); } }}>
        <Icon name="bookmark" size={18}/>
        <span className="rail-tip" popover="manual" aria-hidden="true"><span className="rail-tip-title">{t('Anchors')}<kbd>B</kbd></span></span>
      </button>
      {anchorsNative ? anchorsPanelContent : createPortal(anchorsPanelContent, document.body)}
    </span>
    <div className="pdf-anchor-slots" role="group" aria-label={t('Saved anchors')}
      onKeyDown={event => {
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault(); event.stopPropagation();
        const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button'));
        const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
        const index = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
          : (current + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
        buttons[index]?.focus();
      }}>
      {bookmarks.map((bookmark, index) => {
        const label = `${index + 1}. ${bookmark.name}`, note = bookmarkNote(bookmark);
        return <div key={bookmark.id} className="pdf-anchor-item">
          <button id={anchorsId + '-slot-' + bookmark.id} type="button" className="rail-tool pdf-anchor-slot"
            aria-label={label} aria-description={bookmarkStale(bookmark) ? t('Source unavailable') : note}
            title={anchorsNative ? undefined : label + (note ? ' · ' + note : '')}
            onClick={() => jumpBookmark(bookmark)}>
            <span>{index + 1}</span>
            <span className="rail-tip" popover="manual" aria-hidden="true">
              <span className="rail-tip-title">{bookmark.name}</span>{note && <span>{note}</span>}</span>
          </button>
          <button type="button" className="pdf-anchor-slot-remove"
            aria-label={t('Delete') + ': ' + bookmark.name} title={t('Delete') + ': ' + bookmark.name}
            onClick={() => removeBookmark(bookmark)}><Icon name="close" size={12}/></button>
        </div>;
      })}
    </div>
    <button id={anchorsId + '-quick-add'} type="button" className="rail-tool pdf-anchor-quick-add"
      aria-label={t('Add anchor')} aria-keyshortcuts="Shift+B"
      title={anchorsNative ? undefined : t('Add anchor') + ' (Shift+B)'} onClick={addBookmark}>
      <Icon name="plus" size={17}/>
      <span className="rail-tip" popover="manual" aria-hidden="true"><span className="rail-tip-title">{t('Add anchor')}<kbd>Shift+B</kbd></span></span>
    </button>
  </div>;
  const evidenceShown = evidenceOpen ? evidence.filter(mark => evidenceOpen.includes(mark.id)) : [];

  return <div className="html-reading">
    <div className="pdf-toolbar manuscript-lead" role="toolbar" aria-label={t('HTML reading controls')}>
      {lead}
      <PdfContents outline={outline} section={section} ready={Boolean(shownKey)}
        onSelect={item => goElement(frame.current?.contentDocument?.querySelectorAll('h1,h2,h3,h4')[item.dest as number])}/>
      <PdfHistoryControls canBack={navStack.current.back.length > 0} canForward={navStack.current.forward.length > 0}
        onBack={() => travel('back')} onForward={() => travel('forward')}/>
      <div className="pdf-toolbar-spacer"/>
      <span className="html-reading-progress" aria-hidden="true">{Math.round(progress * 100)}%</span>
      <button type="button" className={'icon-button' + (wide ? ' active' : '')} aria-label={t('Fit width')} title={t('Fit width')} aria-pressed={wide} onClick={() => setWide(v => !v)}><Icon name="crop" size={16}/></button>
      <PdfFindButton open={findOpen} onClick={() => { if (findOpen) closeFind(); else { setFindOpen(true); requestAnimationFrame(() => findInput.current?.focus()); } }}/>
      <div className="html-reading-size" role="group" aria-label={t('Text size')}>
        <button type="button" aria-label={t('Smaller text')} title={t('Smaller text')} disabled={size === SIZES[0]} onClick={() => stepSize(-1)}>A−</button>
        <button type="button" aria-label={t('Larger text')} title={t('Larger text')} disabled={size === SIZES[SIZES.length - 1]} onClick={() => stepSize(1)}>A+</button>
      </div>
      {onOpenChanges && cards.length > 0 && <button type="button" className="button ghost compact html-reading-changes"
        onClick={() => { void refreshCards(); setShowCards(true); }}>
        {t('Changes')}<span className="notes-count" aria-hidden="true">{cards.length}</span>
      </button>}
      {suggestions.length > 0 && <button type="button" className="pdf-suggestion-trigger" aria-label={t('AI suggestions')} title={t('AI suggestions')}
        aria-pressed={Boolean(suggestion)} disabled={sheetLocked}
        onClick={() => {
          if (suggestion) { setSuggestionId(''); setEditingNote(null); onDeselect?.(); return; }
          const note = suggestions.find(item => item.id === active) || suggestions[0]!;
          setSuggestionId(note.id); onSelectNote?.(note); locateNote(note);
        }}>
        <Icon name="spark" size={15}/><span>{suggestions.length}</span></button>}
      {tools}
    </div>
    {findOpen && <PdfFind inputRef={findInput} query={query}
      matches={{ current: matches.length ? matchIndex + 1 : 0, total: matches.length }}
      notFound={query.trim().length >= 2 && !matches.length}
      onQuery={runFind} onNext={stepFind} onClose={closeFind}/>}
    {lockedStamp && <div className="stamp-lock html-reading-lock" role="status"><Icon name="toolMagic" size={14}/><span>{t('Magic pen: {name}', { name: lockedStamp.label })}</span><button type="button" onClick={() => setLocked(null)} title={t('Unlock (Esc)')} aria-label={t('Unlock quick note')}><Icon name="close" size={12}/></button></div>}
    {markError && <div className="pdf-suggestion-undo html-reading-toast" role="alert">{markError}<button type="button" onClick={() => setMarkError('')}>{t('Close')}</button></div>}
    {dismissed && <div className="pdf-suggestion-undo html-reading-toast" role="status">{dismissed.aiReview ? t('Suggestion ignored.') : t('Note deleted.')}<button type="button" disabled={sheetLocked} onClick={() => { void noteActions?.restore(dismissed); setDismissed(null); }}>{t('Undo')}</button></div>}
    {banner && <div className="manuscript-note html-reading-banner" role="status">
      <span>{banner}</span>
      {status === 'failed' && <button type="button" className="note-link" onClick={onBackToPdf}>{t('Back to PDF')}</button>}
    </div>}
    {shownKey && (!blocked || status === 'failed') ? <div className="pdf-body html-reading-body">
        {onAnnotate && <PdfToolRail tool={tool} onTool={chooseTool} group={group} onGroup={onGroupChange}
          disabled={markingDisabled} editing={Boolean(draft)} stamps={stamps} locked={locked} onLock={lockSlot}
          history={history} sourceTool={Boolean(onSource)}
          anchors={anchorsRail}/>}
        <iframe ref={frame} className="html-reading-frame" title={t('HTML reading view')}
        sandbox="allow-same-origin"
        src={`/api/projects/${encodeURIComponent(projectId)}/manuscript/html/content?key=${encodeURIComponent(shownKey)}`}
        onLoad={applyToFrame}/>
      </div>
      : blocked ? <div className="review-placeholder">
          <div className="placeholder-icon"><Icon name="alert" size={22}/></div>
          <h2>{blockedTitle}</h2>
          {(state?.error || loadError) && <p>{state?.error ? errorText(state.error) : loadError}</p>}
          <div className="html-reading-actions">
            <button type="button" className="button" onClick={() => { setLoadError(''); setState(null); setRetry(value => value + 1); }}>{t('Try building again')}</button>
            <button type="button" className="button" onClick={onBackToPdf}>{t('Back to PDF')}</button>
          </div>
        </div>
      : <div className="review-placeholder">
          <div className="placeholder-icon"><span className="spinner large"/></div>
          <h2 role="status">{t('Preparing the HTML reading view…')}</h2>
        </div>}
    {offer && !draft && <button type="button" className="html-reading-offer"
      style={{ left: Math.min(Math.max(offer.x, 56), window.innerWidth - 56), top: Math.max(offer.y - 44, 8) }}
      onClick={() => openDraft({ anchor: offer.anchor, quote: offer.quote })}>
      {t('Annotate')}</button>}
    {(draft || showCards) && <div className="html-reading-scrim" aria-hidden="true"
      onClick={() => { if (draft) void saveDraft('close'); else setShowCards(false); }}/>}
    {draft && <section className="html-reading-sheet" role="dialog" aria-label={t('Annotate')}>
      <blockquote className="html-reading-quote">{draft.quote}</blockquote>
      {draftNotes.length > 0 && <div className="html-reading-existing">
        <strong>{t('My notes')}</strong>
        <ul>{draftNotes.map(note => <li key={note.id} className={note.id === active ? 'active' : undefined}>
          <span className="html-reading-note-number" aria-hidden="true">{noteNumber(note)}</span>
          {editingNote?.id === note.id ? noteEditForm(note)
            : <><span className="html-reading-note-text">{stampChip(note)}{noteText(note)}</span>{noteTools(note)}</>}
        </li>)}</ul>
      </div>}
      <HtmlNoteInput key={draft.opened} value={comment} disabled={sheetLocked || saving} pendingRef={typelessPending}
        onChange={setComment} onEnter={() => void saveDraft('quote')} onEscape={() => void saveDraft('close')}/>
      {saveError && <p className="inline-error" role="alert">{saveError}</p>}
      <div className="html-reading-sheet-actions">
        {onViewInPdf && <button type="button" className="button ghost compact"
          onClick={() => { const anchor = draft.anchor; closeDraft(); onViewInPdf(anchor); }}>{t('View in PDF')}</button>}
        <span className="pdf-toolbar-spacer"/>
        <button type="button" className="button ghost compact" disabled={saving} onClick={closeDraft}>{t('Cancel')}</button>
        <button type="button" className="button compact html-reading-save" disabled={!comment.trim() || saving || sheetLocked}
          onClick={() => void saveDraft('quote')}>{saving ? t('Saving…') : t('Save')}</button>
      </div>
    </section>}
    {suggestion && <section className="html-reading-sheet html-reading-suggestion" role="dialog" aria-label={t('AI suggestions')}>
      <div className="html-reading-suggestion-head">
        <span className="html-reading-note-number" aria-hidden="true">{noteNumber(suggestion)}</span>
        {suggestion.aiReview && <span className="html-reading-suggestion-agent">{AGENT_NAMES[suggestion.aiReview.agent]}</span>}
        {stampChip(suggestion)}
        <span className="pdf-toolbar-spacer"/>
        <button type="button" className="icon-button" aria-label={t('Close')} title={t('Close')}
          onClick={() => { setSuggestionId(''); setEditingNote(null); onDeselect?.(); }}><Icon name="close" size={16}/></button>
      </div>
      {suggestion.quote && <blockquote className="html-reading-quote">{suggestion.quote}</blockquote>}
      {editingNote?.id === suggestion.id ? noteEditForm(suggestion)
        : <p className="html-reading-suggestion-text">{noteText(suggestion)}</p>}
      {saveError && <p className="inline-error" role="alert">{saveError}</p>}
      <div className="html-reading-sheet-actions">
        {noteTools(suggestion)}
        <span className="pdf-toolbar-spacer"/>
        {suggestions.length > 1 && <div className="html-reading-suggestion-nav">
          <button type="button" className="icon-button" aria-label={t('Previous suggestion')} title={t('Previous suggestion (\u2190)')}
            aria-keyshortcuts="ArrowLeft" disabled={sheetLocked || suggestionIndex <= 0} onClick={() => stepSuggestion(-1)}><Icon name="chevronLeft" size={14}/></button>
          <span aria-label={t('{current} of {total}', { current: suggestionIndex + 1, total: suggestions.length })}>{suggestionIndex + 1}/{suggestions.length}</span>
          <button type="button" className="icon-button" aria-label={t('Next suggestion')} title={t('Next suggestion (\u2192)')}
            aria-keyshortcuts="ArrowRight" disabled={sheetLocked || suggestionIndex >= suggestions.length - 1} onClick={() => stepSuggestion(1)}><Icon name="chevronRight" size={14}/></button>
        </div>}
      </div>
    </section>}
    {showCards && <section className="html-reading-sheet html-reading-cards" role="dialog" aria-label={t('Uncommitted changes')}>
      <div className="html-reading-cards-head">
        <strong>{t('Uncommitted changes')}</strong>
        <button type="button" className="icon-button" aria-label={t('Close')} onClick={() => setShowCards(false)}><Icon name="close" size={16}/></button>
      </div>
      <div className="html-reading-card-list">
        {cards.map((card, index) => <article key={index} className="html-reading-card">
          <header>{card.file}:{card.lines[0]}{card.lines[1] > card.lines[0] ? `-${card.lines[1]}` : ''}</header>
          {card.before && <div className="html-reading-card-side before"><span>{t('Before')}</span><p>{card.before}</p></div>}
          {card.after && <div className="html-reading-card-side after"><span>{t('After')}</span><p>{card.after}</p></div>}
        </article>)}
      </div>
      <div className="html-reading-sheet-actions">
        <span className="pdf-toolbar-spacer"/>
        <button type="button" className="button compact html-reading-save"
          onClick={() => { setShowCards(false); onOpenChanges?.(); }}>{t('Review in Changes')}</button>
      </div>
    </section>}
    {peek && <div className="html-reading-peek" role="tooltip"
      style={{ left: Math.min(Math.max(peek.x, 8), Math.max(8, window.innerWidth - 428)),
        ...(peek.above ? { bottom: Math.max(8, window.innerHeight - peek.y + 28) } : { top: peek.y + 6 }) }}
      onPointerEnter={() => clearTimeout(peekLeave.current)}
      onPointerLeave={() => setPeek(null)}>
      <div className="html-reading-peek-title">{peek.title}</div>
      {peek.body && <p>{peek.body}</p>}
    </div>}
    {evidenceOpen && evidenceShown.length > 0 && <>
      <div className="html-reading-scrim" aria-hidden="true" onClick={() => setEvidenceOpen(null)}/>
      <section className="html-reading-sheet html-reading-evidence" role="dialog"
        aria-label={t('Citation check: {verdicts}', { verdicts: evidenceShown.flatMap(mark => mark.suggestion
          ? [`${mark.suggestion.key} ${verdictName('suggested')}`]
          : mark.findings.map(finding => `${finding.key} ${verdictName(finding.verdict)}`)).join(', ') })}
        onKeyDown={event => { if (event.key === 'Escape') setEvidenceOpen(null); }}>
        <div className="html-reading-cards-head">
          <strong>{t('Citation check: {verdicts}', { verdicts: evidenceShown.flatMap(mark => mark.suggestion ? [mark.suggestion.key] : mark.findings.map(finding => finding.key)).join(', ') })}</strong>
          <button type="button" className="icon-button" aria-label={t('Close')} onClick={() => setEvidenceOpen(null)}><Icon name="close" size={16}/></button>
        </div>
        <ol className="evidence-list">{evidenceShown.map(mark => <li key={mark.id}>
          <p className="evidence-sentence-text"><CitedSentence text={mark.sentence}/></p>
          {mark.suggestion ? <div className="evidence-row" data-verdict="suggested">
              <p className="evidence-row-head"><VerdictLabel verdict="suggested"/>
                <span className="evidence-work">{mark.suggestion.title || mark.suggestion.key}</span></p>
              {mark.suggestion.note && <p className="evidence-note">{mark.suggestion.note}</p>}
              {mark.suggestion.evidence.map((item, index) => <button key={index} type="button" className="evidence-quote"
                onClick={() => { setEvidenceOpen(null); evidenceActions?.open?.({ entry: mark.suggestion!.entry, hash: mark.suggestion!.pdf, key: mark.suggestion!.key }, item); }}>
                <q>{item.quote}</q><span>{t('p. {page}', { page: item.page })}</span></button>)}
              <div className="evidence-actions">
                {evidenceActions?.cite && <button type="button" className="button secondary compact"
                  onClick={() => { setEvidenceOpen(null); evidenceActions.cite!(mark.suggestion!); }}>{t('Ask an agent to cite it')}</button>}
                {evidenceActions?.dismiss && <button type="button" className="button ghost compact"
                  onClick={() => { setEvidenceOpen(null); evidenceActions.dismiss!(mark.suggestion!); }}>{t('Dismiss')}</button>}
              </div>
            </div>
            : [...mark.findings].sort((a, b) => ['unsupported', 'partial', 'unclear', 'suggested', 'supported'].indexOf(a.verdict) - ['unsupported', 'partial', 'unclear', 'suggested', 'supported'].indexOf(b.verdict)).map(finding =>
              <div key={finding.key} className="evidence-row" data-verdict={finding.verdict}>
                <p className="evidence-row-head"><VerdictLabel verdict={finding.verdict}/>
                  <span className="evidence-work">{finding.title || finding.key}</span></p>
                {finding.note && <p className="evidence-note">{finding.note}</p>}
                {finding.evidence.map((item, index) => <button key={index} type="button" className="evidence-quote"
                  onClick={() => { setEvidenceOpen(null); evidenceActions?.open?.(finding, item); }}>
                  <q>{item.quote}</q><span>{t('p. {page}', { page: item.page })}</span></button>)}
              </div>)}
        </li>)}</ol>
      </section>
    </>}
    {wheel && <StampWheel x={wheel.x} y={wheel.y} stamps={stamps}
      onPick={stamp => { const target = wheel.draft; setWheel(null); if (!sheetLocked) void saveNote(target, stamp.instruction, { stamp: stamp.label }); }}
      onFree={() => { const target = wheel.draft; setWheel(null); openDraft(target); }}
      onClose={() => setWheel(null)}/>}
    {zoom && <div className="html-reading-zoom" role="dialog" aria-modal="true" aria-label={t('Enlarged image')} onClick={() => setZoom(null)}>
      <img src={zoom.src} alt={zoom.alt}/>
      <button type="button" className="icon-button html-reading-zoom-close" aria-label={t('Close')} title={t('Close')} onClick={() => setZoom(null)}><Icon name="close" size={18}/></button>
    </div>}
  </div>;
});

// The new-note editor, remounted per draft so Typeless dictation starts the
// same way it does for a fresh PDF compose card. Enter saves and includes
// the note in the task (Shift+Enter, or Enter on a touch keyboard, adds a
// line); Escape saves and closes, discarding empty text.
function HtmlNoteInput({ value, disabled, pendingRef, onChange, onEnter, onEscape }: {
  value: string; disabled: boolean;
  pendingRef: { current: { current: boolean } | null };
  onChange: (value: string) => void; onEnter: () => void; onEscape: () => void;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const typeless = useTypelessNote(input, !disabled);
  useEffect(() => {
    pendingRef.current = typeless.pending;
    return () => { if (pendingRef.current === typeless.pending) pendingRef.current = null; };
  }, [pendingRef, typeless.pending]);
  return <div className="html-reading-input-row">
    <textarea ref={input} id={typeless.inputId} className="html-reading-input" rows={3} autoFocus value={value}
      readOnly={disabled} placeholder={t('Add a comment\u2026')} aria-label={t('Add a comment\u2026')}
      onChange={event => onChange(event.target.value)}
      onKeyDown={event => {
        if (event.key === 'Escape') { event.preventDefault(); if (!typeless.pending.current) onEscape(); }
        else if (sendsMessage(event.nativeEvent, window.matchMedia('(pointer: coarse)').matches)) {
          event.preventDefault();
          if (!typeless.pending.current && !typeless.sending) onEnter();
        }
      }}/>
    {typeless.button}
    {typeless.hint}
  </div>;
}
