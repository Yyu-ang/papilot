import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/server/store.ts';
import { resumeTasks } from '../src/server/runtime.ts';
import type { Task } from '../src/shared.ts';

let sequence = 0;
function task(overrides: Partial<Task>): Task {
  sequence++;
  return {
    id: `task-${sequence}`, projectId: 'paper-1', name: `task-${sequence}`, title: 'Task',
    instructions: '', worktree: '/tmp', threadId: null, turnId: null, model: null,
    status: 'reviewing', createdAt: 1, updatedAt: 1, feedbackCursor: 0, error: null,
    review: { state: 'open', round: 1, counts: { pending: 2 }, unsent: 0, comments: 0, files: ['main.tex'] },
    ...overrides,
  } as Task;
}

test('one project failing to refresh does not abandon startup recovery', async () => {
  const store = new Store(':memory:');
  const tasks = [1, 2, 3].flatMap(project => [0, 1].map(() => task({ projectId: `paper-${project}` })));
  for (const entry of tasks) store.saveTask(entry);
  const refreshed: string[] = [];
  // The first task of every project fails its read; the second must still go.
  const failing = new Set([tasks[0].id, tasks[2].id, tasks[4].id]);
  const workspace = {
    prepareTask: async () => undefined,
    resumeBuild: async () => undefined,
    refresh: async (taskId: string) => {
      if (failing.has(taskId)) throw new Error('The review engine refused the connection.');
      refreshed.push(taskId);
    },
  };
  try {
    // Background recovery is started with `void`, so it must never reject.
    await assert.doesNotReject(() => resumeTasks(store, workspace as never));
    assert.deepEqual(new Set(refreshed), new Set(tasks.filter(entry => !failing.has(entry.id)).map(entry => entry.id)),
      'every project still refreshed what it could');
  } finally { store.close(); }
});

test('startup refresh skips finished and archived tasks and caps review engines', async () => {
  const store = new Store(':memory:');
  const active = [1, 2, 3].flatMap(project => [0, 1].map(() => task({ projectId: `paper-${project}` })));
  const finished = task({ review: { state: 'done', round: 2, counts: {}, unsent: 0, comments: 0, files: [] } });
  const archived = task({ archivedAt: 123 });
  const building = task({ status: 'building' });
  const noRound = task({ review: { state: 'done', round: null, counts: {} } });
  for (const entry of [...active, finished, archived, building, noRound]) store.saveTask(entry);

  const refreshed: string[] = [];
  let inFlight = 0, peak = 0;
  const perProject = new Map<string, number>();
  let projectPeak = 0;
  const workspace = {
    prepareTask: async () => undefined,
    resumeBuild: async () => undefined,
    refresh: async (taskId: string) => {
      const projectId = store.task(taskId).projectId;
      inFlight++; peak = Math.max(peak, inFlight);
      perProject.set(projectId, (perProject.get(projectId) || 0) + 1);
      projectPeak = Math.max(projectPeak, perProject.get(projectId)!);
      await new Promise(resolve => setTimeout(resolve, 30));
      perProject.set(projectId, perProject.get(projectId)! - 1);
      inFlight--;
      refreshed.push(taskId);
    },
  };
  try {
    await resumeTasks(store, workspace as never);
    assert.deepEqual(new Set(refreshed), new Set([...active, building].map(entry => entry.id)),
      'only tasks still in play refresh; finished, archived and roundless ones do not');
    assert.equal(store.task(building.id).status, 'interrupted');
    assert.ok(peak <= 2, `peak concurrent refreshes was ${peak}`);
    assert.equal(projectPeak, 1, 'one task at a time per project, so its engine starts once');
  } finally { store.close(); }
});
