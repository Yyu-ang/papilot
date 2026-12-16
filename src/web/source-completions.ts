import {
  insertCompletionText,
  pickedCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
  type CompletionSource,
} from '@codemirror/autocomplete';
import { ChangeSet, MapMode, StateEffect, StateField, Transaction, type ChangeDesc, type Text } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import {
  completionModeFor,
  extractTexLabels,
  extractTexMacros,
  isUnescapedBackslash,
  stripTexComments,
  type CompletionMode,
} from '../latex-completions.ts';
import type {
  SourceCompletionBibEntry,
  SourceCompletionContext,
  SourceCompletionLabel,
  SourceCompletionMacro,
} from '../shared.ts';

export { completionModeFor, isUnescapedBackslash, type CompletionMode };

// Context-aware LaTeX and Typst completions for the CodeMirror source editor.
// Activates only inside explicit markup contexts (\cite{, \ref{, \begin{,
// \end{, \includegraphics{, \input{, \include{, \command, and Typst @key /
// #func) so ordinary prose never triggers popups.

const MAX_LIVE_SCAN_BYTES = 512 * 1024;
const LIVE_WINDOW_RADIUS = 64 * 1024;
const LIVE_LINE_NUDGE = 256;
const MAX_LINE_SCAN = 8192;
const MAX_TOKEN_SUFFIX = 1024;

const COMMON_ENVIRONMENTS: readonly string[] = [
  'figure', 'figure*', 'table', 'table*', 'tabular', 'equation', 'equation*',
  'align', 'align*', 'gather', 'gather*', 'multline', 'split', 'cases',
  'matrix', 'pmatrix', 'bmatrix', 'vmatrix', 'itemize', 'enumerate',
  'description', 'abstract', 'theorem', 'proof', 'lemma', 'proposition',
  'corollary', 'definition', 'remark', 'example', 'algorithm', 'algorithmic',
  'minipage', 'tikzpicture', 'verbatim', 'lstlisting', 'minted', 'quote',
  'quotation', 'center', 'flushleft', 'flushright', 'frame', 'columns',
  'column', 'block', 'subfigure', 'wrapfigure', 'appendix', 'document',
  'thebibliography',
];

interface BuiltinCommand {
  label: string;
  args?: number;
  detail?: string;
  retrigger?: boolean;
}

const COMMON_LATEX_COMMANDS: readonly BuiltinCommand[] = [
  // Structure & sections
  { label: '\\section', args: 1, detail: 'section' },
  { label: '\\subsection', args: 1, detail: 'section' },
  { label: '\\subsubsection', args: 1, detail: 'section' },
  { label: '\\paragraph', args: 1, detail: 'section' },
  { label: '\\subparagraph', args: 1, detail: 'section' },
  { label: '\\chapter', args: 1, detail: 'section' },
  { label: '\\part', args: 1, detail: 'section' },
  { label: '\\title', args: 1 },
  { label: '\\author', args: 1 },
  { label: '\\date', args: 1 },
  { label: '\\maketitle' },
  { label: '\\tableofcontents' },
  { label: '\\appendix' },
  { label: '\\documentclass', args: 1 },
  { label: '\\usepackage', args: 1 },
  { label: '\\bibliography', args: 1 },
  { label: '\\bibliographystyle', args: 1 },
  { label: '\\addbibresource', args: 1 },
  // Environments & includes
  { label: '\\begin', args: 1, detail: 'environment', retrigger: true },
  { label: '\\end', args: 1, detail: 'environment', retrigger: true },
  { label: '\\includegraphics', args: 1, detail: 'figure', retrigger: true },
  { label: '\\input', args: 1, detail: 'file', retrigger: true },
  { label: '\\include', args: 1, detail: 'file', retrigger: true },
  { label: '\\subfile', args: 1, detail: 'file', retrigger: true },
  // Citations & cross-references
  { label: '\\cite', args: 1, detail: 'citation', retrigger: true },
  { label: '\\citep', args: 1, detail: 'citation', retrigger: true },
  { label: '\\citet', args: 1, detail: 'citation', retrigger: true },
  { label: '\\autocite', args: 1, detail: 'citation', retrigger: true },
  { label: '\\textcite', args: 1, detail: 'citation', retrigger: true },
  { label: '\\parencite', args: 1, detail: 'citation', retrigger: true },
  { label: '\\nocite', args: 1, detail: 'citation', retrigger: true },
  { label: '\\ref', args: 1, detail: 'reference', retrigger: true },
  { label: '\\eqref', args: 1, detail: 'reference', retrigger: true },
  { label: '\\cref', args: 1, detail: 'reference', retrigger: true },
  { label: '\\Cref', args: 1, detail: 'reference', retrigger: true },
  { label: '\\autoref', args: 1, detail: 'reference', retrigger: true },
  { label: '\\pageref', args: 1, detail: 'reference', retrigger: true },
  { label: '\\nameref', args: 1, detail: 'reference', retrigger: true },
  { label: '\\label', args: 1, detail: 'label' },
  // Formatting & layout
  { label: '\\textbf', args: 1, detail: 'bold' },
  { label: '\\textit', args: 1, detail: 'italic' },
  { label: '\\texttt', args: 1, detail: 'monospace' },
  { label: '\\emph', args: 1, detail: 'emphasis' },
  { label: '\\underline', args: 1 },
  { label: '\\textsc', args: 1, detail: 'small caps' },
  { label: '\\textrm', args: 1 },
  { label: '\\textsf', args: 1 },
  { label: '\\text', args: 1 },
  { label: '\\footnote', args: 1 },
  { label: '\\caption', args: 1 },
  { label: '\\centering' },
  { label: '\\item' },
  { label: '\\hline' },
  { label: '\\toprule' },
  { label: '\\midrule' },
  { label: '\\bottomrule' },
  { label: '\\multicolumn', args: 3 },
  { label: '\\multirow', args: 3 },
  { label: '\\noindent' },
  { label: '\\newpage' },
  { label: '\\clearpage' },
  { label: '\\vspace', args: 1 },
  { label: '\\hspace', args: 1 },
  { label: '\\url', args: 1 },
  { label: '\\href', args: 2 },
  { label: '\\newcommand', args: 2 },
  { label: '\\renewcommand', args: 2 },
  { label: '\\providecommand', args: 2 },
  { label: '\\DeclareMathOperator', args: 2 },
  // Math operators & constructs
  { label: '\\frac', args: 2, detail: 'math' },
  { label: '\\sqrt', args: 1, detail: 'math' },
  { label: '\\sum', detail: 'math' },
  { label: '\\prod', detail: 'math' },
  { label: '\\int', detail: 'math' },
  { label: '\\lim', detail: 'math' },
  { label: '\\inf', detail: 'math' },
  { label: '\\sup', detail: 'math' },
  { label: '\\min', detail: 'math' },
  { label: '\\max', detail: 'math' },
  { label: '\\arg', detail: 'math' },
  { label: '\\log', detail: 'math' },
  { label: '\\exp', detail: 'math' },
  { label: '\\sin', detail: 'math' },
  { label: '\\cos', detail: 'math' },
  { label: '\\tan', detail: 'math' },
  { label: '\\mathbb', args: 1, detail: 'math' },
  { label: '\\mathcal', args: 1, detail: 'math' },
  { label: '\\mathfrak', args: 1, detail: 'math' },
  { label: '\\mathrm', args: 1, detail: 'math' },
  { label: '\\mathbf', args: 1, detail: 'math' },
  { label: '\\boldsymbol', args: 1, detail: 'math' },
  { label: '\\hat', args: 1, detail: 'math' },
  { label: '\\bar', args: 1, detail: 'math' },
  { label: '\\tilde', args: 1, detail: 'math' },
  { label: '\\vec', args: 1, detail: 'math' },
  { label: '\\dot', args: 1, detail: 'math' },
  { label: '\\overline', args: 1, detail: 'math' },
  { label: '\\left', detail: 'math' },
  { label: '\\right', detail: 'math' },
  { label: '\\cdot', detail: 'math' },
  { label: '\\cdots', detail: 'math' },
  { label: '\\ldots', detail: 'math' },
  { label: '\\vdots', detail: 'math' },
  { label: '\\ddots', detail: 'math' },
  { label: '\\times', detail: 'math' },
  { label: '\\otimes', detail: 'math' },
  { label: '\\oplus', detail: 'math' },
  { label: '\\pm', detail: 'math' },
  { label: '\\mp', detail: 'math' },
  { label: '\\leq', detail: 'math' },
  { label: '\\geq', detail: 'math' },
  { label: '\\neq', detail: 'math' },
  { label: '\\approx', detail: 'math' },
  { label: '\\equiv', detail: 'math' },
  { label: '\\sim', detail: 'math' },
  { label: '\\simeq', detail: 'math' },
  { label: '\\propto', detail: 'math' },
  { label: '\\in', detail: 'math' },
  { label: '\\notin', detail: 'math' },
  { label: '\\subset', detail: 'math' },
  { label: '\\subseteq', detail: 'math' },
  { label: '\\cup', detail: 'math' },
  { label: '\\cap', detail: 'math' },
  { label: '\\emptyset', detail: 'math' },
  { label: '\\forall', detail: 'math' },
  { label: '\\exists', detail: 'math' },
  { label: '\\nabla', detail: 'math' },
  { label: '\\partial', detail: 'math' },
  { label: '\\infty', detail: 'math' },
  { label: '\\to', detail: 'math' },
  { label: '\\rightarrow', detail: 'math' },
  { label: '\\leftarrow', detail: 'math' },
  { label: '\\Rightarrow', detail: 'math' },
  { label: '\\Leftarrow', detail: 'math' },
  { label: '\\Leftrightarrow', detail: 'math' },
  { label: '\\mapsto', detail: 'math' },
  // Greek letters
  { label: '\\alpha', detail: 'Greek' },
  { label: '\\beta', detail: 'Greek' },
  { label: '\\gamma', detail: 'Greek' },
  { label: '\\delta', detail: 'Greek' },
  { label: '\\epsilon', detail: 'Greek' },
  { label: '\\varepsilon', detail: 'Greek' },
  { label: '\\zeta', detail: 'Greek' },
  { label: '\\eta', detail: 'Greek' },
  { label: '\\theta', detail: 'Greek' },
  { label: '\\vartheta', detail: 'Greek' },
  { label: '\\iota', detail: 'Greek' },
  { label: '\\kappa', detail: 'Greek' },
  { label: '\\lambda', detail: 'Greek' },
  { label: '\\mu', detail: 'Greek' },
  { label: '\\nu', detail: 'Greek' },
  { label: '\\xi', detail: 'Greek' },
  { label: '\\pi', detail: 'Greek' },
  { label: '\\rho', detail: 'Greek' },
  { label: '\\sigma', detail: 'Greek' },
  { label: '\\tau', detail: 'Greek' },
  { label: '\\upsilon', detail: 'Greek' },
  { label: '\\phi', detail: 'Greek' },
  { label: '\\varphi', detail: 'Greek' },
  { label: '\\chi', detail: 'Greek' },
  { label: '\\psi', detail: 'Greek' },
  { label: '\\omega', detail: 'Greek' },
  { label: '\\Gamma', detail: 'Greek' },
  { label: '\\Delta', detail: 'Greek' },
  { label: '\\Theta', detail: 'Greek' },
  { label: '\\Lambda', detail: 'Greek' },
  { label: '\\Xi', detail: 'Greek' },
  { label: '\\Pi', detail: 'Greek' },
  { label: '\\Sigma', detail: 'Greek' },
  { label: '\\Phi', detail: 'Greek' },
  { label: '\\Psi', detail: 'Greek' },
  { label: '\\Omega', detail: 'Greek' },
];

const RETRIGGER_COMMANDS = new Set(COMMON_LATEX_COMMANDS.filter(cmd => cmd.retrigger).map(cmd => cmd.label));

const COMMON_TYPST_FUNCTIONS: readonly { label: string; detail?: string }[] = [
  { label: '#cite', detail: 'citation' },
  { label: '#ref', detail: 'reference' },
  { label: '#figure', detail: 'layout' },
  { label: '#image', detail: 'media' },
  { label: '#table', detail: 'layout' },
  { label: '#grid', detail: 'layout' },
  { label: '#align', detail: 'layout' },
  { label: '#text', detail: 'style' },
  { label: '#emph', detail: 'style' },
  { label: '#strong', detail: 'style' },
  { label: '#heading', detail: 'section' },
  { label: '#outline', detail: 'section' },
  { label: '#bibliography', detail: 'citation' },
  { label: '#include', detail: 'file' },
  { label: '#import', detail: 'file' },
  { label: '#set', detail: 'rule' },
  { label: '#show', detail: 'rule' },
  { label: '#let', detail: 'binding' },
  { label: '#footnote', detail: 'note' },
  { label: '#link', detail: 'link' },
  { label: '#raw', detail: 'code' },
  { label: '#list', detail: 'list' },
  { label: '#enum', detail: 'list' },
  { label: '#quote', detail: 'block' },
  { label: '#block', detail: 'layout' },
  { label: '#box', detail: 'layout' },
  { label: '#rect', detail: 'shape' },
  { label: '#stack', detail: 'layout' },
  { label: '#columns', detail: 'layout' },
  { label: '#page', detail: 'page' },
  { label: '#pagebreak', detail: 'page' },
  { label: '#v', detail: 'spacing' },
  { label: '#h', detail: 'spacing' },
  { label: '#math', detail: 'math' },
  { label: '#numbering', detail: 'meta' },
  { label: '#counter', detail: 'meta' },
  { label: '#state', detail: 'meta' },
  { label: '#context', detail: 'meta' },
];

/** Returns true when accepting `completion` places the cursor inside `{}` of a
 *  command whose argument itself has completions (\cite, \ref, \begin, etc.). */
export function shouldActivateAfterCompletion(completion: Completion): boolean {
  return RETRIGGER_COMMANDS.has(completion.label);
}

function insideTexComment(linePrefix: string): boolean {
  for (let i = 0; i < linePrefix.length; i++) {
    if (linePrefix[i] !== '%') continue;
    let slashes = 0;
    for (let j = i - 1; j >= 0 && linePrefix[j] === '\\'; j--) slashes++;
    if (slashes % 2 === 0) return true;
  }
  return false;
}

function insideTypstLineComment(linePrefix: string): boolean {
  let inString = false;
  for (let i = 0; i < linePrefix.length; i++) {
    const ch = linePrefix[i];
    if (ch === '\\' && inString) { i++; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (!inString && ch === '/' && linePrefix[i + 1] === '/') return true;
  }
  return false;
}

export function scanBufferLabels(text: string, file = ''): SourceCompletionLabel[] {
  return extractTexLabels(text, file);
}

export function scanBufferMacros(text: string, file?: string): SourceCompletionMacro[] {
  return extractTexMacros(text, file);
}

export function scanBufferEnvironments(text: string): string[] {
  return [...countBufferEnvironments(text).keys()];
}

function countBufferEnvironments(text: string, clean = stripTexComments(text)): Map<string, number> {
  const counts = new Map<string, number>();
  const pattern = /\\(?:begin|end)\s*\{([A-Za-z0-9*_-]+)\}/g;
  for (let match; (match = pattern.exec(clean)); ) {
    if (!isUnescapedBackslash(clean, match.index)) continue;
    const name = match[1].trim();
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return counts;
}

/** Finds the innermost unclosed `\begin{env}` before the cursor for `\end{...}`. */
export function findOpenEnvironment(textBefore: string): string | null {
  const clean = stripTexComments(textBefore);
  const stack: string[] = [];
  const pattern = /\\(begin|end)\s*\{([A-Za-z0-9*_-]+)\}/g;
  for (let match; (match = pattern.exec(clean)); ) {
    if (!isUnescapedBackslash(clean, match.index)) continue;
    const kind = match[1], env = match[2];
    if (kind === 'begin') {
      stack.push(env);
    } else {
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i] === env) { stack.splice(i, 1); break; }
      }
    }
  }
  return stack.length ? stack[stack.length - 1] : null;
}

/** Whether `textAfter` already contains an unmatched `\end{env}` for the
 *  `\begin{env}` currently being completed, accounting for all open ancestor
 *  `\begin{env}` environments in `textBefore`. */
export function isEnvironmentClosed(textAfter: string, env: string, textBefore = ''): boolean {
  const escaped = env.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`\\\\(begin|end)\\s*\\{${escaped}\\}`, 'g');

  let openBefore = 0;
  if (textBefore) {
    const cleanBefore = stripTexComments(textBefore);
    for (let match; (match = pattern.exec(cleanBefore)); ) {
      if (!isUnescapedBackslash(cleanBefore, match.index)) continue;
      if (match[1] === 'begin') openBefore++;
      else if (openBefore > 0) openBefore--;
    }
  }

  pattern.lastIndex = 0;
  const cleanAfter = stripTexComments(textAfter);
  let depth = 0;
  let unmatchedEnds = 0;
  for (let match; (match = pattern.exec(cleanAfter)); ) {
    if (!isUnescapedBackslash(cleanAfter, match.index)) continue;
    if (match[1] === 'begin') depth++;
    else if (depth > 0) depth--;
    else unmatchedEnds++;
  }
  return unmatchedEnds > openBefore;
}

export interface CompletionOriginBucket {
  baseDoc: Text;
  changes: ChangeDesc;
}

export interface CompletionOriginState {
  current: CompletionOriginBucket | null;
  pending: CompletionOriginBucket | null;
}

export const beginCompletionOriginRefresh = StateEffect.define<void>();
export const commitCompletionOriginRefresh = StateEffect.define<void>();
export const discardCompletionOriginRefresh = StateEffect.define<void>();
export const clearCompletionOrigin = StateEffect.define<void>();

/** Tracks edits made since the last saved document whose line numbers appear in
 *  server `SourceCompletionContext` so windowed large-buffer scans accurately
 *  map surviving lines and detect deleted definitions without shifting errors. */
export const completionOriginField = StateField.define<CompletionOriginState>({
  create: state => ({
    current: { baseDoc: state.doc, changes: ChangeSet.empty(state.doc.length).desc },
    pending: null,
  }),
  update(value, tr) {
    let { current, pending } = value;
    if (tr.docChanged) {
      if (current) current = { baseDoc: current.baseDoc, changes: current.changes.composeDesc(tr.changes) };
      if (pending) pending = { baseDoc: pending.baseDoc, changes: pending.changes.composeDesc(tr.changes) };
    }
    for (const effect of tr.effects) {
      if (effect.is(clearCompletionOrigin)) {
        current = null;
        pending = null;
      } else if (effect.is(beginCompletionOriginRefresh)) {
        pending = { baseDoc: tr.state.doc, changes: ChangeSet.empty(tr.state.doc.length).desc };
      } else if (effect.is(commitCompletionOriginRefresh)) {
        if (pending) {
          current = pending;
          pending = null;
        }
      } else if (effect.is(discardCompletionOriginRefresh)) {
        pending = null;
      }
    }
    return current === value.current && pending === value.pending ? value : { current, pending };
  },
});

export interface LiveScanWindow {
  from: number;
  to: number;
  startLine: number;
  /** Inclusive 1-based line range completely covered by `[from, to]`, or null if no whole line was covered. */
  coveredLines: readonly [number, number] | null;
}

/** Computes a strictly bounded character window around `pos` on large documents,
 *  nudging up to `LIVE_LINE_NUDGE` chars to avoid splitting short boundary lines
 *  while never expanding across huge single lines. */
export function liveScanWindow(doc: Text, pos: number): LiveScanWindow {
  const rawFrom = Math.max(0, pos - LIVE_WINDOW_RADIUS);
  const rawTo = Math.min(doc.length, pos + LIVE_WINDOW_RADIUS);
  const startLine = doc.lineAt(rawFrom);
  const endLine = doc.lineAt(rawTo);
  const from = rawFrom - startLine.from <= LIVE_LINE_NUDGE ? startLine.from : rawFrom;
  const to = endLine.to - rawTo <= LIVE_LINE_NUDGE ? endLine.to : rawTo;
  const coveredStart = from === startLine.from ? startLine.number : startLine.number + 1;
  const coveredEnd = to === endLine.to ? endLine.number : endLine.number - 1;
  return {
    from,
    to,
    startLine: startLine.number,
    coveredLines: coveredStart <= coveredEnd ? [coveredStart, coveredEnd] : null,
  };
}

interface BufferScan {
  labels: SourceCompletionLabel[];
  macros: SourceCompletionMacro[];
  environments: Map<string, number>;
  truncated: boolean;
  windowFrom: number;
  windowTo: number;
  coveredLines: readonly [number, number] | null;
}
const bufferCache = new WeakMap<Text, { file: string; scan: BufferScan }>();

function scanBuffer(doc: Text, file: string, pos: number): BufferScan {
  if (doc.length <= MAX_LIVE_SCAN_BYTES) {
    const cached = bufferCache.get(doc);
    if (cached && cached.file === file) return cached.scan;
    const text = doc.toString();
    const clean = stripTexComments(text);
    const scan: BufferScan = {
      labels: extractTexLabels(text, file, 1, clean),
      macros: extractTexMacros(text, file || undefined, 1, clean),
      environments: countBufferEnvironments(text, clean),
      truncated: false,
      windowFrom: 0,
      windowTo: doc.length,
      coveredLines: [1, doc.lines],
    };
    bufferCache.set(doc, { file, scan });
    return scan;
  }

  // On very large documents (>512 KiB), scan only a bounded window around the
  // cursor so keystrokes stay fast while server metadata fills in the rest.
  const win = liveScanWindow(doc, pos);
  const text = doc.sliceString(win.from, win.to);
  const clean = stripTexComments(text);
  return {
    labels: extractTexLabels(text, file, win.startLine, clean),
    macros: extractTexMacros(text, file || undefined, win.startLine, clean),
    environments: countBufferEnvironments(text, clean),
    truncated: true,
    windowFrom: win.from,
    windowTo: win.to,
    coveredLines: win.coveredLines,
  };
}

function isCoveredByScan(
  origin: CompletionOriginBucket | null,
  buffer: BufferScan,
  currentFile: string,
  file: string | undefined,
  line: number | undefined,
): boolean {
  if (!currentFile || file !== currentFile) return false;
  if (!buffer.truncated) return true;
  if (line === undefined) return false;
  if (origin && line >= 1 && line <= origin.baseDoc.lines) {
    const savedLine = origin.baseDoc.line(line);
    if (savedLine.from < savedLine.to) {
      const delFrom = origin.changes.mapPos(savedLine.from, 1, MapMode.TrackDel);
      const delTo = origin.changes.mapPos(savedLine.to, -1, MapMode.TrackDel);
      if (delFrom === null && delTo === null) return true;
      const liveFrom = origin.changes.mapPos(savedLine.from, 1);
      const liveTo = origin.changes.mapPos(savedLine.to, -1);
      if (liveTo < liveFrom) return true;
      return liveFrom >= buffer.windowFrom && liveTo <= buffer.windowTo;
    }
    const livePos = origin.changes.mapPos(savedLine.from, 1);
    return livePos >= buffer.windowFrom && livePos <= buffer.windowTo;
  }
  if (!buffer.coveredLines) return false;
  return line >= buffer.coveredLines[0] && line <= buffer.coveredLines[1];
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function bibDetail(entry: SourceCompletionBibEntry): string | undefined {
  const parts: string[] = [];
  if (entry.year) parts.push(entry.year);
  if (entry.title) parts.push(truncate(entry.title, 44));
  else if (entry.author) parts.push(truncate(entry.author, 44));
  return parts.length ? parts.join(' · ') : undefined;
}

function tokenEnd(lineSuffix: string, pos: number, pattern: RegExp, trim?: (raw: string) => string): number {
  const raw = pattern.exec(lineSuffix)?.[0] ?? '';
  return pos + (trim ? trim(raw) : raw).length;
}

function suffixEnd(doc: Text, pos: number, pattern: RegExp, trim?: (raw: string) => string): number {
  const line = doc.lineAt(pos);
  const probeEnd = Math.min(line.to, pos + MAX_TOKEN_SUFFIX + 1);
  const lineSuffix = doc.sliceString(pos, probeEnd);
  const raw = pattern.exec(lineSuffix)?.[0] ?? '';
  if (raw.length > MAX_TOKEN_SUFFIX) return pos;
  return pos + (trim ? trim(raw) : raw).length;
}

function applyReplaceSuffix(pattern: RegExp, text?: string, trim?: (raw: string) => string) {
  return (view: EditorView, completion: Completion, from: number, to: number) => {
    const end = suffixEnd(view.state.doc, to, pattern, trim);
    view.dispatch({
      ...insertCompletionText(view.state, text ?? completion.label, from, end),
      annotations: pickedCompletion.of(completion),
    });
  };
}

function commaSlice(
  innerBefore: string,
  lineSuffix: string,
  pos: number,
  to: number,
): { from: number; used: Set<string> } {
  const lastComma = innerBefore.lastIndexOf(',');
  const before = lastComma >= 0 ? innerBefore.slice(0, lastComma) : '';
  const after = lastComma >= 0 ? innerBefore.slice(lastComma + 1) : innerBefore;
  const leading = after.length - after.trimStart().length;
  const used = new Set(before.split(',').map(part => part.trim()).filter(Boolean));
  const trailing = lineSuffix.slice(to - pos);
  const closeIdx = trailing.indexOf('}');
  const afterCurrent = closeIdx >= 0 ? trailing.slice(0, closeIdx) : trailing;
  const nextComma = afterCurrent.indexOf(',');
  if (nextComma >= 0) {
    for (const part of afterCurrent.slice(nextComma + 1).split(',')) {
      const trimmed = part.trim();
      if (trimmed) used.add(trimmed);
    }
  }
  return { from: pos - (after.length - leading), used };
}

function pathRelativeToBase(file: string, baseDir: string | undefined): string {
  if (!file || !baseDir) return file;
  const normalizedBase = baseDir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!normalizedBase) return file;
  if (file.startsWith(`${normalizedBase}/`)) return file.slice(normalizedBase.length + 1);
  const fromParts = normalizedBase.split('/');
  const toParts = file.split('/');
  let shared = 0;
  while (shared < fromParts.length && shared < toParts.length && fromParts[shared] === toParts[shared]) shared++;
  return [...Array<string>(fromParts.length - shared).fill('..'), ...toParts.slice(shared)].join('/');
}

function applyCommand(args: number) {
  return (view: EditorView, completion: Completion, from: number, to: number) => {
    const end = suffixEnd(view.state.doc, to, CMD_SUFFIX_RE);
    const nextChar = view.state.doc.sliceString(end, end + 1);
    if (args > 0 && nextChar !== '{' && nextChar !== '[') {
      const braces = '{}'.repeat(Math.min(args, 3));
      const insert = completion.label + braces;
      view.dispatch({
        changes: { from, to: end, insert },
        selection: { anchor: from + completion.label.length + 1 },
        annotations: [pickedCompletion.of(completion), Transaction.userEvent.of('input.complete')],
      });
      return;
    }
    view.dispatch({
      changes: { from, to: end, insert: completion.label },
      selection: { anchor: from + completion.label.length },
      // Avoid spuriously re-opening command completions when completing a
      // retrigger command right before an existing `{` or `[`.
      annotations: args > 0
        ? pickedCompletion.of(completion)
        : [pickedCompletion.of(completion), Transaction.userEvent.of('input.complete')],
    });
  };
}

function applyBeginEnvironment(view: EditorView, completion: Completion, from: number, to: number) {
  const env = completion.label;
  const doc = view.state.doc;
  const tokenTo = suffixEnd(doc, to, ENV_SUFFIX_RE);
  const hasCloseBrace = doc.sliceString(tokenTo, tokenTo + 1) === '}';
  const end = hasCloseBrace ? tokenTo + 1 : tokenTo;
  const line = doc.lineAt(from);
  const prefixStart = Math.max(line.from, from - 256);
  const lineBeforeFrom = doc.sliceString(prefixStart, from);
  const beginMatch = /\\begin\s*\{$/.exec(lineBeforeFrom);
  const beginStart = beginMatch && isUnescapedBackslash(line.text, prefixStart - line.from + beginMatch.index)
    ? from - beginMatch[0].length
    : from;
  const textBefore = doc.sliceString(Math.max(0, beginStart - MAX_LIVE_SCAN_BYTES), beginStart);
  const textAfter = doc.sliceString(end, Math.min(doc.length, end + MAX_LIVE_SCAN_BYTES));
  if (isEnvironmentClosed(textAfter, env, textBefore)) {
    const insert = `${env}}`;
    view.dispatch({
      changes: { from, to: end, insert },
      selection: { anchor: from + insert.length },
      annotations: [pickedCompletion.of(completion), Transaction.userEvent.of('input.complete')],
    });
    return;
  }
  const indent = /^\s*/.exec(line.text)?.[0] ?? '';
  const innerIndent = `${indent}  `;
  const insert = `${env}}\n${innerIndent}\n${indent}\\end{${env}}`;
  const cursor = from + env.length + 2 + innerIndent.length;
  view.dispatch({
    changes: { from, to: end, insert },
    selection: { anchor: cursor },
    annotations: [pickedCompletion.of(completion), Transaction.userEvent.of('input.complete')],
  });
}

function applyEndEnvironment(view: EditorView, completion: Completion, from: number, to: number) {
  const env = completion.label;
  const doc = view.state.doc;
  const tokenTo = suffixEnd(doc, to, ENV_SUFFIX_RE);
  const hasCloseBrace = doc.sliceString(tokenTo, tokenTo + 1) === '}';
  const end = hasCloseBrace ? tokenTo + 1 : tokenTo;
  const insert = `${env}}`;
  view.dispatch({
    changes: { from, to: end, insert },
    selection: { anchor: from + insert.length },
    annotations: [pickedCompletion.of(completion), Transaction.userEvent.of('input.complete')],
  });
}

function fileExtensionTag(file: string): string | undefined {
  const dot = file.lastIndexOf('.');
  if (dot < 0 || dot === file.length - 1) return undefined;
  return file.slice(dot + 1).toUpperCase();
}

const CITE_RE = /\\(?:(?:auto|text|paren|foot|full|no|super|smart)?cite(?:p|t|alp|alt|author|year|yearpar|num|title|url)?s?)\*?(?:\s*\[[^\]]*\]){0,2}\s*\{([^{}]*)$/;
const REF_RE = /\\(?:eq|c|C|auto|page|name|v|f|cpage|Cpage|sub)?ref\*?\s*\{([^{}]*)$/;
const GRAPHICS_RE = /\\includegraphics\*?(?:\s*\[[^\]]*\])?\s*\{([^{}]*)$/;
const INPUT_RE = /\\(input|include|subfile)\s*\{([^{}]*)$/;
const ENV_RE = /\\(begin|end)\s*\{([A-Za-z0-9*_-]*)$/;
const COMMAND_RE = /(\\[A-Za-z]*)$/;
const TYPST_CITE_RE = /(?:^|[\s(\[{,;—–-])(@[A-Za-z0-9_.:-]*)$/;
const TYPST_FUNC_RE = /(?:^|[\s(\[{,;])(#[A-Za-z0-9_-]*)$/;

const KEY_SUFFIX_RE = /^[^\s,{}\]]*/;
const PATH_UNCLOSED_SUFFIX_RE = /^[^\s%{}\]\r\n]*/;
const PATH_CLOSED_SUFFIX_RE = /^[^\\%{}\]\r\n]*(?=\})/;
const ENV_SUFFIX_RE = /^[A-Za-z0-9*_-]*/;
const CMD_SUFFIX_RE = /^[A-Za-z]*/;
const TYPST_CITE_SUFFIX_RE = /^[A-Za-z0-9_.:-]*/;
const TYPST_FUNC_SUFFIX_RE = /^[A-Za-z0-9_-]*/;
const BRACE_BALANCE_WINDOW = 4096;

/** Computes the replacement end offset for a brace-delimited path argument.
 *  Consumes whitespace-separated path segments (e.g. `figures/old plot.png`)
 *  only when the argument itself has a matching closing `}` (accounting for
 *  multiline enclosing groups and `%` comments); otherwise stops at whitespace
 *  so unfinished arguments never delete prose. */
function pathSuffixEnd(doc: Text, pos: number, from: number): number {
  const line = doc.lineAt(pos);
  const probeEnd = Math.min(line.to, pos + MAX_TOKEN_SUFFIX + 2);
  const lineSuffix = doc.sliceString(pos, probeEnd);
  const closed = PATH_CLOSED_SUFFIX_RE.exec(lineSuffix);
  if (closed) {
    if (closed[0].length > MAX_TOKEN_SUFFIX) return pos;
    // Confirm the closing `}` closes this argument rather than an enclosing
    // single-line or multiline group (ignoring `%` comments and escaped braces).
    const beforeEnd = Math.max(0, from - 1);
    const beforeStart = Math.max(0, beforeEnd - BRACE_BALANCE_WINDOW);
    const startLine = doc.lineAt(beforeStart);
    let beforeSliceStart: number;
    if (beforeStart - startLine.from <= LIVE_LINE_NUDGE) {
      beforeSliceStart = startLine.from;
    } else if (
      startLine.number < line.number
      && /^\s*%/.test(doc.sliceString(startLine.from, Math.min(startLine.to, startLine.from + LIVE_LINE_NUDGE)))
    ) {
      beforeSliceStart = Math.min(beforeEnd, startLine.to + 1);
    } else {
      beforeSliceStart = beforeStart;
    }
    const beforeArg = stripTexComments(doc.sliceString(beforeSliceStart, beforeEnd));
    let openOuter = 0;
    for (let i = 0; i < beforeArg.length; i++) {
      const ch = beforeArg[i];
      if (ch === '\\') { i++; continue; }
      if (ch === '{') openOuter++;
      else if (ch === '}' && openOuter > 0) openOuter--;
    }
    const afterEnd = Math.min(doc.length, pos + BRACE_BALANCE_WINDOW);
    const afterText = stripTexComments(doc.sliceString(pos, afterEnd));
    let closeAfter = 0;
    let depthAfter = 0;
    for (let i = 0; i < afterText.length; i++) {
      const ch = afterText[i];
      if (ch === '\\') { i++; continue; }
      if (ch === '{') depthAfter++;
      else if (ch === '}') {
        if (depthAfter > 0) depthAfter--;
        else closeAfter++;
      }
    }
    if (closeAfter > openOuter) return pos + closed[0].length;
  }
  const open = PATH_UNCLOSED_SUFFIX_RE.exec(lineSuffix)?.[0] ?? '';
  if (open.length > MAX_TOKEN_SUFFIX) return pos;
  return pos + open.length;
}

function applyReplacePathSuffix(text?: string) {
  return (view: EditorView, completion: Completion, from: number, to: number) => {
    const end = pathSuffixEnd(view.state.doc, to, from);
    view.dispatch({
      ...insertCompletionText(view.state, text ?? completion.label, from, end),
      annotations: pickedCompletion.of(completion),
    });
  };
}

const trimTypstCiteSuffix = (raw: string) => raw.replace(/[.:]+$/, '');

function matchLatexPrefix(
  lineText: string,
  prefixOffset: number,
  linePrefix: string,
  pattern: RegExp,
): RegExpExecArray | null {
  const match = pattern.exec(linePrefix);
  if (!match) return null;
  return isUnescapedBackslash(lineText, prefixOffset + match.index) ? match : null;
}

function latexComplete(
  context: CompletionContext,
  project: SourceCompletionContext | null,
  currentFile: string,
): CompletionResult | null {
  const line = context.state.doc.lineAt(context.pos);
  const prefixStart = Math.max(line.from, context.pos - MAX_LINE_SCAN);
  const prefixOffset = prefixStart - line.from;
  const linePrefix = context.state.doc.sliceString(prefixStart, context.pos);
  const lineSuffix = context.state.doc.sliceString(context.pos, Math.min(line.to, context.pos + MAX_LINE_SCAN));
  if (!context.explicit && insideTexComment(linePrefix)) return null;

  // 1. \cite{...} / \citep{...} / \citet{...} / \autocite{...} / \textcite{...} / \parencite{...}
  const citeMatch = matchLatexPrefix(line.text, prefixOffset, linePrefix, CITE_RE);
  if (citeMatch) {
    const entries = project?.bibliography ?? [];
    if (!entries.length) return null;
    const fullTo = tokenEnd(lineSuffix, context.pos, KEY_SUFFIX_RE);
    const { from, used } = commaSlice(citeMatch[1], lineSuffix, context.pos, fullTo);
    const apply = fullTo > context.pos ? applyReplaceSuffix(KEY_SUFFIX_RE) : undefined;
    const options: Completion[] = entries
      .filter(entry => !used.has(entry.key))
      .map(entry => ({
        label: entry.key,
        type: 'constant',
        detail: bibDetail(entry),
        ...(apply ? { apply } : {}),
      }));
    return options.length ? { from, to: context.pos, options, validFor: /^[^\s,{}\]]*$/ } : null;
  }

  // 2. \ref{...} / \eqref{...} / \cref{...} / \Cref{...} / \autoref{...} / \pageref{...} / \nameref{...}
  const refMatch = matchLatexPrefix(line.text, prefixOffset, linePrefix, REF_RE);
  if (refMatch) {
    const fullTo = tokenEnd(lineSuffix, context.pos, KEY_SUFFIX_RE);
    const { from, used } = commaSlice(refMatch[1], lineSuffix, context.pos, fullTo);
    const buffer = scanBuffer(context.state.doc, currentFile, context.pos);
    const origin = context.state.field(completionOriginField, false)?.current ?? null;
    const merged: SourceCompletionLabel[] = [];
    const seen = new Set<string>();
    for (const item of buffer.labels) {
      if (used.has(item.label) || seen.has(item.label)) continue;
      seen.add(item.label);
      merged.push(item);
    }
    for (const item of project?.labels ?? []) {
      if (isCoveredByScan(origin, buffer, currentFile, item.file, item.line)) continue;
      if (used.has(item.label) || seen.has(item.label)) continue;
      seen.add(item.label);
      merged.push(item);
    }
    const apply = fullTo > context.pos ? applyReplaceSuffix(KEY_SUFFIX_RE) : undefined;
    const options: Completion[] = merged.map(item => ({
      label: item.label,
      type: 'variable',
      detail: item.file || undefined,
      ...(apply ? { apply } : {}),
    }));
    return options.length ? { from, to: context.pos, options, validFor: /^[^\s,{}\]]*$/ } : null;
  }

  // 3a. \includegraphics[...]{...}
  const graphicsMatch = matchLatexPrefix(line.text, prefixOffset, linePrefix, GRAPHICS_RE);
  if (graphicsMatch) {
    const figures = project?.figures ?? [];
    if (!figures.length) return null;
    const from = context.pos - graphicsMatch[1].length;
    const hasSuffix = pathSuffixEnd(context.state.doc, context.pos, from) > context.pos;
    const apply = hasSuffix ? applyReplacePathSuffix() : undefined;
    const options: Completion[] = figures.map(file => ({
      label: file,
      type: 'text',
      detail: fileExtensionTag(file),
      ...(apply ? { apply } : {}),
    }));
    return { from, to: context.pos, options, validFor: /^[^{}\]\r\n]*$/ };
  }

  // 3b. \input{...} / \include{...} / \subfile{...}
  const inputMatch = matchLatexPrefix(line.text, prefixOffset, linePrefix, INPUT_RE);
  if (inputMatch) {
    const cmd = inputMatch[1];
    const currentRel = pathRelativeToBase(currentFile, project?.baseDir);
    const texFiles = (project?.texFiles ?? []).filter(file => !currentRel || file !== currentRel);
    if (!texFiles.length) return null;
    const from = context.pos - inputMatch[2].length;
    const hasSuffix = pathSuffixEnd(context.state.doc, context.pos, from) > context.pos;
    const options: Completion[] = texFiles.map(file => {
      const insert = cmd === 'include' ? file.replace(/\.tex$/i, '') : file;
      return {
        label: file,
        type: 'text',
        apply: hasSuffix ? applyReplacePathSuffix(insert) : insert,
        detail: 'TeX',
      };
    });
    return { from, to: context.pos, options, validFor: /^[^{}\]\r\n]*$/ };
  }

  // 4. \begin{...} / \end{...}
  const envMatch = matchLatexPrefix(line.text, prefixOffset, linePrefix, ENV_RE);
  if (envMatch) {
    const kind = envMatch[1];
    const typed = envMatch[2];
    const from = context.pos - typed.length;
    const fullTo = tokenEnd(lineSuffix, context.pos, ENV_SUFFIX_RE);
    const fullTyped = context.state.doc.sliceString(from, fullTo);
    const hasCloseBrace = context.state.doc.sliceString(fullTo, fullTo + 1) === '}';
    const buffer = scanBuffer(context.state.doc, currentFile, context.pos);
    const seen = new Set<string>();
    const names: string[] = [];
    for (const [name, count] of buffer.environments) {
      // Ignore the unfinished partial environment currently being typed inside \begin{...|}.
      if (hasCloseBrace && name === fullTyped && count <= 1) continue;
      if (seen.has(name)) continue;
      seen.add(name);
      names.push(name);
    }
    for (const name of COMMON_ENVIRONMENTS) {
      if (seen.has(name)) continue;
      seen.add(name);
      names.push(name);
    }
    const endCmdStart = context.pos - envMatch[0].length;
    const openEnv = kind === 'end'
      ? findOpenEnvironment(context.state.doc.sliceString(Math.max(0, endCmdStart - MAX_LIVE_SCAN_BYTES), endCmdStart))
      : null;
    if (openEnv && !seen.has(openEnv)) names.unshift(openEnv);
    const options: Completion[] = names.map(name => ({
      label: name,
      type: 'class',
      ...(openEnv === name ? { boost: 99, detail: 'open' } : {}),
      apply: kind === 'begin' ? applyBeginEnvironment : applyEndEnvironment,
    }));
    return { from, to: context.pos, options, validFor: /^[A-Za-z0-9*_-]*$/ };
  }

  // 5. \command (curated LaTeX commands + project & live-buffer custom macros)
  const cmdMatch = matchLatexPrefix(line.text, prefixOffset, linePrefix, COMMAND_RE);
  if (cmdMatch) {
    const token = cmdMatch[1];
    // Require at least one letter after `\` for automatic typing activation so
    // `\\`, `\%`, `\_`, `\{`, etc. never flash the popup; allow bare `\` on
    // explicit Ctrl+Space / Cmd+I.
    if (token.length < 2 && !context.explicit) return null;
    const from = context.pos - token.length;
    const buffer = scanBuffer(context.state.doc, currentFile, context.pos);
    const origin = context.state.field(completionOriginField, false)?.current ?? null;
    const options: Completion[] = [];
    const seen = new Set<string>();

    const addMacro = (macro: SourceCompletionMacro) => {
      if (seen.has(macro.name)) return;
      seen.add(macro.name);
      const args = macro.args ?? 0;
      options.push({
        label: macro.name,
        type: 'function',
        detail: args > 0 ? `macro (${args})` : 'macro',
        boost: 10,
        apply: applyCommand(args),
      });
    };

    for (const macro of buffer.macros) addMacro(macro);
    for (const macro of project?.macros ?? []) {
      if (isCoveredByScan(origin, buffer, currentFile, macro.file, macro.line)) continue;
      addMacro(macro);
    }

    for (const cmd of COMMON_LATEX_COMMANDS) {
      if (seen.has(cmd.label)) continue;
      seen.add(cmd.label);
      options.push({
        label: cmd.label,
        type: 'keyword',
        detail: cmd.detail,
        apply: applyCommand(cmd.args ?? 0),
      });
    }

    return { from, to: context.pos, options, validFor: /^\\[A-Za-z]*$/ };
  }

  return null;
}

function typstComplete(
  context: CompletionContext,
  project: SourceCompletionContext | null,
): CompletionResult | null {
  const line = context.state.doc.lineAt(context.pos);
  const prefixStart = Math.max(line.from, context.pos - MAX_LINE_SCAN);
  const linePrefix = context.state.doc.sliceString(prefixStart, context.pos);
  const lineSuffix = context.state.doc.sliceString(context.pos, Math.min(line.to, context.pos + MAX_LINE_SCAN));
  if (!context.explicit && insideTypstLineComment(linePrefix)) return null;

  const citeMatch = TYPST_CITE_RE.exec(linePrefix);
  if (citeMatch) {
    const entries = project?.bibliography ?? [];
    if (!entries.length) return null;
    const token = citeMatch[1];
    const from = context.pos - token.length;
    const fullTo = tokenEnd(lineSuffix, context.pos, TYPST_CITE_SUFFIX_RE, trimTypstCiteSuffix);
    const apply = fullTo > context.pos
      ? applyReplaceSuffix(TYPST_CITE_SUFFIX_RE, undefined, trimTypstCiteSuffix)
      : undefined;
    const options: Completion[] = entries.map(entry => ({
      label: `@${entry.key}`,
      type: 'constant',
      detail: bibDetail(entry),
      ...(apply ? { apply } : {}),
    }));
    return { from, to: context.pos, options, validFor: /^@[A-Za-z0-9_.:-]*$/ };
  }

  const funcMatch = TYPST_FUNC_RE.exec(linePrefix);
  if (funcMatch) {
    const token = funcMatch[1];
    if (token.length < 2 && !context.explicit) return null;
    const from = context.pos - token.length;
    const fullTo = tokenEnd(lineSuffix, context.pos, TYPST_FUNC_SUFFIX_RE);
    const apply = fullTo > context.pos ? applyReplaceSuffix(TYPST_FUNC_SUFFIX_RE) : undefined;
    const options: Completion[] = COMMON_TYPST_FUNCTIONS.map(fn => ({
      label: fn.label,
      type: 'function',
      detail: fn.detail,
      ...(apply ? { apply } : {}),
    }));
    return { from, to: context.pos, options, validFor: /^#[A-Za-z0-9_-]*$/ };
  }

  return null;
}

/** Creates a CodeMirror completion source backed by project metadata and live buffer scanning. */
export function latexCompletionSource(
  getContext: () => SourceCompletionContext | null,
  getFile: () => string | undefined,
): CompletionSource {
  return (context: CompletionContext): CompletionResult | null => {
    const file = getFile();
    const mode = completionModeFor(file);
    if (mode === 'none') return null;
    const project = getContext();
    if (mode === 'typst') return typstComplete(context, project);
    return latexComplete(context, project, file ?? '');
  };
}
