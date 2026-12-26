import { ActionMenu } from './action-menu.tsx';
import { Icon } from './icons.tsx';
import { t } from './i18n.ts';
import type { ManuscriptBuild, PreviewMode } from '../shared.ts';

// The three preview modes of issue #34: Standard compiles the full-quality
// PDF; Fast Preview compiles a temporary graphicx-draft PDF for quick
// reading; Adaptive shows the Fast Preview first and then compiles the
// full-quality PDF automatically. Draft previews are not precise enough for
// notes or export, so the interface always says which PDF is on screen.
export const PREVIEW_MODES: readonly PreviewMode[] = ['standard', 'fast', 'adaptive'];

export function previewModeLabel(mode: PreviewMode) {
  return mode === 'standard' ? t('Standard') : mode === 'fast' ? t('Fast Preview') : t('Adaptive');
}

export function previewModeDescription(mode: PreviewMode) {
  return mode === 'standard'
    ? t('Standard: compile the full-quality PDF with the original figures.')
    : mode === 'fast'
      ? t('Fast Preview: compile a temporary draft with figure placeholders. For quick reading only, not for notes or export.')
      : t('Adaptive: show the Fast Preview at once, then compile the full-quality PDF automatically.');
}

export function PreviewModeSelector({ mode, disabled, onChange }: { mode: PreviewMode; disabled?: boolean; onChange: (mode: PreviewMode) => void }) {
  const choose = (value: PreviewMode) => { if (mode !== value) onChange(value); };
  return <>
    <div className="preview-mode-selector" role="group" aria-label={t('Preview mode')}>
      {PREVIEW_MODES.map(value => <button key={value} type="button" data-preview-mode={value} aria-pressed={mode === value} disabled={disabled} title={previewModeDescription(value)}
        onClick={() => choose(value)}>{previewModeLabel(value)}</button>)}
    </div>
    <ActionMenu className="icon-button preview-mode-menu" label={t('Preview mode')} title={previewModeDescription(mode)} disabled={disabled}
      actions={PREVIEW_MODES.map(value => ({ label: previewModeLabel(value), title: previewModeDescription(value), checked: mode === value, select: () => choose(value) }))}>
      <Icon name="bolt" size={16}/>
    </ActionMenu>
  </>;
}

export interface PreviewState {
  /** The PDF on screen (if any) is a temporary draft preview, not final. */
  draft: boolean;
  /** Adaptive mode's full-quality build is compiling after the draft. */
  finalizing: boolean;
  /** Adaptive mode's full-quality build failed after the draft. */
  finalFailed: boolean;
}

// The build carries the quality of the PDF named by its key, so the
// interface never has to guess from the selected mode: a Fast Preview draft
// stays a draft until the full-quality build replaces it.
export function previewState(build: ManuscriptBuild | undefined): PreviewState {
  const draft = build?.status === 'ready' && (build.quality === 'draft' || (build.mode === 'fast' && build.quality !== 'final'));
  return { draft, finalizing: draft && build?.finalStatus === 'building', finalFailed: draft && build?.finalStatus === 'failed' };
}

export function previewStatusText(build: ManuscriptBuild | undefined, mode: PreviewMode) {
  const state = previewState(build);
  if (state.draft && state.finalizing) return t('Draft preview · final compiling');
  if (state.draft && state.finalFailed) return t('Draft preview · final failed');
  if (state.draft) return t('Draft preview');
  if (build?.status === 'ready' && build.quality === 'final' && (mode === 'adaptive' || (build.mode === 'standard' && build.current === false))) return t('Final PDF');
  return '';
}

/** A small status pill beside Recompile, shown whenever the PDF is a draft
 *  preview or its full-quality replacement is on its way (or failed). */
export function PreviewStatusPill({ build, mode }: { build: ManuscriptBuild | undefined; mode: PreviewMode }) {
  const text = previewStatusText(build, mode);
  if (!text) return null;
  const state = previewState(build);
  const quality = state.draft ? (state.finalFailed ? 'failed' : 'draft') : 'final';
  const detail = state.finalizing ? t('The full-quality PDF is compiling automatically. Notes and export wait for it.') : state.finalFailed ? t('The full-quality build failed. Notes and export wait for a successful final build.') : state.draft ? t('Figures are shown as placeholders. For quick reading only: notes and export need the full-quality PDF.') : t('The full-quality PDF is ready.');
  return <span className="preview-quality-pill" data-preview-quality={quality} role="status" aria-live="polite" title={detail}>
    <span>{text}</span>
    <span className="sr-only">{detail}</span>
  </span>;
}

/** The banner above the pages that makes a draft preview unmistakable. */
export function PreviewStatusBanner({ build, onShowProblems }: { build: ManuscriptBuild | undefined; onShowProblems?: () => void }) {
  const state = previewState(build);
  if (!state.draft) return null;
  return <div className={`manuscript-note preview-status${state.finalFailed ? ' failed' : ''}`} role="status" data-preview-quality={state.finalFailed ? 'failed' : 'draft'}>
    {state.finalizing
      ? <span>{t('Fast Preview draft · The full-quality PDF is compiling automatically. Notes and export wait for the final PDF.')}</span>
      : state.finalFailed
        ? <><span>{t('Fast Preview draft · The full-quality build failed. Notes and export wait for a successful final build.')}</span>{onShowProblems && <button type="button" className="note-link" onClick={onShowProblems}>{t('Show problems')}</button>}</>
        : <span>{t('Fast Preview draft · Figures are placeholders. This preview is for reading only: notes and export need the final PDF.')}</span>}
  </div>;
}
