import fs from 'node:fs';
import path from 'node:path';
import type { DefaultTreeAdapterMap } from 'parse5';
import { sourceExcerpt } from './note-location.ts';
import { safeProjectPath } from './repository-files.ts';

// Paragraph anchors for HTML reading: each block element of the converted
// manuscript is matched back to the LaTeX source lines it came from, so a
// note made while reading HTML carries the same source location a PDF note
// gets from SyncTeX. Matching is normalized-text search: both sides are
// reduced to letters and digits (LaTeX commands, math, citations and
// references removed on the source side; math, citation and number labels
// removed on the HTML side) and elements are matched in document order
// against the flattened \input tree, the search cursor only moving forward
// so a repeated passage anchors to its next occurrence. An element that
// cannot be matched degrades to the enclosing section heading's lines, or
// stays unanchored before the first heading; reading never blocks on it.

export type HtmlAnchorKind = 'para' | 'heading' | 'figure' | 'math' | 'table';
export interface HtmlSourceAnchor { file: string; lines: [number, number] }

type Element = DefaultTreeAdapterMap['element'];
type Node = DefaultTreeAdapterMap['node'];

// One normalized character stream with the source line each character came
// from. Display math gets its own stream: inline math is removed from the
// text stream, and an equation must not match an identical inline formula.
interface Corpus { text: string; files: string[]; lines: number[] }
export interface HtmlSourceIndex {
  text: Corpus;
  math: Corpus;
  /** Source lines by relative path, for expanding float/equation ranges. */
  fileLines: Map<string, string[]>;
  /** Relative include candidates whose absence affected target resolution. */
  missedPaths?: string[];
}

const emptyCorpus = (): Corpus => ({ text: '', files: [], lines: [] });

// Letters and digits only, folded: punctuation, spacing, hyphenation and
// quote style differ between source and typeset text and must not matter.
const normalize = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

interface Segment { file: string; line: number; raw: string }

const INCLUDE = /\\(?:input|include|subfile)\s*\{([^{}]+)\}|\\import\s*\{([^{}]+)\}\s*\{([^{}]+)\}/g;
const stripComment = (line: string) => line.replace(/(^|[^\\])%.*$/, '$1');

/** Resolves an \input target inside the paper, or null. Targets are tried
 *  relative to the including file first, then the paper root, with the
 *  usual implicit .tex. */
function includeTarget(root: string, fromFile: string, target: string, missed?: Set<string>): string | null {
  const cleaned = target.trim().replace(/\\/g, '/');
  if (!cleaned || cleaned.startsWith('/') || /^[a-z]:/i.test(cleaned)) return null;
  const bases = [path.posix.dirname(fromFile), '.'];
  for (const base of bases) {
    for (const candidate of [cleaned, `${cleaned}.tex`]) {
      const rel = path.posix.normalize(path.posix.join(base, candidate));
      if (rel === '..' || rel.startsWith('../') || path.posix.isAbsolute(rel)) continue;
      try {
        if (fs.statSync(path.join(root, rel)).isFile()) return rel;
      } catch { /* try the next spelling */ }
      missed?.add(rel);
    }
  }
  return null;
}

// Part, chapter and section headings are the divisions a printed page
// carries; a subsection is content of its parent division. The title is the
// brace group that follows, which may nest markup and wrap across lines.
const HEADING_COMMAND = /(?<!\\)\\(part|chapter|section)\b\s*\*?\s*(?:\[[^\]]*\]\s*)?(?=\{)/g;

/** The plain text a LaTeX heading title sets, for comparing it with the
 *  converted heading: markup commands keep only their arguments, math is
 *  dropped (the same formula reads differently in source and HTML), and
 *  braces, ties and accents become spacing. */
export function headingTitleText(title: string): string {
  let out = '';
  let index = 0;
  while (index < title.length) {
    const char = title[index];
    if (char === '\\') {
      const named = /^\\([A-Za-z@]+)\*?/.exec(title.slice(index));
      if (named) {
        const fixed = FIXED_TEXT[named[1]];
        index += named[0].length;
        out += fixed !== undefined ? ` ${fixed} ` : ' ';
        continue;
      }
      const symbol = title[index + 1] ?? '';
      if (symbol === '(' || symbol === '[') {
        const close = title.indexOf(symbol === '(' ? '\\)' : '\\]', index + 2);
        if (close >= 0) { index = close + 2; out += ' '; continue; }
      }
      if (symbol && '&%$#_{}'.includes(symbol)) out += symbol;
      else out += ' ';
      index += 2;
      continue;
    }
    if (char === '$') {
      const display = title[index + 1] === '$';
      const close = title.indexOf(display ? '$$' : '$', index + (display ? 2 : 1));
      if (close >= 0) { index = close + (display ? 2 : 1); out += ' '; continue; }
      index++;
      continue;
    }
    if (char === '~') out += ' ';
    else if (!'{}^_'.includes(char)) out += char;
    index++;
  }
  return out.replace(/\s+/g, ' ').trim();
}

/** A heading comparison key: the letters and digits a rendered heading and a
 *  source title share, independent of numbering, spacing and punctuation. */
export function headingKey(text: string): string {
  return normalize(text);
}

/** Whether the brace group opened at `at` closes in `text`, counting nested
 *  braces and skipping escaped characters. */
function braceGroupCloses(text: string, at: number): boolean {
  let depth = 0;
  for (let index = at; index < text.length; index++) {
    const char = text[index];
    if (char === '\\') { index++; continue; }
    if (char === '%') return false;
    if (char === '{') depth++;
    else if (char === '}' && --depth === 0) return true;
  }
  return false;
}

/** Whether a stretch of source typesets anything. Commands, labels and
 *  spacing alone leave the page empty, so a section holding only them needs
 *  its heading and nothing else. */
function typesetText(source: string): boolean {
  return source
    .replace(/\\(?:label|index|hypertarget|vspace|hspace|vskip|hfill|clearpage|newpage|noindent|par|bigskip|medskip|smallskip|centering|protect|relax|raggedright|raggedleft|displaystyle|qquad|quad|item|appendix)\*?(?:\s*(?:\[[^\]]*\])?\s*\{[^{}]*\})*/g, ' ')
    .replace(/\\[a-zA-Z@]+\*?(\[[^\]]*\])?(\{[^{}]*\})?/g, ' ')
    .replace(/[{}$&~^_\[\]\\<>+*/-]/g, ' ')
    .replace(/[\s.,;:!?()'"|]+/g, '') !== '';
}

/** The division headings (part, chapter, section) the sources print, in
 *  reading order, using the same
 *  includes, comments and literal exclusions as anchoring. `bodyless` marks a
 *  section that has no paragraph of its own: the converted page then only
 *  owes its heading. Headings inside an \if... \fi block are left out: the
 *  converter evaluates the condition, so requiring a heading it may rightly
 *  skip would fail a correct conversion (#50). */
export function sourceSectionTitles(root: string, document: string) {
  const titles: { title: string; bodyless: boolean }[] = [];
  flatten(root, document, (line, optional) => {
    // A heading can immediately follow the keywords or another section on the same line.
    const content = line.replace(/\\verb\*?([^\sa-zA-Z]).*?\1/g, '');
    if (/^\s*\\(?:newcommand|renewcommand|providecommand|def)\b/.test(content)) return;
    let cursor = 0;
    let current: { title: string; bodyless: boolean } | undefined;
    for (const heading of content.matchAll(HEADING_COMMAND)) {
      const start = heading.index ?? 0;
      const group = readGroup(content, start + heading[0].length);
      if (!group) continue;
      // Text between two headings of one line is the earlier section's body.
      if (current && typesetText(content.slice(cursor, start))) current.bodyless = false;
      cursor = group.next;
      current = undefined;
      if (optional) continue;
      current = { title: group.inner.trim(), bodyless: true };
      titles.push(current);
    }
    if (!typesetText(content.slice(cursor))) return;
    // Text after the last heading is that section's body; text on a line
    // without a heading belongs to the section it follows.
    if (current) current.bodyless = false;
    else if (!optional) {
      const previous = titles[titles.length - 1];
      if (previous) previous.bodyless = false;
    }
  });
  return titles;
}

/** Lines inside an \if... \fi block that closes again in the same file: the
 *  converter decides whether that stretch prints, so nothing there can be
 *  required of it. A region left open (a TeX-internal \if macro with no
 *  \fi, such as \ifthenelse) marks nothing. */
function optionalLines(lines: string[]): boolean[] {
  const inside = new Array<boolean>(lines.length).fill(false);
  const open: number[] = [];
  for (let index = 0; index < lines.length; index++) {
    for (const token of stripComment(lines[index]).matchAll(/\\(if[a-zA-Z@]*|fi)\b/g)) {
      if (token[1] === 'fi') {
        const start = open.pop();
        if (start !== undefined) for (let line = start; line <= index; line++) inside[line] = true;
      } else if (!/^if(?:false|true)$/.test(token[1])) open.push(index);
    }
  }
  return inside;
}

/** The manuscript flattened in reading order: \input/\include expanded in
 *  place, preamble dropped except the title block, so the stream follows
 *  the converted document. Macro definitions are collected from every file
 *  reached, preamble included, for simple text macros. */
function flatten(root: string, document: string, onBodyLine?: (line: string, optional: boolean) => void): { segments: Segment[]; macros: Map<string, string>; fileLines: Map<string, string[]>; missedPaths: string[] } {
  const segments: Segment[] = [], macros = new Map<string, string>(), fileLines = new Map<string, string[]>(), missed = new Set<string>();
  const read = (rel: string): string[] | null => {
    const known = fileLines.get(rel);
    if (known) return known;
    try {
      const lines = fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n?/g, '\n').split('\n');
      fileLines.set(rel, lines);
      return lines;
    } catch { missed.add(rel); return null; }
  };
  const rootLines = read(document);
  if (!rootLines) return { segments, macros, fileLines, missedPaths: [...missed].sort() };
  // A root without \begin{document} is a fragment compiled as-is; index it all.
  let inDocument = !rootLines.some(line => /\\begin\s*\{document\}/.test(stripComment(line)));
  let done = false;
  // Lines inside these environments are literal: an \input or
  // \end{document} in a listing neither includes nor ends anything.
  let literal: string | null = null;
  let falseDepth = 0;
  const collectMacros = (lines: string[]) => {
    for (const line of lines) {
      const definition = /\\(?:newcommand|renewcommand|providecommand|DeclareMathOperator)\*?\s*(?:\{\s*\\([a-zA-Z@]+)\s*\}|\\([a-zA-Z@]+))\s*(?:\[\d+\])?\s*\{((?:[^{}]|\{[^{}]*\})*)\}/.exec(line)
        ?? /\\def\s*\\([a-zA-Z@]+)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/.exec(line);
      const macroName = definition?.[1] ?? definition?.[2], macroBody = definition?.[3] ?? definition?.[2];
      // Only parameter-free bodies whose text is knowable without expansion.
      if (macroName && macroBody !== undefined && !macroBody.includes('#')) macros.set(macroName, macroBody);
    }
  };
  const expand = (rel: string, stack: string[]) => {
    if (done || stack.length > 32 || segments.length > 2_000_000) return;
    const lines = read(rel);
    if (!lines) return;
    collectMacros(lines);
    const optional = optionalLines(lines);
    // A subfile carries its own preamble and document environment; only
    // its body belongs to the manuscript, and its \end{document} ends
    // the subfile, not the paper.
    let started = !(stack.length > 1 && inDocument
      && lines.some(line => /\\begin\s*\{document\}/.test(stripComment(line))));
    for (let index = 0; index < lines.length && !done; index++) {
      let raw = lines[index], line = stripComment(raw);
      const number = index + 1;
      if (!started) {
        const opening = /\\begin\s*\{document\}/.exec(line);
        if (!opening) continue;
        // A subfile may open its body on the same line as the environment.
        started = true;
        const cut = opening.index + opening[0].length;
        raw = raw.slice(cut);
        line = line.slice(cut);
        if (!line.trim()) continue;
      }
      if (literal) {
        segments.push({ file: rel, line: number, raw });
        if (line.includes(`\\end{${literal}}`)) literal = null;
        continue;
      }
      if (falseDepth > 0) {
        falseDepth += (line.match(/\\if[a-zA-Z@]*/g) ?? []).length - (line.match(/\\fi\b/g) ?? []).length;
        continue;
      }
      if (inDocument && /\\iffalse\b/.test(line)) {
        falseDepth = (line.match(/\\if[a-zA-Z@]*/g) ?? []).length - (line.match(/\\fi\b/g) ?? []).length;
        if (falseDepth < 0) falseDepth = 0;
        continue;
      }
      const literalBegin = inDocument && /\\begin\s*\{(verbatim|lstlisting|minted|Verbatim|comment)\}/.exec(line);
      if (literalBegin) {
        if (!line.includes(`\\end{${literalBegin[1]}}`)) literal = literalBegin[1];
        segments.push({ file: rel, line: number, raw });
        continue;
      }
      if (!inDocument) {
        const opening = /\\begin\s*\{document\}/.exec(line);
        if (!opening) {
          if (/\\(?:title|author|date)\b/.test(line)) { segments.push({ file: rel, line: number, raw }); continue; }
          // Preamble includes still matter for macros and a title defined there.
          for (const match of line.matchAll(INCLUDE)) {
            const target = includeTarget(root, rel, match[1] ?? path.posix.join(match[2], match[3]), missed);
            if (target && !stack.includes(target)) expand(target, [...stack, target]);
          }
          continue;
        }
        // The manuscript may start on the same line as \begin{document}; only
        // the preamble before it is dropped. Headings written there are body
        // like any other (#50: a same-line \section used to be invisible to
        // the section check, which then never noticed the section at all).
        inDocument = true;
        const cut = opening.index + opening[0].length;
        raw = raw.slice(cut);
        line = line.slice(cut);
      }
      // A line may also close the document, possibly after real body text.
      const closing = /\\end\s*\{document\}/.exec(line);
      if (closing) {
        raw = raw.slice(0, closing.index);
        line = line.slice(0, closing.index);
      }
      // A heading title may wrap onto following source lines and may nest
      // braces (\textbf{...}): read that brace group whole so the title is
      // not cut at the first line break or inner brace.
      for (const heading of line.matchAll(HEADING_COMMAND)) {
        const open = (heading.index ?? 0) + heading[0].length;
        if (braceGroupCloses(line, open)) continue;
        let joinedRaw = raw, joinedLine = line;
        while (!braceGroupCloses(joinedLine, open) && index + 1 < lines.length && joinedLine.length < 4000) {
          index++;
          joinedRaw += `\n${lines[index]}`;
          joinedLine += `\n${stripComment(lines[index])}`;
        }
        raw = joinedRaw; line = joinedLine;
        break;
      }
      if (line.trim()) {
        onBodyLine?.(line, optional[number - 1] ?? false);
        const includes = [...line.matchAll(INCLUDE)];
        if (!includes.length) segments.push({ file: rel, line: number, raw });
        else {
          let at = 0;
          for (const match of includes) {
            const before = raw.slice(at, match.index);
            if (before.trim()) segments.push({ file: rel, line: number, raw: before });
            const target = includeTarget(root, rel, match[1] ?? path.posix.join(match[2], match[3]), missed);
            if (target && !stack.includes(target)) expand(target, [...stack, target]);
            at = match.index + match[0].length;
            if (done) return;
          }
          const after = raw.slice(at);
          if (after.trim()) segments.push({ file: rel, line: number, raw: after });
        }
      }
      if (closing) {
        if (stack.length === 1) done = true;
        return;
      }
    }
  };
  expand(document, [document]);
  return { segments, macros, fileLines, missedPaths: [...missed].sort() };
}

// Commands whose argument is not typeset text: keys, paths, lengths, setup.
const DROP_ARG = new Set([
  'cite', 'citep', 'citet', 'citealp', 'citealt', 'citeauthor', 'citeyear', 'citeyearpar',
  'autocite', 'parencite', 'textcite', 'footcite', 'smartcite', 'supercite', 'nocite',
  'ref', 'eqref', 'autoref', 'cref', 'Cref', 'vref', 'pageref', 'label', 'tag',
  'includegraphics', 'input', 'include', 'bibliography', 'bibliographystyle',
  'usepackage', 'RequirePackage', 'documentclass', 'color', 'definecolor', 'hypersetup',
  'setlength', 'addtolength', 'setcounter', 'addtocounter', 'stepcounter', 'refstepcounter',
  'numberwithin', 'graphicspath', 'pagestyle', 'thispagestyle', 'theoremstyle',
  'newcommand', 'renewcommand', 'providecommand', 'newenvironment', 'renewenvironment',
  'newtheorem', 'DeclareMathOperator', 'DeclareRobustCommand', 'let', 'hspace', 'vspace',
  'addcontentsline', 'addtocontents', 'index', 'glsadd', 'phantom', 'hphantom', 'vphantom',
  'cline', 'multicolumn', 'multirow', 'rowcolor', 'cellcolor', 'columncolor',
]);
// Commands where only a later argument is typeset: keep from this index on.
const KEEP_FROM: Record<string, number> = {
  href: 1, textcolor: 1, colorbox: 1, fcolorbox: 2, raisebox: 1, scalebox: 1,
  resizebox: 2, rotatebox: 1, hyperlink: 1, hypertarget: 1, texorpdfstring: 0,
};
// Commands that typeset fixed text of their own.
const FIXED_TEXT: Record<string, string> = {
  LaTeX: 'LaTeX', TeX: 'TeX', LaTeXe: 'LaTeX2e', bibtex: 'BibTeX', BibTeX: 'BibTeX',
};
// Symbol commands whose typeset glyph is a letter the HTML side keeps.
const GREEK: Record<string, string> = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε',
  zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'θ', iota: 'ι', kappa: 'κ',
  lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ',
  tau: 'τ', upsilon: 'υ', phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π',
  Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  infty: '', partial: '', nabla: '', sum: '', prod: '', int: '', oint: '',
  ell: 'ℓ', hbar: 'ℏ', Re: 'ℜ', Im: 'ℑ', aleph: 'ℵ',
};
const MATH_ENVS = new Set([
  'equation', 'align', 'gather', 'multline', 'eqnarray', 'displaymath', 'math',
  'flalign', 'alignat', 'xalignat', 'dmath', 'empheq',
]);
const VERBATIM_ENVS = new Set(['verbatim', 'lstlisting', 'minted', 'Verbatim', 'alltt', 'filecontents']);
// Graphics program text is not typeset prose; the caption around it is.
const SKIP_ENVS = new Set(['tikzpicture', 'pgfpicture', 'axis', 'comment']);
// Environments whose mandatory argument is layout, not text.
const ARG_ENVS = new Set([
  'tabular', 'array', 'minipage', 'wrapfigure', 'wraptable', 'subfigure', 'subtable',
  'alignat', 'xalignat', 'tabularx', 'tabulary', 'longtable', 'supertabular', 'columns', 'column',
  'minted', 'filecontents', 'empheq',
]);

interface TokenizerState {
  mode: 'text' | 'math' | 'verbatim' | 'skip';
  /** How the current math/verbatim/skip stretch ends. */
  mathEnd: string;
  envStack: { name: string; mode: TokenizerState['mode'] }[];
}

/** Reads one balanced {...} or [...] group at `at`, returning its inner
 *  text and the index past it, or null when `at` does not open a group. */
function readGroup(raw: string, at: number): { inner: string; next: number } | null {
  const open = raw[at];
  if (open !== '{' && open !== '[') return null;
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  for (let index = at; index < raw.length; index++) {
    const char = raw[index];
    if (char === '\\') { index++; continue; }
    if (char === open) depth++;
    else if (char === close && --depth === 0) return { inner: raw.slice(at + 1, index), next: index + 1 };
  }
  return { inner: raw.slice(at + 1), next: raw.length };
}

/** Builds the normalized text and display-math streams for one manuscript. */
export function buildHtmlSourceIndex(root: string, document: string): HtmlSourceIndex {
  const { segments, macros, fileLines, missedPaths } = flatten(root, document);
  const text = emptyCorpus(), math = emptyCorpus();
  const state: TokenizerState = { mode: 'text', mathEnd: '', envStack: [] };
  const emit = (corpus: Corpus, segment: Segment, value: string) => {
    const folded = normalize(value);
    if (!folded) return;
    corpus.text += folded;
    for (let index = 0; index < folded.length; index++) {
      corpus.files.push(segment.file);
      corpus.lines.push(segment.line);
    }
  };
  const emitHere = (segment: Segment, value: string) => {
    if (state.mode === 'text' || state.mode === 'verbatim') emit(text, segment, value);
    else if (state.mode === 'math') emit(math, segment, value);
  };

  const skipSpace = (raw: string, at: number) => {
    while (raw[at] === ' ' || raw[at] === '\t') at++;
    return at;
  };
  const tokenize = (segment: Segment, raw: string, depth: number) => {
    let index = 0;
    while (index < raw.length) {
      const char = raw[index];
      if (state.mode === 'verbatim' || state.mode === 'skip') {
        const end = `\\end{${state.mathEnd}}`;
        const at = raw.indexOf(end, index);
        const chunk = at < 0 ? raw.slice(index) : raw.slice(index, at);
        if (state.mode === 'verbatim') emit(text, segment, chunk);
        if (at < 0) return;
        index = at + end.length;
        state.mode = state.envStack.pop()?.mode ?? 'text';
        state.mathEnd = '';
        continue;
      }
      if (char === '%') return; // comment to end of line
      if (char === '$') {
        if (state.mode === 'math' && (state.mathEnd === '$' || state.mathEnd === '$$')) {
          const width = state.mathEnd === '$$' && raw[index + 1] === '$' ? 2 : 1;
          index += width;
          state.mode = 'text';
          state.mathEnd = '';
          continue;
        }
        if (state.mode === 'text') {
          const display = raw[index + 1] === '$';
          state.mode = 'math';
          state.mathEnd = display ? '$$' : '$';
          // Inline math belongs to neither stream; display math is indexed.
          if (!display) {
            const close = raw.indexOf('$', index + 1);
            if (close >= 0) { state.mode = 'text'; state.mathEnd = ''; index = close + 1; continue; }
          }
          index += display ? 2 : 1;
          continue;
        }
        index++;
        continue;
      }
      if (char !== '\\') {
        // Braces, ties, alignment and scripts carry no text of their own;
        // the grouped text after them is read as it comes.
        if (!'{}~^&_'.includes(char)) emitHere(segment, char);
        index++;
        continue;
      }
      // A command.
      const rest = raw.slice(index + 1);
      const named = /^[a-zA-Z@]+/.exec(rest);
      if (!named) {
        const symbol = rest[0] ?? '';
        if (symbol === '(' || symbol === '[') {
          state.mode = 'math';
          state.mathEnd = symbol === '(' ? ')' : ']';
          // \(...\) is inline: skip it whole when it closes on this line.
          if (symbol === '(') {
            const close = raw.indexOf('\\)', index + 2);
            if (close >= 0) { state.mode = 'text'; state.mathEnd = ''; index = close + 2; continue; }
          }
        } else if ((symbol === ')' || symbol === ']') && state.mode === 'math' && state.mathEnd === symbol) {
          state.mode = 'text';
          state.mathEnd = '';
        } else if (symbol && !'\\ ,;:!'.includes(symbol)) {
          emitHere(segment, symbol);
        }
        index += 2;
        continue;
      }
      const name = named[0];
      index += 1 + name.length;
      if (raw[index] === '*') index++;
      if (name === 'begin' || name === 'end') {
        const group = readGroup(raw, skipSpace(raw, index));
        const env = (group?.inner ?? '').trim().replace(/\*$/, '');
        index = group?.next ?? index;
        if (name === 'begin') {
          // Placement and layout arguments are not text.
          let at = skipSpace(raw, index);
          const optional = readGroup(raw, at);
          if (optional && raw[at] === '[') { index = optional.next; at = skipSpace(raw, index); }
          if (ARG_ENVS.has(env)) {
            for (;;) {
              const arg = readGroup(raw, at);
              if (!arg || raw[at] !== '{') break;
              index = arg.next;
              at = skipSpace(raw, index);
            }
          }
          if (MATH_ENVS.has(env) && state.mode === 'text') {
            state.envStack.push({ name: env, mode: state.mode });
            state.mode = 'math';
            state.mathEnd = env;
          } else if (VERBATIM_ENVS.has(env) || SKIP_ENVS.has(env)) {
            state.envStack.push({ name: env, mode: state.mode });
            state.mode = VERBATIM_ENVS.has(env) ? 'verbatim' : 'skip';
            state.mathEnd = env;
          }
        } else if (state.mode === 'math' && state.mathEnd === env) {
          state.mode = state.envStack.pop()?.mode ?? 'text';
          state.mathEnd = '';
        }
        continue;
      }
      // Arguments: optional [...] groups are dropped (short titles, citation
      // notes, widths), except a list item's label, which is typeset.
      const args: string[] = [];
      for (;;) {
        const at = skipSpace(raw, index);
        const group = readGroup(raw, at);
        if (!group) break;
        if (raw[at] === '[') {
          if (name === 'item' && depth < 8) tokenize(segment, group.inner, depth + 1);
          index = group.next;
          continue;
        }
        args.push(group.inner);
        index = group.next;
        if (args.length >= 4) break;
      }
      if (DROP_ARG.has(name)) continue;
      if (name === 'bibitem') continue; // its key was read as an argument
      const fixed = FIXED_TEXT[name] ?? GREEK[name] ?? (args.every(arg => !arg.trim()) ? macros.get(name) : undefined);
      if (fixed !== undefined) {
        if (depth < 8) tokenize(segment, fixed, depth + 1);
        continue;
      }
      const keepFrom = KEEP_FROM[name] ?? 0;
      const kept = name === 'texorpdfstring' ? args.slice(0, 1) : args.slice(keepFrom);
      if (depth < 8) for (const arg of kept) tokenize(segment, arg, depth + 1);
    }
  };
  for (const segment of segments) tokenize(segment, segment.raw, 0);
  return { text, math, fileLines, missedPaths };
}

// --- Matching one element against a stream ---

// How far past the cursor a match may start. Long stretches with no
// anchored element (a wide table, a listing, generated front matter) are
// normal; an identical passage much later is a different passage.
const MAX_GAP = 60_000;
const BACKTRACK = 4_000;

interface Span { start: number; end: number }

function matchNeedle(corpus: Corpus, needle: string, cursor: number): Span | null {
  if (!needle || !corpus.text) return null;
  const full = corpus.text.indexOf(needle, cursor);
  if (full >= 0 && full - cursor <= MAX_GAP) return { start: full, end: full + needle.length };
  // Partial agreement: macro expansion, a moved caption or a reference the
  // HTML side kept can break the whole string while long windows of it
  // still agree. Windows that imply nearly the same start pin the span.
  if (needle.length >= 32) {
    const width = 32;
    const offsets = [0, Math.floor(needle.length / 4), Math.floor(needle.length / 2),
      Math.floor((3 * needle.length) / 4), needle.length - width];
    const hits: { at: number; implied: number }[] = [];
    for (const offset of [...new Set(offsets)]) {
      let at = corpus.text.indexOf(needle.slice(offset, offset + width), cursor);
      for (let found = 0; at >= 0 && found < 4 && at - cursor <= MAX_GAP + needle.length * 2; found++) {
        hits.push({ at, implied: at - offset });
        at = corpus.text.indexOf(needle.slice(offset, offset + width), at + 1);
      }
    }
    let best: { at: number; implied: number }[] = [];
    for (const hit of hits) {
      const cluster = hits.filter(other => Math.abs(other.implied - hit.implied) <= needle.length + 2_000);
      if (cluster.length > best.length) best = cluster;
    }
    if (best.length >= 2 || (best.length === 1 && needle.length <= width * 3)) {
      const start = Math.max(cursor, Math.min(...best.map(hit => hit.implied)));
      const end = Math.max(...best.map(hit => hit.at + width));
      if (end - start <= needle.length * 3 + 4_000) return { start, end };
    }
  }
  // A float can land before the cursor, and a passage repeated verbatim
  // only anchors away from the cursor when it occurs exactly once.
  const near = corpus.text.indexOf(needle, Math.max(0, cursor - BACKTRACK));
  if (near >= 0 && near < cursor) return { start: near, end: near + needle.length };
  if (full >= 0 && corpus.text.indexOf(needle, full + 1) < 0 && corpus.text.indexOf(needle) === full)
    return { start: full, end: full + needle.length };
  return null;
}

function spanAnchor(corpus: Corpus, span: Span): HtmlSourceAnchor {
  const file = corpus.files[span.start];
  let end = Math.min(span.end, corpus.text.length) - 1;
  while (end > span.start && corpus.files[end] !== file) end--;
  const lines: [number, number] = [corpus.lines[span.start], Math.max(corpus.lines[span.start], corpus.lines[end])];
  return { file, lines };
}

/** Widens a float or equation anchor to its whole environment when that is
 *  nearby, so the note's excerpt includes the \includegraphics or the full
 *  formula, not only the caption or the matched row. */
function expandEnvironment(index: HtmlSourceIndex, anchor: HtmlSourceAnchor, envs: string[]): HtmlSourceAnchor {
  const lines = index.fileLines.get(anchor.file);
  if (!lines) return anchor;
  const begins = new RegExp(`\\\\begin\\s*\\{(?:${envs.join('|')})\\*?\\}`);
  const ends = new RegExp(`\\\\end\\s*\\{(?:${envs.join('|')})\\*?\\}`);
  let start = anchor.lines[0];
  for (let line = anchor.lines[0]; line >= Math.max(1, anchor.lines[0] - 80); line--) {
    if (ends.test(lines[line - 1]) && line < anchor.lines[0]) break;
    if (begins.test(lines[line - 1])) { start = line; break; }
  }
  let end = anchor.lines[1];
  for (let line = anchor.lines[1]; line <= Math.min(lines.length, anchor.lines[1] + 80); line++) {
    if (begins.test(lines[line - 1]) && line > anchor.lines[1]) break;
    if (ends.test(lines[line - 1])) { end = line; break; }
  }
  return end - start <= 60 ? { file: anchor.file, lines: [start, end] } : anchor;
}

// --- Reading the converted document ---

const classes = (element: Element) => new Set((element.attrs.find(attr => attr.name === 'class')?.value ?? '').split(/\s+/).filter(Boolean));
const hasClass = (element: Element, names: string[]) => {
  const own = classes(element);
  return names.some(name => own.has(name));
};

/** The kind an element anchors as, or null when it is not a block the
 *  reader can note. Nested candidates are resolved by the caller, which
 *  keeps the outermost. */
function candidateKind(element: Element): HtmlAnchorKind | null {
  const tag = element.tagName;
  if (/^h[1-6]$/.test(tag)) {
    // Theorem, proof and abstract titles are headings in markup only;
    // anchoring them as sections would clear the enclosing section.
    const titled = [...classes(element)].find(name => name.startsWith('ltx_title_'));
    const sectionTitle = !titled || /^ltx_title_(?:part|chapter|section|subsection|subsubsection|paragraph|subparagraph|appendix|document)$/.test(titled);
    return sectionTitle ? 'heading' : null;
  }
  if (tag === 'figure') return hasClass(element, ['ltx_table']) ? 'table' : 'figure';
  if (tag === 'table') return hasClass(element, ['ltx_eqn_table', 'ltx_equation']) ? 'math' : 'table';
  if (tag === 'math')
    return element.attrs.some(attr => attr.name === 'display' && attr.value === 'block') ? 'math' : null;
  if (tag === 'div' && hasClass(element, ['ltx_equation', 'ltx_eqn_table'])) return 'math';
  if (tag === 'p' || tag === 'pre') return 'para';
  if (tag === 'li' || tag === 'blockquote') return 'para';
  return null;
}

const SKIP_SUBTREE = ['ltx_toc', 'ltx_bibliography', 'ltx_page_header', 'ltx_page_footer', 'ltx_footnotes', 'ltx_index', 'ltx_lof', 'ltx_lot'];
// Typeset labels and apparatus with no source text of their own: section
// and caption numbers, citation and reference links, footnote marks,
// equation numbers, and the TeX annotation inside MathML.
const APPARATUS = ['ltx_tag', 'ltx_ref', 'ltx_cite', 'ltx_bibref', 'ltx_note_mark', 'ltx_eqn_eqno', 'ltx_eqn_tag'];

function elementText(element: Element, kind: HtmlAnchorKind): string {
  const parts: string[] = [];
  const visit = (node: Node) => {
    if ('value' in node) { parts.push(node.value); return; }
    if (!('tagName' in node)) {
      if ('childNodes' in node) for (const child of node.childNodes) visit(child);
      return;
    }
    const tag = node.tagName;
    if (tag === 'annotation' || tag === 'svg' || tag === 'img') return;
    if (tag === 'math' && kind !== 'math') return;
    if (hasClass(node, APPARATUS)) return;
    for (const child of node.childNodes) visit(child);
    parts.push(' ');
  };
  visit(element);
  return parts.join(' ');
}

/** Drops a generated label the apparatus filter could not: "Appendix A",
 *  "Figure 2", a bare section number at the start of a heading or caption. */
function stripLabel(text: string, kind: HtmlAnchorKind): string {
  if (kind === 'para' || kind === 'math') return text;
  const tokens = text.trim().split(/\s+/);
  while (tokens.length > 1 && /^(?:figure|fig\.?|table|tab\.?|appendix|chapter|section|part|§)$/i.test(tokens[0])) tokens.shift();
  while (tokens.length > 1 && /^[\d]+(?:\.[\d]+)*\.?$/.test(tokens[0])) tokens.shift();
  while (tokens.length > 1 && /^[A-Z]\.?$/.test(tokens[0]) && kind === 'heading') tokens.shift();
  return tokens.join(' ');
}

const MIN_NEEDLE: Record<HtmlAnchorKind, number> = { para: 8, heading: 3, figure: 8, math: 2, table: 8 };

/** Injects data-papilot-file/-lines/-kind into the block elements of a
 *  parsed, already sanitized document. Elements are visited in document
 *  order; a candidate inside another candidate (a caption paragraph, the
 *  tabular inside a table float, MathML inside an equation table) is left
 *  to its outermost block. */
export function annotateHtmlAnchors(document: DefaultTreeAdapterMap['document'], index: HtmlSourceIndex): void {
  let textCursor = 0, mathCursor = 0;
  let section: HtmlSourceAnchor | null = null;
  const visit = (node: Node, insideCandidate: boolean, skipped: boolean, bibliography = false) => {
    if (!('childNodes' in node)) return;
    for (const child of node.childNodes) {
      if (!('tagName' in child)) continue;
      const childSkipped = skipped || child.tagName === 'nav' || hasClass(child, SKIP_SUBTREE);
      const childBibliography = bibliography || hasClass(child, ['ltx_bibliography']);
      if (childBibliography && /^h[1-6]$/.test(child.tagName)) section = null;
      const kind = childSkipped || insideCandidate ? null : candidateKind(child);
      // A list item or quote holding paragraphs anchors through them.
      const holdsBlocks = (child.tagName === 'li' || child.tagName === 'blockquote')
        && child.childNodes.some(inner => 'tagName' in inner && candidateKind(inner) !== null);
      if (kind && !holdsBlocks) {
        const needle = normalize(stripLabel(elementText(child, kind), kind));
        const corpus = kind === 'math' ? index.math : index.text;
        const cursor = kind === 'math' ? mathCursor : textCursor;
        const span = needle.length >= MIN_NEEDLE[kind] ? matchNeedle(corpus, needle, cursor) : null;
        let anchor: HtmlSourceAnchor | null = null;
        if (span) {
          anchor = spanAnchor(corpus, span);
          if (kind === 'figure') anchor = expandEnvironment(index, anchor, ['figure', 'wrapfigure']);
          else if (kind === 'table') anchor = expandEnvironment(index, anchor, ['table', 'wraptable', 'longtable']);
          else if (kind === 'math') anchor = expandEnvironment(index, anchor, [...MATH_ENVS]);
          if (kind === 'math') mathCursor = Math.max(mathCursor, span.end);
          else textCursor = Math.max(textCursor, span.end);
          if (kind === 'heading') section = anchor;
        } else if (kind === 'heading') {
          // A generated heading (References, Contents) starts a stretch
          // whose source is unknown; do not pin its blocks to the last
          // section that did match.
          section = null;
        } else {
          anchor = section;
        }
        if (anchor) {
          child.attrs.push(
            { name: 'data-papilot-file', value: anchor.file },
            { name: 'data-papilot-lines', value: `${anchor.lines[0]}-${anchor.lines[1]}` },
            { name: 'data-papilot-kind', value: kind },
          );
        }
        visit(child, true, childSkipped, childBibliography);
      } else {
        visit(child, insideCandidate, childSkipped, childBibliography);
      }
    }
  };
  visit(document, false, false);
}

// --- A note made from an HTML anchor ---

/** Validates a client-supplied HTML anchor against the paper on disk and
 *  returns it in the stored annotation shape, excerpt read from the source
 *  exactly as the PDF path reads it. Anything outside the paper, missing,
 *  or out of range is refused; a client-sent excerpt is never trusted.
 *  A .bib file anchors like any source file: a note on a rendered
 *  reference names its bibliography entry's lines. */
export function resolveAnnotationSource(root: string, value: unknown): { file: string; lines: [number, number]; excerpt?: string } {
  const fail = (message: string): never => { throw Object.assign(new Error(message), { statusCode: 400 }); };
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('That note does not name a place in the source.');
  const { file, lines } = value as { file?: unknown; lines?: unknown };
  if (typeof file !== 'string' || !file.trim()) fail('That note does not name a place in the source.');
  if (!Array.isArray(lines) || lines.length !== 2
    || !lines.every(line => Number.isInteger(line) && (line as number) >= 1)
    || (lines[1] as number) < (lines[0] as number))
    fail('That note does not name a place in the source.');
  let resolved: { abs: string; rel: string };
  try { resolved = safeProjectPath(root, file); }
  catch { return fail('That source file is not part of the paper.'); }
  let total: number;
  try {
    if (!fs.statSync(resolved.abs).isFile()) fail('That source file is not part of the paper.');
    total = fs.readFileSync(resolved.abs, 'utf8').replace(/\r\n?/g, '\n').split('\n').length;
  } catch (error) {
    if ((error as { statusCode?: number }).statusCode) throw error;
    return fail('That source file is not part of the paper.');
  }
  const range: [number, number] = [(lines as number[])[0], (lines as number[])[1]];
  if (range[1] > total) fail('That place is no longer in the source. Refresh the paper.');
  return { file: resolved.rel, lines: range, excerpt: sourceExcerpt(resolved.abs, range) };
}
