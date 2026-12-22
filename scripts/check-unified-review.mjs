import { checkReviewTools } from './review-tools-checks.mjs';
import { reviewStrip } from './review-strip-fixture.mjs';
import { readyRequirements } from './required-tools-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';
import { annotateReviewState, rewriteReviewHtml } from '../src/server/review.ts';
import { PdfDocument } from '../engine/src/render/pdf.ts';

fs.mkdirSync('test-results', { recursive: true });
const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const origin = `http://127.0.0.1:${server.server.address().port}`;
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const page = await browser.newPage({ locale: 'en-US', hasTouch: process.env.PAPILOT_REVIEW_TOOLS_TOUCH === '1', viewport: { width: 1440, height: 1000 } });
page.setDefaultTimeout(15000);
const errors = []; page.on('pageerror', error => { errors.push(error.message); console.error('PAGE ERROR', error.message); });
const prefix = '/review/paper';
const task = { id: 'review-flow-fixture', projectId: 'paper', name: 'flow', title: 'Review the new wording', status: 'reviewing', createdAt: 1, updatedAt: 1, review: { state: 'reviewing', round: 1, counts: {}, unsent: 0 } };
const snapshot = { version: 'test', csrf: 'fixture', projects: [{ id: 'paper', name: 'Paper', path: '/tmp/paper' }], tasks: [task], requests: [], runtime: { connected: true, authenticated: true, models: [] } };
let latest = 1, serial = 0, undo = null;
let failSend = false;
const sent = [];
let effectFixture = false, effectRequests = 0, compareFixture = false;
const rounds = { 1: { first: 'pending', second: 'pending', third: 'pending', fourth: 'pending' } };
const actions = [], writes = [], messageRequests = [], commitRequests = [], applyRequests = [], archiveRequests = [], deleteRequests = [];
let gitFiles = [];
let conflictOnApply = false, combinedOnCommit = false;
let timeline = [];
let noteResults = [];
const state = round => ({ task: 'flow', title: task.title, csrf: 'fixture', closed: false, state: task.review.state, latest, history: Object.keys(rounds).map(number => ({ number: Number(number), created: 1793322000 + Number(number) * 120 })), round, revision: `after-${round}`, decisions: rounds[round], comments: {}, undo, job: null });
function update() {
  const values = Object.values(rounds[latest]);
  task.review.counts = Object.fromEntries(['pending', 'accepted', 'rejected', 'commented'].map(value => [value, values.filter(v => v === value).length]));
  task.review.state = values.includes('pending') ? 'reviewing' : values.includes('commented') ? 'revise' : 'done';
}
update();
const image = (name, label, top = 80) => ({ src: `${name}.png`, clean: `${name}.png`, width: 600, height: 130, page: 0, label: '1', top, left: 6, text: [{ chars: [{ text: label, rect: [60, 40, 500, 62] }] }] });
const effectPlace = name => ({ page: '2', section: 'Contents', before: [image(`${name}-old`, 'Section 2')], after: [image(`${name}-new`, 'Section 3')] });
function detail(round) {
  const ids = Object.keys(rounds[round]);
  const groups = round === 1 ? [['first'], ['second'], ['third', 'fourth']] : [['new']];
  const result = { task: 'flow', round, before: `before-${round}`, after: `after-${round}`, warnings: [], files: `${prefix}/files/flow/${round}/`,
    ...(compareFixture && round === 1 ? {
      pdf: `${prefix}/files/flow/${round}/after.pdf`,
      pdfBefore: `${prefix}/files/flow/${round}/before.pdf`,
      pdfSvg: `${prefix}/files/flow/${round}/after-page-{page}.svg`,
      pdfBeforeSvg: `${prefix}/files/flow/${round}/before-page-{page}.svg`,
    } : {}),
    sections: [{ node: 'intro', title: 'Introduction', number: '1', blocks: groups.map((units, i) => ({ kind: 'change', units, identical: false, before: [image(`before-${i}`, `Original paragraph ${i + 1}.`, 80 + i * 160)], after: [image(`after-${i}`, `Revised paragraph ${i + 1}.`, 80 + i * 160)] })) }], loose: [],
    units: ids.map((id, i) => ({ id, file: 'main.tex', status: 'modified', kind: 'text', whole_file: false, ops: [], old_start: i + 1, old_end: i + 1, new_start: i + 1, new_end: i + 1, old_text: `Original paragraph ${i + 1}`, new_text: `Revised paragraph ${i + 1}`, truncated: false })) };
  if (effectFixture && round === 1) {
    for (const [i, visual] of ['text', 'unmapped', 'identical'].entries()) Object.assign(result.units[i], {
      visual, effects: { total: i === 0 ? 2 : 1, shown: [effectPlace(`effect-${i}`)] },
    });
    // A macro definition has no crop of its own; its uses are its preview.
    Object.assign(result.units[1], { file: 'macros.tex', old_text: '\\newcommand{\\term}{Old}', new_text: '\\newcommand{\\term}{New}' });
    Object.assign(result.sections[0].blocks[1], { before: [], after: [] });
  }
  if (compareFixture && round === 1) {
    for (const block of result.sections[0].blocks) {
      for (const s of [...block.before, ...block.after]) s.page = 1;
    }
    const multiBlock = result.sections[0].blocks[2];
    const marks = [
      { kind: 'change', rect: [60, 40, 260, 62], unit: 'third' },
      { kind: 'change', rect: [280, 40, 500, 62], unit: 'fourth' },
    ];
    multiBlock.before[0].marks = marks;
    multiBlock.after[0].marks = marks;
  }
  return result;
}
await page.route('**/api/**', async route => {
  const url = new URL(route.request().url());
  if (url.pathname === '/api/note-alternatives') return route.fulfill({ json: { noteAlternatives: true, noteAlternativeRange: 'few' } });
  if (url.pathname === '/api/indirect-changes') return route.fulfill({ json: { indirectChanges: false } });
  if (url.pathname === '/api/updates') return route.fulfill({ json: { currentVersion: snapshot.version, latestVersion: null, phase: 'idle', checkedAt: 1, error: null, canUpdate: true } });
  if (url.pathname === '/api/quick-notes') return route.fulfill({ json: { quickNotes: null } });
  if (url.pathname === '/api/runtime/requirements') return route.fulfill({ json: readyRequirements });
  if (/\/api\/tasks\/[^/]+\/pdf$/.test(url.pathname)) {
    if (url.searchParams.get('metadata') === '1') return route.fulfill({ json: { url: `${url.pathname}?round=${url.searchParams.get('round')}&build=fixture` } });
    return route.fulfill({ contentType: 'application/pdf', body: fs.readFileSync('tests/fixtures/outline.pdf') });
  }
  if (url.pathname === '/api/state') return route.fulfill({ json: snapshot });
  if (url.pathname.endsWith('/predict')) return route.fulfill({ json: { ok: true } });
  if (url.pathname.endsWith('/files')) return route.fulfill({ json: { document: null, files: [] } });
  if (url.pathname.endsWith('/skills')) return route.fulfill({ json: { skills: [] } });
  if (url.pathname === '/api/tasks/question-fixture/items') return route.fulfill({ json: { items: [{ id: 'answer', taskId: 'question-fixture', type: 'assistant', text: 'This equation expresses conservation of mass.', createdAt: 1 }] } });
  if (url.pathname.endsWith('/items')) return route.fulfill({ json: { items: timeline } });
  if (url.pathname.endsWith('/predict')) return route.fulfill({ json: { ok: true } });
  if (url.pathname.endsWith('/note-results')) return route.fulfill({ json: { notes: noteResults } });
  if (url.pathname.endsWith('/note-options/preview')) return route.fulfill({ json: detail(Number(url.searchParams.get('round')) || latest) });
  if (url.pathname.endsWith('/note-options')) {
    const key = url.searchParams.get('key');
    if (compareFixture && key === 'compare-note:0') {
      return route.fulfill({ json: { key, round: 1, comparisonKey: 'compare-v1', options: [
        { id: 'current', label: 'Initial proposal', edits: [{ unit: 'third', text: 'Revised paragraph 3' }] },
        { id: 'brief', label: 'Concise', reason: 'Shorter phrasing for note 1.', edits: [{ unit: 'third', text: 'Brief 3' }] },
      ] } });
    }
    if (compareFixture && key === 'compare-note:1') {
      return route.fulfill({ json: { key, round: 1, comparisonKey: 'compare-v1', options: [
        { id: 'current', label: 'Initial proposal', edits: [{ unit: 'first', text: 'Revised paragraph 1' }, { unit: 'fourth', text: 'Revised paragraph 4' }] },
        { id: 'cross', label: 'Cross-card', reason: 'Update both paragraph 1 and paragraph 4.', edits: [{ unit: 'first', text: 'Aligned 1' }, { unit: 'fourth', text: 'Aligned 4' }] },
      ] } });
    }
    return route.fulfill({ json: { key, round: latest, options: [], locked: 'Options are not available for this source range yet.' } });
  }
  if (url.pathname.endsWith('/delete')) {
    deleteRequests.push(route.request().postDataJSON());
    snapshot.tasks = snapshot.tasks.filter(item => item.id !== task.id);
    return route.fulfill({ json: { ok: true } });
  }
  if (url.pathname.endsWith('/archive')) {
    const body = route.request().postDataJSON(); archiveRequests.push(body);
    task.archivedAt = body.archived ? Date.now() : null;
    return route.fulfill({ json: task });
  }
  if (url.pathname.endsWith('/git')) return route.fulfill({ json: { branch: 'main', upstream: 'origin/main', remote: true, ahead: 0, behind: 0, head: null, files: gitFiles } });
  if (url.pathname.endsWith('/manuscript')) return route.fulfill({ json: { git: { branch: 'main', remote: true, ahead: 0, behind: 0, head: null, files: gitFiles }, build: { status: 'building', current: false }, annotations: [] } });
  if (url.pathname.endsWith('/git/message') || url.pathname.endsWith('/commit-message')) { messageRequests.push(route.request().postDataJSON()); return route.fulfill({ json: { message: 'Explain the method', agent: 'codex' } }); }
  if (url.pathname.endsWith('/apply')) {
    const body = route.request().postDataJSON();
    applyRequests.push(body);
    if (conflictOnApply) {
      conflictOnApply = false; task.status = 'queued';
      task.reconciliation = { id: 'merge-fixture', round: latest, files: ['main.tex'], ready: true, intent: { mode: body.mode, message: body.message || '' } };
      return route.fulfill({ json: { reconciliation: task.reconciliation } });
    }
    if (combinedOnCommit && body.mode === 'commit' && body.confirmation !== 'combined-version') return route.fulfill({ json: { commitReview: { token: 'combined-version', files: ['main.tex'], diff: '-Original title\n+Final reviewed title' } } });
    combinedOnCommit = false;
    task.review.files = []; task.reconciliation = null;
    task.delivery = { mode: body.mode || 'workspace', accepted: 'accepted', ...(body.mode === 'commit' ? { branch: 'main', commit: 'abc1234' } : {}) };
    if (body.mode === 'commit') commitRequests.push(body);
    return route.fulfill({ json: { delivery: task.delivery } });
  }
  if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
  if (url.pathname.endsWith('/messages')) { const message = route.request().postDataJSON(); sent.push(message); if (failSend) return route.fulfill({ status: 503, json: { error: 'Try again.' } }); task.review.unsent = 0; task.review.comments = 0; return route.fulfill({ json: { ok: true } }); }
  throw Error(`Unexpected app request ${url.pathname}`);
});
await page.route('**/review/**', async route => {
  const url = new URL(route.request().url()), relative = url.pathname.slice(prefix.length);
  if (relative === '/') return route.fulfill({ contentType: 'text/html', body: rewriteReviewHtml(fs.readFileSync('engine/dist/web/index.html', 'utf8'), prefix) });
  if (relative.startsWith('/assets/')) return route.fulfill({ path: path.resolve('engine/dist/web' + relative), contentType: /\.(?:js|mjs)$/.test(relative) ? 'text/javascript' : relative.endsWith('.css') ? 'text/css' : 'font/otf' });
  if (relative.startsWith('/files/')) {
    if (relative.endsWith('.pdf')) return route.fulfill({ contentType: 'application/pdf', body: fs.readFileSync('tests/fixtures/outline.pdf') });
    const svgPageMatch = /(?:before|after)-page-(\d+)\.svg$/.exec(relative);
    if (svgPageMatch) {
      const pdfDoc = new PdfDocument('tests/fixtures/outline.pdf');
      try {
        const svg = pdfDoc.page(Number(svgPageMatch[1])).svg();
        return route.fulfill({ contentType: 'image/svg+xml; charset=utf-8', body: svg });
      } finally { pdfDoc.close(); }
    }
    return route.fulfill(reviewStrip());
  }
  const round = Number(url.searchParams.get('round') || latest);
  if (/\/rounds\/\d+$/.test(relative)) return route.fulfill({ json: detail(Number(relative.split('/').at(-1))) });
  if (relative.endsWith('/effects/first')) { effectRequests++; return route.fulfill({ json: { places: [effectPlace('extra')] } }); }
  if (relative.endsWith('/look')) return route.fulfill({ json: { ok: true } });
  let restored;
  if (route.request().method() === 'POST') {
    const body = route.request().postDataJSON(); writes.push(body);
    if (relative.endsWith('/decide')) {
      actions.push({ decisions: structuredClone(rounds[latest]), undo });
      for (const id of body.changes) rounds[latest][id] = { accept: 'accepted', reject: 'rejected', comment: 'commented' }[body.action];
      undo = { id: `action-${++serial}`, kind: body.action, changes: body.changes };
      task.review.unsent++;
    } else if (relative.endsWith('/undo')) {
      restored = undo.changes;
      const previous = actions.pop(); rounds[latest] = previous.decisions; undo = previous.undo;
    }
    update();
  }
  return route.fulfill({ json: { ...annotateReviewState(state(round), [task]), ...(restored ? { restored } : {}) } });
});
const viewer = () => page.frameLocator('.review-frame');
const sync = async () => page.evaluate(() => window.dispatchEvent(new Event('online')));

const send = () => page.getByRole('button', { name: 'Send instructions', exact: true });
const input = () => page.getByRole('textbox', { name: 'Instructions for Codex', exact: true });
async function quote(side, offset = 8, comment) {
  await viewer().locator(`.change[data-stop="0"] .${side} .pdf-glyph`).first().evaluate((el, offset) => {
    const range = document.createRange(); range.setStart(el.firstChild, 0); range.setEnd(el.firstChild, offset);
    const selection = document.getSelection(); selection.removeAllRanges(); selection.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  }, offset);
  await viewer().locator('.review-select-menu button').click();
  const input = viewer().getByRole('textbox', { name: 'Comment', exact: true });
  await expect(input).toBeFocused();
  if (comment !== undefined) { await input.fill(comment); await input.press('Enter'); }
}
try {
  console.log('Opening fixture'); await page.goto(origin);
  await viewer().locator('.change.current').waitFor();
  await checkReviewTools(page, writes, sent);
  if (!process.env.PAPILOT_REVIEW_TOOLS_ONLY) {
  await input().fill('Keep the examples.');
  console.log('Selecting before'); await quote('before');
  await expect(page.locator('.review-draft-note')).toHaveCount(0);
  await viewer().getByRole('textbox', { name: 'Comment', exact: true }).press('Escape');
  await expect(viewer().locator('.review-comment')).toHaveCount(0);
  await expect(page.locator('.review-draft-note')).toHaveCount(0);
  await quote('before', 8, 'Keep this original term.');
  await expect(page.getByRole('textbox', { name: 'Comment 1', exact: true })).toHaveValue('Keep this original term.');
  // Clearing a saved draft still keeps its quotation without sending it.
  await page.getByRole('textbox', { name: 'Comment 1', exact: true }).fill('');
  await expect(page.locator('.review-draft-note')).toContainText('Before revision');
  await expect(page.locator('.review-draft-note blockquote')).toHaveText('Original');
  await expect(send()).toBeEnabled();
  await expect(page.locator('.composer-hint')).toHaveText('1 empty comment will stay in drafts');
  await input().fill('');
  await expect(send()).toBeDisabled();
  await input().fill('Keep the examples.');
  await page.getByRole('textbox', { name: 'Comment 1', exact: true }).fill('Keep this original term.');
  await quote('after', 7, 'Make this more precise.');
  await expect(page.getByRole('textbox', { name: 'Comment 2', exact: true })).toHaveValue('Make this more precise.');
  await expect(page.locator('.review-draft-note').nth(1)).toContainText('After revision');
  await expect(input()).toHaveValue('Keep the examples.');
  await expect(viewer().locator('.composer')).toHaveCount(0);
  assert.equal(writes.length, 0, 'Comments do not accept or reject changes');
  await viewer().locator('.change[data-stop="0"] .comment').first().click();
  await page.getByRole('textbox', { name: 'Comment 3', exact: true }).fill('Keep the argument clear.');
  await expect(page.locator('.review-draft-note').nth(2)).toContainText('Whole change');
  assert.equal(writes.length, 0);
  await viewer().locator('.change[data-stop="0"] .comment').first().click();
  await viewer().locator('.change[data-stop="0"] .comment').first().click();
  await expect(page.locator('.review-draft-note')).toHaveCount(3);
  await expect(page.getByRole('textbox', { name: 'Comment 3', exact: true })).toHaveValue('Keep the argument clear.');
  await expect(page.getByRole('textbox', { name: 'Comment 3', exact: true })).toBeFocused();
  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Comment 1', exact: true })).toHaveValue('Keep this original term.');
  await expect(input()).toHaveValue('Keep the examples.');
  await page.getByRole('textbox', { name: 'Comment 3', exact: true }).fill('');
  await expect(page.locator('.review-draft-note')).toHaveCount(3);
  await input().fill('');
  await expect(send()).toBeEnabled();
  fs.mkdirSync('test-results', { recursive: true });
  await page.screenshot({ path: 'test-results/unified-review-desktop.png' });
  failSend = true;
  await send().click(); await expect.poll(() => sent.length).toBe(1);
  await expect(send()).toBeEnabled();
  await page.reload();
  await expect(page.locator('.review-draft-note')).toHaveCount(3);
  failSend = false;
  await send().click(); await expect.poll(() => sent.length).toBe(2);
  assert.deepEqual(sent[0], sent[1], 'Failed combined submissions reuse their identity after reload');
  assert.equal(sent[1].text, ''); assert.equal(sent[1].notes[0].quote, 'Original');
  assert.match(sent[1].notes[0].where, /Before/); assert.match(sent[1].notes[1].where, /After/);
  assert.equal(sent[1].notes[0].anchor.round, 1);
  assert.equal(sent[1].notes.length, 2, 'Only written comments are included');
  await expect(page.locator('.review-draft-note')).toHaveCount(1);
  await expect(page.getByRole('textbox', { name: 'Comment 1', exact: true })).toHaveValue('');
  await expect(send()).toBeDisabled();
  // A message can also be sent while keeping the empty quote in drafts.
  await input().fill('A follow-up without a comment on that quotation.');
  await expect(send()).toBeEnabled();
  await send().click(); await expect.poll(() => sent.length).toBe(3);
  // Receiving the POST is earlier than the client applying its success.
  // Reload only after the submitted text has been removed from the draft.
  await expect(input()).toHaveValue('');
  assert.equal(sent[2].notes, undefined);
  await expect(page.locator('.review-draft-note')).toHaveCount(1);
  // An unwritten comment must not hide the save action after accepting everything.
  rounds[1] = { first: 'accepted', second: 'accepted', third: 'accepted', fourth: 'accepted' };
  task.review.unsent = 4; task.review.comments = 0; task.review.files = ['main.tex']; task.deferred = true; update();
  await page.reload();
  await expect(page.locator('.review-draft-note')).toHaveCount(1);
  await expect(send()).toBeDisabled();
  await expect(viewer().getByRole('button', { name: 'Apply to workspace', exact: true })).toBeVisible();
  await page.getByRole('textbox', { name: 'Comment 1', exact: true }).fill('Revise this before saving.');
  await expect(viewer().getByRole('button', { name: 'Apply to workspace', exact: true })).toHaveCount(0);
  await page.getByRole('textbox', { name: 'Comment 1', exact: true }).fill('');
  await expect(viewer().getByRole('button', { name: 'Apply to workspace', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Delete review note 1' }).click();
  await expect(page.locator('.review-draft')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Send feedback', exact: true })).toHaveCount(0);
  // Pure acceptance has no pending-feedback nag and no spurious agent run.
  rounds[1] = { first: 'accepted', second: 'accepted', third: 'accepted', fourth: 'accepted' };
  task.review.unsent = 4; task.review.comments = 0; task.review.files = ['main.tex']; task.deferred = true; update();
  await page.reload();
  await expect(viewer().getByRole('button', { name: 'Apply to workspace', exact: true })).toBeVisible();
  await expect(page.locator('.review-draft')).toHaveCount(0); await expect(send()).toBeDisabled();
  // Rejection-only feedback can be sent without typing.
  rounds[1] = { first: 'rejected', second: 'rejected', third: 'rejected', fourth: 'rejected' }; update();
  task.review.unsent = 4; task.review.files = []; await sync();
  await expect(send()).toBeEnabled(); await send().click();
  await expect.poll(() => sent.length).toBe(4); assert.equal(sent[3].feedback, true);
  await expect(page.locator('.review-draft')).toHaveCount(0);
  // A comment can outlive a review round and navigate back to its exact source.
  rounds[1] = { first: 'pending', second: 'pending', third: 'pending', fourth: 'pending' }; update();
  await page.reload(); await quote('before', 8, 'Compare this with the next round.');
  await expect(page.getByRole('textbox', { name: 'Comment 1', exact: true })).toHaveValue('Compare this with the next round.');
  latest = 2; rounds[2] = { new: 'pending' }; task.review.round = 2; update(); await sync();
  await expect(page.locator('.review-draft-note small')).toContainText('round 1');
  await page.getByRole('button', { name: /Before revision.*Page 1/ }).click();
  await expect(page.locator('.review-frame')).toHaveAttribute('src', /round=1/);
  await expect(viewer().locator('.review-note-tag').first()).toBeVisible();
  // Draft quotations and sent-note results must take turns owning navigation.
  const linkedNote = sent[1].notes[0];
  timeline = [{ id: 'sent-note', taskId: task.id, type: 'user', text: '', createdAt: 2, meta: { notes: [linkedNote] } }];
  noteResults = [{ key: 'sent-note:0', itemId: 'sent-note', index: 0, note: linkedNote, round: 2, state: 'matched', changes: [{ round: 2, stop: 0, units: ['new'], match: 'source', state: 'pending' }] }];
  task.updatedAt = 2; await sync();
  const resultLink = page.locator('[data-note-result="sent-note:0"]');
  for (let attempt = 0; attempt < 2; attempt++) {
    await resultLink.click();
    await expect(page.locator('.review-frame')).not.toHaveAttribute('src', /[?&](round|history)=/);
    await expect(viewer().locator('html')).toHaveAttribute('data-papilot-round', '2');
    await expect(viewer().locator('.change[data-units="new"]')).toBeVisible();
    await expect(viewer().locator('.change[data-stop="0"].current .papilot-inline-note[data-note-key="sent-note:0"]')).toBeVisible();
    await page.getByRole('button', { name: /Before revision.*Page 1/ }).click();
    await expect(page.locator('.review-frame')).toHaveAttribute('src', /round=1/);
    await expect(viewer().locator('html')).toHaveAttribute('data-papilot-round', '1');
    await expect(viewer().locator('.review-note-tag').first()).toBeVisible();
    await expect(viewer().locator('.papilot-inline-note[data-note-key="sent-note:0"]')).toHaveCount(0);
  }
  // Real production ComparePages + ReviewApp Side-by-Side multi-unit verification (Finding 12):
  // verifies production `data-units`, `.compare-spot` note dot + popover, Escape keeping compare-panel open
  // when inline option comment is active, and `a` shortcut deciding the full multi-unit block after layout toggle.
  compareFixture = true;
  latest = 1; delete rounds[2];
  rounds[1] = { first: 'pending', second: 'pending', third: 'pending', fourth: 'pending' };
  task.review.round = 1; task.updatedAt++; update();
  const multiNote = { id: 'cmp-n1', where: 'Page 1 · main.tex line 3', quote: 'Original paragraph 3.', comment: 'Tighten paragraph 3.', anchor: { sources: [{ file: 'main.tex', lines: [3, 3] }] } };
  const multiNote2 = { id: 'cmp-n2', where: 'Page 1 · main.tex line 4', quote: 'Original paragraph 4.', comment: 'Keep paragraph 4 consistent.', anchor: { sources: [{ file: 'main.tex', lines: [4, 4] }] } };
  timeline = [{ id: 'compare-note', taskId: task.id, type: 'user', text: '', createdAt: 3, meta: { notes: [multiNote, multiNote2] } }];
  noteResults = [
    { key: 'compare-note:0', itemId: 'compare-note', index: 0, note: multiNote, round: 1, state: 'matched', changes: [{ round: 1, stop: 2, units: ['third'], match: 'source', state: 'pending' }] },
    { key: 'compare-note:1', itemId: 'compare-note', index: 1, note: multiNote2, round: 1, state: 'matched', changes: [
      { round: 1, stop: 0, units: ['first'], match: 'source', state: 'pending' },
      { round: 1, stop: 2, units: ['fourth'], match: 'source', state: 'pending' },
    ] },
  ];
  await page.reload();
  // Select a single sub-unit chip in stacked mode first so selectedUnit is actively set to 'fourth',
  // then switch to Side-by-Side and verify keyboard Accept decides the full multi-unit block.
  const fourthChip = viewer().locator('.change[data-stop="2"] .unit-chip[data-unit="fourth"]');
  await expect(fourthChip).toBeVisible();
  await fourthChip.click();
  await expect(fourthChip).toHaveAttribute('aria-pressed', 'true');
  const zoomChip = page.getByRole('combobox', { name: 'Zoom', exact: true });
  await expect(zoomChip).toHaveAttribute('data-value', 'page-width');
  await viewer().locator('button.layout-toggle').click();
  const multiSpot = viewer().locator('.compare-spot[data-stop="2"][data-units="third fourth"]');
  await expect(multiSpot).toBeVisible();
  await expect(zoomChip).toHaveAttribute('data-value', 'page-fit');
  await expect.poll(() => viewer().locator('#paper').evaluate(root => {
    const pages = [...(root.querySelector('.compare-row')?.querySelectorAll('.compare-page:not(.compare-blank)') ?? [])];
    const viewport = root.getBoundingClientRect();
    return pages.length === 2 && pages.every(el => {
      const box = el.getBoundingClientRect();
      return box.height <= root.clientHeight + 1 && box.width <= root.clientWidth + 1
        && box.top >= viewport.top - 1 && box.bottom <= viewport.bottom + 1
        && box.left >= viewport.left - 1 && box.right <= viewport.right + 1;
    });
  })).toBe(true);
  await expect(multiSpot).toHaveAttribute('data-papilot-has-notes', 'true');
  await expect(multiSpot.locator('.papilot-compare-note-badge')).toHaveCount(0);
  await multiSpot.locator('.compare-bar').click();
  await expect(multiSpot.locator('.compare-panel .papilot-compare-notes .papilot-inline-note[data-note-key="compare-note:0"]')).toBeVisible();
  await multiSpot.locator('.compare-panel .papilot-compare-notes').getByRole('tab', { name: 'Concise', exact: true }).click();
  await expect(multiSpot.locator('.compare-panel .compare-actions button.accept')).toHaveText('Accept');
  await expect(multiSpot.locator('.compare-panel .compare-actions button.reject')).toHaveText('Reject');
  await multiSpot.locator('.compare-panel .compare-actions button.comment').click();
  await expect(multiSpot.locator('.compare-panel .papilot-inline-comment textarea')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(multiSpot.locator('.compare-panel .papilot-inline-comment')).toHaveCount(0);
  await expect(multiSpot.locator('.compare-panel')).toBeVisible();
  await multiSpot.locator('.compare-panel .papilot-compare-notes').getByRole('tab', { name: 'Initial proposal', exact: true }).first().click();
  await expect(multiSpot.locator('.compare-panel .papilot-compare-notes .papilot-inline-note[data-note-key="compare-note:0"]').getByRole('tab', { name: 'Initial proposal', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(multiSpot.locator('.compare-panel .compare-actions button.accept')).toHaveText('Accept (2)');
  // Cross-card alternative covering units ['first', 'fourth'] (only 'fourth' is on this card) must report Accept (2) / Reject (2).
  await multiSpot.locator('.compare-panel .papilot-compare-note-tabs button').nth(1).click();
  const crossNote = multiSpot.locator('.compare-panel .papilot-compare-notes .papilot-inline-note[data-note-key="compare-note:1"]');
  await crossNote.getByRole('tab', { name: 'Cross-card', exact: true }).click();
  await expect(multiSpot.locator('.compare-panel .compare-actions button.accept')).toHaveText('Accept (2)');
  await expect(multiSpot.locator('.compare-panel .compare-actions button.reject')).toHaveText('Reject (2)');
  await expect(multiSpot.locator('.compare-panel .compare-actions button.accept')).toHaveAttribute('title', /^Accept \(2\)/);
  await expect(multiSpot.locator('.compare-panel .compare-actions button.reject')).toHaveAttribute('title', /^Reject \(2\)/);
  await crossNote.getByRole('tab', { name: 'Initial proposal', exact: true }).click();
  await expect(crossNote.getByRole('tab', { name: 'Initial proposal', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(multiSpot.locator('.compare-panel .compare-actions button.accept')).toHaveText('Accept (2)');
  // Wait for the cross-frame papilot:option-preview(null) event to flush before pressing keyboard Accept.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await multiSpot.locator('.compare-bar').focus();
  const writesBeforeCompareKey = writes.length;
  await page.keyboard.press('a');
  await expect.poll(() => writes.length).toBe(writesBeforeCompareKey + 1);
  assert.deepEqual(writes.at(-1).changes, ['third', 'fourth'], 'Side-by-Side keyboard accept decides the full multi-unit block, not a single stale sub-unit');
  // Side-by-Side left rail parity & full-page annotations (before & after pages):
  const rail = page.getByRole('toolbar', { name: 'Marking tools' });
  const railTool = name => rail.getByRole('button', { name, exact: true });
  for (const name of ['Find in PDF', 'Magic pen', 'Note', 'Region', 'Sticky note', 'Delete', 'Select', 'Hand', 'Crop margins', 'Undo', 'Redo', 'Anchors', 'Add anchor']) {
    await expect(railTool(name)).toBeVisible();
  }
  await expect.poll(() => viewer().locator('.compare-page[data-side="before"] img.compare-page-svg').count()).toBeGreaterThan(0);
  await expect.poll(() => viewer().locator('.compare-page[data-side="after"] img.compare-page-svg').count()).toBeGreaterThan(0);
  await expect.poll(() => viewer().locator('.compare-page img.compare-page-svg').evaluateAll(imgs => imgs.length > 0 && imgs.every(img => img.complete && img.naturalWidth > 0))).toBe(true);
  await expect(viewer().locator('.compare-page canvas')).toHaveCount(0);
  await expect.poll(() => viewer().locator('.compare-page[data-side="before"] .textLayer span').count()).toBeGreaterThan(0);
  await expect.poll(() => viewer().locator('.compare-page[data-side="after"] .textLayer span').count()).toBeGreaterThan(0);
  // Find from left rail works on side-by-side pages.
  await railTool('Find in PDF').click();
  const findInput = page.getByRole('textbox', { name: 'Search the PDF', exact: true });
  await findInput.fill('Method');
  await expect(page.locator('.pdf-find-count')).toHaveText(/\d+ of [1-9]\d*/);
  await page.getByRole('button', { name: 'Close search', exact: true }).click();
  // Anchors in left rail capture and persist current page/section position.
  await railTool('Add anchor').click();
  await railTool('Anchors').click();
  await expect(page.getByRole('dialog', { name: 'Anchors' }).getByRole('listitem').first()).toBeVisible();
  await page.keyboard.press('Escape');
  // Crop margins dialog opens from left rail, previews and applies crop cleanly.
  await railTool('Crop margins').click();
  const cropDialog = page.getByRole('dialog', { name: 'Crop margins' });
  await expect(cropDialog).toBeVisible();
  await expect(cropDialog.getByRole('button', { name: 'Apply', exact: true })).toBeEnabled();
  await cropDialog.getByRole('button', { name: 'Left margin' }).focus();
  await page.keyboard.press('ArrowRight');
  await cropDialog.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(cropDialog).toHaveCount(0);
  await expect(viewer().locator('.compare-page[data-cropped="true"]').first()).toBeVisible();
  await railTool('Crop margins').click();
  await page.getByRole('dialog', { name: 'Crop margins' }).getByRole('button', { name: 'Reset', exact: true }).click();
  await expect(viewer().locator('.compare-page[data-cropped="true"]')).toHaveCount(0);
  // Clear prior draft notes (saved and restored afterwards) before exercising all marking tools on side-by-side pages.
  const priorDraft = await page.evaluate(() => {
    const saved = localStorage.getItem('papilot:review-notes:review-flow-fixture');
    localStorage.removeItem('papilot:review-notes:review-flow-fixture');
    return saved;
  });
  await page.reload();
  await expect.poll(() => viewer().locator('.compare-page[data-side="before"] img.compare-page-svg').count()).toBeGreaterThan(0);
  await expect.poll(() => viewer().locator('.compare-page[data-side="after"] img.compare-page-svg').count()).toBeGreaterThan(0);
  await expect.poll(() => viewer().locator('.compare-page img.compare-page-svg').evaluateAll(imgs => imgs.length > 0 && imgs.every(img => img.complete && img.naturalWidth > 0))).toBe(true);
  await expect(viewer().locator('.compare-page canvas')).toHaveCount(0);
  await expect.poll(() => viewer().locator('.compare-page[data-side="before"] .textLayer span').count()).toBeGreaterThan(0);
  await expect.poll(() => viewer().locator('.compare-page[data-side="after"] .textLayer span').count()).toBeGreaterThan(0);
  const selectCompareSpan = async (side, index = 0, firePointerUp = false) => {
    await viewer().locator(`.compare-page[data-side="${side}"] .textLayer span`).filter({ hasText: /\S/ }).nth(index).evaluate((el, up) => {
      const range = document.createRange(); range.selectNodeContents(el);
      const selection = document.getSelection(); selection.removeAllRanges(); selection.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
      if (up) el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse' }));
    }, firePointerUp);
  };
  // 1) Select + Comment on the Before page.
  await railTool('Select').click();
  await selectCompareSpan('before', 0);
  await viewer().locator('.review-select-menu button').click();
  const inlineBox = viewer().getByRole('textbox', { name: 'Comment', exact: true });
  await expect(inlineBox).toBeFocused();
  await inlineBox.fill('Keep this before-side phrasing.');
  await inlineBox.press('Enter');
  await expect(page.locator('.review-draft-note')).toHaveCount(1);
  await expect(page.locator('.review-draft-note').first()).toContainText('Before revision');
  await expect(viewer().locator('.compare-page[data-side="before"] .review-note-mark')).toHaveCount(1);
  // 2) Delete tool on the After page.
  await railTool('Delete').click();
  await selectCompareSpan('after', 0, true);
  await expect(page.locator('.review-draft-note')).toHaveCount(2);
  await expect(viewer().locator('.compare-page[data-side="after"] .review-note-mark[data-kind="delete"]')).toHaveCount(1);
  // 3) Sticky note (point) tool on the After page.
  await railTool('Sticky note').click();
  await viewer().locator('.compare-page[data-side="after"] .review-point-capture').first().click({ position: { x: 80, y: 120 } });
  await expect(page.locator('.review-draft-note')).toHaveCount(3);
  await expect(viewer().locator('.compare-page[data-side="after"] .review-note-point')).toHaveCount(1);
  await page.getByRole('textbox', { name: 'Comment 3', exact: true }).fill('Clarify this point.');
  // 4) Region tool drag on the After page.
  await railTool('Region').click();
  const afterRegion = await viewer().locator('.compare-page[data-side="after"] .review-region-capture').first().boundingBox();
  await page.mouse.move(afterRegion.x + 40, afterRegion.y + 40); await page.mouse.down();
  await page.mouse.move(afterRegion.x + 180, afterRegion.y + 110, { steps: 6 }); await page.mouse.up();
  await expect(page.locator('.review-draft-note')).toHaveCount(4);
  await expect(viewer().locator('.compare-page[data-side="after"] .review-note-box')).toHaveCount(1);
  await page.getByRole('textbox', { name: 'Comment 4', exact: true }).fill('Check spacing here.');
  // 5) Magic pen locked stamp + status pill + point click on After page.
  await railTool('Magic pen').click();
  await railTool('Magic pen').click();
  await page.getByRole('menuitemradio', { name: /Shorten/ }).click();
  await expect(viewer().locator('.review-stamp-lock')).toBeVisible();
  await viewer().locator('.compare-page[data-side="after"]').first().click({ position: { x: 140, y: 200 } });
  await expect(page.locator('.review-draft-note')).toHaveCount(5);
  await expect(page.locator('.review-draft-note').last()).toContainText('Shorten');
  // Undo / Redo from the rail on side-by-side notes.
  await railTool('Undo').click();
  await expect(page.locator('.review-draft-note')).toHaveCount(4);
  await railTool('Redo').click();
  await expect(page.locator('.review-draft-note')).toHaveCount(5);
  // Side-by-side notes carry their PDF side and request SyncTeX location without a page PNG.
  const compareNotes = await page.evaluate(() => JSON.parse(localStorage.getItem('papilot:review-notes:review-flow-fixture') || '{}').notes || []);
  assert.equal(compareNotes.length, 5);
  assert.equal(compareNotes[0].paper?.side, 'before');
  assert.equal(compareNotes[1].paper?.side, 'after');
  assert.ok(compareNotes.every(note => note.paper?.noImage === true && note.paper?.round === 1), 'Side-by-side notes use SyncTeX without attaching page PNGs');
  // Capture side-by-side annotations + left rail in light and dark modes for visual review.
  await page.screenshot({ path: 'test-results/side-by-side-annotations-light.png' });
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.waitForTimeout(150);
  await page.screenshot({ path: 'test-results/side-by-side-annotations-dark.png' });
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  // Unlock magic pen via button, re-lock, and verify switching to Select clears the lock pill too.
  await viewer().locator('.review-stamp-lock button').click();
  await expect(viewer().locator('.review-stamp-lock')).toHaveCount(0);
  await railTool('Magic pen').click();
  await page.getByRole('menuitemradio', { name: /Shorten/ }).click();
  await expect(viewer().locator('.review-stamp-lock')).toBeVisible();
  await railTool('Select').click();
  await expect(viewer().locator('.review-stamp-lock')).toHaveCount(0);
  await viewer().locator('.compare-page[data-side="after"] .compare-mark[data-stop="0"]').first().click({ position: { x: 100, y: 20 } });
  await expect(viewer().locator('.compare-spot[data-stop="0"] .compare-panel')).toBeVisible();
  // Restore prior draft & stacked layout before mobile check.
  await page.evaluate((saved) => {
    if (saved) localStorage.setItem('papilot:review-notes:review-flow-fixture', saved);
    else localStorage.removeItem('papilot:review-notes:review-flow-fixture');
    localStorage.removeItem('papilot:review-layout');
  }, priorDraft);
  compareFixture = false;
  // Phone: comment selection opens Chat, and the quote brings the PDF back.
  latest = 1; delete rounds[2]; task.review.round = 1; update();
  await page.setViewportSize({ width: 390, height: 844 }); await page.reload();
  await page.getByRole('button', { name: 'Chat', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Comment 1', exact: true })).toBeVisible();
  await page.screenshot({ path: 'test-results/unified-review-mobile.png' });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.screenshot({ path: 'test-results/unified-review-dark.png' });
  assert.deepEqual(errors, []);
  console.log('PASS: unified quote and whole-change comments, before/after anchors, independent decisions, persisted drafts, notes-only send, retry identity, acceptance, rejection-only send, old rounds, mobile and dark mode');
  }
} catch (error) { await page.screenshot({ path: 'test-results/unified-review-failure.png' }); console.error(await page.locator('body').innerText()); throw error; } finally { await browser.close(); await server.close(); }
