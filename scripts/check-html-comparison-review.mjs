// Headless regression for issue #57: HTML comparison cards and inline diff
// blocks show the exact source change (formulas, labels, captions, tables,
// removed paragraphs) and sit on the right passages. Deterministic API
// fixtures, no compiler. Screenshots go to test-results/html-comparison-review/.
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
</article></body></html>`;

const card = (id, lines, oldLines, before, after, extra = {}) => ({
  id, signature: 'sig-' + id, file: 'main.tex', status: 'modified', kind: 'text', wholeFile: false,
  lines, oldLines, before, after, truncated: false, decision: 'pending', ...extra,
});
const units = () => [
  card('c1', [4, 4], [4, 4], 'The method is reliable and efficient.', 'The approach is dependable and fast.'),
  card('c2', [6, 6], [6, 6], '$E = mc^2$', '$E = m c^{3}$'),
  card('c3', [12, 12], [9, 11], 'Paragraph seven is removed entirely by the edit.\n\n', ''),
  card('c4', [15, 15], [15, 15], '\\caption{Overview of the proposed pipeline}', '\\caption{Overview of the complete workflow}'),
  card('c5', [16, 16], [16, 16], '\\label{fig:pipeline}', '\\label{fig:workflow}'),
  card('c6', [23, 26], [23, 26],
    '\\begin{tabular}{ll}\nMethod & Score \\\\\nBaseline & 0.71 \\\\\nProposed & 0.93 \\\\\n\\end{tabular}',
    '\\begin{tabular}{ll}\nMethod & Score \\\\\nBaseline & 0.88 \\\\\nProposed & 0.93 \\\\\n\\end{tabular}'),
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
const waitForCompare = async page => {
  await expect(page.locator('.html-reading-frame')).toBeVisible();
  await expect(page.frameLocator('.html-reading-frame').locator('[data-papilot-file="main.tex"][data-papilot-lines="4-4"]')).toBeVisible();
  await expect.poll(async () => page.locator('.html-reading-changes').count()).toBe(1);
  await page.waitForTimeout(600);
  if (!(await page.locator('.html-reading-cards').count())) {
    await page.locator('.html-reading-changes').click();
  }
  await expect(page.locator('.html-reading-cards')).toBeVisible();
};
const cardLocator = (page, id) => page.locator(`.html-reading-card[data-change="${id}"]`);
const cardLines = async (page, id) => cardLocator(page, id).locator(':scope > .html-reading-card-source').innerText();
const frame = page => page.frameLocator('.html-reading-frame');

const verifyDesktop = async page => {
  await waitForCompare(page);
  await expect(page.locator('.html-reading-card')).toHaveCount(6);
  check('desktop: card list shows one card per change unit', '6 cards');
  await expect(page.locator('.html-reading-card-count')).toHaveText('0 of 6 staged');
  check('desktop: staged progress label matches PDF comparison wording', '0 of 6 staged');

  // Prose change diff and removed paragraph diff.
  const proseDiff = cardLocator(page, 'c1').locator('.html-reading-card-diff');
  assert.ok((await proseDiff.locator('del').allInnerTexts()).includes('method'));
  assert.ok((await proseDiff.locator('ins').allInnerTexts()).includes('approach'));
  await expect(cardLocator(page, 'c1').locator('.html-reading-card-source-note')).toHaveCount(0);
  check('desktop: prose card uses word diff with removed and added words');
  const removed = cardLocator(page, 'c3');
  await expect(removed.locator('.html-reading-card-source-note')).toHaveCount(0);
  await expect(removed.locator('.html-reading-card-diff del')).toHaveText('Paragraph seven is removed entirely by the edit.');
  check('desktop: removed paragraph card shows the deleted sentence');

  // Formula, caption, label and table cell keep exact source on separate lines.
  assert.equal(await cardLocator(page, 'c2').locator('.html-reading-card-source-note').innerText(), 'Source change');
  await expect(cardLocator(page, 'c2').locator('.html-reading-card-diff')).toHaveCount(0);
  assert.deepEqual((await cardLines(page, 'c2')).split('\n'), ['$E = mc^2$', '$E = m c^{3}$']);
  check('desktop: formula card shows both exact formula lines', '$E = mc^2$ / $E = m c^{3}$');
  assert.deepEqual((await cardLines(page, 'c4')).split('\n'), [
    '\\caption{Overview of the proposed pipeline}', '\\caption{Overview of the complete workflow}',
  ]);
  assert.deepEqual((await cardLines(page, 'c5')).split('\n'), ['\\label{fig:pipeline}', '\\label{fig:workflow}']);
  check('desktop: caption and label cards keep commands and braces');
  const cellLines = (await cardLines(page, 'c6')).split('\n');
  for (const line of ['\\begin{tabular}{ll}', 'Method & Score \\\\', 'Baseline & 0.71 \\\\', 'Baseline & 0.88 \\\\', '\\end{tabular}']) {
    assert.ok(cellLines.includes(line), `table source line missing: ${line} in ${JSON.stringify(cellLines)}`);
  }
  assert.equal(cellLines.filter(line => line.includes('Baseline &')).length, 2, 'old and new table rows never merge on one line');
  check('desktop: table card shows exact tabular source with separate old and new rows');
  await screenshot(page, 'desktop-cards');

  // Inline diff blocks.
  await page.locator('.html-reading-cards .icon-button[aria-label="Close"]').click();
  await expect(page.locator('.html-reading-cards')).toHaveCount(0);
  const f = frame(page);
  await expect(f.locator('.papilot-diff-block')).toHaveCount(6);
  check('desktop: one inline diff block per change unit', '6 blocks');
  const formulaBlock = f.locator('.papilot-diff-block[data-change="c2"]');
  await expect(formulaBlock.locator('.papilot-diff-label')).toHaveText('Source change');
  const formulaPre = formulaBlock.locator('pre.papilot-diff-source');
  assert.deepEqual((await formulaPre.innerText()).split('\n'), ['$E = mc^2$', '$E = m c^{3}$']);
  check('desktop: inline formula block keeps old and new on separate lines');
  const captionBlock = f.locator('.papilot-diff-block[data-change="c4"]');
  const labelBlock = f.locator('.papilot-diff-block[data-change="c5"]');
  assert.deepEqual((await captionBlock.locator('pre').innerText()).split('\n'), [
    '\\caption{Overview of the proposed pipeline}', '\\caption{Overview of the complete workflow}',
  ]);
  assert.equal(await captionBlock.evaluate((a, b) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING), await labelBlock.elementHandle()), true);
  check('desktop: figure caption block comes before label block in source order');

  // Anchoring: block deletion sits between the surrounding passages without marking them.
  const placed = await f.locator('body').evaluate(doc => {
    const anchors = [...doc.querySelectorAll('[data-papilot-file][data-papilot-lines]')];
    const range = element => (element.getAttribute('data-papilot-lines') || '').split('-').map(Number);
    const block = doc.querySelector('.papilot-diff-block[data-change="c3"]');
    const before = anchors.filter(element => Boolean(element.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING)).at(-1);
    const after = anchors.find(element => Boolean(element.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_PRECEDING));
    const changed = [...doc.querySelectorAll('.papilot-changed')].map(element => element.getAttribute('data-papilot-lines'));
    return {
      previous: before ? range(before) : null, next: after ? range(after) : null, changed,
      beforeChanged: doc.querySelector('[data-papilot-lines="8-8"]').classList.contains('papilot-changed'),
      nextChanged: doc.querySelector('[data-papilot-lines="12-12"]').classList.contains('papilot-changed'),
      figureChanged: doc.querySelector('[data-papilot-kind="figure"]').classList.contains('papilot-changed'),
      tableChanged: doc.querySelector('[data-papilot-kind="table"]').classList.contains('papilot-changed'),
      untouchedChanged: doc.querySelector('[data-papilot-lines="19-19"]').classList.contains('papilot-changed'),
    };
  });
  assert.deepEqual(placed.previous, [8, 8]);
  assert.deepEqual(placed.next, [12, 12]);
  assert.equal(placed.beforeChanged, false, 'the passage before a removed paragraph stays unmarked');
  assert.equal(placed.nextChanged, false, 'the passage after a removed paragraph stays unmarked');
  assert.equal(placed.figureChanged, true);
  assert.equal(placed.tableChanged, true);
  assert.equal(placed.untouchedChanged, false);
  check('desktop: deletion block sits between surrounding passages and marks neither', 'after 8-8, before 12-12');
  check('desktop: figure and table passages are marked changed, unrelated passages are not');
  await screenshot(page, 'desktop-inline');

  // Tapping an inline block opens the card list; stage/unstage update count and badges.
  await formulaBlock.click();
  await expect(page.locator('.html-reading-cards')).toBeVisible();
  await expect(cardLocator(page, 'c2')).toHaveAttribute('data-change', 'c2');
  const stage = cardLocator(page, 'c2').locator('button', { hasText: 'Stage' });
  await stage.click();
  await expect(cardLocator(page, 'c2').locator('.html-reading-card-decision')).toHaveText('Staged');
  await expect(page.locator('.html-reading-card-count')).toHaveText('1 of 6 staged');
  assert.deepEqual(decideRequests.at(-1), { action: 'accept', changes: ['c2:sig-c2'] });
  check('desktop: staging a card sends the unit signature and updates the staged count');
  await cardLocator(page, 'c2').locator('button', { hasText: 'Unstage' }).click();
  await expect(cardLocator(page, 'c2').locator('.html-reading-card-decision')).toHaveText('Unstaged');
  await expect(page.locator('.html-reading-card-count')).toHaveText('0 of 6 staged');
  assert.deepEqual(decideRequests.at(-1), { action: 'unstage', changes: ['c2:sig-c2'] });
  check('desktop: unstaging returns the card and count to unstaged');
  await screenshot(page, 'desktop-card-decided');
};

const verifyPhone = async page => {
  await waitForCompare(page);
  await expect(page.locator('.html-reading-card')).toHaveCount(6);
  await expect(page.locator('.html-reading-card-count')).toHaveText('0 of 6 staged');
  assert.deepEqual((await cardLines(page, 'c2')).split('\n'), ['$E = mc^2$', '$E = m c^{3}$']);
  assert.deepEqual((await cardLines(page, 'c5')).split('\n'), ['\\label{fig:pipeline}', '\\label{fig:workflow}']);
  await screenshot(page, 'phone-cards');
  await page.locator('.html-reading-cards .icon-button[aria-label="Close"]').click();
  const f = frame(page);
  await expect(f.locator('.papilot-diff-block')).toHaveCount(6);
  assert.deepEqual((await f.locator('.papilot-diff-block[data-change="c2"] pre').innerText()).split('\n'), ['$E = mc^2$', '$E = m c^{3}$']);
  const placement = await f.locator('body').evaluate(doc => {
    const block = doc.querySelector('.papilot-diff-block[data-change="c3"]');
    const next = doc.querySelector('[data-papilot-lines="12-12"]');
    const prev = doc.querySelector('[data-papilot-lines="8-8"]');
    return {
      between: Boolean(prev.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING) && Boolean(next.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_PRECEDING),
      prevChanged: prev.classList.contains('papilot-changed'), nextChanged: next.classList.contains('papilot-changed'),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
  assert.deepEqual(placement, { between: true, prevChanged: false, nextChanged: false, overflow: 0 });
  check('phone: inline formula and deletion placement match desktop without horizontal overflow');
  await screenshot(page, 'phone-inline');
  await f.locator('.papilot-diff-block[data-change="c2"]').click();
  await expect(page.locator('.html-reading-cards')).toBeVisible();
  await expect(page.locator('.html-reading-card[data-change="c2"] .html-reading-card-source')).toContainText('$E = m c^{3}$');
  check('phone: tapping an inline block opens the change list at the matching card');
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
