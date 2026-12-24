import { readyRequirements } from './required-tools-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';

const SCREENSHOT_DIR = process.env.PAPILOT_SCREENSHOT_DIR || 'test-results';
fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

const server = Fastify();
await server.register(staticFiles, { root: path.resolve(process.env.PAPILOT_WEB_DIST || 'dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const origin = `http://127.0.0.1:${server.server.address().port}`;
const browser = await chromium.launch({
  channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome',
  headless: true,
});

const modKey = process.platform === 'darwin' ? 'Meta' : 'Control';
const now = Date.now();
const runtime = { connected: true, authenticated: true, models: [] };

const runningTask = {
  id: 'task-running',
  projectId: 'paper',
  agent: 'claude',
  name: 'running-compile',
  title: 'Compile revised theorem section',
  instructions: 'Update theorem 2 proof and compile the manuscript.',
  worktree: '/tmp/paper',
  threadId: 'thread-running',
  turnId: 'turn-running',
  status: 'running',
  createdAt: now - 60_000,
  updatedAt: now - 14_000,
  review: null,
};

const completedGroupTask = {
  id: 'task-workgroup',
  projectId: 'paper',
  agent: 'claude',
  name: 'workgroup-duration',
  title: 'Refine equations and rebuild PDF',
  instructions: 'Tighten Section 3 equations and verify compilation.',
  worktree: '/tmp/paper',
  threadId: 'thread-group',
  turnId: null,
  status: 'reviewing',
  createdAt: now - 300_000,
  updatedAt: now - 120_000,
  review: null,
};

const watermarkTask = {
  id: 'task-watermark',
  projectId: 'paper',
  agent: 'claude',
  name: 'visit-watermark',
  title: 'Review introduction & references',
  instructions: 'Check citations and smooth the abstract transitions.',
  worktree: '/tmp/paper',
  threadId: 'thread-watermark',
  turnId: null,
  status: 'reviewing',
  createdAt: now - 600_000,
  updatedAt: now - 30_000,
  review: null,
};

const runningItems = [
  {
    id: 'run-user-1',
    taskId: runningTask.id,
    type: 'user',
    text: 'Update the proof of Theorem 2 in main.tex and run pdflatex to check for layout warnings.',
    createdAt: now - 14_000,
  },
  {
    id: `${runningTask.id}:t1:files-1`,
    taskId: runningTask.id,
    type: 'files',
    status: 'completed',
    text: '/tmp/paper/main.tex',
    createdAt: now - 12_000,
    completedAt: now - 7_000,
    changes: [{ path: 'main.tex', added: 12, removed: 4 }],
  },
  {
    id: `${runningTask.id}:t1:cmd-1`,
    taskId: runningTask.id,
    type: 'command',
    status: 'inProgress',
    text: "/bin/zsh -lc 'pdflatex -interaction=nonstopmode main.tex'",
    detail: 'This is pdfTeX, Version 3.141592653 (TeX Live 2026)\nentering extended mode\n(./main.tex',
    createdAt: now - 6_000,
  },
];

const workgroupBase = now - 200_000;
const completedGroupItems = [
  {
    id: 'wg-user-1',
    taskId: completedGroupTask.id,
    type: 'user',
    text: 'Tighten the notation in Section 3 and rebuild the PDF to confirm no overfull boxes.',
    createdAt: workgroupBase - 2_000,
  },
  {
    id: `${completedGroupTask.id}:t1:files-1`,
    taskId: completedGroupTask.id,
    type: 'files',
    status: 'completed',
    text: '/tmp/paper/sections/method.tex\n/tmp/paper/macros.tex',
    createdAt: workgroupBase,
    changes: [
      { path: 'sections/method.tex', added: 9, removed: 6 },
      { path: 'macros.tex', added: 2, removed: 1 },
    ],
  },
  {
    id: `${completedGroupTask.id}:t1:cmd-1`,
    taskId: completedGroupTask.id,
    type: 'command',
    status: 'completed',
    text: "/bin/zsh -lc 'latexmk -pdf main.tex'",
    detail: 'Latexmk: All targets (main.pdf) are up-to-date.',
    createdAt: workgroupBase + 16_000,
  },
  {
    id: `${completedGroupTask.id}:t1:cmd-2`,
    taskId: completedGroupTask.id,
    type: 'command',
    status: 'completed',
    text: "/bin/zsh -lc 'grep -n Overfull main.log || true'",
    detail: '(no overfull hbox warnings)',
    createdAt: workgroupBase + 34_000,
  },
  {
    id: `${completedGroupTask.id}:t1:assistant-1`,
    taskId: completedGroupTask.id,
    type: 'assistant',
    status: 'completed',
    text: 'Unified the notation across Section 3 and `macros.tex`, then recompiled the manuscript cleanly with zero overfull boxes.',
    createdAt: workgroupBase + 42_000,
  },
  {
    id: 'wg-user-2',
    taskId: completedGroupTask.id,
    type: 'user',
    text: 'Run bibtex once more to verify zero missing keys.',
    createdAt: workgroupBase + 50_000,
  },
  {
    id: `${completedGroupTask.id}:t2:cmd-standalone`,
    taskId: completedGroupTask.id,
    type: 'command',
    status: 'completed',
    text: "/bin/zsh -lc 'bibtex main'",
    detail: 'Database file #1: references.bib',
    createdAt: workgroupBase + 52_000,
  },
  {
    id: `${completedGroupTask.id}:t2:assistant-2`,
    taskId: completedGroupTask.id,
    type: 'assistant',
    status: 'completed',
    text: 'BibTeX finished cleanly with zero missing keys.',
    createdAt: workgroupBase + 64_000,
  },
];

const wmBase = now - 400_000;
const watermarkItemsBase = [
  {
    id: 'wm-user-1',
    taskId: watermarkTask.id,
    type: 'user',
    text: 'Check the abstract for any passive phrasing.',
    createdAt: wmBase,
  },
  {
    id: `${watermarkTask.id}:t1:assistant-1`,
    taskId: watermarkTask.id,
    type: 'assistant',
    status: 'completed',
    text: 'I tightened two passive sentences in the abstract so the main contribution leads directly.',
    createdAt: wmBase + 15_000,
  },
  {
    id: 'wm-user-2',
    taskId: watermarkTask.id,
    type: 'user',
    text: 'Great, now verify the bibliography keys in Section 2.',
    createdAt: wmBase + 120_000,
  },
  {
    id: `${watermarkTask.id}:t2:tool-1`,
    taskId: watermarkTask.id,
    type: 'tool',
    status: 'completed',
    text: 'search',
    tool: { kind: 'search', target: '\\cite{' },
    createdAt: wmBase + 123_000,
  },
  {
    id: `${watermarkTask.id}:t2:files-1`,
    taskId: watermarkTask.id,
    type: 'files',
    status: 'completed',
    text: '/tmp/paper/references.bib',
    createdAt: wmBase + 135_000,
    changes: [{ path: 'references.bib', added: 5, removed: 2 }],
  },
  {
    id: `${watermarkTask.id}:t2:assistant-2`,
    taskId: watermarkTask.id,
    type: 'assistant',
    status: 'completed',
    text: 'Verified every citation in Section 2 and fixed two mismatched BibTeX keys (`vaswani2017` and `brown2020`).',
    createdAt: wmBase + 148_000,
  },
  {
    id: `${watermarkTask.id}:t2:assistant-3`,
    taskId: watermarkTask.id,
    type: 'assistant',
    status: 'completed',
    text: 'All references now resolve cleanly with zero undefined citation warnings.',
    createdAt: wmBase + 155_000,
  },
];

const itemsByTask = new Map([
  [runningTask.id, [...runningItems]],
  [completedGroupTask.id, [...completedGroupItems]],
  [watermarkTask.id, [...watermarkItemsBase]],
]);

const snapshot = {
  version: 'test',
  csrf: 'fixture',
  projects: [{ id: 'paper', name: 'Example paper', path: '/tmp/paper' }],
  tasks: [runningTask, completedGroupTask, watermarkTask],
  requests: [],
  runtime,
  runtimes: { claude: runtime },
};

let delayedTaskItemsOnce = null;

async function setupRoutes(page) {
  await page.route('**/api/**', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const json = data => route.fulfill({ json: data });

    if (url.pathname === '/api/runtime/requirements') return json(readyRequirements);
    if (url.pathname === '/api/state') return json(snapshot);
    if (url.pathname === '/api/updates') return json({ currentVersion: 'test', phase: 'idle', canUpdate: false });
    if (url.pathname === '/api/note-alternatives') return json({ noteAlternatives: true, noteAlternativeRange: 'few' });
    if (url.pathname === '/api/indirect-changes') return json({ indirectChanges: false });
    if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });

    const itemsMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/items$/);
    if (itemsMatch) {
      const taskId = decodeURIComponent(itemsMatch[1]);
      if (delayedTaskItemsOnce && delayedTaskItemsOnce.taskId === taskId) {
        const delayMs = delayedTaskItemsOnce.delayMs;
        delayedTaskItemsOnce = null;
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
      return json({ items: itemsByTask.get(taskId) || [] });
    }

    const msgMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/messages$/);
    if (msgMatch && req.method() === 'POST') {
      const taskId = decodeURIComponent(msgMatch[1]);
      const body = JSON.parse(req.postData() || '{}');
      const list = itemsByTask.get(taskId) || [];
      list.push({
        id: `user-reply-${Date.now()}`,
        taskId,
        type: 'user',
        text: body.text || 'Thanks!',
        createdAt: Date.now(),
      });
      itemsByTask.set(taskId, list);
      return json({ ok: true });
    }

    if (url.pathname.endsWith('/note-results')) return json({ notes: [] });
    if (url.pathname.endsWith('/files')) return json({ document: null, files: [] });
    if (url.pathname.endsWith('/skills')) return json({ skills: [] });
    if (url.pathname.endsWith('/git')) return json({ files: [], branch: 'main' });
    if (url.pathname.endsWith('/manuscript')) return json({ git: { files: [] }, annotations: [], build: { status: 'ready', current: true } });
    throw Error(`Unexpected fixture request ${req.method()} ${url.pathname}`);
  });
}

async function placeChatFull(page) {
  const layout = page.locator('.panel-layout');
  if ((await layout.getAttribute('data-filled')) !== null) return;
  await page.locator('.panel-group:has(#conversation-panel)').getByRole('button', { name: /^Panel position/ }).click();
  await page.getByRole('menuitemradio', { name: 'Fill the window', exact: true }).click();
  await expect(layout).toHaveAttribute('data-filled');
}

function parseElapsedSeconds(text) {
  const trimmed = text.trim();
  if (trimmed === '<1s') return 0;
  const h = trimmed.match(/^(\d+)h\s+(\d+)m$/);
  if (h) return Number(h[1]) * 3600 + Number(h[2]) * 60;
  const m = trimmed.match(/^(\d+)m\s+(\d+)s$/);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  const s = trimmed.match(/^(\d+)s$/);
  if (s) return Number(s[1]);
  return NaN;
}

const errors = [];

try {
  // --- Scenario 1: Running task live elapsed timer + active step shimmer ---
  {
    const context = await browser.newContext({
      locale: 'en-US',
      colorScheme: 'light',
      viewport: { width: 1200, height: 780 },
    });
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(`running: ${error.message}`));
    await page.addInitScript(taskId => {
      localStorage.setItem('papilot:task', taskId);
      localStorage.setItem('papilot:onboarding-seen', '1');
    }, runningTask.id);
    await setupRoutes(page);

    await page.goto(origin);
    await placeChatFull(page);

    const working = page.locator('.working[data-work-telemetry="running"]');
    await expect(working).toBeVisible();
    await expect(working.locator('.working-status-label')).toHaveAttribute('data-shimmer', 'active');
    await expect(working.locator('.work-shimmer-base')).toHaveText('Running pdflatex');

    const elapsed = working.locator('.working-elapsed[data-elapsed-live="true"]');
    await expect(elapsed).toBeVisible();
    const initialText = (await elapsed.textContent()) || '';
    const initialSecs = parseElapsedSeconds(initialText);
    assert.ok(initialSecs >= 13 && initialSecs <= 25, `Unexpected initial running elapsed "${initialText}"`);

    // Verify tabular-nums monospace styling and zero middle dots in running ToolGroup & working row.
    const styleCheck = await working.evaluate(el => {
      const timer = el.querySelector('.working-elapsed');
      const cs = getComputedStyle(timer);
      const overlay = el.querySelector('.work-shimmer-overlay');
      const overlayCs = getComputedStyle(overlay);
      return {
        fontVariantNumeric: cs.fontVariantNumeric,
        fontFamily: cs.fontFamily,
        overlayDisplay: overlayCs.display,
        text: el.textContent || '',
      };
    });
    assert.match(styleCheck.fontVariantNumeric, /tabular-nums/);
    assert.equal(styleCheck.overlayDisplay, 'block', 'Shimmer overlay should be active under normal motion');
    assert.doesNotMatch(styleCheck.text, /·/, 'Working telemetry must not contain middle dot');

    // Verify running ToolGroup has shimmer + live elapsed timer.
    const runningGroup = page.locator('.tool-group').first();
    await expect(runningGroup.locator('.tool-group-label .work-shimmer[data-shimmer="active"]')).toBeVisible();
    await expect(runningGroup.locator('.tool-group-duration[data-elapsed-live="true"]')).toBeVisible();

    // Wait >1.15s and confirm live elapsed timer ticks upward cleanly.
    await page.waitForTimeout(1250);
    const tickedText = (await elapsed.textContent()) || '';
    const tickedSecs = parseElapsedSeconds(tickedText);
    assert.ok(tickedSecs > initialSecs, `Expected elapsed timer to tick up from "${initialText}", got "${tickedText}"`);

    // Capture Light and Dark screenshots of running shimmer + live elapsed timer.
    await page.screenshot({ animations: 'disabled', path: path.join(SCREENSHOT_DIR, 'ws3-running-shimmer-light.png') });
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.screenshot({ animations: 'disabled', path: path.join(SCREENSHOT_DIR, 'ws3-running-shimmer-dark.png') });

    // Verify Chat Find ignores `.work-shimmer-overlay` so running tool-group text is not double-counted.
    const groupSummaryText = (await runningGroup.locator('.tool-group-label .work-shimmer-base').textContent())?.trim() || '';
    assert.ok(groupSummaryText.length > 0, 'Expected non-empty running tool-group summary text');
    await page.locator('#conversation-panel form.composer textarea').click();
    await page.keyboard.press(`${modKey}+f`);
    const findInput = page.locator('.chat-find input');
    await expect(findInput).toBeVisible();
    await findInput.fill(groupSummaryText);
    await expect(page.locator('.chat-find .pdf-find-count')).toHaveText('1 of 1');
    await page.keyboard.press('Escape');
    await expect(page.locator('.chat-find')).toHaveCount(0);

    // Verify prefers-reduced-motion disables shimmer overlay cleanly.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const reducedDisplay = await working.locator('.work-shimmer-overlay').evaluate(el => getComputedStyle(el).display);
    assert.equal(reducedDisplay, 'none', 'Shimmer overlay must disable under prefers-reduced-motion: reduce');
    await context.close();
  }

  // --- Scenario 2: Completed ToolGroup duration (`Worked for 42s`) + open interaction ---
  {
    const context = await browser.newContext({
      locale: 'en-US',
      colorScheme: 'light',
      viewport: { width: 1200, height: 780 },
    });
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(`workgroup: ${error.message}`));
    await page.addInitScript(taskId => {
      localStorage.setItem('papilot:task', taskId);
      localStorage.setItem('papilot:onboarding-seen', '1');
    }, completedGroupTask.id);
    await setupRoutes(page);

    await page.goto(origin);
    await placeChatFull(page);

    const group = page.locator('.tool-group').first();
    await expect(group).toBeVisible();
    const summary = group.locator(':scope > summary');
    const duration = summary.locator('.tool-group-duration');
    await expect(duration).toHaveText('Worked for 42s');

    // Verify top-level standalone completed tool item also renders duration (`Worked for 12s`).
    const standaloneTool = page.locator('.thread > .tool-item').first();
    await expect(standaloneTool).toBeVisible();
    const standaloneDuration = standaloneTool.locator(':scope > summary .tool-group-duration');
    await expect(standaloneDuration).toHaveText('Worked for 12s');

    const summaryMeta = await summary.evaluate(el => {
      const dur = el.querySelector('.tool-group-duration');
      const cs = getComputedStyle(dur);
      return {
        text: el.textContent || '',
        fontVariantNumeric: cs.fontVariantNumeric,
      };
    });
    assert.doesNotMatch(summaryMeta.text, /·/, 'ToolGroup summary must not contain middle dot');
    assert.match(summaryMeta.fontVariantNumeric, /tabular-nums/);

    // Capture Light screenshot (closed summary + clean Worked for 42s & standalone Worked for 12s), then verify opening cleanly.
    await page.screenshot({ animations: 'disabled', path: path.join(SCREENSHOT_DIR, 'ws3-workgroup-duration-light.png') });

    await summary.click();
    await expect(group).toHaveAttribute('open', '');
    await expect(group.locator('.tool-group-items .tool-item')).toHaveCount(3);

    // Capture Dark screenshot with the ToolGroup expanded so both duration header and inner steps are verified.
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.screenshot({ animations: 'disabled', path: path.join(SCREENSHOT_DIR, 'ws3-workgroup-duration-dark.png') });

    // Verify live zh-Hans localization of Worked for {duration}.
    await page.evaluate(() => {
      localStorage.setItem('papilot:language', 'zh-Hans');
      window.dispatchEvent(new StorageEvent('storage', { key: 'papilot:language', newValue: 'zh-Hans' }));
    });
    await expect(duration).toHaveText('用时 42s', { timeout: 3000 });
    await expect(standaloneDuration).toHaveText('用时 12s', { timeout: 3000 });
    await context.close();
  }

  // --- Scenario 3: Visit watermark (`New messages`) before unread assistant messages + clearing ---
  {
    const context = await browser.newContext({
      locale: 'en-US',
      colorScheme: 'light',
      viewport: { width: 1200, height: 780 },
    });
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(`watermark: ${error.message}`));

    // Seed an earlier visit covering turn 1 only (before assistant-2 & assistant-3 arrived).
    const seededVisit = {
      visitedAt: wmBase + 30_000,
      lastSeenItemId: `${watermarkTask.id}:t1:assistant-1`,
    };
    await page.addInitScript(
      ({ taskId, visit }) => {
        localStorage.setItem('papilot:task', taskId);
        localStorage.setItem('papilot:onboarding-seen', '1');
        if (!sessionStorage.getItem('ws3-seeded')) {
          localStorage.setItem(`papilot:visit:${taskId}`, JSON.stringify(visit));
          sessionStorage.setItem('ws3-seeded', '1');
        }
      },
      { taskId: watermarkTask.id, visit: seededVisit },
    );
    await setupRoutes(page);

    await page.goto(origin);
    await placeChatFull(page);

    const divider = page.locator('.visit-watermark-divider[data-visit-watermark="true"]');
    await expect(divider).toHaveCount(1);
    await expect(divider).toBeVisible();
    await expect(divider).toHaveAttribute('role', 'separator');
    await expect(divider.locator('.visit-watermark-label')).toHaveText('New messages');

    // Confirm divider sits immediately before the first unread assistant message (`assistant-2`).
    const nextItemId = await divider.evaluate(el => el.nextElementSibling?.getAttribute('data-item-id') || null);
    assert.equal(nextItemId, `${watermarkTask.id}:t2:assistant-2`, 'Divider must sit right before first unread assistant message');

    // Verify Chat Find ignores `.visit-watermark-divider` (`New messages` produces No matches).
    await page.locator('#conversation-panel form.composer textarea').click();
    await page.keyboard.press(`${modKey}+f`);
    const findInput = page.locator('.chat-find input');
    await expect(findInput).toBeVisible();
    await findInput.fill('New messages');
    await expect(page.locator('.chat-find .pdf-find-count')).toHaveText('No matches');
    await page.keyboard.press('Escape');
    await expect(page.locator('.chat-find')).toHaveCount(0);

    // Confirm storage settled in background while divider remains visible during this view!
    const storedAfterView = await page.evaluate(taskId => {
      const raw = localStorage.getItem(`papilot:visit:${taskId}`);
      return raw ? JSON.parse(raw) : null;
    }, watermarkTask.id);
    assert.ok(storedAfterView && storedAfterView.lastSeenItemId === `${watermarkTask.id}:t2:assistant-3`, `Expected settled watermark in storage, got ${JSON.stringify(storedAfterView)}`);
    await expect(divider).toBeVisible();

    // Capture Light and Dark screenshots of the visit watermark divider.
    await page.screenshot({ animations: 'disabled', path: path.join(SCREENSHOT_DIR, 'ws3-visit-watermark-light.png') });
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.screenshot({ animations: 'disabled', path: path.join(SCREENSHOT_DIR, 'ws3-visit-watermark-dark.png') });

    // Revisit / reload: settled watermark should clear the divider on return!
    await page.emulateMedia({ colorScheme: 'light' });
    await page.reload();
    await expect(page.locator(`.message.assistant[data-item-id="${watermarkTask.id}:t2:assistant-2"]`)).toBeVisible();
    await expect(page.locator('.visit-watermark-divider')).toHaveCount(0);

    // Seed again, reload to show divider, then send a follow-up reply and verify immediate clearing.
    await page.evaluate(
      ({ taskId, visit }) => {
        localStorage.setItem(`papilot:visit:${taskId}`, JSON.stringify(visit));
      },
      { taskId: watermarkTask.id, visit: seededVisit },
    );
    await page.reload();
    await expect(page.locator('.visit-watermark-divider')).toHaveCount(1);
    const textarea = page.locator('#conversation-panel form.composer textarea');
    await textarea.fill('Looks good, thanks!');
    await textarea.press('Enter');
    await expect(page.locator('.visit-watermark-divider')).toHaveCount(0, { timeout: 4000 });

    await context.close();
  }

  // --- Scenario 4: Task A -> Task B -> Task A switch with warm timelineCache ---
  {
    // Reset watermarkTask items & updatedAt to clean base before warm-cache switch check.
    itemsByTask.set(watermarkTask.id, [...watermarkItemsBase]);
    watermarkTask.updatedAt = now - 30_000;

    const context = await browser.newContext({
      locale: 'en-US',
      colorScheme: 'light',
      viewport: { width: 1200, height: 780 },
    });
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(`warm-cache: ${error.message}`));
    await page.addInitScript(taskId => {
      localStorage.setItem('papilot:task', taskId);
      localStorage.setItem('papilot:onboarding-seen', '1');
    }, watermarkTask.id);
    await setupRoutes(page);

    await page.goto(origin);
    await expect(page.locator(`.message.assistant[data-item-id="${watermarkTask.id}:t2:assistant-3"]`)).toBeVisible();

    // Wait until Task A's initial visit is persisted in localStorage and timelineCache is warm.
    await expect.poll(async () => {
      return page.evaluate(taskId => {
        const raw = localStorage.getItem(`papilot:visit:${taskId}`);
        return raw ? JSON.parse(raw).lastSeenItemId : null;
      }, watermarkTask.id);
    }).toBe(`${watermarkTask.id}:t2:assistant-3`);

    // Switch to Task B via sidebar so Task A stays in warm timelineCache.
    await page.locator(`.task-row[data-task="${completedGroupTask.id}"] .task-link`).click();
    await expect(page.locator(`.message.assistant[data-item-id="${completedGroupTask.id}:t1:assistant-1"]`)).toBeVisible();

    // While viewing Task B, a new assistant reply arrives on Task A and bumps task.updatedAt.
    const replyTime = Date.now() + 5_000;
    const newReplyId = `${watermarkTask.id}:t3:assistant-4`;
    itemsByTask.set(watermarkTask.id, [
      ...watermarkItemsBase,
      {
        id: newReplyId,
        taskId: watermarkTask.id,
        type: 'assistant',
        status: 'completed',
        text: 'Added the requested citation check to the appendix as well.',
        createdAt: replyTime,
      },
    ]);
    watermarkTask.updatedAt = replyTime;

    // Wait for /api/state poll to deliver the bumped task.updatedAt to the client.
    await page.waitForResponse(
      res => res.url().endsWith('/api/state') && res.status() === 200,
      { timeout: 5000 },
    );

    // Delay Task A's items refresh slightly so React renders stale warm timelineCache first.
    delayedTaskItemsOnce = { taskId: watermarkTask.id, delayMs: 200 };

    // Switch back to Task A: warm timelineCache renders immediately, then fresh items arrive.
    await page.locator(`.task-row[data-task="${watermarkTask.id}"] .task-link`).click();

    const divider = page.locator('.visit-watermark-divider[data-visit-watermark="true"]');
    await expect(divider).toHaveCount(1, { timeout: 5000 });
    await expect(divider).toBeVisible();
    const nextItemId = await divider.evaluate(el => el.nextElementSibling?.getAttribute('data-item-id') || null);
    assert.equal(nextItemId, newReplyId, 'Warm-cache switch back to Task A must place New messages above the newly arrived reply');

    // Switch away to Task B and back to Task A again with no new replies -> divider must clear.
    await page.locator(`.task-row[data-task="${completedGroupTask.id}"] .task-link`).click();
    await expect(page.locator(`.message.assistant[data-item-id="${completedGroupTask.id}:t1:assistant-1"]`)).toBeVisible();
    await page.locator(`.task-row[data-task="${watermarkTask.id}"] .task-link`).click();
    await expect(page.locator(`.message.assistant[data-item-id="${newReplyId}"]`)).toBeVisible();
    await expect(page.locator('.visit-watermark-divider')).toHaveCount(0);

    await context.close();
  }

  assert.deepEqual(errors, []);
  console.log(`PASS: Live work-log telemetry, completed work-group duration, active shimmer, and visit watermark verified. Screenshots saved to ${SCREENSHOT_DIR}`);
} finally {
  await browser.close();
  await server.close();
}
