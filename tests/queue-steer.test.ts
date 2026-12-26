import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/server/store.ts';
import { Workspace } from '../src/server/workspace.ts';
import { Codex } from '../src/server/codex.ts';
import { buildApp, gitQueue } from '../src/server/app.ts';
import type { ReviewClient } from '../src/server/review.ts';
import type { Manuscripts } from '../src/server/manuscript.ts';
import type { Annotation, Task } from '../src/shared.ts';

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
async function flushTurns(count = 6) {
  for (let i = 0; i < count; i++) await tick();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const emptyFeedback = { cursor: 0, feedback: [] };
const reviewSummary = { state: 'reviewing', round: 1, counts: { pending: 0 } };

class FakeCodex extends EventEmitter {
  permissionOptions = Codex.prototype.permissionOptions;
  closeThread = Codex.prototype.closeThread;
  async taskPermissionConfig(value: string, _cwd: string) {
    return {
      thread: { sandbox: value === 'full' ? 'danger-full-access' : 'workspace-write', approvalPolicy: value === 'full' ? 'never' : 'on-request' },
      turn: { sandboxPolicy: { type: value === 'full' ? 'dangerFullAccess' : 'workspaceWrite' }, approvalPolicy: value === 'full' ? 'never' : 'on-request' },
    };
  }
  ready = true;
  turnSeq = 0;
  calls: { method: string; params: any }[] = [];
  customHandler?: (method: string, params: any) => Promise<any>;
  async request(method: string, params: any) {
    if (method === 'thread/start' && params?.ephemeral) return { thread: { id: 'ephemeral-thread' } };
    if (params?.threadId === 'ephemeral-thread') {
      if (method === 'turn/start') return { turn: { id: 'ephemeral-turn' } };
      return {};
    }
    this.calls.push({ method, params });
    if (this.customHandler) return this.customHandler(method, params);
    if (method === 'turn/start') return { turn: { id: `turn-${++this.turnSeq}` } };
    if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: 'thread-1' } };
    if (method === 'turn/interrupt') return { ok: true };
    return {};
  }
  respond() {}
  reject() {}
  close() { this.ready = false; }
}

function createFixture(options: {
  dbFile?: string;
  projectPath?: string;
  reviewHandler?: (method: string, route: string, body?: unknown) => Promise<any>;
} = {}) {
  const store = new Store(options.dbFile || ':memory:');
  const codex = new FakeCodex();
  const review: ReviewClient = {
    url: 'http://unused',
    token: 'test',
    get: async route => (
      options.reviewHandler
        ? options.reviewHandler('GET', route)
        : route.includes('/feedback')
          ? emptyFeedback
          : route.includes('/jobs/')
            ? { status: 'done', outcome: 'unchanged' }
            : reviewSummary
    ) as any,
    post: async (route, body) => (
      options.reviewHandler
        ? options.reviewHandler('POST', route, body)
        : route.endsWith('/publish')
          ? { job: 'job-1' }
          : reviewSummary
    ) as any,
  };
  const workspace = new Workspace(store, codex as unknown as Codex, async () => review);
  const projectPath = options.projectPath || '/unused';
  const task: Task = {
    id: 'task-1',
    projectId: 'paper-1',
    name: 'p-task',
    title: 'Queue test task',
    instructions: 'Edit abstract.',
    worktree: projectPath,
    threadId: 'thread-1',
    turnId: null,
    model: null,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    feedbackCursor: 0,
    error: null,
    review: null,
  };
  if (!store.findProject(task.projectId)) store.saveProject({ id: task.projectId, name: 'Paper', path: projectPath, createdAt: 1 });
  if (!store.findTask(task.id)) store.saveTask(task);
  (workspace as any).loaded.add('thread-1');
  workspace.runtime.authenticated = true;
  const completeTurn = (turnId: string, status: 'completed' | 'interrupted' | 'failed' = 'completed', error?: { message: string }) =>
    (workspace as any).notification({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: turnId, status, ...(error ? { error } : {}) } } });
  return {
    store,
    codex,
    workspace,
    task,
    completeTurn,
    close() { workspace.close(); store.close(); },
  };
}

test('idle immediate send preserves timeline behavior and does not populate queuedRuns', async () => {
  const f = createFixture();
  try {
    const run = await f.workspace.enqueue(f.task.id, 'Tighten section 1.', 'req-idle', false);
    assert.equal(run.queuedOnly, undefined);
    assert.equal(f.store.items(f.task.id).length, 1);
    assert.equal(f.store.items(f.task.id)[0]?.text, 'Tighten section 1.');
    const snapTask = f.workspace.snapshot().tasks.find(t => t.id === f.task.id);
    assert.equal(snapTask?.queuedRuns, undefined);
    await flushTurns();
    assert.equal(f.store.task(f.task.id).status, 'running');
    assert.equal(f.store.task(f.task.id).turnId, 'turn-1');
  } finally {
    f.close();
  }
});

test('multiple follow-ups queue cleanly behind active turn in FIFO order without polluting timeline until started', async () => {
  const f = createFixture();
  try {
    await f.workspace.enqueue(f.task.id, 'Initial turn', 'req-1', false);
    await flushTurns();
    assert.equal(f.store.task(f.task.id).turnId, 'turn-1');
    assert.equal(f.store.items(f.task.id).length, 1);

    const q1 = await f.workspace.enqueue(f.task.id, 'Follow-up A', 'req-2', false, { dispatch: 'queue' });
    const q2 = await f.workspace.enqueue(f.task.id, 'Follow-up B', 'req-3', false, { dispatch: 'queue' });
    const q3 = await f.workspace.enqueue(f.task.id, 'Follow-up C', 'req-4', false, { dispatch: 'queue' });

    assert.equal(q1.queuedOnly, true);
    assert.equal(q2.queuedOnly, true);
    assert.equal(q3.queuedOnly, true);
    assert.equal(f.store.items(f.task.id).length, 1, 'queued runs do not enter timeline until started');

    const queued = f.workspace.snapshot().tasks.find(t => t.id === f.task.id)?.queuedRuns ?? [];
    assert.deepEqual(queued.map(r => r.text), ['Follow-up A', 'Follow-up B', 'Follow-up C']);
    assert.equal(queued.every(r => r.editable), true);

    await f.completeTurn('turn-1', 'completed');
    await flushTurns();
    assert.equal(f.store.task(f.task.id).turnId, 'turn-2');
    assert.deepEqual(f.store.items(f.task.id).map(i => i.text), ['Initial turn', 'Follow-up A']);
    assert.deepEqual(
      f.workspace.snapshot().tasks.find(t => t.id === f.task.id)?.queuedRuns?.map(r => r.text),
      ['Follow-up B', 'Follow-up C'],
    );

    await f.completeTurn('turn-2', 'completed');
    await flushTurns();
    assert.equal(f.store.task(f.task.id).turnId, 'turn-3');
    assert.deepEqual(f.store.items(f.task.id).map(i => i.text), ['Initial turn', 'Follow-up A', 'Follow-up B']);
    assert.deepEqual(
      f.workspace.snapshot().tasks.find(t => t.id === f.task.id)?.queuedRuns?.map(r => r.text),
      ['Follow-up C'],
    );
  } finally {
    f.close();
  }
});

test('SQLite persists reordered queueOrder across Store/Workspace reopen', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-queue-persist-'));
  const dbFile = path.join(dir, 'state.sqlite');
  try {
    const f1 = createFixture({ dbFile });
    await f1.workspace.enqueue(f1.task.id, 'Active turn', 'req-1', false);
    await flushTurns();
    const a = await f1.workspace.enqueue(f1.task.id, 'Alpha', 'req-a', false);
    const b = await f1.workspace.enqueue(f1.task.id, 'Beta', 'req-b', false);
    const c = await f1.workspace.enqueue(f1.task.id, 'Gamma', 'req-c', false);
    f1.workspace.reorderQueuedRun(f1.task.id, c.id, { beforeRunId: a.id });
    f1.close();

    // Reopen fresh Store + Workspace from disk
    const f2 = createFixture({ dbFile });
    try {
      f2.store.recover();
      const snap = f2.workspace.snapshot().tasks.find(t => t.id === f2.task.id);
      assert.deepEqual(snap?.queuedRuns?.map(r => r.id), [c.id, a.id, b.id]);
      assert.deepEqual(snap?.queuedRuns?.map(r => r.text), ['Gamma', 'Alpha', 'Beta']);
    } finally {
      f2.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('editQueuedRun preserves skills and attachments and allows empty text when either exists', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-queue-skill-'));
  const skillDir = path.join(dir, '.papilot', 'skills', 'polish');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: Polish\ndescription: Polish prose\n---\nPolish the selected prose cleanly.');
  const f = createFixture({ projectPath: dir });
  try {
    await f.workspace.enqueue(f.task.id, 'Active turn', 'req-1', false);
    await flushTurns();
    const uploaded = await f.workspace.attachments.upload(f.task.projectId, 'notes.txt', Buffer.from('reference notes'));
    const q = await f.workspace.enqueue(f.task.id, 'Initial skill note', 'req-skill', false, {
      skill: { id: 'polish', name: 'Polish', description: 'Polish prose', hint: '', source: 'paper', order: 0, body: 'Polish the selected prose cleanly.' },
      attachments: [uploaded.id],
    });
    assert.equal(f.workspace.snapshot().tasks.find(t => t.id === f.task.id)?.queuedRuns?.[0]?.editable, true);

    // Edit text to empty string — allowed because skill + attachment remain!
    const cleared = f.workspace.editQueuedRun(f.task.id, q.id, '   ');
    assert.equal(cleared.displayText, '');
    assert.match(cleared.prompt, /Polish the selected prose cleanly/);
    assert.match(cleared.prompt, /notes\.txt/);

    // Edit text to new text — keeps skill + attachment!
    const updated = f.workspace.editQueuedRun(f.task.id, q.id, 'Focus on section 2.');
    assert.equal(updated.displayText, 'Focus on section 2.');
    assert.match(updated.prompt, /Polish the selected prose cleanly/);
    assert.match(updated.prompt, /Focus on section 2\./);
    assert.match(updated.prompt, /notes\.txt/);
  } finally {
    f.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deleteQueuedRun and interrupt release exclusive annotations and attachments without touching shared ones', async () => {
  const f = createFixture();
  try {
    const sharedNote: Annotation = {
      id: 'note-shared', projectId: f.task.projectId, key: 'k1', page: 0, rect: [0, 0, 1, 1],
      quote: 'Shared quote', comment: 'Shared comment', source: null, createdAt: 1,
    };
    const exclusiveNote1: Annotation = {
      id: 'note-ex-1', projectId: f.task.projectId, key: 'k1', page: 0, rect: [0, 0, 1, 1],
      quote: 'Exclusive 1', comment: 'Only in q1', source: null, createdAt: 2,
    };
    const exclusiveNote2: Annotation = {
      id: 'note-ex-2', projectId: f.task.projectId, key: 'k1', page: 0, rect: [0, 0, 1, 1],
      quote: 'Exclusive 2', comment: 'Only in q2', source: null, createdAt: 3,
    };
    f.store.saveAnnotation(sharedNote);
    f.store.saveAnnotation(exclusiveNote1);
    f.store.saveAnnotation(exclusiveNote2);

    await f.workspace.enqueue(f.task.id, 'Active turn', 'req-1', false, { notes: [sharedNote] });
    await flushTurns();

    const file1 = await f.workspace.attachments.upload(f.task.projectId, 'ex1.txt', Buffer.from('one'));
    const file2 = await f.workspace.attachments.upload(f.task.projectId, 'ex2.txt', Buffer.from('two'));
    const file1Path = f.workspace.attachments.path(file1);
    const file2Path = f.workspace.attachments.path(file2);

    const q1 = await f.workspace.enqueue(f.task.id, 'With ex1', 'req-q1', false, { notes: [exclusiveNote1], attachments: [file1.id] });
    await f.workspace.enqueue(f.task.id, 'With ex2', 'req-q2', false, { notes: [exclusiveNote2], attachments: [file2.id] });

    assert.equal(f.store.findAnnotation(f.task.projectId, exclusiveNote1.id)?.taskId, f.task.id);
    assert.equal(fs.existsSync(file1Path), true);

    // Deleting q1 releases exclusiveNote1 and removes file1, leaving sharedNote & exclusiveNote2 intact
    f.workspace.deleteQueuedRun(f.task.id, q1.id);
    assert.equal(f.store.findAnnotation(f.task.projectId, exclusiveNote1.id)?.taskId, undefined);
    assert.equal(fs.existsSync(file1Path), false);
    assert.equal(f.store.findAnnotation(f.task.projectId, sharedNote.id)?.taskId, f.task.id);
    assert.equal(f.store.findAnnotation(f.task.projectId, exclusiveNote2.id)?.taskId, f.task.id);

    // Pausing via interrupt() cancels q2 and releases exclusiveNote2 + file2 while keeping sharedNote claimed
    await f.workspace.interrupt(f.task.id);
    assert.equal(f.store.findAnnotation(f.task.projectId, exclusiveNote2.id)?.taskId, undefined);
    assert.equal(fs.existsSync(file2Path), false);
    assert.equal(f.store.findAnnotation(f.task.projectId, sharedNote.id)?.taskId, f.task.id);
  } finally {
    f.close();
  }
});

test('steer before turnId arrives and steer when turn/interrupt throws both succeed and drain', async () => {
  // Part 1: steer before turn/start resolves (no turnId yet -> sets this.steering)
  const f1 = createFixture();
  try {
    const startGate = deferred<{ turn: { id: string } }>();
    let turnCount = 0;
    f1.codex.customHandler = async (method) => {
      if (method === 'turn/start') {
        turnCount++;
        if (turnCount === 1) return startGate.promise;
        return { turn: { id: `turn-${turnCount}` } };
      }
      if (method === 'turn/interrupt') return { ok: true };
      return { thread: { id: 'thread-1' } };
    };
    await f1.workspace.enqueue(f1.task.id, 'Slow start turn', 'req-1', false);
    await tick(); await tick();
    assert.equal(f1.store.task(f1.task.id).turnId, null);

    // Steer while turn 1 has no turnId yet
    await f1.workspace.enqueue(f1.task.id, 'Pre-turnId steer', 'req-steer', false, { dispatch: 'steer' });
    assert.equal(f1.codex.calls.filter(c => c.method === 'turn/interrupt').length, 0);

    // Once turn/start resolves, startRun immediately issues turn/interrupt on turn-1
    startGate.resolve({ turn: { id: 'turn-1' } });
    await flushTurns();
    const interrupts = f1.codex.calls.filter(c => c.method === 'turn/interrupt');
    assert.equal(interrupts.length, 1);
    assert.equal(interrupts[0]!.params.turnId, 'turn-1');

    await f1.completeTurn('turn-1', 'interrupted');
    await flushTurns();
    assert.equal(f1.store.task(f1.task.id).turnId, 'turn-2');
    const starts = f1.codex.calls.filter(c => c.method === 'turn/start');
    assert.match(starts[1]!.params.input[0].text, /Pre-turnId steer/);
  } finally {
    f1.close();
  }

  // Part 2: steer when turn/interrupt rejects (benign turn-already-ended race) must NOT fail enqueue or block drain
  const f2 = createFixture();
  try {
    f2.codex.customHandler = async (method) => {
      if (method === 'turn/start') return { turn: { id: `turn-${++f2.codex.turnSeq}` } };
      if (method === 'turn/interrupt') throw new Error('Turn already completed');
      return { thread: { id: 'thread-1' } };
    };
    await f2.workspace.enqueue(f2.task.id, 'First turn', 'req-1', false);
    await flushTurns();
    const steered = await f2.workspace.enqueue(f2.task.id, 'Race steer', 'req-steer', false, { dispatch: 'steer' });
    assert.equal(steered.status, 'queued');

    // Completing turn-1 drains the steered run seamlessly
    await f2.completeTurn('turn-1', 'completed');
    await flushTurns();
    assert.equal(f2.store.task(f2.task.id).turnId, 'turn-2');
    const starts = f2.codex.calls.filter(c => c.method === 'turn/start');
    assert.match(starts[1]!.params.input[0].text, /Race steer/);
  } finally {
    f2.close();
  }
});

test('deleting a feedback-carrying queued run preserves feedbackCursor and keeps comments undelivered', async () => {
  const feedbackItems = [{ id: 5, kind: 'comment', body: 'Fix theorem proof' }];
  const f = createFixture({
    reviewHandler: async (_method, route) => {
      if (route.includes('/feedback')) {
        const after = Number(new URL(route, 'http://unused').searchParams.get('after'));
        const remaining = feedbackItems.filter(item => item.id > after);
        return { cursor: remaining.at(-1)?.id ?? after, feedback: remaining };
      }
      if (route.includes('/jobs/')) return { status: 'done', outcome: 'unchanged' };
      if (route.endsWith('/publish')) return { job: 'job-1' };
      return reviewSummary;
    },
  });
  try {
    await f.workspace.enqueue(f.task.id, 'Active turn', 'req-1', false);
    await flushTurns();

    // Queue run 1 captures feedback up to cursor 5
    const q1 = await f.workspace.enqueue(f.task.id, 'Address review', 'req-q1', true);
    assert.equal(q1.feedbackCursor, 5);
    // Queue run 2 arrives while no new feedback exists -> feedbackCursor must be undefined!
    const q2 = await f.workspace.enqueue(f.task.id, 'Plain follow-up', 'req-q2', true);
    assert.equal(q2.feedbackCursor, undefined);

    // Delete q1, then let q2 run -> task.feedbackCursor must remain 0 so comment #5 is NOT lost!
    f.workspace.deleteQueuedRun(f.task.id, q1.id);
    await f.completeTurn('turn-1', 'completed');
    await flushTurns();
    assert.equal(f.store.task(f.task.id).feedbackCursor, 0);
    await f.workspace.refresh(f.task.id);
    assert.equal(f.store.task(f.task.id).review?.unsent, 1);
  } finally {
    f.close();
  }
});

test('failed or interrupted task holds remaining queued runs instead of cascading, and promoteQueuedRun resumes explicitly', async () => {
  const f = createFixture();
  try {
    await f.workspace.enqueue(f.task.id, 'Initial turn', 'req-1', false);
    await flushTurns();
    const q1 = await f.workspace.enqueue(f.task.id, 'Queued after failure', 'req-q1', false);
    const q2 = await f.workspace.enqueue(f.task.id, 'Queued second', 'req-q2', false);

    // Turn 1 fails -> task stays failed, q1 does NOT auto-drain and erase the error!
    await f.completeTurn('turn-1', 'failed', { message: 'Model authentication failed.' });
    await flushTurns();
    assert.equal(f.store.task(f.task.id).status, 'failed');
    assert.equal(f.store.task(f.task.id).error, 'Model authentication failed.');
    assert.deepEqual(
      f.workspace.snapshot().tasks.find(t => t.id === f.task.id)?.queuedRuns?.map(r => r.id),
      [q1.id, q2.id],
    );
    assert.equal(f.codex.calls.filter(c => c.method === 'turn/start').length, 1);

    // Explicitly clicking "Send now" (promoteQueuedRun) on q2 resumes and runs q2!
    await f.workspace.promoteQueuedRun(f.task.id, q2.id);
    await flushTurns();
    assert.equal(f.store.task(f.task.id).status, 'running');
    assert.equal(f.store.task(f.task.id).turnId, 'turn-2');
    const starts = f.codex.calls.filter(c => c.method === 'turn/start');
    assert.match(starts[1]!.params.input[0].text, /Queued second/);
    assert.deepEqual(
      f.workspace.snapshot().tasks.find(t => t.id === f.task.id)?.queuedRuns?.map(r => r.id),
      [q1.id],
    );
  } finally {
    f.close();
  }
});

test('queue REST endpoints return 404/409 appropriately and validate PATCH payloads', async () => {
  const f = createFixture();
  const manuscripts = Object.assign(new EventEmitter(), {
    busyForUpdate: false,
    previewModeValue: () => 'standard',
    document: async () => 'main.tex',
    state: async () => ({ build: { key: '' }, annotations: [] }),
    refresh: async () => {},
  }) as unknown as Manuscripts;
  const app = await buildApp({
    listener: { kind: 'local', port: 4100, publicOrigin: 'http://127.0.0.1:4100', owner: 'local' },
    store: f.store,
    workspace: f.workspace,
    manuscripts,
    csrf: 'test-csrf',
    serialGit: gitQueue(),
    dist: null,
    version: '0.0.0-test',
  });
  const headers = { 'x-papilot-token': 'test-csrf', host: '127.0.0.1:4100', origin: 'http://127.0.0.1:4100' };
  const inject = (opts: { method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; url: string; payload?: Record<string, unknown> }) =>
    app.inject({ method: opts.method, url: opts.url, ...(opts.payload !== undefined ? { payload: opts.payload } : {}), headers, remoteAddress: '127.0.0.1' });
  try {
    const activeRun = await f.workspace.enqueue(f.task.id, 'Active turn', 'req-active', false);
    await flushTurns();

    // 404 for unknown task & unknown runId
    const missingTask = await inject({ method: 'DELETE', url: '/api/tasks/no-such-task/queue/no-such-run' });
    assert.equal(missingTask.statusCode, 404);
    const missingRun = await inject({ method: 'PATCH', url: `/api/tasks/${f.task.id}/queue/no-such-run`, payload: { text: 'Hi' } });
    assert.equal(missingRun.statusCode, 404);

    // 409 Conflict when trying to edit/delete/promote an already-running run
    const editRunning = await inject({ method: 'PATCH', url: `/api/tasks/${f.task.id}/queue/${activeRun.id}`, payload: { text: 'Too late' } });
    assert.equal(editRunning.statusCode, 409);
    const deleteRunning = await inject({ method: 'DELETE', url: `/api/tasks/${f.task.id}/queue/${activeRun.id}` });
    assert.equal(deleteRunning.statusCode, 409);

    // Queue two items
    const r1 = await inject({
      method: 'POST',
      url: `/api/tasks/${f.task.id}/messages`,
      payload: { text: 'HTTP queued 1', requestKey: 'http-1', dispatch: 'queue' },
    });
    assert.equal(r1.statusCode, 200);
    const run1 = r1.json();

    const r2 = await inject({
      method: 'POST',
      url: `/api/tasks/${f.task.id}/messages`,
      payload: { text: 'HTTP queued 2', requestKey: 'http-2', dispatch: 'queue' },
    });
    assert.equal(r2.statusCode, 200);
    const run2 = r2.json();

    // Reject missing or non-string text on PATCH
    const badPatch = await inject({ method: 'PATCH', url: `/api/tasks/${f.task.id}/queue/${run1.id}`, payload: { text: 123 } });
    assert.equal(badPatch.statusCode, 400);
    const missingTextPatch = await inject({ method: 'PATCH', url: `/api/tasks/${f.task.id}/queue/${run1.id}`, payload: {} });
    assert.equal(missingTextPatch.statusCode, 400);

    // Valid PATCH, reorder, DELETE, GET /api/state, POST promote
    const editRes = await inject({ method: 'PATCH', url: `/api/tasks/${f.task.id}/queue/${run1.id}`, payload: { text: 'HTTP queued 1 updated' } });
    assert.equal(editRes.statusCode, 200);
    assert.equal(editRes.json().run.displayText, 'HTTP queued 1 updated');

    const reorderRes = await inject({ method: 'POST', url: `/api/tasks/${f.task.id}/queue/${run2.id}/reorder`, payload: { direction: 'up' } });
    assert.equal(reorderRes.statusCode, 200);
    assert.deepEqual(reorderRes.json().queuedRuns.map((r: any) => r.id), [run2.id, run1.id]);

    const delRes = await inject({ method: 'DELETE', url: `/api/tasks/${f.task.id}/queue/${run1.id}` });
    assert.equal(delRes.statusCode, 200);

    const stateRes = await inject({ method: 'GET', url: '/api/state' });
    assert.equal(stateRes.statusCode, 200);
    assert.deepEqual(stateRes.json().tasks.find((t: Task) => t.id === f.task.id).queuedRuns.map((r: any) => r.id), [run2.id]);

    const promoteRes = await inject({ method: 'POST', url: `/api/tasks/${f.task.id}/queue/${run2.id}/promote`, payload: {} });
    assert.equal(promoteRes.statusCode, 200);
    assert.equal(f.codex.calls.filter(c => c.method === 'turn/interrupt').length, 1);
  } finally {
    await app.close();
    f.close();
  }
});

test('deleting or reordering feedback-bearing queued runs preserves all feedback, and parallel enqueues do not duplicate it', async () => {
  const feedbackItems = [{ id: 5, kind: 'comment', body: 'Fix theorem proof' }];
  let feedbackDelay = 0;
  const f = createFixture({
    reviewHandler: async (_method, route) => {
      if (route.includes('/feedback')) {
        if (feedbackDelay > 0) await new Promise(resolve => setTimeout(resolve, feedbackDelay));
        const after = Number(new URL(route, 'http://unused').searchParams.get('after'));
        const remaining = feedbackItems.filter(item => item.id > after);
        return { cursor: remaining.at(-1)?.id ?? after, feedback: remaining };
      }
      if (route.includes('/jobs/')) return { status: 'done', outcome: 'unchanged' };
      if (route.endsWith('/publish')) return { job: 'job-1' };
      return reviewSummary;
    },
  });
  try {
    await f.workspace.enqueue(f.task.id, 'Active turn', 'req-1', false);
    await flushTurns();

    // Case 1: Queue A with comment 5, then comment 6 arrives, queue B with comment 6, delete A -> B must deliver BOTH 5 & 6!
    const qA = await f.workspace.enqueue(f.task.id, 'Handle comment 5', 'req-a', true);
    assert.equal(qA.feedbackCursor, 5);
    feedbackItems.push({ id: 6, kind: 'comment', body: 'Tighten appendix table' });
    const qB = await f.workspace.enqueue(f.task.id, 'Handle comment 6', 'req-b', true);
    assert.equal(qB.feedbackCursor, 6);

    f.workspace.deleteQueuedRun(f.task.id, qA.id);
    await f.completeTurn('turn-1', 'completed');
    await flushTurns();

    const starts = f.codex.calls.filter(c => c.method === 'turn/start');
    assert.equal(starts.length, 2);
    const secondPrompt = starts[1]!.params.input[0].text as string;
    assert.match(secondPrompt, /Fix theorem proof/);
    assert.match(secondPrompt, /Tighten appendix table/);
    assert.equal(f.store.task(f.task.id).feedbackCursor, 6);

    // Case 2: Reorder B2 ahead of A2 -> B2 delivers both 7 & 8; A2 does not duplicate 7.
    feedbackItems.push({ id: 7, kind: 'comment', body: 'Clarify Lemma 2' });
    const qA2 = await f.workspace.enqueue(f.task.id, 'Follow-up A2', 'req-a2', true);
    feedbackItems.push({ id: 8, kind: 'comment', body: 'Check notation' });
    const qB2 = await f.workspace.enqueue(f.task.id, 'Follow-up B2', 'req-b2', true);
    f.workspace.reorderQueuedRun(f.task.id, qB2.id, { direction: 'up' });

    await f.completeTurn('turn-2', 'completed');
    await flushTurns();
    const startsAfterB2 = f.codex.calls.filter(c => c.method === 'turn/start');
    assert.equal(startsAfterB2.length, 3);
    const b2Prompt = startsAfterB2[2]!.params.input[0].text as string;
    assert.match(b2Prompt, /Clarify Lemma 2/);
    assert.match(b2Prompt, /Check notation/);
    assert.equal(f.store.task(f.task.id).feedbackCursor, 8);

    await f.completeTurn('turn-3', 'completed');
    await flushTurns();
    const startsAfterA2 = f.codex.calls.filter(c => c.method === 'turn/start');
    assert.equal(startsAfterA2.length, 4);
    const a2Prompt = startsAfterA2[3]!.params.input[0].text as string;
    assert.doesNotMatch(a2Prompt, /Clarify Lemma 2/);

    // Case 3: Parallel enqueues with delayed feedback must serialize and capture comment 9 only once.
    feedbackItems.push({ id: 9, kind: 'comment', body: 'Parallel note 9' });
    feedbackDelay = 20;
    const [p1, p2] = await Promise.all([
      f.workspace.enqueue(f.task.id, 'Parallel 1', 'req-p1', true),
      f.workspace.enqueue(f.task.id, 'Parallel 2', 'req-p2', true),
    ]);
    feedbackDelay = 0;
    const cursors = [p1.feedbackCursor, p2.feedbackCursor].filter(v => v !== undefined);
    assert.deepEqual(cursors, [9]);
    assert.equal(Number(p1.prompt.includes('Parallel note 9')) + Number(p2.prompt.includes('Parallel note 9')), 1);
  } finally {
    f.close();
  }
});

test('steer binds to originating turn attempt and clears if withdrawn before turn/start resolves', async () => {
  // Part 1: Steer submitted during turn 1 with delayed feedback must NOT interrupt turn 2 if turn 1 completes first.
  const feedbackGate = deferred<{ cursor: number; feedback: unknown[] }>();
  let gatedOnce = false;
  const f1 = createFixture({
    reviewHandler: async (_method, route) => {
      if (route.includes('/feedback')) {
        if (!gatedOnce) {
          gatedOnce = true;
          return feedbackGate.promise;
        }
        return { cursor: 0, feedback: [] };
      }
      if (route.includes('/jobs/')) return { status: 'done', outcome: 'unchanged' };
      if (route.endsWith('/publish')) return { job: 'job-1' };
      return reviewSummary;
    },
  });
  try {
    await f1.workspace.enqueue(f1.task.id, 'Turn 1', 'req-1', false);
    await flushTurns();
    await f1.workspace.enqueue(f1.task.id, 'Turn 2 queued', 'req-2', false);

    // Start steer during turn 1 (blocked on feedback)
    const steerPromise = f1.workspace.enqueue(f1.task.id, 'Late steer for turn 1', 'req-steer', true, { dispatch: 'steer' });
    await tick();

    // Turn 1 finishes and Turn 2 starts before steer's feedback resolves
    await f1.completeTurn('turn-1', 'completed');
    await flushTurns();
    assert.equal(f1.store.task(f1.task.id).turnId, 'turn-2');

    feedbackGate.resolve({ cursor: 0, feedback: [] });
    await steerPromise;
    await flushTurns();
    assert.equal(f1.codex.calls.filter(c => c.method === 'turn/interrupt').length, 0, 'stale steer must not interrupt turn 2');
  } finally {
    f1.close();
  }

  // Part 2: Steer submitted before turn/start acks and deleted before ack must NOT interrupt turn 1.
  const f2 = createFixture();
  try {
    const startGate = deferred<{ turn: { id: string } }>();
    f2.codex.customHandler = async (method) => {
      if (method === 'turn/start') return startGate.promise;
      if (method === 'turn/interrupt') return { ok: true };
      return { thread: { id: 'thread-1' } };
    };
    await f2.workspace.enqueue(f2.task.id, 'Turn 1 slow ack', 'req-1', false);
    await tick(); await tick();
    const steerRun = await f2.workspace.enqueue(f2.task.id, 'Withdrawn steer', 'req-steer', false, { dispatch: 'steer' });
    f2.workspace.deleteQueuedRun(f2.task.id, steerRun.id);

    startGate.resolve({ turn: { id: 'turn-1' } });
    await flushTurns();
    assert.equal(f2.codex.calls.filter(c => c.method === 'turn/interrupt').length, 0, 'withdrawn steer must not interrupt turn 1');
  } finally {
    f2.close();
  }
});

test('failed interrupt preserves queued runs, annotations, and attachments while task continues running', async () => {
  const f = createFixture();
  try {
    f.codex.customHandler = async (method) => {
      if (method === 'turn/start') return { turn: { id: `turn-${++f.codex.turnSeq}` } };
      if (method === 'turn/interrupt') throw new Error('Agent refused interrupt');
      return { thread: { id: 'thread-1' } };
    };
    const note: Annotation = {
      id: 'note-keep', projectId: f.task.projectId, key: 'k1', page: 0, rect: [0, 0, 1, 1],
      quote: 'Keep me', comment: 'Must survive failed pause', source: null, createdAt: 1,
    };
    f.store.saveAnnotation(note);
    await f.workspace.enqueue(f.task.id, 'Active turn', 'req-1', false);
    await flushTurns();

    const file = await f.workspace.attachments.upload(f.task.projectId, 'keep.txt', Buffer.from('precious'));
    const filePath = f.workspace.attachments.path(file);
    const q1 = await f.workspace.enqueue(f.task.id, 'Queued work', 'req-q1', false, { notes: [note], attachments: [file.id] });

    await assert.rejects(f.workspace.interrupt(f.task.id), /Agent refused interrupt/);
    assert.equal(f.store.task(f.task.id).status, 'running');
    assert.deepEqual(
      f.workspace.snapshot().tasks.find(t => t.id === f.task.id)?.queuedRuns?.map(r => r.id),
      [q1.id],
    );
    assert.equal(f.store.findAnnotation(f.task.projectId, note.id)?.taskId, f.task.id);
    assert.equal(fs.existsSync(filePath), true);
  } finally {
    f.close();
  }
});

test('steer preserves pinned initial run ahead of follow-ups, and deleting pinned initial run is rejected', async () => {
  const f = createFixture();
  try {
    f.codex.ready = false;
    const initial = await f.workspace.enqueue(f.task.id, 'Initial task prompt', 'req-init', false);
    assert.equal(initial.queuedOnly, undefined);
    const steer = await f.workspace.enqueue(f.task.id, 'Steer follow-up', 'req-steer', false, { dispatch: 'steer' });
    assert.equal(steer.queuedOnly, true);

    assert.throws(() => f.workspace.deleteQueuedRun(f.task.id, initial.id), (err: any) => err?.statusCode === 409);

    f.codex.ready = true;
    (f.workspace as any).schedule();
    await flushTurns();
    const starts = f.codex.calls.filter(c => c.method === 'turn/start');
    assert.equal(starts.length, 1);
    assert.match(starts[0]!.params.input[0].text, /Initial task prompt/);

    await f.completeTurn('turn-1', 'completed');
    await flushTurns();
    const starts2 = f.codex.calls.filter(c => c.method === 'turn/start');
    assert.equal(starts2.length, 2);
    assert.match(starts2[1]!.params.input[0].text, /Steer follow-up/);
  } finally {
    f.close();
  }
});

test('unexpected interruption holds queued runs, retry works after reorder, handoff preserves execution order, and cancelled annotations release cleanly', async () => {
  // 1. Unexpected interruption without steer holds queue instead of auto-draining.
  const f1 = createFixture();
  try {
    await f1.workspace.enqueue(f1.task.id, 'Active turn', 'req-1', false);
    await flushTurns();
    const q1 = await f1.workspace.enqueue(f1.task.id, 'Hold me', 'req-q1', false);

    await f1.completeTurn('turn-1', 'interrupted');
    await flushTurns();
    assert.equal(f1.store.task(f1.task.id).status, 'interrupted');
    assert.equal(f1.codex.calls.filter(c => c.method === 'turn/start').length, 1);
    assert.deepEqual(f1.workspace.snapshot().tasks.find(t => t.id === f1.task.id)?.queuedRuns?.map(r => r.id), [q1.id]);
  } finally {
    f1.close();
  }

  // 2. Retry works when earlier-created run A fails after later-created run B succeeded (post-reorder).
  const f2 = createFixture();
  try {
    await f2.workspace.enqueue(f2.task.id, 'Initial', 'req-1', false);
    await flushTurns();
    const qA = await f2.workspace.enqueue(f2.task.id, 'Run A', 'req-a', false);
    const qB = await f2.workspace.enqueue(f2.task.id, 'Run B', 'req-b', false);
    f2.workspace.reorderQueuedRun(f2.task.id, qB.id, { direction: 'up' });

    await f2.completeTurn('turn-1', 'completed');
    await flushTurns();
    // B runs as turn-2 and completes with reply
    f2.store.saveItem({ id: `${f2.task.id}:turn-2:msg`, taskId: f2.task.id, type: 'assistant', text: 'Reply for B', createdAt: Date.now() });
    await f2.completeTurn('turn-2', 'completed');
    await flushTurns();
    // A runs as turn-3 and fails
    await f2.completeTurn('turn-3', 'failed', { message: 'Run A failed' });
    await flushTurns();

    assert.equal(f2.store.task(f2.task.id).failedRunId, qA.id);
    assert.equal(f2.workspace.snapshot().tasks.find(t => t.id === f2.task.id)?.canRetry, true);
    f2.workspace.runtime.connected = true;
    await f2.workspace.retryTurn(f2.task.id);
    await flushTurns();
    const starts = f2.codex.calls.filter(c => c.method === 'turn/start');
    assert.equal(starts.length, 4);
    assert.match(starts[3]!.params.input[0].text, /Run A/);

    // Complete retried A with reply, then check handoffPrompt execution order: Initial -> B -> A
    f2.store.saveItem({ id: `${f2.task.id}:turn-4:msg`, taskId: f2.task.id, type: 'assistant', text: 'Reply for A', createdAt: Date.now() });
    await f2.completeTurn('turn-4', 'completed');
    await flushTurns();
    const handoff = (f2.workspace as any).handoffPrompt(f2.store.task(f2.task.id), { id: 'next' }) as string;
    const idxB = handoff.indexOf('Run B');
    const idxReplyB = handoff.indexOf('Reply for B');
    const idxA = handoff.indexOf('Run A');
    const idxReplyA = handoff.indexOf('Reply for A');
    assert.ok(idxB >= 0 && idxReplyB > idxB && idxA > idxReplyB && idxReplyA > idxA, `Handoff must follow execution order B -> Reply B -> A -> Reply A:\n${handoff}`);
  } finally {
    f2.close();
  }

  // 3. Cancelled never-started run does not keep an annotation claimed after requeue + delete.
  const f3 = createFixture();
  try {
    const note: Annotation = {
      id: 'note-requeue', projectId: f3.task.projectId, key: 'k1', page: 0, rect: [0, 0, 1, 1],
      quote: 'Requeue me', comment: 'Check ownership', source: null, createdAt: 1,
    };
    f3.store.saveAnnotation(note);
    await f3.workspace.enqueue(f3.task.id, 'Active turn', 'req-1', false);
    await flushTurns();

    await f3.workspace.enqueue(f3.task.id, 'First queue', 'req-q1', false, { notes: [note] });
    await f3.workspace.interrupt(f3.task.id);
    assert.equal(f3.store.findAnnotation(f3.task.projectId, note.id)?.taskId, undefined);
    await f3.completeTurn('turn-1', 'interrupted');
    await flushTurns();

    await f3.workspace.enqueue(f3.task.id, 'Second active', 'req-2', false);
    await flushTurns();
    const q2 = await f3.workspace.enqueue(f3.task.id, 'Second queue', 'req-q2', false, { notes: [note] });
    assert.equal(f3.store.findAnnotation(f3.task.projectId, note.id)?.taskId, f3.task.id);
    f3.workspace.deleteQueuedRun(f3.task.id, q2.id);
    assert.equal(f3.store.findAnnotation(f3.task.projectId, note.id)?.taskId, undefined, 'cancelled never-started run must not keep annotation claimed');
  } finally {
    f3.close();
  }
});

test('ChatGPT Pro manual turns preserve reply + feedback, reconcile deleted queued feedback, and retry preserves delivered feedback', async () => {
  const feedbackItems = [{ id: 5, kind: 'comment', body: 'Fix Eq. 3' }];
  const f = createFixture({
    reviewHandler: async (_method, route) => {
      if (route.includes('/feedback')) {
        const after = Number(new URL(route, 'http://unused').searchParams.get('after'));
        const remaining = feedbackItems.filter(item => item.id > after);
        return { cursor: remaining.at(-1)?.id ?? after, feedback: remaining };
      }
      if (route.includes('/jobs/')) return { status: 'done', outcome: 'unchanged' };
      if (route.endsWith('/publish')) return { job: 'job-1' };
      return reviewSummary;
    },
  });
  try {
    // 1. Retrying an acknowledged failed turn preserves its original delivered feedback, even when a follow-up is held in the queue.
    f.workspace.runtime.connected = true;
    await f.workspace.enqueue(f.task.id, 'Fix with feedback', 'req-retry-fb', true);
    await flushTurns();
    assert.equal(f.store.task(f.task.id).feedbackCursor, 5);
    const heldFollowUp = await f.workspace.enqueue(f.task.id, 'Held follow-up', 'req-held', false);
    await f.completeTurn('turn-1', 'failed', { message: 'Transient error' });
    await flushTurns();
    assert.equal(f.workspace.snapshot().tasks.find(t => t.id === f.task.id)?.canRetry, true);
    await f.workspace.retryTurn(f.task.id);
    await flushTurns();
    const starts = f.codex.calls.filter(c => c.method === 'turn/start');
    assert.equal(starts.length, 2);
    assert.match(starts[1]!.params.input[0].text, /Fix Eq\. 3/, 'retry must preserve delivered feedback');
    await f.completeTurn('turn-2', 'completed');
    await flushTurns();
    // Held follow-up drains after retried turn completes!
    const starts3 = f.codex.calls.filter(c => c.method === 'turn/start');
    assert.equal(starts3.length, 3);
    assert.match(starts3[2]!.params.input[0].text, /Held follow-up/);
    assert.equal(heldFollowUp.queuedOnly, true);
    await f.completeTurn('turn-3', 'completed');
    await flushTurns();

    // 2. ChatGPT Pro manual turn: submitManualReply preserves both pasted reply and feedback,
    //    AND queued manual follow-up after delete reconciles skipped feedback!
    f.store.updateTask(f.task.id, { agent: 'chatgpt', status: 'idle' });
    (f.workspace as any).runtimes.chatgpt.connected = true;
    (f.workspace as any).runtimes.chatgpt.authenticated = true;
    (f.workspace as any).agents.chatgpt.ready = true;
    feedbackItems.push({ id: 6, kind: 'comment', body: 'Refine caption 6' });
    await f.workspace.enqueue(f.task.id, 'Manual round 1', 'req-m1', true);
    await flushTurns();
    assert.equal(f.store.task(f.task.id).manualTurn?.status, 'awaiting_reply');
    assert.equal(f.store.task(f.task.id).feedbackCursor, 6);

    f.workspace.submitManualReply(f.task.id, 'PASTE_CHATGPT_PRO_PLAN_XYZ', 'manual-reply-1');
    await flushTurns();
    const execStarts = f.codex.calls.filter(c => c.method === 'turn/start');
    const execPrompt = execStarts[3]!.params.input[0].text as string;
    assert.match(execPrompt, /PASTE_CHATGPT_PRO_PLAN_XYZ/, 'executor must receive pasted ChatGPT Pro reply');
    assert.match(execPrompt, /Refine caption 6/, 'executor must preserve delivered feedback');

    // While implementing, queue mA (comment 7) and mB (comment 8), delete mA -> mB must reconcile both 7 & 8!
    feedbackItems.push({ id: 7, kind: 'comment', body: 'Manual note 7' });
    const mA = await f.workspace.enqueue(f.task.id, 'Manual A', 'req-mA', true);
    feedbackItems.push({ id: 8, kind: 'comment', body: 'Manual note 8' });
    const mB = await f.workspace.enqueue(f.task.id, 'Manual B', 'req-mB', true);
    f.workspace.deleteQueuedRun(f.task.id, mA.id);

    await f.completeTurn('turn-4', 'completed');
    await flushTurns();
    assert.equal(f.store.task(f.task.id).manualTurn?.status, 'awaiting_reply');
    assert.equal(f.store.task(f.task.id).feedbackCursor, 8);
    const savedMB = f.store.findRun(mB.id)!;
    assert.match(savedMB.prompt, /Manual note 7/, 'manual turn must reconcile deleted feedback 7');
    assert.match(savedMB.prompt, /Manual note 8/, 'manual turn must include feedback 8');
  } finally {
    f.close();
  }
});

test('pause blocks waiting lock enqueue, partial feedback overlap is not duplicated, and unacknowledged steer interrupt does not auto-drain', async () => {
  // 1. Pause blocks message B waiting behind message A on the enqueue lock.
  const gateA = deferred<{ cursor: number; feedback: unknown[] }>();
  let calls = 0;
  const f1 = createFixture({
    reviewHandler: async (_method, route) => {
      if (route.includes('/feedback')) {
        calls++;
        if (calls === 1) return gateA.promise;
        return { cursor: 0, feedback: [] };
      }
      if (route.includes('/jobs/')) return { status: 'done', outcome: 'unchanged' };
      if (route.endsWith('/publish')) return { job: 'job-1' };
      return reviewSummary;
    },
  });
  try {
    const pA = f1.workspace.enqueue(f1.task.id, 'Msg A', 'req-pa', true);
    const pB = f1.workspace.enqueue(f1.task.id, 'Msg B waiting on lock', 'req-pb', true);
    await tick();
    await f1.workspace.interrupt(f1.task.id);
    gateA.resolve({ cursor: 0, feedback: [] });
    await assert.rejects(pA, /paused before these instructions were queued/);
    await assert.rejects(pB, /paused before these instructions were queued/);
    assert.equal(f1.store.task(f1.task.id).status, 'interrupted');
    assert.equal(f1.store.queuedRunsForTask(f1.task.id).length, 0);
  } finally {
    f1.close();
  }

  // 2. Partial feedback overlap: delayed ack on A (comment 5), add comment 6, enqueue B -> B must NOT duplicate comment 5.
  const feedbackItems = [{ id: 5, kind: 'comment', body: 'Overlap comment 5' }];
  const startGate = deferred<{ turn: { id: string } }>();
  const f2 = createFixture({
    reviewHandler: async (_method, route) => {
      if (route.includes('/feedback')) {
        const after = Number(new URL(route, 'http://unused').searchParams.get('after'));
        const remaining = feedbackItems.filter(item => item.id > after);
        return { cursor: remaining.at(-1)?.id ?? after, feedback: remaining };
      }
      if (route.includes('/jobs/')) return { status: 'done', outcome: 'unchanged' };
      if (route.endsWith('/publish')) return { job: 'job-1' };
      return reviewSummary;
    },
  });
  try {
    let startCount = 0;
    f2.codex.customHandler = async (method) => {
      if (method === 'turn/start') {
        startCount++;
        if (startCount === 1) return startGate.promise;
        return { turn: { id: `turn-${startCount}` } };
      }
      return { thread: { id: 'thread-1' } };
    };
    await f2.workspace.enqueue(f2.task.id, 'Run A with 5', 'req-ov-a', true);
    await tick(); await tick();
    feedbackItems.push({ id: 6, kind: 'comment', body: 'Overlap comment 6' });
    await f2.workspace.enqueue(f2.task.id, 'Run B with 6', 'req-ov-b', true);
    startGate.resolve({ turn: { id: 'turn-1' } });
    await flushTurns();
    await f2.completeTurn('turn-1', 'completed');
    await flushTurns();
    const starts = f2.codex.calls.filter(c => c.method === 'turn/start');
    assert.equal(starts.length, 2);
    assert.match(starts[0]!.params.input[0].text, /Overlap comment 5/);
    assert.doesNotMatch(starts[1]!.params.input[0].text, /Overlap comment 5/, 'B must not duplicate already-delivered comment 5');
    assert.match(starts[1]!.params.input[0].text, /Overlap comment 6/);
  } finally {
    f2.close();
  }

  // 3. Unacknowledged steer interrupt: interrupted completion arrives while turn/interrupt is pending, then turn/interrupt rejects -> queue stays held!
  const f3 = createFixture();
  try {
    const interruptGate = deferred<unknown>();
    f3.codex.customHandler = async (method) => {
      if (method === 'turn/start') return { turn: { id: `turn-${++f3.codex.turnSeq}` } };
      if (method === 'turn/interrupt') return interruptGate.promise;
      return { thread: { id: 'thread-1' } };
    };
    await f3.workspace.enqueue(f3.task.id, 'Active turn', 'req-1', false);
    await flushTurns();
    const steerPromise = f3.workspace.enqueue(f3.task.id, 'Pending steer', 'req-s', false, { dispatch: 'steer' });
    await tick();
    // Interrupted completion arrives BEFORE turn/interrupt resolves
    await f3.completeTurn('turn-1', 'interrupted');
    await flushTurns();
    assert.equal(f3.codex.calls.filter(c => c.method === 'turn/start').length, 1, 'must not auto-drain before interrupt ack');
    // Now turn/interrupt rejects -> task stays interrupted and does NOT auto-drain!
    interruptGate.reject(new Error('Interrupt refused'));
    await steerPromise;
    await flushTurns();
    assert.equal(f3.store.task(f3.task.id).status, 'interrupted');
    assert.equal(f3.codex.calls.filter(c => c.method === 'turn/start').length, 1);
  } finally {
    f3.close();
  }

  // 4. PDF-note steer with delayed locateShown() must NOT interrupt turn 2 if turn 1 finished first.
  const f4 = createFixture();
  const locateEntered = deferred<void>();
  const locateGate = deferred<null>();
  const validBuildKey = '0123456789abcdef';
  const manuscripts = Object.assign(new EventEmitter(), {
    busyForUpdate: false,
    previewModeValue: () => 'standard',
    document: async () => 'main.tex',
    state: async () => ({ build: { key: validBuildKey }, annotations: [] }),
    compiled: () => ({ pdf: null }),
    locateShown: async () => {
      locateEntered.resolve();
      return locateGate.promise;
    },
    notePage: async () => null,
    refresh: async () => {},
  }) as unknown as Manuscripts;
  const app = await buildApp({
    listener: { kind: 'local', port: 4101, publicOrigin: 'http://127.0.0.1:4101', owner: 'local' },
    store: f4.store,
    workspace: f4.workspace,
    manuscripts,
    csrf: 'test-csrf',
    serialGit: gitQueue(),
    dist: null,
    version: '0.0.0-test',
  });
  try {
    await f4.workspace.enqueue(f4.task.id, 'Turn 1', 'req-t1', false);
    await flushTurns();
    await f4.workspace.enqueue(f4.task.id, 'Turn 2 queued', 'req-t2', false);

    const reqPromise = app.inject({
      method: 'POST',
      url: `/api/tasks/${f4.task.id}/messages`,
      headers: { 'x-papilot-token': 'test-csrf', host: '127.0.0.1:4101', origin: 'http://127.0.0.1:4101' },
      remoteAddress: '127.0.0.1',
      payload: {
        text: 'Steer with PDF note',
        requestKey: 'req-pdf-steer',
        dispatch: 'steer',
        notes: [{ where: 'p. 1', comment: 'Fix fig', paper: { key: validBuildKey, page: 0, rects: [[0, 0, 1, 1]] } }],
      },
    });
    await locateEntered.promise;

    // Turn 1 finishes and Turn 2 starts while locateShown is still pending
    await f4.completeTurn('turn-1', 'completed');
    await flushTurns();
    assert.equal(f4.store.task(f4.task.id).turnId, 'turn-2');

    locateGate.resolve(null);
    const res = await reqPromise;
    assert.equal(res.statusCode, 200);
    await flushTurns();
    assert.equal(f4.codex.calls.filter(c => c.method === 'turn/interrupt').length, 0, 'PDF-note steer originating on turn 1 must not interrupt turn 2');
  } finally {
    await app.close();
    f4.close();
  }
});

test('manual claim prevents delete/reappear, failed reconciliation preserves queued run, in-flight enqueue preserves failure/interrupt hold, and duplicate promote/feedback-only/reconcile behave cleanly', async () => {
  // 1. Claimed manual follow-up rejects delete during reconciliation, and failed reconciliation keeps the message in the queue.
  const feedbackItems = [{ id: 5, kind: 'comment', body: 'Manual note 5' }];
  let reconcileGate: ReturnType<typeof deferred<any>> | null = null;
  let gateRunId: string | null = null;
  let f1StoreRef: Store | null = null;
  const f1 = createFixture({
    reviewHandler: async (_method, route) => {
      if (route.includes('/feedback')) {
        if (reconcileGate && (!gateRunId || f1StoreRef?.findRun(gateRunId)?.status === 'running')) {
          const gate = reconcileGate;
          reconcileGate = null;
          return gate.promise;
        }
        const after = Number(new URL(route, 'http://unused').searchParams.get('after'));
        const remaining = feedbackItems.filter(item => item.id > after);
        return { cursor: remaining.at(-1)?.id ?? after, feedback: remaining };
      }
      if (route.includes('/jobs/')) return { status: 'done', outcome: 'unchanged' };
      if (route.endsWith('/publish')) return { job: 'job-1' };
      return reviewSummary;
    },
  });
  f1StoreRef = f1.store;
  try {
    f1.workspace.runtime.connected = true;
    f1.store.updateTask(f1.task.id, { agent: 'chatgpt', status: 'idle' });
    (f1.workspace as any).runtimes.chatgpt.connected = true;
    (f1.workspace as any).runtimes.chatgpt.authenticated = true;
    (f1.workspace as any).agents.chatgpt.ready = true;

    await f1.workspace.enqueue(f1.task.id, 'Manual turn 1', 'req-m1', false);
    await flushTurns();
    f1.workspace.submitManualReply(f1.task.id, 'Plan 1', 'reply-1');
    await flushTurns();

    // Queue mA (comment 5) and mB (comment 6), delete mA -> mB will need feedback reconciliation when turn-1 completes.
    const mA = await f1.workspace.enqueue(f1.task.id, 'Manual A', 'req-mA', true);
    feedbackItems.push({ id: 6, kind: 'comment', body: 'Manual note 6' });
    const file = await f1.workspace.attachments.upload(f1.task.projectId, 'manual.txt', Buffer.from('keep'));
    const mB = await f1.workspace.enqueue(f1.task.id, 'Manual B', 'req-mB', true, { attachments: [file.id] });
    f1.workspace.deleteQueuedRun(f1.task.id, mA.id);

    // Pause reconciliation mid-flight -> deleteQueuedRun must reject 409, AND steer during reconciliation must not interrupt executor!
    gateRunId = mB.id;
    const firstGate = deferred<any>();
    reconcileGate = firstGate;
    await f1.completeTurn('turn-1', 'completed');
    await tick(); await tick();
    assert.throws(() => f1.workspace.deleteQueuedRun(f1.task.id, mB.id), (err: any) => err?.statusCode === 409);

    // Fail reconciliation -> mB stays recoverable in queued state with attachment intact!
    firstGate.reject(new Error('Review server down'));
    await flushTurns();
    assert.equal(f1.store.task(f1.task.id).status, 'failed');
    assert.deepEqual(f1.workspace.snapshot().tasks.find(t => t.id === f1.task.id)?.queuedRuns?.map(r => r.id), [mB.id]);
    assert.equal(fs.existsSync(f1.workspace.attachments.path(file)), true);

    // Explicit promote retries reconciliation and succeeds cleanly; pre-reply steer during reconciliation does not interrupt executor!
    const secondGate = deferred<any>();
    reconcileGate = secondGate;
    await f1.workspace.promoteQueuedRun(f1.task.id, mB.id);
    await tick(); await tick();
    await f1.workspace.enqueue(f1.task.id, 'Steer while reconciling manual', 'req-m-steer', false, { dispatch: 'steer' });
    secondGate.resolve({ cursor: 6, feedback: feedbackItems });
    await flushTurns();
    assert.equal(f1.store.task(f1.task.id).manualTurn?.status, 'awaiting_reply');

    f1.workspace.submitManualReply(f1.task.id, 'Plan 2', 'reply-2');
    await flushTurns();
    assert.equal(f1.codex.calls.filter(c => c.method === 'turn/interrupt').length, 0, 'pre-reply steer must not interrupt manual executor');
  } finally {
    f1.close();
  }

  // 2. In-flight enqueue originating during an active turn preserves failure hold & Retry when that turn fails before enqueue commits.
  const delayGate = deferred<{ cursor: number; feedback: unknown[] }>();
  let gated = false;
  const f2 = createFixture({
    reviewHandler: async (_method, route) => {
      if (route.includes('/feedback')) {
        if (!gated) { gated = true; return delayGate.promise; }
        return { cursor: 0, feedback: [] };
      }
      if (route.includes('/jobs/')) return { status: 'done', outcome: 'unchanged' };
      if (route.endsWith('/publish')) return { job: 'job-1' };
      return reviewSummary;
    },
  });
  try {
    f2.workspace.runtime.connected = true;
    const t1 = await f2.workspace.enqueue(f2.task.id, 'Turn 1', 'req-1', false);
    await flushTurns();
    const pendingFollowUp = f2.workspace.enqueue(f2.task.id, 'Follow-up in flight', 'req-2', true);
    await tick();
    await f2.completeTurn('turn-1', 'failed', { message: 'Turn 1 boom' });
    await flushTurns();
    delayGate.resolve({ cursor: 0, feedback: [] });
    await pendingFollowUp;
    await flushTurns();
    assert.equal(f2.store.task(f2.task.id).status, 'failed');
    assert.equal(f2.store.task(f2.task.id).failedRunId, t1.id);
    assert.equal(f2.workspace.snapshot().tasks.find(t => t.id === f2.task.id)?.canRetry, true);
    assert.equal(f2.codex.calls.filter(c => c.method === 'turn/start').length, 1);
  } finally {
    f2.close();
  }

  // 3. Second promote coalesces acknowledged steer interrupt; consumed feedback-only queued run retires without launching an empty turn.
  const f3Feedback = [{ id: 10, kind: 'comment', body: 'Comment 10' }];
  const f3 = createFixture({
    reviewHandler: async (_method, route) => {
      if (route.includes('/feedback')) {
        const after = Number(new URL(route, 'http://unused').searchParams.get('after'));
        const remaining = f3Feedback.filter(item => item.id > after);
        return { cursor: remaining.at(-1)?.id ?? after, feedback: remaining };
      }
      if (route.includes('/jobs/')) return { status: 'done', outcome: 'unchanged' };
      if (route.endsWith('/publish')) return { job: 'job-1' };
      return reviewSummary;
    },
  });
  try {
    await f3.workspace.enqueue(f3.task.id, 'Active turn', 'req-1', false);
    await flushTurns();
    const fbOnly = await f3.workspace.enqueue(f3.task.id, '', 'req-fb-only', true, { feedback: true });
    f3Feedback.push({ id: 11, kind: 'comment', body: 'Comment 11' });
    const textWithFb = await f3.workspace.enqueue(f3.task.id, 'Fix everything', 'req-text-fb', true);

    // Promote textWithFb twice -> second promote coalesces without issuing a second turn/interrupt!
    await f3.workspace.promoteQueuedRun(f3.task.id, textWithFb.id);
    await f3.workspace.promoteQueuedRun(f3.task.id, textWithFb.id);
    assert.equal(f3.codex.calls.filter(c => c.method === 'turn/interrupt').length, 1);

    await f3.completeTurn('turn-1', 'interrupted');
    await flushTurns();
    // textWithFb runs as turn-2 with BOTH comments 10 & 11
    const starts = f3.codex.calls.filter(c => c.method === 'turn/start');
    assert.equal(starts.length, 2);
    assert.match(starts[1]!.params.input[0].text, /Comment 10/);
    assert.match(starts[1]!.params.input[0].text, /Comment 11/);

    // Complete turn-2 -> fbOnly has zero remaining feedback, so it retires cleanly without starting turn-3!
    const revBeforeRetire = f3.store.itemsSince(f3.task.id).revision;
    await f3.completeTurn('turn-2', 'completed');
    await flushTurns();
    assert.equal(f3.codex.calls.filter(c => c.method === 'turn/start').length, 2, 'consumed feedback-only run must not start a redundant empty turn');
    assert.equal(f3.store.findRun(fbOnly.id), undefined);
    assert.equal(f3.store.item(f3.task.id, fbOnly.id), undefined, 'retired feedback-only run must not leave a phantom timeline item');
    assert.equal(f3.store.itemsSince(f3.task.id, revBeforeRetire).items.some(i => i.id === fbOnly.id), false);
    const fbActivity = f3.store.activityEvent(`turn:${fbOnly.attemptId || fbOnly.id}`);
    assert.ok(!fbActivity || fbActivity.undoneAt !== null, 'retired feedback-only run must not leave a running agent_turn activity');
  } finally {
    f3.close();
  }

  // 4. Reconciling an uncertain still-running turn persists reconciledRun AND flushes any pending steer.
  const f4 = createFixture({
    reviewHandler: async (_method, route) => {
      if (route.includes('/feedback')) return { cursor: 7, feedback: [{ id: 7, kind: 'comment', body: 'Note 7' }] };
      return reviewSummary;
    },
  });
  try {
    const startGate = deferred<any>();
    f4.codex.customHandler = async (method) => {
      if (method === 'turn/start') return startGate.promise;
      if (method === 'thread/read') {
        const activeRun = f4.store.runs().find(r => r.taskId === f4.task.id && r.status === 'uncertain');
        return {
          thread: {
            id: 'thread-1',
            status: { type: 'active' },
            turns: [{ id: 'turn-recovered', status: 'inProgress', items: [{ type: 'userMessage', clientId: activeRun?.attemptId || activeRun?.id }] }],
          },
        };
      }
      if (method === 'turn/interrupt') return { ok: true };
      return {};
    };
    const uncertainRun = await f4.workspace.enqueue(f4.task.id, 'Uncertain turn', 'req-uncertain', true);
    await tick(); await tick();
    // Submit a steer while turn/start is still pending, then drop transport so turn becomes uncertain.
    await f4.workspace.enqueue(f4.task.id, 'Steer during uncertain start', 'req-uncertain-steer', false, { dispatch: 'steer' });
    startGate.reject(new Error('transport dropped'));
    await flushTurns();
    assert.equal(f4.store.task(f4.task.id).status, 'uncertain');
    assert.equal(f4.codex.calls.filter(c => c.method === 'turn/interrupt').length, 0);

    await f4.workspace.reconcile(f4.task.id);
    await flushTurns();
    const saved = f4.store.findRun(uncertainRun.id);
    assert.equal(saved?.status, 'running');
    assert.equal(saved?.turnId, 'turn-recovered');
    assert.equal(saved?.feedbackBasePrompt, undefined);
    assert.equal(saved?.feedbackAfter, undefined);
    const interrupts = f4.codex.calls.filter(c => c.method === 'turn/interrupt');
    assert.equal(interrupts.length, 1, 'recovering an uncertain in-progress turn must flush pending steer');
    assert.equal(interrupts[0]!.params.turnId, 'turn-recovered');
  } finally {
    f4.close();
  }
});

test('restart recovers manual pre-delivery claim, queued-origin enqueue preserves failure hold, and review reconcile keeps failure/interrupt hold', async () => {
  // 1. Restart during manual feedback reconciliation restores the claimed run to queued without losing payload or attachment.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-manual-recover-'));
  const dbFile = path.join(tmpDir, 'state.db');
  const feedbackItems = [{ id: 5, kind: 'comment', body: 'Note 5' }];
  let reconcileGate: ReturnType<typeof deferred<any>> | null = null;
  let gateRunId: string | null = null;
  let storeRef: Store | null = null;
  const f1 = createFixture({
    dbFile,
    projectPath: tmpDir,
    reviewHandler: async (_method, route) => {
      if (route.includes('/feedback')) {
        if (reconcileGate && gateRunId && storeRef?.findRun(gateRunId)?.status === 'running') {
          const gate = reconcileGate;
          reconcileGate = null;
          return gate.promise;
        }
        const after = Number(new URL(route, 'http://unused').searchParams.get('after'));
        const remaining = feedbackItems.filter(item => item.id > after);
        return { cursor: remaining.at(-1)?.id ?? after, feedback: remaining };
      }
      if (route.includes('/jobs/')) return { status: 'done', outcome: 'unchanged' };
      if (route.endsWith('/publish')) return { job: 'job-1' };
      return reviewSummary;
    },
  });
  storeRef = f1.store;
  try {
    f1.workspace.runtime.connected = true;
    f1.store.updateTask(f1.task.id, { agent: 'chatgpt', status: 'idle' });
    (f1.workspace as any).runtimes.chatgpt.connected = true;
    (f1.workspace as any).runtimes.chatgpt.authenticated = true;
    (f1.workspace as any).agents.chatgpt.ready = true;

    await f1.workspace.enqueue(f1.task.id, 'Manual 1', 'req-mr1', false);
    await flushTurns();
    f1.workspace.submitManualReply(f1.task.id, 'Reply 1', 'rep-mr1');
    await flushTurns();

    const mA = await f1.workspace.enqueue(f1.task.id, 'Manual A', 'req-mrA', true);
    feedbackItems.push({ id: 6, kind: 'comment', body: 'Note 6' });
    const att = await f1.workspace.attachments.upload(f1.task.projectId, 'keep.txt', Buffer.from('preserve'));
    const mB = await f1.workspace.enqueue(f1.task.id, 'Manual B', 'req-mrB', true, { attachments: [att.id] });
    f1.workspace.deleteQueuedRun(f1.task.id, mA.id);

    gateRunId = mB.id;
    reconcileGate = deferred();
    await f1.completeTurn('turn-1', 'completed');
    await tick(); await tick();
    assert.equal(f1.store.findRun(mB.id)?.manualPreparing, true);
    f1.close();

    const reopened = new Store(dbFile);
    try {
      reopened.recover();
      const restored = reopened.findRun(mB.id);
      assert.equal(restored?.status, 'queued');
      assert.equal(restored?.manualPreparing, undefined);
      assert.equal(restored?.queuedOnly, true);
      assert.equal(restored?.displayText, 'Manual B');
      assert.equal(restored?.attachments?.[0]?.id, att.id);
      assert.equal(restored?.queueOrder, mB.queueOrder);
    } finally {
      reopened.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 2. Enqueue originating while task is queued (before A starts) preserves failure/interruption hold when A fails before B commits.
  const bGate = deferred<{ cursor: number; feedback: unknown[] }>();
  let gated = false;
  const f2 = createFixture({
    reviewHandler: async (_method, route) => {
      if (route.includes('/feedback')) {
        if (!gated) { gated = true; return bGate.promise; }
        return { cursor: 0, feedback: [] };
      }
      return reviewSummary;
    },
  });
  try {
    f2.workspace.runtime.connected = true;
    const runA = await f2.workspace.enqueue(f2.task.id, 'Turn A', 'req-qa', false);
    // Before drain starts A (task is still queued, activeAttempt is null), submit B with delayed feedback.
    assert.equal(f2.store.task(f2.task.id).status, 'queued');
    const pendingB = f2.workspace.enqueue(f2.task.id, 'Turn B behind queued A', 'req-qb', true);
    await flushTurns();
    // A starts and fails before B's feedback resolves.
    assert.equal(f2.store.task(f2.task.id).turnId, 'turn-1');
    await f2.completeTurn('turn-1', 'failed', { message: 'A failed' });
    await flushTurns();
    bGate.resolve({ cursor: 0, feedback: [] });
    await pendingB;
    await flushTurns();

    assert.equal(f2.store.task(f2.task.id).status, 'failed');
    assert.equal(f2.store.task(f2.task.id).failedRunId, runA.id);
    assert.equal(f2.workspace.snapshot().tasks.find(t => t.id === f2.task.id)?.canRetry, true);
    assert.equal(f2.codex.calls.filter(c => c.method === 'turn/start').length, 1);
  } finally {
    f2.close();
  }

  // 3. Review reconciliation (Check status) preserves failed/interrupted hold even when queued follow-up B exists.
  const f3 = createFixture();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ task: 'p-task', csrf: 'tok', closed: false, decisions: {}, state: 'reviewing', round: 1, counts: { pending: 0 } }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
  try {
    f3.workspace.runtime.connected = true;
    const runA = await f3.workspace.enqueue(f3.task.id, 'Active A', 'req-ra', false);
    await flushTurns();
    const runB = await f3.workspace.enqueue(f3.task.id, 'Queued B', 'req-rb', false);
    f3.store.updateTask(f3.task.id, {
      status: 'uncertain',
      failedRunId: runA.id,
      pendingReview: { route: '/tasks/p-task/decide', body: { id: 'act-1', action: 'accept', changes: ['c1'] }, previousStatus: 'failed', previousError: 'Turn A failed' },
    });
    f3.store.saveRun({ ...f3.store.findRun(runA.id)!, status: 'failed', finishedAt: Date.now() });
    (f3.workspace as any).active.delete(f3.task.id);

    await f3.workspace.reconcile(f3.task.id);
    await flushTurns();
    assert.equal(f3.store.task(f3.task.id).status, 'failed', 'Check status must keep failed hold instead of auto-draining queued B');
    assert.equal(f3.store.task(f3.task.id).failedRunId, runA.id);
    assert.equal(f3.workspace.snapshot().tasks.find(t => t.id === f3.task.id)?.canRetry, true);
    assert.deepEqual(f3.workspace.snapshot().tasks.find(t => t.id === f3.task.id)?.queuedRuns?.map(r => r.id), [runB.id]);
    assert.equal(f3.codex.calls.filter(c => c.method === 'turn/start').length, 1);
  } finally {
    globalThis.fetch = originalFetch;
    f3.close();
  }
});

test('newer failure holds delayed concurrent/retry enqueues, Check status resumes pendingBuild ahead of queue, deferred queued review keeps queued status, and uncertain steer persists across restart', async () => {
  // 1. Starting from a failed task, concurrent A+B (B delayed) where A fails must hold B and preserve A's Retry;
  //    likewise an explicit Retry that fails while B is pending must hold B and preserve Retry.
  let bGate: ReturnType<typeof deferred<{ cursor: number; feedback: unknown[] }>> | null = null;
  const f1 = createFixture({
    reviewHandler: async (_method, route) => {
      if (route.includes('/feedback') && bGate) {
        const gate = bGate;
        bGate = null;
        return gate.promise;
      }
      return reviewSummary;
    },
  });
  try {
    f1.workspace.runtime.connected = true;
    await f1.workspace.enqueue(f1.task.id, 'Initial fail', 'req-init-fail', false);
    await flushTurns();
    await f1.completeTurn('turn-1', 'failed', { message: 'Initial boom' });
    await flushTurns();
    assert.equal(f1.store.task(f1.task.id).status, 'failed');

    // Concurrent A and delayed B on the failed task: A runs and fails before B commits.
    const aPromise = f1.workspace.enqueue(f1.task.id, 'A after fail', 'req-fa', false);
    bGate = deferred();
    const firstBGate = bGate;
    const bPromise = f1.workspace.enqueue(f1.task.id, 'B delayed behind A', 'req-fb', true);
    const runA = await aPromise;
    await flushTurns();
    assert.equal(f1.store.task(f1.task.id).turnId, 'turn-2');
    await f1.completeTurn('turn-2', 'failed', { message: 'A boom' });
    await flushTurns();
    firstBGate.resolve({ cursor: 0, feedback: [] });
    await bPromise;
    await flushTurns();
    assert.equal(f1.store.task(f1.task.id).status, 'failed');
    assert.equal(f1.store.task(f1.task.id).failedRunId, runA.id);
    assert.equal(f1.workspace.snapshot().tasks.find(t => t.id === f1.task.id)?.canRetry, true);
    assert.equal(f1.codex.calls.filter(c => c.method === 'turn/start').length, 2);

    // Explicit Retry fails while a new delayed C is pending: C must not clear Retry's failure!
    bGate = deferred();
    const cGate = bGate;
    const cPromise = f1.workspace.enqueue(f1.task.id, 'C delayed during retry', 'req-fc', true);
    await tick();
    await f1.workspace.retryTurn(f1.task.id);
    await flushTurns();
    assert.equal(f1.store.task(f1.task.id).turnId, 'turn-3');
    await f1.completeTurn('turn-3', 'failed', { message: 'Retry boom' });
    await flushTurns();
    cGate.resolve({ cursor: 0, feedback: [] });
    await cPromise;
    await flushTurns();
    assert.equal(f1.store.task(f1.task.id).status, 'failed');
    assert.equal(f1.store.task(f1.task.id).failedRunId, runA.id);
    assert.equal(f1.workspace.snapshot().tasks.find(t => t.id === f1.task.id)?.canRetry, true);
    assert.equal(f1.codex.calls.filter(c => c.method === 'turn/start').length, 3);
  } finally {
    f1.close();
  }

  // 2. Check status resumes pendingBuild ahead of queued follow-up B (drain waits for build, then runs B).
  let publishCalls = 0;
  const f2 = createFixture({
    reviewHandler: async (method, route) => {
      if (method === 'POST' && route.endsWith('/publish')) { publishCalls++; return { job: 'job-resumed' }; }
      if (route.includes('/jobs/')) return { status: 'done', outcome: 'unchanged' };
      if (route.includes('/feedback')) return emptyFeedback;
      return reviewSummary;
    },
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ task: 'p-task', csrf: 'tok', closed: false, decisions: {}, state: 'reviewing', round: 1, counts: { pending: 0 } }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
  try {
    f2.store.updateTask(f2.task.id, { deferred: true });
    await f2.workspace.enqueue(f2.task.id, 'Turn A', 'req-pb-a', false);
    await flushTurns();
    await f2.workspace.enqueue(f2.task.id, 'Turn B queued', 'req-pb-b', false);
    // Simulate unconfirmed accept during A, followed by A completing into pendingBuild -> uncertain.
    f2.store.updateTask(f2.task.id, {
      status: 'uncertain',
      pendingBuild: { requestId: 'req-build-1', runs: [], sendBack: false, restarts: 0 },
      pendingReview: { route: '/tasks/p-task/decide', body: { id: 'act-pb', action: 'accept', changes: ['c1'] }, previousStatus: 'building' },
    });
    (f2.workspace as any).active.delete(f2.task.id);

    await f2.workspace.reconcile(f2.task.id);
    for (let i = 0; i < 40 && (f2.workspace as any).publishing.has(f2.task.id); i++) await new Promise(r => setTimeout(r, 5));
    await flushTurns();
    assert.equal(publishCalls, 1, 'Check status must resume pendingBuild before starting queued B');
    assert.equal(f2.store.task(f2.task.id).pendingBuild, null);
    assert.equal(f2.codex.calls.filter(c => c.method === 'turn/start').length, 2, 'queued B should start after resumed build completes');
  } finally {
    globalThis.fetch = originalFetch;
    f2.close();
  }

  // 3. Unconfirmed accept on a deferred queued task (no active turn) preserves queued status instead of synthetic interrupted.
  const f3 = createFixture();
  globalThis.fetch = (async () => new Response(JSON.stringify({ task: 'p-task', csrf: 'tok', closed: false, decisions: {}, state: 'reviewing', round: 1, counts: { pending: 0 } }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
  try {
    f3.store.updateTask(f3.task.id, { deferred: true });
    (f3.workspace as any).agents.codex.ready = false;
    await f3.workspace.enqueue(f3.task.id, 'Pinned queued turn', 'req-def-q', false);
    assert.equal(f3.store.task(f3.task.id).status, 'queued');
    await assert.rejects(() => f3.workspace.reviewWrite(
      f3.task.id,
      true,
      async () => { throw new Error('network lost'); },
      { route: '/tasks/p-task/decide', body: { id: 'act-q', action: 'accept', changes: ['c1'] } },
      true,
    ));
    assert.equal(f3.store.task(f3.task.id).pendingReview?.previousStatus, 'queued');
    (f3.workspace as any).agents.codex.ready = true;
    await f3.workspace.reconcile(f3.task.id);
    await flushTurns();
    assert.equal(f3.codex.calls.filter(c => c.method === 'turn/start').length, 1, 'deferred queued initial run must drain after Check status');
  } finally {
    globalThis.fetch = originalFetch;
    f3.close();
  }

  // 4. Pending steer on an uncertain start persists across SQLite restart and interrupts the recovered in-progress turn.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-steer-restart-'));
  const dbFile = path.join(tmpDir, 'state.db');
  const f4 = createFixture({ dbFile, projectPath: tmpDir });
  try {
    const startGate = deferred<any>();
    f4.codex.customHandler = async (method) => {
      if (method === 'turn/start') return startGate.promise;
      return {};
    };
    const uncertainRun = await f4.workspace.enqueue(f4.task.id, 'Uncertain start', 'req-us-1', false);
    await tick(); await tick();
    const steerRun = await f4.workspace.enqueue(f4.task.id, 'Steer before restart', 'req-us-steer', false, { dispatch: 'steer' });
    startGate.reject(new Error('transport dropped'));
    await flushTurns();
    assert.equal(f4.store.task(f4.task.id).status, 'uncertain');
    assert.deepEqual(f4.store.task(f4.task.id).pendingSteer, { targetAttempt: uncertainRun.attemptId || uncertainRun.id, steerRunId: steerRun.id });
    f4.close();

    // Reopen Store + fresh Workspace after restart and reconcile the in-progress turn.
    const f4Reopened = createFixture({ dbFile, projectPath: tmpDir });
    try {
      f4Reopened.store.recover();
      f4Reopened.codex.customHandler = async (method) => {
        if (method === 'thread/read') {
          return {
            thread: {
              id: 'thread-1',
              status: { type: 'active' },
              turns: [{ id: 'turn-after-restart', status: 'inProgress', items: [{ type: 'userMessage', clientId: uncertainRun.attemptId || uncertainRun.id }] }],
            },
          };
        }
        if (method === 'turn/interrupt') return { ok: true };
        return {};
      };
      await f4Reopened.workspace.reconcile(f4.task.id);
      await flushTurns();
      const interrupts = f4Reopened.codex.calls.filter(c => c.method === 'turn/interrupt');
      assert.equal(interrupts.length, 1, 'persisted pending steer must interrupt recovered turn after restart');
      assert.equal(interrupts[0]!.params.turnId, 'turn-after-restart');
      assert.equal(f4Reopened.store.task(f4.task.id).pendingSteer, null);
    } finally {
      f4Reopened.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Check status preserves awaiting_reply manual turn and uncertain turn steer across restart, and repeated build failures hold delayed enqueues', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ task: 'p-task', csrf: 'tok', closed: false, decisions: {}, state: 'reviewing', round: 1, counts: { pending: 0 } }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;

  // 1. Check status preserves ChatGPT Pro awaiting_reply (both in-process and across SQLite restart) ahead of queued follow-up C.
  const tmpManual = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-manual-review-'));
  const manualDb = path.join(tmpManual, 'state.db');
  const f1 = createFixture({ dbFile: manualDb, projectPath: tmpManual });
  try {
    f1.workspace.runtime.connected = true;
    f1.store.updateTask(f1.task.id, { agent: 'chatgpt', status: 'idle', deferred: true });
    (f1.workspace as any).runtimes.chatgpt.connected = true;
    (f1.workspace as any).runtimes.chatgpt.authenticated = true;
    (f1.workspace as any).agents.chatgpt.ready = true;

    await f1.workspace.enqueue(f1.task.id, 'Manual A', 'req-ma', false);
    await flushTurns();
    f1.workspace.submitManualReply(f1.task.id, 'Reply A', 'rep-ma');
    await flushTurns();
    const runB = await f1.workspace.enqueue(f1.task.id, 'Manual B', 'req-mb', false);
    const runC = await f1.workspace.enqueue(f1.task.id, 'Manual C', 'req-mc', false);
    await f1.completeTurn('turn-1', 'completed');
    await flushTurns();
    assert.equal(f1.store.task(f1.task.id).status, 'waiting_input');
    assert.equal(f1.store.task(f1.task.id).manualTurn?.runId, runB.id);

    // Lose accept response -> Check status in-process must restore waiting_input for B without starting C.
    f1.store.updateTask(f1.task.id, {
      status: 'uncertain',
      pendingReview: { route: '/tasks/p-task/decide', body: { id: 'act-m1', action: 'accept', changes: ['c1'] }, previousStatus: 'waiting_input' },
    });
    await f1.workspace.reconcile(f1.task.id);
    await flushTurns();
    assert.equal(f1.store.task(f1.task.id).status, 'waiting_input');
    assert.equal(f1.store.task(f1.task.id).manualTurn?.runId, runB.id);
    assert.equal(f1.store.findRun(runB.id)?.status, 'running');
    assert.equal(f1.store.findRun(runC.id)?.status, 'queued');

    // Same across SQLite restart + recover() -> B must NOT become interrupted, and Check status restores waiting_input for B.
    f1.store.updateTask(f1.task.id, {
      status: 'uncertain',
      pendingReview: { route: '/tasks/p-task/decide', body: { id: 'act-m2', action: 'accept', changes: ['c1'] }, previousStatus: 'waiting_input' },
    });
    f1.close();

    const f1Reopened = createFixture({ dbFile: manualDb, projectPath: tmpManual });
    try {
      f1Reopened.store.recover();
      assert.equal(f1Reopened.store.findRun(runB.id)?.status, 'running', 'recover() must keep awaiting_reply manual run intact when pendingReview marks task uncertain');
      (f1Reopened.workspace as any).runtimes.chatgpt.connected = true;
      (f1Reopened.workspace as any).runtimes.chatgpt.authenticated = true;
      (f1Reopened.workspace as any).agents.chatgpt.ready = true;
      await f1Reopened.workspace.reconcile(f1.task.id);
      await flushTurns();
      assert.equal(f1Reopened.store.task(f1.task.id).status, 'waiting_input');
      assert.equal(f1Reopened.store.task(f1.task.id).manualTurn?.runId, runB.id);
      assert.equal(f1Reopened.store.findRun(runC.id)?.status, 'queued');
    } finally {
      f1Reopened.close();
    }
  } finally {
    fs.rmSync(tmpManual, { recursive: true, force: true });
  }

  // 2. Combined uncertain turn + lost deferred accept across restart: Check status #1 replays review keeping uncertain,
  //    Check status #2 runs thread/read and flushes pendingSteer via turn/interrupt.
  const tmpCombined = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-combined-uncertain-'));
  const combinedDb = path.join(tmpCombined, 'state.db');
  const f2 = createFixture({ dbFile: combinedDb, projectPath: tmpCombined });
  try {
    f2.store.updateTask(f2.task.id, { deferred: true });
    const startGate = deferred<any>();
    f2.codex.customHandler = async (method) => {
      if (method === 'turn/start') return startGate.promise;
      return {};
    };
    const runA = await f2.workspace.enqueue(f2.task.id, 'Turn A uncertain', 'req-cu-a', false);
    await tick(); await tick();
    await f2.workspace.enqueue(f2.task.id, 'Steer B', 'req-cu-b', false, { dispatch: 'steer' });
    await assert.rejects(() => f2.workspace.reviewWrite(
      f2.task.id,
      true,
      async () => { throw new Error('accept lost'); },
      { route: '/tasks/p-task/decide', body: { id: 'act-cu', action: 'accept', changes: ['c1'] } },
      true,
    ));
    startGate.reject(new Error('start lost'));
    await flushTurns();
    f2.close();

    const f2Reopened = createFixture({ dbFile: combinedDb, projectPath: tmpCombined });
    try {
      f2Reopened.store.recover();
      f2Reopened.codex.customHandler = async (method) => {
        if (method === 'thread/read') {
          return {
            thread: {
              id: 'thread-1',
              status: { type: 'active' },
              turns: [{ id: 'turn-combined-rec', status: 'inProgress', items: [{ type: 'userMessage', clientId: runA.attemptId || runA.id }] }],
            },
          };
        }
        if (method === 'turn/interrupt') return { ok: true };
        return {};
      };
      // Check status #1 replays pendingReview and keeps task uncertain for turn recovery.
      await f2Reopened.workspace.reconcile(f2.task.id);
      await flushTurns();
      assert.equal(f2Reopened.store.task(f2.task.id).pendingReview, null);
      assert.equal(f2Reopened.store.task(f2.task.id).status, 'uncertain');
      assert.equal(f2Reopened.store.findRun(runA.id)?.status, 'uncertain');

      // Check status #2 runs thread/read and flushes persisted pendingSteer via turn/interrupt.
      await f2Reopened.workspace.reconcile(f2.task.id);
      await flushTurns();
      const interrupts = f2Reopened.codex.calls.filter(c => c.method === 'turn/interrupt');
      assert.equal(interrupts.length, 1, 'second Check status must flush pendingSteer on recovered turn');
      assert.equal(interrupts[0]!.params.turnId, 'turn-combined-rec');
    } finally {
      f2Reopened.close();
    }
  } finally {
    fs.rmSync(tmpCombined, { recursive: true, force: true });
    globalThis.fetch = originalFetch;
  }

  // 3. Repeated build failure increments holdVersion so a delayed enqueue from the earlier build failure does not clear the newer error.
  let fbGate: ReturnType<typeof deferred<{ cursor: number; feedback: unknown[] }>> | null = null;
  let buildAttempt = 0;
  const f3 = createFixture({
    reviewHandler: async (method, route) => {
      if (route.includes('/feedback') && fbGate) {
        const gate = fbGate;
        fbGate = null;
        return gate.promise;
      }
      if (method === 'POST' && route.endsWith('/publish')) return { job: `build-fail-${++buildAttempt}` };
      if (route.includes('/jobs/')) return { status: 'failed', error: `Fatal build error #${buildAttempt}`, details: [] };
      if (route.includes('/feedback')) return emptyFeedback;
      return reviewSummary;
    },
  });
  try {
    // First build fails.
    await f3.workspace.publish(f3.task.id);
    assert.equal(f3.store.task(f3.task.id).status, 'failed');
    assert.match(f3.store.task(f3.task.id).error || '', /Fatal build error #1/);

    // Submit delayed enqueue B while on build failure #1.
    fbGate = deferred();
    const gate = fbGate;
    const pendingB = f3.workspace.enqueue(f3.task.id, 'Follow-up after build 1', 'req-bf-b', true);
    await tick();

    // Retry build -> build #2 fails with a newer error (holdVersion increments).
    await f3.workspace.publish(f3.task.id);
    assert.equal(f3.store.task(f3.task.id).status, 'failed');
    assert.match(f3.store.task(f3.task.id).error || '', /Fatal build error #2/);

    // Release delayed B -> must stay held in queue without clearing build #2's error!
    gate.resolve(emptyFeedback);
    await pendingB;
    await flushTurns();
    assert.equal(f3.store.task(f3.task.id).status, 'failed');
    assert.match(f3.store.task(f3.task.id).error || '', /Fatal build error #2/);
    assert.equal(f3.codex.calls.filter(c => c.method === 'turn/start').length, 0);
  } finally {
    f3.close();
  }
});
