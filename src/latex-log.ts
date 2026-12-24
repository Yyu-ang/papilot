import type { BuildProblem } from './shared.ts';
import { LOG_WRAP, unwrapLog } from '../engine/src/core/tex-log.ts';

export { unwrapLog };
// A problem as read from the log: `input` is the file as TeX named it, relative
// to the directory TeX ran in.
export interface LogProblem extends Omit<BuildProblem, 'file' | 'page' | 'rect'> { input?: string; occurrence?: number }
// Overfull lines narrower than this are invisible in print.
export const OVERFULL_MIN_PT = 1;

const looksLikeFile = (name: string) => /^(?:\.{1,2}\/|\/|[A-Za-z]:[\\/])/.test(name) || /\.[A-Za-z][\w-]*$/.test(name);
const IGNORED = [
  /^There (?:were|was) (?:undefined|multiply)/, /^Rerun to get/, /Label\(s\) may have changed/, /^Please (?:\(re\))?run/i,
  /^Writing or overwriting file/, /^File [`'][^']+' already exists on the system/, /^Unused global option/,
];
// The source context TeX prints after an error or a pdfTeX warning: a line
// starting "<to be read again> " or "l.12 " quotes the source up to where TeX
// stopped, cut on the left, so its parentheses may be unmatched. The indented
// line below it continues the source and then TeX's own output, which can
// close and open files, so that one is read as usual.
const CONTEXT = /^(?:<[a-z*][a-z ]*>|l\.\d+) /;

// TeX reports which file it is reading with "(name" and ")" around everything
// that file prints. Only a "(" followed by a file that exists opens a file, so
// parentheses in messages and wrapped text keep the stack balanced but never
// change the current file. `opened` collects every file TeX read.
export function parseLatexLog(text: string | Uint8Array, isFile?: (name: string) => boolean, opened?: Set<string>, encoding?: () => string): LogProblem[] {
  const checkFile = isFile ?? (() => true);
  // pdfTeX prints a name with spaces unquoted, so the longest run of the line
  // that names an existing file wins.
  const fileAt = (rest: string): [string, number] | null => {
    const quoted = /^"([^"]+)"/.exec(rest);
    if (quoted) return checkFile(quoted[1]) ? [quoted[1], quoted[0].length] : null;
    const run = /^[^()[\]{}<>"]*/.exec(rest.slice(0, 512))![0];
    if (!run || /^\s/.test(run)) return null;
    const cuts = [run.length];
    for (let at = run.lastIndexOf(' '); at > 0; at = run.lastIndexOf(' ', at - 1)) cuts.push(at);
    for (const cut of cuts) {
      const name = run.slice(0, cut).trimEnd();
      if (name && looksLikeFile(name) && checkFile(name)) return [name, name.length];
    }
    return null;
  };
  const matchLogFile = isFile ? (line: string) => {
    let matched = 0, unresolved = 0;
    const located = /^(.+?):(\d+): /.exec(line);
    if (located && looksLikeFile(located[1])) {
      if (checkFile(located[1])) matched++;
      else if (/[^\x00-\x7f]/.test(located[1])) unresolved++;
    }
    for (let j = line.indexOf('('); j >= 0; j = line.indexOf('(', j + 1)) {
      const rest = line.slice(j + 1), found = fileAt(rest);
      if (found) { matched++; j += found[1]; continue; }
      const raw = (/^"([^"]+)"/.exec(rest)?.[1] ?? /^[^()[\]{}<>"]*/.exec(rest.slice(0, 512))?.[0] ?? '').trimEnd();
      if (raw && /[^\x00-\x7f]/.test(raw) && (looksLikeFile(raw) || /\.[A-Za-z][\w-]*\b/.test(raw))) unresolved++;
    }
    return { matched, unresolved };
  } : undefined;
  const lines = unwrapLog(text, { encoding, match: matchLogFile }), stack: (string | null)[] = [], found: LogProblem[] = [], seen = new Set<string>(), occurrences = new Map<string, number>();
  const current = () => { for (let i = stack.length - 1; i >= 0; i--) if (stack[i]) return stack[i]!; return undefined; };
  const add = (problem: LogProblem) => {
    // Keep the position among all marks on the line, before repeated keys
    // collapse into one row. In a,a,b, b is still the third printed mark.
    if (problem.kind === 'reference' || problem.kind === 'citation') {
      const line = JSON.stringify([problem.input, problem.line, problem.kind]);
      problem.occurrence = occurrences.get(line) || 0;
      occurrences.set(line, problem.occurrence + 1);
    }
    const id = JSON.stringify([problem.kind, problem.key, problem.input, problem.line, problem.end, problem.message]);
    if (!seen.has(id)) { seen.add(id); found.push(problem); }
  };
  const scan = (line: string) => {
    for (let j = 0; j < line.length; j++) {
      if (line[j] === ')') { stack.pop(); continue; }
      if (line[j] !== '(') continue;
      const file = fileAt(line.slice(j + 1));
      if (file) { stack.push(file[0]); opened?.add(file[0]); j += file[1]; } else stack.push(null);
    }
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // file:line: message (from -file-line-error) or "! message". The file may
    // be one TeX generated, such as the .bbl, which a failed build has removed.
    const located = /^(.+?):(\d+): (.*)$/.exec(line);
    const errorFile = located && (located[1] === current() || looksLikeFile(located[1])) ? located : null;
    if (errorFile || line.startsWith('! ')) {
      let message = errorFile ? errorFile[3] : line.slice(2), last = line, end = i + 1;
      for (; end < lines.length && end < i + 20; end++) {
        const next = lines[end];
        if (!next.trim() || next.startsWith('! ') || /^(?:See |Type |l\.\d+ |\s*\.\.\.|\s*<)/.test(next) || /^(.+?):(\d+): /.test(next)) break;
        message += (last.length >= LOG_WRAP ? '' : ' ') + next; last = next;
      }
      let context = -1;
      for (let k = end; k < Math.min(lines.length, end + 12); k++) if (/^l\.\d+ /.test(lines[k])) { context = k; break; }
      message = message.replace(/\s+/g, ' ').trim();
      if (!/==> Fatal error occurred|^Emergency stop/.test(message)) {
        const missing = /File [`']([^']+)' not found/.exec(message);
        add({
          kind: missing ? 'missing-file' : 'error', severity: 'error', message, key: missing?.[1],
          input: errorFile ? errorFile[1] : current(), line: errorFile ? Number(errorFile[2]) : context >= 0 ? Number(/^l\.(\d+)/.exec(lines[context])![1]) : undefined,
        });
      }
      // Help text and the quoted source are TeX's commentary, not file events.
      i = context >= 0 ? context : end - 1;
      continue;
    }
    if (CONTEXT.test(line)) continue;
    const warning = /^(LaTeX|Package|Class|Module)(?: (\S+))? Warning: (.*)$|^(pdfTeX) warning(?: \([^)]*\))?: (.*)$/i.exec(line);
    if (warning) {
      const owner = warning[2] || '', isLatex = warning[1] === 'LaTeX';
      let message = warning[3] ?? warning[5], end = i + 1;
      // Continuation lines start with "(package)" or, for LaTeX, an indent.
      for (; end < lines.length; end++) {
        const next = lines[end], prefix = owner ? `(${owner})` : '';
        if (prefix && next.startsWith(prefix)) message += ' ' + next.slice(prefix.length).trim();
        else if (isLatex && !owner && /^\s{4,}\S/.test(next)) message += ' ' + next.trim();
        else break;
      }
      i = end - 1;
      message = message.replace(/\s+/g, ' ').trim();
      if (owner === 'Font' || IGNORED.some(pattern => pattern.test(message))) continue;
      const inputLine = /on input line (\d+)/.exec(message), at = inputLine ? Number(inputLine[1]) : undefined;
      const reference = /^Reference [`']([^']+)' on page \S+ undefined/.exec(message);
      const citation = /Citation [`']([^']+)'(?: on page \S+)? undefined/.exec(message);
      const label = /^Label [`']([^']+)' multiply defined/.exec(message);
      if (reference) add({ kind: 'reference', severity: 'warning', message, key: reference[1], input: current(), line: at });
      else if (citation) add({ kind: 'citation', severity: 'warning', message, key: citation[1], input: current(), line: at });
      // cleveref repeats every label as `name@cref`; the user's label is reported already.
      else if (label) { if (!label[1].includes('@')) add({ kind: 'label', severity: 'warning', message, key: label[1] }); }
      else add({ kind: 'other', severity: 'minor', message: `${owner && !isLatex ? owner + ': ' : ''}${message}`, input: current(), line: at });
      continue;
    }
    const box = /^(Overfull|Underfull) \\([hv])box \((?:badness \d+|([\d.]+)pt too (?:wide|high))\)(?: (?:in paragraph|in alignment|detected) at lines? (\d+)(?:--(\d+))?)?/.exec(line);
    if (box) {
      const amount = Number(box[3]);
      if (box[1] === 'Overfull' && amount >= OVERFULL_MIN_PT && box[4]) {
        const start = Number(box[4]), stop = box[5] ? Number(box[5]) : start;
        add({ kind: 'overfull', severity: 'minor', message: line.trim(), amount: Math.round(amount * 10) / 10, input: current(), line: start, end: stop > start ? stop : undefined });
      }
      // The box's contents follow until a blank line; their text has stray parentheses.
      while (i + 1 < lines.length && lines[i + 1].trim()) i++;
      continue;
    }
    const glyph = /^Missing character: There is no (.+?) in font (.+?)!/.exec(line);
    if (glyph) { add({ kind: 'glyph', severity: 'warning', message: line.trim(), key: glyph[1], input: current() }); continue; }
    scan(line);
  }
  // A remark repeated for many objects, such as pdfTeX's duplicate link
  // targets for every equation, is listed once with how often it occurred.
  const remarks = new Map<string, LogProblem>();
  return found.filter(problem => {
    if (problem.kind !== 'other') return true;
    const shape = problem.message.replace(/\{[^{}]*\}/g, '{}').replace(/[`'][^`']*'/g, "''").replace(/\d+/g, '#');
    const first = remarks.get(shape);
    if (!first) { remarks.set(shape, problem); return true; }
    first.count = (first.count || 1) + 1;
    return false;
  });
}

// Errors first, then the paper's order: page, then position on the page.
export function sortProblems(problems: BuildProblem[]) {
  const rank = { error: 0, warning: 1, minor: 2 };
  return [...problems].sort((a, b) => rank[a.severity] - rank[b.severity]
    || (a.page ?? Infinity) - (b.page ?? Infinity) || (a.rect?.[1] ?? 0) - (b.rect?.[1] ?? 0)
    || (a.file || '').localeCompare(b.file || '') || (a.line ?? 0) - (b.line ?? 0));
}
