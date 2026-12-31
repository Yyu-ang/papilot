import { useCallback, useEffect, useId, useState } from 'react';
import type { ConnectApi } from './connect/session-cleanup.ts';
import { errorText, locale, t } from './i18n.ts';
import { copyText } from './owner-window.ts';
import { ErrorReportView } from '../../engine/src/web/ErrorReport.tsx';
import { buildErrorReport } from '../../engine/src/core/error-report.ts';
import './settings.css';

export interface McpSettingsState {
  localEnabled: boolean;
  remoteEnabled: boolean;
  projects: { id: string; name: string }[];
  workspaceRootIds: string[];
  workspaceAllPapers: boolean;
  workspaceRootsError: string | null;
  localEndpoint?: string;
  localMcpPort?: number;
  configuredLocalMcpPort?: number | null;
  localMcpPortConflict?: { configuredPort: number; boundPort: number; reason: 'in-use' } | null;
  edge: {
    origin: string;
    deviceId: string | null;
    workstationId: string | null;
    enrolled: boolean;
    linkConnected: boolean;
    linkError: string | null;
  };
  toolHealth?: {
    ok: boolean;
    lastSuccessAt: number | null;
    lastError: { at: number; tool: string; step: string; cause: string; next: string; message: string } | null;
    consecutiveFailures: number;
    totalCalls: number;
    totalFailures: number;
  };
  staticBearer: { configured: boolean; createdAt: number | null; expiresAt: number | null; source: string | null };
  endpoints: string[];
  staticBearerSecret?: string;
}

/** MCP switches, workspace roots and the static bearer. Connection addresses,
 *  status, Papilot Connect and Edge device setup live on the Connections page. */
export function McpSettings({ api, onOpenConnections }: { api: ConnectApi; onOpenConnections?: () => void }) {
  const localSwitchId = useId(), remoteSwitchId = useId();
  const [state, setState] = useState<McpSettingsState | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');
  const [newSecret, setNewSecret] = useState('');

  const load = useCallback(async () => {
    try {
      const next = await api<McpSettingsState>('/mcp-settings');
      setState(next);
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
      if (next.staticBearerSecret) setNewSecret(next.staticBearerSecret);
      return next;
    } catch (failure) {
      setError(errorText(failure instanceof Error ? failure.message : String(failure)));
      void load();
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function copy(value: string, node: Node | null) {
    if (await copyText(value, node)) {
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
  const toggleRoot = (projectId: string, checked: boolean) => {
    const workspaceRootIds = checked
      ? [...state.workspaceRootIds, projectId]
      : state.workspaceRootIds.filter(id => id !== projectId);
    void act(() => api<McpSettingsState>('/mcp-settings', { workspaceAllPapers: false, workspaceRootIds }));
  };

  return <div className="settings-page mcp-settings">
    <section>
      <h3 className="settings-section-title">MCP</h3>
      <div className="settings-card">
        {onOpenConnections && <div className="settings-row settings-choice">
          <div className="settings-text">
            <strong>{t('Connections')}</strong>
            <p>{t('Local, LAN and remote addresses, connection status and device setup are on the Connections page.')}</p>
          </div>
          <button type="button" className="button secondary compact" onClick={onOpenConnections}>{t('Open Connections')}</button>
        </div>}
        <div className="settings-row settings-choice">
          <div className="settings-text">
            <label htmlFor={localSwitchId}><strong>{t('Local MCP tools')}</strong></label>
            <p>{t('Give agents running on this computer Papilot tools for the paper, its notes and its cited works during a task. Turning this off removes the tools from new tasks.')}</p>
            {error && <ErrorReportView report={buildErrorReport({ operation: 'MCP request failed', message: error, step: 'MCP' })} />}
          </div>
          <input id={localSwitchId} type="checkbox" className="switch" role="switch" checked={state.localEnabled} disabled={busy}
            onChange={event => void act(() => api<McpSettingsState>('/mcp-settings', { localEnabled: event.target.checked }))}/>
        </div>
        <div className="settings-row settings-choice">
          <div className="settings-text">
            <label htmlFor={remoteSwitchId}><strong>{t('Remote MCP')}</strong></label>
            <p>{t('Let an outside model, such as ChatGPT or Claude, work on the workspace-root papers below through your Cloudflare Edge, with file and terminal access to those paper folders. OAuth and connector approval happen at the Edge; while this is off, the local endpoint and the Edge link both refuse everything.')}</p>
          </div>
          <input id={remoteSwitchId} type="checkbox" className="switch" role="switch" checked={state.remoteEnabled} disabled={busy}
            onChange={event => void act(() => api<McpSettingsState>('/mcp-settings', { remoteEnabled: event.target.checked }))}/>
        </div>
      </div>
    </section>
    <section>
      <h3 className="settings-section-title">{t('Workspace roots')}</h3>
      <div className="settings-card">
        <div className="settings-row">
          <div className="settings-text">
            <p>{t('The papers a remote session may reach. All papers are reachable by default; turn that off and check a subset to restrict the session.')}</p>
            {state.workspaceRootsError && <ErrorReportView report={buildErrorReport({ operation: 'MCP workspace roots failed', message: state.workspaceRootsError, step: 'MCP' })} />}
          </div>
        </div>
        <div className="settings-row settings-choice">
          <div className="settings-text"><span className="settings-name">{t('All papers')}</span></div>
          <input type="checkbox" className="switch" role="switch" aria-label={t('All papers')}
            checked={state.workspaceAllPapers} disabled={busy}
            onChange={event => void act(() => api<McpSettingsState>('/mcp-settings',
              event.target.checked
                ? { workspaceAllPapers: true }
                : { workspaceAllPapers: false, workspaceRootIds: [] }))}/>
        </div>
        {state.projects.map(project => <div key={project.id} className="settings-row settings-choice">
          <div className="settings-text"><span className="settings-name">{project.name}</span></div>
          <input type="checkbox" className="switch" role="switch" aria-label={project.name}
            checked={state.workspaceAllPapers || state.workspaceRootIds.includes(project.id)}
            disabled={busy || state.workspaceAllPapers}
            onChange={event => toggleRoot(project.id, event.target.checked)}/>
        </div>)}
      </div>
    </section>
    <section>
      <h3 className="settings-section-title">{t('Static bearer')}</h3>
      <div className="settings-card">
        <div className="settings-row settings-choice">
          <div className="settings-text">
            <p>{state.staticBearer.configured
              ? t('One static bearer is configured for local clients on this computer. It never works from another device or through the Edge.')
              : t('No static bearer is configured. Local clients on this computer can still use loopback access without a token.')}</p>
            {state.staticBearer.expiresAt && <p>{t('Expires {date}', { date: formatDate(state.staticBearer.expiresAt) })}</p>}
            {newSecret && <><p className="settings-warning" role="note">{t('Copy this static bearer now. It is shown only once.')}</p>
              <div className="mcp-endpoint-row"><code className="mcp-token-value">{newSecret}</code>
                <button type="button" className="button secondary compact" onClick={event => void copy(newSecret, event.currentTarget)}>
                  {copied === newSecret ? t('Copied') : t('Copy')}
                </button>
              </div></>}
          </div>
          <div>
            <button type="button" className="button secondary compact" disabled={busy}
              onClick={() => void act(() => api<McpSettingsState>('/mcp-settings/static-bearer/rotate', {}))}>
              {state.staticBearer.configured ? t('Rotate') : t('Generate')}
            </button>
            {state.staticBearer.configured && <button type="button" className="button secondary compact" disabled={busy}
              onClick={() => void act(() => api<McpSettingsState>('/mcp-settings/static-bearer/revoke', {}))}>
              {t('Revoke')}
            </button>}
          </div>
        </div>
      </div>
    </section>
  </div>;
}
