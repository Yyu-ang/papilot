import type { AgentId } from '../shared.ts';

/**
 * Search ranking, model short names, display-name normalization and ordering
 * ported from T3 Code (searchRanking.ts, modelSearch.ts, modelShortName.ts,
 * providerIconUtils.ts, modelOrdering.ts).
 */

export function normalizeSearchQuery(input: string): string {
  const trimmed = input.trim();
  return trimmed ? trimmed.toLowerCase() : '';
}

// Model names and typed queries can mix precomposed and decomposed accents.
const normalizeModelSearchText = (value: string) => normalizeSearchQuery(value).normalize('NFC');

export function scoreSubsequenceMatch(
  value: string,
  query: string,
  options?: { ignorePosition?: boolean },
): number | null {
  if (!query) return 0;

  let queryIndex = 0;
  let queryCodePoint = query.codePointAt(0);
  let firstMatchIndex = -1;
  let previousMatchIndex = -1;
  let gapPenalty = 0;

  for (let valueIndex = 0, valueStep = 1; valueIndex < value.length; valueIndex += valueStep) {
    const valueCodePoint = value.codePointAt(valueIndex)!;
    valueStep = valueCodePoint > 0xffff ? 2 : 1;
    if (valueCodePoint !== queryCodePoint) continue;

    if (firstMatchIndex === -1) firstMatchIndex = valueIndex;
    if (previousMatchIndex !== -1) gapPenalty += valueIndex - previousMatchIndex - 1;

    previousMatchIndex = valueIndex + valueStep - 1;
    queryIndex += valueStep;
    if (queryIndex === query.length) {
      const spanPenalty = previousMatchIndex - firstMatchIndex + 1 - query.length;
      if (options?.ignorePosition) return gapPenalty * 3 + spanPenalty;
      const lengthPenalty = Math.min(64, value.length - query.length);
      return firstMatchIndex * 2 + gapPenalty * 3 + spanPenalty + lengthPenalty;
    }
    queryCodePoint = query.codePointAt(queryIndex);
  }

  return null;
}

function lengthPenalty(value: string, query: string): number {
  return Math.min(64, Math.max(0, value.length - query.length));
}

function findBoundaryMatchIndex(
  value: string,
  query: string,
  boundaryMarkers: readonly string[],
): number | null {
  let bestIndex: number | null = null;
  for (const marker of boundaryMarkers) {
    const index = value.indexOf(`${marker}${query}`);
    if (index === -1) continue;
    const matchIndex = index + marker.length;
    if (bestIndex === null || matchIndex < bestIndex) bestIndex = matchIndex;
  }
  return bestIndex;
}

/** value and query must already be trimmed and lowercased. */
export function scoreQueryMatch(input: {
  value: string;
  query: string;
  exactBase: number;
  prefixBase?: number;
  boundaryBase?: number;
  includesBase?: number;
  fuzzyBase?: number;
  boundaryMarkers?: readonly string[];
  ignorePosition?: boolean;
}): number | null {
  const { value, query } = input;
  const ignorePosition = input.ignorePosition === true;
  const penalty = ignorePosition ? 0 : lengthPenalty(value, query);

  if (!value || !query) return null;
  if (value === query) return input.exactBase;
  if (input.prefixBase !== undefined && value.startsWith(query)) return input.prefixBase + penalty;

  const includesIndex =
    input.boundaryBase !== undefined || input.includesBase !== undefined
      ? value.indexOf(query)
      : -1;
  if (input.boundaryBase !== undefined && includesIndex !== -1) {
    const boundaryIndex = findBoundaryMatchIndex(
      value,
      query,
      input.boundaryMarkers ?? [' ', '-', '_', '/'],
    );
    if (boundaryIndex !== null) {
      return input.boundaryBase + (ignorePosition ? 0 : boundaryIndex * 2) + penalty;
    }
  }
  if (input.includesBase !== undefined && includesIndex !== -1) {
    return input.includesBase + (ignorePosition ? 0 : includesIndex * 2) + penalty;
  }
  if (input.fuzzyBase !== undefined) {
    const fuzzyScore = scoreSubsequenceMatch(value, query, { ignorePosition });
    if (fuzzyScore !== null) return input.fuzzyBase + fuzzyScore;
  }
  return null;
}

export interface ModelPickerSearchableModel {
  driverKind: string;
  providerDisplayName: string;
  name: string;
  slug?: string;
  shortName?: string;
  subProvider?: string;
  isFavorite?: boolean;
}

const MODEL_PICKER_FAVORITE_SCORE_BOOST = 24;
const MODEL_PICKER_EXACT_NAME_SCORE = -1000;

function normalizeModelName(name: string): string {
  return normalizeModelSearchText(name).replace(/\s+/gu, ' ');
}

function buildModelPickerSearchText(model: ModelPickerSearchableModel): string {
  return normalizeModelSearchText(
    [model.name, model.shortName, model.subProvider, model.driverKind, model.providerDisplayName]
      .filter((value): value is string => typeof value === 'string' && value.length > 0)
      .join(' '),
  );
}

// Each field keeps its slot's weight even when an earlier optional field is missing.
function getModelPickerSearchFields(model: ModelPickerSearchableModel) {
  return [
    model.name,
    model.shortName,
    model.subProvider,
    model.driverKind,
    model.providerDisplayName,
    buildModelPickerSearchText(model),
    model.slug,
  ].flatMap((value, index) => (value ? [[normalizeModelSearchText(value), index * 10] as const] : []));
}

function scoreModelPickerSearchToken(field: string, token: string, fieldBase: number): number | null {
  return scoreQueryMatch({
    value: field,
    query: token,
    exactBase: fieldBase,
    prefixBase: fieldBase + 2,
    boundaryBase: fieldBase + 4,
    includesBase: fieldBase + 6,
    ...(token.length >= 3 ? { fuzzyBase: fieldBase + 100 } : {}),
    ignorePosition: true,
  });
}

export function scoreModelPickerSearch(model: ModelPickerSearchableModel, query: string): number | null {
  const tokens = normalizeModelSearchText(query)
    .split(/\s+/u)
    .filter(token => token.length > 0);
  if (tokens.length === 0) return 0;

  const normalizedQuery = tokens.join(' ');
  if (
    normalizedQuery === normalizeModelName(model.name) ||
    normalizedQuery === normalizeModelName(model.shortName ?? '')
  ) {
    return MODEL_PICKER_EXACT_NAME_SCORE;
  }

  const fields = getModelPickerSearchFields(model);
  let score = 0;
  for (const token of tokens) {
    let best = Number.POSITIVE_INFINITY;
    for (const [field, fieldBase] of fields) {
      // A field never scores below its base and bases ascend, so no later field can win.
      if (fieldBase >= best) break;
      const fieldScore = scoreModelPickerSearchToken(field, token, fieldBase);
      if (fieldScore !== null) best = Math.min(best, fieldScore);
    }
    if (best === Number.POSITIVE_INFINITY) return null;
    score += best;
  }

  return model.isFavorite ? score - MODEL_PICKER_FAVORITE_SCORE_BOOST : score;
}

export function rankModelPickerSearch<T>(
  items: readonly T[],
  query: string,
  toSearchable: (item: T) => ModelPickerSearchableModel,
): T[] {
  const ranked: Array<{ item: T; score: number; isFavorite: boolean; order: number }> = [];
  items.forEach((item, order) => {
    const searchable = toSearchable(item);
    const score = scoreModelPickerSearch(searchable, query);
    if (score !== null) {
      ranked.push({ item, score, isFavorite: searchable.isFavorite === true, order });
    }
  });
  return ranked
    .sort((a, b) => a.score - b.score || Number(b.isFavorite) - Number(a.isFavorite) || a.order - b.order)
    .map(entry => entry.item);
}

const FAMILY_PREFIXES = ['Claude ', 'GPT-', 'GPT ', 'Gemini ', 'Muse ', 'Grok '] as const;

const NATIVE_FAMILIES: Partial<Record<AgentId, readonly string[]>> = {
  codex: ['GPT-', 'GPT '],
  claude: ['Claude '],
  antigravity: ['Gemini '],
};

// Words that describe a variant within a family rather than name a model. Off the
// family's native provider there is no icon saying which family "4 Pro" belongs to.
const VARIANT_WORDS = new Set([
  'pro', 'flash', 'mini', 'max', 'lite', 'nano', 'ultra', 'plus', 'fast', 'turbo',
  'preview', 'latest', 'thinking', 'reasoning', 'build', 'code', 'image', 'vision',
  'audio', 'live', 'custom', 'tools', 'exp', 'experimental', 'chat', 'tts', 'stt',
  'non', 'transcribe', 'model',
]);

const VERSION = /^v?\d+(?:\.\d+)*[a-z]?$/i;
const VENDOR_PREFIX = /^[A-Z][\w.&\- ]{0,24}: (?=\S)/;

function nonVersionWords(text: string): readonly string[] {
  return text
    .replace(/\(.*?\)/g, ' ')
    .split(/[\s-]+/)
    .filter(word => word.length > 0 && !VERSION.test(word));
}

function namesModel(text: string): boolean {
  return nonVersionWords(text).some(word => !VARIANT_WORDS.has(word.toLowerCase()));
}

function hasVersionWord(text: string): boolean {
  return text
    .replace(/\(.*?\)/g, ' ')
    .split(/[\s-]+/)
    .some(word => VERSION.test(word));
}

function withoutFamily(name: string, nativeFamilies: readonly string[]): string | undefined {
  const prefix = FAMILY_PREFIXES.find(candidate => name.startsWith(candidate));
  if (!prefix) return undefined;
  const rest = name.slice(prefix.length).trim();
  const keep = nativeFamilies.includes(prefix)
    ? namesModel(rest) || (hasVersionWord(rest) && nonVersionWords(rest).length > 0)
    : namesModel(rest);
  if (!keep) return undefined;
  return /\s/.test(rest) ? rest : rest.replaceAll('-', ' ');
}

export function modelShortName(name: string, nativeFamilies: readonly string[]): string | undefined {
  const unprefixed = name.replace(VENDOR_PREFIX, '');
  const short = withoutFamily(unprefixed, nativeFamilies) ?? (namesModel(unprefixed) ? unprefixed : name);
  return short === name ? undefined : short;
}

export function resolveModelShortName(
  model: { readonly name: string; readonly shortName?: string },
  agent: AgentId | null | undefined,
): string | undefined {
  if (model.shortName) return model.shortName;
  const families = agent ? NATIVE_FAMILIES[agent] : undefined;
  return modelShortName(model.name, families ?? []);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function stripLeadingQualifier(value: string, qualifier: string | null | undefined): string {
  const trimmedQualifier = qualifier?.trim();
  if (!trimmedQualifier) return value;
  const pattern = new RegExp(`^${escapeRegExp(trimmedQualifier)}(?:\\s*[.:/-]\\s*|\\s+)`, 'iu');
  return value.replace(pattern, '').trim() || value;
}

export function getDisplayModelName(
  model: { readonly name: string; readonly shortName?: string; readonly subProvider?: string },
  options?: { preferShortName?: boolean },
): string {
  const name = options?.preferShortName && model.shortName ? model.shortName : model.name;
  return stripLeadingQualifier(name, model.subProvider);
}

export function getTriggerDisplayModelName(
  model: { readonly name: string; readonly shortName?: string; readonly subProvider?: string },
  agent: AgentId | null | undefined,
): string {
  const shortName = resolveModelShortName(model, agent);
  return getDisplayModelName({ ...model, shortName }, { preferShortName: true });
}

/** Parse a JSON-tuple wire model ID ('["provider","model"]') into [provider, slug], or null. */
export function parseModelSlugTuple(id: string): [string, string] | null {
  if (!id.startsWith('[')) return null;
  try {
    const parsed: unknown = JSON.parse(id);
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      parsed.every((part): part is string => typeof part === 'string' && part.trim().length > 0)
    ) {
      return [parsed[0], parsed[1]];
    }
  } catch { /* Not a JSON tuple; keep as-is. */ }
  return null;
}

/** Unwrap a JSON-tuple wire model ID (e.g. DeepSeek Harness's '["provider","model"]') into a readable slug. */
export function formatModelSlug(id: string): string {
  return parseModelSlugTuple(id)?.[1] ?? id;
}

/** Display name for a runtime model, unwrapping JSON-tuple wire IDs when echoed as name. */
export function formatModelDisplayName(model: { id: string; name?: string | null }): string {
  return !model.name || model.name === model.id ? formatModelSlug(model.id) : model.name;
}

/** Effective source label for picker/settings rows: uses model.source, falling back to tuple provider (or disambiguating colliding sources) when sibling names collide. */
export function formatModelSource(
  model: { id: string; name?: string | null; source?: string | null },
  siblings: readonly { id: string; name?: string | null; source?: string | null }[],
): string | undefined {
  const explicit = model.source?.trim() || '';
  const tupleProvider = parseModelSlugTuple(model.id)?.[0] || '';
  const base = formatModelDisplayName(model);
  const sameName = siblings.filter(other => other.id !== model.id && formatModelDisplayName(other) === base);
  if (!sameName.length) return explicit || undefined;
  const providerOf = (item: { id: string; source?: string | null }) =>
    item.source?.trim() || parseModelSlugTuple(item.id)?.[0] || '';
  const provider = explicit || tupleProvider;
  if (!provider) return undefined;
  if (
    explicit &&
    tupleProvider &&
    tupleProvider !== explicit &&
    sameName.some(other => providerOf(other) === provider && (parseModelSlugTuple(other.id)?.[0] || '') !== tupleProvider)
  ) {
    return `${explicit} (${tupleProvider})`;
  }
  return provider;
}

/** Label for flat selectors: progressively disambiguates colliding names without exposing raw JSON tuples. */
export function formatModelSelectLabel(
  model: { id: string; name?: string | null; source?: string | null },
  siblings: readonly { id: string; name?: string | null; source?: string | null }[],
): string {
  const base = formatModelDisplayName(model);
  const sameName = siblings.filter(other => other.id !== model.id && formatModelDisplayName(other) === base);
  if (!sameName.length) return base;
  const partsOf = (item: { id: string; name?: string | null; source?: string | null }) => {
    const tuple = parseModelSlugTuple(item.id);
    const tupleProvider = tuple?.[0] || '';
    const slug = tuple?.[1] || item.id;
    const source = item.source?.trim() || '';
    const provider = source || tupleProvider;
    const providerWithTuple = source && tupleProvider && tupleProvider !== source ? `${source} (${tupleProvider})` : provider;
    return { provider, providerWithTuple, slug };
  };
  const tiers: ((item: { id: string; name?: string | null; source?: string | null }) => string)[] = [
    item => {
      const { provider } = partsOf(item);
      return provider ? `${base} · ${provider}` : base;
    },
    item => {
      const { providerWithTuple } = partsOf(item);
      return providerWithTuple ? `${base} · ${providerWithTuple}` : base;
    },
    item => {
      const { provider, slug } = partsOf(item);
      const suffix = [provider, slug && slug !== base ? slug : ''].filter(Boolean).join(' · ');
      return suffix ? `${base} · ${suffix}` : base;
    },
    item => {
      const { providerWithTuple, slug } = partsOf(item);
      const suffix = [providerWithTuple, slug && slug !== base ? slug : ''].filter(Boolean).join(' · ');
      return suffix ? `${base} · ${suffix}` : base;
    },
  ];
  for (const render of tiers) {
    const label = render(model);
    if (sameName.every(other => render(other) !== label)) return label;
  }
  return tiers[tiers.length - 1](model);
}

/** Float starred models to the top of a provider's list while preserving relative order. */
export function sortProviderModelsWithFavorites<T>(
  items: readonly T[],
  isFavorite: (item: T) => boolean,
): T[] {
  const starred: T[] = [];
  const rest: T[] = [];
  for (const item of items) (isFavorite(item) ? starred : rest).push(item);
  return starred.length ? [...starred, ...rest] : [...items];
}
