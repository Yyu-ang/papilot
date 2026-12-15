import { useEffect, useId, useRef, useState } from 'react';
import type { Project } from '../shared.ts';
import { Icon } from './icons.tsx';
import { keepDialogFocus } from './focus.ts';
import { errorText, t } from './i18n.ts';
import { chooseDirectory, nativeFolders } from './desktop-chrome.tsx';

export interface WorkspaceFolder { configured: string | null; path: string | null; error?: string }

// The location and task-worktree rows both open the system folder picker, so
// they share one button and one label in the message catalog.
function ChangeFolder({ disabled, onChoose, onError }: { disabled: boolean; onChoose: (path: string) => void; onError: (message: string) => void }) {
  return <button type="button" className="button ghost compact" disabled={disabled} onClick={() => void chooseDirectory().then(path => { if (path) onChoose(path); }).catch(failure => onError(failure instanceof Error ? failure.message : String(failure)))}>{
    // i18n: Opens the system folder picker to point the document at another folder.
    t('Change…')
  }</button>;
}

export function PaperDialog({ paper, save, remove, onClose, singlePaper = false, workspace }: { paper: Project; save: (form: { name: string; path: string; worktrees?: string }) => Promise<unknown>; remove: () => Promise<unknown>; onClose: () => void; singlePaper?: boolean; workspace?: { load: () => Promise<WorkspaceFolder> } }) {
  const dialog = useRef<HTMLDialogElement>(null), pending = useRef(false);
  const [form, setForm] = useState({ name: paper.name, path: paper.path }), [confirming, setConfirming] = useState(false);
  // Null until the repository's own setting is known; the empty text then
  // stands for the default folder, which the hint names.
  const [worktrees, setWorktrees] = useState<string | null>(null), loaded = useRef<string | null>(null), [fallback, setFallback] = useState(''), [folderError, setFolderError] = useState('');
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  // The folder's name stays visible, with its slash, while a long parent path is cut short.
  const locationId = useId(), worktreeId = useId();
  const split = (value: string) => {
    const cleaned = value.replace(/[\\/]+$/, '').replaceAll('\\', '/'), at = Math.max(0, cleaned.lastIndexOf('/'));
    return [cleaned.slice(0, at), cleaned.slice(at)];
  };
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    const input = element.querySelector<HTMLInputElement>('[name="name"]'); input?.focus(); input?.select();
    return () => { element.close(); document.querySelector<HTMLElement>('.project-switcher, .add-project, .sidebar-toggle')?.focus(); };
  }, []);
  useEffect(() => {
    // A single-paper instance shows no folder fields at all.
    if (!workspace || singlePaper) return;
    let live = true;
    workspace.load().then(info => {
      if (!live) return;
      loaded.current = info.configured ?? ''; setWorktrees(info.configured ?? ''); setFallback(info.path ?? '');
      setFolderError(info.error ? errorText(info.error) : '');
    }).catch(failure => {
      // A failed read leaves the field empty but editable, so the author can
      // still clear or replace a folder the server cannot resolve.
      if (!live) return;
      loaded.current = ''; setWorktrees(''); setFolderError(errorText(failure instanceof Error ? failure.message : String(failure)));
    });
    return () => { live = false; };
  }, [paper.id, singlePaper]);
  useEffect(() => { if (confirming) dialog.current?.querySelector<HTMLButtonElement>('[data-cancel]')?.focus(); }, [confirming]);
  const worktreeHint = workspace && !singlePaper
    // i18n: Explains how a relative task-worktrees path is resolved for this repository.
    ? t('A relative path is resolved from the repository folder and must stay outside it.')
    : '';
  function cancel() {
    if (busy) return;
    if (confirming) { setConfirming(false); setError(''); requestAnimationFrame(() => dialog.current?.querySelector<HTMLButtonElement>('[data-remove]')?.focus()); }
    else onClose();
  }
  async function submit() {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError('');
    try {
      if (confirming) await remove();
      else {
        // Only a folder the author changed is sent; an untouched one keeps
        // whatever the repository stores, including nothing at all.
        const changed = worktrees !== null && loaded.current !== null && worktrees.trim() !== loaded.current,
          folder = worktrees?.trim() || '';
        await save({ name: form.name.trim().replace(/\s+/g, ' '), path: form.path.trim(), ...(changed ? { worktrees: folder } : {}) });
      }
      onClose();
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { pending.current = false; setBusy(false); }
  }
  return <dialog ref={dialog} className="modal-backdrop" aria-labelledby="paper-dialog-title" onKeyDown={keepDialogFocus} onCancel={event => { event.preventDefault(); cancel(); }} onClick={event => { if (event.target === event.currentTarget) cancel(); }}>
    <section className="modal paper-dialog">
      <button className="modal-close icon-button" aria-label={t('Close')} disabled={busy} onClick={onClose}><Icon name="close"/></button>
      <h2 id="paper-dialog-title">{confirming ? t('Remove document?') : t('Edit document')}</h2>
      {confirming ? <><p className="paper-dialog-name">{paper.name}</p><p>{t('Remove this document and its tasks, conversations and notes from Papilot?')}</p><p>{t('Files on disk, Git history and task worktrees will stay in place.')}</p></> : !nativeFolders && !singlePaper && <p className="modal-description">{t('LaTeX, Typst, or Markdown document')}</p>}
      <form onSubmit={event => { event.preventDefault(); void submit(); }}>
        {!confirming && (singlePaper ? <>
          <label>{t('Document name')}<input name="name" value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} required maxLength={120} disabled={busy} autoComplete="off"/></label>
        </> : nativeFolders ? <>
          <label>{t('Document name')}<input name="name" value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} required maxLength={120} disabled={busy} autoComplete="off"/></label>
          {/* The desktop app shows where the paper is and moves it with the
              system folder picker, the way an editor shows a project's folder. */}
          <div className="modal-field" role="group" aria-labelledby={locationId}>
            <span id={locationId}>{
              // i18n: Label for the folder on this computer that holds the document's files.
              t('Location')
            }</span>
            <div className="paper-location" title={form.path}>
              <Icon name="folder" size={16}/>
              <span className="paper-location-path"><span className="paper-location-parent">{split(form.path)[0]}</span><span className="paper-location-name">{split(form.path)[1]}</span></span>
              <ChangeFolder disabled={busy} onChoose={path => setForm(current => ({ ...current, path }))} onError={setError}/>
            </div>
          </div>
          {workspace && <div className="modal-field" role="group" aria-labelledby={worktreeId}>
            <span id={worktreeId}>{
              // i18n: Label for the folder that holds this repository's task working copies.
              t('Task worktrees folder')
            }</span>
            <div className="paper-location" title={worktrees ?? fallback}>
              <Icon name="folder" size={16}/>
              <span className="paper-location-path"><span className="paper-location-parent">{split(worktrees ?? fallback)[0]}</span><span className="paper-location-name">{split(worktrees ?? fallback)[1]}</span></span>
              <ChangeFolder disabled={busy || worktrees === null} onChoose={setWorktrees} onError={setError}/>
            </div>
            <p className="modal-description">{
              // i18n: Explains that an empty task-worktree field keeps the default folder.
              t('Leave empty to use the default folder.')
            }</p>
            {worktreeHint && <p className="modal-description">{worktreeHint}</p>}
            {folderError && <p className="inline-error" role="alert">{folderError}</p>}
          </div>}
        </> : <>
          <label>{t('Repository path')}<input name="path" value={form.path} onChange={event => setForm({ ...form, path: event.target.value })} required maxLength={4000} disabled={busy} spellCheck={false} autoComplete="off"/></label>
          <label>{t('Document name')}<input name="name" value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} required maxLength={120} disabled={busy} autoComplete="off"/></label>
          {workspace && <label>{t('Task worktrees folder')}<input name="worktrees" value={worktrees ?? ''} placeholder={fallback} onChange={event => setWorktrees(event.target.value)} maxLength={4000} disabled={busy || worktrees === null} spellCheck={false} autoComplete="off"/></label>}
          {workspace && <p className="modal-description">{
            // i18n: Explains that an empty task-worktree field keeps the default folder.
            t('Leave empty to use the default folder.')
          }</p>}
          {worktreeHint && <p className="modal-description">{worktreeHint}</p>}
          {folderError && <p className="inline-error" role="alert">{folderError}</p>}
        </>)}
        {error && <p className="inline-error" role="alert">{error}</p>}
        <div className="button-row paper-dialog-actions">
          {!confirming && !singlePaper && <button type="button" data-remove className="button ghost danger-text paper-remove" disabled={busy} onClick={() => { setError(''); setConfirming(true); }}><Icon name="trash" size={15}/>{t('Remove document')}</button>}
          <button type="button" data-cancel className="button secondary" disabled={busy} onClick={cancel}>{t('Cancel')}</button>
          <button className={'button ' + (confirming ? 'danger' : 'primary')} type="submit" disabled={busy || (!confirming && (!form.name.trim() || !form.path.trim()))}>{busy ? confirming ? t('Removing…') : t('Saving…') : confirming ? t('Remove from Papilot') : t('Save')}</button>
        </div>
      </form>
    </section>
  </dialog>;
}
