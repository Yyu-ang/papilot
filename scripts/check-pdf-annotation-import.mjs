import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { degrees, PDFDict, PDFDocument, PDFHexString, PDFName, PDFRef, PDFString } from 'pdf-lib';
import { readyRequirements } from './required-tools-fixture.mjs';
import { chromium, expect, webkit } from './playwright.mjs';
import { annotatePdf, decodePdfText } from '../src/server/annotated-pdf.ts';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-import-ui-'));
process.env.PAPILOT_DATA = path.join(temp, 'data');
delete process.env.PAPILOT_DESKTOP;
fs.mkdirSync(process.env.PAPILOT_DATA, { recursive: true });

const paperRoot = path.join(temp, 'paper');
fs.mkdirSync(paperRoot, { recursive: true });
fs.writeFileSync(path.join(paperRoot, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nHello.\n\\end{document}\n');
execFileSync('git', ['init', '-q'], { cwd: paperRoot });
execFileSync('git', ['config', 'user.name', 'Test'], { cwd: paperRoot });
execFileSync('git', ['config', 'user.email', 'test@localhost'], { cwd: paperRoot });
execFileSync('git', ['add', '.'], { cwd: paperRoot });
execFileSync('git', ['commit', '-qm', 'Initial'], { cwd: paperRoot });

const [{ Store }, { Workspace }, { Manuscripts }, { buildApp, gitQueue }, { Updates }, { Diagnostics }, { AGENT_IDS }] = await Promise.all([
  import('../src/server/store.ts'),
  import('../src/server/workspace.ts'),
  import('../src/server/manuscript.ts'),
  import('../src/server/app.ts'),
  import('../src/server/updates.ts'),
  import('../src/server/diagnostics.ts'),
  import('../src/shared.ts'),
]);

class InertAgent extends EventEmitter {
  ready = false;
  async request() { return {}; }
  respond() {}
  reject() {}
  close() {}
}

const pdfPath = path.resolve('tests/fixtures/outline.pdf');
const pdfBytes = fs.readFileSync(pdfPath);
const words = JSON.parse(fs.readFileSync('tests/fixtures/outline-words.json', 'utf8'));

// Build a 4-page PDF with 0/90/180/270 rotations and CropBox offsets to verify
// PDF.js renders exported /StrikeOut /AP /N streams horizontally on all 4 rotations.
async function buildRotatedStrikeoutPdf() {
  const source = await PDFDocument.create();
  const rotations = [0, 90, 180, 270];
  for (const angle of rotations) {
    const page = source.addPage([612, 792]);
    page.setCropBox(30, 40, 520, 680);
    page.setRotation(degrees(angle));
  }
  const strikeRect = [0.2, 0.4, 0.7, 0.44];
  return annotatePdf(
    await source.save(),
    rotations.map((angle, page) => ({
      id: `strike-${angle}`,
      page,
      rect: strikeRect,
      rects: [strikeRect],
      comment: `Strike ${angle}`,
      kind: 'delete',
      strike: true,
    })),
  );
}

// Verify rendered StrikeOut appearance streams through PDF.js inside the browser.
async function verifyPdfJsRotatedStrikeouts(browser) {
  const strikePdf = await buildRotatedStrikeoutPdf();
  const harness = Fastify();
  const page = await browser.newPage({ viewport: { width: 900, height: 900 } });
  try {
    await harness.register(staticFiles, {
      root: path.resolve('node_modules/pdfjs-dist/build'),
      prefix: '/pdfjs/',
    });
    harness.get('/strikeouts.pdf', (_req, reply) =>
      reply.type('application/pdf').send(Buffer.from(strikePdf.buffer, strikePdf.byteOffset, strikePdf.byteLength)),
    );
    harness.get('/', (_req, reply) =>
      reply.type('text/html').send(`<!doctype html><html><body><canvas id="c"></canvas>
<script type="module">
import * as pdfjsLib from '/pdfjs/pdf.mjs';
pdfjsLib.GlobalWorkerOptions.workerSrc = '/pdfjs/pdf.worker.mjs';
window.checkStrikeouts = async () => {
  const task = pdfjsLib.getDocument({ url: '/strikeouts.pdf' });
  const doc = await task.promise;
  const results = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const pdfPage = await doc.getPage(p);
    const viewport = pdfPage.getViewport({ scale: 1 });
    const canvas = document.getElementById('c');
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await pdfPage.render({
      canvasContext: ctx,
      viewport,
      annotationMode: pdfjsLib.AnnotationMode.ENABLE,
    }).promise;
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, count = 0;
    for (let y = 0; y < canvas.height; y++) {
      for (let x = 0; x < canvas.width; x++) {
        const at = (y * canvas.width + x) * 4;
        const r = img[at], g = img[at + 1], b = img[at + 2];
        if (r > 170 && g < 110 && b < 110) {
          count++;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    results.push({
      page: p,
      rotate: pdfPage.rotate,
      width: canvas.width,
      height: canvas.height,
      count,
      minX,
      maxX,
      minY,
      maxY,
    });
  }
  await task.destroy();
  return results;
};
</script></body></html>`),
    );
    const harnessOrigin = await harness.listen({ host: '127.0.0.1', port: 0 });
    await page.goto(harnessOrigin);
    const results = await page.evaluate(() => window.checkStrikeouts());
    assert.equal(results.length, 4);
    for (const r of results) {
      assert.ok(r.count > 50, `PDF.js rotation ${r.rotate}°: expected visible red strikeout pixels, got ${r.count}`);
      const spanX = r.maxX - r.minX + 1;
      const spanY = r.maxY - r.minY + 1;
      assert.ok(
        spanX > spanY * 10,
        `PDF.js rotation ${r.rotate}°: strikeout must be horizontal (spanX=${spanX} vs spanY=${spanY})`,
      );
      const normX0 = r.minX / r.width;
      const normX1 = r.maxX / r.width;
      const normCy = ((r.minY + r.maxY) / 2) / r.height;
      assert.ok(
        Math.abs(normX0 - 0.2) < 0.03 && Math.abs(normX1 - 0.7) < 0.03,
        `PDF.js rotation ${r.rotate}° horizontal extent [${normX0.toFixed(3)}, ${normX1.toFixed(3)}]`,
      );
      assert.ok(
        Math.abs(normCy - 0.42) < 0.03,
        `PDF.js rotation ${r.rotate}° vertical center ${normCy.toFixed(3)}`,
      );
    }
  } finally {
    await page.close();
    await harness.close();
  }
}

async function startFixtureServer() {
  const store = new Store(':memory:');
  const manuscripts = new Manuscripts();
  const workspace = new Workspace(
    store,
    new InertAgent(),
    async () => { throw new Error('Unexpected review call'); },
    Object.fromEntries(AGENT_IDS.filter(id => id !== 'codex').map(id => [id, new InertAgent()])),
  );
  store.saveProject({ id: 'paper', name: 'Paper', path: paperRoot, createdAt: 1 });
  const build = { status: 'ready', key: 'pdf', document: 'main.tex', pages: [[612, 792], [612, 792]], current: true };
  manuscripts.state = async () => ({ build, document: 'main.tex' });
  manuscripts.pdf = (_id, key) => {
    if (key !== 'pdf') throw Object.assign(new Error('This manuscript preview is out of date. Refresh it and try again.'), { statusCode: 404 });
    return pdfPath;
  };
  manuscripts.document = async () => 'main.tex';
  manuscripts.documentOf = () => 'main.tex';
  manuscripts.currentKey = () => 'pdf';
  manuscripts.pageCount = async () => 2;
  manuscripts.reanchor = async (_session, _root, notes) => notes;
  manuscripts.words = async (_id, _key, pageIndex) => words[pageIndex];
  manuscripts.noteSections = async (_id, _key, notes) => ({
    sections: [{ id: 'intro', title: 'Introduction', level: 1, notes: notes.map(n => n.id) }],
    contexts: {},
    unplaced: 0,
  });

  const updates = new Updates({
    root: process.cwd(),
    data: process.env.PAPILOT_DATA,
    version: 'test',
    port: 0,
    supported: false,
    busy: () => false,
    shutdown() {},
    latest: async () => null,
    install: async () => '',
  });
  const diagnostics = new Diagnostics(async () => ({ version: 'test', ok: true, checks: [] }));
  const listener = { kind: 'local', port: 0, publicOrigin: '', owner: '' };
  const server = await buildApp({ precompileIdleMs: 600_000,
    store,
    workspace,
    updates,
    diagnostics,
    systemRequirements: async () => readyRequirements,
    latexInstallation: async () => null,
    phitexVersion: async () => null,
    manuscripts,
    csrf: 'pdf-import-ui-csrf',
    serialGit: gitQueue(),
    dist: path.resolve('dist'),
    version: 'test',
    listener,
  });
  await server.listen({ host: '127.0.0.1', port: 0 });
  listener.port = server.server.address().port;
  const origin = `http://127.0.0.1:${listener.port}`;
  return {
    origin,
    store,
    async close() {
      updates.close();
      await manuscripts.stop();
      await server.close();
      workspace.close();
      store.close();
    },
  };
}

let browser;
try {
  const browserKind = process.env.PAPILOT_ANNOTATIONS_BROWSER === 'webkit' ? 'webkit' : 'chromium';
  browser = browserKind === 'webkit'
    ? await webkit.launch()
    : await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });

  // 1. Rendered PDF.js regression test for rotated StrikeOut /AP /N streams (0/90/180/270°).
  await verifyPdfJsRotatedStrikeouts(browser);

  // 2. Build real ISO 32000 annotated PDFs to upload through the real Fastify server.
  const annotatedPdf = await annotatePdf(pdfBytes, [
    {
      page: 0,
      rect: [0.16, 0.2, 0.56, 0.23],
      rects: [[0.16, 0.2, 0.56, 0.23]],
      comment: 'Clarify the introduction.',
      group: 'green',
      author: 'Ada',
    },
    {
      page: 0,
      rect: [0.64, 0.34, 0.652, 0.348],
      kind: 'point',
      comment: 'Verify notation here',
    },
  ]);

  // 3-page PDF with 1 valid annotation (page 0) and 1 out-of-range annotation (page 2 > 2-page manuscript).
  const threePage = await PDFDocument.load(pdfBytes);
  threePage.addPage([612, 792]);
  const partialMismatchPdf = await annotatePdf(await threePage.save(), [
    { page: 0, rect: [0.2, 0.5, 0.5, 0.54], comment: 'Check Figure 1 caption' },
    { page: 2, rect: [0.2, 0.2, 0.5, 0.25], comment: 'Out of range page 3' },
  ]);

  fs.mkdirSync('test-results', { recursive: true });
  const profiles = [
    { name: 'desktop-light', mobile: false, theme: 'light', viewport: { width: 1440, height: 900 } },
    { name: 'desktop-dark', mobile: false, theme: 'dark', viewport: { width: 1440, height: 900 } },
    { name: 'mobile-dark', mobile: true, theme: 'dark', viewport: { width: 390, height: 844 } },
  ];

  for (const profile of profiles) {
    const fixture = await startFixtureServer();
    const page = await browser.newPage({
      locale: 'en-US',
      reducedMotion: 'reduce',
      viewport: profile.viewport,
      hasTouch: profile.mobile,
      isMobile: profile.mobile,
    });
    await page.addInitScript(theme => {
      localStorage.setItem('papilot:language', 'en');
      localStorage.setItem('papilot:theme', theme);
      localStorage.setItem('papilot:project', 'paper');
      localStorage.setItem('papilot:task', '');
    }, profile.theme);

    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      await page.goto(fixture.origin);
      const shareButton = page.getByRole('button', { name: 'Share', exact: true });
      await expect(shareButton).toBeVisible();

      // Open Share menu and verify Export stays in Share while Import is NOT in Share.
      await shareButton.click();
      const exportItem = page.getByRole('menuitem', { name: 'Export PDF with notes', exact: true });
      await expect(exportItem).toBeVisible();
      await expect(exportItem).toBeDisabled();
      await expect(page.getByRole('menuitem', { name: 'Import notes from PDF…', exact: true })).toHaveCount(0);
      await page.keyboard.press('Escape');

      // Open My notes drawer: footer exposes a clearly labeled Import notes from PDF… button.
      const libraryButton = page.getByRole('button', { name: /^My notes(?: · .+)?$/ });
      await libraryButton.click();
      const library = page.getByRole('complementary', { name: 'PDF note library' });
      const importBtn = library.locator('.pdf-reading-notes-foot .notes-import-trigger');
      await expect(importBtn).toBeVisible();
      await expect(importBtn).toBeEnabled();
      await expect(importBtn).toHaveText('Import notes from PDF…');

      if (profile.name === 'desktop-light') {
        await page.screenshot({ animations: 'disabled', path: 'test-results/pdf-annotation-import-menu-desktop-light.png' });
      }

      // Upload annotated PDF via the My notes footer Import button -> real Fastify POST /annotations/import.
      const [chooser] = await Promise.all([
        page.waitForEvent('filechooser'),
        importBtn.click(),
      ]);
      await chooser.setFiles({
        name: 'coauthor-annotated.pdf',
        mimeType: 'application/pdf',
        buffer: Buffer.from(annotatedPdf),
      });

      const statusToast = library.locator('.notes-import-status[role="status"]');
      await expect(statusToast).toBeVisible();
      await expect(statusToast).toContainText('Imported 2 notes');

      await expect(page.locator('.note-layer .note-tag')).toHaveCount(2);
      await expect(page.locator('.note-layer .note-mark')).toHaveCount(1);
      await expect(page.locator('.note-layer .note-point')).toHaveCount(1);

      // Both imported notes appear live inside My notes, and footer Import stays visible.
      await expect(library.getByText('Clarify the introduction.')).toBeVisible();
      await expect(library.getByText('Verify notation here')).toBeVisible();
      await expect(importBtn).toBeVisible();

      await page.screenshot({ animations: 'disabled', path: `test-results/pdf-annotation-import-${profile.name}.png` });

      // Dismiss the status notice with its accessible button.
      await statusToast.getByRole('button', { name: 'Dismiss notice', exact: true }).click();
      await expect(statusToast).toHaveCount(0);

      // Exercise duplicate detection, round-trip reply updates, and partial page mismatch reporting on desktop-light.
      if (profile.name === 'desktop-light') {
        // Re-import identical PDF via My notes footer button -> all duplicates.
        const [reChooser] = await Promise.all([
          page.waitForEvent('filechooser'),
          importBtn.click(),
        ]);
        await reChooser.setFiles({
          name: 'coauthor-annotated.pdf',
          mimeType: 'application/pdf',
          buffer: Buffer.from(annotatedPdf),
        });
        await expect(statusToast).toBeVisible();
        await expect(statusToast).toContainText('All annotations in this PDF are already present');
        await expect(page.locator('.note-layer .note-tag')).toHaveCount(2);

        // Export via real GET /annotated.pdf, add an /IRT reply to the highlight note, and re-import -> updates existing note!
        const exportedRes = await fetch(`${fixture.origin}/api/projects/paper/manuscript/annotated.pdf?key=pdf`);
        assert.equal(exportedRes.status, 200);
        const exportedDoc = await PDFDocument.load(new Uint8Array(await exportedRes.arrayBuffer()));
        const p0 = exportedDoc.getPage(0);
        const p0Annots = p0.node.Annots();
        let targetRef = null;
        for (let i = 0; i < p0Annots.size(); i++) {
          const ref = p0Annots.get(i);
          if (!(ref instanceof PDFRef)) continue;
          const dict = exportedDoc.context.lookup(ref, PDFDict);
          if (decodePdfText(dict.get(PDFName.of('Contents')), exportedDoc.context).includes('Clarify the introduction.')) {
            targetRef = ref;
            break;
          }
        }
        assert.ok(targetRef, 'exported highlight annotation found');
        p0.node.addAnnot(exportedDoc.context.register(exportedDoc.context.obj({
          Type: 'Annot',
          Subtype: 'Text',
          Rect: [50, 500, 72, 522],
          IRT: targetRef,
          T: PDFString.of('Bob'),
          Contents: PDFHexString.fromText('Added more background here.'),
        })));
        const repliedPdf = await exportedDoc.save();

        const [replyChooser] = await Promise.all([
          page.waitForEvent('filechooser'),
          importBtn.click(),
        ]);
        await replyChooser.setFiles({
          name: 'replied.pdf',
          mimeType: 'application/pdf',
          buffer: Buffer.from(repliedPdf),
        });
        await expect(statusToast).toBeVisible();
        await expect(statusToast).toContainText('Updated 1 note · 1 note already present');
        await expect(library.getByText(/Added more background here\./)).toBeVisible();
        await expect(page.locator('.note-layer .note-tag')).toHaveCount(2);

        // Partial page mismatch: 1 new note imported + 1 out-of-range note skipped.
        const [mismatchChooser] = await Promise.all([
          page.waitForEvent('filechooser'),
          importBtn.click(),
        ]);
        await mismatchChooser.setFiles({
          name: 'partial-mismatch.pdf',
          mimeType: 'application/pdf',
          buffer: Buffer.from(partialMismatchPdf),
        });
        await expect(statusToast).toBeVisible();
        await expect(statusToast).toContainText('Imported 1 note · 1 note skipped (page out of range)');
        await expect(page.locator('.note-layer .note-tag')).toHaveCount(3);

        // All-out-of-range PDF: must report the exact numerical skipped count rather than a generic message.
        const allOutOfRangeDoc = await PDFDocument.create();
        for (let i = 0; i < 4; i++) allOutOfRangeDoc.addPage([612, 792]);
        const allOutOfRangePdf = await annotatePdf(await allOutOfRangeDoc.save(), [
          { page: 2, rect: [0.1, 0.2, 0.5, 0.24], rects: [[0.1, 0.2, 0.5, 0.24]], comment: 'Page 3 note' },
          { page: 3, rect: [0.1, 0.2, 0.5, 0.24], rects: [[0.1, 0.2, 0.5, 0.24]], comment: 'Page 4 note' },
        ]);
        const [outChooser] = await Promise.all([
          page.waitForEvent('filechooser'),
          importBtn.click(),
        ]);
        await outChooser.setFiles({
          name: 'all-out-of-range.pdf',
          mimeType: 'application/pdf',
          buffer: Buffer.from(allOutOfRangePdf),
        });
        await expect(statusToast).toBeVisible();
        await expect(statusToast).toContainText('2 notes skipped (page out of range)');
        await expect(page.locator('.note-layer .note-tag')).toHaveCount(3);
      }

      assert.deepEqual(errors, []);
    } finally {
      await page.close();
      await fixture.close();
    }
  }
  console.log(`PDF annotation import & rotated StrikeOut PDF.js checks passed (${browserKind}).`);
} finally {
  await browser?.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
