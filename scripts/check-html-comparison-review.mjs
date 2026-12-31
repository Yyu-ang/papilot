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
  await expect(revisionBar(page).locator('.html-revision-count')).toContainText('8 revisions');
  await expect.poll(async () => frame(page).locator('.papilot-rev-item').count()).toBe(8);
  await page.waitForTimeout(400);
};
const openRevisions = async page => {
  const sheet = page.locator('.html-reading-revisions');
  if (!(await sheet.count())) await revisionBar(page).locator('.html-revision-actions button[aria-expanded]').click();
  await expect(sheet).toBeVisible();
};
const closeRevisions = async page => {
  await page.locator('.html-reading-revisions .icon-button[aria-label="Close"]').click();
  await expect(page.locator('.html-reading-revisions')).toHaveCount(0);
};
const cardLocator = (page, id) => page.locator(`.html-reading-card[data-change="${id}"]`);
const cardLines = async (page, id) => cardLocator(page, id).locator(':scope > .html-reading-card-source').innerText();
const switchModeBar = async (page, name) => {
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
  assert.deepEqual(await sourceGroups.locator('.papilot-source-diff-toggle').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-expanded'))), ['true', 'true', 'true']);
  await expect(sourceGroups.locator('.papilot-source-diff-summary')).toHaveText(['Source changes (1)', 'Source changes (1)', 'Source changes (1)']);
  await screenshot(page, 'desktop-source-expanded');
  check('desktop: expanding source changes shows every source diff');
  const allMode = revisionBar(page).getByRole('button', { name: 'All Markup', exact: true });
  await expect(allMode).toHaveAttribute('aria-pressed', 'true');
  await expect(revisionBar(page).getByRole('button', { name: 'Simple Markup', exact: true })).toBeVisible();
  await expect(revisionBar(page).getByRole('button', { name: 'No Markup', exact: true })).toBeVisible();
  await expect(revisionBar(page).getByRole('button', { name: 'Original', exact: true })).toBeVisible();
  await expect(revisionBar(page).getByRole('button', { name: 'Inline', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(revisionBar(page).locator('.html-revision-staged')).toHaveText('0 of 8 staged');
  check('desktop: revision bar exposes Word-style modes, layout, count and staged progress');

  // One edited paragraph with two source units remains one paragraph with
  // both inline marks and one gutter, never the full paragraph plus fragments.
  const paragraph = f.locator('p[data-papilot-lines="4-4"]');
  await expect(paragraph).toHaveCount(1);
  assert.ok((await paragraph.locator('.papilot-rev-del').allInnerTexts()).join(' ').includes('method'));
  assert.ok((await paragraph.locator('.papilot-rev-ins').allInnerTexts()).join(' ').includes('approach'));
  assert.ok((await paragraph.locator('.papilot-rev-del').allInnerTexts()).join(' ').includes('reliable'));
  assert.ok((await paragraph.locator('.papilot-rev-ins').allInnerTexts()).join(' ').includes('dependable'));
  await expect(paragraph.locator('.papilot-rev-gutter')).toHaveCount(1);
  await expect(paragraph.locator('.papilot-rev-item')).toHaveCount(2);
  await expect(f.locator('.papilot-diff-block')).toHaveCount(0);
  check('desktop: one edited paragraph stays one paragraph with inline marks and one gutter');

  // Readable caption prose gets word marks; non-prose markup stays verbatim.
  await expect(f.locator('.papilot-rev-item')).toHaveCount(8);
  const formula = f.locator('.papilot-source-diff[data-change="c2"]');
  await expect(formula.locator('.papilot-source-diff-label')).toContainText('Source change');
  assert.deepEqual((await formula.locator('pre').innerText()).split('\n'), ['$E = mc^2$', '$E = m c^{3}$']);
  const figure = f.locator('[data-papilot-kind="figure"]');
  assert.ok((await figure.locator('.papilot-rev-del').allInnerTexts()).join(' ').includes('proposed pipeline'));
  assert.ok((await figure.locator('.papilot-rev-ins').allInnerTexts()).join(' ').includes('complete workflow'));
  const label = f.locator('.papilot-source-diff[data-change="c5"]');
  assert.deepEqual((await label.locator('pre').innerText()).split('\n'), ['\\label{fig:pipeline}', '\\label{fig:workflow}']);
  assert.equal(await figure.evaluate((a, b) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING), await label.elementHandle()), true);
  const tableLines = (await f.locator('.papilot-source-diff[data-change="c6"] pre').innerText()).split('\n');
  for (const line of ['\\begin{tabular}{ll}', 'Method & Score \\\\', 'Baseline & 0.71 \\\\', 'Baseline & 0.88 \\\\', '\\end{tabular}']) {
    assert.ok(tableLines.includes(line), `table source line missing: ${line} in ${JSON.stringify(tableLines)}`);
  }
  assert.equal(tableLines.filter(line => line.includes('Baseline &')).length, 2, 'old and new table rows never merge');
  check('desktop: caption gets inline prose marks; formula, label and table keep exact source');

  // Collapsing hides the source diffs but keeps the summary and expand buttons.
  await sourceGroups.first().locator('.papilot-source-diff-toggle').click();
  await expect(f.locator('.papilot-source-diff')).toHaveCount(0);
  await expect(sourceGroups.locator('.papilot-source-diff-summary')).toHaveText(['Source changes (1)', 'Source changes (1)', 'Source changes (1)']);
  await expect(sourceGroups.locator('.papilot-source-diff-toggle')).toHaveText(['Show source changes', 'Show source changes', 'Show source changes']);
  assert.deepEqual(await sourceGroups.locator('.papilot-source-diff-toggle').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-expanded'))), ['false', 'false', 'false']);
  check('desktop: collapse hides source diffs while keeping the summary and expand buttons');
  await sourceGroups.first().locator('.papilot-source-diff-toggle').click();
  await expect(f.locator('.papilot-source-diff')).toHaveCount(3);

  // Block deletion sits between surrounding passages without marking them.
  const deleted = f.locator('.papilot-rev-deleted-block[data-change="c3"]');
  await expect(deleted.locator('del')).toContainText('Paragraph seven is removed entirely by the edit.');
  const placed = await f.locator('body').evaluate(doc => {
    const block = doc.querySelector('.papilot-rev-deleted-block[data-change="c3"]');
    const prev = doc.querySelector('[data-papilot-lines="8-8"]');
    const next = doc.querySelector('[data-papilot-lines="12-12"]');
    return {
      between: Boolean(prev.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING) && Boolean(next.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_PRECEDING),
      prevChanged: prev.classList.contains('papilot-changed'), nextChanged: next.classList.contains('papilot-changed'),
      figureChanged: doc.querySelector('[data-papilot-kind="figure"]').classList.contains('papilot-changed'),
      tableChanged: doc.querySelector('[data-papilot-kind="table"]').classList.contains('papilot-changed'),
      untouchedChanged: doc.querySelector('[data-papilot-lines="19-19"]').classList.contains('papilot-changed'),
    };
  });
  assert.deepEqual(placed, { between: true, prevChanged: false, nextChanged: false, figureChanged: true, tableChanged: true, untouchedChanged: false });
  check('desktop: deletion sits between surrounding passages and marks only changed passages');
  const addedParagraph = f.locator('p[data-papilot-lines="31-31"]');
  await expect(addedParagraph.locator('.papilot-rev-ins')).toHaveText('This new paragraph was added by the edit.');
  await expect(addedParagraph.locator('.papilot-rev-item')).toHaveCount(1);
  const gutterGeometry = await f.locator('body').evaluate(doc => {
    const gutter = doc.querySelector('p[data-papilot-lines="4-4"] .papilot-rev-gutter');
    const rect = gutter.getBoundingClientRect();
    return { right: rect.right, viewport: window.innerWidth, scrollWidth: doc.ownerDocument.documentElement.scrollWidth };
  });
  assert.ok(gutterGeometry.right <= gutterGeometry.viewport + 1, `desktop revision gutter clipped: ${JSON.stringify(gutterGeometry)}`);
  assert.ok(gutterGeometry.scrollWidth <= gutterGeometry.viewport + 1, `desktop revision gutter causes horizontal overflow: ${JSON.stringify(gutterGeometry)}`);
  await assertNoOverflow(page, 'desktop all markup');
  await screenshot(page, 'desktop-all-markup');

  // Inline accept/unstage syncs with bar, sheet and API unit signatures.
  await f.locator('[data-papilot-rev-action="accept"][data-change="c2"]').click();
  await expect.poll(() => decideRequests.length).toBe(1);
  assert.deepEqual(decideRequests.at(-1), { action: 'accept', changes: ['c2:sig-c2'] });
  await expect(revisionBar(page).locator('.html-revision-staged')).toHaveText('1 of 8 staged');
  await expect(f.locator('.papilot-rev-item[data-change="c2"]')).toHaveClass(/accepted/);
  check('desktop: inline single-revision accept sends unit signature and updates staged count');
  await f.locator('[data-papilot-rev-action="unstage"][data-change="c2"]').click();
  await expect.poll(() => decideRequests.length).toBe(2);
  assert.deepEqual(decideRequests.at(-1), { action: 'unstage', changes: ['c2:sig-c2'] });
  await expect(revisionBar(page).locator('.html-revision-staged')).toHaveText('0 of 8 staged');
  await expect(f.locator('.papilot-rev-item[data-change="c2"]')).not.toHaveClass(/accepted/);
  check('desktop: inline unstage returns revision and staged count to pending');

  // Selector + next/prev revisions, including keyboard shortcut.
  await f.locator('.papilot-rev-marker[data-change="c4"]').click();
  await expect(revisionBar(page).locator('.html-revision-count')).toHaveText('Revision 5 of 8');
  await expect(f.locator('.papilot-rev-selected[data-change="c4"]').first()).toBeVisible();
  await revisionBar(page).getByRole('button', { name: 'Next revision', exact: true }).click();
  await expect(revisionBar(page).locator('.html-revision-count')).toHaveText('Revision 6 of 8');
  await page.keyboard.press('Alt+ArrowDown');
  await expect(revisionBar(page).locator('.html-revision-count')).toHaveText('Revision 7 of 8');
  await revisionBar(page).getByRole('button', { name: 'Previous revision', exact: true }).click();
  await expect(revisionBar(page).locator('.html-revision-count')).toHaveText('Revision 6 of 8');
  check('desktop: clicking, next/previous buttons and Alt+Arrow navigate revisions');

  // Revision sheet mirrors all cards and decisions.
  await openRevisions(page);
  await expect(page.locator('.html-reading-card')).toHaveCount(8);
  await expect(page.locator('.html-reading-card-count')).toHaveText('0 of 8 staged');
  assert.deepEqual((await cardLines(page, 'c2')).split('\n'), ['$E = mc^2$', '$E = m c^{3}$']);
  assert.deepEqual((await cardLines(page, 'c5')).split('\n'), ['\\label{fig:pipeline}', '\\label{fig:workflow}']);
  await expect(cardLocator(page, 'c5')).toHaveClass(/selected/);
  await screenshot(page, 'desktop-revisions-sheet');
  await cardLocator(page, 'c2').getByRole('button', { name: 'Stage', exact: true }).click();
  await expect(page.locator('.html-reading-card-count')).toHaveText('1 of 8 staged');
  await expect(cardLocator(page, 'c2').locator('.html-reading-card-decision')).toHaveText('Staged');
  assert.deepEqual(decideRequests.at(-1), { action: 'accept', changes: ['c2:sig-c2'] });
  await closeRevisions(page);
  await expect(revisionBar(page).locator('.html-revision-staged')).toHaveText('1 of 8 staged');
  check('desktop: revision sheet shows sources, mirrors selection and stages the same unit');

  // Simple Markup: clean final text plus margin indicators; click expands one group.
  await switchModeBar(page, 'Simple Markup');
  await expect(f.locator('.papilot-rev-ins')).toHaveCount(0);
  await expect(f.locator('.papilot-rev-del')).toHaveCount(0);
  await expect(f.locator('.papilot-rev-simple-marker')).toHaveCount(6);
  await expect(f.locator('.papilot-rev-standalone')).toHaveCount(1);
  assert.equal(await passageText(paragraph), 'The approach is dependable and fast.');
  assert.equal(await passageText(f.locator('p[data-papilot-lines="31-31"]')), 'This new paragraph was added by the edit.');
  const group = await paragraph.locator('.papilot-rev-simple-marker').getAttribute('data-papilot-rev-expand');
  await paragraph.locator('.papilot-rev-simple-marker').click();
  await expect(paragraph.locator('.papilot-rev-ins')).not.toHaveCount(0);
  await expect(paragraph.locator('.papilot-rev-del')).not.toHaveCount(0);
  await expect(paragraph.locator('.papilot-rev-item')).toHaveCount(2);
  await expect(f.locator('.papilot-rev-simple-marker')).toHaveCount(5);
  await expect(paragraph.locator('.papilot-rev-collapse')).toBeVisible();
  await screenshot(page, 'desktop-simple-expanded');
  await paragraph.locator('.papilot-rev-collapse').click();
  await expect(paragraph.locator('.papilot-rev-ins')).toHaveCount(0);
  await expect(f.locator('.papilot-rev-simple-marker')).toHaveCount(6);
  assert.ok(group);
  check('desktop: Simple Markup is clean final text with click-to-expand/collapse margin indicators');

  // No Markup: final text only, no revision chrome, decisions still available.
  await switchModeBar(page, 'No Markup');
  await expect(f.locator('.papilot-rev-gutter')).toHaveCount(0);
  await expect(f.locator('.papilot-rev-ins')).toHaveCount(0);
  await expect(f.locator('.papilot-rev-del')).toHaveCount(0);
  await expect(f.locator('.papilot-source-diff-group')).toHaveCount(0);
  await expect(f.locator('.papilot-rev-deleted-block')).toHaveCount(0);
  assert.equal(await passageText(paragraph), 'The approach is dependable and fast.');
  assert.equal(await passageText(addedParagraph), 'This new paragraph was added by the edit.');
  await expect(addedParagraph).toBeVisible();
  await openRevisions(page);
  await expect(page.locator('.html-reading-card-count')).toHaveText('1 of 8 staged');
  await closeRevisions(page);
  await expect(revisionBar(page).locator('.html-revision-staged')).toHaveText('1 of 8 staged');
  await screenshot(page, 'desktop-no-markup');
  check('desktop: No Markup shows final text only while decisions stay synced');

  // Original: as if all rejected; decisions and bar remain.
  await switchModeBar(page, 'Original');
  assert.equal(await passageText(paragraph), 'The method is reliable and fast.');
  await expect(f.locator('.papilot-rev-ins')).toHaveCount(0);
  await expect(f.locator('.papilot-rev-del')).toHaveCount(0);
  await expect(f.locator('.papilot-rev-gutter')).toHaveCount(0);
  await expect(f.locator('.papilot-rev-deleted-block')).toHaveCount(0);
  await expect(addedParagraph).toHaveCount(1);
  await expect(addedParagraph).toBeHidden();
  await expect(addedParagraph).toHaveClass(/papilot-rev-hidden/);
  const originalDeleted = f.locator('.papilot-rev-original-block[data-change="c3"]');
  await expect(originalDeleted).toContainText('Paragraph seven is removed entirely by the edit.');
  const originalPlacement = await f.locator('body').evaluate(doc => {
    const block = doc.querySelector('.papilot-rev-original-block[data-change="c3"]');
    const prev = doc.querySelector('[data-papilot-lines="8-8"]');
    const next = doc.querySelector('[data-papilot-lines="12-12"]');
    return Boolean(prev.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING) && Boolean(next.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_PRECEDING);
  });
  assert.equal(originalPlacement, true);
  await expect(revisionBar(page).locator('.html-revision-staged')).toHaveText('1 of 8 staged');
  await screenshot(page, 'desktop-original');
  check('desktop: Original restores old prose, restores deleted paragraph and hides added paragraph, decisions unchanged');

  // Balloons layout: removed text leaves the paragraph for margin balloons.
  await switchModeBar(page, 'All Markup');
  await switchModeBar(page, 'Balloons');
  await expect(paragraph.locator('.papilot-rev-ins')).not.toHaveCount(0);
  await expect(paragraph.locator(':scope > .papilot-rev-gutter .papilot-rev-balloon')).not.toHaveCount(0);
  await expect(f.locator('.papilot-rev-block-balloon[data-change="c3"]')).toBeVisible();
  await expect(f.locator('.papilot-rev-block-balloon[data-change="c3"] .papilot-rev-del')).toContainText('Paragraph seven');
  await expect(addedParagraph.locator('.papilot-rev-ins')).toHaveText('This new paragraph was added by the edit.');
  const balloonGeometry = await f.locator('body').evaluate(doc => {
    const balloon = doc.querySelector('p[data-papilot-lines="4-4"] .papilot-rev-balloon');
    const rect = balloon.getBoundingClientRect();
    return { right: rect.right, viewport: window.innerWidth, scrollWidth: doc.ownerDocument.documentElement.scrollWidth };
  });
  assert.ok(balloonGeometry.right <= balloonGeometry.viewport + 1, `desktop balloon clipped: ${JSON.stringify(balloonGeometry)}`);
  assert.ok(balloonGeometry.scrollWidth <= balloonGeometry.viewport + 1, `desktop balloon causes horizontal overflow: ${JSON.stringify(balloonGeometry)}`);
  await screenshot(page, 'desktop-all-balloons');
  check('desktop: Balloons layout moves deletions to margin balloons');

  // Mode/layout persists across reload with fixture state.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(modeButton(page, 'HTML comparison')).toHaveAttribute('aria-pressed', 'true');
  await waitForCompare(page);
  await expect(revisionBar(page).getByRole('button', { name: 'All Markup', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(revisionBar(page).getByRole('button', { name: 'Balloons', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(frame(page).locator('.papilot-rev-block-balloon[data-change="c3"]')).toBeVisible();
  await expect(revisionBar(page).locator('.html-revision-staged')).toHaveText('1 of 8 staged');
  await expect(frame(page).locator('.papilot-source-diff-group .papilot-source-diff-toggle').first()).toHaveAttribute('aria-expanded', 'true');
  await expect(frame(page).locator('.papilot-source-diff')).toHaveCount(3);
  check('desktop: display mode, layout, source visibility and decisions persist across reload');

  // Back to inline; stage all / revert all and undo remain shared.
  await switchModeBar(page, 'Inline');
  await openRevisions(page);
  await page.locator('.html-reading-revisions').getByRole('button', { name: 'Stage all', exact: true }).click();
  await expect.poll(() => decideRequests.length).toBe(4);
  assert.equal(decideRequests.at(-1).action, 'accept');
  assert.equal(decideRequests.at(-1).changes.length, 7, 'Stage all stages every pending revision');
  await expect(page.locator('.html-reading-card-count')).toHaveText('8 of 8 staged');
  await closeRevisions(page);
  await expect(revisionBar(page).locator('.html-revision-staged')).toHaveText('8 of 8 staged');
  check('desktop: Stage all marks every remaining pending revision and updates counts');

  await openRevisions(page);
  await page.locator('.html-reading-revisions').getByRole('button', { name: 'Revert all', exact: true }).click();
  await expect.poll(() => decideRequests.length).toBe(5);
  assert.equal(decideRequests.at(-1).action, 'reject');
  assert.equal(decideRequests.at(-1).changes.length, 8, 'Revert all sends every current revision');
  await expect(page.locator('.html-reading-card')).toHaveCount(0);
  await expect(page.locator('.html-reading-card-count')).toHaveText('0 of 0 staged');
  await closeRevisions(page);
  await expect(revisionBar(page).locator('.html-revision-count')).toHaveText('0 revisions');
  await expect(revisionBar(page).locator('.html-revision-staged')).toHaveText('0 of 0 staged');
  await expect.poll(async () => f.locator('.papilot-rev-item').count()).toBe(0);
  check('desktop: Revert all removes every revision and resets total/staged counts');
};

const verifyPhone = async page => {
  await waitForCompare(page);
  const f = frame(page);
  const sourceGroups = f.locator('.papilot-source-diff-group');
  await expect(sourceGroups).toHaveCount(3);
  await expect(f.locator('.papilot-source-diff')).toHaveCount(0);
  await expect(sourceGroups.locator('.papilot-source-diff-summary')).toHaveText(['Source changes (1)', 'Source changes (1)', 'Source changes (1)']);
  await expect(sourceGroups.locator('.papilot-source-diff-toggle')).toHaveText(['Show source changes', 'Show source changes', 'Show source changes']);
  assert.deepEqual(await sourceGroups.locator('.papilot-source-diff-toggle').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-expanded'))), ['false', 'false', 'false']);
  await expect(sourceGroups.locator('.papilot-source-diff-toggle').first()).toBeVisible();
  await screenshot(page, 'phone-source-collapsed');
  await sourceGroups.first().locator('.papilot-source-diff-toggle').click();
  await expect(f.locator('.papilot-source-diff')).toHaveCount(3);
  const phoneSourceLayout = await f.locator('body').evaluate(doc => {
    const group = doc.querySelector('.papilot-source-diff-group');
    const toggle = group.querySelector('.papilot-source-diff-toggle');
    const first = group.querySelector('.papilot-source-diff');
    const rect = toggle.getBoundingClientRect();
    return { toggleHeight: rect.height, toggleTop: rect.top, diffTop: first.getBoundingClientRect().top,
      viewport: window.innerWidth, width: doc.ownerDocument.documentElement.scrollWidth };
  });
  assert.ok(phoneSourceLayout.toggleHeight >= 32, `phone source toggle too small: ${JSON.stringify(phoneSourceLayout)}`);
  assert.ok(phoneSourceLayout.toggleTop < phoneSourceLayout.diffTop, `phone source toggle sits below the diff: ${JSON.stringify(phoneSourceLayout)}`);
  assert.ok(phoneSourceLayout.width <= phoneSourceLayout.viewport + 1, `phone source panel causes overflow: ${JSON.stringify(phoneSourceLayout)}`);
  await screenshot(page, 'phone-source-expanded');
  check('phone: source changes start collapsed and expand from a touch-sized button above the diff');
  await expect(revisionBar(page).getByRole('button', { name: 'All Markup', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(f.locator('.papilot-rev-item')).toHaveCount(8);
  const paragraph = f.locator('p[data-papilot-lines="4-4"]');
  assert.ok((await paragraph.locator('.papilot-rev-del').allInnerTexts()).join(' ').includes('method'));
  await expect(paragraph.locator('.papilot-rev-gutter')).toHaveCount(1);
  await expect(paragraph.locator('.papilot-rev-item')).toHaveCount(2);
  await expect(f.locator('p[data-papilot-lines="31-31"] .papilot-rev-ins')).toHaveText('This new paragraph was added by the edit.');
  const placement = await f.locator('body').evaluate(doc => {
    const block = doc.querySelector('.papilot-rev-deleted-block[data-change="c3"]');
    const prev = doc.querySelector('[data-papilot-lines="8-8"]');
    const next = doc.querySelector('[data-papilot-lines="12-12"]');
    const gutter = doc.querySelector('p[data-papilot-lines="4-4"] .papilot-rev-gutter');
    const style = gutter ? getComputedStyle(gutter) : null;
    return {
      between: Boolean(prev.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING) && Boolean(next.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_PRECEDING),
      prevChanged: prev.classList.contains('papilot-changed'), nextChanged: next.classList.contains('papilot-changed'),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      gutterStatic: style?.position === 'static',
    };
  });
  assert.equal(placement.between, true);
  assert.equal(placement.prevChanged, false);
  assert.equal(placement.nextChanged, false);
  assert.equal(placement.overflow, 0);
  assert.equal(placement.gutterStatic, true, 'phone margin controls flow inline instead of clipping');
  await assertNoOverflow(page, 'phone all markup');
  await screenshot(page, 'phone-all-markup');

  // Source changes stay readable and decision buttons reachable on phone.
  assert.deepEqual((await f.locator('.papilot-source-diff[data-change="c2"] pre').innerText()).split('\n'), ['$E = mc^2$', '$E = m c^{3}$']);
  await f.locator('.papilot-source-diff-toggle').first().click();
  await expect(f.locator('.papilot-source-diff')).toHaveCount(0);
  await expect(f.locator('.papilot-source-diff-summary')).toHaveText(['Source changes (1)', 'Source changes (1)', 'Source changes (1)']);
  await f.locator('.papilot-source-diff-toggle').first().click();
  await expect(f.locator('.papilot-source-diff')).toHaveCount(3);
  await assertNoOverflow(page, 'phone source expanded');
  await f.locator('[data-papilot-rev-action="accept"][data-change="c2"]').click();
  await expect.poll(() => decideRequests.length).toBe(1);
  await expect(revisionBar(page).locator('.html-revision-staged')).toHaveText('1 of 8 staged');
  check('phone: inline controls, source panels and single-revision staging work without overflow');

  // Sheet opens on demand with exact sources.
  await openRevisions(page);
  await expect(page.locator('.html-reading-card')).toHaveCount(8);
  assert.deepEqual((await cardLines(page, 'c2')).split('\n'), ['$E = mc^2$', '$E = m c^{3}$']);
  assert.deepEqual((await cardLines(page, 'c5')).split('\n'), ['\\label{fig:pipeline}', '\\label{fig:workflow}']);
  await screenshot(page, 'phone-revisions-sheet');
  await closeRevisions(page);

  // Simple Markup click-to-expand works on touch.
  await switchModeBar(page, 'Simple Markup');
  await expect(f.locator('.papilot-rev-simple-marker')).toHaveCount(6);
  await paragraph.locator('.papilot-rev-simple-marker').click();
  await expect(paragraph.locator('.papilot-rev-ins')).not.toHaveCount(0);
  await expect(paragraph.locator('.papilot-rev-item')).toHaveCount(2);
  await screenshot(page, 'phone-simple-expanded');
  check('phone: Simple Markup tap expands the paragraph group with touch-sized controls');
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
