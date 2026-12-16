import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mergeReviewPrompt, reviewInstructions } from '../src/conversation.ts';
import { notesInstructions } from '../src/notes.ts';
import { buildApp, gitQueue } from '../src/server/app.ts';
import { ServerInputHistory } from '../src/server/input-history.ts';
import { Manuscripts } from '../src/server/manuscript.ts';
import { Store } from '../src/server/store.ts';
import { Workspace } from '../src/server/workspace.ts';
import type { Codex } from '../src/server/codex.ts';
import type { ReviewClient } from '../src/server/review.ts';
import { AGENT_IDS, type Task, type TimelineItem } from '../src/shared.ts';
import { InputHistory, InputHistoryNavigator, taskPromptHistory } from '../src/web/input-history.ts';

class FakeAgent extends EventEmitter { ready = false; async request() { return {}; } respond() {} reject() {} close() {} }

test('ServerInputHistory persists JSONL beside papilot.sqlite, deduplicates, and recovers from bad lines', t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-history-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const dbPath = path.join(dataDir, 'papilot.sqlite');
  const historyFile = path.join(dataDir, 'input-history.jsonl');

  const history = new ServerInputHistory(dbPath);
  assert.equal(history.file, historyFile);
  assert.deepEqual(history.entries(), []);

  history.record('   ');
  assert.equal(fs.existsSync(historyFile), false);

  history.record('  First prompt  ', 100);
  history.record('Second prompt\nwith a second line', 200);
  history.record('First prompt', 300);
  assert.deepEqual(history.entries(), ['Second prompt\nwith a second line', 'First prompt']);

  // File exists in the .papilot data directory as one JSON object per line.
  const lines = fs.readFileSync(historyFile, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  assert.deepEqual(JSON.parse(lines[0]), { text: 'Second prompt\nwith a second line', at: 200 });
  assert.deepEqual(JSON.parse(lines[1]), { text: 'First prompt', at: 300 });

  // A restarted server loads the persisted JSONL file cleanly.
  const restarted = new ServerInputHistory(dbPath);
  assert.deepEqual(restarted.entries(), ['Second prompt\nwith a second line', 'First prompt']);

  // Malformed lines on disk are skipped without losing valid entries.
  fs.appendFileSync(historyFile, 'not-json\n{"text":"Third prompt","at":400}\n');
  assert.deepEqual(history.entries(), ['Second prompt\nwith a second line', 'First prompt', 'Third prompt']);

  // Deleting the file externally clears history on next read.
  fs.unlinkSync(historyFile);
  assert.deepEqual(history.entries(), []);
});

test('ServerInputHistory bounds size, ignores oversized pastes, and stays in memory for :memory:', t => {
  const mem = new ServerInputHistory(':memory:');
  assert.equal(mem.file, null);
  mem.record('In-memory prompt');
  assert.deepEqual(mem.entries(), ['In-memory prompt']);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-history-cap-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const history = new ServerInputHistory(path.join(dataDir, 'papilot.sqlite'));

  for (let i = 1; i <= 210; i++) history.record(`Prompt ${i}`, i);
  const entries = history.entries();
  assert.equal(entries.length, 200);
  assert.equal(entries[0], 'Prompt 11');
  assert.equal(entries.at(-1), 'Prompt 210');

  // An oversized paste does not evict existing history.
  history.record('x'.repeat(25_000));
  assert.equal(history.entries().length, 200);
  assert.equal(history.entries().at(-1), 'Prompt 210');

  // Large entries within the per-entry cap trim oldest entries to stay under the total budget.
  const boundedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-history-budget-'));
  t.after(() => fs.rmSync(boundedDir, { recursive: true, force: true }));
  const bounded = new ServerInputHistory(path.join(boundedDir, 'papilot.sqlite'));
  for (let i = 0; i < 10; i++) bounded.record(`${i}:` + 'a'.repeat(15_000), i);
  const kept = bounded.entries();
  assert.ok(kept.length >= 5 && kept.length <= 7);
  assert.ok(kept.at(-1)!.startsWith('9:'));
  assert.ok(kept.reduce((sum, item) => sum + item.length, 0) <= 100_000);
});

test('buildApp records sent messages to .papilot/input-history.jsonl and serves them in /api/state', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-app-history-'));
  const paperDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-paper-history-'));
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(paperDir, { recursive: true, force: true });
  });
  const dbPath = path.join(dataDir, 'papilot.sqlite');
  const LOCAL = { host: '127.0.0.1:7274' };

  async function openServer() {
    const store = new Store(dbPath);
    const review: ReviewClient = {
      url: 'http://127.0.0.1:9', token: 'review-token',
      get: async () => ({ feedback: [{ kind: 'comment', round: 1, text: 'Keep this citation.' }], cursor: 1, counts: { pending: 0, accepted: 0, rejected: 0, commented: 1 } }) as any,
      post: async () => ({}) as any,
    };
    const agents = Object.fromEntries(AGENT_IDS.filter(id => id !== 'codex').map(id => [id, new FakeAgent() as unknown as Codex]));
    const workspace = new Workspace(store, new FakeAgent() as unknown as Codex, async () => review, agents);
    workspace.runtimes.codex.account = 'owner@example.com';
    if (!store.findProject('paper')) store.saveProject({ id: 'paper', name: 'Paper', path: paperDir, createdAt: 1 });
    if (!store.findTask('task-1')) {
      const running: Task = {
        id: 'task-1', projectId: 'paper', name: 'p-task-1', title: 'Initial', instructions: 'Initial',
        worktree: paperDir, threadId: null, turnId: null, model: null, status: 'running',
        createdAt: 1, updatedAt: 1, feedbackCursor: 0, error: null, review: null,
      };
      store.saveTask(running);
    }
    if (!store.findTask('task-2')) {
      const reviewing: Task = {
        id: 'task-2', projectId: 'paper', name: 'p-task-2', title: 'Review', instructions: 'Review',
        worktree: paperDir, threadId: null, turnId: null, model: null, status: 'reviewing',
        createdAt: 2, updatedAt: 2, feedbackCursor: 0, error: null,
        review: { state: 'done', round: 1, counts: { pending: 0, accepted: 0, rejected: 0, commented: 1 }, unsent: 1 },
      };
      store.saveTask(reviewing);
    }
    const app = await buildApp({
      listener: { kind: 'local', port: 7274, publicOrigin: '', owner: '' },
      store, workspace, manuscripts: new Manuscripts(), csrf: 'test-csrf',
      serialGit: gitQueue(), dist: null, version: 'test', connectReview: async () => review,
    });
    const as = { ...LOCAL, origin: 'http://127.0.0.1:7274', 'x-papilot-token': 'test-csrf' };
    return { app, as, close: async () => { await app.close(); workspace.close(); store.close(); } };
  }

  const first = await openServer();
  try {
    const before = (await first.app.inject({ url: '/api/state', headers: LOCAL })).json();
    assert.deepEqual(before.inputHistory, []);

    // Feedback-only submission must succeed without polluting prompt history.
    const feedback = await first.app.inject({
      method: 'POST', url: '/api/tasks/task-2/messages', headers: first.as,
      payload: { text: '', feedback: true, requestKey: 'req-0' },
    });
    assert.equal(feedback.statusCode, 200, feedback.body);

    const send1 = await first.app.inject({
      method: 'POST', url: '/api/tasks', headers: first.as,
      payload: { id: randomUUID(), projectId: 'paper', title: 'Tighten the abstract', instructions: 'Tighten the abstract', agent: 'codex' },
    });
    assert.equal(send1.statusCode, 200, send1.body);

    const send2 = await first.app.inject({
      method: 'POST', url: '/api/tasks/task-1/messages', headers: first.as,
      payload: { text: 'Line 1\nLine 2', requestKey: 'req-2' },
    });
    assert.equal(send2.statusCode, 200, send2.body);

    const send3 = await first.app.inject({
      method: 'POST', url: '/api/tasks', headers: first.as,
      payload: { id: randomUUID(), projectId: 'paper', title: 'Third task', instructions: 'Third prompt', agent: 'codex' },
    });
    assert.equal(send3.statusCode, 200, send3.body);

    // Retrying req-2 idempotently must NOT re-record or reorder history.
    const retrySend2 = await first.app.inject({
      method: 'POST', url: '/api/tasks/task-1/messages', headers: first.as,
      payload: { text: 'Line 1\nLine 2', requestKey: 'req-2' },
    });
    assert.equal(retrySend2.statusCode, 200, retrySend2.body);

    const after = (await first.app.inject({ url: '/api/state', headers: LOCAL })).json();
    assert.deepEqual(after.inputHistory, ['Tighten the abstract', 'Line 1\nLine 2', 'Third prompt']);
    assert.equal(fs.existsSync(path.join(dataDir, 'input-history.jsonl')), true);
  } finally {
    await first.close();
  }

  // Reopening against the same .papilot data folder restores history from input-history.jsonl.
  const second = await openServer();
  try {
    const reopened = (await second.app.inject({ url: '/api/state', headers: LOCAL })).json();
    assert.deepEqual(reopened.inputHistory, ['Tighten the abstract', 'Line 1\nLine 2', 'Third prompt']);
  } finally {
    await second.close();
  }
});

test('InputHistory syncs from server state, reconciles optimistic submits by generation, and handles disk clears', () => {
  const history = new InputHistory();
  assert.deepEqual(history.entries(), []);

  history.sync(['Server 1', 'Server 2']);
  assert.deepEqual(history.entries(), ['Server 1', 'Server 2']);

  // Re-submitting the newest entry does not create a sticky optimistic entry; external disk clear empties history.
  history.record('Server 2');
  history.sync([]);
  assert.deepEqual(history.entries(), []);

  history.sync(['Server 1', 'Server 2']);
  const staleGen = history.generation;

  // Optimistic record appears immediately and survives a stale /api/state poll started before record().
  history.record('Server 1');
  history.record('New prompt');
  assert.deepEqual(history.entries(), ['Server 2', 'Server 1', 'New prompt']);
  history.sync(['Server 1', 'Server 2'], staleGen);
  assert.deepEqual(history.entries(), ['Server 2', 'Server 1', 'New prompt']);

  // Fresh server state started after record() reconciles and clears the optimistic entries.
  const freshGen = history.generation;
  history.sync(['Server 2', 'Server 1', 'New prompt'], freshGen);
  assert.deepEqual(history.entries(), ['Server 2', 'Server 1', 'New prompt']);

  // Task fallback entries appear before server history without duplicates.
  assert.deepEqual(
    history.entries(['Older task prompt', 'Server 1']),
    ['Older task prompt', 'Server 2', 'Server 1', 'New prompt'],
  );

  // External clear on disk is reflected once synced, and clear() isolates remote scope switches.
  history.record('Pending before clear');
  const afterPendingGen = history.generation;
  history.sync([], afterPendingGen);
  assert.deepEqual(history.entries(), []);

  history.sync(['Env A']);
  history.record('Env A pending');
  history.clear();
  assert.deepEqual(history.entries(), []);
});

test('taskPromptHistory keeps only the author’s typed prompts', () => {
  const base = { taskId: 't1', createdAt: 1 };
  const items: TimelineItem[] = [
    { ...base, id: 'u1', type: 'user', text: 'Polish the abstract', meta: { skill: { id: 'polish', name: 'Polish' } } },
    { ...base, id: 'a1', type: 'assistant', text: 'Done.' },
    { ...base, id: 'u2', type: 'user', text: 'Coauthor prompt', meta: { author: { id: 'c1', name: 'Alex' } } },
    { ...base, id: 'u3', type: 'user', text: 'Build error text', meta: { build: { error: 'Undefined control sequence', details: [] } } },
    { ...base, id: 'u4', type: 'user', text: '', meta: { sendsFeedback: true } },
    { ...base, id: 'u5', type: 'user', text: reviewInstructions },
    { ...base, id: 'u6', type: 'user', text: notesInstructions([{ id: 'n1', projectId: 'p1', key: 'k1', page: 0, rect: [0, 0, 0.1, 0.1], quote: 'quote', comment: 'Fix typo', source: null, createdAt: 1 }]) },
    { ...base, id: 'u7', type: 'user', text: 'Focus on section 2', meta: { notes: [{ where: 'Page 2', quote: 'foo', comment: 'bar' }] } },
    { ...base, id: 'u8', type: 'user', text: mergeReviewPrompt },
    { ...base, id: 'u9', type: 'user', text: '   ' },
  ];
  assert.deepEqual(taskPromptHistory(items), ['Polish the abstract', 'Focus on section 2']);
});

test('InputHistoryNavigator cycles older/newer prompts and preserves the live draft', () => {
  const nav = new InputHistoryNavigator();
  const list = ['First', 'Second', 'Third'];

  assert.equal(nav.previous('', []), null);
  assert.equal(nav.next(''), null);

  assert.deepEqual(nav.previous('in progress', list), { value: 'Third', changed: true });
  assert.equal(nav.active, true);
  assert.deepEqual(nav.previous('Third', list), { value: 'Second', changed: true });
  assert.deepEqual(nav.previous('Second', list), { value: 'First', changed: true });
  // Staying at the oldest entry consumes the key without changing text.
  assert.deepEqual(nav.previous('First', list), { value: 'First', changed: false });

  assert.deepEqual(nav.next('First'), { value: 'Second', changed: true });
  assert.deepEqual(nav.next('Second'), { value: 'Third', changed: true });
  assert.deepEqual(nav.next('Third'), { value: 'in progress', changed: true });
  assert.equal(nav.active, false);
  assert.equal(nav.next('in progress'), null);
});

test('InputHistoryNavigator skips an identical newest entry without a duplicate Down step', () => {
  const nav = new InputHistoryNavigator();
  assert.equal(nav.previous('Only', ['Only']), null);

  assert.deepEqual(nav.previous('Second', ['First', 'Second']), { value: 'First', changed: true });
  assert.deepEqual(nav.next('First'), { value: 'Second', changed: true });
  assert.equal(nav.active, false);
});

test('InputHistoryNavigator resets cleanly when the user edits or value diverges externally', () => {
  const nav = new InputHistoryNavigator();
  const list = ['First', 'Second'];

  assert.deepEqual(nav.previous('', list), { value: 'Second', changed: true });
  // External divergence (e.g. edited recalled prompt): Down must not overwrite it.
  assert.equal(nav.next('Second edited'), null);
  assert.equal(nav.active, false);

  // Up after editing backs up the edited draft and recalls the newest history item.
  assert.deepEqual(nav.previous('Second edited', list), { value: 'Second', changed: true });
  assert.deepEqual(nav.next('Second'), { value: 'Second edited', changed: true });
});
