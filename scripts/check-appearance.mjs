import { readyRequirements } from './required-tools-fixture.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium } from '../engine/node_modules/playwright/index.mjs';
import { selectOption } from './select.mjs';
import { expect } from './playwright.mjs';

fs.mkdirSync('test-results', { recursive: true });
const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const origin = `http://127.0.0.1:${server.server.address().port}`;
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const context = await browser.newContext({ locale: 'en-US', colorScheme: 'light', viewport: { width: 1440, height: 960 } });
context.setDefaultTimeout(15000);
const page = await context.newPage();
const errors = [];
page.on('pageerror', error => errors.push(error.message));
const task = { id: 'appearance-task', projectId: 'appearance-paper', name: 'p-appearance', title: 'Refine the introduction', instructions: '', worktree: '/tmp/appearance', threadId: null, turnId: null, model: null, status: 'reviewing', createdAt: 1, updatedAt: 1, feedbackCursor: 0, error: null, review: { state: 'reviewing', round: 1, counts: { pending: 1, commented: 0 } } };
const runtime = { connected: true, authenticated: true, account: null, error: null, models: [{ id: 'model', name: 'Model', isDefault: true, efforts: ['high'], defaultEffort: 'high' }] };
const snapshot = { version: 'test', csrf: 'fixture', projects: [{ id: task.projectId, name: 'Example paper', path: '/tmp/appearance', createdAt: 1 }], tasks: [task], requests: [], runtime };
const api = route => {
  const url = new URL(route.request().url());
  const json = data => route.fulfill({ json: data });
  if (url.pathname === '/api/runtime/requirements') return route.fulfill({ json: readyRequirements });
  if (url.pathname.endsWith('/manuscript')) return route.fulfill({ json: { annotations: [], build: { status: 'idle' }, git: { files: [] } } });
  if (url.pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
  if (url.pathname === '/api/state') return json(snapshot);
  if (url.pathname === '/api/note-alternatives') return route.fulfill({ json: { noteAlternatives: true, noteAlternativeRange: 'few' } });
  if (url.pathname === '/api/indirect-changes') return json({ indirectChanges: false });
  if (url.pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
  if (url.pathname === '/api/updates') return json({ currentVersion: 'test', latestVersion: 'test', phase: 'idle', checkedAt: 1, error: null, canUpdate: true });
  if (url.pathname.endsWith('/items')) return json({ items: [] });
  if (url.pathname.endsWith('/files')) return json({ document: null, files: [] });
  if (url.pathname.endsWith('/skills')) return json({ skills: [] });
  if (url.pathname.endsWith('/note-results')) return json({ notes: [] });
  if (url.pathname.endsWith('/git')) return json({ remote: false, branch: 'main', upstream: null, ahead: 0, behind: 0, head: null, files: [] });
  if (url.pathname === '/api/workspace-default') return json({ configured: null, path: '/tmp/workspaces' });
  if (url.pathname === '/api/quick-model') return json({ choice: null });
  if (url.pathname === '/api/themes/openvsx/search') {
    return json({
      results: [
        {
          namespace: 'Catppuccin',
          name: 'catppuccin-vsc',
          displayName: 'Catppuccin',
          publisher: 'Catppuccin',
          version: '3.15.0',
          license: 'MIT',
          description: 'Soothing pastel theme for VS Code.',
          downloadCount: 2450000,
          homepage: 'https://github.com/catppuccin/vscode',
          themeCount: 2,
        },
        {
          namespace: 'enkia',
          name: 'tokyo-night',
          displayName: 'Tokyo Night',
          publisher: 'enkia',
          version: '1.0.9',
          license: 'MIT',
          description: 'A clean dark theme that celebrates the lights of downtown Tokyo at night.',
          downloadCount: 1850000,
          homepage: 'https://github.com/enkia/tokyo-night-vscode-theme',
          themeCount: 2,
        },
      ],
    });
  }
  if (url.pathname === '/api/themes/openvsx/import') {
    return json({
      collection: { id: 'open-vsx:catppuccin.catppuccin-vsc', label: 'Catppuccin', publisher: 'Catppuccin', version: '3.15.0' },
      themes: [
        {
          id: 'ovx-theme-catppuccin1',
          name: 'Catppuccin',
          light: {
            bg: '#eff1f5',
            sidebar: '#e6e9ef',
            canvas: '#dce0e8',
            raised: '#ffffff',
            text: '#4c4f69',
            accent: '#8839ef',
            primary: '#8839ef',
            line: '#ccd0da',
            preview: { canvas: '#eff1f5', accent: '#8839ef', action: '#8839ef' },
          },
          dark: {
            bg: '#1e1e2e',
            sidebar: '#181825',
            canvas: '#11111b',
            raised: '#313244',
            text: '#cdd6f4',
            accent: '#cba6f7',
            primary: '#cba6f7',
            line: '#45475a',
            preview: { canvas: '#1e1e2e', accent: '#cba6f7', action: '#cba6f7' },
          },
          collection: { id: 'open-vsx:catppuccin.catppuccin-vsc', label: 'Catppuccin', publisher: 'Catppuccin', version: '3.15.0' },
          source: 'open-vsx',
        },
      ],
    });
  }
  if (url.pathname.endsWith('/manuscript/evidence')) return json({ key: url.searchParams.get('key'), marks: [], running: false });
  throw new Error(`Unexpected appearance request: ${url.pathname}`);
};
await context.route('**/api/**', api);
await context.route('**/review/**', route => route.fulfill({ contentType: 'text/html', body: '<html><head></head><body><div class="bar">Review</div><main id="paper">Paper</main></body></html>' }));
const dialog = page.locator('.settings-dialog');
const modes = dialog.getByRole('radiogroup', { name: 'Mode', exact: true });
const themes = dialog.getByRole('radiogroup', { name: 'Theme', exact: true });
const open = async () => {
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await dialog.getByRole('button', { name: 'Appearance', exact: true }).click();
};
const variable = (target, name) => target.locator('html').evaluate((el, name) => getComputedStyle(el).getPropertyValue(name).trim(), name);
const rootHas = async (name, value) => page.waitForFunction(([name, value]) => document.documentElement.style.getPropertyValue(name) === value, [name, value]);
const choose = async (name, value) => selectOption(dialog.getByRole('combobox', { name, exact: true }), value);
const chooseTheme = async label => themes.getByRole('radio', { name: label, exact: true }).check();
try {
  await page.goto(origin);
  await page.getByRole('button', { name: /^Refine the introduction/ }).click();
  await page.frameLocator('.review-frame').locator('#paper').waitFor();
  await open();
  // Theme swatches must be crisp flat SVG planes with zero radial gradients or blur filters.
  const swatchCheck = await dialog.locator('.appearance-theme-orb').evaluateAll(orbs => ({
    count: orbs.length,
    svgCount: orbs.filter(el => el.querySelector('svg.theme-flat-swatch')).length,
    hasBlurOrGradient: orbs.some(el => {
      const style = getComputedStyle(el);
      return style.filter !== 'none' || style.backgroundImage.includes('gradient') || Boolean(el.querySelector('.appearance-theme-orb-glow'));
    }),
  }));
  assert.ok(swatchCheck.count >= 16, 'All 8 built-in presets render light + dark flat swatches');
  assert.equal(swatchCheck.svgCount, swatchCheck.count, 'Every theme orb renders a crisp flat SVG swatch');
  assert.equal(swatchCheck.hasBlurOrGradient, false, 'Theme swatches must not use blur filters or radial gradients');

  // Independent Light/Dark mode picks across different theme cards.
  await dialog.getByRole('button', { name: 'Use Paper for light mode', exact: true }).click();
  await dialog.getByRole('button', { name: 'Use Rose for dark mode', exact: true }).click();
  await modes.getByRole('radio', { name: 'Light', exact: true }).check();
  await rootHas('--bg', '#faf9f6');
  await modes.getByRole('radio', { name: 'Dark', exact: true }).check();
  await rootHas('--bg', '#1f1a24');
  await modes.getByRole('radio', { name: 'System', exact: true }).check();
  await chooseTheme('Papilot');

  // Create Theme dialog: live preview, Cancel restoration, creation, and removal.
  await dialog.getByRole('button', { name: 'Create theme', exact: true }).click();
  const createDialog = page.locator('.theme-create-modal');
  await expect(createDialog).toBeVisible();
  await createDialog.getByLabel('Theme name', { exact: true }).fill('Studio Ink');
  const createBg = createDialog.getByRole('textbox', { name: 'Background', exact: true });
  await createBg.fill('#f2f4f8');
  await createBg.press('Enter');
  await rootHas('--bg', '#f2f4f8');
  await page.screenshot({ animations: 'disabled', path: 'test-results/appearance-create-theme-light.png' });
  await createDialog.getByRole('radio', { name: 'Dark', exact: true }).check();
  await page.screenshot({ animations: 'disabled', path: 'test-results/appearance-create-theme-dark.png' });
  await createDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(createDialog).toHaveCount(0);
  await rootHas('--bg', '#fcfcfc');

  await dialog.getByRole('button', { name: 'Create theme', exact: true }).click();
  await createDialog.getByLabel('Theme name', { exact: true }).fill('Studio Ink');
  await createDialog.getByRole('textbox', { name: 'Background', exact: true }).fill('#f2f4f8');
  await createDialog.getByRole('textbox', { name: 'Background', exact: true }).press('Enter');
  await createDialog.getByRole('button', { name: 'Create theme', exact: true }).click();
  await expect(createDialog).toHaveCount(0);
  await rootHas('--bg', '#f2f4f8');
  await expect(themes.getByRole('radio', { name: 'Studio Ink', exact: true })).toBeVisible();

  // Add Theme dialog: Open VSX search + install + Update state + JSONC import & conflict handling.
  await dialog.getByRole('button', { name: 'Add theme', exact: true }).click();
  const addDialog = page.locator('.theme-add-modal');
  await expect(addDialog).toBeVisible();
  await addDialog.getByRole('button', { name: 'Catppuccin', exact: true }).click();
  await expect(addDialog.getByRole('heading', { name: 'Catppuccin', exact: true })).toBeVisible();
  await page.screenshot({ animations: 'disabled', path: 'test-results/appearance-add-theme-light.png' });
  await addDialog.locator('.theme-vsx-card').first().getByRole('button', { name: 'Install', exact: true }).click();
  await expect(addDialog).toHaveCount(0);
  await rootHas('--bg', '#eff1f5');
  await expect(themes.getByRole('radio', { name: 'Catppuccin', exact: true })).toBeVisible();
  await page.screenshot({ animations: 'disabled', path: 'test-results/appearance-gallery-custom-light.png' });
  await modes.getByRole('radio', { name: 'Dark', exact: true }).check();
  await rootHas('--bg', '#1e1e2e');
  await page.screenshot({ animations: 'disabled', path: 'test-results/appearance-gallery-custom-dark.png' });
  await dialog.getByRole('button', { name: 'Add theme', exact: true }).click();
  await addDialog.getByRole('button', { name: 'Catppuccin', exact: true }).click();
  await expect(addDialog.locator('.theme-vsx-card').first().getByRole('button', { name: 'Update', exact: true })).toBeVisible();
  await page.screenshot({ animations: 'disabled', path: 'test-results/appearance-add-theme-dark.png' });
  // Paste VS Code JSONC directly into the JSON editor, then test duplicate conflict resolution.
  const vscodeJsonc = `{
    // Sample VS Code theme
    "name": "Nordic Frost",
    "type": "dark",
    "colors": {
      "editor.background": "#2e3440",
      "editor.foreground": "#eceff4",
      "focusBorder": "#88c0d0",
    },
  }`;
  await addDialog.getByLabel('Theme JSON', { exact: true }).fill(vscodeJsonc);
  await addDialog.getByRole('button', { name: 'Add theme', exact: true }).click();
  await expect(addDialog).toHaveCount(0);
  await rootHas('--bg', '#2e3440');
  await expect(themes.getByRole('radio', { name: 'Nordic Frost', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Add theme', exact: true }).click();
  await addDialog.getByLabel('Theme JSON', { exact: true }).fill(vscodeJsonc);
  await addDialog.getByRole('button', { name: 'Add theme', exact: true }).click();
  await expect(addDialog.getByText('Already installed', { exact: true })).toBeVisible();
  await addDialog.getByRole('button', { name: 'Keep both', exact: true }).click();
  await expect(addDialog).toHaveCount(0);
  await expect(themes.getByRole('radio', { name: 'Nordic Frost copy', exact: true })).toBeVisible();

  // Clean up custom themes so the rest of the built-in suite starts cleanly on Papilot.
  for (const name of ['Studio Ink', 'Catppuccin', 'Nordic Frost', 'Nordic Frost copy']) {
    await dialog.getByRole('button', { name: `Remove ${name}`, exact: true }).click();
  }
  await modes.getByRole('radio', { name: 'System', exact: true }).check();
  await chooseTheme('Papilot');
  await rootHas('--bg', '#fcfcfc');

  await page.screenshot({ animations: 'disabled', path: 'test-results/appearance-light-desktop.png' });
  for (const [preset, label] of [['papilot', 'Papilot'], ['paper', 'Paper'], ['slate', 'Slate'], ['grove', 'Grove'], ['ocean', 'Ocean'], ['ember', 'Ember'], ['iris', 'Iris'], ['rose', 'Rose']]) {
    await chooseTheme(label);
    for (const mode of ['Light', 'Dark']) {
      await modes.getByRole('radio', { name: mode, exact: true }).check();
      await page.screenshot({ animations: 'disabled', path: `test-results/appearance-preset-${preset}-${mode.toLowerCase()}.png` });
    }
  }
  await modes.getByRole('radio', { name: 'Light', exact: true }).check();
  await chooseTheme('Paper');
  await rootHas('--bg', '#faf9f6');
  await choose('Accent', 'graphite');
  await rootHas('--primary', '#55565a');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: 'Task list actions', exact: true }).press('ArrowDown');
  await expect(page.getByRole('menuitem', { name: 'Archive all tasks…', exact: true })).toHaveCSS('background-color', 'rgba(24, 24, 27, 0.06)');
  await page.keyboard.press('Escape');
  await open();
  const background = dialog.getByRole('textbox', { name: 'Background', exact: true });
  await background.fill('#fef9ed');
  await background.press('Enter');
  await rootHas('--bg', '#fef9ed');
  await page.frameLocator('.review-frame').locator('html').evaluate(el => new Promise(resolve => {
    if (el.style.getPropertyValue('--bg') === '#fef9ed') return resolve();
    const observer = new MutationObserver(() => { if (el.style.getPropertyValue('--bg') === '#fef9ed') { observer.disconnect(); resolve(); } });
    observer.observe(el, { attributes: true });
  }));
  await background.fill('badhex');
  await background.press('Enter');
  assert.equal(await background.getAttribute('aria-invalid'), 'true');
  assert.equal(await variable(page, '--bg'), '#fef9ed');
  await background.press('Escape');
  assert.equal(await background.inputValue(), '#FEF9ED');
  await modes.getByRole('radio', { name: 'Dark', exact: true }).check();
  await rootHas('--bg', '#161513');
  await background.fill('#252229');
  await background.press('Enter');
  await rootHas('--bg', '#252229');
  await dialog.getByRole('radiogroup', { name: 'PDF appearance', exact: true }).getByRole('radio', { name: 'Original', exact: true }).check();
  await rootHas('--pdf-filter', 'none');
  assert.equal(await variable(page.frameLocator('.review-frame'), '--pdf-filter'), 'none');
  const reviewOptions = dialog.getByRole('radiogroup', { name: 'Review appearance', exact: true });
  await expect(dialog.locator('.appearance-paper-card').getByRole('switch')).toHaveCount(0);
  await expect(reviewOptions).toBeVisible();
  await expect(reviewOptions.getByRole('radio', { name: 'PDF', exact: true })).toBeChecked();
  await expect(page.frameLocator('.review-frame').locator('html')).toHaveAttribute('data-review-theme', 'light');
  await reviewOptions.getByRole('radio', { name: 'Auto', exact: true }).check();
  await expect(page.frameLocator('.review-frame').locator('html')).toHaveAttribute('data-review-theme', 'dark');
  await page.screenshot({ animations: 'disabled', path: 'test-results/appearance-custom-dark-desktop.png' });
  await page.reload();
  await page.frameLocator('.review-frame').locator('#paper').waitFor();
  await rootHas('--bg', '#252229');
  assert.equal(await variable(page, '--primary'), '#55565a');
  assert.equal(await variable(page, '--review-theme'), 'dark');
  await open();
  await expect(reviewOptions.getByRole('radio', { name: 'Auto', exact: true })).toBeChecked();
  await modes.getByRole('radio', { name: 'Light', exact: true }).check();
  await rootHas('--bg', '#fef9ed');
  await dialog.getByLabel('Choose Foreground color', { exact: true }).fill('#40364a');
  await rootHas('--text', '#40364a');
  assert.equal(await dialog.getByRole('textbox', { name: 'Foreground', exact: true }).inputValue(), '#40364A');
  await page.screenshot({ animations: 'disabled', path: 'test-results/appearance-custom-light-desktop.png' });

  // Both preferences and their resolved colors stay in sync across windows.
  const other = await context.newPage();
  await other.goto(origin);
  await other.waitForFunction(() => document.documentElement.style.getPropertyValue('--bg') === '#fef9ed');
  // Keep the window receiving pointer input active; the second tab only
  // observes storage changes and may otherwise throttle the first renderer.
  await page.bringToFront();
  await reviewOptions.getByRole('radio', { name: 'PDF', exact: true }).check();
  await other.waitForFunction(() => JSON.parse(localStorage.getItem('papilot:appearance')).review === 'pdf');
  await reviewOptions.getByRole('radio', { name: 'Original', exact: true }).check();
  await other.waitForFunction(() => JSON.parse(localStorage.getItem('papilot:appearance')).review === 'light');
  await chooseTheme('Slate');
  await other.waitForFunction(() => document.documentElement.style.getPropertyValue('--bg') === '#f6f7f9');
  await modes.getByRole('radio', { name: 'System', exact: true }).check();
  await page.emulateMedia({ colorScheme: 'dark' });
  await rootHas('--bg', '#111419');
  await page.emulateMedia({ colorScheme: 'light' });
  await rootHas('--bg', '#f6f7f9');
  const editorFont = dialog.getByRole('combobox', { name: 'Editor font size', exact: true });
  await expect(editorFont).toHaveAttribute('data-value', '12');
  await choose('Editor font size', '16');
  await other.waitForFunction(() => localStorage.getItem('papilot:editor-font-size') === '16');
  await page.screenshot({ animations: 'disabled', path: 'test-results/appearance-slate-desktop.png' });
  for (const width of [768, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    assert.equal(await dialog.locator('.settings-content').evaluate(el => el.scrollWidth > el.clientWidth), false, `No horizontal overflow at ${width}px`);
    await page.screenshot({ animations: 'disabled', path: `test-results/appearance-mobile-${width}.png` });
  }
  await dialog.getByRole('button', { name: 'Reset appearance', exact: true }).click();
  await rootHas('--bg', '#fcfcfc');
  await expect(editorFont).toHaveAttribute('data-value', '12');
  await rootHas('--primary', '#1b4ed8');
  await rootHas('--primary-fg', '#ffffff');
  await rootHas('--accent', '#1b4ed8');
  await rootHas('--switch-on', '#1b4ed8');
  await expect(reviewOptions.getByRole('radio', { name: 'PDF', exact: true })).toBeChecked();
  await other.waitForFunction(() => document.documentElement.style.getPropertyValue('--bg') === '#fcfcfc');
  // Theme cards follow native radio-group keyboard navigation, and the accent
  // select follows the select-only combobox pattern: Escape cancels without
  // closing Settings, Tab accepts, and a space typed into a search stays part
  // of it instead of closing the list.
  await page.setViewportSize({ width: 1100, height: 844 });
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  const papilotTheme = themes.getByRole('radio', { name: 'Papilot', exact: true });
  await papilotTheme.focus();
  await page.keyboard.press('ArrowRight');
  await expect(themes.getByRole('radio', { name: 'Paper', exact: true })).toBeChecked();
  await page.keyboard.press('ArrowLeft');
  await expect(papilotTheme).toBeChecked();
  const accentSelect = dialog.getByRole('combobox', { name: 'Accent', exact: true });
  await accentSelect.focus();
  await page.keyboard.press('Enter'); await page.keyboard.press('ArrowDown'); await page.keyboard.press('Escape');
  await expect(accentSelect).toHaveAttribute('aria-expanded', 'false');
  await expect(accentSelect).toHaveAttribute('data-value', 'default');
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Enter'); await page.keyboard.press('g'); await page.keyboard.press('Tab');
  await expect(accentSelect).toHaveAttribute('data-value', 'graphite');
  await accentSelect.focus(); await page.keyboard.press('Enter'); await page.keyboard.press('s'); await page.keyboard.press('l'); await page.keyboard.press('a'); await page.keyboard.press('t'); await page.keyboard.press('e'); await page.keyboard.press(' ');
  await expect(accentSelect).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Enter');
  await expect(accentSelect).toHaveAttribute('data-value', 'blue');
  await choose('Accent', 'default');
  await other.evaluate(() => localStorage.setItem('papilot:appearance', '{broken'));
  await rootHas('--bg', '#fcfcfc');
  await other.close();

  // Browsers keep their own page zoom; Settings points to it instead of a size picker.
  await expect(dialog.getByRole('combobox', { name: 'Interface size', exact: true })).toHaveCount(0);
  await expect(dialog.getByText('Use your browser’s zoom to scale text and controls.')).toBeVisible();

  // The desktop app zooms its window to the saved interface size, and its
  // View menu steps the same setting.
  const desktop = await browser.newContext({ locale: 'en-US', colorScheme: 'light', viewport: { width: 1440, height: 960 } });
  desktop.setDefaultTimeout(15000);
  await desktop.addInitScript(() => {
    window.zoomCalls = [];
    const listeners = new Set();
    window.zoomMenu = direction => { for (const listener of listeners) listener(direction); };
    window.papilotDesktop = { platform: 'linux', minimize() {}, maximize() {}, close() {},
      setZoom: factor => window.zoomCalls.push(factor),
      onZoom: listener => { listeners.add(listener); return () => listeners.delete(listener); } };
  });
  await desktop.route('**/api/**', api);
  const app = await desktop.newPage();
  app.on('pageerror', error => errors.push(error.message));
  const lastZoom = () => app.evaluate(() => window.zoomCalls.at(-1));
  await app.goto(origin);
  await app.waitForFunction(() => window.zoomCalls.length > 0);
  assert.equal(await lastZoom(), 1);
  await app.getByRole('button', { name: 'Settings', exact: true }).click();
  const settings = app.locator('.settings-dialog');
  await settings.getByRole('button', { name: 'Appearance', exact: true }).click();
  const size = settings.getByRole('combobox', { name: 'Interface size', exact: true });
  await selectOption(size, '1.5');
  await app.waitForFunction(() => window.zoomCalls.at(-1) === 1.5);
  await app.evaluate(() => window.zoomMenu('in'));
  await expect(size).toHaveAttribute('data-value', '1.75');
  assert.equal(await lastZoom(), 1.75);
  await app.evaluate(() => window.zoomMenu('out'));
  await app.evaluate(() => window.zoomMenu('out'));
  await expect(size).toHaveAttribute('data-value', '1.25');
  // Electron zoom shrinks the layout viewport (and raises the pixel ratio, which
  // does not affect layout); Settings must stay usable at the largest sizes.
  // The default window (1380×900) and the minimum one (900×620) at large sizes.
  for (const [factor, width, height] of [[1.5, 1380, 900], [2, 1380, 900], [2, 900, 620]]) {
    await selectOption(size, String(factor));
    await app.setViewportSize({ width: Math.round(width / factor), height: Math.round(height / factor) });
    await size.scrollIntoViewIfNeeded();
    await expect(size).toBeInViewport();
    assert.equal(await settings.locator('.settings-content').evaluate(el => el.scrollWidth > el.clientWidth), false, `No horizontal overflow at ${factor * 100}% of ${width}px`);
    await app.screenshot({ animations: 'disabled', path: `test-results/appearance-size-${factor * 100}-${width}.png` });
  }
  await settings.locator('.settings-mobile-back').click();
  await expect(settings.getByRole('button', { name: 'Keyboard shortcuts', exact: true })).toBeVisible();
  await settings.getByRole('button', { name: 'Appearance', exact: true }).click();
  await settings.getByRole('radio', { name: 'Dark', exact: true }).check();
  await size.scrollIntoViewIfNeeded();
  await app.screenshot({ animations: 'disabled', path: 'test-results/appearance-size-200-900-dark.png' });
  await app.setViewportSize({ width: 1440, height: 960 });
  await selectOption(size, '1.25');
  await app.reload();
  await app.waitForFunction(() => window.zoomCalls.at(-1) === 1.25);
  assert.equal(JSON.parse(await app.evaluate(() => localStorage.getItem('papilot:appearance'))).size, 1.25);
  await app.evaluate(() => { window.zoomMenu('in'); window.zoomMenu('in'); });
  await app.waitForFunction(() => window.zoomCalls.at(-1) === 1.75);
  await app.evaluate(() => window.zoomMenu('reset'));
  await app.waitForFunction(() => window.zoomCalls.at(-1) === 1);
  await app.evaluate(() => window.zoomMenu('in'));
  await app.waitForFunction(() => window.zoomCalls.at(-1) === 1.1);
  await app.getByRole('button', { name: 'Settings', exact: true }).click();
  await settings.getByRole('button', { name: 'Appearance', exact: true }).click();
  await settings.getByRole('button', { name: 'Reset appearance', exact: true }).click();
  await app.waitForFunction(() => window.zoomCalls.at(-1) === 1);
  await desktop.close();

  // Window buttons follow the system: Windows on the right, Linux as the
  // desktop app reports its desktop's layout, and a left-side close-first
  // layout when that is unknown. Toolbar controls never sit under them.
  const layouts = [
    ['linux-default', 'linux', undefined, 'left', ['Close window', 'Minimize window', 'Maximize or restore window']],
    ['linux-gnome', 'linux', { side: 'right', buttons: ['close'] }, 'right', ['Close window']],
    ['linux-right', 'linux', { side: 'right', buttons: ['minimize', 'maximize', 'close'] }, 'right', ['Minimize window', 'Maximize or restore window', 'Close window']],
    ['linux-left', 'linux', { side: 'left', buttons: ['close', 'maximize'] }, 'left', ['Close window', 'Maximize or restore window']],
    ['windows', 'win32', undefined, 'right', ['Minimize window', 'Maximize or restore window', 'Close window']],
    // macOS draws its own traffic lights in the leading space.
    ['macos', 'darwin', undefined, 'left', []],
  ];
  for (const [name, platform, windowButtons, side, labels] of layouts) {
    const chrome = await browser.newContext({ locale: 'en-US', colorScheme: 'light', viewport: { width: 1440, height: 960 } });
    chrome.setDefaultTimeout(15000);
    await chrome.addInitScript(([platform, windowButtons]) => {
      window.papilotDesktop = { platform, windowButtons, minimize() {}, maximize() {}, close() {} };
    }, [platform, windowButtons]);
    await chrome.route('**/api/**', api);
    await chrome.route('**/review/**', route => route.fulfill({ contentType: 'text/html', body: '<html><head></head><body><div class="bar">Review</div><main id="paper">Paper</main></body></html>' }));
    const window = await chrome.newPage();
    window.on('pageerror', error => errors.push(error.message));
    await window.goto(origin);
    await window.getByRole('button', { name: /^Refine the introduction/ }).click();
    await expect(window.locator('html')).toHaveAttribute('data-desktop-controls', side);
    const buttons = window.locator('.desktop-window-buttons button');
    assert.deepEqual(await buttons.evaluateAll(list => list.map(button => button.getAttribute('aria-label'))), labels, `${name}: buttons and order`);
    const clear = async state => {
      const result = await window.evaluate(() => {
        const buttons = document.querySelector('.desktop-window-buttons');
        const controls = buttons ? buttons.getBoundingClientRect() : { left: 0, top: 0, right: parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--desktop-leading-space')), bottom: 28 };
        const overlaps = [...document.querySelectorAll('button,a,input,select,[role="combobox"]')].filter(element => !element.closest('.desktop-window-buttons')).filter(element => {
          const box = element.getBoundingClientRect();
          return box.width > 0 && box.height > 0 && box.top < controls.bottom && box.bottom > controls.top && box.right > controls.left && box.left < controls.right;
        }).map(element => element.getAttribute('aria-label') || element.textContent.trim());
        return { left: controls.left, right: controls.right, width: innerWidth, overlaps };
      });
      assert.deepEqual(result.overlaps, [], `${name} (${state}): toolbar controls stay clear of the window buttons`);
      if (side === 'right') assert.ok(Math.abs(result.right - result.width) <= 1, `${name} (${state}): buttons reach the right edge`);
      else assert.ok(result.left < 20, `${name} (${state}): buttons start at the left edge`);
      if (platform === 'win32') {
        const hasOneDivider = await window.locator('.desktop-window-drag').evaluate((chrome, compact) => {
          const rule = getComputedStyle(chrome, '::after');
          if (compact) return rule.content === 'none';
          const toolbar = getComputedStyle(document.querySelector('.panel-strip'));
          return rule.left === '0px' && rule.right === '0px' && rule.bottom === '0px'
            && rule.borderBottom === toolbar.borderBottom && rule.pointerEvents === 'none';
        }, result.width <= 680);
        assert.ok(hasOneDivider, `${name} (${state}): the toolbar divider continues beneath the window buttons without duplication`);
      }
    };
    await clear('sidebar open');
    await window.screenshot({ animations: 'disabled', path: `test-results/window-buttons-${name}.png` });
    await window.getByRole('button', { name: 'Hide task list', exact: true }).click();
    await expect(window.getByRole('button', { name: 'Show task list', exact: true })).toBeVisible();
    await clear('sidebar hidden');
    // Wherever the chat's group docks, the toolbar or tabs now touching the
    // controls' edge keep clear of them. In the app a group floats only in a
    // window of its own, so filling the window is the last place here.
    const position = async place => {
      await window.locator('.panel-group:has(#conversation-panel)').getByRole('button', { name: /^Panel position/ }).click();
      await window.getByRole('menuitemradio', { name: place, exact: true }).click();
      await window.waitForFunction(() => document.getAnimations().every(animation => animation.playState !== 'running' || animation.timeline instanceof ScrollTimeline));
    };
    for (const place of ['Dock on the left', 'Dock at the bottom', 'Fill the window']) {
      await position(place);
      await clear(`sidebar hidden, chat: ${place}`);
      if (side === 'left' && place === 'Dock on the left') {
        const margin = await window.locator('.review-panel .sidebar-toggle').evaluate(el => getComputedStyle(el).marginLeft);
        assert.equal(margin, '0px', `${name}: sidebar toggle beside a left-docked chat needs no leading window-button margin`);
      }
    }
    // Narrow desktop windows (<= 900px, e.g. at higher interface sizes) hide
    // the sidebar as a drawer without .sidebar-collapsed; a left-docked chat
    // still clears left-side window buttons.
    await window.getByRole('button', { name: 'Show task list', exact: true }).click();
    await position('Dock on the left');
    await window.setViewportSize({ width: 800, height: 700 });
    await window.waitForFunction(() => document.getAnimations().every(animation => animation.playState !== 'running' || animation.timeline instanceof ScrollTimeline));
    await clear('800px, sidebar uncollapsed, chat: Dock on the left');
    await window.setViewportSize({ width: 1440, height: 960 });
    await window.getByRole('button', { name: 'Hide task list', exact: true }).click();
    await position('Dock on the right');
    // Narrow windows show the task list as a drawer over the workspace, so
    // check the toolbars with it closed.
    for (const width of [900, 680]) {
      await window.setViewportSize({ width, height: 700 });
      await window.waitForFunction(() => document.getAnimations().every(animation => animation.playState !== 'running' || animation.timeline instanceof ScrollTimeline));
      await clear(`${width}px`);
    }
    await window.screenshot({ animations: 'disabled', path: `test-results/window-buttons-${name}-680.png` });
    await chrome.close();
  }

  assert.deepEqual(errors, []);
  console.log('Appearance: live colors, iframe sync, validation, per-mode persistence, system mode, cross-tab sync, reset, interface size, responsive layouts and system window button layouts passed.');
} catch (error) { await page.screenshot({ animations: 'disabled', path: 'test-results/appearance-failure.png' }); console.error(await page.locator('body').innerText()); throw error; } finally { await browser.close(); await server.close(); }
