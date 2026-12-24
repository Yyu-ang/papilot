import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { Icon } from './icons.tsx';
import { t, useLanguage } from './i18n.ts';
import { viewOf } from './owner-window.ts';

export interface LightboxImage {
  src: string;
  name: string;
  mimeType?: string;
  downloadUrl?: string;
}

export interface LightboxPreview {
  images: readonly LightboxImage[];
  index: number;
  /** Object URLs created solely for this preview; revoked automatically on close/replace. */
  ownsUrls?: readonly string[];
  /** Document of the trigger element (main window or pop-out window). */
  ownerDocument?: Document;
  /** Task scope that opened this preview; isolates secondary tabs and clears on task switch. */
  taskId?: string;
}

const LightboxScopeContext = createContext<string | undefined>(undefined);

export function ImageLightboxScopeProvider({ taskId, children }: { taskId: string; children: ReactNode }) {
  return <LightboxScopeContext.Provider value={taskId}>{children}</LightboxScopeContext.Provider>;
}

export function useLightboxScope(): string | undefined {
  return useContext(LightboxScopeContext);
}

const MIN_ZOOM = 1;
const MAX_ZOOM = 6;
const ZOOM_STEP = 1.5;

let activePreview: LightboxPreview | null = null;
const listeners = new Set<() => void>();

function revokeOwnedUrls(preview: LightboxPreview | null) {
  if (!preview?.ownsUrls?.length) return;
  for (const url of preview.ownsUrls) {
    try { URL.revokeObjectURL(url); } catch { /* ignore */ }
  }
}

export function openImageLightbox(preview: LightboxPreview): void {
  if (!preview.images.length) return;
  const previous = activePreview;
  const clampedIndex = Math.max(0, Math.min(preview.index, preview.images.length - 1));
  activePreview = { ...preview, index: clampedIndex };
  if (previous && previous !== activePreview) revokeOwnedUrls(previous);
  listeners.forEach(listener => listener());
}

export function closeImageLightbox(): void {
  if (!activePreview) return;
  const previous = activePreview;
  activePreview = null;
  revokeOwnedUrls(previous);
  listeners.forEach(listener => listener());
}

function subscribeLightbox(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function getLightboxSnapshot(): LightboxPreview | null {
  return activePreview;
}

function isOutsideRect(e: PointerEvent, rect: DOMRect): boolean {
  return e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom;
}

function isPointOnScrollbar(viewport: HTMLElement, clientX: number, clientY: number): boolean {
  const bounds = viewport.getBoundingClientRect();
  return clientX - bounds.left >= viewport.clientWidth || clientY - bounds.top >= viewport.clientHeight;
}

function ImageLightboxDialog({ preview, onClose }: { preview: LightboxPreview; onClose: () => void }) {
  useLanguage();
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const [index, setIndex] = useState(preview.index);
  const [zoom, setZoom] = useState(1);
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null);
  const [viewportSize, setViewportSize] = useState<{ width: number; height: number } | null>(null);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);

  const dragRef = useRef<{ pointerId: number; x: number; y: number; left: number; top: number } | null>(null);
  const suppressClickRef = useRef(false);
  const emptyPressRef = useRef(false);

  const total = preview.images.length;
  const safeIndex = total > 0 ? ((index % total) + total) % total : 0;
  const item = preview.images[safeIndex];

  useEffect(() => {
    setIndex(preview.index);
  }, [preview]);

  // Reset zoom/scroll and read cached dimensions synchronously when switching items (including duplicate URLs).
  useLayoutEffect(() => {
    setZoom(1);
    setFailedSrc(null);
    if (viewportRef.current) {
      viewportRef.current.scrollLeft = 0;
      viewportRef.current.scrollTop = 0;
    }
    const img = imgRef.current;
    if (img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      setNaturalSize({ width: img.naturalWidth, height: img.naturalHeight });
    } else {
      setNaturalSize(null);
    }
  }, [safeIndex, item?.src, preview]);

  // Open via native showModal() for top-layer rendering, inert background, Esc handling, and focus restoration.
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) {
      dialog.showModal();
    }
    closeButtonRef.current?.focus({ preventScroll: true });
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);

  // Recompute fitted image dimensions whenever the owning window (main or pop-out) resizes.
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const view = viewOf(dialog);
    const updateSize = () => {
      setViewportSize({ width: view.innerWidth, height: view.innerHeight });
    };
    updateSize();
    view.addEventListener('resize', updateSize);
    return () => view.removeEventListener('resize', updateSize);
  }, []);

  // Light-dismiss fallback when <dialog closedby="any"> is unsupported (e.g., Safari).
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const view = viewOf(dialog) as Window & typeof globalThis;
    const hasNativeClosedBy = 'closedBy' in view.HTMLDialogElement.prototype;
    if (hasNativeClosedBy) return;

    let pressedOutside = false;
    const onPointerDown = (event: PointerEvent) => {
      const target = frameRef.current ?? dialog;
      pressedOutside = isOutsideRect(event, target.getBoundingClientRect());
    };
    const onPointerUp = (event: PointerEvent) => {
      const target = frameRef.current ?? dialog;
      if (pressedOutside && isOutsideRect(event, target.getBoundingClientRect())) {
        dialog.close();
      }
      pressedOutside = false;
    };
    dialog.addEventListener('pointerdown', onPointerDown);
    dialog.addEventListener('pointerup', onPointerUp);
    return () => {
      dialog.removeEventListener('pointerdown', onPointerDown);
      dialog.removeEventListener('pointerup', onPointerUp);
    };
  }, []);

  const changeZoom = useCallback((nextZoom: number, anchor?: { x: number; y: number }) => {
    const viewport = viewportRef.current;
    const clamped = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(nextZoom * 100) / 100));
    if (!viewport) {
      setZoom(clamped);
      return;
    }
    const bounds = viewport.getBoundingClientRect();
    const x = anchor ? anchor.x - bounds.left : viewport.clientWidth / 2;
    const y = anchor ? anchor.y - bounds.top : viewport.clientHeight / 2;
    const prevZoom = zoom;
    if (prevZoom === clamped) return;
    const anchorX = (viewport.scrollLeft + x) / prevZoom;
    const anchorY = (viewport.scrollTop + y) / prevZoom;
    const clientX = bounds.left + x;
    const clientY = bounds.top + y;
    flushSync(() => setZoom(clamped));
    if (clamped <= 1) {
      viewport.scrollLeft = 0;
      viewport.scrollTop = 0;
    } else {
      const resized = viewport.getBoundingClientRect();
      viewport.scrollLeft = Math.max(0, anchorX * clamped - (clientX - resized.left));
      viewport.scrollTop = Math.max(0, anchorY * clamped - (clientY - resized.top));
    }
  }, [zoom]);

  // Ctrl+wheel / trackpad pinch zoom inside viewport without triggering browser page zoom.
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey || event.deltaY === 0) return;
      event.preventDefault();
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientHeight : 1);
      changeZoom(zoom * Math.exp(-delta * 0.01), { x: event.clientX, y: event.clientY });
    };
    viewport.addEventListener('wheel', onWheel, { passive: false });
    return () => viewport.removeEventListener('wheel', onWheel);
  }, [zoom, changeZoom]);

  const navigate = useCallback((direction: -1 | 1) => {
    if (total <= 1) return;
    setIndex(current => (current + direction + total) % total);
  }, [total]);

  const requestClose = useCallback(() => {
    const dialog = dialogRef.current;
    if (dialog?.open) dialog.close();
    else onClose();
  }, [onClose]);

  const isEmptyDismissTarget = (target: EventTarget | null): boolean =>
    target === dialogRef.current || target === frameRef.current || target === stageRef.current;

  const handleDialogKeyDown = (event: React.KeyboardEvent<HTMLDialogElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const viewport = viewportRef.current;
    const canPanX = Boolean(viewport && zoom > 1 && viewport.scrollWidth > viewport.offsetWidth + 1);
    const canPanY = Boolean(viewport && zoom > 1 && viewport.scrollHeight > viewport.offsetHeight + 1);

    if (event.key === 'ArrowLeft') {
      if (canPanX && viewport) {
        event.preventDefault();
        viewport.scrollLeft -= 48;
        return;
      }
      if (total > 1) {
        event.preventDefault();
        navigate(-1);
      }
      return;
    }
    if (event.key === 'ArrowRight') {
      if (canPanX && viewport) {
        event.preventDefault();
        viewport.scrollLeft += 48;
        return;
      }
      if (total > 1) {
        event.preventDefault();
        navigate(1);
      }
      return;
    }
    if (event.key === 'ArrowUp' && canPanY && viewport) {
      event.preventDefault();
      viewport.scrollTop -= 48;
      return;
    }
    if (event.key === 'ArrowDown' && canPanY && viewport) {
      event.preventDefault();
      viewport.scrollTop += 48;
      return;
    }
    if (event.key === '+' || event.key === '=') {
      event.preventDefault();
      changeZoom(zoom * ZOOM_STEP);
      return;
    }
    if (event.key === '-') {
      event.preventDefault();
      changeZoom(zoom / ZOOM_STEP);
      return;
    }
    if (event.key === '0') {
      event.preventDefault();
      changeZoom(1);
    }
  };

  if (!item) return null;

  const isSvg = item.mimeType === 'image/svg+xml' || item.name.toLowerCase().endsWith('.svg');
  const failed = failedSrc === item.src;
  const zoomPercent = Math.round(zoom * 100);
  const downloadHref = item.downloadUrl || item.src;

  // Compute fitted pixel dimensions when naturalSize is known so zoom scales predictably.
  let imgStyle: React.CSSProperties | undefined;
  if (naturalSize && naturalSize.width > 0 && naturalSize.height > 0) {
    const view = viewOf(dialogRef.current);
    const vw = viewportSize?.width ?? view.innerWidth;
    const vh = viewportSize?.height ?? view.innerHeight;
    const maxW = Math.max(240, vw * 0.88 - (total > 1 ? 96 : 0));
    const maxH = Math.max(200, vh * 0.78);
    const fit = Math.min(isSvg ? 4 : 1, maxW / naturalSize.width, maxH / naturalSize.height);
    const fittedW = Math.round(naturalSize.width * fit * zoom);
    const fittedH = Math.round(naturalSize.height * fit * zoom);
    imgStyle = { width: `${fittedW}px`, height: `${fittedH}px` };
  }

  return (
    <dialog
      ref={dialogRef}
      className="image-lightbox-dialog"
      // Native light-dismiss where supported; fallback pointer handler handles Safari.
      {...({ closedby: 'any' } as Record<string, string>)}
      aria-labelledby={titleId}
      onKeyDown={handleDialogKeyDown}
      onClose={event => {
        event.currentTarget.returnValue = '';
        onClose();
      }}
      onPointerDown={event => {
        emptyPressRef.current = isEmptyDismissTarget(event.target);
      }}
      onPointerUp={event => {
        if (!isEmptyDismissTarget(event.target)) emptyPressRef.current = false;
      }}
      onClick={event => {
        if (emptyPressRef.current && isEmptyDismissTarget(event.target)) requestClose();
        emptyPressRef.current = false;
      }}
    >
      <div ref={frameRef} className="image-lightbox-frame">
        <div className="image-lightbox-header">
          <h2 id={titleId} className="image-lightbox-title" aria-live="polite" aria-atomic="true">
            <span className="image-lightbox-name">{item.name}</span>
            {total > 1 && <span className="image-lightbox-counter">({safeIndex + 1}/{total})</span>}
          </h2>
          <div className="image-lightbox-controls" role="toolbar" aria-label={t('Image preview controls')}>
            <button
              type="button"
              className="image-lightbox-btn"
              aria-label={t('Zoom out')}
              title={t('Zoom out')}
              disabled={failed || zoom <= MIN_ZOOM}
              onClick={() => changeZoom(zoom / ZOOM_STEP)}
            >
              <Icon name="zoomOut" size={16}/>
            </button>
            <button
              type="button"
              className="image-lightbox-btn image-lightbox-zoom-label"
              aria-label={t('Reset zoom')}
              title={t('Reset zoom')}
              disabled={failed || zoom === 1}
              onClick={() => changeZoom(1)}
            >
              {zoomPercent}%
            </button>
            <button
              type="button"
              className="image-lightbox-btn"
              aria-label={t('Zoom in')}
              title={t('Zoom in')}
              disabled={failed || zoom >= MAX_ZOOM}
              onClick={() => changeZoom(zoom * ZOOM_STEP)}
            >
              <Icon name="zoomIn" size={16}/>
            </button>
            <a
              className="image-lightbox-btn"
              href={downloadHref}
              download={item.name}
              aria-label={t('Download {name}', { name: item.name })}
              title={t('Download {name}', { name: item.name })}
            >
              <Icon name="download" size={16}/>
            </a>
            <button
              ref={closeButtonRef}
              type="button"
              className="image-lightbox-btn"
              aria-label={t('Close image preview')}
              title={t('Close image preview')}
              onClick={requestClose}
            >
              <Icon name="close" size={16}/>
            </button>
          </div>
        </div>

        <div ref={stageRef} className="image-lightbox-stage">
          {total > 1 && (
            <button
              type="button"
              className="image-lightbox-nav image-lightbox-prev"
              aria-label={t('Previous image')}
              title={t('Previous image')}
              onClick={() => navigate(-1)}
            >
              <Icon name="chevronLeft" size={20}/>
            </button>
          )}

          {failed ? (
            <div className="image-lightbox-error" role="alert">
              <Icon name="alert" size={20}/>
              <p>{t('This image could not be loaded.')}</p>
            </div>
          ) : (
            <div
              ref={viewportRef}
              className="image-lightbox-viewport"
              data-zoomed={zoom > 1 ? 'true' : 'false'}
              data-dragging={dragging ? 'true' : 'false'}
              role="region"
              aria-label={t('{name}, zoomable image', { name: item.name })}
              tabIndex={0}
              onKeyDown={event => {
                if (event.ctrlKey || event.metaKey || event.altKey) return;
                if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
                  event.preventDefault();
                  event.stopPropagation();
                  changeZoom(zoom > 1 ? 1 : 2);
                }
              }}
              onClick={event => {
                if (suppressClickRef.current) {
                  suppressClickRef.current = false;
                  return;
                }
                if (event.detail > 1) return;
                if (event.detail > 0 && isPointOnScrollbar(event.currentTarget, event.clientX, event.clientY)) return;
                changeZoom(zoom > 1 ? 1 : 2, { x: event.clientX, y: event.clientY });
              }}
              onPointerDown={event => {
                if (event.pointerType !== 'mouse' || event.button !== 0 || zoom <= 1) return;
                const viewport = event.currentTarget;
                if (isPointOnScrollbar(viewport, event.clientX, event.clientY)) return;
                suppressClickRef.current = false;
                dragRef.current = {
                  pointerId: event.pointerId,
                  x: event.clientX,
                  y: event.clientY,
                  left: viewport.scrollLeft,
                  top: viewport.scrollTop,
                };
                viewport.setPointerCapture(event.pointerId);
                setDragging(true);
              }}
              onPointerMove={event => {
                const drag = dragRef.current;
                if (!drag || drag.pointerId !== event.pointerId) return;
                if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > 4) {
                  suppressClickRef.current = true;
                }
                event.currentTarget.scrollLeft = drag.left - (event.clientX - drag.x);
                event.currentTarget.scrollTop = drag.top - (event.clientY - drag.y);
              }}
              onPointerUp={event => {
                if (dragRef.current?.pointerId !== event.pointerId) return;
                if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                  event.currentTarget.releasePointerCapture(event.pointerId);
                }
                dragRef.current = null;
                setDragging(false);
              }}
              onLostPointerCapture={event => {
                if (dragRef.current?.pointerId !== event.pointerId) return;
                dragRef.current = null;
                setDragging(false);
              }}
            >
              <img
                ref={imgRef}
                key={`${safeIndex}:${item.src}`}
                src={item.src}
                alt={item.name}
                draggable={false}
                className="image-lightbox-img"
                style={imgStyle}
                onLoad={event => {
                  const el = event.currentTarget;
                  if (el.naturalWidth > 0 && el.naturalHeight > 0) {
                    setNaturalSize({ width: el.naturalWidth, height: el.naturalHeight });
                  }
                }}
                onError={() => setFailedSrc(item.src)}
              />
            </div>
          )}

          {total > 1 && (
            <button
              type="button"
              className="image-lightbox-nav image-lightbox-next"
              aria-label={t('Next image')}
              title={t('Next image')}
              onClick={() => navigate(1)}
            >
              <Icon name="chevronRight" size={20}/>
            </button>
          )}
        </div>
      </div>
    </dialog>
  );
}

function hostMatchesPreview(
  preview: LightboxPreview,
  ownerTaskId: string,
  hostDoc: Document | null | undefined,
  primary: boolean,
): boolean {
  const matchesTask = preview.taskId !== undefined ? preview.taskId === ownerTaskId : primary;
  const matchesDoc = preview.ownerDocument !== undefined ? preview.ownerDocument === hostDoc : true;
  return matchesTask && matchesDoc;
}

export function ImageLightboxHost({
  ownerTaskId,
  ownerRef,
  primary = false,
}: {
  ownerTaskId: string;
  ownerRef?: RefObject<HTMLElement | null>;
  primary?: boolean;
}) {
  const preview = useSyncExternalStore(subscribeLightbox, getLightboxSnapshot, () => null);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const lastDocRef = useRef<Document | null>(null);

  const hostDoc = ownerRef?.current?.ownerDocument ?? anchorRef.current?.ownerDocument ?? lastDocRef.current;

  useLayoutEffect(() => {
    lastDocRef.current = ownerRef?.current?.ownerDocument ?? anchorRef.current?.ownerDocument ?? null;
  });

  // Synchronously close and revoke owned blob URLs when this host unmounts or switches tasks.
  useLayoutEffect(() => {
    return () => {
      const current = activePreview;
      if (!current) return;
      const doc = ownerRef?.current?.ownerDocument ?? anchorRef.current?.ownerDocument ?? lastDocRef.current;
      if (hostMatchesPreview(current, ownerTaskId, doc, primary)) {
        closeImageLightbox();
      }
    };
  }, [ownerTaskId, ownerRef, primary]);

  const active = preview && hostMatchesPreview(preview, ownerTaskId, hostDoc, primary) ? preview : null;

  return (
    <>
      {!ownerRef && <span ref={anchorRef} hidden/>}
      {active && <ImageLightboxDialog preview={active} onClose={closeImageLightbox}/>}
    </>
  );
}
