// Context-aware LaTeX code completion in the CodeMirror source editor:
// verifies \cite{, \ref{ (including live unsaved labels), \begin{ (inserting
// matching \end{env}, including nested same-name environments), command
// acceptance retriggering argument popups (\cit + Tab, \beg + Enter),
// backslash parity (\\cite{ and \\begin{ never trigger), no-spam on prose,
// skipping completions fetch for Markdown files, Escape dismissing the popup
// before closing a clean source panel, light/dark styling, and pop-out windows.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chromium, expect } from './playwright.mjs';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-source-completions-'));
process.env.PAPILOT_DATA = path.join(temp, 'data');
delete process.env.PAPILOT_DESKTOP;
const [{ Store }, { Workspace }, { Manuscripts }, { buildApp, gitQueue }, { Updates }, { AGENT_IDS }] = await Promise.all([
  import('../src/server/store.ts'), import('../src/server/workspace.ts'), import('../src/server/manuscript.ts'),
  import('../src/server/app.ts'), import('../src/server/updates.ts'), import('../src/shared.ts'),
]);
class InertAgent extends EventEmitter { ready = false; close() {} }
const root = path.join(temp, 'paper');
const intro = path.join(root, 'sections/intro.tex');
const method = path.join(root, 'sections/method.tex');
const notes = path.join(root, 'notes.md');
const git = (...args) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();

fs.mkdirSync(path.join(root, 'sections'), { recursive: true });
fs.mkdirSync(path.join(root, 'figures'), { recursive: true });
fs.writeFileSync(
  path.join(root, 'main.tex'),
  [
    '\\documentclass{article}',
    '\\newcommand{\\myScore}[1]{\\mathbf{#1}}',
    '\\begin{document}',
    '\\input{sections/method.tex}',
    '\\includegraphics{figures/plot.png}',
    '\\cite{vasbad}',
    '\\end{document}',
    '',
  ].join('\n'),
);
fs.writeFileSync(
  intro,
  '\\section{Introduction}\\label{sec:intro}\nPelicans glide over calm water.\n\n',
);
fs.writeFileSync(
  method,
  '\\section{Method}\\label{sec:method}\nSee \\cite{} for details.\n',
);
fs.writeFileSync(
  notes,
  '# Draft Notes\nSome markdown notes.\n',
);
fs.writeFileSync(
  path.join(root, 'refs.bib'),
  [
    '@inproceedings{vaswani2017,',
    '  author = {Ashish Vaswani and Noam Shazeer and Niki Parmar},',
    '  title = {{Attention Is All You Need}},',
    '  year = {2017}',
    '}',
    '@inproceedings{devlin2019,',
    '  author = {Jacob Devlin and Ming-Wei Chang and Kenton Lee},',
    '  title = {{BERT}: Pre-training of Deep Bidirectional Transformers},',
    '  year = {2019}',
    '}',
  ].join('\n') + '\n',
);
fs.writeFileSync(
  path.join(root, 'figures/arch.pdf'),
  Buffer.from('%PDF-1.4\n%%EOF\n'),
);
fs.writeFileSync(
  path.join(root, 'figures/plot.png'),
  Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'),
);
git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost');
git('add', '.'); git('commit', '-qm', 'Paper');

fs.mkdirSync(process.env.PAPILOT_DATA, { recursive: true });
const store = new Store(path.join(process.env.PAPILOT_DATA, 'state.sqlite3')), manuscripts = new Manuscripts();
const noReview = async () => { throw new Error('No review engine in this check'); };
const workspace = new Workspace(store, new InertAgent(), noReview, Object.fromEntries(AGENT_IDS.filter(id => id !== 'codex').map(id => [id, new InertAgent()])));
store.saveProject({ id: 'paper', name: 'Pelican paper', path: root, createdAt: Date.now() });
const listener = { kind: 'local', port: 0, publicOrigin: '', owner: '' };
const updates = new Updates({ root: process.cwd(), data: process.env.PAPILOT_DATA, version: '0.17.2', port: 0, supported: false, busy: () => false, shutdown() {}, latest: async () => '0.17.2' });
const server = await buildApp({ precompileIdleMs: 600_000, store, workspace, manuscripts, listener, csrf: 'source-completions-test', serialGit: gitQueue(), dist: path.resolve('dist'), version: '0.17.2', connectReview: noReview, updates });
await server.listen({ host: '127.0.0.1', port: 0 }); listener.port = server.server.address().port;
const origin = `http://127.0.0.1:${listener.port}`;
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1280, height: 900 } });
const page = await context.newPage();
page.setDefaultTimeout(20000);
const errors = [];
let completionsRequests = 0;
const watch = target => {
  target.on('pageerror', error => errors.push(error.message));
  target.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
};
watch(page);
page.on('request', req => {
  if (new URL(req.url()).pathname === '/api/projects/paper/manuscript/completions') completionsRequests++;
});
page.on('response', response => { if (response.status() >= 500) errors.push(`${response.status()} ${response.url()}`); });
fs.mkdirSync('test-results', { recursive: true });
const shot = name => page.screenshot({ path: `test-results/source-completions-${name}.png` });
const editorText = field => field.evaluate(content => [...content.querySelectorAll('.cm-line')].map(line => line.textContent).join('\n'));
let popup;

try {
  await page.addInitScript(() => { localStorage.setItem('papilot:project', 'paper'); localStorage.setItem('papilot:language', 'en'); });
  await page.goto(origin);

  const fileMenu = page.locator('.sidebar').getByRole('button', { name: /^Files/ });
  const files = page.getByRole('list', { name: 'Repository files' });
  const panel = page.locator('.source-panel');
  const field = panel.getByRole('textbox', { name: 'Edit source' });
  const tooltip = page.locator('.cm-tooltip-autocomplete');
  const tabs = page.getByRole('tablist', { name: 'Side panels' });

  // 0. Opening a Markdown file must NOT fire GET /manuscript/completions.
  await fileMenu.click();
  await files.getByRole('button', { name: 'notes.md', exact: true }).click();
  await expect(field).toContainText('Draft Notes');
  await page.waitForTimeout(250);
  assert.equal(completionsRequests, 0, 'Markdown file does not trigger manuscript/completions fetch');

  // Now open a LaTeX file: completions fetch runs once.
  const completionsLoaded = page.waitForResponse(res => res.status() === 200 && new URL(res.url()).pathname === '/api/projects/paper/manuscript/completions');
  await fileMenu.click();
  await files.getByRole('button', { name: 'sections', exact: true }).click();
  await files.getByRole('button', { name: 'intro.tex', exact: true }).click();
  await completionsLoaded;
  await expect(field).toContainText('Pelicans glide');

  // 1. Plain English prose and escaped line-break commands (\\cite{, \\begin{) must never trigger completions.
  await field.click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('Plain prose without markup.');
  await page.waitForTimeout(200);
  await expect(tooltip).toHaveCount(0);

  await page.keyboard.press('Enter');
  await page.keyboard.type('Line\\\\cite{');
  await page.waitForTimeout(200);
  await expect(tooltip).toHaveCount(0);

  await page.keyboard.press('Enter');
  await page.keyboard.type('Line\\\\begin{');
  await page.waitForTimeout(200);
  await expect(tooltip).toHaveCount(0);

  // 2. Accepting \cit via Tab inserts \cite{|} and immediately opens citation suggestions.
  await page.keyboard.press('Enter');
  await page.keyboard.type('\\cit');
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText('\\cite');
  await page.waitForTimeout(100);
  await page.keyboard.press('Tab');
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText('vaswani2017');
  await expect(tooltip).toContainText('2017 · Attention Is All You Need');
  await expect(tooltip).toContainText('devlin2019');
  await shot('cite-light');

  await page.emulateMedia({ colorScheme: 'dark' });
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
  await expect(tooltip).toBeVisible();
  await shot('cite-dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('light');

  // Filter & accept \cite{vaswani2017}.
  await page.keyboard.type('vas');
  await expect(tooltip.locator('li[role="option"]')).toHaveCount(1);
  await page.waitForTimeout(100);
  await page.keyboard.press('Enter');
  await expect(tooltip).toHaveCount(0);
  await expect.poll(() => editorText(field)).toContain('\\cite{vaswani2017}');

  // 3. \ref{ merges live unsaved labels from current buffer with labels from other files.
  await page.keyboard.press('End');
  await page.keyboard.type('\\label{sec:live}');
  await page.keyboard.press('Enter');
  await page.keyboard.type('\\ref{');
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText('sec:live');
  await expect(tooltip).toContainText('sec:method');
  await expect(tooltip).toContainText('sections/method.tex');
  await page.keyboard.type('met');
  await expect(tooltip.locator('li[role="option"]')).toHaveCount(1);
  await page.waitForTimeout(100);
  await page.keyboard.press('Enter');
  await expect(tooltip).toHaveCount(0);
  await expect.poll(() => editorText(field)).toContain('\\ref{sec:method');

  // 4. Accepting \beg via Enter inserts \begin{|} and immediately opens environment suggestions,
  //    and nested same-name environments (inner itemize inside outer itemize) each get their own \end{itemize}.
  await page.keyboard.type('}');
  await page.keyboard.press('Enter');
  await page.keyboard.type('\\beg');
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText('\\begin');
  await page.waitForTimeout(100);
  await page.keyboard.press('Enter');
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText('figure');
  await page.keyboard.type('itemiz');
  await expect(tooltip).toContainText('itemize');
  await page.waitForTimeout(100);
  await page.keyboard.press('Enter');
  await expect(tooltip).toHaveCount(0);
  await page.keyboard.type('\\item outer');
  await page.keyboard.press('Enter');
  await page.keyboard.type('\\begin{itemiz');
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText('itemize');
  await page.waitForTimeout(100);
  await page.keyboard.press('Enter');
  await expect(tooltip).toHaveCount(0);
  await page.keyboard.type('\\item inner');
  await expect.poll(() => editorText(field)).toContain(
    '\\begin{itemize}\n  \\item outer\n  \\begin{itemize}\n    \\item inner\n  \\end{itemize}\n\\end{itemize}',
  );

  // 5. Pop-out window: completions appear and Escape dismisses the popup without closing.
  const popOut = tabs.getByRole('button', { name: 'Open in a new window', exact: true });
  [popup] = await Promise.all([page.waitForEvent('popup'), popOut.click()]);
  watch(popup);
  await popup.setViewportSize({ width: 820, height: 700 });
  const outField = popup.getByRole('textbox', { name: 'Edit source' });
  const outTooltip = popup.locator('.cm-tooltip-autocomplete');
  await expect(outField).toContainText('\\end{itemize}');
  await outField.click();
  await popup.keyboard.press('ControlOrMeta+End');
  await popup.keyboard.press('Enter');
  await popup.keyboard.type('\\cite{');
  await expect(outTooltip).toBeVisible();
  await expect(outTooltip).toContainText('vaswani2017');
  await popup.screenshot({ path: 'test-results/source-completions-popout.png' });
  await popup.keyboard.press('Escape');
  await expect(outTooltip).toHaveCount(0);
  assert.equal(popup.isClosed(), false);
  await popup.locator('.popout-source-header').getByRole('button', { name: 'Move back to the main window' }).click();
  await expect.poll(() => popup.isClosed()).toBe(true);

  // 6. Mid-token completion filtering & full-token replacement in real CodeMirror:
  //    prefix before cursor filters options while accepting replaces the full token suffix.
  await fileMenu.click();
  await files.getByRole('button', { name: 'main.tex', exact: true }).click();
  await expect(field).toContainText('\\includegraphics{figures/plot.png}');

  const moveCursorToLineOffset = async (lineText, offset) => {
    await field.locator('.cm-line', { hasText: lineText }).click();
    await page.keyboard.press('Home');
    for (let i = 0; i < offset; i++) await page.keyboard.press('ArrowRight');
  };

  // 6a. \includegraphics{fig|ures/plot.png} offers BOTH figures/plot.png and figures/arch.pdf.
  await moveCursorToLineOffset('\\includegraphics{figures/plot.png}', '\\includegraphics{fig'.length);
  await page.keyboard.press('Control+Space');
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText('figures/plot.png');
  await expect(tooltip).toContainText('figures/arch.pdf');
  await page.waitForTimeout(100);
  await tooltip.locator('li[role="option"]', { hasText: 'figures/arch.pdf' }).click();
  await expect(tooltip).toHaveCount(0);
  await expect.poll(() => editorText(field)).toContain('\\includegraphics{figures/arch.pdf}');
  assert.ok(!(await editorText(field)).includes('plot.png'), 'mid-token figure replacement leaves no trailing suffix');

  // 6b. \input{sec|tions/method.tex} still offers sections/intro.tex and replaces the full path.
  await moveCursorToLineOffset('\\input{sections/method.tex}', '\\input{sec'.length);
  await page.keyboard.press('Control+Space');
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText('sections/intro.tex');
  await page.waitForTimeout(100);
  await tooltip.locator('li[role="option"]', { hasText: 'sections/intro.tex' }).click();
  await expect(tooltip).toHaveCount(0);
  await expect.poll(() => editorText(field)).toContain('\\input{sections/intro.tex}');
  assert.ok(!(await editorText(field)).includes('method.tex'), 'mid-token input replacement leaves no trailing suffix');

  // 6c. \cite{vas|bad} still offers vaswani2017 and produces \cite{vaswani2017} with no leftover "bad".
  await moveCursorToLineOffset('\\cite{vasbad}', '\\cite{vas'.length);
  await page.keyboard.press('Control+Space');
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText('vaswani2017');
  await page.waitForTimeout(100);
  await page.keyboard.press('Enter');
  await expect(tooltip).toHaveCount(0);
  await expect.poll(() => editorText(field)).toContain('\\cite{vaswani2017}');
  assert.ok(!(await editorText(field)).includes('bad'), 'mid-token citation replacement leaves no leftover suffix');

  // 7. On a CLEAN file (unsaved === false), Escape first closes an open completion
  // popup WITHOUT closing the source panel; a second Escape closes the panel.
  await fileMenu.click();
  await files.getByRole('button', { name: 'method.tex', exact: true }).click();
  await expect(field).toContainText('See \\cite{} for details.');
  await expect(tabs.locator('.panel-tab-close[data-dirty]')).toHaveCount(0);
  await field.locator('.cm-line', { hasText: 'See \\cite{}' }).click();
  await page.keyboard.press('Home');
  for (let i = 0; i < 'See \\cite{'.length; i++) await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Control+Space');
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText('vaswani2017');
  await page.keyboard.press('Escape');
  await expect(tooltip).toHaveCount(0);
  await expect(panel, 'Escape dismisses autocomplete popup without closing clean source panel').toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel, 'a second Escape closes the clean source panel').toHaveCount(0);

  assert.deepEqual(errors, []);
  console.log('PASS: source editor LaTeX completions trigger on \\cit+Tab, \\beg+Enter, nested same-name environments, \\ref{, ignore \\\\cite{/\\\\begin{ and prose, skip completions fetch for Markdown, work in pop-out windows, and Escape dismisses the popup before closing the panel');
} catch (error) {
  if (errors.length) console.error('Page errors:', errors);
  await shot('failure').catch(() => {});
  if (popup && !popup.isClosed()) await popup.screenshot({ path: 'test-results/source-completions-failure-popout.png' }).catch(() => {});
  throw error;
} finally {
  await browser?.close();
  await server?.close();
  updates?.close();
  workspace?.close();
  store?.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
