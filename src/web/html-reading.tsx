import { forwardRef, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './icons.tsx';
import { errorText, t } from './i18n.ts';
import { ErrorReportView } from '../../engine/src/web/ErrorReport.tsx';
import { classifyHtmlIssue, classifyRequestError, keepsChecking, queryHtmlReadiness, type HtmlRequestFailure } from './html-readiness.ts';
import { browserStorage, onBrowserStorageWrite } from './storage.ts';
import { applyHtmlReadingWidth, toggleHtmlReadingWidth, useHtmlReadingWidth } from './reading-width.ts';
import { ReadingWidthHandles } from './reading-width.tsx';
import { migrateHtmlAnchors, pdfAnchorsKey, readPdfAnchors, savePdfAnchors, type PdfAnchor } from './pdf-anchors.ts';
import { findInSegments, type FindSegment } from './html-find.ts';
import { clearWordMarks, elementText, locateSpanMatch, paintWordMarks, selectionSpan, spanFromCaret, type SpanMatchPrecision, type TextSpan, type WordNote } from './html-note-span.ts';
import { selectQuoteCandidate } from './html-quote-match.ts';
import { AGENT_NAMES, isTaskReviewNote, type Annotation, type EvidenceMark, type HtmlReadingState, type InFlightMark, type MarkKind, type VersionState } from '../shared.ts';
import { htmlVersionState } from './preview-mode.tsx';
import { CitedSentence, VerdictLabel, verdictName, type EvidenceActions } from './evidence-marks.tsx';
import type { NoteGroup } from '../note-groups.ts';
import { PdfToolRail, TOOL_KEYS, type PdfTool, type PdfToolRailHandle } from './pdf-tool-rail.tsx';
import { PdfContents, PdfFind, PdfFindButton, PdfHistoryControls } from './pdf-controls.tsx';
import { loadStamps, useStamps, type Stamp } from './stamps.ts';
import { readPlace, savePlace } from './places.ts';
import { pdfHistoryShortcutDirection } from './pdf-history.ts';
import { isFindShortcut } from './find-scope.ts';
import { StampWheel } from './stamp-wheel.tsx';
import { cardMarksAnchor, rawDiffSegments, type HtmlChangeCard, type HtmlChangesState, type HtmlChangesUndo } from './html-change-cards.ts';
import { clearRevisions, paintRevisions, parseRevisionView, REVISION_VIEW_STORAGE_KEY, type RevisionView } from './html-revisions.ts';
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
// without the stamp (bibliography, contents, page furniture, anything the
// stamper skipped) are still annotatable: the note anchors to the nearest
// stamped passage in document order and anchorPrecision says how exact
// that anchor is, so the server and the agent know to locate the real
// target from the quote instead. 'exact' is a stamped passage itself.
export type AnchorPrecision = 'exact' | 'bib' | 'generated' | 'section' | 'quote';
export interface HtmlAnchor { file: string; lines: [number, number]; kind: string; anchorPrecision?: AnchorPrecision }
interface Draft { anchor: HtmlAnchor; quote: string; kind?: MarkKind; opened?: number;
  /** The marked words' offsets in the element's normalized text, when the
   *  mark came from a selection or a point; whole-passage and region
   *  marks carry none and stay element-level. */
  textSpan?: TextSpan;
  /** The element(s) tapped/selected/boxed, so the sheet lists the notes
   *  the unified matcher placed there (see elementForNote). */
  element?: Element; elements?: Element[]; noteIds?: string[] }
interface SelectionOffer extends Draft { x: number; y: number }
export interface HtmlNoteOptions { group?: NoteGroup; stamp?: string; kind?: MarkKind; /** Include the new note in the task, like Enter in the PDF card. */ quote?: boolean; anchorPrecision?: AnchorPrecision; textSpan?: TextSpan }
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
export interface HtmlReadingHandle { showSource: (file: string, line: number, end?: number) => boolean; save: () => Promise<boolean> }

// Saved places are the PDF view's anchors, shared: one list per manuscript
// (see pdf-anchors.ts), bound here to the source passage nearest the top of
// the view so a rebuilt document relocates it by source line, with the
// scroll fraction as the fallback when the passage is gone.
const bookmarkId = () => crypto.randomUUID?.()
  || Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
interface Peek { title: string; body: string; x: number; y: number; above: boolean }

const SIZE_KEY = 'papilot:html-reading-size';
const SIZES = [70, 80, 90, 100, 110, 125, 140, 160, 180];
// Stable empty defaults keep the annotation sync effect from repainting marks
// on every internal render (width, progress, section) when a list is absent.
const NO_NOTES: Annotation[] = [];
const NO_IN_FLIGHT_MARKS: InFlightMark[] = [];
const NO_EVIDENCE: EvidenceMark[] = [];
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
body{box-sizing:border-box;max-width:var(--papilot-column,44rem);margin:0 auto;padding:1.25rem 1.1rem 4rem;background:${page};color:${text};
  font-size:calc(1.0625rem * var(--papilot-reading-scale,1));line-height:1.65;overflow-wrap:anywhere}
.ltx_page_main,.ltx_page_content,.ltx_document{max-width:100%!important;width:auto!important;margin-inline:auto}
a{color:${accent}}
/* While the selection offer floats over the text, links under it stay inert. */
html.papilot-selection-actions a{pointer-events:none}
.ltx_tocentry a,.ltx_ref{text-decoration:none}
img,svg,video{max-width:100%;height:auto}
/* !important: a figure inside \\resizebox carries an inline em height, so
   capping its width alone would squash it instead of scaling it. */
img,svg{height:auto!important}
img{cursor:zoom-in${dark ? ';background:#fff;border-radius:4px' : ''}}
/* \\resizebox/\\scalebox/\\rotatebox around a table or figure converts to a
   transformed box: the outer box reserves the size TeX measured (in pt)
   and the inner content is absolutely positioned and scaled into it. In
   the reading column the browser's fonts and line height make the real
   table far taller than that reservation, so it spilled over the
   paragraphs around it (and a scaled figure landed off-column). Reading
   reflows instead of reproducing the page: drop the transform and let
   the content take its natural size in the flow, scrolling sideways
   when it is wider than the column. Inline transformed material (a
   rotated symbol in a sentence) keeps the converter's layout. */
.ltx_transformed_outer:has(table,img,svg,math[display="block"]){
  display:block;width:auto!important;height:auto!important;max-width:100%;vertical-align:baseline!important}
.ltx_transformed_inner:has(table,img,svg,math[display="block"]){position:static;transform:none!important}
.papilot-scroll{overflow-x:auto;-webkit-overflow-scrolling:touch;max-width:100%;margin:1em 0;text-align:center}
/* inline-table, not margin:auto: a table wider than the column centred
   with auto margins overflows on both sides and its left half can never
   be scrolled into view. As an inline box it centres while it fits and
   scrolls from its left edge when it does not. */
.papilot-scroll>table{display:inline-table;margin:0;text-align:left}
table{border-collapse:collapse}
th,td{border-color:${line}}
.math.display,.katex-display,mjx-container[display="true"],.ltx_equation,.ltx_eqn_table{
  display:block;overflow-x:auto;overflow-y:hidden;padding:.35em 0;-webkit-overflow-scrolling:touch}
pre{overflow-x:auto}
[data-papilot-file][data-papilot-lines]{cursor:pointer;border-radius:4px}
.ltx_bibitem,.ltx_toc li,[data-papilot-note-ids],[data-papilot-notes]{cursor:pointer}
[data-papilot-file][data-papilot-lines]:active{background:color-mix(in srgb,${accent} 14%,transparent)}
.papilot-annotated{background:color-mix(in srgb,${accent} 4%,transparent)}
.papilot-annotated-element{box-shadow:inset 3px 0 ${accent};padding-left:.45em}
.papilot-annotated-approximate{box-shadow:inset 3px 0 #d97706;padding-left:.45em}
.papilot-annotated-ambiguous{box-shadow:inset 3px 0 #d97706;padding-left:.45em;background:color-mix(in srgb,#d97706 7%,transparent)}
mark.papilot-note{background:color-mix(in srgb,${accent} 28%,transparent);color:inherit;padding:0;border-radius:2px;cursor:pointer}
mark.papilot-note-group{background:color-mix(in srgb,#eab308 38%,transparent)}
mark.papilot-note-delete{background:color-mix(in srgb,#dc2626 18%,transparent);text-decoration:line-through;text-decoration-thickness:2px}
mark.papilot-note-point{background:transparent;box-shadow:inset 0 -2px ${accent};border-radius:0}
mark.papilot-note-approx{background:color-mix(in srgb,#d97706 22%,transparent);border-bottom:1px dashed #d97706}
mark.papilot-note-active{background:color-mix(in srgb,${accent} 48%,transparent);outline:2px solid ${accent};outline-offset:1px}
.papilot-note-math{background:color-mix(in srgb,${accent} 28%,transparent);border-radius:2px;cursor:pointer}
.papilot-note-math.papilot-note-delete{background:color-mix(in srgb,#dc2626 18%,transparent)}
.papilot-note-math.papilot-note-approx{outline:1px dashed #d97706;outline-offset:1px}
[data-papilot-notes]::after{content:attr(data-papilot-notes);display:inline-block;margin-left:.5em;padding:.05em .45em;
  border-radius:999px;background:${accent};color:#fff;font-size:.72em;font-weight:600;vertical-align:super;white-space:nowrap}
.papilot-rev-ins{background:color-mix(in srgb,#16a34a 20%,transparent);color:inherit;text-decoration:underline;text-decoration-color:#16a34a;text-decoration-thickness:2px;text-underline-offset:2px;border-radius:2px;cursor:pointer}
.papilot-rev-del{background:color-mix(in srgb,#dc2626 16%,transparent);color:inherit;text-decoration:line-through;text-decoration-color:#dc2626;text-decoration-thickness:2px;border-radius:2px;cursor:pointer}
.papilot-rev-selected{outline:2px solid #d97706;outline-offset:2px;border-radius:2px}
.papilot-rev-item{display:flex;align-items:center;gap:2px;flex-wrap:wrap;max-width:100%}
.papilot-rev-marker{display:inline-flex;align-items:center;justify-content:center;min-width:22px;height:22px;padding:0 4px;border:1px solid #d97706;border-radius:999px;background:${page};color:#b45309;font:700 11px/1 system-ui,-apple-system,sans-serif;cursor:pointer}
.papilot-rev-item.accepted .papilot-rev-marker{border-color:#16a34a;color:#15803d}
.papilot-rev-marker.papilot-rev-selected{background:#d97706;color:#fff}
.papilot-rev-btn{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;padding:0;border:1px solid ${line};border-radius:6px;background:${page};color:${text};font:700 12px/1 system-ui,-apple-system,sans-serif;cursor:pointer}
.papilot-rev-btn.accept{color:#15803d;border-color:#16a34a}
.papilot-rev-btn.reject{color:#b91c1c;border-color:#dc2626}
.papilot-rev-btn:disabled,.papilot-rev-marker:disabled{opacity:.45}
.papilot-rev-balloon{display:block;width:100%;box-sizing:border-box;padding:4px 6px;border-left:3px solid #dc2626;background:color-mix(in srgb,#dc2626 7%,${page});font-size:.82em;line-height:1.35;color:${text};overflow-wrap:anywhere;cursor:pointer}
.papilot-rev-balloon-label{display:block;font-size:.82em;font-weight:700;color:#b91c1c;text-transform:uppercase;letter-spacing:.03em;margin-bottom:2px}
.papilot-rev-row{display:grid;grid-template-columns:78px minmax(0,1fr) minmax(140px,220px);column-gap:10px;align-items:start;width:100%;box-sizing:border-box;margin:.55em 0;padding:2px 0}
.papilot-rev-row.papilot-rev-changed-row{background:color-mix(in srgb,#d97706 4%,transparent);border-left:2px solid color-mix(in srgb,#d97706 45%,transparent);padding-left:4px}
.papilot-rev-row .papilot-rev-controls{grid-column:1;min-width:0}
.papilot-rev-body{grid-column:2;min-width:0;max-width:100%;overflow-wrap:anywhere;color:${text}}
.papilot-rev-body img{max-width:100%;height:auto}
.papilot-rev-row .papilot-rev-boxes{grid-column:3;min-width:0;display:flex;flex-direction:column;gap:4px;overflow-y:auto;overscroll-behavior:contain;font-family:system-ui,-apple-system,sans-serif}
.papilot-rev-row.papilot-simple-row{grid-template-columns:minmax(0,1fr);margin:.35em 0}
.papilot-rev-simple-line{position:relative;padding-left:14px;min-height:1.6em;cursor:pointer}
.papilot-rev-indicator{position:absolute;left:0;top:0;bottom:0;width:10px;padding:0;border:0;border-left:3px solid #dc2626;border-radius:2px;background:color-mix(in srgb,#dc2626 8%,transparent);cursor:pointer}
.papilot-rev-indicator:hover,.papilot-rev-indicator:focus-visible{background:color-mix(in srgb,#dc2626 18%,transparent)}
.papilot-rev-indicator:disabled{opacity:.45;cursor:default}
.papilot-rev-deleted-block{margin:.2em 0;padding:.35em .5em;border-left:3px solid #dc2626;background:color-mix(in srgb,#dc2626 6%,${page});line-height:1.65}
.papilot-rev-deleted-block .papilot-rev-del{background:transparent}
.papilot-rev-deleted-placeholder{display:inline-flex;align-items:center;min-height:1.6em;padding:.15em .45em;border-left:3px solid #dc2626;background:color-mix(in srgb,#dc2626 6%,${page});color:#b91c1c;font:600 .78rem/1.3 system-ui,-apple-system,sans-serif}
.papilot-rev-original-block{margin:.4em 0;padding:0;font:inherit;line-height:inherit;color:inherit}
.papilot-rev-deleted-before{padding:.25em .45em;border-left:3px solid #dc2626;background:color-mix(in srgb,#dc2626 6%,${page});text-decoration:line-through;text-decoration-color:#dc2626;text-decoration-thickness:2px}
.papilot-rev-hidden{display:none!important}
.papilot-compare-active .ltx_abstract{max-width:none!important;width:auto!important;margin-left:0!important;margin-right:0!important;padding-left:0!important;padding-right:0!important}
.papilot-compare-head{display:grid;grid-template-columns:64px minmax(0,1fr) minmax(0,1fr) minmax(140px,220px);column-gap:10px;align-items:end;margin:.4em 0 .6em;padding:0 0 .35em;border-bottom:1px solid ${line};font:700 .78rem/1.3 system-ui,-apple-system,sans-serif;color:${text}}
.papilot-compare-row{display:grid;grid-template-columns:64px minmax(0,1fr) minmax(0,1fr) minmax(140px,220px);column-gap:10px;align-items:start;width:100%;box-sizing:border-box;margin:.55em 0;padding:2px 0}
.papilot-compare-row.papilot-changed-row{background:color-mix(in srgb,#d97706 4%,transparent);border-left:2px solid color-mix(in srgb,#d97706 45%,transparent);padding-left:4px}
.papilot-rev-controls{grid-column:1;display:flex;flex-direction:column;align-items:flex-start;gap:4px;min-width:0;font-family:system-ui,-apple-system,sans-serif;line-height:1.3}
.papilot-compare-before{grid-column:2;min-width:0;overflow-wrap:anywhere;color:${text}}
.papilot-compare-after{grid-column:3;min-width:0;overflow-wrap:anywhere;color:${text}}
.papilot-rev-boxes{grid-column:4;min-width:0;display:flex;flex-direction:column;gap:4px;overflow-y:auto;overscroll-behavior:contain;font-family:system-ui,-apple-system,sans-serif}
.papilot-compare-before>.papilot-rev-empty{display:block;min-height:1em;opacity:.35}
.papilot-compare-before img,.papilot-compare-after img{max-width:100%;height:auto}
.papilot-source-diff-group{display:grid;gap:6px;margin:.55em 0 .9em}
.papilot-source-diff-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:4px 10px;padding:.4em .6em;border:1px solid #d97706;border-left:3px solid #d97706;border-radius:6px;background:color-mix(in srgb,#d97706 4%,${page})}
.papilot-source-diff-summary{font-size:.82em;font-weight:700;color:#b45309;overflow-wrap:anywhere}
.papilot-source-diff-toggle{display:inline-flex;align-items:center;min-height:30px;padding:4px 10px;border:1px solid #d97706;border-radius:999px;background:${page};color:#b45309;font:600 .82em/1.2 system-ui,-apple-system,sans-serif;cursor:pointer}
.papilot-source-diff-toggle:hover{background:color-mix(in srgb,#d97706 10%,${page})}
.papilot-source-diff-toggle:focus-visible{outline:2px solid ${accent};outline-offset:2px}
.papilot-source-diff-body{display:grid;gap:6px}
.papilot-source-diff{padding:.45em .6em;border:1px solid #d97706;border-left:3px solid #d97706;border-radius:6px;background:color-mix(in srgb,#d97706 4%,${page});font-size:.88em;line-height:1.5;cursor:pointer}
.papilot-source-diff-label{display:block;font-size:.82em;font-weight:700;color:#b45309;margin-bottom:.25em;overflow-wrap:anywhere}
.papilot-source-diff pre{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.9em;line-height:1.5}
.papilot-source-diff ins{background:color-mix(in srgb,#16a34a 20%,transparent);text-decoration:none;border-radius:2px}
.papilot-source-diff del{background:color-mix(in srgb,#dc2626 16%,transparent);text-decoration:line-through;border-radius:2px}
.papilot-source-diff-truncated{margin:.35em 0 0;font-size:.85em;color:#b45309}
@media (max-width:1080px){
  .papilot-compare-head,.papilot-compare-row{grid-template-columns:54px minmax(0,1fr) minmax(0,1fr) minmax(110px,170px);column-gap:6px}
  .papilot-rev-row{grid-template-columns:70px minmax(0,1fr) minmax(110px,170px);column-gap:6px}
  .papilot-rev-row.papilot-simple-row{grid-template-columns:minmax(0,1fr)}
  .papilot-source-diff-toggle{min-height:38px;padding:6px 12px}
}
@media (max-width:700px){
  .papilot-compare-head,.papilot-compare-row{grid-template-columns:44px minmax(0,1fr) minmax(0,1fr) minmax(84px,118px);column-gap:4px}
  /* All Markup stacks on phones: numbered controls above the full-width prose,
     annotation boxes below it, so neither side eats the reading column. */
  .papilot-rev-row{grid-template-columns:minmax(0,1fr);column-gap:0;row-gap:6px}
  .papilot-rev-row.papilot-simple-row{grid-template-columns:minmax(0,1fr)}
  .papilot-rev-row .papilot-rev-controls{grid-column:1;grid-row:1;flex-direction:row;flex-wrap:wrap;align-items:center;gap:6px}
  .papilot-rev-body{grid-column:1;grid-row:2}
  .papilot-rev-row.papilot-simple-row .papilot-rev-body{grid-row:auto}
  .papilot-rev-row .papilot-rev-boxes{grid-column:1;grid-row:3;overflow-y:visible;max-height:none!important}
  .papilot-rev-item{gap:4px}
  .papilot-rev-marker,.papilot-rev-btn{min-width:34px;width:auto;height:34px;padding:0 8px;font-size:13px;border-radius:8px}
  .papilot-rev-balloon{font-size:.86em;line-height:1.45;padding:8px 10px}
  .papilot-rev-balloon-label{font-size:.78em}
}
.papilot-active{background:color-mix(in srgb,${accent} 22%,transparent)!important;outline:2px solid ${accent};outline-offset:2px}
mark.papilot-find{background:color-mix(in srgb,#eab308 45%,transparent);color:inherit;padding:0;border-radius:2px}
mark.papilot-find-current{background:color-mix(in srgb,#f97316 60%,transparent);outline:2px solid #f97316}
::highlight(papilot-find){background-color:color-mix(in srgb,#eab308 45%,transparent)}
::highlight(papilot-find-current){background-color:color-mix(in srgb,#f97316 65%,transparent);text-decoration:underline 2px #f97316}
.papilot-jump-target{outline:2px solid ${accent};outline-offset:3px;border-radius:4px}
.papilot-inflight{box-shadow:inset 3px 0 #9333ea;padding-left:.45em}
.papilot-deleted{text-decoration:line-through;text-decoration-thickness:2px}
body.papilot-hand{cursor:grab;user-select:none}
body.papilot-hand:active{cursor:grabbing}
body.papilot-region{cursor:crosshair;touch-action:none;user-select:none;-webkit-user-select:none}
body.papilot-region [data-papilot-file][data-papilot-lines]{cursor:crosshair}
.papilot-region-box{position:fixed;z-index:9999;pointer-events:none;border:2px solid ${accent};border-radius:4px;background:color-mix(in srgb,${accent} 16%,transparent)}
.papilot-inflight-tag{display:inline-block;margin-right:.5em;padding:.05em .45em;border:0;cursor:pointer;
  border-radius:999px;background:#9333ea;color:#fff;font:inherit;font-size:.72em;font-weight:600;vertical-align:super;white-space:nowrap}
.papilot-inflight-tag::before{content:attr(data-label)}
.papilot-inflight-tag:focus-visible{outline:2px solid #9333ea;outline-offset:1px}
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
  onUnanchored: () => void;
  onScroll: () => void;
  tool: () => PdfTool;
  /** A key pressed while focus is inside the frame; true when handled. */
  onKey: (event: KeyboardEvent) => boolean;
  onKeyUp: (event: KeyboardEvent) => boolean;
  /** A same-document link: scroll its target into view, in the jump history. */
  onInternalLink: (target: Element) => void;
  /** Pointer/wheel/touch in the frame: this view owns the keyboard now. */
  onInteract: () => void;
  onHandDrag: () => void;
  onSideButton: (direction: 'back' | 'forward') => void;
  onBlur: () => void;
  /** Reference preview, as PdfPeek on the PDF: null closes, 'leave' bridges. */
  onPeek: (peek: Peek | null) => void;
  onPeekLeave: () => void;
  peekEnabled: () => boolean;
  onEvidence: (ids: string[]) => void;
  onRevisionSelect: (change: string) => void;
  onRevisionExpand: (group: string, change?: string) => void;
  onSourceToggle: () => void;
  onRevisionAction: (action: 'accept' | 'unstage' | 'reject', change: string) => void;
  /** The in-flight pill itself: open its task, as the PDF tag does. */
  onInFlight: (taskId: string) => void;
}
interface HtmlPlace { fraction: number; anchor?: HtmlAnchor; offset?: number }
function anchorOf(element: Element | null): HtmlAnchor | null {
  const stamped = element?.closest?.('[data-papilot-file][data-papilot-lines]');
  const file = stamped?.getAttribute('data-papilot-file'), range = stamped?.getAttribute('data-papilot-lines');
  const match = range && /^(\d+)(?:-(\d+))?$/.exec(range.trim());
  if (!stamped || !file || !match) return null;
  const first = Number(match[1]);
  return { file, lines: [first, Math.max(first, Number(match[2] ?? match[1]))], kind: stamped.getAttribute('data-papilot-kind') || 'para', anchorPrecision: 'exact' };
}
// The stamped passages of a frame in document order, with their anchors.
function stampedAnchors(doc: Document): { element: Element; anchor: HtmlAnchor }[] {
  return [...doc.querySelectorAll('[data-papilot-file][data-papilot-lines]')]
    .flatMap(element => {
      const anchor = anchorOf(element);
      return anchor ? [{ element, anchor }] : [];
    });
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

/** A sticky point's quote plus the neighbouring word's span. */
function pointMarkOf(doc: Document, stamped: Element, clientX: number, clientY: number):
  { quote: string; textSpan?: TextSpan } {
  const quote = pointQuoteOf(doc, stamped, clientX, clientY);
  try {
    const anyDoc = doc as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null;
      caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null };
    let node: Node | null = null, offset = 0;
    const range = anyDoc.caretRangeFromPoint?.(clientX, clientY);
    if (range) { node = range.startContainer; offset = range.startOffset; }
    else { const pos = anyDoc.caretPositionFromPoint?.(clientX, clientY); if (pos) { node = pos.offsetNode; offset = pos.offset; } }
    if (!node || !stamped.contains(node)) return { quote };
    const { nodes, normalized } = elementText(stamped);
    const segment = nodes.indexOf(node as Text);
    if (segment < 0) return { quote };
    return { quote, textSpan: spanFromCaret(normalized, segment, offset) };
  } catch { return { quote }; }
}
// --- Annotating unstamped passages ---
// The stamper skips the bibliography, contents, page header/footer, index
// and lists of figures/tables, and anything it could not match. A note
// there anchors to the stamped passage nearest in document order (before
// or after, whichever is closer; ties go to the preceding one) and carries
// an anchorPrecision tier plus a quote that names the real target:
//   'bib'       a bibliography entry; the quote is the whole entry, led by
//               its citation key when the HTML carries one, so the agent
//               can find the entry in the .bib file (no .bib path or line
//               is available to this view: entries are never stamped and
//               LaTeXML ids are usually just bib.bibN).
//   'generated' contents, page furniture, index, front matter: text the
//               build generated, quoted as clicked or selected.
//   'section'   anything else unstamped; the quote is the selection or
//               the clicked block's text.
const GENERATED = '.ltx_toc,.ltx_page_header,.ltx_page_footer,.ltx_index,.ltx_lof,.ltx_lot,.ltx_title,.ltx_authors,.ltx_date,nav';
const BLOCK = 'p,li,h1,h2,h3,h4,h5,h6,td,th,figcaption,dt,dd,blockquote,pre,figure';
interface FallbackDraft extends Draft { element: Element }
function bibKeyOf(item: Element): string {
  const fromId = (value: string | null) => {
    const key = (value || '').replace(/^bib\./, '');
    // LaTeXML's sequential bib.bib1, bib.bib2, … ids name no source key.
    return key && !/^bib\d+$/.test(key) && /^[\w:.-]+$/.test(key) ? key : '';
  };
  return item.getAttribute('data-key') || item.getAttribute('data-cite')
    || fromId(item.id) || fromId(item.querySelector('a[name],a[id]')?.getAttribute('name') || item.querySelector('a[id]')?.id || null);
}
function fallbackDraft(doc: Document, element: Element, quoteOverride?: string): FallbackDraft | null {
  const stamped = [...doc.querySelectorAll('[data-papilot-file][data-papilot-lines]')];
  if (!stamped.length) return null;
  const order = new Map<Element, number>();
  doc.querySelectorAll('*').forEach((item, index) => order.set(item, index));
  const at = order.get(element) ?? 0;
  let nearest: Element | null = null, best = Infinity;
  for (const candidate of stamped) {
    const distance = Math.abs((order.get(candidate) ?? 0) - at);
    // Strictly closer wins, so an equidistant preceding passage (seen
    // first in document order) keeps the anchor.
    if (distance < best) { best = distance; nearest = candidate; }
  }
  const anchor = nearest && anchorOf(nearest);
  if (!nearest || !anchor) return null;
  const bibliography = element.closest('.ltx_bibliography,.ltx_biblist');
  const bibItem = element.closest('.ltx_bibitem') || (bibliography ? element.closest('li') : null);
  const block = element.closest(BLOCK) || element;
  let precision: AnchorPrecision, quote: string, quoted: Element = block;
  if (bibItem || bibliography) {
    precision = 'bib';
    quoted = bibItem || block;
    const key = bibItem ? bibKeyOf(bibItem) : '';
    const entry = quoteOf(quoted);
    // A selection or region spanning more than the one entry keeps its
    // own text; otherwise the whole entry is the quote, key first so
    // the 500-character cap cannot cut the key off.
    const body = quoteOverride && quoteOverride.length > entry.length ? quoteOverride : entry;
    quote = (key ? `[@${key}] ${body}` : body).slice(0, 500);
  } else if (element.closest(GENERATED)) {
    precision = 'generated';
    quote = (quoteOverride || quoteOf(block)).slice(0, 500);
  } else {
    precision = 'section';
    const image = element.closest('img');
    quote = (quoteOverride || quoteOf(block) || (image as HTMLImageElement | null)?.alt || '').slice(0, 500);
  }
  if (!quote) quote = quoteOf(nearest);
  return { anchor: { ...anchor, anchorPrecision: precision }, quote, element: quoted };
}

// --- Placing a note on an element of the framed document ---
// One matcher for every consumer (badge counts, tapping an element, the
// sheet's existing-notes list, locating a note from the library), so they
// can never disagree about where a note sits. A note's source lines do
// not always overlap the element that shows its text: a PDF region over
// the title anchors to the \maketitle line while the HTML <h1> is stamped
// with the \title line, and a bib/generated/section note's source is a
// borrowed neighbour while its quote is the real target (the bibliography
// entry itself, which is never stamped). So, in order:
//   1. a stamped passage whose lines overlap the note's source (skipped
//      first for bib/generated/section notes, whose anchor is borrowed);
//   2. the element whose text best matches the quote, stamped or not;
//   3. the stamped passage nearest the source lines in the same file,
//      so any note with a source is visible and tappable somewhere.
type NoteLike = Pick<Annotation, 'quote' | 'source' | 'anchorPrecision'>;
interface Candidate { element: Element; anchor: HtmlAnchor | null; text: string; compact: string; order: number }
const candidateCache = new WeakMap<Document, Candidate[]>();
// Case, accents, punctuation and spacing differences (a PDF quote's
// hyphenation, a heading's numbering) must not defeat the quote match.
const normalizeText = (value: string) => value.toLowerCase().normalize('NFKD')
  .replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
function candidatesFor(doc: Document): Candidate[] {
  const cached = candidateCache.get(doc);
  if (cached) return cached;
  const order = new Map<Element, number>();
  doc.querySelectorAll('*').forEach((item, index) => order.set(item, index));
  const elements = new Set<Element>([
    ...doc.querySelectorAll('[data-papilot-file][data-papilot-lines]'),
    // Unstamped blocks are quote-match targets too: a bibliography entry,
    // a contents line, the title block. Containers stay out, so a match
    // lands on the passage itself, not the section around it.
    ...doc.querySelectorAll(BLOCK + ',caption,.ltx_bibitem,.ltx_title,.ltx_authors,.ltx_date,.ltx_abstract'),
  ]);
  const candidates = [...elements].map(element => {
    // Only the element's own stamp counts: an unstamped bibliography
    // entry inside a stamped container is still unstamped (anchorOf
    // would report the container's anchor for it).
    const anchor = element.matches('[data-papilot-file][data-papilot-lines]') ? anchorOf(element) : null;
    const raw = element.textContent || '';
    // A huge container's text only dilutes the quote match (and costs
    // memory); it stays a candidate for overlap/nearest placement.
    const text = raw.length <= 6000 ? normalizeText(raw) : '';
    return { element, anchor, text, compact: text.replace(/ /g, ''), order: order.get(element) ?? 0 };
  }).filter(candidate => candidate.anchor || candidate.text)
    .sort((a, b) => a.order - b.order);
  candidateCache.set(doc, candidates);
  return candidates;
}
const lineGap = (a: [number, number], b: [number, number]) =>
  overlaps(a, b) ? 0 : Math.min(Math.abs(a[0] - b[1]), Math.abs(b[0] - a[1]));
function overlapElement(note: NoteLike, candidates: Candidate[]): Element | null {
  if (!note.source) return null;
  const hits = candidates.filter(candidate => candidate.anchor
    && sameFile(candidate.anchor.file, note.source!.file)
    && overlaps(candidate.anchor.lines, note.source!.lines));
  if (!hits.length) return null;
  // A stamped container (a whole section) overlapping only because a
  // passage inside it does is not where the note sits.
  const leaf = hits.filter(hit => !hits.some(other => other !== hit && hit.element.contains(other.element)));
  const pool = leaf.length ? leaf : hits;
  pool.sort((a, b) => (a.anchor!.lines[1] - a.anchor!.lines[0]) - (b.anchor!.lines[1] - b.anchor!.lines[0])
    || Math.abs(a.anchor!.lines[0] - note.source!.lines[0]) - Math.abs(b.anchor!.lines[0] - note.source!.lines[0])
    || a.text.length - b.text.length || a.order - b.order);
  return pool[0]!.element;
}
interface QuotePlacement { element: Element; ambiguous: boolean }
interface NotePlacement { element: Element; ambiguous: boolean }
function quoteElement(note: NoteLike, candidates: Candidate[], preferUnstamped: boolean): QuotePlacement | null {
  // A bibliography quote leads with its citation key and a sticky point's
  // with the tap marker; neither is in the element's text.
  const quote = normalizeText((note.quote || '').replace(/^\[@[^\]]+\]\s*/, '').replace(/\u2038/g, ' '));
  const picked = selectQuoteCandidate(quote, candidates.map(candidate => ({
    text: candidate.text, compact: candidate.compact, anchored: Boolean(candidate.anchor), order: candidate.order,
    gap: candidate.anchor && note.source && sameFile(candidate.anchor.file, note.source.file)
      ? lineGap(candidate.anchor.lines, note.source.lines) : Infinity,
  })), (a, b) => {
    const first = candidates[a]!.element, second = candidates[b]!.element;
    return first === second || first.contains(second) || second.contains(first);
  }, preferUnstamped);
  return picked ? { element: candidates[picked.best]!.element, ambiguous: picked.ambiguous } : null;
}
function elementForNoteDetailed(note: NoteLike, candidates: Candidate[]): NotePlacement | null {
  const borrowed = Boolean(note.anchorPrecision && note.anchorPrecision !== 'exact');
  if (borrowed) {
    // The quote names the real target; the borrowed anchor is only a
    // fallback when the quoted text is nowhere in this document.
    const quoted = quoteElement(note, candidates, true);
    if (quoted) return quoted;
    const overlap = overlapElement(note, candidates) ?? nearestElement(note, candidates);
    return overlap ? { element: overlap, ambiguous: false } : null;
  }
  const overlap = overlapElement(note, candidates);
  if (overlap) {
    // A container-only overlap (nothing stamped inside it overlaps too)
    // must not hide a passage the quote names exactly, as with the
    // title heading stamped from \title under a \maketitle anchor.
    const containerOnly = [...overlap.querySelectorAll('[data-papilot-file][data-papilot-lines]')].length > 0;
    if (!containerOnly) return { element: overlap, ambiguous: false };
    return quoteElement(note, candidates, false) ?? { element: overlap, ambiguous: false };
  }
  const quoted = quoteElement(note, candidates, false);
  if (quoted) return quoted;
  const nearest = nearestElement(note, candidates);
  return nearest ? { element: nearest, ambiguous: false } : null;
}
function elementForNote(note: NoteLike, candidates: Candidate[]): Element | null {
  return elementForNoteDetailed(note, candidates)?.element ?? null;
}
// One explanation for how well a note is located, shared by the note card
// and the jump notice so the two never tell the reader different things.
type NoteMatchKind = '' | 'unlocated' | 'ambiguous-passage' | 'ambiguous-words' | 'approximate-words' | 'unplaced-words' | 'approximate-anchor';
function noteMatchPrecision(note: Pick<Annotation, 'quote' | 'anchorPrecision' | 'textSpan' | 'kind'>, placement: NotePlacement | null): NoteMatchKind {
  if (!placement) return 'unlocated';
  if (placement.ambiguous) return 'ambiguous-passage';
  const normalized = elementText(placement.element).normalized.text;
  const quoteLength = note.quote.replace(/^\[@[^\]]+\]\s*/, '').replace(/\s+/g, ' ').trim().length;
  const wholeElement = !note.textSpan && note.kind !== 'point' && quoteLength >= normalized.length * 0.92;
  const tooLong = !note.textSpan && note.kind !== 'point' && quoteLength > normalized.length;
  if (!wholeElement && !tooLong) {
    const match = locateSpanMatch(normalized, note.quote, note.textSpan);
    if (match.precision === 'ambiguous') return 'ambiguous-words';
    if (match.precision === 'approximate') return 'approximate-words';
    if (match.precision === 'unplaced') return 'unplaced-words';
  }
  if (note.anchorPrecision && note.anchorPrecision !== 'exact') return 'approximate-anchor';
  return '';
}
function noteMatchText(kind: NoteMatchKind): string {
  switch (kind) {
    case 'unlocated': return t('This note is not located in the HTML view; use the PDF to find it.');
    case 'ambiguous-passage': return t('This quote appears in more than one passage; showing one possible location. Use the PDF to confirm.');
    case 'ambiguous-words': return t('This quote appears more than once in this passage; its exact words are not highlighted. Use the PDF to distinguish them.');
    case 'approximate-words': return t('The marked words are an approximate match in the HTML view.');
    case 'unplaced-words': return t('The marked words were not found in this passage; the whole passage is marked instead.');
    case 'approximate-anchor': return t('This note is anchored approximately in the HTML view.');
    default: return '';
  }
}
function nearestElement(note: NoteLike, candidates: Candidate[]): Element | null {
  if (!note.source) return null;
  let best: Candidate | null = null, bestGap = Infinity;
  for (const candidate of candidates) {
    if (!candidate.anchor || !sameFile(candidate.anchor.file, note.source.file)) continue;
    const gap = lineGap(candidate.anchor.lines, note.source.lines);
    if (gap < bestGap || (gap === bestGap && best
      && (candidate.anchor.lines[1] - candidate.anchor.lines[0])
        < (best.anchor!.lines[1] - best.anchor!.lines[0]))) {
      best = candidate; bestGap = gap;
    }
  }
  return best?.element ?? null;
}
/** Every note's element in this document, by note id. */
function assignNotePlacements(notes: Annotation[], candidates: Candidate[]): Map<string, NotePlacement> {
  const assigned = new Map<string, NotePlacement>();
  for (const note of notes) {
    const placement = elementForNoteDetailed(note, candidates);
    if (placement) assigned.set(note.id, placement);
  }
  return assigned;
}
function assignNotes(notes: Annotation[], candidates: Candidate[]): Map<string, Element> {
  const assigned = new Map<string, Element>();
  for (const [id, placement] of assignNotePlacements(notes, candidates)) assigned.set(id, placement.element);
  return assigned;
}
/** Notes placed on an element, inside it, or on a container around it. */
function notesAtElement(notes: Annotation[], assigned: Map<string, Element>, element: Element): Annotation[] {
  return notes.filter(note => {
    const placed = assigned.get(note.id);
    return placed && (placed === element || element.contains(placed) || placed.contains(element));
  });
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
    // Focus inside the frame must not lose the parent view's shortcuts:
    // every key is offered to the parent handler first, which decides
    // (tool keys, find, history, anchors, Space) and says whether the
    // frame's own default should still happen.
    doc.addEventListener('keydown', event => {
      if (handlers().onKey(event)) { event.preventDefault(); event.stopPropagation(); }
    });
    doc.addEventListener('keyup', event => {
      if (handlers().onKeyUp(event)) { event.preventDefault(); event.stopPropagation(); }
    });
    doc.defaultView?.addEventListener('blur', () => handlers().onBlur());
    doc.addEventListener('wheel', () => handlers().onInteract(), { passive: true });
    doc.addEventListener('touchstart', () => handlers().onInteract(), { passive: true });
    // Mouse side buttons travel the jump history, as in the PDF.
    doc.addEventListener('mousedown', event => {
      if (event.button === 3 || event.button === 4) event.preventDefault();
    });
    doc.addEventListener('mouseup', event => {
      if (event.button === 3 || event.button === 4) {
        event.preventDefault();
        handlers().onSideButton(event.button === 3 ? 'back' : 'forward');
      }
    });
    // Hand tool: drag anywhere to move around the document, as on the PDF.
    let drag: { x: number; y: number; left: number; top: number } | null = null;
    doc.addEventListener('pointerdown', event => {
      handlers().onInteract();
      if (handlers().tool() !== 'hand') return;
      drag = { x: event.clientX, y: event.clientY, left: doc.documentElement.scrollLeft, top: doc.documentElement.scrollTop };
      doc.body.classList.add('papilot-hand');
    });
    doc.addEventListener('pointermove', event => {
      if (!drag) return;
      handlers().onHandDrag();
      doc.documentElement.scrollTo(drag.left - (event.clientX - drag.x), drag.top - (event.clientY - drag.y));
    });
    const endHandDrag = () => { drag = null; doc.body.classList.remove('papilot-hand'); };
    doc.addEventListener('pointerup', endHandDrag);
    doc.addEventListener('pointercancel', endHandDrag);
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
      const frameBox = frame()?.getBoundingClientRect();
      const point = { x: (frameBox?.left ?? 0) + event.clientX, y: (frameBox?.top ?? 0) + event.clientY };
      if (!leaf.length || !anchors.length) {
        // A box over unstamped text (bibliography, contents, …) still
        // marks: quote the blocks it covers and anchor by the fallback
        // tiers, classified from the box's centre.
        const blocks = [...doc.querySelectorAll(BLOCK)].filter(element => {
          const rect = element.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0 && rect.left < right && rect.right > left && rect.top < bottom && rect.bottom > top;
        });
        const covered = blocks.filter(element => !blocks.some(other => other !== element && element.contains(other)));
        const quote = covered.map(element => quoteOf(element)).filter(Boolean).join(' ').slice(0, 500);
        const centre = doc.elementFromPoint((left + right) / 2, (top + bottom) / 2) || covered[0] || doc.body;
        const draft = centre && fallbackDraft(doc, centre, quote || undefined);
        if (draft) handlers().onRegion({ ...draft, element: draft.element, elements: covered }, point);
        else handlers().onUnanchored();
        return;
      }
      const first = anchors[0]!;
      const anchor = anchors.every(item => item.file === first.file)
        ? { ...first, lines: [Math.min(...anchors.map(item => item.lines[0])), Math.max(...anchors.map(item => item.lines[1]))] as [number, number] }
        : first;
      const quote = leaf.map(element => quoteOf(element)).filter(Boolean).join(' ').slice(0, 500);
      handlers().onRegion({ anchor, quote, element: leaf[0], elements: leaf }, point);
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
      // Only the pill opens the in-flight task; the rest of its passage
      // stays clickable for the passage's own notes.
      const flightTag = target.closest?.('.papilot-inflight-tag') as HTMLElement | null;
      if (flightTag) {
        event.preventDefault(); event.stopPropagation();
        if (flightTag.dataset.task) handlers().onInFlight(flightTag.dataset.task);
        return;
      }
      const revisionAction = target.closest?.('[data-papilot-rev-action]') as HTMLElement | null;
      if (revisionAction) {
        event.preventDefault(); event.stopPropagation();
        const action = revisionAction.dataset.papilotRevAction;
        const change = revisionAction.dataset.change;
        if (change && (action === 'accept' || action === 'unstage' || action === 'reject')) handlers().onRevisionAction(action, change);
        return;
      }
      const sourceToggle = target.closest?.('[data-papilot-source-toggle]') as HTMLElement | null;
      if (sourceToggle) {
        event.preventDefault(); event.stopPropagation();
        handlers().onSourceToggle();
        return;
      }
      const revisionExpand = target.closest?.('[data-papilot-rev-expand]') as HTMLElement | null;
      if (revisionExpand) {
        event.preventDefault(); event.stopPropagation();
        handlers().onRevisionExpand(revisionExpand.dataset.papilotRevExpand!, revisionExpand.dataset.change);
        return;
      }
      const revisionSelect = target.closest?.('[data-papilot-rev-select]') as HTMLElement | null;
      if (revisionSelect) {
        event.preventDefault(); event.stopPropagation();
        if (revisionSelect.dataset.papilotRevSelect) handlers().onRevisionSelect(revisionSelect.dataset.papilotRevSelect);
        return;
      }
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
      const link = target.closest?.('a[href]') as HTMLAnchorElement | null;
      const modified = event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button === 1;
      if (image && !anchorOf(target) && !modified && (handlers().tool() === 'select' || handlers().tool() === 'hand')) {
        event.preventDefault();
        handlers().onImage((image as HTMLImageElement).currentSrc || (image as HTMLImageElement).src, (image as HTMLImageElement).alt || '');
        return;
      }
      // Links navigate only under Select/Hand. A marking tool owns the
      // click, as on the PDF, so a linked passage can still be annotated:
      // fall through to the passage tap below instead of following it.
      if (link && (handlers().tool() === 'select' || handlers().tool() === 'hand')) {
        // References and citations jump inside the document and enter the
        // jump history, so Back returns here; anything else (another
        // origin, another path, a modified click) opens a tab instead of
        // replacing the reading view inside the frame.
        event.preventDefault();
        const href = link.getAttribute('href') || '';
        if (/^\s*javascript:/i.test(href)) return;
        const hash = href.indexOf('#');
        const beforeHash = hash >= 0 ? href.slice(0, hash) : href;
        let sameDocument = !beforeHash;
        if (!sameDocument) {
          try {
            const url = new URL(link.href);
            sameDocument = url.origin === location.origin && url.pathname === doc.location.pathname;
          } catch { sameDocument = false; }
        }
        if (!modified && hash >= 0 && sameDocument) {
          let id = href.slice(hash + 1);
          try { id = decodeURIComponent(id); } catch { /* keep the raw id */ }
          const dest = id ? doc.getElementById(id)
            || [...doc.querySelectorAll('a[name]')].find(item => item.getAttribute('name') === id)
            : doc.body;
          if (dest) { handlers().onInternalLink(dest); return; }
          // A fragment this document does not carry goes nowhere rather
          // than reloading the frame.
          return;
        }
        if (/^(mailto|tel|sms):/i.test(href.trim())) { window.location.href = link.href; return; }
        window.open(link.href, '_blank', 'noopener');
        return;
      }
      // A marking tool's click on a link must not follow it either.
      if (link) event.preventDefault();
      // A tap on a stamped passage opens its note sheet; a live selection is
      // the selection flow's. An unstamped passage (bibliography, contents,
      // page furniture, …) taps through the same flow on a fallback anchor.
      if (doc.getSelection()?.toString().trim()) return;
      const imageInfo = image ? { image: { src: (image as HTMLImageElement).currentSrc || (image as HTMLImageElement).src, alt: (image as HTMLImageElement).alt || '' } } : {};
      // An unstamped element carrying a badge (a bibliography entry a
      // note's quote matched) opens that note's sheet; it must not fall
      // through to a fresh note on the borrowed anchor, whatever tool is
      // up. The parent resolves the ids against the shared notes list.
      const badged = target.closest?.('[data-papilot-note-ids]');
      // Clicking a word highlight (or a highlighted formula) under Select
      // opens that note, not every note on the passage.
      const wordMark = handlers().tool() === 'select'
        ? target.closest?.('mark.papilot-note,[data-papilot-note-mark]') : null;
      const markIds = wordMark
        ? [(wordMark as HTMLElement).dataset.papilotNoteId
          || wordMark.getAttribute('data-papilot-note-mark')?.split(' ')[0]].filter(Boolean) as string[]
        : [];
      const noteIds = markIds.length ? markIds : badged?.getAttribute('data-papilot-note-ids')?.split(' ').filter(Boolean)
        .map(id => { try { return decodeURIComponent(id); } catch { return id; } });
      if (badged && noteIds?.length && !badged.matches('[data-papilot-file][data-papilot-lines]')) {
        if (handlers().tool() === 'hand') return;
        const draft = fallbackDraft(doc, badged);
        if (!draft) { handlers().onUnanchored(); return; }
        handlers().onTap({ anchor: draft.anchor, quote: draft.quote, element: badged, noteIds, ...point, ...imageInfo });
        return;
      }
      // The region tool only marks by dragging a box; a plain tap is not a note.
      if (handlers().tool() === 'region') return;
      const stamped = target.closest?.('[data-papilot-file][data-papilot-lines]');
      const anchor = stamped ? anchorOf(stamped) : null;
      if (stamped && anchor) {
        const pointMark = handlers().tool() === 'point' ? pointMarkOf(doc, stamped, event.clientX, event.clientY) : null;
        handlers().onTap({ anchor, quote: quoteOf(stamped), element: stamped,
          ...(noteIds?.length && (badged === stamped || markIds.length) ? { noteIds } : {}),
          ...(pointMark ? { pointQuote: pointMark.quote, textSpan: pointMark.textSpan } : {}), ...point, ...imageInfo });
        return;
      }
      if (handlers().tool() === 'hand') return;
      const draft = fallbackDraft(doc, target);
      if (!draft) { handlers().onUnanchored(); return; }
      const pointMark = handlers().tool() === 'point' && draft.anchor.anchorPrecision !== 'bib'
        ? pointMarkOf(doc, draft.element, event.clientX, event.clientY) : null;
      handlers().onTap({ anchor: draft.anchor, quote: draft.quote, element: draft.element,
        ...(noteIds?.length && (badged === draft.element || markIds.length) ? { noteIds } : {}),
        // A sticky point quotes around the tap, except on a bibliography
        // entry, whose quote stays the whole entry.
        ...(pointMark ? { pointQuote: pointMark.quote, textSpan: pointMark.textSpan } : {}), ...point, ...imageInfo });
    });
    // Selected text offers a note on the passage it sits in. The offer is
    // placed in the parent page, so the frame's offset is added here.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const offerSelection = () => {
      if (frame()?.contentDocument !== doc) return;
      const selection = doc.getSelection(), quote = selection?.toString().replace(/\s+/g, ' ').trim() || '';
      const node = selection?.anchorNode;
      const element = node instanceof Element ? node : node?.parentElement;
      const live = handlers().tool() !== 'region' && quote.length >= 2 && selection && !selection.isCollapsed;
      const anchor = live ? anchorOf(element ?? null) : null;
      // A selection in unstamped text offers the same note on a fallback
      // anchor; a bibliography selection quotes its whole entry.
      const draft = live && !anchor && element ? fallbackDraft(doc, element, quote.slice(0, 500)) : null;
      if ((!anchor && !draft) || !selection) {
        handlers().onSelection(null);
        if (live && element && !draft) handlers().onUnanchored();
        return;
      }
      const range = selection.getRangeAt(0);
      const rect = range.getBoundingClientRect();
      const box = frame()?.getBoundingClientRect();
      const host = draft?.element || element?.closest('[data-papilot-file][data-papilot-lines]') || undefined;
      const finalQuote = anchor ? quote.slice(0, 500) : draft!.quote;
      // Offsets only when the stored quote is the selection itself (a
      // bibliography selection quotes its whole entry instead).
      const textSpan = host && finalQuote === quote.slice(0, 500) ? selectionSpan(host, range) : undefined;
      handlers().onSelection({ anchor: anchor || draft!.anchor, quote: finalQuote,
        element: host, ...(textSpan ? { textSpan } : {}),
        x: (box?.left ?? 0) + rect.left + rect.width / 2, y: (box?.top ?? 0) + rect.top });
    };
    doc.addEventListener('selectionchange', () => { clearTimeout(timer); timer = setTimeout(offerSelection, 250); });
    doc.addEventListener('touchend', () => { clearTimeout(timer); timer = setTimeout(offerSelection, 350); });
  }
}

export const HtmlReading = forwardRef<HtmlReadingHandle, {
  projectId: string;
  /** The manuscript's saved-place name, shared with the PDF view's anchors. */
  place: string;
  /** The PDF build on screen; a new build may mean a new reading view. */
  buildKey?: string;
  /** The PDF build's status; a finished compile may unblock the HTML view. */
  buildStatus?: string;
  load: (retry: boolean, signal: AbortSignal) => Promise<HtmlReadingState>;
  waitForBuild: (document: string, signal: AbortSignal) => Promise<{ recheck?: boolean }>;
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
  /** The uncommitted changes and their decisions, from source alone. */
  loadChanges?: () => Promise<HtmlChangesState>;
  /** Decide changes here (stage/unstage/revert), as the PDF comparison does. */
  decideChanges?: (action: 'accept' | 'unstage' | 'reject', cards: HtmlChangeCard[]) => Promise<HtmlChangesState>;
  /** Undo the last revert, as the PDF comparison does. */
  undoChanges?: (id: string) => Promise<HtmlChangesState>;
  onOpenChanges?: () => void;
  /** Comparison mode: inline diff blocks and the change list. Plain HTML
      reading stays clean, without change marks. */
  compare?: boolean;
  /** Citation-check marks, shared with the PDF margin (PaperEvidence). */
  evidence?: EvidenceMark[];
  evidenceActions?: EvidenceActions;
  evidenceFocus?: { id: string; at: number } | null;
  /** Report an open draft/edit so history locks, as the PDF card does. */
  onEditing?: (editing: boolean) => void;
  /** Another manuscript mode is in front; keep the frame loaded but pause polling and hide controls. */
  parked?: boolean;
  /** The PDF build's draft state applies to the whole manuscript, HTML included. */
  versionOverride?: VersionState;
  onVersionStateChange?: (state: VersionState | null) => void;
}>(function HtmlReading({ projectId, place, buildKey, buildStatus, load, waitForBuild, lead, tools, onBackToPdf, notes = NO_NOTES, onAnnotate, onViewInPdf, loadChanges, decideChanges, undoChanges, onOpenChanges, compare = false, parked = false, versionOverride, onVersionStateChange,
  active = '', locate, onSelectNote, onDeselect, group = null, onGroupChange, history, markingDisabled, onSource, noteActions, inFlightMarks = NO_IN_FLIGHT_MARKS, onOpenTask,
  evidence = NO_EVIDENCE, evidenceActions, evidenceFocus, onEditing }, ref) {
  const [state, setState] = useState<HtmlReadingState | null>(null);
  const [loadError, setLoadError] = useState<HtmlRequestFailure | null>(null);
  const [shownKey, setShownKey] = useState('');
  const [size, setSize] = useState(savedSize);
  const [zoom, setZoom] = useState<{ src: string; alt: string } | null>(null);
  const [retry, setRetry] = useState(0);
  // The failure backoff is bypassed for one state request only: a manual
  // retry, or a compile that just finished (the same PDF key included).
  const previous = useRef({ projectId, retry, buildStatus });
  const frame = useRef<HTMLIFrameElement>(null);
  const parkedRef = useRef(parked); parkedRef.current = parked;
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const zoomRef = useRef(setZoom);
  zoomRef.current = setZoom;
  const [draft, setDraft] = useState<Draft | null>(null);
  const draftRef = useRef<Draft | null>(null); draftRef.current = draft;
  const [comment, setComment] = useState('');
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [saveError, setSaveError] = useState('');
  const [offer, setOffer] = useState<SelectionOffer | null>(null);
  const [cards, setCards] = useState<HtmlChangeCard[]>([]);
  const [decisionLock, setDecisionLock] = useState<string | null>(null);
  const [undo, setUndo] = useState<HtmlChangesUndo | null>(null);
  const [deciding, setDeciding] = useState(false);
  const [showRevisions, setShowRevisions] = useState(false);
  const [selectedRevision, setSelectedRevision] = useState('');
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set());
  const [revisionView, setRevisionView] = useState<RevisionView>(() => parseRevisionView(browserStorage.getItem(REVISION_VIEW_STORAGE_KEY)));
  // On phones the comparison controls fold into one summary line so the
  // revision bar does not push the prose below the first screen.
  const [compactRevisionBar, setCompactRevisionBar] = useState(() => window.matchMedia('(max-width:700px)').matches);
  const [revisionBarOpen, setRevisionBarOpen] = useState(false);
  useEffect(() => {
    const query = window.matchMedia('(max-width:700px)');
    const update = () => { setCompactRevisionBar(query.matches); if (!query.matches) setRevisionBarOpen(false); };
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  const revisionActionRef = useRef<(action: 'accept' | 'unstage' | 'reject', change: string) => void>(() => {});
  const compareRef = useRef(compare); compareRef.current = compare;
  const loadChangesRef = useRef(loadChanges); loadChangesRef.current = loadChanges;
  const decideChangesRef = useRef(decideChanges); decideChangesRef.current = decideChanges;
  const undoChangesRef = useRef(undoChanges); undoChangesRef.current = undoChanges;
  const decidingRef = useRef(false);
  const cardsSeq = useRef(0);
  // Notes saved here mark their passage at once, before the shared notes
  // list comes back with the source anchor on the saved note.
  const [savedHere, setSavedHere] = useState<{ key: string; quote: string; element?: Element; textSpan?: TextSpan; kind?: MarkKind; group?: NoteGroup }[]>([]);
  // The same marking tools as the PDF rail, adapted to stamped passages.
  const [tool, setTool] = useState<PdfTool>('select');
  const toolRef = useRef(tool); toolRef.current = tool;
  const stamps = useStamps();
  const [locked, setLocked] = useState<number | null>(null);
  const [wheel, setWheel] = useState<{ x: number; y: number; draft: Draft } | null>(null);
  const [markError, setMarkError] = useState('');
  const [jumpNotice, setJumpNotice] = useState('');
  const [dismissed, setDismissed] = useState<Annotation | null>(null);
  const [editingNote, setEditingNote] = useState<{ id: string; value: string } | null>(null);
  const [busyNote, setBusyNote] = useState('');
  useEffect(() => { onEditing?.(Boolean(draft || editingNote || busyNote)); return () => onEditing?.(false); }, [draft, editingNote, busyNote, onEditing]);
  // The floating selection offer sits over the frame; links beneath it must
  // not take its click (see the readingStyle rule).
  useEffect(() => {
    const doc = frame.current?.contentDocument;
    doc?.documentElement.classList.toggle('papilot-selection-actions', Boolean(offer && !draft));
    return () => doc?.documentElement.classList.remove('papilot-selection-actions');
  }, [offer, draft, shownKey]);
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
  const width = useHtmlReadingWidth();
  const widthRef = useRef(width); widthRef.current = width;
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState<Range[]>([]);
  // The framed document's text segments, cached per document for find.
  const findSegments = useRef<{ doc: Document; nodes: Text[]; segments: FindSegment[] } | null>(null);
  const findMarks = useRef<HTMLElement[][]>([]);
  const [matchIndex, setMatchIndex] = useState(0);
  const findInput = useRef<HTMLInputElement>(null);
  // One jump-history entry per find session: the place find started from,
  // recorded on the first jump far enough to count (the PDF's pending
  // find origin). Stepping between matches never adds entries.
  const findOrigin = useRef<{ from: number | null; recorded: boolean }>({ from: null, recorded: false });
  const rootRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<PdfToolRailHandle>(null);
  // Whether this view was the last one interacted with, for Ctrl/⌘+F with
  // neutral focus; it starts owned because mounting shows the manuscript.
  const ownedRef = useRef(true);
  // Holding Space borrows the hand, as in the PDF; a tap still pages.
  const [spaceHand, setSpaceHandState] = useState(false);
  const spaceHandRef = useRef(false);
  const setSpaceHand = (next: boolean) => { spaceHandRef.current = next; setSpaceHandState(next); };
  const spaceUsedRef = useRef(false);
  const spaceEndedRef = useRef(0);
  const lastBookmarkRef = useRef<number | null>(null);
  const restoringRef = useRef(false);
  const restoreTimers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const placeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const placeKey = (compare ? 'html-changes:' : 'html:') + projectId;
  const [bookmarks, setBookmarks] = useState<PdfAnchor[]>(() => migrateHtmlAnchors(place, projectId));
  // A different manuscript or root document has its own list.
  useEffect(() => { setBookmarks(migrateHtmlAnchors(place, projectId)); }, [place, projectId]);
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
      await onAnnotate(draft.quote, comment, draft.anchor, shownKey,
        { ...options, ...(draft.textSpan ? { textSpan: draft.textSpan } : {}),
          anchorPrecision: draft.anchor.anchorPrecision ?? 'exact' });
      setSavedHere(current => [...current, { key: anchorKey(draft.anchor), quote: draft.quote, element: draft.element,
        textSpan: draft.textSpan, kind: options?.kind ?? draft.kind, group: options?.group }]);
    } catch (error) { setMarkError(error instanceof Error ? error.message : String(error)); }
  }, [onAnnotate, shownKey]);
  const openDraft = useCallback((next: Draft) => {
    setDraft({ ...next, opened: ++draftSeq.current });
    setComment(''); setSaveError(''); setEditingNote(null); setOffer(null); setSuggestionId('');
  }, []);
  const mark = useCallback((draft: Draft, chosen: PdfTool, point?: { x: number; y: number }) => {
    if (!onAnnotate) return;
    if (markingDisabled) { setJumpNotice(t('Notes are being sent; wait a moment and try again.')); return; }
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
  // The frame's live selection as a markable draft, read synchronously so a
  // tool or number key pressed right after selecting still sees it.
  const currentSelection = useCallback((): SelectionOffer | null => {
    const doc = frame.current?.contentDocument, selection = doc?.getSelection();
    const quote = selection?.toString().replace(/\s+/g, ' ').trim() || '';
    if (!doc || !selection || selection.isCollapsed || !quote) return null;
    const node = selection.anchorNode;
    const element = node?.nodeType === 1 ? node as Element : node?.parentElement;
    const anchor = anchorOf(element ?? null);
    // Unstamped selections mark through the fallback tiers, as in the
    // frame's own selection offer.
    const draft = !anchor && element ? fallbackDraft(doc, element, quote.slice(0, 500)) : null;
    if (!anchor && !draft) return null;
    const range = selection.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    const box = frame.current?.getBoundingClientRect();
    const host = draft?.element || element?.closest('[data-papilot-file][data-papilot-lines]') || undefined;
    const finalQuote = anchor ? quote.slice(0, 500) : draft!.quote;
    const textSpan = host && finalQuote === quote.slice(0, 500) ? selectionSpan(host, range) : undefined;
    return { anchor: anchor || draft!.anchor, quote: finalQuote,
      element: host, ...(textSpan ? { textSpan } : {}),
      x: (box?.left ?? 0) + rect.left + rect.width / 2, y: (box?.top ?? 0) + rect.top };
  }, []);
  const clearFrameSelection = useCallback(() => {
    frame.current?.contentDocument?.getSelection()?.removeAllRanges();
    setOffer(null);
  }, []);
  // A selection made first is marked by the tool picked next, as in the PDF:
  // note/delete/magic/source act on it at once, the rest just switch tool.
  const pickToolKey = useCallback((next: PdfTool) => {
    if (next === 'source' && !onSource) return;
    const selection = currentSelection();
    chooseTool(next);
    if (selection && (next === 'note' || next === 'delete' || next === 'magic' || next === 'source')) {
      mark(selection, next, selection);
      clearFrameSelection();
    }
  }, [onSource, currentSelection, chooseTool, mark, clearFrameSelection]);
  // Number keys lock a quick note on the magic pen without picking it
  // first; 1-8 are the slots, 0 (and the locked slot again) unlocks, and a
  // live selection is stamped at once.
  const digitKey = useCallback((digit: number) => {
    const slot = (digit + 9) % 10;
    if (locked === slot || !stamps[slot]) { setLocked(null); return; }
    const selection = currentSelection();
    loadStamps(); setWheel(null); setTool('magic'); setLocked(slot);
    if (selection && !markingDisabled) {
      void saveNote(selection, stamps[slot].instruction, { stamp: stamps[slot].label });
      clearFrameSelection();
    }
  }, [locked, stamps, currentSelection, markingDisabled, saveNote, clearFrameSelection]);

  const lockSlot = useCallback((slot: number | null) => {
    if (slot === null || !stamps[slot]) { setLocked(null); return; }
    const selection = currentSelection();
    loadStamps(); setWheel(null); setTool('magic'); setLocked(slot);
    if (selection && !markingDisabled) {
      void saveNote(selection, stamps[slot].instruction, { stamp: stamps[slot].label });
      clearFrameSelection();
    }
  }, [stamps, currentSelection, markingDisabled, saveNote, clearFrameSelection]);
  // Helpers defined further down (navigation, find, keys) reach the frame
  // through this ref, refreshed every render.
  const lateRef = useRef<{
    handleKey: (event: KeyboardEvent, source: 'parent' | 'frame') => boolean;
    handleKeyUp: (event: KeyboardEvent) => boolean;
    goElement: (element: Element) => void;
    goFraction: (fraction: number) => void;
    travel: (direction: 'back' | 'forward') => void;
    scheduleSavePlace: () => void;
    cancelRestore: () => void;
  }>(null as never);
  const handlersRef = useRef<FrameHandlers>(null as unknown as FrameHandlers);
  handlersRef.current = {
    onImage: (src, alt) => setZoom({ src, alt }),
    tool: () => spaceHandRef.current ? 'hand' : toolRef.current,
    onKey: event => lateRef.current.handleKey(event, 'frame'),
    onKeyUp: event => lateRef.current.handleKeyUp(event),
    onInternalLink: target => {
      if (target.tagName === 'BODY') { lateRef.current.goFraction(0); return; }
      lateRef.current.goElement(target);
      target.classList.add('papilot-jump-target');
      setTimeout(() => target.classList.remove('papilot-jump-target'), 1600);
    },
    onInteract: () => { ownedRef.current = true; lateRef.current.cancelRestore(); },
    onHandDrag: () => { spaceUsedRef.current = true; },
    onSideButton: direction => lateRef.current.travel(direction),
    onBlur: () => setSpaceHand(false),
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
      lateRef.current.scheduleSavePlace();
    },
    onRegion: (regionDraft, point) => mark(regionDraft, 'region', point),
    onTap: tap => {
      if (toolRef.current === 'hand' || spaceHandRef.current) return;
      // The click that ends a Space-hand drag is not a tap.
      if (spaceUsedRef.current && Date.now() - spaceEndedRef.current < 350) return;
      if (toolRef.current === 'select' && tap.image) { setZoom(tap.image); return; }
      // Where notes sit is the unified matcher's call (elementForNote):
      // the badge's own ids, plus any note it placed on/inside/around
      // the tapped element.
      const doc = frame.current?.contentDocument;
      const at = tap.element && doc && (toolRef.current === 'select' || tap.noteIds?.length)
        ? notesAtElement(notes, assignNotes(notes, candidatesFor(doc)), tap.element) : [];
      const placed = notes.filter(note => tap.noteIds?.includes(note.id) || at.includes(note))
        .sort((a, b) => Number(tap.noteIds?.includes(b.id) || false) - Number(tap.noteIds?.includes(a.id) || false));
      const unstampedBadged = Boolean(tap.noteIds?.length
        && tap.anchor.anchorPrecision && tap.anchor.anchorPrecision !== 'exact');
      if (toolRef.current === 'select' || unstampedBadged) {
        // Select only opens the sheet where notes already sit, listing
        // them; a plain passage is just deselected, no sheet. An
        // unstamped badged element (a bibliography entry, say) opens its
        // note's sheet under any tool instead of starting a new note on
        // the borrowed anchor.
        const exact = !tap.anchor.anchorPrecision || tap.anchor.anchorPrecision === 'exact';
        const saved = savedHere.some(entry => (entry.element && tap.element
          ? entry.element === tap.element
          : entry.key === anchorKey(tap.anchor) && (exact || entry.quote === tap.quote)));
        if (placed.length) onSelectNote?.(placed[0]!); else onDeselect?.();
        if ((placed.length || saved) && onAnnotate) {
          const first = placed[0];
          setDraft(unstampedBadged && first?.source
            ? { anchor: { file: first.source.file, lines: first.source.lines, kind: tap.anchor.kind,
                anchorPrecision: first.anchorPrecision ?? tap.anchor.anchorPrecision },
              quote: first.quote, element: tap.element, noteIds: tap.noteIds }
            : { anchor: tap.anchor, quote: tap.quote, element: tap.element, noteIds: tap.noteIds });
          setComment(''); setSaveError(''); setOffer(null);
        }
        return;
      }
      if (toolRef.current === 'point') { mark({ ...tap, quote: tap.pointQuote || tap.quote }, 'point', tap); return; }
      mark(tap, toolRef.current, tap);
    },
    onSelection: next => {
      if (!next || !onAnnotate || toolRef.current === 'hand' || spaceHandRef.current) { setOffer(null); return; }
      const chosen = toolRef.current;
      // A marking tool acts on the selection at once, as on the PDF;
      // only Select leaves the Annotate offer floating over it.
      if (chosen === 'magic' || chosen === 'delete' || chosen === 'source' || chosen === 'note' || chosen === 'point') { mark(next, chosen, next); setOffer(null); }
      else setOffer(next);
    },
    onUnanchored: () => setJumpNotice(t('This part of the HTML view cannot be annotated yet. Switch to PDF to mark it.')),
    onPeek: next => { clearTimeout(peekLeave.current); setPeek(next); },
    // A short bridge lets the pointer cross from the link to the preview.
    onPeekLeave: () => { clearTimeout(peekLeave.current); peekLeave.current = setTimeout(() => setPeek(null), 300); },
    peekEnabled: () => toolRef.current === 'select' && !draft && !wheel,
    onEvidence: ids => { if (ids.length) setEvidenceOpen(ids); },
    onRevisionSelect: change => setSelectedRevision(change),
    onSourceToggle: () => setRevisionView(current => ({ ...current, sourcesExpanded: !current.sourcesExpanded })),
    onRevisionExpand: (group, change) => {
      setExpandedGroups(current => {
        const next = new Set(current);
        if (next.has(group)) next.delete(group); else next.add(group);
        return next;
      });
      if (change) setSelectedRevision(change);
    },
    onRevisionAction: (action, change) => revisionActionRef.current(action, change),
    onInFlight: taskId => onOpenTask?.(taskId),
  };
  const marksRef = useRef({ notes, savedHere, cards, active, inFlightMarks, evidence, compare, revisionView, selectedRevision, expandedGroups, revisionDisabled: deciding || Boolean(decisionLock) });
  marksRef.current = { notes, savedHere, cards, active, inFlightMarks, evidence, compare, revisionView, selectedRevision, expandedGroups, revisionDisabled: deciding || Boolean(decisionLock) };

  // Note counts and changed passages are stamped back onto the framed
  // document. Where each note sits is the unified matcher's call
  // (elementForNote): overlap, then quote, then nearest stamped passage,
  // with bib/generated/section notes placed by quote first -- so a
  // bibliography entry carries its badge even though it is unstamped.
  const lastMarkSync = useRef<{ doc: Document; signature: string } | null>(null);
  const syncMarks = useCallback(() => {
    const doc = frame.current?.contentDocument;
    if (!doc?.body) return;
    const { notes: current, savedHere: local, cards: allCards, active: activeId, inFlightMarks: flying, evidence: checked, compare, revisionView, selectedRevision, expandedGroups, revisionDisabled } = marksRef.current;
    const changed = compare ? allCards : [];
    // Repainting unwraps and recreates every word mark, so a sync whose
    // inputs are unchanged (width drags, scroll progress, delayed timers)
    // must leave the framed document's nodes exactly as they are. Local
    // saves anchored to a live element bypass the guard: element identity
    // is not part of the signature.
    const signature = local.some(entry => entry.element) ? '' : JSON.stringify({
      current, local, changed, activeId, flying, checked,
      revisionView, selectedRevision, expanded: [...expandedGroups], revisionDisabled,
      lang: document.documentElement.lang,
    });
    if (signature && lastMarkSync.current?.doc === doc && lastMarkSync.current.signature === signature) return;
    lastMarkSync.current = { doc, signature };
    // Word marks are repainted from scratch each sync: unwrap first so
    // removed notes leave nothing behind and marks never nest deeper
    // with every render.
    clearRevisions(doc);
    let wordMarksChanged = clearWordMarks(doc);
    const candidates = candidatesFor(doc);
    const placements = assignNotePlacements(current, candidates);
    const ambiguousNotes = new Set<string>();
    const byElement = new Map<Element, Annotation[]>();
    for (const [id, placement] of placements) {
      if (placement.ambiguous) ambiguousNotes.add(id);
      const note = current.find(item => item.id === id)!;
      byElement.set(placement.element, [...(byElement.get(placement.element) || []), note]);
    }
    const flightByElement = new Map<Element, InFlightMark>();
    for (const mark of flying) {
      const element = elementForNote(mark.note, candidates);
      if (element && !flightByElement.has(element)) flightByElement.set(element, mark);
    }
    const applyBadge = (element: Element, placed: Annotation[], anchor: HtmlAnchor | null) => {
      const extras = local.filter(entry => (entry.element && doc.contains(entry.element)
        ? entry.element === element
        : anchor !== null && entry.key === anchorKey(anchor))
        && !placed.some(note => note.quote === entry.quote));
      const count = placed.length + extras.length;
      // The marked words themselves carry the highlight; the element
      // keeps only the count badge and a faint wash. Notes that cannot
      // be placed on words (region, whole passage, quote not found)
      // keep the element bar, and an unplaced delete keeps its
      // whole-element strikethrough.
      const wordNotes: WordNote[] = [...placed,
        ...extras.map((entry, index) => ({ id: `local-${index}`, quote: entry.quote,
          textSpan: entry.textSpan, kind: entry.kind, group: entry.group }))];
      const wordPaint = wordNotes.length ? paintWordMarks(element, wordNotes, activeId, t('Approximate match'))
        : { painted: new Set<string>(), match: new Map<string, SpanMatchPrecision>() };
      const painted = wordPaint.painted;
      if (painted.size) wordMarksChanged = true;
      const elementLevel = wordNotes.some(note => !painted.has(note.id));
      const ambiguous = placed.some(note => ambiguousNotes.has(note.id))
        || wordNotes.some(note => wordPaint.match.get(note.id) === 'ambiguous');
      const approximate = !ambiguous && (placed.some(note => note.anchorPrecision && note.anchorPrecision !== 'exact')
        || wordNotes.some(note => {
          const precision = wordPaint.match.get(note.id);
          return precision === 'approximate' || precision === 'unplaced';
        }));
      element.classList.toggle('papilot-annotated', count > 0);
      element.classList.toggle('papilot-annotated-element', elementLevel);
      element.classList.toggle('papilot-annotated-approximate', approximate);
      element.classList.toggle('papilot-annotated-ambiguous', ambiguous);
      if (count > 0) element.setAttribute('data-papilot-notes', `\u270e ${count}`);
      else element.removeAttribute('data-papilot-notes');
      if (placed.length) element.setAttribute('data-papilot-note-ids',
        placed.map(note => encodeURIComponent(note.id)).join(' '));
      else element.removeAttribute('data-papilot-note-ids');
      element.classList.toggle('papilot-active',
        placed.some(note => note.id === activeId && !painted.has(note.id)));
      element.classList.toggle('papilot-deleted',
        wordNotes.some(note => note.kind === 'delete' && !painted.has(note.id)));
    };
    const applyFlight = (element: Element) => {
      const flight = flightByElement.get(element);
      element.classList.toggle('papilot-inflight', Boolean(flight));
      // The pill is a real button so only it opens the task; its label is
      // CSS content, keeping the passage's quoted text clean.
      let pill = element.querySelector(':scope > .papilot-inflight-tag') as HTMLButtonElement | null;
      if (!flight) { pill?.remove(); return; }
      if (!pill) {
        pill = doc.createElement('button');
        pill.type = 'button';
        pill.className = 'papilot-inflight-tag';
        element.prepend(pill);
      }
      pill.dataset.task = flight.taskId;
      pill.dataset.label = '\u25b6 ' + t('Review');
      pill.title = `${flight.title} \u00b7 ${flightStatus(flight)}`;
      pill.setAttribute('aria-label', `${t('Review')} \u00b7 ${flight.title} \u00b7 ${flightStatus(flight)}`);
    };
    const stamped = stampedAnchors(doc);
    for (const { element, anchor } of stamped) {
      applyBadge(element, byElement.get(element) || [], anchor);
      element.classList.toggle('papilot-changed',
        changed.some(card => cardMarksAnchor(card, anchor)));
      applyFlight(element);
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
    // Unstamped elements the matcher placed notes on (bibliography
    // entries, contents lines, the title block) get the same badge and
    // highlight; ones it no longer places anything on are cleared.
    const unstamped = new Set<Element>([
      ...byElement.keys(), ...flightByElement.keys(),
      ...local.map(entry => entry.element).filter((element): element is Element => Boolean(element && doc.contains(element))),
      ...doc.querySelectorAll('[data-papilot-note-ids],[data-papilot-notes],.papilot-inflight-tag'),
    ]);
    for (const element of unstamped) {
      const target = element.classList.contains('papilot-inflight-tag') ? element.parentElement : element;
      if (!target || target.matches('[data-papilot-file][data-papilot-lines]')) continue;
      applyBadge(target, byElement.get(target) || [], null);
      applyFlight(target);
    }
    // Word track-changes display: inline marks and margin controls inside the
    // framed document, grouped to one edited paragraph. Decisions still come
    // from the shared source change units.
    const anchors = stamped.map(item => item.anchor);
    if (compare) {
      paintRevisions(doc, {
        cards: changed, anchors, hosts: stamped.map(item => item.element),
        mode: revisionView.mode, layout: revisionView.layout,
        selected: selectedRevision, expanded: new Set(expandedGroups), sourcesExpanded: revisionView.sourcesExpanded, disabled: revisionDisabled,
        labels: {
          stage: t('Stage'), unstage: t('Unstage'), revert: t('Revert'),
          selectRevision: t('Select revision'), showChanges: t('Show changes'), hideChanges: t('Hide changes'),
          revisionControls: t('Revision controls'), deletedText: t('Deleted text'),
          before: t('Before'), after: t('After'),
          sourceChange: t('Source change'), sourceChangeTruncated: t('Source change (truncated)'),
          sourceChangesSummary: count => t('Source changes ({count})', { count }),
          showSourceChanges: t('Show source changes'), hideSourceChanges: t('Hide source changes'),
          noPreview: t('No text preview for this change.'),
          previewTruncated: t('Source preview truncated. Review the full change in Changes.'),
          sourceReasons: {
            binary: t('Binary change'),
            truncated: t('Change too large to preview'),
            structural: t('Layout or table change'),
            formula: t('Formula change'),
            command: t('Command-only change'),
            comment: t('Comment change'),
            layout: t('Whitespace-only change'),
            unlocated: t('Unplaced source change'),
          },
        },
      });
    }
    if (wordMarksChanged) findSegments.current = null;
  }, []);
  useEffect(() => { syncMarks(); }, [notes, savedHere, cards, shownKey, active, inFlightMarks, evidence, compare, revisionView, selectedRevision, expandedGroups, deciding, decisionLock, syncMarks]);
  useEffect(() => { browserStorage.setItem(REVISION_VIEW_STORAGE_KEY, JSON.stringify(revisionView)); }, [revisionView]);
  // Local save badges retire once the note list carries the note, and a
  // deleted note's badge goes with it instead of haunting the passage.
  useEffect(() => {
    setSavedHere(current => current.filter(entry => !notes.some(note => note.quote === entry.quote)));
  }, [notes]);
  useEffect(() => {
    if (dismissed && notes.some(note => note.id === dismissed.id)) setDismissed(null);
  }, [notes, dismissed]);

  const applyChangeState = useCallback((state: HtmlChangesState) => {
    setCards(state.units); setDecisionLock(state.decisionLock); setUndo(state.undo ?? null);
  }, []);
  const refreshCards = useCallback(async () => {
    const seq = ++cardsSeq.current;
    if (!compareRef.current || !loadChangesRef.current) {
      setCards(current => current.length ? [] : current); setDecisionLock(null); setUndo(null); return;
    }
    try {
      const state = await loadChangesRef.current();
      if (seq !== cardsSeq.current || !compareRef.current) return;
      applyChangeState(state);
    } catch (error) {
      if (seq === cardsSeq.current && compareRef.current) setMarkError(error instanceof Error ? error.message : String(error));
    }
  }, [applyChangeState]);
  const decide = async (action: 'accept' | 'unstage' | 'reject', chosen: HtmlChangeCard[]) => {
    if (!decideChangesRef.current || decidingRef.current || !chosen.length) return;
    decidingRef.current = true; setDeciding(true);
    const seq = ++cardsSeq.current;
    try {
      const state = await decideChangesRef.current(action, chosen);
      if (seq === cardsSeq.current && compareRef.current) applyChangeState(state);
    } catch (error) {
      if (seq === cardsSeq.current && compareRef.current) {
        setMarkError(error instanceof Error ? error.message : String(error)); void refreshCards();
      }
    } finally {
      const stale = seq !== cardsSeq.current;
      decidingRef.current = false; setDeciding(false);
      if (stale && compareRef.current) void refreshCards();
    }
  };
  const undoLast = async () => {
    if (!undoChangesRef.current || decidingRef.current || !undo) return;
    decidingRef.current = true; setDeciding(true);
    const seq = ++cardsSeq.current;
    try {
      const state = await undoChangesRef.current(undo.id);
      if (seq === cardsSeq.current && compareRef.current) applyChangeState(state);
    } catch (error) {
      if (seq === cardsSeq.current && compareRef.current) {
        setMarkError(error instanceof Error ? error.message : String(error)); void refreshCards();
      }
    } finally {
      const stale = seq !== cardsSeq.current;
      decidingRef.current = false; setDeciding(false);
      if (stale && compareRef.current) void refreshCards();
    }
  };
  revisionActionRef.current = (action, change) => {
    if (decisionLock || decidingRef.current) return;
    const card = cards.find(item => item.id === change);
    if (card) void decide(action, [card]);
  };
  const stepRevision = (direction: -1 | 1) => {
    if (!cards.length) return;
    const index = cards.findIndex(card => card.id === selectedRevision);
    const next = index < 0 ? (direction > 0 ? 0 : cards.length - 1) : Math.max(0, Math.min(cards.length - 1, index + direction));
    setSelectedRevision(cards[next]!.id);
  };
  useEffect(() => {
    if (!compare) { cardsSeq.current++; setCards([]); setDecisionLock(null); setUndo(null); setSelectedRevision(''); setExpandedGroups(new Set()); }
    if (!parked) void refreshCards();
  }, [compare, buildKey, parked, refreshCards]);
  useEffect(() => () => { cardsSeq.current++; }, []);
  useEffect(() => {
    if (!compare) return;
    if (selectedRevision && !cards.some(card => card.id === selectedRevision)) setSelectedRevision('');
  }, [compare, cards, selectedRevision]);

  const closeDraft = useCallback(() => {
    setDraft(null); setComment(''); setSaveError(''); setEditingNote(null);
  }, []);
  // Enter saves and includes the note in the task ('quote'); Escape or a
  // click outside saves without including it ('close'). Empty text is
  // discarded either way, and a locked sheet keeps its text, as the PDF
  // card does while busy.
  const saveDraft = async (action: 'quote' | 'close') => {
    // Several Escape paths can reach here in one tick; save once.
    if (!draft || !onAnnotate || savingRef.current || typelessPending.current?.current) return;
    const text = comment.trim();
    if (!text) { closeDraft(); return; }
    if (sheetLocked) return;
    savingRef.current = true;
    setSaving(true); setSaveError('');
    try {
      await onAnnotate(draft.quote, text, draft.anchor, shownKey,
        { ...(draft.kind ? { kind: draft.kind } : {}), ...(action === 'quote' ? { quote: true } : {}),
          ...(draft.textSpan ? { textSpan: draft.textSpan } : {}),
          anchorPrecision: draft.anchor.anchorPrecision ?? 'exact' });
      setSavedHere(current => [...current, { key: anchorKey(draft.anchor), quote: draft.quote, element: draft.element,
        textSpan: draft.textSpan, kind: draft.kind }]);
      closeDraft();
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally { savingRef.current = false; setSaving(false); }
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
  // The sheet lists the notes the unified matcher placed on the draft's
  // element(s) -- not every note overlapping a borrowed anchor, and
  // including a note placed here by quote or nearest-passage fallback.
  const draftNotes = useMemo(() => {
    if (!draft) return [];
    const doc = frame.current?.contentDocument;
    if (!doc?.body) return notes.filter(note => draft.noteIds?.includes(note.id));
    const candidates = candidatesFor(doc);
    const assigned = assignNotes(notes, candidates);
    const targets = (draft.elements?.length ? draft.elements : draft.element ? [draft.element] : [])
      .filter(element => doc.contains(element));
    if (!targets.length) {
      // A draft with no element (restored, or its document rebuilt) is
      // placed by the same matcher from its anchor and quote.
      const placed = elementForNote({ quote: draft.quote, anchorPrecision: draft.anchor.anchorPrecision,
        source: { file: draft.anchor.file, lines: draft.anchor.lines } }, candidates);
      if (placed) targets.push(placed);
    }
    return notes.filter(note => draft.noteIds?.includes(note.id)
      || targets.some(target => notesAtElement([note], assigned, target).length));
  }, [draft, notes]);

  useEffect(() => {
    if (parked) return;
    let cancelled = false, timer: ReturnType<typeof setTimeout> | undefined;
    const last = previous.current;
    let retryOnce = last.projectId === projectId && (last.retry !== retry
      || (last.buildStatus === 'building' && buildStatus === 'ready'));
    previous.current = { projectId, retry, buildStatus };
    let request: AbortController;
    const poll = async () => {
      request = new AbortController();
      try {
        const bypass = retryOnce;
        retryOnce = false;
        // A verdict about the paper itself is confirmed by one fresh query
        // before it becomes this view's answer (#50).
        const { state: next } = await queryHtmlReadiness(load, bypass, request.signal);
        if (cancelled) return;
        setLoadError(null);
        // Do not flash a provisional error while waiting for the terminal recheck.
        setState(buildStatus === 'building' && next.status === 'failed' ? null : next);
        setShownKey(next.status === 'ready' || next.status === 'building' ? next.key ?? '' : '');
        // Show any stale page immediately. A lost wake-up or an older server
        // falls back to polling. Only a fresh state response can change the key.
        if (next.status === 'building' && next.document) {
          timer = setTimeout(() => request.abort(), 5000);
          const wake = await waitForBuild(next.document, request.signal).catch(error => {
            if (classifyRequestError(error).kind === 'access') throw error;
            return null;
          });
          clearTimeout(timer);
          if (cancelled) return;
          if (wake?.recheck || request.signal.aborted) { void poll(); return; }
        }
        // A failed or unavailable conversion with a stale
        // cache entry retries slowly instead of hashing sources every 2s;
        // ready rechecks occasionally so external source edits refresh.
        const delay = next.status === 'building' ? 2000
          : next.status === 'ready' ? 30_000
          : next.stale ? 30_000
          // While the paper is still compiling, its finished build rechecks
          // this view; keep waiting instead of sitting on a failure.
          : buildStatus === 'building' ? 2000
          // Everything but a document that can never convert here can change
          // on its own (sources move, a converter or root document appears),
          // so the view keeps checking instead of settling on the verdict.
          : keepsChecking(next) ? 30_000 : 0;
        if (delay) timer = setTimeout(poll, delay);
      } catch (error) {
        if (cancelled) return;
        clearTimeout(timer);
        const failure = classifyRequestError(error);
        // Revoked access does not come back by asking again; the page has to
        // be reloaded. A transport failure is retried on its own.
        if (failure.kind === 'access') setShownKey('');
        setLoadError(failure);
        if (failure.kind !== 'access') timer = setTimeout(poll, 5000);
      }
    };
    void poll();
    return () => { cancelled = true; clearTimeout(timer); request.abort(); };
    // A new PDF build or an explicit retry asks the server again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, buildKey, buildStatus, retry, parked]);

  const htmlUnavailable = state && (state.status === 'failed' || state.status === 'unavailable' || state.status === 'unsupported');
  const htmlVersion = versionOverride ?? (htmlUnavailable ? undefined : htmlVersionState(state));
  useEffect(() => {
    if (!parked) onVersionStateChange?.(htmlVersion ?? null);
  }, [parked, htmlVersion, onVersionStateChange]);

  const onFrameLoad = () => {
    setOffer(null);
    applyToFrame();
    // Which anchors this document still holds can only be read once it loads.
    refreshRelocated();
    const note = locate ? notes.find(item => item.id === locate.id) : undefined;
    if (note) locateNote(note);
    else restorePlace();
    if (findOpen && query) runFind(query);
  };
  const applyToFrame = useCallback(() => {
    const doc = frame.current?.contentDocument;
    if (doc?.body) {
      prepareDocument(doc, sizeRef.current, () => handlersRef.current, () => frame.current);
      applyHtmlReadingWidth(doc, widthRef.current);
      doc.body.classList.toggle('papilot-region', toolRef.current === 'region');
      syncMarks();
      if (!doc.querySelector('[data-papilot-file]'))
        setJumpNotice(t('This part of the HTML view cannot be annotated yet. Switch to PDF to mark it.'));
      setOutline([...doc.querySelectorAll('h1,h2,h3,h4')].map((heading, index) => ({
        title: (heading.textContent || '').replace(/\s+/g, ' ').trim(),
        level: Number(heading.tagName[1]) - 1, page: index + 1, top: null, dest: index,
      })).filter(item => item.title));
      handlersRef.current.onScroll();
    }
  }, [syncMarks]);
  // Reflow in place, keeping the loaded document, its source spans and all
  // annotation ranges intact.
  useEffect(() => {
    const doc = frame.current?.contentDocument;
    if (!doc?.body) return;
    applyHtmlReadingWidth(doc, width);
    handlersRef.current.onScroll();
  }, [width]);

  const scrollFraction = () => {
    const el = frame.current?.contentDocument?.documentElement;
    if (!el) return 0;
    const max = el.scrollHeight - el.clientHeight;
    return max > 0 ? el.scrollTop / max : 0;
  };
  // Jumps shorter than a quarter screen are not history, as in the PDF;
  // adjacent stops within that distance coalesce, and the stack is capped.
  const jumpThreshold = () => {
    const el = frame.current?.contentDocument?.documentElement;
    if (!el) return 0.01;
    const max = el.scrollHeight - el.clientHeight;
    return max > 0 ? (0.25 * el.clientHeight) / max : 1;
  };
  const pushStop = (stack: number[], stop: number) => {
    const last = stack[stack.length - 1];
    if (last !== undefined && Math.abs(last - stop) <= jumpThreshold()) stack[stack.length - 1] = stop;
    else stack.push(stop);
    if (stack.length > 50) stack.splice(0, stack.length - 50);
  };
  const recordJump = (from: number, to: number): boolean => {
    if (Math.abs(to - from) <= jumpThreshold()) return false;
    pushStop(navStack.current.back, from);
    navStack.current.forward = [];
    setNavTick(v => v + 1);
    return true;
  };
  const cancelRestore = () => {
    restoringRef.current = false;
    restoreTimers.current.forEach(clearTimeout);
    restoreTimers.current = [];
  };
  const goFraction = (fraction: number, record = true) => {
    const el = frame.current?.contentDocument?.documentElement;
    if (!el) return;
    cancelRestore();
    if (record) recordJump(scrollFraction(), fraction);
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollTo({ top: fraction * Math.max(0, el.scrollHeight - el.clientHeight), behavior: reduced ? 'auto' : 'smooth' });
  };
  const goElement = (element: Element | null | undefined, align: 'center' | 'start' = 'center') => {
    if (!element) return;
    cancelRestore();
    const el = frame.current?.contentDocument?.documentElement;
    const max = el ? el.scrollHeight - el.clientHeight : 0;
    if (el && max > 0) {
      const rect = element.getBoundingClientRect();
      const centred = (el.scrollTop + rect.top + rect.height / 2 - el.clientHeight / 2) / max;
      recordJump(scrollFraction(), Math.min(1, Math.max(0, centred)));
    }
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    element.scrollIntoView({ block: align, behavior: reduced ? 'auto' : 'smooth' });
  };
  const travel = (direction: 'back' | 'forward') => {
    const from = direction === 'back' ? navStack.current.back : navStack.current.forward;
    const to = direction === 'back' ? navStack.current.forward : navStack.current.back;
    const current = scrollFraction(), threshold = jumpThreshold();
    let target: number | undefined;
    while (from.length) {
      const candidate = from.pop()!;
      if (Math.abs(candidate - current) > threshold) { target = candidate; break; }
    }
    setNavTick(v => v + 1);
    if (target === undefined) return;
    pushStop(to, current);
    goFraction(target, false);
  };
  const pageScroll = (direction: 1 | -1) => {
    const el = frame.current?.contentDocument?.documentElement;
    if (!el) return;
    cancelRestore();
    el.scrollBy({ top: direction * 0.9 * el.clientHeight });
  };
  const focusFrame = () => {
    frame.current?.contentWindow?.focus();
    if (!frame.current?.contentWindow) frame.current?.focus();
  };

  // Reading place, kept per project like the PDF's place: the scroll
  // fraction plus the nearest stamped passage at the top of the view, so a
  // rebuilt document (or a return visit) lands on the same passage even
  // when its length changed.
  const savePlaceNow = () => {
    if (restoringRef.current) return;
    const doc = frame.current?.contentDocument;
    // Never overwrite the place from the blank document shown while a
    // rebuilt reading view loads.
    if (!doc?.body || !doc.location.pathname.endsWith('/manuscript/html/content')) return;
    let anchor: HtmlAnchor | undefined, offset: number | undefined;
    for (const element of doc.querySelectorAll('[data-papilot-file][data-papilot-lines]')) {
      const rect = element.getBoundingClientRect();
      if (rect.top > 96) break;
      if (rect.height > 0 && rect.bottom > 0) {
        anchor = anchorOf(element) ?? undefined;
        // A passage can start below the top edge. Keep the signed distance
        // so adding or removing comparison cards does not shift it on each return.
        offset = -rect.top;
      }
    }
    savePlace(placeKey, { fraction: scrollFraction(), anchor, offset } satisfies HtmlPlace);
  };
  const scheduleSavePlace = () => {
    if (parkedRef.current) return;
    clearTimeout(placeTimer.current);
    placeTimer.current = setTimeout(savePlaceNow, 250);
  };
  const restorePlace = (retained = false) => {
    const saved = readPlace<HtmlPlace>(placeKey);
    const doc = frame.current?.contentDocument;
    if (!doc?.body || !saved || !Number.isFinite(saved.fraction) || saved.fraction < 0) return;
    const apply = () => {
      const el = doc.documentElement, max = Math.max(0, el.scrollHeight - el.clientHeight);
      let top = saved.fraction * max;
      if (saved.anchor && saved.fraction > 0) {
        const stamped = [...doc.querySelectorAll('[data-papilot-file][data-papilot-lines]')];
        const exact = stamped.find(element => {
          const anchor = anchorOf(element);
          return anchor?.file === saved.anchor!.file
            && anchor.lines[0] === saved.anchor!.lines[0] && anchor.lines[1] === saved.anchor!.lines[1];
        });
        const near = exact ?? stamped.find(element => {
          const anchor = anchorOf(element);
          return anchor && anchor.file === saved.anchor!.file && overlaps(anchor.lines, saved.anchor!.lines);
        });
        if (near) top = el.scrollTop + near.getBoundingClientRect().top + (saved.offset ?? 0);
      }
      el.scrollTop = Math.min(max, Math.max(0, top));
    };
    if (retained) { apply(); return; }
    // Images and fonts can still move the text after load; re-apply a few
    // times until the reader touches the view (which cancels the restore).
    cancelRestore();
    restoringRef.current = true;
    apply();
    for (const delay of [120, 400, 1000]) {
      restoreTimers.current.push(setTimeout(() => { if (restoringRef.current) apply(); }, delay));
    }
    restoreTimers.current.push(setTimeout(() => { restoringRef.current = false; }, 1200));
  };
  // Both HTML modes share one frame. Save the outgoing mode before the
  // incoming mode restores its position, including when switching via PDF.
  useLayoutEffect(() => {
    if (parked) return;
    restorePlace(true);
    return () => {
      clearTimeout(placeTimer.current);
      savePlaceNow();
      cancelRestore();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parked, placeKey]);
  useEffect(() => {
    if (!parked) return;
    setSpaceHand(false);
    setAnchorsOpen(false);
    setPeek(null);
    clearTimeout(peekLeave.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parked]);
  useEffect(() => {
    const hidden = () => { if (document.visibilityState === 'hidden' && !parkedRef.current) savePlaceNow(); };
    document.addEventListener('visibilitychange', hidden);
    return () => {
      document.removeEventListener('visibilitychange', hidden);
      clearTimeout(placeTimer.current);
      clearTimeout(peekLeave.current);
      cancelRestore();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [placeKey]);
  // Sidebar/library click: scroll the note's passage into view and flash it.
  const locateNote = useCallback((note: Annotation) => {
    const doc = frame.current?.contentDocument;
    if (!doc?.body) return;
    // The same element its badge sits on, however it was matched there.
    const placement = elementForNoteDetailed(note, candidatesFor(doc));
    setJumpNotice(noteMatchText(noteMatchPrecision(note, placement)));
    if (!placement) return;
    const element = placement.element;
    goElement(element);
    element.classList.add('papilot-active');
    setTimeout(() => syncMarks(), 1600);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncMarks]);
  useEffect(() => {
    if (parked || !locate) return;
    const note = notes.find(item => item.id === locate.id);
    if (note) locateNote(note);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locate, parked]);
  useEffect(() => {
    if (parked || !active) return;
    const note = notes.find(item => item.id === active);
    if (note) locateNote(note);
    // Only when the selection changes, not on every notes refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, parked]);
  // A suggestion selected elsewhere (sidebar, library) opens its card here,
  // like the active PDF suggestion card.
  useEffect(() => {
    if (!parked && active && suggestions.some(note => note.id === active)) setSuggestionId(active);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, parked]);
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
  // Escape closes the card (saving an open edit first); handleKey owns it
  // so focus inside the frame closes the card too, not just deselects.
  const closeSuggestion = () => {
    if (!suggestion) return;
    const close = () => { setSuggestionId(''); setEditingNote(null); onDeselect?.(); };
    if (editingNote?.id === suggestion.id) void saveEdit(suggestion, 'keep').then(close);
    else close();
  };
  // Arrow keys step through suggestions while the card is open, as on the
  // PDF. A keyboard module elsewhere can drive the same navigation by
  // dispatching window CustomEvent('papilot:html-suggestion-nav',
  // { detail: { direction: -1 | 1 } }); it is honoured only while the
  // suggestion card is open.
  useEffect(() => {
    if (!suggestion) return;
    const onKey = (event: KeyboardEvent) => {
      if (parkedRef.current || event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      const target = event.target as Element | null;
      if (target?.closest('input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="combobox"],[role="menu"],[role="listbox"]')) return;
      if (window.getSelection()?.isCollapsed === false) return;
      event.preventDefault(); event.stopPropagation();
      stepSuggestion(event.key === 'ArrowLeft' ? -1 : 1);
    };
    const onEvent = (event: Event) => {
      if (parkedRef.current) return;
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
  }, [suggestion, stepSuggestion]);
  // Escape while the sheet is open saves the draft, as the PDF card does,
  // wherever focus sits: the editor's own handler covers its textarea, this
  // covers the rest of the parent page, and handleKey covers the frame and
  // any other field. Layers above the sheet (image, anchors, wheel) still
  // step back first, in handleKey's order.
  useEffect(() => {
    if (!draft || zoom || peek || evidenceOpen || anchorsOpen || wheel) return;
    const onKey = (event: KeyboardEvent) => {
      if (parkedRef.current || event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      const target = event.target as Element | null;
      if (target?.closest('input,textarea,select,[contenteditable]')) return;
      event.preventDefault();
      void saveDraft('close');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // saveDraft reads the current draft/comment; rebind when they change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, comment, sheetLocked, saving, zoom, peek, evidenceOpen, anchorsOpen, wheel]);
  // The region tool owns touch drags inside the frame.
  useEffect(() => {
    frame.current?.contentDocument?.body?.classList.toggle('papilot-region', tool === 'region');
  }, [tool, shownKey]);

  // Find in the framed document, mirroring the PDF find bar: the text
  // nodes are read as one stream (html-find.ts), so a phrase split by
  // inline markup or running through a formula matches as it does in the
  // PDF text layer, and the count is matches, not passages. Matches paint
  // through the CSS Custom Highlight API, which leaves the document —
  // formulas included — untouched; where it is unavailable, matched text
  // outside maths and SVG is wrapped in <mark> instead.
  const clearFind = (doc: Document) => {
    const view = doc.defaultView as (Window & { CSS?: { highlights?: Map<string, unknown> } }) | null;
    view?.CSS?.highlights?.delete('papilot-find');
    view?.CSS?.highlights?.delete('papilot-find-current');
    let unwrapped = false;
    for (const mark of doc.querySelectorAll('mark.papilot-find')) {
      const parent = mark.parentNode;
      mark.replaceWith(doc.createTextNode(mark.textContent || ''));
      parent?.normalize();
      unwrapped = true;
    }
    // Unwrapping rebuilt the text nodes the cached segments point at.
    if (unwrapped) findSegments.current = null;
    findMarks.current = [];
  };
  const collectFindSegments = (doc: Document) => {
    if (findSegments.current?.doc === doc) return findSegments.current;
    const filter = doc.defaultView?.NodeFilter ?? NodeFilter;
    const blocks = new Set(['ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BR', 'DD', 'DETAILS', 'DIV', 'DL', 'DT',
      'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HR',
      'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'TD', 'TH', 'TR', 'UL']);
    const walker = doc.createTreeWalker(doc.body, filter.SHOW_ELEMENT | filter.SHOW_TEXT);
    const nodes: Text[] = [], segments: FindSegment[] = [];
    let breakBefore = false;
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (node.nodeType === 1) {
        const element = node as Element;
        if (blocks.has(element.tagName) || (element.tagName === 'math' && element.getAttribute('display') === 'block'))
          breakBefore = true;
        continue;
      }
      const parent = (node as Text).parentElement;
      // Script/style text is not reading matter; a formula's TeX annotation
      // and KaTeX's visual duplicate would double-count its text, and the
      // evidence badges are interface, not manuscript.
      if (!parent || parent.closest('script,style,noscript,textarea,annotation,.katex-html,.papilot-evidence-tag,.papilot-inflight-tag,mark.papilot-find'))
        continue;
      nodes.push(node as Text);
      segments.push({ text: node.nodeValue || '', breakBefore: breakBefore && segments.length > 0 });
      breakBefore = false;
    }
    findSegments.current = { doc, nodes, segments };
    return findSegments.current;
  };
  const paintFind = (doc: Document, ranges: Range[], current: number) => {
    const view = doc.defaultView as (Window & {
      CSS?: { highlights?: Map<string, unknown> };
      Highlight?: new (...ranges: Range[]) => { priority: number };
    }) | null;
    if (!view?.CSS?.highlights || !view.Highlight) return false;
    view.CSS.highlights.delete('papilot-find');
    view.CSS.highlights.delete('papilot-find-current');
    if (ranges.length) {
      const all = new view.Highlight(...ranges);
      all.priority = 0;
      view.CSS.highlights.set('papilot-find', all);
      const active = new view.Highlight(ranges[current]!);
      active.priority = 1;
      view.CSS.highlights.set('papilot-find-current', active);
    }
    return true;
  };
  // The <mark> fallback: wrap each matched segment from the end of the
  // document backwards so earlier offsets stay put, skipping segments
  // inside maths or SVG where a mark would break the rendering.
  const wrapFindMarks = (doc: Document, found: ReturnType<typeof findInSegments>,
    nodes: Text[], current: number) => {
    findMarks.current = found.map(() => []);
    const pieces = found.flatMap((match, index) => {
      const list: { index: number; node: Text; from: number; to: number }[] = [];
      for (let segment = match.startSegment; segment <= match.endSegment; segment++) {
        const node = nodes[segment]!;
        if (node.parentElement?.closest('math,svg')) continue;
        list.push({
          index, node,
          from: segment === match.startSegment ? match.startOffset : 0,
          to: segment === match.endSegment ? match.endOffset : (node.nodeValue || '').length,
        });
      }
      return list;
    }).filter(piece => piece.to > piece.from).reverse();
    for (const piece of pieces) {
      const range = doc.createRange();
      range.setStart(piece.node, piece.from);
      range.setEnd(piece.node, piece.to);
      const mark = doc.createElement('mark');
      mark.className = 'papilot-find' + (piece.index === current ? ' papilot-find-current' : '');
      try { range.surroundContents(mark); findMarks.current[piece.index]!.push(mark); } catch { /* A segment boundary moved; the count still stands. */ }
    }
  };
  const goRange = (range: Range) => {
    const el = frame.current?.contentDocument?.documentElement;
    if (!el) return;
    const rect = range.getBoundingClientRect();
    const max = Math.max(0, el.scrollHeight - el.clientHeight);
    if (!max) return;
    const centred = Math.min(1, Math.max(0,
      (el.scrollTop + rect.top + rect.height / 2 - el.clientHeight / 2) / max));
    const origin = findOrigin.current;
    if (!origin.recorded) {
      origin.from ??= scrollFraction();
      if (recordJump(origin.from, centred)) origin.recorded = true;
    }
    goFraction(centred, false);
  };
  const runFind = useCallback((text: string) => {
    setQuery(text);
    const doc = frame.current?.contentDocument;
    if (!doc?.body) { setMatches([]); setMatchIndex(0); return; }
    clearFind(doc);
    if (!text.trim()) { setMatches([]); setMatchIndex(0); return; }
    const { nodes, segments } = collectFindSegments(doc);
    const found = findInSegments(segments, text);
    const ranges = found.map(match => {
      const range = doc.createRange();
      range.setStart(nodes[match.startSegment]!, match.startOffset);
      range.setEnd(nodes[match.endSegment]!, match.endOffset);
      return range;
    });
    setMatches(ranges);
    if (!ranges.length) { setMatchIndex(0); return; }
    // Start at the first match at or below the top of the view, wrapping
    // to the first, as the PDF find starts from the current page.
    let index = ranges.findIndex(range => range.getBoundingClientRect().top >= -4);
    if (index < 0) index = 0;
    setMatchIndex(index);
    if (!paintFind(doc, ranges, index)) wrapFindMarks(doc, found, nodes, index);
    goRange(ranges[index]!);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const stepFind = (previous: boolean) => {
    if (!matches.length) return;
    const next = (matchIndex + (previous ? -1 : 1) + matches.length) % matches.length;
    const doc = frame.current?.contentDocument;
    if (doc && !paintFind(doc, matches, next))
      findMarks.current.forEach((marks, index) =>
        marks.forEach(mark => mark.classList.toggle('papilot-find-current', index === next)));
    setMatchIndex(next);
    goRange(matches[next]!);
  };
  const closeFind = () => {
    const doc = frame.current?.contentDocument;
    if (doc) clearFind(doc);
    findOrigin.current = { from: null, recorded: false };
    setFindOpen(false); setQuery(''); setMatches([]); setMatchIndex(0);
    focusFrame();
  };
  const openFind = () => {
    if (!findOpen) findOrigin.current = { from: null, recorded: false };
    setFindOpen(true);
    requestAnimationFrame(() => { findInput.current?.focus(); findInput.current?.select(); });
  };

  // Writes go through the shared list, re-read first so a change made in
  // the PDF view or another tab is never overwritten by a stale copy.
  const updateBookmarks = useCallback((change: (current: PdfAnchor[]) => PdfAnchor[]) => {
    const next = change(readPdfAnchors(place));
    savePdfAnchors(place, next);
    setBookmarks(next);
  }, [place]);
  useEffect(() => {
    const sync = () => setBookmarks(readPdfAnchors(place));
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && !event.key.endsWith(pdfAnchorsKey(place))) return;
      sync();
    };
    const offWrite = onBrowserStorageWrite(key => { if (key === pdfAnchorsKey(place)) sync(); });
    window.addEventListener('storage', onStorage);
    return () => { window.removeEventListener('storage', onStorage); offWrite(); };
  }, [place]);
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
  useEffect(() => {
    if (!compare || !selectedRevision) return;
    const card = cards.find(item => item.id === selectedRevision);
    const doc = frame.current?.contentDocument;
    if (!card || !doc) return;
    const marks = [...doc.querySelectorAll<HTMLElement>('[data-change]')].filter(element => element.dataset.change === selectedRevision);
    const target = marks.find(element => element.getClientRects().length > 0)
      ?? (elementForSource(card.file, card.lines, true) as HTMLElement | null);
    target?.scrollIntoView({ block: 'center' });
  }, [compare, selectedRevision, cards, elementForSource, shownKey]);
  const refreshRelocated = useCallback(() => {
    if (!frame.current?.contentDocument?.body) return;
    setRelocated(new Set(bookmarks
      .filter(bookmark => bookmark.source && elementForSource(bookmark.source.file, bookmark.source.lines))
      .map(bookmark => bookmark.id)));
  }, [bookmarks, elementForSource]);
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
    save: async () => {
      if (editingNote && suggestion && editingNote.id === suggestion.id) await saveEdit(suggestion, 'keep');
      if (draft && comment.trim()) { await saveDraft('close'); return !draftRef.current; }
      return true;
    },
    showSource: (file, line, end) => {
      const element = elementForSource(file, [line, Math.max(line, end ?? line)], true);
      if (!element) {
        // A place the reading view does not carry (a .bib entry, say)
        // must not fail silently.
        setJumpNotice(`${t('Source unavailable')}: ${file}:${line}`);
        return false;
      }
      setJumpNotice('');
      goElement(element);
      flash(element);
      return true;
    },
  }));
  const jumpBookmark = (bookmark: PdfAnchor) => {
    currentBookmark.current = bookmark.id;
    lastBookmarkRef.current = bookmarks.findIndex(item => item.id === bookmark.id);
    // Locate by source passage; without one (or when it is gone from the
    // document) the saved scroll fraction is the fallback, and a source
    // with neither lands on the nearest passage in its file.
    const element = bookmark.source ? elementForSource(bookmark.source.file, bookmark.source.lines) : null;
    if (element) { goElement(element); flash(element); }
    else if (bookmark.fraction !== undefined) goFraction(bookmark.fraction);
    else if (bookmark.source) {
      const near = elementForSource(bookmark.source.file, bookmark.source.lines, true);
      if (near) { goElement(near); flash(near); }
    }
  };
  const addBookmark = () => {
    if (!shownKey || !frame.current?.contentDocument?.body) { setJumpNotice(t('Contents will appear when the PDF is ready.')); return; }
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
    const bookmark: PdfAnchor = {
      id: bookmarkId(), name, fraction: scrollFraction(),
      ...(bound ? { source: { file: bound.file, lines: bound.lines, kind: bound.kind,
        ...(boundElement ? { quote: quoteOf(boundElement) } : {}) } } : {}),
    };
    currentBookmark.current = bookmark.id;
    lastBookmarkRef.current = bookmarks.length;
    updateBookmarks(current => [...current, bookmark]);
    anchorsFocus.current = anchorsId + '-' + bookmark.id;
    // The PDF opens the anchors panel on the new anchor; do the same so
    // the tap has visible effect instead of silently filing it away.
    showAnchors();
  };
  const removeBookmark = (bookmark: PdfAnchor) => {
    if (renaming?.id === bookmark.id) setRenaming(null);
    const index = bookmarks.findIndex(item => item.id === bookmark.id);
    const next = bookmarks[index + 1] || bookmarks[index - 1];
    anchorsFocus.current = anchorsOpen ? anchorsId + '-' + (next?.id ?? 'add')
      : next ? anchorsId + '-slot-' + next.id : anchorsId + '-quick-add';
    if (currentBookmark.current === bookmark.id) currentBookmark.current = null;
    if (lastBookmarkRef.current !== null && lastBookmarkRef.current >= index)
      lastBookmarkRef.current = lastBookmarkRef.current === index ? null : lastBookmarkRef.current - 1;
    updateBookmarks(current => current.filter(item => item.id !== bookmark.id));
  };
  const finishRename = (save = true) => {
    if (!renaming) return;
    if (save && renaming.name.trim())
      updateBookmarks(current => current.map(bookmark => bookmark.id === renaming.id ? { ...bookmark, name: renaming.name.trim() } : bookmark));
    anchorsFocus.current = anchorsId + '-' + renaming.id;
    setRenaming(null);
  };
  // Where an anchor sits in this document, as a scroll fraction: its source
  // passage when the document still holds it, else its saved fraction.
  const bookmarkPlace = (bookmark: PdfAnchor) => {
    const el = frame.current?.contentDocument?.documentElement;
    const element = bookmark.source ? elementForSource(bookmark.source.file, bookmark.source.lines) : null;
    if (el && element) {
      const max = Math.max(1, el.scrollHeight - el.clientHeight);
      return Math.min(1, Math.max(0, (el.scrollTop + element.getBoundingClientRect().top) / max));
    }
    return bookmark.fraction ?? 0;
  };
  // [ and ] step through the anchors in document order, wrapping, starting
  // from the last one visited or the nearest to the current place; the jump
  // itself is source-bound where the anchor carries a source.
  const travelBookmark = (direction: -1 | 1) => {
    if (!bookmarks.length) return;
    const places = bookmarks.map(bookmarkPlace);
    const order = bookmarks.map((_, index) => index)
      .sort((x, y) => places[x]! - places[y]!);
    const current = bookmarks.findIndex(bookmark => bookmark.id === currentBookmark.current);
    const last = current >= 0 ? current : lastBookmarkRef.current;
    let index: number;
    if (last !== null && bookmarks[last]) {
      const at = order.indexOf(last);
      index = order[(at + direction + order.length) % order.length]!;
    } else {
      const fraction = scrollFraction();
      const after = order.find(i => places[i]! > fraction + 0.001);
      const before = [...order].reverse().find(i => places[i]! < fraction - 0.001);
      index = (direction === 1 ? after ?? order[0] : before ?? order[order.length - 1])!;
    }
    lastBookmarkRef.current = index;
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
  const focusAnchors = () => {
    if (window.matchMedia('(max-width: 680px)').matches) { showAnchors(); return; }
    railRef.current?.expand();
    requestAnimationFrame(() => {
      document.getElementById(bookmarks.length ? anchorsId + '-slot-' + bookmarks[0]!.id : anchorsId + '-quick-add')?.focus();
    });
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

  // The same keyboard as the PDF view, whether focus is in the parent page
  // or inside the frame (whose keydown is forwarded here): tool keys,
  // number-key magic lock, Ctrl/⌘+F find, B/Shift+B and [ ] anchors,
  // Alt+arrows / ⌘[ ] jump history, arrows between notes of a kind, and
  // Space borrowing the hand. Escape steps back one layer at a time:
  // image, wheel, sheet, find, selection offer, lock, tool, note.
  const adjacentNote = (direction: -1 | 1): boolean => {
    const current = notes.find(note => note.id === active);
    if (!current || !onSelectNote || noteActions?.disabled) return false;
    const frameSelection = frame.current?.contentDocument?.getSelection();
    if (frameSelection && !frameSelection.isCollapsed) return false;
    if (window.getSelection() && !window.getSelection()!.isCollapsed) return false;
    const peers = notes.filter(note => Boolean(note.aiReview) === Boolean(current.aiReview))
      .sort((a, b) => (a.source?.file || '').localeCompare(b.source?.file || '')
        || (a.source?.lines[0] ?? 0) - (b.source?.lines[0] ?? 0)
        || a.page - b.page || a.rect[1] - b.rect[1] || a.createdAt - b.createdAt);
    const next = peers[peers.findIndex(note => note.id === current.id) + direction];
    if (!next) return false;
    onSelectNote(next);
    return true;
  };
  const handleKey = (event: KeyboardEvent, source: 'parent' | 'frame'): boolean => {
    if (parkedRef.current || event.defaultPrevented || event.isComposing || event.keyCode === 229) return false;
    const target = event.target instanceof Element ? event.target : null;
    const typing = Boolean(target?.closest(
      'input,textarea,select,[contenteditable]:not([contenteditable="false"])'));
    const modal = Boolean(zoom || wheel || draft || showRevisions || evidenceOpen);
    if (source === 'parent') {
      const inside = Boolean(target && rootRef.current?.contains(target));
      const neutral = !target || target === document.body || target === document.documentElement;
      if (!inside && !neutral && !((modal || suggestion) && event.key === 'Escape')) return false;
      // Ctrl/⌘+F with neutral focus belongs to the last view touched.
      if (neutral && !inside && !ownedRef.current && isFindShortcut(event)) return false;
    }
    if (isFindShortcut(event)) {
      if (modal) return true;
      if (typing && target !== findInput.current) return false;
      openFind();
      return true;
    }
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'g'
      && findOpen && !modal && (!typing || target === findInput.current)) {
      stepFind(event.shiftKey);
      return true;
    }
    // Undo/redo never reaches the parent from inside the frame.
    if (source === 'frame' && (event.metaKey || event.ctrlKey) && !event.altKey && history && !typing && !modal) {
      const key = event.key.toLowerCase();
      if (key === 'z') { if (event.shiftKey) history.redo(); else history.undo(); return true; }
      if (key === 'y' && event.ctrlKey && !event.metaKey) { history.redo(); return true; }
    }
    const mac = /Mac|iPhone|iPad/.test(navigator.platform);
    const direction = pdfHistoryShortcutDirection(event, mac);
    if (direction && !typing && !modal) { travel(direction); return true; }
    if (event.key === 'Escape') {
      if (typing && !modal && !findOpen) return false;
      if (zoom) { setZoom(null); focusFrame(); }
      else if (peek) setPeek(null);
      else if (evidenceOpen) setEvidenceOpen(null);
      else if (anchorsOpen) closeAnchors(true);
      else if (wheel) { setWheel(null); focusFrame(); }
      // Escape saves the open draft (empty text discards), as on the PDF,
      // even when focus has left the sheet for the frame or another field.
      else if (draft) { void saveDraft('close'); focusFrame(); }
      else if (showRevisions) { setShowRevisions(false); focusFrame(); }
      else if (selectedRevision) setSelectedRevision('');
      else if (findOpen) closeFind();
      else if (offer) setOffer(null);
      // The suggestion card closes before Escape unlocks the magic pen or
      // returns to Select, wherever focus sits.
      else if (suggestion) closeSuggestion();
      else if (locked !== null) setLocked(null);
      else if (tool !== 'select') chooseTool('select');
      else if (active) onDeselect?.();
      else return false;
      return true;
    }
    if (typing) return false;
    if (compareRef.current && cards.length && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
      && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      stepRevision(event.key === 'ArrowDown' ? 1 : -1);
      return true;
    }
    const key = event.key.toLowerCase();
    const ours = event.key === ' ' || event.key === 'ArrowLeft' || event.key === 'ArrowRight'
      || key === 'b' || key === '[' || key === ']'
      || /^[0-9]$/.test(event.key) || Boolean(TOOL_KEYS[key]);
    if (modal) return ours;
    if (event.metaKey || event.ctrlKey || event.altKey) return false;
    cancelRestore();
    if (event.key === ' ') {
      // Space on a button or link keeps its native meaning.
      if (target?.closest('button,a,[role="button"]')) return false;
      if (toolRef.current === 'hand' && !spaceHandRef.current) {
        pageScroll(event.shiftKey ? -1 : 1);
        return true;
      }
      if (!event.repeat && !spaceHandRef.current) {
        spaceUsedRef.current = false;
        setSpaceHand(true);
      }
      return true;
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      if (event.shiftKey) return false;
      return adjacentNote(event.key === 'ArrowLeft' ? -1 : 1);
    }
    if (key === 'b' && onAnnotate) {
      if (event.shiftKey) { railRef.current?.expand(); addBookmark(); } else focusAnchors();
      return true;
    }
    if ((key === '[' || key === ']') && !event.shiftKey && onAnnotate) {
      travelBookmark(key === '[' ? -1 : 1);
      return true;
    }
    if (event.shiftKey || !onAnnotate) return false;
    if (/^[0-9]$/.test(event.key)) { digitKey(Number(event.key)); return true; }
    const next = TOOL_KEYS[key];
    if (next) { pickToolKey(next); return true; }
    return false;
  };
  const handleKeyUp = (event: KeyboardEvent): boolean => {
    if (parkedRef.current) return false;
    if (event.key !== ' ' || !spaceHandRef.current) return false;
    setSpaceHand(false);
    spaceEndedRef.current = Date.now();
    // A tap pages 0.9 of a screen; a drag with the borrowed hand does not.
    if (!spaceUsedRef.current && !zoom && !wheel && !draft && !showRevisions)
      pageScroll(event.shiftKey ? -1 : 1);
    return true;
  };
  lateRef.current = { handleKey, handleKeyUp, goElement, goFraction, travel, scheduleSavePlace, cancelRestore };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (lateRef.current.handleKey(event, 'parent')) event.preventDefault();
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (lateRef.current.handleKeyUp(event)) event.preventDefault();
    };
    const onBlur = () => setSpaceHand(false);
    const remember = (event: Event) => {
      ownedRef.current = Boolean(rootRef.current?.contains(event.target as Node));
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    document.addEventListener('pointerdown', remember, true);
    document.addEventListener('focusin', remember, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('pointerdown', remember, true);
      document.removeEventListener('focusin', remember, true);
    };
  }, []);

  // The borrowed hand shows its cursor in the frame while Space is held.
  useEffect(() => {
    frame.current?.contentDocument?.body?.classList.toggle('papilot-hand', spaceHand);
  }, [spaceHand, shownKey]);
  // Text size and theme reach into the frame without reloading it.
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
  const stepSize = (direction: 1 | -1) => {
    const index = SIZES.indexOf(size);
    setSize(SIZES[Math.min(SIZES.length - 1, Math.max(0, index + direction))]!);
  };

  const noteText = (note: Annotation) => note.kind === 'delete' ? markText(note)
    : note.comment || (note.group ? t('Highlighted in {group}', { group: groupName(note.group) }) : note.quote);
  const noteMatchHint = (note: Annotation) => {
    const doc = frame.current?.contentDocument;
    if (!doc?.body) return '';
    return noteMatchText(noteMatchPrecision(note, elementForNoteDetailed(note, candidatesFor(doc))));
  };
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
  // A compile still running may yet produce what the HTML view needs: wait
  // for it to finish, then recheck the same document once it is ready.
  const compiling = buildStatus === 'building';
  // The five states stay apart (#50): pending conversion, stale output,
  // transport error, revoked access and the converter's terminal verdict.
  const issue = classifyHtmlIssue({ state, failure: loadError, shownKey, compiling });
  const blocked = Boolean(issue);
  const banner = shownKey && status === 'building'
    ? state?.stale ? t('Showing an earlier version while the reading view updates.') : t('Updating the HTML reading view…')
    // A finished conversion keeps its place on screen while the server cannot
    // be reached; the banner says why it is not being refreshed.
    : shownKey && loadError?.kind === 'transport' ? t('Check your connection and try again.')
    : '';
  const issueTitle = !issue ? ''
    : issue.kind === 'transport' ? t('The HTML reading view cannot be reached.')
    : issue.kind === 'access' ? t('This paper is no longer available.')
    : issue.kind === 'terminal' ? t('The HTML reading view could not be built.')
    : status === 'unavailable' ? t('HTML reading is not available for this document.')
    : state?.reason === 'no-document' ? t('This paper has no root document to convert to HTML yet.')
    : t('HTML reading is not supported for this document.');
  // The cause travels with the title: a #72 report for a conversion verdict,
  // the server's own words otherwise, and for an unreachable server the
  // reason the request failed. A pending root document needs no report — the
  // title says what is missing, and the reader can ask again.
  const issueBody = !issue ? null
    : issue.kind === 'unsupported' && state?.reason === 'no-document' ? null
    : issue.kind === 'transport'
      ? <><p role="alert">{t('Check your connection and try again.')}</p>{issue.message && <p className="inline-error">{issue.message}</p>}</>
      : issue.kind === 'access' ? <p role="alert">{issue.message}</p>
      : issue.report ? <ErrorReportView report={issue.report} />
      : <p role="alert">{errorText(issue.message)}</p>;
  // Asking again means different things per state: a conversion verdict is
  // retried as a conversion, an unreachable server is simply re-queried, and
  // revoked access is not retried as conversion at all.
  const retryConversion = () => { setLoadError(null); setState(null); setRetry(value => value + 1); };
  const refresh = () => { setLoadError(null); setRetry(value => value + 1); };

  const bookmarkStale = (bookmark: PdfAnchor) =>
    Boolean(bookmark.source && relocated && !relocated.has(bookmark.id));
  const bookmarkNote = (bookmark: PdfAnchor) => bookmarkStale(bookmark)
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
          <span className="pdf-anchor-page" aria-hidden="true">{bookmark.fraction !== undefined ? Math.round(bookmark.fraction * 100) + '%' : '—'}</span>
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
  const stagedCount = cards.filter(card => card.decision === 'accepted').length;
  const selectedIndex = cards.findIndex(card => card.id === selectedRevision);
  const revisionModeLabel = revisionView.mode === 'all' ? t('All Markup') : revisionView.mode === 'simple' ? t('Simple Markup') : revisionView.mode === 'original' ? t('Original') : t('Side-by-side');
  const revisionLayoutLabel = revisionView.layout === 'inline' ? t('Inline') : t('Balloons');

  return <div ref={rootRef} className="html-reading"
    onMouseDown={event => { if (event.button === 3 || event.button === 4) event.preventDefault(); }}
    onMouseUp={event => {
      if (event.button === 3 || event.button === 4) {
        event.preventDefault();
        travel(event.button === 3 ? 'back' : 'forward');
      }
    }}>
    {parked ? <div className="pdf-toolbar-stub" aria-hidden="true"/> : <div className="pdf-toolbar manuscript-lead" role="toolbar" aria-label={t('HTML reading controls')}>
      {lead}
      <PdfContents outline={outline} section={outline.findIndex(item => item.dest === section)} ready={Boolean(shownKey)} showPage={false}
        onSelect={item => goElement(frame.current?.contentDocument?.querySelectorAll('h1,h2,h3,h4')[item.dest as number], 'start')}/>
      <PdfHistoryControls canBack={navStack.current.back.length > 0} canForward={navStack.current.forward.length > 0}
        onBack={() => travel('back')} onForward={() => travel('forward')}/>
      <div className="pdf-toolbar-spacer"/>
      <span className="html-reading-progress" aria-hidden="true">{Math.round(progress * 100)}%</span>
      <button type="button" className={'icon-button' + (width === 'full' ? ' active' : '')} aria-label={t('Fit width')} title={t('Fit width')} aria-pressed={width === 'full'} onClick={toggleHtmlReadingWidth}><Icon name="crop" size={16}/></button>
      <PdfFindButton open={findOpen} onClick={() => { if (findOpen) closeFind(); else openFind(); }}/>
      <div className="html-reading-size" role="group" aria-label={t('Text size')}>
        <button type="button" aria-label={t('Smaller text')} title={t('Smaller text')} disabled={size === SIZES[0]} onClick={() => stepSize(-1)}>A−</button>
        <button type="button" aria-label={t('Larger text')} title={t('Larger text')} disabled={size === SIZES[SIZES.length - 1]} onClick={() => stepSize(1)}>A+</button>
      </div>
      {suggestions.length > 0 && <button type="button" className="pdf-suggestion-trigger" aria-label={t('AI suggestions')} title={t('AI suggestions')}
        aria-pressed={Boolean(suggestion)} disabled={sheetLocked}
        onClick={() => {
          if (suggestion) { setSuggestionId(''); setEditingNote(null); onDeselect?.(); return; }
          const note = suggestions.find(item => item.id === active) || suggestions[0]!;
          setSuggestionId(note.id); onSelectNote?.(note); locateNote(note);
        }}>
        <Icon name="spark" size={15}/><span>{suggestions.length}</span></button>}
      {tools}
    </div>}
    {!parked && findOpen && <PdfFind inputRef={findInput} query={query}
      matches={{ current: matches.length ? matchIndex + 1 : 0, total: matches.length }}
      notFound={query.trim().length >= 1 && !matches.length}
      onQuery={runFind} onNext={stepFind} onClose={closeFind}/>}
    {lockedStamp && <div className="stamp-lock html-reading-lock" role="status"><Icon name="toolMagic" size={14}/><span>{t('Magic pen: {name}', { name: lockedStamp.label })}</span><button type="button" onClick={() => setLocked(null)} title={t('Unlock (Esc)')} aria-label={t('Unlock quick note')}><Icon name="close" size={12}/></button></div>}
    {markError && <div className="pdf-suggestion-undo html-reading-toast" role="alert">{markError}<button type="button" onClick={() => setMarkError('')}>{t('Close')}</button></div>}
    {jumpNotice && <div className="pdf-suggestion-undo html-reading-toast" role="status">{jumpNotice}<button type="button" onClick={() => setJumpNotice('')}>{t('Close')}</button></div>}
    {dismissed && <div className="pdf-suggestion-undo html-reading-toast" role="status">{dismissed.aiReview ? t('Suggestion ignored.') : t('Note deleted.')}<button type="button" disabled={sheetLocked} onClick={() => { const note = dismissed; void noteActions?.restore(note).then(() => setDismissed(null)).catch(error => setMarkError(error instanceof Error ? error.message : String(error))); }}>{t('Undo')}</button><button type="button" onClick={() => setDismissed(null)}>{t('Close')}</button></div>}
    {banner && <div className="manuscript-note html-reading-banner" role="status" data-version-state={htmlVersion}>
      <span>{banner}</span>
    </div>}
    {compare && <div className="html-revision-bar" data-compact={compactRevisionBar && !revisionBarOpen ? 'true' : undefined} role="group" aria-label={t('Revision display')}>
      {compactRevisionBar && !revisionBarOpen ? <div className="html-revision-summary">
        <span className="html-revision-summary-mode">{revisionModeLabel}{revisionView.mode === 'all' ? ` \u00b7 ${revisionLayoutLabel}` : ''}</span>
        <span className="html-revision-staged" aria-live="polite">{t('{staged} of {total} staged', { staged: stagedCount, total: cards.length })}</span>
        <button type="button" className="html-revision-toggle" aria-expanded={false} onClick={() => setRevisionBarOpen(true)}>{t('Revision options')}</button>
      </div> : <>
      <div className="html-revision-modes" role="group" aria-label={t('Revision display mode')}>
        {(['original', 'simple', 'all', 'side'] as const).map(mode => <button key={mode} type="button"
          className={'html-revision-mode' + (revisionView.mode === mode ? ' active' : '')} aria-pressed={revisionView.mode === mode}
          onClick={() => setRevisionView(current => ({ ...current, mode }))}>
          {t(mode === 'all' ? 'All Markup' : mode === 'simple' ? 'Simple Markup' : mode === 'original' ? 'Original' : 'Side-by-side')}
        </button>)}
      </div>
      {revisionView.mode === 'all' && <div className="html-revision-layout" role="group" aria-label={t('Revision layout')}>
        {(['inline', 'balloons'] as const).map(layout => <button key={layout} type="button"
          className={'html-revision-layout-button' + (revisionView.layout === layout ? ' active' : '')} aria-pressed={revisionView.layout === layout}
          onClick={() => setRevisionView(current => ({ ...current, layout }))}>
          {t(layout === 'inline' ? 'Inline' : 'Balloons')}
        </button>)}
      </div>}
      {revisionView.mode === 'side' && <div className="html-revision-sideby" aria-label={t('Revision display')}>
        <span className="html-revision-side before">{t('Before')}</span>
        <span className="html-revision-side after">{t('After')}</span>
      </div>}
      <div className="html-revision-nav" role="group" aria-label={t('Revision navigation')}>
        <button type="button" className="button ghost compact" disabled={!cards.length} onClick={() => stepRevision(-1)}>{t('Previous revision')}</button>
        <button type="button" className="button ghost compact" disabled={!cards.length} onClick={() => stepRevision(1)}>{t('Next revision')}</button>
        <span className="html-revision-count" aria-live="polite">{selectedIndex >= 0 ? t('Revision {current} of {total}', { current: selectedIndex + 1, total: cards.length }) : t('{total} revisions', { total: cards.length })}</span>
        {decisionLock && <span className="html-revision-lock">{decisionLock}</span>}
      </div>
      <div className="html-revision-actions" role="group" aria-label={t('Revision decisions')}>
        <span className="html-revision-staged" aria-live="polite">{t('{staged} of {total} staged', { staged: stagedCount, total: cards.length })}</span>
        <button type="button" className="button ghost compact" disabled={deciding || Boolean(decisionLock) || !cards.some(card => card.decision === 'pending')}
          onClick={() => void decide('accept', cards.filter(card => card.decision === 'pending'))}>{t('Stage all')}</button>
        <button type="button" className="button ghost compact" disabled={deciding || Boolean(decisionLock) || !cards.length}
          onClick={() => void decide('reject', cards)}>{t('Revert all')}</button>
        {undo && <button type="button" className="button ghost compact" disabled={deciding} onClick={() => void undoLast()}>{t('Undo revert')}</button>}
        <button type="button" className="button ghost compact" aria-expanded={showRevisions} onClick={() => setShowRevisions(current => !current)}>
          {t('Revisions')}{cards.length > 0 && <span className="notes-count" aria-hidden="true">{cards.length}</span>}
        </button>
      </div>
      {compactRevisionBar && <button type="button" className="html-revision-toggle" aria-expanded={true} onClick={() => setRevisionBarOpen(false)}>{t('Hide revision options')}</button>}
      </>}
    </div>}
    {shownKey && !blocked ? <div className="pdf-body html-reading-body">
        {!parked && onAnnotate && <PdfToolRail controller={railRef} tool={spaceHand ? 'hand' : tool} onTool={pickToolKey} group={group} onGroup={onGroupChange}
          disabled={markingDisabled} editing={Boolean(draft)} stamps={stamps} locked={locked} onLock={lockSlot}
          history={history} sourceTool={Boolean(onSource)}
          anchors={anchorsRail}/>}
        <div className="html-reading-stage">
          <iframe ref={frame} className="html-reading-frame" title={t('HTML reading view')}
          sandbox="allow-same-origin"
          src={`/api/projects/${encodeURIComponent(projectId)}/manuscript/html/content?key=${encodeURIComponent(shownKey)}`}
          onLoad={onFrameLoad}/>
          {!parked && <ReadingWidthHandles frame={frame} width={width}/>}
        </div>
      </div>
      : blocked && issue ? <div className="review-placeholder" data-html-issue={issue.kind}>
          <div className="placeholder-icon"><Icon name="alert" size={22}/></div>
          <h2>{issueTitle}</h2>
          {issueBody}
          <div className="html-reading-actions">
            {(issue.kind === 'terminal' || (issue.kind === 'unsupported' && issue.retryable)) &&
              <button type="button" className="button" onClick={retryConversion}>{t('Try building again')}</button>}
            {issue.kind === 'transport' && <button type="button" className="button" onClick={refresh}>{t('Refresh')}</button>}
            {issue.kind === 'access' && <button type="button" className="button" onClick={() => window.location.reload()}>{t('Reload page')}</button>}
            <button type="button" className="button" onClick={onBackToPdf}>{t('Back to PDF')}</button>
          </div>
        </div>
      : <div className="review-placeholder">
          <div className="placeholder-icon"><span className="spinner large"/></div>
          <h2 role="status">{t('Preparing the HTML reading view…')}</h2>
        </div>}
    {offer && !draft && <button type="button" className="html-reading-offer"
      style={{ left: Math.min(Math.max(offer.x, 56), window.innerWidth - 56), top: Math.max(offer.y - 44, 8) }}
      onClick={() => openDraft({ anchor: offer.anchor, quote: offer.quote, element: offer.element,
        ...(offer.textSpan ? { textSpan: offer.textSpan } : {}),
        ...(tool === 'point' ? { kind: 'point' as const } : {}) })}>
      {t('Add note')}</button>}
    {draft && <div className="html-reading-scrim" aria-hidden="true"
      onClick={() => void saveDraft('close')}/>}
    {draft && <section className="html-reading-sheet" role="dialog" aria-label={t('Annotate')}>
      <blockquote className="html-reading-quote">{draft.quote}</blockquote>
      {draftNotes.length > 0 && <div className="html-reading-existing">
        <strong>{t('My notes')}</strong>
        <ul>{draftNotes.map(note => <li key={note.id} className={note.id === active ? 'active' : undefined}>
          <span className="html-reading-note-number" aria-hidden="true">{noteNumber(note)}</span>
          {editingNote?.id === note.id ? noteEditForm(note)
            : <><span className="html-reading-note-text">{stampChip(note)}{noteText(note)}
              {noteMatchHint(note) && <small className="html-reading-note-match">{noteMatchHint(note)}</small>}</span>{noteTools(note)}</>}
        </li>)}</ul>
      </div>}
      <HtmlNoteInput key={draft.opened} value={comment} disabled={sheetLocked || saving} pendingRef={typelessPending}
        onChange={setComment} onEnter={() => void saveDraft('quote')} onEscape={() => void saveDraft('close')}/>
      {saveError && <p className="inline-error" role="alert">{saveError}</p>}
      <div className="html-reading-sheet-actions">
        {onViewInPdf && <button type="button" className="button ghost compact"
          onClick={() => { const anchor = draft.anchor; void saveDraft('close').then(() => onViewInPdf(anchor)); }}>{t('View in PDF')}</button>}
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
          onClick={closeSuggestion}><Icon name="close" size={16}/></button>
      </div>
      {suggestion.quote && <blockquote className="html-reading-quote">{suggestion.quote}</blockquote>}
      {editingNote?.id === suggestion.id ? noteEditForm(suggestion)
        : <p className="html-reading-suggestion-text">{noteText(suggestion)}</p>}
      {noteMatchHint(suggestion) && <p className="html-reading-note-match" role="status">{noteMatchHint(suggestion)}</p>}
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
    {compare && showRevisions && <>
      <div className="html-reading-scrim" aria-hidden="true" onClick={() => setShowRevisions(false)}/>
      <section className="html-reading-sheet html-reading-revisions" role="dialog" aria-label={t('Revisions')}>
        <div className="html-reading-cards-head">
          <div className="html-reading-cards-title">
            <strong>{t('Revisions')}</strong>
            <span className="html-reading-card-count">{t('{staged} of {total} staged', { staged: stagedCount, total: cards.length })}</span>
          </div>
          <button type="button" className="icon-button" aria-label={t('Close')} onClick={() => setShowRevisions(false)}><Icon name="close" size={16}/></button>
        </div>
        {decisionLock && <p className="html-reading-card-lock">{decisionLock}</p>}
        <div className="html-reading-card-list">
          {cards.map(card => {
            const segments = rawDiffSegments(card.before, card.after);
            return <article key={card.id + card.signature} className={'html-reading-card' + (card.id === selectedRevision ? ' selected' : '')} data-change={card.id} data-decision={card.decision}
              onClick={() => setSelectedRevision(card.id)}>
              <header>
                <span className="html-reading-card-jump">{card.file}:{card.lines[0]}{card.lines[1] > card.lines[0] ? `-${card.lines[1]}` : ''}</span>
                <span className="html-reading-card-tags">
                  <span className={'html-reading-card-decision ' + card.decision}>{card.decision === 'accepted' ? t('Staged') : t('Unstaged')}</span>
                </span>
              </header>
              <pre className="html-reading-card-source">
                {segments.length ? segments.map((segment, index) => segment.added
                  ? <ins key={index}>{segment.text}</ins>
                  : segment.removed ? <del key={index}>{segment.text}</del> : <span key={index}>{segment.text}</span>)
                  : <span>{t('No text preview for this change.')}</span>}
              </pre>
              <div className="html-reading-card-actions">
                {card.decision === 'accepted'
                  ? <button type="button" className="button ghost compact" disabled={deciding || Boolean(decisionLock)} onClick={event => { event.stopPropagation(); void decide('unstage', [card]); }}>{t('Unstage')}</button>
                  : <button type="button" className="button compact html-reading-save" disabled={deciding || Boolean(decisionLock)} onClick={event => { event.stopPropagation(); void decide('accept', [card]); }}>{t('Stage')}</button>}
                <button type="button" className="button ghost compact" disabled={deciding || Boolean(decisionLock)} onClick={event => { event.stopPropagation(); void decide('reject', [card]); }}>{t('Revert')}</button>
              </div>
            </article>;
          })}
          {!cards.length && <p className="html-reading-card-lock">{t('No uncommitted changes.')}</p>}
        </div>
        <div className="html-reading-sheet-actions">
          <button type="button" className="button ghost compact" disabled={deciding || Boolean(decisionLock) || !cards.some(card => card.decision === 'pending')}
            onClick={() => void decide('accept', cards.filter(card => card.decision === 'pending'))}>{t('Stage all')}</button>
          <button type="button" className="button ghost compact" disabled={deciding || Boolean(decisionLock) || !cards.length}
            onClick={() => void decide('reject', cards)}>{t('Revert all')}</button>
          {undo && <button type="button" className="button ghost compact" disabled={deciding}
            onClick={() => void undoLast()}>{t('Undo revert')}</button>}
          <span className="pdf-toolbar-spacer"/>
          <button type="button" className="button compact html-reading-save"
            onClick={() => { setShowRevisions(false); onOpenChanges?.(); }}>{t('Review in Changes')}</button>
        </div>
      </section>
    </>}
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
      readOnly={disabled} placeholder={t('Add a comment…')} aria-label={t('Add a comment…')}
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
