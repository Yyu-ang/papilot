import { useCallback, useEffect, useId, useState } from 'react';
import type { ConnectApi } from './connect/session-cleanup.ts';
import { errorText, locale, t } from './i18n.ts';
import { copyText } from './owner-window.ts';
import './settings.css';

interface McpSettingsState {
  localEnabled: boolean;
  remoteEnabled: boolean;
  projects: { id: string; name: string }[];
  workspaceRootIds: string[];
  workspaceAllPapers: boolean;
  workspaceRootsError: string | null;
  edge: {
    origin: string;
    deviceId: string | null;
    workstationId: string | null;
    enrolled: boolean;
    linkConnected: boolean;
    linkError: string | null;
  };
  staticBearer: { configured: boolean; createdAt: number | null; expiresAt: number | null; source: string | null };
  endpoints: string[];
  staticBearerSecret?: string;
}

interface PairingCreated { pairingId: string; code: string; expiresAt: number | null; pairingAddress: string }

/** MCP switches, workspace roots and Edge enrollment. OAuth for outside
 *  connectors lives at the Cloudflare Edge (herdr-mcp pattern): this page
 *  enrolls this computer as a device and picks the papers a remote session
 *  may reach. Connector approval happens in the operator CLI, not here. */
export function McpSettings({ api }: { api: ConnectApi }) {
  const localSwitchId = useId(), remoteSwitchId = useId();
  const [state, setState] = useState<McpSettingsState | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');
  const [edgeOrigin, setEdgeOrigin] = useState('');
  const [pairingId, setPairingId] = useState('');
  const [pairingCode, setPairingCode] = useState('');
  const [deviceName, setDeviceName] = useState('');
  const [newPairing, setNewPairing] = useState<PairingCreated | null>(null);
  const [newSecret, setNewSecret] = useState('');

  const load = useCallback(async () => {
    try {
      const next = await api<McpSettingsState>('/mcp-settings');
      setState(next);
      setEdgeOrigin(current => current || next.edge.origin);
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
            <label htmlFor={remoteSwitchId}><strong>{t('Remote MCP')}</strong></label>
            <p>{t('Let an outside model, such as ChatGPT or Claude, work on the workspace-root papers below through your Cloudflare Edge, with file and terminal access to those paper folders. OAuth and connector approval happen at the Edge; while this is off, the local endpoint and the Edge link both refuse everything.')}</p>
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
            <p>{t('The first address is the local endpoint and works only on this computer. Outside connectors use the Edge address.')}</p>
          </div>
        </div>
      </div>
    </section>
    <section>
      <h3 className="settings-section-title">{t('Workspace roots')}</h3>
      <div className="settings-card">
        <div className="settings-row">
          <div className="settings-text">
            <p>{t('The papers a remote session may reach. All papers are reachable by default; turn that off and check a subset to restrict the session.')}</p>
            {state.workspaceRootsError && <p className="settings-warning" role="alert">{state.workspaceRootsError}</p>}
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
      <h3 className="settings-section-title">{t('Edge device')}</h3>
      <div className="settings-card">
        <div className="settings-row settings-choice">
          <div className="settings-text">
            <span className="settings-name">{t('Edge origin')}</span>
            <p>{state.edge.enrolled
              ? t('Enrolled as device {deviceId}.', { deviceId: state.edge.deviceId ?? '' })
              : t('This computer is not enrolled with an Edge yet.')}</p>
            <p>{state.edge.linkConnected
              ? t('Edge link connected.')
              : state.edge.linkError || t('Edge link not connected.')}</p>
          </div>
          <div className="mcp-endpoint-row">
            <input className="mcp-label-input" type="url" value={edgeOrigin} disabled={busy}
              aria-label={t('Edge origin')} placeholder="https://papilot-edge.example.workers.dev"
              onChange={event => setEdgeOrigin(event.target.value)}/>
            <button type="button" className="button secondary compact" disabled={busy}
              onClick={() => void act(() => api<McpSettingsState>('/mcp-settings', { edgeOrigin: edgeOrigin.trim() }))}>
              {t('Save')}
            </button>
          </div>
        </div>
        <div className="settings-row">
          <div className="settings-text">
            <strong>{t('Enroll this computer')}</strong>
            <p>{t('Create a pairing on an enrolled computer (or bootstrap the first device with the operator CLI), then enter the pairing address or pairing ID and its 6-digit code here.')}</p>
            <div className="mcp-endpoint-row">
              <input className="mcp-label-input" type="text" value={pairingId} disabled={busy}
                aria-label={t('Pairing address or pairing ID')} placeholder="https://…/pair#pair_…"
                onChange={event => setPairingId(event.target.value)}/>
              <input className="mcp-label-input" type="text" inputMode="numeric" maxLength={6} value={pairingCode} disabled={busy}
                aria-label={t('Pairing code')} placeholder="000000"
                onChange={event => setPairingCode(event.target.value)}/>
              <input className="mcp-label-input" type="text" value={deviceName} maxLength={128} disabled={busy}
                aria-label={t('Device name')} placeholder={t('Device name')}
                onChange={event => setDeviceName(event.target.value)}/>
              <button type="button" className="button secondary compact"
                disabled={busy || !pairingId.trim() || pairingCode.length !== 6}
                onClick={() => void act(() => api<McpSettingsState>('/mcp-settings/device/enroll', pairingId.includes('/pair#')
                  ? { pairingAddress: pairingId.trim(), code: pairingCode, name: deviceName.trim() }
                  : { edgeOrigin: edgeOrigin.trim(), pairingId: pairingId.trim(), code: pairingCode, name: deviceName.trim() }))}>
                {t('Enroll')}
              </button>
            </div>
          </div>
        </div>
        <div className="settings-row settings-choice">
          <div className="settings-text">
            <strong>{t('Pair a new device')}</strong>
            {newPairing
              ? <><p className="settings-warning" role="note">{t('Copy this pairing now. The code is shown only once.')}</p>
                <div className="mcp-endpoint-row"><code className="mcp-token-value">{newPairing.pairingAddress}</code>
                  <button type="button" className="button secondary compact" onClick={() => void copy(newPairing.pairingAddress)}>
                    {copied === newPairing.pairingAddress ? t('Copied') : t('Copy')}
                  </button>
                </div>
                <p>{t('6-digit code: {code}', { code: newPairing.code })}{newPairing.expiresAt ? ` · ${t('Expires {date}', { date: formatDate(newPairing.expiresAt) })}` : ''}</p></>
              : <p>{t('Create a one-time pairing address and 6-digit code for another computer.')}</p>}
          </div>
          <button type="button" className="button secondary compact" disabled={busy || !state.edge.enrolled}
            onClick={() => {
              setBusy(true); setError('');
              api<PairingCreated>('/mcp-settings/device/pairing', {})
                .then(setNewPairing)
                .catch(failure => setError(errorText(failure instanceof Error ? failure.message : String(failure))))
                .finally(() => setBusy(false));
            }}>
            {t('Create pairing')}
          </button>
        </div>
        <div className="settings-row">
          <div className="settings-text">
            <strong>{t('Approve a connector')}</strong>
            <p>{t('Connector approval happens in the operator CLI on an enrolled computer, not on this page:')}</p>
            <div className="mcp-endpoint-row">
              <code>npm run connector -- approve &lt;request-id&gt;</code>
              <button type="button" className="button secondary compact" onClick={() => void copy('npm run connector -- approve <request-id>')}>
                {copied === 'npm run connector -- approve <request-id>' ? t('Copied') : t('Copy')}
              </button>
            </div>
          </div>
        </div>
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
                <button type="button" className="button secondary compact" onClick={() => void copy(newSecret)}>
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
