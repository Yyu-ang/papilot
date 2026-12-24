import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { ENGINE } from './paths.ts';
import { existingDocument, existingSourceDocument, inspectRootDocument } from './imports.ts';
import { imageType } from './attachments.ts';
import { realPath } from './real-path.ts';
import type { RepositoryFile } from '../shared.ts';

// The paper's file browser: every file and folder of its repository, of which
// the root documents can be compiled instead of the current one, plus direct
// streaming upload and file management inside the repository.

const execute = promisify(execFile);
// Whether each TeX file is a root document, by file and dependency stamps:
// the browser reads the list each time it opens, and a thesis has many TeX files.
const roots = new Map<string, { deps: { file: string; stamp: string }[]; root: boolean }>();
const fileStamp = (root: string, file: string) => {
  if (!file || file.startsWith('/') || /[\\\x00-\x1f:]/.test(file)) return '';
  try {
    let current = root, info: fs.Stats | undefined;
    for (const part of file.split('/')) {
      if (!part || part === '.' || part === '..') return '';
      current = path.join(current, part);
      info = fs.lstatSync(current, { throwIfNoEntry: false });
      if (!info || info.isSymbolicLink()) return '';
    }
    return info?.isFile() ? `${info.ino}:${info.mtimeMs}:${info.size}` : '';
  } catch { return ''; }
};
/** Whether `file` is a root document as it is on disk now. */
export function rootDocument(root: string, file: string) {
  if (!fileStamp(root, file)) return false;
  const key = path.join(root, file), known = roots.get(key);
  if (known && known.deps.every(dep => fileStamp(root, dep.file) === dep.stamp)) return known.root;
  const { root: value, deps, complete } = inspectRootDocument(root, file);
  if (complete) {
    const stamped = (deps.length ? deps : [file]).map(dep => ({ file: dep, stamp: fileStamp(root, dep) }));
    roots.set(key, { deps: stamped, root: value });
    if (roots.size > 5000) roots.delete(roots.keys().next().value!);
  } else {
    roots.delete(key);
  }
  return value;
}
const config = () => import(pathToFileURL(path.join(ENGINE, 'src/core/config.ts')).href) as Promise<typeof import('../../engine/src/core/config.ts')>;
// The documents the paper compiled before, which can always compile again.
export async function compiledBefore(root: string) {
  const { documentsFile } = await config();
  try { return new Set(Object.keys(JSON.parse(fs.readFileSync(documentsFile(root), 'utf8')))); } catch { return new Set<string>(); }
}

/** Notes on a removed/renamed root follow the current document. A different
 *  root that still exists keeps its own notes, including deleted notes. */
export async function noteDocumentFilter(root: string, document: string | null | undefined, options?: { readOnly?: boolean }) {
  const { currentDocument, readSettings, settingsFile } = await config();
  let current: string | null = null;
  try {
    if (options?.readOnly) {
      const file = settingsFile(root);
      const raw = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
      current = currentDocument(root, raw && typeof raw === 'object' ? raw : {});
    } else {
      current = currentDocument(root, readSettings(root));
    }
  } catch { /* Missing or non-Git folder has no current document. */ }
  const before = await compiledBefore(root), elsewhere = new Map<string, boolean>();
  const away = (file: string) => elsewhere.get(file) ?? elsewhere.set(file, before.has(file) || file === current ? existingSourceDocument(root, file) : existingDocument(root, file)).get(file)!;
  return (note: { document?: string }) => !note.document || note.document === document || !away(note.document);
}

const SKIP_FOLDERS = new Set(['.git', 'node_modules', '.papilot', '__pycache__', '.venv', 'venv', '_minted']);
// Only skip exact `.git` metadata from folder drops; trailing-dot/space aliases
// like `.git.` or `.git ` must reach safeProjectPath and be rejected.
const SKIP_UPLOAD = (part: string) => ['.git', '__macosx', '.ds_store'].includes(part.toLowerCase()) || part.startsWith('._');
const isGitSegment = (part: string) => part.replace(/[. ]+$/, '').toLowerCase() === '.git';
const isOutside = (rel: string) => rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);

// Resolves the nearest existing ancestor's real path so symlinks, junctions
// and Windows 8.3 short names cannot escape root or alias `.git`.
function realAncestor(target: string) {
  let current = target;
  for (;;) {
    try { return path.join(realPath(current), path.relative(current, target)); }
    catch { const parent = path.dirname(current); if (parent === current) return target; current = parent; }
  }
}

/** Validates and resolves a relative POSIX path inside the repository root,
 *  refusing path traversal and writes into `.git/`. */
export function safeProjectPath(
  root: string,
  value: unknown,
  {
    leafEntry = false,
    windows = process.platform === 'win32',
    normalizeBackslash = windows,
  }: { leafEntry?: boolean; windows?: boolean; normalizeBackslash?: boolean } = {},
): { abs: string; rel: string } {
  if (typeof value !== 'string') throw new Error('Enter a valid file path.');
  const raw = normalizeBackslash ? value.replace(/\\/g, '/') : value;
  const normalized = raw.replace(/^\/+|\/+$/g, '');
  if (!normalized || !normalized.trim() || normalized.length > 4000 || /[\x00-\x1f]/.test(normalized)) throw new Error('Enter a valid file path.');
  const parts = normalized.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || part.includes(':'))) throw new Error('Enter a valid file path.');
  if (parts.some(isGitSegment)) throw new Error('Files inside .git cannot be changed here.');
  if (windows && parts.some(part => /[. ]$/.test(part))) throw new Error('Enter a valid file path.');
  const realRoot = realPath(root);
  const lexical = path.resolve(realRoot, ...parts);
  const lexicalRel = path.relative(realRoot, lexical);
  if (!lexicalRel || isOutside(lexicalRel)) throw new Error('Path must stay inside the paper folder.');
  // When renaming/deleting a symlink entry itself, its parent directory must stay
  // inside the repo while the symlink leaf may point elsewhere. Non-symlink leaves
  // (e.g. Windows 8.3 short names like GIT~1) must still resolve to their real path.
  let leafStat: fs.Stats | undefined;
  if (leafEntry) {
    try { leafStat = fs.lstatSync(lexical, { throwIfNoEntry: false }); } catch { leafStat = undefined; }
  }
  const checkParentOnly = leafEntry && Boolean(leafStat?.isSymbolicLink());
  const checked = checkParentOnly ? realAncestor(path.dirname(lexical)) : realAncestor(lexical);
  const rel = path.relative(realRoot, checked);
  const outside = checkParentOnly ? isOutside(rel) : (!rel || isOutside(rel));
  if (outside) {
    throw new Error('Path must stay inside the paper folder.');
  }
  if (rel && rel.split(path.sep).some(isGitSegment)) {
    throw new Error('Files inside .git cannot be changed here.');
  }
  return { abs: lexical, rel: parts.join('/') };
}

/** Lists non-ignored folders inside the repository (including empty ones) so
 *  newly created folders appear in the file tree before they hold files. */
export async function repositoryFolders(root: string): Promise<string[]> {
  const realRoot = realPath(root);
  const candidates: string[] = [];
  const walk = async (dir: string, rel: string, depth: number) => {
    if (depth > 20) return;
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (SKIP_FOLDERS.has(entry.name.toLowerCase()) || isGitSegment(entry.name)) continue;
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      candidates.push(nextRel);
      await walk(path.join(dir, entry.name), nextRel, depth + 1);
    }
  };
  await walk(realRoot, '', 0);
  if (!candidates.length) return [];
  const ignored = new Set<string>();
  try {
    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn('git', ['-C', root, 'check-ignore', '--stdin', '-z'], { stdio: ['pipe', 'pipe', 'ignore'] });
      let out = '';
      child.stdout.on('data', chunk => { out += chunk.toString(); });
      child.on('error', reject);
      child.on('close', code => { resolve(code === 0 || code === 1 ? out : ''); });
      child.stdin.on('error', () => {});
      child.stdin.end(candidates.join('\0') + '\0');
    });
    for (const item of output.split('\0')) if (item) ignored.add(item);
  } catch { /* Keep candidate folders when git check-ignore is unavailable. */ }
  return candidates.filter(folder => !ignored.has(folder)).sort();
}

/** The files Git sees in the repository: tracked ones still on disk and
 *  untracked ones it does not ignore. The root documents are those that
 *  begin a document, the current one and those the paper compiled before. */
export async function repositoryFiles(root: string, current?: string): Promise<RepositoryFile[]> {
  let stdout: string;
  try { ({ stdout } = await execute('git', ['-C', root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'], { timeout: 30000, maxBuffer: 64 * 1024 * 1024 })); }
  catch { throw new Error('Could not list the files of this repository.'); }
  const listed = [...new Set(stdout.split('\0').filter(Boolean))].sort(), stats: (fs.Stats | undefined)[] = [];
  // Off the event loop, in batches: a thesis can have thousands of figures and data files.
  for (let start = 0; start < listed.length; start += 64)
    stats.push(...await Promise.all(listed.slice(start, start + 64).map(file => fs.promises.stat(path.join(root, file)).catch(() => undefined))));
  const files: RepositoryFile[] = [], before = await compiledBefore(root), included = await typstIncluded(root, listed);
  for (const [index, file] of listed.entries()) {
    const stat = stats[index];
    // A tracked file deleted since is gone; a submodule is listed as one entry, a folder.
    if (!stat?.isFile()) continue;
    const validDoc = existingDocument(root, file);
    const isRoot = ((file === current || before.has(file)) && existingSourceDocument(root, file))
      || (validDoc && (/\.tex$/i.test(file) ? rootDocument(root, file) : !included.has(file)));
    if (isRoot) files.push({ path: file, root: true });
    else if (validDoc) files.push({ path: file, compilable: true });
    else files.push({ path: file });
  }
  return files;
}

const WINDOWS_RETRYABLE = new Set(['EPERM', 'EBUSY', 'EACCES']);

export interface RenameRetryOptions {
  platform?: NodeJS.Platform;
  /** When false, refuses to overwrite a destination that appears before any attempt (including retries). */
  overwrite?: boolean;
  signal?: AbortSignal;
}

/** Renames a file, retrying transient Windows sharing violations (e.g. antivirus
 *  or concurrent background scanners holding a brief handle on the target). */
export async function renameWithRetry(from: string, to: string, options: RenameRetryOptions = {}): Promise<void> {
  const { platform = process.platform, overwrite = true, signal } = options;
  const attempts = platform === 'win32' ? 10 : 1;
  for (let attempt = 1; ; attempt++) {
    signal?.throwIfAborted();
    try {
      if (!overwrite) {
        const existing = await fs.promises.lstat(to).catch((err: NodeJS.ErrnoException) => {
          if (err?.code === 'ENOENT') return undefined;
          throw err;
        });
        if (existing) throw new Error('A file or folder with that name already exists.');
      }
      await fs.promises.rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (attempt >= attempts || !code || !WINDOWS_RETRYABLE.has(code)) throw error;
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          clearTimeout(timer);
          try { signal!.throwIfAborted(); } catch (abortError) { reject(abortError); }
        };
        const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, attempt * 25);
        if (signal?.aborted) { onAbort(); return; }
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
  }
}

/** Streams uploaded files directly into the repository root or `dir` without
 *  file-size, file-count or file-type caps. Existing files at the same path
 *  are replaced atomically. */
export async function uploadRepositoryFiles(
  root: string,
  parts: AsyncIterable<{ filename: string; file: NodeJS.ReadableStream }>,
  dir?: unknown,
  signal?: AbortSignal,
): Promise<string[]> {
  const targetDir = typeof dir === 'string' && dir.trim() ? safeProjectPath(root, dir) : null;
  const baseDir = targetDir?.rel || '';
  if (targetDir) {
    const stat = await fs.promises.stat(targetDir.abs).catch(() => undefined);
    if (stat && !stat.isDirectory()) throw new Error('The target folder is a file.');
  }
  const uploaded: string[] = [];
  for await (const part of parts) {
    signal?.throwIfAborted();
    let decoded: string;
    try { decoded = decodeURIComponent(part.filename || ''); } catch { decoded = part.filename || ''; }
    const cleaned = decoded.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!cleaned || cleaned.split('/').some(SKIP_UPLOAD)) {
      for await (const _chunk of part.file) { /* Drain ignored entries without buffering. */ }
      continue;
    }
    const relative = baseDir ? `${baseDir}/${cleaned}` : cleaned;
    let abs: string, rel: string;
    try { ({ abs, rel } = safeProjectPath(root, relative, { normalizeBackslash: true })); }
    catch (error) {
      for await (const _chunk of part.file) { /* Drain before throwing so Fastify returns JSON cleanly. */ }
      throw error;
    }
    const existing = await fs.promises.lstat(abs).catch(() => undefined);
    if (existing?.isDirectory()) {
      for await (const _chunk of part.file) { /* Drain before throwing. */ }
      throw new Error(`Cannot overwrite folder “${rel}” with a file.`);
    }
    await fs.promises.mkdir(path.dirname(abs), { recursive: true });
    const temp = path.join(path.dirname(abs), `.papilot-upload-${randomUUID()}.tmp`);
    try {
      await pipeline(part.file, fs.createWriteStream(temp, { flags: 'wx', mode: 0o644 }), { signal });
      if (existing?.isFile()) {
        await fs.promises.chmod(temp, existing.mode & 0o777).catch(() => undefined);
      }
      await renameWithRetry(temp, abs, { signal });
      uploaded.push(rel);
    } catch (error) {
      await fs.promises.rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }
  if (!uploaded.length) throw new Error('Choose at least one file to upload.');
  return uploaded;
}

/** Creates a folder (and any missing parents) inside the repository. */
export async function createRepositoryFolder(root: string, target: unknown): Promise<string> {
  const { abs, rel } = safeProjectPath(root, target);
  const existing = await fs.promises.lstat(abs).catch(() => undefined);
  if (existing && !existing.isDirectory()) throw new Error('A file with that name already exists.');
  await fs.promises.mkdir(abs, { recursive: true });
  return rel;
}

/** Renames or moves a file or folder inside the repository. */
export async function renameRepositoryEntry(root: string, from: unknown, to: unknown): Promise<{ from: string; to: string }> {
  const source = safeProjectPath(root, from, { leafEntry: true }), target = safeProjectPath(root, to, { leafEntry: true });
  if (source.rel === target.rel) return { from: source.rel, to: target.rel };
  if (target.rel.startsWith(source.rel + '/')) throw new Error('Cannot move a folder into itself.');
  const existingSource = await fs.promises.lstat(source.abs).catch(() => undefined);
  if (!existingSource) throw Object.assign(new Error('This file or folder no longer exists.'), { statusCode: 404 });
  const existingTarget = await fs.promises.lstat(target.abs).catch(() => undefined);
  const caseOnlySameEntry = Boolean(
    existingTarget && source.rel.toLowerCase() === target.rel.toLowerCase() &&
    existingSource.ino === existingTarget.ino && existingSource.dev === existingTarget.dev,
  );
  if (existingTarget && !caseOnlySameEntry) throw new Error('A file or folder with that name already exists.');
  await fs.promises.mkdir(path.dirname(target.abs), { recursive: true });
  if (caseOnlySameEntry) {
    const hopName = `.papilot-rename-${randomUUID()}`;
    const sourceDirRel = path.posix.dirname(source.rel);
    const hopRel = sourceDirRel === '.' ? hopName : `${sourceDirRel}/${hopName}`;
    const hop = path.join(path.dirname(source.abs), hopName);
    await renameWithRetry(source.abs, hop, { overwrite: false });
    try { await renameWithRetry(hop, target.abs, { overwrite: false }); }
    catch (error) {
      try {
        await renameWithRetry(hop, source.abs, { overwrite: false });
      } catch {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`${reason} The original entry could not be restored and was preserved at “${hopRel}”.`, { cause: error });
      }
      throw error;
    }
  } else {
    await renameWithRetry(source.abs, target.abs, { overwrite: false });
  }
  return { from: source.rel, to: target.rel };
}

/** Deletes a file or folder inside the repository. */
export async function deleteRepositoryEntry(root: string, target: unknown): Promise<string> {
  const { abs, rel } = safeProjectPath(root, target, { leafEntry: true });
  const existing = await fs.promises.lstat(abs).catch(() => undefined);
  if (!existing) throw Object.assign(new Error('This file or folder no longer exists.'), { statusCode: 404 });
  await fs.promises.rm(abs, { recursive: true, force: true, maxRetries: process.platform === 'win32' ? 10 : 0, retryDelay: 25 });
  return rel;
}

/** Resolves a repository file for raw preview or download. */
export function readRepositoryRawFile(root: string, file: unknown): { abs: string; rel: string; name: string; mime: string; inline: boolean } {
  const { abs, rel } = safeProjectPath(root, file);
  let resolved: string, stat: fs.Stats;
  try {
    resolved = realPath(abs);
    stat = fs.statSync(resolved);
  } catch { throw Object.assign(new Error('This file no longer exists.'), { statusCode: 404 }); }
  const realRoot = realPath(root), resolvedRel = path.relative(realRoot, resolved);
  if (!resolvedRel || isOutside(resolvedRel)) {
    throw new Error('Path must stay inside the paper folder.');
  }
  if (resolvedRel.split(path.sep).some(isGitSegment)) {
    throw new Error('Files inside .git cannot be changed here.');
  }
  if (!stat.isFile()) throw new Error('Choose a file.');
  const head = Buffer.alloc(16);
  const fd = fs.openSync(resolved, 'r');
  try { fs.readSync(fd, head, 0, head.length, 0); } finally { fs.closeSync(fd); }
  const image = imageType(head);
  const pdf = head.subarray(0, 5).toString('ascii') === '%PDF-';
  const ext = path.extname(rel).toLowerCase();
  const mime = image || (pdf ? 'application/pdf' : ext === '.svg' ? 'image/svg+xml' : 'application/octet-stream');
  const inline = Boolean(image || pdf);
  return { abs: resolved, rel, name: path.posix.basename(rel), mime, inline };
}

/** Opens the repository folder (or selects a file inside it) in the local file manager. */
export async function revealRepositoryPath(root: string, relative?: unknown): Promise<void> {
  const realRoot = realPath(root);
  const target = typeof relative === 'string' && relative.trim() ? safeProjectPath(realRoot, relative).abs : realRoot;
  const stat = await fs.promises.stat(target).catch(() => undefined);
  if (!stat) throw Object.assign(new Error('This file or folder no longer exists.'), { statusCode: 404 });
  const platform = process.platform;
  if (platform === 'darwin') {
    await execute('open', stat.isDirectory() ? [target] : ['-R', target], { timeout: 10000 });
  } else if (platform === 'win32') {
    await execute('explorer.exe', stat.isDirectory() ? [target] : [`/select,${target}`], { timeout: 10000 }).catch(() => undefined);
  } else {
    await execute('xdg-open', [stat.isDirectory() ? target : path.dirname(target)], { timeout: 10000 });
  }
}

// The Typst files another Typst file includes or imports: parts of a
// document, not documents of their own.
async function typstIncluded(root: string, files: string[]) {
  const included = new Set<string>();
  for (const file of files.filter(name => /\.typ$/i.test(name))) {
    const text = await fs.promises.readFile(path.join(root, file), 'utf8').catch(() => '');
    for (const match of text.matchAll(/#(?:include|import)(?:\s*\(\s*|\s+)"([^"]+\.typ)"/gi)) {
      included.add(match[1].startsWith('/') ? path.posix.normalize(match[1].replace(/^\/+/, '')) : path.posix.normalize(path.posix.join(path.posix.dirname(file), match[1])));
    }
  }
  return included;
}
/** Checks that `main` can be the root document the paper compiles. */
export async function checkDocument(root: string, main: unknown): Promise<string> {
  const { currentDocument, readSettings, loadProject } = await config();
  if (!existingDocument(root, main) && !(existingSourceDocument(root, main) && ((await compiledBefore(root)).has(main) || currentDocument(root, readSettings(root)) === main)))
    throw new Error('Choose a TeX or Typst file inside this repository.');
  loadProject(root, undefined, main);
  return main;
}
/** Makes `main` the root document the paper compiles; false when it already is. */
export async function chooseDocument(root: string, main: string) {
  return (await config()).chooseDocument(root, main);
}
