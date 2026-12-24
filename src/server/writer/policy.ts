import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathIdentity, realPath } from '../real-path.ts';

// Which of Papilot Writer's actions run without asking. Reading files anywhere
// on this computer (the paper, attachments, experiment folders or other papers)
// is always allowed. Writing prose in the task worktree runs freely; changes
// whose effects are hard to see in a review of the text ask in paper mode and
// run freely in full access mode. Writes stay out of Git's internal `.git/`.

/** An error the model reads in a tool result; the author never sees it, so it is not translated. */
export const toolError = (message: string) => new Error(message);

/** paper: the default. full: never ask. read-only: review tasks. */
export type WriterMode = 'supervised' | 'paper' | 'full' | 'read-only';
export type Tier = 'safe' | 'ask' | 'refuse';
export interface Decision { tier: Tier; reason: string }
export type Action = 'read' | 'edit' | 'create' | 'overwrite' | 'move' | 'delete' | 'command';

// The paper's own text: free to edit in paper mode.
const PROSE = new Set(['.tex', '.bib', '.ltx', '.typ', '.md', '.markdown']);
// Plain text the tools can read and show. Anything else is treated as binary.
const TEXT = new Set([...PROSE, '.sty', '.cls', '.bst', '.bbx', '.cbx', '.dtx', '.ins', '.def', '.cfg', '.clo', '.md', '.txt', '.csv', '.tsv',
  '.json', '.yaml', '.yml', '.toml', '.xml', '.svg', '.tikz', '.pgf', '.pgf-plot', '.dat', '.table', '.py', '.r', '.jl', '.m', '.sh', '.gp', '.plt',
  '.mk', '.cff', '.rst', '.org', '.html', '.css', '.js', '.ts', '.lua', '.ini', '.log', '.blg', '.aux', '.bbl', '.toc', '.out', '.gitignore']);
const TEXT_NAMES = new Set(['latexmkrc', '.latexmkrc', 'makefile', 'readme', 'license', 'agents.md', 'claude.md']);

export const isProse = (file: string) => PROSE.has(path.extname(file).toLowerCase());
export const isText = (file: string) => TEXT.has(path.extname(file).toLowerCase()) || TEXT_NAMES.has(path.basename(file).toLowerCase());

/** A path inside the worktree: its absolute and worktree-relative forms. */
export interface Inside { abs: string; rel: string }
/** Any readable path on the host: worktree-relative when inside, else absolute. */
export interface ReadablePath { abs: string; rel: string; inside: boolean }

const MAX_SYMLINK_HOPS = 40;
const SEP_RE = process.platform === 'win32' ? /[\\/]+/ : /\/+/;

function stripWinPrefix(value: string): string {
  if (process.platform !== 'win32') return value;
  if (/^(?:\\\\\?\\|\\\?\?\\)UNC\\/i.test(value)) return '\\\\' + value.slice(8);
  if (/^(?:\\\\\?\\|\\\?\?\\)[A-Za-z]:/.test(value)) return value.slice(4);
  return value;
}

function splitPath(baseDir: string, target: string): { base: string; parts: string[] } {
  const cleaned = stripWinPrefix(target);
  if (path.isAbsolute(cleaned)) {
    const parsedRoot = path.parse(cleaned).root;
    const rest = cleaned.slice(parsedRoot.length);
    const base = path.normalize(
      process.platform === 'win32' && (parsedRoot === '\\' || parsedRoot === '/')
        ? path.parse(baseDir).root
        : parsedRoot,
    );
    return { base, parts: rest ? rest.split(SEP_RE).filter(Boolean) : [] };
  }
  if (process.platform === 'win32' && /^[A-Za-z]:/.test(cleaned)) {
    const driveBase = path.resolve(baseDir, cleaned.slice(0, 2));
    const driveRoot = path.parse(driveBase).root;
    const prefixParts = driveBase.slice(driveRoot.length).split(SEP_RE).filter(Boolean);
    const restParts = cleaned.slice(2).split(SEP_RE).filter(Boolean);
    return { base: path.normalize(driveRoot), parts: [...prefixParts, ...restParts] };
  }
  return { base: baseDir, parts: cleaned ? cleaned.split(SEP_RE).filter(Boolean) : [] };
}

// Resolves symlinks component by component, including dangling leaf and intermediate
// symlinks, so a broken link cannot hide an escape outside the worktree or into `.git/`.
function resolveSymlinks(base: string, target: string, display: string): { path: string; accessError?: NodeJS.ErrnoException } {
  const initial = splitPath(base, target);
  let current = initial.base;
  const queue = [...initial.parts];
  let hops = 0;
  let accessError: NodeJS.ErrnoException | undefined;

  while (queue.length > 0) {
    const part = queue.shift()!;
    if (part === '.') continue;
    if (part === '..') {
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, part);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(next);
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') {
        current = next;
        continue;
      }
      if (err.code === 'ELOOP') {
        throw toolError(`${display} could not be resolved because it contains too many symbolic links.`);
      }
      accessError ??= err;
      current = next;
      continue;
    }
    if (stat.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) {
        throw toolError(`${display} could not be resolved because it contains too many symbolic links.`);
      }
      let linkTarget: string;
      try {
        linkTarget = fs.readlinkSync(next);
      } catch (error) {
        const err = error as NodeJS.ErrnoException;
        accessError ??= err;
        current = next;
        continue;
      }
      const expanded = splitPath(current, linkTarget);
      current = expanded.base;
      queue.unshift(...expanded.parts);
      continue;
    }
    current = next;
  }

  return { path: pathIdentity(current), accessError };
}

const isOutside = (rel: string) => rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);

function isGitSegment(part: string): boolean {
  const base = process.platform === 'win32' ? part.split(':')[0] : part;
  return base.replace(/[. ]+$/, '').toLowerCase() === '.git';
}

/** Resolves any readable path: worktree-relative, `~/...`, or absolute anywhere on the machine. */
export function resolveReadPath(cwd: string, file: string): ReadablePath {
  if (typeof file !== 'string' || !file.trim()) throw toolError('Give a file or folder path.');
  if (file.includes('\0')) throw toolError('The path contains a NUL character.');
  const root = realPath(cwd);
  const raw = file.trim().replace(/^@/, '');
  const expanded = raw === '~' ? os.homedir() : /^~[\\/]/.test(raw) ? path.join(os.homedir(), raw.slice(2)) : raw;
  const abs = path.resolve(root, expanded);
  const real = resolveSymlinks(root, abs, file).path;
  const rel = path.relative(root, real);
  const inside = !isOutside(rel);
  return { abs, rel: inside ? (rel ? rel.split(path.sep).join('/') : '.') : abs, inside };
}

/** Resolves a path the model gave against the worktree, or throws why not. */
export function resolveInside(cwd: string, file: string): Inside {
  if (typeof file !== 'string' || !file.trim()) throw toolError('Give a file path relative to the task worktree.');
  if (file.includes('\0')) throw toolError('The path contains a NUL character.');
  const root = realPath(cwd);
  const raw = file.trim().replace(/^@/, '');
  const { path: abs, accessError } = resolveSymlinks(root, raw, file);
  const rel = path.relative(root, abs);
  if (isOutside(rel)) {
    throw toolError(`${file} is outside the task worktree. Papilot Writer only works inside the paper's task worktree.`);
  }
  if (!rel) {
    if (abs !== root) throw toolError(`${file} is outside the task worktree. Papilot Writer only works inside the paper's task worktree.`);
    if (accessError) throw toolError(`${file} could not be accessed: ${accessError.message}`);
    return { abs, rel: '.' };
  }
  const parts = rel.split(path.sep);
  if (parts.some(isGitSegment)) throw toolError(`${file} is inside Git's own folder, which Papilot Writer never touches.`);
  if (accessError) throw toolError(`${file} could not be accessed: ${accessError.message}`);
  return { abs, rel: parts.join('/') };
}

/** Whether an action on a worktree path runs, asks or is refused. */
export function decide(mode: WriterMode, action: Action, rel = ''): Decision {
  if (action === 'read') return { tier: 'safe', reason: 'Reading the paper is always allowed.' };
  if (mode === 'read-only') return { tier: 'refuse', reason: 'This task is read-only, so Papilot Writer cannot change files or run commands.' };
  if (mode === 'full') return { tier: 'safe', reason: 'Full access is on for this task.' };
  if (mode === 'supervised') return { tier: 'ask', reason: 'Supervised mode asks before changing files or running commands.' };
  if (action === 'command') return { tier: 'ask', reason: 'Commands can change anything in the worktree.' };
  if (action === 'delete') return { tier: 'ask', reason: `Deleting ${rel} is easy to miss in a review.` };
  if (action === 'move') return { tier: 'ask', reason: `Moving ${rel} changes where the paper finds it.` };
  if (!isText(rel)) return { tier: 'ask', reason: `${rel} is not a text file, so the change cannot be reviewed as text.` };
  if (!isProse(rel)) return { tier: 'ask', reason: `${rel} is not the paper's text or bibliography: changing data, code, packages or build settings can change results.` };
  if (action === 'overwrite') return { tier: 'ask', reason: `Rewriting all of ${rel} replaces text that may already be accepted.` };
  return { tier: 'safe', reason: 'Editing the paper\'s text and bibliography is the paper work itself.' };
}

/** Folders skipped when listing or searching: output and tool caches. */
export const SKIP_DIRS = new Set(['.git', 'node_modules', 'build', '_minted', '.papilot', '__pycache__', '.venv', 'venv', 'svg-inkscape']);
