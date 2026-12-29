import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BuildProblem } from '../shared.ts';
import { typstProblems } from './build-problems.ts';
import { relativeInside } from './note-location.ts';
import { ENGINE } from './paths.ts';
import type { TaskCenter } from './task-center.ts';
import { buildErrorReport } from '../../engine/src/core/error-report.ts';

const MAX_TEXT_BYTES = 2_000_000;
const MAX_PDF_BYTES = 64 * 1024 * 1024;
const MAX_OVERLAY_FILES = 5_000;
const MAX_OVERLAY_COPY_BYTES = 128 * 1024 * 1024;
const SKIP_OVERLAY_DIRS = new Set(['.git', 'node_modules', 'build', '.venv', 'venv', 'dist', '.cache', 'target']);
const TIMEOUT_MS = 15_000;
const EXIT_WAIT_MS = 2_000;

export type TypstPreviewResult =
  | { ok: true; pdf: Buffer }
  | { ok: false; aborted?: boolean; error?: string; problems?: BuildProblem[] };

const inFlight = new Map<string, AbortController>();

function safeProjectRelative(root: string, file: string): string {
  const normalized = file.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.includes('\0')) throw Object.assign(new Error('Invalid file path.'), { statusCode: 400 });
  const resolved = path.resolve(root, normalized);
  const rel = relativeInside(root, resolved);
  if (rel === null) throw Object.assign(new Error('Invalid file path.'), { statusCode: 400 });
  // Reject symlinks escaping the project root when the target already exists.
  if (fs.existsSync(resolved)) {
    const realRoot = fs.realpathSync(root);
    const realTarget = fs.realpathSync(resolved);
    if (relativeInside(realRoot, realTarget) === null) {
      throw Object.assign(new Error('Invalid file path.'), { statusCode: 400 });
    }
  }
  return rel;
}

/** Resolves `source_dir`, `doc_dir` and main basename matching `Builder.compileTypst`. */
export async function typstPreviewLayout(root: string, main: string): Promise<{ sourceDir: string; docDir: string; mainBase: string }> {
  const defaultDocDir = path.posix.dirname(main) === '.' ? '' : path.posix.dirname(main);
  try {
    const { loadProject } = await import(pathToFileURL(path.join(ENGINE, 'src/core/config.ts')).href) as typeof import('../../engine/src/core/config.ts');
    const project = loadProject(root, undefined, main);
    return {
      sourceDir: project.source_dir || '',
      docDir: project.doc_dir || '',
      mainBase: path.posix.basename(project.main),
    };
  } catch {
    return {
      sourceDir: defaultDocDir,
      docDir: defaultDocDir,
      mainBase: path.posix.basename(main),
    };
  }
}

/** Builds a lightweight overlay of `root` where only `relFile` holds `text`,
 *  using hard links (zero extra bytes, valid inside Typst's `--root` sandbox)
 *  with a bounded copy fallback across devices. Safe in-root symlinks are
 *  materialized into the overlay while escaping or cyclic symlinks are skipped. */
export async function makeOverlay(root: string, relFile: string, text: string, signal: AbortSignal): Promise<string | null> {
  const overlay = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'papilot-typst-live-'));
  try {
    const realRoot = await fs.promises.realpath(root);
    const targetRel = relFile.split('/');
    let fileCount = 0;
    let copiedBytes = 0;
    const activeDirs = new Set<string>([realRoot]);

    const linkOrCopy = async (from: string, to: string) => {
      if (++fileCount > MAX_OVERLAY_FILES) {
        throw Object.assign(new Error('This project has too many files for live preview.'), { statusCode: 400 });
      }
      try { await fs.promises.link(from, to); }
      catch {
        try {
          const stat = await fs.promises.stat(from);
          if (copiedBytes + stat.size > MAX_OVERLAY_COPY_BYTES) return;
          await fs.promises.copyFile(from, to);
          copiedBytes += stat.size;
        } catch { /* ignore unreadable */ }
      }
    };

    const populate = async (srcDir: string, dstDir: string, depth: number, onPath: boolean): Promise<boolean> => {
      if (signal.aborted) return false;
      let entries: fs.Dirent[] = [];
      try { entries = await fs.promises.readdir(srcDir, { withFileTypes: true }); } catch { return true; }
      for (const entry of entries) {
        if (signal.aborted) return false;
        if (SKIP_OVERLAY_DIRS.has(entry.name)) continue;
        const from = path.join(srcDir, entry.name);
        const to = path.join(dstDir, entry.name);
        const matchesSegment = onPath && entry.name === targetRel[depth];
        if (matchesSegment && depth === targetRel.length - 1) continue;
        if (entry.isDirectory()) {
          const realDir = await fs.promises.realpath(from).catch(() => null);
          if (!realDir || activeDirs.has(realDir)) continue;
          activeDirs.add(realDir);
          try {
            await fs.promises.mkdir(to, { recursive: true });
            if (!(await populate(from, to, depth + 1, matchesSegment))) return false;
          } finally {
            activeDirs.delete(realDir);
          }
        } else if (entry.isFile()) {
          await linkOrCopy(from, to);
        } else if (entry.isSymbolicLink()) {
          const realTarget = await fs.promises.realpath(from).catch(() => null);
          if (!realTarget || relativeInside(realRoot, realTarget) === null) continue;
          const stat = await fs.promises.stat(realTarget).catch(() => null);
          if (stat?.isFile()) {
            await linkOrCopy(realTarget, to);
          } else if (stat?.isDirectory() && !activeDirs.has(realTarget)) {
            activeDirs.add(realTarget);
            try {
              await fs.promises.mkdir(to, { recursive: true });
              if (!(await populate(realTarget, to, depth + 1, matchesSegment))) return false;
            } finally {
              activeDirs.delete(realTarget);
            }
          }
        }
      }
      return true;
    };
    if (!(await populate(root, overlay, 0, true)) || signal.aborted) {
      await fs.promises.rm(overlay, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined);
      return null;
    }
    const dstLeaf = path.join(overlay, ...targetRel);
    await fs.promises.mkdir(path.dirname(dstLeaf), { recursive: true });
    await fs.promises.writeFile(dstLeaf, text, 'utf8');
    return overlay;
  } catch (error) {
    await fs.promises.rm(overlay, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined);
    throw error;
  }
}

/** Compiles an unsaved Typst editor buffer directly to PDF bytes in memory
 *  without writing to the project folder or waiting for a full build + map.
 *  Cancels any older in-flight live compile for the same project. */
export async function compileTypstPreview(options: {
  projectId: string;
  root: string;
  document: string;
  file: string;
  text: string;
  signal?: AbortSignal;
  spawnProcess?: typeof spawn;
  taskCenter?: TaskCenter;
}): Promise<TypstPreviewResult> {
  const { projectId, root, text, signal, spawnProcess = spawn } = options;
  if (signal?.aborted) return { ok: false, aborted: true };
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) {
    throw Object.assign(new Error('This source file is too large for live preview.'), { statusCode: 400 });
  }
  const main = safeProjectRelative(root, options.document);
  if (!/\.typ$/i.test(main)) {
    throw Object.assign(new Error('Live preview is available for Typst documents only.'), { statusCode: 400 });
  }
  const file = safeProjectRelative(root, options.file);

  const task = options.taskCenter?.begin({ projectId, document: main, type: 'preview', status: 'running', stage: 'preparing' });
  const abortedResult = (): TypstPreviewResult => {
    if (task) options.taskCenter?.cancel(task.id, 'Live preview cancelled.');
    return { ok: false, aborted: true };
  };
  try {
  inFlight.get(projectId)?.abort();
  const controller = new AbortController();
  inFlight.set(projectId, controller);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });

  let overlay: string | null = null;
  let waitForExit: Promise<void> | null = null;
  try {
    if (controller.signal.aborted) return abortedResult();
    const { sourceDir, docDir, mainBase } = await typstPreviewLayout(root, main);
    if (controller.signal.aborted) return abortedResult();
    const sourceRoot = sourceDir ? path.resolve(root, ...sourceDir.split('/')) : path.resolve(root);
    const rawDocRel = path.posix.relative(sourceDir || '.', docDir || '.');
    const docRel = rawDocRel === '.' ? '' : rawDocRel;
    const fileRel = relativeInside(sourceRoot, path.resolve(root, ...file.split('/')));
    const useStdin = file === main && docRel === '';
    let compileRoot = sourceRoot;
    if (!useStdin && fileRel !== null) {
      overlay = await makeOverlay(sourceRoot, fileRel, text, controller.signal);
      if (!overlay || controller.signal.aborted) return abortedResult();
      compileRoot = overlay;
    }
    if (controller.signal.aborted) return abortedResult();
    const compileCwd = docRel ? path.join(compileRoot, ...docRel.split('/')) : compileRoot;
    const inputArg = useStdin ? '-' : (mainBase.startsWith('-') ? './' + mainBase : mainBase);
    const args = ['compile', '--root', compileRoot, '--diagnostic-format', 'short', '-f', 'pdf', inputArg, '-'];

    if (task) {
      options.taskCenter?.update(task.id, { stage: 'compiling' });
      options.taskCenter?.log(task.id, 'info', 'Compiling Typst preview.');
    }
    return await new Promise<TypstPreviewResult>(resolve => {
      let settled = false;
      let closed = false;
      let markClosed!: () => void;
      const childClosed = new Promise<void>(resolveClose => {
        markClosed = () => {
          if (!closed) {
            closed = true;
            resolveClose();
          }
        };
      });
      const done = (result: TypstPreviewResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        controller.signal.removeEventListener('abort', killChild);
        if (task) {
          if (result.ok) options.taskCenter?.succeed(task.id, 'Live preview compiled.');
          else if (result.aborted) options.taskCenter?.cancel(task.id, 'Live preview cancelled.');
          else {
            const report = buildErrorReport({
              operation: 'Compilation failed',
              error: result.error,
              message: result.error || 'Typst live preview failed.',
              details: result.problems?.map(problem => problem.message),
              root: options.root,
              file: main,
              step: 'Compile',
            });
            options.taskCenter?.fail(task.id, report.message, undefined, { paths: [options.root], report });
          }
        }
        resolve(result);
      };

      const child = spawnProcess('typst', args, {
        cwd: compileCwd,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      // Only wait for child close in `finally` once spawn succeeded so synchronous
      // spawn errors clean up the overlay immediately without stalling EXIT_WAIT_MS.
      waitForExit = childClosed;
      const killChild = () => {
        try { child.kill('SIGKILL'); } catch { /* already exited */ }
        done({ ok: false, aborted: true });
      };
      controller.signal.addEventListener('abort', killChild, { once: true });
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* already exited */ }
        done({ ok: false, error: 'Typst live preview timed out.' });
      }, TIMEOUT_MS);

      const chunks: Buffer[] = [];
      let pdfBytes = 0;
      let overflowed = false;
      let stderr = '';

      child.stdout.on('data', (chunk: Buffer) => {
        pdfBytes += chunk.length;
        if (pdfBytes <= MAX_PDF_BYTES) chunks.push(chunk);
        else { overflowed = true; try { child.kill('SIGKILL'); } catch { /* ignore */ } }
      });
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < 64_000) stderr += chunk.toString('utf8');
      });
      child.on('error', err => {
        markClosed();
        if (controller.signal.aborted) { done({ ok: false, aborted: true }); return; }
        const missing = (err as NodeJS.ErrnoException).code === 'ENOENT';
        done({ ok: false, error: missing ? 'Typst was not found.' : err.message });
      });
      child.on('close', code => {
        markClosed();
        if (controller.signal.aborted) { done({ ok: false, aborted: true }); return; }
        if (overflowed) { done({ ok: false, error: 'Preview PDF exceeded the size limit.' }); return; }
        if (code === 0 && chunks.length > 0) {
          done({ ok: true, pdf: Buffer.concat(chunks) });
          return;
        }
        const rawLines = stderr.split(/\r?\n/).map(line => useStdin ? line.replace(/^<stdin>:/, `${mainBase}:`) : line);
        const problems = typstProblems(rawLines, { cwd: compileCwd, root: compileRoot, sourceDir })
          .map(({ source: _source, ...problem }) => problem);
        done({
          ok: false,
          problems,
          error: problems[0]?.message || rawLines.filter(Boolean).slice(-1)[0] || 'Typst failed to compile.',
        });
      });

      child.stdin.on('error', () => { /* child may exit early on syntax error or ENOENT */ });
      if (useStdin) {
        child.stdin.end(text, 'utf8');
      } else {
        child.stdin.end();
      }
    });
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (inFlight.get(projectId) === controller) inFlight.delete(projectId);
    if (overlay) {
      if (waitForExit) {
        let exitTimer: NodeJS.Timeout | undefined;
        await Promise.race([
          waitForExit,
          new Promise<void>(resolve => { exitTimer = setTimeout(resolve, EXIT_WAIT_MS); exitTimer.unref?.(); }),
        ]);
        clearTimeout(exitTimer);
      }
      await fs.promises.rm(overlay, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined);
    }
  }
  } catch (error) {
    if (task) {
      const message = error instanceof Error ? error.message : String(error);
      const report = buildErrorReport({ operation: 'Compilation failed', error, message, root: options.root, file: main, step: 'Compile' });
      options.taskCenter?.fail(task.id, report.message, undefined, { paths: [options.root], report });
    }
    throw error;
  }
}
