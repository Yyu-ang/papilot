import { useEffect, useId, useRef, useState } from 'react';
import type { AgentId, AgentSettingsChange, ConnectState, GitInstallProgress, LatexInstallation, RuntimeStatus, TypstInstallation, WriterAuth } from '../shared.ts';
import {
  PRESETS,
  PRESET_IDS,
  activePresetForMode,
  type Appearance,
  type ColorMode,
  type PresetId,
} from './appearance.ts';
import { agentLabel } from './agent-choice.ts';
import { agentSetup } from './agent-setup.ts';
import { BrandIcon } from './brand-icon.tsx';
import { ChipSelect } from './chip-select.tsx';
import { canUseBrowserClerk, useConnectAuth } from './connect/provider.tsx';
import { useCustomThemes } from './custom-themes.ts';
import { Icon } from './icons.tsx';
import { LANGUAGES, browserLanguage, errorText, setLanguage, t, tn, useLanguage, type LanguageChoice } from './i18n.ts';
import {
  groupOnboardingAgents,
  isOnboardingAgentReady,
  onboardingAgentState,
  type OnboardingAgentState,
} from './onboarding.ts';
import { PapilotMark } from './papilot-mark.tsx';
import type { GitRequirementActions, RequirementsState } from './system-requirements.tsx';
import type { Theme } from './theme.tsx';
import { FlatThemeSwatch } from './theme-dialogs.tsx';
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup, WizardSteps } from './wizard.tsx';
import { WriterSetup } from './writer-setup.tsx';
import './onboarding-wizard.css';

export interface OnboardingWizardProps extends GitRequirementActions {
  online: boolean;
  hosted: boolean;
  isPlayground: boolean;
  manualReopen: boolean;
  hasProjects: boolean;
  connect?: ConnectState;
  requirements: RequirementsState;
  runtimes: Partial<Record<AgentId, RuntimeStatus>>;
  allowedAgents?: AgentId[];
  theme: Theme;
  onTheme: (theme: Theme) => void;
  resolvedTheme: ColorMode;
  appearance: Appearance;
  onAppearance: (appearance: Appearance) => void;
  writer?: <T = WriterAuth>(route: string, body?: unknown) => Promise<T>;
  loadLatex?: (signal: AbortSignal) => Promise<LatexInstallation | null>;
  loadTypst?: (signal: AbortSignal) => Promise<TypstInstallation | null>;
  refreshAgent?: (id: AgentId) => Promise<void>;
  agentSettings?: (change: AgentSettingsChange) => Promise<void>;
  onOpenSettingsPage: (page: 'agents' | 'git' | 'latex' | 'connect') => void;
  onFinish: () => void;
  onCancel?: () => void;
}

function presetLabel(id: string): string {
  if (id === 'papilot') return 'Papilot';
  if (id === 'paper') return t('Paper');
  if (id === 'slate') return t('Slate');
  return id.charAt(0).toUpperCase() + id.slice(1);
}

function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function agentShellCommand(id: AgentId): string {
  const isDesktop = typeof window !== 'undefined' && Boolean(window.papilotDesktop);
  const commands: Partial<Record<AgentId, string>> = {
    codex: isDesktop ? 'codex login' : 'papilot codex login',
    claude: 'claude auth login',
    copilot: 'copilot login',
    grok: 'grok login',
    antigravity: 'agy',
    kimi: 'kimi login',
    zcode: 'zcode login',
    deepseek: 'dsh web',
    qwen: 'qwen',
    opencode: 'opencode auth login',
    qoder: 'qoder login',
    codebuddy: 'codebuddy',
  };
  return commands[id] || '';
}

function agentRowDetail(id: AgentId, state: OnboardingAgentState, runtime?: RuntimeStatus): string {
  if (state === 'ready' || state === 'limited') {
    const models = runtime?.models || [];
    const defaultModel = models.find(model => model.isDefault)?.name || models[0]?.name;
    const countLabel = models.length ? tn(models.length, '{n} model', '{n} models') : '';
    return [defaultModel, countLabel].filter(Boolean).join(' / ') || t('Connected');
  }
  if (state === 'off') return '';
  if (state === 'unchecked') return t('Sign-in not checked');
  if (id === 'papilot') {
    return t('Built into Papilot. Sign in with ChatGPT or GitHub Copilot, or paste an API key.');
  }
  if (state === 'signin') return t('Installed locally. Sign in to connect.');
  if (state === 'missing') return t('Not detected on this computer.');
  if (state === 'connecting') return t('Checking…');
  if (state === 'attention') return runtime?.error ? errorText(runtime.error) : t('Needs attention in Settings.');
  return '';
}

function CopyCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);

  async function copy() {
    let ok = false;
    try {
      await navigator.clipboard.writeText(command);
      ok = true;
    } catch {
      const area = document.createElement('textarea');
      area.value = command;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.append(area);
      area.select();
      try { ok = document.execCommand('copy'); } finally { area.remove(); }
    }
    setCopied(ok);
  }

  return (
    <div className="onboarding-command">
      <div className="onboarding-command-code">
        <span className="onboarding-command-prompt" aria-hidden="true">$</span>
        <code>{command}</code>
      </div>
      <button type="button" className="button secondary compact" onClick={() => void copy()}>
        <Icon name={copied ? 'check' : 'copy'} size={12} />
        <span>{copied ? t('Copied') : t('Copy')}</span>
      </button>
    </div>
  );
}

export function OnboardingWizard({
  online,
  hosted,
  isPlayground,
  manualReopen,
  hasProjects,
  connect,
  requirements,
  runtimes,
  allowedAgents,
  theme,
  onTheme,
  resolvedTheme,
  appearance,
  onAppearance,
  writer,
  loadLatex,
  loadTypst,
  refreshAgent,
  agentSettings,
  installGit,
  cancelGitInstall,
  gitInstallStatus,
  onOpenSettingsPage,
  onFinish,
  onCancel,
}: OnboardingWizardProps) {
  const idPrefix = useId();
  const connectAuth = useConnectAuth();
  const { choice: languageChoice } = useLanguage();

  const showConnectSection = Boolean(!hosted && !isPlayground && connect?.enabled);
  const remoteDeviceSession = Boolean(connect?.remote && !canUseBrowserClerk(connect.clerkPublishableKey));
  const connectSignedIn = Boolean(remoteDeviceSession || (connectAuth.signedIn && connectAuth.user));
  const connectAccount = connectAuth.signedIn && connectAuth.user
    ? (connectAuth.user.email || connectAuth.user.name)
    : (remoteDeviceSession ? connect?.label : undefined);
  const connectBusy = Boolean(connectAuth.configured && !connectAuth.loaded);

  // Multi-step wizard progression: 0 = Environment, 1 = Agents, 2 = Preferences.
  const [step, setStep] = useState<0 | 1 | 2>(0);
  const [allowNoAgent, setAllowNoAgent] = useState(false);

  // Agent setup modal dialog state (opened via WizardPopup so checklist & More agents grid never jump).
  const [setupAgent, setSetupAgent] = useState<AgentId | null>(null);
  const [connectSignInOpen, setConnectSignInOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [busyAgent, setBusyAgent] = useState<AgentId | null>(null);
  const [agentError, setAgentError] = useState<string>('');
  const [toggleError, setToggleError] = useState<{ agent: AgentId; message: string } | null>(null);
  const [pendingOff, setPendingOff] = useState<Partial<Record<AgentId, { token: number; hidden: boolean }>>>({});
  const [pinnedDetected, setPinnedDetected] = useState<AgentId[]>([]);
  const toggleTokens = useRef(0);

  // Lightweight Git inline installation state.
  const { report, busy: reqBusy, failed: reqFailed, recheck } = requirements;
  const [installingGit, setInstallingGit] = useState(false);
  const [serverGitInstalling, setServerGitInstalling] = useState(false);
  const [cancelingGit, setCancelingGit] = useState(false);
  const [gitError, setGitError] = useState('');
  const [gitProgress, setGitProgress] = useState<GitInstallProgress | null>(null);
  const [latexInstall, setLatexInstall] = useState<LatexInstallation | null>(null);
  const [latexAttempt, setLatexAttempt] = useState(0);
  const [typstInstall, setTypstInstall] = useState<TypstInstallation | null>(null);
  const [typstBusy, setTypstBusy] = useState(false);
  const [typstAttempt, setTypstAttempt] = useState(0);

  useEffect(() => {
    if (!online || !loadLatex) return;
    const controller = new AbortController();
    void loadLatex(controller.signal).then(
      value => { if (!controller.signal.aborted) setLatexInstall(value); },
      () => { if (!controller.signal.aborted) setLatexInstall(null); },
    );
    return () => controller.abort();
  }, [online, loadLatex, latexAttempt, report]);

  useEffect(() => {
    if (!online || !loadTypst) return;
    const controller = new AbortController();
    setTypstBusy(true);
    void loadTypst(controller.signal).then(
      value => {
        if (controller.signal.aborted) return;
        setTypstInstall(value);
        setTypstBusy(false);
      },
      () => {
        if (controller.signal.aborted) return;
        setTypstInstall(null);
        setTypstBusy(false);
      },
    );
    return () => controller.abort();
  }, [online, loadTypst, typstAttempt]);

  const gitChecks = report?.checks.filter(check => check.id === 'git');
  const latexChecks = report?.checks.filter(check => check.id !== 'git');
  const gitOk = gitChecks?.every(check => check.ok);
  const latexOk = latexChecks?.every(check => check.ok);
  const latexPartial = Boolean(latexChecks?.some(check => check.ok) && !latexOk);
  const gitFailed = reqFailed || Boolean(gitChecks?.some(check => check.failureReason));
  const latexFailed = reqFailed || Boolean(latexChecks?.some(check => check.failureReason));
  const gitInfo = report?.gitInstall;
  useEffect(() => {
    setServerGitInstalling(Boolean(gitInfo?.installing));
  }, [report, gitInfo?.installing]);
  const gitDownloading = installingGit || serverGitInstalling;

  const effectiveRuntimes = (() => {
    const entries = Object.entries(pendingOff);
    if (!entries.length) return runtimes;
    const merged: Partial<Record<AgentId, RuntimeStatus>> = { ...runtimes };
    for (const [key, entry] of entries) {
      if (!entry) continue;
      const id = key as AgentId;
      const current = merged[id];
      if (current) merged[id] = { ...current, hidden: entry.hidden };
    }
    return merged;
  })();

  const grouped = groupOnboardingAgents(online, effectiveRuntimes, allowedAgents, agentLabel);
  const { firstClass, found, available: rawAvailable, agentReady } = grouped;
  // Keep detected agents that the user just toggled off visible in place so they can undo without hunting.
  const pinnedSet = new Set(pinnedDetected);
  const keptFound = [
    ...found,
    ...rawAvailable.filter(id => pinnedSet.has(id) && effectiveRuntimes[id]?.installed !== false),
  ];
  const keptFoundSet = new Set(keptFound);
  const available = rawAvailable.filter(id => !keptFoundSet.has(id));
  const visiblePrimaryAgents = [...firstClass, ...keptFound];
  const singleAllowedAgent = Boolean(allowedAgents && allowedAgents.length === 1);

  // Auto-close the Connect sign-in modal as soon as sign-in completes.
  useEffect(() => {
    if (connectSignedIn && connectSignInOpen) setConnectSignInOpen(false);
  }, [connectSignedIn, connectSignInOpen]);

  // Auto-close the setup modal once that agent becomes ready.
  const prevSetupState = useRef<OnboardingAgentState | null>(null);
  useEffect(() => {
    if (!setupAgent) {
      prevSetupState.current = null;
      return;
    }
    const nextState = onboardingAgentState(online, effectiveRuntimes[setupAgent]);
    if (prevSetupState.current && !isOnboardingAgentReady(prevSetupState.current) && isOnboardingAgentReady(nextState)) {
      setSetupAgent(null);
      setAgentError('');
    }
    prevSetupState.current = nextState;
  }, [setupAgent, online, runtimes, pendingOff]);

  // Poll managed Git download progress while installing.
  useEffect(() => {
    if (!gitDownloading || !gitInstallStatus) {
      if (!gitDownloading) {
        setGitProgress(null);
        setCancelingGit(false);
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
        setGitProgress(next.progress ?? null);
        if (!next.installing && !installingGit) {
          setServerGitInstalling(false);
          recheck();
          return;
        }
      } catch { /* retry on next tick */ }
      if (!stopped) timer = setTimeout(() => void poll(), 250);
    };
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
      controller?.abort();
    };
  }, [gitDownloading, gitInstallStatus, installingGit, recheck]);

  // Escape returns when reopened manually and no dialog is open above the page.
  useEffect(() => {
    if (!manualReopen || !onCancel) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      if (document.querySelector('dialog[open]')) return;
      onCancel();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [manualReopen, onCancel]);

  async function handleInstallGit() {
    if (!installGit || gitDownloading || !online) return;
    setInstallingGit(true);
    setCancelingGit(false);
    setGitError('');
    setGitProgress({ phase: 'downloading', downloaded: 0, total: 0 });
    try {
      await installGit();
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      const message = error instanceof Error ? error.message : '';
      if (code !== 'GIT_DOWNLOAD_CANCELED' && !/canceled/i.test(message)) {
        setGitError(message || t('Could not download Git. Check your connection and try again.'));
      }
    } finally {
      setInstallingGit(false);
      setCancelingGit(false);
    }
  }

  async function handleCancelGit() {
    if (!cancelGitInstall || !gitDownloading || cancelingGit) return;
    setCancelingGit(true);
    try { await cancelGitInstall(); } catch { setCancelingGit(false); }
  }

  async function handleToggleAgent(id: AgentId, enabled: boolean) {
    if (!agentSettings) return;
    const token = ++toggleTokens.current;
    setToggleError(current => (current?.agent === id ? null : current));
    if (!enabled && setupAgent === id) setSetupAgent(null);
    if (!enabled && !firstClass.includes(id)) {
      setPinnedDetected(current => (current.includes(id) ? current : [...current, id]));
    }
    setPendingOff(current => ({ ...current, [id]: { token, hidden: !enabled } }));
    const runtime = runtimes[id];
    const models = runtime?.models || [];
    const hiddenModels = runtime?.hiddenModels || [];
    const allHidden = enabled && models.length > 0 && models.every(model => hiddenModels.includes(model.id));
    try {
      await agentSettings(allHidden ? { agent: id, enabled: true, hiddenModels: [] } : { agent: id, enabled });
    } catch (error) {
      setToggleError({ agent: id, message: error instanceof Error ? error.message : String(error) });
    } finally {
      setPendingOff(current => {
        if (current[id]?.token !== token) return current;
        const next = { ...current };
        delete next[id];
        return next;
      });
    }
  }

  async function handleRefreshAgent(id: AgentId) {
    if (!refreshAgent || busyAgent) return;
    setBusyAgent(id);
    setAgentError('');
    try {
      await refreshAgent(id);
    } catch (error) {
      setAgentError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyAgent(null);
    }
  }

  const platform = report?.platform;
  const gitInstallUrl = 'https://git-scm.com/install/' + (platform === 'darwin' ? 'mac' : platform === 'win32' ? 'windows' : platform === 'linux' ? 'linux' : '');
  const latexInstallUrl = platform === 'darwin'
    ? 'https://www.tug.org/mactex/mactex-download.html'
    : 'https://www.tug.org/texlive/acquire-netinstall.html';
  const typstInstallUrl = 'https://github.com/typst/typst#installation';

  const activeProgress = gitProgress ?? gitInfo?.progress ?? null;
  const determinate = Boolean(activeProgress && activeProgress.phase === 'downloading' && activeProgress.total > 0);
  const downloaded = activeProgress?.downloaded ?? 0;
  const total = activeProgress?.total ?? 0;
  const percent = determinate ? Math.min(100, Math.round((downloaded / total) * 100)) : null;
  const phaseLabel = activeProgress?.phase === 'extracting' ? t('Extracting Git…')
    : activeProgress?.phase === 'verifying' ? t('Verifying Git…')
    : t('Downloading Git…');

  const isManagedGit = gitOk === true && gitInfo?.source === 'managed';
  const gitQuietMeta = gitOk === true
    ? (isManagedGit
      ? [t('Lightweight Git'), gitInfo?.version].filter(Boolean).join(' / ')
      : [t('System Git'), gitInfo?.systemVersion || gitInfo?.activeVersion].filter(Boolean).join(' / '))
    : '';
  const latexDistributionLabel = latexInstall
    ? [latexInstall.distribution, latexInstall.version].filter(Boolean).join(' ')
    : '';
  const latexQuietMeta = latexOk === true
    ? (latexDistributionLabel || t('Installed'))
    : '';
  const typstVersionLabel = typstInstall?.version
    ? `v${typstInstall.version.replace(/^v/i, '')}`
    : '';
  const typstQuietMeta = typstInstall
    ? (typstVersionLabel || t('Installed'))
    : '';

  // Highlight only the first unconfigured agent while no agent is ready yet;
  // once an agent is ready, the footer "Start" button becomes the sole primary CTA.
  const firstUnconfigured = agentReady
    ? undefined
    : firstClass.find(id => {
      const state = onboardingAgentState(online, effectiveRuntimes[id]);
      return state !== 'off' && !isOnboardingAgentReady(state);
    });

  const customThemes = useCustomThemes();
  const activePreset = activePresetForMode(appearance, resolvedTheme, customThemes);
  const activeThemeLabel = PRESET_IDS.includes(activePreset as PresetId)
    ? presetLabel(activePreset)
    : (customThemes.find(item => item.id === activePreset)?.name || '');
  const browserLangName = LANGUAGES.find(item => item.id === browserLanguage())?.name || 'English';

  function selectPreset(presetId: PresetId) {
    onAppearance({
      ...appearance,
      preset: presetId,
      presets: undefined,
      accent: 'default',
      colors: { light: {}, dark: {} },
    });
  }

  function closeSetupModal() {
    setSetupAgent(null);
    setAgentError('');
  }

  function renderAgentSetupDialog() {
    if (!setupAgent) return null;
    const id = setupAgent;
    const label = agentLabel(id);
    const titleId = `${idPrefix}-setup-title`;
    const isWriter = id === 'papilot' && Boolean(writer);
    const runtime = effectiveRuntimes[id];
    const state = onboardingAgentState(online, runtime);
    const guide = isWriter ? null : agentSetup(id);
    const command = isWriter ? '' : agentShellCommand(id);
    const isUnchecked = !isWriter && state === 'unchecked';
    const isInstalledFlow = !isWriter && (state === 'signin' || state === 'attention');
    const description = isWriter
      ? t('Built into Papilot. Sign in with ChatGPT or GitHub Copilot, or paste an API key.')
      : state === 'attention'
        ? (runtime?.error ? errorText(runtime.error) : t('Needs attention in Settings.'))
        : isUnchecked
          ? t('Installed locally. Papilot cannot verify sign-in status for this agent.')
          : state === 'signin'
            ? t('Installed locally. Sign in to connect.')
            : guide?.summary;
    const steps: string[] = isWriter
      ? []
      : isUnchecked
        ? command
          ? [t('Run the command below on the host running Papilot if you have not signed in yet.'), t('You can continue setup once you have signed in.')]
          : [t('You can continue setup once you have signed in.')]
        : isInstalledFlow
          ? id === 'pi'
            ? [t('Run pi in your terminal, then enter /login.'), t('Select Check again after signing in.')]
            : command
              ? [t('Run the command below on the host running Papilot to sign in.'), t('Select Check again after signing in.')]
              : (guide?.steps || [])
          : (guide?.steps || []);

    return (
      <WizardPopup
        open
        ariaLabelledBy={titleId}
        busy={busyAgent === id}
        onClose={closeSetupModal}
      >
        <WizardHeader
          title={label}
          titleId={titleId}
          identity={(
            <div className="onboarding-dialog-identity">
              <BrandIcon name={id} size={20} />
              <span>{label}</span>
            </div>
          )}
          description={description}
          onClose={closeSetupModal}
          closeDisabled={busyAgent === id}
        />
        <WizardPanel>
          {isWriter && writer ? (
            <WriterSetup writer={writer} online={online} runtime={effectiveRuntimes.papilot} />
          ) : (
            <div className="onboarding-cli-setup">
              {steps.length > 0 && (
                <ol className="onboarding-step-list">
                  {steps.map((stepText, index) => (
                    <li key={stepText} className="onboarding-step-item">
                      <span className="onboarding-step-num" aria-hidden="true">{index + 1}</span>
                      <span>{stepText}</span>
                    </li>
                  ))}
                </ol>
              )}
              {command && <CopyCommand command={command} />}
              {agentError && <p className="onboarding-inline-error" role="alert">{errorText(agentError)}</p>}
            </div>
          )}
        </WizardPanel>
        <WizardFooter
          leading={!isWriter ? (
            <button
              type="button"
              className="button ghost compact"
              onClick={() => {
                closeSetupModal();
                onOpenSettingsPage('agents');
              }}
            >
              <span>{t('Open in Settings')}</span>
            </button>
          ) : undefined}
        >
          {isWriter ? (
            <button type="button" className="button primary" onClick={closeSetupModal}>
              {t('Done')}
            </button>
          ) : isUnchecked ? (
            canContinueAgents ? (
              <button type="button" className="button primary" onClick={closeSetupModal}>
                {t('Done')}
              </button>
            ) : (
              <>
                <button type="button" className="button ghost" onClick={closeSetupModal}>
                  {t('Close')}
                </button>
                <button
                  type="button"
                  className="button primary"
                  onClick={() => {
                    setAllowNoAgent(true);
                    closeSetupModal();
                    setStep(2);
                  }}
                >
                  {t('Continue')}
                </button>
              </>
            )
          ) : (
            <>
              <button type="button" className="button ghost" onClick={closeSetupModal}>
                {t('Close')}
              </button>
              {refreshAgent && (
                <button
                  type="button"
                  className="button primary"
                  disabled={!online || busyAgent !== null}
                  onClick={() => void handleRefreshAgent(id)}
                >
                  {busyAgent === id && <span className="spinner" aria-hidden="true" />}
                  <span>{t('Check again')}</span>
                </button>
              )}
            </>
          )}
        </WizardFooter>
      </WizardPopup>
    );
  }

  function renderAgentRow(id: AgentId, compact = false) {
    const runtime = effectiveRuntimes[id];
    const state = onboardingAgentState(online, runtime);
    const ready = isOnboardingAgentReady(state);
    const isOff = state === 'off';
    const isPrimaryAction = !compact && firstUnconfigured === id && !ready && !isOff;
    const label = agentLabel(id);
    const titleId = `${idPrefix}-agent-title-${id}`;
    const detail = compact ? '' : agentRowDetail(id, state, runtime);
    const canToggle = Boolean(agentSettings && !singleAllowedAgent && id !== 'collaboration' && state !== 'missing' && state !== 'unknown');

    let statusOrAction: React.ReactNode = null;
    if (state === 'ready') {
      if (!canToggle) {
        statusOrAction = (
          <span className="onboarding-quiet-ready" aria-label={t('Connected')}>
            <Icon name="check" size={13} />
          </span>
        );
      }
    } else if (state === 'limited') {
      statusOrAction = <span className="onboarding-pill is-warn">{t('Limit reached')}</span>;
    } else if (state === 'connecting' || state === 'unknown') {
      statusOrAction = <span className="onboarding-quiet-meta">{t('Checking…')}</span>;
    } else if (state !== 'off') {
      const actionText = id === 'papilot'
        ? t('Set up')
        : state === 'signin' || state === 'unchecked'
          ? t('Sign in')
          : t('Set up');
      statusOrAction = (
        <button
          type="button"
          className={`button ${isPrimaryAction ? 'primary' : 'secondary'} compact`}
          aria-haspopup="dialog"
          aria-label={`${actionText}: ${label}`}
          onClick={() => {
            setAgentError('');
            setSetupAgent(id);
          }}
        >
          {actionText}
        </button>
      );
    }

    return (
      <div key={id} className="onboarding-agent-entry" data-agent={id} data-state={state}>
        <div className={'onboarding-row' + (compact ? ' is-compact' : '') + (isOff ? ' is-off' : '')}>
          <span className="onboarding-row-icon" aria-hidden="true">
            <BrandIcon name={id} size={compact ? 15 : 17} />
          </span>
          <div className="onboarding-row-copy">
            <span id={titleId} className="onboarding-row-title">{label}</span>
            {detail && (
              <span className={ready ? 'onboarding-row-meta' : 'onboarding-row-desc'}>
                {detail}
              </span>
            )}
          </div>
          <div className="onboarding-row-trailing">
            {statusOrAction}
            {canToggle && (
              <input
                type="checkbox"
                role="switch"
                className="switch onboarding-agent-switch"
                aria-labelledby={titleId}
                disabled={!online}
                checked={!isOff}
                onChange={event => void handleToggleAgent(id, event.target.checked)}
              />
            )}
          </div>
        </div>
        {toggleError?.agent === id && (
          <p className="onboarding-inline-error onboarding-row-indent" role="alert">
            {errorText(toggleError.message)}
          </p>
        )}
      </div>
    );
  }

  const primaryLabel = manualReopen && hasProjects ? t('Done') : t('Start');
  const stepNames = [t('Environment'), t('Agents'), t('Preferences')] as const;
  const canContinueAgents = agentReady || allowNoAgent;

  return (
    <div className="onboarding-page">
      <div className="onboarding-drag-strip" aria-hidden="true" />
      <div className="onboarding-inner">
        <header className="onboarding-header">
          <div className="onboarding-brand">
            <PapilotMark size={36} className="onboarding-logo" />
            <div className="onboarding-heading">
              <h1 className="onboarding-headline">{t('Welcome to Papilot')}</h1>
              <p className="onboarding-subtitle">
                {t('Check your tools, connect an AI agent, and personalize your workspace.')}
              </p>
            </div>
          </div>
          {manualReopen && onCancel && (
            <button type="button" className="button ghost compact" onClick={onCancel}>
              {t('Back')}
            </button>
          )}
        </header>

        <div className="onboarding-steps-bar">
          <WizardSteps
            steps={stepNames}
            currentStep={step}
            onStepChange={next => setStep(next as 0 | 1 | 2)}
          />
        </div>

        <section
          className="onboarding-step-panel"
          aria-labelledby={`${idPrefix}-step-heading`}
        >
          <h2 id={`${idPrefix}-step-heading`} className="sr-only">
            {stepNames[step]}
          </h2>

          {/* Step 1: Environment (Git, LaTeX, Typst) */}
          {step === 0 && (
            <div className="onboarding-step-rows">
              {/* Git row */}
              <div className="onboarding-row is-tool">
                <span className="onboarding-row-icon" aria-hidden="true">
                  <BrandIcon name="git" size={16} />
                </span>
                <div className="onboarding-row-copy">
                  <div className="onboarding-row-head">
                    <span className="onboarding-row-title">Git</span>
                    {reqBusy && !report && <span className="onboarding-pill is-neutral">{t('Checking…')}</span>}
                    {!reqBusy && gitFailed && <span className="onboarding-pill is-warn">{t('Check failed')}</span>}
                    {!reqBusy && !gitFailed && gitOk === false && <span className="onboarding-pill is-warn">{t('Missing')}</span>}
                  </div>
                  <span className={gitOk === true ? 'onboarding-row-meta' : 'onboarding-row-desc'}>
                    {gitOk === true
                      ? gitQuietMeta
                      : t('Tracks document versions and generates visual PDF diffs.')}
                  </span>
                </div>
                <div className="onboarding-row-trailing">
                  {gitOk === true && gitInfo?.activePath && (
                    <span className="onboarding-quiet-meta onboarding-path" title={gitInfo.activePath}>
                      {isManagedGit ? t('Managed') : gitInfo.activePath}
                    </span>
                  )}
                  {gitOk === false && !gitFailed && !gitDownloading && gitInfo?.supported && installGit && (
                    <button
                      type="button"
                      className="button secondary compact"
                      disabled={!online || reqBusy}
                      onClick={() => void handleInstallGit()}
                    >
                      {t('Install lightweight Git')}
                    </button>
                  )}
                  {gitOk === false && !gitFailed && !gitDownloading && (!gitInfo?.supported || !installGit) && (
                    <a
                      className="button secondary compact"
                      href={gitInstallUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      <span>{t('Install Git')}</span>
                      <Icon name="external" size={12} />
                    </a>
                  )}
                  {gitOk !== true && !gitDownloading && (
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={t('Check again')}
                      title={t('Check again')}
                      disabled={reqBusy || !online}
                      onClick={recheck}
                    >
                      {reqBusy ? <span className="spinner" aria-hidden="true" /> : <Icon name="refresh" size={14} />}
                    </button>
                  )}
                </div>
              </div>

              {gitDownloading && (
                <div className="onboarding-inline-panel onboarding-progress-panel" role="status">
                  <div className="onboarding-progress-head">
                    <strong>{gitInfo?.version ? `${t('Lightweight Git')} (${gitInfo.version})` : t('Lightweight Git')}</strong>
                    {cancelGitInstall && activeProgress?.phase !== 'extracting' && activeProgress?.phase !== 'verifying' && (
                      <button
                        type="button"
                        className="button ghost compact"
                        disabled={cancelingGit}
                        onClick={() => void handleCancelGit()}
                      >
                        {t('Cancel')}
                      </button>
                    )}
                  </div>
                  <progress
                    className="onboarding-progress-bar"
                    aria-label={t('Download progress')}
                    max={determinate ? total : undefined}
                    value={determinate ? Math.min(downloaded, total) : undefined}
                  />
                  <div className="onboarding-progress-meta">
                    <span>{determinate ? `${formatMegabytes(downloaded)} / ${formatMegabytes(total)}` : phaseLabel}</span>
                    {percent !== null && <span>{percent}%</span>}
                  </div>
                </div>
              )}

              {gitError && (
                <p className="onboarding-inline-error onboarding-row-indent" role="alert">
                  {errorText(gitError)}
                </p>
              )}

              {/* LaTeX row */}
              <div className="onboarding-row is-tool">
                <span className="onboarding-row-icon" aria-hidden="true">
                  <BrandIcon name="latex" size={16} />
                </span>
                <div className="onboarding-row-copy">
                  <div className="onboarding-row-head">
                    <span className="onboarding-row-title">LaTeX</span>
                    {!reqBusy && latexFailed && <span className="onboarding-pill is-warn">{t('Check failed')}</span>}
                    {!reqBusy && !latexFailed && latexOk === false && (
                      <span className="onboarding-pill is-warn">
                        {latexPartial ? t('Incomplete installation') : t('Not installed')}
                      </span>
                    )}
                  </div>
                  <span className={latexOk === true ? 'onboarding-row-meta' : 'onboarding-row-desc'}>
                    {latexOk === true
                      ? latexQuietMeta
                      : t('Needed to compile LaTeX PDFs.')}
                  </span>
                </div>
                <div className="onboarding-row-trailing">
                  {latexOk === true && latexInstall?.path && (
                    <span className="onboarding-quiet-meta onboarding-path" title={latexInstall.path}>
                      {latexInstall.path}
                    </span>
                  )}
                  {latexOk === false && !latexFailed && !reqBusy && online && (
                    <a
                      className="button secondary compact"
                      href={latexInstallUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      <span>{platform === 'darwin' ? t('Install MacTeX') : t('Install TeX Live')}</span>
                      <Icon name="external" size={12} />
                    </a>
                  )}
                  {latexOk !== true && (
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={t('Check again')}
                      title={t('Check again')}
                      disabled={reqBusy || !online}
                      onClick={() => { recheck(); setLatexAttempt(value => value + 1); }}
                    >
                      {reqBusy ? <span className="spinner" aria-hidden="true" /> : <Icon name="refresh" size={14} />}
                    </button>
                  )}
                </div>
              </div>

              {/* Typst row (optional separate compiler) */}
              <div className="onboarding-row is-tool">
                <span className="onboarding-row-icon" aria-hidden="true">
                  <BrandIcon name="typst" size={15} />
                </span>
                <div className="onboarding-row-copy">
                  <div className="onboarding-row-head">
                    <span className="onboarding-row-title">Typst</span>
                  </div>
                  <span className={typstInstall ? 'onboarding-row-meta' : 'onboarding-row-desc'}>
                    {typstInstall
                      ? typstQuietMeta
                      : t('Optional. Needed only to compile Typst documents.')}
                  </span>
                </div>
                <div className="onboarding-row-trailing">
                  {typstInstall?.path && (
                    <span className="onboarding-quiet-meta onboarding-path" title={typstInstall.path}>
                      {typstInstall.path}
                    </span>
                  )}
                  {!typstInstall && typstBusy && (
                    <span className="onboarding-quiet-meta">{t('Checking…')}</span>
                  )}
                  {!typstInstall && !typstBusy && online && (
                    <a
                      className="button secondary compact"
                      href={typstInstallUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      <span>{t('Install Typst')}</span>
                      <Icon name="external" size={12} />
                    </a>
                  )}
                  {!typstInstall && !typstBusy && (
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={t('Check again')}
                      title={t('Check again')}
                      disabled={typstBusy || !online}
                      onClick={() => setTypstAttempt(value => value + 1)}
                    >
                      <Icon name="refresh" size={14} />
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* Step 2: Agents */}
          {step === 1 && (
            <div className="onboarding-step-rows">
              {visiblePrimaryAgents.map(id => renderAgentRow(id, false))}

              {available.length > 0 && (
                <div className="onboarding-more">
                  <button
                    type="button"
                    className="onboarding-more-trigger"
                    aria-expanded={moreOpen}
                    aria-controls={`${idPrefix}-more-agents`}
                    onClick={() => setMoreOpen(open => !open)}
                  >
                    <span className={'onboarding-row-icon onboarding-more-chevron' + (moreOpen ? ' is-open' : '')} aria-hidden="true">
                      <Icon name="chevronRight" size={14} />
                    </span>
                    <span className="onboarding-more-label">{t('More agents')}</span>
                    {!moreOpen && (
                      <span className="onboarding-logo-stack" aria-hidden="true">
                        {available.map(id => (
                          <BrandIcon key={id} name={id} size={14} />
                        ))}
                      </span>
                    )}
                  </button>

                  {moreOpen && (
                    <div id={`${idPrefix}-more-agents`} className="onboarding-more-grid">
                      {available.map(id => renderAgentRow(id, true))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Step 3: Preferences (Appearance + Language + optional Papilot Connect) */}
          {step === 2 && (
            <div className="onboarding-step-rows onboarding-prefs">
              <div className="onboarding-pref-row">
                <span className="onboarding-pref-label">{t('Color mode')}</span>
                <div className="segmented onboarding-mode-seg" role="radiogroup" aria-label={t('Color mode')}>
                  {(['system', 'light', 'dark'] as const).map(mode => (
                    <label key={mode} className={theme === mode ? 'checked' : undefined}>
                      <input
                        type="radio"
                        name={`${idPrefix}-theme-mode`}
                        value={mode}
                        checked={theme === mode}
                        onChange={() => onTheme(mode)}
                      />
                      <span>{mode === 'system' ? t('Auto') : mode === 'light' ? t('Light') : t('Dark')}</span>
                    </label>
                  ))}
                </div>
              </div>

              <div className="onboarding-pref-row is-swatches">
                <div className="onboarding-pref-heading">
                  <span className="onboarding-pref-label">{t('Theme')}</span>
                  <span className="onboarding-pref-value">{activeThemeLabel}</span>
                </div>
                <div className="onboarding-swatches" role="group" aria-label={t('Theme')}>
                  {PRESET_IDS.map(presetId => {
                    const spec = PRESETS[presetId][resolvedTheme];
                    const selected = activePreset === presetId;
                    return (
                      <button
                        key={presetId}
                        type="button"
                        className={'onboarding-swatch-btn' + (selected ? ' is-selected' : '')}
                        aria-label={presetLabel(presetId)}
                        aria-pressed={selected}
                        title={presetLabel(presetId)}
                        onClick={() => selectPreset(presetId)}
                      >
                        <FlatThemeSwatch bg={spec.background} accent={spec.accent} primary={spec.primary} />
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="onboarding-pref-row">
                <span className="onboarding-pref-label">{t('Language')}</span>
                <div className="onboarding-language">
                  <ChipSelect
                    label={t('Language')}
                    value={languageChoice}
                    onChange={value => setLanguage(value as LanguageChoice)}
                    options={[
                      { value: 'system', label: t('Auto ({language})', { language: browserLangName }) },
                      ...LANGUAGES.map(item => ({ value: item.id, label: item.name })),
                    ]}
                  />
                </div>
              </div>

              {showConnectSection && (
                <div className="onboarding-connect-block">
                  <div className="onboarding-row">
                    <span className="onboarding-row-icon" aria-hidden="true">
                      <PapilotMark size={17} />
                    </span>
                    <div className="onboarding-row-copy">
                      <span className="onboarding-row-title">{t('Papilot Connect')}</span>
                      <span className={connectSignedIn ? 'onboarding-row-meta' : 'onboarding-row-desc'}>
                        {connectSignedIn
                          ? (connectAccount || t('Signed in'))
                          : t('Sync settings and access documents across devices.')}
                      </span>
                    </div>
                    <div className="onboarding-row-trailing">
                      {connectSignedIn ? (
                        <button
                          type="button"
                          className="button secondary compact"
                          onClick={() => onOpenSettingsPage('connect')}
                        >
                          {t('Manage')}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="button secondary compact"
                          aria-haspopup={connectAuth.renderSignIn ? 'dialog' : undefined}
                          disabled={connectBusy || !connectAuth.configured}
                          onClick={() => {
                            if (connectAuth.renderSignIn) setConnectSignInOpen(true);
                            else connectAuth.openSignIn();
                          }}
                        >
                          {connectBusy && <span className="spinner" aria-hidden="true" />}
                          <span>{t('Sign in')}</span>
                        </button>
                      )}
                    </div>
                  </div>
                  {connectAuth.loadError && (
                    <p className="onboarding-inline-error onboarding-row-indent" role="alert">
                      {errorText(connectAuth.loadError)}
                    </p>
                  )}
                </div>
              )}
            </div>
          )}
        </section>

        <footer className="onboarding-footer">
          {step === 0 ? (
            <p className="onboarding-footer-note">
              {t('You can reopen this setup anytime from Settings.')}
            </p>
          ) : (
            <button
              type="button"
              className="button ghost onboarding-back-btn"
              onClick={() => setStep(current => (current > 0 ? (current - 1) as 0 | 1 | 2 : 0))}
            >
              {t('Back')}
            </button>
          )}
          <div className="onboarding-footer-actions">
            {step === 0 && (
              <button
                type="button"
                className="button primary"
                onClick={() => setStep(1)}
              >
                {t('Next')}
              </button>
            )}
            {step === 1 && (
              <>
                {!canContinueAgents && (
                  <button
                    type="button"
                    className="button ghost"
                    onClick={() => {
                      setAllowNoAgent(true);
                      setStep(2);
                    }}
                  >
                    {t('Continue without an agent')}
                  </button>
                )}
                <button
                  type="button"
                  className="button primary"
                  disabled={!canContinueAgents}
                  onClick={() => setStep(2)}
                >
                  {t('Next')}
                </button>
              </>
            )}
            {step === 2 && (
              <>
                {!canContinueAgents && (
                  <button
                    type="button"
                    className="button ghost"
                    onClick={onFinish}
                  >
                    {t('Start without an agent')}
                  </button>
                )}
                <button
                  type="button"
                  className="button primary"
                  disabled={!canContinueAgents}
                  onClick={onFinish}
                >
                  {primaryLabel}
                </button>
              </>
            )}
          </div>
        </footer>
      </div>
      {renderAgentSetupDialog()}
      {connectSignInOpen && connectAuth.renderSignIn && (
        <WizardPopup
          open
          ariaLabelledBy={`${idPrefix}-connect-dialog-title`}
          onClose={() => setConnectSignInOpen(false)}
        >
          <WizardHeader
            title={t('Papilot Connect')}
            titleId={`${idPrefix}-connect-dialog-title`}
            identity={(
              <div className="onboarding-dialog-identity">
                <PapilotMark size={20} />
                <span>{t('Papilot Connect')}</span>
              </div>
            )}
            description={t('Sync settings and access documents across devices.')}
            onClose={() => setConnectSignInOpen(false)}
          />
          <WizardPanel>
            {connectAuth.renderSignIn()}
          </WizardPanel>
          <WizardFooter>
            <button type="button" className="button ghost" onClick={() => setConnectSignInOpen(false)}>
              {t('Cancel')}
            </button>
          </WizardFooter>
        </WizardPopup>
      )}
    </div>
  );
}
