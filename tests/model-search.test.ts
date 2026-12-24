import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatModelDisplayName,
  formatModelSelectLabel,
  formatModelSlug,
  formatModelSource,
  getDisplayModelName,
  getTriggerDisplayModelName,
  modelShortName,
  rankModelPickerSearch,
  scoreModelPickerSearch,
  scoreQueryMatch,
  scoreSubsequenceMatch,
  sortProviderModelsWithFavorites,
  stripLeadingQualifier,
} from '../src/web/model-search.ts';
import { isApplePlatform, pickerShortcutCommand } from '../src/web/agent-providers.ts';

test('scoreQueryMatch ranks exact > prefix > boundary > includes > fuzzy', () => {
  const opts = { exactBase: 0, prefixBase: 2, boundaryBase: 4, includesBase: 6, fuzzyBase: 100, ignorePosition: true };
  const exact = scoreQueryMatch({ ...opts, value: 'neon', query: 'neon' })!;
  const prefix = scoreQueryMatch({ ...opts, value: 'neon-high', query: 'neon' })!;
  const boundary = scoreQueryMatch({ ...opts, value: 'gemini 4 neon', query: 'neon' })!;
  const includes = scoreQueryMatch({ ...opts, value: 'superneon', query: 'neon' })!;
  const fuzzy = scoreQueryMatch({ ...opts, value: 'n-e-o-n', query: 'neon' })!;
  assert.ok(exact < prefix && prefix < boundary && boundary < includes && includes < fuzzy);
  assert.equal(scoreSubsequenceMatch('abc', 'xyz'), null);
});

test('rankModelPickerSearch supports fuzzy tokens, exact name priority and favorite boost', () => {
  const models = [
    { name: 'GPT-5.4 Mini', slug: 'gpt-5.4-mini', agent: 'codex', label: 'Codex', fav: false },
    { name: 'Gemini 4 Neon', slug: 'gemini-4-neon', agent: 'antigravity', label: 'Antigravity', fav: true },
    { name: 'Gemini 4 Flash', slug: 'gemini-4-flash', agent: 'antigravity', label: 'Antigravity', fav: false },
    { name: 'DeepSeek V4.1 Flash', slug: 'deepseek-v4.1-flash', agent: 'opencode', label: 'OpenCode', source: 'OpenRouter', fav: false },
  ];
  const toSearchable = (m: typeof models[number]) => ({
    name: m.name,
    slug: m.slug,
    shortName: getTriggerDisplayModelName({ name: m.name, subProvider: m.source }, m.agent as 'codex'),
    subProvider: m.source,
    driverKind: m.agent,
    providerDisplayName: m.label,
    isFavorite: m.fav,
  });

  // Favorite boost ranks starred Gemini 4 Neon above unstarred Gemini 4 Flash for "gemini"
  const gemini = rankModelPickerSearch(models, 'gemini', toSearchable);
  assert.deepEqual(gemini.map(m => m.slug), ['gemini-4-neon', 'gemini-4-flash']);

  // Exact shortName match ("4 neon") wins with exact score (-1000)
  assert.equal(scoreModelPickerSearch(toSearchable(models[1]), '4 neon'), -1000);

  // Fuzzy subsequence matches (>=3 chars): "dsk fls" matches DeepSeek V4.1 Flash
  const fuzzy = rankModelPickerSearch(models, 'dsk fls', toSearchable);
  assert.deepEqual(fuzzy.map(m => m.slug), ['deepseek-v4.1-flash']);

  // Sub-provider search ("openrouter") matches via subProvider field
  const bySource = rankModelPickerSearch(models, 'openrouter', toSearchable);
  assert.deepEqual(bySource.map(m => m.slug), ['deepseek-v4.1-flash']);
});

test('modelShortName and getTriggerDisplayModelName shorten native families like T3 Code', () => {
  assert.equal(getTriggerDisplayModelName({ name: 'Gemini 4 Neon' }, 'antigravity'), '4 Neon');
  assert.equal(getTriggerDisplayModelName({ name: 'Claude Sonnet 4.6' }, 'claude'), 'Sonnet 4.6');
  assert.equal(getTriggerDisplayModelName({ name: 'GPT-5.4 Codex' }, 'codex'), '5.4 Codex');
  // Pure version-only models keep their family prefix
  assert.equal(getTriggerDisplayModelName({ name: 'GPT-5.4' }, 'codex'), 'GPT-5.4');
  // Non-native providers keep family prefix for variant-only words like "4 Pro"
  assert.equal(modelShortName('Gemini 4 Pro', []), undefined);
  assert.equal(modelShortName('Gemini 4 Pro', ['Gemini ']), '4 Pro');
  // Generic names stay unchanged
  assert.equal(getTriggerDisplayModelName({ name: 'Fast model' }, 'codex'), 'Fast model');
  assert.equal(getTriggerDisplayModelName({ name: 'Gemini model' }, 'antigravity'), 'Gemini model');
  assert.equal(getTriggerDisplayModelName({ name: 'Grok model' }, 'grok'), 'Grok model');
});

test('stripLeadingQualifier removes duplicated sub-provider prefixes', () => {
  assert.equal(stripLeadingQualifier('OpenRouter: DeepSeek V4', 'OpenRouter'), 'DeepSeek V4');
  assert.equal(stripLeadingQualifier('openai/gpt-5.4', 'openai'), 'gpt-5.4');
  assert.equal(getDisplayModelName({ name: 'Anthropic: Claude Opus', subProvider: 'Anthropic' }), 'Claude Opus');
  assert.equal(getDisplayModelName({ name: 'DeepSeek V4', subProvider: 'OpenRouter' }), 'DeepSeek V4');
});

test('formatModelSlug unwraps JSON-tuple wire IDs without changing ordinary slugs', () => {
  assert.equal(formatModelSlug('["opengateway","deepseek/deepseek-v4.1-flash-ultrafast"]'), 'deepseek/deepseek-v4.1-flash-ultrafast');
  assert.equal(formatModelSlug('["deepseek-official","deepseek-v4-flash"]'), 'deepseek-v4-flash');
  assert.equal(formatModelSlug('gpt-5.4'), 'gpt-5.4');
  assert.equal(formatModelSlug('openai/gpt-5.4'), 'openai/gpt-5.4');
  assert.equal(formatModelSlug('[not-json'), '[not-json');
  assert.equal(formatModelSlug('["only-one"]'), '["only-one"]');
  assert.equal(formatModelDisplayName({ id: '["gateway","my-model"]', name: '["gateway","my-model"]' }), 'my-model');
  assert.equal(formatModelDisplayName({ id: '["gateway","my-model"]', name: '' }), 'my-model');
  assert.equal(formatModelDisplayName({ id: '["gateway","my-model"]', name: 'My Model' }), 'My Model');
  const pair = [
    { id: '["gateway","my-model"]', name: '["gateway","my-model"]', source: 'Gateway' },
    { id: '["gateway-b","my-model"]', name: '["gateway-b","my-model"]', source: 'Gateway B' },
  ];
  assert.equal(formatModelSelectLabel(pair[0], pair), 'my-model · Gateway');
  assert.equal(formatModelSelectLabel(pair[1], pair), 'my-model · Gateway B');
  assert.equal(formatModelSelectLabel(pair[0], [pair[0]]), 'my-model');
  const tupleOnlyPair = [
    { id: '["gateway","my-model"]', name: '["gateway","my-model"]' },
    { id: '["gateway-b","my-model"]', name: '["gateway-b","my-model"]' },
  ];
  assert.equal(formatModelSelectLabel(tupleOnlyPair[0], tupleOnlyPair), 'my-model · gateway');
  assert.equal(formatModelSelectLabel(tupleOnlyPair[1], tupleOnlyPair), 'my-model · gateway-b');
  // Source colliding with another model's tuple provider is disambiguated via the tuple provider.
  const crossQualifierPair = [
    { id: '["gateway","my-model"]', name: '["gateway","my-model"]', source: 'gateway-b' },
    { id: '["gateway-b","my-model"]', name: '["gateway-b","my-model"]' },
  ];
  assert.equal(formatModelSelectLabel(crossQualifierPair[0], crossQualifierPair), 'my-model · gateway-b (gateway)');
  assert.equal(formatModelSelectLabel(crossQualifierPair[1], crossQualifierPair), 'my-model · gateway-b');
  // Same display name & same provider/source disambiguate via readable slug (never identical, never raw JSON).
  const sameProviderPair = [
    { id: '["gateway","model-latest"]', name: 'Model', source: 'Gateway' },
    { id: '["gateway","model-2026"]', name: 'Model', source: 'Gateway' },
  ];
  assert.equal(formatModelSelectLabel(sameProviderPair[0], sameProviderPair), 'Model · Gateway · model-latest');
  assert.equal(formatModelSelectLabel(sameProviderPair[1], sameProviderPair), 'Model · Gateway · model-2026');
  // Provider matching slug never falls back to raw JSON tuple.
  const sameSlugAsProvider = [
    { id: '["deepseek","deepseek"]', name: '["deepseek","deepseek"]' },
    { id: '["other","deepseek"]', name: '["other","deepseek"]' },
  ];
  assert.equal(formatModelSelectLabel(sameSlugAsProvider[0], sameSlugAsProvider), 'deepseek · deepseek');
  assert.equal(formatModelSelectLabel(sameSlugAsProvider[1], sameSlugAsProvider), 'deepseek · other');
  // formatModelSource falls back to tuple provider for colliding names without explicit source,
  // and disambiguates colliding sources with different tuple providers while keeping same-provider pairs clean.
  assert.equal(formatModelSource(tupleOnlyPair[0], tupleOnlyPair), 'gateway');
  assert.equal(formatModelSource(tupleOnlyPair[1], tupleOnlyPair), 'gateway-b');
  assert.equal(formatModelSource(tupleOnlyPair[0], [tupleOnlyPair[0]]), undefined);
  assert.equal(formatModelSource(crossQualifierPair[0], crossQualifierPair), 'gateway-b (gateway)');
  assert.equal(formatModelSource(crossQualifierPair[1], crossQualifierPair), 'gateway-b');
  assert.equal(formatModelSource(sameProviderPair[0], sameProviderPair), 'Gateway');
  assert.equal(formatModelSource(sameProviderPair[1], sameProviderPair), 'Gateway');
});

test('sortProviderModelsWithFavorites floats starred models to top preserving relative order', () => {
  const items = ['a', 'b', 'c', 'd'];
  const sorted = sortProviderModelsWithFavorites(items, x => x === 'c' || x === 'd');
  assert.deepEqual(sorted, ['c', 'd', 'a', 'b']);
});

test('pickerShortcutCommand recognizes Mod+Shift+M, Mod+Shift+A, and Mod+Shift+Arrows', () => {
  const apple = isApplePlatform();
  const base = { altKey: false, metaKey: apple, ctrlKey: !apple, shiftKey: true };
  assert.equal(pickerShortcutCommand({ ...base, key: 'M', code: 'KeyM' }), 'toggle');
  assert.equal(pickerShortcutCommand({ ...base, key: 'A', code: 'KeyA' }), 'permissions');
  assert.equal(pickerShortcutCommand({ ...base, key: 'ArrowUp', code: 'ArrowUp' }), 'previousProvider');
  assert.equal(pickerShortcutCommand({ ...base, key: 'ArrowDown', code: 'ArrowDown' }), 'nextProvider');
  assert.equal(pickerShortcutCommand({ ...base, shiftKey: false, key: 'm', code: 'KeyM' }), null);
});
