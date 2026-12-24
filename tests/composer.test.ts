import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ComposerDraft,
  INITIAL_PROMPT_HISTORY_STATE,
  isCaretOnFirstLine,
  isCaretOnLastLine,
  isImeComposing,
  isInteractiveComposerTarget,
  resetPromptHistory,
  resolveComposerEscapeAction,
  reviewInstructions,
  sendsMessage,
  stepPromptHistory,
  taskTitle,
  unsentReviewFeedback,
  type Message,
} from '../src/web/composer.ts';

test('review submission includes accepted and rejected decisions, with confirmed delivery taking precedence', () => {
  const review = { state: 'done', round: 1, counts: { pending: 0, accepted: 1, rejected: 2, commented: 0 } };
  assert.equal(unsentReviewFeedback(null), 0);
  assert.equal(unsentReviewFeedback(review), 3);
  assert.equal(unsentReviewFeedback({ ...review, unsent: 0 }), 0);
  assert.equal(unsentReviewFeedback({ ...review, unsent: 1 }), 1);
  assert.match(reviewInstructions, /decisions and comments/);
  assert.match(reviewInstructions, /Preserve accepted changes and do not reintroduce rejected edits/);
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function setup() {
  const values = new Map<string, string>();
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
  let id = 0;
  const create = () => new ComposerDraft('draft', storage, () => String(++id));
  return { draft: create(), create, storage };
}

test('sending review feedback preserves the unsent draft and uses a separate request ID', async () => {
  const { draft, storage } = setup();
  draft.edit('My next revision');
  const messages: Message[] = [];
  await draft.submit('feedback', async message => { messages.push(message); });
  assert.deepEqual({ ...messages[0], requestKey: '' }, { text: '', requestKey: '', feedback: true });
  assert.equal(draft.text, 'My next revision');
  assert.equal(storage.getItem('draft'), 'My next revision');
  await draft.submit('draft', async message => { messages.push(message); });
  assert.notEqual(messages[0].requestKey, messages[1].requestKey);
  assert.equal(draft.text, '');
  assert.equal(storage.getItem('draft'), null);
});

test('typing during submission preserves new text and blocks duplicate sends', async () => {
  const { draft, storage } = setup();
  draft.edit('First instruction');
  const gate = deferred();
  let calls = 0;
  const pending = draft.submit('draft', async message => {
    calls++;
    assert.equal(message.text, 'First instruction');
    await gate.promise;
  });
  assert.equal(draft.sending, true);
  assert.equal(draft.getSnapshot().sendingSource, 'draft');
  draft.edit('Next instruction');
  assert.equal(await draft.submit('draft', async () => { calls++; }), false);
  gate.resolve();
  await pending;
  assert.equal(calls, 1);
  assert.equal(draft.sending, false);
  assert.equal(draft.getSnapshot().sendingSource, null);
  assert.equal(draft.text, 'Next instruction');
  assert.equal(storage.getItem('draft'), 'Next instruction');
});

test('a failed submission retains its text and reuses its request ID on retry', async () => {
  const { draft, storage } = setup();
  draft.edit('Keep my text');
  let failedKey = '';
  await assert.rejects(draft.submit('draft', async message => { failedKey = message.requestKey; throw new Error('Connection lost'); }), /Connection lost/);
  assert.equal(draft.sending, false);
  assert.equal(draft.text, 'Keep my text');
  assert.equal(storage.getItem('draft'), 'Keep my text');
  await draft.submit('draft', async message => { assert.equal(message.requestKey, failedKey); });
  assert.equal(draft.text, '');
});

test('a multi-megabyte draft keeps its retry ID across reload within browser storage quota', async () => {
  const durable = new Map<string, string>();
  let nextId = 0;
  const reload = () => {
    // Match browserStorage: writes beyond the quota are only kept in this tab.
    const fallback = new Map<string, string>();
    return new ComposerDraft('draft', {
      getItem: key => fallback.get(key) ?? durable.get(key) ?? null,
      setItem: (key, value) => {
        const next = new Map(durable).set(key, value);
        if ([...next].reduce((size, [k, v]) => size + k.length + v.length, 0) > 5 * 1024 * 1024) fallback.set(key, value);
        else { durable.set(key, value); fallback.delete(key); }
      },
      removeItem: key => { durable.delete(key); fallback.delete(key); },
    }, () => String(++nextId));
  };
  const text = 'x'.repeat(3_000_000) + '末尾请求';
  const draft = reload(); draft.edit(text);
  let requestKey = '';
  await assert.rejects(draft.submit('draft', async message => {
    assert.equal(message.text, text);
    requestKey = message.requestKey;
    throw new Error('Response lost');
  }), /Response lost/);
  assert.ok((durable.get('draft:request')?.length ?? Infinity) < 200);
  const reopened = reload();
  assert.equal(reopened.text, text);
  await reopened.submit('draft', async message => {
    assert.equal(message.text, text);
    assert.equal(message.requestKey, requestKey);
  });
  assert.equal(durable.has('draft:request'), false);
});

test('pending legacy requests retain their ID while migrating to compact records', async () => {
  const { draft, create, storage } = setup();
  const text = 'Please review the proof. '.repeat(1000);
  draft.edit(text);
  storage.setItem('draft:request', JSON.stringify({ signature: JSON.stringify([text.trim(), 'proofread', [], []]), id: 'legacy-request' }));
  await assert.rejects(draft.submit('draft', async message => {
    assert.equal(message.requestKey, 'legacy-request');
    throw new Error('Offline');
  }, 'proofread'), /Offline/);
  assert.ok(storage.getItem('draft:request')!.length < 200);
  await create().submit('draft', async message => assert.equal(message.requestKey, 'legacy-request'), 'proofread');
});

test('a late response cannot erase a draft saved after reopening the task', async () => {
  const { draft, create, storage } = setup();
  draft.edit('Previous instruction');
  const gate = deferred();
  const pending = draft.submit('draft', () => gate.promise);
  const reopened = create();
  reopened.edit('New instruction after switching tasks');
  gate.resolve();
  await pending;
  assert.equal(storage.getItem('draft'), 'New instruction after switching tasks');
});

test('an edited draft receives a new request ID after a failed request', async () => {
  const { draft } = setup();
  draft.edit('First instruction');
  let firstKey = '';
  await assert.rejects(draft.submit('draft', async message => { firstKey = message.requestKey; throw new Error('Offline'); }));
  draft.edit('Revised instruction');
  await draft.submit('draft', async message => { assert.notEqual(message.requestKey, firstKey); });
});

test('new task titles use the first line of the prompt', () => {
  assert.equal(taskTitle('\n  Shorten the introduction.\nKeep the citations.'), 'Shorten the introduction');
  assert.equal(taskTitle('## Tighten   the abstract'), 'Tighten the abstract');
  assert.equal(taskTitle('   '), 'Untitled task');
  const long = taskTitle('Rewrite the related work section so that it compares our method with every baseline in the evaluation and explains the differences');
  assert.ok(long.length <= 81 && long.endsWith('…') && !long.includes('  '));
  assert.equal(long, 'Rewrite the related work section so that it compares our method with every…');
});

test('Enter sends from a hardware keyboard but never while composing text', () => {
  const key = { key: 'Enter', shiftKey: false, altKey: false, metaKey: false, ctrlKey: false, isComposing: false };
  assert.equal(sendsMessage(key, false), true);
  assert.equal(sendsMessage({ ...key, shiftKey: true }, false), false);
  assert.equal(sendsMessage(key, true), false);
  assert.equal(sendsMessage({ ...key, metaKey: true }, true), true);
  assert.equal(sendsMessage({ ...key, ctrlKey: true }, false), true);
  assert.equal(sendsMessage({ ...key, isComposing: true }, false), false);
  assert.equal(sendsMessage({ ...key, keyCode: 229 }, false), false);
  assert.equal(sendsMessage({ ...key, key: 'a' }, false), false);
  // Mod+Enter preference requires Cmd/Ctrl+Enter so plain Enter inserts a newline.
  assert.equal(sendsMessage(key, false, 'mod-enter'), false);
  assert.equal(sendsMessage({ ...key, shiftKey: true }, false, 'mod-enter'), false);
  assert.equal(sendsMessage({ ...key, metaKey: true }, false, 'mod-enter'), true);
  assert.equal(sendsMessage({ ...key, ctrlKey: true }, false, 'mod-enter'), true);
  assert.equal(sendsMessage({ ...key, metaKey: true, isComposing: true }, false, 'mod-enter'), false);
});

test('a skill can run without text, and a draft without a skill cannot', async () => {
  const { draft } = setup();
  const messages: Message[] = [];
  assert.equal(await draft.submit('draft', async message => { messages.push(message); }), false);
  assert.equal(await draft.submit('draft', async message => { messages.push(message); }, 'proofread'), true);
  assert.equal(messages[0].skill, 'proofread');
  assert.equal(messages[0].text, '');
});

test('quoted notes send without text, and an edited note gets a new retry identity', async () => {
  const { draft, create } = setup();
  const notes = [{ where: 'Round 1 · Before · main.tex:2', quote: 'Original', comment: 'Keep this term.', anchor: { round: 1, sources: [{ file: 'main.tex', lines: [2, 2] as [number, number] }] } }];
  let previous: Message | undefined;
  await assert.rejects(draft.submit('draft', async message => { previous = message; throw new Error('Offline'); }, undefined, [], notes));
  assert.equal(previous!.text, ''); assert.deepEqual(previous!.notes, notes);
  const reopened = create();
  await assert.rejects(reopened.submit('draft', async message => { assert.deepEqual(message, previous); throw new Error('Offline'); }, undefined, [], notes));
  await reopened.submit('draft', async message => { assert.notEqual(message.requestKey, previous!.requestKey); }, undefined, [], [{ ...notes[0], comment: 'Clarify this instead.' }]);
});

test('feedback-only retry identity survives reload without consuming typed instructions', async () => {
  const { draft, create } = setup(); draft.edit('Next instruction');
  let key: string | undefined;
  await assert.rejects(draft.submit('feedback', async message => { key = message.requestKey; throw new Error('Offline'); }));
  const reopened = create();
  await reopened.submit('feedback', async message => assert.equal(message.requestKey, key));
  assert.equal(reopened.text, 'Next instruction');
});

test('isCaretOnFirstLine and isCaretOnLastLine handle single-line, multi-line, and boundary offsets', () => {
  assert.equal(isCaretOnFirstLine('', 0), true);
  assert.equal(isCaretOnLastLine('', 0), true);

  const single = 'Tighten the introduction';
  assert.equal(isCaretOnFirstLine(single, 0), true);
  assert.equal(isCaretOnFirstLine(single, 10), true);
  assert.equal(isCaretOnFirstLine(single, single.length), true);
  assert.equal(isCaretOnLastLine(single, 0), true);
  assert.equal(isCaretOnLastLine(single, 10), true);
  assert.equal(isCaretOnLastLine(single, single.length), true);

  const multi = 'Line one\nLine two\nLine three';
  // Positions 0..8 are on line 1 (8 is right before the first \n).
  assert.equal(isCaretOnFirstLine(multi, 0), true);
  assert.equal(isCaretOnFirstLine(multi, 8), true);
  assert.equal(isCaretOnFirstLine(multi, 9), false);
  assert.equal(isCaretOnFirstLine(multi, multi.length), false);

  // Positions 18..end are on line 3 (17 is the second \n, 18 is 'L' of Line three).
  assert.equal(isCaretOnLastLine(multi, 0), false);
  assert.equal(isCaretOnLastLine(multi, 17), false);
  assert.equal(isCaretOnLastLine(multi, 18), true);
  assert.equal(isCaretOnLastLine(multi, multi.length), true);

  // Out-of-bounds positions clamp cleanly.
  assert.equal(isCaretOnFirstLine(multi, -5), true);
  assert.equal(isCaretOnLastLine(multi, 999), true);
});

test('stepPromptHistory navigates backward/forward, preserves live draft, clamps oldest, and resets on edit', () => {
  const entries = ['First prompt', 'Second prompt', 'Third prompt'];

  // Empty history or inactive ArrowDown returns null.
  assert.equal(stepPromptHistory({ direction: 'backward', state: INITIAL_PROMPT_HISTORY_STATE, value: 'draft', entries: [] }), null);
  assert.equal(stepPromptHistory({ direction: 'forward', state: INITIAL_PROMPT_HISTORY_STATE, value: 'draft', entries }), null);

  // Backward saves in-progress draft and recalls newest entry.
  const step1 = stepPromptHistory({ direction: 'backward', state: INITIAL_PROMPT_HISTORY_STATE, value: 'My draft', entries });
  assert.ok(step1);
  assert.equal(step1.value, 'Third prompt');
  assert.equal(step1.changed, true);

  // Continue backward to second and first, then clamp at oldest boundary.
  const step2 = stepPromptHistory({ direction: 'backward', state: step1.state, value: step1.value, entries });
  assert.ok(step2);
  assert.equal(step2.value, 'Second prompt');
  assert.equal(step2.changed, true);

  const step3 = stepPromptHistory({ direction: 'backward', state: step2.state, value: step2.value, entries });
  assert.ok(step3);
  assert.equal(step3.value, 'First prompt');
  assert.equal(step3.changed, true);

  const clamped = stepPromptHistory({ direction: 'backward', state: step3.state, value: step3.value, entries });
  assert.ok(clamped);
  assert.equal(clamped.value, 'First prompt');
  assert.equal(clamped.changed, false);

  // Step forward back to newest, then one more restores the saved draft and resets state.
  const fwd1 = stepPromptHistory({ direction: 'forward', state: clamped.state, value: clamped.value, entries });
  assert.equal(fwd1?.value, 'Second prompt');
  const fwd2 = stepPromptHistory({ direction: 'forward', state: fwd1!.state, value: fwd1!.value, entries });
  assert.equal(fwd2?.value, 'Third prompt');
  const restored = stepPromptHistory({ direction: 'forward', state: fwd2!.state, value: fwd2!.value, entries });
  assert.ok(restored);
  assert.equal(restored.value, 'My draft');
  assert.equal(restored.changed, true);
  assert.deepEqual(restored.state, resetPromptHistory());

  // Manual edit while browsing exits history mode so ArrowDown does not discard edits.
  const recalled = stepPromptHistory({ direction: 'backward', state: INITIAL_PROMPT_HISTORY_STATE, value: '', entries });
  assert.equal(recalled?.value, 'Third prompt');
  assert.equal(stepPromptHistory({ direction: 'forward', state: recalled!.state, value: 'Third prompt edited', entries }), null);

  // Draft equal to newest entry skips duplicate on first ArrowUp and returns cleanly on ArrowDown.
  const skipDup = stepPromptHistory({ direction: 'backward', state: INITIAL_PROMPT_HISTORY_STATE, value: 'Third prompt', entries });
  assert.equal(skipDup?.value, 'Second prompt');
  const backToDup = stepPromptHistory({ direction: 'forward', state: skipDup!.state, value: skipDup!.value, entries });
  assert.equal(backToDup?.value, 'Third prompt');
});

test('IME composition guard and Escape hierarchy protect CJK input and user drafts', () => {
  assert.equal(isImeComposing({ isComposing: false, keyCode: 13 }), false);
  assert.equal(isImeComposing({ isComposing: true, keyCode: 13 }), true);
  assert.equal(isImeComposing({ isComposing: false, keyCode: 229 }), true);

  // Composing blocks Escape completely.
  assert.equal(resolveComposerEscapeAction({ composing: true, menuOpen: true, editingQueued: true }), 'none');
  // Skill menu takes priority over queued edit cancel.
  assert.equal(resolveComposerEscapeAction({ composing: false, menuOpen: true, editingQueued: true }), 'close-menu');
  // Without menu open, Escape cancels queued edit.
  assert.equal(resolveComposerEscapeAction({ composing: false, menuOpen: false, editingQueued: true }), 'cancel-edit');
  // Normal typing state returns 'none' so user drafts are never lost.
  assert.equal(resolveComposerEscapeAction({ composing: false, menuOpen: false, editingQueued: false }), 'none');
});

test('isInteractiveComposerTarget identifies interactive controls, popovers, and cards vs empty card padding', () => {
  const fakeButton = { closest: (sel: string) => sel.includes('button') ? {} : null };
  const fakePopoverHeader = { closest: (sel: string) => sel.includes('[popover]') ? {} : null };
  const fakeReviewDraft = { closest: (sel: string) => sel.includes('.review-draft') ? {} : null };
  const fakeSkillChip = { closest: (sel: string) => sel.includes('.skill-chip') ? {} : null };
  const fakePadding = { closest: () => null };
  const fakeTextNodeInLink = { parentElement: { closest: (sel: string) => sel.includes('a,') ? {} : null } };
  assert.equal(isInteractiveComposerTarget(fakeButton as unknown as EventTarget), true);
  assert.equal(isInteractiveComposerTarget(fakePopoverHeader as unknown as EventTarget), true);
  assert.equal(isInteractiveComposerTarget(fakeReviewDraft as unknown as EventTarget), true);
  assert.equal(isInteractiveComposerTarget(fakeSkillChip as unknown as EventTarget), true);
  assert.equal(isInteractiveComposerTarget(fakePadding as unknown as EventTarget), false);
  assert.equal(isInteractiveComposerTarget(fakeTextNodeInLink as unknown as EventTarget), true);
  assert.equal(isInteractiveComposerTarget(null), false);
});
