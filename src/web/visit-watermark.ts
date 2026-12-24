import type { TimelineItem } from '../shared.ts';
import { browserStorage } from './storage.ts';

export interface TaskVisitRecord {
  visitedAt: number;
  lastSeenItemId?: string;
}

export interface VisitStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const visitStorageKey = (taskId: string) => `papilot:visit:${taskId}`;

function isValidTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * Reads a persisted task visit watermark from storage.
 * Supports both structured JSON `{ visitedAt, lastSeenItemId }` and plain numeric timestamps.
 */
export function readTaskVisit(
  taskId: string,
  storage: VisitStorageLike = browserStorage,
): TaskVisitRecord | null {
  if (!taskId) return null;
  const raw = storage.getItem(visitStorageKey(taskId));
  if (!raw) return null;

  const trimmed = raw.trim();
  if (!trimmed) return null;

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === 'number' && isValidTimestamp(parsed)) {
      return { visitedAt: parsed };
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const candidate = parsed as Record<string, unknown>;
      const visitedAt =
        typeof candidate.visitedAt === 'number'
          ? candidate.visitedAt
          : typeof candidate.visitedAt === 'string'
            ? Date.parse(candidate.visitedAt)
            : NaN;
      if (!isValidTimestamp(visitedAt)) return null;
      const lastSeenItemId =
        typeof candidate.lastSeenItemId === 'string' && candidate.lastSeenItemId.trim()
          ? candidate.lastSeenItemId.trim()
          : undefined;
      return lastSeenItemId ? { visitedAt, lastSeenItemId } : { visitedAt };
    }
  } catch {
    const numeric = Number(trimmed);
    if (isValidTimestamp(numeric)) return { visitedAt: numeric };
    const parsedDate = Date.parse(trimmed);
    if (isValidTimestamp(parsedDate)) return { visitedAt: parsedDate };
  }
  return null;
}

/**
 * Persists a task visit watermark monotonically without ever moving `visitedAt` backwards.
 */
export function writeTaskVisit(
  taskId: string,
  record: TaskVisitRecord,
  storage: VisitStorageLike = browserStorage,
): TaskVisitRecord | null {
  if (!taskId || !isValidTimestamp(record.visitedAt)) return null;
  const existing = readTaskVisit(taskId, storage);

  let nextVisitedAt = record.visitedAt;
  let nextLastSeenItemId = record.lastSeenItemId?.trim() || undefined;

  if (existing) {
    if (record.visitedAt < existing.visitedAt) {
      nextVisitedAt = existing.visitedAt;
      nextLastSeenItemId = existing.lastSeenItemId;
    } else if (record.visitedAt === existing.visitedAt && !nextLastSeenItemId) {
      nextLastSeenItemId = existing.lastSeenItemId;
    }
  }

  const next: TaskVisitRecord = nextLastSeenItemId
    ? { visitedAt: nextVisitedAt, lastSeenItemId: nextLastSeenItemId }
    : { visitedAt: nextVisitedAt };

  if (
    existing &&
    existing.visitedAt === next.visitedAt &&
    existing.lastSeenItemId === next.lastSeenItemId
  ) {
    return existing;
  }

  storage.setItem(visitStorageKey(taskId), JSON.stringify(next));
  return next;
}

/**
 * Computes the watermark record representing "the user has seen up to the latest item".
 */
export function buildSettledTaskVisit(
  items: readonly TimelineItem[],
  nowMs: number = Date.now(),
): TaskVisitRecord | null {
  let latestItem: TimelineItem | null = null;
  let maxCreatedAt = 0;

  for (const item of items) {
    if (item.type === 'reviewOutput') continue;
    latestItem = item;
    if (isValidTimestamp(item.createdAt) && item.createdAt > maxCreatedAt) {
      maxCreatedAt = item.createdAt;
    }
  }

  const visitedAt = Math.max(isValidTimestamp(nowMs) ? nowMs : 0, maxCreatedAt);
  if (!isValidTimestamp(visitedAt)) return null;
  return latestItem ? { visitedAt, lastSeenItemId: latestItem.id } : { visitedAt };
}

/**
 * Returns true when cached timeline items lag behind the task's latest
 * `updatedAt` timestamp relative to a captured visit snapshot, meaning the
 * client should wait for fresh items before settling or clearing the snapshot.
 */
export function isTimelineLaggingVisitSnapshot(
  items: readonly (Pick<TimelineItem, 'type' | 'createdAt'> & { completedAt?: number })[],
  visitSnapshot: TaskVisitRecord | null,
  taskUpdatedAt?: number,
): boolean {
  if (!visitSnapshot || !isValidTimestamp(visitSnapshot.visitedAt)) return false;
  if (!isValidTimestamp(taskUpdatedAt) || taskUpdatedAt <= visitSnapshot.visitedAt) return false;

  let latestItemCreatedAt = 0;
  for (const item of items) {
    if (item.type === 'reviewOutput') continue;
    if (isValidTimestamp(item.createdAt) && item.createdAt > latestItemCreatedAt) {
      latestItemCreatedAt = item.createdAt;
    }
    if (isValidTimestamp(item.completedAt) && item.completedAt > latestItemCreatedAt) {
      latestItemCreatedAt = item.completedAt;
    }
  }
  return latestItemCreatedAt < taskUpdatedAt;
}

/**
 * Returns the ID of the first unread top-level assistant message that arrived
 * after `visitSnapshot` when the conversation already had prior seen history;
 * otherwise returns `null`. Nested collaboration worker steps are excluded so
 * they never hide or misplace the top-level divider.
 */
export function deriveUnreadBoundaryItemId(
  items: readonly TimelineItem[],
  visitSnapshot: TaskVisitRecord | null,
): string | null {
  if (!visitSnapshot || !isValidTimestamp(visitSnapshot.visitedAt)) return null;

  const allIds = new Set(items.map(item => item.id));
  const visible = items.filter(
    item => item.type !== 'reviewOutput' && !(item.parent && allIds.has(item.parent)),
  );
  if (visible.length < 2) return null;

  const seenIdx = visitSnapshot.lastSeenItemId
    ? visible.findIndex(item => item.id === visitSnapshot.lastSeenItemId)
    : -1;

  let hasPriorSeenHistory = false;

  for (let index = 0; index < visible.length; index++) {
    const item = visible[index]!;
    const itemSeen =
      seenIdx >= 0
        ? index <= seenIdx
        : isValidTimestamp(item.createdAt) && item.createdAt <= visitSnapshot.visitedAt;

    if (itemSeen) {
      hasPriorSeenHistory = true;
      continue;
    }

    if (item.type === 'assistant' && item.text.trim().length > 0) {
      return hasPriorSeenHistory ? item.id : null;
    }
  }

  return null;
}

export function clearTaskVisitStorage(taskId: string) {
  browserStorage.removeItem(visitStorageKey(taskId));
}
