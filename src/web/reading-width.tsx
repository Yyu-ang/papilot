import { useCallback, useEffect, useId, useRef, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { Icon } from './icons.tsx';
import { t } from './i18n.ts';
import {
  BALANCED_HTML_READING_WIDTH, HTML_READING_WIDTH_PRESETS, MAX_HTML_READING_WIDTH, MIN_HTML_READING_WIDTH,
  applyHtmlReadingWidth, htmlReadingColumnCss, htmlReadingWidthFromDrag, setHtmlReadingWidth, useHtmlReadingWidth,
  type HtmlReadingWidth,
} from './reading-width.ts';
import './reading-width.css';

function presetLabel(value: HtmlReadingWidth) {
  return value === 'full' ? t('Full width') : value === BALANCED_HTML_READING_WIDTH ? t('Balanced') : t('Narrow');
}

export function HtmlReadingWidthSettings() {
  const width = useHtmlReadingWidth();
  const id = useId();
  const valueText = width === 'full' ? t('Full width') : t('{width} rem', { width });
  return <div className="reading-width-settings settings-page">
    <section aria-labelledby={`${id}-title`}>
      <h3 className="settings-section-title" id={`${id}-title`}>{t('Content width')}</h3>
      <p className="settings-intro" id={`${id}-intro`}>{t('Used in HTML reading and HTML comparison. Drag either edge of the manuscript to adjust it; the PDF layout is unchanged.')}</p>
      <div className="settings-card">
        <div className="settings-row settings-choice">
          <div className="settings-text">
            <span className="settings-name" id={`${id}-presets`}>{t('Width presets')}</span>
          </div>
          <div className="reading-width-presets" role="group" aria-labelledby={`${id}-presets`}>
            {HTML_READING_WIDTH_PRESETS.map(preset => <button key={preset.value} type="button" className="reading-width-preset"
              aria-pressed={width === preset.value} onClick={() => setHtmlReadingWidth(preset.value)}>{presetLabel(preset.value)}</button>)}
          </div>
        </div>
        <div className="settings-row settings-note-options">
          <div className="settings-text">
            <label className="settings-name" htmlFor={`${id}-range`}>{t('Custom width')}</label>
          </div>
          <div className="reading-width-control">
            <output htmlFor={`${id}-range`}>{valueText}</output>
            <input id={`${id}-range`} className="reading-width-range" type="range"
              min={MIN_HTML_READING_WIDTH} max={MAX_HTML_READING_WIDTH + 1} step={1}
              value={width === 'full' ? MAX_HTML_READING_WIDTH + 1 : width}
              aria-valuetext={valueText} aria-describedby={`${id}-intro`}
              onChange={event => setHtmlReadingWidth(Number(event.target.value) > MAX_HTML_READING_WIDTH ? 'full' : Number(event.target.value))}/>
            <div className="reading-width-scale" aria-hidden="true"><span>{t('Narrower')}</span><span>{t('Wider')}</span></div>
          </div>
        </div>
      </div>
    </section>
  </div>;
}

// In the same-origin, sandboxed frame the reading width is one inline style.
// Preview writes go straight to that style once per animation frame; the
// shared preference is committed only when the drag ends or a key is pressed.
export function ReadingWidthHandles({ frame, width }: {
  frame: RefObject<HTMLIFrameElement | null>;
  width: HtmlReadingWidth;
}) {
  const container = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointer: number; side: -1 | 1; start: number; startWidth: number; available: number; fontSize: number; initial: HtmlReadingWidth; candidate: HtmlReadingWidth } | null>(null);
  const animation = useRef(0);
  const latest = useRef(width);
  latest.current = width;

  // Measure the rendered text column instead of assuming the scrollbar width:
  // the handles then sit exactly on the column edges in every browser.
  const syncEdges = useCallback(() => {
    const box = container.current, body = frame.current?.contentDocument?.body;
    if (!box || !body) return;
    const rect = body.getBoundingClientRect();
    if (!(rect.width > 0)) return;
    box.style.setProperty('--reading-left', `${rect.left}px`);
    box.style.setProperty('--reading-right', `${rect.right}px`);
  }, [frame]);

  const applyPreview = (value: HtmlReadingWidth) => {
    const doc = frame.current?.contentDocument;
    if (!doc?.body) return;
    applyHtmlReadingWidth(doc, value);
    syncEdges();
  };

  const finish = (pointerId: number) => {
    const current = drag.current;
    if (!current || current.pointer !== pointerId) return;
    cancelAnimationFrame(animation.current);
    animation.current = 0;
    drag.current = null;
    applyPreview(current.candidate);
    setHtmlReadingWidth(current.candidate);
  };
  const cancelDrag = (pointerId: number) => {
    const current = drag.current;
    if (!current || current.pointer !== pointerId) return;
    cancelAnimationFrame(animation.current);
    animation.current = 0;
    drag.current = null;
    applyPreview(current.initial);
  };

  useEffect(() => () => cancelAnimationFrame(animation.current), []);
  useEffect(() => {
    const iframe = frame.current, stage = container.current;
    if (!iframe) return;
    let bodyObserver: ResizeObserver | null = null;
    const observeBody = () => {
      bodyObserver?.disconnect();
      const body = iframe.contentDocument?.body;
      if (body && typeof ResizeObserver !== 'undefined') {
        bodyObserver = new ResizeObserver(syncEdges);
        bodyObserver.observe(body);
      }
      syncEdges();
      requestAnimationFrame(syncEdges);
    };
    const onLoad = () => observeBody();
    iframe.addEventListener('load', onLoad);
    window.addEventListener('resize', syncEdges);
    let stageObserver: ResizeObserver | null = null;
    if (stage && typeof ResizeObserver !== 'undefined') {
      stageObserver = new ResizeObserver(syncEdges);
      stageObserver.observe(stage);
    }
    observeBody();
    return () => {
      iframe.removeEventListener('load', onLoad);
      window.removeEventListener('resize', syncEdges);
      stageObserver?.disconnect();
      bodyObserver?.disconnect();
    };
  }, [frame, syncEdges]);
  useEffect(() => {
    const id = requestAnimationFrame(syncEdges);
    return () => cancelAnimationFrame(id);
  }, [width, syncEdges]);

  const move = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const current = drag.current;
    if (!current || current.pointer !== event.pointerId || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    current.candidate = htmlReadingWidthFromDrag(current.startWidth, current.available,
      (event.clientX - current.start) * current.side * 2, current.fontSize);
    if (!animation.current) animation.current = requestAnimationFrame(() => {
      animation.current = 0;
      if (drag.current) applyPreview(drag.current.candidate);
    });
  };
  const keyboard = (event: ReactKeyboardEvent<HTMLButtonElement>, side: -1 | 1) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const doc = frame.current?.contentDocument;
    if (!doc?.body) return;
    event.preventDefault();
    event.stopPropagation();
    const available = doc.documentElement.clientWidth;
    const fontSize = doc.defaultView ? parseFloat(doc.defaultView.getComputedStyle(doc.documentElement).fontSize) : 16;
    if (!available || !(fontSize > 0)) return;
    const current = latest.current;
    const currentPx = current === 'full' ? available : Math.min(current * fontSize, available);
    const candidate: HtmlReadingWidth = event.key === 'Home' ? MIN_HTML_READING_WIDTH
      : event.key === 'End' ? 'full'
      : htmlReadingWidthFromDrag(currentPx, available,
        side * (event.key === 'ArrowLeft' ? -1 : 1) * (event.shiftKey ? 8 : 2) * fontSize, fontSize);
    applyPreview(candidate);
    setHtmlReadingWidth(candidate);
  };
  const instruction = t('Drag or use the arrow keys. Hold Shift for larger steps; Home for narrowest, End for full width.');
  const handle = (side: -1 | 1) => <button type="button" className={`html-reading-width-handle ${side < 0 ? 'left' : 'right'}`}
    aria-label={`${side < 0 ? t('Left margin') : t('Right margin')}. ${instruction}`}
    aria-keyshortcuts="ArrowLeft ArrowRight Home End"
    title={instruction}
    onKeyDown={event => keyboard(event, side)}
    onPointerDown={event => {
      if (!event.isPrimary || event.button !== 0) return;
      const doc = frame.current?.contentDocument;
      const body = doc?.body;
      if (!doc || !body) return;
      const available = doc.documentElement.clientWidth;
      const fontSize = doc.defaultView ? parseFloat(doc.defaultView.getComputedStyle(doc.documentElement).fontSize) : 16;
      if (!available || !(fontSize > 0)) return;
      event.preventDefault();
      event.currentTarget.focus();
      event.currentTarget.setPointerCapture(event.pointerId);
      const column = Math.min(body.getBoundingClientRect().width, available);
      drag.current = { pointer: event.pointerId, side, start: event.clientX, startWidth: column, available, fontSize,
        initial: latest.current,
        candidate: column >= available - 1 ? latest.current : htmlReadingWidthFromDrag(column, available, 0, fontSize) };
    }}
    onPointerMove={move}
    onPointerUp={event => finish(event.pointerId)}
    onPointerCancel={event => cancelDrag(event.pointerId)}
    onLostPointerCapture={event => { if (drag.current?.pointer === event.pointerId) finish(event.pointerId); }}
  ><span aria-hidden="true"><Icon name="grip" size={14}/></span></button>;
  const valueText = width === 'full' ? t('Full width') : t('{width} rem', { width });
  return <div ref={container} className="html-reading-width-handles" style={{ '--reading-width': htmlReadingColumnCss(width) } as CSSProperties}>
    {handle(-1)}{handle(1)}
    <span className="sr-only" aria-live="polite" aria-atomic="true">{t('Content width')}: {valueText}</span>
  </div>;
}
