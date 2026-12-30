// Editing the manuscript's LaTeX by hand from its PDF and from its Changes
// view, through the browser, against a real Papilot server, review engine,
// Git and LaTeX. Only the agents are inert; the repository, state and
// browser profile are disposable.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chromium, expect } from './playwright.mjs';
import { selectOption } from './select.mjs';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-source-edit-'));
process.env.PAPILOT_DATA = path.join(temp, 'data');
delete process.env.PAPILOT_DESKTOP;
const [{ App, createServer }, { Store }, { Workspace }, { Manuscripts }, { buildApp, gitQueue }, { Updates }, { AGENT_IDS }] = await Promise.all([
  import('../engine/src/server.ts'), import('../src/server/store.ts'), import('../src/server/workspace.ts'), import('../src/server/manuscript.ts'),
  import('../src/server/app.ts'), import('../src/server/updates.ts'), import('../src/shared.ts'),
]);
class InertAgent extends EventEmitter { ready = false; close() {} }
const root = path.join(temp, 'paper'), intro = path.join(root, 'sections/intro.tex');
const longName = 'chapter-' + 'x'.repeat(80) + '.tex';
const git = (...args) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
// Filler between the passages keeps their changes apart in the Changes view.
const FILLER = Array.from({ length: 10 }, (_, index) => `Filler sentence ${index + 1} keeps the changes apart.`).join('\n');
const ORIGINAL = `\\section{Introduction}\nAn opening paragraph that sets the scene.\nIt has a second line of prose.\n\nA separate paragraph about pelicans.\nPelicans glide over the water.\n\n${FILLER}\n\nA closing paragraph.\n`;
fs.mkdirSync(path.join(root, 'sections'), { recursive: true });
fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\n\\begin{document}\n\\input{sections/intro}\n\\end{document}\n');
fs.writeFileSync(intro, ORIGINAL);
fs.writeFileSync(path.join(root, longName), '% stray null byte\0\n');
git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost');
git('add', '.'); git('commit', '-qm', 'Paper');

const engine = new App(root);
const reviewServer = createServer(engine);
await reviewServer.listen({ host: '127.0.0.1', port: 0 });
engine.url = `http://127.0.0.1:${reviewServer.server.address().port}`;
const call = async (route, body) => {
  const response = await fetch(engine.url + route, { method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', 'X-Review-Token': engine.csrf }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || response.statusText);
  return result;
};
const review = { url: engine.url, token: engine.csrf, get: route => call(route), post: (route, body = {}) => call(route, body) };
fs.mkdirSync(process.env.PAPILOT_DATA, { recursive: true });
const store = new Store(path.join(process.env.PAPILOT_DATA, 'state.sqlite3')), manuscripts = new Manuscripts();
const workspace = new Workspace(store, new InertAgent(), async () => review, Object.fromEntries(AGENT_IDS.filter(id => id !== 'codex').map(id => [id, new InertAgent()])));
store.saveProject({ id: 'paper', name: 'Pelican paper', path: root, createdAt: Date.now() });
const listener = { kind: 'local', port: 0, publicOrigin: '', owner: '' };
const updates = new Updates({ root: process.cwd(), data: process.env.PAPILOT_DATA, version: '0.9.2', port: 0, supported: false, busy: () => false, shutdown() {}, latest: async () => '0.9.2' });
const server = await buildApp({ precompileIdleMs: 600_000, store, workspace, manuscripts, listener, csrf: 'source-edit-test', serialGit: gitQueue(), dist: path.resolve('dist'), version: '0.9.2', connectReview: async () => review, updates });
await server.listen({ host: '127.0.0.1', port: 0 }); listener.port = server.server.address().port;
const origin = `http://127.0.0.1:${listener.port}`;
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1280, height: 900 } });
page.setDefaultTimeout(20000);
const errors = [];
page.on('pageerror', error => errors.push(error.message));
page.on('response', response => { if (response.status() >= 500) errors.push(`${response.status()} ${response.url()}`); });
fs.mkdirSync('test-results', { recursive: true });
const shot = name => page.screenshot({ path: `test-results/manuscript-source-${name}.png` });
const settle = async () => {
  let result;
  await expect.poll(async () => { result = await manuscripts.state('paper', root); return result.build.status; }, { timeout: 90000 }).not.toBe('building');
  return result.build;
};

try {
  assert.equal((await settle()).status, 'ready');
  await page.addInitScript(() => { localStorage.setItem('papilot:project', 'paper'); localStorage.setItem('papilot:language', 'en'); });
  await page.goto(origin);
  const word = text => page.locator('.pdf-view .textLayer span', { hasText: text }).first();
  await expect(word('pelicans')).toBeVisible({ timeout: 60000 });
  // The zoom chip keeps one width across percentages, so the toolbar holds still.
  // (The toolbar shows the chip only when there is room for it.)
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 1800, height: viewport.height });
  const zoomChip = page.getByRole('combobox', { name: 'Zoom', exact: true });
  const chipWidths = [];
  for (const value of ['0.75', '1', '4']) { await selectOption(zoomChip, value); chipWidths.push(await zoomChip.evaluate(element => element.getBoundingClientRect().width)); }
  assert.equal(new Set(chipWidths).size, 1, `zoom chip widths: ${chipWidths}`);
  await selectOption(zoomChip, 'page-width');
  await page.setViewportSize(viewport);
  const rail = page.getByRole('toolbar', { name: 'Marking tools' });
  const panel = page.locator('.source-panel'), field = panel.getByRole('textbox', { name: 'Edit source' });
  const tabs = page.getByRole('tablist', { name: 'Side panels' }), close = tabs.locator('.panel-tab-close'), unsaved = tabs.locator('.panel-tab-close[data-dirty]');
  // A build of the working tree as it is now, finished and shown.
  // The page learns of the build at its next poll.
  const compiled = async () => { const build = await settle(); assert.equal(build.status, 'ready', build.error); await expect(page.locator('.manuscript-note.error.brief')).toHaveCount(0, { timeout: 30000 }); return build; };
  const text = () => field.evaluate(content => [...content.querySelectorAll('.cm-line')].map(line => line.textContent).join('\n'));
  const setText = async value => { await field.click(); await page.keyboard.press('ControlOrMeta+a'); await page.keyboard.insertText(value); };
  // A flash lasts a moment: record every line that flashes from now on.
  const watchFlashes = () => page.evaluate(() => {
    const seen = window.flashedLines = [];
    new MutationObserver(() => document.querySelectorAll('.source-panel .cm-source-flash').forEach(line => seen.push(line.textContent)))
      .observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
  });
  const flashed = () => page.evaluate(() => (window.flashedLines || []).join('\n'));

  // A non-UTF-8 comment can compile successfully but prevents opening the source.
  fs.writeFileSync(intro, Buffer.concat([Buffer.from('% café\n', 'latin1'), Buffer.from(ORIGINAL)]));
  const encodingError = 'Could not read “sections/intro.tex” as UTF-8. Check its encoding in a text editor, then save a UTF-8 copy.';
  const sourceAlert = panel.getByRole('alert');
  await rail.getByRole('button', { name: 'Edit source', exact: true }).click();
  await word('pelicans').click();
  await expect(sourceAlert).toHaveText(encodingError);
  await shot('encoding-error');
  await close.click();

  const fileMenu = page.locator('.sidebar').getByRole('button', { name: /^Files/ });
  await fileMenu.click();
  const files = page.getByRole('list', { name: 'Repository files' });
  const sections = files.getByRole('button', { name: 'sections', exact: true });
  await sections.click();
  await files.getByRole('button', { name: 'intro.tex', exact: true }).click();
  await expect(sourceAlert).toHaveText(encodingError);
  await close.click();
  fs.writeFileSync(intro, ORIGINAL);
  await manuscripts.written('paper', root); await compiled();

  await fileMenu.click();
  await files.getByRole('button', { name: longName, exact: true }).click();
  await expect(sourceAlert).toHaveText(`“${longName}” contains null bytes. Check its encoding and contents in a text editor.`);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize({ width: 320, height: 720 });
  await expect(page.locator('#task-sidebar')).toBeHidden();
  await expect(sourceAlert).toBeVisible();
  await expect.poll(() => sourceAlert.evaluate(el => el.scrollWidth === el.clientWidth)).toBe(true);
  await shot('encoding-error-narrow');
  await page.setViewportSize(viewport);
  await page.emulateMedia({ colorScheme: 'light' });
  await close.click();

  // Saved anchors bind to selected TeX, then update after actual recompilation.
  const anchors = page.getByRole('dialog', { name: 'Anchors', exact: true });
  const anchorButton = page.getByRole('button', { name: 'Anchors', exact: true });
  await expect(page.getByRole('button', { name: 'Add anchor', exact: true })).toHaveAttribute('aria-disabled', 'false');
  await page.locator('.pdf-container').focus(); await page.keyboard.press('v');
  await expect(async () => {
    await word('pelicans').dblclick();
    await expect(page.locator('.add-source')).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 30000 });
  await page.keyboard.press('Shift+B');
  await expect(page.locator('.pdf-anchor-slot')).toHaveCount(1);
  await anchorButton.click();
  const anchorRow = anchors.locator('.pdf-anchor-row');
  await expect(anchorRow).toHaveCount(1);
  const defaultName = await anchorRow.locator('.pdf-anchor-jump').getAttribute('aria-label');
  await anchorRow.getByRole('button', { name: `Edit anchor: ${defaultName}`, exact: true }).click();
  await anchorRow.getByRole('textbox').fill('Pelican passage'); await anchorRow.getByRole('textbox').press('Enter');
  await expect(anchorRow).toContainText('sections/intro.tex');
  await anchors.press('Escape');
  const movedSource = ORIGINAL.replace('A separate paragraph', 'Inserted page text.\\newpage\n\nA separate paragraph');
  fs.writeFileSync(intro, movedSource); await manuscripts.written('paper', root); await compiled();
  await anchorButton.click();
  await expect(anchorRow.locator('.pdf-anchor-page')).toHaveText('2', { timeout: 30000 });
  await shot('anchor-moved');
  await anchors.getByRole('button', { name: 'Pelican passage', exact: true }).click();
  await expect.poll(async () => {
    const passage = await word('pelicans').boundingBox(), reader = await page.locator('.pdf-container').boundingBox();
    return passage && reader && passage.y >= reader.y && passage.y + passage.height <= reader.y + reader.height;
  }).toBe(true);
  await page.reload(); await expect(word('pelicans')).toBeVisible({ timeout: 60000 });
  await anchorButton.click(); await expect(anchorRow.locator('.pdf-anchor-page')).toHaveText('2');
  await anchors.press('Escape');
  fs.writeFileSync(intro, movedSource.replace('A separate paragraph about pelicans.\nPelicans glide over the water.\n', ''));
  await manuscripts.written('paper', root); await compiled();
  await expect(page.locator('.pdf-anchor-row')).toContainText('Source unavailable', { timeout: 30000 });
  await anchorButton.click();
  await expect(anchors.getByRole('button', { name: 'Pelican passage', exact: true })).toBeDisabled();
  await shot('anchor-deleted'); await anchors.press('Escape');
  fs.writeFileSync(intro, ORIGINAL); await manuscripts.written('paper', root); await compiled();
  await expect(page.locator('.pdf-anchor-page')).toHaveText('1', { timeout: 30000 });
  await anchorButton.click();
  await anchors.getByRole('button', { name: 'Delete: Pelican passage', exact: true }).click(); await anchors.press('Escape');
  await expect(word('pelicans')).toBeVisible({ timeout: 30000 });

  // The tool opens the clicked passage's file in a tab beside New task, at
  // the passage, with the clicked line highlighted and flashing.
  // Finding the passage on the page is a second request; the editor opens
  // at the click without waiting for it, and the passage flashes once found.
  await rail.getByRole('button', { name: 'Edit source' }).click();
  await watchFlashes();
  const placeRoute = /\/manuscript\/source\/place\?/;
  let releasePlace;
  const placeHeld = new Promise(resolve => { releasePlace = resolve; });
  await page.route(placeRoute, async route => { await placeHeld; await route.continue(); });
  const placing = page.waitForRequest(placeRoute);
  await word('pelicans').click();
  await placing;
  await expect(panel.locator('.cm-editor')).toBeVisible();
  await expect.poll(text).toBe(ORIGINAL);
  await expect(field, 'the editor takes the keyboard while the passage is still being found').toBeFocused();
  await expect(panel.locator('.cm-source-focus')).toContainText('pelicans');
  await expect(panel.getByText('Finding the source…')).toHaveCount(0);
  assert.equal(await flashed(), '', 'nothing flashes before the passage is known');
  const placed = page.waitForResponse(placeRoute);
  releasePlace();
  await placed;
  await page.unroute(placeRoute);
  await expect(tabs.getByRole('tab', { name: 'intro.tex' }), 'the tab names the file and shows its path').toHaveAttribute('title', 'sections/intro.tex');
  await expect(panel.locator('header'), 'the tab is the only header').toHaveCount(0);
  await expect(panel.locator('.cm-source-focus')).toContainText('pelicans');
  await expect(panel.locator('.cm-source-word'), 'the clicked word stands out').toHaveText('pelicans');
  await expect(field).toBeFocused();
  await expect(tabs.getByRole('tab', { name: 'intro.tex' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.source-mark').first()).toBeVisible();
  await expect.poll(flashed, { message: 'the passage flashes in the editor' }).toContain('A separate paragraph about pelicans.');
  await expect(panel.locator('.cm-change-bar')).toHaveCount(0);
  await page.waitForTimeout(700);
  await shot('open');

  // Typing before the passage is found makes its answer stale: the edited
  // text is neither marked on the page nor flashed by the old line numbers.
  let releaseStale;
  const staleHeld = new Promise(resolve => { releaseStale = resolve; });
  await page.route(placeRoute, async route => { await staleHeld; await route.continue(); });
  const stalePlacing = page.waitForRequest(placeRoute);
  await expect(panel.locator('.cm-source-flash'), 'the last flash has ended').toHaveCount(0, { timeout: 5000 });
  await rail.getByRole('button', { name: 'Edit source' }).click();
  await word('pelicans').click();
  await stalePlacing;
  await watchFlashes();
  await expect(field).toBeFocused();
  await page.keyboard.press('End');
  await page.keyboard.insertText(' Typed.');
  const stalePlaced = page.waitForResponse(placeRoute);
  releaseStale();
  await stalePlaced;
  await page.unroute(placeRoute);
  await page.waitForTimeout(600);
  await expect(page.locator('.source-mark'), 'nothing is marked for text edited since the click').toHaveCount(0);
  { const lines = await flashed(); assert.equal(lines, '', `nothing flashes for text edited since the click: ${lines}`); }
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(text).toBe(ORIGINAL);

  // The editor's own font size comes from Settings and changes only the
  // editor; Ctrl/⌘ +/− stay with the window zoom even while it is focused.
  const editorFont = () => panel.locator('.cm-content').evaluate(content => [getComputedStyle(content).fontSize, getComputedStyle(content.closest('.cm-scroller')).lineHeight]);
  const tabFont = () => tabs.getByRole('tab', { name: 'intro.tex' }).evaluate(tab => getComputedStyle(tab).fontSize);
  const interfaceFont = await tabFont();
  assert.deepEqual(await editorFont(), ['12px', '20px']);
  await expect(field).toBeFocused();
  // Ctrl/⌘ +/− belong to the window zoom: neither the editor nor the PDF
  // beside it takes them, wherever the focus is.
  const pageWidth = () => page.locator('.pdf-view .page').first().evaluate(element => element.getBoundingClientRect().width);
  const pdfWidth = await pageWidth();
  for (const target of [field, page.locator('.pdf-container')]) {
    await target.focus();
    const taken = await page.evaluate(() => {
      const event = new KeyboardEvent('keydown', { key: '=', code: 'Equal', ctrlKey: true, metaKey: navigator.platform.startsWith('Mac'), bubbles: true, cancelable: true });
      document.activeElement.dispatchEvent(event);
      return event.defaultPrevented;
    });
    assert.equal(taken, false, 'Ctrl/⌘ = is left to the window zoom');
  }
  assert.deepEqual(await editorFont(), ['12px', '20px'], 'zoom keys do not resize the editor');
  assert.equal(await pageWidth(), pdfWidth, 'zoom keys do not resize the PDF');
  await field.focus();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const settings = page.locator('.settings-dialog');
  await settings.getByRole('button', { name: 'Appearance', exact: true }).click();
  await selectOption(settings.getByRole('combobox', { name: 'Editor font size', exact: true }), '18');
  await expect.poll(editorFont).toEqual(['18px', '30px']);
  await settings.getByRole('button', { name: 'Close', exact: true }).click();
  await shot('editor-font-18');
  assert.equal(await tabFont(), interfaceFont, 'the rest of the interface keeps its size');
  assert.equal(await page.evaluate(() => localStorage.getItem('papilot:editor-font-size')), '18');
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await settings.getByRole('button', { name: 'Appearance', exact: true }).click();
  await selectOption(settings.getByRole('combobox', { name: 'Editor font size', exact: true }), '12');
  await expect.poll(editorFont).toEqual(['12px', '20px']);
  await settings.getByRole('button', { name: 'Close', exact: true }).click();
  await field.focus();

  // What changed since the last commit, as bars beside the lines while editing.
  await page.keyboard.press('End');
  await page.keyboard.type(' Really.');
  await expect(page.locator('.source-mark'), 'typing ends the highlight on the PDF, as in the editor').toHaveCount(0);
  await expect(panel.locator('.cm-source-focus')).toHaveCount(0);
  await expect(panel.locator('.cm-change-modified')).toHaveCount(1);
  await expect(panel.locator('.cm-change-ruler .cm-ruler-modified'), 'the change shows along the scrollbar').toHaveCount(1);
  await expect(panel.getByText('1 change'), 'no count in the header').toHaveCount(0);
  await expect(unsaved, 'unsaved changes show as a dot on the tab').toHaveAttribute('title', /^Unsaved/);
  await expect(page.getByRole('button', { name: 'Save', exact: true }), 'unsaved changes show as a mark, not a Save button').toHaveCount(0);
  await expect(panel.getByRole('button', { name: 'Compare' }), 'comparing belongs to version management').toHaveCount(0);
  await shot('changed');

  // Saving writes the file without an agent; the PDF flashes the saved lines.
  const herons = ORIGINAL.replace('A separate paragraph about pelicans.\nPelicans glide over the water.', 'A separate paragraph about herons.\nHerons wade in the shallows.');
  await setText(herons);
  await watchFlashes();
  await page.keyboard.press('ControlOrMeta+s');
  await expect.poll(() => fs.readFileSync(intro, 'utf8')).toBe(herons);
  await expect(word('herons')).toBeVisible({ timeout: 60000 });
  await expect(page.locator('.problem-flash')).toBeVisible();
  await expect.poll(flashed, { message: 'the saved lines flash with the PDF' }).toContain('Herons wade in the shallows.');
  await expect(page.locator('.source-mark'), 'the saved lines only flash; nothing stays highlighted').toHaveCount(0);
  await expect(page.locator('.problem-flash'), 'the flash ends').toHaveCount(0, { timeout: 5000 });
  await expect(unsaved, 'a saved file has no dot').toHaveCount(0);
  await expect(panel.locator('.cm-change-modified')).toHaveCount(2);
  await shot('saved');

  // A version that does not compile keeps the last PDF and shows the error on its line.
  const before = (await settle()).key;
  await setText(herons.replace('Herons wade in the shallows.', 'Herons \\input{missing-manuscript-fixture}.'));
  await field.press('ControlOrMeta+s');
  await expect(panel.locator('.source-panel-problems')).toBeVisible({ timeout: 60000 });
  await expect(panel.locator('.source-panel-problem').first()).toContainText(/Line \d+/);
  await expect(page.locator('.manuscript-note.error.brief')).toBeVisible();
  assert.equal((await settle()).key, before, 'the last PDF stays');
  await panel.locator('.source-panel-problem').first().click();
  await expect(field).toBeFocused();
  await shot('failed');

  // Repairing it compiles again.
  await setText(herons);
  await page.keyboard.press('ControlOrMeta+s');
  await expect.poll(() => fs.readFileSync(intro, 'utf8')).toBe(herons);
  await expect(panel.locator('.source-panel-problems')).toHaveCount(0, { timeout: 60000 });
  await compiled();

  // Another editor changes the file meanwhile: the save is refused and the draft kept.
  await field.click(); await page.keyboard.press('ControlOrMeta+End'); await page.keyboard.type('Mine.');
  fs.writeFileSync(intro, '% Edited elsewhere\n' + fs.readFileSync(intro, 'utf8'));
  await page.keyboard.press('ControlOrMeta+s');
  await expect(panel.locator('.source-panel-error')).toContainText('changed while you were editing');
  assert.match(await text(), /Mine\./);
  assert.doesNotMatch(fs.readFileSync(intro, 'utf8'), /Mine\./);
  await panel.getByRole('button', { name: 'Load the current source' }).click();
  await expect(panel.locator('.source-panel-error')).toHaveCount(0);
  await expect.poll(text).toBe(fs.readFileSync(intro, 'utf8'));

  // A closed tab keeps its draft for the same version of the file.
  await settle();
  await expect(word('herons')).toBeVisible({ timeout: 60000 });
  await field.click(); await page.keyboard.press('ControlOrMeta+End'); await page.keyboard.type('Draft words.');
  await expect.poll(text).toMatch(/Draft words\.$/);
  await page.waitForTimeout(600);
  await close.click();
  await expect(tabs.getByRole('tab', { name: 'intro.tex' })).toHaveCount(0);
  await word('herons').click();
  await expect.poll(text).toMatch(/Draft words\.$/);
  await expect(unsaved, 'the restored draft is unsaved').toBeVisible();
  await field.press('Escape');
  await expect(panel, 'Escape keeps a tab with unsaved changes').toBeVisible();
  await field.press('ControlOrMeta+z');
  await expect.poll(text, 'one undo returns to the file on disk').toBe(fs.readFileSync(intro, 'utf8'));
  await expect(unsaved).toHaveCount(0);
  await field.press('Escape');
  await expect(panel).toHaveCount(0);

  // New task and the editor are tabs; switching keeps the file.
  await word('herons').click();
  await expect(panel).toBeVisible();
  await expect(tabs.getByRole('tab', { name: 'intro.tex' }), 'the clicked passage opens its file').toBeAttached();
  await tabs.getByRole('tab', { name: 'New task' }).click();
  await expect(panel).toBeHidden();
  // A selected task with notes must stay readable beside an open file tab.
  await page.getByRole('separator', { name: 'Resize side panels', exact: true }).press('End');
  await rail.getByRole('button', { name: 'Sticky note', exact: true }).click();
  await page.locator('.point-capture').first().click({ position: { x: 100, y: 100 } });
  const note = page.getByRole('dialog', { name: 'PDF note 1', exact: true });
  await note.getByRole('textbox').fill('Explain the change.');
  await note.getByRole('textbox').press('Enter');
  await page.keyboard.press('Escape');
  const removeAll = page.getByRole('button', { name: 'Remove all from task', exact: true });
  await expect(removeAll).toBeVisible();
  const taskTab = tabs.getByRole('tab', { name: 'New task', exact: false });
  await taskTab.click();
  await expect.poll(() => taskTab.evaluate(element => {
    const parent = element.getBoundingClientRect();
    // Pinned, the tab shows its icon and note count; its name is its tooltip.
    const children = [...element.children].filter(child => !child.classList.contains('tab-label')).map(child => child.getBoundingClientRect());
    return children.every((box, index) => box.width > 0 && box.left >= parent.left && box.right <= parent.right && (index === 0 || box.left >= children[index - 1].right));
  }), { message: 'the task icon and note count do not collapse or overlap next to a source tab' }).toBe(true);
  await shot('narrow-task-notes');
  await removeAll.click();
  await rail.getByRole('button', { name: 'Undo', exact: true }).click();
  await page.getByRole('separator', { name: 'Resize side panels', exact: true }).press('Enter');
  await tabs.getByRole('tab', { name: 'intro.tex' }).click();
  await expect(field).toBeVisible();

  // With the Select tool, a selection offers its source beside "Add note".
  await field.press('Escape');
  await expect(panel).toHaveCount(0);
  await page.locator('.pdf-container').focus(); await page.keyboard.press('v');
  // A newer PDF of the last build may still replace the pages, and the selection with them.
  await expect(async () => {
    await word('closing').dblclick();
    await page.locator('.add-source').click({ timeout: 3000 });
  }).toPass({ timeout: 30000 });
  await expect(panel.locator('.cm-source-focus')).toContainText('closing');
  await expect(panel.locator('.cm-source-word'), 'the selected word stands out').toHaveText('closing');

  // In Changes, picking a change opens its lines in the editor, and moving
  // to a changed line in the editor shows its change.
  await setText(fs.readFileSync(intro, 'utf8').replace('A closing paragraph.', 'A closing paragraph, rewritten.'));
  await page.keyboard.press('ControlOrMeta+s');
  await expect.poll(() => fs.readFileSync(intro, 'utf8')).toMatch(/rewritten/);
  await compiled();
  await page.locator('.pdf-modes').getByRole('button', { name: 'PDF comparison', exact: true }).click();
  const viewer = page.frameLocator('.review-frame');
  const rewritten = viewer.locator('article.change', { hasText: 'rewritten' }), heronsChange = viewer.locator('article.change', { hasText: 'herons' }).first();
  await expect(rewritten).toBeVisible({ timeout: 90000 });
  const count = await viewer.locator('article.change').count(), picked = await rewritten.getAttribute('data-stop');
  // The viewer starts on a change, which the open editor follows; then the author picks another.
  await expect(viewer.locator('article.change.current')).toBeVisible();
  await rewritten.click();
  await expect(viewer.locator('article.change.current')).toHaveAttribute('data-stop', picked);
  await expect(panel.locator('.cm-source-focus')).toHaveText(['A closing paragraph, rewritten.']);
  await expect.poll(flashed).toContain('A closing paragraph, rewritten.');
  await page.waitForTimeout(500);
  await shot('changes');
  assert.ok(count >= 2, `separate changes stay apart: ${count}`);
  await expect(panel.locator('.cm-source-focus')).toHaveCount(1);
  await panel.locator('.cm-line', { hasText: 'Herons wade' }).click();
  await expect(viewer.locator('article.change.current')).toHaveAttribute('data-stop', await heronsChange.getAttribute('data-stop'), { timeout: 10000 });

  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForTimeout(600);
  await shot('dark');

  // A commit moves the text the bars compare with, without changing the
  // file: the bars and their scrollbar marks clear in place.
  await expect(panel.locator('.cm-change-bar').first()).toBeVisible();
  // The server may hold Git's index for a moment; commit once it lets go.
  await expect.poll(() => { try { git('commit', '-qm', 'Herons and a closing paragraph', '--', 'sections/intro.tex'); return true; } catch (error) { if (!String(error.stderr).includes('index.lock')) throw error; return false; } }).toBe(true);
  await expect(panel.locator('.cm-change-bar'), 'nothing differs from the new commit').toHaveCount(0, { timeout: 20000 });
  await expect(panel.locator('.cm-change-ruler > *'), 'nor along the scrollbar').toHaveCount(0);

  // Immediate reload within the 400ms typing debounce flushes the draft on pagehide.
  await page.emulateMedia({ colorScheme: 'light' });
  await page.getByRole('button', { name: 'PDF', exact: true }).click();
  await expect(word('herons')).toBeVisible({ timeout: 60000 });
  await field.click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.insertText(' ImmediateDraft.');
  await page.reload();
  await expect(word('herons')).toBeVisible({ timeout: 60000 });
  await fileMenu.click();
  // Wait for the saved folder state. A pending first listing has no rows yet.
  await expect(sections).toHaveAttribute('aria-expanded', 'true');
  await files.getByRole('button', { name: 'intro.tex', exact: true }).click();
  await expect.poll(text).toMatch(/ImmediateDraft\.$/);
  await field.press('ControlOrMeta+z');
  await expect.poll(text).toBe(fs.readFileSync(intro, 'utf8'));
  await close.click();

  // A >1MB source file keeps its unsaved draft across page switches (e.g. Library)
  // in memory without overflowing localStorage.
  const largeFile = path.join(root, 'large.tex');
  fs.writeFileSync(largeFile, '% large header\n' + ('% ' + 'x'.repeat(100) + '\n').repeat(10_500));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await fileMenu.click();
  await files.getByRole('button', { name: 'large.tex', exact: true }).click();
  await expect(panel.locator('.cm-line').first()).toContainText('% large header');
  await field.click();
  await page.keyboard.press('ControlOrMeta+Home');
  await page.keyboard.insertText('LARGE_SESSION_DRAFT ');
  await expect(panel.locator('.cm-line').first()).toContainText('LARGE_SESSION_DRAFT % large header');
  await page.locator('.sidebar .library-link').click();
  await expect(page.locator('.library-page')).toBeVisible();
  await page.locator('.sidebar .manuscript-link').click();
  await expect(panel.locator('.cm-line').first()).toContainText('LARGE_SESSION_DRAFT % large header');
  await close.click();
  fs.rmSync(largeFile, { force: true });

  // Saving a manuscript source file while viewing a task still polls compilation
  // to completion and surfaces build errors without waiting for SSE.
  const sampleTask = engine.tasks.create('source-check-task', 'Source check task');
  store.saveTask({ id: 'source-check-task', projectId: 'paper', name: sampleTask.name, title: 'Source check task', instructions: '', worktree: sampleTask.worktree, threadId: null, turnId: null, model: null, status: 'idle', createdAt: 1, updatedAt: 1, feedbackCursor: 0, error: null, review: null });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await fileMenu.click();
  await expect(sections).toHaveAttribute('aria-expanded', 'true');
  await files.getByRole('button', { name: 'intro.tex', exact: true }).click();
  await expect(panel.locator('.cm-content')).toContainText('Herons wade');
  await page.locator('#task-sidebar .task-link', { hasText: 'Source check task' }).click();
  await tabs.getByRole('tab', { name: 'intro.tex' }).click();
  const cleanIntro = fs.readFileSync(intro, 'utf8');
  await setText(cleanIntro.replace('Herons wade in the shallows.', 'Herons \\input{missing-from-task-view}.'));
  await field.press('ControlOrMeta+s');
  await expect(panel.locator('.source-panel-problems')).toBeVisible({ timeout: 60000 });
  await shot('task-page-compile-error');
  await watchFlashes();
  await setText(cleanIntro);
  await field.press('ControlOrMeta+s');
  await expect(panel.locator('.source-panel-problems')).toHaveCount(0, { timeout: 60000 });
  await expect.poll(flashed, { timeout: 60000, message: 'recovered save flashes lines from the task view' }).toContain('Herons wade in the shallows.');
  await compiled();

  // A background PDF reload during the 220ms double-click wait after an Edit
  // source click must still locate the clicked word on the clicked build
  // (never measuring the detached .page as [0.994, 0.996, 1, 1] -> main.tex).
  await page.locator('.sidebar .manuscript-link').click();
  await expect(word('herons')).toBeVisible({ timeout: 60000 });
  const closeSource = tabs.getByRole('tab', { name: 'intro.tex' }).locator('..').locator('.panel-tab-close');
  await closeSource.click();
  await expect(tabs.getByRole('tab', { name: 'intro.tex' })).toHaveCount(0);
  await rail.getByRole('button', { name: 'Edit source', exact: true }).click();
  const buildBeforeClick = await compiled();
  const manuscriptPollRoute = url => url.pathname === '/api/projects/paper/manuscript';
  let releaseReloadPoll;
  const reloadPollGate = new Promise(resolve => { releaseReloadPoll = resolve; });
  let blockReloadPoll = true;
  const pendingReloadPolls = new Set();
  await page.route(manuscriptPollRoute, async route => {
    const work = (async () => {
      if (blockReloadPoll && route.request().method() === 'GET') await reloadPollGate;
      await route.continue();
    })();
    pendingReloadPolls.add(work);
    try { await work; } finally { pendingReloadPolls.delete(work); }
  });
  try {
    fs.writeFileSync(intro, '% Reloaded during pointTimer\n' + cleanIntro);
    await manuscripts.written('paper', root);
    const buildAfterClick = await compiled();
    assert.notEqual(buildAfterClick.key, buildBeforeClick.key);

    await page.evaluate(() => {
      window.__clickedPage = document.querySelector('.pdf-view .page');
      window.__heldPoint = null;
      window.__realSetTimeout = window.setTimeout.bind(window);
      window.setTimeout = (fn, delay, ...args) => {
        if (delay === 220 && typeof fn === 'function' && !window.__heldPoint) {
          window.__heldPoint = () => fn(...args);
          return 999_999;
        }
        return window.__realSetTimeout(fn, delay, ...args);
      };
    });
    await word('herons').click();
    await expect.poll(() => page.evaluate(() => Boolean(window.__heldPoint))).toBe(true);
    await page.evaluate(() => {
      window.setTimeout = window.__realSetTimeout;
    });

    blockReloadPoll = false;
    releaseReloadPoll();
    await Promise.all([...pendingReloadPolls]);
    await page.unroute(manuscriptPollRoute);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect.poll(() => page.evaluate(() => window.__clickedPage?.isConnected)).toBe(false);
    await expect(word('herons')).toBeVisible({ timeout: 60000 });

    const locateRequest = page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname === '/api/projects/paper/manuscript/source/locate');
    await page.evaluate(() => window.__heldPoint());
    const located = (await locateRequest).postDataJSON();
    assert.equal(located.key, buildBeforeClick.key, 'point click locates against the build that was clicked');
    assert.ok(located.rect[0] < 0.9 && located.rect[1] < 0.9, `point click must not fall back to bottom-right of detached page: ${JSON.stringify(located.rect)}`);
    await expect(tabs.getByRole('tab', { name: 'intro.tex' })).toHaveAttribute('title', 'sections/intro.tex');
    await expect(panel.locator('.cm-source-focus')).toContainText('herons');
    await expect(panel.locator('.cm-source-word')).toHaveText('herons');

    // Double-clicking a word with Edit source still cancels the 220ms point timer
    // and sends a single selection locate request (with rects).
    await closeSource.click();
    await expect(tabs.getByRole('tab', { name: 'intro.tex' })).toHaveCount(0);
    const locateRequests = [];
    const recordLocate = request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/projects/paper/manuscript/source/locate') locateRequests.push(request.postDataJSON());
    };
    page.on('request', recordLocate);
    try {
      await word('herons').dblclick();
      await expect(panel.locator('.cm-source-focus')).toContainText('herons');
      await page.waitForTimeout(350);
    } finally {
      page.off('request', recordLocate);
    }
    assert.equal(locateRequests.length, 1, `double-click must cancel pointTimer and locate once, saw ${locateRequests.length}`);
    assert.ok(locateRequests[0].rects.length > 0, 'double-click locates the selected word rects');
  } finally {
    blockReloadPoll = false;
    releaseReloadPoll?.();
    await Promise.all([...pendingReloadPolls]).catch(() => {});
    await page.unroute(manuscriptPollRoute).catch(() => {});
    await page.evaluate(() => {
      if (window.__realSetTimeout) window.setTimeout = window.__realSetTimeout;
    }).catch(() => {});
  }

  assert.deepEqual(errors, []);
  console.log('PASS: the source tool opens the clicked passage in an editor that marks its changes since the last commit, saves without an agent, flashes the saved lines in the new PDF and the editor, reports encoding and compile errors, refuses stale saves, keeps drafts, and follows the Changes view both ways');
} catch (error) {
  if (errors.length) console.error('Page errors:', errors);
  await shot('failure').catch(() => {});
  throw error;
} finally {
  await browser?.close();
  await server?.close();
  await reviewServer?.close();
  await engine?.close();
  updates?.close();
  workspace?.close();
  store?.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
