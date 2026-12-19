import { Icon } from './icons.tsx';
import { t } from './i18n.ts';

// PDF, HTML, PDF comparison or HTML comparison: the manuscript as it is (for
// reading and annotating), as a single-column HTML reading view, or its
// uncommitted Git changes shown in place on the full PDF or in the HTML
// column. The HTML modes are offered for LaTeX documents only.
export type PdfMode = 'pdf' | 'changes' | 'html' | 'html-changes';
export function ModeSwitch({ mode, onMode, html = false }: { mode: PdfMode; onMode: (mode: PdfMode) => void; html?: boolean }) {
  return <div className="pdf-modes" data-count={html ? 4 : 2} role="group" aria-label={t('Show')}>
    <button type="button" aria-label="PDF" title="PDF" aria-pressed={mode === 'pdf'} onClick={() => onMode('pdf')}><Icon name="paper" size={15}/><span>PDF</span></button>
    {html && <button type="button" aria-label="HTML" title={t('Read as a single HTML column, made for phones')} aria-pressed={mode === 'html'} onClick={() => onMode('html')}><Icon name="book" size={15}/><span>HTML</span></button>}
    <button type="button" aria-label={t('PDF comparison')} aria-pressed={mode === 'changes'} title={t('What changed since the last commit, to stage, revert and commit change by change')} onClick={() => onMode('changes')}><Icon name="diff" size={15}/><span>{t('PDF comparison')}</span></button>
    {html && <button type="button" aria-label={t('HTML comparison')} aria-pressed={mode === 'html-changes'} title={t('What changed since the last commit, in the HTML column, to stage, revert and commit change by change')} onClick={() => onMode('html-changes')}><Icon name="split" size={15}/><span>{t('HTML comparison')}</span></button>}
  </div>;
}
