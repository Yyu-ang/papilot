import { readyRequirements } from './required-tools-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';
import { selectOption, selectedValue } from './select.mjs';

const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const origin = `http://127.0.0.1:${server.server.address().port}`;
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 900 } });
const page = await context.newPage(), errors = [];
page.on('pageerror', error => errors.push(error.message));
const task = { id: 'fixture-task', projectId: 'paper', agent: 'codex', name: 'p-task', title: 'Revise the introduction', instructions: 'Keep the meaning.', worktree: '/tmp/paper', threadId: 'thread', turnId: 'turn', model: null, effort: null, status: 'running', createdAt: 1, updatedAt: 1, feedbackCursor: 0, error: null, review: null };
const runtime = { connected: true, authenticated: true, account: null, error: null, models: [
  { id: 'fast-model', name: 'Fast model', isDefault: true, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
  { id: 'deep-model', name: 'Deep model', isDefault: false, efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', serviceTiers: ['priority', 'ultrafast'] },
] };
const snapshot = { version: 'test', csrf: 'test', projects: [{ id: 'paper', name: 'Paper', path: '/tmp/paper', createdAt: 1 }], tasks: [task], requests: [], runtime, runtimes: { codex: runtime, claude: { ...runtime, models: [{ id: 'opus', name: 'Opus', isDefault: true, efforts: ['low', 'high'], defaultEffort: 'high' }] } } };
const modelChanges = [], agentSwitches = [], messages = [];
let modelFailure = false, holdModel, releaseModel, holdAgentSwitch, releaseAgentSwitch;
await context.addInitScript(() => {
  localStorage.setItem('papilot:task', 'fixture-task');
  localStorage.setItem('papilot:recent-models', JSON.stringify([{ agent: 'claude', model: 'opus' }]));
});
await page.route('**/api/**', async route => {
  const url = new URL(route.request().url()), json = data => route.fulfill({ json: data });
  if (url.pathname === '/api/runtime/requirements') return route.fulfill({ json: readyRequirements });
  if (url.pathname === '/api/task-center') return json({ tasks: [], active: 0 });
  if (url.pathname === '/api/state') return json(snapshot);
  if (url.pathname === '/api/note-alternatives') return route.fulfill({ json: { noteAlternatives: true, noteAlternativeRange: 'few' } });
  if (url.pathname === '/api/indirect-changes') return json({ indirectChanges: false });
  if (url.pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
  if (url.pathname === '/api/updates') return json({ currentVersion: 'test', latestVersion: 'test', phase: 'idle', canUpdate: false });
  if (url.pathname.endsWith('/files')) return json({ document: null, files: [] });
  if (url.pathname.endsWith('/skills')) return json({ skills: [] });
  if (url.pathname.endsWith('/items')) return json({ items: [] });
  if (url.pathname.endsWith('/note-results')) return json({ notes: [] });
  if (url.pathname.endsWith('/git')) return json({ files: [], branch: 'main', ahead: 0, behind: 0 });
  if (url.pathname.endsWith('/manuscript')) return json({ git: { files: [] }, annotations: [], build: { status: 'building', current: false } });
  if (url.pathname.endsWith('/model')) {
    const body = route.request().postDataJSON(); modelChanges.push(body);
    if (holdModel) await holdModel;
    if (modelFailure) return route.fulfill({ status: 503, json: { error: 'Model settings could not be saved.' } });
    Object.assign(task, body, { model: body.model || null, effort: body.effort || null });
    return json(task);
  }
  if (url.pathname.endsWith('/permissions')) {
    const body = route.request().postDataJSON();
    task.permissions = body.permissions;
    return json(task);
  }
  if (url.pathname.endsWith('/agent')) {
    const body = route.request().postDataJSON(); agentSwitches.push(body);
    if (!body.stop && task.status === 'running') {
      return route.fulfill({ status: 400, json: { error: 'Confirm stopping the current turn before switching agents.' } });
    }
    Object.assign(task, { agent: body.agent, model: body.model || null, effort: body.effort || null, permissions: body.permissions });
    if (holdAgentSwitch) await holdAgentSwitch;
    return json(task);
  }
  if (url.pathname.endsWith('/messages')) { messages.push(route.request().postDataJSON()); return json({ ok: true }); }
  if (url.pathname === '/api/workspace-default') return route.fulfill({ json: { configured: null, path: '/tmp/workspaces' } });
  if (url.pathname === '/api/quick-model') return route.fulfill({ json: { choice: null } });
  throw new Error(`Unexpected fixture request: ${url.pathname}`);
});

try {
  await page.goto(origin);
  await page.getByRole('textbox', { name: 'Instructions for Codex' }).fill('Continue with these settings.');
  const taskSettings = page.locator('.activity-panel').getByRole('button', { name: 'Agent settings', exact: true });
  const taskModelMenu = page.getByRole('dialog', { name: 'Agent settings', exact: true });
  const taskEffort = taskModelMenu.getByRole('radiogroup', { name: 'Reasoning effort', exact: true });
  const effortOption = (group, name) => group.getByRole('radio', { name: new RegExp(`^${name}(?:\\s|$)`) });
  await expect(taskSettings).toContainText('Fast model');
  await expect(taskSettings).toContainText('Medium');
  await taskSettings.click();
  await taskModelMenu.getByText('Next turn', { exact: true }).waitFor();
  // Cross-agent fuzzy search hides left sidebar and finds models across every offered provider.
  await taskModelMenu.getByRole('combobox').fill('ops');
  await expect(taskModelMenu.locator('.agent-rail')).toHaveCount(0);
  await expect(taskModelMenu.getByRole('option', { name: 'Opus · Claude', exact: true })).toHaveCount(1);
  // Starring a model from search pins it to Favorites with a shortcut slot.
  await taskModelMenu.locator('.model-row').first().getByRole('button', { name: 'Add Opus to favorites', exact: true }).click();
  await taskModelMenu.getByRole('combobox').fill('');
  await expect(taskModelMenu.locator('.agent-rail')).toHaveCount(1);
  await taskModelMenu.getByRole('tab', { name: 'Favorites', exact: true }).click();
  await expect(taskModelMenu.getByRole('option', { name: 'Opus · Claude', exact: true })).toBeVisible();
  await expect(taskModelMenu.locator('.model-option-shortcut').first()).toBeVisible();
  // Remove favorite and switch back to Codex rail tab.
  await taskModelMenu.locator('.model-row').first().getByRole('button', { name: 'Remove Opus from favorites', exact: true }).click();
  await taskModelMenu.getByRole('tab', { name: 'Codex', exact: true }).click();
  // ⌘1–⌘9 / Ctrl+1–9 jump badges appear on visible models in any provider tab too.
  await expect(taskModelMenu.locator('.model-option-shortcut').first()).toBeVisible();
  await taskModelMenu.getByRole('option', { name: 'Deep model · Codex', exact: true }).last().click();
  await expect.poll(() => task.model).toBe('deep-model');
  // Picking a model moves focus to its active effort level; first-letter typeahead jumps directly to Xhigh.
  await expect(effortOption(taskEffort, 'High')).toBeFocused();
  await page.keyboard.press('x');
  await expect(effortOption(taskEffort, 'Xhigh')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => task.effort).toBe('xhigh');
  await expect(taskSettings).toContainText('Xhigh');
  // ArrowLeft from effort column returns focus to search input.
  await page.keyboard.press('ArrowLeft');
  await expect(taskModelMenu.getByRole('combobox')).toBeFocused();
  const taskSpeed = taskModelMenu.getByRole('radiogroup', { name: 'Speed', exact: true });
  await expect(taskSpeed.getByRole('radio', { name: 'Standard', exact: true }).locator('svg')).toHaveCount(0); // Standard has no bolts
  await taskSpeed.getByRole('radio', { name: 'Fast', exact: true }).click();
  await expect.poll(() => task.serviceTier).toBe('priority');
  await expect(taskSettings.locator('.agent-speed-bolts svg')).toHaveCount(1);
  await taskSpeed.getByRole('radio', { name: 'Fast', exact: true }).press('ArrowRight');
  await expect.poll(() => task.serviceTier).toBe('ultrafast');
  await expect(taskSpeed.getByRole('radio', { name: 'Ultrafast', exact: true })).toBeFocused();
  await expect(taskSettings.locator('.agent-speed-bolts svg')).toHaveCount(2);
  await taskModelMenu.getByRole('button', { name: 'Model default', exact: true }).click();
  await expect.poll(() => task.effort).toBe(null);
  await expect(taskSettings).toContainText('High');
  await effortOption(taskEffort, 'Xhigh').click();
  await expect.poll(() => task.effort).toBe('xhigh');
  await taskModelMenu.getByRole('option', { name: 'Fast model · Codex', exact: true }).last().click();
  await expect.poll(() => task.model).toBe('fast-model');
  await expect(taskSettings).toContainText('Medium');
  await expect(taskSpeed).toHaveCount(0);
  assert.equal(task.effort, null, 'incompatible Xhigh resets to model default');
  assert.equal(task.serviceTier, 'default');
  // Selecting an unavailable saved permission mode on an existing task does not masquerade as another mode.
  const prevStatus = task.status;
  task.status = 'idle';
  task.permissions = 'supervised';
  runtime.permissionOptions = [
    { value: 'workspace', label: 'Workspace access', detail: 'Write inside the task worktree' },
    { value: 'full', label: 'Full access', detail: 'Approve all tools' },
  ];
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  const taskPermTrigger = taskModelMenu.locator('[data-composer-permissions-trigger]');
  await expect(taskPermTrigger).toContainText('Supervised');
  await expect(taskPermTrigger).toHaveAttribute('data-unavailable', 'true');
  await taskPermTrigger.click();
  await expect(taskModelMenu.locator('.task-permissions-menu [role="menuitemradio"][aria-checked="true"]')).toHaveCount(0);
  await taskModelMenu.locator('.task-permissions-menu [role="menuitemradio"][aria-label="Workspace access"]').click();
  await expect.poll(() => task.permissions).toBe('workspace');
  await taskSettings.click();
  await expect(taskPermTrigger).toContainText('Workspace access');
  await expect(taskPermTrigger).not.toHaveAttribute('data-unavailable', 'true');
  delete runtime.permissionOptions;
  delete task.permissions;
  task.status = prevStatus;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await taskModelMenu.getByRole('combobox').press('Escape');
  await page.reload();
  await expect(taskSettings).toContainText('Fast model');
  // Desktop Mod+1 favorite shortcut on a running Full access task must send stop: false and never overwrite saved permissions or model preferences.
  task.permissions = 'full';
  snapshot.favoriteModels = [{ agent: 'claude', model: 'opus' }];
  const savedFastPref = JSON.stringify({ effort: 'xhigh', serviceTier: 'ultrafast' });
  await page.evaluate(pref => {
    localStorage.setItem('papilot:permissions:codex', 'supervised');
    localStorage.setItem('papilot:model-preferences:["codex","fast-model"]', pref);
    window.papilotDesktop = { platform: 'darwin' };
    window.dispatchEvent(new Event('online'));
  }, savedFastPref);
  await page.getByRole('textbox', { name: 'Instructions for Codex' }).focus();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+1' : 'Control+1');
  await expect.poll(() => agentSwitches.length).toBe(1);
  assert.equal(agentSwitches[0].agent, 'claude');
  assert.equal(agentSwitches[0].stop, false, 'desktop favorite shortcut must not pass stop: true');
  assert.equal(task.agent, 'codex', 'running Codex task must remain uninterrupted');
  assert.equal(await page.evaluate(() => localStorage.getItem('papilot:permissions:codex')), 'supervised', 'rejected cross-agent shortcut must not overwrite saved permissions');
  assert.equal(await page.evaluate(() => localStorage.getItem('papilot:model-preferences:["codex","fast-model"]')), savedFastPref, 'rejected cross-agent shortcut must not overwrite saved model preferences');
  // Opening the picker with a cross-agent favorite highlighted and pressing ArrowRight must not interrupt the running task.
  await taskSettings.click();
  await taskModelMenu.getByRole('combobox').press('ArrowRight');
  assert.equal(agentSwitches.length, 1, 'ArrowRight navigation must not trigger a cross-agent switch');
  await page.keyboard.press('Escape');
  delete task.permissions;
  delete snapshot.favoriteModels;
  await page.evaluate(() => {
    localStorage.removeItem('papilot:permissions:codex');
    localStorage.removeItem('papilot:model-preferences:["codex","fast-model"]');
    delete window.papilotDesktop;
    window.dispatchEvent(new Event('online'));
  });
  // A delayed successful cross-agent switch where a state refresh updates task to the destination model first must not write the destination model under the outgoing agent.
  holdAgentSwitch = new Promise(resolve => { releaseAgentSwitch = resolve; });
  await taskSettings.click();
  await taskModelMenu.getByRole('tab', { name: 'Claude', exact: true }).click();
  await taskModelMenu.getByRole('option', { name: 'Opus · Claude', exact: true }).click();
  await expect.poll(() => agentSwitches.length).toBe(2);
  // Trigger a state refresh while /agent is still in flight (task already reflects Claude opus on the server).
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(taskSettings).toContainText('Opus');
  releaseAgentSwitch(); holdAgentSwitch = null;
  await expect(taskSettings).toBeEnabled();
  assert.equal(await page.evaluate(() => localStorage.getItem('papilot:model-preferences:["codex","opus"]')), null, 'outgoing agent must not record destination model when state refreshes before /agent resolves');
  // Restore Codex fast-model for subsequent assertions.
  Object.assign(task, { agent: 'codex', model: 'fast-model', effort: 'medium', serviceTier: 'default' });
  await page.evaluate(() => {
    localStorage.removeItem('papilot:model-preferences:["codex","fast-model"]');
    window.dispatchEvent(new Event('online'));
  });
  await expect(taskSettings).toContainText('Fast model');
  await taskSettings.click();
  await expect(effortOption(taskEffort, 'Medium')).toHaveAttribute('aria-checked', 'true');
  await taskModelMenu.getByRole('option', { name: 'Deep model · Codex', exact: true }).last().click();
  await expect.poll(() => task.model).toBe('deep-model');
  await expect(effortOption(taskEffort, 'Xhigh'), 'returning to a model restores its effort after reload').toHaveAttribute('aria-checked', 'true');
  assert.equal(task.serviceTier, 'ultrafast', 'Ultrafast is remembered with its model');
  await taskModelMenu.getByRole('option', { name: 'Fast model · Codex', exact: true }).last().click();
  await expect.poll(() => task.model).toBe('fast-model');
  runtime.models[0].isDefault = false;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(taskModelMenu.getByRole('group', { name: 'Codex', exact: true }).locator('.model-option-tag').filter({ hasText: 'Default' })).toHaveCount(0);
  await expect(taskModelMenu.getByRole('option', { name: 'Default model · Codex', exact: true })).toHaveCount(0);
  await expect(taskSettings, 'an existing task keeps its explicit selection when the host default is unknown').toContainText('Fast model');
  runtime.models[0].isDefault = true;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(taskModelMenu.getByRole('group', { name: 'Codex', exact: true }).locator('.model-option-tag').filter({ hasText: 'Default' })).toHaveCount(1);
  // Rapid changes are saved in order; instructions wait for their settings.
  holdModel = new Promise(resolve => { releaseModel = resolve; });
  await effortOption(taskEffort, 'High').click();
  await effortOption(taskEffort, 'Low').click();
  await expect(taskSettings).toContainText('Low');
  await expect(page.getByRole('button', { name: 'Queue message', exact: true })).toBeDisabled();
  releaseModel(); holdModel = null;
  await expect.poll(() => task.effort).toBe('low');
  modelFailure = true;
  await effortOption(taskEffort, 'High').click();
  await page.getByText('Model settings could not be saved.', { exact: true }).waitFor();
  await expect(taskSettings).toContainText('Low');
  modelFailure = false;
  // Failed settings never become a remembered choice, including after a reload.
  await taskModelMenu.getByRole('option', { name: 'Deep model · Codex', exact: true }).last().click();
  await expect.poll(() => task.model).toBe('deep-model');
  await page.reload(); await taskSettings.click();
  await taskModelMenu.getByRole('option', { name: 'Fast model · Codex', exact: true }).last().click();
  await expect.poll(() => task.model).toBe('fast-model');
  await expect(effortOption(taskEffort, 'Low')).toHaveAttribute('aria-checked', 'true');
  holdModel = new Promise(resolve => { releaseModel = resolve; });
  await effortOption(taskEffort, 'High').click();
  await taskModelMenu.getByRole('option', { name: 'Deep model · Codex', exact: true }).last().click();
  await taskModelMenu.getByRole('option', { name: 'Fast model · Codex', exact: true }).last().click();
  releaseModel(); holdModel = null;
  await expect(taskModelMenu.getByText('Saving…', { exact: true })).toHaveCount(0);
  await expect.poll(() => task.model).toBe('fast-model');
  await expect(effortOption(taskEffort, 'High')).toHaveAttribute('aria-checked', 'true');
  assert.equal(task.effort, 'high', 'rapid model switches restore the preceding queued effort save');
  const pickTaskModel = name => taskModelMenu.getByRole('option', { name: `${name} · Codex`, exact: true }).last().click();
  const standardSpeed = taskSpeed.getByRole('radio', { name: 'Standard', exact: true });
  const ultrafastSpeed = taskSpeed.getByRole('radio', { name: 'Ultrafast', exact: true });
  await pickTaskModel('Deep model');
  await expect.poll(() => task.model).toBe('deep-model');
  await effortOption(taskEffort, 'Low').click(); await standardSpeed.click();
  await expect(taskModelMenu.getByText('Saving…', { exact: true })).toHaveCount(0);
  holdModel = new Promise(resolve => { releaseModel = resolve; });
  await effortOption(taskEffort, 'Xhigh').click();
  await pickTaskModel('Fast model'); await pickTaskModel('Deep model');
  await ultrafastSpeed.click();
  releaseModel(); holdModel = null;
  await expect(taskModelMenu.getByText('Saving…', { exact: true })).toHaveCount(0);
  assert.equal(task.effort, 'xhigh', 'a queued speed change keeps the restored effort');
  assert.equal(task.serviceTier, 'ultrafast');
  holdModel = new Promise(resolve => { releaseModel = resolve; });
  await standardSpeed.click();
  await pickTaskModel('Fast model'); await pickTaskModel('Deep model');
  await effortOption(taskEffort, 'Low').click();
  releaseModel(); holdModel = null;
  await expect(taskModelMenu.getByText('Saving…', { exact: true })).toHaveCount(0);
  assert.equal(task.effort, 'low');
  assert.equal(task.serviceTier, 'default', 'a queued effort change keeps the restored Fast setting');
  fs.mkdirSync('test-results', { recursive: true });
  await page.screenshot({ path: 'test-results/task-model-desktop.png' });
  await taskModelMenu.getByRole('combobox').press('Escape');
  await page.getByRole('button', { name: 'Queue message', exact: true }).click();
  assert.equal(messages.length, 1);
  assert.equal(task.status, 'running'); assert.equal(task.threadId, 'thread'); assert.equal(task.turnId, 'turn');
  assert.ok(modelChanges.every(change => !('agent' in change)));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Chat', exact: true }).click();
  await taskSettings.click();
  await expect(taskModelMenu).toBeVisible();
  const box = await taskModelMenu.boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 390);
  await page.screenshot({ path: 'test-results/task-model-mobile.png' });
  await taskModelMenu.getByRole('combobox').press('Escape');
  Object.assign(runtime, { connected: false, authenticated: false, error: null });
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  const connection = page.locator('.composer-wrap > .agent-connection');
  await expect(connection).toHaveAttribute('data-state', 'connecting');
  await expect(connection.getByRole('status')).toContainText('Connecting to Codex');
  assert.equal(await connection.locator('.agent-connection-message > svg').count(), 0, 'Normal startup has no warning icon');
  assert.equal(await connection.evaluate(element => getComputedStyle(element).backgroundColor), 'rgba(0, 0, 0, 0)', 'Normal startup has no warning card background');
  await page.screenshot({ path: 'test-results/agent-connecting-mobile.png' });
  Object.assign(runtime, { error: 'Connection refused: The agent did not respond.' });
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(connection).toHaveAttribute('data-state', 'error');
  await expect(connection.getByRole('button', { name: 'Reconnect', exact: true })).toBeEnabled();
  await connection.getByText('Connection details', { exact: true }).click();
  await expect(connection.getByText(runtime.error, { exact: true })).toBeVisible();
  await page.screenshot({ path: 'test-results/agent-connection-error-mobile.png' });
  Object.assign(runtime, { connected: true, authenticated: false, error: null });
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(connection.getByRole('status')).toHaveText('Sign-in required');
  // A running agent that lost its sign-in offers Refresh, which loads the host's current one.
  await expect(connection.getByRole('button', { name: 'Refresh', exact: true })).toBeEnabled();
  await expect(connection.getByRole('button', { name: 'Reconnect', exact: true })).toHaveCount(0);
  Object.assign(runtime, { error: 'Codex sign-in expired. Select Refresh to load the current sign-in on the Papilot host. If it is still signed out, run papilot codex login there first.' });
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(connection.getByRole('status')).toHaveText('Codex sign-in expired');
  await expect(connection.getByRole('button', { name: 'Refresh', exact: true })).toBeEnabled();
  await page.screenshot({ path: 'test-results/agent-sign-in-expired-mobile.png' });
  Object.assign(runtime, { connected: true, authenticated: true, error: null });
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(connection).toHaveCount(0);
  assert.deepEqual(errors, []);
  console.log('PASS: Task model and effort stay editable within the same agent, persist, serialize changes, recover from save failures and fit mobile');

  // Fresh browser: no saved model. The default resolved from host configuration
  // is the second model, not the first/catalog-recommended one.
  const fresh = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 900 } });
  const composer = await fresh.newPage(), creates = [];
  composer.on('pageerror', error => errors.push(error.message));
  const defaults = structuredClone(snapshot);
  defaults.tasks = [];
  defaults.runtime.models[0].isDefault = false;
  defaults.runtime.models[1].isDefault = true;
  defaults.runtimes.codex = defaults.runtime;
  await composer.route('**/api/**', async route => {
    const url = new URL(route.request().url()), json = data => route.fulfill({ json: data });
    if (url.pathname === '/api/runtime/requirements') return route.fulfill({ json: readyRequirements });
    if (url.pathname === '/api/task-center') return json({ tasks: [], active: 0 });
    if (url.pathname === '/api/state') return json(defaults);
    if (url.pathname === '/api/note-alternatives') return route.fulfill({ json: { noteAlternatives: true, noteAlternativeRange: 'few' } });
    if (url.pathname === '/api/indirect-changes') return json({ indirectChanges: false });
    if (url.pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (url.pathname === '/api/updates') return json({ currentVersion: 'test', latestVersion: 'test', phase: 'idle', canUpdate: false });
    if (url.pathname.endsWith('/files')) return json({ document: null, files: [] });
    if (url.pathname.endsWith('/skills')) return json({ skills: [] });
    if (url.pathname.endsWith('/manuscript')) return json({ git: { files: [] }, annotations: [], build: { status: 'building', current: false } });
    if (url.pathname === '/api/tasks' && route.request().method() === 'POST') {
      creates.push(route.request().postDataJSON());
      // Keep the draft open so settings can be exercised without running an agent.
      return route.fulfill({ status: 503, json: { error: 'Test submission captured.' } });
    }
    if (url.pathname === '/api/workspace-default') return route.fulfill({ json: { configured: null, path: '/tmp/workspaces' } });
    if (url.pathname === '/api/quick-model') return route.fulfill({ json: { choice: null } });
    if (/^\/api\/runtime\/[^/]+\/usage$/.test(url.pathname)) return json({ ok: true });
    throw new Error(`Unexpected default-model request: ${url.pathname}`);
  });
  await composer.goto(origin);
  const modelName = composer.locator('.new-task-panel .agent-model-name');
  await expect(modelName).toHaveText('Deep model');
  const settings = composer.getByRole('dialog', { name: 'Settings', exact: true });
  await composer.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(settings.getByRole('combobox', { name: 'Default model', exact: true })).toHaveCount(0);
  await expect(settings.getByRole('slider', { name: 'Default reasoning effort', exact: true })).toHaveCount(0);
  await composer.keyboard.press('Escape');
  const openComposerPicker = async () => {
    await composer.locator('.new-task-panel').getByRole('button', { name: 'Agent settings', exact: true }).click();
    return composer.getByRole('dialog', { name: 'Agent settings', exact: true });
  };
  await composer.getByRole('textbox', { name: 'Describe the revision' }).fill('Revise the introduction.');
  const submit = async (model, agent = 'codex') => {
    const before = creates.length;
    await composer.getByRole('button', { name: 'Start task', exact: true }).click();
    await expect.poll(() => creates.length).toBe(before + 1);
    assert.equal(creates.at(-1).model, model);
    assert.equal(creates.at(-1).agent, agent);
    await expect(composer.getByRole('button', { name: 'Start task', exact: true })).toBeEnabled();
  };
  await submit('deep-model');
  // Explicit choices win; choosing the default model restores it.
  {
    const menu = await openComposerPicker();
    await menu.getByRole('tab', { name: 'Codex', exact: true }).click();
    await menu.getByRole('option', { name: 'Fast model · Codex', exact: true }).click();
    await composer.keyboard.press('Escape');
  }
  await expect(modelName).toHaveText('Fast model');
  await submit('fast-model');
  {
    const menu = await openComposerPicker();
    await menu.getByRole('tab', { name: 'Codex', exact: true }).click();
    await menu.getByRole('option', { name: 'Deep model · Codex', exact: true }).click();
    await composer.keyboard.press('Escape');
  }
  await expect(modelName).toHaveText('Deep model');
  await submit('deep-model');
  // A failed config read leaves the default unknown; picking the model labeled Default restored dynamic default tracking.
  defaults.runtime.models[1].isDefault = false;
  await composer.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(modelName).toHaveText('Default model');
  await composer.getByRole('textbox', { name: 'Describe the revision' }).fill('Revise the introduction.');
  {
    const unknown = await openComposerPicker();
    await expect(unknown.getByRole('option', { name: 'Default model · Codex', exact: true })).toHaveAttribute('aria-selected', 'true');
    // Enter with zero search matches must not submit the enclosing composer, and IME Escape must not close the picker.
    const createsBefore = creates.length;
    const searchInput = unknown.getByRole('combobox');
    await searchInput.fill('zzzz-no-such-model');
    await searchInput.press('Enter');
    assert.equal(creates.length, createsBefore, 'Enter with zero matches must not submit a task');
    await searchInput.evaluate(el => {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true, cancelable: true }));
    });
    await expect(unknown).toBeVisible();
    await searchInput.fill('');
    await composer.keyboard.press('Escape');
  }
  await submit('');
  // Every other agent uses the same resolution in the composer and
  // task creation, even when its default isn't the first catalog entry.
  for (const [agent, label, model, name] of [
    ['pi', 'Pi', 'custom/research', 'Research model'],
    ['claude', 'Claude', 'haiku', 'Haiku'], ['cursor', 'Cursor', 'auto', 'Auto'],
    ['kimi', 'Kimi', 'kimi/k3', 'K3'], ['copilot', 'Copilot', 'copilot-model', 'Copilot model'],
    ['grok', 'Grok', 'grok-model', 'Grok model'], ['qwen', 'Qwen', 'qwen-model', 'Qwen model'],
    ['deepseek', 'DeepSeek', 'deepseek-model', 'DeepSeek model'], ['opencode', 'OpenCode', 'opencode-model', 'OpenCode model'],
    ['antigravity', 'Antigravity', 'gemini-model', 'Gemini model'], ['glm', 'GLM', 'glm-model', 'GLM model'],
  ]) {
    const alternate = `other-${agent}`;
    defaults.runtimes[agent] = { connected: true, authenticated: true, account: null, error: null, models: [
      { id: alternate, name: 'Other model', isDefault: false, efforts: agent === 'opencode' ? ['medium', 'high', 'max'] : [], defaultEffort: null },
      { id: model, name, isDefault: true, efforts: [], defaultEffort: null },
    ] };
    await composer.evaluate(() => window.dispatchEvent(new Event('online')));
    {
      const menu = await openComposerPicker();
      await menu.getByRole('tab', { name: label, exact: true }).click();
      await menu.getByRole('option', { name: `${name} · ${label}`, exact: true }).click();
      await composer.keyboard.press('Escape');
    }
    await expect(modelName).toHaveText(name);
    await submit(model, agent);
    {
      const menu = await openComposerPicker();
      await menu.getByRole('tab', { name: label, exact: true }).click();
      await menu.getByRole('option', { name: `Other model · ${label}`, exact: true }).click();
      await composer.keyboard.press('Escape');
    }
    await expect(modelName).toHaveText('Other model');
    if (agent === 'opencode') {
      await composer.locator('.new-task-panel').getByRole('button', { name: 'Agent settings', exact: true }).click();
      const picker = composer.getByRole('dialog', { name: 'Agent settings', exact: true });
      const opencodeEffort = picker.getByRole('radiogroup', { name: 'Reasoning effort', exact: true });
      await effortOption(opencodeEffort, 'Max').click();
      await expect(effortOption(opencodeEffort, 'Max')).toHaveAttribute('aria-checked', 'true');
      fs.mkdirSync('test-results', { recursive: true });
      await composer.screenshot({ path: 'test-results/opencode-effort.png' });
      await composer.keyboard.press('Escape');
      await composer.reload();
      await expect(modelName).toHaveText('Other model');
      await expect(composer.locator('.new-task-panel .agent-picker-trigger')).toContainText('Max');
      await composer.getByRole('textbox', { name: 'Describe the revision' }).fill('Revise the introduction.');
    }
    await submit(alternate, agent);
    if (agent === 'opencode') assert.equal(creates.at(-1).effort, 'max', 'non-default OpenCode effort survives reload and task submission');
  }
  // Model preferences are independent; permissions belong to their agent.
  defaults.runtime.permissionOptions = [{ value: 'workspace', label: 'Workspace access', detail: 'Native approvals' }, { value: 'full', label: 'Full access', detail: 'Approve all tools' }];
  defaults.runtimes.claude = { ...defaults.runtime, models: [{ id: 'opus', name: 'Opus', isDefault: true, efforts: ['low', 'high'], defaultEffort: 'high' }] };
  await composer.evaluate(() => window.dispatchEvent(new Event('online')));
  const newSettings = composer.locator('.new-task-panel').getByRole('button', { name: 'Agent settings', exact: true });
  const picker = composer.getByRole('dialog', { name: 'Agent settings', exact: true });
  const effortGroup = picker.getByRole('radiogroup', { name: 'Reasoning effort', exact: true });
  const permTrigger = picker.locator('.task-permissions-trigger');
  const permMenu = picker.getByRole('menu', { name: 'Permissions', exact: true });
  const choosePermission = async label => {
    await permTrigger.click();
    await permMenu.getByRole('menuitemradio', { name: new RegExp(`^${label}`) }).click();
  };
  const pick = async name => {
    if (!await picker.isVisible()) await newSettings.click();
    await picker.getByRole('combobox').fill(name.split(' · ')[0]);
    await picker.getByRole('option', { name, exact: true }).last().click();
  };
  await pick('Deep model · Codex');
  await effortOption(effortGroup, 'Xhigh').click();
  const ultrafast = picker.getByRole('radio', { name: 'Ultrafast', exact: true });
  await ultrafast.click();
  await choosePermission('Full access');
  await pick('Fast model · Codex');
  await effortOption(effortGroup, 'Low').click();
  await pick('Opus · Claude');
  await expect(permTrigger).toContainText('Full access');
  await choosePermission('Workspace access');
  await effortOption(effortGroup, 'Low').click();
  await pick('Deep model · Codex');
  await expect(effortOption(effortGroup, 'Xhigh')).toHaveAttribute('aria-checked', 'true');
  await expect(ultrafast).toHaveAttribute('aria-checked', 'true');
  await expect(permTrigger).toContainText('Full access');
  await composer.keyboard.press('Escape');
  await composer.reload();
  await newSettings.click();
  await expect(effortOption(effortGroup, 'Xhigh')).toHaveAttribute('aria-checked', 'true');
  await expect(permTrigger).toContainText('Full access');
  // Star Deep model and Opus and verify shortcut switching inside the open popover.
  await picker.getByRole('combobox').fill('Deep model');
  await picker.locator('.model-row').first().getByRole('button', { name: 'Add Deep model to favorites', exact: true }).click();
  await picker.getByRole('combobox').fill('Opus');
  await picker.locator('.model-row').first().getByRole('button', { name: 'Add Opus to favorites', exact: true }).click();
  await picker.getByRole('combobox').fill('');
  await picker.getByRole('tab', { name: 'Favorites', exact: true }).click();
  await expect(picker.getByRole('option', { name: 'Deep model · Codex', exact: true })).toBeVisible();
  await expect(picker.getByRole('option', { name: 'Opus · Claude', exact: true })).toBeVisible();
  const modKey = process.platform === 'darwin' ? 'Meta' : 'Control';
  await picker.press(`${modKey}+2`);
  await expect(newSettings).toContainText('Opus');
  await picker.press(`${modKey}+1`);
  await expect(newSettings).toContainText('Deep model');
  await composer.screenshot({ path: 'test-results/model-preferences-desktop.png', animations: 'disabled' });
  await composer.keyboard.press('Escape');
  await composer.getByRole('textbox', { name: 'Describe the revision' }).fill('Use the remembered settings.');
  await submit('deep-model');
  assert.equal(creates.at(-1).effort, 'xhigh'); assert.equal(creates.at(-1).permissions, 'full'); assert.equal(creates.at(-1).serviceTier, 'ultrafast');
  await pick('Fast model · Codex');
  await expect(effortOption(effortGroup, 'Low')).toHaveAttribute('aria-checked', 'true');
  await pick('Opus · Claude');
  await expect(effortOption(effortGroup, 'Low')).toHaveAttribute('aria-checked', 'true');
  await expect(permTrigger).toContainText('Workspace access');
  // An explicit Model default remains distinct from an unconfigured model.
  await picker.getByRole('button', { name: 'Model default', exact: true }).click();
  await pick('Deep model · Codex');
  await pick('Opus · Claude');
  await expect(picker.getByRole('button', { name: 'Model default', exact: true })).toBeDisabled();
  await composer.keyboard.press('Escape');
  await composer.reload();
  await composer.getByRole('textbox', { name: 'Describe the revision' }).fill('Use the default effort.');
  await submit('opus', 'claude');
  assert.equal(creates.at(-1).effort, ''); assert.equal(creates.at(-1).permissions, 'workspace');
  // A removed permission option is preserved as unavailable and blocks submission until explicitly replaced.
  defaults.runtime.permissionOptions = defaults.runtime.permissionOptions.slice(0, 1);
  await composer.evaluate(() => window.dispatchEvent(new Event('online')));
  await pick('Deep model · Codex');
  await expect(permTrigger).toContainText('Full access');
  await expect(permTrigger).toHaveAttribute('data-unavailable', 'true');
  await composer.keyboard.press('Escape');
  const blockedCount = creates.length;
  await composer.getByRole('textbox', { name: 'Describe the revision' }).fill('Blocked by unavailable permission.');
  await composer.getByRole('button', { name: 'Start task', exact: true }).click();
  await expect(composer.getByRole('alert')).toHaveText('This agent does not support the selected permissions.');
  assert.equal(creates.length, blockedCount, 'unavailable saved permission must not submit');
  await newSettings.click();
  await choosePermission('Workspace access');
  await composer.keyboard.press('Escape');
  await submit('deep-model'); assert.equal(creates.at(-1).permissions, 'workspace');
  // Startup with missing permissionOptions must preserve saved supervised permissions instead of submitting workspace.
  const savedPermOptions = defaults.runtime.permissionOptions;
  delete defaults.runtime.permissionOptions;
  await composer.evaluate(() => {
    localStorage.setItem('papilot:permissions:codex', 'supervised');
    window.dispatchEvent(new Event('online'));
  });
  await submit('deep-model');
  assert.equal(creates.at(-1).permissions, 'supervised', 'missing runtime permissionOptions must preserve saved supervised preference');
  defaults.runtime.permissionOptions = [...savedPermOptions, { value: 'full', label: 'Full access', detail: 'Approve all tools' }];
  await composer.evaluate(() => window.dispatchEvent(new Event('online')));
  await newSettings.click();
  await choosePermission('Full access');
  await composer.keyboard.press('Escape');
  await composer.setViewportSize({ width: 390, height: 844 });
  await composer.emulateMedia({ colorScheme: 'dark' });
  await newSettings.click();
  await expect(permTrigger).toContainText('Full access');
  await expect(effortOption(effortGroup, 'Xhigh')).toHaveAttribute('aria-checked', 'true');
  await expect(ultrafast).toHaveAttribute('aria-checked', 'true');
  await composer.screenshot({ path: 'test-results/model-preferences-mobile-dark.png', animations: 'disabled' });
  // Short landscape viewport (568 x 320): model list stays visible and reachable instead of clipped below its container.
  await composer.keyboard.press('Escape');
  await expect(picker).toBeHidden();
  await composer.setViewportSize({ width: 568, height: 320 });
  await newSettings.click();
  await expect(picker).toBeVisible();
  const shortLayout = await picker.evaluate(el => {
    const panelRect = el.getBoundingClientRect();
    const listRect = el.querySelector('.model-list')?.getBoundingClientRect();
    if (!listRect) return null;
    const visibleTop = Math.max(panelRect.top, listRect.top);
    const visibleBottom = Math.min(panelRect.bottom, listRect.bottom);
    return { listTop: listRect.top, panelBottom: panelRect.bottom, visibleHeight: Math.max(0, visibleBottom - visibleTop) };
  });
  assert.ok(shortLayout && shortLayout.listTop < shortLayout.panelBottom && shortLayout.visibleHeight >= 40, `Expected visible model list on 568x320, got ${JSON.stringify(shortLayout)}`);
  await expect(picker).toBeVisible();
  await composer.screenshot({ path: 'test-results/model-preferences-short-landscape.png', animations: 'disabled' });
  assert.deepEqual(errors, []);
  await fresh.close();
  console.log('PASS: Configured defaults agree across composer, Settings and submitted models; explicit choices, reset and unknown defaults remain consistent');
} finally {
  releaseModel?.();
  releaseAgentSwitch?.();
  await browser.close(); await server.close();
}
