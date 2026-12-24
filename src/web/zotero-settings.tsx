import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { OpenAlexStatus, ZoteroStatus } from '../shared.ts';
import { Icon } from './icons.tsx';
import { BrandIcon } from './brand-icon.tsx';
import { locale, t } from './i18n.ts';
import { FolderField } from './folder-browser.tsx';

export interface ZoteroApi {
  load: (sync: boolean, signal: AbortSignal) => Promise<ZoteroStatus>;
  connect: (key: string) => Promise<ZoteroStatus>;
  disconnect: () => Promise<ZoteroStatus>;
  use: (use: boolean) => Promise<ZoteroStatus>;
  /** Choose Zotero's data directory on this host, or null for the one Zotero's settings name. */
  locate: (dataDir: string | null) => Promise<ZoteroStatus>;
  /** OpenAlex API key and daily usage budget on this host. */
  openalexLoad: (refresh: boolean, signal: AbortSignal) => Promise<OpenAlexStatus>;
  openalexConnect: (key: string) => Promise<OpenAlexStatus>;
  openalexDisconnect: () => Promise<OpenAlexStatus>;
  /** Browses folders on this host for the folder field. */
  folders: <T = any>(route: string, body?: unknown, signal?: AbortSignal) => Promise<T>;
}

const usd = (value: number) => `$${value.toFixed(2)}`;

// Library sources: OpenAlex (higher lookup limits and cached open-access PDFs)
// and Zotero (local desktop library and/or cloud account). Credentials stay on
// the server and forms stay tucked away until the author chooses to connect.
export function ZoteroSettings({ api, hosted = false }: { api: ZoteroApi; hosted?: boolean }) {
  const [status, setStatus] = useState<ZoteroStatus | null>(null), [failed, setFailed] = useState(false), [attempt, setAttempt] = useState(0);
  const [switching, setSwitching] = useState(false), [useError, setUseError] = useState('');
  const [zoteroDrawer, setZoteroDrawer] = useState(false);
  const [key, setKey] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const keyInput = useRef<HTMLInputElement>(null), openalexInput = useRef<HTMLInputElement>(null);
  const zoteroTitle = useId(), accountTitle = useId(), keyId = useId(), keyHelp = useId(), keyError = useId(), placeId = useId(), placeHelp = useId(), zoteroDrawerId = useId();
  const openalexTitle = useId(), openalexKeyId = useId(), openalexKeyHelp = useId(), openalexKeyError = useId(), openalexDrawerId = useId();
  // OpenAlex API key and daily usage budget.
  const [openalex, setOpenalex] = useState<OpenAlexStatus | null>(null), [openalexFailed, setOpenalexFailed] = useState(false), [openalexAttempt, setOpenalexAttempt] = useState(0);
  const [openalexDrawer, setOpenalexDrawer] = useState(false);
  const [openalexKey, setOpenalexKey] = useState(''), [openalexBusy, setOpenalexBusy] = useState(false), [openalexError, setOpenalexError] = useState('');
  // Choosing the data directory: the folder typed or browsed to, and why it was refused.
  const [place, setPlace] = useState<string | null>(null), [placing, setPlacing] = useState(false), [placeError, setPlaceError] = useState('');

  async function locate(dataDir: string | null) {
    setPlacing(true); setPlaceError('');
    try { setStatus(await api.locate(dataDir)); setPlace(null); }
    catch (failure) { setPlaceError((failure as Error).message); }
    finally { setPlacing(false); }
  }

  // Opening the page, or Detect again, looks for Zotero here and syncs the account.
  useEffect(() => {
    const controller = new AbortController();
    setStatus(null); setFailed(false);
    void api.load(true, controller.signal).then(value => { if (!controller.signal.aborted) setStatus(value); }, () => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [api, attempt]);

  // A sync in progress is followed until it ends, through a missed answer too.
  useEffect(() => {
    if (!status?.account?.syncing) return;
    const controller = new AbortController();
    const timer = setTimeout(() => void api.load(false, controller.signal).then(value => { if (!controller.signal.aborted) setStatus(value); }, () => {
      if (!controller.signal.aborted) setStatus(current => current && { ...current });
    }), 1500);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [api, status]);

  async function change(action: () => Promise<ZoteroStatus>) {
    setBusy(true); setError('');
    try {
      const next = await action();
      setStatus(next); setKey('');
      if (next.account) setZoteroDrawer(false);
    } catch (failure) { setError((failure as Error).message); }
    finally { setBusy(false); }
  }
  useEffect(() => { if (zoteroDrawer && !busy) keyInput.current?.focus(); }, [zoteroDrawer, error, busy]);

  function connect(event: FormEvent) {
    event.preventDefault();
    if (key.trim()) void change(() => api.connect(key.trim()));
    else setError(t('Paste the API key you created on zotero.org.'));
  }

  async function switchUse(use: boolean) {
    setSwitching(true); setUseError('');
    try { setStatus(await api.use(use)); }
    catch (failure) { setUseError((failure as Error).message); }
    finally { setSwitching(false); }
  }

  // Opening the page, or Refresh, loads the OpenAlex key status and daily budget.
  useEffect(() => {
    const controller = new AbortController();
    setOpenalex(null); setOpenalexFailed(false);
    void api.openalexLoad(true, controller.signal).then(value => { if (!controller.signal.aborted) setOpenalex(value); }, () => {
      if (!controller.signal.aborted) setOpenalexFailed(true);
    });
    return () => controller.abort();
  }, [api, openalexAttempt]);

  async function changeOpenAlex(action: () => Promise<OpenAlexStatus>) {
    setOpenalexBusy(true); setOpenalexError('');
    try {
      const next = await action();
      setOpenalex(next); setOpenalexKey('');
      if (next.configured) setOpenalexDrawer(false);
    } catch (failure) { setOpenalexError((failure as Error).message); }
    finally { setOpenalexBusy(false); }
  }
  useEffect(() => { if (openalexDrawer && !openalexBusy) openalexInput.current?.focus(); }, [openalexDrawer, openalexError, openalexBusy]);

  function connectOpenAlex(event: FormEvent) {
    event.preventDefault();
    if (openalexKey.trim()) void changeOpenAlex(() => api.openalexConnect(openalexKey.trim()));
    else setOpenalexError(t('Paste the API key you created on openalex.org.'));
  }

  const count = (n: number) => n.toLocaleString(locale());
  const local = status?.local, account = status?.account, zoteroOn = status?.use ?? true;
  const total = (field: 'items' | 'withPdf' | 'citationKeys') => account?.libraries.reduce((acc, library) => acc + library[field], 0) ?? 0;
  const sum = (field: 'items' | 'withPdf' | 'citationKeys') => count(total(field));
  const names = account ? new Intl.ListFormat(locale(), { type: 'conjunction' }).format(account.libraries.map(library => library.name ?? t('My Library'))) : '';
  const budget = openalex?.budget ?? null;
  const budgetRatio = budget && budget.dailyBudgetUsd > 0 ? Math.max(0, Math.min(1, budget.dailyRemainingUsd / budget.dailyBudgetUsd)) : 1;
  const budgetTone = budgetRatio <= 0.1 ? 'is-danger' : budgetRatio <= 0.25 ? 'is-warn' : '';

  return <div className="settings-page library-settings">
    <section className="library-source-card" aria-labelledby={openalexTitle}>
      <header className="library-source-head">
        <span className="library-source-badge is-openalex" aria-hidden="true"><Icon name="globe" size={18}/></span>
        <div className="library-source-title-block">
          <div className="library-source-title-row">
            <h3 id={openalexTitle}>OpenAlex</h3>
          </div>
          <p>{t('Raises lookup limits and downloads OpenAlex cached open-access PDFs when publishers block direct access.')}</p>
        </div>
        <div className="library-source-actions">
          {(openalex?.configured || openalexFailed) && <button type="button" className="icon-button" aria-label={t('Refresh OpenAlex budget')} title={t('Refresh')} disabled={openalexBusy} onClick={() => setOpenalexAttempt(value => value + 1)}><Icon name="refresh" size={15}/></button>}
          {openalex?.configured ? <button type="button" className="button ghost compact library-source-danger" disabled={openalexBusy} onClick={() => void changeOpenAlex(api.openalexDisconnect)}>{t('Remove key')}</button>
            : openalex && <button type="button" className={openalexDrawer ? 'button ghost compact' : 'button secondary compact'} aria-expanded={openalexDrawer} aria-controls={openalexDrawerId} disabled={openalexBusy} onClick={() => {
              if (openalexDrawer) { setOpenalexDrawer(false); setOpenalexKey(''); setOpenalexError(''); }
              else { setOpenalexError(''); setOpenalexDrawer(true); }
            }}>{openalexDrawer ? t('Cancel') : t('Add key')}</button>}
        </div>
      </header>

      {openalexFailed && <p role="alert" className="library-source-banner is-warn"><Icon name="alert" size={14}/><span>{t('Could not check OpenAlex. Try again.')}</span></p>}
      {!openalexFailed && !openalex && <p role="status" className="library-source-status">{t('Checking OpenAlex…')}</p>}

      {openalex?.configured && budget && <div className={'library-budget-panel' + (budgetTone ? ` ${budgetTone}` : '')}>
        <div className="library-budget-head">
          <span>{t('Daily budget')}</span>
          <strong>{t('{remaining} of {total} left', { remaining: usd(budget.dailyRemainingUsd), total: usd(budget.dailyBudgetUsd) })}</strong>
        </div>
        <progress className="library-budget-bar" value={budget.dailyRemainingUsd} max={budget.dailyBudgetUsd || 1} aria-label={t('Daily budget')}/>
        {(budget.resetsAt || budget.prepaidRemainingUsd > 0) && <div className="library-budget-foot">
          {budget.resetsAt && <span>{t('Resets')}: {new Date(budget.resetsAt).toLocaleString(locale(), { dateStyle: 'medium', timeStyle: 'short' })}</span>}
          {budget.prepaidRemainingUsd > 0 && <span className="library-meta-pill">{t('Prepaid balance')}: {usd(budget.prepaidRemainingUsd)}</span>}
        </div>}
      </div>}

      {openalex?.configured && openalex.problem && <p role="alert" className="library-source-banner is-warn"><Icon name="alert" size={14}/><span>{openalex.problem === 'revoked' ? t('OpenAlex no longer accepts this key. Remove it, then add a new key.') : t('Could not reach openalex.org. Try again.')}</span></p>}
      {openalex?.configured && openalexError && <p role="alert" className="library-source-banner is-warn"><Icon name="alert" size={14}/><span>{openalexError}</span></p>}

      {openalex && !openalex.configured && openalexDrawer && <div id={openalexDrawerId} className="library-source-drawer">
        <form className="zotero-key" aria-labelledby={openalexTitle} noValidate onSubmit={connectOpenAlex}>
          <label htmlFor={openalexKeyId}>{t('OpenAlex API key')}</label>
          <div className="zotero-key-row">
            <input ref={openalexInput} id={openalexKeyId} name="openalexKey" type="password" value={openalexKey} required spellCheck={false} autoCapitalize="none" autoCorrect="off" enterKeyHint="done"
              aria-invalid={openalexError ? true : undefined} aria-describedby={openalexError ? `${openalexKeyError} ${openalexKeyHelp}` : openalexKeyHelp} disabled={openalexBusy} onChange={event => { setOpenalexKey(event.target.value); setOpenalexError(''); }}/>
            <button type="submit" className="button primary compact" disabled={openalexBusy}>{openalexBusy && <span className="spinner light"/>}{t('Save key')}</button>
          </div>
          {openalexError && <p id={openalexKeyError} role="alert" className="settings-warning">{openalexError}</p>}
          <p className="settings-intro"><span id={openalexKeyHelp}>{t('Paste the API key you created on openalex.org.')}</span>{' '}<a href="https://openalex.org/settings/api" target="_blank" rel="noopener noreferrer">{t('Get a free OpenAlex API key')}</a></p>
        </form>
      </div>}
    </section>

    <section className={'library-source-card' + (!zoteroOn ? ' is-paused' : '')} aria-labelledby={zoteroTitle}>
      <header className="library-source-head">
        <span className="library-source-badge is-zotero" aria-hidden="true"><BrandIcon name="zotero" size={18}/></span>
        <div className="library-source-title-block">
          <div className="library-source-title-row">
            <h3 id={zoteroTitle}>Zotero</h3>
          </div>
          <p id="settings-zotero-detail">{t('Match bibliography entries by citation key, DOI, or title to use their PDFs.')}</p>
        </div>
        <div className="library-source-actions">
          <input id="settings-zotero" type="checkbox" role="switch" className="switch" aria-label={t('Use PDFs from Zotero')} aria-describedby="settings-zotero-detail" checked={zoteroOn} disabled={!status || switching} onChange={event => void switchUse(event.target.checked)}/>
        </div>
      </header>
      {useError && <p role="alert" className="library-source-banner is-warn"><Icon name="alert" size={14}/><span>{useError}</span></p>}

      <div className="library-source-rows">
        {!hosted && <section className="library-subrow-wrap" aria-label={t('Zotero on this computer')}>
          <div className="library-subrow">
            <span className="library-subrow-icon" aria-hidden="true"><Icon name="laptop" size={15}/></span>
            <div className="library-subrow-body">
              <div className="library-subrow-title">
                <h4>{t('Zotero on this computer')}</h4>
                {local?.chosen && <span className="library-meta-pill">{t('Chosen by you')}</span>}
              </div>
              {failed ? <p role="alert" className="settings-warning">{t('Could not look for Zotero. Try again.')}</p>
                : !local ? <p role="status" className="library-subrow-note">{t('Looking for Zotero…')}</p>
                : local.state === 'missing' ? <p role="status" className="library-subrow-note">{local.chosen ? t('No Zotero library is at {path} now.', { path: local.chosen }) : t('No Zotero library was found on this host.')}</p>
                : <>
                  <p className="library-path-line"><span className="sr-only">{t('Data directory')}: </span><code>{local.dataDir}</code></p>
                  {local.state === 'ready' && <dl className="library-metrics">
                    <div className={local.withPdf > 0 ? 'is-primary' : undefined}><dt>{t('Items with a PDF')}</dt><dd>{count(local.withPdf)}</dd></div>
                    <div><dt>{t('Items')}</dt><dd>{count(local.items)}</dd></div>
                    <div><dt>{t('Items with a citation key')}</dt><dd>{count(local.citationKeys)}</dd></div>
                  </dl>}
                  {local.state === 'unreadable' && <p role="alert" className="settings-warning">{t('Could not read the Zotero database. Try again.')}</p>}
                </>}
            </div>
            <div className="library-subrow-actions">
              <button type="button" className="icon-button" aria-label={t('Detect again')} title={t('Detect again')} disabled={!status && !failed} onClick={() => setAttempt(value => value + 1)}><Icon name="refresh" size={15}/></button>
              {local && place === null && <>
                <button type="button" className="button secondary compact" onClick={() => { setPlaceError(''); setPlace(local.chosen ?? (local.state === 'missing' ? '' : local.dataDir)); }}>{local.state === 'missing' && !local.chosen ? t('Choose folder…') : t('Change…')}</button>
                {local.chosen && <button type="button" className="button ghost compact" disabled={placing} onClick={() => void locate(null)}>{t('Use the detected location')}</button>}
              </>}
            </div>
          </div>
          {local && place !== null && <div className="library-source-drawer">
            <form className="zotero-location" noValidate onSubmit={event => { event.preventDefault(); if (place.trim()) void locate(place); else setPlaceError(t('Choose Zotero\'s data directory, the folder with zotero.sqlite and storage.')); }}>
              <FolderField id={placeId} api={api.folders} label={t('Zotero data directory')} value={place} onChange={setPlace} title={t('Zotero data directory')} action={t('Use this folder')} describedBy={placeHelp}
                onPicked={path => { setPlace(path); void locate(path); }} onError={setPlaceError} disabled={placing}>
                <button type="submit" className="button primary compact" disabled={placing}>{placing && <span className="spinner light"/>}{t('Use')}</button>
                <button type="button" className="button ghost compact" disabled={placing} onClick={() => { setPlace(null); setPlaceError(''); }}>{t('Cancel')}</button>
              </FolderField>
              {placeError && <p role="alert" className="settings-warning">{placeError}</p>}
              <p id={placeHelp} className="settings-intro">{t('The folder with zotero.sqlite and storage. Zotero shows it in Settings, under Advanced, Files and Folders.')}</p>
            </form>
          </div>}
        </section>}

        {(status || hosted) && <section className="library-subrow-wrap" aria-labelledby={accountTitle}>
          <div className="library-subrow">
            <span className="library-subrow-icon" aria-hidden="true"><Icon name="cloud" size={15}/></span>
            <div className="library-subrow-body">
              <div className="library-subrow-title">
                <h4 id={accountTitle}>{t('Zotero account')}</h4>
                {account && <span className="library-meta-pill">{account.username}</span>}
              </div>
              {!status ? (failed ? <p role="alert" className="settings-warning">{t('Could not look for Zotero. Try again.')}</p>
                : <p role="status" className="library-subrow-note">{t('Looking for Zotero…')}</p>)
              : account ? <>
                {account.libraries.length > 0 && <>
                  <p className="library-subrow-note"><span className="sr-only">{t('Libraries')}: </span>{names}</p>
                  <dl className="library-metrics">
                    <div className={total('withPdf') > 0 ? 'is-primary' : undefined}><dt>{t('Items with a PDF')}</dt><dd>{sum('withPdf')}</dd></div>
                    <div><dt>{t('Items')}</dt><dd>{sum('items')}</dd></div>
                    <div><dt>{t('Items with a citation key')}</dt><dd>{sum('citationKeys')}</dd></div>
                  </dl>
                </>}
                <p className="library-subrow-note" role="status">{t('Last synced')}: {account.syncing ? t('Syncing…') : account.synced ? new Date(account.synced).toLocaleString(locale(), { dateStyle: 'medium', timeStyle: 'short' }) : t('Not yet')}</p>
              </> : <p className="library-subrow-note">{!hosted ? t('For a computer without Zotero: PDFs are downloaded from Zotero\'s online storage.') : t('PDFs are downloaded from Zotero\'s online storage.')}</p>}
            </div>
            <div className="library-subrow-actions">
              {hosted && <button type="button" className="icon-button" aria-label={t('Refresh')} title={t('Refresh')} disabled={!status && !failed} onClick={() => setAttempt(value => value + 1)}><Icon name="refresh" size={15}/></button>}
              {status && (account
                ? <button type="button" className="button ghost compact library-source-danger" disabled={busy} onClick={() => void change(api.disconnect)}>{t('Disconnect')}</button>
                : <button type="button" className={zoteroDrawer ? 'button ghost compact' : 'button secondary compact'} aria-expanded={zoteroDrawer} aria-controls={zoteroDrawerId} disabled={busy} onClick={() => {
                  if (zoteroDrawer) { setZoteroDrawer(false); setKey(''); setError(''); }
                  else { setError(''); setZoteroDrawer(true); }
                }}>{zoteroDrawer ? t('Cancel') : t('Connect account')}</button>)}
            </div>
          </div>

          {account?.problem && !account.syncing && <p role="alert" className="library-source-banner is-warn"><Icon name="alert" size={14}/><span>{account.problem === 'revoked' ? t('Zotero no longer accepts this key. Disconnect, then connect with a new key.') : t('Could not reach zotero.org. Papilot tries again the next time the library opens.')}</span></p>}
          {account && error && <p role="alert" className="library-source-banner is-warn"><Icon name="alert" size={14}/><span>{error}</span></p>}

          {status && !account && zoteroDrawer && <div id={zoteroDrawerId} className="library-source-drawer">
            <form className="zotero-key" aria-labelledby={accountTitle} noValidate onSubmit={connect}>
              <label htmlFor={keyId}>{t('Zotero API key')}</label>
              <div className="zotero-key-row">
                <input ref={keyInput} id={keyId} name="zoteroKey" type="password" value={key} required spellCheck={false} autoCapitalize="none" autoCorrect="off" enterKeyHint="done"
                  aria-invalid={error ? true : undefined} aria-describedby={error ? `${keyError} ${keyHelp}` : keyHelp} disabled={busy} onChange={event => { setKey(event.target.value); setError(''); }}/>
                <button type="submit" className="button primary compact" disabled={busy}>{busy && <span className="spinner light"/>}{t('Connect account')}</button>
              </div>
              {error && <p id={keyError} role="alert" className="settings-warning">{error}</p>}
              <p className="settings-intro"><span id={keyHelp}>{t('Paste the API key you created on zotero.org.')}</span>{' '}<a href="https://www.zotero.org/settings/keys/new" target="_blank" rel="noopener noreferrer">{t('Create a key with library access')}</a></p>
            </form>
          </div>}
        </section>}
      </div>
    </section>
  </div>;
}
