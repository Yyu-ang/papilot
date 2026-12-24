import { useId, useState } from 'react';
import { AgentPicker, type AgentOption } from './agent-picker.tsx';
import { agentLabel } from './agent-choice.ts';
import { saveCommitMessageAgent, useCommitMessageAgent, saveConflictAgent, useConflictAgent, type CommitMessageAgent, type CommitMessageChoice } from './commit-agent-preferences.ts';
import { t } from './i18n.ts';
import { modelServiceTier } from '../shared.ts';
import type { RefreshUsage } from './usage.tsx';

type AgentSettingsProps = { current: CommitMessageChoice; agents: AgentOption[]; reconnect?: () => Promise<void>; refreshUsage?: RefreshUsage };

export function CommitAgentSettings(props: AgentSettingsProps) {
  return <HelperAgentSettings {...props} preference={useCommitMessageAgent()} save={saveCommitMessageAgent}
    label={t('Commit-message agent')} follow={t('Follow current conversation')}
    detail={t('Use the active conversation’s model and effort for commit messages.')}/>;
}

export function ConflictAgentSettings(props: AgentSettingsProps) {
  return <HelperAgentSettings {...props} preference={useConflictAgent()} save={saveConflictAgent}
    label={t('Conflict-resolution agent')} pickerLabel={t('Conflict-resolution agent')} follow={t('Follow current conversation for conflicts')}
    detail={t('Use the active conversation’s model to resolve Git conflicts and overlapping edits.')}/>;
}

function HelperAgentSettings({ current, agents, reconnect, refreshUsage, preference, save, label, pickerLabel, follow, detail }: AgentSettingsProps & {
  preference: CommitMessageAgent; save: (value: CommitMessageAgent) => void; label: string; pickerLabel?: string; follow: string; detail: string;
}) {
  const id = useId();
  const [reconnecting, setReconnecting] = useState(false), [error, setError] = useState('');
  const following = preference === 'conversation';
  const options = agents.some(item => item.value === current.agent) ? agents : [...agents, { value: current.agent, label: agentLabel(current.agent), runtime: { connected: false, authenticated: false, installed: false, account: null, error: null, models: [] } }];
  return <>
    <div className="settings-row settings-toggle">
      <div className="settings-text">
        <label className="settings-name" htmlFor={id}>{follow}</label>
        <p id={`${id}-detail`}>{detail}</p>
      </div>
      <input id={id} type="checkbox" role="switch" className="switch" aria-describedby={`${id}-detail`} checked={following} onChange={event => save(event.target.checked ? 'conversation' : current)}/>
    </div>
    <div className="settings-row settings-choice">
      <div className="settings-text"><span className="settings-name">{label}</span>{error && <p role="alert">{error}</p>}</div>
      <AgentPicker label={pickerLabel} refreshUsage={refreshUsage} agents={options} agent={current.agent} model={current.model} effort={current.effort} serviceTier={current.agent === 'codex' ? current.serviceTier || 'default' : undefined}
        reconnecting={reconnecting} onReconnect={() => { if (!reconnect) return; setReconnecting(true); setError(''); void reconnect().catch(error => setError(error instanceof Error ? error.message : String(error))).finally(() => setReconnecting(false)); }}
        onSelect={(agent, selected) => {
          const next = options.find(item => item.value === agent)?.runtime?.models.find(item => selected ? item.id === selected : item.isDefault);
          save({ agent, model: selected, effort: next?.efforts.includes(current.effort) ? current.effort : '', ...(agent === 'codex' ? { serviceTier: modelServiceTier(next, current.agent === agent ? current.serviceTier : undefined) } : {}) });
        }}
        onChange={change => save({ ...(following ? current : preference), ...change })}/>
    </div>
  </>;
}
