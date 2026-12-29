import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';
import { readyRequirements } from './required-tools-fixture.mjs';

// A dropped lazy chunk (the PDF viewer downloads while a paper compiles)
// must not unmount the app into a white screen, and the boot splash must
// cover the bundle download instead of a blank page.
fs.mkdirSync('test-results', { recursive: true });
const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const origin = `http://127.0.0.1:${server.server.address().port}`;
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const snapshot = { version: 'test', csrf: 'fixture', projects: [{ id: 'paper', name: 'Paper', path: '/tmp/paper' }], tasks: [], requests: [], runtime: { connected: true, authenticated: true, models: [] } };
const manuscript = { git: { branch: 'main', files: [] }, build: { status: 'ready', key: 'fixture-key', document: 'main.tex' }, document: 'main.tex', annotations: [] };

async function fixturePage(context) {
  const page = await context.newPage();
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url()), json = value => route.fulfill({ json: value });
    if (url.pathname === '/api/runtime/requirements') return json(readyRequirements);
    if (url.pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
    if (url.pathname === '/api/state') return json(snapshot);
    if (url.pathname === '/api/updates') return json({ phase: 'idle', currentVersion: 'test', latestVersion: 'test', canUpdate: false });
    if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (url.pathname.endsWith('/manuscript')) return json(manuscript);
    if (url.pathname.endsWith('/git')) return json(manuscript.git);
    if (url.pathname.endsWith('/skills')) return json({ skills: [] });
    return json({});
  });
  return page;
}

try {
  // Splash: hold the main bundle back and the page must not be blank.
  const slow = await browser.newContext({ locale: 'en-US', viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  const slowPage = await fixturePage(slow);
  await slow.route('**/assets/index-*.js', async route => {
    await new Promise(resolve => setTimeout(resolve, 3000));
    return route.continue();
  });
  await slowPage.goto(origin, { waitUntil: 'commit' });
  await expect(slowPage.locator('.boot-splash')).toBeVisible();
  await expect(slowPage.locator('.boot-splash')).toContainText('Papilot');
  await slowPage.screenshot({ path: 'test-results/error-boundary-splash.png' });
  await slow.close();

  // Chunk failure: the PDF viewer chunk never arrives; after one automatic
  // reload the boundary shows a readable fallback with a Reload button.
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  const page = await fixturePage(context);
  await context.route('**/assets/**', route => {
    const url = route.request().url();
    if (url.includes('pdf-view') && url.endsWith('.js')) return route.abort('connectionreset');
    return route.continue();
  });
  await page.goto(origin);
  await expect(page.getByRole('heading', { name: 'Something went wrong' })).toBeVisible({ timeout: 20000 });
  await expect(page.getByRole('button', { name: 'Reload', exact: true })).toBeVisible();
  assert.notEqual((await page.locator('body').innerText()).trim(), '', 'the page must not be a white screen');
  await page.screenshot({ path: 'test-results/error-boundary-chunk.png' });
  await context.close();
  console.log('error boundary check passed');
} finally {
  await browser.close();
  await server.close();
}
