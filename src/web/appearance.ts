import type { CustomTheme, ImportedThemeMode } from '../theme-import.ts';

export type ColorMode = 'light' | 'dark';
export type PresetId = 'papilot' | 'paper' | 'slate' | 'rose' | 'grove' | 'ocean' | 'ember' | 'iris';
export type AccentId = 'default' | 'blue' | 'graphite' | 'stone';
type Colors = { background?: string; foreground?: string };
export type Appearance = { preset: string; presets?: Partial<Record<ColorMode, string>>; accent: AccentId; colors: Record<ColorMode, Colors>; pdf: 'theme' | 'light'; review: 'pdf' | 'theme' | 'light'; size: number };
export const APPEARANCE_KEY = 'papilot:appearance';
export const DEFAULT_APPEARANCE: Appearance = { preset: 'papilot', accent: 'default', colors: { light: {}, dark: {} }, pdf: 'theme', review: 'pdf', size: 1 };
// Interface size is a whole-window zoom factor, so text, controls, the editor
// and rendered pages grow together instead of text outgrowing fixed layouts.
export const INTERFACE_SIZES = [1, 1.1, 1.25, 1.5, 1.75, 2] as const;
export function stepInterfaceSize(size: number, direction: 'in' | 'out' | 'reset') {
  if (direction === 'reset') return 1;
  const index = INTERFACE_SIZES.findIndex(value => value >= size);
  const current = index < 0 ? INTERFACE_SIZES.length - 1 : index;
  return INTERFACE_SIZES[Math.max(0, Math.min(INTERFACE_SIZES.length - 1, current + (direction === 'in' ? 1 : -1)))];
}

export type ThemePreviewColors = {
  canvas: string;
  accent: string;
  action: string;
};

export type ThemeModeSpec = {
  background: string;
  foreground: string;
  accent: string;
  primary: string;
  sidebar?: string;
  sidebarHover?: string;
  sidebarActive?: string;
  canvas?: string;
  raised?: string;
  fieldBg?: string;
  bgSubtle?: string;
  bgMuted?: string;
  bgHover?: string;
  bgActive?: string;
  thumb?: string;
  line?: string;
  lineStrong?: string;
  lineHover?: string;
  text2?: string;
  text3?: string;
  primaryHover?: string;
  preview: ThemePreviewColors;
};

// Built-in themes ported from T3 Code's source palette system (packages/shared/src/themePalettes.ts
// & apps/web/src/index.css): crisp zinc-25 light + true-black (#000) dark with flat matte royal
// cobalt primary (#1b4ed8 light / #346bf1 dark, zero plastic bevel/gloss), plus OKLCH-derived
// light/dark surface hierarchies for Rose, Grove, Ocean, Ember, and Iris alongside Paper & Slate.
export const PRESETS = {
  papilot: {
    light: {
      background: '#fcfcfc',
      foreground: '#18181b',
      accent: '#1b4ed8',
      primary: '#1b4ed8',
      primaryHover: '#1742b8',
      sidebar: '#fafafa',
      sidebarHover: 'rgb(24 24 27/.04)',
      sidebarActive: '#ffffff',
      canvas: '#fcfcfc',
      raised: '#ffffff',
      fieldBg: '#f4f4f5',
      bgSubtle: '#fafafa',
      bgMuted: '#f4f4f5',
      bgHover: '#ececef',
      bgActive: '#e4e4e7',
      thumb: '#ffffff',
      line: '#e4e4e7',
      lineStrong: '#d4d4d8',
      lineHover: '#a1a1aa',
      text2: '#52525b',
      text3: '#71717b',
      preview: { canvas: '#fcfcfc', accent: '#f4f4f5', action: '#4f46e5' },
    },
    dark: {
      background: '#000000',
      foreground: '#f5f5f5',
      accent: '#346bf1',
      primary: '#346bf1',
      primaryHover: '#3061d9',
      sidebar: '#000000',
      sidebarHover: 'rgb(255 255 255/.06)',
      sidebarActive: 'rgb(255 255 255/.06)',
      canvas: '#0a0a0a',
      raised: '#111111',
      fieldBg: '#111111',
      bgSubtle: '#0a0a0a',
      bgMuted: 'rgb(255 255 255/.04)',
      bgHover: 'rgb(255 255 255/.06)',
      bgActive: 'rgb(255 255 255/.1)',
      thumb: '#1d1d1f',
      line: 'rgb(255 255 255/.08)',
      lineStrong: 'rgb(255 255 255/.12)',
      lineHover: 'rgb(255 255 255/.2)',
      text2: '#a3a3a3',
      text3: '#8f8f8f',
      preview: { canvas: '#0a0a0a', accent: '#1c1c1f', action: '#8b9cff' },
    },
  },
  paper: {
    light: {
      background: '#faf9f6',
      foreground: '#292524',
      accent: '#74695c',
      primary: '#74695c',
      sidebar: '#f3f1eb',
      sidebarHover: '#ebe8df',
      sidebarActive: '#faf9f6',
      canvas: '#f4f2ec',
      raised: '#ffffff',
      preview: { canvas: '#faf9f6', accent: '#e7e1d6', action: '#74695c' },
    },
    dark: {
      background: '#161513',
      foreground: '#edeae4',
      accent: '#b8aea1',
      primary: '#74695c',
      sidebar: '#12110f',
      sidebarHover: 'rgb(237 234 228/.06)',
      sidebarActive: '#21201d',
      canvas: '#0f0e0d',
      raised: '#1e1d1a',
      preview: { canvas: '#161513', accent: '#36322d', action: '#b8aea1' },
    },
  },
  slate: {
    light: {
      background: '#f6f7f9',
      foreground: '#1e293b',
      accent: '#526477',
      primary: '#526477',
      sidebar: '#eef1f5',
      sidebarHover: '#e5e9f0',
      sidebarActive: '#ffffff',
      canvas: '#eff2f6',
      raised: '#ffffff',
      preview: { canvas: '#f6f7f9', accent: '#d8e0ea', action: '#526477' },
    },
    dark: {
      background: '#111419',
      foreground: '#e2e8f0',
      accent: '#7ca1cc',
      primary: '#476385',
      sidebar: '#0c0f14',
      sidebarHover: 'rgb(226 232 240/.06)',
      sidebarActive: '#1a202a',
      canvas: '#0b0e12',
      raised: '#171c24',
      preview: { canvas: '#111419', accent: '#293545', action: '#7ca1cc' },
    },
  },
  rose: {
    light: {
      background: '#faf3fb',
      foreground: '#501854',
      accent: '#db2777',
      primary: '#db2777',
      primaryHover: '#c41f69',
      sidebar: '#f2e1f4',
      sidebarHover: '#f8eef9',
      sidebarActive: '#fdfafd',
      canvas: '#fdf7fd',
      raised: '#fdfafd',
      fieldBg: '#f3e6f5',
      bgSubtle: '#f7ecf8',
      bgMuted: '#f3e6f5',
      bgHover: '#ebd6ee',
      bgActive: '#e2c4e7',
      thumb: '#ffffff',
      line: '#eee1ed',
      lineStrong: '#e7c1dc',
      lineHover: '#d59fc7',
      text2: '#7a2c6b',
      text3: '#ac1668',
      preview: { canvas: '#fdf7fd', accent: '#db2777', action: '#db2777' },
    },
    dark: {
      background: '#1f1a24',
      foreground: '#f9f8fb',
      accent: '#db2777',
      primary: '#a3004c',
      primaryHover: '#ba085a',
      sidebar: '#171018',
      sidebarHover: '#261922',
      sidebarActive: '#2e2130',
      canvas: '#1b1520',
      raised: '#29232d',
      fieldBg: '#2c2631',
      bgSubtle: '#241e29',
      bgMuted: '#2c2631',
      bgHover: '#362c3d',
      bgActive: '#463753',
      thumb: '#3d3048',
      line: '#2e2736',
      lineStrong: '#3f3045',
      lineHover: '#574160',
      text2: '#e7d0dd',
      text3: '#b999ad',
      preview: { canvas: '#1f1a24', accent: '#a3004c', action: '#a3004c' },
    },
  },
  grove: {
    light: {
      background: '#f3f7f4',
      foreground: '#241523',
      accent: '#1b7d50',
      primary: '#8f6410',
      primaryHover: '#7a550c',
      sidebar: '#e2ede7',
      sidebarHover: '#d5e6dd',
      sidebarActive: '#f3f7f4',
      canvas: '#eef4f0',
      raised: '#f8fbf9',
      fieldBg: '#e2ede7',
      bgSubtle: '#ecf3ee',
      bgMuted: '#e2ede7',
      bgHover: '#d5e6dd',
      bgActive: '#c6ddd1',
      thumb: '#ffffff',
      line: '#cbd5d1',
      lineStrong: '#becbc5',
      lineHover: '#9fb4aa',
      text2: '#4d474e',
      text3: '#746c73',
      preview: { canvas: '#f3f7f4', accent: '#1b7d50', action: '#8f6410' },
    },
    dark: {
      background: '#1b2821',
      foreground: '#fffaff',
      accent: '#69d69a',
      primary: '#e3b34e',
      primaryHover: '#ebc26c',
      sidebar: '#21362b',
      sidebarHover: '#2a4938',
      sidebarActive: '#325c46',
      canvas: '#16211b',
      raised: '#25372d',
      fieldBg: '#263b30',
      bgSubtle: '#1f2e26',
      bgMuted: '#283d32',
      bgHover: '#314c3e',
      bgActive: '#3c5e4c',
      thumb: '#365444',
      line: '#365042',
      lineStrong: '#466856',
      lineHover: '#5b856e',
      text2: '#b7c7be',
      text3: '#919595',
      preview: { canvas: '#1b2821', accent: '#69d69a', action: '#e3b34e' },
    },
  },
  ocean: {
    light: {
      background: '#f5f7f8',
      foreground: '#241523',
      accent: '#2672af',
      primary: '#0a6f75',
      primaryHover: '#085d62',
      sidebar: '#e4ecf2',
      sidebarHover: '#d8e4ee',
      sidebarActive: '#f5f7f8',
      canvas: '#eef3f7',
      raised: '#fafcfd',
      fieldBg: '#e4ecf2',
      bgSubtle: '#edf2f6',
      bgMuted: '#e4ecf2',
      bgHover: '#d8e4ee',
      bgActive: '#c7d9e8',
      thumb: '#ffffff',
      line: '#cdd4dc',
      lineStrong: '#c0c9d4',
      lineHover: '#9fb0c2',
      text2: '#4d4850',
      text3: '#746c75',
      preview: { canvas: '#f5f7f8', accent: '#2672af', action: '#0a6f75' },
    },
    dark: {
      background: '#17212b',
      foreground: '#fffaff',
      accent: '#70b9ee',
      primary: '#5bd0d6',
      primaryHover: '#76dbe0',
      sidebar: '#1e2d3b',
      sidebarHover: '#283e50',
      sidebarActive: '#324f66',
      canvas: '#121b23',
      raised: '#212f3d',
      fieldBg: '#223342',
      bgSubtle: '#1b2733',
      bgMuted: '#243545',
      bgHover: '#2d4357',
      bgActive: '#38546d',
      thumb: '#324e66',
      line: '#334657',
      lineStrong: '#445d72',
      lineHover: '#5a7891',
      text2: '#b5c5d4',
      text3: '#8d8f97',
      preview: { canvas: '#17212b', accent: '#70b9ee', action: '#5bd0d6' },
    },
  },
  ember: {
    light: {
      background: '#f9f7f5',
      foreground: '#241523',
      accent: '#ae552a',
      primary: '#b23535',
      primaryHover: '#992c2c',
      sidebar: '#f3eae5',
      sidebarHover: '#ead8cf',
      sidebarActive: '#f9f7f5',
      canvas: '#f4efeb',
      raised: '#fdfbfa',
      fieldBg: '#f3eae5',
      bgSubtle: '#f5efec',
      bgMuted: '#f0e6e0',
      bgHover: '#e8d7ce',
      bgActive: '#dfc5b8',
      thumb: '#ffffff',
      line: '#ddd2ce',
      lineStrong: '#d4c6c1',
      lineHover: '#b8a39b',
      text2: '#52474b',
      text3: '#766c74',
      preview: { canvas: '#f9f7f5', accent: '#ae552a', action: '#b23535' },
    },
    dark: {
      background: '#291e1a',
      foreground: '#fffaff',
      accent: '#f09a64',
      primary: '#f78a7a',
      primaryHover: '#faa093',
      sidebar: '#39281f',
      sidebarHover: '#4f3528',
      sidebarActive: '#654330',
      canvas: '#211815',
      raised: '#352722',
      fieldBg: '#3b2b23',
      bgSubtle: '#2f221d',
      bgMuted: '#3b2c25',
      bgHover: '#4b372e',
      bgActive: '#5d4337',
      thumb: '#553c30',
      line: '#523d33',
      lineStrong: '#694e41',
      lineHover: '#856353',
      text2: '#d0beb8',
      text3: '#968e8f',
      preview: { canvas: '#291e1a', accent: '#f09a64', action: '#f78a7a' },
    },
  },
  iris: {
    light: {
      background: '#f8f7f9',
      foreground: '#241523',
      accent: '#7253b9',
      primary: '#a82c87',
      primaryHover: '#8f2372',
      sidebar: '#edeaf4',
      sidebarHover: '#ded8ed',
      sidebarActive: '#f8f7f9',
      canvas: '#f2f0f6',
      raised: '#fcfbfe',
      fieldBg: '#edeaf4',
      bgSubtle: '#f3f1f7',
      bgMuted: '#ebe7f3',
      bgHover: '#dfd9ec',
      bgActive: '#cfc6e6',
      thumb: '#ffffff',
      line: '#d6d1de',
      lineStrong: '#ccc5d6',
      lineHover: '#aea4bf',
      text2: '#514757',
      text3: '#766c76',
      preview: { canvas: '#f8f7f9', accent: '#7253b9', action: '#a82c87' },
    },
    dark: {
      background: '#1d1929',
      foreground: '#fffaff',
      accent: '#9d7df2',
      primary: '#f099d8',
      primaryHover: '#f5b0e2',
      sidebar: '#272139',
      sidebarHover: '#352c4f',
      sidebarActive: '#433766',
      canvas: '#171422',
      raised: '#282338',
      fieldBg: '#2c2540',
      bgSubtle: '#221d30',
      bgMuted: '#2b243d',
      bgHover: '#362d4e',
      bgActive: '#433765',
      thumb: '#3d335c',
      line: '#3e3654',
      lineStrong: '#51466d',
      lineHover: '#6a5c8d',
      text2: '#c5bdd6',
      text3: '#8e8a95',
      preview: { canvas: '#1d1929', accent: '#9d7df2', action: '#f099d8' },
    },
  },
} satisfies Record<PresetId, Record<ColorMode, ThemeModeSpec>>;

export const PRESET_IDS = Object.keys(PRESETS) as PresetId[];
export const ACCENTS = { blue: '#526477', graphite: '#55565a', stone: '#74695c' };

export function hexColor(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const hex = value.trim().replace(/^#/, '');
  if (/^[\da-f]{6}$/i.test(hex)) return '#' + hex.toLowerCase();
  if (/^[\da-f]{3}$/i.test(hex)) return '#' + [...hex].map(char => char + char).join('').toLowerCase();
}

// Stored preferences are untrusted: old or malformed values fall back field by field.
export function parseAppearance(value: string | null, customThemes: readonly CustomTheme[] = []): Appearance {
  try {
    const saved = JSON.parse(value || '{}');
    const customIds = new Set(customThemes.map(theme => theme.id));
    const isKnownPreset = (id: unknown): id is string => typeof id === 'string' && (Object.hasOwn(PRESETS, id) || customIds.has(id));
    const colors = (mode: ColorMode): Colors => ({ background: hexColor(saved?.colors?.[mode]?.background), foreground: hexColor(saved?.colors?.[mode]?.foreground) });
    const lightPreset = isKnownPreset(saved?.presets?.light) ? saved.presets.light : undefined;
    const darkPreset = isKnownPreset(saved?.presets?.dark) ? saved.presets.dark : undefined;
    const presets = lightPreset || darkPreset
      ? { ...(lightPreset ? { light: lightPreset } : {}), ...(darkPreset ? { dark: darkPreset } : {}) }
      : undefined;
    return {
      preset: isKnownPreset(saved?.preset) ? saved.preset : 'papilot',
      ...(presets ? { presets } : {}),
      accent: typeof saved?.accent === 'string' && (saved.accent === 'default' || Object.hasOwn(ACCENTS, saved.accent)) ? saved.accent as AccentId : 'default',
      colors: { light: colors('light'), dark: colors('dark') },
      pdf: saved?.pdf === 'light' ? 'light' : 'theme',
      review: saved?.review === 'theme' || saved?.review === 'light' ? saved.review : 'pdf',
      size: INTERFACE_SIZES.find(size => size === saved?.size) ?? 1,
    };
  } catch { return DEFAULT_APPEARANCE; }
}

function rgbChannels(hex: string) {
  return [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16));
}

function relativeLuminance(hex: string) {
  const [r, g, b] = rgbChannels(hex).map(channel => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// At relative luminance 0.179, black and white foregrounds achieve equal WCAG contrast (~4.58:1).
export function contrastText(hex: string) {
  return relativeLuminance(hex) > 0.179 ? '#18181b' : '#ffffff';
}

function rgba(hex: string, alpha: number) {
  const [r, g, b] = rgbChannels(hex);
  return `rgb(${r} ${g} ${b}/${alpha})`;
}

export function mix(base: string, color: string, amount: number) {
  const channels = [1, 3, 5].map(index => Math.round(parseInt(base.slice(index, index + 2), 16) * (1 - amount) + parseInt(color.slice(index, index + 2), 16) * amount));
  return '#' + channels.map(channel => channel.toString(16).padStart(2, '0')).join('');
}

function importedToSpec(palette: ImportedThemeMode): ThemeModeSpec {
  return {
    background: palette.bg,
    foreground: palette.text,
    accent: palette.accent,
    primary: palette.primary,
    sidebar: palette.sidebar,
    canvas: palette.canvas,
    raised: palette.raised,
    line: palette.line,
    preview: palette.preview,
  };
}

export function activePresetForMode(appearance: Appearance, mode: ColorMode, customThemes: readonly CustomTheme[] = []): string {
  const candidates = [appearance.presets?.[mode], appearance.preset];
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (Object.hasOwn(PRESETS, candidate)) return candidate;
    const custom = customThemes.find(theme => theme.id === candidate);
    if (custom?.[mode]) return candidate;
  }
  return 'papilot';
}

export function resolveThemeSpec(presetId: string, mode: ColorMode, customThemes: readonly CustomTheme[] = []): ThemeModeSpec {
  if (Object.hasOwn(PRESETS, presetId)) return PRESETS[presetId as PresetId][mode];
  const custom = customThemes.find(theme => theme.id === presetId);
  if (custom?.[mode]) return importedToSpec(custom[mode]);
  return PRESETS.papilot[mode];
}

export function appearanceColors(appearance: Appearance, mode: ColorMode, customThemes: readonly CustomTheme[] = []) {
  const presetId = activePresetForMode(appearance, mode, customThemes);
  const preset = resolveThemeSpec(presetId, mode, customThemes);
  const explicitAccent = appearance.accent === 'default' ? undefined : ACCENTS[appearance.accent];
  return {
    background: appearance.colors[mode].background || preset.background,
    foreground: appearance.colors[mode].foreground || preset.foreground,
    accent: explicitAccent || preset.accent,
    primary: explicitAccent || preset.primary,
  };
}

export function appearanceVariables(appearance: Appearance, mode: ColorMode, customThemes: readonly CustomTheme[] = []): Record<string, string> {
  const presetId = activePresetForMode(appearance, mode, customThemes);
  const spec: ThemeModeSpec = resolveThemeSpec(presetId, mode, customThemes);
  const { background: bg, foreground: fg, accent, primary } = appearanceColors(appearance, mode, customThemes);
  const dark = mode === 'dark';
  const darkPaper = dark && appearance.pdf === 'theme';
  const darkReview = appearance.review === 'pdf' ? darkPaper : dark && appearance.review === 'theme';
  const manualSurface = Boolean(appearance.colors[mode].background) || Boolean(appearance.colors[mode].foreground);
  const explicitAccent = appearance.accent !== 'default';

  const derivedSurfaces = {
    '--sidebar': dark ? mix(bg, '#000000', .22) : mix(bg, fg, .025),
    '--sidebar-hover': dark ? rgba(fg, .06) : rgba(fg, .048),
    '--sidebar-active': dark ? mix(bg, fg, .08) : bg,
    '--sidebar-active-shadow': 'none',
    '--field-bg': dark ? mix(bg, fg, .05) : mix(bg, fg, .04),
    '--raised': dark ? mix(bg, fg, .055) : bg,
    '--thumb': dark ? mix(bg, fg, .12) : '#ffffff',
    '--bg-subtle': mix(bg, fg, .025),
    '--bg-muted': mix(bg, fg, .055),
    '--bg-hover': mix(bg, fg, .09),
    '--bg-active': mix(bg, fg, .14),
    '--canvas': dark ? mix(bg, '#000000', .26) : mix(bg, fg, .035),
    '--line': dark ? rgba(fg, .1) : rgba(fg, .1),
    '--line-strong': dark ? rgba(fg, .16) : rgba(fg, .18),
    '--line-hover': dark ? rgba(fg, .26) : rgba(fg, .3),
    '--text-2': mix(bg, fg, .72),
    '--text-3': mix(bg, fg, .54),
  };

  const surfaces = manualSurface ? derivedSurfaces : {
    '--sidebar': spec.sidebar ?? derivedSurfaces['--sidebar'],
    '--sidebar-hover': spec.sidebarHover ?? derivedSurfaces['--sidebar-hover'],
    '--sidebar-active': spec.sidebarActive ?? derivedSurfaces['--sidebar-active'],
    '--sidebar-active-shadow': derivedSurfaces['--sidebar-active-shadow'],
    '--field-bg': spec.fieldBg ?? derivedSurfaces['--field-bg'],
    '--raised': spec.raised ?? derivedSurfaces['--raised'],
    '--thumb': spec.thumb ?? derivedSurfaces['--thumb'],
    '--bg-subtle': spec.bgSubtle ?? derivedSurfaces['--bg-subtle'],
    '--bg-muted': spec.bgMuted ?? derivedSurfaces['--bg-muted'],
    '--bg-hover': spec.bgHover ?? derivedSurfaces['--bg-hover'],
    '--bg-active': spec.bgActive ?? derivedSurfaces['--bg-active'],
    '--canvas': spec.canvas ?? derivedSurfaces['--canvas'],
    '--line': spec.line ?? derivedSurfaces['--line'],
    '--line-strong': spec.lineStrong ?? derivedSurfaces['--line-strong'],
    '--line-hover': spec.lineHover ?? derivedSurfaces['--line-hover'],
    '--text-2': spec.text2 ?? derivedSurfaces['--text-2'],
    '--text-3': spec.text3 ?? derivedSurfaces['--text-3'],
  };

  const activeAccent = explicitAccent ? (dark ? mix(accent, '#ffffff', .42) : accent) : accent;
  const activeAccentHover = !explicitAccent && presetId === 'papilot'
    ? (dark ? '#51a2ff' : '#1742b8')
    : mix(activeAccent, dark ? '#ffffff' : '#000000', .16);
  const primaryFg = contrastText(primary);
  const primaryHover = !explicitAccent && spec.primaryHover
    ? spec.primaryHover
    : mix(primary, primaryFg === '#18181b' ? '#ffffff' : '#000000', .14);
  const switchOn = explicitAccent ? primary : activeAccent;
  const switchKnob = contrastText(switchOn);
  const menuSelection = dark ? 'rgb(255 255 255/.07)' : 'rgb(24 24 27/.06)';
  const menuSelectionFg = fg;
  const pdfPageDark = presetId === 'papilot' && !manualSurface ? '#141414' : mix(bg, '#ffffff', .06);

  return {
    '--bg': bg, '--text': fg,
    ...surfaces,
    '--accent': activeAccent,
    '--accent-hover': activeAccentHover,
    '--accent-soft': rgba(activeAccent, dark ? .16 : .1),
    '--accent-line': rgba(activeAccent, dark ? .36 : .3),
    '--accent-fg': contrastText(activeAccent),
    '--primary': primary,
    '--primary-hover': primaryHover,
    '--primary-fg': primaryFg,
    '--switch-on': switchOn,
    '--switch-knob': switchKnob,
    '--menu-selection': menuSelection,
    '--menu-selection-fg': menuSelectionFg,
    '--ring': `0 0 0 1px ${activeAccent}`,
    '--pdf-filter': darkPaper ? 'invert(.92) hue-rotate(180deg)' : 'none',
    '--pdf-page': darkPaper ? pdfPageDark : '#ffffff',
    '--pdf-mark-blend': darkPaper ? 'screen' : 'multiply',
    '--review-theme': darkReview ? 'dark' : 'light',
    '--review-filter': darkReview ? 'invert(.92) hue-rotate(180deg)' : 'none',
    '--review-page': darkReview ? pdfPageDark : '#ffffff',
    '--review-before': darkReview ? '#301214' : '#fcebec',
    '--review-after': darkReview ? '#173322' : '#e6f6ec',
  };
}

const properties = Object.keys(appearanceVariables(DEFAULT_APPEARANCE, 'light'));
export function syncAppearance(source: HTMLElement, target: HTMLElement) {
  target.dataset.theme = source.dataset.theme;
  target.dataset.reviewTheme = source.style.getPropertyValue('--review-theme') || source.dataset.theme || 'light';
  for (const property of properties) {
    const value = source.style.getPropertyValue(property);
    if (value) target.style.setProperty(property, value); else target.style.removeProperty(property);
  }
}
