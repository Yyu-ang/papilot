import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { chromium, expect } from './playwright.mjs';
import { selectOption } from './select.mjs';
import { checkPdfLifecycle } from './check-pdf-lifecycle.mjs';

// A plain file server, with no Papilot server or API handlers.
const root = path.resolve('_site');
const version = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
const mathRound = JSON.parse(fs.readFileSync('examples/playground-paper/preview/example-math/round.json', 'utf8'));
const mathChanges = mathRound.units.length;
const mathBlocks = [...mathRound.sections.flatMap(section => section.blocks), ...mathRound.loose].filter(block => block.kind === 'change').length;
const server = http.createServer((request, response) => {
  const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
  const file = path.resolve(root, '.' + pathname, pathname.endsWith('/') ? 'index.html' : '');
  if (!file.startsWith(root + path.sep) || !fs.existsSync(file)) { response.writeHead(404).end(); return; }
  if (fs.statSync(file).isDirectory()) { response.writeHead(301, { Location: pathname + '/' }).end(); return; }
  const mime = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.pdf': 'application/pdf', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
  response.setHeader('Content-Type', mime[path.extname(file)] || 'application/octet-stream');
  fs.createReadStream(file).pipe(response);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'en-US' });
const page = await context.newPage();
const errors = [], failed = [], apiRequests = [];
page.on('pageerror', error => errors.push(error.message));
page.on('response', response => { if (response.status() >= 400) failed.push(`${response.status()} ${response.url()}`); });
context.on('request', request => { if (new URL(request.url()).pathname.includes('/api/')) apiRequests.push(request.url()); });
const origin = process.env.PAPILOT_PLAYGROUND_ORIGIN || `http://127.0.0.1:${server.address().port}`;
// Keep CI offline. Only the external compiler is replaced, in its own origin.
const compilerUrl = 'https://compiler.test/embed.html', compilerRequests = [];
context.on('request', request => {
  if (/paper-assets\/|texlyre-busytex|compiler\.test|\.wasm$/.test(request.url())) compilerRequests.push(request.url());
});
async function mockCompiler(page) {
  await page.addInitScript(url => { window.__papilotDemoCompilerUrl = url; }, compilerUrl);
  await page.route(compilerUrl, route => route.fulfill({ contentType: 'text/html', body: `<script>
  window.jobs = new Map();
  window.cancelled = [];
  window.warmups = 0;
  window.warmup = null;
  onmessage = ({ data, origin }) => {
    if (data.type === 'warmup') {
      window.warmups++;
      window.warmup = (phase, percent) => parent.postMessage({ type: 'progress', id: 'warmup', phase, percent }, origin);
      return;
    }
    if (data.type === 'cancel') { cancelled.push(data.id); return; }
    if (data.type !== 'compile') return;
    const { id } = data;
    window.request = { id, input: data.input, files: data.additionalFiles.map(file => file.path).sort() };
    const progress = (phase, percent) => parent.postMessage({ type: 'progress', id, phase, percent }, origin);
    const finish = ({ pdf, synctex, log }) => {
      const buffer = text => text && Uint8Array.from(atob(text), c => c.charCodeAt(0)).buffer;
      parent.postMessage({ type: 'result', id, success: !!pdf, pdf: buffer(pdf), synctex: buffer(synctex), log, exitCode: pdf ? 0 : 1 }, origin);
    };
    jobs.set(id, { progress, finish });
    progress('download', 42);
  };
  parent.postMessage({ type: 'ready' }, '*');
</script>` }));
}
await mockCompiler(page);
const pdf = fs.readFileSync('examples/playground-paper/preview/example-clarity/revised.pdf', 'base64');
const baseline = fs.readFileSync('examples/playground-paper/preview/main.pdf', 'base64');

async function checkCompiler() {
  const original = fs.readFileSync('examples/playground-paper/main.tex', 'utf8');
  const edited = original.replace('Papilot brings PDF notes, coding agents, and typeset review into one workspace.', 'Mark the PDF. Let your agent edit the LaTeX. Review every typeset change.');
  const line = edited.split('\n').findIndex(text => text.startsWith('Mark the PDF.')) + 1;
  const synctex = gzipSync(`SyncTeX Version:1
Input:1:./main.tex
Magnification:1000
Unit:1
{1
(1,${line}:3410126,9801482:33441184,560000,140000
x1,${line}:25100000,9801482
)
}`).toString('base64');
  const trigger = page.locator('.compile-button'), field = page.locator('.source-panel .cm-content');
  const word = page.locator('.pdf-view .textLayer span', { hasText: 'Mark the PDF.' }).first();
  const frame = page.locator('iframe[title="LaTeX compiler"]');
  const waiting = async () => {
    await expect(trigger).toHaveAttribute('data-downloading', 'true');
    await expect(trigger).toContainText('42%');
    await expect(trigger).toHaveAttribute('title', /Downloading TeX packages… · 42%/);
    await expect(page.locator('progress.sr-only')).toHaveAttribute('value', '42');
    await expect(page.locator('.manuscript-note[role="status"]')).toHaveCount(0);
  };
  const save = async value => {
    await field.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.insertText(value);
    await page.keyboard.press('ControlOrMeta+s');
  };
  await expect(page.locator('.pdf-view .textLayer').first()).toContainText('Papilot brings');
  const editSource = page.getByRole('toolbar', { name: 'Marking tools' }).getByRole('button', { name: 'Edit source', exact: true });
  await editSource.click();
  await page.locator('.pdf-view .textLayer span', { hasText: 'Papilot brings' }).first().click({ position: { x: 24, y: 6 } });
  await expect(field.locator('.cm-source-flash').first()).toContainText('Papilot brings');
  const sharedLine = page.locator('.pdf-view .textLayer span', { hasText: 'The author decides. Your manuscript stays' }).first();
  const box = await sharedLine.boundingBox();
  await sharedLine.click({ position: { x: box.width * 0.52, y: box.height / 2 } });
  await expect(field.locator('.cm-source-flash').first()).toContainText('Your manuscript stays');
  await expect(frame).toHaveCount(0);
  compilerRequests.length = 0;
  await save(edited);
  await waiting();
  await expect(frame).toHaveCount(1);
  const bridge = page.frame({ url: compilerUrl });
  const first = await bridge.evaluate(() => window.request);
  assert.equal(first.input.trim(), edited.trim());
  assert.deepEqual(first.files, ['README.md', 'assets/agents.pdf', 'assets/agents.tex', 'assets/notes.png', 'assets/review.png', 'assets/wordmark.pdf', 'references.bib']);
  const success = { pdf, synctex, log: 'Output written on main.pdf (2 pages).' };
  await bridge.evaluate(result => jobs.get(request.id).finish(result), success);
  await expect(page.locator('.problem-flash')).toBeVisible();
  await expect(word).toBeVisible();
  await expect(trigger).toHaveAttribute('data-state', 'ready');
  if (await editSource.getAttribute('aria-pressed') !== 'true') await editSource.click();
  await word.click({ position: { x: 24, y: 6 } });
  await expect(field.locator('.cm-source-flash').first()).toContainText('Mark the PDF.');
  await save(edited.replace('Mark the PDF.', '\\undefinedpapilotcmd'));
  await waiting();
  const log = `(./main.tex\n! Undefined control sequence.\nl.${line} \\undefinedpapilotcmd\n)`;
  await bridge.evaluate(log => jobs.get(request.id).finish({ log }), log);
  await expect(trigger).toHaveAttribute('data-state', 'failed');
  await expect(word).toBeVisible();
  await page.locator('.problems-button').click();
  await expect(page.locator('.problems-panel')).toContainText('Undefined control sequence.');
  await expect(page.locator('.problem-file')).toHaveText('main.tex:' + line);
  const raw = await page.getByRole('link', { name: 'Raw log' }).getAttribute('href');
  assert.match(raw, /^blob:/);
  assert.equal(await page.evaluate(url => fetch(url).then(response => response.text()), raw), log);
  await page.keyboard.press('Escape');
  await save(original);
  await waiting();
  await bridge.evaluate(result => jobs.get(request.id).finish(result), { ...success, pdf: baseline });
  await expect(trigger).toHaveAttribute('data-state', 'ready');
  await expect(page.locator('.pdf-view .textLayer').first()).toContainText('Papilot brings');
  await expect(page.locator('.source-panel-problems')).toHaveCount(0);
  await trigger.click();
  await waiting();
  const old = await bridge.evaluate(() => request.id);
  await save(edited);
  await expect.poll(() => bridge.evaluate(() => request.id)).not.toBe(old);
  assert.deepEqual(await bridge.evaluate(() => cancelled), [old]);
  const replacement = await bridge.evaluate(() => request.id);
  await bridge.evaluate(({ old, replacement, log, baseline }) => {
    jobs.get(replacement).progress('download', 73);
    jobs.get(old).progress('download', 99);
    jobs.get(old).finish({ pdf: baseline, log });
  }, { old, replacement, log, baseline });
  await expect(trigger).toContainText('73%');
  await expect(trigger).toHaveAttribute('title', /Downloading TeX packages… · 73%/);
  await bridge.evaluate(replacement => jobs.get(replacement).progress('compile'), replacement);
  await expect(trigger).not.toHaveAttribute('data-downloading', 'true');
  await expect(page.locator('progress.sr-only')).toHaveCount(0);
  await expect(page.locator('.manuscript-note[role="status"]')).toHaveCount(0);
  await expect(trigger).toHaveAttribute('data-state', 'building');
  const warning = "(./main.tex\nLaTeX Warning: Reference `new' on page 1 undefined on input line 3.\n)";
  await bridge.evaluate(({ replacement, result }) => jobs.get(replacement).finish(result), { replacement, result: { ...success, log: warning } });
  await expect(trigger).toHaveAttribute('data-state', 'ready');
  await expect(word).toBeVisible();
  await page.locator('.problems-button').click();
  await expect(page.locator('.problems-panel code')).toHaveText('new');
  await expect(page.locator('.problem-file')).toHaveText('main.tex:3');
  await expect(page.locator('.problems-panel')).not.toContainText('Undefined control sequence.');
  await page.keyboard.press('Escape');
  await expect(frame).toHaveCount(1);
  assert.equal(compilerRequests.filter(url => url.includes('/paper-assets/')).length, 5);
  await expect(page.locator('.manuscript-note.error')).toHaveCount(0);

  await showSidebar();
  await page.locator('.sidebar').getByRole('button', { name: /^Version Management/ }).click();
  const git = page.locator('.git-workspace');
  await git.getByRole('button', { name: 'Discard changes in main.tex' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Discard changes', exact: true }).click();
  await expect(git.locator('.git-file')).toHaveCount(0);
  await openManuscript();
  await expect(trigger).toHaveAttribute('data-state', 'idle');
  await expect(field).toContainText('Papilot brings');
  await save(edited);
  await waiting();
  await bridge.evaluate(result => jobs.get(request.id).finish(result), success);
  await expect(trigger).toHaveAttribute('data-state', 'ready');
}

const showSidebar = async () => { const home = page.locator('.manuscript-link'); await home.waitFor({ state: 'attached' }); if (!await home.isVisible()) await page.getByRole('button', { name: 'Show task list', exact: true }).click(); };
const openTask = async id => { await showSidebar(); await page.locator(`[data-task="${id}"] .task-link`).click(); };
const openManuscript = async () => { await showSidebar(); await page.getByRole('button', { name: 'Manuscript', exact: true }).click(); };
const marks = () => page.locator('.page[data-page-number="1"] .note-tag[data-kind="point"]');
// Toolbars side by side share one bottom line, in the desktop title row.
const toolbarLines = () => page.evaluate(() => {
  const top = document.querySelector('.main').getBoundingClientRect().top, lines = new Set();
  const add = (element, offset = 0) => { const box = element?.getBoundingClientRect(); if (box?.height) lines.add(Math.round(box.bottom + offset - top)); };
  document.querySelectorAll('.main :is(.pdf-toolbar,.panel-strip,.workspace-navigation,.review-placeholder-toolbar,.git-toolbar,.git-details-toolbar,.git-diff-toolbar)').forEach(element => add(element));
  const frame = document.querySelector('.review-frame'), viewer = frame?.contentDocument;
  if (viewer && !viewer.documentElement.hasAttribute('data-papilot-toolbar-stacked')) add(viewer.querySelector('.bar'), frame.getBoundingClientRect().top);
  return [...lines].join(' ');
});
const markersFit = () => page.locator('.note-tag').evaluateAll(elements => {
  const boxes = elements.map(element => element.getBoundingClientRect());
  return boxes.every((box, index) => box.width > 0 && box.left >= 0 && box.right <= innerWidth &&
    boxes.slice(index + 1).every(other => box.right <= other.left || other.right <= box.left || box.bottom + 3 <= other.top || other.bottom + 3 <= box.top));
});
try {
  await checkPdfLifecycle(browser, origin, mockCompiler);
  await page.goto(origin + '/demo');
  assert.ok(['/demo', '/demo/'].includes(new URL(page.url()).pathname));
  await expect(page.getByRole('region', { name: 'Demo', exact: true })).toBeVisible();
  await expect(page).toHaveTitle('Papilot Demo');
  await expect(page.locator('.brand-version')).toHaveText(`v${version}`);
  const banner = page.getByRole('region', { name: 'Demo', exact: true });
  await expect(banner).toContainText('This static demo compiles LaTeX in your browser. Download Papilot to run AI agents on your own paper.');
  await expect(banner.getByRole('link', { name: 'Download Papilot', exact: true })).toHaveAttribute('href', 'https://papilot.ai/#download');
  await expect(banner.locator('nav, p')).toHaveCount(0);
  await expect(banner.locator('strong')).toHaveText('static demo');
  for (const platform of ['macOS', 'Windows', 'Linux']) await expect(banner.getByRole('button', { name: `Download for ${platform}`, exact: true })).toBeVisible();
  await expect(banner.getByRole('link', { name: 'Star on GitHub', exact: true })).toHaveAttribute('href', 'https://github.com/PapilotAI/papilot');
  const reset = banner.getByRole('button', { name: 'Reset demo', exact: true });
  await expect(reset).toBeVisible();
  await expect(reset).toHaveAttribute('title', 'Reset demo');
  await expect(banner.getByRole('button')).toHaveCount(5);
  await expect(page.getByText('Playground', { exact: true })).toHaveCount(0);
  await expect(page.locator('.task-row')).toHaveCount(3);
  await expect(page.locator('iframe[title="LaTeX compiler"]')).toHaveCount(1);
  await expect.poll(() => page.frame({ url: compilerUrl }).evaluate(() => window.warmups)).toBe(1);
  assert.ok(compilerRequests.includes(compilerUrl), 'desktop startup warms up the compiler iframe');
  // Exercise background warmup progress, accessibility semantics, contrast, completion/failure clearing, and joining via click.
  {
    const bridge = page.frame({ url: compilerUrl });
    const compileTrigger = page.locator('.compile-button'), progressBar = page.locator('progress.sr-only');
    await bridge.evaluate(() => window.warmup('init'));
    await expect(compileTrigger).toHaveAttribute('data-downloading', 'true');
    await expect(compileTrigger).toBeEnabled();
    await expect(compileTrigger).not.toHaveClass(/compile-button-pill/);
    await expect(progressBar).toHaveAttribute('aria-label', 'Initializing LaTeX compiler…');
    await expect(progressBar).toHaveAttribute('max', '100');
    assert.equal(await progressBar.getAttribute('value'), null);
    await bridge.evaluate(() => window.warmup('download', 0));
    await expect(compileTrigger).toHaveClass(/compile-button-pill/);
    await expect(compileTrigger).toContainText('0%');
    await expect(progressBar).toHaveAttribute('aria-label', 'Downloading TeX packages…');
    await expect(progressBar).toHaveAttribute('value', '0');
    await expect(compileTrigger).toBeEnabled();
    await bridge.evaluate(() => window.warmup('download', 42));
    await expect(compileTrigger).toContainText('42%');
    await expect(progressBar).toHaveAttribute('value', '42');
    await expect(compileTrigger).toBeEnabled();
    fs.mkdirSync('test-results', { recursive: true });
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme });
      await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
      await expect.poll(() => compileTrigger.evaluate(element => {
        const canvas = document.createElement('canvas');
        canvas.width = 1; canvas.height = 1;
        const ctx = canvas.getContext('2d');
        const paint = color => { ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); return [...ctx.getImageData(0, 0, 1, 1).data]; };
        const ancestors = [];
        for (let cur = element; cur; cur = cur.parentElement) ancestors.push(cur);
        ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, 1, 1);
        for (const cur of ancestors.reverse()) paint(getComputedStyle(cur).backgroundColor);
        const bg = [...ctx.getImageData(0, 0, 1, 1).data];
        const fg = paint(getComputedStyle(element.querySelector('.compile-percent')).color);
        const luminance = rgb => rgb.slice(0, 3).map(value => {
          const channel = value / 255;
          return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
        }).reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
        const background = luminance(bg), foreground = luminance(fg);
        return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
      }), { message: `${colorScheme}: compile-percent contrast must be >= 4.5` }).toBeGreaterThanOrEqual(4.5);
      await page.screenshot({ path: `test-results/compile-pill-${colorScheme}.png` });
    }
    await page.emulateMedia({ colorScheme: 'light' });
    // Background warmup completion or failure emits ready and clears progress cleanly.
    await bridge.evaluate(() => window.warmup('ready'));
    await expect(compileTrigger).not.toHaveAttribute('data-downloading', 'true');
    await expect(progressBar).toHaveCount(0);
    await expect(compileTrigger).toHaveAttribute('data-state', 'ready');
    await expect(compileTrigger).toBeEnabled();
    // Clicking the pill mid-warmup joins the download, advances to 100%, transitions to compile, and finishes cleanly.
    await bridge.evaluate(() => window.warmup('download', 42));
    await expect(compileTrigger).toContainText('42%');
    await expect(compileTrigger).toBeEnabled();
    await compileTrigger.click();
    await expect(compileTrigger).toBeDisabled();
    await expect(compileTrigger).toHaveAttribute('data-state', 'building');
    await expect.poll(() => bridge.evaluate(() => Boolean(window.request))).toBe(true);
    await bridge.evaluate(() => jobs.get(request.id).progress('download', 100));
    await expect(compileTrigger).toContainText('100%');
    await expect(progressBar).toHaveAttribute('value', '100');
    await bridge.evaluate(() => jobs.get(request.id).progress('compile'));
    await expect(compileTrigger).not.toHaveAttribute('data-downloading', 'true');
    await expect(progressBar).toHaveCount(0);
    await expect(compileTrigger).toHaveAttribute('data-state', 'building');
    await bridge.evaluate(pdfData => jobs.get(request.id).finish({ pdf: pdfData, log: 'Output written on main.pdf (2 pages).' }), baseline);
    await expect(compileTrigger).toHaveAttribute('data-state', 'ready');
    await expect(compileTrigger).toBeEnabled();
  }
  // Hover and keyboard focus must keep every part of a menu command legible.
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
    await page.getByRole('button', { name: 'Task list actions', exact: true }).click();
    const command = page.getByRole('menuitem', { name: 'Archive all tasks…', exact: true });
    for (const input of ['pointer', 'keyboard']) {
      if (input === 'pointer') await command.hover();
      else { await page.mouse.move(0, 0); await page.keyboard.press('Escape'); await page.getByRole('button', { name: 'Task list actions', exact: true }).press('ArrowDown'); }
      if (input === 'keyboard') await expect(command).toBeFocused();
      const colors = await command.evaluate(element => {
        const canvas = document.createElement('canvas');
        canvas.width = 1; canvas.height = 1;
        const ctx = canvas.getContext('2d');
        const paint = color => { ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); return [...ctx.getImageData(0, 0, 1, 1).data]; };
        const ancestors = [];
        for (let cur = element; cur; cur = cur.parentElement) ancestors.push(cur);
        ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, 1, 1);
        for (const cur of ancestors.reverse()) paint(getComputedStyle(cur).backgroundColor);
        const bgRgb = [...ctx.getImageData(0, 0, 1, 1).data];
        const luminance = rgb => rgb.slice(0, 3).map(value => {
          const channel = value / 255;
          return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
        }).reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
        const background = luminance(bgRgb);
        return [element, ...element.querySelectorAll('svg, .menu-detail, .menu-hint')].map(child => {
          ctx.fillStyle = `rgb(${bgRgb[0]}, ${bgRgb[1]}, ${bgRgb[2]})`;
          ctx.fillRect(0, 0, 1, 1);
          const foreground = luminance(paint(getComputedStyle(child).color));
          return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
        });
      });
      assert.ok(colors.length >= 2 && colors.every(contrast => contrast >= 4.5), `${colorScheme} ${input}: menu labels and icons retain contrast`);
      await page.screenshot({ path: `test-results/menu-${colorScheme}-${input}.png` });
    }
    await page.keyboard.press('Escape');
  }
  await page.emulateMedia({ colorScheme: 'light' });
  const modelMenu = page.getByRole('dialog', { name: 'Agent settings', exact: true });
  const modelTrigger = page.getByRole('button', { name: 'Agent settings', exact: true });
  await expect(modelTrigger).toContainText('6 Astra');
  await expect(modelTrigger).toHaveAttribute('title', /Papilot Writer.*GPT-6 Astra.*High/);
  await modelTrigger.click();
  for (const name of ['Papilot Writer', 'Pi', 'Codex', 'Claude', 'Cursor', 'Copilot', 'Grok', 'Antigravity', 'Kimi', 'GLM', 'ZCode', 'DeepSeek', 'Qwen', 'OpenCode']) await expect(modelMenu.getByRole('tab', { name, exact: true })).toHaveCount(1);
  const effortGroup = modelMenu.getByRole('radiogroup', { name: 'Reasoning effort', exact: true });
  const effortOption = name => effortGroup.getByRole('radio', { name: new RegExp(`^${name}(?:\\s|$)`) });
  const speedGroup = modelMenu.getByRole('radiogroup', { name: 'Speed', exact: true });
  const permTrigger = modelMenu.locator('.task-permissions-trigger');
  await expect(effortOption('High')).toHaveAttribute('aria-checked', 'true');
  await expect(permTrigger).toContainText('Full access');
  await expect(speedGroup).toHaveCount(0);
  await expect(modelMenu.getByRole('option', { name: 'GPT-6 Astra · ChatGPT Plus or Pro · Papilot Writer', exact: true })).toHaveAttribute('aria-selected', 'true');
  // Existing agents retain their own model, permission and fast-mode controls.
  await modelMenu.getByRole('tab', { name: 'Codex', exact: true }).click();
  await modelMenu.getByRole('option', { name: 'GPT-6 Astra · Codex', exact: true }).click();
  await expect(effortOption('Xhigh')).toHaveAttribute('aria-checked', 'true');
  await expect(permTrigger).toContainText('Auto');
  await speedGroup.getByRole('radio', { name: 'Fast', exact: true }).click();
  fs.mkdirSync('test-results', { recursive: true });
  await page.screenshot({ path: 'test-results/demo-models-desktop.png' });
  await effortOption('Ultra').click();
  await expect(effortOption('Ultra')).toHaveAttribute('aria-checked', 'true');
  await modelMenu.getByRole('combobox').press('Escape');
  await page.reload(); await modelTrigger.click();
  await expect(effortOption('Ultra')).toHaveAttribute('aria-checked', 'true');
  await expect(speedGroup.getByRole('radio', { name: 'Fast', exact: true })).toHaveAttribute('aria-checked', 'true');
  await modelMenu.getByRole('combobox').fill('Kimi');
  await modelMenu.getByRole('option', { name: 'Default model · Kimi', exact: true }).click();
  await expect(modelTrigger).toContainText('Kimi');
  await expect(speedGroup).toHaveCount(0);
  await modelMenu.getByRole('combobox').fill('GPT-6 Astra');
  await modelMenu.getByRole('option', { name: 'GPT-6 Astra · Codex', exact: true }).click();
  await modelMenu.getByRole('combobox').fill('');
  await effortOption('Xhigh').click();
  await speedGroup.getByRole('radio', { name: 'Standard', exact: true }).click();
  await modelMenu.getByRole('combobox').press('Escape');
  await page.locator('.page[data-page-number="1"] .textLayer span').first().waitFor();
  await page.locator('.pdf-container').focus(); await page.keyboard.press('p');
  const paper = await page.locator('.page[data-page-number="1"]').boundingBox();
  await page.mouse.click(paper.x + paper.width * 0.5, paper.y + paper.height * 0.3);
  const sticky = page.getByRole('dialog', { name: /^PDF note/ });
  await sticky.getByRole('textbox').fill('Explain why this claim holds.');
  await sticky.getByRole('textbox').press('Enter');
  await expect(marks()).toHaveCount(1);
  const rail = page.getByRole('toolbar', { name: 'Marking tools' });
  await rail.getByRole('button', { name: 'Undo', exact: true }).click(); await expect(marks()).toHaveCount(0);
  await rail.getByRole('button', { name: 'Redo', exact: true }).click(); await expect(marks()).toHaveCount(1);
  await page.reload(); await expect(marks()).toHaveCount(1);
  const input = page.getByRole('textbox', { name: 'Describe the revision', exact: true });
  await input.fill('Make the design philosophy more concrete.');
  await page.getByRole('button', { name: 'Start task', exact: true }).click();
  const download = page.getByRole('dialog', { name: 'Make it your paper with Papilot' });
  await expect(download).toBeVisible();
  await expect(download.getByRole('link', { name: 'Download Papilot' })).toHaveAttribute('href', 'https://papilot.ai/#download');
  await expect(download.getByRole('link', { name: 'Star on GitHub' })).toHaveAttribute('href', 'https://github.com/PapilotAI/papilot');
  await download.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(input).toHaveValue('Make the design philosophy more concrete.');
  await expect(page.locator('.task-row')).toHaveCount(3);
  fs.mkdirSync('test-results', { recursive: true });
  await page.getByRole('separator', { name: 'Resize side panels', exact: true }).press('End');
  let currentLocale = 'en';
  const translated = (locale, text) => locale === 'en' ? text : JSON.parse(fs.readFileSync(`src/web/locales/${locale}.json`, 'utf8'))[text];
  for (const locale of ['de', 'fr', 'en']) {
    await page.getByRole('button', { name: translated(currentLocale, 'Settings'), exact: true }).click();
    await selectOption(page.getByRole('combobox', { name: translated(currentLocale, 'Language'), exact: true }), locale);
    await page.getByRole('dialog', { name: translated(locale, 'Settings'), exact: true }).getByRole('button', { name: translated(locale, 'Close'), exact: true }).click();
    currentLocale = locale;
    const remove = page.getByRole('button', { name: translated(locale, 'Remove all from task'), exact: true });
    await expect(remove).toHaveText(translated(locale, 'Remove all from task'));
    // The strip holds the tabs and the group's controls; the list's action
    // sits with the list.
    const side = page.locator('.panel-group:has([data-task-home])');
    await expect.poll(() => side.evaluate(element => {
      const header = element.querySelector('.panel-strip').getBoundingClientRect();
      const tabs = element.querySelector('.panel-tabs').getBoundingClientRect();
      const tab = element.querySelector('[data-task-home]').getBoundingClientRect();
      const button = element.querySelector('.task-notes-panel .note-select-all').getBoundingClientRect();
      const box = element.getBoundingClientRect();
      return box.width >= 298 && box.width <= 300 && tab.left >= tabs.left && tab.right <= tabs.right + 1 && tabs.right <= header.right && button.top >= header.bottom && button.left >= box.left && button.right <= box.right;
    }), { message: `${locale}: the current tab, badge and full action label fit a 300px side panel` }).toBe(true);
    await page.screenshot({ path: `test-results/task-note-action-${locale}.png` });
  }
  await page.getByRole('separator', { name: 'Resize side panels', exact: true }).press('Enter');
  await expect(page.getByRole('button', { name: 'Remove all from task', exact: true })).toHaveText('Remove all from task');
  await page.getByRole('button', { name: 'Remove all from task', exact: true }).click();
  await page.screenshot({ path: 'test-results/playground-desktop.png' });
  const presets = page.getByRole('region', { name: 'Prepared tasks', exact: true });
  await presets.getByRole('button', { name: 'Open prepared task: Delete the filler words', exact: true }).click();
  await expect(page.locator('[data-task="example-note-filler"]')).toHaveCount(1);
  await expect(page.locator('.demo-thinking')).toContainText('Thinking');
  await expect(page.locator('.message.assistant')).toHaveCount(0);
  await expect(page.locator('iframe.review-frame')).toHaveCount(0);
  await expect(page.locator('.demo-thinking p')).not.toHaveText('');
  await page.getByRole('button', { name: 'Pause task', exact: true }).click();
  await expect(page.locator('.demo-thinking')).toHaveAttribute('data-status', 'paused');
  await page.reload();
  await expect(page.locator('.demo-thinking')).toHaveAttribute('data-status', 'paused');
  await expect(page.locator('iframe.review-frame')).toHaveCount(0);
  await page.getByRole('button', { name: 'Resume demo', exact: true }).click();
  await expect(page.locator('.demo-thinking')).toHaveAttribute('data-status', 'inProgress');
  await page.screenshot({ path: 'test-results/demo-thinking.png', animations: 'disabled' });
  await expect(page.frameLocator('iframe.review-frame').locator('.change')).toHaveCount(1, { timeout: 15_000 });
  await expect(page.locator('.message.assistant')).toContainText('no agent was run');
  await expect(page.locator('.notes-message blockquote')).toHaveText('of course,');
  const sentNotes = page.locator('.notes-message [data-note-result]');
  await expect(sentNotes).toHaveCount(1);
  const originalNote = await sentNotes.first().textContent();
  await sentNotes.first().click();
  const fillerFrame = page.frameLocator('iframe.review-frame');
  const fillerCard = fillerFrame.locator('.change.current');
  await expect(fillerCard).toBeVisible();
  await expect(fillerCard.locator('.papilot-inline-note')).toBeVisible();
  await expect(fillerCard.locator('.papilot-inline-tab')).toHaveCount(0);
  await expect(page.locator('.review-note-controls')).toHaveCount(0);
  await expect(fillerCard.locator('.pdf-strip img').first()).toBeVisible();
  await expect(download).not.toBeVisible();
  await expect(sentNotes.first()).toHaveText(originalNote);
  await expect(sentNotes.first().locator('button')).toHaveCount(0);
  await fillerCard.locator('.source-toggle').click();
  await expect(fillerCard.locator('.source')).toHaveCount(0);
  await expect(page.locator('.source-panel .cm-editor')).toBeVisible();
  await expect(page.locator('.source-panel')).toHaveAttribute('data-readonly', 'true');
  await expect(page.locator('.source-panel .cm-content')).toContainText('Your manuscript stays under your control.');
  await expect(page.locator('.source-panel .cm-content')).not.toContainText('of course,');
  await page.locator('[data-tab="task-source"] .panel-tab-close').click();
  await expect(page.locator('.source-panel')).toHaveCount(0);
  await page.screenshot({ path: 'test-results/demo-prepared-task.png' });
  await fillerCard.locator('.actions button.reject').click();
  const rejectedChange = fillerFrame.locator('.change[data-state="rejected"]');
  await expect(rejectedChange).toHaveAttribute('data-resolved', 'before');
  await expect(rejectedChange.locator('.side.after')).toBeHidden();
  await page.reload();
  await expect(page.locator('[data-task="example-note-filler"]')).toHaveCount(1);
  await expect(rejectedChange).toHaveAttribute('data-resolved', 'before');
  await expect(download).toHaveCount(0);
  await openManuscript();
  await expect(input).toHaveValue('Make the design philosophy more concrete.');
  await expect.poll(toolbarLines).toBe('44');
  await presets.getByRole('button', { name: 'More prepared tasks', exact: true }).click();
  await expect(presets.locator('.demo-preset')).toHaveCount(6);
  await presets.getByRole('button', { name: 'Open prepared task: Fix the cropped-page coordinates', exact: true }).click();
  await expect(page.locator('.notes-message blockquote')).toHaveCount(2);
  const mathFrame = page.frameLocator('iframe.review-frame');
  await expect(mathFrame.locator('.change')).toHaveCount(2, { timeout: 15_000 });
  await expect(sentNotes).toHaveCount(2);
  await sentNotes.first().click();
  await expect(mathFrame.locator('.change.current .papilot-inline-note')).toBeVisible();
  await sentNotes.nth(1).click();
  await expect(mathFrame.locator('.change.current .papilot-inline-note')).toBeVisible();
  await mathFrame.locator('.change.current .actions button.accept').click();
  await expect(page.locator('[data-task="example-note-math"] .task-badge')).toHaveText('1');
  await expect(mathFrame.locator('.change[data-state="accepted"]')).toHaveCount(1);
  await expect(mathFrame.locator('.change[data-state="pending"]')).toHaveCount(1);
  await openManuscript();
  await input.fill('');
  await page.locator('.note-tag[data-note="note-quick"]').click();
  await page.getByRole('dialog', { name: 'PDF note 4', exact: true }).getByRole('button', { name: 'Include note 4 in this task', exact: true }).click();
  await page.getByRole('button', { name: 'Start task', exact: true }).click();
  await expect(page.locator('[data-task="example-note-quick"] .task-link')).toHaveAttribute('aria-current', 'page');
  await expect(page.frameLocator('iframe.review-frame').locator('.change')).toHaveCount(1, { timeout: 15_000 });
  await expect(download).not.toBeVisible();
  await openManuscript();
  await page.getByRole('button', { name: 'Remove all from task', exact: true }).click();
  await openTask('example-clarity');
  await modelTrigger.click();
  await permTrigger.click();
  await modelMenu.locator('.task-permissions-menu').getByRole('menuitemradio', { name: 'Full access', exact: true }).click();
  await expect(modelTrigger).toHaveAttribute('aria-description', /Full access/);
  await expect(modelTrigger).toBeEnabled();
  if (!await modelMenu.isVisible()) await modelTrigger.click();
  await expect(permTrigger).toContainText('Full access');
  await effortOption('Ultra').click();
  await speedGroup.getByRole('radio', { name: 'Fast', exact: true }).click();
  await expect(modelTrigger).toHaveAttribute('title', /Ultra.*Fast/);
  await expect(modelMenu.getByText('Next turn', { exact: true })).toBeVisible();
  await modelMenu.getByRole('combobox').press('Escape');
  await page.reload(); await modelTrigger.click();
  await expect(effortOption('Ultra')).toHaveAttribute('aria-checked', 'true');
  await expect(speedGroup.getByRole('radio', { name: 'Fast', exact: true })).toHaveAttribute('aria-checked', 'true');
  await expect(permTrigger).toContainText('Full access');
  await modelMenu.getByRole('combobox').press('Escape');
  const review = page.frameLocator('iframe.review-frame');
  await expect(review.locator('.change')).toHaveCount(2);
  const acceptBatch = review.locator('.batch-decisions .accept-all'), rejectBatch = review.locator('.batch-decisions .reject-all');
  await expect(acceptBatch).toBeVisible();
  await expect(rejectBatch).toBeVisible();
  for (const button of [acceptBatch, rejectBatch]) {
    assert.equal(await button.getAttribute('aria-pressed'), null, 'batch decisions are commands');
    await expect(button).toHaveCSS('border-top-style', 'solid');
    assert.ok(await button.evaluate(element => parseFloat(getComputedStyle(element).borderTopWidth) > 0));
  }
  const acceptBox = await acceptBatch.boundingBox(), rejectBox = await rejectBatch.boundingBox();
  assert.ok(rejectBox.x > acceptBox.x + acceptBox.width, 'each batch command has its own boundary');
  await expect(review.locator('.change.current .side.before img').first()).toBeVisible();
  await review.locator('.change.current').getByRole('button', { name: 'LaTeX', exact: true }).click();
  await expect(page.locator('.source-panel .cm-editor')).toBeVisible();
  await expect(review.locator('.change.current .source')).toHaveCount(0);
  await page.locator('[data-tab="task-source"] .panel-tab-close').click();
  await expect(page.locator('.source-panel .cm-editor')).toHaveCount(0);
  await expect.poll(toolbarLines).toBe('44');
  await expect(page.locator('.review-host-bar .pdf-modes')).toHaveCount(0);
  await expect(review.locator('.view-switch')).toHaveCount(0);
  await expect(review.locator('.paper-page')).toHaveCount(2);
  await expect(review.locator('.paper-slice canvas').first()).toBeVisible();
  await review.locator('.change.current button.accept').click();
  await expect(page.locator('[data-task="example-clarity"] .task-badge')).toHaveText('1');
  await review.locator('.change.current button.reject').click();
  await expect(page.locator('[data-task="example-clarity"] .task-badge')).toHaveCount(0);
  await expect(download).not.toBeVisible();
  await review.getByRole('button', { name: 'History', exact: true }).click();
  await review.locator('button.undo').click();
  await expect(page.locator('[data-task="example-clarity"] .task-badge')).toHaveText('1');
  await page.reload();
  await expect(page.locator('[data-task="example-clarity"] .task-badge')).toHaveText('1');
  await openTask('example-math');
  await expect(review.locator('.change')).toHaveCount(mathBlocks);
  await review.locator('.change.current button.comment').click();
  const comment = page.getByRole('textbox', { name: 'Comment 1', exact: true });
  await comment.fill('Please explain how the box stays anchored after a page offset.');
  await page.reload();
  await expect(comment).toHaveValue('Please explain how the box stays anchored after a page offset.');
  await page.getByRole('button', { name: 'Send instructions', exact: true }).click();
  await expect(download).toBeVisible();
  await download.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(comment).toHaveValue('Please explain how the box stays anchored after a page offset.');
  await expect(page.locator('[data-task="example-math"] .task-badge')).toHaveText(String(mathChanges));
  await page.screenshot({ path: 'test-results/playground-diff.png' });
  await openTask('example-review');
  await expect(page.locator('.message.assistant')).toBeVisible();
  await page.getByRole('button', { name: 'AI suggestions', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'AI suggestion 1', exact: true })).toBeVisible();
  await page.getByRole('dialog', { name: 'AI suggestion 1', exact: true }).getByRole('button', { name: 'Keep on manuscript', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Kept on manuscript', exact: true })).toBeVisible();
  await page.screenshot({ path: 'test-results/playground-task.png' });
  const followup = page.getByRole('textbox', { name: 'Instructions for Codex', exact: true });
  await followup.fill('Show me a more concrete wording.');
  await followup.press('Enter');
  await expect(download).toBeVisible();
  await download.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(followup).toHaveValue('Show me a more concrete wording.');
  await openManuscript();
  await page.getByRole('button', { name: /^My notes(?: · .+)?$/ }).click();
  await expect(page.getByRole('complementary', { name: 'PDF note library' })).toBeVisible();
  await page.getByRole('button', { name: 'Close notes', exact: true }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await page.locator('.page[data-page-number="1"] canvas').first().waitFor();
  const pager = page.getByRole('textbox', { name: 'Page number', exact: true });
  for (const number of ['2', '1']) {
    await pager.fill(number); await pager.press('Enter');
    await expect(pager).toHaveValue(number);
    await expect.poll(() => page.locator(`.page[data-page-number="${number}"]`).evaluate(element => {
      const container = element.closest('.pdf-container');
      const paper = element.getBoundingClientRect(), viewport = container.getBoundingClientRect();
      return Math.abs(paper.top - viewport.top) < 24 || (container.scrollTop + container.clientHeight >= container.scrollHeight - 2 && paper.top >= viewport.top && paper.bottom <= viewport.bottom);
    })).toBe(true);
  }
  await expect(page.getByRole('region', { name: 'Demo', exact: true })).toBeVisible();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await expect(page.locator('.note-tag-stamp')).toBeHidden();
  await expect.poll(markersFit, { message: 'all note markers fit without overlapping' }).toBe(true);
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(page.locator('.note-tag-stamp')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('.note-tag-stamp')).toBeHidden();
  await expect.poll(markersFit, { message: 'note markers stay separated after rotation' }).toBe(true);
  await page.screenshot({ path: 'test-results/playground-mobile.png' });
  await openTask('example-clarity');
  await expect(review.locator('.change')).toHaveCount(2);
  await expect(review.locator('.dock button.comment')).toBeVisible();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: 'test-results/playground-mobile-diff.png' });
  await Promise.all([page.waitForEvent('load'), reset.click()]);
  await expect(page.getByRole('region', { name: 'PDF preview', exact: true })).toBeVisible();
  await expect(page.locator('iframe[title="LaTeX compiler"]')).toHaveCount(0);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await expect(input).toHaveValue('');
  await showSidebar();
  await expect(page.locator('.task-row')).toHaveCount(3);
  await expect(marks()).toHaveCount(0);
  await openTask('example-clarity');
  await expect(review.locator('.change[data-state="pending"]')).toHaveCount(2);
  await openTask('example-math');
  await expect(page.locator('.review-draft-note')).toHaveCount(0);
  await expect(review.locator('.change[data-state="pending"]')).toHaveCount(mathBlocks);
  await openManuscript();
  await checkCompiler();
  await showSidebar();
  await page.locator('.sidebar').getByRole('button', { name: /^Version Management/ }).click();
  const git = page.locator('.git-workspace');
  await expect(git.locator('.git-file')).toHaveCount(1);
  await expect.poll(toolbarLines).toBe('44');
  await expect(download).not.toBeVisible();
  await git.getByRole('button', { name: 'Stage main.tex', exact: true }).click();
  await expect(git.getByRole('group', { name: 'Staged changes', exact: true }).locator('.git-file')).toHaveCount(1);
  await git.getByRole('group', { name: 'Staged changes', exact: true }).getByRole('button', { name: 'main.tex', exact: true }).click();
  await expect(git.locator('.git-file-preview')).toContainText('Mark the PDF.');
  await page.screenshot({ path: 'test-results/demo-git-diff.png' });
  await git.getByRole('button', { name: 'Unstage main.tex', exact: true }).click();
  await git.locator('.git-detail-switcher').getByRole('button', { name: 'Version history', exact: true }).click();
  await expect(git.locator('.git-version-row')).toHaveCount(3);
  await expect(git.getByRole('region', { name: 'Commit graph', exact: true })).toBeVisible();
  await git.locator('.git-version-row').first().click();
  await git.locator('.git-version-file').filter({ hasText: 'main.tex' }).click();
  await expect(git.locator('.git-file-preview')).toContainText('The author decides.');
  await git.locator('.git-detail-switcher').getByRole('button', { name: 'Version history', exact: true }).click();
  await page.screenshot({ path: 'test-results/demo-git-history.png' });
  await git.getByRole('button', { name: 'Stage all changes', exact: true }).click();
  await git.getByRole('button', { name: 'Generate commit message', exact: true }).click();
  await expect(git.getByRole('textbox', { name: 'Commit message', exact: true })).toHaveValue('Polish the product tour and document the review workflow');
  await git.getByRole('button', { name: 'Commit', exact: true }).click();
  await expect(git.locator('.git-file')).toHaveCount(0);
  await expect(git.locator('.git-version-row')).toHaveCount(4);
  await git.getByRole('button', { name: 'Sync', exact: true }).click();
  await expect(git.getByRole('button', { name: 'Synced', exact: true })).toBeDisabled();
  await git.locator('.git-version-row').filter({ hasText: 'Add the annotation geometry and review equations' }).click();
  await git.getByRole('button', { name: 'Restore this version', exact: true }).click();
  const restore = page.getByRole('dialog', { name: 'Restore this version?', exact: true });
  await restore.getByRole('button', { name: 'Restore this version', exact: true }).click();
  await expect(restore).not.toBeVisible();
  await expect(git.locator('.git-version-row')).toHaveCount(5);
  await page.reload();
  await expect(git.locator('.git-version-row')).toHaveCount(5);
  await Promise.all([page.waitForEvent('load'), reset.click()]);
  await expect(input).toBeVisible();
  await expect(git).toHaveCount(0);
  await expect(page.locator('.compile-button[data-downloading="true"]')).toHaveCount(0);
  await expect(page.locator('progress.sr-only')).toHaveCount(0);
  await expect(page.locator('.manuscript-note[role="status"]')).toHaveCount(0);
  await expect(page.locator('.pdf-view .textLayer').first()).toContainText('Papilot brings');
  // Reset during an active background warmup clears the pill and progress semantics cleanly.
  await expect.poll(() => page.frame({ url: compilerUrl })?.evaluate(() => window.warmups)).toBe(1);
  await page.frame({ url: compilerUrl }).evaluate(() => window.warmup('download', 42));
  await expect(page.locator('.compile-button')).toContainText('42%');
  await expect(page.locator('progress.sr-only')).toHaveAttribute('value', '42');
  await Promise.all([page.waitForEvent('load'), reset.click()]);
  await expect(page.locator('.compile-button[data-downloading="true"]')).toHaveCount(0);
  await expect(page.locator('progress.sr-only')).toHaveCount(0);
  await page.locator('.sidebar').getByRole('button', { name: /^Version Management/ }).click();
  await expect(git.locator('.git-file')).toHaveCount(0);
  await expect(git.locator('.git-version-row')).toHaveCount(3);
  await openManuscript();
  // Reset while a build and a debounced editor draft are both pending.
  await page.locator('.repo-files-trigger').click();
  await page.locator('.repo-entry').filter({ hasText: 'main.tex' }).click();
  const source = page.locator('.source-panel .cm-content');
  await expect(source).toContainText('Papilot brings');
  await page.locator('.compile-button').click();
  await expect(page.locator('.compile-button')).toContainText('42%');
  await source.press('ControlOrMeta+Home');
  await page.keyboard.insertText('% Unsaved draft');
  await Promise.all([page.waitForEvent('load'), reset.click()]);
  await expect(page.locator('.pdf-view .textLayer').first()).toContainText('Papilot brings');
  await expect(page.locator('.compile-button[data-downloading="true"]')).toHaveCount(0);
  await expect(page.locator('.manuscript-note[role="status"]')).toHaveCount(0);
  assert.deepEqual(await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('playground:papilot:source-draft:playground-paper:'))), []);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(banner).toBeVisible();
  await expect(reset).toBeInViewport();
  await expect(page.locator('.sidebar')).toBeHidden();
  assert.ok(await banner.getByRole('link', { name: 'Download Papilot', exact: true }).evaluate(element => element.getBoundingClientRect().right <= innerWidth));
  await page.screenshot({ path: 'test-results/demo-banner-mobile.png', animations: 'disabled' });
  const beforeDismiss = await page.locator('.app-shell').evaluate(element => element.getBoundingClientRect().height);
  await banner.getByRole('button', { name: 'Dismiss demo notice', exact: true }).click();
  await expect(banner).toHaveCount(0);
  await expect.poll(() => page.locator('.app-shell').evaluate(element => element.getBoundingClientRect().height)).toBeGreaterThan(beforeDismiss + 30);
  await page.reload();
  await expect(banner).toHaveCount(0);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await expect(page.locator('.panel-layout')).not.toHaveClass(/is-single/);
  await input.fill('Run my own custom task');
  await expect(input).toHaveValue('Run my own custom task');
  await page.getByRole('button', { name: 'Start task', exact: true }).click();
  await expect(download).toBeVisible();
  await download.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(input).toHaveValue('Run my own custom task');
  // Narrow mobile navigation must never overflow with long translations, a selected-note badge, and the 100% pill.
  {
    const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'fr-FR' });
    mobile.on('request', request => { if (new URL(request.url()).pathname.includes('/api/')) apiRequests.push(request.url()); });
    const tab = await mobile.newPage();
    tab.on('pageerror', error => errors.push(error.message));
    tab.on('response', response => { if (response.status() >= 400) failed.push(`${response.status()} ${response.url()}`); });
    await mockCompiler(tab);
    await tab.goto(origin + '/demo');
    await expect(tab.locator('.view-selector')).toContainText('Nouvelle tâche');
    await tab.locator('.note-tag[data-note="note-quick"]').click();
    await tab.locator('.note-send').click();
    await expect(tab.locator('.view-selector .view-count')).toBeVisible();
    await tab.locator('.compile-button').click();
    await expect.poll(() => tab.frame({ url: compilerUrl })?.evaluate(() => Boolean(window.request))).toBe(true);
    await tab.frame({ url: compilerUrl }).evaluate(() => jobs.get(request.id).progress('download', 100));
    await expect(tab.locator('.compile-button')).toContainText('100%');
    await expect(tab.locator('progress.sr-only')).toHaveAttribute('value', '100');
    for (const width of [360, 375, 390]) {
      await tab.setViewportSize({ width, height: 844 });
      const fits = await tab.evaluate(() => {
        const nav = document.querySelector('.workspace-navigation');
        const selector = nav.querySelector('.view-selector').getBoundingClientRect();
        const badge = nav.querySelector('.view-count').getBoundingClientRect();
        const pill = nav.querySelector('.compile-button-pill').getBoundingClientRect();
        const end = nav.querySelector('.workspace-nav-end').getBoundingClientRect();
        return {
          docFits: document.documentElement.scrollWidth <= innerWidth,
          navFits: nav.scrollWidth <= nav.clientWidth,
          pillFits: pill.left >= selector.right - 0.5 && pill.right <= end.right + 0.5 && end.right <= innerWidth + 0.5,
          badgeVisible: badge.width > 0 && badge.right <= selector.right + 0.5,
        };
      });
      assert.deepEqual(fits, { docFits: true, navFits: true, pillFits: true, badgeVisible: true }, `fr ${width}px mobile navigation fits with 100% pill`);
      if (width === 360) await tab.screenshot({ path: 'test-results/playground-mobile-fr-pill-360.png' });
    }
    await mobile.close();
  }
  // A review iframe must use the same tab-local state as its parent, even when
  // durable storage is denied or has no space. Remounting it preserves decisions.
  for (const failure of ['blocked', 'full']) {
    const temporary = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'en-US' });
    await temporary.addInitScript(failure => {
      for (const method of failure === 'blocked' ? ['getItem', 'setItem', 'removeItem'] : ['setItem']) {
        Storage.prototype[method] = () => { throw new DOMException('Storage unavailable', failure === 'blocked' ? 'SecurityError' : 'QuotaExceededError'); };
      }
    }, failure);
    temporary.on('request', request => { if (new URL(request.url()).pathname.includes('/api/')) apiRequests.push(request.url()); });
    const tab = await temporary.newPage();
    tab.on('pageerror', error => errors.push(error.message));
    tab.on('response', response => { if (response.status() >= 400) failed.push(`${response.status()} ${response.url()}`); });
    await mockCompiler(tab);
    await tab.goto(origin + '/demo');
    await tab.locator('.compile-button').click();
    await expect(tab.locator('.compile-button')).toContainText('42%');
    await tab.frame({ url: compilerUrl }).evaluate(pdf => jobs.get(request.id).finish({ pdf, log: 'Success' }), pdf);
    await expect(tab.locator('.compile-button')).toHaveAttribute('data-state', 'ready');
    await expect(tab.locator('.pdf-view .textLayer').first()).toContainText('Mark the PDF.');
    const clarity = tab.locator('[data-task="example-clarity"]');
    const comparison = tab.frameLocator('iframe.review-frame');
    await clarity.locator('.task-link').click();
    await expect(comparison.locator('.change')).toHaveCount(2);
    await comparison.locator('.change.current button.accept').click();
    await expect(clarity.locator('.task-badge')).toHaveText('1');
    await tab.locator('[data-task="example-math"] .task-link').click();
    await expect(comparison.locator('.change')).toHaveCount(mathBlocks);
    await clarity.locator('.task-link').click();
    await expect(comparison.locator('.reviewed-change')).toHaveCount(1);
    await expect(comparison.locator('.bar .history')).toHaveCount(0);
    await comparison.locator('#paper').focus();
    await tab.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
    await expect(clarity.locator('.task-badge')).toHaveText('2');
    await temporary.close();
  }
  assert.deepEqual(apiRequests, [], 'static playground must never contact /api');
  assert.deepEqual(failed, [], 'all static assets resolve under /demo/');
  assert.deepEqual(errors, []);
  console.log('PASS: lazy browser compilation, SyncTeX, problems, recovery, precise notes, prepared tasks and note-to-diff links, review decisions, model controls, local Git diff/stage/commit/sync/restore/history, demo reset, dismissible banner, download gates, mobile layout and zero API requests.');
} catch (error) {
  await page.screenshot({ path: 'test-results/playground-failure.png' });
  const changes = await page.frameLocator('iframe.review-frame').locator('.change').evaluateAll(elements => elements.map(el => ({ data: { ...el.dataset }, classes: el.className, round: el.ownerDocument.documentElement.dataset.papilotRound }))).catch(() => []);
  console.error(JSON.stringify({ errors, failed, apiRequests, changes }));
  throw error;
} finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
