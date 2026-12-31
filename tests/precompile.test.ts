import test from 'node:test';
import assert from 'node:assert/strict';
import { Precompiler } from '../src/server/precompile.ts';
import { TaskCenter } from '../src/server/task-center.ts';

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean, limit = 1000) {
  for (let elapsed = 0; elapsed < limit && !check(); elapsed += 10) await wait(10);
  assert.ok(check(), 'the condition arrived in time');
}

function harness(options: { idleMs?: number; enabled?: boolean } = {}) {
  const log: string[] = [];
  let active = 0, maxActive = 0, blocked = false;
  const enter = async (label: string) => {
    active++; maxActive = Math.max(maxActive, active);
    log.push(label);
    try { await wait(5); } finally { active--; }
  };
  let enabled = options.enabled ?? true;
  const changes = {
    busyForProject: () => false,
    prepare: async (_projectId: string, _root: string, opts: { signal?: AbortSignal } = {}) => {
      if (blocked) {
        log.push('compare');
        await new Promise<void>(resolve => {
          if (opts.signal?.aborted) { resolve(); return; }
          opts.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        log.push('compare-aborted');
        return { state: 'cancelled' as const };
      }
      await enter('compare');
      return { state: 'ready' as const };
    },
    sourceState: async () => { await enter('source'); return {}; },
  };
  const htmlReading = {
    busyForProject: () => false,
    prepare: async () => { await enter('html'); return { status: 'ready' as const }; },
  };
  const manuscripts = {
    busyForProject: () => false,
    refresh: async (_projectId: string, _root: string, refreshOptions: { background?: boolean } = {}) => {
      await enter('pdf');
      if (refreshOptions.background !== true) throw new Error('background flag missing');
    },
  };
  const precompiler = new Precompiler({
    changes, htmlReading, manuscripts,
    enabled: () => enabled,
    project: () => ({ root: '/paper' }),
    document: async () => 'main.tex',
    idleMs: options.idleMs ?? 5,
    probeMs: 5,
  } as unknown as ConstructorParameters<typeof Precompiler>[0]);
  return {
    precompiler, log, maxActive: () => maxActive,
    setEnabled: (value: boolean) => { enabled = value; precompiler.setEnabled(value); },
    setBlocked: (value: boolean) => { blocked = value; },
  };
}

test('background precompilation prepares the current mode, PDF comparison, then HTML comparison', async () => {
  const h = harness();
  try {
    h.precompiler.observe('p1', 'tree-1', 'ready', 'main.tex');
    await until(() => h.log.includes('source'));
    assert.deepEqual(h.log, ['pdf', 'compare', 'html', 'source']);
    assert.equal(h.maxActive(), 1, 'only one background step runs at a time');

    h.log.length = 0;
    h.precompiler.setMode('p1', 'changes');
    await until(() => h.log.includes('source'));
    assert.deepEqual(h.log, ['pdf', 'compare', 'html', 'source']);

    h.log.length = 0;
    h.precompiler.setMode('p1', 'html');
    await until(() => h.log.includes('source'));
    assert.deepEqual(h.log, ['html', 'pdf', 'compare', 'source']);
  } finally { h.precompiler.stop(); }
});

test('a user action cancels the active background step and resumes after idle', async () => {
  const h = harness({ idleMs: 10 });
  try {
    h.setBlocked(true);
    h.precompiler.setMode('p1', 'changes');
    await until(() => h.log.includes('compare'));
    h.precompiler.interrupt('p1');
    await until(() => h.log.includes('compare-aborted'));
    assert.equal(h.precompiler.modeOf('p1'), 'changes');

    h.log.length = 0;
    h.setBlocked(false);
    h.precompiler.notify('p1', 'compile');
    await until(() => h.log.includes('source'));
    assert.deepEqual(h.log, ['pdf', 'compare', 'html', 'source'], 'resumes in the requested mode after the user action');
  } finally { h.precompiler.stop(); }
});

test('a cancelled precompile is retried when the route observes the same tree again', async () => {
  const h = harness({ idleMs: 5 });
  try {
    h.setBlocked(true);
    h.precompiler.observe('p1', 'tree-1', 'ready', 'main.tex');
    await until(() => h.log.includes('compare'));
    h.precompiler.interrupt('p1');
    await until(() => h.log.includes('compare-aborted'));
    await wait(40);
    h.log.length = 0;
    h.setBlocked(false);
    h.precompiler.observe('p1', 'tree-1', 'ready', 'main.tex');
    await until(() => h.log.includes('source'));
    assert.deepEqual(h.log, ['pdf', 'compare', 'html', 'source']);
    await wait(40);
    h.log.length = 0;
    h.precompiler.observe('p1', 'tree-1', 'ready', 'main.tex');
    await wait(40);
    assert.deepEqual(h.log, [], 'a completed tree is not prepared again');
  } finally { h.precompiler.stop(); }
});

test('background precompilation tasks stay in the task center without changing the task shape', () => {
  const center = new TaskCenter();
  const task = center.begin({ projectId: 'p1', document: 'main.tex', type: 'compare', status: 'running', stage: 'preparing', background: true });
  assert.equal(task.background, true);
  assert.equal(center.snapshot().tasks[0].background, true);
  center.update(task.id, { background: false });
  assert.equal(center.snapshot().tasks[0].background, undefined);
  center.succeed(task.id, 'done');
  assert.equal(center.snapshot().tasks[0].status, 'succeeded');
});

test('stopping background work cancels the running step and never starts the rest', async () => {
  const h = harness({ idleMs: 5 });
  try {
    h.setBlocked(true);
    h.precompiler.observe('p1', 'tree-1', 'ready', 'main.tex');
    await until(() => h.log.includes('compare'));
    h.precompiler.setMode('p1', 'html');
    h.precompiler.stop();
    await until(() => h.log.includes('compare-aborted'));
    const seen = [...h.log];
    await wait(60);
    assert.deepEqual(h.log, seen, 'nothing runs after stop');
    assert.ok(!h.log.includes('html'), 'the steps behind the cancelled one never start');
  } finally { h.precompiler.stop(); }
});

test('disabled background precompilation does nothing until enabled', async () => {
  const h = harness({ enabled: false, idleMs: 5 });
  try {
    h.precompiler.observe('p1', 'tree-1', 'ready', 'main.tex');
    await wait(40);
    assert.deepEqual(h.log, []);
    h.setEnabled(true);
    await until(() => h.log.includes('source'));
    assert.deepEqual(h.log, ['pdf', 'compare', 'html', 'source']);
  } finally { h.precompiler.stop(); }
});
