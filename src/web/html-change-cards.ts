import { diffLines, diffWords } from 'diff';

// One uncommitted change, the same unit the PDF comparison decides: the
// server computes it from source alone (no PDF build), and deciding it
// here stages or reverts exactly what Changes would.
export interface HtmlChangeCard {
  id: string;
  signature: string;
  file: string;
  status: string;
  kind: string;
  wholeFile: boolean;
  lines: [number, number];
  oldLines: [number, number];
  before: string;
  after: string;
  truncated: boolean;
  decision: 'accepted' | 'pending';
  // Display-time only: expanded prose cards point at the anchor they came
  // from, and source-fallback cards carry the reason source is shown.
  diffReason?: SourceDiffReason;
  hostIndex?: number;
  proseCard?: boolean;
}

export interface HtmlChangesUndo {
  id: string;
  changes: string[];
}

export interface HtmlChangesState {
  decisionLock: string | null;
  units: HtmlChangeCard[];
  undo?: HtmlChangesUndo | null;
}

export interface DiffSegment {
  text: string;
  added?: boolean;
  removed?: boolean;
}

// Prose reflow changes spaces and newlines, not words; a word diff of the
// exact text would mark the wrap as a change. Only whitespace runs are
// collapsed here -- every character of the change itself stays in the diff.
const prose = (text: string) => text.replace(/\s+/g, ' ').trim();

// Word-level before/after segments for one change, via jsdiff (already a
// dependency): removed words struck through, added words highlighted, in
// one flowing passage like the PDF comparison's marks. The text is the
// source itself, never a rewritten excerpt.
export function diffSegments(before: string, after: string): DiffSegment[] {
  const oldText = prose(before);
  const newText = prose(after);
  if (!oldText && !newText) return [];
  if (!oldText) return [{ text: newText, added: true }];
  if (!newText) return [{ text: oldText, removed: true }];
  return diffWords(oldText, newText).map(part => ({
    text: part.value,
    ...(part.added ? { added: true } : part.removed ? { removed: true } : {}),
  }));
}

// Source diff is the fallback, not the default: readable LaTeX text (titles,
// captions, headings, paragraphs, including \input-ed files) is converted to
// plain prose so the rendered passage gets Word-style marks. Only changes
// that cannot be represented as prose keep the verbatim source panel.
export type SourceDiffReason = 'binary' | 'truncated' | 'structural' | 'formula' | 'command' | 'comment' | 'layout' | 'unlocated';

const HEADING_COMMANDS = new Set([
  'part', 'chapter', 'section', 'subsection', 'subsubsection', 'paragraph', 'subparagraph', 'title', 'caption',
]);
const TEXT_COMMANDS = new Set([
  ...HEADING_COMMANDS,
  'textbf', 'textit', 'emph', 'textrm', 'textsf', 'texttt', 'textsc', 'textnormal', 'textsl', 'textup', 'textmd',
  'underline', 'mbox', 'text', 'textsuperscript', 'textsubscript', 'url', 'href', 'textcolor', 'colorbox', 'fbox',
  'enquote',
]);
const MATH_SYMBOLS: Record<string, string> = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', zeta: 'ζ', eta: 'η', theta: 'θ', iota: 'ι', kappa: 'κ',
  lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ', tau: 'τ', phi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  circ: '∘', degree: '°', times: '×', cdot: '·', pm: '±', mp: '∓', leq: '≤', le: '≤', geq: '≥', ge: '≥',
  neq: '≠', ne: '≠', approx: '≈', sim: '∼', infty: '∞', percent: '%', quad: ' ', qquad: ' ',
  LaTeX: 'LaTeX', TeX: 'TeX',
};

interface LatexScan {
  prose: string;
  skeleton: string;
  structural: boolean;
  math: boolean;
  comments: boolean;
}

export interface ProseBlock extends LatexScan {
  text: string;
}

const tidyProse = (text: string) => text
  .replace(/---/g, '—')
  .replace(/--/g, '–')
  .replace(/\s+/g, ' ')
  .trim();

const normalizeMath = (text: string) => text.replace(/\s+/g, '');

function mathToText(raw: string): string | null {
  let text = raw.trim();
  // LaTeXML renders $x^\circ$ with U+2218 RING OPERATOR; keep that exact
  // character so the repaired prose matches the rendered passage.
  text = text.replace(/\^\s*(?:\{\s*\\circ\s*\}|\\circ)/g, '∘');
  text = text.replace(/\\%/g, '%').replace(/\\,/g, ' ').replace(/\\;/g, ' ').replace(/\\!/g, '');
  text = text.replace(/\\(alpha|beta|gamma|delta|epsilon|theta|lambda|mu|pi|sigma|phi|omega|times|cdot|pm|leq|geq|approx|infty)\b/g,
    (_match, name: string) => MATH_SYMBOLS[name] ?? '');
  text = text.replace(/[{}]/g, '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  // Only simple math (numbers, units, operators, text) can be displayed as
  // readable prose; superscripts, fractions and commands stay a source diff.
  if (!/^[\p{L}\p{N}.,+\-−=<>≤≥≈×·±∓°∘%\s]+$/u.test(text)) return null;
  return text;
}

function parseGroup(source: string, at: number): { content: string; end: number } | null {
  if (source[at] !== '{') return null;
  let depth = 0;
  for (let i = at; i < source.length; i++) {
    const char = source[i];
    if (char === '\\') { i++; continue; }
    if (char === '%') {
      const newline = source.indexOf('\n', i);
      if (newline < 0) return null;
      i = newline;
      continue;
    }
    if (char === '{') depth++;
    else if (char === '}') {
      depth--;
      if (depth === 0) return { content: source.slice(at + 1, i), end: i + 1 };
    }
  }
  return null;
}

function parseOptionalGroup(source: string, at: number): { content: string; end: number } | null {
  if (source[at] !== '[') return null;
  let depth = 0;
  for (let i = at + 1; i < source.length; i++) {
    const char = source[i];
    if (char === '\\') { i++; continue; }
    if (char === '{') depth++;
    else if (char === '}') depth--;
    else if (char === ']' && depth === 0) return { content: source.slice(at + 1, i), end: i + 1 };
  }
  return null;
}

function scanLatex(source: string): LatexScan {
  let prose = '';
  let skeleton = '';
  let structural = false;
  let math = false;
  let comments = false;
  const walk = (text: string) => {
    let i = 0;
    while (i < text.length) {
      const char = text[i];
      if (char === '%') {
        const newline = text.indexOf('\n', i);
        const comment = text.slice(i, newline < 0 ? text.length : newline).trimEnd();
        skeleton += '%' + comment + '\n';
        comments = true;
        i = newline < 0 ? text.length : newline;
        continue;
      }
      if (char === '\\') {
        const next = text[i + 1] ?? '';
        if ('%&_#$#{}~^'.includes(next)) {
          prose += next;
          skeleton += '\\' + next;
          i += 2;
          continue;
        }
        if (next === '\\') {
          skeleton += '\\\\';
          structural = true;
          prose += ' ';
          i += 2;
          continue;
        }
        if (next === '(' || next === '[') {
          const close = next === '(' ? '\\)' : '\\]';
          const end = text.indexOf(close, i + 2);
          if (end < 0) { structural = true; i += 2; continue; }
          const raw = text.slice(i + 2, end);
          skeleton += (next === '(' ? '$' : '$$') + normalizeMath(raw);
          math = true;
          const converted = mathToText(raw);
          if (converted !== null) prose += converted;
          i = end + 2;
          continue;
        }
        if (/[,;:! >]/.test(next) || next === '\n') {
          skeleton += '\\' + next;
          i += 2;
          continue;
        }
        if (!/[A-Za-z@]/.test(next)) {
          prose += next;
          skeleton += '\\' + next;
          i += 2;
          continue;
        }
        let j = i + 1;
        while (j < text.length && /[A-Za-z@]/.test(text[j])) j++;
        const cmd = text.slice(i + 1, j);
        let star = false;
        if (text[j] === '*') { star = true; j++; }
        const opts: string[] = [];
        const args: string[] = [];
        while (true) {
          let k = j;
          while (k < text.length && (text[k] === ' ' || text[k] === '\t')) k++;
          if (text[k] === '[') {
            const group = parseOptionalGroup(text, k);
            if (!group) break;
            opts.push(group.content);
            j = group.end;
            continue;
          }
          if (text[k] === '{') {
            const group = parseGroup(text, k);
            if (!group) break;
            args.push(group.content);
            j = group.end;
            continue;
          }
          break;
        }
        if (TEXT_COMMANDS.has(cmd)) {
          skeleton += `\\${cmd}${star ? '*' : ''}`;
          for (const opt of opts) skeleton += `[${normalizeMath(opt)}]`;
          let kept = args;
          if (cmd === 'href' || cmd === 'textcolor' || cmd === 'colorbox') {
            skeleton += `{${normalizeMath(args[0] ?? '')}}`;
            kept = args.slice(1);
          }
          for (const arg of kept) walk(arg);
          i = j;
          continue;
        }
        if (cmd === 'begin' || cmd === 'end') {
          structural = true;
          skeleton += `\\${cmd}{${normalizeMath(args[0] ?? '')}}`;
          i = j;
          continue;
        }
        if (Object.prototype.hasOwnProperty.call(MATH_SYMBOLS, cmd)) {
          skeleton += `\\${cmd}`;
          prose += MATH_SYMBOLS[cmd];
          for (const opt of opts) skeleton += `[${normalizeMath(opt)}]`;
          for (const arg of args) skeleton += `{${normalizeMath(arg)}}`;
          i = j;
          continue;
        }
        skeleton += `\\${cmd}${star ? '*' : ''}`;
        for (const opt of opts) skeleton += `[${normalizeMath(opt)}]`;
        for (const arg of args) skeleton += `{${normalizeMath(arg)}}`;
        i = j;
        continue;
      }
      if (char === '$') {
        const doubled = text[i + 1] === '$';
        const token = doubled ? '$$' : '$';
        let end = text.indexOf(token, i + token.length);
        while (end >= 0 && text[end - 1] === '\\') end = text.indexOf(token, end + 1);
        if (end < 0) {
          structural = true;
          i += token.length;
          continue;
        }
        const raw = text.slice(i + token.length, end);
        skeleton += token + normalizeMath(raw);
        math = true;
        const converted = mathToText(raw);
        if (converted !== null) prose += converted;
        i = end + token.length;
        continue;
      }
      if (char === '~') {
        prose += ' ';
        skeleton += '~';
        i++;
        continue;
      }
      if (char === '&') {
        structural = true;
        skeleton += '&';
        prose += ' ';
        i++;
        continue;
      }
      if (char === '{' || char === '}') {
        skeleton += char;
        i++;
        continue;
      }
      prose += char;
      i++;
    }
  };
  walk(source);
  return { prose: tidyProse(prose), skeleton, structural, math, comments };
}

function braceBalance(text: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '\\') { i++; continue; }
    if (char === '%') {
      const newline = text.indexOf('\n', i);
      if (newline < 0) break;
      i = newline;
      continue;
    }
    if (char === '{') depth++;
    else if (char === '}') depth--;
  }
  return depth;
}

const STRUCTURAL_ENVS = new Set([
  'tabular', 'tabular*', 'tabularx', 'longtable', 'array', 'figure', 'figure*', 'table', 'table*',
  'equation', 'equation*', 'align', 'align*', 'gather', 'gather*', 'multline', 'multline*',
  'math', 'displaymath', 'verbatim', 'lstlisting', 'minted', 'tikzpicture', 'algorithm', 'algorithm*',
  'algorithmic', 'wrapfigure', 'subfigure',
]);

function splitLatexBlocks(source: string): string[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: string[] = [];
  let current = '';
  let envDepth = 0;
  let structuralEnv = false;
  const flush = () => {
    if (current.trim()) blocks.push(current.trim());
    current = '';
  };
  const count = (line: string, pattern: RegExp) => (line.match(pattern) ?? []).length;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const trimmed = line.trim();
    if (envDepth > 0) {
      current += line + '\n';
      envDepth += count(line, /\\begin\b/g) - count(line, /\\end\b/g);
      if (envDepth <= 0) { envDepth = 0; structuralEnv = false; flush(); }
      continue;
    }
    if (!trimmed) { flush(); continue; }
    const beginMatch = /^\\begin\s*\{([^}]+)\}/.exec(trimmed);
    if (beginMatch) {
      flush();
      structuralEnv = STRUCTURAL_ENVS.has(beginMatch[1]!.trim());
      if (!structuralEnv) {
        blocks.push(trimmed);
        continue;
      }
      current = line + '\n';
      envDepth = count(line, /\\begin\b/g) - count(line, /\\end\b/g);
      if (envDepth <= 0) { envDepth = 0; structuralEnv = false; flush(); }
      continue;
    }
    if (/^\\end\s*\{/.test(trimmed)) {
      flush();
      blocks.push(trimmed);
      continue;
    }
    const commandBlock = /^\\(?:part|chapter|section|subsection|subsubsection|paragraph|subparagraph|title|caption)\b/.test(trimmed)
      || /^\\(?:input|include|subfile|import|FloatBarrier|label|index|vspace|hspace|vskip|hskip|clearpage|newpage|centering|usepackage|documentclass|newcommand|renewcommand|providecommand|setlength|setCJK|bibliography|bibliographystyle|includegraphics|hypersetup|geometry|captionsetup)\b/.test(trimmed);
    if (commandBlock) {
      flush();
      let block = line;
      let balance = braceBalance(block);
      while (balance > 0 && index + 1 < lines.length) {
        index++;
        block += '\n' + lines[index]!;
        balance = braceBalance(block);
      }
      blocks.push(block.trim());
      continue;
    }
    current += line + '\n';
  }
  flush();
  return blocks;
}

export function sourceProseBlocks(source: string): ProseBlock[] {
  return splitLatexBlocks(source).map(text => {
    const scan = scanLatex(text);
    return { text, ...scan };
  });
}

function compareScans(before: LatexScan, after: LatexScan): SourceDiffReason | undefined {
  if (before.structural || after.structural) return 'structural';
  if (before.skeleton !== after.skeleton) {
    if (before.comments || after.comments) return 'comment';
    if (before.math || after.math) return 'formula';
    return 'command';
  }
  if (before.prose === after.prose) return 'layout';
  return undefined;
}

export function sourceDiffReason(
  card: Pick<HtmlChangeCard, 'before' | 'after'> & Partial<Pick<HtmlChangeCard, 'truncated' | 'wholeFile' | 'kind' | 'diffReason'>>,
): SourceDiffReason {
  if (card.diffReason) return card.diffReason;
  if (card.truncated) return 'truncated';
  if (card.kind && card.kind !== 'text') return 'binary';
  return compareScans(scanLatex(card.before), scanLatex(card.after)) ?? 'unlocated';
}

// Whether readable prose would hide part of this change: formatting or
// command edits, comments, formulas, a whole-file or non-text change, a
// whitespace-only reflow or a truncated excerpt all need the exact source
// beside the prose summary.
export function needsSourceDiff(
  before: string,
  after: string,
  options: { truncated?: boolean; wholeFile?: boolean; kind?: string } = {},
): boolean {
  if (options.truncated || options.wholeFile) return true;
  if (options.kind && options.kind !== 'text') return true;
  if (before === after) return false;
  return compareScans(scanLatex(before), scanLatex(after)) !== undefined;
}

// Exact source differences, preserving commands, braces, math and whitespace.
// Removed and added lines always end at a line boundary of their own, even
// when the excerpt has no trailing newline, so a preformatted diff never
// merges the old and new source onto one line.
export function rawDiffSegments(before: string, after: string): DiffSegment[] {
  if (before === after) return [];
  if (!before) return [{ text: after, added: true }];
  if (!after) return [{ text: before, removed: true }];
  const parts = diffLines(before, after);
  return parts.map((part, index) => {
    const changed = Boolean(part.added || part.removed);
    const last = index === parts.length - 1;
    const text = changed && !last && !part.value.endsWith('\n') ? part.value + '\n' : part.value;
    return { text, ...(part.added ? { added: true } : part.removed ? { removed: true } : {}) };
  });
}

// --- Where a change sits on the page -------------------------------------
export interface ChangeAnchor {
  file: string;
  lines: [number, number];
}

export interface ChangePlacement {
  host: number | null;
  position: 'after' | 'before';
  mark: boolean;
}

const overlaps = (a: [number, number], b: [number, number]) => a[0] <= b[1] && b[0] <= a[1];
// Source files may be anchored with or without the paper-root prefix.
const sameFile = (a: string, b: string) => a === b || a.endsWith('/' + b) || b.endsWith('/' + a);

// A deletion has no text on the working-tree side: its new line range is
// empty at the line where the removed text used to start. A block deletion
// (a whole paragraph, heading or row) belongs at the boundary where the
// removed passage sat and must not mark the following passage as changed;
// a deletion within one line still belongs to that line's passage.
export const isBlockDeletion = (card: Pick<HtmlChangeCard, 'before' | 'after' | 'lines'>) =>
  !card.after && card.lines[0] === card.lines[1] && /\r?\n/.test(card.before);

export function cardMarksAnchor(
  card: Pick<HtmlChangeCard, 'file' | 'before' | 'after' | 'lines'>,
  anchor: ChangeAnchor,
): boolean {
  if (!sameFile(card.file, anchor.file) || !overlaps(card.lines, anchor.lines)) return false;
  if (!card.after && card.lines[0] === card.lines[1]) {
    const pos = card.lines[0];
    // An inline deletion marks the passage it sits on; a block deletion only
    // marks a passage that spans across its position (e.g. a table row).
    return isBlockDeletion(card) ? anchor.lines[0] < pos || anchor.lines[1] > pos : true;
  }
  return true;
}

export function overlappingAnchorIndexes(
  card: Pick<HtmlChangeCard, 'file' | 'lines'>,
  anchors: ChangeAnchor[],
): number[] {
  return anchors.flatMap((anchor, index) => (
    sameFile(card.file, anchor.file) && overlaps(card.lines, anchor.lines) ? [index] : []
  ));
}

// The inline diff block's host: the passage a change belongs to, or for a
// block deletion the passage before (or after) the removed boundary, in
// document order. `null` means the page has no place for it (e.g. preamble).
export function changePlacement(
  card: Pick<HtmlChangeCard, 'file' | 'before' | 'after' | 'lines'> & { hostIndex?: number },
  anchors: ChangeAnchor[],
): ChangePlacement {
  if (card.hostIndex !== undefined && anchors[card.hostIndex]) {
    return { host: card.hostIndex, position: 'after', mark: true };
  }
  const same = anchors.flatMap((anchor, index) => (sameFile(card.file, anchor.file) ? [{ anchor, index }] : []));
  if (!card.after && card.lines[0] === card.lines[1]) {
    const pos = card.lines[0];
    const overlapping = same.filter(({ anchor }) => anchor.lines[0] <= pos && pos <= anchor.lines[1]);
    if (!isBlockDeletion(card)) {
      if (overlapping.length) return { host: overlapping[0].index, position: 'after', mark: true };
    } else {
      const container = overlapping
        .filter(({ anchor }) => anchor.lines[0] < pos || anchor.lines[1] > pos)
        .sort((a, b) => a.anchor.lines[1] - a.anchor.lines[0] - (b.anchor.lines[1] - b.anchor.lines[0]))[0];
      if (container) return { host: container.index, position: 'after', mark: true };
    }
    const previous = same
      .filter(({ anchor }) => anchor.lines[1] < pos)
      .sort((a, b) => b.anchor.lines[1] - a.anchor.lines[1])[0];
    if (previous) return { host: previous.index, position: 'after', mark: false };
    const next = same.find(({ anchor }) => anchor.lines[0] >= pos);
    return next ? { host: next.index, position: 'before', mark: false } : { host: null, position: 'after', mark: false };
  }
  const host = same.find(({ anchor }) => overlaps(card.lines, anchor.lines));
  return host ? { host: host.index, position: 'after', mark: true } : { host: null, position: 'after', mark: false };
}
