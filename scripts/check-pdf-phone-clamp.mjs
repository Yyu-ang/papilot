// A phone reader must never reopen cropped, whatever state the device
// restored: stored numeric zoom, a saved reading place at that zoom, a
// persisted margin crop, a desktop-like viewport, or a stored mark rect
// outside the page. The page fits its container and marks stay on the page,
// and the client reports its real geometry to /api/client-diagnostics.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';
import { readyRequirements } from './required-tools-fixture.mjs';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-phone-clamp-'));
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
const errors = [], reports = [];
const notes = [
  { id: 'n1', projectId: 'paper', key: 'pdf', page: 0, rect: [0.2364, 0.3454, 0.768, 0.3559], rects: [[0.2364, 0.3454, 0.768, 0.3559]], quote: 'Write a short summary of your paper here.', comment: 'Tighten.', source: null, createdAt: 1 },
  { id: 'n2', projectId: 'paper', key: 'pdf', page: 0, rect: [0.2113, 0.4144, 0.8138, 0.442], rects: [[0.2113, 0.4144, 0.8138, 0.442]], quote: 'Start writing here.', comment: '', kind: 'delete', source: null, createdAt: 2 },
  { id: 'n3', projectId: 'paper', key: 'pdf', page: 0, rect: [-0.5, 0.497, 1.8, 0.514], rects: [[-0.5, 0.497, 1.8, 0.514]], quote: 'Summarize', comment: 'Abnormal rect.', source: null, createdAt: 3 },
];
async function open(name, { width = 412, height = 915, dpr = 2.625, storage = {} } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: dpr, hasTouch: true, isMobile: width <= 760, locale: 'en-US' });
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(`${name}: ${error.message}`));
  await page.addInitScript(values => { for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value); }, storage);
  const state = { version: 'test', csrf: 'fixture', projects: [{ id: 'paper', name: '1', path: directory }], tasks: [], requests: [], runtime: { connected: true, authenticated: true, models: [] } };
  const manuscript = { git: { branch: 'main', files: [] }, build: { status: 'ready', key: 'pdf', document: 'main.tex', pages: [[612, 792]] }, annotations: notes };
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url()), json = value => route.fulfill({ json: value });
    if (url.pathname === '/api/client-diagnostics') { reports.push(route.request().postDataJSON()); return json({ ok: true }); }
    if (url.pathname === '/api/state') return json(state);
    if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (url.pathname === '/api/runtime/requirements') return json(readyRequirements);
    if (url.pathname === '/api/updates') return json({ currentVersion: 'test', latestVersion: null, phase: 'idle', canUpdate: false });
    if (url.pathname.endsWith('/files')) return json({ document: 'main.tex', files: [] });
    if (url.pathname.endsWith('/skills')) return json({ skills: [] });
    if (url.pathname.endsWith('/git')) return json(manuscript.git);
    if (url.pathname.endsWith('/manuscript')) return json(manuscript);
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
  const geometry = await page.evaluate(() => {
    const box = document.querySelector('.pdf-container'), pageEl = document.querySelector('.page[data-page-number="1"]');
    const rect = element => { const r = element.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width }; };
    return { container: box.clientWidth, inner: window.innerWidth, page: rect(pageEl),
      marks: [...pageEl.querySelectorAll('.note-mark')].map(rect), tags: [...pageEl.querySelectorAll('.note-tag')].map(rect) };
  });
  await page.screenshot({ path: `test-results/phone-clamp-${name}.png` });
  await context.close();
  return geometry;
}
try {
  const place = JSON.stringify({ 'pdf:paper:main.tex': { page: 1, left: 0, top: 700, scale: '2.5' } });
  const combos = [
    ['stored-zoom-1', { storage: { 'papilot:pdf-zoom': '1' } }],
    ['stored-zoom-place', { storage: { 'papilot:pdf-zoom': '2.5', 'papilot:places': place } }],
    ['persisted-crop', { storage: { 'papilot:pdf-crop:pdf:paper:main.tex': JSON.stringify([0.15, 0.1, 0.85, 0.9]) } }],
    ['wide-viewport', { width: 980, height: 1400, dpr: 3 }],
    ['small-phone', { width: 360, height: 800, dpr: 3, storage: { 'papilot:pdf-zoom': 'page-fit' } }],
  ];
  for (const [name, options] of combos) {
    const g = await open(name, options);
    assert.ok(g.page.width <= g.container + 2, `${name}: page ${g.page.width}px wider than container ${g.container}px`);
    assert.ok(g.page.left >= -2 && g.page.right <= g.inner + 2, `${name}: page cropped by viewport (${g.page.left}..${g.page.right} of ${g.inner})`);
    for (const mark of g.marks)
      // Under a margin crop the note layer keeps full-page geometry and the
      // page clips it; elsewhere a mark must lie entirely on its page.
      assert.ok(name === 'persisted-crop' ? mark.right > g.page.left && mark.left < g.page.right
        : mark.left >= g.page.left - 2 && mark.right <= g.page.right + 2, `${name}: mark outside page (${mark.left}..${mark.right} vs ${g.page.left}..${g.page.right})`);
    console.log(name, JSON.stringify({ container: g.container, page: Math.round(g.page.width), marks: g.marks.length }));
  }
  assert.ok(reports.length > 0, 'client reported no geometry diagnostics');
  const report = reports.at(-1);
  for (const field of ['inner', 'visual', 'dpr', 'container', 'page', 'canvas', 'textLayer', 'noteLayer', 'scale', 'scaleValue', 'crop', 'ua', 'build'])
    assert.ok(field in report, `diagnostic report missing ${field}`);
  assert.deepEqual(errors, []);
  console.log('check-pdf-phone-clamp: ok', reports.length, 'diagnostic reports');
} finally {
  await browser.close();
  await server.close();
}
