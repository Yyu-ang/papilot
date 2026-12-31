import { Icon } from './icons.tsx';
import { t } from './i18n.ts';

// PDF, HTML, PDF comparison or HTML comparison: the manuscript as it is (for
// reading and annotating), as a single-column HTML reading view, or its
// uncommitted Git changes shown in place on the full PDF or in the HTML
// column. All four slots are always rendered in fixed positions: HTML starts
// as a loading slot and settles into enabled (LaTeX) or disabled (not LaTeX),
// so the bar never shifts after the project loads.
export type PdfMode = 'pdf' | 'changes' | 'html' | 'html-changes';
export type HtmlModeState = 'loading' | 'ready' | 'unavailable';
export function ModeSwitch({ mode, onMode, html = true, htmlState }: { mode: PdfMode; onMode: (mode: PdfMode) => void; html?: boolean; htmlState?: HtmlModeState }) {
  const state: HtmlModeState = htmlState ?? (html ? 'ready' : 'unavailable');
  const htmlDisabled = state !== 'ready';
  const htmlReason = state === 'loading'
    ? t('Loading HTML reading…')
    : state === 'unavailable' ? t('HTML reading is available for LaTeX documents only.') : undefined;
  const htmlTitle = htmlReason ?? t('Read as a single HTML column, made for phones');
  const htmlCompareTitle = htmlReason ?? t('What changed since the last commit, in the HTML column, to stage, unstage or revert changes');
  return <div className="pdf-modes" data-count="4" role="group" aria-label={t('Show')}>
    <button type="button" aria-label="PDF" title="PDF" aria-pressed={mode === 'pdf'} onClick={() => onMode('pdf')}><Icon name="paper" size={15}/><span>PDF</span></button>
    <button type="button" aria-label="HTML" title={htmlTitle} aria-pressed={mode === 'html' && !htmlDisabled} aria-busy={state === 'loading' || undefined} disabled={htmlDisabled} onClick={() => onMode('html')}>
      {state === 'loading' ? <i className="spinner" aria-hidden="true"/> : <Icon name="book" size={15}/>}<span>HTML</span>
    </button>
    <button type="button" aria-label={t('PDF comparison')} aria-pressed={mode === 'changes'} title={t('What changed since the last commit, to stage, revert and commit change by change')} onClick={() => onMode('changes')}><Icon name="diff" size={15}/><span>{t('PDF comparison')}</span></button>
    <button type="button" aria-label={t('HTML comparison')} title={htmlCompareTitle} aria-pressed={mode === 'html-changes' && !htmlDisabled} aria-busy={state === 'loading' || undefined} disabled={htmlDisabled} onClick={() => onMode('html-changes')}>
      {state === 'loading' ? <i className="spinner" aria-hidden="true"/> : <Icon name="htmlCompare" size={15}/>}<span>{t('HTML comparison')}</span>
    </button>
  </div>;
}
