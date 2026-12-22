import { readyRequirements } from './required-tools-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';

const SCREENSHOT_DIR = path.resolve(process.env.PAPILOT_SCREENSHOT_DIR || 'test-results');
fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
fs.mkdirSync('test-results', { recursive: true });

const server = Fastify();
await server.register(staticFiles, { root: path.resolve(process.env.PAPILOT_WEB_DIST || 'dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const origin = `http://127.0.0.1:${server.server.address().port}`;
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });

const longLatexLine = '\\newcommand{\\veryLongEvaluationMetric}[2]{\\ensuremath{\\operatorname{argmax}_{#1 \\in \\mathcal{X}_{\\text{eval}}} \\left\\| #2 - \\hat{y}_{#1} \\right\\|_2^2 + \\lambda \\Omega(#1)}}';

const tableAndCodeMarkdown = [
  'Here are the ablation results and LaTeX helper macro:',
  '',
  '| Method | Loss | Accuracy (%) |',
  '| :--- | :---: | ---: |',
  '| Baseline & A | 0.42 | 84.5 |',
  '| Papilot_v2 | 0.18 | 96.2 |',
  '| Ensemble | 0.14 | 97.1 |',
  '',
  '```python',
  'def evaluate(scores: list[float], threshold: float = 0.9) -> dict[str, float]:',
  '    # Compute precision and mean accuracy',
  '    passed = [s for s in scores if s >= threshold]',
  '    return {"count": len(passed), "mean": sum(scores) / len(scores)}',
  '```',
  '',
  '```latex',
  longLatexLine,
  '```',
  '',
  '```json',
  '{"model": "papilot", "accuracy": 97.1, "verified": true}',
  '```',
].join('\n');

const mermaidMarkdown = [
  'Pipeline overview:',
  '',
  '```mermaid',
  'flowchart LR',
  '    A[Manuscript Source] --> B[LaTeX Compiler]',
  '    B --> C{Build OK?}',
  '    C -->|Yes| D[PDF Diff Engine]',
  '    C -->|No| E[Error Diagnostics]',
  '    D --> F[Review Annotations]',
  '```',
  '',
  'Fallback check for malformed diagram syntax:',
  '',
  '```mermaid',
  'notAValidDiagramType {{{ broken syntax >>>',
  '```',
].join('\n');

const task = {
  id: 'markdown-rich-task',
  projectId: 'paper',
  agent: 'claude',
  name: 'rich-markdown',
  title: 'Inspect rich markdown, diagrams, and figures',
  instructions: 'Summarize the results, pipeline, and figures.',
  worktree: '/tmp/paper',
  threadId: 'thread-rich',
  turnId: null,
  status: 'reviewing',
  createdAt: 1,
  updatedAt: 1,
  review: null,
};
const runtime = { connected: true, authenticated: true, models: [] };
const snapshot = {
  version: 'test',
  csrf: 'fixture',
  projects: [{ id: 'paper', name: 'Example paper', path: '/tmp/paper' }],
  tasks: [task],
  requests: [],
  runtime,
  runtimes: { claude: runtime },
};

const singleImageFile = { id: 'img-single', projectId: 'paper', name: 'loss-curve.png', size: 24_800, mime: 'image/png' };
const bannerImageFile = { id: 'img-banner', projectId: 'paper', name: 'panoramic-banner.png', size: 12_400, mime: 'image/png' };
const collageImages = [
  { id: 'img-1', projectId: 'paper', name: 'figure-1-overview.png', size: 42_100, mime: 'image/png' },
  { id: 'img-2', projectId: 'paper', name: 'figure-2-ablation.png', size: 31_400, mime: 'image/png' },
  { id: 'img-3', projectId: 'paper', name: 'figure-3-latency.png', size: 29_900, mime: 'image/png' },
];
const extraFiles = [
  { id: 'file-1', projectId: 'paper', name: 'main.tex', size: 14_200, mime: 'text/x-tex' },
  { id: 'file-2', projectId: 'paper', name: 'references.bib', size: 8_400, mime: 'application/x-bibtex' },
  { id: 'file-3', projectId: 'paper', name: 'supplement.pdf', size: 512_000, mime: 'application/pdf' },
  { id: 'file-4', projectId: 'paper', name: 'ablation.csv', size: 3_100, mime: 'text/csv' },
  { id: 'file-5', projectId: 'paper', name: 'appendix.tex', size: 9_600, mime: 'text/x-tex' },
];

const items = [
  {
    id: 'user-table',
    taskId: task.id,
    type: 'user',
    text: 'Share the ablation table and Python + LaTeX snippets.',
    createdAt: 1793935580000,
    meta: { attachments: [singleImageFile] },
  },
  {
    id: 'markdown-rich-task:turn1:msg1:0',
    taskId: task.id,
    type: 'assistant',
    status: 'completed',
    text: tableAndCodeMarkdown,
    createdAt: 1793935585000,
  },
  {
    id: 'user-mermaid',
    taskId: task.id,
    type: 'user',
    text: 'Diagram the compile-to-review pipeline.',
    createdAt: 1793935590000,
  },
  {
    id: 'markdown-rich-task:turn2:msg2:0',
    taskId: task.id,
    type: 'assistant',
    status: 'completed',
    text: mermaidMarkdown,
    createdAt: 1793935595000,
  },
  {
    id: 'user-collage',
    taskId: task.id,
    type: 'user',
    text: 'Here are the three updated figures and manuscript source files.',
    createdAt: 1793935600000,
    meta: { attachments: [...collageImages, ...extraFiles] },
  },
  {
    id: 'user-media-only',
    taskId: task.id,
    type: 'user',
    text: '',
    createdAt: 1793935605000,
    meta: { attachments: [bannerImageFile] },
  },
];

async function makeChartPng(page, { width, height, bg, accent, title, bars }) {
  const b64 = await page.evaluate(({ width, height, bg, accent, title, bars }) => {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, width, height);
    ctx.strokeStyle = '#d4d4d8';
    ctx.lineWidth = 2;
    ctx.strokeRect(1, 1, width - 2, height - 2);
    ctx.fillStyle = '#18181b';
    ctx.font = 'bold 20px system-ui, sans-serif';
    ctx.fillText(title, 24, 38);
    const baseY = height - 34;
    const chartH = height - 96;
    const step = (width - 64) / bars.length;
    bars.forEach((v, i) => {
      const barH = Math.round(chartH * v);
      ctx.fillStyle = accent;
      ctx.fillRect(32 + i * step + 6, baseY - barH, Math.max(14, step - 16), barH);
    });
    return canvas.toDataURL('image/png').split(',')[1];
  }, { width, height, bg, accent, title, bars });
  return Buffer.from(b64, 'base64');
}

async function installClipboardStub(page) {
  await page.addInitScript(() => {
    const textWrites = [];
    const itemWrites = [];
    window.__textWrites = textWrites;
    window.__itemWrites = itemWrites;

    class MockClipboardItem {
      constructor(items) {
        this._items = items;
        this.types = Object.keys(items);
      }
      async getType(type) {
        const entry = this._items[type];
        return entry instanceof Promise ? await entry : entry;
      }
    }
    window.ClipboardItem = MockClipboardItem;

    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async text => {
          textWrites.push(text);
        },
        write: async items => {
          const captured = [];
          for (const item of items) {
            const record = {};
            for (const type of item.types) {
              const blob = await item.getType(type);
              record[type] = type.startsWith('text/') ? await blob.text() : `blob:${blob.type}:${blob.size}`;
            }
            captured.push(record);
          }
          itemWrites.push(captured);
        },
      },
    });
  });
}

async function placeChatFull(page) {
  await page.locator('.panel-group:has(#conversation-panel)').getByRole('button', { name: /^Panel position/ }).click();
  await page.getByRole('menuitemradio', { name: 'Fill the window', exact: true }).click();
  await expect(page.locator('.panel-layout')).toHaveAttribute('data-filled');
}

const errors = [];
const warnings = [];

try {
  const context = await browser.newContext({ locale: 'en-US', colorScheme: 'light', viewport: { width: 1280, height: 860 } });
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(`pageerror: ${error.message}`));
  page.on('console', msg => {
    if (msg.type() === 'warning' || msg.type() === 'error') {
      warnings.push(`${msg.type()}: ${msg.text()}`);
    }
  });

  const imageBytes = new Map([
    ['img-single', await makeChartPng(page, { width: 520, height: 300, bg: '#f8fafc', accent: '#1b4ed8', title: 'Training Loss Curve', bars: [0.92, 0.76, 0.58, 0.44, 0.31, 0.22, 0.16] })],
    ['img-banner', await makeChartPng(page, { width: 640, height: 100, bg: '#eef2ff', accent: '#1b4ed8', title: 'Wide Banner', bars: [0.6, 0.85, 0.7, 0.95, 0.5, 0.8] })],
    ['img-1', await makeChartPng(page, { width: 640, height: 480, bg: '#f5f7ff', accent: '#1b4ed8', title: 'Figure 1: Architecture', bars: [0.45, 0.68, 0.85, 0.94] })],
    ['img-2', await makeChartPng(page, { width: 480, height: 320, bg: '#f0fdf4', accent: '#15803d', title: 'Figure 2: Ablation', bars: [0.55, 0.72, 0.88, 0.96] })],
    ['img-3', await makeChartPng(page, { width: 480, height: 320, bg: '#fdf4ff', accent: '#7c3aed', title: 'Figure 3: Latency', bars: [0.84, 0.62, 0.39, 0.24] })],
  ]);

  await installClipboardStub(page);

  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    const json = data => route.fulfill({ json: data });
    if (url.pathname === '/api/runtime/requirements') return json(readyRequirements);
    if (url.pathname === '/api/state') return json(snapshot);
    if (url.pathname === '/api/updates') return json({ currentVersion: 'test', phase: 'idle', canUpdate: false });
    if (url.pathname === '/api/note-alternatives') return json({ noteAlternatives: true, noteAlternativeRange: 'few' });
    if (url.pathname === '/api/indirect-changes') return json({ indirectChanges: false });
    if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (url.pathname.endsWith('/items')) return json({ items });
    if (url.pathname.endsWith('/note-results')) return json({ notes: [] });
    if (url.pathname.endsWith('/files')) return json({ document: null, files: [] });
    if (url.pathname.endsWith('/skills')) return json({ skills: [] });
    if (url.pathname.endsWith('/git')) return json({ files: [], branch: 'main' });
    if (url.pathname.endsWith('/manuscript')) return json({ git: { files: [] }, annotations: [], build: { status: 'building', current: false } });
    if (url.pathname.includes('/attachments/')) {
      const id = url.pathname.split('/').at(-1);
      const bytes = imageBytes.get(id);
      if (bytes) return route.fulfill({ contentType: 'image/png', body: bytes });
      return route.fulfill({ contentType: 'text/plain', body: `fixture content for ${id}` });
    }
    throw new Error(`Unexpected fixture request ${url.pathname}`);
  });

  await page.goto(origin);
  await placeChatFull(page);

  // 1. Markdown Table Copy Menu + Syntax Highlighting + Line-Wrap Toggle
  const tableWrap = page.locator('.markdown-table-wrap').first();
  await expect(tableWrap).toBeVisible();
  await tableWrap.scrollIntoViewIfNeeded();

  // Verify syntax highlighting tokens exist in Python, LaTeX, and JSON code blocks.
  const pythonBlock = page.locator('.markdown-code[data-language="python"]').first();
  await expect(pythonBlock.locator('code .tok-kw').first()).toBeVisible();
  await expect(pythonBlock.locator('code .tok-cmt').first()).toBeVisible();
  const latexBlock = page.locator('.markdown-code[data-language="latex"]').first();
  await expect(latexBlock.locator('code .tok-type').first()).toBeVisible();
  const jsonBlock = page.locator('.markdown-code[data-language="json"]').first();
  await expect(jsonBlock.locator('code .tok-prop').first()).toBeVisible();

  // Verify horizontal overflow on long LaTeX block disappears when Wrap lines is toggled.
  const overflowBefore = await latexBlock.evaluate(el => {
    const pre = el.querySelector('pre');
    return pre.scrollWidth > pre.clientWidth;
  });
  assert.equal(overflowBefore, true, 'Long LaTeX block should overflow before wrap');

  const wrapButton = latexBlock.locator('.markdown-code-wrap');
  await expect(wrapButton).toHaveAttribute('aria-pressed', 'false');
  await wrapButton.click();
  await expect(wrapButton).toHaveAttribute('aria-pressed', 'true');
  await expect(latexBlock).toHaveAttribute('data-wrap', 'true');
  const overflowAfter = await latexBlock.evaluate(el => {
    const pre = el.querySelector('pre');
    return pre.scrollWidth > pre.clientWidth + 1;
  });
  assert.equal(overflowAfter, false, 'Long LaTeX block should not overflow horizontally when wrapped');

  // Screenshot: Table + highlighted & wrapped code blocks (light).
  await page.locator('.message[data-item-id="markdown-rich-task:turn1:msg1:0"]').scrollIntoViewIfNeeded();
  await page.screenshot({ animations: 'disabled', path: path.join(SCREENSHOT_DIR, 'ws2-table-and-code-light.png') });

  // Open Table Copy Menu and capture screenshot.
  const tableMenuTrigger = tableWrap.locator('.markdown-table-copy');
  await tableMenuTrigger.click();
  const tableMenu = page.locator('.action-menu.markdown-table-menu:popover-open');
  await expect(tableMenu).toBeVisible();
  await expect(tableMenu.getByRole('menuitem', { name: 'Copy as Markdown' })).toBeVisible();
  await expect(tableMenu.getByRole('menuitem', { name: 'Copy as LaTeX' })).toBeVisible();
  await expect(tableMenu.getByRole('menuitem', { name: 'Copy as CSV' })).toBeVisible();
  await expect(tableMenu.getByRole('menuitem', { name: 'Copy as HTML' })).toBeVisible();
  await expect(tableMenu.getByRole('menuitem', { name: 'Copy as PNG' })).toBeVisible();
  await page.screenshot({ animations: 'disabled', path: path.join(SCREENSHOT_DIR, 'ws2-table-menu-open-light.png') });

  // Exercise every table copy format and verify clipboard writes + check feedback.
  await tableMenu.getByRole('menuitem', { name: 'Copy as Markdown' }).click();
  await expect(tableWrap.locator('.markdown-table-copy-inner')).toHaveAttribute('data-copied', '');

  await tableMenuTrigger.click();
  await tableMenu.getByRole('menuitem', { name: 'Copy as LaTeX' }).click();
  await expect(tableWrap.locator('.markdown-table-copy-inner')).toHaveAttribute('data-copied', '');

  await tableMenuTrigger.click();
  await tableMenu.getByRole('menuitem', { name: 'Copy as CSV' }).click();

  await tableMenuTrigger.click();
  await tableMenu.getByRole('menuitem', { name: 'Copy as HTML' }).click();

  await tableMenuTrigger.click();
  await tableMenu.getByRole('menuitem', { name: 'Copy as PNG' }).click();
  await expect.poll(() => page.evaluate(() => window.__itemWrites.length)).toBe(2);

  const textWrites = await page.evaluate(() => window.__textWrites);
  const itemWrites = await page.evaluate(() => window.__itemWrites);
  assert.equal(textWrites.length, 3, 'Expected Markdown, LaTeX, and CSV writes');
  assert.ok(textWrites[0].includes('| Method | Loss | Accuracy (%) |'), 'Markdown table header mismatch');
  assert.ok(textWrites[0].includes('| :--- | :---: | ---: |'), 'Markdown alignment mismatch');
  assert.ok(textWrites[1].includes('\\begin{tabular}{lcr}'), 'LaTeX tabular mismatch');
  assert.ok(textWrites[1].includes('\\toprule') && textWrites[1].includes('\\bottomrule'), 'LaTeX booktabs mismatch');
  assert.ok(textWrites[1].includes('Baseline \\& A'), 'LaTeX escaping mismatch');
  assert.ok(textWrites[1].includes('Papilot\\_v2'), 'LaTeX underscore escaping mismatch');
  assert.ok(textWrites[2].includes('Method,Loss,Accuracy (%)'), 'CSV header mismatch');

  assert.equal(itemWrites.length, 2, 'Expected HTML and PNG ClipboardItem writes');
  assert.ok(itemWrites[0][0]['text/html'].includes('<table style="border-collapse:collapse">'), 'HTML clipboard flavor mismatch');
  assert.match(itemWrites[1][0]['image/png'], /^blob:image\/png:[1-9]\d*$/, 'PNG clipboard blob should be non-empty');

  // 2. Mermaid Diagram Rendering + Diagram/Code Toggle + Invalid Syntax Graceful Fallback
  const mermaidBlocks = page.locator('.markdown-mermaid');
  await expect(mermaidBlocks).toHaveCount(2);
  const validMermaid = mermaidBlocks.nth(0);
  const invalidMermaid = mermaidBlocks.nth(1);

  await validMermaid.scrollIntoViewIfNeeded();
  await expect(validMermaid.locator('.markdown-mermaid-svg-host svg')).toBeVisible({ timeout: 10_000 });
  await expect(invalidMermaid.locator('.markdown-mermaid-error-caption')).toBeVisible({ timeout: 10_000 });
  await expect(invalidMermaid.locator('pre')).toContainText('notAValidDiagramType');

  await page.locator('.message[data-item-id="markdown-rich-task:turn2:msg2:0"]').scrollIntoViewIfNeeded();
  await page.screenshot({ animations: 'disabled', path: path.join(SCREENSHOT_DIR, 'ws2-mermaid-diagram-light.png') });

  // Toggle valid Mermaid to source code and back to diagram.
  const toggleBtn = validMermaid.locator('.markdown-mermaid-toggle');
  await expect(toggleBtn).toHaveAccessibleName('Show code');
  await toggleBtn.click();
  await expect(validMermaid).toHaveAttribute('data-view', 'code');
  await expect(validMermaid.locator('pre')).toContainText('flowchart LR');
  await expect(toggleBtn).toHaveAccessibleName('Show diagram');
  await toggleBtn.click();
  await expect(validMermaid).toHaveAttribute('data-view', 'diagram');
  await expect(validMermaid.locator('.markdown-mermaid-svg-host svg')).toBeVisible({ timeout: 10_000 });

  // Expand Mermaid diagram into Lightbox and close with Escape.
  await validMermaid.locator('.markdown-mermaid-expand-trigger').click();
  const lightbox = page.locator('dialog.image-lightbox-dialog');
  await expect(lightbox).toBeVisible();
  await expect(lightbox.locator('.image-lightbox-name')).toHaveText('diagram.svg');
  await page.keyboard.press('Escape');
  await expect(lightbox).toBeHidden();

  // Verify Chat Find reveals hidden Mermaid diagram source synchronously and highlights visible code.
  const modKey = process.platform === 'darwin' ? 'Meta' : 'Control';
  await page.locator('#conversation-panel textarea').click();
  await page.keyboard.press(`${modKey}+f`);
  const findInput = page.locator('.chat-find input');
  await expect(findInput).toBeVisible();
  await findInput.fill('LaTeX Compiler');
  await expect(validMermaid).toHaveAttribute('data-view', 'code');
  await expect(validMermaid.locator('pre')).toContainText('LaTeX Compiler');
  await expect.poll(() => page.evaluate(() => {
    const hl = CSS.highlights?.get('chat-search-current');
    if (!hl || hl.size === 0) return false;
    for (const range of hl) {
      if (range.startContainer.isConnected && range.startContainer.parentElement?.closest('.markdown-mermaid pre')) {
        return true;
      }
    }
    return false;
  })).toBe(true);
  await page.keyboard.press('Escape');
  await expect(page.locator('.chat-find')).toHaveCount(0);
  await toggleBtn.click();
  await expect(validMermaid).toHaveAttribute('data-view', 'diagram');
  await expect(validMermaid.locator('.markdown-mermaid-svg-host svg')).toBeVisible({ timeout: 10_000 });

  // 3. Inline Image Thumbnails / Collage + Standalone Media + File Folding + Lightbox Navigation & Zoom
  const userTableMsg = page.locator('.message[data-item-id="user-table"]');
  await expect(userTableMsg).toHaveClass(/message-has-media-above/);
  const singleGallery = userTableMsg.locator('.message-media-above .message-image-gallery');
  await expect(singleGallery).toHaveAttribute('data-layout', 'single');
  await expect(singleGallery.locator('.attachment-image-tile')).toHaveCount(1);

  const mediaOnlyMsg = page.locator('.message[data-item-id="user-media-only"]');
  await expect(mediaOnlyMsg).toHaveClass(/message-media-only/);
  await expect(mediaOnlyMsg.locator('.message-body')).toHaveCount(0);
  const bannerImg = mediaOnlyMsg.locator('.message-media-standalone .attachment-image-tile img');
  await expect(bannerImg).toBeVisible();
  const bannerAspect = await bannerImg.evaluate(el => {
    const r = el.getBoundingClientRect();
    return r.width / r.height;
  });
  assert.ok(Math.abs(bannerAspect - 6.4) < 0.25, `Panoramic banner should keep natural 6.4:1 aspect ratio, got ${bannerAspect}`);

  const collageMessage = page.locator('.message[data-item-id="user-collage"]');
  await expect(collageMessage).toHaveClass(/message-has-media-above/);
  await collageMessage.scrollIntoViewIfNeeded();
  const trioGallery = collageMessage.locator('.message-media-above .message-image-gallery');
  await expect(trioGallery).toHaveAttribute('data-layout', 'trio');
  await expect(trioGallery.locator('.attachment-image-tile')).toHaveCount(3);
  await expect(trioGallery.locator('.attachment-image-tile').first()).toHaveAttribute('data-span-rows', '2');

  // Verify standalone media and collage right-align cleanly with right-aligned user bubbles.
  const alignCheck = await page.evaluate(() => {
    const collageRow = document.querySelector('.message[data-item-id="user-collage"]');
    const mediaOnlyRow = document.querySelector('.message[data-item-id="user-media-only"]');
    const collageGallery = collageRow?.querySelector('.message-media-above .message-image-gallery')?.getBoundingClientRect();
    const collageBubble = collageRow?.querySelector('.message-body')?.getBoundingClientRect();
    const standaloneGallery = mediaOnlyRow?.querySelector('.message-media-standalone .message-image-gallery')?.getBoundingClientRect();
    return {
      collageDelta: collageGallery && collageBubble ? Math.abs(collageGallery.right - collageBubble.right) : 999,
      standaloneDelta: standaloneGallery && collageBubble ? Math.abs(standaloneGallery.right - collageBubble.right) : 999,
    };
  });
  assert.ok(alignCheck.collageDelta <= 2, `Collage right edge should align with user bubble: ${JSON.stringify(alignCheck)}`);
  assert.ok(alignCheck.standaloneDelta <= 2, `Standalone media right edge should align with user bubble: ${JSON.stringify(alignCheck)}`);

  // Verify non-image files > 4 fold to 3 + "Show 2 more" toggle.
  const fileLinks = collageMessage.locator('.message-file-attachments a.attachment');
  await expect(fileLinks).toHaveCount(3);
  const foldToggle = collageMessage.locator('.message-attachments-toggle');
  await expect(foldToggle).toHaveText('Show 2 more');
  await expect(foldToggle).toHaveAttribute('aria-expanded', 'false');

  await page.screenshot({ animations: 'disabled', path: path.join(SCREENSHOT_DIR, 'ws2-image-collage-light.png') });

  await foldToggle.click();
  await expect(fileLinks).toHaveCount(5);
  await expect(foldToggle).toHaveText('Show less');
  await expect(foldToggle).toHaveAttribute('aria-expanded', 'true');
  await foldToggle.click();
  await expect(fileLinks).toHaveCount(3);

  // Dark Mode Screenshots: Table & Code, Mermaid Diagram, and Open Image Lightbox.
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

  await tableWrap.evaluate(el => el.scrollIntoView({ block: 'start' }));
  await page.screenshot({ animations: 'disabled', path: path.join(SCREENSHOT_DIR, 'ws2-table-and-code-dark.png') });

  await page.locator('.message[data-item-id="markdown-rich-task:turn2:msg2:0"]').evaluate(el => el.scrollIntoView({ block: 'start' }));
  await page.screenshot({ animations: 'disabled', path: path.join(SCREENSHOT_DIR, 'ws2-mermaid-diagram-dark.png') });

  // Open 3-image collage in Lightbox in dark mode, test keyboard nav, zoom, and Escape close.
  await collageMessage.scrollIntoViewIfNeeded();
  await trioGallery.locator('.attachment-image-tile').first().click();
  await expect(lightbox).toBeVisible();
  await expect(lightbox.locator('.image-lightbox-name')).toHaveText('figure-1-overview.png');
  await expect(lightbox.locator('.image-lightbox-counter')).toHaveText('(1/3)');
  await expect(lightbox.locator('.image-lightbox-zoom-label')).toHaveText('100%');

  // Keyboard navigation Right -> Left
  await page.keyboard.press('ArrowRight');
  await expect(lightbox.locator('.image-lightbox-name')).toHaveText('figure-2-ablation.png');
  await expect(lightbox.locator('.image-lightbox-counter')).toHaveText('(2/3)');
  await page.keyboard.press('ArrowLeft');
  await expect(lightbox.locator('.image-lightbox-name')).toHaveText('figure-1-overview.png');

  // Zoom in -> screenshot -> Enter/Space toggle on viewport -> Reset zoom -> Backdrop click close
  await lightbox.getByRole('button', { name: 'Zoom in' }).click();
  await expect(lightbox.locator('.image-lightbox-zoom-label')).toHaveText('150%');
  await page.screenshot({ animations: 'disabled', path: path.join(SCREENSHOT_DIR, 'ws2-lightbox-open-dark.png') });
  const viewport = lightbox.locator('.image-lightbox-viewport');
  await viewport.focus();
  await page.keyboard.press('Enter');
  await expect(lightbox.locator('.image-lightbox-zoom-label')).toHaveText('100%');
  await page.keyboard.press('Space');
  await expect(lightbox.locator('.image-lightbox-zoom-label')).toHaveText('200%');
  await lightbox.getByRole('button', { name: 'Reset zoom' }).click();
  await expect(lightbox.locator('.image-lightbox-zoom-label')).toHaveText('100%');
  await lightbox.click({ position: { x: 10, y: 10 } });
  await expect(lightbox).toBeHidden();

  assert.deepEqual(errors, []);
  const highlightWarnings = warnings.filter(msg => msg.includes('Unknown highlighting tag'));
  assert.deepEqual(highlightWarnings, [], `Unexpected syntax highlighting warnings: ${highlightWarnings.join('; ')}`);
  assert.deepEqual(warnings, [], `Unexpected console warnings/errors: ${warnings.join('; ')}`);
  await context.close();
  console.log('PASS: rich markdown (table copy menu, syntax highlight, line wrap, mermaid + fallback, image collage + folding + lightbox) verified.');
} finally {
  await browser.close();
  await server.close();
}
