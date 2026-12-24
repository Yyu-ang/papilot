import { useEffect, useId, useState } from 'react';
import type { AgentId } from '../shared.ts';
import { AgentPicker, type AgentOption } from './agent-picker.tsx';
import { agentLabel, defaultOfferedModel, shownModels } from './agent-choice.ts';
import { t } from './i18n.ts';
import type { RefreshUsage } from './usage.tsx';

export interface ModelDefaultSettingsProps {
  agents: AgentOption[];
  quick?: QuickModelApi;
  singleAgent?: boolean;
  reconnect?: () => Promise<void>;
  refreshUsage?: RefreshUsage;
}
export interface QuickModel { agent: AgentId; model: string | null; effort: string | null }
export interface QuickModelApi { load: () => Promise<{ choice: QuickModel | null }>; save: (choice: QuickModel | null) => Promise<{ choice: QuickModel | null }> }

// Host-side background job model; composer model & thinking level live directly in the picker.
export function ModelDefaultSettings({ agents, quick, singleAgent, reconnect, refreshUsage }: ModelDefaultSettingsProps) {
  const single = singleAgent ?? agents.length === 1;
  if (!quick) return null;
  const eligible = agents.filter(option => option.value !== 'collaboration' && option.value !== 'chatgpt' && option.runtime?.supportsReadOnlyTasks !== false);
  return <QuickModelSettings agents={eligible} api={quick} single={single} reconnect={reconnect} refreshUsage={refreshUsage}/>;
}

// The model for quick background jobs, saved on the Papilot host because
// those jobs run there: checking citations and naming tasks.
function QuickModelSettings({ agents, api, single = false, reconnect, refreshUsage }: { agents: AgentOption[]; api: QuickModelApi; single?: boolean; reconnect?: () => Promise<void>; refreshUsage?: RefreshUsage }) {
  const autoId = useId();
  const [choice, setChoice] = useState<QuickModel | null | undefined>(undefined), [error, setError] = useState('');
  const [reconnecting, setReconnecting] = useState(false);
  useEffect(() => { void api.load().then(result => setChoice(result.choice), failure => setError(failure instanceof Error ? failure.message : String(failure))); }, [api]);

  const automatic = choice === null;
  const fallbackOption = agents.find(item => item.runtime?.connected && item.runtime?.authenticated && shownModels(item.runtime).length > 0)
    || agents.find(item => shownModels(item.runtime).length > 0)
    || agents[0];
  const fallbackModel = defaultOfferedModel(fallbackOption?.runtime)?.id ?? shownModels(fallbackOption?.runtime)[0]?.id ?? '';

  // Keep a saved agent/model visible in AgentPicker even if it was removed from the live catalog.
  const baseOptions: AgentOption[] = choice && !agents.some(item => item.value === choice.agent)
    ? [...agents, { value: choice.agent, label: agentLabel(choice.agent), runtime: { connected: false, authenticated: false, installed: false, account: null, error: null, models: choice.model ? [{ id: choice.model, name: choice.model, isDefault: false, efforts: [], defaultEffort: null }] : [] } }]
    : agents;
  const options: AgentOption[] = baseOptions.map(option => {
    if (!choice || choice.agent !== option.value || !choice.model) return option;
    const shown = shownModels(option.runtime, choice.model);
    if (shown.some(item => item.id === choice.model)) return option;
    const runtime = option.runtime || { connected: false, authenticated: false, installed: false, account: null, error: null, models: [] };
    return { ...option, runtime: { ...runtime, models: [...runtime.models, { id: choice.model, name: choice.model, isDefault: false, efforts: [], defaultEffort: null }] } };
  });

  const activeAgent: AgentId = choice?.agent ?? fallbackOption?.value ?? 'codex';
  const activeModel = choice ? (choice.model ?? '') : fallbackModel;
  const activeEffort = choice?.effort ?? '';

  const save = (next: QuickModel | null) => {
    const previous = choice;
    setError('');
    setChoice(next);
    void api.save(next).then(
      result => setChoice(result.choice),
      failure => { setChoice(previous); setError(failure instanceof Error ? failure.message : String(failure)); },
    );
  };

  return <>
    <div className="settings-row settings-toggle">
      <div className="settings-text">
        <label className="settings-name" htmlFor={autoId}>{t('Choose quick model automatically')}</label>
        <p id={`${autoId}-detail`}>{t('Use each agent’s small model for citation checks and task titles.')}</p>
        {!choice && error && <p role="alert">{error}</p>}
      </div>
      <input
        id={autoId}
        type="checkbox"
        role="switch"
        className="switch"
        aria-describedby={`${autoId}-detail`}
        checked={automatic}
        disabled={choice === undefined || (automatic && !fallbackOption)}
        onChange={event => {
          if (event.target.checked) save(null);
          else if (fallbackOption) save({ agent: fallbackOption.value, model: fallbackModel || null, effort: null });
        }}
      />
    </div>
    {choice != null && <div className="settings-row settings-choice">
      <div className="settings-text">
        <span className="settings-name">{t('Quick model')}</span>
        {error && <p role="alert">{error}</p>}
      </div>
      <AgentPicker
        label={t('Quick model')}
        refreshUsage={refreshUsage}
        agents={options}
        agent={activeAgent}
        model={activeModel}
        effort={activeEffort}
        singleAgent={single}
        noAgent={options.length === 0}
        disabled={choice === undefined}
        reconnecting={reconnecting}
        onReconnect={() => {
          if (!reconnect) return;
          setReconnecting(true);
          setError('');
          void reconnect().catch(failure => setError(failure instanceof Error ? failure.message : String(failure))).finally(() => setReconnecting(false));
        }}
        onSelect={(agent, selected) => save({ agent, model: selected || null, effort: null })}
        onChange={change => save({ agent: activeAgent, model: activeModel || null, effort: change.effort ?? null })}
      />
    </div>}
  </>;
}
