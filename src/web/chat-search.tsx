import { useLayoutEffect, useRef, type Ref } from 'react';
import { Icon } from './icons.tsx';
import { t } from './i18n.ts';
import { viewOf } from './owner-window.ts';
import type { ChatSelection } from './chat-search.ts';

/** Search bar at the top of `.conversation-history`, matching `PdfFind`
 *  ergonomics and semantics (`<search>` landmark + polite live match count). */
export function ChatFind({
  inputRef,
  query,
  matches,
  onQuery,
  onNext,
  onClose,
}: {
  inputRef?: Ref<HTMLInputElement>;
  query: string;
  matches: { current: number; total: number };
  onQuery: (query: string) => void;
  onNext: (previous: boolean) => void;
  onClose: () => void;
}) {
  const trimmed = query.trim();
  const status = trimmed
    ? matches.total > 0
      ? t('{current} of {total}', { current: matches.current, total: matches.total })
      : t('No matches')
    : '';
  return (
    <search
      className="pdf-find chat-find"
      aria-label={t('Find in chat')}
      onKeyDown={event => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing && event.keyCode !== 229) {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <Icon name="search" size={15}/>
      <input
        ref={inputRef}
        type="search"
        autoFocus
        aria-label={t('Find in chat')}
        placeholder={t('Find in chat')}
        value={query}
        onChange={event => onQuery(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229) {
            event.preventDefault();
            onNext(event.shiftKey);
          }
        }}
      />
      <span className="pdf-find-count" aria-live="polite" aria-atomic="true">{status}</span>
      <button
        type="button"
        className="icon-button"
        aria-label={t('Previous match')}
        disabled={!matches.total}
        onClick={() => onNext(true)}
      >
        <Icon name="chevronUp" size={16}/>
      </button>
      <button
        type="button"
        className="icon-button"
        aria-label={t('Next match')}
        disabled={!matches.total}
        onClick={() => onNext(false)}
      >
        <Icon name="chevronDown" size={16}/>
      </button>
      <button
        type="button"
        className="icon-button"
        aria-label={t('Close search')}
        onClick={onClose}
      >
        <Icon name="close" size={15}/>
      </button>
    </search>
  );
}

/** Floating action pill shown beside a text selection in `.conversation-history`,
 *  clamped to the visible scroll viewport and flipping above near the bottom. */
export function ChatSelectionAction({
  selection,
  host,
  scroller,
  onAnnotate,
}: {
  selection: ChatSelection | null;
  host: HTMLElement | null;
  scroller: HTMLElement | null;
  onAnnotate: (selection: ChatSelection) => void;
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    const button = buttonRef.current;
    if (!selection || !host || !scroller || !button) return;
    const view = viewOf(host);
    let frame = 0;

    const place = () => {
      if (!selection.range.startContainer.isConnected || !selection.range.endContainer.isConnected) {
        button.style.visibility = 'hidden';
        return;
      }
      const rects = Array.from(selection.range.getClientRects()).filter(r => r.width > 0 || r.height > 0);
      const anchor = rects[rects.length - 1] ?? selection.range.getBoundingClientRect();
      const bounds = selection.range.getBoundingClientRect();
      const viewBox = scroller.getBoundingClientRect();
      const hostBox = host.getBoundingClientRect();

      if (
        (anchor.width === 0 && anchor.height === 0) ||
        bounds.bottom < viewBox.top + 4 ||
        bounds.top > viewBox.bottom - 4
      ) {
        button.style.visibility = 'hidden';
        return;
      }

      const size = button.getBoundingClientRect();
      const pad = 8;
      const gap = 8;
      const coarse = view.matchMedia?.('(pointer: coarse)').matches ?? false;
      const belowGap = coarse ? 14 : gap;

      const preferredLeft = anchor.right - size.width;
      const minLeft = viewBox.left + pad;
      const maxLeft = Math.max(minLeft, viewBox.right - size.width - pad);
      const left = Math.max(minLeft, Math.min(preferredLeft, maxLeft));

      const belowTop = Math.min(anchor.bottom, viewBox.bottom) + belowGap;
      const aboveTop = Math.max(bounds.top, viewBox.top) - size.height - gap;
      const fitsBelow = belowTop + size.height <= viewBox.bottom - pad;
      const top = fitsBelow
        ? belowTop
        : Math.max(viewBox.top + pad, Math.min(aboveTop, viewBox.bottom - size.height - pad));

      button.style.left = `${Math.round(left - hostBox.left)}px`;
      button.style.top = `${Math.round(top - hostBox.top)}px`;
      button.style.visibility = 'visible';
    };

    const schedule = () => {
      view.cancelAnimationFrame(frame);
      frame = view.requestAnimationFrame(place);
    };

    const observer = new (view as typeof window).ResizeObserver(schedule);
    observer.observe(host);
    observer.observe(scroller);
    scroller.addEventListener('scroll', schedule, { passive: true });
    place();
    return () => {
      view.cancelAnimationFrame(frame);
      observer.disconnect();
      scroller.removeEventListener('scroll', schedule);
    };
  }, [selection, host, scroller]);

  if (!selection) return null;
  return (
    <button
      ref={buttonRef}
      type="button"
      className="chat-annotate-pill"
      aria-label={t('Annotate')}
      onPointerDown={event => event.preventDefault()}
      onMouseDown={event => event.preventDefault()}
      onClick={() => onAnnotate(selection)}
    >
      <Icon name="notes" size={14}/>
      <span>{t('Annotate')}</span>
    </button>
  );
}
