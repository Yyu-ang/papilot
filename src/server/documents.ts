import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { DATA } from './paths.ts';
import { pathIdentity, realPath } from './real-path.ts';
import type { Project } from '../shared.ts';

// A Markdown document is usually one file in a folder full of other things,
// often without Git. Papilot does not turn that folder into a repository.
// It keeps the document in a folder of its own, a mirror with its own Git
// history, so that tasks, reviews and versions work as they do for a paper,
// and copies every change between the mirror and the author's file.

export const MARKDOWN_FILE = /\.(?:md|markdown)$/i;
const IMAGE_MIMES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
};

/** Resolves a local image referenced from a Markdown document, staying inside
 *  the folder of the author's file (or the project document's folder). */
export function documentAssetPath(project: Pick<Project, 'path' | 'origin'>, document: string | undefined, rawPath: string): { file: string; mime: string } | null {
  const cleaned = rawPath.trim().split(/[?#]/, 1)[0];
  if (!cleaned || cleaned.includes('\0') || cleaned.startsWith('/') || cleaned.startsWith('\\') || cleaned.startsWith('//') || /^[a-z][a-z\d+.-]*:/i.test(cleaned)) return null;
  let decoded: string;
  try { decoded = decodeURIComponent(cleaned); } catch { decoded = cleaned; }
  if (!decoded || decoded.includes('\0') || path.isAbsolute(decoded) || /^[a-z]:[\\/]/i.test(decoded)) return null;
  const origin = project.origin ?? documentOrigin(project.path);
  let realBase: string;
  if (origin) {
    try { realBase = fs.realpathSync(path.dirname(origin)); } catch { return null; }
  } else {
    let realRoot: string;
    try { realRoot = fs.realpathSync(project.path); } catch { return null; }
    let baseDir = realRoot;
    if (document) {
      const cleanDoc = document.trim();
      if (!cleanDoc || cleanDoc.includes('\0') || path.isAbsolute(cleanDoc) || /^[a-z]:[\\/]/i.test(cleanDoc)) return null;
      baseDir = path.dirname(path.resolve(realRoot, cleanDoc));
    }
    try { realBase = fs.realpathSync(baseDir); } catch { return null; }
    const baseRel = path.relative(realRoot, realBase);
    if (baseRel === '..' || baseRel.startsWith('..' + path.sep) || path.isAbsolute(baseRel)) return null;
  }
  const candidate = path.resolve(realBase, decoded);
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(candidate);
    if (!fs.statSync(realTarget).isFile()) return null;
  } catch { return null; }
  const mime = IMAGE_MIMES[path.extname(realTarget).toLowerCase()];
  if (!mime) return null;
  const rel = path.relative(realBase, realTarget);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return null;
  return { file: realTarget, mime };
}
const execute = promisify(execFile);
const documents = () => path.join(DATA, 'documents');
const hash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
interface Origin { file: string; synced: string }

/** The author's file a mirror belongs to, or null for any other paper. */
export function documentOrigin(root: string): string | null {
  const origin = readOrigin(root);
  return origin?.file ?? null;
}
function originFile(root: string) {
  const folder = path.dirname(root);
  return path.basename(root) === 'paper' && pathIdentity(path.dirname(folder)) === pathIdentity(documents()) ? path.join(folder, 'origin.json') : null;
}
export function readOrigin(root: string): Origin | null {
  const file = originFile(root);
  if (!file) return null;
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof value?.file === 'string' && typeof value.synced === 'string' ? value : null;
  } catch { return null; }
}
function writeOrigin(root: string, origin: Origin) {
  const file = originFile(root)!, temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(origin));
  fs.renameSync(temporary, file);
}

// Opens of the same file share one creation.
const opening = new Map<string, Promise<{ root: string; main: string }>>();

/** Creates the mirror of a Markdown file, or returns the one it has. */
export async function mirrorDocument(input: string) {
  const file = realPath(input);
  if (!MARKDOWN_FILE.test(file) || !fs.statSync(file).isFile()) throw new Error('Choose a Markdown file.');
  fs.mkdirSync(documents(), { recursive: true });
  const root = path.join(realPath(documents()), hash(pathIdentity(file)).slice(0, 16), 'paper'), main = path.basename(file);
  if (readOrigin(root)?.file === file) {
    // A task may have removed the mirror's copy; the history stays.
    if (!fs.existsSync(path.join(root, main))) fs.copyFileSync(file, path.join(root, main));
    return { root, main };
  }
  const pending = opening.get(root) ?? createMirror(file, root, main).finally(() => opening.delete(root));
  opening.set(root, pending);
  return pending;
}
async function createMirror(file: string, root: string, main: string) {
  // origin.json is written last: without it, the folder is a mirror left half
  // made by an interrupted open, and starts again.
  fs.rmSync(path.dirname(root), { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  const text = fs.readFileSync(file);
  fs.writeFileSync(path.join(root, main), text);
  const git = (...args: string[]) => execute('git', [...gitOptions(root), ...args], { timeout: 30000 });
  await git('init', '-q');
  await git('add', '--', main);
  await git('commit', '-qm', `Open ${main} in Papilot`);
  writeOrigin(root, { file, synced: hash(text) });
  return { root, main };
}
// Do not change the author's global identity, hooks or signing.
const gitOptions = (root: string) => ['-C', root, '-c', 'core.autocrlf=false', '-c', 'user.name=Papilot', '-c', 'user.email=papilot@localhost', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null'];

interface WatchedDocument {
  project: Project;
  mirror: string;
  retry: (delay: number) => void;
  unwatch: () => void;
}

/** Keeps each mirror and its author's file the same. Whichever changed since
 *  they last matched is copied to the other. When both did, the author's file
 *  wins, and Papilot's version is kept as a Git stash in the mirror. A file
 *  that was moved or deleted is left alone until it returns. */
export class DocumentSync {
  private watched = new Map<string, WatchedDocument>();
  /** `busy` is true while Papilot writes the paper's files itself, like
   *  applying a task; the mirror is not changed under it. */
  constructor(private changed: (projectId: string) => void, private busy: (projectId: string) => boolean = () => false) {}

  watch(project: Project) {
    const origin = readOrigin(project.path);
    if (!origin || this.watched.has(project.id)) return;
    const mirror = path.join(project.path, path.basename(origin.file));
    let retry: NodeJS.Timeout | undefined;
    const later = (delay: number) => { clearTimeout(retry); retry = setTimeout(sync, delay); };
    const sync = () => {
      clearTimeout(retry);
      if (this.busy(project.id)) return later(500);
      // A file that cannot be written now, like one another program locked,
      // is tried again: watching sees no change until a file changes.
      try { this.sync(project, mirror); } catch { later(5000); }
    };
    // Polling the paths, unlike watching inodes, follows editors that save by
    // replacing the file. The mirror is checked more often: Papilot wrote it.
    fs.watchFile(origin.file, { interval: 1000 }, sync);
    fs.watchFile(mirror, { interval: 300 }, sync);
    this.watched.set(project.id, {
      project,
      mirror,
      retry: later,
      unwatch: () => { clearTimeout(retry); fs.unwatchFile(origin.file, sync); fs.unwatchFile(mirror, sync); },
    });
    sync();
  }
  unwatch(projectId: string) { this.watched.get(projectId)?.unwatch(); this.watched.delete(projectId); }
  stop() {
    for (const id of [...this.watched.keys()]) {
      this.flush(id);
      this.unwatch(id);
    }
  }

  /** Synchronizes a watched document immediately at a safe write boundary
   *  (ignoring the `busy` poll deferral). Returns true when the mirror changed. */
  syncNow(projectId: string): boolean {
    const entry = this.watched.get(projectId);
    if (!entry) return false;
    try { return this.sync(entry.project, entry.mirror); }
    catch { entry.retry(5000); return false; }
  }

  /** The watcher may already have copied a newer edit before the discard request arrived. */
  canDiscard(project: Project, paths: string[], revision: unknown) {
    const entry = this.watched.get(project.id);
    if (!entry) return !originFile(project.path);
    if (entry.project.path !== project.path) return false;
    if (!paths.includes(path.basename(entry.mirror))) return true;
    const origin = readOrigin(project.path);
    if (!origin || origin.synced !== revision) return false;
    // syncNow also returns false on a missing or locked file. Never treat that as consent.
    try { return hash(fs.readFileSync(origin.file)) === revision && hash(fs.readFileSync(entry.mirror)) === revision; }
    catch { return false; }
  }

  /** Copies pending mirror edits to the author's file without pulling external
   *  edits or firing change callbacks (safe during shutdown). */
  flush(projectId?: string): boolean {
    const entries = projectId !== undefined
      ? (this.watched.has(projectId) ? [this.watched.get(projectId)!] : [])
      : [...this.watched.values()];
    let wrote = false;
    for (const entry of entries) {
      try {
        const origin = readOrigin(entry.project.path);
        if (!origin) continue;
        let theirs: Buffer, ours: Buffer;
        try { theirs = fs.readFileSync(origin.file); ours = fs.readFileSync(entry.mirror); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw error;
        }
        const [their, our] = [hash(theirs), hash(ours)];
        if (their === our) {
          if (origin.synced !== our) writeOrigin(entry.project.path, { ...origin, synced: our });
        } else if (their === origin.synced) {
          fs.writeFileSync(origin.file, ours);
          writeOrigin(entry.project.path, { ...origin, synced: our });
          wrote = true;
        }
      } catch {
        /* Best-effort flush; live watchers retry on transient file locks. */
      }
    }
    return wrote;
  }

  /** Copies whichever side changed; true when it wrote the mirror. */
  sync(project: Project, mirror: string) {
    const origin = readOrigin(project.path);
    if (!origin) return false;
    let theirs: Buffer, ours: Buffer;
    try { theirs = fs.readFileSync(origin.file); ours = fs.readFileSync(mirror); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
    const [their, our] = [hash(theirs), hash(ours)];
    if (their === our) { if (origin.synced !== our) writeOrigin(project.path, { ...origin, synced: our }); return false; }
    if (their === origin.synced) {
      // Write in place, so the file keeps its owner, mode and links.
      fs.writeFileSync(origin.file, ours);
      writeOrigin(project.path, { ...origin, synced: our });
      return false;
    }
    if (our !== origin.synced) keep(project.path, path.basename(origin.file));
    fs.writeFileSync(mirror, theirs);
    writeOrigin(project.path, { ...origin, synced: their });
    this.changed(project.id);
    return true;
  }
}

/** Stashes the mirror's changes before the author's file replaces them. */
function keep(root: string, main: string) {
  const git = (...args: string[]) => execFileSync('git', [...gitOptions(root), ...args], { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const stash = git('stash', 'create');
  // Nothing to keep when the mirror's text is already committed.
  if (stash) git('stash', 'store', '-m', `Papilot's ${main} before it changed outside Papilot`, stash);
}
