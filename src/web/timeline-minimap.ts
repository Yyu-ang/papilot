import { aiReviewSummary, isFeedbackPrompt } from '../conversation.ts';
import { readNotesInstructions } from '../notes.ts';
import type { TimelineItem } from '../shared.ts';
import { visibleTimeline } from './refresh.ts';

export const TIMELINE_MINIMAP_MIN_ITEMS = 2;
export const TIMELINE_MINIMAP_ITEM_SPACING = 8;
export const TIMELINE_MINIMAP_MIN_MARK_SPACING = 5;
export const TIMELINE_MINIMAP_TARGET_OFFSET = 20;

const TIMELINE_MINIMAP_MAX_HEIGHT_CSS = 'max(64px, calc(100% - 160px))';

export interface TimelineMinimapItem {
  readonly id: string;
  readonly userText: string;
  readonly assistantText: string | null;
}

export interface TimelineMinimapLabels {
  readonly notes: string;
  readonly chatAnnotations: string;
  readonly buildFailed: string;
  readonly reviewFeedback: string;
  readonly userMessage: string;
}

const DEFAULT_LABELS: TimelineMinimapLabels = {
  notes: 'PDF annotations',
  chatAnnotations: 'Chat annotations',
  buildFailed: 'Build failed',
  reviewFeedback: 'Review feedback',
  userMessage: 'User message',
};

/** Strips common Markdown syntax into a clean single-run plain-text preview. */
export function stripMarkdownPreview(text: string, maxChars = 240): string {
  if (!text) return '';
  let plain = text
    // Remove closed fenced code block markers while keeping inner text compact.
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, ' $1 ')
    // Also strip an unclosed opening fence while an assistant reply is still streaming.
    .replace(/```[^\n]*(?:\n|$)/g, ' ')
    // Images: keep alt text if non-empty.
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    // Links: keep link label.
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    // Inline code: unwrap backticks.
    .replace(/`([^`]+)`/g, '$1')
    // ATX headings, blockquotes, list markers at start of lines.
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+\.\s+)/gm, '')
    // Bold, italic, strikethrough wrappers.
    .replace(/(\*\*|__|~~)(.*?)\1/g, '$2')
    .replace(/(^|[^\w])(\*|_)(?=\S)(.*?)(?<=\S)\2(?=[^\w]|$)/g, '$1$3')
    // Horizontal rules.
    .replace(/^\s*(?:[-*_]\s*){3,}$/gm, ' ')
    // Collapse whitespace.
    .replace(/\s+/g, ' ')
    .trim();

  if (plain.length > maxChars) {
    const sliced = plain.slice(0, maxChars).trimEnd();
    const lastSpace = sliced.lastIndexOf(' ');
    plain = (lastSpace > maxChars * 0.6 ? sliced.slice(0, lastSpace) : sliced) + '…';
  }
  return plain;
}

function resolveUserPreviewText(item: TimelineItem, labels: TimelineMinimapLabels): string {
  const notes = item.meta?.notes || readNotesInstructions(item.text);
  if (notes) {
    if (item.meta?.notes && item.text.trim()) {
      const cleaned = stripMarkdownPreview(item.text, 160);
      if (cleaned) return cleaned;
    }
    const first = notes[0];
    const firstText = first ? stripMarkdownPreview(first.comment || first.quote || '', 160) : '';
    if (firstText) return firstText;
    const allChat = notes.length > 0 && notes.every(note => Boolean(note.chat) || /^Chat (?:·|-) /i.test(note.where));
    return allChat ? labels.chatAnnotations : labels.notes;
  }

  if (item.meta?.build) {
    const err = stripMarkdownPreview(item.meta.build.error || '', 120);
    return err ? `${labels.buildFailed}: ${err}` : labels.buildFailed;
  }

  if (item.meta?.sendsFeedback || isFeedbackPrompt(item.text)) {
    return labels.reviewFeedback;
  }

  const text = stripMarkdownPreview(item.text, 160);
  if (text) return text;

  const skillName = item.meta?.skill?.name;
  if (skillName) return skillName;

  const attachments = item.meta?.attachments;
  if (attachments?.length) {
    return attachments.map(file => file.name).filter(Boolean).join(', ') || labels.userMessage;
  }

  return labels.userMessage;
}

function resolveFinalAssistantTextForTurn(
  items: readonly TimelineItem[],
  userIndex: number,
  reviewMode: boolean,
): string | null {
  let finalText: string | null = null;
  for (let i = userIndex + 1; i < items.length; i += 1) {
    const entry = items[i];
    if (entry.type === 'user') break;
    if (entry.type === 'assistant') {
      const raw = reviewMode ? aiReviewSummary(entry.text) : entry.text;
      const cleaned = stripMarkdownPreview(raw, 240);
      if (cleaned) finalText = cleaned;
    }
  }
  return finalText;
}

/** Derives one minimap entry per top-level user turn, pairing it with the turn's final assistant reply. */
export function deriveTimelineMinimapItems(
  items: readonly TimelineItem[],
  options?: {
    readonly reviewMode?: boolean;
    readonly labels?: Partial<TimelineMinimapLabels>;
  },
): TimelineMinimapItem[] {
  const reviewMode = Boolean(options?.reviewMode);
  const labels: TimelineMinimapLabels = { ...DEFAULT_LABELS, ...options?.labels };
  const ids = new Set(items.map(item => item.id));
  const topLevel = visibleTimeline([...items]).filter(
    item => item.type !== 'reviewOutput' && !(item.parent && ids.has(item.parent)),
  );

  const result: TimelineMinimapItem[] = [];
  for (let i = 0; i < topLevel.length; i += 1) {
    const item = topLevel[i];
    if (item.type !== 'user') continue;
    result.push({
      id: item.id,
      userText: resolveUserPreviewText(item, labels),
      assistantText: resolveFinalAssistantTextForTurn(topLevel, i, reviewMode),
    });
  }
  return result;
}

export function resolveTimelineMinimapHeightStyle(itemCount: number): string {
  const naturalHeight = Math.max(1, (itemCount - 1) * TIMELINE_MINIMAP_ITEM_SPACING);
  return `min(${naturalHeight}px, ${TIMELINE_MINIMAP_MAX_HEIGHT_CSS})`;
}

export function resolveTimelineMinimapTopPercent(index: number, itemCount: number): number {
  if (itemCount <= 1) return 0;
  return (Math.max(0, Math.min(index, itemCount - 1)) / (itemCount - 1)) * 100;
}

/** Strips that fit the measured rail; beyond that, neighbouring turns share one bar. */
export function resolveTimelineMinimapMarkCount(itemCount: number, railHeight: number): number {
  if (itemCount <= 0) return 0;
  if (railHeight <= 0) return itemCount;
  const capacity = Math.floor(railHeight / TIMELINE_MINIMAP_MIN_MARK_SPACING) + 1;
  return Math.min(itemCount, Math.max(2, capacity));
}

/** Nearest visible strip index for an item index on the rail. */
export function resolveTimelineMinimapMarkIndex(
  itemIndex: number,
  itemCount: number,
  markCount: number,
): number {
  if (itemCount <= 1 || markCount <= 1) return 0;
  if (markCount >= itemCount) return itemIndex;
  return Math.round((itemIndex / (itemCount - 1)) * (markCount - 1));
}

export function resolveTimelineMinimapIndexFromPointer(input: {
  readonly itemCount: number;
  readonly railTop: number;
  readonly railHeight: number;
  readonly pointerY: number;
}): number | null {
  if (input.itemCount <= 0 || input.railHeight <= 0) return null;
  if (input.itemCount === 1) return 0;
  const progress = Math.max(0, Math.min(1, (input.pointerY - input.railTop) / input.railHeight));
  return Math.max(0, Math.min(input.itemCount - 1, Math.round(progress * (input.itemCount - 1))));
}

export interface TurnSpan {
  readonly top: number;
  readonly bottom: number;
}

/**
 * Determines which turns intersect the scroller viewport and which turn is the
 * current navigation anchor (preferring the first visible user prompt, else the
 * turn whose reply currently spans the top of the viewport).
 */
export function resolveVisibleTurnState(
  spans: readonly TurnSpan[],
  viewportTop: number,
  viewportBottom: number,
): { visibleIndices: boolean[]; currentIndex: number | null } {
  const visibleIndices = spans.map(
    span => span.top < viewportBottom && span.bottom > viewportTop,
  );
  if (viewportBottom <= viewportTop || !spans.length) {
    return { visibleIndices, currentIndex: null };
  }

  let precedingIndex: number | null = null;
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i];
    if (span.top >= viewportTop) {
      if (span.top < viewportBottom) return { visibleIndices, currentIndex: i };
      return { visibleIndices, currentIndex: precedingIndex };
    }
    precedingIndex = i;
  }
  return { visibleIndices, currentIndex: precedingIndex };
}
