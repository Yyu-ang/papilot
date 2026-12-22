import test from 'node:test';
import assert from 'node:assert/strict';
import { findTextMatches, isAtBoundaryStart, mapMatchesToSegments, resolveTextOffset } from '../src/web/chat-search.ts';
import { clearChatHighlights, setChatHighlights } from '../src/web/chat-highlights.ts';
import { chatOwnsFind, markFindRegion, pdfOwnsFind, resolveFindRegion, trackFindScope } from '../src/web/find-scope.ts';
import { ReviewDraft, reviewNoteSummary, reviewSubmission, type ReviewMark } from '../src/web/review-draft.ts';
import { readNotesInstructions, reviewNotesInstructions } from '../src/notes.ts';

const storage = () => {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) || null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
};

test('findTextMatches finds non-overlapping case-insensitive matches across ASCII and Unicode', () => {
  assert.deepEqual(findTextMatches('Alpha beta ALPHA alpha', 'alpha'), [
    { start: 0, end: 5 },
    { start: 11, end: 16 },
    { start: 17, end: 22 },
  ]);
  assert.deepEqual(findTextMatches('aaaa', 'aa'), [
    { start: 0, end: 2 },
    { start: 2, end: 4 },
  ]);
  assert.deepEqual(findTextMatches('收敛速度与收敛分析', '收敛'), [
    { start: 0, end: 2 },
    { start: 5, end: 7 },
  ]);
  assert.deepEqual(findTextMatches('Hello world', '   '), []);
  assert.deepEqual(findTextMatches('', 'hello'), []);
});

test('mapMatchesToSegments maps matches across inline markdown text nodes', () => {
  // Simulates: "Use <code>Theorem 2</code> in <strong>Section 3</strong>."
  const parts = ['Use ', 'Theorem 2', ' in ', 'Section 3', '.'];
  const full = parts.join('');
  const segments = parts.map(text => ({ length: text.length }));

  const crossInline = findTextMatches(full, 'use theorem 2 in section');
  assert.deepEqual(mapMatchesToSegments(segments, crossInline), [
    { startNodeIndex: 0, startOffset: 0, endNodeIndex: 3, endOffset: 7 },
  ]);

  const multi = findTextMatches('foo bar foo', 'foo');
  assert.deepEqual(mapMatchesToSegments([{ length: 5 }, { length: 6 }], multi), [
    { startNodeIndex: 0, startOffset: 0, endNodeIndex: 0, endOffset: 3 },
    { startNodeIndex: 1, startOffset: 3, endNodeIndex: 1, endOffset: 6 },
  ]);

  assert.deepEqual(mapMatchesToSegments([], [{ start: 0, end: 2 }]), []);
  assert.deepEqual(mapMatchesToSegments([{ length: 3 }], [{ start: 0, end: 5 }]), []);
});

test('resolveTextOffset prefers exact recorded offsets and falls back cleanly on drift', () => {
  const text = 'The bound is tight, and the bound holds for all n >= 1.';
  const secondStart = text.lastIndexOf('bound');
  // Disambiguates the second occurrence of "bound".
  assert.deepEqual(resolveTextOffset(text, 'bound', secondStart, secondStart + 5), {
    start: secondStart,
    end: secondStart + 5,
  });

  // Stale offsets fall back to exact substring match.
  assert.deepEqual(resolveTextOffset(text, 'tight', 0, 5), {
    start: text.indexOf('tight'),
    end: text.indexOf('tight') + 5,
  });

  // Collapsed whitespace fallback matches formatted markdown text.
  const spaced = 'Line one\n   line   two\nline three';
  const match = resolveTextOffset(spaced, 'one line two');
  assert.ok(match);
  assert.equal(spaced.slice(match.start, match.end), 'one\n   line   two');

  assert.equal(resolveTextOffset(text, 'missing phrase'), null);
  assert.equal(resolveTextOffset(text, '   '), null);
});

test('ReviewDraft supports multiple chat annotations mixed with PDF notes across reload and undo', () => {
  const saved = storage();
  const draft = new ReviewDraft('chat-task', saved);

  const chatMark1: ReviewMark = {
    strip: 'chat:a1',
    round: 0,
    where: 'Chat · Codex',
    quote: 'We tightened Theorem 2.',
    rects: [],
    region: false,
    chat: { itemId: 'a1', speaker: 'Codex', createdAt: 100, startOffset: 0, endOffset: 23 },
  };
  const chatMark2: ReviewMark = {
    strip: 'chat:a1',
    round: 0,
    where: 'Chat · Codex',
    quote: 'Assumption 1 is now explicit.',
    rects: [],
    region: false,
    chat: { itemId: 'a1', speaker: 'Codex', createdAt: 100, startOffset: 24, endOffset: 53 },
  };
  const pdfMark: ReviewMark = {
    strip: '1:after.svg',
    round: 1,
    stop: 0,
    where: 'Round 1 · PDF page 2 · After · main.tex:12–15',
    quote: 'Theorem 2',
    rects: [[0.1, 0.2, 0.4, 0.25]],
    region: false,
  };

  const id1 = draft.add(chatMark1, true)!;
  const id2 = draft.add(chatMark2, true)!;
  const id3 = draft.add(pdfMark, false)!;
  assert.notEqual(id1, id2);
  draft.edit(id1, 'Keep the original constant C.');
  draft.edit(id2, 'Move this to the appendix.');
  draft.edit(id3, 'Bold the heading.');

  // Persists cleanly across reload.
  const reopened = new ReviewDraft('chat-task', saved);
  assert.equal(reopened.getSnapshot().notes.length, 3);
  const summaries = reviewSubmission(reopened.getSnapshot()).notes.map(reviewNoteSummary);
  assert.equal(summaries.length, 3);
  assert.equal(summaries[0].where, 'Chat · Codex');
  assert.deepEqual(summaries[0].chat, chatMark1.chat);
  assert.equal(summaries[1].where, 'Chat · Codex');
  assert.deepEqual(summaries[1].chat, chatMark2.chat);
  assert.equal(summaries[2].chat, undefined);

  // Undo/redo removes and restores chat notes cleanly.
  reopened.remove(id2);
  assert.equal(reopened.getSnapshot().notes.length, 2);
  assert.equal(reopened.undo(), true);
  assert.equal(reopened.getSnapshot().notes.length, 3);
  assert.equal(reopened.getSnapshot().notes[1].comment, 'Move this to the appendix.');

  // A chat quote without an inline note still submits when paired with a main composer message
  // or skill, while color-group instructions alone and empty PDF notes do not submit it.
  const quickDraft = new ReviewDraft('chat-quick-reply', storage());
  quickDraft.add(chatMark1, true);
  quickDraft.add(pdfMark, false);
  assert.equal(reviewSubmission(quickDraft.getSnapshot()).notes.length, 0);
  quickDraft.instructions('Yellow group: tighten notation.');
  assert.equal(reviewSubmission(quickDraft.getSnapshot()).notes.length, 0);
  const withMainReply = reviewSubmission(quickDraft.getSnapshot(), 'Explain this bound.');
  assert.equal(withMainReply.notes.length, 1);
  assert.equal(withMainReply.notes[0].quote, chatMark1.quote);
  assert.equal(withMainReply.notes[0].comment, '');
  const withSkillReply = reviewSubmission(quickDraft.getSnapshot(), '', 'polish');
  assert.equal(withSkillReply.notes.length, 1);
  assert.equal(withSkillReply.notes[0].quote, chatMark1.quote);
});

test('reviewNotesInstructions serializes chat-only and mixed notes and round-trips through readNotesInstructions', () => {
  const chatOnly = [
    {
      where: 'Chat · Codex',
      quote: 'We dropped Lemma 3.',
      comment: 'Please restore Lemma 3 in the appendix.',
      chat: { itemId: 'a1', speaker: 'Codex', createdAt: 10, startOffset: 0, endOffset: 19 },
    },
    {
      where: 'Chat · You',
      quote: 'Check the convergence rate',
      comment: 'Specifically for the non-convex case.',
      chat: { itemId: 'u1', speaker: 'You', createdAt: 5, startOffset: 0, endOffset: 26 },
    },
  ];
  const chatPrompt = reviewNotesInstructions(chatOnly, 'Address both points.');
  assert.match(chatPrompt, /^Respond to these annotated excerpts from the conversation\./);
  assert.match(chatPrompt, /   Chat excerpt: "We dropped Lemma 3\."/);
  assert.doesNotMatch(chatPrompt, /PDF text:/);
  const parsedChat = readNotesInstructions(chatPrompt);
  assert.deepEqual(parsedChat, [
    { where: 'Chat · Codex', quote: 'We dropped Lemma 3.', comment: 'Please restore Lemma 3 in the appendix.' },
    { where: 'Chat · You', quote: 'Check the convergence rate', comment: 'Specifically for the non-convex case.' },
  ]);

  const mixed = [
    {
      where: 'Round 1 · PDF page 1 · After · main.tex:4',
      quote: 'fast algorithm',
      comment: 'State the complexity.',
    },
    chatOnly[0],
  ];
  const mixedPrompt = reviewNotesInstructions(mixed);
  assert.match(mixedPrompt, /quotes an earlier message in this conversation rather than the PDF/);
  assert.match(mixedPrompt, /   PDF text: "fast algorithm"/);
  assert.match(mixedPrompt, /   Chat excerpt: "We dropped Lemma 3\."/);
  const parsedMixed = readNotesInstructions(mixedPrompt);
  assert.deepEqual(parsedMixed, [
    { where: 'Round 1 · PDF page 1 · After · main.tex:4', quote: 'fast algorithm', comment: 'State the complexity.' },
    { where: 'Chat · Codex', quote: 'We dropped Lemma 3.', comment: 'Please restore Lemma 3 in the appendix.' },
  ]);
});

test('findTextMatches preserves exact UTF-16 offsets when Unicode lowercasing expands characters', () => {
  const sample = 'İstanbul proof and İSTANBUL PROOF';
  const proofMatches = findTextMatches(sample, 'proof');
  assert.deepEqual(proofMatches.map(m => sample.slice(m.start, m.end)), ['proof', 'PROOF']);
  assert.deepEqual(proofMatches, [
    { start: 9, end: 14 },
    { start: 28, end: 33 },
  ]);

  const cityMatches = findTextMatches(sample, 'İstanbul');
  assert.deepEqual(cityMatches.map(m => sample.slice(m.start, m.end)), ['İstanbul', 'İSTANBUL']);
  assert.deepEqual(cityMatches, [
    { start: 0, end: 8 },
    { start: 19, end: 27 },
  ]);

  // Segment mapping must never discard or truncate matches after `İ`.
  const segments = ['İstanbul ', 'proof'];
  const mapped = mapMatchesToSegments(
    segments.map(s => ({ length: s.length })),
    findTextMatches(segments.join(''), 'proof'),
  );
  assert.deepEqual(mapped, [{ startNodeIndex: 1, startOffset: 0, endNodeIndex: 1, endOffset: 5 }]);

  // Surrogate pairs combined with `İ` also map cleanly.
  const astral = 'İstanbul 𝒜 proof';
  const astralMatches = findTextMatches(astral, 'proof');
  assert.equal(astralMatches.length, 1);
  assert.equal(astral.slice(astralMatches[0].start, astralMatches[0].end), 'proof');
});

test('setChatHighlights handles >150,000 ranges without call-stack overflow', () => {
  class FakeHighlight extends Set<AbstractRange> {
    priority = 0;
    constructor(...initial: AbstractRange[]) {
      super();
      if (initial.length > 10_000) throw new RangeError('Too many constructor args');
      for (const r of initial) this.add(r);
    }
  }
  const registry = new Map<string, FakeHighlight>();
  const fakeWindow = {
    CSS: { highlights: registry },
    Highlight: FakeHighlight,
  };
  const anchorNode = { ownerDocument: { defaultView: fakeWindow }, isConnected: true } as unknown as Node;

  const total = 160_000;
  const ranges: Range[] = new Array(total);
  for (let i = 0; i < total; i++) {
    ranges[i] = { startContainer: anchorNode, endContainer: anchorNode } as unknown as Range;
  }

  assert.equal(setChatHighlights(anchorNode, 'owner-large', 'chat-search', ranges), true);
  assert.equal(registry.get('chat-search')?.size, total);
  clearChatHighlights(anchorNode, 'owner-large');
  assert.equal(registry.has('chat-search'), false);
});

test('ReviewDraft.add deduplicates identical chat passage offsets while keeping distinct occurrences separate', () => {
  const draft = new ReviewDraft('chat-dedup', storage());
  const firstOccurrence: ReviewMark = {
    strip: 'chat:a1',
    round: 0,
    where: 'Chat · Codex',
    quote: 'Theorem 2',
    rects: [],
    region: false,
    chat: { itemId: 'a1', speaker: 'Codex', createdAt: 100, startOffset: 10, endOffset: 19 },
  };
  const secondOccurrenceSameText: ReviewMark = {
    ...firstOccurrence,
    chat: { itemId: 'a1', speaker: 'Codex', createdAt: 100, startOffset: 65, endOffset: 74 },
  };
  const otherMessageSameOffsets: ReviewMark = {
    ...firstOccurrence,
    strip: 'chat:a2',
    chat: { itemId: 'a2', speaker: 'Codex', createdAt: 200, startOffset: 10, endOffset: 19 },
  };

  const id1 = draft.add(firstOccurrence, true)!;
  draft.edit(id1, 'Keep the original constant.');
  const id2 = draft.add(secondOccurrenceSameText, true)!;
  assert.notEqual(id1, id2);
  assert.equal(draft.getSnapshot().notes.length, 2);

  // Re-annotating the exact same passage reopens/focuses id1 without creating a duplicate card.
  const reopenedId = draft.add({ ...firstOccurrence }, true)!;
  assert.equal(reopenedId, id1);
  assert.equal(draft.getSnapshot().notes.length, 2);
  assert.equal(draft.getSnapshot().editing?.id, id1);
  assert.equal(draft.getSnapshot().notes[0].comment, 'Keep the original constant.');

  // Same offsets in a different message stay separate.
  const id3 = draft.add(otherMessageSameOffsets, false)!;
  assert.notEqual(id3, id1);
  assert.equal(draft.getSnapshot().notes.length, 3);
});

test('isAtBoundaryStart accepts zero-content start of next message and rejects mid-message strong offset-0', () => {
  interface MiniNode {
    nodeType: 1 | 3;
    tagName?: string;
    textContent: string;
    parentNode: MiniNode | null;
    previousSibling: MiniNode | null;
    children: MiniNode[];
    contains: (other: unknown) => boolean;
    querySelector?: (selector: string) => unknown;
  }
  const makeNode = (nodeType: 1 | 3, textContent: string, tagName?: string): MiniNode => {
    const node: MiniNode = {
      nodeType,
      tagName,
      textContent,
      parentNode: null,
      previousSibling: null,
      children: [],
      contains(other) {
        if (other === node) return true;
        return node.children.some(child => child.contains(other));
      },
      ...(nodeType === 1 ? { querySelector: () => null } : {}),
    };
    return node;
  };
  const append = (parent: MiniNode, child: MiniNode) => {
    child.parentNode = parent;
    child.previousSibling = parent.children.at(-1) ?? null;
    parent.children.push(child);
    return child;
  };

  // <article><div class="message-body"><p>   First words <strong>bold</strong></p></div></article>
  const article = makeNode(1, '   First words bold', 'ARTICLE');
  const body = append(article, makeNode(1, '   First words bold', 'DIV'));
  const leadingWs = append(body, makeNode(3, '   '));
  const p = append(body, makeNode(1, 'First words bold', 'P'));
  const firstText = append(p, makeNode(3, 'First words '));
  const strong = append(p, makeNode(1, 'bold', 'STRONG'));
  const boldText = append(strong, makeNode(3, 'bold'));

  // Valid boundary: offset 0 on article, body, leading whitespace, p, or first text node.
  assert.equal(isAtBoundaryStart(article as unknown as Element, article as unknown as Node, 0), true);
  assert.equal(isAtBoundaryStart(article as unknown as Element, body as unknown as Node, 0), true);
  assert.equal(isAtBoundaryStart(article as unknown as Element, leadingWs as unknown as Node, 0), true);
  assert.equal(isAtBoundaryStart(article as unknown as Element, p as unknown as Node, 0), true);
  assert.equal(isAtBoundaryStart(article as unknown as Element, firstText as unknown as Node, 0), true);

  // Invalid boundary: non-zero offset at start, or offset 0 inside mid-message <strong> after text.
  assert.equal(isAtBoundaryStart(article as unknown as Element, firstText as unknown as Node, 1), false);
  assert.equal(isAtBoundaryStart(article as unknown as Element, strong as unknown as Node, 0), false);
  assert.equal(isAtBoundaryStart(article as unknown as Element, boldText as unknown as Node, 0), false);
});

test('readNotesInstructions round-trips multiline numbered-list chat excerpts and mixed PDF page-image context', () => {
  const multilineQuote = 'Here are the steps:\n\n1. Check Lemma 2.\n2. Verify the boundary case.\n   Note: keep constants explicit.';
  const chatOnly = [
    {
      where: 'Chat · Codex',
      quote: multilineQuote,
      comment: 'Focus on step 1 first.\n\n1. Start with the base case.',
      chat: { itemId: 'a1', speaker: 'Codex', createdAt: 100, startOffset: 0, endOffset: multilineQuote.length },
    },
    {
      where: 'Chat · You',
      quote: 'Second excerpt',
      comment: 'Double-check notation.',
      chat: { itemId: 'u1', speaker: 'You', createdAt: 50, startOffset: 0, endOffset: 14 },
    },
  ];
  const chatPrompt = reviewNotesInstructions(chatOnly);
  const parsedChat = readNotesInstructions(chatPrompt);
  assert.deepEqual(parsedChat, [
    { where: 'Chat · Codex', quote: multilineQuote, comment: 'Focus on step 1 first.\n\n1. Start with the base case.' },
    { where: 'Chat · You', quote: 'Second excerpt', comment: 'Double-check notation.' },
  ]);

  const mixed = [
    {
      where: 'PDF page 2 · sections/pratt.tex lines 40–42',
      context: [
        'Marked lines on the page (left, top, right, bottom): 10%, 20%, 50%, 24%',
        'Page image: comment-1-page-2.png, with the passage highlighted and boxed in red',
      ],
      quote: 'binding power',
      comment: 'Clarify this definition.',
      paper: { page: 1, rects: [[0.1, 0.2, 0.5, 0.24]] as [number, number, number, number][], key: 'f'.repeat(16) },
    },
    chatOnly[0],
  ];
  const mixedPrompt = reviewNotesInstructions(mixed);
  const parsedMixed = readNotesInstructions(mixedPrompt);
  assert.deepEqual(parsedMixed, [
    {
      where: 'PDF page 2 · sections/pratt.tex lines 40–42',
      context: [
        'Marked lines on the page (left, top, right, bottom): 10%, 20%, 50%, 24%',
        'Page image: comment-1-page-2.png, with the passage highlighted and boxed in red',
      ],
      quote: 'binding power',
      comment: 'Clarify this definition.',
    },
    {
      where: 'Chat · Codex',
      quote: multilineQuote,
      comment: 'Focus on step 1 first.\n\n1. Start with the base case.',
    },
  ]);

  // Legacy Markdown and PDF quotations preserve literal 4-space indentation,
  // while chat excerpts round-trip indented code lines losslessly as well.
  const legacyMarkdown = 'Revise the document according to these notes the author marked on the rendered Markdown page.\n\n1. notes.md lines 10–12\n   Marked text: "if ok:\n    print(ok)"\n   Note: Keep this snippet.';
  assert.deepEqual(readNotesInstructions(legacyMarkdown), [
    { where: 'notes.md lines 10–12', quote: 'if ok:\n    print(ok)', comment: 'Keep this snippet.' },
  ]);
  const indentedChat = reviewNotesInstructions([
    {
      where: 'Chat · Codex',
      quote: 'if ok:\n    print(ok)',
      comment: 'Explain this branch.',
      chat: { itemId: 'a2', speaker: 'Codex', createdAt: 200, startOffset: 0, endOffset: 20 },
    },
  ]);
  assert.deepEqual(readNotesInstructions(indentedChat), [
    { where: 'Chat · Codex', quote: 'if ok:\n    print(ok)', comment: 'Explain this branch.' },
  ]);
});

test('find-scope restricts remembered region fallback to neutral focus and clears on outside interaction', () => {
  interface FakeEl {
    nodeType: 1;
    tag: string;
    classes: Set<string>;
    parent: FakeEl | null;
    ownerDocument: FakeDoc;
    isConnected: boolean;
    clientHeight: number;
    getBoundingClientRect: () => { height: number };
    contains: (other: unknown) => boolean;
    matches: (selector: string) => boolean;
    closest: (selector: string) => FakeEl | null;
  }
  interface FakeDoc {
    body: FakeEl;
    documentElement: FakeEl;
    defaultView: object;
    activeElement: FakeEl | null;
    listeners: Map<string, Set<(event: Event) => void>>;
    regions: FakeEl[];
    addEventListener: (type: string, fn: (event: Event) => void) => void;
    dispatch: (type: string, target: FakeEl) => void;
    querySelectorAll: (selector: string) => FakeEl[];
  }

  const doc: FakeDoc = {
    body: null as unknown as FakeEl,
    documentElement: null as unknown as FakeEl,
    defaultView: {},
    activeElement: null,
    listeners: new Map(),
    regions: [],
    addEventListener(type, fn) {
      let set = doc.listeners.get(type);
      if (!set) { set = new Set(); doc.listeners.set(type, set); }
      set.add(fn);
    },
    dispatch(type, target) {
      for (const fn of doc.listeners.get(type) ?? []) fn({ target } as unknown as Event);
    },
    querySelectorAll(selector) {
      return doc.regions.filter(el => el.matches(selector));
    },
  };

  const makeEl = (tag: string, classes: string[] = [], parent: FakeEl | null = null): FakeEl => {
    const el: FakeEl = {
      nodeType: 1,
      tag: tag.toLowerCase(),
      classes: new Set(classes),
      parent,
      ownerDocument: doc,
      isConnected: true,
      clientHeight: 400,
      getBoundingClientRect: () => ({ height: 400 }),
      contains(other) {
        let cur = other as FakeEl | null;
        while (cur) {
          if (cur === el) return true;
          cur = cur.parent;
        }
        return false;
      },
      matches(selector) {
        return selector.split(',').some(raw => {
          const part = raw.trim();
          if (part.startsWith('.')) return el.classes.has(part.slice(1));
          return el.tag === part.toLowerCase();
        });
      },
      closest(selector) {
        let cur: FakeEl | null = el;
        while (cur) {
          if (cur.matches(selector)) return cur;
          cur = cur.parent;
        }
        return null;
      },
    };
    return el;
  };

  doc.documentElement = makeEl('html');
  doc.body = makeEl('body', [], doc.documentElement);
  const chatPanel = makeEl('section', ['activity-panel'], doc.body);
  const messageText = makeEl('p', ['message-body'], chatPanel);
  const pdfPanel = makeEl('div', ['pdf-view'], doc.body);
  const sidebar = makeEl('aside', ['sidebar'], doc.body);
  const searchTasksInput = makeEl('input', [], sidebar);
  const sidebarButton = makeEl('button', ['manuscript-link'], sidebar);
  doc.regions.push(chatPanel, pdfPanel);

  trackFindScope(doc as unknown as Document);

  // Clicking plain unfocusable chat message text remembers Chat when focus is neutral (body).
  doc.dispatch('pointerdown', messageText);
  doc.activeElement = doc.body;
  const neutralEvent = { target: doc.body } as unknown as KeyboardEvent;
  assert.equal(resolveFindRegion(doc as unknown as Document, doc.body as unknown as EventTarget), chatPanel as unknown as Element);
  assert.equal(chatOwnsFind(chatPanel as unknown as HTMLElement, neutralEvent), true);
  assert.equal(pdfOwnsFind(pdfPanel as unknown as HTMLElement, neutralEvent), false);

  // Even while Chat was last marked, focusing Search tasks input must NOT route Cmd/Ctrl+F to Chat or PDF.
  markFindRegion(chatPanel as unknown as Element);
  doc.activeElement = searchTasksInput;
  const searchTasksEvent = { target: searchTasksInput } as unknown as KeyboardEvent;
  assert.equal(resolveFindRegion(doc as unknown as Document, searchTasksInput as unknown as EventTarget), null);
  assert.equal(chatOwnsFind(chatPanel as unknown as HTMLElement, searchTasksEvent), false);
  assert.equal(pdfOwnsFind(pdfPanel as unknown as HTMLElement, searchTasksEvent), false);

  // Pointer/focus interaction outside Chat/PDF clears stale remembered Chat scope even after returning to neutral focus.
  doc.dispatch('focusin', searchTasksInput);
  doc.activeElement = doc.body;
  assert.equal(resolveFindRegion(doc as unknown as Document, doc.body as unknown as EventTarget), null);
  assert.equal(chatOwnsFind(chatPanel as unknown as HTMLElement, neutralEvent), false);

  // Non-input sidebar button after Chat interaction also does not reopen Chat Search.
  markFindRegion(chatPanel as unknown as Element);
  doc.activeElement = sidebarButton;
  const sidebarEvent = { target: sidebarButton } as unknown as KeyboardEvent;
  assert.equal(resolveFindRegion(doc as unknown as Document, sidebarButton as unknown as EventTarget), null);
  assert.equal(chatOwnsFind(chatPanel as unknown as HTMLElement, sidebarEvent), false);
});
