import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from "pdfjs-dist";
type TextContent = Awaited<ReturnType<PDFPageProxy["getTextContent"]>>;
import type { PageColumnLayout, Strip } from "../types.ts";
import { indexDoc, indexOrder, pageText, type IndexableDoc } from "./compare-index.ts";
import { t } from "./i18n.ts";
import { StripMarks } from "./PdfStrip.tsx";
import { CMapData } from "./FullPaper.tsx";
import { alignPages, BAR_HEIGHT, BAR_SPACING, freeSlot, locator, pageReferences, scope, type PagePair, type PlacedChange } from "./paper.ts";
import { fullPaperReader } from "./full-paper-reader.ts";
import type { PdfReaderCrop } from "./pdf-reader.ts";

const markingActive = () => {
  const tool = document.documentElement.dataset.reviewTool;
  return Boolean(tool && tool !== "select");
};
const markAtPoint = (page: HTMLElement, x: number, y: number) =>
  Array.from(page.querySelectorAll<HTMLElement>(".compare-mark[data-stop]")).find((mark) => {
    const r = mark.getBoundingClientRect();
    return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  }) ?? null;

// Both versions of the paper, whole, side by side: the old version's pages
// on the left and the new version's on the right, paired page by page, with
// a blank page where one version has pages the other has not. Each change is
// marked where it prints, removed words red on the left page and added words
// green on the right, by laying the change's own comparison crops over the
// pages, and the change being reviewed shaded over exactly its lines. Nothing
// cuts through a page: a column between the two has a bar level with each
// change, with its number; a click there, or on the change on either page,
// selects it and opens its decisions.
// Each page has its own size: an appendix may be landscape.
interface Doc extends IndexableDoc<TextContent> { pdf: PDFDocumentProxy; width: number; height: number; sizes: { width: number; height: number }[] }
type Side = "before" | "after";
// A change's crops on one page, in PDF points.
interface Placed { index: number; strip: Strip; page: number }

async function open(url: string, signal: AbortSignal, tasks: ReturnType<typeof pdfjs.getDocument>[], resource?: (url: string) => Promise<string>): Promise<Doc> {
  if (resource) url = await resource(url);
  signal.throwIfAborted();
  const task = pdfjs.getDocument({ url, enableXfa: false, BinaryDataFactory: CMapData });
  tasks.push(task);
  const pdf = await task.promise;
  const labels = await pdf.getPageLabels().catch(() => null);
  // Geometry is needed for mixed portrait/landscape rows, but not their text.
  const sizes: Doc["sizes"] = [];
  for (let start = 0; start < pdf.numPages; start += 4) {
    signal.throwIfAborted();
    const batch = Array.from({ length: Math.min(4, pdf.numPages - start) }, async (_, offset) => {
      const page = await pdf.getPage(start + offset + 1);
      const { width, height } = page.getViewport({ scale: 1 });
      return { width, height };
    });
    sizes.push(...await Promise.all(batch));
  }
  return { pdf, ...sizes[0], labels, sizes, contents: new Map(), words: Array(pdf.numPages).fill(null) };
}

function place(doc: Doc, changes: PlacedChange[], side: Side, pageColumns?: readonly PageColumnLayout[]): Placed[] {
  const refs = pageReferences(changes, side, pageColumns);
  const find = locator(doc.pdf.numPages, doc.labels, refs), placed: Placed[] = [];
  for (const { block, index } of changes) {
    // An unchanged passage that only moved or reflowed has nothing to mark.
    if (block.identical) continue;
    for (const strip of block[side]) {
      if (strip.top === undefined) continue;
      const page = find(strip);
      if (page >= 0) placed.push({ index, strip, page });
    }
  }
  return placed;
}

type Extent = { page: number; top: number; bottom: number };
// The span of a change's bar in the row pairing old page b with new page a,
// or null when its bar is in another row: one bar per change, in the row of
// its new lines, or of its old ones for a deletion, covering its lines on
// both pages of that row.
function barSpan(index: number, b: number | null, a: number | null, oldLines: Map<number, Extent>, newLines: Map<number, Extent>) {
  const left = oldLines.get(index), right = newLines.get(index),
    l = left && left.page === b ? left : null, r = right && right.page === a ? right : null;
  if (right ? !r : !l) return null;
  return { top: Math.min(l?.top ?? 1, r?.top ?? 1), bottom: Math.max(l?.bottom ?? 0, r?.bottom ?? 0) };
}

// Where each change prints on both versions' pages, and its bar's extent.
function layout(docs: { before: Doc; after: Doc }, changes: PlacedChange[], pairs: PagePair[], pageColumns?: readonly PageColumnLayout[]) {
  const old = place(docs.before, changes, "before"), next = place(docs.after, changes, "after", pageColumns);
  // Each change's lines on a page, as a share of the page's height: where
  // its bar in the middle column runs.
  const extents = (list: Placed[], doc: Doc) => {
    const found = new Map<number, { page: number; top: number; bottom: number }>();
    for (const { index, strip, page } of list) {
      const height = doc.sizes[page].height, [, y0, , y1] = scope(strip), top = (strip.top! + y0) / height, bottom = (strip.top! + y1) / height, extent = found.get(index);
      if (!extent) found.set(index, { page, top, bottom });
      else if (extent.page === page) { extent.top = Math.min(extent.top, top); extent.bottom = Math.max(extent.bottom, bottom); }
    }
    return found;
  };
  const oldLines = extents(old, docs.before), newLines = extents(next, docs.after);
  // A change with nothing to mark on the pages, such as an edit that prints
  // the same, still has its bar: just below the change before it, as the
  // full paper shows it after that change, or at the top of the first page.
  let previous: { page: number; top: number; bottom: number; lines: typeof newLines } | null = null;
  for (const { index } of changes) {
    const placedLines = newLines.get(index) ? newLines : oldLines.get(index) ? oldLines : null;
    if (placedLines) { const extent = placedLines.get(index)!; previous = { page: extent.page, top: extent.top, bottom: extent.bottom, lines: placedLines }; continue; }
    const lines: typeof newLines = previous?.lines ?? newLines, page: number = previous?.page ?? 0,
      // The bars the column draws in this page's row, as it draws them.
      [b, a] = pairs.find(([b, a]) => (lines === oldLines ? b : a) === page) ?? (lines === oldLines ? [page, null] : [null, page]),
      taken = [...new Set([...oldLines.keys(), ...newLines.keys()])].flatMap((other) => barSpan(other, b, a, oldLines, newLines) ?? []),
      top = freeSlot(taken, previous ? previous.bottom + BAR_SPACING : 0.03), bottom = top + BAR_HEIGHT;
    lines.set(index, { page, top, bottom });
    previous = { page, top, bottom, lines };
  }
  return { old, next, oldLines, newLines };
}

export function ComparePages({ active, restorePlace = true, before, after, beforeSvg, afterSvg, resource, files, changes, pageColumns, current, states, controls, onSelect, onDeselected, scrollRoot, readingPlace, crop, onCrop, onReady, onUnavailable }: {
  /** False while the full paper is shown: both PDFs stay loaded, their pages
   *  are not rendered. */
  active: boolean;
  /** False when the review opens at a change rather than where it was read. */
  restorePlace?: boolean;
  before: string;
  after: string;
  /** Optional per-page vector SVG URL templates (`{page}` = 0-based page index)
   *  so side-by-side pages render with vector crispness at any zoom or DPI. */
  beforeSvg?: string;
  afterSvg?: string;
  /** A host's own way to load the PDFs, as for the full paper. */
  resource?: (url: string) => Promise<string>;
  /** Where the changes' comparison crops are. */
  files: string;
  changes: PlacedChange[];
  pageColumns?: readonly PageColumnLayout[];
  current: number;
  /** Each change's decision state, for its marks. */
  states: (index: number) => string;
  /** The decisions of the change being reviewed. */
  controls: (index: number) => ReactNode;
  onSelect: (index: number) => void;
  /** Whether no change is selected, so that shortcuts decide nothing. */
  onDeselected?: (deselected: boolean) => void;
  scrollRoot: RefObject<HTMLElement | null>;
  /** Where the reading place is kept. */
  readingPlace: string;
  /** Optional normalized margin crop `[left, top, right, bottom]` applied to both pages. */
  crop?: PdfReaderCrop;
  onCrop?: (crop: PdfReaderCrop) => void;
  /** The pages exist; `restored` when the reading place was restored. */
  onReady: (restored: boolean) => void;
  onUnavailable: () => void;
}) {
  const [loaded, setDocs] = useState<{ before: Doc; after: Doc; urls: string[]; resource: typeof resource } | null>(null), [error, setError] = useState(""),
    [visiblePages, setVisiblePages] = useState<ReadonlySet<string>>(() => new Set()),
    ready = useRef(onReady), unavailable = useRef(onUnavailable), box = useRef<HTMLDivElement>(null);
  const docs = loaded?.urls[0] === before && loaded.urls[1] === after && loaded.resource === resource ? loaded : null;
  const [indexed, setIndexed] = useState<typeof docs>(null);
  const complete = docs !== null && indexed === docs;
  const priority = useRef({ changes, pageColumns, current });
  priority.current = { changes, pageColumns, current };
  ready.current = onReady; unavailable.current = onUnavailable;
  // The change whose decisions are open. A click on its bar again, a click
  // elsewhere or Escape deselects it: its shade and decisions go until a
  // change is selected again, by a click or by moving through the review.
  const [panel, setPanel] = useState<number | null>(null), [deselected, setDeselected] = useState(false);
  // Moving on, by the keyboard or after a decision, keeps the decisions open
  // for the next change when they were open.
  useEffect(() => { setDeselected(false); setPanel((open) => open === null ? null : current); }, [current]);
  const deselect = () => { setPanel(null); setDeselected(true); };
  const shown = deselected ? -1 : current;
  const told = useRef(onDeselected); told.current = onDeselected;
  useLayoutEffect(() => { told.current?.(active && (!complete || deselected)); }, [active, complete, deselected]);
  useEffect(() => () => told.current?.(false), []);
  useEffect(() => {
    if (shown < 0 || !active) return;
    // Only a click on the pages away from any change deselects: the bar,
    // the change map and dialogs keep the change.
    const outside = (event: PointerEvent) => {
      if (markingActive()) return;
      const target = event.target as Element | null;
      if (target?.closest(".review-note-tag, .review-select-menu, .review-comment, .review-region-capture, .review-point-capture")) return;
      if (!box.current?.contains(target) || target?.closest(".compare-panel, .compare-bar, .compare-mark")) return;
      const pageEl = target?.closest<HTMLElement>(".compare-page");
      if (pageEl && markAtPoint(pageEl, event.clientX, event.clientY)) return;
      deselect();
    };
    // Escape first closes what is open over the review: a dialog, the help
    // or a comment being written.
    const escape = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.isContentEditable || target?.closest("input, textarea, select, .papilot-inline-comment")) return;
      if (event.key === "Escape" && !event.defaultPrevented && !document.querySelector("dialog[open], .help-backdrop, .composer, .papilot-inline-comment")) deselect();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); };
  }, [shown, active]);
  const choose = (index: number) => { if (!complete) return; onSelect(index); setDeselected(false); setPanel(index); };
  // The browser does not fetch or open the old PDF until the view is shown;
  // the server may still pre-compile it in the background.
  const [wanted, setWanted] = useState(active);
  useEffect(() => { if (active) setWanted(true); }, [active]);
  useEffect(() => {
    if (!wanted) return;
    const controller = new AbortController();
    const tasks: ReturnType<typeof pdfjs.getDocument>[] = [];
    setDocs(null); setIndexed(null); setPanel(null); setDeselected(false); setError("");
    Promise.all([open(before, controller.signal, tasks, resource), open(after, controller.signal, tasks, resource)]).then(
      ([old, next]) => { if (!controller.signal.aborted) setDocs({ before: old, after: next, urls: [before, after], resource }); },
      (failure: Error) => { if (controller.signal.aborted) return; setError(failure.message); unavailable.current(); },
    );
    return () => { controller.abort(); tasks.forEach((task) => void task.destroy()); };
  }, [before, after, resource, wanted]);
  // Start when the asynchronous open publishes the documents, even for stable props.
  // Replacing the change list only changes placement, never the PDF text.
  useEffect(() => {
    if (!docs || !active || complete) return;
    const controller = new AbortController();
    const { changes, pageColumns, current } = priority.current;
    const run = (side: Side) => indexDoc(docs[side], indexOrder(docs[side], changes, side, pageColumns, current), controller.signal);
    void Promise.all([run("before"), run("after")]).then(() => {
      if (!controller.signal.aborted) setIndexed(docs);
    });
    return () => controller.abort();
  }, [docs, active, complete]);
  // Retain the painted text layers and reader when indexing confirms the
  // provisional rows. Replacing them would clear an in-progress selection.
  const provisional = useMemo(() => {
    if (!docs) return null;
    const { before, after } = docs;
    return Array.from({ length: Math.max(before.pdf.numPages, after.pdf.numPages) }, (_, i): PagePair =>
      [i < before.pdf.numPages ? i : null, i < after.pdf.numPages ? i : null]);
  }, [docs]);
  const pairs = useMemo(() => {
    if (!docs || !complete || !provisional) return provisional;
    const { before, after } = docs;
    const aligned = alignPages(before.words.map(words => words ?? []), after.words.map(words => words ?? []));
    return aligned.length === provisional.length && aligned.every(([b, a], i) => b === provisional[i][0] && a === provisional[i][1])
      ? provisional : aligned;
  }, [docs, complete, provisional]);
  const readerRef = useRef<ReturnType<typeof fullPaperReader> | null>(null);
  const cropRef = useRef(crop); cropRef.current = crop;
  const onCropRef = useRef(onCrop); onCropRef.current = onCrop;
  const cropKey = crop ? crop.join(",") : "";
  useEffect(() => {
    if (!docs || !active || !box.current) {
      setVisiblePages(new Set());
      return;
    }
    const container = box.current;
    const stopPaint = paint(container, docs, scrollRoot.current, { before: beforeSvg, after: afterSvg });
    if (typeof IntersectionObserver !== "function") {
      const all = new Set<string>();
      container.querySelectorAll<HTMLElement>(".compare-page[data-page]").forEach((el) => {
        if (el.dataset.side && el.dataset.page) all.add(`${el.dataset.side}:${el.dataset.page}`);
      });
      setVisiblePages(all);
      return stopPaint;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        setVisiblePages((prev) => {
          let next: Set<string> | null = null;
          for (const entry of entries) {
            const el = entry.target as HTMLElement;
            const key = `${el.dataset.side}:${el.dataset.page}`;
            if (entry.isIntersecting) {
              if (!prev.has(key)) {
                next ??= new Set(prev);
                next.add(key);
              }
            } else if (prev.has(key)) {
              next ??= new Set(prev);
              next.delete(key);
            }
          }
          return next ?? prev;
        });
      },
      { root: scrollRoot.current, rootMargin: "100% 0px" },
    );
    container.querySelectorAll<HTMLElement>(".compare-page[data-page]").forEach((el) => observer.observe(el));
    return () => {
      observer.disconnect();
      stopPaint();
    };
  }, [docs, pairs, scrollRoot, active, beforeSvg, afterSvg]);
  // The workspace's page, outline, zoom and find controls read the new
  // version's pages, as in the full paper; fit to width fits both versions.
  useLayoutEffect(() => {
    if (!docs || !active) return;
    const reader = fullPaperReader(box.current!, scrollRoot.current!, docs.after.pdf, readingPlace, restorePlace, undefined, { crop: cropRef.current, onCrop: (next) => onCropRef.current?.(next) });
    readerRef.current = reader;
    ready.current(reader.restored);
    return () => { readerRef.current = null; reader.dispose(); };
  }, [docs, pairs, readingPlace, scrollRoot, active, restorePlace]);
  useLayoutEffect(() => { readerRef.current?.setCrop(cropRef.current); }, [cropKey]);
  // The pages are paired once per pair of PDFs, and the changes placed once
  // per round: a click re-renders the view without either.
  const marks = useMemo(() => docs && pairs && layout(docs, changes, pairs, pageColumns), [docs, changes, pairs, pageColumns]);
  if (!active) return null;
  if (error) return <p className="empty" role="alert">{error}</p>;
  // Not the full paper's loading status: the review stays shown meanwhile.
  if (!docs) return <div className="compare-status" role="status"><div className="pulse" /><span>{t("Opening both versions…")}</span></div>;
  const { old, next, oldLines, newLines } = marks!, rows = pairs!;
  const cropped = Boolean(crop && (crop[0] > 0 || crop[1] > 0 || crop[2] < 1 || crop[3] < 1));
  const cw = cropped && crop ? Math.max(0.01, crop[2] - crop[0]) : 1;
  const ch = cropped && crop ? Math.max(0.01, crop[3] - crop[1]) : 1;
  const innerStyle: CSSProperties | undefined = cropped && crop ? {
    left: `${(-crop[0] / cw) * 100}%`,
    top: `${(-crop[1] / ch) * 100}%`,
    width: `${100 / cw}%`,
    height: `${100 / ch}%`,
    right: "auto",
    bottom: "auto",
    ["--papilot-crop-left" as string]: `${crop[0] * 100}%`,
    ["--papilot-crop-top" as string]: `${crop[1] * 100}%`,
  } : undefined;
  const page = (side: Side, doc: Doc, number: number | null, placed: Placed[]) => {
    if (number === null) return <div className="compare-page compare-blank" style={{ aspectRatio: `${doc.width * cw} / ${doc.height * ch}` }} aria-hidden="true" />;
    const { width, height } = doc.sizes[number], pageLabel = doc.labels?.[number] ?? String(number + 1);
    return (
      <div className="compare-page" data-side={side} data-page={number} data-page-label={pageLabel} data-cropped={cropped || undefined}
        style={{ aspectRatio: `${width * cw} / ${height * ch}` }}
        data-reader-page={side === "after" ? number : undefined} data-pdf-width={width} data-pdf-height={height}
        aria-label={`${side === "before" ? t("Before") : t("After")} · ${t("p. {pages}", { pages: pageLabel })}`}
        onClick={(event) => {
          if (markingActive()) return;
          const target = event.target as Element | null;
          if (target?.closest(".review-note-tag, .review-select-menu, .review-comment, button, a, input, textarea")) return;
          if (window.getSelection()?.isCollapsed === false) return;
          const hit = markAtPoint(event.currentTarget, event.clientX, event.clientY);
          if (hit?.dataset.stop !== undefined) choose(Number(hit.dataset.stop));
        }}>
        <div className="compare-page-inner" style={innerStyle}>
        {side === "after" && (
          // The whole page, for the reader's place and the find marks.
          <div className="paper-slice compare-reading" data-left={0} data-right={width} data-top={0} data-bottom={height}
            data-pdf-top={0} data-pdf-bottom={height} data-reading-anchor={`${number}:0`} />
        )}
        {placed.filter((item) => item.page === number).map(({ index, strip }) => (
          <div key={`${index}:${strip.page}:${strip.top}:${strip.src}`} className={`compare-mark${index === shown ? " current" : ""}`} data-stop={index} data-state={states(index)} data-side={side}
            style={{
              left: `${((strip.left ?? 0) / width) * 100}%`, top: `${(strip.top! / height) * 100}%`,
              width: `${(strip.width / width) * 100}%`, height: `${(strip.height / height) * 100}%`,
            }}>
            {strip.src && visiblePages.has(`${side}:${number}`) && <img src={files + strip.src} alt="" decoding="async" draggable={false} />}
            <StripMarks image={strip} />
            {(() => {
              // A light shade over exactly the change's lines.
              const [x0, y0, x1, y1] = scope(strip);
              return <div className="compare-shade" style={{
                left: `${(x0 / strip.width) * 100}%`, top: `${(y0 / strip.height) * 100}%`,
                width: `${((x1 - x0) / strip.width) * 100}%`, height: `${((y1 - y0) / strip.height) * 100}%`,
              }} />;
            })()}
          </div>
        ))}
        </div>
      </div>
    );
  };
  // The middle column: a bar level with each change's lines, with its number
  // above. A click on it opens the change's decisions under the bar, in the
  // column, so nothing covers the pages.
  const gutter = (b: number | null, a: number | null) => (
    <div className="compare-gutter">
      {changes.flatMap(({ index, block }) => {
        const span = barSpan(index, b, a, oldLines, newLines);
        if (!span) return [];
        const rawTop = cropped && crop ? (span.top - crop[1]) / ch : span.top,
          rawBottom = cropped && crop ? (span.bottom - crop[1]) / ch : span.bottom,
          top = Math.max(0, Math.min(1, rawTop)),
          bottom = Math.max(top, Math.min(1, rawBottom)),
          open = complete && panel === index && index === shown;
        return [
          <div key={index} className={`compare-spot${index === shown ? " current" : ""}`} data-stop={index} data-units={block.units.join(" ")} data-state={states(index)}
            style={{ top: `${top * 100}%`, height: `${(bottom - top) * 100}%` }}>
            <button type="button" className="compare-bar" disabled={!complete} aria-label={t("Change {n}", { n: index + 1 })} aria-current={index === shown || undefined}
              aria-expanded={open} onClick={() => open ? deselect() : choose(index)}>
              <span className="compare-index">{index + 1}</span>
            </button>
            {open && <div className="compare-panel">{controls(index)}</div>}
          </div>,
        ];
      })}
    </div>
  );
  return (
    <div className="compare" ref={box} aria-busy={!complete}>
      {!complete && <div className="compare-pairing"><span role="status">{t("Pairing pages…")}</span></div>}
      {rows.map(([b, a], i) => (
        <div className="compare-row" key={`${b}:${a}:${i}`}>
          {page("before", docs.before, b, old)}
          {gutter(b, a)}
          {page("after", docs.after, a, next)}
        </div>
      ))}
    </div>
  );
}

// Paints each page (vector SVG when served, with high-DPI canvas fallback,
// plus selectable pdf.js text layer) while it is within about a screen of the
// viewport, and frees them further away, so a long thesis scrolls like a short paper.
function paint(container: HTMLElement, docs: { before: Doc; after: Doc }, root: HTMLElement | null, svg?: { before?: string; after?: string }) {
  const alive = new Map<HTMLElement, { canvas?: HTMLCanvasElement; img?: HTMLImageElement; layer?: HTMLElement; task?: RenderTask }>(),
    svgFailed = new Set<string>();
  let stopped = false;
  const hostOf = (element: HTMLElement) => element.querySelector<HTMLElement>(":scope > .compare-page-inner") ?? element;
  const release = (element: HTMLElement) => {
    const entry = alive.get(element);
    alive.delete(element);
    entry?.task?.cancel();
    entry?.layer?.remove();
    entry?.img?.remove();
    const host = hostOf(element);
    // A canvas or SVG painted before a resize is freed too, though its entry went.
    host.querySelectorAll<HTMLCanvasElement>(":scope > canvas").forEach((canvas) => { canvas.remove(); canvas.width = canvas.height = 0; });
    host.querySelectorAll(":scope > img.compare-page-svg").forEach((img) => img.remove());
    host.querySelectorAll(":scope > .textLayer").forEach((layer) => layer.remove());
  };
  const draw = async (element: HTMLElement) => {
    const entry: { canvas?: HTMLCanvasElement; img?: HTMLImageElement; layer?: HTMLElement; task?: RenderTask } = {};
    alive.set(element, entry);
    try {
      const side = element.dataset.side as Side, pageIndex = Number(element.dataset.page),
        pageKey = `${side}:${pageIndex}`,
        doc = side === "before" ? docs.before : docs.after,
        host = hostOf(element),
        cssWidth = host.clientWidth || element.clientWidth,
        svgTemplate = side === "before" ? svg?.before : svg?.after,
        svgUrl = svgTemplate && !svgFailed.has(pageKey) ? svgTemplate.replace("{page}", String(pageIndex)) : "";
      if (svgUrl) {
        const existing = host.querySelector<HTMLImageElement>(":scope > img.compare-page-svg");
        if (existing && existing.getAttribute("src") === svgUrl) {
          entry.img = existing;
        } else {
          const img = document.createElement("img");
          img.className = "compare-page-svg";
          img.alt = "";
          img.draggable = false;
          img.decoding = "async";
          img.src = svgUrl;
          img.onerror = () => {
            if (stopped) return;
            svgFailed.add(pageKey);
            img.remove();
            if (alive.get(element)?.img === img) {
              alive.delete(element);
              void draw(element);
            }
          };
          host.querySelectorAll(":scope > img.compare-page-svg").forEach((old) => old.remove());
          host.querySelectorAll<HTMLCanvasElement>(":scope > canvas").forEach((old) => { old.remove(); old.width = old.height = 0; });
          entry.img = img;
          host.prepend(img);
        }
      }
      const page = await doc.pdf.getPage(pageIndex + 1);
      if (stopped || alive.get(element) !== entry) return;
      const size = page.getViewport({ scale: 1 });
      if (!svgUrl) {
        // Side-by-side pages are half-width; enforce a sharp minimum backing
        // resolution so 1x displays and browser/app zoom stay crisp.
        const dpr = Math.max(window.devicePixelRatio || 1, 1),
          targetPixels = Math.min(4096, Math.max(cssWidth * dpr, cssWidth * 2, 1200)),
          scale = Math.min(4, targetPixels / size.width),
          viewport = page.getViewport({ scale }), canvas = document.createElement("canvas");
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        entry.task = page.render({ canvas, viewport });
        await entry.task.promise;
        if (stopped || alive.get(element) !== entry) { canvas.width = canvas.height = 0; return; }
        host.querySelectorAll<HTMLCanvasElement>(":scope > canvas").forEach((old) => { old.remove(); old.width = old.height = 0; });
        entry.canvas = canvas;
        host.prepend(canvas);
      }
      // Paint selectable words over the page so text selection, annotations and
      // reference copying work identically on both versions.
      const live = () => !stopped && alive.get(element) === entry;
      try {
        const content = await pageText(doc.contents, pageIndex, page);
        if (!live()) return;
        const textScale = cssWidth / size.width,
          textViewport = page.getViewport({ scale: textScale }),
          layer = document.createElement("div");
        layer.className = "textLayer";
        layer.style.setProperty("--total-scale-factor", String(textScale));
        await new pdfjs.TextLayer({ textContentSource: content, container: layer, viewport: textViewport }).render();
        if (!live()) return;
        const end = document.createElement("div");
        end.className = "endOfContent";
        layer.append(end);
        layer.addEventListener("pointerdown", () => layer.classList.add("selecting"));
        host.querySelectorAll(":scope > .textLayer").forEach((old) => old.remove());
        entry.layer = layer;
        host.append(layer);
      } catch (failure) {
        if (live()) console.error(failure);
      }
    } catch (failure) {
      if (!stopped && (failure as Error)?.name !== "RenderingCancelledException") console.error(failure);
      if (alive.get(element) === entry) alive.delete(element);
    }
  };
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const element = entry.target as HTMLElement;
      if (entry.isIntersecting) { if (!alive.has(element)) void draw(element); }
      else release(element);
    }
  }, { root, rootMargin: "1000px 0px" });
  const pages = () => container.querySelectorAll<HTMLElement>(".compare-page:not(.compare-blank)");
  pages().forEach((element) => observer.observe(element));
  const selected = () => container.querySelectorAll(".textLayer.selecting").forEach((layer) => layer.classList.remove("selecting"));
  document.addEventListener("pointerup", selected);
  // A wider column, crop change or display-scale change needs a rescaled text layer
  // (and a sharper canvas when falling back from SVG).
  const firstInner = () => container.querySelector<HTMLElement>(".compare-page:not(.compare-blank) > .compare-page-inner");
  let width = container.clientWidth, innerWidth = firstInner()?.clientWidth ?? 0;
  const triggerRepaint = () => {
    for (const element of [...alive.keys()]) { alive.get(element)?.task?.cancel(); alive.delete(element); }
    pages().forEach((element) => { observer.unobserve(element); observer.observe(element); });
  };
  const repaint = () => {
    const nextInner = firstInner()?.clientWidth ?? 0;
    if (Math.abs(container.clientWidth - width) < 1 && Math.abs(nextInner - innerWidth) < 1) return;
    width = container.clientWidth; innerWidth = nextInner;
    triggerRepaint();
  };
  const resized = new ResizeObserver(repaint);
  resized.observe(container);
  const sample = firstInner();
  if (sample) resized.observe(sample);
  // Re-render fallback canvases when browser/Electron zoom or monitor DPR changes.
  let dprQuery: MediaQueryList | null = null;
  const watchDpr = () => {
    dprQuery?.removeEventListener("change", onDprChange);
    dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    dprQuery.addEventListener("change", onDprChange);
  };
  const onDprChange = () => { watchDpr(); triggerRepaint(); };
  watchDpr();
  return () => {
    stopped = true;
    observer.disconnect(); resized.disconnect();
    dprQuery?.removeEventListener("change", onDprChange);
    document.removeEventListener("pointerup", selected);
    pages().forEach(release);
    for (const element of [...alive.keys()]) release(element);
  };
}
