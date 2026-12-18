import { Icon } from './icons.tsx';
import { t } from './i18n.ts';

// PDF, HTML or Changes: the manuscript as it is (for reading and annotating),
// as a single-column HTML reading view, or uncommitted Git changes shown in
// place on the full PDF. HTML reading is offered for LaTeX documents only.
export type PdfMode = 'pdf' | 'changes' | 'html';
export function ModeSwitch({ mode, onMode, html = false }: { mode: PdfMode; onMode: (mode: PdfMode) => void; html?: boolean }) {
  return <div className="pdf-modes" data-count={html ? 3 : 2} role="group" aria-label={t('Show')}>
    <button type="button" aria-label="PDF" title="PDF" aria-pressed={mode === 'pdf'} onClick={() => onMode('pdf')}><Icon name="paper" size={15}/><span>PDF</span></button>
    {html && <button type="button" aria-label="HTML" title={t('Read as a single HTML column, made for phones')} aria-pressed={mode === 'html'} onClick={() => onMode('html')}><Icon name="book" size={15}/><span>HTML</span></button>}
    <button type="button" aria-label={t('Changes')} aria-pressed={mode === 'changes'} title={t('What changed since the last commit, to stage, revert and commit change by change')} onClick={() => onMode('changes')}><Icon name="diff" size={15}/><span>{t('Changes')}</span></button>
  </div>;
}
