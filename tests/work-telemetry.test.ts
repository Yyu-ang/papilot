import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildSettledTaskVisit,
  deriveUnreadBoundaryItemId,
  isTimelineLaggingVisitSnapshot,
  readTaskVisit,
  visitStorageKey,
  writeTaskVisit,
  type VisitStorageLike,
} from '../src/web/visit-watermark.ts';
import {
  deriveActiveStepLabel,
  deriveActiveTurnStartMs,
  deriveWorkGroupDuration,
  extractCommandProgram,
  formatElapsedDuration,
  type TelemetryTimelineItem,
} from '../src/web/work-telemetry.ts';

function memoryStorage(initial: Record<string, string> = {}): VisitStorageLike {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: key => {
      map.delete(key);
    },
  };
}

function makeItem(overrides: Partial<TelemetryTimelineItem> & { id: string; type: string }): TelemetryTimelineItem {
  return {
    taskId: 'task-1',
    text: '',
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('formatElapsedDuration', () => {
  it('formats sub-second, seconds, minutes+seconds, and hours+minutes consistently', () => {
    assert.equal(formatElapsedDuration(-250), '<1s');
    assert.equal(formatElapsedDuration(0), '<1s');
    assert.equal(formatElapsedDuration(450), '<1s');
    assert.equal(formatElapsedDuration(999), '<1s');
    assert.equal(formatElapsedDuration(1_000), '1s');
    assert.equal(formatElapsedDuration(14_400), '14s');
    assert.equal(formatElapsedDuration(59_999), '59s');
    assert.equal(formatElapsedDuration(60_000), '1m 00s');
    assert.equal(formatElapsedDuration(65_000), '1m 05s');
    assert.equal(formatElapsedDuration(84_000), '1m 24s');
    assert.equal(formatElapsedDuration(3_599_000), '59m 59s');
    assert.equal(formatElapsedDuration(3_600_000), '1h 00m');
    assert.equal(formatElapsedDuration(3_720_000), '1h 02m');
    assert.equal(formatElapsedDuration(Number.NaN), '<1s');
  });
});

describe('deriveActiveTurnStartMs', () => {
  const base = 1_750_000_000_000;

  it('uses the last user message createdAt during a normal turn', () => {
    const items = [
      makeItem({ id: 'u1', type: 'user', createdAt: base }),
      makeItem({ id: 'task-1:t1:a1', type: 'assistant', status: 'completed', text: 'Done', createdAt: base + 10_000 }),
      makeItem({ id: 'u2', type: 'user', createdAt: base + 30_000 }),
      makeItem({ id: 'task-1:t2:cmd1', type: 'command', status: 'inProgress', text: 'pdflatex main.tex', createdAt: base + 32_000 }),
    ];
    assert.equal(
      deriveActiveTurnStartMs(items, { createdAt: base - 1000, updatedAt: base + 35_000 }),
      base + 30_000,
    );
  });

  it('uses the first active turn item when no user message exists', () => {
    const items = [
      makeItem({ id: 'task-1:t1:cmd1', type: 'command', status: 'inProgress', text: 'latexmk', createdAt: base + 5_000 }),
    ];
    assert.equal(
      deriveActiveTurnStartMs(items, { createdAt: base, updatedAt: base + 9_000 }),
      base + 5_000,
    );
  });

  it('anchors to the running retry turn when a completed assistant reply sits after the last user message', () => {
    const items = [
      makeItem({ id: 'u1', type: 'user', createdAt: base }),
      makeItem({ id: 'task-1:t1:a1', type: 'assistant', status: 'completed', text: 'First try', createdAt: base + 12_000 }),
      makeItem({ id: 'task-1:t2:cmd1', type: 'command', status: 'inProgress', text: 'pdflatex main.tex', createdAt: base + 60_000 }),
    ];
    assert.equal(
      deriveActiveTurnStartMs(items, { createdAt: base, updatedAt: base + 61_000 }),
      base + 60_000,
    );
  });

  it('prefers task.updatedAt during retry thinking state before any inProgress item starts', () => {
    const items = [
      makeItem({ id: 'u1', type: 'user', createdAt: base }),
      makeItem({ id: 'task-1:t1:a1', type: 'assistant', status: 'completed', text: 'First try', createdAt: base + 12_000 }),
    ];
    assert.equal(
      deriveActiveTurnStartMs(items, { createdAt: base, updatedAt: base + 180_000 }),
      base + 180_000,
    );
  });

  it('ignores mid-turn steer user messages so steering does not reset the elapsed timer to 0s', () => {
    const items = [
      makeItem({ id: 'u1', type: 'user', createdAt: base }),
      makeItem({ id: 'task-1:t1:cmd1', type: 'command', status: 'completed', text: 'pdflatex main.tex', createdAt: base + 10_000 }),
      makeItem({ id: 'u-steer', type: 'user', createdAt: base + 25_000, meta: { intent: 'steer' } }),
      makeItem({ id: 'task-1:t1:cmd2', type: 'command', status: 'inProgress', text: 'biber main', createdAt: base + 27_000 }),
    ];
    assert.equal(
      deriveActiveTurnStartMs(items, { createdAt: base - 1000, updatedAt: base + 30_000 }),
      base,
    );
  });

  it('falls back to task.updatedAt when timeline has no items', () => {
    assert.equal(
      deriveActiveTurnStartMs([], { createdAt: base, updatedAt: base + 4_000 }),
      base + 4_000,
    );
  });
});

describe('deriveActiveStepLabel & extractCommandProgram', () => {
  it('extracts program names cleanly from shell-wrapped and chained commands', () => {
    assert.equal(extractCommandProgram("/bin/zsh -lc 'pdflatex -interaction=nonstopmode main.tex'"), 'pdflatex');
    assert.equal(extractCommandProgram('cd /tmp/paper && TEXINPUTS=.: latexmk -pdf main.tex'), 'latexmk');
    assert.equal(extractCommandProgram('/usr/local/bin/biber main'), 'biber');
    assert.equal(extractCommandProgram('   '), null);
  });

  it('derives Running/Editing/Reading/Compiling labels for active tool items', () => {
    const root = '/tmp/paper';
    assert.equal(
      deriveActiveStepLabel([
        makeItem({ id: 'c1', type: 'command', status: 'inProgress', text: "/bin/zsh -lc 'pdflatex main.tex'" }),
      ], root),
      'Running pdflatex',
    );
    assert.equal(
      deriveActiveStepLabel([
        makeItem({ id: 'f1', type: 'files', status: 'inProgress', text: '/tmp/paper/main.tex' }),
      ], root),
      'Editing main.tex',
    );
    assert.equal(
      deriveActiveStepLabel([
        makeItem({ id: 'f2', type: 'files', status: 'inProgress', text: '/tmp/paper/main.tex\n/tmp/paper/refs.bib' }),
      ], root),
      'Editing 2 files',
    );
    assert.equal(
      deriveActiveStepLabel([
        makeItem({ id: 't1', type: 'tool', status: 'inProgress', text: 'build', tool: { kind: 'build' } }),
      ], root),
      'Compiling the document',
    );
    assert.equal(
      deriveActiveStepLabel([
        makeItem({ id: 't2', type: 'tool', status: 'inProgress', text: 'read', tool: { kind: 'read', target: '/tmp/paper/sections/intro.tex' } }),
      ], root),
      'Reading sections/intro.tex',
    );
  });

  it('returns null when no tool item is inProgress', () => {
    const items = [
      makeItem({ id: 'u1', type: 'user', text: 'Check theorem 2' }),
      makeItem({ id: 'c1', type: 'command', status: 'completed', text: 'pdflatex main.tex' }),
      makeItem({ id: 'a1', type: 'assistant', status: 'inProgress', text: 'Working...' }),
    ];
    assert.equal(deriveActiveStepLabel(items, '/tmp/paper'), null);
  });
});

describe('deriveWorkGroupDuration', () => {
  const t0 = 1_750_000_000_000;

  it('uses completedAt when present on completed items', () => {
    const items = [
      makeItem({ id: 'task-1:t1:i1', type: 'files', status: 'completed', createdAt: t0, completedAt: t0 + 12_000 }),
      makeItem({ id: 'task-1:t1:i2', type: 'command', status: 'completed', createdAt: t0 + 15_000, completedAt: t0 + 42_000 }),
    ];
    const result = deriveWorkGroupDuration(items, {
      nextItem: makeItem({ id: 'task-1:t1:a1', type: 'assistant', createdAt: t0 + 90_000 }),
    });
    assert.deepEqual(result, { durationMs: 42_000, running: false, startMs: t0 });
  });

  it('uses the following same-turn assistant createdAt when items omit completedAt', () => {
    const items = [
      makeItem({ id: 'task-1:t1:i1', type: 'files', status: 'completed', createdAt: t0 }),
      makeItem({ id: 'task-1:t1:i2', type: 'command', status: 'completed', createdAt: t0 + 18_000 }),
    ];
    const nextAssistant = makeItem({ id: 'task-1:t1:a1', type: 'assistant', createdAt: t0 + 42_000 });
    assert.deepEqual(
      deriveWorkGroupDuration(items, { nextItem: nextAssistant }),
      { durationMs: 42_000, running: false, startMs: t0 },
    );
    assert.deepEqual(
      deriveWorkGroupDuration(items, { nextAssistantCreatedAt: t0 + 42_000 }),
      { durationMs: 42_000, running: false, startMs: t0 },
    );
  });

  it('uses nextItem/nextAssistantCreatedAt for mixed completedAt items when the latest item lacks completedAt', () => {
    const items = [
      makeItem({ id: 'task-1:t1:i1', type: 'files', status: 'completed', createdAt: t0, completedAt: t0 + 5_000 }),
      makeItem({ id: 'task-1:t1:i2', type: 'command', status: 'completed', createdAt: t0 + 10_000 }),
    ];
    const nextAssistant = makeItem({ id: 'task-1:t1:a1', type: 'assistant', createdAt: t0 + 42_000 });
    assert.deepEqual(
      deriveWorkGroupDuration(items, { nextItem: nextAssistant }),
      { durationMs: 42_000, running: false, startMs: t0 },
    );
    assert.deepEqual(
      deriveWorkGroupDuration(items, { nextAssistantCreatedAt: t0 + 42_000 }),
      { durationMs: 42_000, running: false, startMs: t0 },
    );

    // When the latest item itself carries completedAt >= maxCreatedAt, honor completedAt instead of nextAssistantCreatedAt.
    const latestHasCompleted = [
      makeItem({ id: 'task-1:t1:i1', type: 'files', status: 'completed', createdAt: t0 }),
      makeItem({ id: 'task-1:t1:i2', type: 'command', status: 'completed', createdAt: t0 + 15_000, completedAt: t0 + 30_000 }),
    ];
    assert.deepEqual(
      deriveWorkGroupDuration(latestHasCompleted, { nextAssistantCreatedAt: t0 + 90_000 }),
      { durationMs: 30_000, running: false, startMs: t0 },
    );
  });

  it('ignores a following assistant item from a different turn and falls back to last item createdAt', () => {
    const items = [
      makeItem({ id: 'task-1:t1:i1', type: 'files', status: 'completed', createdAt: t0 }),
      makeItem({ id: 'task-1:t1:i2', type: 'command', status: 'completed', createdAt: t0 + 15_000 }),
    ];
    const nextDifferentTurn = makeItem({ id: 'task-1:t2:a1', type: 'assistant', createdAt: t0 + 120_000 });
    assert.deepEqual(
      deriveWorkGroupDuration(items, { nextItem: nextDifferentTurn }),
      { durationMs: 15_000, running: false, startMs: t0 },
    );
  });

  it('omits completed duration when elapsed time is shorter than 1s', () => {
    const items = [
      makeItem({ id: 'task-1:t1:i1', type: 'tool', status: 'completed', createdAt: t0 }),
      makeItem({ id: 'task-1:t1:i2', type: 'tool', status: 'completed', createdAt: t0 + 600 }),
    ];
    assert.deepEqual(deriveWorkGroupDuration(items), { durationMs: null, running: false, startMs: t0 });
  });

  it('reports running state with live startMs and includes nested child steps', () => {
    const parent = makeItem({ id: 'task-1:t1:w1', type: 'tool', status: 'inProgress', createdAt: t0 + 2_000 });
    const child = makeItem({ id: 'task-1:t1:c1', type: 'command', status: 'inProgress', createdAt: t0 + 5_000, parent: parent.id });
    const allSteps = new Map<string, TelemetryTimelineItem[]>([[parent.id, [child]]]);
    assert.deepEqual(
      deriveWorkGroupDuration([parent], { allSteps, nowMs: t0 + 16_000 }),
      { durationMs: 14_000, running: true, startMs: t0 + 2_000 },
    );
  });
});

describe('visit watermark boundary & persistence', () => {
  const t0 = 1_750_000_000_000;
  const items = [
    makeItem({ id: 'u1', type: 'user', text: 'Polish introduction', createdAt: t0 }),
    makeItem({ id: 'a1', type: 'assistant', text: 'Updated intro.', createdAt: t0 + 5_000 }),
    makeItem({ id: 'u2', type: 'user', text: 'Now check equations', createdAt: t0 + 20_000 }),
    makeItem({ id: 'cmd1', type: 'command', status: 'completed', text: 'pdflatex main.tex', createdAt: t0 + 22_000 }),
    makeItem({ id: 'a2', type: 'assistant', text: 'Equations verified.', createdAt: t0 + 35_000 }),
    makeItem({ id: 'a3', type: 'assistant', text: 'Also fixed typo in Eq. 4.', createdAt: t0 + 40_000 }),
  ];

  it('returns null on a brand-new task with no prior visit record', () => {
    assert.equal(deriveUnreadBoundaryItemId(items, null), null);
  });

  it('returns the first unread assistant message when returning after new messages arrive', () => {
    const priorVisit = { visitedAt: t0 + 10_000, lastSeenItemId: 'a1' };
    assert.equal(deriveUnreadBoundaryItemId(items, priorVisit), 'a2');
  });

  it('treats lastSeenItemId as authoritative under positive browser clock skew (+15s ahead of server)', () => {
    // Browser clock was +15s ahead of server timestamps when settling after `a1`,
    // so `visitedAt` is already later than `a2.createdAt` even though `a2` arrived after `a1`.
    const skewedItems = [
      makeItem({ id: 'u1', type: 'user', text: 'Check intro', createdAt: t0 }),
      makeItem({ id: 'a1', type: 'assistant', text: 'Intro checked.', createdAt: t0 + 5_000 }),
      makeItem({ id: 'a2', type: 'assistant', text: 'Follow-up note.', createdAt: t0 + 12_000 }),
    ];
    const skewedVisit = { visitedAt: t0 + 20_000, lastSeenItemId: 'a1' };
    assert.equal(deriveUnreadBoundaryItemId(skewedItems, skewedVisit), 'a2');
  });

  it('detects when cached timeline items lag behind task.updatedAt relative to a visit snapshot', () => {
    const cachedItems = items.slice(0, 2); // u1 (t0), a1 (t0 + 5s)
    const snapshot = { visitedAt: t0 + 10_000, lastSeenItemId: 'a1' };
    assert.equal(isTimelineLaggingVisitSnapshot(cachedItems, snapshot, t0 + 35_000), true);
    assert.equal(isTimelineLaggingVisitSnapshot(cachedItems, snapshot, t0 + 8_000), false);
    assert.equal(isTimelineLaggingVisitSnapshot(items, snapshot, t0 + 35_000), false);
    assert.equal(isTimelineLaggingVisitSnapshot(cachedItems, null, t0 + 35_000), false);
  });

  it('excludes nested child assistant items (parent set) from top-level unread boundary', () => {
    const nestedItems = [
      makeItem({ id: 'u1', type: 'user', text: 'Run delegation', createdAt: t0 }),
      makeItem({ id: 'a1', type: 'assistant', text: 'Starting.', createdAt: t0 + 5_000 }),
      makeItem({ id: 'worker-1', type: 'tool', status: 'completed', text: 'delegate', createdAt: t0 + 20_000 }),
      makeItem({ id: 'worker-a1', type: 'assistant', text: 'Nested subagent note', createdAt: t0 + 25_000, parent: 'worker-1' }),
      makeItem({ id: 'a2', type: 'assistant', text: 'Top-level summary.', createdAt: t0 + 35_000 }),
    ];
    const priorVisit = { visitedAt: t0 + 10_000, lastSeenItemId: 'a1' };
    assert.equal(deriveUnreadBoundaryItemId(nestedItems, priorVisit), 'a2');
  });

  it('returns null when there is no prior seen history before the assistant message', () => {
    const assistantOnly = [
      makeItem({ id: 'a1', type: 'assistant', text: 'Hello!', createdAt: t0 + 5_000 }),
    ];
    assert.equal(deriveUnreadBoundaryItemId(assistantOnly, { visitedAt: t0 }), null);
  });

  it('returns null when the task was already read through the latest assistant message', () => {
    const readVisit = { visitedAt: t0 + 45_000, lastSeenItemId: 'a3' };
    assert.equal(deriveUnreadBoundaryItemId(items, readVisit), null);
  });

  it('persists visits monotonically and clears unread boundary on leaving and returning', () => {
    const store = memoryStorage();
    const taskId = 'task-visit-1';

    // Initial visit after turn 1
    writeTaskVisit(taskId, { visitedAt: t0 + 10_000, lastSeenItemId: 'a1' }, store);
    assert.equal(store.getItem(visitStorageKey(taskId)), JSON.stringify({ visitedAt: t0 + 10_000, lastSeenItemId: 'a1' }));

    // Attempting to move visit backwards is ignored
    writeTaskVisit(taskId, { visitedAt: t0 + 2_000, lastSeenItemId: 'u1' }, store);
    assert.deepEqual(readTaskVisit(taskId, store), { visitedAt: t0 + 10_000, lastSeenItemId: 'a1' });

    // Returning after turn 2 arrives shows unread divider before a2
    const onOpenSnapshot = readTaskVisit(taskId, store);
    assert.equal(deriveUnreadBoundaryItemId(items, onOpenSnapshot), 'a2');

    // Viewing near bottom settles storage for the next visit without mutating onOpenSnapshot
    const settled = buildSettledTaskVisit(items, t0 + 50_000);
    assert.deepEqual(settled, { visitedAt: t0 + 50_000, lastSeenItemId: 'a3' });
    writeTaskVisit(taskId, settled!, store);

    // Current view still sees a2 from its captured snapshot
    assert.equal(deriveUnreadBoundaryItemId(items, onOpenSnapshot), 'a2');

    // Leaving and returning reads the settled record and clears the divider
    const onReturnSnapshot = readTaskVisit(taskId, store);
    assert.equal(deriveUnreadBoundaryItemId(items, onReturnSnapshot), null);

    // A later unread assistant message after leaving triggers the divider again
    const laterItems = [
      ...items,
      makeItem({ id: 'a4', type: 'assistant', text: 'Compile finished cleanly.', createdAt: t0 + 90_000 }),
    ];
    assert.equal(deriveUnreadBoundaryItemId(laterItems, onReturnSnapshot), 'a4');
  });

  it('reads plain numeric timestamps and ignores corrupted storage entries', () => {
    const store = memoryStorage({
      [visitStorageKey('numeric-task')]: String(t0 + 10_000),
      [visitStorageKey('broken-task')]: '{not-valid-json',
    });
    assert.deepEqual(readTaskVisit('numeric-task', store), { visitedAt: t0 + 10_000 });
    assert.equal(readTaskVisit('broken-task', store), null);
  });
});
