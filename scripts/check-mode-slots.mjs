// Regression for issue #101: all four mode slots (PDF, HTML, PDF comparison,
// HTML comparison) render from first paint in fixed positions. HTML starts as
// a disabled loading slot and settles into enabled or unavailable without
// shifting the bar. Screenshots go to test-results/issue-101/.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';
import { readyRequirements } from './required-tools-fixture.mjs';

fs.mkdirSync('test-results/issue-101', { recursive: true });
const output = path.resolve('test-results/issue-101');
const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const origin = `http://127.0.0.1:${server.server.address().port}`;
const report = { checks: [], errors: [], screenshots: [], boxes: {} };
let browser;

const screenshot = async (page, name) => {
  const file = path.join(output, `${name}.png`);
  await page.screenshot({ path: file, animations: 'disabled' });
  report.screenshots.push(file);
};
const check = (label, detail = '') => {
  report.checks.push({ label, detail });
  console.log(`ok - ${label}${detail ? ` (${detail})` : ''}`);
};

const project = { id: 'paper', name: 'Example paper', path: '/tmp/paper', createdAt: 1 };
const runtime = { connected: true, authenticated: true, account: null, error: null,
  models: [{ id: 'model', name: 'Model', isDefault: true, efforts: ['high'], defaultEffort: 'high' }] };
const state = { version: 'test', csrf: 'fixture', projects: [project], tasks: [], requests: [], runtime };
const git = { branch: 'main', upstream: null, ahead: 0, behind: 0, head: { hash: 'abc1234', subject: 'Initial', date: 1 }, files: [] };
const pdfFixture = fs.readFileSync('tests/fixtures/outline.pdf');
const wordsFixture = JSON.parse(fs.readFileSync('tests/fixtures/outline-words.json', 'utf8'));
let manuscript;
const reset = (document) => {
  const build = { status: 'ready', key: 'pdf-1', current: true, tree: 'tree-1', builtAt: 1, pages: [[612, 792]] };
  if (document) build.document = document;
  manuscript = { annotations: [], git, build, ...(document ? { document } : {}) };
};

const handleApi = async route => {
  const request = route.request();
  const url = new URL(request.url());
  const pathname = url.pathname;
  const json = data => route.fulfill({ json: data });
  if (pathname === '/api/runtime/requirements') return json(readyRequirements);
  if (pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
  if (pathname === '/api/state') return json(state);
  if (pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
  if (pathname === '/api/updates') return json({ currentVersion: 'test', latestVersion: 'test', phase: 'idle', checkedAt: 1, error: null, canUpdate: false });
  if (pathname === '/api/indirect-changes') return json({ indirectChanges: false });
  if (pathname === '/api/note-alternatives') return json({ noteAlternatives: true, noteAlternativeRange: 'few' });
  if (pathname === '/api/quick-notes') return json({ quickNotes: null });
  if (pathname === '/api/quick-model') return json({ choice: null });
  if (pathname === '/api/workspace-default') return json({ configured: null, path: '/tmp/workspaces' });
  if (pathname === '/api/predict') return json({ ok: true });
  if (pathname.endsWith('/skills')) return json({ skills: [] });
  if (pathname.endsWith('/items')) return json({ items: [] });
  if (pathname.endsWith('/note-results')) return json({ notes: [] });
  if (pathname.endsWith('/files')) return json({ document: manuscript.document || 'main.tex', files: [{ path: 'main.tex', root: true, compilable: true }] });
  if (pathname.endsWith('/git')) return json(git);
  if (pathname.endsWith('/manuscript')) return json(manuscript);
  if (pathname.endsWith('/manuscript/html')) return json({ status: 'ready', key: 'html-1', builtAt: 1, document: 'main.tex' });
  if (pathname.endsWith('/manuscript/html/content')) {
    return route.fulfill({ contentType: 'text/html; charset=utf-8', headers: { 'X-Papilot-Anchors': '1' },
      body: '<!doctype html><html><body><article><p data-papilot-file="main.tex" data-papilot-lines="1-1">HTML reading.</p></article></body></html>' });
  }
  if (pathname.endsWith('/manuscript/html/asset')) return route.fulfill({ contentType: 'text/css; charset=utf-8', body: '' });
  if (pathname.endsWith('/manuscript/html/changes')) return json({ decisionLock: null, units: [], undo: null });
  if (pathname.endsWith('/manuscript/evidence')) return json({ key: url.searchParams.get('key'), marks: [], running: false });
  if (pathname.endsWith('/manuscript/words')) return json(wordsFixture[Number(url.searchParams.get('page'))] ?? { words: [] });
  if (pathname.endsWith('/manuscript.pdf') || pathname.endsWith('/pdf')) {
    if (url.searchParams.get('metadata') === '1') return json({ url: `${pathname}?round=1&build=fixture` });
    return route.fulfill({ contentType: 'application/pdf', body: pdfFixture });
  }
  throw new Error(`Unexpected request: ${pathname}${url.search}`);
};

const newContext = async options => {
  const context = await browser.newContext({ locale: 'en-US', colorScheme: 'light', ...options });
  context.setDefaultTimeout(15000);
  await context.addInitScript(() => {
    localStorage.setItem('papilot:project', 'paper');
    localStorage.setItem('papilot:task', '');
    localStorage.setItem('papilot:language', 'en');
    localStorage.setItem('papilot:page', 'manuscript');
    localStorage.setItem('papilot:setup-seen', '1');
  });
  await context.route('**/api/**', handleApi);
  return context;
};
const openManuscript = async page => {
  await expect(page.locator('.manuscript-link')).toBeAttached();
  if (await page.locator('.manuscript-pages').isVisible()) return;
  const link = page.locator('.manuscript-link');
  if (!(await link.isVisible())) {
    const toggle = page.getByRole('button', { name: 'Toggle sidebar', exact: true });
    await expect(toggle).toBeVisible();
    await toggle.click();
  }
  await link.click();
  await expect(page.locator('.manuscript-pages')).toBeVisible();
};
const buttons = page => page.locator('.pdf-modes button');
const modes = ['PDF', 'HTML', 'PDF comparison', 'HTML comparison'];
const boxes = async page => buttons(page).evaluateAll(nodes => nodes.map(node => {
  const rect = node.getBoundingClientRect();
  return { x: +rect.x.toFixed(1), y: +rect.y.toFixed(1), width: +rect.width.toFixed(1), height: +rect.height.toFixed(1) };
}));
const assertBoxes = (before, after, label) => {
  assert.equal(before.length, 4, `${label}: four slots`);
  assert.equal(after.length, 4, `${label}: four slots after settle`);
  for (let index = 0; index < 4; index++) {
    assert.ok(Math.abs(before[index].x - after[index].x) <= 1, `${label} slot ${index} x shifted: ${before[index].x} -> ${after[index].x}`);
    assert.ok(Math.abs(before[index].y - after[index].y) <= 1, `${label} slot ${index} y shifted: ${before[index].y} -> ${after[index].y}`);
    assert.ok(Math.abs(before[index].width - after[index].width) <= 1, `${label} slot ${index} width changed`);
    assert.ok(Math.abs(before[index].height - after[index].height) <= 1, `${label} slot ${index} height changed`);
  }
};
const verifyState = async (page, expectedState, label) => {
  await expect(buttons(page)).toHaveCount(4);
  for (const [index, name] of modes.entries()) {
    const button = buttons(page).nth(index);
    await expect(button).toBeVisible();
    await expect(button).toHaveAttribute('aria-label', name);
  }
  const htmlButtons = page.locator('.pdf-modes button[aria-label="HTML"], .pdf-modes button[aria-label="HTML comparison"]');
  if (expectedState === 'loading') {
    await expect(htmlButtons).toHaveCount(2);
    for (const button of await htmlButtons.all()) {
      await expect(button).toBeDisabled();
      await expect(button).toHaveAttribute('aria-busy', 'true');
      await expect(button.locator('.spinner')).toHaveCount(1);
    }
  } else if (expectedState === 'ready') {
    await expect(htmlButtons).toHaveCount(2);
    for (const button of await htmlButtons.all()) {
      await expect(button).toBeEnabled();
      await expect(button).not.toHaveAttribute('aria-busy', 'true');
    }
  } else {
    await expect(htmlButtons).toHaveCount(2);
    for (const button of await htmlButtons.all()) {
      await expect(button).toBeDisabled();
      await expect(button).not.toHaveAttribute('aria-busy', 'true');
      await expect(button).toHaveAttribute('title', /available for LaTeX documents only/);
    }
  }
  check(`${label}: all four mode slots visible and ${expectedState}`, JSON.stringify(await boxes(page)));
};
const runViewport = async (label, options) => {
  reset(undefined);
  const context = await newContext(options);
  const page = await context.newPage();
  page.on('pageerror', error => report.errors.push(error.message));
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await openManuscript(page);
  await expect(page.locator('.pdf-modes')).toBeVisible();
  await verifyState(page, 'loading', `${label} loading`);
  await screenshot(page, `${label}-loading`);
  const before = await boxes(page);

  // Settle to a LaTeX document: same four slots, exact same boxes.
  reset('main.tex');
  await page.evaluate(() => window.dispatchEvent(new Event('papilot:manuscript')));
  await expect(page.locator('.pdf-modes button[aria-label="HTML"]')).toBeEnabled();
  await verifyState(page, 'ready', `${label} ready`);
  const after = await boxes(page);
  assertBoxes(before, after, label);
  check(`${label}: no layout shift when HTML settles ready`);
  await screenshot(page, `${label}-ready`);

  // A LaTeX-to-markdown change disables HTML without moving any slot.
  reset('main.txt');
  await page.evaluate(() => window.dispatchEvent(new Event('papilot:manuscript')));
  await expect(page.locator('.pdf-modes button[aria-label="HTML"]')).toBeDisabled();
  await verifyState(page, 'unavailable', `${label} unavailable`);
  const unavailable = await boxes(page);
  assertBoxes(before, unavailable, label);
  check(`${label}: no layout shift when HTML is unavailable`);
  await screenshot(page, `${label}-unavailable`);
  report.boxes[label] = { loading: before, ready: after, unavailable };
  await context.close();
};

try {
  browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
  await runViewport('desktop', { viewport: { width: 1440, height: 900 } });
  await runViewport('phone', { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  assert.deepEqual(report.errors, [], 'no page errors');
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log('MODE_SLOTS_OK', report.checks.length, 'checks');
} catch (error) {
  report.errors.push(String(error?.stack || error));
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.error('MODE_SLOTS_FAILED', error);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => {});
  await server.close();
}
