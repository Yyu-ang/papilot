// A change's source, edited in the workspace's editor beside a task's review:
// the real review engine and Papilot routes with a real LaTeX paper; only the
// agent is replaced. All files and servers belong to this disposable fixture.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { chromium, expect } from '../engine/node_modules/@playwright/test/index.mjs';
import { Fixture, METHOD } from '../engine/tests/ts/helpers.ts';
import { createServer } from '../engine/src/server.ts';

const f = new Fixture();
process.env.PAPILOT_DATA = path.join(f.base, 'data');
const [{ Store }, { Workspace }, { Manuscripts }, { buildApp, gitQueue }, { AGENT_IDS }] = await Promise.all([
  import('../src/server/store.ts'), import('../src/server/workspace.ts'), import('../src/server/manuscript.ts'),
  import('../src/server/app.ts'), import('../src/shared.ts'),
]);
f.write('paper/main.tex', '\\documentclass{article}\n\\begin{document}\n\\input{sections/method}\n\\end{document}\n');
f.write('paper/figures/table.tex', '% Editable figure table\nFigure table text.\n');
f.write('paper/refs.bib', '@article{demo2026,\n  title={Demo Reference},\n  author={Author, A.},\n  year={2026}\n}\n');
f.write('paper/crlf.tex', 'Windows line one.\r\nWindows line two.\r\n');
const BEFORE = '\\section{First}\nOriginal first paragraph.\n\\newpage\n\\section{Second}\nOriginal second paragraph.\n\\newpage\n\\section{Third}\nOriginal third paragraph.\n\\input{figures/table}\n';
f.write(METHOD, BEFORE);
f.repo.run(['add', '-A']); f.repo.run(['commit', '-qm', 'Three pages']);
const app = f.app(); await app.ready;
const task = app.tasks.create('sources', 'Edit three pages', [], ['paper'], true);
f.edit(task, METHOD, 'Original first', 'Proposed first');
f.edit(task, METHOD, 'Original second', 'Proposed second');
f.edit(task, METHOD, 'Original third', 'Proposed third');
app.publisher.submit(task.name); await app.publisher.join();
assert.equal(app.review.latestRound(task.name)?.visuals, 'ready');
const engine = createServer(app);
await engine.listen({ host: '127.0.0.1', port: 0 });
app.url = `http://127.0.0.1:${engine.server.address().port}`;
const call = async (route, body) => {
  const response = await fetch(app.url + route, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Review-Token': app.csrf }, body: JSON.stringify(body) });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error || response.statusText), { statusCode: response.status, ...(typeof result.code === 'string' ? { code: result.code } : {}) });
  return result;
};
const client = { url: app.url, token: app.csrf, get: route => call(route), post: (route, body = {}) => call(route, body) };
const clients = new Map([[f.root, client]]);
const connectReview = async root => clients.get(root) ?? client;
class Agent extends EventEmitter { ready = false; close() {} }
const store = new Store(':memory:');
const workspace = new Workspace(store, new Agent(), connectReview, Object.fromEntries(AGENT_IDS.filter(id => id !== 'codex').map(id => [id, new Agent()])));
store.saveProject({ id: 'paper', path: f.root, name: 'Paper', createdAt: 1 });
store.saveTask({ id: 'sources', projectId: 'paper', name: task.name, title: task.title, instructions: '', worktree: task.worktree, threadId: null, turnId: null, model: null, status: 'reviewing', deferred: true, createdAt: 1, updatedAt: 1, feedbackCursor: 0, error: null, review: null });
await workspace.refresh('sources');
const manuscripts = new Manuscripts();
manuscripts.predict = async () => {};
const listener = { kind: 'local', port: 0, publicOrigin: '', owner: '' };
const server = await buildApp({ precompileIdleMs: 600_000, listener, store, workspace, manuscripts, csrf: 'fixture', serialGit: gitQueue(), dist: path.resolve('dist'), version: 'test', connectReview });
await server.listen({ host: '127.0.0.1', port: 0 });
listener.port = server.server.address().port;
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const errors = [];
const worktree = () => fs.readFileSync(path.join(task.worktree, METHOD), 'utf8');
try {
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 950 } });
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', response => { if (response.status() >= 500) errors.push(`${response.status()} ${response.url()}`); });
  await page.addInitScript(() => {
    if (!localStorage.getItem('papilot:task')) localStorage.setItem('papilot:task', 'sources');
    if (!localStorage.getItem('papilot:project')) localStorage.setItem('papilot:project', 'paper');
    if (!localStorage.getItem('papilot:language')) localStorage.setItem('papilot:language', 'en');
  });
  await page.goto(`http://127.0.0.1:${listener.port}`);
  // The chat and the source editor are tabs of one side panel group, which
  // keeps its id while it moves (check-panel-docking.mjs covers the groups).
  const viewer = page.frameLocator('.review-frame'), side = page.locator('.panel-group[data-group="g1"]');
  await expect(viewer.locator('.change.current')).toBeVisible({ timeout: 60000 });

  // The chat's group docks on the left beside the review, or floats over it
  // with the review still usable around it.
  const layout = page.locator('.panel-layout'), review = page.locator('#review-panel');
  const position = side.getByRole('button', { name: /^Panel position/ });
  const rect = locator => locator.evaluate(element => element.getBoundingClientRect().toJSON());
  await expect(side.locator('#conversation-panel')).toBeVisible();
  await position.click(); await page.getByRole('menuitemradio', { name: 'Dock on the left' }).click();
  await expect(side).toHaveAttribute('data-dock', 'left');
  assert.ok((await rect(side)).right <= (await rect(review)).left + 1, 'the chat is left of the review');
  await page.screenshot({ path: 'test-results/task-dock-left.png' });
  await position.click(); await page.getByRole('menuitemradio', { name: 'Float over the page' }).click();
  await expect(side).toHaveAttribute('data-dock', 'float');
  assert.equal(Math.round((await rect(review)).width), Math.round((await rect(layout)).width), 'the review takes the whole width');
  await expect(viewer.locator('.change.current')).toBeVisible();
  await page.screenshot({ path: 'test-results/task-dock-float.png' });
  // Its tabs' empty space moves it.
  const strip = await rect(side.locator('.panel-strip')), before = await rect(side), button = await rect(position);
  await page.mouse.move(button.x - 30, strip.y + strip.height / 2); await page.mouse.down();
  await page.mouse.move(button.x - 230, strip.y + strip.height / 2 + 100, { steps: 6 }); await page.mouse.up();
  await expect.poll(async () => { const after = await rect(side); return [Math.round(after.x - before.x), Math.round(after.y - before.y)]; }).toEqual([-200, 100]);
  // Its own window: the review takes the whole width and its toolbar brings
  // the chat forward; closing the window docks the chat where it was.
  const [chatWindow] = await Promise.all([page.waitForEvent('popup'), position.click().then(() => page.getByRole('menuitemradio', { name: 'Open in a new window' }).click())]);
  await expect(side).toHaveCount(0);
  await expect(chatWindow.locator('#conversation-panel .composer textarea')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Show panel window' })).toBeVisible();
  await chatWindow.screenshot({ path: 'test-results/task-dock-window.png' });
  await chatWindow.close();
  await expect(side).toHaveAttribute('data-dock', 'float');
  // Filling the window brings the chat back from its own.
  const [again] = await Promise.all([page.waitForEvent('popup'), position.click().then(() => page.getByRole('menuitemradio', { name: 'Open in a new window' }).click())]);
  await again.locator('.panel-group').getByRole('button', { name: /^Panel position/ }).click();
  await again.getByRole('menuitemradio', { name: 'Fill the window' }).click();
  await expect.poll(() => again.isClosed()).toBe(true);
  await expect(layout).toHaveAttribute('data-filled');
  await expect(side.locator('#conversation-panel .composer textarea')).toBeVisible();
  await position.click(); await page.getByRole('menuitemradio', { name: 'Float over the page' }).click();
  await expect(layout).not.toHaveAttribute('data-filled');
  await position.click(); await page.getByRole('menuitem', { name: 'Reset panel layout' }).click();
  await expect(side).toHaveAttribute('data-dock', 'right');

  // The panels hide; Show panels brings them back, and choosing the open
  // task again brings its chat forward after another tab; the chat's group
  // fills the window from its menu.
  await page.getByRole('button', { name: 'Hide panels', exact: true }).click();
  await expect(layout).toHaveAttribute('data-hidden');
  await expect(side).toBeHidden();
  await page.screenshot({ path: 'test-results/task-chat-hidden.png' });
  await page.getByRole('button', { name: 'Show panels', exact: true }).click();
  await expect(layout).not.toHaveAttribute('data-hidden');
  await side.getByRole('tab', { name: 'New task' }).click();
  await page.locator('.task-link.active').click();
  await expect(side.getByRole('tab', { name: 'Edit three pages' })).toHaveAttribute('aria-selected', 'true');
  await position.click(); await page.getByRole('menuitemradio', { name: 'Fill the window' }).click();
  await expect(layout).toHaveAttribute('data-filled');
  await expect(position).toHaveAccessibleName(/Filling the window/);
  await position.click(); await page.getByRole('menuitemradio', { name: 'Dock on the right' }).click();
  await expect(layout).not.toHaveAttribute('data-filled');

  // LaTeX on a change opens its file beside the chat, at the change, not in the card.
  await viewer.locator('.change.current .source-toggle').click();
  const tab = side.getByRole('tab', { name: 'method.tex' }), chat = side.getByRole('tab', { name: 'Edit three pages' });
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  await expect(tab).toHaveAttribute('title', `${METHOD} · Edit three pages`);
  await expect(viewer.locator('.change.current .source'), 'the card shows no source of its own').toHaveCount(0);
  const editor = side.locator('.cm-editor'), field = side.locator('.cm-content');
  await expect(editor).toBeVisible();
  await expect(side.locator('.composer-wrap'), 'the editor takes the chat\'s place').toBeHidden();
  const text = () => field.evaluate(content => [...content.querySelectorAll('.cm-line')].map(line => line.textContent.replace(/\u200b/g, '')).join('\n'));
  await expect(field).toBeFocused();

  // The round's changes show in the text as the review's cards: a header
  // with the card's title and actions, the line as it was, the line now.
  const cards = side.locator('.cm-review-card');
  await expect(cards).toHaveCount(3);
  await expect(cards.locator('.cm-review-title')).toHaveText(['Change 1', 'Change 2', 'Change 3']);
  await expect(cards.first().locator('.cm-review-before')).toHaveText('Original first paragraph.');
  await expect(cards.first().locator('.cm-review-before')).toHaveAttribute('data-label', 'Before');
  await expect(side.locator('.cm-review-removed')).toHaveText(['Original', 'Original', 'Original']);
  await expect(side.locator('.cm-line.cm-review-after')).toHaveCount(3);
  await expect(side.locator('.cm-line.cm-review-after').first()).toHaveAttribute('data-label', 'After');
  await expect(side.locator('.cm-review-added')).toHaveText(['Proposed', 'Proposed', 'Proposed']);
  await expect(cards.first().locator('.cm-review-buttons button')).toHaveCount(3);
  await expect(side.locator('.cm-change-bar'), 'bars mark what the task changed').toHaveCount(3);
  await page.screenshot({ path: 'test-results/task-source-review.png' });

  // Accepting in the review while Task Source is open follows the next change
  // in the editor without stealing keyboard focus, so Cmd/Ctrl+Z undoes it.
  await viewer.locator('[data-stop="0"] .change-number').click();
  await viewer.locator('[data-stop="0"] button.accept').click();
  await expect.poll(() => app.review.pageState(task.name).decisions.c001).toBe('accepted');
  await expect(viewer.locator('.change.current')).toHaveAttribute('data-stop', '1');
  await page.waitForTimeout(150);
  await expect(field).not.toBeFocused();
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => app.review.pageState(task.name).decisions.c001).toBe('pending');
  await expect(viewer.locator('.change.current')).toHaveAttribute('data-stop', '0');

  // Dragging a quick Delete mark on the PDF while Task Source has an unsaved
  // edit must not transfer focus to CodeMirror, so Cmd/Ctrl+Z undoes the mark
  // and leaves the unsaved source edit untouched.
  await side.locator('.cm-line', { hasText: 'first paragraph' }).click();
  await page.keyboard.type('DIRTY ');
  await expect.poll(text).toContain('DIRTY ');
  const deleteTool = page.locator('.review-marking-rail').getByRole('button', { name: 'Delete', exact: true });
  await deleteTool.click();
  await expect(deleteTool).toHaveAttribute('aria-pressed', 'true');
  const markGlyph = viewer.locator('.change[data-stop="0"] .after .pdf-glyph').first();
  await expect(markGlyph).toBeVisible();
  await markGlyph.scrollIntoViewIfNeeded();
  const glyphBox = await markGlyph.boundingBox();
  await page.mouse.move(glyphBox.x + 2, glyphBox.y + glyphBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(glyphBox.x + Math.max(4, Math.min(glyphBox.width - 2, 120)), glyphBox.y + glyphBox.height / 2, { steps: 4 });
  await page.mouse.up();
  await expect(viewer.locator('.review-note-tag[data-kind="delete"]')).toHaveCount(1);
  await expect(field).not.toBeFocused();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(viewer.locator('.review-note-tag[data-kind="delete"]')).toHaveCount(0);
  assert.ok((await text()).includes('DIRTY '), 'undoing a quick mark must not undo an unsaved Task Source edit');
  await page.locator('.review-marking-rail').getByRole('button', { name: 'Select', exact: true }).click();
  await side.locator('.cm-line', { hasText: 'DIRTY ' }).click();
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(text).not.toContain('DIRTY ');

  // The caret on a change makes it the review's current change.
  await side.locator('.cm-line', { hasText: 'third paragraph' }).click();
  await expect(viewer.locator('.change.current')).toHaveAttribute('data-stop', '2');

  // Accepting in the editor decides the change in the review; its marks go.
  // The editor does so in a window of its own too, where its caret still
  // picks the review's current change; closing the window brings it back.
  const [popup] = await Promise.all([page.waitForEvent('popup'), side.getByRole('button', { name: 'Open in a new window' }).click()]);
  const outCards = popup.locator('.cm-review-card');
  await expect(outCards).toHaveCount(3);
  await outCards.nth(0).locator('.cm-review-accept').click();
  await expect.poll(() => app.review.pageState(task.name).decisions.c001).toBe('accepted');
  await expect(outCards).toHaveCount(2);
  await popup.locator('.cm-line', { hasText: 'first paragraph' }).click();
  await expect(viewer.locator('.change.current')).toHaveAttribute('data-stop', '0');
  await popup.locator('.cm-line', { hasText: 'third paragraph' }).click();
  await expect(viewer.locator('.change.current')).toHaveAttribute('data-stop', '2');
  await popup.screenshot({ path: 'test-results/task-source-popout.png' });
  await popup.close();
  await expect(cards).toHaveCount(2);
  await expect(side.locator('.cm-review-removed')).toHaveCount(2);

  // Rejecting returns the task's text, which the editor then shows. Reopening
  // the same file from another change while that Reject refresh is in flight
  // must not cancel the pending refresh.
  let releaseMethodRefresh, methodRefreshHeld;
  const heldMethodRefresh = new Promise(resolve => { methodRefreshHeld = resolve; });
  const gateMethodRefresh = new Promise(resolve => { releaseMethodRefresh = resolve; });
  let methodRefreshIntercepted = false;
  const methodRefreshRoute = async route => {
    if (route.request().method() === 'GET' && !methodRefreshIntercepted) {
      methodRefreshIntercepted = true;
      const response = await route.fetch();
      methodRefreshHeld();
      await gateMethodRefresh;
      await route.fulfill({ response });
      return;
    }
    await route.continue();
  };
  await page.route('**/api/tasks/sources/source*', methodRefreshRoute);
  await cards.nth(0).locator('.cm-review-reject').click();
  await expect.poll(() => app.review.pageState(task.name).decisions.c002).toBe('rejected');
  await expect.poll(worktree, { timeout: 60000 }).toContain('Original second paragraph.');
  await heldMethodRefresh;
  await viewer.locator('[data-stop="2"] .source-toggle').click();
  releaseMethodRefresh();
  await expect.poll(text, { timeout: 30000 }).toContain('Original second paragraph.');
  await page.unroute('**/api/tasks/sources/source*', methodRefreshRoute);
  await expect(cards, 'the change after it keeps its place and its card').toHaveCount(1);
  await expect(cards.locator('.cm-review-title')).toHaveText('Change 3');
  await expect(side.locator('.cm-review-added')).toHaveText(['Proposed']);
  await expect(side.locator('.cm-line', { hasText: 'third paragraph' }).locator('.cm-review-added')).toHaveText('Proposed');

  // Comment starts a comment on the card, which is written in the chat.
  await cards.locator('.cm-review-comment').click();
  await expect(viewer.locator('.change.current')).toHaveAttribute('data-stop', '2');
  await expect(chat).toHaveAttribute('aria-selected', 'true');
  await expect(side.locator('.review-draft')).toBeVisible();
  await expect(side.locator('.review-draft-location'), 'the comment is on the card\'s change').toContainText('Page 3');
  await tab.click();
  await expect.poll(() => app.review.latestRound(task.name)?.visuals, { timeout: 90000 }).toBe('ready');

  // Typing marks the tab; the chat keeps its place, and so does the draft.
  await side.locator('.cm-line', { hasText: 'third paragraph' }).click();
  await page.keyboard.press('End');
  await page.keyboard.type(' Typed in Papilot.');
  const unsaved = side.locator('[data-tab="task-source"] .panel-tab-close[data-dirty]');
  await expect(unsaved).toHaveAttribute('title', /^Unsaved/);
  await chat.click();
  await expect(side.locator('.composer-wrap')).toBeVisible();
  await expect(editor).toBeHidden();
  await tab.click();
  await expect.poll(text).toContain('Proposed third paragraph. Typed in Papilot.');
  fs.mkdirSync('test-results', { recursive: true });
  await page.screenshot({ path: 'test-results/task-source-edit.png' });

  // ⌘S writes the task's file, without an agent, and reviews it in a new round.
  const round = app.review.latestRound(task.name).number;
  await field.press('ControlOrMeta+s');
  await expect.poll(worktree, { timeout: 60000 }).toContain('Proposed third paragraph. Typed in Papilot.');
  assert.equal(fs.readFileSync(path.join(f.root, METHOD), 'utf8'), BEFORE, 'the manuscript itself is untouched');
  await expect(unsaved, 'a saved file has no dot').toHaveCount(0);
  await expect.poll(() => app.review.latestRound(task.name)?.number, { timeout: 90000 }).toBeGreaterThan(round);
  await expect.poll(() => app.review.latestRound(task.name)?.visuals, { timeout: 90000 }).toBe('ready');
  await expect(viewer.locator('.change').last()).toContainText('Typed in Papilot', { timeout: 60000 });
  await expect(viewer.locator('.change .source'), 'saving in the workspace editor never auto-opens an inline source card').toHaveCount(0);
  await expect(side.locator('.cm-review-added').last(), 'the new round\'s changes show in the text').toContainText('Typed in Papilot', { timeout: 30000 });
  await page.screenshot({ path: 'test-results/task-source-saved.png' });
  await expect(side.locator('.source-panel-error')).toHaveCount(0);

  // Closing the tab returns to the chat.
  await side.locator('[data-tab="task-source"] .panel-tab-close').click();
  await expect(tab).toHaveCount(0);
  await expect(chat).toHaveAttribute('aria-selected', 'true');
  await expect(side.locator('.composer-wrap')).toBeVisible();

  // Keep the live editor open with an unsaved draft while transitioning to an
  // earlier round: the live draft must persist, navigating between historical
  // changes must stay on the read-only historical snapshot (never silently
  // reopening the live worktree), and returning to the live round restores the draft.
  await viewer.locator('.change.current .source-toggle').click();
  await expect(side.getByRole('tab', { name: 'method.tex' })).toHaveAttribute('aria-selected', 'true');
  await side.locator('.cm-line', { hasText: 'Typed in Papilot.' }).click();
  await page.keyboard.type('LIVE_DRAFT_KEEP ');
  await expect.poll(text).toContain('LIVE_DRAFT_KEEP ');

  await viewer.locator('body').evaluate((_el, round) => {
    const url = new URL(location.href);
    url.searchParams.set('round', String(round));
    url.searchParams.set('history', '1');
    location.href = url.toString();
  }, round);
  await expect(viewer.locator('.banner').filter({ hasText: 'Viewing earlier changes.' })).toBeVisible({ timeout: 60000 });
  await expect(viewer.locator('.change.current')).toBeVisible({ timeout: 60000 });
  await viewer.locator('.change.current .source-toggle').click();
  await expect(side.getByRole('tab', { name: 'method.tex' }), 'an earlier round opens the workspace editor').toHaveAttribute('aria-selected', 'true');
  await expect(side.locator('.source-panel')).toHaveAttribute('data-readonly', 'true');
  await expect(side.locator('.source-panel-note')).toHaveText('Read-only');
  await expect(side.locator('.source-panel-save')).toHaveCount(0);
  await expect.poll(text).toContain('Proposed third paragraph.');
  assert.ok(!(await text()).includes('Typed in Papilot.'), 'historical snapshot shows round 1 text rather than round 2');
  assert.ok(!(await text()).includes('LIVE_DRAFT_KEEP '), 'historical snapshot never retains unsaved live draft');
  await expect(viewer.locator('.change.current .source'), 'no inline source card is rendered').toHaveCount(0);
  // Picking another change while in History must keep the historical read-only snapshot.
  await viewer.locator('.change[data-stop="0"] .change-number').click();
  await expect(side.locator('.source-panel')).toHaveAttribute('data-readonly', 'true');
  assert.ok(!(await text()).includes('Typed in Papilot.'), 'historical follow navigation stays on round 1 snapshot');

  // Returning to the latest round restores the preserved live draft cleanly.
  await viewer.getByRole('button', { name: 'Back to review', exact: true }).click();
  await expect(viewer.locator('.change.current')).toBeVisible({ timeout: 60000 });
  await viewer.locator('.change.current .source-toggle').click();
  await expect(side.locator('.source-panel')).not.toHaveAttribute('data-readonly', 'true');
  await expect.poll(text).toContain('LIVE_DRAFT_KEEP ');
  await side.locator('.cm-line', { hasText: 'LIVE_DRAFT_KEEP ' }).click();
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(text).not.toContain('LIVE_DRAFT_KEEP ');

  // Delayed save while switching to an earlier round with the same pre-save
  // revision must leave the historical snapshot strictly read-only and clean.
  const preSaveRead = app.sourceEdits.readFile(task.name, METHOD);
  let releaseDelayedSave, delayedSaveStarted;
  const saveStarted = new Promise(resolve => { delayedSaveStarted = resolve; });
  const saveGate = new Promise(resolve => { releaseDelayedSave = resolve; });
  let delayedSaveIntercepted = false;
  const delaySaveRoute = async route => {
    if (route.request().method() === 'POST' && !delayedSaveIntercepted) {
      delayedSaveIntercepted = true;
      const response = await route.fetch();
      delayedSaveStarted();
      await saveGate;
      await route.fulfill({ response });
      return;
    }
    if (route.request().method() === 'GET' && new URL(route.request().url()).searchParams.has('round')) {
      const response = await route.fetch();
      const body = await response.json();
      await route.fulfill({ response, json: { ...body, revision: preSaveRead.revision, readOnly: true } });
      return;
    }
    await route.continue();
  };
  await page.route('**/api/tasks/sources/source*', delaySaveRoute);
  await side.locator('.cm-line', { hasText: 'Typed in Papilot.' }).click();
  await page.keyboard.press('End');
  await page.keyboard.type(' Delayed save.');
  await field.press('ControlOrMeta+s');
  await saveStarted;
  await viewer.locator('body').evaluate((_el, round) => {
    const url = new URL(location.href);
    url.searchParams.set('round', String(round));
    url.searchParams.set('history', '1');
    location.href = url.toString();
  }, round);
  await expect(viewer.locator('.banner').filter({ hasText: 'Viewing earlier changes.' })).toBeVisible({ timeout: 60000 });
  await viewer.locator('.change.current .source-toggle').click();
  await expect(side.locator('.source-panel')).toHaveAttribute('data-readonly', 'true');
  releaseDelayedSave();
  await app.publisher.join();
  await page.waitForTimeout(200);
  await expect(side.locator('.source-panel')).toHaveAttribute('data-readonly', 'true');
  await expect(side.locator('.cm-content')).toHaveAttribute('aria-readonly', 'true');
  await expect(side.locator('.source-panel-note')).toHaveText('Read-only');
  await expect(side.locator('[data-tab="task-source"] .panel-tab-close[data-dirty]')).toHaveCount(0);
  assert.ok(!(await text()).includes('Delayed save.'), 'delayed save response never overwrites open historical snapshot');
  await page.unroute('**/api/tasks/sources/source*', delaySaveRoute);
  await viewer.getByRole('button', { name: 'Back to review', exact: true }).click();
  await expect(viewer.locator('.change.current')).toBeVisible({ timeout: 60000 });
  await viewer.locator('.change.current .source-toggle').click();
  await expect(side.locator('.source-panel')).not.toHaveAttribute('data-readonly', 'true');
  await expect.poll(text).toContain('Delayed save.');

  await side.locator('.cm-line', { hasText: 'Typed in Papilot.' }).click();
  await page.keyboard.type('STALE_DRAFT ');
  await expect.poll(text).toContain('STALE_DRAFT ');
  const externalText = worktree().replace('Proposed first', 'Externally edited first');
  fs.writeFileSync(path.join(task.worktree, METHOD), externalText);
  await field.press('ControlOrMeta+s');
  await expect(side.locator('.source-panel-error')).toBeVisible({ timeout: 30000 });
  assert.ok((await text()).includes('STALE_DRAFT '), 'stale-write refusal retains the unsaved draft');
  assert.equal(worktree(), externalText, 'stale save does not overwrite external disk edit');
  await side.getByRole('button', { name: 'Load the current source', exact: true }).click();
  await expect.poll(text).toContain('Externally edited first');
  await expect(side.locator('.source-panel-error')).toHaveCount(0);

  // Compile failure inserts a failed round while keeping the workspace editor editable;
  // repairing the LaTeX and saving again recovers a clean PDF round.
  const brokenMacro = '\\input{missing-task-source-repair-fixture}';
  const roundBeforeFail = app.review.latestRound(task.name).number;
  await side.locator('.cm-line', { hasText: 'Typed in Papilot.' }).click();
  await page.keyboard.press('End');
  await page.keyboard.type(' ' + brokenMacro);
  await field.press('ControlOrMeta+s');
  await expect.poll(() => app.publisher.current(task.name)?.status, { timeout: 90000 }).toBe('failed');
  const failedRound = app.review.latestRound(task.name);
  assert.ok(failedRound && failedRound.number > roundBeforeFail, 'failed save publishes a failed round');
  assert.equal(failedRound.visuals, 'failed');
  // Repair the broken include in the still-open workspace editor and save again.
  await side.locator('.cm-line', { hasText: brokenMacro }).click();
  await page.keyboard.press('End');
  for (let i = 0; i < (' ' + brokenMacro).length; i++) await page.keyboard.press('Backspace');
  await field.press('ControlOrMeta+s');
  await expect.poll(() => app.review.latestRound(task.name)?.number, { timeout: 90000 }).toBeGreaterThan(failedRound.number);
  await expect.poll(() => app.review.latestRound(task.name)?.visuals, { timeout: 90000 }).toBe('ready');
  await side.locator('[data-tab="task-source"] .panel-tab-close').click();

  // Side-by-Side source button dispatches to the workspace editor without leaving Side-by-Side.
  const sideBySide = viewer.getByRole('button', { name: 'Side by side', exact: true });
  await expect(sideBySide).toBeVisible();
  await sideBySide.click();
  await expect(sideBySide).toHaveAttribute('aria-pressed', 'true');
  await viewer.getByRole('button', { name: /^Change \d+$/ }).first().click();
  const compareSource = viewer.locator('.compare-actions .source-toggle');
  await expect(compareSource).toBeVisible({ timeout: 30000 });
  await compareSource.click();
  await expect(side.getByRole('tab', { name: 'method.tex' })).toHaveAttribute('aria-selected', 'true');
  await expect(sideBySide).toHaveAttribute('aria-pressed', 'true');
  await side.locator('[data-tab="task-source"] .panel-tab-close').click();
  await sideBySide.click();
  await expect(sideBySide).toHaveAttribute('aria-pressed', 'false');

  // Identical rendered output, figure .tex files (kind: "figure", whole_file,
  // no text_ops), bibliography (.bib), CRLF files, and strip-free unmapped
  // changes never open inline source; explicit inspection always routes to
  // the workspace editor, and Reject/Undo refreshes already-open files.
  const quiet = app.tasks.create('quiet', 'Quiet source edits', [], ['paper'], true);
  f.edit(quiet, 'paper/main.tex', '\\documentclass{article}\n', '\\documentclass{article}\n\\newcommand{\\unusedhelper}{helper}\n');
  f.edit(quiet, METHOD, 'Original first paragraph.', 'Original first paragraph.% comment only');
  f.edit(quiet, 'paper/figures/table.tex', 'Figure table text.', 'Figure table text.% figure comment');
  f.edit(quiet, 'paper/refs.bib', 'year={2026}', 'year={2027}');
  fs.writeFileSync(path.join(quiet.worktree, 'paper/crlf.tex'), 'Windows line one.\r\nWindows line two edited.\r\n');
  fs.writeFileSync(path.join(quiet.worktree, 'paper/added-note.tex'), 'Newly added auxiliary note.\n');
  app.publisher.submit(quiet.name); await app.publisher.join();
  const quietDetail = app.review.roundDetail(quiet.name, 1);
  assert.equal(app.review.latestRound(quiet.name)?.visuals, 'ready');
  assert.ok(quietDetail.units.some(unit => unit.visual === 'identical'), 'real compile produces an identical unit');
  assert.ok(quietDetail.units.some(unit => unit.visual === 'unmapped'), 'real compile produces an unmapped unit');
  assert.ok(quietDetail.units.some(unit => unit.file === 'paper/figures/table.tex' && unit.kind === 'figure' && unit.whole_file), 'figure .tex produces a whole-file figure unit');
  store.saveTask({ id: 'quiet', projectId: 'paper', name: quiet.name, title: quiet.title, instructions: '', worktree: quiet.worktree, threadId: null, turnId: null, model: null, status: 'reviewing', deferred: true, createdAt: 2, updatedAt: 2, feedbackCursor: 0, error: null, review: null });
  await workspace.refresh('quiet');

  // Broken-baseline sourceOnly recovery task: baseline cannot compile while
  // the task's fix compiles cleanly.
  const fBroken = new Fixture();
  let engineBroken;
  try {
    fBroken.write('paper/main.tex', '\\documentclass{article}\n\\input{missing-task-source-input}\n\\begin{document}\n\\input{sections/method}\n\\end{document}\n');
    fBroken.write(METHOD, '\\section{Method}\nBaseline text.\n');
    fBroken.repo.run(['add', '-A']); fBroken.repo.run(['commit', '-qm', 'Broken baseline']);
    const appBroken = fBroken.app(); await appBroken.ready;
    const fixTask = appBroken.tasks.create('fix-baseline', 'Repair broken baseline', [], ['paper'], true);
    fBroken.edit(fixTask, 'paper/main.tex', '\\input{missing-task-source-input}\n', '');
    appBroken.publisher.submit(fixTask.name); await appBroken.publisher.join();
    assert.equal(appBroken.review.roundDetail(fixTask.name, 1).sourceOnly, true);
    engineBroken = createServer(appBroken);
    await engineBroken.listen({ host: '127.0.0.1', port: 0 });
    appBroken.url = `http://127.0.0.1:${engineBroken.server.address().port}`;
    const callBroken = async (route, body) => {
      const response = await fetch(appBroken.url + route, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Review-Token': appBroken.csrf }, body: JSON.stringify(body) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || response.statusText);
      return result;
    };
    const clientBroken = { url: appBroken.url, token: appBroken.csrf, get: route => callBroken(route), post: (route, body = {}) => callBroken(route, body) };
    clients.set(fBroken.root, clientBroken);
    store.saveProject({ id: 'broken-paper', path: fBroken.root, name: 'Broken Paper', createdAt: 2 });
    store.saveTask({ id: 'fix-baseline', projectId: 'broken-paper', name: fixTask.name, title: fixTask.title, instructions: '', worktree: fixTask.worktree, threadId: null, turnId: null, model: null, status: 'reviewing', deferred: true, createdAt: 3, updatedAt: 3, feedbackCursor: 0, error: null, review: null });
    await workspace.refresh('fix-baseline');

    // Open the quiet task in Papilot and verify zero auto inline source cards.
    await page.evaluate(() => { localStorage.setItem('papilot:task', 'quiet'); localStorage.setItem('papilot:project', 'paper'); });
    await page.reload();
    await expect(viewer.locator('.change').first()).toBeVisible({ timeout: 60000 });
    await expect(viewer.locator('.change .source'), 'identical/unmapped edits never auto-open inline source').toHaveCount(0);
    await expect(viewer.locator('.comparison-notice[data-reason="identical"]').first()).toContainText('No visible change in the PDF.');
    await expect(viewer.locator('.comparison-notice[data-reason="unmapped"]').first()).toContainText('No PDF preview for this source change.');
    await page.screenshot({ path: 'test-results/task-source-quiet-light.png' });
    // .bib and CRLF files route cleanly to the workspace editor (CRLF without shifted inline review cards).
    const bibCard = viewer.locator('.change').filter({ hasText: 'refs.bib' });
    await bibCard.locator('.source-toggle').click();
    await expect(side.getByRole('tab', { name: 'refs.bib' })).toHaveAttribute('aria-selected', 'true');
    await expect.poll(text).toContain('year={2027}');
    const crlfCard = viewer.locator('.change').filter({ hasText: 'crlf.tex' });
    await crlfCard.locator('.source-toggle').click();
    await expect(side.getByRole('tab', { name: 'crlf.tex' })).toHaveAttribute('aria-selected', 'true');
    await expect.poll(text).toContain('Windows line two edited.');
    await expect(side.locator('.cm-review-card'), 'CRLF files omit inline review overlays').toHaveCount(0);
    // Explicit Show LaTeX source on a figures/*.tex whole-file change routes to Papilot's workspace editor, not inline source.
    const figureCard = viewer.locator('.change').filter({ hasText: 'table.tex' });
    await figureCard.locator('.comparison-notice[data-reason="identical"]').getByRole('button', { name: 'Show LaTeX source', exact: true }).click();
    await expect(side.getByRole('tab', { name: 'table.tex' })).toHaveAttribute('aria-selected', 'true');
    await expect(side.locator('.cm-editor')).toBeVisible();
    await expect.poll(text).toContain('Figure table text.% figure comment');
    await expect(viewer.locator('.change .source'), 'figure .tex source inspection opens the workspace editor, not an inline card').toHaveCount(0);
    // Dark theme visual check.
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(viewer.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.screenshot({ path: 'test-results/task-source-quiet-dark.png' });
    await page.emulateMedia({ colorScheme: 'light' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await expect(viewer.locator('html')).toHaveAttribute('data-theme', 'light');
    // Accept the other quiet changes except table.tex and added-note.tex, then
    // verify in-place Reject/Undo on table.tex (no text_ops) and confirmed removal +
    // draft recovery on an already-open added file (added-note.tex).
    const otherQuietUnits = quietDetail.units
      .filter(unit => unit.file !== 'paper/figures/table.tex' && unit.file !== 'paper/added-note.tex')
      .map(unit => unit.id);
    await app.review.decide(quiet.name, { action: 'accept', changes: otherQuietUnits, round: 1 });
    await expect(viewer.getByRole('progressbar', { name: `${otherQuietUnits.length} of ${quietDetail.units.length} decided`, exact: true })).toBeVisible({ timeout: 15000 });
    const addedCard = viewer.locator('.change').filter({ hasText: 'added-note.tex' });
    await addedCard.locator('.change-number').click();
    await addedCard.locator('.actions button.accept').click();
    await expect(viewer.getByRole('progressbar', { name: `${otherQuietUnits.length + 1} of ${quietDetail.units.length} decided`, exact: true })).toBeVisible({ timeout: 15000 });
    // Now table.tex is the sole pending change, so Reject/Undo keeps it open in place.
    await figureCard.locator('.comparison-notice[data-reason="identical"]').getByRole('button', { name: 'Show LaTeX source', exact: true }).click();
    await expect(side.getByRole('tab', { name: 'table.tex' })).toHaveAttribute('aria-selected', 'true');
    await expect.poll(text).toContain('Figure table text.% figure comment');
    await figureCard.locator('.actions button.reject').click();
    await expect(side.getByRole('tab', { name: 'table.tex' })).toHaveAttribute('aria-selected', 'true');
    await expect.poll(text, { timeout: 30000 }).not.toContain('% figure comment');
    await expect.poll(text, { timeout: 30000 }).toContain('Figure table text.');
    await page.keyboard.press('ControlOrMeta+z');
    await expect(side.getByRole('tab', { name: 'table.tex' })).toHaveAttribute('aria-selected', 'true');
    await expect.poll(text, { timeout: 30000 }).toContain('Figure table text.% figure comment');
    // Undo added-note.tex's accept and accept table.tex so added-note.tex becomes the sole pending change.
    await page.keyboard.press('ControlOrMeta+z');
    await expect(viewer.getByRole('progressbar', { name: `${otherQuietUnits.length} of ${quietDetail.units.length} decided`, exact: true })).toBeVisible({ timeout: 15000 });
    await figureCard.locator('.change-number').click();
    await figureCard.locator('.actions button.accept').click();
    await expect(viewer.getByRole('progressbar', { name: `${otherQuietUnits.length + 1} of ${quietDetail.units.length} decided`, exact: true })).toBeVisible({ timeout: 15000 });
    // Open added-note.tex in a non-English locale (zh-Hans) so missing-file
    // detection relies on the machine-readable code/status rather than English copy,
    // verify rejecting clears the stale buffer while preserving the draft and Undo
    // recovers both, and verify an out-of-order late 404 response cannot defeat Undo.
    await page.evaluate(() => { localStorage.setItem('papilot:language', 'zh-Hans'); });
    await page.reload();
    await expect(viewer.locator('.change').filter({ hasText: 'added-note.tex' })).toBeVisible({ timeout: 60000 });
    const zhAddedCard = viewer.locator('.change').filter({ hasText: 'added-note.tex' });
    await zhAddedCard.locator('.change-number').click();
    await zhAddedCard.locator('.source-toggle').click();
    await expect(side.getByRole('tab', { name: 'added-note.tex' })).toHaveAttribute('aria-selected', 'true');
    await side.locator('.cm-line', { hasText: 'Newly added auxiliary note.' }).click();
    await page.keyboard.type('ADDED_DRAFT ');
    await expect.poll(text).toContain('ADDED_DRAFT ');
    await zhAddedCard.locator('.actions button.reject').click();
    await expect(side.locator('.source-panel-error')).toBeVisible({ timeout: 30000 });
    assert.ok(!/no longer exists/i.test((await side.locator('.source-panel-error').textContent()) || ''), 'error text is localized in zh-Hans');
    await expect(side.locator('.source-panel-editor')).toBeHidden();
    await page.keyboard.press('ControlOrMeta+z');
    await expect(side.locator('.source-panel-error')).toHaveCount(0, { timeout: 30000 });
    await expect(side.locator('.source-panel-editor')).toBeVisible();
    await expect.poll(text, { timeout: 30000 }).toContain('ADDED_DRAFT ');
    await side.locator('.cm-line', { hasText: 'ADDED_DRAFT ' }).click();
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(text).not.toContain('ADDED_DRAFT ');

    // Out-of-order race: hold the Reject 404 response until after Undo succeeds,
    // then release it and verify the stale 404 does not clear the restored editor.
    let releaseLate404, late404Held;
    const held404 = new Promise(resolve => { late404Held = resolve; });
    const gate404 = new Promise(resolve => { releaseLate404 = resolve; });
    let captured404 = false;
    const raceRoute = async route => {
      const response = await route.fetch();
      if (response.status() === 404 && !captured404) {
        captured404 = true;
        late404Held();
        await gate404;
      }
      await route.fulfill({ response });
    };
    await page.route('**/api/tasks/quiet/source*added-note.tex*', raceRoute);
    await zhAddedCard.locator('.actions button.reject').click();
    await held404;
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(() => app.review.pageState(quiet.name).decisions[quietDetail.units.find(u => u.file === 'paper/added-note.tex').id], { timeout: 15000 }).toBe('pending');
    releaseLate404();
    await page.waitForTimeout(250);
    await expect(side.locator('.source-panel-error')).toHaveCount(0);
    await expect(side.locator('.source-panel-editor')).toBeVisible();
    await expect.poll(text).toContain('Newly added auxiliary note.');
    await page.unroute('**/api/tasks/quiet/source*added-note.tex*', raceRoute);

    // Delayed initial read race: close the tab, start opening added-note.tex,
    // reject it while the initial GET is still pending, then release the stale
    // 200 response — it must revalidate and never expose the deleted file.
    await side.locator('[data-tab="task-source"] .panel-tab-close').click();
    let releaseInitialRead, initialReadHeld;
    const heldInitialRead = new Promise(resolve => { initialReadHeld = resolve; });
    const gateInitialRead = new Promise(resolve => { releaseInitialRead = resolve; });
    let initialReadIntercepted = false;
    const initialReadRoute = async route => {
      if (!initialReadIntercepted) {
        initialReadIntercepted = true;
        const response = await route.fetch();
        initialReadHeld();
        await gateInitialRead;
        await route.fulfill({ response });
        return;
      }
      await route.continue();
    };
    await page.route('**/api/tasks/quiet/source*added-note.tex*', initialReadRoute);
    await zhAddedCard.locator('.source-toggle').click();
    await heldInitialRead;
    await zhAddedCard.locator('.actions button.reject').click();
    await expect.poll(() => app.review.pageState(quiet.name).decisions[quietDetail.units.find(u => u.file === 'paper/added-note.tex').id], { timeout: 15000 }).toBe('rejected');
    releaseInitialRead();
    await expect(side.locator('.source-panel-error')).toBeVisible({ timeout: 30000 });
    await expect(side.locator('.source-panel-editor')).toBeHidden();
    await page.unroute('**/api/tasks/quiet/source*added-note.tex*', initialReadRoute);
    await page.keyboard.press('ControlOrMeta+z');
    await expect(side.locator('.source-panel-error')).toHaveCount(0, { timeout: 30000 });
    await expect(side.locator('.source-panel-editor')).toBeVisible();
    await expect.poll(text).toContain('Newly added auxiliary note.');

    await page.evaluate(() => { localStorage.setItem('papilot:language', 'en'); });
    await page.reload();
    await expect(viewer.locator('.change').filter({ hasText: 'added-note.tex' })).toBeVisible({ timeout: 60000 });
    await viewer.locator('.change').filter({ hasText: 'added-note.tex' }).locator('.change-number').click();
    await viewer.locator('.change').filter({ hasText: 'added-note.tex' }).locator('.actions button.accept').click();
    await expect.poll(() => Object.values(app.review.pageState(quiet.name).decisions).every(d => d === 'accepted')).toBe(true);

    // Locked Magic pen clicks on an inactive multi-unit card must stamp and undo
    // the stamp without PdfStrip unit selection stealing focus back to CodeMirror.
    const fMulti = new Fixture();
    let engineMulti;
    try {
      fMulti.write('paper/main.tex', '\\documentclass{article}\n\\begin{document}\n\\input{sections/method}\n\\end{document}\n');
      fMulti.write(METHOD, '\\section{First}\nOriginal first paragraph.\n\\newpage\n\\section{Second}\nAlpha original.\nMiddle.\nBeta original.\n');
      fMulti.repo.run(['add', '-A']); fMulti.repo.run(['commit', '-qm', 'Multi-unit baseline']);
      const appMulti = fMulti.app(); await appMulti.ready;
      const multi = appMulti.tasks.create('multi-stamp', 'Multi-unit stamp test', [], ['paper'], true);
      fMulti.edit(multi, METHOD, 'Original first paragraph.', 'Proposed first paragraph.');
      fMulti.edit(multi, METHOD, 'Alpha original.', 'Alpha revised.');
      fMulti.edit(multi, METHOD, 'Beta original.', 'Beta revised.');
      appMulti.publisher.submit(multi.name); await appMulti.publisher.join();
      const multiRound = appMulti.review.latestRound(multi.name).number;
      const multiDetail = appMulti.review.roundDetail(multi.name, multiRound);
      const multiBlocks = multiDetail.sections.flatMap(section => section.blocks).filter(block => block.kind === 'change');
      const multiStop = multiBlocks.findIndex(block => block.units.length >= 2 && block.after?.[0]?.marks?.length);
      assert.ok(multiStop > 0, `expected an inactive multi-unit block with marks, got stop ${multiStop}`);
      const multiBlock = multiBlocks[multiStop];
      const multiStrip = multiBlock.after[0];
      const targetMark = multiStrip.marks.find(mark => multiBlock.units.includes(mark.unit));
      assert.ok(targetMark, 'expected a selectable mark on the multi-unit strip');
      engineMulti = createServer(appMulti);
      await engineMulti.listen({ host: '127.0.0.1', port: 0 });
      appMulti.url = `http://127.0.0.1:${engineMulti.server.address().port}`;
      const callMulti = async (route, body) => {
        const response = await fetch(appMulti.url + route, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Review-Token': appMulti.csrf }, body: JSON.stringify(body) });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || response.statusText);
        return result;
      };
      clients.set(fMulti.root, { url: appMulti.url, token: appMulti.csrf, get: route => callMulti(route), post: (route, body = {}) => callMulti(route, body) });
      store.saveProject({ id: 'multi-paper', path: fMulti.root, name: 'Multi Paper', createdAt: 3 });
      store.saveTask({ id: 'multi-stamp', projectId: 'multi-paper', name: multi.name, title: multi.title, instructions: '', worktree: multi.worktree, threadId: null, turnId: null, model: null, status: 'reviewing', deferred: true, createdAt: 4, updatedAt: 4, feedbackCursor: 0, error: null, review: null });
      await workspace.refresh('multi-stamp');
      await page.evaluate(() => { localStorage.setItem('papilot:task', 'multi-stamp'); localStorage.setItem('papilot:project', 'multi-paper'); });
      await page.reload();
      await expect(viewer.locator('.change.current')).toBeVisible({ timeout: 60000 });
      await viewer.locator('body').evaluate((_el, payload) => {
        window.dispatchEvent(new CustomEvent('papilot:note-groups', { detail: payload }));
      }, { round: multiRound, groups: multiBlock.units.map((unitId, idx) => ({ key: `n${idx + 1}`, units: [unitId] })) });
      await expect(viewer.locator(`.change[data-stop="${multiStop}"] .unit-chip`)).toHaveCount(multiBlock.units.length);
      await viewer.locator('.change[data-stop="0"] .source-toggle').click();
      await expect(field).toBeFocused();
      await side.locator('.cm-line', { hasText: 'Proposed first' }).click();
      await page.keyboard.type('DIRTY_MULTI ');
      await expect.poll(text).toContain('DIRTY_MULTI ');
      const magicTool = page.locator('.review-marking-rail').getByRole('button', { name: 'Magic pen', exact: true });
      await magicTool.click();
      await expect(magicTool).toHaveAttribute('aria-pressed', 'true');
      await magicTool.focus();
      await page.keyboard.press('5');
      await expect(magicTool.locator('.rail-badge')).toHaveText('5');
      const multiPdfStrip = viewer.locator(`.change[data-stop="${multiStop}"] .after .pdf-strip`).first();
      await multiPdfStrip.scrollIntoViewIfNeeded();
      const stripBox = await multiPdfStrip.boundingBox();
      const [mx0, my0, mx1, my1] = targetMark.rect;
      const hitX = stripBox.x + (((mx0 + mx1) / 2) / multiStrip.width) * stripBox.width;
      const hitY = stripBox.y + (((my0 + my1) / 2) / multiStrip.height) * stripBox.height;
      await page.mouse.click(hitX, hitY);
      await expect(viewer.locator('.review-note-tag[data-stamp]')).toHaveCount(1);
      await page.waitForTimeout(150);
      await expect(field).not.toBeFocused();
      await page.keyboard.press('ControlOrMeta+z');
      await expect(viewer.locator('.review-note-tag[data-stamp]')).toHaveCount(0);
      assert.ok((await text()).includes('DIRTY_MULTI '), 'undoing a locked Magic pen stamp on a multi-unit card must not undo an unsaved Task Source edit');
      await page.locator('.review-marking-rail').getByRole('button', { name: 'Select', exact: true }).click();
      await side.locator('.cm-line', { hasText: 'DIRTY_MULTI ' }).click();
      await page.keyboard.press('ControlOrMeta+z');
      await expect.poll(text).not.toContain('DIRTY_MULTI ');
      await side.locator('[data-tab="task-source"] .panel-tab-close').click();
      await page.evaluate(() => { localStorage.setItem('papilot:task', 'fix-baseline'); localStorage.setItem('papilot:project', 'broken-paper'); });
      await page.reload();
    } finally {
      await engineMulti?.close();
      await fMulti.close();
    }

    // Open the broken-baseline sourceOnly task inside Papilot: no auto inline
    // source, clear banner + notice, and Show LaTeX source opens workspace editor.
    await page.evaluate(() => { localStorage.setItem('papilot:task', 'fix-baseline'); localStorage.setItem('papilot:project', 'broken-paper'); });
    await page.reload();
    await expect(viewer.locator('.change').first()).toBeVisible({ timeout: 60000 });
    await expect(viewer.locator('.change .source'), 'sourceOnly round never auto-opens inline source in Papilot').toHaveCount(0);
    await expect(viewer.locator('summary').filter({ hasText: 'No PDF comparison: the text before these changes could not be compiled.' })).toBeVisible();
    await expect(viewer.locator('.banner-with-action').getByRole('button', { name: 'Retry comparison', exact: true })).toBeVisible();
    await expect(viewer.locator('.comparison-notice[data-reason="baseline-failed"]')).toContainText('No PDF comparison because the previous version could not be compiled.');
    await page.screenshot({ path: 'test-results/source-only-papilot-light.png' });
    await viewer.locator('.comparison-notice').getByRole('button', { name: 'Show LaTeX source', exact: true }).click();
    await expect(side.getByRole('tab', { name: 'main.tex' })).toHaveAttribute('aria-selected', 'true');
    await expect(viewer.locator('.change .source'), 'sourceOnly explicit source routes to workspace editor').toHaveCount(0);
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(viewer.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.screenshot({ path: 'test-results/source-only-papilot-dark.png' });
    await page.emulateMedia({ colorScheme: 'light' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await expect(viewer.locator('html')).toHaveAttribute('data-theme', 'light');
    await side.locator('[data-tab="task-source"] .panel-tab-close').click();
    // Hosted Retry comparison on the sourceOnly banner triggers a clean rebuild without error toasts.
    const retryResponse = page.waitForResponse(response => response.url().endsWith('/api/tasks/fix-baseline/publish') && response.request().method() === 'POST');
    await viewer.locator('.banner-with-action').getByRole('button', { name: 'Retry comparison', exact: true }).click();
    assert.equal((await retryResponse).status(), 200);
    await appBroken.publisher.join();
    await expect(page.locator('.toast')).toHaveCount(0);
    await expect(viewer.locator('.change .source')).toHaveCount(0);

    // Verify mobile layout in both themes and full workspace source editor on phone.
    const mobilePage = await browser.newPage({ locale: 'en-US', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    mobilePage.on('pageerror', error => errors.push(error.message));
    mobilePage.on('response', response => { if (response.status() >= 500) errors.push(`${response.status()} ${response.url()}`); });
    try {
      await mobilePage.addInitScript(() => {
        if (!localStorage.getItem('papilot:task')) localStorage.setItem('papilot:task', 'fix-baseline');
        if (!localStorage.getItem('papilot:project')) localStorage.setItem('papilot:project', 'broken-paper');
        localStorage.setItem('papilot:language', 'en');
      });
      await mobilePage.goto(`http://127.0.0.1:${listener.port}`);
      const mobileViewer = mobilePage.frameLocator('.review-frame');
      await expect(mobileViewer.locator('.change').first()).toBeVisible({ timeout: 60000 });
      await expect(mobileViewer.locator('.change .source')).toHaveCount(0);
      assert.ok(await mobileViewer.locator('#paper').evaluate(el => el.scrollWidth - el.clientWidth <= 1), 'no horizontal overflow on mobile light');
      await mobilePage.screenshot({ path: 'test-results/source-only-mobile-light.png' });
      await mobilePage.emulateMedia({ colorScheme: 'dark' });
      await expect(mobilePage.locator('html')).toHaveAttribute('data-theme', 'dark');
      await expect(mobileViewer.locator('html')).toHaveAttribute('data-theme', 'dark');
      assert.ok(await mobileViewer.locator('#paper').evaluate(el => el.scrollWidth - el.clientWidth <= 1), 'no horizontal overflow on mobile dark');
      await mobilePage.screenshot({ path: 'test-results/source-only-mobile-dark.png' });
      await mobilePage.emulateMedia({ colorScheme: 'light' });
      await mobileViewer.locator('.comparison-notice').getByRole('button', { name: 'Show LaTeX source', exact: true }).click();
      await expect(mobilePage.locator('.source-panel .cm-editor'), 'mobile opens the workspace source editor').toBeVisible();
      await expect(mobilePage.locator('.source-panel-save'), 'touch-only mobile exposes a visible Save control').toBeVisible();
      await expect(mobilePage.locator('.source-panel-save')).toBeDisabled();
      await expect(mobileViewer.locator('.change .source'), 'mobile never renders an inline source card').toHaveCount(0);
      await mobilePage.screenshot({ path: 'test-results/task-source-mobile-editor.png' });
      await mobilePage.locator('.workspace-view-selector').getByRole('button', { name: /^Review/ }).click();
      await expect(mobileViewer.locator('.change.current .dock button.accept')).toBeVisible();
      await mobileViewer.locator('.change.current .dock button.accept').click();
      await expect.poll(() => appBroken.review.pageState(fixTask.name).decisions.c001).toBe('accepted');

      // Touch-only mobile task edit + visible Save button + PDF rebuild on a compiling task.
      await mobilePage.evaluate(() => { localStorage.setItem('papilot:task', 'sources'); localStorage.setItem('papilot:project', 'paper'); });
      await mobilePage.reload();
      await expect(mobileViewer.locator('.change.current')).toBeVisible({ timeout: 60000 });
      await mobileViewer.locator('.change.current .source-toggle').click();
      const mobileSave = mobilePage.locator('.source-panel-save');
      await expect(mobilePage.locator('.source-panel .cm-editor')).toBeVisible();
      await expect(mobileSave).toBeVisible();
      await expect(mobileSave).toBeDisabled();
      const roundBeforeMobile = app.review.latestRound(task.name).number;
      await mobilePage.locator('.source-panel .cm-line', { hasText: 'Externally edited first' }).click();
      await mobilePage.keyboard.press('End');
      await mobilePage.keyboard.type(' Saved on phone.');
      await expect(mobileSave).toBeEnabled();
      await mobilePage.screenshot({ path: 'test-results/task-source-mobile-dirty.png' });
      await mobileSave.click();
      await expect.poll(worktree, { timeout: 60000 }).toContain('Saved on phone.');
      await expect(mobileSave).toBeDisabled({ timeout: 30000 });
      await expect.poll(() => app.review.latestRound(task.name)?.number, { timeout: 90000 }).toBeGreaterThan(roundBeforeMobile);
      await expect.poll(() => app.review.latestRound(task.name)?.visuals, { timeout: 90000 }).toBe('ready');
      await mobilePage.locator('.source-panel-close').click();
      await expect(mobileViewer.locator('.change').first()).toContainText('Saved on phone.', { timeout: 60000 });

      // Reverting the remaining task edits back to the round baseline produces a clean empty review.
      const latestBeforeRevert = app.review.latestRound(task.name);
      const roundBaseline = app.repo.blob(latestBeforeRevert.before, METHOD).toString('utf8');
      await mobileViewer.locator('.change.current .source-toggle').click();
      await expect(mobilePage.locator('.source-panel .cm-content')).toBeVisible();
      await mobilePage.locator('.source-panel .cm-content').click();
      await mobilePage.keyboard.press('ControlOrMeta+a');
      await mobilePage.keyboard.insertText(roundBaseline);
      await expect(mobileSave).toBeEnabled();
      await mobileSave.click();
      await expect.poll(worktree, { timeout: 60000 }).toBe(roundBaseline);
      await expect.poll(() => app.review.latestRound(task.name)?.number, { timeout: 90000 }).toBeGreaterThan(latestBeforeRevert.number);
      await mobilePage.locator('.source-panel-close').click();
      await expect(mobileViewer.locator('.change')).toHaveCount(0, { timeout: 60000 });

      // Mobile manuscript Changes: open source, edit, and save via the touch Save button.
      f.write(METHOD, BEFORE.replace('Original first paragraph.', 'Uncommitted manuscript edit.'));
      await mobilePage.getByRole('button', { name: 'Show task list', exact: true }).click();
      await mobilePage.locator('.manuscript-link').click();
      await mobilePage.locator('.pdf-modes').getByRole('button', { name: 'PDF comparison', exact: true }).click();
      await expect(mobileViewer.locator('.change.current')).toBeVisible({ timeout: 60000 });
      await mobileViewer.locator('.change.current .source-toggle').click();
      await expect(mobilePage.locator('.source-panel .cm-editor')).toBeVisible();
      await expect(mobileSave).toBeVisible();
      await expect(mobileSave).toBeDisabled();
      await mobilePage.locator('.source-panel .cm-line', { hasText: 'Uncommitted manuscript edit.' }).click();
      await mobilePage.keyboard.press('End');
      await mobilePage.keyboard.type(' Phone manuscript save.');
      await expect(mobileSave).toBeEnabled();
      await mobileSave.click();
      await expect.poll(() => fs.readFileSync(path.join(f.root, METHOD), 'utf8'), { timeout: 30000 }).toContain('Phone manuscript save.');
      await expect(mobileSave).toBeDisabled({ timeout: 30000 });
      await mobilePage.locator('.source-panel-close').click();
      await expect(mobilePage.locator('.manuscript .review-frame')).toBeVisible();
    } finally {
      await mobilePage.close();
    }
  } finally {
    // Stop the desktop review's polling before disposing its fixture server.
    await page.close();
    await engineBroken?.close();
    await fBroken.close();
  }

  assert.deepEqual(errors, []);
  console.log('PASS: LaTeX on a change opens its whole file in the editor beside the chat, which shows the round\'s changes as the review\'s cards (title, Accept, Reject and Comment over the lines before and after) acting through the review; rejected text comes back and the rest stay placed; the caret and the review follow each other; ⌘S saves into the task and reviews it in a new round; identical, unmapped and baseline-failed changes never auto-open inline source cards; the chat stays as it was');
} finally {
  await browser.close();
  await server.close(); await engine.close(); workspace.close(); store.close();
  await f.close();
}
