import test from 'node:test';
import assert from 'node:assert/strict';
import { migrateAgentPreferences, readFavoriteModels, readModelPreferences, readPermissionPreference, saveFavoriteModels, saveModelPreferences, savePermissionPreference } from '../src/web/agent-preferences.ts';
import { favoriteShortcutIndex, isFavoriteModel, moveFavoriteModel, toggleFavoriteModel } from '../src/web/agent-providers.ts';
import { normalizeFavoriteModels, type AgentModel, type RuntimeStatus } from '../src/shared.ts';

const storage = () => {
  const values = new Map<string, string>();
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
};
const model: AgentModel = { id: 'deep', name: 'Deep', isDefault: true, efforts: ['low', 'high', 'xhigh'], defaultEffort: 'high' };

test('model preferences preserve explicit defaults and isolate agent/model identities', () => {
  const store = storage();
  saveModelPreferences('codex', 'deep', { effort: 'xhigh', serviceTier: 'ultrafast' }, store);
  saveModelPreferences('codex', 'fast', { effort: 'low', serviceTier: 'default' }, store);
  saveModelPreferences('claude', 'deep', { effort: '', serviceTier: 'default' }, store);
  assert.deepEqual(readModelPreferences('codex', 'deep', model, store), { effort: 'xhigh', serviceTier: 'ultrafast' });
  assert.deepEqual(readModelPreferences('codex', 'fast', undefined, store), { effort: 'low', serviceTier: 'default' });
  assert.deepEqual(readModelPreferences('claude', 'deep', model, store), { effort: '', serviceTier: 'default' });
  assert.equal(readModelPreferences('codex', 'unknown', undefined, store), null);
  store.setItem('papilot:model-preferences:["codex","deep"]', '{broken');
  assert.equal(readModelPreferences('codex', 'deep', model, store), null);
});

test('legacy choices migrate once to the selected model or resolved host default', () => {
  for (const id of ['deep', '']) {
    const store = storage();
    store.setItem('papilot:model:codex', id);
    store.setItem('papilot:effort:codex', '');
    store.setItem('papilot:fast:codex', 'true');
    migrateAgentPreferences(store);
    assert.deepEqual(readModelPreferences('codex', 'deep', model, store), { effort: '', serviceTier: 'priority' });
    assert.deepEqual(readModelPreferences('codex', 'deep', { ...model, serviceTiers: ['fast', 'ultrafast'] }, store), { effort: '', serviceTier: 'fast' });
    assert.equal(readModelPreferences('codex', 'fast', { ...model, id: 'fast', isDefault: false }, store), null);
    saveModelPreferences('codex', 'deep', { effort: 'low', serviceTier: 'default' }, store);
    migrateAgentPreferences(store);
    assert.deepEqual(readModelPreferences('codex', 'deep', model, store), { effort: 'low', serviceTier: 'default' });
  }
});

test('permissions default to auto when offered, else full, and restore per-agent choices', () => {
  const store = storage();
  const fullOnly: RuntimeStatus = { connected: true, authenticated: true, account: null, error: null, models: [], permissionOptions: [{ value: 'workspace', label: 'Workspace', detail: '' }, { value: 'full', label: 'Full access', detail: '' }] };
  const withAuto: RuntimeStatus = { connected: true, authenticated: true, account: null, error: null, models: [], permissionOptions: [{ value: 'workspace', label: 'Workspace', detail: '' }, { value: 'auto', label: 'Auto', detail: '' }, { value: 'full', label: 'Full access', detail: '' }] };
  assert.equal(readPermissionPreference('codex', fullOnly, store), 'full');
  assert.equal(readPermissionPreference('claude', withAuto, store), 'auto');
  savePermissionPreference('codex', 'workspace', store);
  assert.equal(readPermissionPreference('codex', fullOnly, store), 'workspace');
  assert.equal(readPermissionPreference('claude', fullOnly, store), 'full');
  assert.equal(readPermissionPreference('codex', undefined, store), 'workspace');
  assert.equal(readPermissionPreference('codex', { ...fullOnly, permissionOptions: [] }, store), 'workspace');
  assert.equal(readPermissionPreference('codex', fullOnly, store), 'workspace', 'a temporary missing capability does not erase the choice');
  // An unavailable or not-yet-loaded saved permission is preserved instead of escalating to workspace, auto, or full.
  savePermissionPreference('claude', 'supervised', store);
  assert.equal(readPermissionPreference('claude', withAuto, store), 'supervised');
  assert.equal(readPermissionPreference('claude', fullOnly, store), 'supervised');
  assert.equal(readPermissionPreference('claude', undefined, store), 'supervised');
  assert.equal(readPermissionPreference('claude', { ...fullOnly, permissionOptions: [] }, store), 'supervised');
});

test('favorite models normalize, deduplicate, toggle, reorder, and persist cleanly', () => {
  const store = storage();
  assert.deepEqual(readFavoriteModels(store), []);
  const seeded = normalizeFavoriteModels([
    { agent: 'codex', model: 'deep' },
    { agent: 'codex', model: '' },
    { agent: 'codex', model: '   ' },
    { agent: 'codex', model: 'deep' },
    { agent: 'unknown', model: 'bad' },
    { agent: 'claude', model: 'opus' },
    { agent: 'antigravity', model: 'gemini-4-neon', providerId: 'antigravity' },
  ]);
  assert.deepEqual(seeded, [
    { agent: 'codex', model: 'deep' },
    { agent: 'claude', model: 'opus' },
    { agent: 'antigravity', model: 'gemini-4-neon' },
  ]);
  saveFavoriteModels(seeded, store);
  assert.deepEqual(readFavoriteModels(store), seeded);
  assert.equal(isFavoriteModel(seeded, 'claude', 'opus'), true);
  assert.equal(isFavoriteModel(seeded, 'claude', 'haiku'), false);

  const moved = moveFavoriteModel(seeded, 2, 0);
  assert.deepEqual(moved.map(item => `${item.agent}:${item.model}`), ['antigravity:gemini-4-neon', 'codex:deep', 'claude:opus']);

  const toggledOff = toggleFavoriteModel(moved, 'codex', 'deep');
  assert.deepEqual(toggledOff.map(item => `${item.agent}:${item.model}`), ['antigravity:gemini-4-neon', 'claude:opus']);

  const toggledOn = toggleFavoriteModel(toggledOff, 'kimi', 'k3');
  assert.deepEqual(toggledOn.map(item => `${item.agent}:${item.model}`), ['antigravity:gemini-4-neon', 'claude:opus', 'kimi:k3']);

  saveFavoriteModels([], store);
  assert.deepEqual(readFavoriteModels(store), []);
  store.setItem('papilot:favorite-models', '{broken');
  assert.deepEqual(readFavoriteModels(store), []);

  const apple = /Mac|iPhone|iPad|iPod/i.test(globalThis.navigator?.platform || globalThis.navigator?.userAgent || '');
  assert.equal(favoriteShortcutIndex({ key: '1', code: 'Digit1', metaKey: apple, ctrlKey: !apple, altKey: false, shiftKey: false }), 0);
  assert.equal(favoriteShortcutIndex({ key: '4', code: 'Digit4', metaKey: apple, ctrlKey: !apple, altKey: false, shiftKey: false }), 3);
  assert.equal(favoriteShortcutIndex({ key: '1', code: 'Digit1', metaKey: apple, ctrlKey: !apple, altKey: true, shiftKey: false }), -1);
  assert.equal(favoriteShortcutIndex({ key: '0', code: 'Digit0', metaKey: apple, ctrlKey: !apple, altKey: false, shiftKey: false }), -1);
});
