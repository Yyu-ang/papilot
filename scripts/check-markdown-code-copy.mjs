import { readyRequirements } from './required-tools-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';

fs.mkdirSync('test-results', { recursive: true });
const server = Fastify();
await server.register(staticFiles, { root: path.resolve(process.env.PAPILOT_WEB_DIST || 'dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const origin = `http://127.0.0.1:${server.server.address().port}`;
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });

const shortCode = 'npm run build';
const multilineCode = [
  '\\begin{equation}',
  '  \\mathcal{L}(\\theta) = \\sum_{i=1}^{n} \\ell(f_\\theta(x_i), y_i)',
  '',
  '  % Preserves indentation and internal blank lines',
  '\\end{equation}',
].join('\n');
const longCode = '\\newcommand{\\veryLongManuscriptMacro}[2]{\\ensuremath{\\operatorname{argmax}_{#1 \\in \\mathcal{X}_{\\text{train}}} \\left\\| #2 - \\hat{y}_{#1} \\right\\|_2^2 + \\lambda \\Omega(#1)}}';

const assistantMarkdown = [
  'Use `npm test` to verify locally, or copy one of the snippets below:',
  '',
  '```bash',
  shortCode,
  '```',
  '',
  '```latex',
  multilineCode,
  '```',
  '',
  '```latex',
  longCode,
  '```',
  '',
  '```',
  '```',
].join('\n');

const task = {
  id: 'code-copy-task',
  projectId: 'paper',
  agent: 'claude',
  name: 'code-copy',
  title: 'Check LaTeX equation snippets',
  instructions: 'Share the equation and macro definitions.',
  worktree: '/tmp/paper',
  threadId: 'thread',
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
const items = [
  { id: 'user-1', taskId: task.id, type: 'user', text: 'Please share the build command and LaTeX macro.', createdAt: 1793935580000 },
  { id: 'code-copy-task:turn:msg_1:0', taskId: task.id, type: 'assistant', status: 'completed', text: assistantMarkdown, createdAt: 1793935585000 },
];

async function setupRoutes(page) {
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    const json = data => route.fulfill({ json: data });
    if (url.pathname === '/api/runtime/requirements') return json(readyRequirements);
    if (url.pathname === '/api/task-center') return json({ tasks: [], active: 0 });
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
    throw Error(`Unexpected fixture request ${url.pathname}`);
  });
}

async function installClipboardStub(page) {
  await page.addInitScript(() => {
    const writes = [];
    let fail = false;
    window.__clipboardWrites = writes;
    window.__setClipboardFail = next => { fail = next; };
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async text => {
          if (fail) throw new Error('Clipboard denied');
          writes.push(text);
        },
      },
    });
    const origExec = document.execCommand?.bind(document);
    document.execCommand = command => {
      if (command === 'copy' && fail) return false;
      return origExec ? origExec(command) : false;
    };
  });
}

async function placeChatFull(page) {
  await page.locator('.panel-group:has(#conversation-panel)').getByRole('button', { name: /^Panel position/ }).click();
  await page.getByRole('menuitemradio', { name: 'Fill the window', exact: true }).click();
  await expect(page.locator('.panel-layout')).toHaveAttribute('data-filled');
}

const errors = [];

try {
  // 1. Desktop light mode: hover reveal, copy exact text, repeat click, failure, live i18n, geometry.
  const desktopContext = await browser.newContext({ locale: 'en-US', colorScheme: 'light', viewport: { width: 1200, height: 780 } });
  const page = await desktopContext.newPage();
  page.on('pageerror', error => errors.push(`desktop: ${error.message}`));
  await installClipboardStub(page);
  await setupRoutes(page);

  await page.goto(origin);
  await placeChatFull(page);

  const blocks = page.locator('.markdown-code');
  await expect(blocks).toHaveCount(4);
  // Empty fenced block renders without a Copy button.
  await expect(blocks.nth(3).locator('.markdown-code-copy')).toHaveCount(0);

  // Inline code does not get a copy button, and <pre> never contains button text.
  const preTexts = await page.locator('.markdown-code pre').allTextContents();
  for (const preText of preTexts) {
    assert.doesNotMatch(preText, /\bCopy\b|\bCopied\b/);
  }

  // Seamless T3-style header: subtle always-visible ghost icon button, language label, no horizontal divider line.
  await page.mouse.move(4, 4);
  const firstBlock = blocks.nth(0);
  const firstButton = firstBlock.locator('.markdown-code-copy');
  await expect(firstBlock.locator('.markdown-code-lang')).toHaveText('bash');
  await expect(firstBlock.locator('.markdown-code-actions')).toHaveCSS('border-bottom-width', '0px');
  await expect(firstButton).toBeVisible();
  await expect(firstButton).toHaveAccessibleName('Copy code');
  await expect(firstButton).toHaveAttribute('title', 'Copy code');

  // Short 1-line block: button meets >= 24x24 target size and sits in its own seamless non-overlapping row above <pre>.
  const shortGeometry = await firstBlock.evaluate(block => {
    const button = block.querySelector('.markdown-code-copy').getBoundingClientRect();
    const pre = block.querySelector('pre').getBoundingClientRect();
    const blockRect = block.getBoundingClientRect();
    return {
      button: { left: button.left, right: button.right, top: button.top, bottom: button.bottom, width: button.width, height: button.height },
      pre: { top: pre.top, bottom: pre.bottom },
      block: { left: blockRect.left, right: blockRect.right, top: blockRect.top, bottom: blockRect.bottom },
    };
  });
  assert.ok(shortGeometry.button.width >= 24 && shortGeometry.button.height >= 24, `Target too small: ${JSON.stringify(shortGeometry.button)}`);
  assert.ok(shortGeometry.button.bottom <= shortGeometry.pre.top + 1, `Short block Copy button overlaps <pre>: ${JSON.stringify(shortGeometry)}`);
  assert.ok(shortGeometry.button.top >= shortGeometry.block.top && shortGeometry.button.bottom <= shortGeometry.block.bottom, `Button escapes block: ${JSON.stringify(shortGeometry)}`);

  // Long horizontally scrolling block: scrolls horizontally and action row never overlaps <pre> even in wide locales.
  const longBlock = blocks.nth(2);
  await longBlock.hover();
  const longGeometry = await longBlock.evaluate(block => {
    const pre = block.querySelector('pre');
    const overflows = pre.scrollWidth > pre.clientWidth;
    pre.scrollLeft = pre.scrollWidth;
    const button = block.querySelector('.markdown-code-copy').getBoundingClientRect();
    const preRect = pre.getBoundingClientRect();
    return {
      overflows,
      scrollLeft: pre.scrollLeft,
      buttonBottom: button.bottom,
      preTop: preRect.top,
    };
  });
  assert.equal(longGeometry.overflows, true, 'Long code block should overflow horizontally');
  assert.ok(longGeometry.buttonBottom <= longGeometry.preTop + 1, `Long block Copy button overlaps <pre>: ${JSON.stringify(longGeometry)}`);

  // Click Copy on all three blocks and verify exact copied text and icon/status feedback.
  await firstButton.click();
  await expect(firstButton).toHaveAttribute('data-copied', '');
  await expect(firstButton).toHaveAccessibleName('Copied');
  await expect(firstButton).toHaveAttribute('title', 'Copied');
  await expect(firstBlock.locator('[role="status"]')).toHaveText('Copied');

  // Capture desktop light screenshot showing Copied state (block 1), idle icon state (block 2), and long block (block 3).
  await blocks.nth(1).hover();
  await page.screenshot({ animations: 'disabled', path: 'test-results/markdown-code-copy-desktop-light.png' });

  // Wait for copied state on block 1 to reset cleanly.
  await expect(firstButton).not.toHaveAttribute('data-copied', '', { timeout: 3000 });
  await expect(firstButton).toHaveAccessibleName('Copy code');
  await expect(firstBlock.locator('[role="status"]')).toHaveText('');

  // Repeat click alternates the status message with NBSP for VoiceOver repeated announcements.
  await firstButton.click();
  const repeatAnnouncement = await firstBlock.locator('[role="status"]').textContent();
  assert.equal(repeatAnnouncement, 'Copied\u00a0');

  // Copy multiline & long blocks and verify exact text (no trailing extra newline, indentation preserved).
  await blocks.nth(1).locator('.markdown-code-copy').click();
  await blocks.nth(2).locator('.markdown-code-copy').click();

  const writes = await page.evaluate(() => window.__clipboardWrites);
  assert.deepEqual(writes, [shortCode, shortCode, multilineCode, longCode]);

  // Failure path: shows Copy failed and announces in live region without disabling button,
  // AND preserves keyboard focus on the Copy button after the HTTP execCommand fallback runs.
  await page.evaluate(() => window.__setClipboardFail(true));
  const longCopyBtn = blocks.nth(2).locator('.markdown-code-copy');
  await longCopyBtn.focus();
  await longCopyBtn.press('Enter');
  await expect(longCopyBtn).toHaveAttribute('data-failed', '');
  await expect(longCopyBtn).toHaveText('Copy failed');
  await expect(longCopyBtn).toBeEnabled();
  await expect(longCopyBtn).toBeFocused();
  await expect(blocks.nth(2).locator('[role="status"]')).toHaveText('Copy failed');
  // Verify wide localized feedback (German) stays above <pre> without overlapping at max scroll.
  await page.evaluate(() => {
    localStorage.setItem('papilot:language', 'de');
    window.dispatchEvent(new StorageEvent('storage', { key: 'papilot:language', newValue: 'de' }));
  });
  await expect(longCopyBtn).toContainText('Kopieren');
  const deRect = await blocks.nth(2).evaluate(block => {
    const pre = block.querySelector('pre');
    pre.scrollLeft = pre.scrollWidth;
    const btn = block.querySelector('.markdown-code-copy').getBoundingClientRect();
    const preRect = pre.getBoundingClientRect();
    return { btnBottom: btn.bottom, preTop: preRect.top };
  });
  assert.ok(deRect.btnBottom <= deRect.preTop + 1, `German failure label overlaps <pre>: ${JSON.stringify(deRect)}`);
  await page.evaluate(() => window.__setClipboardFail(false));

  // Live language switch updates already-rendered memoized Markdown code block buttons.
  await page.evaluate(() => {
    localStorage.setItem('papilot:language', 'zh-Hans');
    window.dispatchEvent(new StorageEvent('storage', { key: 'papilot:language', newValue: 'zh-Hans' }));
  });
  await expect(blocks.nth(1).locator('.markdown-code-copy')).toHaveAccessibleName('复制代码', { timeout: 3000 });
  await expect(blocks.nth(1).locator('.markdown-code-copy')).toHaveAttribute('title', '复制代码');
  await page.evaluate(() => {
    localStorage.setItem('papilot:language', 'en');
    window.dispatchEvent(new StorageEvent('storage', { key: 'papilot:language', newValue: 'en' }));
  });
  await expect(blocks.nth(1).locator('.markdown-code-copy')).toHaveAccessibleName('Copy code');

  // 2. Desktop dark mode screenshot.
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await blocks.nth(0).locator('.markdown-code-copy').click();
  await blocks.nth(1).hover();
  await page.screenshot({ animations: 'disabled', path: 'test-results/markdown-code-copy-desktop-dark.png' });
  await desktopContext.close();

  // 3. Mobile 390px and 320px viewports: always-visible touch-friendly button above <pre>, zero overlap, zero overflow.
  for (const width of [390, 320]) {
    const mobileContext = await browser.newContext({
      locale: 'en-US',
      colorScheme: 'light',
      viewport: { width, height: 844 },
      hasTouch: true,
    });
    const mobilePage = await mobileContext.newPage();
    mobilePage.on('pageerror', error => errors.push(`mobile-${width}: ${error.message}`));
    await installClipboardStub(mobilePage);
    await setupRoutes(mobilePage);

    await mobilePage.goto(origin);
    await mobilePage.locator('.view-selector').getByRole('button', { name: 'Chat', exact: true }).click();
    const mobileBlocks = mobilePage.locator('.markdown-code');
    await expect(mobileBlocks).toHaveCount(4);
    await expect(mobileBlocks.first()).toBeVisible();
    await expect(mobileBlocks.nth(3).locator('.markdown-code-copy')).toHaveCount(0);

    for (let i = 0; i < 3; i++) {
      const block = mobileBlocks.nth(i);
      const button = block.locator('.markdown-code-copy');
      await expect(button).toBeVisible();
      const rect = await block.evaluate(el => {
        const btn = el.querySelector('.markdown-code-copy').getBoundingClientRect();
        const pre = el.querySelector('pre').getBoundingClientRect();
        return {
          btnWidth: btn.width,
          btnHeight: btn.height,
          btnBottom: btn.bottom,
          preTop: pre.top,
        };
      });
      assert.ok(rect.btnWidth >= 44 && rect.btnHeight >= 36, `Mobile ${width}px touch target too small: ${JSON.stringify(rect)}`);
      assert.ok(rect.btnBottom <= rect.preTop + 1, `Mobile ${width}px button overlaps <pre>: ${JSON.stringify(rect)}`);
    }

    // Tap Copy on block 0 on mobile and verify exact text copied.
    await mobileBlocks.nth(0).locator('.markdown-code-copy').click();
    await expect(mobileBlocks.nth(0).locator('.markdown-code-copy')).toHaveAttribute('data-copied', '');
    await expect(mobileBlocks.nth(0).locator('.markdown-code-copy')).toHaveAccessibleName('Copied');
    const mobileWrites = await mobilePage.evaluate(() => window.__clipboardWrites);
    assert.deepEqual(mobileWrites, [shortCode]);

    const pageOverflow = await mobilePage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.equal(pageOverflow, false, `Horizontal page overflow on ${width}px viewport`);

    await mobilePage.screenshot({ animations: 'disabled', path: `test-results/markdown-code-copy-mobile-${width}.png` });
    await mobileContext.close();
  }

  assert.deepEqual(errors, []);
  console.log('PASS: fenced code block Copy button verified across desktop light/dark, mobile 390px/320px, keyboard/hover reveal, scrolling geometry, failure state, and live language switch.');
} finally {
  await browser.close();
  await server.close();
}
