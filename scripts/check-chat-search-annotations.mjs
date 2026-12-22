import { readyRequirements } from './required-tools-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';

// Focus-scoped Cmd/Ctrl+F Chat Search (CSS Custom Highlight API, collapsed <details>
// expansion, keyboard cycling, PDF Find isolation) and Chat Text Annotations
// (floating Annotate pill, multi-message draft cards, persistent highlights,
// click-to-reveal, submission payload & NotesMessage header, desktop dark & mobile).
const screenshotDir = process.env.PAPILOT_CHAT_SCREENSHOTS || '';
if (screenshotDir) fs.mkdirSync(screenshotDir, { recursive: true });
const snap = async (page, name) => {
  if (screenshotDir) await page.screenshot({ path: path.join(screenshotDir, name) });
};

const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const origin = `http://127.0.0.1:${server.server.address().port}`;
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });

const modKey = process.platform === 'darwin' ? 'Meta' : 'Control';

const task = {
  id: 'chat-search-task-0001', projectId: 'paper', name: 'p-chat-search', title: 'Tighten convergence proof',
  instructions: 'Tighten convergence proof', worktree: '/tmp/paper-tasks/p-chat-search', threadId: 't', turnId: null,
  model: null, status: 'idle', deferred: true, createdAt: 1, updatedAt: 1, feedbackCursor: 0, error: null, review: null,
};
const snapshot = {
  version: 'test', csrf: 'fixture',
  projects: [{ id: 'paper', name: 'Paper', path: '/tmp/paper', createdAt: 1 }],
  tasks: [task], requests: [],
  runtime: { connected: true, authenticated: true, account: null, error: null, models: [] },
  inputHistory: [],
};
const git = { remote: true, branch: 'main', upstream: 'origin/main', ahead: 0, behind: 0, head: { hash: 'abc1234', subject: 'Draft', date: 1 }, files: [] };

const tallPreLines = [
  'Compiled main.tex cleanly with spectral-radius diagnostic verified.',
  ...Array.from({ length: 58 }, (_, i) => `Build output line ${i + 2}: processing section ${i + 2} diagnostics.`),
  'Final diagnostic line 60: deep-pre-sentinel-token confirmed at bottom of log.',
].join('\n');

const makeItems = () => [
  { id: 'u1', taskId: task.id, type: 'user', text: 'Please tighten the convergence proof in Section 2 and keep Assumption 1 explicit.', createdAt: 1000 },
  { id: 't1', taskId: task.id, type: 'command', text: 'latexmk -pdf main.tex', detail: tallPreLines, status: 'completed', createdAt: 1500 },
  { id: 't2', taskId: task.id, type: 'tool', text: 'Read proofs.tex', detail: 'Verified Lemma 4 constants.', status: 'completed', createdAt: 1600 },
  { id: 'a1', taskId: task.id, type: 'assistant', text: 'I revised **Theorem 2** using the `Lyapunov` bound and made **Assumption 1** explicit.\n\nWe also verified that **Theorem 2** holds under non-convex stepsizes with a tighter leading constant.', createdAt: 2000 },
  ...Array.from({ length: 12 }, (_, i) => ({
    id: `filler-${i}`,
    taskId: task.id,
    type: i % 2 === 0 ? 'user' : 'assistant',
    text: `Iteration ${i + 1}: checked auxiliary bound ${i + 1} and verified formatting across paragraphs so the thread scrolls naturally.`,
    createdAt: 3000 + i * 100,
  })),
  { id: 'a2', taskId: task.id, type: 'assistant', text: 'Final check: **Theorem 2** and the appendix notation now match Section 2.', createdAt: 5000 },
];

async function setupRoutes(page, items, messages, customSnapshot = snapshot) {
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url()), json = data => route.fulfill({ json: data });
    if (url.pathname === '/api/updates') return json({ currentVersion: customSnapshot.version, latestVersion: null, phase: 'idle', checkedAt: 1, error: null, canUpdate: true });
    if (url.pathname === '/api/runtime/requirements') return json(readyRequirements);
    if (url.pathname === '/api/state') return json(customSnapshot);
    if (url.pathname === '/api/note-alternatives') return json({ noteAlternatives: true, noteAlternativeRange: 'few' });
    if (url.pathname === '/api/indirect-changes') return json({ indirectChanges: false });
    if (url.pathname === '/api/quick-notes') return json({ quickNotes: null });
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
    if (url.pathname.endsWith('/messages')) {
      const body = route.request().postDataJSON();
      messages.push(body);
      items.push({
        id: `u-sent-${messages.length}`,
        taskId: task.id,
        type: 'user',
        text: body.text || '',
        meta: body.notes ? { notes: body.notes } : undefined,
        createdAt: Date.now(),
      });
      return json({ ok: true });
    }
    throw new Error(`Unexpected app request ${url.pathname}`);
  });
}

async function selectSubstringInMessage(page, itemId, phrase) {
  await page.evaluate(({ itemId, phrase }) => {
    const article = document.querySelector(`.message[data-item-id="${itemId}"]`);
    if (!article) throw new Error(`Missing message ${itemId}`);
    const body = article.querySelector('.message-body');
    if (!body) throw new Error(`Missing body for ${itemId}`);
    body.scrollIntoView({ block: 'center', behavior: 'instant' });
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const nodes = [];
    let full = '';
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      nodes.push({ node, start: full.length, end: full.length + node.data.length });
      full += node.data;
    }
    const start = full.indexOf(phrase);
    if (start === -1) throw new Error(`Phrase "${phrase}" not found in "${full}"`);
    const end = start + phrase.length;
    const startEntry = nodes.find(entry => start >= entry.start && start < entry.end);
    const endEntry = nodes.find(entry => end > entry.start && end <= entry.end);
    if (!startEntry || !endEntry) throw new Error(`Could not map range for "${phrase}"`);
    const range = document.createRange();
    range.setStart(startEntry.node, start - startEntry.start);
    range.setEnd(endEntry.node, end - endEntry.start);
    const selection = document.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  }, { itemId, phrase });
}

const errors = [];
try {
  // === 1. Desktop light + dark verification ===
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 900 } });
  page.on('pageerror', error => errors.push(`desktop: ${error.message}`));
  const items = makeItems();
  const messages = [];
  await setupRoutes(page, items, messages);
  await page.goto(origin);

  const chatPanel = page.locator('.activity-panel').first();
  const composerInput = page.getByRole('textbox', { name: 'Instructions for Codex' });
  await expect(composerInput).toBeVisible();
  // Desktop composer stays clean: no Find in chat button inside composer or visible on fine-pointer desktop.
  await expect(chatPanel.locator('.composer-actions .chat-find-trigger')).toHaveCount(0);
  await expect(chatPanel.locator('.chat-find-trigger')).toBeHidden();
  await expect(page.locator('.pdf-container .page').first()).toBeVisible();

  // 1a. Focus inside PDF viewer -> Cmd/Ctrl+F opens PDF Find, NOT Chat Search.
  await page.locator('.pdf-container').click();
  await page.keyboard.press(`${modKey}+f`);
  await expect(page.locator('.pdf-view .pdf-find input')).toBeVisible();
  await expect(chatPanel.locator('.chat-find')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.locator('.pdf-view .pdf-find')).toHaveCount(0);

  // 1b. Focus inside Chat composer -> Cmd/Ctrl+F opens Chat Search, NOT PDF Find.
  await composerInput.click();
  await page.keyboard.press(`${modKey}+f`);
  const chatFindInput = chatPanel.locator('.chat-find input');
  await expect(chatFindInput).toBeVisible();
  await expect(chatFindInput).toBeFocused();
  await expect(page.locator('.pdf-view .pdf-find')).toHaveCount(0);

  // Wait briefly for smooth scroll / pill fade-in before capturing screenshots.
  const settledSnap = async (targetPage, name) => {
    if (!screenshotDir) return;
    await targetPage.waitForTimeout(220);
    await snap(targetPage, name);
  };

  // 1c. Search across inline Markdown ("Theorem 2" appears in a1 twice and a2 once -> 3 matches).
  await chatFindInput.fill('Theorem 2');
  await expect(chatPanel.locator('.chat-find .pdf-find-count')).toHaveText('1 of 3');

  // Verify CSS Custom Highlight API is active and DOM inside <Markdown> was NOT mutated.
  const highlightInfo = await page.evaluate(() => ({
    supported: Boolean(CSS.highlights),
    currentSize: CSS.highlights?.get('chat-search-current')?.size ?? 0,
    otherSize: CSS.highlights?.get('chat-search')?.size ?? 0,
    injectedMarks: document.querySelectorAll('.thread mark').length,
  }));
  assert.equal(highlightInfo.supported, true);
  assert.equal(highlightInfo.currentSize, 1);
  assert.equal(highlightInfo.otherSize, 2);
  assert.equal(highlightInfo.injectedMarks, 0, 'Markdown DOM must not be mutated with <mark> nodes');

  // Cycle matches with Enter, Shift+Enter, and Next/Prev buttons.
  await chatFindInput.press('Enter');
  await expect(chatPanel.locator('.chat-find .pdf-find-count')).toHaveText('2 of 3');
  await chatFindInput.press('Enter');
  await expect(chatPanel.locator('.chat-find .pdf-find-count')).toHaveText('3 of 3');
  await chatFindInput.press('Shift+Enter');
  await expect(chatPanel.locator('.chat-find .pdf-find-count')).toHaveText('2 of 3');
  await chatPanel.getByRole('button', { name: 'Previous match' }).click();
  await expect(chatPanel.locator('.chat-find .pdf-find-count')).toHaveText('1 of 3');

  await settledSnap(page, 'chat-search-light.png');

  // 1d. Pressing Cmd/Ctrl+F again while open selects existing query.
  await page.keyboard.press(`${modKey}+f`);
  const selectedLen = await chatFindInput.evaluate(el => el.selectionEnd - el.selectionStart);
  assert.equal(selectedLen, 'Theorem 2'.length);

  // 1e. Searching inside collapsed <details class="tool-group"> auto-expands it,
  // and searching a deep match inside a tall scrollable <pre> scrolls the <pre> into view.
  const toolGroup = chatPanel.locator('details.tool-group').first();
  assert.equal(await toolGroup.evaluate(el => el.open), false);
  await chatFindInput.fill('deep-pre-sentinel-token');
  await expect(chatPanel.locator('.chat-find .pdf-find-count')).toHaveText('1 of 1');
  assert.equal(await toolGroup.evaluate(el => el.open), true, 'collapsed tool-group should open when matched');
  await expect.poll(async () => page.evaluate(() => {
    const pre = document.querySelector('.tool-item pre');
    const scroller = document.querySelector('.messages');
    const current = CSS.highlights?.get('chat-search-current');
    const range = current ? Array.from(current)[0] : null;
    if (!pre || !scroller || !range) return null;
    const preRect = pre.getBoundingClientRect();
    const scrollerRect = scroller.getBoundingClientRect();
    const matchRect = range.getBoundingClientRect();
    return {
      preScrollTop: pre.scrollTop,
      preOverflow: pre.scrollHeight > pre.clientHeight,
      visibleInPre: matchRect.top >= preRect.top - 2 && matchRect.bottom <= preRect.bottom + 2,
      visibleInScroller: matchRect.top >= scrollerRect.top - 2 && matchRect.bottom <= scrollerRect.bottom + 2,
      visibleInViewport: matchRect.top >= 0 && matchRect.bottom <= window.innerHeight,
    };
  })).toMatchObject({
    preOverflow: true,
    visibleInPre: true,
    visibleInScroller: true,
    visibleInViewport: true,
  });
  const preScrollTop = await page.locator('.tool-item pre').first().evaluate(el => el.scrollTop);
  assert.ok(preScrollTop > 0, `expected <pre> scrollTop > 0, got ${preScrollTop}`);

  // 1f. No-match state disables Prev/Next.
  await chatFindInput.fill('nonexistent-xyz-term');
  await expect(chatPanel.locator('.chat-find .pdf-find-count')).toHaveText('No matches');
  await expect(chatPanel.getByRole('button', { name: 'Next match' })).toBeDisabled();
  await expect(chatPanel.getByRole('button', { name: 'Previous match' })).toBeDisabled();

  // 1g. Escape closes search even when focus is on Next/Previous button (not <input>),
  // clears highlights, and restores focus to composer.
  await chatFindInput.fill('Theorem 2');
  await expect(chatPanel.locator('.chat-find .pdf-find-count')).toHaveText('1 of 3');
  const nextBtn = chatPanel.getByRole('button', { name: 'Next match' });
  await nextBtn.click();
  await expect(chatPanel.locator('.chat-find .pdf-find-count')).toHaveText('2 of 3');
  await expect(nextBtn).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(chatPanel.locator('.chat-find')).toHaveCount(0);
  await expect(composerInput).toBeFocused();
  const clearedSearch = await page.evaluate(() => ({
    current: CSS.highlights?.get('chat-search-current')?.size ?? 0,
    other: CSS.highlights?.get('chat-search')?.size ?? 0,
  }));
  assert.deepEqual(clearedSearch, { current: 0, other: 0 });

  // 1h. Clicking plain message text (unfocusable) still routes Cmd/Ctrl+F to Chat Search.
  await page.locator('.message[data-item-id="a2"] .message-body').click();
  await page.keyboard.press(`${modKey}+f`);
  await expect(chatFindInput).toBeVisible();
  await chatFindInput.press('Escape');
  await expect(chatPanel.locator('.chat-find')).toHaveCount(0);

  // 1i. Focusing sidebar "Search tasks" after interacting with Chat must NOT open Chat Search or PDF Find.
  const searchTasksInput = page.getByRole('searchbox', { name: 'Search tasks' });
  await searchTasksInput.click();
  await expect(searchTasksInput).toBeFocused();
  await page.keyboard.press(`${modKey}+f`);
  await expect(chatPanel.locator('.chat-find')).toHaveCount(0);
  await expect(page.locator('.pdf-view .pdf-find')).toHaveCount(0);

  // === 2. Chat Text Annotation / Quoting ===
  // 2.0. Cross-message selection ending at offset 0 of a later <strong> in the next message must NOT offer Annotate.
  await page.evaluate(() => {
    const prev = document.querySelector('.message[data-item-id="filler-11"] .message-body');
    const nextStrong = document.querySelector('.message[data-item-id="a2"] .message-body strong');
    if (!prev || !nextStrong || !prev.firstChild || !nextStrong.firstChild) throw new Error('Missing cross-message fixtures');
    const range = document.createRange();
    range.setStart(prev.firstChild, 0);
    range.setEnd(nextStrong.firstChild, 0);
    const sel = document.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  });
  await page.waitForTimeout(80);
  await expect(chatPanel.locator('.chat-annotate-pill')).toHaveCount(0);

  // 2a. Select text crossing inline markdown in assistant message a1.
  await selectSubstringInMessage(page, 'a1', 'Theorem 2 using the Lyapunov bound');
  const annotatePill = chatPanel.locator('.chat-annotate-pill');
  await expect(annotatePill).toBeVisible();
  await settledSnap(page, 'chat-annotate-pill-light.png');

  // Click Annotate -> creates draft card, focuses its textarea, keeps excerpt highlighted.
  await annotatePill.click();
  const draftCards = chatPanel.locator('.review-draft-note');
  await expect(draftCards).toHaveCount(1);
  await expect(chatPanel.locator('.review-draft')).toContainText('Chat annotations');
  await expect(draftCards.first().locator('.review-draft-location')).toContainText('Chat');
  await expect(draftCards.first().locator('.review-draft-location')).toContainText('Codex');
  await expect(draftCards.first().locator('blockquote')).toHaveText('Theorem 2 using the Lyapunov bound');
  await expect(draftCards.first().locator('textarea')).toBeFocused();

  // Cmd/Ctrl+F directly inside the newly focused annotation textarea must open Chat Search
  // (not be blocked by textarea keydown stopPropagation), and Escape returns focus to it.
  await page.keyboard.press(`${modKey}+f`);
  await expect(chatFindInput).toBeVisible();
  await expect(chatFindInput).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(chatPanel.locator('.chat-find')).toHaveCount(0);
  await expect(draftCards.first().locator('textarea')).toBeFocused();

  await draftCards.first().locator('textarea').fill('State the Lyapunov constant explicitly.');

  // Annotating the exact same passage again deduplicates instead of creating a duplicate card.
  await selectSubstringInMessage(page, 'a1', 'Theorem 2 using the Lyapunov bound');
  await expect(annotatePill).toBeVisible();
  await annotatePill.click();
  await expect(draftCards).toHaveCount(1);
  await expect(draftCards.first().locator('textarea')).toHaveValue('State the Lyapunov constant explicitly.');

  const annoCount1 = await page.evaluate(() => CSS.highlights?.get('chat-annotation')?.size ?? 0);
  assert.equal(annoCount1, 1);

  // 2b. Select text in user message u1 -> adds second chat annotation card in the same draft.
  await selectSubstringInMessage(page, 'u1', 'keep Assumption 1 explicit');
  await expect(annotatePill).toBeVisible();
  await annotatePill.click();
  await expect(draftCards).toHaveCount(2);
  await expect(draftCards.nth(1).locator('.review-draft-location')).toContainText('Chat');
  await expect(draftCards.nth(1).locator('.review-draft-location')).toContainText('You');
  await expect(draftCards.nth(1).locator('textarea')).toBeFocused();
  await draftCards.nth(1).locator('textarea').fill('Also cross-reference Section 3.');

  const annoCount2 = await page.evaluate(() => CSS.highlights?.get('chat-annotation')?.size ?? 0);
  assert.equal(annoCount2, 2);

  // 2c. Scroll to the bottom, then click card 1's location header -> scrolls back & flashes message a1.
  await chatPanel.locator('.messages').evaluate(el => { el.scrollTop = el.scrollHeight; });
  await draftCards.first().locator('.review-draft-location button').first().click();
  await expect(chatPanel.locator('.message[data-item-id="a1"]')).toHaveAttribute('data-chat-reveal', 'true');
  await settledSnap(page, 'chat-annotations-light.png');

  // 2d. Dark theme visual inspection (Chat Search + active Chat Annotations together).
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await composerInput.click();
  await page.keyboard.press(`${modKey}+f`);
  await chatFindInput.fill('Theorem 2');
  await expect(chatPanel.locator('.chat-find .pdf-find-count')).toHaveText('1 of 3');
  await settledSnap(page, 'chat-search-annotations-dark.png');
  await chatFindInput.press('Escape');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

  // 2e. Submit the two chat annotations -> verify request payload & NotesMessage rendering.
  await chatPanel.getByRole('button', { name: 'Send instructions' }).click();
  await expect.poll(() => messages.length).toBe(1);
  assert.equal(messages[0].notes.length, 2);
  assert.equal(messages[0].notes[0].where, 'Chat · Codex');
  assert.equal(messages[0].notes[0].quote, 'Theorem 2 using the Lyapunov bound');
  assert.equal(messages[0].notes[0].comment, 'State the Lyapunov constant explicitly.');
  assert.equal(messages[0].notes[0].chat.itemId, 'a1');
  assert.equal(messages[0].notes[0].chat.speaker, 'Codex');
  assert.equal(messages[0].notes[1].where, 'Chat · You');
  assert.equal(messages[0].notes[1].chat.itemId, 'u1');

  await expect(chatPanel.locator('.review-draft')).toHaveCount(0);
  const clearedAnno = await page.evaluate(() => CSS.highlights?.get('chat-annotation')?.size ?? 0);
  assert.equal(clearedAnno, 0);

  const sentCard = chatPanel.locator('.notes-message').last();
  await expect(sentCard.locator('.sent-notes-head')).toHaveText('2 chat annotations');
  await expect(sentCard.locator('.sent-note-location').first()).toContainText('Chat');
  await expect(sentCard.locator('.sent-note-location').first()).toContainText('Codex');
  await expect(sentCard.locator('.sent-note-location').nth(1)).toContainText('Chat');
  await expect(sentCard.locator('.sent-note-location').nth(1)).toContainText('You');
  assert.doesNotMatch(await sentCard.locator('.sent-note-location').first().innerText(), /·/);
  await settledSnap(page, 'chat-sent-quotes-light.png');

  // 2f. Single chat quote with reply written directly in the main composer sends cleanly.
  await selectSubstringInMessage(page, 'a2', 'appendix notation now match Section 2');
  await expect(annotatePill).toBeVisible();
  await annotatePill.click();
  await expect(draftCards).toHaveCount(1);
  assert.doesNotMatch(await draftCards.first().locator('.review-draft-location').innerText(), /·/);
  await composerInput.fill('Can we double-check the symbol table too?');
  await chatPanel.getByRole('button', { name: 'Send instructions' }).click();
  await expect.poll(() => messages.length).toBe(2);
  assert.equal(messages[1].text, 'Can we double-check the symbol table too?');
  assert.equal(messages[1].notes.length, 1);
  assert.equal(messages[1].notes[0].quote, 'appendix notation now match Section 2');
  assert.equal(messages[1].notes[0].comment, '');
  await expect(chatPanel.locator('.review-draft')).toHaveCount(0);
  const replyCard = chatPanel.locator('.notes-message').last();
  await expect(replyCard.locator('.sent-notes-head')).toHaveText('Chat annotation');
  await expect(replyCard.locator('.notes-request-reply')).toHaveText('Can we double-check the symbol table too?');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await settledSnap(page, 'chat-sent-quotes-dark.png');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.close();

  // 2g. Without CSS `field-sizing: content`, adding the first quote to an initially
  // empty composer still attaches the ResizeObserver fallback and resizes on width changes.
  const fallbackPage = await browser.newPage({ locale: 'en-US', viewport: { width: 1280, height: 840 } });
  fallbackPage.on('pageerror', error => errors.push(`fallback: ${error.message}`));
  await fallbackPage.addInitScript(() => {
    const orig = CSS.supports.bind(CSS);
    CSS.supports = (prop, ...rest) => (prop === 'field-sizing' ? false : orig(prop, ...rest));
  });
  await setupRoutes(fallbackPage, makeItems(), []);
  await fallbackPage.goto(origin);
  const fallbackChat = fallbackPage.locator('.activity-panel').first();
  await expect(fallbackChat.locator('[data-item-id="a2"]')).toBeVisible();
  await expect(fallbackChat.locator('.review-draft')).toHaveCount(0);
  await selectSubstringInMessage(fallbackPage, 'a2', 'appendix notation now match Section 2');
  await fallbackChat.locator('.chat-annotate-pill').click();
  const fallbackArea = fallbackChat.locator('.review-draft-note textarea').first();
  await expect(fallbackArea).toBeVisible();
  await fallbackArea.fill('Please verify that every symbol and assumption constant in Section 2 matches the appendix table cleanly.');
  const initialHeight = await fallbackArea.evaluate(el => parseFloat(el.style.height));
  assert.ok(initialHeight > 30, `expected JS fallback inline height for wrapped note, got ${initialHeight}`);
  await fallbackPage.setViewportSize({ width: 760, height: 840 });
  await expect.poll(() => fallbackArea.evaluate(el => parseFloat(el.style.height))).toBeLessThan(initialHeight);
  const widenedHeight = await fallbackArea.evaluate(el => parseFloat(el.style.height));
  await fallbackPage.setViewportSize({ width: 1280, height: 840 });
  await expect.poll(() => fallbackArea.evaluate(el => parseFloat(el.style.height))).toBeGreaterThan(widenedHeight);
  await fallbackPage.close();

  // === 3. Mobile viewport (390x844) verification ===
  const mobile = await browser.newPage({ locale: 'en-US', viewport: { width: 390, height: 844 }, hasTouch: true });
  mobile.on('pageerror', error => errors.push(`mobile: ${error.message}`));
  await setupRoutes(mobile, makeItems(), []);
  await mobile.goto(origin);

  // Switch to Chat view on mobile (which opens on Review by default).
  const chatButton = mobile.getByRole('button', { name: 'Chat', exact: true });
  await expect(chatButton).toBeVisible();
  await chatButton.click();
  const mobileChat = mobile.locator('.activity-panel').first();
  await expect(mobileChat).toBeVisible();

  // Open search via discoverable search trigger button on mobile.
  const trigger = mobileChat.locator('.chat-find-trigger');
  await expect(trigger).toBeVisible();
  await trigger.click();
  const mobileFindInput = mobileChat.locator('.chat-find input');
  await expect(mobileFindInput).toBeVisible();
  await mobileFindInput.fill('Theorem 2');
  await expect(mobileChat.locator('.chat-find .pdf-find-count')).toHaveText('1 of 3');

  // Annotate a passage on mobile and verify zero horizontal overflow.
  await selectSubstringInMessage(mobile, 'a1', 'Assumption 1');
  await expect(mobileChat.locator('.chat-annotate-pill')).toBeVisible();
  if (screenshotDir) {
    await mobile.waitForTimeout(220);
    await snap(mobile, 'chat-mobile.png');
  }

  const overflow = await mobile.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  assert.equal(overflow, false, 'Mobile viewport should not overflow horizontally');
  await mobile.close();

  // === 4. Review iframe non-remount regression when revealing a chat annotation ===
  const reviewPage = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 900 } });
  reviewPage.on('pageerror', error => errors.push(`review-iframe: ${error.message}`));
  const reviewTask = {
    ...task,
    id: 'chat-review-iframe-task',
    name: 'p-chat-review-iframe',
    status: 'reviewing',
    review: { round: 1, state: 'reviewed', counts: { pending: 0, rejected: 1, accepted: 1 } },
  };
  const reviewSnapshot = { ...snapshot, tasks: [reviewTask] };
  const reviewItems = makeItems().map(item => ({ ...item, taskId: reviewTask.id }));
  let reviewFrameLoads = 0;
  await setupRoutes(reviewPage, reviewItems, [], reviewSnapshot);
  const reviewHtml = `<html><head><style>${fs.readFileSync('engine/src/web/style.css', 'utf8')}</style></head><body><header class="bar"><div class="identity"><span>Round 1</span></div><span class="meter">2 of 2 decided</span></header><main id="paper"><div class="document"><div class="sheet"><article class="change inline" data-stop="0" data-state="accepted" data-resolved="after"><header class="change-head"><span class="change-number">Change 1</span><span class="change-where">main.tex:1–5</span><span class="badge">accepted</span></header><div class="side after"><div class="pdf-strip" data-page="1" style="aspect-ratio:600/180"><img alt="" aria-hidden="true" width="600" height="180"><div class="pdf-text"><span class="pdf-text-line"><span class="pdf-glyph">Accepted text.</span></span></div></div></div></article></div></div></main></body></html>`;
  await reviewPage.route('**/review/**', route => {
    reviewFrameLoads++;
    return route.fulfill({ contentType: 'text/html', body: reviewHtml });
  });
  await reviewPage.goto(origin);
  await reviewPage.frameLocator('.review-frame').locator('.review-note-layer').first().waitFor({ state: 'attached' });
  assert.equal(reviewFrameLoads, 1, 'review iframe should load once initially');

  // Stamp sentinel on both the iframe DOM element and its contentWindow.
  await reviewPage.evaluate(() => {
    const iframe = document.querySelector('.review-frame');
    window.__origReviewIframe = iframe;
    iframe.contentWindow.__reviewSentinel = 'intact';
  });

  const reviewChat = reviewPage.locator('.activity-panel').first();
  await selectSubstringInMessage(reviewPage, 'a1', 'Theorem 2 using the Lyapunov bound');
  await expect(reviewChat.locator('.chat-annotate-pill')).toBeVisible();
  await reviewChat.locator('.chat-annotate-pill').click();
  const reviewDraftCards = reviewChat.locator('.review-draft-note');
  await expect(reviewDraftCards).toHaveCount(1);

  // Scroll chat to bottom, then click the chat annotation's reveal button.
  await reviewChat.locator('.messages').evaluate(el => { el.scrollTop = el.scrollHeight; });
  await reviewDraftCards.first().locator('.review-draft-location button').first().click();
  await expect(reviewChat.locator('.message[data-item-id="a1"]')).toHaveAttribute('data-chat-reveal', 'true');
  await reviewPage.waitForTimeout(150);

  const iframeState = await reviewPage.evaluate(() => {
    const iframe = document.querySelector('.review-frame');
    return {
      sameNode: iframe === window.__origReviewIframe,
      sentinel: iframe?.contentWindow?.__reviewSentinel ?? null,
    };
  });
  assert.equal(iframeState.sameNode, true, 'review iframe DOM node must NOT be remounted when revealing a chat annotation');
  assert.equal(iframeState.sentinel, 'intact', 'review iframe contentWindow must NOT reload when revealing a chat annotation');
  assert.equal(reviewFrameLoads, 1, 'review iframe route must NOT be re-requested');
  await reviewPage.close();

  assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join('; ')}`);
  console.log('Chat search and annotations UI check passed.');
} finally {
  await browser.close();
  await server.close();
}
