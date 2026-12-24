export type ThemeMode = 'light' | 'dark';

export interface ImportedThemeMode {
  bg: string;
  sidebar: string;
  canvas: string;
  raised: string;
  text: string;
  accent: string;
  primary: string;
  line?: string;
  preview: { canvas: string; accent: string; action: string };
}

export interface CustomTheme {
  id: string;
  name: string;
  light?: ImportedThemeMode;
  dark?: ImportedThemeMode;
  collection?: { id: string; label: string; publisher?: string; version?: string };
  source?: 'custom' | 'imported' | 'open-vsx';
}

export interface PapilotThemeFile {
  version: 1;
  id?: string;
  name: string;
  light?: ImportedThemeMode;
  dark?: ImportedThemeMode;
}

export const THEME_FILE_VERSION = 1 as const;
export const MAX_JSONC_BYTES = 512 * 1024;
export const MAX_THEME_NAME_LENGTH = 48;

export const RESERVED_THEME_IDS: ReadonlySet<string> = new Set([
  'papilot',
  'paper',
  'slate',
  'rose',
  'grove',
  'ocean',
  'ember',
  'iris',
  'system',
  'light',
  'dark',
]);

const THEME_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,47})$/;
const ACCENT_KEYS = [
  'focusBorder',
  'button.background',
  'textLink.foreground',
  'activityBarBadge.background',
  'progressBar.background',
  'badge.background',
] as const;

interface RgbaColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function truncateThemeName(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= MAX_THEME_NAME_LENGTH) return trimmed;
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    let end = 0;
    for (const { index, segment } of segmenter.segment(trimmed)) {
      if (index + segment.length > MAX_THEME_NAME_LENGTH) return trimmed.slice(0, end).trimEnd();
      end = index + segment.length;
    }
    return trimmed;
  }
  return trimmed.slice(0, MAX_THEME_NAME_LENGTH).trimEnd();
}

function humanizeThemeName(raw: string): string {
  const trimmed = raw.trim();
  if (/\s/.test(trimmed) || !/[-_.]/.test(trimmed)) return trimmed;
  return trimmed
    .split(/[-_.]+/)
    .filter(Boolean)
    .map(word => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

export function isValidThemeId(value: unknown): value is string {
  return typeof value === 'string' && THEME_ID_PATTERN.test(value);
}

export function themeIdFromName(name: string, existingIds?: Iterable<string>): string {
  const taken = new Set<string>(RESERVED_THEME_IDS);
  if (existingIds) {
    for (const id of existingIds) taken.add(id);
  }

  const trimmed = name.trim();
  let base = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');

  if (!base) {
    base = `theme-${fnv1a32(trimmed || 'theme').toString(36)}`;
  }

  if (!taken.has(base)) return base;

  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const tag = `-${suffix}`;
    const stem = base.slice(0, 48 - tag.length).replace(/-+$/g, '') || 'theme';
    const candidate = `${stem}${tag}`;
    if (!taken.has(candidate)) return candidate;
  }

  return `theme-${fnv1a32(`${trimmed}:${taken.size}`).toString(36)}`;
}

export function stripJsonc(input: string): string {
  if (typeof input !== 'string') {
    throw new Error('Theme JSON input must be a string.');
  }
  const byteLength = new TextEncoder().encode(input).byteLength;
  if (byteLength > MAX_JSONC_BYTES) {
    throw new Error(`Theme JSON exceeds the ${MAX_JSONC_BYTES} byte limit.`);
  }

  const source = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;

  // Pass 1: strip // line comments and /* */ block comments while preserving strings.
  let withoutComments = '';
  let inString = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    if (inString) {
      withoutComments += ch;
      if (ch === '\\' && i + 1 < source.length) {
        i += 1;
        withoutComments += source[i]!;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      withoutComments += ch;
      continue;
    }

    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n' && source[i] !== '\r') {
        i += 1;
      }
      if (i < source.length) {
        withoutComments += source[i]!;
      }
      continue;
    }

    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      let closed = false;
      while (i + 1 < source.length) {
        if (source[i] === '*' && source[i + 1] === '/') {
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        throw new SyntaxError('Unterminated block comment in JSONC.');
      }
      withoutComments += ' ';
      continue;
    }

    withoutComments += ch;
  }

  // Pass 2: strip trailing commas before } or ] while preserving strings.
  let output = '';
  inString = false;
  let prevNonWs = '';
  for (let i = 0; i < withoutComments.length; i += 1) {
    const ch = withoutComments[i]!;
    if (inString) {
      output += ch;
      if (ch === '\\' && i + 1 < withoutComments.length) {
        i += 1;
        output += withoutComments[i]!;
      } else if (ch === '"') {
        inString = false;
        prevNonWs = '"';
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      output += ch;
      continue;
    }

    if (ch === ',') {
      let lookahead = i + 1;
      while (lookahead < withoutComments.length && /\s/.test(withoutComments[lookahead]!)) {
        lookahead += 1;
      }
      const next = withoutComments[lookahead];
      if (
        (next === '}' || next === ']') &&
        prevNonWs !== '' &&
        prevNonWs !== '{' &&
        prevNonWs !== '[' &&
        prevNonWs !== ',' &&
        prevNonWs !== ':'
      ) {
        continue;
      }
    }

    output += ch;
    if (!/\s/.test(ch)) {
      prevNonWs = ch;
    }
  }

  return output;
}

export function parseJsonc(input: string): unknown {
  const cleaned = stripJsonc(input);
  try {
    return JSON.parse(cleaned, (key, value) =>
      key === '__proto__' || key === 'constructor' || key === 'prototype' ? undefined : value,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Invalid JSON';
    throw new SyntaxError(`Invalid theme JSON: ${message}`);
  }
}

const STRICT_NONNEG_NUMBER_RE = /^(?:\d+(?:\.\d+)?|\.\d+)%?$/;
const STRICT_SIGNED_NUMBER_RE = /^[-+]?(?:\d+(?:\.\d+)?|\.\d+)%?$/;

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

function rgbToHex(r: number, g: number, b: number): string {
  const hex = (channel: number) => clampByte(channel).toString(16).padStart(2, '0');
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

function parseRgbChannel(raw: string): number | null {
  const trimmed = raw.trim();
  if (!STRICT_NONNEG_NUMBER_RE.test(trimmed)) return null;
  if (trimmed.endsWith('%')) {
    const num = Number(trimmed.slice(0, -1));
    if (!Number.isFinite(num) || num < 0 || num > 100) return null;
    return (num / 100) * 255;
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0 || num > 255) return null;
  return num;
}

function parseAlphaChannel(raw: string): number | null {
  const trimmed = raw.trim();
  if (!STRICT_NONNEG_NUMBER_RE.test(trimmed)) return null;
  if (trimmed.endsWith('%')) {
    const num = Number(trimmed.slice(0, -1));
    if (!Number.isFinite(num) || num < 0 || num > 100) return null;
    return num / 100;
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0 || num > 1) return null;
  return num;
}

function decodeGamma(value: number): number {
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function encodeGamma(value: number): number {
  const clamped = Math.max(0, Math.min(1, value));
  return clamped <= 0.0031308 ? clamped * 12.92 : 1.055 * clamped ** (1 / 2.4) - 0.055;
}

function parseColorFunction(trimmed: string): RgbaColor | null {
  const match = /^color\(\s*(srgb|display-p3)\s+([^)]+)\)$/i.exec(trimmed);
  if (!match) return null;
  const space = match[1]!.toLowerCase();
  const body = match[2]!;
  const slashParts = body.split('/');
  if (slashParts.length > 2) return null;
  const channelParts = slashParts[0]!.trim().split(/\s+/);
  if (channelParts.length !== 3) return null;
  if (channelParts.some(part => !STRICT_SIGNED_NUMBER_RE.test(part))) return null;
  const channels = channelParts.map(part =>
    part.endsWith('%') ? Number(part.slice(0, -1)) / 100 : Number(part),
  );
  if (channels.some(value => !Number.isFinite(value))) return null;
  const alpha = slashParts[1] !== undefined ? parseAlphaChannel(slashParts[1]) : 1;
  if (alpha === null) return null;

  const [red, green, blue] = channels as [number, number, number];
  if (space === 'srgb') {
    return {
      r: clampByte(red * 255),
      g: clampByte(green * 255),
      b: clampByte(blue * 255),
      a: alpha,
    };
  }
  const [lr, lg, lb] = [red, green, blue].map(decodeGamma) as [number, number, number];
  return {
    r: clampByte(encodeGamma(1.2249401762805 * lr - 0.2249401762805 * lg) * 255),
    g: clampByte(encodeGamma(-0.042056961239 * lr + 1.042056961239 * lg) * 255),
    b: clampByte(
      encodeGamma(-0.0196375547643 * lr - 0.0786360655012 * lg + 1.0982736202656 * lb) * 255,
    ),
    a: alpha,
  };
}

function parseRgbaColor(input: unknown): RgbaColor | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > 128) return null;

  if (trimmed.startsWith('#')) {
    const hex = trimmed.slice(1);
    if (/^[0-9a-f]{3}$/i.test(hex)) {
      return {
        r: Number.parseInt(hex[0]! + hex[0]!, 16),
        g: Number.parseInt(hex[1]! + hex[1]!, 16),
        b: Number.parseInt(hex[2]! + hex[2]!, 16),
        a: 1,
      };
    }
    if (/^[0-9a-f]{4}$/i.test(hex)) {
      return {
        r: Number.parseInt(hex[0]! + hex[0]!, 16),
        g: Number.parseInt(hex[1]! + hex[1]!, 16),
        b: Number.parseInt(hex[2]! + hex[2]!, 16),
        a: Number.parseInt(hex[3]! + hex[3]!, 16) / 255,
      };
    }
    if (/^[0-9a-f]{6}$/i.test(hex)) {
      return {
        r: Number.parseInt(hex.slice(0, 2), 16),
        g: Number.parseInt(hex.slice(2, 4), 16),
        b: Number.parseInt(hex.slice(4, 6), 16),
        a: 1,
      };
    }
    if (/^[0-9a-f]{8}$/i.test(hex)) {
      return {
        r: Number.parseInt(hex.slice(0, 2), 16),
        g: Number.parseInt(hex.slice(2, 4), 16),
        b: Number.parseInt(hex.slice(4, 6), 16),
        a: Number.parseInt(hex.slice(6, 8), 16) / 255,
      };
    }
    return null;
  }

  const rgbMatch = /^rgba?\(\s*([^)]+)\s*\)$/i.exec(trimmed);
  if (rgbMatch) {
    const body = rgbMatch[1]!.trim();
    if (body.includes(',')) {
      const parts = body.split(',');
      if (parts.length !== 3 && parts.length !== 4) return null;
      const r = parseRgbChannel(parts[0]!);
      const g = parseRgbChannel(parts[1]!);
      const b = parseRgbChannel(parts[2]!);
      const a = parts.length === 4 ? parseAlphaChannel(parts[3]!) : 1;
      if (r === null || g === null || b === null || a === null) return null;
      return { r, g, b, a };
    }
    const slashParts = body.split('/');
    if (slashParts.length > 2) return null;
    const rgbParts = slashParts[0]!.trim().split(/\s+/);
    if (rgbParts.length !== 3) return null;
    const r = parseRgbChannel(rgbParts[0]!);
    const g = parseRgbChannel(rgbParts[1]!);
    const b = parseRgbChannel(rgbParts[2]!);
    const a = slashParts.length === 2 ? parseAlphaChannel(slashParts[1]!) : 1;
    if (r === null || g === null || b === null || a === null) return null;
    return { r, g, b, a };
  }

  if (/^color\(/i.test(trimmed)) {
    return parseColorFunction(trimmed);
  }

  return null;
}

export function normalizeHexColor(input: unknown): string | null {
  const parsed = parseRgbaColor(input);
  if (!parsed) return null;
  return rgbToHex(parsed.r, parsed.g, parsed.b);
}

export function flattenColorOver(color: string, baseHex: string): string | null {
  const fg = parseRgbaColor(color);
  const bg = parseRgbaColor(baseHex);
  if (!fg || !bg) return null;
  if (fg.a >= 1) return rgbToHex(fg.r, fg.g, fg.b);
  return rgbToHex(
    fg.r * fg.a + bg.r * (1 - fg.a),
    fg.g * fg.a + bg.g * (1 - fg.a),
    fg.b * fg.a + bg.b * (1 - fg.a),
  );
}

function hexChannels(hex: string): [number, number, number] {
  return [
    Number.parseInt(hex.slice(1, 3), 16),
    Number.parseInt(hex.slice(3, 5), 16),
    Number.parseInt(hex.slice(5, 7), 16),
  ];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexChannels(hex).map(channel => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(firstHex: string, secondHex: string): number {
  const first = normalizeHexColor(firstHex);
  const second = normalizeHexColor(secondHex);
  if (!first || !second) return 1;
  const la = relativeLuminance(first);
  const lb = relativeLuminance(second);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function mixHex(baseHex: string, targetHex: string, amount: number): string {
  const clamped = Math.max(0, Math.min(1, amount));
  const [br, bg, bb] = hexChannels(baseHex);
  const [tr, tg, tb] = hexChannels(targetHex);
  return rgbToHex(
    br * (1 - clamped) + tr * clamped,
    bg * (1 - clamped) + tg * clamped,
    bb * (1 - clamped) + tb * clamped,
  );
}

function ensureContrastOn(colorHex: string, bgHex: string, minRatio: number): string {
  if (contrastRatio(colorHex, bgHex) >= minRatio) return colorHex;
  const whiteContrast = contrastRatio('#ffffff', bgHex);
  const blackContrast = contrastRatio('#000000', bgHex);
  const target = whiteContrast >= blackContrast ? '#ffffff' : '#000000';
  if (contrastRatio(target, bgHex) < minRatio) return target;

  let low = 0;
  let high = 1;
  let best = target;
  for (let i = 0; i < 20; i += 1) {
    const mid = (low + high) / 2;
    const candidate = mixHex(colorHex, target, mid);
    if (contrastRatio(candidate, bgHex) >= minRatio) {
      best = candidate;
      high = mid;
    } else {
      low = mid;
    }
  }
  return best;
}

export function deriveModeFromSeed(
  mode: ThemeMode,
  seed: { bg: string; text?: string; sidebar?: string; accent: string },
): ImportedThemeMode {
  const bg = normalizeHexColor(seed.bg);
  if (!bg) throw new Error('Invalid theme background color.');
  const rawAccent = flattenColorOver(seed.accent, bg);
  if (!rawAccent) throw new Error('Invalid theme accent color.');

  const dark = mode === 'dark';
  const defaultText = dark ? '#f5f5f5' : '#18181b';
  const rawText = seed.text ? flattenColorOver(seed.text, bg) : null;
  const text = ensureContrastOn(rawText ?? defaultText, bg, 4.5);
  const accent = ensureContrastOn(rawAccent, bg, 3.0);
  const primary = accent;

  const explicitSidebar = seed.sidebar ? flattenColorOver(seed.sidebar, bg) : null;
  const sidebar = explicitSidebar ?? (dark ? mixHex(bg, '#000000', 0.22) : mixHex(bg, text, 0.03));
  const canvas = dark ? mixHex(bg, '#000000', 0.26) : mixHex(bg, text, 0.035);
  const raised = dark ? mixHex(bg, text, 0.06) : mixHex(bg, '#ffffff', 0.65);
  const line = mixHex(bg, text, 0.12);

  return {
    bg,
    sidebar,
    canvas,
    raised,
    text,
    accent,
    primary,
    line,
    preview: {
      canvas: bg,
      accent,
      action: primary,
    },
  };
}

function inferVsCodeMode(rawType: unknown, uiTheme: string | undefined, bgHex: string): ThemeMode {
  const normalizedType = typeof rawType === 'string' ? rawType.trim().toLowerCase() : '';
  if (normalizedType === 'light' || normalizedType === 'hc-light' || normalizedType === 'vs') {
    return 'light';
  }
  if (normalizedType === 'dark' || normalizedType === 'hc-black' || normalizedType === 'vs-dark') {
    return 'dark';
  }

  const normalizedUi = typeof uiTheme === 'string' ? uiTheme.trim().toLowerCase() : '';
  if (normalizedUi === 'vs' || normalizedUi === 'hc-light' || normalizedUi === 'light') {
    return 'light';
  }
  if (normalizedUi === 'vs-dark' || normalizedUi === 'hc-black' || normalizedUi === 'dark') {
    return 'dark';
  }

  return relativeLuminance(bgHex) < 0.179 ? 'dark' : 'light';
}

export function parseVsCodeTheme(
  raw: unknown,
  fallbackName: string,
  uiTheme?: string,
): { name: string; mode: ThemeMode; palette: ImportedThemeMode } {
  if (!isRecord(raw)) {
    throw new Error('VS Code theme must be a JSON object.');
  }

  const colors = isRecord(raw.colors) ? raw.colors : {};
  const bg =
    normalizeHexColor(colors['editor.background']) ??
    normalizeHexColor(colors['editorPane.background']);
  if (!bg) {
    throw new Error('VS Code theme is missing "editor.background".');
  }

  const mode = inferVsCodeMode(raw.type, uiTheme, bg);
  const pickOverBg = (...keys: string[]): string | null => {
    for (const key of keys) {
      const value = colors[key];
      if (typeof value !== 'string') continue;
      const flattened = flattenColorOver(value, bg);
      if (flattened) return flattened;
    }
    return null;
  };

  let pickedAccent: string | null = null;
  for (const key of ACCENT_KEYS) {
    const candidate = pickOverBg(key);
    if (candidate && contrastRatio(candidate, bg) >= 1.15) {
      pickedAccent = candidate;
      break;
    }
  }

  const fallbackAccent = mode === 'dark' ? '#346bf1' : '#1b4ed8';
  const rawForeground = pickOverBg('editor.foreground', 'foreground');
  const rawSidebar = pickOverBg('sideBar.background', 'activityBar.background');
  const derived = deriveModeFromSeed(mode, {
    bg,
    ...(rawForeground ? { text: rawForeground } : {}),
    ...(rawSidebar ? { sidebar: rawSidebar } : {}),
    accent: pickedAccent ?? fallbackAccent,
  });

  const accent = derived.accent;
  const buttonBg = pickOverBg('button.background');
  const primary =
    buttonBg && contrastRatio(buttonBg, bg) >= 1.15 ? ensureContrastOn(buttonBg, bg, 3.0) : accent;
  const raised =
    pickOverBg('editorWidget.background', 'menu.background', 'dropdown.background') ?? derived.raised;
  const line =
    pickOverBg('panel.border', 'editorGroup.border', 'contrastBorder') ?? derived.line;

  const palette: ImportedThemeMode = {
    bg,
    sidebar: rawSidebar ?? derived.sidebar,
    canvas: derived.canvas,
    raised,
    text: derived.text,
    accent,
    primary,
    ...(line ? { line } : {}),
    preview: {
      canvas: bg,
      accent,
      action: primary,
    },
  };

  let name = '';
  for (const candidate of [raw.displayName, raw.name, fallbackName]) {
    if (typeof candidate !== 'string') continue;
    const formatted = truncateThemeName(humanizeThemeName(candidate));
    if (formatted) {
      name = formatted;
      break;
    }
  }
  if (!name) name = 'Imported Theme';

  return { name, mode, palette };
}

function parseModePalette(raw: unknown, label: string): ImportedThemeMode {
  if (!isRecord(raw)) {
    throw new Error(`Theme "${label}" palette must be an object.`);
  }
  const bg = normalizeHexColor(raw.bg);
  const sidebar = normalizeHexColor(raw.sidebar);
  const canvas = normalizeHexColor(raw.canvas);
  const raised = normalizeHexColor(raw.raised);
  const rawText = normalizeHexColor(raw.text);
  const accent = normalizeHexColor(raw.accent);
  const primary = normalizeHexColor(raw.primary);

  if (!bg || !sidebar || !canvas || !raised || !rawText || !accent || !primary) {
    throw new Error(`Theme "${label}" palette is missing valid hex colors.`);
  }

  let line: string | undefined;
  if (raw.line !== undefined) {
    const normalizedLine = normalizeHexColor(raw.line);
    if (!normalizedLine) {
      throw new Error(`Theme "${label}" palette has an invalid "line" color.`);
    }
    line = normalizedLine;
  }

  let preview = { canvas: bg, accent, action: primary };
  if (raw.preview !== undefined) {
    if (!isRecord(raw.preview)) {
      throw new Error(`Theme "${label}" preview must be an object.`);
    }
    const previewCanvas = normalizeHexColor(raw.preview.canvas);
    const previewAccent = normalizeHexColor(raw.preview.accent);
    const previewAction = normalizeHexColor(raw.preview.action);
    if (!previewCanvas || !previewAccent || !previewAction) {
      throw new Error(`Theme "${label}" preview has invalid hex colors.`);
    }
    preview = { canvas: previewCanvas, accent: previewAccent, action: previewAction };
  }

  const text = ensureContrastOn(rawText, bg, 4.5);

  return {
    bg,
    sidebar,
    canvas,
    raised,
    text,
    accent,
    primary,
    ...(line ? { line } : {}),
    preview,
  };
}

export function parsePapilotThemeFile(raw: unknown): CustomTheme {
  if (!isRecord(raw)) {
    throw new Error('Theme file must be a JSON object.');
  }
  if (raw.version !== THEME_FILE_VERSION) {
    throw new Error('Unsupported Papilot theme file version.');
  }
  if (typeof raw.name !== 'string') {
    throw new Error('Theme file is missing a valid name.');
  }
  const name = raw.name.trim();
  if (name.length === 0 || name.length > MAX_THEME_NAME_LENGTH) {
    throw new Error(`Theme name must be 1 to ${MAX_THEME_NAME_LENGTH} characters.`);
  }

  let id: string;
  if (raw.id !== undefined) {
    if (!isValidThemeId(raw.id)) {
      throw new Error('Theme ID must be lowercase alphanumeric and hyphens (1-48 chars).');
    }
    if (RESERVED_THEME_IDS.has(raw.id)) {
      throw new Error(`Theme ID "${raw.id}" is reserved.`);
    }
    id = raw.id;
  } else {
    id = themeIdFromName(name);
  }

  const light = raw.light !== undefined ? parseModePalette(raw.light, 'light') : undefined;
  const dark = raw.dark !== undefined ? parseModePalette(raw.dark, 'dark') : undefined;
  if (!light && !dark) {
    throw new Error('Theme file must define at least a light or dark palette.');
  }

  return {
    id,
    name,
    ...(light ? { light } : {}),
    ...(dark ? { dark } : {}),
    source: 'imported',
  };
}

function cloneModePalette(palette: ImportedThemeMode): ImportedThemeMode {
  return {
    bg: palette.bg,
    sidebar: palette.sidebar,
    canvas: palette.canvas,
    raised: palette.raised,
    text: palette.text,
    accent: palette.accent,
    primary: palette.primary,
    ...(palette.line ? { line: palette.line } : {}),
    preview: {
      canvas: palette.preview.canvas,
      accent: palette.preview.accent,
      action: palette.preview.action,
    },
  };
}

export function serializeThemeFile(theme: CustomTheme): PapilotThemeFile {
  return {
    version: THEME_FILE_VERSION,
    id: theme.id,
    name: theme.name,
    ...(theme.light ? { light: cloneModePalette(theme.light) } : {}),
    ...(theme.dark ? { dark: cloneModePalette(theme.dark) } : {}),
  };
}

export function parseImportedThemeJson(text: string, fallbackName = 'Imported Theme'): CustomTheme {
  const raw = parseJsonc(text);
  if (!isRecord(raw)) {
    throw new Error('Theme file must contain a JSON object.');
  }
  if (raw.version === THEME_FILE_VERSION) {
    return parsePapilotThemeFile(raw);
  }
  const hasWorkbenchColors = isRecord(raw.colors);
  if (hasWorkbenchColors || Array.isArray(raw.tokenColors)) {
    const parsed = parseVsCodeTheme(raw, fallbackName);
    return {
      id: themeIdFromName(parsed.name),
      name: parsed.name,
      ...(parsed.mode === 'light' ? { light: parsed.palette } : { dark: parsed.palette }),
      source: 'imported',
    };
  }
  throw new Error('Unrecognized theme JSON format.');
}

function stripModeToken(name: string): string {
  return name
    .replace(/\b(?:light|dark)\b/gi, ' ')
    .replace(/\(\s*\)|\[\s*\]/g, ' ')
    .replace(/\s*[-_:|/]+\s*$/g, '')
    .replace(/^\s*[-_:|/]+\s*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface ImportedThemeEntry {
  name: string;
  mode: ThemeMode;
  palette: ImportedThemeMode;
  idHint?: string;
}

export interface PairImportedThemesOptions {
  existingIds?: Iterable<string>;
  pairedId?: (light: ImportedThemeEntry, dark: ImportedThemeEntry) => string;
}

export function pairImportedThemes(
  entries: Array<ImportedThemeEntry>,
  collection?: CustomTheme['collection'],
  source?: CustomTheme['source'],
  options?: PairImportedThemesOptions,
): CustomTheme[] {
  interface Group {
    displayName: string;
    light: Array<{ entry: ImportedThemeEntry; order: number }>;
    dark: Array<{ entry: ImportedThemeEntry; order: number }>;
    order: number;
  }

  const groups = new Map<string, Group>();
  const passthrough: Array<{ entry: ImportedThemeEntry; order: number }> = [];

  entries.forEach((entry, order) => {
    const stripped = stripModeToken(entry.name);
    if (stripped.toLowerCase() === entry.name.trim().toLowerCase() || !/[a-z0-9]/i.test(stripped)) {
      passthrough.push({ entry, order });
      return;
    }
    const key = stripped.toLowerCase();
    const group = groups.get(key) ?? {
      displayName: truncateThemeName(stripped) || entry.name.trim(),
      light: [],
      dark: [],
      order,
    };
    group[entry.mode].push({ entry, order });
    groups.set(key, group);
  });

  type PendingTheme = {
    order: number;
    name: string;
    light?: ImportedThemeMode;
    dark?: ImportedThemeMode;
    idHint?: string;
  };

  const pending: PendingTheme[] = passthrough.map(({ entry, order }) => ({
    order,
    name: truncateThemeName(entry.name) || 'Imported Theme',
    ...(entry.mode === 'light' ? { light: entry.palette } : { dark: entry.palette }),
    idHint: entry.idHint,
  }));

  for (const group of groups.values()) {
    if (group.light.length === 1 && group.dark.length === 1) {
      const lightEntry = group.light[0]!.entry;
      const darkEntry = group.dark[0]!.entry;
      pending.push({
        order: group.order,
        name: group.displayName,
        light: lightEntry.palette,
        dark: darkEntry.palette,
        idHint: options?.pairedId ? options.pairedId(lightEntry, darkEntry) : undefined,
      });
    } else {
      for (const item of [...group.light, ...group.dark]) {
        pending.push({
          order: item.order,
          name: truncateThemeName(item.entry.name) || 'Imported Theme',
          ...(item.entry.mode === 'light'
            ? { light: item.entry.palette }
            : { dark: item.entry.palette }),
          idHint: item.entry.idHint,
        });
      }
    }
  }

  pending.sort((a, b) => a.order - b.order);

  const usedIds = new Set<string>(RESERVED_THEME_IDS);
  if (options?.existingIds) {
    for (const id of options.existingIds) usedIds.add(id);
  }

  return pending.map(item => {
    let id: string;
    if (item.idHint && isValidThemeId(item.idHint) && !usedIds.has(item.idHint)) {
      id = item.idHint;
    } else if (item.idHint && isValidThemeId(item.idHint)) {
      id = themeIdFromName(item.idHint, usedIds);
    } else {
      id = themeIdFromName(item.name, usedIds);
    }
    usedIds.add(id);

    return {
      id,
      name: item.name,
      ...(item.light ? { light: item.light } : {}),
      ...(item.dark ? { dark: item.dark } : {}),
      ...(collection ? { collection } : {}),
      ...(source ? { source } : {}),
    };
  });
}
