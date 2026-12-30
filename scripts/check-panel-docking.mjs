// The side panels are editor-style tab groups around the PDF or a task's
// review: New task, the source editor and task chats are tabs that move
// between groups, split into new ones, dock on the right, left or bottom, or
// float; groups move, resize, fill the window, hide, open in a window of
// their own, remember their place and reset; narrow windows keep one panel.
// Real server, Git and LaTeX; inert agents; disposable data.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chromium, expect } from './playwright.mjs';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-panel-docking-'));
process.env.PAPILOT_DATA = path.join(temp, 'data');
delete process.env.PAPILOT_DESKTOP;
const [{ Store }, { Workspace }, { Manuscripts }, { buildApp, gitQueue }, { Updates }, { AGENT_IDS }] = await Promise.all([
  import('../src/server/store.ts'), import('../src/server/workspace.ts'), import('../src/server/manuscript.ts'),
  import('../src/server/app.ts'), import('../src/server/updates.ts'), import('../src/shared.ts'),
]);
class InertAgent extends EventEmitter { ready = false; close() {} }
const root = path.join(temp, 'paper');
const git = (...args) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
fs.mkdirSync(root, { recursive: true });
fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nA paragraph about pelicans.\n\\end{document}\n');
git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost'); git('add', '.'); git('commit', '-qm', 'Paper');

fs.mkdirSync(process.env.PAPILOT_DATA, { recursive: true });
const store = new Store(path.join(process.env.PAPILOT_DATA, 'state.sqlite3')), manuscripts = new Manuscripts();
const noReview = async () => { throw new Error('No review engine in this check'); };
const workspace = new Workspace(store, new InertAgent(), noReview, Object.fromEntries(AGENT_IDS.filter(id => id !== 'codex').map(id => [id, new InertAgent()])));
store.saveProject({ id: 'paper', name: 'Pelican paper', path: root, createdAt: Date.now() });
// Two tasks that answered questions, for their chats.
const now = Date.now();
for (const [id, title, answer] of [['ask-1', 'Explain each section', 'The paper has one paragraph, about pelicans.'], ['ask-2', 'Which model are you', 'An agent in Papilot.']]) {
  store.saveTask({ id, projectId: 'paper', name: id, title, instructions: title, worktree: root, threadId: null, turnId: null, model: null, status: 'idle', deferred: true, createdAt: now, updatedAt: now, feedbackCursor: 0, error: null, review: null });
  store.saveItem({ id: id + '-question', taskId: id, type: 'user', text: title, createdAt: now });
  store.saveItem({ id: id + '-answer', taskId: id, type: 'assistant', text: answer, createdAt: now + 1 });
}
const listener = { kind: 'local', port: 0, publicOrigin: '', owner: '' };
const updates = new Updates({ root: process.cwd(), data: process.env.PAPILOT_DATA, version: '0.9.2', port: 0, supported: false, busy: () => false, shutdown() {}, latest: async () => '0.9.2' });
const server = await buildApp({ precompileIdleMs: 600_000, store, workspace, manuscripts, listener, csrf: 'panel-docking-test', serialGit: gitQueue(), dist: path.resolve('dist'), version: '0.9.2', connectReview: noReview, updates });
await server.listen({ host: '127.0.0.1', port: 0 }); listener.port = server.server.address().port;
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1400, height: 900 } });
page.setDefaultTimeout(20000);
const errors = [];
page.on('pageerror', error => errors.push(error.message));
page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
fs.mkdirSync('test-results', { recursive: true });
const shot = name => page.screenshot({ path: `test-results/panel-docking-${name}.png` });

try {
  await expect.poll(async () => (await manuscripts.state('paper', root)).build.status, { timeout: 90000 }).toBe('ready');
  const words = page.locator('.pdf-view .textLayer span', { hasText: 'pelicans' }).first();

  // A panel placed before tab groups keeps its place, width and hidden state.
  const migrated = await browser.newPage({ locale: 'en-US', viewport: { width: 1400, height: 900 } });
  await migrated.addInitScript(() => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('papilot:project', 'paper'); localStorage.setItem('papilot:language', 'en'); localStorage.setItem('papilot:task', '');
    localStorage.setItem('papilot:dock:manuscript', JSON.stringify({ dock: 'left' })); localStorage.setItem('papilot:manuscript-width', '420');
  });
  await migrated.goto(`http://127.0.0.1:${listener.port}`);
  await expect(migrated.locator('.panel-group[data-group="g1"]')).toHaveAttribute('data-dock', 'left');
  await expect.poll(async () => Math.round((await migrated.locator('.panel-column[data-side=left]').boundingBox()).width)).toBe(420);
  assert.deepEqual(await migrated.evaluate(() => [localStorage.getItem('papilot:dock:manuscript'), localStorage.getItem('papilot:manuscript-width'), JSON.parse(localStorage.getItem('papilot:panels')).sizes.left]), [null, null, 420]);
  await migrated.close();

  await page.addInitScript(() => { localStorage.setItem('papilot:project', 'paper'); localStorage.setItem('papilot:language', 'en'); if (!sessionStorage.getItem('opened')) { sessionStorage.setItem('opened', '1'); localStorage.setItem('papilot:task', ''); } });
  await page.goto(`http://127.0.0.1:${listener.port}`);
  await expect(words).toBeVisible({ timeout: 60000 });
  const layout = page.locator('.panel-layout'), pages = page.locator('.manuscript-pages'), middle = page.locator('.panel-middle');
  const home = page.locator('.panel-group:has([data-tab="new"])');
  const box = locator => locator.evaluate(element => { const r = element.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom }; });
  const positionOf = group => group.getByRole('button', { name: /^Panel position/ });
  const choose = async (group, name) => { await positionOf(group).click(); await page.getByRole(name === 'Reset panel layout' || name.startsWith('Move') || name.startsWith('Merge') ? 'menuitem' : 'menuitemradio', { name }).click(); };
  const tab = id => page.locator(`[data-tab="${id}"] [role=tab]`);
  const tabs = group => group.locator('.panel-tab').evaluateAll(list => list.map(item => item.dataset.tab + (item.dataset.selected ? '*' : '')));
  const settled = () => page.waitForTimeout(150);
  const still = () => page.waitForFunction(() => document.getAnimations().every(animation => animation.playState !== 'running' || animation.timeline instanceof ScrollTimeline));
  // Picks something up and carries it to a point, leaving it held.
  const lift = async (from, to) => {
    const f = await box(from), x = f.x + Math.min(f.width / 2, 40), y = f.y + f.height / 2;
    await page.mouse.move(x, y); await page.mouse.down();
    await page.mouse.move(x + 12, y + 12, { steps: 3 });
    await page.mouse.move(to.x, to.y, { steps: 8 });
  };
  const drop = async (from, to) => { await lift(from, to); await page.mouse.up(); await settled(); };

  // On the right by default, with New task, as before.
  await expect(home).toHaveAttribute('data-dock', 'right');
  assert.ok((await box(home)).x > (await box(pages)).x);

  // Fresh-load autofocused composer keeps focus and typing across the
  // single-panel breakpoint without an explicit click or focus() call.
  const composerDraft = page.getByRole('textbox', { name: 'Describe the revision', exact: true });
  await expect(composerDraft).toBeFocused();
  await page.keyboard.type('initial ');
  await page.setViewportSize({ width: 800, height: 900 });
  await expect(page.locator('.panel-group[data-group="single"]')).toBeVisible();
  await expect(composerDraft).toBeFocused();
  await page.keyboard.type('more');
  await expect(composerDraft).toHaveValue('initial more');
  await page.setViewportSize({ width: 1400, height: 900 });
  await expect(home).toHaveAttribute('data-dock', 'right');
  await expect(composerDraft).toBeFocused();
  await composerDraft.fill('');
  await positionOf(home).click();
  await expect(page.getByRole('menuitemradio', { name: 'Dock on the right' })).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Escape');

  // On the left: the edge between them resizes it from the other side.
  await choose(home, 'Dock on the left');
  await expect(home).toHaveAttribute('data-dock', 'left');
  await expect(layout.locator('[aria-live=polite]'), 'the move is announced').toHaveText('Docked on the left');
  let s = await box(home), p = await box(pages);
  assert.ok(s.right <= p.x + 1, `the panel is left of the pages: ${JSON.stringify({ s, p })}`);
  const resizer = page.getByRole('separator', { name: 'Resize side panels' });
  const edge = await box(resizer);
  assert.ok(Math.abs(edge.x + edge.width / 2 - s.right) <= 6, 'the resize edge is between them');
  await page.mouse.move(edge.x + 4, edge.y + 300); await page.mouse.down(); await page.mouse.move(edge.x + 104, edge.y + 300, { steps: 4 }); await page.mouse.up();
  const widened = Math.round((await box(page.locator('.panel-column[data-side=left]'))).width);
  assert.ok(Math.abs(widened - Math.round(s.width + 100)) <= 1, `widened by the drag: ${widened} from ${s.width}`);
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('papilot:panels')).sizes.left), widened);
  await shot('left');

  // At the bottom: below the pages, sized by its top edge and the keyboard.
  await choose(home, 'Dock at the bottom');
  await expect(home).toHaveAttribute('data-dock', 'bottom');
  s = await box(home); p = await box(pages);
  assert.ok(s.y >= p.bottom - 1 && Math.abs(s.width - p.width) <= 1, `the panel is under the pages: ${JSON.stringify({ s, p })}`);
  await expect(resizer).toHaveAttribute('aria-orientation', 'horizontal');
  await resizer.focus(); await page.keyboard.press('ArrowUp');
  await expect.poll(async () => Math.round((await box(home)).height)).toBe(Math.round(s.height + 24));
  await shot('bottom');

  // Floating over the pages, which take the whole width.
  await choose(home, 'Float over the page');
  await expect(home).toHaveAttribute('data-dock', 'float');
  s = await box(home); p = await box(pages);
  const a = await box(layout);
  assert.equal(Math.round(p.width), Math.round(a.width), 'the pages take the whole area');
  assert.ok(s.x > p.x && s.right < p.right && s.y > p.y, 'the panel floats inside the area');
  assert.notEqual(await home.evaluate(element => getComputedStyle(element).boxShadow), 'none');
  await shot('float');

  // Its tabs' empty space moves it, with no preview.
  const strip = home.locator('.panel-tabs'), grab = await box(strip);
  const hold = { x: grab.right - 12, y: grab.y + grab.height / 2 };
  await page.mouse.move(hold.x, hold.y); await page.mouse.down();
  await page.mouse.move(hold.x - 300, hold.y + 120, { steps: 6 });
  await expect(page.locator('.dock-preview'), 'a floating panel moves itself').toHaveCount(0);
  await page.mouse.up();
  const movedBox = await box(home);
  assert.ok(Math.abs(movedBox.x - (s.x - 300)) <= 2 && Math.abs(movedBox.y - (s.y + 120)) <= 2, `moved: ${JSON.stringify({ s, movedBox })}`);
  // Its corner resizes it, and every edge, keeping the opposite side.
  const corner = await box(page.locator('.panel-float .panel-corner'));
  await page.mouse.move(corner.x + 8, corner.y + 8); await page.mouse.down(); await page.mouse.move(corner.x + 68, corner.y + 48, { steps: 4 }); await page.mouse.up();
  await expect.poll(async () => { const b = await box(home); return [Math.round(b.width - movedBox.width), Math.round(b.height - movedBox.height)]; }).toEqual([60, 40]);
  const edged = await box(home), west = await box(page.locator('.panel-float .panel-edge[data-edge="w"]'));
  await page.mouse.move(west.x + 4, west.y + 40); await page.mouse.down(); await page.mouse.move(west.x + 64, west.y + 40, { steps: 4 }); await page.mouse.up();
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-hidden')), null, 'a pointer-only edge never takes focus');
  await expect.poll(async () => { const b = await box(home); return [Math.round(b.x - edged.x), Math.round(b.right - edged.right)]; }).toEqual([60, 0]);
  // A floating group only moves: dropped by an edge, it stays afloat there.
  let handle = await box(positionOf(home));
  await page.mouse.move(handle.x + 14, handle.y + 14); await page.mouse.down();
  await page.mouse.move(a.x + 20, a.y + 300, { steps: 6 });
  await expect(page.locator('.dock-preview')).toHaveCount(0);
  await page.mouse.up();
  await expect(home).toHaveAttribute('data-dock', 'float');
  await expect(page.getByRole('menu', { name: 'Panel position' }), 'a drag does not open the menu').toBeHidden();

  // Docked, it goes to another edge when dropped there; Escape puts it back.
  await choose(home, 'Dock on the right');
  await settled();
  const before = await box(home); handle = await box(positionOf(home));
  await page.mouse.move(handle.x + 14, handle.y + 14); await page.mouse.down();
  await page.mouse.move(a.x + 20, a.y + 300, { steps: 6 });
  await expect(page.locator('.dock-preview'), 'an edge shows where the panel would dock').toBeVisible();
  await still();
  await shot('dragging');
  await page.keyboard.press('Escape');
  await expect(page.locator('.dock-preview')).toHaveCount(0);
  await page.mouse.up();
  await expect(home).toHaveAttribute('data-dock', 'right');
  assert.deepEqual(await box(home), before);
  await page.mouse.move(handle.x + 14, handle.y + 14); await page.mouse.down();
  await page.mouse.move(a.x + 20, a.y + 300, { steps: 6 }); await page.mouse.up();
  await expect(home).toHaveAttribute('data-dock', 'left');
  await expect(page.getByRole('menu', { name: 'Panel position' })).toBeHidden();
  // The keyboard still opens the menu after a drag.
  await positionOf(home).focus(); await page.keyboard.press('Enter');
  await expect(page.getByRole('menu', { name: 'Panel position' })).toBeVisible();
  await page.keyboard.press('Escape');
  await choose(home, 'Reset panel layout');
  await expect(home).toHaveAttribute('data-dock', 'right');

  // The source editor opens in a tab beside New task, from the PDF.
  await page.getByRole('button', { name: /Edit source/ }).first().click();
  await words.click();
  await expect(tab('source')).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => tabs(home)).toEqual(['new', 'source*']);
  await expect(page.locator('.source-panel .cm-editor')).toBeVisible();
  // A tab dropped near the page's left edge docks in a group of its own
  // there, keeping its editor and the PDF as they were.
  const editor = await page.locator('.source-panel .cm-editor').elementHandle(), pdfPage = await page.locator('.pdf-view .page').first().elementHandle();
  let m = await box(middle);
  await lift(tab('source'), { x: m.x + 20, y: m.y + 300 });
  await expect(page.locator('.dock-preview[data-zone=left]')).toBeVisible();
  await still();
  await shot('tab-dragging');
  await page.mouse.up(); await settled();
  const sourceGroup = page.locator('.panel-group:has([data-tab="source"])');
  await expect(sourceGroup).toHaveAttribute('data-dock', 'left');
  await expect.poll(() => tabs(home)).toEqual(['new*']);
  assert.equal(await editor.evaluate(element => element.isConnected), true, 'the editor moved without being rebuilt');
  assert.equal(await pdfPage.evaluate(element => element.isConnected), true, 'the PDF stays mounted');
  await expect(page.locator('.source-panel .cm-editor')).toBeVisible();
  // Escape cancels a tab drag too.
  m = await box(middle);
  await lift(tab('new'), { x: m.x + m.width / 2, y: m.y + 300 });
  await expect(page.locator('.dock-preview')).toBeVisible();
  await page.keyboard.press('Escape'); await page.mouse.up();
  await expect(home).toHaveAttribute('data-dock', 'right');
  // Dropped on another group's tabs, a tab joins them at that place, after
  // New task, which stays first.
  const homeStrip = await box(home.locator('.panel-tabs'));
  await drop(tab('source'), { x: homeStrip.x + 6, y: homeStrip.y + homeStrip.height / 2 });
  await expect.poll(() => tabs(home)).toEqual(['new', 'source*']);
  await expect(page.locator('.panel-column[data-side=left]'), 'the emptied group closes').toHaveCount(0);
  // Dropped on the lower part of a group, it splits into a group below.
  let body = await box(home.locator('.panel-body'));
  await lift(tab('source'), { x: body.x + body.width / 2, y: body.bottom - 40 });
  await expect(page.locator('.dock-preview[data-zone=split]')).toBeVisible();
  await page.mouse.up(); await settled();
  const column = page.locator('.panel-column[data-side=right]');
  await expect(column.locator('.panel-group')).toHaveCount(2);
  assert.ok((await box(sourceGroup)).y > (await box(home)).y + 100, 'the new group is below');
  await shot('split');
  // Dropped in the middle of the page, it floats there.
  m = await box(middle);
  await drop(tab('source'), { x: m.x + m.width / 2, y: m.y + 200 });
  await expect(sourceGroup).toHaveAttribute('data-dock', 'float');
  await expect(column.locator('.panel-group')).toHaveCount(1);
  // Docked from its menu on a side that has a group, its tabs join that
  // group rather than stacking under it.
  await choose(sourceGroup, 'Dock on the right');
  await expect(column.locator('.panel-group')).toHaveCount(1);
  await expect.poll(() => tabs(home)).toEqual(['new', 'source*']);
  // From the keyboard: a tab splits off, and its group joins another again.
  await choose(home, 'Move tab to a new group');
  await expect(column.locator('.panel-group')).toHaveCount(2);
  await expect.poll(() => tabs(sourceGroup)).toEqual(['source*']);
  // The arrow keys move between a group's tabs.
  await choose(sourceGroup, 'Merge with another group');
  await tab('source').focus(); await page.keyboard.press('ArrowLeft');
  await expect(tab('new')).toBeFocused();
  await expect(tab('new')).toHaveAttribute('aria-selected', 'true');

  // Opening tasks from the list reuses one italic preview slot rather than
  // piling up tabs; double-clicking, interacting with the composer, or using
  // the tab menu promotes a preview tab so later tasks open beside it.
  await page.locator('.task-row', { hasText: 'Explain each section' }).locator('.task-link').click();
  await expect(page.locator('#conversation-panel')).toContainText('one paragraph, about pelicans');
  await expect(page.locator('[data-tab="chat:ask-1"]')).toHaveAttribute('data-preview');
  await expect.poll(() => tabs(home)).toEqual(['new', 'source', 'chat:ask-1*']);
  await page.locator('.task-row', { hasText: 'Which model are you' }).locator('.task-link').click();
  await expect(page.locator('[data-tab="chat:ask-2"]')).toHaveAttribute('data-preview');
  await expect.poll(() => tabs(home)).toEqual(['new', 'source', 'chat:ask-2*'], 'another task replaces the preview tab');
  await tab('chat:ask-2').dblclick();
  await expect(page.locator('[data-tab="chat:ask-2"]')).not.toHaveAttribute('data-preview');
  await page.locator('.task-row', { hasText: 'Explain each section' }).locator('.task-link').click();
  await expect(page.locator('[data-tab="chat:ask-1"]')).toHaveAttribute('data-preview');
  await expect.poll(() => tabs(home)).toEqual(['new', 'source', 'chat:ask-2', 'chat:ask-1*']);
  const chatInput = page.locator('[data-pane="chat:ask-1"] .composer textarea');
  await chatInput.fill('Follow-up');
  await expect(page.locator('[data-tab="chat:ask-1"]')).not.toHaveAttribute('data-preview');
  await chatInput.fill('');
  await page.locator('.task-row', { hasText: 'Which model are you' }).locator('.task-link').click();
  await expect.poll(() => tabs(home)).toEqual(['new', 'source', 'chat:ask-2*', 'chat:ask-1']);
  // The native Close Tab request closes only the selected tab, chooses its
  // remaining neighbour and restores keyboard focus. Reopening keeps the chat.
  const closeTabRequest = target => target.evaluate(() => !window.dispatchEvent(new Event('papilot:close-tab', { cancelable: true })));
  await tab('new').click();
  assert.equal(await closeTabRequest(page), true, 'the pinned composer protects other open tabs');
  await expect(tab('chat:ask-2')).toHaveCount(1);
  await tab('chat:ask-2').click();
  assert.equal(await closeTabRequest(page), true);
  await expect.poll(() => tabs(home)).toEqual(['new', 'source', 'chat:ask-1*']);
  await expect(tab('chat:ask-1')).toBeFocused();
  await page.setViewportSize({ width: 800, height: 900 });
  await expect(tab('chat:ask-1')).toHaveAttribute('aria-selected', 'true');
  await page.setViewportSize({ width: 1400, height: 900 });
  await choose(home, 'Move tab to a new group');
  await tab('chat:ask-1').focus();
  assert.equal(await closeTabRequest(page), true);
  await expect(tab('chat:ask-1')).toHaveCount(0);
  await expect(home.locator('.panel-strip [role=tab][aria-selected=true]')).toBeFocused();
  // Reopen ask-1 as preview, promote via the tab context menu, then open ask-2 as preview beside it.
  await page.locator('.task-row', { hasText: 'Explain each section' }).locator('.task-link').click();
  await expect(page.locator('[data-tab="chat:ask-1"]')).toHaveAttribute('data-preview');
  // Right-clicking another tab while the tab menu is open switches menus cleanly (no pointerup dismissal).
  await tab('source').click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: 'Close other tabs', exact: true })).toBeVisible();
  await tab('chat:ask-1').click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: 'Keep open', exact: true })).toBeVisible();
  // Keyboard Escape closes the tab menu and restores focus to the opener tab.
  await page.keyboard.press('Escape');
  await expect(tab('chat:ask-1')).toBeFocused();
  await tab('chat:ask-1').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Keep open', exact: true }).click();
  await expect(page.locator('[data-tab="chat:ask-1"]')).not.toHaveAttribute('data-preview');
  await page.locator('.task-row', { hasText: 'Which model are you' }).locator('.task-link').click();
  await expect(page.locator('[data-tab="chat:ask-2"]')).toHaveAttribute('data-preview');
  await expect(tab('chat:ask-2')).toHaveAttribute('aria-selected', 'true');
  // Another task's chat reads its own conversation beside the open one.
  await tab('chat:ask-2').click();
  await expect(page.locator('.activity-panel')).toContainText('An agent in Papilot.');
  await shot('chats');
  // Back on the manuscript, the chats stay open and New task comes forward.
  await page.getByRole('button', { name: /^Manuscript/ }).first().click();
  await expect(words).toBeVisible();
  await expect.poll(() => tabs(home)).toEqual(['new*', 'source', 'chat:ask-1', 'chat:ask-2']);
  // A source in front, as the author edits it beside a task, stays there.
  await page.locator('.task-row', { hasText: 'Which model are you' }).locator('.task-link').click();
  await tab('source').click();
  await page.getByRole('button', { name: /^Manuscript/ }).first().click();
  await expect(words).toBeVisible();
  await expect.poll(() => tabs(home)).toEqual(['new', 'source*', 'chat:ask-1', 'chat:ask-2']);
  await tab('chat:ask-2').click();
  await expect(page.locator('.activity-panel')).toContainText('An agent in Papilot.');
  // A tab in the back, narrowed past its cross, closes from the middle button.
  await tab('chat:ask-1').click({ button: 'middle' });
  await expect.poll(() => tabs(home)).toEqual(['new', 'source', 'chat:ask-2*']);

  // Hidden, the panels leave the PDF the whole area; shown again, they are
  // as they were, the editor too.
  const shownPage = await page.locator('.pdf-view .page').first().elementHandle();
  const hide = page.getByRole('button', { name: 'Hide panels', exact: true });
  await hide.click();
  await expect(layout).toHaveAttribute('data-hidden');
  await expect(home).toBeHidden();
  assert.equal(Math.round((await box(pages)).width), Math.round((await box(layout)).width));
  await page.getByRole('button', { name: 'Show panels', exact: true }).click();
  await expect(home).toBeVisible();
  assert.equal(await editor.evaluate(element => element.isConnected), true);

  // A group fills the window from its menu, covering the page, which stays.
  await choose(home, 'Fill the window');
  await expect(layout).toHaveAttribute('data-filled');
  await expect(middle).toBeHidden();
  assert.equal(Math.round((await box(home)).width), Math.round((await box(layout)).width));
  await expect(positionOf(home)).toHaveAccessibleName('Panel position · Filling the window');
  await choose(home, 'Dock on the right');
  await expect(layout).not.toHaveAttribute('data-filled');
  assert.equal(await shownPage.evaluate(element => element.isConnected), true, 'the PDF stays mounted under the group');

  // The layout survives a reload.
  await choose(home, 'Move tab to a new group');
  const chatGroup = page.locator('.panel-group:has([data-tab="chat:ask-2"])');
  await choose(chatGroup, 'Dock at the bottom');
  await page.reload();
  await expect(words).toBeVisible({ timeout: 60000 });
  await expect(page.locator('.panel-group:has([data-tab="chat:ask-2"])')).toHaveAttribute('data-dock', 'bottom');
  await expect.poll(() => tabs(home), { message: 'the source tab waits, unseen, for the editor to open again' }).toEqual(['new*']);
  await choose(page.locator('.panel-group:has([data-tab="chat:ask-2"])'), 'Merge with another group');
  // Unpromoted preview tabs do not persist across a reload, while kept tabs do.
  await page.locator('.task-row', { hasText: 'Explain each section' }).locator('.task-link').click();
  await expect(page.locator('[data-tab="chat:ask-1"]')).toHaveAttribute('data-preview');
  await expect.poll(() => tabs(home)).toEqual(['new', 'chat:ask-2', 'chat:ask-1*']);
  await page.getByRole('button', { name: /^Manuscript/ }).first().click();
  await expect(words).toBeVisible();
  await page.reload();
  await expect(words).toBeVisible({ timeout: 60000 });
  await expect.poll(() => tabs(home), { message: 'preview tab is stripped across reload' }).toEqual(['new*', 'chat:ask-2']);
  // A tab's context menu closes other closable tabs and restores focus to the kept tab.
  await page.locator('.task-row', { hasText: 'Explain each section' }).locator('.task-link').click();
  await expect.poll(() => tabs(home)).toEqual(['new', 'chat:ask-2', 'chat:ask-1*']);
  await page.getByRole('button', { name: /^Manuscript/ }).first().click();
  await expect(words).toBeVisible();
  await tab('chat:ask-2').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Close other tabs', exact: true }).click();
  await expect.poll(() => tabs(home)).toEqual(['new', 'chat:ask-2*']);
  await expect(tab('chat:ask-2')).toBeFocused();
  // Context-menu Close restores focus to the remaining neighbour tab.
  await page.locator('.task-row', { hasText: 'Explain each section' }).locator('.task-link').click();
  await page.getByRole('button', { name: /^Manuscript/ }).first().click();
  await expect(words).toBeVisible();
  await tab('chat:ask-1').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Close', exact: true }).click();
  await expect.poll(() => tabs(home)).toEqual(['new*', 'chat:ask-2']);
  await expect(tab('new')).toBeFocused();

  // With a note in the task: My notes opens beside a floating group, not
  // over it, and at the bottom the task's notes sit beside the composer.
  await page.getByRole('button', { name: 'Select', exact: true }).first().click().catch(() => {});
  let w = await box(words);
  for (let steady = 0, tries = 0; steady < 3 && tries < 40; tries++) {
    await page.waitForTimeout(150);
    const next = await box(words);
    steady = JSON.stringify(next) === JSON.stringify(w) ? steady + 1 : 0; w = next;
  }
  await page.mouse.move(w.x + 2, w.y + w.height / 2); await page.mouse.down(); await page.mouse.move(w.right - 2, w.y + w.height / 2, { steps: 5 }); await page.mouse.up();
  await page.getByRole('button', { name: 'Add note', exact: true }).click();
  await page.locator('.pdf-note-card textarea').last().fill('Name the species');
  await page.keyboard.press('Escape');
  await tab('new').click();
  await choose(home, 'Float over the page');
  await page.getByRole('button', { name: /^My notes/ }).click();
  const library = page.getByRole('complementary', { name: 'PDF note library' });
  await library.getByRole('button', { name: /^Include note 1/ }).click();
  await expect(page.locator('.task-notes-panel [data-note]')).toHaveCount(1);
  const shelf = await box(library), floating = await box(home);
  assert.ok(shelf.right <= floating.x || shelf.x >= floating.right, `My notes beside the floating group: ${JSON.stringify({ shelf, floating })}`);
  await still();
  await shot('float-notes');
  await library.getByRole('button', { name: 'Close notes' }).click();
  await choose(home, 'Dock at the bottom');
  const taskNotes = await box(page.locator('.task-notes-panel')), compose = await box(page.locator('.new-task-compose'));
  assert.ok(taskNotes.right <= compose.x && Math.abs(taskNotes.y - compose.y) < 24, `side by side: ${JSON.stringify({ taskNotes, compose })}`);
  assert.ok(taskNotes.height >= 150, 'the notes keep the panel\'s height');
  await still();
  await shot('bottom-notes');
  await page.getByRole('button', { name: 'Remove all from task', exact: true }).click();
  await choose(home, 'Float over the page');

  // A narrow window keeps one panel with every tab below the PDF, and a
  // wider one the groups as they were, without dropping composer focus.
  await composerDraft.focus();
  await expect(composerDraft).toBeFocused();
  await page.setViewportSize({ width: 800, height: 900 });
  const single = page.locator('.panel-group[data-group="single"]');
  await expect(single).toBeVisible();
  await expect(composerDraft).toBeFocused();
  await page.keyboard.type('Resize keeps focus.');
  await expect(composerDraft).toHaveValue('Resize keeps focus.');
  await expect(positionOf(single)).toHaveCount(0);
  await expect.poll(() => tabs(single)).toEqual(['new*', 'chat:ask-2']);
  s = await box(single); p = await box(pages);
  assert.ok(s.y >= p.bottom - 1, 'stacked below the pages');
  // Its top edge resizes it, as the bottom's does.
  const narrowEdge = page.locator('.panel-resizer[data-side=bottom]');
  await expect(narrowEdge).toBeVisible();
  const e = await box(narrowEdge);
  await page.mouse.move(e.x + e.width / 2, e.y + e.height / 2); await page.mouse.down();
  await page.mouse.move(e.x + e.width / 2, e.y + e.height / 2 - 120, { steps: 5 }); await page.mouse.up();
  await expect.poll(async () => Math.round((await box(single)).height - s.height)).toBe(120);
  await narrowEdge.dblclick();
  await expect.poll(async () => Math.round((await box(single)).height)).toBe(Math.round(s.height));
  await tab('chat:ask-2').click();
  await expect(page.locator('#conversation-panel, .activity-panel').first()).toBeVisible();
  await shot('narrow');
  await tab('new').click();
  await composerDraft.focus();
  await expect(composerDraft).toBeFocused();
  await page.setViewportSize({ width: 1400, height: 900 });
  await expect(home).toHaveAttribute('data-dock', 'float');
  await expect(composerDraft).toBeFocused();
  await composerDraft.fill('');

  // Dark theme.
  await page.emulateMedia({ colorScheme: 'dark' });
  await settled();
  await shot('float-dark');
  await page.emulateMedia({ colorScheme: 'light' });

  // In a window of its own, from the menu: the page takes the whole area, the
  // toolbar brings the window forward, and the group keeps its tabs, whose
  // menu docks it again.
  await choose(home, 'Dock on the right');
  await tab('new').click();
  // A refused window says so on screen.
  await page.evaluate(() => { window.realOpen = window.open; window.open = () => null; });
  await choose(home, 'Open in a new window');
  const refused = page.locator('.toast[role=alert]');
  await expect(refused).toContainText('Allow pop-ups for Papilot to open a window.');
  await expect(refused, 'the notice goes by itself').toHaveCount(0, { timeout: 10000 });
  await page.evaluate(() => { window.open = window.realOpen; });
  // A note in the task, for its menus in the group's window.
  await page.getByRole('button', { name: /^My notes/ }).click();
  await page.getByRole('complementary', { name: 'PDF note library' }).getByRole('button', { name: /^Include note 1/ }).click();
  await page.getByRole('button', { name: 'Close notes' }).click();
  let [popup] = await Promise.all([page.waitForEvent('popup'), choose(home, 'Open in a new window')]);
  await popup.setViewportSize({ width: 420, height: 760 });
  await expect(home).toHaveCount(0);
  assert.equal(Math.round((await box(pages)).width), Math.round((await box(layout)).width), 'the pages take the whole area');
  await expect(page.getByRole('button', { name: 'Show panel window' })).toBeVisible();
  const away = popup.locator('.panel-group');
  await expect(away.getByRole('tab', { name: 'New task' })).toBeVisible();
  await expect(away.locator('.panel-strip'), 'a narrow window keeps the tabs').toBeVisible();
  await popup.screenshot({ path: 'test-results/panel-docking-window.png' });
  // There, as on the page, a menu closes when what holds it scrolls.
  const picker = away.locator('.task-notes-panel .group-select').first();
  await picker.click();
  await expect(picker).toHaveAttribute('aria-expanded', 'true');
  await away.locator('.task-notes-panel').evaluate(element => element.dispatchEvent(new Event('scroll')));
  await expect(picker).toHaveAttribute('aria-expanded', 'false');
  // Editing a note inline in the group's window saves and closes on Escape or outside click.
  const noteCard = away.locator('.task-notes-panel .pdf-note-card').first();
  await noteCard.getByRole('button', { name: 'Edit note 1', exact: true }).click();
  const noteInput = noteCard.locator('textarea');
  await expect(noteInput).toBeFocused();
  await noteInput.fill('Name the pelican species');
  await popup.keyboard.press('Escape');
  await expect(noteInput).toHaveCount(0);
  await expect(noteCard).toContainText('Name the pelican species');
  await noteCard.getByRole('button', { name: 'Edit note 1', exact: true }).click();
  await noteInput.fill('Name the species');
  await away.locator('.panel-strip').click({ position: { x: 300, y: 10 } });
  await expect(noteInput).toHaveCount(0);
  await expect(noteCard).toContainText('Name the species');
  // A note deleted there comes back with the undo shortcut there.
  await away.getByRole('button', { name: 'Delete note 1', exact: true }).click();
  await expect(page.locator('.note-tag')).toHaveCount(0);
  await popup.keyboard.press('ControlOrMeta+z');
  await expect(page.locator('.note-tag')).toHaveCount(1);
  // A tab moves between windows: dragged out of the group's window onto the
  // page's right edge, it docks there; dragged from the page onto that
  // window, it joins the group again. A real pointer crossing windows cannot
  // be driven here, so the events carry the screen places each window sees.
  const pointer = (locator, type, init) => locator.evaluate((element, [type, init]) => {
    const view = element.ownerDocument.defaultView;
    element.dispatchEvent(new view.PointerEvent(type, { bubbles: true, cancelable: true, composed: true, pointerId: 7, isPrimary: true, button: 0, buttons: type === 'pointerup' ? 0 : 1, ...init }));
  }, [type, init]);
  const screenOf = target => target.evaluate(() => ({ x: screenX, y: screenY, width: outerWidth, height: outerHeight, frameX: (outerWidth - innerWidth) / 2, frameY: outerHeight - innerHeight }));
  const travelling = (await away.locator('.panel-tab').evaluateAll(list => list.map(item => item.dataset.tab))).filter(id => id !== 'new').at(-1);
  assert.ok(travelling, 'the group has a tab to move');
  const awayTab = popup.locator(`[data-tab="${travelling}"] [role=tab]`), held = await awayTab.boundingBox();
  const main = await screenOf(page), area = await box(layout);
  const onPageEdge = { clientX: -40, clientY: -40, screenX: main.x + main.frameX + area.right - 20, screenY: main.y + main.frameY + area.y + area.height / 2 };
  await pointer(awayTab, 'pointerdown', { clientX: held.x + 10, clientY: held.y + 10, screenX: 0, screenY: 0 });
  await pointer(popup.locator('html'), 'pointermove', { clientX: held.x + 30, clientY: held.y + 30, screenX: 0, screenY: 0 });
  await pointer(popup.locator('html'), 'pointermove', onPageEdge);
  await expect(page.locator('.dock-preview[data-zone=right]'), 'the page shows where it docks').toBeVisible();
  await pointer(popup.locator('html'), 'pointerup', onPageEdge);
  const arrived = page.locator(`.panel-group:has([data-tab="${travelling}"])`);
  await expect(arrived).toHaveAttribute('data-dock', 'right');
  await expect(away.locator(`[data-tab="${travelling}"]`)).toHaveCount(0);
  const windowPlace = await screenOf(popup), pageTab = tab(travelling), start = await pageTab.boundingBox();
  const overWindow = { clientX: -40, clientY: -40, screenX: windowPlace.x + windowPlace.width / 2, screenY: windowPlace.y + windowPlace.height / 2 };
  await pointer(pageTab, 'pointerdown', { clientX: start.x + 10, clientY: start.y + 10 });
  await pointer(page.locator('html'), 'pointermove', { clientX: start.x + 30, clientY: start.y + 30 });
  await pointer(page.locator('html'), 'pointermove', overWindow);
  await expect(popup.locator('.popout-panel[data-drop]'), 'the window shows the tab would join it').toHaveCount(1);
  await expect(page.locator('.dock-preview')).toHaveCount(0);
  await pointer(page.locator('html'), 'pointerup', overWindow);
  await expect(away.locator(`[data-tab="${travelling}"]`)).toHaveCount(1);
  await expect(arrived).toHaveCount(0);
  await expect(popup.locator('.popout-panel[data-drop]')).toHaveCount(0);
  // Between the phone and side-by-side widths, the group still fills its window.
  await popup.setViewportSize({ width: 800, height: 760 });
  await expect.poll(async () => Math.round((await box(away)).height)).toBeGreaterThan(700);
  await popup.setViewportSize({ width: 420, height: 760 });
  // Docked from its window while the panels are hidden, it shows.
  await page.getByRole('button', { name: 'Hide panels', exact: true }).click();
  await away.getByRole('button', { name: /^Panel position/ }).click();
  await popup.getByRole('menuitemradio', { name: 'Dock on the left' }).click();
  await expect.poll(() => popup.isClosed()).toBe(true);
  await expect(home).toHaveAttribute('data-dock', 'left');
  await expect(layout).not.toHaveAttribute('data-hidden');
  await expect(home).toBeVisible();

  // Dragged past the window's edge, a group opens in a window of its own;
  // closing that window docks it where it was. A tab dragged out takes a
  // group of its own there.
  handle = await box(positionOf(home));
  await page.mouse.move(handle.x + 14, handle.y + 14); await page.mouse.down();
  await page.mouse.move(handle.x + 200, handle.y + 200, { steps: 4 });
  let opened = page.waitForEvent('popup');
  await page.mouse.move(-60, 400, { steps: 6 });
  await expect(page.locator('.dock-preview[data-zone=window]')).toContainText('Release to open in a new window');
  await shot('drag-out');
  await page.mouse.up();
  popup = await opened;
  await expect(home).toHaveCount(0);
  await expect(popup.locator('.panel-group [data-tab="new"]')).toBeVisible();
  await popup.close();
  await expect(home).toHaveAttribute('data-dock', 'left');
  opened = page.waitForEvent('popup');
  await lift(tab('chat:ask-2'), { x: 600, y: 400 });
  await page.mouse.move(-60, 400, { steps: 6 }); await page.mouse.up();
  popup = await opened;
  await expect(popup.locator('.activity-panel')).toContainText('An agent in Papilot.');
  await expect.poll(() => tabs(home)).toEqual(['new*']);
  await popup.close();
  await expect(page.locator('.panel-group:has([data-tab="chat:ask-2"])')).toHaveAttribute('data-dock', 'float');
  await choose(page.locator('.panel-group:has([data-tab="chat:ask-2"])'), 'Merge with another group');
  // Leaving the paper closes the group's window; coming back finds it docked.
  [popup] = await Promise.all([page.waitForEvent('popup'), choose(home, 'Open in a new window')]);
  await page.getByRole('button', { name: /^Library/ }).first().click();
  await expect.poll(() => popup.isClosed()).toBe(true);
  await page.getByRole('button', { name: /^Manuscript/ }).first().click();
  await expect(home).toHaveAttribute('data-dock', 'left');

  // Narrowed to one panel, the page closes the group's window and shows its
  // tabs again, since nothing there could bring the window forward.
  [popup] = await Promise.all([page.waitForEvent('popup'), choose(home, 'Open in a new window')]);
  await page.setViewportSize({ width: 800, height: 900 });
  await expect.poll(() => popup.isClosed()).toBe(true);
  await expect(single).toBeVisible();
  await page.setViewportSize({ width: 1400, height: 900 });
  await expect(home).toHaveAttribute('data-dock', 'left');

  // Reset puts every tab back in one group on the right at its usual width.
  await choose(home, 'Reset panel layout');
  await expect(home).toHaveAttribute('data-dock', 'right');
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('papilot:panels')).sizes), {});
  await expect.poll(() => tabs(home)).toEqual(['new*', 'chat:ask-2']);

  // Cross-task and pop-out undo isolation: give Task B a real undoable history
  // entry, then verify deleting and undoing in Chat A only restores Chat A,
  // and pressing Cmd/Ctrl+Z in a popped-out New Task tab never touches Task B.
  await page.evaluate(() => {
    const note = (id, comment) => ({ id, strip: 'paper:0', round: 0, where: 'PDF page 1', quote: 'pelicans', rects: [[0.1, 0.1, 0.3, 0.2]], region: false, comment, paper: { page: 0, rects: [[0.1, 0.1, 0.3, 0.2]] } });
    localStorage.setItem('papilot:review-notes:ask-1', JSON.stringify({ notes: [note('note-a1', 'Draft for ask-1')], instructions: '', deleted: [] }));
    localStorage.setItem('papilot:review-notes:ask-2', JSON.stringify({ notes: [note('note-a2-1', 'Draft 1 for ask-2'), note('note-a2-2', 'Draft 2 for ask-2')], instructions: '', deleted: [] }));
  });
  await page.locator('[data-task="ask-1"] .task-link').click();
  await tab('chat:ask-1').dblclick();
  await page.locator('[data-task="ask-2"] .task-link').click();
  await tab('chat:ask-2').dblclick();
  await page.reload();
  await expect(page.locator('[data-tab="chat:ask-1"]')).toBeVisible();
  await expect(page.locator('[data-tab="chat:ask-2"]')).toBeVisible();
  // Create a live undoable deletion in Task B (ask-2) so any leaked Cmd/Ctrl+Z
  // would visibly mutate ask-2 back from 1 note to 2 notes.
  await tab('chat:ask-2').click();
  const chat2Pane = page.locator('.panel-pane[data-pane="chat:ask-2"]');
  await chat2Pane.getByRole('button', { name: 'Delete review note 2', exact: true }).click();
  await expect(chat2Pane.locator('.review-draft-note')).toHaveCount(1);
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('papilot:review-notes:ask-2') || '{}').deleted?.length), 1);
  await tab('chat:ask-1').click();
  const chat1Pane = page.locator('.panel-pane[data-pane="chat:ask-1"]');
  await expect(chat1Pane.getByRole('textbox', { name: 'Comment 1', exact: true })).toHaveValue('Draft for ask-1');
  await chat1Pane.getByRole('button', { name: 'Delete review note 1', exact: true }).click();
  await expect(chat1Pane.getByRole('textbox', { name: 'Comment 1', exact: true })).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(chat1Pane.getByRole('textbox', { name: 'Comment 1', exact: true })).toHaveValue('Draft for ask-1');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('papilot:review-notes:ask-2') || '{}').notes?.length), 1, 'undo in Chat A must never mutate Task B draft');
  [popup] = await Promise.all([page.waitForEvent('popup'), choose(home, 'Open in a new window')]);
  const awayNewTab = popup.locator('[data-tab="new"] [role=tab]');
  await awayNewTab.click();
  await popup.keyboard.press('ControlOrMeta+z');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('papilot:review-notes:ask-2') || '{}').notes?.length), 1, 'undo in popped-out New Task must never mutate Task B draft');
  await popup.close();
  await page.getByRole('button', { name: /^Manuscript/ }).first().click();

  // Touch browsers open a window as a tab over the workspace: the menu
  // offers none there, and dragging past the edge does not open one either.
  const tablet = await browser.newPage({ locale: 'en-US', viewport: { width: 1180, height: 820 }, isMobile: true, hasTouch: true });
  await tablet.addInitScript(() => { localStorage.setItem('papilot:project', 'paper'); localStorage.setItem('papilot:language', 'en'); localStorage.setItem('papilot:task', ''); });
  await tablet.goto(`http://127.0.0.1:${listener.port}`);
  const tabletPosition = tablet.locator('.panel-group').first().getByRole('button', { name: /^Panel position/ });
  await tabletPosition.click();
  await expect(tablet.getByRole('menuitemradio', { name: 'Dock on the left' })).toBeVisible();
  await expect(tablet.getByRole('menuitemradio', { name: 'Open in a new window' })).toHaveCount(0);
  await tablet.keyboard.press('Escape');
  const tabletHandle = await box(tabletPosition);
  await tablet.mouse.move(tabletHandle.x + 14, tabletHandle.y + 14); await tablet.mouse.down();
  await tablet.mouse.move(-60, 400, { steps: 6 });
  await expect(tablet.locator('.dock-preview[data-zone=window]')).toHaveCount(0);
  await tablet.mouse.up();
  await tablet.close();

  // Each window remembers its own active group after focus moves to the
  // PDF. Working in a detached chat must not retarget the main shortcut.
  const multi = await browser.newPage({ locale: 'en-US', viewport: { width: 1400, height: 900 } });
  await multi.addInitScript(() => {
    localStorage.setItem('papilot:project', 'paper'); localStorage.setItem('papilot:language', 'en'); localStorage.setItem('papilot:task', '');
    localStorage.setItem('papilot:panels', JSON.stringify({ groups: [
      { id: 'g1', dock: 'right', tabs: ['new'], selected: 'new' },
      { id: 'g2', dock: 'right', tabs: ['chat:ask-1'], selected: 'chat:ask-1' },
      { id: 'g3', dock: 'left', tabs: ['chat:ask-2'], selected: 'chat:ask-2' },
    ], sizes: {} }));
  });
  await multi.goto(`http://127.0.0.1:${listener.port}`);
  const third = multi.locator('.panel-group[data-group="g3"]');
  await third.getByRole('button', { name: /^Panel position/ }).click();
  const [other] = await Promise.all([multi.waitForEvent('popup'), multi.getByRole('menuitemradio', { name: 'Open in a new window' }).click()]);
  await multi.locator('[data-tab="chat:ask-1"] [role=tab]').focus();
  await other.locator('[data-tab="chat:ask-2"] [role=tab]').focus();
  await multi.locator('.pdf-container').focus();
  assert.equal(await closeTabRequest(multi), true);
  await expect(multi.locator('[data-tab="chat:ask-1"]')).toHaveCount(0);
  await expect(other.locator('[data-tab="chat:ask-2"]')).toHaveCount(1);
  await expect(multi.locator('[data-tab="new"] [role=tab]')).toBeFocused();
  assert.equal(await closeTabRequest(multi), false, 'no closable tabs in this window leaves native window closing available');
  await other.close(); await multi.close();

  // In a narrow window, closing a tab in the back from the middle button
  // leaves the tab being read in front, though another group's selection
  // would otherwise take its place.
  const narrow = await browser.newPage({ locale: 'en-US', viewport: { width: 800, height: 900 } });
  await narrow.addInitScript(() => {
    localStorage.setItem('papilot:project', 'paper'); localStorage.setItem('papilot:language', 'en'); localStorage.setItem('papilot:task', '');
    localStorage.setItem('papilot:panels', JSON.stringify({ groups: [
      { id: 'g1', dock: 'right', tabs: ['new', 'chat:ask-1'], selected: 'new' },
      { id: 'g2', dock: 'right', tabs: ['chat:ask-2'], selected: 'chat:ask-2' },
    ], sizes: {} }));
  });
  await narrow.goto(`http://127.0.0.1:${listener.port}`);
  const narrowTab = id => narrow.locator(`[data-tab="${id}"] [role=tab]`);
  await narrowTab('chat:ask-2').click();
  await expect(narrowTab('chat:ask-2')).toHaveAttribute('aria-selected', 'true');
  await narrowTab('chat:ask-1').click({ button: 'middle' });
  await expect(narrowTab('chat:ask-1')).toHaveCount(0);
  await expect(narrowTab('chat:ask-2')).toHaveAttribute('aria-selected', 'true');
  await narrow.close();

  assert.deepEqual(errors, []);
  console.log('PASS: the side panels are tab groups: tabs move between groups, split, dock on an edge or float, by dragging or from the menu; opened tasks reuse one italic preview tab until kept by double-click, composer interaction, dragging, or the tab context menu; groups dock right, left and at the bottom, float, move, resize, fill the window, hide, open in a window of their own from the menu or by dragging out and dock again when it closes, cancel with Escape, keep their place across reloads, narrow windows and the move from the panel saved before, and reset');
} catch (error) {
  if (errors.length) console.error('Page errors:', errors);
  await shot('failure').catch(() => {});
  throw error;
} finally {
  await browser?.close();
  await server?.close();
  updates?.close();
  workspace?.close();
  store?.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
