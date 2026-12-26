import { useEffect, useState, type Ref } from 'react';
import { ActionMenu } from './action-menu.tsx';
import { ChipSelect } from './chip-select.tsx';
import { Icon } from './icons.tsx';
import { t } from './i18n.ts';
import { PDF_ZOOM_STEPS, type OutlineItem } from '../../engine/src/web/pdf-reader.ts';

export function PdfContents({ outline, section, ready = true, showPage = true, onSelect }: { outline: OutlineItem[]; section: number; ready?: boolean; showPage?: boolean; onSelect: (item: OutlineItem) => void }) {
  return <ActionMenu label={t('Contents')} className="pdf-contents-trigger" menuClassName="pdf-contents-menu" align="start" actions={outline.length ? outline.map((item, index) => ({
    id: String(index), label: item.title, hint: showPage ? String(item.page) : undefined, indent: Math.min(item.level, 4), checked: index === section, select: () => onSelect(item),
  })) : [{ label: ready ? t('This PDF has no bookmarks.') : t('Contents will appear when the PDF is ready.'), disabled: true }]}>
    <Icon name="list" size={16}/><span>{t('Contents')}</span><Icon name="chevronDown" size={12}/>
  </ActionMenu>;
}

export function PdfHistoryControls({ canBack, canForward, onBack, onForward }: {
  canBack: boolean; canForward: boolean; onBack: () => void; onForward: () => void;
}) {
  const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
  if (!canBack && !canForward) return null;
  const backLabel = t('Back in PDF'), forwardLabel = t('Forward in PDF');
  const backHint = mac ? '⌘[' : 'Alt+←', forwardHint = mac ? '⌘]' : 'Alt+→';
  return <div className="pdf-history" role="group" aria-label={t('PDF navigation')}>
    <button type="button" className="icon-button pdf-back" aria-label={backLabel} title={`${backLabel} (${backHint})`} aria-keyshortcuts={mac ? 'Meta+[ Alt+ArrowLeft' : 'Alt+ArrowLeft'} disabled={!canBack} onClick={onBack}><Icon name="arrowLeft" size={15}/></button>
    {canForward && <button type="button" className="icon-button" aria-label={forwardLabel} title={`${forwardLabel} (${forwardHint})`} aria-keyshortcuts={mac ? 'Meta+] Alt+ArrowRight' : 'Alt+ArrowRight'} onClick={onForward}><Icon name="arrowRight" size={15}/></button>}
  </div>;
}

// The complete PDF still compiles while an earlier version shows.
function PdfPreparing({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - since) / 1000)), label = t('Preparing the full PDF…');
  return <progress className="pdf-preparing" aria-label={label} title={`${label} ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`}/>;
}

export function PdfPageControls({ page, pages, zoom, preparing, onPage, onZoom, onZoomBy }: {
  page: number; pages: number; zoom: { value: string; scale: number };
  /** Since when the complete PDF has compiled while an earlier one shows. */
  preparing?: number;
  onPage: (page: number) => void; onZoom: (value: string) => void; onZoomBy: (factor: number) => void;
}) {
  const [input, setInput] = useState(String(page));
  useEffect(() => setInput(String(page)), [page]);
  const presets = [{ value: 'page-width', label: t('Fit width') }, { value: 'page-fit', label: t('Fit page') }, ...PDF_ZOOM_STEPS.map(scale => ({ value: String(scale), label: `${scale * 100}%` }))];
  const value = presets.some(option => option.value === zoom.value) ? zoom.value : String(Math.round(zoom.scale * 100) / 100);
  const options = presets.some(option => option.value === value) ? presets : [...presets, { value, label: `${Math.round(zoom.scale * 100)}%` }];
  return <>
    <div className="pdf-pager">
      <button type="button" className="icon-button" aria-label={t('Previous page')} disabled={page <= 1 || !pages} onClick={() => onPage(page - 1)}><Icon name="chevronUp" size={16}/></button>
      <input aria-label={t('Page number')} inputMode="numeric" value={input} onChange={e => setInput(e.target.value.replace(/\D/g, ''))} onFocus={e => e.currentTarget.select()} onBlur={() => setInput(String(page))} onKeyDown={e => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        const number = Number.parseInt(input, 10);
        if (Number.isFinite(number) && pages) {
          onPage(Math.min(pages, Math.max(1, number)));
          const container = e.currentTarget.closest('.pdf-view')?.querySelector<HTMLElement>('.pdf-container');
          if (container) { container.focus({ preventScroll: true }); return; }
        }
        e.currentTarget.blur();
      }}/>
      <span className="pdf-pages">/ {pages || '–'}</span>
      {preparing !== undefined && <PdfPreparing since={preparing}/>}
      <button type="button" className="icon-button" aria-label={t('Next page')} disabled={page >= pages} onClick={() => onPage(page + 1)}><Icon name="chevronDown" size={16}/></button>
    </div>
    {/* On phone-width toolbars the zoom controls are hidden, so a pinch
        zoom needs its own visible way back to fit-width. */}
    {zoom.value !== 'page-width' && zoom.value !== 'page-fit' && <button type="button" className="icon-button pdf-fit-width" aria-label={t('Fit width')} title={t('Fit width')} onClick={() => onZoom('page-width')}><Icon name="crop" size={16}/></button>}
    <div className="pdf-zoom">
      <button type="button" className="icon-button" aria-label={t('Zoom out')} title={t('Zoom out')} onClick={() => onZoomBy(1 / 1.1)}><Icon name="minus" size={16}/></button>
      <ChipSelect className="zoom-chip" label={t('Zoom')} value={value} options={options} onChange={onZoom}/>
      <button type="button" className="icon-button" aria-label={t('Zoom in')} title={t('Zoom in')} onClick={() => onZoomBy(1.1)}><Icon name="plus" size={16}/></button>
    </div>
  </>;
}

export function PdfFindButton({ open, onClick, disabled = false, className = 'icon-button' }: { open: boolean; onClick: () => void; disabled?: boolean; className?: string }) {
  return <button type="button" className={className + (open ? ' active' : '')} aria-label={t('Find in PDF')} aria-pressed={open} title={t('Find (⌘F)')} disabled={disabled} onClick={onClick}><Icon name="search" size={16}/></button>;
}

export function PdfFind({ inputRef, query, matches, notFound, onQuery, onNext, onClose }: {
  inputRef?: Ref<HTMLInputElement>; query: string; matches: { current: number; total: number }; notFound: boolean;
  onQuery: (query: string) => void; onNext: (previous: boolean) => void; onClose: () => void;
}) {
  return <div className="pdf-find">
    <Icon name="search" size={15}/>
    <input ref={inputRef} autoFocus aria-label={t('Search the PDF')} placeholder={t('Find in PDF')} value={query} onChange={e => onQuery(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); onNext(e.shiftKey); } else if (e.key === 'Escape') { e.preventDefault(); onClose(); } }}/>
    <span className="pdf-find-count" aria-live="polite">{query ? notFound ? t('No matches') : matches.total ? t('{current} of {total}', { current: matches.current, total: matches.total }) : '' : ''}</span>
    <button type="button" className="icon-button" aria-label={t('Previous match')} disabled={!matches.total} onClick={() => onNext(true)}><Icon name="chevronUp" size={16}/></button>
    <button type="button" className="icon-button" aria-label={t('Next match')} disabled={!matches.total} onClick={() => onNext(false)}><Icon name="chevronDown" size={16}/></button>
    <button type="button" className="icon-button" aria-label={t('Close search')} onClick={onClose}><Icon name="close" size={15}/></button>
  </div>;
}
