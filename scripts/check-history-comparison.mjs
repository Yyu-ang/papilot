// Compare a saved commit with a real, dirty LaTeX manuscript from the Git
// screen, then send a native PDF note to the new-task composer.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, expect } from './playwright.mjs';
import { dragPdfText } from './pdf-selection-fixture.mjs';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-history-pdf-'));
process.env.PAPILOT_DATA = path.join(temp, 'data');
delete process.env.PAPILOT_DESKTOP;
const [{ Store }, { Workspace }, { Manuscripts }, { buildApp, gitQueue }, { AGENT_IDS }] = await Promise.all([
  import('../src/server/store.ts'), import('../src/server/workspace.ts'), import('../src/server/manuscript.ts'),
  import('../src/server/app.ts'), import('../src/shared.ts'),
]);
class InertAgent extends EventEmitter { ready = false; close() {} }
const root = path.join(temp, 'paper'), main = path.join(root, 'main.tex'), observations = path.join(root, 'observations.tex');
fs.mkdirSync(root); fs.mkdirSync(process.env.PAPILOT_DATA);
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const source = text => '\\documentclass[12pt]{article}\n\\usepackage[margin=1in]{geometry}\n\\begin{document}\n\\section*{Coastal bird survey}\n' + text + '\n\\end{document}\n';
const shared = '\n\nIndependent teams used the same observation protocol on all surveys.\n\n';
fs.writeFileSync(main, source('We studied gulls in spring.' + shared + 'Only the northern sites were surveyed.'));
git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost');
git('add', '.'); git('commit', '-qm', 'Spring survey');
const version = git('rev-parse', 'HEAD');
fs.writeFileSync(main, source('Preliminary staged text.')); git('add', 'main.tex');
fs.writeFileSync(main, source('We studied herons in spring.' + shared + '\\input{observations}'));
fs.writeFileSync(observations, 'We surveyed estuaries along both coasts.\n');
const index = git('write-tree'), status = git('status', '--porcelain'), manuscript = fs.readFileSync(main, 'utf8');

const store = new Store(':memory:'), manuscripts = new Manuscripts();
const workspace = new Workspace(store, new InertAgent(), async () => { throw new Error('Unexpected task review'); },
  Object.fromEntries(AGENT_IDS.filter(id => id !== 'codex').map(id => [id, new InertAgent()])));
store.saveProject({ id: 'paper', name: 'Coastal bird survey', path: root, createdAt: 1 });
const listener = { kind: 'local', port: 0, publicOrigin: '', owner: '' };
const server = await buildApp({ precompileIdleMs: 600_000, store, workspace, manuscripts, listener, csrf: 'history-check', serialGit: gitQueue(), dist: path.resolve('dist'), version: 'test' });
server.addHook('preHandler', (request, reply, done) => {
  done();
  // Deliver the transport's close event while the route is awaiting Git.
  if (request.headers['x-fixture-disconnect']) reply.raw.emit('close');
});
await server.listen({ host: '127.0.0.1', port: 0 }); listener.port = server.server.address().port;
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
const page = await context.newPage();
const errors = []; page.on('pageerror', error => errors.push(error.message));
fs.mkdirSync('test-results', { recursive: true });
const shot = name => page.screenshot({ path: 'test-results/history-comparison-' + name + '.png', animations: 'disabled' });
try {
  const compareUrl = 'http://127.0.0.1:' + listener.port + '/api/projects/paper/git/history/' + version + '/compare';
  const disconnected = await fetch(compareUrl, { method: 'POST', headers: { 'x-papilot-token': 'history-check', 'x-fixture-disconnect': '1' } });
  assert.match((await disconnected.json()).error || '', /aborted/i);
  // Disconnect a real client after both LaTeX builds, when the PDF worker starts.
  const controller = new AbortController();
  const started = once(process, 'worker', { signal: AbortSignal.timeout(60000) });
  const pending = fetch(compareUrl, { method: 'POST', headers: { 'x-papilot-token': 'history-check' }, signal: controller.signal });
  const [abandonedWorker] = await Promise.race([started, pending.then(response => { throw new Error('Unexpected early response: ' + response.status); })]);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await page.addInitScript(() => { localStorage.setItem('papilot:project', 'paper'); localStorage.setItem('papilot:page', 'git'); localStorage.setItem('papilot:language', 'en'); });
  await page.goto('http://127.0.0.1:' + listener.port);
  await page.locator('.git-detail-switcher').getByRole('button', { name: 'Version history', exact: true }).click();
  await page.getByRole('button', { name: /Spring survey/ }).click();
  const open = page.getByRole('button', { name: 'Compare with current draft', exact: true });
  const response = page.waitForResponse(r => r.url().endsWith('/compare') && r.request().method() === 'POST');
  await open.click();
  const result = await response;
  assert.equal(result.status(), 200, await result.text());
  const compared = await result.json(), dialog = page.locator('dialog.history-comparison');
  assert.equal(abandonedWorker.threadId, -1, 'the disconnected request released its worker before the new comparison finished');
  const past = dialog.getByRole('region', { name: 'Saved version' }), current = dialog.getByRole('region', { name: 'Current draft' });
  const word = (side, text) => side.locator('.textLayer span').filter({ hasText: text }).first();
  await expect(word(past, 'gulls')).toBeVisible({ timeout: 60000 });
  await expect(word(current, 'herons')).toBeVisible();
  await expect(word(current, 'estuaries')).toBeVisible();
  await expect(current.locator('.textLayer')).not.toContainText('Preliminary');
  await expect(past.locator('.history-pdf-mark').first()).toBeVisible();
  await expect(current.locator('.history-pdf-mark').first()).toBeVisible();
  await expect(past.getByRole('toolbar', { name: 'Marking tools' })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Next difference' }).click();
  await expect(dialog.getByRole('status').filter({ hasText: /^Difference 2 of/ })).toBeVisible();
  await dialog.getByRole('button', { name: 'Previous difference' }).click();
  await shot('desktop');

  await current.getByRole('button', { name: 'Magic pen', exact: true }).click();
  await dragPdfText(page, word(current, 'herons'));
  const wheel = dialog.getByRole('menu', { name: 'Quick notes' });
  await wheel.getByRole('menuitem', { name: 'Write a note instead' }).click();
  const card = dialog.getByRole('dialog', { name: /^PDF note/ });
  const comment = 'Specify the heron species.';
  await card.getByRole('textbox').fill(comment);
  await card.getByRole('textbox').press('Enter');
  await expect.poll(() => store.annotations('paper')[0]?.source?.file).toBe('main.tex');
  const note = store.annotations('paper')[0];
  assert.equal(note.key, compared.currentKey); assert.equal(note.document, 'main.tex'); assert.equal(note.comment, comment);
  assert.match(note.quote, /herons/);
  await current.locator('.note-tag').first().click();
  await expect(card).toContainText(comment);
  const annotationShot = name => page.screenshot({ path: 'test-results/' + name, clip: { x: 0, y: 0, width: 1440, height: 610 }, animations: 'disabled' });
  await annotationShot('history-comparison-annotation.png');
  // A language change in another tab keeps the current selection and note open.
  const settings = await context.newPage();
  await settings.goto(page.url());
  const setLanguage = value => settings.evaluate(language => localStorage.setItem('papilot:language', language), value);
  await setLanguage('zh-Hans');
  await expect(dialog.getByRole('heading', { name: '与当前稿对比' })).toBeVisible();
  await expect(dialog.getByRole('region', { name: '当前稿' })).toContainText(comment);
  await annotationShot('history-comparison-annotation.zh-CN.png');
  await setLanguage('en');
  await expect(dialog.getByRole('heading', { name: 'Compare with current draft' })).toBeVisible();
  await settings.close();
  await page.keyboard.press('Escape');
  await current.getByRole('button', { name: 'Select', exact: true }).click();
  assert.equal(git('rev-parse', 'HEAD'), version); assert.equal(git('write-tree'), index);
  assert.equal(git('status', '--porcelain'), status); assert.equal(fs.readFileSync(main, 'utf8'), manuscript);

  await page.setViewportSize({ width: 390, height: 844 }); await page.emulateMedia({ colorScheme: 'dark' });
  await dialog.getByRole('button', { name: 'Saved version', exact: true }).click();
  await expect(past).toBeVisible(); await expect(current).toBeHidden();
  await dialog.getByRole('button', { name: 'Current draft', exact: true }).click();
  await expect(word(current, 'herons')).toBeVisible();
  await shot('mobile');
  await page.setViewportSize({ width: 1440, height: 900 });

  // An external edit between selecting the passage and saving cannot attach a
  // comment to old coordinates. Trigger it at the application's real POST.
  const second = 'Check the estuary counts.';
  await dragPdfText(page, word(current, 'estuaries'));
  await current.getByRole('button', { name: 'Add note', exact: true }).click();
  await card.getByRole('textbox').fill(second);
  await page.route('**/api/projects/paper/annotations', async route => {
    fs.appendFileSync(observations, 'A later field observation.\n');
    await route.continue();
  }, { times: 1 });
  const refusal = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/annotations'));
  await card.getByRole('textbox').press('Enter');
  assert.equal((await refusal).status(), 409); assert.equal(store.annotations('paper').length, 1);
  await dialog.getByRole('button', { name: 'Refresh comparison', exact: true }).first().click();
  await expect(word(current, 'later')).toBeVisible({ timeout: 60000 });
  await expect(dialog.locator('.history-pdf-warning')).toHaveCount(0);
  await expect(dialog.getByLabel('Unsaved annotation')).toHaveValue(second);
  await dialog.getByRole('button', { name: 'Close', exact: true }).first().click();
  await expect(dialog.getByRole('button', { name: 'Discard and close', exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await dragPdfText(page, word(current, 'estuaries'));
  await current.getByRole('button', { name: 'Add note', exact: true }).click();
  await expect(card.getByRole('textbox')).toHaveValue(second);
  await card.getByRole('textbox').press('Enter');
  await expect.poll(() => store.annotations('paper').filter(n => n.comment === second).length).toBe(1);

  // A manual recompile replaces the current PDF even if the tree is identical.
  const endpoint = 'http://127.0.0.1:' + listener.port + '/api/projects/paper/manuscript';
  const prior = (await (await page.request.get(endpoint)).json()).build;
  const force = await page.request.post(endpoint, { headers: { 'x-papilot-token': 'history-check' }, data: {} });
  assert.equal(force.status(), 200);
  await expect.poll(async () => {
    const { build } = await (await page.request.get(endpoint)).json();
    return build.status === 'ready' && build.tree === prior.tree && build.key !== prior.key;
  }, { timeout: 60000 }).toBe(true);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(dialog.getByText(/The current draft has changed/)).toBeVisible({ timeout: 20000 });
  await dragPdfText(page, word(current, 'herons'));
  await expect(current.getByRole('button', { name: 'Add note', exact: true })).toHaveCount(0);

  // Recovered TeX errors surface a per-side warning on the affected PDF only.
  fs.appendFileSync(observations, '\\undefinedhistorymacro\n');
  await dialog.getByRole('button', { name: 'Refresh comparison', exact: true }).first().click();
  await expect(current.locator('.history-pdf-warning')).toBeVisible({ timeout: 60000 });
  await expect(past.locator('.history-pdf-warning')).toHaveCount(0);
  fs.writeFileSync(observations, 'We surveyed estuaries along both coasts.\nA later field observation.\n');

  await dialog.getByRole('button', { name: 'Close', exact: true }).first().click();
  await expect(open).toBeFocused();
  await page.locator('.manuscript-link').click();
  await page.getByRole('button', { name: /^My notes(?: · .+)?$/ }).click();
  const library = page.getByRole('complementary', { name: 'PDF note library' });
  await expect(library).toContainText(comment);
  const include = library.getByRole('button', { name: 'Include note 1 in this task' });
  await expect(include).toHaveAttribute('aria-pressed', 'true');
  await include.click(); await expect(include).toHaveAttribute('aria-pressed', 'false');
  await include.click(); await expect(include).toHaveAttribute('aria-pressed', 'true');
  assert.deepEqual(errors, []);
  console.log('PASS: comparison cancellation and refresh, actual historical and uncommitted PDFs, highlights, manuscript note and task selection, stale protection, Git isolation, desktop and mobile');
} catch (error) {
  await shot('failure').catch(() => {}); throw error;
} finally {
  await browser.close(); await server.close(); await manuscripts.stop(); workspace.close(); store.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
