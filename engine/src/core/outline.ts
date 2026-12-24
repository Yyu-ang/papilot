import { createHash } from "node:crypto";
import { formatOf } from "./config.ts";
import {
  TYPST_LABEL_RE,
  insideSpan,
  resolveTypstTarget,
  splitTypstArgs,
  typstBalanced,
  typstIncludeMatches,
  typstLocalImports,
  typstMathSpans,
  typstScan,
  typstSource,
} from "./markup.ts";
import { resolveSourceInput, sourceInputs, structuralSource } from "./tex-source.ts";
import type { Heading, Ranges, SectionRef, Span } from "../types.ts";
const LEVELS: Record<string, number> = {
  part: 0,
  chapter: 1,
  addchap: 1,
  section: 2,
  subsection: 3,
  subsubsection: 4,
};
const COMMAND =
  /^\s*\\(part|chapter|addchap|section|subsection|subsubsection|input|include|subfile|import|appendix|mainmatter|frontmatter|backmatter)\b(\*)?/;
export const stripComments = (text: string) =>
  text.replace(/(?<!\\)%[^\n]*/g, "");
export function sourceLines(text: string) {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}
export function argument(
  text: string,
  position: number,
): [string | null, number] {
  while (/\s/.test(text[position] ?? "") && position < text.length) position++;
  if (text[position] === "[") {
    const end = text.indexOf("]", position);
    return end < 0 ? [null, position] : argument(text, end + 1);
  }
  if (text[position] !== "{") return [null, position];
  let depth = 1;
  const begin = ++position;
  for (; position < text.length; position++) {
    if (text[position] === "\\") {
      position++;
      continue;
    }
    if (text[position] === "{") depth++;
    else if (text[position] === "}" && --depth === 0)
      return [text.slice(begin, position), position + 1];
  }
  return [null, position];
}
export function plainTitle(value: string) {
  return value
    .replace(/\\(?:linebreak|newline)\b(?:\[[^\]]*\])?/g, " ")
    .replace(/\\texorpdfstring\{([^{}]*)\}\{([^{}]*)\}/g, "$2")
    .replace(/\\[A-Za-z@]+\*?(?:\[[^\]]*\])?\{([^{}]*)\}/g, "$1")
    .replace(/[{}]/g, "")
    .replaceAll("~", " ")
    .replace(/\s+/g, " ")
    .trim();
}
export function compactRanges(points: Record<string, Set<number>>): Ranges {
  return Object.fromEntries(
    Object.entries(points).map(([file, lines]) => {
      const spans: Span[] = [];
      for (const line of [...lines].sort((a, b) => a - b)) {
        const last = spans.at(-1);
        if (last && line <= last[1] + 1) last[1] = line;
        else spans.push([line, line]);
      }
      return [file, spans];
    }),
  );
}

export function plainTypstTitle(value: string) {
  return value
    .replace(TYPST_LABEL_RE, "")
    .replace(/#(?:emph|strong|underline|strike|smallcaps|highlight|sub|super|text)\b(?:\([^)]*\))?\[([^\]]*)\]/g, "$1")
    .replace(/\*([^*\n]+)\*/g, "$1")
    .replace(/(?<![A-Za-z0-9])_([^_\n]+)_(?![A-Za-z0-9])/g, "$1")
    .replace(/\\([*_$#@<>\\~])/g, "$1")
    .replaceAll("~", " ")
    .replace(/\s+/g, " ")
    .trim();
}

const MAX_TYPST_DEPTH = 10;
const TYPST_KIND = (depth: number) =>
  depth === 1 ? "section" : depth === 2 ? "subsection" : depth === 3 ? "subsubsection" : "heading";

function clampTypstDepth(raw: number) {
  if (!Number.isFinite(raw)) return MAX_TYPST_DEPTH;
  return Math.min(MAX_TYPST_DEPTH, Math.max(1, Math.trunc(raw)));
}

function headingNumberingArg(args: string): boolean | null {
  for (const part of splitTypstArgs(args)) {
    const m = /^\s*numbering\s*:\s*([\s\S]*)$/.exec(part);
    if (!m) continue;
    const val = m[1].trim();
    return /^none\b/.test(val) ? false : Boolean(val);
  }
  return null;
}

function scanSetHeadingNumbering(source: string): boolean | null {
  let state: boolean | null = null;
  for (const m of source.matchAll(/(?<![A-Za-z0-9_.-])#?set\s+heading\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const close = typstBalanced(source, open, "(", ")");
    if (close < 0) continue;
    const rule = headingNumberingArg(source.slice(open + 1, close));
    if (rule !== null) state = rule;
  }
  return state;
}

function parseTypstHeadingCall(joined: string, start: number) {
  let at = start;
  while (at < joined.length && /[ \t]/.test(joined[at])) at++;
  let depth = 1;
  let numbered: boolean | null = null;
  let outlined = true;
  let title: string | null = null;
  if (joined[at] === "(") {
    const close = typstBalanced(joined, at, "(", ")");
    if (close < 0) return null;
    const args = joined.slice(at + 1, close);
    for (const part of splitTypstArgs(args)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const named = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*([\s\S]*)$/.exec(trimmed);
      if (named) {
        const k = named[1], v = named[2].trim();
        if (k === "level" && /^\d+$/.test(v)) depth = clampTypstDepth(Number(v));
        else if (k === "numbering") numbered = /^none\b/.test(v) ? false : Boolean(v);
        else if (k === "outlined" && /^false\b/.test(v)) outlined = false;
        continue;
      }
      if (trimmed.startsWith("[") && trimmed.endsWith("]")) title = trimmed.slice(1, -1);
      else if (trimmed.startsWith('"') && trimmed.endsWith('"')) title = trimmed.slice(1, -1);
    }
    at = close + 1;
    while (at < joined.length && /[ \t]/.test(joined[at])) at++;
  }
  if (joined[at] === "[") {
    const close = typstBalanced(joined, at, "[", "]");
    if (close < 0) return null;
    title = joined.slice(at + 1, close);
    at = close + 1;
  }
  if (title === null) return null;
  return { depth, numbered, outlined, title, end: at };
}

function typstFunctionNumbering(code: string, name: string): boolean | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(?<![A-Za-z0-9_.-])#?let\\s+${escaped}\\s*\\(`, "g");
  for (const m of code.matchAll(pattern)) {
    const open = m.index + m[0].length - 1;
    const close = typstBalanced(code, open, "(", ")");
    if (close < 0) continue;
    let at = close + 1;
    while (at < code.length && /\s/.test(code[at])) at++;
    if (code[at] !== "=") continue;
    at++;
    while (at < code.length && /\s/.test(code[at])) at++;
    if (code[at] === "{") {
      let depth = 1, end = at + 1;
      for (; end < code.length && depth > 0; end++) {
        if (code[end] === '"') {
          end++;
          while (end < code.length && code[end] !== '"') { if (code[end] === "\\") end++; end++; }
          continue;
        }
        if (code[end] === "{") depth++;
        else if (code[end] === "}") depth--;
      }
      const rule = scanSetHeadingNumbering(code.slice(at + 1, end - 1));
      if (rule !== null) return rule;
    } else if (code[at] === "[") {
      const end = typstBalanced(code, at, "[", "]");
      if (end > at) {
        const rule = scanSetHeadingNumbering(code.slice(at + 1, end));
        if (rule !== null) return rule;
      }
    }
  }
  return null;
}

function buildTypstOutline(
  read: (file: string) => string | null | undefined,
  main: string,
  sourceDir?: string,
) {
  type Draft = Omit<Heading, "number" | "ranges" | "files"> & {
    points: Record<string, Set<number>>;
    counters: number[] | null;
  };
  const nodes: Draft[] = [],
    stack: Draft[] = [],
    warnings: string[] = [],
    used = new Set<string>();
  const counters = new Array<number>(MAX_TYPST_DEPTH + 2).fill(0);
  // Typst headings are unnumbered by default unless `#set heading(numbering: ...)`
  // or an applied `#show: template` rule enables numbering in the current scope.
  let numberingEnabled = false;
  const importedFilesOf = (fromFile: string, text: string) => {
    const result: string[] = [];
    const seen = new Set<string>();
    const collect = (file: string, body: string) => {
      for (const target of typstLocalImports(body)) {
        const resolved = resolveTypstTarget(read, file, target, main, sourceDir);
        if (!resolved || seen.has(resolved)) continue;
        seen.add(resolved);
        result.push(resolved);
        const child = read(resolved);
        if (child != null) collect(resolved, child);
      }
    };
    collect(fromFile, text);
    return result;
  };
  const record = (file: string, line: number) => {
    for (const node of stack) (node.points[file] ??= new Set()).add(line);
  };
  const walk = (file: string, active: string[] = []) => {
    if (active.includes(file)) {
      warnings.push("Circular input: " + file);
      return;
    }
    const text = read(file);
    if (text == null) {
      warnings.push("Input not found: " + file);
      return;
    }
    const localImports = importedFilesOf(file, text);
    const scan = typstScan(text);
    const { source: cleaned, codeStrings, codeRegions, letRegions } = scan,
      mathSpans = typstMathSpans(cleaned, codeStrings),
      lines = sourceLines(cleaned),
      lineStarts: number[] = [];
    for (let pos = 0, k = 0; k < lines.length; k++) {
      lineStarts.push(pos);
      pos += lines[k].length + 1;
    }
    const isInactive = (offset: number) =>
      Boolean(insideSpan(codeStrings, offset) || insideSpan(letRegions, offset));
    const includeByLine = new Map<number, string[]>();
    const rawIncludes = typstIncludeMatches(text, scan);
    if (rawIncludes.length) {
      let lineNo = 0, cursor = 0;
      for (const match of rawIncludes) {
        for (let k = cursor; k < match.index; k++) if (text[k] === "\n") lineNo++;
        cursor = match.index;
        if (isInactive(match.index)) continue;
        const list = includeByLine.get(lineNo);
        if (list) list.push(match.target);
        else includeByLine.set(lineNo, [match.target]);
      }
    }
    const first = lines.findIndex((line) => line.trim()),
      opening = first >= 0 && !isInactive(lineStarts[first]) && !insideSpan(mathSpans, lineStarts[first]) && !insideSpan(codeRegions, lineStarts[first])
        ? /^\s*(=+)[ \t]+\S/.exec(lines[first])
        : null;
    const prefix = opening ? first : 0;
    if (prefix) {
      const openingLevel = clampTypstDepth(opening![1].length) + 1;
      while (stack.length && stack.at(-1)!.level >= openingLevel) stack.pop();
    }
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      const lineOffset = lineStarts[i];
      const inactive = isInactive(lineOffset);
      if (!inactive) {
        const setHeading = /^\s*#set\s+heading\s*\(/.exec(line);
        if (setHeading) {
          const joined = lines.slice(i).join("\n");
          const open = setHeading[0].length - 1;
          const close = typstBalanced(joined, open, "(", ")");
          if (close > open) {
            const rule = headingNumberingArg(joined.slice(open + 1, close));
            if (rule !== null) numberingEnabled = rule;
          }
        }
        // Only apply a template's `set heading(numbering: ...)` when `#show: fn` actually invokes it.
        const showApply = /^\s*#show\s*:\s*([A-Za-z_][A-Za-z0-9_-]*)(?:\.with\s*\(|\s*$|\s*;)/.exec(line);
        if (showApply) {
          const fnName = showApply[1];
          const selfRule = typstFunctionNumbering(cleaned, fnName);
          if (selfRule !== null) numberingEnabled = selfRule;
          else {
            for (const imported of localImports) {
              const body = read(imported);
              if (body == null) continue;
              const rule = typstFunctionNumbering(typstSource(body), fnName);
              if (rule !== null) { numberingEnabled = rule; break; }
            }
          }
        }
      }
      const lineIncludes = includeByLine.get(i);
      if (lineIncludes) {
        if (file !== main) record(file, i + 1);
        for (const target of lineIncludes) {
          const child = resolveTypstTarget(read, file, target, main, sourceDir);
          if (child) {
            // `#set` rules inside an `#include`d file are scoped to that file in Typst.
            const savedNumbering = numberingEnabled;
            walk(child, [...active, file]);
            numberingEnabled = savedNumbering;
          } else warnings.push(`Dynamic input needs manual review: ${file}:${i + 1}`);
        }
        i++;
        continue;
      }

      let depth = 0,
        rawTitle: string | null = null,
        headingNumbered: boolean | null = null,
        outlined = true,
        consumed = 1,
        rest = "";

      if (!inactive && !insideSpan(mathSpans, lineOffset)) {
        const eq = !insideSpan(codeRegions, lineOffset) ? /^\s*(=+)[ \t]+(.+?)\s*$/.exec(line) : null;
        if (eq) {
          depth = clampTypstDepth(eq[1].length);
          rawTitle = eq[2];
          rest = eq[2];
        } else {
          const call = /^\s*#heading\b/.exec(line);
          if (call) {
            const joined = lines.slice(i).join("\n");
            const parsed = parseTypstHeadingCall(joined, call[0].length);
            if (parsed) {
              depth = parsed.depth;
              rawTitle = parsed.title;
              headingNumbered = parsed.numbered;
              outlined = parsed.outlined;
              consumed = joined.slice(0, parsed.end).split("\n").length;
              rest = joined.slice(parsed.end).split("\n")[0];
            }
          }
        }
      }

      if (rawTitle === null) {
        if (i >= prefix && !/^\s*#bibliography\s*\(/.test(line)) record(file, i + 1);
        i++;
        continue;
      }

      const level = depth + 1;
      const isNumbered = headingNumbered ?? numberingEnabled;
      if (isNumbered) {
        counters[level]++;
        counters.fill(0, level + 1);
      }

      // In Typst, `outlined: false` still advances the counter when numbered,
      // but is omitted from the outline and does not start a new outline section.
      if (!outlined) {
        for (let k = 0; k < consumed; k++) if (i + k >= prefix) record(file, i + k + 1);
        i += consumed;
        continue;
      }

      while (stack.length && stack.at(-1)!.level >= level) stack.pop();

      const labels = [...rest.matchAll(TYPST_LABEL_RE)].map((m) => m[1]);
      for (const following of lines.slice(i + consumed, i + consumed + 4)) {
        if (!following.trim()) continue;
        const found = /^\s*<([\p{L}\p{N}\p{M}_.:-]+)>\s*$/u.exec(following);
        if (!found) break;
        labels.push(found[1]);
      }

      const title = plainTypstTitle(rawTitle);
      const kind = TYPST_KIND(depth);
      const label = labels.find((l) => !/^sec:\d/.test(l)) ?? labels[0];
      let id = label ? "label:" + label : `${file}#${kind}:${title}`;
      if (used.has(id))
        id += ":" + createHash("sha256").update(`${file}:${i}`).digest("hex").slice(0, 8);
      used.add(id);

      const node: Draft = {
        id,
        title,
        kind,
        level,
        file,
        line: i + 1,
        parent: stack.at(-1)?.id ?? null,
        labels,
        points: {},
        counters: isNumbered ? [...counters] : null,
      };
      nodes.push(node);
      stack.push(node);
      if (i === prefix)
        for (let k = 0; k < prefix; k++) record(file, k + 1);
      for (let k = 0; k < consumed; k++) record(file, i + k + 1);
      i += consumed;
    }
  };
  walk(main);
  const top = 2;
  const headings: Heading[] = nodes.map(({ counters: counts, points, ...node }) => {
    const number =
      counts && node.level >= top
        ? counts.slice(top, node.level + 1).join(".")
        : "";
    const ranges = compactRanges(points);
    return { ...node, number, ranges, files: Object.keys(ranges).sort() };
  });
  return {
    nodes: headings,
    warnings,
    signature: createHash("sha256")
      .update(JSON.stringify(headings))
      .digest("hex")
      .slice(0, 20),
  };
}

export function buildOutline(
  read: (file: string) => string | null | undefined,
  main: string,
  sourceDir?: string,
) {
  if (formatOf(main) === "typst") return buildTypstOutline(read, main, sourceDir);
  type Draft = Omit<Heading, "number" | "ranges" | "files"> & {
    points: Record<string, Set<number>>;
    counters: number[] | null;
    appendix: boolean;
  };
  const nodes: Draft[] = [],
    stack: Draft[] = [],
    warnings: string[] = [],
    used = new Set<string>();
  const counters = [0, 0, 0, 0, 0];
  let appendix = false,
    numbered = true,
    documentDepth = 0,
    ended = false,
    documentFile: string | null = null;
  const record = (file: string, line: number, container: boolean) => {
    if (container && (!stack.length || stack.at(-1)!.file !== file)) return;
    for (const node of stack) (node.points[file] ??= new Set()).add(line);
  };
  const walk = (file: string, active: string[] = [], importDirs: readonly string[] = []) => {
    if (ended) return;
    if (active.includes(file)) {
      if (documentDepth > 0) warnings.push("Circular input: " + file);
      return;
    }
    const text = read(file);
    if (text == null) {
      if (documentDepth > 0 || !active.length) warnings.push("Input not found: " + file);
      return;
    }
    const lines = sourceLines(stripComments(text)),
      structural = structuralSource(text),
      structuralLines = sourceLines(structural),
      first = lines.findIndex((line) => line.trim()),
      opening = first >= 0 ? lines[first].match(COMMAND) : null;
    const prefix = documentDepth > 0 && opening && opening[1] in LEVELS ? first : 0;
    if (prefix)
      while (stack.length && stack.at(-1)!.level >= LEVELS[opening![1]])
        stack.pop();
    const isContainer = () => file === main || file === documentFile;
    let verbatim: string | null = null,
      i = 0;
    if (documentDepth === 0) {
      const beginDoc = /\\begin\s*\{document\}/.exec(structural);
      const preamble = beginDoc ? structural.slice(0, beginDoc.index) : structural;
      for (const input of sourceInputs(preamble, main, read, importDirs)) {
        if (ended) return;
        walk(input.file, [...active, file], input.importDirs);
        if (documentDepth > 0 && !ended) {
          i = input.line;
          break;
        }
      }
      if (ended) return;
      if (documentDepth === 0) {
        if (!beginDoc) return;
        documentDepth = 1;
        documentFile = file;
        i = structural.slice(0, beginDoc.index).split("\n").length;
      }
    }
    while (i < lines.length && !ended) {
      const line = lines[i];
      const environment = line.match(
        /\\begin\{(verbatim\*?|Verbatim\*?|lstlisting|minted|comment)\}/,
      );
      if (environment) verbatim = environment[1];
      if (verbatim) {
        record(file, i + 1, isContainer());
        if (line.includes("\\end{" + verbatim + "}")) verbatim = null;
        i++;
        continue;
      }
      const boundaries = [
        ...(structuralLines[i] ?? "").matchAll(/\\(begin|end)\s*\{document\}/g),
      ];
      if (boundaries.length) {
        for (const boundary of boundaries) {
          if (boundary[1] === "begin") documentDepth++;
          else if (documentDepth > 0) {
            documentDepth--;
            if (documentDepth === 0) {
              ended = true;
              break;
            }
          }
        }
        i++;
        continue;
      }
      const match = line.match(COMMAND);
      if (!match) {
        if (i >= prefix) record(file, i + 1, isContainer());
        i++;
        continue;
      }
      const command = match[1];
      if (
        ["mainmatter", "frontmatter", "backmatter", "appendix"].includes(
          command,
        )
      ) {
        if (command === "appendix") {
          appendix = true;
          counters.fill(0, 1);
        } else numbered = command === "mainmatter";
        i++;
        continue;
      }
      const joined = lines.slice(i).join("\n"),
        start = match[0].length,
        star = command === "import" && !match[2] ? /^\s*\*/.exec(joined.slice(start))?.[0] : undefined,
        [firstArg, firstEnd] = argument(joined, start + (star?.length ?? 0)),
        [value, end] = command === "import" ? argument(joined, firstEnd) : [firstArg, firstEnd];
      if (firstArg === null || value === null) {
        warnings.push(`Could not parse ${file}:${i + 1}`);
        i++;
        continue;
      }
      const consumed = joined.slice(0, end).split("\n").length;
      if (["input", "include", "subfile", "import"].includes(command)) {
        if (!isContainer()) record(file, i + 1, false);
        const child = resolveSourceInput(read, main, value, command === "import" ? firstArg : undefined, importDirs);
        if (child) walk(child.file, [...active, file], child.importDirs);
        else
          warnings.push(`Dynamic input needs manual review: ${file}:${i + 1}`);
        i += consumed;
        continue;
      }
      const level = LEVELS[command];
      while (stack.length && stack.at(-1)!.level >= level) stack.pop();
      const rest = joined.slice(end).split("\n")[0],
        labels = [...rest.matchAll(/\\label\{([^}]+)\}/g)].map((m) => m[1]);
      for (const following of lines.slice(i + consumed, i + consumed + 8)) {
        if (!following.trim()) continue;
        const found = following.match(/^\s*\\label\{([^}]+)\}\s*$/);
        if (!found) break;
        labels.push(found[1]);
      }
      const label = labels.find((l) => !/^sec:\d/.test(l)) ?? labels[0];
      let id = label
        ? "label:" + label
        : `${file}#${command}:${plainTitle(value)}`;
      if (used.has(id))
        id +=
          ":" +
          createHash("sha256").update(`${file}:${i}`).digest("hex").slice(0, 8);
      used.add(id);
      // KOMA-Script's addchap never advances the chapter counter.
      const isNumbered =
        command !== "addchap" && !match[2] && (numbered || level === 0);
      if (isNumbered) {
        counters[level]++;
        if (level) counters.fill(0, level + 1);
      }
      const node: Draft = {
        id,
        title: plainTitle(value),
        kind: command === "addchap" ? "chapter" : command,
        level,
        file,
        line: i + 1,
        parent: stack.at(-1)?.id ?? null,
        labels,
        points: {},
        counters: isNumbered ? [...counters] : null,
        appendix,
      };
      nodes.push(node);
      stack.push(node);
      if (i === prefix)
        for (let k = 0; k < prefix; k++) record(file, k + 1, isContainer());
      for (let k = 0; k < consumed; k++) record(file, i + k + 1, isContainer());
      i += consumed;
    }
  };
  walk(main);
  const top = nodes.some((n) => n.kind === "chapter") ? 1 : 2;
  const headings: Heading[] = nodes.map(
    ({ counters: counts, appendix, points, ...node }) => {
      let number = "";
      if (counts && !(node.level > 0 && node.level < top)) {
        const first =
          appendix && counts[top] >= 1 && counts[top] <= 26
            ? String.fromCharCode(64 + counts[top])
            : String(counts[top]);
        number =
          node.level === 0
            ? String(counts[0])
            : [first, ...counts.slice(top + 1, node.level + 1)].join(".");
      }
      const ranges = compactRanges(points);
      return { ...node, number, ranges, files: Object.keys(ranges).sort() };
    },
  );
  return {
    nodes: headings,
    warnings,
    signature: createHash("sha256")
      .update(JSON.stringify(headings))
      .digest("hex")
      .slice(0, 20),
  };
}
export function selectedRanges(
  nodes: Heading[],
  ids: string[],
): [Ranges, SectionRef[]] {
  const selected = nodes.filter((n) => ids.includes(n.id));
  if (selected.length !== new Set(ids).size)
    throw new Error("The outline changed; select the sections again.");
  const points: Record<string, Set<number>> = {};
  for (const node of selected)
    for (const [file, spans] of Object.entries(node.ranges))
      for (const [a, b] of spans)
        for (let i = a; i <= b; i++) (points[file] ??= new Set()).add(i);
  return [
    compactRanges(points),
    selected.map(({ id, number, title }) => ({ id, number, title })),
  ];
}
export function resolveSections(nodes: Heading[], selectors: string[]) {
  return [
    ...new Set(
      selectors.map((selector) => {
        const key = selector.trim(),
          label = key.startsWith("label:") ? key : "label:" + key;
        let matches = nodes.filter(
          (n) => n.id === key || n.number === key || n.id === label,
        );
        if (!matches.length)
          matches = nodes.filter(
            (n) => n.title.toLocaleLowerCase() === key.toLocaleLowerCase(),
          );
        if (matches.length !== 1)
          throw new Error(
            `Section ${JSON.stringify(selector)} matches ${matches.length} headings. Use a section number, exact title, or label.`,
          );
        return matches[0].id;
      }),
    ),
  ];
}
export function covers(spans: Span[], start: number, end: number) {
  let reached = start - 1;
  for (const [a, b] of [...spans].sort((a, b) => a[0] - b[0])) {
    if (a > reached + 1) break;
    reached = Math.max(reached, b);
  }
  return reached >= end;
}
export function deepestNode(
  nodes: Heading[],
  file: string,
  start: number,
  end: number,
) {
  return (
    nodes
      .filter((n) => covers(n.ranges[file] ?? [], start, end))
      .sort((a, b) => b.level - a.level)[0] ?? null
  );
}
