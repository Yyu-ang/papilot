import { useCallback, useEffect, useId, useState } from 'react';
import type { ConnectApi } from './connect/session-cleanup.ts';
import { ChipSelect } from './chip-select.tsx';
import { errorText, locale, t } from './i18n.ts';
import { copyText } from './owner-window.ts';
import './settings.css';

interface McpSession {
  id: string;
  label: string;
  projectId: string;
  projectName: string | null;
  createdAt: number;
  expiresAt: number;
  lastUsedAt: number | null;
}

interface McpConnector {
  id: string;
  name: string;
  projectId: string;
  projectName: string | null;
  createdAt: number;
  lastUsedAt: number | null;
}

interface McpPendingApproval {
  id: string;
  clientName: string;
  createdAt: number;
  expiresAt: number;
}

interface McpSettingsState {
  localEnabled: boolean;
  remoteEnabled: boolean;
  projects: { id: string; name: string }[];
  endpoints: string[];
  sessions: McpSession[];
  connectors: McpConnector[];
  pendingApprovals: McpPendingApproval[];
  token?: string;
}

/** MCP switches and remote authorization. Local tools serve agents on this
 *  computer; the remote endpoint serves outside models with a bearer token.
 *  The two are independent, and this page is managed only from this computer. */
export function McpSettings({ api }: { api: ConnectApi }) {
  const localSwitchId = useId(), remoteSwitchId = useId();
  const [state, setState] = useState<McpSettingsState | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');
  const [newToken, setNewToken] = useState('');
  const [projectId, setProjectId] = useState('*');
  const [label, setLabel] = useState('');
  const [approvalCodes, setApprovalCodes] = useState<Record<string, string>>({});
  const [approvalProjects, setApprovalProjects] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    try {
      setState(await api<McpSettingsState>('/mcp-settings'));
      setUnavailable(false);
    } catch {
      setUnavailable(true);
    }
  }, [api]);

  useEffect(() => { void load(); }, [load]);

  async function act(run: () => Promise<McpSettingsState>) {
    setBusy(true);
    setError('');
    try {
      const next = await run();
      setState(next);
      if (next.token) setNewToken(next.token);
      return next;
    } catch (failure) {
      setError(errorText(failure instanceof Error ? failure.message : String(failure)));
      void load();
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function copy(value: string) {
    if (await copyText(value)) {
      setCopied(value);
      window.setTimeout(() => setCopied(current => current === value ? '' : current), 2000);
    }
  }

  if (unavailable) {
    return <div className="settings-page mcp-settings"><section>
      <h3 className="settings-section-title">MCP</h3>
      <div className="settings-card settings-card-body"><p>{t('MCP settings are only available on this computer.')}</p></div>
    </section></div>;
  }
  if (!state) return null;

  const formatDate = (ms: number) => {
    try { return new Intl.DateTimeFormat(locale(), { dateStyle: 'medium' }).format(new Date(ms)); } catch { return ''; }
  };

  return <div className="settings-page mcp-settings">
    <section>
      <h3 className="settings-section-title">MCP</h3>
      <div className="settings-card">
        <div className="settings-row settings-choice">
          <div className="settings-text">
            <label htmlFor={localSwitchId}><strong>{t('Local MCP tools')}</strong></label>
            <p>{t('Give agents running on this computer Papilot tools for the paper, its notes and its cited works during a task. Turning this off removes the tools from new tasks.')}</p>
            {error && <p className="settings-warning" role="alert">{error}</p>}
          </div>
          <input id={localSwitchId} type="checkbox" className="switch" role="switch" checked={state.localEnabled} disabled={busy}
            onChange={event => void act(() => api<McpSettingsState>('/mcp-settings', { localEnabled: event.target.checked }))}/>
        </div>
        <div className="settings-row settings-choice">
          <div className="settings-text">
            <label htmlFor={remoteSwitchId}><strong>{t('Remote MCP endpoint')}</strong></label>
            <p>{t('Let an outside model, such as ChatGPT or Claude, work on a paper through the MCP endpoint below, with file and terminal access to the paper folder. It connects with OAuth and gets nothing until you approve it here with the 6-digit code it shows; while this is off, every request is refused.')}</p>
          </div>
          <input id={remoteSwitchId} type="checkbox" className="switch" role="switch" checked={state.remoteEnabled} disabled={busy}
            onChange={event => void act(() => api<McpSettingsState>('/mcp-settings', { remoteEnabled: event.target.checked }))}/>
        </div>
        <div className="settings-row">
          <div className="settings-text">
            <strong>{t('Endpoint addresses')}</strong>
            {state.endpoints.map(endpoint => <div key={endpoint} className="mcp-endpoint-row">
              <code>{endpoint}</code>
              <button type="button" className="button secondary compact" onClick={() => void copy(endpoint)}>
                {copied === endpoint ? t('Copied') : t('Copy')}
              </button>
            </div>)}
            <p>{t('Use the local network or Connect address from another device; the first address works only on this computer.')}</p>
          </div>
        </div>
      </div>
    </section>
    <section>
      <h3 className="settings-section-title">{t('Remote authorization')}</h3>
      <div className="settings-card">
        {state.pendingApprovals.map(pending => <div key={pending.id} className="settings-row settings-choice">
          <div className="settings-text">
            <strong>{t('{name} wants to connect', { name: pending.clientName })}</strong>
            <p>{t('Enter the 6-digit code it shows, choose the paper it may work on, and approve. Registration alone gives it nothing.')}</p>
            <div className="mcp-endpoint-row">
              <input className="mcp-label-input" type="text" inputMode="numeric" maxLength={6} disabled={busy}
                aria-label={t('Approval code')} placeholder="000000"
                value={approvalCodes[pending.id] || ''}
                onChange={event => setApprovalCodes(current => ({ ...current, [pending.id]: event.target.value }))}/>
              <ChipSelect label={t('Paper')} value={approvalProjects[pending.id] || '*'}
                onChange={value => setApprovalProjects(current => ({ ...current, [pending.id]: value }))}
                options={[{ value: '*', label: t('All papers') }, ...state.projects.map(project => ({ value: project.id, label: project.name }))]}/>
            </div>
          </div>
          <div>
            <button type="button" className="button secondary compact" disabled={busy || (approvalCodes[pending.id] || '').length !== 6}
              onClick={() => void act(() => api<McpSettingsState>('/mcp-settings/connectors/approve', {
                approvalId: pending.id, code: approvalCodes[pending.id], projectId: approvalProjects[pending.id] || '*',
              }))}>{t('Approve')}</button>
            <button type="button" className="button secondary compact" disabled={busy}
              onClick={() => void act(() => api<McpSettingsState>('/mcp-settings/connectors/reject', { id: pending.id }))}>{t('Reject')}</button>
          </div>
        </div>)}
        {state.connectors.length > 0 && <div className="settings-row">
          <div className="settings-text">
            <strong>{t('Approved connectors')}</strong>
            {state.connectors.map(connector => <div key={connector.id} className="lan-device-row">
              <span>{connector.name}
                <small>
                  {connector.projectName ?? t('All papers')}
                  {' · '}{t('Approved {date}', { date: formatDate(connector.createdAt) })}
                  {connector.lastUsedAt ? ` · ${t('Last used {date}', { date: formatDate(connector.lastUsedAt) })}` : ''}
                </small>
              </span>
              <button type="button" className="button secondary compact" disabled={busy}
                onClick={() => void act(() => api<McpSettingsState>('/mcp-settings/connectors/revoke', { id: connector.id }))}>{t('Revoke')}</button>
            </div>)}
          </div>
        </div>}
        <div className="settings-row settings-choice">
          <div className="settings-text">
            <strong>{t('Create a token')}</strong>
            <p>{t('A static token works only from this computer, for local clients. Outside models must use OAuth approval above. Treat a token like a password.')}</p>
          </div>
        </div>
        <div className="settings-row settings-choice">
          <div className="settings-text"><span className="settings-name">{t('Paper')}</span></div>
          <ChipSelect label={t('Paper')} value={projectId} onChange={setProjectId}
            options={[{ value: '*', label: t('All papers') }, ...state.projects.map(project => ({ value: project.id, label: project.name }))]}/>
        </div>
        <div className="settings-row settings-choice">
          <div className="settings-text"><span className="settings-name">{t('Label')}</span><p>{t('For example, the name of the model or connector using it.')}</p></div>
          <input className="mcp-label-input" type="text" value={label} maxLength={120} disabled={busy}
            aria-label={t('Label')} placeholder="ChatGPT" onChange={event => setLabel(event.target.value)}/>
        </div>
        <div className="settings-row settings-choice">
          <div className="settings-text">
            {newToken
              ? <><p className="settings-warning" role="note">{t('Copy this token now. It is shown only once.')}</p>
                <div className="mcp-endpoint-row"><code className="mcp-token-value">{newToken}</code>
                  <button type="button" className="button secondary compact" onClick={() => void copy(newToken)}>
                    {copied === newToken ? t('Copied') : t('Copy token')}
                  </button>
                </div></>
              : <p>{t('The token is shown only once, when you create it.')}</p>}
          </div>
          <button type="button" className="button secondary compact" disabled={busy}
            onClick={() => void act(() => api<McpSettingsState>('/mcp-settings/tokens', { projectId, label: label.trim() }))}>
            {t('Create token')}
          </button>
        </div>
        {state.sessions.length > 0 && <div className="settings-row">
          <div className="settings-text">
            <strong>{t('Tokens')}</strong>
            {state.sessions.map(session => <div key={session.id} className="lan-device-row">
              <span>{session.label}
                <small>
                  {session.projectName ?? t('All papers')}
                  {' · '}{t('Expires {date}', { date: formatDate(session.expiresAt) })}
                  {session.lastUsedAt ? ` · ${t('Last used {date}', { date: formatDate(session.lastUsedAt) })}` : ''}
                </small>
              </span>
              <button type="button" className="button secondary compact" disabled={busy}
                onClick={() => void act(() => api<McpSettingsState>('/mcp-settings/tokens/revoke', { id: session.id }))}>{t('Revoke')}</button>
            </div>)}
          </div>
        </div>}
      </div>
    </section>
  </div>;
}
