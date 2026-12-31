import { groupSectionNotes, type NoteSections, type SectionHeading } from './note-sections.ts';
import type { ReviewSnapshot } from './ai-review.ts';
import { markedPage } from './note-pages.ts';
import type { Project as BuildProject } from '../../engine/src/core/config.ts';
import type { BuildInfo } from '../../engine/src/types.ts';
import { ReviewSnapshots } from './review-snapshot.ts';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { ENGINE, ROOT } from './paths.ts';
import { stateDir } from './state.ts';
import { isPreviewMode, readPreviewMode, writePreviewMode, type PreviewMode } from '../../engine/src/core/preview-mode.ts';
import type { Annotation, BuildProblem, BuildProgress, BuildRepairResult, ErrorReport, GitDiffScope, GitFile, GitPdfComparison, GitStatus, ManuscriptBuild, ManuscriptProblems, PreviewModeState, PreviewQuality, SourcePlace, VersionState } from '../shared.ts';
import { ignorePattern } from '../commit.ts';
import { PdfReader } from './pdf-reader.ts';
import { buildHistoryPair } from './history-build.ts';
import type { ExportNote, ExtractedAnnotation } from './annotated-pdf.ts';
import { SynctexIndex } from '../../engine/src/render/synctex.ts';
import { collectProblems, countProblems, typstProblems, locateProblems, scrubLog, sortProblems, syncViewFrom, type PassageRequest, type StoredProblem } from './build-problems.ts';
import { parseLatexRepair } from './latex-repair.ts';
import { MEMORY_PATHS } from './memory.ts';
import { MARKDOWN_FILE, readOrigin } from './documents.ts';
import { followLines, sourceExcerpt, type LineOp, type Located } from './note-location.ts';
import { WATCH_MAX_WAIT_MS, ignoredSnapshotPath, watchManuscript, type ManuscriptWatch } from './manuscript-watch.ts';
import { TaskCenter } from './task-center.ts';
import { buildErrorReport } from '../../engine/src/core/error-report.ts';
// Where a note comes from in the source, worked out in the PDF reader's worker.
export { anchor, followLines, parseSynctex, settleLines, sourceExcerpt, type Anchor } from './note-location.ts';

type Rect = [number, number, number, number];

/** Normalized vertical band for a Markdown line range, so position sorting
 *  follows document order without PDF pages. */
export function markdownLineRect([start, end]: [number, number], totalLines: number): Rect {
  const total = Math.max(1, totalLines);
  const y0 = Math.max(0, Math.min(0.999, (start - 1) / total));
  const y1 = Math.min(1, Math.max(y0 + 0.001, end / total));
  return [0, Number(y0.toFixed(6)), 1, Number(y1.toFixed(6))];
}

function cleanHeadingTitle(raw: string) {
  return raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(\*\*|__|\*|_|~~)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Headings in a Markdown file as SectionHeading entries with 1-based line ranges. */
export function markdownHeadings(file: string, lines: string[]): SectionHeading[] {
  let index = 0;
  if (/^\uFEFF?---[ \t]*$/.test(lines[0] ?? '')) {
    for (let k = 1; k < lines.length; k++) {
      if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[k])) { index = k + 1; break; }
    }
  }
  const found: { line: number; level: number; title: string }[] = [];
  let fence: { char: string; length: number } | null = null;
  for (; index < lines.length; index++) {
    const line = lines[index];
    const fenceMatch = /^[ ]{0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!fence) fence = { char: marker[0], length: marker.length };
      else if (marker[0] === fence.char && marker.length >= fence.length && /^[ ]{0,3}(?:`{3,}|~{3,})[ \t]*$/.test(line)) fence = null;
      continue;
    }
    if (fence) continue;
    const heading = /^[ ]{0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/.exec(line);
    if (!heading) continue;
    const title = cleanHeadingTitle(heading[2]);
    if (title) found.push({ line: index + 1, level: heading[1].length, title });
  }
  const total = Math.max(1, lines.length);
  return found.map((entry, at) => {
    let end = total;
    for (let next = at + 1; next < found.length; next++) {
      if (found[next].level <= entry.level) { end = found[next].line - 1; break; }
    }
    return {
      id: `md-${entry.line}`,
      title: entry.title,
      level: entry.level,
      ranges: { [file]: [[entry.line, Math.max(entry.line, end)]] },
      position: { page: 0, top: (entry.line - 1) / total },
    };
  });
}

function markdownLinesMatchQuote(lines: string[], span: [number, number], quote: string): boolean {
  const needle = quote.replace(/\s+/g, ' ').trim().toLowerCase();
  if (!needle) return true;
  const plain = (line: string) => cleanHeadingTitle(line).replace(/^>\s?/, '').replace(/^\s*(?:[-*+]|\d+\.)\s+/, '').replace(/\s+/g, ' ').trim().toLowerCase();
  const slice = lines.slice(Math.max(0, span[0] - 1), Math.min(lines.length, span[1]));
  const raw = slice.join(' ').replace(/\s+/g, ' ').trim().toLowerCase();
  if (raw.includes(needle)) return true;
  const cleaned = slice.map(plain).join(' ').replace(/\s+/g, ' ').trim();
  return cleaned.includes(needle);
}

function followMarkdownLines(ops: LineOp[], lines: [number, number], newLines: string[], quote: string): [number, number] | null {
  const followed = followLines(ops, lines);
  if (!followed) return null;
  const [start, end] = lines;
  const touched = ops.some(([tag, a1, a2]) => tag !== 'equal' && a1 < end && a2 > start - 1);
  if (quote.trim() && !markdownLinesMatchQuote(newLines, followed, quote)) {
    if (touched) return null;
    // Even if the diff marks these lines untouched, reject an already-misaligned
    // span when the quote uniquely appears elsewhere in the newer document.
    const unique = findMarkdownQuoteLines(newLines, quote);
    if (unique && (unique[0] !== followed[0] || unique[1] !== followed[1])) return null;
  }
  return followed;
}

function findMarkdownQuoteLines(lines: string[], quote: string): [number, number] | null {
  const needle = quote.replace(/\s+/g, ' ').trim().toLowerCase();
  if (needle.length < 4) return null;
  const plain = (line: string) => cleanHeadingTitle(line).replace(/^>\s?/, '').replace(/^\s*(?:[-*+]|\d+\.)\s+/, '').replace(/\s+/g, ' ').trim().toLowerCase();
  const hits: [number, number][] = [];
  for (let i = 0; i < lines.length; i++) {
    if (plain(lines[i]).includes(needle) || lines[i].replace(/\s+/g, ' ').toLowerCase().includes(needle)) {
      hits.push([i + 1, i + 1]);
      if (hits.length > 1) return null;
    }
  }
  if (hits.length === 1) return hits[0];
  // Check contiguous non-blank blocks for multi-line quotes.
  for (let i = 0; i < lines.length;) {
    if (!lines[i].trim()) { i++; continue; }
    let j = i;
    while (j + 1 < lines.length && lines[j + 1].trim()) j++;
    const joined = lines.slice(i, j + 1).map(plain).join(' ').replace(/\s+/g, ' ').trim();
    if (joined.includes(needle)) {
      hits.push([i + 1, j + 1]);
      if (hits.length > 1) return null;
    }
    i = j + 1;
  }
  return hits.length === 1 ? hits[0] : null;
}

// Folders that hold build output or tooling, never the paper's own sources:
// a quote found there would anchor the note to a generated copy.
const QUOTE_SKIP_FOLDERS = new Set(['node_modules', '__pycache__', 'venv', 'build', 'out', 'dist', 'target', '_minted']);
const QUOTE_SOURCE_FILE = /\.(?:tex|bib|md)$/i;

/** Letters and digits only, folded: punctuation, spacing, hyphenation and
 *  quote style differ between the printed page and the source. */
const quoteLetters = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** One source line with its markup removed, so its letters are the words it
 *  prints: comments and command names go, their arguments stay. */
function quoteSourceLine(line: string, file: string): string {
  if (/\.md$/i.test(file)) return line.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  return line
    .replace(/(^|[^\\])%.*$/, '$1')
    .replace(/\\(?:begin|end)\s*\{[^{}]*\}/g, ' ')
    .replace(/\\[a-zA-Z@]+\*?/g, ' ')
    .replace(/\\(.)/g, '$1');
}

/** Where a quoted passage stands in the paper's sources, for a note whose
 *  PDF position SyncTeX could not map back: the quote is matched as
 *  normalized text against the .tex, .md and .bib files (in that order),
 *  skipping build output. A long quote whose tail prints differently (a
 *  formula, a citation number) still matches by its head. Null when the
 *  quote is too short to name a place or stands nowhere in the sources;
 *  the note itself is never dropped over it. */
/** The paper's own files matching `wanted`, project-relative, skipping
 *  hidden folders (.git, .papilot, caches) and build output. */
async function listProjectFiles(root: string, wanted: RegExp): Promise<string[]> {
  const files: string[] = [];
  const walk = async (dir: string, rel: string, depth: number): Promise<void> => {
    if (depth > 12 || files.length >= 2000) return;
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (files.length >= 2000) return;
      const next = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.') && !QUOTE_SKIP_FOLDERS.has(entry.name.toLowerCase()) && !entry.name.toLowerCase().startsWith('_minted'))
          await walk(path.join(dir, entry.name), next, depth + 1);
      } else if (entry.isFile() && wanted.test(entry.name)) files.push(next);
    }
  };
  await walk(root, '', 0);
  return files;
}

/** One project file's text, or null when it is missing or too large to be a
 *  source the author edits by hand. */
async function readProjectFile(root: string, file: string): Promise<string | null> {
  try {
    const abs = path.join(root, file);
    if ((await fs.promises.stat(abs)).size > 2 * 1024 * 1024) return null;
    return (await fs.promises.readFile(abs, 'utf8')).replace(/\r\n?/g, '\n');
  } catch { return null; }
}

export async function findQuoteSource(root: string, quote: string): Promise<{ file: string; lines: [number, number]; excerpt?: string } | null> {
  const needle = quoteLetters(quote);
  if (needle.length < 8) return null;
  const needles = needle.length > 64 ? [needle, needle.slice(0, 64)] : [needle];
  const files = await listProjectFiles(root, QUOTE_SOURCE_FILE);
  const rank = (file: string) => (/\.tex$/i.test(file) ? 0 : /\.md$/i.test(file) ? 1 : 2);
  files.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  // Each file as one normalized stream, remembering each character's line.
  const streams: { file: string; abs: string; stream: string; lineOf: number[] }[] = [];
  let total = 0;
  for (const file of files) {
    if (total > 8 * 1024 * 1024) break;
    const abs = path.join(root, file);
    let text: string;
    try {
      if ((await fs.promises.stat(abs)).size > 2 * 1024 * 1024) continue;
      text = await fs.promises.readFile(abs, 'utf8');
    } catch { continue; }
    let stream = '';
    const lineOf: number[] = [];
    text.replace(/\r\n?/g, '\n').split('\n').forEach((line, index) => {
      const letters = quoteLetters(quoteSourceLine(line, file));
      stream += letters;
      for (let at = 0; at < letters.length; at++) lineOf.push(index + 1);
    });
    total += stream.length;
    streams.push({ file, abs, stream, lineOf });
  }
  // The whole quote anywhere beats its head somewhere earlier in the walk.
  // A quote repeated in the source is left unanchored rather than guessed
  // at its first copy: without PDF geometry or SyncTeX there is nothing to
  // tell the copies apart, and locating the wrong paragraph is worse than
  // keeping the quote-only anchor.
  for (const wanted of needles) {
    const matches: { file: string; abs: string; lines: [number, number] }[] = [];
    for (const { file, abs, stream, lineOf } of streams) {
      for (let at = stream.indexOf(wanted); at >= 0; at = stream.indexOf(wanted, at + 1)) {
        matches.push({ file, abs, lines: [lineOf[at], lineOf[at + wanted.length - 1]] });
        if (matches.length > 1) return null;
      }
    }
    if (matches.length === 1) {
      const found = matches[0]!;
      return { file: found.file, lines: found.lines, excerpt: sourceExcerpt(found.abs, found.lines) };
    }
  }
  return null;
}

// A bibliography note made in HTML reading quotes the entry as printed,
// led by its citation key (`[@key]`) when the HTML carries one or by its
// printed number (`[1]`), and sometimes tailed by the citing sections
// (`Cited by: §12.1.`). None of that stands in the .bib file, so it is
// stripped before the entry is looked for there.
export function cleanBibQuote(quote: string): { key: string; text: string } {
  let text = quote.trim(), key = '';
  const led = text.match(/^\[@([^\]\s]+)\]\s*/);
  if (led) { key = led[1]; text = text.slice(led[0].length); }
  text = text.replace(/^\[\d+\]\s*/, '').replace(/\s*\bCited by:.*$/is, '').trim();
  return { key, text };
}

/** Fragments of a bibliography quote worth searching for in the PDF text:
 *  the longest punctuation-delimited runs (usually the title), longest
 *  first. The printed entry's punctuation and author format differ from
 *  the quote's, so whole-quote search would miss; a title run usually
 *  prints as written. */
export function bibQuoteFragments(quote: string): string[] {
  const { text } = cleanBibQuote(quote);
  const runs = text.split(/[.,;:()[\]]+/).map(run => run.trim()).filter(run => run.length >= 12);
  const capped = runs.map(run => {
    if (run.length <= 64) return run;
    const cut = run.slice(0, 64), space = cut.lastIndexOf(' ');
    return (space > 24 ? cut.slice(0, space) : cut).trim();
  });
  return [...new Set(capped)].sort((a, b) => b.length - a.length).slice(0, 4);
}

const bibWords = (value: string): string[] =>
  (value.replace(/\\[a-zA-Z@]+\*?/g, ' ').replace(/\\(.)/g, '$1')
    .normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

/** One BibTeX field's value inside an entry body, braces or quotes
 *  unwrapped, or '' when the entry has no such field. */
function bibField(body: string, name: string): string {
  const head = new RegExp(`(?:^|[,{])\\s*${name}\\s*=\\s*`, 'i').exec(body);
  if (!head) return '';
  let at = head.index + head[0].length;
  if (body[at] === '{') {
    let depth = 0;
    for (let i = at; i < body.length; i++) {
      if (body[i] === '{' && body[i - 1] !== '\\') depth++;
      else if (body[i] === '}' && body[i - 1] !== '\\' && --depth === 0) return body.slice(at + 1, i);
    }
    return body.slice(at + 1);
  }
  if (body[at] === '"') {
    const end = body.indexOf('"', at + 1);
    return end < 0 ? body.slice(at + 1) : body.slice(at + 1, end);
  }
  const bare = /^[^,\n}]+/.exec(body.slice(at));
  return bare ? bare[0].trim() : '';
}

interface BibEntry { file: string; key: string; lines: [number, number]; author: string; title: string }

/** The entries of one .bib file, with the lines each spans. */
function bibEntries(file: string, text: string): BibEntry[] {
  const entries: BibEntry[] = [], lineAt = (index: number) => text.slice(0, index).split('\n').length;
  for (const match of text.matchAll(/@([a-zA-Z]+)\s*\{/g)) {
    const type = match[1].toLowerCase();
    if (type === 'string' || type === 'preamble' || type === 'comment') continue;
    const open = match.index + match[0].length - 1;
    let depth = 0, close = -1;
    for (let i = open; i < text.length; i++) {
      if (text[i] === '{' && text[i - 1] !== '\\') depth++;
      else if (text[i] === '}' && text[i - 1] !== '\\' && --depth === 0) { close = i; break; }
    }
    if (close < 0) continue;
    const body = text.slice(open + 1, close);
    entries.push({
      file, key: (body.split(',', 1)[0] ?? '').trim(),
      lines: [lineAt(match.index), lineAt(close)],
      author: bibField(body, 'author') || bibField(body, 'editor'),
      title: bibField(body, 'title') || bibField(body, 'booktitle'),
    });
  }
  return entries;
}

const BIB_TITLE_STOP = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'are', 'was', 'were', 'its']);

/** Where a bibliography entry stands in the project's .bib files, for a
 *  note made on the printed entry: the citation key when the quote carries
 *  one, else the entry whose author surnames and title words the quote
 *  holds. Null when no entry matches clearly; the note keeps its borrowed
 *  anchor then, at lower precision. */
export async function findBibEntrySource(root: string, quote: string): Promise<{ file: string; lines: [number, number]; excerpt?: string } | null> {
  const { key, text } = cleanBibQuote(quote);
  const quoted = new Set(bibWords(text));
  if (!key && quoted.size < 3) return null;
  const entries: BibEntry[] = [];
  for (const file of (await listProjectFiles(root, /\.bib$/i)).sort((a, b) => a.localeCompare(b))) {
    const body = await readProjectFile(root, file);
    if (body !== null) entries.push(...bibEntries(file, body));
  }
  const place = (entry: BibEntry) => ({ file: entry.file, lines: entry.lines, excerpt: sourceExcerpt(path.join(root, entry.file), entry.lines) });
  if (key) {
    const named = entries.find(entry => entry.key === key);
    if (named) return place(named);
  }
  let best: BibEntry | null = null, bestScore = -1, tied = false;
  for (const entry of entries) {
    const surnames = new Set(entry.author.split(/\s+and\s+/i).flatMap(name => {
      const words = bibWords(name.includes(',') ? name.slice(0, name.indexOf(',')) : name);
      return words.length ? [words[words.length - 1]] : [];
    }).filter(word => word.length >= 2));
    const titleWords = [...new Set(bibWords(entry.title).filter(word => word.length >= 4 && !BIB_TITLE_STOP.has(word)))];
    const surnameHits = [...surnames].filter(word => quoted.has(word)).length;
    const titleHits = titleWords.filter(word => quoted.has(word)).length;
    const qualifies = (surnameHits >= 1 && (titleHits >= 2 || (titleWords.length <= 2 && titleHits >= 1)))
      || (!surnames.size && titleHits >= 3 && titleHits >= Math.ceil(titleWords.length * 0.6))
      || (titleHits >= 4 && titleHits >= Math.ceil(titleWords.length * 0.8));
    if (!qualifies) continue;
    const score = surnameHits * 10 + titleHits;
    if (score > bestScore) { best = entry; bestScore = score; tied = false; }
    else if (score === bestScore) tied = true;
  }
  return best && !tied ? place(best) : null;
}

/** The line that prints the bibliography (`\bibliography{…}`,
 *  `\printbibliography`, a manual `thebibliography`), preferring the root
 *  document. A .bib line prints nothing SyncTeX can name, so this line is
 *  what places a bibliography note on the References pages. */
export async function findBibliographyCommand(root: string): Promise<{ file: string; lines: [number, number] } | null> {
  const found: { file: string; line: number; rootDocument: boolean }[] = [];
  for (const file of (await listProjectFiles(root, /\.tex$/i)).sort((a, b) => a.localeCompare(b))) {
    const text = await readProjectFile(root, file);
    if (text === null) continue;
    const rootDocument = /\\documentclass\b/.test(text);
    text.split('\n').forEach((line, index) => {
      const printed = line.replace(/(^|[^\\])%.*$/, '$1');
      if (/\\(?:bibliography|printbibliography)\s*(?:\[[^\]]*\])?\s*\{/.test(printed) || /\\begin\{thebibliography\}/.test(printed))
        found.push({ file, line: index + 1, rootDocument });
    });
  }
  found.sort((a, b) => Number(b.rootDocument) - Number(a.rootDocument)
    || a.file.split('/').length - b.file.split('/').length || a.file.localeCompare(b.file) || a.line - b.line);
  return found.length ? { file: found[0].file, lines: [found[0].line, found[0].line] } : null;
}

function relativeBuildPath(buildRoot: string, pdfPath: string): string | null {
  const isWin = /^[a-zA-Z]:[\\/]/.test(buildRoot) || /^[a-zA-Z]:[\\/]/.test(pdfPath);
  if (isWin) {
    const rootNorm = buildRoot.replaceAll('\\', '/');
    const pdfNorm = pdfPath.replaceAll('\\', '/');
    if (rootNorm.slice(0, 2).toLowerCase() !== pdfNorm.slice(0, 2).toLowerCase()) return null;
    const folder = path.posix.dirname(path.posix.normalize(rootNorm.slice(2)));
    const relative = path.posix.relative(folder, path.posix.normalize(pdfNorm.slice(2)));
    return relative && relative !== '..' && !relative.startsWith('../') && !path.posix.isAbsolute(relative) ? relative : null;
  }
  const folder = path.dirname(path.resolve(buildRoot));
  const relative = path.relative(folder, path.resolve(pdfPath));
  if (relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
    return relative.replaceAll('\\', '/');
  }
  return null;
}

async function resolveCachedPdf(folder: string, saved: { pdf?: unknown; root?: unknown }): Promise<string | null> {
  if (typeof saved.pdf !== 'string') return null;
  const realFolder = await fs.promises.realpath(folder).catch(() => path.resolve(folder));
  const inFolder = async (file: string) => {
    const realFile = await fs.promises.realpath(file).catch(() => null);
    if (!realFile) return false;
    const rel = path.relative(realFolder, realFile);
    return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  };
  if (fs.existsSync(saved.pdf) && await inFolder(saved.pdf)) return saved.pdf;
  if (typeof saved.root === 'string') {
    const rel = relativeBuildPath(saved.root, saved.pdf);
    if (rel) {
      const moved = path.resolve(folder, rel);
      if (fs.existsSync(moved) && await inFolder(moved)) return moved;
    }
  }
  return null;
}

/** Path-independent preview identity for a compiled PDF, derived from the
 *  build's cache key and the PDF's relative path inside its build folder so
 *  relocated caches keep their preview and annotation identities. */
export function previewKey(buildKey: string, pdfPath: string, buildRoot?: string): string {
  const target = (buildRoot && relativeBuildPath(buildRoot, pdfPath)) || pdfPath;
  return createHash('sha256').update(`${buildKey}:${target}`).digest('hex').slice(0, 16);
}
const legacyPreviewKey = (buildKey: string, pdfPath: string) => createHash('sha256').update(buildKey + pdfPath).digest('hex').slice(0, 16);

const exec = promisify(execFile);
async function git(root: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  return (await exec('git', args, { cwd: root, timeout: 30_000, env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 })).stdout;
}

// Porcelain v2 keeps paths with spaces intact under -z and reports branch,
// upstream and ahead/behind counts without a second command.
export function parseStatus(output: string, numstat: string): Omit<GitStatus, 'head'> {
  const lines = new Map<string, [number, number]>();
  const stats = numstat.split('\0');
  for (let i = 0; i < stats.length; i++) {
    const [added, deleted, file] = stats[i].split('\t');
    if (!added) continue;
    // A rename lists an empty path followed by the old and new paths.
    const target = file || (i += 2, stats[i]);
    if (target && added !== '-') lines.set(target, [Number(added), Number(deleted)]);
  }
  const status: Omit<GitStatus, 'head'> = { branch: null, upstream: null, ahead: 0, behind: 0, files: [] };
  const fields = output.split('\0');
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (field.startsWith('# branch.head ')) status.branch = field.slice(14) === '(detached)' ? null : field.slice(14);
    else if (field.startsWith('# branch.upstream ')) status.upstream = field.slice(18);
    else if (field.startsWith('# branch.ab ')) { const [ahead, behind] = field.slice(12).split(' '); status.ahead = Number(ahead); status.behind = -Number(behind); }
    else if (field.startsWith('? ')) status.files.push({ path: field.slice(2), status: '?', staged: false, unstaged: true });
    else if (/^[12u] /.test(field)) {
      const parts = field.split(' '), xy = parts[1], kind = field[0];
      const file = parts.slice(kind === '1' ? 8 : kind === '2' ? 9 : 10).join(' ');
      // A rename or copy is followed by its original path.
      const from = kind === '2' ? fields[++i] : undefined;
      const code = kind === 'u' ? 'U' : xy[1] !== '.' ? xy[1] : xy[0];
      // X is the index against HEAD, Y the working tree against the index. The
      // staged list shows X where it differs, such as a new file edited again.
      status.files.push({ path: file, status: code, staged: xy[0] !== '.', unstaged: xy[1] !== '.', lines: lines.get(file), ...(from ? { from } : {}), ...(xy[0] !== '.' && xy[0] !== code ? { index: xy[0] } : {}) });
    }
  }
  return status;
}

export async function gitStatus(root: string): Promise<GitStatus> {
  const origin = readOrigin(root);
  const [status, numstat, head, remotes] = await Promise.all([
    git(root, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'], { GIT_OPTIONAL_LOCKS: '0' }),
    git(root, ['diff', '--numstat', '-z', 'HEAD']).catch(() => ''),
    git(root, ['log', '--no-show-signature', '-1', '--format=%h%x00%s%x00%ct']).catch(() => ''),
    git(root, ['remote']).catch(() => ''),
  ]);
  const [hash, subject, time] = head.trim().split('\0');
  const parsed = parseStatus(status, numstat), dir = gitDir(root);
  // Incoming decorations describe the remote side since the common ancestor,
  // not HEAD versus upstream (which would also include local-only commits).
  // Read cached tracking refs only; fetching remains an explicit operation.
  if (parsed.upstream && parsed.behind > 0 && parsed.files.length) {
    const changes = (await git(root, ['diff', '--name-status', '-z', '--find-renames', 'HEAD...@{upstream}', '--']).catch(() => '')).split('\0');
    const incoming = new Map<string, string>();
    for (let i = 0; i + 1 < changes.length;) {
      const status = changes[i++][0], file = changes[i++];
      if (!status || !file) continue;
      incoming.set(file, status);
      if (status === 'R' || status === 'C') { const destination = changes[i++]; if (destination) incoming.set(destination, status); }
    }
    for (const file of parsed.files) {
      const status = incoming.get(file.path) || (file.from && incoming.get(file.from));
      if (status) file.incoming = status;
    }
  }
  // A merge in progress names every unresolved conflict: text files whose
  // conflict markers remain, plus binary, mode, or delete/modify conflicts
  // that never write markers and must be staged or removed in the index.
  const mergeHead = dir && readText(path.join(dir, 'MERGE_HEAD')).trim();
  const merging = mergeHead && dir
    ? { head: mergeHead, message: readText(path.join(dir, 'MERGE_MSG')).split('\n')[0] || 'Merge', conflicts: await unmergedConflicts(root, status) }
    : null;
  // Do not attach a newer document revision to a Git listing that started before the edit.
  if (origin) {
    const file = parsed.files.find(item => item.unstaged && item.path === path.basename(origin.file));
    if (file && readOrigin(root)?.synced === origin.synced) file.revision = origin.synced;
  }
  return { ...parsed, head: hash ? { hash, subject, date: Number(time) * 1000 } : null, remote: Boolean(remotes.trim()), merging };
}
const REGULAR_MODES = new Set(['000000', '100644', '100755']);
function isBinaryOnDisk(file: string): boolean {
  let fd: number;
  try { fd = fs.openSync(file, 'r'); } catch { return true; }
  try {
    const buf = Buffer.alloc(8000);
    const read = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, read).includes(0);
  } finally { fs.closeSync(fd); }
}
async function unmergedConflicts(root: string, output: string): Promise<string[]> {
  const fields = output.split('\0');
  const entries: Array<{ path: string; xy: string; modes: string[]; h1: string; h2: string; h3: string }> = [];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (field.startsWith('2 ')) { i++; continue; }
    if (!field.startsWith('u ')) continue;
    const parts = field.split(' ');
    if (parts.length < 11) continue;
    entries.push({
      xy: parts[1],
      modes: [parts[3], parts[4], parts[5], parts[6]],
      h1: parts[7],
      h2: parts[8],
      h3: parts[9],
      path: parts.slice(10).join(' '),
    });
  }
  let defaultMerge = 'text';
  if (entries.length) {
    try {
      defaultMerge = (await git(root, ['config', '--get', 'merge.default'])).trim() || 'text';
    } catch (error) {
      // Exit code 1 means merge.default is unset; any other error fails closed.
      if ((error as { code?: unknown }).code !== 1) defaultMerge = '';
    }
  }
  const conflicts: string[] = [];
  for (const entry of entries) {
    if ((entry.xy !== 'UU' && entry.xy !== 'AA') || entry.modes.some(mode => !REGULAR_MODES.has(mode))) {
      conflicts.push(entry.path);
      continue;
    }
    const absolute = path.join(root, entry.path);
    const stat = fs.lstatSync(absolute, { throwIfNoEntry: false });
    if (!stat || !stat.isFile() || isBinaryOnDisk(absolute)) {
      conflicts.push(entry.path);
      continue;
    }
    if (!entry.h2 || !entry.h3 || entry.h2 === entry.h3) {
      conflicts.push(entry.path);
      continue;
    }
    try {
      const attrs = (await git(root, ['check-attr', '-z', 'merge', 'binary', 'conflict-marker-size', '--', entry.path])).split('\0');
      let mergeAttr = 'unspecified', binaryAttr = 'unspecified', markerSize = 7;
      for (let i = 0; i + 2 < attrs.length; i += 3) {
        if (attrs[i + 1] === 'merge') mergeAttr = attrs[i + 2];
        else if (attrs[i + 1] === 'binary') binaryAttr = attrs[i + 2];
        else if (attrs[i + 1] === 'conflict-marker-size' && /^[1-9]\d*$/.test(attrs[i + 2])) {
          const parsed = Number(attrs[i + 2]);
          if (Number.isSafeInteger(parsed)) markerSize = parsed;
        }
      }
      const effectiveMerge = mergeAttr === 'unspecified' ? defaultMerge : mergeAttr === 'set' ? 'text' : mergeAttr;
      if (binaryAttr === 'set' || effectiveMerge !== 'text' || conflictMarkers(root, entry.path, markerSize)) {
        conflicts.push(entry.path);
        continue;
      }
      const diff23 = await git(root, ['diff', '--numstat', '--no-ext-diff', '--no-textconv', entry.h2, entry.h3]);
      if (diff23.startsWith('-\t-\t')) { conflicts.push(entry.path); continue; }
      if (entry.h1 && !/^0+$/.test(entry.h1) && entry.h1 !== entry.h2) {
        const diff12 = await git(root, ['diff', '--numstat', '--no-ext-diff', '--no-textconv', entry.h1, entry.h2]);
        if (diff12.startsWith('-\t-\t')) { conflicts.push(entry.path); continue; }
      }
    } catch {
      // Fail closed if Git cannot inspect the unmerged blobs or attributes.
      conflicts.push(entry.path);
    }
  }
  return conflicts;
}
const readText = (file: string) => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };
// The repository's Git directory: .git, or where a .git file points.
function gitDir(root: string) {
  try {
    const dot = path.join(root, '.git');
    return fs.statSync(dot).isFile() ? path.resolve(root, readText(dot).replace(/^gitdir:\s*/, '').trim()) : dot;
  } catch { return null; }
}
// Cheap evidence that Git's own state moved: the index, HEAD, the current
// branch, a fetch or a merge. Each changes when a commit, stage, checkout,
// fetch or merge happens, from Papilot or from a terminal.
export function gitStamp(root: string) {
  const dir = gitDir(root);
  if (!dir) return '';
  const common = path.resolve(dir, readText(path.join(dir, 'commondir')).trim() || '.');
  const branch = readText(path.join(dir, 'HEAD')).match(/^ref: (refs\/\S+)/)?.[1];
  // FETCH_HEAD belongs to the worktree that fetched, so a linked worktree checks
  // its own and the main one's.
  return [path.join(dir, 'index'), path.join(dir, 'HEAD'), path.join(dir, 'MERGE_HEAD'), path.join(dir, 'FETCH_HEAD'), common !== dir && path.join(common, 'FETCH_HEAD'), path.join(common, 'packed-refs'), branch && path.join(common, branch)]
    .map(file => { try { const stat = file && fs.statSync(file); return stat ? `${stat.mtimeMs}:${stat.size}` : '-'; } catch { return '-'; } }).join('|');
}
export function mergeInProgress(root: string) {
  const dir = gitDir(root);
  return Boolean(dir && fs.existsSync(path.join(dir, 'MERGE_HEAD')));
}
async function hasUnmergedEntries(root: string) {
  return Boolean((await git(root, ['ls-files', '--unmerged', '-z']).catch(() => '')).length);
}
export async function commitSignArgs(root: string) {
  const env = { ...process.env };
  delete env.GIT_CONFIG;
  try {
    const out = (await exec('git', ['config', '--type=bool', '--default=false', '--get', 'commit.gpgsign'], { cwd: root, timeout: 30_000, env, maxBuffer: 64 * 1024 * 1024 })).stdout;
    return out.trim() === 'true' ? ['--gpg-sign'] : [];
  } catch (error) {
    const e = error as { stderr?: string; message?: string };
    throw new Error(e.stderr?.trim() || e.message || 'Could not read commit.gpgsign.');
  }
}
export function conflictMarkers(root: string, file: string, size = 7) {
  const markerSize = Number.isInteger(size) && size > 0 ? size : 7;
  const left = '<'.repeat(markerSize), right = '>'.repeat(markerSize);
  for (const raw of readText(path.join(root, file)).split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if ((line.startsWith(left) || line.startsWith(right)) && (line.length === markerSize || line[markerSize] === ' ')) return true;
  }
  return false;
}

// Paths from the browser are matched against the changed files, and Git reads
// them literally, so a name cannot act as a pathspec pattern.
const literal = { GIT_LITERAL_PATHSPECS: '1' };
const DIFF_LIMIT = 400_000;

/** Runs Git and keeps only the first `limit` characters of stdout, stopping
 *  the process when it produces more. */
export function limitedGit(root: string, args: string[], limit: number, env: NodeJS.ProcessEnv = {}, okCodes: number[] = [0], timeout = 30_000) {
  return new Promise<{ output: string; truncated: boolean }>((resolve, reject) => {
    const child = spawn('git', args, { cwd: root, env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0' }, windowsHide: true });
    const decoder = new StringDecoder('utf8');
    let output = '', stderr = '', truncated = false, settled = false;
    const finish = (done: () => void) => {
      if (settled) return;
      settled = true; clearTimeout(timer); done();
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(() => reject(Object.assign(new Error(`git ${args.filter(arg => !arg.startsWith('-'))[0] ?? 'diff'} timed out.`), { code: 'ETIMEDOUT' })));
    }, timeout);
    child.stdout.on('data', (chunk: Buffer) => {
      if (truncated) return;
      output += decoder.write(chunk);
      if (output.length > limit) {
        output = output.slice(0, limit); truncated = true; child.kill();
      }
    });
    child.stderr.on('data', (chunk: Buffer) => { if (stderr.length < 64_000) stderr += chunk.toString('utf8'); });
    child.on('error', error => finish(() => reject(error)));
    child.on('close', code => {
      if (!truncated) output += decoder.end();
      if (truncated || code === 0 || (code !== null && okCodes.includes(code)))
        finish(() => resolve({ output, truncated }));
      else finish(() => reject(Object.assign(new Error(stderr.trim() || `git exited with code ${code}`), { code: 'EGIT' })));
    });
  });
}

// One changed file's diff against HEAD; an untracked file shows as all new.
export async function gitDiff(root: string, file: string, scope: GitDiffScope = 'all') {
  const entry = (await gitStatus(root)).files.find(item => item.path === file);
  if (!entry || (scope === 'staged' && !entry.staged) || (scope === 'unstaged' && !entry.unstaged)) throw Object.assign(new Error('That file has no uncommitted changes.'), { statusCode: 404 });
  const { output, truncated } = await limitedGit(root, diffArgs(entry, scope), DIFF_LIMIT, entry.status === '?' ? {} : literal, entry.status === '?' ? [0, 1] : [0]);
  return { path: file, diff: output, truncated };
}
function diffArgs(entry: GitFile, scope: GitDiffScope = 'all') {
  const names = ['--', ...(entry.from ? [entry.from] : []), entry.path];
  // An unmerged index has multiple stages, not a single staged version.
  // Compare the working file with HEAD so conflict markers and both sides
  // reach the two-column viewer as an ordinary diff, rather than diff --cc.
  if (entry.status === 'U') return ['diff', '--no-color', '--no-ext-diff', '--no-textconv', 'HEAD', ...names];
  if (scope === 'staged') return ['diff', '--cached', '--no-color', '--find-renames', ...names];
  return entry.status === '?'
    ? ['diff', '--no-index', '--no-color', '--', '/dev/null', entry.path]
    : ['diff', '--no-color', '--find-renames', ...(scope === 'all' ? ['HEAD'] : []), ...names];
}
// A file's diff against HEAD, or with staged, what its index holds.
function fileDiff(root: string, entry: GitFile, scope: GitDiffScope = 'all') {
  const args = diffArgs(entry, scope);
  // `git diff --no-index` exits with 1 when the files differ.
  return entry.status === '?'
    ? exec('git', args, { cwd: root, maxBuffer: 64 * 1024 * 1024 }).then(r => r.stdout, (e: { stdout?: string }) => e.stdout || '')
    : git(root, args, literal);
}

// What a commit message is written from: the chosen files' diffs, or what is
// staged in them, and the
// repository's recent commit subjects, whose style and language the message follows.
export async function commitChanges(root: string, paths: string[], staged = false) {
  const files = (await gitStatus(root)).files.filter(item => paths.includes(item.path) && (!staged || item.staged));
  if (!files.length) throw new Error(staged ? 'Stage at least one change.' : 'Select at least one changed file.');
  let patch = '';
  for (const file of files) patch += await fileDiff(root, file, staged ? 'staged' : 'all');
  return { files, patch, recent: await recentCommitSubjects(root) };
}

export async function recentCommitSubjects(root: string) {
  return (await git(root, ['log', '--no-show-signature', '-8', '--format=%s']).catch(() => '')).split('\n').filter(Boolean);
}

// Adds the patterns for the chosen untracked build files to the repository's
// .gitignore, one per kind of file and each only once, so they leave the list
// of changes. The .gitignore is then a change to commit like any other.
export async function gitIgnore(root: string, paths: string[]) {
  const patterns = [...new Set((await gitStatus(root)).files.filter(item => item.status === '?' && paths.includes(item.path)).map(item => ignorePattern(item.path)).filter((pattern): pattern is string => Boolean(pattern)))];
  if (!patterns.length) throw new Error('None of the chosen files is build output that can be ignored.');
  const file = path.join(root, '.gitignore');
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const present = new Set(current.split(/\r?\n/).map(line => line.trim()));
  const missing = patterns.filter(pattern => !present.has(pattern) && !present.has('/' + pattern));
  if (missing.length) fs.writeFileSync(file, `${current}${current && !current.endsWith('\n') ? '\n' : ''}${current.trim() ? '\n' : ''}# Build output\n${missing.join('\n')}\n`);
  return gitStatus(root);
}

// Stage or unstage whole files, as the Git panel's checkboxes do. A rename
// moves with both of its paths.
export async function gitStage(root: string, paths: string[], stage: boolean) {
  const status = await gitStatus(root), files = status.files.filter(item => paths.includes(item.path));
  if (status.merging) throw new Error('Finish or abort the merge before staging other changes.');
  if (!files.length) throw new Error('Select at least one changed file.');
  const names = [...new Set(files.flatMap(item => item.from ? [item.from, item.path] : [item.path]))];
  if (stage) await gitAction(root, ['add', '-A', '--', ...names]);
  else await gitAction(root, status.head ? ['reset', '-q', 'HEAD', '--', ...names] : ['rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', ...names]);
  return gitStatus(root);
}

// Discard what the Changes list shows for these files, as an editor's source
// control does: a tracked file returns to its staged version, or the last
// commit, and an untracked file is deleted. Staged changes stay.
export async function gitDiscard(root: string, paths: string[], beforeWrite?: () => void) {
  const status = await gitStatus(root);
  beforeWrite?.();
  if (status.merging) throw new Error('Finish or abort the merge before discarding changes.');
  const files = status.files.filter(item => paths.includes(item.path) && item.unstaged);
  if (!files.length) throw new Error('Select at least one changed file.');
  const tracked = files.filter(item => item.status !== '?').map(item => item.path);
  if (tracked.length) await gitAction(root, ['-c', 'core.autocrlf=false', 'checkout', '--', ...tracked]);
  for (const item of files.filter(item => item.status === '?')) {
    const file = path.resolve(root, item.path);
    if (!file.startsWith(root + path.sep)) throw new Error('Invalid file path.');
    fs.rmSync(file, { force: true });
  }
  return gitStatus(root);
}

// Commit what is staged, or with paths, exactly those files as they are on
// disk; changes staged for other files then stay staged and out of the commit.
export async function gitCommit(root: string, message: string, paths: string[] | null, amend = false) {
  const status = await gitStatus(root);
  if (status.merging) throw new Error('Finish or abort the merge before committing other changes.');
  if (amend && !status.head) throw new Error('There is no commit to amend.');
  const options = amend ? ['--amend'] : [];
  if (!paths) {
    if (!status.files.some(item => item.staged)) throw new Error('Stage at least one change to commit.');
    await gitAction(root, ['commit', ...options, '-m', message]);
    return (await git(root, ['rev-parse', '--short', 'HEAD'])).trim();
  }
  const files = status.files.filter(item => paths.includes(item.path));
  if (!files.length) throw new Error('Select at least one changed file to commit.');
  if (files.some(item => item.status === 'U')) throw new Error('Resolve the merge conflicts in the selected files before committing.');
  // A rename is already staged, so only its new path is added; the commit
  // names the old path too, so the removal is part of it.
  await gitAction(root, ['add', '-A', '--', ...files.map(item => item.path)]);
  await gitAction(root, ['commit', ...options, '--only', '-m', message, '--', ...new Set(files.flatMap(item => item.from ? [item.from, item.path] : [item.path]))]);
  return (await git(root, ['rev-parse', '--short', 'HEAD'])).trim();
}

// Fetch, fast-forward pull and push use the host's Git credentials. Nothing
// may prompt, so a missing credential fails instead of hanging.
const fetching = new Map<string, Promise<unknown>>();
export async function gitRemote(root: string, action: 'fetch' | 'pull' | 'merge' | 'push') {
  const status = await gitStatus(root);
  if (!status.remote) throw new Error('This repository has no remote.');
  if (status.merging && action !== 'fetch') throw new Error('Finish or abort the merge first.');
  if (action === 'fetch') {
    // Fetch updates objects and remote refs, not the index or working files.
    // Share an in-flight fetch across panels/listeners without locking edits.
    const key = fs.realpathSync(root);
    let pending = fetching.get(key);
    if (!pending) {
      pending = gitAction(root, ['fetch', '--prune'], 120_000).finally(() => { if (fetching.get(key) === pending) fetching.delete(key); });
      fetching.set(key, pending);
    }
    await pending;
  }
  else if (action === 'pull' || action === 'merge') {
    if (!status.upstream) throw new Error('This branch does not track a remote branch yet.');
    // Pull only fast-forwards. Merge also joins a branch that has diverged
    // from its upstream; conflicts leave the merge in progress to resolve.
    // A host's merge.autoStash setting must not hide the author's pending edits.
    if (action === 'pull') await gitAction(root, ['-c', 'core.autocrlf=false', 'pull', '--ff-only', '--no-autostash'], 120_000);
    else await gitAction(root, ['-c', 'core.autocrlf=false', '-c', 'rerere.autoUpdate=false', 'pull', '--no-rebase', '--ff', '--no-edit', '--no-autostash'], 120_000).catch(async error => {
      if (!mergeInProgress(root) || !(await hasUnmergedEntries(root))) throw error;
    });
  } else if (status.upstream) await gitAction(root, ['push'], 120_000);
  else {
    if (!status.branch) throw new Error('Check out a branch before pushing.');
    const remotes = (await git(root, ['remote'])).split(/\r?\n/).map(name => name.trim()).filter(Boolean);
    const safeRemotes = remotes.filter(name => !name.startsWith('-'));
    const remote = safeRemotes.includes('origin') ? 'origin' : safeRemotes[0];
    if (!remote) {
      if (remotes.length) throw new Error(`Invalid Git remote name "${remotes[0]}": remote names starting with "-" are not allowed.`);
      throw new Error('This repository has no remote.');
    }
    const ref = `refs/heads/${status.branch}`;
    await gitAction(root, ['push', '-u', '--', remote, `${ref}:${ref}`], 120_000);
  }
}

// Sync committed history only. Fetch before deciding how to integrate the
// upstream; Git protects local edits, and conflicts stop before any push.
// Do not stash, reset or create a commit from the user's pending edits.
export async function gitSync(root: string): Promise<GitStatus> {
  const initial = await gitStatus(root);
  if (!initial.branch) throw new Error('Check out a branch before syncing.');
  if (initial.merging) throw new Error('Finish or abort the merge first.');
  await gitRemote(root, 'fetch');
  let status = await gitStatus(root);
  if (status.upstream && status.behind > 0) {
    await gitRemote(root, status.ahead > 0 ? 'merge' : 'pull');
    status = await gitStatus(root);
    if (status.merging) return status;
  }
  // A newly cloned empty remote may have a configured upstream but no ref
  // (and therefore no ahead count). Push also creates that first remote ref.
  await gitRemote(root, 'push');
  return gitStatus(root);
}

// A merge in progress ends with its commit once no conflict markers remain,
// or is abandoned, restoring the files as they were before it.
export async function gitFinishMerge(root: string) {
  const status = await gitStatus(root);
  if (!status.merging) throw new Error('No merge is in progress.');
  if (status.merging.conflicts.length) throw new Error(`Resolve the conflicts in ${status.merging.conflicts.join(', ')} first.`);
  const resolved = status.files.filter(item => item.status === 'U').map(item => item.path);
  if (resolved.length) await gitAction(root, ['add', '-A', '--', ...resolved]);
  await gitAction(root, ['commit', '--no-edit']);
  return (await git(root, ['rev-parse', '--short', 'HEAD'])).trim();
}
export async function gitAbortMerge(root: string) {
  if (!mergeInProgress(root)) throw new Error('No merge is in progress.');
  await gitAction(root, ['-c', 'core.autocrlf=false', 'merge', '--abort']);
}
// What an agent needs to resolve a merge's conflicts: the files with markers
// and the commits on each side.
export async function mergeConflicts(root: string) {
  const status = await gitStatus(root);
  if (!status.merging) throw new Error('No merge is in progress.');
  const subjects = async (range: string) => (await git(root, ['log', '--no-show-signature', '-12', '--format=%s', range]).catch(() => '')).split('\n').filter(Boolean);
  return { files: status.merging.conflicts, branch: status.branch || 'HEAD', upstream: status.upstream || 'the remote branch', ours: await subjects('MERGE_HEAD..HEAD'), theirs: await subjects('HEAD..MERGE_HEAD') };
}

// Git's own message, without the usage noise, becomes the error the user sees.
async function gitAction(root: string, args: string[], timeout = 60_000) {
  try { return (await exec('git', args, { cwd: root, timeout, env: { ...process.env, ...literal, GIT_TERMINAL_PROMPT: '0' }, maxBuffer: 64 * 1024 * 1024 })).stdout; }
  catch (error) {
    const e = error as { stderr?: string; stdout?: string; killed?: boolean; message: string };
    const detail = (e.stderr || e.stdout || '').split('\n').map(line => line.trim()).filter(line => line && !/^(hint|To |From ):?/.test(line)).slice(-4).join(' ');
    throw new Error(e.killed ? `git ${args[0]} timed out.` : detail || e.message);
  }
}

// The preview shows the manuscript as it is on disk, including accepted but
// uncommitted review changes. A private index records it as a Git tree
// without touching the real index, branches or files. It starts from the
// previous snapshot's index, or the repository's, so Git rehashes only files
// whose size or modification time changed.
export async function workingTree(root: string) {
  const dir = gitDir(root), saved = dir && path.join(await stateDir(dir), 'working-index');
  const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'papilot-index-')), index = path.join(folder, 'index'), env = { GIT_INDEX_FILE: index };
  const snapshot = async (seed: string | null | undefined) => {
    if (!seed || !await copyIndex(seed, index)) { await fs.promises.rm(index, { force: true }); await git(root, ['read-tree', 'HEAD'], env).catch(() => git(root, ['read-tree', '--empty'], env)); }
    await git(root, ['add', '-A'], env);
    // Writing memory is not part of the paper: the snapshot keeps the
    // committed copy, so saving a shared preference compiles nothing.
    await git(root, ['reset', '-q', 'HEAD', '--', MEMORY_PATHS.shared], env).catch(() => undefined);
    await dropSnapshotArtifacts(root, env);
    return (await git(root, ['write-tree'], env)).trim();
  };
  try {
    let tree: string;
    try { tree = await snapshot(saved && fs.existsSync(saved) ? saved : dir && path.join(dir, 'index')); }
    catch { tree = await snapshot(null); }
    if (saved) {
      const temporary = `${saved}.${randomUUID()}.tmp`;
      try {
        await fs.promises.mkdir(path.dirname(saved), { recursive: true });
        if (await copyIndex(index, temporary)) await fs.promises.rename(temporary, saved);
      } catch { /* The next snapshot rehashes more files. */ }
      finally { await fs.promises.rm(temporary, { force: true }); }
    }
    return tree;
  } finally { await fs.promises.rm(folder, { recursive: true, force: true }); }
}
// Compiler output is not a source edit: an unignored .aux/.log or a main.pdf
// left by an external latexmk run would otherwise churn the tree and make
// every open compile again. Tracked artifacts keep their committed copy.
async function dropSnapshotArtifacts(root: string, env: NodeJS.ProcessEnv) {
  const indexed = (await git(root, ['ls-files', '-z'], env)).split('\0').filter(Boolean);
  const artifacts = indexed.filter(file => ignoredSnapshotPath(root, path.join(root, file)));
  if (!artifacts.length) return;
  const head = new Set((await git(root, ['ls-tree', '-r', '-z', '--name-only', 'HEAD'], env).catch(() => '')).split('\0').filter(Boolean));
  const tracked = artifacts.filter(file => head.has(file)), added = artifacts.filter(file => !head.has(file));
  if (tracked.length) await git(root, ['reset', '-q', 'HEAD', '--', ...tracked], env).catch(() => undefined);
  if (added.length) await git(root, ['rm', '--cached', '-q', '--ignore-unmatch', '--', ...added], env).catch(() => undefined);
}
// Copies an index and keeps its modification time, which Git compares with
// each file's to catch edits made in the instant the index was written.
async function copyIndex(from: string, to: string) {
  try {
    const stat = await fs.promises.stat(from);
    await fs.promises.copyFile(from, to);
    await fs.promises.utimes(to, stat.atime, stat.mtime);
    return true;
  } catch { return false; }
}


// Each page's size in points. A long paper takes tens of milliseconds, so
// the event loop answers other requests every few pages.
async function pageSizes(PdfDocument: typeof import('../../engine/src/render/pdf.ts').PdfDocument, pdf: string) {
  const document = new PdfDocument(await fs.promises.readFile(pdf)), pages: [number, number][] = [];
  try {
    for (let i = 0; i < document.length; i++) {
      if (i && i % 32 === 0) await new Promise(resolve => setImmediate(resolve));
      const page = document.page(i);
      pages.push([Math.round(page.width), Math.round(page.height)]);
    }
  } finally { document.close(); }
  return pages;
}

async function engine() {
  const [{ Builder, BuildError, reprioritize }, { Repo, gitBinary, stateOf }, config, { PdfDocument }, { encodePng }, { opcodesWithin }] = await Promise.all([
    import(pathToFileURL(path.join(ENGINE, 'src/core/build.ts')).href) as Promise<typeof import('../../engine/src/core/build.ts')>,
    import(pathToFileURL(path.join(ENGINE, 'src/core/git.ts')).href) as Promise<typeof import('../../engine/src/core/git.ts')>,
    import(pathToFileURL(path.join(ENGINE, 'src/core/config.ts')).href) as Promise<typeof import('../../engine/src/core/config.ts')>,
    import(pathToFileURL(path.join(ENGINE, 'src/render/pdf.ts')).href) as Promise<typeof import('../../engine/src/render/pdf.ts')>,
    import(pathToFileURL(path.join(ENGINE, 'src/render/pdfium.ts')).href) as Promise<typeof import('../../engine/src/render/pdfium.ts')>,
    import(pathToFileURL(path.join(ENGINE, 'src/core/diff.ts')).href) as Promise<{ opcodesWithin: (a: string[], b: string[], timeout: number) => LineOp[] | null }>,
  ]);
  return { config, loadProject: config.loadProject, Builder, BuildError, reprioritize, Repo, gitBinary, stateOf, PdfDocument, encodePng, opcodesWithin };
}

// Every word on a page with its exact place, for the PDF view's selection
// layer: [text, left, baseline, font size, width, ends a line], in points from
// the page's top left. pdf.js lays a whole line out in a stand-in font and
// drifts from the printed words mid-line; per-word runs cannot drift.
export async function pdfWords(pdf: string, page: number) {
  const { PdfDocument } = await engine();
  const document = new PdfDocument(pdf);
  try {
    if (!Number.isInteger(page) || page < 0 || page >= document.length) throw Object.assign(new Error('That page is not part of the manuscript.'), { statusCode: 400 });
    const { bounds: [x0, y0, x1, y1], lines } = document.page(page);
    const words: { text: string; left: number; right: number; baseline: number; size: number; eol: boolean }[] = [];
    for (const line of lines) {
      let word: (typeof words)[number] | undefined;
      for (const { text, rect, origin, size } of line.chars) {
        if (/\s/u.test(text)) { word = undefined; continue; }
        if (!word) {
          word = { text: '', left: rect[0] - x0, right: rect[2] - x0, baseline: origin![1] - y0, size: size!, eol: false };
          words.push(word);
        }
        word.text += text;
        word.right = Math.max(word.right, rect[2] - x0);
      }
      if (words.length) words[words.length - 1].eol = true;
    }
    const round = (value: number) => Math.round(value * 100) / 100;
    return { width: round(x1 - x0), height: round(y1 - y0), words: words.map(w => [w.text, round(w.left), round(w.baseline), round(w.size), round(w.right - w.left), w.eol ? 1 : 0] as [string, number, number, number, number, number]) };
  } finally { document.close(); }
}

function unexplainedErrors(details: string[], problems: StoredProblem[]) {
  const plain = (text: string) => text.replace(/\s+/g, ' ').trim();
  return details.filter(line => line.trim() && !/==> Fatal error occurred|^Emergency stop/.test(line) && !problems.some(problem => plain(line).includes(plain(problem.message).replace(/^[^:]+:\d+: /, ''))));
}

// `problems` come from the last finished build. They are placed on the PDF
// named `problemsKey`; a failed build has no PDF of its own to place them on.
interface Build {
  tree: string; treeOrder?: number; slotKey?: string; forced?: boolean; status: ManuscriptBuild['status']; key?: string; pdf?: string; root?: string; cwd?: string; sourceDir?: string; pages?: [number, number][]; builtAt?: number; error?: string; errorReport?: ErrorReport; progress?: BuildProgress;
  problems?: StoredProblem[]; problemsKey?: string; log?: string; logFolder?: string; previewOnly?: () => boolean;
  failureId?: string; failedAt?: number; failedProject?: BuildProject;
  /** The preview mode this build was compiled with. */
  mode?: PreviewMode;
  /** Whether `pdf`/`key` is the final full-quality build or a draft preview. */
  quality?: PreviewQuality;
  /** In adaptive mode the Fast Preview build is shown while the full-quality
   *  build of the same tree compiles; its result replaces the draft unless the
   *  tree changed meanwhile (then the newer tree's build wins). */
  finalStatus?: 'building' | 'failed';
  finalFailureId?: string;
  /** The adaptive full-quality build's failure message, when it failed. */
  finalError?: string;
  finalErrorReport?: ErrorReport;
  /** An intermediate pass shown before the first complete PDF exists. */
  provisional?: boolean;
  requestedMode?: PreviewMode;
  // Stops the compilation when the paper compiles another document instead.
  stop?: AbortController;
  /** The task center entry for this build, when one was registered. */
  taskId?: string;
  /** Started by background precompilation; yields to viewed builds. */
  background?: boolean;
}

interface CachedReady {
  project: BuildProject; result: BuildInfo; pages: [number, number][]; problems: StoredProblem[];
  log?: string; mode: PreviewMode; quality: PreviewQuality; builtAt: number; requestedMode: PreviewMode;
}

interface WatchEntry {
  root: string; dirty: boolean; dirtyAt: number; generation: number; lastSnapshot: number;
  healthy: boolean; retryAt: number; closed: boolean; pending?: { tree: string; order: number }; watch?: ManuscriptWatch;
}

interface RootWatch {
  watch: ManuscriptWatch;
  subscribers: Map<string, { entry: WatchEntry; wrapper: ManuscriptWatch }>;
}

interface BuildSlot {
  key: string;
  root: string;
  document?: string;
  /** Opened without an explicit document, so later default sessions may join. */
  implicit?: boolean;
  build: Build;
  sessions: Set<string>;
  closed?: boolean;
}

// One watcher and one compiler per root/document, even when a paper has
// several document sessions open on the same working tree.
const WATCH_UNHEALTHY_POLL_MS = 1000;
function canonicalRoot(root: string) {
  const resolved = path.resolve(root);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}
function envMs(name: string) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

export class Manuscripts extends EventEmitter {
  /** Global compile/preview/conversion task registry shared with the app routes. */
  readonly taskCenter: TaskCenter;
  private reviewSnapshots = new ReviewSnapshots();
  // Notes are located and placed on PDFs off the event loop.
  private pdfReader = new PdfReader();
  private builds = new Map<string, Build>();
  private buildSlots = new Map<string, BuildSlot>();
  private buildTasks = new Set<string>();
  private readonly compileWatchdogMs: number;
  private readonly postStepTimeoutMs: number;
  private repairs = new WeakMap<Build, Promise<BuildRepairResult>>();
  // When each paper's view last asked for its manuscript: the build of a
  // manuscript on screen compiles in the foreground, others behind it.
  private viewed = new Map<string, number>();
  private oldPdfs = new Map<string, string | null>();
  // Every PDF the view may still be showing, by paper and key: each pass and
  // each finished build. The author marks the pages on screen, which a newer
  // pass may already have replaced; reading words, locating and exporting on
  // those pages must still work. Builds keep their folders (and SyncTeX) until
  // the cache is pruned days later.
  private shown = new Map<string, { pdf: string; root?: string; cwd?: string; sourceDir?: string; document?: string; mode?: PreviewMode; quality?: PreviewQuality }>();
  // The root document each paper compiles, as its latest build found it.
  private documents = new Map<string, string>();
  // Each paper's working tree, where located lines are followed to.
  private roots = new Map<string, string>();
  private placements = new Map<string, (Pick<Annotation, 'key' | 'page' | 'rect' | 'rects' | 'source'>) | null>();
  // Placed problems per problem list; a rebuild in progress shares its predecessor's list.
  private located = new WeakMap<StoredProblem[], Promise<BuildProblem[]>>();
  // One working-tree snapshot per paper at a time; a request made meanwhile
  // waits for the next one, which sees every edit made before it was asked.
  private snapshots = new Map<string, { current: Promise<{ tree: string; order: number }>; next?: Promise<{ tree: string; order: number }> }>();
  private snapshotOrder = 0;
  // Per paper, the speculative build that is running and the one wanted next.
  // The manuscript as applying a task would write it, compiling: a newer
  // prediction cancels it.
  private speculation = new Map<string, AbortController>();
  // Papers watched for edits made outside Papilot, by paper/session id.
  // `dirty` means the watcher saw a change no snapshot has taken in yet;
  // `dirtyAt` is the first event of that burst, matching the debounce's
  // maxWait; `lastSnapshot` bounds how long a clean watcher lets a state
  // read skip its working-tree snapshot before one runs as a fallback.
  private watchers = new Map<string, WatchEntry>();
  private rootWatches = new Map<string, RootWatch>();
  private watchOptions: { debounceMs?: number; maxWaitMs?: number };
  private snapshotFallbackMs: number;
  private watchSettleMs: number;
  private watchingEnabled: boolean;
  // The preview mode of this installation: Standard (default), Fast Preview
  // (graphicx draft) or Adaptive (Fast Preview, then the full-quality build).
  private previewMode: PreviewMode | undefined;
  /** The installation's preview mode, read once and kept in memory. */
  previewModeValue(): PreviewMode {
    return this.previewMode ??= readPreviewMode();
  }
  /** The preview mode as the client reads it. */
  previewModeState(): PreviewModeState {
    return { mode: this.previewModeValue() };
  }
  /** Switches the installation's preview mode and recompiles the manuscript
   *  of the given paper if its current build was made with another mode (a
   *  draft preview is not left on screen as if it were final, and a final
   *  build is not kept under Fast Preview). */
  async setPreviewMode(mode: PreviewMode, projectId?: string, root?: string): Promise<PreviewModeState> {
    if (!isPreviewMode(mode)) throw Object.assign(new Error('Choose Standard, Fast Preview or Adaptive.'), { statusCode: 400 });
    writePreviewMode(mode);
    this.previewMode = mode;
    this.emit('build-settings', projectId);
    if (projectId && root) {
      const seen = new Set<Build>();
      for (const id of new Set([projectId, ...this.projectSessions(projectId)])) {
        const build = this.builds.get(id);
        if (!build || build.previewOnly || seen.has(build) || build.requestedMode === mode) continue;
        seen.add(this.start(id, root, build.tree, build));
      }
    }
    return { mode };
  }
  // Every open event stream listens for builds.
  constructor(options: { watchDebounceMs?: number; watchMaxWaitMs?: number; snapshotFallbackMs?: number; watch?: boolean; taskCenter?: TaskCenter; compileWatchdogMs?: number; postStepTimeoutMs?: number } = {}) {
    super(); this.setMaxListeners(0);
    this.taskCenter = options.taskCenter ?? new TaskCenter();
    this.compileWatchdogMs = options.compileWatchdogMs ?? envMs('PAPILOT_COMPILE_WATCHDOG_MS') ?? 600_000;
    this.postStepTimeoutMs = options.postStepTimeoutMs ?? envMs('PAPILOT_POST_STEP_TIMEOUT_MS') ?? 120_000;
    this.watchOptions = { debounceMs: options.watchDebounceMs, maxWaitMs: options.watchMaxWaitMs };
    this.snapshotFallbackMs = options.snapshotFallbackMs ?? 30_000;
    this.watchSettleMs = (options.watchMaxWaitMs ?? WATCH_MAX_WAIT_MS) + 1000;
    this.watchingEnabled = options.watch !== false;
  }
  // Move an accessed paper to the end so eviction drops the least recently
  // used session, not merely the one inserted first.
  private touchWatch(projectId: string, entry: WatchEntry) {
    this.watchers.delete(projectId);
    this.watchers.set(projectId, entry);
  }
  private watchActive(projectId: string, entry: WatchEntry) {
    return !entry.closed && this.watchers.get(projectId) === entry;
  }
  private unsubscribeRoot(rootKey: string, projectId: string, entry: WatchEntry, wrapper: ManuscriptWatch) {
    const shared = this.rootWatches.get(rootKey);
    if (!shared) return;
    const subscription = shared.subscribers.get(projectId);
    if (subscription && subscription.entry === entry && subscription.wrapper === wrapper) shared.subscribers.delete(projectId);
    if (entry.watch === wrapper) entry.watch = undefined;
    if (!shared.subscribers.size) {
      this.rootWatches.delete(rootKey);
      void shared.watch.close().catch(() => undefined);
    }
  }
  private notifyRootDirty(rootKey: string) {
    const shared = this.rootWatches.get(rootKey);
    if (!shared) return;
    for (const [projectId, { entry }] of [...shared.subscribers]) {
      if (!this.watchActive(projectId, entry)) { shared.subscribers.delete(projectId); continue; }
      entry.pending = undefined;
      if (!entry.dirty) entry.dirtyAt = Date.now();
      entry.dirty = true; entry.generation++;
    }
  }
  private notifyRootSettled(rootKey: string) {
    const shared = this.rootWatches.get(rootKey);
    if (!shared) return;
    for (const [projectId, { entry }] of [...shared.subscribers]) {
      if (!this.watchActive(projectId, entry)) { shared.subscribers.delete(projectId); continue; }
      void this.refresh(projectId, entry.root).catch(() => undefined);
    }
  }
  private notifyRootError(rootKey: string) {
    const shared = this.rootWatches.get(rootKey);
    if (!shared) return;
    this.rootWatches.delete(rootKey);
    void shared.watch.close().catch(() => undefined);
    for (const [projectId, { entry }] of [...shared.subscribers]) {
      if (!this.watchActive(projectId, entry)) continue;
      // Fall back to polling until a client read after retryAt reopens the
      // watcher. There is no background retry timer, so a deleted directory
      // does not spin forever while nobody is looking at the paper.
      entry.healthy = false; entry.retryAt = Date.now() + this.snapshotFallbackMs;
      entry.pending = undefined;
      entry.watch = undefined;
    }
    shared.subscribers.clear();
  }
  private openWatch(projectId: string, entry: WatchEntry) {
    if (!this.watchingEnabled) return;
    const rootKey = canonicalRoot(entry.root);
    let shared = this.rootWatches.get(rootKey);
    if (!shared) {
      try {
        const watch = watchManuscript(entry.root,
          () => this.notifyRootDirty(rootKey),
          () => this.notifyRootSettled(rootKey),
          () => this.notifyRootError(rootKey),
          this.watchOptions);
        shared = { watch, subscribers: new Map() };
        this.rootWatches.set(rootKey, shared);
      } catch {
        entry.watch = undefined; entry.healthy = false; entry.retryAt = Date.now() + this.snapshotFallbackMs;
        return;
      }
    }
    const recovering = !entry.healthy && !entry.watch;
    const wrapper: ManuscriptWatch = {
      close: async () => { this.unsubscribeRoot(rootKey, projectId, entry, wrapper); },
    };
    shared.subscribers.set(projectId, { entry, wrapper });
    entry.healthy = true;
    entry.watch = wrapper;
    if (recovering) {
      // The watcher was unavailable: take one fresh snapshot on the next
      // client read instead of trusting events missed while it was down.
      entry.dirty = false; entry.dirtyAt = 0; entry.pending = undefined; entry.lastSnapshot = 0;
    }
  }
  private ensureWatch(projectId: string, root: string) {
    const existing = this.watchers.get(projectId);
    if (existing && !existing.closed && canonicalRoot(existing.root) === canonicalRoot(root)) {
      existing.root = root;
      this.touchWatch(projectId, existing);
      // Watcher recovery is deliberately client-driven: the next read after
      // retryAt retries, while fallback polling remains bounded in the meantime.
      if (this.watchingEnabled && !existing.healthy && !existing.watch && Date.now() >= existing.retryAt) this.openWatch(projectId, existing);
      return existing;
    }
    if (existing) this.closeWatch(projectId);
    const entry: WatchEntry = { root, dirty: false, dirtyAt: 0, generation: 0, lastSnapshot: 0, healthy: this.watchingEnabled, retryAt: 0, closed: false };
    this.watchers.set(projectId, entry);
    // Import probes and document sessions come and go; bound the watchers
    // to the papers most recently looked at. An evicted paper falls back
    // to snapshot polling and is watched again on its next read.
    while (this.watchers.size > 32) {
      const oldest = this.watchers.keys().next().value!;
      if (oldest === projectId) break;
      this.closeWatch(oldest);
    }
    this.openWatch(projectId, entry);
    return entry;
  }
  private closeWatch(projectId: string) {
    const entry = this.watchers.get(projectId);
    this.watchers.delete(projectId);
    if (!entry) return;
    entry.closed = true;
    entry.pending = undefined;
    const watch = entry.watch; entry.watch = undefined;
    if (watch) void watch.close().catch(() => undefined);
  }
  // A snapshot that also settles the watcher: edits the watcher reported
  // before it started are in the tree, so the paper is clean until the
  // next event. An edit reported while it ran stays dirty.
  private async snapshotTree(projectId: string, root: string) {
    const entry = this.watchers.get(projectId), generation = entry?.generation;
    const { tree, order } = await this.snapshotResult(root);
    if (entry && !entry.closed && entry.generation === generation) { entry.dirty = false; entry.dirtyAt = 0; entry.pending = undefined; entry.lastSnapshot = Date.now(); }
    return { tree, order };
  }
  private sessions = new Map<string, { projectId: string; document: string }>();
  /** An explicit document has its own preview without changing the repository's
   * selected document. Callers still use the repository ID for persisted data. */
  session(projectId: string, document?: string) {
    if (document === undefined) return projectId;
    const id = JSON.stringify([projectId, document]);
    this.sessions.set(id, { projectId, document });
    return id;
  }
  /** Pure read-only view of the cached build for a paper/document without starting a build or taking a snapshot. */
  cachedBuild(projectId: string, document?: string) {
    const candidates: string[] = [];
    if (document !== undefined) {
      const explicit = this.existingSession(projectId, document);
      candidates.push(explicit);
      if (explicit !== projectId) candidates.push(projectId);
    } else {
      candidates.push(projectId);
    }
    let chosenSession: string | null = null;
    let build: Build | undefined;
    for (const sid of candidates) {
      const candidate = this.builds.get(sid);
      if (!candidate) continue;
      const doc = candidate.key ? this.documentOf(projectId, candidate.key) : undefined;
      if (document !== undefined && doc && doc !== document) continue;
      chosenSession = sid;
      build = candidate;
      break;
    }
    if (!build || !chosenSession) return null;
    const doc = build.key ? this.documentOf(projectId, build.key) : document;
    return {
      sessionId: chosenSession,
      status: build.status,
      key: build.key ?? null,
      document: doc ?? null,
      pdf: build.pdf ?? null,
      pages: build.pages?.length ?? null,
      builtAt: build.builtAt ?? null,
      failedAt: build.failedAt ?? null,
      error: build.error ?? null,
      tree: build.tree ?? null,
      problems: build.problems ?? [],
      problemsSummary: build.problems ? countProblems(build.problems) : { errors: 0, warnings: 0, minor: 0 },
      mode: build.mode,
      quality: build.quality,
      finalStatus: build.finalStatus,
    };
  }
  /** Checks whether the cached build is ready AND matches the current working-tree snapshot. */
  async isBuildCurrent(projectId: string, root: string, document?: string): Promise<{ current: boolean; key: string | null }> {
    const cached = this.cachedBuild(projectId, document);
    if (!cached || cached.status !== 'ready' || !cached.key || !cached.tree) {
      return { current: false, key: cached?.key ?? null };
    }
    const tree = await this.snapshot(root).catch(() => null);
    return { current: Boolean(tree && tree === cached.tree), key: cached.key };
  }
  /** Triggers (or attaches to) a build and optionally waits until compilation settles on the latest working tree. */
  async runBuild(projectId: string, root: string, options: { document?: string; rebuild?: boolean; wait?: boolean } = {}) {
    const sessionId = options.document !== undefined ? this.session(projectId, options.document) : projectId;
    await this.state(sessionId, root, Boolean(options.rebuild));
    if (options.wait) {
      const deadline = Date.now() + 170_000;
      let settled = false;
      while (Date.now() < deadline) {
        const current = this.builds.get(sessionId);
        if (!current || current.status !== 'building') {
          // Re-verify working tree after build settled; if edits landed mid-build (even after a failed earlier build), compile them too.
          const latestTree = await this.snapshot(root);
          if (!current || current.tree === latestTree) {
            settled = true;
            break;
          }
          await this.state(sessionId, root, false);
        }
        await new Promise<void>(resolve => {
          const timer = setTimeout(() => { this.off('change', onChange); resolve(); }, 250);
          const onChange = (changedId?: string) => {
            if (changedId && changedId !== sessionId) return;
            clearTimeout(timer);
            this.off('change', onChange);
            resolve();
          };
          this.on('change', onChange);
        });
      }
      if (!settled) {
        throw Object.assign(new Error('Build timed out before settling on the current working tree.'), { code: 'BUILD_TIMEOUT', statusCode: 504 });
      }
    }
    return this.cachedBuild(projectId, options.document);
  }
  /** Use a registered document preview, otherwise keep the standalone selection. */
  existingSession(projectId: string, document?: string) {
    return this.projectSessions(projectId).find(id => this.sessions.get(id)?.document === document) || projectId;
  }
  /** Clears running compile tasks whose build is gone, e.g. after a lost
   *  completion event or a reconnect that still shows a stale task list. */
  reconcileTasks() {
    const live = new Set<string>();
    for (const build of this.builds.values()) {
      if (build.taskId && (build.status === 'building' || build.finalStatus === 'building')) live.add(build.taskId);
    }
    for (const slot of this.buildSlots.values()) {
      const build = slot.build;
      if (build?.taskId && !slot.closed && (build.status === 'building' || build.finalStatus === 'building')) live.add(build.taskId);
    }
    for (const task of this.taskCenter.list()) {
      if (task.status !== 'queued' && task.status !== 'running') {
        this.buildTasks.delete(task.id);
        continue;
      }
      if (!this.buildTasks.has(task.id) || live.has(task.id)) continue;
      const cause = 'The compilation task stopped reporting progress before finishing (timeout).';
      const report = buildErrorReport({
        operation: 'Compilation interrupted',
        error: new Error(cause),
        file: task.document,
        step: 'Compile',
      });
      report.message = 'The compilation stopped before it finished, so its stale running task was cleared.';
      report.next = 'Compile the document again to finish the changes.';
      this.taskCenter.fail(task.id, report.message, undefined, { report });
      this.buildTasks.delete(task.id);
    }
  }
  /** Stops every compiler this process started, also paused ones, so that
   *  nothing keeps running after Papilot quits. */
  async stop() {
    this.buildTasks.clear();
    this.taskCenter.cancelActive('Server stopped.');
    for (const projectId of [...this.watchers.keys()]) this.closeWatch(projectId);
    const stopping = Promise.all([this.reviewSnapshots.stop(), this.pdfReader.stop()]);
    const { stopAll } = await import(pathToFileURL(path.join(ENGINE, 'src/core/process.ts')).href);
    stopAll();
    await stopping;
  }
  /** Loads the PDF engine and reads Papilot's example paper with it once,
   *  before the server answers requests: compiling its WebAssembly and
   *  setting up color conversion take a few hundred milliseconds the first
   *  time, which would otherwise hold up the first PDF someone opens. */
  async warm() {
    try {
      const { PdfDocument, gitBinary } = await engine(), sample = path.join(ROOT, 'examples/papilot-paper/preview/main.pdf');
      gitBinary();
      if (!fs.existsSync(sample)) return;
      const document = new PdfDocument(sample);
      try { document.page(0); } finally { document.close(); }
    } catch { /* The first build pays for it instead. */ }
  }
  private activeRepairs = 0;
  get busyForUpdate() { return this.activeRepairs > 0 || this.reviewSnapshots.busy || [...this.builds.values()].some(build => build.status === 'building' || build.finalStatus === 'building'); }
  busyForProject(id: string) { return [id, ...this.projectSessions(id)].some(key => {
    const build = this.builds.get(key);
    return build?.status === 'building' || build?.finalStatus === 'building';
  }); }
  private projectSessions(id: string) { return [...this.sessions].filter(([, session]) => session.projectId === id).map(([key]) => key); }
  private liveSlotSessions(slot: BuildSlot) {
    const live: string[] = [];
    for (const sessionId of [...slot.sessions]) {
      if (this.builds.get(sessionId) === slot.build) live.push(sessionId);
      else slot.sessions.delete(sessionId);
    }
    return live;
  }
  private slotActive(slot: BuildSlot, build = slot.build) {
    return !slot.closed && this.buildSlots.get(slot.key) === slot && slot.build === build;
  }
  private publishSlot(slot: BuildSlot, event = 'change') {
    for (const sessionId of this.liveSlotSessions(slot)) {
      // A listener for an earlier subscriber may have removed a later one.
      if (this.builds.get(sessionId) !== slot.build) continue;
      this.emit(event, sessionId);
    }
  }
  private cancelBuildTask(build: Build | undefined, reason: string) {
    if (build?.taskId) this.taskCenter.cancel(build.taskId, reason);
  }
  private applyBuildProgress(taskId: string | undefined, progress: BuildProgress, last: { step?: BuildProgress['step']; pass?: number }) {
    if (!taskId) return;
    const stage = progress.step === 'tex' ? 'tex' : progress.step === 'bibliography' ? 'bibliography' : 'pdf';
    this.taskCenter.update(taskId, {
      status: 'running',
      stage,
      progress: { step: progress.step, pass: progress.pass, pages: progress.pages, total: progress.total },
    });
    if (last.step !== progress.step || (stage === 'tex' && last.pass !== progress.pass)) {
      last.step = progress.step; last.pass = progress.pass;
      this.taskCenter.log(taskId, 'info', stage === 'tex'
        ? (progress.pass > 0 ? `Stage: TeX pass ${progress.pass}.` : 'Stage: TeX.')
        : stage === 'bibliography' ? 'Stage: bibliography.' : 'Stage: PDF output.');
    }
  }
  private retireSlot(slot: BuildSlot) {
    if (slot.closed) return;
    if (this.buildSlots.get(slot.key) === slot) this.buildSlots.delete(slot.key);
    slot.closed = true;
    for (const sessionId of [...slot.sessions]) {
      if (this.builds.get(sessionId) === slot.build) this.builds.delete(sessionId);
    }
    slot.sessions.clear();
    this.cancelBuildTask(slot.build, 'Build cancelled.');
    slot.build?.stop?.abort();
  }
  private assignSession(slot: BuildSlot, sessionId: string, root: string, document?: string) {
    slot.sessions.add(sessionId);
    this.builds.set(sessionId, slot.build);
    this.roots.set(sessionId, root);
    const projectId = this.sessions.get(sessionId)?.projectId || sessionId;
    this.roots.set(projectId, root);
    if (document !== undefined) this.documents.set(sessionId, document);
  }
  private previewFallback(source: Build) {
    return {
      key: source.key, pdf: source.pdf, root: source.root, cwd: source.cwd, sourceDir: source.sourceDir,
      pages: source.pages, builtAt: source.builtAt, problems: source.problems, problemsKey: source.problemsKey,
      log: source.log, logFolder: source.logFolder,
    };
  }
  forgetProject(id: string) {
    const keys = [id, ...this.projectSessions(id)];
    const builds = new Set<Build>();
    const slots = new Set<BuildSlot>();
    for (const slot of this.buildSlots.values()) {
      if (keys.some(key => slot.sessions.has(key))) slots.add(slot);
    }
    for (const key of keys) {
      this.closeWatch(key);
      const build = this.builds.get(key);
      if (build) {
        builds.add(build);
        const slot = build.slotKey ? this.buildSlots.get(build.slotKey) : undefined;
        if (slot) slots.add(slot);
      }
      this.builds.delete(key); this.documents.delete(key);
      this.speculation.get(key)?.abort(); this.speculation.delete(key); this.sessions.delete(key); this.roots.delete(key); this.viewed.delete(key);
    }
    for (const slot of slots) {
      for (const key of keys) slot.sessions.delete(key);
      this.liveSlotSessions(slot);
      // Shared compilations continue for remaining subscribers; the last one
      // leaving retires the slot and cancels the compiler.
      if (!slot.sessions.size) this.retireSlot(slot);
    }
    for (const build of builds) {
      if (![...this.builds.values()].includes(build)) {
        this.cancelBuildTask(build, 'Document was removed.');
        build.stop?.abort();
      }
    }
  }

  // The caller verifies the example's source tree. An edit or explicit rebuild
  // uses Builder; the original PDF can be read before TeX is installed.
  async seedPreview(projectId: string, root: string, tree: string, pdf: string, previewOnly?: () => boolean) {
    const { PdfDocument } = await engine(), key = await this.rememberPreview(root, tree, pdf), pages = await pageSizes(PdfDocument, pdf);
    this.builds.set(projectId, { tree, status: 'ready', key, pdf, root, sourceDir: '', pages, previewOnly,
      requestedMode: this.previewModeValue(), mode: 'standard', quality: 'final',
      builtAt: (await fs.promises.stat(pdf)).mtimeMs, problems: [], problemsKey: key });
    // Not remembered with the builds: once released, edited sources must not
    // be paired with the bundled preview.
    this.roots.set(projectId, root);
    this.roots.set(this.sessions.get(projectId)?.projectId || projectId, root);
  }

  private remember(projectId: string, key: string, pdf: string, root?: string, sourceDir?: string, document?: string, cwd?: string, mode?: PreviewMode, quality?: PreviewQuality) {
    const id = `${projectId}:${key}`;
    this.shown.delete(id);
    this.shown.set(id, { pdf, root, cwd, sourceDir, document, mode, quality });
    if (this.shown.size > 200) this.shown.delete(this.shown.keys().next().value!);
    const session = this.sessions.get(projectId);
    if (session) this.remember(session.projectId, key, pdf, root, sourceDir, document, cwd, mode, quality);
  }

  private shownBuild(projectId: string, key: string) {
    for (const id of [projectId, ...this.projectSessions(projectId)]) {
      const build = this.builds.get(id);
      if (build?.pdf && build.key === key) {
        const document = this.documents.get(id);
        this.remember(id, key, build.pdf, build.root, build.sourceDir, document, build.cwd, build.mode, build.quality);
        return { pdf: build.pdf, root: build.root, cwd: build.cwd, sourceDir: build.sourceDir, document, mode: build.mode, quality: build.quality };
      }
    }
    const shown = key ? this.shown.get(`${projectId}:${key}`) : undefined;
    return shown && fs.existsSync(shown.pdf) ? shown : null;
  }

  // Demo previews live outside the compiler cache. Register their persisted
  // identities on every startup so notes from before Git installation can
  // still be placed, even after the app has restarted or the paper was edited.
  async rememberPreview(root: string, tree: string, pdf: string) {
    const key = createHash('sha256').update(tree).update(await fs.promises.readFile(pdf)).digest('hex').slice(0, 16);
    this.oldPdfs.set(`${root}:${key}`, pdf);
    return key;
  }

  // Keep the original PDF addressable while notes move from the read-only
  // demo to its first Git-backed preview.
  releasePreview(projectId: string) {
    const build = this.builds.get(projectId);
    if (!build?.previewOnly) return;
    if (build.root && build.key && build.pdf) this.oldPdfs.set(`${build.root}:${build.key}`, build.pdf);
    this.builds.delete(projectId);
  }

  // The working tree as a Git tree. Requests made while a snapshot runs share
  // the next one, which starts when it ends and so sees every edit made
  // before they asked. Each snapshot carries a monotonically increasing order
  // so an older async result can never replace a newer build.
  private snapshotResult(root: string): Promise<{ tree: string; order: number }> {
    const key = canonicalRoot(root);
    const entry = this.snapshots.get(key);
    if (entry) return entry.next ??= entry.current.then(() => undefined, () => undefined).then(() => this.takeSnapshot(key, root));
    return this.takeSnapshot(key, root);
  }
  private snapshot(root: string): Promise<string> {
    return this.snapshotResult(root).then(result => result.tree);
  }
  private takeSnapshot(key: string, root: string): Promise<{ tree: string; order: number }> {
    const order = ++this.snapshotOrder;
    const current = workingTree(root).then(tree => ({ tree, order }));
    this.snapshots.set(key, { current });
    void current.then(() => undefined, () => undefined).then(() => {
      const entry = this.snapshots.get(key);
      if (entry?.current === current && !entry.next) this.snapshots.delete(key);
    });
    return current;
  }

  // The view polls every second and a half while a build runs; Git's status
  // costs a walk of the working tree, which competes with TeX, so it is
  // read again at most every few seconds then, and after Papilot's own writes.
  // Between builds the view polls every five seconds to notice other editors:
  // the status is read again when the working tree or Git's own state moved,
  // and at least every half minute for what neither shows, such as a push
  // from a terminal changing how far the branch is ahead.
  private statuses = new Map<string, { at: number; value: Promise<GitStatus>; tree?: string; stamp?: string }>();
  private gitStatus(root: string, building: boolean, tree?: string) {
    const cached = this.statuses.get(root), age = cached ? Date.now() - cached.at : Infinity, stamp = building ? undefined : gitStamp(root);
    if (cached && (building ? age < 5000 : tree !== undefined && cached.tree === tree && cached.stamp === stamp && age < 30000)) return cached.value;
    const value = gitStatus(root);
    this.statuses.set(root, { at: Date.now(), value, tree, stamp });
    value.catch(() => { if (this.statuses.get(root)?.value === value) this.statuses.delete(root); });
    return value;
  }

  /** Finished disk cache entry for this tree, if a compatible build is ready. */
  private async cachedReady(projectId: string, root: string, tree: string, requestedMode: PreviewMode): Promise<CachedReady | undefined> {
    const started = Date.now();
    try {
      const { Builder, Repo, loadProject, PdfDocument } = await engine();
      const project = loadProject(root, undefined, this.sessions.get(projectId)?.document);
      const builder = new Builder(project, new Repo(root));
      const modes: PreviewMode[] = requestedMode === 'adaptive' ? ['standard'] : requestedMode === 'fast' ? ['fast', 'standard'] : ['standard'];
      let result: BuildInfo | null | undefined, usedMode: PreviewMode = 'standard';
      for (const candidate of modes) {
        result = await builder.cached(tree, ['full'], null, { mode: candidate });
        if (result) { usedMode = candidate; break; }
      }
      if (!result) return undefined;
      const pages = project.format === 'markdown' ? [] : await pageSizes(PdfDocument, result.pdf);
      const log = project.format === 'typst'
        ? path.join(path.dirname(result.root), 'typst.log')
        : project.format === 'latex' ? String(result.pdf).replace(/\.pdf$/, '.log') : '';
      let problems: StoredProblem[] = [];
      if (project.format !== 'latex') problems = typstProblems(result.warnings, { cwd: result.cwd, root: result.root, sourceDir: project.source_dir || '' });
      else try { problems = collectProblems(await fs.promises.readFile(log), { cwd: result.cwd, root: result.root, sourceDir: project.source_dir || '', outDir: path.dirname(result.pdf) }); } catch { /* A cached build without a readable log reports no problems. */ }
      problems.push(...unexplainedErrors(result.errors || [], problems).map((message): StoredProblem => ({ kind: 'error', severity: 'error', message: scrubLog(message, path.dirname(result.root)) })));
      const builtAt = await fs.promises.stat(result.pdf).then(stat => stat.mtimeMs).catch(() => Date.now());
      const mode: PreviewMode = usedMode === 'fast' ? 'fast' : 'standard';
      const quality: PreviewQuality = usedMode === 'fast' ? 'draft' : 'final';
      const key = previewKey(result.key, result.pdf, result.root);
      console.log(`PDF cache hit: project=${projectId} key=${key} tree=${tree.slice(0, 12)} mode=${mode} ms=${Date.now() - started}`);
      return { project, result, pages, problems, log, mode, quality, builtAt, requestedMode };
    } catch { return undefined; }
  }

  async state(projectId: string, root: string, rebuild = false): Promise<{ git: GitStatus; build: ManuscriptBuild }> {
    const current = this.builds.get(projectId), wasBuilding = current?.status === 'building';
    this.viewed.set(projectId, Date.now());
    if (wasBuilding) void engine().then(({ reprioritize }) => reprioritize()).catch(() => undefined);
    if (current?.previewOnly) {
      const matches = current.previewOnly();
      const error = rebuild || !matches ? 'Install Git to compile changes to the example paper.' : undefined;
      return { git: { branch: null, upstream: null, ahead: 0, behind: 0, files: [], head: null },
        build: { status: error ? 'failed' : 'ready', key: current.key, pages: current.pages, builtAt: current.builtAt, current: matches, version: current.key ? (matches ? 'current' : 'old') : undefined, error } };
    }
    // Polling an in-flight build needs its status, not another source snapshot.
    // Watched edits arrive after the debounce and supersede the build; snapshot
    // polling below remains for an unavailable watcher and as a bounded check
    // for missed events. Between builds a clean watcher lets this read reuse
    // the build's tree instead of snapshotting the whole working tree on every
    // poll, while a dirty one waits for its debounce instead of bypassing it.
    const watch = this.ensureWatch(projectId, root);
    const now = Date.now();
    const unhealthyPollMs = Math.min(this.snapshotFallbackMs, WATCH_UNHEALTHY_POLL_MS);
    const pollMs = watch.healthy ? this.snapshotFallbackMs : unhealthyPollMs;
    let tree: string, order: number, deferred = false;
    if (!rebuild && wasBuilding && current) {
      const age = now - watch.lastSnapshot;
      const check = watch.healthy ? (!watch.dirty && age >= this.snapshotFallbackMs) : age >= unhealthyPollMs;
      if (check) ({ tree, order } = await this.snapshotTree(projectId, root));
      else { tree = current.tree; order = current.treeOrder ?? 0; }
    } else if (!rebuild && current && watch.healthy && watch.dirty && now - watch.dirtyAt < this.watchSettleMs) {
      // An edit burst is still inside its debounce: observe the current tree
      // for this read, but leave starting the compile to the watcher timer.
      if (watch.pending === undefined) watch.pending = await this.snapshotResult(root);
      ({ tree, order } = watch.pending);
      deferred = true;
    } else if (!rebuild && current && (!watch.healthy || !watch.dirty) && now - watch.lastSnapshot < pollMs) {
      tree = current.tree; order = current.treeOrder ?? 0;
    } else {
      ({ tree, order } = await this.snapshotTree(projectId, root));
    }
    const building = this.builds.get(projectId)?.status === 'building';
    const status = await this.gitStatus(root, building, building ? undefined : tree);
    let build = this.builds.get(projectId);
    if (wasBuilding && build?.status !== 'building') {
      // The in-flight build settled while this poll waited on gitStatus;
      // inspect the working tree now instead of reporting the old build as current.
      ({ tree, order } = await this.snapshotTree(projectId, root));
      build = this.builds.get(projectId);
    }
    // A snapshot/read that began before a newer build must never replace it.
    if (build && build.tree !== tree && (build.treeOrder ?? 0) > order) {
      tree = build.tree; order = build.treeOrder ?? order; deferred = false;
    }
    // A deferred burst reports a pending compile without starting it early,
    // keeping the old PDF addressable while the observed tree is exposed.
    const pending = Boolean(build && deferred && build.tree !== tree && build.status !== 'building');
    const active = this.watchActive(projectId, watch);
    if (!active && !build) {
      return { git: status, build: { status: 'failed', current: false, tree, error: 'The project was closed.' } };
    }
    const modeChanged = build && build.requestedMode !== this.previewModeValue();
    const forceRestart = rebuild && (!build || build.tree !== tree || build.status !== 'building' || !build.forced);
    if (active && (!build || (!pending && (build.tree !== tree || forceRestart || modeChanged)))) {
      // Source unchanged and a finished PDF already on disk: publish it as
      // ready without registering a compile task or showing "compiling".
      const cached = !forceRestart && !rebuild ? await this.cachedReady(projectId, root, tree, this.previewModeValue()) : undefined;
      // Another request may have started this tree while the cache lookup ran.
      const latest = this.builds.get(projectId);
      if (cached && latest && latest !== build && latest.tree === tree && (latest.status === 'building' || latest.status === 'ready')) build = latest;
      else build = cached ? this.start(projectId, root, tree, build, false, undefined, order, false, cached) : this.start(projectId, root, tree, build, rebuild, undefined, order);
    }
    if (!build) return { git: status, build: { status: 'failed', current: false, tree, error: 'The project was closed.' } };
    const { status: state, key, pages, builtAt, failedAt, error, failureId } = build, document = key ? this.documentOf(projectId, key) : undefined;
    const isCurrent = !pending && build.tree === tree && state === 'ready' && !(watch.healthy && watch.dirty);
    // A draft stays a draft; an intermediate pass before any complete PDF has
    // no version label; every other keyed PDF is current or the last complete one.
    const draft = build.quality === 'draft' || (build.mode === 'fast' && build.quality !== 'final');
    const version: VersionState | undefined = key && !build.provisional
      ? (draft ? 'draft' : isCurrent ? 'current' : 'old')
      : undefined;
    return { git: status, build: { status: pending ? 'building' : state, key, ...(document ? { document } : {}), pages, builtAt, failedAt, error, errorReport: build.errorReport, failureId, tree: pending ? tree : build.tree, current: isCurrent, version, problems: build.problems && countProblems(build.problems), mode: build.mode, quality: build.quality, finalStatus: build.finalStatus, finalFailureId: build.finalFailureId, finalError: build.finalError, finalErrorReport: build.finalErrorReport,
      ...(!pending && (state === 'building' || build.finalStatus === 'building') && build.progress ? { progress: build.progress } : {}) } };
  }
  /** Compiles the working tree if it changed, without waiting for anyone to
   *  look: after a commit, an applied task or a Git action, the PDF is on its
   *  way before the manuscript is opened. */
  async refresh(projectId: string, root: string, options: { background?: boolean } = {}) {
    this.statuses.delete(root);
    const watch = this.ensureWatch(projectId, root);
    const { tree, order } = await this.snapshotTree(projectId, root), build = this.builds.get(projectId);
    // The project may have been forgotten or its watcher replaced while the
    // snapshot ran; do not revive it for a stale callback.
    if (!this.watchActive(projectId, watch)) return;
    // Latest wins: an edit that lands mid-compile supersedes the running
    // build instead of queueing behind it, so a burst of saves compiles
    // only the newest tree. The superseded build keeps its PDF on screen
    // through previous, and its cancellation leaves no cache folder.
    if (!build || build.tree !== tree) {
      if (build && (build.treeOrder ?? 0) > order) return;
      const cached = await this.cachedReady(projectId, root, tree, this.previewModeValue());
      if (!this.watchActive(projectId, watch)) return;
      const latest = this.builds.get(projectId);
      if (cached && latest && latest !== build && latest.tree === tree && (latest.status === 'building' || latest.status === 'ready')) return;
      this.start(projectId, root, tree, build, false, undefined, order, Boolean(options.background), cached);
    }
  }

  /** After Papilot itself wrote into the working tree: the tree it is now,
   *  compiling at once and superseding a build of an older tree. The caller
   *  recognizes the build of its write by this tree. */
  async written(projectId: string, root: string) {
    this.statuses.delete(root);
    const watch = this.ensureWatch(projectId, root);
    const { tree, order } = await this.snapshotTree(projectId, root), build = this.builds.get(projectId);
    if (this.watchActive(projectId, watch) && (!build || build.tree !== tree) && !(build && (build.treeOrder ?? 0) > order)) {
      this.start(projectId, root, tree, build, false, undefined, order);
    }
    return tree;
  }
  /** Compiles in the background what the manuscript will be once the given
   *  files are written into the working tree, such as a reviewed task that is
   *  about to be applied. When that happens, the build of the working tree is
   *  the same build, so its PDF is ready or already on its way. A build
   *  someone waits for always runs first. */
  async predict(projectId: string, root: string, files: Record<string, Buffer | null>) {
    const previous = this.speculation.get(projectId), stop = new AbortController();
    this.speculation.set(projectId, stop);
    // The prediction it replaces stops once this one waits for its own build,
    // unless both need the same.
    const replace = () => previous?.abort();
    try {
      const { Builder, Repo, loadProject } = await engine(), repo = new Repo(root);
      const tree = await this.snapshot(root), predicted = await repo.treeWithAsync(tree, files);
      if (predicted === tree || stop.signal.aborted) return replace();
      await new Builder(loadProject(root, undefined, this.sessions.get(projectId)?.document), repo).build(predicted, ['full'], null, { priority: 'background', signal: stop.signal, onKey: replace });
    } catch {
      /* A build that fails here fails again, and is reported, when it is needed. */
      replace();
    } finally {
      if (this.speculation.get(projectId) === stop) this.speculation.delete(projectId);
    }
  }

  /** The root document the paper compiles, or undefined when it has none
   *  that compiles, such as a folder with several and none chosen. */
  async document(projectId: string, root: string) {
    const known = this.documents.get(projectId);
    if (known) return known;
    try { return (await engine()).loadProject(root, undefined, this.sessions.get(projectId)?.document).main as string; } catch { return undefined; }
  }
  /** The root document whose PDF `key` is, when this process knows it: a
   *  note can only be made on such a PDF, which is never guessed. */
  documentOf(projectId: string, key: string) {
    return this.shownBuild(projectId, key)?.document;
  }

  /** Build the selected commit and a frozen working tree with the manuscript's
   * ordinary settings. The current PDF has exactly the key used by its notes. */
  async compareVersion(projectId: string, root: string, version: string, document?: string, signal?: AbortSignal): Promise<GitPdfComparison> {
    signal?.throwIfAborted();
    const currentTree = await this.snapshot(root);
    signal?.throwIfAborted();
    if ((await engine()).loadProject(root, undefined, document).format === 'markdown') {
      throw Object.assign(new Error('Visual PDF comparison is not available for Markdown documents.'), { statusCode: 400 });
    }
    const { project, old, current } = await buildHistoryPair(root, version, currentTree, document, signal);
    signal?.throwIfAborted();
    const oldKey = previewKey(old.key, old.pdf, old.root), currentKey = previewKey(current.key, current.pdf, current.root);
    const differences = old.key === current.key ? [] : await this.pdfReader.differences(old, current, project.main, project.source_dir, signal);
    signal?.throwIfAborted();
    // Historical pages have a separate read-only address. Only the working
    // snapshot joins the manuscript previews on which a note can be written.
    this.remember(JSON.stringify([projectId, root, version]), oldKey, old.pdf);
    this.roots.set(projectId, root);
    this.remember(projectId, currentKey, current.pdf, current.root, project.source_dir, project.main, current.cwd);
    return {
      oldKey, currentKey, currentTree, document: project.main,
      ...(old.errors?.length ? { oldErrors: old.errors.length } : {}),
      ...(current.errors?.length ? { currentErrors: current.errors.length } : {}),
      differences,
    };
  }

  versionPdf(projectId: string, root: string, version: string, key: string) {
    return this.pdf(JSON.stringify([projectId, root, version]), key);
  }

  async checkComparisonNote(projectId: string, root: string, key: string, tree: string, comparedDocument: string, document?: string) {
    const stale = () => Object.assign(new Error('The current draft has changed. Refresh the comparison to add annotations.'), { statusCode: 409 });
    if (this.documentOf(projectId, key) !== comparedDocument || await this.snapshot(root) !== tree) throw stale();
    const { Builder, Repo, loadProject } = await engine();
    const project = loadProject(root, undefined, document);
    if (project.main !== comparedDocument) throw stale();
    // A different compiler or a forced recompilation can replace a PDF even
    // when every source file is the same. Never authorize the older geometry.
    const build = await new Builder(project, new Repo(root)).cached(tree, ['full'], null);
    if (!build || previewKey(build.key, build.pdf, build.root) !== key) throw stale();
  }
  /** The paper compiles another of its root documents now. The PDF on screen
   *  is not an earlier version of that one, so it does not stay while the
   *  new document compiles. */
  async documentChanged(projectId: string, root: string, document: string) {
    const watch = this.ensureWatch(projectId, root);
    const { tree, order } = await this.snapshotResult(root);
    if (!this.watchActive(projectId, watch)) return;
    const previous = this.builds.get(projectId);
    if (previous?.key && previous.pdf && previous.quality !== 'draft') this.oldPdfs.set(`${root}:${previous.key}`, previous.pdf);
    // A speculative build of the document no longer compiled is not wanted either.
    this.speculation.get(projectId)?.abort(); this.speculation.delete(projectId);
    const slot = previous?.slotKey ? this.buildSlots.get(previous.slotKey) : undefined;
    this.builds.delete(projectId);
    this.documents.delete(projectId);
    if (slot) {
      slot.sessions.delete(projectId);
      this.liveSlotSessions(slot);
      // Only the last subscriber leaving this document cancels its shared build.
      if (!slot.sessions.size) this.retireSlot(slot);
    } else if (previous && ![...this.builds.values()].includes(previous)) {
      this.cancelBuildTask(previous, 'Document changed.');
      previous.stop?.abort();
    }
    this.documents.set(projectId, document);
    this.emit('build-settings', projectId);
    this.start(projectId, root, tree, undefined, false, undefined, order);
  }

  private buildSlotKey(root: string, document: string) {
    return `${canonicalRoot(root)}\0${document}`;
  }

  private adoptSlot(slot: BuildSlot, build: Build, root: string, tree: string, order: number, force: boolean, tested: boolean, project: BuildProject, previous: Build | undefined): { previous?: Build } | null {
    const slotKey = this.buildSlotKey(root, project.main);
    const incomingSessions = this.liveSlotSessions(slot);
    if (!incomingSessions.length) {
      this.retireSlot(slot);
      return null;
    }
    if (slot.key === slotKey && this.buildSlots.get(slotKey) === slot) {
      slot.root = root; slot.document = project.main;
      for (const sessionId of incomingSessions) this.assignSession(slot, sessionId, root, project.main);
      return { previous };
    }
    let target = this.buildSlots.get(slotKey);
    if (!target || target.closed || target === slot) {
      if (this.buildSlots.get(slot.key) === slot) this.buildSlots.delete(slot.key);
      slot.key = slotKey; slot.root = root; slot.document = project.main;
      build.slotKey = slotKey;
      this.buildSlots.set(slotKey, slot);
      for (const sessionId of incomingSessions) this.assignSession(slot, sessionId, root, project.main);
      return { previous };
    }
    // Two provisional starts resolved to the same root/document: keep one slot
    // and move every still-valid session to its winning build.
    const targetSessions = this.liveSlotSessions(target);
    if (!targetSessions.length) {
      this.retireSlot(target);
      if (this.buildSlots.get(slot.key) === slot) this.buildSlots.delete(slot.key);
      slot.key = slotKey; slot.root = root; slot.document = project.main;
      build.slotKey = slotKey;
      this.buildSlots.set(slotKey, slot);
      for (const sessionId of incomingSessions) this.assignSession(slot, sessionId, root, project.main);
      return { previous };
    }
    const existing = target.build;
    const existingOrder = existing.treeOrder ?? 0;
    let incomingWins = false;
    if (existing.tree !== tree || existing.requestedMode !== build.requestedMode) incomingWins = existingOrder <= order;
    else if (tested) incomingWins = existingOrder <= order;
    else if (force) incomingWins = !(existing.status === 'building' && existing.forced) && existingOrder <= order;
    // A non-forced request for the same tree joins the shared build.
    if (!incomingWins) {
      if (!target.document) target.document = project.main;
      target.implicit = target.implicit || slot.implicit;
      for (const sessionId of incomingSessions) this.assignSession(target, sessionId, root, target.document);
      if (!existing.pdf && build.pdf) Object.assign(existing, this.previewFallback(build));
      this.retireSlot(slot);
      this.publishSlot(target);
      return null;
    }
    // The incoming build supersedes the target slot's build. Abort the old
    // compiler before changing ownership so its completion cannot publish.
    if (existing.key && existing.pdf && existing.quality !== 'draft') this.oldPdfs.set(`${root}:${existing.key}`, existing.pdf);
    if (existing.status === 'building' || existing.finalStatus === 'building') {
      this.cancelBuildTask(existing, 'Superseded by a newer build.');
      existing.stop?.abort();
    }
    if (!build.pdf && existing.pdf) Object.assign(build, this.previewFallback(existing));
    else if (existing.pdf && (existing.builtAt ?? 0) > (build.builtAt ?? 0)) Object.assign(build, this.previewFallback(existing));
    for (const sessionId of targetSessions) {
      if (this.builds.get(sessionId) !== existing) continue;
      this.assignSession(slot, sessionId, root, project.main);
    }
    for (const sessionId of incomingSessions) this.assignSession(slot, sessionId, root, project.main);
    slot.implicit = slot.implicit || target.implicit;
    this.retireSlot(target);
    if (slot.key !== slotKey && this.buildSlots.get(slot.key) === slot) this.buildSlots.delete(slot.key);
    slot.key = slotKey; slot.root = root; slot.document = project.main;
    build.slotKey = slotKey;
    this.buildSlots.set(slotKey, slot);
    this.publishSlot(slot);
    const fallback = existing.pdf ? existing : previous?.pdf ? previous : existing;
    return { previous: fallback };
  }

  // Keep the previous pages visible while a newer working tree compiles.
  private start(projectId: string, root: string, tree: string, previous?: Build, force = false, tested?: { project: BuildProject; result: BuildInfo; pages: [number, number][] }, order = previous?.treeOrder ?? 0, background = false, precomputed?: CachedReady) {
    const requestedDocument = this.sessions.get(projectId)?.document;
    let slot: BuildSlot | undefined;
    const previousSlot = previous?.slotKey ? this.buildSlots.get(previous.slotKey) : undefined;
    if (previousSlot && !previousSlot.closed && previousSlot.build === previous) slot = previousSlot;
    if (!slot) {
      const candidate = this.buildSlots.get(this.buildSlotKey(root, requestedDocument ?? ''));
      if (candidate && !candidate.closed) slot = candidate;
    }
    if (!slot && requestedDocument === undefined) {
      const rootKey = canonicalRoot(root), knownDocument = this.documents.get(projectId);
      for (const candidate of this.buildSlots.values()) {
        if (!candidate.closed && candidate.implicit && canonicalRoot(candidate.root) === rootKey && (knownDocument === undefined || candidate.document === knownDocument)) { slot = candidate; break; }
      }
    }
    const current = slot?.build;
    const join = (target: BuildSlot, build: Build) => {
      this.liveSlotSessions(target);
      const watch = this.watchers.get(projectId);
      // Only a still-registered session can join. A forgotten session must not
      // be resurrected into the shared build by a late caller.
      if (!watch || !this.watchActive(projectId, watch)) return build;
      this.assignSession(target, projectId, root, requestedDocument ?? target.document);
      this.publishSlot(target);
      return build;
    };
    // An older snapshot must not replace a build of a newer working tree.
    if (slot && (slot.build.treeOrder ?? 0) > order) return join(slot, slot.build);
    if (slot && current && current.tree === tree && !tested && current.requestedMode === this.previewModeValue()) {
      // Concurrent force requests coalesce onto an already forced build for
      // the same tree. Any other force request replaces the slot's build.
      const coalesceForce = force && current.status === 'building' && current.forced;
      if (!force || coalesceForce) return join(slot, current);
    }
    if (!slot) {
      const key = this.buildSlotKey(root, requestedDocument ?? '');
      slot = { key, root, document: requestedDocument, implicit: requestedDocument === undefined, build: undefined as unknown as Build, sessions: new Set(), closed: false };
      this.buildSlots.set(key, slot);
    }
    const oldBuild = slot.build;
    if (oldBuild) {
      // A build of an older tree that is still running is superseded; its
      // async completion sees its slot/build is stale and changes nothing.
      if (oldBuild.status === 'building' || oldBuild.finalStatus === 'building') {
        this.cancelBuildTask(oldBuild, 'Superseded by a newer build.');
        oldBuild.stop?.abort();
      }
      if (oldBuild.key && oldBuild.pdf && oldBuild.quality !== 'draft') this.oldPdfs.set(`${root}:${oldBuild.key}`, oldBuild.pdf);
    } else if (previous?.status === 'building' || previous?.finalStatus === 'building') {
      this.cancelBuildTask(previous, 'Superseded by a newer build.');
      previous.stop?.abort();
    }
    const base = oldBuild ?? previous;
    if (precomputed) {
      const { project, result, pages, problems, log, mode, quality, builtAt } = precomputed;
      const document = project.main, slotKey = this.buildSlotKey(root, document), target = this.buildSlots.get(slotKey);
      if (!target || target === slot || target.closed) {
        const key = previewKey(result.key, result.pdf, result.root);
        if (this.buildSlots.get(slot.key) === slot) this.buildSlots.delete(slot.key);
        slot.key = slotKey; slot.root = root; slot.document = document;
        const ready: Build = {
          tree, treeOrder: order, slotKey, forced: false, status: 'ready', stop: new AbortController(),
          requestedMode: precomputed.requestedMode, mode, quality, key, pdf: result.pdf, root: result.root, cwd: result.cwd,
          sourceDir: project.source_dir || '', pages, builtAt, problems, problemsKey: key,
          log: log && fs.existsSync(log) ? log : undefined, logFolder: path.dirname(result.root),
        };
        slot.build = ready;
        const kept = new Set<string>([projectId]);
        for (const sessionId of slot.sessions) {
          if (oldBuild ? this.builds.get(sessionId) === oldBuild : sessionId === projectId) kept.add(sessionId);
        }
        slot.sessions = kept;
        for (const sessionId of [...kept]) {
          this.assignSession(slot, sessionId, root, requestedDocument ?? document);
          this.documents.set(sessionId, document);
          this.remember(sessionId, key, result.pdf, result.root, project.source_dir || '', document, result.cwd, mode, quality);
        }
        this.buildSlots.set(slotKey, slot);
        this.publishSlot(slot);
        return ready;
      }
    }
    const build: Build = {
      tree, treeOrder: order, slotKey: slot.key, forced: force, status: 'building', stop: new AbortController(),
      requestedMode: this.previewModeValue(), mode: base?.mode, quality: base?.quality,
      key: base?.key, pdf: base?.pdf, root: base?.root, cwd: base?.cwd, sourceDir: base?.sourceDir,
      pages: base?.pages, builtAt: base?.builtAt, provisional: base?.provisional,
      problems: base?.problems, problemsKey: base?.problemsKey,
      log: base?.log, logFolder: base?.logFolder, ...(background ? { background: true } : {}),
    };
    build.taskId = this.taskCenter.begin({
      projectId: this.sessions.get(projectId)?.projectId || projectId,
      document: requestedDocument ?? this.documents.get(projectId) ?? 'document',
      type: 'compile',
      status: 'queued',
      stage: 'preparing',
      ...(background ? { background: true } : {}),
    }).id;
    this.buildTasks.add(build.taskId);
    slot.build = build;
    slot.root = root;
    if (requestedDocument !== undefined) slot.document ??= requestedDocument;
    const kept = new Set<string>([projectId]);
    for (const sessionId of slot.sessions) {
      if (oldBuild ? this.builds.get(sessionId) === oldBuild : sessionId === projectId) kept.add(sessionId);
    }
    slot.sessions = kept;
    for (const sessionId of [...kept]) {
      this.assignSession(slot, sessionId, root, requestedDocument ?? slot.document);
    }
    previous = base;
    this.publishSlot(slot);
    void (async () => {
      let project: BuildProject | undefined;
      let watchdogTimer: NodeJS.Timeout | undefined;
      let timedOut = false;
      let watchdogStep: BuildProgress['step'] | undefined;
      let timeoutMs = 0;
      let watchdogReject: ((error: Error) => void) | undefined;
      const watchdogTimeout = new Promise<never>((_, reject) => { watchdogReject = reject; });
      watchdogTimeout.catch(() => undefined);
      const clearWatchdog = () => { if (watchdogTimer) clearTimeout(watchdogTimer); watchdogTimer = undefined; };
      const watchTimeout = <T>(promise: Promise<T>) => {
        promise.catch(() => undefined);
        return Promise.race([promise, watchdogTimeout]);
      };
      let phase: 'compile' | 'post' | 'final' = 'compile';
      const armWatchdog = (type: 'compile' | 'post', step?: BuildProgress['step']) => {
        const ms = type === 'post' ? this.postStepTimeoutMs : this.compileWatchdogMs;
        if (!(ms > 0)) return;
        clearWatchdog();
        watchdogStep = step;
        timeoutMs = ms;
        watchdogTimer = setTimeout(() => {
          watchdogTimer = undefined;
          if (!this.slotActive(slot, build)) return;
          timedOut = true;
          const seconds = Math.max(1, Math.round(ms / 1000));
          const message = type === 'post'
            ? `Compilation finished and the PDF was produced, but finalizing the preview timed out after ${seconds} seconds.`
            : step === 'pdf'
              ? `Compilation timed out after the PDF output stage (${seconds} seconds) without finishing.`
              : `Compilation timed out without progress for ${seconds} seconds without finishing.`;
          build.stop?.abort();
          watchdogReject?.(Object.assign(new Error(message), { name: 'BuildTimeoutError' }));
        }, ms);
        watchdogTimer.unref?.();
      };
      let readyResult: BuildInfo | undefined;
      let readyPages: [number, number][] | undefined;
      let readyKey: string | undefined;
      let readyMode: PreviewMode | undefined;
      let readyQuality: PreviewQuality | undefined;
      try {
        const { Builder, Repo, loadProject, PdfDocument } = await engine();
        if (!this.slotActive(slot, build)) return;
        // Use the document captured when the session asked, not a later lookup:
        // the initiating session may already have been forgotten while other
        // subscribers still share this slot.
        project = tested?.project ?? loadProject(root, undefined, requestedDocument);
        if (!this.slotActive(slot, build)) return;
        const adopted = this.adoptSlot(slot, build, root, tree, order, force, Boolean(tested), project, previous);
        if (!adopted) return;
        previous = adopted.previous;
        if (!this.slotActive(slot, build)) return;
        for (const sessionId of this.liveSlotSessions(slot)) {
          this.documents.set(sessionId, project.main);
          this.roots.set(sessionId, root);
          this.roots.set(this.sessions.get(sessionId)?.projectId || sessionId, root);
        }
        this.taskCenter.update(build.taskId, { document: project.main });
        this.taskCenter.log(build.taskId, 'info', `Building ${path.posix.basename(project.main)} (${project.format}).`);
        const startedAt = Date.now();
        const lastProgress: { step?: BuildProgress['step']; pass?: number } = {};
        let lastState = '';
        const sizes = (pdf: string) => pageSizes(PdfDocument, pdf);
        const liveSessions = () => this.liveSlotSessions(slot);
        // A pass that latexmk follows with more work already shows the edit;
        // its pages replace the previous PDF while references settle.
        const pass = async (preview: { pdf: string; root: string; cwd?: string }) => {
          if (!this.slotActive(slot, build) || build.status !== 'building') return;
          const pages = await sizes(preview.pdf), key = createHash('sha256').update(preview.pdf).digest('hex').slice(0, 16);
          if (!this.slotActive(slot, build) || build.status !== 'building') return;
          this.oldPdfs.set(`${root}:${key}`, preview.pdf);
          for (const sessionId of liveSessions()) {
            this.remember(sessionId, key, preview.pdf, preview.root, project!.source_dir || '', project!.main, preview.cwd);
          }
          Object.assign(build, { key, mode: 'standard', quality: 'final', provisional: true, pdf: preview.pdf, root: preview.root, cwd: preview.cwd, sourceDir: project!.source_dir || '', pages, builtAt: Date.now() });
          this.publishSlot(slot);
        };
        const mode = !tested && project.format === 'latex' ? build.requestedMode ?? 'standard' : 'standard';
        let finalBuild: Promise<BuildInfo> | undefined;
        const first = tested?.result ?? await watchTimeout(new Builder(project, new Repo(root)).build(tree, ['full'], null, {
          force, mode,
          onState: state => {
            if (!this.slotActive(slot, build)) return;
            if (state === 'queued') {
              this.taskCenter.update(build.taskId, { status: 'queued', stage: 'queued' });
              if (lastState !== 'queued') this.taskCenter.log(build.taskId, 'info', 'Waiting for an available compiler slot.');
            } else {
              this.taskCenter.update(build.taskId, { status: 'running', stage: 'compiling' });
              if (lastState !== 'running') this.taskCenter.log(build.taskId, 'info', 'Compiler slot acquired.');
              if (phase !== 'post') armWatchdog('compile');
            }
            lastState = state;
          },
          afterPreview: (_draft, promise) => {
            finalBuild = promise;
            // A final build can fail before the draft PDF has been measured.
            void promise.catch(() => undefined);
          },
          signal: build.stop!.signal,
          priority: () => {
            const viewed = liveSessions().reduce((latest, sessionId) => Math.max(latest, this.viewed.get(sessionId) ?? 0), 0);
            return viewed && Date.now() - viewed < 15000 ? 'foreground' : background ? 'background' : 'normal';
          },
          // Keep the last complete PDF on screen while a newer tree compiles;
          // only a first build without a complete version shows its passes.
          pass: mode !== 'standard' ? undefined : (preview: { pdf: string; root: string; cwd?: string }) => {
            if (build.key && !build.provisional) return;
            void pass(preview).catch(() => undefined);
          },
          progress: (progress: Omit<BuildProgress, 'startedAt'>) => {
            if (!this.slotActive(slot, build) || (build.status !== 'building' && build.finalStatus !== 'building')) return;
            build.progress = { ...progress, startedAt };
            this.applyBuildProgress(build.taskId, build.progress, lastProgress);
            if (phase !== 'post') armWatchdog('compile', progress.step);
            this.publishSlot(slot);
          },
        }));
        const publish = async (result: BuildInfo, mode: PreviewMode) => {
          const quality: PreviewQuality = result.mode === 'fast' || mode === 'fast' || (mode === 'adaptive' && finalBuild) ? 'draft' : 'final';
          const adapting = mode === 'adaptive' && quality === 'draft' && finalBuild;
          readyResult = result; readyMode = mode; readyQuality = quality;
          if (!this.slotActive(slot, build) || timedOut) return;
          if (quality === 'final') this.taskCenter.log(build.taskId, 'info', 'PDF ready; preparing preview.');
          // A Markdown document's build is its source, rendered as a page without pages.
          const pages = tested?.pages ?? (project!.format === 'markdown' ? [] : await sizes(result.pdf));
          if (!this.slotActive(slot, build) || timedOut) return;
          readyPages = pages;
          const key = previewKey(result.key, result.pdf, result.root);
          readyKey = key;
          const sessions = liveSessions();
          if (!sessions.length) { this.retireSlot(slot); return; }
          for (const sessionId of sessions) {
            this.remember(sessionId, key, result.pdf, result.root, project!.source_dir || '', project!.main, result.cwd, mode, quality);
          }
          const log = project!.format === 'typst'
            ? path.join(path.dirname(result.root), 'typst.log')
            : project!.format === 'latex'
              ? String(result.pdf).replace(/\.pdf$/, '.log')
              : '';
          let problems: StoredProblem[] = [];
          // Typst reports its warnings itself; TeX writes them to its log.
          if (project!.format !== 'latex') problems = typstProblems(result.warnings, { cwd: result.cwd, root: result.root, sourceDir: project!.source_dir || '' });
          else try { problems = collectProblems(await fs.promises.readFile(log), { cwd: result.cwd, root: result.root, sourceDir: project!.source_dir || '', outDir: path.dirname(result.pdf) }); } catch { /* A build without a readable log reports no problems. */ }
          problems.push(...unexplainedErrors(result.errors || [], problems).map((message): StoredProblem => ({ kind: 'error', severity: 'error', message: scrubLog(message, path.dirname(result.root)) })));
          if (!this.slotActive(slot, build) || timedOut) return;
          Object.assign(build, { status: 'ready', key, mode, quality, provisional: undefined, progress: undefined, finalStatus: adapting ? 'building' : undefined, pdf: result.pdf, root: result.root, cwd: result.cwd, sourceDir: project!.source_dir || '', pages, builtAt: Date.now(), error: undefined, errorReport: undefined, finalErrorReport: undefined, problems, problemsKey: key, log: log && fs.existsSync(log) ? log : undefined, logFolder: path.dirname(result.root) });
          // Place the problems now, so the list is ready when someone opens it.
          if (problems.length) {
            const target = liveSessions()[0];
            if (target) void this.problems(target).catch(() => undefined);
          }
          this.taskCenter.update(build.taskId, { status: 'running', stage: 'finalizing' });
          if (adapting) {
            this.taskCenter.log(build.taskId, 'info', 'Fast Preview ready; compiling the full-quality PDF.');
          } else {
            const counts = countProblems(problems);
            this.taskCenter.log(build.taskId, 'info', `Result: ${quality} output, ${pages.length} page${pages.length === 1 ? '' : 's'}, ${counts.errors} error${counts.errors === 1 ? '' : 's'}, ${counts.warnings} warning${counts.warnings === 1 ? '' : 's'}.`);
            this.taskCenter.succeed(build.taskId, 'Compilation finished.');
          }
          this.publishSlot(slot);
        };
        phase = 'post';
        armWatchdog('post');
        await watchTimeout(publish(first, mode));
        clearWatchdog();
        if (!finalBuild || !this.slotActive(slot, build)) { phase = 'compile'; return; }
        try {
          phase = 'final';
          armWatchdog('compile');
          const final = await watchTimeout(finalBuild);
          if (final.mode && final.mode !== 'standard') throw new Error('Expected a full-quality PDF.');
          phase = 'post';
          armWatchdog('post');
          await watchTimeout(publish(final, 'standard'));
          clearWatchdog();
          phase = 'compile';
        } catch (error) {
          if (timedOut || phase === 'post') throw error;
          if (!this.slotActive(slot, build)) return;
          const detail = error as { message?: string; details?: string[]; log?: string };
          const message = [detail.message, ...(detail.details || [])].filter(Boolean).join('\n') || 'The full-quality build could not be compiled.';
          let logExcerpt: string | undefined;
          if (detail.log) try { logExcerpt = fs.readFileSync(detail.log, 'utf8').slice(-4000); } catch { /* the kept log may be gone */ }
          const report = buildErrorReport({
            operation: 'Compilation failed',
            error,
            message: detail.message || 'The full-quality build could not be compiled.',
            details: detail.details,
            logExcerpt,
            root,
            file: project?.main || requestedDocument || this.documents.get(projectId),
            step: 'Compile',
          });
          Object.assign(build, { finalStatus: 'failed', finalFailureId: randomUUID(), finalError: message, finalErrorReport: report, progress: undefined });
          this.taskCenter.fail(build.taskId, report.message, undefined, { paths: [root], report });
          this.publishSlot(slot);
          clearWatchdog();
        }
      } catch (error) {
        clearWatchdog();
        if (!this.slotActive(slot, build)) return;
        build.stop?.abort();
        const detail = error as { message?: string; details?: string[]; log?: string };
        const timeoutSeconds = Math.max(1, Math.round(timeoutMs / 1000));
        const compileTimeoutMessage = watchdogStep === 'pdf'
          ? `Compilation timed out after the PDF output stage (${timeoutSeconds} seconds). The compiler was stopped.`
          : `Compilation timed out without progress for ${timeoutSeconds} seconds. The compiler was stopped.`;
        const message = timedOut
          ? compileTimeoutMessage
          : [detail.message, ...(detail.details || [])].filter(Boolean).join('\n') || 'The manuscript could not be compiled.';
        if (phase === 'post') {
          const result = readyResult, seconds = Math.max(1, Math.round(timeoutSeconds));
          const showResult = Boolean(result && readyPages && readyKey);
          const timeoutError = Object.assign(new Error(`Finalizing the preview timed out after ${seconds} seconds.`), { name: 'BuildTimeoutError' });
          const report = buildErrorReport({
            operation: 'Compilation finished, but preview finalization failed',
            error: timedOut ? timeoutError : error,
            message: timedOut ? timeoutError.message : detail.message || 'Preview finalization failed.',
            details: detail.details,
            root,
            file: project?.main || requestedDocument || this.documents.get(projectId),
            step: 'Preview finalization',
          });
          if (timedOut) {
            report.kind = 'timeout';
            report.message = showResult
              ? `The PDF was produced, but finalizing the preview timed out after ${seconds} seconds. The compiled PDF was kept and the compiler slot was released.`
              : `The PDF was produced, but finalizing the preview timed out after ${seconds} seconds. The compiler slot was released.`;
            report.next = showResult ? 'The compiled PDF is available. Compile again to refresh its preview.' : 'Compile again to finish the preview.';
          } else {
            report.message = `The PDF was produced, but finalizing the preview failed. ${report.message}`;
            report.next = showResult ? 'The compiled PDF is available. Compile again to refresh its preview.' : 'Compile again to finish the preview.';
          }
          if (showResult) {
            const key = readyKey!, pages = readyPages!, sessions = this.liveSlotSessions(slot);
            if (!sessions.length) { this.retireSlot(slot); return; }
            for (const sessionId of sessions) this.remember(sessionId, key, result!.pdf, result!.root, project?.source_dir || '', project?.main, result!.cwd, readyMode ?? 'standard', readyQuality ?? 'final');
            Object.assign(build, { key, pdf: result!.pdf, root: result!.root, cwd: result!.cwd, sourceDir: project?.source_dir || '', pages, builtAt: Date.now(), mode: readyMode ?? 'standard', quality: readyQuality ?? 'final', provisional: undefined, finalStatus: undefined, finalFailureId: undefined, finalError: undefined, finalErrorReport: undefined, progress: undefined, problems: [], problemsKey: undefined, log: undefined, logFolder: undefined });
          } else {
            Object.assign(build, { key: previous?.key, pdf: previous?.pdf, root: previous?.root, cwd: previous?.cwd, sourceDir: previous?.sourceDir, pages: previous?.pages, builtAt: previous?.builtAt, mode: previous?.mode, quality: previous?.quality, provisional: previous?.provisional, finalStatus: undefined, finalFailureId: undefined });
          }
          const shown = build.problemsKey && build.problemsKey === build.key ? (build.problems || []).filter(problem => problem.severity !== 'error') : [];
          Object.assign(build, { status: 'failed', failureId: randomUUID(), failedAt: Date.now(), failedProject: project, error: report.message, errorReport: report, problems: showResult ? [] : shown, problemsKey: !showResult && shown.length ? build.problemsKey : undefined });
          this.taskCenter.fail(build.taskId, report.message, undefined, { paths: [root], report });
          this.publishSlot(slot);
          return;
        }
        // The engine keeps latexmk's transcript and the TeX log of a failed
        // build; its sources are gone, so files resolve in the working tree.
        let problems: StoredProblem[] = [];
        if (project && project.format !== 'latex') problems = typstProblems(detail.details || [], { cwd: path.join(root, project.doc_dir || '.'), root: path.join(root, project.source_dir || '.'), sourceDir: project.source_dir || '' }).map(({ source: _source, ...problem }) => problem);
        else if (detail.log && project) try {
          const kept = await fs.promises.readFile(detail.log), marker = Buffer.from('\n\n--- TeX log ---\n'), at = kept.indexOf(marker);
          // TeX stopped in its first pass, before references resolve, so only
          // the errors of a failed run mean anything.
          if (at >= 0) problems = collectProblems(kept.subarray(at + marker.length), { cwd: path.join(root, project.doc_dir || '.'), root: path.join(root, project.source_dir || '.'), sourceDir: project.source_dir || '' })
            .filter(problem => problem.severity === 'error').map(({ source: _source, ...problem }) => problem);
        } catch { /* Fall back to the compiler's own message below. */ }
        // BibTeX, Biber, latexmk and helper programs fail outside the TeX log;
        // whatever the compiler said that the parsed errors do not cover stays.
        const unexplained = unexplainedErrors(detail.details || [], problems);
        const logFolder = detail.log && project ? path.join(project.state, 'cache/builds', path.basename(detail.log, '.log')) : undefined;
        if (!problems.length || unexplained.length) problems.push({ kind: 'error', severity: 'error', message: scrubLog([...(problems.length ? [] : [timedOut ? message : detail.message || 'The manuscript could not be compiled.']), ...unexplained].join('\n'), logFolder) });
        // The previous PDF stays on screen, and so do its warnings and places;
        // a pass of this build that was shown went with its folder. A newer
        // tree's build is never replaced by an older build's failure.
        Object.assign(build, { key: previous?.key, pdf: previous?.pdf, root: previous?.root, cwd: previous?.cwd, sourceDir: previous?.sourceDir, pages: previous?.pages, builtAt: previous?.builtAt, mode: previous?.mode, quality: previous?.quality, provisional: previous?.provisional, finalStatus: undefined, finalFailureId: undefined });
        const shown = build.problemsKey && build.problemsKey === build.key ? (build.problems || []).filter(problem => problem.severity !== 'error') : [];
        Object.assign(build, { status: 'failed', failureId: randomUUID(), failedAt: Date.now(), failedProject: project, error: message, problems: [...problems, ...shown], problemsKey: shown.length ? build.problemsKey : undefined, log: detail.log && fs.existsSync(detail.log) ? detail.log : undefined, logFolder });
        const taskDetails = [...(detail.details ?? [])];
        if (!taskDetails.length) taskDetails.push(...problems.filter(problem => problem.severity === 'error').map(problem => problem.message));
        let logExcerpt: string | undefined;
        if (detail.log) try { logExcerpt = fs.readFileSync(detail.log, 'utf8').slice(-4000); } catch { /* the kept log may be gone */ }
        const report = timedOut
          ? (() => {
              const seconds = Math.max(1, Math.round(timeoutMs / 1000), 1);
              const afterPdf = watchdogStep === 'pdf';
              const timeoutError = Object.assign(new Error(compileTimeoutMessage), { name: 'BuildTimeoutError' });
              const report = buildErrorReport({
                operation: afterPdf ? 'Compilation timed out after PDF output' : 'Compilation timed out',
                error: timeoutError,
                message: timeoutError.message,
                root,
                file: project?.main || requestedDocument || this.documents.get(projectId),
                step: afterPdf ? 'PDF output' : 'Compile',
              });
              report.kind = 'timeout';
              report.message = readyResult
                ? `A draft PDF was produced, but the full-quality build timed out${afterPdf ? ' after the PDF output stage' : ''} (${seconds} seconds). The compiler was stopped.`
                : compileTimeoutMessage;
              report.next = 'Compile again to finish building.';
              return report;
            })()
          : buildErrorReport({
              operation: 'Compilation failed',
              error,
              message: detail.message || 'The manuscript could not be compiled.',
              details: taskDetails,
              logExcerpt,
              root,
              file: project?.main || requestedDocument || this.documents.get(projectId),
              step: 'Compile',
            });
        build.errorReport = report;
        this.taskCenter.fail(build.taskId, report.message, undefined, { paths: [root], report });
        if (!this.slotActive(slot, build)) return;
        this.publishSlot(slot);
      } finally {
        clearWatchdog();
        if (build.taskId) this.buildTasks.delete(build.taskId);
      }
    })();
    return build;
  }

  // Old annotations keep their saved content. Only their proven PDF position
  // changes; ambiguous or missing content stays on the earlier version.
  async reanchor(projectId: string, root: string, notes: Annotation[]): Promise<Annotation[]> {
    // The pages on screen, including a pass of a build still running.
    const build = this.builds.get(projectId);
    if (!build?.pdf || !build.key || !notes.some(note => note.key !== build.key)) return notes;
    // Every poll asks again; placements already checked need no PDF opened.
    const cacheKey = (note: Annotation) => JSON.stringify([projectId, build.key, note.key, note.page, note.rect, note.rects, note.quote]);
    if (notes.every(note => note.key === build.key || this.placements.has(cacheKey(note))))
      return notes.map(note => { const placement = note.key === build.key ? null : this.placements.get(cacheKey(note)); return placement ? { ...note, ...placement } : note; });
    // Placing reads every page of a long PDF between other requests; a poll
    // that arrives meanwhile shares the work instead of repeating it.
    const batch = JSON.stringify([projectId, build.key, notes.map(note => cacheKey(note))]);
    let placing = this.reanchoring.get(batch);
    if (!placing) {
      placing = this.place(projectId, root, notes, build.pdf, build.key, cacheKey);
      this.reanchoring.set(batch, placing);
      void placing.then(() => undefined, () => undefined).then(() => this.reanchoring.delete(batch));
    }
    return placing;
  }
  private reanchoring = new Map<string, Promise<Annotation[]>>();
  private async place(projectId: string, root: string, notes: Annotation[], pdfFile: string, buildKey: string, cacheKey: (note: Annotation) => string): Promise<Annotation[]> {
    // Markdown builds hold the source file directly: follow each note's source
    // lines (or unique quote) into the newer snapshot instead of reading a PDF.
    if (MARKDOWN_FILE.test(pdfFile)) {
      const { opcodesWithin } = await engine();
      const newLines = (await fs.promises.readFile(pdfFile, 'utf8')).replace(/\r\n?/g, '\n').split('\n');
      const file = this.documentOf(projectId, buildKey) || path.basename(pdfFile);
      const oldCache = new Map<string, string[] | null>();
      for (const note of notes) {
        const key = cacheKey(note);
        if (note.key === buildKey || this.placements.has(key)) continue;
        let nextLines: [number, number] | null = null;
        if (note.source?.lines) {
          if (!oldCache.has(note.key)) {
            const oldPath = await this.cachedPdf(root, note.key).catch(() => null);
            const oldText = oldPath && fs.existsSync(oldPath) ? await fs.promises.readFile(oldPath, 'utf8').catch(() => null) : null;
            oldCache.set(note.key, oldText !== null ? oldText.replace(/\r\n?/g, '\n').split('\n') : null);
          }
          const oldLines = oldCache.get(note.key);
          if (oldLines) {
            const ops = opcodesWithin(oldLines, newLines, 1000);
            nextLines = ops && followMarkdownLines(ops, note.source.lines, newLines, note.quote);
          }
        }
        if (!nextLines && note.quote) nextLines = findMarkdownQuoteLines(newLines, note.quote);
        this.placements.set(key, nextLines ? {
          key: buildKey,
          page: 0,
          rect: markdownLineRect(nextLines, newLines.length),
          rects: undefined,
          source: { file: note.source?.file || file, lines: nextLines, excerpt: sourceExcerpt(pdfFile, nextLines) },
        } : null);
      }
      const output = notes.map(note => {
        const placement = note.key === buildKey ? null : this.placements.get(cacheKey(note));
        return placement ? { ...note, ...placement } : note;
      });
      if (this.placements.size > 2000) this.placements.clear();
      if (this.oldPdfs.size > 500) this.oldPdfs.clear();
      return this.builds.get(projectId)?.key === buildKey ? output : notes;
    }
    // Each note to place, with the earlier PDF it was written on.
    const wanted = new Map<string, { note: Annotation; previous: string | null }>();
    for (const note of notes) {
      const key = cacheKey(note);
      if (note.key === buildKey || this.placements.has(key) || wanted.has(key)) continue;
      wanted.set(key, { note, previous: await this.cachedPdf(root, note.key).catch(() => null) });
    }
    const readable = [...wanted.values()].filter((entry): entry is { note: Annotation; previous: string } => entry.previous !== null);
    const matches = await this.pdfReader.place(pdfFile, readable), found = new Map(readable.map((entry, index) => [entry.note, matches[index]]));
    for (const [key, { note }] of wanted) {
      let placement: Pick<Annotation, 'key' | 'page' | 'rect' | 'rects' | 'source'> | null = null;
      const match = found.get(note);
      if (match) try {
        const { source } = await this.locate(projectId, buildKey, match.page, match.rect, match.rects, note.quote);
        placement = { ...match, key: buildKey, source };
      } catch { /* Keep the annotation intact when its position cannot be verified. */ }
      this.placements.set(key, placement);
    }
    const output = notes.map(note => {
      const placement = note.key === buildKey ? null : this.placements.get(cacheKey(note));
      return placement ? { ...note, ...placement } : note;
    });
    if (this.placements.size > 2000) this.placements.clear();
    if (this.oldPdfs.size > 500) this.oldPdfs.clear();
    return this.builds.get(projectId)?.key === buildKey ? output : notes;
  }

  // Every problem of the last finished build, placed on its PDF when there is
  // one. Placing runs SyncTeX per problem, once per build.
  async problems(projectId: string): Promise<ManuscriptProblems> {
    const build = this.builds.get(projectId);
    if (!build?.problems) return { status: build?.status || 'building', problems: [], log: Boolean(build?.log) };
    const { problems, problemsKey: key, pdf, failureId } = build;
    // In adaptive mode a failed full-quality build is reported beside the draft preview's problems.
    const finalFailure = build.finalStatus === 'failed' ? { finalFailureId: build.finalFailureId } : {};
    if (!problems.length || !key || key !== build.key || !pdf || MARKDOWN_FILE.test(pdf)) return { status: build.status, failureId, ...finalFailure, problems: sortProblems(problems.map(({ source: _source, occurrence: _occurrence, ...problem }) => problem)), log: Boolean(build.log) };
    let placed = this.located.get(problems);
    if (!placed) {
      placed = (async () => {
        const { PdfDocument } = await engine();
        // Most problems need only a page's size; its text, which takes up to
        // a hundred milliseconds to read on a busy page, is read when a
        // missing reference or citation is searched for on it.
        const document = new PdfDocument(pdf);
        try {
          return sortProblems(await locateProblems(problems, pdf, page =>
            Number.isInteger(page) && page >= 0 && page < document.length ? document.page(page) : null,
          undefined, { root: build.root, cwd: build.cwd }));
        } finally { document.close(); }
      })();
      placed.catch(() => this.located.delete(problems));
      this.located.set(problems, placed);
    }
    return { status: build.status, key, failureId, ...finalFailure, problems: await placed, log: Boolean(build.log) };
  }

  log(projectId: string) {
    const build = this.builds.get(projectId);
    if (!build?.log || !fs.existsSync(build.log)) throw Object.assign(new Error('There is no compilation log yet.'), { statusCode: 404 });
    return scrubLog(fs.readFileSync(build.log, 'utf8'), build.logFolder);
  }

  repair(projectId: string, root: string, failureId: string, diagnose: (prompt: string) => Promise<string>): Promise<BuildRepairResult> {
    const failed = this.builds.get(projectId);
    const stale = () => Object.assign(new Error('The manuscript build changed. Check the latest compilation problems.'), { statusCode: 409 });
    if (failed?.status !== 'failed' || failed.failureId !== failureId) throw stale();
    const { tree, failedProject: project } = failed;
    const pending = this.repairs.get(failed);
    if (pending) return pending;
    const checkCurrent = async () => {
      if (this.builds.get(projectId) !== failed || await this.snapshot(root) !== tree || this.builds.get(projectId) !== failed) throw stale();
    };
    this.activeRepairs++;
    const repair = (async (): Promise<BuildRepairResult> => {
      const { Builder, BuildError, Repo, config, PdfDocument } = await engine();
      const { ENGINES, loadBuildDocuments, loadProject, readBuildOverrides, readSettings, saveBuildOverrides, signature } = config;
      const { which } = await import(pathToFileURL(path.join(ENGINE, 'src/core/process.ts')).href) as typeof import('../../engine/src/core/process.ts');
      const repo = new Repo(root), defaults = readSettings(root), saved = readBuildOverrides(root, defaults);
      let documents: ReturnType<typeof loadBuildDocuments> | undefined = project;
      if (!documents) try { documents = loadBuildDocuments(root, defaults, saved.ignoreLatexmkrc); }
      catch { /* An unresolved main document still permits diagnosis and advice. */ }
      const checkSettings = () => {
        if (JSON.stringify(readSettings(root)) !== JSON.stringify(defaults) || JSON.stringify(readBuildOverrides(root)) !== JSON.stringify(saved)) throw stale();
      };
      const entries = (await repo.entriesAsync(tree)).filter(entry => entry.mode.startsWith('100'));
      const candidates = entries.filter(entry => /\.tex$/i.test(entry.file)).map(entry => entry.file).slice(0, 80);
      const errors = (failed.problems || []).filter(problem => problem.severity === 'error');
      const focus = new Set([documents?.main, ...errors.map(problem => problem.file)]);
      const small = new Set(entries.filter(entry => entry.size <= 100_000 && /\.(tex|sty|cls|bib)$/i.test(entry.file)).map(entry => entry.file));
      const files = [...focus].filter((file): file is string => Boolean(file && small.has(file))).slice(0, 6);
      const blobs = await repo.blobsAsync(tree, files);
      const excerpts = files.map(file => {
        const lines = blobs[file]?.toString('utf8').split('\n') || [];
        const line = errors.find(problem => problem.file === file && problem.line)?.line ?? 1;
        const start = Math.max(0, line - 5);
        return { file, line: start + 1, text: lines.slice(start, start + 14).join('\n').slice(0, 1600) };
      });
      const { main, latexmkrc } = documents || {}, { engine: compiler, source_dir } = project || {};
      const prompt = JSON.stringify({ platform: process.platform, installedEngines: ENGINES.filter(name => which(name)), latexmkInstalled: Boolean(which('latexmk')),
        settings: { main, engine: compiler, source_dir, latexmkrc, ...saved }, candidates, excerpts, error: scrubLog(failed.error || '', failed.logFolder).slice(0, 12000) });
      await checkCurrent();
      const { kind, summary, settings } = parseLatexRepair(await diagnose(prompt));
      await checkCurrent();
      if (!settings) return { kind, summary };
      checkSettings();
      const next = { ...saved, ...settings }, candidate = loadProject(root, next);
      if (!entries.some(entry => entry.file === candidate.main)) throw new Error('Choose an existing TeX main file.');
      if (candidate.latexmkrc && (!documents || candidate.latexmkrc !== documents.latexmkrc || candidate.doc_dir !== documents.doc_dir))
        throw new Error('The proposed settings would enable a different latexmkrc.');
      if (project && signature(project) === signature(candidate)) return { kind: 'advice', summary };
      let result: BuildInfo;
      try { result = await new Builder(candidate, repo).build(tree, ['full'], null, { force: true, priority: 'foreground' }); }
      catch (error) {
        if (!(error instanceof BuildError)) throw error;
        return { kind: 'advice', summary: `${summary}\n\n${scrubLog([error.message, ...error.details].join('\n'))}` };
      }
      const pages = await pageSizes(PdfDocument, result.pdf);
      if (!pages.length) throw new Error('The manuscript could not be compiled.');
      await checkCurrent();
      checkSettings();
      if (signature(loadProject(root, next)) !== signature(candidate)) throw stale();
      saveBuildOverrides(root, next);
      this.emit('build-settings', projectId);
      this.start(projectId, root, tree, failed, false, { project: candidate, result, pages });
      return { kind, summary };
    })().finally(() => { this.activeRepairs = Math.max(0, this.activeRepairs - 1); this.repairs.delete(failed); });
    this.repairs.set(failed, repair);
    return repair;
  }

  // Compile the task's frozen source tree, then retain its PDF outside the build cache.
  // A preview build of the same tree is shared, not repeated.
  async captureReview(root: string, worktree: string, taskId: string, document?: string, projectId?: string): Promise<ReviewSnapshot> {
    const { Builder, BuildError, Repo, config } = await engine();
    // The task's root document, as the engine compiles it.
    const tree = await workingTree(worktree), project = config.projectFor(root, document);
    const task = this.taskCenter.begin({ projectId, document: project.main, type: 'compile', status: 'running', stage: 'preparing' });
    const lastProgress: { step?: BuildProgress['step']; pass?: number } = {};
    let result;
    try {
      result = await new Builder(project, new Repo(root)).build(tree, ['full'], null, {
        onState: state => {
          if (state === 'queued') {
            this.taskCenter.update(task.id, { status: 'queued', stage: 'queued' });
            this.taskCenter.log(task.id, 'info', 'Waiting for an available compiler slot.');
          } else {
            this.taskCenter.update(task.id, { status: 'running', stage: 'compiling' });
            this.taskCenter.log(task.id, 'info', 'Compiler slot acquired.');
          }
        },
        progress: progress => this.applyBuildProgress(task.id, { ...progress, startedAt: Date.now() }, lastProgress),
      });
    } catch (error) {
      const detail = error as { message?: string; details?: string[]; log?: string };
      let logExcerpt: string | undefined;
      if (detail.log) try { logExcerpt = fs.readFileSync(detail.log, 'utf8').slice(-4000); } catch { /* the kept log may be gone */ }
      const report = buildErrorReport({
        operation: 'Compilation failed',
        error,
        message: detail.message || 'The manuscript could not be compiled for AI review.',
        details: detail.details,
        logExcerpt,
        root,
        file: project.main,
        step: 'Compile',
      });
      this.taskCenter.fail(task.id, report.message, undefined, { paths: [root], report });
      throw error instanceof BuildError ? new Error('The manuscript could not be compiled for AI review. Fix the errors shown in the manuscript preview, then try again.') : error;
    }
    this.taskCenter.succeed(task.id, 'Review PDF compiled.');
    const snapshot = await this.reviewSnapshot(project.state, result);
    // The task does not exist yet, so a PDF kept by an earlier failed attempt is replaced.
    return { ...snapshot, ...(result.errors?.length ? { errors: result.errors } : {}), pdf: await this.preserveReviewPdf(root, taskId, result.pdf, true) };
  }

  private async reviewPdfPath(root: string, taskId: string) {
    const { stateOf } = await engine();
    return path.join(stateOf(root), 'ai-reviews', createHash('sha256').update(taskId).digest('hex'), 'review.pdf');
  }

  async savedReviewPdf(root: string, taskId: string): Promise<string | null> {
    const pdf = await this.reviewPdfPath(root, taskId);
    return fs.existsSync(pdf) ? pdf : null;
  }

  private reviewCopies = new Map<string, Promise<string>>();
  async preserveReviewPdf(root: string, taskId: string, source: string, replace = false) {
    const pdf = await this.reviewPdfPath(root, taskId), folder = path.dirname(pdf);
    // Async copies must still publish in order: a retry retains the original,
    // and an earlier recovery cannot overwrite a later explicit replacement.
    const copying = (this.reviewCopies.get(pdf) || Promise.resolve()).catch(() => undefined).then(async () => {
      await fs.promises.mkdir(folder, { recursive: true });
      if (replace || !fs.existsSync(pdf)) {
        const temporary = path.join(folder, `review-${randomUUID()}.tmp`);
        try { await fs.promises.copyFile(source, temporary); await fs.promises.rename(temporary, pdf); }
        finally { await fs.promises.rm(temporary, { force: true }); }
      }
      return pdf;
    });
    this.reviewCopies.set(pdf, copying);
    try { return await copying; }
    finally { if (this.reviewCopies.get(pdf) === copying) this.reviewCopies.delete(pdf); }
  }

  async cachedPdf(root: string, key: string): Promise<string | null> {
    const lookup = `${root}:${key}`;
    if (this.oldPdfs.has(lookup)) return this.oldPdfs.get(lookup)!;
    const { stateOf } = await engine();
    const cache = path.join(stateOf(root), 'cache/builds');
    let found: string | null = null;
    const entries = await fs.promises.readdir(cache, { withFileTypes: true }).catch(() => []);
    for (let at = 0; at < entries.length && !found; at += 32)
      await Promise.all(entries.slice(at, at + 32).map(async entry => {
        if (!entry.isDirectory() || entry.name.endsWith('.lock')) return;
        try {
          const folder = path.join(cache, entry.name), saved = JSON.parse(await fs.promises.readFile(path.join(folder, 'result.json'), 'utf8'));
          if (typeof saved.pdf !== 'string' || typeof saved.key !== 'string') return;
          if (previewKey(saved.key, saved.pdf, saved.root) !== key && legacyPreviewKey(saved.key, saved.pdf) !== key) return;
          // A build from before the state folder moved names its PDF by the
          // former path, which the link left there keeps valid; also fall back
          // to the equivalent relative path inside a copied or relocated folder.
          const candidate = await resolveCachedPdf(folder, saved);
          if (candidate) found = candidate;
        } catch { /* Incomplete builds have no usable PDF. */ }
      }));
    this.oldPdfs.set(lookup, found); return found;
  }

  async placeReviewNote(projectId: string, root: string, note: Annotation, pdf: string): Promise<Annotation> {
    const state = await this.state(projectId, root);
    if (!state.build.current || !state.build.key) throw new Error('Wait for the current manuscript PDF to finish compiling, then copy the suggestion again.');
    const key = state.build.key, [match] = await this.pdfReader.place(this.pdf(projectId, key), [{ note, previous: pdf }]);
    if (!match) throw new Error('This passage could not be located reliably in the current manuscript. The suggestion remains in the review task.');
    const { source } = await this.locate(projectId, key, match.page, match.rect, match.rects, note.quote);
    const latest = await this.state(projectId, root);
    if (!latest.build.current || latest.build.key !== key) throw new Error('The manuscript changed while copying this suggestion. Try again.');
    return { ...note, ...match, key, source };
  }

  /** The lines of the manuscript PDF named key, read once per build and kept
   * beside the review PDFs, so a restart does not read them again. */
  async pdfLines(projectId: string, root: string, key: string) {
    const pdf = this.pdf(projectId, key), { config } = await engine();
    return this.reviewSnapshot(config.projectFor(root, this.documentOf(projectId, key) || undefined).state, { key, pdf });
  }

  snapshotPdf(pdf: string, key?: string): Promise<ReviewSnapshot> {
    return this.reviewSnapshots.run(pdf, key);
  }

  // Reading the lines of every page takes tens of seconds on a long paper. A
  // build's PDF never changes, so another review of the same build, also after
  // a restart, reuses the lines kept beside the review PDFs.
  private reviewLines = new Map<string, Promise<ReviewSnapshot>>();
  private reviewSnapshot(state: string, build: { key: string; pdf: string }) {
    const id = createHash('sha256').update(build.key).digest('hex').slice(0, 24);
    const cached = this.reviewLines.get(id);
    if (cached) return cached;
    const folder = path.join(state, 'ai-reviews', 'snapshots'), file = path.join(folder, id + '.json');
    const pending = (async () => {
      try {
        const saved = JSON.parse(await fs.promises.readFile(file, 'utf8')) as ReviewSnapshot;
        if (typeof saved?.key === 'string' && Array.isArray(saved.lines) && saved.lines.length) return saved;
      } catch { /* Not read before, or unreadable: read the PDF again. */ }
      const snapshot = await this.snapshotPdf(build.pdf);
      try {
        await fs.promises.mkdir(folder, { recursive: true });
        const temporary = path.join(folder, `${id}-${randomUUID()}.tmp`);
        await fs.promises.writeFile(temporary, JSON.stringify(snapshot));
        await fs.promises.rename(temporary, file);
        // Only recent builds are reviewed again; keep the newest few.
        const saved = await Promise.all((await fs.promises.readdir(folder)).filter(name => name.endsWith('.json'))
          .map(async name => ({ name, at: (await fs.promises.stat(path.join(folder, name)).catch(() => null))?.mtimeMs ?? 0 })));
        for (const old of saved.sort((a, b) => b.at - a.at).slice(8)) await fs.promises.rm(path.join(folder, old.name), { force: true });
      } catch { /* The lines are still returned; the next review reads the PDF again. */ }
      return snapshot;
    })();
    this.reviewLines.set(id, pending);
    pending.catch(() => { if (this.reviewLines.get(id) === pending) this.reviewLines.delete(id); });
    if (this.reviewLines.size > 2) this.reviewLines.delete(this.reviewLines.keys().next().value!);
    return pending;
  }

  /** The PDF pages, counted from 1, where lines of a paper file printed in the
   *  manuscript's latest build, or null without one. A task's text differs
   *  from it only where the task edited, so this places most of what it reads. */
  /** The paper's latest compiled build, which Papilot Writer maps the paper from. */
  // A task's agent reads the manuscript's PDF only while it is of the task's document.
  paperBuild(projectId: string, document?: string) {
    const build = this.builds.get(this.existingSession(projectId, document));
    if (!build?.pdf || !build.root || !fs.existsSync(build.pdf) || (document && this.documentOf(projectId, build.key!) !== document)) return null;
    return { pdf: build.pdf, root: build.root, cwd: build.cwd, sourceDir: build.sourceDir || '', builtAt: build.builtAt, pages: build.pages?.length, key: build.key };
  }
  async sourcePages(projectId: string, file: string, lines: number[], document?: string): Promise<number[] | null> {
    const build = this.builds.get(this.existingSession(projectId, document));
    if (!build?.pdf || MARKDOWN_FILE.test(build.pdf) || !fs.existsSync(build.pdf) || (document && this.documentOf(projectId, build.key!) !== document)) return null;
    const relative = path.posix.relative(build.sourceDir || '', file.split(path.sep).join('/'));
    if (relative === '..' || relative.startsWith('../')) return [];
    const input = path.join(build.root || path.dirname(build.pdf), relative), pages = new Set<number>();
    const index = new SynctexIndex(build.pdf, { root: build.root, cwd: build.cwd });
    try {
      // A blank or preamble line prints nothing; the next few lines stand in for it.
      for (const line of lines.slice(0, 12)) {
        for (let next = line; next < line + 4; next++) {
          const boxes = syncViewFrom(index, input, next);
          if (boxes.length) { for (const box of boxes) pages.add(box.page + 1); break; }
        }
      }
    } finally { index.close(); }
    return [...pages].sort((a, b) => a - b);
  }
  pdf(projectId: string, key: string) {
    const shown = this.shownBuild(projectId, key);
    if (!shown) throw Object.assign(new Error('This manuscript preview is out of date. Refresh it and try again.'), { statusCode: 404 });
    return shown.pdf;
  }
  /** Whether the PDF named `key` is a temporary draft preview (graphicx draft)
   *  rather than the final full-quality build. A draft is for quick reading
   *  only: never the basis for precise review, annotations, or export. */
  isDraftPreview(projectId: string, key: string): boolean {
    const shown = this.shownBuild(projectId, key);
    return shown?.quality === 'draft' || shown?.mode === 'fast';
  }
  /** Throws unless the PDF named `key` is the final full-quality build. */
  requireFinal(projectId: string, key: string, what = 'This PDF is a Fast Preview draft') {
    if (!this.isDraftPreview(projectId, key)) return;
    throw Object.assign(new Error(`${what}. Switch the preview mode to Standard or Adaptive and wait for the full-quality build before continuing.`), { statusCode: 409, code: 'PREVIEW_DRAFT' });
  }

  /** The PDF named `key` and the folder its sources were compiled in, which
   *  holds `sourceDir` of the repository: the PDF shown now, or one shown
   *  shortly before whose files are still there. */
  compiled(projectId: string, key: string): { pdf: string; root: string; cwd?: string; sourceDir: string } {
    const pdf = this.pdf(projectId, key), shown = this.shownBuild(projectId, key)!;
    return { pdf, root: shown.root || path.dirname(pdf), ...(shown.cwd ? { cwd: shown.cwd } : {}), sourceDir: shown.sourceDir || '' };
  }

  placePassage(request: PassageRequest): Promise<SourcePlace | null> {
    return this.pdfReader.placePassage(request);
  }

  async noteSections(projectId: string, key: string, notes: Annotation[]): Promise<NoteSections> {
    const compiled = this.compiled(projectId, key);
    if (MARKDOWN_FILE.test(compiled.pdf)) {
      const file = this.documentOf(projectId, key) || path.basename(compiled.pdf);
      const lines = (await fs.promises.readFile(compiled.pdf, 'utf8')).replace(/\r\n?/g, '\n').split('\n');
      return groupSectionNotes(notes, key, markdownHeadings(file, lines));
    }
    return this.pdfReader.sections(compiled, key, notes);
  }

  /** A page of a PDF as a PNG, with a commented passage marked on it. */
  async notePage(pdf: string, page: number, rects: Rect[]) {
    return markedPage(await engine(), pdf, page, rects);
  }
  // The PDF with the paper's notes written as standard PDF annotations, to share with people outside Papilot.
  async annotatedPdf(projectId: string, key: string, notes: ExportNote[]) {
    const { annotatePdf } = await import('./annotated-pdf.ts');
    return annotatePdf(await fs.promises.readFile(this.pdf(projectId, key)), notes);
  }
  /** Throws when the PDF named `key` is only a Fast Preview draft. */
  assertFinalPdf(projectId: string, key: string, what?: string) {
    this.requireFinal(projectId, key, what);
  }
  async extractPdfAnnotations(input: Uint8Array): Promise<ExtractedAnnotation[]> {
    const { extractPdfAnnotations } = await import('./annotated-pdf.ts');
    return extractPdfAnnotations(input);
  }
  currentKey(projectId: string): string | undefined {
    const build = this.builds.get(this.existingSession(projectId));
    return build?.key;
  }
  async pageCount(projectId: string, key: string): Promise<number> {
    const build = this.builds.get(this.existingSession(projectId));
    if (build?.key === key && build.pages?.length) return build.pages.length;
    const pdfPath = this.pdf(projectId, key);
    if (MARKDOWN_FILE.test(pdfPath)) return 0;
    const { PDFDocument } = await import('pdf-lib');
    const doc = await PDFDocument.load(await fs.promises.readFile(pdfPath), { updateMetadata: false });
    return doc.getPageCount();
  }

  // A note keeps the text under the marked region and its LaTeX source, so it
  // stays meaningful after the manuscript changes and the preview recompiles.
  // A text selection arrives as one rectangle per line plus the selected text;
  // a marked region arrives as one rectangle.
  // Word places for the PDF view's selection layer, cached per build and page.
  private wordCache = new Map<string, Awaited<ReturnType<typeof pdfWords>>>();
  async words(projectId: string, key: string, page: number) {
    const cacheKey = `${projectId}:${key}:${page}`, cached = this.wordCache.get(cacheKey);
    if (cached) return cached;
    const result = await pdfWords(this.pdf(projectId, key), page);
    if (this.wordCache.size > 200) this.wordCache.delete(this.wordCache.keys().next().value!);
    this.wordCache.set(cacheKey, result);
    return result;
  }

  // The pages may be those of an earlier pass or build than the latest: the
  // place is found in the PDF that was marked, then followed to the file as it
  // is now.
  /** The PDF of a build in the paper's build cache, or null once it is gone. */
  async buildPdf(root: string, key: string) {
    const { stateOf } = await engine();
    try {
      const folder = path.join(stateOf(root), 'cache/builds', key);
      const info = JSON.parse(await fs.promises.readFile(path.join(folder, 'result.json'), 'utf8'));
      // A Fast Preview draft is never exported or reviewed as a final PDF.
      if (info.mode && info.mode !== 'standard') return null;
      return await resolveCachedPdf(folder, info);
    } catch { return null; }
  }
  /** Renders one 0-based page of a compiled PDF to vector SVG off the event loop. */
  pageSvg(pdf: string, page: number) { return this.pdfReader.svgPage(pdf, page); }
  /** Where a mark on a compiled PDF build (such as a review round's before or after PDF) is in LaTeX, projected into `working`. */
  async locateBuild(build: { pdf: string; root?: string; cwd?: string; sourceDir?: string }, page: number, rect: Rect, rects: Rect[], selected: string, working?: string) {
    return this.pdfReader.locate({ pdf: build.pdf, page, rect, rects, selected, root: build.root, cwd: build.cwd, sourceDir: build.sourceDir, working });
  }
  /** Where a mark on a manuscript preview PDF is, followed into `working`'s files. */
  async locateShown(projectId: string, key: string, page: number, rect: Rect, rects: Rect[], selected: string, working: string) {
    const { pdf, root, cwd, sourceDir } = this.compiled(projectId, key);
    return this.pdfReader.locate({ pdf, page, rect, rects, selected, root, cwd, sourceDir, working });
  }
  async locate(projectId: string, key: string, page: number, rect: Rect, rects: Rect[] = [], selected = '', lines?: [number, number], options?: { point?: boolean }): Promise<Located & { rect?: Rect }> {
    const pdf = this.pdf(projectId, key), build = this.shownBuild(projectId, key);
    if (MARKDOWN_FILE.test(pdf)) {
      const quote = selected.replace(/\s+/g, ' ').trim();
      const builtLines = (await fs.promises.readFile(pdf, 'utf8')).replace(/\r\n?/g, '\n').split('\n');
      const total = Math.max(1, builtLines.length);
      const clamp = ([a, b]: [number, number]): [number, number] => {
        const start = Math.max(1, Math.min(total, Math.trunc(a)));
        return [start, Math.max(start, Math.min(total, Math.trunc(b)))];
      };
      const initial: [number, number] | null = lines ? clamp(lines) : findMarkdownQuoteLines(builtLines, quote);
      const file = build?.document || path.basename(pdf);
      if (!initial) return { quote, source: null, rect: markdownLineRect([1, 1], total) };
      const compiled = { file, input: pdf, lines: initial };
      // Keep source lines and rect in the built snapshot (`key`) coordinate space
      // so immediate rendering and subsequent `reanchor()` diffs never double-shift.
      return {
        quote,
        source: { file, lines: initial, excerpt: sourceExcerpt(pdf, initial) },
        compiled,
        rect: markdownLineRect(initial, total),
      };
    }
    const located = await this.pdfReader.locate({ pdf, page, rect, rects, selected, ...(options?.point ? { point: true } : {}), root: build?.root, cwd: build?.cwd, sourceDir: build?.sourceDir, working: this.roots.get(projectId) });
    if (!located) throw Object.assign(new Error('That page is not part of the manuscript.'), { statusCode: 400 });
    return located;
  }

}
