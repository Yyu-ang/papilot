import { useCallback, useEffect, useRef, useState } from 'react';
import type { ConnectState } from '../shared.ts';
import type { ConnectApi } from './connect/session-cleanup.ts';
import { errorText, locale, t } from './i18n.ts';
import { copyText } from './owner-window.ts';
import { ErrorReportView } from '../../engine/src/web/ErrorReport.tsx';
import { buildErrorReport } from '../../engine/src/core/error-report.ts';
import { ConnectSettings } from './connect/connect-settings.tsx';
import { EdgeDeviceSettings } from './edge-device-settings.tsx';
import type { McpSettingsState } from './mcp-settings.tsx';
import './settings.css';

interface LanStatus {
  enabled: boolean;
  listening: boolean;
  port: number;
  addresses: string[];
  pairingCode: string | null;
  pairingCodeExpiresAt: string | null;
  devices: { id: string; name: string; createdAt: string; lastSeenAt: string }[];
  error: string | null;
}

/** One Connections page for the three separate channels: local MCP, LAN
 *  access and remote MCP. Each card keeps its own runtime status, address,
 *  copy button and channel controls. */
export function ConnectionsSettings({
  connect,
  lanApi,
  mcpApi,
  onOpenAccount,
  onOpenMcpSettings,
}: {
  connect?: { state: ConnectState; api: ConnectApi; onChanged: () => Promise<void> };
  lanApi?: ConnectApi;
  mcpApi?: ConnectApi;
  onOpenAccount: () => void;
  onOpenMcpSettings?: () => void;
}) {
  const [mcp, setMcp] = useState<McpSettingsState | null>(null);
  const [mcpUnavailable, setMcpUnavailable] = useState(!mcpApi);
  const [lan, setLan] = useState<LanStatus | null>(null);
  const [lanUnavailable, setLanUnavailable] = useState(!lanApi);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [lanError, setLanError] = useState('');
  const [portDraft, setPortDraft] = useState('');
  const [copiedKey, setCopiedKey] = useState('');
  const [copyFailedKey, setCopyFailedKey] = useState('');
  const portInput = useRef<HTMLInputElement>(null);

  const callLan = (route: string, body?: unknown) => {
    if (!lanApi) return Promise.reject(new Error(t('Local network settings are only available on this computer.')));
    return lanApi<LanStatus>(route, body);
  };

  const loadMcp = useCallback(async () => {
    if (!mcpApi) return;
    try {
      const next = await mcpApi<McpSettingsState>('/mcp-settings');
      setMcp(next);
      setMcpUnavailable(false);
    } catch {
      setMcpUnavailable(true);
    }
  }, [mcpApi]);

  const loadLan = useCallback(async (options?: { keepPortDraft?: boolean }) => {
    if (!lanApi) return;
    try {
      const next = await lanApi<LanStatus>('/lan');
      setLan(next);
      setLanUnavailable(false);
      if (!options?.keepPortDraft) setPortDraft(String(next.port));
    } catch {
      setLanUnavailable(true);
    }
  }, [lanApi]);

  useEffect(() => { void loadMcp(); }, [loadMcp]);
  useEffect(() => { void loadLan(); }, [loadLan]);

  useEffect(() => {
    if (!mcpApi) return;
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') void loadMcp(); }, 5000);
    return () => window.clearInterval(timer);
  }, [mcpApi, loadMcp]);

  useEffect(() => {
    if (!lanApi) return;
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') void loadLan({ keepPortDraft: true }); }, 5000);
    return () => window.clearInterval(timer);
  }, [lanApi, loadLan]);

  async function copy(key: string, value: string, node: Node | null) {
    if (!value) return;
    const ok = await copyText(value, node);
    if (ok) {
      setCopiedKey(key);
      setCopyFailedKey('');
      window.setTimeout(() => setCopiedKey(current => current === key ? '' : current), 2000);
    } else {
      setCopyFailedKey(key);
      setCopiedKey('');
      window.setTimeout(() => setCopyFailedKey(current => current === key ? '' : current), 3000);
    }
  }

  async function updateMcp(body: Record<string, unknown>, path = '/mcp-settings') {
    if (!mcpApi) return;
    setBusy('mcp');
    setError('');
    try {
      setMcp(await mcpApi<McpSettingsState>(path, body));
    } catch (failure) {
      setError(errorText(failure instanceof Error ? failure.message : String(failure)));
      void loadMcp();
    } finally {
      setBusy('');
    }
  }

  async function actLan(run: () => Promise<LanStatus>, keepPortDraft = false) {
    if (!lanApi) return;
    setBusy('lan');
    setLanError('');
    try {
      const next = await run();
      setLan(next);
      if (!keepPortDraft) setPortDraft(String(next.port));
    } catch (failure) {
      setLanError(errorText(failure instanceof Error ? failure.message : String(failure)));
      void loadLan({ keepPortDraft });
    } finally {
      setBusy('');
    }
  }

  if (mcpUnavailable && lanUnavailable && !connect) {
    return <div className="settings-page connections-page"><section>
      <h3 className="settings-section-title">{t('Connections')}</h3>
      <div className="settings-card settings-card-body"><p>{t('Connection settings are only available on this computer.')}</p></div>
    </section></div>;
  }

  const localEndpoint = mcp?.localEndpoint || mcp?.endpoints.find(value => value.startsWith('http://127.0.0.1:')) || '';
  const edgeUrl = mcp?.edge.origin ? `${mcp.edge.origin.replace(/\/$/, '')}/mcp` : '';
  const connectOnline = Boolean(connect?.state.linked && connect.state.tunnel.state === 'connected');
  const localOnline = Boolean(mcp && mcp.remoteEnabled && mcp.localEnabled);
  const lanOnline = Boolean(lan?.listening);
  const toolHealth = mcp?.toolHealth;
  const toolHealthy = toolHealth ? toolHealth.ok : true;
  const remoteConnected = Boolean(mcp && mcp.remoteEnabled && mcp.edge.enrolled && mcp.edge.linkConnected);
  const remoteOnline = remoteConnected && toolHealthy;
  const workstationOnline = remoteOnline || connectOnline;

  const localReasons: string[] = [];
  if (mcp && !mcp.remoteEnabled) localReasons.push(t('MCP endpoint is turned off.'));
  if (mcp && !mcp.localEnabled) localReasons.push(t('Local MCP tools are turned off.'));
  const localReason = mcp ? localReasons.join(' ') : t('MCP settings are only available on this computer.');
  const lanReason = !lan
    ? (lanUnavailable ? t('Connection settings are only available on this computer.') : t('Checking LAN access…'))
    : !lan.enabled
      ? t('LAN access is turned off.')
      : lan.error
        ? errorText(lan.error)
        : !lan.listening
          ? t('The LAN listener is not running.')
          : '';
  const remoteReason = !mcp
    ? (mcpUnavailable ? t('MCP settings are only available on this computer.') : t('Checking remote MCP…'))
    : !mcp.remoteEnabled
      ? t('Remote MCP is turned off.')
      : !mcp.edge.enrolled
        ? t('This computer is not enrolled with an Edge yet.')
        : !mcp.edge.linkConnected
          ? mcp.edge.linkError || t('Edge link is not connected.')
          : !toolHealthy
            ? toolHealth?.lastError?.message || 'Remote MCP tools are failing.'
            : '';

  const offlineParts = [
    ...(mcp && !localOnline ? [`${t('Local MCP')}: ${localReason}`] : []),
    ...(!lanOnline && (!lanUnavailable || lan) ? [`${t('LAN access')}: ${lanReason}`] : []),
    ...(mcp && !remoteOnline ? [`${t('Remote MCP')}: ${remoteReason}`] : []),
  ];
  const loading = (Boolean(mcpApi) && !mcp && !mcpUnavailable) || (Boolean(lanApi) && !lan && !lanUnavailable);
  const overall = loading
    ? t('Checking connection status…')
    : offlineParts.length
      ? `${workstationOnline ? t('Workstation online') : t('Workstation offline')} · ${offlineParts.join(' · ')}`
      : t('Workstation online · all channels online');

  const copyLabel = (key: string) => copiedKey === key ? t('Copied') : copyFailedKey === key ? t('Copy failed') : t('Copy');

  const formatDate = (iso: string) => {
    try { return new Intl.DateTimeFormat(locale(), { dateStyle: 'medium' }).format(new Date(iso)); } catch { return ''; }
  };

  const formatTime = (iso: string) => {
    try { return new Intl.DateTimeFormat(locale(), { timeStyle: 'short' }).format(new Date(iso)); } catch { return ''; }
  };

  return <div className="settings-page connections-page">
    <p className={'connections-summary' + (offlineParts.length ? ' is-attention' : '')} role="status">{overall}</p>
    {error && <ErrorReportView report={buildErrorReport({ operation: 'MCP connection request failed', message: error, step: 'Connections' })} compact />}

    <section className="settings-card connections-card" aria-label={t('Local MCP')}>
      <div className="connections-card-head">
        <div>
          <h3 className="connections-card-title">{t('Local MCP')}</h3>
          <p className="connections-purpose">{t('For AI tools running on this computer.')}</p>
        </div>
        <span className={'connections-status' + (localOnline ? '' : ' is-offline')}>
          {localOnline ? t('Online') : t('Offline')}
        </span>
      </div>
      {localEndpoint
        ? <div className="connections-address-row">
            <code>{localEndpoint}</code>
            <button type="button" className="button secondary compact" onClick={event => void copy('local', localEndpoint, event.currentTarget)}>
              {copyLabel('local')}
            </button>
          </div>
        : <p className="connections-muted">{mcpUnavailable ? t('MCP settings are only available on this computer.') : t('Checking local endpoint…')}</p>}
      {mcp && <div className="connections-meta">
        <span>{t('Local MCP port {port}', { port: String(mcp.localMcpPort ?? '—') })}</span>
        {!localOnline && <span className="connections-reason">{localReason}</span>}
      </div>}
      {mcp?.localMcpPortConflict && <p className="settings-warning" role="alert">
        {t('Local MCP port {configured} is in use, so this launch uses port {bound} instead. The saved port stays {configured}. Quit the app using port {configured} and restart Papilot to use it again.', {
          configured: String(mcp.localMcpPortConflict.configuredPort),
          bound: String(mcp.localMcpPortConflict.boundPort),
        })}
      </p>}
      {!localOnline && mcp && <div className="connections-actions">
        {!mcp.localEnabled && <button type="button" className="button secondary compact" disabled={Boolean(busy)}
          onClick={() => void updateMcp({ localEnabled: true })}>{t('Turn on local MCP tools')}</button>}
        {!mcp.remoteEnabled && <button type="button" className="button secondary compact" disabled={Boolean(busy)}
          onClick={() => void updateMcp({ remoteEnabled: true })}>{t('Turn on MCP endpoint')}</button>}
        {onOpenMcpSettings && <button type="button" className="button ghost compact" onClick={onOpenMcpSettings}>{t('MCP settings')}</button>}
      </div>}
    </section>

    <section className="settings-card connections-card" aria-label={t('LAN access')}>
      <div className="connections-card-head">
        <div>
          <h3 className="connections-card-title">{t('LAN access')}</h3>
          <p className="connections-purpose">{t('For the phone app and other computers on the same LAN or overlay network.')}</p>
        </div>
        <span className={'connections-status' + (lanOnline ? '' : ' is-offline')}>
          {lanOnline ? t('Listening') : t('Offline')}
        </span>
      </div>
      {lan ? <>
        <div className="connections-port-row">
          <label htmlFor="connections-lan-port">{t('Port')}</label>
          <input ref={portInput} id="connections-lan-port" className="lan-port-input" type="number" min={1} max={65535}
            value={portDraft} disabled={Boolean(busy)} onChange={event => setPortDraft(event.target.value)}/>
          <button type="button" className="button secondary compact"
            disabled={Boolean(busy) || !/^\d+$/.test(portDraft) || Number(portDraft) < 1 || Number(portDraft) > 65535 || Number(portDraft) === lan.port}
            onClick={() => void actLan(() => callLan('/lan', { port: Number(portDraft) }), true)}>{t('Apply')}</button>
          <span className="connections-muted">{t('Default port 7275')}</span>
        </div>
        {lan.addresses.length
          ? lan.addresses.map(address => <div key={address} className="connections-address-row">
              <code>{address}</code>
              <button type="button" className="button secondary compact" onClick={event => void copy(`lan:${address}`, address, event.currentTarget)}>
                {copyLabel(`lan:${address}`)}
              </button>
            </div>)
          : <p className="connections-muted">{t('No network address found. Connect this computer to a network and reopen Settings.')}</p>}
        <div className="connections-meta">
          <span>{t('Port {port}', { port: String(lan.port) })}</span>
          {!lanOnline && <span className="connections-reason">{lanReason}</span>}
        </div>
        {lanError && <p className="settings-warning" role="alert">{lanError}</p>}
        {lan.error && <ErrorReportView report={buildErrorReport({ operation: 'LAN access failed', message: errorText(lan.error), step: 'LAN access' })} compact />}
        <div className="connections-actions">
          <label className="connections-switch-label">
            <input type="checkbox" className="switch" role="switch" checked={lan.enabled} disabled={Boolean(busy)}
              onChange={event => void actLan(() => callLan('/lan', { enabled: event.target.checked }))}/>
            <span>{t('Allow devices on this network')}</span>
          </label>
          {!lanOnline && <button type="button" className="button secondary compact" disabled={Boolean(busy)}
            onClick={() => void actLan(() => callLan('/lan', { enabled: true }))}>
            {lan.enabled ? t('Reconnect') : t('Turn on')}
          </button>}
        </div>
        <p className="settings-warning" role="note">{t('Plain HTTP, not encrypted: anyone on this network can read or change this traffic and steal the session cookie, and pairing does not protect it. The listener accepts connections on all IPv4 interfaces, not only the addresses listed here. Never forward this port on your router or expose it to the internet; open only trusted subnets in your firewall. A paired device has full access to all your workspaces, like this computer.')}</p>
        {lan.enabled && <div className="connections-detail-row">
          <div>
            <strong>{t('Pairing code')}</strong>
            <p>{lan.pairingCode ? t('Enter this code on the device within 10 minutes. It works once.') : t('Generate a code, then enter it on the device within 10 minutes. It works once.')}</p>
          </div>
          {lan.pairingCode && <code className="lan-pairing-code">{lan.pairingCode}</code>}
          {lan.pairingCode && lan.pairingCodeExpiresAt && <span className="connections-muted">{t('Expires {date}', { date: formatTime(lan.pairingCodeExpiresAt) })}</span>}
          <button type="button" className="button secondary compact" disabled={Boolean(busy)}
            onClick={() => void actLan(() => callLan('/lan/pairing-code', {}))}>
            {lan.pairingCode ? t('New code') : t('Generate code')}
          </button>
        </div>}
        {lan.devices.length > 0 && <div className="connections-detail-row connections-devices">
          <div>
            <strong>{t('Paired devices')}</strong>
            {lan.devices.map(device => <div key={device.id} className="lan-device-row">
              <span>{device.name}<small>{t('Paired {date}', { date: formatDate(device.createdAt) })}</small></span>
              <button type="button" className="button secondary compact" disabled={Boolean(busy)}
                onClick={() => void actLan(() => callLan('/lan/devices/revoke', { id: device.id }))}>{t('Revoke')}</button>
            </div>)}
            <button type="button" className="button ghost compact danger-text lan-revoke-all" disabled={Boolean(busy)}
              onClick={() => void actLan(() => callLan('/lan/devices/revoke', { all: true }))}>{t('Revoke all devices')}</button>
          </div>
        </div>}
        {lan.enabled && <p className="connections-muted">{t('Each paired device keeps access for 90 days, or until you revoke it. Turning access off disconnects devices but keeps them paired; turning it back on restores the ones that are neither revoked nor expired.')}</p>}
      </> : <p className="connections-muted">{lanUnavailable ? t('Local network settings are only available on this computer.') : t('Checking LAN access…')}</p>}
    </section>

    <section className="settings-card connections-card" aria-label={t('Remote MCP')}>
      <div className="connections-card-head">
        <div>
          <h3 className="connections-card-title">{t('Remote MCP')}</h3>
          <p className="connections-purpose">{t('For external AI clients over the internet.')}</p>
        </div>
        <span className={'connections-status' + (remoteOnline ? '' : ' is-offline')}>
          {remoteOnline ? t('Online') : t('Offline')}
        </span>
      </div>
      {edgeUrl
        ? <div className="connections-address-row">
            <code>{edgeUrl}</code>
            <button type="button" className="button secondary compact" onClick={event => void copy('remote', edgeUrl, event.currentTarget)}>
              {copyLabel('remote')}
            </button>
          </div>
        : <p className="connections-muted">{t('Set an Edge URL below to get the remote address.')}</p>}
      {mcp && <div className="connections-meta">
        <span>{workstationOnline ? t('Workstation online') : t('Workstation offline')}</span>
        {mcp.edge.workstationId && <span>{t('Workstation {id}', { id: mcp.edge.workstationId })}</span>}
        {!remoteOnline && <span className="connections-reason">{remoteReason}</span>}
      </div>}
      {mcp && <div className="connections-actions">
        {!mcp.remoteEnabled && <button type="button" className="button secondary compact" disabled={Boolean(busy)}
          onClick={() => void updateMcp({ remoteEnabled: true })}>{t('Turn on')}</button>}
        <button type="button" className="button secondary compact" disabled={Boolean(busy)}
          onClick={() => void updateMcp({}, '/mcp-settings/edge/reconnect')}>{t('Reconnect')}</button>
        {onOpenMcpSettings && <button type="button" className="button ghost compact" onClick={onOpenMcpSettings}>{t('MCP settings')}</button>}
      </div>}
      {mcp && <p className="connections-muted">{t('Remote connections reconnect automatically.')}</p>}
      {mcpApi && mcp && <details className="connections-advanced" open={!mcp.edge.enrolled}>
        <summary>{t('Edge device and connector approval')}</summary>
        <EdgeDeviceSettings state={mcp} api={mcpApi} onState={setMcp}/>
      </details>}
      {connect && <div className="connections-connect-panel">
        <ConnectSettings connect={connect.state} api={connect.api} onChanged={connect.onChanged} onOpenAccount={onOpenAccount}/>
      </div>}
    </section>

    <div className="connections-notes">
      <p>{t('Papilot Connect: this computer’s identity and remote relay; remote MCP requests arrive through it.')}</p>
      <p>{t('MCP: the interface AI uses to read and write papers; local and remote are two ways into the same interface.')}</p>
    </div>
  </div>;
}
