import { reviewStrip } from './review-strip-fixture.mjs';
import { readyRequirements } from './required-tools-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';
import { annotateReviewState, rewriteReviewHtml } from '../src/server/review.ts';

fs.mkdirSync('test-results', { recursive: true });
const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const origin = `http://127.0.0.1:${server.server.address().port}`;
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 1000 } });
const errors = []; page.on('pageerror', error => errors.push(error.message));
const prefix = '/review/paper';
const task = { id: 'review-flow-fixture', projectId: 'paper', name: 'flow', title: 'Review the new wording', status: 'reviewing', createdAt: 1, updatedAt: 1, review: { state: 'reviewing', round: 1, counts: {}, unsent: 0 } };
const snapshot = { version: 'test', csrf: 'fixture', projects: [{ id: 'paper', name: 'Paper', path: '/tmp/paper' }], tasks: [task], requests: [], runtime: { connected: true, authenticated: true, models: [] } };
let latest = 1, serial = 0, undo = null;
let holdUndo = null, holdDecide = null, failDecide = false;
let effectFixture = true, effectRequests = 0;
const rounds = { 1: { first: 'pending', second: 'pending', third: 'pending', fourth: 'pending' } };
const actions = [], writes = [], messageRequests = [], commitRequests = [], applyRequests = [], archiveRequests = [], deleteRequests = [], predictRequests = [];
let gitFiles = [];
let conflictOnApply = false, combinedOnCommit = false;
let timeline = [];
const state = round => ({ task: 'flow', title: task.title, csrf: 'fixture', closed: false, state: task.review.state, latest, history: Object.keys(rounds).map(number => ({ number: Number(number), created: 1793322000 + Number(number) * 120 })), round, revision: `after-${round}`, decisions: rounds[round], comments: {}, undo, job: task.review.job || null });
function update() {
  const values = Object.values(rounds[latest]);
  task.review.counts = Object.fromEntries(['pending', 'accepted', 'rejected', 'commented'].map(value => [value, values.filter(v => v === value).length]));
  task.review.state = values.includes('pending') ? 'reviewing' : values.includes('commented') ? 'revise' : 'done';
}
update();
const image = (name, label) => ({ src: `${name}.png`, clean: `${name}.png`, width: 600, height: 130, page: 0, label: '1', text: [{ chars: [{ text: label, rect: [60, 40, 500, 62] }] }] });
const effectPlace = name => ({ page: '2', section: 'Contents', before: [image(`${name}-old`, 'Section 2')], after: [image(`${name}-new`, 'Section 3')] });
function detail(round) {
  const ids = Object.keys(rounds[round]);
  const groups = round === 1 ? [['first'], ['second'], ['third', 'fourth']] : [['new']];
  const result = { task: 'flow', round, before: `before-${round}`, after: `after-${round}`, warnings: [], files: `${prefix}/files/flow/${round}/`,
    sections: [{ node: 'intro', title: 'Introduction', number: '1', blocks: groups.map((units, i) => ({ kind: 'change', units, identical: false, before: [image(`before-${i}`, `Original paragraph ${i + 1}.`)], after: [image(`after-${i}`, `Revised paragraph ${i + 1}.`)] })) }], loose: [],
    units: ids.map((id, i) => ({ id, file: 'main.tex', status: 'modified', kind: 'text', whole_file: false, ops: [], old_start: i + 1, old_end: i + 1, new_start: i + 1, new_end: i + 1, old_text: `Original paragraph ${i + 1}`, new_text: `Revised paragraph ${i + 1}`, truncated: false })) };
  if (effectFixture && round === 1) {
    for (const [i, visual] of ['text', 'unmapped', 'identical'].entries()) Object.assign(result.units[i], {
      visual, effects: { total: i === 0 ? 2 : 1, shown: [effectPlace(`effect-${i}`)] },
    });
    // A macro definition has no crop of its own; its uses are its preview.
    Object.assign(result.units[1], { file: 'macros.tex', old_text: '\\newcommand{\\term}{Old}', new_text: '\\newcommand{\\term}{New}' });
    Object.assign(result.sections[0].blocks[1], { before: [], after: [] });
  }
  return result;
}
// The server keeps whether indirect changes are tracked; reloading reads it.
let indirectChanges = false;
const appRoutes = async route => {
  const url = new URL(route.request().url());
  if (url.pathname === '/api/note-alternatives') return route.fulfill({ json: { noteAlternatives: true, noteAlternativeRange: 'few' } });
  if (url.pathname === '/api/indirect-changes') {
    if (route.request().method() === 'POST') indirectChanges = route.request().postDataJSON().indirectChanges === true;
    return route.fulfill({ json: { indirectChanges } });
  }
  if (url.pathname === '/api/updates') return route.fulfill({ json: { currentVersion: snapshot.version, latestVersion: null, phase: 'idle', checkedAt: 1, error: null, canUpdate: true } });
  if (url.pathname === '/api/runtime/requirements') return route.fulfill({ json: readyRequirements });
  if (url.pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
  if (url.pathname === '/api/state') return route.fulfill({ json: snapshot });
  if (url.pathname.endsWith('/files')) return route.fulfill({ json: { document: null, files: [] } });
  if (url.pathname.endsWith('/skills')) return route.fulfill({ json: { skills: [] } });
  if (url.pathname === '/api/tasks/question-fixture/items') return route.fulfill({ json: { items: [{ id: 'answer', taskId: 'question-fixture', type: 'assistant', text: 'This equation expresses conservation of mass.', createdAt: 1 }] } });
  if (url.pathname.endsWith('/items')) return route.fulfill({ json: { items: timeline } });
  if (url.pathname.endsWith('/predict')) { predictRequests.push(route.request().postDataJSON()); return route.fulfill({ json: { ok: true } }); }
  if (url.pathname.endsWith('/delete')) {
    deleteRequests.push(route.request().postDataJSON());
    snapshot.tasks = snapshot.tasks.filter(item => item.id !== task.id);
    return route.fulfill({ json: { ok: true } });
  }
  if (url.pathname.endsWith('/archive')) {
    const body = route.request().postDataJSON(); archiveRequests.push(body);
    task.archivedAt = body.archived ? Date.now() : null;
    return route.fulfill({ json: task });
  }
  if (url.pathname.endsWith('/git')) return route.fulfill({ json: { branch: 'main', upstream: 'origin/main', remote: true, ahead: 0, behind: 0, head: null, files: gitFiles } });
  if (/\/api\/tasks\/[^/]+\/pdf$/.test(url.pathname)) {
    if (url.searchParams.get('metadata') === '1') return route.fulfill({ json: { url: `${url.pathname}?round=${url.searchParams.get('round')}&build=fixture` } });
    return route.fulfill({ contentType: 'application/pdf', body: fs.readFileSync('tests/fixtures/outline.pdf') });
  }
  if (url.pathname.endsWith('/manuscript')) return route.fulfill({ json: { git: { branch: 'main', remote: true, ahead: 0, behind: 0, head: null, files: gitFiles }, build: { status: 'building', current: false }, annotations: [] } });
  if (url.pathname.endsWith('/git/message') || url.pathname.endsWith('/commit-message')) { messageRequests.push(route.request().postDataJSON()); return route.fulfill({ json: { message: 'Explain the method', agent: 'codex' } }); }
  if (url.pathname.endsWith('/apply')) {
    const body = route.request().postDataJSON();
    applyRequests.push(body);
    if (conflictOnApply) {
      conflictOnApply = false; task.status = 'queued';
      task.reconciliation = { id: 'merge-fixture', round: latest, files: ['main.tex'], ready: true, intent: { mode: body.mode, message: body.message || '' } };
      return route.fulfill({ json: { reconciliation: task.reconciliation } });
    }
    if (combinedOnCommit && body.mode === 'commit' && body.confirmation !== 'combined-version') return route.fulfill({ json: { commitReview: { token: 'combined-version', files: ['main.tex'], diff: '-Original title\n+Final reviewed title' } } });
    combinedOnCommit = false;
    task.review.files = []; task.reconciliation = null; task.status = 'reviewing';
    task.delivery = { mode: body.mode || 'workspace', accepted: 'accepted', ...(body.mode === 'commit' ? { branch: 'main', commit: 'abc1234' } : {}) };
    if (body.mode === 'commit') commitRequests.push(body);
    return route.fulfill({ json: { delivery: task.delivery } });
  }
  if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
  if (url.pathname.endsWith('/messages')) { task.status = 'running'; task.review.unsent = 0; return route.fulfill({ json: { ok: true } }); }
  if (url.pathname === '/api/workspace-default') return route.fulfill({ json: { configured: null, path: '/tmp/workspaces' } });
  if (url.pathname === '/api/quick-model') return route.fulfill({ json: { choice: null } });
  throw Error(`Unexpected app request ${url.pathname}`);
};
const reviewRoutes = async route => {
  const url = new URL(route.request().url()), relative = url.pathname.slice(prefix.length);
  if (relative === '/') return route.fulfill({ contentType: 'text/html', body: rewriteReviewHtml(fs.readFileSync('engine/dist/web/index.html', 'utf8'), prefix) });
  if (relative.startsWith('/assets/')) return route.fulfill({ path: path.resolve('engine/dist/web' + relative), contentType: relative.endsWith('.js') ? 'text/javascript' : relative.endsWith('.css') ? 'text/css' : 'font/otf' });
  if (relative.startsWith('/files/')) return route.fulfill(reviewStrip());
  const round = Number(url.searchParams.get('round') || latest);
  if (/\/rounds\/\d+$/.test(relative)) return route.fulfill({ json: detail(Number(relative.split('/').at(-1))) });
  if (relative.endsWith('/effects/first')) { effectRequests++; return route.fulfill({ json: { places: [effectPlace('extra')] } }); }
  let restored;
  // Which view the page shows steers compilation; it decides nothing.
  if (relative.endsWith('/look')) return route.fulfill({ json: { ok: true } });
  if (route.request().method() === 'POST') {
    const body = route.request().postDataJSON(); writes.push(body);
    if (relative.endsWith('/decide')) {
      if (holdDecide) await holdDecide;
      if (failDecide) return route.fulfill({ status: 500, json: { error: 'Temporary decision failure' } });
      actions.push({ decisions: structuredClone(rounds[latest]), undo });
      for (const id of body.changes) rounds[latest][id] = { accept: 'accepted', reject: 'rejected', comment: 'commented' }[body.action];
      undo = { id: `action-${++serial}`, kind: body.action, changes: body.changes };
      task.review.unsent++;
    } else if (relative.endsWith('/undo')) {
      if (holdUndo) await holdUndo;
      restored = undo.changes;
      const previous = actions.pop(); rounds[latest] = previous.decisions; undo = previous.undo;
    }
    update();
  }
  return route.fulfill({ json: { ...annotateReviewState(state(round), [task]), ...(restored ? { restored } : {}) } });
};
await page.route('**/api/**', appRoutes);
await page.route('**/review/**', reviewRoutes);
const viewer = () => page.frameLocator('.review-frame');
const sync = async () => page.evaluate(() => window.dispatchEvent(new Event('online')));
// On desktop the chat's position menu fills the window with it or docks it beside the review.
const chatPosition = () => page.locator('.panel-group:has(#conversation-panel)').getByRole('button', { name: /^Panel position/ });
async function placeChat(position) {
  await chatPosition().click();
  await page.getByRole('menuitemradio', { name: position, exact: true }).click();
  if (position === 'Fill the window') await expect(page.locator('.panel-layout')).toHaveAttribute('data-filled'); else await expect(page.locator('.panel-layout')).not.toHaveAttribute('data-filled');
}
async function expectStatus(locator, label, token) {
  await expect(locator).toBeVisible();
  await expect(locator).toHaveText(label);
  const color = await page.evaluate(token => {
    const probe = document.createElement('span');
    probe.style.color = `var(${token})`; document.body.append(probe);
    const color = getComputedStyle(probe).color; probe.remove(); return color;
  }, token);
  await expect(locator).toHaveCSS('color', color);
  await expect(locator.locator('i')).toHaveCSS('background-color', color);
}
try {
  await page.goto(origin);
  await viewer().locator('.change.current').waitFor();
  // The desktop window moves from the toolbar row, also where the row is the
  // viewer's own bar: app-region does nothing inside the iframe, so the host
  // bar above it drags, with a no-drag hole over each of the bar's controls.
  const desktop = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 1000 } });
  desktop.on('pageerror', error => errors.push(error.message));
  await desktop.addInitScript(() => { window.papilotDesktop = { platform: 'darwin', minimize() {}, maximize() {}, close() {} }; });
  await desktop.route('**/api/**', appRoutes); await desktop.route('**/review/**', reviewRoutes);
  await desktop.goto(origin);
  await desktop.frameLocator('.review-frame').locator('.bar .accept-all').waitFor();
  const dragRegions = () => desktop.evaluate(() => {
    const host = document.querySelector('.review-host-bar'), frame = document.querySelector('.review-frame'), offset = frame.getBoundingClientRect();
    const holes = [...host.querySelectorAll('.review-bar-hole')].filter(hole => getComputedStyle(hole).getPropertyValue('-webkit-app-region') === 'no-drag').map(hole => hole.getBoundingClientRect());
    const controls = [...frame.contentDocument.querySelectorAll('.bar :is(.accept-all,.reject-all)')].map(control => {
      const box = control.getBoundingClientRect(), left = offset.left + box.left, top = offset.top + box.top, right = offset.left + box.right, bottom = offset.top + box.bottom;
      const covered = holes.some(hole => hole.left <= left && hole.right >= right && hole.top <= top && hole.bottom >= bottom);
      // The holes take no clicks: the button under each still gets them.
      const reached = document.elementFromPoint((left + right) / 2, (top + bottom) / 2) === frame;
      return `${control.getAttribute('aria-label') || control.textContent}${covered ? '' : ' drags'}${reached ? '' : ' blocked'}`;
    });
    return `${getComputedStyle(host).getPropertyValue('-webkit-app-region')}: ${controls.join(' · ')}`;
  });
  await expect.poll(dragRegions).toBe('drag: Accept all (4) · Reject all (4)');
  await expect(desktop.frameLocator('.review-frame').locator('.bar .history')).toHaveCount(0);
  await desktop.close();
  // Ordinary edits fold their knock-on changes; source-only and visually
  // unchanged definitions retain the PDF evidence needed to review them.
  const indirect = () => viewer().locator('.change[data-stop="0"] .effects');
  const macro = () => viewer().locator('.change[data-stop="1"] .effects');
  await expect(indirect().getByRole('button', { name: '2 related PDF changes' })).toHaveAttribute('aria-expanded', 'false');
  await expect(indirect().locator('.place')).toHaveCount(0);
  await expect(macro().locator('.place')).toHaveCount(1);
  await expect(viewer().locator('.change[data-stop="2"] .effects .place')).toHaveCount(1);
  assert.equal(effectRequests, 0);
  await indirect().getByRole('button', { name: '2 related PDF changes' }).click();
  await expect(indirect().locator('.place')).toHaveCount(1);
  await indirect().getByRole('button', { name: 'Show 1 more' }).click();
  await expect(indirect().locator('.place')).toHaveCount(2);
  assert.equal(effectRequests, 1);
  await indirect().getByRole('button', { name: '2 related PDF changes' }).click();
  await expect(indirect().locator('.place')).toHaveCount(0);

  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const settings = () => page.locator('dialog').filter({ has: page.locator('.settings-dialog') });
  await settings().getByRole('button', { name: 'Review preferences', exact: true }).click();
  const expandEffects = () => settings().getByRole('switch', { name: 'Track indirect changes', exact: true });
  await expect(settings().getByRole('group', { name: 'Open reviews on', exact: true })).toHaveCount(0);
  await expect(expandEffects()).not.toBeChecked();
  await expandEffects().check();
  await expect(indirect().locator('.place')).toHaveCount(2);
  // Turning them on warns that rounds compile more.
  await expect(settings().getByRole('note')).toContainText('requires additional compilations');
  await expect.poll(() => indirectChanges, { message: 'The server keeps the setting' }).toBe(true);
  await page.screenshot({ path: 'test-results/indirect-effects-settings.png', fullPage: true });
  await settings().getByRole('button', { name: 'Close', exact: true }).click();
  assert.equal(writes.length, 0, 'Changing disclosure must not send review decisions');
  await page.reload();
  await expect(indirect().locator('.place')).toHaveCount(1);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await settings().getByRole('button', { name: 'Review preferences', exact: true }).click();
  await expect(expandEffects()).toBeChecked();
  await expandEffects().uncheck();
  await expect(indirect().locator('.place')).toHaveCount(0);
  await expect(macro().locator('.place')).toHaveCount(1);
  await settings().getByRole('button', { name: 'Close', exact: true }).click();
  await page.screenshot({ path: 'test-results/indirect-effects-review.png', fullPage: true });
  await page.reload();
  await expect(indirect().locator('.place')).toHaveCount(0);
  await expect(macro().locator('.place')).toHaveCount(1);
  assert.equal(effectRequests, 1, 'Reloading and global disclosure must not request more places');
  effectFixture = false;
  await page.reload();
  await viewer().locator('.change.current').waitFor();
  console.log('PASS: Indirect changes stay folded until tracked, tracking warns and is kept by the server, macro effects remain visible, per-edit expansion is lazy');
  // Decisions replace the iframe's scroll layers. Wheel gestures must follow
  // the pointer even if the browser retains Chat as their previous target.
  timeline = Array.from({ length: 40 }, (_, i) => ({ id: `scroll-${i}`, taskId: task.id, type: 'assistant', text: `Review feedback ${i}.`, createdAt: i + 1 }));
  await sync();
  await expect(page.locator('.messages .message')).toHaveCount(40);
  const paper = viewer().locator('#paper'), chat = page.locator('.messages');
  const wheelReview = async () => {
    await paper.evaluate(el => el.scrollTo({ top: 0, behavior: 'instant' }));
    await chat.evaluate(el => { el.scrollTop = 200; });
    await expect(chat).toHaveJSProperty('scrollTop', 200);
    // Reproduce a stale wheel target with coordinates over the review pane.
    const forwarded = await page.evaluate(() => {
      const frame = document.querySelector('.review-frame'), box = frame.getBoundingClientRect();
      const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, clientX: box.x + box.width / 2, clientY: box.y + box.height / 2, deltaY: 120 });
      document.querySelector('.messages').dispatchEvent(event);
      return event.defaultPrevented;
    });
    assert.equal(forwarded, true, 'A stale Chat wheel target must be redirected to the paper under the pointer');
    await expect.poll(() => paper.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
    assert.equal(await chat.evaluate(el => el.scrollTop), 200);
    // A real wheel over the document also works with the Chat input focused.
    await page.getByRole('textbox', { name: 'Instructions for Codex', exact: true }).focus();
    await paper.evaluate(el => { el.scrollTop = 0; });
    const box = await page.locator('.review-frame').boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, 120);
    await expect.poll(() => paper.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
    assert.equal(await chat.evaluate(el => el.scrollTop), 200);
  };
  await page.setViewportSize({ width: 1440, height: 650 });
  for (const decision of ['accept', 'reject']) {
    await viewer().locator('.change.current button.' + decision).click();
    await expect(viewer().locator('.change.current')).toHaveAttribute('data-stop', '1');
    await sync(); await wheelReview();
    if (decision === 'reject') {
      await page.locator('.review-host-bar button:visible:enabled').first().press('Control+z');
      await expect.poll(() => rounds[1].first).toBe('pending');
    } else {
      await viewer().locator('body').evaluate(() => {
        const url = new URL(location.href);
        url.searchParams.set('history', '1');
        location.href = url.toString();
      });
      await viewer().getByRole('button', { name: 'Undo last decision', exact: true }).click();
    }
    await expect(viewer().locator('.change.current')).toHaveAttribute('data-stop', '0');
  }
  // The review scrolls natively: nothing in it cancels wheel events, which
  // would make every scroll wait for the page's main thread.
  assert.equal(await paper.evaluate(el => {
    const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 40 });
    el.querySelector('.change').dispatchEvent(event);
    return event.defaultPrevented;
  }), false, 'Wheel scrolling in the review must stay with the browser');
  // Nested editors keep their own wheel scrolling and zoom is left native.
  const areaAt = await paper.evaluate(el => {
    el.scrollTop = 0;
    const area = document.createElement('textarea');
    area.id = 'nested-wheel';
    area.value = Array.from({ length: 40 }, (_, i) => `Line ${i}`).join('\n');
    area.style.cssText = 'display:block;width:240px;height:100px;overflow:auto;position:sticky;top:0;z-index:20';
    el.prepend(area);
    const box = area.getBoundingClientRect();
    return { x: box.x + 30, y: box.y + 30 };
  });
  const frameAt = await page.locator('.review-frame').boundingBox();
  await page.mouse.move(frameAt.x + areaAt.x, frameAt.y + areaAt.y);
  await page.mouse.wheel(0, 50);
  await expect.poll(() => paper.evaluate(el => el.querySelector('#nested-wheel').scrollTop)).toBeGreaterThan(0);
  const nested = await paper.evaluate(el => {
    const area = el.querySelector('#nested-wheel'), rootScroll = el.scrollTop;
    const zoom = new WheelEvent('wheel', { bubbles: true, cancelable: true, ctrlKey: true, clientX: 30, clientY: 30, deltaY: 50 });
    area.dispatchEvent(zoom); area.remove();
    return { rootScroll, zoomPrevented: zoom.defaultPrevented };
  });
  assert.equal(nested.rootScroll, 0); assert.equal(nested.zoomPrevented, false);
  const paperTop = await paper.evaluate(el => el.scrollTop), chatBox = await chat.boundingBox();
  await page.mouse.move(chatBox.x + 40, chatBox.y + 60);
  await page.mouse.wheel(0, 120);
  await expect.poll(() => chat.evaluate(el => el.scrollTop)).toBeGreaterThan(200);
  assert.equal(await paper.evaluate(el => el.scrollTop), paperTop);
  assert.deepEqual(await page.evaluate(() => [document.querySelector('.main').scrollTop, document.querySelector('.panel-layout').scrollTop]), [0, 0]);
  timeline = []; task.review.unsent = 0; await sync();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await paper.evaluate(el => { el.scrollTop = 0; });
  console.log('PASS: Pointer-based review scrolling after accept/reject, independent Chat, nested editors, and native zoom');
  await expect(viewer().getByRole('button', { name: 'Keyboard shortcuts', exact: true })).toBeHidden();
  // Shortcut settings update the running review, survive reload, and retain
  // the browser's editing keys. The old key must stop making decisions.
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('dialog', { name: 'Settings', exact: true }).getByRole('button', { name: 'Keyboard shortcuts', exact: true }).click();
  const shortcuts = page.getByRole('dialog', { name: 'Keyboard shortcuts', exact: true });
  await expect(shortcuts).toContainText('Anchor shortcuts work while the PDF is focused.');
  await expect(shortcuts).toContainText('Shift+B');
  const acceptKey = shortcuts.getByRole('button', { name: 'Change shortcut: Accept change', exact: true });
  await acceptKey.click(); await acceptKey.press('r');
  await expect(shortcuts.getByRole('alert')).toContainText('Already used for Reject change');
  await acceptKey.press('Meta+w');
  await expect(shortcuts.getByRole('alert')).toContainText('reserved');
  await acceptKey.press('b');
  await expect(acceptKey).toHaveText('B');
  const acceptToggle = shortcuts.getByRole('switch', { name: 'Enable shortcut: Accept change', exact: true });
  await acceptToggle.uncheck();
  await expect(acceptKey).toHaveText('B');
  await shortcuts.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(viewer().locator('.change.current button.accept')).toHaveAttribute('aria-keyshortcuts', '');
  await viewer().locator('.change.current .change-number').click();
  const beforeDisabledKey = writes.length;
  await page.keyboard.press('b');
  assert.equal(writes.length, beforeDisabledKey, 'disabled shortcuts do not change the review');
  await page.reload();
  await expect(viewer().locator('.change.current button.accept')).toHaveAttribute('aria-keyshortcuts', '');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('dialog', { name: 'Settings', exact: true }).getByRole('button', { name: 'Keyboard shortcuts', exact: true }).click();
  await expect(acceptToggle).not.toBeChecked();
  await expect(acceptKey).toHaveText('B');
  const rejectKey = shortcuts.getByRole('button', { name: 'Change shortcut: Reject change', exact: true });
  await rejectKey.click(); await rejectKey.press('b');
  await acceptToggle.click();
  await expect(acceptToggle).not.toBeChecked();
  await expect(shortcuts.getByRole('alert')).toContainText('Already used for Reject change');
  await rejectKey.click(); await rejectKey.press('r');
  await acceptToggle.check();
  await expect(acceptKey).toHaveText('B');
  await shortcuts.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(viewer().locator('.change.current button.accept')).toHaveAttribute('aria-keyshortcuts', 'b');
  await page.reload();
  await expect(viewer().locator('.change.current button.accept')).toHaveAttribute('aria-keyshortcuts', 'b');
  await viewer().locator('.change.current .change-number').click();
  const beforeKeys = writes.length;
  await page.keyboard.press('a');
  assert.equal(writes.length, beforeKeys);
  await viewer().locator('.pdf-glyph').first().evaluate(element => {
    const range = document.createRange(); range.selectNodeContents(element);
    const selection = document.getSelection(); selection.removeAllRanges(); selection.addRange(range);
  });
  await page.keyboard.press('b');
  assert.equal(writes.length, beforeKeys, 'selected text pauses decision shortcuts');
  await viewer().locator('body').evaluate(() => document.getSelection().removeAllRanges());
  await page.keyboard.press('c');
  const commentBox = page.getByRole('textbox', { name: 'Comment 1', exact: true });
  await commentBox.press('b');
  await expect(commentBox).toHaveValue('b');
  assert.equal(writes.length, beforeKeys, 'typing does not accept a change');
  await viewer().locator('.change[data-stop="0"] .change-number').click();
  await page.keyboard.press('b');
  await expect.poll(() => rounds[1].first).toBe('accepted');
  await expect(viewer().locator('.change.current[data-stop="1"]')).toBeVisible();
  await expect(viewer().locator('[data-stop="0"] .change-head')).toBeHidden();
  await expect(viewer().locator('.change.current button.accept')).toBeEnabled();
  await viewer().locator('.change.current .change-number').click();
  // Focus in the review undoes the review decision, leaving the draft note intact.
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => rounds[1].first).toBe('pending');
  await expect(viewer().locator('.change.current[data-stop="0"]')).toBeVisible();
  await expect(viewer().locator('.change[data-stop="0"] button.accept')).toBeEnabled();
  await expect(commentBox).toHaveValue('b');
  // An empty review-decision undo stack never falls through to delete draft notes.
  await page.keyboard.press('ControlOrMeta+z');
  await expect(commentBox).toHaveValue('b');
  // Redo in the review does not mutate draft notes either.
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(commentBox).toHaveValue('b');
  // Focusing the annotation rail or Chat panel undoes and redoes the draft note
  // without touching review decisions.
  await page.locator('.review-marking-rail').getByRole('button', { name: 'Region', exact: true }).focus();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(commentBox).toHaveCount(0);
  assert.equal(rounds[1].first, 'pending');
  // Redo in the review iframe must never resurrect a redoable draft note.
  await viewer().locator('.change.current .change-number').click();
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(commentBox).toHaveCount(0);
  // With an empty draft stack and focus on the annotation rail, Accept stays safe.
  await viewer().locator('.change[data-stop="0"] .change-number').click();
  await page.keyboard.press('b');
  await expect.poll(() => rounds[1].first).toBe('accepted');
  await expect(viewer().locator('.change.current[data-stop="1"]')).toBeVisible();
  await page.locator('.review-marking-rail').getByRole('button', { name: 'Region', exact: true }).focus();
  await page.keyboard.press('ControlOrMeta+z');
  assert.equal(rounds[1].first, 'accepted', 'empty annotation stack on rail must not undo a review decision');
  // Redo restores the draft note with its text intact, then undo review decision from the review card.
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(commentBox).toHaveValue('b');
  assert.equal(rounds[1].first, 'accepted');
  await page.locator('.review-marking-rail').getByRole('button', { name: 'Region', exact: true }).focus();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(commentBox).toHaveCount(0);
  await viewer().locator('.change.current .change-number').click();
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => rounds[1].first).toBe('pending');
  await expect(viewer().locator('.change.current[data-stop="0"]')).toBeVisible();
  await expect(viewer().locator('.change[data-stop="0"] button.accept')).toBeEnabled();
  // Quick-mark on the review PDF switches the review surface to draft undo
  // immediately, while pressing Accept or clicking another card switches back
  // to decision undo even while the marking tool stays selected.
  const deleteTool = page.locator('.review-marking-rail').getByRole('button', { name: 'Delete', exact: true });
  await deleteTool.click();
  await expect(deleteTool).toHaveAttribute('aria-pressed', 'true');
  const markGlyph = viewer().locator('.change[data-stop="0"] .after .pdf-glyph').first();
  await expect(markGlyph).toBeVisible();
  await markGlyph.scrollIntoViewIfNeeded();
  let glyphBox = null, prevBox = '';
  await expect.poll(async () => {
    const next = await markGlyph.boundingBox(), serialized = JSON.stringify(next);
    const stable = Boolean(next) && next.width > 10 && serialized === prevBox;
    prevBox = serialized; glyphBox = next;
    return stable;
  }).toBe(true);
  await page.mouse.move(glyphBox.x + 2, glyphBox.y + glyphBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(glyphBox.x + Math.max(4, Math.min(glyphBox.width - 2, 120)), glyphBox.y + glyphBox.height / 2, { steps: 4 });
  await page.mouse.up();
  await expect(viewer().locator('.review-note-tag[data-kind="delete"]')).toHaveCount(1);
  // Immediate Cmd/Ctrl+Z undoes the fresh delete mark without touching decisions.
  await page.keyboard.press('ControlOrMeta+z');
  await expect(viewer().locator('.review-note-tag[data-kind="delete"]')).toHaveCount(0);
  // Redo restores the delete mark; focusing the note tag then pressing Accept
  // still routes Cmd/Ctrl+Z to review decisions while keeping the mark intact.
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(viewer().locator('.review-note-tag[data-kind="delete"]')).toHaveCount(1);
  await viewer().locator('.review-note-tag[data-kind="delete"]').focus();
  await page.keyboard.press('b');
  await expect.poll(() => rounds[1].first).toBe('accepted');
  await expect(viewer().locator('.change.current[data-stop="1"]')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => rounds[1].first).toBe('pending');
  await expect(viewer().locator('.change.current[data-stop="0"]')).toBeVisible();
  await expect(viewer().locator('.change[data-stop="0"] button.accept')).toBeEnabled();
  await expect(viewer().locator('.review-note-tag[data-kind="delete"]')).toHaveCount(1);
  // Creating a fresh delete mark after Accept, then navigating via the right-edge
  // change map (both pointer click and keyboard), switches back to review undo.
  await page.keyboard.press('b');
  await expect.poll(() => rounds[1].first).toBe('accepted');
  await expect(viewer().locator('.change.current[data-stop="1"]')).toBeVisible();
  const secondGlyph = viewer().locator('.change[data-stop="1"] .after .pdf-glyph').first();
  await expect(secondGlyph).toBeVisible();
  await secondGlyph.scrollIntoViewIfNeeded();
  const secondBox = await secondGlyph.boundingBox();
  await page.mouse.move(secondBox.x + 2, secondBox.y + secondBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(secondBox.x + Math.max(4, Math.min(secondBox.width - 2, 120)), secondBox.y + secondBox.height / 2, { steps: 4 });
  await page.mouse.up();
  await expect(viewer().locator('.review-note-tag[data-kind="delete"]')).toHaveCount(2);
  await viewer().locator('.change-map-mark[data-stop-index="2"]').click();
  await expect(viewer().locator('.change.current')).toHaveAttribute('data-stop', '2');
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => rounds[1].first).toBe('pending');
  await expect(viewer().locator('.change.current[data-stop="0"]')).toBeVisible();
  await expect(viewer().locator('.change[data-stop="0"] button.accept')).toBeEnabled();
  await expect(viewer().locator('.review-note-tag[data-kind="delete"]')).toHaveCount(2);
  // Navigating to another change by clicking its PDF glyph while Delete stays
  // selected also routes Cmd/Ctrl+Z to review decisions, not the delete mark.
  await page.keyboard.press('b');
  await expect.poll(() => rounds[1].first).toBe('accepted');
  await expect(viewer().locator('.change.current[data-stop="1"]')).toBeVisible();
  await viewer().locator('.change[data-stop="1"] .after .pdf-glyph').first().click();
  await expect(viewer().locator('.change.current')).toHaveAttribute('data-stop', '1');
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => rounds[1].first).toBe('pending');
  await expect(viewer().locator('.change.current[data-stop="0"]')).toBeVisible();
  await expect(viewer().locator('.change[data-stop="0"] button.accept')).toBeEnabled();
  await expect(viewer().locator('.review-note-tag[data-kind="delete"]')).toHaveCount(2);
  // Clean up both delete marks from the annotation rail before continuing.
  const railUndo = page.locator('.review-marking-rail').getByRole('button', { name: 'Undo', exact: true });
  await railUndo.click();
  await expect(viewer().locator('.review-note-tag[data-kind="delete"]')).toHaveCount(1);
  await railUndo.click();
  await expect(viewer().locator('.review-note-tag[data-kind="delete"]')).toHaveCount(0);
  // Grouped region marking activated via keyboard ('m') keeps draft undo scope
  // rather than letting the trailing click pick the review card.
  await viewer().locator('.change[data-stop="0"] .change-number').click();
  await page.keyboard.press('b');
  await expect.poll(() => rounds[1].first).toBe('accepted');
  await expect(viewer().locator('.change.current[data-stop="1"]')).toBeVisible();
  const noteTool = page.locator('.review-marking-rail').getByRole('button', { name: 'Note', exact: true });
  await noteTool.click();
  await noteTool.click();
  await page.getByRole('menuitemradio', { name: 'Green', exact: true }).click();
  await viewer().locator('.change[data-stop="1"] .change-number').click();
  await page.keyboard.press('m');
  const regionCapture = viewer().locator('.change[data-stop="1"] .after .review-region-capture').first();
  await expect(regionCapture).toBeVisible();
  await regionCapture.scrollIntoViewIfNeeded();
  const regionBox = await regionCapture.boundingBox();
  await page.mouse.move(regionBox.x + 12, regionBox.y + 12);
  await page.mouse.down();
  await page.mouse.move(regionBox.x + 112, regionBox.y + 52, { steps: 4 });
  await page.mouse.up();
  await expect(viewer().locator('.review-note-tag[data-group="green"]')).toHaveCount(1);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(viewer().locator('.review-note-tag[data-group="green"]')).toHaveCount(0);
  assert.equal(rounds[1].first, 'accepted', 'undoing a grouped region mark must not undo Accept');
  await noteTool.click();
  await noteTool.click();
  await page.getByRole('menuitemradio', { name: 'Individual notes', exact: true }).click();
  await page.locator('.review-marking-rail').getByRole('button', { name: 'Select', exact: true }).click();
  await viewer().locator('.change[data-stop="1"] .change-number').click();
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => rounds[1].first).toBe('pending');
  await expect(viewer().locator('.change.current[data-stop="0"]')).toBeVisible();
  await expect(viewer().locator('.change[data-stop="0"] button.accept')).toBeEnabled();
  // Dismissing an inline comment by clicking a review card preserves review
  // scope so Cmd/Ctrl+Z undoes Accept rather than deleting the saved comment.
  await viewer().locator('.change[data-stop="0"] .change-number').click();
  await page.keyboard.press('b');
  await expect.poll(() => rounds[1].first).toBe('accepted');
  await expect(viewer().locator('.change.current[data-stop="1"]')).toBeVisible();
  await viewer().locator('.change[data-stop="1"] .after .pdf-glyph').first().evaluate(el => {
    const range = document.createRange(); range.selectNodeContents(el);
    const selection = document.getSelection(); selection.removeAllRanges(); selection.addRange(range);
  });
  await viewer().locator('.review-select-menu button').click();
  const dismissComment = viewer().getByRole('textbox', { name: 'Comment', exact: true });
  await expect(dismissComment).toBeFocused();
  await dismissComment.fill('Keep after outside click');
  await viewer().locator('.change[data-stop="1"] .change-number').click();
  await expect(commentBox).toHaveValue('Keep after outside click');
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => rounds[1].first).toBe('pending');
  await expect(viewer().locator('.change.current[data-stop="0"]')).toBeVisible();
  await expect(viewer().locator('.change[data-stop="0"] button.accept')).toBeEnabled();
  await expect(commentBox).toHaveValue('Keep after outside click');
  await page.locator('.review-marking-rail').getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(commentBox).toHaveCount(0);
  // A slow /undo response must not steal focus from an inline comment opened
  // inside the same iframe while the undo is in flight.
  await viewer().locator('.change[data-stop="0"] .change-number').click();
  await page.keyboard.press('b');
  await expect.poll(() => rounds[1].first).toBe('accepted');
  await expect(viewer().locator('.change.current[data-stop="1"]')).toBeVisible();
  let releaseUndo;
  holdUndo = new Promise(resolve => { releaseUndo = resolve; });
  await page.keyboard.press('ControlOrMeta+z');
  await viewer().locator('.change[data-stop="1"] .after .pdf-glyph').first().evaluate(el => {
    const range = document.createRange(); range.selectNodeContents(el);
    const selection = document.getSelection(); selection.removeAllRanges(); selection.addRange(range);
  });
  await viewer().locator('.review-select-menu button').click();
  const slowUndoComment = viewer().getByRole('textbox', { name: 'Comment', exact: true });
  await expect(slowUndoComment).toBeFocused();
  releaseUndo(); holdUndo = null;
  await expect.poll(() => rounds[1].first).toBe('pending');
  await expect(viewer().locator('.change.current[data-stop="0"]')).toBeVisible();
  await expect(viewer().locator('.change[data-stop="0"] button.accept')).toBeEnabled();
  await page.waitForTimeout(100);
  await expect(slowUndoComment).toBeFocused();
  await page.keyboard.type('b');
  await expect(slowUndoComment).toHaveValue('b');
  assert.equal(rounds[1].first, 'pending', 'typing in an inline comment after a slow undo must not trigger Accept');
  await page.keyboard.press('Escape');
  await expect(slowUndoComment).toHaveCount(0);
  if (await commentBox.count()) {
    await railUndo.click();
    await expect(commentBox).toHaveCount(0);
  }
  // A slow failed /decide must not steal focus back from Chat when recovering.
  let releaseDecide;
  holdDecide = new Promise(resolve => { releaseDecide = resolve; });
  failDecide = true;
  await viewer().locator('.change[data-stop="0"] .change-number').click();
  await page.keyboard.press('b');
  const chatComposer = page.locator('#conversation-panel textarea').last();
  await chatComposer.click();
  await expect(chatComposer).toBeFocused();
  releaseDecide(); holdDecide = null;
  await expect(viewer().getByRole('alert')).toContainText('Temporary decision failure');
  await page.waitForTimeout(100);
  await expect(chatComposer).toBeFocused();
  failDecide = false;
  assert.equal(rounds[1].first, 'pending');
  await viewer().locator('.change.current .change-number').click();
  await page.keyboard.press('?');
  await shortcuts.waitFor();
  await acceptKey.click(); await acceptKey.press('Backspace');
  await expect(acceptKey).toHaveText('Not assigned');
  await shortcuts.getByRole('button', { name: 'Restore default shortcuts' }).click();
  await expect(acceptKey).toHaveText('A');
  fs.mkdirSync('test-results', { recursive: true });
  await page.screenshot({ path: 'test-results/shortcut-settings-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 320, height: 740 });
  assert.equal(await shortcuts.locator('.modal').evaluate(element => element.scrollWidth > element.clientWidth + 1), false);
  await page.screenshot({ path: 'test-results/shortcut-settings-mobile.png', fullPage: true });
  await shortcuts.getByRole('button', { name: 'Close', exact: true }).click();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await expect(viewer().locator('.change.current button.accept')).toHaveAttribute('aria-keyshortcuts', 'a');
  console.log('PASS: Shortcut settings, conflicts, reassignment, persistence, typing and selection guards, help navigation, reset, and mobile layout');
  // Accept all and Reject all stay on one line, keep their explicit labels
  // visible, and remain clear of Papilot's PDF tools.
  const batch = () => viewer().locator('.bar').evaluate(bar => {
    const room = bar.getBoundingClientRect().right - parseFloat(getComputedStyle(bar).paddingRight);
    return [...bar.querySelectorAll('.accept-all,.reject-all')].map(button => {
      const box = button.getBoundingClientRect(), label = button.querySelector('.batch-label');
      return `${button.getAttribute('aria-label') || button.textContent}${box.height <= 36 ? '' : ' wraps'}${box.right <= room + 0.5 ? '' : ' under the tools'}${label && getComputedStyle(label).display === 'none' ? ' icon' : ''}`;
    }).join(' · ');
  });
  for (const width of [1440, 1100, 1000, 900]) {
    await page.setViewportSize({ width, height: 1000 });
    await expect.poll(batch).toBe('Accept all (4) · Reject all (4)');
    await expect(viewer().getByRole('progressbar')).toBeInViewport();
    await expect.poll(() => viewer().locator('.change.current .dock').evaluate(el => getComputedStyle(el).position)).not.toBe('fixed');
  }
  // An engine-side build without a host spinner must keep its own progress.
  task.review.state = 'building'; task.review.job = { id: 'engine-build', status: 'running', phase: 'build' };
  await sync();
  await expect(page.locator('.review-rebuild')).toHaveAttribute('aria-busy', 'false');
  await expect(viewer().locator('.bar .status[data-state="building"]')).toHaveCSS('clip-path', 'none');
  delete task.review.job; update(); await sync();
  // Rebuilding an existing comparison keeps the toolbar's height. In
  // particular, the phase label must not wrap below the batch buttons.
  for (const language of ['en', 'zh-CN']) {
    await page.evaluate(language => localStorage.setItem('papilot:language', language), language);
    await page.reload();
    await viewer().locator('.bar .accept-all').waitFor();
    for (const width of [1440, 1100, 900]) {
      await page.setViewportSize({ width, height: 1000 });
      const bar = viewer().locator('.bar');
      await expect(bar.locator('.status[data-state="building"]')).toHaveCount(0);
      await bar.evaluate(el => el.ownerDocument.fonts.ready);
      // Platform fonts can wrap the ready toolbar at narrow desktop widths.
      // Compilation must preserve that layout, whatever its initial height.
      const height = await bar.evaluate(el => el.offsetHeight);
      task.status = 'building'; task.review.state = 'building';
      task.review.job = { id: 'toolbar-build', status: 'running', phase: 'build' };
      await sync();
      await expect(page.locator('.review-rebuild')).toHaveAttribute('aria-busy', 'true');
      await expect(bar.locator('.status[data-state="building"]')).toHaveCSS('clip-path', 'inset(50%)');
      // These comparisons are already usable while the next round builds.
      await expect(bar.locator('.accept-all')).toBeEnabled();
      await expect(bar.locator('.reject-all')).toBeEnabled();
      await expect.poll(() => bar.evaluate(el => el.offsetHeight), { message: `compilation preserves the ${language} toolbar at ${width}px` }).toBe(height);
      if (language === 'zh-CN' && width === 1100) await page.screenshot({ path: 'test-results/review-building-zh.png' });
      task.status = 'reviewing'; delete task.review.job; update(); await sync();
      await expect(bar.locator('.accept-all')).toBeEnabled();
      await expect(page.locator('.review-rebuild')).toHaveAttribute('aria-busy', 'false');
    }
  }
  await page.evaluate(() => localStorage.setItem('papilot:language', 'en'));
  await page.reload();
  await viewer().locator('.change.current').waitFor();
  // The shared reader switches to phone controls at 680px. The toolbar can
  // take a second row, preserving progress, navigation and tools.
  for (const width of [680, 640, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await page.getByRole('button', { name: /^Review(?:,|$)/ }).click();
    await expect(viewer().getByRole('progressbar')).toBeInViewport();
    await expect(viewer().getByRole('button', { name: 'Previous change', exact: true })).toBeInViewport();
    await expect(viewer().getByRole('button', { name: 'Next change', exact: true })).toBeInViewport();
    await expect(viewer().locator('.bar .history')).toHaveCount(0);
    await expect(page.locator('.review-tools .review-rebuild')).toBeInViewport();
    await expect.poll(() => viewer().locator('.change.current .dock').evaluate(el => getComputedStyle(el).position)).toBe('fixed');
    assert.equal(await viewer().locator('#paper').evaluate(el => el.scrollWidth > el.clientWidth + 1), false);
    await expect(viewer().locator('.bar .status[data-state="building"]')).toHaveCount(0);
    const height = await viewer().locator('.bar').evaluate(el => el.offsetHeight);
    task.status = 'building'; task.review.state = 'building'; task.review.job = { id: 'phone-build', status: 'running', phase: 'build' };
    await sync();
    await expect(page.locator('.review-rebuild')).toHaveAttribute('aria-busy', 'true');
    await expect(viewer().locator('.bar .status[data-state="building"]')).toHaveCSS('clip-path', 'inset(50%)');
    await expect.poll(() => viewer().locator('.bar').evaluate(el => el.offsetHeight), { message: 'phone compilation preserves toolbar height' }).toBe(height);
    task.status = 'reviewing'; delete task.review.job; update(); await sync();
    await expect(page.locator('.review-rebuild')).toHaveAttribute('aria-busy', 'false');
    await expect(viewer().locator('.bar .status[data-state="building"]')).toHaveCount(0);
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  // Resizing can make a different change the visible navigation target.
  await viewer().locator('[data-stop="0"] .change-number').click();
  await expect(viewer().locator('.change.current')).toHaveAttribute('data-stop', '0');
  await viewer().locator('.change.current').getByRole('button', { name: 'Accept', exact: true }).click();
  const accepted = viewer().locator('[data-stop="0"]');
  await expect(accepted.locator('.change-head')).toBeHidden();
  await expect(accepted.locator('.side.after')).toBeVisible();
  await expect(accepted.locator('.side.before')).toBeHidden();
  await expect(viewer().locator('.change-map-mark')).toHaveCount(2);
  await expect(viewer().locator('.change.current')).toHaveAttribute('data-stop', '1');
  // The accepted paragraph remains selectable for another note.
  await accepted.locator('.after .pdf-glyph').evaluate(el => { const range = document.createRange(); range.selectNodeContents(el); const selection = document.getSelection(); selection.removeAllRanges(); selection.addRange(range); });
  await viewer().locator('.review-select-menu button').click();
  const passageComment = viewer().getByRole('textbox', { name: 'Comment', exact: true });
  await expect(passageComment).toBeFocused();
  await passageComment.fill('A note on accepted text.');
  await passageComment.press('Enter');
  await expect(page.getByRole('textbox', { name: 'Comment 1', exact: true })).toHaveValue('A note on accepted text.');
  await viewer().locator('.change.current').getByRole('button', { name: 'Reject', exact: true }).click();
  await expect(viewer().locator('[data-stop="1"] .change-head')).toBeHidden();
  await expect(viewer().locator('[data-stop="1"] .side.before')).toBeVisible();
  await viewer().locator('.change.current').getByRole('button', { name: 'Comment', exact: true }).click();
  await page.getByRole('textbox', { name: 'Comment 2', exact: true }).fill('Try a clearer explanation.');
  // Comments preserve the pending decision until the author explicitly decides.
  const commentedChange = viewer().locator('.change[data-stop="2"]');
  await expect(commentedChange).toHaveAttribute('data-state', 'pending');
  await commentedChange.locator('.change-number').click();
  await commentedChange.getByRole('button', { name: 'Reject (2)', exact: true }).click();
  await expect(viewer().locator('.change-head:visible')).toHaveCount(0);
  await expect(viewer().locator('.change-map-mark')).toHaveCount(0);
  await expect(viewer().locator('.review-complete')).toBeVisible();
  // Only History mode adds a row under the toolbar.
  await expect(viewer().locator('.review-mode')).toHaveCount(0);
  await sync();
  await page.getByRole('button', { name: 'Send instructions', exact: true }).click();
  await expect(viewer().getByText('Feedback sent · Agent is working', { exact: true })).toBeVisible();
  await viewer().getByRole('button', { name: 'History', exact: true }).click();
  await expect(viewer().locator('.change-head:visible')).toHaveCount(3);
  await expect(viewer().getByRole('button', { name: 'Undo last decision', exact: true })).toBeDisabled();
  task.status = 'reviewing';
  await sync();
  await expect(viewer().getByRole('button', { name: 'Undo last decision', exact: true })).toBeEnabled();
  await viewer().getByRole('button', { name: 'Back to review', exact: true }).click();
  await expect(viewer().getByText('All changes reviewed', { exact: true })).toBeVisible();
  await expect(viewer().getByText('There are no new changes to review. Previous decisions are available in History.', { exact: true })).toBeVisible();
  await expect(viewer().locator('.change-head:visible')).toHaveCount(0);
  await viewer().getByRole('button', { name: 'History', exact: true }).click();
  await viewer().getByRole('button', { name: 'Undo last decision', exact: true }).click();
  await expect(viewer().locator('.bar .history')).toHaveCount(0);
  await expect(viewer().locator('.change-head:visible')).toHaveCount(1);
  await expect(viewer().locator('.change.current')).toHaveAttribute('data-stop', '2');
  // Mixed decisions on an ordinary unannotated multi-edit block cannot be shown
  // as an entirely accepted or rejected PDF strip.
  await viewer().locator('.change.current .edits-toggle').click();
  await expect(viewer().locator('.change.current .edits-panel')).toBeVisible();
  await viewer().locator('.change.current .edits-row[data-unit="third"] button.accept').click();
  await viewer().locator('.change.current .edits-row[data-unit="fourth"] button.reject').click();
  await expect(viewer().locator('.mixed-reviewed .side:visible')).toHaveCount(0);
  await expect(viewer().getByText('Reviewed changes · View in History', { exact: true })).toBeVisible();
  // A decided task offers both save choices.
  task.review.unsent = 0; task.review.comments = 0; task.review.files = ['main.tex']; gitFiles = [{ path: 'main.tex', status: 'M', staged: false }];
  await sync();
  const card = viewer().locator('.review-complete');
  const taskStatus = page.locator(`[data-task="${task.id}"] .status`);
  task.deferred = true; task.review.files = ['main.tex']; gitFiles = [];
  await sync();
  const applyButton = () => card.getByRole('button', { name: 'Apply to workspace', exact: true });
  const commitButton = () => card.getByRole('button', { name: 'Commit to document', exact: true });
  await expect.poll(() => predictRequests.length).toBeGreaterThan(0);
  await expect(applyButton()).toBeVisible();
  await expect(commitButton()).toBeEnabled();
  await expect(card.getByRole('button', { name: 'Archive task', exact: true })).toHaveCount(0);
  // Pausing the agent leaves the completed review and both save choices usable.
  // Reloading a paused task must not strand the author at the completion hint.
  task.status = 'interrupted'; await sync();
  await expect(applyButton()).toBeEnabled();
  await expect(commitButton()).toBeEnabled();
  await page.reload();
  await expect(applyButton()).toBeEnabled();
  await expect(commitButton()).toBeEnabled();
  await expect(taskStatus).toHaveText('Paused');
  await expect(card.getByRole('textbox', { name: 'Commit message' })).toHaveValue('Explain the method');
  const messageBefore = messageRequests.length;
  await card.getByRole('textbox', { name: 'Commit message' }).fill('My reviewed task');
  await expect(card.getByText('Choose how to save the accepted changes to your manuscript.', { exact: true })).toBeHidden();
  await placeChat('Fill the window');
  await expect(page.getByRole('button', { name: 'Apply to workspace', exact: true })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Commit message' })).toHaveValue('My reviewed task');
  await placeChat('Dock on the right');
  await expect(applyButton()).toBeVisible();
  assert.equal(messageRequests.length, messageBefore, 'Switching views reuses the initial commit draft');
  assert.equal(await card.evaluate(el => el.parentElement.firstElementChild === el), true);
  await viewer().locator('.document').evaluate(el => { el.style.minHeight = '1800px'; });
  // The commit step floats at the top of the review instead of a jump back to it.
  const lifted = () => card.evaluate(el => getComputedStyle(el).boxShadow !== 'none');
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    if (width === 390) await page.getByRole('button', { name: /^Review(?:,|$)/ }).click();
    await expect(applyButton()).toBeVisible();
    await viewer().locator('#paper').hover();
    await page.mouse.wheel(0, 1800);
    await expect.poll(() => viewer().locator('#paper').evaluate(el => el.scrollTop)).toBeGreaterThan(500);
    await expect(applyButton()).toBeInViewport();
    await expect(commitButton()).toBeInViewport();
    await expect.poll(lifted).toBe(true);
    assert.ok(await card.evaluate(el => Math.abs(el.getBoundingClientRect().top - document.getElementById('paper').getBoundingClientRect().top) < 30), 'The card stays at the top of the review');
    await page.screenshot({ path: `test-results/review-commit-floating-${width}.png`, animations: 'disabled' });
    await viewer().locator('#paper').evaluate(el => el.scrollTo(0, 0));
    await expect.poll(lifted).toBe(false);
    assert.deepEqual(await viewer().locator('#root').evaluate(el => [el.scrollTop, document.documentElement.scrollTop]), [0, 0]);
  }
  await viewer().locator('.document').evaluate(el => { el.style.minHeight = ''; });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.screenshot({ path: 'test-results/task-apply-desktop.png', fullPage: true, animations: 'disabled' });
  // What Papilot noticed in the reviews comes up below the save step, styled
  // inside the viewer and never in the way of saving.
  task.memory = [{ id: 'noticed', text: 'Don\'t strengthen claims: write "show", not "prove".', scope: 'personal', examples: [{ task: task.id, rejected: 'We prove that', kept: 'We show that' }], status: 'pending' }];
  await sync();
  const nudge = card.getByRole('region', { name: 'Writing memory' });
  await expect(nudge).toContainText('Don\'t strengthen claims');
  await expect(nudge.getByRole('list')).toBeHidden();
  await nudge.getByText('What prompted it', { exact: true }).click();
  await expect(nudge.locator('del')).toHaveText('Rejected: We prove that');
  assert.equal(await nudge.getByRole('button', { name: 'Remember', exact: true }).evaluate(el => getComputedStyle(el).color), 'rgb(255, 255, 255)', 'the viewer has the nudge styles');
  assert.equal(await nudge.locator('.memory-nudge-hidden').first().evaluate(el => el.getBoundingClientRect().width), 1);
  await expect(applyButton()).toBeEnabled();
  await expect(commitButton()).toBeEnabled();
  await page.screenshot({ path: 'test-results/review-memory-nudge.png', animations: 'disabled' });
  task.memory = undefined; await sync();
  await expect(nudge).toHaveCount(0);
  await applyButton().click();
  await expect(card.getByText('Applied to document', { exact: true })).toBeVisible();
  await expect(taskStatus).toHaveText('Applied to document');
  task.review.comments = 1; await sync();
  await expect(card.getByRole('button', { name: 'Archive task', exact: true })).toHaveCount(0);
  await expect(card.getByRole('button', { name: 'Delete task', exact: true })).toHaveCount(0);
  task.review.comments = 0; await sync();
  await expect(card.getByRole('button', { name: 'Archive task', exact: true })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Delete task', exact: true })).toBeVisible();
  await page.reload();
  await expect(taskStatus).toHaveText('Applied to document');
  assert.equal(archiveRequests.length, 0, 'saving and reloading never archives without a click');
  // Tasks committed by older versions use the same action, even with no new edits.
  task.delivery = { mode: 'branch', branch: 'papilot/flow', commit: 'abc1234', accepted: 'old' };
  await sync();
  await expect(applyButton()).toBeVisible();
  await applyButton().click();
  await expect(card.getByText('Applied to document', { exact: true })).toBeVisible();
  // A legacy branch can instead become one commit on the current manuscript branch.
  task.delivery = { mode: 'branch', branch: 'papilot/flow', commit: 'old1234', accepted: 'old' };
  await sync();
  await expect(commitButton()).toBeEnabled();
  await card.getByRole('textbox', { name: 'Commit message' }).fill('One reviewed commit');
  await commitButton().click();
  await expect(taskStatus).toHaveText('Committed');
  await expect(card.getByText('Committed abc1234 to main', { exact: true })).toBeVisible();
  assert.equal(commitRequests.at(-1).message, 'One reviewed commit');
  // Conflicts retain the chosen save mode and edited message across reload. Review is required.
  task.delivery = null; task.review.files = ['main.tex']; conflictOnApply = true;
  await sync();
  await card.getByRole('textbox', { name: 'Commit message' }).fill('Commit after merge review');
  await commitButton().click();
  await expect(card.getByText('AI is resolving conflicts…', { exact: true })).toBeVisible();
  await expect(card.getByRole('radio')).toHaveCount(0);
  await expect(card.getByRole('button', { name: /Resolve|Manual/i })).toHaveCount(0);
  await expect(card.getByRole('textbox')).toHaveCount(0);
  assert.equal(task.reconciliation.intent.mode, 'commit');
  await page.screenshot({ path: 'test-results/conflict-ai-desktop.png', fullPage: true, animations: 'disabled' });
  await page.reload();
  await expect(card.getByText('AI is resolving conflicts…', { exact: true })).toBeVisible();
  await expect(card.getByText('There are no accepted changes to save.', { exact: true })).toHaveCount(0);
  await expect(card.getByRole('button', { name: 'Confirm and apply', exact: true })).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: /^Review(?:,|$)/ }).click();
  await expect(card.getByText('AI is resolving conflicts…', { exact: true })).toBeVisible();
  await page.screenshot({ path: 'test-results/conflict-ai-mobile.png', fullPage: true, animations: 'disabled' });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  await page.setViewportSize({ width: 1440, height: 1000 });
  task.status = 'reviewing'; task.reconciliation.round = latest - 1;
  task.review.state = 'reviewing'; task.review.counts.pending = 1;
  await sync();
  await expect(card.getByRole('button', { name: 'Confirm and apply', exact: true })).toHaveCount(0);
  task.review.state = 'done'; task.review.counts.pending = 0;
  await sync();
  await expect(card.getByRole('button', { name: 'Confirm and apply', exact: true })).toBeVisible();
  await page.screenshot({ path: 'test-results/task-merge-review-desktop.png', fullPage: true, animations: 'disabled' });
  await expect(card.getByRole('textbox', { name: 'Commit message' })).toHaveValue('Commit after merge review');
  await card.getByRole('button', { name: 'Confirm and commit', exact: true }).click();
  await expect(taskStatus).toHaveText('Committed');
  assert.equal(commitRequests.at(-1).message, 'Commit after merge review');
  // If the agent needs a content decision, keeping the current text is explicit.
  task.delivery = null; task.review.files = ['main.tex'];
  task.reconciliation = { id: 'question-merge', round: latest, files: ['main.tex'], ready: true };
  await sync();
  await expect(card.getByRole('button', { name: 'Keep latest wording and apply', exact: true })).toBeVisible();
  await card.getByRole('button', { name: 'Keep latest wording and apply', exact: true }).click();
  await expect(taskStatus).toHaveText('Applied to document');
  assert.equal(applyRequests.at(-1).keepCurrent, true);
  // If AI needs an answer or is interrupted, continue in chat without a source editor.
  task.delivery = null; task.review.files = ['main.tex'];
  task.reconciliation = { id: 'pending-merge', round: latest, files: ['main.tex'], ready: true };
  for (const [status, label] of [['waiting_input', 'AI needs your input'], ['interrupted', 'Conflict resolution paused']]) {
    task.status = status; await sync();
    await expect(card.getByText(label, { exact: true })).toBeVisible();
    await expect(card.getByRole('textbox')).toHaveCount(0);
    await expect(card.getByRole('button', { name: /apply|commit|manual/i })).toHaveCount(0);
    await card.getByRole('button', { name: 'Open chat', exact: true }).click();
    await expect(page.locator('.panel-layout')).toHaveAttribute('data-filled');
    await expect(chatPosition()).toHaveAccessibleName('Panel position · Filling the window');
    await placeChat('Dock on the right');
  }
  task.status = 'reviewing'; task.reconciliation = null;
  // The title depends on an earlier applied edit: offer a reviewed combined
  // commit instead of a raw Git error, and require that explicit choice.
  task.delivery = null; task.review.files = ['main.tex']; combinedOnCommit = true; await sync();
  await commitButton().click();
  await expect(card.getByRole('button', { name: 'Commit together', exact: true })).toBeVisible();
  assert.equal(commitRequests.length, 2);
  await expect(card.locator('.task-commit-error')).toHaveCount(0);
  await card.getByText('View changes included in this commit', { exact: true }).click();
  await expect(card.locator('.task-commit-preview')).toContainText('Final reviewed title');
  await page.screenshot({ path: 'test-results/combined-title-commit.png', fullPage: true });
  await card.getByRole('button', { name: 'Commit together', exact: true }).click();
  await expect(taskStatus).toHaveText('Committed');
  assert.equal(commitRequests.at(-1).confirmation, 'combined-version');
  task.delivery = null; task.review.files = ['main.tex']; await sync();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: /^Review(?:,|$)/ }).click();
  await expect(applyButton()).toBeVisible();
  await page.screenshot({ path: 'test-results/task-apply-mobile.png', fullPage: true, animations: 'disabled' });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  await applyButton().click();
  await expect(card.getByText('Applied to document', { exact: true })).toBeVisible();
  assert.equal(commitRequests.length, 3, 'Only explicit commit choices create commits');
  await expect(card.getByRole('button', { name: 'Archive task', exact: true })).toBeVisible();
  await page.screenshot({ path: 'test-results/archive-offer-mobile.png', fullPage: true, animations: 'disabled' });
  await page.setViewportSize({ width: 1440, height: 1000 });
  const reviewBeforeArchive = structuredClone(task.review);
  await card.getByRole('button', { name: 'Archive task', exact: true }).click();
  await expect(page.locator('.review-frame')).toHaveCount(0);
  await expect(page.locator('.archive-toggle')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator(`[data-task="${task.id}"]`)).toHaveCount(0);
  assert.deepEqual(archiveRequests, [{ archived: true }]);
  assert.deepEqual(task.review, reviewBeforeArchive, 'archiving leaves the review intact');
  await page.locator('.archive-toggle').click();
  await page.locator(`[data-task="${task.id}"] .task-link`).click();
  await expect(card.getByRole('button', { name: 'Archive task', exact: true })).toHaveCount(0);
  await expect(card.getByText('Applied to document', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: `Task actions for ${task.title}`, exact: true }).click();
  await page.getByRole('menuitem', { name: 'Restore task', exact: true }).click();
  await expect(card.getByRole('button', { name: 'Archive task', exact: true })).toBeVisible();
  // A task whose result is in the manuscript is deleted at once, without a dialog.
  await card.getByRole('button', { name: 'Delete task', exact: true }).click();
  await expect(page.locator(`[data-task="${task.id}"]`)).toHaveCount(0);
  await expect(page.locator('.review-frame')).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  assert.deepEqual(deleteRequests, [{ confirm: true }]);
  // The fixture's task comes back for the rest of the flow.
  snapshot.tasks.unshift(task); await sync();
  await page.locator(`[data-task="${task.id}"] .task-link`).click();
  await expect(card.getByText('Applied to document', { exact: true })).toBeVisible();
  task.deferred = false; task.delivery = null;
  await page.setViewportSize({ width: 1440, height: 1000 }); await sync();
  console.log('PASS: Both save choices, shared message, legacy branch migration, automatic AI conflict resolution, combined commit confirmation, intent recovery, desktop and mobile');
  // A note link reveals even an accepted change without opening history.
  await viewer().locator('body').evaluate(() => { location.href = '?task=flow&round=1&change=0'; });
  await expect(viewer().locator('.change[data-stop="0"] .change-head')).toBeVisible();
  await expect(viewer().getByLabel('Review history')).toHaveCount(0);
  await expect(viewer().locator('.change[data-stop="0"]')).toHaveAttribute('data-state', 'accepted');
  await viewer().locator('body').evaluate(() => { location.href = '?task=flow'; });
  await expect(viewer().locator('.change-head:visible')).toHaveCount(0);
  // A new result replaces the current review. Earlier results are inspection only.
  latest = 2; rounds[2] = { new: 'pending' }; task.review.round = 2; task.review.unsent = 0; update();
  await sync();
  await expect(viewer().locator('html')).toHaveAttribute('data-papilot-round', '2');
  await expect(taskStatus).toHaveText('Ready for review');
  assert.doesNotMatch(await viewer().locator('body').innerText(), /Round \d+/);
  await expect(viewer().locator('.change-head:visible')).toHaveCount(1);
  await viewer().locator('body').evaluate(() => { location.href = '?task=flow&round=2&history=1'; });
  assert.doesNotMatch(await viewer().getByLabel('Review history').innerText(), /Round \d+/);
  await expect(viewer().getByLabel('Review history').locator('option[value="1"]')).toContainText('2026');
  await viewer().getByLabel('Review history').selectOption('1');
  await expect(viewer().locator('.banner').filter({ hasText: 'Viewing earlier changes.' })).toBeVisible();
  await expect(viewer().locator('html')).toHaveAttribute('data-papilot-round', '1');
  await expect(viewer().getByRole('button', { name: 'Undo last decision', exact: true })).toBeDisabled();
  const writeCount = writes.length;
  await viewer().locator('#paper').focus();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
  assert.equal(writes.length, writeCount);
  await viewer().getByRole('button', { name: 'Back to review', exact: true }).click();
  await expect(viewer().locator('html')).toHaveAttribute('data-papilot-round', '2');
  assert.doesNotMatch(await viewer().locator('body').innerText(), /Round \d+/);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: /^Review(?:,|$)/ }).click();
  await viewer().locator('.change.current').getByRole('button', { name: 'Accept', exact: true }).click();
  await expect(viewer().locator('.change-head:visible')).toHaveCount(0);
  await viewer().getByRole('button', { name: 'History', exact: true }).click();
  await expect(viewer().getByRole('button', { name: 'Undo last decision', exact: true })).toBeInViewport();
  await expect(viewer().getByRole('button', { name: 'Back to review', exact: true })).toBeInViewport();
  await page.screenshot({ path: 'test-results/review-history-mobile.png', fullPage: true });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  // Questions keep the author's PDF layout and offer both PDF and chat.
  await page.setViewportSize({ width: 1440, height: 1000 });
  // Phone tabs leave the desktop layout side by side.
  await expect(page.locator('.panel-layout')).not.toHaveAttribute('data-filled'); await expect(page.locator('.panel-layout')).not.toHaveAttribute('data-hidden');
  const question = { ...task, id: 'question-fixture', name: 'question', title: 'What does this equation mean?', status: 'reviewing', review: { state: 'editing', round: null, counts: {}, job: { status: 'done', outcome: 'empty' } } };
  snapshot.tasks.push(question); await sync();
  await page.locator('[data-task="question-fixture"] .task-link').click();
  const questionStatus = page.locator('[data-task="question-fixture"] .status');
  await expectStatus(questionStatus, 'Completed', '--green');
  await expect(page.getByText('This equation expresses conservation of mass.', { exact: true })).toBeVisible();
  await expect(page.locator('.review-panel')).toBeVisible();
  const questionViews = page.getByRole('group', { name: 'Workspace view' });
  // On desktop the panels hide, and the chat's group fills the window from its position menu.
  const hideChat = page.getByRole('button', { name: 'Hide panels', exact: true });
  await expect(questionViews).toHaveCount(0);
  await expect(page.locator('.panel-layout')).not.toHaveAttribute('data-filled'); await expect(page.locator('.panel-layout')).not.toHaveAttribute('data-hidden');
  await expect(hideChat).toHaveAttribute('aria-expanded', 'true');
  await expect(chatPosition()).toHaveAccessibleName('Panel position · Docked on the right');
  await expect(page.getByRole('button', { name: 'Generate PDF comparison', exact: true })).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.review-panel')).toBeVisible();
  await expect(page.getByText('This equation expresses conservation of mass.', { exact: true })).toBeVisible();
  await page.screenshot({ path: 'test-results/answer-only-desktop.png', fullPage: true });
  // Successful results stay green until the current changes reach the manuscript.
  // Exercise an unselected row so status fixtures do not alter the open answer.
  const savedReview = { state: 'done', round: 1, counts: { accepted: 1 }, unsent: 0, comments: 0, files: [] };
  const applied = { mode: 'workspace', accepted: 'accepted' };
  const committed = { mode: 'commit', accepted: 'accepted', commit: 'abc1234', branch: 'main' };
  const statusBase = { ...question, id: 'status-fixture', name: 'status', title: 'Task status', review: savedReview, delivery: null, deferred: true };
  const statusFixture = { ...statusBase };
  const statusCases = [
    ['Awaiting decisions', { review: { ...savedReview, state: 'reviewing', counts: { pending: 1 }, files: ['main.tex'] } }, 'Ready for review', '--green'],
    ['Awaiting application', { review: { ...savedReview, files: ['main.tex'] } }, 'Review complete', '--green'],
    ['Review without delivery', {}, 'Review complete', '--green'],
    ['Applied changes', { delivery: applied }, 'Applied to document', '--text-3'],
    ['Committed changes', { delivery: committed }, 'Committed', '--text-3'],
    ['Task branch only', { delivery: { ...committed, mode: 'branch' } }, 'Review complete', '--green'],
    ['New changes after delivery', { delivery: committed, review: { ...savedReview, round: 2, files: ['main.tex'] } }, 'Review complete', '--green'],
    ...['editing', 'done'].flatMap(state => [null, applied, committed].map(delivery => [
      `Answer (${state}, ${delivery?.mode || 'no delivery'})`, { review: { ...question.review, state }, delivery }, 'Completed', '--green',
    ])),
    ...[
      ['running', 'Codex is working', '--accent'], ['queued', 'Queued', '--accent'],
      ['building', 'Preparing task results', '--accent'], ['waiting_input', 'Needs your reply', '--purple'],
      ['interrupted', 'Paused', '--text-3'], ['failed', 'Needs attention', '--red'], ['uncertain', 'Check task status', '--red'],
    ].map(([status, label, token]) => [status, { status, delivery: committed }, label, token]),
  ];
  snapshot.tasks.push(statusFixture); await sync();
  for (const theme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: theme });
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 844 });
      if (width === 390) await page.getByRole('button', { name: 'Show task list', exact: true }).click();
      for (const [title, overrides, label, token] of statusCases) {
        Object.assign(statusFixture, statusBase, overrides, { title }); await sync();
        const row = page.locator('[data-task="status-fixture"]');
        await expect(row.locator('.task-link')).toContainText(title);
        await expectStatus(row.locator('.status'), label, token);
      }
      Object.assign(statusFixture, statusBase, { title: 'Applied changes', delivery: applied }); await sync();
      await expectStatus(page.locator('[data-task="status-fixture"] .status'), 'Applied to document', '--text-3');
      await expectStatus(questionStatus, 'Completed', '--green');
      await page.screenshot({ path: `test-results/answer-status-${theme}-${width}.png`, fullPage: true, animations: 'disabled' });
      if (width === 390) await page.getByRole('button', { name: 'Hide task list', exact: true }).click();
    }
  }
  snapshot.tasks = snapshot.tasks.filter(item => item !== statusFixture); await sync();
  await page.emulateMedia({ colorScheme: 'light' });
  console.log('PASS: Status labels and dots distinguish available results from applied or committed changes in light and dark themes on desktop and mobile');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(questionViews.getByRole('button')).toHaveCount(2);
  await questionViews.getByRole('button', { name: 'Review', exact: true }).click();
  await expect(page.locator('.review-panel')).toBeVisible();
  await questionViews.getByRole('button', { name: 'Chat', exact: true }).click();
  await expect(page.getByText('This equation expresses conservation of mass.', { exact: true })).toBeVisible();
  await expect(page.locator('.sidebar')).toBeHidden();
  await expect(page.getByRole('button', { name: 'Show task list', exact: true })).toBeVisible();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  await page.screenshot({ path: 'test-results/answer-only-mobile.png', fullPage: true });
  for (const status of ['running', 'queued', 'waiting_input']) {
    question.status = status; await sync();
    await expect(page.locator('.panel-layout')).toHaveClass(/show-panel/);
    await expect(questionViews.getByRole('button')).toHaveCount(2);
    await expect(page.getByText('This equation expresses conservation of mass.', { exact: true })).toBeVisible();
  }
  question.status = 'reviewing';
  question.review = { ...task.review, job: { status: 'done', outcome: 'published' } };
  await page.setViewportSize({ width: 1440, height: 1000 }); await sync();
  await hideChat.click();
  await expect(page.locator('.review-frame')).toBeVisible();
  await expect(questionViews).toHaveCount(0);
  await expect(page.locator('.panel-layout')).toHaveAttribute('data-hidden');
  await expect(hideChat).toBeHidden();
  question.review.job.outcome = 'unchanged'; await sync();
  await expect(page.locator('.review-frame')).toBeVisible();
  console.log('PASS: Answer-only tasks keep the PDF and chat views without a generate prompt; reload, mobile, follow-up questions, and later manuscript changes preserve the review preference');
  assert.deepEqual(errors, []);
  console.log('PASS: Current changes resolve to clean PDF; history and explicit undo; sent/working states; notes on accepted text; mixed decisions; new rounds; older rounds read-only; mobile');
} finally { await browser.close(); await server.close(); }
