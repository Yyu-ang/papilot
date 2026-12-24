import type { PdfPosition } from './pdf-anchors.ts';

export const PDF_HISTORY_LIMIT = 50;
// Fallback threshold (~20% of a 792pt page) when viewport metrics are not ready.
export const DEFAULT_JUMP_THRESHOLD = 150;
const PDF_TO_CSS_UNITS = 96 / 72;

// Preserve both ends of a deliberate same-page jump. The viewport-sized
// tolerance for automatic moves would otherwise merge nearby rule links.
type Stop = PdfPosition & { exact?: true };

export interface PdfJumpHistory {
  back: Stop[];
  forward: Stop[];
}

export function emptyPdfHistory(): PdfJumpHistory {
  return { back: [], forward: [] };
}

/** Identifies the logical PDF document across recompilations of the same source. */
export function pdfDocumentIdentity(place: string | undefined, url: string): string {
  if (place) return place;
  return url.split('?')[0];
}

/** 25% of the current viewport height expressed in PDF points. */
export function jumpThresholdForViewport(clientHeight: number, scale: number): number {
  if (!Number.isFinite(clientHeight) || clientHeight <= 0 || !Number.isFinite(scale) || scale <= 0) {
    return DEFAULT_JUMP_THRESHOLD;
  }
  return (clientHeight / (scale * PDF_TO_CSS_UNITS)) * 0.25;
}

export function isValidPdfPosition(position: PdfPosition | null | undefined): position is PdfPosition {
  return Boolean(
    position
    && Number.isInteger(position.page)
    && position.page >= 1
    && Number.isFinite(position.left)
    && Number.isFinite(position.top),
  );
}

export function samePdfPosition(a: Stop, b: Stop, threshold = DEFAULT_JUMP_THRESHOLD): boolean {
  // PDF.js rounds the viewport position to PDF points.
  const tolerance = Number.isFinite(threshold) && threshold >= 0 ? threshold : DEFAULT_JUMP_THRESHOLD;
  const limit = a.exact || b.exact ? 1 : tolerance;
  return a.page === b.page && Math.abs(a.top - b.top) <= limit && Math.abs(a.left - b.left) <= limit;
}

function clampPage(page: number, pageCount?: number): number {
  if (!Number.isInteger(pageCount) || !pageCount || pageCount < 1) return Math.max(1, page);
  return Math.min(pageCount, Math.max(1, page));
}

function clampPosition(position: Stop, pageCount?: number): Stop {
  const page = clampPage(position.page, pageCount);
  return page === position.page ? position : { page, left: position.left, top: position.top };
}

function trimStack(stack: Stop[], limit: number): Stop[] {
  return stack.length > limit ? stack.slice(-limit) : stack;
}

function coalescePositions(items: Stop[], threshold: number): Stop[] {
  const result: Stop[] = [];
  for (const item of items) {
    const previous = result.at(-1);
    if (previous && samePdfPosition(previous, item, threshold)) result[result.length - 1] = item;
    else result.push(item);
  }
  return result;
}

function pushCoalesced(stack: Stop[], entry: Stop, threshold: number, limit: number): Stop[] {
  const previous = stack.at(-1);
  const next = previous && samePdfPosition(previous, entry, threshold)
    ? [...stack.slice(0, -1), entry]
    : [...stack, entry];
  return trimStack(next, limit);
}

/**
 * Records a deliberate jump from `from` to `to`.
 * Filters small automatic movements, preserves explicit link jumps, deduplicates
 * adjacent identical Back entries, bounds the stack, and clears Forward.
 */
export function recordPdfJump(
  history: PdfJumpHistory,
  from: PdfPosition | null | undefined,
  to: PdfPosition | null | undefined,
  options: { threshold?: number; limit?: number; explicit?: boolean } = {},
): PdfJumpHistory {
  if (!isValidPdfPosition(from) || !isValidPdfPosition(to)) return history;
  const threshold = options.threshold ?? DEFAULT_JUMP_THRESHOLD;
  const limit = options.limit ?? PDF_HISTORY_LIMIT;
  const entry: Stop = { page: from.page, left: from.left, top: from.top };
  if (options.explicit && from.page === to.page) entry.exact = true;
  if (samePdfPosition(entry, to, threshold)) return history;
  return { back: pushCoalesced(history.back, entry, threshold, limit), forward: [] };
}

/**
 * Steps Back or Forward in jump history, clamping destinations to `pageCount`,
 * skipping stops equivalent to `current`, coalescing adjacent duplicates, and
 * pushing `current` onto the opposite stack.
 */
export function stepPdfHistory(
  history: PdfJumpHistory,
  direction: 'back' | 'forward',
  current: PdfPosition | null | undefined,
  options: { pageCount?: number; limit?: number; threshold?: number } = {},
): { history: PdfJumpHistory; target: PdfPosition } | null {
  const source = direction === 'back' ? history.back : history.forward;
  if (!source.length) return null;
  const limit = options.limit ?? PDF_HISTORY_LIMIT;
  const threshold = options.threshold ?? DEFAULT_JUMP_THRESHOLD;
  const clampedCurrent = isValidPdfPosition(current)
    ? clampPosition({ page: current.page, left: current.left, top: current.top }, options.pageCount)
    : null;

  let index = source.length - 1;
  let target: Stop | null = null;
  while (index >= 0) {
    const candidate = clampPosition(source[index], options.pageCount);
    index--;
    if (clampedCurrent && samePdfPosition(candidate, clampedCurrent, threshold)) continue;
    target = candidate;
    break;
  }
  if (!target) return null;

  const remaining = coalescePositions(
    source.slice(0, index + 1).map(item => clampPosition(item, options.pageCount)),
    threshold,
  );
  while (remaining.length && samePdfPosition(remaining[remaining.length - 1], target, threshold)) {
    remaining.pop();
  }

  const oppositeBase = coalescePositions(
    (direction === 'back' ? history.forward : history.back).map(item => clampPosition(item, options.pageCount)),
    threshold,
  );
  if (target.exact && clampedCurrent && target.page === clampedCurrent.page) clampedCurrent.exact = true;
  const opposite = clampedCurrent
    ? pushCoalesced(oppositeBase, clampedCurrent, threshold, limit)
    : trimStack(oppositeBase, limit);
  return {
    target,
    history: direction === 'back'
      ? { back: remaining, forward: opposite }
      : { back: opposite, forward: remaining },
  };
}

/** Clamps and coalesces stored history entries when a recompiled PDF changes page count. */
export function clampPdfHistory(
  history: PdfJumpHistory,
  pageCount: number,
  options: { threshold?: number } = {},
): PdfJumpHistory {
  if (!Number.isInteger(pageCount) || pageCount < 1) return emptyPdfHistory();
  const threshold = options.threshold ?? DEFAULT_JUMP_THRESHOLD;
  let changed = false;
  const clampList = (items: Stop[]) => {
    const clamped = items.map(item => {
      const next = clampPosition(item, pageCount);
      if (next !== item) changed = true;
      return next;
    });
    const coalesced = coalescePositions(clamped, threshold);
    if (coalesced.length !== clamped.length) changed = true;
    return coalesced;
  };
  const back = clampList(history.back);
  const forward = clampList(history.forward);
  return changed ? { back, forward } : history;
}

export interface PdfSideButtonDeduplicator {
  onMouseDown(direction: 'back' | 'forward', now: number): void;
  shouldHandleMouseUp(direction: 'back' | 'forward', now: number): boolean;
  shouldHandleDesktop(direction: 'back' | 'forward', now: number): boolean;
  reset(): void;
}

/**
 * Deduplicates a single hardware mouse Back/Forward click that may emit both
 * DOM mouse events and an Electron `app-command` IPC event in either order.
 */
export function createSideButtonDeduplicator(windowMs = 300): PdfSideButtonDeduplicator {
  let gesture: { direction: 'back' | 'forward'; handledByDesktop: boolean } | null = null;
  let last: { source: 'mouse' | 'desktop'; direction: 'back' | 'forward'; time: number } | null = null;
  return {
    onMouseDown(direction, now) {
      const handledByDesktop = Boolean(
        last && last.source === 'desktop' && last.direction === direction && now - last.time < windowMs,
      );
      if (handledByDesktop) last = null;
      gesture = { direction, handledByDesktop };
    },
    shouldHandleDesktop(direction, now) {
      if (last && last.source === 'mouse' && last.direction === direction && now - last.time < windowMs) {
        last = null;
        return false;
      }
      if (gesture && gesture.direction === direction) {
        gesture.handledByDesktop = true;
      }
      last = { source: 'desktop', direction, time: now };
      return true;
    },
    shouldHandleMouseUp(direction, now) {
      const active = gesture;
      if (active?.direction === direction) gesture = null;
      if (active?.direction === direction && active.handledByDesktop) {
        if (last?.source === 'desktop' && last.direction === direction) last = null;
        return false;
      }
      if (last && last.source === 'desktop' && last.direction === direction && now - last.time < windowMs) {
        last = null;
        return false;
      }
      last = { source: 'mouse', direction, time: now };
      return true;
    },
    reset() {
      gesture = null;
      last = null;
    },
  };
}

export function pdfHistoryShortcutDirection(
  event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>,
  mac: boolean,
): 'back' | 'forward' | null {
  if (event.shiftKey || event.ctrlKey) return null;
  if (mac && event.metaKey && !event.altKey) {
    if (event.key === '[') return 'back';
    if (event.key === ']') return 'forward';
    return null;
  }
  if (event.altKey && !event.metaKey) {
    if (event.key === 'ArrowLeft') return 'back';
    if (event.key === 'ArrowRight') return 'forward';
  }
  return null;
}

export function pdfHistoryMouseButtonDirection(button: number): 'back' | 'forward' | null {
  if (button === 3) return 'back';
  if (button === 4) return 'forward';
  return null;
}
