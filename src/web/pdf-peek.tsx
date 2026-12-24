import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist';
import { continuesCitation } from './pdf-citation.ts';
import { citationEnd, pdfPeekRegion, resolvePdfDestination } from './pdf-destination.ts';
import { t } from './i18n.ts';
import { Icon } from './icons.tsx';
import './pdf-peek.css';

type Target = {
  link: HTMLAnchorElement;
  fragments: HTMLAnchorElement[];
  document: PDFDocumentProxy;
  sourcePage: HTMLElement;
  href: string;
  annotationId: string | undefined;
  close: () => void;
};
type Size = { width: number; height: number; ratio: number };
const internalLink = (target: EventTarget | null) => target instanceof Element
  ? target.closest<HTMLAnchorElement>('.linkAnnotation[data-internal-link] a[href*="#"]') : null;
const redrawingLink = (link: HTMLAnchorElement) => Boolean(link.closest('.annotationLayer[hidden]'));

// Read the page geometry once for the entire walk, before applying highlights.
function citationText(link: HTMLAnchorElement) {
  const layer = link.closest('.page')?.querySelector('.textLayer');
  const spans = [];
  const range = document.createRange();
  for (const span of layer?.querySelectorAll('span') ?? []) {
    const node = span.firstChild;
    if (span.firstElementChild || !(node instanceof Text) || !node.data.trim()) continue;
    spans.push({ text: node.data, rect: span.getBoundingClientRect(), bounds(start: number, end: number) {
      range.setStart(node, start);
      range.setEnd(node, end);
      return range.getBoundingClientRect();
    } });
  }
  return { spans, width: layer?.getBoundingClientRect().width ?? 0 };
}

// A single citation may have a separate PDF annotation for each line and
// for the year. Walk only consecutive fragments, not every use of the key.
function citationFragments(link: HTMLAnchorElement) {
  const links = [link];
  if (!link.hash.startsWith('#cite.')) return links;
  let text: ReturnType<typeof citationText> | undefined;
  const gaps: [HTMLAnchorElement, number][] = [];
  for (const forward of [false, true]) {
    let section = link.closest('.linkAnnotation');
    let rect = link.getBoundingClientRect();
    while (section) {
      section = forward ? section.nextElementSibling : section.previousElementSibling;
      const other = internalLink(section?.querySelector('a') ?? null);
      if (!other || other.href !== link.href) break;
      const next = other.getBoundingClientRect();
      const [a, b] = forward ? [rect, next] : [next, rect];
      if (!continuesCitation(a, b, text ??= citationText(link))) break;
      const gap = b.left - a.right;
      if (gap > 0) gaps.push([forward ? other : links[0], 100 * gap / b.width]);
      if (forward) links.push(other); else links.unshift(other);
      rect = next;
    }
  }
  for (const [part, gap] of gaps) part.style.setProperty('--citation-gap', String(gap) + '%');
  return links;
}

// PDF.js owns the links. Delegate gestures so lazily rendered/replaced
// annotation layers need no per-link handlers and ordinary clicks keep working.
export function PdfPeek({ container, document: pdf, disabled }: {
  container: RefObject<HTMLDivElement | null>; document: PDFDocumentProxy; disabled: boolean;
}) {
  const id = useId(), panel = useRef<HTMLDivElement>(null);
  const focusToRestore = useRef<HTMLAnchorElement | null>(null);
  const [target, setTarget] = useState<Target | null>(null);
  const [size, setSize] = useState<Size | null>(null);
  const native = typeof HTMLElement.prototype.showPopover === 'function';
  useEffect(() => {
    setTarget(null);
    const box = container.current;
    if (!box || disabled) return;
    const popup = panel.current!;
    let active: HTMLAnchorElement | null = null, timer: ReturnType<typeof setTimeout> | undefined;
    let fragments: HTMLAnchorElement[] = [];
    let leaving: ReturnType<typeof setTimeout> | undefined, opened = false, displaced = false;
    let pointer: { x: number; y: number } | undefined;
    const recordPointer = (event: PointerEvent) => { pointer = { x: event.clientX, y: event.clientY }; };
    const stationary = (event: PointerEvent) => event.isTrusted && event.clientX === pointer?.x && event.clientY === pointer.y;
    const clearFragments = () => {
      for (const part of fragments) {
        part.classList.remove('pdf-citation-hover');
        part.style.removeProperty('--citation-gap');
      }
      fragments = [];
    };
    const close = () => {
      clearFragments();
      clearTimeout(timer); clearTimeout(leaving); active = null; opened = false; displaced = false; focusToRestore.current = null;
      setTarget(null);
    };
    const open = (link: HTMLAnchorElement, immediate = false) => {
      clearTimeout(leaving);
      if (link === active && opened) return;
      close(); active = link;
      fragments = citationFragments(link);
      if (fragments.length > 1) for (const part of fragments) part.classList.add('pdf-citation-hover');
      const show = () => {
        const sourcePage = link.closest<HTMLElement>('.page');
        if (active === link && sourcePage && box.contains(link)) {
          opened = true;
          setTarget({ link, fragments, document: pdf, sourcePage, href: link.href, annotationId: link.dataset.elementId, close });
        }
      };
      if (immediate) show(); else timer = setTimeout(show, 400);
    };
    const over = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse' || event.buttons) return;
      const link = internalLink(event.target);
      if (link && !(displaced && stationary(event) && link !== active)) {
        recordPointer(event);
        displaced = false;
        if (opened && fragments.includes(link)) { clearTimeout(leaving); return; }
        open(link);
      }
    };
    const within = (node: EventTarget | null) => node instanceof Node && (fragments.some(part => part.contains(node)) || panel.current?.contains(node));
    const depart = () => {
      clearTimeout(timer); clearTimeout(leaving);
      if (popup.querySelector(':focus-visible')) return;
      // A small bridge lets the pointer enter the preview without flicker.
      leaving = setTimeout(close, opened ? 280 : 100);
    };
    const out = (event: PointerEvent) => {
      if (!active || !within(event.target) || within(event.relatedTarget)) return;
      // Scrolling and a PDF.js redraw can move the link from under a still
      // pointer. Wait for a mouse move before treating this as a departure.
      if (opened && event.pointerType === 'mouse' && (redrawingLink(active) || (event.relatedTarget && stationary(event)))) {
        displaced = true;
        return;
      }
      depart();
    };
    const focus = (event: FocusEvent) => {
      const link = internalLink(event.target);
      if (link?.matches(':focus-visible')) open(link);
    };
    const blur = (event: FocusEvent) => {
      // WebKit blurs the PDF on mouse-down without focusing the pressed
      // button. Keep the panel mounted until it receives the click.
      if (event.relatedTarget === null && popup.matches(':active')) return;
      // PDF.js can briefly hide the same link during a zoom or fit update.
      if (event.relatedTarget === null && active === event.target && active && opened && redrawingLink(active)) {
        focusToRestore.current = active;
        return;
      }
      if (!within(event.relatedTarget)) close();
    };
    const click = (event: MouseEvent) => {
      const link = internalLink(event.target);
      if (link && event.button === 0 && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        event.preventDefault(); event.stopPropagation(); open(link, true);
      } else close();
    };
    const key = (event: KeyboardEvent) => {
      if (!active) return;
      const inside = popup.contains(document.activeElement);
      if (event.key === 'Escape') {
        event.preventDefault(); event.stopPropagation();
        if (inside) active.focus({ preventScroll: true });
        close();
      } else if (event.key === 'Tab' && opened) {
        // WebKit can skip native buttons. Insert the controls in order
        // immediately after the source link in both popover modes.
        if (!inside && (document.activeElement !== active || event.shiftKey)) return;
        const controls = [...popup.querySelectorAll<HTMLElement>('button,[tabindex="0"]')];
        const index = controls.findIndex(control => control === document.activeElement);
        const next = controls[index + (event.shiftKey ? -1 : 1)];
        if (next || event.shiftKey) {
          event.preventDefault();
          (next ?? active).focus({ preventScroll: true });
        } else if (inside) {
          // Remove the panel from tab order before the default Tab from
          // the link can re-enter it at the end of the PDF.
          active.focus({ preventScroll: true });
          flushSync(close);
        }
      }
    };
    const abort = new AbortController(), signal = abort.signal;
    box.addEventListener('pointerover', over, { signal });
    box.addEventListener('pointerout', out, { signal });
    box.addEventListener('focusin', focus, { signal });
    box.addEventListener('focusout', blur, { signal });
    box.addEventListener('click', click, { capture: true, signal });
    popup.addEventListener('pointerenter', event => {
      if (event.pointerType === 'mouse') recordPointer(event);
      displaced = false;
      clearTimeout(leaving);
    }, { signal });
    popup.addEventListener('pointerleave', out, { signal });
    document.addEventListener('keydown', key, { capture: true, signal });
    document.addEventListener('focusin', event => { if (opened && !within(event.target)) close(); }, { capture: true, signal });
    document.addEventListener('pointerdown', event => { if (!within(event.target)) close(); }, { capture: true, signal });
    document.addEventListener('pointermove', event => {
      if (!active || event.pointerType !== 'mouse') return;
      if (displaced && !stationary(event)) {
        displaced = false;
        if (!within(event.target)) depart();
      }
      recordPointer(event);
    }, { passive: true, signal });
    window.addEventListener('blur', close, { signal });
    return () => { abort.abort(); clearTimeout(timer); clearTimeout(leaving); clearFragments(); };
  }, [container, pdf, disabled]);

  const shown = !disabled && target?.document === pdf ? target : null;
  useLayoutEffect(() => {
    const element = panel.current!, box = container.current;
    if (!shown || !box) return;
    const { link, sourcePage, href, annotationId, close } = shown;
    const viewport = window.visualViewport;
    let frame = 0, measuredSize: Size | undefined, viewportHeight = 0;
    let movement: IntersectionObserver | undefined, observedBounds = '';
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(place);
    };
    const place = () => {
      frame = 0;
      if (!box.contains(link) || link.closest('.page') !== sourcePage || internalLink(link) !== link
        || link.href !== href || link.dataset.elementId !== annotationId) {
        close();
        return false;
      }

      const margin = 8;
      const left = viewport?.offsetLeft ?? 0, top = viewport?.offsetTop ?? 0;
      const right = left + (viewport?.width ?? window.innerWidth), bottom = top + (viewport?.height ?? window.innerHeight);
      const rect = link.getBoundingClientRect(), view = box.getBoundingClientRect(), page = sourcePage.getBoundingClientRect();
      const viewLeft = Math.max(left, view.left + box.clientLeft, page.left);
      const viewTop = Math.max(top, view.top + box.clientTop, page.top);
      const viewRight = Math.min(right, view.left + box.clientLeft + box.clientWidth, page.right);
      const viewBottom = Math.min(bottom, view.top + box.clientTop + box.clientHeight, page.bottom);
      if (redrawingLink(link) && viewLeft < viewRight && viewTop < viewBottom) {
        element.style.visibility = 'hidden';
        return true;
      }
      const anchorLeft = Math.max(viewLeft, rect.left), anchorRight = Math.min(viewRight, rect.right);
      const anchorTop = Math.max(viewTop, rect.top), anchorBottom = Math.min(viewBottom, rect.bottom);
      // Place the card beside the whole citation, but keep tracking the
      // particular link that opened it for visibility and keyboard focus.
      let groupLeft = anchorLeft, groupTop = anchorTop, groupBottom = anchorBottom;
      for (const part of shown.fragments) {
        if (part === link) continue;
        const bounds = part.getBoundingClientRect();
        if (bounds.right <= viewLeft || bounds.left >= viewRight || bounds.bottom <= viewTop || bounds.top >= viewBottom) continue;
        groupLeft = Math.max(viewLeft, Math.min(groupLeft, bounds.left));
        groupTop = Math.max(viewTop, Math.min(groupTop, bounds.top));
        groupBottom = Math.min(viewBottom, Math.max(groupBottom, bounds.bottom));
      }
      const above = groupTop - top - 2 * margin, below = bottom - groupBottom - 2 * margin;
      const width = Math.floor(Math.min(560, right - left - 2 * margin));
      // Retain the current crop if it still fits on either side. Resize when
      // it runs out of room or the visual viewport itself changes size.
      const preferredHeight = measuredSize?.width === width && viewportHeight === bottom - top ? measuredSize.height : 360;
      const height = Math.floor(Math.min(preferredHeight, Math.max(above, below)));
      viewportHeight = bottom - top;
      if (anchorLeft >= anchorRight || anchorTop >= anchorBottom || getComputedStyle(link).visibility !== 'visible'
        || height < 48 || width <= 2) {
        close();
        return false;
      }

      const x = Math.max(left + margin, Math.min(groupLeft, right - width - margin));
      const y = below >= height ? groupBottom + margin : groupTop - margin;
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      if (measuredSize?.width !== width || measuredSize.height !== height || measuredSize.ratio !== ratio) {
        measuredSize = { width, height, ratio };
        element.style.width = `${width}px`;
        setSize(measuredSize);
      }
      // Keep the controls at the edge nearest the link in both states.
      element.toggleAttribute('data-above', below < height);
      element.style.maxHeight = `${Math.floor(Math.min(520, below >= height ? below : above))}px`;
      element.style.left = `${x}px`;
      element.style.top = `${y}px`;
      element.style.transform = below >= height ? '' : 'translateY(-100%)';
      element.style.visibility = '';
      if (focusToRestore.current === link) {
        focusToRestore.current = null;
        if (document.activeElement === document.body) link.focus({ preventScroll: true });
      }

      // An intersection with a tight root notices position changes even when
      // neither the link nor any observed box has changed size.
      const root = document.documentElement;
      const bounds = [
        -Math.floor(anchorTop), Math.ceil(anchorRight) - root.clientWidth,
        Math.ceil(anchorBottom) - root.clientHeight, -Math.floor(anchorLeft),
      ].map(value => `${value}px`).join(' ');
      if (observedBounds !== bounds) {
        observedBounds = bounds;
        movement?.disconnect();
        const threshold = (anchorRight - anchorLeft) * (anchorBottom - anchorTop) / (rect.width * rect.height);
        movement = new IntersectionObserver(schedule, { rootMargin: bounds, threshold: Math.min(threshold, 1) });
        movement.observe(link);
      }
      return true;
    };
    if (!place()) return;
    if (native) element.showPopover();
    const previous = link.getAttribute('aria-describedby');
    link.setAttribute('aria-describedby', [previous, id].filter(Boolean).join(' '));

    const abort = new AbortController(), signal = abort.signal;
    document.addEventListener('scroll', schedule, { capture: true, passive: true, signal });
    window.addEventListener('resize', schedule, { signal });
    viewport?.addEventListener('resize', schedule, { signal });
    viewport?.addEventListener('scroll', schedule, { signal });
    const resize = new ResizeObserver(schedule);
    resize.observe(box);
    resize.observe(sourcePage);
    resize.observe(link);
    const mutations = new MutationObserver(schedule);
    mutations.observe(box, {
      childList: true, subtree: true, attributes: true,
      attributeFilter: ['class', 'style', 'hidden', 'href', 'data-internal-link', 'data-element-id'],
    });
    return () => {
      abort.abort();
      cancelAnimationFrame(frame);
      resize.disconnect();
      movement?.disconnect();
      mutations.disconnect();
      if (previous === null) link.removeAttribute('aria-describedby'); else link.setAttribute('aria-describedby', previous);
      if (native && element.matches(':popover-open')) element.hidePopover();
    };
  }, [shown, container, native, id]);

  return <div ref={panel} className="pdf-peek" popover={native ? 'manual' : undefined} hidden={!shown} role="group" aria-label={t('Preview')}>
    {shown && size && <PeekContent key={shown.href + ':' + shown.annotationId} target={shown} size={size} id={id}/>}
  </div>;
}

type Preview = {
  pageNumber: number;
  page: PDFPageProxy;
  destination: unknown[];
  end?: number | null;
  content: Awaited<ReturnType<PDFPageProxy['getTextContent']>> | null;
};

function PeekContent({ target, size, id }: { target: Target; size: Size; id: string }) {
  const [expanded, setExpanded] = useState(false);
  const [result, setResult] = useState<{ target: Target; preview: Preview | null }>();
  const label = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const source = await target.document.getPage(Number(target.sourcePage.dataset.pageNumber));
      const annotations = await source.getAnnotations({ intent: 'display' });
      const destination = annotations.find(annotation => annotation.id === target.annotationId)?.dest;
      if (!destination) throw new Error('Missing PDF destination');
      const resolved = await resolvePdfDestination(target.document, destination);
      if (!resolved) throw new Error('Invalid PDF destination');
      const page = await target.document.getPage(resolved.pageNumber);
      const [content, end] = await Promise.all([
        page.getTextContent().catch(() => null),
        citationEnd(target.document, page, destination, resolved.explicit).catch(() => undefined),
      ]);
      if (!cancelled) setResult({ target, preview: { pageNumber: resolved.pageNumber, page, destination: resolved.explicit, content, end } });
    })().catch(() => { if (!cancelled) setResult({ target, preview: null }); });
    return () => { cancelled = true; };
  }, [target]);
  const preview = result?.target === target ? result.preview : undefined;
  return <>
    <div ref={label} className="pdf-peek-header">
      {preview ? <>
        <button type="button" className="pdf-peek-toggle" aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(value => !value)}>
          <span className="pdf-peek-label">{t('Page {page}', { page: preview.pageNumber })}</span>
          <span className="pdf-peek-action">{t('Context')}<Icon name="chevronDown" size={14}/></span>
        </button>
        <button type="button" className="pdf-peek-close" aria-label={t('Close')} onClick={event => {
          if (event.detail === 0) target.link.focus({ preventScroll: true });
          target.close();
        }}><Icon name="close" size={15}/></button>
      </> : <span className="pdf-peek-label">{t('Preview')}</span>}
    </div>
    <div id={id} className="pdf-peek-content" tabIndex={expanded ? 0 : undefined}>
      {preview
        ? <PeekExcerpt preview={preview} size={size} label={label} expanded={expanded}/>
        : <div className="pdf-peek-message">{preview === null ? t('Preview unavailable') : t('Loading…')}</div>}
    </div>
  </>;
}

function PeekExcerpt({ preview, size, label, expanded }: {
  preview: Preview; size: Size; label: RefObject<HTMLDivElement | null>; expanded: boolean;
}) {
  const excerpt = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  useEffect(() => {
    let cancelled = false, render: RenderTask | undefined, resize: Animation | undefined;
    void (async () => {
      const holder = excerpt.current!, element = holder.parentElement!;
      const { page, destination, content } = preview;
      // Keep the last crop visible during a resize. A fresh canvas also
      // isolates the replacement from a cancelled PDF.js render.
      const output = document.createElement('canvas');
      const region = pdfPeekRegion(page, destination, label.current!.clientWidth, size.height - 2 - label.current!.offsetHeight, content, preview.end);
      // In context mode the crop defines the initial scroll position on the
      // destination page. Bound the canvas allocation for oversized PDFs.
      const { viewport } = region;
      const { width, height, left, top } = expanded ? { width: viewport.width, height: viewport.height, left: 0, top: 0 } : region;
      const ratio = Math.min(size.ratio, 16384 / Math.max(width, height), Math.sqrt(2 ** 24 / (width * height)));
      output.width = Math.ceil(width * ratio); output.height = Math.ceil(height * ratio);
      output.style.width = `${width}px`; output.style.height = `${height}px`;
      render = page.render({ canvas: output, viewport, transform: [ratio, 0, 0, ratio, -left * ratio, -top * ratio] });
      await render.promise;
      if (cancelled) return;
      // Supply the excerpt to assistive technology without a live announcement
      // each time the pointer crosses a link.
      const text = content?.items.flatMap(item => {
        if (!('str' in item)) return [];
        const [x, y] = viewport.convertToViewportPoint(item.transform[4], item.transform[5]);
        return x + item.width * viewport.scale >= left && x <= left + width && y >= top && y <= top + height ? [item.str] : [];
      }).join(' ');
      output.setAttribute('role', 'img');
      output.setAttribute('aria-label', text || t('Preview'));
      const previous = holder.querySelector('canvas');
      const wasExpanded = previous?.hasAttribute('data-context');
      output.toggleAttribute('data-context', expanded);
      const previousHeight = element.clientHeight;
      const motion = previous && wasExpanded !== expanded && matchMedia('(prefers-reduced-motion: no-preference)').matches;
      const timing = { duration: 160, easing: 'ease-out' };
      const resizeTo = (next: number) => element.animate([{ height: `${previousHeight}px` }, { height: `${next}px` }], timing);
      // Keep the full page in place during collapse so the shrinking area
      // never shows a blank strip below the compact excerpt.
      if (motion && !expanded) {
        resize = resizeTo(height);
        await resize.finished;
        if (cancelled) return;
      }
      const scale = wasExpanded && previous ? height / previous.offsetHeight : 1;
      const scrollLeft = element.scrollLeft, scrollTop = element.scrollTop;
      holder.replaceChildren(output);
      element.style.height = `${height}px`;
      const nextHeight = element.clientHeight;
      if (expanded && wasExpanded) {
        element.scrollTo(scrollLeft * scale, scrollTop * scale);
      } else if (expanded) {
        // Keep the type size and horizontal crop while revealing nearby lines.
        element.scrollTo(region.left, region.top - (nextHeight - region.height) * 0.4);
        if (motion) {
          resize = resizeTo(nextHeight);
          output.animate([{ transform: `translateY(${element.scrollTop - region.top}px)` }, { transform: 'none' }], timing);
        }
      }
      setStatus('ready');
    })().catch(() => {
      if (!cancelled && !excerpt.current?.firstChild) setStatus('error');
    });
    return () => { cancelled = true; render?.cancel(); resize?.cancel(); };
  }, [preview, size, label, expanded]);
  return <>
    <div ref={excerpt}/>
    {status !== 'ready' && <div className="pdf-peek-message">{status === 'error' ? t('Preview unavailable') : t('Loading…')}</div>}
  </>;
}
