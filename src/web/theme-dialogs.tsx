import { useEffect, useId, useLayoutEffect, useRef, useState, type ChangeEvent, type DragEvent, type FormEvent } from 'react';
import {
  MAX_THEME_NAME_LENGTH,
  RESERVED_THEME_IDS,
  deriveModeFromSeed,
  isValidThemeId,
  pairImportedThemes,
  parseImportedThemeJson,
  parseJsonc,
  parsePapilotThemeFile,
  parseVsCodeTheme,
  themeIdFromName,
  type CustomTheme,
  type ImportedThemeEntry,
  type ImportedThemeMode,
} from '../theme-import.ts';
import { PRESETS, appearanceVariables, hexColor, type Appearance, type ColorMode } from './appearance.ts';
import { ChipSelect } from './chip-select.tsx';
import { loadCustomThemes, replaceCustomThemeCollection, upsertCustomTheme } from './custom-themes.ts';
import { keepDialogFocus } from './focus.ts';
import { Icon } from './icons.tsx';
import { locale, t } from './i18n.ts';
import './theme-dialogs.css';

export type ThemeApi = <T = any>(route: string, body?: unknown, signal?: AbortSignal) => Promise<T>;

type OpenVsxSort = 'downloadCount' | 'relevance' | 'rating' | 'timestamp';

interface OpenVsxSearchResult {
  namespace: string;
  name: string;
  displayName: string;
  publisher: string;
  version: string;
  license: string;
  description: string;
  downloadCount: number;
  iconUrl?: string;
  homepage?: string;
  themeCount: number;
}

const MAX_IMPORT_FILE_BYTES = 256 * 1024;
const SEARCH_DEBOUNCE_MS = 350;
const POPULAR_SEARCHES = ['Catppuccin', 'Tokyo Night', 'Dracula', 'Nord'] as const;

export function FlatThemeSwatch({ bg, accent, primary, className }: { bg: string; accent: string; primary: string; className?: string }) {
  const hasDistinctPrimary = primary.toLowerCase() !== accent.toLowerCase();
  return <svg className={className ? `theme-flat-swatch ${className}` : 'theme-flat-swatch'} viewBox="0 0 48 48" aria-hidden="true">
    <rect width="48" height="48" fill={bg}/>
    {hasDistinctPrimary ? <>
      <polygon points="10,48 48,10 48,48" fill={accent}/>
      <polygon points="26,48 48,26 48,48" fill={primary}/>
    </> : <polygon points="16,48 48,16 48,48" fill={accent}/>}
  </svg>;
}

function defaultDraftPalette(mode: ColorMode): ImportedThemeMode {
  const base = PRESETS.papilot[mode];
  return deriveModeFromSeed(mode, {
    bg: base.background,
    text: base.foreground,
    sidebar: base.sidebar,
    accent: base.accent,
  });
}

function DialogColorRow({ id, label, value, onChange }: { id: string; label: string; value: string; onChange: (hex: string) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const invalid = draft !== null && !hexColor(draft);
  function commit() {
    const parsed = hexColor(draft);
    if (parsed) onChange(parsed);
    if (!invalid) setDraft(null);
  }
  return <div className="theme-editor-color-row">
    <label className="theme-editor-color-label" htmlFor={id}>{label}</label>
    <div className="theme-editor-color-control">
      <div className="appearance-color-chip">
        <label className="appearance-swatch" style={{ background: value }} title={t('Choose {color} color', { color: label })}>
          <input
            type="color"
            aria-label={t('Choose {color} color', { color: label })}
            value={value}
            onChange={event => { setDraft(null); onChange(event.target.value); }}
          />
        </label>
        <input
          id={id}
          type="text"
          className="appearance-hex"
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? `${id}-error` : undefined}
          spellCheck={false}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="none"
          maxLength={7}
          value={draft ?? value.toUpperCase()}
          onChange={event => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={event => {
            if (event.key === 'Enter') { event.preventDefault(); commit(); }
            if (event.key === 'Escape' && draft !== null) { event.preventDefault(); event.stopPropagation(); setDraft(null); }
          }}
        />
      </div>
      {invalid && <small id={`${id}-error`} className="appearance-color-error">{t('Use a hex color, like #2563EB.')}</small>}
    </div>
  </div>;
}

export function CreateThemeDialog({
  mode,
  editingTheme,
  seedTheme,
  initialMode,
  resolved,
  appearance,
  existingThemes,
  onSave,
  onClose,
}: {
  mode: 'create' | 'edit';
  editingTheme?: CustomTheme;
  seedTheme?: { name: string; light?: ImportedThemeMode; dark?: ImportedThemeMode };
  initialMode: ColorMode;
  resolved: ColorMode;
  appearance: Appearance;
  existingThemes: readonly CustomTheme[];
  onSave: (theme: CustomTheme, created: boolean) => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const nameId = useId();
  const bgId = useId();
  const textId = useId();
  const accentId = useId();
  const sidebarId = useId();
  const dualId = useId();
  const source = editingTheme ?? seedTheme;

  const [name, setName] = useState(() => editingTheme?.name ?? seedTheme?.name ?? '');
  const [includeBoth, setIncludeBoth] = useState(() => {
    if (editingTheme) return Boolean(editingTheme.light && editingTheme.dark);
    if (seedTheme) return Boolean(seedTheme.light && seedTheme.dark);
    return true;
  });
  const [activeMode, setActiveMode] = useState<ColorMode>(() => {
    if (source) {
      if (source[initialMode]) return initialMode;
      return source.dark ? 'dark' : 'light';
    }
    return initialMode;
  });
  const [palettes, setPalettes] = useState<Record<ColorMode, ImportedThemeMode>>(() => ({
    light: source?.light ? { ...source.light, preview: { ...source.light.preview } } : defaultDraftPalette('light'),
    dark: source?.dark ? { ...source.dark, preview: { ...source.dark.preview } } : defaultDraftPalette('dark'),
  }));
  const [customSidebar, setCustomSidebar] = useState<Record<ColorMode, boolean>>(() => {
    const isCustom = (m: ColorMode) => {
      const palette = source?.[m];
      if (!palette) return false;
      const derived = deriveModeFromSeed(m, { bg: palette.bg, text: palette.text, accent: palette.accent });
      return palette.sidebar.toLowerCase() !== derived.sidebar.toLowerCase();
    };
    return { light: isCustom('light'), dark: isCustom('dark') };
  });
  const [error, setError] = useState('');
  const savedRef = useRef(false);
  const latestRestoreRef = useRef({ appearance, resolved });
  latestRestoreRef.current = { appearance, resolved };

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const element = dialogRef.current!;
    element.showModal();
    return () => {
      element.close();
      if (opener?.isConnected && opener.getClientRects().length) opener.focus();
    };
  }, []);

  const currentPalette = palettes[activeMode];

  // Live preview the draft palette directly on the document; cleanly restore committed theme on cancel/close.
  useLayoutEffect(() => {
    const draftTheme: CustomTheme = {
      id: '__draft-preview__',
      name: 'Preview',
      [activeMode]: currentPalette,
    };
    const previewAppearance: Appearance = {
      ...appearance,
      preset: '__draft-preview__',
      presets: undefined,
      accent: 'default',
      colors: { light: {}, dark: {} },
    };
    document.documentElement.dataset.theme = activeMode;
    const previewVars = appearanceVariables(previewAppearance, activeMode, [draftTheme]);
    for (const [key, value] of Object.entries(previewVars)) {
      document.documentElement.style.setProperty(key, value);
    }
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', previewVars['--bg']);
  }, [activeMode, currentPalette, appearance]);

  useEffect(() => () => {
    if (savedRef.current) return;
    const { appearance: committedAppearance, resolved: committedResolved } = latestRestoreRef.current;
    const committedThemes = loadCustomThemes();
    document.documentElement.dataset.theme = committedResolved;
    const restoredVars = appearanceVariables(committedAppearance, committedResolved, committedThemes);
    for (const [key, value] of Object.entries(restoredVars)) {
      document.documentElement.style.setProperty(key, value);
    }
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', restoredVars['--bg']);
  }, []);

  function updateSeed(field: 'bg' | 'text' | 'accent' | 'sidebar', value: string) {
    setError('');
    if (field === 'sidebar') {
      setCustomSidebar(prev => ({ ...prev, [activeMode]: true }));
    }
    setPalettes(prev => {
      const existing = prev[activeMode];
      const useSidebar = field === 'sidebar' ? value : (customSidebar[activeMode] ? existing.sidebar : undefined);
      const next = deriveModeFromSeed(activeMode, {
        bg: field === 'bg' ? value : existing.bg,
        text: field === 'text' ? value : existing.text,
        accent: field === 'accent' ? value : existing.accent,
        ...(useSidebar ? { sidebar: useSidebar } : {}),
      });
      return { ...prev, [activeMode]: next };
    });
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setError(t('Enter a theme name.'));
      return;
    }
    if (trimmed.length > MAX_THEME_NAME_LENGTH) {
      setError(t('Theme names must be {max} characters or fewer.', { max: MAX_THEME_NAME_LENGTH }));
      return;
    }

    const otherIds = existingThemes
      .filter(item => item.id !== editingTheme?.id)
      .map(item => item.id);
    const id = editingTheme
      ? editingTheme.id
      : themeIdFromName(trimmed, otherIds);

    if (!isValidThemeId(id) || RESERVED_THEME_IDS.has(id)) {
      setError(t('Choose a different theme name.'));
      return;
    }

    const saved: CustomTheme = {
      id,
      name: trimmed,
      ...(includeBoth
        ? { light: palettes.light, dark: palettes.dark }
        : activeMode === 'light'
          ? { light: palettes.light }
          : { dark: palettes.dark }),
      ...(editingTheme?.collection ? { collection: editingTheme.collection } : {}),
      source: editingTheme?.source ?? 'custom',
    };

    try {
      upsertCustomTheme(saved);
      savedRef.current = true;
      onSave(saved, mode === 'create');
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('Could not save theme.'));
    }
  }

  const previewModes: readonly ColorMode[] = includeBoth ? ['light', 'dark'] : [activeMode];

  return <dialog
    ref={dialogRef}
    className="modal-backdrop"
    aria-labelledby={titleId}
    onKeyDown={keepDialogFocus}
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}
  >
    <section className="modal theme-dialog theme-create-modal">
      <button type="button" className="modal-close icon-button" aria-label={t('Close')} onClick={onClose}><Icon name="close"/></button>
      <h2 id={titleId}>{mode === 'edit' ? t('Edit theme') : t('Create theme')}</h2>
      <form className="theme-create-form" onSubmit={handleSubmit}>
        <div className="theme-create-preview" aria-hidden="true">
          <div className="theme-create-preview-swatches">
            {previewModes.map(m => <span key={m} className={`appearance-theme-orb is-${m}${m === activeMode ? ' is-focused' : ''}`}>
              <FlatThemeSwatch bg={palettes[m].bg} accent={palettes[m].accent} primary={palettes[m].primary}/>
            </span>)}
          </div>
          <div className="theme-create-mini" style={{ background: currentPalette.bg, color: currentPalette.text, borderColor: currentPalette.line ?? 'var(--line)' }}>
            <span className="theme-create-mini-sidebar" style={{ background: currentPalette.sidebar, borderColor: currentPalette.line ?? 'var(--line)' }}>
              <i style={{ background: currentPalette.text }}/>
              <i style={{ background: currentPalette.text }}/>
            </span>
            <span className="theme-create-mini-body">
              <strong style={{ color: currentPalette.text }}>{name.trim() || t('Untitled theme')}</strong>
              <span className="theme-create-mini-btn" style={{ background: currentPalette.primary }}/>
            </span>
          </div>
        </div>

        <div className="theme-editor-field">
          <label htmlFor={nameId}>{t('Theme name')}</label>
          <input
            id={nameId}
            type="text"
            autoFocus
            required
            maxLength={MAX_THEME_NAME_LENGTH}
            placeholder={t('e.g. Studio Slate')}
            value={name}
            onChange={event => { setName(event.target.value); setError(''); }}
          />
        </div>

        <div className="theme-editor-mode-bar">
          <div className="segmented" role="radiogroup" aria-label={t('Palette mode')}>
            {(['light', 'dark'] as const).map(m => <label key={m} className={activeMode === m ? 'checked' : undefined}>
              <input type="radio" name="theme-editor-mode" value={m} checked={activeMode === m} onChange={() => setActiveMode(m)}/>
              <span>{m === 'light' ? t('Light') : t('Dark')}</span>
            </label>)}
          </div>
          <label className="theme-editor-dual" htmlFor={dualId}>
            <input id={dualId} type="checkbox" checked={includeBoth} onChange={event => setIncludeBoth(event.target.checked)}/>
            <span>{t('Include both light and dark')}</span>
          </label>
        </div>

        <div className="theme-editor-colors">
          <DialogColorRow key={`bg-${activeMode}`} id={bgId} label={t('Background')} value={currentPalette.bg} onChange={value => updateSeed('bg', value)}/>
          <DialogColorRow key={`text-${activeMode}`} id={textId} label={t('Foreground')} value={currentPalette.text} onChange={value => updateSeed('text', value)}/>
          <DialogColorRow key={`accent-${activeMode}`} id={accentId} label={t('Accent')} value={currentPalette.accent} onChange={value => updateSeed('accent', value)}/>
          <DialogColorRow key={`sidebar-${activeMode}`} id={sidebarId} label={t('Sidebar')} value={currentPalette.sidebar} onChange={value => updateSeed('sidebar', value)}/>
        </div>

        {error && <p className="theme-dialog-error" role="alert">{error}</p>}

        <div className="button-row theme-dialog-actions">
          <button type="button" className="button secondary" onClick={onClose}>{t('Cancel')}</button>
          <button type="submit" className="button primary">{mode === 'edit' ? t('Save theme') : t('Create theme')}</button>
        </div>
      </form>
    </section>
  </dialog>;
}

function ExtensionIcon({ iconUrl }: { iconUrl?: string }) {
  const [failed, setFailed] = useState(false);
  return <span className="theme-vsx-icon" aria-hidden="true">
    {iconUrl && !failed
      ? <img src={iconUrl} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)}/>
      : <Icon name="layers" size={16}/>}
  </span>;
}

function humanizeFilename(filename: string): string {
  return filename
    .replace(/\.[^.]+$/, '')
    .replace(/[-_.]+/g, ' ')
    .trim() || 'Imported Theme';
}

export function AddThemeDialog({
  api,
  existingThemes,
  onInstalled,
  onClose,
}: {
  api?: ThemeApi;
  existingThemes: readonly CustomTheme[];
  onInstalled: (themes: CustomTheme[], updated: boolean) => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const sessionRef = useRef<AbortController | null>(null);
  const searchControllerRef = useRef<AbortController | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const titleId = useId();
  const vsxHeadingId = useId();
  const jsonHeadingId = useId();
  const searchId = useId();
  const jsonId = useId();

  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<OpenVsxSort>('downloadCount');
  const [results, setResults] = useState<OpenVsxSearchResult[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState('');
  const [installingId, setInstallingId] = useState<string | null>(null);

  const [jsonText, setJsonText] = useState('');
  const [fileName, setFileName] = useState('');
  const [readingFile, setReadingFile] = useState(false);
  const [dropActive, setDropActive] = useState(false);
  const [jsonError, setJsonError] = useState('');
  const [conflicts, setConflicts] = useState<CustomTheme[] | null>(null);

  const downloadFormat = new Intl.NumberFormat(locale(), { notation: 'compact', maximumFractionDigits: 1 });

  useEffect(() => {
    const controller = new AbortController();
    sessionRef.current = controller;
    const opener = document.activeElement as HTMLElement | null;
    const element = dialogRef.current!;
    element.showModal();
    return () => {
      if (debounceRef.current !== null) clearTimeout(debounceRef.current);
      searchControllerRef.current?.abort();
      controller.abort();
      element.close();
      if (opener?.isConnected && opener.getClientRects().length) opener.focus();
    };
  }, []);

  function runSearch(rawQuery: string, nextSort: OpenVsxSort) {
    if (!api) return;
    const trimmed = rawQuery.trim();
    if (debounceRef.current !== null) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    searchControllerRef.current?.abort();
    if (!trimmed) {
      setResults(null);
      setSearchError('');
      setSearching(false);
      return;
    }
    const controller = new AbortController();
    searchControllerRef.current = controller;
    setSearching(true);
    setSearchError('');
    void api<{ results: OpenVsxSearchResult[] }>(
      `/themes/openvsx/search?q=${encodeURIComponent(trimmed)}&sort=${encodeURIComponent(nextSort)}`,
      undefined,
      controller.signal,
    ).then(
      data => {
        if (controller.signal.aborted) return;
        setResults(Array.isArray(data?.results) ? data.results : []);
        setSearching(false);
      },
      cause => {
        if (controller.signal.aborted) return;
        setResults(null);
        setSearching(false);
        setSearchError(cause instanceof Error ? cause.message : t('Open VSX search failed.'));
      },
    );
  }

  function scheduleSearch(nextQuery: string, nextSort = sort) {
    setQuery(nextQuery);
    if (!api) return;
    if (debounceRef.current !== null) clearTimeout(debounceRef.current);
    const trimmed = nextQuery.trim();
    if (!trimmed) {
      searchControllerRef.current?.abort();
      setResults(null);
      setSearchError('');
      setSearching(false);
      return;
    }
    debounceRef.current = setTimeout(() => {
      debounceRef.current = null;
      runSearch(trimmed, nextSort);
    }, SEARCH_DEBOUNCE_MS);
  }

  function changeSort(nextSort: OpenVsxSort) {
    setSort(nextSort);
    if (query.trim()) runSearch(query, nextSort);
  }

  async function installExtension(extension: OpenVsxSearchResult) {
    if (!api || installingId) return;
    const extKey = `${extension.namespace}.${extension.name}`.toLowerCase();
    const collectionId = `open-vsx:${extKey}`;
    const alreadyInstalled = existingThemes.some(item => item.collection?.id.toLowerCase() === collectionId);
    setInstallingId(extKey);
    setSearchError('');
    try {
      const imported = await api<{ collection: NonNullable<CustomTheme['collection']>; themes: CustomTheme[] }>(
        '/themes/openvsx/import',
        { namespace: extension.namespace, name: extension.name },
        sessionRef.current?.signal,
      );
      if (sessionRef.current?.signal.aborted) return;
      if (!Array.isArray(imported?.themes) || imported.themes.length === 0) {
        setSearchError(t('No supported color themes were found in this extension.'));
        return;
      }
      replaceCustomThemeCollection(imported.collection.id, imported.themes);
      onInstalled(imported.themes, alreadyInstalled);
      onClose();
    } catch (cause) {
      if (sessionRef.current?.signal.aborted) return;
      setSearchError(cause instanceof Error ? cause.message : t('Could not install theme from Open VSX.'));
    } finally {
      setInstallingId(null);
    }
  }

  async function handleFiles(files: readonly File[]) {
    if (files.length === 0) return;
    const signal = sessionRef.current?.signal;
    if (signal?.aborted) return;
    setJsonError('');
    setConflicts(null);

    if (files.length === 1) {
      const file = files[0]!;
      if (file.size > MAX_IMPORT_FILE_BYTES) {
        setJsonError(t('Theme files must be 256 KB or smaller.'));
        return;
      }
      setReadingFile(true);
      try {
        const text = await file.text();
        if (signal?.aborted) return;
        setJsonText(text);
        setFileName(file.name);
      } catch {
        if (signal?.aborted) return;
        setJsonError(t('Could not read that file. Paste the JSON below instead.'));
      } finally {
        if (!signal?.aborted) setReadingFile(false);
      }
      return;
    }

    setReadingFile(true);
    try {
      const vsCodeEntries: ImportedThemeEntry[] = [];
      const papilotThemes: CustomTheme[] = [];
      const errors: string[] = [];
      for (const file of files) {
        if (signal?.aborted) return;
        if (file.size > MAX_IMPORT_FILE_BYTES) {
          errors.push(`${file.name}: ${t('Theme files must be 256 KB or smaller.')}`);
          continue;
        }
        try {
          const text = await file.text();
          if (signal?.aborted) return;
          const parsedRaw = parseJsonc(text);
          if (parsedRaw && typeof parsedRaw === 'object' && !Array.isArray(parsedRaw) && (parsedRaw as Record<string, unknown>).version === 1) {
            papilotThemes.push(parsePapilotThemeFile(parsedRaw));
          } else {
            const parsed = parseVsCodeTheme(parsedRaw, humanizeFilename(file.name));
            vsCodeEntries.push({ name: parsed.name, mode: parsed.mode, palette: parsed.palette });
          }
        } catch (cause) {
          errors.push(`${file.name}: ${cause instanceof Error ? cause.message : t('Invalid theme file.')}`);
        }
      }

      if (signal?.aborted) return;
      const paired = vsCodeEntries.length > 0 ? pairImportedThemes(vsCodeEntries, undefined, 'imported') : [];
      const allIncoming = [...papilotThemes, ...paired];
      const existingIds = new Set(loadCustomThemes().map(item => item.id));
      const installed: CustomTheme[] = [];
      const conflicting: CustomTheme[] = [];

      for (const theme of allIncoming) {
        if (existingIds.has(theme.id)) {
          conflicting.push(theme);
          continue;
        }
        try {
          upsertCustomTheme(theme);
          existingIds.add(theme.id);
          installed.push(theme);
        } catch (cause) {
          errors.push(`${theme.name}: ${cause instanceof Error ? cause.message : t('Could not save theme.')}`);
        }
      }

      if (installed.length > 0) onInstalled(installed, false);
      if (errors.length > 0) setJsonError(errors.join(' '));
      if (conflicting.length > 0) {
        setConflicts(conflicting);
      } else if (installed.length > 0 && errors.length === 0) {
        onClose();
      }
    } finally {
      if (!signal?.aborted) setReadingFile(false);
    }
  }

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const list = [...(event.currentTarget.files ?? [])];
    event.currentTarget.value = '';
    void handleFiles(list);
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDropActive(false);
    void handleFiles([...event.dataTransfer.files]);
  }

  function handleJsonImport() {
    setJsonError('');
    if (new TextEncoder().encode(jsonText).byteLength > MAX_IMPORT_FILE_BYTES) {
      setJsonError(t('Theme files must be 256 KB or smaller.'));
      return;
    }
    try {
      const parsed = parseImportedThemeJson(jsonText, fileName ? humanizeFilename(fileName) : 'Imported Theme');
      const current = loadCustomThemes();
      if (current.some(item => item.id === parsed.id)) {
        setConflicts([parsed]);
        return;
      }
      upsertCustomTheme(parsed);
      onInstalled([parsed], false);
      onClose();
    } catch (cause) {
      setJsonError(cause instanceof Error ? cause.message : t('Invalid theme JSON.'));
    }
  }

  function resolveConflicts(strategy: 'update' | 'copy') {
    if (!conflicts) return;
    setJsonError('');
    const current = loadCustomThemes();
    const usedIds = new Set(current.map(item => item.id));
    const saved: CustomTheme[] = [];
    try {
      for (const theme of conflicts) {
        if (strategy === 'update') {
          const existing = current.find(item => item.id === theme.id);
          const merged: CustomTheme = existing?.collection ? { ...theme, collection: existing.collection } : theme;
          upsertCustomTheme(merged);
          saved.push(merged);
        } else {
          const copyId = themeIdFromName(`${theme.name} copy`, usedIds);
          const copyName = `${theme.name} copy`.slice(0, MAX_THEME_NAME_LENGTH);
          const copy: CustomTheme = { ...theme, id: copyId, name: copyName, collection: undefined };
          upsertCustomTheme(copy);
          usedIds.add(copyId);
          saved.push(copy);
        }
      }
      setConflicts(null);
      if (saved.length > 0) onInstalled(saved, strategy === 'update');
      onClose();
    } catch (cause) {
      setJsonError(cause instanceof Error ? cause.message : t('Could not save theme.'));
    }
  }

  const sortOptions = [
    { value: 'downloadCount', label: t('Most downloaded') },
    { value: 'relevance', label: t('Most relevant') },
    { value: 'rating', label: t('Best rated') },
    { value: 'timestamp', label: t('Newest') },
  ];

  return <dialog
    ref={dialogRef}
    className="modal-backdrop"
    aria-labelledby={titleId}
    onKeyDown={keepDialogFocus}
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}
  >
    <section className="modal theme-dialog theme-add-modal">
      <button type="button" className="modal-close icon-button" aria-label={t('Close')} onClick={onClose}><Icon name="close"/></button>
      <h2 id={titleId}>{t('Add theme')}</h2>

      <div className="theme-add-body">
        {api && <section className="theme-vsx-section" aria-labelledby={vsxHeadingId}>
          <div className="theme-vsx-head">
            <div>
              <h3 id={vsxHeadingId}>{t('Search Open VSX')}</h3>
              <p>{t('Install open-source VS Code color themes from Open VSX.')}</p>
            </div>
            {results && results.length > 0 && <div className="theme-vsx-sort">
              <ChipSelect label={t('Sort themes')} value={sort} options={sortOptions} onChange={value => changeSort(value as OpenVsxSort)}/>
            </div>}
          </div>

          <search className="theme-vsx-search-bar">
            <label className="theme-vsx-search-field" htmlFor={searchId}>
              <Icon name="search" size={15}/>
              <input
                id={searchId}
                type="text"
                role="searchbox"
                autoFocus
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                placeholder={t('Search themes…')}
                value={query}
                onChange={event => scheduleSearch(event.target.value)}
                onKeyDown={event => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === 'Escape' && query) {
                    event.preventDefault();
                    event.stopPropagation();
                    scheduleSearch('');
                  } else if (event.key === 'Enter' && query.trim() && !installingId) {
                    event.preventDefault();
                    runSearch(query, sort);
                  }
                }}
              />
              {searching && <span className="spinner" aria-hidden="true"/>}
            </label>
          </search>

          <div className="theme-vsx-popular">
            <span className="theme-vsx-popular-label">{t('Popular')}</span>
            {POPULAR_SEARCHES.map(term => <button
              key={term}
              type="button"
              className="theme-chip"
              disabled={installingId !== null}
              onClick={() => {
                setQuery(term);
                runSearch(term, sort);
              }}
            >{term}</button>)}
          </div>

          <div className="sr-only" role="status" aria-live="polite">
            {searching
              ? t('Searching themes…')
              : results
                ? t('{count} themes found.', { count: results.length })
                : ''}
          </div>

          {searchError && <p className="theme-dialog-error" role="alert">{searchError}</p>}

          {results && (results.length === 0 ? <div className="theme-vsx-empty">
            <strong>{t('No supported themes found')}</strong>
            <span>{t('Try another search term or import a JSON theme file below.')}</span>
          </div> : <div className="theme-vsx-grid">
            {results.map(extension => {
              const extKey = `${extension.namespace}.${extension.name}`.toLowerCase();
              const collectionId = `open-vsx:${extKey}`;
              const installed = existingThemes.some(item => item.collection?.id.toLowerCase() === collectionId);
              const busy = installingId === extKey;
              return <article className="theme-vsx-card" key={extKey}>
                <div className="theme-vsx-card-top">
                  <ExtensionIcon iconUrl={extension.iconUrl}/>
                  <div className="theme-vsx-card-meta">
                    <h4>{extension.displayName}</h4>
                    <p>{extension.publisher} · {downloadFormat.format(extension.downloadCount)} · {extension.license}</p>
                  </div>
                </div>
                {extension.description && <p className="theme-vsx-card-desc">{extension.description}</p>}
                <div className="theme-vsx-card-foot">
                  {extension.homepage ? <a className="theme-vsx-link" href={extension.homepage} target="_blank" rel="noreferrer" aria-label={t('View source for {name}', { name: extension.displayName })}>
                    <Icon name="external" size={13}/>
                  </a> : <span/>}
                  <button
                    type="button"
                    className="button secondary compact"
                    disabled={installingId !== null}
                    onClick={() => void installExtension(extension)}
                  >
                    {busy ? <span className="spinner"/> : <Icon name="download" size={13}/>}
                    <span>{busy ? (installed ? t('Updating…') : t('Installing…')) : (installed ? t('Update') : t('Install'))}</span>
                  </button>
                </div>
              </article>;
            })}
          </div>)}
        </section>}

        {api && <div className="theme-add-divider" aria-hidden="true">
          <span/><span>{t('or import a JSON file')}</span><span/>
        </div>}

        <section className="theme-json-section" aria-labelledby={jsonHeadingId}>
          {conflicts ? <div className="theme-conflict-box">
            <div className="theme-conflict-text">
              <strong id={jsonHeadingId}>{t('Already installed')}</strong>
              <p>{conflicts.map(item => item.name).join(', ')}</p>
            </div>
            <div className="theme-conflict-actions">
              <button type="button" className="button primary compact" onClick={() => resolveConflicts('update')}>{t('Update existing')}</button>
              <button type="button" className="button secondary compact" onClick={() => resolveConflicts('copy')}>{t('Keep both')}</button>
              <button type="button" className="button ghost compact" onClick={() => setConflicts(null)}>{t('Back')}</button>
            </div>
          </div> : <>
            <div
              className={`theme-dropzone${dropActive ? ' is-drag' : ''}`}
              onDragEnter={event => { event.preventDefault(); setDropActive(true); }}
              onDragOver={event => { event.preventDefault(); setDropActive(true); }}
              onDragLeave={event => {
                if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                setDropActive(false);
              }}
              onDrop={handleDrop}
            >
              <div className="theme-dropzone-text">
                <strong id={jsonHeadingId}>{t('Theme JSON file')}</strong>
                <span>{fileName || t('Drop Papilot or VS Code .json files, or paste below.')}</span>
              </div>
              <button type="button" className="button secondary compact" disabled={readingFile} onClick={() => fileInputRef.current?.click()}>
                <Icon name="upload" size={13}/>
                <span>{readingFile ? t('Reading…') : t('Choose files')}</span>
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,.jsonc,application/json"
                multiple
                className="sr-only"
                onChange={handleFileChange}
              />
            </div>

            <div className="theme-json-field">
              <label htmlFor={jsonId}>{t('Theme JSON')}</label>
              <textarea
                id={jsonId}
                className="theme-json-textarea"
                rows={6}
                spellCheck={false}
                autoCorrect="off"
                autoCapitalize="none"
                placeholder={'{\n  "name": "My Theme",\n  "type": "dark",\n  "colors": { "editor.background": "#111419", "focusBorder": "#526477" }\n}'}
                value={jsonText}
                onChange={event => { setJsonText(event.target.value); setFileName(''); setJsonError(''); }}
              />
            </div>

            {jsonError && <p className="theme-dialog-error" role="alert">{jsonError}</p>}

            <div className="button-row theme-dialog-actions">
              <button type="button" className="button secondary" onClick={onClose}>{t('Cancel')}</button>
              <button type="button" className="button primary" disabled={!jsonText.trim() || readingFile} onClick={handleJsonImport}>
                <Icon name="plus" size={14}/>
                <span>{t('Add theme')}</span>
              </button>
            </div>
          </>}
        </section>
      </div>
    </section>
  </dialog>;
}
