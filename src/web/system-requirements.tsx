import { useCallback, useEffect, useId, useState } from 'react';
import type { GitInstallProgress, GitInstallStatus, SystemRequirements } from '../shared.ts';
import { Icon } from './icons.tsx';
import { t } from './i18n.ts';
import './system-requirements.css';

export function useSystemRequirements(enabled: boolean, load: (signal: AbortSignal) => Promise<SystemRequirements>) {
  const [report, setReport] = useState<SystemRequirements | null>(null);
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false), [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    setBusy(true); setFailed(false);
    void load(controller.signal).then(value => {
      if (!value || typeof value.platform !== 'string' || !Array.isArray(value.checks) ||
        !['git', 'latexmk', 'synctex', 'tex-engine'].every(id => value.checks.some(check => check.id === id && typeof check.ok === 'boolean'))) throw new Error('Invalid requirements response');
      if (!controller.signal.aborted) setReport(value);
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); }).finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [enabled, load, attempt]);
  const recheck = useCallback(() => setAttempt(value => value + 1), []);
  return { report, busy, failed, recheck };
}
export type RequirementsState = ReturnType<typeof useSystemRequirements>;
const requirementsFailed = (report: SystemRequirements | null) => Boolean(report?.checks.some(check => check.failureReason));

export type RequiredTool = 'git' | 'latex';
export const missingTools = (state: RequirementsState): RequiredTool[] => (['git', 'latex'] as const).filter(tool =>
  state.failed || state.report?.checks.some(check => (tool === 'git' ? check.id === 'git' : check.id !== 'git') && !check.ok));

export function RequirementsBanner({ state, onOpen }: { state: RequirementsState; onOpen: (tool: RequiredTool) => void }) {
  const tools = missingTools(state);
  if (!tools.length) return null;
  return <div className="requirements-banner" role="status"><Icon name="info" size={18}/><span>{state.failed || requirementsFailed(state.report) ? t('Could not check the required tools.') : t('A few tools are needed before you can work on documents.')}</span>{tools.map(tool => <button type="button" key={tool} onClick={() => onOpen(tool)}>{tool === 'git' ? 'Git' : 'LaTeX'}<Icon name="chevronRight" size={12}/></button>)}</div>;
}

function formatMegabytes(bytes: number) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface GitRequirementActions {
  installGit?: (options?: { force?: boolean }) => Promise<void>;
  cancelGitInstall?: () => Promise<void>;
  switchGitSource?: (source: 'system' | 'managed') => Promise<void>;
  removeManagedGit?: () => Promise<void>;
  gitInstallStatus?: (signal: AbortSignal) => Promise<GitInstallStatus>;
}

export function ToolRequirement({ tool, state, online, showRecheck = true, installGit, cancelGitInstall, switchGitSource, removeManagedGit, gitInstallStatus }: { tool: RequiredTool; state: RequirementsState; online: boolean; showRecheck?: boolean } & GitRequirementActions) {
  const { report, busy, failed, recheck } = state;
  const radioId = useId();
  const [installing, setInstalling] = useState(false);
  const [serverInstalling, setServerInstalling] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [acting, setActing] = useState<'system' | 'managed' | 'remove' | null>(null);
  const [actionError, setActionError] = useState('');
  const [progress, setProgress] = useState<GitInstallProgress | null>(null);
  const checks = report?.checks.filter(check => tool === 'git' ? check.id === 'git' : check.id !== 'git');
  const ok = checks?.every(check => check.ok);
  const gitInfo = report?.gitInstall;
  useEffect(() => {
    setServerInstalling(Boolean(gitInfo?.installing));
  }, [report, gitInfo?.installing]);
  const checkFailed = failed || checks?.some(check => check.failureReason);
  const partial = tool === 'latex' && checks?.some(check => check.ok);
  const gitDownloading = tool === 'git' && (installing || serverInstalling);
  const controlsDisabled = busy || gitDownloading || acting !== null || !online;

  useEffect(() => {
    if (!gitDownloading || !gitInstallStatus) {
      if (!gitDownloading) {
        setProgress(null);
        setCanceling(false);
      }
      return;
    }
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    const poll = async () => {
      controller = new AbortController();
      try {
        const next = await gitInstallStatus(controller.signal);
        if (stopped) return;
        setProgress(next.progress ?? null);
        if (!next.installing && !installing) {
          setServerInstalling(false);
          recheck();
          return;
        }
      } catch { /* retry on next tick while install is active */ }
      if (!stopped) timer = setTimeout(() => void poll(), 250);
    };
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
      controller?.abort();
    };
  }, [gitDownloading, gitInstallStatus, installing, recheck]);

  const activeProgress = progress ?? gitInfo?.progress ?? null;
  const phaseLabel = activeProgress?.phase === 'extracting' ? t('Extracting Git…')
    : activeProgress?.phase === 'verifying' ? t('Verifying Git…')
    : t('Downloading Git…');
  const determinate = Boolean(activeProgress && activeProgress.phase === 'downloading' && activeProgress.total > 0);
  const downloaded = activeProgress?.downloaded ?? 0;
  const total = activeProgress?.total ?? 0;
  const percent = determinate ? Math.min(100, Math.round((downloaded / total) * 100)) : null;

  const platform = report?.platform;
  const installUrl = tool === 'git' ? 'https://git-scm.com/install/' + (platform === 'darwin' ? 'mac' : platform === 'win32' ? 'windows' : platform === 'linux' ? 'linux' : '')
    : platform === 'darwin' ? 'https://www.tug.org/mactex/mactex-download.html' : 'https://www.tug.org/texlive/acquire-netinstall.html';

  const status = !online ? 'unknown' : busy ? 'checking' : checkFailed ? 'unknown' : ok === true ? 'ready' : ok === false ? 'missing' : 'checking';
  const label = !online ? t('Offline') : busy ? t('Checking…') : checkFailed ? t('Check failed') : ok === true ? t('Ready') : ok === false ? partial ? t('Incomplete installation') : t('Not installed or unavailable') : t('Checking…');

  const isManagedActive = ok === true && gitInfo?.source === 'managed';
  const isSystemActive = ok === true && !isManagedActive;
  const managedInstalled = Boolean(gitInfo?.managedInstalled || isManagedActive);
  const systemAvailable = Boolean(gitInfo?.systemAvailable || isSystemActive);
  const managedSupported = Boolean(gitInfo?.supported && installGit);
  const hasBothSources = tool === 'git' && !checkFailed && report !== null && systemAvailable && managedInstalled;

  async function handleInstallGit(options?: { force?: boolean }) {
    if (!installGit || gitDownloading || acting) return;
    setInstalling(true);
    setCanceling(false);
    setActionError('');
    setProgress({ phase: 'downloading', downloaded: 0, total: 0 });
    try {
      await installGit(options);
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      const message = error instanceof Error ? error.message : '';
      if (code !== 'GIT_DOWNLOAD_CANCELED' && !/canceled/i.test(message)) {
        setActionError(message || t('Could not download Git. Check your connection and try again.'));
      }
    } finally {
      setInstalling(false);
      setCanceling(false);
    }
  }

  async function handleCancelInstall() {
    if (!cancelGitInstall || !gitDownloading || canceling) return;
    setCanceling(true);
    try {
      await cancelGitInstall();
    } catch {
      setCanceling(false);
    }
  }

  async function handleSwitchSource(source: 'system' | 'managed') {
    if (!switchGitSource || acting || gitDownloading) return;
    setActing(source);
    setActionError('');
    try {
      await switchGitSource(source);
    } catch (error) {
      setActionError(error instanceof Error && error.message ? error.message : t('Could not switch Git. Try again.'));
    } finally {
      setActing(null);
    }
  }

  async function handleRemoveManaged() {
    if (!removeManagedGit || acting || gitDownloading) return;
    setActing('remove');
    setActionError('');
    try {
      await removeManagedGit();
    } catch (error) {
      setActionError(error instanceof Error && error.message ? error.message : t('Could not remove lightweight Git. Try again.'));
    } finally {
      setActing(null);
    }
  }

  if (tool === 'latex') {
    if (status === 'ready' && !showRecheck) return null;
    return <div className="tool-requirement">
      <section className="requirement-row" aria-label="LaTeX">
        <div className="requirement-copy">
          <div className="requirement-heading">
            <h3>{t('PDF compilation')}</h3>
            {status !== 'ready' && <span className={'requirement-status ' + status} role="status" aria-live="polite">{status === 'checking' ? <span className="spinner" aria-hidden="true"/> : <Icon name="alert" size={12}/>} {label}</span>}
          </div>
        </div>
        {ok === false && !checkFailed && !busy && online && <div className="requirement-actions">
          <a className="requirement-install" href={installUrl} target="_blank" rel="noopener noreferrer">{platform === 'darwin' ? t('Install MacTeX') : t('Install TeX Live')}<Icon name="external" size={13}/></a>
        </div>}
      </section>
      {showRecheck && <button type="button" className="button secondary requirements-recheck" disabled={busy || !online} onClick={state.recheck}>{busy ? <span className="spinner" aria-hidden="true"/> : <Icon name="refresh" size={15}/>} {t('Check again')}</button>}
    </div>;
  }

  const systemPath = gitInfo?.systemPath || (isSystemActive ? gitInfo?.activePath : undefined);
  const systemVersion = gitInfo?.systemVersion || (isSystemActive ? gitInfo?.activeVersion : undefined);
  const systemDetail = [systemVersion, systemPath].filter(Boolean).join(' · ');
  const managedDetail = [gitInfo?.version, t('Installed for Papilot')].filter(Boolean).join(' · ');
  const singleRowDetail = !hasBothSources && !checkFailed && ok === true
    ? (isManagedActive
      ? [t('Lightweight Git'), managedDetail].filter(Boolean).join(' · ')
      : [t('System Git'), systemDetail].filter(Boolean).join(' · '))
    : '';
  const singleRowTitle = !hasBothSources && ok === true ? (isManagedActive ? gitInfo?.activePath : systemPath) : undefined;
  const radioName = `${radioId}-git-source`;
  const systemRadioId = `${radioId}-system`;
  const managedRadioId = `${radioId}-managed`;

  return <div className="tool-requirement git-panel">
    <section className="requirement-row git-panel-header" aria-label="Git">
      <div className="requirement-copy">
        <div className="requirement-heading">
          <h3>{t('Git installation')}</h3>
          {status !== 'ready' && <span className={'requirement-status ' + status} role="status" aria-live="polite">{status === 'checking' ? <span className="spinner" aria-hidden="true"/> : <Icon name="alert" size={12}/>} {label}</span>}
        </div>
        {singleRowDetail && <p className="git-single-meta" title={singleRowTitle}>{singleRowDetail}</p>}
      </div>
      {showRecheck && <button type="button" className="icon-button requirement-refresh" aria-label={t('Check again')} title={t('Check again')} disabled={controlsDisabled} onClick={state.recheck}>{busy ? <span className="spinner" aria-hidden="true"/> : <Icon name="refresh" size={15}/>}</button>}
    </section>

    {gitDownloading ? (
      <div className="git-download-box">
        <div className="git-download-header">
          <strong>{gitInfo?.version ? `${t('Lightweight Git')} (${gitInfo.version})` : t('Lightweight Git')}</strong>
          {cancelGitInstall && activeProgress?.phase !== 'extracting' && activeProgress?.phase !== 'verifying' && (
            <button type="button" className="button ghost compact git-cancel-button" aria-label={t('Cancel Git download')} disabled={canceling} onClick={() => void handleCancelInstall()}>
              {t('Cancel')}
            </button>
          )}
        </div>
        <progress
          className="requirement-progress-bar"
          aria-label={t('Download progress')}
          max={determinate ? total : undefined}
          value={determinate ? Math.min(downloaded, total) : undefined}
        />
        <div className="requirement-progress-meta">
          <span>{determinate ? `${formatMegabytes(downloaded)} / ${formatMegabytes(total)}` : activeProgress?.phase === 'downloading' && downloaded > 0 ? formatMegabytes(downloaded) : phaseLabel}</span>
          {percent !== null && <span>{percent}%</span>}
        </div>
      </div>
    ) : hasBothSources ? (
      <fieldset className="git-sources">
        <legend className="visually-hidden">{t('Git source')}</legend>
        <div className={'git-source-item' + (isSystemActive ? ' is-active' : '')}>
          <label className="git-source-label" htmlFor={systemRadioId}>
            <input
              id={systemRadioId}
              className="git-source-radio"
              type="radio"
              name={radioName}
              value="system"
              checked={isSystemActive}
              disabled={controlsDisabled || !switchGitSource}
              onChange={() => { if (!isSystemActive) void handleSwitchSource('system'); }}
            />
            <span className="git-source-copy">
              <span className="git-source-title">
                <strong>{t('System Git')}</strong>
                {acting === 'system' && <span className="spinner" aria-hidden="true"/>}
              </span>
              {systemDetail && <span className="git-source-meta" title={systemPath}>{systemDetail}</span>}
            </span>
          </label>
        </div>
        <div className={'git-source-item' + (isManagedActive ? ' is-active' : '')}>
          <label className="git-source-label" htmlFor={managedRadioId}>
            <input
              id={managedRadioId}
              className="git-source-radio"
              type="radio"
              name={radioName}
              value="managed"
              checked={isManagedActive}
              disabled={controlsDisabled || !switchGitSource}
              onChange={() => { if (!isManagedActive) void handleSwitchSource('managed'); }}
            />
            <span className="git-source-copy">
              <span className="git-source-title">
                <strong>{t('Lightweight Git')}</strong>
                {acting === 'managed' && <span className="spinner" aria-hidden="true"/>}
              </span>
              <span className="git-source-meta" title={isManagedActive ? gitInfo?.activePath : undefined}>{managedDetail}</span>
            </span>
          </label>
          {removeManagedGit && online && (
            <button type="button" className="button ghost compact git-remove-button" aria-label={t('Remove lightweight Git')} disabled={controlsDisabled} onClick={() => void handleRemoveManaged()}>
              {acting === 'remove' ? t('Removing Git…') : t('Remove')}
            </button>
          )}
        </div>
      </fieldset>
    ) : isSystemActive && !managedInstalled ? (
      managedSupported && !busy && online ? (
        <div className="git-quiet-actions">
          <button type="button" className="git-quiet-link" disabled={controlsDisabled} onClick={() => void handleInstallGit({ force: true })}>
            {t('Download lightweight Git')}
          </button>
        </div>
      ) : null
    ) : isManagedActive && !systemAvailable ? (
      !busy && online ? (
        <div className="git-quiet-actions">
          <a className="requirement-install" href={installUrl} target="_blank" rel="noopener noreferrer">{t('Install Git')}<Icon name="external" size={12}/></a>
          {removeManagedGit && (
            <button type="button" className="git-quiet-link is-danger" disabled={controlsDisabled} onClick={() => void handleRemoveManaged()}>
              {acting === 'remove' ? t('Removing Git…') : t('Remove lightweight Git')}
            </button>
          )}
        </div>
      ) : null
    ) : ok === false && !checkFailed && !busy && online ? (
      <div className="git-missing-actions">
        {managedSupported && (
          <button type="button" className="button primary compact" disabled={controlsDisabled} onClick={() => void handleInstallGit()}>
            {t('Download lightweight Git')}
          </button>
        )}
        <a className="requirement-install" href={installUrl} target="_blank" rel="noopener noreferrer">{t('Install Git')}<Icon name="external" size={13}/></a>
      </div>
    ) : null}

    {actionError && <p className="requirement-error" role="alert">{actionError}</p>}
  </div>;
}
