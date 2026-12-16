import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EditorState, type Transaction, type TransactionSpec } from '@codemirror/state';
import { CompletionContext, pickedCompletion, type Completion } from '@codemirror/autocomplete';
import type { EditorView } from '@codemirror/view';
import {
  beginCompletionOriginRefresh,
  commitCompletionOriginRefresh,
  completionModeFor,
  completionOriginField,
  findOpenEnvironment,
  isEnvironmentClosed,
  isUnescapedBackslash,
  latexCompletionSource,
  liveScanWindow,
  scanBufferLabels,
  scanBufferMacros,
  shouldActivateAfterCompletion,
} from '../src/web/source-completions.ts';
import { extractTexLabels, extractTexMacros, sourceCompletions } from '../src/server/manuscript-completions.ts';
import { Store } from '../src/server/store.ts';
import { Workspace } from '../src/server/workspace.ts';
import { Manuscripts } from '../src/server/manuscript.ts';
import { buildApp, gitQueue } from '../src/server/app.ts';
import { AGENT_IDS, type SourceCompletionContext } from '../src/shared.ts';

const SAMPLE_CONTEXT: SourceCompletionContext = {
  bibliography: [
    { key: 'vaswani2017', title: 'Attention Is All You Need', author: 'Vaswani et al.', year: '2017' },
    { key: 'devlin2019', title: 'BERT: Pre-training of Deep Bidirectional Transformers', author: 'Devlin et al.', year: '2019' },
    { key: 'knuth1984', title: 'The TeXbook', author: 'Knuth', year: '1984' },
  ],
  labels: [
    { label: 'sec:intro', file: 'sections/intro.tex', line: 1 },
    { label: 'fig:arch', file: 'sections/method.tex', line: 14 },
    { label: 'fig:overview', file: 'sections/method.tex', line: 20 },
    { label: 'eq:loss', file: 'sections/method.tex', line: 28 },
  ],
  macros: [
    { name: '\\R', file: 'macros.sty', line: 1 },
    { name: '\\norm', args: 1, file: 'macros.sty', line: 2 },
    { name: '\\argmax', file: 'macros.sty', line: 3 },
    { name: '\\staleMacro', args: 1, file: 'sections/intro.tex', line: 2 },
  ],
  figures: ['figures/arch.pdf', 'figures/plot.png', 'figures/diagram.svg'],
  texFiles: ['main.tex', 'sections/intro.tex', 'sections/method.tex'],
};

function query(doc: string, {
  pos = doc.length,
  explicit = false,
  file = 'sections/intro.tex',
  context = SAMPLE_CONTEXT as SourceCompletionContext | null,
} = {}) {
  const state = EditorState.create({ doc });
  const source = latexCompletionSource(() => context, () => file);
  return source(new CompletionContext(state, pos, explicit));
}

function applyCompletion(doc: string, completion: Completion, from: number, to: number) {
  let state = EditorState.create({ doc, selection: { anchor: to } });
  let lastTr: Transaction | null = null;
  if (typeof completion.apply === 'function') {
    const fakeView = {
      get state() { return state; },
      dispatch(spec: TransactionSpec) {
        const tr = state.update(spec);
        lastTr = tr;
        state = tr.state;
      },
    } as unknown as EditorView;
    completion.apply(fakeView, completion, from, to);
  } else {
    const insert = typeof completion.apply === 'string' ? completion.apply : completion.label;
    const tr = state.update({
      changes: { from, to, insert },
      selection: { anchor: from + insert.length },
    });
    lastTr = tr;
    state = tr.state;
  }
  return { doc: state.doc.toString(), cursor: state.selection.main.head, tr: lastTr as Transaction | null };
}

test('plain English prose, escaped backslashes, comments, and non-markup files never trigger completions', () => {
  assert.equal(query('Pelicans glide smoothly over the water'), null);
  assert.equal(query('Pelicans glide smoothly', { explicit: true }), null);
  assert.equal(query('Line break\\\\'), null);
  assert.equal(query('Line break\\'), null, 'bare backslash does not auto-popup on typing');
  assert.equal(query('% \\cite{vas'), null, 'LaTeX comment does not auto-popup');
  assert.equal(query('% \\sec'), null);
  assert.equal(query('foo \\cite{vaswani2017} bar'), null, 'after closing brace does not popup');
  assert.equal(completionModeFor('refs.bib'), 'none');
  assert.equal(completionModeFor('notes.md'), 'none');
  assert.equal(query('\\cite{', { file: 'refs.bib' }), null);
  assert.equal(query('\\section', { file: 'notes.md' }), null);
});

test('backslash parity blocks escaped commands (\\\\cite{, \\\\begin{, etc.) and allows odd backslashes (\\\\\\cite{)', () => {
  assert.equal(isUnescapedBackslash('\\cite{', 0), true);
  assert.equal(isUnescapedBackslash('\\\\cite{', 1), false);
  assert.equal(isUnescapedBackslash('\\\\\\cite{', 2), true);
  assert.equal(isUnescapedBackslash('\\\\\\\\cite{', 3), false);

  // Even preceding backslashes = LaTeX line break + literal text: never trigger.
  for (const text of [
    'Line 1\\\\cite{',
    'Line 1\\\\citep{vas',
    'Line 1\\\\ref{',
    'Line 1\\\\eqref{eq:',
    'Line 1\\\\begin{',
    'Line 1\\\\begin{item',
    'Line 1\\\\end{',
    'Line 1\\\\includegraphics{',
    'Line 1\\\\includegraphics[width=1in]{fig',
    'Line 1\\\\input{',
    'Line 1\\\\include{',
    'Line 1\\\\sec',
    'Line 1\\\\\\\\cite{',
    'Line 1\\\\\\\\begin{',
  ]) {
    assert.equal(query(text), null, `${text} must not trigger completions`);
    assert.equal(query(text, { explicit: true }), null, `${text} must not trigger even on explicit invoke`);
  }

  // Three backslashes (line break `\\` immediately followed by real `\cite{` or `\begin{`): must trigger.
  const tripleCite = query('Line 1\\\\\\cite{');
  assert.ok(tripleCite && 'options' in tripleCite, '\\\\\\cite{ triggers citations');
  assert.ok(tripleCite.options.some(o => o.label === 'vaswani2017'));

  const tripleBegin = query('Line 1\\\\\\begin{it');
  assert.ok(tripleBegin && 'options' in tripleBegin, '\\\\\\begin{ triggers environments');
  assert.ok(tripleBegin.options.some(o => o.label === 'itemize'));
});

test('citation commands complete project bibliography keys including multi-key lists', () => {
  for (const prefix of ['\\cite{', '\\citep{', '\\citet{', '\\autocite{', '\\textcite{', '\\parencite{', '\\citep[see][p. 4]{']) {
    const res = query(prefix);
    assert.ok(res && 'options' in res, `${prefix} activates completion`);
    assert.equal(res.from, prefix.length);
    assert.deepEqual(res.options.map(o => o.label), ['vaswani2017', 'devlin2019', 'knuth1984']);
    assert.equal(res.options[0].detail, '2017 · Attention Is All You Need');
  }

  const multi = query('\\cite{vaswani2017, de');
  assert.ok(multi && 'options' in multi);
  assert.equal(multi.from, '\\cite{vaswani2017, '.length);
  assert.deepEqual(multi.options.map(o => o.label), ['devlin2019', 'knuth1984'], 'already-cited key is omitted');
});

test('package.json files array includes src/latex-completions.ts for npm publishing', () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')) as { files?: string[] };
  assert.ok(Array.isArray(pkg.files), 'package.json has a files array');
  assert.ok(pkg.files.includes('src/latex-completions.ts'), 'package.json files includes src/latex-completions.ts');
});

test('mid-token completion keeps to at cursor for prefix filtering while replacing the full token cleanly', () => {
  // 1. \cite{vas|bad}: to stays at cursor so CodeMirror filters by "vas", and apply replaces "vasbad".
  const citeBadDoc = '\\cite{vasbad}';
  const citeBadPos = '\\cite{vas'.length;
  const citeBadRes = query(citeBadDoc, { pos: citeBadPos });
  assert.ok(citeBadRes && 'options' in citeBadRes);
  assert.equal(citeBadRes.from, '\\cite{'.length);
  assert.equal(citeBadRes.to, citeBadPos, 'to must not extend past cursor');
  const vasOpt = citeBadRes.options.find(o => o.label === 'vaswani2017')!;
  assert.equal(applyCompletion(citeBadDoc, vasOpt, citeBadRes.from, citeBadRes.to!).doc, '\\cite{vaswani2017}');

  // Typing an additional character while the completion result stays open via validFor still replaces cleanly.
  const citeTypedDoc = '\\cite{vaswbad}';
  assert.equal(
    applyCompletion(citeTypedDoc, vasOpt, citeBadRes.from, citeBadPos + 1).doc,
    '\\cite{vaswani2017}',
    'dynamic suffix replacement stays aligned after typing more prefix characters',
  );

  // 2. Multi-key \cite{foo, vas|wani2017, bar}
  const multiDoc = '\\cite{devlin2019, vaswani2017, knuth1984}';
  const multiPos = '\\cite{devlin2019, vas'.length;
  const multiRes = query(multiDoc, { pos: multiPos });
  assert.ok(multiRes && 'options' in multiRes);
  assert.equal(multiRes.from, '\\cite{devlin2019, '.length);
  assert.equal(multiRes.to, multiPos);
  assert.deepEqual(multiRes.options.map(o => o.label), ['vaswani2017'], 'both leading and trailing keys in list are marked used');
  const multiApplied = applyCompletion(multiDoc, multiRes.options[0], multiRes.from, multiRes.to!);
  assert.equal(multiApplied.doc, '\\cite{devlin2019, vaswani2017, knuth1984}');

  // 3. \begin{item|bad} and \end{cen|bad}
  const envDoc = '\\begin{itembad}';
  const envPos = '\\begin{item'.length;
  const envRes = query(envDoc, { pos: envPos });
  assert.ok(envRes && 'options' in envRes);
  assert.equal(envRes.from, '\\begin{'.length);
  assert.equal(envRes.to, envPos);
  const itemizeOpt = envRes.options.find(o => o.label === 'itemize')!;
  const envApplied = applyCompletion(envDoc, itemizeOpt, envRes.from, envRes.to!);
  assert.equal(envApplied.doc, '\\begin{itemize}\n  \n\\end{itemize}');

  const endEnvDoc = '\\begin{center}\n  x\n\\end{cenbad}';
  const endEnvPos = endEnvDoc.lastIndexOf('cen') + 'cen'.length;
  const endEnvRes = query(endEnvDoc, { pos: endEnvPos });
  assert.ok(endEnvRes && 'options' in endEnvRes);
  assert.equal(endEnvRes.to, endEnvPos);
  const centerOpt = endEnvRes.options.find(o => o.label === 'center')!;
  assert.equal(applyCompletion(endEnvDoc, centerOpt, endEnvRes.from, endEnvRes.to!).doc, '\\begin{center}\n  x\n\\end{center}');

  // 4. \ref{fig:ov|bad}
  const refDoc = '\\ref{fig:ovbad}';
  const refPos = '\\ref{fig:ov'.length;
  const refRes = query(refDoc, { pos: refPos });
  assert.ok(refRes && 'options' in refRes);
  assert.equal(refRes.from, '\\ref{'.length);
  assert.equal(refRes.to, refPos);
  const refApplied = applyCompletion(refDoc, refRes.options.find(o => o.label === 'fig:overview')!, refRes.from, refRes.to!);
  assert.equal(refApplied.doc, '\\ref{fig:overview}');

  // 5. \includegraphics{fig|ures/plot.png}, \input{sec|tions/method.tex}, \include{sec|tions/method.tex}, \sec|tion
  const figDoc = '\\includegraphics{figures/plot.png}';
  const figPos = '\\includegraphics{fig'.length;
  const figRes = query(figDoc, { pos: figPos });
  assert.ok(figRes && 'options' in figRes);
  assert.equal(figRes.to, figPos);
  assert.equal(applyCompletion(figDoc, figRes.options.find(o => o.label === 'figures/arch.pdf')!, figRes.from, figRes.to!).doc, '\\includegraphics{figures/arch.pdf}');

  // Paths containing spaces must replace the entire path up to '}' without leaving trailing words,
  // while unfinished arguments (without a matching closing '}') must NOT delete following prose.
  const figSpaceDoc = '\\includegraphics{figures/old plot.png}';
  const figSpacePos = '\\includegraphics{fig'.length;
  const figSpaceRes = query(figSpaceDoc, { pos: figSpacePos });
  assert.ok(figSpaceRes && 'options' in figSpaceRes);
  assert.equal(figSpaceRes.to, figSpacePos);
  assert.equal(applyCompletion(figSpaceDoc, figSpaceRes.options.find(o => o.label === 'figures/arch.pdf')!, figSpaceRes.from, figSpaceRes.to!).doc, '\\includegraphics{figures/arch.pdf}');

  const nestedClosedFig = '\\emph{\\includegraphics{figures/old plot.png}}';
  const nestedClosedPos = '\\emph{\\includegraphics{fig'.length;
  const nestedClosedRes = query(nestedClosedFig, { pos: nestedClosedPos });
  assert.ok(nestedClosedRes && 'options' in nestedClosedRes);
  assert.equal(applyCompletion(nestedClosedFig, nestedClosedRes.options.find(o => o.label === 'figures/arch.pdf')!, nestedClosedRes.from, nestedClosedRes.to!).doc, '\\emph{\\includegraphics{figures/arch.pdf}}');

  const inpDoc = '\\input{sections/method.tex}';
  const inpPos = '\\input{sec'.length;
  const inpRes = query(inpDoc, { pos: inpPos, file: 'main.tex' });
  assert.ok(inpRes && 'options' in inpRes);
  assert.equal(inpRes.to, inpPos);
  assert.equal(applyCompletion(inpDoc, inpRes.options.find(o => o.label === 'sections/intro.tex')!, inpRes.from, inpRes.to!).doc, '\\input{sections/intro.tex}');

  const inpSpaceDoc = '\\input{sections/old chapter.tex}';
  const inpSpacePos = '\\input{sec'.length;
  const inpSpaceRes = query(inpSpaceDoc, { pos: inpSpacePos, file: 'main.tex' });
  assert.ok(inpSpaceRes && 'options' in inpSpaceRes);
  assert.equal(inpSpaceRes.to, inpSpacePos);
  assert.equal(applyCompletion(inpSpaceDoc, inpSpaceRes.options.find(o => o.label === 'sections/intro.tex')!, inpSpaceRes.from, inpSpaceRes.to!).doc, '\\input{sections/intro.tex}');

  const unclosedInp = '\\input{sec and the existing sentence continues.';
  const unclosedInpPos = '\\input{sec'.length;
  const unclosedInpRes = query(unclosedInp, { pos: unclosedInpPos, file: 'main.tex' });
  assert.ok(unclosedInpRes && 'options' in unclosedInpRes);
  assert.equal(
    applyCompletion(unclosedInp, unclosedInpRes.options.find(o => o.label === 'sections/method.tex')!, unclosedInpRes.from, unclosedInpRes.to!).doc,
    '\\input{sections/method.tex and the existing sentence continues.',
    'unclosed \\input preserves following prose',
  );

  const nestedUnclosedInp = '\\emph{See \\input{sec in the draft}';
  const nestedUnclosedPos = '\\emph{See \\input{sec'.length;
  const nestedUnclosedRes = query(nestedUnclosedInp, { pos: nestedUnclosedPos, file: 'main.tex' });
  assert.ok(nestedUnclosedRes && 'options' in nestedUnclosedRes);
  assert.equal(
    applyCompletion(nestedUnclosedInp, nestedUnclosedRes.options.find(o => o.label === 'sections/method.tex')!, nestedUnclosedRes.from, nestedUnclosedRes.to!).doc,
    '\\emph{See \\input{sections/method.tex in the draft}',
    'unclosed \\input inside outer group does not consume text up to outer closing brace',
  );

  // Multiline outer group + unclosed inner \input must not delete trailing prose.
  const multilineUnclosed = '\\emph{See\n\\input{sec in the draft}';
  const multilineUnclosedPos = '\\emph{See\n\\input{sec'.length;
  const multilineUnclosedRes = query(multilineUnclosed, { pos: multilineUnclosedPos, file: 'main.tex' });
  assert.ok(multilineUnclosedRes && 'options' in multilineUnclosedRes);
  assert.equal(
    applyCompletion(multilineUnclosed, multilineUnclosedRes.options.find(o => o.label === 'sections/method.tex')!, multilineUnclosedRes.from, multilineUnclosedRes.to!).doc,
    '\\emph{See\n\\input{sections/method.tex in the draft}',
    'multiline outer group keeps trailing prose when inner \\input is unclosed',
  );

  // Multiline outer group whose closing brace is on the next line still replaces a closed spaced path.
  const multilineClosedFig = '\\emph{\\includegraphics{figures/old plot.png}\n}';
  const multilineClosedPos = '\\emph{\\includegraphics{fig'.length;
  const multilineClosedRes = query(multilineClosedFig, { pos: multilineClosedPos });
  assert.ok(multilineClosedRes && 'options' in multilineClosedRes);
  assert.equal(
    applyCompletion(multilineClosedFig, multilineClosedRes.options.find(o => o.label === 'figures/arch.pdf')!, multilineClosedRes.from, multilineClosedRes.to!).doc,
    '\\emph{\\includegraphics{figures/arch.pdf}\n}',
    'closed spaced path inside multiline outer group replaces full path cleanly',
  );

  // Braces inside LaTeX % comments must not affect brace balance.
  const commentedBraceFig = '% {\n\\includegraphics{figures/old plot.png} % }\n';
  const commentedBracePos = '% {\n\\includegraphics{fig'.length;
  const commentedBraceRes = query(commentedBraceFig, { pos: commentedBracePos });
  assert.ok(commentedBraceRes && 'options' in commentedBraceRes);
  assert.equal(
    applyCompletion(commentedBraceFig, commentedBraceRes.options.find(o => o.label === 'figures/arch.pdf')!, commentedBraceRes.from, commentedBraceRes.to!).doc,
    '% {\n\\includegraphics{figures/arch.pdf} % }\n',
    'commented braces do not confuse path replacement',
  );

  const commentedCloseUnclosed = '\\input{sec in prose % }\n';
  const commentedClosePos = '\\input{sec'.length;
  const commentedCloseRes = query(commentedCloseUnclosed, { pos: commentedClosePos, file: 'main.tex' });
  assert.ok(commentedCloseRes && 'options' in commentedCloseRes);
  assert.equal(
    applyCompletion(commentedCloseUnclosed, commentedCloseRes.options.find(o => o.label === 'sections/method.tex')!, commentedCloseRes.from, commentedCloseRes.to!).doc,
    '\\input{sections/method.tex in prose % }\n',
    'closing brace inside comment does not trigger spaced-path replacement',
  );

  // Unclosed path directly before a LaTeX comment must never delete the comment.
  const adjacentCommentUnclosed = '\\input{sec%note }';
  const adjacentCommentPos = '\\input{sec'.length;
  const adjacentCommentRes = query(adjacentCommentUnclosed, { pos: adjacentCommentPos, file: 'main.tex' });
  assert.ok(adjacentCommentRes && 'options' in adjacentCommentRes);
  assert.equal(
    applyCompletion(adjacentCommentUnclosed, adjacentCommentRes.options.find(o => o.label === 'sections/method.tex')!, adjacentCommentRes.from, adjacentCommentRes.to!).doc,
    '\\input{sections/method.tex%note }',
    'unclosed path preserves adjacent LaTeX comment',
  );

  // A very long preceding comment line (>4 KiB) with '{' must not distort brace balance on the next line.
  const longCommentDoc = `% ${'c'.repeat(4700)} {\n\\includegraphics{figures/old plot.png}`;
  const longCommentPos = longCommentDoc.indexOf('\\includegraphics{fig') + '\\includegraphics{fig'.length;
  const longCommentRes = query(longCommentDoc, { pos: longCommentPos });
  assert.ok(longCommentRes && 'options' in longCommentRes);
  assert.equal(
    applyCompletion(longCommentDoc, longCommentRes.options.find(o => o.label === 'figures/arch.pdf')!, longCommentRes.from, longCommentRes.to!).doc,
    `% ${'c'.repeat(4700)} {\n\\includegraphics{figures/arch.pdf}`,
    'long truncated preceding comment does not distort brace balance',
  );

  // A very long non-comment line (>4 KiB) followed by an enclosing group + unclosed \input
  // (both single-line and multiline) must still see the opening '{' and preserve trailing prose.
  const longSameLineDoc = `${'x'.repeat(4700)}\\emph{See \\input{sec in the draft}`;
  const longSameLinePos = longSameLineDoc.indexOf('\\input{sec') + '\\input{sec'.length;
  const longSameLineRes = query(longSameLineDoc, { pos: longSameLinePos, file: 'main.tex' });
  assert.ok(longSameLineRes && 'options' in longSameLineRes);
  assert.equal(
    applyCompletion(longSameLineDoc, longSameLineRes.options.find(o => o.label === 'sections/method.tex')!, longSameLineRes.from, longSameLineRes.to!).doc,
    `${'x'.repeat(4700)}\\emph{See \\input{sections/method.tex in the draft}`,
    'long single line preserves enclosing group and trailing prose',
  );

  const longMultiLineDoc = `${'x'.repeat(4700)}\\emph{See\n\\input{sec in the draft}`;
  const longMultiLinePos = longMultiLineDoc.indexOf('\\input{sec') + '\\input{sec'.length;
  const longMultiLineRes = query(longMultiLineDoc, { pos: longMultiLinePos, file: 'main.tex' });
  assert.ok(longMultiLineRes && 'options' in longMultiLineRes);
  assert.equal(
    applyCompletion(longMultiLineDoc, longMultiLineRes.options.find(o => o.label === 'sections/method.tex')!, longMultiLineRes.from, longMultiLineRes.to!).doc,
    `${'x'.repeat(4700)}\\emph{See\n\\input{sections/method.tex in the draft}`,
    'long preceding non-comment line preserves enclosing group and trailing prose',
  );

  // Pathological >1024-char unbroken suffix must NOT perform a partial 1024-char truncation.
  const longSuffix = 'x'.repeat(1025);
  const longCiteDoc = `\\cite{vas${longSuffix}}`;
  const longCitePos = '\\cite{vas'.length;
  const longCiteRes = query(longCiteDoc, { pos: longCitePos });
  assert.ok(longCiteRes && 'options' in longCiteRes);
  assert.equal(
    applyCompletion(longCiteDoc, longCiteRes.options.find(o => o.label === 'vaswani2017')!, longCiteRes.from, longCiteRes.to!).doc,
    `\\cite{vaswani2017${longSuffix}}`,
    'does not leave a partial 1-char remnant by truncating at 1024 chars',
  );

  const incDoc = '\\include{sections/method.tex}';
  const incPos = '\\include{sec'.length;
  const incRes = query(incDoc, { pos: incPos, file: 'main.tex' });
  assert.ok(incRes && 'options' in incRes);
  assert.equal(incRes.to, incPos);
  assert.equal(applyCompletion(incDoc, incRes.options.find(o => o.label === 'sections/intro.tex')!, incRes.from, incRes.to!).doc, '\\include{sections/intro}');

  const cmdDoc = '\\section{Intro}';
  const cmdPos = '\\sec'.length;
  const cmdRes = query(cmdDoc, { pos: cmdPos });
  assert.ok(cmdRes && 'options' in cmdRes);
  assert.equal(cmdRes.from, 0);
  assert.equal(cmdRes.to, cmdPos);
  const cmdApplied = applyCompletion(cmdDoc, cmdRes.options.find(o => o.label === '\\subsection')!, cmdRes.from, cmdRes.to!);
  assert.equal(cmdApplied.doc, '\\subsection{Intro}', 'does not duplicate braces or leave trailing command suffix');

  // 6. Typst @vas|bad. and #fig|ure(body)
  const typstCite = 'See @vasbad.';
  const typstCitePos = 'See @vas'.length;
  const typstCiteRes = query(typstCite, { pos: typstCitePos, file: 'main.typ' });
  assert.ok(typstCiteRes && 'options' in typstCiteRes);
  assert.equal(typstCiteRes.to, typstCitePos);
  assert.equal(applyCompletion(typstCite, typstCiteRes.options.find(o => o.label === '@vaswani2017')!, typstCiteRes.from, typstCiteRes.to!).doc, 'See @vaswani2017.');

  const typstFn = '#figure(body)';
  const typstFnPos = '#fig'.length;
  const typstFnRes = query(typstFn, { pos: typstFnPos, file: 'main.typ' });
  assert.ok(typstFnRes && 'options' in typstFnRes);
  assert.equal(typstFnRes.to, typstFnPos);
  assert.equal(applyCompletion(typstFn, typstFnRes.options.find(o => o.label === '#table')!, typstFnRes.from, typstFnRes.to!).doc, '#table(body)');
});

test('reference commands merge live buffer labels with other project files and ignore comments', () => {
  const liveDoc = '\\section{Intro}\\label{sec:live-new}\n% \\label{sec:commented}\nAs shown in \\cref{';
  for (const cmd of ['\\ref{', '\\eqref{', '\\cref{', '\\Cref{', '\\autoref{', '\\pageref{', '\\nameref{']) {
    const doc = liveDoc.replace('\\cref{', cmd);
    const res = query(doc, { file: 'sections/intro.tex' });
    assert.ok(res && 'options' in res, `${cmd} activates completion`);
    const labels = res.options.map(o => o.label);
    assert.ok(labels.includes('sec:live-new'), 'live unsaved label is suggested immediately');
    assert.ok(!labels.includes('sec:commented'), 'commented label is ignored');
    assert.ok(!labels.includes('sec:intro'), 'stale server label for current file is replaced by live buffer scan');
    assert.ok(labels.includes('fig:arch'), 'label from another project file is included');
    assert.equal(res.options.find(o => o.label === 'fig:arch')?.detail, 'sections/method.tex');
  }

  // Fallback without server context still suggests live buffer labels.
  const offline = query('\\label{eq:local}\nSee \\eqref{', { context: null });
  assert.ok(offline && 'options' in offline);
  assert.deepEqual(offline.options.map(o => o.label), ['eq:local']);
});

test('includegraphics, input, and include complete project figure and TeX paths (including nested baseDir)', () => {
  const fig = query('\\includegraphics[width=0.8\\linewidth]{fig');
  assert.ok(fig && 'options' in fig);
  assert.equal(fig.from, '\\includegraphics[width=0.8\\linewidth]{'.length);
  assert.deepEqual(fig.options.map(o => o.label), ['figures/arch.pdf', 'figures/plot.png', 'figures/diagram.svg']);

  const inp = query('\\input{', { file: 'main.tex' });
  assert.ok(inp && 'options' in inp);
  assert.deepEqual(inp.options.map(o => o.label), ['sections/intro.tex', 'sections/method.tex'], 'excludes current file');

  const inc = query('\\include{', { file: 'main.tex' });
  assert.ok(inc && 'options' in inc);
  const methodOption = inc.options.find(o => o.label === 'sections/method.tex')!;
  assert.equal(methodOption.apply, 'sections/method', '\\include strips .tex extension');

  // Nested manuscript: baseDir = 'paper', figures/texFiles are relative to paper/.
  const nestedContext: SourceCompletionContext = {
    bibliography: [],
    labels: [],
    macros: [],
    figures: ['figures/chart.png'],
    texFiles: ['main.tex', 'sections/intro.tex'],
    baseDir: 'paper',
  };
  const nestedFig = query('\\includegraphics{', { file: 'paper/sections/intro.tex', context: nestedContext });
  assert.ok(nestedFig && 'options' in nestedFig);
  assert.deepEqual(nestedFig.options.map(o => o.label), ['figures/chart.png']);

  const nestedInpMain = query('\\input{', { file: 'paper/main.tex', context: nestedContext });
  assert.ok(nestedInpMain && 'options' in nestedInpMain);
  assert.deepEqual(nestedInpMain.options.map(o => o.label), ['sections/intro.tex'], 'excludes current nested main.tex via baseDir');

  const nestedInpIntro = query('\\input{', { file: 'paper/sections/intro.tex', context: nestedContext });
  assert.ok(nestedInpIntro && 'options' in nestedInpIntro);
  assert.deepEqual(nestedInpIntro.options.map(o => o.label), ['main.tex'], 'excludes current nested sections/intro.tex via baseDir');
});

test('begin/end environments handle unclosed, already-closed, and nested same-name environments', () => {
  const doc = '  \\begin{eq';
  const res = query(doc);
  assert.ok(res && 'options' in res);
  const eq = res.options.find(o => o.label === 'equation')!;
  assert.ok(eq);
  const inserted = applyCompletion(doc, eq, res.from, doc.length);
  assert.equal(inserted.doc, '  \\begin{equation}\n    \n  \\end{equation}');
  assert.equal(inserted.cursor, '  \\begin{equation}\n    '.length, 'cursor lands indented between begin and end');

  // When closing brace already exists right after cursor (\begin{al|}), do not duplicate `}`.
  const braced = '\\begin{al}';
  const bracedRes = query(braced, { pos: '\\begin{al'.length });
  assert.ok(bracedRes && 'options' in bracedRes);
  assert.ok(!bracedRes.options.some(o => o.label === 'al'), 'does not echo partial unfinished env name');
  const align = bracedRes.options.find(o => o.label === 'align')!;
  const bracedInserted = applyCompletion(braced, align, bracedRes.from, '\\begin{al'.length);
  assert.equal(bracedInserted.doc, '\\begin{align}\n  \n\\end{align}');

  // When matching \end{align} already exists below, do not insert a duplicate \end{align}.
  const alreadyClosed = '\\begin{al}\n  x = 1\n\\end{align}';
  const closedRes = query(alreadyClosed, { pos: '\\begin{al'.length });
  assert.ok(closedRes && 'options' in closedRes);
  const closedAlign = closedRes.options.find(o => o.label === 'align')!;
  const closedInserted = applyCompletion(alreadyClosed, closedAlign, closedRes.from, '\\begin{al'.length);
  assert.equal(closedInserted.doc, '\\begin{align}\n  x = 1\n\\end{align}');
  assert.equal(closedInserted.cursor, '\\begin{align}'.length);

  // Nested same-name environment: outer \begin{itemize}...\end{itemize} must NOT stop
  // an inner \begin{it|} from inserting its own matching \end{itemize}.
  const nestedDoc = '\\begin{itemize}\n  \\item outer\n  \\begin{it}\n\\end{itemize}';
  const nestedPos = nestedDoc.lastIndexOf('\\begin{it') + '\\begin{it'.length;
  const nestedRes = query(nestedDoc, { pos: nestedPos });
  assert.ok(nestedRes && 'options' in nestedRes);
  const itemizeOpt = nestedRes.options.find(o => o.label === 'itemize')!;
  const nestedInserted = applyCompletion(nestedDoc, itemizeOpt, nestedRes.from, nestedRes.to!);
  assert.equal(
    nestedInserted.doc,
    '\\begin{itemize}\n  \\item outer\n  \\begin{itemize}\n    \n  \\end{itemize}\n\\end{itemize}',
    'nested same-name environment inserts its own matching \\end{itemize}',
  );
  assert.equal(
    isEnvironmentClosed('\n\\end{itemize}', 'itemize', '\\begin{itemize}\n  \\item outer\n  '),
    false,
  );

  // Nested same-name environment where inner IS already closed: do NOT insert a duplicate.
  const nestedAlreadyClosed = '\\begin{itemize}\n  \\begin{it}\n    \\item inner\n  \\end{itemize}\n\\end{itemize}';
  const nestedClosedPos = nestedAlreadyClosed.lastIndexOf('\\begin{it') + '\\begin{it'.length;
  const nestedClosedRes = query(nestedAlreadyClosed, { pos: nestedClosedPos });
  assert.ok(nestedClosedRes && 'options' in nestedClosedRes);
  const nestedClosedInserted = applyCompletion(
    nestedAlreadyClosed,
    nestedClosedRes.options.find(o => o.label === 'itemize')!,
    nestedClosedRes.from,
    nestedClosedRes.to!,
  );
  assert.equal(
    nestedClosedInserted.doc,
    '\\begin{itemize}\n  \\begin{itemize}\n    \\item inner\n  \\end{itemize}\n\\end{itemize}',
  );

  // \end{...} boosts the innermost unclosed environment.
  const endDoc = '\\begin{figure}\n  \\begin{center}\n    x\n  \\end{';
  assert.equal(findOpenEnvironment(endDoc.slice(0, endDoc.lastIndexOf('\\end{'))), 'center');
  assert.equal(isEnvironmentClosed('  x\n\\end{align}', 'align'), true);
  assert.equal(isEnvironmentClosed('\\begin{align}\n\\end{align}', 'align'), false);
  const endRes = query(endDoc);
  assert.ok(endRes && 'options' in endRes);
  const center = endRes.options.find(o => o.label === 'center')!;
  assert.equal(center.boost, 99);
  const endApplied = applyCompletion(endDoc, center, endRes.from, endDoc.length);
  assert.equal(endApplied.doc, '\\begin{figure}\n  \\begin{center}\n    x\n  \\end{center}');
});

test('LaTeX commands include curated commands, dispatch input.complete for retriggering, and honor live macro deletion via file provenance', () => {
  const doc = '\\newcommand{\\myOp}[1]{\\mathbf{#1}}\n\\DeclareMathOperator{\\myLoss}{Loss}\n\\def\\myPair#1#2{(#1,#2)}\n\\my';
  const res = query(doc);
  assert.ok(res && 'options' in res);
  assert.equal(res.from, doc.length - 3);
  const labels = res.options.map(o => o.label);
  assert.ok(labels.includes('\\myOp'));
  assert.ok(labels.includes('\\myLoss'));
  assert.ok(labels.includes('\\myPair'));
  assert.ok(labels.includes('\\norm'), 'project macro from macros.sty included');
  assert.ok(!labels.includes('\\staleMacro'), 'deleted macro from current file is removed immediately via file provenance');
  assert.ok(labels.includes('\\section'), 'built-in command included');

  const myOp = res.options.find(o => o.label === '\\myOp')!;
  const applied = applyCompletion(doc, myOp, res.from, doc.length);
  assert.ok(applied.doc.endsWith('\\myOp{}'));
  assert.equal(applied.cursor, applied.doc.length - 1, 'cursor lands inside {} for 1-arg macro');
  assert.equal(applied.tr?.isUserEvent('input.complete'), true);
  assert.equal(applied.tr?.annotation(pickedCompletion), myOp);

  // Accepting \cite or \begin dispatches both pickedCompletion and input.complete so activateOnCompletion fires.
  const citeCmdRes = query('\\cit');
  assert.ok(citeCmdRes && 'options' in citeCmdRes);
  const citeCmd = citeCmdRes.options.find(o => o.label === '\\cite')!;
  const citeCmdApplied = applyCompletion('\\cit', citeCmd, citeCmdRes.from, citeCmdRes.to!);
  assert.equal(citeCmdApplied.doc, '\\cite{}');
  assert.equal(citeCmdApplied.cursor, '\\cite{'.length);
  assert.equal(citeCmdApplied.tr?.isUserEvent('input.complete'), true);
  assert.equal(citeCmdApplied.tr?.annotation(pickedCompletion), citeCmd);
  assert.equal(shouldActivateAfterCompletion(citeCmd), true);

  const beginCmdRes = query('\\beg');
  assert.ok(beginCmdRes && 'options' in beginCmdRes);
  const beginCmd = beginCmdRes.options.find(o => o.label === '\\begin')!;
  const beginCmdApplied = applyCompletion('\\beg', beginCmd, beginCmdRes.from, beginCmdRes.to!);
  assert.equal(beginCmdApplied.doc, '\\begin{}');
  assert.equal(beginCmdApplied.cursor, '\\begin{'.length);
  assert.equal(beginCmdApplied.tr?.isUserEvent('input.complete'), true);
  assert.equal(beginCmdApplied.tr?.annotation(pickedCompletion), beginCmd);
  assert.equal(shouldActivateAfterCompletion(beginCmd), true);

  // Explicit trigger on bare `\` opens commands.
  const explicitRes = query('\\', { explicit: true });
  assert.ok(explicitRes && 'options' in explicitRes && explicitRes.options.length > 20);

  assert.equal(shouldActivateAfterCompletion({ label: '\\cite' }), true);
  assert.equal(shouldActivateAfterCompletion({ label: '\\ref' }), true);
  assert.equal(shouldActivateAfterCompletion({ label: '\\begin' }), true);
  assert.equal(shouldActivateAfterCompletion({ label: '\\textbf' }), false);
});

test('Typst files complete @citations and #functions without triggering on email addresses', () => {
  const cite = query('As shown in @vas', { file: 'main.typ' });
  assert.ok(cite && 'options' in cite);
  assert.equal(cite.from, 'As shown in '.length);
  assert.deepEqual(cite.options.map(o => o.label), ['@vaswani2017', '@devlin2019', '@knuth1984']);

  assert.equal(query('Contact alice@example', { file: 'main.typ' }), null, 'email address does not trigger citation popup');
  assert.equal(query('// @vas', { file: 'main.typ' }), null, 'Typst line comment does not trigger popup');

  const fn = query('#fig', { file: 'main.typ' });
  assert.ok(fn && 'options' in fn);
  assert.ok(fn.options.some(o => o.label === '#figure'));
  assert.equal(query('#', { file: 'main.typ' }), null);
  assert.ok(query('#', { file: 'main.typ', explicit: true }));
});

test('shared label and macro scanners support \\providecommand, reject \\providenewcommand, and record file provenance', () => {
  const tex = [
    '% \\label{ignored} \\newcommand{\\ignored}{x}',
    '\\section{Methods}\\label{sec:methods}',
    '\\\\label{sec:escaped-linebreak}',
    '\\newcommand*{\\vecx}[1]{\\mathbf{#1}}',
    '\\renewcommand{\\foo}[2]{#1+#2}',
    '\\providecommand{\\barx}[1]{\\bar{#1}}',
    '\\providecommand*{\\baz}{0}',
    '\\providenewcommand{\\typoMacro}{bad}',
    '\\DeclareMathOperator*{\\softmax}{softmax}',
    '\\def\\internal@macro{secret}',
    '\\def\\pair#1#2{(#1,#2)}',
  ].join('\n');
  assert.deepEqual(extractTexLabels(tex, 'a.tex'), [{ label: 'sec:methods', file: 'a.tex', line: 2 }]);
  assert.deepEqual(scanBufferLabels(tex, 'a.tex'), [{ label: 'sec:methods', file: 'a.tex', line: 2 }]);
  const expectedMacros = [
    { name: '\\vecx', args: 1, file: 'a.tex', line: 4 },
    { name: '\\foo', args: 2, file: 'a.tex', line: 5 },
    { name: '\\barx', args: 1, file: 'a.tex', line: 6 },
    { name: '\\baz', file: 'a.tex', line: 7 },
    { name: '\\softmax', file: 'a.tex', line: 9 },
    { name: '\\pair', args: 2, file: 'a.tex', line: 11 },
  ];
  assert.deepEqual(extractTexMacros(tex, 'a.tex'), expectedMacros);
  assert.deepEqual(scanBufferMacros(tex, 'a.tex'), expectedMacros);
  assert.ok(!expectedMacros.some(m => m.name === '\\typoMacro'), '\\providenewcommand is not treated as a macro definition');
});

test('bounded live buffer scanning stays fast on very large buffers while preserving nearby edits and server metadata', () => {
  // Build an ~8 MiB document with a far-away label and a nearby label at the end.
  const fillerLine = 'The quick brown fox jumps over the lazy dog in an ordinary prose sentence.\n';
  const filler = fillerLine.repeat(110_000); // ~8.2 MiB
  const hugeDoc = `\\label{sec:far-start}\n${filler}\\label{sec:near-end}\nSee \\ref{`;
  const state = EditorState.create({ doc: hugeDoc });
  const source = latexCompletionSource(() => SAMPLE_CONTEXT, () => 'sections/intro.tex');

  const started = performance.now();
  const res = source(new CompletionContext(state, hugeDoc.length, false));
  const elapsedMs = performance.now() - started;

  assert.ok(res && 'options' in res);
  const labels = res.options.map(o => o.label);
  assert.ok(labels.includes('sec:near-end'), 'nearby live label within bounded window is found');
  assert.ok(labels.includes('sec:intro'), 'server-indexed labels for current file are preserved when live scan is windowed');
  assert.ok(labels.includes('fig:arch'), 'server-indexed labels from other files are included');
  assert.ok(elapsedMs < 200, `bounded scan on ~8 MiB document stayed fast (${elapsedMs.toFixed(1)}ms)`);
});

test('large-buffer scan strictly clamps slice offsets on a 1 MiB single line', () => {
  const hugeLine = `\\label{sec:start-of-huge-line} ${'a'.repeat(1024 * 1024)} \\label{sec:end-of-huge-line} \\ref{`;
  const state = EditorState.create({ doc: hugeLine });
  assert.equal(state.doc.lines, 1);

  const endWin = liveScanWindow(state.doc, hugeLine.length);
  assert.equal(endWin.to - endWin.from, 64 * 1024, 'slice at end of 1 MiB single line is strictly clamped to 64 KiB');
  assert.equal(endWin.coveredLines, null, 'partially sliced single line is not marked as completely covered');

  const midWin = liveScanWindow(state.doc, 512 * 1024);
  assert.equal(midWin.to - midWin.from, 128 * 1024, 'slice in middle of 1 MiB single line is strictly clamped to ±64 KiB');
  assert.equal(midWin.coveredLines, null, 'partially sliced single line not reaching EOF covers no complete lines');

  const source = latexCompletionSource(() => null, () => 'big.tex');
  const started = performance.now();
  const res = source(new CompletionContext(state, hugeLine.length, false));
  const elapsedMs = performance.now() - started;

  assert.ok(res && 'options' in res);
  const labels = res.options.map(o => o.label);
  assert.ok(labels.includes('sec:end-of-huge-line'), 'nearby label at end of 1 MiB line is discovered');
  assert.ok(!labels.includes('sec:start-of-huge-line'), 'label at start of 1 MiB line is outside clamped window');
  assert.ok(elapsedMs < 150, `completion at end of 1 MiB single line stayed fast (${elapsedMs.toFixed(1)}ms)`);
});

test('large-buffer windowed scan maps saved lines through edits: keeps shifted surviving definitions and drops deleted EOF/nearby definitions', () => {
  // Construct a >600 KB saved document with:
  // - distant definitions at lines 1-2
  // - surviving definitions at lines 6050-6051 (which will shift to 5050-5051 after deleting 1,000 earlier lines)
  // - trailing definitions at the last two lines (which will be deleted at EOF)
  const fillerLine = 'Ordinary manuscript prose filling space between distant and nearby sections.\n';
  const linesBeforeSurviving = 6047; // lines 3..6049
  const linesAfterSurviving = 1950;  // lines 6052..8001 (gives ~616 KB saved, ~539 KB after deleting 1,000 lines)
  const savedDoc = [
    '\\newcommand{\\distantMacro}{D}\n',
    '\\label{sec:distant}\n',
    fillerLine.repeat(linesBeforeSurviving),
    '\\label{sec:surviving}\n',
    '\\newcommand{\\survivingMacro}{S}\n',
    fillerLine.repeat(linesAfterSurviving),
    '\\newcommand{\\staleNearMacro}{N}\n',
    '\\label{sec:staleNear}\n',
    '\\newcommand{\\staleEofMacro}{E}\n',
    '\\label{sec:staleEof}',
  ].join('');
  assert.ok(savedDoc.length > 600_000, `expected > 600 KB saved doc, got ${savedDoc.length}`);

  let state = EditorState.create({ doc: savedDoc, extensions: [completionOriginField] });
  const totalSavedLines = state.doc.lines;
  const survivingLabelLine = 6050;
  const survivingMacroLine = 6051;
  assert.equal(state.doc.line(survivingLabelLine).text, '\\label{sec:surviving}');
  assert.equal(state.doc.line(survivingMacroLine).text, '\\newcommand{\\survivingMacro}{S}');
  const staleNearMacroLine = totalSavedLines - 3;
  const staleNearLabelLine = totalSavedLines - 2;
  const staleEofMacroLine = totalSavedLines - 1;
  const staleEofLabelLine = totalSavedLines;

  const largeContext: SourceCompletionContext = {
    bibliography: [],
    labels: [
      { label: 'sec:distant', file: 'sections/intro.tex', line: 2 },
      { label: 'sec:surviving', file: 'sections/intro.tex', line: survivingLabelLine },
      { label: 'sec:staleNear', file: 'sections/intro.tex', line: staleNearLabelLine },
      { label: 'sec:staleEof', file: 'sections/intro.tex', line: staleEofLabelLine },
    ],
    macros: [
      { name: '\\distantMacro', file: 'sections/intro.tex', line: 1 },
      { name: '\\survivingMacro', file: 'sections/intro.tex', line: survivingMacroLine },
      { name: '\\staleNearMacro', file: 'sections/intro.tex', line: staleNearMacroLine },
      { name: '\\staleEofMacro', file: 'sections/intro.tex', line: staleEofMacroLine },
    ],
    figures: [],
    texFiles: [],
  };

  // Delete 1,000 earlier lines (lines 100..1099), erase the near-EOF definitions, and delete the final 2 EOF lines.
  const delEarlierFrom = state.doc.line(100).from;
  const delEarlierTo = state.doc.line(1100).from;
  const delNearFrom = state.doc.line(staleNearMacroLine).from;
  const delEofTo = state.doc.length;
  state = state.update({
    changes: [
      { from: delEarlierFrom, to: delEarlierTo, insert: '' },
      { from: delNearFrom, to: delEofTo, insert: 'Near cursor line\n\\st' },
    ],
  }).state;

  assert.ok(state.doc.length > 524_288, `edited doc remains > 512 KiB (${state.doc.length})`);
  // Surviving definitions moved from 6050-6051 to 5050-5051, outside the live scan window around EOF (~6170..7000).
  assert.equal(state.doc.line(5050).text, '\\label{sec:surviving}');
  assert.equal(state.doc.line(5051).text, '\\newcommand{\\survivingMacro}{S}');

  const source = latexCompletionSource(() => largeContext, () => 'sections/intro.tex');
  const cmdRes = source(new CompletionContext(state, state.doc.length, false));
  assert.ok(cmdRes && 'options' in cmdRes);
  const cmdLabels = cmdRes.options.map(o => o.label);
  assert.ok(cmdLabels.includes('\\distantMacro'), 'distant valid macro is preserved');
  assert.ok(cmdLabels.includes('\\survivingMacro'), 'shifted surviving macro outside live scan is preserved');
  assert.ok(!cmdLabels.includes('\\staleNearMacro'), 'deleted near-cursor macro is removed');
  assert.ok(!cmdLabels.includes('\\staleEofMacro'), 'deleted EOF macro is removed');

  const refState = state.update({
    changes: { from: state.doc.length - 3, to: state.doc.length, insert: '\\ref{' },
  }).state;
  const refRes = source(new CompletionContext(refState, refState.doc.length, false));
  assert.ok(refRes && 'options' in refRes);
  const refLabels = refRes.options.map(o => o.label);
  assert.ok(refLabels.includes('sec:distant'), 'distant valid label is preserved');
  assert.ok(refLabels.includes('sec:surviving'), 'shifted surviving label outside live scan is preserved');
  assert.ok(!refLabels.includes('sec:staleNear'), 'deleted near-cursor label is removed');
  assert.ok(!refLabels.includes('sec:staleEof'), 'deleted EOF label is removed');

  // Ordinary Find & Replace (`input.replace` without clearCompletionOrigin effect) must preserve line mapping.
  const replacedState = refState.update({
    changes: { from: 0, to: 1, insert: '\\' },
    userEvent: 'input.replace',
  }).state;
  const afterReplaceRes = source(new CompletionContext(replacedState, replacedState.doc.length, false));
  assert.ok(afterReplaceRes && 'options' in afterReplaceRes);
  const afterReplaceLabels = afterReplaceRes.options.map(o => o.label);
  assert.ok(afterReplaceLabels.includes('sec:surviving'), 'Find & Replace preserves shifted surviving label');
  assert.ok(!afterReplaceLabels.includes('sec:staleEof'), 'Find & Replace does not resurrect deleted EOF label');

  // Pending save-refresh origin promotes cleanly even when edits arrive mid-fetch.
  const savedState = refState.update({ effects: beginCompletionOriginRefresh.of() }).state;
  const typedWhileFetching = savedState.update({
    changes: { from: savedState.doc.length, to: savedState.doc.length, insert: 'x' },
  }).state;
  const committed = typedWhileFetching.update({ effects: commitCompletionOriginRefresh.of() }).state;
  assert.equal(committed.field(completionOriginField).pending, null);
  assert.equal(committed.field(completionOriginField).current?.baseDoc.length, savedState.doc.length);
  assert.equal(committed.field(completionOriginField).current?.changes.newLength, typedWhileFetching.doc.length);
});

test('server sourceCompletions scans bib, Hayagriva yaml, labels, macros with provenance, figures, and enforces symlink/gitignore guards', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-completions-'));
  const root = path.join(temp, 'paper');
  const outside = path.join(temp, 'outside');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  try {
    fs.mkdirSync(path.join(root, 'sections'), { recursive: true });
    fs.mkdirSync(path.join(root, 'figures'), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    fs.writeFileSync(path.join(root, '.gitignore'), 'ignored/\n');
    fs.mkdirSync(path.join(root, 'ignored'), { recursive: true });
    fs.writeFileSync(path.join(root, 'ignored/secret.tex'), '\\label{sec:ignored}\n');

    fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\n\\newcommand{\\myVec}[1]{\\mathbf{#1}}\n\\providecommand{\\eps}{\\varepsilon}\n\\begin{document}\n\\input{sections/intro}\n\\end{document}\n');
    fs.writeFileSync(path.join(root, 'sections/intro.tex'), '\\section{Intro}\\label{sec:intro}\n% \\label{sec:commented}\n');
    fs.writeFileSync(path.join(root, 'macros.sty'), '\\DeclareMathOperator{\\diag}{diag}\n\\def\\@priv{1}\n');
    fs.writeFileSync(path.join(root, 'refs.bib'), '@article{smith2024,\n  author = {Jane Smith and Bob Doe},\n  title = {{Fast} {LaTeX} Editing},\n  year = {2024}\n}\n');
    fs.writeFileSync(path.join(root, 'typst-refs.yml'), 'typst2025:\n  type: article\n  title: Modern Typesetting\n  author: Ada Lovelace\n  date: 2025-03\n');
    fs.writeFileSync(path.join(root, 'config.yml'), 'theme: dark\nport: 3000\n');
    fs.writeFileSync(path.join(root, 'figures/chart.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    fs.writeFileSync(path.join(outside, 'leak.tex'), '\\label{sec:leaked}\n');
    fs.writeFileSync(path.join(outside, 'leak.bib'), '@misc{leaked2024, title={Secret}}\n');
    if (process.platform !== 'win32') {
      fs.symlinkSync(path.join(outside, 'leak.tex'), path.join(root, 'leak.tex'));
      fs.symlinkSync(path.join(outside, 'leak.bib'), path.join(root, 'leak.bib'));
    }

    git('init', '-q');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@localhost');
    git('add', '.gitignore', 'main.tex', 'sections/intro.tex', 'macros.sty', 'refs.bib', 'typst-refs.yml', 'config.yml', 'figures/chart.png');
    git('commit', '-qm', 'Initial');

    const result = await sourceCompletions(root);
    assert.deepEqual(result.bibliography, [
      { key: 'smith2024', title: 'Fast LaTeX Editing', author: 'Smith & Doe', year: '2024' },
      { key: 'typst2025', title: 'Modern Typesetting', author: 'Lovelace', year: '2025' },
    ]);
    assert.deepEqual(result.labels, [{ label: 'sec:intro', file: 'sections/intro.tex', line: 1 }]);
    assert.deepEqual(result.macros, [
      { name: '\\diag', file: 'macros.sty', line: 1 },
      { name: '\\myVec', args: 1, file: 'main.tex', line: 2 },
      { name: '\\eps', file: 'main.tex', line: 3 },
    ]);
    assert.deepEqual(result.figures, ['figures/chart.png']);
    assert.deepEqual(result.texFiles, ['main.tex', 'sections/intro.tex']);
    assert.equal(result.baseDir, undefined);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('server sourceCompletions resolves figures and texFiles relative to nested root document directory', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-completions-nested-'));
  const root = path.join(temp, 'repo');
  try {
    fs.mkdirSync(path.join(root, 'paper/figures'), { recursive: true });
    fs.mkdirSync(path.join(root, 'paper/sections'), { recursive: true });
    fs.mkdirSync(path.join(root, 'shared'), { recursive: true });

    fs.writeFileSync(
      path.join(root, 'paper/main.tex'),
      '\\documentclass{article}\n\\begin{document}\n\\input{sections/intro}\n\\end{document}\n',
    );
    fs.writeFileSync(path.join(root, 'paper/sections/intro.tex'), '\\section{Intro}\\label{sec:nested-intro}\n');
    fs.writeFileSync(path.join(root, 'paper/figures/chart.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(path.join(root, 'shared/logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const result = await sourceCompletions(root);
    assert.equal(result.baseDir, 'paper');
    assert.deepEqual(result.figures, ['figures/chart.png', '../shared/logo.png']);
    assert.deepEqual(result.texFiles, ['main.tex', 'sections/intro.tex']);
    assert.deepEqual(result.labels, [{ label: 'sec:nested-intro', file: 'paper/sections/intro.tex', line: 1 }]);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('server sourceCompletions enforces byte/file/walk budgets and respects .gitignore & build/dist ignores in non-Git fallback', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-completions-budget-'));
  const root = path.join(temp, 'nongit');
  try {
    fs.mkdirSync(path.join(root, 'build'), { recursive: true });
    fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
    fs.mkdirSync(path.join(root, 'node_modules/pkg'), { recursive: true });
    fs.mkdirSync(path.join(root, 'ignored-dir'), { recursive: true });
    fs.mkdirSync(path.join(root, 'many'), { recursive: true });

    fs.writeFileSync(path.join(root, '.gitignore'), 'ignored-dir/\n*.ignored.tex\n');
    fs.writeFileSync(path.join(root, 'build/output.pdf'), '%PDF-1.4\n');
    fs.writeFileSync(path.join(root, 'dist/bundle.tex'), '\\label{sec:dist}\n');
    fs.writeFileSync(path.join(root, 'node_modules/pkg/dep.tex'), '\\label{sec:nm}\n');
    fs.writeFileSync(path.join(root, 'ignored-dir/secret.tex'), '\\label{sec:gitignored-dir}\n');
    fs.writeFileSync(path.join(root, 'draft.ignored.tex'), '\\label{sec:gitignored-file}\n');

    for (let i = 0; i < 40; i++) {
      const name = `f${String(i).padStart(2, '0')}.tex`;
      fs.writeFileSync(path.join(root, 'many', name), `\\label{sec:item-${i}}\n${'a'.repeat(500)}\n`);
    }

    // 1. Respects default ignore dirs and .gitignore in non-Git fallback.
    const full = await sourceCompletions(root);
    assert.ok(!full.figures.includes('build/output.pdf'), 'build/ ignored');
    assert.ok(!full.labels.some(l => l.label === 'sec:dist'), 'dist/ ignored');
    assert.ok(!full.labels.some(l => l.label === 'sec:nm'), 'node_modules/ ignored');
    assert.ok(!full.labels.some(l => l.label === 'sec:gitignored-dir'), '.gitignore directory rule respected in non-Git fallback');
    assert.ok(!full.labels.some(l => l.label === 'sec:gitignored-file'), '.gitignore glob rule respected in non-Git fallback');
    assert.equal(full.labels.length, 40);

    // 2. Cumulative file count budget returns partial results cleanly.
    const fileCapped = await sourceCompletions(root, { maxScannedFiles: 5 });
    assert.equal(fileCapped.labels.length, 5);

    // 3. Cumulative byte budget returns partial results cleanly.
    const byteCapped = await sourceCompletions(root, { maxTotalBytes: 2200 });
    assert.ok(byteCapped.labels.length > 0 && byteCapped.labels.length <= 4, `expected <= 4 labels under 2200-byte cap, got ${byteCapped.labels.length}`);

    // 4. Flat directory walk entry cap stops before enumerating all entries.
    const walkCapped = await sourceCompletions(root, { maxWalkEntries: 15, maxListedFiles: 100 });
    assert.ok(walkCapped.texFiles.length < 20, `expected walk cap to bound enumerated files, got ${walkCapped.texFiles.length}`);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('GET /api/projects/:id/manuscript/completions scopes to project, task worktree, nested document, and missing worktree cleanly', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-completions-api-'));
  const rootA = path.join(temp, 'paper-a');
  const worktreeA = path.join(temp, 'worktree-a');
  const missingWorktree = path.join(temp, 'deleted-worktree');
  const rootB = path.join(temp, 'paper-b');
  fs.mkdirSync(path.join(rootA, 'paper/figures'), { recursive: true });
  fs.mkdirSync(path.join(rootA, 'paper/sections'), { recursive: true });
  fs.mkdirSync(worktreeA, { recursive: true });
  fs.mkdirSync(rootB, { recursive: true });
  fs.writeFileSync(path.join(rootA, 'main.tex'), '\\label{sec:main}\n');
  fs.writeFileSync(path.join(rootA, 'paper/main.tex'), '\\documentclass{article}\n\\begin{document}\n\\end{document}\n');
  fs.writeFileSync(path.join(rootA, 'paper/sections/intro.tex'), '\\label{sec:nested}\n');
  fs.writeFileSync(path.join(rootA, 'paper/figures/chart.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(path.join(worktreeA, 'main.tex'), '\\label{sec:task-branch}\n');
  fs.writeFileSync(path.join(rootB, 'main.tex'), '\\label{sec:other-project}\n');

  class InertAgent extends EventEmitter { ready = false; close() {} }
  const store = new Store(path.join(temp, 'state.sqlite3'));
  const manuscripts = new Manuscripts();
  const noReview = async () => { throw new Error('no review'); };
  const workspace = new Workspace(store, new InertAgent() as never, noReview, Object.fromEntries(AGENT_IDS.filter(id => id !== 'codex').map(id => [id, new InertAgent()])) as never);
  store.saveProject({ id: 'proj-a', name: 'Paper A', path: rootA, createdAt: 1 });
  store.saveProject({ id: 'proj-b', name: 'Paper B', path: rootB, createdAt: 1 });
  store.saveTask({ id: 'task-a', projectId: 'proj-a', name: 'task-a', title: 'Task A', instructions: '', worktree: worktreeA, threadId: null, turnId: null, model: null, status: 'idle', createdAt: 1, updatedAt: 1, feedbackCursor: 0, error: null, review: null });
  store.saveTask({ id: 'task-missing', projectId: 'proj-a', name: 'task-missing', title: 'Task Missing', instructions: '', worktree: missingWorktree, threadId: null, turnId: null, model: null, status: 'idle', createdAt: 1, updatedAt: 1, feedbackCursor: 0, error: null, review: null });
  store.saveTask({ id: 'task-empty', projectId: 'proj-a', name: 'task-empty', title: 'Task Empty', instructions: '', worktree: '', threadId: null, turnId: null, model: null, status: 'idle', createdAt: 1, updatedAt: 1, feedbackCursor: 0, error: null, review: null });
  store.saveTask({ id: 'task-b', projectId: 'proj-b', name: 'task-b', title: 'Task B', instructions: '', worktree: rootB, threadId: null, turnId: null, model: null, status: 'idle', createdAt: 1, updatedAt: 1, feedbackCursor: 0, error: null, review: null });

  const headers = { host: '127.0.0.1:7274', origin: 'http://127.0.0.1:7274', 'x-papilot-token': 'test-token' };
  const server = await buildApp({
    store,
    workspace,
    manuscripts,
    listener: { kind: 'local', port: 7274, publicOrigin: '', owner: '' },
    csrf: 'test-token',
    serialGit: gitQueue(),
    dist: null,
    version: '0.17.2',
    connectReview: noReview,
  });
  try {
    const projectRes = await server.inject({ method: 'GET', url: '/api/projects/proj-a/manuscript/completions?document=paper/main.tex', headers });
    assert.equal(projectRes.statusCode, 200);
    const projectJson = projectRes.json();
    assert.equal(projectJson.baseDir, 'paper');
    assert.deepEqual(projectJson.figures, ['figures/chart.png']);
    assert.deepEqual(projectJson.texFiles, ['main.tex', 'sections/intro.tex', '../main.tex']);

    const taskRes = await server.inject({ method: 'GET', url: '/api/projects/proj-a/manuscript/completions?taskId=task-a', headers });
    assert.equal(taskRes.statusCode, 200);
    assert.deepEqual(taskRes.json().labels, [{ label: 'sec:task-branch', file: 'main.tex', line: 1 }]);

    // Missing or null task worktree must NOT fall back to the main project's metadata.
    const missingRes = await server.inject({ method: 'GET', url: '/api/projects/proj-a/manuscript/completions?taskId=task-missing', headers });
    assert.equal(missingRes.statusCode, 200);
    assert.deepEqual(missingRes.json(), { bibliography: [], labels: [], macros: [], figures: [], texFiles: [] });

    const emptyRes = await server.inject({ method: 'GET', url: '/api/projects/proj-a/manuscript/completions?taskId=task-empty', headers });
    assert.equal(emptyRes.statusCode, 200);
    assert.deepEqual(emptyRes.json(), { bibliography: [], labels: [], macros: [], figures: [], texFiles: [] });

    const crossProjectRes = await server.inject({ method: 'GET', url: '/api/projects/proj-a/manuscript/completions?taskId=task-b', headers });
    assert.equal(crossProjectRes.statusCode, 403);
  } finally {
    await server.close();
    workspace.close();
    store.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
