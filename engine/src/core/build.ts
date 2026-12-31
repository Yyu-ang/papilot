import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import type { ChildProcess } from "node:child_process";
import { cleanPath, GitError, Repo } from "./git.ts";
import { acquireLock, readJson, realPath, writeJsonAsync, withLock, now } from "./files.ts";
import { stripComments } from "./outline.ts";
import { signature, type Project } from "./config.ts";
import { applyDraftToSource, isPreviewMode, type PreviewMode } from "./preview-mode.ts";
import { Cancelled, ProcessError, capture, commandVersion, runAsync, which } from "./process.ts";
import { Lease } from "./pool.ts";
import { progressReader, writtenPages } from "./progress.ts";
import { unwrapLog } from "./tex-log.ts";
import { sourceInputKey, sourceInputs, structuralSource } from "./tex-source.ts";
import { windowsEncoding, windowsSynctex } from "../render/synctex.ts";
import type { BuildInfo, BuildProgress } from "../types.ts";

const logEncoding = process.platform === "win32" ? windowsEncoding : undefined;

function latexmkPerlEnv(): NodeJS.ProcessEnv | undefined {
  if (process.platform !== "win32") return;
  const perl = which("perl.exe");
  if (!perl || !fs.existsSync(path.join(path.dirname(perl), "msys-2.0.dll"))) return;
  // MSYS Perl misinterprets native Windows paths when latexmk opens auxiliary
  // files or starts BibTeX. Use TeX Live's bundled Perl for latexmk only.
  return { TEXLIVE_WINDOWS_TRY_EXTERNAL_PERL_latexmk: "0" };
}

export class BuildError extends Error {
  constructor(
    message: string,
    public details: string[] = [],
    public log?: string,
    public transient = false,
  ) {
    super(message);
    this.name = "BuildError";
  }
}
const isTransientBuildFailure = (failure: unknown) =>
  failure instanceof Error && (!(failure instanceof ProcessError) || /ENOENT|timed out|stopping|no longer needs|failed \(null\)/i.test(failure.message));
function tikzDirectory(file: string) {
  const parent = path.posix.dirname(file.replaceAll("\\", "/"));
  if (parent === "." || /[\x00-\x1f<>:"|?*]/.test(parent)) return null;
  try {
    const dir = cleanPath(parent);
    return dir && !dir.split("/").some(part => /[. ]$/.test(part)) ? dir : null;
  } catch {
    return null;
  }
}
function relativeInside(root: string, file: string) {
  const relative = path.relative(root, file);
  return relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative) ? null : relative;
}
async function prepareBuildDirectory(root: string, directory: string) {
  const relative = relativeInside(root, directory);
  if (relative === null) return false;
  if (!relative) return true;
  let current = root;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    const stat = await fs.promises.lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (!stat) {
      await fs.promises.mkdir(directory, { recursive: true });
      return true;
    }
    if (stat.isSymbolicLink()) {
      const [snapshot, target] = await Promise.all([
        fs.promises.realpath(root),
        fs.promises.realpath(current).catch(() => null),
      ]);
      if (!target || relativeInside(snapshot, target) === null || !(await fs.promises.stat(target)).isDirectory()) return false;
    } else if (!stat.isDirectory()) return false;
  }
  return true;
}
const AUXILIARY = new Set([
  ".aux",
  ".bbl",
  ".brf",
  ".toc",
  ".lof",
  ".lot",
  ".loe",
  ".out",
  ".thm",
  ".nav",
  ".snm",
]);
// Recovery follows the output directory, not AUXILIARY's seed-copy list:
// packages write their own list/cache extensions there. Source errors and
// interrupted compilers must keep their original failure.
export function auxiliaryBuildError(error: unknown): error is BuildError {
  return error instanceof BuildError && auxiliaryDiagnostics(error.details);
}
export function auxiliaryDiagnostics(details: readonly string[] = []) {
  return details.some((line) => {
    // Read only the diagnostic's filename, never a path quoted in its message.
    const file = /^([^\r\n]+?):\d+:/.exec(line)?.[1];
    if (!file) return false;
    const normalized = path.posix.normalize(file.replaceAll("\\", "/")),
      absolute = path.posix.isAbsolute(normalized) || /^[a-z]:\//i.test(normalized);
    // latexmk always uses -outdir=build. Relative source paths such as
    // chapters/build/example.tex and build/../main.tex are not its output.
    return normalized.startsWith("build/") || (absolute && normalized.includes("/build/"));
  });
}
// Output that TeX writes for this folder: SyncTeX data and the log name its
// absolute path.
const OUTPUT = /\.(?:pdf|xdv|dvi|log|synctex(?:\.gz)?)$/i;
const unzip = promisify(gunzip), zip = promisify(gzip);
async function clone(file: string, target: string) {
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  await fs.promises.copyFile(file, target, fs.constants.COPYFILE_FICLONE);
}
// Every file below a folder, read without blocking the event loop.
async function filesIn(root: string): Promise<string[]> {
  let items: fs.Dirent[];
  try { items = await fs.promises.readdir(root, { withFileTypes: true }); }
  catch { return []; }
  return (await Promise.all(items.map((e) => e.isDirectory() ? filesIn(path.join(root, e.name)) : [path.join(root, e.name)]))).flat();
}
// Output that latexmk kept from an earlier build folder still names that
// folder. When folders differ only in their equal-length key, paths are
// replaced in place; when moved across parent directories of different lengths,
// text/gzipped SyncTeX and log files are rewritten with the new prefix.
const isRelocateDelimiter = (prev: number) =>
  prev <= 0x20 || prev === 0x22 || prev === 0x27 || prev === 0x28 || prev === 0x3a || prev === 0x3b || prev === 0x3c || prev === 0x3d || prev === 0x7c;

function replaceMixedPathPrefix(data: Buffer, cleanFrom: string, cleanTo: string, legacyDecoder?: TextDecoder | null): { out: Buffer; matched: boolean; usedLegacy: boolean } {
  const parts = cleanFrom.split("/"), segBufs = parts.map((part) => Buffer.from(part, "utf8"));
  const hasDrive = /^[a-zA-Z]:$/.test(parts[0]);
  const driveLower = hasDrive ? parts[0].charCodeAt(0) | 0x20 : 0;
  const fromSlash = cleanFrom + "/", toSlash = cleanTo + "/";
  const toSlashBuf = Buffer.from(toSlash, "utf8"), toBackBuf = Buffer.from(cleanTo.replaceAll("/", "\\") + "\\", "utf8");
  const suffixDelta = toSlash.length > fromSlash.length && toSlash.toLowerCase().endsWith(fromSlash.toLowerCase())
    ? toSlashBuf.length - Buffer.from(fromSlash, "utf8").length
    : 0;
  let usedLegacy = false;
  const matchSegment = (pos: number, index: number): { end: number; legacy: boolean } | null => {
    const seg = segBufs[index];
    if (pos + seg.length <= data.length) {
      let exact = true;
      for (let j = 0; j < seg.length; j++) if (data[pos + j] !== seg[j]) { exact = false; break; }
      if (exact) return { end: pos + seg.length, legacy: false };
    }
    if (!legacyDecoder || !/[^\x00-\x7f]/.test(parts[index])) return null;
    // Match a Windows ANSI-encoded non-ASCII segment up to its real path
    // separator without decoding or altering any other bytes in the file.
    const maxEnd = Math.min(data.length, pos + parts[index].length * 4 + 1);
    for (let end = pos + 1; end < maxEnd; end++) {
      if (data[end] !== 0x2f && data[end] !== 0x5c) continue;
      try {
        if (legacyDecoder.decode(data.subarray(pos, end)) === parts[index]) return { end, legacy: true };
      } catch { /* Continue past a DBCS trail byte such as Shift-JIS 0x5c. */ }
    }
    return null;
  };
  const matchAt = (at: number): { end: number; allBackslash: boolean; legacy: boolean } | null => {
    if (at > 0 && (hasDrive || parts[0] === "") && !isRelocateDelimiter(data[at - 1])) return null;
    let pos = at, allBackslash = true, sawSep = false, hitLegacy = false;
    for (let i = 0; i < segBufs.length; i++) {
      if (i > 0) {
        if (pos >= data.length || (data[pos] !== 0x2f && data[pos] !== 0x5c)) return null;
        sawSep = true;
        if (data[pos] !== 0x5c) allBackslash = false;
        pos++;
      }
      if (i === 0 && hasDrive) {
        if (pos + 2 > data.length || (data[pos] | 0x20) !== driveLower || data[pos + 1] !== 0x3a) return null;
        pos += 2;
      } else {
        const nextSeg = matchSegment(pos, i);
        if (!nextSeg) return null;
        pos = nextSeg.end;
        if (nextSeg.legacy) hitLegacy = true;
      }
    }
    if (pos >= data.length || (data[pos] !== 0x2f && data[pos] !== 0x5c)) return null;
    sawSep = true;
    if (data[pos] !== 0x5c) allBackslash = false;
    pos++;
    if (suffixDelta && at >= suffixDelta) {
      const existing = data.subarray(at - suffixDelta, pos).toString("utf8").replaceAll("\\", "/");
      if (existing === toSlash || (hasDrive && existing.toLowerCase() === toSlash.toLowerCase())) return null;
    }
    return { end: pos, allBackslash: sawSep && allBackslash, legacy: hitLegacy };
  };
  const chunks: Buffer[] = [];
  let cursor = 0, matched = false;
  const firstNonAscii = !hasDrive && parts[0] !== "" && /[^\x00-\x7f]/.test(parts[0]);
  for (let at = 0; at < data.length; at++) {
    if (hasDrive) {
      if ((data[at] | 0x20) !== driveLower) continue;
    } else if (parts[0] === "") {
      if (data[at] !== 0x2f && data[at] !== 0x5c) continue;
    } else if (!firstNonAscii && data[at] !== segBufs[0][0]) continue;
    const hit = matchAt(at);
    if (!hit) continue;
    if (at > cursor) chunks.push(data.subarray(cursor, at));
    chunks.push(hit.allBackslash ? toBackBuf : toSlashBuf);
    cursor = hit.end;
    at = hit.end - 1;
    matched = true;
    if (hit.legacy) usedLegacy = true;
  }
  if (!matched) return { out: data, matched: false, usedLegacy: false };
  if (cursor < data.length) chunks.push(data.subarray(cursor));
  return { out: Buffer.concat(chunks), matched: true, usedLegacy };
}

export async function relocate(file: string, from: string, to: string, encoding?: () => string) {
  // Cache keys are ASCII even when TeX writes the shared parent directory in
  // a Windows ANSI code page. Match that unique path component so relocation
  // preserves the original encoding, including in files reused without TeX.
  const cleanFrom = from.replaceAll("\\", "/").replace(/\/+$/, ""),
    cleanTo = to.replaceAll("\\", "/").replace(/\/+$/, "");
  if (!cleanFrom || !cleanTo || /^[a-zA-Z]:$/.test(cleanFrom) || /^[a-zA-Z]:$/.test(cleanTo)) return;
  const sameParent = (a: string, b: string) =>
    a === b || (/^[a-zA-Z]:\//.test(a) && /^[a-zA-Z]:\//.test(b) && a[0].toLowerCase() === b[0].toLowerCase() && a.slice(1) === b.slice(1));
  const keys = sameParent(path.posix.dirname(cleanFrom), path.posix.dirname(cleanTo))
    && [path.posix.basename(cleanFrom), path.posix.basename(cleanTo)].every(name => /^[a-f0-9]{32}$/.test(name));
  if (cleanFrom === cleanTo) return;
  let data: Buffer;
  try { data = await fs.promises.readFile(file); }
  catch { return; }
  const zipped = file.endsWith(".gz");
  if (zipped) data = await unzip(data);
  let matched = false;
  let current = data;
  if (keys) {
    const oldKey = path.posix.basename(cleanFrom), newKey = path.posix.basename(cleanTo);
    if (oldKey === newKey) return;
    // Preserve surrounding separators so backslash and mixed-separator Windows paths relocate too.
    for (const [left, right] of [["/", "/"], ["\\", "\\"], ["/", "\\"], ["\\", "/"]] as const) {
      const old = Buffer.from(left + oldKey + right), next = Buffer.from(left + newKey + right);
      for (let at = current.indexOf(old); at >= 0; at = current.indexOf(old, at + next.length)) {
        next.copy(current, at);
        matched = true;
      }
    }
  } else {
    const codecFn = encoding || process.platform === "win32" ? (encoding ?? windowsEncoding) : undefined;
    let legacyDecoder: TextDecoder | null = null;
    if (codecFn) {
      try {
        const codec = codecFn();
        if (!/^utf-?8$/i.test(codec)) legacyDecoder = new TextDecoder(codec, { fatal: true });
      } catch { /* Proceed with UTF-8 prefix matching when ACP is unavailable. */ }
    }
    const isSynctex = /\.synctex(?:\.gz)?$/i.test(file);
    let decodedSynctex = false;
    if (isSynctex && codecFn && legacyDecoder && current.some((byte) => byte >= 0x80)) {
      // Resolve legacy Windows SyncTeX encoding (including valid-UTF-8-looking
      // GBK names such as D0 A1 = 小) before writing a UTF-8 destination prefix.
      const fromLower = cleanFrom.toLowerCase() + "/";
      const matchInput = (input: string) => {
        const normalized = input.replaceAll("\\", "/");
        if (fs.existsSync(normalized)) return true;
        if (normalized.toLowerCase().startsWith(fromLower)) {
          return fs.existsSync(cleanTo + "/" + normalized.slice(fromLower.length));
        }
        return false;
      };
      try {
        const normalized = Buffer.from(windowsSynctex(current, codecFn, matchInput));
        if (!normalized.equals(current)) {
          current = normalized;
          decodedSynctex = true;
        }
      } catch { /* Fall back to segment-level matching below. */ }
    }
    let replaced = replaceMixedPathPrefix(current, cleanFrom, cleanTo, legacyDecoder);
    if (replaced.usedLegacy && isSynctex && legacyDecoder && !decodedSynctex) {
      try {
        replaced = replaceMixedPathPrefix(Buffer.from(legacyDecoder.decode(current), "utf8"), cleanFrom, cleanTo);
      } catch { /* Keep segment-replaced output when whole-file decode fails. */ }
    }
    current = replaced.out;
    matched = replaced.matched;
  }
  if (!matched) return;
  await fs.promises.writeFile(file, zipped ? await zip(current, { level: 1 }) : current);
}
/** How much a build matters to the person waiting: the PDF on screen comes
 *  first, a speculative build last. */
export type BuildPriority = "foreground" | "normal" | "background";
/** A priority, or how to find the current one: a review build matters more
 *  while its page is open, and less once a newer round supersedes it. */
export type WantedPriority = BuildPriority | (() => BuildPriority);
const RANK: Record<BuildPriority, number> = { background: 0, normal: 1, foreground: 2 };
const current = (priority: WantedPriority) => (typeof priority === "function" ? priority() : priority);
interface Active {
  key: string;
  priority: BuildPriority;
  child?: ChildProcess;
  // Its share of the TeX pool, while the compiler runs or waits to.
  lease?: Lease;
  paused: boolean;
  // Who is shown each pass, and the latest pass that more work followed.
  watchers: Set<(preview: PassPreview) => void>;
  followed?: () => void;
  progress?: BuildProgress;
}
const active = new Set<Active>();
// Everyone in this process who waits for each build key. A build runs at the
// highest priority among them and shows its passes to all of them, also to
// those who asked before it started compiling.
interface Waiter { priority: WantedPriority; pass?: (preview: PassPreview) => void; progress?: (progress: BuildProgress) => void }
const waiting = new Map<string, Set<Waiter>>();
const followers = new Map<string, Set<(preview: PassPreview) => void>>();
const building = new Map<string, Promise<BuildInfo>>();
// The SOURCE_DATE_EPOCH each running build was resolved with, so a dated
// comparison build can join the same tree's running undated build.
const buildingDates = new Map<string, string>(); // SOURCE_DATE_EPOCH and FORCE_SOURCE_DATE
// Stops the compilation under way for a key, once nobody waits for it.
const stops = new Map<string, AbortController>();
// The newest explicit recompile for a cache key owns its preferred pointer;
// older forced runs that finish late must not replace a newer result.
const forcedLatest = new Map<string, number>();
let forcedSequence = 0;
// Every build runs at full speed on its slot of the TeX pool, whatever its
// priority: TeX is single-threaded, and the pool bounds how many run at once.
// A build stops (SIGSTOP) only while its slot is lent to one that matters
// more and found no free slot (pool.ts), and continues when that one is done.
function schedule() {
  if (process.platform === "win32") return;
  for (const build of active) {
    const pause = Boolean(build.lease?.lent || build.lease?.revoked);
    if (pause === build.paused || !build.child?.pid || build.child.exitCode !== null) continue;
    try {
      process.kill(-build.child.pid, pause ? "SIGSTOP" : "SIGCONT");
      build.paused = pause;
      build.lease?.pause(pause);
    } catch { /* The compiler has exited. */ }
  }
}
function promote(key: string, priority: BuildPriority) {
  for (const build of active)
    if (build.key === key && RANK[priority] > RANK[build.priority]) {
      build.priority = priority;
      build.lease?.update();
    }
}
/** Runs every build of this process at the current priority of those who
 *  wait for it, raised or lowered: call it after one of them changed. */
export function reprioritize() {
  for (const build of active) {
    const waiters = [...(waiting.get(build.key) ?? [])];
    if (!waiters.length) continue;
    const priority = waiters.reduce<BuildPriority>((top, w) => (RANK[current(w.priority)] > RANK[top] ? current(w.priority) : top), "background");
    if (priority === build.priority) continue;
    build.priority = priority;
    build.lease?.update();
  }
}
function followBuild(scopeKey: string, pass: (preview: PassPreview) => void) {
  let matched = false;
  for (const build of active) {
    if (build.key !== scopeKey) continue;
    matched = true;
    build.watchers.add(pass);
    build.followed?.();
  }
  if (!matched && waiting.has(scopeKey)) {
    let list = followers.get(scopeKey);
    if (!list) followers.set(scopeKey, (list = new Set()));
    list.add(pass);
  }
}
// This file is part of every build key, so a change to how builds run
// starts new build folders.
const SELF = createHash("sha256").update(fs.readFileSync(fileURLToPath(import.meta.url))).digest("hex");
// latexmk (4.84 and later) runs this after every TeX pass: it copies the
// pass's output aside, so that the pages can be shown while later passes
// settle references, page numbers and the bibliography. Older versions
// have no hooks and skip it.
const PASS_HOOK = String.raw`if (defined &add_hook) { my $papilot_pass = 0; add_hook('after_xlatex', sub { my $dir = $ENV{PAPILOT_PASS_DIR}; return 0 unless $dir; $papilot_pass++; my $to = "$dir/$papilot_pass"; make_path($to); for my $file (split /\n/, $ENV{PAPILOT_PASS_FILES}) { next unless -f $file; my ($name) = $file =~ m{([^/]+)$}; copy($file, "$to/$name"); } print "Papilot: pass $papilot_pass output saved\n"; return 0; }); }`;
// Every build records how TeX read the paper, in <job>.papilot beside the
// PDF: each file it entered and left, and the file and line where each
// contents entry (sections, floats), label, the title and the abstract
// came from, with the contents text as TeX expanded it. Papilot Writer's
// paper map is made from it, so the map shows the paper TeX typeset: no
// commented-out or \iffalse'd parts, and the PDF's own numbering. It loads
// before the paper, writes only that file, and does nothing on a LaTeX
// older than the 2020 hooks.
export const OUTLINE_TRACE = String.raw`\makeatletter
\ifdefined\AddToHook
\newwrite\papilot@trace
\immediate\openout\papilot@trace=\jobname.papilot\relax
\def\papilot@at{\the\inputlineno|\CurrentFilePath|\CurrentFile}
\def\papilot@w#1{\immediate\write\papilot@trace{#1}}
\papilot@w{V|1}
\AddToHook{file/before}{\papilot@w{F|\papilot@at}}
\AddToHook{file/after}{\papilot@w{X|\papilot@at}}
\AddToHook{env/abstract/begin}{\papilot@w{A|\papilot@at}}
\AddToHook{env/abstract/end}{\papilot@w{a|\papilot@at}}
\AddToHook{enddocument}{\papilot@w{E|\papilot@at}}
\let\papilot@titled\@empty
\def\papilot@title{\papilot@w{T|\papilot@at}\gdef\papilot@titled{1}\papilot@ttl}
\def\papilot@patchtitle{\ifx\title\papilot@title\else\let\papilot@ttl\title\let\title\papilot@title\fi}
\AddToHook{class/after}{\papilot@w{C|\CurrentFile}\papilot@patchtitle}
\def\papilot@addcl#1#2#3{{\let\protect\@unexpandable@protect\let\label\@gobble\let\index\@gobble\let\glossary\@gobble
  \papilot@w{H|\papilot@at|#1|#2|#3}}\papilot@acl{#1}{#2}{#3}}
\protected\def\papilot@label{\@ifnextchar[\papilot@labelopt\papilot@labelone}
\def\papilot@labelopt[#1]#2{\papilot@w{L|\papilot@at|\detokenize{#2}}\papilot@lbl[#1]{#2}}
\def\papilot@labelone#1{\papilot@w{L|\papilot@at|\detokenize{#1}}\papilot@lbl{#1}}
\def\papilot@patch{\ifx\addcontentsline\papilot@addcl\else\let\papilot@acl\addcontentsline\let\addcontentsline\papilot@addcl\fi
  \ifx\label\papilot@label\else\let\papilot@lbl\label\let\label\papilot@label\fi
  \ifx\papilot@titled\@empty\else\papilot@w{TT|\detokenize\expandafter{\@title}}\fi}
\AddToHook{begindocument/end}{\papilot@patch}
\fi
\makeatother`;
// XeLaTeX can leave a partial XDV after stopping; latexmk -f then converts
// it to a fresh but truncated PDF. Read the full log because the diagnostic
// summary can stop before this terminal error. TeX's hard wrapping can split
// the terminal message inside a word.
const fatalLog = (log: Buffer) =>
  /^(?:!\s*|[^\r\n]+:\d+:\s*)?(?:Emergency stop\.|TeX capacity exceeded)|^\s*\*\*\* \(job aborted|^\s*!?\s*==> Fatal error occurred|^\(That makes 100 errors; please try again\.\)/m.test(unwrapLog(log, logEncoding).join("\n"));
const PHITEX_MISSING = "PhiTeX was not found. Install it from phitex.org, or choose latexmk in Settings.";
const TYPST_MISSING = "Typst was not found. Install it from typst.app (for example with Homebrew, winget or cargo).";
// Typst's short diagnostics: `file:line:column: error: message`.
const TYPST_DIAGNOSTIC = /^(.+?):(\d+):(\d+): (error|warning): (.*)$/;
const SAVED = /^Papilot: pass (\d+) output saved/m, NEXT = /^Run number \d+ of rule '([^' ]+)/m;
/** A TeX pass's PDF, shown while the build goes on. */
export interface PassPreview { pass: number; pdf: string; root: string; cwd: string }
// Completed builds kept per set of targets, as candidates to continue from.
const RECENT = 16;
interface Recent { key: string; context: string; date: unknown; tree?: string; dated?: boolean }
const hash = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");
export const includes = (text: string) =>
  [...stripComments(text).matchAll(/^\s*\\include\{([^}]+)\}/gm)].map((m) =>
    m[1].trim(),
  );
export function affectedTargets(
  texts: Record<string, string>,
  changed: string[],
  targets: string[],
) {
  const owners: Record<string, Set<string>> = {};
  const read = (file: string) => texts[file];
  function visit(file: string, target: string, seen: Set<string>, importDirs: readonly string[] = []) {
    const key = sourceInputKey(file, importDirs), text = read(file);
    if (seen.has(key) || text == null) return;
    seen.add(key);
    (owners[file] ??= new Set()).add(target);
    // The text map and include targets are both relative to the document directory.
    for (const input of sourceInputs(structuralSource(text), ".", read, importDirs))
      visit(input.file, target, seen, input.importDirs);
  }
  for (const target of targets)
    visit(path.posix.extname(target) ? target : target + ".tex", target, new Set());
  const selected = new Set<string>();
  for (const file of changed) {
    if (!owners[file]) return ["full"];
    for (const owner of owners[file]) selected.add(owner);
  }
  return [...selected].sort();
}
export function errors(text: string) {
  const lines = text.split(/\r?\n/),
    result: string[] = [];
  const startsError = (line: string) =>
    /^(\S[^\n]*):(\d+): (.+)$/.test(line) || line.startsWith("! ");
  for (const [i, line] of lines.entries())
    if (startsError(line)) {
      let message = line,
        last = line;
      // TeX hard-wraps even in the middle of words ("P\nackage"). Keep
      // continuations, but stop before help text, source context or a new error.
      let end = i + 1;
      for (; end < lines.length && end < i + 20; end++) {
        const next = lines[end];
        if (
          !next.trim() ||
          startsError(next) ||
          /^(?:See |Type |l\.\d+ |\s*\.\.\.|\s*<)/.test(next)
        )
          break;
        message += (last.length >= 78 ? "" : " ") + next;
        last = next;
      }
      const context = lines
        .slice(end, end + 12)
        .find((l) => /^l\.\d+ /.test(l))
        ?.trim();
      result.push(
        message
          .replace(/^! |^\.\//, "")
          .replace(/\s+/g, " ")
          .trim() + (context ? `  [${context}]` : ""),
      );
      if (result.length === 8) break;
    }
  return result;
}
export function compilerDiagnostics(log: string, transcript: string) {
  // The final TeX log can omit an error from an earlier pass.
  const details = [...errors(log), ...errors(transcript)];
  // BibTeX and Biber report outside the TeX log. Later TeX passes can push
  // their diagnostics out of latexmk's final error summary.
  for (const line of transcript.split(/\r?\n/))
    if (/---line \d+ of file |\b(?:ERROR|FATAL) - /.test(line)) details.push(line.trim());
  // Errors from shell-escape helpers go to latexmk's stderr, not the TeX log.
  for (const traceback of transcript
    .split("Traceback (most recent call last):")
    .slice(1)) {
    const exception = traceback
      .split(/\r?\n/)
      .find((line) => /^[\w.]+(?:Error|Exception): /.test(line));
    if (!exception) continue;
    const minted = traceback
      .slice(0, traceback.indexOf(exception))
      .includes("latexminted");
    details.push((minted ? "latexminted: " : "") + exception);
    if (minted && exception.includes("unexpected keyword argument 'color'"))
      details.push(
        "latexminted is incompatible with this Python version. Update latexminted or select a compatible Python on PATH, then restart the service and retry.",
      );
  }
  // TeX Live on Windows repeats latexmk's nonzero exit as a runscript.tlu
  // file:line diagnostic. Keep it only when it is the sole failure detail.
  const causes = details.filter(line => !/[/\\]runscript\.tlu:\d+: command failed with exit code \d+:.*latexmk\.pl\b/i.test(line));
  return [...new Set(causes.length ? causes : details)];
}
export function warnings(text: string) {
  const patterns: [RegExp, string][] = [
    [/LaTeX Warning: Reference `([^']+)' on page/g, "Undefined reference: "],
    [/Warning: Citation [`']([^']+)' on page/g, "Undefined citation: "],
    [
      /LaTeX Warning: Label `([^']+)' multiply defined/g,
      "Label defined twice: ",
    ],
    [/Missing character: There is no (\S+)/g, "Missing glyph: "],
  ];
  return [
    ...new Set(
      patterns.flatMap(([re, label]) =>
        [...text.matchAll(re)].map((m) => label + m[1]),
      ),
    ),
  ].sort();
}
// The date used when TeX actually runs, not an expiry date for cached PDFs.
// Noon UTC of the local date shows the local date in every time zone.
// A SOURCE_DATE_EPOCH set by the user is kept as it is.
export function buildDate(now = new Date(), env = process.env) {
  return env.SOURCE_DATE_EPOCH
    ? { SOURCE_DATE_EPOCH: env.SOURCE_DATE_EPOCH }
    : {
        SOURCE_DATE_EPOCH: String(
          Date.UTC(now.getFullYear(), now.getMonth(), now.getDate(), 12) / 1000,
        ),
        FORCE_SOURCE_DATE: "1",
      };
}
function canonicalCache(folder: string) {
  const resolved = path.resolve(folder);
  let ancestor = resolved;
  while (!fs.existsSync(ancestor) && path.dirname(ancestor) !== ancestor) ancestor = path.dirname(ancestor);
  try {
    return path.join(realPath(ancestor), path.relative(ancestor, resolved));
  } catch {
    return resolved;
  }
}
export class Builder {
  cache: string;
  constructor(
    public project: Project,
    public repo: Repo,
  ) {
    this.cache = path.join(project.state, "cache/builds");
  }
  // Scope in-process coalescing, cancellation and priority maps by cache
  // directory so unrelated checkouts with identical trees never share state.
  private scopeKey(key: string) {
    return `${canonicalCache(this.cache)}\0${key}`;
  }
  /** Attaches a pass watcher to a build already queued or running for `key`,
   *  without queuing a second build attempt if it fails. */
  follow(key: string, pass: (preview: PassPreview) => void) {
    followBuild(this.scopeKey(key), pass);
  }
  documentTexts(rev: string) {
    const files = this.repo
        .files(rev, this.project.doc_dir)
        .filter((f) => f.endsWith(".tex")),
      blobs = this.repo.blobs(rev, files);
    return Object.fromEntries(
      files.map((f) => [
        path.posix.relative(this.project.doc_dir || ".", f),
        blobs[f]?.toString() ?? "",
      ]),
    );
  }
  async documentTextsAsync(rev: string) {
    const files = (await this.repo.runAsync(["ls-tree", "-r", "-z", "--name-only", rev, ...(this.project.doc_dir ? ["--", this.project.doc_dir] : [])]))
        .toString().split("\0").filter((f) => f.endsWith(".tex")),
      blobs = await this.repo.blobsAsync(rev, files);
    return Object.fromEntries(
      files.map((f) => [
        path.posix.relative(this.project.doc_dir || ".", f),
        blobs[f]?.toString() ?? "",
      ]),
    );
  }
  plan(before: string, after: string, changed: string[]) {
    try {
      return this.choose(this.documentTexts(before), this.documentTexts(after), changed);
    } catch (error) {
      if (!(error instanceof GitError)) throw error;
      // Sources Git cannot hand back as one text batch (for example a huge
      // generated chapter) still compile; a full build is the safe plan.
      return ["full"];
    }
  }
  /** `plan` for servers, which keep answering requests meanwhile. */
  async planAsync(before: string, after: string, changed: string[], seedRevision?: string) {
    try {
      const [old, next, accepted] = await Promise.all([
        this.documentTextsAsync(before), this.documentTextsAsync(after),
        seedRevision ? this.repo.changedFilesAsync(seedRevision, before) : [],
      ]);
      // Omitted chapters must still match the fixed seed. Otherwise an error
      // accepted in an earlier round disappears when the next edit is elsewhere.
      return this.choose(old, next, [...new Set([...changed, ...accepted])]);
    } catch (error) {
      if (!(error instanceof GitError)) throw error;
      return ["full"];
    }
  }
  private choose(old: Record<string, string>, next: Record<string, string>, changed: string[]) {
    const p = this.project,
      main = path.posix.basename(p.main),
      targets = includes(next[main] ?? "");
    if (
      !p.partial_builds ||
      // Typst compiles the whole document at once, quickly.
      p.format !== "latex" ||
      // PhiTeX rebuilds only what an edit affects, from its own state of the
      // whole document.
      p.compiler === "phitex" ||
      targets.length < 2 ||
      JSON.stringify(targets) !== JSON.stringify(includes(old[main] ?? ""))
    )
      return ["full"];
    if (p.doc_dir && changed.some((f) => !f.startsWith(p.doc_dir + "/")))
      return ["full"];
    const local = changed.map((f) => path.posix.relative(p.doc_dir || ".", f)),
      selected = new Set([
        ...affectedTargets(old, local, targets),
        ...affectedTargets(next, local, targets),
      ]);
    if (selected.has("full") || !selected.size) return ["full"];
    for (const name of [...selected])
      for (const dependency of p.dependencies[name] ?? [])
        selected.add(dependency);
    return targets.filter((t) => selected.has(t));
  }
  /** A chapter comparison needs the fixed baseline's auxiliary files, not a
   *  freshly dated full PDF. Reuse that exact snapshot even across days and
   *  app upgrades, with the same compatibility checks as incremental builds. */
  async buildSeed(rev: string, options: { force?: boolean; progress?: (progress: BuildProgress) => void; priority?: WantedPriority; signal?: AbortSignal } = {}): Promise<BuildInfo> {
    if (options.signal?.aborted) throw new Cancelled();
    if (options.force) return this.build(rev, ["full"], null, options);
    const { tree, context, cacheKey } = await this.resolve(rev, ["full"], null),
      entries = this.recent(["full"]), preferred = this.preferred(cacheKey);
    if (options.signal?.aborted) throw new Cancelled();
    // Older caches did not record recovered refreshes in history. Establish
    // fresh evidence instead of resurrecting their superseded clean seed.
    if (preferred && (!entries.some(entry => entry.key === preferred) || !await this.finished(path.join(this.cache, preferred))))
      return this.build(rev, ["full"], null, { ...options, force: true });
    for (const entry of entries) {
      if (entry.context !== context || (entry.tree && entry.tree !== tree)
        || (process.env.SOURCE_DATE_EPOCH && entry.date !== process.env.SOURCE_DATE_EPOCH)) continue;
      let matched = false;
      try {
        const replacement = this.preferred(entry.key),
          folder = path.join(this.cache, replacement ?? entry.key), info = await this.finished(folder);
        if (!info && (replacement || entry.tree === tree))
          return this.build(rev, ["full"], null, { ...options, force: true });
        if (!info || info.tree !== tree || JSON.stringify(info.targets) !== '["full"]') continue;
        matched = true;
        // The latest full result governs scope even when its auxiliaries
        // cannot be reused: callers compare whole to retain its diagnostics.
        // Only TeX's chapter builds start from a seed's auxiliary files.
        if (info.errors?.length || this.project.format !== "latex") {
          await this.remember(["full"], { ...entry, key: info.key, tree });
          return info;
        }
        const main = path.posix.basename(this.project.main), out = path.dirname(info.pdf),
          auxiliary = new Set([path.basename(main, ".tex") + ".aux"]);
        await fs.promises.access(path.join(info.cwd, main));
        // A PDF alone is not a seed: the omitted chapters need their labels
        // and counters. An incomplete cache falls back to a normal build.
        for (const file of auxiliary) {
          const text = await fs.promises.readFile(path.join(out, file), "utf8");
          for (const match of text.matchAll(/\\@input\{([^}]+\.aux)\}/g)) auxiliary.add(match[1]);
        }
        await this.remember(["full"], { ...entry, key: info.key, tree });
        return info;
      } catch {
        // The newest matching result stays authoritative even if its seed
        // files were removed. Rebuild instead of reviving older diagnostics.
        if (matched) return this.build(rev, ["full"], null, { ...options, force: true });
      }
    }
    return this.build(rev, ["full"], null, options);
  }
  /** What identifies the build of `rev`: its cache key, and the tree and
   *  date that it compiles. */
  async resolve(rev: string, targets: string[], seed: BuildInfo | null, options: { date?: ReturnType<typeof buildDate>; pastErrors?: boolean; mode?: PreviewMode } = {}) {
    if (options.mode !== undefined && !isPreviewMode(options.mode))
      throw new BuildError("The preview mode must be standard, fast, or adaptive.");
    const partial = JSON.stringify(targets) !== '["full"]',
      // Saved reviews retain their chapter scope when the host switches
      // compilers. PhiTeX cannot render those explicit partial requests.
      p = partial ? { ...this.project, compiler: "latexmk" as const } : this.project;
    if (partial && !seed)
      throw new BuildError(
        "A partial build needs a completed full build to start from.",
      );
    let version: string;
    try {
      version = p.format === "markdown" ? "markdown"
        : p.format === "typst" ? await commandVersion("typst")
        : await commandVersion(p.compiler === "phitex" ? "phitex" : p.engine);
    } catch {
      throw new BuildError(
        p.format !== "latex" ? TYPST_MISSING
          : p.compiler === "phitex" ? PHITEX_MISSING : `${p.engine} was not found. Install TeX Live (or MacTeX) with latexmk.`,
        [],
        undefined,
        true,
      );
    }
    const tree = await this.repo.treeIdAsync(rev, p.source_dir),
      date = options.date ?? buildDate(),
      // Ordinary previews do not expire each day. Comparisons need one date
      // for both sides, including a previously cached chapter baseline.
      fixedDate = process.env.SOURCE_DATE_EPOCH ? buildDate() : null,
      dated = Boolean(options.date || partial || fixedDate),
      perlEnv = p.compiler === "latexmk" ? latexmkPerlEnv() : undefined,
      // Full review seeds can survive app upgrades. Rebuild them when they
      // were compiled with the old Perl selection and could miss citations.
      perlContext = perlEnv ? [perlEnv] : [],
      // A draft rewrites sources. Never use it as a standard continuation.
      previewContext = options.mode && options.mode !== "standard" ? [["preview source v2", options.mode]] : [],
      // TeX search paths can select different installed packages and fonts.
      // Keep keys stable when none is set, as existing caches expect.
      latexEnv = p.format === "latex"
        ? ["TEXINPUTS", "BIBINPUTS", "BSTINPUTS", "TEXMFHOME", "TEXMFVAR", "TEXMFCNF", "OSFONTDIR", "FONTCONFIG_FILE"].map((name) => process.env[name] ?? "")
        : [],
      envContext = latexEnv.some(Boolean) ? [latexEnv] : [],
      context = hash(JSON.stringify([signature(p), version, ...(fixedDate ? [fixedDate] : []), ...perlContext, ...previewContext, ...envContext])),
      keyFields = [
        tree,
        targets,
        seed?.key ?? null,
        signature(p),
        version,
        SELF,
        ...perlContext,
        // A fast or adaptive build compiles a draft copy, so it is cached apart from the standard build.
        ...previewContext,
        ...envContext,
        // Existing keys stay valid: only a build past errors adds this.
        ...(options.pastErrors ? ["past errors"] : []),
      ],
      cacheKey = hash(JSON.stringify([...keyFields.slice(0, 5), dated ? date : null, ...keyFields.slice(5)])).slice(0, 32),
      // The key the same build would use without a pinned comparison date.
      plainKey = hash(JSON.stringify([...keyFields.slice(0, 5), null, ...keyFields.slice(5)])).slice(0, 32);
    return { partial, tree, date, dated, context, cacheKey, plainKey, perlEnv };
  }
  /** The completed build of `rev`, if there is one, without compiling. */
  async cached(rev: string, targets = ["full"], seed: BuildInfo | null = null, options: { date?: ReturnType<typeof buildDate>; pastErrors?: boolean; mode?: PreviewMode } = {}) {
    const { cacheKey } = await this.resolve(rev, targets, seed, options),
      preferred = this.preferred(cacheKey);
    // A refresh replaced the build of this key (see build()).
    return this.finished(path.join(this.cache, preferred ?? cacheKey));
  }
  async build(
    rev: string,
    targets = ["full"],
    seed: BuildInfo | null = null,
    options: {
      force?: boolean;
      progress?: (progress: BuildProgress) => void;
      priority?: WantedPriority;
      pass?: (preview: PassPreview) => void;
      date?: ReturnType<typeof buildDate>;
      /** The caller no longer needs this build: it rejects with Cancelled.
       *  The compilation stops once nobody else waits for it, unless TeX
       *  already finished: then its result stays, to continue from. */
      signal?: AbortSignal;
      /** Called once this request waits for its build key, so that a
       *  request it replaces can be cancelled without stopping a
       *  compilation both need. */
      onKey?: (key: string) => void;
      /** Continue past recoverable errors even when halt_on_error is enabled,
       *  returning the PDF with those errors in `errors`.
       *  For a version shown only for comparison, such
       *  as the text a task fixing a compilation error starts from. */
      pastErrors?: boolean;
      /** The preview mode: standard (default), fast (draft) or adaptive
       *  (fast preview, then the full-quality build). */
      mode?: PreviewMode;
      /** In adaptive mode, the full-quality build that follows the preview,
       *  and the preview it follows. */
      afterPreview?: (preview: BuildInfo, final: Promise<BuildInfo>) => void;
      /** Reports when the build enters the compiler pool queue and when a slot is acquired. */
      onState?: (state: "queued" | "running") => void;
    } = {},
  ): Promise<BuildInfo> {
    // Adaptive: the draft preview first, then the full-quality build for the
    // same revision, generated automatically after the preview completes (and
    // promoted to the caller's priority, so a later foreground preview is not
    // queued behind the full build). A caller that cancels its build cancels
    // the full build too; `afterPreview` lets the server notice it.
    if (options.mode === "adaptive") {
      const preview = await this.build(rev, targets, seed, { ...options, mode: "fast" });
      // The full-quality build is the standard build of the same revision: its
      // key, cache and result.json are those of a Standard build. It does not
      // inherit the preview's force flag (that would bypass the final cache
      // and make a manual recompile inside Adaptive drop the preview cache
      // entry) nor its afterPreview hook.
      const { force: _force, afterPreview: _afterPreview, ...rest } = options;
      const finalBuild = this.build(rev, targets, seed, { ...rest, mode: "standard", priority: options.priority ?? "normal" });
      finalBuild.catch(() => undefined);
      options.afterPreview?.(preview, finalBuild);
      return preview;
    }
    const p = this.project,
      priority = options.priority ?? "normal",
      { partial, tree, date, dated, context, cacheKey, plainKey, perlEnv } = await this.resolve(rev, targets, seed, options),
      compileOptions = { ...options, perlEnv },
      // Manual recompilation gets a fresh output directory. Other previews
      // and review rounds may still be reading the previous cached PDF.
      key = options.force ? hash(JSON.stringify([cacheKey, randomUUID()])).slice(0, 32) : cacheKey,
      scopeKey = this.scopeKey(key),
      folder = path.join(this.cache, key),
      forceGuard = options.force ? { key: `${canonicalCache(this.cache)}\0${cacheKey}`, token: ++forcedSequence } : undefined;
    if (forceGuard) forcedLatest.set(forceGuard.key, forceGuard.token);
    // A comparison pins the date into its cache key so both sides share it.
    // Reuse the same tree's build made with that same date without a pinned
    // key, and join one still compiling, so opening the comparison does not
    // compile the working tree a second time.
    if (dated && options.date && !partial && !options.force && !options.pastErrors && !process.env.SOURCE_DATE_EPOCH && plainKey !== cacheKey) {
      const epoch = date.SOURCE_DATE_EPOCH,
        dateKey = `${epoch}\0${date.FORCE_SOURCE_DATE ?? ""}`,
        plainScope = this.scopeKey(plainKey),
        recent = date.FORCE_SOURCE_DATE === buildDate().FORCE_SOURCE_DATE
          ? this.recent(targets).find(entry => entry.key === plainKey && entry.context === context && entry.tree === tree && entry.date === epoch)
          : undefined;
      if (recent) {
        const info = await this.finished(path.join(this.cache, plainKey));
        if (info && info.tree === tree && JSON.stringify(info.targets) === JSON.stringify(targets) && (!info.mode || info.mode === "standard")) return info;
      }
      if (buildingDates.get(plainScope) === dateKey) return this.build(rev, targets, seed, { ...options, date: undefined });
    }
    // Someone now waits for a build of this key that may already be running,
    // and sees its passes from now on, starting with the latest one.
    const waiter: Waiter = { priority, pass: options.pass, progress: options.progress };
    let waiters = waiting.get(scopeKey);
    if (!waiters) waiting.set(scopeKey, (waiters = new Set()));
    waiters.add(waiter);
    const signal = options.signal;
    let leave: (() => void) | null = null;
    // Rejects once the caller cancels; the compilation goes on while someone
    // else still waits for it.
    const cancelled = new Promise<never>((_, reject) => {
      leave = () => {
        waiters.delete(waiter);
        if (!waiters.size) {
          if (waiting.get(scopeKey) === waiters) {
            waiting.delete(scopeKey);
            followers.delete(scopeKey);
            stops.get(scopeKey)?.abort();
          }
        } else reprioritize();
        reject(new Cancelled());
      };
      if (signal?.aborted) leave();
      else signal?.addEventListener("abort", leave, { once: true });
    });
    cancelled.catch(() => undefined);
    const until = <T>(work: Promise<T>) => (signal ? Promise.race([work, cancelled]) : work);
    try {
      options.onKey?.(key);
      // A build of this key under way in this process is awaited directly,
      // rather than by polling its lock, so its result arrives the moment it
      // is ready. The lock keeps other processes from building it twice.
      for (;;) {
        if (signal?.aborted) await cancelled;
        promote(scopeKey, current(priority));
        for (const build of active) {
          if (build.key !== scopeKey) continue;
          if (options.pass) { build.watchers.add(options.pass); build.followed?.(); }
          if (build.progress) options.progress?.(build.progress);
        }
        const ongoing = building.get(scopeKey);
        if (ongoing) {
          try {
            return await until(ongoing);
          } catch (error) {
            // Propagate real build failures (e.g. BuildError) to every waiter;
            // only retry when an earlier attempt had already been cancelled.
            if (signal?.aborted || !(error instanceof Cancelled)) throw error;
            continue;
          }
        }
        const stop = new AbortController();
        let settled = false;
        let attempt!: Promise<BuildInfo>;
        const cleanup = () => {
          settled = true;
          if (attempt && building.get(scopeKey) === attempt) {
            building.delete(scopeKey);
            buildingDates.delete(scopeKey);
          }
          if (stops.get(scopeKey) === stop) stops.delete(scopeKey);
        };
        attempt = (async () => {
          try {
            // A refresh has a durable pointer independent of the bounded recent
            // list. If its output was pruned, rebuild rather than resurrecting
            // the superseded PDF, which may still belong to an older review.
            if (!options.force) {
              const preferred = this.preferred(cacheKey);
              if (preferred) {
                const refreshed = await this.finished(path.join(this.cache, preferred));
                if (refreshed) return refreshed;
                // Recovery has fresh immutable output, but retains this request's
                // stable lock and waiters so other processes share it and a later
                // foreground reader can promote it and receive progress/passes.
                return await withLock(path.join(this.cache, key + ".lock"), async () => {
                  const latest = this.preferred(cacheKey), recovered = latest && await this.finished(path.join(this.cache, latest));
                  if (recovered) return recovered;
                  const recovery = hash(JSON.stringify([cacheKey, randomUUID()])).slice(0, 32);
                  return withLock(path.join(this.cache, recovery + ".lock"), () =>
                    this.compileOnce(rev, tree, recovery, cacheKey, context, targets, seed, date, dated, partial, { ...compileOptions, force: true }, scopeKey, stop.signal));
                });
              }
            }
            return (await this.finished(folder)) ??
              await withLock(path.join(this.cache, key + ".lock"), async () =>
                (await this.finished(folder)) ?? this.compileOnce(rev, tree, key, cacheKey, context, targets, seed, date, dated, partial, compileOptions, scopeKey, stop.signal, forceGuard),
              );
          } finally {
            cleanup();
          }
        })();
        if (!settled) {
          stops.set(scopeKey, stop);
          building.set(scopeKey, attempt);
          buildingDates.set(scopeKey, `${date.SOURCE_DATE_EPOCH}\0${date.FORCE_SOURCE_DATE ?? ""}`);
        }
        // Others may still wait for it after this caller cancelled.
        attempt.catch(() => undefined);
        return await until(attempt);
      }
    } finally {
      if (forceGuard && forcedLatest.get(forceGuard.key) === forceGuard.token) forcedLatest.delete(forceGuard.key);
      if (leave) signal?.removeEventListener("abort", leave);
      if (waiters.delete(waiter)) {
        if (!waiters.size) {
          if (waiting.get(scopeKey) === waiters) {
            waiting.delete(scopeKey);
            followers.delete(scopeKey);
            stops.get(scopeKey)?.abort();
          }
        } else reprioritize();
      }
    }
  }
  private async compileOnce(
    rev: string,
    tree: string,
    key: string,
    cacheKey: string,
    context: string,
    targets: string[],
    seed: BuildInfo | null,
    date: ReturnType<typeof buildDate>,
    dated: boolean,
    partial: boolean,
    options: { force?: boolean; progress?: (progress: BuildProgress) => void; pastErrors?: boolean; perlEnv?: NodeJS.ProcessEnv; mode?: PreviewMode; onState?: (state: "queued" | "running") => void },
    requestKey = this.scopeKey(key),
    signal?: AbortSignal,
    forceGuard?: { key: string; token: number },
  ) {
    const pastErrors = options.pastErrors ?? false;
    if (signal?.aborted) throw new Cancelled();
    // A build continues from the completed one with the same targets whose
    // sources differ least from this one, or a full build from the author's
    // own latexmk output, as latexmk does when a folder is compiled again:
    // unchanged files are cloned and LaTeX keeps its state, so it reruns
    // only as often as the edit requires. The first build of a set of
    // chapters continues from its seed, whose auxiliary files it reads
    // anyway: latexmk's record and the state packages keep in the folder,
    // such as minted's cache, come along, so it reruns only what leaving out
    // the other chapters changes. Manual recompilation starts clean, and so
    // does a retry when leftover state broke a build.
    const start = options.force ? null : (await this.closest(context, targets, tree)) ?? (partial ? (seed && { info: seed, date: null }) : "author" as const);
    const waiters = [...(waiting.get(requestKey) ?? [])],
      priority = waiters.reduce<BuildPriority>((top, w) => (RANK[current(w.priority)] > RANK[top] ? current(w.priority) : top), "background");
    const extra = followers.get(requestKey);
    if (extra) followers.delete(requestKey);
    const run: Active = { key: requestKey, priority, paused: false, watchers: new Set([...waiters.flatMap((w) => (w.pass ? [w.pass] : [])), ...(extra ?? [])]) };
    active.add(run);
    // Keep the latest update even when nobody initially requested progress:
    // another task or PDF view can join this shared compilation later.
    const progress = (value: BuildProgress) => {
      run.progress = value;
      for (const waiter of waiting.get(requestKey) ?? []) waiter.progress?.(value);
    };
    let continuation = start, result: BuildInfo;
    const knownDirectories = (start && start !== "author" ? start.info : seed)?.tikzDirectories ?? [];
    const tikzDirectories = new Set(knownDirectories.filter(dir => tikzDirectory(dir + "/cache.md5") === dir));
    try {
      for (;;) {
        try {
          result = await this.compile(rev, tree, key, targets, seed, date, dated, continuation, tikzDirectories, progress, run, signal, pastErrors, options.perlEnv, context, options.mode ?? "standard", options.onState);
          break;
        } catch (error) {
          if (error instanceof Cancelled || signal?.aborted) throw error;
          // TeX writes TikZ's checksum before running its external compiler.
          // Git does not retain empty cache directories and latexmk's output
          // directory needs its own copy of the directory structure.
          const directories = error instanceof BuildError ? error.details.flatMap(line => {
            const file = /Can't write on file `([^']+\.md5)'/i.exec(line)?.[1];
            const directory = file && tikzDirectory(file);
            return directory && !tikzDirectories.has(directory) ? [directory] : [];
          }) : [];
          if (directories.length && tikzDirectories.size < knownDirectories.length + 8) {
            for (const directory of directories) tikzDirectories.add(directory);
            continue;
          }
          // As before, retry from clean auxiliary state if it broke the build.
          if (!continuation || !auxiliaryBuildError(error)) throw error;
          continuation = null;
        }
      }
    } finally {
      active.delete(run);
      schedule();
    }
    // A forced build that was superseded by a newer force must not write the
    // cache's preferred pointer or newest-result history when it finishes late.
    const staleForce = options.force && (signal?.aborted || (forceGuard && forcedLatest.get(forceGuard.key) !== forceGuard.token));
    // Full results govern seed selection, including recovered diagnostics.
    // closest() separately excludes their auxiliary state from continuation.
    if (!staleForce && !pastErrors && (!result.errors?.length || !partial)) await this.remember(targets, { key, context, date: date.SOURCE_DATE_EPOCH, tree, dated });
    if (options.force && !staleForce) {
      const preferred = this.preferredFile(cacheKey);
      await withLock(preferred, async () => {
        if (signal?.aborted || (forceGuard && forcedLatest.get(forceGuard.key) !== forceGuard.token)) return;
        await writeJsonAsync(preferred, { key });
      });
    }
    return result;
  }
  private preferredFile(key: string) {
    return path.join(this.cache, key + ".preferred.json");
  }
  private preferred(key: string): string | null {
    return preferredBuild(this.cache, key);
  }
  /** Reuse an immutable published build while its cached PDF is available. */
  async completed(key: string) {
    return /^[a-f0-9]{32}$/.test(key) ? this.finished(path.join(this.cache, key)) : null;
  }
  /** Remember a completed seed retry so later readers keep the recovered
   *  chapter PDF instead of refreshing the same full baseline again. */
  async markSeedRetried(info: BuildInfo): Promise<BuildInfo> {
    if (info.seedRetried || info.targets[0] === "full" || !auxiliaryDiagnostics(info.errors)) return info;
    return withLock(path.join(this.cache, info.key + ".lock"), async () => {
      const folder = path.join(this.cache, info.key), saved = await this.finished(folder);
      if (!saved) return info;
      const result = { ...saved, seedRetried: true };
      await writeJsonAsync(path.join(folder, "result.json"), result);
      return result;
    });
  }
  // A completed build in this folder, whose PDF is still there.
  private async finished(folder: string) {
    try {
      const cached = JSON.parse(await fs.promises.readFile(path.join(folder, "result.json"), "utf8")) as BuildInfo;
      await fs.promises.access(cached.pdf);
      const time = new Date();
      await fs.promises.utimes(folder, time, time).catch(() => undefined);
      return cached;
    } catch {
      return null;
    }
  }
  // Review rounds build the same chapters again and again (\includeonly), so
  // each set of targets continues from its own recent builds.
  private latestFile(targets: string[]) {
    const name = JSON.stringify(targets) === '["full"]' ? "latest.json" : `latest-${hash(JSON.stringify(targets)).slice(0, 16)}.json`;
    return path.join(this.cache, name);
  }
  private recentFile(targets: string[]) {
    return this.latestFile(targets).replace(/latest(-[0-9a-f]+)?\.json$/, "recent$1.json");
  }
  private recent(targets: string[]): Recent[] {
    const list = readJson<unknown>(this.recentFile(targets), []),
      latest = readJson<Partial<Recent> | null>(this.latestFile(targets), null),
      valid = (r: unknown): r is Recent => typeof (r as Recent)?.key === "string" && /^[0-9a-f]{32}$/.test((r as Recent).key) && typeof (r as Recent).context === "string";
    const entries = (Array.isArray(list) ? list : []).filter(valid);
    // latest.json, also written by earlier versions, names the newest build.
    if (valid(latest) && !entries.some((r) => r.key === latest.key)) entries.unshift(latest);
    return entries;
  }
  private async remember(targets: string[], entry: Recent) {
    // Concurrent builds of different versions rewrite this shared history.
    await withLock(this.recentFile(targets) + ".lock", async () => {
      const entries = [entry, ...this.recent(targets).filter((r) => r.key !== entry.key)].slice(0, RECENT);
      await writeJsonAsync(this.recentFile(targets), entries);
      await writeJsonAsync(this.latestFile(targets), entry);
    });
  }
  // Of the recent builds that can be continued, the one whose sources differ
  // in the fewest files from `tree`, preferring the newer: after a review or a
  // speculative build, the manuscript's own previous build may be further
  // from the next version than either.
  private async closest(context: string, targets: string[], tree: string): Promise<{ info: BuildInfo; date: unknown } | null> {
    const candidates = (await Promise.all(this.recent(targets).filter((r) => r.context === context).map(async (r) => {
      try {
        const info = JSON.parse(await fs.promises.readFile(path.join(this.cache, r.key, "result.json"), "utf8")) as BuildInfo;
        if (info.errors?.length) return null;
        if (JSON.stringify(info.targets) !== JSON.stringify(targets)) return null;
        await Promise.all([fs.promises.access(info.pdf), fs.promises.access(info.root)]);
        const changed = info.tree === tree ? 0 : (await this.repo.runAsync(["diff-tree", "-r", "--name-only", "-z", info.tree, tree])).toString().split("\0").filter(Boolean).length;
        // An ordinary preview may have kept an older PDF without running TeX.
        // Its request date does not prove which date its pages actually show.
        return { info, date: r.dated ? r.date : null, changed };
      } catch {
        return null;
      }
    }))).filter((c) => c !== null);
    let best: (typeof candidates)[number] | null = null;
    for (const candidate of candidates) if (!best || candidate.changed < best.changed) best = candidate;
    return best && { info: best.info, date: best.date };
  }
  private async compile(
    rev: string,
    tree: string,
    key: string,
    targets: string[],
    seed: BuildInfo | null,
    date: ReturnType<typeof buildDate>,
    dated: boolean,
    start: { info: BuildInfo; date: unknown } | "author" | null,
    tikzDirectories: Set<string>,
    progress?: (progress: BuildProgress) => void,
    scheduled?: Active,
    signal?: AbortSignal,
    pastErrors = false,
    perlEnv?: NodeJS.ProcessEnv,
    context = "",
    mode: PreviewMode = "standard",
    onState?: (state: "queued" | "running") => void,
  ): Promise<BuildInfo> {
    const p = this.project,
      haltOnError = p.halt_on_error && !pastErrors,
      partial = JSON.stringify(targets) !== '["full"]',
      folder = path.join(this.cache, key);
    // A cancelled build leaves nothing behind: no result, log or folder, so
    // that no later build continues from it or shows it.
    const abandon = async () => {
      await fs.promises.rm(folder, { recursive: true, force: true });
      throw new Cancelled();
    };
    await fs.promises.rm(folder, { recursive: true, force: true });
    const source = path.join(folder, "src");
    const base = start && start !== "author" ? start.info : null;
    await this.repo.export(rev, p.source_dir, source, base ? { root: base.root, tree: base.tree } : undefined);
    if (mode !== "standard") await applyDraftToSource(source);
    if (signal?.aborted) return abandon();
    const cwd = path.join(
        source,
        path.posix.relative(p.source_dir || ".", p.doc_dir || "."),
      ),
      main = path.posix.basename(p.main),
      job = path.posix.basename(main, path.posix.extname(main)),
      out = path.join(cwd, "build");
    if (p.format === "markdown") {
      onState?.("running");
      return this.compileMarkdown(tree, key, source, cwd, main);
    }
    if (!(await prepareBuildDirectory(source, out)))
      throw new BuildError("LaTeX failed to compile.", ["The build output path must be a directory inside the snapshot."]);
    if (p.format === "typst")
      return this.compileTypst(tree, key, source, cwd, out, main, job, date, progress, scheduled, signal, onState);
    const included = includes(await fs.promises.readFile(path.join(cwd, main), "utf8"));
    const auxDirectories = [...new Set(included.map(target => path.dirname(path.resolve(out, target + ".aux"))))];
    const prepared = await Promise.all(auxDirectories.map(dir => prepareBuildDirectory(source, dir)));
    const readyDirs = new Set(auxDirectories.filter((_, index) => prepared[index]));
    await Promise.all([
      ...[...tikzDirectories].flatMap(directory => [
        prepareBuildDirectory(source, path.join(cwd, directory)),
        prepareBuildDirectory(source, path.join(out, directory)),
      ]),
    ]);
    // A manual recompilation, or a retry after leftover state broke a build,
    // starts clean (start is then null).
    if (p.compiler === "phitex" && !partial)
      return this.compilePhitex(tree, key, source, cwd, out, main, included, tikzDirectories, date, start === null, haltOnError, progress, scheduled, signal, context, mode, onState);
    // Preview outputs carry across days. A dated comparison can still use
    // older auxiliary state, but TeX must refresh the date on its pages.
    // Pages of other targets, such as a chapter build's full seed, are never
    // this build's output: without them latexmk has to run TeX.
    // A build past errors starts without them: its PDF is then the one TeX
    // wrote, not one left over that latexmk stopped before replacing.
    const reused = !pastErrors && base !== null && JSON.stringify(base.targets) === JSON.stringify(targets)
      && (!dated || (start !== "author" && start?.date === date.SOURCE_DATE_EPOCH));
    if (base) {
      const previous = path.dirname(base.pdf);
      await Promise.all((await filesIn(previous))
        .filter((file) => !/\.fls$/i.test(file) && (reused || !OUTPUT.test(file)))
        .map((file) => clone(file, path.join(out, path.relative(previous, file)))));
      // latexmk names files below this folder relative to it; one it named
      // absolutely must be checked here, not in the build this continues.
      await relocate(path.join(out, job + ".fdb_latexmk"), path.dirname(base.root), folder);
    } else if (start === "author") {
      // Only this job's state: the author's folder may hold other editions.
      const own = path.join(p.root, p.doc_dir, "build");
      if (fs.existsSync(path.join(own, job + ".fdb_latexmk")))
        await Promise.all([
          ...(await fs.promises.readdir(own)).filter((name) => (name.startsWith(job + ".") && !OUTPUT.test(name) && !name.endsWith(".fls")) || name.startsWith("_minted")),
          ...included.flatMap(target => {
            const file = path.resolve(out, target + ".aux"), relative = relativeInside(out, file);
            return relative && readyDirs.has(path.dirname(file)) ? [relative] : [];
          }),
        ].map(async (name) => {
          try {
            if ((await fs.promises.stat(path.join(own, name))).isDirectory()) await fs.promises.cp(path.join(own, name), path.join(out, name), { recursive: true });
            else await clone(path.join(own, name), path.join(out, name));
          } catch {
            /* A missing file is regenerated. */
          }
        }));
    }
    if (signal?.aborted) return abandon();
    // Only a matching completed build can supply an existing PDF.
    if (!reused) await Promise.all(["pdf", "xdv"].map((ext) => fs.promises.rm(path.join(out, `${job}.${ext}`), { force: true })));
    const pdf = path.join(out, job + ".pdf"),
      previousPdf = await fs.promises.stat(pdf, { bigint: true }).catch(() => null);
    const args = [
      "-norc",
      ...(p.latexmkrc
        ? ["-r", path.posix.relative(p.doc_dir || ".", p.latexmkrc)]
        : []),
      { pdflatex: "-pdf", xelatex: "-xelatex", lualatex: "-lualatex" }[
        p.engine
      ],
      "-outdir=build",
      `-jobname=${job}`,
      "-synctex=1",
      "-interaction=nonstopmode",
      // latexmk -f runs the remaining passes and the PDF driver after errors.
      ...(haltOnError ? ["-halt-on-error"] : ["-f"]),
      "-file-line-error",
    ];
    // The outline trace comes first; a chapter build adds its \includeonly.
    const trace = path.join(folder, "papilot-trace.tex");
    await fs.promises.writeFile(trace, OUTLINE_TRACE + "\n");
    let pretex = `\\input{${path.relative(cwd, trace).split(path.sep).join("/")}}`;
    if (partial) {
      // Chapters outside \includeonly keep the seed's auxiliary files, also
      // when this build continues from an earlier one built on another seed.
      // latexmk compares contents, so an unchanged chapter causes no rerun.
      const seedOut = path.dirname(seed!.pdf),
        others = new Set(included.filter((target) => !targets.includes(target)).map((target) => path.join(...target.split("/")) + ".aux"));
      await Promise.all((await filesIn(seedOut)).filter((file) => AUXILIARY.has(path.extname(file))).map(async (file) => {
        const relative = path.relative(seedOut, file), target = path.join(out, relative);
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        if (others.has(relative) || !fs.existsSync(target)) await fs.promises.copyFile(file, target);
      }));
      const preload = Object.entries(p.preload)
        .filter(
          ([name, file]) =>
            !targets.includes(name) && fs.existsSync(path.join(cwd, file)),
        )
        .map(([, file]) => `\\input{${file}}`)
        .join("");
      pretex += `\\includeonly{${targets.join(",")}}` + (preload ? `\\AtBeginDocument{${preload}}` : "");
    }
    // On Windows, Git for Windows' Perl can strip backslashes and braces from
    // a preamble argument. Load the preamble from an rc file.
    const pretexRc = path.join(folder, "papilot-pretex.latexmkrc");
    // Encode the UTF-8 bytes so chapter and preload names remain data in Perl.
    const pretexHex = Buffer.from(pretex, "utf8").toString("hex");
    await fs.promises.writeFile(pretexRc, "$pre_tex_code = pack('H*', '" + pretexHex + "');\n");
    args.push("-r", path.relative(cwd, pretexRc).split(path.sep).join("/"), "-usepretex");
    // latexmk only reruns TeX for changed inputs. Output carried over from a
    // build without the trace would stay without one, so TeX runs once more.
    if (fs.existsSync(path.join(out, job + ".fdb_latexmk")) && !fs.existsSync(path.join(out, job + ".papilot"))) args.push("-g");
    // Each pass's pages are shown once latexmk decides to run more than that
    // pass: a bibliography or another pass. The last pass's are the result.
    // A background build keeps its passes too, for whoever starts waiting
    // for it before it ends.
    const passes = path.join(folder, "passes"),
      keeping = Boolean(scheduled && (scheduled.watchers.size || scheduled.priority === "background"));
    let saved = 0, followed = 0, shown = 0, previewing = Promise.resolve();
    const kept = new Set<number>();
    // Pass previews are only useful while the build still has work left. A
    // PDF conversion rule pauses them so queued conversions do not run beside
    // the final PDF; a later TeX rule (XeLaTeX emits xdvipdfmx between passes)
    // resumes them. The build ending closes previews for good.
    let previewsPaused = false, previewsClosed = false, activePreview: AbortController | undefined;
    const holdPreviews = () => { previewsPaused = true; activePreview?.abort(); };
    const closePreviews = () => { previewsPaused = true; previewsClosed = true; activePreview?.abort(); };
    const abortPreviews = () => closePreviews();
    const preview = () => {
      if (!scheduled?.watchers.size || followed <= shown) return;
      const number = (shown = followed);
      previewing = previewing.then(async () => {
        if (previewsClosed || previewsPaused) return;
        const controller = new AbortController();
        activePreview = controller;
        try {
          const dir = path.join(passes, String(number)), xdv = path.join(dir, job + ".xdv"), file = path.join(dir, job + ".pdf");
          if (fs.existsSync(xdv)) {
            await capture("xdvipdfmx", ["-q", "-E", "-o", file, xdv], { cwd, env: { ...process.env, ...date }, timeout: 300000, signal: controller.signal });
            if (controller.signal.aborted) return;
            await fs.promises.rm(xdv, { force: true });
          }
          if (controller.signal.aborted) return;
          await fs.promises.access(file);
          if (controller.signal.aborted) return;
          kept.add(number);
          for (const watcher of scheduled.watchers) watcher({ pass: number, pdf: file, root: source, cwd });
        } finally {
          if (activePreview === controller) activePreview = undefined;
        }
      }).catch(() => undefined);
    };
    if (scheduled) scheduled.followed = preview;
    let pending = "";
    const watch = (chunk: Buffer) => {
      const lines = (pending + chunk.toString("latin1")).split("\n");
      pending = lines.pop()!;
      for (const line of lines) {
        const done = SAVED.exec(line), next = NEXT.exec(line);
        if (done) saved = Number(done[1]);
        else if (next) {
          const pdfRule = /^(?:xdvipdfmx|dvipdfmx?|dvips|ps2pdf)$/.test(next[1]);
          if (pdfRule) holdPreviews();
          else {
            if (/^(?:pdf|xe|lua)?latex$/.test(next[1])) previewsPaused = false;
            if (!previewsPaused && saved > followed) { followed = saved; preview(); }
          }
        }
      }
    };
    if (keeping) {
      // MiKTeX's Windows launcher strips embedded quotes when forwarding -e
      // to Perl. Keep the code in this build's cache, outside the exported
      // paper, and load it after the project's own rc file.
      const hook = path.join(folder, "papilot-pass.latexmkrc");
      await fs.promises.writeFile(hook, PASS_HOOK + "\n");
      // The cache is an ancestor of cwd: a relative path also avoids passing
      // Unicode checkout paths through a legacy Windows Perl code page.
      args.push("-r", path.relative(cwd, hook).split(path.sep).join("/"));
    }
    // A repository can contain a filename that looks like a latexmk option.
    args.push(main.startsWith("-") ? "./" + main : main);
    const transcript = path.join(folder, "latexmk.log"),
      log = await fs.promises.open(transcript, "w"),
      // Pages are counted against the build this one continues from.
      read = progress
        ? progressReader(
            progress,
            writtenPages(
              base
                ? path.join(path.dirname(base.pdf), job + ".log")
                : path.join(p.root, p.doc_dir, "build", job + ".log"),
            ),
          )
        : null;
    let failure: Error | null = null, writing = Promise.resolve();
    // A share of the TeX pool for as long as latexmk runs; another process
    // borrowing it stops this build meanwhile (see schedule).
    const lease = new Lease(() => scheduled?.priority ?? "normal");
    if (scheduled) { scheduled.lease = lease; lease.onLent = schedule; }
    // Waiting for a slot ends at once.
    const release = () => void lease.release();
    signal?.addEventListener("abort", release, { once: true });
    onState?.("queued");
    try {
      await lease.ready;
      if (signal?.aborted) throw new Cancelled();
      onState?.("running");
    } catch (error) {
      signal?.removeEventListener("abort", release);
      if (scheduled) scheduled.lease = undefined;
      await lease.release();
      await log.close();
      if (signal?.aborted) return abandon();
      throw error;
    }
    signal?.removeEventListener("abort", release);
    const ran = now();
    if (signal?.aborted) closePreviews();
    else signal?.addEventListener("abort", abortPreviews, { once: true });
    try {
      await runAsync("latexmk", args, {
        cwd,
        env: {
          ...process.env,
          ...perlEnv,
          ...date,
          ...(keeping ? { PAPILOT_PASS_DIR: passes.replaceAll("\\", "/"), PAPILOT_PASS_FILES: ["xdv", "pdf", "synctex.gz"].map((ext) => `build/${job}.${ext}`).join("\n") } : {}),
        },
        timeout: 1800000,
        signal,
        started: (child) => {
          lease.attach(child);
          if (!scheduled) return;
          scheduled.child = child;
          schedule();
        },
        output: (chunk) => {
          writing = writing.then(() => log.write(chunk)).then(() => undefined, () => undefined);
          read?.(chunk);
          if (keeping) watch(chunk);
        },
      });
    } catch (error) {
      failure = error as Error;
    } finally {
      if (scheduled) { scheduled.child = undefined; scheduled.paused = false; scheduled.lease = undefined; schedule(); }
      lease.detach();
      await lease.release();
      await writing;
      await log.close();
      closePreviews();
      // A preview whose cancellation is slow must not hold the finished build.
      let previewTimer: NodeJS.Timeout | undefined;
      await Promise.race([previewing, new Promise<void>(resolve => { previewTimer = setTimeout(resolve, 1000); previewTimer.unref?.(); })]);
      if (previewTimer) clearTimeout(previewTimer);
      signal?.removeEventListener("abort", abortPreviews);
    }
    if (failure instanceof Cancelled) return abandon();
    // Passes that were not shown are not needed.
    if (scheduled) scheduled.followed = undefined;
    if (keeping) for (let number = 1; number <= saved; number++) if (!kept.has(number)) await fs.promises.rm(path.join(passes, String(number)), { recursive: true, force: true });
    const texLog = path.join(out, job + ".log"),
      writtenPdf = await fs.promises.stat(pdf, { bigint: true }).catch(() => null),
      freshPdf = writtenPdf && (!previousPdf || writtenPdf.ino !== previousPdf.ino || writtenPdf.mtimeNs !== previousPdf.mtimeNs || writtenPdf.ctimeNs !== previousPdf.ctimeNs);
    if (reused && !failure)
      await Promise.all([path.join(out, job + ".synctex.gz"), texLog].map((file) => relocate(file, path.dirname(base!.root), folder)));
    const logBytes = await fs.promises.readFile(texLog).catch(() => Buffer.alloc(0)),
      logText = unwrapLog(logBytes, logEncoding).join("\n"),
      fatal = fatalLog(logBytes),
      // latexmk reports the errors TeX went past with its exit status. A
      // latexmk that a timeout or a shutdown killed has none, and may have
      // left the PDF unfinished.
      past = !haltOnError && !fatal && failure instanceof ProcessError && / failed \(\d+\)$/.test(failure.message) && freshPdf;
    let errors: string[] | undefined;
    if (past) {
      const transcriptText = await fs.promises.readFile(transcript, "utf8");
      errors = compilerDiagnostics(logText, transcriptText);
      if (!errors.length) errors = transcriptText.split("\n").slice(-25);
    }
    // Retry stale continuation state once, even if TeX wrote a PDF. After
    // that clean attempt, current source may still generate auxiliary errors;
    // retain its recovered PDF and diagnostics, including for chapter builds.
    const auxiliaryFailure = start && auxiliaryDiagnostics(errors);
    if ((!past && failure) || !writtenPdf || auxiliaryFailure) {
      const transcriptText = await fs.promises.readFile(transcript, "utf8"),
        details = compilerDiagnostics(logText, transcriptText),
        kept = path.join(p.state, "logs", key + ".log");
      await fs.promises.mkdir(path.dirname(kept), { recursive: true });
      await fs.promises.writeFile(
        kept,
        Buffer.concat([
          Buffer.from(transcriptText, "utf8"),
          ...(logBytes.length ? [Buffer.from("\n\n--- TeX log ---\n", "utf8"), logBytes] : []),
        ]),
      );
      const tail = transcriptText.split("\n").slice(-25);
      await fs.promises.rm(folder, { recursive: true, force: true });
      throw new BuildError(
        failure?.message.includes("ENOENT")
          ? "latexmk was not found. Install TeX Live or MacTeX."
          : "LaTeX failed to compile.",
        details.length ? details : tail,
        kept,
        isTransientBuildFailure(failure),
      );
    }
    const result: BuildInfo = {
      key,
      tree,
      targets,
      root: source,
      cwd,
      pdf,
      seconds: Math.round((now() - ran) * 10) / 10,
      warnings: warnings(logText),
      ...(tikzDirectories.size ? { tikzDirectories: [...tikzDirectories] } : {}),
      ...(errors ? { errors } : {}),
      ...(mode !== "standard" ? { mode } : {}),
    };
    await writeJsonAsync(path.join(folder, "result.json"), result);
    return result;
  }
  // Typst compiles the whole document in one quick run. It writes no
  // SyncTeX, so the build maps the PDF's text back to the source instead
  // (see text-map.ts).
  // A Markdown document needs no compiler: Papilot's page renders it, from the
  // snapshot this build keeps of it, each block knowing its source lines.
  private async compileMarkdown(tree: string, key: string, source: string, cwd: string, main: string): Promise<BuildInfo> {
    const result: BuildInfo = { key, tree, targets: ["full"], root: source, cwd, pdf: path.join(cwd, main), seconds: 0, warnings: [] };
    await writeJsonAsync(path.join(path.dirname(source), "result.json"), result);
    return result;
  }
  private async compileTypst(
    tree: string,
    key: string,
    source: string,
    cwd: string,
    out: string,
    main: string,
    job: string,
    date: ReturnType<typeof buildDate>,
    progress?: (progress: BuildProgress) => void,
    scheduled?: Active,
    signal?: AbortSignal,
    onState?: (state: "queued" | "running") => void,
  ): Promise<BuildInfo> {
    const p = this.project,
      folder = path.dirname(source),
      pdf = path.join(out, job + ".pdf"),
      deps = path.join(folder, "typst-deps.json"),
      transcript = path.join(folder, "typst.log");
    const abandon = async () => {
      await fs.promises.rm(folder, { recursive: true, force: true });
      throw new Cancelled();
    };
    // Output tracked in Git is not this build's.
    await fs.promises.rm(pdf, { force: true });
    // A share of the TeX pool for as long as Typst runs (see schedule).
    const lease = new Lease(() => scheduled?.priority ?? "normal");
    if (scheduled) { scheduled.lease = lease; lease.onLent = schedule; }
    const release = () => void lease.release();
    signal?.addEventListener("abort", release, { once: true });
    let failure: Error | null = null, output = "", ran = now();
    try {
      onState?.("queued");
      try { await lease.ready; }
      catch (error) { if (signal?.aborted) return await abandon(); throw error; }
      signal?.removeEventListener("abort", release);
      if (signal?.aborted) return await abandon();
      onState?.("running");
      progress?.({ step: "tex", pass: 1, pages: 0, total: null });
      ran = now();
      try {
        await runAsync("typst", [
          "compile", "--root", source, "--diagnostic-format", "short", "--deps", deps, "--deps-format", "json",
          main.startsWith("-") ? "./" + main : main, path.relative(cwd, pdf),
        ], {
          cwd,
          env: { ...process.env, ...date },
          timeout: 1800000,
          signal,
          started: (child) => {
            lease.attach(child);
            if (!scheduled) return;
            scheduled.child = child;
            schedule();
          },
          output: (chunk) => { output += chunk.toString(); },
        });
      } catch (error) {
        failure = error as Error;
      } finally {
        if (scheduled) { scheduled.child = undefined; scheduled.paused = false; scheduled.lease = undefined; schedule(); }
        lease.detach();
        await lease.release();
      }
    } finally {
      signal?.removeEventListener("abort", release);
      if (scheduled?.lease === lease) scheduled.lease = undefined;
      await lease.release();
    }
    if (failure instanceof Cancelled) return abandon();
    await fs.promises.writeFile(transcript, output);
    const lines = output.split(/\r?\n/),
      diagnostics = (kind: string) => lines.filter((line) => TYPST_DIAGNOSTIC.exec(line)?.[4] === kind);
    // Typst writes no PDF when the document has an error.
    if (failure || !fs.existsSync(pdf)) {
      const kept = path.join(p.state, "logs", key + ".log"), errors = diagnostics("error");
      await fs.promises.mkdir(path.dirname(kept), { recursive: true });
      await fs.promises.writeFile(kept, output);
      await fs.promises.rm(folder, { recursive: true, force: true });
      throw new BuildError(
        failure?.message.includes("ENOENT") ? TYPST_MISSING : "Typst failed to compile.",
        errors.length ? errors : lines.filter(Boolean).slice(-25),
        kept,
        isTransientBuildFailure(failure),
      );
    }
    try {
      const inputs = (readJson<{ inputs?: unknown }>(deps, {}).inputs ?? []) as unknown[];
      const { writeTextMap } = await import("../render/text-map.ts"), root = path.join(cwd, main);
      const files = inputs.flatMap((input) => {
        if (typeof input !== "string" || !/\.typ$/i.test(input)) return [];
        const file = path.resolve(cwd, input);
        return relativeInside(source, file) === null || file === root ? [] : [file];
      });
      writeTextMap(pdf, [root, ...files].map((file) => ({ file, format: "typst" as const })), source);
    } catch {
      // Without a map the PDF still shows; notes and reviews then find no source lines.
    }
    const result: BuildInfo = {
      key,
      tree,
      targets: ["full"],
      root: source,
      cwd,
      pdf,
      seconds: Math.round((now() - ran) * 10) / 10,
      warnings: diagnostics("warning"),
    };
    await writeJsonAsync(path.join(folder, "result.json"), result);
    return result;
  }
  // PhiTeX keeps what it built of a document by the absolute paths of its
  // main file and output folder, and rebuilds only what an edit affects. Its
  // builds therefore run in working folders that persist, synced to the
  // version being built, and copy their output into the build's own folder.
  // A working folder is a sibling of the build folders with a name of the
  // same length, so relocate() rewrites the paths that SyncTeX names.
  private async compilePhitex(
    tree: string,
    key: string,
    source: string,
    cwd: string,
    out: string,
    main: string,
    included: string[],
    tikzDirectories: Set<string>,
    date: ReturnType<typeof buildDate>,
    clean: boolean,
    haltOnError: boolean,
    progress?: (progress: BuildProgress) => void,
    scheduled?: Active,
    signal?: AbortSignal,
    context = "",
    mode: PreviewMode = "standard",
    onState?: (state: "queued" | "running") => void,
  ): Promise<BuildInfo> {
    const p = this.project,
      folder = path.dirname(source),
      job = path.posix.basename(main, ".tex"),
      file = main.startsWith("-") ? "./" + main : main,
      pdf = path.join(out, job + ".pdf"),
      texLog = path.join(out, job + ".log"),
      transcript = path.join(folder, "phitex.log");
    const abandon = async () => {
      await fs.promises.rm(folder, { recursive: true, force: true });
      throw new Cancelled();
    };
    // Output tracked in Git is not this build's.
    await Promise.all([pdf, texLog].map((name) => fs.promises.rm(name, { force: true })));
    // A share of the TeX pool for as long as PhiTeX runs (see schedule).
    const lease = new Lease(() => scheduled?.priority ?? "normal");
    if (scheduled) { scheduled.lease = lease; lease.onLent = schedule; }
    const release = () => void lease.release();
    signal?.addEventListener("abort", release, { once: true });
    let failure: Error | null = null, fresh = false, ran = now();
    try {
      // Waiting for a slot ends at once when the build is cancelled.
      onState?.("queued");
      try { await lease.ready; }
      catch (error) { if (signal?.aborted) return await abandon(); throw error; }
      signal?.removeEventListener("abort", release);
      if (signal?.aborted) return await abandon();
      onState?.("running");
      // `context` covers the compiler choice, engine version and selected
      // environment; the working folder itself is already keyed by the
      // project signature. Include this engine's own build (SELF), the
      // effective date, entry, engine binary, the `phitex` executable itself
      // (an upgrade changes what it writes, even for the same TeX engine)
      // and its version, halt setting and included/tikz inputs. Everything
      // that can change the PDF or companion files must match the marker.
      const executableIdentity = async (command: string) => {
          const found = which(command);
          if (!found) return "";
          const stat = await fs.promises.stat(found).catch(() => null);
          return stat ? `${found}:${stat.size}:${Math.round(stat.mtimeMs)}` : found;
        },
        engineVersion = which(p.engine) ? await commandVersion(p.engine).catch(() => "") : "",
        phitexExecutable = await executableIdentity("phitex"),
        phitexVersion = await commandVersion("phitex").catch(() => ""),
        env = { ...process.env, ...date },
        fingerprint = hash(JSON.stringify([
          context,
          SELF,
          tree,
          date.SOURCE_DATE_EPOCH,
          date.FORCE_SOURCE_DATE ?? null,
          p.engine,
          engineVersion,
          phitexExecutable,
          phitexVersion,
          p.main,
          main,
          file,
          haltOnError,
          process.platform,
          ...[...included].sort(),
          ...[...tikzDirectories].sort(),
          ...["TEXINPUTS", "BIBINPUTS", "BSTINPUTS", "TEXMFHOME", "TEXMFVAR", "TEXMFCNF", "OSFONTDIR", "FONTCONFIG_FILE"].map((name) => process.env[name] ?? ""),
        ]));
      const work = await this.phitexFolder(mode),
        workSource = path.join(work.folder, "src"),
        workCwd = path.join(workSource, path.relative(source, cwd)),
        workOut = path.join(workCwd, "build"),
        workPdf = path.join(workOut, job + ".pdf"),
        workLog = path.join(workOut, job + ".log"),
        workSynctex = path.join(workOut, job + ".synctex.gz"),
        marker = path.join(work.folder, "phitex-success.json"),
        outputs = [workPdf, workLog, workSynctex],
        outputNames = outputs.map((output) => path.basename(output));
      // A successful build's outputs are only reusable while all of its
      // required artifacts are present and their contents still match the
      // SHA-256 digests recorded in its marker. A digest, not a size: a file
      // replaced or corrupted at the same size must not be accepted.
      const artifactDigests = async () => {
        const digests: Record<string, string> = {};
        for (const output of outputs) {
          const stat = await fs.promises.stat(output).catch(() => null);
          if (!stat?.isFile() || stat.size <= 0) return null;
          digests[path.basename(output)] = createHash("sha256").update(await fs.promises.readFile(output)).digest("hex");
        }
        return digests;
      };
      const artifactsMatch = (recorded: unknown, digests: Record<string, string> | null) => {
        if (!digests || !recorded || typeof recorded !== "object") return false;
        const map = recorded as Record<string, unknown>;
        return Object.keys(map).length === outputNames.length && outputNames.every((name) => typeof map[name] === "string" && map[name] === digests[name]);
      };
      try {
        const markerData = readJson<{ fingerprint?: unknown; artifacts?: unknown } | null>(marker, null),
          marked = markerData?.fingerprint === fingerprint;
        // A marker speaks only for the attempt that published it. Invalidate
        // it before touching the working copy or compiling, so failure,
        // cancellation or an exception can never be reused later.
        await fs.promises.rm(marker, { force: true });
        // A clean build starts from a fresh copy of the sources, without
        // PhiTeX's saved state of the document or anything TeX wrote.
        if (clean && fs.existsSync(path.join(workCwd, main))) {
          await capture("phitex", ["clean", "-q", "-o", "build", file], { cwd: workCwd, env, check: false, signal }).catch((error) => { if (!(error instanceof Cancelled)) throw error; });
          await fs.promises.rm(workSource, { recursive: true, force: true });
        }
        if (signal?.aborted) return await abandon();
        const synced = await this.syncPhitex(work.folder, source, tree),
          reuseOutputs = !clean && !synced && marked && artifactsMatch(markerData?.artifacts, await artifactDigests());
        await this.tracePhitex(work.folder, path.join(workCwd, main), path.join(cwd, main));
        // TeX cannot create folders: those of included files' .aux and of
        // TikZ's external pictures must exist, as in latexmk's builds.
        await Promise.all([
          ...included.map((target) => prepareBuildDirectory(workSource, path.dirname(path.resolve(workOut, target + ".aux")))),
          ...[...tikzDirectories].flatMap((directory) => [prepareBuildDirectory(workSource, path.join(workCwd, directory)), prepareBuildDirectory(workSource, path.join(workOut, directory))]),
        ]);
        if (progress) progressReader(progress, writtenPages(path.join(workOut, job + ".log")));
        // When the source tree and build context are unchanged, the working
        // folder holds this build's complete successful outputs: skip the
        // (expensive) `phitex build` invocation and reuse them, mirroring
        // latexmk's `reused` handling. A changed tree, clean build or missing
        // companion artifact runs PhiTeX.
        if (!reuseOutputs) {
          // PhiTeX leaves an output whose bytes did not change as it is. Every
          // required output is removed, so that only this build's can be read.
          await Promise.all(outputs.map((name) => fs.promises.rm(name, { force: true })));
          const log = await fs.promises.open(transcript, "w");
          let writing = Promise.resolve();
          ran = now();
          try {
            await runAsync("phitex", ["build", "--engine", p.engine, "--synctex", "-o", "build", file], {
              cwd: workCwd,
              env,
              timeout: 1800000,
              signal,
              started: (child) => {
                lease.attach(child);
                if (!scheduled) return;
                scheduled.child = child;
                schedule();
              },
              output: (chunk) => {
                writing = writing.then(() => log.write(chunk)).then(() => undefined, () => undefined);
              },
            });
          } catch (error) {
            failure = error as Error;
          } finally {
            if (scheduled) { scheduled.child = undefined; scheduled.paused = false; scheduled.lease = undefined; schedule(); }
            lease.detach();
            await lease.release();
            await writing;
            await log.close();
          }
          if (failure instanceof Cancelled) return await abandon();
        } else {
          ran = now();
        }
        fresh = reuseOutputs ? true : fs.existsSync(workPdf);
        for (const output of await filesIn(workOut)) await clone(output, path.join(out, path.relative(workOut, output)));
        await fs.promises.writeFile(path.join(folder, "papilot-trace.tex"), OUTLINE_TRACE + "\n");
        await Promise.all([path.join(out, job + ".synctex.gz"), path.join(out, job + ".papilot"), texLog].map((name) => relocate(name, work.folder, folder)));
        const time = new Date();
        await fs.promises.utimes(work.folder, time, time).catch(() => undefined);
        const logBytes = await fs.promises.readFile(texLog).catch(() => Buffer.alloc(0)),
          logText = unwrapLog(logBytes, logEncoding).join("\n"),
          transcriptText = await fs.promises.readFile(transcript, "utf8").catch(() => ""),
          // PhiTeX, like latexmk -f, continues past errors and reports them with
          // its exit status.
          past = !haltOnError && !fatalLog(logBytes) && failure instanceof ProcessError && / failed \(\d+\)$/.test(failure.message) && fresh,
          errors = past ? compilerDiagnostics(logText, transcriptText) : [];
        // As with latexmk, errors in generated files left from earlier builds
        // fail this one, so that it is retried clean.
        if ((failure && !past) || !fresh || (!clean && auxiliaryDiagnostics(errors))) {
          const kept = path.join(p.state, "logs", key + ".log"),
            details = compilerDiagnostics(logText, transcriptText);
          await fs.promises.mkdir(path.dirname(kept), { recursive: true });
          await fs.promises.writeFile(
            kept,
            Buffer.concat([
              Buffer.from(transcriptText, "utf8"),
              ...(logBytes.length ? [Buffer.from("\n\n--- TeX log ---\n", "utf8"), logBytes] : []),
            ]),
          );
          await fs.promises.rm(folder, { recursive: true, force: true });
          throw new BuildError(
            failure?.message.includes("ENOENT") ? PHITEX_MISSING : "LaTeX failed to compile.",
            details.length ? details : transcriptText.split("\n").slice(-25),
            kept,
            isTransientBuildFailure(failure),
          );
        }
        // Publish atomically only after the build was accepted and every
        // required output is complete: errored, failed or cancelled attempts
        // (and older caches without this marker) are never reused.
        if (!failure && fresh) {
          const digests = await artifactDigests();
          if (digests) await writeJsonAsync(marker, { fingerprint, artifacts: digests });
        }
        const result: BuildInfo = {
          key,
          tree,
          targets: ["full"],
          ...(mode !== "standard" ? { mode } : {}),
          root: source,
          cwd,
          pdf,
          seconds: Math.round((now() - ran) * 10) / 10,
          warnings: warnings(logText),
          ...(past ? { errors: errors.length ? errors : transcriptText.split("\n").slice(-25) } : {}),
        };
        await writeJsonAsync(path.join(folder, "result.json"), result);
        return result;
      } finally {
        await work.release();
      }
    } finally {
      signal?.removeEventListener("abort", release);
      if (scheduled?.lease === lease) scheduled.lease = undefined;
      await lease.release();
    }
  }
  /** A PhiTeX working folder that no other build is using, locked. One per
   *  build running at once: the TeX pool bounds how many there are. */
  private async phitexFolder(mode: PreviewMode) {
    for (let slot = 0; ; slot++) {
      const folder = path.join(this.cache, hash(JSON.stringify([mode === "standard" ? "phitex" : "phitex-draft", signature(this.project), slot])).slice(0, 32));
      try {
        return { folder, release: await acquireLock(folder + ".lock", false) };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ELOCKED") throw error;
      }
    }
  }
  /** Records the outline as latexmk builds do (OUTLINE_TRACE). PhiTeX has no
   *  -usepretex, so the working copy of the main file inputs the trace first,
   *  on its first line: every line keeps its number. latexmk's builds enter
   *  the main file with \input, which the trace records and names its
   *  entries by; this build enters it the same way. */
  private async tracePhitex(work: string, main: string, source: string) {
    const trace = path.join(work, "papilot-trace.tex"), wanted = OUTLINE_TRACE + "\n", name = path.basename(main);
    if (await fs.promises.readFile(trace, "utf8").catch(() => null) !== wanted) await fs.promises.writeFile(trace, wanted);
    // Read the current snapshot: the working main may have replaced a link
    // whose target changed without changing the link's own Git entry.
    const text = await fs.promises.readFile(source),
      bom = text.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? 3 : 0,
      // As a string, like LaTeX's own file names: non-ASCII names too.
      enter = /^[^\\{}%#|]+$/.test(name) ? String.raw`\ifcsname papilot@w\endcsname\edef\CurrentFile{\detokenize{${name}}}\def\CurrentFilePath{}\csname papilot@w\endcsname{F|0||\CurrentFile}\fi` : "",
      input = Buffer.from(`\\input{${path.relative(path.dirname(main), trace).split(path.sep).join("/")}}${enter}`),
      traced = Buffer.concat([text.subarray(0, bom), input, text.subarray(bom)]);
    if ((await fs.promises.readFile(main)).equals(traced)) return;
    // A link may name a file outside the copy: write a file in its place.
    if ((await fs.promises.lstat(main)).isSymbolicLink()) await fs.promises.rm(main);
    await fs.promises.writeFile(main, traced);
  }
  /** Makes the working folder's copy of the sources that of `tree`, which
   *  `source` holds, replacing only the files that differ, so that PhiTeX
   *  reads only those again. What TeX wrote there stays. */
  private async syncPhitex(work: string, source: string, tree: string): Promise<boolean> {
    const state = path.join(work, "papilot.json"),
      copy = path.join(work, "src"),
      previous = readJson<{ tree?: unknown } | null>(state, null)?.tree;
    if (previous === tree && fs.existsSync(copy)) return false;
    await fs.promises.mkdir(work, { recursive: true });
    await writeJsonAsync(state, { tree: null });
    let synced = false;
    if (typeof previous === "string" && fs.existsSync(copy))
      try {
        // Paths relative to the source folder, whose trees these are.
        const fields = (await this.repo.runAsync(["diff-tree", "-r", "-z", "--no-renames", "--name-status", previous, tree])).toString().split("\0");
        for (let i = 0; i + 1 < fields.length; i += 2) {
          const target = path.join(copy, cleanPath(fields[i + 1]));
          await fs.promises.rm(target, { recursive: true, force: true });
          if (fields[i] === "D") continue;
          await fs.promises.mkdir(path.dirname(target), { recursive: true });
          await fs.promises.cp(path.join(source, fields[i + 1]), target, { verbatimSymlinks: true });
        }
        synced = true;
      } catch {
        // The earlier tree may be gone, or a file replaced a folder: copy all.
      }
    if (!synced) {
      await fs.promises.rm(copy, { recursive: true, force: true });
      const cloned = process.platform === "darwin" && (await capture("/bin/cp", ["-c", "-R", source, copy], { check: false })).status === 0;
      if (!cloned) await fs.promises.cp(source, copy, { recursive: true, verbatimSymlinks: true, force: true });
    }
    await writeJsonAsync(state, { tree });
    return true;
  }
  // Removes builds unused for `maxAge` seconds, except those in `keep` and the
  // two newest of each set of targets, which the next build continues from.
  async prune(keep: Set<string>, maxAge = 3 * 86400) {
    return pruneBuildCache(this.cache, keep, maxAge);
  }
}

/** Cache cleanup is shared across documents and needs no compilation settings. */
export async function pruneBuildCache(cache: string, keep: Set<string>, maxAge = 3 * 86400) {
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(cache, { withFileTypes: true }); }
    catch { return; }
    const kept = new Set(keep);
    for (const entry of entries)
      if (entry.isFile() && /^(?:recent|latest)(?:-[0-9a-f]+)?\.json$/.test(entry.name)) {
        const value = readJson<unknown>(path.join(cache, entry.name), null),
          list = Array.isArray(value) ? value : [value];
        for (const item of list.slice(0, 2)) if (typeof (item as Recent)?.key === "string") kept.add((item as Recent).key);
      }
    for (const entry of entries) {
      const folder = path.join(cache, entry.name);
      if (!entry.isDirectory() || entry.name.endsWith(".lock") || kept.has(entry.name)) continue;
      const stat = await fs.promises.stat(folder).catch(() => null);
      if (!stat || now() - stat.mtimeMs / 1000 <= maxAge) continue;
      await withLock(path.join(cache, entry.name + ".lock"), () => fs.promises.rm(folder, { recursive: true, force: true }));
      await fs.promises.rm(path.join(cache, entry.name + ".lock"), { force: true });
    }
    // Keep a missing refresh's pointer while its superseded output exists:
    // readers must rebuild, not silently fall back to that older PDF.
    for (const entry of entries) {
      const key = /^([0-9a-f]{32})\.preferred\.json$/.exec(entry.name)?.[1];
      if (!key) continue;
      const file = path.join(cache, key + ".preferred.json");
      await withLock(file, async () => {
        const preferred = preferredBuild(cache, key);
        if (!fs.existsSync(path.join(cache, key)) && (!preferred || !fs.existsSync(path.join(cache, preferred))))
          await fs.promises.rm(file, { force: true });
      });
    }
  }

function preferredBuild(cache: string, key: string): string | null {
    const value = readJson<{ key?: string } | null>(path.join(cache, key + ".preferred.json"), null);
    return typeof value?.key === "string" && /^[0-9a-f]{32}$/.test(value.key) ? value.key : null;
}
