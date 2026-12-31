import { useEffect, useState } from 'react';
import type { BuildProgress } from '../shared.ts';
import { t } from './i18n.ts';

export interface StageTiming { startedAt?: number; endedAt?: number }
export interface OpeningTimings { download?: StageTiming; compile?: StageTiming; render?: StageTiming }
export type OpeningStage = 'download' | 'compile' | 'render';

export function buildProgressText(progress?: BuildProgress): string {
  if (!progress) return t('Compiling the PDF…');
  const typesetting = progress.step === 'tex' && progress.pass > 0;
  if (progress.step === 'bibliography') return t('Processing the bibliography…');
  if (progress.step === 'pdf') return t('Writing the PDF…');
  return typesetting ? t('Typesetting, pass {n}…', { n: progress.pass }) : t('Compiling the PDF…');
}

function seconds(ms: number) {
  const value = Math.max(0, ms) / 1000;
  return value < 10 ? `${value.toFixed(2)}s` : `${value.toFixed(1)}s`;
}

/** The three opening stages with a live elapsed timer per stage. */
export function OpeningStatus({ active, timings, detail, compact = false }: {
  active?: OpeningStage;
  timings?: OpeningTimings;
  detail?: string;
  compact?: boolean;
}) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(timer);
  }, [active]);
  const elapsed = (timing?: StageTiming, stage?: OpeningStage) => {
    if (!timing?.startedAt) return '—';
    if (timing.endedAt !== undefined) return seconds(timing.endedAt - timing.startedAt);
    if (stage === active) return seconds(now - timing.startedAt);
    return '—';
  };
  if (compact) {
    const stage = active ?? 'compile';
    return <div className="opening-status compact" role="status" aria-live="polite" data-opening-stage={stage} data-state={active ? 'active' : 'done'}>
      {active && <span className="spinner" aria-hidden="true"/>}
      <span className="opening-label">{stage === 'render' ? t('Rendering') : stage === 'download' ? t('Network download') : t('Compiling')}</span>
      <span className="opening-elapsed">{elapsed(timings?.[stage], stage)}</span>
      {detail && <span className="opening-detail">{detail}</span>}
    </div>;
  }
  const rows: { key: OpeningStage; label: string }[] = [
    { key: 'download', label: t('Network download') },
    { key: 'compile', label: t('Compiling') },
    { key: 'render', label: t('Rendering') },
  ];
  return <div className="opening-status" role="status" aria-live="polite" data-opening-active={active ?? 'done'}>
    <ol className="opening-stages">
      {rows.map(({ key, label }) => {
        const timing = timings?.[key];
        const state = timing?.endedAt !== undefined ? 'done' : active === key ? 'active' : 'pending';
        return <li key={key} data-opening-stage={key} data-state={state} aria-current={active === key ? 'step' : undefined}>
          <span className="opening-mark" aria-hidden="true">{state === 'active' ? <span className="spinner"/> : state === 'done' ? '✓' : '·'}</span>
          <span className="opening-label">{label}</span>
          <span className="opening-elapsed">{elapsed(timing, key)}</span>
        </li>;
      })}
    </ol>
    {detail && <p className="opening-detail">{detail}</p>}
  </div>;
}
