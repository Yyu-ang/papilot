import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ComposerDraft,
  type Message,
} from '../src/web/composer.ts';
import {
  ComposerStashStore,
  MAX_STASH_ENTRIES,
  hasStashableContent,
  isStashShortcut,
  stashEntrySnippet,
  type StashStorage,
} from '../src/web/composer-stash.ts';
import {
  COLLAPSE_MIN_LINES,
  COLLAPSE_MIN_SCROLL_UP_PX,
  COLLAPSE_MIN_TEXTAREA_HEIGHT_PX,
  collapsedDraftPreviewText,
  countDraftLines,
  isTallComposerDraft,
  shouldAutoCollapseComposer,
} from '../src/web/composer-collapse.tsx';
import {
  PASTED_TEXT_CHAR_THRESHOLD,
  PASTED_TEXT_LINE_THRESHOLD,
  PastedTextDraft,
  countPastedLines,
  formatPastedSize,
  inlinePastedChunkIntoDraft,
  isPasteAsPlainTextShortcut,
  joinDraftWithPastedText,
  pastedChunkSummary,
  shouldChipPastedText,
} from '../src/web/composer-pasted.ts';

function memoryStorage(): StashStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value); },
    removeItem: key => { map.delete(key); },
  };
}

test('ComposerStashStore supports CRUD, dedup, swap-on-restore, cap, and persistence', () => {
  const storage = memoryStorage();
  let seq = 0;
  let clock = 1_000;
  const create = () => new ComposerStashStore('papilot:draft:stash:t1', storage, () => `s-${++seq}`, () => (clock += 100));

  const store = create();
  assert.deepEqual(store.getSnapshot().entries, []);

  // Empty draft is ignored.
  assert.equal(store.stash({ text: '   ' }).written, false);
  assert.equal(hasStashableContent({ text: '  ' }), false);

  // Stash first entry with skill + pasted chunk.
  const r1 = store.stash({
    text: 'Check Theorem 2 proof',
    skillId: 'proofread',
    pasted: [{ id: 'p-1', text: 'Long proof body', createdAt: 900 }],
  });
  assert.equal(r1.written, true);
  assert.equal(r1.deduplicated, false);
  assert.equal(store.getSnapshot().entries.length, 1);

  // Stash second entry.
  const r2 = store.stash({ text: 'Shorten the abstract to 150 words.' });
  assert.equal(r2.written, true);
  assert.equal(store.getSnapshot().entries.length, 2);
  assert.equal(store.getSnapshot().entries[0].id, r2.entry!.id);

  // Deduplicating an identical draft refreshes its timestamp and bubbles it to the top.
  const dedup = store.stash({
    text: 'Check Theorem 2 proof   ',
    skillId: 'proofread',
    pasted: [{ id: 'p-other', text: 'Long proof body', createdAt: 950 }],
  });
  assert.equal(dedup.written, true);
  assert.equal(dedup.deduplicated, true);
  assert.equal(store.getSnapshot().entries.length, 2);
  assert.equal(store.getSnapshot().entries[0].id, r1.entry!.id);

  // Restore while composer already has text atomically swaps current text into stash.
  const swap = store.restore(r2.entry!.id, { text: 'Unsent draft in progress' });
  assert.equal(swap.restored?.text, 'Shorten the abstract to 150 words.');
  assert.equal(swap.swapped, true);
  assert.equal(store.getSnapshot().entries.length, 2);
  assert.equal(store.getSnapshot().entries[0].text, 'Unsent draft in progress');
  assert.equal(store.getSnapshot().entries[1].id, r1.entry!.id);

  // Reloading from storage preserves entries cleanly.
  const reloaded = create();
  assert.equal(reloaded.getSnapshot().entries.length, 2);
  assert.equal(reloaded.getSnapshot().entries[0].text, 'Unsent draft in progress');
  assert.equal(reloaded.getSnapshot().entries[1].skillId, 'proofread');
  assert.equal(reloaded.getSnapshot().entries[1].pasted?.length, 1);

  // Restore without current draft pops without adding a swap entry.
  const pop = reloaded.restore(reloaded.getSnapshot().entries[0].id);
  assert.equal(pop.restored?.text, 'Unsent draft in progress');
  assert.equal(pop.swapped, false);
  assert.equal(reloaded.getSnapshot().entries.length, 1);

  // Removing the last entry clears storage cleanly.
  const removed = reloaded.remove(reloaded.getSnapshot().entries[0].id);
  assert.equal(removed?.id, r1.entry!.id);
  assert.equal(reloaded.getSnapshot().entries.length, 0);
  assert.equal(storage.getItem('papilot:draft:stash:t1'), null);

  // Cap at MAX_STASH_ENTRIES never silently drops older stashes.
  const capStore = new ComposerStashStore('papilot:draft:stash:cap', memoryStorage(), () => `c-${++seq}`, () => ++clock);
  for (let i = 0; i < MAX_STASH_ENTRIES; i++) {
    assert.equal(capStore.stash({ text: `Draft ${i}` }).written, true);
  }
  const overflow = capStore.stash({ text: 'Draft overflow' });
  assert.equal(overflow.written, false);
  assert.equal(overflow.full, true);
  assert.equal(capStore.getSnapshot().entries.length, MAX_STASH_ENTRIES);
});

test('ComposerStashStore syncs from storage before mutating so concurrent tabs never clobber each other', () => {
  const storage = memoryStorage();
  let seq = 0;
  let clock = 1_000;
  const tabA = new ComposerStashStore('papilot:draft:stash:sync', storage, () => `a-${++seq}`, () => (clock += 100));
  const tabB = new ComposerStashStore('papilot:draft:stash:sync', storage, () => `b-${++seq}`, () => (clock += 100));

  const a1 = tabA.stash({ text: 'From tab A' });
  assert.equal(a1.written, true);
  // Tab B still has an empty in-memory cache; stashing in Tab B must keep Tab A's entry.
  const b1 = tabB.stash({ text: 'From tab B' });
  assert.equal(b1.written, true);
  assert.deepEqual(
    tabB.getSnapshot().entries.map(item => item.text),
    ['From tab B', 'From tab A'],
  );

  // Tab A still only saw [a1]; restoring a1 must preserve b1 from Tab B.
  const restored = tabA.restore(a1.entry!.id, { text: 'Swapped in tab A' });
  assert.equal(restored.restored?.text, 'From tab A');
  assert.deepEqual(
    tabA.getSnapshot().entries.map(item => item.text),
    ['Swapped in tab A', 'From tab B'],
  );

  // Tab B removes b1; Tab A's swapped entry must remain intact.
  const removed = tabB.remove(b1.entry!.id);
  assert.equal(removed?.id, b1.entry!.id);
  assert.deepEqual(
    tabB.getSnapshot().entries.map(item => item.text),
    ['Swapped in tab A'],
  );
});

test('ComposerStashStore.restore reports failure without mutating state when storage.setItem throws', () => {
  const storage = memoryStorage();
  let seq = 0;
  let clock = 1_000;
  let failWrites = false;
  const flakyStorage: StashStorage = {
    getItem: key => storage.getItem(key),
    setItem: (key, value) => {
      if (failWrites) throw new Error('QuotaExceededError');
      storage.setItem(key, value);
    },
    removeItem: key => storage.removeItem(key),
  };
  const store = new ComposerStashStore('papilot:draft:stash:quota', flakyStorage, () => `q-${++seq}`, () => (clock += 100));
  const saved = store.stash({ text: 'Saved draft' });
  assert.equal(saved.written, true);

  failWrites = true;
  const failed = store.restore(saved.entry!.id, { text: 'Huge unsent draft' });
  assert.equal(failed.restored, null);
  assert.equal(failed.failed, true);
  assert.equal(store.getSnapshot().entries.length, 1);
  assert.equal(store.getSnapshot().entries[0].text, 'Saved draft');
});

test('stashEntrySnippet and isStashShortcut handle edge cases and non-Latin keyboards', () => {
  assert.equal(stashEntrySnippet({ text: '  Line 1\n\nLine 2  ' }), 'Line 1 Line 2');
  const longText = 'word '.repeat(30);
  const clipped = stashEntrySnippet({ text: longText });
  assert.ok(clipped.endsWith('…') && clipped.length <= 92);
  assert.equal(
    stashEntrySnippet({ text: '', pasted: [{ id: 'p1', text: '\\begin{theorem}\nProof.', createdAt: 1 }] }),
    '\\begin{theorem} Proof.',
  );

  // Alt+Shift+S (including macOS Option+Shift+S producing non-ASCII key with code KeyS) and Ctrl+Shift+S.
  assert.equal(isStashShortcut({ key: 'Í', code: 'KeyS', altKey: true, shiftKey: true, ctrlKey: false, metaKey: false }), true);
  assert.equal(isStashShortcut({ key: 'S', code: 'KeyS', altKey: false, shiftKey: true, ctrlKey: true, metaKey: false }), true);
  assert.equal(isStashShortcut({ key: 's', code: 'KeyS', altKey: false, shiftKey: false, ctrlKey: true, metaKey: false }), false);
  assert.equal(isStashShortcut({ key: 'S', code: 'KeyS', altKey: false, shiftKey: true, ctrlKey: false, metaKey: true }), false);
});

test('auto-collapse triggers only for tall unfocused drafts when scrolled significantly up', () => {
  assert.equal(countDraftLines(''), 0);
  assert.equal(countDraftLines('a\nb\nc\nd'), 4);
  assert.equal(collapsedDraftPreviewText('  First line\n\tSecond   line  '), 'First line Second line');

  assert.equal(isTallComposerDraft({ text: 'Short prompt', textareaHeight: 44 }), false);
  assert.equal(isTallComposerDraft({ text: '   ', textareaHeight: 160 }), false);
  assert.equal(isTallComposerDraft({ text: 'Line 1\nLine 2\nLine 3\nLine 4', textareaHeight: 80 }), true);
  assert.equal(
    isTallComposerDraft({ text: 'Long wrapped single line', textareaHeight: COLLAPSE_MIN_TEXTAREA_HEIGHT_PX }),
    true,
  );
  assert.equal(COLLAPSE_MIN_LINES, 4);

  // Collapses when tall, unfocused, not manually expanded, and scrolled >= 160px up (both boolean and distance forms).
  assert.equal(
    shouldAutoCollapseComposer({
      tallDraft: true,
      scrolledUp: true,
      focused: false,
      manuallyExpanded: false,
    }),
    true,
  );
  assert.equal(
    shouldAutoCollapseComposer({
      tallDraft: true,
      scrolledUp: false,
      focused: false,
      manuallyExpanded: false,
    }),
    false,
  );
  assert.equal(
    shouldAutoCollapseComposer({
      tallDraft: true,
      scrollDistanceFromBottom: COLLAPSE_MIN_SCROLL_UP_PX,
      focused: false,
      manuallyExpanded: false,
    }),
    true,
  );
  // Stays expanded when near bottom, focused, manually expanded, stash open, editing queued, or dragging.
  assert.equal(
    shouldAutoCollapseComposer({
      tallDraft: true,
      scrollDistanceFromBottom: COLLAPSE_MIN_SCROLL_UP_PX - 1,
      focused: false,
      manuallyExpanded: false,
    }),
    false,
  );
  assert.equal(
    shouldAutoCollapseComposer({
      tallDraft: true,
      scrollDistanceFromBottom: 400,
      focused: true,
      manuallyExpanded: false,
    }),
    false,
  );
  assert.equal(
    shouldAutoCollapseComposer({
      tallDraft: true,
      scrollDistanceFromBottom: 400,
      focused: false,
      manuallyExpanded: true,
    }),
    false,
  );
  assert.equal(
    shouldAutoCollapseComposer({
      tallDraft: true,
      scrollDistanceFromBottom: 400,
      focused: false,
      manuallyExpanded: false,
      stashMenuOpen: true,
    }),
    false,
  );
  assert.equal(
    shouldAutoCollapseComposer({
      tallDraft: true,
      scrollDistanceFromBottom: 400,
      focused: false,
      manuallyExpanded: false,
      editingQueued: true,
    }),
    false,
  );
  assert.equal(
    shouldAutoCollapseComposer({
      tallDraft: true,
      scrollDistanceFromBottom: 400,
      focused: false,
      manuallyExpanded: false,
      dragging: true,
    }),
    false,
  );
});

test('pasted-long-text detects threshold, formats metadata, serializes on submit, and expands inline', () => {
  const shortText = 'Short LaTeX snippet: $E = mc^2$';
  const longChars = 'a'.repeat(PASTED_TEXT_CHAR_THRESHOLD);
  const manyLines = Array.from({ length: PASTED_TEXT_LINE_THRESHOLD }, (_, i) => `Line ${i + 1}`).join('\n');

  assert.equal(shouldChipPastedText(shortText), false);
  assert.equal(shouldChipPastedText(longChars), true);
  assert.equal(shouldChipPastedText(manyLines), true);
  assert.equal(shouldChipPastedText(manyLines, { bypass: true }), false);
  assert.equal(countPastedLines('a\r\nb\rc'), 3);
  assert.equal(formatPastedSize(512), '512 B');
  assert.equal(formatPastedSize(3277), '3.2 KB');
  assert.equal(formatPastedSize(24 * 1024), '24 KB');

  // Shift+Mod+V (and macOS Option+Shift+Cmd+V) bypass shortcut.
  assert.equal(isPasteAsPlainTextShortcut({ key: 'V', code: 'KeyV', metaKey: true, ctrlKey: false, altKey: false, shiftKey: true }, true), true);
  assert.equal(isPasteAsPlainTextShortcut({ key: '◊', code: 'KeyV', metaKey: true, ctrlKey: false, altKey: true, shiftKey: true }, true), true);
  assert.equal(isPasteAsPlainTextShortcut({ key: 'V', code: 'KeyV', metaKey: false, ctrlKey: true, altKey: false, shiftKey: true }, false), true);
  assert.equal(isPasteAsPlainTextShortcut({ key: 'v', code: 'KeyV', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false }, true), false);

  const summary = pastedChunkSummary({ text: '\n  \\begin{equation}\n  x = y\n  \\end{equation}' });
  assert.equal(summary.lines, 4);
  assert.equal(summary.preview, '\\begin{equation}');

  // Join on submit: typed + chips, chips only, typed only.
  assert.equal(
    joinDraftWithPastedText('Refactor this proof:', [{ text: 'CHUNK_A' }, { text: 'CHUNK_B' }]),
    'Refactor this proof:\n\nCHUNK_A\n\nCHUNK_B',
  );
  assert.equal(joinDraftWithPastedText('   ', [{ text: 'CHUNK_A' }]), 'CHUNK_A');
  assert.equal(joinDraftWithPastedText('Only typed', []), 'Only typed');

  // Inline expansion at caret and appended at end.
  assert.deepEqual(inlinePastedChunkIntoDraft('', 'PASTED'), { text: 'PASTED', cursor: 6 });
  assert.deepEqual(inlinePastedChunkIntoDraft('Intro:', 'PASTED'), { text: 'Intro:\n\nPASTED', cursor: 14 });
  assert.deepEqual(
    inlinePastedChunkIntoDraft('Before After', 'PASTED', { start: 6, end: 7 }),
    { text: 'Before\nPASTED\nAfter', cursor: 13 },
  );

  // PastedTextDraft CRUD, persistence, and partial clear.
  const storage = memoryStorage();
  let id = 0;
  const draft = new PastedTextDraft('papilot:draft:pasted:t1', storage, () => `p-${++id}`, () => 1234);
  const c1 = draft.add('First\r\nBlock')!;
  const c2 = draft.add('Second Block')!;
  assert.equal(c1.text, 'First\nBlock');
  assert.equal(draft.getSnapshot().chunks.length, 2);

  draft.update(c1.id, 'Edited Block');
  const reloaded = new PastedTextDraft('papilot:draft:pasted:t1', storage);
  assert.equal(reloaded.getSnapshot().chunks[0].text, 'Edited Block');
  assert.equal(reloaded.getSnapshot().chunks[1].text, 'Second Block');

  // Partial clear preserves newly added chunks.
  reloaded.clear([reloaded.getSnapshot().chunks[0]]);
  assert.equal(reloaded.getSnapshot().chunks.length, 1);
  assert.equal(reloaded.getSnapshot().chunks[0].id, c2.id);

  reloaded.remove(c2.id);
  assert.equal(reloaded.getSnapshot().chunks.length, 0);
  assert.equal(storage.getItem('papilot:draft:pasted:t1'), null);
});

test('ComposerDraft.submit preserves leading indentation of pasted instructions', async () => {
  const storage = memoryStorage();
  let seq = 0;
  const draft = new ComposerDraft('papilot:draft:indent', storage, () => `req-${++seq}`);
  const sent: Message[] = [];

  // Indented pasted block without typed draft preserves leading spaces while trimming trailing spaces.
  const indented = '    def solve(x):\n        return x + 1   ';
  const ok1 = await draft.submit(
    'draft',
    async message => { sent.push(message); },
    undefined,
    [],
    [],
    indented,
  );
  assert.equal(ok1, true);
  assert.equal(sent[0].text, '    def solve(x):\n        return x + 1');

  // Typed draft + indented pasted block also preserves leading indentation of the pasted chunk.
  draft.edit('Explain this function:');
  const ok2 = await draft.submit(
    'draft',
    async message => { sent.push(message); },
    undefined,
    [],
    [],
    '\t\\begin{aligned}\n\t  a &= b\n\t\\end{aligned}\n',
  );
  assert.equal(ok2, true);
  assert.equal(sent[1].text, 'Explain this function:\n\n\t\\begin{aligned}\n\t  a &= b\n\t\\end{aligned}');
});
