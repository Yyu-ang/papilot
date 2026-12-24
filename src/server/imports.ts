import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import yauzl from 'yauzl';
import tar from 'tar-stream';
import { createGunzip } from 'node:zlib';
import { downloadPaperSource } from './paper-link.ts';
import { DATA, ENGINE } from './paths.ts';
import { realPath } from './real-path.ts';
import { MARKDOWN_FILE, mirrorDocument } from './documents.ts';
import type { PaperImport, Project } from '../shared.ts';
import type { Manuscripts } from './manuscript.ts';

const execute = promisify(execFile);
const skip = (name: string) => ['.git', '__macosx', '.ds_store', 'node_modules', '.papilot'].includes(name.toLowerCase()) || name.startsWith('._');
// Disable line-ending conversion so imported repositories commit working-tree
// bytes as-is on Windows (`core.autocrlf=true`), matching `engine/src/core/git.ts`.
const git = async (root: string, args: string[], timeout = 30000) => (await execute('git', ['-C', root, '-c', 'core.autocrlf=false', ...args], { timeout, maxBuffer: 8 * 1024 * 1024 })).stdout.trim();
function safeName(name: unknown): string {
  if (typeof name !== 'string' || !name || name.length > 4000 || /[\\\x00-\x1f:]/.test(name) || name.startsWith('/') || name.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Invalid file path in upload.');
  return name;
}
function bytes(value: unknown) {
  if (typeof value !== 'string' || value.length % 4 || /[^A-Za-z0-9+/=]/.test(value) || /=/.test(value.slice(0, -2)) || /=[^=]$/.test(value)) throw new Error('Invalid upload data.');
  return Buffer.from(value, 'base64');
}
type Config = typeof import('../../engine/src/core/config.ts');
type LegacyState = typeof import('../../engine/src/core/legacy-state.ts');
const configModule = (): Promise<Config> => import(pathToFileURL(path.join(ENGINE, 'src/core/config.ts')).href);
// The settings Papilot saved for a paper in its Git directory. A folder that
// is not its own repository yet has only those an earlier version kept in
// the folder itself.
async function config(root: string): Promise<Record<string, unknown>> {
  let top: string | undefined;
  try { top = await git(root, ['rev-parse', '--show-toplevel']); } catch { /* Not a repository yet. */ }
  if (top && realPath(top) === realPath(root)) return (await configModule()).readSettings(root);
  const { legacySettings } = await import(pathToFileURL(path.join(ENGINE, 'src/core/legacy-state.ts')).href) as LegacyState;
  return legacySettings(root) ?? {};
}
// The files a paper can compile: TeX and Typst documents.
const DOCUMENT = /\.(?:tex|typ)$/i;
export function documentFiles(root: string) {
  const files: string[] = [], folders = [''];
  while (folders.length) {
    const folder = folders.pop()!;
    for (const item of fs.readdirSync(path.join(root, folder), { withFileTypes: true })) {
      if (skip(item.name) || ['build', 'out', 'output'].includes(item.name)) continue;
      const file = path.posix.join(folder, item.name);
      if (item.isDirectory()) folders.push(file);
      else if (item.isFile() && DOCUMENT.test(file)) files.push(file);
    }
  }
  return files.sort();
}
function existingRegularFile(root: string, file: string): boolean {
  try {
    safeName(file);
    let current = root;
    for (const part of file.split('/')) {
      current = path.join(current, part);
      if (fs.lstatSync(current).isSymbolicLink()) return false;
    }
    return fs.statSync(current).isFile();
  } catch { return false; }
}
export function existingDocument(root: string, file: unknown): file is string {
  return typeof file === 'string' && DOCUMENT.test(file) && existingRegularFile(root, file);
}
/** An existing TeX, Typst or Markdown source document inside `root` (without
 *  following symlinks). Folder auto-detection still uses `existingDocument`. */
export function existingSourceDocument(root: string, file: unknown): file is string {
  return typeof file === 'string' && (DOCUMENT.test(file) || MARKDOWN_FILE.test(file)) && existingRegularFile(root, file);
}
function sourceHead(file: string) {
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(300000);
    return buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, 0)).toString('utf8');
  } finally { fs.closeSync(fd); }
}
const MAX_ROOT_DEPTH = 3;
const MAX_ROOT_FILES = 24;
const MAX_ROOT_DEPS = 64;

function stripTexComments(text: string) {
  return text.replace(/(\\[\s\S])|%[^\r\n]*/g, '$1');
}

function texIncludes(root: string, file: string, entryDir: string, text: string, deps: Set<string>, onTruncate: () => void): string[] {
  const dir = path.posix.dirname(file), found = new Set<string>();
  const bases = [...new Set([entryDir, dir, ''].map(base => base === '.' ? '' : base))];
  const add = (raw: string) => {
    const cleaned = raw.trim().replace(/^["']|["']$/g, '').replace(/\\/g, '/');
    if (!cleaned || /[#~$]/.test(cleaned) || cleaned.startsWith('/')) return;
    const name = /\.tex$/i.test(cleaned) ? cleaned : `${cleaned}.tex`;
    for (const base of bases) {
      const candidate = path.posix.normalize(base ? `${base}/${name}` : name);
      try { safeName(candidate); } catch { continue; }
      if (deps.has(candidate)) { /* already tracked */ }
      else if (deps.size < MAX_ROOT_DEPS) deps.add(candidate);
      else onTruncate();
      if (existingDocument(root, candidate)) {
        found.add(candidate);
        return;
      }
    }
  };
  for (const match of text.matchAll(/\\\\|\\(?:input|include)\s*\{([^{}\n]+)\}|\\input\s+([^\s{}\\%]+)/g)) {
    const target = match[1] ?? match[2];
    if (target) add(target);
  }
  return [...found];
}

/** Inspects whether a file of the folder is a root document and returns the
 *  files whose contents determined the answer (for mtime/size caching):
 *  any Typst file, or a TeX file that declares its class and begins the
 *  document directly or across local `\input`/`\include` files. */
export function inspectRootDocument(root: string, file: unknown): { root: boolean; deps: string[]; complete: boolean } {
  if (!existingDocument(root, file)) return { root: false, deps: [], complete: true };
  if (/\.typ$/i.test(file)) return { root: true, deps: [file], complete: true };
  let hasClass = false, hasBegin = false, complete = true;
  const entryDir = path.posix.dirname(file);
  const visited = new Set<string>([file]), deps = new Set<string>([file]);
  const queue: { file: string; depth: number }[] = [{ file, depth: 0 }];
  while (queue.length) {
    const current = queue.shift()!;
    let text: string;
    try { text = stripTexComments(sourceHead(path.join(root, current.file))); } catch { complete = false; continue; }
    if (!hasClass && /\\documentclass\b/.test(text)) hasClass = true;
    if (!hasBegin && /\\begin\s*\{document\}/.test(text)) hasBegin = true;
    if (hasClass && hasBegin) return { root: true, deps: [...deps], complete };
    if (current.depth >= MAX_ROOT_DEPTH) continue;
    for (const next of texIncludes(root, current.file, entryDir, text, deps, () => { complete = false; })) {
      if (visited.has(next)) continue;
      if (visited.size >= MAX_ROOT_FILES) { complete = false; continue; }
      visited.add(next);
      queue.push({ file: next, depth: current.depth + 1 });
    }
  }
  return { root: false, deps: [...deps], complete };
}

/** Whether a file of the folder is a root document: a TeX file that declares
 *  its class and begins the document (directly or across local `\input`/
 *  `\include`), outside comments, or any Typst file, since each one compiles
 *  on its own. */
export function isRootDocument(root: string, file: unknown): file is string {
  return inspectRootDocument(root, file).root;
}
export async function inspectPaper(root: string) {
  let settings: Record<string, unknown> = {}, error: string | undefined;
  try { settings = await config(root); } catch (failure) { error = (failure as Error).message; }
  let main = existingDocument(root, settings.main) ? settings.main : '', engine = '';
  // Most papers already declare their main file or keep it near the root.
  // Do not enumerate caches, assets and supporting papers just to open them.
  if (!main) {
    try {
      const detected = (await configModule()).detectMain(root);
      if (existingDocument(root, detected)) main = detected;
    } catch { /* Unusual layouts fall back to a deeper search. */ }
  }
  let candidates = main ? [main] : [];
  if (!main) {
    const files = documentFiles(root), roots = files.filter(file => isRootDocument(root, file));
    main = roots.length === 1 ? roots[0] : '';
    const found = new Set(roots);
    candidates = [...roots, ...files.filter(file => !found.has(file))];
  }
  try { if (main) engine = await engineFor(root, main, settings); } catch (failure) { error = (failure as Error).message; }
  return { candidates, main, engine: engine || (/\.tex$/i.test(main) || !main ? 'pdflatex' : ''), error };
}
// Engine detection also works before Git initialization by reading the source
// hints. Typst documents have no TeX engine.
async function engineFor(root: string, main: string, settings: Record<string, unknown>) {
  if (!/\.tex$/i.test(main)) return '';
  if (typeof settings.engine === 'string' && settings.engine) return settings.engine;
  const text = sourceHead(path.join(root, main));
  const rc = [path.join(path.dirname(main), '.latexmkrc'), path.join(path.dirname(main), 'latexmkrc'), '.latexmkrc', 'latexmkrc'].find(file => fs.existsSync(path.join(root, file)));
  const mode = rc ? fs.readFileSync(path.join(root, rc), 'utf8').match(/^\s*\$pdf_mode\s*=\s*(\d)/m)?.[1] : undefined;
  return text.match(/^%\s*!\s*TEX\s+(?:TS-)?program\s*=\s*(pdflatex|xelatex|lualatex)/im)?.[1].toLowerCase() || ({ '1': 'pdflatex', '4': 'lualatex', '5': 'xelatex' } as Record<string, string>)[mode || ''] || ((await configModule()).hasUnicodeEngineHint(text) ? 'xelatex' : 'pdflatex');
}
// Keep the author's settings, including a source folder that still contains
// the main file; without one, the whole folder compiles.
export async function rememberMain(root: string, main: string, engine: string) {
  const { readSettings, writeSettings } = await configModule();
  const settings = readSettings(root), folder = typeof settings.source_dir === 'string' ? settings.source_dir.replace(/\/+$/, '') : null;
  const contains = folder === '' || (folder !== null && main.startsWith(folder + '/'));
  const { engine: _engine, ...rest } = settings;
  const next = { ...(engine ? { ...settings, engine } : rest), main, ...(contains ? {} : { source_dir: '' }) };
  if (JSON.stringify(next) !== JSON.stringify(settings)) writeSettings(root, next);
}
async function repositoryRoot(root: string) {
  let top: string | undefined;
  try { top = await git(root, ['rev-parse', '--show-toplevel']); } catch { /* A plain folder needs Git. */ }
  if (top && realPath(top) !== realPath(root)) throw new Error('This folder belongs to a parent Git repository. Select its root folder, or upload a copy.');
  return top;
}
export async function prepareRepository(root: string, message = 'Import paper into Papilot') {
  const top = await repositoryRoot(root);
  if (!top) await git(root, ['init', '-q']);
  try { await git(root, ['rev-parse', '--verify', 'HEAD']); return; } catch { /* Empty repositories need their first snapshot. */ }
  // Do not change the author's global identity or overwrite their ignore rules.
  if (!fs.existsSync(path.join(root, '.gitignore'))) fs.writeFileSync(path.join(root, '.gitignore'), '*.aux\n*.log\n*.fls\n*.fdb_latexmk\n*.synctex.gz\n*.toc\n*.out\n.DS_Store\n');
  // A local project can contain far more files and bytes than an upload.
  const snapshotTimeout = 5 * 60 * 1000;
  await git(root, ['add', '--all'], snapshotTimeout);
  await git(root, ['-c', 'user.name=Papilot', '-c', 'user.email=papilot@localhost', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', message], snapshotTimeout);
}
// The desktop app opens a folder the way an editor does. A paper already in
// Papilot opens again; any other folder with a clear main file is added as it
// is and compiles in its own view. Only a folder with several possible main
// files returns them, so the author can pick one.
export async function openFolder(input: { path?: unknown; main?: unknown }, known: (root: string) => Project | undefined, register: (root: string, name: string) => Promise<Project>): Promise<{ project: Project } | { name: string; candidates: string[] }> {
  if (typeof input.path !== 'string' || !input.path.trim()) throw new Error('Enter a folder path.');
  const selected = realPath(input.path);
  // A Markdown file opens on its own, without making its folder a repository.
  if (fs.statSync(selected).isFile() && MARKDOWN_FILE.test(selected)) {
    const { root, main } = await mirrorDocument(selected);
    const project = known(root);
    if (project) return { project };
    await rememberMain(root, main, '');
    return { project: await register(root, main) };
  }
  const root = selected;
  if (!fs.statSync(root).isDirectory()) throw new Error('Select a folder containing the paper, or a Markdown file.');
  const project = known(root);
  if (project) return { project };
  await repositoryRoot(root);
  const detected = await inspectPaper(root);
  if (detected.error) throw new Error(detected.error);
  if (input.main === undefined && !detected.main) {
    if (!detected.candidates.length) throw new Error('Select a folder containing the paper.');
    return { name: path.basename(root), candidates: detected.candidates };
  }
  const main = input.main ?? detected.main;
  if (!existingDocument(root, main)) throw new Error('Choose an existing TeX or Typst main file.');
  await prepareRepository(root);
  await rememberMain(root, main, await engineFor(root, main, (await configModule()).readSettings(root)));
  return { project: await register(root, path.basename(root)) };
}
export interface ArchiveLimits { maxBytes: number; maxFiles: number; maxStreamBytes?: number }
// Real resource ceilings for external/untrusted archives (remote URLs and Universe templates).
// Local user ZIP uploads stream directly to disk and remain unbounded.
const MEMORY_ARCHIVE_LIMITS: ArchiveLimits = { maxBytes: 256 * 1024 * 1024, maxFiles: 20_000, maxStreamBytes: 512 * 1024 * 1024 };
const REMOTE_ARCHIVE_LIMITS: ArchiveLimits = { maxBytes: 512 * 1024 * 1024, maxFiles: 20_000 };
const SNIFF_BYTES = 300_000;
class ArchiveLimitError extends Error {
  constructor() { super('The source response is too large to import.'); }
}
async function* boundedChunks(source: AsyncIterable<unknown>, maxBytes: number, shared = { bytes: 0, exceeded: false }, earlyError?: () => unknown) {
  const prior = earlyError?.();
  if (prior) throw prior;
  for await (const raw of source) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array);
    if ((shared.bytes += chunk.length) > maxBytes) { shared.exceeded = true; throw new ArchiveLimitError(); }
    yield chunk;
  }
  const late = earlyError?.();
  if (late) throw late;
}
function openBoundedStream(buffer: Buffer, maxBytes: number) {
  const isGzip = buffer[0] === 0x1f && buffer[1] === 0x8b;
  const state = { bytes: 0, exceeded: false };
  if (!isGzip) {
    const stream = Readable.from(boundedChunks(Readable.from([buffer]), maxBytes, state));
    return { stream, state, close: () => { stream.on('error', () => undefined); stream.destroy(); } };
  }
  const gz = createGunzip();
  let closed = false;
  const stream = Readable.from((async function* () {
    try {
      if (closed) return;
      // Start decompression only once the consumer begins pulling so `for await`
      // attaches its error listener in the same turn as `gz.end(buffer)`.
      gz.end(buffer);
      for await (const raw of gz) {
        if (closed) return;
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        if ((state.bytes += chunk.length) > maxBytes) { state.exceeded = true; throw new ArchiveLimitError(); }
        yield chunk;
      }
    } catch (error) {
      if (closed) return;
      if (error instanceof ArchiveLimitError || state.exceeded) {
        state.exceeded = true;
        throw new ArchiveLimitError();
      }
      throw new Error('The source archive is damaged.');
    } finally {
      closed = true;
      gz.on('error', () => undefined);
      gz.destroy();
    }
  })());
  stream.once('close', () => { closed = true; });
  return {
    stream,
    state,
    close: () => {
      closed = true;
      gz.on('error', () => undefined);
      gz.destroy();
      stream.on('error', () => undefined);
      stream.destroy();
    },
  };
}
// Uploaded ZIPs and Universe templates share path and file-type validation.
async function zipEntries(buffer: Buffer | string, visit: (name: string, stream: NodeJS.ReadableStream) => Promise<void>, bounded: boolean | ArchiveLimits = false, signal?: AbortSignal) {
  const limits = bounded === true ? REMOTE_ARCHIVE_LIMITS : bounded || null;
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) => {
    const options = { lazyEntries: true, strictFileNames: true, validateEntrySizes: true };
    const ready = (error: Error | null, value: yauzl.ZipFile) => error ? reject(error) : resolve(value);
    if (typeof buffer === 'string') yauzl.open(buffer, options, ready);
    else yauzl.fromBuffer(buffer, options, ready);
  });
  // A file-backed ZIP releases its descriptor asynchronously; callers may delete it next.
  const closed = typeof buffer === 'string' ? new Promise<void>(resolve => zip.once('close', resolve)) : undefined;
  let count = 0, declared = 0;
  const actual = { bytes: 0, exceeded: false };
  try { await new Promise<void>((resolve, reject) => {
    let done = false;
    const finish = (fn: () => void) => { if (done) return; done = true; fn(); };
    const fail = (error: unknown) => finish(() => { zip.close(); reject(error); });
    zip.on('error', fail); zip.on('end', () => finish(resolve));
    zip.on('entry', (entry: yauzl.Entry) => { void (async () => {
      signal?.throwIfAborted();
      if (limits && ++count > limits.maxFiles) throw new ArchiveLimitError();
      const name = safeName(entry.fileName.replace(/\/$/, ''));
      const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
      if (mode && mode !== 0o100000 && mode !== 0o040000) throw new Error('ZIP links and special files are not supported.');
      if (name.split('/').some(skip) || entry.fileName.endsWith('/')) { zip.readEntry(); return; }
      if (limits && (declared += entry.uncompressedSize) > limits.maxBytes) throw new ArchiveLimitError();
      const raw = await new Promise<NodeJS.ReadableStream>((resolve, reject) => zip.openReadStream(entry, (error, stream) => error ? reject(error) : resolve(stream)));
      let stream: NodeJS.ReadableStream = raw;
      if (limits) {
        // Capture early deflate/size errors emitted before `Readable.from` begins pulling.
        let rawError: unknown = null;
        raw.on('error', error => { rawError ??= error; });
        stream = Readable.from(boundedChunks(raw, limits.maxBytes, actual, () => rawError));
      }
      // An unconsumed entry stream keeps the ZIP open, so release it if the visitor fails before piping it.
      try { await visit(name, stream); } catch (error) {
        stream.on('error', () => undefined);
        raw.on('error', () => undefined);
        (stream as NodeJS.ReadableStream & { destroy(): void }).destroy();
        (raw as NodeJS.ReadableStream & { destroy(): void }).destroy();
        throw error;
      }
      zip.readEntry();
    })().catch(fail); });
    zip.readEntry();
  }); } finally { zip.close(); await closed; }
}
export function extractZip(buffer: Buffer | string, root: string, bounded: boolean | ArchiveLimits = false, signal?: AbortSignal) {
  return zipEntries(buffer, async (name, stream) => {
    const target = path.join(root, name); fs.mkdirSync(path.dirname(target), { recursive: true });
    await pipeline(stream, fs.createWriteStream(target, { flags: 'wx', mode: 0o600 }), { signal });
  }, bounded, signal);
}
export async function readZip(buffer: Buffer, limits: ArchiveLimits = MEMORY_ARCHIVE_LIMITS) {
  const files = new Map<string, Buffer>(), seen = new Set<string>();
  await zipEntries(buffer, async (name, stream) => {
    // Case-insensitive file systems would merge these into one file.
    if (seen.has(name.toLowerCase())) throw new Error('The ZIP contains the same file twice.');
    seen.add(name.toLowerCase());
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    files.set(name, Buffer.concat(chunks));
  }, limits);
  return files;
}

/** Reads a gzipped tar archive into memory, optionally keeping only files under
 *  `subdir` (stripped of that prefix), enforcing streaming decompression bounds. */
export async function readTarGz(buffer: Buffer, subdir?: string, limits: ArchiveLimits = MEMORY_ARCHIVE_LIMITS): Promise<Map<string, Buffer>> {
  const prefix = subdir ? safeName(subdir.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '')) + '/' : '';
  const files = new Map<string, Buffer>(), seen = new Set<string>();
  const streamLimit = limits.maxStreamBytes ?? limits.maxBytes;
  const bounded = openBoundedStream(buffer, streamLimit);
  let entryError: unknown = null, count = 0, declared = 0, retained = 0;
  const pending = new Set<Promise<void>>();
  const archive = tar.extract();
  archive.on('entry', (header, stream, next) => {
    const discard = () => { stream.on('error', () => undefined); stream.resume(); next(); };
    if (entryError) { stream.on('error', () => undefined); stream.destroy(); return; }
    let task!: Promise<void>;
    task = (async () => {
      if (++count > limits.maxFiles) throw new ArchiveLimitError();
      const raw = header.name.replace(/^(?:\.\/)+/, '').replace(/\/$/, '');
      if (prefix && raw !== prefix.slice(0, -1) && !raw.startsWith(prefix)) { discard(); return; }
      if (header.type !== 'file' && header.type !== 'directory') throw new Error('Source archive links and special files are not supported.');
      const relative = prefix ? raw.slice(prefix.length) : raw;
      if (!relative && header.type === 'directory') { discard(); return; }
      const name = safeName(relative);
      if (header.type === 'directory' || name.split('/').some(skip)) { discard(); return; }
      if (seen.has(name.toLowerCase())) throw new Error('The source archive contains the same file twice.');
      seen.add(name.toLowerCase());
      if ((declared += header.size ?? 0) > limits.maxBytes) throw new ArchiveLimitError();
      const chunks: Buffer[] = [];
      for await (const rawChunk of stream) {
        const chunk = rawChunk as Buffer;
        if ((retained += chunk.length) > limits.maxBytes) throw new ArchiveLimitError();
        chunks.push(chunk);
      }
      files.set(name, chunks.length === 1 ? chunks[0] : Buffer.concat(chunks));
      next();
    })().catch(error => {
      const ownFailure = !entryError && !archive.destroying && !archive.destroyed;
      if (ownFailure) {
        entryError = error;
        archive.destroy(error as Error);
      }
      stream.on('error', () => undefined);
      stream.destroy();
    }).finally(() => {
      pending.delete(task);
    });
    pending.add(task);
  });
  try {
    await pipeline(bounded.stream, archive);
  } catch (error) {
    if (entryError) throw entryError;
    if (error instanceof ArchiveLimitError || bounded.state.exceeded) throw new ArchiveLimitError();
    throw error;
  } finally {
    bounded.close();
    while (pending.size) await Promise.all([...pending]);
  }
  return files;
}

async function extractTarToDir(input: NodeJS.ReadableStream, root: string, limits: ArchiveLimits) {
  const archive = tar.extract(), seen = new Set<string>();
  let count = 0, declared = 0, entryError: unknown = null;
  const pending = new Set<Promise<void>>();
  const actual = { bytes: 0, exceeded: false };
  archive.on('entry', (header, stream, next) => {
    const discard = () => { stream.on('error', () => undefined); stream.resume(); next(); };
    if (entryError) { stream.on('error', () => undefined); stream.destroy(); return; }
    let task!: Promise<void>;
    task = (async () => {
      if (++count > limits.maxFiles) throw new ArchiveLimitError();
      if (header.type !== 'file' && header.type !== 'directory') throw new Error('Source archive links and special files are not supported.');
      // Conventional tar exports prefix names with ./ and may include ./ itself.
      const raw = header.name.replace(/^(?:\.\/)+/, '').replace(/\/$/, '');
      if (!raw && header.type === 'directory') { discard(); return; }
      const name = safeName(raw);
      if (header.type === 'directory' || name.split('/').some(skip)) { discard(); return; }
      if (seen.has(name.toLowerCase())) throw new Error('The source archive contains the same file twice.');
      seen.add(name.toLowerCase());
      if ((declared += header.size ?? 0) > limits.maxBytes) throw new ArchiveLimitError();
      const target = path.join(root, name); fs.mkdirSync(path.dirname(target), { recursive: true });
      await pipeline(Readable.from(boundedChunks(stream, limits.maxBytes, actual)), fs.createWriteStream(target, { flags: 'wx', mode: 0o600 }));
      next();
    })().catch(error => {
      const ownFailure = !entryError && !archive.destroying && !archive.destroyed;
      if (ownFailure) {
        entryError = error;
        archive.destroy(error as Error);
      }
      stream.on('error', () => undefined);
      stream.destroy();
    }).finally(() => {
      pending.delete(task);
    });
    pending.add(task);
  });
  try { await pipeline(input, archive); }
  catch (error) {
    if (entryError) throw entryError;
    if (actual.exceeded) throw new ArchiveLimitError();
    throw error;
  } finally {
    // Wait for any active file write stream to close its descriptor before callers clean up `root`.
    while (pending.size) await Promise.all([...pending]);
  }
}

export async function extractSource(buffer: Buffer, root: string, zipOnly = false, limits: ArchiveLimits = REMOTE_ARCHIVE_LIMITS) {
  if (buffer.subarray(0, 2).toString() === 'PK') return extractZip(buffer, root, limits);
  if (zipOnly) throw new Error('Overleaf did not return a source ZIP. Try a read-only sharing link or upload the ZIP.');
  const bounded = openBoundedStream(buffer, limits.maxBytes);
  const iter = bounded.stream[Symbol.asyncIterator]();
  const closeIter = async () => {
    bounded.close();
    try { await iter.return?.(); } catch { /* Already closed or errored. */ }
  };
  try {
    const headChunks: Buffer[] = [];
    let headLen = 0, done = false;
    while (headLen < SNIFF_BYTES) {
      const next = await iter.next();
      if (next.done) { done = true; break; }
      const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
      headChunks.push(chunk);
      headLen += chunk.length;
    }
    const headBuf = headChunks.length === 1 ? headChunks[0] : Buffer.concat(headChunks, headLen);
    const sniff = headBuf.subarray(0, SNIFF_BYTES);
    const head = sniff.toString('utf8');
    if (/^\s*(?:<!doctype\s+html|<html|<\?xml)|^%PDF-/i.test(head)) {
      await closeIter();
      throw new Error('This link returned a web page or PDF, not LaTeX source. Use an arXiv paper link, an Overleaf sharing link, or a source archive download.');
    }
    // arXiv also serves single TeX submissions, with or without gzip.
    if (!sniff.includes(0) && /\\(?:documentclass|documentstyle|begin\s*\{document\})/.test(head)) {
      if (headBuf.subarray(SNIFF_BYTES).includes(0)) throw new Error('The source archive is damaged.');
      const target = path.join(root, 'main.tex');
      const singleTex = Readable.from((async function* () {
        if (headBuf.length) yield headBuf;
        if (!done) {
          for await (const raw of { [Symbol.asyncIterator]: () => iter }) {
            const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
            if (chunk.includes(0)) throw new Error('The source archive is damaged.');
            yield chunk;
          }
        }
      })());
      await pipeline(singleTex, fs.createWriteStream(target, { flags: 'wx', mode: 0o600 }));
      return;
    }
    const tarInput = Readable.from((async function* () {
      if (headBuf.length) yield headBuf;
      if (!done) {
        for await (const chunk of { [Symbol.asyncIterator]: () => iter }) yield chunk;
      }
    })());
    await extractTarToDir(tarInput, root, limits);
  } catch (error) {
    await closeIter();
    if (error instanceof ArchiveLimitError || bounded.state.exceeded) throw new ArchiveLimitError();
    throw error;
  } finally {
    await closeIter();
  }
}

export class PaperImports {
  private sessions = new Map<string, PaperImport>();
  private active = new Set<string>();
  get busy() { return this.active.size > 0; }
  /** Downloads an Overleaf project the paper keeps syncing with, and links
   *  the paper once added. */
  overleaf?: { download(url: unknown, root: string): Promise<{ linkId: string; name: string; main?: string; compiler?: string }>; finish(linkId: string, register: () => Promise<Project>): Promise<Project>; discard(linkId: string): void };
  constructor(private manuscripts: Manuscripts, private directory = DATA, private registered: (root: string) => boolean = () => false, private source = downloadPaperSource) {
    // Staged ZIPs belong to requests that ended with a previous server process.
    if (fs.existsSync(directory)) for (const name of fs.readdirSync(directory)) if (name.startsWith('upload-')) fs.rmSync(path.join(directory, name), { recursive: true, force: true });
    const folder = path.join(directory, 'imports'), papers = path.join(directory, 'papers');
    // A copy is saved with its receipt only once complete and is never added to the workspace without one,
    // so a copy without a receipt was interrupted by a previous server process.
    if (fs.existsSync(papers)) for (const id of fs.readdirSync(papers)) {
      const root = path.join(papers, id);
      if (/^[a-f0-9-]{36}$/.test(id) && !fs.existsSync(path.join(folder, id + '.json')) && !registered(root)) fs.rmSync(root, { recursive: true, force: true });
    }
    if (fs.existsSync(folder)) for (const file of fs.readdirSync(folder)) {
      if (/^[a-f0-9-]{36}\.json$/.test(file)) try { this.get(file.slice(0, -5)); } catch { /* An unreadable receipt must not prevent other papers from opening. */ }
    }
  }
  private save(value: PaperImport) {
    fs.mkdirSync(path.join(this.directory, 'imports'), { recursive: true, mode: 0o700 });
    const file = path.join(this.directory, 'imports', value.id + '.json');
    // Progress is live state; a restarted server fails a running import anyway.
    const { progress: _progress, ...stored } = value;
    fs.writeFileSync(file + '.tmp', JSON.stringify(stored), { mode: 0o600 }); fs.renameSync(file + '.tmp', file);
    this.sessions.set(value.id, value); return { ...value };
  }
  /** Whether an import not yet added as a paper holds this Overleaf link. */
  holdsLink(linkId: string) { return [...this.sessions.values()].some(value => value.overleaf === linkId && !this.registered(value.path)); }
  get(id: string) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Import not found.');
    let value = this.sessions.get(id);
    if (!value) {
      value = JSON.parse(fs.readFileSync(path.join(this.directory, 'imports', id + '.json'), 'utf8')) as PaperImport;
      if (['building', 'repairing'].includes(value.phase)) Object.assign(value, { phase: 'failed', error: 'Papilot restarted. Retry compilation to continue this import.' });
      this.sessions.set(id, value);
    }
    return { ...value };
  }
  async upload(files: AsyncIterable<{ filename: string; file: NodeJS.ReadableStream }>, name: unknown, archive: boolean, signal?: AbortSignal) {
    return this.create({ name }, async root => {
      let count = 0;
      for await (const part of files) {
        signal?.throwIfAborted();
        count++;
        if (archive) {
          if (count !== 1) throw new Error('Drop one folder or LaTeX ZIP file.');
          const temporary = await fs.promises.mkdtemp(path.join(this.directory, 'upload-'));
          try {
            const file = path.join(temporary, 'source.zip');
            await pipeline(part.file, fs.createWriteStream(file, { flags: 'wx', mode: 0o600 }), { signal });
            await extractZip(file, root, false, signal);
          } finally { await fs.promises.rm(temporary, { recursive: true, force: true }); }
        } else {
          let file: string;
          try { file = safeName(decodeURIComponent(part.filename)); } catch { throw new Error('Invalid file path in upload.'); }
          if (file.split('/').some(skip)) { for await (const _chunk of part.file) { /* Drain ignored files without buffering. */ } continue; }
          const target = path.join(root, file);
          await fs.promises.mkdir(path.dirname(target), { recursive: true });
          await pipeline(part.file, fs.createWriteStream(target, { flags: 'wx', mode: 0o600 }), { signal });
        }
      }
      if (!count) throw new Error('No files found in this folder.');
    }, signal);
  }
  async create(input: { path?: unknown; name?: unknown; zip?: unknown; files?: unknown; url?: unknown; sync?: unknown }, upload?: (root: string) => Promise<void>, signal?: AbortSignal) {
    const id = randomUUID(); let root = '', copied = false, sourceName = '', overleaf: string | undefined, preset: { main?: string; compiler?: string } = {};
    if ([input.path, input.zip, input.files, input.url, upload].filter(value => value !== undefined).length !== 1) throw new Error('Choose one folder, ZIP or paper link.');
    if (input.name !== undefined && (typeof input.name !== 'string' || input.name.length > 120)) throw new Error('Paper name is too long.');
    this.active.add(id);
    try {
      if (input.path !== undefined) {
        if (typeof input.path !== 'string' || !input.path.trim()) throw new Error('Enter a folder path.');
        root = realPath(input.path.startsWith('~/') ? path.join(os.homedir(), input.path.slice(2)) : input.path);
        if (!fs.statSync(root).isDirectory()) throw new Error('Select a folder containing the paper.');
      } else {
        root = path.join(this.directory, 'papers', id); copied = true; fs.mkdirSync(root, { recursive: true, mode: 0o700 });
        if (upload) await upload(root);
        else if (input.url !== undefined && input.sync === true) {
          // Synced files keep their Overleaf paths, so the folder stays as it is.
          if (!this.overleaf) throw new Error('Overleaf sync is not available.');
          const result = await this.overleaf.download(input.url, root); sourceName = result.name; overleaf = result.linkId; preset = result;
        } else if (input.url !== undefined) {
          const source = await this.source(input.url); sourceName = source.name;
          await extractSource(source.data, root, source.zip);
        } else if (input.zip !== undefined) await extractZip(bytes(input.zip), root);
        else {
          if (!Array.isArray(input.files) || !input.files.length) throw new Error('No files found in this folder.');
          for (const file of input.files) {
            const name = safeName(file.path);
            if (name.split('/').some(skip)) continue;
            const data = bytes(file.data);
            const target = path.join(root, name); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, data, { flag: 'wx', mode: 0o600 });
          }
        }
        // Unwrap export folders (Overleaf and GitHub ZIPs commonly have one).
        let children = fs.readdirSync(root).filter(name => !skip(name));
        while (!overleaf && children.length === 1 && fs.statSync(path.join(root, children[0])).isDirectory()) { root = path.join(root, children[0]); children = fs.readdirSync(root).filter(name => !skip(name)); }
      }
      if (this.registered(root)) throw new Error('This paper is already added. Open it from the paper list.');
      if (!copied && [...this.sessions.values()].some(item => item.path === root)) return this.get([...this.sessions.values()].find(item => item.path === root)!.id);
      const detected = await inspectPaper(root);
      // The main document and compiler chosen on Overleaf come first.
      if (preset.main && existingDocument(root, preset.main)) { detected.main = preset.main; detected.candidates = [preset.main, ...detected.candidates.filter(file => file !== preset.main)]; }
      const engine = ({ pdflatex: 'pdflatex', latex: 'pdflatex', xelatex: 'xelatex', lualatex: 'lualatex' } as Record<string, string>)[preset.compiler || ''];
      if (engine) detected.engine = engine;
      signal?.throwIfAborted();
      if (input.url !== undefined && !detected.candidates.length) throw new Error('The download contains no TeX source files. This paper may only provide a PDF.');
      const existing = !copied && [...this.sessions.values()].find(item => item.path === root);
      if (existing) return this.get(existing.id);
      return this.save({ id, path: root, copied, name: (input.name as string)?.trim() || sourceName || path.basename(root), ...detected, phase: 'choose', ...(overleaf ? { overleaf } : {}) });
    } catch (error) {
      if (copied) fs.rmSync(path.join(this.directory, 'papers', id), { recursive: true, force: true });
      if (overleaf) this.overleaf?.discard(overleaf);
      throw error;
    }
    finally { this.active.delete(id); }
  }
  async build(id: string, input: { main?: unknown; engine?: unknown; name?: unknown }, repair?: (root: string, error: string) => Promise<string>) {
    const value = this.get(id);
    if (this.active.has(id)) return value;
    if (this.registered(value.path)) throw new Error('This paper is already added. Open it from the paper list.');
    const main = input.main ?? value.main, engine = typeof main === 'string' && /\.tex$/i.test(main) ? input.engine ?? value.engine : '';
    if (!existingDocument(value.path, main)) throw new Error('Choose an existing TeX or Typst main file.');
    if (/\.tex$/i.test(main) && !['pdflatex', 'xelatex', 'lualatex'].includes(engine as string)) throw new Error('Choose a supported LaTeX engine.');
    if (input.name !== undefined && (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 120)) throw new Error('Enter a paper name under 120 characters.');
    this.active.add(id);
    const previousError = value.error || '';
    Object.assign(value, { main, engine, ...(input.name ? { name: input.name } : {}), phase: repair ? 'repairing' : 'building', error: undefined, startedAt: Date.now(), progress: undefined });
    this.save(value);
    void (async () => {
      try {
        await repositoryRoot(value.path);
        await prepareRepository(value.path); value.versioned = true;
        if (!repair) await rememberMain(value.path, main as string, engine as string);
        if (repair) { value.summary = await repair(value.path, previousError); Object.assign(value, await inspectPaper(value.path)); }
        value.phase = 'building'; this.save(value);
        // A retry starts a new build without forcing a clean one, so the
        // opened paper finds this PDF in the cache instead of compiling again.
        this.manuscripts.forgetProject('import-' + id);
        let result = await this.manuscripts.state('import-' + id, value.path);
        while (result.build.status === 'building') {
          value.progress = result.build.progress;
          await new Promise(resolve => setTimeout(resolve, 400)); result = await this.manuscripts.state('import-' + id, value.path);
        }
        value.phase = result.build.status === 'ready' ? 'ready' : 'failed'; value.error = result.build.error;
      } catch (error) { value.phase = 'failed'; value.error = (error as Error).message; }
      finally { this.active.delete(id); value.progress = undefined; this.save(value); }
    })();
    return this.get(id);
  }
  async finish(id: string, register: (root: string, name: string) => Promise<Project>) {
    const value = this.get(id);
    if (this.active.has(id) || !value.versioned) throw new Error('Wait for repository preparation to finish.');
    const add = () => register(value.path, value.name);
    const project = value.overleaf && this.overleaf ? await this.overleaf.finish(value.overleaf, add) : await add();
    // Keep the receipt so a lost HTTP response can safely retry finalization.
    this.manuscripts.forgetProject('import-' + id); return project;
  }
}
