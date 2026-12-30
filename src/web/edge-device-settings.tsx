import { useCallback, useEffect, useState } from 'react';
import type { ConnectApi } from './connect/session-cleanup.ts';
import { errorText, locale, t } from './i18n.ts';
import { copyText } from './owner-window.ts';
import { ErrorReportView } from '../../engine/src/web/ErrorReport.tsx';
import { buildErrorReport } from '../../engine/src/core/error-report.ts';
import type { McpSettingsState } from './mcp-settings.tsx';
import './settings.css';

interface PairingCreated { pairingId: string; code: string; expiresAt: number | null; pairingAddress: string }
interface PendingConnector { requestId: string; clientName: string | null; status: string; createdAt: number; expiresAt: number }

/** Edge enrollment, pairing and connector approval for remote MCP. Folded
 *  into the remote card on the Connections page. */
export function EdgeDeviceSettings({ state, api, onState }: {
  state: McpSettingsState;
  api: ConnectApi;
  onState: (state: McpSettingsState) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');
  const [edgeOrigin, setEdgeOrigin] = useState(state.edge.origin);
  const [pairingId, setPairingId] = useState('');
  const [pairingCode, setPairingCode] = useState('');
  const [deviceName, setDeviceName] = useState('');
  const [newPairing, setNewPairing] = useState<PairingCreated | null>(null);
  const [pending, setPending] = useState<PendingConnector[]>([]);
  const [pendingStatus, setPendingStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [pendingLoadedAt, setPendingLoadedAt] = useState<number | null>(null);
  const [pendingError, setPendingError] = useState('');
  const [approveCodes, setApproveCodes] = useState<Record<string, string>>({});
  const [approveNotice, setApproveNotice] = useState('');

  useEffect(() => { setEdgeOrigin(state.edge.origin); }, [state.edge.origin]);

  const loadPending = useCallback(async () => {
    setPendingStatus(current => current === 'idle' ? 'loading' : current);
    try {
      const next = await api<{ pending?: PendingConnector[] }>('/mcp-settings/connectors');
      setPending(Array.isArray(next?.pending) ? next.pending : []);
      setPendingLoadedAt(Date.now());
      setPendingError('');
      setPendingStatus('ready');
    } catch (failure) {
      setPendingError(errorText(failure instanceof Error ? failure.message : String(failure)));
      setPendingStatus('error');
    }
  }, [api]);

  useEffect(() => {
    if (!state.edge.enrolled) return;
    void loadPending();
    const timer = window.setInterval(() => void loadPending(), 3000);
    return () => window.clearInterval(timer);
  }, [state.edge.enrolled, loadPending]);

  async function act(run: () => Promise<McpSettingsState>) {
    setBusy(true);
    setError('');
    try {
      const next = await run();
      onState(next);
      return next;
    } catch (failure) {
      setError(errorText(failure instanceof Error ? failure.message : String(failure)));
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

  const formatDate = (ms: number) => {
    try { return new Intl.DateTimeFormat(locale(), { dateStyle: 'medium' }).format(new Date(ms)); } catch { return ''; }
  };
  const formatDateTime = (ms: number) => {
    try { return new Intl.DateTimeFormat(locale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(ms)); } catch { return ''; }
  };

  async function decideConnector(requestId: string, approve: boolean) {
    setBusy(true);
    setError('');
    setApproveNotice('');
    try {
      await api(approve ? '/mcp-settings/connectors/approve' : '/mcp-settings/connectors/cancel',
        approve ? { requestId, code: approveCodes[requestId] ?? '' } : { requestId });
      setApproveCodes(current => ({ ...current, [requestId]: '' }));
      setApproveNotice(approve ? t('Connector approved.') : t('Connector request rejected.'));
      await loadPending();
    } catch (failure) {
      setError(errorText(failure instanceof Error ? failure.message : String(failure)));
      await loadPending();
    } finally {
      setBusy(false);
    }
  }

  return <div className="edge-device-settings">
    {error && <ErrorReportView report={buildErrorReport({ operation: 'Edge device request failed', message: error, step: 'Remote MCP' })} />}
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
              <button type="button" className="button secondary compact" onClick={event => void copy(newPairing.pairingAddress, event.currentTarget)}>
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
        <p>{t('When an outside model asks to connect, its request appears here. Enter the 6-digit code shown on its approval page to approve it from this computer.')}</p>
        {approveNotice && <p role="status">{approveNotice}</p>}
        {!state.edge.enrolled
          ? <p>{t('Enroll this computer first; only an enrolled device can approve connectors.')}</p>
          : <>
              {!pendingLoadedAt && pendingStatus !== 'error' && <p role="status">{t('Loading pending connector requests…')}</p>}
              {pendingStatus === 'error' && <p className="settings-warning" role="alert">{t('Could not refresh pending connector requests: {error}', { error: pendingError || t('Check your connection and try again.') })}</p>}
              {pendingLoadedAt && <p role="status">{t('Last checked {time}', { time: formatDateTime(pendingLoadedAt) })}</p>}
              {pending.length === 0
                ? pendingLoadedAt && <p>{t('No connector is waiting for approval.')}</p>
                : pending.map(request => <div key={request.requestId} className="mcp-endpoint-row">
                <span className="settings-name">{request.clientName || t('Connector')}</span>
                <span>{formatDateTime(request.createdAt)}</span>
                <input className="mcp-label-input" type="text" inputMode="numeric" maxLength={6}
                  value={approveCodes[request.requestId] ?? ''} disabled={busy || request.status !== 'pending'}
                  aria-label={t('Approval code')} placeholder="000000"
                  onChange={event => setApproveCodes(current => ({ ...current, [request.requestId]: event.target.value }))}/>
                <button type="button" className="button secondary compact"
                  disabled={busy || request.status !== 'pending' || (approveCodes[request.requestId] ?? '').length !== 6}
                  onClick={() => void decideConnector(request.requestId, true)}>
                  {t('Approve')}
                </button>
                <button type="button" className="button secondary compact" disabled={busy}
                  onClick={() => void decideConnector(request.requestId, false)}>
                  {t('Reject')}
                </button>
              </div>)}
            </>}
        <p>{t('The operator CLI still works as an alternative:')} <code>npm run connector -- approve &lt;request-id&gt;</code></p>
      </div>
    </div>
  </div>;
}
