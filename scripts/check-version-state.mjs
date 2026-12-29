// Headless regression for version labels (current / old / draft) across PDF,
// HTML, phone and Android layouts. Built workspace, deterministic fixtures.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';
import { readyRequirements } from './required-tools-fixture.mjs';

const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const origin = `http://127.0.0.1:${server.server.address().port}`;
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const pdfFixture = fs.readFileSync('tests/fixtures/outline.pdf');
const wordsFixture = JSON.parse(fs.readFileSync('tests/fixtures/outline-words.json', 'utf8'));
const htmlDocument = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Paper</title></head><body>
<article class="ltx_document"><h1 class="ltx_title">Paper</h1>
<h2>1 Introduction</h2>
<p class="ltx_p" data-papilot-file="main.tex" data-papilot-lines="1-2" data-papilot-kind="paragraph">The old complete HTML version stays readable while a newer conversion runs.</p>
</article></body></html>`;

async function open(contextOptions = {}) {
  const snapshot = {
    version: 'test', csrf: 'fixture', previewMode: 'standard',
    projects: [{ id: 'paper', name: 'Paper', path: '/tmp/paper', createdAt: 1 }],
    tasks: [], requests: [], runtime: { connected: true, authenticated: true, models: [] },
  };
  const git = { branch: 'main', upstream: null, ahead: 0, behind: 0, files: [] };
  const build = { status: 'ready', key: 'pdf-1', current: true, version: 'current', quality: 'final', mode: 'standard', document: 'main.tex', tree: 'tree-1', pages: [[612, 792]], builtAt: 1 };
  let htmlState = { status: 'ready', key: 'html-1', version: 'current', document: 'main.tex', builtAt: 1 };
  const context = await browser.newContext({ locale: 'en-US', colorScheme: 'light', viewport: { width: 1440, height: 900 }, ...contextOptions });
  await context.addInitScript(() => localStorage.setItem('papilot:task', ''));
  await context.route('**/api/**', async route => {
    const url = new URL(route.request().url()), json = value => route.fulfill({ json: value });
    if (url.pathname === '/api/runtime/requirements') return json(readyRequirements);
    if (url.pathname === '/api/task-center') return json({ tasks: [], active: 0 });
    if (url.pathname === '/api/state') return json(snapshot);
    if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (url.pathname === '/api/updates') return json({ phase: 'idle', currentVersion: 'test', latestVersion: 'test', canUpdate: false });
    if (url.pathname === '/api/indirect-changes') return json({ indirectChanges: false });
    if (url.pathname === '/api/note-alternatives') return json({ noteAlternatives: true, noteAlternativeRange: 'few' });
    if (url.pathname.endsWith('/skills')) return json({ skills: [] });
    if (url.pathname.endsWith('/items')) return json({ items: [] });
    if (url.pathname.endsWith('/note-results')) return json({ notes: [] });
    if (url.pathname.endsWith('/files')) return json({ document: 'main.tex', files: [{ path: 'main.tex', root: true, compilable: true }] });
    if (url.pathname.endsWith('/git')) return json(git);
    if (url.pathname.endsWith('/manuscript/html')) return json(htmlState);
    if (url.pathname.endsWith('/manuscript/html/content')) return route.fulfill({ contentType: 'text/html; charset=utf-8', headers: { 'X-Papilot-Anchors': '1' }, body: htmlDocument });
    if (url.pathname.endsWith('/manuscript/html/asset')) return route.fulfill({ contentType: 'text/css; charset=utf-8', body: '' });
    if (url.pathname.endsWith('/manuscript/problems')) return json({ status: 'ready', key: build.key, log: false, problems: [] });
    if (url.pathname.endsWith('/manuscript')) return json({ git, build, annotations: [] });
    if (url.pathname.endsWith('/manuscript.pdf')) return route.fulfill({ contentType: 'application/pdf', body: pdfFixture });
    if (url.pathname.endsWith('/manuscript/words')) return json(wordsFixture[Number(url.searchParams.get('page'))]);
    throw new Error(`Unexpected fixture request: ${url.pathname}`);
  });
  await context.route('**/review/**', route => route.fulfill({ contentType: 'text/html', body: '<html><body><main id="paper">Review</main></body></html>' }));
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin);
  return { context, page, errors, build, setHtmlState: next => { htmlState = next; } };
}

const label = page => page.locator('.version-status:visible').first();
const visibleText = page => label(page).evaluate(element => {
  for (const span of element.querySelectorAll('.version-full,.version-short'))
    if (getComputedStyle(span).display !== 'none') return (span.textContent || '').trim();
  return '';
});
const expectLabel = async (page, state, text) => {
  await expect.poll(() => visibleText(page)).toMatch(text);
  await expect(label(page)).toHaveAttribute('data-version-state', state);
};
const sync = page => page.evaluate(() => window.dispatchEvent(new Event('focus')));

try {
  // 1. Desktop PDF: current, old while compiling, draft while finalizing.
  const pdf = await open();
  try {
    await expectLabel(pdf.page, 'current', /^Current( version)?$/);
    await expect(pdf.page.locator('.pdfViewer canvas').first()).toBeVisible();
    Object.assign(pdf.build, { status: 'building', current: false, version: 'old', quality: 'final' });
    await sync(pdf.page);
    await expectLabel(pdf.page, 'old', /^Old( version)?$/);
    await expect(label(pdf.page)).toHaveAttribute('title', /Showing an earlier version/);
    await expect(pdf.page.locator('.pdfViewer canvas').first()).toBeVisible();
    Object.assign(pdf.build, { status: 'ready', current: true, version: 'draft', quality: 'draft', mode: 'fast', finalStatus: 'building' });
    await sync(pdf.page);
    await expectLabel(pdf.page, 'draft', /^Draft( preview.*)?$/);
    await expect(pdf.page.locator('.preview-status:visible')).toContainText('Fast Preview draft');
    assert.deepEqual(pdf.errors, []);
  } finally { await pdf.context.close(); }

  // 2. Desktop HTML: current, stale old while converting, a failed conversion
  //    shows its error instead of a stale frame, then the draft state applies
  //    to the whole manuscript.
  const html = await open();
  try {
    await html.page.getByRole('button', { name: 'HTML', exact: true }).click();
    await expect.poll(() => html.page.frames().some(frame => frame.url().includes('/manuscript/html/content'))).toBe(true);
    await expectLabel(html.page, 'current', /^Current( version)?$/);
    const oldSrc = await html.page.locator('.html-reading-frame').getAttribute('src');
    assert.match(oldSrc, /key=html-1/);
    Object.assign(html.build, { status: 'building', current: false, version: 'old', quality: 'final' });
    html.setHtmlState({ status: 'building', key: 'html-1', stale: true, version: 'old', document: 'main.tex', builtAt: 1 });
    await sync(html.page);
    await expectLabel(html.page, 'old', /^Old( version)?$/);
    await expect(html.page.locator('.html-reading-banner:visible')).toContainText('Showing an earlier version');
    assert.equal(await html.page.locator('.html-reading-frame').getAttribute('src'), oldSrc);
    Object.assign(html.build, { status: 'ready', current: true, version: 'current', quality: 'final' });
    html.setHtmlState({ status: 'failed', key: 'html-1', stale: true, version: 'old', document: 'main.tex', builtAt: 1, error: 'converter failed' });
    await sync(html.page);
    await expect(html.page.locator('.review-placeholder')).toContainText('The HTML reading view could not be built.');
    await expect(html.page.locator('.review-placeholder')).toContainText('converter failed');
    await expect(html.page.locator('.html-reading-frame')).toHaveCount(0);
    await expect(html.page.locator('.version-status:visible')).toHaveCount(0);
    Object.assign(html.build, { status: 'ready', current: true, version: 'draft', quality: 'draft', mode: 'adaptive', finalStatus: 'failed' });
    await sync(html.page);
    await expectLabel(html.page, 'draft', /^Draft( preview.*)?$/);
    assert.deepEqual(html.errors, []);
  } finally { await html.context.close(); }

  // 3 + 4. Phone and Android layouts use the same version labels.
  for (const [name, options] of [
    ['phone', { viewport: { width: 390, height: 844 } }],
    ['android', { viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36' }],
  ]) {
    const mobile = await open(options);
    try {
      await expectLabel(mobile.page, 'current', /^Current( version)?$/);
      await expect(label(mobile.page)).toBeInViewport({ ratio: 1 });
      Object.assign(mobile.build, { status: 'building', current: false, version: 'old', quality: 'final' });
      await sync(mobile.page);
      await expectLabel(mobile.page, 'old', /^Old( version)?$/);
      await expect(label(mobile.page)).toHaveAttribute('title', /Showing an earlier version/);
      Object.assign(mobile.build, { status: 'ready', current: true, version: 'draft', quality: 'draft', mode: 'fast', finalStatus: 'building' });
      await sync(mobile.page);
      await expectLabel(mobile.page, 'draft', /^Draft( preview.*)?$/);
      assert.ok(await mobile.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `${name} does not overflow`);
      await expect(mobile.page.getByRole('button', { name: 'Preview mode', exact: true })).toHaveCount(0);
      assert.deepEqual(mobile.errors, []);
    } finally { await mobile.context.close(); }
  }
  console.log('PASS: version labels identify current, old and draft consistently in PDF, HTML, phone and Android layouts');
} finally { await browser.close(); await server.close(); }
