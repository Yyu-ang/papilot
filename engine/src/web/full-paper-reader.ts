import type { PDFDocumentProxy } from 'pdfjs-dist';
import { DEFAULT_PDF_ZOOM, pdfZoom, PDF_ZOOM_STORAGE, readOutline, PDF_READER_COMMAND, PDF_READER_STATE, type PdfReaderCommand, type PdfReaderCrop, type PdfReaderPosition, type PdfReaderState } from './pdf-reader.ts';
import { fullPaperSearch } from './full-paper-search.ts';
import { minColumnHostWidth } from './paper.ts';
import { clearSoon, keepControls } from './reader-handoff.ts';

interface Place { anchor: string; offset: number; top: number; left: number; zoom: string; zoomScope?: string }
const memory = new Map<string, Place>();
function read(key: string): Place | undefined {
  try { return memory.get(key) ?? JSON.parse(localStorage.getItem(key) || 'null') ?? undefined; } catch { return memory.get(key); }
}

// Where the last reader was, on the new version's pages: the page and the
// PDF line at the top of the view. Switching between the full paper and the
// side-by-side pages opens the other view there.
let spot: { pdf: string; round: string; page: number; y: number; x?: number | null } | null = null;
// The round a reading place belongs to, whichever view keeps it: the full
// paper's `…:pdf:N` and the side-by-side pages' `…:compare:N`. Only a switch
// within a round hands its line on; a new round shows its own place.
const roundOf = (key: string) => key.replace(/:(pdf|compare):(\d+)$/, ':$2');

// The review opens PDF pages to insert before/after rows. Keep its rendering,
// but adapt those pages to the same navigation contract as the manuscript.
export function fullPaperReader(container: HTMLElement, root: HTMLElement, pdf: PDFDocumentProxy, key: string, restore: boolean, preparing?: number, options?: { crop?: PdfReaderCrop; onCrop?: (crop: PdfReaderCrop) => void; resolvePage?: (ref: { page: number; label: string }) => number; defaultZoom?: string; zoomStorage?: string }) {
  const document = container.ownerDocument, view = document.defaultView!;
  const documentBox = container.closest<HTMLElement>('.document')!;
  const defaultZoom = options?.defaultZoom ?? DEFAULT_PDF_ZOOM;
  const zoomStorage = options?.zoomStorage ?? PDF_ZOOM_STORAGE;
  // The other view was read here a moment ago: this one opens at that line.
  const handed = restore && spot && spot.pdf === (pdf.fingerprints[0] ?? '') && spot.round === roundOf(key) ? spot : null;
  let alive = true, initialized = false, tick = 0, timer: ReturnType<typeof setTimeout> | undefined;
  let saved = read(key), position: Place | undefined, globalZoom: string | null = null;
  try { globalZoom = localStorage.getItem(zoomStorage); } catch { /* Optional storage. */ }
  const savedZoom = saved && (saved.zoomScope === zoomStorage || (!saved.zoomScope && zoomStorage === PDF_ZOOM_STORAGE)) ? saved.zoom : undefined;
  const savedPage = handed ? handed.page + 1 : restore && saved ? Number(saved.anchor.split(':')[0]) + 1 : 1;
  let state: PdfReaderState = { pages: pdf.numPages, page: Number.isInteger(savedPage) ? Math.max(1, Math.min(pdf.numPages, savedPage)) : 1, zoom: { value: pdfZoom(savedZoom || globalZoom, defaultZoom), scale: 1 }, outline: [], section: -1, ...(preparing ? { preparing } : {}), pdf };
  // The pages of the version read: the full paper's, or side by side the new
  // version's, beside the old one's.
  const pages = () => [...container.querySelectorAll<HTMLElement>('[data-reader-page]')];
  const anchors = () => [...container.querySelectorAll<HTMLElement>('[data-reading-anchor]')].filter(item => !item.closest('[hidden]'));
  const top = (element: HTMLElement) => element.getBoundingClientRect().top - root.getBoundingClientRect().top;
  const capture = (): Place => {
    const list = anchors(), anchor = list.find(item => top(item) + item.offsetHeight > 0) || list.at(-1);
    return { anchor: anchor?.dataset.readingAnchor || '', offset: anchor ? -top(anchor) / Math.max(1, anchor.offsetHeight) : 0, top: root.scrollTop, left: root.scrollLeft, zoom: state.zoom.value, zoomScope: zoomStorage };
  };
  const goBack = (place: Place) => {
    const anchor = anchors().find(item => item.dataset.readingAnchor === place.anchor);
    root.scrollTop = anchor ? root.scrollTop + top(anchor) + place.offset * anchor.offsetHeight : place.top;
    root.scrollLeft = place.left;
  };
  const remember = () => {
    if (!position) return;
    saved = position; memory.set(key, saved);
    try { localStorage.setItem(key, JSON.stringify(saved)); } catch { /* Keep the tab-local place. */ }
  };
  const persist = () => {
    clearTimeout(timer);
    if (!initialized || !root.clientHeight) return;
    position = capture(); remember();
  };
  let announced: PdfReaderState | undefined;
  const announce = (force = false) => {
    if (!force && announced && announced.page === state.page && announced.section === state.section && announced.outline === state.outline && announced.zoom.value === state.zoom.value && announced.zoom.scale === state.zoom.scale && announced.find === state.find) return;
    announced = state;
    keepControls();
    view.dispatchEvent(new CustomEvent(PDF_READER_STATE, { detail: state }));
  };
  const search = fullPaperSearch(container, root, pdf, find => { state = { ...state, find }; announce(); }, options?.resolvePage);
  let activeColumn: { page: number; x: number } | null = null;
  const matchesX = (item: HTMLElement, x: number, pageWidth: number) => {
    if (item.dataset.pdfLeft === undefined || item.dataset.pdfRight === undefined) return true;
    const left = Number(item.dataset.pdfLeft), right = Number(item.dataset.pdfRight);
    return x >= left && (x < right || right >= pageWidth - 0.5);
  };
  const cropRange = (pageWidth: number) => {
    const left = currentCrop ? currentCrop[0] * pageWidth : 0,
      right = currentCrop ? currentCrop[2] * pageWidth : pageWidth;
    return { left, right, span: Math.max(1, right - left) };
  };
  const isBandHorizontallyReadable = (item: HTMLElement, rootBox: DOMRect, pageWidth: number) => {
    if (pageWidth > 0 && item.dataset.pdfLeft !== undefined && item.dataset.pdfRight !== undefined) {
      const colLeft = Number(item.dataset.pdfLeft), colRight = Number(item.dataset.pdfRight);
      const crop = cropRange(pageWidth);
      const visSpan = Math.min(colRight, crop.right) - Math.max(colLeft, crop.left);
      if (visSpan < minColumnHostWidth(colRight - colLeft)) return false;
    }
    const b = item.getBoundingClientRect();
    const overlap = Math.max(0, Math.min(b.right, rootBox.right) - Math.max(b.left, rootBox.left));
    const minVisible = Math.min(48, rootBox.width * 0.25, Math.max(0, b.width) * 0.5);
    return overlap >= Math.max(1, minVisible);
  };
  const isPdfXVisibleOnFullPage = (element: HTMLElement, x: number, pageWidth: number, rootBox: DOMRect) => {
    const crop = cropRange(pageWidth);
    if (x < crop.left - 1 || x > crop.right + 1) return false;
    const elemBox = element.getBoundingClientRect();
    if (root.scrollWidth <= root.clientWidth + 1 && elemBox.width <= rootBox.width + 1) return true;
    const minVis = Math.min(48, rootBox.width * 0.25);
    const headingX = elemBox.left + ((x - crop.left) / crop.span) * elemBox.width;
    const colRightPdf = x < pageWidth / 2 - 1 ? pageWidth / 2 : pageWidth;
    const headingRight = elemBox.left + ((colRightPdf - crop.left) / crop.span) * elemBox.width;
    return headingX < rootBox.right - minVis && headingRight > rootBox.left + minVis;
  };
  // The page the controls show, and the line of it at the top of the view,
  // in PDF points from the page's top; its top when it starts lower down.
  const currentSpot = (): { page: number; y: number; x: number | null; height: number } | null => {
    const element = pages()[state.page - 1];
    if (!element) return null;
    const height = Number(element.dataset.pdfHeight) || 0,
      pageWidth = Number(element.dataset.pdfWidth) || 0,
      rootBox = root.getBoundingClientRect();
    let y = 0, x: number | null = null;
    const verticallyVisible = [...element.querySelectorAll<HTMLElement>('[data-pdf-top]')].filter(
      item => !item.closest('[hidden]') && top(item) + item.offsetHeight > 0,
    );
    const horizontallyVisible = verticallyVisible.filter(item => isBandHorizontallyReadable(item, rootBox, pageWidth));
    const visibleBands = horizontallyVisible.length ? horizontallyVisible : verticallyVisible;
    const first = visibleBands[0];
    let band = first;
    if (first && first.dataset.pdfLeft !== undefined && activeColumn && activeColumn.page === state.page - 1) {
      const group = first.closest('.paper-columns');
      const preferred = visibleBands.find(
        item => item.closest('.paper-columns') === group && item.dataset.pdfLeft !== undefined && matchesX(item, activeColumn!.x, pageWidth),
      );
      if (preferred) band = preferred;
    } else if (
      first &&
      first.dataset.pdfLeft === undefined &&
      activeColumn?.page === state.page - 1 &&
      element.querySelector('[data-pdf-left]') &&
      !visibleBands.some(
        item => item.dataset.pdfLeft !== undefined && matchesX(item, activeColumn!.x, pageWidth),
      )
    ) {
      activeColumn = null;
    }
    const bandX = (item: HTMLElement | undefined): number | null => {
      if (!(pageWidth > 0)) return null;
      const crop = cropRange(pageWidth);
      if (item?.dataset.pdfLeft !== undefined && item.dataset.pdfRight !== undefined) {
        const colLeft = Math.max(Number(item.dataset.pdfLeft), crop.left),
          colRight = Math.min(Number(item.dataset.pdfRight), crop.right),
          colSpan = Math.max(1, colRight - colLeft),
          box = item.getBoundingClientRect();
        if (box.width > 1 && rootBox.left > box.left + 1) {
          return Math.max(colLeft, Math.min(colRight, colLeft + ((rootBox.left - box.left) / box.width) * colSpan));
        }
        return colLeft;
      }
      const elemBox = element.getBoundingClientRect();
      const viewLeft =
        elemBox.width > 1 && rootBox.left > elemBox.left + 1
          ? Math.max(crop.left, Math.min(crop.right, crop.left + ((rootBox.left - elemBox.left) / elemBox.width) * crop.span))
          : crop.left;
      const viewRight =
        elemBox.width > 1
          ? Math.max(crop.left, Math.min(crop.right, crop.left + ((rootBox.right - elemBox.left) / elemBox.width) * crop.span))
          : crop.right;
      if (
        activeColumn &&
        activeColumn.page === state.page - 1 &&
        activeColumn.x >= viewLeft - 1 &&
        activeColumn.x <= viewRight - 1 &&
        isPdfXVisibleOnFullPage(element, activeColumn.x, pageWidth, rootBox)
      ) {
        return Math.max(crop.left, Math.min(crop.right, activeColumn.x));
      }
      if (elemBox.width > 1 && rootBox.left > elemBox.left + 1) {
        return viewLeft;
      }
      return crop.left > 0.5 ? crop.left : null;
    };
    if (top(element) < 0) {
      const start = Number(band?.dataset.pdfTop ?? 0), end = Number(band?.dataset.pdfBottom ?? 0);
      if (band) {
        y = start + Math.max(0, Math.min(1, -top(band) / Math.max(1, band.offsetHeight))) * (end - start);
        x = bandX(band);
      }
    } else {
      x = bandX(band);
    }
    return { page: state.page - 1, y, x, height };
  };
  const capturePosition = (): PdfReaderPosition | null => {
    const place = currentSpot();
    if (!place) return null;
    return { page: place.page + 1, left: place.x ?? 0, top: Math.max(0, place.height - place.y) };
  };
  state.capture = capturePosition;
  let handedSpot: { page: number; y: number; x?: number | null; scrollTop: number } | null = null;
  const mark = () => {
    const place = currentSpot();
    if (!place) return;
    if (handedSpot && handedSpot.page === place.page) {
      spot = { pdf: pdf.fingerprints[0] ?? '', round: roundOf(key), page: handedSpot.page, y: handedSpot.y, x: handedSpot.x ?? place.x };
      return;
    }
    spot = { pdf: pdf.fingerprints[0] ?? '', round: roundOf(key), page: place.page, y: place.y, x: place.x };
  };
  const update = () => {
    const list = pages();
    const visible = list.map((element, index) => ({ index, fraction: Math.max(0, Math.min(root.clientHeight, top(element) + element.offsetHeight) - Math.max(0, top(element))) / Math.max(1, element.offsetHeight) }));
    // Like PDF.js, keep a fully visible current page; otherwise report the
    // most visible page, including at the end of a short PDF on a tall phone.
    const current = visible[state.page - 1];
    const page = current?.fraction === 1 ? current.index : visible.sort((a, b) => b.fraction - a.fraction)[0]?.index ?? 0;
    const rootBox = root.getBoundingClientRect();
    if (activeColumn && activeColumn.page !== page) {
      activeColumn = null;
    } else if (activeColumn) {
      const activeEl = list[page];
      const activeWidth = Number(activeEl?.dataset.pdfWidth) || 0;
      const colBands = activeEl ? [...activeEl.querySelectorAll<HTMLElement>('[data-pdf-left]')] : [];
      const activeVisible = colBands.length
        ? colBands.some(
            item =>
              !item.closest('[hidden]') &&
              matchesX(item, activeColumn!.x, activeWidth) &&
              isBandHorizontallyReadable(item, rootBox, activeWidth),
          )
        : Boolean(activeEl && activeWidth > 0 && isPdfXVisibleOnFullPage(activeEl, activeColumn.x, activeWidth, rootBox));
      if (!activeVisible) activeColumn = null;
    }
    const outlineItemVisibleOnPage = (element: HTMLElement, item: typeof state.outline[number], band: HTMLElement | undefined) => {
      const pageWidth = Number(element.dataset.pdfWidth) || 0;
      if (item.left != null && pageWidth > 0) {
        const crop = cropRange(pageWidth);
        if (item.left < crop.left - 1 || item.left > crop.right + 1) return false;
      }
      if (!band || band.dataset.pdfLeft === undefined) {
        if (item.left != null && pageWidth > 0) {
          if (!isPdfXVisibleOnFullPage(element, item.left, pageWidth, rootBox)) return false;
          if (activeColumn && activeColumn.page === item.page - 1 && item.left >= pageWidth / 2 - 1 && activeColumn.x < pageWidth / 2 - 1) return false;
        }
        return true;
      }
      if (item.left != null && !matchesX(band, item.left, pageWidth)) return false;
      if (!isBandHorizontallyReadable(band, rootBox, pageWidth)) return false;
      if (activeColumn && activeColumn.page === item.page - 1 && Number(band.dataset.pdfLeft) > activeColumn.x + 1) return false;
      return true;
    };
    let section = -1;
    state.outline.forEach((item, index) => {
      const itemPage = item.page - 1, element = list[itemPage];
      if (!element) return;
      if (itemPage === page) {
        const band = resolveBand(element, item.top, item.left ?? null);
        if (!outlineItemVisibleOnPage(element, item, band)) return;
      }
      if (destination(element, item.top, item.left ?? null) <= root.scrollTop + root.clientHeight * 0.4) section = index;
    });
    if (root.scrollTop + root.clientHeight >= root.scrollHeight - 2 && state.outline.length) {
      const lastItem = state.outline[state.outline.length - 1];
      const lastEl = list[lastItem.page - 1];
      const lastBand = lastEl ? resolveBand(lastEl, lastItem.top, lastItem.left ?? null) : undefined;
      if (lastEl && outlineItemVisibleOnPage(lastEl, lastItem, lastBand)) section = state.outline.length - 1;
    }
    state = { ...state, page: page + 1, section };
    announce();
    mark();
  };
  function resolveBand(element: HTMLElement, y: number | null, x: number | null = null) {
    const height = Number(element.dataset.pdfHeight), pageWidth = Number(element.dataset.pdfWidth) || 0,
      fromTop = y === null ? 0 : height - y;
    const bands = [...element.querySelectorAll<HTMLElement>('[data-pdf-top]')].filter(item => !item.closest('[hidden]'));
    return (
      (x !== null
        ? bands.find(item =>
            Number(item.dataset.pdfTop) <= fromTop &&
            Number(item.dataset.pdfBottom) >= fromTop &&
            matchesX(item, x, pageWidth))
        : undefined) ||
      bands.find(item =>
        Number(item.dataset.pdfTop) <= fromTop &&
        Number(item.dataset.pdfBottom) >= fromTop) ||
      (x !== null
        ? bands.find(item =>
            Number(item.dataset.pdfBottom) >= fromTop &&
            matchesX(item, x, pageWidth))
        : undefined) ||
      bands.find(item => Number(item.dataset.pdfBottom) >= fromTop) ||
      bands.at(-1)
    );
  }
  // Bookmarks use PDF coordinates. Find the surviving visible PDF band at that
  // position (honoring column x when supplied); a heading replaced by a change
  // lands at that change's before/after row.
  function destination(element: HTMLElement, y: number | null, x: number | null = null) {
    const pageTop = root.scrollTop + top(element);
    if (y === null) return pageTop;
    const height = Number(element.dataset.pdfHeight), fromTop = height - y;
    const band = resolveBand(element, y, x);
    if (!band) return pageTop;
    const start = Number(band.dataset.pdfTop), end = Number(band.dataset.pdfBottom);
    return Math.max(pageTop, root.scrollTop + top(band) + Math.max(0, Math.min(1, (fromTop - start) / Math.max(1, end - start))) * band.offsetHeight);
  }
  function destinationLeft(element: HTMLElement, y: number | null, x: number | null): number | undefined {
    if (x === null) return undefined;
    const pageWidth = Number(element.dataset.pdfWidth) || 0;
    if (!(pageWidth > 0)) return undefined;
    const elemBox = element.getBoundingClientRect(), rootBox = root.getBoundingClientRect();
    if (root.scrollWidth <= root.clientWidth + 1 && elemBox.width <= rootBox.width + 1) return undefined;
    const cropLeft = currentCrop ? currentCrop[0] * pageWidth : 0,
      cropRight = currentCrop ? currentCrop[2] * pageWidth : pageWidth,
      cropSpan = Math.max(1, cropRight - cropLeft);
    const band = resolveBand(element, y, x);
    let targetLeft: number;
    let isColRight = false;
    if (band && band.dataset.pdfLeft !== undefined && band.dataset.pdfRight !== undefined) {
      const colLeft = Math.max(Number(band.dataset.pdfLeft), cropLeft),
        colRight = Math.min(Number(band.dataset.pdfRight), cropRight),
        colSpan = Math.max(1, colRight - colLeft),
        box = band.getBoundingClientRect();
      isColRight = colLeft > cropLeft + 0.5;
      targetLeft = box.left + (Math.max(0, Math.min(colSpan, x - colLeft)) / colSpan) * box.width;
    } else {
      targetLeft = elemBox.left + (Math.max(0, Math.min(cropSpan, x - cropLeft)) / cropSpan) * elemBox.width;
    }
    const minVisibleX = Math.min(48, rootBox.width * 0.25);
    if (targetLeft >= rootBox.left && targetLeft < rootBox.right - minVisibleX) return undefined;
    const paddingLeft = isColRight || x > cropLeft + 0.5
      ? 0
      : parseFloat(getComputedStyle(root).paddingLeft) || 0;
    return Math.max(0, root.scrollLeft + targetLeft - rootBox.left - paddingLeft);
  }
  const goTo = (page: number, y: number | null = null, x: number | null = null) => {
    const number = Math.max(1, Math.min(pdf.numPages, page)), element = pages()[number - 1];
    if (!element) return;
    handedSpot = null;
    activeColumn = x !== null ? { page: number - 1, x } : null;
    state = { ...state, page: number };
    if (state.zoom.value === 'page-fit') resize();
    const targetTop = destination(element, y, x), targetLeft = destinationLeft(element, y, x);
    root.scrollTo({ top: targetTop, ...(targetLeft !== undefined ? { left: targetLeft } : {}), behavior: 'instant' });
    position = capture();
    state = { ...state, page: number };
    root.focus({ preventScroll: true }); update();
  };
  let currentCrop = options?.crop;
  let lastSize: [number, number] | null = null;
  const resize = () => {
    if (!root.clientWidth || !root.clientHeight) return;
    lastSize = [root.clientWidth, root.clientHeight];
    // ResizeObserver runs after layout changes; measure on scroll, before a
    // toolbar wraps or the pane changes width, rather than at that late point.
    const keep = initialized ? position : restore ? saved : undefined;
    const list = pages(), width = Number(list[0]?.dataset.pdfWidth), page = list[state.page - 1];
    if (!width || !page) return;
    const style = getComputedStyle(root), available = root.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    // Side by side, the width holds both versions' pages and the column between.
    const columns = documentBox.classList.contains('compare-view') ? 2 : 1,
      gap = columns > 1 ? parseFloat(getComputedStyle(documentBox).getPropertyValue('--compare-gutter')) || 0 : 0;
    const cropWidth = currentCrop ? Math.max(0.01, currentCrop[2] - currentCrop[0]) : 1;
    const pageWidth = width * (columns > 1 ? cropWidth : 1);
    const fit = (available - gap) / (pageWidth * 96 / 72 * columns);
    let scale = Math.max(0.1, state.zoom.value === 'page-width' || state.zoom.value === 'page-fit' ? fit : Number(state.zoom.value));
    const size = (value: number) => { documentBox.style.width = `${pageWidth * 96 / 72 * value * columns + gap}px`; };
    documentBox.style.maxWidth = 'none';
    size(scale);
    const fitTarget = columns > 1 ? page.closest<HTMLElement>('.compare-row') ?? page : page;
    if (state.zoom.value === 'page-fit') {
      // Review pages include fixed-height controls and inserted before/after
      // strips. Measure that layout, rather than the unexpanded PDF's height.
      const height = root.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
      if (fitTarget.getBoundingClientRect().height > height) {
        let low = 0.1, high = scale;
        for (let step = 0; step < 12 && (high - low) * width * 96 / 72 > 0.5; step++) {
          const middle = (low + high) / 2; size(middle);
          if (fitTarget.getBoundingClientRect().height <= height) low = middle; else high = middle;
        }
        scale = low; size(scale);
      }
    }
    state = { ...state, zoom: { ...state.zoom, scale } };
    if (keep) goBack(keep);
    if (handedSpot) handedSpot.scrollTop = root.scrollTop;
    initialized = true; position = capture(); update();
  };
  const zoom = (value: string, origin?: [number, number]) => {
    handedSpot = null;
    // Anchor the actual slice under the fingers: a whole review page also
    // contains controls whose height does not scale with its PDF content.
    const hit = origin && document.elementFromPoint(...origin)?.closest<HTMLElement>('.paper-slice,.pdf-strip,[data-reading-anchor],[data-reader-page]');
    const element = hit && container.contains(hit) ? hit : undefined, before = element?.getBoundingClientRect();
    const point = origin && before?.width && before.height ? [(origin[0] - before.left) / before.width, (origin[1] - before.top) / before.height] : undefined;
    const page = state.page;
    state = { ...state, zoom: { ...state.zoom, value: pdfZoom(value, defaultZoom) } };
    if (value === 'page-fit') goTo(page); else resize();
    if (element && point && origin) {
      const after = element.getBoundingClientRect();
      root.scrollLeft += after.left + point[0] * after.width - origin[0];
      root.scrollTop += after.top + point[1] * after.height - origin[1];
    }
    persist(); update();
    try { localStorage.setItem(zoomStorage, state.zoom.value); } catch { /* Optional storage. */ }
  };
  const command = (event: Event) => {
    const action = (event as CustomEvent<PdfReaderCommand>).detail;
    if (action.type === 'state') announce(true);
    else if (action.type === 'page') goTo(action.page);
    else if (action.type === 'jump') goTo(action.page, action.top, action.left ?? null);
    else if (action.type === 'outline') { const item = state.outline[action.index]; if (item) goTo(item.page, item.top, item.left ?? null); }
    else if (action.type === 'zoom') zoom(action.value);
    else if (action.type === 'zoomBy') zoom(String(Math.max(0.1, Math.min(10, state.zoom.scale * action.factor))));
    else if (action.type === 'crop') options?.onCrop?.(action.crop);
    else if (action.type === 'find') search.search(action.query, action.again, action.previous);
    else if (action.type === 'closeFind') search.close();
  };
  const scroll = () => {
    if (handedSpot && Math.abs(root.scrollTop - handedSpot.scrollTop) > 1) handedSpot = null;
    position = capture();
    cancelAnimationFrame(tick); tick = requestAnimationFrame(update);
    clearTimeout(timer); timer = setTimeout(persist, 150);
  };
  const wheel = (event: WheelEvent) => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault(); zoom(String(Math.max(0.1, Math.min(10, state.zoom.scale * Math.exp(-event.deltaY / 100)))), [event.clientX, event.clientY]);
  };
  let pinch: number | null = null;
  const spread = (touches: TouchList) => Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY);
  const touchStart = (event: TouchEvent) => { if (event.touches.length === 2) pinch = spread(event.touches); };
  const touchMove = (event: TouchEvent) => {
    if (pinch === null || event.touches.length !== 2) return;
    event.preventDefault();
    const distance = spread(event.touches);
    if (pinch > 0) zoom(String(Math.max(0.1, Math.min(10, state.zoom.scale * distance / pinch))), [(event.touches[0].clientX + event.touches[1].clientX) / 2, (event.touches[0].clientY + event.touches[1].clientY) / 2]);
    pinch = distance;
  };
  const touchEnd = () => { pinch = null; };
  const observer = new ResizeObserver(() => {
    if (lastSize && lastSize[0] === root.clientWidth && lastSize[1] === root.clientHeight) return;
    resize();
  });
  // Hosts may replay an open search in response to the initial state event.
  view.addEventListener(PDF_READER_COMMAND, command);
  resize(); observer.observe(root);
  const trackColumn = (event: Event) => {
    const target = event.target as Element | null;
    const col = target?.closest<HTMLElement>('.paper-column');
    const pageEl = col?.closest<HTMLElement>('[data-reader-page]');
    if (col && pageEl && col.dataset.colLeft !== undefined) {
      handedSpot = null;
      activeColumn = { page: Number(pageEl.dataset.readerPage), x: Number(col.dataset.colLeft) };
      mark();
    }
  };
  if (handed) {
    const element = pages()[handed.page];
    if (element) {
      state = { ...state, page: handed.page + 1 };
      if (handed.x != null) activeColumn = { page: handed.page, x: handed.x };
      if (state.zoom.value === 'page-fit') {
        const target = element.closest<HTMLElement>('.compare-row') ?? element;
        root.scrollTop = 0;
        const rect = target.getBoundingClientRect(), rootRect = root.getBoundingClientRect();
        if (rect.top < rootRect.top - 1 || rect.bottom > rootRect.bottom + 1) {
          root.scrollTop = destination(target, null);
        }
        root.scrollLeft = 0;
        handedSpot = { page: handed.page, y: handed.y, x: handed.x, scrollTop: root.scrollTop };
      } else {
        const handedY = Number(element.dataset.pdfHeight) - handed.y;
        const handedLeft = destinationLeft(element, handedY, handed.x ?? null);
        root.scrollTop = destination(element, handedY, handed.x ?? null);
        if (handedLeft !== undefined) root.scrollLeft = handedLeft;
        // A line near the end of the page may leave the next page the most
        // visible here; then the page itself starts the view, so the controls
        // show the same page as before the switch.
        const shown = (item: HTMLElement) => Math.max(0, Math.min(root.clientHeight, top(item) + item.offsetHeight) - Math.max(0, top(item)));
        if (pages().some(item => item !== element && shown(item) > shown(element))) root.scrollTop += top(element);
      }
      position = capture(); update();
    }
  }
  void readOutline(pdf).then(outline => { if (alive) { state = { ...state, outline }; update(); } }, () => {});
  view.addEventListener('pagehide', persist);
  container.addEventListener('pointerdown', trackColumn, { passive: true });
  container.addEventListener('focusin', trackColumn);
  root.addEventListener('scroll', scroll, { passive: true });
  root.addEventListener('wheel', wheel, { passive: false });
  root.addEventListener('touchstart', touchStart, { passive: true });
  root.addEventListener('touchmove', touchMove, { passive: false });
  root.addEventListener('touchend', touchEnd);
  root.addEventListener('touchcancel', touchEnd);
  return {
    restored: Boolean(restore && saved) || Boolean(handed),
    setCrop(next?: PdfReaderCrop) {
      currentCrop = next;
      if (documentBox.classList.contains('compare-view') || state.zoom.value === 'page-fit') resize();
      else update();
    },
    dispose() {
      // React may already have replaced the pages before effect cleanup runs.
      // Keep the last measured place, not a measurement of the new geometry.
      remember(); alive = false; clearTimeout(timer); cancelAnimationFrame(tick); observer.disconnect(); search.dispose();
      container.removeEventListener('pointerdown', trackColumn); container.removeEventListener('focusin', trackColumn);
      root.removeEventListener('scroll', scroll); root.removeEventListener('wheel', wheel);
      root.removeEventListener('touchstart', touchStart); root.removeEventListener('touchmove', touchMove); root.removeEventListener('touchend', touchEnd); root.removeEventListener('touchcancel', touchEnd);
      view.removeEventListener(PDF_READER_COMMAND, command); view.removeEventListener('pagehide', persist);
      documentBox.style.removeProperty('width'); documentBox.style.removeProperty('max-width');
      clearSoon(view);
    },
  };
}
