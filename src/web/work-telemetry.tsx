import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Task } from '../shared.ts';
import { t, useLanguage } from './i18n.ts';
import { viewOf } from './owner-window.ts';
import {
  buildSettledTaskVisit,
  deriveUnreadBoundaryItemId,
  isTimelineLaggingVisitSnapshot,
  readTaskVisit,
  writeTaskVisit,
  type TaskVisitRecord,
} from './visit-watermark.ts';
import {
  deriveActiveStepLabel,
  deriveActiveTurnStartMs,
  deriveWorkGroupDuration,
  formatElapsedDuration,
  type TelemetryTimelineItem,
} from './work-telemetry.ts';
import './work-telemetry.css';

interface DocumentClock {
  listeners: Set<() => void>;
  timer: number | null;
  onVisibility: () => void;
}

const documentClocks = new WeakMap<Document, DocumentClock>();

function subscribeSecondTick(doc: Document, listener: () => void): () => void {
  const win = doc.defaultView ?? window;
  let clock = documentClocks.get(doc);
  if (!clock) {
    const startOrStop = () => {
      const current = documentClocks.get(doc);
      if (!current) return;
      const shouldRun = current.listeners.size > 0 && doc.visibilityState === 'visible';
      if (shouldRun && current.timer === null) {
        current.timer = win.setInterval(() => {
          if (doc.visibilityState !== 'visible') return;
          for (const fn of current.listeners) fn();
        }, 1_000);
      } else if (!shouldRun && current.timer !== null) {
        win.clearInterval(current.timer);
        current.timer = null;
      }
    };
    const onVisibility = () => {
      startOrStop();
      if (doc.visibilityState === 'visible') {
        const current = documentClocks.get(doc);
        if (current) {
          for (const fn of current.listeners) fn();
        }
      }
    };
    clock = { listeners: new Set(), timer: null, onVisibility };
    documentClocks.set(doc, clock);
    doc.addEventListener('visibilitychange', onVisibility);
  }

  clock.listeners.add(listener);
  if (doc.visibilityState === 'visible' && clock.timer === null) {
    clock.timer = win.setInterval(() => {
      if (doc.visibilityState !== 'visible') return;
      const current = documentClocks.get(doc);
      if (!current) return;
      for (const fn of current.listeners) fn();
    }, 1_000);
  }

  return () => {
    const current = documentClocks.get(doc);
    if (!current) return;
    current.listeners.delete(listener);
    if (current.listeners.size === 0) {
      if (current.timer !== null) {
        win.clearInterval(current.timer);
        current.timer = null;
      }
      doc.removeEventListener('visibilitychange', current.onVisibility);
      documentClocks.delete(doc);
    }
  };
}

interface ObservedShimmer {
  element: HTMLElement;
  intersecting: boolean;
}

interface DocumentShimmerObserver {
  items: Map<Element, ObservedShimmer>;
  observer: IntersectionObserver;
  reducedMotion: MediaQueryList;
  updateAll: () => void;
}

const documentShimmerObservers = new WeakMap<Document, DocumentShimmerObserver>();

function observeVisibleShimmer(element: HTMLElement | null): (() => void) | undefined {
  if (!element) return undefined;
  const doc = element.ownerDocument;
  const win = doc.defaultView ?? window;
  if (typeof win.IntersectionObserver !== 'function') {
    element.style.setProperty('--work-shimmer-state', 'running');
    element.style.setProperty('--work-shimmer-will-change', 'transform');
    return undefined;
  }

  let group = documentShimmerObservers.get(doc);
  if (!group) {
    const items = new Map<Element, ObservedShimmer>();
    const reducedMotion = win.matchMedia('(prefers-reduced-motion: reduce)');
    const apply = (entry: ObservedShimmer) => {
      const running =
        entry.intersecting && doc.visibilityState === 'visible' && !reducedMotion.matches;
      entry.element.style.setProperty('--work-shimmer-state', running ? 'running' : 'paused');
      entry.element.style.setProperty('--work-shimmer-will-change', running ? 'transform' : 'auto');
    };
    const updateAll = () => {
      for (const entry of items.values()) apply(entry);
    };
    const observer = new win.IntersectionObserver(entries => {
      for (const entry of entries) {
        const record = items.get(entry.target);
        if (!record) continue;
        record.intersecting = entry.isIntersecting;
        apply(record);
      }
    });
    reducedMotion.addEventListener('change', updateAll);
    doc.addEventListener('visibilitychange', updateAll);
    group = { items, observer, reducedMotion, updateAll };
    documentShimmerObservers.set(doc, group);
  }

  const record: ObservedShimmer = { element, intersecting: true };
  group.items.set(element, record);
  const initialRunning = doc.visibilityState === 'visible' && !group.reducedMotion.matches;
  element.style.setProperty('--work-shimmer-state', initialRunning ? 'running' : 'paused');
  element.style.setProperty('--work-shimmer-will-change', initialRunning ? 'transform' : 'auto');
  group.observer.observe(element);

  return () => {
    const current = documentShimmerObservers.get(doc);
    if (!current || current.items.get(element) !== record) return;
    current.items.delete(element);
    current.observer.unobserve(element);
    element.style.removeProperty('--work-shimmer-state');
    element.style.removeProperty('--work-shimmer-will-change');
    if (current.items.size === 0) {
      current.observer.disconnect();
      current.reducedMotion.removeEventListener('change', current.updateAll);
      doc.removeEventListener('visibilitychange', current.updateAll);
      documentShimmerObservers.delete(doc);
    }
  };
}

/**
 * Crisp CSS-only luminance sweep overlay replicating T3 Code's `ActivityShimmerOverlay`.
 * Automatically pauses when offscreen/hidden and disables under `prefers-reduced-motion: reduce`.
 */
export function ActivityShimmer({
  children,
  active = true,
  className,
}: {
  children: ReactNode;
  active?: boolean;
  className?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!active) return;
    return observeVisibleShimmer(ref.current);
  }, [active]);

  if (!active) {
    return <span className={className}>{children}</span>;
  }

  const shimmerText = typeof children === 'string' || typeof children === 'number' ? String(children) : null;

  return (
    <span
      ref={ref}
      className={className ? `work-shimmer ${className}` : 'work-shimmer'}
      data-shimmer="active"
    >
      <span className="work-shimmer-base">{children}</span>
      <span className="work-shimmer-overlay" aria-hidden="true">
        <span className="work-shimmer-counter">
          <span
            className="work-shimmer-aligned"
            data-shimmer-text={shimmerText ?? undefined}
          >
            {shimmerText === null ? children : null}
          </span>
        </span>
      </span>
    </span>
  );
}

/**
 * Tabular monospace live elapsed timer that ticks once per second via direct DOM
 * text updates (no parent re-renders) only while `live` and visible.
 */
export function ElapsedTimer({
  startMs,
  live,
  className,
}: {
  startMs: number;
  live: boolean;
  className?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const write = () => {
      const next = formatElapsedDuration(Date.now() - startMs);
      if (node.textContent !== next) node.textContent = next;
    };
    write();
    if (!live) return;
    return subscribeSecondTick(node.ownerDocument, write);
  }, [startMs, live]);

  return (
    <span
      ref={ref}
      className={className ? `work-elapsed ${className}` : 'work-elapsed'}
      data-elapsed-live={live ? 'true' : undefined}
    >
      {formatElapsedDuration(Date.now() - startMs)}
    </span>
  );
}

/** Upgraded `.working` row with live active-step shimmer and tabular elapsed timer. */
export function WorkingStatus({
  agent,
  items,
  task,
  root,
}: {
  agent: string;
  items: readonly TelemetryTimelineItem[];
  task: Pick<Task, 'updatedAt' | 'createdAt'>;
  root: string;
}) {
  useLanguage();
  const activeStep = deriveActiveStepLabel(items, root);
  const label = activeStep ?? t('{agent} is working on this task', { agent });
  const startMs = deriveActiveTurnStartMs(items, task);

  return (
    <div className="working" data-work-telemetry="running">
      <span className="working-dots" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
      <ActivityShimmer active className="working-status-label">
        {label}
      </ActivityShimmer>
      {startMs !== null && <ElapsedTimer startMs={startMs} live className="working-elapsed" />}
    </div>
  );
}

/** Quiet tabular duration metadata for `ToolGroup` and standalone/multi-step work blocks. */
export function WorkGroupDurationLabel({
  items,
  nextItem,
  nextAssistantCreatedAt,
  allSteps,
}: {
  items: readonly TelemetryTimelineItem[];
  nextItem?: TelemetryTimelineItem;
  nextAssistantCreatedAt?: number;
  allSteps?: ReadonlyMap<string, readonly TelemetryTimelineItem[]>;
}) {
  useLanguage();
  const { durationMs, running, startMs } = deriveWorkGroupDuration(items, {
    nextItem,
    nextAssistantCreatedAt,
    allSteps,
  });

  if (running && startMs !== null) {
    return <ElapsedTimer startMs={startMs} live className="tool-group-duration" />;
  }

  if (durationMs === null) return null;

  return (
    <span className="tool-group-duration" data-work-duration={String(durationMs)}>
      {t('Worked for {duration}', { duration: formatElapsedDuration(durationMs) })}
    </span>
  );
}

/** Quiet horizontal hairline divider placed right before the first unread assistant message. */
export function VisitWatermarkDivider() {
  useLanguage();
  return (
    <div
      className="visit-watermark-divider"
      role="separator"
      aria-label={t('New messages')}
      data-visit-watermark="true"
    >
      <span className="visit-watermark-line" aria-hidden="true" />
      <span className="visit-watermark-label">{t('New messages')}</span>
      <span className="visit-watermark-line" aria-hidden="true" />
    </div>
  );
}

/**
 * Tracks a task's visit watermark across views:
 * - Snapshots the previous visit record once on task open so the `New messages`
 *   divider stays anchored during the current view.
 * - Persists the updated watermark when the panel is visible, focused, and near
 *   the bottom (or on user interaction) so leaving and returning clears the divider.
 * - `settleAndDismiss()` settles storage and immediately clears the divider (e.g. on reply).
 */
export function useTaskVisitWatermark({
  taskId,
  taskUpdatedAt,
  items,
  loading,
  nearBottom,
  suppressSettle = false,
  panelRef,
}: {
  taskId: string;
  taskUpdatedAt?: number;
  items: readonly TelemetryTimelineItem[];
  loading: boolean;
  nearBottom: boolean;
  suppressSettle?: boolean;
  panelRef: React.RefObject<HTMLElement | null>;
}) {
  const [visitState, setVisitState] = useState<{ taskId: string; snapshot: TaskVisitRecord | null }>(
    () => ({ taskId, snapshot: readTaskVisit(taskId) }),
  );

  // If the same Activity instance switches taskId without unmounting, recapture immediately.
  if (visitState.taskId !== taskId) {
    setVisitState({ taskId, snapshot: readTaskVisit(taskId) });
  }

  const [viewed, setViewed] = useState<boolean>(() => {
    if (typeof document === 'undefined') return false;
    return document.visibilityState === 'visible' && document.hasFocus();
  });

  useEffect(() => {
    const panel = panelRef.current;
    const doc = panel?.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
    if (!doc) return;
    const win = viewOf(panel);
    const isPanelShown = () => {
      const el = panelRef.current;
      return Boolean(el && el.isConnected && el.clientHeight > 0 && el.offsetParent !== null);
    };
    const sync = () => setViewed(doc.visibilityState === 'visible' && doc.hasFocus() && isPanelShown());
    sync();
    doc.addEventListener('visibilitychange', sync);
    win.addEventListener('focus', sync);
    win.addEventListener('blur', sync);
    const ResizeObs = (win as typeof window).ResizeObserver;
    const observer = panel && typeof ResizeObs === 'function' ? new ResizeObs(sync) : null;
    if (panel && observer) observer.observe(panel);
    return () => {
      doc.removeEventListener('visibilitychange', sync);
      win.removeEventListener('focus', sync);
      win.removeEventListener('blur', sync);
      observer?.disconnect();
    };
  }, [panelRef, taskId]);

  const activeSnapshot = visitState.taskId === taskId ? visitState.snapshot : null;

  const unreadBoundaryId = useMemo(
    () => deriveUnreadBoundaryItemId(items, activeSnapshot),
    [items, activeSnapshot],
  );

  const cacheLagging = useMemo(
    () =>
      unreadBoundaryId === null &&
      isTimelineLaggingVisitSnapshot(items, activeSnapshot, taskUpdatedAt),
    [items, activeSnapshot, taskUpdatedAt, unreadBoundaryId],
  );

  const persistCurrentVisit = useCallback(
    (nowMs = Date.now()) => {
      if (loading || items.length === 0) return;
      const settled = buildSettledTaskVisit(items, nowMs);
      if (settled) writeTaskVisit(taskId, settled);
    },
    [items, loading, taskId],
  );

  useEffect(() => {
    if (!viewed || !nearBottom || suppressSettle || loading || items.length === 0 || cacheLagging) return;
    persistCurrentVisit();
    // If the view opened already caught up (no unread boundary), clear the initial
    // snapshot so subsequent live replies arriving while actively viewing do not
    // unexpectedly pop an unread divider. If an unread boundary IS shown, keep it
    // anchored during the current view until the user leaves or sends a reply.
    if (unreadBoundaryId === null) {
      setVisitState(current =>
        current.taskId === taskId && current.snapshot === null ? current : { taskId, snapshot: null },
      );
    }
  }, [viewed, nearBottom, suppressSettle, loading, items, unreadBoundaryId, cacheLagging, taskId, persistCurrentVisit]);

  const settleAndDismiss = useCallback(() => {
    const settled = buildSettledTaskVisit(items, Date.now()) ?? { visitedAt: Date.now() };
    writeTaskVisit(taskId, settled);
    setVisitState(current =>
      current.taskId === taskId && current.snapshot === null ? current : { taskId, snapshot: null },
    );
  }, [items, taskId]);

  return {
    unreadBoundaryId,
    recordVisit: persistCurrentVisit,
    settleAndDismiss,
  };
}
