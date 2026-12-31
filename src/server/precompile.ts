import type { Changes } from './changes.ts';
import type { HtmlReading } from './html-reading.ts';
import type { Manuscripts } from './manuscript.ts';

export type PrecompileMode = 'pdf' | 'changes' | 'html' | 'html-changes';
const MODES = new Set<PrecompileMode>(['pdf', 'changes', 'html', 'html-changes']);

interface Pending {
  projectId: string;
  reason: string;
  due: number;
}

interface Active {
  projectId: string;
  stop: AbortController;
  done: Promise<boolean>;
}

export interface PrecompilerOptions {
  changes: Changes;
  htmlReading: HtmlReading;
  manuscripts: Manuscripts;
  /** Settings switch: background precompilation, on by default. */
  enabled?: () => boolean;
  project?: (projectId: string) => { root: string; document?: string } | undefined;
  document?: (projectId: string) => Promise<string | undefined>;
  /** Quiet time after an edit before background work begins. */
  idleMs?: number;
  /** Delay before checking again when a user job is using the paper. */
  probeMs?: number;
  now?: () => number;
}

const wait = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  if (signal.aborted) { resolve(); return; }
  const timer = setTimeout(done, ms);
  function done() {
    clearTimeout(timer);
    signal.removeEventListener('abort', done);
    resolve();
  }
  signal.addEventListener('abort', done, { once: true });
});
/**
 * Background precompilation after source edits, annotation edits or a mode
 * change: prepare what the current mode shows, then the PDF comparison, then
 * HTML reading/comparison. One background step at a time, always yielding to
 * user-triggered compiles. Source fingerprints decide staleness in the
 * services themselves, so unchanged sources are never compiled again.
 */
export class Precompiler {
  private readonly pending = new Map<string, Pending>();
  private readonly modes = new Map<string, PrecompileMode>();
  private readonly trees = new Map<string, string>();
  private readonly completed = new Map<string, string>();
  private readonly documents = new Map<string, string>();
  private timer?: NodeJS.Timeout;
  private active?: Active;
  private stopped = false;
  private readonly idleMs: number;
  private readonly probeMs: number;

  constructor(private readonly options: PrecompilerOptions) {
    this.idleMs = options.idleMs ?? 1500;
    this.probeMs = options.probeMs ?? 500;
  }

  get enabled(): boolean {
    return this.options.enabled?.() !== false;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /** The review page reports which view is on screen, so that view is prepared first. */
  setMode(projectId: string, mode: string): PrecompileMode | undefined {
    if (!MODES.has(mode as PrecompileMode)) return undefined;
    const next = mode as PrecompileMode;
    if (this.modes.get(projectId) === next) return next;
    this.modes.set(projectId, next);
    this.completed.delete(projectId);
    this.notify(projectId, 'mode');
    return next;
  }

  modeOf(projectId: string): PrecompileMode {
    return this.modes.get(projectId) ?? 'pdf';
  }

  /** A source edit, annotation edit or other project change; waits for idle. */
  notify(projectId: string, reason = 'edit'): void {
    if (this.stopped || !this.enabled) return;
    if (!this.projectInfo(projectId)) { this.pending.delete(projectId); this.arm(); return; }
    if (this.active?.projectId === projectId && (reason === 'source' || reason === 'mode' || reason === 'compile')) {
      this.completed.delete(projectId);
      this.active.stop.abort();
    }
    const due = this.now() + this.idleMs;
    this.pending.set(projectId, { projectId, reason, due });
    this.arm();
  }

  /** The manuscript route reports its current tree; a changed tree is an edit. */
  observe(projectId: string, tree: string | undefined, _status: string | undefined, document?: string): void {
    if (document) this.documents.set(projectId, document);
    if (!tree) return;
    const previous = this.trees.get(projectId);
    if (tree !== previous) {
      this.trees.set(projectId, tree);
      this.completed.delete(projectId);
      if (previous !== undefined && this.active?.projectId === projectId) this.active.stop.abort();
      this.notify(projectId, previous === undefined ? 'open' : 'source');
      return;
    }
    // A cancelled or failed background run never marked this tree complete;
    // the next route poll retries it instead of assuming it is still cached.
    if (this.completed.get(projectId) === tree || this.pending.has(projectId)) return;
    if (this.active?.projectId === projectId && !this.active.stop.signal.aborted) return;
    this.notify(projectId, 'retry');
  }

  /** A user-triggered action (manual compile, source save) preempts background work. */
  interrupt(projectId: string, clearPending = true): void {
    if (clearPending) this.pending.delete(projectId);
    if (this.active?.projectId === projectId) {
      this.completed.delete(projectId);
      this.active.stop.abort();
    }
    this.arm();
  }

  setEnabled(on: boolean): void {
    if (on) {
      this.stopped = false;
      for (const projectId of new Set([...this.modes.keys(), ...this.trees.keys()])) this.notify(projectId, 'open');
      return;
    }
    this.pending.clear();
    this.active?.stop.abort();
    this.arm();
  }

  stop(): void {
    this.stopped = true;
    this.pending.clear();
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    this.active?.stop.abort();
  }

  private projectInfo(projectId: string) {
    try {
      const project = this.options.project?.(projectId);
      if (!project) return undefined;
      return project;
    } catch {
      return undefined;
    }
  }

  private requeue(projectId: string, reason = 'yield'): void {
    if (this.stopped || !this.enabled) return;
    const due = this.now() + this.probeMs;
    const previous = this.pending.get(projectId);
    this.pending.set(projectId, { projectId, reason, due: previous ? Math.min(previous.due, due) : due });
    this.arm();
  }

  private arm(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    if (this.active || this.stopped || !this.enabled || !this.pending.size) return;
    const due = Math.min(...[...this.pending.values()].map(entry => entry.due));
    this.timer = setTimeout(() => { this.timer = undefined; void this.tick(); }, Math.max(0, due - this.now()));
    this.timer.unref?.();
  }

  private async tick(): Promise<void> {
    if (this.active || this.stopped || !this.enabled) return;
    const now = this.now();
    const due = [...this.pending.values()].filter(entry => entry.due <= now).sort((a, b) => a.due - b.due);
    if (!due.length) { this.arm(); return; }
    const entry = due[0];
    const info = this.projectInfo(entry.projectId);
    if (!info) { this.pending.delete(entry.projectId); this.arm(); return; }
    if (this.userBusy(entry.projectId)) {
      entry.due = now + this.probeMs;
      this.arm();
      return;
    }
    this.pending.delete(entry.projectId);
    const stop = new AbortController();
    const tree = this.trees.get(entry.projectId) ?? '';
    const active: Active = { projectId: entry.projectId, stop, done: Promise.resolve(false) };
    this.active = active;
    active.done = this.runProject(entry.projectId, stop.signal)
      .then(done => {
        if (done && !stop.signal.aborted) this.completed.set(entry.projectId, tree);
        else this.completed.delete(entry.projectId);
        return done;
      })
      .catch(() => { this.completed.delete(entry.projectId); return false; })
      .finally(() => {
        if (this.active === active) this.active = undefined;
        this.arm();
      });
  }

  private userBusy(projectId: string): boolean {
    return this.options.manuscripts.busyForProject(projectId)
      || this.options.changes.busyForProject(projectId)
      || this.options.htmlReading.busyForProject(projectId);
  }

  private async runProject(projectId: string, signal: AbortSignal): Promise<boolean> {
    const info = this.projectInfo(projectId);
    if (!info) return false;
    const root = info.root;
    const mode = this.modeOf(projectId);
    const yieldIfBusy = () => {
      if (signal.aborted) return true;
      if (this.userBusy(projectId)) { this.requeue(projectId); return true; }
      return false;
    };
    const ensurePdf = async () => {
      if (signal.aborted) return false;
      try { await this.options.manuscripts.refresh(projectId, root, { background: true }); } catch { /* reported by the manuscript view */ }
      while (!signal.aborted && this.options.manuscripts.busyForProject(projectId)) {
        await wait(200, signal);
      }
      return !signal.aborted;
    };
    const ensureComparison = async () => {
      if (signal.aborted) return false;
      if (yieldIfBusy()) return false;
      const result = await this.options.changes.prepare(projectId, root, { background: true, signal });
      if (signal.aborted || result.state === 'cancelled') return false;
      if (result.state === 'building' || result.state === 'idle') { this.requeue(projectId); return false; }
      return true;
    };
    const ensureHtml = async () => {
      if (signal.aborted) return false;
      if (yieldIfBusy()) return false;
      let document = this.documents.get(projectId) ?? info.document;
      if (!document) try { document = await this.options.document?.(projectId); } catch { document = undefined; }
      if (!document) return true;
      const result = await this.options.htmlReading.prepare(projectId, root, document, { background: true, signal });
      if (signal.aborted || result.status === 'cancelled') return false;
      if (result.status === 'building') { this.requeue(projectId); return false; }
      return true;
    };
    const ensureSource = async () => {
      if (signal.aborted) return false;
      try { await this.options.changes.sourceState(projectId, root); } catch { /* source-only view reports its own errors */ }
      return !signal.aborted;
    };
    // Every mode keeps the plain PDF warm for the mobile/LAN open path;
    // comparison builds use a different cache key and do not produce it.
    if (mode === 'pdf') {
      if (!await ensurePdf()) return false;
      if (!await ensureComparison()) return false;
      if (!await ensureHtml()) return false;
      return await ensureSource();
    } else if (mode === 'html') {
      if (!await ensureHtml()) return false;
      if (!await ensurePdf()) return false;
      if (!await ensureComparison()) return false;
      return await ensureSource();
    } else if (mode === 'changes') {
      if (!await ensurePdf()) return false;
      if (!await ensureComparison()) return false;
      if (!await ensureHtml()) return false;
      return await ensureSource();
    } else {
      if (!await ensureHtml()) return false;
      if (!await ensurePdf()) return false;
      if (!await ensureSource()) return false;
      return await ensureComparison();
    }
  }
}
