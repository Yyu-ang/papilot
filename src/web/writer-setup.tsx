import { useEffect, useId, useRef, useState } from 'react';
import { CUSTOM_MODEL_DEFAULTS, customApiBaseUrl, writerEfforts, type RuntimeStatus, type WriterApiFormat, type WriterAuth, type WriterCustomApi, type WriterListedModel, type WriterModelSettings, type WriterProvider } from '../shared.ts';
import { effortName } from './effort-slider.tsx';
import { BrandIcon, type Brand } from './brand-icon.tsx';
import { Icon } from './icons.tsx';
import { errorText, t } from './i18n.ts';
import './writer-setup.css';

function ProviderMark({ id }: { id: string }) {
  const brands: Record<string, Brand> = { 'openai-codex': 'openai', 'github-copilot': 'copilot', anthropic: 'claude', openai: 'openai', google: 'gemini', openrouter: 'openrouter', mistral: 'mistral', minimax: 'minimax', 'minimax-cn': 'minimax', deepseek: 'deepseek', xai: 'grok', moonshotai: 'kimi', zai: 'glm' };
  return <span className="writer-provider-mark" aria-hidden="true">{brands[id] ? <BrandIcon name={brands[id]} size={16}/> : <Icon name="globe" size={16}/>}</span>;
}

// Provider credentials remain local to Papilot. Only the selected key editor is
// mounted; subscription sign-ins keep their existing polling and redirect flow.
export function WriterSetup({ writer, online, runtime }: {
  writer: <T = WriterAuth>(route: string, body?: unknown) => Promise<T>;
  online: boolean;
  runtime?: RuntimeStatus;
}) {
  const [auth, setAuth] = useState<WriterAuth | null>(null), [error, setError] = useState<string | null>(null), [busy, setBusy] = useState<string | null>(null);
  const [keys, setKeys] = useState<Record<string, string>>({}), [code, setCode] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const editorId = useId();
  const editor = useRef<HTMLDivElement>(null), providerButtons = useRef<Record<string, HTMLButtonElement | null>>({});
  const returnFocus = useRef<string | null>(null);
  const selectedProvider = Array.isArray(auth?.providers) ? auth.providers.find(provider => provider.id === selected) : undefined;
  const waiting = Array.isArray(auth?.logins) && auth.logins.some(login => login.status === 'waiting');
  useEffect(() => {
    let stopped = false;
    const load = () => writer('/auth').then(value => { if (!stopped) { setAuth(value && Array.isArray(value.providers) ? value : null); setError(null); } }, e => { if (!stopped) setError(e instanceof Error ? e.message : String(e)); });
    void load();
    const timer = waiting ? setInterval(load, 1500) : undefined;
    return () => { stopped = true; if (timer) clearInterval(timer); };
  }, [writer, waiting]);
  useEffect(() => {
    if (!selected) return;
    const target = editor.current?.querySelector<HTMLElement>('input') || editor.current?.querySelector<HTMLElement>('h6');
    target?.focus({ preventScroll: true });
    editor.current?.scrollIntoView({ block: 'nearest' });
  }, [selected, selectedProvider?.configured]);
  useEffect(() => {
    if (selected === null && !busy && returnFocus.current) {
      providerButtons.current[returnFocus.current]?.focus();
      returnFocus.current = null;
    }
  }, [selected, busy]);
  async function act(key: string, route: string, body: unknown = {}) {
    setBusy(key); setError(null);
    try { setAuth(await writer(route, body)); return true; } catch (e) { setError(e instanceof Error ? e.message : String(e)); return false; } finally { setBusy(null); }
  }
  function closeEditor() {
    if (selected) {
      returnFocus.current = selected;
      setKeys(current => ({ ...current, [selected]: '' }));
    }
    setSelected(null);
    setError(null);
  }
  if (!auth || !Array.isArray(auth.providers)) return error ? <p className="runtime-agent-error" role="alert">{errorText(error)}</p> : <p className="runtime-agent-note" role="status">{t('Checking…')}</p>;
  const gatewayFailed = Boolean(auth.gatewayOnly && runtime && (!runtime.authenticated || runtime.error));
  const loginProviders = auth.providers.filter(provider => provider.kind === 'login');
  const gatewayProviders = auth.providers.filter(provider => provider.kind === 'gateway');
  const keyProviders = auth.providers.filter(provider => provider.kind !== 'login' && provider.kind !== 'gateway');
  const unavailable = !online || Boolean(busy);
  const status = (provider: WriterProvider) => provider.configured ? provider.kind === 'login' ? t('Signed in') : provider.source === 'environment' ? t('Environment variable') : t('Saved') : '';
  const providerName = (provider: WriterProvider) => provider.kind === 'custom' ? t('Custom API') : provider.name;
  const renderEditor = (provider: WriterProvider) => <div className={'writer-key-editor' + (provider.kind === 'custom' ? ' is-custom' : '')} id={editorId} ref={editor}>
    <h6 id={`${editorId}-title`} tabIndex={-1} className="sr-only">{providerName(provider)}</h6>
    {provider.kind === 'custom' ? <CustomApiEditor config={auth.customApi} title={`${editorId}-title`} disabled={unavailable} error={error}
      writer={writer} save={body => void act(provider.id, '/custom-api', body).then(ok => { if (ok) closeEditor(); })}
      remove={() => void act(provider.id, `/providers/${provider.id}/remove`).then(ok => { if (ok) closeEditor(); })}/>
    : provider.configured ? <div className="writer-key-connected">
      <p><Icon name={provider.kind === 'gateway' && gatewayFailed ? 'info' : 'check'} size={14}/>{provider.source === 'environment' ? t('From {variable}', { variable: provider.env || '' }) : t('Saved')}</p>
      {provider.source === 'stored' && <button type="button" className="button secondary compact" disabled={unavailable} onClick={() => void act(provider.id, `/providers/${provider.id}/remove`)}>{t('Remove')}</button>}
    </div> : <form onSubmit={event => { event.preventDefault(); void act(provider.id, '/keys', { provider: provider.id, key: keys[provider.id] || '' }).then(ok => { if (ok) closeEditor(); }); }}>
      <label htmlFor="writer-api-key" className="sr-only">{t('API key for {provider}', { provider: provider.name })}</label>
      <div className="writer-key"><input id="writer-api-key" type="password" autoComplete="off" spellCheck={false} placeholder={provider.env} value={keys[provider.id] || ''} onChange={event => setKeys(current => ({ ...current, [provider.id]: event.target.value }))}/><button type="submit" className="button primary compact" disabled={unavailable || !keys[provider.id]?.trim()}>{busy === provider.id && <span className="spinner"/>}{t('Save')}</button></div>
    </form>}
    {error && provider.kind !== 'custom' && <p className="runtime-agent-error writer-error" role="alert">{errorText(error)}</p>}
  </div>;
  const renderProviderTiles = (list: WriterProvider[]) => <ul className="writer-providers">
    {list.map(provider => {
      const ok = provider.configured && !(provider.kind === 'gateway' && gatewayFailed);
      const badge = status(provider);
      const open = selected === provider.id;
      return <li key={provider.id} className="writer-provider-item" data-custom={provider.kind === 'custom' || undefined} data-expanded={open || undefined} onKeyDown={open ? event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); if (!busy) closeEditor(); } } : undefined}>
        <button type="button" className="writer-provider" disabled={Boolean(busy)} ref={element => { providerButtons.current[provider.id] = element; }} data-configured={ok} aria-expanded={open} aria-controls={open ? editorId : undefined} onClick={() => { if (open) closeEditor(); else { setError(null); setSelected(provider.id); } }}>
          <ProviderMark id={provider.id}/>
          <span className="writer-provider-copy"><strong>{providerName(provider)}</strong></span>
          {badge && <span className={'writer-provider-status' + (ok ? ' connected' : '')}>{ok && <Icon name="check" size={11}/>}<span>{badge}</span></span>}
          <Icon name="chevronDown" size={13}/>
        </button>
        {open && renderEditor(provider)}
      </li>;
    })}
  </ul>;
  if (auth.gatewayOnly && !gatewayProviders.length && !loginProviders.length && !keyProviders.length && !error) return null;
  return <section className="writer-setup" aria-label={t('Model providers')}>
    {gatewayProviders.length > 0 && <section aria-labelledby="writer-gateway-title">
      <div className="writer-section-heading"><h5 id="writer-gateway-title">{t('Environment variable')}</h5></div>
      {renderProviderTiles(gatewayProviders)}
    </section>}
    {loginProviders.length > 0 && <section aria-labelledby="writer-subscriptions-title">
      <div className="writer-section-heading"><h5 id="writer-subscriptions-title">{t('Subscriptions')}</h5></div>
      <ul className="writer-subscriptions">
        {loginProviders.map(provider => {
          const login = auth.logins.filter(item => item.provider === provider.id).at(-1);
          const live = login?.status === 'waiting';
          return <li key={provider.id} className="writer-subscription" data-configured={provider.configured} data-waiting={live || undefined}>
            <div className="writer-subscription-row">
              <div className="writer-subscription-heading"><ProviderMark id={provider.id}/><strong>{provider.name}</strong></div>
              <div className="writer-subscription-footer">
                {(provider.configured || live) && <span className={'writer-provider-status' + (provider.configured ? ' connected' : '')}>{provider.configured ? <><Icon name="check" size={12}/>{t('Signed in')}</> : <><span className="spinner"/>{t('Connecting…')}</>}</span>}
                {!live && <button type="button" className="button secondary compact" disabled={unavailable} onClick={() => void act(provider.id, provider.configured ? `/providers/${provider.id}/remove` : '/logins', provider.configured ? {} : { provider: provider.id })}>{busy === provider.id ? <span className="spinner"/> : null}{provider.configured ? t('Sign out') : t('Sign in')}</button>}
              </div>
            </div>
            {live && <div className="writer-login" role="status">
              {login.instructions && <p className="writer-login-instructions">{login.instructions}</p>}
              <div className="runtime-setup-actions">
                {login.url && <a className="button primary compact" href={login.url} target="_blank" rel="noopener noreferrer">{t('Open sign-in page')}<Icon name="external" size={12}/></a>}
                {login.url && <CopyLink url={login.url}/>}
                <button type="button" className="button secondary compact" disabled={unavailable} onClick={() => void act(login.id, `/logins/${login.id}/cancel`)}>{t('Cancel')}</button>
              </div>
              {provider.id === 'openai-codex' && <details className="writer-redirect"><summary>{t('Paste the redirect URL if the sign-in page cannot finish')}</summary><form className="writer-key" onSubmit={event => { event.preventDefault(); void act(login.id, `/logins/${login.id}/code`, { code }).then(ok => { if (ok) setCode(''); }); }}>
                <input type="text" autoComplete="off" spellCheck={false} aria-label={t('Paste the redirect URL if the sign-in page cannot finish')} value={code} onChange={event => setCode(event.target.value)}/>
                <button type="submit" className="button secondary compact" disabled={unavailable || !code.trim()}>{t('Save')}</button>
              </form></details>}
            </div>}
            {login?.status === 'failed' && <p className="runtime-agent-error" role="alert">{errorText(login.error || '')}</p>}
          </li>;
        })}
      </ul>
    </section>}
    {keyProviders.length > 0 && <section aria-labelledby="writer-keys-title">
      <div className="writer-section-heading"><h5 id="writer-keys-title">{t('API keys')}</h5></div>
      {renderProviderTiles(keyProviders)}
    </section>}
    {error && !selectedProvider && <p className="runtime-agent-error writer-error" role="alert">{errorText(error)}</p>}
  </section>;
}

function modelSettings({ contextWindow, maxTokens, effort, efforts }: WriterModelSettings = {}): WriterModelSettings {
  return { contextWindow, maxTokens, effort, efforts };
}

function CustomApiEditor({ config, title, disabled, error, writer, save, remove }: {
  config?: WriterCustomApi; title: string; disabled: boolean; error: string | null;
  writer: <T>(route: string, body?: unknown) => Promise<T>;
  save: (body: WriterCustomApi & { key: string }) => void; remove: () => void;
}) {
  const id = useId(), errorRef = useRef<HTMLParagraphElement>(null);
  const [baseUrl, setBaseUrl] = useState(config?.baseUrl ?? '');
  const [api, setApi] = useState<WriterApiFormat>(config?.api ?? 'openai-completions');
  const [key, setKey] = useState(''), [model, setModel] = useState(config?.model ?? '');
  const [models, setModels] = useState<WriterListedModel[]>([]), [manual, setManual] = useState(true);
  const [settingsDraft, setSettingsDraft] = useState<WriterCustomApi>();
  const [checking, setChecking] = useState<'models' | 'test' | null>(null), [notice, setNotice] = useState('');
  const [probeError, setProbeError] = useState('');
  const problem = probeError || error;
  useEffect(() => { if (problem) errorRef.current?.focus(); }, [problem]);
  const textInput = { autoComplete: 'off', autoCorrect: 'off', autoCapitalize: 'none', spellCheck: false } as const;
  const locked = disabled || Boolean(checking);
  const endpoint = customApiBaseUrl(baseUrl, api);
  const canReuseKey = Boolean(config && endpoint === config.baseUrl);
  const canProbe = Boolean(baseUrl.trim() && (key.trim() || canReuseKey));
  // Typing an equivalent URL can pass through several other URLs before it is complete.
  const settingsUrl = endpoint ?? baseUrl;
  const settings = modelSettings([settingsDraft, config].find(entry => entry && entry.baseUrl === settingsUrl &&
    (entry.api ?? 'openai-completions') === api && entry.model === model));
  const contextWindow = settings.contextWindow ?? CUSTOM_MODEL_DEFAULTS.contextWindow;
  function resetDiscovery() {
    setModels([]); setManual(true); setProbeError(''); setNotice('');
  }
  function setSettings(value: WriterModelSettings, modelId = model) {
    setSettingsDraft({ baseUrl: settingsUrl, api, model: modelId, ...value });
  }
  function updateSettings(update: WriterModelSettings) {
    setSettings({ ...settings, ...update }); setProbeError(''); setNotice('');
  }
  function changeModel(value: string) {
    if (value !== model) {
      const match = models.find(item => item.id === value);
      if (match) setSettings(modelSettings(match), value);
    }
    setModel(value); setProbeError(''); setNotice('');
  }
  async function probe(action: 'models' | 'test') {
    setChecking(action); setProbeError(''); setNotice('');
    try {
      const draft = { baseUrl, api, key, model, ...settings };
      if (action === 'models') {
        const result = await writer<{ models: string[]; details?: WriterListedModel[] }>('/custom-api/models', draft);
        const found = result.details ?? result.models.map(id => ({ id }));
        setModels(found);
        const match = result.details?.find(item => item.id === model);
        if (match) setSettings({
          contextWindow: settings.contextWindow ?? match.contextWindow, maxTokens: settings.maxTokens ?? match.maxTokens,
          effort: settings.effort && (settings.effort === 'off' || !match.efforts || match.efforts.includes(settings.effort)) ? settings.effort : match.effort,
          efforts: match.efforts ?? settings.efforts,
        });
        setManual(!result.models.length);
        if (!result.models.length) setNotice(t('No models returned. Enter a model ID.'));
      } else {
        await writer('/custom-api/test', draft);
        setNotice(t('Connection successful'));
      }
    } catch (e) { setProbeError(e instanceof Error ? e.message : String(e)); }
    finally { setChecking(null); }
  }
  return <form className="writer-custom-api" aria-labelledby={title} method="post" onSubmit={event => {
    event.preventDefault();
    if (!locked) { setProbeError(''); save({ baseUrl, model, key, api, ...settings }); }
  }}>
    <div>
      <label htmlFor={`${id}-url`}>{t('API base URL')}</label>
      <input {...textInput} id={`${id}-url`} name="baseUrl" type="url" required maxLength={2048} disabled={locked} value={baseUrl} placeholder="https://example.com/v1" onChange={event => {
        const next = event.target.value;
        const normalized = customApiBaseUrl(next, api);
        const sameEndpoint = Boolean(normalized && normalized === endpoint);
        setBaseUrl(next);
        if (sameEndpoint) { setProbeError(''); setNotice(''); }
        else resetDiscovery();
      }}/>
    </div>
    <div>
      <label htmlFor={`${id}-api`}>{t('API protocol')}</label>
      <select id={`${id}-api`} value={api} disabled={locked} onChange={event => { setApi(event.target.value as WriterApiFormat); resetDiscovery(); }}>
        <option value="openai-completions">OpenAI Chat Completions</option><option value="openai-responses">OpenAI Responses</option>
        <option value="anthropic-messages">Anthropic Messages</option><option value="google-generative-ai">Google Gemini</option>
      </select>
    </div>
    <div>
      <label htmlFor={`${id}-key`}>{t('API key')}</label>
      <input id={`${id}-key`} name="key" type="password" autoComplete="new-password" spellCheck={false} required={!canReuseKey} maxLength={4096} disabled={locked} value={key} onChange={event => { setKey(event.target.value); resetDiscovery(); }} aria-describedby={canReuseKey ? `${id}-key-help` : undefined}/>
      {canReuseKey && <p id={`${id}-key-help`}>{t('Leave blank to keep the saved key for this URL.')}</p>}
    </div>
    <div>
      <label htmlFor={`${id}-model`}>{t('Model ID')}</label>
      {manual
        ? <input {...textInput} id={`${id}-model`} name="model" required maxLength={160} disabled={locked} value={model} onChange={event => changeModel(event.target.value)}/>
        : <select id={`${id}-model`} name="model" required disabled={locked} value={model} onChange={event => changeModel(event.target.value)}>
            {!model && <option value="" disabled>{t('Choose a model')}</option>}
            {model && !models.some(item => item.id === model) && <option>{model}</option>}
            {models.map(item => <option key={item.id}>{item.id}</option>)}
          </select>}
    </div>
    <details className="writer-model-settings" onInvalidCapture={event => { event.currentTarget.open = true; }}>
      <summary><Icon name="chevronRight" size={13}/><span>{t('Model settings')}</span></summary>
      <div className="writer-model-settings-grid">
        <div>
          <label htmlFor={`${id}-effort`}>{t('Default reasoning effort')}</label>
          <select id={`${id}-effort`} disabled={locked} value={settings.effort ?? 'off'} onChange={event => updateSettings({ effort: event.target.value as WriterModelSettings['effort'] })}>
            <option value="off">{t('Off')}</option>
            {(settings.efforts ?? writerEfforts(api)).map(level => <option key={level} value={level}>{effortName(level)}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor={`${id}-context`}>{t('Context window (tokens)')}</label>
          <input id={`${id}-context`} type="number" inputMode="numeric" min="1" step="1" disabled={locked} placeholder={String(CUSTOM_MODEL_DEFAULTS.contextWindow)} value={settings.contextWindow ?? ''} onChange={event => updateSettings({ contextWindow: event.target.value === '' ? undefined : event.target.valueAsNumber })}/>
        </div>
        <div>
          <label htmlFor={`${id}-output`}>{t('Maximum output (tokens)')}</label>
          <input id={`${id}-output`} type="number" inputMode="numeric" min="1" step="1" max={contextWindow} disabled={locked} placeholder={String(Math.min(contextWindow, CUSTOM_MODEL_DEFAULTS.maxTokens))} value={settings.maxTokens ?? ''} onChange={event => updateSettings({ maxTokens: event.target.value === '' ? undefined : event.target.valueAsNumber })}/>
        </div>
      </div>
    </details>
    <p role="status" className="writer-probe-status">{notice}</p>
    {problem && <p ref={errorRef} className="runtime-agent-error writer-error" role="alert" tabIndex={-1}>{errorText(problem)}</p>}
    <div className="writer-custom-footer">
      <div className="writer-custom-probe">
        <button type="button" className="button secondary compact" disabled={locked || !canProbe} onClick={() => void probe('models')}>{checking === 'models' && <span className="spinner"/>}{t('Fetch models')}</button>
        {!manual && <button type="button" className="button secondary compact" disabled={locked} onClick={() => setManual(true)}>{t('Enter manually')}</button>}
        <button type="button" className="button secondary compact" disabled={locked || !model.trim() || !canProbe} onClick={event => { if (event.currentTarget.form?.reportValidity()) void probe('test'); }}>{checking === 'test' && <span className="spinner"/>}{t('Test connection')}</button>
      </div>
      <div className="writer-custom-actions">
        {config && <button type="button" className="button secondary compact" disabled={locked} onClick={remove}>{t('Remove')}</button>}
        <button type="submit" className="button primary compact" disabled={locked}>{t('Save')}</button>
      </div>
    </div>
  </form>;
}

// For signing in from another browser or device, where opening the page here does not help.
function CopyLink({ url }: { url: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => { if (!copied) return; const timer = setTimeout(() => setCopied(false), 1600); return () => clearTimeout(timer); }, [copied]);
  async function copy() {
    let ok = false;
    try { await navigator.clipboard.writeText(url); ok = true; }
    catch {
      const area = document.createElement('textarea');
      area.value = url; area.style.position = 'fixed'; area.style.opacity = '0';
      document.body.append(area); area.select();
      try { ok = document.execCommand('copy'); } finally { area.remove(); }
    }
    setCopied(ok);
  }
  return <button type="button" className="button secondary compact" onClick={() => void copy()}><Icon name={copied ? 'check' : 'copy'} size={12}/>{copied ? t('Copied') : t('Copy link')}</button>;
}
