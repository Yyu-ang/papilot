import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { ENGINE } from './paths.ts';
import { realPath } from './real-path.ts';
import { safeProjectPath } from './repository-files.ts';
import { extractTexLabels, extractTexMacros, stripTexComments } from '../latex-completions.ts';
import type {
  SourceCompletionBibEntry,
  SourceCompletionContext,
  SourceCompletionLabel,
  SourceCompletionMacro,
} from '../shared.ts';

export { extractTexLabels, extractTexMacros, stripTexComments };

// Lightweight read-only project scanner for LaTeX and Typst source completions:
// collects bibliography entries (.bib and Hayagriva .yml/.yaml), \label entries,
// custom macros (with file provenance), figure paths, and .tex paths while
// respecting repository containment, symlink guards, Git ignore rules, active
// document base directory, and aggregate resource budgets.

const execute = promisify(execFile);
const MAX_SCAN_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_SCAN_BYTES = 16 * 1024 * 1024;
const MAX_SCANNED_FILES = 500;
const MAX_LISTED_FILES = 2000;
const MAX_WALK_ENTRIES = 5000;
const MAX_GITIGNORE_BYTES = 64 * 1024;

const SKIP_FOLDERS = new Set([
  '.git', 'node_modules', '.papilot', '__pycache__', '.venv', 'venv',
  '_minted', 'build', 'dist', 'out', 'output', '.next', '.cache', 'target',
]);
const FIGURE_EXT = /\.(?:pdf|png|jpe?g|svg|eps|webp)$/i;
const TEX_EXT = /\.tex$/i;
const MACRO_EXT = /\.(?:tex|sty)$/i;
const BIB_EXT = /\.bib$/i;
const YAML_EXT = /\.ya?ml$/i;

export interface SourceCompletionOptions {
  /** Active root document path (repo-relative, e.g. `paper/main.tex`). */
  document?: string;
  /** Explicit base directory override (repo-relative, e.g. `paper`). */
  docDir?: string;
  /** Per-file byte cap (defaults to 4 MiB). */
  maxFileBytes?: number;
  /** Aggregate byte budget across all scanned files (defaults to 16 MiB). */
  maxTotalBytes?: number;
  /** Maximum number of text files scanned (defaults to 500). */
  maxScannedFiles?: number;
  /** Maximum number of candidate files collected (defaults to 2000). */
  maxListedFiles?: number;
  /** Maximum directory entries inspected during non-Git fallback walk (defaults to 5000). */
  maxWalkEntries?: number;
}

interface BibField { name: string; value: string; resolved: string }
interface BibEntry { key: string; type: string; fields: BibField[] }
interface BibParser {
  parseBib(text: string, file?: string): BibEntry[];
  parseHayagriva(text: string): BibEntry[];
  isHayagrivaText(text: string): boolean;
}
interface EngineConfig {
  readSettings(root: string): Record<string, unknown>;
  currentDocument(root: string, settings: Record<string, unknown>): string | null;
}

let bibParser: Promise<BibParser> | undefined;
function loadBibParser(): Promise<BibParser> {
  bibParser ??= import(pathToFileURL(path.join(ENGINE, 'src/core/bib-parse.ts')).href) as Promise<BibParser>;
  return bibParser;
}

let engineConfig: Promise<EngineConfig> | undefined;
function loadEngineConfig(): Promise<EngineConfig> {
  engineConfig ??= import(pathToFileURL(path.join(ENGINE, 'src/core/config.ts')).href) as Promise<EngineConfig>;
  return engineConfig;
}

function isSkippedFolder(lowerName: string): boolean {
  return SKIP_FOLDERS.has(lowerName) || lowerName.startsWith('_minted');
}

function isInSkippedFolder(rel: string): boolean {
  const parts = rel.split('/');
  for (let i = 0; i < parts.length - 1; i++) {
    if (isSkippedFolder(parts[i].toLowerCase())) return true;
  }
  return false;
}

function isRelevantFile(rel: string): boolean {
  return FIGURE_EXT.test(rel) || TEX_EXT.test(rel) || MACRO_EXT.test(rel) || BIB_EXT.test(rel) || YAML_EXT.test(rel);
}

interface GitignoreRule {
  baseRel: string;
  negated: boolean;
  dirOnly: boolean;
  anchored: boolean;
  regex: RegExp;
}

function globToRegex(pattern: string): RegExp {
  let out = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.+/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += '$';
  return new RegExp(out);
}

function parseGitignore(text: string, baseRel: string): GitignoreRule[] {
  const rules: GitignoreRule[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.replace(/(?<!\\)[ \t]+$/, '');
    if (!trimmed || trimmed.startsWith('#')) continue;
    let pattern = trimmed;
    let negated = false;
    if (pattern.startsWith('!')) {
      negated = true;
      pattern = pattern.slice(1);
    } else if (pattern.startsWith('\\#') || pattern.startsWith('\\!')) {
      pattern = pattern.slice(1);
    }
    if (!pattern) continue;
    const dirOnly = pattern.endsWith('/');
    if (dirOnly) pattern = pattern.replace(/\/+$/, '');
    if (!pattern) continue;
    const leadingSlash = pattern.startsWith('/');
    if (leadingSlash) pattern = pattern.slice(1);
    const anchored = leadingSlash || pattern.includes('/');
    rules.push({ baseRel, negated, dirOnly, anchored, regex: globToRegex(pattern) });
  }
  return rules;
}

async function readGitignoreRules(dir: string, rel: string, parentRules: GitignoreRule[]): Promise<GitignoreRule[]> {
  const file = path.join(dir, '.gitignore');
  const lstat = await fs.promises.lstat(file).catch(() => undefined);
  if (!lstat?.isFile()) return parentRules;
  const { text } = await readTextIfSafe(file, MAX_GITIGNORE_BYTES);
  if (!text) return parentRules;
  const added = parseGitignore(text, rel);
  return added.length ? [...parentRules, ...added] : parentRules;
}

function isGitignored(rel: string, isDir: boolean, rules: GitignoreRule[]): boolean {
  let ignored = false;
  for (const rule of rules) {
    let local: string;
    if (!rule.baseRel) {
      local = rel;
    } else if (rel.startsWith(`${rule.baseRel}/`)) {
      local = rel.slice(rule.baseRel.length + 1);
    } else {
      continue;
    }
    if (rule.dirOnly && !isDir) continue;
    const target = rule.anchored ? local : path.posix.basename(local);
    if (rule.regex.test(target)) ignored = !rule.negated;
  }
  return ignored;
}

function cleanBibValue(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replace(/[{}]/g, '').replace(/\s+/g, ' ').trim();
  return cleaned || undefined;
}

function formatBibAuthor(raw: string | undefined): string | undefined {
  const cleaned = cleanBibValue(raw);
  if (!cleaned) return undefined;
  const authors = cleaned.split(/\s+and\s+/i).map(part => part.trim()).filter(Boolean);
  if (!authors.length) return undefined;
  const surname = (name: string) => {
    const comma = name.indexOf(',');
    if (comma >= 0) return name.slice(0, comma).trim() || name;
    const words = name.split(/\s+/).filter(Boolean);
    return words[words.length - 1] || name;
  };
  if (authors.length === 1) return surname(authors[0]);
  if (authors.length === 2) return `${surname(authors[0])} & ${surname(authors[1])}`;
  return `${surname(authors[0])} et al.`;
}

function extractBibYear(fields: Map<string, string>): string | undefined {
  const raw = fields.get('year') ?? fields.get('date');
  if (!raw) return undefined;
  const match = /\b(\d{4})\b/.exec(raw);
  return match ? match[1] : cleanBibValue(raw);
}

function toBibEntries(entries: BibEntry[]): SourceCompletionBibEntry[] {
  const result: SourceCompletionBibEntry[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const key = entry.key.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const fields = new Map(entry.fields.map(field => [field.name.toLowerCase(), field.resolved || field.value]));
    const title = cleanBibValue(fields.get('title'));
    const author = formatBibAuthor(fields.get('author') ?? fields.get('editor'));
    const year = extractBibYear(fields);
    result.push({
      key,
      ...(title ? { title } : {}),
      ...(author ? { author } : {}),
      ...(year ? { year } : {}),
    });
  }
  return result;
}

type CachedFile = {
  stamp: string;
  labels?: SourceCompletionLabel[];
  macros?: SourceCompletionMacro[];
  bib?: SourceCompletionBibEntry[];
};
const fileCache = new Map<string, CachedFile>();
const MAX_CACHE_ENTRIES = 2000;

function remember(key: string, entry: CachedFile) {
  fileCache.set(key, entry);
  if (fileCache.size > MAX_CACHE_ENTRIES) {
    const oldest = fileCache.keys().next().value;
    if (oldest !== undefined) fileCache.delete(oldest);
  }
}

async function listSafeFiles(root: string, maxListedFiles: number, maxWalkEntries: number): Promise<string[]> {
  try {
    const { stdout } = await execute('git', ['-C', root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
      timeout: 15000,
      maxBuffer: 16 * 1024 * 1024,
    });
    const relevant: string[] = [];
    const seen = new Set<string>();
    for (const raw of stdout.split('\0')) {
      if (!raw || seen.has(raw)) continue;
      if (isInSkippedFolder(raw) || !isRelevantFile(raw)) continue;
      seen.add(raw);
      relevant.push(raw);
    }
    relevant.sort();
    return relevant.slice(0, maxListedFiles);
  } catch {
    return walkFiles(root, maxListedFiles, maxWalkEntries);
  }
}

async function walkFiles(root: string, maxListedFiles: number, maxWalkEntries: number): Promise<string[]> {
  const realRoot = realPath(root);
  const found: string[] = [];
  let visited = 0;

  const walk = async (dir: string, rel: string, depth: number, parentRules: GitignoreRule[]) => {
    if (depth > 20 || found.length >= maxListedFiles || visited >= maxWalkEntries) return;
    const rules = await readGitignoreRules(dir, rel, parentRules);
    let handle: fs.Dir;
    try { handle = await fs.promises.opendir(dir); } catch { return; }
    const subdirs: { full: string; rel: string }[] = [];
    try {
      for (let entry = await handle.read(); entry !== null; entry = await handle.read()) {
        if (visited >= maxWalkEntries || found.length >= maxListedFiles) break;
        visited++;
        if (entry.isSymbolicLink()) continue;
        const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (isSkippedFolder(entry.name.toLowerCase())) continue;
          if (isGitignored(nextRel, true, rules)) continue;
          subdirs.push({ full: path.join(dir, entry.name), rel: nextRel });
        } else if (entry.isFile()) {
          if (!isRelevantFile(nextRel)) continue;
          if (isGitignored(nextRel, false, rules)) continue;
          found.push(nextRel);
        }
      }
    } finally {
      await handle.close().catch(() => undefined);
    }
    subdirs.sort((a, b) => a.rel.localeCompare(b.rel));
    for (const sub of subdirs) {
      if (visited >= maxWalkEntries || found.length >= maxListedFiles) break;
      await walk(sub.full, sub.rel, depth + 1, rules);
    }
  };

  await walk(realRoot, '', 0, []);
  return found.sort();
}

async function readTextIfSafe(abs: string, maxBytes: number): Promise<{ text: string | null; bytesRead: number }> {
  if (maxBytes <= 0) return { text: null, bytesRead: 0 };
  let fh: fs.promises.FileHandle | undefined;
  try {
    fh = await fs.promises.open(abs, 'r');
    const chunks: Buffer[] = [];
    let total = 0;
    const limit = maxBytes + 1;
    while (total < limit) {
      const want = Math.min(64 * 1024, limit - total);
      const buf = Buffer.allocUnsafe(want);
      const { bytesRead } = await fh.read(buf, 0, want, total);
      if (bytesRead === 0) break;
      const slice = bytesRead === want ? buf : buf.subarray(0, bytesRead);
      total += bytesRead;
      if (total > maxBytes) return { text: null, bytesRead: total };
      if (slice.includes(0)) return { text: null, bytesRead: total };
      chunks.push(slice);
    }
    const data = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
    return { text: data.toString('utf8'), bytesRead: total };
  } catch {
    return { text: null, bytesRead: 0 };
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

async function resolveBaseDir(root: string, options?: SourceCompletionOptions): Promise<string> {
  if (options?.docDir !== undefined) {
    const cleaned = options.docDir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    return cleaned === '.' ? '' : cleaned;
  }
  let doc = options?.document;
  if (!doc) {
    try {
      const cfg = await loadEngineConfig();
      let settings: Record<string, unknown> = {};
      try { settings = cfg.readSettings(root); } catch { /* non-Git folder */ }
      doc = cfg.currentDocument(root, settings) ?? undefined;
    } catch {
      doc = undefined;
    }
  }
  if (!doc) return '';
  try {
    const { rel } = safeProjectPath(root, doc);
    const dir = path.posix.dirname(rel);
    return dir === '.' ? '' : dir;
  } catch {
    return '';
  }
}

function relativizePaths(paths: string[], baseDir: string): string[] {
  if (!baseDir) return paths;
  const mapped = paths.map(rel => path.posix.relative(baseDir, rel));
  mapped.sort((a, b) => {
    const aOutside = a.startsWith('../') || a === '..';
    const bOutside = b.startsWith('../') || b === '..';
    if (aOutside !== bOutside) return aOutside ? 1 : -1;
    return a.localeCompare(b);
  });
  return mapped;
}

/** Collects project-scoped LaTeX/Typst completion context from `root`. */
export async function sourceCompletions(
  root: string,
  options?: SourceCompletionOptions,
): Promise<SourceCompletionContext> {
  const maxFileBytes = options?.maxFileBytes ?? MAX_SCAN_BYTES;
  const maxTotalBytes = options?.maxTotalBytes ?? MAX_TOTAL_SCAN_BYTES;
  const maxScannedFiles = options?.maxScannedFiles ?? MAX_SCANNED_FILES;
  const maxListedFiles = options?.maxListedFiles ?? MAX_LISTED_FILES;
  const maxWalkEntries = options?.maxWalkEntries ?? MAX_WALK_ENTRIES;

  const [candidates, baseDir] = await Promise.all([
    listSafeFiles(root, maxListedFiles, maxWalkEntries),
    resolveBaseDir(root, options),
  ]);

  const rawFigures: string[] = [];
  const rawTexFiles: string[] = [];
  const bibliography: SourceCompletionBibEntry[] = [];
  const labels: SourceCompletionLabel[] = [];
  const macros: SourceCompletionMacro[] = [];
  const seenBib = new Set<string>();
  const seenLabel = new Set<string>();
  const seenMacro = new Set<string>();

  interface Target { rel: string; abs: string; stat: fs.Stats }
  const primaryTargets: Target[] = [];
  const yamlTargets: Target[] = [];

  for (let start = 0; start < candidates.length; start += 64) {
    const batch = candidates.slice(start, start + 64);
    const resolved = await Promise.all(batch.map(async rel => {
      const isFig = FIGURE_EXT.test(rel);
      const isTex = TEX_EXT.test(rel);
      const isMacro = MACRO_EXT.test(rel);
      const isBib = BIB_EXT.test(rel);
      const isYaml = YAML_EXT.test(rel);
      if (!isFig && !isTex && !isMacro && !isBib && !isYaml) return null;
      let safe: { abs: string; rel: string };
      try { safe = safeProjectPath(root, rel); } catch { return null; }
      const stat = await fs.promises.stat(safe.abs).catch(() => undefined);
      if (!stat?.isFile()) return null;
      return { rel: safe.rel, abs: safe.abs, stat, isFig, isTex, isYaml, needsRead: isMacro || isBib || isYaml };
    }));
    for (const item of resolved) {
      if (!item) continue;
      if (item.isFig) rawFigures.push(item.rel);
      if (item.isTex) rawTexFiles.push(item.rel);
      if (item.needsRead) {
        const target = { rel: item.rel, abs: item.abs, stat: item.stat };
        if (item.isYaml) yamlTargets.push(target);
        else primaryTargets.push(target);
      }
    }
  }

  // Scan TeX, sty, and .bib files before generic .yml/.yaml files so large
  // non-bibliography YAML configs never starve core manuscript metadata.
  const scanTargets = [...primaryTargets, ...yamlTargets];

  let parser: BibParser | undefined;
  const needBibParser = scanTargets.some(target => BIB_EXT.test(target.rel) || YAML_EXT.test(target.rel));
  if (needBibParser) {
    try { parser = await loadBibParser(); } catch { parser = undefined; }
  }

  let scannedFiles = 0;
  let scannedBytes = 0;
  let cursor = 0;

  while (cursor < scanTargets.length && scannedFiles < maxScannedFiles && scannedBytes < maxTotalBytes) {
    const batch: { target: Target; budget: number }[] = [];
    while (batch.length < 16 && cursor < scanTargets.length && scannedFiles < maxScannedFiles) {
      const target = scanTargets[cursor++];
      if (target.stat.size > maxFileBytes) continue;
      const remaining = maxTotalBytes - scannedBytes;
      if (target.stat.size > remaining) continue;
      scannedFiles++;
      scannedBytes += target.stat.size;
      batch.push({ target, budget: Math.min(maxFileBytes, remaining) });
    }
    if (!batch.length) break;

    const scanned = await Promise.all(batch.map(async ({ target, budget }) => {
      const cacheKey = `${root}\0${target.rel}`;
      const stamp = `${target.stat.mtimeMs}:${target.stat.size}`;
      const cached = fileCache.get(cacheKey);
      if (cached?.stamp === stamp) return { target, cached };
      const { text } = await readTextIfSafe(target.abs, budget);
      const next: CachedFile = { stamp };
      if (text !== null) {
        if (TEX_EXT.test(target.rel)) {
          const clean = stripTexComments(text);
          next.labels = extractTexLabels(text, target.rel, 1, clean);
          next.macros = extractTexMacros(text, target.rel, 1, clean);
        } else if (MACRO_EXT.test(target.rel)) {
          next.macros = extractTexMacros(text, target.rel, 1);
        } else if (BIB_EXT.test(target.rel) && parser) {
          next.bib = toBibEntries(parser.parseBib(text, target.rel));
        } else if (YAML_EXT.test(target.rel) && parser && parser.isHayagrivaText(text)) {
          next.bib = toBibEntries(parser.parseHayagriva(text));
        }
      }
      remember(cacheKey, next);
      return { target, cached: next };
    }));

    for (const { cached } of scanned) {
      if (cached.bib) {
        for (const entry of cached.bib) {
          if (seenBib.has(entry.key)) continue;
          seenBib.add(entry.key);
          bibliography.push(entry);
        }
      }
      if (cached.labels) {
        for (const item of cached.labels) {
          if (seenLabel.has(item.label)) continue;
          seenLabel.add(item.label);
          labels.push(item);
        }
      }
      if (cached.macros) {
        for (const item of cached.macros) {
          const key = `${item.name}\0${item.file ?? ''}`;
          if (seenMacro.has(key)) continue;
          seenMacro.add(key);
          macros.push(item);
        }
      }
    }
  }

  const figures = relativizePaths(rawFigures, baseDir);
  const texFiles = relativizePaths(rawTexFiles, baseDir);

  return {
    bibliography,
    labels,
    macros,
    figures,
    texFiles,
    ...(baseDir ? { baseDir } : {}),
  };
}
