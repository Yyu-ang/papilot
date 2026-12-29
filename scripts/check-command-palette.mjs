import { readyRequirements } from './required-tools-fixture.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium } from '../engine/node_modules/playwright/index.mjs';
import { expect } from './playwright.mjs';

fs.mkdirSync('test-results', { recursive: true });
const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const origin = `http://127.0.0.1:${server.server.address().port}`;
const browser = await chromium.launch({
  channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome',
  headless: true,
});
const context = await browser.newContext({
  locale: 'en-US',
  colorScheme: 'light',
  viewport: { width: 1440, height: 900 },
});
context.setDefaultTimeout(15000);
const page = await context.newPage();
const errors = [];
page.on('pageerror', error => errors.push(error.message));

const now = Date.now();
const projects = [
  { id: 'paper-main', name: 'Scaling Sparse Attention', path: '/Users/alex/papers/sparse-attention', createdAt: now - 86_400_000 },
  { id: 'paper-rebuttal', name: 'ICML 2026 Rebuttal', path: '/Users/alex/papers/icml-rebuttal.md', createdAt: now - 43_200_000, origin: '/Users/alex/papers/icml-rebuttal.md' },
];
const tasks = [
  {
    id: 'task-1',
    projectId: 'paper-main',
    name: 'p-polish',
    title: 'Polish abstract and introduction',
    instructions: '',
    worktree: '/tmp/t1',
    threadId: null,
    turnId: null,
    agent: 'codex',
    model: null,
    status: 'reviewing',
    createdAt: now - 600_000,
    updatedAt: now - 180_000,
    feedbackCursor: 0,
    error: null,
    review: { state: 'reviewing', round: 1, counts: { pending: 3, commented: 0 } },
  },
  {
    id: 'task-2',
    projectId: 'paper-main',
    name: 'p-table',
    title: 'Tighten Table 2 ablation caption',
    instructions: '',
    worktree: '/tmp/t2',
    threadId: null,
    turnId: null,
    agent: 'claude',
    model: null,
    status: 'idle',
    createdAt: now - 3_600_000,
    updatedAt: now - 1_800_000,
    feedbackCursor: 0,
    error: null,
    review: { state: 'ready', round: 1, counts: { pending: 0, commented: 0 } },
  },
  {
    id: 'task-3',
    projectId: 'paper-main',
    name: 'p-archived',
    title: 'Old related work rewrite',
    instructions: '',
    worktree: '/tmp/t3',
    threadId: null,
    turnId: null,
    agent: 'writer',
    model: null,
    status: 'idle',
    createdAt: now - 172_800_000,
    updatedAt: now - 86_400_000,
    archivedAt: now - 50_000_000,
    feedbackCursor: 0,
    error: null,
    review: null,
  },
];
const runtime = {
  connected: true,
  authenticated: true,
  account: null,
  error: null,
  models: [{ id: 'gpt-5', name: 'GPT-5', isDefault: true, efforts: ['high'], defaultEffort: 'high' }],
};
const snapshot = {
  version: '0.17.2',
  csrf: 'fixture',
  projects,
  tasks,
  requests: [],
  runtime,
  runtimes: { codex: runtime, claude: runtime, writer: runtime },
};
const skills = [
  { id: 'polish', name: 'polish', title: 'Polish prose', description: 'Tighten academic prose while preserving meaning', icon: 'sparkles', source: 'builtin' },
  { id: 'ai-review', name: 'ai-review', title: 'AI Review', description: 'Leave peer-review comments on the manuscript PDF', icon: 'book', output: 'annotations', source: 'builtin' },
  { id: 'shorten', name: 'shorten', title: 'Shorten section', description: 'Trim text to fit page limits', icon: 'compress', source: 'builtin' },
];

await context.route('**/api/**', route => {
  const url = new URL(route.request().url());
  const json = data => route.fulfill({ json: data });
  if (url.pathname === '/api/runtime/requirements') return json(readyRequirements);
  if (url.pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
  if (url.pathname === '/api/state') return json(snapshot);
  if (url.pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
  if (url.pathname === '/api/updates') return json({ currentVersion: '0.17.2', latestVersion: '0.17.2', phase: 'idle', checkedAt: now, error: null, canUpdate: false });
  if (url.pathname === '/api/quick-model') return json({ choice: null });
  if (url.pathname === '/api/note-alternatives') return json({ noteAlternatives: true, noteAlternativeRange: 'few' });
  if (url.pathname === '/api/indirect-changes') return json({ indirectChanges: false });
  if (url.pathname.endsWith('/manuscript')) {
    return json({
      document: 'main.tex',
      annotations: [
        { id: 'note-1', projectId: 'paper-main', page: 1, quote: 'sparse attention', comment: 'Clarify scaling factor', createdAt: now - 60_000 },
      ],
      build: { status: 'ready', current: true, key: 'k1', document: 'main.tex', tree: 't1', pdf: true },
      git: { files: [{ path: 'main.tex', lines: '+4 -1' }] },
    });
  }
  if (url.pathname.endsWith('/manuscript/evidence')) return json({ key: 'k1', marks: [], running: false });
  if (url.pathname.endsWith('/items')) return json({ items: [] });
  if (url.pathname.endsWith('/files')) return json({ document: 'main.tex', files: ['main.tex', 'refs.bib'] });
  if (url.pathname.endsWith('/skills')) return json({ skills });
  if (url.pathname.endsWith('/note-results')) return json({ notes: [] });
  if (url.pathname.endsWith('/git')) return json({ remote: false, branch: 'main', upstream: null, ahead: 0, behind: 0, head: 'abc1234', files: [{ path: 'main.tex', lines: '+4 -1' }] });
  if (url.pathname.endsWith('/library')) return json({ entries: [], problems: 0, zotero: null, openalex: null });
  return json({});
});
await context.route('**/review/**', route =>
  route.fulfill({ contentType: 'text/html', body: '<html><body><main id="paper">PDF preview</main></body></html>' }),
);

try {
  await page.goto(origin, { waitUntil: 'networkidle' });
  await page.getByText('Scaling Sparse Attention').first().waitFor({ state: 'visible' });

  const isMac = process.platform === 'darwin';
  const toggleShortcut = isMac ? 'Meta+k' : 'Control+k';
  const palette = page.locator('dialog[data-command-palette="true"]');
  const input = palette.locator('.command-palette-input');
  const waitSettled = async () => {
    await expect(palette).toBeVisible();
    await page.waitForFunction(() => {
      const el = document.querySelector('dialog[data-command-palette="true"]');
      return Boolean(el && getComputedStyle(el).opacity === '1');
    });
  };

  // 1. Open Command Palette with Cmd/Ctrl+K in Light mode
  await page.keyboard.press(toggleShortcut);
  await waitSettled();
  await expect(input).toBeFocused();

  const lightMetrics = await palette.evaluate(el => {
    const dialog = el;
    const rect = dialog.getBoundingClientRect();
    const active = dialog.querySelector('.command-palette-item[data-active="true"]');
    const activeStyle = active ? getComputedStyle(active) : null;
    const headerIcon = dialog.querySelector('.command-palette-start-addon svg');
    const rowIcon = dialog.querySelector('.command-palette-icon svg');
    const inputEl = dialog.querySelector('.command-palette-input');
    const rowTitle = dialog.querySelector('.command-palette-title');
    const footer = dialog.querySelector('.command-palette-footer');
    return {
      isOpen: dialog.open,
      width: Math.round(rect.width),
      top: Math.round(rect.top),
      activeValue: active?.getAttribute('data-command-value'),
      activeBoxShadow: activeStyle?.boxShadow || '',
      footerText: footer?.textContent?.trim() || '',
      iconAlignDelta: headerIcon && rowIcon ? Math.abs(Math.round(headerIcon.getBoundingClientRect().left - rowIcon.getBoundingClientRect().left)) : 99,
      textAlignDelta: inputEl && rowTitle ? Math.abs(Math.round((inputEl.getBoundingClientRect().left + parseFloat(getComputedStyle(inputEl).paddingLeft)) - rowTitle.getBoundingClientRect().left)) : 99,
    };
  });
  assert.equal(lightMetrics.isOpen, true);
  assert.ok(lightMetrics.width >= 540 && lightMetrics.width <= 580, `Expected T3 width ~576px, got ${lightMetrics.width}`);
  assert.ok(lightMetrics.activeValue === 'action:new-task', `Expected first action active, got ${lightMetrics.activeValue}`);
  assert.ok(lightMetrics.activeBoxShadow.includes('inset'), `Expected T3 inset focus ring on active item, got ${lightMetrics.activeBoxShadow}`);
  assert.ok(lightMetrics.footerText.includes('Navigate') && lightMetrics.footerText.includes('Select') && lightMetrics.footerText.includes('Close'));
  assert.ok(lightMetrics.iconAlignDelta <= 1, `Header icon and list icon should align (delta=${lightMetrics.iconAlignDelta}px)`);
  assert.ok(lightMetrics.textAlignDelta <= 1, `Header input text and list title should align (delta=${lightMetrics.textAlignDelta}px)`);

  await page.screenshot({ path: 'test-results/command-palette-light.png' });

  // 1b. Scrolling to bottom then typing a broad query must reset scrollTop to 0 so the active first item stays visible
  const scrolledThenTyped = await palette.evaluate(el => {
    const list = el.querySelector('.command-palette-list');
    if (!list) return { scrolled: 0 };
    list.scrollTop = list.scrollHeight;
    return { scrolled: list.scrollTop };
  });
  assert.ok(scrolledThenTyped.scrolled > 0, `Expected palette list to be scrollable, got scrollTop=${scrolledThenTyped.scrolled}`);
  await input.fill('a');
  const afterQueryScroll = await palette.evaluate(el => {
    const list = el.querySelector('.command-palette-list');
    const active = el.querySelector('.command-palette-item[data-active="true"]');
    const listRect = list?.getBoundingClientRect();
    const activeRect = active?.getBoundingClientRect();
    return {
      scrollTop: list?.scrollTop ?? -1,
      activeVisible: Boolean(listRect && activeRect && activeRect.top >= listRect.top - 1 && activeRect.bottom <= listRect.bottom + 1),
    };
  });
  assert.equal(afterQueryScroll.scrollTop, 0, `Expected scrollTop=0 after typing query, got ${afterQueryScroll.scrollTop}`);
  assert.equal(afterQueryScroll.activeVisible, true, 'Expected first matching item to be visible after query change');
  await input.fill('');

  // 2. Test keyboard navigation + Theme submenu + swatches + Backspace back
  await input.fill('Change theme');
  await expect(palette.locator('[data-command-value="action:change-theme"]')).toHaveAttribute('data-active', 'true');
  await page.keyboard.press('Enter');
  await expect(palette.locator('.command-palette-back')).toBeVisible();
  await expect(palette.locator('.command-palette-footer')).toContainText('Backspace');
  await expect(palette.locator('.command-palette-footer')).toContainText('Close');
  await expect(palette.locator('.command-palette-swatch').first()).toBeVisible();
  await page.screenshot({ path: 'test-results/command-palette-theme-submenu.png' });

  // Typing inside submenu hides "Backspace Back" hint (since Backspace now edits text).
  await input.fill('ro');
  await expect(palette.locator('.command-palette-footer')).not.toContainText('Backspace');
  await input.fill('');
  await expect(palette.locator('.command-palette-footer')).toContainText('Backspace');

  // Backspace on empty submenu pops back to root and restores query
  await page.keyboard.press('Backspace');
  await expect(palette.locator('.command-palette-back')).toHaveCount(0);
  await expect(input).toHaveValue('Change theme');

  // 2b. Popping a submenu entered from a scrolled-down root item scrolls the restored item into view
  await input.fill('');
  const themeRow = palette.locator('[data-command-value="action:change-theme"]');
  await themeRow.scrollIntoViewIfNeeded();
  await themeRow.click();
  await expect(palette.locator('.command-palette-back')).toBeVisible();
  await page.keyboard.press('Backspace');
  await expect(palette.locator('.command-palette-back')).toHaveCount(0);
  await expect(themeRow).toHaveAttribute('data-active', 'true');
  const restoredVisible = await palette.evaluate(el => {
    const list = el.querySelector('.command-palette-list');
    const active = el.querySelector('[data-command-value="action:change-theme"]');
    const listRect = list?.getBoundingClientRect();
    const activeRect = active?.getBoundingClientRect();
    return Boolean(listRect && activeRect && activeRect.top >= listRect.top - 1 && activeRect.bottom <= listRect.bottom + 1);
  });
  assert.equal(restoredVisible, true, 'Expected restored submenu trigger to be scrolled into view on Backspace');

  // 3. Test ">" actions-only mode (including nested submenu items) & search results screenshot
  await input.fill('>');
  await expect(palette.locator('[data-command-value^="recent-task:"]')).toHaveCount(0);
  await expect(palette.locator('[data-command-value="action:new-task"]')).toBeVisible();
  await input.fill('>rose');
  await expect(palette.locator('[data-command-value="nested:action:change-theme:theme:rose"]')).toBeVisible();

  await input.fill('polish');
  await expect(palette.locator('[data-command-value="nested:action:run-skill:skill:polish"]')).toBeVisible();
  await expect(palette.locator('[data-command-value="task:task-1"]')).toBeVisible();
  // Title match ("Polish abstract and introduction") must rank above hidden keyword matches.
  await expect(palette.locator('[data-command-value="task:task-1"]')).toHaveAttribute('data-active', 'true');
  await page.screenshot({ path: 'test-results/command-palette-search.png' });

  // 4. Test single-word AND multi-word empty states
  await input.fill('zzz-no-match-anywhere');
  await expect(palette.locator('.command-palette-empty')).toBeVisible();
  await input.fill('zzzzz yyyyy');
  await expect(palette.locator('.command-palette-empty')).toBeVisible();

  // 4b. Test opening an archived task directly from search
  await input.fill('Old related work');
  const archivedTaskOption = palette.locator('[data-command-value="task:task-3"]');
  await expect(archivedTaskOption).toBeVisible();
  await archivedTaskOption.click();
  await expect(palette).toBeHidden();
  await expect(page.getByRole('heading', { level: 1, name: 'Old related work rewrite' })).toBeAttached();
  await page.keyboard.press(toggleShortcut);
  await waitSettled();

  // 5. Test Settings search jump ("zotero" -> Library settings)
  await input.fill('zotero');
  await expect(palette.locator('[data-command-value="setting:library"]')).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(palette).toBeHidden();
  await expect(page.locator('.settings-dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.settings-dialog')).toBeHidden();

  // 6. Switch to Dark mode via Command Palette nested search ("Change appearance: Dark")
  await page.keyboard.press(toggleShortcut);
  await expect(palette).toBeVisible();
  await input.fill('dark');
  const darkOption = palette.locator('[data-command-value="nested:action:change-appearance:appearance:dark"]');
  await expect(darkOption).toBeVisible();
  await darkOption.click();
  await expect(palette).toBeHidden();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');

  // Reopen in Dark mode and capture true-black OLED glass screenshot
  await page.keyboard.press(toggleShortcut);
  await waitSettled();
  await page.screenshot({ path: 'test-results/command-palette-dark.png' });

  // 7. Light dismiss via backdrop click (clear top area above dialog)
  await page.mouse.click(720, 40);
  await expect(palette).toBeHidden();

  // 8. Switch theme to Rose (dark) and capture screenshot to verify custom palette token harmony
  await page.keyboard.press(toggleShortcut);
  await waitSettled();
  await input.fill('rose');
  await palette.locator('[data-command-value="nested:action:change-theme:theme:rose"]').click();
  await expect(palette).toBeHidden();
  await page.keyboard.press(toggleShortcut);
  await waitSettled();
  await page.screenshot({ path: 'test-results/command-palette-rose-dark.png' });
  await page.keyboard.press('Escape');
  await expect(palette).toBeHidden();

  // 8b. Narrow tablet viewport (800x844): sidebar toggle uses narrow drawer state (`sidebarShown`)
  await page.setViewportSize({ width: 800, height: 844 });
  await page.keyboard.press(toggleShortcut);
  await waitSettled();
  await input.fill('task list');
  const toggleSidebarItem = palette.locator('[data-command-value="nested:action:view-layout:view:toggle-sidebar"]');
  await expect(toggleSidebarItem).toContainText('Show task list');
  await toggleSidebarItem.click();
  await expect(palette).toBeHidden();
  await expect(page.locator('.sidebar-toggle').first()).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press(toggleShortcut);
  await waitSettled();
  await input.fill('task list');
  await expect(toggleSidebarItem).toContainText('Hide task list');
  await toggleSidebarItem.click();
  await expect(palette).toBeHidden();
  await expect(page.locator('.sidebar-toggle').first()).toHaveAttribute('aria-expanded', 'false');

  // 9. Mobile viewport check (390x844)
  await page.setViewportSize({ width: 390, height: 844 });
  await page.keyboard.press(toggleShortcut);
  await waitSettled();
  const mobileMetrics = await palette.evaluate(el => {
    const rect = el.getBoundingClientRect();
    const item = el.querySelector('.command-palette-item');
    return {
      width: Math.round(rect.width),
      overflows: rect.right > window.innerWidth + 1,
      itemHeight: item ? Math.round(item.getBoundingClientRect().height) : 0,
    };
  });
  assert.equal(mobileMetrics.overflows, false, 'Command palette should not overflow mobile viewport');
  assert.ok(mobileMetrics.itemHeight >= 36, `Expected mobile touch item height >= 36px, got ${mobileMetrics.itemHeight}`);
  await page.screenshot({ path: 'test-results/command-palette-mobile.png' });

  assert.deepEqual(errors, [], `Page errors encountered: ${errors.join('; ')}`);
  console.log('PASS: Command palette UI, keyboard navigation, submenus, search, themes, and mobile verified');
} finally {
  await browser.close();
  await server.close();
}
