import { useEffect, useState } from 'react';
import { errorText, t } from './i18n.ts';
import { chooseDirectory, nativeFolders } from './desktop-chrome.tsx';

type API = <T>(route: string, body?: unknown) => Promise<T>;
export interface WorkspaceDefault { configured: string | null; path: string }
export interface WorkspaceSettingsOptions { api: API }

/** Settings → General: the folder every document without its own task
 *  worktrees setting uses. Changing it only moves later tasks; the copies
 *  already made stay where they are. */
export function WorkspaceSettings({ api }: WorkspaceSettingsOptions) {
  const [loaded, setLoaded] = useState(false), [configured, setConfigured] = useState<string | null>(null);
  const [fallback, setFallback] = useState(''), [value, setValue] = useState('');
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    api<WorkspaceDefault>('/workspace-default').then(info => {
      if (!live) return;
      setConfigured(info.configured); setFallback(info.path); setValue(info.configured ?? ''); setLoaded(true);
    }).catch(() => undefined);
    return () => { live = false; };
  }, [api]);
  const dirty = loaded && value.trim() !== (configured ?? '');
  const save = async () => {
    setBusy(true); setError('');
    try {
      const info = await api<WorkspaceDefault>('/workspace-default', { path: value });
      setConfigured(info.configured); setFallback(info.path); setValue(info.configured ?? '');
    } catch (failure) {
      setError(errorText(failure instanceof Error ? failure.message : String(failure)));
    } finally { setBusy(false); }
  };
  const choose = async () => {
    setError('');
    try { const folder = await chooseDirectory(); if (folder) setValue(folder); }
    catch (failure) { setError(errorText(failure instanceof Error ? failure.message : String(failure))); }
  };
  return <section className="settings-card" aria-label={t('Default task worktrees folder')}>
    <div className="settings-row settings-choice">
      <div className="settings-text">
        <span className="settings-name">{t('Default task worktrees folder')}</span>
        <p>{t('Where new task working copies go for documents that do not set their own folder. Existing tasks keep the folders they already have.')}</p>
        <p>{
          // i18n: Explains that the global folder may be relative to each project's parent directory.
          t('A relative path such as ../papilot-worktrees resolves beside each project repository.')
        }</p>
            {error && <p className="settings-warning" role="alert">{error}</p>}
      </div>
      {nativeFolders && <button type="button" className="button secondary compact" disabled={busy || !loaded} onClick={() => void choose()}>{t('Change…')}</button>}
    </div>
    <div className="settings-row">
      <input aria-label={t('Default task worktrees folder')} value={value} placeholder={fallback} disabled={busy || !loaded} onChange={event => setValue(event.target.value)}/>
      {configured && <button type="button" className="button ghost compact" disabled={busy || !loaded} onClick={() => setValue('')}>{t('Use default')}</button>}
      <button type="button" className="button primary compact" disabled={busy || !loaded || !dirty} onClick={() => void save()}>{t('Save')}</button>
    </div>
  </section>;
}
