import assert from 'node:assert/strict';
import test from 'node:test';
import type { TimelineItem } from '../src/shared.ts';
import {
  deriveTimelineMinimapItems,
  resolveTimelineMinimapHeightStyle,
  resolveTimelineMinimapIndexFromPointer,
  resolveTimelineMinimapMarkCount,
  resolveTimelineMinimapMarkIndex,
  resolveTimelineMinimapTopPercent,
  resolveVisibleTurnState,
  stripMarkdownPreview,
} from '../src/web/timeline-minimap.ts';

function item(partial: Partial<TimelineItem> & Pick<TimelineItem, 'id' | 'type' | 'text'>): TimelineItem {
  return {
    taskId: 'task-1',
    createdAt: 1000,
    ...partial,
  };
}

test('stripMarkdownPreview removes markdown syntax and collapses whitespace', () => {
  const input = '## Summary\n\nUpdated **Theorem 2** in [`proofs.tex`](https://example.com) with `Lyapunov` bound.\n\n```tex\n\\alpha + \\beta\n```\n- First item\n- Second item';
  const result = stripMarkdownPreview(input);
  assert.equal(
    result,
    'Summary Updated Theorem 2 in proofs.tex with Lyapunov bound. \\alpha + \\beta First item Second item',
  );
  assert.ok(stripMarkdownPreview('a '.repeat(200), 60).endsWith('…'));
  assert.ok(stripMarkdownPreview('a '.repeat(200), 60).length <= 61);
  // Mid-stream unclosed code fence must not leak raw backticks.
  assert.equal(stripMarkdownPreview('Streaming fix:\n```ts\nconst x = 1;'), 'Streaming fix: const x = 1;');
});

test('deriveTimelineMinimapItems pairs each top-level user turn with its final assistant reply', () => {
  const items: TimelineItem[] = [
    item({ id: 'u1', type: 'user', text: 'Tighten **Section 2** proof.' }),
    item({ id: 't1', type: 'command', text: 'latexmk -pdf main.tex' }),
    item({ id: 't1-child', type: 'assistant', parent: 't1', text: 'Nested worker output must be ignored.' }),
    item({ id: 'a1a', type: 'assistant', text: 'First draft reply.' }),
    item({ id: 'a1b', type: 'assistant', text: 'Final **polished** reply for turn 1.' }),
    item({
      id: 'u2',
      type: 'user',
      text: '',
      meta: {
        notes: [{ where: 'Page 2', quote: 'Assumption 1', comment: 'Clarify step size bound' }],
      },
    }),
    item({ id: 'a2', type: 'assistant', text: 'Clarified Assumption 1 in Section 2.' }),
    item({
      id: 'u3',
      type: 'user',
      text: '',
      meta: { build: { error: 'Undefined control sequence \\foo', details: [] } },
    }),
    item({ id: 'r3', type: 'reviewOutput', text: 'Hidden review output' }),
    item({
      id: 'u4',
      type: 'user',
      text: '',
      meta: { sendsFeedback: true },
    }),
    item({ id: 'a4', type: 'assistant', text: 'Applied review feedback.' }),
  ];

  const derived = deriveTimelineMinimapItems(items);
  assert.equal(derived.length, 4);
  assert.deepEqual(derived[0], {
    id: 'u1',
    userText: 'Tighten Section 2 proof.',
    assistantText: 'Final polished reply for turn 1.',
  });
  assert.deepEqual(derived[1], {
    id: 'u2',
    userText: 'Clarify step size bound',
    assistantText: 'Clarified Assumption 1 in Section 2.',
  });
  assert.deepEqual(derived[2], {
    id: 'u3',
    userText: 'Build failed: Undefined control sequence \\foo',
    assistantText: null,
  });
  assert.deepEqual(derived[3], {
    id: 'u4',
    userText: 'Review feedback',
    assistantText: 'Applied review feedback.',
  });
});

test('minimap geometry, density grouping, and pointer mapping stay bounded', () => {
  assert.equal(resolveTimelineMinimapHeightStyle(20), 'min(152px, max(64px, calc(100% - 160px)))');
  assert.equal(resolveTimelineMinimapTopPercent(0, 5), 0);
  assert.equal(resolveTimelineMinimapTopPercent(2, 5), 50);
  assert.equal(resolveTimelineMinimapTopPercent(4, 5), 100);

  // Rail tall enough for 1:1 marks
  assert.equal(resolveTimelineMinimapMarkCount(10, 200), 10);
  // Tight rail collapses marks to maintain >= 5px spacing
  assert.equal(resolveTimelineMinimapMarkCount(60, 100), 21);
  assert.equal(resolveTimelineMinimapMarkIndex(0, 60, 21), 0);
  assert.equal(resolveTimelineMinimapMarkIndex(59, 60, 21), 20);
  assert.equal(resolveTimelineMinimapMarkIndex(30, 60, 21), 10);

  // Pointer mapping clamps cleanly outside top/bottom
  assert.equal(resolveTimelineMinimapIndexFromPointer({ itemCount: 10, railTop: 100, railHeight: 180, pointerY: 50 }), 0);
  assert.equal(resolveTimelineMinimapIndexFromPointer({ itemCount: 10, railTop: 100, railHeight: 180, pointerY: 190 }), 5);
  assert.equal(resolveTimelineMinimapIndexFromPointer({ itemCount: 10, railTop: 100, railHeight: 180, pointerY: 400 }), 9);
  assert.equal(resolveTimelineMinimapIndexFromPointer({ itemCount: 0, railTop: 100, railHeight: 180, pointerY: 150 }), null);
});

test('resolveVisibleTurnState keeps long replies lit and anchors currentIndex accurately', () => {
  const spans = [
    { top: -900, bottom: -400 },
    { top: -400, bottom: 260 }, // long reply spanning viewport top
    { top: 260, bottom: 620 }, // user prompt visible inside viewport
    { top: 620, bottom: 1100 },
  ];

  // Viewport [0, 500]: turns 1 and 2 intersect; turn 2 is the first visible user prompt.
  const mid = resolveVisibleTurnState(spans, 0, 500);
  assert.deepEqual(mid.visibleIndices, [false, true, true, false]);
  assert.equal(mid.currentIndex, 2);

  // Viewport [0, 200]: only turn 1's long reply spans the viewport; currentIndex falls back to 1.
  const readingLongReply = resolveVisibleTurnState(spans, 0, 200);
  assert.deepEqual(readingLongReply.visibleIndices, [false, true, false, false]);
  assert.equal(readingLongReply.currentIndex, 1);
});
