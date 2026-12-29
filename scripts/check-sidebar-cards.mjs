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

const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const now = Date.now();
const min = 60_000;
const hr = 60 * min;

const makeTask = (id, overrides) => ({
  id,
  projectId: 'paper',
  agent: 'codex',
  name: id,
  title: id,
  instructions: 'Review the paper.',
  worktree: '/tmp/paper',
  threadId: id,
  turnId: null,
  status: 'reviewing',
  createdAt: now - 2 * hr,
  updatedAt: now - 10 * min,
  review: { state: 'ready', round: null, counts: { pending: 0, accepted: 0, rejected: 0, commented: 0 } },
  ...overrides,
});

const tasks = [
  makeTask('t-citations', {
    agent: undefined,
    mode: 'citations',
    citationCheck: { show: false, state: null },
    title: 'Citation check',
    status: 'reviewing',
    updatedAt: now - 26 * hr,
    review: null,
  }),
  makeTask('t-legacy', {
    agent: undefined,
    title: 'Legacy task without explicit agent field',
    status: 'idle',
    updatedAt: now - 24 * hr,
    review: null,
  }),
  makeTask('t-kimi', {
    agent: 'kimi',
    title: 'Audit appendix equations and boundary conditions',
    status: 'reviewing',
    updatedAt: now - 19 * hr,
    review: { state: 'done', round: null, counts: { pending: 0, accepted: 0, rejected: 0, commented: 0 } },
  }),
  makeTask('t-cursor', {
    agent: 'cursor',
    title: 'Polish introduction flow for NeurIPS submission',
    status: 'failed',
    updatedAt: now - 13 * hr,
    review: null,
  }),
  makeTask('t-antigravity', {
    agent: 'antigravity',
    title: 'Check ablation experiment metrics and figure captions',
    status: 'reviewing',
    updatedAt: now - 6 * hr,
    review: { state: 'ready', round: null, counts: { pending: 2, accepted: 0, rejected: 0, commented: 0 } },
  }),
  makeTask('t-codex', {
    agent: 'codex',
    title: 'Refine related work citations and table layout',
    status: 'reviewing',
    updatedAt: now - 2 * hr,
    delivery: { mode: 'commit', accepted: 'abc123' },
    review: { state: 'done', round: null, counts: { pending: 0, accepted: 4, rejected: 0, commented: 0 } },
  }),
  makeTask('t-claude', {
    agent: 'claude',
    title: 'Verify theorem proof in Section 4 with full rigor and notation alignment',
    status: 'running',
    updatedAt: now - 20_000,
    review: null,
  }),
  makeTask('t-papilot', {
    agent: 'papilot',
    title: 'Tighten abstract and contribution claims',
    status: 'reviewing',
    updatedAt: now - 3 * min,
    review: { state: 'ready', round: null, counts: { pending: 3, accepted: 1, rejected: 0, commented: 0 } },
  }),
];

const runtime = { connected: true, authenticated: true, installed: true, models: [] };
const missingRuntime = { connected: false, authenticated: false, installed: false, models: [] };
const snapshot = {
  version: 'test',
  csrf: 'fixture',
  projects: [{ id: 'paper', name: 'Attention Mechanics', path: '/tmp/paper' }],
  tasks,
  pinnedTaskIds: ['t-antigravity'],
  requests: [],
  runtime,
  runtimes: {
    papilot: runtime,
    claude: runtime,
    codex: runtime,
    antigravity: runtime,
    cursor: runtime,
    opencode: runtime,
    pi: runtime,
    copilot: runtime,
    grok: runtime,
    kimi: runtime,
    glm: runtime,
    deepseek: runtime,
    qwen: runtime,
    qoder: missingRuntime,
    codebuddy: missingRuntime,
    workbuddy: missingRuntime,
    zcode: missingRuntime,
  },
};

const routeApi = async route => {
  const url = new URL(route.request().url()), json = data => route.fulfill({ json: data });
  if (url.pathname === '/api/runtime/requirements') return json(readyRequirements);
  if (url.pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
  if (url.pathname === '/api/state') return json(snapshot);
  if (url.pathname === '/api/diagnostics') return json({ checks: [], ok: true });
  if (url.pathname.startsWith('/api/writer/')) return json({ providers: [], logins: [] });
  if (url.pathname === '/api/quick-model') return json({ model: null });
  if (url.pathname === '/api/updates') return json({ currentVersion: 'test', phase: 'idle', canUpdate: false });
  if (url.pathname === '/api/note-alternatives') return json({ noteAlternatives: true, noteAlternativeRange: 'few' });
  if (url.pathname === '/api/indirect-changes') return json({ indirectChanges: false });
  if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
  if (url.pathname.endsWith('/items')) return json({ items: [] });
  if (url.pathname.endsWith('/note-results')) return json({ notes: [] });
  if (url.pathname.endsWith('/files')) return json({ document: null, files: [] });
  if (url.pathname.endsWith('/skills')) return json({ skills: [] });
  if (url.pathname.endsWith('/git')) return json({ files: [], branch: 'main' });
  if (url.pathname.endsWith('/manuscript')) return json({ git: { files: [] }, annotations: [], build: { status: 'building', current: false } });
  if (url.pathname.includes('/library')) return json({ entries: [], problems: 0, citations: [] });
  if (url.pathname.includes('/citations')) return json({ citations: [], suggestions: [] });
  return json({});
};

function boxesOverlap(a, b, tolerance = 0.5) {
  return !(a.x + a.width <= b.x + tolerance || b.x + b.width <= a.x + tolerance || a.y + a.height <= b.y + tolerance || b.y + b.height <= a.y + tolerance);
}

const errors = [];
const url = `http://127.0.0.1:${server.server.address().port}`;

try {
  // 1. Desktop light mode
  const page = await browser.newPage({ locale: 'en-US', colorScheme: 'light', viewport: { width: 1200, height: 780 } });
  page.on('pageerror', err => errors.push(err.message));
  await page.route('**/api/**', routeApi);
  await page.goto(url);
  await expect(page.locator('.task-row')).toHaveCount(tasks.length);

  // Select the first non-pinned task (t-papilot) to inspect active card styling.
  await page.locator('[data-task="t-papilot"] .task-link').click();
  await expect(page.locator('[data-task="t-papilot"]')).toHaveClass(/\bactive\b/);
  await page.mouse.move(600, 300);

  // Assert active light card has pure white background and inset hairline ring.
  const activeLightStyle = await page.locator('[data-task="t-papilot"]').evaluate(el => {
    const cs = getComputedStyle(el);
    return { bg: cs.backgroundColor, shadow: cs.boxShadow, radius: cs.borderRadius };
  });
  assert.equal(activeLightStyle.bg, 'rgb(255, 255, 255)', 'active light card background should be white');
  assert.match(activeLightStyle.shadow, /inset/, 'active light card should have inset hairline ring');
  assert.equal(activeLightStyle.radius, '8px', 'task card should use 8px (--r-md) radius');

  // Verify 2-line layout and bottom-right agent brand icons across all tasks.
  const expectedBrands = [
    ['t-papilot', 'Papilot Writer'],
    ['t-claude', 'Claude'],
    ['t-codex', 'Codex'],
    ['t-antigravity', 'Antigravity'],
    ['t-cursor', 'Cursor'],
    ['t-kimi', 'Kimi'],
    ['t-legacy', 'Codex'],
  ];
  for (const [id, label] of expectedBrands) {
    const row = page.locator(`[data-task="${id}"]`);
    const titleBox = await row.locator('.task-title').boundingBox();
    const timeBox = await row.locator('.task-time').boundingBox();
    const statusBox = await row.locator('.status').boundingBox();
    const agent = row.locator('.task-agent');
    await expect(agent).toHaveAttribute('title', label);
    await expect(agent.locator('.sr-only')).toHaveText(label);
    const agentBox = await agent.boundingBox();
    assert.ok(titleBox && timeBox && statusBox && agentBox, `missing boxes on ${id}`);
    assert.ok(titleBox.height <= 22, `${id} title should stay 1 line, got ${titleBox.height}px`);
    assert.ok(timeBox.y >= titleBox.y + titleBox.height, `${id} meta line should sit below title`);
    assert.ok(statusBox.x >= timeBox.x + timeBox.width - 1, `${id} status should sit to the right of relative time`);
    assert.ok(agentBox.x >= statusBox.x + statusBox.width - 1, `${id} agent icon should sit at bottom-right`);
    assert.ok(!boxesOverlap(titleBox, agentBox), `${id} title and agent icon should not overlap`);
  }
  await expect(page.locator('[data-task="t-citations"] .task-agent')).toHaveCount(0);

  // At rest: unpinned task without badge gets full width title (margin-right: 0px).
  const restMargin = await page.locator('[data-task="t-codex"] .task-title').evaluate(el => getComputedStyle(el).marginRight);
  assert.equal(restMargin, '0px', 'resting unpinned row without badge should use full title width');

  // Pending badge row reserves space, keeps badge visible after mouse click, and does not overlap badge or agent icon.
  const badgeRow = page.locator('[data-task="t-papilot"]');
  await expect(badgeRow.locator('.task-badge')).toHaveCSS('opacity', '1');
  await expect(badgeRow.locator('.more-button')).toHaveCSS('opacity', '0');
  const badgeMargin = await badgeRow.locator('.task-title').evaluate(el => parseFloat(getComputedStyle(el).marginRight));
  assert.ok(badgeMargin >= 24 && badgeMargin < 40, `badged active row at rest should reserve badge margin only, got ${badgeMargin}`);
  const badgeTitleBox = await badgeRow.locator('.task-title').boundingBox();
  const badgeBox = await badgeRow.locator('.task-badge').boundingBox();
  const badgeAgentBox = await badgeRow.locator('.task-agent').boundingBox();
  assert.ok(badgeTitleBox && badgeBox && badgeAgentBox);
  assert.ok(!boxesOverlap(badgeTitleBox, badgeBox), 'badged title should not overlap pending badge');
  assert.ok(!boxesOverlap(badgeBox, badgeAgentBox), 'pending badge should not collide with agent icon');

  // Pinned row reserves space for pin + actions and pin does not collide with title or agent icon.
  const pinnedRow = page.locator('[data-task="t-antigravity"]');
  const pinnedMargin = await pinnedRow.locator('.task-title').evaluate(el => parseFloat(getComputedStyle(el).marginRight));
  assert.ok(pinnedMargin >= 48, `pinned row should reserve right margin, got ${pinnedMargin}`);
  const pinnedTitleBox = await pinnedRow.locator('.task-title').boundingBox();
  const pinBox = await pinnedRow.locator('.task-pin').boundingBox();
  const pinnedAgentBox = await pinnedRow.locator('.task-agent').boundingBox();
  assert.ok(pinnedTitleBox && pinBox && pinnedAgentBox);
  assert.ok(!boxesOverlap(pinnedTitleBox, pinBox), 'pinned title should not overlap pin button');
  assert.ok(!boxesOverlap(pinBox, pinnedAgentBox), 'pin button should not collide with agent icon');

  // Assert sidebar task agent icons stay softly muted (opacity + saturate filter) on BOTH active and inactive rows.
  for (const [id, kind] of [['t-papilot', 'active'], ['t-antigravity', 'inactive'], ['t-codex', 'inactive'], ['t-cursor', 'inactive']]) {
    const styles = await page.locator(`[data-task="${id}"] .task-agent`).evaluate(el => {
      const cs = getComputedStyle(el);
      return { opacity: parseFloat(cs.opacity), filter: cs.filter };
    });
    assert.ok(styles.opacity <= 0.55, `${kind} light row ${id} .task-agent opacity should stay <= 0.55, got ${styles.opacity}`);
    assert.match(styles.filter, /saturate\(/, `${kind} light row ${id} .task-agent should apply saturate() softening, got ${styles.filter}`);
  }

  // Capture desktop light screenshots.
  await page.locator('.sidebar').screenshot({ animations: 'disabled', path: 'test-results/sidebar-t3-light.png' });
  await page.locator('.sidebar').screenshot({ animations: 'disabled', path: 'test-results/sidebar-muted-icons-light.png' });

  // Hover state on long-title row (t-claude): pin & more appear aligned with Line 1, zero collision with title or Line 2 agent icon.
  const hoverRow = page.locator('[data-task="t-claude"]');
  await hoverRow.locator('.task-title').hover();
  await expect(hoverRow.locator('.task-pin')).toHaveCSS('opacity', '1');
  await expect(hoverRow.locator('.more-button')).toHaveCSS('opacity', '1');
  const hoverMargin = await hoverRow.locator('.task-title').evaluate(el => parseFloat(getComputedStyle(el).marginRight));
  assert.ok(hoverMargin >= 48, `hovered row should reserve title right margin, got ${hoverMargin}`);
  const hoverTitleBox = await hoverRow.locator('.task-title').boundingBox();
  const hoverControlsBox = await hoverRow.locator('.task-row-controls').boundingBox();
  const hoverPinBox = await hoverRow.locator('.task-pin').boundingBox();
  const hoverMoreBox = await hoverRow.locator('.more-button').boundingBox();
  const hoverAgentBox = await hoverRow.locator('.task-agent').boundingBox();
  assert.ok(hoverTitleBox && hoverControlsBox && hoverPinBox && hoverMoreBox && hoverAgentBox);
  assert.ok(!boxesOverlap(hoverTitleBox, hoverControlsBox), 'hovered title should not collide with controls');
  assert.ok(!boxesOverlap(hoverPinBox, hoverAgentBox), 'hovered pin should not collide with agent icon');
  assert.ok(!boxesOverlap(hoverMoreBox, hoverAgentBox), 'hovered more button should not collide with agent icon');
  const hoverAgentOpacity = await hoverRow.locator('.task-agent').evaluate(el => parseFloat(getComputedStyle(el).opacity));
  assert.ok(hoverAgentOpacity > 0.5 && hoverAgentOpacity <= 0.65, `hovered row .task-agent should lift gently to <= 0.65, got ${hoverAgentOpacity}`);
  await page.locator('.sidebar').screenshot({ animations: 'disabled', path: 'test-results/sidebar-t3-hover-light.png' });

  // Inline rename hides controls so input fills card without overlap.
  await page.locator('[data-task="t-codex"] .task-link').dblclick();
  await expect(page.locator('[data-task="t-codex"] .task-rename input')).toBeVisible();
  await expect(page.locator('[data-task="t-codex"] .task-row-controls')).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-task="t-codex"] .task-link')).toBeVisible();

  // Settings → Agents light screenshot showing colorful agent icons.
  await page.setViewportSize({ width: 1280, height: 1080 });
  await page.locator('.settings-link').click();
  await page.locator('[data-settings-page="agents"]').click();
  await expect(page.locator('.diagnostic-agent-card .brand-icon').first()).toBeVisible();
  for (const brand of ['antigravity', 'codex', 'cursor', 'opencode', 'pi', 'copilot']) {
    const svg = page.locator(`[data-agent="${brand}"] svg.brand-icon.brand-icon-svg[data-brand="${brand}"]`);
    await expect(svg).toHaveCount(1);
    const box = await svg.boundingBox();
    assert.ok(box && box.width >= 16 && box.height >= 16, `${brand} inline SVG brand icon should render with non-zero dimensions`);
  }
  await page.locator('.settings-dialog').screenshot({ animations: 'disabled', path: 'test-results/agents-colorful-icons-light.png' });

  await page.close();

  // 2. Desktop dark mode
  const darkPage = await browser.newPage({ locale: 'en-US', colorScheme: 'dark', viewport: { width: 1200, height: 780 } });
  darkPage.on('pageerror', err => errors.push(err.message));
  await darkPage.route('**/api/**', routeApi);
  await darkPage.goto(url);
  await darkPage.locator('[data-task="t-papilot"] .task-link').click();
  await darkPage.mouse.move(600, 300);
  const activeDarkStyle = await darkPage.locator('[data-task="t-papilot"]').evaluate(el => {
    const cs = getComputedStyle(el);
    return { bg: cs.backgroundColor, shadow: cs.boxShadow };
  });
  assert.equal(activeDarkStyle.bg, 'rgb(17, 17, 17)', 'active dark card background should lift to --raised (#111111)');
  assert.match(activeDarkStyle.shadow, /inset/, 'active dark card should have subtle inset hairline ring');
  for (const [id, kind] of [['t-papilot', 'active'], ['t-antigravity', 'inactive'], ['t-codex', 'inactive'], ['t-cursor', 'inactive']]) {
    const styles = await darkPage.locator(`[data-task="${id}"] .task-agent`).evaluate(el => {
      const cs = getComputedStyle(el);
      return { opacity: parseFloat(cs.opacity), filter: cs.filter };
    });
    assert.ok(styles.opacity <= 0.55, `${kind} dark row ${id} .task-agent opacity should stay <= 0.55, got ${styles.opacity}`);
    assert.match(styles.filter, /saturate\(/, `${kind} dark row ${id} .task-agent should apply saturate() softening, got ${styles.filter}`);
  }
  await darkPage.locator('.sidebar').screenshot({ animations: 'disabled', path: 'test-results/sidebar-t3-dark.png' });
  await darkPage.locator('.sidebar').screenshot({ animations: 'disabled', path: 'test-results/sidebar-muted-icons-dark.png' });

  // Forced-colors active in dark mode must reset sidebar .task-agent to full opacity & filter: none.
  await darkPage.emulateMedia({ forcedColors: 'active' });
  await expect(darkPage.locator('[data-task="t-papilot"] .task-agent')).toHaveCSS('opacity', '1');
  await expect(darkPage.locator('[data-task="t-papilot"] .task-agent')).toHaveCSS('filter', 'none');
  await darkPage.emulateMedia({ forcedColors: 'none' });

  // Settings → Agents dark screenshot showing colorful agent icons.
  await darkPage.setViewportSize({ width: 1280, height: 1080 });
  await darkPage.locator('.settings-link').click();
  await darkPage.locator('[data-settings-page="agents"]').click();
  await expect(darkPage.locator('.diagnostic-agent-card .brand-icon').first()).toBeVisible();
  await darkPage.locator('.settings-dialog').screenshot({ animations: 'disabled', path: 'test-results/agents-colorful-icons-dark.png' });
  await darkPage.close();

  // 3. Mobile 390px touch drawer
  const mobile = await browser.newPage({ locale: 'en-US', colorScheme: 'light', viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  mobile.on('pageerror', err => errors.push(err.message));
  await mobile.route('**/api/**', routeApi);
  await mobile.goto(url);
  await mobile.getByRole('button', { name: 'Show task list' }).tap();
  await expect(mobile.locator('.task-row')).toHaveCount(tasks.length);
  await expect.poll(async () => Math.round((await mobile.locator('.sidebar').boundingBox())?.x ?? -1)).toBe(0);
  const mobileAgentXs = [];
  for (const id of ['t-papilot', 't-claude', 't-antigravity', 't-codex']) {
    const row = mobile.locator(`[data-task="${id}"]`);
    const rowBox = await row.boundingBox();
    const titleBox = await row.locator('.task-title').boundingBox();
    const metaBox = await row.locator('.task-meta').boundingBox();
    const controlsBox = await row.locator('.task-row-controls').boundingBox();
    const pinTarget = await row.locator('.task-pin').boundingBox();
    const agentBox = await row.locator('.task-agent').boundingBox();
    assert.ok(rowBox && titleBox && metaBox && controlsBox && pinTarget && agentBox, `missing mobile boxes on ${id}`);
    assert.ok(pinTarget.width >= 40 && pinTarget.height >= 40, `mobile pin hit area >= 40px on ${id}`);
    assert.ok(!boxesOverlap(titleBox, controlsBox), `mobile title and controls should not overlap on ${id}`);
    assert.ok(!boxesOverlap(metaBox, controlsBox), `mobile meta line and controls should not overlap on ${id}`);
    assert.ok(!boxesOverlap(agentBox, controlsBox), `mobile agent icon and controls should not overlap on ${id}`);
    const rowRight = rowBox.x + rowBox.width;
    const agentRight = agentBox.x + agentBox.width;
    assert.ok(rowRight - agentRight <= 16, `mobile agent icon should sit flush right on ${id}, gap=${rowRight - agentRight}`);
    mobileAgentXs.push(agentBox.x);
  }
  for (let i = 1; i < mobileAgentXs.length; i++) {
    assert.ok(Math.abs(mobileAgentXs[i] - mobileAgentXs[0]) <= 1, `mobile agent icons should form one vertical column (${mobileAgentXs.join(', ')})`);
  }
  await mobile.screenshot({ animations: 'disabled', path: 'test-results/sidebar-t3-mobile.png' });
  await mobile.close();

  assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join('; ')}`);
  console.log('PASS: Sidebar 2-line T3 task cards verified across light, dark, hover, rename, pinned/badge, multiple agents, and mobile.');
} finally {
  await browser.close();
  await server.close();
}
