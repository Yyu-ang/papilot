import type { Task, TimelineItem } from '../shared.ts';
import { t, tn } from './i18n.ts';
import { toolSentence } from './tool-calls.ts';

export type TelemetryTimelineItem = TimelineItem & {
  completedAt?: number;
};

export interface WorkGroupDuration {
  durationMs: number | null;
  running: boolean;
  startMs: number | null;
}

const VALID_MIN_TIMESTAMP = 1;

function isValidTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= VALID_MIN_TIMESTAMP;
}

/** Unwraps login-shell command wrappers like `/bin/zsh -lc 'pdflatex main.tex'`. */
export function unwrapShellCommand(text: string): string {
  return text.match(/^\/bin\/(?:ba|z)?sh -lc (['"])([\s\S]*)\1$/)?.[2] ?? text;
}

/** Extracts the primary executable/program token from a shell command string. */
export function extractCommandProgram(command: string): string | null {
  const unwrapped = unwrapShellCommand(command).trim();
  if (!unwrapped) return null;

  // Handle simple chained commands like `cd /tmp/paper && pdflatex main.tex`
  const segments = unwrapped.split(/\s*(?:&&|\|\||;)\s*/).filter(Boolean);
  let target = segments[0] ?? unwrapped;
  if (segments.length > 1 && /^cd(?:\s|$)/.test(target)) {
    target = segments[1]!;
  }

  // Strip leading env assignments (e.g. `TEXINPUTS=... pdflatex main.tex`) and `env` prefix.
  const tokens = target.split(/\s+/).filter(Boolean);
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token === 'env' || /^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      index += 1;
      continue;
    }
    break;
  }
  const rawProgram = tokens[index]?.replace(/^['"]|['"]$/g, '') ?? '';
  if (!rawProgram) return null;
  const basename = rawProgram.split(/[\\/]/).pop()?.trim() ?? '';
  return basename || null;
}

function relativeTaskPath(file: string, root: string): string {
  return root && file.startsWith(root + '/') ? file.slice(root.length + 1) : file;
}

function itemTurnId(item: TimelineItem): string | null {
  if (item.type === 'user') return null;
  return item.id.split(':')[1] || null;
}

/**
 * Formats an elapsed duration in compact tabular-friendly units:
 * `<1s`, `14s`, `1m 05s`, `1h 02m`.
 */
export function formatElapsedDuration(elapsedMs: number): string {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return '<1s';
  if (elapsedMs < 1_000) return '<1s';

  const totalSeconds = Math.floor(elapsedMs / 1_000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }

  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) {
    const seconds = String(totalSeconds % 60).padStart(2, '0');
    return `${totalMinutes}m ${seconds}s`;
  }

  const hours = Math.floor(totalMinutes / 60);
  const minutes = String(totalMinutes % 60).padStart(2, '0');
  return `${hours}h ${minutes}m`;
}

/**
 * Derives the start timestamp (ms) for the currently running turn.
 * Prefers the last user message `createdAt` (or first active turn item when no
 * user message precedes the active turn, e.g. on retry), falling back to `task.updatedAt`.
 */
export function deriveActiveTurnStartMs(
  items: readonly TelemetryTimelineItem[],
  task: Pick<Task, 'updatedAt' | 'createdAt'>,
): number | null {
  // Skip mid-turn steer messages so steering an active turn does not reset the elapsed timer to 0s.
  let lastUserIndex = -1;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.type !== 'user') continue;
    const intent = item.meta?.intent;
    if (intent === 'steer' || intent === 'promoted_queued_to_steer') continue;
    lastUserIndex = i;
    break;
  }
  if (lastUserIndex === -1) {
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i]!.type === 'user') {
        lastUserIndex = i;
        break;
      }
    }
  }

  const afterUser = lastUserIndex >= 0 ? items.slice(lastUserIndex + 1) : items;

  // If a retry started a new turn after a completed assistant reply without a new
  // user message, anchor to the earliest item of the active running turn.
  const latestRunning = [...afterUser].reverse().find(item => item.status === 'inProgress');
  if (latestRunning) {
    const runningTurn = itemTurnId(latestRunning);
    const hasCompletedAssistantEarlier = afterUser.some(
      item =>
        item.type === 'assistant' &&
        item.status !== 'inProgress' &&
        (runningTurn ? itemTurnId(item) !== runningTurn : item.createdAt < latestRunning.createdAt),
    );
    if (hasCompletedAssistantEarlier) {
      let earliest = isValidTimestamp(latestRunning.createdAt) ? latestRunning.createdAt : null;
      if (runningTurn) {
        for (const item of afterUser) {
          if (itemTurnId(item) === runningTurn && isValidTimestamp(item.createdAt)) {
            earliest = earliest === null ? item.createdAt : Math.min(earliest, item.createdAt);
          }
        }
      }
      if (earliest !== null) return earliest;
    }
  } else if (afterUser.some(item => item.type === 'assistant' && item.status !== 'inProgress')) {
    // Retry thinking state: a completed assistant reply already sits after the
    // last user message and no in-progress item has started yet.
    if (isValidTimestamp(task.updatedAt)) return task.updatedAt;
  }

  if (lastUserIndex >= 0 && isValidTimestamp(items[lastUserIndex]!.createdAt)) {
    return items[lastUserIndex]!.createdAt;
  }

  for (const item of afterUser) {
    if (isValidTimestamp(item.createdAt)) return item.createdAt;
  }

  if (isValidTimestamp(task.updatedAt)) return task.updatedAt;
  if (isValidTimestamp(task.createdAt)) return task.createdAt;
  return null;
}

/**
 * Extracts a concise, human-readable active step label from the latest
 * in-progress tool/work item (e.g. `Running pdflatex`, `Editing main.tex`),
 * or `null` when no tool item is currently in progress.
 */
export function deriveActiveStepLabel(
  items: readonly TelemetryTimelineItem[],
  root: string,
): string | null {
  let activeItem: TelemetryTimelineItem | null = null;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (
      item.status === 'inProgress' &&
      item.type !== 'user' &&
      item.type !== 'assistant' &&
      item.type !== 'reviewOutput' &&
      item.type !== 'demo-progress'
    ) {
      activeItem = item;
      break;
    }
  }
  if (!activeItem) return null;

  if (activeItem.type === 'command') {
    const program = extractCommandProgram(activeItem.text);
    return program ? t('Running {command}', { command: program }) : t('Running command');
  }

  if (activeItem.type === 'files') {
    const files = activeItem.text
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)
      .map(file => relativeTaskPath(file, root));
    if (files.length === 1) return t('Editing {file}', { file: files[0]! });
    if (files.length > 1) return tn(files.length, 'Editing {n} file', 'Editing {n} files');
    return t('Editing files');
  }

  if (activeItem.type === 'pdf') {
    return activeItem.text
      ? t('Viewing the PDF: {places}', { places: activeItem.text })
      : t('Viewing the PDF');
  }

  if (activeItem.type === 'tool' && activeItem.tool) {
    const target = activeItem.tool.target ? relativeTaskPath(activeItem.tool.target, root) : '';
    switch (activeItem.tool.kind) {
      case 'read':
        return target ? t('Reading {file}', { file: target }) : t('Reading a file');
      case 'list':
        return target && target !== '.'
          ? t('Listing files in {folder}', { folder: target })
          : t('Listing files');
      case 'outline':
        return target ? t('Reading outline of {section}', { section: target }) : t('Reading outline');
      case 'search':
        return target ? t('Searching for “{query}”', { query: target }) : t('Searching the document');
      case 'references':
        return target ? t('Finding references to {name}', { name: target }) : t('Finding references');
      case 'build':
        return t('Compiling the document');
      case 'lookup':
        return target ? t('Looking up “{query}”', { query: target }) : t('Looking up a reference');
      case 'web':
        return target ? t('Reading {url}', { url: target }) : t('Reading a webpage');
      case 'ask':
        return t('Waiting for your answer');
      case 'chore':
        return target ? t('Running chore: {chore}', { chore: target }) : t('Running chore mode');
      default:
        break;
    }
  }

  return toolSentence(activeItem) || activeItem.text.trim() || t('Running tool');
}

function collectGroupItems(
  groupItems: readonly TelemetryTimelineItem[],
  allSteps?: ReadonlyMap<string, readonly TelemetryTimelineItem[]>,
): TelemetryTimelineItem[] {
  if (!allSteps || allSteps.size === 0) return [...groupItems];
  const visited = new Set<string>();
  const collected: TelemetryTimelineItem[] = [];
  const visit = (list: readonly TelemetryTimelineItem[], depth: number) => {
    for (const item of list) {
      if (visited.has(item.id)) continue;
      visited.add(item.id);
      collected.push(item);
      if (depth < 3) {
        const children = allSteps.get(item.id);
        if (children?.length) visit(children, depth + 1);
      }
    }
  };
  visit(groupItems, 0);
  return collected;
}

/**
 * Computes the elapsed duration for a `ToolGroup` or standalone multi-step work block.
 * - While running, returns `{ running: true, startMs, durationMs }` (computed against `nowMs` when supplied).
 * - When completed, derives the span from the earliest item `createdAt` to:
 *   1. the latest item `completedAt` (when present), or
 *   2. the immediately following assistant item `createdAt` in the same turn, or
 *   3. the latest item `createdAt` in the group.
 * - Completed durations shorter than 1 second (`< 1000ms`) return `durationMs: null`.
 */
export function deriveWorkGroupDuration(
  groupItems: readonly TelemetryTimelineItem[],
  options: {
    nextItem?: TelemetryTimelineItem;
    nextAssistantCreatedAt?: number;
    allSteps?: ReadonlyMap<string, readonly TelemetryTimelineItem[]>;
    nowMs?: number;
  } = {},
): WorkGroupDuration {
  const all = collectGroupItems(groupItems, options.allSteps);
  if (all.length === 0) {
    return { durationMs: null, running: false, startMs: null };
  }

  let startMs: number | null = null;
  let maxCreatedAt: number | null = null;
  let maxCompletedAt: number | null = null;
  let allHaveCompletedAt = true;
  let running = false;

  for (const item of all) {
    if (item.status === 'inProgress') running = true;
    if (isValidTimestamp(item.createdAt)) {
      startMs = startMs === null ? item.createdAt : Math.min(startMs, item.createdAt);
      maxCreatedAt = maxCreatedAt === null ? item.createdAt : Math.max(maxCreatedAt, item.createdAt);
    }
    if (isValidTimestamp(item.completedAt)) {
      maxCompletedAt =
        maxCompletedAt === null ? item.completedAt : Math.max(maxCompletedAt, item.completedAt);
    } else {
      allHaveCompletedAt = false;
    }
  }

  if (startMs === null) {
    return { durationMs: null, running, startMs: null };
  }

  if (running) {
    const durationMs =
      typeof options.nowMs === 'number' && Number.isFinite(options.nowMs)
        ? Math.max(0, options.nowMs - startMs)
        : null;
    return { durationMs, running: true, startMs };
  }

  let endMs = maxCreatedAt ?? startMs;
  if (maxCompletedAt !== null) {
    endMs = Math.max(endMs, maxCompletedAt);
  }

  const latestItemsHaveCompletedAt =
    maxCreatedAt !== null &&
    all.some(item => item.createdAt === maxCreatedAt) &&
    all
      .filter(item => item.createdAt === maxCreatedAt)
      .every(item => isValidTimestamp(item.completedAt) && item.completedAt >= maxCreatedAt!);

  const hasAuthoritativeCompletedAt =
    maxCompletedAt !== null && (allHaveCompletedAt || latestItemsHaveCompletedAt);

  if (!hasAuthoritativeCompletedAt) {
    let fallbackAssistantCreatedAt: number | null = null;
    if (isValidTimestamp(options.nextAssistantCreatedAt)) {
      fallbackAssistantCreatedAt = options.nextAssistantCreatedAt;
    } else if (
      options.nextItem &&
      options.nextItem.type === 'assistant' &&
      isValidTimestamp(options.nextItem.createdAt)
    ) {
      const groupTurn = itemTurnId(groupItems[groupItems.length - 1]!);
      const nextTurn = itemTurnId(options.nextItem);
      const sameTurn = !groupTurn || !nextTurn || groupTurn === nextTurn;
      if (sameTurn) {
        fallbackAssistantCreatedAt = options.nextItem.createdAt;
      }
    }

    if (fallbackAssistantCreatedAt !== null && fallbackAssistantCreatedAt >= endMs) {
      endMs = fallbackAssistantCreatedAt;
    }
  }

  const elapsed = Math.max(0, endMs - startMs);
  return {
    durationMs: elapsed >= 1_000 ? elapsed : null,
    running: false,
    startMs,
  };
}
