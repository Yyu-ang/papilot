import { useSyncExternalStore } from 'react';
import { browserStorage, storageKey } from './storage.ts';

// A maximum width, not a fixed width. Every value therefore remains safe on a
// phone, and text size changes do not invalidate the reading preference.
export type HtmlReadingWidth = number | 'full';
export const HTML_READING_WIDTH_KEY = 'papilot:html-reading-width';
export const NARROW_HTML_READING_WIDTH = 44;
export const BALANCED_HTML_READING_WIDTH = 64;
export const MIN_HTML_READING_WIDTH = 16;
export const MAX_HTML_READING_WIDTH = 120;
export const DEFAULT_HTML_READING_WIDTH: HtmlReadingWidth = NARROW_HTML_READING_WIDTH;
export const HTML_READING_WIDTH_PRESETS = [
  { value: 'full' as const },
  { value: BALANCED_HTML_READING_WIDTH },
  { value: NARROW_HTML_READING_WIDTH },
] as const;

export function parseHtmlReadingWidth(value: string | null): HtmlReadingWidth {
  if (value === 'full') return value;
  const text = value?.trim();
  if (!text) return DEFAULT_HTML_READING_WIDTH;
  const width = Number(text);
  return Number.isFinite(width)
    ? Math.min(MAX_HTML_READING_WIDTH, Math.max(MIN_HTML_READING_WIDTH, Math.round(width)))
    : DEFAULT_HTML_READING_WIDTH;
}

export const htmlReadingWidthCss = (width: HtmlReadingWidth) => width === 'full' ? 'none' : `${width}rem`;
export const htmlReadingColumnCss = (width: HtmlReadingWidth) => width === 'full' ? '100%' : `${width}rem`;
export function applyHtmlReadingWidth(doc: Document, width: HtmlReadingWidth) {
  doc.documentElement.style.setProperty('--papilot-column', htmlReadingWidthCss(width));
}

export function htmlReadingWidthFromDrag(startWidth: number, availableWidth: number, movement: number, fontSize: number): HtmlReadingWidth {
  // An edge at the viewport boundary represents full width, not a rem value
  // that becomes needlessly large when the window is enlarged again.
  if (startWidth + movement >= availableWidth - 1) return 'full';
  if (!Number.isFinite(fontSize) || fontSize <= 0) return DEFAULT_HTML_READING_WIDTH;
  return parseHtmlReadingWidth(String((startWidth + movement) / fontSize));
}

let width = parseHtmlReadingWidth(browserStorage.getItem(HTML_READING_WIDTH_KEY));
const LAST_WIDTH_KEY = HTML_READING_WIDTH_KEY + ':last-limited';
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const snapshot = () => width;
function apply(next: HtmlReadingWidth) {
  if (next === width) return;
  width = next;
  listeners.forEach(listener => listener());
}
if (typeof window !== 'undefined') window.addEventListener('storage', event => {
  if (event.key === storageKey(HTML_READING_WIDTH_KEY) || event.key === null)
    apply(parseHtmlReadingWidth(browserStorage.getItem(HTML_READING_WIDTH_KEY)));
});

export function setHtmlReadingWidth(next: HtmlReadingWidth) {
  const value = parseHtmlReadingWidth(typeof next === 'string' ? next : String(next));
  if (value === 'full' && width !== 'full') browserStorage.setItem(LAST_WIDTH_KEY, String(width));
  browserStorage.setItem(HTML_READING_WIDTH_KEY, String(value));
  apply(value);
}
export function useHtmlReadingWidth() {
  return useSyncExternalStore(subscribe, snapshot);
}

export function toggleHtmlReadingWidth() {
  const previous = parseHtmlReadingWidth(browserStorage.getItem(LAST_WIDTH_KEY));
  setHtmlReadingWidth(width === 'full' ? (previous === 'full' ? DEFAULT_HTML_READING_WIDTH : previous) : 'full');
}
