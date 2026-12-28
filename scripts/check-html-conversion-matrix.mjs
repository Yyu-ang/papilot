// Representative manuscript set converted through the real HTML reading
// pipeline (latexml-oxide), checked for complete body text and correct heading
// levels. Requires the converter: PAPILOT_LATEXML_OXIDE, the desktop bundle or
// PATH. Runs with `npm run test:html-matrix`; skips when no converter exists.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HtmlReading, resolveConverter } from '../src/server/html-reading.ts';
import { headingKey, headingTitleText } from '../src/server/html-anchors.ts';

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000001e221c3d70000000049454e44ae426082', 'hex');

const wrap = (body, preamble = '\\usepackage{amsmath,amssymb,amsthm,booktabs,graphicx,hyperref}', docClass = '\\documentclass{article}') =>
  `${docClass}\n${preamble}\n\\begin{document}\n${body}\n\\end{document}\n`;

// Levels latexml-oxide emits for the division commands of each class.
const LEVELS = {
  article: { part: 2, chapter: 2, section: 2, appendix: 2, subsection: 3, subsubsection: 4 },
  book: { part: 2, chapter: 3, section: 4, appendix: 3, subsection: 5, subsubsection: 6 },
  report: { part: 2, chapter: 3, section: 4, appendix: 3, subsection: 5, subsubsection: 6 },
};

const DOCUMENTS = [
  {
    name: 'article-full',
    description: 'Article: abstract, keywords, footnotes, citations, lists, table, figure, math, theorem, verbatim, appendix, bibliography.',
    classKey: 'article',
    files: {
      'refs.bib': '@article{knuth, title={Literate Programming}, author={Knuth, Donald}, journal={The Computer Journal}, year={1984}}\n',
      'figs/pixel.png': PNG,
      'main.tex': wrap([
        '\\newtheorem{theorem}{Theorem}',
        '\\newenvironment{keywords}{\\par\\noindent\\textbf{Keywords: }}{\\par}',
        '\\title{A representative test manuscript}',
        '\\author{Test Author}',
        '\\maketitle',
        '\\begin{abstract}',
        'This abstract states the purpose of the paper in plain words.',
        '\\end{abstract}',
        '\\begin{keywords}conversion, completeness, headings\\end{keywords}',
        '\\tableofcontents',
        '\\section{Introduction}',
        'Alpha paragraph opens the paper with ordinary running text and a footnote\\footnote{A footnote body that must survive conversion.}.',
        '',
        'Second paragraph of the introduction cites the literature \\cite{knuth} and refers to Section~\\ref{sec:method}.',
        '',
        '\\subsection{Motivation}',
        'Subsection prose that should appear under its own heading.',
        '\\begin{itemize}',
        '\\item First bullet item.',
        '\\item Second bullet item.',
        '\\end{itemize}',
        '\\begin{enumerate}',
        '\\item Numbered alpha item.',
        '\\item Numbered beta item.',
        '\\end{enumerate}',
        '\\section{Method}\\label{sec:method}',
        'The method paragraph defines inline math $a^2+b^2=c^2$ and a display equation:',
        '\\begin{equation}\\label{eq:sum}',
        '  S = \\sum_{i=1}^{n} x_i',
        '\\end{equation}',
        'Equation~\\eqref{eq:sum} is referenced afterwards.',
        '\\subsection{Details}',
        'Details paragraph with a table below.',
        '\\begin{table}[h]',
        '\\centering',
        '\\begin{tabular}{lll}',
        '\\toprule',
        'Name & Value & Note \\\\',
        '\\midrule',
        'alpha & 1 & first row \\\\',
        'beta & 2 & second row \\\\',
        '\\bottomrule',
        '\\end{tabular}',
        '\\caption{A sample table caption.}',
        '\\end{table}',
        '\\subsubsection{Deep dive}',
        'Subsubsection prose that lives two levels down.',
        '\\begin{theorem}\\label{thm:main}',
        'Every conversion keeps its body.',
        '\\end{theorem}',
        '\\begin{proof}',
        'The proof follows from the definitions.',
        '\\end{proof}',
        '\\begin{figure}[h]',
        '\\centering',
        '\\includegraphics[width=2cm]{figs/pixel.png}',
        '\\caption{A tiny raster figure.}',
        '\\end{figure}',
        '\\begin{verbatim}',
        'literal code line keeping spaces',
        '\\end{verbatim}',
        'Closing paragraph of the method section.',
        '\\appendix',
        '\\section{Extra derivations}',
        'Appendix paragraph after the appendix switch.',
        '\\bibliographystyle{plain}',
        '\\bibliography{refs}',
      ].join('\n')),
    },
    headings: [
      { level: 2, title: 'Introduction' }, { level: 3, title: 'Motivation' },
      { level: 2, title: 'Method' }, { level: 3, title: 'Details' }, { level: 4, title: 'Deep dive' },
      { level: 2, title: 'Extra derivations' },
    ],
    prose: [
      'Alpha paragraph opens the paper with ordinary running text',
      'A footnote body that must survive conversion',
      'Second paragraph of the introduction cites the literature',
      'Subsection prose that should appear under its own heading',
      'First bullet item', 'Numbered beta item',
      'The method paragraph defines inline math',
      'is referenced afterwards',
      'Details paragraph with a table below',
      'A sample table caption',
      'Subsubsection prose that lives two levels down',
      'Every conversion keeps its body',
      'The proof follows from the definitions',
      'A tiny raster figure',
      'literal code line keeping spaces',
      'Closing paragraph of the method section',
      'Appendix paragraph after the appendix switch',
      'Literate Programming',
      'This abstract states the purpose of the paper',
      'conversion, completeness, headings',
    ],
    features: { tables: 1, images: 1, math: 2, listItems: 4 },
  },
  {
    name: 'article-headings',
    description: 'Article: decorated, math, wrapped, optional-argument, starred and bodyless headings.',
    classKey: 'article',
    files: {
      'main.tex': wrap([
        '\\section{Plain heading}',
        'Body one.',
        '\\section{Final \\textbf{bold} heading}',
        'Body two.',
        '\\section{Using \\emph{emphasis} in titles}',
        'Body three.',
        '\\section{Bound for $\\lambda$-terms}',
        'Body four.',
        '\\section{A heading that wraps',
        'across two source lines}',
        'Body five.',
        '\\section[Short one]{Long printed heading}',
        'Body six.',
        '\\section*{Starred heading}',
        'Body seven.',
        '\\section{On $x^2$ growth}',
        '\\subsection{Child of growth}',
        'Body eight.',
        '\\section{Bodyless closing heading}',
      ].join('\n')),
    },
    headings: [
      { level: 2, title: 'Plain heading' }, { level: 2, title: 'Final \\textbf{bold} heading' },
      { level: 2, title: 'Using \\emph{emphasis} in titles' }, { level: 2, title: 'Bound for $\\lambda$-terms' },
      { level: 2, title: 'A heading that wraps\nacross two source lines' }, { level: 2, title: 'Long printed heading' },
      { level: 2, title: 'Starred heading' }, { level: 2, title: 'On $x^2$ growth' },
      { level: 3, title: 'Child of growth' }, { level: 2, title: 'Bodyless closing heading' },
    ],
    prose: ['Body one', 'Body two', 'Body three', 'Body four', 'Body five', 'Body six', 'Body seven', 'Body eight'],
    features: {},
  },
  {
    name: 'book-chapters',
    description: 'Book: part, chapter and section levels.',
    classKey: 'book',
    files: {
      'main.tex': wrap([
        '\\part{First part}',
        '\\chapter{Opening chapter}',
        'Chapter body paragraph one.',
        '\\section{Chapter section}',
        'Section body paragraph.',
        '\\chapter{Second chapter}',
        'Chapter body paragraph two.',
      ].join('\n'), '', '\\documentclass{book}'),
    },
    headings: [
      { level: 2, title: 'First part' }, { level: 3, title: 'Opening chapter' },
      { level: 4, title: 'Chapter section' }, { level: 3, title: 'Second chapter' },
    ],
    prose: ['Chapter body paragraph one', 'Section body paragraph', 'Chapter body paragraph two'],
    features: {},
  },
  {
    name: 'report-parts',
    description: 'Report: part, chapter, section and subsection levels.',
    classKey: 'report',
    files: {
      'main.tex': wrap([
        '\\part{First part}',
        '\\chapter{Opening chapter}',
        'Chapter body paragraph.',
        '\\section{Chapter section}',
        '\\subsection{Chapter subsection}',
        'Subsection body paragraph.',
      ].join('\n'), '', '\\documentclass{report}'),
    },
    headings: [
      { level: 2, title: 'First part' }, { level: 3, title: 'Opening chapter' },
      { level: 4, title: 'Chapter section' }, { level: 5, title: 'Chapter subsection' },
    ],
    prose: ['Chapter body paragraph', 'Subsection body paragraph'],
    features: {},
  },
  {
    name: 'includes-and-conditionals',
    description: 'Article: included sections, false conditional section, verbatim heading text, subsection.',
    classKey: 'article',
    files: {
      'main.tex': wrap([
        '\\section{Introduction on the body line}',
        'Opening paragraph before the includes.',
        '\\input{sections/one}',
        '\\iffalse',
        '\\section{Omitted conditional}',
        'Omitted conditional body.',
        '\\fi',
        '\\begin{verbatim}',
        '\\section{Literal listing heading}',
        '\\end{verbatim}',
        '\\input{sections/two}',
      ].join('\n')),
      'sections/one.tex': '\\section{From One}\nFirst included body paragraph.\n\\subsection{Inside One}\nNested included body.\n',
      'sections/two.tex': '\\section{From Two}\nSecond included body paragraph.\n',
    },
    headings: [
      { level: 2, title: 'Introduction on the body line' }, { level: 2, title: 'From One' },
      { level: 3, title: 'Inside One' }, { level: 2, title: 'From Two' },
    ],
    prose: ['Opening paragraph before the includes', 'First included body paragraph', 'Nested included body', 'Second included body paragraph'],
    features: {},
  },
  {
    name: 'cjk-ctex',
    description: 'Chinese article: CJK headings and body text.',
    classKey: 'article',
    files: {
      'main.tex': wrap([
        '\\section{引言}',
        '本文研究转换完整性。',
        '\\subsection{背景}',
        '背景段落包含中文正文与公式 $a^2+b^2=c^2$。',
        '\\section{方法}',
        '方法段落描述实验流程。',
      ].join('\n'), '', '\\documentclass{ctexart}'),
    },
    headings: [
      { level: 2, title: '引言' }, { level: 3, title: '背景' }, { level: 2, title: '方法' },
    ],
    prose: ['本文研究转换完整性', '背景段落包含中文正文与公式', '方法段落描述实验流程'],
    features: { math: 1 },
  },
];

const normalize = text => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const stripStyles = html => html
  .replace(/<script[\s\S]*?<\/script>/gi, ' ')
  .replace(/<style[\s\S]*?<\/style>/gi, ' ')
  .replace(/<nav[\s\S]*?<\/nav>/gi, ' ');

function visibleText(html) {
  return stripStyles(html).replace(/<math[\s\S]*?<\/math>/gi, ' ').replace(/<[^>]+>/g, ' ');
}

function convertedHeadings(html) {
  const found = [];
  const pattern = /<h([1-6])\b[^>]*class="[^"]*ltx_title_(part|chapter|section|appendix|subsection|subsubsection)[^"]*"[^>]*>([\s\S]*?)<\/h\1>/g;
  for (const match of html.matchAll(pattern)) {
    const label = match[3]
      .replace(/<span class="ltx_tag[^"]*">[\s\S]*?<\/span>/g, ' ')
      .replace(/<math[\s\S]*?<\/math>/g, ' ')
      .replace(/<[^>]+>/g, '');
    found.push({ level: Number(match[1]), text: label.replace(/\s+/g, ' ').trim() });
  }
  return found;
}

function checkDocument(spec, html) {
  const cells = [];
  let ok = true;
  const fail = message => { ok = false; cells.push(`FAIL: ${message}`); };

  const actual = convertedHeadings(html);
  if (actual.length !== spec.headings.length) fail(`headings ${actual.length} of ${spec.headings.length}: ${actual.map(h => `h${h.level} ${h.text}`).join(' | ')}`);
  else {
    for (let index = 0; index < spec.headings.length; index++) {
      const expected = spec.headings[index], got = actual[index];
      if (got.level !== expected.level) fail(`heading ${index + 1} level h${got.level} instead of h${expected.level} (${got.text})`);
      else if (!normalize(got.text).endsWith(normalize(headingTitleText(expected.title)))) fail(`heading ${index + 1} text "${got.text}" does not match "${expected.title}"`);
    }
  }
  cells.unshift(`headings ${actual.length}/${spec.headings.length} levels ${ok ? 'ok' : 'wrong'}`);

  const visible = normalize(visibleText(html));
  const missing = spec.prose.filter(phrase => !visible.includes(normalize(phrase)));
  if (missing.length) fail(`missing prose: ${missing.map(phrase => `"${phrase}"`).join(', ')}`);
  cells.push(`prose ${spec.prose.length - missing.length}/${spec.prose.length}`);

  const features = spec.features ?? {};
  const counts = {
    tables: (html.match(/<table\b/g) ?? []).length,
    images: (html.match(/<img\b/g) ?? []).length,
    math: (html.match(/<math\b/g) ?? []).length,
    listItems: (html.match(/<li\b/g) ?? []).length,
  };
  const parts = [];
  for (const [name, minimum] of Object.entries(features)) {
    if (counts[name] < minimum) fail(`${name} ${counts[name]} of ${minimum}`);
    parts.push(`${name} ${counts[name]}/${minimum}`);
  }
  if (parts.length) cells.push(parts.join(', '));
  return { ok, cells };
}

const resolved = resolveConverter(process.env);
if ('error' in resolved) {
  console.log('HTML conversion matrix skipped: no latexml-oxide converter found.');
  console.log(resolved.error);
  process.exit(0);
}
console.log(`Converter: ${path.basename(resolved.converter.command)}`);
console.log(`| Document | Scope | Status | Heading levels | Body text | Features | Anchors |`);
console.log(`| --- | --- | --- | --- | --- | --- | --- |`);

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-html-matrix-'));
let docFailed = 0, failureFailed = 0, failureChecks = 0;
try {
  for (const spec of DOCUMENTS) {
    const root = path.join(base, spec.name, 'paper');
    for (const [rel, content] of Object.entries(spec.files)) {
      const target = path.join(root, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    }
    const reading = new HtmlReading({
      cacheRoot: path.join(base, spec.name, 'cache'),
      converter: { command: resolved.converter.command, args: resolved.converter.args ?? [] },
      timeoutMs: 300_000,
      prewarmDelayMs: 60 * 60 * 1000,
    });
    const projectId = `matrix-${spec.name}`;
    let state = await reading.state(projectId, root, 'main.tex');
    const deadline = Date.now() + 330_000;
    while (state.status === 'building' && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 300));
      state = await reading.state(projectId, root, 'main.tex');
    }
    let statusCell = state.status;
    if (state.status !== 'ready' || !state.key) {
      docFailed++;
      statusCell = `failed: ${(state.error ?? 'no key').replace(/\r?\n/g, ' ').slice(0, 200)}`;
      console.log(`| ${spec.name} | ${spec.description} | ${statusCell} | - | - | - | - |`);
      continue;
    }
    const served = await reading.content(projectId, state.key, root);
    const html = served?.html ?? '';
    const { ok, cells } = checkDocument(spec, html);
    if (!ok) docFailed++;
    const anchored = served?.anchored ? 'anchored' : 'unanchored';
    if (!served?.anchored) {
      docFailed++;
      cells.push('FAIL: page is not anchored');
    }
    console.log(`| ${spec.name} | ${spec.description} | ${ok ? 'ready' : 'FAILED'} | ${cells[0].replace(/^headings /, '')} | ${cells[1].replace(/^prose /, '')} | ${cells.slice(2).join('; ') || '-'} | ${anchored} |`);
    if (!ok) console.log(`\n${spec.name} details:\n  ${cells.filter(cell => cell.startsWith('FAIL')).join('\n  ')}`);
  }

  // Failure path: a document the converter cannot complete must end as a
  // terminal error carrying the real cause, never as a ready page and never
  // by retrying on every poll.
  const FAILURES = [
    {
      name: 'undefined-macro',
      description: 'unknown macro in the body',
      main: '\\documentclass{article}\n\\begin{document}\n\\section{Only section}\nBody with \\nosuchmacro{} inside.\n\\end{document}\n',
      expect: /reported LaTeX errors[\s\S]*nosuchmacro|nosuchmacro[\s\S]*reported LaTeX errors/,
    },
    {
      name: 'empty-document',
      description: 'source with nothing to print',
      main: '',
      expect: /no visible content/,
    },
  ];
  console.log('\nFailure path:');
  for (const spec of FAILURES) {
    failureChecks++;
    const root = path.join(base, spec.name, 'paper');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'main.tex'), spec.main);
    const reading = new HtmlReading({
      cacheRoot: path.join(base, spec.name, 'cache'),
      converter: { command: resolved.converter.command, args: resolved.converter.args ?? [] },
      timeoutMs: 300_000,
      prewarmDelayMs: 60 * 60 * 1000,
    });
    const projectId = `matrix-fail-${spec.name}`;
    let state = await reading.state(projectId, root, 'main.tex');
    const deadline = Date.now() + 330_000;
    while (state.status === 'building' && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 300));
      state = await reading.state(projectId, root, 'main.tex');
    }
    const again = await reading.state(projectId, root, 'main.tex');
    const terminal = state.status === 'failed' && again.status === 'failed' && !state.key && spec.expect.test(state.error ?? '');
    console.log(`- ${spec.name} (${spec.description}): ${terminal ? 'terminal error' : 'FAILED'} — ${(state.error ?? `status ${state.status}`).replace(/\r?\n/g, ' ').slice(0, 200)}`);
    if (!terminal) failureFailed++;
  }
} finally {
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
console.log(`\n${DOCUMENTS.length - docFailed}/${DOCUMENTS.length} representative documents converted completely; ${failureChecks - failureFailed}/${failureChecks} failure cases ended in a real terminal error.`);
if (docFailed || failureFailed) process.exit(1);
