import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import * as pdfjs from "pdfjs-dist";
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from "pdfjs-dist";
type TextContent = Awaited<ReturnType<PDFPageProxy["getTextContent"]>>;
import worker from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import type { ChangeBlock } from "../types.ts";
import { t } from "./i18n.ts";
import { paperPlan, type Cut, type PlacedChange } from "./paper.ts";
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
  pages: Cut[][];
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

export function FullPaper({
  url,
  passes,
  errors,
  changes,
  render,
  scrollRoot,
  onReady,
  onUnavailable,
  place,
  restorePlace = true,
  active = true,
  crop,
  onCrop,
  resource,
}: {
  url: string;
  resource?: (url: string) => Promise<string>;
  passes?: string;
  errors?: string[];
  changes: PlacedChange[];
  render: (block: ChangeBlock, index: number) => ReactNode;
  scrollRoot: RefObject<HTMLElement | null>;
  onReady: (restored: boolean) => void;
  onUnavailable: () => void;
  place: string;
  restorePlace?: boolean;
  /** False while another view is shown: the PDF stays loaded, its pages are
   *  not rendered. */
  active?: boolean;
  crop?: PdfReaderCrop;
  onCrop?: (crop: PdfReaderCrop) => void;
}) {
  const [loaded, setLoaded] = useState<Loaded | null>(null),
    [error, setError] = useState(""),
    [started, setStarted] = useState(() => Date.now()),
    [now, setNow] = useState(() => Date.now()),
    shown = useRef<PDFDocumentProxy | null>(null),
    announced = useRef(false),
    // Where the change being reviewed was on screen before a newer version
    // replaced the pages, so that it stays there.
    anchor = useRef<{ stop: string; offset: number } | null>(null);
  useEffect(() => {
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
  }, [url, passes, resource]);
  // A newer version replaces the one on screen once its pages are in place.
  useEffect(() => {
    const previous = shown.current;
    shown.current = loaded?.pdf ?? null;
    if (previous && previous !== shown.current) void previous.loadingTask.destroy();
  }, [loaded]);
  useEffect(() => {
    // Only the first wait shows a clock here; the toolbar times a later one.
    if (loaded || error) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [loaded, error]);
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
        }),
      },
    [loaded, changes],
  );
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
      <div className="paper-status" role="alert">
        <p>{t("The full PDF could not be loaded.")}</p>
        <button className="ghost" onClick={onUnavailable}>
          {t("Changes")}
        </button>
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
}) {
  const box = useRef<HTMLDivElement>(null),
    ready = useRef(onReady),
    cropRef = useRef(crop),
    onCropRef = useRef(onCrop);
  ready.current = onReady;
  cropRef.current = crop;
  onCropRef.current = onCrop;
  const cropped = Boolean(crop && (crop[0] > 0 || crop[2] < 1)),
    cropSpan = cropped && crop ? Math.max(0.01, crop[2] - crop[0]) : 1,
    paperStyle: CSSProperties | undefined = cropped && crop ? { ["--paper-crop-scale" as string]: (1 / cropSpan).toFixed(4), ["--paper-crop-shift" as string]: crop[0].toFixed(4), ["--papilot-crop-left" as string]: `${crop[0] * 100}%` } : undefined;
  useEffect(() => paint(box.current!, paper, scrollRoot.current), [paper, scrollRoot, cropSpan]);
  // Align each change strip's horizontal crop with its actual page coordinates,
  // so two-column strips crop only the outer page margin and never clip text.
  useLayoutEffect(() => {
    const root = box.current;
    if (!root) return;
    const cLeft = cropped && crop ? crop[0] * paper.width : 0,
      cRight = cropped && crop ? crop[2] * paper.width : paper.width;
    root.querySelectorAll<HTMLElement>(".side .pdf-strip").forEach((strip) => {
      if (!cropped || !crop) {
        strip.style.removeProperty("--paper-crop-scale");
        strip.style.removeProperty("--paper-crop-shift");
        strip.style.removeProperty("--papilot-crop-left");
        return;
      }
      const sLeft = Number(strip.dataset.stripLeft ?? 0),
        sWidth = Number(strip.dataset.stripWidth ?? paper.width);
      if (!(sWidth > 0)) return;
      const visLeft = Math.max(sLeft, cLeft),
        visRight = Math.min(sLeft + sWidth, cRight);
      if (visRight <= visLeft + 1) {
        strip.style.setProperty("--paper-crop-scale", "1");
        strip.style.setProperty("--paper-crop-shift", "0");
        strip.style.setProperty("--papilot-crop-left", "0%");
        return;
      }
      const relShift = (visLeft - sLeft) / sWidth,
        relSpan = Math.max(0.01, (visRight - visLeft) / sWidth);
      strip.style.setProperty("--paper-crop-scale", (1 / relSpan).toFixed(4));
      strip.style.setProperty("--paper-crop-shift", relShift.toFixed(4));
      strip.style.setProperty("--papilot-crop-left", `${relShift * 100}%`);
    });
  }, [paper, cropped, crop?.[0], crop?.[2]]);
  // The pages exist now: the selected change can be scrolled to, before
  // they are painted.
  useLayoutEffect(() => {
    const reader = fullPaperReader(box.current!, scrollRoot.current!, paper.pdf, place, restorePlace, preparing, { crop: cropRef.current, onCrop: (next) => onCropRef.current?.(next) });
    ready.current(reader.restored);
    return () => reader.dispose();
  }, [paper, place, restorePlace, preparing]);
  const context = (cut: Cut) => cut.context.length > 0 && (
    <div className="paper-context">
      <div
        className="paper-band"
        style={{ aspectRatio: `${paper.width} / ${cut.bottom - cut.top}` }}
      >
        {cut.context.map(([left, top, right, bottom]) => (
          <div
            key={`${left}:${top}:${right}:${bottom}`}
            className="paper-slice"
            data-left={left}
            data-right={right}
            data-top={top}
            data-bottom={bottom}
            style={{
              left: `${left / paper.width * 100}%`,
              top: `${(top - cut.top) / (cut.bottom - cut.top) * 100}%`,
              width: `${(right - left) / paper.width * 100}%`,
              height: `${(bottom - top) / (cut.bottom - cut.top) * 100}%`,
              ...(cropped && crop ? { ["--papilot-crop-left" as string]: `${Math.max(0, (crop[0] * paper.width - left) / Math.max(1, right - left)) * 100}%` } : {}),
            }}
          />
        ))}
      </div>
    </div>
  );
  return (
    <div className="paper" ref={box} data-cropped={cropped || undefined} data-partial={preparing ? "true" : undefined} style={paperStyle}>
      {paper.before.map((c) => (
        <Fragment key={c.index}>{render(c.block, c.index)}</Fragment>
      ))}
      {paper.pages.map((cuts, page) => (
        <section className="paper-page" data-page={page} data-page-label={paper.labels?.[page] ?? String(page + 1)} data-reader-page={page} data-pdf-width={paper.width} data-pdf-height={paper.height} key={page}>
          {cuts.map((cut, i) => (
            <div key={i} data-reading-anchor={`${page}:${i}`} data-pdf-top={cut.top} data-pdf-bottom={cut.bottom}>
              {cut.shown.map(c => (
                <Fragment key={c.index}>{render(c.block, c.index)}</Fragment>
              ))}
              {context(cut)}
            </div>
          ))}
        </section>
      ))}
    </div>
  );
}

// The page's words over each slice, selectable as in the manuscript's PDF:
// the slice's own words only, placed where the page has them. pdf.js's
// end-of-content box keeps a drag through empty space from selecting the
// rest of the page, as its viewer does.
async function text(content: TextContent, page: PDFPageProxy, slices: HTMLElement[], scale: number, entry: { layers: HTMLElement[] }, live: () => boolean) {
  const viewport = page.getViewport({ scale });
  for (const slice of slices) {
    const left = Number(slice.dataset.left) * scale, top = Number(slice.dataset.top) * scale,
      right = Number(slice.dataset.right) * scale, bottom = Number(slice.dataset.bottom) * scale;
    const items = content.items.filter((item) => {
      if (!("str" in item)) return false;
      const [, , , , x, y] = pdfjs.Util.transform(viewport.transform, item.transform);
      return x >= left - 1 && x < right && y > top && y <= bottom + 1;
    });
    slice.querySelectorAll(".textLayer").forEach((layer) => layer.remove());
    if (!items.length) continue;
    const layer = document.createElement("div");
    layer.className = "textLayer";
    layer.style.setProperty("--total-scale-factor", String(scale));
    layer.style.left = `${-left}px`;
    layer.style.top = `${-top}px`;
    await new pdfjs.TextLayer({ textContentSource: { ...content, items }, container: layer, viewport }).render();
    if (!live()) return;
    const end = document.createElement("div");
    end.className = "endOfContent";
    layer.append(end);
    layer.addEventListener("pointerdown", () => layer.classList.add("selecting"));
    slice.append(layer);
    entry.layers.push(layer);
  }
}

// Paints each page into its slices while it is within about a screen and a
// half of the viewport, and frees the canvases again further away.
function paint(container: HTMLElement, paper: Paper, root: HTMLElement | null) {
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
        cssWidth = element.querySelector<HTMLElement>(".paper-band")?.clientWidth || element.clientWidth,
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
      for (const slice of slices) {
        const top = Math.max(0, Math.round(Number(slice.dataset.top) * scale)),
          bottom = Math.min(source.height, Math.round(Number(slice.dataset.bottom) * scale)),
          left = Math.max(0, Math.round(Number(slice.dataset.left) * scale)),
          right = Math.min(source.width, Math.round(Number(slice.dataset.right) * scale));
        if (bottom - top < 1 || right - left < 1) continue;
        const canvas = document.createElement("canvas");
        canvas.width = right - left;
        canvas.height = bottom - top;
        canvas.getContext("2d")!.drawImage(source, left, top, right - left, bottom - top, 0, 0, right - left, bottom - top);
        slice.querySelectorAll("canvas").forEach(free);
        slice.append(canvas);
        entry.canvases.push(canvas);
      }
      source.width = source.height = 0;
      // Painted pages stay even if their words cannot be read.
      const live = () => !stopped && alive.get(index) === entry;
      try {
        if (!contents.has(index)) contents.set(index, page.getTextContent());
        const content = await contents.get(index)!;
        if (live()) await text(content, page, slices, cssWidth / size.width, entry, live);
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
