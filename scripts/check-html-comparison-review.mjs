// Headless regression for issue #68: HTML comparison behaves like Word
// track changes. One edited paragraph stays one paragraph with inline
// revision marks, long/deferred deletions move to margin balloons, and all
// display modes stay synced with the shared change decisions. Deterministic
// API fixtures, no compiler. Screenshots go to
// test-results/html-comparison-review/.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';
import { readyRequirements } from './required-tools-fixture.mjs';

fs.mkdirSync('test-results/html-comparison-review', { recursive: true });
const output = path.resolve('test-results/html-comparison-review');
const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const origin = `http://127.0.0.1:${server.server.address().port}`;
const report = { checks: [], errors: [], screenshots: [], decideRequests: [] };
let browser;

const screenshot = async (page, name) => {
  const file = path.join(output, `${name}.png`);
  await page.screenshot({ path: file, animations: 'disabled' });
  report.screenshots.push(file);
};
const check = (label, detail = '') => {
  report.checks.push({ label, detail });
  console.log(`ok - ${label}${detail ? ` (${detail})` : ''}`);
};

const project = { id: 'paper', name: 'Example paper', path: '/tmp/paper', createdAt: 1 };
const runtime = { connected: true, authenticated: true, account: null, error: null,
  models: [{ id: 'model', name: 'Model', isDefault: true, efforts: ['high'], defaultEffort: 'high' }] };
const state = { version: 'test', csrf: 'fixture', projects: [project], tasks: [], requests: [], runtime };
const manuscript = {
  annotations: [],
  git: { branch: 'main', upstream: null, ahead: 0, behind: 0, head: { hash: 'abc1234', subject: 'Initial', date: 1 }, files: [] },
  build: { status: 'ready', key: 'pdf-1', current: true, document: 'main.tex', tree: 'tree-1', builtAt: 1, pages: [[612, 792]] },
  document: 'main.tex',
};
const pdfFixture = fs.readFileSync('tests/fixtures/outline.pdf');
const wordsFixture = JSON.parse(fs.readFileSync('tests/fixtures/outline-words.json', 'utf8'));

const htmlDocument = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Example paper</title></head><body>
<article class="ltx_document">
<h2 data-papilot-file="main.tex" data-papilot-lines="2-2" data-papilot-kind="heading">1 Introduction</h2>
<p class="ltx_p" data-papilot-file="main.tex" data-papilot-lines="4-4" data-papilot-kind="para">The approach is dependable and fast.</p>
<p class="ltx_p" data-papilot-file="main.tex" data-papilot-lines="6-6" data-papilot-kind="para">Paragraph two introduces the governing formula E = mc3 for the analysis.</p>
<p class="ltx_p" data-papilot-file="main.tex" data-papilot-lines="8-8" data-papilot-kind="para">This paragraph sits before the removed passage.</p>
<p class="ltx_p" data-papilot-file="main.tex" data-papilot-lines="12-12" data-papilot-kind="para">Paragraph three follows the removed passage.</p>
<figure class="ltx_figure" data-papilot-file="main.tex" data-papilot-lines="14-17" data-papilot-kind="figure"><figcaption class="ltx_caption">Figure 1: Overview of the complete workflow</figcaption></figure>
<p class="ltx_p" data-papilot-file="main.tex" data-papilot-lines="19-19" data-papilot-kind="para">The results are summarised in the table below.</p>
<figure class="ltx_table" data-papilot-file="main.tex" data-papilot-lines="21-27" data-papilot-kind="table"><figcaption class="ltx_caption">Table 1: Performance results for the revised model</figcaption>
<table class="ltx_tabular"><tbody><tr><td>Method</td><td>Score</td></tr><tr><td>Baseline</td><td>0.88</td></tr><tr><td>Proposed</td><td>0.93</td></tr></tbody></table></figure>
<p class="ltx_p" data-papilot-file="main.tex" data-papilot-lines="29-29" data-papilot-kind="para">Paragraph nine closes the introduction.</p>
<p class="ltx_p" data-papilot-file="main.tex" data-papilot-lines="31-31" data-papilot-kind="para">This new paragraph was added by the edit.</p>
</article></body></html>`;

const card = (id, lines, oldLines, before, after, extra = {}) => ({
  id, signature: 'sig-' + id, file: 'main.tex', status: 'modified', kind: 'text', wholeFile: false,
  lines, oldLines, before, after, truncated: false, decision: 'pending', ...extra,
});
const units = () => [
  card('c1', [4, 4], [4, 4], 'The method', 'The approach'),
  card('c1b', [4, 4], [4, 4], 'is reliable', 'is dependable'),
  card('c2', [6, 6], [6, 6], '$E = mc^2$', '$E = m c^{3}$'),
  card('c3', [12, 12], [9, 11], 'Paragraph seven is removed entirely by the edit.\n\n', ''),
  card('c4', [15, 15], [15, 15], '\\caption{Overview of the proposed pipeline}', '\\caption{Overview of the complete workflow}'),
  card('c5', [16, 16], [16, 16], '\\label{fig:pipeline}', '\\label{fig:workflow}'),
  card('c6', [23, 26], [23, 26],
    '\\begin{tabular}{ll}\nMethod & Score \\\\\nBaseline & 0.71 \\\\\nProposed & 0.93 \\\\\n\\end{tabular}',
    '\\begin{tabular}{ll}\nMethod & Score \\\\\nBaseline & 0.88 \\\\\nProposed & 0.93 \\\\\n\\end{tabular}'),
  card('c7', [31, 31], [31, 31], '', 'This new paragraph was added by the edit.'),
  card('c8', [19, 19], [19, 19], 'Earlier verbose draft paragraph with outdated preliminary observations about the old experiment results are summarised', 'results are summarised'),
  card('c9', [19, 19], [19, 19], 'Legacy appendix repeated obsolete measurements in the original table below', 'table below'),
];

let htmlState;
let changesState;
const decideRequests = [];

function resetFixture() {
  htmlState = { status: 'ready', key: 'html-1', builtAt: 1, document: 'main.tex' };
  changesState = { decisionLock: null, units: units(), undo: null };
  decideRequests.length = 0;
  report.decideRequests = decideRequests;
}

const handleApi = async route => {
  const request = route.request();
  const url = new URL(request.url());
  const pathname = url.pathname;
  const json = data => route.fulfill({ json: data });
  if (pathname === '/api/runtime/requirements') return json(readyRequirements);
  if (pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
  if (pathname === '/api/state') return json(state);
  if (pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
  if (pathname === '/api/updates') return json({ currentVersion: 'test', latestVersion: 'test', phase: 'idle', checkedAt: 1, error: null, canUpdate: false });
  if (pathname === '/api/indirect-changes') return json({ indirectChanges: false });
  if (pathname === '/api/note-alternatives') return json({ noteAlternatives: true, noteAlternativeRange: 'few' });
  if (pathname === '/api/quick-notes') return json({ quickNotes: null });
  if (pathname === '/api/quick-model') return json({ choice: null });
  if (pathname === '/api/workspace-default') return json({ configured: null, path: '/tmp/workspaces' });
  if (pathname === '/api/predict') return json({ ok: true });
  if (pathname.endsWith('/skills')) return json({ skills: [] });
  if (pathname.endsWith('/items')) return json({ items: [] });
  if (pathname.endsWith('/note-results')) return json({ notes: [] });
  if (pathname.endsWith('/files')) return json({ document: 'main.tex', files: [{ path: 'main.tex', root: true, compilable: true }] });
  if (pathname.endsWith('/git')) return json(manuscript.git);
  if (pathname.endsWith('/manuscript')) return json(manuscript);
  if (pathname.endsWith('/manuscript/html')) return json(htmlState);
  if (pathname.endsWith('/manuscript/html/content')) {
    return route.fulfill({ contentType: 'text/html; charset=utf-8', headers: { 'X-Papilot-Anchors': '1' }, body: htmlDocument });
  }
  if (pathname.endsWith('/manuscript/html/asset')) return route.fulfill({ contentType: 'text/css; charset=utf-8', body: '' });
  if (pathname.endsWith('/manuscript/html/changes')) return json(changesState);
  if (pathname.endsWith('/manuscript/html/changes/decide')) {
    const body = request.postDataJSON();
    decideRequests.push(body);
    const chosen = new Set(Array.isArray(body?.changes) ? body.changes : []);
    changesState = { ...changesState, units: changesState.units.flatMap(item => {
      if (!chosen.has(`${item.id}:${item.signature}`)) return [item];
      if (body.action === 'accept') return [{ ...item, decision: 'accepted' }];
      if (body.action === 'unstage') return [{ ...item, decision: 'pending' }];
      if (body.action === 'reject') return [];
      return [item];
    }) };
    return json(changesState);
  }
  if (pathname.endsWith('/manuscript/evidence')) return json({ key: url.searchParams.get('key'), marks: [], running: false });
  if (pathname.endsWith('/manuscript/words')) return json(wordsFixture[Number(url.searchParams.get('page'))]);
  if (pathname.endsWith('/manuscript.pdf') || pathname.endsWith('/pdf')) {
    if (url.searchParams.get('metadata') === '1') return json({ url: `${pathname}?round=1&build=fixture` });
    return route.fulfill({ contentType: 'application/pdf', body: pdfFixture });
  }
  throw new Error(`Unexpected request: ${pathname}${url.search}`);
};

const newContext = async options => {
  const context = await browser.newContext({ locale: 'en-US', colorScheme: 'light', ...options });
  context.setDefaultTimeout(15000);
  await context.addInitScript(() => {
    localStorage.setItem('papilot:project', 'paper');
    localStorage.setItem('papilot:task', '');
    localStorage.setItem('papilot:language', 'en');
    localStorage.setItem('papilot:page', 'manuscript');
    localStorage.setItem('papilot:setup-seen', '1');
  });
  await context.route('**/api/**', handleApi);
  await context.route('**/review/**', route => route.fulfill({ contentType: 'text/html', body: '<html><body><main id="paper">Review</main></body></html>' }));
  return context;
};
const openManuscript = async page => {
  await expect(page.locator('.manuscript-link')).toBeAttached();
  if (await page.locator('.manuscript-pages').isVisible()) return;
  const link = page.locator('.manuscript-link');
  if (!(await link.isVisible())) {
    const toggle = page.getByRole('button', { name: 'Toggle sidebar', exact: true });
    await expect(toggle).toBeVisible();
    await toggle.click();
  }
  await link.click();
  await expect(page.locator('.manuscript-pages')).toBeVisible();
};
const modeButton = (page, name) => page.locator(`.pdf-modes button[aria-label=${JSON.stringify(name)}]`);
const switchMode = async (page, name) => {
  await modeButton(page, name).click();
  await expect(modeButton(page, name)).toHaveAttribute('aria-pressed', 'true');
};
const revisionBar = page => page.locator('.html-revision-bar');
const frame = page => page.frameLocator('.html-reading-frame');
const waitForCompare = async page => {
  await expect(page.locator('.html-reading-frame')).toBeVisible();
  await expect(frame(page).locator('[data-papilot-file="main.tex"][data-papilot-lines="4-4"]')).toBeVisible();
  await expect(revisionBar(page)).toBeVisible();
  const phoneWidth = page.viewportSize().width <= 700;
  if (phoneWidth) {
    await expect(revisionBar(page)).toHaveAttribute('data-compact', 'true');
    await expect(revisionBar(page).locator('.html-revision-summary')).toBeVisible();
    await expect(revisionBar(page).locator('.html-revision-mode')).toHaveCount(0);
  } else {
    await expect(revisionBar(page).locator('.html-revision-count')).toContainText('10 revisions');
    await expect(revisionBar(page).locator('.html-revision-summary')).toHaveCount(0);
  }
  await expect.poll(async () => frame(page).locator('.papilot-rev-item').count()).toBe(10);
  await page.waitForTimeout(400);
};
const openRevisionOptions = async page => {
  if (await revisionBar(page).getAttribute('data-compact') !== 'true') return;
  await revisionBar(page).getByRole('button', { name: 'Revision options', exact: true }).click();
  await expect(revisionBar(page).locator('.html-revision-mode')).toHaveCount(4);
};
const closeRevisionOptions = async page => {
  if (await revisionBar(page).getAttribute('data-compact') !== 'true') return;
  const toggle = revisionBar(page).getByRole('button', { name: 'Hide revision options', exact: true });
  if (!(await toggle.count())) return;
  await toggle.click();
  await expect(revisionBar(page).locator('.html-revision-summary')).toBeVisible();
};
const openRevisions = async page => {
  const sheet = page.locator('.html-reading-revisions');
  if (!(await sheet.count())) { await openRevisionOptions(page); await revisionBar(page).locator('.html-revision-actions button[aria-expanded]').click(); }
  await expect(sheet).toBeVisible();
};
const closeRevisions = async page => {
  await page.locator('.html-reading-revisions .icon-button[aria-label="Close"]').click();
  await expect(page.locator('.html-reading-revisions')).toHaveCount(0);
};
const cardLocator = (page, id) => page.locator(`.html-reading-card[data-change="${id}"]`);
const cardLines = async (page, id) => cardLocator(page, id).locator(':scope > .html-reading-card-source').innerText();
const switchModeBar = async (page, name) => {
  await openRevisionOptions(page);
  const button = revisionBar(page).getByRole('button', { name, exact: true });
  await button.click();
  await expect(button).toHaveAttribute('aria-pressed', 'true');
  await page.waitForTimeout(250);
};
const passageText = locator => locator.evaluate(element => {
  const clone = element.cloneNode(true);
  clone.querySelectorAll('.papilot-rev-gutter').forEach(node => node.remove());
  return (clone.textContent || '').replace(/\s+/g, ' ').trim();
});
const assertNoOverflow = async (page, label) => {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 1, `${label}: horizontal page overflow ${overflow}`);
};

const rowOf = (f, selector) => f.locator(selector).locator('xpath=ancestor::div[contains(concat(" ",normalize-space(@class)," ")," papilot-compare-row ")]');
const cellText = async locator => (await locator.innerText()).replace(/\s+/g, ' ').trim();
const verifyDesktop = async page => {
  await waitForCompare(page);
  const f = frame(page);
  const sourceGroups = f.locator('.papilot-source-diff-group');
  await expect(sourceGroups).toHaveCount(3);
  await expect(f.locator('.papilot-source-diff')).toHaveCount(0);
  await expect(sourceGroups.locator('.papilot-source-diff-summary')).toHaveText(['Source changes (1)', 'Source changes (1)', 'Source changes (1)']);
  await expect(sourceGroups.locator('.papilot-source-diff-toggle')).toHaveText(['Show source changes', 'Show source changes', 'Show source changes']);
  assert.deepEqual(await sourceGroups.locator('.papilot-source-diff-toggle').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-expanded'))), ['false', 'false', 'false']);
  await screenshot(page, 'desktop-source-collapsed');
  check('desktop: source changes start collapsed with count summary and expand buttons');
  await sourceGroups.first().locator('.papilot-source-diff-toggle').click();
  await expect(f.locator('.papilot-source-diff')).toHaveCount(3);
  await expect(sourceGroups.locator('.papilot-source-diff-toggle')).toHaveText(['Hide source changes', 'Hide source changes', 'Hide source changes']);
  await screenshot(page, 'desktop-source-expanded');
  check('desktop: expanding source changes shows every source diff');
  await sourceGroups.first().locator('.papilot-source-diff-toggle').click();
  await expect(f.locator('.papilot-source-diff')).toHaveCount(0);
  await sourceGroups.first().locator('.papilot-source-diff-toggle').click();
  await expect(f.locator('.papilot-source-diff')).toHaveCount(3);

  await expect(revisionBar(page).locator('.html-revision-mode')).toHaveCount(4);
  assert.deepEqual(await revisionBar(page).locator('.html-revision-mode').allInnerTexts(), ['Original', 'Simple Markup', 'All Markup', 'Side-by-side']);
  await expect(revisionBar(page).getByRole('button', { name: 'No Markup', exact: true })).toHaveCount(0);
  await expect(revisionBar(page).locator('.html-revision-mode[aria-pressed="true"]')).toHaveText('All Markup');
  await expect(revisionBar(page).locator('.html-revision-layout-button')).toHaveText(['Inline', 'Balloons']);
  await expect(revisionBar(page).getByRole('button', { name: 'Inline', exact: true })).toHaveAttribute('aria-pressed', 'true');
  check('desktop: four labelled display modes and the All Markup layout switch are visible');

  const markupRow = (scope, selector) => scope.locator(selector).locator('xpath=ancestor::div[contains(concat(" ",normalize-space(@class)," ")," papilot-rev-row ")]');
  const p4 = f.locator('p[data-papilot-lines="4-4"]');
  let p4Row = markupRow(f, 'p[data-papilot-lines="4-4"]');
  await expect(p4Row.locator('.papilot-rev-ins')).not.toHaveCount(0);
  await expect(p4Row.locator('.papilot-rev-del')).not.toHaveCount(0);
  await expect(p4Row.locator('.papilot-rev-item')).toHaveCount(2);
  await expect(f.locator('.papilot-rev-item')).toHaveCount(10);
  const inlineGeometry = await f.locator('body').evaluate(doc => {
    const row = doc.querySelector('p[data-papilot-lines="4-4"]').closest('.papilot-rev-row');
    const controls = row.querySelector('.papilot-rev-controls').getBoundingClientRect();
    const body = row.querySelector('.papilot-rev-body').getBoundingClientRect();
    const boxes = row.querySelector('.papilot-rev-boxes');
    const boxRect = boxes.getBoundingClientRect();
    return { controlsRight: controls.right, bodyLeft: body.left, bodyRight: body.right, boxesLeft: boxRect.left,
      boxesRight: boxRect.right, maxHeight: parseFloat(boxes.style.maxHeight), overflowY: getComputedStyle(boxes).overflowY,
      viewport: window.innerWidth, scrollWidth: doc.ownerDocument.documentElement.scrollWidth, bodyHeight: row.querySelector('.papilot-rev-body').scrollHeight };
  });
  assert.ok(inlineGeometry.controlsRight <= inlineGeometry.bodyLeft + 1, `markup controls overlap body: ${JSON.stringify(inlineGeometry)}`);
  assert.ok(inlineGeometry.bodyRight <= inlineGeometry.boxesLeft + 1, `markup body overlaps boxes: ${JSON.stringify(inlineGeometry)}`);
  assert.ok(inlineGeometry.boxesRight <= inlineGeometry.viewport + 1, `markup boxes overflow viewport: ${JSON.stringify(inlineGeometry)}`);
  assert.ok(inlineGeometry.scrollWidth <= inlineGeometry.viewport + 1, `markup horizontal overflow: ${JSON.stringify(inlineGeometry)}`);
  assert.equal(inlineGeometry.overflowY, 'auto');
  assert.ok(inlineGeometry.maxHeight <= Math.max(110, inlineGeometry.bodyHeight) + 2);
  await assertNoOverflow(page, 'desktop all markup inline');
  await screenshot(page, 'desktop-all-markup-inline');
  check('desktop: All Markup inline shows body revisions with numbers left, boxes right and no overlap');

  await switchModeBar(page, 'Balloons');
  await expect(revisionBar(page).getByRole('button', { name: 'Balloons', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(p4Row.locator('.papilot-rev-ins')).not.toHaveCount(0);
  await expect(p4Row.locator('.papilot-rev-body .papilot-rev-del')).toHaveCount(0);
  await expect(p4Row.locator('.papilot-rev-boxes .papilot-rev-balloon')).toHaveCount(2);
  const p19Row = markupRow(f, 'p[data-papilot-lines="19-19"]');
  await expect(p19Row.locator('.papilot-rev-boxes .papilot-rev-balloon')).toHaveCount(2);
  const balloonGeometry = await f.locator('body').evaluate(doc => {
    const row = doc.querySelector('p[data-papilot-lines="19-19"]').closest('.papilot-rev-row');
    const controls = row.querySelector('.papilot-rev-controls').getBoundingClientRect();
    const body = row.querySelector('.papilot-rev-body').getBoundingClientRect();
    const boxes = row.querySelector('.papilot-rev-boxes');
    const boxRect = boxes.getBoundingClientRect();
    return { controlsRight: controls.right, bodyLeft: body.left, bodyRight: body.right, boxesLeft: boxRect.left,
      boxesRight: boxRect.right, boxesHeight: boxRect.height, maxHeight: parseFloat(boxes.style.maxHeight),
      scrollHeight: boxes.scrollHeight, clientHeight: boxes.clientHeight, overflowY: getComputedStyle(boxes).overflowY,
      viewport: window.innerWidth, scrollWidth: doc.ownerDocument.documentElement.scrollWidth };
  });
  assert.ok(balloonGeometry.controlsRight <= balloonGeometry.bodyLeft + 1, `balloon controls overlap body: ${JSON.stringify(balloonGeometry)}`);
  assert.ok(balloonGeometry.bodyRight <= balloonGeometry.boxesLeft + 1, `balloon body overlaps boxes: ${JSON.stringify(balloonGeometry)}`);
  assert.ok(balloonGeometry.boxesRight <= balloonGeometry.viewport + 1, `balloon boxes overflow viewport: ${JSON.stringify(balloonGeometry)}`);
  assert.ok(balloonGeometry.boxesHeight <= balloonGeometry.maxHeight + 1, `balloon boxes exceed cap: ${JSON.stringify(balloonGeometry)}`);
  assert.equal(balloonGeometry.overflowY, 'auto');
  assert.ok(balloonGeometry.scrollHeight > balloonGeometry.clientHeight, `expected internal scroll: ${JSON.stringify(balloonGeometry)}`);
  await assertNoOverflow(page, 'desktop all markup balloons');
  await screenshot(page, 'desktop-all-markup-balloons');
  check('desktop: Balloons layout moves deletions to right boxes, caps height and scrolls internally');
  await switchModeBar(page, 'Inline');

  await switchModeBar(page, 'Simple Markup');
  await expect(revisionBar(page).locator('.html-revision-layout')).toHaveCount(0);
  await expect(f.locator('.papilot-rev-ins')).toHaveCount(0);
  await expect(f.locator('.papilot-rev-del')).toHaveCount(0);
  await expect(f.locator('.papilot-simple-row')).toHaveCount(7);
  await expect(f.locator('.papilot-rev-indicator')).toHaveCount(7);
  assert.equal(await cellText(p4), 'The approach is dependable and fast.');
  await screenshot(page, 'desktop-simple-markup');
  p4Row = markupRow(f, 'p[data-papilot-lines="4-4"]');
  await p4Row.locator('.papilot-rev-indicator').click();
  await expect(p4Row.locator('.papilot-rev-ins')).not.toHaveCount(0);
  await expect(p4Row.locator('.papilot-rev-del')).not.toHaveCount(0);
  await expect(p4Row.locator('.papilot-rev-item')).toHaveCount(2);
  await expect(revisionBar(page).locator('.html-revision-layout')).toHaveCount(0);
  await screenshot(page, 'desktop-simple-expanded');
  await p4Row.locator('.papilot-rev-collapse').click();
  await expect(p4Row.locator('.papilot-rev-ins')).toHaveCount(0);
  await expect(f.locator('.papilot-rev-indicator')).toHaveCount(7);
  check('desktop: Simple Markup shows red line indicators, expands one line, and has no layout toggle');

  await switchModeBar(page, 'Original');
  await expect(f.locator('.papilot-rev-ins')).toHaveCount(0);
  await expect(f.locator('.papilot-rev-del')).toHaveCount(0);
  assert.equal(await cellText(p4), 'The method is reliable and fast.');
  await expect(f.locator('p[data-papilot-lines="31-31"]')).toHaveClass(/papilot-rev-hidden/);
  await expect(f.locator('.papilot-rev-original-block[data-change="c3"]')).toContainText('Paragraph seven is removed entirely by the edit.');
  await expect(revisionBar(page).locator('.html-revision-layout')).toHaveCount(0);
  await screenshot(page, 'desktop-original');
  check('desktop: Original restores before prose, deleted paragraphs and hides additions');

  await switchModeBar(page, 'All Markup');
  await switchModeBar(page, 'Inline');
  await expect(revisionBar(page).locator('.html-revision-mode')).toHaveCount(4);
  await switchModeBar(page, 'Side-by-side');
  await expect(revisionBar(page).locator('.html-revision-sideby')).toContainText('Before');
  await expect(revisionBar(page).locator('.html-revision-sideby')).toContainText('After');
  await expect(revisionBar(page).locator('.html-revision-mode')).toHaveCount(4);
  await expect(revisionBar(page).locator('.html-revision-layout-button')).toHaveCount(0);
  await expect(revisionBar(page).locator('.html-revision-staged')).toHaveText('0 of 10 staged');
  check('desktop: revision bar keeps Before/After side-by-side labels and shows staged progress');

  await expect(f.locator('.papilot-compare-head')).toContainText('Before');
  await expect(f.locator('.papilot-compare-head')).toContainText('After');
  const rowCount = await f.locator('.papilot-compare-row').count();
  assert.equal(rowCount, 11, 'every stamped host gets one row plus the deleted-block row');
  assert.ok(await f.locator('.papilot-compare-row.papilot-changed-row').count() >= 5);
  check('desktop: every host becomes a paragraph-aligned before/after row');

  const paragraphRow = rowOf(f, 'p[data-papilot-lines="4-4"]');
  const paragraphBefore = paragraphRow.locator('.papilot-compare-before');
  const paragraphAfter = paragraphRow.locator('.papilot-compare-after');
  assert.equal(await cellText(paragraphBefore), 'The method is reliable and fast.');
  assert.equal(await cellText(paragraphAfter), 'The approach is dependable and fast.');
  assert.ok((await paragraphAfter.locator('.papilot-rev-ins').allInnerTexts()).join(' ').includes('approach'));
  assert.ok((await paragraphAfter.locator('.papilot-rev-ins').allInnerTexts()).join(' ').includes('dependable'));
  const paragraphBoxes = await paragraphRow.locator('.papilot-rev-boxes').innerText();
  assert.ok(paragraphBoxes.includes('method') && paragraphBoxes.includes('reliable'));
  await expect(paragraphRow.locator('.papilot-rev-item')).toHaveCount(2);
  await expect(paragraphRow.locator('.papilot-rev-boxes .papilot-rev-balloon')).not.toHaveCount(0);
  await expect(f.locator('.papilot-diff-block')).toHaveCount(0);
  check('desktop: edited paragraph shows old prose left, final prose with inline marks right, controls and boxes in their columns');

  await expect(f.locator('.papilot-rev-item')).toHaveCount(10);
  const formula = f.locator('.papilot-source-diff[data-change="c2"]');
  await expect(formula.locator('.papilot-source-diff-label')).toContainText('Source change');
  assert.deepEqual((await formula.locator('pre').innerText()).split('\n'), ['$E = mc^2$', '$E = m c^{3}$']);
  const figureRow = rowOf(f, '[data-papilot-kind="figure"]');
  const figureBefore = figureRow.locator('.papilot-compare-before');
  const figureAfter = figureRow.locator('.papilot-compare-after');
  assert.ok((await figureBefore.innerText()).includes('proposed pipeline'));
  assert.ok((await figureRow.locator('.papilot-rev-boxes').innerText()).includes('proposed pipeline'));
  assert.ok((await figureAfter.locator('.papilot-rev-ins').allInnerTexts()).join(' ').includes('complete workflow'));
  const label = f.locator('.papilot-source-diff[data-change="c5"]');
  assert.deepEqual((await label.locator('pre').innerText()).split('\n'), ['\\label{fig:pipeline}', '\\label{fig:workflow}']);
  const tableRow = rowOf(f, '[data-papilot-kind="table"]');
  const tableLines = (await f.locator('.papilot-source-diff[data-change="c6"] pre').innerText()).split('\n');
  for (const line of ['\\begin{tabular}{ll}', 'Method & Score \\\\', 'Baseline & 0.71 \\\\', 'Baseline & 0.88 \\\\', '\\end{tabular}']) {
    assert.ok(tableLines.includes(line), `table source line missing: ${line} in ${JSON.stringify(tableLines)}`);
  }
  assert.equal(tableLines.filter(line => line.includes('Baseline &')).length, 2, 'old and new table rows never merge');
  await expect(tableRow.locator('.papilot-compare-before')).toContainText('Baseline');
  await expect(tableRow.locator('.papilot-compare-after .papilot-source-diff-group')).toBeVisible();
  check('desktop: caption gets prose marks; formula, label and table keep exact source in the right column');

  const deletionRow = f.locator('.papilot-rev-deleted-before[data-change="c3"]').locator('xpath=ancestor::div[contains(concat(" ",normalize-space(@class)," ")," papilot-compare-row ")]');
  const deleted = f.locator('.papilot-rev-deleted-before[data-change="c3"]');
  await expect(deleted).toContainText('Paragraph seven is removed entirely by the edit.');
  const placed = await f.locator('body').evaluate(doc => {
    const block = doc.querySelector('.papilot-rev-deleted-before[data-change="c3"]');
    const row = block.closest('.papilot-compare-row');
    const rows = [...doc.querySelectorAll('.papilot-compare-row')];
    const index = rows.indexOf(row);
    const prevText = rows[index - 1]?.querySelector('.papilot-compare-before')?.textContent || '';
    const nextText = rows[index + 1]?.querySelector('.papilot-compare-before')?.textContent || '';
    return { between: prevText.includes('This paragraph sits before the removed passage.') && nextText.includes('Paragraph three follows the removed passage.') };
  });
  assert.equal(placed.between, true);
  await expect(deletionRow).toHaveClass(/papilot-changed-row/);
  await expect(deletionRow.locator('.papilot-rev-boxes .papilot-rev-balloon[data-change="c3"]')).toBeVisible();
  check('desktop: deleted paragraph sits in the before column between its neighbors and in the right annotation box');

  const addedRow = rowOf(f, 'p[data-papilot-lines="31-31"]');
  await expect(addedRow.locator('.papilot-compare-before .papilot-rev-empty')).toHaveCount(1);
  await expect(addedRow.locator('.papilot-compare-after .papilot-rev-ins')).toHaveText('This new paragraph was added by the edit.');
  await expect(addedRow.locator('.papilot-rev-item')).toHaveCount(1);
  await expect(addedRow.locator('.papilot-rev-boxes .papilot-rev-balloon')).toHaveCount(0);
  check('desktop: added paragraph has an empty before cell and inline insertion on the right');

  const geometry = await f.locator('body').evaluate(doc => {
    const row = doc.querySelector('p[data-papilot-lines="4-4"]').closest('.papilot-compare-row');
    const controls = row.querySelector('.papilot-rev-controls').getBoundingClientRect();
    const before = row.querySelector('.papilot-compare-before').getBoundingClientRect();
    const after = row.querySelector('.papilot-compare-after').getBoundingClientRect();
    const boxes = row.querySelector('.papilot-rev-boxes');
    const boxRect = boxes.getBoundingClientRect();
    const maxHeight = parseFloat(boxes.style.maxHeight);
    return { controlsRight: controls.right, beforeLeft: before.left, beforeRight: before.right, afterLeft: after.left,
      afterRight: after.right, boxesLeft: boxRect.left, boxesRight: boxRect.right, boxesHeight: boxRect.height,
      paragraphHeight: Math.max(row.querySelector('.papilot-compare-before').scrollHeight, row.querySelector('.papilot-compare-after').scrollHeight),
      maxHeight, viewport: window.innerWidth, scrollWidth: doc.ownerDocument.documentElement.scrollWidth,
      boxOverflow: getComputedStyle(boxes).overflowY };
  });
  assert.ok(geometry.controlsRight <= geometry.beforeLeft + 1, `controls overlap before column: ${JSON.stringify(geometry)}`);
  assert.ok(geometry.beforeRight <= geometry.afterLeft + 1, `before overlaps after column: ${JSON.stringify(geometry)}`);
  assert.ok(geometry.afterRight <= geometry.boxesLeft + 1, `after overlaps boxes: ${JSON.stringify(geometry)}`);
  assert.ok(geometry.boxesRight <= geometry.viewport + 1, `boxes overflow viewport: ${JSON.stringify(geometry)}`);
  assert.ok(geometry.scrollWidth <= geometry.viewport + 1, `horizontal overflow: ${JSON.stringify(geometry)}`);
  assert.ok(geometry.maxHeight <= Math.max(110, geometry.paragraphHeight) + 2, `boxes taller than paragraph: ${JSON.stringify(geometry)}`);
  assert.equal(geometry.boxOverflow, 'auto');
  assert.ok(geometry.boxesHeight <= geometry.maxHeight + 1);
  await assertNoOverflow(page, 'desktop side-by-side');
  await screenshot(page, 'desktop-side-by-side');
  check('desktop: numbers/controls sit left, boxes right, no overlap, and box height tracks paragraph height');

  await rowOf(f, 'p[data-papilot-lines="6-6"]').locator('[data-papilot-rev-action="accept"][data-change="c2"]').click();
  await expect.poll(() => decideRequests.length).toBe(1);
  assert.deepEqual(decideRequests.at(-1), { action: 'accept', changes: ['c2:sig-c2'] });
  await expect(revisionBar(page).locator('.html-revision-staged')).toHaveText('1 of 10 staged');
  await expect(f.locator('.papilot-rev-item[data-change="c2"]')).toHaveClass(/accepted/);
  check('desktop: single-revision accept sends unit signature and updates staged count');
  await switchModeBar(page, 'Simple Markup');
  await expect(revisionBar(page).locator('.html-revision-staged')).toHaveText('1 of 10 staged');
  await expect(revisionBar(page).locator('.html-revision-layout')).toHaveCount(0);
  await switchModeBar(page, 'All Markup');
  await expect(f.locator('.papilot-rev-item[data-change="c2"]')).toHaveClass(/accepted/);
  await switchModeBar(page, 'Original');
  await expect(revisionBar(page).locator('.html-revision-staged')).toHaveText('1 of 10 staged');
  await switchModeBar(page, 'Side-by-side');
  await expect(f.locator('.papilot-rev-item[data-change="c2"]')).toHaveClass(/accepted/);
  check('desktop: switching display mode preserves the accepted decision');
  await rowOf(f, 'p[data-papilot-lines="6-6"]').locator('[data-papilot-rev-action="unstage"][data-change="c2"]').click();
  await expect.poll(() => decideRequests.length).toBe(2);
  await expect(revisionBar(page).locator('.html-revision-staged')).toHaveText('0 of 10 staged');
  await expect(f.locator('.papilot-rev-item[data-change="c2"]')).not.toHaveClass(/accepted/);
  check('desktop: unstage returns revision and staged count to pending');

  await f.locator('.papilot-rev-marker[data-change="c4"]').click();
  await expect(revisionBar(page).locator('.html-revision-count')).toHaveText('Revision 5 of 10');
  await expect(f.locator('.papilot-rev-selected[data-change="c4"]').first()).toBeVisible();
  await revisionBar(page).getByRole('button', { name: 'Next revision', exact: true }).click();
  await expect(revisionBar(page).locator('.html-revision-count')).toHaveText('Revision 6 of 10');
  await page.keyboard.press('Alt+ArrowDown');
  await expect(revisionBar(page).locator('.html-revision-count')).toHaveText('Revision 7 of 10');
  await revisionBar(page).getByRole('button', { name: 'Previous revision', exact: true }).click();
  await expect(revisionBar(page).locator('.html-revision-count')).toHaveText('Revision 6 of 10');
  check('desktop: clicking, next/previous buttons and Alt+Arrow navigate revisions');

  await openRevisions(page);
  await expect(page.locator('.html-reading-card')).toHaveCount(10);
  await expect(page.locator('.html-reading-card-count')).toHaveText('0 of 10 staged');
  assert.deepEqual((await cardLines(page, 'c2')).split('\n'), ['$E = mc^2$', '$E = m c^{3}$']);
  await expect(cardLocator(page, 'c5')).toHaveClass(/selected/);
  await screenshot(page, 'desktop-revisions-sheet');
  await cardLocator(page, 'c2').getByRole('button', { name: 'Stage', exact: true }).click();
  await expect(page.locator('.html-reading-card-count')).toHaveText('1 of 10 staged');
  await expect(cardLocator(page, 'c2').locator('.html-reading-card-decision')).toHaveText('Staged');
  assert.deepEqual(decideRequests.at(-1), { action: 'accept', changes: ['c2:sig-c2'] });
  await closeRevisions(page);
  await expect(revisionBar(page).locator('.html-revision-staged')).toHaveText('1 of 10 staged');
  check('desktop: revision sheet shows sources, mirrors selection and stages the same unit');

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(modeButton(page, 'HTML comparison')).toHaveAttribute('aria-pressed', 'true');
  await waitForCompare(page);
  await expect(revisionBar(page).locator('.html-revision-mode')).toHaveCount(4);
  await expect(revisionBar(page).locator('.html-revision-mode[aria-pressed="true"]')).toHaveText('Side-by-side');
  await expect(revisionBar(page).locator('.html-revision-staged')).toHaveText('1 of 10 staged');
  await expect(frame(page).locator('.papilot-source-diff')).toHaveCount(3);
  await expect(frame(page).locator('.papilot-compare-row')).toHaveCount(11);
  check('desktop: chosen display, side-by-side rows, source visibility and decisions persist across reload');

  await openRevisions(page);
  await page.locator('.html-reading-revisions').getByRole('button', { name: 'Stage all', exact: true }).click();
  await expect.poll(() => decideRequests.length).toBe(4);
  assert.equal(decideRequests.at(-1).action, 'accept');
  assert.equal(decideRequests.at(-1).changes.length, 9, 'Stage all stages every pending revision');
  await expect(page.locator('.html-reading-card-count')).toHaveText('10 of 10 staged');
  await closeRevisions(page);
  await expect(revisionBar(page).locator('.html-revision-staged')).toHaveText('10 of 10 staged');
  check('desktop: Stage all marks every remaining pending revision and updates counts');

  await openRevisions(page);
  await page.locator('.html-reading-revisions').getByRole('button', { name: 'Revert all', exact: true }).click();
  await expect.poll(() => decideRequests.length).toBe(5);
  assert.equal(decideRequests.at(-1).action, 'reject');
  assert.equal(decideRequests.at(-1).changes.length, 10, 'Revert all sends every current revision');
  await expect(page.locator('.html-reading-card')).toHaveCount(0);
  await page.waitForTimeout(400);
  await expect(page.locator('.html-reading-card-count')).toHaveText('0 of 0 staged');
  await closeRevisions(page);
  await expect(revisionBar(page).locator('.html-revision-count')).toHaveText('0 revisions');
  await expect(revisionBar(page).locator('.html-revision-staged')).toHaveText('0 of 0 staged');
  await expect.poll(async () => f.locator('.papilot-rev-item').count()).toBe(0);
  await expect.poll(async () => f.locator('.papilot-compare-row').count()).toBe(0);
  await expect(f.locator('p[data-papilot-lines="4-4"]')).toHaveCount(1);
  check('desktop: Revert all removes rows, restores the plain document and resets counts');
};

const verifyPhone = async page => {
  await waitForCompare(page);
  const f = frame(page);
  const bar = revisionBar(page);
  // The comparison controls start folded into one summary line on phones so
  // the prose reaches the first screen.
  const compact = await bar.evaluate(el => { const r = el.getBoundingClientRect(); return { height: r.height, summary: Boolean(el.querySelector('.html-revision-summary')), modes: el.querySelectorAll('.html-revision-mode').length }; });
  assert.equal(compact.summary, true);
  assert.equal(compact.modes, 0);
  assert.ok(compact.height <= 56, 'phone revision bar stays compact: ' + JSON.stringify(compact));
  await expect(bar.locator('.html-revision-summary-mode')).toHaveText('All Markup \u00b7 Inline');
  await expect(bar.locator('.html-revision-staged')).toHaveText('0 of 10 staged');
  const frameBox = await page.locator('.html-reading-frame').boundingBox();
  const contentTop = await f.locator('p[data-papilot-lines="4-4"]').evaluate(el => el.getBoundingClientRect().top);
  assert.ok(frameBox.y <= 200 && frameBox.y + contentTop < 380, 'prose starts within the first screen: frame ' + frameBox.y + ' + prose ' + contentTop);
  await screenshot(page, 'phone-all-markup-inline');
  check('phone: revision bar folds to one summary line and prose moves up the first screen', 'bar ' + Math.round(compact.height) + 'px, prose top ' + Math.round(frameBox.y + contentTop) + 'px');

  const sourceGroups = f.locator('.papilot-source-diff-group');
  await expect(sourceGroups).toHaveCount(3);
  await sourceGroups.first().locator('.papilot-source-diff-toggle').click();
  await expect(f.locator('.papilot-source-diff')).toHaveCount(3);
  await screenshot(page, 'phone-source-expanded');
  check('phone: source changes expand from touch-sized buttons');

  const phoneMarkupRow = (scope, selector) => scope.locator(selector).locator('xpath=ancestor::div[contains(concat(" ",normalize-space(@class)," ")," papilot-rev-row ")]');
  const stackedGeometry = async selector => f.locator('body').evaluate((doc, sel) => {
    const row = doc.querySelector(sel).closest('.papilot-rev-row');
    const controls = row.querySelector('.papilot-rev-controls').getBoundingClientRect();
    const body = row.querySelector('.papilot-rev-body').getBoundingClientRect();
    const boxes = row.querySelector('.papilot-rev-boxes');
    const boxRect = boxes.getBoundingClientRect();
    const marker = row.querySelector('.papilot-rev-marker').getBoundingClientRect();
    const accept = row.querySelector('.papilot-rev-btn').getBoundingClientRect();
    const balloon = row.querySelector('.papilot-rev-balloon');
    const balloonRect = balloon ? balloon.getBoundingClientRect() : null;
    return {
      controlsBottom: controls.bottom, bodyTop: body.top, bodyBottom: body.bottom, bodyWidth: body.width,
      boxesTop: boxRect.top, boxesWidth: boxRect.width, boxesHeight: boxRect.height,
      markerWidth: marker.width, markerHeight: marker.height, acceptWidth: accept.width, acceptHeight: accept.height,
      balloonWidth: balloonRect ? balloonRect.width : 0, balloonHeight: balloonRect ? balloonRect.height : 0,
      overflowY: getComputedStyle(boxes).overflowY, maxHeight: getComputedStyle(boxes).maxHeight,
      balloons: row.querySelectorAll('.papilot-rev-boxes .papilot-rev-balloon').length,
      viewport: window.innerWidth, scrollWidth: doc.ownerDocument.documentElement.scrollWidth,
      rowWidth: row.getBoundingClientRect().width,
    };
  }, selector);
  const phoneP4Row = phoneMarkupRow(f, 'p[data-papilot-lines="4-4"]');
  await expect(phoneP4Row.locator('.papilot-rev-ins')).not.toHaveCount(0);
  let stacked = await stackedGeometry('p[data-papilot-lines="19-19"]');
  assert.ok(stacked.controlsBottom <= stacked.bodyTop + 1, 'inline: controls sit above prose: ' + JSON.stringify(stacked));
  assert.ok(stacked.bodyBottom <= stacked.boxesTop + 1, 'inline: boxes sit below prose: ' + JSON.stringify(stacked));
  assert.ok(stacked.bodyWidth >= stacked.rowWidth - 8, 'inline: prose keeps the full row width: ' + JSON.stringify(stacked));
  assert.ok(stacked.boxesWidth >= stacked.rowWidth - 8, 'inline: boxes keep the full row width: ' + JSON.stringify(stacked));
  assert.ok(stacked.markerWidth >= 32 && stacked.markerHeight >= 32, 'inline: revision marker is touch-sized: ' + JSON.stringify(stacked));
  assert.ok(stacked.acceptWidth >= 32 && stacked.acceptHeight >= 32, 'inline: decision buttons are touch-sized: ' + JSON.stringify(stacked));
  assert.equal(stacked.overflowY, 'visible');
  assert.equal(stacked.maxHeight, 'none');
  assert.ok(stacked.balloons >= 1, 'inline: long deletions still surface in the boxes below');
  await assertNoOverflow(page, 'phone all markup inline');
  check('phone: All Markup inline stacks controls above full-width prose and boxes below without squeeze', 'prose ' + Math.round(stacked.bodyWidth) + 'px of ' + Math.round(stacked.rowWidth) + 'px row');

  await phoneMarkupRow(f, 'p[data-papilot-lines="19-19"]').locator('.papilot-rev-balloon[data-change="c8"]').click();
  await expect(f.locator('.papilot-rev-selected[data-change="c8"]').first()).toBeVisible();
  await openRevisionOptions(page);
  await expect(bar.locator('.html-revision-count')).toHaveText('Revision 9 of 10');
  await expect(bar.locator('.html-revision-mode')).toHaveCount(4);
  for (const name of ['Original', 'Simple Markup', 'All Markup', 'Side-by-side']) {
    await expect(bar.getByRole('button', { name, exact: true })).toBeVisible();
  }
  await screenshot(page, 'phone-revision-options-expanded');
  await closeRevisionOptions(page);
  check('phone: tapping an annotation selects its revision and revision options unfold with every mode reachable');

  await switchModeBar(page, 'Balloons');
  await expect(bar.getByRole('button', { name: 'Balloons', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await closeRevisionOptions(page);
  const phoneP19Row = phoneMarkupRow(f, 'p[data-papilot-lines="19-19"]');
  await expect(phoneP19Row.locator('.papilot-rev-boxes .papilot-rev-balloon')).toHaveCount(2);
  stacked = await stackedGeometry('p[data-papilot-lines="19-19"]');
  assert.ok(stacked.controlsBottom <= stacked.bodyTop + 1, 'balloons: controls sit above prose: ' + JSON.stringify(stacked));
  assert.ok(stacked.bodyBottom <= stacked.boxesTop + 1, 'balloons: boxes sit below prose: ' + JSON.stringify(stacked));
  assert.ok(stacked.bodyWidth >= stacked.rowWidth - 8, 'balloons: prose keeps the full row width: ' + JSON.stringify(stacked));
  assert.ok(stacked.boxesWidth >= stacked.rowWidth - 8, 'balloons: boxes keep the full row width: ' + JSON.stringify(stacked));
  assert.ok(stacked.balloonWidth >= 300 && stacked.balloonHeight >= 36, 'balloons: annotation is readable and tappable: ' + JSON.stringify(stacked));
  assert.ok(stacked.boxesHeight > 0, 'balloons: boxes are visible below prose: ' + JSON.stringify(stacked));
  assert.equal(stacked.overflowY, 'visible');
  assert.equal(stacked.maxHeight, 'none');
  await assertNoOverflow(page, 'phone all markup balloons');
  await screenshot(page, 'phone-all-markup-balloons');
  check('phone: All Markup balloons stack below full-width prose and show every annotation without clipping');

  await phoneMarkupRow(f, 'p[data-papilot-lines="6-6"]').locator('[data-papilot-rev-action="accept"][data-change="c2"]').click();
  await expect.poll(() => decideRequests.length).toBe(1);
  assert.deepEqual(decideRequests.at(-1), { action: 'accept', changes: ['c2:sig-c2'] });
  await expect(bar.locator('.html-revision-staged')).toHaveText('1 of 10 staged');
  await expect(f.locator('.papilot-rev-item[data-change="c2"]')).toHaveClass(/accepted/);
  check('phone: accept from the stacked controls stages the revision and updates the folded summary');

  await switchModeBar(page, 'Simple Markup');
  await expect(bar.locator('.html-revision-layout')).toHaveCount(0);
  await expect(f.locator('.papilot-rev-ins')).toHaveCount(0);
  await expect(f.locator('.papilot-rev-indicator')).toHaveCount(7);
  await screenshot(page, 'phone-simple-markup');
  await phoneP4Row.locator('.papilot-rev-indicator').click();
  await expect(phoneP4Row.locator('.papilot-rev-ins')).not.toHaveCount(0);
  await expect(phoneP4Row.locator('.papilot-rev-item')).toHaveCount(2);
  await screenshot(page, 'phone-simple-expanded');
  await phoneP4Row.locator('.papilot-rev-collapse').click();
  await expect(phoneP4Row.locator('.papilot-rev-ins')).toHaveCount(0);
  await switchModeBar(page, 'Original');
  await expect(f.locator('.papilot-rev-ins')).toHaveCount(0);
  await expect(f.locator('.papilot-rev-indicator')).toHaveCount(0);
  assert.equal(await cellText(f.locator('p[data-papilot-lines="4-4"]')), 'The method is reliable and fast.');
  await screenshot(page, 'phone-original');
  await switchModeBar(page, 'All Markup');
  await switchModeBar(page, 'Inline');
  await switchModeBar(page, 'Side-by-side');
  await expect(bar.locator('.html-revision-sideby')).toContainText('Before');
  await expect(bar.locator('.html-revision-sideby')).toContainText('After');
  await expect(f.locator('.papilot-rev-item')).toHaveCount(10);
  const paragraphRow = rowOf(f, 'p[data-papilot-lines="4-4"]');
  assert.equal(await cellText(paragraphRow.locator('.papilot-compare-before')), 'The method is reliable and fast.');
  assert.ok((await paragraphRow.locator('.papilot-compare-after .papilot-rev-ins').allInnerTexts()).join(' ').includes('approach'));
  await expect(paragraphRow.locator('.papilot-rev-item')).toHaveCount(2);
  const placement = await f.locator('body').evaluate(doc => {
    const block = doc.querySelector('.papilot-rev-deleted-before[data-change="c3"]');
    const prev = doc.querySelector('.papilot-compare-after p[data-papilot-lines="8-8"]');
    const next = doc.querySelector('.papilot-compare-after p[data-papilot-lines="12-12"]');
    const row = doc.querySelector('.papilot-compare-row');
    const controls = row.querySelector('.papilot-rev-controls').getBoundingClientRect();
    const before = row.querySelector('.papilot-compare-before').getBoundingClientRect();
    const after = row.querySelector('.papilot-compare-after').getBoundingClientRect();
    const boxes = row.querySelector('.papilot-rev-boxes').getBoundingClientRect();
    return {
      between: Boolean(prev.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING) && Boolean(next.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_PRECEDING),
      overflow: doc.ownerDocument.documentElement.scrollWidth - doc.ownerDocument.documentElement.clientWidth,
      ordered: controls.right <= before.left + 1 && before.right <= after.left + 1 && after.right <= boxes.left + 1,
    };
  });
  assert.equal(placement.between, true);
  assert.equal(placement.overflow, 0);
  assert.equal(placement.ordered, true);
  await assertNoOverflow(page, 'phone side-by-side');
  await screenshot(page, 'phone-side-by-side');
  check('phone: side-by-side columns, deletion placement, controls and boxes fit without overflow');

  await openRevisions(page);
  await expect(page.locator('.html-reading-card')).toHaveCount(10);
  await screenshot(page, 'phone-revisions-sheet');
  await closeRevisions(page);

  await rowOf(f, 'p[data-papilot-lines="19-19"]').locator('[data-papilot-rev-action="reject"][data-change="c8"]').click();
  await expect.poll(() => decideRequests.length).toBe(2);
  assert.deepEqual(decideRequests.at(-1), { action: 'reject', changes: ['c8:sig-c8'] });
  await expect(bar.locator('.html-revision-staged')).toHaveText('1 of 9 staged');
  check('phone: reject from the annotation row reverts the change and updates counts');
};

try {
  browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
  resetFixture();
  const desktop = await newContext({ viewport: { width: 1440, height: 900 } });
  const page = await desktop.newPage();
  page.on('pageerror', error => report.errors.push(error.message));
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await openManuscript(page);
  await switchMode(page, 'HTML comparison');
  await verifyDesktop(page);
  await desktop.close();

  resetFixture();
  const phone = await newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const phonePage = await phone.newPage();
  phonePage.on('pageerror', error => report.errors.push(error.message));
  await phonePage.goto(origin, { waitUntil: 'domcontentloaded' });
  await openManuscript(phonePage);
  await switchMode(phonePage, 'HTML comparison');
  await verifyPhone(phonePage);
  await phone.close();

  assert.deepEqual(report.errors, [], 'no page errors');
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log('HTML_COMPARISON_REVIEW_OK', report.checks.length, 'checks');
} catch (error) {
  report.errors.push(String(error?.stack || error));
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.error('HTML_COMPARISON_REVIEW_FAILED', error);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => {});
  await server.close();
}
