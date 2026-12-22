import { readyRequirements } from './required-tools-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';

const SCREENSHOT_DIR = process.env.PAPILOT_SCREENSHOT_DIR || 'test-results';
fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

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

const LATEX_40_LINES = Array.from({ length: 40 }, (_, idx) => {
  const n = idx + 1;
  if (n === 1) return '\\begin{theorem}[Spectral Convergence]';
  if (n === 40) return '\\end{theorem}';
  return `  % Step ${n}: Bound the residual norm under Lipschitz constant $L_${n}$.`;
}).join('\n');

const TALL_MULTILINE_DRAFT = [
  'Please revise Section 4.2 to clarify all three convergence assumptions:',
  '1. State the uniform Lipschitz constant explicitly before Lemma 3.',
  '2. Align the step-size notation between Theorem 1 and Appendix B.',
  '3. Add a brief remark comparing the sample complexity against the baseline.',
  '4. Check that Equation (12) matches the empirical plot in Figure 4.',
  '5. Keep the paragraph concise so Section 4 stays within two pages.',
].join('\n');

function buildLongItems(taskId) {
  const baseNow = Date.now();
  const items = [];
  for (let i = 1; i <= 14; i++) {
    const start = baseNow - (15 - i) * 120_000;
    items.push({
      id: `u-${i}`,
      taskId,
      type: 'user',
      text: `Revision pass ${i}: check the notation, proofs, and figure captions in Section ${i} and verify every cross-reference.`,
      createdAt: start,
    });
    items.push({
      id: `a-${i}`,
      taskId,
      type: 'assistant',
      text: `Completed revision pass ${i} in \`sections/sec${i}.tex\`. Verified equation references, tightened the exposition, and aligned the notation across the proof steps and appendix lemmas so the transitions read cleanly.`,
      createdAt: start + 35_000,
    });
  }
  return items;
}

function createFixture() {
  const task = {
    id: 'task-composer-power',
    projectId: 'paper',
    agent: 'codex',
    name: 'task-composer-power',
    title: 'Refine convergence proof & tables',
    instructions: 'Refine the convergence theorem and ablation tables.',
    worktree: '/tmp/paper-tasks/task-composer-power',
    threadId: 'thread-power',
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
  const items = buildLongItems(task.id);
  const messages = [];

  const snapshot = () => ({
    version: 'test',
    csrf: 'fixture',
    projects: [{ id: 'paper', name: 'Attention Mechanics', path: '/tmp/paper', createdAt: 1 }],
    tasks: [task],
    requests: [],
    runtime,
    runtimes: { codex: runtime, papilot: runtime, claude: runtime },
    inputHistory: [],
  });

  async function install(page) {
    await page.route('**/api/**', async route => {
      const req = route.request();
      const method = req.method();
      const url = new URL(req.url());
      const json = data => route.fulfill({ json: data });

      if (url.pathname === '/api/updates') return json({ currentVersion: 'test', latestVersion: null, phase: 'idle', checkedAt: 1, error: null, canUpdate: false });
      if (url.pathname === '/api/runtime/requirements') return json(readyRequirements);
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

async function dispatchPaste(textarea, plainText) {
  return await textarea.evaluate((el, text) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', text);
    const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
    return el.dispatchEvent(ev);
  }, plainText);
}

const errors = [];

try {
  // =========================================================================
  // 1. Desktop Light Mode: Stash, Auto-Collapse, and Pasted-Long-Text Chips
  // =========================================================================
  const lightFixture = createFixture();
  const page = await browser.newPage({ locale: 'en-US', colorScheme: 'light', viewport: { width: 1360, height: 860 } });
  page.on('pageerror', err => errors.push(`desktop-light: ${err.message}`));
  await lightFixture.install(page);
  await page.goto(origin);
  await page.locator(`[data-task="${lightFixture.task.id}"] .task-link`).click();

  const panel = page.locator('#conversation-panel');
  const messagesScroller = panel.locator('.messages');
  const composer = panel.locator('form.composer');
  const textarea = composer.locator('> textarea');
  const stashButton = composer.locator('[data-composer-stash-button="true"]');
  const stashBadge = panel.locator('[data-prompt-stash-badge="true"]');
  const stashDrawer = panel.locator('[data-composer-stash-drawer="true"]');

  await expect(composer).toBeVisible();
  await expect(stashButton).toHaveCount(0);
  await expect(stashBadge).toHaveCount(0);

  // --- Feature 1: Draft Stash Menu + Badge ---
  await textarea.fill('Rewrite Theorem 2 using tighter Lipschitz assumptions.');
  await expect(stashButton).toBeVisible();
  await stashButton.click();
  await expect(textarea).toHaveValue('');
  await expect(stashBadge).toBeVisible();
  await expect(stashBadge).toContainText('1');

  // Stash a second draft via keyboard shortcut Alt+Shift+S!
  await textarea.fill('Compare Table 3 ablations against the baseline runtime.');
  await textarea.press('Alt+Shift+KeyS');
  await expect(textarea).toHaveValue('');
  await expect(stashBadge).toContainText('2');

  // Open stash menu and capture light screenshot (move pointer off rows so only keyboard-highlighted row 0 is active).
  await stashBadge.click();
  await expect(stashDrawer).toBeVisible();
  await expect(stashDrawer.locator('[data-stash-entry]')).toHaveCount(2);
  await expect(stashDrawer.locator('.composer-stash-row.is-highlighted')).toHaveCount(1);
  await expect(stashDrawer.locator('.composer-stash-restore-pill')).toHaveCount(0);
  await panel.screenshot({ path: path.join(SCREENSHOT_DIR, 'ws4-stash-menu-light.png') });

  // Escape closes stash menu and restores focus to textarea.
  await page.keyboard.press('Escape');
  await expect(stashDrawer).toHaveCount(0);
  await expect(textarea).toBeFocused();

  // Keyboard nav: ArrowDown highlights 2nd entry, Enter restores it cleanly.
  await stashBadge.click();
  await expect(stashDrawer).toBeVisible();
  await expect(stashDrawer.locator('[data-stash-entry]').nth(0)).toHaveAttribute('data-highlighted', 'true');
  await page.keyboard.press('ArrowDown');
  await expect(stashDrawer.locator('[data-stash-entry]').nth(1)).toHaveAttribute('data-highlighted', 'true');
  await expect(stashDrawer.locator('.composer-stash-row.is-highlighted')).toHaveCount(1);
  await page.keyboard.press('Enter');
  await expect(stashDrawer).toHaveCount(0);
  await expect(textarea).toHaveValue('Rewrite Theorem 2 using tighter Lipschitz assumptions.');
  await expect(stashBadge).toContainText('1');

  // Re-stash current draft, open menu, and verify typing in textarea auto-closes stash menu!
  await textarea.press('Alt+Shift+KeyS');
  await expect(stashBadge).toContainText('2');
  await stashBadge.click();
  await expect(stashDrawer).toBeVisible();
  await textarea.focus();
  await page.keyboard.type('Quick unrelated question about Appendix C.');
  await expect(stashDrawer).toHaveCount(0);

  // Open stash menu with active draft, restore older entry -> swaps current draft into stash!
  await stashBadge.click();
  await expect(stashDrawer).toBeVisible();
  await stashDrawer.locator('[data-stash-restore]').nth(1).click();
  await expect(stashDrawer).toHaveCount(0);
  await expect(textarea).toHaveValue('Compare Table 3 ablations against the baseline runtime.');
  await expect(stashBadge).toContainText('2');

  // Verify the swapped draft was saved at the top of the stash, then delete it via Mod+Backspace!
  await stashBadge.click();
  await expect(stashDrawer.locator('[data-stash-entry]').first()).toContainText('Quick unrelated question about Appendix C.');
  await page.keyboard.press(`${MOD}+Backspace`);
  await expect(stashDrawer.locator('[data-stash-entry]')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(stashDrawer).toHaveCount(0);
  await expect(stashBadge).toContainText('1');

  // Reload and verify stash persists in browserStorage.
  await page.reload();
  await expect(stashBadge).toBeVisible();
  await expect(stashBadge).toContainText('1');

  // --- Feature 2: Auto-Collapse Tall Composer when Scrolling Up ---
  await textarea.fill(TALL_MULTILINE_DRAFT);
  await textarea.blur();
  await expect(textarea).not.toBeFocused();

  // Scroll significantly upward in .messages (> 160px from bottom).
  const scrollMetrics = await messagesScroller.evaluate(el => {
    el.scrollTop = 0;
    el.dispatchEvent(new Event('scroll'));
    return { scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, scrollTop: el.scrollTop };
  });
  assert.ok(scrollMetrics.scrollHeight - scrollMetrics.clientHeight > 300, `Expected scrollable thread, got ${JSON.stringify(scrollMetrics)}`);

  const collapsedPreview = composer.locator('[data-collapsed-composer-preview="true"]');
  const collapsedSend = composer.locator('.composer-collapsed-actions .send-button[type="submit"]');
  await expect(composer).toHaveClass(/is-collapsed/);
  await expect(collapsedPreview).toBeVisible();
  await expect(collapsedPreview).toContainText('Please revise Section 4.2');
  await expect(collapsedPreview).toHaveAttribute('aria-label', 'Expand composer');
  await expect(collapsedSend).toBeVisible();

  // Focusing collapsed preview (e.g. via Tab) must NOT hijack focus by auto-expanding.
  await collapsedPreview.focus();
  await expect(collapsedPreview).toBeFocused();
  await expect(composer).toHaveClass(/is-collapsed/);
  await collapsedPreview.blur();

  // Capture collapsed composer light screenshot.
  await panel.screenshot({ path: path.join(SCREENSHOT_DIR, 'ws4-collapsed-composer-light.png') });

  // Clicking "Latest messages" while collapsed expands the composer automatically.
  await panel.locator('button.jump-latest').click();
  await expect(composer).not.toHaveClass(/is-collapsed/);
  await expect(collapsedPreview).toHaveCount(0);

  // Scroll up again (blurred) -> collapses, then click collapsed preview -> expands and focuses textarea.
  await textarea.blur();
  await messagesScroller.evaluate(el => {
    el.scrollTop = 0;
    el.dispatchEvent(new Event('scroll'));
  });
  await expect(composer).toHaveClass(/is-collapsed/);
  await collapsedPreview.click();
  await expect(composer).not.toHaveClass(/is-collapsed/);
  await expect(collapsedPreview).toHaveCount(0);
  await expect(textarea).toBeFocused();

  // Scroll back to bottom (resets manual expand), then scroll up again (blurred) -> collapses, then Alt+Shift+S stashes even while collapsed!
  await messagesScroller.evaluate(el => {
    el.scrollTop = el.scrollHeight;
    el.dispatchEvent(new Event('scroll'));
  });
  await textarea.blur();
  await messagesScroller.evaluate(el => {
    el.scrollTop = 0;
    el.dispatchEvent(new Event('scroll'));
  });
  await expect(composer).toHaveClass(/is-collapsed/);
  await page.keyboard.press('Alt+Shift+KeyS');
  await expect(textarea).toHaveValue('');
  await expect(composer).not.toHaveClass(/is-collapsed/);
  await expect(stashBadge).toContainText('2');

  // Scroll back to bottom before pasted-text tests.
  await messagesScroller.evaluate(el => {
    el.scrollTop = el.scrollHeight;
    el.dispatchEvent(new Event('scroll'));
  });
  await expect(panel.locator('button.jump-latest')).toHaveCount(0);

  // --- Feature 3: Pasted-Long-Text Auto-Chip ---
  await textarea.focus();
  await textarea.fill('Refactor this LaTeX proof for clarity:');

  // Shift+Mod+V bypasses auto-chipping (event is NOT defaultPrevented, no chip created).
  await page.keyboard.press(`${MOD}+Shift+KeyV`);
  const bypassNotPrevented = await dispatchPaste(textarea, LATEX_40_LINES);
  assert.equal(bypassNotPrevented, true, 'Shift+Mod+V must bypass auto-chipping so plain paste passes through');
  const pastedChip = composer.locator('[data-pasted-chip]');
  await expect(pastedChip).toHaveCount(0);

  // Normal paste of 40-line LaTeX block creates compact auto-chip (event IS defaultPrevented).
  const INDENTED_LATEX = `    ${LATEX_40_LINES}`;
  const normalNotPrevented = await dispatchPaste(textarea, INDENTED_LATEX);
  assert.equal(normalNotPrevented, false, 'Long paste without bypass must be intercepted into a chip');

  await expect(pastedChip).toHaveCount(1);
  const chipTitle = pastedChip.locator('.pasted-chip-title');
  const chipTitleText = await chipTitle.innerText();
  assert.ok(chipTitleText.includes('40 lines,') && chipTitleText.includes('KB'), `Expected unclipped compact chip title, got: ${chipTitleText}`);
  assert.equal(chipTitleText.includes('·'), false, `Pasted chip must NOT contain middle dots: ${chipTitleText}`);
  const titleClipped = await chipTitle.evaluate(el => el.scrollWidth > el.clientWidth + 1);
  assert.equal(titleClipped, false, `Pasted chip title must not clip size unit in split pane: ${chipTitleText}`);
  await expect(pastedChip.locator('[data-pasted-preview]')).toHaveAttribute('aria-label', /Pasted text \(40 lines,/);
  // Textarea should keep only the short instruction, not the 40 pasted lines.
  await expect(textarea).toHaveValue('Refactor this LaTeX proof for clarity:');

  // Capture pasted chip light screenshot.
  await panel.screenshot({ animations: 'disabled', path: path.join(SCREENSHOT_DIR, 'ws4-pasted-chip-light.png') });

  // Preview chip in native <dialog>, verify pasting inside dialog editor does NOT create a second outer chip,
  // verify backdrop click light-dismiss works on Chrome/Electron, then edit & save via Mod+Enter!
  const previewTrigger = pastedChip.locator('[data-pasted-preview]');
  await previewTrigger.click();
  const dialog = page.locator('dialog.pasted-dialog-backdrop');
  await expect(dialog).toBeVisible();
  const dialogEditor = dialog.locator('textarea.pasted-dialog-editor');
  await expect(dialogEditor).toHaveValue(INDENTED_LATEX);

  // Paste 40-line block inside dialog editor: must NOT bubble to outer composer form to add another chip.
  const dialogPasteNotPrevented = await dispatchPaste(dialogEditor, LATEX_40_LINES);
  assert.equal(dialogPasteNotPrevented, true, 'Paste inside PastedTextDialog editor must not be intercepted by outer composer');
  await expect(pastedChip).toHaveCount(1);

  // Light-dismiss by clicking the outer backdrop corner outside the dialog card.
  await dialog.click({ position: { x: 8, y: 8 } });
  await expect(dialog).toHaveCount(0);
  await expect(previewTrigger).toBeFocused();

  // Re-open, edit text, save via Mod+Enter, verify focus restores to chip trigger!
  await previewTrigger.click();
  await expect(dialog).toBeVisible();
  const EDITED_LATEX = `${INDENTED_LATEX}\n% Edited in dialog`;
  await dialogEditor.fill(EDITED_LATEX);
  await dialogEditor.press(`${MOD}+Enter`);
  await expect(dialog).toHaveCount(0);
  await expect(previewTrigger).toBeFocused();

  // Submit sends edited text transparently with leading indentation preserved and clears textarea + chip!
  await composer.locator('.send-button[type="submit"]').click();
  await expect.poll(() => lightFixture.messages.length).toBe(1);
  assert.equal(
    lightFixture.messages[0].text,
    `Refactor this LaTeX proof for clarity:\n\n${EDITED_LATEX}`,
  );
  await expect(textarea).toHaveValue('');
  await expect(pastedChip).toHaveCount(0);

  // Test Inline button inserts at the caret position without stealing textarea focus!
  await textarea.focus();
  await textarea.fill('Before After');
  await textarea.evaluate(el => { el.setSelectionRange(7, 7); });
  await dispatchPaste(textarea, LATEX_40_LINES);
  await expect(pastedChip).toHaveCount(1);
  await pastedChip.locator('[data-pasted-inline]').click();
  await expect(pastedChip).toHaveCount(0);
  await expect(textarea).toHaveValue(`Before \n${LATEX_40_LINES}\nAfter`);
  await expect(textarea).toBeFocused();

  await page.close();

  // =========================================================================
  // 2. Desktop OLED Dark Mode Screenshots
  // =========================================================================
  const darkFixture = createFixture();
  const darkPage = await browser.newPage({ locale: 'en-US', colorScheme: 'dark', viewport: { width: 1360, height: 860 } });
  darkPage.on('pageerror', err => errors.push(`desktop-dark: ${err.message}`));
  await darkFixture.install(darkPage);
  await darkPage.goto(origin);
  await darkPage.locator(`[data-task="${darkFixture.task.id}"] .task-link`).click();

  const darkPanel = darkPage.locator('#conversation-panel');
  const darkScroller = darkPanel.locator('.messages');
  const darkComposer = darkPanel.locator('form.composer');
  const darkTextarea = darkComposer.locator('> textarea');
  const darkStashBtn = darkComposer.locator('[data-composer-stash-button="true"]');
  const darkStashBadge = darkPanel.locator('[data-prompt-stash-badge="true"]');

  // Dark stash menu screenshot
  await darkTextarea.fill('Tighten the introduction motivation paragraph.');
  await darkStashBtn.click();
  await darkTextarea.fill('Audit every citation in Section 2 against references.bib.');
  await darkStashBtn.click();
  await darkStashBadge.click();
  await expect(darkPanel.locator('[data-composer-stash-drawer="true"]')).toBeVisible();
  await darkPanel.screenshot({ path: path.join(SCREENSHOT_DIR, 'ws4-stash-menu-dark.png') });
  await darkPage.keyboard.press('Escape');

  // Dark collapsed composer screenshot
  await darkTextarea.fill(TALL_MULTILINE_DRAFT);
  await darkTextarea.blur();
  await darkScroller.evaluate(el => {
    el.scrollTop = 0;
    el.dispatchEvent(new Event('scroll'));
  });
  await expect(darkComposer).toHaveClass(/is-collapsed/);
  await darkPanel.screenshot({ path: path.join(SCREENSHOT_DIR, 'ws4-collapsed-composer-dark.png') });
  await darkComposer.locator('[data-collapsed-composer-preview="true"]').click();

  // Scroll back to bottom before capturing dark pasted chip screenshot.
  await darkScroller.evaluate(el => {
    el.scrollTop = el.scrollHeight;
    el.dispatchEvent(new Event('scroll'));
  });
  await expect(darkPanel.locator('button.jump-latest')).toHaveCount(0);

  // Dark pasted chip screenshot
  await darkTextarea.fill('Check the notation in this proof:');
  await dispatchPaste(darkTextarea, LATEX_40_LINES);
  await expect(darkComposer.locator('[data-pasted-chip]')).toHaveCount(1);
  await darkPanel.screenshot({ path: path.join(SCREENSHOT_DIR, 'ws4-pasted-chip-dark.png') });
  await darkPage.close();

  // =========================================================================
  // 3. Mobile 390px Light Mode Screenshot & Overflow Check
  // =========================================================================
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

  const mobilePanel = mobilePage.locator('#conversation-panel');
  const mobileComposer = mobilePanel.locator('form.composer');
  const mobileTextarea = mobileComposer.locator('> textarea');
  await expect(mobileComposer).toBeVisible();

  // Stash one draft and paste a 40-line LaTeX chip on mobile to test full responsive layout!
  await mobileTextarea.fill('Verify Lemma 4 boundary conditions.');
  await mobileComposer.locator('[data-composer-stash-button="true"]').click();
  await mobileTextarea.fill('Summarize this LaTeX theorem:');
  await dispatchPaste(mobileTextarea, LATEX_40_LINES);
  await expect(mobileComposer.locator('[data-pasted-chip]')).toHaveCount(1);
  await expect(mobilePanel.locator('[data-prompt-stash-badge="true"]')).toBeVisible();

  const overflowX = await mobilePage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  assert.equal(overflowX, false, 'Mobile view must not overflow horizontally with stash badge and pasted chip');

  // Verify mobile touch targets are >= 36px.
  for (const [label, locator] of [
    ['stash badge', mobilePanel.locator('[data-prompt-stash-badge="true"]')],
    ['pasted inline button', mobileComposer.locator('[data-pasted-inline]')],
    ['pasted remove button', mobileComposer.locator('[data-pasted-remove]')],
  ]) {
    const box = await locator.boundingBox();
    assert.ok(box && box.height >= 36, `Expected mobile ${label} height >= 36px, got ${JSON.stringify(box)}`);
  }

  await mobilePage.waitForTimeout(200);
  await mobilePage.screenshot({ path: path.join(SCREENSHOT_DIR, 'ws4-mobile-light.png') });
  await mobileContext.close();

  assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join('; ')}`);
  console.log('PASS: Composer power features (stash, auto-collapse, pasted-long-text chips) verified across light, dark, and mobile');
} finally {
  await browser.close();
  await server.close();
}
