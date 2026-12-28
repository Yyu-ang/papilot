import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from "pdfjs-dist";
type TextContent = Awaited<ReturnType<PDFPageProxy["getTextContent"]>>;
import worker from "./pdf-worker.ts?worker&url";
import type { ChangeBlock, PageColumnLayout, Rect } from "../types.ts";
import { t } from "./i18n.ts";
import { blockReadableInCrop, carveContext, inferSpanning, inferTwoColumns, locator, minColumnHostWidth, pageReferences, paperPlan, resolvePageColumns, stripReadableInCrop, type Cut, type PageBand, type PlacedChange } from "./paper.ts";
import { cMapData } from "./pdf-cmaps.ts";
import { fullPaperReader } from './full-paper-reader.ts';
import type { PdfReaderCrop } from './pdf-reader.ts';
import { CompilationErrors } from './CompilationErrors.tsx';

// Built assets share one folder, and a host such as Papilot serves the viewer
// under its own prefix: find the worker and CMaps next to this chunk, not at /assets.
const besideChunk = (url: string) =>
  import.meta.env.DEV ? url : new URL(url.split("/").pop()!, import.meta.url).href;
pdfjs.GlobalWorkerOptions.workerSrc = besideChunk(worker);
export const CMapData = cMapData(
  import.meta.glob<string>("../../node_modules/pdfjs-dist/cmaps/*.bcmap", {
    eager: true,
    import: "default",
    query: "?url&no-inline",
  }),
  besideChunk,
);

// The whole paper with its changes in place: the new PDF's pages, opened up
// where a change's new lines are, and that change shown there as in the
// changes view, old lines above new. Pages are painted only near the
// viewport, so a long thesis scrolls like a short paper.
interface Paper {
  pdf: PDFDocumentProxy;
  width: number;
  height: number;
  labels: string[] | null;
  resolvePage: (ref: { page: number; label: string }) => number;
  pages: PageBand[][];
  before: PlacedChange[];
}

const clock = (ms: number) => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

interface Loaded {
  pdf: PDFDocumentProxy;
  width: number;
  height: number;
  labels: string[] | null;
  // An earlier version, shown while the complete PDF compiles.
  partial: boolean;
  errors?: string[];
}

async function inferPageColumns(
  pdf: PDFDocumentProxy,
  labels: string[] | null,
  width: number,
  changes: PlacedChange[],
  pageColumns?: readonly PageColumnLayout[],
  existingInferred?: ReadonlyMap<number, PageColumnLayout>,
): Promise<Map<number, PageColumnLayout> | undefined> {
  const refs = pageReferences(changes, "after", pageColumns),
    find = locator(pdf.numPages, labels, refs),
    resolved = resolvePageColumns(pdf.numPages, labels, pageColumns, find),
    needed = new Set<number>(),
    split = width / 2;
  for (const change of changes) {
    const strips =
      change.block.after.length > 0
        ? change.block.after
        : !change.block.identical && !change.block.reflow
          ? change.block.before
          : [];
    for (const strip of strips) {
      if (strip.top === undefined) continue;
      const page = find(strip);
      if (page < 0 || resolved.has(page) || existingInferred?.has(page)) continue;
      const left = strip.left ?? 0,
        right = left + strip.width;
      if (right <= split + 2 || left >= split - 2) {
        needed.add(page);
      }
    }
  }
  if (!needed.size) return undefined;
  const result = new Map<number, PageColumnLayout>();
  for (const index of [...needed].sort((a, b) => a - b)) {
    try {
      const page = await pdf.getPage(index + 1),
        viewport = page.getViewport({ scale: 1 }),
        content = await page.getTextContent();
      const items: { x0: number; y0: number; x1: number; y1: number; h: number; words: number }[] = [];
      for (const item of content.items) {
        if (!("str" in item) || !item.str.trim()) continue;
        const [, , , , x, baseline] = pdfjs.Util.transform(viewport.transform, item.transform);
        const h = Math.max(Math.abs(item.height) || Math.hypot(item.transform[2], item.transform[3]) || 8, 1);
        const w = Math.max(Math.abs(item.width), 0.5);
        items.push({
          x0: x,
          y0: baseline - h,
          x1: x + w,
          y1: baseline,
          h,
          words: item.str.trim().split(/\s+/).length,
        });
      }
      // Merge same-baseline runs separated by ordinary word spacing (never
      // bridging a wider two-column gutter).
      items.sort((a, b) => Math.round((a.y0 + a.y1) / 4) - Math.round((b.y0 + b.y1) / 4) || a.x0 - b.x0);
      const boxes: { rect: Rect; words: number; h: number }[] = [];
      for (const item of items) {
        const prev = boxes.at(-1);
        const overlap = prev ? Math.min(prev.rect[3], item.y1) - Math.max(prev.rect[1], item.y0) : 0;
        const minH = prev ? Math.min(prev.h, item.h) : item.h;
        const maxGap = Math.max(4, Math.max(prev?.h ?? item.h, item.h) * 0.65);
        if (prev && overlap >= minH * 0.4 && item.x0 >= prev.rect[2] - 2 && item.x0 - prev.rect[2] <= maxGap) {
          prev.rect = [
            Math.min(prev.rect[0], item.x0),
            Math.min(prev.rect[1], item.y0),
            Math.max(prev.rect[2], item.x1),
            Math.max(prev.rect[3], item.y1),
          ];
          prev.words += item.words;
          prev.h = Math.max(prev.h, item.h);
        } else {
          boxes.push({ rect: [item.x0, item.y0, item.x1, item.y1], words: item.words, h: item.h });
        }
      }
      if (!inferTwoColumns(boxes, viewport.width, viewport.width / 2)) continue;
      result.set(index, {
        page: index + 1,
        label: labels?.[index] ?? String(index + 1),
        split: Math.round((viewport.width / 2) * 100) / 100,
        spanning: inferSpanning(boxes, viewport.width, viewport.width / 2),
      });
    } catch {
      /* Fall back to default split without spanning bands. */
    }
  }
  return result.size ? result : undefined;
}

export function FullPaper({
  url,
  passes,
  errors,
  changes,
  pageColumns,
  render,
  scrollRoot,
  onReady,
  onUnavailable,
  onHiddenStops,
  place,
  restorePlace = true,
  active = true,
  crop,
  onCrop,
  rejectedStops,
  resource,
}: {
  url: string;
  resource?: (url: string) => Promise<string>;
  passes?: string;
  errors?: string[];
  changes: PlacedChange[];
  pageColumns?: readonly PageColumnLayout[];
  render: (block: ChangeBlock, index: number) => ReactNode;
  scrollRoot: RefObject<HTMLElement | null>;
  onReady: (restored: boolean) => void;
  onUnavailable: () => void;
  onHiddenStops?: (stops: number[]) => void;
  place: string;
  restorePlace?: boolean;
  /** False while another view is shown: the PDF stays loaded, its pages are
   *  not rendered. */
  active?: boolean;
  crop?: PdfReaderCrop;
  onCrop?: (crop: PdfReaderCrop) => void;
  rejectedStops?: ReadonlyMap<number, "before" | "partial">;
}) {
  const [loaded, setLoaded] = useState<Loaded | null>(null),
    [inferredColumns, setInferredColumns] = useState<Map<number, PageColumnLayout> | undefined>(undefined),
    [error, setError] = useState(""),
    [attempt, setAttempt] = useState(0),
    [started, setStarted] = useState(() => Date.now()),
    [now, setNow] = useState(() => Date.now()),
    shown = useRef<PDFDocumentProxy | null>(null),
    announced = useRef(false),
    onHiddenStopsRef = useRef(onHiddenStops),
    // Where the change being reviewed was on screen before a newer version
    // replaced the pages, so that it stays there.
    anchor = useRef<{ stop: string; offset: number } | null>(null);
  onHiddenStopsRef.current = onHiddenStops;
  // A side-by-side start already opens the revised PDF. Load this reader
  // on first use, then keep it warm when switching back and forth.
  const [wanted, setWanted] = useState(active);
  useEffect(() => { if (active) setWanted(true); }, [active]);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    const stop = new AbortController(),
      tasks: ReturnType<typeof pdfjs.getDocument>[] = [];
    setLoaded(null);
    setError("");
    setStarted(Date.now());
    announced.current = false;
    const open = async (source: string, partial: boolean, errors?: string[]) => {
      const resolved = resource ? await resource(source) : source;
      if (!live) return;
      const task = pdfjs.getDocument({ url: resolved, enableXfa: false, BinaryDataFactory: CMapData });
      tasks.push(task);
      const pdf = await task.promise,
        first = (await pdf.getPage(1)).getViewport({ scale: 1 }),
        labels = await pdf.getPageLabels().catch(() => null);
      if (!live) return;
      const root = scrollRoot.current,
        current = root?.querySelector<HTMLElement>(".paper .change.current");
      anchor.current = root && current?.dataset.stop
        ? { stop: current.dataset.stop, offset: current.getBoundingClientRect().top - root.getBoundingClientRect().top }
        : null;
      setInferredColumns(undefined);
      setLoaded({ pdf, width: first.width, height: first.height, labels, partial, errors });
    };
    void (async () => {
      let complete = url, diagnostics = errors;
      // Earlier versions while the complete PDF compiles, such as the
      // chapters the round compiled and each TeX pass of the whole paper, so
      // the changes show long before every page number has settled.
      for (let after = 0; passes && live; ) {
        const response = await fetch(`${passes}?after=${after}`, { signal: stop.signal }),
          next = (await response.json()) as { pass?: number | null; key?: string; errors?: string[]; error?: string };
        if (!response.ok) throw new Error(next.error || `HTTP ${response.status}`);
        if (next.pass === null) {
          diagnostics = next.errors;
          if (next.key) complete += `${url.includes("?") ? "&" : "?"}build=${encodeURIComponent(next.key)}`;
          break;
        }
        if (typeof next.pass === "number" && next.pass > after) {
          after = next.pass;
          // A version that cannot be shown is skipped for the next one.
          const version = next.key ? `build=${encodeURIComponent(next.key)}` : `pass=${after}`;
          await open(`${url}${url.includes("?") ? "&" : "?"}${version}`, true, next.errors).catch(() => undefined);
        }
      }
      if (live) await open(complete, false, diagnostics);
    })().catch((failure: Error) => {
      if (live) setError(failure.message);
    });
    return () => {
      live = false;
      stop.abort();
      for (const task of tasks) void task.destroy();
    };
  }, [url, passes, resource, wanted, attempt]);
  // A failed fetch usually means a compile is rewriting the PDF. Try again
  // without requiring the author to leave the view or reload the page.
  useEffect(() => {
    if (!error || !wanted) return;
    const timer = setTimeout(() => setAttempt((value) => value + 1), 2000);
    return () => clearTimeout(timer);
  }, [error, wanted]);
  // A newer version replaces the one on screen once its pages are in place.
  useEffect(() => {
    const previous = shown.current;
    shown.current = loaded?.pdf ?? null;
    if (previous && previous !== shown.current) void previous.loadingTask.destroy();
  }, [loaded]);
  useEffect(() => {
    // Only the first wait shows a clock here; the toolbar times a later one.
    if (!wanted || loaded || error) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [loaded, error, wanted]);
  useEffect(() => {
    if (!loaded) return;
    let live = true;
    void inferPageColumns(loaded.pdf, loaded.labels, loaded.width, changes, pageColumns, inferredColumns).then((extra) => {
      if (live && extra) {
        setInferredColumns((prev) => {
          const next = new Map(prev ?? []);
          for (const [pageIdx, entry] of extra) next.set(pageIdx, entry);
          return next;
        });
      }
    });
    return () => {
      live = false;
    };
  }, [loaded, changes, pageColumns]);
  const cropped = Boolean(crop && (crop[0] > 0 || crop[2] < 1));
  const visLeft = loaded && cropped && crop ? crop[0] * loaded.width : 0;
  const visRight = loaded && cropped && crop ? crop[2] * loaded.width : (loaded?.width ?? 0);
  // Compute a discrete hosting signature for visibleX so paperPlan only
  // rebuilds when column hostability or multi-spot strip readability actually
  // changes (avoiding plan churn when dragging crop handles slightly).
  const cropPlan = useMemo<{ visibleX: readonly [number, number]; key: string } | undefined>(() => {
    if (!loaded || !cropped) return undefined;
    const splits = [...new Set<number>([
      loaded.width / 2,
      ...(pageColumns ?? []).map((entry) => entry.split),
      ...(inferredColumns ? [...inferredColumns.values()].map((entry) => entry.split) : []),
    ])].sort((a, b) => a - b);
    let needsPlan = false;
    const parts: string[] = [];
    for (const split of splits) {
      const leftSpan = Math.min(split, visRight) - Math.max(0, visLeft),
        rightSpan = Math.min(loaded.width, visRight) - Math.max(split, visLeft),
        leftOk = leftSpan >= minColumnHostWidth(split),
        rightOk = rightSpan >= minColumnHostWidth(loaded.width - split),
        narrowVis = !leftOk && !rightOk ? `${leftSpan > 0.5 ? 1 : 0}${rightSpan > 0.5 ? 1 : 0}` : "";
      if (!leftOk || !rightOk) needsPlan = true;
      parts.push(`${leftOk ? 1 : 0}${rightOk ? 1 : 0}${narrowVis}`);
    }
    for (const change of changes) {
      const after = change.block.after;
      const afterReadable = after.map((s) => (stripReadableInCrop(s, visLeft, visRight) ? "1" : "0")).join("");
      if (after.length > 0) {
        if (after.length > 1 && afterReadable.includes("0") && afterReadable.includes("1")) needsPlan = true;
        parts.push(`a${change.index}:${afterReadable}`);
      }
      const before = !change.block.identical && !change.block.reflow ? change.block.before : [];
      if (before.length > 0) {
        const readable = before.map((s) => (stripReadableInCrop(s, visLeft, visRight) ? "1" : "0")).join("");
        if (
          (before.length > 1 && readable.includes("0") && readable.includes("1")) ||
          (after.length > 0 && !afterReadable.includes("1") && readable.includes("1"))
        ) {
          needsPlan = true;
        }
        parts.push(`b${change.index}:${readable}`);
      }
      parts.push(`u${change.index}:${blockReadableInCrop(change.block, visLeft, visRight) ? "1" : "0"}`);
    }
    return needsPlan ? { visibleX: [visLeft, visRight], key: parts.join("|") } : undefined;
  }, [loaded, cropped, visLeft, visRight, pageColumns, inferredColumns, changes]);
  const hiddenColumnCrop = cropPlan?.visibleX;
  const hiddenCropKey = cropPlan?.key ?? "";
  const paper = useMemo<Paper | null>(
    () =>
      loaded && {
        pdf: loaded.pdf,
        width: loaded.width,
        height: loaded.height,
        labels: loaded.labels,
        ...paperPlan({
          count: loaded.pdf.numPages,
          labels: loaded.labels,
          changes,
          width: loaded.width,
          height: loaded.height,
          pageColumns,
          inferredColumns,
          visibleX: hiddenColumnCrop,
        }),
      },
    [loaded, changes, pageColumns, inferredColumns, hiddenCropKey],
  );
  useEffect(() => {
    if (!active || !paper) onHiddenStopsRef.current?.([]);
  }, [active, paper]);
  useEffect(() => () => onHiddenStopsRef.current?.([]), []);
  const preparing = (
    <>
      {t("Preparing the full PDF…")} <span className="paper-clock">{clock(now - started)}</span>
    </>
  );
  if (!active) {
    // Coming back shows the reader's place, not a newer version's anchor.
    anchor.current = null;
    return null;
  }
  if (error)
    return (
      <div className="paper-status pdf-unavailable" role="alert">
        <p>{t("The full PDF could not be loaded.")}</p>
        <p className="pdf-unavailable-detail">
          {t("The PDF is temporarily unavailable while it is being compiled or rewritten. Retrying automatically; your decisions are kept.")}
        </p>
        <div className="pdf-unavailable-actions">
          <button className="ghost" onClick={() => setAttempt((value) => value + 1)}>
            {t("Retry now")}
          </button>
          <button className="ghost" onClick={onUnavailable}>
            {t("Changes")}
          </button>
        </div>
      </div>
    );
  if (!paper)
    return (
      <div className="paper-status" role="status">
        <div className="pulse" />
        <p>{preparing}</p>
      </div>
    );
  return (
    <>
      {loaded?.errors?.length ? <CompilationErrors title={t("This PDF has compilation errors.")} errors={loaded.errors} /> : null}
      <Pages
        paper={paper}
        preparing={loaded?.partial ? started : undefined}
        render={render}
        scrollRoot={scrollRoot}
        place={place}
        restorePlace={restorePlace}
        crop={crop}
        onCrop={onCrop}
        rejectedStops={rejectedStops}
        onHiddenStops={onHiddenStops}
        onReady={restored => {
          if (!announced.current) {
            announced.current = true;
            onReady(restored);
            return;
          }
          // Later versions keep the change being reviewed where it was.
          const root = scrollRoot.current,
            kept = anchor.current,
            current = kept && root?.querySelector<HTMLElement>(`.paper [data-stop="${kept.stop}"]`);
          if (root && kept && current)
            root.scrollTop += current.getBoundingClientRect().top - root.getBoundingClientRect().top - kept.offset;
        }}
      />
    </>
  );
}

function Pages({
  paper,
  render,
  scrollRoot,
  onReady,
  place,
  restorePlace,
  preparing,
  crop,
  onCrop,
  rejectedStops,
  onHiddenStops,
}: {
  paper: Paper;
  render: (block: ChangeBlock, index: number) => ReactNode;
  scrollRoot: RefObject<HTMLElement | null>;
  onReady: (restored: boolean) => void;
  place: string;
  restorePlace: boolean;
  /** Since when the complete PDF has compiled while this earlier one shows. */
  preparing?: number;
  crop?: PdfReaderCrop;
  onCrop?: (crop: PdfReaderCrop) => void;
  rejectedStops?: ReadonlyMap<number, "before" | "partial">;
  onHiddenStops?: (stops: number[]) => void;
}) {
  const box = useRef<HTMLDivElement>(null),
    readerRef = useRef<ReturnType<typeof fullPaperReader> | null>(null),
    ready = useRef(onReady),
    cropRef = useRef(crop),
    onCropRef = useRef(onCrop),
    onHiddenStopsRef = useRef(onHiddenStops);
  ready.current = onReady;
  cropRef.current = crop;
  onCropRef.current = onCrop;
  onHiddenStopsRef.current = onHiddenStops;
  const cropKey = crop ? crop.join(",") : "";
  const cropped = Boolean(crop && (crop[0] > 0 || crop[2] < 1)),
    visLeft = cropped && crop ? crop[0] * paper.width : 0,
    visRight = cropped && crop ? crop[2] * paper.width : paper.width,
    visSpan = Math.max(1, visRight - visLeft),
    cropSpan = visSpan / Math.max(1, paper.width);
  const hiddenStops = useMemo(() => {
    const hidden = new Set<number>();
    const stopReadable = (c: PlacedChange) => {
      // Only fully rejected stops hide their After side; partially rejected
      // stops still display both Before and After and check all rendered strips.
      if (rejectedStops?.get(c.index) === "before" && c.block.before.length) {
        return c.block.before.some((s) => stripReadableInCrop(s, visLeft, visRight));
      }
      return blockReadableInCrop(c.block, visLeft, visRight);
    };
    if (cropped) {
      for (const c of paper.before) {
        if (!stopReadable(c)) hidden.add(c.index);
      }
    }
    for (const bands of paper.pages) {
      for (const band of bands) {
        if (band.kind === "full") {
          if (!cropped) continue;
          for (const cut of band.cuts) {
            for (const c of cut.shown) {
              if (!stopReadable(c)) hidden.add(c.index);
            }
          }
          continue;
        }
        for (const col of band.columns) {
          const l = Math.max(col.left, visLeft),
            r = Math.min(col.right, visRight),
            colReadable = r - l >= minColumnHostWidth(col.right - col.left);
          for (const cut of col.cuts) {
            for (const c of cut.shown) {
              const rejected = Boolean(rejectedStops?.has(c.index));
              if ((!colReadable && !rejected) || (cropped && !stopReadable(c))) {
                hidden.add(c.index);
              }
            }
          }
        }
      }
    }
    return [...hidden].sort((a, b) => a - b);
  }, [paper, cropped, visLeft, visRight, rejectedStops]);
  const hiddenStopsKey = hiddenStops.join(",");
  const stableHiddenStops = useMemo(() => hiddenStops, [hiddenStopsKey]);
  const hiddenStopSet = useMemo(() => new Set(stableHiddenStops), [stableHiddenStops]);
  const paintHiddenKey = hiddenStops
    .map((stop) => `${stop}:${rejectedStops?.has(stop) ? "r" : "v"}`)
    .join(",");
  useEffect(() => {
    onHiddenStopsRef.current?.(stableHiddenStops);
  }, [stableHiddenStops]);
  useEffect(
    () => paint(box.current!, paper, scrollRoot.current, cropSpan),
    [paper, scrollRoot, visLeft, visRight, cropSpan, paintHiddenKey],
  );
  // Size and position every change strip at true 1:1 PDF page scale inside its
  // full-width or single-column container, matching the surrounding PDF slices
  // whether margins are cropped or not.
  useLayoutEffect(() => {
    const root = box.current;
    if (!root) return;
    const alignStrips = () => {
      root.querySelectorAll<HTMLElement>(".side .pdf-strip").forEach((strip) => {
        const sLeft = Number(strip.dataset.stripLeft ?? 0),
          sWidth = Number(strip.dataset.stripWidth ?? paper.width);
        if (!(sWidth > 0)) return;
        const col = strip.closest<HTMLElement>(".paper-column");
        if (col) {
          const boxLeft = Number(col.dataset.boxLeft ?? visLeft),
            boxRight = Number(col.dataset.boxRight ?? visRight),
            boxSpan = Math.max(1, boxRight - boxLeft),
            colLeft = Number(col.dataset.colLeft ?? 0),
            colRight = Number(col.dataset.colRight ?? paper.width),
            colSpan = Math.max(1, colRight - colLeft),
            split = Number(col.dataset.split ?? paper.width / 2);
          // A dynamically inserted wide preview (e.g. a spanning related-effect
          // or option preview inside a column card) must fit instead of clipping.
          if (sWidth > colSpan + 4) {
            strip.style.setProperty("--strip-width", "100%");
            strip.style.setProperty("--strip-left", "0%");
            strip.style.removeProperty("--papilot-crop-left");
            return;
          }
          // A continuation or before strip from the opposite column clips only
          // margins cropped in its own source column before translating here.
          if (sLeft >= colRight - 2 || sLeft + sWidth <= colLeft + 2) {
            const ownColLeft = sLeft >= split - 2 ? split : 0,
              ownColRight = sLeft >= split - 2 ? paper.width : split;
            let srcVisLeft = Math.max(ownColLeft, visLeft),
              srcVisRight = Math.min(ownColRight, visRight);
            // When the source column itself was cropped away or deep-clipped
            // (e.g. a rehomed multi-column change), show the strip unclipped
            // in its new track rather than slicing away its content.
            const rawVisible = Math.min(sLeft + sWidth, srcVisRight) - Math.max(sLeft, srcVisLeft);
            if (
              srcVisRight - srcVisLeft < minColumnHostWidth(ownColRight - ownColLeft) ||
              rawVisible < Math.min(sWidth * 0.75, boxSpan)
            ) {
              srcVisLeft = ownColLeft;
              srcVisRight = ownColRight;
            }
            const srcClipLeft = Math.max(0, srcVisLeft - sLeft),
              srcClipRight = Math.max(0, sLeft + sWidth - srcVisRight),
              visibleWidth = Math.max(1, sWidth - srcClipLeft - srcClipRight);
            if (visibleWidth > boxSpan + 0.5) {
              const scale = boxSpan / visibleWidth;
              strip.style.setProperty("--strip-width", `${(sWidth * scale / boxSpan) * 100}%`);
              strip.style.setProperty("--strip-left", `${(-srcClipLeft * scale / boxSpan) * 100}%`);
            } else {
              strip.style.setProperty("--strip-width", `${(sWidth / boxSpan) * 100}%`);
              strip.style.setProperty("--strip-left", `${(-srcClipLeft / boxSpan) * 100}%`);
            }
            if (srcClipLeft > 0.5) {
              strip.style.setProperty("--papilot-crop-left", `${(srcClipLeft / sWidth) * 100}%`);
            } else {
              strip.style.removeProperty("--papilot-crop-left");
            }
            return;
          }
          strip.style.setProperty("--strip-width", `${(sWidth / boxSpan) * 100}%`);
          strip.style.setProperty("--strip-left", `${((sLeft - boxLeft) / boxSpan) * 100}%`);
          const clippedLeft = Math.max(0, boxLeft - sLeft);
          if (clippedLeft > 0.5) {
            strip.style.setProperty("--papilot-crop-left", `${(clippedLeft / sWidth) * 100}%`);
          } else {
            strip.style.removeProperty("--papilot-crop-left");
          }
          return;
        }
        const boxSpan = Math.max(1, visRight - visLeft);
        strip.style.setProperty("--strip-width", `${(sWidth / boxSpan) * 100}%`);
        strip.style.setProperty("--strip-left", `${((sLeft - visLeft) / boxSpan) * 100}%`);
        const clippedLeft = Math.max(0, visLeft - sLeft);
        if (clippedLeft > 0.5) {
          strip.style.setProperty("--papilot-crop-left", `${(clippedLeft / sWidth) * 100}%`);
        } else {
          strip.style.removeProperty("--papilot-crop-left");
        }
      });
    };
    alignStrips();
    const observer = new MutationObserver(alignStrips);
    observer.observe(root, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [paper, visLeft, visRight]);
  // The pages exist now: the selected change can be scrolled to, before
  // they are painted.
  useLayoutEffect(() => {
    const reader = fullPaperReader(box.current!, scrollRoot.current!, paper.pdf, place, restorePlace, preparing, { crop: cropRef.current, onCrop: (next) => onCropRef.current?.(next), resolvePage: paper.resolvePage });
    readerRef.current = reader;
    ready.current(reader.restored);
    return () => { readerRef.current = null; reader.dispose(); };
  }, [paper, place, restorePlace, preparing]);
  useLayoutEffect(() => {
    readerRef.current?.setCrop(cropRef.current);
  }, [cropKey]);
  // Keep each .paper-slice keyed and measured by its uncropped PDF coordinates
  // so margin cropping preserves existing review-note anchors and text runs.
  const context = (page: number, cut: Cut, colLeft: number, colRight: number, boxLeft: number, boxRight: number) => {
    const colSpan = colRight - colLeft,
      boxSpan = boxRight - boxLeft;
    // When cropping suppresses one or more non-rejected replacement cards
    // owning regions in this cut, carve out only the remaining visible (or
    // rejected) replacements so suppressed non-rejected regions retain their
    // revised PDF canvas and text layer without resurrecting rejected text.
    const canRestore = (stop: number) =>
      hiddenStopSet.has(stop) && !rejectedStops?.has(stop);
    const hasSuppressed = Boolean(
      cut.replaced && cut.regions?.some((r) => canRestore(r.stop)),
    );
    const visibleRegions = hasSuppressed
      ? cut.regions!.filter((r) => !canRestore(r.stop))
      : cut.regions;
    const rects: Rect[] = hasSuppressed
      ? carveContext(
          page,
          [colLeft, cut.top, colRight, cut.bottom],
          (visibleRegions ?? []).map((r) => r.rect),
        )
      : cut.context;
    const besideChange = Boolean(
      cut.replaced && (!hasSuppressed || (visibleRegions && visibleRegions.length > 0)),
    );
    const contextKey = hasSuppressed
      ? `s:${(visibleRegions ?? []).map((r) => r.stop).join(",")}`
      : "c";
    if (!rects.length || colSpan <= 0.5 || boxSpan <= 0.5 || cut.bottom <= cut.top) return null;
    const bandStyle = boxLeft > colLeft + 0.01 || boxRight < colRight - 0.01
      ? {
          aspectRatio: `${colSpan} / ${cut.bottom - cut.top}`,
          width: `${(colSpan / boxSpan) * 100}%`,
          marginLeft: `${((colLeft - boxLeft) / boxSpan) * 100}%`,
        }
      : { aspectRatio: `${colSpan} / ${cut.bottom - cut.top}` };
    return (
      <div key={contextKey} className="paper-context" data-beside-change={besideChange ? "true" : undefined}>
        <div className="paper-band" style={bandStyle}>
          {rects.map(([left, top, right, bottom]) => {
            const cropLeft = Math.max(0, (boxLeft - left) / Math.max(1, right - left));
            return (
              <div
                key={`${left}:${top}:${right}:${bottom}`}
                className="paper-slice"
                data-left={left}
                data-right={right}
                data-top={top}
                data-bottom={bottom}
                style={{
                  left: `${((left - colLeft) / colSpan) * 100}%`,
                  top: `${((top - cut.top) / (cut.bottom - cut.top)) * 100}%`,
                  width: `${((right - left) / colSpan) * 100}%`,
                  height: `${((bottom - top) / (cut.bottom - cut.top)) * 100}%`,
                  ...(cropLeft > 0 ? { ["--papilot-crop-left" as string]: `${cropLeft * 100}%` } : {}),
                }}
              />
            );
          })}
        </div>
      </div>
    );
  };
  return (
    <div className="paper" ref={box} data-cropped={cropped || undefined} data-partial={preparing ? "true" : undefined}>
      {paper.before.map((c) =>
        hiddenStopSet.has(c.index) ? (
          <div key={c.index} hidden>{render(c.block, c.index)}</div>
        ) : (
          <Fragment key={c.index}>{render(c.block, c.index)}</Fragment>
        ),
      )}
      {paper.pages.map((bands, page) => (
        <section className="paper-page" data-page={page} data-page-label={paper.labels?.[page] ?? String(page + 1)} data-reader-page={page} data-pdf-width={paper.width} data-pdf-height={paper.height} data-vis-left={visLeft} data-vis-right={visRight} key={page}>
          {bands.map((band, b) =>
            band.kind === "full" ? (
              <Fragment key={`band-${b}`}>
                {band.cuts.map((cut, i) => (
                  <div key={`${b}:${i}`} data-reading-anchor={`${page}:${b}:${i}`} data-pdf-top={cut.top} data-pdf-bottom={cut.bottom}>
                    {cut.shown.map((c) =>
                      hiddenStopSet.has(c.index) ? (
                        <div key={c.index} hidden>{render(c.block, c.index)}</div>
                      ) : (
                        <Fragment key={c.index}>{render(c.block, c.index)}</Fragment>
                      ),
                    )}
                    {context(page, cut, 0, paper.width, visLeft, visRight)}
                  </div>
                ))}
              </Fragment>
            ) : (() => {
              const colBoxes = band.columns.map((col) => {
                const l = Math.max(col.left, visLeft),
                  r = Math.min(col.right, visRight);
                return { col, l, r, span: Math.max(0, r - l) };
              });
              const visibleCols = colBoxes.filter((c) => c.span > 0.5);
              if (!visibleCols.length) return null;
              const gridTemplateColumns = visibleCols
                .map((c) => `${(c.span / visSpan) * 100}%`)
                .join(" ");
              return (
                <div
                  className="paper-columns"
                  key={`band-${b}`}
                  data-split={band.split}
                  style={{ gridTemplateColumns }}
                >
                  {colBoxes.map(({ col, l, r, span }, colIndex) => (
                    <div
                      key={colIndex}
                      className="paper-column"
                      data-column={colIndex}
                      data-col-left={col.left}
                      data-col-right={col.right}
                      data-box-left={l}
                      data-box-right={r}
                      data-split={band.split}
                      hidden={span <= 0.5 || undefined}
                    >
                      {col.cuts.map((cut, i) => (
                        <div
                          key={`${b}:${colIndex}:${i}`}
                          data-reading-anchor={`${page}:${b}:${colIndex}:${i}`}
                          data-pdf-top={cut.top}
                          data-pdf-bottom={cut.bottom}
                          data-pdf-left={col.left}
                          data-pdf-right={col.right}
                        >
                          {cut.shown.map((c) =>
                            span > 0.5 && hiddenStopSet.has(c.index) ? (
                              <div key={c.index} hidden>{render(c.block, c.index)}</div>
                            ) : (
                              <Fragment key={c.index}>{render(c.block, c.index)}</Fragment>
                            ),
                          )}
                          {context(page, cut, col.left, col.right, l, r)}
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              );
            })(),
          )}
        </section>
      ))}
    </div>
  );
}

// The page's words over each slice, selectable as in the manuscript's PDF:
// the slice's own words only, placed where the page has them. pdf.js's
// end-of-content box keeps a drag through empty space from selecting the
// rest of the page, as its viewer does.
async function text(content: TextContent, page: PDFPageProxy, slices: HTMLElement[], scale: number, entry: { layers: HTMLElement[] }, live: () => boolean): Promise<Set<HTMLElement>> {
  const viewport = page.getViewport({ scale });
  const textSlices = new Set<HTMLElement>();
  for (const slice of slices) {
    const left = Number(slice.dataset.left) * scale, top = Number(slice.dataset.top) * scale,
      right = Number(slice.dataset.right) * scale, bottom = Number(slice.dataset.bottom) * scale;
    const items = content.items.filter((item) => {
      if (!("str" in item)) return false;
      const [, , , , x, y] = pdfjs.Util.transform(viewport.transform, item.transform);
      const itemRight = x + Math.max(0, (item.width || 0) * scale);
      return itemRight > left - 1 && x < right + 1 && y > top && y <= bottom + 1;
    });
    slice.querySelectorAll(".textLayer").forEach((layer) => layer.remove());
    if (!items.length) continue;
    if (items.some((item) => "str" in item && item.str.trim().length > 0)) {
      textSlices.add(slice);
    }
    const layer = document.createElement("div");
    layer.className = "textLayer";
    layer.style.setProperty("--total-scale-factor", String(scale));
    layer.style.left = `${-left}px`;
    layer.style.top = `${-top}px`;
    await new pdfjs.TextLayer({ textContentSource: { ...content, items }, container: layer, viewport }).render();
    if (!live()) return textSlices;
    const end = document.createElement("div");
    end.className = "endOfContent";
    layer.append(end);
    layer.addEventListener("pointerdown", () => layer.classList.add("selecting"));
    slice.append(layer);
    entry.layers.push(layer);
  }
  return textSlices;
}

function hasCanvasInk(canvas: HTMLCanvasElement): boolean {
  if (canvas.width < 1 || canvas.height < 1) return false;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return false;
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] > 0 && (data[i] < 255 || data[i + 1] < 255 || data[i + 2] < 255)) {
      return true;
    }
  }
  return false;
}

// Paints each page into its slices while it is within about a screen and a
// half of the viewport, and frees the canvases again further away.
function paint(container: HTMLElement, paper: Paper, root: HTMLElement | null, cropSpan: number) {
  const alive = new Map<number, { canvases: HTMLCanvasElement[]; layers: HTMLElement[]; task?: RenderTask }>(),
    // A page's words, read once for every repaint of this version.
    contents = new Map<number, Promise<TextContent>>(),
    wanted = new Set<number>();
  let running = 0,
    width = container.clientWidth,
    stopped = false;
  const pages = () => Array.from(container.querySelectorAll<HTMLElement>(".paper-page"));
  const free = (canvas: HTMLCanvasElement) => {
    canvas.remove();
    canvas.width = canvas.height = 0;
  };
  // Pages painted from an earlier version of the PDF stay until this one's
  // replace them, so a newer version comes in without the pages blanking.
  const release = (index: number) => {
    const entry = alive.get(index);
    alive.delete(index);
    entry?.task?.cancel();
    entry?.canvases.forEach(free);
    entry?.layers.forEach((layer) => layer.remove());
    pages()[index]?.querySelectorAll("canvas").forEach(free);
    pages()[index]?.querySelectorAll(".textLayer").forEach((layer) => layer.remove());
  };
  const pump = () => {
    while (!stopped && running < 2) {
      const middle = (root?.scrollTop ?? 0) + (root?.clientHeight ?? 0) / 2,
        list = pages(),
        next = [...wanted]
          .filter((i) => !alive.has(i))
          .sort((a, b) => Math.abs(list[a].offsetTop - middle) - Math.abs(list[b].offsetTop - middle))[0];
      if (next === undefined) return;
      void draw(next, list[next]);
    }
  };
  const draw = async (index: number, element: HTMLElement) => {
    running++;
    const entry: { canvases: HTMLCanvasElement[]; layers: HTMLElement[]; task?: RenderTask } = { canvases: [], layers: [] };
    alive.set(index, entry);
    try {
      const page = await paper.pdf.getPage(index + 1);
      if (stopped || alive.get(index) !== entry) return;
      const slices = Array.from(element.querySelectorAll<HTMLElement>(".paper-slice")),
        cssWidth = element.clientWidth / Math.max(0.01, cropSpan),
        size = page.getViewport({ scale: 1 }),
        dpr = Math.max(window.devicePixelRatio || 1, 1),
        targetPixels = Math.min(4096, Math.max(cssWidth * dpr, cssWidth * 2, 1400)),
        scale = Math.min(4, targetPixels / size.width),
        viewport = page.getViewport({ scale }),
        source = document.createElement("canvas");
      source.width = Math.floor(viewport.width);
      source.height = Math.floor(viewport.height);
      entry.task = page.render({ canvas: source, viewport });
      await entry.task.promise;
      if (stopped || alive.get(index) !== entry) return;
      const inkedSlices = new Set<HTMLElement>();
      for (const slice of slices) {
        const top = Math.max(0, Math.round(Number(slice.dataset.top) * scale)),
          bottom = Math.min(source.height, Math.round(Number(slice.dataset.bottom) * scale)),
          left = Math.max(0, Math.round(Number(slice.dataset.left) * scale)),
          right = Math.min(source.width, Math.round(Number(slice.dataset.right) * scale));
        if (bottom - top < 1 || right - left < 1) continue;
        const besideChange = Boolean(slice.closest(".paper-context[data-beside-change]"));
        const canvas = document.createElement("canvas");
        canvas.width = right - left;
        canvas.height = bottom - top;
        const ctx = besideChange
          ? canvas.getContext("2d", { willReadFrequently: true })!
          : canvas.getContext("2d")!;
        ctx.drawImage(source, left, top, right - left, bottom - top, 0, 0, right - left, bottom - top);
        slice.querySelectorAll("canvas").forEach(free);
        slice.append(canvas);
        entry.canvases.push(canvas);
        if (besideChange && hasCanvasInk(canvas)) inkedSlices.add(slice);
      }
      source.width = source.height = 0;
      for (const ctxEl of element.querySelectorAll<HTMLElement>(".paper-context:not([data-beside-change])")) {
        delete ctxEl.dataset.blank;
      }
      const besideContexts = Array.from(element.querySelectorAll<HTMLElement>(".paper-context[data-beside-change]"));
      for (const ctxEl of besideContexts) {
        const ctxSlices = Array.from(ctxEl.querySelectorAll<HTMLElement>(".paper-slice"));
        if (ctxSlices.some((s) => inkedSlices.has(s))) {
          delete ctxEl.dataset.blank;
        }
      }
      // Painted pages stay even if their words cannot be read.
      const live = () => !stopped && alive.get(index) === entry;
      try {
        if (!contents.has(index)) contents.set(index, page.getTextContent());
        const content = await contents.get(index)!;
        if (live()) {
          const textSlices = await text(content, page, slices, cssWidth / size.width, entry, live);
          if (live()) {
            // Suppress residual margin slices beside a change only once raster
            // pixels, PDF text, and review-note layers prove they carry nothing.
            for (const ctxEl of besideContexts) {
              const ctxSlices = Array.from(ctxEl.querySelectorAll<HTMLElement>(".paper-slice"));
              const hasAnnotation = Boolean(
                ctxEl.querySelector(".review-note-mark, .review-note-box, .review-note-point, .review-note-tag"),
              );
              const hasContent = hasAnnotation || ctxSlices.some((s) => inkedSlices.has(s) || textSlices.has(s));
              if (hasContent) delete ctxEl.dataset.blank;
              else ctxEl.dataset.blank = "true";
            }
          }
        }
      } catch (failure) {
        contents.delete(index);
        if (live()) console.error(failure);
      }
    } catch (failure) {
      if (!stopped && (failure as Error)?.name !== "RenderingCancelledException") console.error(failure);
      if (alive.get(index) === entry) alive.delete(index);
    } finally {
      running--;
      pump();
    }
  };
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const index = Number((entry.target as HTMLElement).dataset.page);
        if (entry.isIntersecting) wanted.add(index);
        else {
          wanted.delete(index);
          release(index);
        }
      }
      pump();
    },
    { root, rootMargin: "1200px 0px" },
  );
  pages().forEach((page) => observer.observe(page));
  const selected = () => container.querySelectorAll(".textLayer.selecting").forEach((layer) => layer.classList.remove("selecting"));
  document.addEventListener("pointerup", selected);
  // A wider column needs sharper pages.
  const resized = new ResizeObserver(() => {
    if (Math.abs(container.clientWidth - width) < 1) return;
    width = container.clientWidth;
    // Repainted at the new width over the current pages.
    for (const [index, entry] of [...alive]) {
      entry.task?.cancel();
      alive.delete(index);
    }
    pump();
  });
  resized.observe(container);
  let dprQuery: MediaQueryList | null = null;
  const watchDpr = () => {
    dprQuery?.removeEventListener("change", onDprChange);
    dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    dprQuery.addEventListener("change", onDprChange);
  };
  const onDprChange = () => {
    watchDpr();
    for (const [index, entry] of [...alive]) { entry.task?.cancel(); alive.delete(index); }
    pump();
  };
  watchDpr();
  return () => {
    stopped = true;
    observer.disconnect();
    resized.disconnect();
    dprQuery?.removeEventListener("change", onDprChange);
    document.removeEventListener("pointerup", selected);
    // The canvases stay for the next version, or go with the page.
    for (const entry of alive.values()) entry.task?.cancel();
  };
}
