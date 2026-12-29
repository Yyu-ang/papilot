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

const TURN_TOPICS = [
  ['Tighten the abstract contribution claims', 'Tightened the abstract around the three empirical gains and removed redundant qualifiers in paragraph two.'],
  ['Verify Theorem 1 notation against Section 3', 'Aligned the step-size notation α_k and Lipschitz constant L across Theorem 1, Lemma 2, and Section 3.'],
  ['Clarify Assumption 2 boundary conditions', 'Added an explicit remark on compact support for Assumption 2 and linked it directly to the proof in Appendix A.'],
  ['Re-check Table 1 bolding for best scores', 'Updated Table 1 so the best accuracy per column is bolded consistently and added standard deviations for all runs.'],
  ['Trim redundant phrasing in Introduction', 'Condensed the opening two paragraphs by 18% while keeping the problem statement and motivation intact.'],
  ['Add baseline comparison citation for Smith 2024', 'Inserted the Smith et al. (2024) citation in Related Work and verified its BibTeX entry in references.bib.'],
  ['Explain why variance drops after epoch 40', 'Added a concise paragraph explaining how cosine decay stabilizes gradient variance after epoch 40 in Figure 2.'],
  ['Check Figure 3 axis labels and units', 'Updated Figure 3 axis labels to include wall-clock seconds and matched tick precision across both subplots.'],
  ['Verify Proposition 4 inequality direction', 'Confirmed the upper bound holds as stated and corrected the intermediate sign in Equation (11).'],
  ['Polish Discussion limitations paragraph', 'Rewrote the Limitations section to state compute budget and single-language dataset scope plainly.'],
  ['Align Appendix B hyperparameter table', 'Synchronized batch size, warmup steps, and weight decay values in Table 4 with the main experiments.'],
  ['Check camera-ready checklist formatting', 'Verified page count, anonymous author block, and reference style against the venue template.'],
  ['Tighten caption for Figure 4 ablation', 'Shortened Figure 4 caption to two lines highlighting the 4.2% gain from adaptive weighting.'],
  ['Verify reproducibility appendix details', 'Documented random seeds, hardware configuration, and evaluation script flags in Appendix C.'],
  ['Final proofread of Conclusion section', 'Completed a final pass on the Conclusion, tightening transitions and removing repetition from the abstract.'],
];

const makeTask = (id, title) => ({
  id,
  projectId: 'paper',
  agent: 'codex',
  name: id,
  title,
  instructions: title,
  worktree: '/tmp/paper-tasks/' + id,
  threadId: id,
  turnId: null,
  model: null,
  status: 'idle',
  deferred: true,
  createdAt: 1000,
  updatedAt: 2000,
  feedbackCursor: 0,
  error: null,
  review: null,
});

const longTask = { ...makeTask('task-long', 'Final manuscript polish pass'), updatedAt: 5000 };
const shortTask = { ...makeTask('task-short', 'Single turn check'), updatedAt: 2000 };

const longItems = TURN_TOPICS.flatMap(([prompt, reply], idx) => [
  {
    id: `u-${idx + 1}`,
    taskId: longTask.id,
    type: 'user',
    text: prompt,
    createdAt: 10_000 + idx * 2000,
  },
  {
    id: `a-${idx + 1}`,
    taskId: longTask.id,
    type: 'assistant',
    text: `${reply}\n\nAdditionally reviewed the surrounding equations and cross-references in Section ${(idx % 5) + 1} to ensure numbering, macro usage, and spacing compile cleanly without overfull hboxes.`,
    createdAt: 11_000 + idx * 2000,
  },
]);

const shortItems = [
  { id: 's-u1', taskId: shortTask.id, type: 'user', text: 'Only one turn here', createdAt: 1000 },
  { id: 's-a1', taskId: shortTask.id, type: 'assistant', text: 'Confirmed, single turn.', createdAt: 2000 },
];

const runtime = { connected: true, authenticated: true, account: null, error: null, models: [] };
const snapshot = {
  version: 'test',
  csrf: 'fixture',
  projects: [{ id: 'paper', name: 'Attention Mechanics', path: '/tmp/paper', createdAt: 1 }],
  tasks: [longTask, shortTask],
  requests: [],
  runtime,
  runtimes: { codex: runtime, papilot: runtime, claude: runtime },
  inputHistory: [],
};

const git = { remote: true, branch: 'main', upstream: 'origin/main', ahead: 0, behind: 0, head: { hash: 'abc1234', subject: 'Draft', date: 1 }, files: [] };

async function setupRoutes(page) {
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    const json = data => route.fulfill({ json: data });
    if (url.pathname === '/api/updates') return json({ currentVersion: 'test', latestVersion: null, phase: 'idle', checkedAt: 1, error: null, canUpdate: false });
    if (url.pathname === '/api/runtime/requirements') return json(readyRequirements);
    if (url.pathname === '/api/task-center') return json({ tasks: [], active: 0 });
    if (url.pathname === '/api/state') return json(snapshot);
    if (url.pathname === '/api/note-alternatives') return json({ noteAlternatives: true, noteAlternativeRange: 'few' });
    if (url.pathname === '/api/indirect-changes') return json({ indirectChanges: false });
    if (url.pathname === '/api/quick-notes') return json({ quickNotes: null });
    if (url.pathname === '/api/quick-model') return json({ choice: null });
    if (url.pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (url.pathname.endsWith('/files')) return json({ document: null, files: [] });
    if (url.pathname.endsWith('/skills')) return json({ skills: [] });
    if (url.pathname.includes(`/${shortTask.id}/items`)) return json({ items: shortItems });
    if (url.pathname.endsWith('/items')) return json({ items: longItems });
    if (url.pathname.endsWith('/note-results')) return json({ notes: [] });
    if (url.pathname.endsWith('/git')) return json(git);
    if (url.pathname.endsWith('/manuscript')) return json({ git, build: { status: 'ready', key: 'fixture', pages: [[612, 792]], builtAt: 1 }, annotations: [] });
    if (url.pathname.endsWith('/manuscript.pdf')) return route.fulfill({ contentType: 'application/pdf', body: fs.readFileSync('tests/fixtures/outline.pdf') });
    if (url.pathname.endsWith('/manuscript/words')) return json(JSON.parse(fs.readFileSync('tests/fixtures/outline-words.json', 'utf8'))[Number(url.searchParams.get('page'))]);
    if (url.pathname.includes('/library')) return json({ entries: [], problems: 0, citations: [] });
    if (url.pathname.includes('/citations')) return json({ citations: [], suggestions: [] });
    throw new Error(`Unexpected fixture request ${url.pathname}`);
  });
}

function boxesOverlap(a, b, tol = 0.5) {
  return !(a.x + a.width <= b.x + tol || b.x + b.width <= a.x + tol || a.y + a.height <= b.y + tol || b.y + b.height <= a.y + tol);
}

const errors = [];

try {
  // 1. Desktop Light Mode (Split-pane + Hover Preview + Jump + Keyboard + Dark + Wide)
  const page = await browser.newPage({ locale: 'en-US', colorScheme: 'light', viewport: { width: 1360, height: 860 } });
  page.on('pageerror', err => errors.push(`desktop: ${err.message}`));
  await setupRoutes(page);
  await page.goto(origin);
  await page.locator(`[data-task="${longTask.id}"] .task-link`).click();

  const minimap = page.getByTestId('timeline-minimap');
  await expect(minimap).toBeVisible();

  const strips = minimap.locator('[data-minimap-strip]');
  await expect(strips).toHaveCount(TURN_TOPICS.length);

  // At initial load (scrolled to bottom), the last strip should be marked in-view.
  await expect(strips.last()).toHaveAttribute('data-in-view', 'true');
  await expect(strips.first()).toHaveAttribute('data-in-view', 'false');

  // At rest (pointer outside rail), both previous/next micro buttons must remain fully invisible (opacity 0), even when disabled.
  await page.mouse.move(700, 120);
  const restingNavOpacities = await minimap.locator('.timeline-minimap-nav').evaluateAll(els => els.map(el => getComputedStyle(el).opacity));
  assert.deepEqual(restingNavOpacities, ['0', '0'], 'resting nav buttons must stay opacity 0 even when disabled');

  // Resting strip must not overlap the message column text.
  const railBox = await minimap.locator('.timeline-minimap-rail').boundingBox();
  const lastStripBox = await strips.last().boundingBox();
  const visibleMessageBox = await page.locator('.message.user').last().locator('.message-body').boundingBox();
  assert.ok(railBox && lastStripBox && visibleMessageBox, 'minimap and message boxes should exist');
  assert.equal(boxesOverlap(lastStripBox, visibleMessageBox), false, 'resting minimap ticks should not overlap message text');

  // Capture resting split-pane light screenshot.
  await page.locator('#conversation-panel').screenshot({ path: 'test-results/timeline-minimap-light.png' });

  // Also test wide/filled panel layout (clicking fill toggle if present, or resizing window without PDF).
  await page.locator('.panel-group button[aria-label*="Panel position"]').click();
  const fillItem = page.getByRole('menuitemradio', { name: /Fill/i });
  if (await fillItem.count()) {
    await fillItem.click();
    await page.waitForTimeout(120);
    await page.locator('#conversation-panel').screenshot({ path: 'test-results/timeline-minimap-wide-light.png' });
    await page.locator('.panel-group button[aria-label*="Panel position"]').click();
    await page.getByRole('menuitemradio', { name: /Dock/i }).first().click();
    await page.waitForTimeout(120);
  } else {
    await page.keyboard.press('Escape');
  }

  // Hover near the 3rd strip and verify fisheye expansion + clamped preview card.
  const thirdStripBox = await strips.nth(2).boundingBox();
  assert.ok(thirdStripBox, 'third strip box should exist');
  await page.mouse.move(thirdStripBox.x + 4, thirdStripBox.y + 1);

  const preview = minimap.locator('.timeline-minimap-preview');
  await expect(preview).toBeVisible();
  await expect(preview.locator('.timeline-minimap-preview-user')).toContainText(TURN_TOPICS[2][0]);
  await expect(preview.locator('.timeline-minimap-preview-assistant')).toContainText('Assumption 2');
  await expect(strips.nth(2)).toHaveAttribute('data-distance', '0');
  await expect(strips.nth(1)).toHaveAttribute('data-distance', '1');
  await expect(strips.nth(0)).toHaveAttribute('data-distance', '2');

  // Preview card stays inside .conversation-history bounds horizontally and vertically.
  const historyBox = await page.locator('.conversation-history').boundingBox();
  const previewBox = await preview.boundingBox();
  assert.ok(historyBox && previewBox, 'history and preview boxes should exist');
  assert.ok(previewBox.x >= historyBox.x, 'preview card left inside history');
  assert.ok(previewBox.x + previewBox.width <= historyBox.x + historyBox.width, 'preview card right inside history');
  assert.ok(previewBox.y >= historyBox.y, 'preview card top inside history');
  assert.ok(previewBox.y + previewBox.height <= historyBox.y + historyBox.height, 'preview card bottom inside history');

  // Capture hover preview screenshot in light mode.
  await page.locator('#conversation-panel').screenshot({ path: 'test-results/timeline-minimap-hover-light.png' });

  // Click on the 1st strip to jump to the top turn.
  const firstStripBox = await strips.first().boundingBox();
  assert.ok(firstStripBox, 'first strip box should exist');
  await page.mouse.click(firstStripBox.x + 4, firstStripBox.y + 1);

  await expect.poll(async () => page.locator('.messages').evaluate(el => el.scrollTop)).toBeLessThan(80);
  await expect(strips.first()).toHaveAttribute('data-in-view', 'true');
  await expect(page.locator('.jump-latest')).toBeVisible();

  // Keyboard navigation on the minimap track: focus, ArrowDown, End, Enter, Escape.
  const track = minimap.locator('.timeline-minimap-track');
  await track.focus();
  await expect(preview).toBeVisible();
  await page.keyboard.press('End');
  await expect(preview.locator('.timeline-minimap-preview-user')).toContainText(TURN_TOPICS[TURN_TOPICS.length - 1][0]);
  await page.keyboard.press('Enter');
  await expect.poll(async () => page.locator('.messages').evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(120);
  await page.keyboard.press('Escape');
  await expect(preview).toHaveCount(0);

  // Drag-selection pass-through must disable pointer-events on both enabled and disabled nav buttons.
  const nextBtn = minimap.locator('.timeline-minimap-nav[data-direction="next"]');
  await expect(nextBtn).toBeDisabled();
  const navPointerEventsDuringPassThrough = await minimap.evaluate(el => {
    const rail = el.querySelector('.timeline-minimap-rail');
    const navs = [...el.querySelectorAll('.timeline-minimap-nav')];
    rail.setAttribute('data-passthrough', 'true');
    const values = navs.map(btn => getComputedStyle(btn).pointerEvents);
    rail.removeAttribute('data-passthrough');
    return values;
  });
  assert.deepEqual(navPointerEventsDuringPassThrough, ['none', 'none'], 'nav buttons (including disabled) must become pointer-events: none during drag pass-through');

  // Previous message button jumps upward cleanly.
  const prevBtn = minimap.locator('.timeline-minimap-nav[data-direction="previous"]');
  await prevBtn.click();
  await expect.poll(async () => page.locator('.messages').evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeGreaterThan(20);

  // Wheel over the minimap rail scrolls .messages.
  const beforeWheel = await page.locator('.messages').evaluate(el => el.scrollTop);
  await page.mouse.move(railBox.x + 6, railBox.y + railBox.height / 2);
  await page.mouse.wheel(0, -240);
  await expect.poll(async () => page.locator('.messages').evaluate(el => el.scrollTop)).toBeLessThan(beforeWheel);

  // Switch to the 1-turn task: minimap must NOT render below threshold (< 2 turns).
  await page.locator(`[data-task="${shortTask.id}"] .task-link`).click();
  await expect(page.locator('.message.user')).toHaveCount(1);
  await expect(minimap).toHaveCount(0);

  // Switch back to longTask, test Dark Mode screenshot.
  await page.locator(`[data-task="${longTask.id}"] .task-link`).click();
  await expect(minimap).toBeVisible();
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark';
  });
  await page.mouse.move(600, 120);
  await page.locator('.jump-latest').click().catch(() => {});
  await page.waitForTimeout(150);
  await page.locator('#conversation-panel').screenshot({ path: 'test-results/timeline-minimap-dark.png' });

  // Hover in dark mode too.
  const darkFifthBox = await strips.nth(4).boundingBox();
  assert.ok(darkFifthBox, 'dark fifth strip box should exist');
  await page.mouse.move(darkFifthBox.x + 4, darkFifthBox.y + 1);
  await expect(preview).toBeVisible();
  await page.locator('#conversation-panel').screenshot({ path: 'test-results/timeline-minimap-hover-dark.png' });

  // 2. Mobile viewport (390px): minimap hides cleanly so mobile keeps full reading width.
  const mobile = await browser.newPage({ locale: 'en-US', colorScheme: 'light', viewport: { width: 390, height: 844 }, hasTouch: true });
  mobile.on('pageerror', err => errors.push(`mobile: ${err.message}`));
  await setupRoutes(mobile);
  await mobile.goto(origin);
  await mobile.getByRole('button', { name: 'Show task list' }).click();
  await mobile.locator(`[data-task="${longTask.id}"] .task-link`).click();
  await mobile.getByRole('button', { name: 'Chat' }).click();
  await expect(mobile.locator('.message.user').first()).toBeVisible();
  await expect(mobile.getByTestId('timeline-minimap')).toBeHidden();

  assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join('; ')}`);
  console.log('PASS: Timeline minimap verified (resting ticks, fisheye hover preview, click/keyboard/wheel navigation, <2 threshold, light/dark & mobile hide).');
} finally {
  await browser.close();
  await server.close();
}
