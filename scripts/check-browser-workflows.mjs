import { readyRequirements } from './required-tools-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium } from './playwright.mjs';

// Verifies Papilot Desktop's academic browser workflows in the built workspace UI:
// 1. OpenReview forum tab shows "Import reviews", extracts structured reviews via
//    academicSnapshot, and drafts a grounded rebuttal prompt in New task.
// 2. Academic paper tab (arXiv) shows "Send to paper", respects container-query
//    label collapse in narrow panels, and drafts a grounded reference clip with BibTeX.
// 3. Blocked/CAPTCHA and blocking-dialog states display localized user-facing inline
//    banners without leaking raw agent instructions.
// 4. Library shows "Find 1 PDF via Built-in Browser…" when native browserBridge is
//    available, and hides it while keeping manual "Open in Browser" in WSL mode.
const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });

let browserBridge = true;
const state = () => ({
  version: '0.16.0',
  csrf: 'fixture',
  browserBridge,
  projects: [{ id: 'paper', name: 'Fixture paper', path: '/papers/fixture', createdAt: 1 }],
  tasks: [],
  requests: [],
  runtime: { connected: true, authenticated: false, account: null, error: null, models: [] },
});
const git = { branch: 'main', upstream: null, ahead: 0, behind: 0, files: [], head: null };
const report = {
  bibs: ['refs.bib'],
  absent: [],
  missing: [],
  duplicates: [],
  similar: [],
  all_cited: false,
  checks: {},
  pending: 0,
  confirmed: {},
  uncited: 0,
  suggestions: [],
  entries: [{
    id: 'refs.bib#wadler',
    file: 'refs.bib',
    key: 'wadler',
    type: 'article',
    fields: [
      { name: 'title', value: 'Linear types can change the world!' },
      { name: 'author', value: 'Philip Wadler' },
      { name: 'year', value: '1990' },
      { name: 'doi', value: 'https://doi.org/10.1145/12345.67890' },
    ],
    lines: [1, 6],
    cited: [{ file: 'main.tex', line: 3, section: '1 Introduction' }],
  }],
  library: {
    pending: 0,
    entries: {
      'refs.bib#wadler': { pdf: null, find: 'paywalled', landing: null },
    },
  },
  citations: [],
};

const errors = [];
fs.mkdirSync('test-results', { recursive: true });

function installDesktopBrowserMock(page) {
  return page.addInitScript(() => {
    const stateListeners = new Set();
    let tabs = [
      {
        tabId: 'tab-openreview',
        projectId: 'paper',
        url: 'https://openreview.net/forum?id=abc1234567',
        title: 'Sparse MoE Routing | OpenReview',
        loading: false,
        canGoBack: true,
        canGoForward: false,
        error: '',
      },
      {
        tabId: 'tab-arxiv',
        projectId: 'paper',
        url: 'https://arxiv.org/abs/2401.12345',
        title: 'Fast Attention — arXiv',
        loading: false,
        canGoBack: false,
        canGoForward: false,
        error: '',
      },
      {
        tabId: 'tab-blocked',
        projectId: 'paper',
        url: 'https://dl.acm.org/doi/10.1145/12345',
        title: 'ACM Digital Library',
        loading: false,
        canGoBack: false,
        canGoForward: false,
        error: '',
      },
      {
        tabId: 'tab-dialog',
        projectId: 'paper',
        url: 'https://ieeexplore.ieee.org/document/10123456',
        title: 'IEEE Xplore',
        loading: false,
        canGoBack: false,
        canGoForward: false,
        error: '',
      },
    ];
    let activeTabId = 'tab-openreview';
    const emitState = () => {
      const snap = { projectId: 'paper', tabs: tabs.map(t => ({ ...t })), activeTabId };
      for (const fn of stateListeners) fn(snap);
    };

    window.__mockBrowserOpenedUrls = [];
    window.papilotDesktop = {
      platform: 'darwin',
      minimize() {},
      maximize() {},
      close() {},
      browser: {
        async list() { return { projectId: 'paper', tabs: tabs.map(t => ({ ...t })), activeTabId }; },
        async createTab(_projectId, options = {}) {
          const url = options.url || '';
          window.__mockBrowserOpenedUrls.push(url);
          const tab = {
            tabId: 'tab-new-' + (tabs.length + 1),
            projectId: 'paper',
            url,
            title: url || 'New tab',
            loading: false,
            canGoBack: false,
            canGoForward: false,
            error: '',
          };
          tabs = [...tabs, tab];
          if (!options.background) activeTabId = tab.tabId;
          emitState();
          return tab;
        },
        async selectTab(_projectId, tabId) {
          activeTabId = tabId;
          emitState();
          return { projectId: 'paper', tabs: tabs.map(t => ({ ...t })), activeTabId };
        },
        async closeTab(_projectId, tabId) {
          tabs = tabs.filter(t => t.tabId !== tabId);
          if (activeTabId === tabId) activeTabId = tabs[0]?.tabId || null;
          emitState();
          return { projectId: 'paper', tabs: tabs.map(t => ({ ...t })), activeTabId };
        },
        async navigate(_projectId, tabId, address) {
          tabs = tabs.map(t => t.tabId === tabId ? { ...t, url: address, title: address } : t);
          emitState();
          return tabs.find(t => t.tabId === tabId);
        },
        async action(_projectId, tabId) { return tabs.find(t => t.tabId === tabId); },
        async setLayout() {},
        async downloads() { return []; },
        async controlState() { return { projectId: 'paper', tabs: [] }; },
        async takeOver() { return { projectId: 'paper', tabs: [] }; },
        async dialogs() { return []; },
        async respondDialog() { return true; },
        async showDownload() { return true; },
        async readDownload() { return null; },
        async pickElement(_projectId, tabId) {
          // Minimal valid 1x1 blue PNG for deterministic thumbnail & dialog preview testing.
          const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkWPjfDwAEfQHzbpFsPDAAAAAElFTkSuQmCC';
          const bin = atob(pngBase64);
          const pngData = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) pngData[i] = bin.charCodeAt(i);
          return {
            status: 'picked',
            capture: {
              kind: 'figure',
              title: 'Figure 3: Multi-scale sparse attention overview',
              url: 'https://arxiv.org/abs/2401.12345',
              host: 'arxiv.org',
              site: 'arxiv',
              tabId,
              badge: 'Figure',
              subtitle: 'arxiv.org · 640×380 · arXiv:2401.12345',
              excerpt: 'Comparison of hierarchical sparse attention routing across sequence lengths.',
              content: 'Source page: Fast Attention\n\nCaption: Figure 3: Multi-scale sparse attention overview',
              pngData,
              imageWidth: 640,
              imageHeight: 380,
              meta: {
                arxiv: '2401.12345',
                tagName: 'figure',
                caption: 'Figure 3: Multi-scale sparse attention overview',
                dimensions: { width: 640, height: 380 },
              },
            },
          };
        },
        async cancelPicker() {},
        async academicSnapshot(_projectId, tabId) {
          if (tabId === 'tab-openreview') {
            return {
              site: 'openreview',
              kind: 'paper',
              url: 'https://openreview.net/forum?id=abc1234567',
              title: 'Sparse MoE Routing',
              venue: 'ICLR 2025',
              decision: 'Accept (Poster)',
              reviews: [{
                kind: 'official_review',
                author: 'Reviewer_X9k2',
                rating: '8: accept',
                confidence: '4: confident',
                weaknesses: 'Missing 70B scale ablation.',
                questions: 'How sensitive is top-k routing?',
              }],
            };
          }
          if (tabId === 'tab-arxiv') {
            return {
              site: 'arxiv',
              kind: 'paper',
              url: 'https://arxiv.org/abs/2401.12345',
              title: 'Fast Attention',
              authors: ['Ada Lovelace', 'Grace Hopper'],
              year: '2024',
              identifiers: { arxiv: '2401.12345' },
              access: { status: 'open_access', pdfUrl: 'https://arxiv.org/pdf/2401.12345' },
              citation: { bibtex: '@article{lovelace2024fast, title={Fast Attention}}' },
              abstract: 'Sub-quadratic attention with exact gradients.',
            };
          }
          if (tabId === 'tab-blocked') {
            return {
              site: 'acm',
              kind: 'blocked',
              url: 'https://dl.acm.org/doi/10.1145/12345',
              title: 'Just a moment...',
              blockedReason: 'cloudflare',
              blockedMessage: 'Ask the author to complete verification in the browser panel.',
            };
          }
          if (tabId === 'tab-dialog') {
            throw new Error("Error invoking remote method 'papilot:browser:academic-snapshot': Error: A blocking dialog is open. Call dialog_get and dialog_respond.");
          }
          return null;
        },
        onState(listener) { stateListeners.add(listener); return () => stateListeners.delete(listener); },
        onDownload() { return () => {}; },
        onControl() { return () => {}; },
        onDialogs() { return () => {}; },
        onRevealTab() { return () => {}; },
      },
    };
  });
}

try {
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1360, height: 840 } });
  const uploadedAttachments = [];
  await context.route('**/api/**', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === '/api/runtime/requirements') return route.fulfill({ json: readyRequirements });
    if (url.pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
    if (url.pathname === '/api/state') return route.fulfill({ json: state() });
    if (url.pathname === '/api/projects/paper/library') return route.fulfill({ json: report });
    if (url.pathname === '/api/projects/paper/attachments' && request.method() === 'POST') {
      const name = decodeURIComponent(request.headers()['x-papilot-filename'] || 'capture.png');
      const body = request.postDataBuffer() || Buffer.alloc(0);
      const id = `00000000-0000-4000-8000-${String(uploadedAttachments.length + 1).padStart(12, '0')}`;
      const isPng = body.subarray(0, 4).equals(Buffer.from([137, 80, 78, 71]));
      uploadedAttachments.push({ id, name, body, mime: isPng ? 'image/png' : 'application/octet-stream' });
      return route.fulfill({ json: { id, projectId: 'paper', name, size: body.byteLength, mime: isPng ? 'image/png' : 'application/octet-stream' } });
    }
    if (url.pathname.startsWith('/api/projects/paper/attachments/') && request.method() === 'GET') {
      const id = url.pathname.split('/').at(-1);
      const found = uploadedAttachments.find(item => item.id === id);
      if (found) return route.fulfill({ contentType: found.mime, body: found.body });
      return route.fulfill({ status: 404 });
    }
    if (url.pathname === '/api/updates') return route.fulfill({ json: { currentVersion: '0.16.0', latestVersion: '0.16.0', phase: 'idle' } });
    if (url.pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (url.pathname.endsWith('/skills')) return route.fulfill({ json: { skills: [] } });
    if (url.pathname.endsWith('/manuscript')) return route.fulfill({ json: { git, build: { status: 'failed', error: 'Fixture preview' }, annotations: [] } });
    if (url.pathname.endsWith('/git')) return route.fulfill({ json: git });
    return route.fulfill({ json: {} });
  });

  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  await installDesktopBrowserMock(page);
  await page.goto(`http://127.0.0.1:${server.server.address().port}`);

  // 1. OpenReview tab -> "Import reviews" button & grounded rebuttal draft
  await page.getByRole('tab', { name: /Sparse MoE Routing/ }).click();
  const importBtn = page.locator('.browser-action-btn', { hasText: 'Import reviews' });
  await importBtn.waitFor();
  // Default ~335px panel collapses labels via @container (min-width: 520px)
  assert.equal(await importBtn.locator('.browser-action-label').isVisible(), false);
  await page.screenshot({ path: 'test-results/browser-workflows-openreview-light.png', animations: 'disabled' });

  // Widen panel via its accessible separator and switch to dark mode to verify labeled buttons + dark contrast
  await page.emulateMedia({ colorScheme: 'dark' });
  const resizer = page.getByRole('separator', { name: 'Resize side panels' });
  const box = await resizer.boundingBox();
  assert.ok(box, 'Side panel resizer should be visible');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x - 260, box.y + box.height / 2, { steps: 6 });
  await page.mouse.up();
  assert.equal(await importBtn.locator('.browser-action-label').isVisible(), true);
  await page.screenshot({ path: 'test-results/browser-workflows-openreview-dark.png', animations: 'disabled' });
  await page.emulateMedia({ colorScheme: 'light' });

  await importBtn.click();
  const composer = page.locator('.composer textarea').first();
  await composer.waitFor();
  const reviewsCard = page.locator('.composer-browser-resources .browser-resource-card[data-browser-resource="reviews"]');
  await reviewsCard.waitFor();
  assert.match(await reviewsCard.textContent() || '', /Sparse MoE Routing/);
  assert.match(await reviewsCard.textContent() || '', /OpenReview · 1 review/);
  // Must NOT create generic .md file chips or raw XML in the textarea!
  assert.equal(await page.locator('.composer-attachments .attachment').count(), 0);
  const rebuttalText = await composer.inputValue();
  assert.match(rebuttalText, /Address these peer reviews/);
  assert.doesNotMatch(rebuttalText, /<browser-capture/);
  assert.equal(uploadedAttachments.length, 0);

  // 2. arXiv tab -> "Pick element" captures a first-class Figure Browser Resource with visual PNG thumbnail
  await page.getByRole('tab', { name: /Fast Attention/ }).click();
  const pickBtn = page.locator('.browser-action-btn', { hasText: 'Pick element' });
  await pickBtn.waitFor();
  await pickBtn.click();
  const figureCard = page.locator('.composer-browser-resources .browser-resource-card[data-browser-resource="figure"]');
  await figureCard.waitFor();
  assert.match(await figureCard.textContent() || '', /Figure 3: Multi-scale sparse attention overview/);
  assert.equal(uploadedAttachments.length, 1);
  assert.equal(uploadedAttachments[0].mime, 'image/png');
  assert.equal(await figureCard.locator('.browser-resource-thumb.is-visual img').count(), 1);

  // 3. arXiv tab -> "Send to paper" adds a Paper Browser Resource card without overwriting existing draft text
  await page.getByRole('tab', { name: /Fast Attention/ }).click();
  const sendBtn = page.locator('.browser-action-btn', { hasText: 'Send to paper' });
  await sendBtn.waitFor();
  await sendBtn.click();
  const paperCard = page.locator('.composer-browser-resources .browser-resource-card[data-browser-resource="paper"]');
  await paperCard.waitFor();
  assert.match(await paperCard.textContent() || '', /Fast Attention/);
  assert.equal(await composer.inputValue(), rebuttalText);
  assert.equal(await page.locator('.composer-attachments .attachment').count(), 0);
  await page.screenshot({ path: 'test-results/browser-workflows-resources.png', animations: 'disabled' });

  // 4. Clicking the Figure Browser Resource opens the native light-dismiss preview dialog, and "Open in browser" jumps back to its tab
  await figureCard.locator('.browser-resource-main').click();
  const previewDialog = page.locator('dialog.browser-resource-dialog[open]');
  await previewDialog.waitFor();
  assert.match(await previewDialog.textContent() || '', /Figure 3: Multi-scale sparse attention overview/);
  assert.match(await previewDialog.textContent() || '', /arXiv:2401\.12345/);
  await page.screenshot({ path: 'test-results/browser-workflows-resource-dialog.png', animations: 'disabled' });
  await previewDialog.getByRole('button', { name: 'Open in browser' }).click();
  await page.locator('.browser-address').waitFor();
  assert.equal(await page.locator('.browser-address').inputValue(), 'https://arxiv.org/abs/2401.12345');

  // 5. Blocked page -> localized user-facing error banner (no agent-directed copy leaked)
  await page.getByRole('tab', { name: /ACM Digital Library/ }).click();
  await page.locator('.browser-action-btn', { hasText: 'Send to paper' }).click();
  const blockedAlert = page.locator('.browser-panel .browser-error[role="alert"]');
  await blockedAlert.waitFor();
  const blockedText = await blockedAlert.textContent();
  assert.match(blockedText || '', /Complete verification or sign-in on this page first\./);
  assert.doesNotMatch(blockedText || '', /Ask the author/);
  await page.screenshot({ path: 'test-results/browser-workflows-blocked-error.png', animations: 'disabled' });

  // 6. Blocking dialog error -> localized user-facing dialog message (no raw dialog_get leaked)
  await page.getByRole('tab', { name: /IEEE Xplore/ }).click();
  await page.locator('.browser-action-btn', { hasText: 'Send to paper' }).click();
  const dialogAlert = page.locator('.browser-panel .browser-error[role="alert"]');
  await dialogAlert.waitFor();
  const dialogText = await dialogAlert.textContent();
  assert.match(dialogText || '', /Respond to the open page dialog first\./);
  assert.doesNotMatch(dialogText || '', /dialog_get/);

  // 6b. New blank browser tab renders crisp aligned start page with icons and no prose wall (light & dark)
  await page.locator('.browser-toolbar .browser-nav-btn[aria-label="New browser tab"]').click();
  await page.locator('.browser-start .browser-shortcuts').waitFor();
  assert.equal(await page.locator('.browser-start p').count(), 0, 'Start page should not render a long prose block');
  assert.equal(await page.locator('.browser-start .browser-start-mark').count(), 1);
  const shortcuts = page.locator('.browser-shortcut');
  assert.equal(await shortcuts.count(), 6);
  assert.equal(await page.locator('.browser-shortcut .brand-icon').count(), 6);
  const heights = await shortcuts.evaluateAll(nodes => nodes.map(node => Math.round(node.getBoundingClientRect().height)));
  assert.equal(new Set(heights).size, 1, `All browser shortcut cards should have equal height, got ${JSON.stringify(heights)}`);
  await page.locator('.browser-panel').screenshot({ path: 'test-results/browser-workflows-start-light.png', animations: 'disabled' });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  await page.locator('.browser-panel').screenshot({ path: 'test-results/browser-workflows-start-dark.png', animations: 'disabled' });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));

  // Clear New task draft before testing Library PDF search draft
  await page.getByRole('tab', { name: 'New task' }).click();
  await composer.fill('');

  // 7. Library native Desktop (browserBridge: true) shows "Find 1 PDF via Built-in Browser…"
  await page.locator('.sidebar .library-link').click();
  await page.locator('.library-panel').getByRole('button', { name: 'More library actions', exact: true }).click();
  const findInBrowserItem = page.getByRole('menuitem', { name: 'Find 1 PDF via Built-in Browser…' });
  await findInBrowserItem.waitFor();
  await page.screenshot({ path: 'test-results/browser-workflows-library-menu.png', animations: 'disabled' });
  await findInBrowserItem.click();
  const pdfSearchDraft = await composer.inputValue();
  assert.match(pdfSearchDraft, /browserDownloadId/);
  assert.match(pdfSearchDraft, /https:\/\/doi\.org\/10\.1145\/12345\.67890/);
  assert.doesNotMatch(pdfSearchDraft, /doi\.org\/https:\/\//);

  // 6. WSL mode (browserBridge: false) hides automated "Find via Built-in Browser…" while keeping manual "Open in Browser"
  browserBridge = false;
  await page.reload();
  await page.locator('.sidebar .library-link').click();
  await page.locator('.library-panel').getByRole('button', { name: 'Open in Browser', exact: true }).waitFor();
  await page.locator('.library-panel').getByRole('button', { name: 'More library actions', exact: true }).click();
  assert.equal(await page.getByRole('menuitem', { name: /Built-in Browser/ }).count(), 0);

  assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join('; ')}`);
  console.log('PASS: Browser academic workflows (Import reviews, Send to paper, blocker/dialog notices, Library browser finder & WSL fallback)');
} finally {
  await browser.close();
  await server.close();
}
