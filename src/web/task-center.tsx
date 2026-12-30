import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { TaskCenterSnapshot, TaskCenterTask } from '../shared.ts';
import type { ApiMethod } from './api.ts';
import { Icon } from './icons.tsx';
import { t, tn } from './i18n.ts';
import { ErrorReportView } from '../../engine/src/web/ErrorReport.tsx';
import { buildErrorReport } from '../../engine/src/core/error-report.ts';
import './task-center.css';

type Api = <T = any>(route: string, body?: unknown, signal?: AbortSignal, wait?: number, priority?: RequestPriority, method?: ApiMethod) => Promise<T>;
type ProjectName = { id: string; name: string };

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

function stageLabel(task: TaskCenterTask) {
  switch (task.stage) {
    case 'preparing': return t('Preparing');
    case 'queued': return t('Queued for compiler');
    case 'compiling': return t('Compiling');
    case 'tex': return task.progress && task.progress.pass > 0 ? t('TeX pass {pass}', { pass: task.progress.pass }) : t('TeX');
    case 'bibliography': return t('Bibliography');
    case 'pdf': return t('PDF output');
    case 'converting': return t('Converting');
    case 'rendering': return t('Rendering the diff');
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
      : status === 'failed' ? t('Failed') : t('Finished');
}

function failureFor(task: TaskCenterTask) {
  if (task.errorReport) return task.errorReport;
  if (!task.error) return undefined;
  const comparison = task.type === 'compare';
  const conversion = task.type === 'convert';
  return buildErrorReport({
    operation: comparison ? 'PDF comparison failed' : conversion ? 'HTML conversion failed' : 'Compilation failed',
    message: task.error,
    step: comparison ? 'PDF comparison' : conversion ? 'HTML conversion' : 'Compile',
  });
}

function displayText(template: string, file: string) {
  return template.replace(/\{file\}/g, file);
}

function errorReason(reason: unknown) {
  return reason instanceof Error ? reason.message : String(reason);
}

export function TaskCenterIndicator({ api, projects, onOpen }: {
  api: Api;
  projects: readonly ProjectName[];
  onOpen: (task: TaskCenterTask) => void;
}) {
  const [snapshot, setSnapshot] = useState<TaskCenterSnapshot>({ tasks: [], active: 0 });
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<{ top: number; left: number; width: number; maxHeight: number } | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [pending, setPending] = useState('');
  const [now, setNow] = useState(() => Date.now());
  const request = useRef(0);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    const current = ++request.current;
    try {
      const next = await api<TaskCenterSnapshot>('/task-center');
      if (current !== request.current) return;
      setSnapshot({ tasks: Array.isArray(next?.tasks) ? next.tasks : [], active: Number(next?.active) || 0 });
      setLoadError('');
      setLoaded(true);
    } catch (reason) {
      if (current !== request.current) return;
      setLoadError(errorReason(reason));
      setLoaded(true);
    }
  }, [api]);

  useEffect(() => {
    void load();
    const refresh = () => void load();
    window.addEventListener('papilot:task-center', refresh);
    // EventSource pushes changes; polling keeps the indicator current when SSE
    // is unavailable (for example behind a buffering proxy).
    const timer = setInterval(() => { if (!document.hidden) void load(); }, 1500);
    return () => { request.current++; window.removeEventListener('papilot:task-center', refresh); clearInterval(timer); };
  }, [load]);

  const running = useMemo(() => snapshot.tasks.filter(isActive), [snapshot.tasks]);
  const failed = useMemo(() => snapshot.tasks.filter(task => task.status === 'failed'), [snapshot.tasks]);
  const backgroundDone = useMemo(() => snapshot.tasks.filter(task => task.background && task.status === 'succeeded').slice(0, 5), [snapshot.tasks]);
  const visible = useMemo(() => [...running, ...failed, ...backgroundDone], [running, failed, backgroundDone]);
  // Background successes stay in the dropdown without adding a badge.
  const count = running.length + failed.length;
  const projectNames = useMemo(() => new Map(projects.map(project => [project.id, project.name])), [projects]);

  useEffect(() => {
    if (!running.length) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [running.length]);

  useEffect(() => {
    setExpanded(previous => {
      if (!previous.size) return previous;
      const keep = new Set(failed.map(task => task.id));
      const next = new Set([...previous].filter(id => keep.has(id)));
      return next.size === previous.size ? previous : next;
    });
  }, [failed]);

  const updatePosition = useCallback(() => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect || typeof window === 'undefined') return;
    const width = Math.min(420, Math.max(260, window.innerWidth - 16));
    const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8));
    const top = Math.max(8, Math.min(rect.bottom + 6, window.innerHeight - 180));
    setPosition({ top, left, width, maxHeight: Math.max(160, window.innerHeight - top - 8) });
  }, []);

  useLayoutEffect(() => {
    if (!open) { setPosition(null); return; }
    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => { window.removeEventListener('resize', updatePosition); window.removeEventListener('scroll', updatePosition, true); };
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open || !position) return;
    popoverRef.current?.focus({ preventScroll: true });
  }, [open, position]);

  useEffect(() => {
    if (!open) return;
    const pointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', pointer, true);
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('pointerdown', pointer, true); document.removeEventListener('keydown', key); };
  }, [open]);

  const toggle = (id: string) => setExpanded(previous => {
    const next = new Set(previous);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const close = (refocus = false) => {
    setOpen(false);
    if (refocus) triggerRef.current?.focus({ preventScroll: true });
  };

  const applySnapshot = (next: TaskCenterSnapshot) => {
    setSnapshot({ tasks: Array.isArray(next.tasks) ? next.tasks : [], active: Number(next.active) || 0 });
    setLoaded(true);
  };

  async function dismissTask(task: TaskCenterTask) {
    if (pending) return;
    setPending(task.id);
    setActionError('');
    try {
      request.current++;
      const next = await api<TaskCenterSnapshot & { dismissed?: boolean }>(`/task-center/${encodeURIComponent(task.id)}/dismiss`, {});
      applySnapshot(next);
    } catch (reason) {
      setActionError(t('Could not dismiss the task.') + ' ' + errorReason(reason));
    } finally {
      setPending('');
    }
  }

  async function clearFailed() {
    if (pending) return;
    setPending('clear');
    setActionError('');
    try {
      request.current++;
      const next = await api<TaskCenterSnapshot & { cleared?: number }>('/task-center/clear-failed', {});
      applySnapshot(next);
    } catch (reason) {
      setActionError(t('Could not clear failed tasks.') + ' ' + errorReason(reason));
    } finally {
      setPending('');
    }
  }

  async function retryTask(task: TaskCenterTask) {
    if (pending || !task.projectId) return;
    setPending(task.id);
    setActionError('');
    try {
      const projectId = encodeURIComponent(task.projectId);
      if (task.type === 'convert') {
        await api(`/projects/${projectId}/manuscript/html?${new URLSearchParams({ document: task.document, retry: '1' })}`);
      } else if (task.type === 'compare') {
        await api(`/projects/${projectId}/changes/retry`, {});
      } else {
        await api(`/projects/${projectId}/manuscript?${new URLSearchParams({ document: task.document })}`, {});
      }
      request.current++;
      const next = await api<TaskCenterSnapshot & { dismissed?: boolean }>(`/task-center/${encodeURIComponent(task.id)}/dismiss`, {});
      applySnapshot(next);
    } catch (reason) {
      setActionError(t('Could not retry the task.') + ' ' + errorReason(reason));
    } finally {
      setPending('');
    }
  }

  const triggerLabel = count
    ? t('Task center: {running} running, {failed} failed', { running: running.length, failed: failed.length })
    : t('Task center');

  return <>
    <button
      ref={triggerRef}
      type="button"
      className={'icon-button task-center-trigger' + (failed.length ? ' has-failed' : running.length ? ' has-active' : '')}
      aria-label={triggerLabel}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-controls="task-center-popover"
      title={t('Task center')}
      onClick={() => setOpen(value => !value)}
    >
      <Icon name="activity" size={16}/>
      {count > 0 && <span className="task-center-badge" aria-hidden="true">{count > 99 ? '99+' : count}</span>}
    </button>
    {open && position && createPortal(
      <div
        ref={popoverRef}
        id="task-center-popover"
        className="task-center-popover"
        role="dialog"
        aria-label={t('Task center')}
        tabIndex={-1}
        style={{ top: position.top, left: position.left, width: position.width, maxHeight: position.maxHeight }}
      >
        <header className="task-center-popover-head">
          <div className="task-center-popover-title">
            <span className="task-center-mark" aria-hidden="true"><Icon name="activity" size={15}/></span>
            <div>
              <strong>{t('Task center')}</strong>
              <span>{tn(running.length, '{n} active task', '{n} active tasks')} · {t('{n} failed', { n: failed.length })}</span>
            </div>
          </div>
          <div className="task-center-popover-actions">
            {failed.length > 0 && <button type="button" className="button secondary compact task-center-clear" disabled={pending === 'clear'} title={t('Clear all failed tasks')} onClick={() => void clearFailed()}>{pending === 'clear' ? <span className="spinner"/> : t('Clear all')}</button>}
            <button type="button" className="icon-button" aria-label={t('Close')} title={t('Close')} onClick={() => close(true)}><Icon name="close" size={14}/></button>
          </div>
        </header>
        {loadError && <div className="task-center-popover-error" role="alert"><Icon name="alert" size={14}/><span>{t('Could not load tasks.')} {loadError}</span></div>}
        {actionError && <div className="task-center-popover-error" role="alert"><Icon name="alert" size={14}/><span>{actionError}</span></div>}
        {!loaded && !loadError
          ? <div className="task-center-empty" role="status"><span className="spinner"/><p>{t('Loading tasks…')}</p></div>
          : !visible.length
            ? <div className="task-center-empty" role="status">
                <span className="task-center-empty-icon" aria-hidden="true"><Icon name="log" size={20}/></span>
                <p>{t('No running or failed tasks.')}</p>
              </div>
            : <div className="task-center-entries">
                {visible.map(task => {
                  const active = isActive(task);
                  const isFailed = task.status === 'failed';
                  const projectName = task.projectId ? projectNames.get(task.projectId) || task.projectId : '—';
                  const duration = task.durationMs ?? Math.max(0, (task.finishedAt ?? (active ? now : task.startedAt)) - task.startedAt);
                  const failure = isFailed ? failureFor(task) : undefined;
                  const detailsOpen = expanded.has(task.id);
                  const detailsId = 'task-center-details-' + task.id;
                  const retryable = Boolean(task.projectId);
                  const file = failure?.file || task.document;
                  return <article key={task.id} className={'task-center-entry is-' + task.status} data-task-id={task.id} data-status={task.status} data-type={task.type}>
                    <div className="task-center-entry-head">
                      <span className={'task-center-status is-' + task.status} aria-hidden="true">{active ? <span className="spinner"/> : isFailed ? <Icon name="alert" size={13}/> : <Icon name="check" size={13}/>}</span>
                      <div className="task-center-entry-info">
                        <div className="task-center-entry-top">
                          <strong className="task-center-doc" title={task.document}>{task.document}</strong>
                          <span className={'task-center-type is-' + task.type} title={task.background ? t('Background precompilation') : undefined}>{typeLabel(task.type)}{task.background ? ` · ${t('Background precompilation')}` : ''}</span>
                        </div>
                        <div className="task-center-entry-project" title={projectName}>{projectName}</div>
                        <div className="task-center-entry-meta" role={active ? 'status' : undefined}>
                          <span className="task-center-stage">{active ? stageLabel(task) : statusLabel(task.status)}</span>
                          {active && task.progress && <span className="task-center-pages">{task.progress.total !== null ? `${task.progress.pages}/${task.progress.total}` : tn(task.progress.pages, '{n} page', '{n} pages')}</span>}
                          <span className="task-center-duration" title={t('Duration')}>{formatDuration(duration)}</span>
                        </div>
                      </div>
                    </div>
                    {isFailed && <>
                      <div className="task-center-failure">
                        <p className="task-center-cause">{failure ? displayText(failure.message, file) : task.error || t('Failed')}</p>
                        {failure && <p className="task-center-next"><span>{t('Next step')}</span> {displayText(failure.next, file)}</p>}
                      </div>
                      {detailsOpen && failure && <div id={detailsId} className="task-center-details"><ErrorReportView report={failure} compact alert={false}/></div>}
                      <div className="task-center-entry-actions">
                        {retryable && <button type="button" className="button secondary compact" disabled={pending === task.id} onClick={() => void retryTask(task)}>{pending === task.id ? <><span className="spinner"/>{t('Retrying…')}</> : <><Icon name="refresh" size={13}/>{t('Retry')}</>}</button>}
                        {task.projectId && <button type="button" className="button secondary compact" disabled={pending === task.id} onClick={() => { setOpen(false); onOpen(task); }}><Icon name="paper" size={13}/>{t('Open')}</button>}
                        {failure && <button type="button" className="button secondary compact" aria-expanded={detailsOpen} aria-controls={detailsId} onClick={() => toggle(task.id)}>{detailsOpen ? t('Hide details') : t('View details')}</button>}
                        <button type="button" className="icon-button task-center-dismiss" disabled={pending === task.id} aria-label={t('Dismiss')} title={t('Dismiss')} onClick={() => void dismissTask(task)}>{pending === task.id ? <span className="spinner"/> : <Icon name="close" size={14}/>}</button>
                      </div>
                    </>}
                    {!active && !isFailed && <div className="task-center-entry-actions">
                      <button type="button" className="icon-button task-center-dismiss" disabled={pending === task.id} aria-label={t('Dismiss')} title={t('Dismiss')} onClick={() => void dismissTask(task)}>{pending === task.id ? <span className="spinner"/> : <Icon name="close" size={14}/>}</button>
                    </div>}
                  </article>;
                })}
              </div>}
      </div>,
      document.body,
    )}
  </>;
}
