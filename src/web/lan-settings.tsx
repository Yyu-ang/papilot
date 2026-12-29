import { useCallback, useEffect, useId, useState } from 'react';
import type { ConnectApi } from './connect/session-cleanup.ts';
import { errorText, locale, t } from './i18n.ts';
import { ErrorReportView } from '../../engine/src/web/ErrorReport.tsx';
import { buildErrorReport } from '../../engine/src/core/error-report.ts';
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

/** Local-network access, beside Papilot Connect: paired devices on the same
 *  network reach this computer directly, without a Connect account. Managed
 *  only from this computer; the server refuses these settings elsewhere. */
export function LanSettings({ api }: { api: ConnectApi }) {
  const switchId = useId();
  const [status, setStatus] = useState<LanStatus | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [portDraft, setPortDraft] = useState('');

  const load = useCallback(async () => {
    try {
      const next = await api<LanStatus>('/lan');
      setStatus(next);
      setPortDraft(String(next.port));
      setUnavailable(false);
    } catch {
      setUnavailable(true);
    }
  }, [api]);

  useEffect(() => { void load(); }, [load]);

  // Only an outstanding code needs polling. Never replace an edited port.
  useEffect(() => {
    if (busy || !status?.enabled || !status.pairingCode) return;
    let cancelled = false;
    let timer: number;
    const refresh = async () => {
      if (document.visibilityState === 'visible') {
        try {
          const next = await api<LanStatus>('/lan');
          if (!cancelled) setStatus(next);
        } catch {
          if (!cancelled && status.pairingCodeExpiresAt && Date.parse(status.pairingCodeExpiresAt) <= Date.now())
            setStatus({ ...status, pairingCode: null, pairingCodeExpiresAt: null });
        }
      }
      if (!cancelled) timer = window.setTimeout(refresh, 3000);
    };
    timer = window.setTimeout(refresh, 3000);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [api, busy, status]);

  async function act(run: () => Promise<LanStatus>) {
    setBusy(true);
    setError('');
    try {
      const next = await run();
      setStatus(next);
      setPortDraft(String(next.port));
    } catch (failure) {
      setError(errorText(failure instanceof Error ? failure.message : String(failure)));
      void load();
    } finally {
      setBusy(false);
    }
  }

  if (unavailable) {
    return <div className="settings-page lan-settings"><section>
      <h3 className="settings-section-title">{t('Local network access')}</h3>
      <div className="settings-card settings-card-body"><p>{t('Local network settings are only available on this computer.')}</p></div>
    </section></div>;
  }
  if (!status) return null;

  const formatDate = (iso: string) => {
    try { return new Intl.DateTimeFormat(locale(), { dateStyle: 'medium' }).format(new Date(iso)); } catch { return ''; }
  };

  return <div className="settings-page lan-settings"><section>
    <h3 className="settings-section-title">{t('Local network access')}</h3>
    <div className="settings-card">
      <div className="settings-row settings-choice">
        <div className="settings-text">
          <label htmlFor={switchId}><strong>{t('Allow devices on this network')}</strong></label>
          <p>{t('Open Papilot from a phone or another computer on the same network. Each device pairs once with a code; no account is needed.')}</p>
          <p className="settings-warning" role="note">{t('Traffic is plain HTTP, not encrypted. Only turn this on on a network you trust. A paired device has full access to all your workspaces, like this computer.')}</p>
          {status.error && <ErrorReportView report={buildErrorReport({ operation: 'LAN access failed', message: errorText(status.error), step: 'Local network' })} />}
          {error && <ErrorReportView report={buildErrorReport({ operation: 'LAN access failed', message: error, step: 'Local network' })} />}
        </div>
        <input id={switchId} type="checkbox" className="switch" role="switch" checked={status.enabled} disabled={busy}
          onChange={event => void act(() => api<LanStatus>('/lan', { enabled: event.target.checked }))}/>
      </div>
      {status.enabled && <>
        <div className="settings-row">
          <div className="settings-text">
            <strong>{t('Addresses')}</strong>
            {status.addresses.length
              ? status.addresses.map(address => <p key={address}><code>{address}</code></p>)
              : <p>{t('No network address found. Connect this computer to a network and reopen Settings.')}</p>}
          </div>
        </div>
        <div className="settings-row settings-choice">
          <div className="settings-text">
            <strong>{t('Pairing code')}</strong>
            {status.pairingCode
              ? <p>{t('Enter this code on the device within 10 minutes. It works once.')}</p>
              : <p>{t('Generate a code, then enter it on the device within 10 minutes. It works once.')}</p>}
          </div>
          {status.pairingCode && <code className="lan-pairing-code">{status.pairingCode}</code>}
          <button type="button" className="button secondary compact" disabled={busy} onClick={() => void act(() => api<LanStatus>('/lan/pairing-code', {}))}>
            {status.pairingCode ? t('New code') : t('Generate code')}
          </button>
        </div>
        <div className="settings-row settings-choice">
          <div className="settings-text">
            <strong>{t('Port')}</strong>
            <p>{t('Paired devices use this port. Changing it disconnects them until they open the new address.')}</p>
          </div>
          <input className="lan-port-input" type="number" min={1} max={65535} value={portDraft} disabled={busy}
            aria-label={t('Port')} onChange={event => setPortDraft(event.target.value)}/>
          <button type="button" className="button secondary compact" disabled={busy || !portDraft || Number(portDraft) === status.port}
            onClick={() => void act(() => api<LanStatus>('/lan', { port: Number(portDraft) }))}>{t('Apply')}</button>
        </div>
      </>}
      {status.devices.length > 0 && <div className="settings-row">
        <div className="settings-text">
          <strong>{t('Paired devices')}</strong>
          {status.devices.map(device => <div key={device.id} className="lan-device-row">
            <span>{device.name}<small>{t('Paired {date}', { date: formatDate(device.createdAt) })}</small></span>
            <button type="button" className="button secondary compact" disabled={busy}
              onClick={() => void act(() => api<LanStatus>('/lan/devices/revoke', { id: device.id }))}>{t('Revoke')}</button>
          </div>)}
          <button type="button" className="button ghost compact danger-text lan-revoke-all" disabled={busy}
            onClick={() => void act(() => api<LanStatus>('/lan/devices/revoke', { all: true }))}>{t('Revoke all devices')}</button>
        </div>
      </div>}
    </div>
  </section></div>;
}
