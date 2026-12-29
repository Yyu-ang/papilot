import { readyRequirements } from './required-tools-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { Codex } from '../src/server/codex.ts';
import { ClaudeAgent, GlmAgent } from '../src/server/agents.ts';
import { CursorAgent } from '../src/server/cursor.ts';
import { ACP_PROFILES } from '../src/server/acp.ts';
import { WORKBUDDY_PROFILE } from '../src/server/workbuddy.ts';
import { chromium, expect } from './playwright.mjs';

fs.mkdirSync('test-results', { recursive: true });
const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const origin = `http://127.0.0.1:${server.server.address().port}`;
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 900 } });
const page = await context.newPage(), errors = [];
// On desktop the chat's position menu fills the window with it or docks it beside the review.
async function placeChat(position) {
  await page.locator('.panel-group:has(#conversation-panel)').getByRole('button', { name: /^Panel position/ }).click();
  await page.getByRole('menuitemradio', { name: position, exact: true }).click();
  if (position === 'Fill the window') await expect(page.locator('.panel-layout')).toHaveAttribute('data-filled'); else await expect(page.locator('.panel-layout')).not.toHaveAttribute('data-filled');
}
page.on('pageerror', error => errors.push(error.message));
const task = { id: 'fixture-task', projectId: 'paper', agent: 'codex', permissions: 'workspace', name: 'p-task', title: 'Revise the introduction', instructions: 'Keep the meaning.', worktree: '/tmp/paper', threadId: 'thread', turnId: 'turn', model: null, effort: null, status: 'running', createdAt: 1, updatedAt: 1, feedbackCursor: 0, error: null, review: null };
const runtime = { permissionOptions: new Codex().permissionOptions(), connected: true, authenticated: true, account: null, error: null, models: [
  { id: 'fast-model', name: 'Fast model', isDefault: true, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
  { id: 'deep-model', name: 'Deep model', isDefault: false, efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', serviceTiers: ['priority'] },
] };
const snapshot = { version: 'test', csrf: 'test', projects: [{ id: 'paper', name: 'Paper', path: '/tmp/paper', createdAt: 1 }], tasks: [task], requests: [], runtime, runtimes: { codex: runtime, claude: { ...runtime, permissionOptions: Object.assign(new ClaudeAgent(undefined, undefined, undefined, 'linux'), { cli: '/fixture/claude' }).permissionOptions(), models: [{ id: 'opus', name: 'Opus', isDefault: true, efforts: ['low', 'high'], defaultEffort: 'high' }] } } };
snapshot.runtimes.kimi = { ...runtime, models: [{ id: 'kimi-k3', name: 'Kimi K3', isDefault: true, efforts: [] }], permissionOptions: [
  { value: 'workspace', label: 'Default', detail: 'Ask before tools' }, { value: 'plan', label: 'Plan', detail: 'Read-only planning' },
  { value: 'auto', label: 'Auto', detail: 'Approve safe operations' }, { value: 'full', label: 'YOLO', detail: 'Approve all tools' },
] };
const modelChanges = [], messages = [];
let modelFailure = false, holdModel, releaseModel;
let permissionFailure = false, holdPermission, releasePermission; const permissionChanges = [];
let holdState, releaseState, stateFailure = false, stateReads = 0, stateFailures = 0;
await context.addInitScript(() => {
  localStorage.setItem('papilot:task', 'fixture-task');
  localStorage.setItem('papilot:recent-models', JSON.stringify([{ agent: 'claude', model: 'opus' }]));
});
await page.route('**/api/**', async route => {
  const url = new URL(route.request().url()), json = data => route.fulfill({ json: data });
  if (url.pathname === '/api/runtime/requirements') return json(readyRequirements);
  if (url.pathname === '/api/note-alternatives') return route.fulfill({ json: { noteAlternatives: true, noteAlternativeRange: 'few' } });
  if (url.pathname.endsWith('/indirect-changes')) return json({ indirectChanges: false });
  if (url.pathname === '/api/task-center') return json({ tasks: [], active: 0 });
  if (url.pathname === '/api/state') {
    stateReads++;
    const captured = structuredClone(snapshot);
    if (stateFailure) { stateFailures++; return route.fulfill({ status: 503, json: { error: 'State unavailable.' } }); }
    if (holdState) await holdState;
    return json(captured);
  }
  if (url.pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
  if (url.pathname === '/api/updates') return json({ currentVersion: 'test', latestVersion: 'test', phase: 'idle', canUpdate: false });
  if (url.pathname.endsWith('/ai-review')) return json({ notes: [] });
  if (url.pathname.endsWith('/manuscript')) return json({ git: { files: [] }, annotations: [], build: { status: 'building', current: false } });
  if (url.pathname.endsWith('/files')) return json({ document: null, files: [] });
  if (url.pathname.endsWith('/skills')) return json({ skills: [] });
  if (url.pathname.endsWith('/items')) return json({ items: [] });
  if (url.pathname.endsWith('/note-results')) return json({ notes: [] });
  if (url.pathname.endsWith('/git')) return json({ files: [], branch: 'main', ahead: 0, behind: 0 });
  if (url.pathname.endsWith('/permissions')) {
    const body = route.request().postDataJSON(); permissionChanges.push(body);
    if (holdPermission) await holdPermission;
    if (permissionFailure) return route.fulfill({ status: 503, json: { error: 'Permission change failed.' } });
    Object.assign(task, body, { updatedAt: task.updatedAt + 1 }); return json(task);
  }
  if (url.pathname.endsWith('/model')) {
    const body = route.request().postDataJSON(); modelChanges.push(body);
    if (holdModel) await holdModel;
    if (modelFailure) return route.fulfill({ status: 503, json: { error: 'Model settings could not be saved.' } });
    Object.assign(task, body, { model: body.model || null, effort: body.effort || null, updatedAt: task.updatedAt + 1 });
    return json(task);
  }
  if (url.pathname.endsWith('/messages')) { messages.push({ body: route.request().postDataJSON(), effectivePermissions: task.permissions }); return json({ ok: true }); }
  throw new Error(`Unexpected fixture request: ${url.pathname}`);
});

try {
  await page.goto(origin);
  await placeChat('Fill the window');
  const trigger = page.locator('.activity-panel').getByRole('button', { name: 'Agent settings', exact: true });
  const menu = page.getByRole('dialog', { name: 'Agent settings', exact: true });
  const permTrigger = menu.locator('.task-permissions-trigger');
  const permMenu = menu.locator('.task-permissions-menu');
  const permOption = label => permMenu.getByRole('menuitemradio', { name: new RegExp(`^${label}`) });
  const workspace = permOption('Workspace access');
  const full = permOption('Full access');
  const open = async (button = trigger) => { if (!await menu.isVisible()) await button.click(); };
  const openPerms = async (button = trigger) => {
    await open(button);
    if (!await permMenu.isVisible()) await permTrigger.click();
  };
  const choose = async (option) => {
    await openPerms();
    await Promise.all([page.waitForResponse(response => response.url().endsWith('/permissions')), option.click()]);
    await expect(trigger).toBeEnabled();
    await open();
  };
  await expect(trigger).toHaveCount(1);
  await expect(trigger).toHaveAttribute('aria-description', /Workspace access/);
  await expect(trigger.locator('.agent-permission-label')).toHaveCount(0);
  await expect(page.getByRole('combobox', { name: 'Permissions', exact: true })).toHaveCount(0);
  await open();
  await expect(permTrigger).toBeDisabled();
  await expect(menu.getByRole('radiogroup', { name: 'Reasoning effort', exact: true })).toBeVisible();
  await expect(permTrigger).toContainText('Workspace access');
  await expect(menu.getByText('Pause to change', { exact: true })).toBeVisible();
  task.status = 'reviewing'; await page.reload(); await open();
  await expect(permTrigger).toBeEnabled();
  await expect(permTrigger).toContainText('Workspace access');
  await openPerms();
  await expect(workspace).toHaveAttribute('aria-checked', 'true');
  await page.screenshot({ animations: 'disabled', path: 'test-results/task-permissions-menu.png' });
  await choose(full);
  await expect(permTrigger).toContainText('Full access');
  await expect(trigger).toHaveAttribute('aria-description', /Full access/);
  assert.equal(task.permissions, 'full');
  assert.equal(await page.evaluate(() => localStorage.getItem('papilot:permissions:codex')), 'full');
  await page.screenshot({ animations: 'disabled', path: 'test-results/task-permissions-full.png' });
  await menu.press('Escape');
  await page.screenshot({ animations: 'disabled', path: 'test-results/task-permissions-collapsed.png' });
  await page.reload(); await open(); await expect(permTrigger).toContainText('Full access');
  await choose(workspace);
  await expect(permTrigger).toContainText('Workspace access');
  await expect(trigger).toHaveAttribute('aria-description', /Workspace access/);
  permissionFailure = true;
  await choose(full);
  await expect(page.getByText('Permission change failed.', { exact: true })).toBeVisible();
  await expect(permTrigger).toContainText('Workspace access');
  await expect(trigger).toHaveAttribute('aria-description', /Workspace access/);
  permissionFailure = false;
  assert.equal(await page.evaluate(() => localStorage.getItem('papilot:permissions:codex')), 'workspace', 'a failed permission save does not become a preference');
  // The save response confirms the mode even when the separate state refresh
  // is slow or fails. Both controls must agree before another message can send.
  for (const refreshMode of ['delayed', 'failed']) {
    const beforeReads = stateReads, beforeFailures = stateFailures, beforeChanges = permissionChanges.length;
    if (refreshMode === 'delayed') holdState = new Promise(resolve => { releaseState = resolve; });
    else stateFailure = true;
    await choose(full);
    await expect.poll(() => stateReads).toBeGreaterThan(beforeReads);
    if (stateFailure) await expect.poll(() => stateFailures).toBeGreaterThan(beforeFailures);
    await expect(permTrigger).toContainText('Full access');
    await expect(trigger).toHaveAttribute('aria-description', /Full access/);
    // A failed downgrade keeps the last confirmed Full mode in both places.
    permissionFailure = true;
    await choose(workspace);
    await expect(permTrigger).toContainText('Full access');
    await expect(trigger).toHaveAttribute('aria-description', /Full access/);
    permissionFailure = false;
    await choose(workspace);
    await expect(permTrigger).toContainText('Workspace access');
    await expect(trigger).toHaveAttribute('aria-description', /Workspace access/);
    assert.deepEqual(permissionChanges.slice(beforeChanges), [{ permissions: 'full' }, { permissions: 'workspace' }, { permissions: 'workspace' }]);
    await menu.press('Escape');
    await page.getByRole('textbox', { name: 'Instructions for Codex' }).fill(`Continue after a ${refreshMode} state refresh.`);
    const beforeMessages = messages.length;
    await page.getByRole('button', { name: 'Send instructions', exact: true }).click();
    await expect.poll(() => messages.length).toBe(beforeMessages + 1);
    assert.equal(messages.at(-1).effectivePermissions, 'workspace', 'sent messages must use the displayed permission mode');
    stateFailure = false; holdState = null; releaseState?.();
    await Promise.all([page.waitForResponse(response => response.url().endsWith('/state') && response.status() === 200), page.evaluate(() => window.dispatchEvent(new Event('online')))]);
    await expect(trigger).toHaveAttribute('aria-description', /Workspace access/);
    await open(); await expect(permTrigger).toContainText('Workspace access');
  }
  // Sending and model changes wait for a permission save; permission changes
  // also wait for the existing model-save queue.
  await menu.press('Escape');
  await page.getByRole('textbox', { name: 'Instructions for Codex' }).fill('Continue.');
  await openPerms();
  holdPermission = new Promise(resolve => { releasePermission = resolve; });
  await full.click();
  await expect(trigger).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Send instructions', exact: true })).toBeDisabled();
  releasePermission(); holdPermission = null;
  await expect(trigger).toBeEnabled(); await open(); await expect(permTrigger).toContainText('Full access');
  holdModel = new Promise(resolve => { releaseModel = resolve; });
  await menu.getByRole('option', { name: 'Deep model · Codex', exact: true }).last().click();
  await expect(permTrigger).toBeDisabled();
  releaseModel(); holdModel = null;
  await expect(permTrigger).toBeEnabled();
  await menu.press('Escape');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Chat', exact: true }).click();
  const taskTrigger = await trigger.boundingBox(), taskSend = await page.getByRole('button', { name: 'Send instructions', exact: true }).boundingBox();
  assert.ok(taskTrigger.x >= 0 && taskTrigger.x + taskTrigger.width <= taskSend.x, 'existing-task settings must not overlap send');
  await open(); await expect(permTrigger).toContainText('Full access');
  const taskMenu = await menu.boundingBox();
  assert.ok(taskMenu.x >= 0 && taskMenu.x + taskMenu.width <= 390 && taskMenu.y >= 0 && taskMenu.y + taskMenu.height <= 844);
  await page.screenshot({ animations: 'disabled', path: 'test-results/task-permissions-task-mobile.png' });
  await menu.press('Escape'); await page.setViewportSize({ width: 1440, height: 900 });
  task.agent = 'claude';
  await page.reload(); await openPerms();
  await expect(trigger).toHaveAttribute('aria-description', /Bypass permissions/);
  await expect(permOption('Sandboxed edits')).toBeVisible();
  await choose(permOption('Sandboxed edits'));
  await expect(trigger).toHaveAttribute('aria-description', /Sandboxed edits/);
  await openPerms();
  await expect(permMenu.locator('.task-permission-preview-detail')).toHaveText('Sandboxed; other requests denied');
  assert.equal(await permMenu.locator('.task-permission-preview-detail').evaluate(el => el.scrollWidth <= el.clientWidth), true, 'permission descriptions must not be truncated');
  await page.screenshot({ animations: 'disabled', path: 'test-results/task-permissions-claude.png' });
  // Escape closes the permission submenu first while keeping the parent picker open.
  await permMenu.press('Escape');
  await expect(permMenu).toBeHidden();
  await expect(menu).toBeVisible();
  // The backend platform controls the label, even in a browser on another OS.
  const sandboxedOptions = snapshot.runtimes.claude.permissionOptions;
  snapshot.runtimes.claude.permissionOptions = Object.assign(new ClaudeAgent(undefined, undefined, undefined, 'win32'), { cli: '/fixture/claude.exe' }).permissionOptions();
  await page.reload(); await openPerms();
  await expect(permOption('Accept edits')).toHaveAttribute('aria-checked', 'true');
  await expect(permOption('Sandboxed edits')).toHaveCount(0);
  await expect(trigger).toHaveAttribute('aria-description', /Accept edits/);
  await expect(permMenu.locator('.task-permission-preview-detail')).toHaveText('No sandbox; Other requests denied');
  await choose(permOption('Bypass permissions'));
  await choose(permOption('Accept edits'));
  assert.equal(task.permissions, 'workspace');
  await openPerms();
  await page.screenshot({ animations: 'disabled', path: 'test-results/task-permissions-claude-windows.png' });
  await menu.press('Escape'); await page.setViewportSize({ width: 390, height: 844 });
  await page.reload(); await page.getByRole('button', { name: 'Chat', exact: true }).click(); await openPerms();
  await expect(permMenu.locator('.task-permission-preview-detail')).toHaveText('No sandbox; Other requests denied');
  assert.equal(await permMenu.locator('.task-permission-preview-detail').evaluate(el => el.scrollWidth <= el.clientWidth), true);
  await page.screenshot({ animations: 'disabled', path: 'test-results/task-permissions-claude-windows-mobile.png' });
  await menu.press('Escape'); await page.setViewportSize({ width: 1440, height: 900 });
  snapshot.runtimes.claude.permissionOptions = sandboxedOptions;
  task.agent = 'glm'; snapshot.runtimes.glm = { ...runtime, permissionOptions: new GlmAgent(undefined, {}, 'linux').permissionOptions() };
  await page.reload(); await openPerms();
  await expect(permMenu.locator('.task-permission-preview-detail')).toHaveText('Sandboxed; exceptions need approval');
  task.agent = 'kimi'; task.model = null;
  await page.reload(); await openPerms();
  await expect(permMenu.getByRole('menuitemradio')).toHaveCount(4);
  await choose(permOption('Auto'));
  await expect(trigger).toHaveAttribute('aria-description', /Auto/);
  assert.equal(task.permissions, 'auto');
  await page.screenshot({ animations: 'disabled', path: 'test-results/task-permissions-kimi.png' });
  await menu.press('Escape');
  for (const viewport of [{ width: 390, height: 844 }, { width: 320, height: 568 }]) {
    await page.setViewportSize(viewport);
    await page.reload();
    await page.getByRole('button', { name: 'Chat', exact: true }).click();
    await openPerms();
    for (const item of await permMenu.getByRole('menuitemradio').all()) {
      const box = await item.boundingBox();
      assert.ok(box && box.x >= 0 && box.x + box.width <= viewport.width && box.y >= 0 && box.y + box.height <= viewport.height, 'all native modes must fit on mobile');
    }
    await choose(permOption('YOLO'));
    await expect(trigger).toHaveAttribute('aria-description', /YOLO/);
    await choose(permOption('Default'));
    await expect(trigger).toHaveAttribute('aria-description', /Default/);
    await page.screenshot({ animations: 'disabled', path: `test-results/task-permissions-kimi-${viewport.width}.png` });
    await menu.press('Escape');
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  task.agent = 'cursor'; snapshot.runtimes.cursor = { ...runtime, permissionOptions: new CursorAgent().permissionOptions() };
  await page.reload(); await open();
  await choose(permOption('Unrestricted'));
  await expect(trigger).toHaveAttribute('aria-description', /Unrestricted/);
  await choose(permOption('Sandbox'));
  await expect(trigger).toHaveAttribute('aria-description', /Sandbox/);
  task.agent = 'cursor'; snapshot.runtimes.cursor = { ...runtime, permissionOptions: [] };
  await page.reload(); await open(); await expect(permTrigger).toHaveCount(0);
  await expect(trigger).not.toHaveAttribute('aria-description', /Sandbox|Unrestricted/);
  task.agent = 'codex'; task.mode = 'review';
  await page.reload(); await open(); await expect(permTrigger).toHaveCount(0);
  await expect(trigger).not.toHaveAttribute('aria-description', /Workspace access|Full access/);
  delete task.mode; snapshot.tasks = [];
  await page.evaluate(() => localStorage.removeItem('papilot:task'));
  await page.reload();
  const fresh = page.locator('.new-task-panel').getByRole('button', { name: 'Agent settings', exact: true });
  await expect(fresh).toHaveCount(1);
  await expect(fresh).toHaveAttribute('aria-description', /Full access/);
  await open(fresh); await expect(permTrigger, 'new tasks restore the last successfully saved Codex permissions').toContainText('Full access');
  await expect(menu.getByRole('radiogroup', { name: 'Reasoning effort', exact: true })).toBeVisible();
  await expect(page.locator(':popover-open')).toHaveCount(1);
  await page.screenshot({ animations: 'disabled', path: 'test-results/task-permissions-new.png' });
  // Switching agents updates permissions inside the same open menu: agents with no saved preference default to Auto when offered.
  await page.evaluate(() => { localStorage.removeItem('papilot:permissions:kimi'); localStorage.removeItem('papilot:permissions:claude'); });
  await menu.getByRole('tab', { name: 'Kimi', exact: true }).click();
  await menu.getByRole('option', { name: 'Kimi K3 · Kimi', exact: true }).last().click();
  await expect(permTrigger).toContainText('Auto');
  await expect(fresh).toHaveAttribute('aria-description', /Auto/);
  await menu.getByRole('tab', { name: 'Claude', exact: true }).click();
  await menu.getByRole('option', { name: 'Opus · Claude', exact: true }).last().click();
  await expect(permTrigger).toContainText('Auto');
  await expect(fresh).toHaveAttribute('aria-description', /Auto/);
  await openPerms(fresh);
  await permOption('Sandboxed edits').click();
  await expect(fresh).toHaveAttribute('aria-description', /Sandboxed edits/);
  await openPerms(fresh);
  await permOption('Bypass permissions').click();
  await expect(permTrigger).toContainText('Bypass permissions');
  await expect(fresh).toHaveAttribute('aria-description', /Bypass permissions/);
  await openPerms(fresh);
  await expect(permOption('Full access')).toHaveCount(0);
  await permMenu.press('Escape');
  await menu.getByRole('tab', { name: 'Codex', exact: true }).click();
  await menu.getByRole('option', { name: 'Deep model · Codex', exact: true }).last().click();
  await expect(permTrigger).toContainText('Full access');
  await menu.press('Escape');
  const creates = [];
  await page.route('**/api/tasks', async route => {
    creates.push(route.request().postDataJSON());
    return route.fulfill({ status: 503, json: { error: 'Captured submission.' } });
  });
  await page.getByRole('textbox', { name: 'Describe the revision', exact: true }).fill('Inspect results over SSH.');
  await page.getByRole('button', { name: 'Start task', exact: true }).click();
  await expect.poll(() => creates.length).toBe(1);
  assert.equal(creates[0].permissions, 'full');
  for (const viewport of [{ width: 390, height: 844 }, { width: 320, height: 568 }]) {
    await page.setViewportSize(viewport);
    await expect(fresh).toBeVisible();
    const box = await fresh.boundingBox(), send = await page.getByRole('button', { name: 'Start task', exact: true }).boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= send.x, 'settings trigger must not overlap the send button');
    await open(fresh);
    const panel = await menu.boundingBox();
    assert.ok(panel.x >= 0 && panel.x + panel.width <= viewport.width && panel.y >= 0 && panel.y + panel.height <= viewport.height, 'all settings share one menu within the viewport');
    await openPerms(fresh);
    await workspace.click();
    await expect(permTrigger).toContainText('Workspace access');
    await expect(fresh).toHaveAttribute('aria-description', /Workspace access/);
    await permTrigger.focus();
    await permTrigger.press('ArrowUp');
    await expect(workspace).toBeFocused();
    await workspace.press('ArrowRight');
    await expect(permOption('Auto')).toBeFocused();
    await permOption('Auto').press('ArrowRight');
    await expect(full).toBeFocused();
    await full.press('Enter');
    await expect(permTrigger).toContainText('Full access');
    await page.screenshot({ animations: 'disabled', path: `test-results/task-permissions-mobile-${viewport.width}.png` });
    await menu.press('Escape');
    await expect(fresh).toHaveAttribute('aria-description', /Full access/);
    await page.screenshot({ animations: 'disabled', path: `test-results/task-permissions-collapsed-${viewport.width}.png` });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: 'dark' }); await open(fresh);
  await page.screenshot({ animations: 'disabled', path: 'test-results/task-permissions-dark.png' });
  // Use the adapters' actual descriptions: unknown runtime copy must not turn
  // into an empty tooltip, accessible description, or selected-mode hint.
  const profiles = [ACP_PROFILES.qoder, ACP_PROFILES.codebuddy, ACP_PROFILES.hermes, WORKBUDDY_PROFILE];
  for (const profile of profiles) snapshot.runtimes[profile.id] = { ...runtime, permissionOptions:
    Object.entries(profile.permissionModes).map(([mode, option]) => ({ ...option,
      value: mode === 'default' ? 'workspace' : option.value || (mode === 'yolo' ? 'full' : mode) })) };
  snapshot.tasks = [task];
  for (const [language, width, dark] of [['en', 1440, false], ['zh-CN', 390, true]]) {
    await page.evaluate(language => localStorage.setItem('papilot:language', language), language);
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ colorScheme: dark ? 'dark' : 'light' });
    for (const profile of profiles) {
      Object.assign(task, { agent: profile.id, model: null, effort: null, permissions: 'workspace' });
      await page.reload();
      if (width > 680) await placeChat('Fill the window');
      else await page.getByRole('button', { name: language === 'en' ? 'Chat' : '对话', exact: true }).click();
      const settings = page.locator('.activity-panel .agent-picker-trigger');
      const panel = page.locator('.activity-panel .agent-picker-panel');
      const pTrigger = panel.locator('.task-permissions-trigger');
      const pMenu = panel.locator('.task-permissions-menu');
      for (const option of snapshot.runtimes[profile.id].permissionOptions) {
        if (!await panel.isVisible()) await settings.click();
        if (!await pMenu.isVisible()) await pTrigger.click();
        const item = pMenu.locator(`[role="menuitemradio"][data-mode="${option.value}"]`);
        const description = await item.getAttribute('aria-description');
        assert.ok(description?.trim(), `${profile.name} ${option.label} needs an accessible description`);
        if (language !== 'en') assert.match(description, /[\u3400-\u9fff]/, 'Permission descriptions must be localized');
        await expect(item).toHaveAttribute('title', description);
        await item.focus();
        await expect(pMenu.locator('.task-permission-preview-detail')).toHaveText(description);
        assert.equal(await pMenu.locator('.task-permission-preview-detail').evaluate(element => element.scrollWidth <= element.clientWidth), true);
        if (await item.getAttribute('aria-checked') !== 'true') {
          await Promise.all([page.waitForResponse(response => response.url().endsWith('/permissions')), item.click()]);
          await expect(settings).toBeEnabled();
          if (!await panel.isVisible()) await settings.click();
          if (!await pMenu.isVisible()) await pTrigger.click();
        }
        await expect(item).toHaveAttribute('aria-checked', 'true');
        if (profile.id === 'codebuddy' && option.value === 'full') assert.match(description, language === 'en' ? /native rules still apply/ : /仍遵循原生规则/);
        if (profile.id === 'workbuddy' && option.value === 'plan') assert.match(description, language === 'en' ? /may write planning files/ : /可能写入计划文件/);
        await page.screenshot({ animations: 'disabled', path: `test-results/task-permissions-${profile.id}-${option.value}-${language}.png` });
      }
    }
  }
  assert.deepEqual(errors, []);
  console.log('PASS: shared agent menu, native permission options, busy/save locks, delayed/failed refresh consistency, persistence, error recovery, provider/review restrictions, creation, keyboard and narrow-screen layout.');
} catch (error) { await page.screenshot({ path: 'test-results/task-permissions-failure.png' }); throw error; }
finally { releaseState?.(); await browser.close(); await server.close(); }
