import { t } from './i18n.ts';
import type { HtmlReadingState, ManuscriptBuild, VersionState } from '../shared.ts';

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
// stays a draft until the full-quality build replaces it. The server's
// `version` is authoritative; the fallback keeps fixtures and cached clients
// readable.
export function buildVersionState(build: ManuscriptBuild | undefined): VersionState | undefined {
  if (!build) return undefined;
  if (build.version) return build.version;
  if (!build.key) return undefined;
  const draft = build.quality === 'draft' || (build.mode === 'fast' && build.quality !== 'final');
  if (draft) return 'draft';
  return build.status === 'ready' && build.current !== false ? 'current' : 'old';
}

export function htmlVersionState(state: HtmlReadingState | null | undefined): VersionState | undefined {
  if (!state) return undefined;
  if (state.version) return state.version;
  if (!state.key) return undefined;
  return state.stale ? 'old' : state.status === 'ready' ? 'current' : 'old';
}

export function previewState(build: ManuscriptBuild | undefined): PreviewState {
  const draft = buildVersionState(build) === 'draft';
  return { draft, finalizing: draft && build?.finalStatus === 'building', finalFailed: draft && build?.finalStatus === 'failed' };
}

export function versionLabel(state: VersionState | undefined) {
  return state === 'current' ? t('Current version')
    : state === 'old' ? t('Old version')
      : state === 'draft' ? t('Draft preview')
        : '';
}

/** Narrow toolbars keep the state readable without widening the row. */
function versionShortLabel(state: VersionState | undefined) {
  return state === 'current' ? t('Current')
    : state === 'old' ? t('Old')
      : state === 'draft' ? t('Draft')
        : '';
}

export function previewStatusText(build: ManuscriptBuild | undefined) {
  const state = buildVersionState(build);
  if (state === 'draft') {
    const preview = previewState(build);
    if (preview.finalizing) return t('Draft preview · final compiling');
    if (preview.finalFailed) return t('Draft preview · final failed');
  }
  return versionLabel(state);
}

/** The version on screen: current, the last complete version, or a draft.
 *  Shared by PDF, HTML, phone and Android layouts through the same toolbar. */
export function VersionStatus({ state, build }: { state?: VersionState | null; build?: ManuscriptBuild }) {
  if (!state) return null;
  const text = state === 'draft' && build ? previewStatusText(build) : versionLabel(state);
  const short = versionShortLabel(state);
  const preview = state === 'draft' ? previewState(build) : { draft: false, finalizing: false, finalFailed: false };
  const quality = state === 'old' ? 'old' : state === 'draft' ? (preview.finalFailed ? 'failed' : 'draft') : 'final';
  const detail = state === 'draft'
    ? preview.finalizing
      ? t('The full-quality PDF is compiling automatically. Notes and export wait for it.')
      : preview.finalFailed
        ? t('The full-quality build failed. Notes and export wait for a successful final build.')
        : t('Figures are shown as placeholders. For quick reading only: notes and export need the full-quality PDF.')
    : state === 'old'
      ? t('Showing an earlier version while the reading view updates.')
      : '';
  return <span className="preview-quality-pill version-status" data-version-state={state} data-preview-quality={quality} role="status" aria-live="polite" title={detail || undefined}>
    <span className="version-full">{text}</span>
    <span className="version-short" aria-hidden="true">{short}</span>
    {detail && <span className="sr-only">{detail}</span>}
  </span>;
}

/** The banner above the pages that explains a draft or an old version. */
export function PreviewStatusBanner({ build, onShowProblems }: { build: ManuscriptBuild | undefined; onShowProblems?: () => void }) {
  const state = buildVersionState(build);
  if (state !== 'draft') return null;
  const preview = previewState(build);
  return <div className={`manuscript-note preview-status${preview.finalFailed ? ' failed' : ''}`} role="status" data-version-state="draft" data-preview-quality={preview.finalFailed ? 'failed' : 'draft'}>
    {preview.finalizing
      ? <span>{t('Fast Preview draft · The full-quality PDF is compiling automatically. Notes and export wait for the final PDF.')}</span>
      : preview.finalFailed
        ? <><span>{t('Fast Preview draft · The full-quality build failed. Notes and export wait for a successful final build.')}</span>{onShowProblems && <button type="button" className="note-link" onClick={onShowProblems}>{t('Show problems')}</button>}</>
        : <span>{t('Fast Preview draft · Figures are placeholders. This preview is for reading only: notes and export need the final PDF.')}</span>}
  </div>;
}
