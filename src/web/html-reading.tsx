import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Icon } from './icons.tsx';
import { errorText, t } from './i18n.ts';
import { browserStorage } from './storage.ts';
import type { Annotation, HtmlReadingState } from '../shared.ts';
import { changeCards, type HtmlChangeCard } from './html-change-cards.ts';
import './html-reading.css';

// The manuscript as a single HTML column, for reading on a phone. The server
// builds the document (LaTeXML) and serves it same-origin with its assets
// rewritten; this view polls the build state, shows the last good build while
// a new one runs, and frames the result without scripts. Same-origin access
// lets the parent set the reading size and theme inside the frame, keep wide
// formulas and tables scrolling sideways, and open figures full-screen.
// A place in the source an HTML element came from, stamped by the server as
// data-papilot-file / data-papilot-lines / data-papilot-kind. Elements
// without the stamp are read-only: no note entry point opens for them.
export interface HtmlAnchor { file: string; lines: [number, number]; kind: string }
interface Draft { anchor: HtmlAnchor; quote: string }
interface SelectionOffer extends Draft { x: number; y: number }
const overlaps = (a: [number, number], b: [number, number]) => a[0] <= b[1] && b[0] <= a[1];
const anchorKey = (anchor: HtmlAnchor) => `${anchor.file}:${anchor.lines[0]}-${anchor.lines[1]}`;

const SIZE_KEY = 'papilot:html-reading-size';
const SIZES = [70, 80, 90, 100, 110, 125, 140, 160, 180];
function savedSize(): number {
  const value = Number(browserStorage.getItem(SIZE_KEY));
  return SIZES.includes(value) ? value : 100;
}

// Reading styles injected into the framed document: one centred column, the
// reader's text size, sideways scrolling for wide material, and the workspace
// theme's colours so the page matches the interface around it (including in
// Safari, where an iframe's prefers-color-scheme follows the system, not the
// embedding page). Paragraphs keep a papilot-para class so a later change can
// anchor notes to them.
function readingStyle(): string {
  const root = getComputedStyle(document.documentElement);
  const dark = document.documentElement.dataset.theme === 'dark';
  const page = root.getPropertyValue('--pdf-page').trim() || (dark ? '#292929' : '#ffffff');
  const text = root.getPropertyValue('--text').trim() || (dark ? '#f0f0f0' : '#1e1e1e');
  const accent = root.getPropertyValue('--accent').trim() || '#0b8af0';
  const line = root.getPropertyValue('--line').trim() || (dark ? '#444444' : '#e6e6e6');
  return `
:root{color-scheme:${dark ? 'dark' : 'light'}}
html{background:${page}}
body{max-width:44rem;margin:0 auto;padding:1.25rem 1.1rem 4rem;background:${page};color:${text};
  font-size:calc(1.0625rem * var(--papilot-reading-scale,1));line-height:1.65;overflow-wrap:break-word}
.ltx_page_main,.ltx_page_content,.ltx_document{max-width:100%!important;width:auto!important;margin-inline:auto}
a{color:${accent}}
.ltx_tocentry a,.ltx_ref{text-decoration:none}
img,svg,video{max-width:100%;height:auto}
img{cursor:zoom-in${dark ? ';background:#fff;border-radius:4px' : ''}}
.papilot-scroll{overflow-x:auto;-webkit-overflow-scrolling:touch;margin:1em 0}
.papilot-scroll>table{margin:0 auto}
table{border-collapse:collapse}
th,td{border-color:${line}}
.math.display,.katex-display,mjx-container[display="true"],.ltx_equation,.ltx_eqn_table{
  display:block;overflow-x:auto;overflow-y:hidden;padding:.35em 0;-webkit-overflow-scrolling:touch}
pre{overflow-x:auto}
[data-papilot-file][data-papilot-lines]{cursor:pointer;border-radius:4px}
[data-papilot-file][data-papilot-lines]:active{background:color-mix(in srgb,${accent} 14%,transparent)}
.papilot-annotated{background:color-mix(in srgb,${accent} 9%,transparent);box-shadow:inset 3px 0 ${accent};padding-left:.45em}
[data-papilot-notes]::after{content:attr(data-papilot-notes);display:inline-block;margin-left:.5em;padding:.05em .45em;
  border-radius:999px;background:${accent};color:#fff;font-size:.72em;font-weight:600;vertical-align:super;white-space:nowrap}
.papilot-changed{box-shadow:inset 3px 0 #d97706;padding-left:.45em}
.papilot-annotated.papilot-changed{box-shadow:inset 3px 0 ${accent},inset 6px 0 #d97706;padding-left:.7em}
`;
}

interface FrameHandlers {
  onImage: (src: string, alt: string) => void;
  onAnchor: (draft: Draft) => void;
  onSelection: (offer: SelectionOffer | null) => void;
}
function anchorOf(element: Element | null): HtmlAnchor | null {
  const stamped = element?.closest?.('[data-papilot-file][data-papilot-lines]');
  const file = stamped?.getAttribute('data-papilot-file'), range = stamped?.getAttribute('data-papilot-lines');
  const match = range && /^(\d+)(?:-(\d+))?$/.exec(range.trim());
  if (!stamped || !file || !match) return null;
  const first = Number(match[1]);
  return { file, lines: [first, Math.max(first, Number(match[2] ?? match[1]))], kind: stamped.getAttribute('data-papilot-kind') || 'para' };
}
const quoteOf = (element: Element) => (element.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 500);

function prepareDocument(doc: Document, size: number, handlers: () => FrameHandlers, frame: () => HTMLIFrameElement | null) {
  doc.documentElement.style.setProperty('--papilot-reading-scale', String(size / 100));
  let style = doc.getElementById('papilot-reading-style') as HTMLStyleElement | null;
  if (!style) {
    style = doc.createElement('style');
    style.id = 'papilot-reading-style';
    doc.head.append(style);
  }
  style.textContent = readingStyle();
  for (const paragraph of doc.querySelectorAll('p')) paragraph.classList.add('papilot-para');
  // A wide table scrolls inside its own box instead of stretching the column.
  for (const table of doc.querySelectorAll('table')) {
    if (table.parentElement?.classList.contains('papilot-scroll')) continue;
    const box = doc.createElement('div');
    box.className = 'papilot-scroll';
    table.replaceWith(box);
    box.append(table);
  }
  if (!doc.documentElement.dataset.papilotReading) {
    doc.documentElement.dataset.papilotReading = '1';
    doc.addEventListener('click', event => {
      const target = event.target as Element;
      const image = target.closest?.('img');
      if (image) {
        event.preventDefault();
        handlers().onImage((image as HTMLImageElement).currentSrc || (image as HTMLImageElement).src, (image as HTMLImageElement).alt || '');
        return;
      }
      // References and citations stay in the document; links out open a tab
      // instead of replacing the reading view inside the frame.
      const link = target.closest?.('a[href]') as HTMLAnchorElement | null;
      if (link && /^https?:\/\//i.test(link.href) && new URL(link.href).origin !== location.origin) {
        event.preventDefault();
        window.open(link.href, '_blank', 'noopener');
        return;
      }
      if (link) return;
      // A tap on a stamped passage opens its note sheet; a live selection is
      // the selection flow's, and unstamped passages stay read-only.
      if (doc.getSelection()?.toString().trim()) return;
      const stamped = target.closest?.('[data-papilot-file][data-papilot-lines]');
      const anchor = anchorOf(target);
      if (stamped && anchor) handlers().onAnchor({ anchor, quote: quoteOf(stamped) });
    });
    // Selected text offers a note on the passage it sits in. The offer is
    // placed in the parent page, so the frame's offset is added here.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const offerSelection = () => {
      const selection = doc.getSelection(), quote = selection?.toString().replace(/\s+/g, ' ').trim() || '';
      const node = selection?.anchorNode;
      const element = node instanceof Element ? node : node?.parentElement;
      const anchor = quote.length >= 2 && selection && !selection.isCollapsed ? anchorOf(element ?? null) : null;
      if (!anchor || !selection) { handlers().onSelection(null); return; }
      const rect = selection.getRangeAt(0).getBoundingClientRect();
      const box = frame()?.getBoundingClientRect();
      handlers().onSelection({ anchor, quote: quote.slice(0, 500),
        x: (box?.left ?? 0) + rect.left + rect.width / 2, y: (box?.top ?? 0) + rect.top });
    };
    doc.addEventListener('selectionchange', () => { clearTimeout(timer); timer = setTimeout(offerSelection, 250); });
    doc.addEventListener('touchend', () => { clearTimeout(timer); timer = setTimeout(offerSelection, 350); });
  }
}

export function HtmlReading({ projectId, buildKey, load, lead, tools, onBackToPdf, notes = [], onAnnotate, onViewInPdf, loadDiffs, onOpenChanges }: {
  projectId: string;
  /** The PDF build on screen; a new build may mean a new reading view. */
  buildKey?: string;
  load: () => Promise<HtmlReadingState>;
  lead?: ReactNode;
  tools?: ReactNode;
  onBackToPdf: () => void;
  /** The manuscript's notes, shared with the PDF side. */
  notes?: Annotation[];
  onAnnotate?: (quote: string, comment: string, anchor: HtmlAnchor, htmlKey: string) => Promise<void>;
  onViewInPdf?: (anchor: HtmlAnchor) => void;
  /** Working-tree diffs of the manuscript sources, for the change cards. */
  loadDiffs?: () => Promise<{ path: string; diff: string }[]>;
  onOpenChanges?: () => void;
}) {
  const [state, setState] = useState<HtmlReadingState | null>(null);
  const [loadError, setLoadError] = useState('');
  const [shownKey, setShownKey] = useState('');
  const [size, setSize] = useState(savedSize);
  const [zoom, setZoom] = useState<{ src: string; alt: string } | null>(null);
  const [retry, setRetry] = useState(0);
  const frame = useRef<HTMLIFrameElement>(null);
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const zoomRef = useRef(setZoom);
  zoomRef.current = setZoom;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [comment, setComment] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [offer, setOffer] = useState<SelectionOffer | null>(null);
  const [cards, setCards] = useState<HtmlChangeCard[]>([]);
  const [showCards, setShowCards] = useState(false);
  // Notes saved here mark their passage at once, before the shared notes
  // list comes back with the source anchor on the saved note.
  const [savedHere, setSavedHere] = useState<{ key: string; quote: string }[]>([]);
  const handlersRef = useRef<FrameHandlers>(null as unknown as FrameHandlers);
  handlersRef.current = {
    onImage: (src, alt) => setZoom({ src, alt }),
    onAnchor: next => { if (onAnnotate) { setDraft(next); setComment(''); setSaveError(''); setOffer(null); } },
    onSelection: next => setOffer(onAnnotate ? next : null),
  };
  const marksRef = useRef({ notes, savedHere, cards });
  marksRef.current = { notes, savedHere, cards };

  // Note counts and changed passages are stamped back onto the framed
  // document: a note belongs to a passage when its source anchor overlaps.
  const syncMarks = useCallback(() => {
    const doc = frame.current?.contentDocument;
    if (!doc?.body) return;
    const { notes: current, savedHere: local, cards: changed } = marksRef.current;
    for (const element of doc.querySelectorAll('[data-papilot-file][data-papilot-lines]')) {
      const anchor = anchorOf(element);
      if (!anchor) continue;
      const placed = current.filter(note => note.source?.file === anchor.file && overlaps(note.source.lines, anchor.lines));
      const extra = local.filter(entry => entry.key === anchorKey(anchor) && !placed.some(note => note.quote === entry.quote)).length;
      const count = placed.length + extra;
      element.classList.toggle('papilot-annotated', count > 0);
      if (count > 0) element.setAttribute('data-papilot-notes', `\u270e ${count}`);
      else element.removeAttribute('data-papilot-notes');
      element.classList.toggle('papilot-changed',
        changed.some(card => card.file === anchor.file && overlaps(card.lines, anchor.lines)));
    }
  }, []);
  useEffect(() => { syncMarks(); }, [notes, savedHere, cards, shownKey, syncMarks]);

  const refreshCards = useCallback(async () => {
    if (!loadDiffs) return;
    try {
      const diffs = await loadDiffs();
      setCards(diffs.flatMap(entry => changeCards(entry.path, entry.diff)));
    } catch { /* The cards are an entry point; Changes mode reports errors. */ }
  }, [loadDiffs]);
  useEffect(() => { void refreshCards(); }, [refreshCards, buildKey]);

  const saveDraft = async () => {
    if (!draft || !onAnnotate || !comment.trim() || saving) return;
    setSaving(true); setSaveError('');
    try {
      await onAnnotate(draft.quote, comment.trim(), draft.anchor, shownKey);
      setSavedHere(current => [...current, { key: anchorKey(draft.anchor), quote: draft.quote }]);
      setDraft(null); setComment('');
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    } finally { setSaving(false); }
  };
  const draftNotes = draft ? notes.filter(note => note.source?.file === draft.anchor.file && overlaps(note.source.lines, draft.anchor.lines)) : [];

  useEffect(() => {
    let cancelled = false, timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const next = await load();
        if (cancelled) return;
        setLoadError('');
        setState(next);
        if (next.key && (next.status === 'ready' || next.status === 'building')) setShownKey(next.key);
        // Building polls fast; a failed or unavailable conversion with an old
        // copy showing retries slowly instead of hashing sources every 2s;
        // ready rechecks occasionally so external source edits refresh.
        const delay = next.status === 'building' ? 2000
          : next.status === 'ready' ? 30_000
          : next.stale ? 30_000 : 0;
        if (delay) timer = setTimeout(poll, delay);
      } catch (error) {
        if (cancelled) return;
        setLoadError(error instanceof Error ? error.message : String(error));
        timer = setTimeout(poll, 5000);
      }
    };
    void poll();
    return () => { cancelled = true; clearTimeout(timer); };
    // A new PDF build or an explicit retry asks the server again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, buildKey, retry]);

  const applyToFrame = useCallback(() => {
    const doc = frame.current?.contentDocument;
    if (doc?.body) { prepareDocument(doc, sizeRef.current, () => handlersRef.current, () => frame.current); syncMarks(); }
  }, [syncMarks]);

  // Text size and theme reach into the frame without reloading it.
  useEffect(() => {
    browserStorage.setItem(SIZE_KEY, String(size));
    const doc = frame.current?.contentDocument;
    doc?.documentElement.style.setProperty('--papilot-reading-scale', String(size / 100));
  }, [size]);
  useEffect(() => {
    const observer = new MutationObserver(applyToFrame);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style'] });
    return () => observer.disconnect();
  }, [applyToFrame]);
  useEffect(() => {
    if (!zoom) return;
    const close = (event: KeyboardEvent) => { if (event.key === 'Escape') setZoom(null); };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [zoom]);

  const stepSize = (direction: 1 | -1) => {
    const index = SIZES.indexOf(size);
    setSize(SIZES[Math.min(SIZES.length - 1, Math.max(0, index + direction))]!);
  };

  const status = state?.status;
  const blocked = status === 'failed' || status === 'unsupported' || status === 'unavailable' || Boolean(loadError && !shownKey);
  const banner = shownKey && status === 'building'
    ? t('Updating the HTML reading view…')
    : shownKey && state?.stale
      ? t('Showing an earlier version while the reading view updates.')
      : shownKey && status === 'failed'
        ? (state?.error ? errorText(state.error) : t('The HTML reading view could not be built.'))
        : '';
  const blockedTitle = status === 'unsupported'
    ? t('HTML reading is not supported for this document.')
    : status === 'unavailable'
      ? t('HTML reading is not available for this document.')
      : t('The HTML reading view could not be built.');

  return <div className="html-reading">
    <div className="pdf-toolbar manuscript-lead" role="toolbar" aria-label={t('HTML reading controls')}>
      {lead}
      <div className="pdf-toolbar-spacer"/>
      <div className="html-reading-size" role="group" aria-label={t('Text size')}>
        <button type="button" aria-label={t('Smaller text')} title={t('Smaller text')} disabled={size === SIZES[0]} onClick={() => stepSize(-1)}>A−</button>
        <button type="button" aria-label={t('Larger text')} title={t('Larger text')} disabled={size === SIZES[SIZES.length - 1]} onClick={() => stepSize(1)}>A+</button>
      </div>
      {onOpenChanges && cards.length > 0 && <button type="button" className="button ghost compact html-reading-changes"
        onClick={() => { void refreshCards(); setShowCards(true); }}>
        {t('Changes')}<span className="notes-count" aria-hidden="true">{cards.length}</span>
      </button>}
      {tools}
    </div>
    {banner && <div className="manuscript-note html-reading-banner" role="status">
      <span>{banner}</span>
      {status === 'failed' && <button type="button" className="note-link" onClick={onBackToPdf}>{t('Back to PDF')}</button>}
    </div>}
    {shownKey && (!blocked || status === 'failed') ? <iframe ref={frame} className="html-reading-frame" title={t('HTML reading view')}
        sandbox="allow-same-origin"
        src={`/api/projects/${encodeURIComponent(projectId)}/manuscript/html/content?key=${encodeURIComponent(shownKey)}`}
        onLoad={applyToFrame}/>
      : blocked ? <div className="review-placeholder">
          <div className="placeholder-icon"><Icon name="alert" size={22}/></div>
          <h2>{blockedTitle}</h2>
          {(state?.error || loadError) && <p>{state?.error ? errorText(state.error) : loadError}</p>}
          <div className="html-reading-actions">
            <button type="button" className="button" onClick={() => { setLoadError(''); setState(null); setRetry(value => value + 1); }}>{t('Try building again')}</button>
            <button type="button" className="button" onClick={onBackToPdf}>{t('Back to PDF')}</button>
          </div>
        </div>
      : <div className="review-placeholder">
          <div className="placeholder-icon"><span className="spinner large"/></div>
          <h2 role="status">{t('Preparing the HTML reading view…')}</h2>
        </div>}
    {offer && !draft && <button type="button" className="html-reading-offer"
      style={{ left: Math.min(Math.max(offer.x, 56), window.innerWidth - 56), top: Math.max(offer.y - 44, 8) }}
      onClick={() => { setDraft({ anchor: offer.anchor, quote: offer.quote }); setComment(''); setSaveError(''); setOffer(null); }}>
      {t('Annotate')}</button>}
    {(draft || showCards) && <div className="html-reading-scrim" aria-hidden="true"
      onClick={() => { setDraft(null); setShowCards(false); }}/>}
    {draft && <section className="html-reading-sheet" role="dialog" aria-label={t('Annotate')}>
      <blockquote className="html-reading-quote">{draft.quote}</blockquote>
      {draftNotes.length > 0 && <div className="html-reading-existing">
        <strong>{t('My notes')}</strong>
        <ul>{draftNotes.map(note => <li key={note.id}>{note.comment}</li>)}</ul>
      </div>}
      <textarea className="html-reading-input" rows={3} autoFocus value={comment}
        placeholder={t('Add a comment…')} aria-label={t('Add a comment…')}
        onChange={event => setComment(event.target.value)}
        onKeyDown={event => { if (event.key === 'Escape') setDraft(null); }}/>
      {saveError && <p className="inline-error" role="alert">{saveError}</p>}
      <div className="html-reading-sheet-actions">
        {onViewInPdf && <button type="button" className="button ghost compact"
          onClick={() => { const anchor = draft.anchor; setDraft(null); onViewInPdf(anchor); }}>{t('View in PDF')}</button>}
        <span className="pdf-toolbar-spacer"/>
        <button type="button" className="button ghost compact" onClick={() => setDraft(null)}>{t('Cancel')}</button>
        <button type="button" className="button compact html-reading-save" disabled={!comment.trim() || saving}
          onClick={() => void saveDraft()}>{saving ? t('Saving…') : t('Save')}</button>
      </div>
    </section>}
    {showCards && <section className="html-reading-sheet html-reading-cards" role="dialog" aria-label={t('Uncommitted changes')}>
      <div className="html-reading-cards-head">
        <strong>{t('Uncommitted changes')}</strong>
        <button type="button" className="icon-button" aria-label={t('Close')} onClick={() => setShowCards(false)}><Icon name="close" size={16}/></button>
      </div>
      <div className="html-reading-card-list">
        {cards.map((card, index) => <article key={index} className="html-reading-card">
          <header>{card.file}:{card.lines[0]}{card.lines[1] > card.lines[0] ? `-${card.lines[1]}` : ''}</header>
          {card.before && <div className="html-reading-card-side before"><span>{t('Before')}</span><p>{card.before}</p></div>}
          {card.after && <div className="html-reading-card-side after"><span>{t('After')}</span><p>{card.after}</p></div>}
        </article>)}
      </div>
      <div className="html-reading-sheet-actions">
        <span className="pdf-toolbar-spacer"/>
        <button type="button" className="button compact html-reading-save"
          onClick={() => { setShowCards(false); onOpenChanges?.(); }}>{t('Review in Changes')}</button>
      </div>
    </section>}
    {zoom && <div className="html-reading-zoom" role="dialog" aria-modal="true" aria-label={t('Enlarged image')} onClick={() => setZoom(null)}>
      <img src={zoom.src} alt={zoom.alt}/>
      <button type="button" className="icon-button html-reading-zoom-close" aria-label={t('Close')} title={t('Close')} onClick={() => setZoom(null)}><Icon name="close" size={18}/></button>
    </div>}
  </div>;
}
