import fs from 'node:fs';
import path from 'node:path';

/** How long an external edit burst must settle before it compiles, and the
 *  longest a continuous burst can postpone that compile. */
export const WATCH_DEBOUNCE_MS = 2500;
export const WATCH_MAX_WAIT_MS = 5000;

// Compiler output an external latexmk run leaves in the paper. Watching it
// would recompile for every auxiliary file TeX rewrites; the periodic
// snapshot fallback still sees a source file that happens to share one of
// these extensions. Figure PDFs are inputs, so they stay watched.
const OUTPUT = /\.(?:aux|bbl|bcf|blg|brf|dvi|fdb_latexmk|fls|glo|gls|idx|ilg|ind|ist|lof|log|lot|nav|out|run\.xml|snm|synctex(?:\.gz)?|toc|vrb|xdv)$/i;
const IGNORED_DIRS = new Set(['.git', 'node_modules', '.papilot']);

/** Whether a path under the paper root can never be a manuscript edit. */
export function ignoredWatchPath(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  if (!relative || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return false;
  const parts = relative.split(path.sep);
  return parts.some(part => IGNORED_DIRS.has(part)) || OUTPUT.test(relative);
}

/** Whether a path under the paper root is compiler output that must not
 *  change the working-tree snapshot. Keeps figure PDFs; ignores a PDF written
 *  beside a same-named TeX source. */
export function ignoredSnapshotPath(root: string, file: string): boolean {
  if (ignoredWatchPath(root, file)) return true;
  if (!/\.pdf$/i.test(file)) return false;
  const stem = file.slice(0, -4);
  return fs.existsSync(stem + '.tex') || fs.existsSync(stem + '.ltx');
}

/** Latest-wins debounce: a burst of edits schedules one run, `wait` after
 *  the last edit and no later than `maxWait` after the first. */
export function debounceLatest(run: () => void, wait = WATCH_DEBOUNCE_MS, maxWait = WATCH_MAX_WAIT_MS) {
  let timer: NodeJS.Timeout | undefined, deadline = 0;
  const fire = () => { timer = undefined; deadline = 0; run(); };
  return {
    schedule() {
      const now = Date.now();
      if (!deadline) deadline = now + maxWait;
      clearTimeout(timer);
      timer = setTimeout(fire, Math.max(0, Math.min(wait, deadline - now)));
      timer.unref?.();
    },
    cancel() { clearTimeout(timer); timer = undefined; deadline = 0; },
    get pending() { return timer !== undefined; },
  };
}

export interface ManuscriptWatch {
  close: () => Promise<void>;
}

/** Watches a paper for edits made outside Papilot. Every change is reported
 *  at once through `onDirty`, so a state read knows its snapshot is stale,
 *  and again through `onSettled` once the burst debounces. A watcher error
 *  is reported through `onError`; the caller then falls back to polling
 *  snapshots, so a filesystem that cannot be watched still works.
 *
 * Node's recursive native watcher is used directly: chokidar 4 with
 * persistent:false does not attach an error listener to its native watcher,
 * so removing a watched folder threw EPERM as an uncaught exception on
 * Windows instead of reaching this error path. */
export function watchManuscript(
  root: string,
  onDirty: () => void,
  onSettled: () => void,
  onError: () => void,
  options: { debounceMs?: number; maxWaitMs?: number } = {},
): ManuscriptWatch {
  const debounced = debounceLatest(onSettled, options.debounceMs, options.maxWaitMs);
  let closed = false;
  const fail = () => {
    if (closed) return;
    closed = true;
    debounced.cancel();
    try { watcher.close(); } catch { /* Already closed. */ }
    onError();
  };
  const watcher = fs.watch(root, { recursive: true, persistent: false }, (_event, filename) => {
    if (closed) return;
    // Windows reports the removed root directory as a rename burst instead
    // of an error; stop watching so the caller can fall back to polling.
    if (!fs.existsSync(root)) { fail(); return; }
    if (filename) {
      const file = path.resolve(root, filename.toString());
      if (ignoredWatchPath(root, file)) return;
    }
    onDirty(); debounced.schedule();
  });
  watcher.on('error', fail);
  return {
    close: async () => {
      if (closed) return;
      closed = true;
      debounced.cancel();
      watcher.close();
    },
  };
}