import { readyRequirements } from './required-tools-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';

// CLI-style Up/Down input history across the task chat composer and the new-task composer,
// including multiline prompts, soft-wrapped paragraphs, draft preservation, skill menu, IME, and reload persistence.
const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const origin = `http://127.0.0.1:${server.server.address().port}`;
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 900 } });
const errors = []; page.on('pageerror', error => errors.push(error.message));

const skills = [
  { id: 'polish', name: 'Polish', description: 'Improve clarity and flow, keeping the meaning', hint: 'Which part?', source: 'builtin' },
  { id: 'proofread', name: 'Proofread', description: 'Fix typos, grammar and punctuation without rewording', hint: '', source: 'builtin' },
];
const task = {
  id: 'history-task-0001', projectId: 'paper', name: 'p-history', title: 'Tighten abstract',
  instructions: 'Tighten abstract', worktree: '/tmp/paper-tasks/p-history', threadId: 't', turnId: null,
  model: null, status: 'idle', deferred: true, createdAt: 1, updatedAt: 1, feedbackCursor: 0, error: null, review: null,
};
const snapshot = {
  version: 'test', csrf: 'fixture',
  projects: [{ id: 'paper', name: 'Paper', path: '/tmp/paper', createdAt: 1 }],
  tasks: [task], requests: [],
  runtime: { connected: true, authenticated: true, account: null, error: null, models: [] },
  inputHistory: [],
};
const recordServerHistory = text => {
  const entry = (text || '').trim();
  if (!entry) return;
  snapshot.inputHistory = [...snapshot.inputHistory.filter(item => item !== entry), entry];
};
const git = { remote: true, branch: 'main', upstream: 'origin/main', ahead: 0, behind: 0, head: { hash: 'abc1234', subject: 'Draft', date: 1 }, files: [] };
const items = [
  { id: 'u1', taskId: task.id, type: 'user', text: 'Tighten the abstract', createdAt: 1 },
  { id: 'a1', taskId: task.id, type: 'assistant', text: 'Tightened the abstract.', createdAt: 2 },
  { id: 'u2', taskId: task.id, type: 'user', text: 'Coauthor note', meta: { author: { id: 'c1', name: 'Alex' } }, createdAt: 3 },
  { id: 'u3', taskId: task.id, type: 'user', text: 'Build error prompt', meta: { build: { error: 'LaTeX error', details: [] } }, createdAt: 4 },
  { id: 'u4', taskId: task.id, type: 'user', text: 'Check references in section 2', createdAt: 5 },
];
const creates = [], messages = [];
let failMessages = false;

await page.route('**/api/**', async route => {
  const url = new URL(route.request().url()), json = data => route.fulfill({ json: data });
  if (url.pathname === '/api/updates') return json({ currentVersion: snapshot.version, latestVersion: null, phase: 'idle', checkedAt: 1, error: null, canUpdate: true });
  if (url.pathname === '/api/runtime/requirements') return json(readyRequirements);
  if (url.pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
  if (url.pathname === '/api/state') return json(snapshot);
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
  if (url.pathname === '/api/tasks') {
    const body = route.request().postDataJSON(); creates.push(body);
    recordServerHistory(body.instructions);
    const created = { ...task, id: body.id, title: body.title, instructions: body.instructions, status: 'idle', archivedAt: null };
    snapshot.tasks.push(created);
    return json(created);
  }
  if (url.pathname.endsWith('/messages')) {
    if (failMessages) return route.fulfill({ status: 503, json: { error: 'Temporary failure' } });
    const body = route.request().postDataJSON(); messages.push(body);
    if (!body.feedback) recordServerHistory(body.text);
    items.push({ id: `u-sent-${messages.length}`, taskId: task.id, type: 'user', text: body.text, createdAt: Date.now() });
    return json({ ok: true });
  }
  throw new Error(`Unexpected app request ${url.pathname}`);
});

const caretOf = locator => locator.evaluate(el => ({ start: el.selectionStart, end: el.selectionEnd, length: el.value.length }));

try {
  await page.goto(origin);
  const input = page.getByRole('textbox', { name: 'Instructions for Codex' });
  await expect(input).toBeVisible();
  await input.click();

  // 1. Fresh browser recalls existing author prompts from the task thread, skipping coauthor/build prompts.
  await input.press('ArrowUp');
  await expect(input).toHaveValue('Check references in section 2');
  assert.deepEqual(await caretOf(input), { start: 29, end: 29, length: 29 });

  await input.press('ArrowUp');
  await expect(input).toHaveValue('Tighten the abstract');

  // At the oldest entry, pressing ArrowUp again stays on it.
  await input.press('ArrowUp');
  await expect(input).toHaveValue('Tighten the abstract');

  await input.press('ArrowDown');
  await expect(input).toHaveValue('Check references in section 2');

  await input.press('ArrowDown');
  await expect(input).toHaveValue('');

  // 2. Typing a draft, browsing history, and pressing ArrowDown restores the live draft.
  await input.fill('Work in progress');
  await input.press('ArrowUp');
  await expect(input).toHaveValue('Check references in section 2');
  await input.press('ArrowDown');
  await expect(input).toHaveValue('Work in progress');

  // 3. Editing a recalled entry exits history browsing so ArrowDown does not discard edits.
  await input.fill('');
  await input.press('ArrowUp');
  await expect(input).toHaveValue('Check references in section 2');
  await input.type(' and 3');
  await expect(input).toHaveValue('Check references in section 2 and 3');
  await input.press('ArrowDown');
  await expect(input).toHaveValue('Check references in section 2 and 3');

  // 4. Send a single-line prompt and a multiline prompt, then test multiline Up/Down navigation.
  await input.press('Enter');
  await expect.poll(() => messages.length).toBe(1);
  await expect(input).toHaveValue('');

  const multi = 'First line of prompt\nSecond line of prompt\nThird line of prompt';
  await input.fill(multi);
  await input.press('Enter');
  await expect.poll(() => messages.length).toBe(2);
  await expect(input).toHaveValue('');

  // ArrowUp recalls multiline prompt with caret at 0 so a second ArrowUp steps straight to the older entry.
  await input.press('ArrowUp');
  await expect(input).toHaveValue(multi);
  assert.deepEqual(await caretOf(input), { start: 0, end: 0, length: multi.length });

  await input.press('ArrowUp');
  await expect(input).toHaveValue('Check references in section 2 and 3');
  assert.equal((await caretOf(input)).start, 'Check references in section 2 and 3'.length);

  // ArrowDown steps forward to the multiline entry with caret at end so a second ArrowDown returns to empty draft.
  await input.press('ArrowDown');
  await expect(input).toHaveValue(multi);
  assert.deepEqual(await caretOf(input), { start: multi.length, end: multi.length, length: multi.length });

  await input.press('ArrowDown');
  await expect(input).toHaveValue('');

  // 5. Multiline editing: ArrowUp from line 2 moves to line 1 instead of triggering history.
  await input.fill('Draft line 1\nDraft line 2');
  await input.evaluate(el => el.setSelectionRange(el.value.length, el.value.length));
  await input.press('ArrowUp');
  await expect(input).toHaveValue('Draft line 1\nDraft line 2');
  assert.ok((await caretOf(input)).start <= 'Draft line 1'.length);
  // Now on line 1, ArrowUp recalls history (caret at start of line 1 of the 3-line prompt).
  await input.press('ArrowUp');
  await expect(input).toHaveValue(multi);
  assert.deepEqual(await caretOf(input), { start: 0, end: 0, length: multi.length });
  // ArrowDown walks down through the 3 lines of the recalled prompt, then restores the draft.
  await input.press('ArrowDown');
  await expect(input).toHaveValue(multi);
  await input.press('ArrowDown');
  await expect(input).toHaveValue(multi);
  await input.press('ArrowDown');
  await expect(input).toHaveValue('Draft line 1\nDraft line 2');

  // 6. Soft-wrapped single paragraph (no newlines): ArrowUp from bottom visual line moves up within text first.
  const wrapped = 'This is a deliberately long single-paragraph instruction without any newline characters so that it wraps across multiple visual lines inside the composer textarea and verifies visual line caret detection.';
  await input.fill(wrapped);
  await input.evaluate(el => el.setSelectionRange(el.value.length, el.value.length));
  await input.press('ArrowUp');
  await expect(input).toHaveValue(wrapped);
  assert.ok((await caretOf(input)).start < wrapped.length);
  // Once caret is at offset 0 (first visual line), ArrowUp recalls history; ArrowUp again reaches the single-line entry.
  await input.evaluate(el => el.setSelectionRange(0, 0));
  await input.press('ArrowUp');
  await expect(input).toHaveValue(multi);
  await input.press('ArrowUp');
  await expect(input).toHaveValue('Check references in section 2 and 3');
  await input.press('ArrowDown');
  await expect(input).toHaveValue(multi);
  await input.press('ArrowDown');
  await expect(input).toHaveValue(wrapped);

  // 7. Shift+ArrowUp selects text instead of triggering history.
  await input.fill('Keep selection');
  await input.evaluate(el => el.setSelectionRange(el.value.length, el.value.length));
  await input.press('Shift+ArrowUp');
  await expect(input).toHaveValue('Keep selection');

  // 8. IME composing keyCode 229 must not trigger history.
  await input.fill('');
  await input.evaluate(el => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', keyCode: 229, bubbles: true, cancelable: true }));
  });
  await expect(input).toHaveValue('');

  // 9. Skill slash menu keeps ArrowUp/ArrowDown priority when typing,
  //    but recalling a /polish history entry suppresses the menu so navigation is never trapped.
  await input.fill('/');
  await expect(page.getByRole('option')).toHaveCount(2);
  await input.press('ArrowUp');
  await expect(input).toHaveValue('/');
  await expect(page.getByRole('option', { name: /Proofread/ })).toHaveAttribute('aria-selected', 'true');
  await input.press('Escape');
  await input.fill('/polish');
  await expect(page.getByRole('option')).toHaveCount(1);
  await input.press('Escape');
  await expect(page.getByRole('listbox')).toHaveCount(0);
  await input.press('Enter');
  await expect.poll(() => messages.length).toBe(3);
  assert.equal(messages[2].text, '/polish');
  await expect(input).toHaveValue('');

  // Recalling /polish from history must not open SkillMenu or trap ArrowUp.
  await input.press('ArrowUp');
  await expect(input).toHaveValue('/polish');
  await expect(page.getByRole('listbox')).toHaveCount(0);
  await input.press('ArrowUp');
  await expect(input).toHaveValue(multi);
  await input.press('ArrowDown');
  await input.press('ArrowDown');
  await input.press('ArrowDown');
  await expect(input).toHaveValue('/polish');
  await expect(page.getByRole('listbox')).toHaveCount(0);
  await input.press('ArrowDown');
  await expect(input).toHaveValue('');

  // Failed submit while viewing history must preserve the saved draft for ArrowDown.
  await input.fill('Unsent draft to keep');
  await input.press('ArrowUp');
  await expect(input).toHaveValue('/polish');
  failMessages = true;
  await input.press('Enter');
  await expect(page.getByRole('alert')).toContainText('Temporary failure');
  failMessages = false;
  await input.press('ArrowDown');
  await expect(input).toHaveValue('Unsent draft to keep');
  await input.fill('');

  // 9b. Break-word and soft-wrap boundaries (visual line 2 col 0) preserve vertical caret navigation.
  const longRun = 'a'.repeat(220);
  await input.fill(longRun);
  await input.evaluate(el => el.setSelectionRange(el.value.length, el.value.length));
  await input.press('ArrowUp');
  await expect(input).toHaveValue(longRun);
  assert.ok((await caretOf(input)).start < longRun.length);
  await input.fill('');

  // Send a prompt sized to wrap across exactly 2 visual lines under the active OS font,
  // recall it, step down to visual line 2 col 0, verify ArrowUp returns to line 1 instead
  // of switching history, and verify ArrowDown from visual line 2 col 0 restores the draft.
  const twoLineWrapped = await input.evaluate(el => {
    const previous = el.value;
    el.value = 'word';
    el.style.height = 'auto';
    const oneLine = el.scrollHeight;
    let text = 'Soft wrapped prompt';
    while (text.length < 400) {
      text += ' word';
      el.value = text;
      el.style.height = 'auto';
      if (el.scrollHeight > oneLine + 4) break;
    }
    el.value = previous;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
    return text + ' end.';
  });
  await input.fill(twoLineWrapped);
  await input.press('Enter');
  await expect.poll(() => messages.length).toBe(4);
  await expect(input).toHaveValue('');

  await input.press('ArrowUp');
  await expect(input).toHaveValue(twoLineWrapped);
  assert.deepEqual(await caretOf(input), { start: 0, end: 0, length: twoLineWrapped.length });
  // Step down from visual line 1 col 0 -> lands at visual line 2 col 0 (the soft-wrap boundary).
  await input.press('ArrowDown');
  await expect(input).toHaveValue(twoLineWrapped);
  const wrapBoundaryPos = (await caretOf(input)).start;
  assert.ok(wrapBoundaryPos > 0 && wrapBoundaryPos < twoLineWrapped.length, `expected caret on visual line 2, got ${wrapBoundaryPos}`);
  // ArrowUp from visual line 2 col 0 must move back to visual line 1 (not switch to /polish).
  await input.press('ArrowUp');
  await expect(input).toHaveValue(twoLineWrapped);
  assert.equal((await caretOf(input)).start, 0);
  // Step back to visual line 2 col 0, then ArrowDown from the last visual line restores the empty draft.
  await input.press('ArrowDown');
  await expect(input).toHaveValue(twoLineWrapped);
  await input.press('ArrowDown');
  await expect(input).toHaveValue('');

  // 10. New task composer shares history with chat composer and persists across reload.
  await page.locator('.manuscript-link').click();
  await page.getByRole('tab', { name: 'New task', exact: true }).click();
  const newTask = page.getByRole('textbox', { name: 'Describe the revision', exact: true });
  await expect(newTask).toBeVisible();
  await newTask.click();
  await newTask.press('ArrowUp');
  await expect(newTask).toHaveValue(twoLineWrapped);
  await newTask.press('ArrowUp');
  await expect(newTask).toHaveValue('/polish');
  await expect(page.getByRole('listbox')).toHaveCount(0);
  await newTask.press('ArrowUp');
  await expect(newTask).toHaveValue(multi);
  await newTask.press('ArrowUp');
  await expect(newTask).toHaveValue('Check references in section 2 and 3');
  await newTask.press('ArrowDown');
  await newTask.press('ArrowDown');
  await newTask.press('ArrowDown');
  await newTask.press('ArrowDown');
  await expect(newTask).toHaveValue('');

  await newTask.fill('Create figure captions for section 4');
  await newTask.press('Enter');
  await expect.poll(() => creates.length).toBe(1);
  assert.equal(creates[0].instructions, 'Create figure captions for section 4');
  await expect(page.locator('.new-task-panel textarea')).toHaveValue('');
  const createdChat = page.locator(`[data-pane="chat:${creates[0].id}"] .composer textarea`);
  await expect(createdChat).toBeFocused();
  await createdChat.press('ArrowUp');
  await expect(createdChat).toHaveValue('Create figure captions for section 4');
  await createdChat.press('ArrowDown');
  await expect(createdChat).toHaveValue('');

  // Reload with cleared localStorage: history comes from server state (.papilot/input-history.jsonl), not browser storage.
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.locator('.manuscript-link').click();
  await page.getByRole('tab', { name: 'New task', exact: true }).click();
  const reloadedInput = page.getByRole('textbox', { name: 'Describe the revision', exact: true });
  await expect(reloadedInput).toBeVisible();
  await reloadedInput.click();
  await reloadedInput.press('ArrowUp');
  await expect(reloadedInput).toHaveValue('Create figure captions for section 4');
  await reloadedInput.press('ArrowUp');
  await expect(reloadedInput).toHaveValue(twoLineWrapped);

  assert.deepEqual(errors, []);
  console.log('PASS: CLI-style input history works across task chat and new-task composers');
} finally {
  await browser.close();
  await server.close();
}
