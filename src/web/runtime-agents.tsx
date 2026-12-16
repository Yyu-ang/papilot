import { agentLabel } from './agent-choice.ts';
import { useEffect, useId, useRef, useState } from 'react';
import { AGENT_IDS, type AgentId, type AgentSettingsChange, type DiagnosticReport, type RuntimeStatus } from '../shared.ts';
import info from 'virtual:papilot-info';
import { BrandIcon } from './brand-icon.tsx';
import { Icon } from './icons.tsx';
import { errorText, t, tn } from './i18n.ts';
import { UsageSummary } from './usage.tsx';
import { agentSetup } from './agent-setup.ts';
import { RuntimeModels } from './runtime-models.tsx';
import { ActionMenu } from './action-menu.tsx';
import { RuntimeCardGrid } from './runtime-card-grid.tsx';
import { WriterSetup } from './writer-setup.tsx';
import type { WriterAuth } from '../shared.ts';

function connectionInfo(id: AgentId) {
  const descriptions = {
    papilot: t('Built into Papilot. Signs in with ChatGPT or GitHub Copilot, or uses an API key.'),
    pi: t('Uses your Pi CLI, providers, skills and extensions. Tools run on the host with Pi’s permissions.'),
    collaboration: t('Routes and races annotations across your connected agents.'),
    codex: t('Uses the local Codex CLI and its saved login.'),
    claude: t('Uses Claude Code when installed, or the Claude Agent SDK with API credentials.'),
    cursor: t('Uses the Cursor SDK with CURSOR_API_KEY. Papilot installs the SDK on first use.'),
    grok: t('Uses Grok Build CLI with its saved login or configured API credentials.'),
    copilot: t('Uses GitHub Copilot CLI and its saved login or configured provider.'),
    antigravity: t('Uses the local Antigravity CLI and its saved Google login.'),
    kimi: t('Uses Kimi Code CLI and its saved login.'),
    glm: t('Uses Claude Code or the Claude Agent SDK with ZHIPU_API_KEY or ZAI_API_KEY.'),
    zcode: t('Uses the local ZCode CLI and its configured default model.'),
    deepseek: t('Uses DeepSeek Harness and the providers configured in dsh.'),
    qwen: t('Uses Qwen Code and its saved login.'),
    opencode: t('Uses OpenCode with the providers and models you have connected.'),
    qoder: t('Uses Qoder CLI and its saved login.'),
    codebuddy: t('Uses CodeBuddy CLI and its saved login.'),
    hermes: t('Uses Hermes Agent and the model providers configured in it.'),
    workbuddy: t('Uses a configured WorkBuddy launcher. Its login must be available to the launcher.'),
    chatgpt: t('Runs manually through your ChatGPT Pro conversation, with a local agent applying edits.'),
  };
  const commands = { collaboration: '', chatgpt: '', papilot: '', pi: 'pi → /login', codex: window.papilotDesktop ? 'codex login' : 'papilot codex login', claude: 'claude auth login', cursor: 'CURSOR_API_KEY', copilot: 'copilot login', grok: 'grok login', antigravity: 'agy', kimi: 'kimi login', glm: 'ZHIPU_API_KEY / ZAI_API_KEY', zcode: 'zcode login', deepseek: 'dsh web', qwen: 'qwen', opencode: 'opencode auth login', qoder: 'qoder login', codebuddy: 'codebuddy', hermes: 'hermes setup', workbuddy: 'PAPILOT_WORKBUDDY_BIN' };
  return { description: descriptions[id], command: commands[id], key: id === 'cursor' || id === 'glm' };
}

// A disconnected host cannot confirm availability or current account usage.
function agentAvailability(online: boolean, runtime?: RuntimeStatus, off = false) {
  if (off) return 'off';
  if (!online || !runtime) return 'unknown';
  if (runtime.installed === false) return 'missing';
  if (runtime.connected) return runtime.authenticated ? runtime.authenticationUnchecked ? 'unchecked' : runtime.usage?.reached ? 'limited' : 'ready' : 'signin';
  return runtime.error ? 'unavailable' : 'connecting';
}

export function RuntimeAgents({ online, runtimes, allowedAgents, report, busy, checkFailed, checkAgain, reconnect, refreshAgent, writer, save }: { online: boolean; runtimes: Partial<Record<AgentId, RuntimeStatus>>; allowedAgents?: AgentId[]; report: DiagnosticReport | null; busy: boolean; checkFailed: boolean; checkAgain: () => void; reconnect: () => Promise<void>; refreshAgent?: (id: AgentId) => Promise<void>; writer?: <T = WriterAuth>(route: string, body?: unknown) => Promise<T>; save?: (change: AgentSettingsChange) => Promise<void> }) {
  const [selected, setSelected] = useState<AgentId | null>(null);
  const names = useId();
  // Choices being saved show at once, until the host reports them.
  const [pending, setPending] = useState<Record<string, { token: number; value: boolean | string[] }>>({});
  const [saveError, setSaveError] = useState(false), [resetting, setResetting] = useState(false);
  const tokens = useRef(0);
  const isOff = (id: AgentId) => id !== 'collaboration' && id !== 'chatgpt' && Boolean((pending[`off:${id}`]?.value as boolean | undefined) ?? runtimes[id]?.hidden);
  const hiddenOf = (id: AgentId) => id === 'chatgpt' ? [] : (pending[`models:${id}`]?.value as string[] | undefined) ?? runtimes[id]?.hiddenModels ?? [];
  async function apply(updates: Record<string, boolean | string[]>, change: AgentSettingsChange) {
    const token = ++tokens.current;
    setSaveError(false);
    setPending(current => {
      const next = { ...current };
      for (const [key, value] of Object.entries(updates)) next[key] = { token, value };
      return next;
    });
    try { await save!(change); } catch { setSaveError(true); }
    finally {
      setPending(current => {
        const next = { ...current };
        for (const key of Object.keys(updates)) if (next[key]?.token === token) delete next[key];
        return next;
      });
    }
  }
  function toggleAgent(id: AgentId, enabled: boolean) {
    const list = runtimes[id]?.models || [];
    const allHidden = enabled && list.length > 0 && list.every(model => hiddenOf(id).includes(model.id));
    if (allHidden) void apply({ [`off:${id}`]: false, [`models:${id}`]: [] }, { agent: id, enabled: true, hiddenModels: [] });
    else void apply({ [`off:${id}`]: !enabled }, { agent: id, enabled });
  }
  async function reset() {
    tokens.current++; setPending({}); setSaveError(false); setResetting(true);
    try { await save!({ reset: true }); } catch { setSaveError(true); } finally { setResetting(false); }
  }
  const cards = useRef<Partial<Record<AgentId, HTMLButtonElement | null>>>({});
  const [reconnecting, setReconnecting] = useState(false), [reconnectError, setReconnectError] = useState(false);
  const labels = { ready: t('Ready'), limited: t('Limit reached'), missing: t('Not detected'), signin: t('Sign-in required'), unchecked: t('Sign-in not checked'), connecting: t('Connecting…'), unavailable: t('Unavailable'), unknown: t('Unknown'), off: t('Off') };
  const icons = { ready: 'check', limited: 'alert', missing: 'minus', signin: 'key', unchecked: 'key', connecting: 'refresh', unavailable: 'alert', unknown: 'minus', off: 'pause' };
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  useEffect(() => { setReconnectError(false); }, [selected]);
  const close = () => { if (selected) cards.current[selected]?.focus(); setSelected(null); };
  const runtime = selected ? runtimes[selected] : undefined;
  const state = agentAvailability(online, runtime, selected ? isOff(selected) : false);
  const setup = selected ? connectionInfo(selected) : null;
  const checked = report?.checks.find(item => item.id === `agent.${selected}`);
  const current = online && runtime?.connected && runtime.authenticated;
  const blocked = state === 'missing' || state === 'signin' || state === 'unavailable';
  const guidance = selected ? agentSetup(selected) : null;
  async function retry(id?: AgentId) {
    if (reconnecting) return;
    const target = selectedRef.current;
    setReconnecting(true); setReconnectError(false);
    try { await (id && refreshAgent ? refreshAgent(id) : reconnect()); } catch { if (selectedRef.current === target) setReconnectError(true); } finally { setReconnecting(false); }
  }
  // Ready agents first and agents that are off last.
  const rank = (availability: string) => availability === 'ready' || availability === 'limited' ? 0 : availability === 'off' ? 2 : 1;
  const visibleIds = allowedAgents ? AGENT_IDS.filter(id => allowedAgents.includes(id)) : AGENT_IDS;
  const agents = visibleIds.filter(id => id !== 'chatgpt' && (id !== 'collaboration' || runtimes.collaboration?.hidden === false)).map(id => {
    const availability = agentAvailability(online, runtimes[id], isOff(id));
    return { id, availability } as const;
  }).sort((a, b) => rank(a.availability) - rank(b.availability));
  const off = visibleIds.filter(isOff).length, hiddenModels = visibleIds.reduce((count, id) => count + hiddenOf(id).length, 0);
  const choices = [...(off ? [tn(off, '{n} agent off', '{n} agents off')] : []), ...(hiddenModels ? [tn(hiddenModels, '{n} model hidden', '{n} models hidden')] : [])];
  const singleAllowedAgent = Boolean(allowedAgents && allowedAgents.length === 1);
  const tiles = [
    ...agents.map(({ id, availability }) => {
        // Collaboration mode is turned on and off in Settings → Experiments,
        // and an agent that is not on this host has nothing to turn off.
        const toggle = save && !singleAllowedAgent && id !== 'collaboration' && availability !== 'missing';
        return <li key={id} className={'diagnostic-agent-card' + (toggle ? ' has-switch' : '')} data-agent={id} data-availability={availability}>
          <button type="button" className="diagnostic-agent-button" ref={element => { cards.current[id] = element; }} aria-label={t('{agent} details', { agent: agentLabel(id) })} aria-describedby={`${names}-${id}-availability`} aria-expanded={selected === id} aria-controls={selected === id ? 'runtime-agent-detail' : undefined} title={availability === 'missing' ? agentSetup(id).reason : t('View installation, account, and usage')} onClick={() => selected === id ? close() : setSelected(id)} onKeyDown={event => { if (event.key === 'Escape' && selected === id) { event.preventDefault(); event.stopPropagation(); close(); } }}>
            <div className="diagnostic-agent-heading"><BrandIcon name={id} size={28}/><h4 id={`${names}-${id}`}>{agentLabel(id)}{id === 'papilot' && <small className="diagnostic-agent-subtitle">{t('Based on Pi')}</small>}</h4></div>
            <div className="diagnostic-agent-footer"><span id={`${names}-${id}-availability`} className={'diagnostic-availability ' + availability}><Icon name={icons[availability]} size={13}/>{labels[availability]}</span><span className="diagnostic-agent-chevron"><Icon name={selected === id ? 'chevronUp' : 'chevronDown'} size={14}/></span></div>
          </button>
          {toggle && <input type="checkbox" role="switch" className="switch diagnostic-agent-switch" aria-labelledby={`${names}-${id}`} disabled={!online || resetting} checked={!isOff(id)} onChange={event => toggleAgent(id, event.target.checked)}/>}
        </li>;
      }),
      ...(!allowedAgents ? [<li key="contribute" className="diagnostic-agent-card runtime-agent-contribute">
        <ActionMenu label={t('Support more')} className="diagnostic-agent-button" align="start" actions={[
          { label: t('Suggest an agent'), icon: 'chat', href: `${info.issues}/new?template=feature_request.yml&title=${encodeURIComponent('Agent support: ')}`, title: t('Opens in a new tab') },
          { label: t('Contribute an integration'), icon: 'code', href: `${info.repository}/compare`, title: t('Opens in a new tab') },
        ]}>
          <div className="diagnostic-agent-heading"><Icon name="plus" size={28}/><h4>{t('Support more')}</h4></div>
          <div className="diagnostic-agent-footer"><span className="diagnostic-agent-action">{t('Contribute')}<Icon name="chevronRight" size={14}/></span></div>
        </ActionMenu>
      </li>] : []),
  ];
  const setupGuide = <a className="runtime-agent-guide" href={`${info.repository}/blob/main/docs/guide.md#agents`} target="_blank" rel="noopener noreferrer">{t('Setup guide')}<Icon name="external" size={12}/><span className="sr-only">{t('Opens in a new tab')}</span></a>;
  const modelChoices = (id: AgentId) => save && id !== 'collaboration' ? {
    hidden: hiddenOf(id),
    onHide: (models: string[]) => {
      const list = runtimes[id]?.models || [];
      if (list.length > 0 && list.every(model => models.includes(model.id))) {
        void apply({ [`off:${id}`]: true, [`models:${id}`]: [] }, { agent: id, enabled: false, hiddenModels: [] });
      } else {
        void apply({ [`models:${id}`]: models }, { agent: id, hiddenModels: models });
      }
    },
  } : {};
  const drawer = selected && setup && <section className={'runtime-agent-detail runtime-agent-compact settings-card settings-card-body' + (selected === 'papilot' ? ' runtime-agent-writer' : '')} id="runtime-agent-detail" aria-labelledby="runtime-agent-title" onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); } }}>
      <header className="runtime-agent-header">
        {selected === 'papilot' && <BrandIcon name="papilot" size={22}/>}
        <h4 id="runtime-agent-title" tabIndex={-1}>{agentLabel(selected)}</h4>
        {current && selected !== 'papilot' && !runtime.authenticationUnchecked && <span className="runtime-agent-account" aria-label={t('Account')}>{runtime.account || t('Signed in')}</span>}
        <button type="button" className="icon-button" aria-label={t('Close agent details')} onClick={close}><Icon name="close" size={16}/></button>
      </header>
      {state === 'off' ? <p className="runtime-agent-note">{t('Off. Papilot does not start it or offer it for new tasks.')}</p> : selected === 'papilot' ? <>
        {writer ? <WriterSetup writer={writer} online={online} runtime={runtime}/> : <p className="runtime-agent-note">{t('Connect to view account, models, and usage.')}</p>}
        {runtime && !runtime.authenticated && runtime.error && !runtime.error.includes('Sign in with ChatGPT') && <section className="runtime-agent-help" aria-label={t('Set up this agent')}>
          <p className="runtime-agent-error" role="alert">{errorText(runtime.error)}</p>
          <div className="runtime-setup-actions"><button type="button" className="button secondary compact" disabled={!online || reconnecting} onClick={() => void retry()}><Icon name="refresh" size={13}/>{reconnecting ? t('Refreshing…') : t('Refresh')}</button></div>
          {reconnectError && <p role="alert">{t('Could not reconnect. Check the server connection and try again.')}</p>}
        </section>}
        {current && <details className="writer-models"><summary>{t('Available models')}<span>{runtime.models.length}</span></summary><RuntimeModels key={selected} models={runtime.models} connected {...modelChoices(selected)} onRefresh={online && runtime.canRefresh ? () => void retry(selected) : undefined} refreshing={reconnecting}/>{reconnectError && <p role="alert">{t('Could not reconnect. Check the server connection and try again.')}</p>}</details>}
      </> : <>
      {blocked && guidance && <section className="runtime-agent-help" aria-label={t('Set up this agent')}>
        <p className="runtime-agent-reason" title={runtime?.error || undefined}>{state === 'missing' ? checked?.ok ? t('The latest configuration check found this agent. Reconnect to refresh its live status.') : guidance.summary : state === 'signin' ? (selected === 'collaboration' ? (runtime?.error || guidance.summary) : t('Sign in on the Papilot host to continue.')) : runtime?.error || t('The agent could not connect. Check its setup and try again.')}</p>
        {state === 'missing' && !checked?.ok && <p>{guidance.steps[0]}</p>}
        {!(state === 'missing' && checked?.ok) && setup.command && <code className="runtime-agent-command">{setup.command}</code>}
        <div className="runtime-setup-actions"><button type="button" className="button secondary compact" disabled={!online || reconnecting} title={state === 'signin' ? t('Use the current {agent} sign-in on the Papilot host', { agent: agentLabel(selected) }) : undefined} onClick={() => void retry()}><Icon name="refresh" size={13}/>{reconnecting ? state === 'signin' ? t('Refreshing…') : t('Connecting…') : state === 'signin' ? t('Refresh') : t('Reconnect')}</button>{setupGuide}</div>
        {reconnectError && <p role="alert">{t('Could not reconnect. Check the server connection and try again.')}</p>}
      </section>}
      {current ? <><div className="runtime-agent-overview">
        <RuntimeModels key={selected} models={runtime.models} connected {...modelChoices(selected)} onRefresh={online && runtime.canRefresh ? () => void retry(selected) : undefined} refreshing={reconnecting}/>
        <section className="runtime-agent-usage">
          <h5>{t('Usage & limits')}</h5>
          {runtime.usage ? <UsageSummary usage={runtime.usage} agent={agentLabel(selected)} expanded/> : <p className="runtime-agent-note">{t('Usage not reported')}</p>}
        </section>
      </div>{reconnectError && <p role="alert">{t('Could not reconnect. Check the server connection and try again.')}</p>}</> : !blocked && <p className="runtime-agent-note">{t('Connect to view account, models, and usage.')}</p>}
      <details key={selected + String(blocked)} className="runtime-agent-detection">
        <summary><Icon name="terminal" size={14}/><span>{t('Installation & setup')}</span><Icon name="chevronDown" size={14}/></summary>
        <div className="runtime-agent-installation">
          <p>{setup.description}</p>
          {blocked && guidance ? <>
            <p>{state === 'missing' ? guidance.reason : state === 'signin' ? (selected === 'collaboration' ? guidance.reason : t('Papilot reached this agent, but could not confirm a signed-in account on this host.')) : t('Papilot could not establish a working connection to this agent. The latest connection error is shown below.')}</p>
            {runtime?.error && <p className="runtime-agent-error">{errorText(runtime.error)}</p>}
            {state === 'missing' && checked?.ok ? <p>{t('If the live status still disagrees with the check, restart Papilot under the same user and environment where you configured the agent.')}</p> : state === 'signin' ? <p>{selected === 'collaboration' ? guidance.steps[0] : selected === 'codex' ? t('Sign in as the user running Papilot, then select Refresh.') : t('Sign in as the user running Papilot, then restart Papilot.')}</p> : state === 'unavailable' ? <p>{t('Check the connection error above and the agent’s login, provider, and network settings on this host. Restart Papilot after changing credentials or executable paths.')}</p> : <ol>{guidance.steps.map(step => <li key={step}>{step}</li>)}</ol>}
            <p><strong>{t('Already set up?')}</strong> {guidance.existing}</p>
          </> : setup.command ? <><span className="runtime-agent-caption">{setup.key ? t('Environment variable') : t('Set up on the host')}</span><code className="runtime-agent-command">{setup.command}</code></> : null}
          {selected !== 'collaboration' && <>
            <div className="runtime-agent-check-heading"><h5>{t('Installation check')}</h5>{!busy && checked && <span className={`diagnostic-state ${checked.ok ? 'ok' : checked.severity === 'error' ? 'error' : checked.severity === 'warn' ? 'warn' : 'info'}`}>{checked.ok ? t('Passed') : checked.severity === 'error' ? t('Needs attention') : checked.severity === 'warn' ? t('Warning') : t('Not found')}</span>}</div>
            {busy ? <p role="status">{t('Checking…')}</p> : checkFailed ? <p role="alert">{t('Could not complete the environment checks. Check the connection and try again.')}</p> : checked ? <><p>{checked.detail}</p>{!checked.ok && checked.fix && <p className="diagnostic-fix"><strong>{t('Suggested fix')}</strong>{checked.fix}</p>}</> : <p>{t('No installation details were returned. Run the checks again to refresh.')}</p>}
            <div className="runtime-setup-actions"><button type="button" className="button secondary compact" disabled={busy || !online} onClick={checkAgain}><Icon name="refresh" size={13}/>{busy ? t('Checking…') : t('Check again')}</button>{!blocked && setupGuide}</div>
          </>}
        </div>
      </details>
      </>}
    </section>;
  const selectedIndex = agents.findIndex(agent => agent.id === selected);
  return <section aria-label={t('Agents')}>
    {save && choices.length > 0 && <div className="runtime-agent-choices">
      <span id={`${names}-choices`}>{choices.length > 1 ? t('{agents} and {models}', { agents: choices[0], models: choices[1] }) : choices[0]}</span>
      <button type="button" className="button secondary compact" aria-describedby={`${names}-choices`} title={t('Turn every agent on and show every model')} disabled={!online || resetting} onClick={() => void reset()}><Icon name="restore" size={13}/>{t('Reset')}</button>
    </div>}
    {saveError && <p className="runtime-agent-save-error" role="alert">{t('Could not save the change. Check the server connection and try again.')}</p>}
    <RuntimeCardGrid tiles={tiles} selectedIndex={selectedIndex} drawer={drawer}/>
  </section>;
}
