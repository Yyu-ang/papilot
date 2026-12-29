import { readyRequirements } from './required-tools-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';
import { dragPdfText } from './pdf-selection-fixture.mjs';

// The PDF's tool rail: each tool marks the way its name says, keys pick
// tools, the magic pen's wheel and number keys add quick notes, its menu and
// settings change them, and anchors share the rail without widening the header.
const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 900 } });
const errors = []; page.on('pageerror', error => errors.push(error.message));
const origin = `http://127.0.0.1:${server.server.address().port}`;
const snapshot = { version: 'test', csrf: 'fixture', projects: [{ id: 'paper', name: 'Paper', path: '/tmp/paper' }], tasks: [], requests: [], runtime: { connected: true, authenticated: true, models: [] } };
const git = { branch: 'main', files: [] };
let notes = [], serial = 0, quickNotes = null;
const deletedNotes = new Map();
let failHistoryDelete = false, releaseHistoryDelete;
await page.route('**/api/**', async route => {
  const url = new URL(route.request().url()), json = value => route.fulfill({ json: value });
  if (url.pathname === '/api/note-alternatives') return route.fulfill({ json: { noteAlternatives: true, noteAlternativeRange: 'few' } });
  if (url.pathname === '/api/indirect-changes') return json({ indirectChanges: false });
  if (url.pathname === '/api/updates') return json({ currentVersion: snapshot.version, latestVersion: null, phase: 'idle', checkedAt: 1, error: null, canUpdate: true });
  if (url.pathname === '/api/runtime/requirements') return route.fulfill({ json: readyRequirements });
  if (url.pathname === '/api/task-center') return json({ tasks: [], active: 0 });
  if (url.pathname === '/api/state') return json(snapshot);
  if (url.pathname === '/api/indirect-changes') return json({ indirectChanges: false });
  if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
  if (url.pathname.endsWith('/files')) return json({ document: null, files: [] });
  if (url.pathname.endsWith('/skills')) return json({ skills: [] });
  if (url.pathname.endsWith('/git')) return json(git);
  if (url.pathname.endsWith('/manuscript')) return json({ git, build: { status: 'ready', key: 'pdf', pages: [[612, 792], [612, 792]] }, annotations: notes });
  if (url.pathname.endsWith('/manuscript.pdf')) return route.fulfill({ contentType: 'application/pdf', body: fs.readFileSync('tests/fixtures/outline.pdf') });
  if (url.pathname.endsWith('/manuscript/words')) return json(JSON.parse(fs.readFileSync('tests/fixtures/outline-words.json', 'utf8'))[Number(url.searchParams.get('page'))]);
  if (url.pathname === '/api/quick-notes') {
    if (route.request().method() === 'POST') quickNotes = route.request().postDataJSON().quickNotes;
    return json({ quickNotes });
  }
  if (url.pathname.endsWith('/annotations')) {
    const body = route.request().postDataJSON();
    const note = { ...body, quote: body.quote || '', comment: body.comment || '', id: `mark-${++serial}`, projectId: 'paper', source: null, createdAt: serial };
    notes.push(note); return json(note);
  }
  const edit = url.pathname.match(/\/annotations\/(mark-\d+)$/);
  if (edit) { const note = notes.find(note => note.id === edit[1]); note.comment = route.request().postDataJSON().comment; return json(note); }
  if (url.pathname.endsWith('/delete')) {
    if (failHistoryDelete) { failHistoryDelete = false; return route.fulfill({ status: 500, json: { error: 'History fixture failure' } }); }
    if (releaseHistoryDelete) await new Promise(resolve => { releaseHistoryDelete = resolve; });
    const id = url.pathname.split('/').at(-2); deletedNotes.set(id, notes.find(note => note.id === id));
    notes = notes.filter(note => note.id !== id); return json({ ok: true });
  }
  if (url.pathname.endsWith('/restore')) {
    const id = url.pathname.split('/').at(-2), note = deletedNotes.get(id);
    if (note && !notes.some(item => item.id === id)) notes.push(note);
    notes.sort((a, b) => a.createdAt - b.createdAt); return json({ annotations: notes });
  }
  if (url.pathname.endsWith('/note-results')) return json({ notes: [] });
  throw Error(`Unexpected fixture request ${url.pathname}`);
});
const rail = () => page.getByRole('toolbar', { name: 'Marking tools' });
// The tools float as a bar inside the rail's gutter; the bar's edges are the toolbar's.
const railBar = () => rail().locator('.rail-items');
const tool = name => rail().getByRole('button', { name, exact: true });
const words = () => page.locator('.page[data-page-number="1"] .textLayer span').filter({ hasText: /\S/ });
async function selectText(index, release = true) {
  if (release) return dragPdfText(page, words().nth(index));
  // Keep a selection pending for the test that picks a marking tool later.
  await words().nth(index).evaluate(element => {
    const range = document.createRange(); range.selectNodeContents(element);
    const selection = document.getSelection(); selection.removeAllRanges(); selection.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  });
}
// Floating cards are placed on animation frames and settings scroll a row into
// view smoothly; act on an element once its box has held still.
async function settled(target) {
  let previous = '', changedAt = Date.now();
  await expect.poll(async () => {
    const box = await target.boundingBox(), value = JSON.stringify(box);
    if (value !== previous) { previous = value; changedAt = Date.now(); }
    return Boolean(box) && Date.now() - changedAt >= 200;
  }).toBe(true);
  return target.boundingBox();
}
const key = async value => { await page.locator('.pdf-container').focus(); await page.keyboard.press(value); };
async function expectRailStable(action, description) {
  const tracker = await rail().evaluateHandle(element => {
    const items = [element, ...element.querySelectorAll('.rail-tool')].filter(item => item.getClientRects().length);
    const position = item => {
      const { x, y, width, height } = item.getBoundingClientRect();
      return [x, y, width, height];
    };
    const before = items.map(item => JSON.stringify(position(item)));
    let frame, movement;
    const sample = () => {
      for (const [index, item] of items.entries()) {
        const after = JSON.stringify(position(item));
        if (after !== before[index]) {
          movement = `${item.getAttribute('aria-label')} moved from ${before[index]} to ${after}`;
          return;
        }
      }
      frame = requestAnimationFrame(sample);
    };
    frame = requestAnimationFrame(sample);
    return async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      cancelAnimationFrame(frame);
      return movement;
    };
  });
  try {
    await action();
    assert.equal(await tracker.evaluate(stop => stop()), undefined, description);
  } finally {
    await tracker.dispose();
  }
}
try {
  await page.goto(origin);
  await words().first().waitFor();
  await expect(rail().getByRole('button')).toHaveCount(15);
  await expect(rail().getByRole('button', { name: /^(Back|Forward) in PDF$/ })).toHaveCount(0);
  await expect(rail().locator('.rail-separator')).toHaveCount(1);
  await expect(tool('Undo')).toBeDisabled(); await expect(tool('Redo')).toBeDisabled();
  assert.deepEqual(await rail().getByRole('button').evaluateAll(buttons => buttons.slice(-4).map(button => button.getAttribute('aria-label'))), ['Undo', 'Redo', 'Anchors', 'Add anchor']);
  const railBox = await railBar().boundingBox(), addBox = await tool('Add anchor').boundingBox();
  const bottomGap = railBox.y + railBox.height - addBox.y - addBox.height;
  assert.ok(bottomGap >= 0 && bottomGap < 12, 'Anchors follow history at the end of the rail');
  // Retracting the rail gives the width back to the PDF, keeps the selected
  // tool and keyboard shortcuts. Reopening the page starts expanded.
  const collapse = () => tool('Collapse marking tools'), expand = () => tool('Expand marking tools');
  const expandedWidth = (await settled(page.locator('.pdf-container'))).width;
  const toggleBox = await collapse().boundingBox();
  assert.ok(toggleBox.y + toggleBox.height <= railBox.y, 'Collapse comes before the tools visually as well as in keyboard order');
  await page.screenshot({ path: 'test-results/pdf-tools-expanded.png' });
  await key('q');
  await collapse().click();
  await expect(expand()).toHaveAttribute('aria-expanded', 'false');
  await expect(expand()).toBeFocused();
  await expect(rail().getByRole('button')).toHaveCount(1);
  await expect(page.locator('.pdf-view')).toHaveClass(/tool-magic/);
  assert.ok((await settled(page.locator('.pdf-container'))).width > expandedWidth + 40);
  const reopenBox = await expand().boundingBox();
  assert.ok(reopenBox.width >= 24 && reopenBox.height >= 24, 'The reopen button is a full pointer target');
  assert.ok(Math.abs(toggleBox.x + toggleBox.width / 2 - reopenBox.x - reopenBox.width / 2) < 1
    && Math.abs(toggleBox.y + toggleBox.height / 2 - reopenBox.y - reopenBox.height / 2) < 1, 'The toggle stays in the same place when the rail folds away');
  await key('h');
  await expect(page.locator('.pdf-view')).toHaveClass(/tool-hand/);
  await expand().click();
  await expect(tool('Hand')).toHaveAttribute('aria-pressed', 'true');
  await collapse().click();
  await page.evaluate(() => localStorage.setItem('papilot:pdf-tools-collapsed', 'true'));
  await page.reload();
  await words().first().waitFor();
  await expect(collapse()).toHaveAttribute('aria-expanded', 'true');
  await expect(rail().getByRole('button')).toHaveCount(15);
  await collapse().click();
  await expect(expand()).toBeVisible();
  await page.screenshot({ path: 'test-results/pdf-tools-collapsed.png' });
  await page.mouse.move(1000, 250);
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(expand()).toHaveCSS('background-color', 'rgb(17, 17, 17)');
  await page.screenshot({ path: 'test-results/pdf-tools-collapsed-dark.png' });
  await expand().focus();
  await page.keyboard.press('Enter');
  await expect(collapse()).toHaveAttribute('aria-expanded', 'true');
  await expect(collapse()).toBeFocused();
  await expect(rail().getByRole('button')).toHaveCount(15);
  await settled(rail());
  await page.screenshot({ path: 'test-results/pdf-tools-expanded-dark.png' });
  await page.emulateMedia({ colorScheme: 'light' });
  // The note tool is its own color picker: a click picks it, a second opens colors.
  await expectRailStable(async () => {
    await tool('Note').click();
    await expect(tool('Note')).toHaveAttribute('aria-pressed', 'true');
  }, 'Selecting Note keeps the marking toolbar in place');
  await expect(page.getByRole('menu', { name: 'Annotation group color' })).toHaveCount(0);
  await tool('Note').click();
  await page.getByRole('menuitemradio', { name: 'Green', exact: true }).click();
  await expect(tool('Note')).toHaveAttribute('data-group', 'green');
  await tool('Note').click();
  await page.getByRole('menuitemradio', { name: 'Individual notes', exact: true }).click();
  await expect(tool('Note')).not.toHaveAttribute('data-group');
  await key('v');
  await expect(tool('Select')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.pdf-compact-tools')).toBeHidden();

  // Delete strikes text out at once; the mark's card takes a replacement.
  await key('d');
  await expect(tool('Delete')).toHaveAttribute('aria-pressed', 'true');
  await selectText(0);
  await expect.poll(() => notes.length).toBe(1);
  assert.deepEqual([notes[0].kind, notes[0].comment], ['delete', '']);
  await expect(page.locator('.note-mark[data-kind="delete"]')).toHaveCount(1);
  // History waits for the server, preserves a failed operation for retry, and
  // restores the same annotation (including its original id and geometry).
  const originalMark = structuredClone(notes[0]);
  // Short windows scroll the tools while history stays visible and clickable.
  for (const height of [400, 320]) {
    await page.setViewportSize({ width: 1440, height });
    const railBox = await settled(railBar()), undoBox = await tool('Undo').boundingBox(), addBox = await tool('Add anchor').boundingBox();
    const gap = railBox.y + railBox.height - addBox.y - addBox.height;
    assert.ok(gap >= 0 && gap < 12 && undoBox.y >= railBox.y);
    await tool('Undo').click(); await expect.poll(() => notes.length).toBe(0);
    await tool('Redo').click(); await expect.poll(() => notes).toEqual([originalMark]);
    await tool('Hand').hover();
    const tip = tool('Hand').locator('.rail-tip');
    await expect(tip).toBeVisible();
    const tipBox = await tip.boundingBox();
    assert.ok(tipBox.x >= railBox.x + railBox.width && tipBox.y >= 0 && tipBox.y + tipBox.height <= height, 'Hover hints escape scroll clipping and stay in the viewport');
    assert.ok(await rail().locator('.rail-tools').evaluate(element => element.scrollTop > 0));
    await page.screenshot({ path: `test-results/pdf-tools-short-${height}.png` });
    await tool('Hand').click(); await expect(tool('Hand')).toHaveAttribute('aria-pressed', 'true');
    await tool('Magic pen').hover(); await expect(tool('Magic pen').locator('.rail-tip')).toBeVisible();
  }
  // Closing a menu restores keyboard focus while the browser is still
  // changing its popover stack. The hint must wait and never re-enter it.
  for (let repeat = 0; repeat < 3; repeat++) {
    await tool('Collapse marking tools').focus();
    for (const name of ['Find in PDF', 'Magic pen']) {
      await page.keyboard.press('Tab'); await expect(tool(name)).toBeFocused();
    }
    await expect(tool('Magic pen').locator('.rail-tip')).toBeVisible();
    await page.keyboard.press('Shift+Tab');
    await expect(tool('Find in PDF')).toBeFocused();
    await expect(page.locator('.rail-tip:popover-open')).toHaveCount(0);
    await page.keyboard.press('Tab');
    for (let index = 0; index < 7; index++) await page.keyboard.press('Tab');
    await expect(tool('Hand')).toBeFocused();
    await expect(tool('Hand').locator('.rail-tip')).toBeVisible();
    await page.keyboard.press('Enter');
    await tool('Magic pen').hover();
    await expect(tool('Magic pen').locator('.rail-tip')).toBeVisible();
    await tool('Magic pen').click(); await tool('Magic pen').click();
    const menu = rail().getByRole('menu', { name: 'Quick notes' });
    await expect(menu).toBeVisible();
    await expect(tool('Magic pen').locator('.rail-tip')).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(tool('Magic pen')).toBeFocused();
    await expect(tool('Magic pen').locator('.rail-tip')).toBeVisible();
    await page.mouse.move(1000, 250);
    await page.getByRole('textbox', { name: 'Describe the revision', exact: true }).focus();
    await expect(page.locator('.rail-tip:popover-open')).toHaveCount(0);
    assert.deepEqual(errors, []);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await key('d');
  failHistoryDelete = true;
  await tool('Undo').click();
  await expect(page.getByRole('alert').filter({ hasText: 'History fixture failure' })).toBeVisible();
  await expect(tool('Undo')).toBeEnabled(); await expect(tool('Redo')).toBeDisabled();
  assert.deepEqual(notes, [originalMark]);
  releaseHistoryDelete = true;
  await tool('Undo').click();
  await expect(tool('Undo')).toBeDisabled(); await expect(tool('Redo')).toBeDisabled();
  await expect.poll(() => typeof releaseHistoryDelete).toBe('function');
  releaseHistoryDelete(); releaseHistoryDelete = undefined;
  await expect.poll(() => notes.length).toBe(0);
  await expect(tool('Redo')).toBeEnabled();
  await tool('Redo').click();
  await expect.poll(() => notes).toEqual([originalMark]);
  await expect(tool('Undo')).toBeEnabled();
  await key('ControlOrMeta+z'); await expect.poll(() => notes.length).toBe(0);
  await expect(tool('Redo')).toBeEnabled();
  await key('ControlOrMeta+Shift+z'); await expect.poll(() => notes).toEqual([originalMark]);
  const card = page.getByRole('dialog', { name: /^PDF note/ });
  for (const size of [{ width: 1440, height: 900 }, { width: 1440, height: 400 }, { width: 820, height: 700 }, { width: 681, height: 500 }]) {
    await page.setViewportSize(size); await settled(rail());
    const viewport = `${size.width}×${size.height}`;
    await expectRailStable(async () => {
      await page.locator('.note-tag[data-kind="delete"]').click();
      await expect(card).toBeVisible();
    }, `Opening an existing mark keeps the marking toolbar in place at ${viewport}`);
    await expectRailStable(async () => {
      await page.keyboard.press('Escape');
      await expect(card).toHaveCount(0);
    }, `Closing an existing mark keeps the marking toolbar in place at ${viewport}`);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator('.note-tag[data-kind="delete"]').click();
  await expect(card).toContainText('Delete this text');
  await card.getByRole('button', { name: /^Edit note \d+$/ }).click();
  await expect(card.getByRole('textbox')).toHaveAttribute('placeholder', 'Replace with… (leave empty to delete)');
  // Left empty, the deletion still goes into the task.
  await page.keyboard.press('Enter');
  await expect(card).toHaveCount(0);

  await page.locator('.note-tag[data-kind="delete"]').click();
  const include = card.getByRole('button', { name: 'Include note 1 in this task' });
  await expect(include).toHaveAttribute('aria-pressed', 'true');
  await settled(include); await include.click();
  await expect(include).toHaveAttribute('aria-pressed', 'false');
  await card.getByRole('button', { name: /^Edit note \d+$/ }).click();
  await card.getByRole('textbox').fill('plainer words');
  await page.keyboard.press('Escape');
  await expect.poll(() => notes[0].comment).toBe('plainer words');
  // Marking waits while a note saves; the card closes once it has.
  await expect(card).toHaveCount(0);

  // Editing a comment has its own history entry and leaves the mark in place.
  await tool('Undo').click();
  await expect.poll(() => notes[0].comment).toBe('');
  await tool('Redo').click();
  await expect.poll(() => notes[0].comment).toBe('plainer words');

  await expect(tool('Undo')).toBeEnabled();

  // The magic pen opens its wheel where the drag ended; a number picks a slot.
  await key('q');
  await selectText(1);
  const wheel = page.getByRole('menu', { name: 'Quick notes' });
  await expect(wheel).toBeVisible();
  await expect(wheel.getByRole('menuitem')).toHaveCount(6);
  await wheel.getByRole('menuitem', { name: /Runt/ }).hover();
  await expect(page.locator('.stamp-caption')).toContainText('last line of this paragraph');
  await page.screenshot({ path: 'test-results/pdf-tools-wheel.png' });
  await expect(page.locator('.stamp-center-name')).toContainText('Runt');
  // Arrow keys move focus with the light, so Enter takes the lit slot.
  await page.keyboard.press('Tab');
  await expect(wheel.getByRole('menuitem', { name: 'Polish' })).toBeFocused();
  await page.keyboard.press('ArrowRight'); await page.keyboard.press('ArrowRight');
  await expect(wheel.getByRole('menuitem', { name: 'Runt' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(wheel).toHaveCount(0);
  await expect.poll(() => notes.length).toBe(2);
  assert.equal(notes[1].stamp, 'Runt');
  assert.match(notes[1].comment, /last line of this paragraph/);
  await expect(page.locator('.note-tag[data-stamp]')).toContainText('Runt');
  // The middle writes an ordinary note instead.
  await selectText(2);
  await wheel.getByRole('menuitem', { name: 'Write a note instead' }).click();
  await expect(page.getByRole('dialog', { name: /^PDF note/ }).getByRole('textbox')).toBeFocused();
  await page.keyboard.press('Escape');
  assert.equal(notes.length, 2);

  // A number key keeps a quick note on the pen: marks skip the wheel, and a
  // click on the page marks a point there.
  await key('5');
  await expect(page.locator('.stamp-lock')).toContainText('Verify');
  await expect(rail().locator('.rail-badge')).toHaveText('5');
  await collapse().click();
  const penBox = await settled(expand()), lockBox = await page.locator('.stamp-lock').boundingBox();
  assert.ok(lockBox.x >= penBox.x + penBox.width, 'The quick-note status stays clear of the reopen button');
  await expand().click();
  await selectText(3);
  await expect.poll(() => notes.length).toBe(3);
  await expect(wheel).toHaveCount(0);
  assert.equal(notes[2].stamp, 'Verify');
  const first = await words().nth(4).boundingBox();
  await page.mouse.click(first.x + first.width + 1, first.y + first.height / 2);
  await expect.poll(() => notes.length).toBe(4);
  assert.equal(notes[3].kind, 'point');
  assert.match(notes[3].quote, /‸/);
  await expect(page.locator('.note-point[data-stamp]')).toHaveCount(1);
  // A click that closes a card does only that.
  await page.locator('.note-tag[data-stamp]').first().click();
  await expect(page.getByRole('dialog', { name: /^PDF note/ })).toBeVisible();
  await page.mouse.click(first.x + first.width + 1, first.y + first.height / 2 + 40);
  await expect(page.getByRole('dialog', { name: /^PDF note/ })).toHaveCount(0);
  await page.waitForTimeout(400);
  assert.equal(notes.length, 4);
  await key('Escape');
  await expect(page.locator('.stamp-lock')).toHaveCount(0);
  await key('Escape');
  await expect(tool('Select')).toHaveAttribute('aria-pressed', 'true');

  // Clicking the magic pen again lists its quick notes: one can stay on the
  // pen, and the list itself is edited in settings.
  await key('q');
  await tool('Magic pen').click();
  const menu = rail().getByRole('menu', { name: 'Quick notes' });
  await expect(menu.getByRole('menuitemradio')).toHaveCount(6);
  await page.screenshot({ animations: 'disabled', path: 'test-results/pdf-tools-menu.png' });
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.screenshot({ animations: 'disabled', path: 'test-results/pdf-tools-menu-dark.png' });
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await menu.getByRole('menuitemradio', { name: /Connect/ }).click();
  await expect(rail().locator('.rail-badge')).toHaveText('4');
  await tool('Magic pen').click();
  await menu.getByRole('menuitemradio', { name: /Choose on the wheel/ }).click();
  await expect(rail().locator('.rail-badge')).toHaveCount(0);
  await tool('Magic pen').click();
  await menu.getByRole('menuitem', { name: 'Edit quick notes…' }).click();
  const settings = page.getByRole('dialog', { name: 'Quick notes' }), list = settings.getByRole('list', { name: 'Quick notes' });
  await expect(list.getByRole('listitem')).toHaveCount(5);
  // A new note, with its own icon; presets that stay as they are keep only their ids.
  await settings.getByRole('button', { name: 'Add quick note' }).click();
  await settings.getByLabel('Short name').fill('Define');
  await settings.getByLabel('Instruction').fill('Define this term where it first appears.');
  await settings.getByRole('button', { name: 'Choose an icon' }).click();
  await page.getByRole('radio', { name: 'Book' }).click();
  await settings.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(list.getByRole('listitem')).toHaveCount(6);
  await expect.poll(() => quickNotes?.length).toBe(6);
  assert.deepEqual(quickNotes.slice(0, 5), ['polish', 'tighten', 'runt', 'connect', 'verify'].map(id => ({ id })));
  assert.deepEqual({ ...quickNotes[5], id: '' }, { id: '', label: 'Define', instruction: 'Define this term where it first appears.', icon: 'book' });
  await page.screenshot({ path: 'test-results/pdf-tools-settings.png' });
  // Arrow keys move a note, and focus stays on it; a handle drags one.
  const handle = name => list.getByRole('button', { name: `Move ${name}` });
  await handle('Define').focus();
  await page.keyboard.press('ArrowUp');
  await expect.poll(() => quickNotes[4].label).toBe('Define');
  await expect(handle('Define')).toBeFocused();
  const from = await settled(handle('Polish')), to = await settled(list.getByRole('listitem').last());
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2); await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2, to.y + to.height - 4, { steps: 8 }); await page.mouse.up();
  await expect.poll(() => quickNotes.at(-1).id).toBe('polish');
  await expect(list.getByRole('listitem').first()).toContainText('Shorten');
  // A removal can be undone; restoring the presets saves nothing at all.
  await list.getByRole('button', { name: 'Delete Shorten' }).click();
  await expect(list.getByRole('listitem')).toHaveCount(5);
  await settings.getByRole('button', { name: 'Undo' }).click();
  await expect(list.getByRole('listitem')).toHaveCount(6);
  await page.keyboard.press('Escape');
  await expect(settings).toHaveCount(0);
  // The wheel offers the list as saved.
  await selectText(7);
  await expect(wheel.getByRole('menuitem')).toHaveCount(7);
  await expect(wheel.getByRole('menuitem').first()).toHaveAccessibleName('Shorten');
  await page.keyboard.press('Escape');
  await expect(wheel).toHaveCount(0);
  await tool('Magic pen').click();
  await menu.getByRole('menuitem', { name: 'Edit quick notes…' }).click();
  await settings.getByRole('button', { name: 'Restore presets' }).click();
  await expect.poll(() => quickNotes).toBe(null);
  await expect(list.getByRole('listitem')).toHaveCount(5);
  await page.keyboard.press('Escape');
  await key('Escape');
  assert.equal(notes.length, 4);

  // A sticky note goes wherever the page is clicked, with the line beside it.
  await key('p');
  const paper = await page.locator('.page[data-page-number="1"]').boundingBox();
  const sticky = page.getByRole('dialog', { name: /^PDF note/ });
  await expectRailStable(async () => {
    await page.mouse.click(paper.x + paper.width * 0.5, paper.y + paper.height * 0.3);
    await expect(sticky.getByRole('textbox')).toBeFocused();
  }, 'Opening a new sticky note keeps the marking toolbar in place');
  await expect(page.locator('.note-point.draft')).toHaveCount(1);
  await page.keyboard.type('Explain why here.');
  await page.keyboard.press('Enter');
  await expect.poll(() => notes.length).toBe(5);
  assert.deepEqual([notes[4].kind, notes[4].comment], ['point', 'Explain why here.']);
  await tool('Undo').click(); await expect.poll(() => notes.length).toBe(4);
  await tool('Redo').click(); await expect.poll(() => notes.length).toBe(5);

  // Deleting a note can be undone and redone; a new edit starts a new branch.
  await key('v');
  await page.locator('.note-tag[data-kind="point"]').last().click();
  await sticky.getByRole('button', { name: /^Delete note \d+$/ }).click();
  await expect.poll(() => notes.length).toBe(4);
  await tool('Undo').click(); await expect.poll(() => notes.length).toBe(5);
  await tool('Redo').click(); await expect.poll(() => notes.length).toBe(4);
  await tool('Undo').click(); await expect.poll(() => notes.length).toBe(5);
  await key('Escape');

  // A selection made first takes the tool picked for it.
  await key('v');
  await selectText(6, false);
  await expect(page.getByRole('button', { name: 'Add note', exact: true })).toBeVisible();
  await expectRailStable(async () => {
    await tool('Note').click();
    await expect(card.getByRole('textbox')).toBeFocused();
  }, 'Opening a note from selected text keeps the marking toolbar in place');
  await page.screenshot({ path: 'test-results/pdf-tools-note-open.png', animations: 'disabled' });
  await expectRailStable(async () => {
    await page.keyboard.press('Escape');
    await expect(card).toHaveCount(0);
    await key('v');
    await expect(tool('Select')).toHaveAttribute('aria-pressed', 'true');
  }, 'Closing a note and returning to Select keeps the marking toolbar in place');
  await selectText(6, false);
  await expect(page.getByRole('button', { name: 'Add note', exact: true })).toBeVisible();
  await page.keyboard.press('d');
  await expect.poll(() => notes.length).toBe(6);
  assert.equal(notes[5].kind, 'delete');
  await expect(tool('Redo')).toBeDisabled();
  // Focusing the sidebar must never undo manuscript annotations.
  await page.locator('#task-sidebar .manuscript-link').focus();
  await page.keyboard.press('ControlOrMeta+z');
  await page.waitForTimeout(150);
  assert.equal(notes.length, 6, 'sidebar focus must not undo manuscript annotations');

  // The hand drags the pages; Space borrows it and a tap still turns the page.
  await page.setViewportSize({ width: 1440, height: 600 });
  await key('h');
  const box = page.locator('.pdf-container'), before = await box.evaluate(element => element.scrollTop);
  const view = await box.boundingBox();
  await page.mouse.move(view.x + view.width / 2, view.y + 400); await page.mouse.down();
  await page.mouse.move(view.x + view.width / 2, view.y + 100, { steps: 6 }); await page.mouse.up();
  await expect.poll(() => box.evaluate(element => element.scrollTop)).toBeGreaterThan(before + 200);
  await key('v');
  const top = await box.evaluate(element => element.scrollTop);
  await page.keyboard.down(' ');
  await expect(page.locator('.pdf-view')).toHaveClass(/tool-hand/);
  await page.keyboard.up(' ');
  await expect(page.locator('.pdf-view')).toHaveClass(/tool-select/);
  await expect.poll(() => box.evaluate(element => element.scrollTop)).toBeGreaterThan(top + 100);
  // Space over the region tool drags the page and draws no box.
  await key('m');
  await page.keyboard.down(' ');
  await page.mouse.move(view.x + view.width / 2, view.y + 400); await page.mouse.down();
  await page.mouse.move(view.x + view.width / 2 + 80, view.y + 250, { steps: 6 }); await page.mouse.up();
  await page.keyboard.up(' ');
  await page.waitForTimeout(300);
  await expect(page.getByRole('dialog', { name: /^PDF note/ })).toHaveCount(0);
  await key('v');

  // Keys typed into a note stay there.
  await page.locator('.note-tag[data-kind="point"]').last().click();
  await page.getByRole('dialog', { name: /^PDF note/ }).getByRole('button', { name: /^Edit note \d+$/ }).click();
  await page.keyboard.type(' dq');
  const beforeTypingUndo = structuredClone(notes);
  await page.keyboard.press('ControlOrMeta+z');
  await page.keyboard.press('ControlOrMeta+Shift+z');
  assert.deepEqual(notes, beforeTypingUndo, 'Text editing must keep native undo and redo');
  await expect(tool('Undo')).toBeDisabled();
  await expect(tool('Select')).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');

  // Phones show the floating bottom capsule by default, and collapse it down into a compact pill.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('group', { name: 'Manuscript view' }).getByRole('button', { name: 'PDF', exact: true }).click();
  await expect(page.locator('.pdf-compact-tools')).toBeHidden();
  await expect(rail()).toBeVisible();
  await expect(rail()).toHaveAttribute('aria-orientation', 'horizontal');
  // Hand stays on desktop; phones keep direct anchor creation beside the list.
  await expect(rail().getByRole('button')).toHaveCount(14);
  await expect(rail().locator('.pdf-anchor-quick-add')).toBeVisible();
  await expect(rail().getByRole('button', { name: 'Hand', exact: true })).toHaveCount(0);
  const mobileRailBox = await settled(rail());
  assert.ok(mobileRailBox.x >= 0 && mobileRailBox.x + mobileRailBox.width <= 390 && mobileRailBox.y > 700, 'Phone marking capsule floats within the bottom viewport');
  await page.screenshot({ path: 'test-results/pdf-tools-mobile-expanded.png' });
  await tool('Note').click(); await tool('Note').click();
  const palette = page.getByRole('menu', { name: 'Annotation group color' });
  await expect(palette).toBeVisible();
  const paletteBox = await palette.boundingBox();
  assert.ok(paletteBox.y + paletteBox.height <= mobileRailBox.y && paletteBox.x >= 0 && paletteBox.x + paletteBox.width <= 390, 'Color palette opens above the bottom capsule');
  await page.keyboard.press('Escape');
  await collapse().click();
  await expect(rail()).toHaveAttribute('data-collapsed', 'true');
  await expect(rail().getByRole('button')).toHaveCount(1);
  await expect(expand()).toBeVisible();
  const pillBox = await settled(rail());
  assert.ok(pillBox.height <= 34 && pillBox.y > mobileRailBox.y, 'Collapsed phone pill shrinks down to the bottom edge');
  await page.screenshot({ path: 'test-results/pdf-tools-mobile-collapsed.png' });
  await expect(page.locator('.pdf-view')).toHaveClass(/tool-select/);
  await expand().click();
  await expect(rail()).toHaveAttribute('data-collapsed', 'false');
  await expect(rail().getByRole('button')).toHaveCount(14);
  await collapse().click();
  await page.reload();
  await page.getByRole('group', { name: 'Manuscript view' }).getByRole('button', { name: 'PDF', exact: true }).click();
  await expect(collapse()).toHaveAttribute('aria-expanded', 'true');
  await expect(rail().getByRole('button')).toHaveCount(14);
  assert.deepEqual(errors, []);
  console.log('PASS: collapsible rail, bottom undo/redo, history retries and keyboard shortcuts, native text undo, deletions with replacements, the magic pen wheel, number lock, menu and settings, points, sticky notes, hand and Space, tool-after-selection, and phone collapsible bottom capsule.');
} finally { await browser.close(); await server.close(); }
