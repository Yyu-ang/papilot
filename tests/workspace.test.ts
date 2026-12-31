import test from 'node:test';
import assert from 'node:assert/strict';
import { listenForFetch } from './fixtures/loopback.ts';
import { EventEmitter } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/server/store.ts';
import { Memory } from '../src/server/memory.ts';
import { Workspace, accountUsage, acceptedFiles, agentModel, lightModel } from '../src/server/workspace.ts';
import { findSkill } from '../src/server/skills.ts';
import { reviewInstructions } from '../src/conversation.ts';
import { RpcResponseError, Codex } from '../src/server/codex.ts';
import type { ReviewClient } from '../src/server/review.ts';
import { AGENT_IDS, type AgentId, type PendingReview, type Run, type Task } from '../src/shared.ts';
import { visibleTimeline } from '../src/web/refresh.ts';
import { noteOptionsKey } from '../src/server/note-options.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
// An AI review saves its PDF text in the task copy, so its tasks need a real folder.
const copies = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-review-copies-'));
test.after(() => fs.rmSync(copies, { recursive: true, force: true }));
const reviewCopy = () => fs.mkdtempSync(path.join(copies, 'task-'));
const savedText = (worktree: string) => fs.readFileSync(path.join(worktree, '.papilot-pdf-lines.txt'), 'utf8');
// The preparation a new task started, while it is still in progress.
const preparation = (f: { workspace: Workspace }, id: string) => {
  const job = (f.workspace as any).preparing.get(id) as Promise<Task> | undefined;
  assert.ok(job, 'The task is being prepared');
  return job;
};

for (const mode of ['publication', 'a selected option', 'a superseded publication', 'shutdown'] as const) test(`${mode} does not wait for optional comparisons`, async () => {
  const gate = deferred<unknown>(), started = deferred<void>();
  const detail = { round: 1, before: 'before', after: 'after', units: [{ id: 'word', file: 'main.tex', old_start: 1, old_end: 1, old_text: 'fast', new_text: 'efficient', text_ops: [['replace', 0, 4, 0, 9]] }], sections: [], loose: [{ kind: 'change', units: ['word'] }] };
  const f = fixture(async (_method, route) => {
    if (route.endsWith('/source/options/preview')) { started.resolve(); await gate.promise; throw new Error('Invalid optional LaTeX'); }
    if (route.includes('/rounds/')) return detail;
    if (route.includes('/state?')) return { latest: 1, closed: false, decisions: { word: 'pending' } };
    if (route.endsWith('/publish')) return { job: 'job' };
    if (route.includes('/jobs/')) return { status: 'done', phase: 'render', outcome: 'published', round: 1 };
    if (route.includes('/feedback')) return feedback;
    return summary;
  });
  try {
    const run = { id: 'prepared-run', taskId: f.task.id, requestKey: 'prepared-run', prompt: '', status: 'completed', createdAt: 1, reviewRound: 0, noteOptions: [{ note: 1 }] } as Run;
    f.store.saveRun(run);
    f.store.saveItem({ id: run.id, taskId: f.task.id, type: 'user', text: '', createdAt: 1, meta: { notes: [{ where: 'main.tex line 1', quote: 'fast', comment: 'Clarify speed.' }] } });
    f.store.savePreference(noteOptionsKey(f.task.id, run.id + ':0', 1), { round: 1, key: run.id + ':0', selected: 'current', options: [
      { id: 'current', label: 'Current', edits: [{ unit: 'word', text: 'efficient' }] },
      { id: 'quick', label: 'Concise', reason: 'A familiar term.', edits: [{ unit: 'word', text: 'quick' }] },
    ] });
    const resume = mode === 'a selected option';
    if (resume) f.store.updateTask(f.task.id, { status: 'building', pendingBuild: { requestId: 'choice', job: 'job', runs: [run.id], sendBack: false, restarts: 0 } });
    let finished = false;
    const published = (resume ? f.workspace.resumeBuild(f.task.id) : f.workspace.publish(f.task.id, run)).then(() => { finished = true; });
    await started.promise;
    await tick();
    assert.equal(finished, true, 'Publication must finish without waiting for an optional PDF');
    assert.equal(f.store.task(f.task.id).status, 'reviewing');
    assert.equal(f.store.task(f.task.id).pendingBuild, null);
    assert.equal(f.store.task(f.task.id).review?.job?.status, 'done');
    assert.equal(f.workspace.busyForUpdate, false, 'Optional previews do not keep the workspace busy');
    const background = (f.workspace as any).optionPreparations.get(f.task.id) as Promise<void>;
    assert.ok(background);
    if (mode === 'a superseded publication') f.store.updateTask(f.task.id, { status: 'building', pendingBuild: { requestId: 'new', job: 'next', runs: [], sendBack: false, restarts: 0 }, review: { state: 'building', round: 2, counts: {}, job: { id: 'next', phase: 'render', status: 'running' } } });
    if (mode === 'shutdown') f.workspace.close();
    const current = f.store.task(f.task.id);
    gate.resolve({});
    await Promise.all([published, background]);
    assert.deepEqual(f.store.task(f.task.id), current, 'An optional PDF must not change task or publication state');
    const error = f.store.preference<any>(noteOptionsKey(f.task.id, run.id + ':0', 1)).options[1].previewError;
    if (mode === 'a superseded publication' || mode === 'shutdown') assert.equal(error, undefined, 'Obsolete work must not write errors');
    else assert.match(error, /Invalid optional LaTeX/);
  } finally { gate.resolve({}); f.close(); }
});

test('note alternatives are requested in the editing turn, respect the saved default, and preserve the original message', async () => {
  const f = fixture();
  try {
    f.codex.ready = false;
    const notes = [{ where: 'main.tex line 1', quote: 'The model is fast.', comment: 'Clarify speed.' }];
    // Off by default: no alternatives until the author turns them on.
    const unset = await f.workspace.enqueue(f.task.id, 'Keep the facts.', 'default-options', false, { reviewNotes: notes });
    assert.equal(unset.noteOptionsRequested, undefined);
    assert.doesNotMatch(unset.prompt, /papilot-note-options/);
    f.store.saveRun({ ...unset, status: 'completed' });
    f.store.savePreference('note-alternatives', true);
    const on = await f.workspace.enqueue(f.task.id, 'Keep the facts.', 'with-options', false, { reviewNotes: notes });
    assert.equal(on.noteOptionsRequested, true);
    assert.match(on.prompt, /aim for 1–2 extra alternatives/);
    assert.match(on.prompt, /papilot-note-options/);
    const original = f.store.items(f.task.id).find(item => item.id === on.id)!;
    assert.equal(original.text, 'Keep the facts.');
    assert.deepEqual(original.meta?.notes, notes);
    f.store.saveRun({ ...on, status: 'completed' });
    f.store.savePreference('note-alternative-range', 'many');
    const more = await f.workspace.enqueue(f.task.id, 'Keep the facts.', 'more-options', false, { reviewNotes: notes });
    assert.match(more.prompt, /aim for 3–5 extra alternatives/);
    assert.match(more.prompt, /target range, not a quota/);
    assert.match(f.store.runByKey('with-options')!.prompt, /aim for 1–2 extra alternatives/, 'Changing the preference affects only future requests');
    f.store.saveRun({ ...more, status: 'completed' });
    f.store.savePreference('note-alternatives', false);
    const off = await f.workspace.enqueue(f.task.id, 'Keep the facts.', 'without-options', false, { reviewNotes: notes });
    assert.equal(off.noteOptionsRequested, undefined);
    assert.doesNotMatch(off.prompt, /papilot-note-options/);
    f.store.saveRun({ ...off, status: 'completed' });
    f.store.savePreference('note-alternatives', true);
    const plain = await f.workspace.enqueue(f.task.id, 'Explain the result.', 'no-notes', false);
    assert.equal(plain.noteOptionsRequested, undefined);
  } finally { f.close(); }
});

test('the editing response carries prepared choices into publication without putting JSON in the conversation', async () => {
  const f = fixture();
  try {
    f.codex.ready = false;
    f.store.savePreference('note-alternatives', true);
    const run = await f.workspace.enqueue(f.task.id, 'Polish this.', 'prepared-response', false, { reviewNotes: [{ where: 'main.tex line 1', quote: 'fast', comment: 'Clarify.' }] });
    (f.workspace as any).active.set(f.task.id, run);
    f.store.updateTask(f.task.id, { status: 'running', turnId: 'editing-turn' });
    const choices = [{ note: 1, current: { label: 'Clear', reason: 'Clarify speed.' }, options: ['quick', 'efficient'].map(text => ({ label: text, reason: 'Use ' + text + '.', edits: [{ file: 'main.tex', find: 'fast', replace: text }] })) }];
    const reply = 'Clarified the wording.\n\n```papilot-note-options\n' + JSON.stringify({ notes: choices }) + '\n```';
    const params = { threadId: 'thread', turnId: 'editing-turn', itemId: 'reply' };
    await (f.workspace as any).notification({ method: 'item/agentMessage/delta', params: { ...params, delta: reply } });
    (f.workspace as any).flush();
    assert.equal(f.store.items(f.task.id).find(item => item.type === 'assistant')?.text, 'Clarified the wording.');
    await (f.workspace as any).notification({ method: 'item/completed', params: { ...params, item: { id: 'reply', type: 'agentMessage', text: reply } } });
    let published = false;
    f.workspace.publish = async (_id, submitted) => { published = true; assert.deepEqual(submitted?.noteOptions, choices); };
    await (f.workspace as any).notification({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'editing-turn', status: 'completed' } } });
    assert.equal(published, true);
    assert.deepEqual(f.store.runByKey('prepared-response')?.noteOptions, choices);
    const assistant = f.store.items(f.task.id).find(item => item.type === 'assistant')!;
    assert.equal(assistant.text, 'Clarified the wording.');
    assert.equal(assistant.rawText, reply);
  } finally { f.close(); }
});
for (const format of ['reserved', 'bare'] as const) test(`plain follow-ups hide ${format} note choices while streaming and on completion`, async () => {
  const f = fixture();
  try {
    f.store.savePreference('note-alternatives', true);
    const initial = await f.workspace.enqueue(f.task.id, 'Polish this.', 'initial-notes', false, {
      reviewNotes: [{ where: 'main.tex line 1', quote: 'fast', comment: 'Clarify.' }],
    });
    assert.equal(initial.noteOptionsRequested, true);
    f.store.saveRun({ ...initial, status: 'completed' });
    const followUp = await f.workspace.enqueue(f.task.id, 'Please try that.', 'plain-follow-up', false);
    assert.equal(followUp.noteOptionsRequested, undefined);
    (f.workspace as any).active.set(f.task.id, followUp);
    f.store.updateTask(f.task.id, { status: 'running', turnId: 'follow-up-turn' });
    const params = { threadId: 'thread', turnId: 'follow-up-turn', itemId: 'reply' };
    const chunks = format === 'bare' ? [
      'Clarified the wording.\n\n{\n  "no', 'tes": [{ "note": 1, "current": { "label": "Short", "reason": "Clear" },',
      ' "options": [] }]}', '\nThe references are unchanged.',
    ] : [
      'Clarified the wording.\n\n```papilot-note-',
      'options\n{"notes":[',
      ']}\n```',
      '\n\nThe references are unchanged.',
    ];
    const summaries = ['Clarified the wording.', 'Clarified the wording.', 'Clarified the wording.', 'Clarified the wording.\n\n\nThe references are unchanged.'];
    for (let i = 0; i < chunks.length; i++) {
      await (f.workspace as any).notification({ method: 'item/agentMessage/delta', params: { ...params, delta: chunks[i] } });
      (f.workspace as any).flush();
      assert.equal(f.store.items(f.task.id).find(item => item.type === 'assistant')?.text, summaries[i]);
    }
    await (f.workspace as any).notification({ method: 'item/completed', params: { ...params, item: { id: 'reply', type: 'agentMessage', text: chunks.join('') } } });
    const reply = f.store.items(f.task.id).find(item => item.type === 'assistant');
    assert.equal(reply?.text, summaries.at(-1));
    assert.equal(reply?.rawText, undefined);
    f.workspace.publish = async (_id, run) => { assert.equal(run?.noteOptions, undefined); };
    await (f.workspace as any).notification({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'follow-up-turn', status: 'completed' } } });
    assert.equal(f.store.runByKey('plain-follow-up')?.noteOptions, undefined);
  } finally { f.close(); }
});

const feedback = { cursor: 7, feedback: [{ body: 'Preserve the boundary condition.' }] };
const summary = { state: 'reviewing', round: 1, counts: { pending: 1 } };

class FakeCodex extends EventEmitter {
  supportsReadOnlyTasks?: boolean;
  permissionOptions = Codex.prototype.permissionOptions;
  closeThread = Codex.prototype.closeThread;
  async taskPermissionConfig(value: string, _cwd: string) {
    return { thread: { sandbox: value === 'full' ? 'danger-full-access' : 'workspace-write', approvalPolicy: value === 'full' ? 'never' : 'on-request' },
      turn: { sandboxPolicy: { type: value === 'full' ? 'dangerFullAccess' : 'workspaceWrite' }, approvalPolicy: value === 'full' ? 'never' : 'on-request' } };
  }
  ready = false;
  calls: { method: string; params: any }[] = [];
  replies: { id: string | number; result: unknown }[] = [];
  rejections: { id: string | number; message: string }[] = [];
  handler = async (method: string, _params: any): Promise<any> => method === 'turn/start' ? { turn: { id: 'turn-new' } } : { thread: { id: 'thread' } };
  async request(method: string, params: any) { this.calls.push({ method, params }); return this.handler(method, params); }
  respond(id: string | number, result: unknown) { this.replies.push({ id, result }); }
  reject(id: string | number, message: string) { this.rejections.push({ id, message }); }
  close() { this.ready = false; }
}

function fixture(reviewHandler?: (method: string, route: string, body?: unknown) => Promise<any>, options: { file?: string; reviewUrl?: string; claude?: FakeCodex; collaboration?: FakeCodex } = {}) {
  const store = new Store(options.file || ':memory:');
  const codex = new FakeCodex();
  const calls: { method: string; route: string; body?: unknown }[] = [];
  const invoke = async (method: string, route: string, body?: unknown) => {
    calls.push({ method, route, body });
    if (reviewHandler) return reviewHandler(method, route, body);
    if (route.includes('/feedback')) return feedback;
    if (route.includes('/jobs/')) return { status: 'done' };
    if (route.endsWith('/publish')) return { job: 'job' };
    return summary;
  };
  const review: ReviewClient = { url: options.reviewUrl || 'http://unused', token: 'test', get: route => invoke('GET', route), post: (route, body) => invoke('POST', route, body) };
  const workspace = new Workspace(store, codex as unknown as Codex, async () => review, { ...(options.claude ? { claude: options.claude as unknown as Codex } : {}), ...(options.collaboration ? { collaboration: options.collaboration as unknown as Codex } : {}) });
  const task: Task = { id: 'task-id', projectId: 'paper', name: 'p-task', title: 'Task', instructions: 'Edit the introduction.', worktree: '/unused', threadId: 'thread', turnId: null, model: null, status: 'reviewing', createdAt: 1, updatedAt: 1, feedbackCursor: 0, error: null, review: null };
  store.saveProject({ id: task.projectId, name: 'Paper', path: '/unused', createdAt: 1 });
  store.saveTask(task);
  (workspace as any).loaded.add('thread');
  workspace.runtime.authenticated = true;
  return { store, codex, workspace, task, calls, close() { workspace.close(); store.close(); } };
}

function uncertainRun(f: ReturnType<typeof fixture>, active = true) {
  const run: Run = { id: 'pending-run', taskId: f.task.id, requestKey: 'pending-request', prompt: 'An uncertain revision.', feedbackCursor: 7, status: 'uncertain', createdAt: 1, finishedAt: null };
  f.store.saveRun(run);
  f.store.updateTask(f.task.id, { status: 'uncertain', turnId: null, pendingRunId: run.id, error: 'Check task status.' });
  if (active) (f.workspace as any).active.set(f.task.id, run);
  return run;
}

test('an older summary read that answers last cannot replace a newer one', async () => {
  const replies: { round: number; reply: ReturnType<typeof deferred<unknown>> }[] = [];
  let round = 1;
  const f = fixture(async (_method, route) => {
    if (route.includes('/feedback')) return { cursor: 0, feedback: [] };
    const reply = deferred<unknown>();
    replies.push({ round, reply });
    return reply.promise;
  });
  try {
    const first = f.workspace.refresh(f.task.id);
    await tick();
    round = 2;
    const second = f.workspace.refresh(f.task.id);
    for (let i = 0; i < 5; i++) await tick();
    // Whichever reads are in flight answer newest first.
    for (const { round, reply } of [...replies].reverse()) reply.resolve({ state: 'reviewing', round, counts: { pending: round } });
    for (let i = 0; i < 200 && replies.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 10));
    for (const { round, reply } of [...replies].reverse()) reply.resolve({ state: 'reviewing', round, counts: { pending: round } });
    await Promise.all([first, second]);
    assert.equal(f.store.task(f.task.id).review?.round, 2);
    assert.ok(replies.length <= 2, 'reads of one task run one at a time');
  } finally { for (const { reply } of replies) reply.resolve(summary); f.close(); }
});

test('the last pending decision of a deferred task says the task is decided, once', async () => {
  let counts: Record<string, number> = { pending: 2, accepted: 1 };
  const f = fixture(async (_method, route) => route.includes('/feedback') ? { cursor: 0, feedback: [] } : { state: 'reviewing', round: 1, deferred: true, counts });
  const decided: string[] = [];
  f.workspace.on('decided', (id: string) => decided.push(id));
  try {
    await f.workspace.refresh(f.task.id);
    assert.deepEqual(decided, [], 'pending changes are not decided yet');
    counts = { pending: 0, accepted: 2, rejected: 1 };
    await f.workspace.refresh(f.task.id);
    assert.deepEqual(decided, [f.task.id], 'the last decision says so at once');
    await f.workspace.refresh(f.task.id);
    assert.deepEqual(decided, [f.task.id], 'reading the same decisions again says nothing');
    counts = { pending: 0, accepted: 3, rejected: 0 };
    await f.workspace.refresh(f.task.id);
    assert.equal(decided.length, 2, 'changed decisions with none pending say so again');
  } finally { f.close(); }
});

test('comparison progress reaches workspace snapshots and clears when the build finishes', async () => {
  const progress = { baseline: { step: 'tex', pass: 2, pages: 23, total: 180 } };
  let finished = false;
  const f = fixture(async (_method, route) => {
    if (route.endsWith('/publish')) return { job: 'job' };
    if (route.includes('/jobs/')) return finished ? { status: 'done', phase: 'render', round: 1 } : { status: 'running', phase: 'build', createdAt: 1234, progress };
    if (route.includes('/feedback')) return feedback;
    return summary;
  });
  try {
    const updated = new Promise<void>(resolve => f.workspace.on('change', () => {
      if (f.store.task(f.task.id).review?.job?.progress) resolve();
    }));
    const published = f.workspace.publish(f.task.id);
    await updated;
    assert.equal(f.workspace.snapshot().tasks[0].status, 'building');
    assert.deepEqual(f.workspace.snapshot().tasks[0].review?.job, { id: 'job', status: 'running', phase: 'build', createdAt: 1234, progress });
    finished = true;
    await published;
    assert.equal(f.store.task(f.task.id).status, 'reviewing');
    assert.equal(f.store.task(f.task.id).pendingBuild, null);
    assert.equal(f.store.task(f.task.id).review?.job?.progress, undefined);
  } finally { f.close(); }
});

function identifiedTurn(run: Run, status = 'inProgress') {
  return { id: 'turn-confirmed', status, items: [{ type: 'userMessage', clientId: run.id }] };
}

const taskModels = [
  { id: 'deep', name: 'Deep', isDefault: true, efforts: ['low', 'high', 'xhigh'], defaultEffort: 'high', serviceTiers: ['priority'] },
  { id: 'small', name: 'Small', isDefault: false, efforts: ['low', 'high'], defaultEffort: 'low' },
];

test('startup connects agents three at a time, and one failing agent leaves the rest their turn', async () => {
  const f = fixture();
  try {
    let active = 0, peak = 0;
    const attempts: AgentId[] = [];
    (f.workspace as any).connectAgent = async (id: AgentId) => {
      attempts.push(id);
      active++; peak = Math.max(peak, active);
      try {
        await new Promise(resolve => setTimeout(resolve, 10));
        // Detection reads PATH; a host whose lookup throws must not stop here.
        if (id === 'claude') throw new Error('Could not read PATH');
      } finally { active--; }
    };
    await f.workspace.connect();
    assert.ok(peak <= 3, `at most three agents connect at once, saw ${peak}`);
    assert.ok(peak > 1, 'the startup fan-out still overlaps work');
    const offered = AGENT_IDS.filter(id => id !== 'collaboration');
    assert.deepEqual([...new Set(attempts.filter(id => id !== 'collaboration'))].sort(), [...offered].sort(),
      'every offered agent is connected even after one of them throws');
    assert.ok(attempts.includes('collaboration'), 'collaboration still connects after the fan-out');
    assert.equal(f.workspace.runtimes.claude?.error, 'Could not read PATH', 'the failure is shown on that agent');
    assert.equal((f.workspace as any).connecting, null, 'the slot is released so Reconnect can run');

    // Reconnect looks again: the failed agent is retried and its error clears.
    attempts.length = 0;
    (f.workspace as any).connectAgent = async (id: AgentId) => { attempts.push(id); f.workspace.runtimes[id].error = null; };
    await f.workspace.connect(true);
    assert.ok(attempts.includes('claude'), 'Reconnect retries the agent that failed');
    assert.equal(f.workspace.runtimes.claude?.error, null);
  } finally { f.close(); }
});

test('late agent events after shutdown never touch the closed database', async () => {
  const f = fixture();
  uncertainRun(f);
  f.close();
  assert.doesNotThrow(() => f.codex.emit('disconnected', new Error('Process exited after shutdown')));
  assert.doesNotThrow(() => f.codex.emit('request', { id: 'late', method: 'item/commandExecution/requestApproval', params: { threadId: 'thread' } }));
  await (f.workspace as any).notification({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'late', status: 'interrupted' } } });
});

test('Claude streamed replies keep explicit state through completion, recovery and interruption', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-stream-state-')), file = path.join(dir, 'state.db');
  const f = fixture(undefined, { file, claude: new FakeCodex() });
  const notify = (method: string, params: object) => (f.workspace as any).notification({ method, params: { threadId: 'thread', turnId: 'turn-new', ...params } }, 'claude');
  const flush = () => (f.workspace as any).flush();
  try {
    f.store.updateTask(f.task.id, { agent: 'claude', status: 'running', turnId: 'turn-new' });
    await notify('item/agentMessage/delta', { itemId: 'msg_reply:1', delta: 'Checking the table.' });
    flush();
    assert.equal(f.store.items(f.task.id)[0].status, 'inProgress');
    await notify('item/completed', { item: { id: 'msg_reply:1', type: 'agentMessage', text: 'Checking the table.' } });
    const first = f.store.items(f.task.id)[0];
    assert.equal(first.status, 'completed');
    // A resumed block can already exist in storage without the new status.
    const second = { ...first, id: `${f.task.id}:turn-new:msg_reply:2`, text: 'Checking', status: undefined, createdAt: first.createdAt + 1 };
    f.store.saveItem(second);
    await notify('item/agentMessage/delta', { itemId: 'msg_reply:2', delta: ' the table.' });
    // Late deltas must not turn a completed item back into an unfinished one.
    await notify('item/agentMessage/delta', { itemId: 'msg_reply:1', delta: '' });
    flush();
    const items = f.store.items(f.task.id);
    assert.deepEqual(items.map(item => item.status), ['completed', 'inProgress']);
    assert.deepEqual(items.map(item => item.text), [first.text, first.text]);
    assert.deepEqual(visibleTimeline(items), items);
    f.store.updateTask(f.task.id, { status: 'interrupted', turnId: null });
    const reloaded = new Store(file);
    try { assert.deepEqual(visibleTimeline(reloaded.items(f.task.id)), items, 'interrupted replies remain visible from persisted data'); }
    finally { reloaded.close(); }
  } finally { f.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Codex defaults come from configuration, including profiles and models outside the catalog', async () => {
  const f = fixture();
  let config: any = { model: 'small' }, configFailure = false, catalogFailure = false;
  (f.codex as any).start = async () => { f.codex.ready = true; };
  f.codex.handler = async method => {
    if (method === 'account/read') return { requiresOpenaiAuth: false };
    if (method === 'config/read') {
      if (configFailure) throw new RpcResponseError('Unsupported method');
      return { config };
    }
    if (method === 'model/list') {
      if (catalogFailure) throw new Error('Catalog unavailable');
      return { data: taskModels.map(m => ({ model: m.id, displayName: m.name, isDefault: m.isDefault })) };
    }
    return {};
  };
  const reconnect = () => (f.workspace as any).connectAgent('codex');
  const defaults = () => f.workspace.runtime.models.filter(m => m.isDefault).map(m => m.id);
  try {
    await reconnect();
    assert.deepEqual(defaults(), ['small'], 'configured model overrides the catalog recommendation');
    assert.deepEqual(f.codex.calls.find(call => call.method === 'config/read')?.params, { includeLayers: false });
    config = { model: 'deep', profile: 'paper', profiles: { paper: { model: 'small' } } };
    await reconnect();
    assert.deepEqual(defaults(), ['small']);
    config = { model: 'custom-model' };
    await reconnect();
    assert.deepEqual(f.workspace.runtime.models.find(m => m.isDefault), { id: 'custom-model', name: 'custom-model', isDefault: true, efforts: [], defaultEffort: null });
    catalogFailure = true;
    await reconnect();
    assert.deepEqual(defaults(), ['custom-model'], 'configuration still works without a catalog');
    catalogFailure = false; config = { model: null };
    await reconnect();
    assert.deepEqual(defaults(), ['deep'], 'the catalog default applies when there is no configured override');
    configFailure = true;
    await reconnect();
    assert.deepEqual(defaults(), [], 'a failed read must not mislabel the catalog recommendation or retain stale defaults');
    assert.equal(f.workspace.runtime.models.length, 2);
    assert.equal(f.workspace.runtime.connected, true);
  } finally { f.close(); }
});

test('new tasks pin the resolved default and send it to both the thread and turn', async () => {
  const f = fixture(async (_method, route) => route === '/api/tasks' ? { worktree: '/unused' } : summary);
  try {
    f.workspace.runtime.models = taskModels.map(m => ({ ...m, isDefault: m.id === 'small' }));
    const input = { id: 'default-model-task-01', projectId: 'paper', title: 'Revise', instructions: 'Revise.', model: '' };
    const created = await f.workspace.createTask(input);
    assert.equal(created.model, 'small');
    const explicit = await f.workspace.createTask({ ...input, id: 'explicit-model-task-01', model: 'deep' });
    assert.equal(explicit.model, 'deep');
    f.workspace.runtime.models = taskModels;
    f.codex.ready = true;
    const run = f.store.runs().find(run => run.taskId === created.id)!;
    (f.workspace as any).active.set(created.id, run);
    await (f.workspace as any).startRun(run);
    assert.equal(f.codex.calls.find(call => call.method === 'thread/start' && !call.params.ephemeral)?.params.model, 'small');
    assert.equal(f.codex.calls.find(call => call.method === 'turn/start' && call.params.clientUserMessageId === run.id)?.params.model, 'small', 'a later default change cannot change the submitted model');
    assert.equal(f.workspace.updateTaskModel(created.id, { model: '' }).model, 'deep', 'resetting an existing task pins the current default');
  } finally { f.close(); }
});

test('task model settings persist, validate capabilities and clear incompatible options', () => {
  const f = fixture();
  try {
    f.workspace.runtime.models = taskModels;
    f.store.updateTask(f.task.id, { model: 'deep', effort: 'xhigh', serviceTier: 'priority', status: 'running', turnId: 'live-turn' });
    const changed = f.workspace.updateTaskModel(f.task.id, { model: 'small' });
    assert.deepEqual([changed.model, changed.effort, changed.serviceTier, changed.status, changed.threadId, changed.turnId], ['small', null, 'default', 'running', 'thread', 'live-turn']);
    assert.equal(f.codex.calls.length, 0, 'changing settings does not interrupt an active turn');
    assert.throws(() => f.workspace.updateTaskModel(f.task.id, { model: 'other-agent-model' }), /available model/);
    assert.throws(() => f.workspace.updateTaskModel(f.task.id, { effort: 'xhigh' }), /reasoning effort/);
    assert.throws(() => f.workspace.updateTaskModel(f.task.id, { serviceTier: 'priority' }), /This speed is not available/);
    f.workspace.updateTaskModel(f.task.id, { effort: 'high' });
    assert.equal(f.workspace.updateTaskModel(f.task.id, { effort: '' }).effort, null);
    f.store.updateTask(f.task.id, { status: 'deleting' });
    assert.throws(() => f.workspace.updateTaskModel(f.task.id, { effort: 'low' }), /deleted/);
  } finally { f.close(); }
});

test('a turn records its usage and completion under the model it started with when the model changes mid-turn', async () => {
  const f = fixture(async (_method, route) => route === '/api/tasks' ? { worktree: '/unused' } : summary);
  try {
    f.workspace.runtime.models = taskModels;
    f.codex.ready = true;
    f.store.updateTask(f.task.id, { model: 'deep', status: 'queued' });
    const run: Run = { id: 'model-snapshot-run', taskId: f.task.id, requestKey: 'model-snapshot', prompt: 'Revise.', status: 'queued', createdAt: Date.now(), finishedAt: null };
    f.store.saveRun(run);
    (f.workspace as any).active.set(f.task.id, run);
    await (f.workspace as any).startRun(run);
    f.workspace.updateTaskModel(f.task.id, { model: 'small' });
    const usage = { total: { totalTokens: 1200, inputTokens: 1000, cachedInputTokens: 400, outputTokens: 200, reasoningOutputTokens: 50 }, last: { totalTokens: 1200, inputTokens: 1000, cachedInputTokens: 400, outputTokens: 200, reasoningOutputTokens: 50 } };
    f.codex.emit('notification', { method: 'thread/tokenUsage/updated', params: { threadId: 'thread', turnId: 'turn-new', tokenUsage: usage } });
    f.codex.emit('notification', { method: 'turn/usage', params: { threadId: 'thread', usage: { input: 300, output: 40, total: 340 } } });
    f.codex.emit('notification', { method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn-new', status: 'completed' } } });
    for (let i = 0; i < 5; i++) await tick();
    const events = f.store.activityEvents().filter(event => event.taskId === f.task.id);
    assert.deepEqual(events.filter(event => event.kind === 'token_usage').map(event => event.model), ['deep', 'deep']);
    const turn = events.find(event => event.kind === 'agent_turn');
    assert.equal(turn?.data.status, 'completed');
    assert.equal(turn?.model, 'deep');
    assert.equal(f.store.task(f.task.id).model, 'small', 'the next turn uses the new choice');
  } finally { f.close(); }
});

test('a task cannot reset to an unknown default and silently keep its previous model', () => {
  const f = fixture();
  try {
    f.workspace.runtime.models = taskModels.map(model => ({ ...model, isDefault: false }));
    f.store.updateTask(f.task.id, { model: 'small' });
    assert.throws(() => f.workspace.updateTaskModel(f.task.id, { model: '' }), /Choose an available model/);
    assert.equal(f.store.task(f.task.id).model, 'small');
    assert.equal(f.workspace.updateTaskModel(f.task.id, { effort: '' }).model, 'small', 'other settings remain editable');
    f.workspace.runtime.models = taskModels;
    assert.equal(f.workspace.updateTaskModel(f.task.id, { model: '' }).model, 'deep');
  } finally { f.close(); }
});

test('a loaded task uses its changed model and the selected model default effort', async () => {
  const f = fixture();
  try {
    f.workspace.runtime.models = taskModels;
    f.store.updateTask(f.task.id, { model: 'deep', effort: 'xhigh' });
    await f.workspace.enqueue(f.task.id, 'Continue.', 'model-change', false);
    f.workspace.updateTaskModel(f.task.id, { model: 'small', effort: '' });
    f.codex.ready = true;
    await tick();
    const call = f.codex.calls.find(call => call.method === 'turn/start');
    assert.equal(call?.params.model, 'small'); assert.equal(call?.params.effort, 'low');
    assert.equal(call?.params.threadId, 'thread');
    assert.ok(!f.codex.calls.some(call => call.method === 'thread/start' || call.method === 'thread/resume'));
  } finally { f.close(); }
});

test('changing settings during thread resume preserves the next turn choice', async () => {
  const f = fixture(), gate = deferred<any>();
  try {
    f.workspace.runtime.models = taskModels;
    f.store.updateTask(f.task.id, { model: 'deep', effort: 'xhigh' });
    (f.workspace as any).loaded.clear();
    f.codex.handler = async method => method === 'thread/resume' ? gate.promise : { turn: { id: 'turn-new' } };
    f.codex.ready = true;
    await f.workspace.enqueue(f.task.id, 'Continue.', 'resume-model-change', false);
    await tick();
    assert.ok(f.codex.calls.some(call => call.method === 'thread/resume'));
    f.workspace.updateTaskModel(f.task.id, { model: 'small', effort: 'low' });
    gate.resolve({ thread: { id: 'thread' }, model: 'deep' });
    await tick();
    assert.deepEqual([f.store.task(f.task.id).model, f.store.task(f.task.id).effort], ['small', 'low']);
    const turn = f.codex.calls.find(call => call.method === 'turn/start');
    assert.deepEqual([turn?.params.model, turn?.params.effort], ['deep', 'xhigh']);
  } finally { gate.resolve({ thread: { id: 'thread' } }); f.close(); }
});

const pendingReview: PendingReview = { route: '/api/tasks/p-task/decide', body: { id: 'decision-123', action: 'accept', round: 1, changes: ['change-1'] }, previousStatus: 'reviewing' };
const pageState = { csrf: 'test', task: 'p-task', title: 'Task', closed: false, state: 'reviewing', latest: 1, round: 1, revision: 'revision', decisions: { 'change-1': 'accepted' }, comments: {}, undo: null, job: null };

test('manual source saves track the existing build and never ask AI to repair compilation', async () => {
  const gate = deferred<{ status: string; error: string }>();
  const f = fixture(async (_method, route) => route.includes('/jobs/') ? gate.promise : summary);
  try {
    const state = { ...pageState, job: { id: 'source-job', status: 'queued' } };
    await f.workspace.reviewWrite(f.task.id, true, async () => state, { route: '/api/tasks/p-task/source', body: { id: 'source-save' } });
    assert.equal(f.store.task(f.task.id).status, 'building');
    assert.equal(f.store.task(f.task.id).pendingReview, null);
    assert.equal(f.store.task(f.task.id).pendingBuild?.job, 'source-job');
    assert.equal(f.store.task(f.task.id).pendingBuild?.sendBack, false);
    assert.equal(await f.workspace.reviewWrite(f.task.id, true, async () => 'reviewed'), 'reviewed');
    gate.resolve({ status: 'failed', error: 'The revised document could not be compiled.' });
    for (let i = 0; i < 20 && f.store.task(f.task.id).status === 'building'; i++) await tick();
    assert.equal(f.store.task(f.task.id).status, 'failed');
    assert.equal(f.store.runs().length, 0);
    assert.equal(f.calls.some(call => call.route.endsWith('/publish')), false);
  } finally { f.close(); }
});

test("undoing an accept of an earlier round tracks the build of the round it inserts; other undos build nothing", async () => {
  const gate = deferred<{ status: string; round: number }>();
  const f = fixture(async (_method, route) => route.includes('/jobs/') ? gate.promise : summary);
  try {
    const undo = { route: '/api/tasks/p-task/undo', body: { id: 'accept-before-round' } };
    await f.workspace.reviewWrite(f.task.id, true, async () => ({ ...pageState, restored: ['c001'] }), undo);
    assert.equal(f.store.task(f.task.id).status, 'reviewing');
    assert.equal(f.store.task(f.task.id).pendingBuild ?? null, null);
    await f.workspace.reviewWrite(f.task.id, true, async () => ({ ...pageState, restored: ['c001'], republished: true, job: { id: 'undo-job', status: 'queued' } }), undo);
    assert.equal(f.store.task(f.task.id).status, 'building');
    assert.equal(f.store.task(f.task.id).pendingBuild?.job, 'undo-job');
    assert.equal(f.store.task(f.task.id).pendingBuild?.sendBack, false);
    gate.resolve({ status: 'done', round: 3 });
    for (let i = 0; i < 20 && f.store.task(f.task.id).status === 'building'; i++) await tick();
    assert.equal(f.store.task(f.task.id).status, 'reviewing');
    assert.equal(f.calls.some(call => call.route.endsWith('/publish')), false);
  } finally { gate.resolve({ status: 'done', round: 3 }); f.close(); }
});

for (const status of ['done', 'failed']) test(`a source save during a build survives the older job becoming ${status}`, async () => {
  const old = deferred<unknown>(), next = deferred<unknown>(), started = deferred<void>(), followed = deferred<void>();
  const f = fixture(async (_method, route) => {
    if (route.endsWith('/publish')) return { job: 'old-job' };
    if (route.endsWith('/jobs/old-job')) { started.resolve(); return old.promise; }
    if (route.endsWith('/jobs/new-job')) { followed.resolve(); return next.promise; }
    if (route.includes('/feedback')) return feedback;
    return { ...summary, ready: 1 };
  });
  try {
    const publishing = f.workspace.publish(f.task.id);
    await started.promise;
    await f.workspace.reviewWrite(f.task.id, true, async () => ({ ...pageState, job: { id: 'new-job', status: 'queued' } }), { route: '/api/tasks/p-task/source', body: { id: 'new-save' } });
    old.resolve({ status, round: 1, error: 'The revised document could not be compiled.' });
    await followed.promise;
    assert.equal(f.store.task(f.task.id).pendingBuild?.job, 'new-job');
    assert.equal(f.store.task(f.task.id).status, 'building');
    assert.equal(f.store.task(f.task.id).review?.ready, 1);
    next.resolve({ status: 'done', round: 2 });
    await publishing;
    assert.equal(f.store.task(f.task.id).status, 'reviewing');
    assert.equal(f.store.task(f.task.id).pendingBuild, null);
    assert.equal(f.calls.filter(call => call.route.endsWith('/publish')).length, 1);
  } finally { old.resolve({ status: 'done' }); next.resolve({ status: 'done' }); f.close(); }
});

for (const status of ['done', 'failed']) test(`a source save during the build after the agent's turn keeps that turn's result and repair (${status})`, async () => {
  const old = deferred<unknown>(), started = deferred<void>();
  const f = fixture(async (_method, route) => {
    if (route.endsWith('/publish')) return { job: 'old-job' };
    if (route.endsWith('/jobs/old-job')) { started.resolve(); return old.promise; }
    if (route.endsWith('/jobs/new-job')) return status === 'done' ? { status: 'done', outcome: 'published', round: 2 } : { status: 'failed', error: 'The revised document could not be compiled.', details: ['! Undefined control sequence.'] };
    if (route.includes('/feedback')) return feedback;
    return { ...summary, round: 2 };
  });
  try {
    const run: Run = { id: 'agent-run', taskId: f.task.id, requestKey: 'agent-request', prompt: 'Revise.', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 0 };
    f.store.saveRun(run);
    const publishing = f.workspace.publish(f.task.id, run);
    await started.promise;
    await f.workspace.reviewWrite(f.task.id, true, async () => ({ ...pageState, job: { id: 'new-job', status: 'queued' } }), { route: '/api/tasks/p-task/source', body: { id: 'new-save' } });
    assert.deepEqual(f.store.task(f.task.id).pendingBuild?.runs, ['agent-run'], "the newer build still carries the agent's turn");
    assert.equal(f.store.task(f.task.id).pendingBuild?.sendBack, true);
    old.resolve({ status: 'done', outcome: 'published', round: 1 });
    await publishing;
    if (status === 'done') {
      assert.equal(f.store.runByKey('agent-request')?.reviewRound, 2, "the turn's result is the round that has its changes");
      assert.equal(f.store.task(f.task.id).status, 'reviewing');
    } else {
      assert.ok(f.store.runByKey('build-fix-new-job'), 'a build the turn broke goes back to the agent');
      assert.equal(f.store.task(f.task.id).status, 'queued');
    }
  } finally { old.resolve({ status: 'done' }); f.close(); }
});

test('recovering a lost source save resumes its build before queued agent work', async () => {
  const gate = deferred<{ status: string }>();
  const server = await reviewServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ ...pageState, job: { id: 'source-job', status: 'running' } }));
  });
  const f = fixture(async (_method, route) => route.includes('/jobs/') ? gate.promise : summary, { reviewUrl: server.url });
  try {
    f.store.updateTask(f.task.id, { status: 'uncertain', pendingReview: { route: '/api/tasks/p-task/source', body: { id: 'saved-edit' }, previousStatus: 'reviewing' } });
    await f.workspace.reconcile(f.task.id);
    assert.equal(f.store.task(f.task.id).pendingReview, null);
    assert.equal(f.store.task(f.task.id).status, 'building');
    assert.equal(f.store.task(f.task.id).pendingBuild?.job, 'source-job');
    gate.resolve({ status: 'done' });
    for (let i = 0; i < 20 && f.store.task(f.task.id).status === 'building'; i++) await tick();
    assert.equal(f.store.task(f.task.id).status, 'reviewing');
  } finally { f.close(); await server.close(); }
});

async function reviewServer(handler: (request: IncomingMessage, response: ServerResponse, body: any) => void | Promise<void>) {
  const calls: { route: string; body: any; token: string | string[] | undefined }[] = [];
  const server = createServer(async (request, response) => {
    try {
      let text = '';
      for await (const chunk of request) text += chunk;
      const body = text ? JSON.parse(text) : undefined;
      calls.push({ route: request.url!, body, token: request.headers['x-review-token'] });
      await handler(request, response, body);
    } catch { response.destroy(); }
  });
  const port = await listenForFetch(server);
  return { calls, url: `http://127.0.0.1:${port}`, async close() { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); } };
}

test('enqueue preserves a newer building status after feedback loading yields', async () => {
  const gate = deferred<typeof feedback>();
  const f = fixture(async () => gate.promise);
  try {
    const pending = f.workspace.enqueue(f.task.id, 'Revise the wording.', 'request');
    await tick();
    f.store.updateTask(f.task.id, { status: 'building' });
    gate.resolve(feedback);
    const run = await pending;
    assert.equal(f.store.task(f.task.id).status, 'building');
    assert.equal(f.store.runByKey(run.requestKey)?.status, 'queued');
  } finally { f.close(); }
});

test('concurrent retries with one request key persist only one run and message', async () => {
  const gate = deferred<typeof feedback>();
  const f = fixture(async () => gate.promise);
  try {
    const first = f.workspace.enqueue(f.task.id, 'Revise once.', 'same-request');
    const retry = f.workspace.enqueue(f.task.id, 'Revise once.', 'same-request');
    gate.resolve(feedback);
    const [a, b] = await Promise.all([first, retry]);
    assert.equal(a.id, b.id);
    assert.equal(f.store.runs().length, 1);
    assert.equal(f.store.items(f.task.id).length, 1);
  } finally { f.close(); }
});

test('parallel distinct messages queue cleanly in FIFO order without overwriting each other', async () => {
  const gate = deferred<typeof feedback>();
  const f = fixture(async () => gate.promise);
  try {
    const first = f.workspace.enqueue(f.task.id, 'First instruction.', 'first');
    const second = f.workspace.enqueue(f.task.id, 'Second instruction.', 'second');
    const results = Promise.allSettled([first, second]);
    gate.resolve(feedback);
    const settled = await results;
    assert.equal(settled.filter(result => result.status === 'fulfilled').length, 2);
    assert.equal(f.store.runs().length, 2);
    assert.equal(f.store.items(f.task.id).length, 1);
    const snap = f.workspace.snapshot().tasks.find(t => t.id === f.task.id);
    assert.equal(snap?.queuedRuns?.length, 1);
    assert.equal(snap?.queuedRuns?.[0]?.text, 'Second instruction.');
  } finally { f.close(); }
});

test('a review write reserves the worktree until it finishes', async () => {
  const gate = deferred<void>();
  const f = fixture();
  try {
    f.codex.ready = true;
    const writing = f.workspace.reviewWrite(f.task.id, true, () => gate.promise);
    await f.workspace.enqueue(f.task.id, 'Next revision.', 'next', false);
    await tick();
    assert.equal(f.codex.calls.length, 0);
    assert.throws(() => f.workspace.publish(f.task.id));
    await assert.rejects(f.workspace.reviewWrite(f.task.id, true, async () => {}));
    gate.resolve();
    await writing;
    await tick();
    assert.equal(f.codex.calls.filter(call => call.method === 'turn/start').length, 1);
    assert.equal(f.store.task(f.task.id).status, 'running');
  } finally { gate.resolve(); f.close(); }
});

test('publication rejects duplicate builds and delays the next agent turn while allowing review writes', async () => {
  const gate = deferred<{ status: string }>();
  const f = fixture(async (_method, route) => route.includes('/jobs/') ? gate.promise : route.endsWith('/publish') ? { job: 'job' } : summary);
  try {
    f.codex.ready = true;
    const building = f.workspace.publish(f.task.id);
    assert.throws(() => f.workspace.publish(f.task.id));
    assert.equal(await f.workspace.reviewWrite(f.task.id, true, async () => 'reviewed'), 'reviewed');
    await f.workspace.enqueue(f.task.id, 'Next revision.', 'next', false);
    await tick();
    assert.equal(f.codex.calls.length, 0);
    assert.equal(f.store.task(f.task.id).status, 'building');
    gate.resolve({ status: 'done' });
    await building;
    await tick();
    assert.equal(f.codex.calls.filter(call => call.method === 'turn/start').length, 1);
  } finally { gate.resolve({ status: 'done' }); f.close(); }
});

// A deferred task whose agent is in the middle of a turn.
async function agentTurn(f: ReturnType<typeof fixture>) {
  f.store.updateTask(f.task.id, { deferred: true });
  f.codex.ready = true;
  await f.workspace.enqueue(f.task.id, 'Revise the introduction.', 'turn', false);
  await tick(); await tick();
  assert.equal(f.store.task(f.task.id).status, 'running');
  return () => (f.workspace as any).notification({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn-new', status: 'completed' } } });
}
const accept = { route: '/api/tasks/p-task/decide', body: { id: 'accept-during-turn', action: 'accept', round: 1, changes: ['change-1'] } };

test('accepting during the agent\'s turn leaves it running, and the build after the turn waits for the accept', async () => {
  const gate = deferred<typeof pageState>();
  const f = fixture();
  try {
    const complete = await agentTurn(f);
    await assert.rejects(f.workspace.reviewWrite(f.task.id, true, async () => pageState, { ...accept, body: { ...accept.body, action: 'reject' } }), /agent is editing this task's files/);
    const accepting = f.workspace.reviewWrite(f.task.id, true, () => gate.promise, accept, true);
    assert.equal(f.store.task(f.task.id).status, 'running');
    assert.equal(f.store.task(f.task.id).pendingReview?.previousStatus, 'interrupted', 'a restart during the turn leaves it interrupted');
    await assert.rejects(f.workspace.reviewWrite(f.task.id, true, async () => pageState, accept, true), /already in progress/);
    // The turn ends while the accept is still being written.
    const completed = complete();
    for (let i = 0; i < 5; i++) await tick();
    assert.equal(f.store.task(f.task.id).status, 'building');
    assert.equal(f.calls.some(call => call.route.endsWith('/publish')), false, 'the build waits for the accept');
    gate.resolve(pageState);
    assert.deepEqual(await accepting, pageState);
    await completed;
    assert.equal(f.calls.filter(call => call.route.endsWith('/publish')).length, 1);
    assert.equal(f.store.task(f.task.id).status, 'reviewing');
    assert.equal(f.store.task(f.task.id).pendingReview, null);
  } finally { gate.resolve(pageState); f.close(); }
});

test('an accept the review engine did not confirm during the turn holds the build until Check status replays it', async () => {
  const server = await reviewServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(pageState));
  });
  const f = fixture(undefined, { reviewUrl: server.url });
  try {
    const complete = await agentTurn(f);
    await assert.rejects(f.workspace.reviewWrite(f.task.id, true, async () => { throw new Error('fetch failed'); }, accept, true));
    assert.equal(f.store.task(f.task.id).status, 'running', 'the agent keeps its turn');
    assert.ok(f.store.task(f.task.id).pendingReview);
    await assert.rejects(f.workspace.reviewWrite(f.task.id, true, async () => pageState, { ...accept, body: { ...accept.body, id: 'another' } }, true), /already in progress/);
    await complete();
    assert.equal(f.store.task(f.task.id).status, 'uncertain');
    assert.equal(f.store.task(f.task.id).pendingReview?.previousStatus, 'building');
    assert.ok(f.store.task(f.task.id).pendingBuild, 'the build is kept for after the check');
    assert.equal(f.calls.some(call => call.route.endsWith('/publish')), false);
    await f.workspace.reconcile(f.task.id);
    assert.deepEqual(server.calls.map(call => call.body?.id), ['accept-during-turn'], 'Check status replays the same action');
    for (let i = 0; i < 20 && f.store.task(f.task.id).status !== 'reviewing'; i++) await tick();
    assert.equal(f.calls.filter(call => call.route.endsWith('/publish')).length, 1);
    assert.equal(f.store.task(f.task.id).status, 'reviewing');
    assert.equal(f.store.task(f.task.id).pendingReview, null);
  } finally { f.close(); await server.close(); }
});

test('an unconfirmed accept from a turn that was interrupted asks for Check status, then returns to interrupted', async () => {
  const server = await reviewServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(pageState));
  });
  const f = fixture(undefined, { reviewUrl: server.url });
  try {
    await agentTurn(f);
    await assert.rejects(f.workspace.reviewWrite(f.task.id, true, async () => { throw new Error('fetch failed'); }, accept, true));
    await (f.workspace as any).notification({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn-new', status: 'interrupted' } } });
    assert.equal(f.store.task(f.task.id).status, 'uncertain');
    await f.workspace.reconcile(f.task.id);
    assert.equal(f.store.task(f.task.id).status, 'interrupted');
    assert.equal(f.store.task(f.task.id).pendingReview, null);
    assert.equal(f.calls.some(call => call.route.endsWith('/publish')), false);
  } finally { f.close(); await server.close(); }
});

// A build whose job finishes once `finish` resolves, with an engine that
// confirms a replayed review action.
async function buildWithReplay(outcome: { status: string; error?: string }) {
  const job = deferred<void>();
  let done = false;
  void job.promise.then(() => { done = true; });
  const server = await reviewServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(pageState));
  });
  const f = fixture(async (_method, route) => {
    if (route.endsWith('/publish')) return { job: 'job' };
    if (route.includes('/jobs/')) return done ? { ...outcome, round: 1 } : { status: 'running', phase: 'build' };
    if (route.includes('/feedback')) return feedback;
    return summary;
  }, { reviewUrl: server.url });
  const building = f.workspace.publish(f.task.id);
  await tick();
  assert.equal(f.store.task(f.task.id).status, 'building');
  return { f, server, building, finish: async () => { job.resolve(); await building; }, async close() { job.resolve(); await building.catch(() => {}); f.close(); await server.close(); } };
}
const decide = { route: '/api/tasks/p-task/decide', body: { id: 'during-build', action: 'accept', round: 1, changes: ['change-1'] } };

for (const outcome of [{ status: 'done' }, { status: 'failed', error: 'The revised document could not be compiled.' }]) test(`a decision the engine did not confirm during a build asks for Check status once the build is ${outcome.status}`, async () => {
  const b = await buildWithReplay(outcome);
  const { f } = b;
  try {
    await assert.rejects(f.workspace.reviewWrite(f.task.id, true, async () => { throw new Error('fetch failed'); }, decide));
    assert.equal(f.store.task(f.task.id).status, 'building', 'the build keeps its status; its end asks to check the action');
    await b.finish();
    assert.equal(f.store.task(f.task.id).status, 'uncertain');
    assert.equal(f.store.task(f.task.id).pendingReview?.previousStatus, outcome.status === 'done' ? 'reviewing' : 'failed');
    await f.workspace.reconcile(f.task.id);
    assert.deepEqual(b.server.calls.map(call => call.body?.id), ['during-build'], 'Check status replays the same action');
    assert.equal(f.store.task(f.task.id).pendingReview, null);
    assert.equal(f.store.task(f.task.id).status, outcome.status === 'done' ? 'reviewing' : 'failed');
    if (outcome.error) assert.match(f.store.task(f.task.id).error || '', /could not be compiled/, 'the build error is shown again after the check');
    else assert.equal(f.store.task(f.task.id).error, null);
    assert.equal(await f.workspace.reviewWrite(f.task.id, true, async () => 'next decision'), 'next decision');
  } finally { await b.close(); }
});

test('a decision whose response is lost after the build ended returns to the status the build reached', async () => {
  const b = await buildWithReplay({ status: 'done' });
  const { f } = b;
  const lost = deferred<void>();
  try {
    const writing = f.workspace.reviewWrite(f.task.id, true, async () => { await lost.promise; throw new Error('fetch failed'); }, decide);
    await b.finish();
    assert.equal(f.store.task(f.task.id).status, 'reviewing');
    lost.resolve();
    await assert.rejects(writing);
    assert.equal(f.store.task(f.task.id).status, 'uncertain');
    assert.equal(f.store.task(f.task.id).pendingReview?.previousStatus, 'reviewing', 'not the building status the write started in');
    await f.workspace.reconcile(f.task.id);
    assert.equal(f.store.task(f.task.id).status, 'reviewing');
    assert.equal(f.store.task(f.task.id).pendingReview, null);
  } finally { lost.resolve(); await b.close(); }
});

for (const ending of ['disconnected', 'failed', 'interrupted'] as const) test(`steps still running when a turn is ${ending} show as stopped`, async () => {
  const f = fixture();
  try {
    await agentTurn(f);
    f.store.saveItem({ id: 'search', taskId: f.task.id, type: 'tool', text: 'grep prop:rounds', status: 'inProgress', createdAt: Date.now() });
    f.store.saveItem({ id: 'read', taskId: f.task.id, type: 'tool', text: 'read main.tex', status: 'completed', createdAt: Date.now() });
    if (ending === 'disconnected') f.codex.emit('disconnected', new Error('closed'));
    else if (ending === 'failed') (f.workspace as any).failRun((f.workspace as any).active.get(f.task.id), new Error('The agent could not start.'));
    else await (f.workspace as any).notification({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn-new', status: 'interrupted' } } });
    assert.deepEqual(['search', 'read'].map(id => f.store.item(f.task.id, id)!.status), ['interrupted', 'completed']);
  } finally { f.close(); }
});

for (const ending of ['disconnected', 'failed to start'] as const) test(`an accept the engine did not confirm asks for Check status when the agent ${ending}`, async () => {
  const server = await reviewServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(pageState));
  });
  const f = fixture(undefined, { reviewUrl: server.url });
  try {
    await agentTurn(f);
    await assert.rejects(f.workspace.reviewWrite(f.task.id, true, async () => { throw new Error('fetch failed'); }, accept, true));
    assert.equal(f.store.task(f.task.id).status, 'running');
    const run = (f.workspace as any).active.get(f.task.id) as Run;
    if (ending === 'disconnected') f.codex.emit('disconnected', new Error('closed'));
    else (f.workspace as any).failRun(run, new Error('The agent could not start.'));
    const expected = ending === 'disconnected' ? 'interrupted' : 'failed';
    assert.equal(f.store.task(f.task.id).status, 'uncertain');
    assert.equal(f.store.task(f.task.id).pendingReview?.previousStatus, expected);
    await f.workspace.reconcile(f.task.id);
    assert.deepEqual(server.calls.map(call => call.body?.id), ['accept-during-turn']);
    assert.equal(f.store.task(f.task.id).status, expected);
    assert.equal(f.store.task(f.task.id).pendingReview, null);
    assert.match(f.store.task(f.task.id).error || '', ending === 'disconnected' ? /disconnected/ : /could not start/);
  } finally { f.close(); await server.close(); }
});

test('Check status replays an unconfirmed review action whatever the task status, once no write is in flight', async () => {
  const server = await reviewServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(pageState));
  });
  const f = fixture(undefined, { reviewUrl: server.url });
  try {
    f.store.updateTask(f.task.id, { status: 'reviewing', pendingReview });
    await f.workspace.reconcile(f.task.id);
    assert.deepEqual(server.calls.map(call => call.body?.id), ['decision-123']);
    assert.equal(f.store.task(f.task.id).pendingReview, null);
    assert.equal(f.store.task(f.task.id).status, 'reviewing');
  } finally { f.close(); await server.close(); }
});

test('while a round compiles its changed chapters, its new version is announced once, so the whole paper compiles meanwhile', async () => {
  let polls = 0;
  const f = fixture(async (_method, route) => route.includes('/jobs/')
    ? ++polls < 3 ? { status: 'running', phase: 'build', revision: 'a1b2c3' } : { status: 'done', outcome: 'published', round: 1 }
    : route.endsWith('/publish') ? { job: 'job' } : summary);
  try {
    const announced: [string, string][] = [];
    f.workspace.on('publishing', (taskId: string, revision: string) => announced.push([taskId, revision]));
    await f.workspace.publish(f.task.id);
    assert.equal(polls, 3);
    assert.deepEqual(announced, [[f.task.id, 'a1b2c3']]);
  } finally { f.close(); }
});

test('a round lists indirect changes only when Settings track them', async () => {
  const f = fixture();
  try {
    const sent = () => f.calls.filter(call => call.route.endsWith('/publish')).map(call => (call.body as { indirect?: boolean }).indirect);
    await f.workspace.publish(f.task.id);
    f.workspace.indirectChanges = () => true;
    await f.workspace.publish(f.task.id);
    assert.deepEqual(sent(), [false, true]);
  } finally { f.close(); }
});

test('publication records each completed run result once and treats no new edits as no result', async () => {
  let round = 2, outcome = 'published';
  const f = fixture(async (_method, route) => route.includes('/jobs/') ? { status: 'done', outcome, round } : route.endsWith('/publish') ? { job: 'job' } : { ...summary, round });
  try {
    const run: Run = { id: 'finished-notes', taskId: f.task.id, requestKey: 'notes', prompt: 'Revise the notes.', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 0 };
    f.store.saveRun(run);
    f.store.saveRun({ ...run, id: 'legacy-notes', requestKey: 'legacy', reviewRound: undefined });
    await f.workspace.publish(f.task.id);
    assert.equal(f.store.runByKey('notes')?.reviewRound, 2);
    assert.equal(f.store.runByKey('legacy')?.reviewRound, undefined, 'a new build cannot claim historical requests');
    round = 3;
    await f.workspace.publish(f.task.id);
    assert.equal(f.store.runByKey('notes')?.reviewRound, 2, 'later proposals cannot replace the original result');
    f.store.saveRun({ ...run, id: 'ignored-notes', requestKey: 'ignored' });
    outcome = 'unchanged';
    await f.workspace.publish(f.task.id);
    assert.equal(f.store.runByKey('ignored')?.reviewRound, null, 'an ignored request must not point at an older proposal');
  } finally { f.close(); }
});

test('comments remain available during an active turn while file decisions are blocked', async () => {
  const f = fixture();
  try {
    f.store.updateTask(f.task.id, { status: 'running', turnId: 'turn-new' });
    (f.workspace as any).active.set(f.task.id, { id: 'run' });
    assert.equal(await f.workspace.reviewWrite(f.task.id, false, async () => 'comment saved'), 'comment saved');
    await assert.rejects(f.workspace.reviewWrite(f.task.id, true, async () => {}));
    assert.throws(() => f.workspace.publish(f.task.id));
  } finally { f.close(); }
});

test('a lost publish response retries the same persisted request and links its result', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let submissions = 0;
  const f = fixture(async (_method, route, body) => {
    if (route.endsWith('/publish')) {
      assert.equal((body as any).requestId, f.store.task(f.task.id).pendingBuild?.requestId);
      if (++submissions === 1) throw new TypeError('fetch failed');
      return { job: 'recovered' };
    }
    if (route.includes('/jobs/')) return { status: 'done', round: 2 };
    return { ...summary, round: 2 };
  });
  try {
    f.store.saveRun({ id: 'run', taskId: f.task.id, requestKey: 'request', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 0 });
    const publishing = f.workspace.publish(f.task.id);
    await tick();
    assert.equal(f.store.task(f.task.id).status, 'building');
    t.mock.timers.tick(1500);
    await publishing;
    const writes = f.calls.filter(call => call.route.endsWith('/publish'));
    assert.equal(writes.length, 2);
    assert.deepEqual(writes[0].body, writes[1].body);
    assert.equal(f.store.task(f.task.id).status, 'reviewing');
    assert.equal(f.store.task(f.task.id).pendingBuild, null);
    assert.equal(f.store.runByKey('request')?.reviewRound, 2);
  } finally { f.close(); }
});

test('an extended connection outage preserves the job and Check status recovers without publishing again', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let online = false;
  const f = fixture(async (_method, route) => {
    if (route.endsWith('/publish')) return { job: 'existing' };
    if (route.includes('/jobs/')) {
      if (!online) throw new TypeError('fetch failed');
      return { status: 'done', round: 1 };
    }
    return summary;
  });
  try {
    const publishing = f.workspace.publish(f.task.id);
    for (const delay of [1500, 3000, 6000]) { await tick(); t.mock.timers.tick(delay); }
    await publishing;
    assert.equal(f.store.task(f.task.id).status, 'uncertain');
    assert.equal(f.store.task(f.task.id).pendingBuild?.job, 'existing');
    assert.match(f.store.task(f.task.id).error!, /Check status/);
    assert.throws(() => f.workspace.publish(f.task.id), /busy/);
    online = true;
    await f.workspace.reconcile(f.task.id);
    await tick();
    assert.equal(f.store.task(f.task.id).status, 'reviewing');
    assert.equal(f.calls.filter(call => call.route.endsWith('/publish')).length, 1);
    assert.equal(f.codex.calls.length, 0);
  } finally { f.close(); }
});

test('restart recovery resumes a saved job and preserves original run links while allowing review writes', async () => {
  const gate = deferred<{ status: string; round: number }>();
  const f = fixture(async (_method, route) => route.includes('/jobs/') ? gate.promise : summary);
  try {
    f.store.saveRun({ id: 'old', taskId: f.task.id, requestKey: 'old', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 0 });
    f.store.updateTask(f.task.id, { status: 'building', pendingBuild: { requestId: 'saved', job: 'existing', runs: ['old'], sendBack: false, restarts: 0 } });
    f.store.recover();
    const recovering = f.workspace.resumeBuild(f.task.id);
    await tick();
    assert.equal(await f.workspace.resumeBuild(f.task.id), false);
    assert.equal(await f.workspace.reviewWrite(f.task.id, true, async () => 'reviewed'), 'reviewed');
    gate.resolve({ status: 'done', round: 3 });
    assert.equal(await recovering, true);
    assert.equal(f.store.runByKey('old')?.reviewRound, 3);
    assert.equal(f.store.task(f.task.id).status, 'reviewing');
    assert.equal(f.calls.some(call => call.method === 'POST'), false);
  } finally { gate.resolve({ status: 'done', round: 3 }); f.close(); }
});

test('legacy fetch-failed tasks recover their completed PDF round without rerunning the agent', async () => {
  const f = fixture();
  try {
    f.store.updateTask(f.task.id, { status: 'failed', error: 'fetch failed', review: { ...summary, round: null, job: { id: 'existing', status: 'running', phase: 'render' } } });
    assert.equal(await f.workspace.resumeBuild(f.task.id), true);
    assert.equal(f.store.task(f.task.id).status, 'reviewing');
    assert.equal(f.store.task(f.task.id).review?.round, 1);
    assert.equal(f.calls.some(call => call.method === 'POST'), false);
    assert.equal(f.codex.calls.length, 0);
  } finally { f.close(); }
});

test('shutdown during polling leaves a durable job that a new workspace resumes', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-build-recovery-'));
  const file = path.join(folder, 'state.sqlite');
  const gate = deferred<{ status: string }>();
  const f = fixture(async (_method, route) => route.includes('/jobs/') ? gate.promise : route.endsWith('/publish') ? { job: 'durable-job' } : summary, { file });
  const publishing = f.workspace.publish(f.task.id);
  await tick();
  f.workspace.close();
  gate.resolve({ status: 'done' });
  await publishing;
  f.store.close();
  const store = new Store(file);
  const review: ReviewClient = { url: 'http://unused', token: '', get: async <T>(route: string) => (route.includes('/jobs/') ? { status: 'done' } : summary) as T, post: async () => { throw new Error('Must not republish'); } };
  const workspace = new Workspace(store, new FakeCodex() as unknown as Codex, async () => review);
  try {
    store.recover();
    assert.equal(store.task(f.task.id).pendingBuild?.job, 'durable-job');
    await workspace.resumeBuild(f.task.id);
    assert.equal(store.task(f.task.id).status, 'reviewing');
    assert.equal(store.task(f.task.id).pendingBuild, null);
  } finally { workspace.close(); store.close(); fs.rmSync(folder, { recursive: true, force: true }); }
});

test('a service-restart failure rebuilds only once; compiler errors never trigger a connection retry', async () => {
  for (const error of ['The review server restarted during the build.', 'The comparison baseline could not be compiled.']) {
    let submits = 0;
    const f = fixture(async (_method, route) => {
      if (route.endsWith('/publish')) return { job: `job-${++submits}` };
      if (route.includes('/jobs/')) return { status: 'failed', error };
      return summary;
    });
    try {
      await f.workspace.publish(f.task.id);
      assert.equal(submits, error.includes('restarted') ? 2 : 1);
      assert.equal(f.store.task(f.task.id).status, 'failed');
      assert.equal(f.store.task(f.task.id).pendingBuild, null);
      assert.equal(f.store.task(f.task.id).error, error);
      const writes = f.calls.filter(call => call.route.endsWith('/publish'));
      if (writes.length === 2) assert.notDeepEqual(writes[0].body, writes[1].body);
    } finally { f.close(); }
  }
});

test('canceling queued feedback leaves it available for the next submission', async () => {
  const f = fixture();
  try {
    await f.workspace.enqueue(f.task.id, 'Apply the review comments.', 'first');
    assert.equal(f.store.task(f.task.id).feedbackCursor, 0);
    await f.workspace.interrupt(f.task.id);
    assert.equal(f.store.runByKey('first')?.status, 'interrupted');
    const retry = await f.workspace.enqueue(f.task.id, 'Apply the review comments.', 'retry');
    assert.match(retry.prompt, /Preserve the boundary condition/);
    assert.equal(f.store.task(f.task.id).feedbackCursor, 0);
    const afters = f.calls.filter(call => call.route.includes('/feedback')).map(call => new URL(call.route, 'http://unused').searchParams.get('after'));
    assert.ok(afters.length >= 2 && afters.every(after => after === '0'), afters.join());
  } finally { f.close(); }
});

test('unsent review feedback includes decisions and excludes feedback already queued for Codex', async () => {
  const items = [{ id: 3, kind: 'comment' }, { id: 5, kind: 'reject' }, { id: 7, kind: 'comment' }];
  const f = fixture(async (_method, route) => {
    if (!route.includes('/feedback')) return summary;
    const after = Number(new URL(route, 'http://unused').searchParams.get('after'));
    const feedback = items.filter(item => item.id > after);
    return { cursor: feedback.at(-1)?.id ?? after, feedback };
  });
  try {
    await f.workspace.refresh(f.task.id);
    assert.equal(f.store.task(f.task.id).review?.unsent, 3);
    await f.workspace.enqueue(f.task.id, 'Address the comments.', 'send');
    await f.workspace.refresh(f.task.id);
    assert.equal(f.store.task(f.task.id).review?.unsent, 0);
    await f.workspace.interrupt(f.task.id);
    await f.workspace.refresh(f.task.id);
    assert.equal(f.store.task(f.task.id).review?.unsent, 3, 'Pausing a queued message returns its decisions and comments to the unsent count');
  } finally { f.close(); }
});

test('accept-only, reject-only and undo feedback can be sent without comments', async () => {
  for (const kind of ['accept', 'reject', 'undo', 'note']) {
    const items = [{ id: 7, kind, round: 1, changes: ['change-1'] }];
    const f = fixture(async (_method, route) => {
      if (!route.includes('/feedback')) return { state: 'done', round: 1, counts: { pending: 0, accepted: kind === 'accept' ? 1 : 0, rejected: kind === 'reject' ? 1 : 0, commented: 0 } };
      const after = Number(new URL(route, 'http://unused').searchParams.get('after'));
      return { cursor: Math.max(after, 7), feedback: items.filter(item => item.id > after) };
    });
    try {
      await f.workspace.refresh(f.task.id);
      assert.equal(f.store.task(f.task.id).review?.unsent, 1, kind);
      const run = await f.workspace.enqueue(f.task.id, 'Continue from the review decisions.', 'send-decisions');
      assert.match(run.prompt, new RegExp(`"kind": "${kind}"`));
      assert.equal(run.feedbackCursor, 7);
      assert.equal((await f.workspace.enqueue(f.task.id, 'Continue from the review decisions.', 'send-decisions')).id, run.id);
      await f.workspace.refresh(f.task.id);
      assert.equal(f.store.task(f.task.id).review?.unsent, 0, kind);
      await f.workspace.interrupt(f.task.id);
      f.store.updateTask(f.task.id, { feedbackCursor: 7 });
      await f.workspace.refresh(f.task.id);
      assert.equal(f.store.task(f.task.id).review?.unsent, 0, 'Delivered feedback stays hidden');
    } finally { f.close(); }
  }
});

test('renaming a task changes only its title and is blocked during deletion', () => {
  const f = fixture();
  try {
    const renamed = f.workspace.renameTask(f.task.id, 'Clarify the abstract');
    assert.equal(renamed.title, 'Clarify the abstract');
    assert.equal(f.store.task(f.task.id).instructions, f.task.instructions);
    f.store.updateTask(f.task.id, { status: 'deleting' });
    assert.throws(() => f.workspace.renameTask(f.task.id, 'Another title'), /being deleted/);
  } finally { f.close(); }
});

test('archiving survives a restart, retains task history and review, and restores idempotently', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-archive-'));
  const file = path.join(dir, 'state.db'), f = fixture(undefined, { file });
  try {
    f.store.updateTask(f.task.id, { review: summary, delivery: { mode: 'commit', accepted: 'text', commit: 'abc', branch: 'main' } });
    f.store.saveItem({ id: 'message', taskId: f.task.id, type: 'user', text: 'Keep this conversation.', createdAt: 1 });
    const before = f.store.task(f.task.id), items = f.store.items(f.task.id);
    const archived = f.workspace.archiveTask(f.task.id, true);
    assert.ok(archived.archivedAt);
    assert.deepEqual({ ...archived, archivedAt: undefined, updatedAt: before.updatedAt }, { ...before, archivedAt: undefined });
    assert.deepEqual(f.workspace.archiveTask(f.task.id, true), archived);
    await f.workspace.refresh(f.task.id);
    assert.equal(f.store.task(f.task.id).archivedAt, archived.archivedAt, 'review updates preserve the archive');
    const reopened = new Store(file);
    try {
      reopened.recover();
      assert.equal(reopened.task(f.task.id).archivedAt, archived.archivedAt);
      assert.deepEqual(reopened.items(f.task.id), items);
      assert.deepEqual(reopened.task(f.task.id).delivery, before.delivery);
    } finally { reopened.close(); }
    const restored = f.workspace.archiveTask(f.task.id, false);
    assert.equal(restored.archivedAt, null);
    assert.deepEqual(f.workspace.archiveTask(f.task.id, false), restored);
    assert.deepEqual(f.store.items(f.task.id), items);
    assert.equal(f.calls.some(call => call.method === 'POST'), false, 'archiving never writes to the review engine');
    f.store.updateTask(f.task.id, { status: 'running' });
    assert.equal(f.workspace.archiveTask(f.task.id, true).status, 'running', 'archiving does not interrupt a running task');
    f.store.updateTask(f.task.id, { status: 'deleting' });
    assert.throws(() => f.workspace.archiveTask(f.task.id, false), /being deleted/);
  } finally { f.close(); fs.rmSync(dir, { recursive: true }); }
});

test('legacy navigation requests do not archive completed tasks; explicit archiving and follow-ups still work', async () => {
  const f = fixture();
  try {
    const finished = { state: 'done', round: 1, counts: { accepted: 1 }, unsent: 1, comments: 0, files: [] };
    f.store.updateTask(f.task.id, { review: { ...finished, state: 'revise', counts: { commented: 1 }, comments: 1 } });
    assert.equal(f.workspace.archiveTask(f.task.id, true, true).archivedAt, undefined, 'a comment still waits for the agent');
    f.store.updateTask(f.task.id, { review: finished });
    assert.equal(f.workspace.archiveTask(f.task.id, true, true).archivedAt, undefined);
    f.store.updateTask(f.task.id, { mode: 'review', review: { ...finished, round: null } });
    assert.equal(f.workspace.archiveTask(f.task.id, true, true).archivedAt, undefined, 'opening the PDF is not an archive action');
    f.store.updateTask(f.task.id, { mode: 'edit' });
    assert.ok(f.workspace.archiveTask(f.task.id, true).archivedAt);
    await f.workspace.enqueue(f.task.id, 'One more pass on the abstract.', 'follow-up');
    assert.equal(f.store.task(f.task.id).archivedAt, null, 'a follow-up brings the task back');
    assert.equal(f.store.task(f.task.id).status, 'queued');
    assert.equal(f.workspace.archiveTask(f.task.id, true, true).archivedAt, null, 'new work keeps it listed');
    assert.ok(f.workspace.archiveTask(f.task.id, true).archivedAt, 'the author can still archive it by hand');
  } finally { f.close(); }
});

test('renaming a paper changes only its display name', () => {
  const f = fixture();
  try {
    const renamed = f.workspace.renameProject(f.task.projectId, 'Small Steps');
    assert.equal(renamed.name, 'Small Steps');
    assert.deepEqual(f.store.project(f.task.projectId), { id: f.task.projectId, name: 'Small Steps', path: '/unused', createdAt: 1 });
    assert.throws(() => f.workspace.renameProject('missing', 'Other'), /not found/);
  } finally { f.close(); }
});

test('feedback is marked delivered only after turn start is acknowledged', async () => {
  const ack = deferred<{ turn: { id: string } }>();
  const f = fixture();
  try {
    f.codex.handler = async () => ack.promise;
    f.codex.ready = true;
    await f.workspace.enqueue(f.task.id, 'Apply the review comments.', 'request');
    await tick();
    assert.equal(f.store.task(f.task.id).feedbackCursor, 0);
    ack.resolve({ turn: { id: 'turn-new' } });
    await tick();
    assert.equal(f.store.task(f.task.id).feedbackCursor, 7);
  } finally { ack.resolve({ turn: { id: 'turn-new' } }); f.close(); }
});

test('old completion and failure callbacks cannot finalize a newer active run', async () => {
  const f = fixture();
  try {
    const run: Run = { id: 'new-run', taskId: f.task.id, requestKey: 'new-request', prompt: 'New instruction.', status: 'running', createdAt: 1, finishedAt: null };
    f.store.saveRun(run);
    f.store.updateTask(f.task.id, { status: 'running', turnId: 'turn-new' });
    (f.workspace as any).active.set(f.task.id, run);
    await (f.workspace as any).notification({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn-old', status: 'completed' } } });
    (f.workspace as any).failRun({ ...run, id: 'old-run' }, new Error('Late failure'));
    assert.equal(f.store.task(f.task.id).status, 'running');
    assert.equal(f.store.task(f.task.id).turnId, 'turn-new');
    assert.equal(f.store.runByKey('new-request')?.status, 'running');
    assert.equal((f.workspace as any).active.get(f.task.id)?.id, run.id);
    assert.equal(f.calls.length, 0);
  } finally { f.close(); }
});

test('a fast completion before the turn/start response is applied to its owning run', async () => {
  const ack = deferred<{ turn: { id: string } }>();
  const f = fixture();
  try {
    f.codex.handler = async () => ack.promise;
    f.codex.ready = true;
    await f.workspace.enqueue(f.task.id, 'Small revision.', 'request', false);
    await tick();
    await (f.workspace as any).notification({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn-fast', status: 'completed' } } });
    assert.equal(f.store.runByKey('request')?.status, 'running');
    ack.resolve({ turn: { id: 'turn-fast' } });
    await tick();
    assert.equal(f.store.runByKey('request')?.status, 'completed');
    assert.equal(f.store.task(f.task.id).status, 'reviewing');
    assert.equal(f.calls.filter(call => call.route.endsWith('/publish')).length, 1);
    assert.equal((f.workspace as any).active.has(f.task.id), false);
  } finally { ack.resolve({ turn: { id: 'turn-fast' } }); f.close(); }
});

test('pause invalidates a message still loading feedback before it reaches the queue', async () => {
  const gate = deferred<typeof feedback>();
  const f = fixture(async () => gate.promise);
  try {
    const pending = f.workspace.enqueue(f.task.id, 'Delayed instruction.', 'request');
    const rejected = assert.rejects(pending);
    await tick();
    await f.workspace.interrupt(f.task.id);
    gate.resolve(feedback);
    await rejected;
    assert.equal(f.store.task(f.task.id).status, 'interrupted');
    assert.equal(f.store.runs().length, 0);
    assert.equal(f.store.items(f.task.id).length, 0);
  } finally { gate.resolve(feedback); f.close(); }
});

test('an uncertain turn/start outcome retains its worktree reservation', async () => {
  const f = fixture();
  try {
    f.codex.handler = async () => { throw new Error('Codex request timed out: turn/start'); };
    f.codex.ready = true;
    const run = await f.workspace.enqueue(f.task.id, 'Possibly started instruction.', 'request', false);
    await tick();
    assert.equal(f.store.task(f.task.id).status, 'uncertain');
    assert.equal(f.store.runByKey('request')?.status, 'uncertain');
    assert.equal((f.store.task(f.task.id) as any).pendingRunId, run.id);
    await assert.rejects(f.workspace.reviewWrite(f.task.id, true, async () => {}));
    assert.throws(() => f.workspace.publish(f.task.id));
    await assert.rejects(f.workspace.enqueue(f.task.id, 'A later instruction.', 'next', false));
    await tick();
    assert.equal(f.codex.calls.filter(call => call.method === 'turn/start').length, 1);
  } finally { f.close(); }
});

test('an explicit turn/start rejection safely releases its reservation', async () => {
  const f = fixture();
  try {
    f.codex.handler = async () => { throw new RpcResponseError('Model is unavailable.'); };
    f.codex.ready = true;
    await f.workspace.enqueue(f.task.id, 'Rejected revision.', 'request', false);
    await tick();
    assert.equal(f.store.task(f.task.id).status, 'failed');
    assert.equal(f.store.task(f.task.id).pendingRunId, null);
    assert.equal(f.store.runByKey('request')?.status, 'failed');
    assert.equal((f.workspace as any).active.has(f.task.id), false);
    assert.equal(await f.workspace.reviewWrite(f.task.id, true, async () => 'allowed'), 'allowed');
  } finally { f.close(); }
});

test('reconcile restores a persisted active turn by its message identity and replays its input request', async () => {
  const f = fixture();
  try {
    const run = uncertainRun(f, false);
    const request = { id: 23, method: 'item/tool/requestUserInput', params: { threadId: 'thread', turnId: 'turn-confirmed', questions: [{ id: 'scope', question: 'Which section?' }] } };
    (f.workspace as any).earlyRequests.set(f.task.id, [request]);
    f.codex.handler = async () => ({ thread: { status: { type: 'active' }, turns: [identifiedTurn(run)] } });
    const task = await f.workspace.reconcile(f.task.id);
    assert.equal(task.status, 'waiting_input');
    assert.equal(task.turnId, 'turn-confirmed');
    assert.equal(task.pendingRunId, null);
    assert.equal(task.feedbackCursor, 7);
    assert.equal(f.store.runByKey(run.requestKey)?.status, 'running');
    assert.equal((f.workspace as any).active.get(f.task.id)?.id, run.id);
    assert.equal(f.workspace.requests.size, 1);
    assert.equal(f.codex.calls[0].method, 'thread/read');
    assert.equal(f.codex.calls[0].params.includeTurns, true);
    await assert.rejects(f.workspace.reviewWrite(f.task.id, true, async () => {}));
  } finally { f.close(); }
});

test('reconcile finalizes an identified completed turn and builds its review once', async () => {
  const f = fixture();
  try {
    const run = uncertainRun(f);
    f.codex.handler = async () => ({ thread: { status: { type: 'idle' }, turns: [identifiedTurn(run, 'completed')] } });
    await Promise.all([f.workspace.reconcile(f.task.id), f.workspace.reconcile(f.task.id)]);
    assert.equal(f.store.task(f.task.id).status, 'reviewing');
    assert.equal(f.store.task(f.task.id).turnId, null);
    assert.equal(f.store.task(f.task.id).pendingRunId, null);
    assert.equal(f.store.runByKey(run.requestKey)?.status, 'completed');
    assert.equal(f.calls.filter(call => call.route.endsWith('/publish')).length, 1);
    assert.equal((f.workspace as any).active.has(f.task.id), false);
  } finally { f.close(); }
});

test('reconcile cannot adopt an unrelated turn or unlock a missing pending turn', async () => {
  const f = fixture();
  try {
    const run = uncertainRun(f, false);
    f.codex.handler = async () => ({ thread: { status: { type: 'idle' }, turns: [identifiedTurn({ ...run, id: 'unrelated-run' }, 'completed')] } });
    await assert.rejects(f.workspace.reconcile(f.task.id), /not confirmed/);
    assert.equal(f.store.task(f.task.id).status, 'uncertain');
    assert.equal(f.store.task(f.task.id).pendingRunId, run.id);
    assert.equal(f.store.task(f.task.id).feedbackCursor, 0);
    assert.equal(f.store.runByKey(run.requestKey)?.status, 'uncertain');
    await assert.rejects(f.workspace.reviewWrite(f.task.id, true, async () => {}));
    assert.throws(() => f.workspace.publish(f.task.id));
    assert.equal(f.calls.length, 0);
  } finally { f.close(); }
});

test('reconcile recognizes a persisted known turn even when its user item is absent', async () => {
  const f = fixture();
  try {
    const run = uncertainRun(f, false);
    f.store.updateTask(f.task.id, { turnId: 'known-turn' });
    f.codex.handler = async () => ({ thread: { status: { type: 'notLoaded' }, turns: [{ id: 'known-turn', status: 'inProgress', items: [] }] } });
    await f.workspace.reconcile(f.task.id);
    assert.equal(f.store.task(f.task.id).status, 'interrupted');
    assert.equal(f.store.runByKey(run.requestKey)?.status, 'interrupted');
    assert.equal((f.workspace as any).active.has(f.task.id), false);
    assert.equal(f.calls.length, 0);
  } finally { f.close(); }
});

test('reconcile preserves a completion received while reading an older in-progress snapshot', async () => {
  const read = deferred<any>();
  const f = fixture();
  try {
    const run = uncertainRun(f);
    f.codex.handler = async () => read.promise;
    const checking = f.workspace.reconcile(f.task.id);
    await (f.workspace as any).notification({ method: 'turn/completed', params: { threadId: 'thread', turn: identifiedTurn(run, 'completed') } });
    read.resolve({ thread: { status: { type: 'active' }, turns: [identifiedTurn(run)] } });
    await checking;
    assert.equal(f.store.runByKey(run.requestKey)?.status, 'completed');
    assert.equal(f.store.task(f.task.id).status, 'reviewing');
    assert.equal(f.calls.filter(call => call.route.endsWith('/publish')).length, 1);
  } finally { read.resolve({ thread: { turns: [] } }); f.close(); }
});

test('a stale request resolution cannot replace uncertain status with running', async () => {
  const f = fixture();
  try {
    uncertainRun(f);
    await (f.workspace as any).notification({ method: 'serverRequest/resolved', params: { threadId: 'thread', requestId: 999 } });
    assert.equal(f.store.task(f.task.id).status, 'uncertain');
    assert.equal(f.store.task(f.task.id).turnId, null);
    await assert.rejects(f.workspace.enqueue(f.task.id, 'Do not restart yet.', 'next', false));
  } finally { f.close(); }
});

test('an input request resolved before turn/start acknowledgement is not replayed', async () => {
  const ack = deferred<{ turn: { id: string } }>();
  const f = fixture();
  try {
    f.codex.handler = async () => ack.promise;
    f.codex.ready = true;
    await f.workspace.enqueue(f.task.id, 'Small revision.', 'request', false);
    await tick();
    (f.workspace as any).serverRequest({ id: 31, method: 'item/tool/requestUserInput', params: { threadId: 'thread', turnId: 'turn-new', questions: [{ id: 'scope', question: 'Which section?' }] } });
    await (f.workspace as any).notification({ method: 'serverRequest/resolved', params: { threadId: 'thread', requestId: 31 } });
    ack.resolve({ turn: { id: 'turn-new' } });
    await tick();
    assert.equal(f.workspace.requests.size, 0);
    assert.equal(f.store.task(f.task.id).status, 'running');
  } finally { ack.resolve({ turn: { id: 'turn-new' } }); f.close(); }
});

test('an ambiguous review write keeps queued edits reserved until the decision is confirmed', async () => {
  const gate = deferred<void>();
  const f = fixture();
  try {
    f.codex.ready = true;
    const writing = f.workspace.reviewWrite(f.task.id, true, async () => { await gate.promise; throw new Error('Review response was lost.'); }, pendingReview);
    const rejected = assert.rejects(writing, /lost/);
    assert.deepEqual(f.store.task(f.task.id).pendingReview, pendingReview);
    const run = await f.workspace.enqueue(f.task.id, 'Next revision.', 'next', false);
    gate.resolve();
    await rejected;
    await tick();
    assert.equal(f.store.task(f.task.id).status, 'uncertain');
    assert.deepEqual(f.store.task(f.task.id).pendingReview, pendingReview);
    assert.equal(f.store.runByKey(run.requestKey)?.status, 'queued');
    assert.equal(f.codex.calls.length, 0);
    await assert.rejects(f.workspace.enqueue(f.task.id, 'Another revision.', 'later', false));
    await assert.rejects(f.workspace.reviewWrite(f.task.id, true, async () => {}));
    assert.throws(() => f.workspace.publish(f.task.id));
    assert.equal(await f.workspace.reviewWrite(f.task.id, false, async () => 'comment saved'), 'comment saved');
  } finally { gate.resolve(); f.close(); }
});

test('restart recovery preserves the exact pending review and prevents a persisted queue from starting', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-review-recovery-'));
  const file = path.join(folder, 'state.sqlite');
  const f = fixture(undefined, { file });
  let restarted: Store | undefined;
  let workspace: Workspace | undefined;
  try {
    const queued = await f.workspace.enqueue(f.task.id, 'Waiting revision.', 'queued', false);
    f.store.updateTask(f.task.id, { pendingReview });
    f.close();
    restarted = new Store(file);
    restarted.recover();
    const codex = new FakeCodex();
    codex.ready = true;
    workspace = new Workspace(restarted, codex as unknown as Codex);
    workspace.runtime.authenticated = true;
    await (workspace as any).drain();
    assert.equal(restarted.task(f.task.id).status, 'uncertain');
    assert.deepEqual(restarted.task(f.task.id).pendingReview, pendingReview);
    assert.equal(restarted.runByKey(queued.requestKey)?.status, 'queued');
    assert.equal(codex.calls.length, 0);
    await assert.rejects(workspace.reviewWrite(f.task.id, true, async () => {}));
    assert.throws(() => workspace!.publish(f.task.id));
  } finally { workspace?.close(); restarted?.close(); fs.rmSync(folder, { recursive: true, force: true }); }
});

test('checking a lost review response replays its original identity exactly once and resumes queued work', async () => {
  const applied = new Set<string>();
  let mutations = 0;
  const server = await reviewServer((request, response, body) => {
    const fresh = !applied.has(body.id);
    if (fresh) { applied.add(body.id); mutations++; request.socket.destroy(); return; }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(pageState));
  });
  const f = fixture(undefined, { reviewUrl: server.url });
  try {
    const writing = f.workspace.reviewWrite(f.task.id, true, async () => {
      const response = await fetch(server.url + pendingReview.route, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Review-Token': 'test' }, body: JSON.stringify(pendingReview.body) });
      return response.json();
    }, pendingReview);
    const rejected = assert.rejects(writing);
    await f.workspace.enqueue(f.task.id, 'Waiting revision.', 'queued', false);
    await rejected;
    assert.equal(f.store.task(f.task.id).status, 'uncertain');
    const task = await f.workspace.reconcile(f.task.id);
    assert.equal(task.pendingReview, null);
    assert.equal(task.status, 'queued');
    assert.equal(mutations, 1);
    assert.deepEqual(server.calls.map(call => ({ route: call.route, body: call.body, token: call.token })), Array(2).fill({ route: pendingReview.route, body: pendingReview.body, token: 'test' }));
    f.codex.ready = true;
    await (f.workspace as any).drain();
    await tick();
    assert.equal(f.store.task(f.task.id).status, 'running');
    assert.equal(f.codex.calls.filter(call => call.method === 'turn/start').length, 1);
  } finally { f.close(); await server.close(); }
});

test('every queued task starts at once, with no limit on how many run together', async () => {
  const f = fixture();
  try {
    const ids = [f.task.id];
    for (let i = 1; i < 5; i++) {
      const task = { ...f.task, id: `task-${i}`, name: `p-task-${i}`, threadId: `thread-${i}` };
      f.store.saveTask(task);
      (f.workspace as any).loaded.add(task.threadId);
      ids.push(task.id);
    }
    for (const id of ids) await f.workspace.enqueue(id, 'Revise this section.', `request-${id}`, false);
    f.codex.ready = true;
    await (f.workspace as any).drain();
    await tick();
    assert.deepEqual(ids.map(id => f.store.task(id).status), Array(5).fill('running'));
    assert.equal(f.codex.calls.filter(call => call.method === 'turn/start').length, 5);
  } finally { f.close(); }
});

test('concurrent review status checks cannot replay the decision twice', async t => {
  const received = deferred<void>(), release = deferred<void>();
  const server = await reviewServer(async (_request, response) => {
    received.resolve();
    await release.promise;
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(pageState));
  });
  t.after(() => server.close());
  const f = fixture(undefined, { reviewUrl: server.url });
  try {
    f.store.updateTask(f.task.id, { status: 'uncertain', pendingReview });
    const checking = f.workspace.reconcile(f.task.id);
    await received.promise;
    await assert.rejects(f.workspace.reconcile(f.task.id), /still being checked/);
    await assert.rejects(f.workspace.reviewWrite(f.task.id, true, async () => {}));
    release.resolve();
    await checking;
    assert.equal(server.calls.length, 1);
    assert.equal(f.store.task(f.task.id).status, 'reviewing');
  } finally { release.resolve(); f.close(); }
});

test('an already-applied undo is checked using the same action ID without undoing another action', async t => {
  const pendingUndo: PendingReview = { route: '/api/tasks/p-task/undo', body: { id: 'already-undone-action' }, previousStatus: 'interrupted' };
  let otherUndone = false;
  const server = await reviewServer((_request, response, body) => {
    if (body.id === 'other-action') otherUndone = true;
    response.writeHead(400, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ error: 'Nothing to undo here any more. Reload the page.' }));
  });
  t.after(() => server.close());
  const f = fixture(undefined, { reviewUrl: server.url });
  try {
    f.store.updateTask(f.task.id, { status: 'uncertain', pendingReview: pendingUndo });
    const task = await f.workspace.reconcile(f.task.id);
    assert.deepEqual(server.calls[0].body, pendingUndo.body);
    assert.equal(otherUndone, false);
    assert.equal(task.status, 'interrupted');
    assert.equal(task.pendingReview, null);
    assert.match(task.error!, /Nothing to undo/);
    assert.equal(await f.workspace.reviewWrite(f.task.id, true, async () => 'allowed'), 'allowed');
  } finally { f.close(); }
});

test('review status checks retain uncertainty for transport, authentication, and malformed responses', async t => {
  const cases = [
    { name: 'disconnected transport', status: 0, body: '' },
    { name: 'unauthenticated response', status: 401, body: JSON.stringify({ error: 'Sign in.' }) },
    { name: 'forbidden response', status: 403, body: JSON.stringify({ error: 'Expired token.' }) },
    { name: 'server failure', status: 500, body: JSON.stringify({ error: 'Internal error.' }) },
    { name: 'invalid JSON', status: 200, body: '<html>Unavailable</html>' },
    { name: 'unrecognized success', status: 200, body: '{}' },
    { name: 'wrong task success', status: 200, body: JSON.stringify({ ...pageState, task: 'another-task' }) },
    { name: 'unrecognized business error', status: 400, body: JSON.stringify({ message: 'Unavailable.' }) },
  ];
  for (const entry of cases) await t.test(entry.name, async () => {
    const server = await reviewServer((request, response) => {
      if (!entry.status) { request.socket.destroy(); return; }
      response.writeHead(entry.status, { 'Content-Type': 'application/json' });
      response.end(entry.body);
    });
    const f = fixture(undefined, { reviewUrl: server.url });
    try {
      f.store.updateTask(f.task.id, { status: 'uncertain', pendingReview });
      await assert.rejects(f.workspace.reconcile(f.task.id));
      assert.equal(f.store.task(f.task.id).status, 'uncertain');
      assert.deepEqual(f.store.task(f.task.id).pendingReview, pendingReview);
      await assert.rejects(f.workspace.enqueue(f.task.id, 'Do not start yet.', 'next', false));
      await assert.rejects(f.workspace.reviewWrite(f.task.id, true, async () => {}));
      assert.throws(() => f.workspace.publish(f.task.id));
    } finally { f.close(); await server.close(); }
  });
});

const finishResponse = { task: 'p-task', finished: true, changed_files: [], discarded: {} };
const deletionReview = async (_method: string, route: string) => route.endsWith('/state') ? pageState : finishResponse;

test('deletion rejects active, queued, building, uncertain, and reserved tasks without engine writes', async t => {
  for (const status of ['running', 'waiting_input', 'queued', 'building', 'uncertain'] as const) await t.test(status, async () => {
    const f = fixture(deletionReview);
    try {
      f.store.updateTask(f.task.id, { status });
      await assert.rejects(f.workspace.deleteTask(f.task.id), /Pause the task/);
      assert.equal(f.store.task(f.task.id).status, status);
      assert.equal(f.calls.length, 0);
    } finally { f.close(); }
  });
  for (const reservation of ['active', 'publishing', 'reviewWrites', 'pendingReview', 'queued-run', 'preparing']) await t.test(reservation, async () => {
    const f = fixture(deletionReview);
    try {
      if (reservation === 'active') (f.workspace as any).active.set(f.task.id, { id: 'run' });
      else if (reservation === 'pendingReview') f.store.updateTask(f.task.id, { pendingReview });
      else if (reservation === 'queued-run') {
        await f.workspace.enqueue(f.task.id, 'Queued instruction.', 'queued', false);
        f.store.updateTask(f.task.id, { status: 'reviewing' });
      } else if (reservation === 'preparing') (f.workspace as any).preparing.set(f.task.id, new Promise(() => {}));
      else (f.workspace as any)[reservation].add(f.task.id);
      await assert.rejects(f.workspace.deleteTask(f.task.id));
      assert.equal(f.calls.length, 0);
    } finally { f.close(); }
  });
});

test('deletion ends the task conversation before the engine removes its worktree, even when that fails', async () => {
  for (const fails of [false, true]) {
    const order: string[] = [];
    const f = fixture(async (method, route) => { order.push(route); return deletionReview(method, route); });
    try {
      f.codex.handler = async method => {
        order.push(method);
        if (fails) throw new Error('Codex is not connected.');
        return {};
      };
      assert.deepEqual(await f.workspace.deleteTask(f.task.id), { ok: true });
      assert.deepEqual(order, [...fails ? ['thread/archive', 'thread/unsubscribe'] : ['thread/archive'], '/api/tasks/p-task/state', '/api/tasks/p-task/finish']);
      assert.deepEqual(f.codex.calls.find(call => call.method === 'thread/archive')?.params, { threadId: 'thread' });
      assert.equal(f.store.tasks().length, 0);
    } finally { f.close(); }
  }
});

for (const hasThread of [false, true]) test(`deletion waits for worktree release ${hasThread ? 'with' : 'without'} a thread ID`, async () => {
  const f = fixture(deletionReview), stopped = deferred<void>();
  let attempts = 0, archived = false;
  try {
    f.store.updateTask(f.task.id, { agent: 'codebuddy', threadId: hasThread ? f.task.threadId : null });
    f.workspace.agents.codebuddy.closeWorktree = async cwd => {
      assert.equal(cwd, f.task.worktree);
      attempts++;
      if (attempts === 1) throw new Error('CodeBuddy did not exit.');
      await stopped.promise;
    };
    f.workspace.agents.codebuddy.closeThread = async () => { archived = true; throw new Error('Archive unavailable'); };
    await assert.rejects(f.workspace.deleteTask(f.task.id), /CodeBuddy did not exit/);
    assert.equal(archived, false);
    assert.equal(f.calls.length, 0, 'the engine must not remove a worktree still owned by an agent');
    assert.equal(f.store.task(f.task.id).status, 'deleting');
    assert.match(f.store.task(f.task.id).error!, /CodeBuddy did not exit/);
    const retry = f.workspace.deleteTask(f.task.id);
    await tick();
    assert.equal(archived, false, 'archiving follows successful worktree release');
    assert.equal(f.calls.length, 0, 'retry must also await process exit');
    stopped.resolve();
    assert.deepEqual(await retry, { ok: true });
    assert.equal(archived, hasThread);
    assert.equal(f.store.tasks().length, 0);
  } finally { stopped.resolve(); f.close(); }
});

test('deletion waits for every pending comment and then removes only the selected task', async () => {
  const first = deferred<void>(), second = deferred<void>();
  const f = fixture(deletionReview);
  try {
    const other: Task = { ...f.task, id: 'other-task', name: 'p-other', threadId: 'other-thread' };
    f.store.saveTask(other);
    const run: Run = { id: 'old-run', taskId: f.task.id, requestKey: 'old-request', prompt: 'Earlier work.', status: 'completed', createdAt: 1, finishedAt: 2 };
    f.store.saveRun(run);
    f.store.saveRun({ ...run, id: 'other-run', taskId: other.id, requestKey: 'other-request' });
    f.store.saveItem({ id: 'old-item', taskId: f.task.id, type: 'assistant', text: 'Earlier answer.', createdAt: 1 });
    f.store.saveItem({ id: 'other-item', taskId: other.id, type: 'assistant', text: 'Keep this answer.', createdAt: 1 });
    (f.workspace as any).liveItems.set('late-item', { id: 'late-item', taskId: f.task.id, type: 'assistant', text: 'A late delta.', createdAt: 2 });
    const a = f.workspace.reviewWrite(f.task.id, false, () => first.promise);
    const b = f.workspace.reviewWrite(f.task.id, false, () => second.promise);
    await assert.rejects(f.workspace.deleteTask(f.task.id));
    first.resolve(); await a;
    await assert.rejects(f.workspace.deleteTask(f.task.id));
    second.resolve(); await b;
    assert.deepEqual(await f.workspace.deleteTask(f.task.id), { ok: true });
    (f.workspace as any).flush();
    assert.deepEqual(f.store.tasks().map(task => task.id), [other.id]);
    assert.deepEqual(f.store.runs().map(run => run.id), ['other-run']);
    assert.deepEqual(f.store.items(f.task.id), []);
    assert.equal(f.store.items(other.id)[0].text, 'Keep this answer.');
    assert.equal(f.store.projects().length, 1);
    assert.equal(f.store.taskDeleted(f.task.id), true);
    assert.deepEqual(f.calls.filter(call => call.method === 'POST'), [{ method: 'POST', route: '/api/tasks/p-task/finish', body: { force: true } }]);
    const callCount = f.calls.length;
    assert.deepEqual(await f.workspace.deleteTask(f.task.id), { ok: true });
    assert.equal(f.calls.length, callCount);
  } finally { first.resolve(); second.resolve(); f.close(); }
});

test('in-flight deletion blocks all task mutations and a duplicate deletion request', async () => {
  const gate = deferred<typeof finishResponse>();
  const f = fixture(async (_method, route) => route.endsWith('/state') ? pageState : gate.promise);
  try {
    const deleting = f.workspace.deleteTask(f.task.id);
    assert.equal(f.store.task(f.task.id).status, 'deleting');
    await assert.rejects(f.workspace.enqueue(f.task.id, 'Not allowed.', 'new', false));
    await assert.rejects(f.workspace.reviewWrite(f.task.id, true, async () => {}));
    await assert.rejects(f.workspace.reviewWrite(f.task.id, false, async () => {}));
    await assert.rejects(f.workspace.interrupt(f.task.id));
    await assert.rejects(f.workspace.reconcile(f.task.id));
    assert.throws(() => f.workspace.publish(f.task.id));
    await assert.rejects(f.workspace.deleteTask(f.task.id), /already in progress/);
    await (f.workspace as any).notification({ method: 'item/agentMessage/delta', params: { threadId: 'thread', turnId: 'old-turn', itemId: 'late', delta: 'Ignore this stale output.' } });
    gate.resolve(finishResponse);
    await deleting;
    (f.workspace as any).flush();
    assert.equal(f.store.tasks().length, 0);
    assert.equal(f.store.items(f.task.id).length, 0);
  } finally { gate.resolve(finishResponse); f.close(); }
});

test('feedback that finishes after deletion cannot recreate runs or history', async () => {
  const gate = deferred<typeof feedback>();
  const f = fixture(async (method, route) => route.includes('/feedback') ? gate.promise : deletionReview(method, route));
  try {
    const queued = f.workspace.enqueue(f.task.id, 'Delayed instructions.', 'delayed');
    const rejected = assert.rejects(queued, /Task not found/);
    await tick();
    await f.workspace.deleteTask(f.task.id);
    gate.resolve(feedback);
    await rejected;
    assert.equal(f.store.tasks().length, 0);
    assert.equal(f.store.runs().length, 0);
    assert.equal(f.store.items(f.task.id).length, 0);
  } finally { gate.resolve(feedback); f.close(); }
});

test('lost finish responses stay reserved across restart and retry confirms closed identity', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-delete-recovery-'));
  const file = path.join(folder, 'state.sqlite');
  let closed = false, finishCalls = 0;
  const f = fixture(async (_method, route) => {
    if (route.endsWith('/state')) return { ...pageState, closed };
    finishCalls++; closed = true;
    throw new Error('The finish response was lost.');
  }, { file });
  let reopened: Store | undefined, workspace: Workspace | undefined;
  try {
    await assert.rejects(f.workspace.deleteTask(f.task.id), /lost/);
    assert.equal(f.store.task(f.task.id).status, 'deleting');
    f.close();
    reopened = new Store(file); reopened.recover();
    assert.equal(reopened.task(f.task.id).status, 'deleting');
    assert.match(reopened.task(f.task.id).error!, /restarted during deletion/);
    const review: ReviewClient = { url: 'http://unused', token: 'test', get: async <T>() => ({ ...pageState, closed }) as T, post: async () => { finishCalls++; throw new Error('A closed task must not be finished again.'); } };
    workspace = new Workspace(reopened, new FakeCodex() as unknown as Codex, async () => review);
    await assert.rejects(workspace.enqueue(f.task.id, 'Do not resume.', 'next', false));
    await workspace.deleteTask(f.task.id);
    assert.equal(reopened.tasks().length, 0);
    assert.equal(finishCalls, 1);
    assert.equal(reopened.taskDeleted(f.task.id), true);
  } finally { workspace?.close(); reopened?.close(); fs.rmSync(folder, { recursive: true, force: true }); }
});

test('unconfirmed deletion never treats a malformed or foreign engine response as completion', async t => {
  for (const entry of [
    { name: 'missing state identity', state: { closed: true } },
    { name: 'foreign closed state', state: { ...pageState, task: 'another-task', closed: true } },
    { name: 'invalid closed flag', state: { ...pageState, closed: 'true' } },
    { name: 'missing finish identity', state: pageState, finish: { finished: true } },
    { name: 'foreign finish identity', state: pageState, finish: { task: 'another-task', finished: true } },
    { name: 'explicit engine refusal', state: pageState, error: new Error('A round is still being built.') },
  ]) await t.test(entry.name, async () => {
    const f = fixture(async (_method, route) => {
      if (route.endsWith('/state')) return entry.state;
      if (entry.error) throw entry.error;
      return entry.finish;
    });
    try {
      await assert.rejects(f.workspace.deleteTask(f.task.id));
      assert.equal(f.store.task(f.task.id).status, 'deleting');
      assert.equal(f.store.taskDeleted(f.task.id), false);
      await assert.rejects(f.workspace.reviewWrite(f.task.id, true, async () => {}));
    } finally { f.close(); }
  });
});

test('deleted task IDs cannot be recreated by a delayed create retry', async () => {
  const f = fixture(deletionReview);
  try {
    const id = 'deleted-task-000001';
    f.store.saveTask({ ...f.task, id });
    await f.workspace.deleteTask(id);
    const count = f.calls.length;
    await assert.rejects(f.workspace.createTask({ id, projectId: f.task.projectId, title: 'Stale create request', instructions: 'Do not recreate.' }), /was deleted/);
    assert.equal(f.calls.length, count);
    assert.deepEqual(f.store.tasks().map(task => task.id), [f.task.id]);
  } finally { f.close(); }
});

test('real engine deletion removes one temporary worktree while preserving accepted text and another task', async () => {
  const { Fixture, METHOD, fakeRound } = await import(new URL('../engine/tests/ts/helpers.ts', import.meta.url).href);
  const { createServer: createReviewServer } = await import(new URL('../engine/src/server.ts', import.meta.url).href);
  const disk = new Fixture();
  const app = disk.app();
  const engine = createReviewServer(app);
  let f: ReturnType<typeof fixture> | undefined;
  try {
    const target = app.tasks.create('p-task', 'Remove this task', [], ['paper']);
    const other = app.tasks.create('p-other', 'Keep this task', [], ['paper']);
    disk.edit(target, METHOD, 'Method sentence 2.', 'Accepted manuscript sentence.');
    disk.edit(target, METHOD, 'Detail sentence 15.', 'Unaccepted draft sentence.');
    const round = fakeRound(app, target.name);
    await app.review.decide(target.name, { id: 'accept-before-delete', action: 'accept', round: round.number, changes: [round.units[0].id] });
    const manuscript = disk.read(METHOD);
    assert.match(manuscript, /Accepted manuscript sentence/);
    assert.doesNotMatch(manuscript, /Unaccepted draft sentence/);
    const head = app.repo.rev('HEAD');
    const index = fs.readFileSync(path.join(disk.root, '.git/index'));
    const artifacts = path.join(app.state, 'rounds', target.name, '001');
    fs.mkdirSync(artifacts, { recursive: true }); fs.writeFileSync(path.join(artifacts, 'fixture.svg'), '<svg/>');
    app.url = await engine.listen({ port: 0, host: '127.0.0.1' });
    f = fixture(async (method, route, body) => {
      const response = await fetch(app.url + route, { method, headers: { 'Content-Type': 'application/json', 'X-Review-Token': app.csrf }, ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) });
      const value = await response.json();
      if (!response.ok) throw new Error(value.error);
      return value;
    });
    f.store.saveProject({ id: f.task.projectId, name: 'Temporary paper', path: disk.root, createdAt: 1 });
    f.store.updateTask(f.task.id, { worktree: target.worktree });
    await f.workspace.deleteTask(f.task.id);
    assert.equal(fs.existsSync(target.worktree), false);
    assert.equal(fs.existsSync(artifacts), false);
    assert.equal(fs.existsSync(other.worktree), true);
    assert.equal(app.tasks.get(other.name).closed, null);
    assert.equal(app.repo.text(['for-each-ref', `refs/papilot/${target.name}/`]), '');
    assert.notEqual(app.repo.text(['for-each-ref', `refs/papilot/${other.name}/`]), '');
    assert.equal(disk.read(METHOD), manuscript);
    assert.equal(app.repo.rev('HEAD'), head);
    assert.deepEqual(fs.readFileSync(path.join(disk.root, '.git/index')), index);
    const closedState = await fetch(app.url + '/api/tasks/p-task/state').then(response => response.json());
    assert.equal(closedState.task, target.name);
    assert.equal(closedState.closed, true);
    assert.equal(f.store.tasks().length, 0);
  } finally { f?.close(); await engine.close(); await disk.close(); }
});

test('a task folder another program keeps open is removed when deletion is retried', async () => {
  const { Fixture, holdFolder } = await import(new URL('../engine/tests/ts/helpers.ts', import.meta.url).href);
  const { createServer: createReviewServer } = await import(new URL('../engine/src/server.ts', import.meta.url).href);
  const disk = new Fixture();
  const app = disk.app();
  const engine = createReviewServer(app);
  let f: ReturnType<typeof fixture> | undefined, release = async () => {};
  try {
    const target = app.tasks.create('p-task', 'Remove this task', [], ['paper']);
    const other = app.tasks.create('p-other', 'Keep this task', [], ['paper']);
    const manuscript = disk.read('paper/main.tex'), head = app.repo.rev('HEAD');
    app.url = await engine.listen({ port: 0, host: '127.0.0.1' });
    f = fixture(async (method, route, body) => {
      const response = await fetch(app.url + route, { method, headers: { 'Content-Type': 'application/json', 'X-Review-Token': app.csrf }, ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) });
      const value = await response.json();
      if (!response.ok) throw new Error(value.error);
      return value;
    });
    f.store.saveProject({ id: f.task.projectId, name: 'Temporary paper', path: disk.root, createdAt: 1 });
    f.store.updateTask(f.task.id, { worktree: target.worktree });
    release = await holdFolder(target.worktree);
    await assert.rejects(f.workspace.deleteTask(f.task.id), /Could not delete the task folder/);
    const stuck = f.store.task(f.task.id);
    assert.equal(stuck.status, 'deleting');
    assert.match(stuck.error!, /^Deletion has not been confirmed\. Retry deletion to finish cleanup\. Could not delete the task folder .+ If another program is using it, close that program and try again\./);
    assert.equal(app.tasks.get(target.name).closed, null);
    await release();
    assert.deepEqual(await f.workspace.deleteTask(f.task.id), { ok: true });
    assert.equal(fs.existsSync(target.worktree), false);
    assert.equal(fs.existsSync(path.join(disk.root, '.git/worktrees', target.name)), false);
    assert.equal(f.store.tasks().length, 0);
    assert.equal(fs.existsSync(other.worktree), true);
    assert.equal(app.tasks.get(other.name).closed, null);
    assert.equal(disk.read('paper/main.tex'), manuscript);
    assert.equal(app.repo.rev('HEAD'), head);
  } finally { await release(); f?.close(); await engine.close(); await disk.close(); }
});

test('Codex models list their reasoning efforts, and a task runs every turn at its effort', async () => {
  assert.deepEqual(agentModel({ model: 'gpt-x', displayName: 'GPT X', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Fast' }, { reasoningEffort: 'xhigh', description: 'Deep' }, { description: 'malformed' }] }),
    { id: 'gpt-x', name: 'GPT X', isDefault: true, efforts: ['low', 'xhigh'], defaultEffort: 'medium' });
  assert.deepEqual(agentModel({ id: 'plain' }), { id: 'plain', name: 'plain', isDefault: false, efforts: [], defaultEffort: null });
  const f = fixture();
  try {
    f.codex.ready = true;
    f.store.updateTask(f.task.id, { effort: 'xhigh' });
    await f.workspace.enqueue(f.task.id, 'Next revision.', 'next', false);
    await tick();
    const turn = f.codex.calls.find(call => call.method === 'turn/start');
    assert.equal(turn?.params.effort, 'xhigh');
  } finally { f.close(); }
  const plain = fixture();
  try {
    plain.codex.ready = true;
    await plain.workspace.enqueue(plain.task.id, 'Next revision.', 'next', false);
    await tick();
    assert.equal('effort' in plain.codex.calls.find(call => call.method === 'turn/start')!.params, false);
  } finally { plain.close(); }
});

test('account usage keeps the limit windows, plan and credits Codex reports', () => {
  const window = { usedPercent: 83, windowDurationMins: 10080, resetsAt: 1_793_600_296 };
  assert.deepEqual(accountUsage({ ordinaryUsageAllowed: true, rateLimits: { planType: 'pro', primary: window, secondary: null, credits: { hasCredits: true, unlimited: false, balance: '12418.76' }, rateLimitReachedType: null } }),
    { plan: 'pro', windows: [{ usedPercent: 83, minutes: 10080, resetsAt: 1_793_600_296_000 }], credits: { unlimited: false, balance: 12418.76 }, reached: false });
  assert.equal(accountUsage({ ordinaryUsageAllowed: false, rateLimits: { primary: { usedPercent: 140, windowDurationMins: 300, resetsAt: null } } })!.reached, true);
  assert.equal(accountUsage({ ordinaryUsageAllowed: false, rateLimits: { primary: { usedPercent: 140, windowDurationMins: 300, resetsAt: null } } })!.windows[0].usedPercent, 100);
  assert.equal(accountUsage({ rateLimits: { primary: null, secondary: null, credits: { hasCredits: false, unlimited: false, balance: null } } }), null);
  assert.equal(accountUsage(undefined), null);
});

test('Codex speeds come from the model catalog, with compatibility for older catalogs', () => {
  const tiers = [{ id: 'priority', name: 'Fast' }, { id: 'ultrafast', name: 'Ultrafast' }, { id: 'flex', name: 'Flex' }];
  assert.deepEqual(agentModel({ id: 'sol', serviceTiers: tiers }).serviceTiers, ['priority', 'ultrafast']);
  assert.deepEqual(agentModel({ id: 'other', serviceTiers: [{ id: 'fast', name: 'Fast' }] }).serviceTiers, ['fast']);
  assert.deepEqual(agentModel({ id: 'older', additionalSpeedTiers: ['fast', 'ultrafast'] }).serviceTiers, ['priority', 'ultrafast']);
  assert.equal(agentModel({ id: 'standard', serviceTiers: [], additionalSpeedTiers: ['fast', 'ultrafast'] }).serviceTiers, undefined);
  assert.equal(agentModel({ id: 'plain' }).serviceTiers, undefined);
});

test('tasks persist the chosen service tier, and reject unsupported speeds before creating a worktree', async () => {
  const f = fixture(async (_method, route) => route === '/api/tasks' ? { worktree: '/unused' } : summary);
  try {
    f.workspace.runtime.models = [agentModel({ id: 'model', isDefault: true, serviceTiers: [{ id: 'priority', name: 'Fast' }, { id: 'ultrafast', name: 'Ultrafast' }] })];
    const input = { id: 'fast-task-test-01', projectId: 'paper', title: 'Revise', instructions: 'Revise.', serviceTier: 'priority' };
    const created = await f.workspace.createTask(input);
    assert.equal(f.store.task(created.id).serviceTier, 'priority');
    const retry = await f.workspace.createTask({ ...input, serviceTier: 'default' });
    assert.equal(retry.serviceTier, 'priority', 'a retry cannot change an existing task');
    const before = f.calls.length;
    await assert.rejects(f.workspace.createTask({ ...input, id: 'fast-task-test-02', model: 'unsupported' }), /This speed is not available/);
    await assert.rejects(f.workspace.createTask({ ...input, id: 'fast-task-test-03', agent: 'claude' }), /only available for Codex/);
    await assert.rejects(f.workspace.createTask({ ...input, id: 'fast-task-test-04', serviceTier: 'unknown' }), /This speed is not available/);
    assert.equal(f.calls.length, before);
    const ultrafast = await f.workspace.createTask({ ...input, id: 'fast-task-test-06', serviceTier: 'ultrafast' });
    assert.equal(f.store.task(ultrafast.id).serviceTier, 'ultrafast');
    const standard = await f.workspace.createTask({ ...input, id: 'fast-task-test-05', serviceTier: 'default' });
    assert.equal(standard.serviceTier, 'default');
  } finally { f.close(); }
});

test('Codex receives the saved speed without changing reasoning', async () => {
  for (const serviceTier of ['priority', 'ultrafast', 'default', undefined]) {
    const f = fixture();
    try {
      f.codex.ready = true;
      f.store.updateTask(f.task.id, { effort: 'xhigh', serviceTier });
      await f.workspace.enqueue(f.task.id, 'Next revision.', 'next', false);
      await tick();
      const turn = f.codex.calls.find(call => call.method === 'turn/start')!;
      assert.equal(turn.params.effort, 'xhigh');
      assert.equal(turn.params.serviceTier, serviceTier);
      if (serviceTier === undefined) assert.equal('serviceTier' in turn.params, false, 'older tasks retain their host configuration');
    } finally { f.close(); }
  }
});

test('a task uses Standard when Codex stops advertising its saved speed', async () => {
  const f = fixture();
  try {
    f.codex.ready = true;
    f.workspace.runtime.models = taskModels;
    f.store.updateTask(f.task.id, { model: 'deep', serviceTier: 'ultrafast' });
    await f.workspace.enqueue(f.task.id, 'Next revision.', 'next', false);
    await tick();
    assert.equal(f.codex.calls.find(call => call.method === 'turn/start')?.params.serviceTier, 'default');
    assert.equal(f.store.task(f.task.id).serviceTier, 'ultrafast', 'a catalog refresh does not overwrite the saved speed');
    assert.equal(f.workspace.updateTaskModel(f.task.id, { effort: 'low' }).serviceTier, 'default');
  } finally { f.close(); }
});

test('a question without an "Other" choice only accepts one of its options', async () => {
  const claude = new FakeCodex();
  const f = fixture(undefined, { claude });
  try {
    f.codex.ready = true; claude.ready = true;
    f.workspace.runtimes.claude.authenticated = true;
    f.store.updateTask(f.task.id, { agent: 'claude', threadId: 'claude-thread' });
    (f.workspace as any).loaded.add('claude-thread');
    await f.workspace.enqueue(f.task.id, 'Tighten the abstract.', 'choice-run', false);
    await tick();
    claude.emit('request', { id: 'choice-1', method: 'item/tool/requestUserInput', params: { threadId: 'claude-thread', turnId: 'turn-new', questions: [{ id: 'choice', question: 'Which section?', isOther: false, options: [{ label: 'Introduction' }, { label: 'Model' }] }] } });
    const [request] = f.workspace.snapshot().requests;
    assert.throws(() => f.workspace.answer(request.id, { answers: { choice: 'Both, model first' } }), /Choose one of the offered answers/);
    assert.deepEqual(claude.replies, []);
    assert.equal(f.workspace.snapshot().requests.length, 1);
    f.workspace.answer(request.id, { answers: { choice: 'Model' } });
    assert.deepEqual(claude.replies, [{ id: 'choice-1', result: { answers: { choice: { answers: ['Model'] } } } }]);
  } finally { f.close(); }
});

test('a task runs on its own agent: turns, approvals and pausing go to that agent only', async () => {
  const claude = new FakeCodex();
  const f = fixture(undefined, { claude });
  try {
    f.codex.ready = true; claude.ready = true;
    f.workspace.runtimes.claude.authenticated = true;
    f.store.updateTask(f.task.id, { agent: 'claude', threadId: 'claude-thread' });
    (f.workspace as any).loaded.add('claude-thread');
    await f.workspace.enqueue(f.task.id, 'Tighten the abstract.', 'claude-run', false);
    await tick();
    assert.equal(f.codex.calls.length, 0);
    assert.deepEqual(claude.calls.map(call => call.method), ['turn/start']);
    assert.equal(claude.calls[0].params.threadId, 'claude-thread');
    // An approval from Claude is answered through Claude, never Codex.
    claude.emit('request', { id: 'approval-1', method: 'item/commandExecution/requestApproval', params: { threadId: 'claude-thread', turnId: 'turn-new', command: 'make' } });
    const [request] = f.workspace.snapshot().requests;
    assert.equal(request.taskId, f.task.id);
    f.workspace.answer(request.id, { decision: 'accept' });
    assert.deepEqual(claude.replies, [{ id: 'approval-1', result: { decision: 'accept' } }]);
    assert.deepEqual(f.codex.replies, []);
    // A request for this task that arrives from another agent is refused.
    f.codex.emit('request', { id: 'stray', method: 'item/commandExecution/requestApproval', params: { threadId: 'claude-thread', turnId: 'turn-new' } });
    assert.deepEqual(f.codex.rejections.map(r => r.id), ['stray']);
    await f.workspace.interrupt(f.task.id);
    assert.deepEqual(claude.calls.at(-1), { method: 'turn/interrupt', params: { threadId: 'claude-thread', turnId: 'turn-new' } });
    // Claude's turn completion is handled like Codex's.
    claude.emit('notification', { method: 'turn/completed', params: { threadId: 'claude-thread', turn: { id: 'turn-new', status: 'interrupted' } } });
    await tick();
    assert.equal(f.store.task(f.task.id).status, 'interrupted');
  } finally { f.close(); }
});

test('Antigravity instructions defer to its current native permission policy', () => {
  const f = fixture();
  try {
    const codex = (f.workspace as any).instructions(f.task) as string;
    const antigravity = (f.workspace as any).instructions({ ...f.task, agent: 'antigravity' }) as string;
    assert.match(codex, /You may run tools in the task worktree/);
    assert.match(antigravity, /^You are Antigravity running inside Papilot/);
    assert.match(antigravity, /Shell commands follow the current native permission policy/);
    assert.doesNotMatch(antigravity, /You may run tools/);
  } finally { f.close(); }
});

test('a skill runs as its instructions while the chat keeps the author\'s words', async () => {
  const f = fixture();
  try {
    const run = await f.workspace.enqueue(f.task.id, 'Only the abstract.', 'skill-run', false, { skill: findSkill('/unused', 'proofread') });
    assert.match(run.prompt, /^Use the "Proofread" skill below/);
    assert.match(run.prompt, /<skill name="Proofread">[\s\S]*typos[\s\S]*<\/skill>\n\nRequest: Only the abstract\.$/);
    const item = f.store.items(f.task.id).find(entry => entry.id === run.id)!;
    assert.equal(item.text, 'Only the abstract.');
    assert.deepEqual(item.meta, { skill: { id: 'proofread', name: 'Proofread' } });
  } finally { f.close(); }
});

test('a sent skill keeps its chosen icon in the stored conversation', async () => {
  const f = fixture();
  try {
    const skill = { ...findSkill('/unused', 'proofread'), icon: 'book' as const };
    const run = await f.workspace.enqueue(f.task.id, 'Only the abstract.', 'skill-icon-run', false, { skill });
    const item = f.store.items(f.task.id).find(entry => entry.id === run.id)!;
    assert.deepEqual(item.meta?.skill, { id: 'proofread', name: 'Proofread', icon: 'book' });
    assert.doesNotMatch(run.prompt, /icon: book/);
  } finally { f.close(); }
});

test('a failed preparation keeps its notes for Retry, and concurrent submissions cannot send the same note twice', async () => {
  const gate = deferred<void>();
  let fail = true;
  const f = fixture(async () => { await gate.promise; if (fail) throw new Error('Review service unavailable'); return { worktree: '/unused/notes-task' }; });
  try {
    const note = { id: 'draft-note', projectId: f.task.projectId, key: 'pdf', page: 0, rect: [0, 0, 1, 1] as [number, number, number, number], quote: 'A sentence.', comment: 'Clarify.', source: null, createdAt: 1 };
    f.store.saveAnnotation(note);
    const input = { id: 'notes-retry-task-01', projectId: f.task.projectId, title: 'Clarify', instructions: '', annotations: [note.id] };
    assert.equal((await f.workspace.createTask(input)).status, 'preparing');
    assert.equal(f.store.annotation(note.projectId, note.id).taskId, input.id, 'the note is claimed when the task is saved');
    await assert.rejects(f.workspace.createTask({ ...input, id: 'notes-other-task-01' }), /already being sent/);
    const failing = preparation(f, input.id);
    gate.resolve();
    await assert.rejects(failing, /Review service unavailable/);
    assert.equal(f.store.task(input.id).status, 'failed');
    assert.equal(f.store.task(input.id).error, 'Review service unavailable');
    assert.equal(f.store.annotation(note.projectId, note.id).taskId, input.id, 'Retry sends the same note');
    await assert.rejects(f.workspace.createTask({ ...input, id: 'notes-other-task-01' }), /no longer available/);
    fail = false;
    assert.equal((await f.workspace.createTask(input)).status, 'preparing', 'a retried request prepares the task again');
    const created = await preparation(f, input.id);
    assert.equal(created.status, 'queued');
    assert.equal(created.worktree, '/unused/notes-task');
    assert.equal(f.store.items(input.id).length, 1);
    assert.equal(f.store.runs().filter(run => run.taskId === input.id).length, 1);
    assert.equal((await f.workspace.createTask(input)).id, input.id);
    await assert.rejects(f.workspace.createTask({ ...input, id: 'notes-other-task-01' }), /no longer available/);
  } finally { f.close(); }
});

test('sent review feedback shows as decisions and comments, not as the prompt', async () => {
  const f = fixture(async (_method, route) => route.includes('/feedback') ? { cursor: 9, feedback: [
    { id: 8, kind: 'accept', round: 2, changes: ['a', 'b'] },
    { id: 9, kind: 'comment', round: 2, text: 'Clarify the bound.', changes: [{ id: 'c', file: 'main.tex', lines: [4, 6], old: '', new: '' }] },
  ] } : summary);
  try {
    const run = await f.workspace.enqueue(f.task.id, '', 'feedback-run', true, { feedback: true });
    assert.ok(run.prompt.startsWith(reviewInstructions));
    assert.match(run.prompt, /Clarify the bound/);
    const item = f.store.items(f.task.id).find(entry => entry.id === run.id)!;
    assert.equal(item.text, '');
    assert.deepEqual(item.meta, { sendsFeedback: true, feedback: { round: 2, accepted: 2, rejected: 0, undone: 0, comments: [{ where: 'main.tex:4', text: 'Clarify the bound.' }] } });
    await f.workspace.interrupt(f.task.id);
    const typed = await f.workspace.enqueue(f.task.id, 'Also shorten it.', 'typed-run', false);
    assert.equal(f.store.items(f.task.id).find(entry => entry.id === typed.id)!.meta, undefined);
  } finally { f.close(); }
});

test('accepting puts a change in the manuscript without a commit, and the review knows the files it touched', async () => {
  const { Fixture, METHOD, fakeRound } = await import(new URL('../engine/tests/ts/helpers.ts', import.meta.url).href);
  const disk = new Fixture();
  const app = disk.app();
  const f = fixture();
  try {
    const target = app.tasks.create('p-task', 'Accept into the manuscript', [], ['paper']);
    disk.edit(target, METHOD, 'Method sentence 2.', 'Accepted manuscript sentence.');
    f.store.saveProject({ id: f.task.projectId, name: 'Temporary paper', path: disk.root, createdAt: 1 });
    assert.doesNotMatch((f.workspace as any).instructions(f.store.task(f.task.id)), /commit message/i);
    assert.deepEqual(await acceptedFiles(disk.root, target.name), []);
    const head = app.repo.text(['rev-parse', 'HEAD']);
    const round = fakeRound(app, target.name);
    await app.review.decide(target.name, { id: 'accept', action: 'accept', round: round.number, changes: [round.units[0].id] });
    assert.match(fs.readFileSync(path.join(disk.root, METHOD), 'utf8'), /Accepted manuscript sentence\./);
    assert.equal(app.repo.text(['rev-parse', 'HEAD']), head);
    await f.workspace.refresh(f.task.id);
    assert.deepEqual(f.store.task(f.task.id).review?.files, [METHOD]);
  } finally { f.close(); await disk.close(); }
});

test('feedback alone cannot be sent when there is none, so the chat never shows an empty card', async () => {
  const f = fixture(async (_method, route) => route.includes('/feedback') ? { cursor: 3, feedback: [] } : summary);
  try {
    await assert.rejects(f.workspace.enqueue(f.task.id, '', 'empty-feedback', true, { feedback: true }), /no new review feedback/);
    assert.equal(f.store.runs().length, 0);
  } finally { f.close(); }
});

test('light helpers can select the small model each agent offers, when it offers one', () => {
  const model = (id: string, name = id) => ({ id, name, isDefault: false, efforts: [], defaultEffort: null });
  assert.equal(lightModel([model('gpt-6.1-sol'), model('gpt-6-luna'), model('gpt-5.6-luna')])?.id, 'gpt-6-luna');
  assert.equal(lightModel([model('opus', 'Opus 5.5'), model('sonnet', 'Sonnet 5.5'), model('haiku', 'Haiku 5.5')])?.id, 'haiku');
  assert.equal(lightModel([model('gemini-4-argon', 'Gemini 4 Argon'), model('gemini-3.8-flash', 'Gemini 3.8 Flash')])?.id, 'gemini-3.8-flash');
  assert.equal(lightModel([model('gemini-4-argon', 'Gemini 4 Argon'), model('custom', 'Custom')]), undefined);
});

test('an agent writes a commit message from the chosen changes, in a read-only turn it does not keep', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-message-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
  const f = fixture();
  try {
    git('init', '-q', '-b', 'main');
    for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@localhost'], ['commit.gpgsign', 'false']]) git('config', key, value);
    fs.writeFileSync(path.join(root, 'main.tex'), 'Original opening.\n'); fs.writeFileSync(path.join(root, 'notes.md'), 'Notes.\n');
    git('add', '.'); git('commit', '-qm', 'Draft the introduction');
    fs.writeFileSync(path.join(root, 'main.tex'), 'Tighter opening.\n'); fs.writeFileSync(path.join(root, 'notes.md'), 'Not chosen.\n');
    f.store.saveProject({ id: f.task.projectId, name: 'Paper', path: root, createdAt: 1 });
    f.store.updateTask(f.task.id, { title: 'Tighten the opening', review: { state: 'done', round: 1, counts: {}, files: ['main.tex'] } });
    f.codex.ready = true;
    f.workspace.runtimes.codex.models = [
      { id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol', isDefault: true, efforts: ['low', 'high'], defaultEffort: 'high' },
      { id: 'gpt-6-luna', name: 'GPT-6-Luna', isDefault: false, efforts: ['low', 'medium'], defaultEffort: 'medium' },
    ];
    const replies = ['```\nTighten the opening sentence.\n```', 'Shorten the opening sentence'];
    f.codex.handler = async method => {
      if (method === 'thread/start') return { thread: { id: 'commit-thread' } };
      if (method !== 'turn/start') return {};
      const text = replies.shift();
      setImmediate(() => {
        f.codex.emit('notification', { method: 'item/completed', params: { threadId: 'commit-thread', turnId: 'commit-turn', item: { id: 'reply', type: 'agentMessage', text } } });
        f.codex.emit('notification', { method: 'turn/completed', params: { threadId: 'commit-thread', turn: { id: 'commit-turn', status: 'completed' } } });
      });
      return { turn: { id: 'commit-turn' } };
    };
    assert.deepEqual(await f.workspace.commitMessage(f.task.projectId, ['main.tex'], { agent: 'codex' }), { message: 'Tighten the opening sentence', agent: 'codex' });
    const start = f.codex.calls.find(call => call.method === 'thread/start')!.params, turn = f.codex.calls.find(call => call.method === 'turn/start')!.params;
    assert.deepEqual([start.sandbox, start.approvalPolicy, start.ephemeral, start.model, turn.effort], ['read-only', 'never', true, 'gpt-6.1-sol', 'high']);
    // The helper runs in an empty folder of its own, never the manuscript, and the folder is removed.
    assert.notEqual(start.cwd, root); assert.equal(turn.cwd, start.cwd);
    assert.match(path.basename(start.cwd), /^papilot-helper-/); assert.equal(fs.existsSync(start.cwd), false);
    const prompt: string = turn.input[0].text;
    for (const part of ['- Draft the introduction', '- Tighten the opening', 'M main.tex', '+Tighter opening.']) assert.ok(prompt.includes(part), part);
    assert.ok(!prompt.includes('notes.md'), 'files that were not chosen stay out');
    // The reply belongs to no task, so no chat shows it.
    assert.deepEqual(f.store.items(f.task.id), []);
    // The same changes get the same message at once, unless a fresh one is asked for.
    const turns = () => f.codex.calls.filter(call => call.method === 'turn/start').length;
    assert.deepEqual(await f.workspace.commitMessage(f.task.projectId, ['main.tex']), { message: 'Tighten the opening sentence', agent: 'codex' });
    assert.equal(turns(), 1);
    assert.deepEqual(await f.workspace.commitMessage(f.task.projectId, ['main.tex'], { fresh: true }), { message: 'Shorten the opening sentence', agent: 'codex' });
    assert.equal(turns(), 2);
    assert.equal((await f.workspace.commitMessage(f.task.projectId, ['main.tex'])).message, 'Shorten the opening sentence');
    // A cached message must not bypass readiness/authentication or silently
    // use Codex when a different agent was explicitly requested.
    const beforeUnavailable = turns();
    await assert.rejects(f.workspace.commitMessage(f.task.projectId, ['main.tex'], { agent: 'claude' }), /selected commit-message agent is unavailable/);
    f.workspace.runtimes.codex.authenticated = false;
    await assert.rejects(f.workspace.commitMessage(f.task.projectId, ['main.tex'], { agent: 'codex' }), /selected commit-message agent is unavailable/);
    f.workspace.runtimes.codex.authenticated = true;
    f.codex.ready = false;
    await assert.rejects(f.workspace.commitMessage(f.task.projectId, ['main.tex'], { agent: 'codex' }), /selected commit-message agent is unavailable/);
    assert.equal(turns(), beforeUnavailable);
    await assert.rejects(f.workspace.commitMessage(f.task.projectId, ['main.tex']), /Connect an agent that supports read-only tasks, such as Codex/);
  } finally { f.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('commit-message overrides use the requested agent and cache messages separately', async () => {
  const claude = new FakeCodex(); claude.ready = true;
  const f = fixture(undefined, { claude });
  try {
    f.codex.ready = true; f.workspace.runtimes.claude.authenticated = true;
    const calls: string[] = [];
    (f.workspace as any).taskCommitChanges = async () => ({ files: [{ path: 'main.tex', status: 'M' }], patch: '-Old\n+New', recent: [] });
    (f.workspace as any).oneOff = async (agent: string) => { calls.push(agent); return `Message from ${agent}`; };
    for (const agent of ['codex', 'claude', 'codex', 'claude'] as const) {
      assert.deepEqual(await f.workspace.commitMessage(f.task.projectId, ['main.tex'], { agent, taskId: f.task.id }), { message: `Message from ${agent}`, agent });
    }
    assert.deepEqual(calls, ['codex', 'claude']);
  } finally { f.close(); }
});

test('commit messages honor model, effort and Fast mode and cache each selection separately', async () => {
  const f = fixture();
  try {
    f.codex.ready = true;
    f.workspace.runtimes.codex.models = [
      { id: 'full', name: 'Full', isDefault: true, efforts: ['low', 'high'], defaultEffort: 'high', serviceTiers: ['priority'] },
      { id: 'small', name: 'Small', isDefault: false, efforts: ['low', 'high'], defaultEffort: 'low' },
    ];
    const calls: unknown[] = [];
    (f.workspace as any).taskCommitChanges = async () => ({ files: [{ path: 'main.tex', status: 'M' }], patch: '-Old\n+New', recent: [] });
    (f.workspace as any).oneOff = async (agent: string, options: any) => { calls.push([agent, options.model.id, options.effort, options.serviceTier]); return 'Clarify the introduction'; };
    const write = (choice: { model?: string; effort?: string; serviceTier?: string; inheritedSpeed?: boolean } = {}) => f.workspace.commitMessage(f.task.projectId, ['main.tex'], { agent: 'codex', taskId: f.task.id, ...choice });
    await write(); await write();
    await write({ model: 'small', effort: 'high' }); await write({ model: 'small', effort: 'high' });
    await write({ model: 'small', effort: 'low' });
    await write({ model: 'full', effort: 'high', serviceTier: 'priority' });
    assert.deepEqual(calls, [['codex', 'full', 'high', undefined], ['codex', 'small', 'high', undefined], ['codex', 'small', 'low', undefined], ['codex', 'full', 'high', 'priority']]);
    await assert.rejects(write({ model: 'missing' }), /Choose an available model/);
    await assert.rejects(write({ model: 'small', effort: 'ultra' }), /does not support that reasoning effort/);
    await assert.rejects(write({ model: 'small', serviceTier: 'priority' }), /This speed is not available/);
    assert.equal(calls.length, 4);
    await write({ serviceTier: 'priority', inheritedSpeed: true });
    assert.equal(calls.length, 4, 'a supported inherited speed reuses the message for that speed');
    f.workspace.setHiddenModels('codex', ['full']);
    await write({ serviceTier: 'priority', inheritedSpeed: true });
    assert.deepEqual(calls.at(-1), ['codex', 'small', 'low', 'default'], 'an inherited speed is checked against the selected helper model');
    await assert.rejects(write({ serviceTier: 'priority' }), /This speed is not available/);
  } finally { f.close(); }
});

test('commit-message model settings reach the actual helper turn', async () => {
  const f = fixture();
  try {
    f.codex.ready = true;
    f.workspace.runtimes.codex.models = [{ id: 'chosen', name: 'Chosen', isDefault: true, efforts: ['low', 'high'], defaultEffort: 'low', serviceTiers: ['priority', 'ultrafast'] }];
    (f.workspace as any).taskCommitChanges = async () => ({ files: [{ path: 'main.tex', status: 'M' }], patch: '-Old\n+New', recent: [] });
    f.codex.handler = async method => {
      if (method === 'thread/start') return { thread: { id: 'chosen-helper' } };
      if (method !== 'turn/start') return {};
      setImmediate(() => {
        f.codex.emit('notification', { method: 'item/completed', params: { threadId: 'chosen-helper', item: { type: 'agentMessage', text: 'Clarify the introduction' } } });
        f.codex.emit('notification', { method: 'turn/completed', params: { threadId: 'chosen-helper', turn: { id: 'helper-turn', status: 'completed' } } });
      });
      return { turn: { id: 'helper-turn' } };
    };
    await f.workspace.commitMessage(f.task.projectId, ['main.tex'], { agent: 'codex', taskId: f.task.id, model: 'chosen', effort: 'high', serviceTier: 'ultrafast' });
    assert.equal(f.codex.calls.find(call => call.method === 'thread/start')!.params.model, 'chosen');
    const turn = f.codex.calls.find(call => call.method === 'turn/start')!.params;
    assert.equal(turn.effort, 'high'); assert.equal(turn.serviceTier, 'ultrafast');
  } finally { f.close(); }
});

test('commit-message language overrides Chinese context and separates pending and cached messages', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-message-language-')), f = fixture();
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
  try {
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost'); git('config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(root, 'main.tex'), 'Original opening.\n');
    git('add', '.'); git('commit', '-qm', '撰写引言');
    fs.writeFileSync(path.join(root, 'main.tex'), 'Tighter opening.\n');
    f.store.saveProject({ id: f.task.projectId, name: 'Paper', path: root, createdAt: 1 });
    f.store.updateTask(f.task.id, { title: '改进引言', review: { state: 'done', round: 1, counts: {}, files: ['main.tex'] } });
    f.codex.ready = true;
    const automatic = deferred<string>(), english = deferred<string>(), calls: any[] = [];
    (f.workspace as any).oneOff = (_agent: string, options: any) => {
      calls.push(options);
      return options.instructions.includes('Write the subject and body in English (en)') ? english.promise : automatic.promise;
    };
    const waitForCalls = async (count: number) => {
      for (let attempt = 0; attempt < 500 && calls.length < count; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(calls.length, count, 'each language starts its own helper turn');
    };
    const auto = f.workspace.commitMessage(f.task.projectId, ['main.tex']);
    await waitForCalls(1);
    const en = f.workspace.commitMessage(f.task.projectId, ['main.tex'], { language: 'en' });
    await waitForCalls(2);
    const sameEnglish = f.workspace.commitMessage(f.task.projectId, ['main.tex'], { language: 'en' });
    assert.match(calls[0].instructions, /Follow the style and language of the recent commit subjects, or write in English when there are none/);
    assert.match(calls[1].instructions, /regardless of the language of task titles, recent commits or the diff/);
    assert.doesNotMatch(calls[1].instructions, /Follow the style and language/);
    for (const call of calls) {
      assert.match(call.prompt, /撰写引言/); assert.match(call.prompt, /改进引言/);
      assert.equal(call.sandbox, 'read-only');
    }
    english.resolve('Tighten the introduction');
    assert.equal((await en).message, 'Tighten the introduction');
    assert.equal((await sameEnglish).message, 'Tighten the introduction');
    automatic.resolve('精简引言');
    assert.equal((await auto).message, '精简引言');
    assert.equal((await f.workspace.commitMessage(f.task.projectId, ['main.tex'], { language: 'en' })).message, 'Tighten the introduction');
    assert.equal((await f.workspace.commitMessage(f.task.projectId, ['main.tex'], { language: 'auto' })).message, '精简引言');
    assert.equal(calls.length, 2, 'each language reuses only its own generation');
    await f.workspace.commitMessage(f.task.projectId, ['main.tex'], { language: 'zh-Hant' });
    assert.match(calls[2].instructions, /Write the subject and body in 繁體中文 \(zh-Hant\)/);
    await f.workspace.commitMessage(f.task.projectId, ['main.tex'], { language: 'en', fresh: true });
    assert.equal(calls.length, 4, 'regeneration still bypasses the selected language cache');

    git('add', 'main.tex');
    git('update-ref', `refs/papilot/${f.task.name}/base`, 'HEAD');
    git('update-ref', `refs/papilot/${f.task.name}/accepted`, git('write-tree').trim());
    assert.equal((await f.workspace.commitMessage(f.task.projectId, ['main.tex'], { taskId: f.task.id, fresh: true })).message, '精简引言');
    const taskCall = calls.at(-1);
    assert.match(taskCall.instructions, /Follow the style and language of the recent commit subjects/);
    assert.match(taskCall.prompt, /Recent commit subjects in this repository:\n- 撰写引言/);
    assert.match(taskCall.prompt, /\+Tighter opening/);
  } finally { f.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('read-only helpers fall back to a capable agent while write helpers keep the selected agent', async () => {
  const claude = new FakeCodex(); claude.ready = true; claude.supportsReadOnlyTasks = false;
  const f = fixture(undefined, { claude });
  try {
    f.codex.ready = true;
    f.workspace.runtimes.claude.authenticated = true;
    f.store.updateTask(f.task.id, { agent: 'claude', titleSource: 'prompt' });
    for (const [id, agent] of [['codex', f.codex], ['claude', claude]] as const) agent.handler = async method => {
      if (method === 'thread/start') return { thread: { id: `${id}-helper` } };
      if (method !== 'turn/start') return {};
      setImmediate(() => {
        agent.emit('notification', { method: 'item/completed', params: { threadId: `${id}-helper`, item: { type: 'agentMessage', text: 'Clarify the introduction' } } });
        agent.emit('notification', { method: 'turn/completed', params: { threadId: `${id}-helper`, turn: { id: 'helper-turn', status: 'completed' } } });
      });
      return { turn: { id: 'helper-turn' } };
    };
    const named = await f.workspace.generateTaskTitle(f.task.id);
    assert.equal(named?.title, 'Clarify the introduction');
    assert.equal(named?.titleGeneration, null);
    assert.equal(claude.calls.length, 0);
    (f.workspace as any).taskCommitChanges = async () => ({ files: [{ path: 'main.tex', status: 'M' }], patch: '-Old opening\n+Clear opening', recent: [] });
    await assert.rejects(f.workspace.commitMessage(f.task.projectId, ['main.tex'], { agent: 'claude', taskId: f.task.id }), /selected commit-message agent does not support read-only tasks/);
    assert.deepEqual(await f.workspace.commitMessage(f.task.projectId, ['main.tex'], { agent: 'codex', taskId: f.task.id }), { message: 'Clarify the introduction', agent: 'codex' });
    assert.equal(claude.calls.length, 0, 'A signed-in agent without read-only support is not selected for either helper');
    const starts = f.codex.calls.filter(call => call.method === 'thread/start');
    assert.equal(starts.length, 2);
    for (const { params } of starts) {
      assert.equal(params.sandbox, 'read-only');
      assert.notEqual(params.cwd, '/unused');
      assert.equal(fs.existsSync(params.cwd), false);
    }
    assert.equal(await f.workspace.repairImport('/unused', 'Missing command', { agent: 'claude' }), 'Clarify the introduction');
    const repair = claude.calls.find(call => call.method === 'thread/start')!.params;
    assert.deepEqual([repair.cwd, repair.sandbox], ['/unused', 'workspace-write']);
  } finally { f.close(); }
});

test('missing read-only helpers leave titles unchanged and do not prevent editing', async () => {
  const claude = new FakeCodex(); claude.ready = true; claude.supportsReadOnlyTasks = false;
  const f = fixture(undefined, { claude });
  try {
    f.workspace.runtimes.claude.authenticated = true;
    f.store.updateTask(f.task.id, { agent: 'claude', titleSource: 'prompt' });
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.throws(() => f.workspace.requestTaskTitle(f.task.id), /Connect an agent that supports read-only tasks, such as Codex\./);
      assert.equal(f.store.task(f.task.id).titleGeneration, undefined);
      assert.equal(f.store.task(f.task.id).title, f.task.title);
    }
    await assert.rejects(f.workspace.commitMessage(f.task.projectId, ['main.tex'], { agent: 'claude' }), /selected commit-message agent does not support read-only tasks/);
    assert.equal(claude.calls.length, 0);
    await f.workspace.enqueue(f.task.id, 'Edit the introduction.', 'unsupported-title-helper', false);
    await tick(); await tick();
    assert.equal(f.store.task(f.task.id).status, 'running');
    assert.equal(f.store.task(f.task.id).titleGeneration, undefined);
    assert.ok(claude.calls.some(call => call.method === 'turn/start'));
    assert.equal(claude.calls.some(call => call.params.ephemeral), false, 'Automatic naming does not launch a helper that is guaranteed to fail');
  } finally { f.close(); }
});

test('compilation diagnosis rejects unsupported selected agents without switching providers', async () => {
  const claude = new FakeCodex(); claude.ready = true; claude.supportsReadOnlyTasks = false;
  const f = fixture(undefined, { claude });
  try {
    f.codex.ready = true;
    f.workspace.runtimes.claude.authenticated = true;
    const diagnose = () => f.workspace.diagnoseLatexBuild('/unused', 'Compiler output', { agent: 'claude' });
    await assert.rejects(diagnose(), /The selected agent does not support read-only compilation diagnosis\. Select another agent\./);
    claude.ready = false;
    await assert.rejects(diagnose(), /Connect the selected agent before diagnosing compilation problems/);
    claude.ready = true; f.workspace.runtimes.claude.authenticated = false;
    await assert.rejects(diagnose(), /Connect the selected agent before diagnosing compilation problems/);
    assert.equal(claude.calls.length, 0);
    assert.equal(f.codex.calls.length, 0);
  } finally { f.close(); }
});

test('a helper turn lets go of its Codex thread and removes its folder once Codex has closed the thread', async () => {
  const f = fixture();
  try {
    f.codex.ready = true;
    let folder = '', fail = false;
    const closedWithFolder: boolean[] = [];
    f.codex.handler = async (method, params) => {
      if (method === 'thread/start') { folder = params.cwd; return { thread: { id: 'helper-thread' } }; }
      if (method === 'turn/start') {
        setImmediate(() => {
          if (!fail) f.codex.emit('notification', { method: 'item/completed', params: { threadId: 'helper-thread', turnId: 'helper-turn', item: { id: 'reply', type: 'agentMessage', text: 'Tighten the opening' } } });
          f.codex.emit('notification', { method: 'turn/completed', params: { threadId: 'helper-thread', turn: { id: 'helper-turn', status: fail ? 'failed' : 'completed', ...(fail ? { error: { message: 'The model is overloaded.' } } : {}) } } });
        });
        return { turn: { id: 'helper-turn' } };
      }
      // Codex stops the MCP servers it runs in the thread's folder, then reports the thread closed.
      if (method === 'thread/unsubscribe') {
        setTimeout(() => { closedWithFolder.push(fs.existsSync(folder)); f.codex.emit('notification', { method: 'thread/closed', params: { threadId: 'helper-thread' } }); }, 20);
        return { status: 'unsubscribed' };
      }
      return {};
    };
    const helper = () => (f.workspace as any).oneOff('codex', { cwd: '/unused', sandbox: 'read-only', instructions: 'Write a commit message.', prompt: 'Write.', timeout: 10000, what: 'write a commit message' });
    assert.equal(await helper(), 'Tighten the opening');
    assert.equal(f.codex.calls.find(call => call.method === 'thread/start')!.params.config.thread_unload_delay_secs, 0, 'the thread unloads as soon as it is released');
    assert.deepEqual(f.codex.calls.map(call => call.method), ['thread/start', 'turn/start', 'thread/unsubscribe']);
    assert.deepEqual(closedWithFolder, [true]); assert.equal(fs.existsSync(folder), false);
    // A failed turn lets go of its thread as well.
    fail = true; f.codex.calls.length = 0;
    await assert.rejects(helper(), /The model is overloaded/);
    assert.deepEqual(f.codex.calls.map(call => call.method), ['thread/start', 'turn/start', 'thread/unsubscribe']);
    assert.deepEqual(closedWithFolder, [true, true]); assert.equal(fs.existsSync(folder), false);
  } finally { f.close(); }
});

test('a build the agent broke goes back to it once, and its instructions name what the review covers', async () => {
  const jobs: Record<string, object> = {
    'job-1': { status: 'failed', error: 'Some edits are outside the task scope: docs/coverage.md', details: ['Allowed: main'], next: 'Undo edits outside the scope, then publish again.' },
    'job-2': { status: 'failed', error: 'Some edits are outside the task scope: docs/coverage.md', details: ['Allowed: main'] },
  };
  let published = 0;
  const f = fixture(async (_method, route) => {
    if (route.endsWith('/publish')) return { job: `job-${++published}` };
    if (route.startsWith('/api/jobs/')) return jobs[route.slice('/api/jobs/'.length)];
    if (route.includes('/feedback')) return feedback;
    return { ...summary, scope: { sections: [], files: ['main'] } };
  });
  try {
    f.store.updateTask(f.task.id, { threadId: null });
    f.codex.ready = true;
    await f.workspace.enqueue(f.task.id, 'Address the notes.', 'request', false);
    await tick(); await tick();
    const start = f.codex.calls.find(call => call.method === 'thread/start')!.params;
    assert.match(start.developerInstructions, /The review covers only main in this worktree, and an edit to any other file stops the PDF build/);
    const complete = () => (f.workspace as any).notification({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn-new', status: 'completed' } } });
    await complete();
    const fix = f.store.runByKey('build-fix-job-1')!;
    assert.ok(fix, 'the build error is queued for the agent');
    assert.ok(fix.prompt.includes('Some edits are outside the task scope: docs/coverage.md\nAllowed: main'));
    // The chat shows the error rather than the prompt, and the task carries on.
    const item = f.store.items(f.task.id).find(entry => entry.id === fix.id)!;
    assert.equal(item.text, '');
    assert.deepEqual(item.meta?.build, { error: 'Some edits are outside the task scope: docs/coverage.md', details: ['Allowed: main'] });
    assert.equal(f.store.task(f.task.id).error, null);
    await tick(); await tick();
    assert.equal(f.store.runByKey('build-fix-job-1')?.status, 'running');
    // The same failure after the fix turn stops for the author instead of looping.
    await complete();
    assert.equal(f.store.runByKey('build-fix-job-2'), undefined);
    assert.equal(f.store.task(f.task.id).status, 'failed');
    assert.match(f.store.task(f.task.id).error || '', /outside the task scope/);
  } finally { f.close(); }
});

test('Writer check_build requests the whole paper and replaces the map build', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot writer map '));
  const compiled = { pdf: path.join(dir, 'main.pdf'), root: dir, sourceDir: 'paper' };
  fs.writeFileSync(compiled.pdf, 'PDF fixture');
  const f = fixture(async (_method, route, body: any) => route.endsWith('/view')
    ? { targets: body.full ? ['full'] : ['sections/method'], compiled, pageCount: 4 } : summary);
  try {
    f.store.updateTask(f.task.id, { agent: 'papilot', turnId: 'writer-turn' });
    const task = f.store.task(f.task.id), workspace = f.workspace as any;
    workspace.agents.papilot = f.codex;
    f.codex.ready = true;
    workspace.active.set(task.id, { id: 'writer-run' });
    const call = (tool: string) => workspace.toolCall(task, { id: tool, params: { tool, arguments: {} } }, f.codex);
    await call('check_build');
    assert.deepEqual(f.calls.find(call => call.route.endsWith('/view'))?.body, { check: true, full: true });
    assert.match((f.codex.replies[0].result as any).contentItems[0].text, /Compiled the whole paper \(4 pages\)/);
    await call('paper_build');
    const map = JSON.parse((f.codex.replies[1].result as any).contentItems[0].text);
    assert.equal(map.pdf, compiled.pdf);
    assert.equal(map.pages, 4);
    assert.ok(map.builtAt > 0);
  } finally { f.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Codex threads get the view_pdf tool, which Papilot answers with typeset pages', async () => {
  const views: unknown[] = [];
  const f = fixture(async (_method, route, body) => {
    if (route.endsWith('/view')) { views.push(body); return { pages: [{ index: 3, label: '1', shows: ['main.tex:12'], file: '/paper/.git/papilot/views/p-task/1/page-1-3.png' }, { index: 4, label: null, shows: ['main.tex:20'], file: '/paper/.git/papilot/views/p-task/1/page-4-4.png' }], missing: ['Page 99: no page has this printed number.'], targets: ['chapters/intro'] }; }
    if (route.includes('/feedback')) return feedback;
    return summary;
  });
  try {
    f.store.updateTask(f.task.id, { threadId: null });
    f.codex.ready = true;
    await f.workspace.enqueue(f.task.id, 'Fix the runt on page 1.', 'request', false);
    await tick(); await tick();
    const start = f.codex.calls.find(call => call.method === 'thread/start')!.params;
    assert.deepEqual(start.dynamicTools.map((tool: any) => tool.name), ['view_pdf']);
    assert.match(start.developerInstructions, /use the view_pdf tool and open the pages it draws with your image viewer/);
    assert.equal(f.store.task(f.task.id).viewPdf, true);
    // Papilot answers the call itself: the author is not asked.
    const call = (id: number, tool: string, args: object) => (f.workspace as any).serverRequest({ id, method: 'item/tool/call', params: { threadId: 'thread', turnId: 'turn-new', callId: `call-${id}`, tool, arguments: args } });
    const pages = Array.from({ length: 10 }, (_, index) => String(index + 1));
    call(41, 'view_pdf', { locations: ['main.tex:12'], pages: [...pages, 7], accepted: 'yes' });
    for (let i = 0; i < 20 && !f.codex.replies.length; i++) await tick();
    assert.deepEqual(views, [{ locations: ['main.tex:12'], pages }]);
    const reply = f.codex.replies[0] as { id: number; result: { success: boolean; contentItems: any[] } };
    assert.equal(reply.id, 41);
    assert.equal(reply.result.success, true);
    // Only text comes back: the page files, which the agent opens with its image viewer.
    assert.deepEqual(reply.result.contentItems, [{ type: 'inputText', text: 'Your worktree was compiled (only chapters/intro, so page positions differ from the full PDF while printed page numbers match).\nPage 1 shows main.tex:12: /paper/.git/papilot/views/p-task/1/page-1-3.png\nPDF page 4 (printed page number unavailable) shows main.tex:20: /paper/.git/papilot/views/p-task/1/page-4-4.png\nPage 99: no page has this printed number.\nOpen the page files you need with your image viewer (view_image).' }]);
    assert.equal(f.workspace.requests.size, 0);
    assert.equal(f.store.task(f.task.id).status, 'running');
    call(42, 'other_tool', {});
    for (let i = 0; i < 20 && f.codex.replies.length < 2; i++) await tick();
    assert.deepEqual(f.codex.replies[1], { id: 42, result: { success: false, contentItems: [{ type: 'inputText', text: 'Papilot has no tool named other_tool.' }] } });
    // The chat shows what the agent looked at.
    await (f.workspace as any).notification({ method: 'item/completed', params: { threadId: 'thread', turnId: 'turn-new', item: { id: 'look', type: 'dynamicToolCall', tool: 'view_pdf', arguments: { locations: ['main.tex:12'], pages: ['99'] }, status: 'completed', success: true } } });
    const item = f.store.items(f.task.id).find(entry => entry.id === `${f.task.id}:turn-new:look`)!;
    assert.deepEqual([item.type, item.text, item.status], ['pdf', 'main.tex:12, p. 99', 'completed']);
  } finally { f.close(); }
});

test('view_pdf reports recovered compiler errors alongside usable page files', async () => {
  const errors = ['main.tex:12: Undefined control sequence.'];
  const f = fixture(async (_method, route) => route.endsWith('/view')
    ? { pages: [{ index: 1, label: '1', shows: ['main.tex:12'], file: '/paper/page-1.png' }], missing: [], targets: ['full'], errors }
    : summary);
  try {
    f.codex.ready = true;
    await f.workspace.enqueue(f.task.id, 'Inspect the PDF.', 'request', false);
    await tick(); await tick();
    (f.workspace as any).serverRequest({ id: 43, method: 'item/tool/call', params: { threadId: 'thread', turnId: f.store.task(f.task.id).turnId, tool: 'view_pdf', arguments: { pages: ['1'] } } });
    for (let i = 0; i < 20 && !f.codex.replies.length; i++) await tick();
    const reply = f.codex.replies[0] as { result: { success: boolean; contentItems: { text: string }[] } };
    assert.equal(reply.result.success, true);
    assert.match(reply.result.contentItems[0].text, /Page 1 shows main.tex:12: \/paper\/page-1.png/);
    assert.match(reply.result.contentItems[0].text, /Errors:\n- main.tex:12: Undefined control sequence\./);
  } finally { f.close(); }
});

test('PDF tool replies are discarded after disconnect, reconnect, turn completion or shutdown', async t => {
  for (const scenario of ['disconnect', 'reconnect', 'completed', 'closed']) await t.test(scenario, async () => {
    const gate = deferred<any>();
    const f = fixture(async (_method, route) => route.endsWith('/view') ? gate.promise : summary);
    try {
      f.codex.ready = true;
      await f.workspace.enqueue(f.task.id, 'Inspect the PDF.', 'request', false);
      await tick(); await tick();
      const run = (f.workspace as any).active.get(f.task.id);
      const turnId = f.store.task(f.task.id).turnId;
      (f.workspace as any).serverRequest({ id: 91, method: 'item/tool/call', params: { threadId: 'thread', turnId, tool: 'view_pdf', arguments: { pages: ['1'] } } });
      await tick();
      assert.ok(f.calls.some(call => call.route.endsWith('/view')));
      let replies = 0;
      f.codex.respond = () => { replies++; throw new Error('Codex disconnected'); };
      if (scenario === 'closed') f.workspace.close();
      else if (scenario === 'completed') (f.workspace as any).active.delete(f.task.id);
      else {
        f.codex.ready = false;
        f.codex.emit('disconnected', new Error('Agent exited'));
        assert.equal(f.store.task(f.task.id).status, 'interrupted');
        if (scenario === 'reconnect') {
          // Even recovery of the same run/turn cannot revive an old RPC id.
          f.codex.ready = true;
          (f.workspace as any).active.set(f.task.id, run);
          f.store.updateTask(f.task.id, { status: 'running', turnId });
        }
      }
      gate.resolve({ pages: [], missing: [], targets: ['full'] });
      await tick(); await tick();
      assert.equal(replies, 0);
    } finally { gate.resolve({ pages: [], missing: [], targets: ['full'] }); f.close(); }
  });
});

test('a failed PDF tool response is caught without trying to reply a second time', async t => {
  const f = fixture(async () => ({ pages: [], missing: [], targets: ['full'] }));
  t.mock.method(console, 'error', () => {});
  try {
    f.codex.ready = true;
    await f.workspace.enqueue(f.task.id, 'Inspect the PDF.', 'request', false);
    await tick(); await tick();
    let attempts = 0;
    f.codex.respond = () => { attempts++; throw new Error('Broken pipe'); };
    (f.workspace as any).serverRequest({ id: 92, method: 'item/tool/call', params: { threadId: 'thread', turnId: f.store.task(f.task.id).turnId, tool: 'view_pdf', arguments: { pages: ['1'] } } });
    await tick(); await tick();
    assert.equal(attempts, 1);
    assert.equal(f.store.task(f.task.id).status, 'running');
  } finally { f.close(); }
});

test('a Codex without the experimental tool API starts threads without view_pdf', async () => {
  const f = fixture();
  try {
    f.codex.handler = async (method, params) => {
      if (method === 'thread/start' && params.dynamicTools) throw new RpcResponseError('Invalid request: thread/start.dynamicTools requires experimentalApi capability');
      return method === 'turn/start' ? { turn: { id: 'turn-new' } } : { thread: { id: 'thread' } };
    };
    f.store.updateTask(f.task.id, { threadId: null });
    f.codex.ready = true;
    await f.workspace.enqueue(f.task.id, 'Tighten the abstract.', 'request', false);
    for (let i = 0; i < 10 && !f.codex.calls.some(call => call.method === 'turn/start'); i++) await tick();
    const starts = f.codex.calls.filter(call => call.method === 'thread/start').map(call => call.params);
    assert.equal(starts.length, 2);
    assert.equal(starts[1].dynamicTools, undefined);
    assert.doesNotMatch(starts[1].developerInstructions, /view_pdf/);
    assert.equal(f.store.task(f.task.id).viewPdf, false);
    assert.equal(f.store.task(f.task.id).status, 'running');
  } finally { f.close(); }
});

test('a build that fails for reasons outside the agent\'s edits is not sent back to it', async () => {
  const f = fixture(async (_method, route) => {
    if (route.endsWith('/publish')) return { job: 'job' };
    if (route.startsWith('/api/jobs/')) return { status: 'failed', error: 'The comparison baseline could not be compiled.', details: ['! Undefined control sequence.'] };
    if (route.includes('/feedback')) return feedback;
    return summary;
  });
  try {
    f.codex.ready = true;
    await f.workspace.enqueue(f.task.id, 'Address the notes.', 'request', false);
    await tick(); await tick();
    await (f.workspace as any).notification({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn-new', status: 'completed' } } });
    assert.equal(f.store.runs().length, 1);
    assert.equal(f.store.task(f.task.id).status, 'failed');
    assert.equal(f.store.task(f.task.id).error, 'The comparison baseline could not be compiled.\n! Undefined control sequence.');
  } finally { f.close(); }
});

test('an agent resolves a merge in the manuscript checkout, and review writes wait for the merge', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-resolve-'));
  const run = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  const remote = path.join(base, 'remote.git'), root = path.join(base, 'paper'), other = path.join(base, 'other');
  const clone = (target: string) => { run(base, 'clone', '-q', remote, target); for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@localhost'], ['commit.gpgsign', 'false']]) run(target, 'config', key, value); };
  const edit = (cwd: string, text: string, message: string) => { fs.writeFileSync(path.join(cwd, 'main.tex'), text); run(cwd, 'commit', '-qam', message); };
  const f = fixture();
  try {
    run(base, 'init', '-q', '--bare', '-b', 'main', remote); clone(root);
    fs.writeFileSync(path.join(root, 'main.tex'), 'Opening.\n'); run(root, 'add', '.'); run(root, 'commit', '-qm', 'Start'); run(root, 'push', '-q', '-u', 'origin', 'main');
    clone(other); edit(other, 'Their opening.\n', 'Reword the opening'); run(other, 'push', '-q');
    edit(root, 'My opening.\n', 'Rewrite the opening'); run(root, 'fetch', '-q');
    try { run(root, 'merge', '--no-edit', 'origin/main'); } catch { /* The conflict is the point. */ }
    f.store.saveProject({ id: f.task.projectId, name: 'Paper', path: root, createdAt: 1 });
    await assert.rejects(f.workspace.reviewWrite(f.task.id, true, async () => undefined), /Finish or abort the merge/);
    f.codex.ready = true;
    f.workspace.runtimes.codex.models = [{ id: 'deep', name: 'Deep', isDefault: true, efforts: ['low', 'high'], defaultEffort: 'high', serviceTiers: ['priority'] }];
    f.codex.handler = async method => {
      if (method === 'thread/start') return { thread: { id: 'merge-thread' } };
      fs.writeFileSync(path.join(root, 'main.tex'), 'My opening, as reworded.\n');
      setImmediate(() => {
        f.codex.emit('notification', { method: 'item/completed', params: { threadId: 'merge-thread', item: { id: 'reply', type: 'agentMessage', text: 'Kept your rewrite and their wording.' } } });
        f.codex.emit('notification', { method: 'turn/completed', params: { threadId: 'merge-thread', turn: { id: 'merge-turn', status: 'completed' } } });
      });
      return { turn: { id: 'merge-turn' } };
    };
    const before = run(root, 'rev-parse', 'HEAD');
    const resolve = (choice: Parameters<Workspace['resolveConflicts']>[1]) => f.workspace.resolveConflicts(f.task.projectId, choice);
    await assert.rejects(resolve({ agent: 'claude' }), /selected conflict-resolution agent is unavailable/);
    await assert.rejects(resolve({ agent: 'codex', model: 'unknown' }), /available model/);
    await assert.rejects(resolve({ agent: 'codex', model: 'deep', effort: 'medium' }), /does not support that reasoning effort/);
    await assert.rejects(resolve({ agent: 'codex', model: 'deep', serviceTier: 'unknown' }), /This speed is not available/);
    assert.ok(!f.codex.calls.some(call => call.method === 'thread/start'));
    const result = await resolve({ agent: 'codex', model: 'deep', effort: 'low', serviceTier: 'priority' });
    assert.equal(run(root, 'rev-parse', 'HEAD'), before, 'The author still commits the merge');
    assert.equal(run(root, 'diff', '--name-only', '--diff-filter=U'), 'main.tex');
    assert.deepEqual([result.summary, result.remaining, result.agent, result.git.merging?.conflicts], ['Kept your rewrite and their wording.', [], 'codex', []]);
    const start = f.codex.calls.find(call => call.method === 'thread/start')!.params, turn = f.codex.calls.find(call => call.method === 'turn/start')!.params;
    assert.deepEqual([start.cwd, start.sandbox, start.approvalPolicy, start.ephemeral, start.model, turn.effort, turn.serviceTier], [root, 'workspace-write', 'never', true, 'deep', 'low', 'priority']);
    for (const part of ['- main.tex', '- Rewrite the opening', '- Reword the opening', 'origin/main']) assert.ok(turn.input[0].text.includes(part), part);
    await assert.rejects(f.workspace.resolveConflicts(f.task.projectId), /No file has conflict markers left/);
  } finally { f.close(); fs.rmSync(base, { recursive: true, force: true }); }
});

for (const status of ['reviewing', 'interrupted'] as const) for (const mode of ['workspace', 'commit'] as const) test(`${status} tasks save to the manuscript using ${mode} without task branches`, async () => {
  const { Fixture, METHOD, fakeRound } = await import(new URL('../engine/tests/ts/helpers.ts', import.meta.url).href);
  const disk = new Fixture(), app = disk.app();
  const f = fixture(async (method, route, body: any) => {
    if (route.includes('/feedback')) return app.review.feedback('p-task');
    if (method === 'POST' && route.endsWith('/apply')) return await app.delivery.apply('p-task', body.keepCurrent, body.mode, body.message);
    return app.taskInfo('p-task');
  });
  try {
    const target = app.tasks.create('p-task', 'Isolated revision', [], ['paper'], true);
    disk.edit(target, METHOD, 'Method sentence 2.', 'Accepted isolated text.');
    const round = fakeRound(app, target.name);
    await app.review.decide(target.name, { id: 'accept-isolated', action: 'accept', round: round.number, changes: round.units.map((unit: any) => unit.id) });
    f.store.saveProject({ id: f.task.projectId, name: 'Paper', path: disk.root, createdAt: 1 });
    await f.workspace.refresh(f.task.id);
    assert.equal(f.store.task(f.task.id).deferred, true);
    assert.deepEqual(f.store.task(f.task.id).review?.files, [METHOD]);
    for (const blocked of ['running', 'waiting_input', 'queued', 'building', 'uncertain', 'failed', 'deleting'] as const) {
      f.store.updateTask(f.task.id, { status: blocked });
      await assert.rejects(f.workspace.applyTask(f.task.id), /Wait for the task/);
    }
    f.store.updateTask(f.task.id, { status, pendingReview: { route: '/decide', body: {}, previousStatus: status } });
    await assert.rejects(f.workspace.applyTask(f.task.id), /Wait for the task/);
    f.store.updateTask(f.task.id, { pendingReview: null });
    const gate = deferred<void>();
    const writing = f.workspace.reviewWrite(f.task.id, true, () => gate.promise);
    await assert.rejects(f.workspace.applyTask(f.task.id), /current review action/);
    gate.resolve(); await writing;
    const result = await f.workspace.applyTask(f.task.id, false, mode === 'commit' ? { message: 'Reviewed task' } : undefined);
    assert.equal(result.delivery?.mode, mode);
    assert.equal(f.store.task(f.task.id).delivery?.mode, mode);
    assert.equal(f.store.task(f.task.id).status, 'reviewing', 'saving finishes the review even if the agent was paused');
    assert.deepEqual(f.store.task(f.task.id).review?.files, []);
    assert.match(disk.read(METHOD), /Accepted isolated text/);
    assert.equal(result.git.files.length, mode === 'commit' ? 0 : 1);
    assert.equal(disk.repo.text(['for-each-ref', '--format=%(refname)', 'refs/heads/papilot/']), '');
    assert.equal(f.codex.calls.length, 0);
    if (mode === 'commit') {
      assert.equal(disk.repo.rev('HEAD'), result.delivery?.commit);
      assert.equal((await f.workspace.applyTask(f.task.id, false, { message: 'Retry' })).delivery?.commit, result.delivery?.commit);
    } else assert.deepEqual((await f.workspace.applyTask(f.task.id)).delivery, result.delivery);
  } finally { f.close(); await disk.close(); }
});

test('application conflicts automatically queue one AI suggestion and require review before saving', async () => {
  const { Fixture, METHOD, fakeRound } = await import(new URL('../engine/tests/ts/helpers.ts', import.meta.url).href);
  const disk = new Fixture(), app = disk.app();
  const f = fixture(async (method, route, body: any) => {
    if (route.includes('/feedback')) return app.review.feedback('p-task');
    if (method === 'POST' && route.endsWith('/apply')) return await app.delivery.apply('p-task', body.keepCurrent, body.mode, body.message);
    return app.taskInfo('p-task');
  });
  try {
    const target = app.tasks.create('p-task', 'Conflicting revision', [], ['paper'], true);
    disk.edit(target, METHOD, 'Method sentence 2.', 'Accepted proposal.');
    const round = fakeRound(app, target.name);
    await app.review.decide(target.name, { id: 'accept-before-conflict', action: 'accept', round: round.number, changes: round.units.map((unit: any) => unit.id) });
    disk.write(METHOD, disk.read(METHOD).replace('Method sentence 2.', 'Latest manuscript.'));
    f.store.saveProject({ id: f.task.projectId, name: 'Paper', path: disk.root, createdAt: 1 });
    f.store.updateTask(f.task.id, { worktree: target.worktree });
    await f.workspace.refresh(f.task.id);
    const result = await f.workspace.applyTask(f.task.id);
    assert.ok(result.reconciliation);
    assert.match(disk.read(METHOD), /Latest manuscript/);
    assert.equal(f.store.task(f.task.id).status, 'queued');
    const run = f.store.runs()[0];
    await f.workspace.refresh(f.task.id);
    assert.equal(f.store.runs().length, 1, 'refresh does not duplicate the automatic suggestion');
    assert.match(run.prompt, /Do not guess which scientific statement is correct/);
    assert.match(run.prompt, /Resolve conflicts yourself whenever/);
    assert.match(run.prompt, /Only when the available context cannot determine/);
    assert.match(run.prompt, /Use the user-input tool when available/);
    assert.match(run.prompt, /continue the merge after the author answers/);
    assert.match(run.prompt, /ask before making any edits/);
    assert.ok(run.prompt.includes(result.reconciliation.sourceAccepted));
    assert.ok(run.prompt.includes(METHOD));
    assert.doesNotMatch(f.store.items(f.task.id)[0].text, /git show|refs\//, 'internal version identifiers stay out of the displayed request');
    await assert.rejects(f.workspace.applyTask(f.task.id), /Wait for the task/);
    await f.workspace.interrupt(f.task.id);
    await assert.rejects(f.workspace.applyTask(f.task.id), /Wait for the task/);
    await assert.rejects(f.workspace.applyTask(f.task.id, true), /Wait for the task/, 'pausing an unfinished merge does not enable saving');
    f.store.saveRun({ ...run, status: 'completed' });
    f.store.updateTask(f.task.id, { status: 'reviewing' });
    await f.workspace.applyTask(f.task.id);
    assert.equal(f.store.runs().length, 1, 'retry cannot queue the same suggestion twice');
    disk.edit(target, METHOD, 'Latest manuscript.', 'Reviewed combined wording.');
    const next = fakeRound(app, target.name);
    await assert.rejects(f.workspace.applyTask(f.task.id), /Finish reviewing/);
    await app.review.decide(target.name, { id: 'accept-combination', action: 'accept', round: next.number, changes: next.units.map((unit: any) => unit.id) });
    await f.workspace.refresh(f.task.id);
    await f.workspace.interrupt(f.task.id);
    const applied = await f.workspace.applyTask(f.task.id);
    assert.equal(applied.delivery?.mode, 'workspace');
    assert.equal(f.store.task(f.task.id).reconciliation, null);
    assert.match(disk.read(METHOD), /Reviewed combined wording/);
  } finally { f.close(); await disk.close(); }
});

async function conflictAgentFixture() {
  const { Fixture, METHOD, fakeRound } = await import(new URL('../engine/tests/ts/helpers.ts', import.meta.url).href);
  const disk = new Fixture(), app = disk.app(), claude = new FakeCodex();
  const f = fixture(async (method, route, body: any) => {
    if (route.includes('/feedback')) return app.review.feedback('p-task');
    if (method === 'POST' && route.endsWith('/apply')) return await app.delivery.apply('p-task', body.keepCurrent, body.mode, body.message);
    return app.taskInfo('p-task');
  }, { claude });
  claude.handler = async (method: string) => method === 'turn/start' ? { turn: { id: 'claude-turn' } } : { thread: { id: 'claude-thread' } };
  f.workspace.runtimes.claude = { connected: true, authenticated: false, account: null, error: null, models: [{ id: 'opus', name: 'Opus', isDefault: true, efforts: ['high'], defaultEffort: 'high' }] };
  const target = app.tasks.create('p-task', 'Conflicting revision', [], ['paper'], true);
  disk.edit(target, METHOD, 'Method sentence 2.', 'Accepted proposal.');
  const round = fakeRound(app, target.name);
  await app.review.decide(target.name, { id: 'accept-before-conflict', action: 'accept', round: round.number, changes: round.units.map((unit: any) => unit.id) });
  disk.write(METHOD, disk.read(METHOD).replace('Method sentence 2.', 'Latest manuscript.'));
  f.store.saveProject({ id: f.task.projectId, name: 'Paper', path: disk.root, createdAt: 1 });
  f.store.updateTask(f.task.id, { worktree: target.worktree, agent: 'codex', model: 'codex-model', effort: 'xhigh' });
  f.store.saveRun({ id: 'first', taskId: f.task.id, requestKey: 'initial-' + f.task.id, prompt: 'Original request.', status: 'completed', createdAt: 1, finishedAt: 2 });
  await f.workspace.refresh(f.task.id);
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
  const wake = async () => { (f.workspace as unknown as { schedule(): void }).schedule(); await settle(); };
  return { f, disk, app, claude, target, METHOD, fakeRound, settle, wake };
}

test('the chosen conflict-resolution agent takes over a merge suggestion once it can, then the task returns to its agent', async () => {
  const { f, disk, app, claude, target, METHOD, fakeRound, settle, wake } = await conflictAgentFixture();
  try {
    // Saving queues the merge at once; it waits for the chosen agent, as a run waits for its agent.
    const result = await f.workspace.applyTask(f.task.id, false, undefined, { agent: 'claude', model: 'opus', effort: 'high' });
    assert.ok(result.reconciliation);
    await settle();
    const run = f.store.runs().find(run => run.requestKey === 'merge-review-' + result.reconciliation!.id)!;
    assert.equal(run.status, 'queued');
    assert.equal(f.store.task(f.task.id).agent, 'codex', 'nothing changes before the chosen agent can run');
    claude.ready = true; f.workspace.runtimes.claude.authenticated = true;
    await wake();
    const merging = f.store.task(f.task.id);
    assert.equal(merging.agent, 'claude'); assert.equal(merging.model, 'opus'); assert.equal(merging.effort, 'high');
    assert.equal(merging.permissions, 'auto', 'the conflict agent starts from its own default permissions, not the task\'s');
    assert.equal(merging.handoff, true);
    assert.deepEqual(merging.mergeReturn, { agent: 'codex', model: 'codex-model', effort: 'xhigh' });
    assert.ok(claude.calls.some(call => call.method === 'turn/start'), 'the merge turn runs on the chosen agent');
    // The author reviews the suggestion and saves; the task goes back to its agent, even while that one is offline.
    await (f.workspace as any).notification({ method: 'turn/completed', params: { threadId: 'claude-thread', turn: { id: 'claude-turn', status: 'interrupted' } } }, 'claude');
    await settle();
    f.store.saveRun({ ...f.store.runs().find(item => item.id === run.id)!, status: 'completed' });
    f.store.updateTask(f.task.id, { status: 'reviewing' });
    disk.edit(target, METHOD, 'Latest manuscript.', 'Reviewed combined wording.');
    const next = fakeRound(app, target.name);
    await app.review.decide(target.name, { id: 'accept-combination', action: 'accept', round: next.number, changes: next.units.map((unit: any) => unit.id) });
    await f.workspace.refresh(f.task.id);
    assert.equal(f.store.task(f.task.id).agent, 'claude', 'the merge is not resolved until it is saved');
    const applied = await f.workspace.applyTask(f.task.id, false, undefined, { agent: 'claude', model: 'opus', effort: 'high' });
    assert.equal(applied.delivery?.mode, 'workspace');
    const back = f.store.task(f.task.id);
    assert.equal(back.reconciliation, null);
    assert.equal(back.agent, 'codex'); assert.equal(back.model, 'codex-model'); assert.equal(back.effort, 'xhigh');
    assert.equal(back.mergeReturn, null);
    assert.equal(back.handoff, true, 'the task\'s agent is told what happened during the merge');
  } finally { f.close(); await disk.close(); }
});

test('a queued Codex merge suggestion uses Standard when its chosen speed disappears', async () => {
  const { f, disk, settle, wake } = await conflictAgentFixture();
  try {
    const model = { id: 'merge-model', name: 'Merge model', isDefault: true, efforts: ['high'], defaultEffort: 'high', serviceTiers: ['priority', 'ultrafast'] };
    f.workspace.runtimes.codex.models = [model];
    const choice = { agent: 'codex' as const, model: model.id, serviceTier: 'ultrafast' };
    const result = await f.workspace.applyTask(f.task.id, false, undefined, choice);
    assert.ok(result.reconciliation);
    const run = () => f.store.runs().find(run => run.requestKey === 'merge-review-' + result.reconciliation!.id);
    await settle();
    assert.equal(run()?.status, 'queued');
    model.serviceTiers.pop();
    f.codex.ready = true;
    await wake();
    assert.equal(run()?.status, 'running');
    assert.equal(f.codex.calls.find(call => call.method === 'turn/start')?.params.serviceTier, 'default');
    assert.deepEqual(f.store.task(f.task.id).mergeAgent, choice);
  } finally { f.close(); await disk.close(); }
});

test('a queued merge with the same Codex settings keeps its task permissions and saved speed', async () => {
  const { f, disk, settle, wake } = await conflictAgentFixture();
  try {
    const model = { id: 'codex-model', name: 'Codex', isDefault: true, efforts: ['xhigh'], defaultEffort: 'xhigh', serviceTiers: ['priority'] };
    f.workspace.runtimes.codex.models = [model];
    const choice = { agent: 'codex' as const, model: model.id, effort: 'xhigh', serviceTier: 'ultrafast' };
    f.store.updateTask(f.task.id, { permissions: 'full', serviceTier: choice.serviceTier });
    const result = await f.workspace.applyTask(f.task.id, false, undefined, choice);
    assert.ok(result.reconciliation);
    await settle();
    f.codex.ready = true;
    await wake();
    const run = f.store.runs().find(run => run.requestKey === 'merge-review-' + result.reconciliation!.id);
    const task = f.store.task(f.task.id);
    assert.equal(run?.status, 'running');
    assert.equal(f.codex.calls.find(call => call.method === 'turn/start')?.params.serviceTier, 'default');
    assert.equal(task.permissions, 'full');
    assert.equal(task.serviceTier, 'ultrafast');
    assert.equal(task.mergeReturn, undefined);
  } finally { f.close(); await disk.close(); }
});

test('a conflict-resolution agent that cannot take the task fails the merge run instead of using another agent', async () => {
  const { f, disk, claude, settle, wake } = await conflictAgentFixture();
  try {
    claude.ready = true; f.workspace.runtimes.claude.authenticated = true;
    const result = await f.workspace.applyTask(f.task.id, false, undefined, { agent: 'claude', model: 'retired-model' });
    await settle(); await wake();
    const run = f.store.runs().find(run => run.requestKey === 'merge-review-' + result.reconciliation!.id)!;
    assert.equal(run.status, 'failed');
    const task = f.store.task(f.task.id);
    assert.equal(task.status, 'failed');
    assert.match(task.error ?? '', /The selected conflict-resolution agent is unavailable/);
    assert.equal(task.agent, 'codex'); assert.equal(task.mergeReturn, undefined);
    assert.equal(claude.calls.filter(call => call.method === 'turn/start').length, 0);
  } finally { f.close(); await disk.close(); }
});

test('without a chosen conflict-resolution agent, the task\'s own agent prepares the merge suggestion', async () => {
  const { Fixture, METHOD, fakeRound } = await import(new URL('../engine/tests/ts/helpers.ts', import.meta.url).href);
  const disk = new Fixture(), app = disk.app();
  const f = fixture(async (method, route, body: any) => {
    if (route.includes('/feedback')) return app.review.feedback('p-task');
    if (method === 'POST' && route.endsWith('/apply')) return await app.delivery.apply('p-task', body.keepCurrent, body.mode, body.message);
    return app.taskInfo('p-task');
  });
  try {
    const target = app.tasks.create('p-task', 'Conflicting revision', [], ['paper'], true);
    disk.edit(target, METHOD, 'Method sentence 2.', 'Accepted proposal.');
    const round = fakeRound(app, target.name);
    await app.review.decide(target.name, { id: 'accept-before-conflict', action: 'accept', round: round.number, changes: round.units.map((unit: any) => unit.id) });
    disk.write(METHOD, disk.read(METHOD).replace('Method sentence 2.', 'Latest manuscript.'));
    f.store.saveProject({ id: f.task.projectId, name: 'Paper', path: disk.root, createdAt: 1 });
    f.store.updateTask(f.task.id, { worktree: target.worktree, agent: 'codex', model: 'codex-model' });
    await f.workspace.refresh(f.task.id);
    const result = await f.workspace.applyTask(f.task.id);
    assert.ok(result.reconciliation);
    const task = f.store.task(f.task.id);
    assert.equal(task.agent, 'codex'); assert.equal(task.model, 'codex-model');
    assert.equal(task.mergeReturn, undefined);
  } finally { f.close(); await disk.close(); }
});

for (const recovery of ['lost-response', 'restart', 'legacy-manual'] as const) test(`merge suggestions recover after ${recovery} without duplicate agent runs`, async () => {
  const { Fixture, METHOD, fakeRound } = await import(new URL('../engine/tests/ts/helpers.ts', import.meta.url).href);
  const disk = new Fixture(), app = disk.app();
  const f = fixture(async (method, route) => {
    if (route.includes('/feedback')) return app.review.feedback('p-task');
    if (method === 'POST' && route.endsWith('/apply')) { await app.delivery.apply('p-task'); throw new Error('Response lost'); }
    return app.taskInfo('p-task');
  });
  try {
    const target = app.tasks.create('p-task', 'Review', [], ['paper'], true);
    disk.edit(target, METHOD, 'Method sentence 2.', 'Accepted proposal.');
    const round = fakeRound(app, target.name);
    await app.review.decide(target.name, { id: crypto.randomUUID(), action: 'accept', round: round.number, changes: round.units.map((unit: any) => unit.id) });
    disk.write(METHOD, disk.read(METHOD).replace('Method sentence 2.', 'Latest text.'));
    f.store.saveProject({ id: f.task.projectId, name: 'Paper', path: disk.root, createdAt: 1 });
    f.store.updateTask(f.task.id, { worktree: target.worktree, deferred: true });
    if (recovery === 'lost-response') await f.workspace.applyTask(f.task.id);
    else {
      const merge = (await app.delivery.apply(target.name)).reconciliation!;
      if (recovery === 'legacy-manual') {
        // Older sessions could stop at the manual choice. Keep their edits
        // intact, but let AI finish instead of reopening the removed editor.
        app.store.execute('UPDATE reconciliations SET data=? WHERE task=?', JSON.stringify({ ...merge, resolution: 'manual' }), target.name);
        disk.edit(target, METHOD, 'Detail sentence 2.', 'Existing draft detail.');
      }
      await f.workspace.refresh(f.task.id);
      if (recovery === 'legacy-manual') assert.match(fs.readFileSync(path.join(target.worktree, METHOD), 'utf8'), /Existing draft detail/);
    }
    assert.equal(f.store.task(f.task.id).status, 'queued');
    assert.equal(f.store.runs().length, 1);
    await f.workspace.refresh(f.task.id);
    assert.equal(f.store.runs().length, 1);
    assert.match(disk.read(METHOD), /Latest text/);
  } finally { f.close(); await disk.close(); }
});

for (const stage of ['reviewed', 'interrupted', 'waiting_input'] as const) test(`automatic conflict recovery respects ${stage} tasks`, async () => {
  const { Fixture, METHOD, fakeRound } = await import(new URL('../engine/tests/ts/helpers.ts', import.meta.url).href);
  const disk = new Fixture(), app = disk.app();
  const f = fixture(async (_method, route) => route.includes('/feedback') ? app.review.feedback('p-task') : app.taskInfo('p-task'));
  try {
    const target = app.tasks.create('p-task', 'Review', [], ['paper'], true);
    disk.edit(target, METHOD, 'Method sentence 2.', 'Accepted proposal.');
    const round = fakeRound(app, target.name);
    await app.review.decide(target.name, { id: crypto.randomUUID(), action: 'accept', round: round.number, changes: round.units.map((unit: any) => unit.id) });
    disk.write(METHOD, disk.read(METHOD).replace('Method sentence 2.', 'Latest text.'));
    await app.delivery.apply(target.name);
    if (stage === 'reviewed') {
      disk.edit(target, METHOD, 'Latest text.', 'Combined proposal.');
      fakeRound(app, target.name);
    }
    f.store.saveProject({ id: f.task.projectId, name: 'Paper', path: disk.root, createdAt: 1 });
    f.store.updateTask(f.task.id, { worktree: target.worktree, deferred: true, status: stage === 'reviewed' ? 'reviewing' : stage });
    await f.workspace.refresh(f.task.id);
    assert.equal(f.store.runs().length, 0, 'do not replace a review or restart paused work');
    assert.match(disk.read(METHOD), /Latest text/);
  } finally { f.close(); await disk.close(); }
});

const failedTurn = (error: { message: string; codexErrorInfo: unknown }) => ({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn-new', status: 'failed', error } } });

test('a Codex turn that lost its sign-in shows Codex signed out, and Refresh restarts it with the host\'s current sign-in', async () => {
  const f = fixture();
  let closes = 0, starts = 0;
  try {
    f.workspace.runtime.connected = true;
    await agentTurn(f);
    // Another Codex on the host signed in again, which revoked this one's refresh token.
    await (f.workspace as any).notification(failedTurn({ message: 'Your access token could not be refreshed because you have since logged out or signed in to another account. Please sign in again.', codexErrorInfo: 'other' }));
    assert.equal(f.store.task(f.task.id).status, 'failed');
    assert.match(f.store.task(f.task.id).error || '', /could not be refreshed/, 'the task keeps what Codex said');
    assert.deepEqual([f.workspace.runtime.connected, f.workspace.runtime.authenticated, f.workspace.runtime.account], [true, false, null]);
    assert.match(f.workspace.runtime.error || '', /Select Refresh/);
    // A helper turn still waiting when Refresh restarts Codex fails at once rather than at its timeout.
    f.codex.handler = async method => method === 'thread/start' ? { thread: { id: 'helper' } } : { turn: { id: 'helper-turn' } };
    const helper = (f.workspace as any).helperTurn('codex', { cwd: '/unused', sandbox: 'read-only', instructions: '', prompt: 'Write.', timeout: 600000, what: 'write a commit message' });
    await tick();
    (f.codex as any).close = () => { closes++; f.codex.ready = false; };
    (f.codex as any).start = async () => { starts++; f.codex.ready = true; };
    f.codex.handler = async method => method === 'account/read' ? { account: { email: 'me@example.com' }, requiresOpenaiAuth: true } : method === 'model/list' ? { data: [] } : {};
    await (f.workspace as any).connectAgent('codex');
    await assert.rejects(helper, /Codex disconnected before it could write a commit message/);
    assert.deepEqual([closes, starts], [1, 1], 'Refresh starts Codex again, so it reads the current sign-in');
    assert.deepEqual([f.workspace.runtime.connected, f.workspace.runtime.authenticated, f.workspace.runtime.account, f.workspace.runtime.error], [true, true, 'me@example.com', null]);
    await (f.workspace as any).connectAgent('codex');
    assert.equal(closes, 1, 'a signed-in Codex keeps running');
  } finally { f.close(); }
});

test('other Codex failures leave it signed in, and an unauthorized account read shows it signed out', async () => {
  const f = fixture();
  try {
    f.workspace.runtime.connected = true;
    await agentTurn(f);
    await (f.workspace as any).notification(failedTurn({ message: 'The model `gpt-x` does not exist or you do not have access to it.', codexErrorInfo: 'modelNotFound' }));
    assert.equal(f.store.task(f.task.id).status, 'failed');
    assert.deepEqual([f.workspace.runtime.authenticated, f.workspace.runtime.error], [true, null]);
    // A Codex started with a revoked sign-in may refuse to read the account at all.
    (f.codex as any).start = async () => { f.codex.ready = true; };
    f.codex.handler = async method => { if (method === 'account/read') throw new RpcResponseError('workspace routing discovery unauthorized (401)'); return {}; };
    await (f.workspace as any).connectAgent('codex');
    assert.deepEqual([f.workspace.runtime.connected, f.workspace.runtime.authenticated], [true, false], 'signed out offers Refresh rather than an unavailable agent');
    assert.match(f.workspace.runtime.error || '', /Select Refresh/);
  } finally { f.close(); }
});

test('closing the workspace during asynchronous discovery does not start the detected agent', async () => {
  const f = fixture(), detection = deferred<boolean>();
  let starts = 0;
  f.codex.ready = false;
  (f.codex as any).detect = () => detection.promise;
  (f.codex as any).start = async () => { starts++; };
  try {
    const connecting = (f.workspace as any).connectAgent('codex');
    f.workspace.close();
    detection.resolve(true);
    await connecting;
    assert.equal(starts, 0);
  } finally { detection.resolve(false); f.close(); }
});

for (const asynchronous of [false, true]) test(`agents with ${asynchronous ? 'asynchronous' : 'synchronous'} detection are only started when found, and Reconnect looks again`, async () => {
  const store = new Store(':memory:');
  class Detected extends FakeCodex {
    found = false; starts = 0;
    detect() { return asynchronous ? Promise.resolve(this.found) : this.found; }
    async start() { this.starts++; this.ready = true; }
    handler = async (method: string): Promise<any> => method === 'account/read' ? { account: { type: 'Local configuration' }, requiresOpenaiAuth: false } : method === 'model/list' ? { data: [] } : {};
  }
  const codex = new FakeCodex(); codex.handler = async (method: string) => method === 'account/read' ? { account: { email: 'me@example.com' }, requiresOpenaiAuth: false } : { data: [] };
  (codex as any).start = async () => { codex.ready = true; };
  const qwen = new Detected();
  const others = Object.fromEntries((['claude', 'cursor', 'copilot', 'grok', 'antigravity', 'kimi', 'glm', 'deepseek', 'opencode'] as const).map(id => [id, Object.assign(new Detected(), { found: false })]));
  const workspace = new Workspace(store, codex as unknown as Codex, async () => { throw new Error('unused'); }, { ...others, qwen } as any);
  try {
    await workspace.connect();
    assert.equal(qwen.starts, 0);
    assert.equal(workspace.runtimes.qwen.installed, false);
    assert.equal(workspace.runtimes.qwen.error, null);
    assert.equal(workspace.runtimes.codex.installed, true);
    qwen.found = true;
    // Detection is cached for the process; only Reconnect looks again.
    await workspace.connect();
    assert.equal(qwen.starts, 0);
    await workspace.connect(true);
    assert.equal(qwen.starts, 1);
    assert.deepEqual([workspace.runtimes.qwen.installed, workspace.runtimes.qwen.connected, workspace.runtimes.qwen.authenticated], [true, true, true]);
    // A connected agent stays offered even if it can no longer be found.
    qwen.found = false;
    await workspace.connect();
    assert.equal(workspace.runtimes.qwen.installed, true);
  } finally { workspace.close(); store.close(); }
});

for (const pause of ['start', 'account/read']) test('closing during agent startup stops further requests after ' + pause, async () => {
  const store = new Store(':memory:');
  const starting = deferred<void>(), release = deferred<void>();
  class Slow extends FakeCodex {
    detect() { return true; }
    async start() {
      if (pause === 'start') { starting.resolve(); await release.promise; }
      this.ready = true;
    }
  }
  const agent = new Slow();
  agent.handler = async method => {
    if (method === 'account/read') { starting.resolve(); await release.promise; }
    return { account: { type: 'Local configuration' } };
  };
  const workspace = new Workspace(store, agent as unknown as Codex, async () => { throw new Error('unused'); }, {}, ['codex']);
  const connecting = workspace.connect();
  try {
    await starting.promise;
    await workspace.close();
    store.close();
    let changes = 0;
    workspace.on('change', () => { changes++; });
    release.resolve();
    await connecting;
    assert.deepEqual(agent.calls.map(call => call.method), pause === 'start' ? [] : ['account/read']);
    assert.equal(agent.ready, false);
    assert.equal(workspace.runtimes.codex.connected, false);
    assert.equal(changes, 0);
  } finally { release.resolve(); }
});

test('connecting many agents at startup runs three at a time, not all at once', async () => {
  const store = new Store(':memory:');
  let inFlight = 0, peak = 0;
  class Slow extends FakeCodex {
    detect() { return true; }
    async start() {
      inFlight++; peak = Math.max(peak, inFlight);
      await new Promise(resolve => setTimeout(resolve, 30));
      inFlight--; this.ready = true;
    }
    handler = async (method: string): Promise<any> => method === 'account/read' ? { account: { type: 'Local configuration' }, requiresOpenaiAuth: false } : { data: [] };
  }
  const ids = ['papilot', 'pi', 'claude', 'cursor', 'copilot', 'grok', 'kimi', 'qwen'] as const;
  const others = Object.fromEntries(ids.map(id => [id, new Slow()]));
  const codex = new Slow();
  const workspace = new Workspace(store, codex as unknown as Codex, async () => { throw new Error('unused'); }, others as any, [...ids, 'codex']);
  try {
    await workspace.connect();
    assert.ok(peak <= 3, `peak concurrent connects was ${peak}`);
    assert.ok(peak >= 2, 'connects still overlap instead of running one by one');
    for (const id of [...ids, 'codex'] as const)
      assert.equal(workspace.runtimes[id].connected, true, `${id} connected`);
  } finally { workspace.close(); store.close(); }
});

test('AI review refuses an adapter without read-only support before creating a task or manuscript copy', async () => {
  const f = fixture();
  try {
    f.codex.supportsReadOnlyTasks = false;
    let prepared = false;
    await assert.rejects(f.workspace.createTask({ id: 'unsupported-review-task', projectId: f.task.projectId, title: 'Review', instructions: 'Check assumptions.',
      prepareReview: async () => { prepared = true; return { key: 'never', lines: [] }; } }), /The selected agent does not support read-only AI review\. Select another agent\./);
    assert.equal(f.store.findTask('unsupported-review-task'), undefined);
    assert.equal(prepared, false);
    assert.equal(f.calls.length, 0);
    assert.equal(f.codex.calls.length, 0);
  } finally { f.close(); }
});

test('saved AI reviews cannot retry or run on an adapter without read-only support', async () => {
  const f = fixture();
  try {
    f.codex.supportsReadOnlyTasks = false;
    f.codex.ready = true;
    f.store.updateTask(f.task.id, { mode: 'review', worktree: reviewCopy(), aiReview: { key: 'saved-review' } });
    f.store.saveReviewInput(f.task.id, { key: 'saved-review', lines: [] });
    assert.throws(() => f.workspace.retryTask(f.task.id), /The selected agent does not support read-only AI review\. Select another agent\./);
    // The fixture's thread is already loaded, so this exercises the path that
    // never asks the adapter for thread/start or thread/resume again.
    const run = await f.workspace.enqueue(f.task.id, 'Continue this review.', 'unsupported-saved-review', false);
    await tick(); await tick();
    assert.equal(f.store.runByKey(run.requestKey)?.status, 'failed');
    assert.equal(f.store.task(f.task.id).error, 'The selected agent does not support read-only AI review. Select another agent.');
    assert.equal(f.codex.calls.some(call => ['thread/start', 'thread/resume', 'turn/start'].includes(call.method)), false);
    assert.equal(f.calls.length, 0);
  } finally { f.close(); }
});

test('an adapter that refuses read-only tasks can still run editing turns', async () => {
  const f = fixture();
  try {
    f.codex.supportsReadOnlyTasks = false;
    f.codex.ready = true;
    await f.workspace.enqueue(f.task.id, 'Edit the introduction.', 'supported-editing-turn', false);
    await tick(); await tick();
    assert.ok(f.codex.calls.some(call => call.method === 'turn/start'));
  } finally { f.close(); }
});

test('closing the workspace while recovering an AI review PDF leaves the turn unsent', { timeout: 5000 }, async () => {
  const f = fixture(), resolving = deferred<void>(), pdf = deferred<string | undefined>();
  f.workspace.resolveReviewPdf = () => { resolving.resolve(); return pdf.promise; };
  try {
    f.store.updateTask(f.task.id, { mode: 'review', worktree: reviewCopy(), aiReview: { key: 'saved-review' } });
    f.store.saveReviewInput(f.task.id, { key: 'saved-review', lines: [] });
    f.codex.ready = true;
    await f.workspace.enqueue(f.task.id, 'Continue reviewing.', 'review-before-shutdown');
    await resolving.promise;
    await f.workspace.close();
    pdf.resolve('/saved-review.pdf');
    await tick();
    assert.ok(!f.codex.calls.some(call => call.method === 'turn/start'));
  } finally { pdf.resolve(undefined); f.close(); }
});

test('AI review uses normal agent tools and approvals, saves PDF notes, and never publishes or delivers edits', async () => {
  const f = fixture();
  try {
    const worktree = reviewCopy();
    f.store.updateTask(f.task.id, { mode: 'review', worktree, aiReview: { key: 'pdf-original' }, threadId: null });
    f.store.saveReviewInput(f.task.id, { key: 'pdf-original', lines: [{ id: 'p1-l1', page: 0, text: 'This always holds.', rect: [0.1, 0.2, 0.7, 0.25] }] });
    f.codex.ready = true;
    await f.workspace.enqueue(f.task.id, 'Check the assumptions.', 'ai-review-run');
    await tick(); await tick();
    const start = f.codex.calls.find(call => call.method === 'thread/start')!.params;
    assert.equal(start.sandbox, 'workspace-write');
    assert.equal(start.approvalPolicy, 'on-request');
    assert.equal(start.config.web_search, 'live');
    assert.equal(start.dynamicTools, undefined);
    assert.match(start.developerInstructions, /Do not edit the manuscript/);
    // A review started by an older Papilot, without a saved text file, gets one.
    assert.equal(savedText(worktree), 'p1-l1\tThis always holds.\n');
    const request = f.codex.calls.find(call => call.method === 'turn/start')!.params.input[0].text;
    assert.ok(request.includes(path.join(worktree, '.papilot-pdf-lines.txt')));
    assert.doesNotMatch(request, /This always holds/);
    (f.workspace as any).serverRequest({ id: 100, method: 'item/fileChange/requestApproval', params: { threadId: 'thread', turnId: 'turn-new' } });
    assert.equal(f.codex.rejections.length, 0);
    assert.equal(f.workspace.requests.size, 1);
    await (f.workspace as any).notification({ method: 'item/completed', params: { threadId: 'thread', turnId: 'turn-new', item: { id: 'answer', type: 'agentMessage', text: JSON.stringify({ summary: 'Clarify the assumptions.', notes: [{ start: 'p1-l1', end: 'p1-l1', comment: 'Which assumptions are required?' }] }) } } });
    await (f.workspace as any).notification({ method: 'item/completed', params: { threadId: 'thread', turnId: 'turn-new', item: { id: 'denied', type: 'toolCall', status: 'declined', text: 'The CLI could not use Bash.' } } });
    const completion = { method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn-new', status: 'completed' } } };
    await (f.workspace as any).notification(completion);
    await (f.workspace as any).notification(completion);
    assert.equal(f.store.items(f.task.id).find(item => item.id.endsWith(':denied'))?.type, 'tool');
    const notes = f.store.annotations(f.task.projectId);
    assert.equal(notes.length, 1);
    assert.equal(notes[0].key, 'pdf-original');
    assert.deepEqual(notes[0].rects, [[0.1, 0.2, 0.7, 0.25]]);
    assert.equal(notes[0].taskId, undefined, 'Findings remain available for the author to choose');
    assert.deepEqual(notes[0].aiReview, { taskId: f.task.id, agent: 'codex' });
    assert.equal(f.store.task(f.task.id).status, 'reviewing');
    assert.equal(f.store.task(f.task.id).aiReview?.notes, 1);
    assert.equal(f.store.runs()[0].reviewRound, null);
    await f.workspace.refresh(f.task.id);
    assert.equal(f.calls.length, 0, 'No engine feedback, publish, build or delivery requests');
    assert.throws(() => f.workspace.publish(f.task.id), /cannot publish/);
    await assert.rejects(f.workspace.applyTask(f.task.id), /no manuscript changes/);
    await assert.rejects(f.workspace.reviewWrite(f.task.id, true, async () => {}), /PDF notes/);
    await assert.rejects(f.workspace.enqueue(f.task.id, 'Apply the notes', 'wrong-mode', true, { notes }), /editing task/);
    assert.equal(f.store.items(f.task.id).filter(item => item.type === 'assistant').at(-1)!.text, 'Clarify the assumptions.');
  } finally { f.close(); }
});

test('a review containing a 14-line suggestion completes and retains every finding', async () => {
  const f = fixture();
  try {
    const lines = Array.from({ length: 20 }, (_, index) => ({ id: `p13-l${index + 1}`, page: 12, text: `Line ${index + 1}`, rect: [0.1, index / 30, 0.8, (index + 1) / 30] as [number, number, number, number] }));
    f.store.updateTask(f.task.id, { mode: 'review', worktree: reviewCopy(), aiReview: { key: 'pdf' } });
    f.store.saveReviewInput(f.task.id, { key: 'pdf', lines });
    f.codex.ready = true;
    await f.workspace.enqueue(f.task.id, 'Review.', 'long-passage-review');
    await tick(); await tick();
    const text = JSON.stringify({ summary: 'Clarify the comparison.', notes: [{ start: 'p13-l1', end: 'p13-l1', comment: 'Define the term.' }, { start: 'p13-l7', end: 'p13-l20', comment: 'Explain the page reflow case.' }] });
    await (f.workspace as any).notification({ method: 'item/completed', params: { threadId: 'thread', turnId: 'turn-new', item: { id: 'answer', type: 'agentMessage', text } } });
    const completion = { method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn-new', status: 'completed' } } };
    await (f.workspace as any).notification(completion);
    await (f.workspace as any).notification(completion);
    assert.equal(f.store.task(f.task.id).status, 'reviewing');
    assert.equal(f.store.task(f.task.id).error, null);
    assert.equal(f.store.task(f.task.id).aiReview?.notes, 2);
    const notes = f.store.annotations(f.task.projectId);
    assert.equal(notes.length, 2);
    assert.deepEqual(notes[1].rects, lines.slice(6, 20).map(line => line.rect));
    assert.equal(f.store.items(f.task.id).at(-1)!.text, 'Clarify the comparison.');
    assert.equal(f.calls.length, 0);
  } finally { f.close(); }
});

test('an invalid AI response creates no partial notes and a follow-up can recover', async () => {
  const f = fixture();
  try {
    f.store.updateTask(f.task.id, { mode: 'review', worktree: reviewCopy(), aiReview: { key: 'pdf' } });
    f.store.saveReviewInput(f.task.id, { key: 'pdf', lines: [{ id: 'p1-l1', page: 0, text: 'A claim.', rect: [0, 0, 1, 1] }] });
    f.codex.ready = true;
    const finish = async (text: string, key: string) => {
      await f.workspace.enqueue(f.task.id, 'Review.', key);
      await tick(); await tick();
      await (f.workspace as any).notification({ method: 'item/completed', params: { threadId: 'thread', turnId: 'turn-new', item: { id: key, type: 'agentMessage', text } } });
      await (f.workspace as any).notification({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn-new', status: 'completed' } } });
    };
    await finish(JSON.stringify({ summary: 'Review', notes: [{ start: 'p1-l1', end: 'p1-l1', comment: 'Valid' }, { start: 'missing', end: 'missing', comment: 'Invalid' }] }), 'invalid');
    assert.equal(f.store.annotations(f.task.projectId).length, 0);
    assert.equal(f.store.task(f.task.id).status, 'failed');
    await finish(JSON.stringify({ summary: 'No actionable issues.', notes: [] }), 'retry');
    assert.equal(f.store.task(f.task.id).status, 'reviewing');
    assert.equal(f.store.task(f.task.id).aiReview?.notes, 0);
  } finally { f.close(); }
});

test('reconciling an AI review recovers annotations from the completed thread reply', async () => {
  const f = fixture();
  try {
    f.store.updateTask(f.task.id, { mode: 'review', aiReview: { key: 'pdf' } });
    f.store.saveReviewInput(f.task.id, { key: 'pdf', lines: [{ id: 'p1-l1', page: 0, text: 'A claim.', rect: [0, 0, 1, 1] }] });
    const run = uncertainRun(f);
    f.codex.handler = async () => ({ thread: { status: { type: 'loaded' }, turns: [{ ...identifiedTurn(run, 'completed'), items: [{ type: 'userMessage', clientId: run.id }, { id: 'reply', type: 'agentMessage', text: JSON.stringify({ summary: 'Needs evidence.', notes: [{ start: 'p1-l1', end: 'p1-l1', comment: 'Support this claim.' }] }) }] }] } });
    await f.workspace.reconcile(f.task.id);
    assert.equal(f.store.task(f.task.id).status, 'reviewing');
    assert.equal(f.store.annotations(f.task.projectId)[0].comment, 'Support this claim.');
    assert.equal(f.calls.length, 0);
  } finally { f.close(); }
});

test('creating an AI review skill task persists its snapshot and queues review-only instructions once', async () => {
  const worktree = reviewCopy();
  const f = fixture(async (_method, route) => route === '/api/tasks' ? { worktree, deferred: true } : {});
  try {
    const reviewInput = { key: 'pdf-at-start', lines: [{ id: 'p1-l1', page: 0, text: 'Read this claim.', rect: [0.1, 0.2, 0.8, 0.3] as [number, number, number, number] }] };
    const input = { id: 'ai-review-task-0001', projectId: f.task.projectId, title: 'AI review', instructions: '', skill: 'ai-review', prepareReview: async () => reviewInput };
    assert.equal((await f.workspace.createTask(input)).status, 'preparing');
    const created = await f.workspace.prepareTask(input.id);
    assert.equal(created.mode, 'review');
    assert.equal(created.worktree, worktree);
    assert.equal(created.status, 'queued');
    assert.deepEqual(f.store.reviewInput(created.id), reviewInput);
    assert.equal(savedText(worktree), 'p1-l1\tRead this claim.\n');
    assert.ok(f.store.runs().find(run => run.taskId === created.id)!.reviewRequestOnly);
    assert.match(f.store.runs().find(run => run.taskId === created.id)!.prompt, /do not edit, rewrite, commit, or apply changes/i);
    assert.equal(f.store.items(created.id)[0].meta?.skill?.id, 'ai-review');
    assert.equal(f.store.items(created.id)[0].text, '');
    assert.equal((await f.workspace.createTask(input)).id, created.id);
    assert.equal(f.calls.filter(call => call.route === '/api/tasks').length, 1);
    await assert.rejects(f.workspace.createTask({ ...input, prepareReview: undefined, instructions: 'Edit it.' }), /Invalid task ID/);
    for (const agent of AGENT_IDS.filter(id => id !== 'collaboration' && id !== 'chatgpt')) {
      const selection = { ...input, id: `ai-review-client-${agent}`, agent };
      if (['qoder', 'codebuddy', 'hermes', 'workbuddy', 'zcode'].includes(agent)) {
        await assert.rejects(f.workspace.createTask(selection), /The selected agent does not support read-only AI review\. Select another agent\./);
        assert.equal(f.store.findTask(selection.id), undefined);
        continue;
      }
      const task = await f.workspace.createTask(selection);
      assert.equal(task.agent, agent);
      assert.equal(task.mode, 'review');
      await f.workspace.prepareTask(task.id);
    }
  } finally { f.close(); }
});

test('an AI review whose manuscript copy cannot be read discards the copy, so a retry copies it again', async () => {
  const worktree = reviewCopy();
  const f = fixture(async (_method, route) => route === '/api/tasks' ? { worktree, deferred: true } : route.endsWith('/finish') ? { task: 'p-ai-review-retry-task', finished: true } : {});
  try {
    const captured = { key: 'task-pdf', pdf: '/saved-review.pdf', lines: [{ id: 'p1-l1', page: 0, text: 'The fixed copy.', rect: [0.1, 0.2, 0.8, 0.3] as [number, number, number, number] }] };
    let fail = true;
    const input = { id: 'ai-review-retry-task', projectId: f.task.projectId, title: 'AI review', instructions: '', skill: 'ai-review', prepareReview: async () => { if (fail) throw new Error('The manuscript could not be compiled for AI review.'); return captured; } };
    await f.workspace.createTask(input);
    await assert.rejects(preparation(f, input.id), /could not be compiled/);
    assert.equal(f.store.task(input.id).status, 'failed');
    assert.match(f.store.task(input.id).error!, /could not be compiled/);
    assert.deepEqual(f.store.task(input.id).preparation, {}, 'the engine finished the copy, so deleting the task needs no engine');
    assert.deepEqual(f.calls.map(call => call.route), ['/api/tasks', '/api/tasks/p-ai-review-retry-task/finish']);
    assert.deepEqual(f.calls[1].body, { force: true });
    fail = false;
    await f.workspace.createTask(input);
    const created = await preparation(f, input.id);
    assert.equal(created.aiReview?.key, 'task-pdf');
    assert.equal(savedText(worktree), 'p1-l1\tThe fixed copy.\n');
    assert.equal(f.calls.filter(call => call.route === '/api/tasks').length, 2);
  } finally { f.close(); }
});

test('AI review captures the task worktree before enqueueing and retries keep that snapshot', async () => {
  const worktree = reviewCopy();
  const f = fixture(async (_method, route) => route === '/api/tasks' ? { worktree, deferred: true } : {});
  try {
    const captured = { key: 'task-pdf', pdf: '/saved-review.pdf', lines: [{ id: 'p1-l1', page: 0, text: 'The task copy.', rect: [0.1, 0.2, 0.8, 0.3] as [number, number, number, number] }] };
    let calls = 0;
    const input = { id: 'ai-review-copy-task', projectId: f.task.projectId, title: 'AI review', instructions: '', skill: 'ai-review', prepareReview: async (copy: string) => { calls++; assert.equal(copy, worktree); return captured; } };
    await f.workspace.createTask(input);
    const created = await f.workspace.prepareTask(input.id);
    assert.equal(created.aiReview?.key, 'task-pdf');
    assert.deepEqual(f.store.reviewInput(created.id), captured);
    assert.equal(savedText(worktree), 'p1-l1\tThe task copy.\n');
    await f.workspace.createTask(input); assert.equal(calls, 1);
    f.store.saveAnnotation({ id: 'private-finding', projectId: f.task.projectId, key: 'task-pdf', page: 0, rect: [0, 0, 1, 1], comment: 'Clarify.', quote: 'Claim', source: null, createdAt: 1, aiReview: { taskId: created.id, agent: 'codex' } });
    await assert.rejects(f.workspace.createTask({ id: 'send-private-finding', projectId: f.task.projectId, title: 'Edit', instructions: '', annotations: ['private-finding'] }), /no longer available/);
  } finally { f.close(); }
});

test('a task prepared while the paper switched documents is created on the document it was started on', async () => {
  let asks = 0;
  const f = fixture(async (_method, route, body) => {
    if (route !== '/api/tasks') return {};
    // The paper switches while the engine is still making another copy.
    if (++asks === 1) { f.store.updateTask('switched-document-task', { document: 'thesis/main.tex' }); throw new Error('Task "p-switched-document-task" is being created. Try again in a moment.'); }
    return { worktree: '/task-copy', deferred: true, document: (body as { document?: string }).document ?? 'letter/response.tex' };
  });
  try {
    const input = { id: 'switched-document-task', projectId: f.task.projectId, title: 'Revise', instructions: 'Revise.' };
    await f.workspace.createTask(input);
    const created = await preparation(f, input.id);
    assert.deepEqual(f.calls.filter(call => call.route === '/api/tasks').map(call => (call.body as { document?: string }).document), [undefined, 'thesis/main.tex']);
    assert.equal(created.document, 'thesis/main.tex');
  } finally { f.close(); }
});

test('a retried AI review copies the document it was started on after the paper switched', async () => {
  const worktree = reviewCopy();
  const f = fixture(async (_method, route) => route === '/api/tasks' ? { worktree, deferred: true, document: 'thesis/main.tex' } : route.endsWith('/finish') ? { finished: true } : {});
  try {
    const captured = { key: 'thesis-pdf', pdf: '/saved-review.pdf', lines: [{ id: 'p1-l1', page: 0, text: 'The thesis.', rect: [0.1, 0.2, 0.8, 0.3] as [number, number, number, number] }] };
    let fail = true;
    const input = { id: 'ai-review-switched-task', projectId: f.task.projectId, title: 'AI review', instructions: '', skill: 'ai-review', prepareReview: async () => { if (fail) throw new Error('The manuscript could not be compiled for AI review.'); return captured; } };
    await f.workspace.createTask(input);
    await assert.rejects(preparation(f, input.id), /could not be compiled/);
    // The paper switched to the letter, and stamped the task with the thesis.
    f.store.updateTask(input.id, { document: 'thesis/main.tex' });
    fail = false;
    await f.workspace.createTask(input);
    await preparation(f, input.id);
    const asked = f.calls.filter(call => call.route === '/api/tasks').map(call => (call.body as { document?: string }).document);
    assert.deepEqual(asked, [undefined, 'thesis/main.tex']);
    assert.equal(savedText(worktree), 'p1-l1\tThe thesis.\n');
  } finally { f.close(); }
});

test('a new AI review copies the document the engine recorded for it, though the paper switched meanwhile', async () => {
  const worktree = reviewCopy();
  const f = fixture(async (_method, route) => route === '/api/tasks' ? { worktree, deferred: true, document: 'thesis/main.tex' } : {});
  try {
    const captured = { key: 'thesis-pdf', pdf: '/saved-review.pdf', lines: [{ id: 'p1-l1', page: 0, text: 'The thesis.', rect: [0.1, 0.2, 0.8, 0.3] as [number, number, number, number] }] };
    let copied: string | undefined;
    const input = { id: 'ai-review-document-task', projectId: f.task.projectId, title: 'AI review', instructions: '', skill: 'ai-review', prepareReview: async (_worktree: string, document?: string) => { copied = document; return captured; } };
    await f.workspace.createTask(input);
    const created = await f.workspace.prepareTask(input.id);
    assert.equal(copied, 'thesis/main.tex');
    assert.equal(created.document, 'thesis/main.tex');
    assert.equal(savedText(worktree), 'p1-l1\tThe thesis.\n');
  } finally { f.close(); }
});

for (const lifecycle of ['start', 'resume', 'loaded', 'fallback'] as const) {
  test(`editing network permissions survive ${lifecycle} without removing the file sandbox`, async () => {
    const f = fixture();
    try {
      f.store.updateTask(f.task.id, { permissions: 'workspace' });
      if (lifecycle !== 'loaded') (f.workspace as any).loaded.clear();
      if (lifecycle === 'start' || lifecycle === 'fallback') f.store.updateTask(f.task.id, { threadId: null });
      if (lifecycle === 'fallback') f.codex.handler = async (method, params) => {
        if (method === 'thread/start' && params.dynamicTools) throw new RpcResponseError('unknown field dynamicTools');
        return method === 'turn/start' ? { turn: { id: 'turn-new' } } : { thread: { id: 'thread' } };
      };
      f.codex.ready = true;
      await f.workspace.enqueue(f.task.id, 'Find the cited paper online and correct the reference.', `network-${lifecycle}`, false);
      await tick(); await tick();
      const threads = f.codex.calls.filter(c => c.method === 'thread/start' || c.method === 'thread/resume');
      assert.equal(threads.length, lifecycle === 'loaded' ? 0 : lifecycle === 'fallback' ? 2 : 1);
      for (const call of threads) {
        assert.deepEqual(call.params.config, { web_search: 'live', 'sandbox_workspace_write.network_access': true });
        assert.equal(call.params.sandbox, 'workspace-write');
        assert.equal(call.params.approvalPolicy, 'on-request');
        assert.match(call.params.developerInstructions, /Cite source URLs/);
      }
      const turn = f.codex.calls.find(c => c.method === 'turn/start');
      assert.ok(turn);
      assert.equal(turn.params.sandboxPolicy.type, 'workspaceWrite', 'apply the runtime policy even to a loaded conversation');
      assert.equal(turn.params.approvalPolicy, 'on-request');
    } finally { f.close(); }
  });
}

test('review threads use normal network access and inherit the resolved sandbox', async () => {
  const f = fixture();
  try {
    (f.workspace as any).loaded.clear();
    f.store.updateTask(f.task.id, { mode: 'review', worktree: reviewCopy(), threadId: null, aiReview: { key: 'network-review' } });
    f.store.saveReviewInput(f.task.id, { key: 'network-review', lines: [{ id: 'p1-l1', page: 0, text: 'Review fixture.', rect: [0.1, 0.2, 0.7, 0.25] }] });
    f.codex.ready = true;
    await f.workspace.enqueue(f.task.id, 'Review the paper.', 'network-review', false);
    await tick(); await tick();
    const start = f.codex.calls.find(c => c.method === 'thread/start');
    assert.equal(start?.params.sandbox, 'workspace-write');
    assert.equal(start?.params.approvalPolicy, 'on-request');
    assert.deepEqual(start?.params.config, { web_search: 'live', 'sandbox_workspace_write.network_access': true });
    assert.equal(f.codex.calls.find(c => c.method === 'turn/start')?.params.sandboxPolicy, undefined);
  } finally { f.close(); }
});

for (const lifecycle of ['start', 'resume', 'loaded', 'fallback'] as const) {
  for (const permissions of ['workspace', 'full'] as const)
  test(`Codex ${lifecycle} inherits the task's configured approval reviewer with ${permissions} access`, async () => {
    for (const config of [
      { approvals_reviewer: 'auto_review' },
      { approvals_reviewer: 'user' },
      { approvals_reviewer: 'auto_review', profile: 'paper', profiles: { paper: { approvals_reviewer: 'user' } } },
      { approvals_reviewer: 'guardian_subagent' },
      { approvals_reviewer: null },
      { approvals_reviewer: 'unknown' },
      null,
    ]) {
      const f = fixture();
      try {
        if (lifecycle !== 'loaded') (f.workspace as any).loaded.clear();
        if (lifecycle === 'start' || lifecycle === 'fallback') f.store.updateTask(f.task.id, { threadId: null });
        f.store.updateTask(f.task.id, { permissions });
        f.codex.ready = true;
        f.codex.taskPermissionConfig = Codex.prototype.taskPermissionConfig.bind(f.codex);
        const sandbox = { type: 'workspaceWrite', writableRoots: ['/configured-root'], networkAccess: true, excludeTmpdirEnvVar: true, excludeSlashTmp: true };
        f.codex.handler = async (method, params) => {
          if (method === 'config/read') {
            assert.deepEqual(params, { cwd: f.task.worktree, includeLayers: false });
            if (!config) throw new RpcResponseError('Unsupported method');
            return { config };
          }
          if (method === 'thread/start' && params.ephemeral) {
            assert.equal(params.cwd, f.task.worktree);
            assert.equal(params.sandbox, 'workspace-write');
            assert.equal(params.approvalPolicy, 'on-request');
            return { thread: { id: 'permission-probe' }, sandbox, approvalPolicy: 'on-request', approvalsReviewer: 'user' };
          }
          if (method === 'thread/unsubscribe') {
            assert.deepEqual(params, { threadId: 'permission-probe' });
            return {};
          }
          if (lifecycle === 'fallback' && method === 'thread/start' && params.dynamicTools) throw new RpcResponseError('unknown field dynamicTools');
          return method === 'turn/start' ? { turn: { id: 'turn-new' } } : { thread: { id: 'thread' } };
        };
        await f.workspace.enqueue(f.task.id, 'Revise this sentence.', `reviewer-${lifecycle}`, false);
        await tick(); await tick();
        const expected = config?.profiles?.paper.approvals_reviewer ?? (['user', 'auto_review', 'guardian_subagent'].includes(config?.approvals_reviewer || '') ? config?.approvals_reviewer : undefined);
        const calls = f.codex.calls.filter(c => ['thread/start', 'thread/resume', 'turn/start'].includes(c.method) && !c.params.ephemeral);
        assert.equal(calls.length, lifecycle === 'loaded' ? 1 : lifecycle === 'fallback' ? 3 : 2);
        assert.equal(f.codex.calls.filter(c => c.method === 'thread/unsubscribe').length, permissions === 'workspace' ? 1 : 0);
        for (const call of calls) {
          assert.equal(call.params.approvalsReviewer, expected);
          if (expected === undefined) assert.equal(Object.hasOwn(call.params, 'approvalsReviewer'), false);
          if (call.method === 'turn/start') {
            assert.deepEqual(call.params.sandboxPolicy, permissions === 'full' ? { type: 'dangerFullAccess' } : sandbox);
            assert.equal(call.params.approvalPolicy, permissions === 'full' ? 'never' : 'on-request');
            assert.match(call.params.additionalContext['papilot-task-access'].value, /replace earlier Papilot instructions about access outside the task worktree/);
          }
          else {
            assert.equal(call.params.sandbox, permissions === 'full' ? 'danger-full-access' : 'workspace-write');
            assert.equal(call.params.approvalPolicy, permissions === 'full' ? 'never' : 'on-request');
          }
        }
      } finally { f.close(); }
    }
  });
}

test('Codex auto permissions override approvalsReviewer to auto_review and reset to user when returning to workspace', async () => {
  const f = fixture();
  try {
    f.codex.ready = true;
    f.codex.taskPermissionConfig = Codex.prototype.taskPermissionConfig.bind(f.codex);
    const sandbox = { type: 'workspaceWrite', writableRoots: ['/configured-root'], networkAccess: true, excludeTmpdirEnvVar: true, excludeSlashTmp: true };
    f.codex.handler = async (method, params) => {
      if (method === 'config/read') return { config: { approvals_reviewer: null } };
      if (method === 'thread/start' && params.ephemeral) return { thread: { id: 'probe' }, sandbox, approvalPolicy: 'on-request' };
      if (method === 'thread/unsubscribe') return {};
      return method === 'turn/start' ? { turn: { id: 'turn-auto' } } : { thread: { id: 'thread' } };
    };
    f.store.updateTask(f.task.id, { permissions: 'auto' });
    await f.workspace.enqueue(f.task.id, 'Run with auto.', 'codex-auto-1', false);
    await tick(); await tick();
    const firstTurn = f.codex.calls.filter(c => c.method === 'turn/start').at(-1)!;
    assert.equal(firstTurn.params.approvalsReviewer, 'auto_review');
    await (f.workspace as any).notification({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn-auto', status: 'completed' } } }, 'codex');
    await tick();
    f.store.updateTask(f.task.id, { permissions: 'workspace' });
    await f.workspace.enqueue(f.task.id, 'Run with workspace.', 'codex-auto-2', false);
    await tick(); await tick();
    const secondTurn = f.codex.calls.filter(c => c.method === 'turn/start').at(-1)!;
    assert.equal(secondTurn.params.approvalsReviewer, 'user');
  } finally { f.close(); }
});

test('Codex auto reviewer reset survives interrupted starts, reconnects, and cold resumes', async () => {
  const f = fixture();
  let restarted: Workspace | null = null;
  try {
    const sandbox = { type: 'workspaceWrite', writableRoots: ['/configured-root'], networkAccess: true, excludeTmpdirEnvVar: true, excludeSlashTmp: true };
    f.codex.ready = true;
    f.codex.taskPermissionConfig = Codex.prototype.taskPermissionConfig.bind(f.codex);
    (f.workspace as any).loaded.clear();
    f.store.updateTask(f.task.id, { threadId: null, permissions: 'auto' });
    // Case 1: thread/start succeeds with auto_review, then turn/start fails with an uncertain transport error.
    f.codex.handler = async (method, params) => {
      if (method === 'config/read') return { config: { approvals_reviewer: null } };
      if (method === 'thread/start' && params.ephemeral) return { thread: { id: 'probe' }, sandbox, approvalPolicy: 'on-request' };
      if (method === 'thread/unsubscribe') return {};
      if (method === 'thread/start') return { thread: { id: 'thread-interrupted' } };
      if (method === 'turn/start') throw new Error('socket closed mid-turn');
      return {};
    };
    await f.workspace.enqueue(f.task.id, 'Start auto turn.', 'codex-auto-interrupted', false);
    await tick(); await tick();
    assert.equal(f.store.task(f.task.id).threadId, 'thread-interrupted');
    assert.equal(f.store.task(f.task.id).status, 'uncertain');

    // Case 2: Cold resume in a fresh Workspace instance after restart, now switched to workspace.
    f.store.updateTask(f.task.id, { status: 'idle', error: null, permissions: 'workspace' });
    const coldCodex = new FakeCodex();
    coldCodex.ready = true;
    coldCodex.taskPermissionConfig = Codex.prototype.taskPermissionConfig.bind(coldCodex);
    coldCodex.handler = async (method, params) => {
      if (method === 'config/read') return { config: { approvals_reviewer: null } };
      if (method === 'thread/start' && params.ephemeral) return { thread: { id: 'probe' }, sandbox, approvalPolicy: 'on-request' };
      if (method === 'thread/unsubscribe') return {};
      if (method === 'thread/resume') return { thread: { id: params.threadId } };
      return { turn: { id: 'turn-reset' } };
    };
    const fakeReview: ReviewClient = {
      url: 'http://unused',
      token: 'test',
      get: async <T>(route: string) => (route.includes('/feedback') ? feedback : route.includes('/jobs/') ? { status: 'done' } : summary) as T,
      post: async <T>(route: string) => (route.endsWith('/publish') ? { job: 'job' } : summary) as T,
    };
    restarted = new Workspace(f.store, coldCodex as unknown as Codex, async () => fakeReview);
    restarted.runtime.authenticated = true;
    await restarted.enqueue(f.task.id, 'Resume with workspace.', 'codex-cold-resume', false);
    await tick(); await tick();
    const resumeCall = coldCodex.calls.find(c => c.method === 'thread/resume')!;
    const turnCall = coldCodex.calls.find(c => c.method === 'turn/start')!;
    assert.equal(resumeCall.params.approvalsReviewer, 'user', 'cold resume must reset approvalsReviewer on thread/resume');
    assert.equal(turnCall.params.approvalsReviewer, 'user', 'cold resume must reset approvalsReviewer on turn/start');

    // Case 3: An untracked thread whose thread/resume reports approvalsReviewer: 'auto_review' still resets on turn/start.
    await (restarted as any).notification({ method: 'turn/completed', params: { threadId: 'thread-interrupted', turn: { id: 'turn-reset', status: 'completed' } } }, 'codex');
    await tick();
    (restarted as any).loaded.clear();
    f.store.updateTask(f.task.id, { threadId: 'thread-legacy-auto', permissions: 'workspace' });
    coldCodex.calls.length = 0;
    coldCodex.handler = async (method, params) => {
      if (method === 'config/read') return { config: { approvals_reviewer: null } };
      if (method === 'thread/start' && params.ephemeral) return { thread: { id: 'probe' }, sandbox, approvalPolicy: 'on-request' };
      if (method === 'thread/unsubscribe') return {};
      if (method === 'thread/resume') return { thread: { id: params.threadId }, approvalsReviewer: 'auto_review' };
      return { turn: { id: 'turn-legacy-reset' } };
    };
    await restarted.enqueue(f.task.id, 'Resume legacy auto thread.', 'codex-legacy-resume', false);
    await tick(); await tick();
    assert.equal(coldCodex.calls.find(c => c.method === 'turn/start')?.params.approvalsReviewer, 'user');

    // Case 4: Disconnecting mid-turn during Auto keeps the persisted marker so reconnecting under Workspace resets approvalsReviewer.
    await (restarted as any).notification({ method: 'turn/completed', params: { threadId: 'thread-legacy-auto', turn: { id: 'turn-legacy-reset', status: 'completed' } } }, 'codex');
    await tick();
    f.store.updateTask(f.task.id, { threadId: 'thread-disconnect-auto', permissions: 'auto' });
    (restarted as any).loaded.add('thread-disconnect-auto');
    coldCodex.calls.length = 0;
    coldCodex.handler = async (method, params) => {
      if (method === 'config/read') return { config: { approvals_reviewer: null } };
      if (method === 'thread/start' && params.ephemeral) return { thread: { id: 'probe' }, sandbox, approvalPolicy: 'on-request' };
      if (method === 'thread/unsubscribe') return {};
      if (method === 'thread/resume') return { thread: { id: params.threadId } };
      return { turn: { id: 'turn-disc-auto' } };
    };
    await restarted.enqueue(f.task.id, 'Start auto before disconnect.', 'codex-disc-auto', false);
    await tick(); await tick();
    assert.equal(coldCodex.calls.find(c => c.method === 'turn/start')?.params.approvalsReviewer, 'auto_review');
    (restarted as any).disconnected('codex', new Error('connection dropped'));
    await tick();
    coldCodex.ready = true;
    restarted.runtimes.codex.connected = true;
    f.store.updateTask(f.task.id, { status: 'idle', error: null, permissions: 'workspace' });
    coldCodex.calls.length = 0;
    await restarted.enqueue(f.task.id, 'Resume workspace after disconnect.', 'codex-disc-workspace', false);
    await tick(); await tick();
    assert.equal(coldCodex.calls.find(c => c.method === 'thread/resume')?.params.approvalsReviewer, 'user', 'reconnect after disconnect must reset approvalsReviewer on thread/resume');
    assert.equal(coldCodex.calls.find(c => c.method === 'turn/start')?.params.approvalsReviewer, 'user', 'reconnect after disconnect must reset approvalsReviewer on turn/start');

    // Case 5: Permanent thread retirement (deleteTask and removeProject) cleans up codex-auto-thread preferences.
    await (restarted as any).notification({ method: 'turn/completed', params: { threadId: 'thread-disconnect-auto', turn: { id: 'turn-disc-auto', status: 'completed' } } }, 'codex');
    await tick();
    f.store.savePreference('codex-auto-thread:thread-delete-me', true);
    f.store.updateTask(f.task.id, { status: 'idle', threadId: 'thread-delete-me', error: null });
    const delReview: ReviewClient = {
      url: 'http://unused',
      token: 'test',
      get: async <T>() => ({ ...pageState, closed: true }) as T,
      post: async <T>() => ({ task: f.task.name, finished: true }) as T,
    };
    const delWs = new Workspace(f.store, coldCodex as unknown as Codex, async () => delReview);
    try {
      await delWs.deleteTask(f.task.id);
      assert.equal(f.store.preference('codex-auto-thread:thread-delete-me'), undefined, 'deleteTask must retire codex-auto-thread marker');
      f.store.saveTask({ ...f.task, id: 'task-remove-proj', threadId: 'thread-remove-proj', status: 'idle' });
      f.store.savePreference('codex-auto-thread:thread-remove-proj', true);
      delWs.removeProject(f.task.projectId);
      assert.equal(f.store.preference('codex-auto-thread:thread-remove-proj'), undefined, 'removeProject must retire codex-auto-thread markers');
    } finally { delWs.close(); }
  } finally { restarted?.close(); f.close(); }
});

test('restricted hosts preserve favorites belonging to non-allowed agents across subsequent unrestricted edits', () => {
  const f = fixture();
  let restricted: Workspace | null = null;
  try {
    f.workspace.setFavoriteModels([
      { agent: 'claude', model: 'opus' },
      { agent: 'codex', model: 'fast-model' },
    ]);
    restricted = new Workspace(f.store, f.codex as unknown as Codex, async () => ({ url: 'http://unused', token: 'test', get: async () => summary as any, post: async () => summary as any }), {}, ['codex']);
    assert.deepEqual(restricted.favoriteModels, [{ agent: 'codex', model: 'fast-model' }]);
    const fullCodexFavorites = Array.from({ length: 32 }, (_, idx) => ({ agent: 'codex' as const, model: `codex-model-${idx + 1}` }));
    restricted.setFavoriteModels(fullCodexFavorites);
    assert.equal(restricted.favoriteModels.length, 32);
    assert.equal(f.workspace.favoriteModels.some(item => item.agent === 'claude' && item.model === 'opus'), true, 'filling 32 allowed favorites must not evict preserved non-allowed favorites');
    assert.equal(f.workspace.favoriteModels.length, 33);

    // Reordering two Codex entries on the unrestricted host preserves the 33rd (Claude) entry.
    const current = f.workspace.favoriteModels;
    const reordered = [current[1], current[0], ...current.slice(2)];
    f.workspace.setFavoriteModels(reordered);
    assert.equal(f.workspace.favoriteModels.length, 33);
    assert.equal(f.workspace.favoriteModels[0].model, 'codex-model-2');
    assert.equal(f.workspace.favoriteModels.some(item => item.agent === 'claude' && item.model === 'opus'), true, 'reordering on unrestricted host must not truncate preserved favorites');

    // Adding a brand-new 34th entry while already at/above capacity is rejected without evicting Claude.
    f.workspace.setFavoriteModels([...f.workspace.favoriteModels, { agent: 'codex', model: 'codex-model-33' }]);
    assert.equal(f.workspace.favoriteModels.length, 33);
    assert.equal(f.workspace.favoriteModels.some(item => item.model === 'codex-model-33'), false);
    assert.equal(f.workspace.favoriteModels.some(item => item.agent === 'claude' && item.model === 'opus'), true);
  } finally { restricted?.close(); f.close(); }
});

test('saved supervised permissions reject turns when unavailable instead of escalating to full access', async () => {
  const f = fixture();
  try {
    f.codex.ready = true;
    f.codex.permissionOptions = () => [
      { value: 'workspace', label: 'Workspace access', detail: '' },
      { value: 'full', label: 'Full access', detail: '' },
    ];
    f.store.updateTask(f.task.id, { permissions: 'supervised' });
    await f.workspace.enqueue(f.task.id, 'Edit paper.', 'supervised-unavailable', false);
    await tick(); await tick();
    assert.equal(f.codex.calls.filter(c => c.method === 'turn/start').length, 0);
    const updated = f.store.task(f.task.id);
    assert.equal(updated.status, 'failed');
    assert.match(updated.error || '', /does not support the selected permissions/i);
  } finally { f.close(); }
});

test('supervised mode requires interactive approval before file-mutating paper memory tools run', async () => {
  const f = fixture();
  try {
    const writes: string[] = [];
    f.workspace.paperTools = async (_task, tool, args) => {
      writes.push(`${tool}:${JSON.stringify(args)}`);
      return { added: true };
    };
    f.store.updateTask(f.task.id, { permissions: 'supervised', threadId: 'thread-sup', turnId: 'turn-sup', status: 'running' });
    (f.workspace as any).active.set(f.task.id, { id: 'run-sup', taskId: f.task.id, requestKey: 'k-sup', prompt: 'Remember', status: 'running', createdAt: 1 });

    // Declined memory_add must not execute.
    const declinedPromise = (f.workspace as any).invokePaperTool(f.store.task(f.task.id), 'memory_add', { scope: 'paper', text: 'Use US English.' }, () => true);
    await tick();
    const firstReq = [...f.workspace.requests.values()].find(r => r.taskId === f.task.id);
    assert.ok(firstReq, 'supervised memory_add must create an approval request');
    assert.equal(firstReq.method, 'item/fileChange/requestApproval');
    assert.equal(f.store.task(f.task.id).status, 'waiting_input');
    f.workspace.answer(firstReq.id, { decision: 'decline' });
    await assert.rejects(declinedPromise, /declined/);
    assert.deepEqual(writes, []);

    // Accepted memory_add executes cleanly, and personal scope displays the configured memory file path.
    const customMemoryPath = path.join('/custom/memory/dir', 'prefs.md');
    f.workspace.memory = new Memory({ user: '/custom/memory/dir', file: 'prefs.md' });
    const acceptedPromise = (f.workspace as any).invokePaperTool(f.store.task(f.task.id), 'memory_add', { scope: 'personal', text: 'Use US English.' }, () => true);
    await tick();
    const secondReq = [...f.workspace.requests.values()].find(r => r.taskId === f.task.id);
    assert.ok(secondReq);
    assert.deepEqual(secondReq.params.paths, [customMemoryPath]);
    assert.ok(String(secondReq.params.command).includes(customMemoryPath));
    f.workspace.answer(secondReq.id, { decision: 'accept' });
    assert.deepEqual(await acceptedPromise, { added: true });
    assert.equal(writes.length, 1);

    // Individual tool cancellation via serverRequest/resolved cancels the pending approval and restores running status.
    const cancelledPromise = (f.workspace as any).invokePaperTool(f.store.task(f.task.id), 'memory_add', { scope: 'paper', text: 'Never write this.' }, () => true, 'tool-rpc-42');
    await tick();
    assert.equal(f.store.task(f.task.id).status, 'waiting_input');
    await (f.workspace as any).notification({ method: 'serverRequest/resolved', params: { threadId: 'thread-sup', requestId: 'tool-rpc-42' } }, 'codex');
    await assert.rejects(cancelledPromise, /declined/);
    assert.equal([...f.workspace.requests.values()].some(r => r.taskId === f.task.id), false);
    assert.equal(f.store.task(f.task.id).status, 'running');
    assert.equal(writes.length, 1);
  } finally { f.close(); }
});

test('loaded Codex turns re-read reviewer changes while switching permissions without a reconnect', async () => {
  const f = fixture();
  let reviewer = 'auto_review', root = '/configured-first';
  try {
    f.codex.ready = true;
    f.codex.taskPermissionConfig = Codex.prototype.taskPermissionConfig.bind(f.codex);
    f.codex.handler = async (method, params) => {
      if (method === 'config/read') return { config: { approvals_reviewer: reviewer } };
      if (method === 'thread/start' && params.ephemeral) return {
        thread: { id: 'permission-probe' }, approvalPolicy: 'on-request',
        sandbox: { type: 'workspaceWrite', writableRoots: [root], networkAccess: true, excludeTmpdirEnvVar: true, excludeSlashTmp: true },
      };
      return { turn: { id: 'turn-new' } };
    };
    for (const [permissions, configuredReviewer, configuredRoot] of [
      ['workspace', 'auto_review', '/configured-first'],
      ['full', 'guardian_subagent', '/configured-first'],
      ['workspace', 'user', '/configured-later'],
    ] as const) {
      reviewer = configuredReviewer; root = configuredRoot;
      f.workspace.updateTaskPermissions(f.task.id, permissions);
      await f.workspace.enqueue(f.task.id, 'Revise this sentence.', `reviewer-${reviewer}`, false);
      await tick(); await tick();
      const turn = f.codex.calls.findLast(c => c.method === 'turn/start')!.params;
      assert.equal(turn.approvalsReviewer, reviewer);
      assert.equal(turn.threadId, 'thread');
      assert.equal(turn.approvalPolicy, permissions === 'full' ? 'never' : 'on-request');
      assert.deepEqual(turn.sandboxPolicy, permissions === 'full' ? { type: 'dangerFullAccess' }
        : { type: 'workspaceWrite', writableRoots: [root], networkAccess: true, excludeTmpdirEnvVar: true, excludeSlashTmp: true });
      await f.workspace.interrupt(f.task.id);
      await (f.workspace as any).notification({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn-new', status: 'interrupted' } } });
    }
    assert.equal(f.codex.calls.some(c => c.method === 'thread/resume' || c.method === 'thread/start' && !c.params.ephemeral), false);
    assert.equal(f.codex.calls.filter(c => c.method === 'thread/unsubscribe').length, 2);
  } finally { f.close(); }
});

for (const permissions of ['full', 'workspace'] as const) {
  test(`task permission selector keeps the loaded conversation with ${permissions} access`, async () => {
    const f = fixture();
    try {
      f.store.updateTask(f.task.id, { permissions: permissions === 'full' ? 'workspace' : 'full' });
      const changed = f.workspace.updateTaskPermissions(f.task.id, permissions);
      assert.equal(changed.permissions, permissions);
      assert.equal(changed.threadId, 'thread');
      assert.equal((f.workspace as any).loaded.has('thread'), true);
      f.codex.ready = true;
      await f.workspace.enqueue(f.task.id, 'Inspect the remote results.', `permissions-${permissions}`, false);
      await tick(); await tick();
      const resume = f.codex.calls.find(call => call.method === 'thread/resume');
      assert.equal(resume, undefined, 'changing permissions does not reload a conversation with unchanged instructions');
      const turn = f.codex.calls.find(call => call.method === 'turn/start');
      assert.equal(turn?.params.sandboxPolicy.type, permissions === 'full' ? 'dangerFullAccess' : 'workspaceWrite');
      assert.equal(turn?.params.approvalPolicy, permissions === 'full' ? 'never' : 'on-request');
    } finally { f.close(); }
  });
}


for (const permissions of ['full', 'workspace'] as const) test(`loaded native conversations receive updated access context for ${permissions}`, async () => {
  const f = fixture();
  try {
    (f.workspace as any).agents.antigravity = f.codex;
    f.store.updateTask(f.task.id, { agent: 'antigravity', permissions });
    f.workspace.runtimes.antigravity.authenticated = true;
    f.codex.ready = true;
    const run = await f.workspace.enqueue(f.task.id, 'Inspect the remote results.', `native-context-${permissions}`, false);
    await tick(); await tick();
    assert.equal(f.codex.calls.some(call => call.method === 'thread/resume'), false);
    const text = f.codex.calls.find(call => call.method === 'turn/start')?.params.input[0].text;
    assert.match(text, /supersedes earlier Papilot messages fixing the access mode/);
    assert.match(text, /By default, keep manuscript edits in this isolated task worktree/);
    assert.match(text, permissions === 'full' ? /current permissions are Full access/ : /current permissions are Workspace access/);
    assert.ok(text.endsWith(run.prompt));
    assert.doesNotMatch(run.prompt, /Papilot settings update/, 'internal context must not alter the author’s stored message');
  } finally { f.close(); }
});

test('editing instructions keep manuscript boundaries without pinning mutable access permissions', () => {
  const f = fixture();
  try {
    for (const agent of AGENT_IDS) {
      const instructions = (permissions: 'workspace' | 'full') => (f.workspace as any).instructions({ ...f.task, agent, permissions });
      assert.equal(instructions('workspace'), instructions('full'));
      assert.match(instructions('workspace'), /By default, keep manuscript edits in this isolated task worktree/);
      assert.match(instructions('workspace'), /runtime's current sandbox and approval requirements/);
      assert.doesNotMatch(instructions('workspace'), /Only edit this isolated task worktree|The user selected full access/);
      assert.match(instructions('full'), /Never edit other task worktrees or Papilot's own source\/state/);
      assert.match(instructions('full'), /explicitly asks you to copy, apply, or edit specified files in the manuscript checkout/);
      assert.match(instructions('full'), /without requiring Apply to workspace or repeated confirmation/);
      assert.match(instructions('full'), /Do not commit or push without user authorization/);
      assert.match(instructions('full'), /necessary Git fetch\/pull, staging, commit, and push in the manuscript checkout/);
      assert.match(instructions('full'), /include only files within the requested scope, and preserve unrelated work/);
      assert.match(instructions('full'), /do not force-push or discard changes/);
      assert.match(instructions('full'), /Full filesystem access alone does not authorize unrelated changes/);
      assert.match(instructions('full'), /do not overwrite accepted manuscript content unless the user explicitly requests that replacement/);
      assert.doesNotMatch(instructions('full'), /Never edit the manuscript checkout|Never commit, push|never overwrite the accepted manuscript/);
    }
  } finally { f.close(); }
});

test('task permission selector refuses active turns, unsupported providers, reviews and invalid values', () => {
  const f = fixture();
  try {
    for (const status of ['running', 'waiting_input', 'queued', 'uncertain', 'building', 'deleting'] as const) {
      f.store.updateTask(f.task.id, { status });
      assert.throws(() => f.workspace.updateTaskPermissions(f.task.id, 'full'), /Pause the task/);
    }
    f.store.updateTask(f.task.id, { status: 'reviewing', agent: 'kimi' });
    assert.throws(() => f.workspace.updateTaskPermissions(f.task.id, 'full'), /Invalid task permissions/);
    f.store.updateTask(f.task.id, { agent: 'codex', mode: 'review' });
    assert.throws(() => f.workspace.updateTaskPermissions(f.task.id, 'full'), /only available/);
    f.store.updateTask(f.task.id, { mode: 'edit' });
    assert.throws(() => f.workspace.updateTaskPermissions(f.task.id, 'unrestricted'), /Invalid task permissions/);
    assert.equal(f.store.task(f.task.id).permissions, undefined);
  } finally { f.close(); }
});

test('task permission selector persists the choice across reopening the task store', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-permissions-'));
  const file = path.join(dir, 'state.sqlite'), f = fixture(undefined, { file });
  try {
    f.workspace.updateTaskPermissions(f.task.id, 'full');
    const reopened = new Store(file);
    try { assert.equal(reopened.task(f.task.id).permissions, 'full'); } finally { reopened.close(); }
  } finally { f.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

for (const permissions of ['workspace', 'full'] as const) {
  test(`new task permission selector starts with the chosen ${permissions} policy`, async () => {
    const f = fixture(async (_method, route) => route === '/api/tasks' ? { worktree: '/unused' } : summary);
    try {
      const created = await f.workspace.createTask({ id: `permission-task-${permissions}`, projectId: 'paper', title: 'Revise', instructions: 'Inspect results.', permissions });
      assert.equal(created.permissions, permissions);
      const run = f.store.runs().find(run => run.taskId === created.id)!;
      f.codex.ready = true;
      (f.workspace as any).active.set(created.id, run);
      await (f.workspace as any).startRun(run);
      const start = f.codex.calls.find(call => call.method === 'thread/start' && !call.params.ephemeral);
      assert.equal(start?.params.sandbox, permissions === 'full' ? 'danger-full-access' : 'workspace-write');
    } finally { f.close(); }
  });
}

// Start task answers at once and makes the task's copy in the background.
const engineCopy = (worktree = '/unused/new-task') => ({ worktree, deferred: true });
async function until(check: () => boolean) {
  for (let i = 0; i < 100 && !check(); i++) await tick();
  assert.ok(check());
}

test('Start task saves the task and its first message at once, then prepares it in the background', async () => {
  const copy = deferred<any>();
  const f = fixture(async (_method, route) => route === '/api/tasks' ? copy.promise : summary);
  try {
    f.codex.ready = true;
    const input = { id: 'instant-start-task-01', projectId: 'paper', title: 'Shorten', instructions: 'Shorten the abstract.' };
    const created = await f.workspace.createTask(input);
    assert.equal(created.status, 'preparing');
    assert.ok(created.preparation);
    assert.equal(created.worktree, '');
    assert.equal(f.workspace.snapshot().tasks.find(task => task.id === input.id)?.status, 'preparing', 'the task list shows it at once');
    assert.deepEqual(f.store.items(input.id).map(item => [item.type, item.text]), [['user', 'Shorten the abstract.']]);
    const run = f.store.runByKey('initial-' + input.id)!;
    assert.equal(run.status, 'queued');
    await until(() => f.calls.some(call => call.route === '/api/tasks'));
    assert.deepEqual(f.calls.find(call => call.route === '/api/tasks')!.body, { name: 'p-instant-start-task-01', title: 'Shorten', deferred: true });
    assert.equal(f.store.task(input.id).preparation?.submitted, true, 'saved before the engine is asked for the copy');
    await tick(); await tick();
    assert.ok(!f.codex.calls.some(call => call.method === 'turn/start' && call.params.clientUserMessageId === run.id), 'the first message waits for the copy');
    copy.resolve(engineCopy());
    const prepared = await f.workspace.prepareTask(input.id);
    assert.equal(prepared.preparation, null);
    assert.equal(prepared.worktree, '/unused/new-task');
    assert.equal(prepared.status, 'queued');
    await until(() => f.codex.calls.some(call => call.method === 'turn/start' && call.params.clientUserMessageId === run.id));
    assert.equal(f.codex.calls.find(call => call.method === 'turn/start' && call.params.clientUserMessageId === run.id)!.params.cwd, '/unused/new-task');
  } finally { copy.resolve(engineCopy()); f.close(); }
});

test('a task being prepared refuses more messages and pausing, keeps its archive and title, and permissions wait', async () => {
  const copy = deferred<any>();
  const f = fixture(async (_method, route) => route === '/api/tasks' ? copy.promise : summary);
  try {
    const input = { id: 'preparing-guards-01', projectId: 'paper', title: 'Shorten', instructions: 'Shorten the abstract.' };
    await f.workspace.createTask(input);
    await assert.rejects(f.workspace.enqueue(input.id, 'And the conclusion.', 'second-message', true), /still being prepared/);
    assert.equal(f.store.runByKey('initial-' + input.id)!.requestKey, 'initial-' + input.id, 'a retried first message is idempotent');
    assert.equal((await f.workspace.enqueue(input.id, 'Shorten the abstract.', 'initial-' + input.id, false)).requestKey, 'initial-' + input.id);
    await assert.rejects(f.workspace.interrupt(input.id), /not started yet/);
    assert.throws(() => f.workspace.updateTaskPermissions(input.id, 'full'), /Pause the task/);
    await assert.rejects(f.workspace.deleteTask(input.id), /Wait for task creation to finish/);
    f.workspace.archiveTask(input.id, true);
    f.workspace.renameTask(input.id, 'A shorter abstract');
    copy.resolve(engineCopy());
    const prepared = await f.workspace.prepareTask(input.id);
    assert.ok(prepared.archivedAt);
    assert.equal(prepared.title, 'A shorter abstract');
    assert.equal(prepared.status, 'queued');
    assert.equal(f.store.runs().filter(run => run.taskId === input.id).length, 1);
  } finally { copy.resolve(engineCopy()); f.close(); }
});

for (const stage of ['connect', 'engine', 'review'] as const) {
  test(`a failure while ${stage === 'connect' ? 'connecting' : stage === 'engine' ? 'making the copy' : 'reading the review PDF'} leaves the task for Retry`, async () => {
    let fail = true;
    const worktree = reviewCopy();
    const f = fixture(async (_method, route) => {
      if (route === '/api/tasks') { if (fail && stage === 'engine') throw new Error('The review engine is busy.'); return engineCopy(worktree); }
      if (route.endsWith('/finish')) return { task: 'p-failed-stage-task', finished: true };
      return summary;
    });
    const connect = (f.workspace as any).connectReview;
    if (stage === 'connect') (f.workspace as any).connectReview = async (...args: any[]) => { if (fail) throw new Error('The review server failed to start.'); return connect(...args); };
    const snapshot = { key: 'review-pdf', lines: [{ id: 'p1-l1', page: 0, text: 'A claim.', rect: [0, 0, 1, 1] as [number, number, number, number] }] };
    f.workspace.prepareReview = async () => { if (fail) throw new Error('The manuscript could not be compiled for AI review.'); return snapshot; };
    try {
      f.codex.ready = true;
      const input = { id: 'failed-stage-task', projectId: 'paper', title: 'Revise', instructions: stage === 'review' ? '' : 'Revise.', ...(stage === 'review' ? { skill: 'ai-review', prepareReview: (worktree: string) => f.workspace.prepareReview(f.store.task('failed-stage-task'), worktree) } : {}) };
      await f.workspace.createTask(input);
      await assert.rejects(preparation(f, input.id), stage === 'connect' ? /failed to start/ : stage === 'engine' ? /engine is busy/ : /could not be compiled/);
      const failed = f.store.task(input.id);
      assert.equal(failed.status, 'failed');
      assert.ok(failed.error);
      assert.deepEqual(failed.preparation, stage === 'engine' ? { submitted: true } : {});
      assert.equal(f.store.runByKey('initial-' + input.id)!.status, 'queued');
      await tick(); await tick();
      assert.ok(!f.codex.calls.some(call => call.method === 'thread/start' && !call.params.ephemeral), 'the first message does not run without a copy');
      await assert.rejects(f.workspace.enqueue(input.id, 'More.', 'more-instructions', false), /Retry preparing/);
      fail = false;
      assert.equal(f.workspace.retryTask(input.id).status, 'preparing');
      assert.equal(f.workspace.retryTask(input.id).status, 'preparing', 'a second Retry joins the first');
      const prepared = await preparation(f, input.id);
      assert.equal(prepared.status, 'queued');
      assert.equal(prepared.error, null);
      assert.equal(prepared.worktree, worktree);
      if (stage === 'review') {
        assert.deepEqual(f.store.reviewInput(input.id), snapshot);
        assert.equal(prepared.aiReview?.key, 'review-pdf');
        assert.equal(savedText(worktree), 'p1-l1\tA claim.\n');
      }
      assert.equal(f.store.runs().filter(run => run.taskId === input.id).length, 1);
      assert.equal(f.store.items(input.id).length, 1);
      await until(() => f.codex.calls.some(call => call.method === 'turn/start' && call.params.cwd === worktree));
    } finally { f.close(); }
  });
}

test('a restart resumes a preparation with the same engine task, or fails it cleanly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-prepare-')), file = path.join(dir, 'papilot.sqlite');
  const held = deferred<any>();
  const before = fixture(async (_method, route) => route === '/api/tasks' ? held.promise : summary, { file });
  try {
    for (const id of ['resumed-task-000001', 'failed-on-restart-01']) {
      await before.workspace.createTask({ id, projectId: 'paper', title: 'Revise', instructions: 'Revise.' });
      await until(() => before.calls.filter(call => call.route === '/api/tasks').length === (id === 'resumed-task-000001' ? 1 : 2));
    }
  } finally { before.close(); held.resolve(engineCopy()); }
  const after = fixture(async (_method, route, body: any) => {
    if (route !== '/api/tasks') return summary;
    if (body.name === 'p-failed-on-restart-01') throw new Error('The review engine is busy.');
    return engineCopy('/unused/resumed');
  }, { file });
  try {
    after.store.recover();
    assert.equal(after.store.task('resumed-task-000001').status, 'preparing', 'recovery keeps the task for start.ts to resume');
    const resumed = await after.workspace.prepareTask('resumed-task-000001');
    assert.equal(resumed.status, 'queued');
    assert.equal(resumed.worktree, '/unused/resumed');
    assert.deepEqual(after.calls.find(call => call.route === '/api/tasks')!.body, { name: 'p-resumed-task-000001', title: 'Revise', deferred: true });
    await assert.rejects(after.workspace.prepareTask('failed-on-restart-01'), /engine is busy/);
    assert.equal(after.store.task('failed-on-restart-01').status, 'failed');
    assert.equal(after.store.task('failed-on-restart-01').error, 'The review engine is busy.');
    assert.equal(after.store.runByKey('initial-failed-on-restart-01')!.status, 'queued');
  } finally { after.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a resumed preparation waits while the engine is still making the copy it asked for before', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let asked = 0;
  const f = fixture(async (_method, route, body: any) => {
    if (route !== '/api/tasks') return summary;
    // The engine kept running across the restart and is still checking out the copy.
    if (++asked < 3) throw new Error(`Task ${JSON.stringify(body.name)} is being created. Try again in a moment.`);
    return engineCopy('/unused/resumed');
  });
  try {
    const input = { id: 'still-creating-0001', projectId: 'paper', title: 'Revise', instructions: 'Revise.' };
    await f.workspace.createTask(input);
    const job = preparation(f, input.id);
    for (let i = 0; i < 2; i++) {
      await until(() => asked === i + 1);
      await tick(); await tick();
      assert.equal(f.store.task(input.id).status, 'preparing');
      t.mock.timers.tick(1000);
    }
    const prepared = await job;
    assert.equal(asked, 3);
    assert.equal(prepared.status, 'queued');
    assert.equal(prepared.worktree, '/unused/resumed');
    assert.equal(prepared.error, null);
  } finally { f.close(); }
});

test('attachments are claimed when the task is saved, and deleting a failed preparation returns its notes', async () => {
  let copied = false;
  const f = fixture(async (_method, route) => {
    if (route === '/api/tasks') { if (copied) return { ...engineCopy(), task: 'p-claims-task-000001' }; throw new Error('The review engine is busy.'); }
    if (route.endsWith('/finish')) return { task: 'p-claims-task-000001', finished: true };
    return summary;
  });
  try {
    const file = await f.workspace.attachments.upload('paper', 'results.csv', Buffer.from('x,y\n1,2'));
    const note = { id: 'claimed-note', projectId: 'paper', key: 'pdf', page: 0, rect: [0, 0, 1, 1] as [number, number, number, number], quote: 'A sentence.', comment: 'Clarify.', source: null, createdAt: 1 };
    f.store.saveAnnotation(note);
    const input = { id: 'claims-task-000001', projectId: 'paper', title: 'Use the data', instructions: 'Use the attached data.', attachments: [file.id], annotations: [note.id] };
    const created = await f.workspace.createTask(input);
    assert.equal(created.status, 'preparing');
    assert.deepEqual(f.store.items(input.id)[0].meta?.attachments?.map(item => item.id), [file.id]);
    assert.throws(() => f.workspace.attachments.resolve('paper', [file.id], 'other-task-000001'), /not available/);
    await assert.rejects(f.workspace.createTask({ ...input, id: 'other-task-000001', annotations: [] }), /not available/);
    f.workspace.attachments.discard('paper', file.id);
    assert.ok(fs.existsSync(f.workspace.attachments.path(file)), 'a claimed attachment cannot be discarded');
    await assert.rejects(preparation(f, input.id), /engine is busy/);
    // The engine made the copy, but its answer was lost.
    copied = true;
    await f.workspace.deleteTask(input.id);
    assert.ok(f.calls.some(call => call.route === '/api/tasks/p-claims-task-000001/finish'), 'a copy the engine made is finished');
    assert.equal(f.store.tasks().some(task => task.id === input.id), false);
    assert.equal(f.store.annotation('paper', note.id).taskId, undefined, 'the note goes back to the manuscript');
    assert.equal(fs.existsSync(f.workspace.attachments.path(file)), false);
  } finally { f.close(); }
});

test('deletion retains a failed preparation while the engine is still making its copy', async () => {
  const input = { id: 'lost-copy-reply-0001', projectId: 'paper', title: 'Revise', instructions: 'Revise.' };
  const name = 'p-' + input.id;
  let attempts = 0, creating = true, finished = false;
  const f = fixture(async (method, route) => {
    if (route === '/api/tasks' && method === 'GET') return { tasks: [] }; // No task is recorded until its copy is ready.
    if (route === '/api/tasks') {
      if (++attempts === 1) throw new Error('The create response was lost.');
      if (creating) throw new Error(`Task ${JSON.stringify(name)} is being created. Try again in a moment.`);
      return { ...engineCopy(), task: name };
    }
    if (route.endsWith('/finish')) { finished = true; return { task: name, finished: true }; }
    return summary;
  });
  try {
    await f.workspace.createTask(input);
    await assert.rejects(preparation(f, input.id), /response was lost/);
    await assert.rejects(f.workspace.deleteTask(input.id), /being created/);
    assert.equal(f.store.task(input.id).status, 'deleting', 'Keep the cleanup reservation until the engine confirms it');
    assert.equal(f.store.taskDeleted(input.id), false);
    assert.equal(finished, false);
    creating = false;
    await f.workspace.deleteTask(input.id);
    assert.equal(finished, true);
    assert.equal(f.store.taskDeleted(input.id), true);
  } finally { f.close(); }
});

test('deletion refuses malformed or foreign copy confirmations after a failed preparation', async t => {
  for (const info of [{}, { task: 'another-task', worktree: '/unused' }, { task: 'p-unconfirmed-copy-01' }, { task: 'p-unconfirmed-copy-01', worktree: '' }]) await t.test(JSON.stringify(info), async () => {
    let failed = false;
    const f = fixture(async (_method, route) => {
      if (route === '/api/tasks' && !failed) { failed = true; throw new Error('The create response was lost.'); }
      return info;
    });
    try {
      await f.workspace.createTask({ id: 'unconfirmed-copy-01', projectId: 'paper', title: 'Revise', instructions: 'Revise.' });
      await assert.rejects(preparation(f, 'unconfirmed-copy-01'), /response was lost/);
      await assert.rejects(f.workspace.deleteTask('unconfirmed-copy-01'), /could not confirm/);
      assert.equal(f.store.task('unconfirmed-copy-01').status, 'deleting');
      assert.equal(f.store.taskDeleted('unconfirmed-copy-01'), false);
      assert.ok(!f.calls.some(call => call.route.endsWith('/finish')));
    } finally { f.close(); }
  });
});

test('deleting a task the engine never saw needs no engine', async () => {
  const f = fixture();
  try {
    (f.workspace as any).connectReview = async () => { throw new Error('The review server failed to start.'); };
    await f.workspace.createTask({ id: 'never-submitted-01', projectId: 'paper', title: 'Revise', instructions: 'Revise.' });
    await assert.rejects(preparation(f, 'never-submitted-01'), /failed to start/);
    await f.workspace.deleteTask('never-submitted-01');
    assert.equal(f.store.tasks().some(task => task.id === 'never-submitted-01'), false);
    assert.equal(f.store.runByKey('initial-never-submitted-01'), undefined);
    await assert.rejects(f.workspace.createTask({ id: 'never-submitted-01', projectId: 'paper', title: 'Revise', instructions: 'Revise.' }), /was deleted/);
  } finally { f.close(); }
});

test('duplicate Start task requests save one task, one message and one copy', async () => {
  const f = fixture(async (_method, route) => route === '/api/tasks' ? engineCopy() : summary);
  try {
    const input = { id: 'duplicate-start-01', projectId: 'paper', title: 'Revise', instructions: 'Revise.' };
    const [first, second] = await Promise.all([f.workspace.createTask(input), f.workspace.createTask(input)]);
    assert.equal(first.id, second.id);
    await f.workspace.prepareTask(input.id);
    assert.equal((await f.workspace.createTask(input)).status, 'queued');
    assert.equal(f.store.tasks().filter(task => task.id === input.id).length, 1);
    assert.equal(f.store.runs().filter(run => run.taskId === input.id).length, 1);
    assert.equal(f.store.items(input.id).length, 1);
    assert.equal(f.calls.filter(call => call.route === '/api/tasks').length, 1);
    await assert.rejects(f.workspace.createTask({ ...input, projectId: 'other-paper' }), /Invalid task ID/);
  } finally { f.close(); }
});


test('review instructions retain read-only manuscript boundaries despite editing authorization exceptions', () => {
  const f = fixture();
  try {
    for (const agent of AGENT_IDS) {
      const instructions = (f.workspace as any).instructions({ ...f.task, agent, mode: 'review', permissions: 'full' });
      assert.match(instructions, /Never edit the manuscript checkout, other task worktrees, or Papilot's state/);
      assert.doesNotMatch(instructions, /that request authorizes those writes|necessary Git fetch\/pull/);
    }
  } finally { f.close(); }
});

function switchFixture() {
  const claude = new FakeCodex(), f = fixture(undefined, { claude });
  f.codex.ready = true; claude.ready = true;
  claude.handler = async (method: string) => method === 'turn/start' ? { turn: { id: 'claude-turn' } } : { thread: { id: 'claude-thread' } };
  f.workspace.runtimes.claude = { connected: true, authenticated: true, account: null, error: null, models: [{ id: 'opus', name: 'Opus', isDefault: true, efforts: ['high'], defaultEffort: 'high' }] };
  f.store.updateTask(f.task.id, { worktree: '/task-worktree', model: 'codex-model', effort: 'xhigh', serviceTier: 'priority', review: { state: 'reviewing', round: 1, counts: { pending: 2 } } });
  // A turn with a reply and an edit.
  f.store.saveRun({ id: 'first', taskId: f.task.id, requestKey: 'initial-' + f.task.id, prompt: 'Original request with the source excerpt.', status: 'completed', createdAt: 1, finishedAt: 10, reviewRound: 1 });
  f.store.saveItem({ id: 'first', taskId: f.task.id, type: 'user', text: 'Original request.', createdAt: 1 });
  f.store.saveItem({ id: 'first-edit', taskId: f.task.id, type: 'files', text: 'main.tex', createdAt: 3 });
  // The author queued a follow-up while the first turn ran; its reply came after.
  f.store.saveRun({ id: 'second', taskId: f.task.id, requestKey: 'second', prompt: 'Follow-up queued during the first turn.', status: 'completed', createdAt: 5, finishedAt: 20 });
  f.store.saveItem({ id: 'second', taskId: f.task.id, type: 'user', text: 'Follow-up queued during the first turn.', createdAt: 5 });
  f.store.saveItem({ id: 'first-reply', taskId: f.task.id, type: 'assistant', text: 'Revised the introduction.', createdAt: 8 });
  f.store.saveItem({ id: 'second-reply', taskId: f.task.id, type: 'assistant', text: 'Shortened the abstract.', createdAt: 15 });
  // A message the author cancelled before it ran.
  f.store.saveRun({ id: 'cancelled', taskId: f.task.id, requestKey: 'cancelled', prompt: 'Cancelled message.', status: 'interrupted', createdAt: 25, finishedAt: 26 });
  f.store.saveItem({ id: 'cancelled', taskId: f.task.id, type: 'user', text: 'Cancelled message.', createdAt: 25 });
  return { ...f, claude, choice: { agent: 'claude' as const, model: 'opus', effort: 'high' } };
}

test('switching agents keeps the task and hands its conversation to the first turn of the new agent', async () => {
  const f = switchFixture();
  try {
    const items = f.store.items(f.task.id);
    const task = await f.workspace.switchTaskAgent(f.task.id, f.choice);
    assert.equal(f.store.tasks().length, 1, 'No other task is created');
    assert.equal(task.id, f.task.id);
    assert.equal(task.agent, 'claude'); assert.equal(task.model, 'opus'); assert.equal(task.effort, 'high');
    assert.equal(task.serviceTier, undefined); assert.equal(task.permissions, 'auto');
    assert.equal(task.worktree, '/task-worktree'); assert.deepEqual(task.review, f.store.task(f.task.id).review);
    assert.equal(task.threadId, null); assert.equal(task.handoff, true);
    assert.deepEqual(f.store.items(f.task.id), items);
    await tick();
    assert.deepEqual(f.codex.calls, [{ method: 'thread/archive', params: { threadId: 'thread' } }], 'The previous session is released');

    await f.workspace.enqueue(f.task.id, 'Continue with the conclusion.', 'after-switch', false);
    await tick(); await tick();
    assert.deepEqual(f.claude.calls.map(call => call.method), ['thread/start', 'turn/start']);
    const text: string = f.claude.calls[1].params.input[0].text;
    const order = ['Papilot handoff', 'Original request with the source excerpt.', 'Revised the introduction.', 'Follow-up queued during the first turn.', 'Shortened the abstract.', 'New message from the author:\nContinue with the conclusion.'];
    for (let i = 1; i < order.length; i++) assert.ok(text.indexOf(order[i - 1]) >= 0 && text.indexOf(order[i - 1]) < text.indexOf(order[i]), `${order[i - 1]} comes before ${order[i]}`);
    assert.doesNotMatch(text, /Cancelled message/);
    assert.equal(f.store.task(f.task.id).handoff, true, 'An acknowledged turn has not shown that the agent saw it');
    assert.equal(f.store.task(f.task.id).threadId, 'claude-thread');

    await (f.workspace as any).notification({ method: 'turn/completed', params: { threadId: 'claude-thread', turn: { id: 'claude-turn', status: 'completed' } } }, 'claude');
    for (let i = 0; i < 10 && (f.workspace as any).active.has(f.task.id); i++) await tick();
    assert.equal(f.store.task(f.task.id).handoff, undefined, 'The new session has the conversation');
    assert.equal(f.store.task(f.task.id).threadId, 'claude-thread');
    await f.workspace.enqueue(f.task.id, 'One more change.', 'next-turn', false);
    for (let i = 0; i < 10 && f.claude.calls.length < 3; i++) await tick();
    assert.equal(f.claude.calls.at(-1)!.method, 'turn/start');
    assert.equal(f.claude.calls.at(-1)!.params.input[0].text, 'One more change.');
  } finally { f.close(); }
});

test('the handoff keeps a request its agent started on without replying, but not one cancelled while queued', async () => {
  const f = switchFixture();
  try {
    f.store.saveRun({ id: 'silent', taskId: f.task.id, requestKey: 'silent', prompt: 'Keep all equations unchanged.', status: 'interrupted', createdAt: 40, startedAt: 41, finishedAt: 42 });
    f.store.saveItem({ id: 'silent', taskId: f.task.id, type: 'user', text: 'Keep all equations unchanged.', createdAt: 40 });
    await f.workspace.switchTaskAgent(f.task.id, f.choice);
    await f.workspace.enqueue(f.task.id, 'Continue.', 'continue', false);
    for (let i = 0; i < 10 && !f.claude.calls.some(call => call.method === 'turn/start'); i++) await tick();
    const text: string = f.claude.calls.find(call => call.method === 'turn/start')!.params.input[0].text;
    assert.match(text, /Earlier turn 3, request:\nKeep all equations unchanged\.\n\nEarlier turn 3, no reply\./);
    assert.doesNotMatch(text, /Cancelled message/);
    assert.equal(typeof f.store.runByKey('continue')?.startedAt, 'number', 'A run sent to its agent records when it started');
  } finally { f.close(); }
});

test('a handoff is given again when its turn never reached the agent', async () => {
  const f = switchFixture();
  try {
    await f.workspace.switchTaskAgent(f.task.id, f.choice);
    // A turn/start the agent refuses.
    f.claude.handler = async (method: string) => {
      if (method === 'turn/start') throw new RpcResponseError('Rate limited.');
      return { thread: { id: 'claude-thread' } };
    };
    await f.workspace.enqueue(f.task.id, 'First try.', 'first-try', false);
    for (let i = 0; i < 10 && f.store.task(f.task.id).status !== 'failed'; i++) await tick();
    assert.equal(f.store.task(f.task.id).status, 'failed');
    assert.equal(f.store.task(f.task.id).handoff, true);
    // An acknowledged turn that fails before the agent produces anything, as
    // when an adapter's CLI cannot start: the next turn starts another session.
    f.claude.handler = async (method: string) => method === 'turn/start' ? { turn: { id: 'claude-turn' } } : { thread: { id: 'claude-thread-2' } };
    await f.workspace.enqueue(f.task.id, 'Second try.', 'second-try', false);
    for (let i = 0; i < 10 && !f.store.task(f.task.id).turnId; i++) await tick();
    await (f.workspace as any).notification({ method: 'turn/completed', params: { threadId: 'claude-thread', turn: { id: 'claude-turn', status: 'failed', error: { message: 'The CLI did not start.' } } } }, 'claude');
    assert.equal(f.store.task(f.task.id).handoff, true);
    assert.equal(f.store.task(f.task.id).threadId, null);
    await f.workspace.enqueue(f.task.id, 'Third try.', 'third-try', false);
    for (let i = 0; i < 10 && !f.store.task(f.task.id).turnId; i++) await tick();
    assert.equal(f.claude.calls.filter(call => call.method === 'thread/start').length, 2, 'The retry after an undelivered handoff starts another session');
    assert.equal(f.store.task(f.task.id).threadId, 'claude-thread-2');
    const text: string = f.claude.calls.at(-1)!.params.input[0].text;
    assert.match(text, /Revised the introduction\./);
    assert.match(text, /New message from the author:\nThird try\.$/);
    // A turn that fails after the agent wrote something did reach it.
    f.store.saveItem({ id: `${f.task.id}:claude-turn:reply`, taskId: f.task.id, type: 'assistant', text: 'Reading the introduction.', createdAt: Date.now() });
    await (f.workspace as any).notification({ method: 'turn/completed', params: { threadId: 'claude-thread-2', turn: { id: 'claude-turn', status: 'failed', error: { message: 'Overloaded.' } } } }, 'claude');
    assert.equal(f.store.task(f.task.id).handoff, undefined);
    assert.equal(f.store.task(f.task.id).threadId, 'claude-thread-2');
  } finally { f.close(); }
});

test('Check status settles a handoff turn whose start was not acknowledged', async () => {
  const f = fixture();
  try {
    const run = uncertainRun(f);
    f.store.updateTask(f.task.id, { handoff: true });
    f.codex.handler = async () => ({ thread: { status: { type: 'idle' }, turns: [identifiedTurn(run, 'completed')] } });
    await f.workspace.reconcile(f.task.id);
    assert.equal(f.store.task(f.task.id).handoff, undefined);
  } finally { f.close(); }
});

test('a handoff turn cut off by a disconnect without output is given to another session', async () => {
  const f = switchFixture();
  try {
    await f.workspace.switchTaskAgent(f.task.id, f.choice);
    await f.workspace.enqueue(f.task.id, 'Continue.', 'continue', false);
    for (let i = 0; i < 10 && !f.store.task(f.task.id).turnId; i++) await tick();
    (f.workspace as any).disconnected('claude', new Error('Connection closed.'));
    assert.equal(f.store.task(f.task.id).status, 'interrupted');
    assert.equal(f.store.task(f.task.id).handoff, true);
    assert.equal(f.store.task(f.task.id).threadId, null);
  } finally { f.close(); }
});

test('switching agents validates the destination settings and leaves the task unchanged when they are invalid', async () => {
  const f = switchFixture();
  try {
    const original = f.store.task(f.task.id);
    for (const change of [{ model: 'codex-model' }, { effort: 'xhigh' }, { serviceTier: 'priority' }, { permissions: 'unsupported' }, { permissions: 123 }]) await assert.rejects(f.workspace.switchTaskAgent(f.task.id, { ...f.choice, ...change }), /available model|reasoning effort|This speed is not available|permissions/);
    f.workspace.runtimes.claude.authenticated = false;
    await assert.rejects(f.workspace.switchTaskAgent(f.task.id, f.choice), /Connect and sign in to the destination agent/);
    await assert.rejects(f.workspace.switchTaskAgent(f.task.id, { ...f.choice, agent: 'collaboration' }), /Enable collaboration mode/);
    assert.deepEqual(f.store.task(f.task.id), original);
    f.workspace.runtimes.claude.authenticated = true;
    for (const status of ['uncertain', 'deleting'] as const) {
      f.store.updateTask(f.task.id, { status });
      await assert.rejects(f.workspace.switchTaskAgent(f.task.id, f.choice), /Resolve the pending task action/);
    }
    f.store.updateTask(f.task.id, { status: 'reviewing' });
    assert.equal((await f.workspace.switchTaskAgent(f.task.id, f.choice)).agent, 'claude');
    const switched = f.store.task(f.task.id);
    assert.deepEqual(await f.workspace.switchTaskAgent(f.task.id, f.choice), { ...switched, updatedAt: f.store.task(f.task.id).updatedAt }, 'A retried switch changes nothing');
    // A tab that missed the switch applies its choice as a same-agent change.
    f.workspace.runtimes.claude.models.push({ id: 'sonnet', name: 'Sonnet', isDefault: false, efforts: ['low'], defaultEffort: 'low' });
    const changed = await f.workspace.switchTaskAgent(f.task.id, { agent: 'claude', model: 'sonnet', effort: 'low' });
    assert.equal(changed.model, 'sonnet'); assert.equal(changed.effort, 'low'); assert.equal(changed.handoff, true, 'The new session still needs the conversation');
  } finally { f.close(); }
});

test('switching agents applies validated destination permissions and keeps AI reviews read-only', async () => {
  const f = switchFixture();
  try {
    (f.workspace as any).agents.claude.permissionOptions = () => [{ value: 'workspace' }, { value: 'full' }];
    assert.equal((await f.workspace.switchTaskAgent(f.task.id, { ...f.choice, permissions: 'full' })).permissions, 'full');
    f.store.updateTask(f.task.id, { agent: 'codex', mode: 'review', permissions: 'workspace' });
    await assert.rejects(f.workspace.switchTaskAgent(f.task.id, { ...f.choice, permissions: 'full' }), /only available for editing tasks/);
    Object.defineProperty((f.workspace as any).agents.claude, 'supportsReadOnlyTasks', { value: false });
    await assert.rejects(f.workspace.switchTaskAgent(f.task.id, f.choice), /does not support read-only AI review/);
    assert.equal(f.store.task(f.task.id).agent, 'codex');
  } finally { f.close(); }
});

test('an editing task switches to ZCode with its configured default model', async () => {
  const f = switchFixture();
  try {
    f.workspace.runtimes.zcode.connected = true;
    f.workspace.runtimes.zcode.authenticated = true;
    const choice = { agent: 'zcode' as const, model: '' };
    await assert.rejects(f.workspace.switchTaskAgent(f.task.id, { ...choice, model: 'unknown' }), /available model/);
    await assert.rejects(f.workspace.switchTaskAgent(f.task.id, { ...choice, effort: 'high' }), /reasoning effort/);
    await assert.rejects(f.workspace.switchTaskAgent(f.task.id, { ...choice, serviceTier: 'priority' }), /This speed is not available/);
    const switched = await f.workspace.switchTaskAgent(f.task.id, choice);
    assert.equal(switched.agent, 'zcode');
    assert.equal(switched.model, null);
    assert.equal(switched.threadId, null);
    assert.equal(switched.handoff, true);
  } finally { f.close(); }
});

test('read-only citation choices reject ZCode before changing a saved check', async () => {
  const f = fixture();
  try {
    const input = { id: 'citation-check-fixture', projectId: f.task.projectId };
    const zcode = { agent: 'zcode' as const, model: null, effort: null };
    assert.throws(() => f.workspace.createCitationCheck({ ...input, ...zcode }), /does not support read-only tasks/);
    assert.equal(f.store.findTask(input.id), undefined);
    const task = f.workspace.createCitationCheck({ ...input, agent: 'codex' });
    f.store.updateTask(task.id, { status: 'idle' });
    const saved = f.store.task(task.id);
    assert.throws(() => f.workspace.rerunCitationCheck(task.id, zcode), /does not support read-only tasks/);
    assert.deepEqual(f.store.task(task.id), saved);
    assert.throws(() => f.workspace.setQuickModel(zcode), /does not support read-only tasks/);
    assert.equal(f.workspace.quickModel(), null);
  } finally { f.close(); }
});

function runningTurn(f: ReturnType<typeof switchFixture>) {
  const running: Run = { id: 'running', taskId: f.task.id, requestKey: 'running', prompt: 'Long revision.', status: 'running', createdAt: 30, finishedAt: null };
  f.store.saveRun(running);
  f.store.saveItem({ id: running.id, taskId: f.task.id, type: 'user', text: 'Long revision.', createdAt: 30 });
  f.store.updateTask(f.task.id, { status: 'running', turnId: 'codex-turn' });
  (f.workspace as any).active.set(f.task.id, running);
  const stopped = deferred<void>(), interrupts: unknown[] = [];
  f.codex.handler = async (method: string, params: any) => { if (method === 'turn/interrupt') { interrupts.push(params); await stopped.promise; } return {}; };
  const finish = async () => {
    stopped.resolve();
    await (f.workspace as any).notification({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'codex-turn', status: 'interrupted' } } }, 'codex');
  };
  return { interrupts, finish, release: () => stopped.resolve() };
}

test('switching agents stops a turn in progress first, keeps instructions queued behind it, and holds new ones until it has switched', async () => {
  const f = switchFixture(), turn = runningTurn(f);
  try {
    // The author queued a follow-up behind the running turn.
    await f.workspace.enqueue(f.task.id, 'Also fix the abstract.', 'queued-followup', false);
    await assert.rejects(f.workspace.switchTaskAgent(f.task.id, f.choice), /Confirm stopping the current turn/);
    const switching = f.workspace.switchTaskAgent(f.task.id, { ...f.choice, stop: true });
    for (let i = 0; i < 5 && !turn.interrupts.length; i++) await tick();
    assert.deepEqual(turn.interrupts, [{ threadId: 'thread', turnId: 'codex-turn' }]);
    assert.equal(f.store.task(f.task.id).agent, undefined, 'The task stays on its agent while that agent can still edit');
    await assert.rejects(f.workspace.switchTaskAgent(f.task.id, { ...f.choice, effort: '', stop: true }), /already switching agents/);
    const same = f.workspace.switchTaskAgent(f.task.id, { ...f.choice, stop: true });
    await assert.rejects(f.workspace.enqueue(f.task.id, 'Too early.', 'too-early', false), /Wait for this task to switch agents/);
    await assert.rejects(f.workspace.deleteTask(f.task.id), /Wait for this task to switch agents/);
    f.store.saveItem({ id: `${f.task.id}:codex-turn:partial`, taskId: f.task.id, type: 'assistant', text: 'Halfway through the revision.', createdAt: Date.now() });
    await turn.finish();
    const task = await switching;
    assert.equal(task.agent, 'claude');
    assert.deepEqual(await same, task); assert.equal(turn.interrupts.length, 1);
    // The queued follow-up runs on the new agent, after the conversation.
    for (let i = 0; i < 10 && !f.claude.calls.some(call => call.method === 'turn/start'); i++) await tick();
    const text: string = f.claude.calls.find(call => call.method === 'turn/start')!.params.input[0].text;
    assert.match(text, /Long revision\.[\s\S]*Halfway through the revision\.[\s\S]*New message from the author:\nAlso fix the abstract\.$/);
  } finally { turn.release(); f.close(); }
});

test('switching agents rechecks a permission mode removed while the turn stopped', async () => {
  const f = switchFixture(), turn = runningTurn(f);
  try {
    let options = [{ value: 'workspace' }, { value: 'full' }];
    (f.workspace as any).agents.claude.permissionOptions = () => options;
    const switching = f.workspace.switchTaskAgent(f.task.id, { ...f.choice, stop: true, permissions: 'full' });
    for (let i = 0; i < 5 && !turn.interrupts.length; i++) await tick();
    options = [{ value: 'workspace' }];
    await turn.finish();
    await assert.rejects(switching, /Invalid task permissions/);
    assert.equal(f.store.task(f.task.id).agent, undefined);
  } finally { turn.release(); f.close(); }
});

test('a task still being prepared switches without a handoff and keeps its first message for the new agent', async () => {
  const claude = new FakeCodex(), f = fixture(undefined, { claude });
  try {
    f.workspace.runtimes.claude = { connected: true, authenticated: true, account: null, error: null, models: [{ id: 'opus', name: 'Opus', isDefault: true, efforts: ['high'], defaultEffort: 'high' }] };
    f.store.updateTask(f.task.id, { preparation: {}, status: 'failed', worktree: '', threadId: null });
    f.store.saveRun({ id: 'initial', taskId: f.task.id, requestKey: 'initial-' + f.task.id, prompt: 'First request.', status: 'queued', createdAt: 1, finishedAt: null });
    const task = await f.workspace.switchTaskAgent(f.task.id, { agent: 'claude', model: 'opus' });
    assert.equal(task.agent, 'claude'); assert.equal(task.handoff, undefined); assert.equal(task.status, 'failed');
    assert.equal(f.store.runByKey('initial-' + f.task.id)?.status, 'queued', 'The first message waits for the task to be prepared');
  } finally { f.close(); }
});

async function collaborationFixture() {
  const collaboration = new FakeCodex(), f = fixture(undefined, { collaboration }), root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-collaboration-workspace-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init'); fs.writeFileSync(path.join(root, 'main.tex'), 'Original text.'); git('add', '.'); git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'Base');
  f.store.updateTask(f.task.id, { agent: 'collaboration', threadId: null, worktree: root }); collaboration.ready = true; f.workspace.runtimes.collaboration.authenticated = true;
  const run = await f.workspace.enqueue(f.task.id, 'Polish.', 'workflow-run', false, { reviewNotes: [{ where: 'main.tex', quote: 'Original text.', comment: 'Improve wording.' }] });
  await tick(); await tick();
  const complete = () => (f.workspace as any).notification({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn-new', status: 'completed' } } }, 'collaboration');
  const audit = () => (f.workspace as any).toolCall(f.store.task(f.task.id), { id: 'audit', params: { tool: 'workflow_audit', arguments: { outcomes: [{ id: run.id + ':1', status: 'unchanged', explanation: 'Already appropriate.', evidence: [{ file: 'main.tex', quote: 'Original text.' }] }] } } }, collaboration);
  f.workspace.workflowGenerate = async (_worker, prompt) => { const data = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)); return JSON.stringify({ verified: true, outcomes: data.outcomes.map((entry: any) => ({ id: entry.id, status: entry.status, reason: 'Verified.' })), issues: [] }); };
  return { ...f, collaboration, root, run, complete, audit, close() { f.close(); fs.rmSync(root, { recursive: true, force: true }); } };
}
test('collaboration is hidden by default and its coordinator receives tools and the full annotation ledger', async () => {
  const f = await collaborationFixture();
  try {
    assert.equal(f.workspace.snapshot().runtimes?.collaboration?.hidden, true);
    const start = f.collaboration.calls.find(call => call.method === 'thread/start')!.params;
    assert.deepEqual(start.dynamicTools.map((tool: any) => tool.name), ['workflow_delegate', 'workflow_audit', 'view_pdf']);
    assert.match(start.developerInstructions, /automatically three-way merges/);
    assert.match(f.collaboration.calls.find(call => call.method === 'turn/start')!.params.input[0].text, new RegExp(f.run.id + ':1'));
    await assert.rejects(f.workspace.createTask({ id: 'another-task-12345', projectId: 'paper', title: 'Test', instructions: 'Edit', agent: 'collaboration' }), /Enable collaboration/);
  } finally { f.close(); }
});
test('collaboration cannot publish automatically or manually without a final successful audit', async () => {
  const f = await collaborationFixture();
  try {
    await f.complete(); assert.equal(f.store.task(f.task.id).status, 'failed');
    assert.match(f.store.task(f.task.id).error!, /successful audit/);
    await f.workspace.publish(f.task.id);
    assert.equal(f.store.task(f.task.id).status, 'failed');
    assert.match(f.store.task(f.task.id).error!, /successful audit/);
    assert.equal(f.calls.some(call => call.route.endsWith('/publish')), false);
  } finally { f.close(); }
});
test('collaboration publishes a verified result, retaining the audit across the run completion', async () => {
  const f = await collaborationFixture();
  try {
    // The auditor also sees the author's own request sent with the notes.
    assert.equal(f.store.item(f.task.id, f.run.id)?.meta?.request, 'Polish.');
    const audit = f.workspace.workflowGenerate; let requests: unknown;
    f.workspace.workflowGenerate = async (...params) => { requests = JSON.parse(params[1].slice(params[1].indexOf('\n') + 1)).requests; return audit(...params); };
    await f.audit(); assert.ok(f.store.runByKey(f.run.requestKey)?.workflowAudit);
    assert.deepEqual(requests, [{ message: f.run.id, text: 'Polish.' }]);
    let published = false; f.workspace.publish = async () => { published = true; };
    await f.complete(); assert.equal(published, true);
    assert.ok(f.store.runByKey(f.run.requestKey)?.workflowAudit);
  } finally { f.close(); }
});
test('a rejected repeat audit and edits after audit invalidate collaboration publication', async () => {
  for (const mode of ['rejected', 'edited']) {
    const f = await collaborationFixture();
    try {
      await f.audit();
      if (mode === 'edited') fs.appendFileSync(path.join(f.root, 'main.tex'), 'New text.');
      else { f.workspace.workflowGenerate = async () => '{"verified":false,"outcomes":[],"issues":["Missing change"]}'; await f.audit(); assert.equal(f.store.runByKey(f.run.requestKey)?.workflowAudit, undefined); }
      await f.complete(); assert.equal(f.store.task(f.task.id).status, 'failed');
      assert.equal(f.calls.some(call => call.route.endsWith('/publish')), false);
    } finally { f.close(); }
  }
});
test('a paused or disconnected collaboration completion cannot publish after an asynchronous audit check', async () => {
  for (const operation of ['pause', 'disconnect']) {
    const f = await collaborationFixture(), gate = deferred<void>();
    try {
      (f.workspace as any).checkWorkflowAudit = () => gate.promise;
      let published = false; f.workspace.publish = async () => { published = true; };
      const completion = f.complete(); await tick();
      if (operation === 'pause') await f.workspace.interrupt(f.task.id);
      else (f.workspace as any).disconnected('collaboration', new Error('Disconnected'));
      gate.resolve(); await completion; assert.equal(published, false);
      assert.equal(f.store.task(f.task.id).status, 'interrupted');
      assert.equal((f.workspace as any).active.has(f.task.id), false);
    } finally { f.close(); }
  }
});
test('late collaboration delegation results after pause are not delivered to its coordinator', async () => {
  const f = await collaborationFixture(), gate = deferred<string>(); let workerSignal: AbortSignal | undefined;
  try {
    f.workspace.workflowGenerate = async (_worker, _prompt, signal) => { workerSignal = signal; return gate.promise; };
    const work = (f.workspace as any).toolCall(f.store.task(f.task.id), { id: 'proposal', params: { tool: 'workflow_delegate', arguments: { role: 'quick', annotationIds: [f.run.id + ':1'], instruction: 'Polish.', sources: [{ file: 'main.tex', quote: 'Original text.' }] } } }, f.collaboration);
    await tick(); await f.workspace.interrupt(f.task.id); assert.equal(workerSignal?.aborted, true);
    gate.resolve('Late result'); await work;
    assert.equal(f.collaboration.replies.some(reply => reply.id === 'proposal'), false);
  } finally { f.close(); }
});
test('collaboration build recovery cannot submit a persisted comparison without a current audit', async () => {
  const f = await collaborationFixture();
  try {
    await f.complete();
    f.store.updateTask(f.task.id, { status: 'building', pendingBuild: { requestId: 'recover-build', runs: [f.run.id], sendBack: false, restarts: 0 } });
    assert.equal(await f.workspace.resumeBuild(f.task.id), true);
    assert.equal(f.store.task(f.task.id).status, 'failed'); assert.equal(f.store.task(f.task.id).pendingBuild, null);
    assert.equal(f.calls.some(call => call.route.endsWith('/publish')), false);
  } finally { f.close(); }
});
test('an unconfirmed starting pause leaves the collaboration coordinator able to delegate', async () => {
  const f = await collaborationFixture();
  try {
    const controller = (f.workspace as any).workflowStops.get(f.task.id);
    f.store.updateTask(f.task.id, { turnId: null });
    await assert.rejects(f.workspace.interrupt(f.task.id), /starting/);
    assert.equal(controller.signal.aborted, false);
    assert.equal((f.workspace as any).workflowStops.get(f.task.id), controller);
  } finally { f.close(); }
});
test('delegation invalidates prior audit and blocks audit and publication until edits are integrated', async () => {
  const f = await collaborationFixture(), gate = deferred<void>();
  const args = { role: 'polish', annotationIds: [f.run.id + ':1'], instruction: 'Polish.', sources: [{ file: 'main.tex', quote: 'Original text.' }] };
  try {
    await f.audit(); assert.ok(f.store.runByKey(f.run.requestKey)?.workflowAudit);
    f.workspace.workflowGenerate = async (_w, _p, _s, edit) => { await gate.promise; fs.writeFileSync(path.join(edit!.cwd, 'main.tex'), 'Improved text.'); return 'Edited'; };
    const work = (f.workspace as any).toolCall(f.store.task(f.task.id), { id: 'edit', params: { tool: 'workflow_delegate', arguments: args } }, f.collaboration);
    assert.equal(f.store.runByKey(f.run.requestKey)?.workflowAudit, undefined);
    await f.audit(); assert.match(JSON.stringify(f.collaboration.replies.at(-1)), /Wait for delegated edits/);
    await assert.rejects((f.workspace as any).checkWorkflowAudit(f.store.task(f.task.id), f.run), /successful audit/);
    gate.resolve(); await work;
    assert.equal(fs.readFileSync(path.join(f.root, 'main.tex'), 'utf8'), 'Improved text.');
    assert.equal((f.workspace as any).workflowDelegations.has(f.task.id), false);
    assert.equal(f.store.runByKey(f.run.requestKey)?.workflowAudit, undefined);
  } finally { gate.resolve(); f.close(); }
});
test('collaboration workers follow the configured routes, defaulting to the task Codex model', async () => {
  const f = await collaborationFixture();
  try {
    f.store.updateTask(f.task.id, { model: 'selected-codex', effort: 'high' });
    const workers: unknown[] = [];
    f.workspace.workflowGenerate = async (worker, _prompt, _signal, edit) => {
      workers.push(worker); assert.ok(edit);
      assert.notEqual(edit.cwd, fs.realpathSync(f.root)); fs.writeFileSync(path.join(edit.cwd, 'main.tex'), 'Checked text.'); return 'Checked.';
    };
    const delegate = (role: string, id: string) => (f.workspace as any).toolCall(f.store.task(f.task.id), { id, params: { tool: 'workflow_delegate', arguments: { role, annotationIds: [f.run.id + ':1'], instruction: 'Check and edit.', sources: [{ file: 'main.tex', quote: fs.readFileSync(path.join(f.root, 'main.tex'), 'utf8').trim() }] } } }, f.collaboration);
    await delegate('rigorous', 'codex-edit');
    const reply = f.collaboration.replies.at(-1)!.result as { success: boolean; contentItems: { text: string }[] };
    assert.equal(reply.success, true); assert.equal(JSON.parse(reply.contentItems[0].text).role, 'rigorous');
    assert.deepEqual(workers[0], { agent: 'codex', model: 'selected-codex', effort: 'high' });
    assert.equal(fs.readFileSync(path.join(f.root, 'main.tex'), 'utf8'), 'Checked text.');
    assert.equal(f.store.runByKey(f.run.requestKey)?.workflowAudit, undefined, 'editing is not the final audit');
    const quick = { agent: 'opencode', model: 'opencode-go/deepseek-v4.1-flash', effort: 'max' } as const;
    f.workspace.setCollaborationRoutes({ quick, polish: { agent: 'antigravity', model: 'gemini-4-argon', effort: 'high' }, rigorous: { agent: 'codex', model: 'astra', effort: 'xhigh' } });
    assert.deepEqual(f.workspace.collaborationSettings().routes.quick, quick);
    await delegate('quick', 'quick-edit'); await delegate('rigorous', 'rigorous-edit');
    assert.deepEqual(workers.slice(1), [quick, { agent: 'codex', model: 'astra', effort: 'xhigh' }]);
  } finally { f.close(); }
});
test('a worker\'s steps and changes appear under its delegation, and the author can stop one worker', async () => {
  const f = await collaborationFixture();
  try {
    const turn = f.store.task(f.task.id).turnId!, line = (callId: string) => `${f.task.id}:${turn}:${callId}`;
    const args = (instruction: string) => ({ role: 'polish', annotationIds: [f.run.id + ':1'], instruction, sources: [{ file: 'main.tex', quote: fs.readFileSync(path.join(f.root, 'main.tex'), 'utf8') }] });
    let waiting = false;
    f.workspace.workflowGenerate = async (_worker, prompt, signal, edit, step) => {
      if (prompt.includes('Hang.')) {
        step?.({ item: { id: 'read', type: 'toolCall', text: 'read main.tex', kind: 'read', target: 'main.tex', status: 'inProgress' }, completed: false });
        waiting = true;
        await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('The workflow helper was stopped.'))));
      }
      step?.({ item: { id: 'edit', type: 'fileChange', changes: [{ path: 'main.tex' }], status: 'completed' }, completed: true });
      step?.({ item: { id: 'reply', type: 'agentMessage', text: 'Polished note 1.' }, completed: true });
      fs.writeFileSync(path.join(edit!.cwd, 'main.tex'), 'Polished text.'); return 'Polished note 1.';
    };
    const call = (callId: string, instruction: string) => (f.workspace as any).toolCall(f.store.task(f.task.id), { id: callId, params: { tool: 'workflow_delegate', turnId: turn, callId, arguments: args(instruction) } }, f.collaboration);
    await call('call-polish', 'Polish.');
    assert.deepEqual(f.store.items(f.task.id).filter(item => item.parent === line('call-polish')).map(item => [item.type, item.text]), [['files', 'main.tex'], ['assistant', 'Polished note 1.']]);
    const changes = () => f.store.item(f.task.id, line('call-polish'))!.changes!;
    assert.deepEqual(changes().map(change => [change.path, change.added, change.removed]), [['main.tex', 1, 1]]);
    // Codex completes the call afterwards; the line keeps what the worker changed.
    await (f.workspace as any).notification({ method: 'item/completed', params: { threadId: 'thread', turnId: turn, item: { id: 'call-polish', type: 'dynamicToolCall', tool: 'workflow_delegate', arguments: args('Polish.'), success: true, contentItems: [{ type: 'inputText', text: JSON.stringify({ worker: 'Antigravity (gemini-4-argon)', status: 'applied', appliedFiles: ['main.tex'], conflicts: [] }) }] } } }, 'collaboration');
    assert.equal(changes().length, 1); assert.match(f.store.item(f.task.id, line('call-polish'))!.detail!, /^Antigravity \(gemini-4-argon\)\nNotes: 1\nPolish\.\nResult: applied/);

    const work = call('call-hang', 'Hang.');
    while (!waiting) await tick();
    assert.throws(() => f.workspace.stopWorker('another-task', line('call-hang')), /already finished/);
    f.workspace.stopWorker(f.task.id, line('call-hang')); await work;
    const reply = f.collaboration.replies.at(-1)!.result as { success: boolean; contentItems: { text: string }[] };
    assert.equal(reply.success, false); assert.match(reply.contentItems[0].text, /author stopped this worker/);
    assert.deepEqual(f.store.items(f.task.id).filter(item => item.parent === line('call-hang')).map(item => [item.text, item.status]), [['read main.tex', 'interrupted']], 'only the step before the stop is kept, and it is not left running');
    await (f.workspace as any).notification({ method: 'item/completed', params: { threadId: 'thread', turnId: turn, item: { id: 'call-hang', type: 'dynamicToolCall', tool: 'workflow_delegate', arguments: args('Hang.'), success: false, contentItems: [{ type: 'inputText', text: reply.contentItems[0].text }] } } }, 'collaboration');
    assert.equal(f.store.item(f.task.id, line('call-hang'))!.status, 'interrupted', 'a stopped worker reads as stopped, not failed');
    assert.equal(fs.readFileSync(path.join(f.root, 'main.tex'), 'utf8'), 'Polished text.');
    assert.equal((f.workspace as any).workflowStops.get(f.task.id).signal.aborted, false, 'the task keeps running');
    assert.throws(() => f.workspace.stopWorker(f.task.id, line('call-hang')), /already finished/);
  } finally { f.close(); }
});
test('a worker cannot be stopped after integration while its temporary files are being removed', async (t) => {
  const f = await collaborationFixture(), cleanup = deferred<void>(), release = deferred<void>();
  const originalRm = fs.promises.rm;
  let copy = '', work: Promise<void> | undefined;
  const removal = t.mock.method(fs.promises, 'rm', async (target: fs.PathLike, options?: fs.RmOptions) => {
    if (String(target) === copy) { cleanup.resolve(); await release.promise; }
    return originalRm(target, options);
  });
  try {
    const turn = f.store.task(f.task.id).turnId!, callId = 'call-polish';
    f.workspace.workflowGenerate = async (_worker, _prompt, _signal, edit) => {
      copy = edit!.cwd;
      fs.writeFileSync(path.join(copy, 'main.tex'), 'Polished text.'); return 'Polished.';
    };
    work = (f.workspace as any).toolCall(f.store.task(f.task.id), { id: callId, params: { tool: 'workflow_delegate', turnId: turn, callId, arguments: { role: 'polish', annotationIds: [f.run.id + ':1'], instruction: 'Polish.', sources: [{ file: 'main.tex', quote: 'Original text.' }] } } }, f.collaboration);
    await cleanup.promise;
    assert.equal(fs.readFileSync(path.join(f.root, 'main.tex'), 'utf8'), 'Polished text.');
    assert.throws(() => f.workspace.stopWorker(f.task.id, `${f.task.id}:${turn}:${callId}`), /already finished/);
    release.resolve(); await work;
    const reply = f.collaboration.replies.at(-1)!.result as { success: boolean; contentItems: { text: string }[] };
    assert.equal(reply.success, true);
    assert.deepEqual(JSON.parse(reply.contentItems[0].text).appliedFiles, ['main.tex']);
    assert.equal(fs.existsSync(copy), false);
  } finally { release.resolve(); await work; removal.mock.restore(); f.close(); }
});
test('an active audit rejects new delegates and old delegate cleanup cannot clear a newer run', async () => {
  const f = await collaborationFixture(), gate = deferred<void>();
  const args = { role: 'polish', annotationIds: [f.run.id + ':1'], instruction: 'Polish.', sources: [{ file: 'main.tex', quote: 'Original text.' }] };
  try {
    const auditGenerate = f.workspace.workflowGenerate;
    f.workspace.workflowGenerate = async (...params) => { await gate.promise; return auditGenerate(...params); };
    const audit = f.audit(); await tick();
    await (f.workspace as any).toolCall(f.store.task(f.task.id), { id: 'blocked', params: { tool: 'workflow_delegate', arguments: args } }, f.collaboration);
    assert.match(JSON.stringify(f.collaboration.replies.at(-1)), /audit is already running/);
    gate.resolve(); await audit;
    const worker = deferred<void>();
    f.workspace.workflowGenerate = async (_w, _p, _s, edit) => { await worker.promise; fs.writeFileSync(path.join(edit!.cwd, 'main.tex'), 'Late edit.'); return 'Edited'; };
    const work = (f.workspace as any).toolCall(f.store.task(f.task.id), { id: 'late', params: { tool: 'workflow_delegate', arguments: args } }, f.collaboration);
    await f.workspace.interrupt(f.task.id);
    const newer = { count: 1 }; (f.workspace as any).workflowDelegations.set(f.task.id, newer);
    worker.resolve(); await work;
    assert.equal((f.workspace as any).workflowDelegations.get(f.task.id), newer);
    assert.equal(fs.readFileSync(path.join(f.root, 'main.tex'), 'utf8'), 'Original text.');
  } finally { gate.resolve(); f.close(); }
});
test('late collaboration helper failures after pause do not answer the stopped turn', async () => {
  const f = await collaborationFixture(); let fail!: (error: Error) => void;
  try {
    f.workspace.workflowGenerate = () => new Promise((_resolve, reject) => { fail = reject; });
    const work = (f.workspace as any).toolCall(f.store.task(f.task.id), { id: 'failed-proposal', params: { tool: 'workflow_delegate', arguments: { role: 'quick', annotationIds: [f.run.id + ':1'], instruction: 'Polish.', sources: [{ file: 'main.tex', quote: 'Original text.' }] } } }, f.collaboration);
    await tick(); await f.workspace.interrupt(f.task.id); fail(new Error('Cancelled')); await work;
    assert.equal(f.collaboration.replies.some(reply => reply.id === 'failed-proposal'), false);
  } finally { f.close(); }
});


test('ordinary Codex turns receive native paper tools and a scoped compatibility client', async () => {
  const f = fixture();
  try {
    f.workspace.paperTools = async (task, tool, args, current) => {
      assert.equal(task.id, f.task.id); assert.equal(current(), true);
      return { tool, args, saved: true };
    };
    f.store.updateTask(f.task.id, { threadId: null }); f.codex.ready = true;
    await f.workspace.enqueue(f.task.id, 'Save feedback as annotations without editing.', 'annotations', false);
    for (let i = 0; i < 100 && !f.codex.calls.some(call => call.method === 'turn/start'); i++) await new Promise(resolve => setTimeout(resolve, 2));
    const start = f.codex.calls.find(call => call.method === 'thread/start')!.params;
    assert.ok(start.dynamicTools.some((tool: any) => tool.name === 'annotation_create'));
    assert.ok(start.dynamicTools.every((tool: any) => tool.type === 'function'), 'Codex requires one consistent dynamic-tool format');
    const turn = f.codex.calls.find(call => call.method === 'turn/start')!.params;
    const prompt = turn.input[0].text;
    assert.match(prompt, /paper-tools.mjs/); assert.match(prompt, /without changing manuscript text|not to rewrite/);
    assert.doesNotMatch(prompt, /Bearer/);
    const task = f.store.task(f.task.id);
    await (f.workspace as any).toolCall(task, { id: 100, params: { tool: 'annotation_create', arguments: { comment: 'Comment' } } }, f.codex);
    const reply = f.codex.replies.find(item => item.id === 100)!.result as any;
    assert.equal(reply.success, true); assert.equal(JSON.parse(reply.contentItems[0].text).saved, true);
  } finally { f.close(); }
});

test('an agent turned off is neither started nor offered, and a task already on it starts it when it continues', async () => {
  const claude = new FakeCodex(), f = fixture(undefined, { claude });
  try {
    let starts = 0;
    Object.assign(claude, { start: async () => { starts++; claude.ready = true; } });
    claude.handler = async (method: string) => method === 'account/read' ? { account: { email: 'author@example.com' } }
      : method === 'model/list' ? { data: [{ id: 'opus', displayName: 'Opus', isDefault: true }] }
      : method === 'turn/start' ? { turn: { id: 'claude-turn' } } : { thread: { id: 'claude-thread' } };
    f.workspace.setAgentEnabled('claude', false);
    assert.deepEqual(f.store.preference('agents-off'), ['claude']);
    assert.equal(f.workspace.snapshot().runtimes?.claude?.hidden, true);
    assert.equal(f.workspace.snapshot().runtimes?.codex?.hidden, undefined);
    await (f.workspace as any).connectAgent('claude');
    assert.equal(starts, 0, 'connecting skips an agent that is off');
    await assert.rejects(f.workspace.createTask({ id: 'claude-task-12345', projectId: 'paper', title: 'Task', instructions: 'Edit', agent: 'claude' }), /Turn this agent on in Settings → Agents first/);
    await assert.rejects(f.workspace.switchTaskAgent(f.task.id, { agent: 'claude', model: 'opus' }), /Turn this agent on in Settings → Agents first/);

    f.store.updateTask(f.task.id, { agent: 'claude', threadId: null, status: 'queued' });
    f.store.saveRun({ id: 'continued', taskId: f.task.id, requestKey: 'continued', prompt: 'Continue.', status: 'queued', createdAt: Date.now(), finishedAt: null });
    await (f.workspace as any).drain();
    await until(() => starts === 1 && f.workspace.runtimes.claude.authenticated);
    await until(() => claude.calls.some(call => call.method === 'turn/start'));
    assert.equal(f.workspace.snapshot().runtimes?.claude?.hidden, true, 'starting it for the task keeps it off for new tasks');
    await (f.workspace as any).drain();
    assert.equal(starts, 1, 'the agent is started once');

    f.workspace.setAgentEnabled('claude', true);
    assert.equal(f.store.preference('agents-off'), undefined);
    assert.equal(f.workspace.snapshot().runtimes?.claude?.hidden, undefined);
    assert.equal(starts, 1, 'turning on a running agent does not start it again');
  } finally { f.close(); }
});

test('hidden models stay out of automatic choices, and reset turns every agent on and shows every model', async () => {
  const claude = new FakeCodex(), f = fixture(undefined, { claude });
  try {
    const model = (id: string, isDefault = false) => ({ id, name: id, isDefault, efforts: [], defaultEffort: null });
    f.codex.ready = true; claude.ready = true;
    f.workspace.runtime.models = [model('gpt-6.1-sol', true), model('gpt-6-luna')];
    f.workspace.runtimes.claude = { connected: true, authenticated: true, account: null, error: null, models: [model('opus', true), model('haiku')] };
    const helper = (choice: { agent?: AgentId; model?: string }, light = false) => (f.workspace as any).helper(choice, 'write a commit message', { light });
    assert.equal(helper({}, true).model.id, 'gpt-6-luna');
    f.workspace.setHiddenModels('codex', ['gpt-6-luna', 'gpt-6-luna']);
    assert.deepEqual(f.workspace.snapshot().runtimes?.codex?.hiddenModels, ['gpt-6-luna']);
    assert.equal(helper({}, true).model.id, 'gpt-6.1-sol', 'a light helper does not pick a hidden model');
    f.workspace.setHiddenModels('codex', ['gpt-6.1-sol']);
    assert.equal(helper({}).model.id, 'gpt-6-luna', 'hiding the default model lets helpers pick another offered model');
    const created = await f.workspace.createTask({ id: 'codex-default-hidden-1', projectId: 'paper', title: 'Task', instructions: 'Edit', agent: 'codex' });
    assert.equal(created.model, 'gpt-6-luna', 'a new task without an explicit model skips a hidden default model');
    f.workspace.runtimes.claude.models = [model('opus'), model('haiku')];
    const unknownDefault = await f.workspace.createTask({ id: 'claude-default-unknown-1', projectId: 'paper', title: 'Task', instructions: 'Edit', agent: 'claude' });
    assert.equal(unknownDefault.model, null, 'a new task does not guess a model when the host default is unknown');
    f.workspace.setHiddenModels('codex', ['gpt-6.1-sol', 'gpt-6-luna']);
    assert.equal(f.workspace.snapshot().runtimes?.codex?.hidden, true, 'hiding every model of an agent turns the agent off');
    assert.equal(f.workspace.snapshot().runtimes?.codex?.hiddenModels, undefined, 'turning an agent off by hiding all models clears its hidden list');
    assert.equal(helper({}).id, 'claude', 'an automatic helper skips an agent that is off');
    assert.equal(helper({ agent: 'codex' }).id, 'codex', 'a running agent chosen explicitly can still help');
    f.workspace.setAgentEnabled('codex', true);
    assert.equal(f.workspace.snapshot().runtimes?.codex?.hidden, undefined);
    assert.equal(f.workspace.snapshot().runtimes?.codex?.hiddenModels, undefined, 'turning the agent back on leaves its models offered');
    f.workspace.setAgentEnabled('codex', false);
    f.workspace.setHiddenModels('claude', ['haiku']);
    f.workspace.resetAgentSettings();
    assert.equal(f.store.preference('agents-off'), undefined);
    assert.equal(f.store.preference('hidden-models'), undefined);
    const runtimes = f.workspace.snapshot().runtimes!;
    assert.ok(!runtimes.codex?.hidden && !runtimes.codex?.hiddenModels && !runtimes.claude?.hiddenModels);
    f.workspace.setHiddenModels('claude', []);
    assert.equal(f.store.preference('hidden-models'), undefined, 'an empty list removes the saved choice');
  } finally { f.close(); }
});

test('refreshAgent reloads connected agent models and retryTurn refreshes missing models before re-running', async () => {
  const f = fixture();
  try {
    let models = [{ model: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'high' }], defaultReasoningEffort: 'high' }];
    let refreshes = 0;
    const agy = new FakeCodex();
    agy.ready = true;
    (agy as any).refresh = async () => {
      refreshes++;
      models = [{ model: 'gemini-4-neon', displayName: 'Gemini 4 Neon', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'high' }], defaultReasoningEffort: 'high' }];
    };
    agy.handler = async (method: string) => {
      if (method === 'account/read') return { account: { type: 'Google account' }, requiresOpenaiAuth: false };
      if (method === 'model/list') return { data: models };
      return method === 'turn/start' ? { turn: { id: 'turn-new' } } : { thread: { id: 'thread' } };
    };
    (f.workspace as any).agents.antigravity = agy;
    Object.assign(f.workspace.runtimes.antigravity, { installed: true, connected: true, authenticated: true, models: [{ id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', isDefault: true, efforts: ['high'], defaultEffort: 'high' }] });

    await f.workspace.refreshAgent('antigravity');
    assert.equal(refreshes, 1);
    assert.deepEqual(f.workspace.runtimes.antigravity.models.map(m => m.id), ['gemini-4-neon']);

    // Simulate a task that failed because its saved model was absent from a stale catalog.
    f.workspace.runtimes.antigravity.models = [{ id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', isDefault: true, efforts: ['high'], defaultEffort: 'high' }];
    f.store.updateTask(f.task.id, { agent: 'antigravity', model: 'gemini-4-neon', effort: 'high', status: 'failed', error: 'invalid model selection', threadId: null, turnId: null, archivedAt: 100 });
    f.store.saveRun({ id: 'failed-run-1', taskId: f.task.id, requestKey: 'build-fix:job-1', prompt: 'Tighten the conclusion.', model: 'gemini-4-hydrogen', status: 'failed', createdAt: 1, finishedAt: 2, reviewRound: 0 });
    f.store.saveItem({ id: 'failed-run-1', taskId: f.task.id, type: 'user', text: 'Tighten the conclusion.', createdAt: 1, meta: { notes: [{ where: 'Page 1', quote: 'Old', comment: 'Fix' }] } });
    const snapBefore = f.workspace.snapshot();
    assert.equal(snapBefore.tasks.find(t => t.id === f.task.id)?.canRetry, true);
    assert.equal(snapBefore.runtimes?.antigravity?.canRefresh, true);
    assert.equal(snapBefore.runtimes?.kimi?.canRefresh, undefined, 'ACP adapters without refresh() do not advertise canRefresh');

    const retried = await f.workspace.retryTurn(f.task.id);
    assert.equal(refreshes, 2, 'retryTurn refreshes the agent when the saved model is absent');
    assert.equal(retried.error, null);
    assert.equal(retried.archivedAt, null, 'retrying unarchives an archived failed task');
    assert.equal(f.store.items(f.task.id).filter(item => item.type === 'user').length, 1, 'retry does not duplicate user bubbles');
    const retriedRun = f.store.lastRun(f.task.id)!;
    assert.equal(retriedRun.id, 'failed-run-1', 'retry keeps the original run ID so PDF notes and Collaboration metadata stay linked');
    assert.equal(retriedRun.model, undefined, 'retry clears the failed attempt model so the retried turn uses the current task model');
    assert.equal(retriedRun.requestKey, 'build-fix:job-1', 'retry preserves build-repair and merge prefixes verbatim');
    assert.ok(retriedRun.attemptId && retriedRun.attemptId !== retriedRun.id, 'retry assigns a fresh attemptId for clientUserMessageId');
    for (let i = 0; i < 100 && !agy.calls.some(call => call.method === 'turn/start'); i++) await tick();
    const start = agy.calls.find(call => call.method === 'turn/start')!.params;
    assert.equal(start.model, 'gemini-4-neon');
    assert.equal(start.clientUserMessageId, retriedRun.attemptId);
    assert.match(start.input[0].text, /Tighten the conclusion\./);

    // If refreshing the agent fails, retryTurn rejects, leaves the failed task actionable, and keeps a healthy agent connected.
    f.store.updateTask(f.task.id, { status: 'failed', failedRunId: 'failed-run-1', error: 'invalid model selection' });
    f.store.saveRun({ id: 'failed-run-1', taskId: f.task.id, requestKey: 'build-fix:job-1', prompt: 'Tighten the conclusion.', model: 'gemini-4-hydrogen', status: 'failed', createdAt: 1, finishedAt: 2, reviewRound: 0 });
    f.workspace.runtimes.antigravity.models = [{ id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', isDefault: true, efforts: ['high'], defaultEffort: 'high' }];
    (agy as any).refresh = async () => { throw new Error('agy login expired'); };
    await assert.rejects(() => f.workspace.retryTurn(f.task.id), /agy login expired/);
    assert.equal(f.store.task(f.task.id).status, 'failed');
    assert.equal(f.store.task(f.task.id).error, 'invalid model selection');
    assert.equal(f.workspace.runtimes.antigravity.connected, true, 'transient refresh failure keeps a healthy agent connected');
    assert.deepEqual(f.workspace.runtimes.antigravity.models.map(m => m.id), ['gemini-4-hydrogen']);

    // A PDF build failure after an earlier failed turn clears failedRunId so Retry does not replay the old turn.
    f.store.updateTask(f.task.id, { status: 'failed', failedRunId: null, error: 'LaTeX build failed' });
    assert.equal(f.workspace.snapshot().tasks.find(t => t.id === f.task.id)?.canRetry, undefined);
    await assert.rejects(() => f.workspace.retryTurn(f.task.id), /There is no failed step to retry\./);

    // Explicit model/list timeout during strict refresh preserves the last good catalog and surfaces the error.
    (agy as any).refresh = async () => {};
    agy.handler = async (method: string) => {
      if (method === 'account/read') return { account: { type: 'Google account' }, requiresOpenaiAuth: false };
      if (method === 'model/list') throw new Error('model/list timed out');
      return { thread: { id: 'thread' } };
    };
    f.workspace.runtimes.antigravity.models = [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', isDefault: true, efforts: ['high'], defaultEffort: 'high' }];
    await assert.rejects(() => f.workspace.refreshAgent('antigravity', false, true), /model\/list timed out/);
    assert.deepEqual(f.workspace.runtimes.antigravity.models.map(m => m.id), ['gemini-4-neon'], 'strict refresh preserves last good catalog when model/list fails');

    // Activity events are recorded separately per attempt, and stale tool callbacks from an earlier attempt are rejected.
    const activityKeys = f.store.db.prepare('SELECT key FROM activity_events WHERE task_id=? AND kind=?').all(f.task.id, 'agent_turn').map((r: any) => r.key);
    assert.ok(activityKeys.includes(`turn:${retriedRun.attemptId}`), 'retry attempt records its own activity key');

    // A failed merge-handover task advertises its effective merge agent as retryAgent.
    f.store.updateTask(f.task.id, { agent: 'codex', status: 'failed', failedRunId: 'merge-run-1', error: 'merge model missing', mergeAgent: { agent: 'antigravity', model: 'gemini-4-neon', effort: 'high' } });
    f.store.saveRun({ id: 'merge-run-1', taskId: f.task.id, requestKey: 'merge-review-1', prompt: 'Resolve', status: 'failed', createdAt: 2, finishedAt: 3, reviewRound: 0 });
    assert.equal(f.workspace.snapshot().tasks.find(t => t.id === f.task.id)?.retryAgent, 'antigravity');
    f.store.updateTask(f.task.id, { mergeAgent: null, failedRunId: undefined });

    // Non-failed, manual, disallowed, and build-only failures are not retryable.
    f.store.updateTask(f.task.id, { status: 'reviewing', error: null });
    await assert.rejects(() => f.workspace.retryTurn(f.task.id), /Only a failed step can be retried\./);
    f.store.updateTask(f.task.id, { status: 'failed', error: 'LaTeX build failed' });
    f.store.saveRun({ id: 'completed-run-1', taskId: f.task.id, requestKey: 'req-done-1', prompt: 'Done', status: 'completed', createdAt: 3, finishedAt: 4, reviewRound: 1 });
    assert.equal(f.workspace.snapshot().tasks.find(t => t.id === f.task.id)?.canRetry, undefined);
    await assert.rejects(() => f.workspace.retryTurn(f.task.id), /There is no failed step to retry\./);

    f.store.saveRun({ id: 'failed-run-2', taskId: f.task.id, requestKey: 'req-failed-2', prompt: 'Manual', status: 'failed', createdAt: 5, finishedAt: 6, reviewRound: 0 });
    f.store.updateTask(f.task.id, { agent: 'chatgpt', status: 'failed', error: 'Manual error' });
    assert.equal(f.workspace.snapshot().tasks.find(t => t.id === f.task.id)?.canRetry, undefined);
    await assert.rejects(() => f.workspace.retryTurn(f.task.id), /Only a failed step can be retried\./);

    f.store.updateTask(f.task.id, { agent: 'antigravity', status: 'failed', error: 'Disallowed' });
    (f.workspace as any).allowedAgents = ['codex'];
    assert.equal(f.workspace.snapshot().tasks.find(t => t.id === f.task.id)?.canRetry, undefined);
    await assert.rejects(() => f.workspace.retryTurn(f.task.id), /not enabled|disabled|not allowed/i);
  } finally { f.close(); }
});

test('refreshAgent restarts an idle signed-in Codex to load upgraded models, but never interrupts active turns or helpers', async () => {
  const f = fixture();
  let closes = 0, starts = 0;
  let models = [{ model: 'gpt-6.2-astra', displayName: 'GPT-6.2-Astra', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'high' }], defaultReasoningEffort: 'high' }];
  const disconnects: unknown[] = [];
  try {
    (f.workspace as any).allowedAgents = ['codex'];
    f.codex.ready = true;
    Object.assign(f.workspace.runtimes.codex, { installed: true, connected: true, authenticated: true, account: 'me@example.com', models: [{ id: 'gpt-6.2-astra', name: 'GPT-6.2-Astra', isDefault: true, efforts: ['high'], defaultEffort: 'high' }] });
    (f.workspace as any).loaded.add('thread-idle');
    f.codex.on('disconnected', e => disconnects.push(e));
    (f.codex as any).close = () => { closes++; f.codex.ready = false; };
    (f.codex as any).start = async () => {
      if (f.codex.ready) return;
      starts++;
      f.codex.ready = true;
      models = [{ model: 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra', isDefault: false, supportedReasoningEfforts: [{ reasoningEffort: 'high' }], defaultReasoningEffort: 'high' }];
    };
    f.codex.handler = async method => {
      if (method === 'account/read') return { account: { email: 'me@example.com' }, requiresOpenaiAuth: true };
      if (method === 'model/list') return { data: models };
      if (method === 'config/read') return { config: { model: 'gpt-6.3-astra' } };
      if (method === 'thread/start') return { thread: { id: 'helper-thread' } };
      if (method === 'turn/start') return { turn: { id: 'helper-turn' } };
      return {};
    };

    // Idle signed-in Codex: explicit Refresh restarts Codex, clears loaded threads, resets noViewPdf, and loads the new catalog without flashing disconnected.
    (f.workspace as any).noViewPdf = true;
    await f.workspace.refreshAgent('codex');
    assert.deepEqual([closes, starts], [1, 1], 'explicit Refresh restarts an idle signed-in Codex');
    assert.deepEqual(disconnects, [], 'restarting an idle Codex does not emit an error disconnect');
    assert.equal((f.workspace as any).loaded.has('thread-idle'), false, 'loaded threads are cleared so the next turn resumes cleanly on the new process');
    assert.equal((f.workspace as any).noViewPdf, false, 'restarting Codex lets an upgraded binary retry view_pdf');
    assert.deepEqual(f.workspace.runtimes.codex.models.map(m => m.id), ['gpt-6.3-astra']);

    // connect(false) keeps a healthy signed-in Codex running; connect(true) restarts idle Codex.
    await f.workspace.connect(false);
    assert.deepEqual([closes, starts], [1, 1], 'non-refresh connect keeps healthy Codex running');
    await f.workspace.connect(true);
    assert.deepEqual([closes, starts], [2, 2], 'connect(true) restarts idle Codex');

    // Concurrent refreshAgent('codex') calls coalesce into one restart instead of killing each other mid-probe.
    const gate = deferred<void>();
    const prevHandler = f.codex.handler;
    f.codex.handler = async (method, params) => {
      if (method === 'account/read') await gate.promise;
      return prevHandler(method, params);
    };
    const r1 = f.workspace.refreshAgent('codex', false, true);
    const r2 = f.workspace.refreshAgent('codex', false, true);
    await tick();
    gate.resolve();
    await Promise.all([r1, r2]);
    f.codex.handler = prevHandler;
    assert.deepEqual([closes, starts], [3, 3], 'concurrent Refresh calls coalesce into a single restart');
    assert.equal(f.workspace.runtimes.codex.connected, true);

    // Active task turn on Codex: Refresh must not interrupt it.
    (f.workspace as any).active.set(f.task.id, { id: 'run-1', taskId: f.task.id, requestKey: 'k1', prompt: 'Edit', status: 'running', createdAt: 1, reviewRound: 0 });
    await f.workspace.refreshAgent('codex');
    assert.deepEqual([closes, starts], [3, 3], 'Refresh keeps Codex running while a task turn is active');
    (f.workspace as any).active.delete(f.task.id);

    // Active ChatGPT Pro turn executed by Codex: Refresh must not interrupt it.
    f.store.updateTask(f.task.id, { agent: 'chatgpt', manualTurn: { runId: 'run-m', stage: 'executing', executor: { agent: 'codex', model: 'gpt-6.3-astra', effort: 'high' } } as any });
    (f.workspace as any).active.set(f.task.id, { id: 'run-m', taskId: f.task.id, requestKey: 'km', prompt: 'Apply', status: 'running', createdAt: 1, reviewRound: 0 });
    await f.workspace.refreshAgent('codex');
    assert.deepEqual([closes, starts], [3, 3], 'Refresh keeps Codex running while a ChatGPT Pro task executes on Codex');
    (f.workspace as any).active.delete(f.task.id);
    f.store.updateTask(f.task.id, { agent: 'codex', manualTurn: null });

    // Active helper turn on Codex: Refresh must not interrupt it.
    const helper = (f.workspace as any).helperTurn('codex', { cwd: '/unused', sandbox: 'read-only', instructions: '', prompt: 'Name it.', timeout: 60000, what: 'name the task' });
    await tick();
    await f.workspace.refreshAgent('codex');
    assert.deepEqual([closes, starts], [3, 3], 'Refresh keeps Codex running while a helper turn is active');
    f.codex.emit('notification', { method: 'item/completed', params: { threadId: 'helper-thread', item: { type: 'agentMessage', text: 'Title' } } });
    f.codex.emit('notification', { method: 'turn/completed', params: { threadId: 'helper-thread', turn: { id: 'helper-turn', status: 'completed' } } });
    assert.equal(await helper, 'Title');

    // Pending approval/input request on Codex: Refresh must not interrupt it.
    (f.workspace as any).requests.set('req-1', { id: 'req-1', rpcId: 1, agent: 'codex', taskId: f.task.id, kind: 'approval', title: 'Approve', detail: 'Check' });
    await f.workspace.refreshAgent('codex');
    assert.deepEqual([closes, starts], [3, 3], 'Refresh keeps Codex running while a request is awaiting user input');
    (f.workspace as any).requests.delete('req-1');

    // Wedged Codex (ready === true, connected === false): explicit Refresh still restarts it to recover.
    f.workspace.runtimes.codex.connected = false;
    await f.workspace.refreshAgent('codex');
    assert.deepEqual([closes, starts], [4, 4], 'Refresh restarts a wedged Codex process to recover');
    assert.equal(f.workspace.runtimes.codex.connected, true);

    // If model/list fails after restart, connected stays true, cached models are preserved, and strict refresh surfaces the error.
    f.codex.handler = async method => {
      if (method === 'account/read') return { account: { email: 'me@example.com' }, requiresOpenaiAuth: true };
      if (method === 'model/list') throw new Error('catalog timeout');
      return {};
    };
    await assert.rejects(() => f.workspace.refreshAgent('codex', false, true), /catalog timeout/);
    assert.equal(f.workspace.runtimes.codex.connected, true);
    assert.deepEqual(f.workspace.runtimes.codex.models.map(m => m.id), ['gpt-6.3-astra']);
    f.codex.handler = prevHandler;

    // If restarting Codex fails during start(), connected becomes false and strict refresh rejects.
    const prevStart = (f.codex as any).start;
    (f.codex as any).start = async () => { throw new Error('Codex binary missing'); };
    await assert.rejects(() => f.workspace.refreshAgent('codex', false, true), /Codex binary missing/);
    assert.equal(f.workspace.runtimes.codex.connected, false);
    assert.match(f.workspace.runtimes.codex.error || '', /Codex binary missing/);
    (f.codex as any).start = prevStart;

    // If detect() itself rejects outside the start try/catch, agentConnects still clears with no unhandled rejection and later refreshes succeed.
    let unhandled: unknown = null;
    const onUnhandled = (reason: unknown) => { unhandled = reason; };
    process.on('unhandledRejection', onUnhandled);
    try {
      f.codex.ready = false;
      (f.codex as any).detect = async () => { throw new Error('detect exploded'); };
      await assert.rejects(() => (f.workspace as any).connectAgent('codex', false, true), /detect exploded/);
      await tick();
      assert.equal(unhandled, null, 'connectAgent cleanup must not emit an unhandled rejection');
      (f.codex as any).detect = async () => true;
      await f.workspace.refreshAgent('codex', false, true);
      assert.equal(f.workspace.runtimes.codex.connected, true);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  } finally { f.close(); }
});
