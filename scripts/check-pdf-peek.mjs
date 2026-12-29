import { readyRequirements } from './required-tools-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PDFDict, PDFDocument, PDFName, PDFString } from 'pdf-lib';
import { execFileSync } from 'node:child_process';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, webkit, expect } from './playwright.mjs';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-pdf-peek-'));
const server = Fastify();
let browser;
try {
  function compile(name, source) {
    fs.writeFileSync(path.join(fixture, name + '.tex'), source);
    for (let pass = 0; pass < 2; pass++) execFileSync('pdflatex', ['-interaction=batchmode', '-halt-on-error', name + '.tex'], { cwd: fixture });
    return fs.readFileSync(path.join(fixture, name + '.pdf'));
  }
  const singlePage = compile('spacing', String.raw`\documentclass[a4paper]{article}
\usepackage{natbib,setspace}
\usepackage[colorlinks]{hyperref}
\begin{document}
Fixture sentence about citations.\par
\raggedright\hyphenpenalty=10000
\newcommand{\wrapped}{\noindent\makebox[.835\linewidth][l]{The first result is due to}\citet{types} in their paper.\par}
\wrapped
\onehalfspacing\wrapped
\doublespacing\wrapped
\linespread{2}\selectfont\wrapped
\singlespacing\hangindent=2em\hangafter=1\wrapped
\noindent\makebox[.72\linewidth][l]{A parenthetical citation}\citep{types} in their paper.\par
\doublespacing
\noindent\makebox[.72\linewidth][l]{The next result is due to}\citet{types} in a later paper.\par
\noindent See also \hyperlink{cite.types}{Cardelli}\\
An intervening line.\\
\hyperlink{cite.types}{Wegner}\par
\bigskip
\noindent\hyperlink{cite.types}{Cardelli}\par
\noindent See also \hyperlink{cite.types}{Wegner}\par
\indent\hspace{1.5em}\hyperlink{cite.types}{Cardelli}
\begin{thebibliography}{1}
\bibitem[Cardelli and Wegner(1985)]{types}L. Cardelli and P. Wegner. On understanding types, data abstraction, and polymorphism. 1985.
\end{thebibliography}
\vspace{-12pt}\appendix\section{Proofs} Extra text.
\end{document}
`);
  // On shorter Letter pages the phone shows more of page 3 than page 2
  // after jumping to the equation.
  const pdf = compile('main', String.raw`\documentclass[a4paper]{article}
\usepackage{amsmath}
\usepackage[colorlinks]{hyperref}
\begin{document}
\section{References in place}
Fixture sentence about references: check each target without leaving this line.

Equation~\eqref{eq:energy}, Table~\ref{tab:results}, Figure~\ref{fig:plot}, citation~\cite{reader}.

\noindent\makebox[.65\linewidth][s]{A wrapped citation:\hfill\hyperlink{cite.reader}{Ada}}\hspace{10pt}Side column\\
\hyperlink{cite.reader}{Reader}~\hyperlink{cite.reader}{2026}; \hyperlink{cite.after}{Later}~\hyperlink{cite.after}{2027}

\noindent The first reference to \hyperlink{cite.before}{Earlier} ends here.\\
See \hyperlink{cite.before}{Earlier} for a separate argument.

\href{https://example.com}{External website}
\clearpage
\section{Equation}
\vspace*{3cm}
Energy identity:
\begin{equation}\label{eq:energy}E=mc^2\end{equation}
\clearpage
\section{Table}
\vspace*{3cm}
\begin{table}[h]
\centering
\caption{Measured results}\label{tab:results}
\begin{tabular}{lrr}\hline
Method & Accuracy & Time \\\hline
Alpha & 98.4 & 12 \\
Beta & 96.1 & 18 \\\hline
\end{tabular}
\end{table}
\clearpage
\section{Figure}
\begin{figure}[h]
\centering
\fbox{\rule{0pt}{55pt}\rule{160pt}{0pt}}
\caption{A compact diagram}\label{fig:plot}
\end{figure}
\clearpage
\begin{thebibliography}{42}
\bibitem{before}Earlier Author. An unrelated paper. 2025.
\bibitem{reader}Ada Reader. Reading references in context. 2026.
\bibitem{after}Later Author. Another unrelated paper. 2027.
\end{thebibliography}
\end{document}
`);
  const brokenSource = await PDFDocument.load(pdf);
  const pages = brokenSource.getPages().map(page => [Math.round(page.getWidth()), Math.round(page.getHeight())]);
  const link = brokenSource.getPage(0).node.Annots().lookup(0, PDFDict);
  link.set(PDFName.of('A'), brokenSource.context.obj({ S: 'GoTo', D: PDFString.of('missing-destination') }));
  const brokenPdf = Buffer.from(await brokenSource.save());
  fs.mkdirSync('test-results', { recursive: true });
  await server.register(staticFiles, { root: path.resolve('dist') });
  const origin = await server.listen({ host: '127.0.0.1', port: 0 });
  browser = process.env.PAPILOT_PEEK_BROWSER === 'webkit' ? await webkit.launch({ headless: true }) : await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
  const errors = [];
  async function open({ single = null, broken = false, fallback = false, crop = false, theme = 'light', delayExcerptPage = null, ...options } = {}) {
    const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 900 }, ...options });
    await page.addInitScript(({ fallback, crop, theme, delayExcerptPage }) => {
      localStorage.setItem('papilot:language', 'en'); localStorage.setItem('papilot:theme', theme);
      if (fallback) Object.defineProperty(HTMLElement.prototype, 'showPopover', { value: undefined });
      if (crop) localStorage.setItem('papilot:pdf-crop:pdf:paper', JSON.stringify([0.12, 0.08, 0.88, 0.92]));
      if (delayExcerptPage !== null) {
        const post = Worker.prototype.postMessage;
        const pending = window.pendingPdfExcerpts = [];
        Worker.prototype.postMessage = function(message, ...options) {
          if (message.action === 'GetTextContent' && message.data.pageIndex === delayExcerptPage - 1) {
            pending.push(() => post.call(this, message, ...options));
          } else post.call(this, message, ...options);
        };
      }
    }, { fallback, crop, theme, delayExcerptPage });
    page.on('pageerror', error => errors.push(error.message));
    const manuscript = { git: { branch: 'main', files: [] }, build: { status: 'ready', key: 'pdf', pages: single ? pages.slice(0, 1) : pages }, annotations: [] };
    const state = { version: 'test', projects: [{ id: 'paper', name: 'Paper', path: fixture }], tasks: [], requests: [], runtime: { connected: true, authenticated: true, models: [] } };
    const git = { branch: 'main', files: [] }, notes = [], sourceRequests = [];
    await page.route('**/api/**', async route => {
      const url = new URL(route.request().url()), json = value => route.fulfill({ json: value });
      if (url.pathname === '/api/task-center') return json({ tasks: [], active: 0 });
      if (url.pathname === '/api/state') return json(state);
      if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
      if (url.pathname === '/api/runtime/requirements') return json(readyRequirements);
      if (url.pathname === '/api/updates') return json({ currentVersion: 'test', latestVersion: null, phase: 'idle', checkedAt: 1, error: null, canUpdate: false });
      if (url.pathname.endsWith('/files')) return json({ document: null, files: [] });
      if (url.pathname.endsWith('/skills')) return json({ skills: [] });
      if (url.pathname.endsWith('/git')) return json(git);
      if (url.pathname.endsWith('/manuscript')) return json(manuscript);
      if (url.pathname.endsWith('/manuscript.pdf')) return route.fulfill({ contentType: 'application/pdf', body: single ?? (broken ? brokenPdf : pdf) });
      if (url.pathname.endsWith('/manuscript/words')) return route.fulfill({ status: 404, json: { error: 'Use PDF text' } });
      if (url.pathname.endsWith('/manuscript/source/locate')) { sourceRequests.push(route.request().postDataJSON()); return json({ source: null }); }
      if (url.pathname === '/api/quick-notes') return json({ quickNotes: null });
      if (url.pathname === '/api/note-alternatives') return json({ noteAlternatives: true, noteAlternativeRange: 'few' });
      if (url.pathname === '/api/indirect-changes') return json({ indirectChanges: false });
      if (url.pathname.endsWith('/annotations')) {
        const note = { ...route.request().postDataJSON(), id: `note-${notes.length + 1}`, projectId: 'paper', source: null, createdAt: 1 };
        notes.push(note); return json(note);
      }
      throw Error(`Unexpected fixture request ${url.pathname}`);
    });
    await page.goto(origin);
    const text = page.locator('.page[data-page-number="1"] .textLayer span').filter({ hasText: 'Fixture sentence' }).first();
    const link = page.locator('.page[data-page-number="1"] .linkAnnotation a').first();
    await text.waitFor(); await link.waitFor();
    const links = page.locator('.page[data-page-number="1"] .linkAnnotation[data-internal-link] a');
    const highlighted = () => links.evaluateAll(list => list.flatMap((link, i) =>
      getComputedStyle(link).backgroundColor === 'rgb(255, 255, 0)' ? [i] : []));
    return { page, links, highlighted, manuscript, notes, sourceRequests, pageNumber: page.getByRole('textbox', { name: 'Page number', exact: true }), peek: page.locator('.pdf-peek'), text };
  }

  async function checkHighlights({ page, links, highlighted }, groups) {
    await expect(links).toHaveCount(groups.flat().length);
    // Start fresh on each fragment to exercise both walk directions.
    for (const group of groups) for (const index of group) {
      await page.mouse.move(20, 20);
      await page.keyboard.press('Escape');
      await links.nth(index).hover();
      await expect.poll(highlighted, { message: 'hovering fragment ' + index }).toEqual(group);
      if (index === 7 && group.length === 3) await page.screenshot({ path: 'test-results/pdf-peek-double-spaced.png' });
    }
  }

  const lovelace = String.raw`\begin{thebibliography}{1}
\bibitem[Lovelace(1843)]{ada}Lovelace. An extensive description of the analytical engine with detailed notes on its use in calculating numbers.`;
  for (const [name, left] of [
    ['columns', lovelace],
    ['brief', lovelace],
    ['short', String.raw`\noindent First line.\\Second line.\par\section{Results}Body text.\\Last line.`],
    ['math', String.raw`\noindent $a+b+c=d+e+f$\\$x+y+z=1$\\$x^2+y^2=z^2$\\$a^2+b^2=c^2$\\$p+q=r$\par`],
  ]) {
    const single = compile(name, String.raw`\documentclass[a4paper,twocolumn]{article}
\usepackage{natbib}
\usepackage[colorlinks]{hyperref}
\begin{document}
\raggedbottom
Fixture sentence citing \citet{turing}.\par
${left}
\newpage
${left === lovelace ? '' : '\\begin{thebibliography}{1}'}
\bibitem[Turing(1936)]{turing}Turing. On computable numbers, with an application${name === 'brief' ? '. I.' : ' to the decision problem.'}
${left === lovelace ? '' : '\\\\Further details on machines.\\\\Concluding remarks.'}
\end{thebibliography}
\end{document}
`);
    const { page, links, peek } = await open({ single });
    try {
      await links.first().hover();
      const canvas = peek.locator('canvas');
      await expect(canvas).toHaveAttribute('aria-label', name === 'brief' ? /Turing.*tion\. I\./ : /Turing.*decision problem/);
      if (left !== lovelace) await expect(canvas).toHaveAttribute('aria-label', /Concluding remarks/);
      await expect(canvas).not.toHaveAttribute('aria-label', /Lovelace|Fixture|Results|First line|\+/);
      if (name === 'columns') await peek.screenshot({ path: 'test-results/pdf-peek-columns.png' });
    } finally { await page.close(); }
  }

  // A short entry may occupy the entire second column. Test both directions,
  // including centered titles just above the common band of text.
  const proseLines = String.raw`\noindent First line.\\Second line.\\Third line.\\Fourth line.\\Fifth line here.`;
  for (const [name, right] of [
    ['one-line', 'Turing. Short paper.'],
    ['two-lines', String.raw`Turing. Short paper.\\Second line.`],
    ['title', 'Turing. On computable numbers, with an application to the decision problem.'],
    ['short-title', 'Turing. On computable numbers, with an application to the decision problem.'],
    ['math-title', 'Turing. On computable numbers, with an application to the decision problem.'],
    ['emph-title', 'Turing. On computable numbers, with an application to the decision problem.'],
    ['twoside-title', 'Turing. Short paper.'],
    ['twoside-two-line', 'Turing. Short paper.'],
    ['running-head', 'Turing. Short paper.'],
    ['prose', proseLines],
    ['double-prose', '\\doublespacing' + proseLines],
  ]) {
    const prose = name.endsWith('prose');
    const single = compile(name, String.raw`\documentclass[a4paper,twocolumn${name.startsWith('twoside') ? ',twoside' : ''}]{article}
\usepackage{natbib,setspace}
\usepackage[colorlinks]{hyperref}
${name === 'running-head' ? String.raw`\setlength{\textheight}{110pt}
\makeatletter
\def\@oddhead{\hfil Centered header\hfil}
\def\@oddfoot{\hfil Centered footer\hfil}
\makeatother` : ''}
\begin{document}
${name === 'short-title' || name === 'twoside-title' ? String.raw`\twocolumn[{\centering Important title\par\medskip}]` : ''}
${name === 'twoside-two-line' ? String.raw`\twocolumn[{\centering On Algebraic Structures\\and Their Applications\par\medskip}]` : ''}
${name === 'math-title' ? String.raw`\twocolumn[{\centering The $k$-means problem\par\medskip}]` : ''}
${name === 'emph-title' ? String.raw`\twocolumn[{\centering A note on \emph{computability}\par\medskip}]` : ''}
${name === 'title' ? String.raw`\twocolumn[{\centering Important title across the full width of a page of a paper with two columns\par\medskip}]` : ''}
\raggedbottom
Fixture sentence citing \citeyear{ada}${prose ? '' : ' and \\citeyear{turing}'}.\par
${lovelace}
${prose ? '\\end{thebibliography}' : ''}
\newpage
${prose ? '' : '\\bibitem[Turing(1936)]{turing}'}${right}
${prose ? '' : '\\end{thebibliography}'}
\end{document}
`);
    const { page, links, peek } = await open({ single });
    try {
      const canvas = peek.locator('canvas');
      await links.first().hover();
      await expect(canvas).toHaveAttribute('aria-label', /Lovelace.*numbers/);
      await expect(canvas).not.toHaveAttribute('aria-label', /Turing|First line|Second line|Third line|Fourth line|Fifth line/);
      if (!prose) {
        await links.last().hover();
        await expect(canvas).toHaveAttribute('aria-label', name === 'two-lines' ? /Turing.*Second line/ : /Turing/);
        await expect(canvas).not.toHaveAttribute('aria-label', /Lovelace/);
      }
    } finally { await page.close(); }
  }

  const three = compile('three', String.raw`\documentclass[a4paper]{article}
\usepackage{multicol,natbib}
\usepackage[colorlinks]{hyperref}
\begin{document}
Fixture sentence.\par\citeyear{turing}.\par
\begin{multicols}{3}
\begin{thebibliography}{1}
\bibitem[Lovelace(1843)]{ada}Lovelace. Notes on the analytical engine.
\columnbreak
\bibitem[Turing(1936)]{turing}Turing. On computable numbers.
\columnbreak
\bibitem[Church(1936)]{church}Church. A note on the decision problem.
\end{thebibliography}
\end{multicols}
\end{document}
`);
  const middle = await open({ single: three });
  try {
    await middle.links.first().hover();
    const canvas = middle.peek.locator('canvas');
    await expect(canvas).toHaveAttribute('aria-label', /Turing.*numbers/);
    await expect(canvas).not.toHaveAttribute('aria-label', /Lovelace|Church/);
  } finally { await middle.page.close(); }

  // Keep the centered heading out of the URL and table fixtures. It can
  // otherwise bridge the gap between the left and right parts of an entry.
  for (const [name, entries, ...expected] of [
    ['urls', String.raw`\bibitem{one}Ada Reader. An example.\hfill\url{https://example.org/one}
\bibitem{two}Ben Writer. Another example.\hfill\url{https://example.org/twenty-nine}`, /example\.org\/one/, /example\.org\/twenty-nine/],
    ['equal-urls', String.raw`\bibitem{one}Ada Reader. An example.\hfill\url{https://example.org/article/123}
\bibitem{two}Ben Writer. Another example.\hfill\url{https://example.org/article/456}`, /example\.org\/article\/123/, /example\.org\/article\/456/],
    ['tight-urls', String.raw`\itemsep=0pt\parsep=0pt\parskip=0pt
\bibitem{one}Ada Reader. An example.\hfill\url{https://example.org/article/123}
\bibitem{two}Ben Writer. Another example.\hfill\url{https://example.org/article/456}
\bibitem{three}Cal Author. Third example.\hfill\url{https://example.org/article/789}`,
      /Ada Reader.*article\/123/, /Ben Writer.*article\/456/, /Cal Author.*article\/789/],
    ['cells', String.raw`\bibitem{one}\begin{tabular}[t]{p{14em}l}Ada Reader. An example. & University of London, United Kingdom\\
Volume one & Proceedings Series\end{tabular}`, /University of London, United Kingdom.*Proceedings Series/],
    ['three-cells', String.raw`\bibitem{one}\begin{tabular}[t]{p{14em}l}Ada Reader. An example. & University of London, United Kingdom\\
Volume one & Proceedings Series\\
Volume two & Proceedings Series II\end{tabular}`, /University of London, United Kingdom.*Proceedings Series.*Proceedings Series II/],
    ['wrapped-cells', String.raw`\bibitem{one}\begin{tabular}[t]{p{14em}p{14em}}Ada Reader. An example. & University of London, United Kingdom\\
Volume one & Proceedings of the International Conference on Computing\\
Volume two & Proceedings of the International Conference on the History of Computing\end{tabular}`, /University\s+of\s+London.*United\s+Kingdom.*Proceedings.*International.*Computing.*History\s+of\s+Computing/],
    ['centered', String.raw`\bibitem{one}Ada Reader. An example.`, /Ada Reader/],
  ]) {
    const single = compile(name, String.raw`\documentclass[a4paper]{article}
\usepackage[colorlinks]{hyperref}
\begin{document}
Fixture sentence ${['one', 'two', 'three'].slice(0, expected.length).map(key => `\\cite{${key}}`).join(', ')}.
\begin{thebibliography}{1}
${entries}
\end{thebibliography}
${name === 'centered' ? String.raw`\noindent\makebox[\linewidth][c]{\hypertarget{appendix.A}{Proofs}}\par Extra text.` : ''}
\end{document}
`);
    const { page, links, peek } = await open({ single });
    try {
      const canvas = peek.locator('canvas');
      for (const [index, entry] of expected.entries()) {
        await links.nth(index).hover();
        await expect(canvas).toHaveAttribute('aria-label', entry);
        await expect(canvas).not.toHaveAttribute('aria-label', /Proofs|Extra text/);
        for (const [i, author] of ['Ada Reader', 'Ben Writer', 'Cal Author'].entries()) {
          if (i !== index) await expect(canvas).not.toHaveAttribute('aria-label', new RegExp(author));
        }
      }
    } finally { await page.close(); }
  }

  const changes = compile('changes', String.raw`\documentclass[a4paper]{article}
\usepackage{natbib,setspace}
\usepackage[colorlinks]{hyperref}
\begin{document}
\raggedright\hyphenpenalty=10000
\linespread{2}\selectfont
Fixture sentence about citations.\par
\noindent\makebox[.835\linewidth][l]{The first result is due to}\citet{types} in their paper.\par
\linespread{1}\selectfont
Here is the next paragraph.\par
{\hsize=265pt\hangindent=2em\hangafter=1
\noindent\makebox[210pt][l]{Another result is due to}\citet{types} in their paper.\par}
\noindent This is a much wider paragraph of text that extends to the right margin of the page and continues on the next line.\par
\begin{thebibliography}{1}
\bibitem[Cardelli and Wegner(1985)]{types}Cardelli and Wegner. Type theory.
\end{thebibliography}
\end{document}
`);
  const changed = await open({ single: changes });
  try {
    await checkHighlights(changed, [[0, 1, 2], [3, 4, 5]]);
  } finally { await changed.page.close(); }

  for (const tight of [false, true]) {
    const square = compile(tight ? 'square-tight' : 'square', String.raw`\documentclass[a4paper]{article}
\usepackage[square]{natbib}
\usepackage[colorlinks]{hyperref}
${tight ? '\\hypersetup{pdflinkmargin=0pt}' : ''}
\begin{document}
\raggedright\hyphenpenalty=10000
Fixture sentence about citations.\par
\noindent\citet{types}. \citet{types} also show the result.\par
\noindent\makebox[.70\linewidth][l]{The result is due to}\citet{types} in their paper.\par
\begin{thebibliography}{1}
\bibitem[Cardelli and Wegner(1985)]{types}Cardelli and Wegner. Type theory.
\end{thebibliography}
\end{document}
`);
    const brackets = await open({ single: square });
    try {
      const rows = await brackets.links.evaluateAll(links => links.map(link => link.getBoundingClientRect().top));
      assert.equal(rows[0], rows[1], 'the first square-bracketed year stays on the author line');
      assert.ok(rows[5] > rows[4], 'the square-bracketed year wraps to the next line');
      await checkHighlights(brackets, [[0, 1], [2, 3], [4, 5]]);
    } finally { await brackets.page.close(); }

    const repeated = compile(tight ? 'repeated-tight' : 'repeated', String.raw`\documentclass[a4paper]{article}
\usepackage{natbib}
\usepackage[colorlinks]{hyperref}
${tight ? '\\hypersetup{pdflinkmargin=0pt}' : ''}
\begin{document}
Fixture sentence about citations.\par
\raggedright\hyphenpenalty=10000
An initial example is given by \citet{types}. \citet{types} also show the result for different systems.\par
{\hsize=150pt\hangindent=2em\hangafter=1
\noindent\makebox[95pt][l]{See the results of}\citet{types} in their paper.\par}
\noindent See also \hyperlink{cite.types}{Wegner}\par
\indent\hspace{1.5em}\hyperlink{cite.types}{Cardelli}\par
\noindent Also \citet{types} and \citep{types}.\par
\noindent\citet{types}. \citet{types}\par
\begin{thebibliography}{1}
\bibitem[Cardelli and Wegner(1985)]{types}Cardelli and Wegner. Type theory.
\end{thebibliography}
\end{document}
`);
    const repeat = await open({ single: repeated });
    try {
      await checkHighlights(repeat, [[0, 1], [2, 3, 4], [5, 6, 7], [8], [9], [10, 11], [12, 13], [14, 15], [16, 17]]);
    } finally { await repeat.page.close(); }

    const single = compile(tight ? 'tight' : 'padded', String.raw`\documentclass[a4paper]{article}
\usepackage{natbib}
\usepackage[colorlinks]{hyperref}
${tight ? '\\hypersetup{pdflinkmargin=0pt}' : ''}
\begin{document}
\raggedright\hyphenpenalty=10000
Fixture sentence about citations.\par
\noindent For example, see \citet{types} and \citet{other} for details.\par
\noindent\hyperlink{cite.types}{Cardelli}. \hyperlink{cite.types}{Cardelli}\par
\noindent\makebox[.79\linewidth][l]{The first result is due to}\citet{types} in their paper.\par
\noindent\makebox[.79\linewidth][l]{A parenthetical citation}\citep{types} in their paper.\par
A paragraph ends in \citet{types}\par
\medskip\noindent\citet{types} is separate.\par
\begin{thebibliography}{1}
\bibitem[Cardelli et~al.(1985)]{types}Cardelli et al. Type theory.
\bibitem[Smith et~al.(2010)]{other}Smith et al. Another result.
\end{thebibliography}
\end{document}
`);
    const f = await open({ single });
    try {
      await checkHighlights(f, [[0, 1], [2, 3], [4], [5], [6, 7], [8, 9], [10, 11], [12, 13]]);
    } finally { await f.page.close(); }
  }

  for (const name of ['numeric', 'numeric-tight', 'author-year']) {
    const numeric = name.startsWith('numeric');
    const cite = numeric ? '\\cite{types}' : '\\citet{types}';
    const single = compile(name, String.raw`\documentclass[a4paper]{article}
${numeric ? '' : '\\usepackage{natbib}'}
\usepackage[colorlinks]{hyperref}
${name === 'numeric-tight' ? '\\hypersetup{pdflinkmargin=0pt}' : ''}
\begin{document}
\raggedright Fixture sentence about citations.\par
A paragraph ends in ${cite}\par
\bigskip\noindent${cite} is separate.\par
Another paragraph ends in ${cite}\par
\medskip\noindent${cite} starts a new paragraph that continues for several lines so its own line spacing is visible below the citation.\par
A final paragraph ends in ${cite}\par
\medskip\noindent${cite} is separate.\par
${numeric ? '\\noindent\\cite{types}. \\cite{types} \\cite{types}\\par' : ''}
\begin{thebibliography}{1}
\bibitem${numeric ? '' : '[Cardelli and Wegner(1985)]'}{types}Cardelli and Wegner. Type theory.
\end{thebibliography}
\end{document}
`);
    const f = await open({ single });
    try {
      await checkHighlights(f, numeric ? [[0], [1], [2], [3], [4], [5], [6], [7], [8]] : [[0, 1], [2, 3], [4, 5], [6, 7], [8, 9], [10, 11]]);
    } finally { await f.page.close(); }
  }

  for (const fallback of [false, true]) {
    const { page, links, highlighted, peek } = await open({ single: singlePage, fallback });
    try {
      const context = peek.getByRole('button', { name: /Context/ });
      const close = peek.getByRole('button', { name: 'Close' });
      const content = peek.locator('.pdf-peek-content');
      // Give both engines the same next tab stop outside the single-page PDF.
      await peek.evaluate(el => el.after(document.createElement('input')));
      await page.keyboard.press('Tab');
      for (const expanded of [false, true]) {
        await links.last().focus();
        await expect(context).toBeVisible();
        await page.keyboard.press('Tab'); await expect(context).toBeFocused();
        if (expanded) await page.keyboard.press('Enter');
        await page.keyboard.press('Tab'); await expect(close).toBeFocused();
        await page.keyboard.press('Shift+Tab'); await expect(context).toBeFocused();
        await page.keyboard.press('Tab');
        if (expanded) {
          await page.keyboard.press('Tab'); await expect(content).toBeFocused();
          await page.keyboard.press('Shift+Tab'); await expect(close).toBeFocused();
          await page.keyboard.press('Tab');
        }
        await page.keyboard.press('Tab');
        await expect(page.locator('.pdf-peek + input')).toBeFocused();
        await expect(peek).toBeHidden();
      }
      if (!fallback) {
        await checkHighlights({ page, links, highlighted }, [
          [0, 1, 2], [3, 4, 5], [6, 7, 8], [9, 10, 11], [12, 13, 14], // spacing and hanging indent
          [15, 16], [17, 18], // parenthetical and textual citations with a year on its own line
          [19], [20], [21], [22], [23], // intervening text, paragraph gap and indentation
        ]);
        const canvas = peek.locator('canvas');
        await expect(canvas).toHaveAttribute('aria-label', /Cardelli.*polymorphism/);
        await expect(canvas).not.toHaveAttribute('aria-label', /Proofs|Extra text/);
      }
    } finally { await page.close(); }
  }

  const f = await open();
  try {
    const { page, links, highlighted, peek, pageNumber } = f;
    const position = () => page.locator('.pdf-container').evaluate(el => [el.scrollTop, el.scrollLeft]);
    const initial = await position();
    // A quick pass over a link never flashes a preview.
    await links.nth(0).hover(); await page.waitForTimeout(150); await page.mouse.move(20, 20);
    await page.waitForTimeout(450); await expect(peek).toBeHidden();
    // Returning during the departure grace must restart the cancelled hover timer.
    await links.nth(0).hover(); await page.waitForTimeout(100);
    await links.nth(0).dispatchEvent('pointerout', { pointerType: 'mouse', relatedTarget: null });
    await links.nth(0).dispatchEvent('pointerover', { pointerType: 'mouse', buttons: 0 });
    await expect(peek.locator('canvas')).toBeVisible();
    await page.mouse.move(20, 20); await expect(peek).toBeHidden();
    for (const [index, expected] of ['Energy identity', 'Measured results', 'compact diagram', 'Ada Reader'].entries()) {
      await links.nth(index).hover();
      await expect(peek.locator('canvas')).toBeVisible();
      await expect(peek.locator('canvas')).toHaveAttribute('aria-label', new RegExp(expected));
      if (index === 3) {
        await expect(links.nth(index)).not.toHaveAttribute('title');
        await expect(links.nth(index)).toHaveAccessibleName(/2/);
        await expect(peek.locator('canvas')).not.toHaveAttribute('aria-label', /Earlier|Later/);
        assert.ok((await peek.boundingBox()).height < 120, 'a one-line citation gets a compact preview');
      }
      await expect(peek.locator('.pdf-peek-label')).toHaveText(`Page ${index + 2}`);
      await expect(pageNumber).toHaveValue('1'); assert.deepEqual(await position(), initial);
      const pixels = await peek.locator('canvas').evaluate(el => {
        const bytes = el.getContext('2d').getImageData(0, 0, el.width, el.height).data;
        let dark = 0; for (let i = 0; i < bytes.length; i += 4) if (bytes[i] < 180 && bytes[i + 3] > 0) dark++;
        return dark;
      });
      assert.ok(pixels > 100, 'the excerpt contains rendered PDF ink');
      await page.screenshot({ path: `test-results/pdf-peek-${index}.png` });
      await page.mouse.move(20, 20); await expect(peek).toBeHidden();
    }
    // One citation can have separate annotations on successive lines. Its
    // other occurrence on this page and the next citation stay unmarked.
    await links.nth(5).hover();
    await expect.poll(highlighted).toEqual([4, 5, 6]);
    const citation = peek.locator('canvas');
    await expect(citation).toHaveAttribute('aria-label', /Ada Reader/);
    const firstRender = await citation.elementHandle();
    await links.nth(6).hover();
    await page.waitForTimeout(450);
    assert.ok(await firstRender.evaluate(canvas => canvas.isConnected), 'moving from author to year keeps the same preview');
    await expect.poll(highlighted).toEqual([4, 5, 6]);
    await links.nth(4).hover();
    await expect.poll(highlighted).toEqual([4, 5, 6]);
    const lastPart = await links.nth(6).boundingBox();
    assert.ok((await peek.boundingBox()).y >= lastPart.y + lastPart.height, 'the preview clears the second line');
    await page.screenshot({ path: 'test-results/pdf-peek-wrapped.png' });
    const context = peek.getByRole('button', { name: /Context/ });
    const content = peek.locator('.pdf-peek-content');
    const originalButton = await context.boundingBox();
    await expect(context).toHaveAttribute('aria-expanded', 'false');
    await context.click();
    await expect(context).toHaveAttribute('aria-expanded', 'true');
    await expect(citation).toHaveAttribute('aria-label', /Earlier.*Ada Reader.*Later/);
    await content.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)));
    assert.deepEqual(await context.boundingBox(), originalButton, 'the toggle stays under the pointer');
    assert.ok((await peek.boundingBox()).height > 120);
    await page.screenshot({ path: 'test-results/pdf-peek-wrapped-expanded.png' });
    await content.hover();
    const scroll = await content.evaluate(el => el.scrollTop);
    await page.mouse.wheel(0, 100);
    await expect.poll(() => content.evaluate(el => el.scrollTop)).toBeGreaterThan(scroll);
    assert.deepEqual(await position(), initial);
    await context.click();
    await expect(citation).not.toHaveAttribute('aria-label', /Earlier|Later/);
    await expect(context).toHaveAttribute('aria-expanded', 'false');
    await expect.poll(async () => (await peek.boundingBox()).height).toBeLessThan(120);
    await links.nth(7).hover();
    await expect.poll(highlighted).toEqual([7, 8]);
    await expect(citation).toHaveAttribute('aria-label', /Later/);
    await context.click();
    await expect(citation).toHaveAttribute('aria-label', /Earlier.*Ada Reader.*Later/);
    // A second hover must replace an expanded preview and all its highlights.
    await links.nth(5).hover();
    assert.deepEqual(await highlighted(), [4, 5, 6]);
    await expect(context).toHaveAttribute('aria-expanded', 'false');
    await expect(citation).toHaveAttribute('aria-label', /Ada Reader/);
    await expect(citation).not.toHaveAttribute('aria-label', /Later/);
    await links.nth(9).hover();
    assert.deepEqual(await highlighted(), [9], 'prose separates consecutive links to the same work');
    await links.nth(10).hover();
    assert.deepEqual(await highlighted(), [10], 'the second occurrence has its own highlight');
    await page.mouse.move(20, 20); await expect(peek).toBeHidden();
    await expect.poll(highlighted).toEqual([]);
    // The active marking tool must never handle the Alt-click first.
    const rail = page.getByRole('toolbar', { name: 'Marking tools' });
    for (const tool of ['Magic pen', 'Edit source']) {
      await rail.getByRole('button', { name: tool, exact: true }).click();
      await links.nth(0).click({ modifiers: ['Alt'] });
      await expect(peek.locator('canvas')).toBeVisible(); await page.waitForTimeout(350);
      await expect(peek).toBeVisible(); await expect(page.getByRole('menu', { name: 'Quick notes', exact: true })).toHaveCount(0);
      assert.equal(f.notes.length, 0); assert.equal(f.sourceRequests.length, 0);
      await page.keyboard.press('Escape');
    }
    await rail.getByRole('button', { name: 'Magic pen', exact: true }).click();
    await page.locator('.pdf-container').focus(); await page.keyboard.press('1');
    await expect(page.locator('.stamp-lock')).toBeVisible();
    await links.nth(0).click({ modifiers: ['Alt'] });
    await expect(peek.locator('canvas')).toBeVisible(); await page.waitForTimeout(350);
    assert.equal(f.notes.length, 0);
    await page.keyboard.press('Escape'); await page.keyboard.press('Escape');
    await rail.getByRole('button', { name: 'Select', exact: true }).click();
    // Alt-click cancels PDF.js navigation; Escape dismisses without moving focus.
    await links.nth(1).click({ modifiers: ['Alt'] });
    await expect(peek.locator('canvas')).toBeVisible(); await expect(pageNumber).toHaveValue('1');
    await page.keyboard.press('Escape'); await expect(peek).toBeHidden();
    await links.nth(0).hover(); await expect(peek.locator('canvas')).toBeVisible();
    // Multiple departures along the bridge must not leave old close timers
    // behind when the pointer reaches the preview or another reference.
    await links.nth(0).dispatchEvent('pointerout', { pointerType: 'mouse', relatedTarget: null });
    await f.text.dispatchEvent('pointerout', { pointerType: 'mouse', relatedTarget: null });
    await peek.hover(); await page.waitForTimeout(200); await expect(peek).toBeVisible();
    await page.mouse.move(20, 20); await expect(peek).toBeHidden();
    // A focused link offers the same preview and Enter still follows it.
    await page.keyboard.press('Tab'); await links.nth(0).focus();
    // Native focus scrolling (notably WebKit) must not cancel this pending hint.
    await page.locator('.pdf-container').dispatchEvent('scroll');
    await expect(peek.locator('canvas')).toBeVisible();
    await expect(links.nth(0)).toBeFocused();
    await page.keyboard.press('Tab'); await expect(context).toBeFocused();
    await page.keyboard.press('Shift+Tab'); await expect(links.nth(0)).toBeFocused();
    await page.keyboard.press('Tab'); await page.keyboard.press('Enter');
    await expect(context).toHaveAttribute('aria-expanded', 'true');
    await expect.poll(() => content.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
    await page.keyboard.press('Tab'); await expect(peek.getByRole('button', { name: 'Close' })).toBeFocused();
    await page.keyboard.press('Tab'); await expect(content).toBeFocused();
    const beforeSpace = await position(), beforeScroll = await content.evaluate(el => el.scrollTop);
    await page.keyboard.press('Space');
    await expect.poll(() => content.evaluate(el => el.scrollTop)).toBeGreaterThan(beforeScroll);
    assert.deepEqual(await position(), beforeSpace);
    await page.keyboard.press('Shift+Tab'); await page.keyboard.press('Enter');
    await expect(peek).toBeHidden();
    await expect(links.nth(0)).toBeFocused();
    await page.keyboard.press('Tab'); await links.nth(0).focus();
    await expect(context).toBeVisible(); await page.keyboard.press('Tab');
    await page.keyboard.press('Escape'); await expect(peek).toBeHidden();
    await expect(links.nth(0)).toBeFocused();
    await links.nth(0).press('Enter'); await expect(pageNumber).toHaveValue('2');
    await pageNumber.fill('1'); await pageNumber.press('Enter');
    await links.nth(3).click(); await expect(pageNumber).toHaveValue('5');
    await expect(peek).toBeHidden();
    await pageNumber.fill('1'); await pageNumber.press('Enter');
    await page.locator('.page[data-page-number="1"] a[href="https://example.com/"]').hover();
    await page.waitForTimeout(500); await expect(peek).toBeHidden();
  } finally { await f.page.close(); }
  for (const options of [
    { theme: 'dark', crop: true },
    { fallback: true, viewport: { width: 900, height: 650 } },
    { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
  ]) {
    const f = await open(options);
    try {
      const { page, links, peek, pageNumber } = f;
      await links.nth(1).click({ modifiers: ['Alt'] });
      await expect(peek.locator('canvas')).toBeVisible();
      await expect(peek.locator('canvas')).toHaveAttribute('aria-label', /Measured results/);
      await expect(pageNumber).toHaveValue('1');
      const rect = await peek.boundingBox(), viewport = page.viewportSize();
      assert.ok(rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= viewport.width && rect.y + rect.height <= viewport.height);
      await page.screenshot({ path: `test-results/pdf-peek-${options.theme || (options.fallback ? 'fallback' : 'mobile')}.png` });
      const context = peek.getByRole('button', { name: /Context/ });
      await context.click();
      await expect(context).toHaveAttribute('aria-expanded', 'true');
      await expect.poll(() => peek.locator('canvas').evaluate(el => el.clientHeight)).toBeGreaterThan(rect.height);
      await peek.evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(animation => animation.finished)));
      const expanded = await peek.boundingBox();
      assert.ok(expanded.x >= 0 && expanded.y >= 0 && expanded.x + expanded.width <= viewport.width && expanded.y + expanded.height <= viewport.height);
      await page.screenshot({ path: `test-results/pdf-peek-expanded-${options.theme || (options.fallback ? 'fallback' : 'mobile')}.png` });
      await page.keyboard.press('Escape'); await expect(peek).toBeHidden();
      await links.nth(3).click({ modifiers: ['Alt'] });
      await expect(peek.locator('canvas')).toHaveAttribute('aria-label', /Ada Reader/);
      await expect(context).toHaveAttribute('aria-expanded', 'false');
      await expect(peek.locator('canvas')).not.toHaveAttribute('aria-label', /Earlier|Later/);
      await peek.screenshot({ path: 'test-results/pdf-peek-citation-' + (options.theme || (options.fallback ? 'fallback' : 'mobile')) + '.png' });
      await page.keyboard.press('Escape'); await expect(peek).toBeHidden();
      if (options.hasTouch) {
        await links.nth(0).tap(); await expect(pageNumber).toHaveValue('2');
        await expect(peek).toBeHidden();
        await pageNumber.fill('1'); await pageNumber.press('Enter');
        await links.nth(0).click({ modifiers: ['Alt'] });
        await expect(peek.locator('canvas')).toBeVisible();
        await page.setViewportSize({ width: 450, height: 844 });
        await expect(peek).toHaveCSS('width', '434px');
        await expect(peek.locator('canvas')).toBeVisible();
        await expect.poll(() => peek.locator('canvas').evaluate(el => el.clientWidth)).toBe(432);
        await page.keyboard.press('Escape');
        await expect(peek).toBeHidden();
      } else {
        await links.nth(0).hover(); await expect(peek.locator('canvas')).toBeVisible();
        await page.locator('.pdf-container').evaluate(el => { el.scrollTop += 500; });
        await expect(peek).toBeHidden();
      }
    } finally { await f.page.close(); }
  }
  for (const fallback of [false, true]) {
    const f = await open({ fallback });
    try {
      const { page, links, peek } = f;
      const link = links.nth(0), box = page.locator('.pdf-container'), canvas = peek.locator('canvas');
      const assertPlacement = async (side = 'below') => {
        await expect.poll(async () => {
          const anchor = await link.boundingBox(), popup = await peek.boundingBox();
          if (!anchor || !popup) return null;
          return side === 'below' ? popup.y - anchor.y - anchor.height : anchor.y - popup.y - popup.height;
        }).toBeCloseTo(8, 0);
      };
      await page.keyboard.press('Tab'); await link.focus();
      await expect(canvas).toBeVisible();
      await assertPlacement();
      const beforeBox = await box.boundingBox(), beforeMove = await peek.boundingBox();
      const initialCanvas = await canvas.elementHandle();
      // A stylesheet change can move one link without changing the PDF box
      // or mutating the link. Keep the rendered excerpt through the move.
      const anchorId = await link.getAttribute('data-element-id');
      const movedLink = await page.addStyleTag({ content: `.pdfViewer [data-element-id="${anchorId}"] { transform: translateY(36px); }` });
      await expect.poll(async () => (await peek.boundingBox())?.y).toBeCloseTo(beforeMove.y + 36, 0);
      await assertPlacement();
      assert.deepEqual(await box.boundingBox(), beforeBox);
      assert.equal(await initialCanvas.evaluate(el => el.isConnected && !el.hidden), true);
      await movedLink.evaluate(style => style.remove());
      await assertPlacement();
      // The canvas stays attached while the author scrolls a visible link.
      await box.evaluate(el => { el.scrollTop += 40; });
      await assertPlacement();
      assert.equal(await initialCanvas.evaluate(el => el.isConnected && !el.hidden), true);
      await initialCanvas.dispose();

      // Apply the real pane resize action and PDF zoom without moving keyboard
      // focus away or sending an outside pointer click, which dismisses Peek.
      const beforePane = await link.boundingBox();
      await page.getByRole('separator', { name: 'Resize side panels' }).dispatchEvent('keydown', { key: 'ArrowLeft' });
      await expect.poll(async () => (await box.boundingBox())?.width).toBeLessThan(beforeBox.width);
      await expect.poll(async () => (await link.boundingBox())?.width).toBeLessThan(beforePane.width);
      await assertPlacement();
      await expect(canvas).toBeVisible();
      await expect(link).toBeFocused();
      const beforeZoom = await link.boundingBox();
      await box.dispatchEvent('wheel', { ctrlKey: true, deltaY: -12, clientX: beforeZoom.x - 100, clientY: beforeZoom.y, cancelable: true });
      await expect.poll(async () => (await link.boundingBox())?.width).toBeGreaterThan(beforeZoom.width);
      await assertPlacement();
      await expect(canvas).toBeVisible();
      await expect(link).toBeFocused();

      // Park a still-visible link near the lower right after a viewport resize.
      // Placement must flip vertically and clamp horizontally.
      await page.setViewportSize({ width: 820, height: 640 });
      // The panels move below the page once the narrower window is known.
      await expect(page.locator('.panel-layout.is-single')).toBeVisible();
      await box.evaluate(el => { el.scrollTop += 16; });
      const view = await box.boundingBox();
      await link.evaluate((el, view) => {
        const rect = el.getBoundingClientRect();
        el.style.transform = `translate(${view.x + view.width - rect.right - 24}px, ${view.y + view.height - rect.bottom - 12}px)`;
      }, view);
      await assertPlacement('above');
      const beforeResize = await peek.boundingBox();
      assert.ok(beforeResize.x + beforeResize.width <= 820 - 7 && beforeResize.y >= 7);
      await expect(canvas).toBeVisible();
      await page.screenshot({ path: `test-results/pdf-peek-aligned-${fallback ? 'fallback' : 'popover'}.png` });
      await expect.poll(() => canvas.evaluate(el => el.clientHeight)).toBe(beforeResize.height - 36);
      const shortCanvas = await canvas.elementHandle();
      await box.evaluate(el => { el.scrollTop -= 4; });
      await expect.poll(async () => (await peek.boundingBox())?.y).toBeCloseTo(beforeResize.y + 4, 0);
      await assertPlacement('above');
      assert.equal(await shortCanvas.evaluate(el => el.isConnected), true);
      await shortCanvas.dispose();
      await link.evaluate(el => el.remove());
      await expect(peek).toBeHidden();
    } finally { await f.page.close(); }
  }
  const hovered = await open();
  try {
    const { page, links, peek } = hovered;
    const link = links.nth(0);
    await link.hover();
    await expect(peek.locator('canvas')).toBeVisible();
    const top = (await peek.boundingBox()).y;
    await page.mouse.wheel(0, 36);
    await expect.poll(async () => (await peek.boundingBox())?.y).toBeCloseTo(top - 36, 0);
    await page.waitForTimeout(150);
    await expect(peek.locator('canvas')).toBeVisible();
    await page.mouse.move(20, 20);
    await expect(peek).toBeHidden();
    await link.hover();
    await expect(peek.locator('canvas')).toBeVisible();
    await link.evaluate(el => { el.hash = '#another-destination'; });
    await expect(peek).toBeHidden();
    await expect(link).not.toHaveAttribute('aria-describedby');
  } finally { await hovered.page.close(); }
  const delayed = await open({ delayExcerptPage: 5 });
  try {
    await delayed.links.nth(3).click({ modifiers: ['Alt'] });
    await expect(delayed.peek).toContainText('Loading…');
    await expect.poll(() => delayed.page.evaluate(() => window.pendingPdfExcerpts.length)).toBeGreaterThan(0);
    await delayed.page.screenshot({ path: 'test-results/pdf-peek-loading.png' });
    await delayed.page.mouse.move(20, 20); await expect(delayed.peek).toBeHidden();
    await delayed.links.nth(0).click({ modifiers: ['Alt'] });
    await expect(delayed.peek.locator('canvas')).toHaveAttribute('aria-label', /Energy identity/);
    await delayed.page.evaluate(() => { window.pendingPdfExcerpts.splice(0).forEach(release => release()); });
    await expect(delayed.peek.locator('.pdf-peek-label')).toHaveText('Page 2');
    await expect(delayed.pageNumber).toHaveValue('1');
  } finally { await delayed.page.close(); }
  const broken = await open({ broken: true });
  try {
    await broken.links.nth(0).click({ modifiers: ['Alt'] });
    await expect(broken.peek).toContainText('Preview unavailable');
    await expect(broken.pageNumber).toHaveValue('1');
    await broken.page.screenshot({ path: 'test-results/pdf-peek-error.png' });
    await broken.links.nth(1).click({ modifiers: ['Alt'] });
    await expect(broken.peek.locator('canvas')).toHaveAttribute('aria-label', /Measured results/);
    await expect(broken.peek.locator('canvas')).toBeVisible();
    // A new manuscript replaces any in-flight/current peek with its own links.
    broken.manuscript.build.key = 'replacement';
    await broken.page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(broken.peek).toBeHidden();
    await broken.links.nth(3).hover();
    await expect(broken.peek.locator('canvas')).toHaveAttribute('aria-label', /Ada Reader/);
  } finally { await broken.page.close(); }
  assert.deepEqual(errors, []);
  console.log('PASS: reference Peek follows movement, zoom, pane resize and scrolling; native, fallback, focus, dismissal and ordinary navigation work.');
} finally {
  await browser?.close(); await server.close(); fs.rmSync(fixture, { recursive: true, force: true });
}
