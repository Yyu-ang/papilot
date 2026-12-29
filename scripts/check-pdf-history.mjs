import { readyRequirements } from './required-tools-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';

// Automatic PDF jump navigation history: internal links, Contents, page input,
// Find in PDF (same-page & cross-page), slow async destination race, nearby
// notes / smooth showPlace suppression, toolbar buttons, keyboard shortcuts,
// mouse side buttons (empty stack preventDefault & Electron app-command dedup
// in both orders), hovered comparison sibling pane, recompilation coalescing,
// dark theme, and 390px + 320px single-row mobile toolbar layout.
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-pdf-history-'));
const server = Fastify();
let browser;
try {
  const tex5 = String.raw`\documentclass[a4paper]{article}
\usepackage{amsmath}
\usepackage[colorlinks]{hyperref}
\begin{document}
\hypertarget{rule}{}\section{Introduction}
Opening text on page one. See Equation~\eqref{eq:energy} and citation~\cite{reader}. See \hyperlink{rule}{Rule}.

\vspace*{0.55\textheight}
\noindent SamePageBottomToken appears lower on page one.
\clearpage
\section{Equations}
\begin{equation}\label{eq:energy}E = mc^2\end{equation}
Jump onward to citation~\cite{reader}.
\clearpage
\section{Method}
UniqueFindToken appears only on page three.
\clearpage
\section{Discussion}
Discussion content on page four.
\clearpage
\section{References}
\begin{thebibliography}{9}
\bibitem{reader}Ada Reader. Jump history in practice. 2026.
\end{thebibliography}
\end{document}
`;
  const tex2 = String.raw`\documentclass[a4paper]{article}
\usepackage[colorlinks]{hyperref}
\begin{document}
\section{Shortened Draft}
Recompiled manuscript with only two pages.
\clearpage
\section{Second Page}
Final page after recompilation.
\end{document}
`;
  fs.writeFileSync(path.join(fixture, 'main.tex'), tex5);
  for (let pass = 0; pass < 2; pass++) execFileSync('pdflatex', ['-interaction=batchmode', '-halt-on-error', 'main.tex'], { cwd: fixture });
  const pdf5 = fs.readFileSync(path.join(fixture, 'main.pdf'));

  fs.writeFileSync(path.join(fixture, 'short.tex'), tex2);
  for (let pass = 0; pass < 2; pass++) execFileSync('pdflatex', ['-interaction=batchmode', '-halt-on-error', 'short.tex'], { cwd: fixture });
  const pdf2 = fs.readFileSync(path.join(fixture, 'short.pdf'));

  fs.mkdirSync('test-results', { recursive: true });
  await server.register(staticFiles, { root: path.resolve('dist') });
  const origin = await server.listen({ host: '127.0.0.1', port: 0 });
  browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
  const errors = [];

  async function open({ theme = 'light', platform = 'MacIntel', viewport = { width: 1440, height: 900 }, isMobile = false, hasTouch = false, desktopBridge = false, withNotesAndProblems = false } = {}) {
    const page = await browser.newPage({ locale: 'en-US', viewport, isMobile, hasTouch });
    await page.addInitScript(({ theme, platform, desktopBridge }) => {
      localStorage.setItem('papilot:language', 'en');
      localStorage.setItem('papilot:theme', theme);
      Object.defineProperty(navigator, 'platform', { value: platform, configurable: true });
      // Allow tests to delay PDF.js GetDestination and GetTextContent worker requests deterministically.
      window.__delayPdfDestMs = 0;
      window.__delayPdfTextMs = 0;
      window.__delayPdfTextPage = null;
      window.__delayedPdfTextCount = 0;
      window.__delayedPdfTextPages = [];
      const origPostMessage = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (message, ...rest) {
        const destDelay = Number(window.__delayPdfDestMs || 0);
        if (destDelay > 0 && message && typeof message === 'object' && message.action === 'GetDestination') {
          setTimeout(() => origPostMessage.call(this, message, ...rest), destDelay);
          return;
        }
        const textDelay = Number(window.__delayPdfTextMs || 0);
        if (textDelay > 0 && message && typeof message === 'object' && message.action === 'GetTextContent') {
          const pageIndex = message.data && typeof message.data.pageIndex === 'number' ? message.data.pageIndex : null;
          const targetPage = window.__delayPdfTextPage;
          if (targetPage === null || pageIndex === targetPage) {
            window.__delayedPdfTextCount += 1;
            if (pageIndex !== null) window.__delayedPdfTextPages.push(pageIndex);
            setTimeout(() => origPostMessage.call(this, message, ...rest), textDelay);
            return;
          }
        }
        return origPostMessage.call(this, message, ...rest);
      };
      if (desktopBridge) {
        const listeners = new Set();
        window.papilotDesktop = {
          onNavigate(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        };
        window.__emitDesktopNavigate = direction => {
          for (const listener of [...listeners]) listener(direction);
        };
      }
    }, { theme, platform, desktopBridge });
    page.on('pageerror', error => errors.push(error.message));

    let currentPdf = pdf5;
    let currentKey = 'build-1';
    let currentPages = Array.from({ length: 5 }, () => [595, 842]);
    let currentDocument = 'main.tex';
    const state = { version: 'test', projects: [{ id: 'paper', name: 'Paper', path: fixture }], tasks: [], requests: [], runtime: { connected: true, authenticated: true, models: [] } };
    const git = { branch: 'main', files: [] };
    const version = { hash: '1111111111111111111111111111111111111111', message: 'Saved draft', author: 'Test', date: 1700000000000 };
    const annotations = withNotesAndProblems ? [
      { id: 'note-near', key: 'build-1', document: 'main.tex', page: 0, rect: [0.68, 0.08, 0.88, 0.12], rects: [[0.68, 0.08, 0.88, 0.12]], quote: 'Opening text', comment: 'Nearby right-column note', createdAt: 1 },
      { id: 'note-same-page-bottom', key: 'build-1', document: 'main.tex', page: 0, rect: [0.15, 0.42, 0.45, 0.46], rects: [[0.15, 0.42, 0.45, 0.46]], quote: 'Same page mid-lower note', comment: 'Smooth same-page note', createdAt: 2 },
      { id: 'note-far', key: 'build-1', document: 'main.tex', page: 3, rect: [0.15, 0.15, 0.45, 0.2], rects: [[0.15, 0.15, 0.45, 0.2]], quote: 'Discussion content', comment: 'Far page four note', createdAt: 3 },
    ] : [];

    await page.route('**/api/**', async route => {
      const url = new URL(route.request().url()), json = value => route.fulfill({ json: value });
      if (url.pathname === '/api/task-center') return json({ tasks: [], active: 0 });
      if (url.pathname === '/api/state') return json(state);
      if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
      if (url.pathname === '/api/runtime/requirements') return json(readyRequirements);
      if (url.pathname === '/api/updates') return json({ currentVersion: 'test', latestVersion: null, phase: 'idle', checkedAt: 1, error: null, canUpdate: false });
      if (url.pathname.endsWith('/files')) return json({ document: currentDocument, files: [{ path: 'main.tex', name: 'main.tex' }, { path: 'short.tex', name: 'short.tex' }] });
      if (url.pathname.endsWith('/skills')) return json({ skills: [] });
      if (url.pathname.endsWith('/git')) return json(git);
      if (url.pathname.endsWith('/git/overview')) return json({ worktrees: [], commits: [], truncated: false });
      if (url.pathname.endsWith('/git/history')) return json({ versions: [version], next: null });
      if (url.pathname.endsWith(`/git/history/${version.hash}`)) return json({ version, files: [{ path: 'main.tex', status: 'M' }] });
      if (url.pathname.endsWith(`/git/history/${version.hash}/compare`)) {
        return json({
          oldKey: 'old-build-1',
          currentKey,
          currentTree: 'tree-1',
          document: 'main.tex',
          differences: [{ before: [{ page: 0, rects: [[0.1, 0.1, 0.3, 0.13]] }], after: [{ page: 0, rects: [[0.1, 0.1, 0.3, 0.13]] }] }],
        });
      }
      if (url.pathname.endsWith(`/git/history/${version.hash}/manuscript.pdf`)) return route.fulfill({ contentType: 'application/pdf', body: pdf5 });
      if (url.pathname.endsWith('/manuscript')) {
        return json({
          git,
          build: {
            status: 'ready',
            key: currentKey,
            document: currentDocument,
            pages: currentPages,
            ...(withNotesAndProblems ? { problems: { errors: 0, warnings: 2, minor: 0 } } : {}),
          },
          annotations,
        });
      }
      if (url.pathname.endsWith('/manuscript/problems')) {
        return json({
          status: 'ready',
          key: currentKey,
          log: true,
          problems: [
            { kind: 'other', severity: 'warning', message: 'Nearby right-side warning', file: 'main.tex', line: 5, page: 0, rect: [0.68, 0.09, 0.88, 0.12] },
            { kind: 'other', severity: 'warning', message: 'Page two smooth warning', file: 'main.tex', line: 42, page: 1, rect: [0.15, 0.25, 0.45, 0.29] },
          ],
        });
      }
      if (url.pathname.endsWith('/manuscript.pdf')) return route.fulfill({ contentType: 'application/pdf', body: currentPdf });
      if (url.pathname.endsWith('/manuscript/words')) return route.fulfill({ status: 404, json: { error: 'Use PDF text' } });
      if (url.pathname === '/api/quick-notes') return json({ quickNotes: null });
      if (url.pathname === '/api/note-alternatives') return json({ noteAlternatives: true, noteAlternativeRange: 'few' });
      if (url.pathname === '/api/indirect-changes') return json({ indirectChanges: false });
      throw Error(`Unexpected fixture request ${url.pathname}`);
    });

    await page.goto(origin);
    await page.locator('.page[data-page-number="1"] .linkAnnotation[data-internal-link] a').first().waitFor();
    const toolbar = page.locator('.manuscript-pages .pdf-toolbar');
    const back = toolbar.getByRole('button', { name: 'Back in PDF', exact: true });
    const forward = toolbar.getByRole('button', { name: 'Forward in PDF', exact: true });
    const pageNumber = toolbar.getByRole('textbox', { name: 'Page number', exact: true });
    const container = page.locator('.manuscript-pages .pdf-container');
    const links = page.locator('.page[data-page-number="1"] .linkAnnotation[data-internal-link] a');

    return {
      page, toolbar, back, forward, pageNumber, container, links,
      recompileShorter() {
        currentPdf = pdf2;
        currentKey = 'build-2';
        currentPages = Array.from({ length: 2 }, () => [595, 842]);
      },
      restoreLongPdf() {
        currentPdf = pdf5;
        currentKey = 'build-3';
        currentPages = Array.from({ length: 5 }, () => [595, 842]);
      },
      switchDocument() {
        currentDocument = 'short.tex';
        currentPdf = pdf2;
        currentKey = 'build-short';
        currentPages = Array.from({ length: 2 }, () => [595, 842]);
      },
    };
  }

  // A link to a nearby rule is deliberate even inside the usual threshold
  // for automatic movement. Both directions must retain the exact location.
  const nearby = await open({});
  try {
    const { container, links, back, forward, pageNumber } = nearby;
    const scroll = () => container.evaluate(el => el.scrollTop);
    const start = await scroll();
    await links.nth(2).click();
    await expect(back).toBeEnabled();
    const end = await scroll();
    assert.ok(end - start > 5 && end - start < await container.evaluate(el => el.clientHeight / 4), 'short same-page link jump');
    await expect(pageNumber).toHaveValue('1');
    await expect(forward).toHaveCount(0);
    await back.click();
    await expect.poll(async () => Math.abs(await scroll() - start)).toBeLessThan(2);
    await forward.click();
    await expect.poll(async () => Math.abs(await scroll() - end)).toBeLessThan(2);
    await expect(forward).toHaveCount(0);
  } finally { await nearby.page.close(); }

  // 1. Desktop light: empty-stack Mouse4/5 preventDefault, nearby notes/showPlace,
  // same-page Find, slow async link race, links, Contents, page input focus restore,
  // cross-page Find, Electron dedup (both orders), recompilation coalescing, hovered comparison pane.
  const desktop = await open({ theme: 'light', platform: 'MacIntel', desktopBridge: true, withNotesAndProblems: true });
  try {
    const { page, toolbar, back, forward, pageNumber, container, links } = desktop;
    await expect(back).toHaveCount(0);
    await expect(forward).toHaveCount(0);
    assert.ok(await toolbar.evaluate(el => el.clientHeight < 55), 'Desktop PDF toolbar stays on one row');
    const viewport = page.viewportSize();
    await page.setViewportSize({ ...viewport, width: 1840 });
    await expect(toolbar.locator('.version-status')).toBeVisible();
    await expect(toolbar.locator('.preview-mode-selector')).toHaveCount(0);
    await expect(toolbar.locator('.pdf-modes button')).toHaveCount(4);
    assert.ok(await toolbar.evaluate(el => el.clientHeight < 55), 'Four modes fit beside the version status');
    await page.setViewportSize(viewport);

    const dispatchMouseSide = (target, button) => target.evaluate((el, button) => {
      const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button });
      const up = new MouseEvent('mouseup', { bubbles: true, cancelable: true, button });
      const aux = new MouseEvent('auxclick', { bubbles: true, cancelable: true, button });
      el.dispatchEvent(down);
      el.dispatchEvent(up);
      el.dispatchEvent(aux);
      return { downPrevented: down.defaultPrevented, upPrevented: up.defaultPrevented, auxPrevented: aux.defaultPrevented };
    }, button);

    // Finding 1: Mouse4/5 over an eligible PDF reader with empty Back/Forward stacks
    // MUST still call preventDefault() so the browser never navigates away from Papilot.
    const emptyBackMouse = await dispatchMouseSide(container, 3);
    assert.deepEqual(emptyBackMouse, { downPrevented: true, upPrevented: true, auxPrevented: true });
    const emptyForwardMouse = await dispatchMouseSide(container, 4);
    assert.deepEqual(emptyForwardMouse, { downPrevented: true, upPrevented: true, auxPrevented: true });
    await expect(pageNumber).toHaveValue('1');

    // Finding 5: Nearby right-column note (`goToNote`) and smooth nearby `showPlace`
    // must NOT create spurious Back entries.
    await toolbar.getByRole('button', { name: /^My notes/ }).click();
    await page.getByRole('complementary', { name: 'PDF note library' }).getByRole('button', { name: 'Show note 1 on the page', exact: true }).click();
    await page.waitForTimeout(150);
    await expect(back).toHaveCount(0);

    // Smooth showPlace from a nearby warning on page 1 must not push Back either.
    await toolbar.locator('.problems-button').click();
    await page.getByRole('dialog', { name: 'Compilation problems' }).getByText('Nearby right-side warning').click();
    await page.waitForTimeout(150);
    await expect(back).toHaveCount(0);

    // R2-2 / R3-2: Pressing toolbar Back OR Mouse4 Back immediately during a smooth
    // showPlace jump to a page-2 warning cancels the smooth scroll, returns to page 1,
    // and preserves Forward to page 2.
    await toolbar.locator('.problems-button').click();
    await page.getByRole('dialog', { name: 'Compilation problems' }).getByText('Page two smooth warning').click();
    await back.click();
    await page.waitForTimeout(250);
    await expect(pageNumber).toHaveValue('1');
    await expect(back).toBeDisabled();
    await expect(forward).toBeEnabled();
    await forward.click();
    await expect(pageNumber).toHaveValue('2');
    await back.click();
    await expect(pageNumber).toHaveValue('1');
    await expect(back).toBeDisabled();

    // R4-1: Empty-stack Mouse5 (Forward) during a smooth warning jump must still
    // preventDefault() WITHOUT canceling the smooth scroll or losing Back history.
    await toolbar.locator('.problems-button').click();
    await page.getByRole('dialog', { name: 'Compilation problems' }).getByText('Page two smooth warning').click();
    await expect(back).toBeEnabled();
    await expect(forward).toHaveCount(0);
    const emptyForwardDuringSmooth = await dispatchMouseSide(container, 4);
    assert.deepEqual(emptyForwardDuringSmooth, { downPrevented: true, upPrevented: true, auxPrevented: true });
    await expect(pageNumber).toHaveValue('2');
    await expect(back).toBeEnabled();
    await expect(forward).toHaveCount(0);
    await back.click();
    await expect(pageNumber).toHaveValue('1');
    await expect(back).toBeDisabled();
    await expect(forward).toBeEnabled();

    // Mouse4 side button during smooth warning jump must also preserve Forward.
    await toolbar.locator('.problems-button').click();
    await page.getByRole('dialog', { name: 'Compilation problems' }).getByText('Page two smooth warning').click();
    await expect(back).toBeEnabled();
    await container.evaluate(el => {
      el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 3 }));
      el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 3 }));
      el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 3 }));
    });
    await page.waitForTimeout(250);
    await expect(pageNumber).toHaveValue('1');
    await expect(back).toBeDisabled();
    await expect(forward).toBeEnabled();

    // R3-3 / R4-2 / R4-4: Smooth same-page goToNote jump (from top of page 1 to a bottom-of-page-1
    // note, with no instant page-switch scroll) restores reader focus so Meta+[ immediately cancels
    // the smooth scroll, returns to the top of page 1, and preserves Forward to the note.
    await container.evaluate(el => { el.scrollTop = 20; });
    await page.waitForTimeout(100);
    await toolbar.getByRole('button', { name: /^My notes/ }).click();
    await page.getByRole('complementary', { name: 'PDF note library' }).getByRole('button', { name: 'Show note 2 on the page', exact: true }).click();
    await expect(back).toBeEnabled();
    await page.keyboard.press('Meta+BracketLeft');
    await page.waitForTimeout(250);
    await expect.poll(() => container.evaluate(el => el.scrollTop)).toBeLessThan(80);
    await expect(pageNumber).toHaveValue('1');
    await expect(back).toBeDisabled();
    await expect(forward).toBeEnabled();
    await forward.click();
    await expect.poll(() => container.evaluate(el => el.scrollTop)).toBeGreaterThan(260);
    await back.click();
    await expect.poll(() => container.evaluate(el => el.scrollTop)).toBeLessThan(80);
    await expect(back).toBeDisabled();

    // Far note on page 4 DOES push a Back entry; even after the page-4 non-modal note card
    // mounts and takes focus, keyboard Meta+[ still returns to page 1 immediately.
    await toolbar.getByRole('button', { name: /^My notes/ }).click();
    await page.getByRole('complementary', { name: 'PDF note library' }).getByRole('button', { name: 'Show note 3 on the page', exact: true }).click();
    await expect(back).toBeEnabled();
    const note3Card = page.getByRole('dialog', { name: 'PDF note 3', exact: true });
    await expect(note3Card).toBeVisible();
    await expect(note3Card).toBeFocused();
    await page.keyboard.press('Meta+BracketLeft');
    await expect(pageNumber).toHaveValue('1');
    await expect(back).toBeDisabled();

    // Finding 3 & R4-2: Same-page Find jump (top of page 1 -> bottom of page 1) pushes a Back entry,
    // and closing Find with either Close search button or Escape restores reader focus for Meta+[.
    await container.evaluate(el => { el.scrollTop = 20; });
    await page.waitForTimeout(100);
    await page.locator('.pdf-rail').getByRole('button', { name: 'Find in PDF', exact: true }).click();
    const findInput = page.getByRole('textbox', { name: 'Search the PDF', exact: true });
    await findInput.fill('SamePageBottomToken');
    await expect.poll(() => container.evaluate(el => el.scrollTop)).toBeGreaterThan(300);
    await expect(pageNumber).toHaveValue('1');
    await expect(back).toBeEnabled();
    await page.getByRole('button', { name: 'Close search', exact: true }).click();
    await page.keyboard.press('Meta+BracketLeft');
    await expect.poll(() => container.evaluate(el => el.scrollTop)).toBeLessThan(80);
    await expect(pageNumber).toHaveValue('1');
    await expect(back).toBeDisabled();
    await expect(forward).toBeEnabled();

    // Closing Find via Escape also restores reader focus so Meta+[ works immediately.
    await page.locator('.pdf-rail').getByRole('button', { name: 'Find in PDF', exact: true }).click();
    await findInput.fill('SamePageBottomToken');
    await expect.poll(() => container.evaluate(el => el.scrollTop)).toBeGreaterThan(300);
    await expect(back).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(findInput).toHaveCount(0);
    await page.keyboard.press('Meta+BracketLeft');
    await expect.poll(() => container.evaluate(el => el.scrollTop)).toBeLessThan(80);
    await expect(back).toBeDisabled();
    await expect(forward).toBeEnabled();

    // R2-3 / R3-4: Nearby same-page Find (match already ~7px from current scrollTop) must NOT
    // push a spurious Back entry or clear existing Forward history once the match actually renders.
    await forward.click();
    await expect.poll(() => container.evaluate(el => el.scrollTop)).toBeGreaterThan(300);
    const matchTop = await container.evaluate(el => el.scrollTop);
    await back.click();
    await expect.poll(() => container.evaluate(el => el.scrollTop)).toBeLessThan(80);
    await expect(forward).toBeEnabled();
    await container.evaluate((el, target) => { el.scrollTop = target + 7; }, matchTop);
    await page.waitForTimeout(100);
    await page.locator('.pdf-rail').getByRole('button', { name: 'Find in PDF', exact: true }).click();
    await findInput.fill('SamePageBottomToken');
    await expect(page.locator('.pdf-find-count')).toHaveText('1 of 1');
    await expect(page.locator('.textLayer .highlight.selected').first()).toBeVisible();
    await page.waitForTimeout(150);
    await expect(back).toBeDisabled();
    await expect(forward).toBeEnabled();
    await page.getByRole('button', { name: 'Close search', exact: true }).click();
    await container.evaluate(el => { el.scrollTop = 0; });
    await page.waitForTimeout(100);

    // Internal link jump: page 1 -> page 2.
    const forwardBeforeJump = await forward.boundingBox();
    await links.nth(0).click();
    await expect(pageNumber).toHaveValue('2');
    await expect(back).toBeEnabled();
    await expect(forward).toHaveCount(0);

    await expect(back).toHaveText('');
    assert.ok(await toolbar.evaluate(el => el.clientHeight < 55), 'Back arrow fits on the desktop toolbar');
    await toolbar.screenshot({ path: 'test-results/pdf-history-after-link.png' });

    // Finding 4: Slow async destination link followed by immediate Back must NOT
    // override Back or mutate history when the stale destination resolves later.
    const page2Link = page.locator('.page[data-page-number="2"] .linkAnnotation[data-internal-link] a').first();
    await page2Link.waitFor();
    await page.evaluate(() => { window.__delayPdfDestMs = 350; });
    await page2Link.click();
    await back.click();
    await expect(pageNumber).toHaveValue('1');
    await expect(back).toBeDisabled();
    await expect(forward).toBeEnabled();
    await page.waitForTimeout(550);
    assert.deepEqual(await forward.boundingBox(), forwardBeforeJump, 'Forward stays in place after Back');
    await page.evaluate(() => { window.__delayPdfDestMs = 0; });
    await expect(pageNumber).toHaveValue('1');
    await expect(back).toBeDisabled();
    await expect(forward).toBeEnabled();

    // Toolbar Forward -> page 2.
    const backBeforeForward = await back.boundingBox();
    await forward.click();
    await expect(pageNumber).toHaveValue('2');
    await expect(back).toBeEnabled();
    await expect(forward).toHaveCount(0);
    assert.deepEqual(await back.boundingBox(), backBeforeForward, 'Back stays in place after Forward');

    // Contents jump: page 2 -> page 4.
    await toolbar.getByRole('button', { name: 'Contents', exact: true }).click();
    await page.getByRole('menu', { name: 'Contents', exact: true }).getByRole('menuitemradio', { name: /^Discussion/ }).click();
    await expect(pageNumber).toHaveValue('4');

    // Keyboard shortcuts on macOS: Cmd+[ / Cmd+] and Alt+ArrowLeft / Alt+ArrowRight.
    await container.focus();
    await page.keyboard.press('Meta+[');
    await expect(pageNumber).toHaveValue('2');
    await expect(back).toBeEnabled();
    await expect(forward).toBeEnabled();
    await page.screenshot({ path: 'test-results/pdf-history-desktop-light.png' });

    await page.keyboard.press('Alt+ArrowLeft');
    await expect(pageNumber).toHaveValue('1');
    await page.keyboard.press('Meta+]');
    await expect(pageNumber).toHaveValue('2');
    await page.keyboard.press('Alt+ArrowRight');
    await expect(pageNumber).toHaveValue('4');

    // Shortcuts must pause while typing in an editable input (Page number input).
    await pageNumber.focus();
    await page.keyboard.press('Alt+ArrowLeft');
    await expect(pageNumber).toHaveValue('4');

    // Finding 7: Page input Enter restores focus to .pdf-container so Cmd+[ immediately works,
    // and clears Forward stack.
    await container.focus();
    await page.keyboard.press('Meta+[');
    await expect(pageNumber).toHaveValue('2');
    await expect(forward).toBeEnabled();
    await pageNumber.fill('5');
    await pageNumber.press('Enter');
    await expect(pageNumber).toHaveValue('5');
    await expect(back).toBeEnabled();
    await expect(forward).toHaveCount(0);
    await expect(container).toBeFocused();
    // Immediately press Cmd+[ without re-focusing container.
    await page.keyboard.press('Meta+[');
    await expect(pageNumber).toHaveValue('2');
    await page.keyboard.press('Meta+]');
    await expect(pageNumber).toHaveValue('5');

    // Cross-page Find in PDF jump: page 5 -> page 3.
    await page.locator('.pdf-rail').getByRole('button', { name: 'Find in PDF', exact: true }).click();
    await page.getByRole('textbox', { name: 'Search the PDF', exact: true }).fill('UniqueFindToken');
    await expect(pageNumber).toHaveValue('3');
    await page.getByRole('button', { name: 'Close search', exact: true }).click();

    // Finding 2A: Deduplicate DOM mouse side-button events and Electron app-command
    // in BOTH orders:
    // Order A: mousedown -> app-command -> mouseup (back stack is [1, 2, 5], currently on 3 -> must step ONCE to 5).
    const orderA = await container.evaluate(el => {
      const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 3 });
      el.dispatchEvent(down);
      window.__emitDesktopNavigate('back');
      const up = new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 3 });
      el.dispatchEvent(up);
      return { downPrevented: down.defaultPrevented, upPrevented: up.defaultPrevented };
    });
    assert.deepEqual(orderA, { downPrevented: true, upPrevented: true });
    await expect(pageNumber).toHaveValue('5');

    // Order B: mousedown -> mouseup -> app-command (back stack is [1, 2], currently on 5 -> must step ONCE to 2).
    const orderB = await container.evaluate(el => {
      const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 3 });
      el.dispatchEvent(down);
      const up = new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 3 });
      el.dispatchEvent(up);
      window.__emitDesktopNavigate('back');
      return { downPrevented: down.defaultPrevented, upPrevented: up.defaultPrevented };
    });
    assert.deepEqual(orderB, { downPrevented: true, upPrevented: true });
    await expect(pageNumber).toHaveValue('2');

    // Mouse5 Forward back to 5 and 3.
    const fwd1 = await dispatchMouseSide(container, 4);
    assert.deepEqual(fwd1, { downPrevented: true, upPrevented: true, auxPrevented: true });
    await expect(pageNumber).toHaveValue('5');
    const fwd2 = await dispatchMouseSide(container, 4);
    assert.deepEqual(fwd2, { downPrevented: true, upPrevented: true, auxPrevented: true });
    await expect(pageNumber).toHaveValue('3');

    // Finding 6: Recompiling the same document with fewer pages preserves, clamps,
    // coalesces duplicate stops, and skips equivalent clamped stops on Back.
    // Stack before recompile: back = [1, 2, 5], current = 3 -> shrunk to 2 pages.
    desktop.recompileShorter();
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(toolbar.locator('.pdf-pages')).toHaveText('/ 2');
    await expect(back).toBeEnabled();
    // Scroll to the top of page 2 (equivalent to the clamped page-2 stop);
    // clicking Back ONCE must skip all clamped page-2 duplicates and go straight to page 1.
    await container.evaluate(el => {
      const p2 = el.querySelector('.page[data-page-number="2"]');
      if (p2) el.scrollTop = p2.offsetTop;
    });
    await page.waitForTimeout(100);
    await back.click();
    await expect(pageNumber).toHaveValue('1');
    await expect(back).toBeDisabled();

    // Finding 2B: Hovered sibling pane inside History comparison dialog receives
    // desktop papilot:navigate even while the other pane holds focus, while a
    // blocking menu popover above it blocks navigation.
    desktop.restoreLongPdf();
    await page.locator('.git-link').click();
    await page.locator('.git-detail-switcher').getByRole('button', { name: 'Version history', exact: true }).click();
    await page.getByRole('button', { name: /Saved draft/ }).click();
    await page.getByRole('button', { name: 'Compare with current draft', exact: true }).click();
    const dialog = page.locator('dialog.history-comparison');
    const past = dialog.getByRole('region', { name: 'Saved version' });
    const current = dialog.getByRole('region', { name: 'Current draft' });
    const pastPage = past.getByRole('textbox', { name: 'Page number', exact: true });
    const currentPage = current.getByRole('textbox', { name: 'Page number', exact: true });
    const pastLink = past.locator('.page[data-page-number="1"] .linkAnnotation[data-internal-link] a').first();
    const currentLink = current.locator('.page[data-page-number="1"] .linkAnnotation[data-internal-link] a').first();
    await pastLink.waitFor();
    await currentLink.waitFor();
    await pastLink.click();
    await expect(pastPage).toHaveValue('2');
    await currentLink.click();
    await expect(currentPage).toHaveValue('2');
    // Focus Current draft pane, then hover Saved version pane.
    await current.locator('.pdf-container').focus();
    await expect(current.locator('.pdf-container')).toBeFocused();
    await past.locator('.pdf-container').hover();
    await page.evaluate(() => window.__emitDesktopNavigate('back'));
    await expect(pastPage).toHaveValue('1');
    await expect(currentPage).toHaveValue('2');
    // Opening a menu overlay blocks desktop navigation even while hovering Saved version.
    await current.getByRole('button', { name: 'Contents', exact: true }).click();
    await expect(page.getByRole('menu', { name: 'Contents', exact: true })).toBeVisible();
    await past.locator('.pdf-container').hover({ force: true });
    await page.evaluate(() => window.__emitDesktopNavigate('forward'));
    await expect(pastPage).toHaveValue('1');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
  } finally { await desktop.page.close(); }

  // 2. Desktop dark (non-macOS platform): Alt+ArrowLeft/Right work, Cmd+[ does not, dark styling verified.
  const dark = await open({ theme: 'dark', platform: 'Linux x86_64' });
  try {
    const { page, back, forward, pageNumber, container, links } = dark;
    await links.nth(1).click();
    await expect(back).toHaveAttribute('title', 'Back in PDF (Alt+←)');
    await expect(pageNumber).toHaveValue('5');
    await container.focus();
    // Cmd+[ is macOS-only and must not trigger on Linux/Windows.
    await page.keyboard.press('Meta+[');
    await expect(pageNumber).toHaveValue('5');
    await page.keyboard.press('Alt+ArrowLeft');
    await expect(pageNumber).toHaveValue('1');
    await expect(forward).toBeEnabled();
    await expect(forward).toHaveAttribute('title', 'Forward in PDF (Alt+→)');
    await page.screenshot({ path: 'test-results/pdf-history-desktop-dark.png' });
    await page.keyboard.press('Alt+ArrowRight');
    await expect(pageNumber).toHaveValue('5');
  } finally { await dark.page.close(); }

  // 3. Mobile viewport (390x844): Back appears after a jump, Forward after Back.
  const mobile = await open({ theme: 'light', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  try {
    const { page, toolbar, back, forward, pageNumber, links } = mobile;
    await expect(toolbar.locator('.pdf-history')).toBeHidden();
    await page.screenshot({ path: 'test-results/pdf-history-mobile-empty.png' });
    await links.nth(0).tap();
    await expect(pageNumber).toHaveValue('2');
    await expect(toolbar.locator('.pdf-history')).toBeVisible();
    await expect(back).toBeEnabled();
    await expect(back).toHaveText('');
    const toolbarBox = await toolbar.boundingBox(), backBox = await back.boundingBox();
    assert.ok(toolbarBox && toolbarBox.height <= 50, `Mobile toolbar stays compact (height=${toolbarBox?.height})`);
    assert.ok(backBox && backBox.width >= 34 && backBox.height >= 34, 'Mobile Back button keeps comfortable touch target');
    await page.screenshot({ path: 'test-results/pdf-history-mobile-active.png' });
    await back.tap();
    await expect(pageNumber).toHaveValue('1');
    await expect(forward).toBeEnabled();
  } finally { await mobile.page.close(); }

  // 5. R3-1 / R4-3: Fresh viewer delayed Find extraction (never cached yet) -> wait through PDF.js's
  // 250ms Find debounce until page 3's GetTextContent (index 2, containing UniqueFindToken) is actually
  // in flight -> Back -> Close Find -> wait for delayed extraction to resolve -> must stay on page 1.
  const delayed = await open({ theme: 'light' });
  try {
    const { page, back, forward, pageNumber, links } = delayed;
    await links.nth(0).click();
    await expect(pageNumber).toHaveValue('2');
    await expect(back).toBeEnabled();
    await page.locator('.pdf-rail').getByRole('button', { name: 'Find in PDF', exact: true }).click();
    await page.evaluate(() => { window.__delayPdfTextPage = 2; window.__delayPdfTextMs = 1200; window.__delayedPdfTextCount = 0; window.__delayedPdfTextPages = []; });
    await page.getByRole('textbox', { name: 'Search the PDF', exact: true }).fill('UniqueFindToken');
    // Wait for page 3 (0-based pageIndex 2) extraction to queue, then wait past PDF.js's
    // 250ms Find debounce so match navigation is genuinely armed while extraction is pending.
    await expect.poll(() => page.evaluate(() => window.__delayedPdfTextPages.includes(2)), { timeout: 5000 }).toBe(true);
    await page.waitForTimeout(320);
    await expect(pageNumber).toHaveValue('2');
    await back.click();
    await expect(pageNumber).toHaveValue('1');
    await expect(back).toBeDisabled();
    await expect(forward).toBeEnabled();
    // Close Find while page 3's 1200ms delayed extraction is still in flight.
    await page.getByRole('button', { name: 'Close search', exact: true }).click();
    await page.waitForTimeout(1150);
    await page.evaluate(() => { window.__delayPdfTextMs = 0; window.__delayPdfTextPage = null; });
    await expect(pageNumber).toHaveValue('1');
    await expect(back).toBeDisabled();
    await expect(forward).toBeEnabled();
  } finally { await delayed.page.close(); }

  // 4. Finding 8: Narrow mobile viewport (320x568) stays on a single row after navigation.
  const narrow = await open({ theme: 'light', viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true });
  try {
    const { page, toolbar, back, pageNumber, links } = narrow;
    await expect(toolbar.locator('.pdf-history')).toBeHidden();
    await links.nth(0).tap();
    await expect(pageNumber).toHaveValue('2');
    await expect(toolbar.locator('.pdf-history')).toBeVisible();
    await expect(back).toBeEnabled();
    const metrics = await toolbar.evaluate(el => {
      const box = el.getBoundingClientRect();
      const children = Array.from(el.children)
        .filter(child => !child.classList.contains('pdf-toolbar-spacer'))
        .map(child => child.getBoundingClientRect())
        .filter(rect => rect.width > 0 && rect.height > 0);
      const centers = children.map(rect => rect.top + rect.height / 2);
      return {
        height: box.height,
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        rowSpread: centers.length ? Math.max(...centers) - Math.min(...centers) : 0,
      };
    });
    assert.ok(metrics.height <= 50, `320px toolbar stays on one row (height=${metrics.height})`);
    assert.ok(metrics.rowSpread <= 6, `320px toolbar items align on a single row (spread=${metrics.rowSpread})`);
    assert.ok(metrics.scrollWidth <= metrics.clientWidth + 1, `320px toolbar does not overflow horizontally (${metrics.scrollWidth} > ${metrics.clientWidth})`);
    await page.screenshot({ path: 'test-results/pdf-history-mobile-320-active.png' });
  } finally { await narrow.page.close(); }

  assert.deepEqual(errors, []);
  console.log('PASS: PDF jump history works across links, same-page & cross-page Find, slow destination race, nearby notes, Contents, page input focus, toolbar buttons, keyboard shortcuts, mouse side buttons, Electron dedup, hovered comparison pane, recompilation coalescing, dark theme, and 390px/320px mobile.');
} finally {
  await browser?.close();
  await server.close();
  fs.rmSync(fixture, { recursive: true, force: true });
}
