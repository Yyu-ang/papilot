// Note marks must lay out against their page, not the scroll container.
// Regressions on a Chrome 117 WebView: pdf.js's stylesheet was wrapped in
// @scope (Chrome 118+), so .page lost position:relative and marks laid out
// against the container; and pdf.js sizes pages with CSS round()
// (Chrome 125+), so the inline page width/height were dropped and the page
// collapsed to container width by zero height. This opens the reader at a
// real phone size (355x761, DPR 3.5) with stored rects, simulating the old
// WebView by dropping round() dimensions the way its CSSOM does, and checks
// the page, canvas, text layer, note layer and marks all share one box,
// then clicks a number tag.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';
import { readyRequirements } from './required-tools-fixture.mjs';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-note-geometry-'));
fs.writeFileSync(path.join(directory, 'main.tex'), String.raw`\documentclass{article}
\title{Your paper title}
\author{Your name}
\date{December 16, 2026}
\begin{document}
\maketitle
\begin{abstract}
Write a short summary of your paper here.
\end{abstract}
\section{Introduction}
Start writing here. You can edit this source in Papilot or ask an agent to help draft your paper.
\section{Conclusion}
Summarize your findings and next steps here.
\end{document}
`);
execFileSync('pdflatex', ['-interaction=batchmode', '-halt-on-error', 'main.tex'], { cwd: directory });
const pdf = fs.readFileSync(path.join(directory, 'main.pdf'));
fs.mkdirSync('test-results', { recursive: true });
const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
const origin = await server.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const errors = [];
const notes = [
  { id: 'n1', projectId: 'paper', key: 'pdf', page: 0, rect: [0.2364, 0.3454, 0.768, 0.3559], rects: [[0.2364, 0.3454, 0.768, 0.3559]], quote: 'Write a short summary of your paper here.', comment: 'Tighten.', source: null, createdAt: 1 },
  { id: 'n2', projectId: 'paper', key: 'pdf', page: 0, rect: [0.2113, 0.4144, 0.8138, 0.442], rects: [[0.2113, 0.4144, 0.8138, 0.442]], quote: 'Start writing here.', comment: '', kind: 'delete', source: null, createdAt: 2 },
];
const created = [];
let serial = 2;
try {
  const context = await browser.newContext({ viewport: { width: 355, height: 761 }, deviceScaleFactor: 3.5, hasTouch: true, isMobile: true, locale: 'en-US' });
  // Chrome 117 has no CSS round(): CSS.supports reports it missing, and a
  // width/height containing round() plus var() is accepted by the CSSOM but
  // invalid at computed-value time, so the property unsets to auto — the
  // page fills the container width and collapses to zero height.
  await context.addInitScript(() => {
    const supports = CSS.supports.bind(CSS);
    CSS.supports = (...args) => args.join(' ').includes('round(') ? false : supports(...args);
    for (const property of ['width', 'height']) {
      Object.defineProperty(CSSStyleDeclaration.prototype, property, { configurable: true, enumerable: true,
        get() { return this.getPropertyValue(property); },
        set(value) { this.setProperty(property, String(value).includes('round(') ? 'auto' : value); } });
    }
  });
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  const state = { version: 'test', csrf: 'fixture', projects: [{ id: 'paper', name: '1', path: directory }], tasks: [], requests: [], runtime: { connected: true, authenticated: true, models: [] } };
  const manuscript = { git: { branch: 'main', files: [] }, build: { status: 'ready', key: 'pdf', document: 'main.tex', pages: [[612, 792]] }, annotations: notes };
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url()), json = value => route.fulfill({ json: value });
    if (url.pathname === '/api/client-diagnostics') return json({ ok: true });
    if (url.pathname === '/api/task-center') return route.fulfill({ json: { tasks: [], active: 0 } });
    if (url.pathname === '/api/state') return json(state);
    if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (url.pathname === '/api/runtime/requirements') return json(readyRequirements);
    if (url.pathname === '/api/updates') return json({ currentVersion: 'test', latestVersion: null, phase: 'idle', canUpdate: false });
    if (url.pathname.endsWith('/files')) return json({ document: 'main.tex', files: [] });
    if (url.pathname.endsWith('/skills')) return json({ skills: [] });
    if (url.pathname.endsWith('/git')) return json(manuscript.git);
    if (url.pathname.endsWith('/annotations') && route.request().method() === 'POST') {
      const body = route.request().postDataJSON();
      const note = { ...body, id: `n${++serial}`, projectId: 'paper', key: body.key || 'pdf', page: body.page ?? 0,
        rect: body.rect, rects: body.rects || [body.rect], quote: body.quote || '', comment: body.comment || '', source: null, createdAt: serial };
      notes.push(note); created.push(note); return json(note);
    }
    if (url.pathname.endsWith('/manuscript')) return json({ ...manuscript, annotations: notes });
    if (url.pathname.endsWith('/manuscript.pdf')) return route.fulfill({ contentType: 'application/pdf', body: pdf });
    if (url.pathname.endsWith('/manuscript/words')) return route.fulfill({ status: 404, json: { error: 'Use PDF text' } });
    if (url.pathname === '/api/quick-notes') return json({ quickNotes: null });
    if (url.pathname === '/api/note-alternatives') return json({ noteAlternatives: true, noteAlternativeRange: 'few' });
    if (url.pathname === '/api/indirect-changes') return json({ indirectChanges: false });
    throw Error(`Unexpected request ${url.pathname}`);
  });
  await page.goto(origin);
  await expect(page.locator('.page[data-page-number="1"] .textLayer span').filter({ hasText: 'Introduction' }).first()).toBeVisible();
  await page.waitForTimeout(600);
  const g = await page.evaluate(() => {
    const pageEl = document.querySelector('.page[data-page-number="1"]');
    const rect = element => { const r = element.getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; };
    return {
      scoped: [...document.querySelectorAll('style')].some(style => style.textContent.includes('@scope')),
      pagePosition: getComputedStyle(pageEl).position,
      page: rect(pageEl), canvas: rect(pageEl.querySelector('canvas')),
      textLayer: rect(pageEl.querySelector('.textLayer')),
      noteLayer: rect(pageEl.querySelector('.note-layer')),
      marks: [...pageEl.querySelectorAll('.note-mark')].map(rect),
      tags: [...pageEl.querySelectorAll('.note-tag')].map(rect),
    };
  });
  const near = (a, b, label) => assert.ok(Math.abs(a - b) <= 2, `${label}: ${a} vs ${b}`);
  assert.equal(g.scoped, false, 'a style element still uses @scope');
  assert.equal(g.pagePosition, 'relative', '.page is not a positioning context');
  assert.ok(g.page.height > 400, `page height collapsed: ${g.page.height}`);
  near(g.canvas.height, g.page.height, 'canvas height');
  near(g.textLayer.height, g.page.height, 'text layer height');
  assert.ok(Math.abs(g.page.height / g.page.width - 842 / 595) < 0.01, `page aspect ${g.page.width}x${g.page.height}`);
  near(g.noteLayer.left, g.page.left, 'note layer left');
  near(g.noteLayer.top, g.page.top, 'note layer top');
  near(g.noteLayer.width, g.page.width, 'note layer width');
  near(g.noteLayer.height, g.page.height, 'note layer height');
  near(g.textLayer.left, g.canvas.left, 'text layer left');
  near(g.textLayer.top, g.canvas.top, 'text layer top');
  near(g.textLayer.width, g.canvas.width, 'text layer width');
  assert.equal(g.marks.length, 2);
  notes.forEach((note, index) => {
    const [x0, y0, x1, y1] = note.rect, mark = g.marks[index];
    near(mark.left, g.page.left + x0 * g.page.width, `mark ${index} left`);
    near(mark.top, g.page.top + y0 * g.page.height, `mark ${index} top`);
    near(mark.width, (x1 - x0) * g.page.width, `mark ${index} width`);
    near(mark.height, (y1 - y0) * g.page.height, `mark ${index} height`);
  });
  assert.equal(g.tags.length, 2);
  await page.screenshot({ path: 'test-results/note-geometry-phone.png' });
  await page.locator('.note-tag').first().click();
  await expect(page.locator('.note-mark.active')).toHaveCount(1);
  await page.screenshot({ path: 'test-results/note-geometry-phone-active.png' });
  await page.keyboard.press('Escape');
  await expect(page.locator('.pdf-note-card')).toHaveCount(0);

  // Create and save a note from selected PDF text, then reopen the document
  // and confirm the saved mark still aligns with its page.
  const word = page.locator('.page[data-page-number="1"] .textLayer span').filter({ hasText: 'Conclusion' }).first();
  await word.evaluate(element => {
    const range = document.createRange(); range.selectNodeContents(element);
    const selection = document.getSelection(); selection.removeAllRanges(); selection.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  });
  const addNote = page.getByRole('button', { name: 'Add note', exact: true });
  await expect(addNote).toBeVisible();
  await addNote.click();
  const input = page.locator('.pdf-note-card .pdf-note-input');
  await expect(input).toBeFocused();
  await input.fill('Check the conclusion.');
  await input.press('Control+Enter');
  await expect.poll(() => created.length).toBe(1);
  assert.equal(created[0].comment, 'Check the conclusion.');
  assert.ok(created[0].rects[0].every(value => value >= 0 && value <= 1));
  await expect(page.locator('.note-mark')).toHaveCount(3);
  await expect(page.locator('.note-tag')).toHaveCount(3);
  const measure = () => page.evaluate(() => {
    const pageEl = document.querySelector('.page[data-page-number="1"]');
    const rect = element => { const r = element.getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; };
    return { page: rect(pageEl), canvas: rect(pageEl.querySelector('canvas')), noteLayer: rect(pageEl.querySelector('.note-layer')),
      marks: [...pageEl.querySelectorAll('.note-mark')].map(rect), tags: pageEl.querySelectorAll('.note-tag').length };
  });
  const checkMark = (layout, noteRect, label) => {
    near(layout.noteLayer.left, layout.page.left, `${label} note layer left`);
    near(layout.noteLayer.top, layout.page.top, `${label} note layer top`);
    near(layout.noteLayer.width, layout.page.width, `${label} note layer width`);
    near(layout.noteLayer.height, layout.page.height, `${label} note layer height`);
    const [x0, y0, x1, y1] = noteRect;
    const mark = layout.marks.at(-1);
    near(mark.left, layout.page.left + x0 * layout.page.width, `${label} mark left`);
    near(mark.top, layout.page.top + y0 * layout.page.height, `${label} mark top`);
    near(mark.width, (x1 - x0) * layout.page.width, `${label} mark width`);
    near(mark.height, (y1 - y0) * layout.page.height, `${label} mark height`);
  };
  const createdLayout = await measure();
  assert.equal(createdLayout.tags, 3);
  checkMark(createdLayout, created[0].rects[0], 'created');

  await page.reload();
  await expect(page.locator('.page[data-page-number="1"] .textLayer span').filter({ hasText: 'Introduction' }).first()).toBeVisible();
  await expect(page.locator('.note-mark')).toHaveCount(3);
  await page.waitForTimeout(600);
  const reopened = await measure();
  assert.equal(reopened.tags, 3);
  checkMark(reopened, created[0].rects[0], 'reopened');

  const widthBefore = reopened.page.width;
  await page.evaluate(() => {
    const box = document.querySelector('.pdf-container');
    const rect = box.getBoundingClientRect();
    box.dispatchEvent(new WheelEvent('wheel', { deltaY: -30, ctrlKey: true, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2, bubbles: true, cancelable: true }));
  });
  await expect.poll(async () => (await page.locator('.page[data-page-number="1"]').boundingBox()).width).toBeGreaterThan(widthBefore + 20);
  await page.waitForTimeout(600);
  const zoomed = await measure();
  assert.ok(zoomed.page.width > widthBefore + 20, 'zoom enlarged the page');
  near(zoomed.canvas.height, zoomed.page.height, 'zoomed canvas height');
  checkMark(zoomed, created[0].rects[0], 'zoomed');
  assert.equal(zoomed.tags, 3);
  assert.deepEqual(errors, []);
  console.log('check-pdf-note-geometry: ok', JSON.stringify({ page: Math.round(g.page.width), noteLayer: Math.round(g.noteLayer.width), marks: g.marks.length, zoomedPage: Math.round(zoomed.page.width) }));
  await context.close();
} finally {
  await browser.close();
  await server.close();
}
