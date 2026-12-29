import { readyRequirements } from './required-tools-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium } from '../engine/node_modules/playwright/index.mjs';
const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const projects = [{ id: 'alpha', name: 'Alpha paper', path: '/papers/alpha', createdAt: 1 }, { id: 'beta', name: 'Beta paper', path: '/papers/beta', createdAt: 2 }];
const state = { version: '0.6.0', csrf: 'fixture', projects: structuredClone(projects), tasks: [], requests: [], runtime: { connected: true, authenticated: false, account: null, error: null, models: [] } };
const git = { branch: 'main', upstream: null, ahead: 0, behind: 0, files: [], head: null };
const requests = [], errors = [];
let releaseInitialState;
const initialState = new Promise(resolve => { releaseInitialState = resolve; });
fs.mkdirSync('test-results', { recursive: true });
async function checkSearchSpacing(page) {
  const gap = await page.locator('.sidebar').evaluate(sidebar => {
    const actions = sidebar.querySelector('.sidebar-actions');
    const above = actions.getClientRects().length ? actions : sidebar.querySelector('.sidebar-header');
    return sidebar.querySelector('.task-list-tools').getBoundingClientRect().top - above.getBoundingClientRect().bottom;
  });
  assert.equal(gap, 8, 'Task search keeps one gap below the visible divider, with or without paper navigation');
}
try {
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1280, height: 800 } });
  await context.route('**/api/**', route => {
    const url = new URL(route.request().url()), match = url.pathname.match(/^\/api\/projects\/([^/]+)\/(rename|path|remove)$/);
    if (match && route.request().method() === 'POST') {
      const [, id, action] = match, body = route.request().postDataJSON(), paper = state.projects.find(p => p.id === id);
      requests.push({ id, action, body });
      if (action === 'path' && body.path === '/missing') return route.fulfill({ status: 400, json: { error: 'Repository not found.' } });
      if (action === 'remove') state.projects = state.projects.filter(p => p.id !== id);
      else Object.assign(paper, body);
      return route.fulfill({ json: paper || { ok: true } });
    }
    if (url.pathname === '/api/runtime/requirements') return route.fulfill({ json: readyRequirements });
    if (url.pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
    if (url.pathname === '/api/state') return initialState.then(() => route.fulfill({ json: state }));
    if (url.pathname === '/api/updates') return route.fulfill({ json: { currentVersion: state.version, latestVersion: state.version, phase: 'idle' } });
    if (url.pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (url.pathname.endsWith('/skills')) return route.fulfill({ json: { skills: [] } });
    if (url.pathname.endsWith('/manuscript')) return route.fulfill({ json: { git, build: { status: 'failed', error: 'Fixture preview' }, annotations: [] } });
    if (url.pathname.endsWith('/git')) return route.fulfill({ json: git });
    return route.fulfill({ json: {} });
  });
  const page = await context.newPage(); page.on('pageerror', error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.server.address().port}`);
  await page.getByRole('searchbox', { name: 'Search tasks', exact: true }).waitFor();
  await checkSearchSpacing(page);
  releaseInitialState();
  const switcher = page.getByRole('button', { name: 'Document: Alpha paper', exact: true });
  await switcher.waitFor();
  assert.equal(await switcher.getAttribute('title'), null, 'Document switcher omits redundant native tooltip');
  const headerBorders = await page.locator('.sidebar').evaluate(sidebar => ({
    header: getComputedStyle(sidebar.querySelector('.sidebar-header')).borderBottomWidth,
    actions: getComputedStyle(sidebar.querySelector('.sidebar-actions')).borderBottomWidth,
  }));
  assert.deepEqual(headerBorders, { header: '0px', actions: '0px' }, 'Sidebar sections separate by spacing rather than horizontal rules');
  await checkSearchSpacing(page);
  async function edit(name) { await switcher.click(); await page.getByRole('menuitem', { name: `Edit ${name}`, exact: true }).click(); }
  await switcher.click(); await page.getByRole('menuitemradio', { name: 'Beta paper', exact: true }).waitFor();
  const menuBox = await page.locator('.paper-menu').boundingBox();
  assert.ok(menuBox && menuBox.width >= 260, `Paper menu keeps its full width despite compact trigger: ${JSON.stringify(menuBox)}`);
  assert.equal(await page.locator('.paper-menu [aria-haspopup="menu"]').count(), 0, 'Document edits have no submenu');
  await page.locator('.paper-menu').screenshot({ path: 'test-results/paper-menu.png', animations: 'disabled' });
  const betaEdit = page.getByRole('menuitem', { name: 'Edit Beta paper', exact: true });
  await betaEdit.focus(); await page.keyboard.press('Enter');
  let dialog = page.getByRole('dialog', { name: 'Edit document', exact: true }); await dialog.waitFor();
  const name = page.getByRole('textbox', { name: 'Document name', exact: true }), repo = page.getByRole('textbox', { name: 'Repository path', exact: true });
  assert.equal(await name.inputValue(), 'Beta paper'); assert.equal(await repo.inputValue(), '/papers/beta');
  await page.screenshot({ path: 'test-results/paper-edit.png', animations: 'disabled' });
  await name.fill('Cancelled'); await name.press('Escape');
  assert.equal(requests.length, 0); assert.ok(await switcher.evaluate(el => el === document.activeElement));
  await edit('Beta paper'); await name.fill('  Better   paper '); await name.press('Enter');
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(requests.at(-1), { id: 'beta', action: 'rename', body: { name: 'Better paper' } }); assert.ok(await switcher.isVisible());
  await edit('Better paper'); await name.fill('Relocated paper'); await repo.fill('/missing'); await repo.press('Enter');
  await page.getByRole('alert').filter({ hasText: 'Repository not found.' }).waitFor();
  assert.equal(state.projects.find(p => p.id === 'beta').path, '/papers/beta');
  assert.equal(state.projects.find(p => p.id === 'beta').name, 'Better paper');
  await repo.fill('/papers/relocated'); await repo.press('Enter'); await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(requests.at(-1), { id: 'beta', action: 'path', body: { name: 'Relocated paper', path: '/papers/relocated' } }); assert.ok(await switcher.isVisible());
  await page.setViewportSize({ width: 320, height: 640 }); await page.getByRole('button', { name: 'Show task list', exact: true }).click();
  await edit('Relocated paper'); await page.emulateMedia({ colorScheme: 'dark' });
  await page.screenshot({ path: 'test-results/paper-edit-mobile.png', animations: 'disabled' });
  const descriptionStyle = await dialog.getByText('LaTeX, Typst, or Markdown document', { exact: true }).evaluate(el => {
    const cs = getComputedStyle(el);
    const probe = document.createElement('span');
    probe.style.color = 'var(--text-2)';
    document.body.append(probe);
    const text2 = getComputedStyle(probe).color;
    probe.remove();
    return { color: cs.color, marginTop: cs.marginTop, text2 };
  });
  assert.equal(descriptionStyle.marginTop, '-4px', 'Modal description subtitle sits tightly under the title');
  assert.equal(descriptionStyle.color, descriptionStyle.text2, 'Modal description keeps readable --text-2 contrast in dark mode');
  const saveBounds = await dialog.getByRole('button', { name: 'Save', exact: true }).boundingBox(), removeBounds = await dialog.getByRole('button', { name: 'Remove document', exact: true }).boundingBox();
  assert.ok(Math.abs(saveBounds.y - removeBounds.y) < 2, 'Mobile editor actions fit in one row');
  // A software keyboard shrinking --viewport-height must keep the bottom sheet inside the visual viewport and scrollable.
  const shrunk = await page.evaluate(() => {
    document.documentElement.style.setProperty('--viewport-height', '200px');
    const modal = document.querySelector('.modal.paper-dialog');
    const title = modal.querySelector('h2').getBoundingClientRect();
    const box = modal.getBoundingClientRect();
    const row = modal.querySelector('.button-row');
    const wrap = getComputedStyle(row).flexWrap;
    const beforeScroll = modal.scrollTop;
    modal.scrollTop = 100;
    const afterScroll = modal.scrollTop;
    modal.scrollTop = 0;
    const { scrollHeight, clientHeight } = modal;
    document.documentElement.style.removeProperty('--viewport-height');
    return { top: box.top, bottom: box.bottom, titleTop: title.top, scrollHeight, clientHeight, scrolled: afterScroll > beforeScroll, wrap };
  });
  assert.ok(shrunk.top >= -0.5 && shrunk.bottom <= 201, `Bottom sheet stays inside keyboard-shrunk viewport: ${JSON.stringify(shrunk)}`);
  assert.ok(shrunk.titleTop >= -0.5 && shrunk.scrollHeight > shrunk.clientHeight && shrunk.scrolled, `Bottom sheet keeps heading reachable and scrolls internally: ${JSON.stringify(shrunk)}`);
  assert.equal(shrunk.wrap, 'wrap', 'Modal action rows wrap cleanly on narrow screens');
  // Three-action commit-style rows wrap cleanly inside 320px without clipping past the left edge.
  const wrappedButtons = await page.evaluate(() => {
    const modal = document.querySelector('.modal');
    const row = modal.querySelector('.button-row');
    const extra = document.createElement('button');
    extra.type = 'button'; extra.className = 'button secondary'; extra.textContent = 'Commit and push';
    row.insertBefore(extra, row.lastElementChild);
    const modalBox = modal.getBoundingClientRect();
    const boxes = Array.from(row.querySelectorAll('button')).map(btn => btn.getBoundingClientRect());
    extra.remove();
    return { modalLeft: modalBox.left, modalRight: modalBox.right, minLeft: Math.min(...boxes.map(b => b.left)), maxRight: Math.max(...boxes.map(b => b.right)) };
  });
  assert.ok(wrappedButtons.minLeft >= wrappedButtons.modalLeft - 0.5 && wrappedButtons.maxRight <= wrappedButtons.modalRight + 0.5, `Wrapped 3-button modal row must not clip horizontally: ${JSON.stringify(wrappedButtons)}`);
  await name.fill('Unsaved draft');
  await dialog.getByRole('button', { name: 'Remove document', exact: true }).click();
  const confirmation = page.getByRole('dialog', { name: 'Remove document?', exact: true }); await confirmation.waitFor();
  await confirmation.getByText('Files on disk, Git history and task worktrees will stay in place.').waitFor();
  assert.equal(await confirmation.getByRole('button', { name: 'Cancel', exact: true }).evaluate(el => el === document.activeElement), true);
  await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal(await name.inputValue(), 'Unsaved draft'); assert.equal(state.projects.length, 2);
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.setViewportSize({ width: 1280, height: 800 }); await page.emulateMedia({ colorScheme: 'light', forcedColors: 'active' });
  await switcher.focus();
  let focusedManuscript = false;
  for (let step = 0; step < 10; step++) {
    await page.keyboard.press('Tab');
    if (await page.locator('.manuscript-link').evaluate(el => el === document.activeElement)) { focusedManuscript = true; break; }
  }
  assert.equal(focusedManuscript, true, 'Keyboard Tab reaches active Manuscript item within 10 stops');
  const forcedFocus = await page.locator('.manuscript-link').evaluate(el => {
    const cs = getComputedStyle(el);
    return { borderStyle: cs.borderTopStyle, outlineStyle: cs.outlineStyle, outlineWidth: cs.outlineWidth, focusVisible: el.matches(':focus-visible') };
  });
  assert.equal(forcedFocus.focusVisible, true, 'Keyboard Tab reaches active Manuscript item with :focus-visible');
  assert.equal(forcedFocus.borderStyle, 'solid', 'Active sidebar item uses border in forced-colors mode');
  assert.ok(forcedFocus.outlineStyle !== 'none' && forcedFocus.outlineWidth !== '1px', `Forced-colors focus ring remains distinct from selection border: ${JSON.stringify(forcedFocus)}`);
  await page.emulateMedia({ colorScheme: 'light', forcedColors: 'none' });
  await edit('Relocated paper'); await dialog.getByRole('button', { name: 'Remove document', exact: true }).click();
  await confirmation.getByRole('button', { name: 'Remove from Papilot', exact: true }).click(); await confirmation.waitFor({ state: 'hidden' });
  assert.deepEqual(state.projects.map(p => p.id), ['alpha']); assert.ok(await switcher.isVisible());
  await edit('Alpha paper'); await dialog.getByRole('button', { name: 'Remove document', exact: true }).click();
  await confirmation.getByRole('button', { name: 'Remove from Papilot', exact: true }).click(); await confirmation.waitFor({ state: 'hidden' });
  await page.getByRole('heading', { name: 'Add your first document', exact: true }).waitFor();
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme });
    for (const width of [1280, 390, 320]) {
      await page.setViewportSize({ width, height: 800 });
      if (width < 680) await page.getByRole('button', { name: 'Show task list', exact: true }).click();
      await checkSearchSpacing(page);
      await page.screenshot({ path: `test-results/task-search-empty-${width}-${colorScheme}.png`, animations: 'disabled' });
      if (width < 680) await page.getByRole('button', { name: 'Hide task list', exact: true }).click();
    }
  }
  await page.setViewportSize({ width: 1280, height: 800 }); await page.emulateMedia({ colorScheme: 'light' });
  state.projects = structuredClone(projects);
  await page.reload(); await edit('Beta paper');
  assert.equal(await name.isEnabled(), true); assert.equal(await repo.isEnabled(), true);
  assert.equal(await dialog.getByRole('button', { name: 'Remove document', exact: true }).count(), 1);
  assert.deepEqual(errors, []);
  console.log('PASS: Pencil opens one paper editor, both fields save together, failed saves are atomic, removal stays in the dialog, mobile and controls after reload');
} finally { releaseInitialState(); await browser.close(); await server.close(); }
