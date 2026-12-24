import type { ChatPlace } from '../shared.ts';
import { viewOf } from './owner-window.ts';

export interface TextMatch {
  start: number;
  end: number;
}

export interface SegmentRange {
  startNodeIndex: number;
  startOffset: number;
  endNodeIndex: number;
  endOffset: number;
}

export interface ChatSearchMatch {
  range: Range;
  element: HTMLElement;
}

export interface ChatSelection {
  itemId: string;
  speaker: string;
  createdAt: number;
  quote: string;
  startOffset: number;
  endOffset: number;
  range: Range;
}

/** Case-insensitive non-overlapping substring matches within `text`, mapped
 *  back to exact original UTF-16 code-unit indices even when `toLowerCase()`
 *  expands characters (e.g. `İ` -> `i\u0307`). */
export function findTextMatches(text: string, query: string): TextMatch[] {
  const needle = query.trim().toLowerCase();
  if (!needle || !text) return [];
  const haystack = text.toLowerCase();
  const matches: TextMatch[] = [];
  if (haystack.length === text.length) {
    let index = haystack.indexOf(needle, 0);
    while (index !== -1) {
      matches.push({ start: index, end: index + needle.length });
      index = haystack.indexOf(needle, index + needle.length);
    }
    return matches;
  }

  const startMap: number[] = [];
  const endMap: number[] = [];
  let lower = '';
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const piece = text.slice(i, i + step).toLowerCase();
    lower += piece;
    for (let k = 0; k < piece.length; k++) {
      startMap.push(i);
      endMap.push(i + step);
    }
    i += step;
  }
  const searchSource = lower.length === haystack.length ? haystack : lower;
  let index = searchSource.indexOf(needle, 0);
  while (index !== -1) {
    const start = startMap[index];
    const end = endMap[index + needle.length - 1];
    if (start !== undefined && end !== undefined && end > start) {
      matches.push({ start, end });
    }
    let next = index + needle.length;
    while (next < searchSource.length && startMap[next] < end) next++;
    index = searchSource.indexOf(needle, next);
  }
  return matches;
}

/** Maps character offsets in concatenated text segments back to node-local
 *  start/end pairs, handling matches that span inline elements (e.g. bold, code). */
export function mapMatchesToSegments(
  segments: readonly { length: number }[],
  matches: readonly TextMatch[],
): SegmentRange[] {
  if (!segments.length || !matches.length) return [];
  const starts: number[] = new Array(segments.length);
  let total = 0;
  for (let i = 0; i < segments.length; i++) {
    starts[i] = total;
    total += segments[i].length;
  }
  const results: SegmentRange[] = [];
  let segIdx = 0;
  for (const match of matches) {
    if (match.start < 0 || match.end <= match.start || match.end > total) continue;
    while (segIdx < segments.length - 1 && starts[segIdx] + segments[segIdx].length <= match.start) segIdx++;
    if (starts[segIdx] > match.start) {
      segIdx = 0;
      while (segIdx < segments.length - 1 && starts[segIdx] + segments[segIdx].length <= match.start) segIdx++;
    }
    const startNodeIndex = segIdx;
    const startOffset = match.start - starts[startNodeIndex];
    let endIdx = startNodeIndex;
    while (endIdx < segments.length - 1 && starts[endIdx] + segments[endIdx].length < match.end) endIdx++;
    const endOffset = match.end - starts[endIdx];
    results.push({ startNodeIndex, startOffset, endNodeIndex: endIdx, endOffset });
  }
  return results;
}

/** Resolves a quoted excerpt within `fullText`, preferring exact recorded
 *  offsets when they still match, then falling back to exact/whitespace search. */
export function resolveTextOffset(
  fullText: string,
  quote: string,
  startOffset?: number,
  endOffset?: number,
): TextMatch | null {
  if (!fullText || !quote) return null;
  const compact = (value: string) => value.replace(/\s+/g, ' ').trim();
  const normalizedQuote = compact(quote);
  if (!normalizedQuote) return null;

  if (
    typeof startOffset === 'number' &&
    typeof endOffset === 'number' &&
    startOffset >= 0 &&
    endOffset > startOffset &&
    endOffset <= fullText.length
  ) {
    const slice = fullText.slice(startOffset, endOffset);
    if (slice === quote || compact(slice) === normalizedQuote) {
      return { start: startOffset, end: endOffset };
    }
  }

  const exactIndex = fullText.indexOf(quote);
  if (exactIndex !== -1) return { start: exactIndex, end: exactIndex + quote.length };

  // Fallback: match with collapsed whitespace while mapping back to original indices.
  const map: number[] = [];
  let collapsed = '';
  let inSpace = false;
  for (let i = 0; i < fullText.length; i++) {
    const ch = fullText[i];
    if (/\s/.test(ch)) {
      if (collapsed.length > 0 && !inSpace) {
        collapsed += ' ';
        map.push(i);
        inSpace = true;
      }
    } else {
      collapsed += ch;
      map.push(i);
      inSpace = false;
    }
  }
  const index = collapsed.indexOf(normalizedQuote);
  if (index === -1) return null;
  const start = map[index];
  const lastCharPos = map[index + normalizedQuote.length - 1];
  return start !== undefined && lastCharPos !== undefined ? { start, end: lastCharPos + 1 } : null;
}

const SKIP_SELECTOR = '.message-actions, .markdown-code-actions, .markdown-table-actions, .markdown-mermaid-canvas, .user-message-collapse-footer, .user-message-intent, .work-shimmer-overlay, .visit-watermark-divider, .katex-mathml, .working, .spinner, script, style, noscript, [hidden]';
const BLOCK_SELECTOR = 'p, li, h1, h2, h3, h4, h5, h6, pre, blockquote, tr, summary, .message-body, .tool-item, .tool-group, .worker-message, .restart-link, .task-error, .conversation-error';

function shouldSkipTextNode(node: Text): boolean {
  if (!node.data) return true;
  const parent = node.parentElement;
  if (!parent) return true;
  return Boolean(parent.closest(SKIP_SELECTOR));
}

/** Collects visible text nodes inside a single `.message-body` element. */
export function collectMessageTextNodes(body: HTMLElement): Text[] {
  const doc = body.ownerDocument;
  const walker = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    const text = current as Text;
    if (!shouldSkipTextNode(text) && !text.parentElement?.closest('[data-chat-find-fold]')) nodes.push(text);
  }
  return nodes;
}

function buildRangeFromSegment(doc: Document, nodes: readonly Text[], seg: SegmentRange): Range | null {
  const startNode = nodes[seg.startNodeIndex];
  const endNode = nodes[seg.endNodeIndex];
  if (!startNode || !endNode) return null;
  const range = doc.createRange();
  range.setStart(startNode, Math.min(seg.startOffset, startNode.data.length));
  range.setEnd(endNode, Math.min(seg.endOffset, endNode.data.length));
  return range;
}

/** Finds all case-insensitive matches of `query` inside `.thread` without mutating
 *  any DOM nodes. Groups adjacent inline text nodes by their nearest block
 *  container so matches can cross `<strong>`/`<code>`/`<a>` boundaries without
 *  bleeding across paragraphs or messages. */
export function findThreadMatches(thread: HTMLElement, query: string): ChatSearchMatch[] {
  if (!query.trim()) return [];
  const doc = thread.ownerDocument;
  const walker = doc.createTreeWalker(thread, NodeFilter.SHOW_TEXT);
  const groups: { block: Element; nodes: Text[] }[] = [];
  let currentGroup: { block: Element; nodes: Text[] } | null = null;

  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    const text = current as Text;
    if (shouldSkipTextNode(text)) continue;
    const parent = text.parentElement!;
    const block = parent.closest(BLOCK_SELECTOR) ?? thread;
    if (!currentGroup || currentGroup.block !== block) {
      currentGroup = { block, nodes: [text] };
      groups.push(currentGroup);
    } else {
      currentGroup.nodes.push(text);
    }
  }

  const results: ChatSearchMatch[] = [];
  for (const group of groups) {
    const fullText = group.nodes.map(node => node.data).join('');
    const matches = findTextMatches(fullText, query);
    if (!matches.length) continue;
    const segments = mapMatchesToSegments(
      group.nodes.map(node => ({ length: node.data.length })),
      matches,
    );
    for (const seg of segments) {
      const range = buildRangeFromSegment(doc, group.nodes, seg);
      if (!range) continue;
      const startEl = group.nodes[seg.startNodeIndex].parentElement;
      const anchor = startEl?.closest<HTMLElement>('.message, .tool-item, .tool-group, .collab-dispatch-card') ?? (group.block as HTMLElement);
      results.push({ range, element: anchor });
    }
  }
  return results;
}

/** Opens any collapsed ancestor `<details>` elements, `[data-chat-find-fold]`
 *  regions, and folded long user messages containing `range` so the matched
 *  text is visible and measurable before scrolling to it. */
export function revealDetailsForRange(range: Range): boolean {
  let opened = false;
  let current: Element | null =
    range.startContainer.nodeType === Node.ELEMENT_NODE
      ? (range.startContainer as Element)
      : range.startContainer.parentElement;
  while (current) {
    if (current.tagName === 'DETAILS' && !(current as HTMLDetailsElement).open) {
      (current as HTMLDetailsElement).open = true;
      opened = true;
    } else if (current.hasAttribute('data-chat-find-fold')) {
      current.dispatchEvent(new CustomEvent('chat-find-reveal'));
      opened = true;
    }
    if (current.getAttribute('data-user-message-collapsed') === 'true') {
      const EventCtor = (viewOf(current) as typeof window).CustomEvent;
      current.dispatchEvent(new EventCtor('papilot:reveal-collapsed', { bubbles: false }));
      opened = true;
    }
    current = current.parentElement;
  }
  return opened;
}

function firstVisibleRect(range: Range): DOMRect {
  const rects = range.getClientRects?.();
  if (rects) {
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      if (r.width > 0 || r.height > 0) return r;
    }
  }
  return range.getBoundingClientRect();
}

function isScrollableOverflow(value: string): boolean {
  return value === 'auto' || value === 'scroll' || value === 'overlay';
}

/** Smoothly scrolls any nested scroll containers (e.g. `<pre>`, tables, code
 *  blocks) and then `scroller` so `range` sits comfortably in view. */
export function scrollRangeIntoView(
  scroller: HTMLElement,
  range: Range,
  fallbackElement?: HTMLElement | null,
): void {
  const view = viewOf(scroller);
  const reducedMotion = view.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

  // Reveal across independently scrollable ancestors inside `scroller` first
  // so outer scroll measurements use the updated visible coordinates.
  let current = elementOf(range.startContainer) as HTMLElement | null;
  while (current && current !== scroller && scroller.contains(current)) {
    const style = view.getComputedStyle?.(current);
    const canScrollY = Boolean(style && isScrollableOverflow(style.overflowY)) && current.scrollHeight > current.clientHeight + 1;
    const canScrollX = Boolean(style && isScrollableOverflow(style.overflowX)) && current.scrollWidth > current.clientWidth + 1;
    if (canScrollY || canScrollX) {
      const rect = firstVisibleRect(range);
      if (rect.height > 0 || rect.width > 0) {
        const box = current.getBoundingClientRect();
        const padY = Math.min(8, current.clientHeight / 4);
        const padX = Math.min(8, current.clientWidth / 4);
        if (canScrollY && (rect.top < box.top + padY || rect.bottom > box.bottom - padY)) {
          const maxTop = Math.max(0, current.scrollHeight - current.clientHeight);
          current.scrollTop = Math.max(0, Math.min(maxTop, current.scrollTop + (rect.top - box.top) - current.clientHeight / 3));
        }
        if (canScrollX && (rect.left < box.left + padX || rect.right > box.right - padX)) {
          const maxLeft = Math.max(0, current.scrollWidth - current.clientWidth);
          current.scrollLeft = Math.max(0, Math.min(maxLeft, current.scrollLeft + (rect.left - box.left) - current.clientWidth / 3));
        }
      }
    }
    current = current.parentElement;
  }

  const matchRect = firstVisibleRect(range);
  const scrollerRect = scroller.getBoundingClientRect();
  if (matchRect.height > 0 || matchRect.width > 0) {
    const targetTop = Math.max(0, scroller.scrollTop + (matchRect.top - scrollerRect.top) - scroller.clientHeight / 3);
    const canScrollX = scroller.scrollWidth > scroller.clientWidth + 1;
    const needsLeft = canScrollX && (matchRect.left < scrollerRect.left + 8 || matchRect.right > scrollerRect.right - 8);
    const targetLeft = needsLeft
      ? Math.max(0, Math.min(scroller.scrollWidth - scroller.clientWidth, scroller.scrollLeft + (matchRect.left - scrollerRect.left) - scroller.clientWidth / 3))
      : scroller.scrollLeft;
    const behavior: ScrollBehavior =
      reducedMotion || Math.abs(targetTop - scroller.scrollTop) > scroller.clientHeight * 2 ? 'instant' : 'smooth';
    scroller.scrollTo({ top: targetTop, ...(needsLeft ? { left: targetLeft } : {}), behavior });
    return;
  }
  const el =
    fallbackElement ??
    (range.startContainer.nodeType === Node.ELEMENT_NODE
      ? (range.startContainer as HTMLElement)
      : range.startContainer.parentElement);
  el?.scrollIntoView({ block: 'center', behavior: reducedMotion ? 'instant' : 'smooth' });
}

function elementOf(node: Node | null): Element | null {
  if (!node) return null;
  return node.nodeType === 1 ? (node as Element) : node.parentElement;
}

/** True iff `(endContainer, endOffset)` sits at the very start of `boundary`
 *  with zero meaningful text (or image) between the start of `boundary` and the endpoint. */
export function isAtBoundaryStart(boundary: Element, endContainer: Node, endOffset: number): boolean {
  if (endOffset !== 0 || !boundary.contains(endContainer)) return false;
  let current: Node | null = endContainer;
  while (current && current !== boundary) {
    let prev = current.previousSibling;
    while (prev) {
      if ((prev.textContent ?? '').trim().length > 0) return false;
      if (prev.nodeType === 1) {
        const el = prev as Element;
        if (el.tagName === 'IMG' || Boolean(el.querySelector?.('img'))) return false;
      }
      prev = prev.previousSibling;
    }
    current = current.parentNode;
  }
  return current === boundary;
}

/** Reads the current text selection inside `thread` if it lies within a single
 *  user or assistant message body and returns its quote + exact offsets. */
export function readMessageSelection(thread: HTMLElement): ChatSelection | null {
  const doc = thread.ownerDocument;
  const selection = doc.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const rawRange = selection.getRangeAt(0);
  const startEl = elementOf(rawRange.startContainer);
  const endEl = elementOf(rawRange.endContainer);
  if (!startEl || !endEl || !thread.contains(startEl) || !thread.contains(endEl)) return null;
  if (startEl.closest('input, textarea, select, [contenteditable="true"], .message-actions')) return null;

  const startArticle = startEl.closest<HTMLElement>('.message[data-item-id]');
  const rawEndArticle = endEl.closest<HTMLElement>('.message[data-item-id]');
  // Triple-clicking the final line of a message can land endContainer at offset 0 of the next sibling,
  // but only accept that boundary when zero meaningful content precedes the endpoint in that sibling.
  const endArticle = rawEndArticle === startArticle
    ? rawEndArticle
    : startArticle?.nextElementSibling && isAtBoundaryStart(startArticle.nextElementSibling, rawRange.endContainer, rawRange.endOffset)
      ? startArticle
      : rawEndArticle;
  if (!startArticle || startArticle !== endArticle) return null;

  const body = startArticle.querySelector<HTMLElement>('.message-body');
  if (!body) return null;

  // Clamp selection range to `.message-body` when a drag touches the message edge.
  const bodyRange = doc.createRange();
  bodyRange.selectNodeContents(body);
  const range = rawRange.cloneRange();
  if (range.compareBoundaryPoints(Range.START_TO_START, bodyRange) < 0) {
    range.setStart(bodyRange.startContainer, bodyRange.startOffset);
  }
  if (range.compareBoundaryPoints(Range.END_TO_END, bodyRange) > 0) {
    range.setEnd(bodyRange.endContainer, bodyRange.endOffset);
  }
  if (range.collapsed) return null;

  const nodes = collectMessageTextNodes(body);
  if (!nodes.length) return null;

  let pos = 0;
  let startOffset = -1;
  let endOffset = -1;
  let rawText = '';

  for (const node of nodes) {
    const len = node.data.length;
    let cmpStart: number;
    let cmpEnd: number;
    try {
      cmpStart = range.comparePoint(node, 0);
      cmpEnd = range.comparePoint(node, len);
    } catch {
      pos += len;
      continue;
    }
    const touchesStart = node === range.startContainer;
    const touchesEnd = node === range.endContainer;
    if (!touchesStart && !touchesEnd && (cmpEnd < 0 || cmpStart > 0)) {
      pos += len;
      continue;
    }
    const localStart = touchesStart ? range.startOffset : 0;
    const localEnd = touchesEnd ? range.endOffset : len;
    if (localEnd > localStart) {
      if (startOffset === -1) startOffset = pos + localStart;
      endOffset = pos + localEnd;
      rawText += node.data.slice(localStart, localEnd);
    }
    pos += len;
  }

  if (startOffset === -1 || endOffset <= startOffset) return null;
  const leading = rawText.length - rawText.trimStart().length;
  const trailing = rawText.length - rawText.trimEnd().length;
  const quote = rawText.trim();
  if (!quote) return null;

  const trimmedStart = startOffset + leading;
  const trimmedEnd = endOffset - trailing;
  if (trimmedEnd <= trimmedStart) return null;

  const itemId = startArticle.dataset.itemId || '';
  const speaker = startArticle.dataset.speaker || 'Assistant';
  const createdAt = Number(startArticle.dataset.createdAt || '0') || 0;
  if (!itemId) return null;

  return {
    itemId,
    speaker,
    createdAt,
    quote,
    startOffset: trimmedStart,
    endOffset: trimmedEnd,
    range,
  };
}

/** Resolves a chat annotation note back to its DOM `Range` and message `<article>`. */
export function resolveChatAnnotationRange(
  thread: HTMLElement,
  target: { chat?: ChatPlace; quote: string },
): { range: Range | null; article: HTMLElement | null } {
  const itemId = target.chat?.itemId;
  if (!itemId) return { range: null, article: null };
  const article = Array.from(thread.querySelectorAll<HTMLElement>('.message[data-item-id]'))
    .find(el => el.dataset.itemId === itemId) ?? null;
  if (!article) return { range: null, article: null };
  const body = article.querySelector<HTMLElement>('.message-body');
  if (!body) return { range: null, article };
  const nodes = collectMessageTextNodes(body);
  if (!nodes.length) return { range: null, article };
  const fullText = nodes.map(node => node.data).join('');
  const match = resolveTextOffset(fullText, target.quote, target.chat?.startOffset, target.chat?.endOffset);
  if (!match) return { range: null, article };
  const [seg] = mapMatchesToSegments(
    nodes.map(node => ({ length: node.data.length })),
    [match],
  );
  if (!seg) return { range: null, article };
  return { range: buildRangeFromSegment(thread.ownerDocument, nodes, seg), article };
}
