// Headless browser regression + optional large-paper benchmark for retained manuscript views.
// Uses only synthetic in-memory fixtures (pdf-lib PDF, synthetic HTML, synthetic review viewer).
// Run: PAPILOT_BROWSER_CHANNEL=msedge node scripts/check-manuscript-view-retention.mjs [--benchmark]
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { chromium } from './playwright.mjs';
import { readyRequirements } from './required-tools-fixture.mjs';

const benchmarkMode = process.argv.includes('--benchmark');
const pageCount = benchmarkMode ? 60 : 8;
const htmlParagraphCount = benchmarkMode ? 1200 : 80;
const extraNodesPerParagraph = benchmarkMode ? 24 : 0;

async function buildSyntheticPdf(label, pages) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= pages; i++) {
    const page = doc.addPage([612, 792]);
    page.drawText(`${label} — Synthetic Page ${i} of ${pages}`, { x: 72, y: 720, size: 18, font });
    for (let line = 0; line < 18; line++) {
      page.drawText(
        `Paragraph ${line + 1} on page ${i}: deterministic synthetic text for layout and scroll retention checks.`,
        { x: 72, y: 680 - line * 28, size: 11, font },
      );
    }
  }
  const bytes = await doc.save();
  return Buffer.from(bytes);
}

function buildSyntheticWords(label, pages) {
  return Array.from({ length: pages }, (_, i) => ({
    width: 612,
    height: 792,
    words: [
      { text: `${label}`, rect: [0.11, 0.08, 0.25, 0.11] },
      { text: `Page`, rect: [0.26, 0.08, 0.34, 0.11] },
      { text: `${i + 1}`, rect: [0.35, 0.08, 0.40, 0.11] },
    ],
  }));
}

function buildSyntheticHtml(label, key, count, extraSpans) {
  const filler = 'Synthetic academic prose used purely for deterministic browser regression and benchmark verification. ';
  const spans = extraSpans
    ? Array.from({ length: extraSpans }, (_, s) => `<span class="tok tok-${s}">w${s}</span>`).join(' ')
    : '';
  const body = Array.from({ length: count }, (_, i) => {
    const lineStart = 10 + i * 3;
    const lineEnd = lineStart + 1;
    const text = i === 0
      ? `${label} (${key}) anchor target paragraph for retained view note checks.`
      : `${label} (${key}) paragraph ${i + 1}. ${filler.repeat(2)}`;
    return `<p class="ltx_p" data-papilot-file="main.tex" data-papilot-lines="${lineStart}-${lineEnd}" data-papilot-kind="paragraph">${text} ${spans}</p>`;
  }).join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${label}</title>
<style>body{margin:0;padding:24px;font-family:Georgia,serif;line-height:1.55}.tok{font-size:0.95em}</style>
</head><body><article class="ltx_document"><h1>${label} (${key})</h1>${body}</article></body></html>`;
}

function buildSyntheticReviewHtml(projectId) {
  const blocks = Array.from({ length: 40 }, (_, i) =>
    `<article class="change" data-stop="${i}" style="padding:28px 16px;border-bottom:1px solid #ddd"><h3>${projectId} change ${i + 1}</h3><p>Synthetic diff block ${i + 1} for polling and scroll retention checks.</p></article>`
  ).join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Review ${projectId}</title>
<style>html,body,#root{margin:0;height:100%;overflow:hidden;font-family:system-ui,sans-serif}#paper{height:100%;overflow:auto;padding-top:48px;box-sizing:border-box}</style>
</head><body><div id="root"><main id="paper">${blocks}</main></div>
<script>
(() => {
  const base = '/review/${projectId}';
  let timer, polling = false, again = false;
  window.__papilotShortcuts = 0;
  const parked = () => document.documentElement.hasAttribute('data-papilot-inactive');
  async function poll() {
    if (parked()) return;
    if (polling) { again = true; return; }
    polling = true;
    clearTimeout(timer);
    try {
      await fetch(base + '/api/state');
    } catch {} finally {
      polling = false;
      if (parked()) { again = false; }
      else if (again) { again = false; void poll(); }
      else timer = setTimeout(poll, 450);
    }
  }
  const watcher = new MutationObserver(() => {
    if (!parked()) void poll();
  });
  watcher.observe(document.documentElement, { attributes: true, attributeFilter: ['data-papilot-inactive'] });
  window.addEventListener('keydown', e => {
    if (parked()) { window.__papilotShortcuts += 1; return; }
    if (e.key === 'b' || e.key === '[' || e.key === ']') window.__papilotShortcuts += 1;
  });
  void poll();
})();
</script></body></html>`;
}

const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const origin = `http://127.0.0.1:${server.server.address().port}`;

const projects = [
  { id: 'paper-a', name: 'Synthetic Paper A', path: '/tmp/synthetic-paper-a', createdAt: 1 },
  { id: 'paper-b', name: 'Synthetic Paper B', path: '/tmp/synthetic-paper-b', createdAt: 2 },
];
const pdfByProject = new Map([
  ['paper-a', await buildSyntheticPdf('PaperA', pageCount)],
  ['paper-b', await buildSyntheticPdf('PaperB', Math.max(8, Math.floor(pageCount / 2)))],
]);
const wordsByProject = new Map([
  ['paper-a', buildSyntheticWords('PaperA', pageCount)],
  ['paper-b', buildSyntheticWords('PaperB', Math.max(8, Math.floor(pageCount / 2)))],
]);
const htmlKeyByProject = new Map([['paper-a', 'html-a-1'], ['paper-b', 'html-b-1']]);
const pdfKeyByProject = new Map([['paper-a', 'pdf-a-1'], ['paper-b', 'pdf-b-1']]);
const notesByProject = new Map([
  ['paper-a', [{
    id: 'note-a-1', projectId: 'paper-a', key: 'pdf-a-1', page: 0,
    rect: [0.1, 0.1, 0.5, 0.14], rects: [[0.1, 0.1, 0.5, 0.14]],
    comment: 'Synthetic suggestion A', quote: 'anchor target paragraph',
    source: { file: 'main.tex', lines: [10, 11] }, aiReview: true, createdAt: 1,
  }]],
  ['paper-b', []],
]);

const counters = {
  htmlState: { 'paper-a': 0, 'paper-b': 0 },
  htmlContent: { 'paper-a': 0, 'paper-b': 0 },
  htmlChanges: { 'paper-a': 0, 'paper-b': 0 },
  pdf: { 'paper-a': 0, 'paper-b': 0 },
  reviewState: { 'paper-a': 0, 'paper-b': 0 },
};

const runtime = {
  connected: true, authenticated: true, account: null, error: null,
  models: [{ id: 'model', name: 'Synthetic Model', isDefault: true, efforts: ['high'], defaultEffort: 'high' }],
};
const statePayload = { version: 'test', csrf: 'fixture', projects, tasks: [], requests: [], runtime };
const gitPayload = { branch: 'main', upstream: null, ahead: 0, behind: 0, head: { hash: 'abc1234', subject: 'Synthetic', date: 1 }, files: [] };

const handleRoute = async route => {
  const req = route.request();
  const url = new URL(req.url());
  const p = url.pathname;
  const json = data => route.fulfill({ json: data });

  if (p === '/api/runtime/requirements') return json(readyRequirements);
  if (p === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
  if (p === '/api/state') return json(statePayload);
  if (p === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
  if (p === '/api/updates') return json({ currentVersion: 'test', latestVersion: 'test', phase: 'idle', checkedAt: 1, error: null, canUpdate: false });
  if (p === '/api/indirect-changes') return json({ indirectChanges: false });
  if (p === '/api/note-alternatives') return json({ noteAlternatives: true, noteAlternativeRange: 'few' });
  if (p === '/api/quick-notes') return json({ quickNotes: null });
  if (p === '/api/quick-model') return json({ choice: null });
  if (p === '/api/workspace-default') return json({ configured: null, path: '/tmp/workspaces' });
  if (p === '/api/predict') return json({ ok: true });

  const projMatch = p.match(/^\/api\/projects\/([^/]+)\/(.+)$/);
  if (projMatch) {
    const [, id, rest] = projMatch;
    if (rest === 'skills') return json({ skills: [] });
    if (rest === 'note-results') return json({ notes: [] });
    if (rest === 'files') return json({ document: 'main.tex', files: [{ path: 'main.tex', root: true, compilable: true }] });
    if (rest === 'git') return json(gitPayload);
    if (rest === 'manuscript') {
      const pdfKey = pdfKeyByProject.get(id);
      const count = wordsByProject.get(id).length;
      return json({
        annotations: notesByProject.get(id) ?? [],
        git: gitPayload,
        build: { status: 'ready', key: pdfKey, current: true, document: 'main.tex', tree: 'tree-' + pdfKey, builtAt: 1, pages: Array.from({ length: count }, () => [612, 792]) },
        document: 'main.tex',
      });
    }
    if (rest === 'manuscript/html') {
      counters.htmlState[id] = (counters.htmlState[id] ?? 0) + 1;
      return json({ status: 'ready', key: htmlKeyByProject.get(id), builtAt: 1, document: 'main.tex' });
    }
    if (rest === 'manuscript/html/content') {
      counters.htmlContent[id] = (counters.htmlContent[id] ?? 0) + 1;
      const key = url.searchParams.get('key') || htmlKeyByProject.get(id);
      return route.fulfill({
        contentType: 'text/html; charset=utf-8',
        headers: { 'X-Papilot-Anchors': '1' },
        body: buildSyntheticHtml(id, key, htmlParagraphCount, extraNodesPerParagraph),
      });
    }
    if (rest === 'manuscript/html/changes') {
      counters.htmlChanges[id] = (counters.htmlChanges[id] ?? 0) + 1;
      return json({
        decisionLock: null,
        units: [{
          id: 'change-1', signature: 'sig-1', file: 'main.tex', status: 'modified', kind: 'text', wholeFile: false,
          lines: [13, 14], oldLines: [13, 14], before: 'old line', after: 'new line', truncated: false, decision: 'pending',
        }],
      });
    }
    if (rest === 'manuscript/evidence') return json({ key: url.searchParams.get('key'), marks: [], running: false });
    if (rest === 'manuscript/words') {
      const page = Number(url.searchParams.get('page')) || 0;
      const list = wordsByProject.get(id) ?? [];
      return json(list[page] ?? list[0]);
    }
    if (rest === 'manuscript.pdf') {
      counters.pdf[id] = (counters.pdf[id] ?? 0) + 1;
      return route.fulfill({ contentType: 'application/pdf', body: pdfByProject.get(id) });
    }
    if (rest === 'annotations' && req.method() === 'POST') {
      const body = req.postDataJSON();
      const note = {
        id: 'note-created-' + Date.now(), projectId: id, key: body.key, page: body.page ?? 0,
        rect: body.rect ?? [0, 0, 1, 0.001], rects: body.rects ?? [[0, 0, 1, 0.001]],
        comment: body.comment ?? 'Created note', quote: body.quote ?? 'quote', source: body.source, createdAt: Date.now(),
      };
      notesByProject.get(id).push(note);
      return json({ note, annotations: notesByProject.get(id) });
    }
  }

  const revMatch = p.match(/^\/review\/([^/]+)\/(.*)$/);
  if (revMatch) {
    const [, id, rest] = revMatch;
    if (rest === 'api/state') {
      counters.reviewState[id] = (counters.reviewState[id] ?? 0) + 1;
      return json({ ok: true, state: 'ready', latest: 1, round: 1, csrf: 'rev-csrf', decisions: {} });
    }
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: buildSyntheticReviewHtml(id) });
  }

  return route.abort();
};

const channel = process.env.PAPILOT_BROWSER_CHANNEL;
const browser = await chromium.launch({ headless: true, ...(channel ? { channel } : {}) });
const pageErrors = [];
const timings = [];

try {
  const context = await browser.newContext({ locale: 'en-US', colorScheme: 'light', viewport: { width: 1280, height: 820 } });
  await context.addInitScript(() => {
    localStorage.setItem('papilot:project', 'paper-a');
    localStorage.setItem('papilot:task', '');
    localStorage.setItem('papilot:language', 'en');
    localStorage.setItem('papilot:page', 'manuscript');
    localStorage.setItem('papilot:mode:paper-a', 'pdf');
    localStorage.setItem('papilot:mode:paper-b', 'pdf');
  });
  await context.route('**/api/**', handleRoute);
  await context.route('**/review/**', handleRoute);

  const page = await context.newPage();
  page.on('pageerror', err => pageErrors.push(err.message));

  const switchMode = async (ariaLabel, waitFor) => {
    const t0 = Date.now();
    const btn = page.locator(`.manuscript-view[data-active="true"] .pdf-modes button[aria-label=${JSON.stringify(ariaLabel)}]`).first();
    await btn.click();
    await page.waitForFunction(
      label => {
        const active = document.querySelector('.manuscript-view[data-active="true"]');
        const el = active?.querySelector(`.pdf-modes button[aria-label="${label}"]`);
        return el?.getAttribute('aria-pressed') === 'true';
      },
      ariaLabel,
      { timeout: 15000 },
    );
    if (waitFor) await waitFor();
    const dt = Date.now() - t0;
    timings.push({ label: ariaLabel, ms: dt });
    return dt;
  };

  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.manuscript-view[data-active="true"] .pdf-container .page canvas', { timeout: 20000 });
  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');
  const getMetrics = async (gc = false) => {
    if (gc) await cdp.send('HeapProfiler.collectGarbage').catch(() => undefined);
    const { metrics } = await cdp.send('Performance.getMetrics');
    const pick = name => metrics.find(m => m.name === name)?.value ?? 0;
    return { jsHeapMB: +(pick('JSHeapUsedSize') / (1024 * 1024)).toFixed(2), nodes: pick('Nodes'), frames: pick('Frames') };
  };

  // Capture initial PDF page node & scroll it.
  await page.evaluate(() => {
    const scroller = document.querySelector('.manuscript-view[data-active="true"] .pdf-container');
    if (scroller) scroller.scrollTop = 900;
  });
  await page.waitForTimeout(200);
  const pdfScrollBefore = await page.evaluate(() => document.querySelector('.manuscript-view[data-active="true"] .pdf-container')?.scrollTop ?? 0);
  assert.ok(pdfScrollBefore > 200, `PDF scrolled before switch (got ${pdfScrollBefore})`);
  await page.evaluate(() => {
    window.__pdfNode = document.querySelector('.manuscript-view[data-active="true"] .pdf-container .page');
  });

  // 1. PDF -> HTML
  await switchMode('HTML', () => page.waitForFunction(() => {
    const f = document.querySelector('.manuscript-view[data-active="true"] iframe.html-reading-frame');
    return f && f.contentDocument && f.contentDocument.querySelectorAll('p.ltx_p').length >= 10;
  }, { timeout: 20000 }));
  assert.equal(await page.locator('.pdf-toolbar:visible').count(), 1, 'exactly one visible .pdf-toolbar in HTML mode');
  const htmlInitialMetrics = await getMetrics();

  // Scroll inside HTML frame and IMMEDIATELY switch to PDF (tests flush on park).
  await page.evaluate(() => {
    window.__htmlFrame = document.querySelector('.manuscript-view[data-active="true"] iframe.html-reading-frame');
    const f = window.__htmlFrame;
    f.contentDocument.documentElement.scrollTop = 650;
    f.contentDocument.dispatchEvent(new Event('scroll'));
  });
  await switchMode('PDF', () => page.waitForSelector('.manuscript-view[data-active="true"] .pdf-container'));
  assert.equal(await page.locator('.pdf-toolbar:visible').count(), 1, 'exactly one visible .pdf-toolbar in PDF mode');
  const samePdfNode = await page.evaluate(() => window.__pdfNode === document.querySelector('.manuscript-view[data-active="true"] .pdf-container .page'));
  assert.equal(samePdfNode, true, 'PDF view DOM node reused across switch');
  const pdfScrollAfter = await page.evaluate(() => document.querySelector('.manuscript-view[data-active="true"] .pdf-container')?.scrollTop ?? 0);
  assert.equal(pdfScrollAfter, pdfScrollBefore, 'PDF scroll position preserved');

  // Verify parked HTML state & changes polling drops to 0 requests
  const htmlStateBeforePark = counters.htmlState['paper-a'];
  const htmlChangesBeforePark = counters.htmlChanges['paper-a'];
  await page.waitForTimeout(1000);
  assert.equal(counters.htmlState['paper-a'], htmlStateBeforePark, 'parked HTML state polling is paused');
  assert.equal(counters.htmlChanges['paper-a'], htmlChangesBeforePark, 'parked HTML changes polling is paused');

  // 2. PDF -> HTML comparison (reuses HTML iframe, loads changes, auto-opens change list drawer)
  await switchMode('HTML comparison', () => page.waitForFunction(() => Boolean(document.querySelector('.manuscript-view[data-active="true"] iframe.html-reading-frame'))));
  assert.equal(await page.evaluate(() => window.__htmlFrame === document.querySelector('.manuscript-view[data-active="true"] iframe.html-reading-frame')), true, 'HTML comparison reuses same HtmlReading iframe');
  await page.waitForTimeout(300);
  assert.ok(counters.htmlChanges['paper-a'] >= 1, 'HTML comparison loads change cards when active');
  const htmlScrollAfter = await page.evaluate(() => window.__htmlFrame?.contentDocument?.documentElement?.scrollTop ?? 0);
  assert.ok(htmlScrollAfter >= 600, `HTML scroll position preserved (got ${htmlScrollAfter})`);
  // Dismiss the auto-opened change list drawer scrim if visible before switching modes.
  if (await page.locator('.html-reading-scrim:visible').count()) {
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('.html-reading-scrim'), { timeout: 5000 });
  }

  // Keep independent places even when both modes share a single frame.
  const htmlTop = () => page.evaluate(() => window.__htmlFrame.contentDocument.documentElement.scrollTop);
  await page.evaluate(() => { window.__htmlFrame.contentDocument.documentElement.scrollTop = 4200; });
  const comparisonTop = await htmlTop();
  assert.ok(comparisonTop > 3000);
  await switchMode('HTML');
  assert.ok(Math.abs(await htmlTop() - 650) <= 2, 'reading returns to its own passage');
  await page.evaluate(() => { window.__htmlFrame.contentDocument.documentElement.scrollTop = 0; });
  await switchMode('HTML comparison');
  await page.locator('.html-reading-scrim').waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
  await page.locator('.html-reading-scrim').waitFor({ state: 'hidden' });
  assert.ok(Math.abs(await htmlTop() - comparisonTop) <= 2, 'comparison keeps its place after change cards arrive');

  // 3. HTML comparison -> PDF comparison (mounts ReviewFrame)
  await switchMode('PDF comparison', () => page.waitForFunction(() => {
    const rf = document.querySelector('.manuscript-view[data-active="true"] iframe.review-frame');
    return rf && rf.contentDocument && rf.contentDocument.getElementById('paper');
  }, { timeout: 20000 }));
  assert.equal(await page.locator('.manuscript-view[data-active="true"] .review-host-bar:visible').count(), 1, 'one visible .review-host-bar in PDF comparison mode');
  assert.equal(await page.locator('.pdf-toolbar:visible').count(), 0, 'no parked .pdf-toolbar visible in PDF comparison mode');
  const revScrollBefore = await page.evaluate(() => {
    const rf = document.querySelector('.manuscript-view[data-active="true"] iframe.review-frame');
    window.__reviewFrame = rf;
    const paper = rf.contentDocument.getElementById('paper');
    paper.scrollTop = 720;
    return paper.scrollTop;
  });
  assert.ok(revScrollBefore >= 700, `review scrolled before parking (got ${revScrollBefore})`);
  const revBeforeWait = counters.reviewState['paper-a'];
  await page.waitForTimeout(1000);
  assert.ok(counters.reviewState['paper-a'] > revBeforeWait, 'visible review frame polls state');

  // 4. PDF comparison -> PDF (parked review frame pauses polling & blocks shortcuts)
  await switchMode('PDF', () => page.waitForSelector('.manuscript-view[data-active="true"] .pdf-container'));
  const revParkedStart = counters.reviewState['paper-a'];
  const shortcutsBefore = await page.evaluate(() => window.__reviewFrame?.contentWindow?.__papilotShortcuts ?? 0);
  await page.keyboard.press('b');
  await page.keyboard.press('[');
  await page.keyboard.press(']');
  await page.waitForTimeout(1100);
  assert.equal(counters.reviewState['paper-a'], revParkedStart, 'parked review frame makes 0 state poll requests');
  const shortcutsAfter = await page.evaluate(() => window.__reviewFrame?.contentWindow?.__papilotShortcuts ?? 0);
  assert.equal(shortcutsAfter, shortcutsBefore, 'parked review frame does not act on shortcuts');

  // Note interaction while HTML is parked must NOT open HTML suggestion card or leak portals
  await page.locator('.manuscript-view[data-active="true"] .pdf-suggestion-trigger').click().catch(() => undefined);
  await page.waitForTimeout(150);
  assert.equal(await page.locator('body > .pdf-anchors-popover, body > .html-anchors-popover').count(), 0, 'no leaked anchors portal');
  assert.equal(await page.locator('.html-reading-suggestion:visible').count(), 0, 'parked HTML view does not show suggestion card');

  // 5. PDF -> PDF comparison (repeat: instant reuse, refreshes immediately, scroll kept)
  await switchMode('PDF comparison');
  await page.waitForTimeout(350);
  assert.equal(await page.evaluate(() => window.__reviewFrame === document.querySelector('.manuscript-view[data-active="true"] iframe.review-frame')), true, 'review iframe reused');
  assert.ok(counters.reviewState['paper-a'] > revParkedStart, 'review frame refreshes immediately when shown again');
  const revScrollAfter = await page.evaluate(() => window.__reviewFrame?.contentDocument?.getElementById('paper')?.scrollTop ?? 0);
  assert.ok(revScrollAfter >= 700, `review scroll preserved (got ${revScrollAfter})`);

  // 6. PDF comparison -> HTML (repeat) & source change deferral while PDF parked
  const htmlStateBeforeReturn = counters.htmlState['paper-a'];
  await switchMode('HTML');
  await page.waitForTimeout(250);
  assert.ok(counters.htmlState['paper-a'] > htmlStateBeforeReturn, 'returning to HTML refreshes HTML state immediately');
  assert.equal(await htmlTop(), 0, 'the top of the reading view survives a detour through PDF');
  const pdfCallsBeforeChange = counters.pdf['paper-a'];
  pdfKeyByProject.set('paper-a', 'pdf-a-2');
  htmlKeyByProject.set('paper-a', 'html-a-2');
  await page.waitForTimeout(450);
  assert.equal(counters.pdf['paper-a'], pdfCallsBeforeChange, 'parked PDF defers document reload while hidden');

  // Verify Space held during mode switch doesn't leave parked HTML scrolling on keyup
  await page.keyboard.down(' ');
  await switchMode('PDF', () => page.waitForSelector('.manuscript-view[data-active="true"] .pdf-container'));
  const htmlScrollBeforeKeyUp = await page.evaluate(() => window.__htmlFrame?.contentDocument?.documentElement?.scrollTop ?? 0);
  await page.keyboard.up(' ');
  await page.waitForTimeout(150);
  const htmlScrollAfterKeyUp = await page.evaluate(() => window.__htmlFrame?.contentDocument?.documentElement?.scrollTop ?? 0);
  assert.equal(htmlScrollAfterKeyUp, htmlScrollBeforeKeyUp, 'releasing Space after parking HTML does not scroll hidden HTML view');

  // Verify parked HTML view ignores suggestion-nav events
  const htmlActiveSuggestionBefore = await page.evaluate(() => document.querySelectorAll('.manuscript-view[data-active="false"] .html-reading-suggestion').length);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('papilot:html-suggestion-nav', { detail: { direction: 1 } })));
  await page.waitForTimeout(100);
  const htmlActiveSuggestionAfter = await page.evaluate(() => document.querySelectorAll('.manuscript-view[data-active="false"] .html-reading-suggestion').length);
  assert.equal(htmlActiveSuggestionAfter, htmlActiveSuggestionBefore, 'parked HTML ignores papilot:html-suggestion-nav');

  // 7. Repeat HTML comparison & PDF comparison switches for benchmark timings
  await switchMode('HTML comparison');
  await page.waitForTimeout(150);
  if (await page.locator('.html-reading-scrim:visible').count()) {
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('.html-reading-scrim'), { timeout: 5000 });
  }
  await switchMode('PDF comparison');
  await switchMode('PDF');
  // Release test-only references before project switch so GC metrics reflect app retention only.
  await page.evaluate(() => { delete window.__pdfNode; delete window.__htmlFrame; delete window.__reviewFrame; });
  const metricsBeforeProjectSwitch = await getMetrics(true);

  // 8. Real in-app project switch paper-a -> paper-b -> paper-a (cleanup & isolation)
  const projSwitchT0 = Date.now();
  await page.locator('.project-switcher:visible').first().click();
  await page.locator('.paper-menu [role="menuitem"], .paper-menu button').filter({ hasText: 'Synthetic Paper B' }).first().click();
  await page.waitForFunction(() => !document.querySelector('iframe.html-reading-frame') && !document.querySelector('iframe.review-frame'), { timeout: 15000 });
  await page.waitForSelector('.manuscript-view[data-active="true"] .pdf-container .page canvas', { timeout: 20000 });
  const projSwitchMs = Date.now() - projSwitchT0;
  assert.ok(counters.pdf['paper-b'] >= 1, 'project switch loaded paper-b PDF');
  assert.equal(await page.evaluate(() => document.querySelectorAll('iframe.html-reading-frame, iframe.review-frame').length), 0, 'paper-a retained iframes unmounted on project switch');
  assert.equal(await page.evaluate(() => document.documentElement.hasAttribute('data-papilot-inactive')), false, 'no stale inactive attribute on parent after project switch');

  // Open HTML for paper-b and verify isolation (no paper-a content)
  await switchMode('HTML', () => page.waitForFunction(() => {
    const f = document.querySelector('.manuscript-view[data-active="true"] iframe.html-reading-frame');
    return f && f.contentDocument && f.contentDocument.body?.textContent?.includes('paper-b');
  }, { timeout: 20000 }));
  assert.ok(counters.htmlContent['paper-b'] >= 1, 'paper-b fetched its own HTML content');
  const paperAStateBeforeWait = counters.htmlState['paper-a'];
  const paperAReviewBeforeWait = counters.reviewState['paper-a'];
  await page.waitForTimeout(800);
  assert.equal(counters.htmlState['paper-a'], paperAStateBeforeWait, 'unmounted paper-a does not poll HTML state');
  assert.equal(counters.reviewState['paper-a'], paperAReviewBeforeWait, 'unmounted paper-a does not poll review state');
  const metricsAfterProjectSwitch = await getMetrics(true);

  // Switch back paper-b -> paper-a
  const projReturnT0 = Date.now();
  await page.locator('.project-switcher:visible').first().click();
  await page.locator('.paper-menu [role="menuitem"], .paper-menu button').filter({ hasText: 'Synthetic Paper A' }).first().click();
  await page.waitForSelector('.manuscript-view[data-active="true"] .pdf-container .page canvas', { timeout: 20000 });
  const projReturnMs = Date.now() - projReturnT0;

  // PDF.js keeps the same viewer across builds. Only weakly observe its old
  // portal targets so the test itself cannot keep detached pages alive.
  if (!benchmarkMode) {
    const layer = '.pdf-container .page .note-layer';
    await page.evaluate(() => { window.__oldLayers = []; });
    for (let revision = 3; revision <= 6; revision++) {
      await page.waitForFunction(selector => Boolean(document.querySelector(selector)), layer);
      await page.evaluate(selector => {
        window.__oldLayers.push(new WeakRef(document.querySelector(selector)));
      }, layer);
      pdfKeyByProject.set('paper-a', 'pdf-a-' + revision);
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await page.waitForFunction(selector => {
        const current = document.querySelector(selector);
        return current && current !== window.__oldLayers.at(-1).deref();
      }, layer);
    }
    await cdp.send('HeapProfiler.collectGarbage');
    const retained = await page.evaluate(() => window.__oldLayers.filter(ref => ref.deref()).length);
    assert.ok(retained <= 1, `retained ${retained} replaced PDF layers`); // Allow one prior React render.
  }

  assert.equal(pageErrors.length, 0, `no page errors (got: ${pageErrors.join('; ')})`);
  console.log(JSON.stringify({
    ok: true,
    benchmarkMode,
    pageCount,
    htmlParagraphCount,
    extraNodesPerParagraph,
    htmlInitialMetrics,
    metricsBeforeProjectSwitch,
    metricsAfterProjectSwitch,
    timings,
    projSwitchMs,
    projReturnMs,
    counters,
  }, null, 2));
} finally {
  await browser.close();
  await server.close();
}
