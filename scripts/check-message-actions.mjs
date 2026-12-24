import { readyRequirements } from './required-tools-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';

const screenshotDir = process.env.PAPILOT_SCREENSHOT_DIR || process.env.WS1_SCREENSHOT_DIR || 'test-results/message-actions';
fs.mkdirSync(screenshotDir, { recursive: true });
fs.mkdirSync('test-results', { recursive: true });

const server = Fastify();
await server.register(staticFiles, { root: path.resolve(process.env.PAPILOT_WEB_DIST || 'dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const origin = `http://127.0.0.1:${server.server.address().port}`;
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });

const now = Date.now();
const dayMs = 86_400_000;

const longUserText = [
  'Please audit the experimental setup in Section 4 carefully before we submit the camera-ready PDF.',
  '',
  '1. Verify that every table reports mean and standard deviation over five independent random seeds rather than a single run.',
  '2. Check whether the ablation numbers in Table 3 match the prose in Section 4.2 and Section 4.3 without rounding drift.',
  '3. Tighten the discussion of compute budgets so readers can compare wall-clock GPU hours across all four baselines.',
  '4. Ensure all references to Figure 2a and Figure 2b use consistent terminology for the attention routing weights.',
  '5. Confirm that the appendix theorem proof states the Lipschitz smoothness constant explicitly before Lemma A.1.',
  '6. Add a concise limitation sentence noting sensitivity to sparse citation graphs on low-resource domains.',
  '7. Cross-check the hyperparameter table in Appendix B against the exact learning-rate schedules used in our final checkpoints.',
  '8. Confirm that the statistical significance tests report Benjamini-Hochberg adjusted p-values for every pairwise baseline comparison.',
  '9. Verify that dataset license notices and ethical impact statements appear in the dedicated camera-ready checklist section.',
  '10. Audit all inline citations in Section 2 so venue names, arXiv identifiers, and publication years follow uniform formatting.',
  '11. Confirm that the qualitative error analysis covers at least one failure case from each benchmark split.',
  '12. Keep every equation label unchanged so cross-references in the rebuttal response letter stay valid.',
  '13. Double-check the hidden-needle-token-9482 keyword near the bottom of this prompt so Chat Find expands collapsed bubbles cleanly.',
  '14. Summarize any remaining LaTeX overfull hbox warnings that exceed 3pt in the two-column IEEE layout.',
  '15. Finally, verify that the bibliography keys resolve cleanly with zero undefined citations.',
].join('\n');

const baseTask = {
  id: 'ws1-task-main',
  projectId: 'paper',
  agent: 'claude',
  name: 'ws1-parity',
  title: 'Refine Section 4 evaluation and ablations',
  instructions: 'Tighten the evaluation narrative.',
  worktree: '/tmp/paper',
  threadId: 'thread-ws1',
  turnId: null,
  status: 'idle',
  createdAt: now - 2 * dayMs,
  updatedAt: now - 10_000,
  feedbackCursor: 0,
  error: null,
  review: null,
};

const secondaryTask = {
  ...baseTask,
  id: 'ws1-task-other',
  name: 'ws1-other',
  title: 'Check bibliography formatting',
  createdAt: now - 3 * dayMs,
  updatedAt: now - dayMs,
};

const runtime = { connected: true, authenticated: true, models: [{ id: 'claude-sonnet', name: 'Claude Sonnet', isDefault: true, efforts: [], defaultEffort: null }] };

function createFixtureState() {
  const tasks = [{ ...secondaryTask }, { ...baseTask }];
  const itemsByTask = new Map([
    [
      secondaryTask.id,
      [
        {
          id: 'other-u1',
          taskId: secondaryTask.id,
          type: 'user',
          text: 'Verify BibTeX entries.',
          createdAt: now - dayMs,
        },
      ],
    ],
    [
      baseTask.id,
      [
        {
          id: 'u-earlier',
          taskId: baseTask.id,
          type: 'user',
          text: 'Tighten the opening paragraph of Section 4 so the main benchmark finding comes first.',
          createdAt: now - dayMs - 3600_000, // Yesterday
          meta: { skill: { id: 'polish', name: 'Polish', icon: 'pen' } },
        },
        {
          id: 'ws1-task-main:t1:a1',
          taskId: baseTask.id,
          type: 'assistant',
          status: 'completed',
          text: 'I moved the primary benchmark gain to the opening sentence of Section 4 and trimmed two redundant transitions.\n\nAll table references remain aligned with the updated numbering.',
          createdAt: now - dayMs - 3500_000,
        },
        {
          id: 'u-long',
          taskId: baseTask.id,
          type: 'user',
          text: longUserText,
          createdAt: now - 1800_000,
        },
        {
          id: 'ws1-task-main:t2:a2',
          taskId: baseTask.id,
          type: 'assistant',
          status: 'completed',
          text: 'I audited Table 3 and Section 4.2, aligned the five-seed standard deviations, and added the GPU-hour budget note.',
          createdAt: now - 1700_000,
        },
        {
          id: 'u-grouped-1',
          taskId: baseTask.id,
          type: 'user',
          text: 'Also check the caption punctuation on Figure 2.',
          createdAt: now - 600_000,
          meta: { intent: 'steer' },
        },
        {
          id: 'u-grouped-2',
          taskId: baseTask.id,
          type: 'user',
          text: 'And keep the appendix notation consistent with Section 3.',
          createdAt: now - 540_000,
          meta: { intent: 'promoted_queued_to_steer' },
        },
        {
          id: 'ws1-task-main:t3:a3',
          taskId: baseTask.id,
          type: 'assistant',
          status: 'completed',
          text: 'Updated the Figure 2 caption punctuation and aligned every appendix symbol with Section 3. The manuscript compiles cleanly with zero warnings.',
          createdAt: now - 480_000,
        },
      ],
    ],
  ]);
  const forkCalls = [];
  return {
    tasks,
    itemsByTask,
    forkCalls,
    snapshot() {
      return {
        version: 'test',
        csrf: 'fixture',
        projects: [{ id: 'paper', name: 'Neural Proof Assistant', path: '/tmp/paper' }],
        tasks,
        requests: [],
        runtime,
        runtimes: { claude: runtime },
      };
    },
  };
}

async function setupRoutes(page, fixture) {
  await page.route('**/api/**', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const json = data => route.fulfill({ json: data });
    if (url.pathname === '/api/runtime/requirements') return json(readyRequirements);
    if (url.pathname === '/api/state') return json(fixture.snapshot());
    if (url.pathname === '/api/updates') return json({ currentVersion: 'test', phase: 'idle', canUpdate: false });
    if (url.pathname === '/api/note-alternatives') return json({ noteAlternatives: true, noteAlternativeRange: 'few' });
    if (url.pathname === '/api/indirect-changes') return json({ indirectChanges: false });
    if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (url.pathname.endsWith('/skills')) {
      return json({
        skills: [
          { id: 'polish', name: 'Polish', description: 'Tighten prose', hint: 'Polish the text', icon: 'pen', source: 'builtin' },
        ],
      });
    }
    if (url.pathname.endsWith('/note-results')) return json({ notes: [] });
    if (url.pathname.endsWith('/files')) return json({ document: null, files: [] });
    if (url.pathname.endsWith('/git')) return json({ files: [], branch: 'main' });
    if (url.pathname.endsWith('/manuscript')) return json({ git: { files: [] }, annotations: [], build: { status: 'building', current: false } });
    const itemsMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/items$/);
    if (itemsMatch) {
      const id = decodeURIComponent(itemsMatch[1]);
      return json({ items: fixture.itemsByTask.get(id) || [] });
    }
    const forkMatch = url.pathname.match(/^\/api\/tasks\/([^/]+)\/fork$/);
    if (forkMatch && req.method() === 'POST') {
      const sourceId = decodeURIComponent(forkMatch[1]);
      const body = req.postDataJSON() || {};
      fixture.forkCalls.push({ sourceId, body });
      const forkedId = `ws1-fork-${fixture.forkCalls.length}`;
      const sourceItems = fixture.itemsByTask.get(sourceId) || [];
      let sliced = sourceItems;
      if (body.beforeItemId) {
        const idx = sourceItems.findIndex(item => item.id === body.beforeItemId);
        sliced = idx >= 0 ? sourceItems.slice(0, idx) : [];
      } else if (body.itemId) {
        const idx = sourceItems.findIndex(item => item.id === body.itemId);
        sliced = idx >= 0 ? sourceItems.slice(0, idx + 1) : sourceItems;
      }
      const forkedTask = {
        ...baseTask,
        id: forkedId,
        name: `p-${forkedId}`,
        title: body.title || `${baseTask.title} (fork)`,
        restart: { taskId: sourceId, kind: 'fork' },
        handoff: sliced.length > 0,
        status: 'idle',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      fixture.tasks.push(forkedTask);
      fixture.itemsByTask.set(
        forkedId,
        sliced.map((item, idx) => ({ ...item, id: `${forkedId}:cloned:${idx}`, taskId: forkedId })),
      );
      return json(forkedTask);
    }
    throw Error(`Unexpected fixture request ${req.method()} ${url.pathname}`);
  });
}

async function installClipboardStub(page) {
  await page.addInitScript(() => {
    const writes = [];
    window.__clipboardWrites = writes;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async text => { writes.push(text); },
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

try {
  // 1. Desktop light & dark mode verification
  const fixture = createFixtureState();
  const desktopContext = await browser.newContext({
    locale: 'en-US',
    colorScheme: 'light',
    viewport: { width: 1200, height: 820 },
  });
  const page = await desktopContext.newPage();
  page.on('pageerror', error => errors.push(`desktop: ${error.message}`));
  await installClipboardStub(page);
  await setupRoutes(page, fixture);

  await page.goto(origin);
  await placeChatFull(page);

  const panel = page.locator('#conversation-panel');
  await expect(panel.locator('.message.user')).toHaveCount(4);
  await expect(panel.locator('.message.assistant')).toHaveCount(3);

  // A. Latest assistant message action bar is always visible; earlier assistant bars hidden at rest.
  const assistantRows = panel.locator('.message.assistant');
  await page.mouse.move(8, 8);
  await expect(assistantRows.nth(2).locator('.assistant-message-actions')).toHaveAttribute('data-always-visible', 'true');
  await expect(assistantRows.nth(2).locator('.assistant-message-actions')).toHaveCSS('opacity', '1');
  await expect(assistantRows.nth(0).locator('.assistant-message-actions')).toHaveCSS('opacity', '0');

  // Verify no middle dots appear in any new message action bar or steer intent marker!
  const newChromeTexts = await panel.locator('.message-actions, .user-message-intent, .user-message-collapse-toggle').allTextContents();
  for (const txt of newChromeTexts) {
    assert.ok(!txt.includes('·'), `Unexpected middle dot in chrome text: ${JSON.stringify(txt)}`);
  }

  // B. Day-aware timestamp: yesterday message displays "Yesterday ..." and has full tooltip.
  const earlierUser = panel.locator('.message.user[data-item-id="u-earlier"]');
  const yesterdayTime = earlierUser.locator('.user-actions-below .msg-timestamp');
  await expect(yesterdayTime).toContainText(/^Yesterday /);
  const fullTip = await yesterdayTime.getAttribute('title');
  assert.ok(fullTip && /\d{4}/.test(fullTip) && !fullTip.includes('·'), `Expected full date tooltip without middle dot, got: ${fullTip}`);

  // C. User message hover bar: hidden at rest, revealed on hover, copy check feedback, copy link!
  await expect(earlierUser.locator('.user-actions-below')).toHaveCSS('opacity', '0');
  await earlierUser.scrollIntoViewIfNeeded();
  await earlierUser.hover();
  await expect(earlierUser.locator('.user-actions-below')).toHaveCSS('opacity', '1');

  // Screenshot: ws1-user-hover-light.png
  await panel.screenshot({ animations: 'disabled', path: path.join(screenshotDir, 'ws1-user-hover-light.png') });

  // Capture ws1-user-hover-dark.png cleanly before clicking copy buttons
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const darkBubbleBg = await earlierUser.locator('.message-body').evaluate(el => getComputedStyle(el).backgroundColor);
  assert.notEqual(darkBubbleBg, 'rgb(0, 0, 0)', `Dark user bubble must lift above true black canvas, got ${darkBubbleBg}`);
  await earlierUser.locator('.message-body').hover();
  await expect(earlierUser.locator('.user-actions-below')).toHaveCSS('opacity', '1');
  await panel.screenshot({ animations: 'disabled', path: path.join(screenshotDir, 'ws1-user-hover-dark.png') });
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await earlierUser.locator('.message-body').hover();

  // Copy button feedback on user message
  const userCopyBtn = earlierUser.locator('.user-actions-below [data-msg-action="copy"]');
  await userCopyBtn.click();
  await expect(userCopyBtn).toHaveAttribute('data-copied', '');
  await expect(userCopyBtn).toHaveAccessibleName('Copied');

  // Copy link button produces `#task=<taskId>&msg=<itemId>`
  const userLinkBtn = earlierUser.locator('.user-actions-below [data-msg-action="copy-link"]');
  await userLinkBtn.click();
  await expect(userLinkBtn).toHaveAttribute('data-copied', '');
  await expect(userLinkBtn).toHaveAccessibleName('Link copied');
  const copiedValues = await page.evaluate(() => window.__clipboardWrites);
  assert.equal(copiedValues[0], 'Tighten the opening paragraph of Section 4 so the main benchmark finding comes first.');
  assert.ok(copiedValues[1].includes('#task=ws1-task-main&msg=u-earlier'), `Unexpected message link: ${copiedValues[1]}`);

  // D. Long user message auto-collapse (2x = 352px threshold) with fade mask + toggle + auto-expand on Chat Find!
  const longUser = panel.locator('.message.user[data-item-id="u-long"]');
  await longUser.scrollIntoViewIfNeeded();
  const foldEl = longUser.locator('.user-message-fold');
  await expect(foldEl).toHaveAttribute('data-user-message-collapsible', 'true');
  await expect(foldEl).toHaveAttribute('data-user-message-collapsed', 'true');
  await expect(foldEl).toHaveAttribute('data-user-message-fade', 'true');
  const foldHeight = await foldEl.evaluate(el => el.getBoundingClientRect().height);
  assert.ok(foldHeight <= 177, `Expected collapsed height <= 176px, got ${foldHeight}`);
  const toggleBtn = longUser.locator('[data-user-collapse-toggle="true"]');
  await expect(toggleBtn).toHaveText('Show full message');
  await expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');

  // Screenshot: ws1-long-collapse-light.png (blur prior button focus & move mouse off so no stray hover bar bleeds)
  await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
  await page.mouse.move(8, 8);
  await panel.screenshot({ animations: 'disabled', path: path.join(screenshotDir, 'ws1-long-collapse-light.png') });

  // Manual toggle expand & collapse
  await toggleBtn.click();
  await expect(foldEl).toHaveAttribute('data-user-message-collapsed', 'false');
  await expect(toggleBtn).toHaveText('Show less');
  const expandedHeight = await foldEl.evaluate(el => el.getBoundingClientRect().height);
  assert.ok(expandedHeight > 352, `Expected expanded height > 352px (2x threshold), got ${expandedHeight}`);
  await toggleBtn.click();
  await expect(foldEl).toHaveAttribute('data-user-message-collapsed', 'true');

  // Chat Find (Cmd/Ctrl+F) targeting text hidden inside collapsed user message MUST auto-expand it!
  const modKey = process.platform === 'darwin' ? 'Meta' : 'Control';
  await longUser.click();
  await page.keyboard.press(`${modKey}+f`);
  const findInput = panel.locator('.chat-find input');
  await expect(findInput).toBeVisible();
  await findInput.fill('hidden-needle-token-9482');
  await expect(foldEl).toHaveAttribute('data-user-message-collapsed', 'false');
  await expect(panel.locator('.chat-find .pdf-find-count')).toHaveText('1 of 1');
  await findInput.press('Escape');
  // Re-collapse u-long and jump to bottom so scroll settles cleanly before hovering grouped1.
  await toggleBtn.click();
  await expect(foldEl).toHaveAttribute('data-user-message-collapsed', 'true');
  await panel.locator('.messages').evaluate(el => { el.scrollTop = el.scrollHeight; });

  // E. Steer intent marker + grouped consecutive user messages with floating actions on wide container!
  const grouped1 = panel.locator('.message.user[data-item-id="u-grouped-1"]');
  const grouped2 = panel.locator('.message.user[data-item-id="u-grouped-2"]');
  await grouped1.scrollIntoViewIfNeeded();
  await expect(grouped1).toHaveAttribute('data-grouped-next', 'true');
  await expect(grouped2).toHaveAttribute('data-grouped-prev', 'true');
  await expect(grouped1.locator('.user-message-intent')).toBeVisible();
  await expect(grouped1.locator('.user-message-intent')).toHaveText('Steer');
  // Consecutive steer suppresses duplicate marker on grouped2 (matching T3 continuesSteer)
  await expect(grouped2.locator('.user-message-intent')).toHaveCount(0);

  // On wide desktop viewport (>= 592px container), grouped1 floats its actions to the left of the bubble!
  await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
  await grouped1.locator('.message-body').hover();
  const floatBar = grouped1.locator('.user-actions-float');
  await expect(floatBar).toBeVisible();
  await expect(floatBar).toHaveCSS('opacity', '1');
  await expect(grouped1.locator('.user-actions-below')).toBeHidden();
  const floatGeometry = await grouped1.evaluate(el => {
    const bar = el.querySelector('.user-actions-float').getBoundingClientRect();
    const bubble = el.querySelector('.message-body').getBoundingClientRect();
    return { barRight: bar.right, bubbleLeft: bubble.left };
  });
  assert.ok(floatGeometry.barRight <= floatGeometry.bubbleLeft + 2, `Floating actions must sit to the left of the bubble: ${JSON.stringify(floatGeometry)}`);

  // Screenshot: ws1-steer-and-grouped-light.png (floating left actions visible beside grouped bubble!)
  await panel.screenshot({ animations: 'disabled', path: path.join(screenshotDir, 'ws1-steer-and-grouped-light.png') });

  // F. Assistant hover action bar: verify T3 order (Copy -> Fork -> Reply -> Timestamp), blur prior focus!
  const lastAssistant = panel.locator('.message.assistant[data-item-id="ws1-task-main:t3:a3"]');
  await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
  await lastAssistant.scrollIntoViewIfNeeded();
  await lastAssistant.hover();
  await expect(lastAssistant.locator('[data-msg-action="copy"]')).toBeVisible();
  await expect(lastAssistant.locator('[data-msg-action="fork"]')).toBeVisible();
  await expect(lastAssistant.locator('[data-msg-action="reply"]')).toBeVisible();
  const actionOrder = await lastAssistant.locator('.assistant-message-actions [data-msg-action]').evaluateAll(
    els => els.map(el => el.getAttribute('data-msg-action')),
  );
  assert.deepEqual(actionOrder, ['copy', 'fork', 'reply'], `Assistant actions must follow T3 order Copy -> Fork -> Reply, got ${JSON.stringify(actionOrder)}`);

  // Screenshot: ws1-assistant-hover-light.png
  await panel.screenshot({ animations: 'disabled', path: path.join(screenshotDir, 'ws1-assistant-hover-light.png') });

  // Dark mode screenshot: assistant hover
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
  await lastAssistant.hover();
  await panel.screenshot({ animations: 'disabled', path: path.join(screenshotDir, 'ws1-assistant-hover-dark.png') });

  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

  // G. Reply to assistant response inserts chat draft card into composer!
  await lastAssistant.scrollIntoViewIfNeeded();
  await lastAssistant.locator('[data-msg-action="reply"]').click();
  await expect(panel.locator('.review-draft')).toBeVisible();
  await expect(panel.locator('.review-draft blockquote')).toContainText('Updated the Figure 2 caption punctuation');

  // H. Edit from here dialog -> Edit in composer auto-stashes any unsent draft, restores prompt + skill,
  //    then editing skill-less message clears stale skill!
  const composerInput = panel.locator('form.composer > textarea');
  await composerInput.fill('Unsent draft that must be auto-stashed before editing');
  await earlierUser.scrollIntoViewIfNeeded();
  await earlierUser.hover();
  await earlierUser.locator('.user-actions-below [data-msg-action="edit"]').click();
  const editDialog = page.locator('dialog.edit-message-dialog');
  await expect(editDialog).toBeVisible();
  await editDialog.locator('[data-edit-dialog-action="composer"]').click();
  await expect(editDialog).toBeHidden();
  await expect(composerInput).toHaveValue('Tighten the opening paragraph of Section 4 so the main benchmark finding comes first.');
  await expect(panel.locator('form.composer .composer-skill .skill-chip')).toContainText('Polish');
  await expect(composerInput).toBeFocused();
  await expect(panel.locator('[data-prompt-stash-badge="true"]')).toContainText('1');

  await grouped2.scrollIntoViewIfNeeded();
  await grouped2.hover();
  await grouped2.locator('.user-actions-below [data-msg-action="edit"]').click();
  await expect(editDialog).toBeVisible();
  await editDialog.locator('[data-edit-dialog-action="composer"]').click();
  await expect(editDialog).toBeHidden();
  await expect(composerInput).toHaveValue('And keep the appendix notation consistent with Section 3.');
  await expect(panel.locator('form.composer .composer-skill .skill-chip')).toHaveCount(0);

  // I. Deep-link `#task=ws1-task-main&msg=u-earlier` scrolls to and flashes that exact message,
  //    clears the URL hash via history.replaceState so reload & re-click work,
  //    and nonexistent `#msg=` / `#task=` hashes clear cleanly without trapping task switching!
  await lastAssistant.scrollIntoViewIfNeeded();
  await page.evaluate(() => { window.location.hash = '#task=ws1-task-main&msg=u-earlier'; });
  await expect(earlierUser).toHaveAttribute('data-chat-reveal', 'true');
  await expect.poll(() => page.evaluate(() => window.location.hash)).toBe('');

  // Re-clicking the exact same deep-link hash works immediately because the previous hash was cleared!
  await page.evaluate(() => { window.location.hash = '#task=ws1-task-main&msg=u-earlier'; });
  await expect(earlierUser).toHaveAttribute('data-chat-reveal', 'true');
  await expect.poll(() => page.evaluate(() => window.location.hash)).toBe('');

  // Nonexistent message ID must clear cleanly and NOT trap navigation away to another task
  await page.evaluate(() => { window.location.hash = '#task=ws1-task-main&msg=does-not-exist-999'; });
  await page.waitForTimeout(150);
  await page.locator('[data-task="ws1-task-other"] .task-link').click();
  await expect(panel.locator('.message.user[data-item-id="other-u1"]')).toBeVisible();
  // Return cleanly via deep link to ws1-task-main (verifies monotonic seq works after previous link cleared!)
  await page.evaluate(() => { window.location.hash = '#task=ws1-task-main&msg=u-grouped-1'; });
  await expect(grouped1).toHaveAttribute('data-chat-reveal', 'true');
  // Nonexistent task ID must also clear cleanly without trapping navigation
  await page.evaluate(() => { window.location.hash = '#task=nonexistent-task&msg=foo'; });
  await page.waitForTimeout(150);
  await page.locator('[data-task="ws1-task-other"] .task-link').click();
  await expect(panel.locator('.message.user[data-item-id="other-u1"]')).toBeVisible();
  await page.locator('[data-task="ws1-task-main"] .task-link').click();
  await expect(lastAssistant).toBeVisible();

  // J. Fork from assistant response creates and opens the forked task with "Forked from" label!
  await lastAssistant.scrollIntoViewIfNeeded();
  await lastAssistant.locator('[data-msg-action="fork"]').click();
  await expect.poll(() => fixture.forkCalls.length).toBe(1);
  assert.equal(fixture.forkCalls[0].sourceId, 'ws1-task-main');
  assert.equal(fixture.forkCalls[0].body.itemId, 'ws1-task-main:t3:a3');
  await expect(panel.locator('.restart-link')).toContainText('Forked from');
  await expect(panel.locator('.restart-link')).toContainText('Refine Section 4 evaluation and ablations');

  // K. Live zh-Hans localization check
  await page.evaluate(() => {
    localStorage.setItem('papilot:language', 'zh-Hans');
    window.dispatchEvent(new StorageEvent('storage', { key: 'papilot:language', newValue: 'zh-Hans' }));
  });
  await expect(panel.locator('.restart-link')).toContainText('派生自');
  await expect(panel.locator('.message.assistant').last().locator('[data-msg-action="reply"]')).toHaveAccessibleName('回复此回答');
  await expect(panel.locator('.message.assistant').last().locator('[data-msg-action="fork"]')).toHaveAccessibleName('从此回答派生');
  await desktopContext.close();

  // 2. Mobile viewport (390px, touch): actions always visible below bubble (no floating overlap), >=36px touch targets!
  const mobileFixture = createFixtureState();
  const mobileContext = await browser.newContext({
    locale: 'en-US',
    colorScheme: 'light',
    viewport: { width: 390, height: 844 },
    hasTouch: true,
  });
  const mobilePage = await mobileContext.newPage();
  mobilePage.on('pageerror', error => errors.push(`mobile: ${error.message}`));
  await installClipboardStub(mobilePage);
  await setupRoutes(mobilePage, mobileFixture);

  await mobilePage.goto(origin);
  await mobilePage.locator('.view-selector').getByRole('button', { name: 'Chat', exact: true }).click();
  const mobilePanel = mobilePage.locator('#conversation-panel');
  await expect(mobilePanel.locator('.message.user')).toHaveCount(4);

  const mobileGrouped1 = mobilePanel.locator('.message.user[data-item-id="u-grouped-1"]');
  await mobileGrouped1.scrollIntoViewIfNeeded();
  await expect(mobileGrouped1.locator('.user-actions-below')).toBeVisible();
  await expect(mobileGrouped1.locator('.user-actions-below')).toHaveCSS('opacity', '1');
  await expect(mobileGrouped1.locator('.user-actions-float')).toBeHidden();

  const touchBox = await mobileGrouped1.locator('.user-actions-below [data-msg-action="copy"]').boundingBox();
  assert.ok(touchBox && touchBox.width >= 36 && touchBox.height >= 36, `Mobile touch target too small: ${JSON.stringify(touchBox)}`);

  const mobileOverflow = await mobilePage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  assert.equal(mobileOverflow, false, 'Mobile viewport should have zero horizontal overflow');

  await mobilePage.screenshot({ animations: 'disabled', path: path.join(screenshotDir, 'ws1-mobile-light.png') });
  await mobileContext.close();

  assert.deepEqual(errors, []);
  console.log('PASS: Message hover actions, day-aware timestamps, edit/rewind, reply-to-response, message deep-links, fork, steer intent markers, and long-message collapse verified across desktop light/dark and mobile.');
} finally {
  await browser.close();
  await server.close();
}
