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

const runtime = { connected: true, authenticated: true, account: null, error: null, models: [] };
const git = { remote: true, branch: 'main', upstream: 'origin/main', ahead: 0, behind: 0, head: { hash: 'abc1234', subject: 'Draft', date: 1 }, files: [] };

function createMockState() {
  let seq = 1;
  const task = {
    id: 'task-queue',
    projectId: 'paper',
    agent: 'codex',
    name: 'task-queue',
    title: 'Revise experiments & ablation tables',
    instructions: 'Audit Table 2 and tighten the ablation discussion.',
    worktree: '/tmp/paper-tasks/task-queue',
    threadId: 'thread-queue',
    turnId: 'turn-1',
    model: null,
    status: 'running',
    deferred: true,
    createdAt: 1000,
    updatedAt: 5000,
    feedbackCursor: 0,
    error: null,
    review: null,
  };
  const items = [
    {
      id: 'u-initial',
      taskId: task.id,
      type: 'user',
      text: 'Audit Table 2 and tighten the ablation discussion in Section 4.',
      createdAt: 10_000,
    },
    {
      id: 'a-working',
      taskId: task.id,
      type: 'assistant',
      text: 'Checking the ablation numbers in `sections/experiments.tex` and comparing them against the training logs before revising the table.',
      status: 'inProgress',
      createdAt: 11_000,
    },
  ];
  /** @type {Array<{ id: string; text: string; createdAt: number; editable: boolean }>} */
  let queuedRuns = [];
  /** @type {Array<{ method: string; path: string; body?: any }>} */
  const requests = [];

  const snapshot = () => ({
    version: 'test',
    csrf: 'fixture',
    projects: [{ id: 'paper', name: 'Attention Mechanics', path: '/tmp/paper', createdAt: 1 }],
    tasks: [
      {
        ...task,
        ...(queuedRuns.length ? { queuedRuns: queuedRuns.map(({ id, text, createdAt, editable }) => ({ id, text, createdAt, editable })) } : {}),
      },
    ],
    requests: [],
    runtime,
    runtimes: { codex: runtime, papilot: runtime, claude: runtime },
    inputHistory: [],
  });

  let patchGate = null;
  function delayNextPatch() {
    let release;
    const promise = new Promise(resolve => { release = resolve; });
    patchGate = { promise, release };
    return () => release();
  }
  async function install(page) {
    await page.route('**/api/**', async route => {
      const req = route.request();
      const method = req.method();
      const url = new URL(req.url());
      const json = data => route.fulfill({ json: data });

      if (url.pathname === '/api/updates') return json({ currentVersion: 'test', latestVersion: null, phase: 'idle', checkedAt: 1, error: null, canUpdate: false });
      if (url.pathname === '/api/runtime/requirements') return json(readyRequirements);
      if (url.pathname === '/api/task-center') return json({ tasks: [], active: 0 });
      if (url.pathname === '/api/state') return json(snapshot());
      if (url.pathname === '/api/note-alternatives') return json({ noteAlternatives: true, noteAlternativeRange: 'few' });
      if (url.pathname === '/api/indirect-changes') return json({ indirectChanges: false });
      if (url.pathname === '/api/quick-notes') return json({ quickNotes: null });
      if (url.pathname === '/api/workspace-default') return json({ configured: null, path: '/tmp/workspaces' });
      if (url.pathname === '/api/quick-model') return json({ choice: null });
      if (url.pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
      if (url.pathname.endsWith('/files')) return json({ document: null, files: [] });
      if (url.pathname.endsWith('/skills')) return json({ skills: [] });
      if (url.pathname.endsWith('/items')) return json({ items });
      if (url.pathname.endsWith('/note-results')) return json({ notes: [] });
      if (url.pathname.endsWith('/git')) return json(git);
      if (url.pathname.endsWith('/manuscript')) return json({ git, build: { status: 'ready', key: 'fixture', pages: [[612, 792]], builtAt: 1 }, annotations: [] });
      if (url.pathname.endsWith('/manuscript.pdf')) return route.fulfill({ contentType: 'application/pdf', body: fs.readFileSync('tests/fixtures/outline.pdf') });
      if (url.pathname.endsWith('/manuscript/words')) return json(JSON.parse(fs.readFileSync('tests/fixtures/outline-words.json', 'utf8'))[Number(url.searchParams.get('page'))]);
      if (url.pathname.includes('/library')) return json({ entries: [], problems: 0, citations: [] });
      if (url.pathname.includes('/citations')) return json({ citations: [], suggestions: [] });

      if (url.pathname === `/api/tasks/${task.id}/messages` && method === 'POST') {
        const body = req.postDataJSON();
        requests.push({ method, path: url.pathname, body });
        const run = {
          id: `queued-${seq++}`,
          text: String(body.text || '').trim(),
          createdAt: Date.now() + seq,
          editable: true,
        };
        if (body.dispatch === 'steer') {
          items.push({ id: run.id, taskId: task.id, type: 'user', text: run.text, createdAt: run.createdAt });
        } else {
          queuedRuns.push(run);
        }
        return json({ id: run.id, taskId: task.id, status: body.dispatch === 'steer' ? 'running' : 'queued', displayText: run.text });
      }

      const queueMatch = url.pathname.match(/^\/api\/tasks\/task-queue\/queue\/([^/]+)(?:\/(reorder|promote))?$/);
      if (queueMatch) {
        const [, runId, action] = queueMatch;
        if (method === 'PATCH' && !action) {
          const body = req.postDataJSON();
          requests.push({ method, path: url.pathname, body });
          if (patchGate) {
            const gate = patchGate;
            patchGate = null;
            await gate.promise;
          }
          const target = queuedRuns.find(r => r.id === runId);
          assert.ok(target, `Expected queued run ${runId} for PATCH`);
          target.text = String(body.text || '').trim();
          return json({ ok: true, run: target });
        }
        if (method === 'POST' && action === 'reorder') {
          const body = req.postDataJSON();
          requests.push({ method, path: url.pathname, body });
          const idx = queuedRuns.findIndex(r => r.id === runId);
          assert.ok(idx >= 0, `Expected queued run ${runId} for reorder`);
          if (body.direction === 'up' && idx > 0) {
            [queuedRuns[idx - 1], queuedRuns[idx]] = [queuedRuns[idx], queuedRuns[idx - 1]];
          } else if (body.direction === 'down' && idx < queuedRuns.length - 1) {
            [queuedRuns[idx], queuedRuns[idx + 1]] = [queuedRuns[idx + 1], queuedRuns[idx]];
          }
          return json({ ok: true, queuedRuns });
        }
        if (method === 'POST' && action === 'promote') {
          requests.push({ method, path: url.pathname });
          const idx = queuedRuns.findIndex(r => r.id === runId);
          assert.ok(idx >= 0, `Expected queued run ${runId} for promote`);
          const [promoted] = queuedRuns.splice(idx, 1);
          items.push({ id: promoted.id, taskId: task.id, type: 'user', text: promoted.text, createdAt: Date.now() });
          return json({ ok: true });
        }
        if (method === 'DELETE' && !action) {
          requests.push({ method, path: url.pathname });
          queuedRuns = queuedRuns.filter(r => r.id !== runId);
          return json({ ok: true });
        }
      }

      throw new Error(`Unexpected fixture request ${method} ${url.pathname}`);
    });
  }

  return {
    task,
    items,
    requests,
    getQueuedRuns: () => queuedRuns,
    setQueuedRuns: next => { queuedRuns = next; },
    delayNextPatch,
    install,
  };
}

const errors = [];

try {
  // 1. Desktop Light Mode: 1:1 T3 Dashed Bubbles inside .thread, Red Stop swap, Collapse to 2 + Show all 4, Reorder, Edit in composer (preserving draft!), Remove, Cmd/Ctrl+Enter steer head, Settings
  const state = createMockState();
  const page = await browser.newPage({ locale: 'en-US', colorScheme: 'light', viewport: { width: 1360, height: 860 } });
  page.on('pageerror', err => errors.push(`desktop-light: ${err.message}`));
  await state.install(page);
  await page.goto(origin);
  await page.locator(`[data-task="${state.task.id}"] .task-link`).click();

  const panel = page.locator('#conversation-panel');
  const composerInput = panel.locator('.composer textarea');
  const stopButton = panel.locator('.send-button.stop-active');
  const submitButton = panel.locator('.send-button[type="submit"]');

  // Running + empty composer: ONLY the red circular Stop button is shown (no submit button, no hint text).
  await expect(stopButton).toBeVisible();
  await expect(submitButton).toHaveCount(0);
  await expect(panel.locator('.composer-hint')).toHaveCount(0);
  await expect(panel.locator('[data-queued-runs="true"]')).toHaveCount(0);

  // Typing swaps Stop to the single cobalt Queue button; holding platform modifier flips live to Steer.
  await composerInput.fill('Double-check the standard deviations in Table 2.');
  await expect(submitButton).toBeVisible();
  await expect(submitButton).toHaveAttribute('data-dispatch-mode', 'queue');
  await expect(stopButton).toHaveCount(0);

  const modKey = process.platform === 'darwin' ? 'Meta' : 'Control';
  await page.keyboard.down(modKey);
  await expect(submitButton).toHaveAttribute('data-dispatch-mode', 'steer');
  await page.keyboard.up(modKey);
  await expect(submitButton).toHaveAttribute('data-dispatch-mode', 'queue');

  // Queue 4 messages -> QueuedRunsControl renders INSIDE .thread (NOT inside .composer-wrap).
  const prompts = [
    'Double-check the standard deviations in Table 2.',
    'Align caption phrasing for Figure 3 with Section 4.2.',
    'Verify all citation keys in the ablation paragraph.',
    'Summarize the remaining limitations in one sentence.',
  ];
  await composerInput.press('Enter');
  await expect(composerInput).toHaveValue('');
  for (const text of prompts.slice(1)) {
    await composerInput.fill(text);
    await composerInput.press('Enter');
    await expect(composerInput).toHaveValue('');
  }

  // Must live inside .thread and NOT inside .composer-wrap!
  const tray = panel.locator('.thread [data-queued-runs="true"]');
  await expect(tray).toBeVisible();
  await expect(panel.locator('.composer-wrap [data-queued-runs="true"]')).toHaveCount(0);
  await expect(panel.locator('.message.user')).toHaveCount(1);

  // Collapse at >3 items shows first 2 dashed bubbles + "Show all 4 queued" toggle (exact T3 pattern).
  await expect(tray.locator('.queued-run-item')).toHaveCount(2);
  const toggleBtn = tray.locator('[data-queue-toggle="true"]');
  await expect(toggleBtn).toContainText('Show all 4 queued');

  // Verify dashed outline, transparent fill, full wrapped text, visible "Send now" + shortcut chip on item 1.
  const firstBubbleStyle = await tray.locator('.queued-run-bubble').first().evaluate(el => {
    const s = getComputedStyle(el);
    return { borderStyle: s.borderTopStyle, bg: s.backgroundColor };
  });
  assert.equal(firstBubbleStyle.borderStyle, 'dashed');
  assert.equal(firstBubbleStyle.bg, 'rgba(0, 0, 0, 0)');
  await expect(tray.locator('.queued-run-bubble').first()).toContainText(prompts[0]);
  await expect(tray.locator('.queued-run-item').first().locator('.queued-run-promote-label')).toHaveText('Send now');
  await expect(tray.locator('.queued-run-item').first().locator('.queued-run-kbd')).toBeVisible();
  await expect(tray.locator('.queued-run-item').nth(1).locator('.queued-run-kbd')).toHaveCount(0);

  // Move chevrons hidden at rest on fine-pointer desktop, revealed on hover.
  await page.mouse.move(10, 10);
  const restingMoveOpacity = await tray.locator('.queued-run-move-group').first().evaluate(el => getComputedStyle(el).opacity);
  assert.equal(restingMoveOpacity, '0');

  // Verify the red circular Stop button actually renders with flat matte red fill and white glyph.
  const stopBtnColors = await panel.locator('.send-button.stop-active').evaluate(el => {
    const s = getComputedStyle(el);
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = s.backgroundColor;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    return { bg: s.backgroundColor, rgba: [r, g, b, a], color: s.color };
  });
  const [r, g, b, a] = stopBtnColors.rgba;
  assert.ok(a > 180 && r > 150 && g < 90 && b < 90, `Stop button must be red (got ${stopBtnColors.bg} -> rgba(${stopBtnColors.rgba.join(',')}))`);
  assert.equal(stopBtnColors.color, 'rgb(255, 255, 255)', `Stop button icon must be white (got ${stopBtnColors.color})`);

  // Capture desktop light screenshot (active turn + 2 dashed bubbles + Show all 4 queued + red Stop button).
  await panel.screenshot({ path: 'test-results/queue-steer-light.png' });

  // Expand to show all 4 dashed bubbles.
  await toggleBtn.click();
  await expect(tray.locator('.queued-run-item')).toHaveCount(4);
  await expect(toggleBtn).toContainText('Show fewer');

  // Reorder bubble #2 up -> becomes bubble #1.
  const secondItem = tray.locator('.queued-run-item').nth(1);
  await secondItem.hover();
  await expect(secondItem.locator('.queued-run-move-group')).toHaveCSS('opacity', '1');
  await secondItem.locator('[data-queue-action="move-up"]').click();
  await expect(tray.locator('.queued-run-bubble').first()).toContainText(prompts[1]);

  // Keep an unsaved draft in composer -> start editing bubble #1 -> NO .composer-edit-banner inside composer,
  // "Editing in the composer" + Cancel appears under the dashed bubble, submit becomes check ('edit'), Escape restores unsaved draft!
  await composerInput.fill('Unsaved draft text that must survive edit');
  const firstItem = tray.locator('.queued-run-item').first();
  await firstItem.locator('[data-queue-action="edit"]').click();
  await expect(panel.locator('.composer-edit-banner')).toHaveCount(0);
  await expect(firstItem.locator('[data-editing-queued-label="true"]')).toHaveText('Editing in the composer');
  await expect(firstItem.locator('[data-queue-action="cancel-edit"]')).toBeVisible();
  await expect(submitButton).toHaveAttribute('data-dispatch-mode', 'edit');
  await expect(composerInput).toHaveValue(prompts[1]);
  await panel.screenshot({ path: 'test-results/queue-steer-editing-light.png' });

  await composerInput.press('Escape');
  await expect(firstItem.locator('[data-editing-queued-label="true"]')).toHaveCount(0);
  await expect(composerInput).toHaveValue('Unsaved draft text that must survive edit');

  // Clear draft -> Collapse queue -> ArrowUp in empty composer auto-expands and edits the latest queued item!
  await composerInput.fill('');
  await toggleBtn.click();
  await expect(tray.locator('.queued-run-item')).toHaveCount(2);
  await composerInput.focus();
  await composerInput.press('ArrowUp');
  await expect(tray.locator('.queued-run-item')).toHaveCount(4);
  await expect(composerInput).toHaveValue(prompts[3]);
  await composerInput.fill('Summarize the remaining limitations in two crisp sentences.');
  const releasePatch = state.delayNextPatch();
  await composerInput.press('Enter');
  // While PATCH is in flight, textarea must be read-only so typing cannot be silently dropped on resolve.
  await expect(composerInput).toHaveAttribute('readonly', '');
  await composerInput.pressSequentially(' SHOULD_NOT_TYPE');
  await expect(composerInput).toHaveValue('Summarize the remaining limitations in two crisp sentences.');
  releasePatch();
  await expect(tray.locator('.queued-run-bubble').last()).toContainText('Summarize the remaining limitations in two crisp sentences.');
  await expect(composerInput).toHaveValue('');

  // Remove bubble #3 via DELETE -> count drops from 4 to 3 (toggle disappears).
  await tray.locator('.queued-run-item').nth(2).locator('[data-queue-action="remove"]').click();
  await expect(tray.locator('.queued-run-item')).toHaveCount(3);
  await expect(tray.locator('[data-queue-toggle="true"]')).toHaveCount(0);

  // Empty-composer Cmd/Ctrl+Enter steers head queued message immediately!
  await composerInput.focus();
  await page.keyboard.press(`${modKey}+Enter`);
  await expect(tray.locator('.queued-run-item')).toHaveCount(2);
  await expect(panel.locator('.message.user')).toHaveCount(2);

  // Switch "Follow-up behavior" to Steer in Settings -> General (also verify Settings search finds it).
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const followUpCombo = page.getByRole('combobox', { name: 'Follow-up behavior' });
  await expect(followUpCombo).toBeVisible();
  await followUpCombo.click();
  await page.getByRole('option', { name: 'Steer', exact: true }).click();
  await page.keyboard.press('Escape');

  // Back in composer: typing now defaults to steer, modifier flips to queue; Cmd/Ctrl-click sends queue!
  await composerInput.fill('Prioritize fixing the caption typo first.');
  await expect(submitButton).toHaveAttribute('data-dispatch-mode', 'steer');
  await page.keyboard.down(modKey);
  await expect(submitButton).toHaveAttribute('data-dispatch-mode', 'queue');
  await page.keyboard.up(modKey);
  await expect(submitButton).toHaveAttribute('data-dispatch-mode', 'steer');
  await composerInput.press('Enter');

  const lastMessageReq = [...state.requests].reverse().find(r => r.path.endsWith('/messages'));
  assert.equal(lastMessageReq?.body?.dispatch, 'steer', 'Enter should dispatch steer when follow-up behavior is set to steer');
  await expect(panel.locator('.message.user')).toHaveCount(3);
  await page.close();

  // 2. Desktop Dark Mode screenshot (true black OLED + dashed bubbles + cobalt Queue button)
  const darkState = createMockState();
  darkState.setQueuedRuns([
    { id: 'q-d1', text: 'Double-check the standard deviations in Table 2.', createdAt: 20_000, editable: true },
    { id: 'q-d2', text: 'Align caption phrasing for Figure 3 with Section 4.2.', createdAt: 21_000, editable: true },
    { id: 'q-d3', text: 'Verify all citation keys in the ablation paragraph.', createdAt: 22_000, editable: true },
    { id: 'q-d4', text: 'Summarize the remaining limitations in one sentence.', createdAt: 23_000, editable: true },
  ]);
  const darkPage = await browser.newPage({ locale: 'en-US', colorScheme: 'dark', viewport: { width: 1360, height: 860 } });
  darkPage.on('pageerror', err => errors.push(`desktop-dark: ${err.message}`));
  await darkState.install(darkPage);
  await darkPage.goto(origin);
  await darkPage.locator(`[data-task="${darkState.task.id}"] .task-link`).click();
  await expect(darkPage.locator('.thread [data-queued-runs="true"]')).toBeVisible();
  await darkPage.locator('#conversation-panel .composer textarea').fill('Also check footnote 4 formatting');
  await expect(darkPage.locator('#conversation-panel .send-button[type="submit"]')).toHaveAttribute('data-dispatch-mode', 'queue');
  await darkPage.locator('#conversation-panel').screenshot({ path: 'test-results/queue-steer-dark.png' });
  await darkPage.close();

  // 3. Mobile viewport screenshot & touch layout check (settled cleanly on Chat tab!)
  const mobileState = createMockState();
  mobileState.setQueuedRuns([
    { id: 'q-m1', text: 'Double-check the standard deviations in Table 2.', createdAt: 20_000, editable: true },
    { id: 'q-m2', text: 'Align caption phrasing for Figure 3 with Section 4.2.', createdAt: 21_000, editable: true },
  ]);
  const mobileContext = await browser.newContext({ locale: 'en-US', colorScheme: 'light', viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const mobilePage = await mobileContext.newPage();
  mobilePage.on('pageerror', err => errors.push(`mobile: ${err.message}`));
  await mobileState.install(mobilePage);
  await mobilePage.goto(origin);
  const chatTab = mobilePage.getByRole('button', { name: 'Chat', exact: true });
  await chatTab.click();
  await expect(chatTab).toHaveAttribute('aria-pressed', 'true');
  // Wait for the mobile View Transition (240ms) to finish cleanly so Review pane snapshot isn't mid-fade.
  await expect(mobilePage.locator('html')).not.toHaveClass(/switching-workspace/);
  await mobilePage.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const mobileTray = mobilePage.locator('.thread [data-queued-runs="true"]');
  await expect(mobileTray).toBeVisible();
  await expect(mobilePage.getByText('Opening the PDF')).toHaveCount(0);
  const moveOpacity = await mobileTray.locator('.queued-run-move-group').first().evaluate(el => getComputedStyle(el).opacity);
  assert.equal(moveOpacity, '1', 'move buttons must stay visible on touch devices');
  const promoteBox = await mobileTray.locator('[data-queue-action="promote"]').first().boundingBox();
  assert.ok(promoteBox && promoteBox.height >= 36, `mobile touch target must be >= 36px (got ${promoteBox?.height})`);
  const overflowX = await mobilePage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  assert.equal(overflowX, false, 'mobile view must not overflow horizontally');
  await mobilePage.screenshot({ path: 'test-results/queue-steer-mobile.png' });
  await mobileContext.close();

  assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join('; ')}`);
  console.log('PASS: 1:1 T3 Queue + Steer UI verified (light, dark, editing, mobile)');
} finally {
  await browser.close();
  await server.close();
}
