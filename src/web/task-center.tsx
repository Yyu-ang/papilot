import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TaskCenterSnapshot, TaskCenterTask } from '../shared.ts';
import type { ApiMethod } from './api.ts';
import { Icon } from './icons.tsx';
import { t, tn } from './i18n.ts';
import { ErrorReportView } from '../../engine/src/web/ErrorReport.tsx';
import { buildErrorReport } from '../../engine/src/core/error-report.ts';
import './task-center.css';

type Api = <T = any>(route: string, body?: unknown, signal?: AbortSignal, wait?: number, priority?: RequestPriority, method?: ApiMethod) => Promise<T>;

const isActive = (task: TaskCenterTask) => task.status === 'queued' || task.status === 'running';

function formatDuration(ms: number) {
  if (!Number.isFinite(ms) || ms < 0) return '0s';
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s`;
  const minutes = Math.floor(seconds / 60), rest = Math.round(seconds % 60);
  if (minutes < 60) return `${minutes}m ${rest}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function formatClock(at: number) {
  try {
    return new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(at));
  } catch {
    return new Date(at).toLocaleTimeString();
  }
}

function stageLabel(task: TaskCenterTask) {
  switch (task.stage) {
    case 'preparing': return t('Preparing');
    case 'queued': return t('Queued for compiler');
    case 'compiling': return t('Compiling');
    case 'tex': return task.progress && task.progress.pass > 0 ? t('TeX pass {pass}', { pass: task.progress.pass }) : t('TeX');
    case 'bibliography': return t('Bibliography');
    case 'pdf': return t('PDF output');
    case 'converting': return t('Converting');
    case 'finalizing': return t('Full-quality build');
    case 'done': return t('Finished');
    case 'failed': return t('Failed');
    case 'cancelled': return t('Cancelled');
  }
}

function typeLabel(type: TaskCenterTask['type']) {
  return type === 'compile' ? t('Compile') : type === 'preview' ? t('Preview') : type === 'compare' ? t('PDF comparison') : t('Convert');
}

function statusLabel(status: TaskCenterTask['status']) {
  return status === 'queued' ? t('Queued')
    : status === 'running' ? t('Running')
      : status === 'succeeded' ? t('Succeeded')
        : status === 'failed' ? t('Failed') : t('Cancelled');
}

function logLevelLabel(level: TaskCenterTask['logs'][number]['level']) {
  return level === 'error' ? t('Error') : level === 'warning' ? t('Warning') : t('Info');
}

export function TaskCenter({ api }: { api: Api }) {
  const [snapshot, setSnapshot] = useState<TaskCenterSnapshot>({ tasks: [], active: 0 });
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<'all' | 'active' | 'finished'>('all');
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [now, setNow] = useState(() => Date.now());
  const request = useRef(0);

  const load = useCallback(async () => {
    const current = ++request.current;
    try {
      const next = await api<TaskCenterSnapshot>('/task-center');
      if (current !== request.current) return;
      setSnapshot(next);
      setError('');
      setLoaded(true);
    } catch (reason) {
      if (current !== request.current) return;
      setError(reason instanceof Error ? reason.message : String(reason));
      setLoaded(true);
    }
  }, [api]);

  useEffect(() => {
    void load();
    const refresh = () => void load();
    window.addEventListener('papilot:task-center', refresh);
    // EventSource pushes changes; polling keeps the panel current when SSE is
    // unavailable (for example behind a buffering proxy).
    const timer = setInterval(() => { if (!document.hidden) void load(); }, 1500);
    return () => { request.current++; window.removeEventListener('papilot:task-center', refresh); clearInterval(timer); };
  }, [load]);

  const hasActive = snapshot.tasks.some(isActive);
  useEffect(() => {
    if (!hasActive) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [hasActive]);

  const counts = useMemo(() => ({
    active: snapshot.tasks.filter(isActive).length,
    succeeded: snapshot.tasks.filter(task => task.status === 'succeeded').length,
    failed: snapshot.tasks.filter(task => task.status === 'failed').length,
  }), [snapshot.tasks]);

  const tasks = useMemo(() => snapshot.tasks.filter(task =>
    filter === 'all' ? true : filter === 'active' ? isActive(task) : !isActive(task),
  ), [snapshot.tasks, filter]);

  const toggle = (id: string) => setExpanded(previous => {
    const next = new Set(previous);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  return <section className="task-center-page" aria-label={t('Task center')}>
    <header className="task-center-head">
      <div className="task-center-title">
        <span className="task-center-mark" aria-hidden="true"><Icon name="activity" size={20}/></span>
        <div>
          <h2>{t('Task center')}</h2>
          <p>{t('Compile, preview, and conversion tasks across documents.')}</p>
        </div>
      </div>
      <button type="button" className="icon-button task-center-refresh" aria-label={t('Refresh tasks')} title={t('Refresh tasks')} onClick={() => void load()}><Icon name="refresh" size={16}/></button>
    </header>

    <div className="task-center-summary">
      <div className="task-center-stats" role="status">
        <span className={'task-center-stat is-active' + (counts.active ? ' has-active' : '')}><i className="task-center-dot" aria-hidden="true"/>{tn(counts.active, '{n} active task', '{n} active tasks')}</span>
        <span className="task-center-stat is-succeeded">{t('{n} succeeded', { n: counts.succeeded })}</span>
        <span className="task-center-stat is-failed">{t('{n} failed', { n: counts.failed })}</span>
      </div>
      <div className="task-center-filters" role="group" aria-label={t('Filter tasks')}>
        {(['all', 'active', 'finished'] as const).map(value =>
          <button key={value} type="button" className={'task-center-filter' + (filter === value ? ' active' : '')} aria-pressed={filter === value} onClick={() => setFilter(value)}>
            {value === 'all' ? t('All') : value === 'active' ? t('Active') : t('Finished')}
          </button>)}
      </div>
    </div>

    {error && <div className="task-center-error" role="alert"><Icon name="alert" size={15}/><span>{t('Could not load tasks.')} {error}</span></div>}

    {!loaded && !error
      ? <div className="task-center-empty" role="status"><span className="spinner"/><p>{t('Loading tasks…')}</p></div>
      : !tasks.length
        ? <div className="task-center-empty" role="status">
            <span className="task-center-empty-icon" aria-hidden="true"><Icon name="log" size={22}/></span>
            <p>{filter === 'all' ? t('No compile, preview, or conversion tasks yet.') : t('No tasks match this filter.')}</p>
          </div>
        : <div className="task-center-list">
            {tasks.map(task => {
              const active = isActive(task);
              const open = expanded.has(task.id);
              const duration = task.durationMs ?? Math.max(0, (task.finishedAt ?? (active ? now : task.startedAt)) - task.startedAt);
              const logId = 'task-center-log-' + task.id;
              const failure = task.errorReport ?? (task.error ? buildErrorReport({
                operation: task.type === 'compare' ? 'PDF comparison failed' : task.type === 'compile' || task.type === 'preview' ? 'Compilation failed' : 'HTML conversion failed',
                message: task.error,
                step: task.type === 'convert' ? 'HTML conversion' : task.type === 'compile' || task.type === 'preview' ? 'Compile' : 'PDF comparison',
              }) : undefined);
              return <article key={task.id} className={'task-center-card' + (open ? ' open' : '')} data-status={task.status} data-type={task.type}>
                <button type="button" className="task-center-card-head" aria-expanded={open} aria-controls={logId} onClick={() => toggle(task.id)}>
                  <span className={'task-center-status is-' + task.status} aria-hidden="true">{active ? <span className="spinner"/> : <i/>}</span>
                  <span className="task-center-doc" title={task.document}>{task.document}</span>
                  <span className="task-center-badges">
                    <span className={'task-center-badge is-type-' + task.type}>{typeLabel(task.type)}</span>
                    <span className={'task-center-badge is-status-' + task.status}>{statusLabel(task.status)}</span>
                  </span>
                  <span className="task-center-stage">
                    <span>{stageLabel(task)}</span>
                    {task.progress && <em>{tn(task.progress.pages, '{n} page', '{n} pages')}</em>}
                  </span>
                  <span className="task-center-duration" title={t('Duration')}>{formatDuration(duration)}</span>
                  <span className="task-center-chevron" aria-hidden="true"><Icon name={open ? 'chevronUp' : 'chevronDown'} size={14}/></span>
                </button>
                {open && <div id={logId} className="task-center-details">
                  <dl className="task-center-meta">
                    <div><dt>{t('Type')}</dt><dd>{typeLabel(task.type)}</dd></div>
                    <div><dt>{t('Stage')}</dt><dd>{stageLabel(task)}</dd></div>
                    <div><dt>{t('Started')}</dt><dd>{formatClock(task.startedAt)}</dd></div>
                    <div><dt>{t('Finished')}</dt><dd>{task.finishedAt ? formatClock(task.finishedAt) : '—'}</dd></div>
                    <div><dt>{t('Duration')}</dt><dd>{formatDuration(duration)}</dd></div>
                  </dl>
                  {failure && <div className="task-center-task-error"><ErrorReportView report={failure} compact /></div>}
                  <div className="task-center-log-head">
                    <span>{t('Diagnostic log')}</span>
                    <span className="task-center-log-note">{t('Local paths, credentials, and document text are removed.')}</span>
                  </div>
                  {task.logs.length
                    ? <ol className="task-center-log">
                        {task.logs.map((entry, index) => <li key={index} className={'is-' + entry.level}>
                          <time>{formatClock(entry.at)}</time>
                          <span className="task-center-log-level">{logLevelLabel(entry.level)}</span>
                          <span className="task-center-log-message">{entry.message}</span>
                        </li>)}
                      </ol>
                    : <p className="task-center-log-empty">{t('No diagnostic log entries.')}</p>}
                </div>}
              </article>;
            })}
          </div>}
  </section>;
}
