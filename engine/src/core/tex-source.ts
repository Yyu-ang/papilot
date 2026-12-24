import path from "node:path";

// A closing bracket inside a braced option value does not end the options.
function optionsEnd(text: string, start: number): number {
  let depth = 0;
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "%") {
      const newline = text.indexOf("\n", i);
      if (newline < 0) return -1;
      i = newline;
    } else if (text[i] === "{") depth++;
    else if (text[i] === "}") depth--;
    else if (text[i] === "]" && depth === 0) return i + 1;
  }
  return -1;
}

// Hide comments and literal examples while retaining source offsets and lines.
// The remaining text is for structural discovery, never for compiling TeX.
export function structuralSource(text: string): string {
  const chars = text.split("");
  const hide = (start: number, end: number) => {
    for (let i = start; i < end; i++)
      if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = " ";
  };
  for (let i = 0; i < text.length;) {
    if (text[i] === "%") {
      const end = text.indexOf("\n", i);
      hide(i, end < 0 ? text.length : end);
      i = end < 0 ? text.length : end;
      continue;
    }
    if (text[i] !== "\\") {
      i++;
      continue;
    }
    const command = /^\\([A-Za-z@]+|[^\r\n])/.exec(text.slice(i));
    if (!command) {
      i++;
      continue;
    }
    if (command[1].length === 1 && !/[A-Za-z@]/.test(command[1])) {
      hide(i, i + command[0].length);
      i += command[0].length;
      continue;
    }
    const environment =
      /^\\begin\s*\{(verbatim\*?|Verbatim\*?|BVerbatim\*?|LVerbatim\*?|lstlisting|minted|comment)\}/.exec(
        text.slice(i),
      );
    if (environment) {
      const ending = new RegExp(
        "\\\\end\\s*\\{" + environment[1].replace("*", "\\*") + "\\}",
        "g",
      );
      ending.lastIndex = i + environment[0].length;
      const match = ending.exec(text),
        end = match ? ending.lastIndex : text.length;
      hide(i, end);
      i = end;
      continue;
    }
    if (["verb", "Verb", "lstinline"].includes(command[1])) {
      let at = i + command[0].length;
      if (text[at] === "*") at++;
      if (command[1] !== "verb") {
        while (at < text.length && /\s/.test(text[at])) at++;
        if (text[at] === "[") {
          const end = optionsEnd(text, at);
          if (end >= 0) at = end;
        }
        while (at < text.length && /\s/.test(text[at])) at++;
      }
      const delimiter = text[at];
      if (delimiter && !/\s/.test(delimiter)) {
        // Only lstinline has a braced form. verb and Verb close with the
        // same delimiter they opened with, including an opening brace.
        const closing =
            command[1] === "lstinline" && delimiter === "{" ? "}" : delimiter,
          close = text.indexOf(closing, at + 1),
          newline = text.indexOf("\n", at + 1);
        const end =
          close >= 0 && (newline < 0 || close < newline)
            ? close + 1
            : newline < 0
              ? text.length
              : newline;
        hide(i, end);
        i = end;
        continue;
      }
    }
    i += command[0].length;
  }
  return chars.join("");
}

export const IMPORT_COMMAND = /\\import\s*\*?\s*\{(?<directory>[^{}]*)\}\s*\{(?<imported>[^{}]+)\}/;
const INPUT_COMMAND = new RegExp(String.raw`\\(?<command>input|include|subfile)\s*\{(?<file>[^}]+)\}|${IMPORT_COMMAND.source}`, "g");

type ReadSource = (file: string) => string | null | undefined;
interface SourceInput {
  file: string;
  importDirs: readonly string[];
}

export const sourceInputKey = (file: string, importDirs: readonly string[]) => JSON.stringify([file, ...importDirs]);

export function resolveSourceInput(
  read: ReadSource,
  main: string,
  value: string,
  directory: string | undefined,
  importDirs: readonly string[],
): SourceInput | null {
  value = value.trim();
  directory = directory?.trim();
  const invalid = (part: string) => /[\\#]/.test(part) || path.posix.isAbsolute(part);
  if (!value || invalid(value) || (directory !== undefined && invalid(directory))) return null;
  const base = path.posix.dirname(main),
    locate = (dir: string) => {
      const file = path.posix.join(dir, value);
      if (file === ".." || file.startsWith("../")) return null;
      return path.posix.extname(file) ? file : file + ".tex";
    };
  if (directory !== undefined) {
    const dir = path.posix.join(base, directory, "."), file = locate(dir);
    return file ? { file, importDirs: [dir, ...importDirs.filter((previous) => previous !== dir)] } : null;
  }
  // An import adds its directory to LaTeX's input path for the whole call.
  // A regular input inherits that path, even if the file is found at the root.
  for (const dir of importDirs) {
    const file = locate(dir);
    if (file && read(file) != null) return { file, importDirs };
  }
  const file = locate(base);
  return file ? { file, importDirs } : null;
}

export function sourceInputs(source: string, main: string, read: ReadSource, importDirs: readonly string[] = []) {
  const result: (SourceInput & { line: number })[] = [];
  for (const match of source.matchAll(INPUT_COMMAND)) {
    const { file: input, imported, directory } = match.groups!;
    const target = resolveSourceInput(read, main, input ?? imported, directory, importDirs);
    if (!target) continue;
    result.push({
      ...target,
      line: source.slice(0, match.index).split("\n").length,
    });
  }
  return result;
}

const DOC_BOUNDARY = /\\(?<doc>begin|end)\s*\{document\}/;

// Body membership is independent of the optional section outline. Inputs may
// occur after text, several times on one line, inside a frame command, or
// before \begin{document} (such as a wrapper entry file that \input's the real
// master document).
export function bodyFiles(
  read: ReadSource,
  main: string,
): string[] {
  const files = new Set<string>(),
    seenPreamble = new Set<string>(),
    seenBody = new Set<string>();
  let documentDepth = 0,
    ended = false;
  const walk = (file: string, importDirs: readonly string[] = []) => {
    if (ended) return;
    const key = sourceInputKey(file, importDirs);
    const seen = documentDepth > 0 ? seenBody : seenPreamble;
    if (seen.has(key)) return;
    seen.add(key);
    const text = read(file);
    if (text == null) return;
    if (documentDepth > 0) files.add(file);
    const source = structuralSource(text);
    const pattern = new RegExp(`${DOC_BOUNDARY.source}|${INPUT_COMMAND.source}`, "g");
    for (const match of source.matchAll(pattern)) {
      if (ended) return;
      const { doc, file: input, imported, directory } = match.groups!;
      if (doc === "begin") {
        documentDepth++;
        if (documentDepth === 1) {
          seenBody.add(key);
          files.add(file);
        }
        continue;
      }
      if (doc === "end") {
        if (documentDepth > 0) {
          documentDepth--;
          if (documentDepth === 0) {
            ended = true;
            return;
          }
        }
        continue;
      }
      const child = resolveSourceInput(read, main, input ?? imported, directory, importDirs);
      if (child) {
        walk(child.file, child.importDirs);
        if (documentDepth > 0 && !ended) {
          seenBody.add(key);
          files.add(file);
        }
      }
    }
  };
  walk(main);
  return [...files].sort();
}

/** The document body in reading order, with its forced page breaks: text
 *  before a forced break never shares a page with text after it. */
export interface ReadingOrder {
  /** The files the body reads. */
  files: Set<string>;
  /** Where a line (counted from 0) of a body file comes in reading order, or
   *  null when that is unknown: a file read more than once, or a line that
   *  also reads another file. */
  at(file: string, line: number): number | null;
  /** Whether a forced page break lies strictly between two positions. */
  broken(from: number, to: number): boolean;
}

const ONE_COLUMN =
  /\\documentclass\s*(?:\[[^\]]*\])?\s*\{\s*(?:article|report|book|memoir|scrartcl|scrreprt|scrbook|amsart|amsbook)\s*\}/;

export function readingOrder(
  read: ReadSource,
  main: string,
): ReadingOrder {
  const lines = new Map<string, Map<number, number>>(),
    unclear = new Map<string, Set<number>>(),
    repeated = new Set<string>(),
    preambleFiles = new Set<string>(),
    seenPreamble = new Set<string>(),
    seenBody = new Set<string>(),
    breaks: number[] = [];
  let position = 0,
    documentDepth = 0,
    ended = false,
    // titlesec and KOMA-Script can turn chapters into run-in headings, and
    // \newpage only ends a column in two-column layouts.
    chapters = true,
    oneColumnClass = false,
    multiColumn = false;
  const notePreamble = (chunk: string) => {
    if (/\\(?:titleclass|RedeclareSectionCommands?)(?![A-Za-z@])/.test(chunk)) chapters = false;
    if (ONE_COLUMN.test(chunk)) oneColumnClass = true;
    if (/twocolumn|multicol/.test(chunk)) multiColumn = true;
  };
  const walk = (file: string, importDirs: readonly string[] = []) => {
    if (ended) return;
    if (documentDepth > 0 && lines.has(file)) repeated.add(file);
    const key = sourceInputKey(file, importDirs);
    const seen = documentDepth > 0 ? seenBody : seenPreamble;
    if (seen.has(key)) return;
    seen.add(key);
    const text = read(file);
    if (text == null) return;
    const source = structuralSource(text);
    const enteredInPreamble = documentDepth === 0;
    let own: Map<number, number> | null = null,
      odd: Set<number> | null = null;
    let line = 0,
      offset = 0,
      cursor = 0;
    const lineAt = (index: number) => {
      for (; offset < index; offset++) if (source[offset] === "\n") line++;
      return line;
    };
    const enterBody = (atOffset: number) => {
      seenBody.add(key);
      if (lines.has(file) || preambleFiles.has(file)) {
        repeated.add(file);
        own = lines.get(file) ?? new Map<number, number>();
        odd = unclear.get(file) ?? new Set<number>();
        lines.set(file, own);
        unclear.set(file, odd);
      } else {
        own = new Map<number, number>();
        odd = new Set<number>();
        lines.set(file, own);
        unclear.set(file, odd);
      }
      if (/twocolumn|multicol/.test(source.slice(atOffset))) multiColumn = true;
      cursor = lineAt(atOffset);
    };
    const take = (last: number) => {
      if (!own) return;
      for (; cursor <= last; cursor++) own.set(cursor, position++);
    };
    if (documentDepth > 0) enterBody(0);
    const pageBreak = /\\(?<break>chapter|clearpage|cleardoublepage|newpage)(?![A-Za-z@])/;
    const pattern = new RegExp(`${DOC_BOUNDARY.source}|${INPUT_COMMAND.source}|${pageBreak.source}`, "g");
    let preambleFrom = 0;
    for (const match of source.matchAll(pattern)) {
      if (ended) break;
      const { doc, command, file: input, imported, directory, break: forced } = match.groups!;
      if (doc === "begin") {
        documentDepth++;
        if (documentDepth === 1) {
          notePreamble(source.slice(preambleFrom, match.index));
          enterBody(match.index + match[0].length);
        }
        continue;
      }
      if (doc === "end") {
        if (documentDepth > 0) {
          documentDepth--;
          if (documentDepth === 0) {
            take(lineAt(match.index));
            ended = true;
            return;
          }
        }
        continue;
      }
      if (documentDepth === 0) {
        if (forced) continue;
        notePreamble(source.slice(preambleFrom, match.index));
        preambleFrom = match.index + match[0].length;
        const child = resolveSourceInput(read, main, input ?? imported, directory, importDirs);
        if (child) {
          const inputStart = lineAt(match.index);
          walk(child.file, child.importDirs);
          if (documentDepth > 0 && !ended) {
            enterBody(match.index + match[0].length);
            for (let l = inputStart; l <= cursor; l++) odd!.add(l);
          }
        }
        continue;
      }
      const at = lineAt(match.index);
      take(at);
      if (!forced) {
        // Text before and after an input on its line reads around the file.
        odd!.add(at);
        const child = resolveSourceInput(read, main, input ?? imported, directory, importDirs),
          include = command === "include";
        if (include) breaks.push(position++);
        if (child) walk(child.file, child.importDirs);
        if (include) breaks.push(position++);
      } else if (forced === "chapter" ? chapters : forced === "newpage" ? (oneColumnClass && !multiColumn) : true)
        breaks.push(own!.get(at)!);
    }
    if (documentDepth === 0) {
      notePreamble(source.slice(preambleFrom));
      if (enteredInPreamble) preambleFiles.add(file);
    } else if (!ended) take(lineAt(source.length));
  };
  walk(main);
  return {
    files: new Set(lines.keys()),
    at: (file, line) =>
      repeated.has(file) || unclear.get(file)?.has(line) ? null : (lines.get(file)?.get(line) ?? null),
    broken: (from, to) => breaks.some((at) => from < at && at < to),
  };
}
