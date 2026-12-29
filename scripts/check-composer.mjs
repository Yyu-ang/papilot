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

const runtime = {
  connected: true,
  authenticated: true,
  account: null,
  error: null,
  models: [
    { id: 'gpt-5.4', name: 'GPT-5.4', isDefault: true, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
  ],
};
const git = {
  remote: true,
  branch: 'main',
  upstream: 'origin/main',
  ahead: 0,
  behind: 0,
  head: { hash: 'abc1234', subject: 'Draft', date: 1 },
  files: [],
};
const skills = [
  { id: 'polish', name: 'Polish', description: 'Improve clarity and flow, keeping the meaning', hint: 'Which part?', source: 'builtin' },
  { id: 'proofread', name: 'Proofread', description: 'Fix typos, grammar and punctuation without rewording', hint: '', source: 'builtin' },
];

function createFixture() {
  const task = {
    id: 'task-composer',
    projectId: 'paper',
    agent: 'codex',
    name: 'task-composer',
    title: 'Refine Section 3 methodology',
    instructions: 'Clarify the convergence theorem assumptions in Section 3.',
    worktree: '/tmp/paper-tasks/task-composer',
    threadId: 'thread-composer',
    turnId: null,
    model: 'gpt-5.4',
    status: 'idle',
    deferred: true,
    createdAt: 1000,
    updatedAt: 5000,
    feedbackCursor: 0,
    error: null,
    review: null,
  };
  const items = [
    {
      id: 'u-1',
      taskId: task.id,
      type: 'user',
      text: 'Clarify the convergence theorem assumptions in Section 3.',
      createdAt: 10_000,
    },
    {
      id: 'a-1',
      taskId: task.id,
      type: 'assistant',
      text: 'Updated Theorem 1 in `sections/method.tex` to state the Lipschitz continuity constant explicitly and aligned the proof notation with Appendix A.',
      createdAt: 12_000,
    },
  ];
  const messages = [];
  const inputHistory = [
    'Tighten the abstract to under 180 words.',
    'Check all cross-references to Lemma 2.',
  ];

  const snapshot = () => ({
    version: 'test',
    csrf: 'fixture',
    projects: [{ id: 'paper', name: 'Attention Mechanics', path: '/tmp/paper', createdAt: 1 }],
    tasks: [task],
    requests: [],
    runtime,
    runtimes: { codex: runtime, papilot: runtime, claude: runtime },
    inputHistory,
  });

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
      if (url.pathname === '/api/quick-model') return json({ choice: null });
      if (url.pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
      if (url.pathname.endsWith('/files')) return json({ document: null, files: [] });
      if (url.pathname.endsWith('/skills')) return json({ skills });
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
        messages.push(body);
        items.push({ id: `u-sent-${messages.length}`, taskId: task.id, type: 'user', text: body.text, createdAt: Date.now() });
        return json({ ok: true });
      }
      throw new Error(`Unexpected fixture request ${method} ${url.pathname}`);
    });
  }

  return { task, messages, install };
}

/** Resolve any CSS color string into [r, g, b, a] via canvas. */
async function readRgba(locator, cssProp) {
  return locator.evaluate((el, prop) => {
    const raw = getComputedStyle(el)[prop];
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = raw;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    return { raw, rgba: [r, g, b, a] };
  }, cssProp);
}

const errors = [];

try {
  // 1. Desktop Light Mode: Surface geometry, calm neutral focus, disabled disc, interactions, New Task card
  const lightFixture = createFixture();
  const page = await browser.newPage({ locale: 'en-US', colorScheme: 'light', viewport: { width: 1360, height: 860 } });
  page.on('pageerror', err => errors.push(`desktop-light: ${err.message}`));
  await lightFixture.install(page);
  await page.goto(origin);
  await page.locator(`[data-task="${lightFixture.task.id}"] .task-link`).click();

  const panel = page.locator('#conversation-panel');
  const composer = panel.locator('form.composer');
  const textarea = composer.locator('> textarea');
  const sendButton = composer.locator('.send-button[type="submit"]');
  const plusButton = composer.locator('.composer-plus');

  await expect(composer).toBeVisible();
  await expect(textarea).toBeVisible();

  // Verify 16px rounded squircle card + elevated light surface.
  const idleMetrics = await composer.evaluate(el => {
    const s = getComputedStyle(el);
    return {
      borderRadius: s.borderRadius,
      boxShadow: s.boxShadow,
      backgroundColor: s.backgroundColor,
    };
  });
  assert.equal(idleMetrics.borderRadius, '16px', `Expected 16px composer radius, got ${idleMetrics.borderRadius}`);
  assert.notEqual(idleMetrics.boxShadow, 'none', 'Light composer should have subtle T3 elevation shadow');

  // Verify disabled send button: 32px × 32px clean neutral soft disc (not blue!).
  await expect(sendButton).toBeDisabled();
  const sendBox = await sendButton.boundingBox();
  assert.ok(sendBox && Math.round(sendBox.width) === 32 && Math.round(sendBox.height) === 32, `Expected 32x32 desktop send button, got ${sendBox?.width}x${sendBox?.height}`);
  const disabledBg = await readRgba(sendButton, 'backgroundColor');
  const [dr, dg, db, da] = disabledBg.rgba;
  assert.ok(da > 10 && Math.abs(dr - dg) < 12 && Math.abs(dg - db) < 12, `Disabled send button should be a neutral soft disc, got ${disabledBg.raw} -> rgba(${disabledBg.rgba.join(',')})`);

  const plusBox = await plusButton.boundingBox();
  assert.ok(plusBox && Math.round(plusBox.width) === 28 && Math.round(plusBox.height) === 28, `Expected 28x28 desktop + button, got ${plusBox?.width}x${plusBox?.height}`);

  // Focus textarea -> border stays calm neutral (NOT loud cobalt blue!).
  await textarea.focus();
  await expect(textarea).toBeFocused();
  const focusedBorder = await readRgba(composer, 'borderTopColor');
  const [fr, fg, fb, fa] = focusedBorder.rgba;
  assert.ok(fa > 10 && Math.abs(fr - fg) < 15 && Math.abs(fg - fb) < 15, `Focused composer border must stay calm neutral (NOT blue), got ${focusedBorder.raw} -> rgba(${focusedBorder.rgba.join(',')})`);

  // Screenshot 1: active chat composer in light mode (idle + focused).
  await panel.screenshot({ path: 'test-results/composer-t3-light.png' });

  // Click-surface-to-focus: fill text, blur textarea, click empty padding in .composer-footer -> focuses textarea with caret at end!
  await textarea.fill('Hello surface focus');
  await textarea.evaluate(el => { el.setSelectionRange(2, 2); el.blur(); });
  await expect(textarea).not.toBeFocused();
  const footerBox = await composer.locator('.composer-footer').boundingBox();
  assert.ok(footerBox, 'Expected composer footer box');
  // Click empty middle gap of composer-footer (between left options and right send button).
  await page.mouse.click(footerBox.x + footerBox.width * 0.65, footerBox.y + footerBox.height / 2);
  await expect(textarea).toBeFocused();
  const caretAfterSurfaceClick = await textarea.evaluate(el => ({ start: el.selectionStart, end: el.selectionEnd, len: el.value.length }));
  assert.deepEqual(caretAfterSurfaceClick, { start: 19, end: 19, len: 19 }, 'Click-surface-to-focus should place caret at end');

  // Verify enabled send button is flat matte cobalt (boxShadow === 'none') and preserves focus on pointerdown.
  const enabledSendShadow = await sendButton.evaluate(el => getComputedStyle(el).boxShadow);
  assert.equal(enabledSendShadow, 'none', 'Primary send button must be flat matte (box-shadow: none)');

  const blurredOnPointerDown = await page.evaluate(() => {
    const area = document.querySelector('#conversation-panel form.composer textarea');
    const btn = document.querySelector('#conversation-panel form.composer .send-button[type="submit"]');
    let blurred = false;
    area.addEventListener('blur', () => { blurred = true; }, { once: true });
    const pd = new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 });
    btn.dispatchEvent(pd);
    return { blurred, defaultPrevented: pd.defaultPrevented };
  });
  assert.equal(blurredOnPointerDown.defaultPrevented, true, 'Send button pointerdown should prevent focus loss');
  assert.equal(blurredOnPointerDown.blurred, false, 'Textarea must not blur on send button pointerdown');

  // Multi-line ArrowUp / ArrowDown history navigation preserving in-progress draft.
  await textarea.fill('Draft line 1\nDraft line 2');
  await textarea.evaluate(el => el.setSelectionRange(el.value.length, el.value.length));
  // ArrowUp from line 2 moves to line 1 without recalling history.
  await textarea.press('ArrowUp');
  await expect(textarea).toHaveValue('Draft line 1\nDraft line 2');
  // ArrowUp from line 1 recalls newest history entry.
  await textarea.press('ArrowUp');
  await expect(textarea).toHaveValue('Check all cross-references to Lemma 2.');
  // ArrowUp again recalls older entry.
  await textarea.press('ArrowUp');
  await expect(textarea).toHaveValue('Tighten the abstract to under 180 words.');
  // ArrowDown from the end of the recalled prompt steps forward and restores the exact multi-line draft!
  await textarea.evaluate(el => el.setSelectionRange(el.value.length, el.value.length));
  await textarea.press('ArrowDown');
  await expect(textarea).toHaveValue('Check all cross-references to Lemma 2.');
  await textarea.evaluate(el => el.setSelectionRange(el.value.length, el.value.length));
  await textarea.press('ArrowDown');
  await expect(textarea).toHaveValue('Draft line 1\nDraft line 2');

  // IME composition guard: Enter with isComposing or keyCode 229 must NEVER submit!
  await textarea.fill('日本語テスト');
  await textarea.evaluate(el => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, cancelable: true }));
  });
  assert.equal(lightFixture.messages.length, 0, 'IME Enter must not submit message');

  // Escape hierarchy: closes skill menu keeping focus, without losing draft.
  await textarea.fill('/');
  await expect(composer.locator('.skill-menu')).toBeVisible();
  // IME composing Escape must not close menu.
  await textarea.evaluate(el => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }));
  });
  await expect(composer.locator('.skill-menu')).toBeVisible();
  // Real Escape closes menu and keeps focus & draft intact.
  await textarea.press('Escape');
  await expect(composer.locator('.skill-menu')).toHaveCount(0);
  await expect(textarea).toBeFocused();
  await expect(textarea).toHaveValue('/');
  await textarea.fill('');

  // Flicker-free drag-and-drop depth counter over child elements + window blur reset!
  const dragCheck = await composer.evaluate(async form => {
    const area = form.querySelector('textarea');
    const tick = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const makeDrag = type => {
      const dt = new DataTransfer();
      dt.items.add(new File(['hello'], 'notes.txt', { type: 'text/plain' }));
      return new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt });
    };
    form.dispatchEvent(makeDrag('dragenter'));
    await tick();
    const afterFormEnter = form.classList.contains('dragging');
    // Crossing into child textarea fires dragenter on child then dragleave on form -> must NOT flicker off!
    area.dispatchEvent(makeDrag('dragenter'));
    form.dispatchEvent(makeDrag('dragleave'));
    await tick();
    const afterChildCross = form.classList.contains('dragging');
    // Leaving textarea clears dragging cleanly.
    area.dispatchEvent(makeDrag('dragleave'));
    await tick();
    const afterLeaveAll = form.classList.contains('dragging');
    // Re-enter then blur window -> must reset dragging cleanly.
    form.dispatchEvent(makeDrag('dragenter'));
    await tick();
    const beforeBlur = form.classList.contains('dragging');
    window.dispatchEvent(new Event('blur'));
    await tick();
    const afterBlur = form.classList.contains('dragging');
    return { afterFormEnter, afterChildCross, afterLeaveAll, beforeBlur, afterBlur };
  });
  assert.deepEqual(dragCheck, {
    afterFormEnter: true,
    afterChildCross: true,
    afterLeaveAll: false,
    beforeBlur: true,
    afterBlur: false,
  }, `Drag depth counter must be flicker-free and reset on blur, got ${JSON.stringify(dragCheck)}`);

  // Clicking non-button areas inside an open composer popover must NOT steal focus or close it.
  await composer.locator('.agent-picker-trigger').click();
  const pickerPanel = composer.locator('.agent-picker-panel');
  await expect(pickerPanel).toBeVisible();
  const pickerHeader = pickerPanel.locator('.agent-options-head, .model-group-head, .agent-picker-footer').first();
  await expect(pickerHeader).toBeVisible();
  await pickerHeader.click();
  await expect(pickerPanel).toBeVisible();
  await expect(textarea).not.toBeFocused();
  await page.keyboard.press('Escape');

  // Selecting text in the chat thread above and clicking composer footer padding must still focus textarea.
  await page.evaluate(() => {
    const msg = document.querySelector('#conversation-panel .message.assistant .message-body');
    if (!msg) return;
    const range = document.createRange();
    range.selectNodeContents(msg);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  });
  await textarea.blur();
  await composer.locator('.composer-footer').click({ position: { x: 4, y: 4 } });
  await expect(textarea).toBeFocused();

  // Drag-over highlight must hold even when focused at <= 680px viewport width.
  await page.setViewportSize({ width: 640, height: 860 });
  await textarea.focus();
  const narrowDragBg = await composer.evaluate(async form => {
    const normalBorder = getComputedStyle(form).borderColor;
    const dt = new DataTransfer();
    dt.items.add(new File(['hi'], 'narrow.txt', { type: 'text/plain' }));
    form.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const dragBorder = getComputedStyle(form).borderColor;
    window.dispatchEvent(new Event('blur'));
    return { normalBorder, dragBorder };
  });
  assert.notEqual(narrowDragBg.dragBorder, narrowDragBg.normalBorder, `Dragging border must override focus-within at <=680px, got ${JSON.stringify(narrowDragBg)}`);
  await page.setViewportSize({ width: 1360, height: 860 });

  // Screenshot 3: New Task welcome/composer card in light mode.
  await page.locator('.manuscript-link').click();
  await page.getByRole('tab', { name: 'New task', exact: true }).click();
  const newTaskPanel = page.locator('.new-task-panel');
  const newTaskComposer = newTaskPanel.locator('form.composer');
  await expect(newTaskComposer).toBeVisible();
  const newTaskRadius = await newTaskComposer.evaluate(el => getComputedStyle(el).borderRadius);
  assert.equal(newTaskRadius, '16px', `New Task composer must also have 16px border-radius, got ${newTaskRadius}`);
  await newTaskPanel.screenshot({ path: 'test-results/composer-t3-new-task-light.png' });
  await page.close();

  // 2. Desktop OLED Dark Mode: lifted card, inset highlight (no outer drop shadow), neutral focus, typing state
  const darkFixture = createFixture();
  const darkPage = await browser.newPage({ locale: 'en-US', colorScheme: 'dark', viewport: { width: 1360, height: 860 } });
  darkPage.on('pageerror', err => errors.push(`desktop-dark: ${err.message}`));
  await darkFixture.install(darkPage);
  await darkPage.goto(origin);
  await darkPage.locator(`[data-task="${darkFixture.task.id}"] .task-link`).click();

  const darkPanel = darkPage.locator('#conversation-panel');
  const darkComposer = darkPanel.locator('form.composer');
  const darkTextarea = darkComposer.locator('> textarea');
  await expect(darkComposer).toBeVisible();

  const darkMetrics = await darkComposer.evaluate(el => {
    const s = getComputedStyle(el);
    return { borderRadius: s.borderRadius, boxShadow: s.boxShadow };
  });
  assert.equal(darkMetrics.borderRadius, '16px');
  assert.ok(darkMetrics.boxShadow.includes('inset'), `Dark composer should use subtle inset highlight only, got ${darkMetrics.boxShadow}`);

  await darkTextarea.focus();
  await darkTextarea.fill('Compare the convergence rate in Theorem 1 against the baseline bound in Appendix B.\nKeep the notation consistent with Eq. (4).');
  const darkSend = darkComposer.locator('.send-button[type="submit"]');
  await expect(darkSend).toBeEnabled();
  await expect(darkSend).toHaveCSS('color', 'rgb(255, 255, 255)');
  const darkFocusedBorder = await readRgba(darkComposer, 'borderTopColor');
  const [dfr, dfg, dfb] = darkFocusedBorder.rgba;
  assert.ok(Math.abs(dfr - dfg) < 15 && Math.abs(dfg - dfb) < 15, `Dark focused border must stay neutral, got ${darkFocusedBorder.raw}`);

  // Screenshot 2: active chat composer in OLED dark mode (typing).
  await darkPanel.screenshot({ path: 'test-results/composer-t3-dark.png' });
  await darkPage.close();

  // 3. Mobile 390px viewport: 16px radius, 16px textarea font-size (no iOS zoom), >= 36px touch targets, no overflow
  const mobileFixture = createFixture();
  const mobileContext = await browser.newContext({
    locale: 'en-US',
    colorScheme: 'light',
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  const mobilePage = await mobileContext.newPage();
  mobilePage.on('pageerror', err => errors.push(`mobile: ${err.message}`));
  await mobileFixture.install(mobilePage);
  await mobilePage.goto(origin);
  const chatTab = mobilePage.getByRole('button', { name: 'Chat', exact: true });
  await chatTab.click();
  await expect(chatTab).toHaveAttribute('aria-pressed', 'true');
  await expect(mobilePage.locator('html')).not.toHaveClass(/switching-workspace/);
  await mobilePage.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

  const mobileComposer = mobilePage.locator('#conversation-panel form.composer');
  const mobileTextarea = mobileComposer.locator('> textarea');
  const mobileSend = mobileComposer.locator('.send-button[type="submit"]');
  const mobilePlus = mobileComposer.locator('.composer-plus');
  await expect(mobileComposer).toBeVisible();

  const mobileStyles = await mobileComposer.evaluate(form => {
    const area = form.querySelector('textarea');
    return {
      radius: getComputedStyle(form).borderRadius,
      fontSize: parseFloat(getComputedStyle(area).fontSize),
    };
  });
  assert.equal(mobileStyles.radius, '16px', `Mobile composer must keep 16px radius, got ${mobileStyles.radius}`);
  assert.ok(mobileStyles.fontSize >= 16, `Mobile textarea font-size must be >= 16px to prevent iOS zoom, got ${mobileStyles.fontSize}`);

  const mobileSendBox = await mobileSend.boundingBox();
  const mobilePlusBox = await mobilePlus.boundingBox();
  assert.ok(mobileSendBox && mobileSendBox.width >= 36 && mobileSendBox.height >= 36, `Mobile send button must be >= 36px, got ${mobileSendBox?.width}x${mobileSendBox?.height}`);
  assert.ok(mobilePlusBox && mobilePlusBox.width >= 36 && mobilePlusBox.height >= 36, `Mobile + button must be >= 36px, got ${mobilePlusBox?.width}x${mobilePlusBox?.height}`);

  const overflowX = await mobilePage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  assert.equal(overflowX, false, 'Mobile view must not overflow horizontally');

  // Screenshot 4: 390px mobile composer.
  await mobilePage.screenshot({ path: 'test-results/composer-t3-mobile.png' });
  await mobileContext.close();

  assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join('; ')}`);
  console.log('PASS: T3 Composer surface, controls, interactions, and mobile layout verified');
} finally {
  await browser.close();
  await server.close();
}
