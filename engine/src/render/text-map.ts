import fs from "node:fs";
import path from "node:path";
import { typstIncludeMatches, typstScan } from "../core/markup.ts";
import { PdfDocument } from "./pdf.ts";
import type { EditResult, ViewResult } from "./synctex.ts";

// Typst and pandoc write no SyncTeX. Their PDFs print the source's words in
// reading order, so aligning the printed words with the source words maps
// each typeset run back to the source line it came from. The build writes the
// result next to the PDF, and SynctexIndex answers from it when the PDF has
// no SyncTeX file.

export const textMapFile = (pdf: string) => pdf.replace(/\.pdf$/i, "") + ".papilot-map.json";

// Han, kana and Hangul have no spaces between words: each character is a token.
const TOKEN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])[\p{L}\p{N}\p{M}])+/gu;

/** The comparable words of a text, with their positions in it. */
export function tokens(text: string) {
  return [...text.matchAll(TOKEN)].map((match) => ({ text: match[0].toLowerCase(), start: match.index!, end: match.index! + match[0].length }));
}

export type SourceFormat = "typst" | "markdown";
export interface SourceFile {
  /** Absolute path of the file in the compiled snapshot. */
  file: string;
  format: SourceFormat;
}

// Comments print nothing. Everything else stays: markup and code produce
// words that simply find no printed partner.
function markdownProse(line: string, state: { block: boolean }) {
  let text = "", at = 0;
  const open = "<!--", close = "-->";
  while (at < line.length) {
    if (state.block) {
      const end = line.indexOf(close, at);
      if (end < 0) return text;
      state.block = false;
      at = end + close.length;
      continue;
    }
    const start = line.indexOf(open, at), rest = start < 0 ? line.slice(at) : line.slice(at, start);
    text += rest;
    if (start < 0) break;
    state.block = true;
    at = start + open.length;
  }
  return text;
}

const TYPST_CODE = /^\s*#(?:set|show|import|include|let)\b/;
export interface SourceToken { text: string; input: number; line: number }
// The source words in reading order, from the root document: a Typst
// file's `#include`d files are read where they are included.
export function sourceTokens(sources: SourceFile[], rootDir?: string) {
  const inputs = sources.map((source) => source.file), result: SourceToken[] = [], seen = new Set<number>();
  const typstRoot = rootDir ?? (sources[0] ? path.dirname(sources[0].file) : undefined);
  const read = (input: number) => {
    if (seen.has(input)) return;
    seen.add(input);
    const { file, format } = sources[input];
    let rawText: string;
    try { rawText = fs.readFileSync(file, "utf8"); } catch { return; }
    if (format === "typst") {
      // Blank comments with the mode-aware Typst scanner while keeping raw code
      // text (which still prints in the PDF) so `/*` inside raw blocks or strings
      // never swallows subsequent source lines.
      const uncommented = typstScan(rawText, "markup", { blankRaw: false }).source;
      const includeByLine = new Map<number, string[]>();
      const includes = typstIncludeMatches(rawText);
      if (includes.length) {
        let lineNo = 0, cursor = 0;
        for (const match of includes) {
          for (let k = cursor; k < match.index; k++) if (rawText[k] === "\n") lineNo++;
          cursor = match.index;
          const list = includeByLine.get(lineNo);
          if (list) list.push(match.target);
          else includeByLine.set(lineNo, [match.target]);
        }
      }
      const lines = uncommented.split(/\r?\n/);
      lines.forEach((text, index) => {
        // Typst rules and bindings print nothing themselves; an included file
        // prints where it is included.
        const hasInclude = includeByLine.has(index);
        if (!hasInclude && !TYPST_CODE.test(text)) {
          for (const token of tokens(text.normalize("NFKC"))) result.push({ text: token.text, input, line: index + 1 });
        }
        const targets = includeByLine.get(index);
        if (!targets) return;
        for (const name of targets) {
          const target = name.startsWith("/")
            ? path.resolve(typstRoot ?? path.dirname(file), name.replace(/^\/+/, ""))
            : path.resolve(path.dirname(file), name);
          const included = inputs.indexOf(target);
          if (included >= 0) read(included);
        }
      });
      return;
    }
    const state = { block: false };
    rawText.split(/\r?\n/).forEach((raw, index) => {
      const text = markdownProse(raw, state);
      for (const token of tokens(text.normalize("NFKC"))) result.push({ text: token.text, input, line: index + 1 });
    });
  };
  sources.forEach((_, input) => read(input));
  return result;
}

type Rect = [number, number, number, number];
interface Part { page: number; line: number; rect: Rect; baseline: number }
interface PrintedToken { text: string; parts: Part[] }

function printedTokens(pdf: string) {
  const document = new PdfDocument(pdf),
    result: { token: PrintedToken; hyphenated: boolean }[] = [];
  let lineId = 0;
  try {
    for (let number = 0; number < document.length; number++) {
      for (const { chars } of document.page(number).lines) {
        // Normalize per character so that each word keeps its glyph boxes.
        let normalized = "";
        const owner: number[] = [];
        chars.forEach((char, index) => {
          const value = char.text.normalize("NFKC");
          normalized += value;
          for (let i = 0; i < value.length; i++) owner.push(index);
        });
        const line = lineId++, words = tokens(normalized);
        words.forEach((word, index) => {
          const own = chars.slice(owner[word.start], owner[word.end - 1] + 1);
          const part: Part = {
            page: number + 1,
            line,
            rect: [Math.min(...own.map((c) => c.rect[0])), Math.min(...own.map((c) => c.rect[1])), Math.max(...own.map((c) => c.rect[2])), Math.max(...own.map((c) => c.rect[3]))],
            baseline: own[0].origin![1],
          };
          const previous = result.at(-1);
          // A word hyphenated at the end of the previous line continues here.
          if (index === 0 && previous?.hyphenated) {
            previous.token.text += word.text;
            previous.token.parts.push(part);
            previous.hyphenated = false;
            return;
          }
          const after = normalized.slice(word.end).trim();
          result.push({ token: { text: word.text, parts: [part] }, hyphenated: index === words.length - 1 && /^[-\u2010\u00ad]$/.test(after) });
        });
      }
    }
  } finally {
    document.close();
  }
  return result.map((entry) => entry.token);
}

// Longest increasing subsequence of `values`, as indices into it.
function increasing(values: number[]) {
  const tails: number[] = [], previous = new Array<number>(values.length);
  values.forEach((value, index) => {
    let low = 0, high = tails.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (values[tails[mid]] < value) low = mid + 1;
      else high = mid;
    }
    previous[index] = low ? tails[low - 1] : -1;
    tails[low] = index;
  });
  const result: number[] = [];
  for (let at = tails.at(-1) ?? -1; at >= 0; at = previous[at]) result.push(at);
  return result.reverse();
}

const SMALL = 300;
/** Pairs of equal words, in order in both sequences: patience alignment on
 *  words that occur once in each range, and an exact LCS for small gaps. */
export function alignWords(a: string[], b: string[]) {
  const pairs: [number, number][] = [];
  const stack: [number, number, number, number][] = [[0, a.length, 0, b.length]];
  while (stack.length) {
    let [a0, a1, b0, b1] = stack.pop()!;
    const head: [number, number][] = [];
    while (a0 < a1 && b0 < b1 && a[a0] === b[b0]) head.push([a0++, b0++]);
    const tail: [number, number][] = [];
    while (a0 < a1 && b0 < b1 && a[a1 - 1] === b[b1 - 1]) tail.unshift([--a1, --b1]);
    pairs.push(...head, ...tail);
    if (a0 >= a1 || b0 >= b1) continue;
    if (a1 - a0 <= SMALL && b1 - b0 <= SMALL) {
      pairs.push(...lcs(a, b, a0, a1, b0, b1));
      continue;
    }
    const count = (sequence: string[], start: number, end: number) => {
      const counts = new Map<string, number>();
      for (let i = start; i < end; i++) counts.set(sequence[i], (counts.get(sequence[i]) ?? 0) + 1);
      return counts;
    };
    const inA = count(a, a0, a1), inB = count(b, b0, b1), whereB = new Map<string, number>();
    for (let j = b0; j < b1; j++) if (inB.get(b[j]) === 1) whereB.set(b[j], j);
    const anchors: [number, number][] = [];
    for (let i = a0; i < a1; i++) if (inA.get(a[i]) === 1 && whereB.has(a[i])) anchors.push([i, whereB.get(a[i])!]);
    const kept = increasing(anchors.map((anchor) => anchor[1])).map((index) => anchors[index]);
    if (!kept.length) continue;
    let [pa, pb] = [a0, b0];
    for (const [i, j] of kept) {
      stack.push([pa, i, pb, j]);
      pairs.push([i, j]);
      [pa, pb] = [i + 1, j + 1];
    }
    stack.push([pa, a1, pb, b1]);
  }
  return pairs.sort((x, y) => x[0] - y[0]);
}
function lcs(a: string[], b: string[], a0: number, a1: number, b0: number, b1: number) {
  const n = a1 - a0, m = b1 - b0, table = new Uint16Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      table[i * (m + 1) + j] = a[a0 + i] === b[b0 + j] ? table[(i + 1) * (m + 1) + j + 1] + 1 : Math.max(table[(i + 1) * (m + 1) + j], table[i * (m + 1) + j + 1]);
  const pairs: [number, number][] = [];
  for (let i = 0, j = 0; i < n && j < m;) {
    if (a[a0 + i] === b[b0 + j]) pairs.push([a0 + i++, b0 + j++]);
    else if (table[(i + 1) * (m + 1) + j] >= table[i * (m + 1) + j + 1]) i++;
    else j++;
  }
  return pairs;
}

/** A typeset run: page (1-based), box, baseline, input and source line. */
type Run = [page: number, left: number, top: number, right: number, bottom: number, baseline: number, input: number, line: number];
interface MapFile { version: 1; inputs: string[]; runs: Run[] }

/** Aligns the PDF's words with `sources`, the root document first, and
 *  writes the map next to the PDF. */
export function writeTextMap(pdf: string, sources: SourceFile[], rootDir?: string) {
  const printed = printedTokens(pdf), source = sourceTokens(sources, rootDir), runs: Run[] = [], printedLine: number[] = [];
  for (const [p, s] of alignWords(printed.map((token) => token.text), source.map((token) => token.text))) {
    const { input, line } = source[s];
    for (const part of printed[p].parts) {
      const last = runs.at(-1);
      // One run per printed line and source line.
      if (last && printedLine.at(-1) === part.line && last[6] === input && last[7] === line) {
        last[1] = Math.min(last[1], part.rect[0]);
        last[2] = Math.min(last[2], part.rect[1]);
        last[3] = Math.max(last[3], part.rect[2]);
        last[4] = Math.max(last[4], part.rect[3]);
        continue;
      }
      runs.push([part.page, ...part.rect, part.baseline, input, line]);
      printedLine.push(part.line);
    }
  }
  const round = (value: number) => Math.round(value * 100) / 100, folder = path.dirname(pdf);
  const map: MapFile = {
    version: 1,
    inputs: sources.map((s) => path.relative(folder, s.file).replaceAll(path.sep, "/")),
    runs: runs.map((run) => run.map((value, index) => (index >= 1 && index <= 5 ? round(value) : value)) as Run),
  };
  fs.writeFileSync(textMapFile(pdf), JSON.stringify(map));
}

/** Answers SyncTeX's questions from a text map. */
export class TextMap {
  private inputs: string[];
  private runs: Run[];
  private keys: string[];
  private constructor(pdf: string, map: MapFile, private windows: boolean) {
    const folder = path.dirname(pdf);
    this.inputs = map.inputs.map((input) => path.resolve(folder, input));
    this.keys = this.inputs.map((input) => this.key(input));
    this.runs = map.runs;
  }
  static open(pdf: string, windows = process.platform === "win32") {
    try {
      const map = JSON.parse(fs.readFileSync(textMapFile(pdf), "utf8")) as MapFile;
      return map?.version === 1 && Array.isArray(map.runs) && Array.isArray(map.inputs) ? new TextMap(pdf, map, windows) : null;
    } catch {
      return null;
    }
  }
  private key(file: string) {
    let resolved = path.resolve(file);
    try { resolved = fs.realpathSync(resolved); } catch { /* A removed file keeps its name. */ }
    return this.windows ? resolved.toLowerCase() : resolved;
  }
  view(file: string, line: number): ViewResult[] {
    const input = this.keys.indexOf(this.key(file));
    if (input < 0) return [];
    return this.runs.filter((run) => run[6] === input && run[7] === line)
      .map(([page, left, top, right, , baseline]) => [page, left, baseline, left, baseline, right - left, baseline - top]);
  }
  edit(page: number, x: number, y: number): EditResult[] {
    const onPage = this.runs.filter((run) => run[0] === page);
    const inside = onPage.filter((run) => x >= run[1] - 1 && x <= run[3] + 1 && y >= run[2] - 1 && y <= run[4] + 1);
    const distance = (run: Run) => {
      const dx = Math.max(run[1] - x, 0, x - run[3]), dy = Math.max(run[2] - y, 0, y - run[4]);
      // A point between lines belongs to the nearer line, wherever it is across.
      return dy * 4 + dx;
    };
    const chosen = inside.length ? inside : onPage.length ? [onPage.reduce((best, run) => (distance(run) < distance(best) ? run : best))] : [];
    const seen = new Set<string>();
    return chosen.flatMap((run) => {
      const key = `${run[6]}:${run[7]}`;
      if (seen.has(key)) return [];
      seen.add(key);
      return [{ input: this.inputs[run[6]], line: run[7] }];
    });
  }
}
