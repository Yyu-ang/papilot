import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { parseLatexLog, sortProblems } from '../../latex-log.ts';
import { countProblems, type ManuscriptBuild, type BuildProblem, type SourceFile, type SourceSave } from '../../shared.ts';
import { registerPdf, clearBuildAssets, playgroundLogUrl, setBuildLog } from '../playground-mode.ts';
import { findPicked } from '../source-match.ts';
import { createCompiler, paperAsset, projectNote, type TextSpan } from './compiler.ts';
import { type parseSyncTeX, sourcePath } from './synctex.ts';
import { regroupAnnotation, sameAnnotationGroup } from '../../note-groups.ts';
import { modelServiceTier, ACTIVITY_RANGES, type ActivityDay, type ActivityRange, type ActivityReport, type Annotation, type AnnotationGroupEdit, type AnnotationBatch, type AnnotationBatchResult, type GitStatus, type Manuscript, type Snapshot, type Task, type TimelineItem, type AgentId, type Skill, type NoteSummary, type NoteResult, type NoteOptions } from '../../shared.ts';
import type { ActionKind, Decision, PageState, RoundDetail } from '../../../engine/src/types.ts';
import plans from '../../../examples/playground-paper/edits.json';
import seededNotes from '../../../examples/playground-paper/preview/notes.json';
import preparedRounds from '../../../examples/playground-paper/preview/rounds.json';
import { demoRuntimes } from './models.ts';
import { hunk, seedGit, gitStatus, gitRequest, type DemoGit } from './git.ts';
import { replayDuration, replayProgress, replayItem, type DemoReplay } from './replay.ts';

const createdAt = Date.UTC(2026, 10, 1, 9);
export const projectId = 'playground-paper';
const rounds = preparedRounds as unknown as Record<string, RoundDetail>;
const validRect = (value: unknown): value is Annotation['rect'] => Array.isArray(value) && value.length === 4 && value.every(number => Number.isFinite(number) && number >= 0 && number <= 1) && value[0] <= value[2] && value[1] <= value[3];
const uuid = () => crypto.randomUUID?.() || Array.from(crypto.getRandomValues(new Uint8Array(20)), byte => byte.toString(16).padStart(2, '0')).join('');
const hash = (text: string) => bytesToHex(sha256(utf8ToBytes(text)));
interface Store { keys?(): string[]; getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem?(key: string): void }
interface ReviewState {
  decisions: Record<string, Decision>; comments: Record<string, string>;
  history: { id: string; kind: ActionKind; changes: string[]; decisions: Record<string, Decision>; comments: Record<string, string> }[];
}
type TaskSettings = Partial<Pick<Task, 'model' | 'effort' | 'serviceTier' | 'permissions'>>;
interface LocalState { annotations: Annotation[]; reviews: Record<string, ReviewState>; copied: Record<string, string>; hiddenSuggestions: string[]; taskSettings: Record<string, TaskSettings>; openedPresets: Record<string, number>; replays: Record<string, DemoReplay>; repository: DemoGit }
export class PlaygroundDownloadRequired extends Error {
  constructor() { super('Download Papilot to run tasks and use your own papers. Your draft is kept in this browser.'); this.name = 'PlaygroundDownloadRequired'; }
}

// Task comparisons stay fixed while the manuscript follows local edits.
export function createPlaygroundData(storage: Store, version: string, pdfKey: string, pages: [number, number][], now: () => number = Date.now, makeCompiler = createCompiler) {
  const storageKey = `papilot:playground:example:v2:${pdfKey}:${Object.values(rounds).map(round => round.after).join(':')}`;
  const seed = (): LocalState => ({
    annotations: seededNotes.map((note, index) => ({ ...note, projectId, key: pdfKey, source: null, createdAt: createdAt + index })) as Annotation[],
    reviews: Object.fromEntries(Object.entries(rounds).map(([id, detail]) => [id, { decisions: Object.fromEntries(detail.units.map(unit => [unit.id, 'pending'])), comments: {}, history: [] }])),
    copied: {}, hiddenSuggestions: [], taskSettings: {}, openedPresets: {}, replays: {}, repository: seedGit(),
  });
  let local = seed();
  const seedFiles: Record<string, string> = { ...seedGit().versions[0].files };
  const originalMain = local.repository.versions.at(-1)!.files['main.tex'];
  const findUnitSpan = (sourceText: string, unit: RoundDetail['units'][number]): [number, number] | null => {
    if (unit.whole_file) return [0, sourceText.length];
    if (!unit.old_text) return null;
    const matches: number[] = [];
    for (let at = sourceText.indexOf(unit.old_text); at >= 0; at = sourceText.indexOf(unit.old_text, at + 1)) matches.push(at);
    if (!matches.length) return null;
    if (matches.length === 1) return [matches[0], matches[0] + unit.old_text.length];
    const lineOf = (offset: number) => sourceText.slice(0, offset).split('\n').length;
    matches.sort((a, b) => Math.abs(lineOf(a) - unit.old_start) - Math.abs(lineOf(b) - unit.old_start));
    return [matches[0], matches[0] + unit.old_text.length];
  };
  const alignedRound = (id: string): RoundDetail => {
    const detail = rounds[id];
    const units = detail.units.map(unit => {
      const before = seedFiles[unit.file];
      const span = before !== undefined ? findUnitSpan(before, unit) : null;
      if (!span || unit.whole_file) return unit;
      const startLine = before.slice(0, span[0]).split('\n').length;
      const delta = startLine - unit.old_start;
      if (!delta) return unit;
      return {
        ...unit,
        old_start: unit.old_start + delta,
        old_end: unit.old_end + delta,
        new_start: unit.new_start + delta,
        new_end: unit.new_end + delta,
        ops: unit.ops.map(([tag, a, b, c, d]) => [tag, a + delta, b + delta, c + delta, d + delta] as typeof unit.ops[number]),
      };
    });
    return { ...detail, units };
  };
  const notify = () => globalThis.dispatchEvent?.(new Event('papilot:manuscript'));
  const files = ['main.tex', 'assets/agents.tex', 'references.bib', 'README.md'];
  const initial: ManuscriptBuild = { status: 'ready', current: true, document: 'main.tex', key: pdfKey, pages, builtAt: createdAt, tree: tree(local.repository) };
  let build = initial;
  let compiler: ReturnType<typeof createCompiler> | undefined;
  let sync: ReturnType<typeof parseSyncTeX> = null;
  let textIndex: TextSpan[][] = [];
  let problems: BuildProblem[] = [];
  const knownPages = new Map<string, number>([[pdfKey, pages.length]]);
  function tree(repository: DemoGit) {
    // Opening a lazily loaded file must not itself change the tree.
    const original = repository.versions.at(-1)!.files;
    return hash(JSON.stringify(files.map(file => repository.working[file] === original[file] ? null : repository.working[file])));
  }
  const current = (workingTree = tree(local.repository)) => build.status === 'ready' && build.tree === workingTree;
  const project = (note: Annotation) => projectNote(note, build.key!, textIndex);
  const annotations = () => local.annotations.filter(note => !note.deletedAt).map(project);
  function invalidate() {
    compiler?.cancel();
    build = build.key === pdfKey ? initial : {
      status: 'ready', current: false, document: 'main.tex', key: build.key, pages: build.pages, builtAt: build.builtAt,
    };
    problems = [];
    setBuildLog('');
    notify();
  }
  async function compile() {
    const id = uuid();
    const next: ManuscriptBuild = { status: 'building', current: false, document: 'main.tex', key: build.key, pages: build.pages, builtAt: build.builtAt, tree: tree(local.repository) };
    build = next;
    notify();
    function stillCurrent() {
      if (build !== next) return false;
      // A different tab may have edited or reset the demo during this build.
      restore();
      if (tree(local.repository) === next.tree) return true;
      invalidate();
      return false;
    }
    try {
      compiler ??= makeCompiler();
      const result = await compiler.compile(id, { ...local.repository.working });
      if (!result || !stillCurrent()) return;
      const { document, log, error } = result;
      setBuildLog(log);
      // BusyTeX includes the console transcript after the final TeX log.
      const tex = log.split('\nLOG:\n').at(-1)!.split('\n==\nSTDOUT:')[0];
      problems = sortProblems(parseLatexLog(tex, name => files.includes(sourcePath(name))).map(({ input, occurrence, ...problem }) => ({
        ...problem, file: input && sourcePath(input),
      })));
      if (!document) {
        next.error = error || problems.find(problem => problem.severity === 'error')?.message || 'LaTeX compilation failed.';
      } else {
        const { key, pages, blob } = document;
        if (key !== pdfKey) registerPdf(key, blob);
        knownPages.set(key, pages.length);
        sync = document.sync;
        textIndex = document.text;
        Object.assign(next, { status: 'ready', key, pages, builtAt: now() });
      }
    } catch (error) {
      if (!stillCurrent()) return;
      compiler?.dispose();
      compiler = undefined;
      next.error = error instanceof Error ? error.message : String(error);
      problems = [];
      setBuildLog('');
    }
    if (next.error) {
      next.status = 'failed';
      next.failureId = id;
      next.failedAt = now();
      if (!problems.some(problem => problem.severity === 'error')) problems.unshift({ severity: 'error', kind: 'error', message: next.error });
    }
    next.problems = countProblems(problems);
    notify();
  }
  function source(file: string, range: [number, number] = [0, 1]): SourceFile {
    if (!files.includes(file) || !Object.hasOwn(local.repository.working, file)) throw new Error('Source file not found.');
    const { working, versions } = local.repository, text = working[file];
    return { file, text, revision: hash(text), base: versions[0].files[file] ?? null, focus: range, passage: range, drifted: false };
  }
  async function openSource(file: string, range?: [number, number]) {
    // The artwork is a static asset until the first time it is edited.
    if (file === 'assets/agents.tex' && !Object.hasOwn(local.repository.working, file)) {
      const text = await (await paperAsset('agents.tex')).text();
      restore();
      const { working, index, versions } = local.repository;
      for (const snapshot of [working, index, ...versions.map(version => version.files)]) snapshot[file] ??= text;
      persist();
    }
    return source(file, range);
  }

  const validNote = (note: Annotation) => note && typeof note.id === 'string' && note.projectId === projectId && typeof note.key === 'string' && Number.isInteger(note.page) && note.page >= 0 && validRect(note.rect) && typeof note.comment === 'string' && typeof note.quote === 'string' && typeof note.createdAt === 'number';
  function restore() {
    try {
      const saved = JSON.parse(storage.getItem(storageKey) || 'null') as LocalState | null;
      if (!saved || !Array.isArray(saved.annotations) || !saved.reviews || !saved.copied || !Array.isArray(saved.hiddenSuggestions)) return;
      for (const [id, round] of Object.entries(rounds)) {
        const review = saved.reviews[id];
        if (!review || !Array.isArray(review.history) || !review.comments || !review.decisions || round.units.some(unit => !['pending', 'accepted', 'rejected', 'commented'].includes(review.decisions[unit.id]))) return;
      }
      saved.annotations = saved.annotations.filter(validNote);
      saved.taskSettings ||= {};
      saved.openedPresets ||= {};
      saved.replays ||= {};
      // Older demos saved a read-only sample that requires native TeX fonts.
      // Refresh only that repository, preserving notes and review decisions.
      if (saved.repository?.versions.at(-1)?.files['main.tex'] !== originalMain) saved.repository = seedGit();
      local = saved;
    } catch { /* Keep this tab usable if durable storage is unavailable. */ }
  }
  const persist = () => { try { storage.setItem(storageKey, JSON.stringify(local)); } catch { /* Tab-local fallback. */ } };
  const counts = (id: string) => Object.values(local.reviews[id].decisions).reduce((result, decision) => { result[decision]++; return result; }, { pending: 0, accepted: 0, rejected: 0, commented: 0 });
  const phase = (id: string) => counts(id).pending ? 'reviewing' : counts(id).commented ? 'revise' : 'done';
  const progress = (id: string) => local.replays[id] ? replayProgress(local.replays[id], now()) : null;
  function pageState(id: string): PageState {
    const review = local.reviews[id], count = counts(id), last = review.history.at(-1);
    return { csrf: '', task: id, title: plans.find(plan => plan.id === id)!.title, closed: false, sourceEditing: false,
      state: phase(id), latest: 1, round: 1, revision: rounds[id].after, history: [{ number: 1, created: createdAt / 1000 }],
      decisions: review.decisions, comments: review.comments, undo: last ? { id: last.id, kind: last.kind, changes: last.changes } : null, job: null,
      workspace: { deferred: true, status: 'reviewing', unsent: count.accepted + count.rejected + count.commented, comments: count.commented, accepted: count.accepted },
    };
  }
  function task(plan: { id: string; title: string; prompt: string; agent: string }, index: number): Task {
    const replay = progress(plan.id), pending = replay && !replay.done;
    const status = pending ? replay.paused ? 'interrupted' : replay.step < 2 ? 'running' : 'building' : 'reviewing';
    const count = rounds[plan.id] ? counts(plan.id) : { pending: 0, accepted: 0, rejected: 0, commented: 0 };
    const agent = plan.agent as AgentId, model = demoRuntimes[agent].models.find(model => model.isDefault);
    const settings = { model: model?.id || null, effort: model?.defaultEffort || null, serviceTier: 'default', permissions: 'workspace', ...local.taskSettings[plan.id] };
    return { id: plan.id, projectId, name: plan.id, title: plan.title, instructions: plan.prompt,
      mode: rounds[plan.id] ? 'edit' : 'review', deferred: Boolean(rounds[plan.id]),
      ...(!rounds[plan.id] ? { aiReview: { key: pdfKey, notes: 3 } } : {}),
      worktree: '/example/papilot-introduction', threadId: null, turnId: null, agent,
      ...settings,
      status, createdAt: local.openedPresets[plan.id] || createdAt + index * 60000, updatedAt: local.replays[plan.id] ? local.replays[plan.id].pausedAt ?? local.replays[plan.id].startedAt + replay!.step * 2500 : local.openedPresets[plan.id] || createdAt + index * 60000, feedbackCursor: 0, error: null,
      review: pending ? { state: status, round: null, counts: { pending: 0, accepted: 0, rejected: 0, commented: 0 }, files: [], job: status === 'building' ? { id: plan.id + '-replay', phase: 'render', status: 'running', createdAt: local.replays[plan.id].startedAt + 5000 } : null }
        : { state: rounds[plan.id] ? phase(plan.id) : 'done', round: rounds[plan.id] ? 1 : null, counts: count, unsent: count.accepted + count.rejected + count.commented, comments: count.commented, files: count.accepted ? ['main.tex'] : [] },
    };
  }
  const reviewPlan = { id: 'example-review', title: 'Review the philosophy and the math', agent: 'codex', prompt: 'Review this illustrated Papilot tour. Check that its philosophy gives authors concrete choices, and that the annotation geometry states its assumptions. Keep the review tied to exact words, symbols and table cells.', answer: 'The tour connects the product images to three principles: **read the rendered page, keep editorial control, and own your files and tools**. I left three precise suggestions: name the author’s choices, generalize the coordinate formula beyond a zero origin, and demonstrate the same normalized box on an offset page. Open **AI suggestions** and use **Keep on manuscript** to keep a suggestion.' };
  const suggestions = () => ['note-claim', 'note-equation', 'note-table'].map(id => {
    const note = seededNotes.find(note => note.id === id)!;
    const suggestionId = `suggestion-${id}`;
    return { ...note, id: suggestionId, projectId, key: pdfKey, source: null, createdAt, aiReview: { taskId: reviewPlan.id, agent: 'codex', ...(local.copied[suggestionId] ? { copiedTo: local.copied[suggestionId] } : {}) } } as Annotation;
  });
  const planNotes = (plan: { notes?: string[] }): NoteSummary[] => (plan.notes || []).map(id => {
    const note = seededNotes.find(note => note.id === id)!;
    return { id, where: `Page ${note.page + 1}`, quote: note.quote, comment: note.comment, ...('group' in note ? { group: note.group } : {}), ...('kind' in note ? { kind: note.kind } : {}), ...('stamp' in note ? { stamp: note.stamp } : {}) } as NoteSummary;
  });
  function noteResults(example: { id: string; notes?: string[] }): NoteResult[] {
    const detail = rounds[example.id], itemId = `${example.id}-prompt`, notes = planNotes(example);
    if (progress(example.id) && !progress(example.id)!.done) return notes.map((note, index) => ({ key: `${itemId}:${index}`, itemId, index, note, round: null, state: 'waiting', changes: [] }));
    return notes.map((note, index): NoteResult => {
      const changes: NoteResult['changes'] = [...detail.sections.flatMap(section => section.blocks.filter(block => block.kind === 'change')), ...detail.loose].flatMap((block, stop) => {
        if (block.kind !== 'change') return [];
        const units = detail.units.filter(unit => block.units.includes(unit.id) && unit.old_text.normalize('NFKC').includes(note.quote.normalize('NFKC'))).map(unit => unit.id);
        if (!units.length) return [];
        const states = new Set(units.map(id => local.reviews[example.id].decisions[id]));
        return [{ round: 1, stop, units, state: states.size === 1 ? [...states][0] : 'mixed', match: 'quote' }];
      });
      return { key: `${itemId}:${index}`, itemId, index, note, round: 1, state: changes.length ? 'matched' : 'unmatched', changes };
    });
  }
  function noteOptions(id: string, key: string): NoteOptions {
    const example = plans.find(plan => plan.id === id), note = example && noteResults(example).find(note => note.key === key);
    if (!note?.round || !note.changes.length) throw new Error('This note has no linked changes.');
    const ids = new Set(note.changes.flatMap(change => change.units)), units = rounds[id].units.filter(unit => ids.has(unit.id));
    return { key, round: 1, selected: 'current', before: Object.fromEntries(units.map(unit => [unit.id, unit.old_text])),
      options: [{ id: 'current', label: 'Current proposal', edits: units.map(unit => ({ unit: unit.id, text: unit.new_text })) }],
      ...(units.some(unit => local.reviews[id].decisions[unit.id] !== 'pending') ? { locked: 'This note includes a reviewed change. Undo that decision before replacing it.' } : {}),
    };
  }
  function read(route: string, body?: unknown): unknown {
    restore();
    const path = route.split('?')[0], base = `/projects/${projectId}`;
    const git = gitStatus(local.repository);
    if (path === `${base}/git` || path.startsWith(`${base}/git/`)) {
      const before = tree(local.repository);
      const result = gitRequest(local.repository, route.slice(`${base}/git`.length), body);
      if (result !== undefined) {
        if (body !== undefined) {
          persist();
          if (before !== tree(local.repository)) invalidate();
        }
        return result;
      }
    }
    if (path === '/playground/tasks' && body !== undefined) {
      const input = body as { preset?: string; annotations?: string[] };
      const ids = input.annotations;
      const plan = plans.find(plan => plan.preset && (input.preset ? plan.id === input.preset : Array.isArray(ids) && ids.length > 0 && ids.every(id => plan.notes.includes(id))));
      if (!plan) throw new PlaygroundDownloadRequired();
      // Only an unchanged seeded note can resolve implicitly to a fixed edit.
      // Explicit preset buttons always open their clearly labelled sample.
      if (!input.preset && ids?.some(id => {
        const note = local.annotations.find(note => note.id === id && !note.deletedAt), seed = seededNotes.find(note => note.id === id);
        return !note || !seed || note.comment !== seed.comment || note.quote !== seed.quote;
      })) throw new PlaygroundDownloadRequired();
      local.openedPresets[plan.id] ||= now();
      const replay = progress(plan.id);
      if (!replay || replay.done) local.replays[plan.id] = { startedAt: now() };
      else if (replay.paused) { const run = local.replays[plan.id]; run.startedAt += now() - run.pausedAt!; delete run.pausedAt; }
      persist();
      return task(plan, plans.indexOf(plan) + 1);
    }
    const replayAction = path.match(/^\/tasks\/([^/]+)\/(interrupt|publish)$/);
    if (replayAction && body !== undefined && local.replays[replayAction[1]]) {
      const [, id, action] = replayAction, run = local.replays[id];
      if (!progress(id)!.done) {
        if (action === 'interrupt') run.pausedAt ??= now();
        else if (run.pausedAt !== undefined) { run.startedAt += now() - run.pausedAt; delete run.pausedAt; }
        persist(); return task(plans.find(plan => plan.id === id)!, 0);
      }
    }
    if (path === '/playground/warmup' && body === undefined) {
      compiler ??= makeCompiler();
      const target = compiler;
      void target.warmup?.().catch(() => {
        if (compiler === target && build.status !== 'building') { target.dispose(); compiler = undefined; }
      });
      return { ok: true };
    }
    if (path === '/playground/reset' && body !== undefined) {
      compiler?.dispose();
      compiler = undefined;
      sync = null;
      textIndex = [];
      problems = [];
      knownPages.clear();
      knownPages.set(pdfKey, pages.length);
      build = initial;
      clearBuildAssets();
      const drafts = storage.keys?.().filter(key => key.startsWith(`papilot:source-draft:${projectId}:`) || key.startsWith('papilot:source-draft:task:')) || [];
      // Remove durable edits before saving the seed: quota failures must not
      // resurrect old progress when the reset button reloads the page.
      for (const key of [storageKey, ...drafts, 'papilot:new-task', 'papilot:new-task-request', 'papilot:task', 'papilot:page', 'papilot:panels', 'papilot:selected-notes', `papilot:commit:${projectId}`, ...[...plans, reviewPlan].flatMap(plan => [`papilot:review-notes:${plan.id}`, `papilot:draft:${plan.id}`])]) {
        try { if (storage.removeItem) storage.removeItem(key); else storage.setItem(key, ''); } catch { /* A reload also resets tab-local drafts. */ }
      }
      local = seed(); persist();
      return { ok: true };
    }
    if (path === '/quick-notes') { if (body !== undefined) storage.setItem('playground:quick-notes', JSON.stringify(body)); try { return JSON.parse(storage.getItem('playground:quick-notes') || '{"quickNotes":null}'); } catch { return { quickNotes: null }; } }
    if (path === '/indirect-changes') return { indirectChanges: false };
    if (path === '/note-alternatives') {
      if (body !== undefined && typeof (body as { noteAlternatives?: unknown }).noteAlternatives === 'boolean') storage.setItem('playground:note-alternatives', JSON.stringify(body));
      return { noteAlternativeRange: 'few', ...JSON.parse(storage.getItem('playground:note-alternatives') || '{"noteAlternatives":true}') };
    }
    // The note drawer uses the same prepared comparison and local decision
    // journal as the iframe. Opening a note never calls an AI or asks for a download.
    const taskSourceRoute = path.match(/^\/tasks\/([^/]+)\/source$/);
    if (taskSourceRoute && rounds[taskSourceRoute[1]] && body === undefined) {
      const id = taskSourceRoute[1], detail = rounds[id], review = local.reviews[id];
      const file = new URLSearchParams(route.split('?')[1]).get('file') || 'main.tex';
      const before = seedFiles[file];
      if (before === undefined) throw new Error('Source file not found.');
      const spans = detail.units
        .filter(unit => unit.file === file && unit.kind !== 'binary' && review.decisions[unit.id] !== 'rejected')
        .flatMap(unit => {
          const span = findUnitSpan(before, unit);
          return span ? [{ start: span[0], end: span[1], replacement: unit.new_text }] : [];
        })
        .sort((a, b) => b.start - a.start);
      let text = before;
      for (const { start, end, replacement } of spans) text = text.slice(0, start) + replacement + text.slice(end);
      return { file, text, revision: hash(text), base: before, before, round: 1, reviewed: false, reverted: [], readOnly: true, focus: [0, 0], passage: [0, 0], drifted: false } satisfies SourceFile;
    }
    const optionRoute = path.match(/^\/tasks\/([^/]+)\/note-options(\/preview)?$/);
    if (optionRoute && rounds[optionRoute[1]]) {
      const [, id, preview] = optionRoute, query = new URLSearchParams(route.split('?')[1]);
      const input = body as { key?: string; round?: number; option?: string; id?: string; accept?: boolean; reject?: boolean } | undefined;
      const key = input?.key ?? query.get('key') ?? '', options = noteOptions(id, key);
      if (body === undefined && !preview) return options;
      if ((preview ? Number(query.get('round')) : input?.round) !== options.round) throw new Error('The review changed. Reload the options.');
      if (preview) {
        if (body !== undefined || query.get('option') !== 'current') throw new Error('This option is no longer available.');
        return rounds[id];
      }
      if (!input?.option) throw new Error('Select an existing option.');
      if (input.option !== 'current') throw new Error('This option is no longer available.');
      if ((input.reject !== undefined && typeof input.reject !== 'boolean') || (input.accept !== undefined && typeof input.accept !== 'boolean') || (input.accept && input.reject)) throw new Error('Invalid review action.');
      if (!input.accept && !input.reject) return options;
      if (options.locked) throw new Error(options.locked);
      read(`/playground-reviews/${id}/decide`, { id: input.id, round: 1, action: input.reject ? 'reject' : 'accept', changes: options.options[0].edits.map(edit => edit.unit) });
      return noteOptions(id, key);
    }
    const match = path.match(/^\/playground-reviews\/([^/]+)(\/.*)$/);
    if (match && rounds[match[1]]) {
      const [, id, action] = match, review = local.reviews[id];
      if (progress(id) && !progress(id)!.done) throw new Error('The demo is still preparing this comparison.');
      if (body === undefined && action === '/state') return pageState(id);
      if (body === undefined && action === '/rounds/1') return alignedRound(id);
      if (body === undefined && action === '/rounds/1/references') return { checks: {}, confirmed: {}, pending: 0 };
      if (action === '/decide' && body !== undefined) {
        const input = body as { id: string; round: number; action: ActionKind; changes: string[]; body?: string };
        if (input.round !== 1 || typeof input.id !== 'string' || !['accept', 'reject', 'comment'].includes(input.action) || !Array.isArray(input.changes) || !input.changes.length || input.changes.some(id => !Object.hasOwn(review.decisions, id)) || (input.action === 'comment' && !input.body?.trim())) throw new Error('Invalid example review decision.');
        if (!review.history.some(entry => entry.id === input.id)) {
          review.history.push({ id: input.id, kind: input.action, changes: [...input.changes], decisions: { ...review.decisions }, comments: { ...review.comments } });
          for (const change of input.changes) { review.decisions[change] = ({ accept: 'accepted', reject: 'rejected', comment: 'commented' } as const)[input.action]; if (input.action === 'comment') review.comments[change] = input.body!.trim(); else delete review.comments[change]; }
          persist();
        }
        return pageState(id);
      }
      if (action === '/undo' && body !== undefined) {
        const previous = review.history.at(-1);
        if (!previous || previous.id !== (body as { id: string }).id) throw new Error('Only the latest decision can be undone.');
        review.history.pop(); review.decisions = previous.decisions; review.comments = previous.comments; persist();
        return { ...pageState(id), restored: previous.changes };
      }
    }
    if (path === `${base}/annotations` && body !== undefined) {
      const input = body as Annotation;
      const pageCount = knownPages.get(input.key);
      if (pageCount === undefined || !Number.isInteger(input.page) || input.page < 0 || input.page >= pageCount || !validRect(input.rect) || (input.rects !== undefined && (!Array.isArray(input.rects) || !input.rects.every(validRect)))) throw new Error('Invalid note location.');
      const note: Annotation = { id: uuid(), projectId, key: input.key, page: input.page, rect: input.rect, ...(input.rects ? { rects: input.rects } : {}), comment: input.comment || '', quote: input.quote || '', source: null, createdAt: Date.now(), ...(input.group ? { group: input.group } : {}), ...(input.kind ? { kind: input.kind } : {}), ...(input.stamp ? { stamp: input.stamp } : {}) };
      local.annotations.push(note); persist(); return project(note);
    }
    if (path === `${base}/annotations/clear` || path === `${base}/annotations/undo-clear`) {
      const { ids, batch } = body as AnnotationBatch, clearing = path.endsWith('/clear');
      const changed: string[] = [], restoredIds: string[] = [], failed: AnnotationBatchResult['failed'] = [];
      for (const id of ids) {
        const note = local.annotations.find(note => note.id === id);
        if (!note || (note.deletedAt !== undefined && note.deletedBatch !== batch)) {
          failed.push({ id, error: 'Note not found.' });
          continue;
        }
        if (clearing) { note.deletedAt ??= Date.now(); note.deletedBatch = batch; }
        else if (note.deletedAt !== undefined) {
          delete note.deletedAt; delete note.deletedBatch; restoredIds.push(id);
        }
        changed.push(id);
      }
      persist();
      return { changed, restoredIds, failed, annotations: annotations() } satisfies AnnotationBatchResult;
    }
    if (path === `${base}/annotations/regroup` && Array.isArray(body)) {
      const edits = (body as AnnotationGroupEdit[]).map(edit => {
        const note = local.annotations.find(note => note.id === edit.id && note.createdAt === edit.createdAt && note.deletedAt === undefined);
        if (!note || (!sameAnnotationGroup(note, edit.from) && !sameAnnotationGroup(note, edit)))
          throw new Error('A selected PDF note is no longer available. Refresh the manuscript and try again.');
        return { note, next: regroupAnnotation(note, edit.group, edit.groupInstruction) };
      });
      const byId = new Map(edits.map(({ next }) => [next.id, next]));
      local.annotations = local.annotations.map(note => byId.get(note.id) ?? note);
      persist();
      return { annotations: edits.map(({ next }) => project(next)) };
    }
    if (path.startsWith(`${base}/annotations/`) && body !== undefined) {
      const [id, action] = path.slice(`${base}/annotations/`.length).split('/');
      const note = local.annotations.find(note => note.id === id);
      if (!note) throw new Error('Note not found.');
      if (action === 'delete') { note.deletedAt = Date.now(); persist(); return { ok: true }; }
      if (action === 'restore') { delete note.deletedAt; delete note.deletedBatch; persist(); return { annotations: annotations() }; }
      const edit = body as { comment?: string; group?: unknown; groupInstruction?: string } | null;
      if (!action && edit && (typeof edit.comment === 'string' || edit.group !== undefined)) {
        if (note.deletedAt !== undefined) throw new Error('This note has been deleted. Undo the deletion first.');
        const next = edit.group === undefined ? { ...note } : regroupAnnotation(note, edit.group, edit.groupInstruction);
        if (typeof edit.comment === 'string') next.comment = edit.comment;
        local.annotations[local.annotations.indexOf(note)] = next;
        persist(); return project(next);
      }
    }
    const copy = path.match(/^\/tasks\/example-review\/ai-review\/([^/]+)\/(copy|delete|restore)$/);
    if (copy && body !== undefined) {
      const note = suggestions().find(note => note.id === copy[1]);
      if (!note) throw new Error('Suggestion not found.');
      if (copy[2] === 'copy') {
        if (!local.copied[note.id] || !local.annotations.some(item => item.id === local.copied[note.id] && !item.deletedAt)) {
          const copied = { ...note, id: uuid(), aiReview: { ...note.aiReview!, sourceId: note.id } };
          local.annotations.push(copied); local.copied[note.id] = copied.id; persist();
        }
        return { note: { ...note, aiReview: { ...note.aiReview!, copiedTo: local.copied[note.id] } } };
      }
      local.hiddenSuggestions = copy[2] === 'delete' ? [...local.hiddenSuggestions, note.id] : local.hiddenSuggestions.filter(id => id !== note.id);
      persist(); return copy[2] === 'restore' ? note : { ok: true };
    }
    const modelTask = [reviewPlan, ...plans].find(plan => path === `/tasks/${plan.id}/model`);
    if (modelTask && body !== undefined) {
      const input = body as { model: string; effort: string; serviceTier?: string };
      const models = demoRuntimes[modelTask.agent as AgentId].models;
      const selected = models.find(model => input.model ? model.id === input.model : model.isDefault);
      if (!selected || typeof input.effort !== 'string' || (input.effort && !selected.efforts.includes(input.effort)) || (input.serviceTier && input.serviceTier !== modelServiceTier(selected, input.serviceTier))) throw new Error('Invalid demo model settings.');
      local.taskSettings[modelTask.id] = { ...local.taskSettings[modelTask.id], model: selected.id, effort: input.effort || null, serviceTier: input.serviceTier || 'default' };
      persist(); return task(modelTask, [reviewPlan, ...plans].indexOf(modelTask));
    }
    const permissionTask = plans.find(plan => path === `/tasks/${plan.id}/permissions`);
    if (permissionTask && body !== undefined) {
      const { permissions } = body as { permissions: string };
      if (!demoRuntimes[permissionTask.agent as AgentId].permissionOptions?.some(option => option.value === permissions)) throw new Error('Invalid demo permissions.');
      local.taskSettings[permissionTask.id] = { ...local.taskSettings[permissionTask.id], permissions };
      persist(); return task(permissionTask, plans.indexOf(permissionTask) + 1);
    }
    if (path === `${base}/files` && body === undefined) return {
      document: 'main.tex', files: files.map(path => path === 'main.tex' ? { path, root: true } : { path }), folders: ['assets'],
    };
    const manuscript = `${base}/manuscript`, query = new URLSearchParams(route.split('?')[1]);
    if (path === manuscript) {
      if (body !== undefined) void compile();
      const workingTree = tree(local.repository);
      return { git, build: { ...build, current: current(workingTree), workingTree }, annotations: annotations() } satisfies Manuscript;
    }
    if (path === manuscript + '/source') {
      if (body === undefined) return openSource(query.get('file') || 'main.tex');
      const { file, revision, text } = body as SourceFile;
      if (typeof text !== 'string') throw new Error('Invalid source edit.');
      const before = source(file);
      if (before.revision !== revision) throw new Error('The source changed while you were editing. Your draft is kept.');
      const { start, nextEnd } = hunk(before.text, text), changed: [number, number] = before.text === text ? [0, 0] : [start, nextEnd];
      local.repository.working[file] = text;
      persist();
      const at = now();
      void compile();
      return { source: source(file, changed), changed, tree: build.tree!, at } satisfies SourceSave;
    }
    if (path === manuscript + '/source/locate' && body !== undefined) {
      const { key, page, rect, quote, word } = body as Annotation & { word?: { text: string; context: string } };
      if (key !== build.key || !current()) return { source: null };
      if (!sync && key === pdfKey && quote?.trim()) {
        const text = local.repository.working['main.tex'];
        const passage = findPicked(text, [0, text.length], { quote });
        const picked = word ? findPicked(text, passage ?? [0, text.length], { quote, word }) : passage;
        if (picked) {
          const line = text.slice(0, picked[0]).split('\n').length - 1;
          return { source: source('main.tex', [line, line + 1]) };
        }
      }
      const hit = sync?.locate(page, rect);
      return hit ? openSource(hit.file, [hit.line, hit.line + 1]).then(source => ({ source })) : { source: null };
    }
    if (path === manuscript + '/source/place' && body === undefined) {
      const place = query.get('key') === build.key && current() && sync
        ? sync.place(query.get('file')!, Number(query.get('start')), Number(query.get('end')), Number(query.get('near'))) : null;
      return { place };
    }
    if (path === manuscript + '/problems' && body === undefined) return { status: build.status, key: build.key, failureId: build.failureId, problems, log: Boolean(playgroundLogUrl()) };
    if (body !== undefined) throw new PlaygroundDownloadRequired();
    if (path === '/activity') {
      const requestedRange = query.get('range');
      const range: ActivityRange = requestedRange && ACTIVITY_RANGES.includes(requestedRange as ActivityRange) ? requestedRange as ActivityRange : '30d';
      const timezone = query.get('tz') || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      const todayDate = new Date(now());
      const today = `${todayDate.getFullYear()}-${String(todayDate.getMonth() + 1).padStart(2, '0')}-${String(todayDate.getDate()).padStart(2, '0')}`;
      const visiblePlans = [reviewPlan, ...plans.filter(plan => !plan.preset || local.openedPresets[plan.id])];
      let accepted = Object.keys(local.copied).length, rejected = local.hiddenSuggestions.length, commented = 0;
      for (const id of Object.keys(local.reviews)) {
        const c = counts(id);
        accepted += c.accepted; rejected += c.rejected; commented += c.commented;
      }
      const authorNotes = local.annotations.filter(note => !note.aiReview).length;
      const aiNotes = suggestions().length;
      const sentNotes = plans.filter(plan => !plan.preset || local.openedPresets[plan.id]).reduce((sum, plan) => sum + (plan.notes?.length || 0), 0);
      const turns = visiblePlans.length;
      const tokens = { input: turns * 8400, cached: turns * 26000, cacheWrite: 0, output: turns * 1850, reasoning: turns * 620, total: turns * 36250 };
      const estimatedCostUsd = Number((turns * 0.056).toFixed(4));
      const hours = Array<number>(24).fill(0), turnHours = Array<number>(24).fill(0), tokenHours = Array<number>(24).fill(0);
      hours[10] = 2; hours[14] = turns + accepted + rejected + 1;
      turnHours[10] = 1; turnHours[14] = Math.max(1, turns - 1);
      tokenHours[10] = 36250; tokenHours[14] = Math.max(0, tokens.total - 36250);
      const day: ActivityDay = {
        date: today,
        tokens,
        costUsd: estimatedCostUsd,
        reportedCostUsd: 0,
        estimatedCostUsd,
        pricedTokens: tokens.total,
        unpricedTokens: 0,
        tasksStarted: turns,
        editTasksStarted: Math.max(0, turns - 1),
        reviewTasksStarted: 1,
        turns,
        completedTurns: turns,
        failedTurns: 0,
        interruptedTurns: 0,
        turnsByRole: { edit: Math.max(0, turns - 1), review: 1, worker: 0, helper: 0 },
        agentMs: turns * 95_000,
        accepted,
        rejected,
        commented,
        undone: 0,
        tasksApplied: 0,
        tasksCommitted: 0,
        gitCommits: 0,
        annotationsCreated: authorNotes + aiNotes,
        authorAnnotations: authorNotes,
        agentAnnotations: 0,
        aiReviewAnnotations: aiNotes,
        annotationsSent: sentNotes,
        hours,
        turnHours,
        tokenHours,
      };
      return {
        timezone,
        today,
        range,
        generatedAt: now(),
        projectId: query.get('projectId') || null,
        projects: [{ id: projectId, name: 'Meet Papilot', tasksStarted: turns, turns, tokens: tokens.total, costUsd: estimatedCostUsd, accepted, rejected, annotationsCreated: authorNotes + aiNotes }],
        totals: { ...day, activeDays: 1 },
        hours,
        turnHours,
        tokenHours,
        days: [day],
        calendar: [{ date: today, actions: hours.reduce((sum, count) => sum + count, 0), tokens: tokens.total, costUsd: estimatedCostUsd, reportedCostUsd: 0, estimatedCostUsd, turns, accepted, rejected, commented, annotationsCreated: day.annotationsCreated }],
        agents: [{ agent: 'codex', tasksStarted: turns, turns, tokens, costUsd: estimatedCostUsd, reportedCostUsd: 0, estimatedCostUsd, unpricedTokens: 0 }],
        models: [{ agent: 'codex', model: demoRuntimes.codex.models[0]?.id || 'gpt-5.4', turns, tokens, costUsd: estimatedCostUsd, costSource: 'estimated' }],
      } satisfies ActivityReport;
    }
    if (path === '/state') return { version, projects: [{ id: projectId, name: 'Meet Papilot', path: '/example/papilot-introduction', createdAt }], tasks: [task(reviewPlan, 0), ...plans.filter(plan => !plan.preset || local.openedPresets[plan.id]).map((plan, index) => task(plan, index + 1))], requests: [], runtime: demoRuntimes.codex, runtimes: demoRuntimes } satisfies Snapshot;
    if (path === `${base}/skills`) return { skills: [
      { id: 'polish', name: 'Polish', description: 'Improve clarity while preserving meaning.', hint: 'Which passage should be clearer?', source: 'builtin' },
      { id: 'review', name: 'Review', description: 'Review the paper and leave suggestions on the PDF.', hint: 'What should the reviewer focus on?', source: 'builtin', output: 'annotations' },
    ] satisfies Skill[] };
    if (path === `${base}/git`) return git;
    const example = [...plans, { ...reviewPlan, notes: [] as string[] }].find(example => path.startsWith(`/tasks/${example.id}/`));
    if (example) {
      const replay = local.replays[example.id], stage = progress(example.id);
      const timestamp = replay?.startedAt || createdAt;
      if (path.endsWith('/items') && replay && stage) {
        const items: TimelineItem[] = [{ id: `${example.id}-prompt`, taskId: example.id, type: 'user', text: example.prompt, createdAt: timestamp, meta: { notes: planNotes(example) } }, replayItem(example.id, replay, now())];
        if (stage.step >= 1) items.push({ id: `${example.id}-pdf`, taskId: example.id, type: 'pdf', text: 'Selected note and surrounding text', createdAt: timestamp + 2500 });
        if (stage.step >= 2) items.push({ id: `${example.id}-files`, taskId: example.id, type: 'files', text: 'main.tex', createdAt: timestamp + 5000 });
        if (stage.step >= 3) items.push({ id: `${example.id}-answer`, taskId: example.id, type: 'assistant', text: stage.done ? example.answer : example.answer.slice(0, Math.max(1, Math.floor((stage.elapsed - 7500) / (replayDuration - 7500) * example.answer.length))), status: stage.done ? 'completed' : 'inProgress', createdAt: timestamp + 7500 });
        return { items };
      }
      if (path.endsWith('/items')) return { items: [
        { id: `${example.id}-prompt`, taskId: example.id, type: 'user', text: example.prompt, createdAt, ...('notes' in example && example.notes.length ? { meta: { notes: planNotes(example) } } : {}) },
        { id: `${example.id}-pdf`, taskId: example.id, type: 'pdf', text: 'Pages 1–2 · product images, design philosophy and workflow equations', createdAt: createdAt + 10000 },
        ...(rounds[example.id] ? [{ id: `${example.id}-files`, taskId: example.id, type: 'files', text: 'main.tex', createdAt: createdAt + 20000 }] : []),
        { id: `${example.id}-answer`, taskId: example.id, type: 'assistant', text: example.answer, createdAt: createdAt + 30000 },
      ] satisfies TimelineItem[] };
      if (path.endsWith('/note-results')) {
        return { notes: noteResults(example) };
      }
      if (path.endsWith('/ai-review')) return { key: pdfKey, notes: suggestions().filter(note => !local.hiddenSuggestions.includes(note.id)) };
    }
    throw new PlaygroundDownloadRequired();
  }
  return async function request<T>(route: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    return structuredClone(await read(route, body)) as T;
  };
}
