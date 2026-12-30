import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DATA, ENGINE } from './paths.ts';
import { mergeInProgress, workingTree } from './manuscript.ts';
import { buildErrorReport } from '../../engine/src/core/error-report.ts';
import type { ErrorReport } from '../shared.ts';
import type { TaskCenter } from './task-center.ts';
import { ignorePattern } from '../commit.ts';
import { checker, confirmations, engine as referenceEngine } from './references.ts';

// The manuscript's uncommitted changes as a PDF comparison: the last commit
// against the working tree, rendered by the review engine like a task's round
// and shown in its viewer. Each change can be staged or unstaged in the real
// index, or reverted on disk; a revert can be undone. A commit then takes what
// is staged, so one set of edits can become several commits.

type Op = ['equal' | 'replace' | 'insert' | 'delete', number, number, number, number];
export interface Unit { id: string; file: string; status: 'added' | 'deleted' | 'modified'; kind: string; whole_file: boolean; ops: Op[]; text_ops?: Op[]; old_start: number; old_end: number; new_start: number; new_end: number; old_text: string; new_text: string; truncated: boolean }
type Decision = 'pending' | 'accepted' | 'rejected' | 'commented';
export type ChangeAction = 'stage' | 'unstage' | 'revert';
interface Round { number: number; before: string; after: string; key: string; units: Unit[]; folder: string; warnings: string[]; decisions: Record<string, Decision>; pdf?: string; markdown?: { file: string; before: string; after: string }; baselineErrors?: string[]; revisedErrors?: string[] }
interface Job { key: string; phase: 'build' | 'render'; status: 'running' | 'failed'; created: number; error?: string; details?: string[]; log?: string; report?: ErrorReport; background?: boolean; taskId?: string; stop?: AbortController; done?: Promise<void> }
interface Recovery { key: string; attempts: number; next: number }
interface Snapshot { before: string | null; after: string }
interface Entry { mode: string; sha: string }
interface Revert { id: string; files: { path: string; disk: Buffer | null; diskMode: number | null; written: Buffer | null; index: Entry | null; indexAfter: Entry | null }[]; signatures: string[]; unitIds: string[] }
interface Comparison { rounds: Round[]; job: Job | null; next: number; settingsVersion: number; undo: Revert | null; reverted: Set<string>; recovery?: Recovery; snapshot?: { at: number; value: Promise<Snapshot> }; current?: { key: string; units: Unit[] }; staged?: { key: string; value: Set<string> }; viewed?: number }

const conflict = (message: string) => Object.assign(new Error(message), { statusCode: 409 });

async function engine() {
  const load = (file: string) => import(pathToFileURL(path.join(ENGINE, file)).href);
  const [{ Builder, BuildError, buildDate, reprioritize }, { Repo }, { loadProject, isFigure }, { diffUnits, diffUnitsAsync, revertUnits, withUnits, splitLines, textOf, MAX_DIFF_FILE_BYTES }, { opcodes }, { textEdits }, { render, renderKey, more, sourceComparison, reprioritizeRenders }, { Cancelled }] = await Promise.all(
    ['src/core/build.ts', 'src/core/git.ts', 'src/core/config.ts', 'src/core/changes.ts', 'src/core/diff.ts', 'src/core/text-edits.ts', 'src/core/publish.ts', 'src/core/process.ts'].map(load));
  return { Builder, BuildError, buildDate, reprioritize, Repo, loadProject, isFigure, diffUnits, diffUnitsAsync, revertUnits, withUnits, splitLines, textOf, MAX_DIFF_FILE_BYTES, opcodes, textEdits, render, renderKey, more, sourceComparison, reprioritizeRenders, Cancelled } as {
    buildDate: () => { SOURCE_DATE_EPOCH: string; FORCE_SOURCE_DATE?: string };
    Builder: any; BuildError: any; Repo: any; loadProject: (root: string, overrides?: unknown, document?: string) => any; isFigure: (project: any, file: string) => boolean;
    diffUnits: (repo: any, before: string, after: string, isFigure: (file: string) => boolean) => Unit[];
    diffUnitsAsync: (repo: any, before: string, after: string, isFigure: (file: string) => boolean) => Promise<Unit[]>;
    revertUnits: (old: Buffer | null, next: Buffer | null, units: Unit[]) => Buffer | null;
    withUnits: (repo: any, before: string, after: string, units: Unit[]) => string;
    splitLines: (text: string) => string[]; textOf: (data: Buffer | null) => string | null; MAX_DIFF_FILE_BYTES: number;
    opcodes: (a: string[], b: string[]) => Op[];
    textEdits: (a: string, b: string) => Op[];
    render: (output: string, request: unknown, variant?: (units: Unit[]) => Promise<unknown>, priority?: () => 'background' | 'normal' | 'foreground', signal?: AbortSignal) => Promise<void>;
    renderKey: (request: unknown) => string;
    more: (output: string, unit: string) => Promise<unknown[]>;
    sourceComparison: (units: Unit[]) => unknown;
    reprioritize: () => void;
    reprioritizeRenders: () => void;
    Cancelled: new (message?: string) => Error;
  };
}

// A change is the same change in a later comparison when it replaces the same
// committed lines with the same text; reverting another change leaves both.
export const signature = (unit: Unit) => createHash('sha256').update(JSON.stringify([unit.file, unit.status, unit.old_start, unit.old_end, unit.old_text, unit.new_text, unit.text_ops?.map(op => [op[1], op[2]])])).digest('hex').slice(0, 24);

// Where a change sits in the committed file and in the working file, as line ranges.
const headRange = (unit: Unit): [number, number] => [unit.ops[0][1], unit.ops[unit.ops.length - 1][2]];
const workRange = (unit: Unit): [number, number] => [unit.ops[0][3], unit.ops[unit.ops.length - 1][4]];
// Two line ranges meet when they overlap, or when one is empty and sits inside or at the edge of the other.
const meets = ([a, b]: [number, number], [c, d]: [number, number]) => a === b || c === d ? a <= d && c <= b : a < d && c < b;

// The index's lines with one change's working-tree lines staged: every
// difference between the index and the working file inside the change.
export function stageLines(index: string[], work: string[], range: [number, number], opcodes: (a: string[], b: string[]) => Op[]) {
  const result = [...index];
  for (const [tag, i, j, x, y] of opcodes(index, work).reverse()) if (tag !== 'equal' && meets([x, y], range)) result.splice(i, j - i, ...work.slice(x, y));
  return result;
}
// The index's lines with one change unstaged: the committed lines back in its place.
export function unstageLines(head: string[], index: string[], range: [number, number], opcodes: (a: string[], b: string[]) => Op[]) {
  const result = [...index];
  for (const [tag, i, j, x, y] of opcodes(head, index).reverse()) if (tag !== 'equal' && meets([i, j], range)) result.splice(x, y - x, ...head.slice(i, j));
  return result;
}
// A change is staged when the index already has the working tree's text there.
export const stagedLines = (index: string[], work: string[], range: [number, number], opcodes: (a: string[], b: string[]) => Op[]) =>
  !opcodes(index, work).some(([tag, , , x, y]) => tag !== 'equal' && meets([x, y], range));

// A path's index entry, if it has one.
function indexEntry(repo: any, file: string): Entry | null {
  const [mode, sha] = repo.text(['ls-files', '-s', '-z', '--', file]).split(/\s+/);
  return sha ? { mode, sha } : null;
}
const same = (a: Buffer | null, b: Buffer | null) => a === null || b === null ? a === b : a.equals(b);
/** Lets the event loop answer other requests between two files' comparisons. */
const yieldToLoop = () => new Promise<void>(resolve => setImmediate(resolve));
const readBytes = (file: string) => { try { return fs.readFileSync(file); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; } };
function restoreDisk(root: string, file: Revert['files'][number]) {
  const absolute = path.join(root, file.path);
  if (file.disk === null) { fs.rmSync(absolute, { force: true }); return; }
  const current = fs.lstatSync(absolute, { throwIfNoEntry: false });
  const sameContent = current?.isFile() && same(readBytes(absolute), file.disk);
  if (!sameContent) {
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, file.disk, file.diskMode !== null && process.platform !== 'win32' ? { mode: file.diskMode } : undefined);
  }
  if (file.diskMode !== null && process.platform !== 'win32') {
    const after = sameContent ? current : fs.lstatSync(absolute, { throwIfNoEntry: false });
    if (after?.isFile() && (after.mode & 0o777) !== file.diskMode) fs.chmodSync(absolute, file.diskMode);
  }
}
function restoreIndex(repo: any, file: Revert['files'][number], checkIndex: boolean) {
  const now = indexEntry(repo, file.path);
  if (!checkIndex || (now?.sha === file.indexAfter?.sha && now?.mode === file.indexAfter?.mode)) {
    if (file.index) repo.run(['update-index', '--add', '--cacheinfo', `${file.index.mode},${file.index.sha},${file.path}`]);
    else if (now) repo.run(['update-index', '--force-remove', '--', file.path]);
  }
}

export class Changes {
  private contexts = new Map<string, { projectId: string; changes: Changes }>();
  /** The same comparison service, with an explicit compilation document. */
  forDocument(projectId: string, document?: string): Changes {
    if (document === undefined) return this;
    const key = createHash('sha256').update(JSON.stringify([projectId, document])).digest('hex');
    let context = this.contexts.get(key);
    if (!context) {
      const changes = new Changes(path.join(this.dir, 'documents', key), document);
      changes.indirectChanges = () => this.indirectChanges();
      changes.taskCenter = this.taskCenter;
      this.contexts.set(key, context = { projectId, changes });
    }
    return context.changes;
  }
  private comparisons = new Map<string, Comparison>();
  get busyForUpdate(): boolean { return [...this.contexts.values()].some(({ changes }) => changes.busyForUpdate) || [...this.comparisons.values()].some(comparison => comparison.job?.status === 'running'); }
  busyForProject(id: string): boolean { return this.comparisons.get(id)?.job?.status === 'running' || [...this.contexts.values()].some(context => context.projectId === id && context.changes.busyForProject(id)); }
  forgetProject(id: string) { this.comparisons.delete(id); for (const [key, context] of this.contexts) if (context.projectId === id) this.contexts.delete(key); }
  buildSettingsChanged(id: string) { for (const context of this.contexts.values()) if (context.projectId === id) context.changes.buildSettingsChanged(id); const comparison = this.comparisons.get(id); if (comparison) comparison.settingsVersion++; }
  // Whether the comparison lists each change's effects elsewhere (Settings).
  indirectChanges: () => boolean = () => false;
  taskCenter?: TaskCenter;
  constructor(private dir = path.join(DATA, 'changes'), private document?: string) { fs.rmSync(dir, { recursive: true, force: true }); }

  private comparison(projectId: string) {
    let comparison = this.comparisons.get(projectId);
    if (!comparison) this.comparisons.set(projectId, comparison = { rounds: [], job: null, next: 1, settingsVersion: 0, undo: null, reverted: new Set() });
    return comparison;
  }

  // The last commit's tree and the working tree, read at most once a second.
  private snapshot(projectId: string, root: string, fresh = false): Promise<Snapshot> {
    const comparison = this.comparison(projectId);
    if (!fresh && comparison.snapshot && Date.now() - comparison.snapshot.at < 1000) return comparison.snapshot.value;
    const value = (async () => {
      const { Repo } = await engine(), repo = new Repo(root);
      const [head, after] = await Promise.all([repo.textAsync(['rev-parse', '--verify', '--quiet', 'HEAD^{tree}'], { check: false }), workingTree(root)]);
      return { before: head || null, after };
    })();
    comparison.snapshot = { at: Date.now(), value };
    value.catch(() => { if (comparison.snapshot?.value === value) comparison.snapshot = undefined; });
    return value;
  }

  // The changes between the two trees, leaving out untracked build output,
  // which the Git panel offers to ignore.
  private async units(projectId: string, root: string, snapshot: Snapshot) {
    const comparison = this.comparison(projectId), key = `${snapshot.before}:${snapshot.after}:${comparison.settingsVersion}`;
    if (comparison.current?.key === key) return comparison.current.units;
    const { Repo, loadProject, isFigure, diffUnitsAsync } = await engine(), project = loadProject(root, undefined, this.document);
    const units = (await diffUnitsAsync(new Repo(root), snapshot.before!, snapshot.after, file => isFigure(project, file))).filter(unit => !(unit.status === 'added' && ignorePattern(unit.file)));
    comparison.current = { key, units };
    return units;
  }

  // Which of the current changes are staged, read from the index. A file's
  // index-to-working-tree comparison answers for every change in that file,
  // so it is made once per file rather than once per change: a document with
  // hundreds of edits would otherwise re-diff its whole source per edit and
  // hold the server for seconds. The result is kept until the index, the
  // trees or the changes themselves move.
  private async staged(projectId: string, root: string, snapshot: Snapshot, units: Unit[]) {
    const comparison = this.comparison(projectId);
    const { Repo, splitLines, textOf, opcodes, textEdits, MAX_DIFF_FILE_BYTES } = await engine(), repo = new Repo(root);
    const files = [...new Set(units.map(unit => unit.file))];
    const [workInfo, indexInfo] = await Promise.all([repo.blobInfoAsync(snapshot.after, files), repo.blobInfoAsync('', files)]);
    const key = createHash('sha256').update(JSON.stringify([snapshot.before, snapshot.after,
      files.map(file => [file, indexInfo[file]?.oid ?? null, workInfo[file]?.oid ?? null]), units.map(unit => unit.id)])).digest('hex');
    if (comparison.staged?.key === key) return comparison.staged.value;
    // Whole-file changes compare blob ids; only text changes need contents,
    // read in bounded batches so oversized files are never loaded.
    const textFiles = [...new Set(units.filter(unit => !unit.whole_file).map(unit => unit.file))];
    const [work, index] = await Promise.all([
      repo.blobsWithinAsync(snapshot.after, textFiles, MAX_DIFF_FILE_BYTES),
      repo.blobsWithinAsync('', textFiles, MAX_DIFF_FILE_BYTES),
    ]);
    const indexData = (file: string) => index[file]?.data ?? null, workData = (file: string) => work[file]?.data ?? null;
    const staged = new Set<string>(), compared = new Map<string, { lines?: Op[]; text?: Op[] }>();
    const indexText = (file: string) => textOf(indexData(file)) ?? '', workText = (file: string) => textOf(workData(file)) ?? '';
    let comparing: string | null = null;
    for (const unit of units) {
      // Reading the working tree of a long file is synchronous; let other
      // requests through between one file and the next.
      if (unit.file !== comparing) { comparing = unit.file; await yieldToLoop(); }
      let entry = compared.get(unit.file);
      if (!entry) compared.set(unit.file, entry = {});
      const ready = unit.whole_file ? (indexInfo[unit.file]?.oid ?? null) === (workInfo[unit.file]?.oid ?? null)
        : unit.text_ops ? !(entry.text ??= textEdits(indexText(unit.file), workText(unit.file))).some(op => unit.text_ops!.some(([, , , x, y]) => meets([op[3], op[4]], [x, y])))
        : indexData(unit.file) !== null && !(entry.lines ??= opcodes(splitLines(indexText(unit.file)), splitLines(workText(unit.file))))
            .some(([tag, , , x, y]) => tag !== 'equal' && meets([x, y], workRange(unit)));
      if (ready) staged.add(unit.id);
    }
    comparison.staged = { key, value: staged };
    return staged;
  }

  // Compile both trees once the working tree, the last commit or the choice
  // of indirect changes changes, and render their comparison. The previous
  // comparison stays readable meanwhile.
  private schedule(projectId: string, root: string, snapshot: Snapshot, options: { background?: boolean; signal?: AbortSignal } = {}) {
    const indirect = this.indirectChanges(), comparison = this.comparison(projectId), latest = comparison.rounds.at(-1), key = `${snapshot.before}:${snapshot.after}:${indirect}:${comparison.settingsVersion}`;
    // A cached round whose PDF disappeared (for example after build-cache
    // cleanup or an interrupted compile) rebuilds in place; retry a failed
    // recovery a few times with a gap so a transient lock can clear.
    const pdfMissing = Boolean(latest?.pdf && !fs.existsSync(latest.pdf)),
      recovery = comparison.recovery?.key === key ? comparison.recovery : undefined,
      canRecover = pdfMissing && comparison.job?.status !== 'running' &&
        (comparison.job?.key !== key || ((recovery?.attempts ?? 0) < 3 && Date.now() >= (recovery?.next ?? 0)));
    if (!snapshot.before || (latest?.key === key && !pdfMissing) || comparison.job?.status === 'running' || (comparison.job?.key === key && !canRecover)) return;
    if (pdfMissing) comparison.recovery = { key, attempts: (recovery?.attempts ?? 0) + 1, next: Date.now() + 10_000 };
    const job: Job = { key, phase: 'build', status: 'running', created: Date.now(), background: Boolean(options.background), stop: new AbortController() };
    comparison.job = job;
    let resolveDone!: () => void;
    job.done = new Promise<void>(resolve => { resolveDone = resolve; });
    const task = this.taskCenter?.begin({
      projectId,
      document: this.document || 'comparison',
      type: 'compare',
      status: 'running',
      stage: 'preparing',
      startedAt: job.created,
      ...(job.background ? { background: true } : {}),
    });
    if (task) job.taskId = task.id;
    if (job.taskId && job.background) this.taskCenter?.log(job.taskId, 'info', 'Background precompilation of the PDF comparison.');
    if (options.signal) {
      const abort = () => job.stop?.abort();
      if (options.signal.aborted) abort();
      else if (job.background) options.signal.addEventListener('abort', abort, { once: true });
    }
    let folder = '', project: any;
    void (async () => {
      const { Builder, BuildError, buildDate, Repo, loadProject, withUnits, render, renderKey, sourceComparison, Cancelled } = await engine();
      project = loadProject(root, undefined, this.document);
      if (job.taskId) this.taskCenter?.update(job.taskId, { document: project.main });
      const repo = new Repo(root), number = comparison.next++;
      const units = await this.units(projectId, root, snapshot);
      folder = path.join(this.dir, projectId, String(number));
      let warnings: string[] = [], pdf: string | undefined, markdown: Round['markdown'], baselineErrors: string[] | undefined, revisedErrors: string[] | undefined;
      fs.rmSync(folder, { recursive: true, force: true }); fs.mkdirSync(folder, { recursive: true });
      const priority = () => Date.now() - (comparison.viewed ?? 0) < 15_000 ? 'foreground' as const : job.background ? 'background' as const : 'normal' as const;
      const updateTask = (patch: Parameters<TaskCenter['update']>[1]) => { if (job.taskId) this.taskCenter?.update(job.taskId, patch); };
      const logTask = (message: string) => { if (job.taskId) this.taskCenter?.log(job.taskId, 'info', message); };
      if (project.format === 'markdown') {
        if (job.taskId) this.taskCenter?.update(job.taskId, { document: project.main });
        markdown = {
          file: project.main,
          before: repo.blob(snapshot.before!, project.main)?.toString('utf8') ?? '',
          after: repo.blob(snapshot.after, project.main)?.toString('utf8') ?? '',
        };
        fs.writeFileSync(path.join(folder, 'round.json'), JSON.stringify(units.length ? sourceComparison(units) : { units: {}, sections: [], loose: [] }));
      } else if (units.length) {
        // Pin one date across both sides and indirect builds so \today cannot create a change.
        const builder = new Builder(project, repo), date = buildDate();
        // Untracked sources the baseline needs to compile are not in HEAD yet.
        const baseline = await repo.headWithUntrackedAsync([project.source_dir], (file: string) => !ignorePattern(file));
        const build = async (tree: string, what: string, label: string) => {
          let lastState = '', lastPass = -1, lastStep = '';
          const watchers = {
            signal: job.stop?.signal,
            priority,
            onState: (state: 'queued' | 'running') => {
              updateTask({ status: state === 'queued' ? 'queued' : 'running', stage: state === 'queued' ? 'queued' : 'compiling' });
              if (lastState !== state) {
                lastState = state;
                logTask(state === 'queued' ? `Waiting for an available compiler slot (${label}).` : `Compiler slot acquired (${label}).`);
              }
            },
            progress: (progress: { step: 'tex' | 'bibliography' | 'pdf'; pass: number; pages: number; total: number | null }) => {
              const stage = progress.step === 'tex' ? 'tex' : progress.step === 'bibliography' ? 'bibliography' : 'pdf';
              updateTask({ status: 'running', stage, progress });
              if (lastStep !== progress.step || (stage === 'tex' && lastPass !== progress.pass)) {
                lastStep = progress.step; lastPass = progress.pass;
                logTask(stage === 'tex' ? `TeX pass ${progress.pass} (${label}).` : `Stage: ${stage === 'bibliography' ? 'bibliography' : 'PDF output'} (${label}).`);
              }
            },
          };
          try { return await builder.build(tree, ['full'], null, { date, ...watchers }); }
          catch (error) { throw error instanceof BuildError ? Object.assign(new Error(what), { details: (error as any).details, log: (error as any).log }) : error; }
        };
        // The two versions compile at once; a failure is reported once both settle.
        const builds = [build(baseline, 'The last commit could not be compiled.', 'last commit'), build(snapshot.after, 'The working tree could not be compiled.', 'working tree')];
        await Promise.allSettled(builds);
        const old = await builds[0], next = await builds[1];
        if (job.stop?.signal.aborted) throw new Cancelled();
        job.phase = 'render';
        updateTask({ status: 'running', stage: 'rendering' });
        logTask('PDFs are ready; rendering the comparison.');
        const request = { main: project.main, source_dir: project.source_dir, figures: project.figures, old, new: next, units, indirect };
        const renderFolder = path.join(project.state, 'cache', 'renders', (renderKey as (value: unknown) => string)(request));
        const rendered = () => fs.existsSync(path.join(renderFolder, 'round.json'));
        if (rendered()) {
          fs.cpSync(renderFolder, folder, { recursive: true });
          logTask('Reused the prepared comparison render.');
        } else {
          // With indirect changes tracked, the engine compiles the commit with
          // some of the changes when it must tell which of them changes the PDF
          // elsewhere, such as a macro's uses.
          await render(folder, request,
            indirect ? (subset: Unit[]) => builder.build(withUnits(repo, baseline, snapshot.after, subset), ['full'], null, { date, priority, signal: job.stop?.signal }) : undefined,
            priority, job.stop?.signal);
          try {
            const cacheRoot = path.dirname(renderFolder);
            fs.mkdirSync(cacheRoot, { recursive: true });
            const staging = renderFolder + '.pending-' + randomUUID();
            fs.cpSync(folder, staging, { recursive: true });
            try { fs.renameSync(staging, renderFolder); }
            catch { fs.rmSync(staging, { recursive: true, force: true }); }
            this.pruneRenderCache(cacheRoot);
          } catch { /* A render that cannot be cached still shows this round. */ }
        }
        warnings = next.warnings.filter((warning: string) => !old.warnings.includes(warning));
        baselineErrors = old.errors;
        revisedErrors = next.errors;
        pdf = next.pdf;
      } else fs.writeFileSync(path.join(folder, 'round.json'), JSON.stringify({ units: {}, sections: [], loose: [] }));
      comparison.rounds.push({ number, before: snapshot.before!, after: snapshot.after, key, units, folder, warnings, decisions: {}, pdf, markdown, baselineErrors, revisedErrors });
      comparison.recovery = undefined;
      // The viewer may still show the round before; older ones go.
      for (const old of comparison.rounds.splice(0, Math.max(0, comparison.rounds.length - 3))) fs.rmSync(old.folder, { recursive: true, force: true });
      if (comparison.job === job) comparison.job = null;
      if (job.taskId) this.taskCenter?.succeed(job.taskId, 'PDF comparison ready.');
    })().catch(error => {
      if (job.stop?.signal.aborted || (error as any)?.constructor?.name === 'Cancelled' || (error as any)?.message === 'No longer needed.') {
        if (comparison.job === job) comparison.job = null;
        if (folder) fs.rmSync(folder, { recursive: true, force: true });
        if (job.taskId) this.taskCenter?.cancel(job.taskId, 'Background precompilation cancelled.');
        return;
      }
      const detail = error as { message?: string; details?: string[]; log?: string };
      let logExcerpt: string | undefined;
      if (detail.log) try { logExcerpt = fs.readFileSync(detail.log, 'utf8').slice(-4000); } catch { /* the log may be gone */ }
      const report = buildErrorReport({
        operation: 'PDF comparison failed',
        error,
        message: detail.message || 'The comparison could not be built.',
        details: detail.details,
        logExcerpt,
        root,
        file: project?.main || this.document,
        step: 'PDF comparison',
      });
      Object.assign(job, { status: 'failed', error: report.message.replace(/\{file\}/g, report.file || 'the source file'), details: detail.details || [], ...(detail.log ? { log: detail.log } : {}), report });
      if (this.taskCenter) {
        if (!job.taskId) {
          const task = this.taskCenter.begin({
            projectId,
            document: project?.main || this.document || 'comparison',
            type: 'compare',
            status: 'running',
            stage: job.phase === 'render' ? 'rendering' : 'compiling',
            startedAt: job.created,
            ...(job.background ? { background: true } : {}),
          });
          job.taskId = task.id;
        }
        this.taskCenter.fail(job.taskId, report.message, report.details ? [report.details] : detail.details, { paths: [root], report });
      }
    }).finally(() => resolveDone());
  }

  private pruneRenderCache(cacheRoot: string) {
    try {
      const entries = fs.readdirSync(cacheRoot, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
        .map(entry => ({ name: entry.name, at: fs.statSync(path.join(cacheRoot, entry.name)).mtimeMs }))
        .sort((a, b) => b.at - a.at);
      for (const entry of entries.slice(16)) fs.rmSync(path.join(cacheRoot, entry.name), { recursive: true, force: true });
    } catch { /* Pruning is best-effort. */ }
  }

  // Prepares the current comparison in the background, waiting until this
  // exact snapshot is rendered or has failed. A cancelled background job is
  // not a failure and leaves no failed round behind.
  async prepare(projectId: string, root: string, options: { background?: boolean; signal?: AbortSignal } = {}) {
    const comparison = this.comparison(projectId), background = options.background ?? true;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (options.signal?.aborted) return { state: 'cancelled' as const };
      const snapshot = await this.snapshot(projectId, root, true);
      if (!snapshot.before) return { state: 'no_commits' as const };
      const indirect = this.indirectChanges();
      const key = `${snapshot.before}:${snapshot.after}:${indirect}:${comparison.settingsVersion}`;
      const ready = () => comparison.rounds.find(round => round.key === key && (!round.pdf || fs.existsSync(round.pdf)));
      const current = ready();
      if (current) return { state: 'ready' as const, round: current.number };
      if (comparison.job?.status === 'failed' && comparison.job.key === key) return { state: 'failed' as const };
      this.schedule(projectId, root, snapshot, { background, signal: options.signal });
      const job = comparison.job;
      if (!job) {
        const settled = ready();
        return settled ? { state: 'ready' as const, round: settled.number } : { state: 'idle' as const };
      }
      let cleanup = () => {};
      const stopped = new Promise<'stopped'>(resolve => {
        if (options.signal?.aborted) { resolve('stopped'); return; }
        const abort = () => resolve('stopped');
        options.signal?.addEventListener('abort', abort, { once: true });
        cleanup = () => options.signal?.removeEventListener('abort', abort);
      });
      await Promise.race([job.done ?? Promise.resolve(), stopped]);
      cleanup();
      if (options.signal?.aborted) return { state: 'cancelled' as const };
      const round = ready();
      if (round) return { state: 'ready' as const, round: round.number };
      if (comparison.job?.status === 'failed' && comparison.job.key === key) return { state: 'failed' as const };
      if (comparison.job?.status !== 'running') return { state: 'idle' as const };
    }
    return { state: 'building' as const };
  }

  // Retry a failed comparison for the current snapshot (task center Retry).
  async retry(projectId: string, root: string, csrf: string, document?: string) {
    const target = document !== undefined ? this.forDocument(projectId, document) : this;
    const comparison = target.comparison(projectId);
    if (comparison.job?.status === 'failed') comparison.job = null;
    return target.state(projectId, root, csrf);
  }

  // What the viewer polls, in the review engine's page state shape: the
  // latest comparison, and for the round it shows, which changes are staged
  // (accepted), unstaged (pending), reverted (rejected) or edited since.
  async state(projectId: string, root: string, csrf: string, number?: number) {
    const comparison = this.comparison(projectId), snapshot = await this.snapshot(projectId, root);
    comparison.viewed = Date.now();
    void engine().then(({ reprioritize, reprioritizeRenders }) => { reprioritize(); reprioritizeRenders(); }).catch(() => undefined);
    this.schedule(projectId, root, snapshot);
    const latest = comparison.rounds.at(-1) ?? null, round = comparison.rounds.find(item => item.number === number) ?? latest;
    let decisionLock: string | null = mergeInProgress(root) ? 'Finish or abort the merge in the Git panel before staging or reverting changes.' : null;
    if (round && snapshot.before && round.before === snapshot.before) {
      const units = await this.units(projectId, root, snapshot), staged = await this.staged(projectId, root, snapshot, units);
      const current = new Map(units.map(unit => [signature(unit), unit]));
      round.decisions = Object.fromEntries(round.units.map(unit => {
        const key = signature(unit), found = current.get(key);
        return [unit.id, found ? (staged.has(found.id) ? 'accepted' : 'pending') : comparison.reverted.has(key) ? 'rejected' : 'commented'];
      }));
    } else if (round) decisionLock ??= 'The last commit changed. The comparison is being updated.';
    const job = comparison.job, decisions = round?.decisions ?? {}, values = Object.values(decisions);
    const building = job?.status === 'running' && job.key !== latest?.key;
    const noCommitsMessage = 'This repository has no commits yet. Commit once to compare later changes in the PDF.';
    const noCommitsReport = !snapshot.before ? buildErrorReport({ operation: 'PDF comparison failed', message: noCommitsMessage, next: 'Commit your changes once, then open Changes again.', root }) : undefined;
    const undo = comparison.undo && round ? round.units.filter(unit => comparison.undo!.signatures.includes(signature(unit))).map(unit => unit.id) : [];
    return {
      csrf, task: 'changes', title: 'Uncommitted changes', closed: false, decisionLock, commentLock: null,
      state: !snapshot.before ? 'build_failed' : building || (!latest && job?.status !== 'failed') ? 'building' : job?.status === 'failed' ? 'build_failed' : values.includes('pending') ? 'reviewing' : 'done',
      latest: latest?.number ?? null, round: round?.number ?? null, revision: round?.after ?? null,
      decisions, comments: {},
      undo: comparison.undo ? { id: comparison.undo.id, kind: 'reject', changes: undo } : null,
      job: !snapshot.before ? { id: 'changes', status: 'failed', phase: 'build', created: 0, ahead: 0, error: 'This repository has no commits yet. Commit once to compare later changes in the PDF.', report: noCommitsReport }
        : job ? { id: job.key, status: job.status === 'running' ? 'running' : 'failed', phase: job.phase, created: job.created, ahead: 0, ...(job.error ? { error: job.error, details: job.details, log: job.log, report: job.report } : {}) } : null,
    };
  }

  private async describeSnapshotForCli(projectId: string, root: string, snapshot: Snapshot) {
    const comparison = this.comparison(projectId);
    const { Repo } = await engine();
    const repo = new Repo(root);
    const headCommit = (await repo.textAsync(['rev-parse', '--verify', '--quiet', 'HEAD'], { check: false })).trim() || null;
    const units = snapshot.before ? await this.units(projectId, root, snapshot) : [];
    const dirtyFiles = [...new Set(units.map(unit => unit.file))];
    const merging = mergeInProgress(root);
    const indirect = this.indirectChanges();
    const targetKey = `${snapshot.before}:${snapshot.after}:${indirect}:${comparison.settingsVersion}`;
    const matchingRound = comparison.rounds.find(item => item.key === targetKey) ?? null;
    const latest = comparison.rounds.at(-1) ?? null;
    const job = comparison.job;
    const state = !snapshot.before
      ? 'no_commits'
      : matchingRound
        ? 'ready'
        : job?.status === 'running' && job.key === targetKey
          ? 'building'
          : job?.status === 'failed' && job.key === targetKey
            ? 'build_failed'
            : 'stale';
    return {
      scope: 'head-to-working-tree' as const,
      base: { kind: 'HEAD' as const, commit: headCommit },
      beforeTree: snapshot.before,
      afterTree: snapshot.after,
      dirty: dirtyFiles.length > 0,
      dirtyFiles,
      mergeInProgress: merging,
      state,
      round: matchingRound?.number ?? null,
      latestRound: latest?.number ?? null,
      unitCount: units.length,
      units: units.slice(0, 60).map(u => ({ id: u.id, file: u.file, status: u.status, kind: u.kind, oldLines: [u.old_start, u.old_end], newLines: [u.new_start, u.new_end] })),
      truncatedUnits: units.length > 60,
      warnings: matchingRound?.warnings ?? [],
      ...(job?.status === 'failed' && job.key === targetKey ? { error: job.error || 'The comparison could not be built.', errorDetails: job.details ?? [] } : {}),
    };
  }

  /**
   * Read-only CLI status of HEAD-to-working-tree comparison.
   * Always takes a fresh snapshot (bypassing the 1s cache) without triggering a build.
   */
  async statusForCli(projectId: string, root: string, document?: string) {
    const target = document !== undefined ? this.forDocument(projectId, document) : this;
    const snapshot = await target.snapshot(projectId, root, true);
    return target.describeSnapshotForCli(projectId, root, snapshot);
  }

  /**
   * Forces a fresh snapshot and schedules a HEAD-to-working-tree comparison build.
   * When wait=true, waits strictly until the round matching that exact snapshot
   * finishes and reports status for that exact snapshot (never drifting or timing out silently).
   */
  async buildForCli(projectId: string, root: string, wait = false, document?: string) {
    const target = document !== undefined ? this.forDocument(projectId, document) : this;
    const comparison = target.comparison(projectId);
    const snapshot = await target.snapshot(projectId, root, true);
    if (!snapshot.before) return target.describeSnapshotForCli(projectId, root, snapshot);
    const indirect = target.indirectChanges();
    const targetKey = `${snapshot.before}:${snapshot.after}:${indirect}:${comparison.settingsVersion}`;
    target.schedule(projectId, root, snapshot);
    if (wait) {
      const deadline = Date.now() + 170_000;
      let settled = false;
      while (Date.now() < deadline) {
        const matched = comparison.rounds.find(item => item.key === targetKey);
        if (matched) { settled = true; break; }
        const job = comparison.job;
        if (!job) {
          target.schedule(projectId, root, snapshot);
        } else if (job.status === 'failed' && job.key === targetKey) {
          settled = true;
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 150));
      }
      if (!settled) {
        throw Object.assign(new Error('Comparison build timed out before finishing the requested snapshot.'), { code: 'BUILD_TIMEOUT', statusCode: 504 });
      }
    }
    return target.describeSnapshotForCli(projectId, root, snapshot);
  }

  // The current changes and their decisions, without compiling either
  // version: the HTML reading view shows and decides them from source
  // alone, so it never waits on the PDF comparison build.
  async sourceState(projectId: string, root: string) {
    const comparison = this.comparison(projectId), snapshot = await this.snapshot(projectId, root, true);
    const decisionLock = mergeInProgress(root) ? 'Finish or abort the merge in the Git panel before staging or reverting changes.'
      : !snapshot.before ? 'This repository has no commits yet. Commit once to compare later changes.' : null;
    if (!snapshot.before) return { decisionLock, units: [], undo: null };
    const units = await this.units(projectId, root, snapshot), staged = await this.staged(projectId, root, snapshot, units);
    return {
      decisionLock,
      units: units.map(unit => ({
        id: unit.id, signature: signature(unit), file: unit.file, status: unit.status, kind: unit.kind,
        wholeFile: unit.whole_file, oldLines: [unit.old_start, unit.old_end], lines: [unit.new_start, unit.new_end],
        before: unit.old_text, after: unit.new_text, truncated: unit.truncated,
        decision: staged.has(unit.id) ? 'accepted' : 'pending',
      })),
      undo: comparison.undo ? { id: comparison.undo.id, changes: comparison.undo.unitIds } : null,
    };
  }

  detail(projectId: string, number: number) {
    const round = this.comparison(projectId).rounds.find(item => item.number === number);
    if (!round) throw Object.assign(new Error('This comparison is out of date. Refresh the page.'), { statusCode: 404 });
    const render = this.rendered(round);
    return {
      task: 'changes', round: round.number, before: round.before, after: round.after,
      units: round.units.map(unit => ({ ...unit, ...render.units[unit.id] })), sections: render.sections, loose: render.loose,
      warnings: round.warnings, files: `/review/${projectId}/changes/files/${round.number}/`,
      ...(round.baselineErrors?.length ? { baselineErrors: round.baselineErrors } : {}),
      ...(round.revisedErrors?.length ? { revisedErrors: round.revisedErrors } : {}),
      // The working tree compiles in full, so its PDF shows the whole paper.
      ...(round.pdf ? { pdf: `/review/${projectId}/changes/pdf/${round.number}` } : {}),
      ...(round.markdown ? { markdown: round.markdown } : {}),
      ...(render.references ? { references: render.references } : {}),
      ...(render.pageColumns?.length ? { pageColumns: render.pageColumns } : {}),
    };
  }
  private rendered(round: Round): { units: Record<string, object>; sections: unknown[]; loose: unknown[]; references?: unknown; pageColumns?: unknown[] } {
    try { return JSON.parse(fs.readFileSync(path.join(round.folder, 'round.json'), 'utf8')); } catch { return { units: {}, sections: [], loose: [] }; } // An empty comparison has no render.
  }

  // Online checks of the bibliography entries the uncommitted changes add or
  // modify, as for a task's round; check asks for lookups to start.
  async references(projectId: string, root: string, number: number, check: boolean, retry: boolean) {
    const inputs = await this.entryInputs(projectId, number);
    return { ...(await checker()).lookup(inputs, check, retry), confirmed: (await confirmations(root)).of(inputs) };
  }
  // The author checked an entry by hand, or takes that back.
  async confirmReference(projectId: string, root: string, number: number, id: string, on: boolean) {
    const inputs = await this.entryInputs(projectId, number), input = inputs.find(item => item.id === id);
    if (!input) throw Object.assign(new Error('This entry is no longer among the changes. Refresh the page.'), { statusCode: 404 });
    (await confirmations(root)).set(input, on);
    return this.references(projectId, root, number, false, false);
  }
  private async entryInputs(projectId: string, number: number) {
    const round = this.comparison(projectId).rounds.find(item => item.number === number);
    if (!round) throw Object.assign(new Error('This comparison is out of date. Refresh the page.'), { statusCode: 404 });
    return (await referenceEngine()).checkInputs(this.rendered(round).references);
  }

  // The places a change alters away from its own lines, past those the
  // comparison rendered, rendered into its folder when first asked for.
  async effects(projectId: string, number: number, unit: string) {
    const round = this.comparison(projectId).rounds.find(item => item.number === number);
    if (!round || !/^c\d+$/.test(unit)) throw Object.assign(new Error('This comparison is out of date. Refresh the page.'), { statusCode: 404 });
    const { more } = await engine();
    return { places: await more(round.folder, unit) };
  }

  pdf(projectId: string, number: number) {
    const file = this.comparison(projectId).rounds.find(item => item.number === number)?.pdf;
    if (!file || !fs.existsSync(file)) throw Object.assign(new Error('This comparison is out of date. Refresh the page.'), { statusCode: 404 });
    return file;
  }

  file(projectId: string, number: number, name: string) {
    const round = this.comparison(projectId).rounds.find(item => item.number === number);
    const file = round && /^[\w.-]+\.(svg|png)$/.test(name) ? path.join(round.folder, name) : '';
    if (!file || !fs.existsSync(file)) throw Object.assign(new Error('No such file.'), { statusCode: 404 });
    return file;
  }

  // The chosen changes of a round the viewer shows, found again among the
  // changes on disk now. Each must still be there exactly as shown.
  private async chosen(projectId: string, root: string, number: number, ids: string[]) {
    const comparison = this.comparison(projectId), round = comparison.rounds.find(item => item.number === number);
    if (!round) throw conflict('This comparison is out of date. Wait for it to update.');
    const snapshot = await this.snapshot(projectId, root, true);
    if (round.before !== snapshot.before) throw conflict('The last commit changed. Wait for the comparison to update.');
    if (mergeInProgress(root)) throw conflict('Finish or abort the merge in the Git panel before staging or reverting changes.');
    const current = new Map((await this.units(projectId, root, snapshot)).map(unit => [signature(unit), unit]));
    const units = ids.map(id => {
      const shown = round.units.find(unit => unit.id === id);
      const found = shown && current.get(signature(shown));
      if (!found) throw conflict(shown ? `${shown.file} changed since this comparison. Wait for it to update.` : 'Select a change from this comparison.');
      return found;
    });
    if (!units.length) throw new Error('Select at least one change.');
    return { comparison, snapshot, units };
  }

  // Stage or unstage writes the index only; revert writes the files too, and
  // keeps what it replaced for undo.
  async act(
    projectId: string,
    root: string,
    csrf: string,
    action: ChangeAction,
    number: number,
    ids: string[],
    onApplied?: (applied: { base: string; signatures: string[]; revertId?: string }) => void,
  ) {
    const { comparison, snapshot, units } = number === 0
      ? await this.chosenSource(projectId, root, ids)
      : await this.chosen(projectId, root, number, ids);
    const { Repo, splitLines, textOf, opcodes, textEdits, revertUnits, MAX_DIFF_FILE_BYTES } = await engine(), repo = new Repo(root);
    const files = [...new Set(units.map(unit => unit.file))];
    const whole = (file: string) => units.some(unit => unit.file === file && unit.whole_file);
    // Whole-file changes use Git's own add/reset/checkout, so their content
    // never needs to be loaded; only partial text changes read byte buffers.
    const partial = files.filter(file => !whole(file));
    const blobs = (rev: string) => Object.fromEntries(partial.length
      ? Object.entries(repo.blobsWithin(rev, partial, MAX_DIFF_FILE_BYTES)).map(([file, item]: [string, any]) => [file, item.data])
      : []);
    const head = blobs(snapshot.before!), work = blobs(snapshot.after), index = blobs('');
    const [headInfo, workInfo] = [repo.blobInfo(snapshot.before!, files), repo.blobInfo(snapshot.after, files)];
    const changedOnDisk = (file: string, disk: Buffer | null) => whole(file)
      ? (workInfo[file]?.oid ?? null) !== (disk === null ? null : repo.hashObjectId(disk))
      : !same(disk, work[file]);
    const lines = (data: Buffer | null) => splitLines(textOf(data) ?? '');
    const entry = (file: string) => indexEntry(repo, file);
    const writeIndex = (file: string, text: string[]) => {
      const mode = entry(file)?.mode || repo.mode(snapshot.before, file) || '100644';
      repo.run(['update-index', '--add', '--cacheinfo', `${mode},${repo.hashObject(Buffer.from(text.join('')))},${file}`]);
    };
    const unstage = (file: string, part: Unit[]) => {
      if (part.some(unit => unit.whole_file)) { repo.run(['reset', '-q', 'HEAD', '--', file]); return; }
      if (index[file] === null) return;
      let next = lines(index[file]);
      for (const unit of part) {
        if (unit.text_ops) {
          const source = textOf(head[file]) ?? ''; let text = next.join('');
          for (const [, i, j, x, y] of textEdits(source, text).reverse())
            if (unit.text_ops.some(u => meets([i, j], [u[1], u[2]]))) text = text.slice(0, x) + source.slice(i, j) + text.slice(y);
          next = [text];
        } else next = unstageLines(lines(head[file]), next, headRange(unit), opcodes);
      }
      if (next.join('') !== lines(index[file]).join('')) writeIndex(file, next);
    };
    const revert: Revert = { id: randomUUID(), files: [], signatures: units.map(signature), unitIds: units.map(unit => unit.id) };
    if (action === 'revert') {
      // Validate and compute every file's revert before mutating disk or the index.
      const planned = files.map(file => {
        const part = units.filter(unit => unit.file === file), fileWhole = part.some(unit => unit.whole_file);
        const absolute = path.join(root, file);
        const stat = fs.lstatSync(absolute, { throwIfNoEntry: false });
        if (stat && !stat.isFile()) throw new Error(`${file} is not a regular file, so it cannot be reverted here.`);
        const headMode = headInfo[file] === null ? null : repo.mode(snapshot.before, file);
        if (headMode && headMode !== '100644' && headMode !== '100755') throw new Error(`${file} is not a regular file, so it cannot be reverted here.`);
        const disk = readBytes(absolute);
        if (changedOnDisk(file, disk)) throw conflict(`${file} changed on disk since this comparison. Wait for it to update.`);
        const next = headInfo[file] !== null && !fileWhole ? revertUnits(head[file], work[file], part) : null;
        if (headInfo[file] !== null && !fileWhole && next === null) throw conflict(`${file} changed on disk since this comparison. Wait for it to update.`);
        return { file, part, whole: fileWhole, absolute, next };
      });
      const applied: Revert['files'] = [];
      try {
        for (const item of planned) {
          // Re-check right before mutating each file so a concurrent edit
          // during an earlier file's revert is detected and never overwritten.
          const stat = fs.lstatSync(item.absolute, { throwIfNoEntry: false });
          if (stat && !stat.isFile()) throw new Error(`${item.file} is not a regular file, so it cannot be reverted here.`);
          const disk = readBytes(item.absolute);
          if (changedOnDisk(item.file, disk)) throw conflict(`${item.file} changed on disk since this comparison. Wait for it to update.`);
          const record: Revert['files'][number] = {
            path: item.file,
            disk,
            diskMode: stat ? stat.mode & 0o777 : null,
            written: null,
            index: entry(item.file),
            indexAfter: null,
          };
          applied.push(record);
          if (headInfo[item.file] === null) { repo.run(['rm', '--cached', '-q', '--ignore-unmatch', '--', item.file]); fs.rmSync(item.absolute, { force: true }); }
          else if (item.whole) repo.run(['checkout', 'HEAD', '--', item.file]);
          else { fs.writeFileSync(item.absolute, item.next!); unstage(item.file, item.part); }
          record.written = readBytes(item.absolute);
          record.indexAfter = entry(item.file);
        }
      } catch (error) {
        comparison.snapshot = undefined;
        for (const record of applied.reverse()) {
          try { restoreDisk(root, record); } catch { /* Best-effort rollback of already-mutated files. */ }
          try { restoreIndex(repo, record, false); } catch { /* Best-effort rollback of already-mutated index entries. */ }
        }
        throw error;
      }
      revert.files.push(...applied);
    } else {
      for (const file of files) {
        const part = units.filter(unit => unit.file === file), whole = part.some(unit => unit.whole_file);
        if (action === 'stage') {
          if (whole) repo.run(['add', '-A', '--', file]);
          else {
            let next = index[file] === null ? lines(head[file]) : lines(index[file]);
            for (const unit of part) {
              if (unit.text_ops) {
                const target = textOf(work[file]) ?? ''; let text = next.join('');
                for (const [, i, j, x, y] of textEdits(text, target).reverse())
                  if (unit.text_ops.some(u => meets([x, y], [u[3], u[4]]))) text = text.slice(0, i) + target.slice(x, y) + text.slice(j);
                next = [text];
              } else next = stageLines(next, lines(work[file]), workRange(unit), opcodes);
            }
            writeIndex(file, next);
          }
        } else unstage(file, part);
      }
    }
    if (action === 'revert') { comparison.undo = revert; revert.signatures.forEach(key => comparison.reverted.add(key)); }
    onApplied?.({ base: snapshot.before || 'root', signatures: revert.signatures, ...(action === 'revert' ? { revertId: revert.id } : {}) });
    comparison.snapshot = undefined;
    return number === 0 ? this.sourceState(projectId, root) : this.state(projectId, root, csrf, number);
  }

  // The chosen changes for a source-only decision: each id must still be
  // among the current changes with the exact signature the view showed.
  private async chosenSource(projectId: string, root: string, ids: string[]) {
    const comparison = this.comparison(projectId);
    const snapshot = await this.snapshot(projectId, root, true);
    if (!snapshot.before) throw conflict('This repository has no commits yet. Commit once to compare later changes.');
    if (mergeInProgress(root)) throw conflict('Finish or abort the merge in the Git panel before staging or reverting changes.');
    const current = await this.units(projectId, root, snapshot);
    const units = ids.map(entry => {
      const at = entry.indexOf(':'), id = at < 0 ? entry : entry.slice(0, at), sig = at < 0 ? undefined : entry.slice(at + 1);
      const found = current.find(unit => unit.id === id && signature(unit) === sig);
      if (!found) throw conflict('A change changed since it was shown. Wait for it to update.');
      return found;
    });
    if (!units.length) throw new Error('Select at least one change.');
    return { comparison, snapshot, units };
  }

  // Undo puts back what the last revert replaced, unless a file changed since.
  async undo(projectId: string, root: string, csrf: string, id: string, source = false) {
    const comparison = this.comparison(projectId), revert = comparison.undo;
    if (!revert || revert.id !== id) throw conflict('There is no revert to undo.');
    const { Repo } = await engine(), repo = new Repo(root);
    for (const file of revert.files) {
      const absolute = path.join(root, file.path);
      const stat = fs.lstatSync(absolute, { throwIfNoEntry: false });
      if ((stat && !stat.isFile()) || !same(readBytes(absolute), file.written)) throw conflict(`${file.path} changed after the revert, so it was not restored.`);
    }
    for (const file of revert.files) {
      restoreDisk(root, file);
      restoreIndex(repo, file, true);
    }
    comparison.undo = null;
    revert.signatures.forEach(key => comparison.reverted.delete(key));
    comparison.snapshot = undefined;
    if (source) {
      const state = await this.sourceState(projectId, root);
      return { ...state, restored: state.units.filter(card => revert.signatures.includes(card.signature)).map(card => card.id) };
    }
    const latest = comparison.rounds.at(-1);
    return { ...(await this.state(projectId, root, csrf)), restored: latest ? latest.units.filter(unit => revert.signatures.includes(signature(unit))).map(unit => unit.id) : [] };
  }
}
