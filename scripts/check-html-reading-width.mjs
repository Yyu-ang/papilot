// Headless regression for the shared HTML reading width: built workspace,
// deterministic API fixtures, no compiler, installed app, native window or
// user data. Screenshots are written to test-results/html-reading-width/.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';
import { readyRequirements } from './required-tools-fixture.mjs';

fs.mkdirSync('test-results/html-reading-width', { recursive: true });
const output = path.resolve('test-results/html-reading-width');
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
const note = { id: 'note-1', projectId: 'paper', key: 'pdf-1', page: 0, rect: [0, 0, 1, 0.001], rects: [[0, 0, 1, 0.001]],
  comment: 'Clarify this passage.', quote: 'representative paragraph', source: { file: 'main.tex', lines: [10, 12] }, createdAt: 1 };
const manuscript = {
  annotations: [note],
  git: { branch: 'main', upstream: null, ahead: 0, behind: 0, head: { hash: 'abc1234', subject: 'Initial', date: 1 }, files: [] },
  build: { status: 'ready', key: 'pdf-1', current: true, document: 'main.tex', tree: 'tree-1', builtAt: 1, pages: [[612, 792]] },
  document: 'main.tex',
};
const pdfFixture = fs.readFileSync('tests/fixtures/outline.pdf');
const wordsFixture = JSON.parse(fs.readFileSync('tests/fixtures/outline-words.json', 'utf8'));

const prose = 'The quick brown fox jumps over the lazy dog while the reader follows each sentence across the column. ';
const paragraphs = Array.from({ length: 16 }, (_, index) => {
  const lines = index === 0 ? [10, 12] : index === 1 ? [14, 18] : [30 + index * 4, 32 + index * 4];
  const text = index === 0
    ? 'This representative paragraph anchors a note and keeps its DOM node while the width changes.'
    : index === 1
      ? 'The second paragraph is part of the comparison fixture and receives an inline change block.'
      : `${prose.repeat(index % 3 === 0 ? 3 : 2)} Paragraph ${index + 1} continues the reading fixture.`;
  return `<p class="ltx_p" data-papilot-file="main.tex" data-papilot-lines="${lines[0]}-${lines[1]}" data-papilot-kind="paragraph">${text}</p>`;
});
const wideMath = Array.from({ length: 32 }, (_, index) => `<mi>x</mi><mo>+</mo><mi>y</mi>${index < 31 ? '<mo>+</mo>' : ''}`).join('');
const tableCells = Array.from({ length: 14 }, (_, index) => `<th>Column ${index + 1}</th>`).join('');
const tableValues = Array.from({ length: 14 }, (_, index) => `<td>Measured value ${index + 1}</td>`).join('');
// A \resizebox table/figure as latexml-oxide emits it: the outer box
// reserves the TeX-measured size, the inner content is absolutely
// positioned and scaled. The fixture carries the converter's own rules
// for that shape, since no LaTeXML.css is served here.
const transformedCss = `<style>
.ltx_inline-block{display:inline-block}
.ltx_transformed_outer{position:relative;overflow:visible}
.ltx_transformed_inner{display:block;position:absolute;bottom:0;left:0}
:where([style*="--ltx-box-width:"]){width:var(--ltx-box-width)!important}
:where([style*="--ltx-box-height:"][style*="--ltx-box-depth:"]){height:calc(var(--ltx-box-height) + var(--ltx-box-depth))!important}
.ltx_table,.ltx_figure{display:flex;flex-direction:column;align-items:center;margin:.5em;text-align:center}
.ltx_td,.ltx_th{white-space:nowrap}
</style>`;
const resizedRows = Array.from({ length: 8 }, (_, index) =>
  `<tr>${Array.from({ length: 10 }, (_, column) => `<td><span style="font-size:80%">Value ${index + 1}-${column + 1}</span></td>`).join('')}</tr>`).join('');
const resizedTable = `<figure class="ltx_table" id="resized-table"><figcaption class="ltx_caption">Table 1: Specimen parameters</figcaption>
<div class="ltx_inline-block ltx_align_center ltx_transformed_outer" style="--ltx-box-width:390.0pt;--ltx-box-height:37.6pt;--ltx-box-depth:34.2pt;"><span class="ltx_transformed_inner" style="transform:translate(-40.4pt,7.4pt) scale(0.828,0.828);">
<table class="ltx_tabular"><tbody>${resizedRows}</tbody></table></span></div></figure>`;
const resizedFigure = `<figure class="ltx_figure" id="resized-figure">
<div class="ltx_inline-block ltx_align_center ltx_transformed_outer" style="--ltx-box-width:312.0pt;--ltx-box-height:195.0pt;--ltx-box-depth:0.0pt;"><span class="ltx_transformed_inner" style="transform:translate(-44.7pt,28.0pt) scale(0.777,0.777);">
<img class="ltx_graphics" style="width:40.150em;height:25.094em;aspect-ratio:400/250;" width="400" height="250" alt="Resized figure"
 src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='400' height='250'%3E%3Crect width='400' height='250' fill='%232563eb'/%3E%3C/svg%3E"></span></div>
<figcaption class="ltx_caption">Figure 1: Loading setup</figcaption></figure>`;
const htmlDocument = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Example paper</title>${transformedCss}</head><body>
<article class="ltx_document">
<h1 class="ltx_title">A Representative Paper</h1>
<h2>1 Introduction</h2>
${paragraphs.join('\n')}
<div class="ltx_equation" data-papilot-file="main.tex" data-papilot-lines="106-108" data-papilot-kind="equation"><math display="block"><mrow>${wideMath}</mrow></math></div>
<table style="min-width:1800px"><thead><tr>${tableCells}</tr></thead><tbody><tr>${tableValues}</tr></tbody></table>
<p class="ltx_p" id="before-resized">The paragraph before the resized table and figure must stay clear of both.</p>
${resizedTable}
<p class="ltx_p" id="between-resized">The paragraph between the resized table and figure must stay clear of both.</p>
${resizedFigure}
<p class="ltx_p" id="after-resized">The paragraph after the resized figure must stay clear of it.</p>
<p class="ltx_p" data-papilot-file="main.tex" data-papilot-lines="110-112" data-papilot-kind="paragraph">Long reference: https://example.org/a/very/long/unbroken/path/that/should/wrap/inside/the/column/without/page/overflow</p>
</article></body></html>`;

let htmlState;
let htmlGate;
let contentRequests;
let stateRequests;
let changesError;
let changesState;
const decideRequests = [];
const retryRequests = [];

function resetFixture() {
  htmlState = { status: 'ready', key: 'html-1', builtAt: 1, document: 'main.tex' };
  htmlGate = null;
  changesError = null;
  changesState = { decisionLock: null, units: [
    { id: 'change-1', signature: 'sig-1', file: 'main.tex', status: 'modified', kind: 'text', wholeFile: false,
      lines: [10, 12], oldLines: [10, 12], before: 'old wording', after: 'new wording', truncated: false, decision: 'pending' },
    { id: 'change-2', signature: 'sig-2', file: 'main.tex', status: 'modified', kind: 'text', wholeFile: false,
      lines: [14, 18], oldLines: [14, 18], before: 'previous second paragraph', after: 'revised second paragraph', truncated: false, decision: 'pending' },
  ] };
  contentRequests = 0;
  stateRequests = 0;
  decideRequests.length = 0;
  retryRequests.length = 0;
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
  if (pathname.endsWith('/manuscript/html')) {
    stateRequests++;
    retryRequests.push(url.searchParams.get('retry') === '1');
    if (htmlGate) await htmlGate.promise;
    return json(htmlState);
  }
  if (pathname.endsWith('/manuscript/html/content')) {
    contentRequests++;
    return route.fulfill({ contentType: 'text/html; charset=utf-8', headers: { 'X-Papilot-Anchors': '1' }, body: htmlDocument });
  }
  if (pathname.endsWith('/manuscript/html/asset')) return route.fulfill({ contentType: 'text/css; charset=utf-8', body: '' });
  if (pathname.endsWith('/manuscript/html/changes')) {
    if (changesError) return route.fulfill({ status: 500, json: { error: changesError } });
    return json(changesState);
  }
  if (pathname.endsWith('/manuscript/html/changes/decide')) {
    const body = request.postDataJSON();
    decideRequests.push(body);
    const chosen = new Set(Array.isArray(body?.changes) ? body.changes : []);
    changesState = { ...changesState, units: changesState.units.flatMap(card => {
      if (!chosen.has(`${card.id}:${card.signature}`)) return [card];
      if (body.action === 'accept') return [{ ...card, decision: 'accepted' }];
      if (body.action === 'unstage') return [{ ...card, decision: 'pending' }];
      if (body.action === 'reject') return [];
      return [card];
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
const htmlFrame = page => {
  const frame = page.frames().find(item => item.url().includes('/manuscript/html/content'));
  assert.ok(frame, 'the HTML content frame is loaded');
  return frame;
};
const waitForHtml = async page => {
  await expect(page.locator('.html-reading-frame')).toBeVisible();
  await expect(page.frameLocator('.html-reading-frame').locator('#papilot-reading-style')).toHaveCount(1);
  await expect(page.frameLocator('.html-reading-frame').locator('body .ltx_p').first()).toBeVisible();
  await expect(page.locator('.html-reading-width-handle.left')).toBeVisible();
  await expect.poll(async () => (await frameMetrics(page)).ready).toBe(true);
  await expect.poll(async () => (await handleGeometry(page)).synced).toBe(true);
};
const frameMetrics = async page => {
  const frame = page.frames().find(item => item.url().includes('/manuscript/html/content'));
  if (!frame) return { ready: false };
  return frame.evaluate(() => {
    const body = document.body;
    if (!body) return { ready: false };
    const rect = body.getBoundingClientRect();
    const root = document.documentElement;
    const tableBox = document.querySelector('.papilot-scroll');
    const equation = document.querySelector('.ltx_equation');
    // A resized table/figure must sit in its own block: its visual box
    // (the table or image itself, not just the reserved outer box) may
    // not cross the paragraphs around it, and the image keeps its ratio.
    const boxOf = selector => {
      const element = document.querySelector(selector);
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right,
        width: rect.width, height: rect.height };
    };
    const edgesReachable = box => {
      const cells = box?.querySelectorAll('tr:first-child > *');
      if (!cells?.length) return false;
      const saved = box.scrollLeft;
      box.scrollLeft = 0;
      const left = cells[0].getBoundingClientRect().left;
      box.scrollLeft = box.scrollWidth;
      const right = cells[cells.length - 1].getBoundingClientRect().right;
      box.scrollLeft = saved;
      const bounds = box.getBoundingClientRect();
      return left >= bounds.left - 1 && right <= bounds.right + 1;
    };
    const resized = {
      edges: edgesReachable(tableBox) && edgesReachable(document.querySelector('#resized-table .papilot-scroll')),
      naturalWidth: document.querySelector('#resized-figure img')?.naturalWidth,
      before: boxOf('#before-resized'), tableFigure: boxOf('#resized-table'),
      table: boxOf('#resized-table table'), caption: boxOf('#resized-table figcaption'),
      between: boxOf('#between-resized'), figure: boxOf('#resized-figure'),
      image: boxOf('#resized-figure img'), after: boxOf('#after-resized'),
      tableScrolls: (() => { const box = document.querySelector('#resized-table .papilot-scroll');
        return Boolean(box && box.scrollWidth > box.clientWidth); })(),
    };
    const mark = document.querySelector('mark.papilot-note');
    const diff = document.querySelector('.papilot-rev-item');
    return {
      ready: true,
      bodyWidth: rect.width,
      bodyLeft: rect.left,
      bodyRight: rect.right,
      clientWidth: root.clientWidth,
      scrollWidth: root.scrollWidth,
      column: root.style.getPropertyValue('--papilot-column'),
      rootFontSize: parseFloat(getComputedStyle(root).fontSize),
      markCount: document.querySelectorAll('mark.papilot-note').length,
      revCount: document.querySelectorAll('.papilot-rev-item').length,
      tableScrolls: Boolean(tableBox && tableBox.scrollWidth > tableBox.clientWidth && getComputedStyle(tableBox).overflowX === 'auto'),
      resized,
      equationOverflowX: equation ? getComputedStyle(equation).overflowX : '',
      markSame: Boolean(window.__papilotMark && mark === window.__papilotMark && mark.isConnected),
      diffSame: Boolean(window.__papilotDiff && diff === window.__papilotDiff && diff.isConnected),
    };
  });
};
const handleGeometry = async page => page.evaluate(() => {
  const iframe = document.querySelector('.html-reading-frame');
  const left = document.querySelector('.html-reading-width-handle.left');
  const right = document.querySelector('.html-reading-width-handle.right');
  if (!iframe || !left || !right || !iframe.contentDocument?.body) return { synced: false };
  const frameRect = iframe.getBoundingClientRect();
  const bodyRect = iframe.contentDocument.body.getBoundingClientRect();
  const leftRect = left.getBoundingClientRect();
  const rightRect = right.getBoundingClientRect();
  const style = getComputedStyle(left);
  return {
    synced: true,
    leftCenter: leftRect.left + leftRect.width / 2 - frameRect.left,
    rightCenter: rightRect.left + rightRect.width / 2 - frameRect.left,
    leftBox: { x: leftRect.x, y: leftRect.y, width: leftRect.width, height: leftRect.height },
    rightBox: { x: rightRect.x, y: rightRect.y, width: rightRect.width, height: rightRect.height },
    bodyLeft: bodyRect.left,
    bodyRight: bodyRect.right,
    frameHeight: frameRect.height,
    frameWidth: frameRect.width,
    insideStage: leftRect.left >= frameRect.left - 0.5 && rightRect.right <= frameRect.right + 0.5,
    touchAction: style.touchAction,
    userSelect: style.userSelect,
  };
});
const widthFromStorage = page => page.evaluate(() => localStorage.getItem('papilot:html-reading-width'));
const assertNoPageOverflow = async (page, label) => {
  const overflow = await page.evaluate(() => ({
    root: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    body: document.body.scrollWidth - document.body.clientWidth,
  }));
  assert.ok(overflow.root <= 1, `${label}: page-level horizontal overflow ${JSON.stringify(overflow)}`);
};
const assertHtmlLayout = async (page, label) => {
  const metrics = await frameMetrics(page);
  assert.ok(metrics.ready, `${label}: frame metrics ready`);
  assert.ok(metrics.scrollWidth <= metrics.clientWidth + 1, `${label}: HTML document overflows horizontally (${metrics.scrollWidth} > ${metrics.clientWidth})`);
  assert.ok(metrics.tableScrolls, `${label}: wide table scrolls inside its own box`);
  assert.ok(['auto', 'scroll'].includes(metrics.equationOverflowX), `${label}: wide equation scrolls horizontally (${metrics.equationOverflowX})`);
  const resized = metrics.resized;
  assert.ok(resized.table && resized.image, `${label}: resized table and figure render`);
  assert.ok(resized.edges, `${label}: first and last columns are reachable`);
  assert.ok(resized.naturalWidth > 0, `${label}: the SVG image decodes`);
  if (resized.table.width > metrics.clientWidth + 1)
    assert.ok(resized.tableScrolls, `${label}: oversized resized table scrolls`);
  assert.ok(resized.table.top >= resized.before.bottom - 1 && resized.caption.top >= resized.before.bottom - 1,
    `${label}: resized table does not overlap the paragraph before it (${JSON.stringify(resized)})`);
  assert.ok(resized.table.bottom <= resized.between.top + 1,
    `${label}: resized table does not overlap the paragraph after it (${JSON.stringify(resized)})`);
  assert.ok(resized.image.top >= resized.between.bottom - 1 && resized.image.bottom <= resized.after.top + 1,
    `${label}: resized figure does not overlap its neighbouring paragraphs (${JSON.stringify(resized)})`);
  assert.ok(resized.image.left >= -1 && resized.image.right <= metrics.clientWidth + 1,
    `${label}: resized figure stays inside the column (${JSON.stringify(resized.image)})`);
  assert.ok(Math.abs(resized.image.width / resized.image.height - 400 / 250) < 0.02,
    `${label}: resized figure keeps its aspect ratio (${resized.image.width}x${resized.image.height})`);
  const geometry = await handleGeometry(page);
  const edgeCenter = (edge, width) => Math.min(Math.max(edge, width / 2), geometry.frameWidth - width / 2);
  assert.ok(Math.abs(geometry.leftCenter - edgeCenter(metrics.bodyLeft, geometry.leftBox.width)) <= 1.5, `${label}: left handle ${geometry.leftCenter} on text edge ${metrics.bodyLeft}`);
  assert.ok(Math.abs(geometry.rightCenter - edgeCenter(metrics.bodyRight, geometry.rightBox.width)) <= 1.5, `${label}: right handle ${geometry.rightCenter} on text edge ${metrics.bodyRight}`);
  assert.ok(geometry.leftBox.height < geometry.frameHeight * 0.5, `${label}: handle is a short grip, not a full-height overlay`);
  assert.ok(geometry.insideStage, `${label}: handles stay inside the stage`);
  return { metrics, geometry };
};
const expectBodyWidth = async (page, width, label) => {
  await expect.poll(async () => {
    const metrics = await frameMetrics(page);
    if (!metrics.ready) return false;
    const expected = width === 'full' ? metrics.clientWidth : Math.min(width * metrics.rootFontSize, metrics.clientWidth);
    return Math.abs(metrics.bodyWidth - expected) <= 1.5;
  }, { message: `${label}: body width matches ${width}` }).toBe(true);
};
const openReadingSettings = async page => {
  const settingsButton = page.getByRole('button', { name: 'Settings', exact: true });
  if (!(await settingsButton.isVisible())) {
    const showSidebar = page.getByRole('button', { name: 'Show task list', exact: true });
    if (await showSidebar.isVisible()) await showSidebar.click();
    await expect(settingsButton).toBeVisible();
  }
  await settingsButton.click();
  const dialog = page.locator('.settings-dialog');
  await expect(dialog).toBeVisible();
  await dialog.locator('[data-settings-page="reading"]').click();
  await expect(page.locator('.settings-content-reading')).toBeVisible();
  return dialog;
};
const closeSettings = async (page, dialog) => {
  await dialog.locator('.modal-close').click();
  await expect(dialog).toHaveCount(0);
};
const settingsOverflow = page => page.locator('.settings-content').evaluate(root => {
  const issues = [root, ...root.querySelectorAll('*')].filter(element => {
    const box = element.getBoundingClientRect(), style = getComputedStyle(element);
    if (!box.width || !box.height || style.visibility === 'hidden' || style.display === 'inline' || style.overflowX !== 'visible' || element.scrollWidth <= element.clientWidth + 2) return false;
    return true;
  }).map(element => ({ element: String(element.className || element.tagName), width: element.clientWidth, scroll: element.scrollWidth }));
  if (root.scrollWidth > root.clientWidth + 2) issues.push({ element: 'settings-content', width: root.clientWidth, scroll: root.scrollWidth });
  return issues;
});

async function selectionReloadFlow() {
  resetFixture();
  const context = await newContext({ viewport: { width: 1440, height: 900 }, hasTouch: true });
  try {
    const page = await context.newPage();
    page.on('pageerror', error => report.errors.push(error.message));
    await page.goto(origin);
    await openManuscript(page);
    await switchMode(page, 'HTML');
    await waitForHtml(page);
    const frame = htmlFrame(page);
    const offer = page.locator('.html-reading-offer');
    const select = async () => {
      await frame.locator('p.ltx_p').nth(2).evaluate(p => {
        p.scrollIntoView({ block: 'center' });
        const range = document.createRange();
        range.selectNodeContents(p);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      });
      await expect(offer).toBeVisible();
      await expect(frame.locator('html')).toHaveClass(/papilot-selection-actions/);
    };
    await select();
    // The same key can load a new document. Its selection belongs to the old one.
    await frame.goto(frame.url());
    await waitForHtml(page);
    await expect(offer).toHaveCount(0);
    await select();
    const box = await offer.boundingBox();
    const frameBox = await page.locator('.html-reading-frame').boundingBox();
    await frame.evaluate(({ x, y }) => {
      const link = document.createElement('a');
      link.id = 'overlapping-link';
      link.href = '#resized-figure';
      link.textContent = 'Figure';
      Object.assign(link.style, { position: 'fixed', left: x + 'px', top: y + 'px', width: '120px', height: '50px' });
      document.body.append(link);
    }, { x: box.x - frameBox.x, y: box.y - frameBox.y });
    const link = frame.locator('#overlapping-link');
    await expect(link).toHaveCSS('pointer-events', 'none');
    const target = { x: box.x + 2, y: box.y + box.height / 2 };
    const area = await link.boundingBox();
    assert.ok(target.x >= area.x && target.x < area.x + area.width && target.y >= area.y && target.y < area.y + area.height);
    const figure = frame.locator('#resized-figure');
    await expect(figure).not.toBeInViewport();
    await page.touchscreen.tap(target.x, target.y);
    await expect(page.locator('.html-reading-scrim')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.html-reading-scrim')).toBeHidden();
    await expect(link).toHaveCSS('pointer-events', 'auto');
    await expect(figure).not.toBeInViewport();
    await link.focus();
    await page.keyboard.press('Enter');
    await expect(figure).toBeInViewport();
    check('same-key reload clears selection and touch actions yield to links after dismissal');
  } finally { await context.close(); }
}

async function desktopFlow() {
  resetFixture();
  const context = await newContext({ viewport: { width: 2048, height: 1100 } });
  const page = await context.newPage();
  page.on('pageerror', error => report.errors.push(error.message));
  try {
    let release;
    htmlGate = { promise: new Promise(resolve => { release = resolve; }) };
    await page.goto(origin);
    await openManuscript(page);
    await switchMode(page, 'HTML');
    await expect(page.locator('.review-placeholder [role="status"]')).toHaveText('Preparing the HTML reading view…');
    await screenshot(page, 'desktop-loading');
    check('desktop HTML loading placeholder', `state requests ${stateRequests}`);
    release();
    htmlGate = null;
    await waitForHtml(page);
    // A browser taking over a touch scroll cancels the pointer without a pointerup.
    await page.locator('button[aria-label="Hand"]:visible').first().click();
    const hand = await htmlFrame(page).evaluate(() => {
      const body = document.body;
      const pointer = type => body.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'touch' }));
      pointer('pointerdown');
      const started = body.classList.contains('papilot-hand');
      pointer('pointercancel');
      return [started, body.classList.contains('papilot-hand')];
    });
    assert.deepEqual(hand, [true, false], 'touch cancellation releases the hand tool');
    await page.locator('button[aria-label="Select"]:visible').first().click();
    await expectBodyWidth(page, 44, 'default narrow');
    let layout = await assertHtmlLayout(page, 'desktop default');
    assert.equal(layout.metrics.markCount, 1, 'the annotation renders as a word mark');
    assert.equal(layout.metrics.column, '44rem');
    await assertNoPageOverflow(page, 'desktop default');
    await expect(modeButton(page, 'PDF')).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('.pdf-toolbar button[aria-label="Fit width"]')).toHaveAttribute('aria-pressed', 'false');
    await screenshot(page, 'desktop-html-default-light');
    check('desktop default HTML layout', `body ${layout.metrics.bodyWidth.toFixed(1)}px, handles on column edges`);

    const dialog = await openReadingSettings(page);
    await expect(dialog.locator('.reading-width-preset[aria-pressed="true"]')).toHaveText('Narrow');
    await expect(dialog.locator('.reading-width-control output')).toHaveText('44 rem');
    await expect(dialog.locator('.reading-width-range')).toHaveValue('44');
    assert.deepEqual(await settingsOverflow(page), [], 'desktop reading settings do not overflow');
    await screenshot(page, 'desktop-settings-reading-light');

    await dialog.getByRole('button', { name: 'Balanced', exact: true }).click();
    await expectBodyWidth(page, 64, 'balanced preset');
    await expect(dialog.locator('.reading-width-control output')).toHaveText('64 rem');
    await expect(dialog.locator('.reading-width-range')).toHaveValue('64');
    await expectBodyWidth(page, 64, 'balanced preset');
    assert.equal(await widthFromStorage(page), '64');

    await dialog.getByRole('button', { name: 'Full width', exact: true }).click();
    await expectBodyWidth(page, 'full', 'full preset');
    await expect(dialog.locator('.reading-width-control output')).toHaveText('Full width');
    await expect(dialog.locator('.reading-width-range')).toHaveValue('121');
    await expect(page.locator('.pdf-toolbar button[aria-label="Fit width"]')).toHaveAttribute('aria-pressed', 'true');

    const range = dialog.locator('.reading-width-range');
    const slider = await range.boundingBox();
    assert.ok(slider);
    await page.mouse.click(slider.x + slider.width / 2, slider.y + slider.height / 2);
    const custom = Number(await range.inputValue());
    assert.ok(custom >= 67 && custom <= 70, 'native slider midpoint');
    await expectBodyWidth(page, custom, 'slider pointer input');
    const peer = await context.newPage();
    try {
      await peer.goto(origin);
      await expect.poll(() => widthFromStorage(peer)).toBe(String(custom));
      await peer.evaluate(() => localStorage.setItem('papilot:html-reading-width', '53'));
      await expectBodyWidth(page, 53, 'width change from another tab');
      await expect(range).toHaveValue('53');
    } finally {
      await peer.close();
    }
    check('slider and storage events', 'mouse input and second tab');
    await range.focus();
    await page.keyboard.press('Home');
    await expectBodyWidth(page, 16, 'slider minimum');
    await expect(range).toHaveAttribute('aria-valuetext', '16 rem');
    await page.keyboard.press('ArrowRight');
    await expectBodyWidth(page, 17, 'slider keyboard step');
    await expect(dialog.locator('.reading-width-control output')).toHaveText('17 rem');
    await page.keyboard.press('End');
    await expectBodyWidth(page, 'full', 'slider maximum');
    await expect(range).toHaveAttribute('aria-valuetext', 'Full width');
    await dialog.getByRole('button', { name: 'Balanced', exact: true }).click();
    await expectBodyWidth(page, 64, 'balanced before closing settings');
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await screenshot(page, 'desktop-settings-reading-dark');
    await page.emulateMedia({ colorScheme: 'light' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await closeSettings(page, dialog);
    assert.ok(await htmlFrame(page).evaluate(() => {
      const mark = document.querySelector('mark.papilot-note');
      window.__papilotMark = mark;
      return Boolean(mark);
    }), 'word mark recorded for DOM identity checks');
    check('desktop presets, native range and settings layout', '44 / 64 / full / 16-17 rem');

    // Drag the right handle inward: preview stays live, no network requests or
    // annotation DOM replacement until the release commits the preference.
    const beforeDragRequests = contentRequests;
    const rightBox = (await handleGeometry(page)).rightBox;
    const dragY = rightBox.y + rightBox.height / 2;
    const dragStartX = rightBox.x + rightBox.width / 2;
    await page.mouse.move(dragStartX, dragY);
    await page.mouse.down();
    await page.mouse.move(dragStartX - 40, dragY, { steps: 4 });
    await page.mouse.move(dragStartX - 120, dragY, { steps: 8 });
    await expect.poll(async () => {
      const metrics = await frameMetrics(page);
      return Math.abs(metrics.bodyWidth - 49 * 16) <= 1.5;
    }, { message: 'drag preview reaches 49rem before release' }).toBe(true);
    assert.equal(await widthFromStorage(page), '64', 'preference is not persisted mid-drag');
    assert.equal(contentRequests, beforeDragRequests, 'drag preview does not reload HTML');
    assert.equal(decideRequests.length, 0, 'drag preview does not touch change decisions');
    let dragging = await frameMetrics(page);
    assert.ok(dragging.markSame, 'annotation mark DOM node survives drag preview');
    let dragGeometry = await handleGeometry(page);
    assert.ok(Math.abs(dragGeometry.rightCenter - dragging.bodyRight) <= 1.5, 'right handle tracks the live text edge');
    await screenshot(page, 'desktop-dragging');
    await page.mouse.up();
    await expect.poll(() => widthFromStorage(page)).toBe('49');
    await expectBodyWidth(page, 49, 'right handle drag commit');
    await assertHtmlLayout(page, 'desktop right drag');
    dragging = await frameMetrics(page);
    assert.ok(dragging.markSame, 'annotation mark DOM node survives drag commit');
    assert.equal(contentRequests, beforeDragRequests, 'drag commit does not reload HTML');
    check('desktop right-handle drag', '64rem -> 49rem, live preview, one commit');

    const fit = page.locator('.pdf-toolbar button[aria-label="Fit width"]');
    await expect(fit).toBeVisible();
    await fit.click({ timeout: 4000 });
    await expect.poll(() => widthFromStorage(page)).toBe('full');
    await expect(fit).toHaveAttribute('aria-pressed', 'true');
    await expect(fit).toBeVisible();
    await fit.click({ timeout: 4000 });
    await expect.poll(() => widthFromStorage(page)).toBe('49');
    await expectBodyWidth(page, 49, 'restore custom width after fit');
    assert.equal(await widthFromStorage(page), '49');
    assert.ok((await frameMetrics(page)).markSame, 'toggling fit preserves annotation nodes');
    check('Fit width toggle', '49rem -> full -> 49rem');

    // The left handle widens symmetrically and commits the same preference.
    // The frame reflows before its ResizeObserver moves the grips after Fit.
    const leftGrip = page.locator('.html-reading-width-handle.left');
    await expect.poll(async () => {
      const g = await handleGeometry(page);
      return Math.abs(g.leftCenter - g.bodyLeft);
    }).toBeLessThanOrEqual(1.5);
    await leftGrip.hover();
    const leftBox = (await handleGeometry(page)).leftBox;
    const leftStartX = leftBox.x + leftBox.width / 2;
    const leftY = leftBox.y + leftBox.height / 2;
    await page.mouse.down();
    await page.mouse.move(leftStartX - 40, leftY, { steps: 6 });
    await page.mouse.up();
    await expect.poll(() => widthFromStorage(page)).toBe('54');
    await expectBodyWidth(page, 54, 'left handle drag commit');
    await assertHtmlLayout(page, 'desktop left drag');
    assert.ok((await frameMetrics(page)).markSame, 'annotation mark DOM node survives left drag');
    check('desktop left-handle drag', '49rem -> 54rem');

    const rightHandle = page.locator('.html-reading-width-handle.right');
    await rightHandle.focus();
    await page.keyboard.press('ArrowLeft');
    await expect.poll(() => widthFromStorage(page)).toBe('52');
    await expectBodyWidth(page, 52, 'keyboard arrow shrink');
    await expect(page.locator('.html-reading-width-handles [aria-live="polite"]')).toHaveText('Content width: 52 rem');
    await page.keyboard.press('Shift+ArrowLeft');
    await expect.poll(() => widthFromStorage(page)).toBe('44');
    await expectBodyWidth(page, 44, 'keyboard shift arrow shrink');
    await page.keyboard.press('Home');
    await expect.poll(() => widthFromStorage(page)).toBe('16');
    await expectBodyWidth(page, 16, 'keyboard Home');
    await expect(page.locator('.html-reading-width-handles [aria-live="polite"]')).toHaveText('Content width: 16 rem');
    await page.keyboard.press('End');
    await expect.poll(() => widthFromStorage(page)).toBe('full');
    await expectBodyWidth(page, 'full', 'keyboard End');
    await expect(page.locator('.html-reading-width-handles [aria-live="polite"]')).toHaveText('Content width: Full width');
    await expect(page.locator('.pdf-toolbar button[aria-label="Fit width"]')).toHaveAttribute('aria-pressed', 'true');
    await assertHtmlLayout(page, 'desktop keyboard full width');
    check('desktop handle keyboard controls', 'arrows, Shift, Home, End and live region');

    // Persist a known width, reload and confirm restoration in HTML mode.
    const dialogAgain = await openReadingSettings(page);
    await dialogAgain.getByRole('button', { name: 'Balanced', exact: true }).click();
    await closeSettings(page, dialogAgain);
    await expectBodyWidth(page, 64, 'balanced before reload');
    await page.waitForTimeout(600);
    await page.reload();
    await expect(modeButton(page, 'HTML')).toHaveAttribute('aria-pressed', 'true');
    await waitForHtml(page);
    await expectBodyWidth(page, 64, 'restored after reload');
    assert.equal(await widthFromStorage(page), '64');
    await assertHtmlLayout(page, 'desktop restored');
    await screenshot(page, 'desktop-html-restored-light');
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await screenshot(page, 'desktop-html-dark');
    await page.emulateMedia({ colorScheme: 'light' });
    check('desktop persistence and dark theme', '64rem restored after reload');

    // Switching to the PDF view leaves the reading preference untouched.
    await switchMode(page, 'PDF');
    await expect(page.locator('.manuscript canvas').first()).toBeVisible();
    assert.equal(await page.locator('.html-reading-width-handles').count(), 0, 'PDF view has no HTML width handles');
    assert.equal(await widthFromStorage(page), '64', 'PDF view does not change the HTML width preference');
    await switchMode(page, 'HTML');
    await waitForHtml(page);
    await expectBodyWidth(page, 64, 'HTML after PDF round trip');
    check('PDF view unchanged by HTML width preference');

    // HTML comparison shares the width and keeps its change workflow.
    await switchMode(page, 'HTML comparison');
    const bar = page.locator('.html-revision-bar');
    const cards = page.locator('.html-reading-revisions');
    await expect(bar).toBeVisible();
    await expectBodyWidth(page, 64, 'comparison mode shares width');
    await expect.poll(async () => (await frameMetrics(page)).revCount).toBe(2);
    let compareMetrics = await frameMetrics(page);
    assert.equal(compareMetrics.revCount, 2, 'comparison renders both inline revision groups');
    assert.equal(compareMetrics.markCount, 1, 'comparison keeps the word mark');
    await assertHtmlLayout(page, 'desktop comparison');
    await bar.locator('.html-revision-actions button[aria-expanded]').click();
    await expect(cards).toBeVisible();
    await screenshot(page, 'desktop-html-compare-light');
    await cards.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(cards).toHaveCount(0);
    await expect(bar).toBeVisible();
    await htmlFrame(page).evaluate(() => {
      window.__papilotMark = document.querySelector('mark.papilot-note');
      window.__papilotDiff = document.querySelector('.papilot-rev-item');
    });

    const compareRequests = contentRequests;
    const compareDecisions = decideRequests.length;
    const compareBox = (await handleGeometry(page)).rightBox;
    const compareY = compareBox.y + compareBox.height / 2;
    const compareX = compareBox.x + compareBox.width / 2;
    await page.mouse.move(compareX, compareY);
    await page.mouse.down();
    await page.mouse.move(compareX - 80, compareY, { steps: 8 });
    await expect.poll(async () => {
      const metrics = await frameMetrics(page);
      return Math.abs(metrics.bodyWidth - 54 * 16) <= 1.5;
    }, { message: 'comparison drag preview reaches 54rem' }).toBe(true);
    compareMetrics = await frameMetrics(page);
    assert.ok(compareMetrics.markSame && compareMetrics.diffSame, 'comparison marks and revision marks survive drag preview');
    assert.equal(contentRequests, compareRequests, 'comparison drag preview does not reload HTML');
    assert.equal(decideRequests.length, compareDecisions, 'comparison drag preview does not decide changes');
    await page.mouse.up();
    await expect.poll(() => widthFromStorage(page)).toBe('54');
    await expectBodyWidth(page, 54, 'comparison drag commit');
    compareMetrics = await frameMetrics(page);
    assert.ok(compareMetrics.markSame && compareMetrics.diffSame, 'comparison marks and revision marks survive drag commit');
    assert.equal(contentRequests, compareRequests, 'comparison drag commit does not reload HTML');
    assert.equal(decideRequests.length, compareDecisions, 'comparison drag commit does not decide changes');
    await assertHtmlLayout(page, 'desktop comparison after drag');
    await screenshot(page, 'desktop-html-compare-resized');
    check('desktop HTML comparison drag', 'shared width 64rem -> 54rem, DOM preserved');

    await bar.locator('.html-revision-actions button[aria-expanded]').click();
    await expect(cards).toBeVisible();
    await cards.locator('.html-reading-card').nth(0).getByRole('button', { name: 'Stage', exact: true }).click();
    await expect.poll(() => decideRequests.length).toBe(1);
    assert.deepEqual(decideRequests[0], { action: 'accept', changes: ['change-1:sig-1'] });
    await expect(cards.locator('.html-reading-card').nth(0)).toContainText('Staged');
    await cards.locator('.html-reading-card').nth(1).getByRole('button', { name: 'Revert', exact: true }).click();
    await expect.poll(() => decideRequests.length).toBe(2);
    assert.deepEqual(decideRequests[1], { action: 'reject', changes: ['change-2:sig-2'] });
    await expect(cards.locator('.html-reading-card')).toHaveCount(1);
    await expectBodyWidth(page, 54, 'width unchanged by decisions');
    await cards.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(cards).toHaveCount(0);
    await screenshot(page, 'desktop-html-compare-decided');
    check('desktop comparison accept/reject path', 'accept change-1, reject change-2');

    // Empty comparison state after a reload with the mode remembered.
    await page.waitForTimeout(600);
    changesState = { decisionLock: null, units: [] };
    await page.reload();
    await expect(modeButton(page, 'HTML comparison')).toHaveAttribute('aria-pressed', 'true');
    await waitForHtml(page);
    await expectBodyWidth(page, 54, 'comparison empty state keeps width');
    await expect(bar).toBeVisible();
    compareMetrics = await frameMetrics(page);
    assert.equal(compareMetrics.revCount, 0, 'empty comparison has no inline revision controls');
    await expect(cards).toHaveCount(0);
    await assertHtmlLayout(page, 'desktop comparison empty');
    await screenshot(page, 'desktop-html-compare-empty');
    check('desktop comparison empty state');

    // A failed change-list read shows an alert while the column stays readable.
    await switchMode(page, 'HTML');
    await waitForHtml(page);
    changesError = 'Could not read uncommitted changes for this fixture.';
    await switchMode(page, 'HTML comparison');
    await expect(page.locator('.html-reading-toast[role="alert"]')).toContainText(changesError);
    await expectBodyWidth(page, 54, 'comparison error keeps width');
    await assertHtmlLayout(page, 'desktop comparison error');
    await screenshot(page, 'desktop-html-compare-error');
    check('desktop comparison error state', 'alert shown, column remains usable');
  } finally {
    await context.close();
  }
}

async function pendingConversionFlow(revoked = false) {
  resetFixture();
  htmlState = { ...htmlState, status: 'building', stale: true };
  const context = await newContext({ viewport: { width: 1440, height: 900 } });
  let release, resume;
  const stalled = new Promise(resolve => { resume = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  try {
    const page = await context.newPage();
    let waits = 0;
    await page.route('**/manuscript/html?*', async route => {
      const url = new URL(route.request().url());
      if (!url.searchParams.has('wait')) {
        if (revoked && waits) await stalled;
        return route.fallback();
      }
      assert.equal(url.searchParams.get('document'), 'main.tex');
      waits++;
      await hold;
      if (revoked) return route.fulfill({ status: 403, json: { error: 'Paper access revoked' } });
      return route.fulfill({ json: { recheck: true } });
    });
    await page.goto(origin);
    await openManuscript(page);
    await switchMode(page, 'HTML');
    await expect.poll(() => waits).toBe(1);
    await expect(page.locator('.html-reading-banner')).toBeVisible();
    await expect(page.locator('.html-reading-frame')).toHaveAttribute('src', /key=html-1/);
    htmlState = { status: 'ready', key: 'html-2', document: 'main.tex' };
    release();
    if (revoked) {
      await expect(page.locator('.html-reading-frame')).toHaveCount(0);
      await expect(page.locator('.review-placeholder')).toContainText('Paper access revoked');
      check('denied HTML wait drops stale content without another state response');
      return;
    }
    await expect(page.locator('.html-reading-frame')).toHaveAttribute('src', /key=html-2/);
    await expect(page.locator('.html-reading-banner')).toBeHidden();
    await waitForHtml(page);
    assert.equal(stateRequests, 2);
    check('a stale page remains readable during conversion and a wake-up rechecks state');
  } finally {
    release(); resume();
    await context.close();
  }
}

async function errorRecoveryFlow() {
  resetFixture();
  htmlState = { status: 'unavailable', error: 'latexml_oxide was not found. Install it or set PAPILOT_LATEXML_OXIDE.' };
  const context = await newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.on('pageerror', error => report.errors.push(error.message));
  try {
    await page.goto(origin);
    await openManuscript(page);
    await switchMode(page, 'HTML');
    await expect(page.locator('.review-placeholder').getByRole('heading', { name: 'HTML reading is not available for this document.' })).toBeVisible();
    await expect(page.locator('.review-placeholder')).toContainText('latexml_oxide was not found');
    await screenshot(page, 'desktop-html-error');
    check('desktop HTML error state', 'unavailable guidance shown');
    htmlState = { status: 'ready', key: 'html-1', builtAt: 1, document: 'main.tex' };
    await page.getByRole('button', { name: 'Try building again', exact: true }).click();
    await waitForHtml(page);
    await expectBodyWidth(page, 44, 'recovered HTML default');
    await assertHtmlLayout(page, 'desktop recovered');
    await screenshot(page, 'desktop-html-recovered');
    check('desktop HTML error recovery', 'retry builds and renders');
  } finally {
    await context.close();
  }
}

async function compilingFailureFlow() {
  resetFixture();
  const originalBuild = manuscript.build;
  // The HTML view failed for a version the paper is still compiling.
  htmlState = { status: 'failed', document: 'main.tex',
    error: 'HTML conversion is incomplete (1 of 2 sections). Open the PDF to read the full document.' };
  manuscript.build = { ...originalBuild, status: 'building', current: false };
  const context = await newContext({ viewport: { width: 1440, height: 900 } });
  try {
    const page = await context.newPage();
    page.on('pageerror', error => report.errors.push(error.message));
    await page.goto(origin);
    await openManuscript(page);
    await switchMode(page, 'HTML');
    await expect.poll(() => stateRequests).toBeGreaterThan(0);
    // The compile still running may clear the failure: wait for it instead of
    // sending the reader to the PDF, and do not spend a bypass yet.
    await expect(page.locator('.review-placeholder')).toContainText('Preparing the HTML reading view');
    await expect(page.locator('.review-placeholder').getByRole('button', { name: 'Back to PDF' })).toHaveCount(0);
    assert.equal(retryRequests.filter(Boolean).length, 0, 'a failure during the compile does not bypass the cache');
    await expect.poll(() => stateRequests).toBeGreaterThan(1);
    let release;
    htmlGate = { promise: new Promise(resolve => { release = resolve; }) };
    manuscript.build = originalBuild;
    await page.evaluate(() => window.dispatchEvent(new Event('papilot:manuscript')));
    await expect.poll(() => retryRequests.filter(Boolean).length).toBe(1);
    await expect(page.locator('.review-placeholder')).toContainText('Preparing the HTML reading view');
    release();
    htmlGate = null;
    const retry = page.getByRole('button', { name: 'Try building again' });
    await expect(retry).toBeVisible();
    htmlState = { status: 'ready', document: 'main.tex', key: 'html-1', builtAt: 1 };
    await page.route('**/manuscript/html?*retry=1*', route =>
      route.fulfill({ status: 503, json: { error: 'Temporary outage' } }), { times: 1 });
    const outage = page.waitForResponse(response => response.status() === 503 && response.url().includes('retry=1'));
    await retry.click();
    await outage;
    await expect(page.locator('.html-reading-frame')).toBeVisible({ timeout: 12000 });
    await waitForHtml(page);
    // The manual request was intercepted above. The automatic poll must not bypass again.
    assert.equal(retryRequests.filter(Boolean).length, 1);
    const count = stateRequests;
    manuscript.build = { ...originalBuild, key: 'pdf-2' };
    await page.evaluate(() => window.dispatchEvent(new Event('papilot:manuscript')));
    await expect.poll(() => stateRequests).toBeGreaterThan(count);
    assert.equal(retryRequests.at(-1), false);
    check('a provisional failure waits, rechecks once at the same key and allows a single manual retry');
  } finally {
    manuscript.build = originalBuild;
    await context.close();
  }
}

async function incompleteFlow(name, options) {
  resetFixture();
  htmlState = { ...htmlState, status: 'failed', stale: true, error: 'HTML conversion is incomplete (0 of 4 sections).' };
  const context = await newContext(options);
  try {
    const page = await context.newPage();
    page.on('pageerror', error => report.errors.push(error.message));
    await page.goto(origin);
    await openManuscript(page);
    await switchMode(page, 'HTML');
    const fallback = page.locator('.review-placeholder');
    await expect(fallback).toContainText('HTML conversion is incomplete');
    await expect(fallback.getByRole('button', { name: 'Back to PDF' })).toBeVisible();
    await expect(page.locator('.html-reading-frame')).toHaveCount(0);
    await screenshot(page, name + '-incomplete');
    htmlState = { status: 'ready', key: 'html-2', builtAt: 2, document: 'main.tex' };
    await fallback.getByRole('button', { name: 'Try building again' }).click();
    await waitForHtml(page);
    await expect(page.locator('.html-reading-frame')).toHaveAttribute('src', /key=html-2/);
    check(name + ' incomplete HTML hides the stale document and recovers');
  } finally {
    await context.close();
  }
}

async function mobileFlow() {
  resetFixture();
  const context = await newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  page.on('pageerror', error => report.errors.push(error.message));
  try {
    await page.goto(origin);
    await openManuscript(page);
    await switchMode(page, 'HTML');
    await waitForHtml(page);
    await expectBodyWidth(page, 44, 'mobile default fills viewport');
    let layout = await assertHtmlLayout(page, 'mobile default');
    assert.equal(layout.metrics.markCount, 1);
    assert.equal(layout.geometry.touchAction, 'none', 'handle owns touch-action');
    assert.equal(layout.geometry.userSelect, 'none', 'handle suppresses selection');
    assert.ok(layout.geometry.leftBox.width >= 32, 'coarse-pointer handle is at least 32px wide');
    await assertNoPageOverflow(page, 'mobile default');
    await screenshot(page, 'mobile-html-default-light');
    assert.ok(await htmlFrame(page).evaluate(() => {
      const mark = document.querySelector('mark.papilot-note');
      window.__papilotMark = mark;
      return Boolean(mark);
    }), 'mobile word mark recorded for DOM identity checks');
    check('mobile default HTML layout', `viewport ${layout.metrics.clientWidth}px, no page overflow`);

    // Real touch pointer through CDP: drag the right handle inward on a phone.
    const box = layout.geometry.rightBox;
    const startX = box.x + box.width / 2;
    const touchY = box.y + box.height / 2;
    const cdp = await context.newCDPSession(page);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: startX, y: touchY }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: startX - 60, y: touchY }] });
    await expect.poll(async () => (await frameMetrics(page)).bodyWidth).toBeLessThan(layout.metrics.bodyWidth - 10);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
    await expectBodyWidth(page, 44, 'touch cancellation rolls back the preview');
    assert.equal(await widthFromStorage(page), null, 'cancelled drag does not commit');
    check('touch cancellation', 'preview rolled back');
    const beforeTouchRequests = contentRequests;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: startX, y: touchY }] });
    for (const offset of [20, 40, 60]) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: startX - offset, y: touchY }] });
      await page.waitForTimeout(40);
    }
    await expect.poll(async () => {
      const metrics = await frameMetrics(page);
      return Math.abs(metrics.bodyWidth - 17 * 16) <= 1.5;
    }, { message: 'touch drag preview narrows to 17rem' }).toBe(true);
    assert.equal(await widthFromStorage(page), null, 'touch preview is not persisted mid-drag');
    const preview = await frameMetrics(page);
    assert.ok(preview.markSame, 'annotation mark survives touch preview');
    assert.equal(contentRequests, beforeTouchRequests, 'touch preview does not reload HTML');
    await screenshot(page, 'mobile-dragging-touch');
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await expect.poll(() => widthFromStorage(page)).toBe('17');
    await expectBodyWidth(page, 17, 'touch drag commit');
    await assertHtmlLayout(page, 'mobile touch drag');
    await assertNoPageOverflow(page, 'mobile touch drag');
    await screenshot(page, 'mobile-html-narrow-light');
    check('mobile touch drag', 'viewport width -> 17rem, no reload or mark replacement');

    const dialog = await openReadingSettings(page);
    assert.deepEqual(await settingsOverflow(page), [], 'mobile reading settings do not overflow');
    await screenshot(page, 'mobile-settings-reading-light');
    await dialog.getByRole('button', { name: 'Balanced', exact: true }).click();
    await expect(dialog.locator('.reading-width-control output')).toHaveText('64 rem');
    await expectBodyWidth(page, 64, 'mobile balanced fills viewport');
    await dialog.getByRole('button', { name: 'Narrow', exact: true }).click();
    await expectBodyWidth(page, 44, 'mobile narrow preset fills viewport');
    await expect(dialog.locator('.reading-width-control output')).toHaveText('44 rem');
    await closeSettings(page, dialog);
    const hideSidebar = page.locator('.sidebar [aria-label="Hide task list"]');
    if (await hideSidebar.first().isVisible()) await hideSidebar.first().click();
    await expect(page.locator('.sidebar.is-open')).toHaveCount(0);
    await assertNoPageOverflow(page, 'mobile settings closed');
    check('mobile settings layout and presets');

    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await screenshot(page, 'mobile-html-dark');
    await page.emulateMedia({ colorScheme: 'light' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

    // The same preference reaches HTML comparison on a phone.
    await switchMode(page, 'HTML comparison');
    const bar = page.locator('.html-revision-bar');
    const cards = page.locator('.html-reading-revisions');
    await expect(bar).toBeVisible();
    await expectBodyWidth(page, 44, 'mobile comparison shares width');
    await assertHtmlLayout(page, 'mobile comparison');
    await assertNoPageOverflow(page, 'mobile comparison');
    await expect.poll(async () => (await frameMetrics(page)).revCount).toBe(2);
    const revisionOptions = bar.getByRole('button', { name: 'Revision options', exact: true });
    if (await revisionOptions.count()) await revisionOptions.click();
    await bar.locator('.html-revision-actions button[aria-expanded]').click();
    await expect(cards).toBeVisible();
    await screenshot(page, 'mobile-html-compare-light');
    await cards.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(cards).toHaveCount(0);
    const compareMetrics = await frameMetrics(page);
    assert.equal(compareMetrics.revCount, 2);
    await assertHtmlLayout(page, 'mobile comparison inline');
    await screenshot(page, 'mobile-html-compare-inline');
    check('mobile HTML comparison', 'shared width, inline revision marks, no page overflow');
  } finally {
    await context.close();
  }
}

try {
  browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
  console.log('Checking HTML reading width in the built workspace');
  await compilingFailureFlow();
  await incompleteFlow('desktop', { viewport: { width: 1440, height: 900 } });
  await incompleteFlow('mobile', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, colorScheme: 'dark' });
  await selectionReloadFlow();
  await desktopFlow();
  await pendingConversionFlow(true);
  await pendingConversionFlow();
  await errorRecoveryFlow();
  await mobileFlow();
  assert.deepEqual(report.errors, [], 'no uncaught page errors');
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(`HTML reading width checks passed: ${report.checks.length} checks, ${report.screenshots.length} screenshots in ${output}`);
} finally {
  await browser?.close();
  await server.close();
}
