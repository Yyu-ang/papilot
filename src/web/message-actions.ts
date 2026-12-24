import { readNotesInstructions } from '../notes.ts';
import type { TimelineItem, UserMessageIntent } from '../shared.ts';
import type { ReviewMark } from './review-draft.ts';

/** Collapsed height matches T3 Code's `max-h-44` (11rem at 16px = 176px).
 *  Papilot's root font size is 11px, so dimensions are specified in px.
 *  Matches T3 Code's 2x collapse threshold (352px) with resize hysteresis (320px). */
export const COLLAPSED_USER_MESSAGE_MAX_PX = 176;
export const COLLAPSED_USER_MESSAGE_FADE_PX = 28;
export const COLLAPSE_ENTER_THRESHOLD_PX = 352;
export const COLLAPSE_EXIT_THRESHOLD_PX = 320;

export function shouldCollapseUserMessage(measuredHeightPx: number, wasCollapsible: boolean): boolean {
  if (!Number.isFinite(measuredHeightPx) || measuredHeightPx <= 0) return false;
  return wasCollapsible
    ? measuredHeightPx >= COLLAPSE_EXIT_THRESHOLD_PX
    : measuredHeightPx >= COLLAPSE_ENTER_THRESHOLD_PX;
}

export interface TimestampFormatOptions {
  nowMs?: number;
  locale?: string;
  timeZone?: string;
  hour12?: boolean;
  formatYesterday?: (time: string) => string;
}

interface CalendarDay {
  year: number;
  /** Whole UTC days since epoch so day differences ignore DST transitions. */
  index: number;
}

const DATE_TIME_FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();
const MAX_FORMATTER_CACHE = 64;

function getDateTimeFormatter(locale: string | undefined, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${locale ?? ''}|${JSON.stringify(options)}`;
  let formatter = DATE_TIME_FORMATTER_CACHE.get(key);
  if (!formatter) {
    if (DATE_TIME_FORMATTER_CACHE.size >= MAX_FORMATTER_CACHE) {
      const oldest = DATE_TIME_FORMATTER_CACHE.keys().next().value;
      if (oldest !== undefined) DATE_TIME_FORMATTER_CACHE.delete(oldest);
    }
    formatter = new Intl.DateTimeFormat(locale, options);
    DATE_TIME_FORMATTER_CACHE.set(key, formatter);
  }
  return formatter;
}

function calendarDay(date: Date, timeZone?: string): CalendarDay {
  if (!timeZone) {
    const year = date.getFullYear();
    return { year, index: Date.UTC(year, date.getMonth(), date.getDate()) / 86_400_000 };
  }
  const parts = getDateTimeFormatter('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find(entry => entry.type === type)?.value);
  const year = part('year');
  return { year, index: Date.UTC(year, part('month') - 1, part('day')) / 86_400_000 };
}

function formatClockTime(date: Date, locale?: string, timeZone?: string, hour12?: boolean): string {
  const options: Intl.DateTimeFormatOptions = {
    hour: 'numeric',
    minute: '2-digit',
    ...(hour12 !== undefined ? { hour12 } : {}),
    ...(timeZone ? { timeZone } : {}),
  };
  return getDateTimeFormatter(locale, options).format(date);
}

function ordinalSuffix(day: number): string {
  const lastTwo = day % 100;
  if (lastTwo >= 11 && lastTwo <= 13) return 'th';
  switch (day % 10) {
    case 1: return 'st';
    case 2: return 'nd';
    case 3: return 'rd';
    default: return 'th';
  }
}

/** Day-aware compact timestamp matching T3 Code:
 *  - Today (or future): `11:39 AM`
 *  - Yesterday: `Yesterday 11:39 AM` (localized via `formatYesterday`)
 *  - Earlier this year: `12/15 11:39 AM`
 *  - Previous year: `12/15/2025 11:39 AM`
 */
export function formatDayAwareTimestamp(
  timestampMs: number,
  options: TimestampFormatOptions = {},
): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return '';
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) return '';
  const { nowMs = Date.now(), locale, timeZone, hour12, formatYesterday } = options;
  const time = formatClockTime(date, locale, timeZone, hour12);
  const today = calendarDay(new Date(nowMs), timeZone);
  const messageDay = calendarDay(date, timeZone);
  const dayDiff = today.index - messageDay.index;

  if (dayDiff <= 0) return time;
  if (dayDiff === 1) {
    return formatYesterday ? formatYesterday(time) : `Yesterday ${time}`;
  }
  const dateText = getDateTimeFormatter(locale, {
    month: 'numeric',
    day: 'numeric',
    ...(messageDay.year === today.year ? {} : { year: 'numeric' }),
    ...(timeZone ? { timeZone } : {}),
  }).format(date);
  return `${dateText} ${time}`;
}

/** Full human-readable date and time for tooltips and accessible labels (no middle dots). */
export function formatFullTimestampTooltip(
  timestampMs: number,
  options: Pick<TimestampFormatOptions, 'locale' | 'timeZone' | 'hour12'> = {},
): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return '';
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) return '';
  const { locale = 'en', timeZone, hour12 } = options;
  const time = formatClockTime(date, locale, timeZone, hour12);
  if (/^en(?:-|$)/i.test(locale)) {
    const parts = getDateTimeFormatter('en-US', {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      ...(timeZone ? { timeZone } : {}),
    }).formatToParts(date);
    const day = Number(parts.find(p => p.type === 'day')?.value);
    const month = parts.find(p => p.type === 'month')?.value || '';
    const year = parts.find(p => p.type === 'year')?.value || '';
    return `${time}, ${day}${ordinalSuffix(day)} ${month} ${year}`;
  }
  const longDate = getDateTimeFormatter(locale, {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    ...(timeZone ? { timeZone } : {}),
  }).format(date);
  return `${longDate} ${time}`;
}

export interface MessageLinkTarget {
  taskId: string;
  itemId: string;
}

/** Builds a shareable deep-link URL pointing at a specific message in a task. */
export function buildMessageLink(taskId: string, itemId: string, baseHref?: string): string {
  const hash = `#task=${encodeURIComponent(taskId)}&msg=${encodeURIComponent(itemId)}`;
  const raw = baseHref ?? (typeof window !== 'undefined' ? window.location.href : '');
  if (!raw) return hash;
  try {
    const url = new URL(raw);
    url.hash = hash;
    return url.toString();
  } catch {
    const withoutHash = raw.split('#')[0] ?? '';
    return `${withoutHash}${hash}`;
  }
}

/** Parses a `#task=<taskId>&msg=<itemId>` URL hash, returning null if absent or malformed. */
export function parseMessageLinkHash(hash: string): MessageLinkTarget | null {
  if (!hash) return null;
  const trimmed = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!trimmed || (!trimmed.includes('task=') && !trimmed.includes('msg='))) return null;
  let taskId = '';
  let itemId = '';
  for (const part of trimmed.split('&')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq);
    const rawValue = part.slice(eq + 1);
    if (key !== 'task' && key !== 'msg') continue;
    try {
      const decoded = decodeURIComponent(rawValue).trim();
      if (key === 'task') taskId = decoded;
      else if (key === 'msg') itemId = decoded;
    } catch {
      return null;
    }
  }
  if (!taskId || !itemId) return null;
  return { taskId, itemId };
}

export interface ResolvedUserIntent {
  intent: UserMessageIntent;
  unread: boolean;
}

/** Extracts steer intent metadata from a user timeline item. */
export function resolveUserMessageIntent(
  item: Pick<TimelineItem, 'meta' | 'status'>,
): ResolvedUserIntent | null {
  const intent = item.meta?.intent;
  if (intent !== 'steer' && intent !== 'promoted_queued_to_steer') return null;
  return { intent, unread: item.status === 'pending' };
}

export interface MessageRowFlags {
  groupedWithPrevious: boolean;
  groupedWithNext: boolean;
  continuesSteer: boolean;
  isLatestAssistant: boolean;
}

/** Computes consecutive user-message grouping, steer continuation, and trailing
 *  assistant visibility flags across visible timeline entries. */
export function computeMessageRowFlags(
  entries: ReadonlyArray<ReadonlyArray<TimelineItem>>,
): MessageRowFlags[] {
  const isUserEntry = (entry: ReadonlyArray<TimelineItem> | undefined) =>
    Boolean(entry && entry.length === 1 && entry[0]?.type === 'user');
  const isSteerEntry = (entry: ReadonlyArray<TimelineItem> | undefined) =>
    isUserEntry(entry) && resolveUserMessageIntent(entry![0]!) !== null;

  let lastCompletedAssistantIndex = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.length === 1 && entry[0]?.type === 'assistant' && entry[0].status !== 'inProgress') {
      lastCompletedAssistantIndex = i;
      break;
    }
  }

  return entries.map((entry, index) => {
    const user = isUserEntry(entry);
    const groupedWithPrevious = user && isUserEntry(entries[index - 1]);
    const groupedWithNext = user && isUserEntry(entries[index + 1]);
    const continuesSteer = isSteerEntry(entry) && isSteerEntry(entries[index - 1]);
    const isLatestAssistant = index === lastCompletedAssistantIndex;
    return { groupedWithPrevious, groupedWithNext, continuesSteer, isLatestAssistant };
  });
}

const DEFAULT_REPLY_EXCERPT_LENGTH = 220;

/** Extracts a concise opening excerpt and character offsets from assistant text
 *  (preferring rendered plain DOM text when available so chat highlight lookup matches). */
export function extractAssistantOpeningExcerpt(
  text: string,
  maxLength = DEFAULT_REPLY_EXCERPT_LENGTH,
): { quote: string; startOffset: number; endOffset: number } | null {
  if (!text || !text.trim()) return null;
  const leading = text.length - text.trimStart().length;
  const trimmed = text.slice(leading);
  const firstBreak = trimmed.search(/\n\s*\n/);
  const candidate = firstBreak > 0 ? trimmed.slice(0, firstBreak) : trimmed;
  let end = candidate.length;
  if (end > maxLength) {
    const cut = candidate.slice(0, maxLength);
    const lastSpace = cut.lastIndexOf(' ');
    end = lastSpace >= Math.floor(maxLength * 0.5) ? lastSpace : maxLength;
  }
  const rawSlice = candidate.slice(0, end);
  const trailing = rawSlice.length - rawSlice.trimEnd().length;
  const quote = rawSlice.trim();
  if (!quote) return null;
  const startOffset = leading;
  const endOffset = leading + rawSlice.length - trailing;
  return { quote, startOffset, endOffset };
}

/** Builds a ReviewMark for replying directly to an assistant response via the composer draft. */
export function buildReplyToResponseMark(
  item: Pick<TimelineItem, 'id' | 'text' | 'createdAt'>,
  speaker: string,
  renderedPlainText?: string,
): ReviewMark | null {
  const sourceText = renderedPlainText && renderedPlainText.trim() ? renderedPlainText : item.text;
  const opening = extractAssistantOpeningExcerpt(sourceText);
  if (!opening) return null;
  return {
    strip: `chat:${item.id}`,
    round: 0,
    where: `Chat - ${speaker}`,
    quote: opening.quote,
    rects: [],
    region: false,
    chat: {
      itemId: item.id,
      speaker,
      createdAt: item.createdAt,
      startOffset: opening.startOffset,
      endOffset: opening.endOffset,
    },
  };
}

/** Extracts editable prompt text and optional skill ID from a user timeline item. */
export function extractEditableUserPrompt(
  item: Pick<TimelineItem, 'text' | 'meta'>,
): { text: string; skillId: string | null } {
  const isNotesItem = Boolean(item.meta?.notes || readNotesInstructions(item.text));
  const text = isNotesItem
    ? (item.meta?.request ?? '').trim()
    : (item.meta?.request ?? item.text ?? '').trim();
  const skillId = item.meta?.skill?.id ?? null;
  return { text, skillId };
}

/** Extracts copyable text for any user message variant (regular, notes, build failure). */
export function extractUserCopyText(item: Pick<TimelineItem, 'text' | 'meta'>): string {
  if (item.meta?.build) {
    return [item.meta.build.error, ...item.meta.build.details].filter(Boolean).join('\n');
  }
  if (item.meta?.request?.trim()) return item.meta.request.trim();
  if (item.text?.trim()) return item.text.trim();
  if (item.meta?.notes?.length) {
    return item.meta.notes
      .map(note => [note.quote, note.comment].filter(Boolean).join(': '))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/** Builds the request payload for POST /api/tasks/:id/fork. */
export function buildForkRequestPayload(options: {
  itemId?: string;
  beforeItemId?: string;
  taskTitle?: string;
  id?: string;
}): { itemId?: string; beforeItemId?: string; title?: string; id?: string } {
  const payload: { itemId?: string; beforeItemId?: string; title?: string; id?: string } = {};
  if (options.beforeItemId) payload.beforeItemId = options.beforeItemId;
  else if (options.itemId) payload.itemId = options.itemId;
  if (options.id) payload.id = options.id;
  const trimmedTitle = options.taskTitle?.trim();
  if (trimmedTitle) {
    const suffix = ' (fork)';
    const base = trimmedTitle.endsWith(suffix) ? trimmedTitle : `${trimmedTitle}${suffix}`;
    payload.title = base.slice(0, 120);
  }
  return payload;
}
