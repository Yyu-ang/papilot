import { useRef, useState } from 'react';
import { Icon } from './icons.tsx';
import { t } from './i18n.ts';
import type { DemoDownloadProgress } from './playground-mode.ts';

const RING_RADIUS = 6;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export function CompileButton({ status, label, disabled, className = '', download = null, onCompile }: {
  // idle: nothing compiled yet, so there is no result to report.
  status: 'idle' | 'ready' | 'building' | 'failed' | 'unknown';
  label: string;
  disabled?: boolean;
  className?: string;
  download?: DemoDownloadProgress;
  onCompile: () => Promise<unknown>;
}) {
  const request = useRef(false);
  const [starting, setStarting] = useState(false);
  const state = starting ? 'building' : status;
  const downloading = Boolean(download);
  const percent = download?.phase === 'download' && download.percent != null ? download.percent : null;
  const progressLabel = download?.phase === 'init' ? t('Initializing LaTeX compiler…') : t('Downloading TeX packages…');
  const detail = download
    ? percent != null ? `${progressLabel} · ${percent}%` : progressLabel
    : state === 'building' ? t('Compiling the PDF…') : state === 'failed' ? t('Compilation failed. Click to retry.') : state === 'ready' ? t('PDF compiled successfully.') : state === 'idle' ? '' : t('Compilation status unavailable.');
  async function compile() {
    if (request.current || disabled || state === 'building') return;
    request.current = true; setStarting(true);
    try { await onCompile(); } finally { request.current = false; setStarting(false); }
  }
  return <>
    <button type="button" className={`icon-button compile-button ${percent != null ? 'compile-button-pill ' : ''}${className}`} data-state={state} data-downloading={downloading ? 'true' : undefined} aria-label={label} aria-description={detail || undefined} title={detail ? `${label} · ${detail}` : label} aria-busy={state === 'building' || downloading} disabled={disabled || state === 'building'} onClick={() => void compile()}>
      {downloading ? <>
        {percent != null ? <svg className="compile-ring" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
          <circle className="compile-ring-track" cx="8" cy="8" r={RING_RADIUS}/>
          <circle className="compile-ring-fill" cx="8" cy="8" r={RING_RADIUS} strokeDasharray={RING_CIRCUMFERENCE} strokeDashoffset={RING_CIRCUMFERENCE * (1 - percent / 100)}/>
        </svg> : <span className="spinner" aria-hidden="true"/>}
        {percent != null && <span className="compile-percent" aria-hidden="true">{percent}%</span>}
      </> : state === 'building' ? <span className="spinner" aria-hidden="true"/> : <Icon name="compile" size={24}/>}
    </button>
    {downloading && <progress className="sr-only" max={100} value={percent ?? undefined} aria-label={progressLabel}/>}
  </>;
}
