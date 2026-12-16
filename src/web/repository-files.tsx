import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import type { RepositoryFile, RepositoryFiles } from '../shared.ts';
import { Icon } from './icons.tsx';
import { t, tn } from './i18n.ts';
import { browserStorage } from './storage.ts';
import { droppedFolder, type ImportFile } from './import-files.ts';
import { Resource, ResourceLink, useResourceLink } from './resources.tsx';
import './repository-files.css';

// The paper's repository, from the Manuscript row of the sidebar: any text
// file opens in the source editor, any root document can be compiled, images
// and PDFs preview inline, and files or folders can be uploaded directly into
// the paper without size, count or type limits.

type Api = <T>(route: string, body?: unknown) => Promise<T>;
const BINARY = /\.(?:png|jpe?g|gif|bmp|tiff?|webp|heic|ico|pdf|eps|ps|svgz|zip|gz|tgz|bz2|xz|7z|tar|ttf|otf|woff2?|mp[34]|mov|wav|docx?|xlsx?|pptx?|odt)$/i;
const IMAGE = /\.(?:png|jpe?g|gif|bmp|tiff?|webp|heic|ico|svg|eps|pdf)$/i;
const INLINE_IMAGE = /\.(?:png|jpe?g|gif|webp|bmp|ico|svg)$/i;
const INLINE_PDF = /\.pdf$/i;

interface Folder { name: string; path: string; folders: Folder[]; files: (RepositoryFile & { name: string })[] }
const names = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const byName = (a: { name: string }, b: { name: string }) => names.compare(a.name, b.name);
function tree(files: RepositoryFile[], extraFolders: string[] = []): Folder {
  const top: Folder = { name: '', path: '', folders: [], files: [] };
  const folders = new Map<string, Folder>();
  const ensureFolder = (parts: string[]) => {
    let folder = top;
    for (const part of parts) {
      if (!part) continue;
      const nextPath = folder.path ? `${folder.path}/${part}` : part;
      let next = folders.get(nextPath);
      if (!next) {
        next = { name: part, path: nextPath, folders: [], files: [] };
        folders.set(nextPath, next);
        folder.folders.push(next);
      }
      folder = next;
    }
    return folder;
  };
  for (const dir of extraFolders) ensureFolder(dir.split('/'));
  for (const file of files) {
    const parts = file.path.split('/');
    const folder = ensureFolder(parts.slice(0, -1));
    folder.files.push({ ...file, name: parts.at(-1)! });
  }
  const sort = (folder: Folder) => { folder.folders.sort(byName); folder.files.sort(byName); folder.folders.forEach(sort); };
  sort(top);
  return top;
}
const ancestors = (file: string | null) => file ? file.split('/').slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join('/')) : [];
const rawFileRoute = (projectId: string, file: string, download = false) =>
  `/api/projects/${encodeURIComponent(projectId)}/files/raw?file=${encodeURIComponent(file)}${download ? '&download=1' : ''}`;

async function collectDrop(transfer: DataTransfer): Promise<ImportFile[]> {
  const files = Array.from(transfer.files);
  const entries = Array.from(transfer.items || [])
    .filter(item => item.kind === 'file')
    .map(item => item.webkitGetAsEntry?.())
    .filter((entry): entry is FileSystemEntry => Boolean(entry));
  if (!entries.length) return files.map(file => ({ file, path: file.name }));
  const collected: ImportFile[] = [];
  for (const entry of entries) {
    if (entry.isDirectory) {
      collected.push(...await droppedFolder(entry as FileSystemDirectoryEntry));
    } else if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
      collected.push({ file, path: file.name });
    }
  }
  return collected;
}

/** Only list the repository while the menu is open. The manuscript already
 *  supplies the document name when restoring the workspace. */
function useRepositoryFiles(api: Api, projectId: string, version: unknown, open: boolean) {
  const [value, setValue] = useState<RepositoryFiles | null>(null), [error, setError] = useState<string | null>(null);
  const request = useRef(0), read = useRef<unknown>(undefined);
  const apply = useCallback((files: RepositoryFiles) => {
    if (!Array.isArray(files?.files)) return;
    request.current++;
    setValue({
      document: typeof files.document === 'string' ? files.document : null,
      files: files.files.filter(file => typeof file?.path === 'string'),
      folders: Array.isArray(files.folders) ? files.folders.filter(folder => typeof folder === 'string') : [],
    });
    setError(null);
  }, []);
  const load = useCallback(async () => {
    const id = ++request.current;
    read.current = version;
    try {
      const files = await api<RepositoryFiles>(`/projects/${projectId}/files`);
      if (id !== request.current) return;
      apply(files);
    } catch (failure) {
      // The menu keeps the last list it had; without one it says why.
      if (id === request.current) setError(failure instanceof Error ? failure.message : String(failure));
    }
  }, [api, apply, projectId, version]);
  useEffect(() => { if (open && read.current !== version) void load(); }, [load, open, version]);
  useEffect(() => {
    if (!open) return;
    window.addEventListener('focus', load);
    return () => window.removeEventListener('focus', load);
  }, [load, open]);
  return { files: value, error: value ? null : error, reload: load, apply };
}

function PreviewDialog({ projectId, file, onClose }: { projectId: string; file: string | null; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null), titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (file) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [file]);
  // Light-dismiss fallback for browsers without <dialog closedby="any"> (Safari).
  const pressedOutside = useRef(false);
  const isOutside = (event: React.PointerEvent<HTMLDialogElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
  };
  if (!file) return <dialog ref={ref} className="repo-preview-dialog" closedby="any" aria-labelledby={titleId}/>;
  const route = rawFileRoute(projectId, file), downloadRoute = rawFileRoute(projectId, file, true);
  const name = file.slice(file.lastIndexOf('/') + 1);
  return <dialog ref={ref} className="repo-preview-dialog" closedby="any" aria-labelledby={titleId}
    onClose={() => { if (ref.current) ref.current.returnValue = ''; onClose(); }}
    onPointerDown={event => { pressedOutside.current = !('closedBy' in HTMLDialogElement.prototype) && isOutside(event); }}
    onPointerUp={event => { if (pressedOutside.current && isOutside(event)) ref.current?.close(); pressedOutside.current = false; }}>
    <header className="repo-preview-header">
      <h2 id={titleId} title={file}>{file}</h2>
      <div className="repo-preview-actions">
        <ResourceLink className="icon-button" route={downloadRoute} download={name} aria-label={t('Download {name}', { name })} title={t('Download {name}', { name })}><Icon name="download" size={15}/></ResourceLink>
        <button type="button" className="icon-button" aria-label={t('Close preview')} title={t('Close')} onClick={() => ref.current?.close()}><Icon name="close" size={15}/></button>
      </div>
    </header>
    <div className="repo-preview-body">
      <Resource route={route}>{url => !url ? <span className="spinner" role="status" aria-label={t('Loading preview…')}/>
        : INLINE_PDF.test(file) ? <iframe className="repo-preview-pdf" src={url} title={file}/>
        : <img className="repo-preview-image" src={url} alt={file}/>}</Resource>
    </div>
  </dialog>;
}

function DeleteConfirmDialog({ target, busy, error, onCancel, onConfirm }: { target: { path: string; folder: boolean } | null; busy: boolean; error: string | null; onCancel: () => void; onConfirm: () => Promise<void> }) {
  const ref = useRef<HTMLDialogElement>(null), titleId = useId(), cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (target) {
      if (!dialog.open) { dialog.showModal(); cancelRef.current?.focus(); }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [target]);
  return <dialog ref={ref} className="repo-confirm-dialog" aria-labelledby={titleId}
    onCancel={event => { if (busy) event.preventDefault(); }}
    onClose={() => { if (ref.current) ref.current.returnValue = ''; onCancel(); }}>
    {target && <>
      <h2 id={titleId}>{target.folder ? t('Delete folder?') : t('Delete file?')}</h2>
      <p className="repo-confirm-path"><code>{target.path}</code></p>
      <p className="repo-confirm-note">{target.folder ? t('This removes the folder and its contents from the paper directory.') : t('This removes the file from the paper directory.')}</p>
      {error && <p className="repo-files-status error" role="alert">{error}</p>}
      <div className="repo-confirm-actions">
        <button ref={cancelRef} type="button" className="button secondary" disabled={busy} autoFocus onClick={() => ref.current?.close()}>{t('Cancel')}</button>
        <button type="button" className="button danger" disabled={busy} onClick={() => void onConfirm()}>{busy ? t('Deleting…') : t('Delete')}</button>
      </div>
    </>}
  </dialog>;
}

export function RepositoryFilesMenu({ api, projectId, version, shownDocument, editing, canReveal, onOpen, onCompile, onChanged }: {
  api: Api; projectId: string;
  /** Changes when the list may have: the working tree, or the document compiled. */
  version: string;
  /** The root document of the PDF on screen, when it is known. */
  shownDocument?: string;
  /** The file open in the source editor. */
  editing: string | null;
  /** True when the browser is on the same computer running Papilot. */
  canReveal?: boolean;
  onOpen: (file: string) => void;
  onCompile: (file: string) => Promise<void>;
  onChanged?: () => void;
}) {
  const id = useId(), folderInputId = useId(), renameInputId = useId();
  const trigger = useRef<HTMLButtonElement>(null), panel = useRef<HTMLDivElement>(null);
  const filePicker = useRef<HTMLInputElement>(null), folderPicker = useRef<HTMLInputElement>(null);
  const uploadDir = useRef('');
  const [shown, setShown] = useState(false);
  const { files, error, reload, apply } = useRepositoryFiles(api, projectId, version, shown);
  // Open folders, per paper (the menu is keyed by it); at first those
  // leading to the compiled document.
  const openKey = `papilot:files-open:${projectId}`;
  const [open, setOpen] = useState<Set<string> | null>(() => {
    try {
      const saved: unknown = JSON.parse(browserStorage.getItem(openKey) || 'null');
      return Array.isArray(saved) ? new Set(saved.filter(item => typeof item === 'string')) : null;
    } catch { return null; }
  });
  const document = files?.document ?? null;
  const folders = open ?? new Set(ancestors(document));
  const expandFolders = useCallback((paths: string[]) => {
    if (!paths.length) return;
    setOpen(current => {
      const base = current ?? new Set(ancestors(document));
      const next = new Set([...base, ...paths]);
      browserStorage.setItem(openKey, JSON.stringify([...next]));
      return next;
    });
  }, [document, openKey]);
  const toggle = (path: string) => {
    const next = new Set(folders);
    if (!next.delete(path)) next.add(path);
    setOpen(next); browserStorage.setItem(openKey, JSON.stringify([...next]));
  };
  // The open file's folders open with it.
  useEffect(() => {
    if (!editing || ancestors(editing).every(path => folders.has(path))) return;
    const next = new Set([...folders, ...ancestors(editing)]);
    setOpen(next); browserStorage.setItem(openKey, JSON.stringify([...next]));
  }, [editing]);
  useEffect(() => { folderPicker.current?.setAttribute('webkitdirectory', ''); }, []);
  const resourceLink = useResourceLink();
  const root = useMemo(() => shown && files ? tree(files.files, files.folders) : null, [shown, files]);
  const [switching, setSwitching] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [renaming, setRenaming] = useState<{ path: string; value: string } | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<{ path: string; folder: boolean } | null>(null);
  // The browser returns focus to the trigger when focus was in the list.
  const close = () => panel.current?.hidePopover();
  async function compile(file: string) {
    if (switching) return;
    setSwitching(file);
    try { await onCompile(file); await reload(); close(); } finally { setSwitching(null); }
  }
  useEffect(() => {
    if (!shown) return;
    const dismiss = () => close();
    window.addEventListener('resize', dismiss);
    return () => window.removeEventListener('resize', dismiss);
  }, [shown]);
  // Beside the sidebar, level with the Files trigger in the sidebar header.
  const focusFrom = useRef<Element | null>(null);
  function show() {
    setStatus(null); setActionError(null);
    const element = panel.current!;
    const triggerBox = trigger.current!.getBoundingClientRect();
    const sideBox = (trigger.current!.closest('.sidebar') || trigger.current!).getBoundingClientRect();
    element.style.maxHeight = '';
    element.showPopover();
    focusFrom.current = element.ownerDocument.activeElement;
    if (!window.matchMedia('(max-width: 680px)').matches) {
      const right = sideBox.right + 6, left = sideBox.left - element.offsetWidth - 6;
      element.style.left = `${right + element.offsetWidth <= window.innerWidth - 8 || left < 8 ? Math.max(8, Math.min(right, window.innerWidth - element.offsetWidth - 8)) : left}px`;
      const top = Math.max(8, Math.min(triggerBox.top - 5, window.innerHeight - element.offsetHeight - 8));
      // Folders opened later grow it down to the window's edge, then it scrolls.
      element.style.top = `${top}px`; element.style.maxHeight = `${window.innerHeight - top - 8}px`;
    } else { element.style.left = ''; element.style.top = ''; }
  }
  // The first listing may arrive after the user has moved to a toolbar
  // action or dismissed the popover. Only move focus once per opening.
  useLayoutEffect(() => {
    const element = panel.current;
    if (!shown || !element || !focusFrom.current || (!root && !error)) return;
    const from = focusFrom.current;
    focusFrom.current = null;
    const owner = element.ownerDocument;
    // A successful retry removes the focused Retry button.
    if (!element.matches(':popover-open') || (owner.activeElement !== from && (from.isConnected || owner.activeElement !== owner.body))) return;
    (element.querySelector<HTMLElement>('.repo-entry[aria-current="true"]') || element.querySelector<HTMLElement>('.repo-row.current>.repo-row-head>.repo-entry') || element.querySelector<HTMLElement>('.repo-entry, .repo-files-error button'))?.focus();
  }, [shown, root, error]);

  async function uploadItems(items: ImportFile[], targetDir = '') {
    if (!items.length || busy) return;
    setBusy(true); setActionError(null); setStatus(t('Uploading…'));
    try {
      const body = new FormData();
      for (const item of items) body.append('files', item.file, encodeURIComponent(item.path));
      const query = targetDir ? `?dir=${encodeURIComponent(targetDir)}` : '';
      const result = await api<RepositoryFiles & { uploaded: string[] }>(`/projects/${projectId}/files/upload${query}`, body);
      apply(result);
      const dirsToOpen = new Set<string>();
      if (targetDir) { dirsToOpen.add(targetDir); for (const anc of ancestors(targetDir)) dirsToOpen.add(anc); }
      for (const rel of result.uploaded || []) for (const anc of ancestors(rel)) dirsToOpen.add(anc);
      expandFolders([...dirsToOpen]);
      const count = result.uploaded?.length || items.length;
      setStatus(tn(count, 'Added {n} file', 'Added {n} files'));
      onChanged?.();
    } catch (failure) {
      setActionError(failure instanceof Error ? failure.message : String(failure));
      setStatus(null);
      void reload();
      onChanged?.();
    } finally { setBusy(false); }
  }

  function chooseFiles(dir = '') {
    uploadDir.current = dir;
    if (filePicker.current) { filePicker.current.value = ''; filePicker.current.click(); }
  }
  function chooseFolder(dir = '') {
    uploadDir.current = dir;
    if (folderPicker.current) { folderPicker.current.value = ''; folderPicker.current.click(); }
  }
  async function handleDrop(event: DragEvent, targetDir = '') {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault(); event.stopPropagation();
    setDropTarget(null);
    try {
      const items = await collectDrop(event.dataTransfer);
      if (!panel.current?.matches(':popover-open')) show();
      await uploadItems(items, targetDir);
    } catch (failure) {
      setActionError(failure instanceof Error ? failure.message : String(failure));
    }
  }
  async function submitNewFolder(event: React.FormEvent) {
    event.preventDefault();
    const target = newFolderName.trim();
    if (!target || busy) return;
    setBusy(true); setActionError(null);
    try {
      const result = await api<RepositoryFiles & { path: string }>(`/projects/${projectId}/files/folder`, { path: target });
      apply(result);
      expandFolders([...ancestors(result.path), result.path]);
      setCreatingFolder(false); setNewFolderName(''); setStatus(t('Folder created'));
      onChanged?.();
    } catch (failure) {
      setActionError(failure instanceof Error ? failure.message : String(failure));
    } finally { setBusy(false); }
  }
  async function submitRename(event: React.FormEvent) {
    event.preventDefault();
    if (!renaming || busy) return;
    const to = renaming.value.trim();
    if (!to || to === renaming.path) { setRenaming(null); return; }
    setBusy(true); setActionError(null);
    try {
      const result = await api<RepositoryFiles & { from: string; to: string }>(`/projects/${projectId}/files/rename`, { from: renaming.path, to });
      apply(result);
      expandFolders(ancestors(result.to));
      setRenaming(null); setStatus(t('Renamed'));
      onChanged?.();
    } catch (failure) {
      setActionError(failure instanceof Error ? failure.message : String(failure));
    } finally { setBusy(false); }
  }
  async function confirmDelete() {
    if (!deleting || busy) return;
    setBusy(true); setActionError(null); setDeleteError(null);
    try {
      const result = await api<RepositoryFiles>(`/projects/${projectId}/files/delete`, { path: deleting.path });
      apply(result);
      setDeleting(null); setStatus(t('Deleted'));
      onChanged?.();
    } catch (failure) {
      setDeleteError(failure instanceof Error ? failure.message : String(failure));
    } finally { setBusy(false); }
  }
  async function revealInFolder(target?: string) {
    setActionError(null);
    try { await api(`/projects/${projectId}/files/reveal`, target ? { path: target } : {}); }
    catch (failure) { setActionError(failure instanceof Error ? failure.message : String(failure)); }
  }

  function openFile(file: string) {
    if (BINARY.test(file)) {
      if (INLINE_IMAGE.test(file) || INLINE_PDF.test(file)) {
        close();
        setPreview(file);
      } else {
        const link = window.document.createElement('a');
        link.href = resourceLink(rawFileRoute(projectId, file, true));
        link.download = file.slice(file.lastIndexOf('/') + 1);
        link.click();
      }
      return;
    }
    close();
    onOpen(file);
  }

  const rows = (folder: Folder, depth: number): React.ReactNode[] => [
    ...folder.folders.map(child => {
      const expanded = folders.has(child.path);
      const isDropping = dropTarget === child.path;
      const isRenaming = renaming?.path === child.path;
      return <li key={'d:' + child.path} className={'repo-row folder' + (isDropping ? ' drop-target' : '')} style={{ '--depth': depth } as React.CSSProperties}
        onDragOver={event => { if (!event.dataTransfer.types.includes('Files')) return; event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = 'copy'; setDropTarget(child.path); }}
        onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null) && dropTarget === child.path) setDropTarget(null); }}
        onDrop={event => void handleDrop(event, child.path)}>
        {isRenaming ? <form className="repo-inline-form" style={{ paddingLeft: `calc(8px + ${depth} * 16px)` }} onSubmit={event => void submitRename(event)}>
          <label className="sr-only" htmlFor={renameInputId}>{t('New path for {name}', { name: child.path })}</label>
          <input id={renameInputId} className="repo-inline-input" value={renaming.value} autoFocus disabled={busy} onChange={event => setRenaming({ ...renaming, value: event.target.value })}
            onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setRenaming(null); } }}/>
          <button type="submit" className="icon-button" disabled={busy} aria-label={t('Save name')}><Icon name="check" size={12}/></button>
          <button type="button" className="icon-button" disabled={busy} aria-label={t('Cancel')} onClick={() => setRenaming(null)}><Icon name="close" size={12}/></button>
        </form> : <div className="repo-row-head">
          <button type="button" className="repo-entry" aria-expanded={expanded} title={child.path} onClick={() => toggle(child.path)}>
            <Icon name="chevronRight" size={12}/><Icon name="folder" size={14}/><span className="repo-name">{child.name}</span>
          </button>
          <span className="repo-row-actions">
            <button type="button" className="icon-button" disabled={busy} aria-label={t('Upload files to {folder}', { folder: child.path })} title={t('Upload files to {folder}', { folder: child.path })} onClick={() => chooseFiles(child.path)}><Icon name="upload" size={12}/></button>
            <button type="button" className="icon-button" disabled={busy} aria-label={t('Rename {name}', { name: child.path })} title={t('Rename')} onClick={() => setRenaming({ path: child.path, value: child.path })}><Icon name="pen" size={12}/></button>
            <button type="button" className="icon-button" disabled={busy} aria-label={t('Delete {name}', { name: child.path })} title={t('Delete')} onClick={() => { close(); setDeleting({ path: child.path, folder: true }); }}><Icon name="trash" size={12}/></button>
          </span>
        </div>}
        {expanded && <ul role="group">{rows(child, depth + 1)}</ul>}
      </li>;
    }),
    ...folder.files.map(file => {
      const current = file.path === document;
      const isRenaming = renaming?.path === file.path;
      return <li key={'f:' + file.path} className={'repo-row file' + (current ? ' current' : '') + (file.path === editing ? ' editing' : '')} style={{ '--depth': depth } as React.CSSProperties}>
        {isRenaming ? <form className="repo-inline-form" style={{ paddingLeft: `calc(26px + ${depth} * 16px)` }} onSubmit={event => void submitRename(event)}>
          <label className="sr-only" htmlFor={renameInputId}>{t('New path for {name}', { name: file.path })}</label>
          <input id={renameInputId} className="repo-inline-input" value={renaming.value} autoFocus disabled={busy} onChange={event => setRenaming({ ...renaming, value: event.target.value })}
            onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setRenaming(null); } }}/>
          <button type="submit" className="icon-button" disabled={busy} aria-label={t('Save name')}><Icon name="check" size={12}/></button>
          <button type="button" className="icon-button" disabled={busy} aria-label={t('Cancel')} onClick={() => setRenaming(null)}><Icon name="close" size={12}/></button>
        </form> : <div className="repo-row-head">
          <button type="button" className="repo-entry" aria-current={file.path === editing ? 'true' : undefined} title={file.path} onClick={() => openFile(file.path)}>
            <Icon name={file.root ? 'pdf' : IMAGE.test(file.path) ? 'image' : 'paper'} size={14}/><span className="repo-name">{file.name}</span>
          </button>
          <span className="repo-row-actions">
            {(file.root || file.compilable) && (current
              ? <span className="repo-state" role="img" aria-label={t('Compiled document')} title={t('Compiled document')}><Icon name="check" size={13}/></span>
              : switching === file.path ? <span className="repo-state"><span className="spinner" role="status" aria-label={t('Compiling the PDF…')}/></span>
              : <button type="button" className={'icon-button repo-compile' + (file.root ? '' : ' repo-hover-action')} disabled={Boolean(switching)} aria-label={t('Compile {name}', { name: file.name })} title={t('Compile this document')} onClick={() => void compile(file.path)}><Icon name="compile" size={12}/></button>)}
            <button type="button" className="icon-button repo-hover-action" disabled={busy} aria-label={t('Rename {name}', { name: file.path })} title={t('Rename')} onClick={() => setRenaming({ path: file.path, value: file.path })}><Icon name="pen" size={12}/></button>
            <button type="button" className="icon-button repo-hover-action" disabled={busy} aria-label={t('Delete {name}', { name: file.path })} title={t('Delete')} onClick={() => { close(); setDeleting({ path: file.path, folder: false }); }}><Icon name="trash" size={12}/></button>
          </span>
        </div>}
      </li>;
    }),
  ];

  // The trigger names the document of the PDF on screen, else the one the
  // paper compiles; the menu lists every file and accepts file drops.
  const named = shownDocument ?? document, name = named ? named.slice(named.lastIndexOf('/') + 1) : '';
  const label = name ? `${t('Files')} · ${name}` : t('Files');
  return <span className="menu-anchor repo-files-anchor">
    <input ref={filePicker} type="file" multiple hidden onChange={event => {
      const list = Array.from(event.target.files || []).map(file => ({ file, path: file.name }));
      void uploadItems(list, uploadDir.current);
    }}/>
    <input ref={folderPicker} type="file" multiple hidden onChange={event => {
      const list = Array.from(event.target.files || []).map(file => ({ file, path: file.webkitRelativePath || file.name }));
      void uploadItems(list, uploadDir.current);
    }}/>
    <button ref={trigger} type="button" className="icon-button repo-files-trigger" aria-label={label} title={named ? `${t('Files')} · ${named}` : label} aria-expanded={shown} aria-controls={id}
      popoverTarget={id}
      onDragOver={event => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; } }}
      onDrop={event => void handleDrop(event, '')}
      onClick={event => { event.preventDefault(); if (panel.current?.matches(':popover-open')) close(); else show(); }}>
      <Icon name="folder" size={16}/>
    </button>
    <div ref={panel} id={id} popover="auto" className={'repo-files-panel' + (dropTarget === '' ? ' drop-target' : '')}
      onToggle={event => { const isOpen = (event.nativeEvent as ToggleEvent).newState === 'open'; setShown(isOpen); if (!isOpen) { setDropTarget(null); setCreatingFolder(false); setRenaming(null); } }}
      onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation(); }}
      onDragOver={event => { if (!event.dataTransfer.types.includes('Files')) return; event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; setDropTarget(''); }}
      onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropTarget(null); }}
      onDrop={event => void handleDrop(event, '')}>
      <div className="repo-files-toolbar" role="toolbar" aria-label={t('Repository file actions')}>
        <button type="button" className="repo-toolbar-button" disabled={busy} onClick={() => chooseFiles('')}><Icon name="upload" size={13}/><span>{t('Upload files')}</span></button>
        <button type="button" className="icon-button" disabled={busy} aria-label={t('Upload folder')} title={t('Upload folder')} onClick={() => chooseFolder('')}><Icon name="folder" size={13}/></button>
        <button type="button" className="icon-button" disabled={busy} aria-label={t('New folder')} title={t('New folder')} onClick={() => { setCreatingFolder(value => !value); setActionError(null); }}><Icon name="folderPlus" size={13}/></button>
        {canReveal && <button type="button" className="icon-button" disabled={busy} aria-label={t('Show in folder')} title={t('Show in folder')} onClick={() => void revealInFolder()}><Icon name="external" size={13}/></button>}
      </div>
      {creatingFolder && <form className="repo-inline-form repo-new-folder-form" onSubmit={event => void submitNewFolder(event)}>
        <label className="sr-only" htmlFor={folderInputId}>{t('Folder path')}</label>
        <input id={folderInputId} className="repo-inline-input" placeholder={t('e.g. figures')} value={newFolderName} autoFocus disabled={busy} onChange={event => setNewFolderName(event.target.value)}
          onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setCreatingFolder(false); } }}/>
        <button type="submit" className="icon-button" disabled={busy || !newFolderName.trim()} aria-label={t('Create folder')}><Icon name="check" size={12}/></button>
        <button type="button" className="icon-button" disabled={busy} aria-label={t('Cancel')} onClick={() => setCreatingFolder(false)}><Icon name="close" size={12}/></button>
      </form>}
      {status && <p className="repo-files-status" role="status">{status}</p>}
      {actionError && <p className="repo-files-status error" role="alert">{actionError}</p>}
      <ul role="list" aria-label={t('Repository files')} className="repo-files-list">
        {root ? rows(root, 0)
          : error ? <li className="repo-files-error"><span role="alert">{error}</span><button type="button" className="note-link" onFocus={event => { focusFrom.current = event.currentTarget; }} onClick={() => void reload()}>{t('Retry')}</button></li>
          : <li><span className="spinner" role="status" aria-label={t('Loading files…')}/></li>}
      </ul>
      <p className="repo-files-hint">{t('Drop files or folders here to add them to the paper.')}</p>
    </div>
    <PreviewDialog projectId={projectId} file={preview} onClose={() => setPreview(null)}/>
    <DeleteConfirmDialog target={deleting} busy={busy} error={deleteError} onCancel={() => { setDeleting(null); setDeleteError(null); }} onConfirm={confirmDelete}/>
  </span>;
}
