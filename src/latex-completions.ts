import type { SourceCompletionLabel, SourceCompletionMacro } from './shared.ts';

// Shared lightweight LaTeX/Typst completion helpers used by both the server
// project scanner and the browser CodeMirror completion source.

export type CompletionMode = 'latex' | 'typst' | 'none';

const LATEX_EXTENSIONS = new Set(['.tex', '.ltx', '.sty', '.cls', '.dtx', '.ins', '.tikz', '.pgf']);
const TYPST_EXTENSIONS = new Set(['.typ']);

/** Determines which completion mode applies to a repository file path. */
export function completionModeFor(file: string | undefined): CompletionMode {
  if (!file) return 'latex';
  const dot = file.lastIndexOf('.');
  if (dot < 0) return 'latex';
  const ext = file.slice(dot).toLowerCase();
  if (TYPST_EXTENSIONS.has(ext)) return 'typst';
  if (LATEX_EXTENSIONS.has(ext)) return 'latex';
  return 'none';
}

/** Returns true when the backslash at `backslashIndex` begins a real TeX command
 *  (preceded by an even number of backslashes, so `\\cmd` is a line break +
 *  literal text while `\\\cmd` is a line break followed by `\cmd`). */
export function isUnescapedBackslash(text: string, backslashIndex: number): boolean {
  if (backslashIndex < 0 || text[backslashIndex] !== '\\') return false;
  let slashes = 0;
  for (let i = backslashIndex - 1; i >= 0 && text[i] === '\\'; i--) slashes++;
  return slashes % 2 === 0;
}

/** Strips TeX line comments (`%...`) while keeping line count and offsets intact. */
export function stripTexComments(text: string): string {
  return text.replace(/(^|[^\\])((?:\\\\)*)%[^\r\n]*/g, (match, before: string, slashes: string) =>
    before + slashes + ' '.repeat(match.length - before.length - slashes.length));
}

/** Extracts `\label{...}` declarations with 1-based line numbers from TeX source. */
export function extractTexLabels(
  text: string,
  file = '',
  startLine = 1,
  clean = stripTexComments(text),
): SourceCompletionLabel[] {
  const labels: SourceCompletionLabel[] = [];
  const seen = new Set<string>();
  const lines = clean.split(/\r?\n/);
  const pattern = /\\label\s*\{([^{}\r\n]+)\}/g;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    pattern.lastIndex = 0;
    for (let match; (match = pattern.exec(line)); ) {
      if (!isUnescapedBackslash(line, match.index)) continue;
      const label = match[1].trim();
      if (!label || seen.has(label)) continue;
      seen.add(label);
      labels.push({ label, file, line: startLine + index });
    }
  }
  return labels;
}

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineNumberAt(lineStarts: number[], offset: number, startLine: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return startLine + lo;
}

/** Extracts custom macro definitions (`\newcommand`, `\renewcommand`, `\providecommand`,
 *  `\DeclareMathOperator`, `\def`) with 1-based line numbers from TeX/sty source,
 *  skipping internal `@` macros. */
export function extractTexMacros(
  text: string,
  file?: string,
  startLine = 1,
  clean = stripTexComments(text),
): SourceCompletionMacro[] {
  const macros: SourceCompletionMacro[] = [];
  const seen = new Set<string>();
  let lineStarts: number[] | undefined;
  const add = (name: string, args: number | undefined, offset: number) => {
    if (!name || name.includes('@') || seen.has(name)) return;
    seen.add(name);
    lineStarts ??= buildLineStarts(clean);
    const line = lineNumberAt(lineStarts, offset, startLine);
    macros.push({
      name,
      ...(args && args > 0 ? { args } : {}),
      ...(file ? { file } : {}),
      line,
    });
  };

  const newcommand = /\\(?:(?:re)?new|provide)command\*?\s*(?:\{\s*(\\[A-Za-z@]+)\s*\}|(\\[A-Za-z@]+))\s*(?:\[\s*(\d+)\s*\])?/g;
  for (let match; (match = newcommand.exec(clean)); ) {
    if (!isUnescapedBackslash(clean, match.index)) continue;
    const name = match[1] || match[2];
    const args = match[3] ? Number.parseInt(match[3], 10) : 0;
    add(name, Number.isFinite(args) ? args : 0, match.index);
  }

  const mathOp = /\\DeclareMathOperator\*?\s*\{\s*(\\[A-Za-z@]+)\s*\}/g;
  for (let match; (match = mathOp.exec(clean)); ) {
    if (!isUnescapedBackslash(clean, match.index)) continue;
    add(match[1], 0, match.index);
  }

  const defPattern = /\\(?:[gex])?def\s*(\\[A-Za-z@]+)\s*((?:#\d)*)/g;
  for (let match; (match = defPattern.exec(clean)); ) {
    if (!isUnescapedBackslash(clean, match.index)) continue;
    const params = match[2] ? match[2].match(/#\d/g)?.length ?? 0 : 0;
    add(match[1], params, match.index);
  }

  return macros;
}
