// The LaTeX source editor in a window of its own, through the browser,
// against a real Papilot server, Git and LaTeX: it moves out with its draft
// and undo history, saves and compiles from there, follows the theme, and
// comes back to its tab when the window closes. Only the agents are inert;
// the repository, state and browser profile are disposable.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chromium, expect } from './playwright.mjs';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-source-popout-'));
process.env.PAPILOT_DATA = path.join(temp, 'data');
delete process.env.PAPILOT_DESKTOP;
const [{ Store }, { Workspace }, { Manuscripts }, { buildApp, gitQueue }, { Updates }, { AGENT_IDS }] = await Promise.all([
  import('../src/server/store.ts'), import('../src/server/workspace.ts'), import('../src/server/manuscript.ts'),
  import('../src/server/app.ts'), import('../src/server/updates.ts'), import('../src/shared.ts'),
]);
class InertAgent extends EventEmitter { ready = false; close() {} }
const root = path.join(temp, 'paper'), intro = path.join(root, 'intro.tex');
const git = (...args) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
fs.mkdirSync(root, { recursive: true });
fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\n\\begin{document}\n\\input{intro}\n\\end{document}\n');
fs.writeFileSync(intro, 'A paragraph about pelicans.\nPelicans glide over the water.\n');
git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost');
git('add', '.'); git('commit', '-qm', 'Paper');

fs.mkdirSync(process.env.PAPILOT_DATA, { recursive: true });
const store = new Store(path.join(process.env.PAPILOT_DATA, 'state.sqlite3')), manuscripts = new Manuscripts();
const noReview = async () => { throw new Error('No review engine in this check'); };
const workspace = new Workspace(store, new InertAgent(), noReview, Object.fromEntries(AGENT_IDS.filter(id => id !== 'codex').map(id => [id, new InertAgent()])));
store.saveProject({ id: 'paper', name: 'Pelican paper', path: root, createdAt: Date.now() });
const listener = { kind: 'local', port: 0, publicOrigin: '', owner: '' };
const updates = new Updates({ root: process.cwd(), data: process.env.PAPILOT_DATA, version: '0.9.2', port: 0, supported: false, busy: () => false, shutdown() {}, latest: async () => '0.9.2' });
const server = await buildApp({ precompileIdleMs: 600_000, store, workspace, manuscripts, listener, csrf: 'source-popout-test', serialGit: gitQueue(), dist: path.resolve('dist'), version: '0.9.2', connectReview: noReview, updates });
await server.listen({ host: '127.0.0.1', port: 0 }); listener.port = server.server.address().port;
const origin = `http://127.0.0.1:${listener.port}`;
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1280, height: 900 } });
const page = await context.newPage();
page.setDefaultTimeout(20000);
const errors = [];
const watch = target => {
  target.on('pageerror', error => errors.push(error.message));
  target.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
};
watch(page);
page.on('response', response => { if (response.status() >= 500) errors.push(`${response.status()} ${response.url()}`); });
fs.mkdirSync('test-results', { recursive: true });
const settle = async () => {
  let result;
  await expect.poll(async () => { result = await manuscripts.state('paper', root); return result.build.status; }, { timeout: 90000 }).not.toBe('building');
  return result.build;
};
const lines = editor => editor.evaluate(content => [...content.querySelectorAll('.cm-line')].map(line => line.textContent).join('\n'));
let popup, releasePoll, releaseFailPoll, releaseSave;

try {
  assert.equal((await settle()).status, 'ready');
  await page.addInitScript(() => { localStorage.setItem('papilot:project', 'paper'); localStorage.setItem('papilot:language', 'en'); });
  await page.goto(origin);
  await expect(page.locator('.pdf-view .textLayer span', { hasText: 'pelicans' }).first()).toBeVisible({ timeout: 60000 });

  const fileMenu = page.locator('.sidebar').getByRole('button', { name: /^Files/ });
  await fileMenu.click();
  await page.getByRole('list', { name: 'Repository files' }).getByRole('button', { name: 'intro.tex', exact: true }).click();
  const tabs = page.getByRole('tablist', { name: 'Side panels' });
  const field = page.locator('.source-panel').getByRole('textbox', { name: 'Edit source' });
  await expect(field).toContainText('Pelicans glide');
  // A draft with an undo step, made in this window.
  await field.locator('.cm-line', { hasText: 'Pelicans glide' }).click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(' Herons wade.');
  await expect(tabs.locator('.panel-tab-close[data-dirty]')).toBeVisible();

  const popOut = tabs.getByRole('button', { name: 'Open in a new window', exact: true });
  // A browser that refuses the window gets a word about it, not silence.
  await page.evaluate(() => { window.realOpen = window.open; window.open = () => null; });
  await popOut.click();
  await expect(page.locator('.source-panel').getByRole('alert')).toHaveText('Allow pop-ups for Papilot to open a window.');
  await page.evaluate(() => { window.open = window.realOpen; });

  // Opening it in a window moves the editor there, with its draft.
  [popup] = await Promise.all([page.waitForEvent('popup'), popOut.click()]);
  watch(popup);
  await popup.setViewportSize({ width: 820, height: 700 });
  const away = page.locator('.source-panel-away');
  await expect(away).toContainText('This file is open in a separate window.');
  await expect(popOut, 'an editor in a window has no pop-out button').toHaveCount(0);
  const outField = popup.getByRole('textbox', { name: 'Edit source' });
  await expect(outField).toContainText('Herons wade.');
  await expect(popup.locator('.popout-source-file')).toHaveText('intro.tex');
  await expect.poll(() => popup.title()).toBe('• intro.tex — Papilot');
  // The workspace's stylesheets apply there.
  assert.notEqual(await popup.locator('.popout-root').evaluate(element => getComputedStyle(element).position), 'static');
  await expect(outField, 'the editor keeps the focus where it went').toBeFocused();
  await popup.screenshot({ path: 'test-results/source-popout-window.png' });
  await page.screenshot({ path: 'test-results/source-popout-away.png' });

  // Its undo history came along.
  await popup.keyboard.press('ControlOrMeta+z');
  await expect(outField).not.toContainText('Herons wade.');
  await popup.keyboard.press('ControlOrMeta+Shift+z');
  await expect(outField).toContainText('Herons wade.');

  // It saves and compiles from the window; the main tab follows.
  await outField.click();
  await popup.keyboard.press('ControlOrMeta+s');
  await expect.poll(() => fs.readFileSync(intro, 'utf8')).toContain('Pelicans glide over the water. Herons wade.');
  await expect(tabs.locator('.panel-tab-close[data-dirty]'), 'a saved file has no dot').toHaveCount(0);
  await expect.poll(() => popup.title()).toBe('intro.tex — Papilot');
  assert.equal((await settle()).status, 'ready');
  await expect(page.locator('.pdf-view .textLayer span', { hasText: 'Herons' }).first()).toBeVisible({ timeout: 60000 });

  // Escape in the window leaves it open.
  await outField.click();
  await popup.keyboard.press('Escape');
  await expect(away).toBeVisible();

  // The window follows the workspace's theme.
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect.poll(() => popup.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
  const background = () => popup.locator('.popout-root').evaluate(element => getComputedStyle(element).backgroundColor);
  assert.equal(await background(), await page.locator('.panel-group').first().evaluate(element => getComputedStyle(element).backgroundColor));
  assert.notEqual(await background(), 'rgb(255, 255, 255)');
  await popup.screenshot({ path: 'test-results/source-popout-dark.png' });
  await page.emulateMedia({ colorScheme: 'light' });
  await expect.poll(background).toBe('rgb(255, 255, 255)');

  // Moving the main window to Library or Version Management keeps the popped-out
  // editor alive with its live CodeMirror instance and undo history.
  await page.locator('.sidebar .library-link').click();
  await expect(page.locator('.library-page')).toBeVisible();
  assert.equal(popup.isClosed(), false);
  await expect(outField).toContainText('Herons wade.');
  await page.locator('.sidebar .git-link').click();
  await expect(page.getByRole('region', { name: 'Version Management', exact: true })).toBeVisible();
  assert.equal(popup.isClosed(), false);
  await outField.click();
  await popup.keyboard.press('ControlOrMeta+End');
  await popup.keyboard.insertText(' Terns wheel.');
  await expect(outField).toContainText('Terns wheel.');
  await popup.keyboard.press('ControlOrMeta+z');
  await expect(outField).not.toContainText('Terns wheel.');
  await popup.keyboard.press('ControlOrMeta+Shift+z');
  await expect(outField).toContainText('Terns wheel.');
  await popup.screenshot({ path: 'test-results/source-popout-window-on-git.png' });
  await page.screenshot({ path: 'test-results/source-popout-main-on-git.png' });

  // Moving it back from Version Management returns the main window to the
  // manuscript source tab and keeps the editor and its history.
  await popup.locator('.popout-source-header').getByRole('button', { name: 'Move back to the main window' }).click();
  await expect.poll(() => popup.isClosed()).toBe(true);
  await expect(away).toHaveCount(0);
  await expect(field).toContainText('Terns wheel.');
  await expect(field).toBeFocused();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(field).not.toContainText('Terns wheel.');
  await expect(field).toContainText('Herons wade.');
  await page.keyboard.insertText(' Egrets.');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(field).not.toContainText('Egrets.');
  await expect(field).toContainText('Herons wade.');

  // Closing the window from its frame while the main window is on Library
  // keeps the unsaved draft when returning to the manuscript.
  [popup] = await Promise.all([page.waitForEvent('popup'), popOut.click()]);
  watch(popup);
  const popField = popup.getByRole('textbox', { name: 'Edit source' });
  await expect(popField).toContainText('Herons wade.');
  await page.locator('.sidebar .library-link').click();
  await expect(page.locator('.library-page')).toBeVisible();
  await popField.click();
  await popup.keyboard.press('ControlOrMeta+End');
  await popup.keyboard.insertText(' Gulls soar.');
  await popup.close();
  await page.locator('.sidebar .manuscript-link').click();
  await expect(away).toHaveCount(0);
  await expect(field).toContainText('Gulls soar.');
  await field.focus();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(field).not.toContainText('Gulls soar.');
  assert.equal(await lines(field), 'A paragraph about pelicans.\nPelicans glide over the water. Herons wade.\n');

  // A phone has no windows to spare.
  await page.setViewportSize({ width: 390, height: 800 });
  await expect(field).toBeVisible();
  await expect(popOut).toBeHidden();
  await page.setViewportSize({ width: 1280, height: 900 });

  // From its group's own window, the tab offers no further window: the
  // group is already on its own.
  const [panelWindow] = await Promise.all([page.waitForEvent('popup'), (async () => {
    await page.locator('.panel-group:has([data-tab="new"])').getByRole('button', { name: /^Panel position/ }).click();
    await page.getByRole('menuitemradio', { name: 'Open in a new window', exact: true }).click();
  })()]);
  watch(panelWindow);
  await expect(panelWindow.getByRole('tab', { name: 'intro.tex' })).toBeVisible();
  await expect(panelWindow.locator('.panel-tab-action')).toHaveCount(0);
  await panelWindow.close();
  await expect(page.locator('.panel-group:has([data-tab="new"])')).toBeVisible();
  await expect(popOut).toBeVisible();

  // Closing the tab while the editor is out closes the window.
  [popup] = await Promise.all([page.waitForEvent('popup'), popOut.click()]);
  watch(popup);
  await expect(popup.getByRole('textbox', { name: 'Edit source' })).toBeVisible();
  await tabs.locator('.panel-tab-close').click();
  await expect.poll(() => popup.isClosed()).toBe(true);
  await expect(tabs.getByRole('tab', { name: 'intro.tex' })).toHaveCount(0);

  // Opening a source file for the first time inside an already popped-out panel
  // binds CodeMirror to the pop-out window's document (focus and editing work).
  const [freshPanel] = await Promise.all([page.waitForEvent('popup'), (async () => {
    await page.locator('.panel-group:has([data-tab="new"])').getByRole('button', { name: /^Panel position/ }).click();
    await page.getByRole('menuitemradio', { name: 'Open in a new window', exact: true }).click();
  })()]);
  watch(freshPanel);
  await fileMenu.click();
  await page.getByRole('list', { name: 'Repository files' }).getByRole('button', { name: 'intro.tex', exact: true }).click();
  const panelField = freshPanel.locator('.source-panel').getByRole('textbox', { name: 'Edit source' });
  await expect(panelField).toContainText('Herons wade.');
  await panelField.click();
  await expect(freshPanel.locator('.source-panel .cm-editor')).toHaveClass(/cm-focused/);
  // Typing in a panel-dock pop-out and closing it immediately keeps the dirty state.
  await freshPanel.keyboard.press('End');
  await freshPanel.keyboard.insertText(' Cranes call.');
  await freshPanel.close();
  await expect(page.locator('.panel-group:has([data-tab="new"])')).toBeVisible();
  await expect(tabs.locator('.panel-tab-close[data-dirty]')).toBeVisible();
  await expect(field).toContainText('Cranes call.');

  // Two-tab draft persistence: reloading or closing an untouched second tab
  // must not delete another tab's unsaved draft, while intentional undo still clears it.
  await field.focus();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(field).not.toContainText('Cranes call.');
  await expect(tabs.locator('.panel-tab-close[data-dirty]')).toHaveCount(0);
  const secondTab = await context.newPage();
  watch(secondTab);
  try {
    await secondTab.goto(origin);
    await expect(secondTab.locator('.pdf-view .textLayer span', { hasText: 'Herons' }).first()).toBeVisible({ timeout: 60000 });
    await secondTab.locator('.sidebar').getByRole('button', { name: /^Files/ }).click();
    await secondTab.getByRole('list', { name: 'Repository files' }).getByRole('button', { name: 'intro.tex', exact: true }).click();
    await expect(secondTab.locator('.source-panel').getByRole('textbox', { name: 'Edit source' })).toContainText('Herons wade.');

    await field.click();
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.insertText(' TwoTabDraft.');
    await expect.poll(() => page.evaluate(() => localStorage.getItem('papilot:source-draft:paper:intro.tex'))).toContain('TwoTabDraft.');
    await page.reload();
    await expect(page.locator('.pdf-view .textLayer span', { hasText: 'Herons' }).first()).toBeVisible({ timeout: 60000 });
    await fileMenu.click();
    await page.getByRole('list', { name: 'Repository files' }).getByRole('button', { name: 'intro.tex', exact: true }).click();
    await expect(field).toContainText('TwoTabDraft.');

    // Reloading and closing the untouched second tab must keep the shared draft intact.
    await secondTab.reload();
    await expect(secondTab.locator('.pdf-view .textLayer span', { hasText: 'Herons' }).first()).toBeVisible({ timeout: 60000 });
    assert.match(await page.evaluate(() => localStorage.getItem('papilot:source-draft:paper:intro.tex') || ''), /TwoTabDraft\./);
  } finally {
    await secondTab.close();
  }
  await page.reload();
  await expect(page.locator('.pdf-view .textLayer span', { hasText: 'Herons' }).first()).toBeVisible({ timeout: 60000 });
  await fileMenu.click();
  await page.getByRole('list', { name: 'Repository files' }).getByRole('button', { name: 'intro.tex', exact: true }).click();
  await expect(field).toContainText('TwoTabDraft.');
  // Intentional undo back to the saved file clears the draft even on immediate reload.
  await field.focus();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(field).not.toContainText('TwoTabDraft.');
  await page.reload();
  await expect(page.locator('.pdf-view .textLayer span', { hasText: 'Herons' }).first()).toBeVisible({ timeout: 60000 });
  assert.equal(await page.evaluate(() => localStorage.getItem('papilot:source-draft:paper:intro.tex')), null);

  // Typing again before the new keystroke's rAF must cancel the previous
  // debounce timer so stale text cannot overwrite or clear draftPending.
  await fileMenu.click();
  await page.getByRole('list', { name: 'Repository files' }).getByRole('button', { name: 'intro.tex', exact: true }).click();
  await expect(field).toContainText('Herons wade.');
  await field.click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.insertText(' FirstDraft.');
  await expect(tabs.locator('.panel-tab-close[data-dirty]')).toBeVisible();
  assert.equal(await page.evaluate(() => localStorage.getItem('papilot:source-draft:paper:intro.tex')), null);
  await page.evaluate(() => {
    window.__realRAF = window.requestAnimationFrame.bind(window);
    window.__realCAF = window.cancelAnimationFrame.bind(window);
    window.__heldRAF = new Map();
    let nextId = 1;
    window.requestAnimationFrame = callback => {
      const id = nextId++;
      window.__heldRAF.set(id, callback);
      return id;
    };
    window.cancelAnimationFrame = id => {
      window.__heldRAF.delete(id);
      window.__realCAF(id);
    };
  });
  await page.keyboard.insertText(' SecondDraft.');
  await page.waitForTimeout(500);
  assert.equal(
    await page.evaluate(() => localStorage.getItem('papilot:source-draft:paper:intro.tex')),
    null,
    'previous debounce timer must be cancelled on new keystroke before rAF',
  );
  await page.evaluate(() => {
    const callbacks = [...window.__heldRAF.values()];
    window.__heldRAF.clear();
    window.requestAnimationFrame = window.__realRAF;
    window.cancelAnimationFrame = window.__realCAF;
    for (const callback of callbacks) window.requestAnimationFrame(callback);
  });
  await expect.poll(() => page.evaluate(() => localStorage.getItem('papilot:source-draft:paper:intro.tex'))).toContain('SecondDraft.');
  await page.reload();
  await expect(page.locator('.pdf-view .textLayer span', { hasText: 'Herons' }).first()).toBeVisible({ timeout: 60000 });
  await fileMenu.click();
  await page.getByRole('list', { name: 'Repository files' }).getByRole('button', { name: 'intro.tex', exact: true }).click();
  await expect(field).toContainText('SecondDraft.');
  await field.focus();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(field).not.toContainText('SecondDraft.');
  await page.reload();
  await expect(page.locator('.pdf-view .textLayer span', { hasText: 'Herons' }).first()).toBeVisible({ timeout: 60000 });
  assert.equal(await page.evaluate(() => localStorage.getItem('papilot:source-draft:paper:intro.tex')), null);

  // Reverting externally to a previously failed tree (A -> B -> A) must still
  // recognize the fresh failureId and stop fast manuscript polling on Library.
  const treeA = 'A paragraph about pelicans.\n\\input{missing-tree-a}\n';
  const treeB = 'A paragraph about pelicans.\n\\input{missing-tree-b}\n';
  fs.writeFileSync(intro, treeA);
  await manuscripts.written('paper', root);
  const failedA = await settle();
  assert.equal(failedA.status, 'failed');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('.manuscript-note.error.brief')).toBeVisible({ timeout: 30000 });
  await fileMenu.click();
  await page.getByRole('list', { name: 'Repository files' }).getByRole('button', { name: 'intro.tex', exact: true }).click();
  await expect(field).toContainText('missing-tree-a');
  [popup] = await Promise.all([page.waitForEvent('popup'), popOut.click()]);
  watch(popup);
  const popEditor = popup.getByRole('textbox', { name: 'Edit source' });
  await expect(popEditor).toContainText('missing-tree-a');
  await page.locator('.sidebar .library-link').click();
  await expect(page.locator('.library-page')).toBeVisible();

  const pollGate = new Promise(resolve => { releasePoll = resolve; });
  const manuscriptPollRoute = url => url.pathname === '/api/projects/paper/manuscript';
  let heldPoll = false;
  await page.route(manuscriptPollRoute, async route => {
    if (route.request().method() === 'GET') {
      heldPoll = true;
      await pollGate;
    }
    await route.continue();
  });
  await popEditor.click();
  await popup.keyboard.press('ControlOrMeta+a');
  await popup.keyboard.insertText(treeB);
  await popup.keyboard.press('ControlOrMeta+s');
  await expect.poll(() => fs.readFileSync(intro, 'utf8')).toContain('missing-tree-b');
  await expect.poll(() => heldPoll).toBe(true);
  fs.writeFileSync(intro, treeA);
  await manuscripts.written('paper', root);
  let revertedA;
  await expect.poll(async () => {
    const state = await manuscripts.state('paper', root);
    revertedA = state.build;
    return state.build.status === 'failed' && state.build.tree === failedA.tree && state.build.failureId !== failedA.failureId;
  }, { timeout: 90000 }).toBe(true);
  assert.equal(revertedA.tree, failedA.tree);
  assert.notEqual(revertedA.failureId, failedA.failureId);
  const pollResponse = page.waitForResponse(response => response.request().method() === 'GET' && new URL(response.url()).pathname === '/api/projects/paper/manuscript');
  releasePoll();
  await pollResponse;
  await page.unroute(manuscriptPollRoute);
  await expect(popup.locator('.source-panel-problems')).toBeVisible({ timeout: 30000 });
  let extraPolls = 0;
  const countPolls = request => {
    if (request.method() === 'GET' && new URL(request.url()).pathname === '/api/projects/paper/manuscript') extraPolls++;
  };
  page.on('request', countPolls);
  await page.waitForTimeout(3500);
  page.off('request', countPolls);
  assert.equal(extraPolls, 0, `fast polling should stop after reverted tree A fails with a new failureId, saw ${extraPolls} polls`);
  await popup.close();

  // If tree A is building when the user saves B, and A fails before B's save
  // response resolves, A's failure must not falsely mark B as failed.
  await page.locator('.sidebar .manuscript-link').click();
  const treeReady0 = 'A paragraph about pelicans.\nPelicans glide over the water.\n';
  const treeFailInFlight = 'A paragraph about pelicans.\n\\input{missing-in-flight-a}\n';
  const treeGoodB = 'A paragraph about pelicans.\nOspreys dive cleanly.\n';
  fs.writeFileSync(intro, treeReady0);
  await manuscripts.written('paper', root);
  assert.equal((await settle()).status, 'ready');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('.manuscript-note.error.brief')).toHaveCount(0, { timeout: 30000 });
  await expect(field).toContainText('Pelicans glide over the water.');

  const failPollGate = new Promise(resolve => { releaseFailPoll = resolve; });
  let blockFailPoll = true;
  const pendingFailPolls = new Set();
  await page.route(manuscriptPollRoute, async route => {
    if (route.request().method() === 'GET') {
      const work = (async () => {
        const response = await route.fetch();
        const body = await response.json().catch(() => null);
        if (blockFailPoll && body?.build?.status === 'failed') await failPollGate;
        await route.fulfill({ response });
      })();
      pendingFailPolls.add(work);
      try { await work; } finally { pendingFailPolls.delete(work); }
      return;
    }
    await route.continue();
  });
  await field.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText(treeFailInFlight);
  await page.keyboard.press('ControlOrMeta+s');
  await expect.poll(() => fs.readFileSync(intro, 'utf8')).toContain('missing-in-flight-a');
  await expect(tabs.locator('.panel-tab-close[data-dirty]')).toHaveCount(0);

  const saveRoute = url => url.pathname === '/api/projects/paper/manuscript/source';
  const saveGate = new Promise(resolve => { releaseSave = resolve; });
  let heldSave = false;
  await page.route(saveRoute, async route => {
    if (route.request().method() === 'POST') {
      heldSave = true;
      await saveGate;
    }
    await route.continue();
  });
  await field.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText(treeGoodB);
  await page.keyboard.press('ControlOrMeta+s');
  await expect.poll(() => heldSave).toBe(true);

  blockFailPoll = false;
  releaseFailPoll();
  await Promise.all([...pendingFailPolls]);
  await page.unroute(manuscriptPollRoute);
  assert.equal((await settle()).status, 'failed');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('.manuscript-note.error.brief')).toBeVisible({ timeout: 30000 });

  const saveResponse = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/projects/paper/manuscript/source');
  releaseSave();
  await saveResponse;
  await page.unroute(saveRoute);
  await expect.poll(() => fs.readFileSync(intro, 'utf8')).toContain('Ospreys dive cleanly.');
  await expect(page.locator('.pdf-view .textLayer span', { hasText: 'Ospreys' }).first()).toBeVisible({ timeout: 60000 });
  await expect(page.locator('.manuscript-note.error.brief')).toHaveCount(0, { timeout: 30000 });
  await expect(page.locator('.source-panel-problems'), 'A failing before save(B) resolves must not mark B as failed').toHaveCount(0);

  assert.deepEqual(errors, []);
  console.log('PASS: the source editor opens in a window of its own with its draft and history, saves and compiles from there, follows the theme, and returns to its tab when the window or tab closes');
} catch (error) {
  if (errors.length) console.error('Page errors:', errors);
  await page.screenshot({ path: 'test-results/source-popout-failure.png' }).catch(() => {});
  if (popup && !popup.isClosed()) await popup.screenshot({ path: 'test-results/source-popout-failure-window.png' }).catch(() => {});
  throw error;
} finally {
  releasePoll?.();
  releaseFailPoll?.();
  releaseSave?.();
  await browser?.close();
  await server?.close();
  updates?.close();
  workspace?.close();
  store?.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
