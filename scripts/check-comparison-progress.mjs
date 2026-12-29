import { readyRequirements } from './required-tools-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';

const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('pageerror', error => errors.push(error.message));
const job = { id: 'build', status: 'running', phase: 'snapshot', createdAt: Date.now() - 300_000 };
const task = { id: 'progress-task', projectId: 'paper', agent: 'codex', name: 'p-task', title: '根据批注修改第一章引言用词与格式', instructions: '', worktree: '/tmp/paper', threadId: 'thread', turnId: null, model: null, status: 'building', createdAt: 1, updatedAt: 1, feedbackCursor: 0, error: null, pendingBuild: { requestId: 'request', job: job.id, runs: [], sendBack: false, restarts: 0 }, review: { state: 'building', round: null, counts: {}, job } };
const snapshot = { version: 'test', csrf: 'fixture', projects: [{ id: 'paper', name: 'Thesis', path: '/tmp/paper', createdAt: 1 }], tasks: [task], requests: [], runtime: { connected: true, authenticated: true, models: [] } };
await page.addInitScript(() => {
  localStorage.setItem('papilot:task', 'progress-task');
  localStorage.setItem('papilot:language', 'zh-Hans');
});
await page.route('**/api/**', async route => {
  const url = new URL(route.request().url()), json = value => route.fulfill({ json: value });
  if (url.pathname === '/api/runtime/requirements') return route.fulfill({ json: readyRequirements });
  if (url.pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
  if (url.pathname === '/api/state') return json(snapshot);
  if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
  if (url.pathname.endsWith('/updates')) return json({ currentVersion: 'test', phase: 'idle', canUpdate: false });
  if (url.pathname.endsWith('/indirect-changes')) return json({ indirectChanges: false });
  if (url.pathname === '/api/note-alternatives') return route.fulfill({ json: { noteAlternatives: true, noteAlternativeRange: 'few' } });
  if (url.pathname.endsWith('/quick-notes')) return json({ quickNotes: null });
  if (url.pathname.endsWith('/files')) return json({ document: null, files: [] });
  if (url.pathname.endsWith('/skills')) return json({ skills: [] });
  if (url.pathname.endsWith('/items')) return json({ items: [{ id: 'answer', taskId: task.id, type: 'assistant', text: '已根据 5 条批注完成修改。', createdAt: 2 }] });
  if (url.pathname.endsWith('/note-results')) return json({ notes: [] });
  if (url.pathname.endsWith('/manuscript')) return json({ annotations: [], build: { status: 'building' }, git: { files: [] } });
  if (url.pathname.endsWith('/git')) return json({ files: [], branch: 'main', ahead: 0, behind: 0 });
  throw new Error(`Unexpected request: ${url.pathname}`);
});
await page.route('**/review/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><div id="root"><main id="paper">Review ready</main></div></body></html>' }));
const placeholder = page.locator('.review-placeholder');
try {
  await page.goto(`http://127.0.0.1:${server.server.address().port}`);
  // Queued comparison job shows Queued in both review pane and chat tab;
  // a stale job from an earlier build stays Running until the new job attaches.
  const chatTab = page.locator(`[data-tab="chat:${task.id}"]`);
  job.status = 'queued';
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(placeholder).toContainText('排队中');
  await expect(chatTab.locator('.panel-tab-queued[role="img"]')).toHaveAttribute('aria-label', '排队中');
  await expect(chatTab.locator('.panel-tab-working')).toHaveCount(0);
  task.pendingBuild = { ...task.pendingBuild, job: undefined, requestId: 'stale-check' };
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(placeholder).toContainText('正在检查文档是否有改动');
  await expect(chatTab.locator('.panel-tab-working[role="img"]')).toHaveAttribute('aria-label', '运行中');
  await expect(chatTab.locator('.panel-tab-queued')).toHaveCount(0);
  task.pendingBuild = { ...task.pendingBuild, job: job.id, requestId: 'request' };
  job.status = 'running';
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));

  await expect(placeholder).toContainText('正在检查文档是否有改动');
  Object.assign(job, { phase: 'build', progress: { baseline: { step: 'tex', pass: 1, pages: 23, total: 180 } } });
  await expect(placeholder).toContainText('正在编译 PDF');
  await expect(placeholder).toContainText('第 23 / 180 页');
  await expect(placeholder).toContainText('已用时间：5:');
  const elapsed = await page.locator('.comparison-elapsed').textContent();
  await expect(page.locator('.comparison-elapsed')).not.toHaveText(elapsed);
  job.progress.baseline.pages = 32;
  job.progress.revised = { step: 'tex', pass: 2, pages: 15, total: 181 };
  await expect(placeholder).toContainText('第 32 / 180 页');
  await expect(placeholder).toContainText('第 15 / 181 页');
  await expect(page.getByRole('progressbar', { name: '修改后' })).toHaveAttribute('value', '15');
  fs.mkdirSync('test-results', { recursive: true });
  await page.screenshot({ path: 'test-results/comparison-progress.png' });
  job.progress.revised = { step: 'bibliography', pass: 2, pages: 15, total: 181 };
  delete job.progress.baseline;
  await expect(placeholder).toContainText('正在处理参考文献');
  await expect(page.locator('.comparison-build')).toHaveCount(1);
  Object.assign(job, { phase: 'render', progress: undefined });
  await expect(placeholder).toContainText('正在对比排版后的页面');
  await expect(page.locator('.comparison-build')).toHaveCount(0);

  // A new request must not display the previous job's elapsed time or phase.
  task.pendingBuild = { ...task.pendingBuild, job: undefined, requestId: 'new' };
  await expect(placeholder).toContainText('正在检查文档是否有改动');
  await expect(page.locator('.comparison-elapsed')).toHaveCount(0);
  task.pendingBuild.job = job.id;
  task.status = 'failed'; task.error = 'Compiler failed'; job.status = 'failed';
  await expect(placeholder.getByRole('button', { name: '生成 PDF 对比' })).toBeVisible();
  await expect(page.locator('.comparison-progress')).toHaveCount(0);
  await expect(page.locator('.task-error')).toContainText('Compiler failed');

  task.status = 'reviewing'; task.error = null; task.pendingBuild = null;
  task.review.state = 'reviewing'; task.review.round = 1; task.review.counts = { pending: 2 }; job.status = 'done';
  await expect(page.locator('iframe')).toBeVisible();
  await expect(placeholder).toHaveCount(0);

  // Verify tab status indicator transitions, reduced-motion, contrast, and forced-colors visibility.
  const statusPage = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 900 } });
  statusPage.on('pageerror', error => errors.push(error.message));
  const tabA = { ...task, id: 'tab-a', name: 'tab-a', title: 'Alpha task', status: 'queued', updatedAt: 10, error: null, pendingBuild: null, review: null };
  const tabB = { ...task, id: 'tab-b', name: 'tab-b', title: 'Beta task', status: 'running', updatedAt: 11, error: null, pendingBuild: null, review: null };
  const tabC = { ...task, id: 'tab-c', name: 'tab-c', title: 'Gamma task', status: 'waiting_input', updatedAt: 12, error: null, pendingBuild: null, review: null };
  const statusSnapshot = {
    version: 'test', csrf: 'fixture',
    projects: [{ id: 'paper', name: 'Thesis', path: '/tmp/paper', createdAt: 1 }],
    tasks: [tabA, tabB, tabC], requests: [],
    runtime: { connected: true, authenticated: true, models: [] },
  };
  await statusPage.addInitScript(() => {
    localStorage.setItem('papilot:task', 'tab-a');
    localStorage.setItem('papilot:language', 'en');
  });
  await statusPage.route('**/api/**', async route => {
    const url = new URL(route.request().url()), json = value => route.fulfill({ json: value });
    if (url.pathname === '/api/runtime/requirements') return json(readyRequirements);
    if (url.pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
    if (url.pathname === '/api/state') return json(statusSnapshot);
    if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (url.pathname.endsWith('/updates')) return json({ currentVersion: 'test', phase: 'idle', canUpdate: false });
    if (url.pathname.endsWith('/indirect-changes')) return json({ indirectChanges: false });
    if (url.pathname === '/api/note-alternatives') return json({ noteAlternatives: true, noteAlternativeRange: 'few' });
    if (url.pathname.endsWith('/quick-notes')) return json({ quickNotes: null });
    if (url.pathname.endsWith('/files')) return json({ document: null, files: [] });
    if (url.pathname.endsWith('/skills')) return json({ skills: [] });
    if (url.pathname.endsWith('/items')) return json({ items: [] });
    if (url.pathname.endsWith('/note-results')) return json({ notes: [] });
    if (url.pathname.endsWith('/manuscript')) return json({ annotations: [], build: { status: 'ready' }, git: { files: [] } });
    if (url.pathname.endsWith('/git')) return json({ files: [], branch: 'main', ahead: 0, behind: 0 });
    throw new Error(`Unexpected request: ${url.pathname}`);
  });
  const syncStatus = async () => {
    tabA.updatedAt++;
    await statusPage.evaluate(() => window.dispatchEvent(new Event('focus')));
  };
  await statusPage.goto(`http://127.0.0.1:${server.server.address().port}`);
  const tabALoc = statusPage.locator('[data-tab="chat:tab-a"]');
  const tabBLoc = statusPage.locator('[data-tab="chat:tab-b"]');
  const tabCLoc = statusPage.locator('[data-tab="chat:tab-c"]');
  // Pin tabA and tabB open so all three status indicators render side by side in the tab strip.
  await tabALoc.locator('[role="tab"]').dblclick();
  await statusPage.locator('[data-task="tab-b"] .task-link').click();
  await tabBLoc.locator('[role="tab"]').dblclick();
  await statusPage.locator('[data-task="tab-c"] .task-link').click();

  // All 3 indicators shown simultaneously (queued, working, waiting_input without pending request).
  await expect(tabALoc.locator('.panel-tab-queued[role="img"]')).toHaveAttribute('aria-label', 'Queued');
  await expect(tabBLoc.locator('.panel-tab-working[role="img"]')).toHaveAttribute('aria-label', 'Running');
  await expect(tabCLoc.locator('.attention-dot[role="img"]')).toHaveAttribute('aria-label', 'Needs your reply');

  // Verify light and dark non-text contrast (>= 3:1) for queued dot and capture screenshots.
  for (const theme of ['light', 'dark']) {
    await statusPage.emulateMedia({ colorScheme: theme, forcedColors: 'none', reducedMotion: 'no-preference' });
    await expect(statusPage.locator('html')).toHaveAttribute('data-theme', theme);
    const ratio = await tabALoc.locator('.panel-tab-queued').evaluate(el => {
      const parse = value => (value.match(/\d+(\.\d+)?/g) || []).slice(0, 3).map(Number);
      const lum = ([r, g, b]) => [r, g, b].map(c => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
      const fg = lum(parse(getComputedStyle(el).borderTopColor));
      const bg = lum(parse(getComputedStyle(document.documentElement).getPropertyValue('--bg') ? getComputedStyle(el).backgroundColor : 'rgb(255,255,255)'));
      return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
    });
    assert.ok(ratio >= 3, `Queued tab indicator contrast in ${theme} theme (${ratio.toFixed(2)}:1) must be >= 3:1`);
    await statusPage.screenshot({ path: `test-results/tab-status-${theme}.png` });
  }

  // Verify reduced motion stops pulsing while keeping all 3 shapes distinguishable.
  await statusPage.emulateMedia({ colorScheme: 'light', forcedColors: 'none', reducedMotion: 'reduce' });
  const reducedShapes = await statusPage.evaluate(() => {
    const read = selector => {
      const s = getComputedStyle(document.querySelector(selector));
      return { anim: s.animationName, borderWidth: parseFloat(s.borderTopWidth), radius: s.borderRadius, transform: s.transform };
    };
    return {
      queued: read('[data-tab="chat:tab-a"] .panel-tab-queued'),
      working: read('[data-tab="chat:tab-b"] .panel-tab-working'),
      attention: read('[data-tab="chat:tab-c"] .attention-dot'),
    };
  });
  assert.equal(reducedShapes.working.anim, 'none', 'Working dot must not animate under prefers-reduced-motion: reduce');
  assert.ok(reducedShapes.queued.borderWidth > 0 && reducedShapes.working.borderWidth === 0, 'Queued ring and working dot must differ by shape under reduced motion');
  assert.notEqual(reducedShapes.attention.transform, 'none', 'Attention indicator must use a distinct diamond shape');

  // Verify forced-colors mode keeps all 3 indicators visible with system-color borders and distinct shapes.
  await statusPage.emulateMedia({ colorScheme: 'light', forcedColors: 'active', reducedMotion: 'reduce' });
  const forcedShapes = await statusPage.evaluate(() => {
    const read = selector => {
      const el = document.querySelector(selector);
      const s = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return { w: r.width, h: r.height, borderWidth: parseFloat(s.borderTopWidth), borderStyle: s.borderTopStyle, radius: s.borderRadius, transform: s.transform };
    };
    return {
      queued: read('[data-tab="chat:tab-a"] .panel-tab-queued'),
      working: read('[data-tab="chat:tab-b"] .panel-tab-working'),
      attention: read('[data-tab="chat:tab-c"] .attention-dot'),
    };
  });
  for (const [name, info] of Object.entries(forcedShapes)) {
    assert.ok(info.w >= 5 && info.h >= 5, `${name} indicator must have non-zero size in forced-colors`);
    assert.ok(info.borderWidth > 0 && info.borderStyle === 'solid', `${name} indicator must render a solid border in forced-colors`);
  }
  assert.ok(forcedShapes.queued.borderWidth < forcedShapes.working.borderWidth, 'Queued hollow ring and working solid dot must have distinct border widths in forced-colors');
  assert.notEqual(forcedShapes.attention.transform, 'none', 'Attention indicator must stay diamond-shaped in forced-colors');
  await statusPage.screenshot({ path: 'test-results/tab-status-forced-colors.png' });
  await statusPage.emulateMedia({ colorScheme: 'light', forcedColors: 'none', reducedMotion: 'no-preference' });

  // Transition tabA through preparing, building (queued vs running vs stale queued), pending-request precedence, and idle.
  tabA.status = 'preparing'; await syncStatus();
  await expect(tabALoc.locator('.panel-tab-working[role="img"]')).toHaveAttribute('aria-label', 'Running');

  tabA.status = 'building';
  tabA.pendingBuild = { requestId: 'r1', job: 'j1', runs: [], sendBack: false, restarts: 0 };
  tabA.review = { state: 'building', round: null, counts: {}, job: { id: 'j1', status: 'queued', phase: 'snapshot', createdAt: Date.now() } };
  await syncStatus();
  await expect(tabALoc.locator('.panel-tab-queued[role="img"]')).toHaveAttribute('aria-label', 'Queued');

  tabA.pendingBuild = { requestId: 'r2', job: undefined, runs: [], sendBack: false, restarts: 0 };
  await syncStatus();
  await expect(tabALoc.locator('.panel-tab-working[role="img"]')).toHaveAttribute('aria-label', 'Running');

  tabA.pendingBuild = { requestId: 'r2', job: 'j2', runs: [], sendBack: false, restarts: 0 };
  tabA.review = { state: 'building', round: null, counts: {}, job: { id: 'j2', status: 'running', phase: 'build', createdAt: Date.now() } };
  await syncStatus();
  await expect(tabALoc.locator('.panel-tab-working[role="img"]')).toHaveAttribute('aria-label', 'Running');

  // Pending request takes precedence over working/queued/idle statuses.
  statusSnapshot.requests = [{ id: 'req-1', taskId: 'tab-a', kind: 'approval', title: 'Approve command', createdAt: Date.now() }];
  for (const status of ['running', 'queued', 'building', 'idle']) {
    tabA.status = status; await syncStatus();
    await expect(tabALoc.locator('.attention-dot[role="img"]')).toHaveAttribute('aria-label', 'Needs your reply');
  }
  statusSnapshot.requests = [];
  tabA.status = 'idle'; tabA.pendingBuild = null; tabA.review = null; await syncStatus();
  await expect(tabALoc.locator('.attention-dot, .panel-tab-working, .panel-tab-queued')).toHaveCount(0);
  await statusPage.close();

  assert.deepEqual(errors, []);
  console.log('Comparison phases, live page counts, elapsed time, retry isolation, tab status transitions, reduced motion, contrast, forced colors and review completion passed.');
} finally {
  await browser.close();
  await server.close();
}
