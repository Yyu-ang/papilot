import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';
import { readyRequirements } from './required-tools-fixture.mjs';

// Verifies the two-column welcome home screen (Start actions + Papilot Connect
// & Overleaf cards, signed-out featured CTA vs signed-in connected badge, and
// hosted adaptation) across light/dark and desktop/mobile viewports.
fs.mkdirSync('test-results', { recursive: true });
const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const origin = `http://127.0.0.1:${server.server.address().port}`;
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });

const errors = [];
let hosted = false;
let gitAvailable = true;
let connectMode = 'signed-out'; // 'signed-out' | 'connected' | 'disabled'

function connectPayload() {
  if (connectMode === 'disabled') {
    return {
      enabled: false,
      environmentId: 'env_disabled',
      label: 'Lab MacBook',
      clerkPublishableKey: '',
      clerkJwtTemplate: 'papilot-relay',
      relayUrl: '',
      hostedAppUrl: '',
      linked: false,
      linkRevoked: false,
      cloudUserId: null,
      linkedAt: null,
      tunnelUrl: null,
      tunnelHostname: null,
      activeSessions: 0,
      tunnel: { state: 'disabled', pid: null, protocol: null, readyConnections: 0, tunnelId: null, tunnelName: null, error: null, cloudflared: { available: false, supported: true, reason: null } },
      remote: false,
    };
  }
  const connected = connectMode === 'connected';
  return {
    enabled: true,
    environmentId: 'env_1234567890abcdef1234567890abcdef',
    label: 'Lab MacBook',
    // Production publishable key forces Device OAuth on localhost; remote + linked simulates a signed-in remote session cleanly.
    clerkPublishableKey: 'pk_live_Y2xlcmsucGFwaWxvdC5haSQ',
    clerkJwtTemplate: 'papilot-relay',
    relayUrl: 'https://relay.papilot.ai',
    hostedAppUrl: 'https://papilot.ai',
    linked: connected,
    linkRevoked: false,
    cloudUserId: connected ? 'user_ada' : null,
    linkedAt: connected ? '2026-12-01T10:00:00.000Z' : null,
    tunnelUrl: connected ? 'https://lab.connect.papilot.ai' : null,
    tunnelHostname: connected ? 'lab.connect.papilot.ai' : null,
    activeSessions: connected ? 1 : 0,
    tunnel: {
      state: connected ? 'connected' : 'stopped',
      pid: connected ? 1234 : null,
      protocol: connected ? 'quic' : null,
      readyConnections: connected ? 4 : 0,
      tunnelId: connected ? 'tun_1' : null,
      tunnelName: connected ? 'lab' : null,
      error: null,
      cloudflared: { available: true, supported: true, reason: null },
    },
    remote: connected,
  };
}

function statePayload() {
  const ready = { connected: true, authenticated: true, account: null, error: null, models: [{ id: 'm1', name: 'Model', isDefault: true, efforts: ['medium', 'high'], defaultEffort: 'high' }], installed: true };
  return {
    version: '0.16.0',
    csrf: 'fixture',
    gitAvailable,
    projects: [],
    tasks: [],
    requests: [],
    runtime: ready,
    runtimes: { codex: ready },
    connect: connectPayload(),
    ...(hosted ? { host: { name: 'Managed Host', user: { name: 'Ada Lovelace', plan: 'Pro' } } } : {}),
  };
}

try {
  const context = await browser.newContext({ locale: 'en-US', colorScheme: 'light', viewport: { width: 1440, height: 900 } });
  await context.addInitScript(() => {
    localStorage.setItem('papilot:language', 'en');
    localStorage.setItem('papilot:setup-seen', '1');
  });
  await context.route('**/api/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
    if (url.pathname === '/api/state') return route.fulfill({ json: statePayload() });
    if (url.pathname === '/api/runtime/requirements') return route.fulfill({ json: readyRequirements });
    if (url.pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (url.pathname === '/api/projects/create-defaults') return route.fulfill({ json: { parent: '/home/author/documents' } });
    if (url.pathname === '/api/universe') return route.fulfill({ json: { templates: [{ id: 'neurips', version: '2026', name: 'NeurIPS 2026', category: 'conference', tags: [], engine: 'pdflatex' }] } });
    if (url.pathname === '/api/connect/session') return route.fulfill({ json: { authenticated: false } });
    if (url.pathname === '/api/connect/auth/status') return route.fulfill({ json: { signedIn: false, user: null } });
    if (url.pathname === '/api/note-alternatives') return route.fulfill({ json: { noteAlternatives: false, noteAlternativeRange: 'few' } });
    if (url.pathname === '/api/indirect-changes') return route.fulfill({ json: { indirectChanges: false } });
    if (url.pathname === '/api/quick-model') return route.fulfill({ json: { choice: null } });
    if (url.pathname.startsWith('/api/updates')) return route.fulfill({ json: { currentVersion: '0.16.0', phase: 'idle', canUpdate: false } });
    return route.fulfill({ json: {} });
  });

  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin);

  const home = page.locator('.home-welcome');
  await expect(home.getByRole('heading', { name: 'Add your first document', exact: true })).toBeVisible();

  // Only Papilot Connect (featured CTA) and Sync with Overleaf appear in Connect & sync.
  const integrations = home.locator('.home-integrations').getByRole('button');
  await expect(integrations).toHaveCount(2);
  const connectCard = home.getByRole('button', { name: 'Papilot Connect', exact: true });
  await expect(connectCard).toHaveClass(/is-featured/);
  await expect(connectCard).toContainText('Sign in');
  await expect(home.getByRole('button', { name: 'Sync with Overleaf', exact: true })).toBeVisible();
  await expect(home.getByRole('button', { name: 'Zotero', exact: true })).toHaveCount(0);
  await expect(home.getByRole('heading', { name: 'Runtime', exact: true })).toHaveCount(0);

  // Check layout across light/dark and desktop/mobile widths.
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
    for (const width of [1440, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      assert.equal(overflow, false, `no horizontal overflow at ${width}px (${colorScheme})`);
      const startBox = await home.locator('.home-paper-actions').boundingBox();
      const sideBox = await home.locator('.home-side').boundingBox();
      if (width > 720) assert.ok(sideBox.x >= startBox.x + startBox.width + 8, `two columns at ${width}px`);
      else assert.ok(sideBox.y >= startBox.y + startBox.height + 8, `stacked single column at ${width}px`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.screenshot({ path: `test-results/welcome-home-1440-${colorScheme}.png`, animations: 'disabled' });
  }
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.screenshot({ path: 'test-results/welcome-home-390-light.png', animations: 'disabled' });
  await page.setViewportSize({ width: 1440, height: 900 });

  // Example project opens directly to details without polluting the saved draft for Templates or Blank.
  await home.getByRole('button', { name: 'Example project', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New document', exact: true });
  await expect(dialog.getByRole('tab', { name: 'Templates', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(dialog.locator('.template-chosen strong')).toHaveText('Example project');
  await expect(dialog.getByRole('textbox', { name: 'Document name', exact: true })).toHaveValue('Example project');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();

  await home.getByRole('button', { name: 'Templates', exact: true }).click();
  await expect(dialog.getByRole('tab', { name: 'Templates', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(dialog.getByRole('searchbox', { name: 'Search templates' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();

  await home.getByRole('button', { name: 'New document', exact: true }).click();
  await expect(dialog.getByRole('tab', { name: 'Blank', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(dialog.getByRole('textbox', { name: 'Document name', exact: true })).toHaveValue('');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();

  // Clicking Papilot Connect opens Settings directly to the Papilot Connect page.
  await connectCard.click();
  const connectDialog = page.getByRole('dialog', { name: 'Papilot Connect', exact: true });
  await expect(connectDialog).toBeVisible();
  await page.keyboard.press('Escape');

  // Signed-in & connected state switches from featured CTA to a compact status card.
  connectMode = 'connected';
  await page.reload();
  await expect(connectCard).not.toHaveClass(/is-featured/);
  await expect(connectCard).toContainText('Connected');
  await expect(connectCard).toContainText('Lab MacBook');
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.screenshot({ path: 'test-results/welcome-home-1440-connected.png', animations: 'disabled' });

  // Hosted mode hides Papilot Connect while keeping Overleaf sync.
  hosted = true;
  await page.reload();
  await expect(home.getByRole('button', { name: 'Papilot Connect', exact: true })).toHaveCount(0);
  await expect(home.getByRole('button', { name: 'Sync with Overleaf', exact: true })).toBeVisible();

  // Disabled Connect + unavailable Git collapses cleanly to single column.
  hosted = false;
  connectMode = 'disabled';
  gitAvailable = false;
  await page.reload();
  await expect(home).toHaveClass(/is-single/);
  await expect(home.locator('.home-integrations')).toHaveCount(0);

  assert.deepEqual(errors, [], `page errors: ${errors.join('; ')}`);
  console.log('Welcome home checks passed.');
} finally {
  await browser.close();
  await server.close();
}
