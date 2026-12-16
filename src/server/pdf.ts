import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ENGINE } from './paths.ts';
import { taskRoute } from './review.ts';

type Connect = (root: string) => Promise<{ get<T>(route: string): Promise<T> }>;

type Priority = 'foreground' | 'normal' | 'background';
const RANK: Record<Priority, number> = { background: 0, normal: 1, foreground: 2 };

// The complete PDF of one version of a paper, for the review's full paper. A
// round may compile only the changed chapters; this compiles them all, once.
// It can start before anyone asks, as soon as a round's new version exists;
// whoever then waits for it has it compile first and sees each TeX pass.
interface Paper {
  priority: Priority;
  following: boolean;
  // A real reader pinned this build so superseding speculation cannot abort it.
  pinned: boolean;
  // Active speculative callers holding interest in this build; it aborts only
  // once unpinned and every speculative caller has released it.
  speculators: Set<symbol>;
  // Cancels a purely speculative build when nobody still needs it.
  stop: AbortController | null;
  // Attaches `onPass` to the queued/running engine build once its key is known.
  followPass: (() => void) | null;
  engineKey: string | null;
  onPass: (preview: { pass: number; pdf: string }) => void;
  // The passes shown so far, by number, while the PDF compiled.
  passes: Map<number, string>;
  pdf: string | null;
  key: string | null;
  errors?: string[];
  failure: Error | null;
  done: Promise<void>;
  changed: Set<() => void>;
}
const papers = new Map<string, Paper>();
// The same revision can be published with different engines, source roots,
// or fixed dates, and compile another root document of the repository. Each
// round's build keeps its PDF and passes independent, and comparison-only
// past-error recovery builds stay separate from strict builds.
const paperKey = (root: string, revision: string, buildKey?: string, document?: string, pastErrors = false) =>
  JSON.stringify(pastErrors ? [root, revision, buildKey, document, 'pastErrors'] : [root, revision, buildKey, document]);
// Compiled papers are remembered for the passes they showed, a few at a time.
const REMEMBERED = 32;
// Speculative builds that failed to compile are suppressed until recovery:
// deterministic BuildErrors stay suppressed for that exact round key until a
// foreground build or adoption succeeds; transient errors back off briefly.
const speculativeFailures = new Map<string, number>();
const REMEMBERED_FAILURES = 64;
const TRANSIENT_FAILURE_MS = 30_000;
const defaultOwner = {};
// Per server/owner and (project root, task, side), the one speculative build in
// flight and a monotonic generation counter so late metadata fetches cannot
// supersede newer navigation within the same task, while distinct tasks in the
// same paper never cancel each other.
const activeSpeculations = new WeakMap<object, Map<string, { key: string; stop: AbortController }>>();
const ownerGenerations = new WeakMap<object, Map<string, number>>();
const closedOwners = new WeakSet<object>();
let nextGeneration = 1;
const speculationSlot = (root: string, task: string | undefined, side: 'before' | 'after') =>
  JSON.stringify([root, task ?? '', side]);
const ownerSpeculations = (owner: object) => {
  let slots = activeSpeculations.get(owner);
  if (!slots) activeSpeculations.set(owner, (slots = new Map()));
  return slots;
};
const generationMap = (owner: object) => {
  let map = ownerGenerations.get(owner);
  if (!map) ownerGenerations.set(owner, (map = new Map()));
  return map;
};
const reserveGeneration = (owner: object, slot: string) => {
  const map = generationMap(owner), next = nextGeneration++;
  map.delete(slot);
  map.set(slot, next);
  return next;
};
const releaseGeneration = (owner: object, slot: string, expected: number) => {
  const map = ownerGenerations.get(owner);
  if (!map || map.get(slot) !== expected) return;
  map.delete(slot);
  if (map.size === 0) ownerGenerations.delete(owner);
};
const currentGeneration = (owner: object, slot: string) => ownerGenerations.get(owner)?.get(slot) ?? 0;
const isSlotSpeculationActive = (owner: object, slot: string) =>
  Boolean(ownerGenerations.get(owner)?.has(slot) || activeSpeculations.get(owner)?.has(slot));

/** Reserves speculation generations before an async round-detail read so an
 *  out-of-order response cannot cancel a newer navigation's speculation.
 *  With `ifIdle`, skips only sides that already have a pending reservation or
 *  active build so navigating one side does not discard warm-up of the other. */
export function reserveRoundSpeculation(root: string, sides: readonly ('before' | 'after')[] = ['before'], owner: object = defaultOwner, task?: string, ifIdle = false) {
  const generations = new Map<'before' | 'after', number>();
  for (const side of sides) {
    if (generations.has(side)) continue;
    const slot = speculationSlot(root, task, side);
    if (ifIdle && isSlotSpeculationActive(owner, slot)) continue;
    generations.set(side, reserveGeneration(owner, slot));
  }
  return generations;
}

/** Releases completed reservation tokens once their async metadata fetch has
 *  handed off to `speculateRoundPapers` or failed, avoiding stale retention
 *  while preserving superseded checks against globally monotonic tokens. */
export function releaseRoundSpeculation(root: string, generations: ReadonlyMap<'before' | 'after', number>, owner: object = defaultOwner, task?: string) {
  for (const [side, expected] of generations) {
    releaseGeneration(owner, speculationSlot(root, task, side), expected);
  }
}

export type SpeculativePriority = 'warmup' | 'publish' | 'navigation';
const SPECULATIVE_RANK: Record<SpeculativePriority, number> = { warmup: 0, publish: 1, navigation: 2 };
const SPECULATIVE_ORDER: readonly SpeculativePriority[] = ['navigation', 'publish', 'warmup'];
const resolveSpeculativePriority = (options?: SpeculateRoundOptions): SpeculativePriority =>
  options?.priority ?? (options?.urgent ? 'navigation' : 'publish');

// Shared speculative executions keyed by paperKey so multiple owners (or rapid
// A -> B -> A navigation) share one ref-counted lifecycle and one semaphore slot.
interface SharedSpeculation {
  stop: AbortController;
  signals: Map<AbortSignal, SpeculativePriority>;
  done: Promise<void>;
  outcome: 'done' | 'transient_failed' | 'aborted';
  setPriority?: (priority: SpeculativePriority) => void;
}
const speculativeByKey = new Map<string, SharedSpeculation>();

function effectiveSpeculativePriority(shared: SharedSpeculation): SpeculativePriority {
  let best: SpeculativePriority = 'warmup';
  for (const p of shared.signals.values()) {
    if (SPECULATIVE_RANK[p] > SPECULATIVE_RANK[best]) best = p;
  }
  return best;
}

function attachSharedSignal(shared: SharedSpeculation, signal: AbortSignal, priority: SpeculativePriority) {
  const existing = shared.signals.get(signal);
  if (!existing || SPECULATIVE_RANK[priority] > SPECULATIVE_RANK[existing]) {
    shared.signals.set(signal, priority);
    shared.setPriority?.(effectiveSpeculativePriority(shared));
  }
  if (existing) return;
  const release = () => {
    if (!shared.signals.delete(signal)) return;
    if (shared.signals.size === 0) shared.stop.abort();
    else shared.setPriority?.(effectiveSpeculativePriority(shared));
  };
  if (signal.aborted) release();
  else signal.addEventListener('abort', release, { once: true });
  void shared.done.finally(() => {
    signal.removeEventListener('abort', release);
    shared.signals.delete(signal);
  });
}

// Platforms without POSIX SIGSTOP preemption (Windows) cannot pause a running
// background TeX process to lend its slot to foreground work. Cap concurrent
// speculative compilations to 1 there so at least one TeX pool slot stays free
// for interactive manuscript and review builds.
const DEFAULT_SPECULATIVE_CONCURRENCY = process.platform === 'win32' ? 1 : 2;
let speculativeConcurrency = DEFAULT_SPECULATIVE_CONCURRENCY;
let runningSpeculations = 0;
interface SpeculativeWaiter {
  grant: (release: () => void) => void;
}
const speculativeQueues: Record<SpeculativePriority, SpeculativeWaiter[]> = {
  navigation: [],
  publish: [],
  warmup: [],
};

/** Overrides the concurrent speculative build cap (pass undefined to reset). */
export function setSpeculativeConcurrency(limit?: number) {
  speculativeConcurrency = limit === undefined ? DEFAULT_SPECULATIVE_CONCURRENCY : Math.max(1, Math.floor(limit));
  drainSpeculativeWaiters();
}

function makeSlotRelease() {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    runningSpeculations = Math.max(0, runningSpeculations - 1);
    drainSpeculativeWaiters();
  };
}

function drainSpeculativeWaiters() {
  while (runningSpeculations < speculativeConcurrency) {
    let next: SpeculativeWaiter | undefined;
    for (const tier of SPECULATIVE_ORDER) {
      next = speculativeQueues[tier].shift();
      if (next) break;
    }
    if (!next) break;
    runningSpeculations++;
    next.grant(makeSlotRelease());
  }
}

async function acquireSpeculativeSlot(
  signal: AbortSignal,
  priority: SpeculativePriority = 'publish',
  onWaiter?: (setPriority: ((next: SpeculativePriority) => void) | undefined) => void,
): Promise<(() => void) | null> {
  if (signal.aborted) return null;
  if (runningSpeculations < speculativeConcurrency) {
    runningSpeculations++;
    return makeSlotRelease();
  }
  return new Promise<(() => void) | null>(resolve => {
    let settled = false;
    let currentTier: SpeculativePriority = priority;
    const waiter: SpeculativeWaiter = {
      grant: release => {
        if (settled) { release(); return; }
        settled = true;
        onWaiter?.(undefined);
        signal.removeEventListener('abort', onAbort);
        resolve(release);
      },
    };
    const remove = () => {
      const q = speculativeQueues[currentTier];
      const idx = q.indexOf(waiter);
      if (idx >= 0) q.splice(idx, 1);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      onWaiter?.(undefined);
      remove();
      resolve(null);
    };
    speculativeQueues[currentTier].push(waiter);
    onWaiter?.(nextTier => {
      if (settled || nextTier === currentTier) return;
      const from = speculativeQueues[currentTier];
      const idx = from.indexOf(waiter);
      if (idx >= 0) {
        from.splice(idx, 1);
        currentTier = nextTier;
        speculativeQueues[currentTier].push(waiter);
      }
    });
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

let engineBuildModule: Promise<typeof import('../../engine/src/core/build.ts')> | null = null;
const loadBuildModule = () => (engineBuildModule ??= import(pathToFileURL(path.join(ENGINE, 'src/core/build.ts')).href));

// A task compiles the root document it was started on (`document`).
async function builder(root: string, document?: string) {
  const [{ Builder }, { Repo }, { projectFor }] = await Promise.all([
    loadBuildModule(),
    import(pathToFileURL(path.join(ENGINE, 'src/core/git.ts')).href),
    import(pathToFileURL(path.join(ENGINE, 'src/core/config.ts')).href),
  ]);
  // A main file renamed since compiles as the current document, as the engine does.
  return new Builder(projectFor(root, document), new Repo(root));
}

const notFound = () => Object.assign(new Error('Review resource not found.'), { statusCode: 404 });
const changed = (paper: Paper) => { for (const notify of [...paper.changed]) notify(); };
export interface PaperBuild { key: string; pdf: string; errors?: string[] }
const resultOf = (paper: Paper): PaperBuild => ({ key: paper.key!, pdf: paper.pdf!, ...(paper.errors?.length ? { errors: paper.errors } : {}) });
const available = (paper: Paper) => paper.pdf ? fs.promises.access(paper.pdf).then(() => true, () => false) : Promise.resolve(false);

function trimPapers() {
  for (const old of papers.keys()) {
    if (papers.size <= REMEMBERED) break;
    if (papers.get(old)!.pdf) papers.delete(old);
  }
}

function rememberPaper(key: string, paper: Paper) {
  papers.delete(key);
  papers.set(key, paper);
  trimPapers();
}

function attachSpeculator(paper: Paper, signal: AbortSignal) {
  const token = Symbol();
  paper.speculators.add(token);
  const release = () => {
    if (!paper.speculators.delete(token)) return;
    if (!paper.pinned && paper.speculators.size === 0) paper.stop?.abort();
  };
  if (signal.aborted) release();
  else signal.addEventListener('abort', release, { once: true });
  void paper.done.finally(() => {
    signal.removeEventListener('abort', release);
    paper.speculators.delete(token);
  });
}

export interface PreparePaperOptions {
  /** Cancels this build if no un-signalled caller pins it and every speculative caller leaves. */
  signal?: AbortSignal;
  /** Called once the underlying build key is queued, to replace a prior speculation. */
  onKey?: (key: string) => void;
  /** Continue past recoverable errors for a comparison-only baseline PDF. */
  pastErrors?: boolean;
}

/** Starts compiling the complete PDF of `revision`, or has the build already
 *  under way run at `priority` and, with `follow`, show its passes. */
export function preparePaper(root: string, revision: string, priority: Priority = 'normal', follow = false, buildKey?: string, document?: string, options?: PreparePaperOptions): Paper {
  const pastErrors = Boolean(options?.pastErrors);
  const key = paperKey(root, revision, buildKey, document, pastErrors);
  let paper = papers.get(key);
  if (paper?.stop?.signal.aborted) {
    papers.delete(key);
    paper = undefined;
  }
  if (paper) {
    rememberPaper(key, paper);
    if (!options?.signal) paper.pinned = true;
    else if (!paper.pdf && !paper.failure) {
      attachSpeculator(paper, options.signal);
      if (options.onKey) options.onKey(paper.engineKey ?? '');
    }
    if (!paper.pdf && !paper.failure) {
      if (RANK[priority] > RANK[paper.priority]) {
        paper.priority = priority;
        void loadBuildModule().then(({ reprioritize }) => reprioritize()).catch(() => undefined);
      }
      if (follow && !paper.following) {
        paper.following = true;
        paper.followPass?.();
      }
    }
    return paper;
  }
  const stop = options?.signal ? new AbortController() : null;
  const created: Paper = {
    priority,
    following: follow,
    pinned: !options?.signal,
    speculators: new Set(),
    stop,
    followPass: null,
    engineKey: null,
    onPass: (preview: { pass: number; pdf: string }) => {
      if (created.pdf || created.passes.has(preview.pass)) return;
      created.passes.set(preview.pass, preview.pdf);
      changed(created);
    },
    passes: new Map(),
    pdf: null,
    key: null,
    failure: null,
    done: Promise.resolve(),
    changed: new Set(),
  };
  let signalDone!: () => void;
  created.done = new Promise<void>(resolve => { signalDone = resolve; });
  if (options?.signal && stop) attachSpeculator(created, options.signal);
  rememberPaper(key, created);
  void builder(root, document).then(b => b.build(revision, ['full'], null, {
    priority: () => created.priority,
    ...(stop ? { signal: stop.signal } : {}),
    ...(pastErrors ? { pastErrors: true } : {}),
    onKey: (engineKey: string) => {
      created.engineKey = engineKey;
      created.followPass = () => b.follow(engineKey, created.onPass);
      if (!follow && created.following) created.followPass();
      options?.onKey?.(engineKey);
    },
    ...(follow ? { pass: created.onPass } : {}),
  }) as Promise<PaperBuild>).then(
    result => {
      created.pdf = result.pdf;
      created.key = result.key;
      created.errors = result.errors;
      speculativeFailures.delete(key);
      trimPapers();
    },
    error => {
      created.failure = error instanceof Error ? error : new Error(String(error));
      // Record non-cancelled build failures (including foreground ones) so any
      // speculative request queued behind a concurrency cap does not immediately
      // retry a build that just failed.
      if (!stop?.signal.aborted && created.failure.name !== 'Cancelled' && created.failure.message !== 'No longer needed.')
        rememberFailure(key, created.failure);
      // A later request compiles it again.
      if (papers.get(key) === created) papers.delete(key);
    },
  ).finally(() => {
    signalDone();
    changed(created);
  });
  return created;
}

// Remember completed rounds; a pending or source-only round may be re-rendered
// after the TeX environment is repaired and is not cached across publications.
// Only the versions and builds: a round's detail also carries every change.
export interface RoundInfo {
  before: string;
  after: string;
  build?: { key: string; targets: string[] };
  builds?: string[];
  document?: string;
  rendering?: string;
  sourceOnly?: boolean;
  markdown?: boolean;
  baselineErrors?: boolean;
}
const roundBuildKey = (info: RoundInfo, side: 'before' | 'after') =>
  side === 'before' ? info.builds?.at(-2) ?? info.build?.key : info.build?.key;
const pastErrorsForSide = (info: RoundInfo, side: 'before' | 'after') =>
  side === 'before' && Boolean(info.baselineErrors);
const toRoundInfo = (detail: unknown): RoundInfo | null => {
  const { before, after, build, builds, document, rendering, sourceOnly, markdown, baselineErrors } = (detail ?? {}) as Partial<RoundInfo> & { markdown?: unknown; baselineErrors?: unknown };
  if (typeof before !== 'string' || typeof after !== 'string') return null;
  const hasBaselineErrors = baselineErrors === true || (Array.isArray(baselineErrors) && baselineErrors.length > 0);
  return {
    before, after, build, builds,
    ...(typeof document === 'string' ? { document } : {}),
    ...(typeof rendering === 'string' ? { rendering } : {}),
    ...(sourceOnly ? { sourceOnly: true } : {}),
    ...(markdown ? { markdown: true } : {}),
    ...(hasBaselineErrors ? { baselineErrors: true } : {}),
  };
};
const rounds = new Map<string, Promise<RoundInfo>>();
const roundCacheKey = (root: string, name: string, round: number) => JSON.stringify([root, name, round]);

/** Clears any cached round metadata (e.g. when a round is repaired in place
 *  while a follow-up is queued so later settled speculation fetches fresh info). */
export function invalidateRoundInfo(root: string, name: string, round: number) {
  rounds.delete(roundCacheKey(root, name, round));
}

/** Updates or clears cached round metadata from an authoritative round response.
 *  When `owner` and `generations` are supplied, stale out-of-order responses are
 *  ignored so they cannot overwrite or evict newer metadata for the same round. */
export function rememberRoundInfo(
  root: string,
  name: string,
  round: number,
  detail: unknown,
  owner?: object,
  generations?: ReadonlyMap<'before' | 'after', number>,
) {
  if (owner && generations) {
    for (const [side, expected] of generations) {
      if (currentGeneration(owner, speculationSlot(root, name, side)) !== expected) return;
    }
  }
  const key = roundCacheKey(root, name, round), info = toRoundInfo(detail);
  if (!info || info.rendering || info.sourceOnly) {
    rounds.delete(key);
    return;
  }
  rounds.delete(key);
  rounds.set(key, Promise.resolve(info));
  if (rounds.size > 256) rounds.delete(rounds.keys().next().value!);
}

function roundInfo(connect: Connect, root: string, name: string, round: number) {
  const key = roundCacheKey(root, name, round);
  let found = rounds.get(key);
  if (!found) {
    const request = connect(root)
      .then(client => client.get<RoundInfo>(`${taskRoute(name)}/rounds/${round}`))
      .then((detail): RoundInfo => {
        const info = toRoundInfo(detail);
        if (!info) throw notFound();
        if ((info.rendering || info.sourceOnly) && rounds.get(key) === request) rounds.delete(key);
        return info;
      });
    found = request;
    rounds.set(key, request);
    request.catch(() => { if (rounds.get(key) === request) rounds.delete(key); });
    if (rounds.size > 256) rounds.delete(rounds.keys().next().value!);
  }
  return found;
}

// The round's own PDF when it compiled only the changed chapters: their pages
// with the changes, exactly where its strips come from, at once.
async function chaptersBuild(root: string, info: RoundInfo): Promise<PaperBuild | null> {
  if (!info.build || !/^[0-9a-f]{32}$/.test(info.build.key) || JSON.stringify(info.build.targets) === '["full"]') return null;
  const { stateOf } = await import(pathToFileURL(path.join(ENGINE, 'src/core/git.ts')).href);
  try {
    const result = JSON.parse(await fs.promises.readFile(path.join(stateOf(root), 'cache/builds', info.build.key, 'result.json'), 'utf8')) as { pdf?: unknown; errors?: string[] };
    if (typeof result.pdf !== 'string') return null;
    await fs.promises.access(result.pdf);
    return { key: info.build.key, pdf: result.pdf, ...(result.errors?.length ? { errors: result.errors } : {}) };
  } catch { return null; }
}
const chaptersPdf = async (root: string, info: RoundInfo) => (await chaptersBuild(root, info))?.pdf ?? null;

// A round that compiled the whole paper published its complete PDF of both
// versions; a partial chapter round also compiled the full baseline seed
// (`builds[0]`), which matches `before` whenever no earlier round was accepted.
// Reuse those builds rather than compiling the same version again.
const adoptCandidate = (info: RoundInfo, side: 'before' | 'after') => {
  const full = JSON.stringify(info.build?.targets) === '["full"]';
  if (side === 'after') return full ? info.build?.key : undefined;
  if (full) return info.builds?.at(-2);
  return info.builds && info.builds.length >= 3 ? info.builds[0] : undefined;
};
const adopting = new Map<string, Promise<void>>();
function adopt(root: string, revision: string, info: RoundInfo, side: 'before' | 'after' = 'after') {
  const candidate = adoptCandidate(info, side);
  if (!candidate || !/^[0-9a-f]{32}$/.test(candidate)) return Promise.resolve();
  const key = paperKey(root, revision, roundBuildKey(info, side), info.document, pastErrorsForSide(info, side));
  const existing = papers.get(key);
  if (existing && !existing.stop?.signal.aborted) return Promise.resolve();
  let found = adopting.get(key);
  if (!found) {
    found = (async () => {
      const b = await builder(root, info.document);
      const [published, tree] = await Promise.all([b.completed(candidate), b.repo.treeIdAsync(revision, b.project.source_dir)]);
      // Only that very version: a round's build of another tree, such as an
      // empty round's baseline or a seed before accepted edits, is not this revision's PDF.
      if (!published || published.tree !== tree || JSON.stringify(published.targets) !== '["full"]') return;
      const current = papers.get(key);
      if (current && !current.stop?.signal.aborted) return;
      speculativeFailures.delete(key);
      rememberPaper(key, {
        priority: 'foreground',
        following: false,
        pinned: true,
        speculators: new Set(),
        stop: null,
        followPass: null,
        engineKey: published.key,
        onPass: () => undefined,
        passes: new Map(),
        pdf: published.pdf,
        key: published.key,
        errors: published.errors,
        failure: null,
        done: Promise.resolve(),
        changed: new Set(),
      });
    })().catch(() => undefined).finally(() => adopting.delete(key));
    adopting.set(key, found);
  }
  return found;
}

async function ready(root: string, revision: string, follow = false, priority: Priority = 'foreground', buildKey?: string, document?: string, pastErrors = false) {
  const key = paperKey(root, revision, buildKey, document, pastErrors);
  for (let attempt = 0; ; attempt++) {
    const paper = preparePaper(root, revision, priority, follow, buildKey, document, pastErrors ? { pastErrors: true } : undefined);
    await paper.done;
    if (paper.failure) throw paper.failure;
    // The build cache may have removed an old PDF meanwhile.
    if (await available(paper)) return resultOf(paper);
    if (attempt) throw notFound();
    if (papers.get(key) === paper) papers.delete(key);
  }
}

/** The complete PDF of a round's version, once it has compiled. */
async function fullPaperBuild(connect: Connect, root: string, name: string, round: number, side: 'before' | 'after') {
  const info = await roundInfo(connect, root, name, round);
  const buildKey = roundBuildKey(info, side), pastErrors = pastErrorsForSide(info, side);
  const key = paperKey(root, info[side], buildKey, info.document, pastErrors);
  const existing = papers.get(key);
  if (existing && !existing.stop?.signal.aborted) {
    existing.pinned = true;
  } else {
    await adopt(root, info[side], info, side);
  }
  return { ...await ready(root, info[side], false, 'foreground', buildKey, info.document, pastErrors), document: info.document };
}
export const fullPaperPdf = async (connect: Connect, root: string, name: string, round: number, side: 'before' | 'after') =>
  (await fullPaperBuild(connect, root, name, round, side)).pdf;

const isSpeculativelySuppressed = (key: string) => {
  const until = speculativeFailures.get(key);
  if (until === undefined) return false;
  if (until <= Date.now()) {
    speculativeFailures.delete(key);
    return false;
  }
  return true;
};

const isDeterministicBuildFailure = (error: Error & { transient?: boolean }) =>
  error.name === 'BuildError' && !error.transient;

const rememberFailure = (key: string, error: Error) => {
  const until = isDeterministicBuildFailure(error) ? Infinity : Date.now() + TRANSIENT_FAILURE_MS;
  speculativeFailures.delete(key);
  speculativeFailures.set(key, until);
  if (speculativeFailures.size > REMEMBERED_FAILURES) speculativeFailures.delete(speculativeFailures.keys().next().value!);
};

export interface SpeculateRoundOptions {
  /** Task name scoping supersession so parallel tasks in the same paper queue
   *  instead of cancelling each other. */
  task?: string;
  /** Scheduling tier: explicit round opens (`navigation`) jump ahead of fresh
   *  publications (`publish`), which in turn jump ahead of historical startup
   *  warm-up (`warmup`). */
  priority?: SpeculativePriority;
  /** Shorthand for `priority: 'navigation'`. */
  urgent?: boolean;
  /** Yield per-side to any existing navigation/publication reservation or
   *  active work for that slot (used by background startup/restore warm-up). */
  ifIdle?: boolean;
}

export type SpeculateRoundStatus = 'done' | 'busy' | 'pending' | 'failed';

/** Pre-compiles complete review PDFs in the background (e.g. `before` for
 *  side-by-side pages) so opening or toggling the view does not wait on TeX.
 *  A newer speculation for the same task and side replaces the earlier one,
 *  leaving other tasks' builds and any build pinned by an explicit reader or
 *  still wanted by another speculative caller untouched. */
export async function speculateRoundPapers(
  root: string,
  detail: unknown,
  sides: readonly ('before' | 'after')[] = ['before'],
  owner: object = defaultOwner,
  generations?: ReadonlyMap<'before' | 'after', number>,
  options?: SpeculateRoundOptions,
): Promise<{ yielded: boolean; failed: boolean }> {
  if (closedOwners.has(owner)) return { yielded: false, failed: false };
  const info = toRoundInfo(detail);
  if (!info || info.rendering || info.sourceOnly || info.markdown) return { yielded: false, failed: false };
  const rawTask = (detail as { task?: unknown } | null)?.task;
  const taskName = options?.task ?? (typeof rawTask === 'string' && rawTask ? rawTask : undefined);
  const priority = resolveSpeculativePriority(options);
  const ifIdle = Boolean(options?.ifIdle);
  const slots = ownerSpeculations(owner);
  const wanted: ('before' | 'after')[] = [];
  for (const side of sides) {
    if (side === 'before' && info.before === info.after) continue;
    if (!wanted.includes(side)) wanted.push(side);
  }
  if (wanted.length === 0) return { yielded: false, failed: false };
  let localGenerations: Map<'before' | 'after', number> | undefined;
  if (!generations) {
    localGenerations = reserveRoundSpeculation(root, wanted, owner, taskName, ifIdle);
    if (localGenerations.size === 0) return { yielded: true, failed: false };
  }
  const activeGenerations = generations ?? localGenerations!;
  let yielded = activeGenerations.size < wanted.length;
  let failed = false;
  const checkSuppressedOutcome = (key: string) => {
    if (!isSpeculativelySuppressed(key)) return false;
    if (speculativeFailures.get(key) !== Infinity) failed = true;
    return true;
  };
  try {
    await Promise.all(wanted.map(async side => {
      const slot = speculationSlot(root, taskName, side);
      const expectedGen = activeGenerations.get(side);
      if (expectedGen === undefined || currentGeneration(owner, slot) !== expectedGen) {
        yielded = true;
        return;
      }
      const revision = info[side], buildKey = roundBuildKey(info, side), pastErrors = pastErrorsForSide(info, side);
      const key = paperKey(root, revision, buildKey, info.document, pastErrors);
      const previous = slots.get(slot);
      if (previous && !previous.stop.signal.aborted) {
        if (previous.key === key) {
          const activeShared = speculativeByKey.get(key);
          if (activeShared) {
            attachSharedSignal(activeShared, previous.stop.signal, priority);
            await activeShared.done;
            if (previous.stop.signal.aborted || activeShared.outcome === 'aborted') yielded = true;
            else if (activeShared.outcome === 'transient_failed') failed = true;
          } else {
            const existingPaper = papers.get(key);
            if (existingPaper && !existingPaper.pdf && !existingPaper.failure) {
              await existingPaper.done;
              if (existingPaper.stop?.signal.aborted) yielded = true;
              else if (existingPaper.failure && !isDeterministicBuildFailure(existingPaper.failure)) failed = true;
            }
          }
          return;
        }
        if (ifIdle) {
          yielded = true;
          return;
        }
      }
      const stop = new AbortController(), entry = { key, stop };
      slots.set(slot, entry);
      let replaced = false;
      const replace = () => { if (!replaced) { replaced = true; previous?.stop.abort(); } };
      // Propagate cancellation synchronously down the predecessor chain so
      // cancelling a task/project while a replacement is still in `adopt()`
      // also aborts the queued predecessor immediately.
      if (previous) stop.signal.addEventListener('abort', replace, { once: true });
      try {
        // Join an existing shared speculative task for the same key synchronously
        // (whether adopting, queued behind the semaphore, or compiling) so two
        // owners or rapid A -> B -> A never duplicate slots or abort shared work.
        let shared = speculativeByKey.get(key);
        if (shared?.stop.signal.aborted) {
          speculativeByKey.delete(key);
          shared = undefined;
        }
        if (shared) {
          attachSharedSignal(shared, stop.signal, priority);
          replace();
          await shared.done;
          if (stop.signal.aborted || shared.outcome === 'aborted') yielded = true;
          else if (shared.outcome === 'transient_failed') failed = true;
          return;
        }
        // Also join an already in-flight Paper synchronously before any await.
        const inFlight = papers.get(key);
        if (inFlight && !inFlight.pdf && !inFlight.failure && !inFlight.stop?.signal.aborted) {
          const joined = preparePaper(root, revision, 'background', false, buildKey, info.document, { signal: stop.signal, onKey: replace, pastErrors });
          await joined.done;
          if (stop.signal.aborted) yielded = true;
          else if (joined.failure) {
            rememberFailure(key, joined.failure);
            if (!isDeterministicBuildFailure(joined.failure)) failed = true;
          }
          return;
        }
        const sharedStop = new AbortController();
        let finishShared!: () => void;
        const createdShared: SharedSpeculation = {
          stop: sharedStop,
          signals: new Map(),
          done: new Promise<void>(resolve => { finishShared = resolve; }),
          outcome: 'done',
        };
        attachSharedSignal(createdShared, stop.signal, priority);
        speculativeByKey.set(key, createdShared);
        let releaseSlot: (() => void) | null = null;
        try {
          await adopt(root, revision, info, side);
          if (sharedStop.signal.aborted) { createdShared.outcome = 'aborted'; yielded = true; return replace(); }
          const existing = papers.get(key);
          if (existing && !existing.failure && !existing.stop?.signal.aborted) {
            if (existing.pdf) {
              if (await available(existing)) return replace();
              if (papers.get(key) === existing) papers.delete(key);
            } else {
              const joined = preparePaper(root, revision, 'background', false, buildKey, info.document, { signal: sharedStop.signal, onKey: replace, pastErrors });
              await joined.done;
              if (sharedStop.signal.aborted) { createdShared.outcome = 'aborted'; yielded = true; }
              else if (joined.failure) {
                rememberFailure(key, joined.failure);
                if (!isDeterministicBuildFailure(joined.failure)) { createdShared.outcome = 'transient_failed'; failed = true; }
              }
              return;
            }
          }
          if (sharedStop.signal.aborted) { createdShared.outcome = 'aborted'; yielded = true; return replace(); }
          if (checkSuppressedOutcome(key)) {
            if (speculativeFailures.get(key) !== Infinity) createdShared.outcome = 'transient_failed';
            return replace();
          }
          // When every speculative slot is full (e.g. concurrency 1 on Windows),
          // cancel this task's superseded speculation now so it frees its slot
          // instead of making the newer round wait behind it.
          if (runningSpeculations >= speculativeConcurrency) replace();
          releaseSlot = await acquireSpeculativeSlot(
            sharedStop.signal,
            effectiveSpeculativePriority(createdShared),
            setPriority => { createdShared.setPriority = setPriority; },
          );
          if (!releaseSlot || sharedStop.signal.aborted) { createdShared.outcome = 'aborted'; yielded = true; return replace(); }
          // Recheck failure suppression and in-flight papers after waiting on capacity.
          if (checkSuppressedOutcome(key)) {
            if (speculativeFailures.get(key) !== Infinity) createdShared.outcome = 'transient_failed';
            return replace();
          }
          const afterWait = papers.get(key);
          if (afterWait && !afterWait.failure && !afterWait.stop?.signal.aborted) {
            if (afterWait.pdf && await available(afterWait)) return replace();
            if (!afterWait.pdf) {
              const joined = preparePaper(root, revision, 'background', false, buildKey, info.document, { signal: sharedStop.signal, onKey: replace, pastErrors });
              await joined.done;
              if (sharedStop.signal.aborted) { createdShared.outcome = 'aborted'; yielded = true; }
              else if (joined.failure) {
                rememberFailure(key, joined.failure);
                if (!isDeterministicBuildFailure(joined.failure)) { createdShared.outcome = 'transient_failed'; failed = true; }
              }
              return;
            }
          }
          const paper = preparePaper(root, revision, 'background', false, buildKey, info.document, { signal: sharedStop.signal, onKey: replace, pastErrors });
          await paper.done;
          if (sharedStop.signal.aborted) { createdShared.outcome = 'aborted'; yielded = true; }
          else if (paper.failure) {
            rememberFailure(key, paper.failure);
            if (!isDeterministicBuildFailure(paper.failure)) { createdShared.outcome = 'transient_failed'; failed = true; }
          }
        } finally {
          createdShared.setPriority = undefined;
          releaseSlot?.();
          if (speculativeByKey.get(key) === createdShared) speculativeByKey.delete(key);
          finishShared();
        }
      } catch {
        /* A build that fails here fails again, and is reported, when opened. */
        failed = true;
      } finally {
        if (previous) stop.signal.removeEventListener('abort', replace);
        replace();
        if (slots.get(slot) === entry) slots.delete(slot);
      }
    }));
  } finally {
    if (localGenerations) releaseRoundSpeculation(root, localGenerations, owner, taskName);
  }
  return { yielded, failed };
}

/** Fetches fresh round metadata and pre-compiles its complete PDFs in the background. */
export async function speculateRound(
  connect: Connect,
  root: string,
  name: string,
  round: number,
  sides: readonly ('before' | 'after')[] = ['after', 'before'],
  owner: object = defaultOwner,
  options?: Pick<SpeculateRoundOptions, 'priority' | 'urgent' | 'ifIdle'>,
): Promise<SpeculateRoundStatus> {
  if (closedOwners.has(owner)) return 'done';
  const uniqueSides = [...new Set(sides)];
  const generations = reserveRoundSpeculation(root, uniqueSides, owner, name, Boolean(options?.ifIdle));
  if (generations.size === 0) return 'busy';
  try {
    // Re-publishing can replace a round in place (e.g. after repairing a broken
    // baseline); always refresh cached round metadata on explicit publication.
    if (!options?.ifIdle) rounds.delete(roundCacheKey(root, name, round));
    const info = await roundInfo(connect, root, name, round);
    if (info.rendering) return 'pending';
    if (info.sourceOnly || info.markdown) return 'done';
    const needed = uniqueSides.filter(side => !(side === 'before' && info.before === info.after));
    const reservedNeeded = needed.filter(side => generations.has(side));
    const partialYield = reservedNeeded.length < needed.length;
    if (reservedNeeded.length === 0) return partialYield ? 'busy' : 'done';
    const outcome = await speculateRoundPapers(root, info, reservedNeeded, owner, generations, { ...options, task: name });
    if (outcome.failed) return 'failed';
    if (outcome.yielded || partialYield) return 'busy';
    return 'done';
  } catch {
    /* The round or review server is not ready yet. */
    return 'failed';
  } finally {
    releaseRoundSpeculation(root, generations, owner, name);
  }
}

/** Cancels purely speculative PDF builds for a single task (e.g. when deleted or archived). */
export function cancelTaskSpeculations(owner: object, root: string, task: string) {
  const gens = ownerGenerations.get(owner);
  const slots = activeSpeculations.get(owner);
  for (const side of ['after', 'before'] as const) {
    const slot = speculationSlot(root, task, side);
    gens?.delete(slot);
    const active = slots?.get(slot);
    if (active) {
      active.stop.abort();
      slots!.delete(slot);
    }
  }
  if (gens?.size === 0) ownerGenerations.delete(owner);
  if (slots?.size === 0) activeSpeculations.delete(owner);
}

/** Cancels purely speculative PDF builds for an entire project root (e.g. when removed or relocated). */
export function cancelProjectSpeculations(owner: object, root: string) {
  const prefix = JSON.stringify([root]).slice(0, -1) + ',';
  const gens = ownerGenerations.get(owner);
  if (gens) {
    for (const [slot] of [...gens]) {
      if (slot.startsWith(prefix)) gens.delete(slot);
    }
    if (gens.size === 0) ownerGenerations.delete(owner);
  }
  const slots = activeSpeculations.get(owner);
  if (slots) {
    for (const [slot, active] of [...slots]) {
      if (!slot.startsWith(prefix)) continue;
      active.stop.abort();
      slots.delete(slot);
    }
    if (slots.size === 0) activeSpeculations.delete(owner);
  }
}

/** Stops every purely speculative PDF build started for `owner`. When `close`
 *  is true (e.g. on server shutdown), later late-arriving speculations for that
 *  owner are ignored too. */
export function cancelSpeculativePapers(owner: object = defaultOwner, close = false) {
  if (close) closedOwners.add(owner);
  ownerGenerations.delete(owner);
  const slots = activeSpeculations.get(owner);
  if (!slots) return;
  for (const { stop } of slots.values()) stop.abort();
  slots.clear();
  activeSpeculations.delete(owner);
}

/** The sources and PDF of the same completed review build, for SyncTeX. */
export async function fullPaperSource(connect: Connect, root: string, name: string, round: number, side: 'before' | 'after' = 'after') {
  const { key, document } = await fullPaperBuild(connect, root, name, round, side);
  const b = await builder(root, document), compiled = await b.completed(key);
  if (!compiled) throw notFound();
  return { key, pdf: compiled.pdf, root: compiled.root, ...(compiled.cwd ? { cwd: compiled.cwd } : {}), sourceDir: b.project.source_dir || '' };
}

/** A round's already-compiled PDF for the retained fallback reader, or a
 *  background build when neither the full paper nor changed chapters exist. */
export async function retainedPaperBuild(connect: Connect, root: string, name: string, round: number): Promise<PaperBuild> {
  const info = await roundInfo(connect, root, name, round);
  await adopt(root, info.after, info);
  const existing = papers.get(paperKey(root, info.after, info.build?.key, info.document));
  if (existing && await available(existing)) return resultOf(existing);
  const chapters = await chaptersBuild(root, info);
  if (chapters) return chapters;
  return ready(root, info.after, false, 'background', info.build?.key, info.document);
}
export const retainedPaperPdf = async (connect: Connect, root: string, name: string, round: number) => (await retainedPaperBuild(connect, root, name, round)).pdf;

/** An immutable build identified by a reader's metadata, never a replacement
 *  compiled after that metadata was sent. */
export async function paperBuildPdf(connect: Connect, root: string, name: string, round: number, key: string, side: 'before' | 'after' = 'after'): Promise<string> {
  const info = await roundInfo(connect, root, name, round), b = await builder(root, info.document),
    [built, tree] = await Promise.all([b.completed(key), b.repo.treeIdAsync(info[side], b.project.source_dir)]),
    roundKey = side === 'before' ? info.builds?.at(-2) : info.build?.key;
  if (!built || built.tree !== tree || (JSON.stringify(built.targets) !== '["full"]' && key !== roundKey)) throw notFound();
  return built.pdf;
}

interface PaperPass { pass?: number | null; key?: string; errors?: string[] }
const complete = (paper: Paper): PaperPass => ({ pass: null, key: paper.key!, ...(paper.errors?.length ? { errors: paper.errors } : {}) });

/** What the review's full paper shows next, after version `after`: a later
 *  version, `null` once the complete PDF is ready, or nothing when `wait`
 *  ends first. Until then it shows the round's changed chapters (version 1
 *  when the round compiled only those), then each TeX pass of the whole. */
export async function nextPaperPass(connect: Connect, root: string, name: string, round: number, after: number, wait = 20000): Promise<PaperPass> {
  const info = await roundInfo(connect, root, name, round), chapters = await chaptersBuild(root, info), offset = chapters ? 1 : 0;
  await adopt(root, info.after, info);
  if (chapters && after < 1) {
    // A complete PDF that is already there, or nearly, comes first.
    const paper = preparePaper(root, info.after, 'foreground', true, info.build?.key, info.document);
    await Promise.race([paper.done, new Promise(resolve => setTimeout(resolve, 300))]);
    if (await available(paper)) return complete(paper);
    if (paper.pdf) {
      const key = paperKey(root, info.after, info.build?.key, info.document);
      if (papers.get(key) === paper) papers.delete(key);
      preparePaper(root, info.after, 'foreground', true, info.build?.key, info.document);
    }
    return { pass: 1, key: chapters.key, ...(chapters.errors?.length ? { errors: chapters.errors } : {}) };
  }
  const next = await nextPass(root, info.after, Math.max(0, after - offset), wait, info.build?.key, info.document);
  return typeof next.pass === 'number' ? { pass: next.pass + offset } : next;
}
export async function nextPass(root: string, revision: string, after: number, wait = 20000, buildKey?: string, document?: string): Promise<PaperPass> {
  let paper = preparePaper(root, revision, 'foreground', true, buildKey, document);
  const key = paperKey(root, revision, buildKey, document), deadline = Date.now() + wait;
  for (;;) {
    if (paper.failure) throw paper.failure;
    if (paper.pdf) {
      if (await available(paper)) return complete(paper);
      if (papers.get(key) === paper) papers.delete(key);
      paper = preparePaper(root, revision, 'foreground', true, buildKey, document);
    }
    const newest = Math.max(0, ...paper.passes.keys());
    if (newest > after) return { pass: newest };
    const left = deadline - Date.now();
    if (left <= 0) return {};
    await new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); paper.changed.delete(done); resolve(); };
      const timer = setTimeout(done, left);
      paper.changed.add(done);
    });
  }
}

/** The PDF of a version that `nextPaperPass` named. */
export async function paperPassPdf(connect: Connect, root: string, name: string, round: number, pass: number) {
  const info = await roundInfo(connect, root, name, round), chapters = await chaptersPdf(root, info);
  if (chapters && pass === 1) return chapters;
  return passPdf(root, info.after, pass - (chapters ? 1 : 0), info.build?.key, info.document);
}
export function passPdf(root: string, revision: string, pass: number, buildKey?: string, document?: string) {
  const pdf = papers.get(paperKey(root, revision, buildKey, document))?.passes.get(pass);
  if (!pdf) throw notFound();
  return pdf;
}

/** The complete PDF of `revision`, once it has compiled. */
export const paperPdf = async (root: string, revision: string, follow = false, priority: Priority = 'foreground', buildKey?: string, document?: string) => (await ready(root, revision, follow, priority, buildKey, document)).pdf;
