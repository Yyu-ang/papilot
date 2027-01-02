// Regression for issue #102: readable LaTeX text changes (title, abstract,
// \\input-ed section paragraphs) render as Word-style inline revisions on
// the page; source-diff panels stay only for changes that cannot be prose,
// with a visible reason. Screenshots go to test-results/issue-102/.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';
import { readyRequirements } from './required-tools-fixture.mjs';

fs.mkdirSync('test-results/issue-102', { recursive: true });
const output = path.resolve('test-results/issue-102');
const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const origin = `http://127.0.0.1:${server.server.address().port}`;
const report = { checks: [], errors: [], screenshots: [] };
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

const oldTitle = '旧标题：基于示例数据的结构识别方法';
const newTitle = '从示例数据到工程分析：结构识别与参数验证方法';
const oldAbstract = '摘要测试：误差由 0.21∘ 降至 0.11∘，结果保持稳定。';
const newAbstract = '摘要测试：误差由 0.11∘ 降至 0.21∘，结果保持稳定。';
const includedText = 'The included section paragraph now states the revised registration result.';

const htmlDocument = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Example paper</title></head><body>
<article class="ltx_document">
<h1 data-papilot-file="manuscript/zh/Manuscript_ZH.tex" data-papilot-lines="29-29" data-papilot-kind="heading">${newTitle}</h1>
<p class="ltx_p" data-papilot-file="manuscript/zh/Manuscript_ZH.tex" data-papilot-lines="38-38" data-papilot-kind="para">${newAbstract}</p>
<h2 data-papilot-file="manuscript/zh/Manuscript_ZH.tex" data-papilot-lines="56-56" data-papilot-kind="heading">作者贡献声明</h2>
<p class="ltx_p" data-papilot-file="manuscript/zh/Manuscript_ZH.tex" data-papilot-lines="57-57" data-papilot-kind="para">所有作者共同设计研究并撰写论文。</p>
<p class="ltx_p" data-papilot-file="sections/introduction.tex" data-papilot-lines="1-1" data-papilot-kind="para">${includedText}</p>
</article></body></html>`;

const card = (id, lines, oldLines, before, after, extra = {}) => ({
  id, signature: 'sig-' + id, file: 'manuscript/zh/Manuscript_ZH.tex', status: 'modified', kind: 'text', wholeFile: false,
  lines, oldLines, before, after, truncated: false, decision: 'pending', ...extra,
});
const units = () => [
  card('title', [28, 29], [28, 29], `\n\t\\title{${oldTitle}}\n`, `\n\t\\title{${newTitle}}\n`),
  card('abstract', [37, 38], [37, 38],
    `\\begin{abstract}\n摘要测试：误差由 $0.21^\\circ$ 降至 $0.11^\\circ$，结果保持稳定。\n`,
    `\\begin{abstract}\n摘要测试：误差由 $0.11^\\circ$ 降至 $0.21^\\circ$，结果保持稳定。\n`),
  card('included', [1, 1], [1, 1], '', `${includedText}\n`, {
    file: 'sections/introduction.tex', status: 'added', wholeFile: true,
  }),
  card('label', [57, 57], [57, 57], '\\label{sec:credit-old}', '\\label{sec:credit-new}'),
];

let htmlState;
let changesState;
function resetFixture() {
  htmlState = { status: 'ready', key: 'html-1', builtAt: 1, document: 'main.tex' };
  changesState = { decisionLock: null, units: units(), undo: null };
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
  if (pathname.endsWith('/manuscript/html/changes/decide')) return json(changesState);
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
  return context;
};
const modeButton = (page, name) => page.locator(`.pdf-modes button[aria-label=${JSON.stringify(name)}]`);
const revisionBar = page => page.locator('.html-revision-bar');
const frame = page => page.frameLocator('.html-reading-frame');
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
const waitForCompare = async page => {
  await expect(page.locator('.html-reading-frame')).toBeVisible();
  await expect(frame(page).locator('.papilot-rev-item')).toHaveCount(4);
  await expect(revisionBar(page)).toBeVisible();
  await expect.poll(async () => frame(page).locator('.papilot-source-diff-group').count()).toBe(1);
  await page.waitForTimeout(300);
};
const setMode = async (page, name) => {
  const button = revisionBar(page).getByRole('button', { name, exact: true });
  await button.click();
  await expect(button).toHaveAttribute('aria-pressed', 'true');
  await page.waitForTimeout(200);
};

const passage = async (locator, side) => locator.evaluate((element, which) => {
  const clone = element.cloneNode(true);
  clone.querySelectorAll(which === 'original' ? 'ins' : 'del').forEach(node => node.remove());
  clone.querySelectorAll('.papilot-rev-gutter').forEach(node => node.remove());
  return (clone.textContent || '').replace(/\s+/g, ' ').trim();
}, side);
const rowOf = (f, selector) => f.locator(selector).locator('xpath=ancestor::div[contains(concat(" ",normalize-space(@class)," ")," papilot-compare-row ")]');
const cellText = async locator => (await locator.innerText()).replace(/\s+/g, ' ').trim();
const verify = async page => {
  await waitForCompare(page);
  const f = frame(page);
  const bar = revisionBar(page);
  const titleId = 'h1[data-papilot-file="manuscript/zh/Manuscript_ZH.tex"][data-papilot-lines="29-29"]';
  await expect(bar.locator('.html-revision-mode')).toHaveCount(4);
  assert.deepEqual(await bar.locator('.html-revision-mode').allInnerTexts(), ['Original', 'Simple Markup', 'All Markup', 'Side-by-side']);
  await expect(bar.locator('.html-revision-mode[aria-pressed="true"]')).toHaveText('All Markup');
  await expect(bar.locator('.html-revision-layout-button')).toHaveText(['Inline', 'Balloons']);
  await expect(bar.locator('.html-revision-layout-button[aria-pressed="true"]')).toHaveText('Inline');
  await expect(bar.getByRole('button', { name: 'No Markup', exact: true })).toHaveCount(0);
  check('revision bar exposes Original, Simple Markup, All Markup and Side-by-side with inline/boxes switch');

  const title = f.locator(titleId);
  await expect(title.locator('.papilot-rev-del')).not.toHaveCount(0);
  await expect(title.locator('.papilot-rev-ins')).not.toHaveCount(0);
  assert.equal(await passage(title, 'original'), oldTitle);
  assert.equal(await passage(title, 'final'), newTitle);
  await expect(title).not.toContainText('\\title');
  check('title renders as in-body strikethrough and insertion, not a source block');

  const abstract = f.locator('[data-papilot-file="manuscript/zh/Manuscript_ZH.tex"][data-papilot-lines="38-38"]');
  await expect(abstract.locator('.papilot-rev-del')).not.toHaveCount(0);
  await expect(abstract.locator('.papilot-rev-ins')).not.toHaveCount(0);
  assert.equal(await passage(abstract, 'original'), oldAbstract);
  assert.equal(await passage(abstract, 'final'), newAbstract);
  await expect(f.locator('.papilot-source-diff[data-change="abstract"]')).toHaveCount(0);
  check('abstract paragraph with converted degree math renders inline marks');

  const included = f.locator('[data-papilot-file="sections/introduction.tex"][data-papilot-lines="1-1"]');
  await expect(included.locator('.papilot-rev-ins')).toHaveText(includedText);
  await expect(f.locator('.papilot-source-diff[data-change="included"]')).toHaveCount(0);
  check('change inside an \\input-ed section maps to its rendered paragraph');

  await expect(f.locator('.papilot-source-diff-group')).toHaveCount(1);
  await f.locator('.papilot-source-diff-toggle').click();
  const labelPanel = f.locator('.papilot-source-diff[data-change="label"]');
  await expect(labelPanel.locator('.papilot-source-diff-label')).toContainText('Command-only change');
  await expect(f.locator('.papilot-source-diff-group')).toHaveCount(1);
  await expect(f.locator('.papilot-source-diff[data-change="title"]')).toHaveCount(0);
  await expect(f.locator('.papilot-source-diff[data-change="abstract"]')).toHaveCount(0);
  check('command-only edit stays a source block with its reason stated');

  const titleRow = title.locator('xpath=ancestor::div[contains(concat(" ",normalize-space(@class)," ")," papilot-rev-row ")]');
  const inlineGeometry = await f.locator('body').evaluate(doc => {
    const row = doc.querySelector('h1').closest('.papilot-rev-row');
    const controls = row.querySelector('.papilot-rev-controls').getBoundingClientRect();
    const body = row.querySelector('.papilot-rev-body').getBoundingClientRect();
    const boxes = row.querySelector('.papilot-rev-boxes');
    const boxRect = boxes.getBoundingClientRect();
    return { ordered: controls.right <= body.left + 1 && body.right <= boxRect.left + 1,
      overflow: doc.ownerDocument.documentElement.scrollWidth - doc.ownerDocument.documentElement.clientWidth,
      overflowY: getComputedStyle(boxes).overflowY, maxHeight: boxes.style.maxHeight };
  });
  assert.equal(inlineGeometry.ordered, true);
  assert.equal(inlineGeometry.overflow, 0);
  assert.equal(inlineGeometry.overflowY, 'auto');
  assert.match(inlineGeometry.maxHeight, /^\d+px$/);
  await screenshot(page, 'desktop-all-markup-inline');

  await setMode(page, 'Balloons');
  await expect(titleRow.locator('.papilot-rev-body .papilot-rev-del')).toHaveCount(0);
  await expect(titleRow.locator('.papilot-rev-boxes .papilot-rev-balloon')).not.toHaveCount(0);
  await screenshot(page, 'desktop-all-markup-balloons');
  await setMode(page, 'Inline');

  await setMode(page, 'Simple Markup');
  await expect(bar.locator('.html-revision-layout')).toHaveCount(0);
  await expect(f.locator('.papilot-rev-ins')).toHaveCount(0);
  await expect(f.locator('.papilot-rev-indicator')).toHaveCount(4);
  await screenshot(page, 'desktop-simple-markup');
  await f.locator(titleId).locator('xpath=ancestor::div[contains(concat(" ",normalize-space(@class)," ")," papilot-rev-row ")]').locator('.papilot-rev-indicator').click();
  await expect(title.locator('.papilot-rev-ins')).not.toHaveCount(0);
  await expect(bar.locator('.html-revision-layout')).toHaveCount(0);
  await screenshot(page, 'desktop-simple-expanded');
  await title.locator('xpath=ancestor::div[contains(concat(" ",normalize-space(@class)," ")," papilot-rev-row ")]').locator('.papilot-rev-collapse').click();
  await expect(title.locator('.papilot-rev-ins')).toHaveCount(0);
  check('Simple Markup shows red indicators, expands one line and hides the layout switch');

  await setMode(page, 'Original');
  await expect(f.locator('.papilot-rev-ins')).toHaveCount(0);
  await expect(f.locator('.papilot-rev-del')).toHaveCount(0);
  assert.equal(await passage(title, 'final'), oldTitle);
  assert.ok((await abstract.innerText()).includes('0.21∘'));
  await expect(included).toHaveClass(/papilot-rev-hidden/);
  await screenshot(page, 'desktop-original');
  check('Original restores the before prose and hides the added paragraph');

  await setMode(page, 'Side-by-side');
  await expect(bar.locator('.html-revision-sideby')).toContainText('Before');
  await expect(bar.locator('.html-revision-sideby')).toContainText('After');
  await expect(bar.locator('.html-revision-layout')).toHaveCount(0);
  const titleSide = rowOf(f, titleId);
  await expect(titleSide.locator('.papilot-compare-before')).toContainText(oldTitle);
  await expect(titleSide.locator('.papilot-compare-after .papilot-rev-ins')).not.toHaveCount(0);
  assert.equal(await cellText(titleSide.locator('.papilot-compare-before')), oldTitle);
  assert.equal(await cellText(titleSide.locator('.papilot-compare-after')), newTitle);
  await expect(titleSide.locator('.papilot-rev-item')).toHaveCount(1);
  const abstractSide = rowOf(f, '[data-papilot-file="manuscript/zh/Manuscript_ZH.tex"][data-papilot-lines="38-38"]');
  await expect(abstractSide.locator('.papilot-compare-before')).toContainText(oldAbstract);
  await expect(abstractSide.locator('.papilot-compare-after .papilot-rev-ins')).not.toHaveCount(0);
  const includedSide = rowOf(f, '[data-papilot-file="sections/introduction.tex"][data-papilot-lines="1-1"]');
  await expect(includedSide.locator('.papilot-compare-before .papilot-rev-empty')).toHaveCount(1);
  await expect(includedSide.locator('.papilot-compare-after .papilot-rev-ins')).toHaveText(includedText);
  const geometry = await f.locator('body').evaluate(doc => {
    const row = doc.querySelector('.papilot-compare-row.papilot-changed-row');
    const controls = row.querySelector('.papilot-rev-controls').getBoundingClientRect();
    const before = row.querySelector('.papilot-compare-before').getBoundingClientRect();
    const after = row.querySelector('.papilot-compare-after').getBoundingClientRect();
    const boxes = row.querySelector('.papilot-rev-boxes');
    const boxRect = boxes.getBoundingClientRect();
    return { controlsRight: controls.right, beforeLeft: before.left, beforeRight: before.right, afterLeft: after.left, boxesLeft: boxRect.left,
      boxesRight: boxRect.right, afterRight: after.right, viewport: window.innerWidth,
      scrollWidth: doc.ownerDocument.documentElement.scrollWidth, maxHeight: boxes.style.maxHeight };
  });
  assert.ok(geometry.controlsRight <= geometry.beforeLeft + 1, 'controls sit left of before column: ' + JSON.stringify(geometry));
  assert.ok(geometry.beforeRight <= geometry.afterLeft + 1, 'before and after columns do not overlap: ' + JSON.stringify(geometry));
  assert.ok(geometry.afterRight <= geometry.boxesLeft + 1, 'annotation boxes sit right of after column: ' + JSON.stringify(geometry));
  assert.ok(geometry.boxesRight <= geometry.viewport + 1, 'boxes stay inside viewport: ' + JSON.stringify(geometry));
  assert.ok(geometry.scrollWidth <= geometry.viewport + 1, 'no horizontal overflow: ' + JSON.stringify(geometry));
  assert.match(geometry.maxHeight, /^\d+px$/);
  await screenshot(page, 'desktop-side-by-side');
  check('Side-by-side keeps before/after rows with controls left and boxes right');

  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(modeButton(page, 'HTML comparison')).toHaveAttribute('aria-pressed', 'true');
  await waitForCompare(page);
  await expect(bar.locator('.html-revision-mode')).toHaveCount(4);
  await expect(bar.locator('.html-revision-mode[aria-pressed="true"]')).toHaveText('Side-by-side');
  await expect(frame(page).locator('.papilot-source-diff')).toHaveCount(1);
  await expect(frame(page).locator('.papilot-source-diff-group .papilot-source-diff-toggle').first()).toHaveAttribute('aria-expanded', 'true');
  check('chosen display and source visibility persist across reload');
};

try {
  browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
  resetFixture();
  const desktop = await newContext({ viewport: { width: 1440, height: 900 } });
  const page = await desktop.newPage();
  page.on('pageerror', error => report.errors.push(error.message));
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await openManuscript(page);
  await modeButton(page, 'HTML comparison').click();
  await expect(modeButton(page, 'HTML comparison')).toHaveAttribute('aria-pressed', 'true');
  await verify(page);
  await desktop.close();

  resetFixture();
  const phone = await newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const phonePage = await phone.newPage();
  phonePage.on('pageerror', error => report.errors.push(error.message));
  await phonePage.goto(origin, { waitUntil: 'domcontentloaded' });
  await openManuscript(phonePage);
  await modeButton(phonePage, 'HTML comparison').click();
  await expect(modeButton(phonePage, 'HTML comparison')).toHaveAttribute('aria-pressed', 'true');
  await waitForCompare(phonePage);
  const pbar = revisionBar(phonePage);
  const pf = frame(phonePage);
  const assertPhoneNoOverflow = async label => {
    const overflow = await phonePage.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 1, `${label}: phone horizontal overflow ${overflow}`);
  };
  await expect(pbar).toHaveAttribute('data-compact', 'true');
  await expect(pbar.locator('.html-revision-summary')).toBeVisible();
  await expect(pbar.locator('.html-revision-mode')).toHaveCount(0);
  await screenshot(phonePage, 'phone-all-markup-inline');
  await assertPhoneNoOverflow('phone all markup inline');
  await pbar.getByRole('button', { name: 'Revision options', exact: true }).click();
  await expect(pbar.locator('.html-revision-mode')).toHaveCount(4);
  const pTitle = pf.locator('h1[data-papilot-file="manuscript/zh/Manuscript_ZH.tex"][data-papilot-lines="29-29"]');
  await pbar.getByRole('button', { name: 'Balloons', exact: true }).click();
  await expect(pbar.getByRole('button', { name: 'Balloons', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await screenshot(phonePage, 'phone-all-markup-balloons');
  await assertPhoneNoOverflow('phone all markup balloons');
  await pbar.getByRole('button', { name: 'Inline', exact: true }).click();
  await pbar.getByRole('button', { name: 'Simple Markup', exact: true }).click();
  await expect(pbar.getByRole('button', { name: 'Simple Markup', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(pbar.locator('.html-revision-layout')).toHaveCount(0);
  await screenshot(phonePage, 'phone-simple-markup');
  await assertPhoneNoOverflow('phone simple markup');
  await pTitle.locator('xpath=ancestor::div[contains(concat(" ",normalize-space(@class)," ")," papilot-simple-row ")]').locator('.papilot-rev-indicator').click();
  await expect(pTitle.locator('.papilot-rev-ins')).not.toHaveCount(0);
  await screenshot(phonePage, 'phone-simple-expanded');
  await pTitle.locator('xpath=ancestor::div[contains(concat(" ",normalize-space(@class)," ")," papilot-rev-row ")]').locator('.papilot-rev-collapse').click();
  await pbar.getByRole('button', { name: 'Original', exact: true }).click();
  await expect(pbar.getByRole('button', { name: 'Original', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await screenshot(phonePage, 'phone-original');
  await assertPhoneNoOverflow('phone original');
  await pbar.getByRole('button', { name: 'Side-by-side', exact: true }).click();
  await expect(pbar.getByRole('button', { name: 'Side-by-side', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await screenshot(phonePage, 'phone-side-by-side');
  await assertPhoneNoOverflow('phone side-by-side');
  await phone.close();

  assert.deepEqual(report.errors, [], 'no page errors');
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.log('HTML_REVISIONS_102_OK', report.checks.length, 'checks');
} catch (error) {
  report.errors.push(String(error?.stack || error));
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
  console.error('HTML_REVISIONS_102_FAILED', error);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => {});
  await server.close();
}
