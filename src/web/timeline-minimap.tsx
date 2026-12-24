import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { t, useLanguage } from './i18n.ts';
import { Icon } from './icons.tsx';
import { viewOf } from './owner-window.ts';
import {
  TIMELINE_MINIMAP_MIN_ITEMS,
  resolveTimelineMinimapHeightStyle,
  resolveTimelineMinimapIndexFromPointer,
  resolveTimelineMinimapMarkCount,
  resolveTimelineMinimapMarkIndex,
  resolveTimelineMinimapTopPercent,
  resolveVisibleTurnState,
  type TimelineMinimapItem,
  type TurnSpan,
} from './timeline-minimap.ts';
import './timeline-minimap.css';

// A mouse release outside the window can skip mouseup, so the next button-free mousemove also ends drag pass-through.
function onMouseButtonsReleased(target: HTMLElement, onRelease: () => void): () => void {
  const view = viewOf(target);
  const check = (event: globalThis.MouseEvent) => {
    if (event.buttons !== 0) return;
    stop();
    onRelease();
  };
  const stop = () => {
    view.removeEventListener('mouseup', check);
    view.removeEventListener('mousemove', check);
  };
  view.addEventListener('mouseup', check);
  view.addEventListener('mousemove', check);
  return stop;
}

function wheelDeltaPx(event: WheelEvent, scroller: HTMLElement): { top: number; left: number } {
  const multiplier = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? scroller.clientHeight : 1;
  return {
    top: event.deltaY * multiplier,
    left: event.deltaX * multiplier,
  };
}

export function TimelineMinimap({
  items,
  scrollerRef,
  threadRef,
  onJump,
}: {
  items: readonly TimelineMinimapItem[];
  scrollerRef: React.RefObject<HTMLDivElement | null>;
  threadRef: React.RefObject<HTMLDivElement | null>;
  onJump: (item: TimelineMinimapItem) => void;
}) {
  useLanguage();
  const hostRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const stripNodesRef = useRef<Array<HTMLSpanElement | null>>([]);
  const pressedOnRailRef = useRef(false);
  const releasePressRef = useRef<(() => void) | null>(null);
  const releasePassThroughRef = useRef<(() => void) | null>(null);
  const [passThrough, setPassThrough] = useState(false);

  // Clean up window drag-release listeners if the conversation unmounts mid-drag.
  useEffect(() => () => {
    releasePressRef.current?.();
    releasePressRef.current = null;
    releasePassThroughRef.current?.();
    releasePassThroughRef.current = null;
  }, []);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [currentIndex, setCurrentIndex] = useState<number | null>(null);
  const [atEnd, setAtEnd] = useState(false);
  const [layout, setLayout] = useState({ hostHeight: 0, railTop: 0, railHeight: 0 });

  const enabled = items.length >= TIMELINE_MINIMAP_MIN_ITEMS;

  // Measure host & rail geometry for density grouping and vertical preview clamping.
  useEffect(() => {
    if (!enabled) return;
    const rail = railRef.current;
    const host = hostRef.current;
    if (!rail || !host) return;
    const measure = () => {
      const hostRect = host.getBoundingClientRect();
      const railRect = rail.getBoundingClientRect();
      setLayout(prev =>
        prev.hostHeight === hostRect.height &&
        prev.railTop === railRect.top - hostRect.top &&
        prev.railHeight === railRect.height
          ? prev
          : {
              hostHeight: hostRect.height,
              railTop: railRect.top - hostRect.top,
              railHeight: railRect.height,
            },
      );
    };
    measure();
    const RO = (viewOf(rail) as typeof window).ResizeObserver;
    if (!RO) return;
    const observer = new RO(measure);
    observer.observe(host);
    observer.observe(rail);
    return () => observer.disconnect();
  }, [enabled, items.length]);

  // Forward wheel scrolling over the rail into the message scroller.
  useEffect(() => {
    if (!enabled) return;
    const rail = railRef.current;
    if (!rail) return;
    const onWheel = (event: WheelEvent) => {
      // Preserve browser/trackpad pinch-zoom gestures.
      if (event.ctrlKey) return;
      const scroller = scrollerRef.current;
      if (!scroller) return;
      const { top, left } = wheelDeltaPx(event, scroller);
      if (top === 0 && left === 0) return;
      event.preventDefault();
      scroller.scrollBy({ top, left, behavior: 'auto' });
    };
    rail.addEventListener('wheel', onWheel, { passive: false });
    return () => rail.removeEventListener('wheel', onWheel);
  }, [enabled, scrollerRef]);

  const markCount = useMemo(
    () => resolveTimelineMinimapMarkCount(items.length, layout.railHeight),
    [items.length, layout.railHeight],
  );

  const marks = useMemo(() => {
    const grouped: Array<{ itemIndices: number[]; firstId: string }> = Array.from(
      { length: markCount },
      () => ({ itemIndices: [], firstId: '' }),
    );
    for (let i = 0; i < items.length; i += 1) {
      const markIndex = resolveTimelineMinimapMarkIndex(i, items.length, markCount);
      const bucket = grouped[markIndex];
      if (bucket) {
        if (!bucket.firstId) bucket.firstId = items[i].id;
        bucket.itemIndices.push(i);
      }
    }
    return grouped;
  }, [items, markCount]);

  // Track which user turns are currently visible in .messages with zero parent re-renders.
  const syncVisibleTurns = useCallback(() => {
    const scroller = scrollerRef.current;
    const thread = threadRef.current;
    if (!scroller || !thread || !items.length) return;

    const scrollerRect = scroller.getBoundingClientRect();
    if (scrollerRect.height <= 0) return;

    const threadBottom = thread.getBoundingClientRect().bottom - scrollerRect.top;
    const byId = new Map<string, HTMLElement>();
    thread.querySelectorAll<HTMLElement>('.message.user[data-item-id]').forEach(el => {
      const id = el.getAttribute('data-item-id');
      if (id) byId.set(id, el);
    });

    const tops: Array<number | null> = items.map(item => {
      const el = byId.get(item.id);
      return el ? el.getBoundingClientRect().top - scrollerRect.top : null;
    });

    const spans: TurnSpan[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const top = tops[i];
      if (top === null) {
        spans.push({ top: -1, bottom: -1 });
        continue;
      }
      let nextTop: number | null = null;
      for (let j = i + 1; j < items.length; j += 1) {
        if (tops[j] !== null) {
          nextTop = tops[j];
          break;
        }
      }
      const bottom = nextTop !== null ? Math.max(top + 1, nextTop) : Math.max(top + 1, threadBottom);
      spans.push({ top, bottom });
    }

    const { visibleIndices, currentIndex: nextCurrent } = resolveVisibleTurnState(
      spans,
      0,
      scroller.clientHeight,
    );

    const markInView = new Array<boolean>(marks.length).fill(false);
    for (let i = 0; i < visibleIndices.length; i += 1) {
      if (!visibleIndices[i]) continue;
      const markIndex = resolveTimelineMinimapMarkIndex(i, items.length, marks.length);
      markInView[markIndex] = true;
    }

    for (let m = 0; m < marks.length; m += 1) {
      const strip = stripNodesRef.current[m];
      if (strip) strip.setAttribute('data-in-view', markInView[m] ? 'true' : 'false');
    }

    const nextAtEnd = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 40;
    setCurrentIndex(prev => (prev === nextCurrent ? prev : nextCurrent));
    setAtEnd(prev => (prev === nextAtEnd ? prev : nextAtEnd));
  }, [items, marks.length, scrollerRef, threadRef]);

  useEffect(() => {
    if (!enabled) return;
    const scroller = scrollerRef.current;
    const thread = threadRef.current;
    if (!scroller || !thread) return;
    const view = viewOf(scroller);
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = view.requestAnimationFrame(() => {
        frame = 0;
        syncVisibleTurns();
      });
    };
    syncVisibleTurns();
    scroller.addEventListener('scroll', schedule, { passive: true });
    const RO = (view as typeof window).ResizeObserver;
    const resizeObserver = RO ? new RO(schedule) : null;
    resizeObserver?.observe(scroller);
    resizeObserver?.observe(thread);
    return () => {
      if (frame) view.cancelAnimationFrame(frame);
      scroller.removeEventListener('scroll', schedule);
      resizeObserver?.disconnect();
    };
  }, [enabled, scrollerRef, syncVisibleTurns, threadRef]);

  if (!enabled) return null;

  const resolvedActiveIndex = activeIndex !== null && activeIndex < items.length ? activeIndex : null;
  const activeItem = resolvedActiveIndex === null ? null : items[resolvedActiveIndex] ?? null;
  const activeMarkIndex =
    resolvedActiveIndex === null
      ? null
      : resolveTimelineMinimapMarkIndex(resolvedActiveIndex, items.length, markCount);

  const resolvedCurrentIndex =
    currentIndex !== null && currentIndex >= 0 && currentIndex < items.length ? currentIndex : null;
  const previousItem = resolvedCurrentIndex === null ? null : items[resolvedCurrentIndex - 1] ?? null;
  const nextItem =
    resolvedCurrentIndex === null || atEnd ? null : items[resolvedCurrentIndex + 1] ?? null;

  const activeTopPercent =
    resolvedActiveIndex === null ? 0 : resolveTimelineMinimapTopPercent(resolvedActiveIndex, items.length);

  // Clamp preview vertically inside .conversation-history so top/bottom turn previews never clip.
  const previewMargin = 58;
  const rawPreviewTop = layout.railTop + (activeTopPercent / 100) * layout.railHeight;
  const clampedPreviewTop =
    layout.hostHeight > previewMargin * 2
      ? Math.max(previewMargin, Math.min(layout.hostHeight - previewMargin, rawPreviewTop))
      : rawPreviewTop;

  const resolveIndexFromEvent = (event: MouseEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return resolveTimelineMinimapIndexFromPointer({
      itemCount: items.length,
      railTop: rect.top,
      railHeight: rect.height,
      pointerY: event.clientY,
    });
  };

  const moveActiveIndex = (delta: number) => {
    setActiveIndex(current => {
      const base = current ?? resolvedCurrentIndex ?? 0;
      return Math.max(0, Math.min(items.length - 1, base + delta));
    });
  };

  const trackLabel = activeItem
    ? t('Jump to message: {text}', { text: activeItem.userText })
    : t('Conversation minimap');

  return (
    <div ref={hostRef} className="timeline-minimap" data-testid="timeline-minimap">
      <div
        ref={railRef}
        className="timeline-minimap-rail"
        data-passthrough={passThrough ? 'true' : undefined}
        style={{ height: resolveTimelineMinimapHeightStyle(items.length) }}
        onMouseDown={event => {
          if (pressedOnRailRef.current) return;
          pressedOnRailRef.current = true;
          releasePressRef.current?.();
          releasePressRef.current = onMouseButtonsReleased(event.currentTarget, () => {
            pressedOnRailRef.current = false;
            releasePressRef.current = null;
          });
        }}
        onMouseMove={event => {
          if (event.buttons === 0 || pressedOnRailRef.current || passThrough) return;
          setPassThrough(true);
          releasePassThroughRef.current?.();
          releasePassThroughRef.current = onMouseButtonsReleased(event.currentTarget, () => {
            setPassThrough(false);
            releasePassThroughRef.current = null;
          });
        }}
      >
        <button
          type="button"
          className="timeline-minimap-nav"
          data-direction="previous"
          aria-label={t('Previous message')}
          title={t('Previous message')}
          disabled={previousItem === null}
          onClick={() => {
            if (previousItem) onJump(previousItem);
          }}
        >
          <Icon name="chevronUp" size={14} />
        </button>

        <button
          type="button"
          className="timeline-minimap-track"
          aria-label={trackLabel}
          onFocus={() => setActiveIndex(current => current ?? resolvedCurrentIndex ?? 0)}
          onBlur={() => setActiveIndex(null)}
          onMouseDown={event => event.preventDefault()}
          onMouseMove={event => {
            if (event.buttons !== 0 && !pressedOnRailRef.current) return;
            setActiveIndex(resolveIndexFromEvent(event));
          }}
          onMouseLeave={() => setActiveIndex(null)}
          onClick={event => {
            const index = event.detail === 0 ? resolvedActiveIndex : resolveIndexFromEvent(event);
            const target = index === null ? null : items[index] ?? null;
            if (target) onJump(target);
            if (event.detail !== 0) event.currentTarget.blur();
          }}
          onKeyDownCapture={event => {
            if (event.key !== 'Escape' || activeItem === null || event.defaultPrevented) return;
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            event.preventDefault();
            event.stopPropagation();
            setActiveIndex(null);
          }}
          onKeyDown={event => {
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              moveActiveIndex(1);
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              moveActiveIndex(-1);
            } else if (event.key === 'Home') {
              event.preventDefault();
              setActiveIndex(0);
            } else if (event.key === 'End') {
              event.preventDefault();
              setActiveIndex(items.length - 1);
            } else if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              if (activeItem) onJump(activeItem);
            }
          }}
        >
          {marks.map((mark, index) => {
            const top = `${resolveTimelineMinimapTopPercent(index, markCount)}%`;
            const distance = activeMarkIndex === null ? null : Math.abs(index - activeMarkIndex);
            const dataDistance = distance !== null && distance <= 2 ? String(distance) : undefined;
            return (
              <span
                key={mark.firstId || index}
                aria-hidden="true"
                className="timeline-minimap-strip"
                data-minimap-strip=""
                data-in-view="false"
                data-distance={dataDistance}
                ref={node => {
                  stripNodesRef.current[index] = node;
                }}
                style={{ top }}
              />
            );
          })}
        </button>

        <button
          type="button"
          className="timeline-minimap-nav"
          data-direction="next"
          aria-label={t('Next message')}
          title={t('Next message')}
          disabled={nextItem === null}
          onClick={() => {
            if (nextItem) onJump(nextItem);
          }}
        >
          <Icon name="chevronDown" size={14} />
        </button>
      </div>

      {activeItem && (
        <div
          className="timeline-minimap-preview"
          aria-hidden="true"
          style={{ top: `${clampedPreviewTop}px` }}
        >
          <span className="timeline-minimap-preview-user">{activeItem.userText}</span>
          {activeItem.assistantText && (
            <span className="timeline-minimap-preview-assistant">{activeItem.assistantText}</span>
          )}
        </div>
      )}
    </div>
  );
}
