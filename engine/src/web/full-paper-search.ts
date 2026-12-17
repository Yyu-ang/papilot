import type { PDFDocumentProxy } from 'pdfjs-dist';
import { EventBus, FindState, PDFFindController, SimpleLinkService } from 'pdfjs-dist/legacy/web/pdf_viewer.mjs';
import { stripMatchesPhysicalPage } from './paper.ts';

// Use PDF.js's matching engine in both readers (including accents and matches
// spanning text runs). The review maps the results into its surviving slices.
export function fullPaperSearch(container: HTMLElement, root: HTMLElement, pdf: PDFDocumentProxy, onChange: (state: { current: number; total: number; notFound: boolean }) => void, resolvePage?: (ref: { page: number; label: string }) => number) {
  const bus = new EventBus();
  class Links extends SimpleLinkService {
    override get pagesCount() { return pdf.numPages; }
    override get page() {
      const pages = [...container.querySelectorAll<HTMLElement>('[data-reader-page]')];
      return Math.max(1, pages.findIndex(page => page.getBoundingClientRect().bottom > root.getBoundingClientRect().top) + 1);
    }
    // Match geometry below scrolls the paper only, never the embedding document.
    override set page(_page: number) {}
  }
  const find = new PDFFindController({ eventBus: bus, linkService: new Links() });
  find.setDocument(pdf);
  const text = new Map<number, Promise<Awaited<ReturnType<Awaited<ReturnType<PDFDocumentProxy['getPage']>>['getTextContent']>>>>();
  let alive = true, generation = 0, query = '', revealed = '', count = { current: 0, total: 0, notFound: false };
  const clear = () => container.querySelectorAll('.paper-find-mark').forEach(mark => mark.remove());
  const update = async () => {
    const version = ++generation;
    clear();
    if (!find.highlightMatches) return;
    const selected = find.selected;
    if (!selected) return;
    const revealKey = `${query}:${selected.pageIdx}:${selected.matchIdx}`;
    for (let pageIndex = 0; pageIndex < pdf.numPages; pageIndex++) {
      const matches = find.pageMatches?.[pageIndex], lengths = find.pageMatchesLength?.[pageIndex];
      const page = container.querySelector<HTMLElement>(`[data-reader-page="${pageIndex}"]`);
      if (!matches?.length || !lengths || !page) continue;
      if (!text.has(pageIndex)) text.set(pageIndex, pdf.getPage(pageIndex + 1).then(page => page.getTextContent({ disableNormalization: true })));
      const content = await text.get(pageIndex)!;
      if (!alive || version !== generation) return;
      const hasRenderedBox = (el: HTMLElement) => {
        if (el.closest('[hidden], [data-blank="true"]')) return false;
        const b = el.getBoundingClientRect();
        return b.width > 0 && b.height > 0;
      };
      const slices = [...page.querySelectorAll<HTMLElement>('.paper-slice')].filter(hasRenderedBox);
      const height = Number(page.dataset.pdfHeight);
      const pageLabel = page.dataset.pageLabel;
      const stripBelongsToPage = (strip: HTMLElement) =>
        stripMatchesPhysicalPage(
          {
            page: strip.dataset.stripPage !== undefined ? Number(strip.dataset.stripPage) : undefined,
            label: strip.dataset.page,
          },
          pageIndex,
          pageLabel,
          resolvePage,
        );
      let offset = 0;
      for (const item of content.items) {
        if (!('str' in item)) continue;
        const start = offset;
        // PDF.js maps normalized results back to text without synthetic EOLs.
        offset += item.str.length;
        for (const [index, match] of matches.entries()) {
          if (match >= offset || match + lengths[index] <= start || !item.str.length) continue;
          const selectedMatch = pageIndex === selected.pageIdx && index === selected.matchIdx;
          const left = item.transform[4] + item.width * Math.max(0, match - start) / item.str.length;
          const right = item.transform[4] + item.width * Math.min(item.str.length, match + lengths[index] - start) / item.str.length;
          const bottom = height - item.transform[5], top = bottom - item.height;
          const minOverlapX = Math.min(1, Math.max(0.01, (right - left) * 0.25)),
            minOverlapY = Math.min(1, Math.max(0.01, (bottom - top) * 0.25));
          const overlapArea = (ax0: number, ay0: number, ax1: number, ay1: number) => {
            const dx = Math.min(ax1, right) - Math.max(ax0, left),
              dy = Math.min(ay1, bottom) - Math.max(ay0, top);
            return dx > 0 && dy > 0 ? dx * dy : 0;
          };
          const findMatchingStrip = (scope: ParentNode) => {
            let best: { el: HTMLElement; area: number } | undefined;
            for (const strip of scope.querySelectorAll<HTMLElement>('.pdf-strip[data-strip-side="after"]')) {
              if (!hasRenderedBox(strip) || !stripBelongsToPage(strip)) continue;
              const sTop = Number(strip.dataset.stripTop),
                sHeight = Number(strip.dataset.stripHeight),
                sLeft = Number(strip.dataset.stripLeft ?? 0),
                sWidth = Number(strip.dataset.stripWidth ?? 0);
              if (!Number.isFinite(sTop) || !(sWidth > 0) || !(sHeight > 0)) continue;
              const area = overlapArea(sLeft, sTop, sLeft + sWidth, sTop + sHeight);
              if (area > (best?.area ?? 0)) best = { el: strip, area };
            }
            return best;
          };
          const bestStrip = findMatchingStrip(page) || findMatchingStrip(container);
          let bestSliceArea = 0;
          for (const slice of slices) {
            const area = overlapArea(
              Number(slice.dataset.left),
              Number(slice.dataset.top),
              Number(slice.dataset.right),
              Number(slice.dataset.bottom),
            );
            if (area > bestSliceArea) bestSliceArea = area;
          }
          let target: HTMLElement | undefined;
          // If a rendered after strip owns more of the match than any surviving
          // PDF slice (avoiding small ascender overhangs into adjacent slices),
          // resolve directly to that rendered strip.
          if (bestStrip && bestStrip.area > bestSliceArea) {
            target = bestStrip.el;
          } else {
            for (const slice of slices) {
              const x0 = Number(slice.dataset.left), x1 = Number(slice.dataset.right), y0 = Number(slice.dataset.top), y1 = Number(slice.dataset.bottom);
              const x = Math.max(x0, left), y = Math.max(y0, top), r = Math.min(x1, right), b = Math.min(y1, bottom);
              if (r - x < minOverlapX || b - y < minOverlapY) continue;
              const mark = container.ownerDocument.createElement('span');
              mark.className = 'paper-find-mark' + (selectedMatch ? ' selected' : '');
              Object.assign(mark.style, { left: `${(x - x0) / (x1 - x0) * 100}%`, top: `${(y - y0) / (y1 - y0) * 100}%`, width: `${(r - x) / (x1 - x0) * 100}%`, height: `${(b - y) / (y1 - y0) * 100}%` });
              slice.append(mark); target ||= mark;
            }
            target ||= bestStrip?.el;
          }
          target ||= [...page.querySelectorAll<HTMLElement>('[data-pdf-top]')].find(band =>
            !band.closest('[hidden]') &&
            Number(band.dataset.pdfTop) <= top && Number(band.dataset.pdfBottom) >= top &&
            (band.dataset.pdfLeft === undefined || (Number(band.dataset.pdfLeft) <= right && Number(band.dataset.pdfRight) >= left)));
          if (selectedMatch && target && revealed !== revealKey) {
            revealed = revealKey;
            const tBox = target.getBoundingClientRect(),
              rBox = root.getBoundingClientRect();
            const isStrip = target.classList.contains('pdf-strip');
            let matchTop = tBox.top;
            if (isStrip) {
              const sTop = Number(target.dataset.stripTop), sHeight = Number(target.dataset.stripHeight);
              if (Number.isFinite(sTop) && sHeight > 0) {
                matchTop = tBox.top + (Math.max(0, Math.min(sHeight, top - sTop)) / sHeight) * tBox.height;
              }
            }
            root.scrollTop += matchTop - rBox.top - root.clientHeight / 3;
            if (root.scrollWidth > root.clientWidth + 1) {
              const pageWidth = Number(page.dataset.pdfWidth) || 0;
              let matchLeft = tBox.left, matchWidth = tBox.width;
              if (isStrip) {
                const sLeft = Number(target.dataset.stripLeft ?? 0), sWidth = Number(target.dataset.stripWidth ?? 0);
                if (sWidth > 0) {
                  const clampedL = Math.max(sLeft, Math.min(sLeft + sWidth, left));
                  const clampedR = Math.max(clampedL, Math.min(sLeft + sWidth, right));
                  matchLeft = tBox.left + ((clampedL - sLeft) / sWidth) * tBox.width;
                  matchWidth = ((clampedR - clampedL) / sWidth) * tBox.width;
                }
              } else if (!target.classList.contains('paper-find-mark')) {
                const col = target.closest<HTMLElement>('.paper-column');
                const boxLeft = col?.dataset.boxLeft !== undefined
                  ? Number(col.dataset.boxLeft)
                  : target.dataset.pdfLeft !== undefined
                    ? Number(target.dataset.pdfLeft)
                    : Number(page.dataset.visLeft ?? 0);
                const boxRight = col?.dataset.boxRight !== undefined
                  ? Number(col.dataset.boxRight)
                  : target.dataset.pdfRight !== undefined
                    ? Number(target.dataset.pdfRight)
                    : Number(page.dataset.visRight ?? pageWidth);
                const boxSpan = boxRight - boxLeft;
                if (boxSpan > 0) {
                  const clampedL = Math.max(boxLeft, Math.min(boxRight, left));
                  const clampedR = Math.max(clampedL, Math.min(boxRight, right));
                  matchLeft = tBox.left + ((clampedL - boxLeft) / boxSpan) * tBox.width;
                  matchWidth = ((clampedR - clampedL) / boxSpan) * tBox.width;
                }
              }
              if (matchLeft < rBox.left || matchLeft + matchWidth > rBox.right) {
                const desired = root.scrollLeft + (matchLeft - rBox.left) - Math.max(16, (root.clientWidth - matchWidth) / 2);
                root.scrollLeft = Math.max(0, Math.min(root.scrollWidth - root.clientWidth, desired));
              }
            }
          }
        }
      }
    }
  };
  const render = () => { void update().catch(() => {}); };
  bus.on('updatetextlayermatches', render);
  bus.on('updatefindmatchescount', ({ matchesCount }: { matchesCount: { current: number; total: number } }) => { if (alive) { count = { ...count, ...matchesCount }; onChange(count); } });
  bus.on('updatefindcontrolstate', ({ state, matchesCount }: { state: number; matchesCount?: { current: number; total: number } }) => { if (alive) { count = { ...count, ...matchesCount, notFound: state === FindState.NOT_FOUND }; onChange(count); } });
  return {
    search(value: string, again: boolean, previous: boolean) {
      if (value !== query) { generation++; clear(); count = { current: 0, total: 0, notFound: false }; onChange(count); }
      revealed = '';
      query = value;
      bus.dispatch('find', { source: null, type: again ? 'again' : '', query, caseSensitive: false, entireWord: false, highlightAll: true, findPrevious: previous, matchDiacritics: false });
    },
    close() { bus.dispatch('findbarclose', { source: null }); clear(); },
    dispose() {
      alive = false; generation++; bus.dispatch('findbarclose', { source: null });
      // PDF.js accepts null to cancel extraction; its declaration omits null.
      (find.setDocument as (document: PDFDocumentProxy | null) => void)(null);
      clear();
    },
  };
}
