import { useId, useState, type CSSProperties } from 'react';
import {
  deriveModeFromSeed,
  serializeThemeFile,
  type CustomTheme,
  type ImportedThemeMode,
} from '../theme-import.ts';
import {
  ACCENTS,
  DEFAULT_APPEARANCE,
  INTERFACE_SIZES,
  PRESETS,
  PRESET_IDS,
  activePresetForMode,
  appearanceColors,
  appearanceVariables,
  hexColor,
  resolveThemeSpec,
  type AccentId,
  type Appearance,
  type ColorMode,
  type PresetId,
  type ThemeModeSpec,
} from './appearance.ts';
import { ChipSelect } from './chip-select.tsx';
import { removeCustomTheme, useCustomThemes } from './custom-themes.ts';
import { DEFAULT_EDITOR_FONT_SIZE, EDITOR_FONT_SIZES, setEditorFontSize, useEditorFontSize } from './editor-font.ts';
import { Icon } from './icons.tsx';
import { locale, t } from './i18n.ts';
import type { Theme } from './theme.tsx';
import { AddThemeDialog, CreateThemeDialog, FlatThemeSwatch, type ThemeApi } from './theme-dialogs.tsx';
import './appearance-settings.css';

export type AppearanceSettingsProps = {
  theme: Theme;
  onTheme: (theme: Theme) => void;
  resolved: ColorMode;
  appearance: Appearance;
  onAppearance: (appearance: Appearance) => void;
  themesApi?: ThemeApi;
};

type ThemeCardItem = {
  id: string;
  label: string;
  subtitle?: string;
  custom?: CustomTheme;
  light?: ThemeModeSpec;
  dark?: ThemeModeSpec;
};

function MiniWorkspace({ appearance, mode, customThemes }: { appearance: Appearance; mode: ColorMode; customThemes: readonly CustomTheme[] }) {
  return <span className="appearance-mini" style={appearanceVariables(appearance, mode, customThemes) as CSSProperties}>
    <span className="appearance-mini-sidebar"><b/><i/><i/><i/></span>
    <span className="appearance-mini-main">
      <span className="appearance-mini-page"><b/><i/><i/><i/></span>
      <span className="appearance-mini-composer"><i/><em/></span>
    </span>
  </span>;
}

function presetLabel(id: PresetId) {
  if (id === 'papilot') return 'Papilot';
  if (id === 'paper') return t('Paper');
  if (id === 'slate') return t('Slate');
  return id.charAt(0).toUpperCase() + id.slice(1);
}

function specToSeedMode(mode: ColorMode, spec: ThemeModeSpec): ImportedThemeMode {
  return deriveModeFromSeed(mode, {
    bg: spec.background,
    text: spec.foreground,
    sidebar: spec.sidebar,
    accent: spec.accent,
  });
}

function downloadThemeJson(theme: CustomTheme) {
  const payload = JSON.stringify(serializeThemeFile(theme), null, 2) + '\n';
  const url = URL.createObjectURL(new Blob([payload], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `${theme.id}.papilot-theme.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

function ColorField({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  const errorId = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const invalid = draft !== null && !hexColor(draft);
  function commit() {
    const color = hexColor(draft);
    if (color) onChange(color);
    if (!invalid) setDraft(null);
  }
  return <div className="appearance-color-field">
    <div className="appearance-color-chip">
      <label className="appearance-swatch" style={{ background: value }} title={t('Choose {color} color', { color: label })}>
        <input type="color" aria-label={t('Choose {color} color', { color: label })} value={value} onChange={event => { setDraft(null); onChange(event.target.value); }}/>
      </label>
      <input className="appearance-hex" aria-label={label} aria-invalid={invalid || undefined} aria-describedby={invalid ? errorId : undefined} spellCheck={false} autoComplete="off" maxLength={7} value={draft ?? value.toUpperCase()} onChange={event => setDraft(event.target.value)} onBlur={commit} onKeyDown={event => {
        if (event.key === 'Enter') { event.preventDefault(); commit(); }
        if (event.key === 'Escape' && draft !== null) { event.preventDefault(); event.stopPropagation(); setDraft(null); }
      }}/>
    </div>
    {invalid && <small id={errorId} className="appearance-color-error">{t('Use a hex color, like #2563EB.')}</small>}
  </div>;
}

function PaperAppearanceOptions<T extends Appearance['review']>({ label, name, value, options, onChange }: { label: string; name: string; value: T; options: readonly T[]; onChange: (value: T) => void }) {
  return <div className="segmented appearance-paper-options" role="radiogroup" aria-label={label}>
    {options.map(mode => <label key={mode} className={value === mode ? 'checked' : undefined}>
      <input type="radio" name={name} value={mode} checked={value === mode} onChange={() => onChange(mode)}/>
      <span>{mode === 'pdf' ? 'PDF' : mode === 'theme' ? t('Auto') : t('Original')}</span>
    </label>)}
  </div>;
}

// Only the desktop app can zoom its own window; browsers already offer page zoom.
const nativeZoom = Boolean(window.papilotDesktop?.setZoom);

export function AppearanceSettings({ theme, onTheme, resolved, appearance, onAppearance, themesApi }: AppearanceSettingsProps) {
  const editorFont = useEditorFontSize();
  const customThemes = useCustomThemes();
  const [editorState, setEditorState] = useState<
    | { mode: 'create'; seed?: { name: string; light?: ImportedThemeMode; dark?: ImportedThemeMode } }
    | { mode: 'edit'; theme: CustomTheme }
    | null
  >(null);
  const [addOpen, setAddOpen] = useState(false);

  const activeLightId = activePresetForMode(appearance, 'light', customThemes);
  const activeDarkId = activePresetForMode(appearance, 'dark', customThemes);
  const activeResolvedId = resolved === 'light' ? activeLightId : activeDarkId;
  const activeSpec = resolveThemeSpec(activeResolvedId, resolved, customThemes);

  const colors = appearanceColors(appearance, resolved, customThemes);
  const customized = Object.values(appearance.colors).some(item => item.background || item.foreground);
  const accents = [
    { value: 'default', label: t('Default'), swatch: activeSpec.accent },
    { value: 'blue', label: t('Slate blue'), swatch: ACCENTS.blue },
    { value: 'graphite', label: t('Graphite'), swatch: ACCENTS.graphite },
    { value: 'stone', label: t('Stone'), swatch: ACCENTS.stone },
  ];
  const changeColor = (name: 'background' | 'foreground', value: string) => onAppearance({ ...appearance, colors: { ...appearance.colors, [resolved]: { ...appearance.colors[resolved], [name]: value } } });

  const builtInCards: ThemeCardItem[] = PRESET_IDS.map(id => ({
    id,
    label: presetLabel(id),
    light: PRESETS[id].light,
    dark: PRESETS[id].dark,
  }));

  const customCards: ThemeCardItem[] = customThemes.map(item => {
    const publisher = item.collection?.publisher?.trim();
    const subtitle = publisher && publisher.toLowerCase() !== item.name.trim().toLowerCase() ? publisher : undefined;
    return {
      id: item.id,
      label: item.name,
      ...(subtitle ? { subtitle } : {}),
      custom: item,
      ...(item.light ? { light: resolveThemeSpec(item.id, 'light', customThemes) } : {}),
      ...(item.dark ? { dark: resolveThemeSpec(item.id, 'dark', customThemes) } : {}),
    };
  });

  const cards = [...builtInCards, ...customCards];

  function selectCard(card: ThemeCardItem) {
    if (card.light && card.dark) {
      onAppearance({ ...appearance, preset: card.id, presets: undefined, accent: 'default', colors: { light: {}, dark: {} } });
      return;
    }
    const onlyMode: ColorMode = card.light ? 'light' : 'dark';
    const otherMode: ColorMode = onlyMode === 'light' ? 'dark' : 'light';
    const otherId = otherMode === 'light' ? activeLightId : activeDarkId;
    onAppearance({
      ...appearance,
      preset: onlyMode === resolved ? card.id : appearance.preset,
      presets: { [onlyMode]: card.id, [otherMode]: otherId },
      accent: 'default',
      colors: { ...appearance.colors, [onlyMode]: {} },
    });
    if (theme !== 'system' && theme !== onlyMode) onTheme(onlyMode);
  }

  function selectMode(card: ThemeCardItem, mode: ColorMode) {
    if (!card[mode]) return;
    const otherMode: ColorMode = mode === 'light' ? 'dark' : 'light';
    const otherId = otherMode === 'light' ? activeLightId : activeDarkId;
    if (otherId === card.id) {
      onAppearance({ ...appearance, preset: card.id, presets: undefined, accent: 'default', colors: { ...appearance.colors, [mode]: {} } });
    } else {
      onAppearance({
        ...appearance,
        presets: { [mode]: card.id, [otherMode]: otherId },
        accent: 'default',
        colors: { ...appearance.colors, [mode]: {} },
      });
    }
    if (theme !== 'system' && theme !== mode) onTheme(mode);
  }

  function applyInstalledThemes(themes: CustomTheme[]) {
    if (themes.length === 0) return;
    const preferred = themes.find(item => item[resolved]) ?? themes[0]!;
    const lightTheme = themes.find(item => item.light);
    const darkTheme = themes.find(item => item.dark);
    if (preferred.light && preferred.dark) {
      onAppearance({ ...appearance, preset: preferred.id, presets: undefined, accent: 'default', colors: { light: {}, dark: {} } });
    } else if (lightTheme && darkTheme && lightTheme.id !== darkTheme.id) {
      onAppearance({
        ...appearance,
        preset: preferred.id,
        presets: { light: lightTheme.id, dark: darkTheme.id },
        accent: 'default',
        colors: { light: {}, dark: {} },
      });
    } else {
      const onlyMode: ColorMode = preferred.light ? 'light' : 'dark';
      const otherMode: ColorMode = onlyMode === 'light' ? 'dark' : 'light';
      const otherId = otherMode === 'light' ? activeLightId : activeDarkId;
      onAppearance({
        ...appearance,
        preset: preferred.id,
        presets: { [onlyMode]: preferred.id, [otherMode]: otherId },
        accent: 'default',
        colors: { ...appearance.colors, [onlyMode]: {} },
      });
      if (theme !== 'system' && theme !== onlyMode) onTheme(onlyMode);
    }
  }

  function handleRemoveCustom(custom: CustomTheme) {
    removeCustomTheme(custom.id);
    const nextPreset = appearance.preset === custom.id ? 'papilot' : appearance.preset;
    const nextLight = appearance.presets?.light === custom.id ? 'papilot' : appearance.presets?.light;
    const nextDark = appearance.presets?.dark === custom.id ? 'papilot' : appearance.presets?.dark;
    const presets = nextLight || nextDark
      ? { ...(nextLight ? { light: nextLight } : {}), ...(nextDark ? { dark: nextDark } : {}) }
      : undefined;
    if (nextPreset !== appearance.preset || nextLight !== appearance.presets?.light || nextDark !== appearance.presets?.dark) {
      onAppearance({ ...appearance, preset: nextPreset, presets });
    }
  }

  function handleDuplicate(card: ThemeCardItem) {
    const seedLight = card.custom?.light ?? (card.light ? specToSeedMode('light', card.light) : undefined);
    const seedDark = card.custom?.dark ?? (card.dark ? specToSeedMode('dark', card.dark) : undefined);
    setEditorState({
      mode: 'create',
      seed: {
        name: t('{name} copy', { name: card.label }).slice(0, 48),
        ...(seedLight ? { light: seedLight } : {}),
        ...(seedDark ? { dark: seedDark } : {}),
      },
    });
  }

  return <div className="settings-page appearance-settings">
    <section aria-labelledby="appearance-mode">
      <h3 className="settings-section-title" id="appearance-mode">{t('Mode')}</h3>
      <div className="appearance-modes" role="radiogroup" aria-labelledby="appearance-mode">
        {(['system', 'light', 'dark'] as const).map(mode => <label className="appearance-mode" key={mode}>
          <input type="radio" name="theme" value={mode} checked={theme === mode} onChange={() => onTheme(mode)}/>
          <span className={`appearance-preview appearance-preview-${mode}`} aria-hidden="true">
            <MiniWorkspace appearance={appearance} mode={mode === 'system' ? 'light' : mode} customThemes={customThemes}/>
            {mode === 'system' && <span className="appearance-preview-half"><MiniWorkspace appearance={appearance} mode="dark" customThemes={customThemes}/></span>}
          </span>
          <span className="appearance-mode-label">{mode === 'system' ? t('System') : mode === 'light' ? t('Light') : t('Dark')}</span>
        </label>)}
      </div>
    </section>

    <section aria-labelledby="appearance-theme-heading">
      <div className="appearance-theme-head">
        <div className="appearance-theme-title-group">
          <h3 className="settings-section-title" id="appearance-theme-heading">{t('Theme')}</h3>
          {customized && <span className="appearance-customized">{t('Customized')}</span>}
        </div>
        <div className="appearance-theme-actions">
          <button type="button" className="button secondary compact" onClick={() => setEditorState({ mode: 'create' })}>
            <Icon name="plus" size={14}/>
            <span>{t('Create theme')}</span>
          </button>
          <button type="button" className="button secondary compact" onClick={() => setAddOpen(true)}>
            <Icon name="download" size={14}/>
            <span>{t('Add theme')}</span>
          </button>
        </div>
      </div>

      <div className="appearance-themes" role="radiogroup" aria-labelledby="appearance-theme-heading">
        {cards.map(card => {
          const lightActive = Boolean(card.light) && activeLightId === card.id;
          const darkActive = Boolean(card.dark) && activeDarkId === card.id;
          const cardChecked = activeResolvedId === card.id;
          const cardModes = (['light', 'dark'] as const).filter(mode => Boolean(card[mode]));
          return <div className={`appearance-theme-card${lightActive || darkActive ? ' is-selected' : ''}`} key={card.id} data-preset={card.id}>
            <input
              type="radio"
              className="appearance-theme-radio"
              name="appearance-theme"
              value={card.id}
              aria-label={card.label}
              checked={cardChecked}
              onChange={() => selectCard(card)}
            />
            <div className="appearance-theme-orbs">
              {cardModes.map(mode => {
                const modeSpec = card[mode]!;
                const isActive = mode === 'light' ? lightActive : darkActive;
                return <button
                  type="button"
                  className={`appearance-theme-orb-slot${isActive ? ' is-active' : ''}`}
                  key={mode}
                  aria-pressed={isActive}
                  aria-label={mode === 'light'
                    ? t('Use {name} for light mode', { name: card.label })
                    : t('Use {name} for dark mode', { name: card.label })}
                  title={mode === 'light'
                    ? t('Use {name} for light mode', { name: card.label })
                    : t('Use {name} for dark mode', { name: card.label })}
                  onClick={event => { event.stopPropagation(); selectMode(card, mode); }}
                >
                  <span className={`appearance-theme-orb is-${mode}`}>
                    <FlatThemeSwatch bg={modeSpec.background} accent={modeSpec.accent} primary={modeSpec.primary}/>
                  </span>
                  {isActive && <span className="appearance-orb-badge" aria-hidden="true"><Icon name={mode === 'light' ? 'sun' : 'moon'} size={12}/></span>}
                </button>;
              })}
            </div>
            <div className="appearance-theme-foot">
              <div className="appearance-theme-label-wrap">
                <span className="appearance-theme-name">{card.label}</span>
                {card.subtitle && <span className="appearance-theme-sub">{card.subtitle}</span>}
              </div>
              <div className="appearance-theme-card-actions">
                <button
                  type="button"
                  className="appearance-card-icon-btn"
                  aria-label={t('Duplicate {name}', { name: card.label })}
                  title={t('Duplicate theme')}
                  onClick={event => { event.stopPropagation(); handleDuplicate(card); }}
                ><Icon name="copy" size={13}/></button>
                {card.custom && <>
                  <button
                    type="button"
                    className="appearance-card-icon-btn"
                    aria-label={t('Edit {name}', { name: card.label })}
                    title={t('Edit theme')}
                    onClick={event => { event.stopPropagation(); setEditorState({ mode: 'edit', theme: card.custom! }); }}
                  ><Icon name="penLine" size={13}/></button>
                  <button
                    type="button"
                    className="appearance-card-icon-btn"
                    aria-label={t('Export {name}', { name: card.label })}
                    title={t('Export theme JSON')}
                    onClick={event => { event.stopPropagation(); downloadThemeJson(card.custom!); }}
                  ><Icon name="upload" size={13}/></button>
                  <button
                    type="button"
                    className="appearance-card-icon-btn is-danger"
                    aria-label={t('Remove {name}', { name: card.label })}
                    title={t('Remove theme')}
                    onClick={event => { event.stopPropagation(); handleRemoveCustom(card.custom!); }}
                  ><Icon name="trash" size={13}/></button>
                </>}
              </div>
            </div>
          </div>;
        })}
      </div>
    </section>

    <section aria-labelledby="appearance-visual-style">
      <h3 className="settings-section-title" id="appearance-visual-style">{t('Visual style')}</h3>
      <div className="settings-card appearance-colors-card">
        <div className="settings-row">
          <span className="settings-name">{t('Accent')}</span>
          <span className="appearance-accent-picker"><ChipSelect label={t('Accent')} value={appearance.accent} options={accents} onChange={value => onAppearance({ ...appearance, accent: value as AccentId })}/></span>
        </div>
        <div className="settings-row"><span className="settings-name">{t('Background')}</span><ColorField key={`background-${resolved}-${activeResolvedId}`} label={t('Background')} value={colors.background} onChange={value => changeColor('background', value)}/></div>
        <div className="settings-row"><span className="settings-name">{t('Foreground')}</span><ColorField key={`foreground-${resolved}-${activeResolvedId}`} label={t('Foreground')} value={colors.foreground} onChange={value => changeColor('foreground', value)}/></div>
      </div>
      <p className="appearance-hint">{resolved === 'light' ? t('Editing light mode colors. Changes are saved automatically.') : t('Editing dark mode colors. Changes are saved automatically.')}</p>

      <div className="settings-card appearance-paper-card">
        <div className="settings-row settings-choice appearance-paper-row">
          <div className="settings-text"><span className="settings-name">{t('PDF appearance')}</span><p>{t('Auto matches the interface mode.')}</p></div>
          <PaperAppearanceOptions label={t('PDF appearance')} name="pdf-appearance" value={appearance.pdf} options={['theme', 'light']} onChange={pdf => onAppearance({ ...appearance, pdf })}/>
        </div>
        <div className="settings-row settings-choice appearance-paper-row">
          <div className="settings-text"><span className="settings-name">{t('Review appearance')}</span><p>{t('PDF uses the setting above.')}</p></div>
          <PaperAppearanceOptions label={t('Review appearance')} name="review-appearance" value={appearance.review} options={['pdf', 'theme', 'light']} onChange={review => onAppearance({ ...appearance, review })}/>
        </div>
      </div>

      <div className="settings-card">
        <div className="settings-row settings-choice">
          <div className="settings-text"><span className="settings-name">{t('Interface size')}</span><p>{nativeZoom ? t('Scales text and controls everywhere, including the editor, PDF and dialogs.') : t('Use your browser’s zoom to scale text and controls.')}</p></div>
          {nativeZoom && <ChipSelect label={t('Interface size')} value={String(appearance.size)} options={INTERFACE_SIZES.map(size => ({ value: String(size), label: new Intl.NumberFormat(locale(), { style: 'percent' }).format(size) }))} onChange={value => onAppearance({ ...appearance, size: Number(value) })}/>}
        </div>
        <div className="settings-row settings-choice">
          <div className="settings-text"><span className="settings-name">{t('Editor font size')}</span><p>{t('Sizes the source editor only. The PDF and the rest of the interface keep their size.')}</p></div>
          <ChipSelect label={t('Editor font size')} value={String(editorFont)} options={EDITOR_FONT_SIZES.map(size => ({ value: String(size), label: size === DEFAULT_EDITOR_FONT_SIZE ? t('{size} px (default)', { size }) : t('{size} px', { size }) }))} onChange={value => setEditorFontSize(Number(value))}/>
        </div>
      </div>
    </section>
    <button type="button" className="appearance-reset" onClick={() => { onAppearance(DEFAULT_APPEARANCE); onTheme('system'); setEditorFontSize(DEFAULT_EDITOR_FONT_SIZE); }}><Icon name="restore" size={15}/>{t('Reset appearance')}</button>

    {editorState && <CreateThemeDialog
      mode={editorState.mode}
      editingTheme={editorState.mode === 'edit' ? editorState.theme : undefined}
      seedTheme={editorState.mode === 'create' ? editorState.seed : undefined}
      initialMode={resolved}
      resolved={resolved}
      appearance={appearance}
      existingThemes={customThemes}
      onSave={saved => applyInstalledThemes([saved])}
      onClose={() => setEditorState(null)}
    />}

    {addOpen && <AddThemeDialog
      api={themesApi}
      existingThemes={customThemes}
      onInstalled={themes => applyInstalledThemes(themes)}
      onClose={() => setAddOpen(false)}
    />}
  </div>;
}
