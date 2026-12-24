import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Store } from '../src/server/store.ts';
import { Workspace } from '../src/server/workspace.ts';
import { Codex } from '../src/server/codex.ts';
import type { ReviewClient } from '../src/server/review.ts';
import {
  assistantSummary,
  declaredLinksFromDiff,
  declaredLinksFromOptions,
  mergeDeclaredNoteLinks,
  noteLinksInstructions,
  noteLinksSummary,
  readDeclaredNoteLinks,
} from '../src/server/note-links.ts';

test('noteLinksInstructions describes the papilot-note-links block clearly', () => {
  const prompt = noteLinksInstructions();
  assert.match(prompt, /papilot-note-links/);
  assert.match(prompt, /"links"/);
  assert.match(prompt, /"removed"/);
});

test('noteLinksSummary and assistantSummary strip fenced, json, unmarked, and streaming metadata blocks', () => {
  const fenced = 'Updated the table and bibliography.\n\n```papilot-note-links\n{"links":[{"note":1,"edits":[{"file":"tables/results.tex","text":"ImageNet"}]}]}\n```';
  assert.equal(noteLinksSummary(fenced), 'Updated the table and bibliography.');

  const both = 'Done.\n\n```papilot-note-options\n{"notes":[{"note":1,"current":{"label":"Concise","reason":"Direct."},"options":[{"label":"Fuller","reason":"Adds context.","edits":[{"file":"main.tex","find":"efficient","replace":"highly efficient"}]}]}]}\n```\n\n```papilot-note-links\n{"links":[{"note":1,"edits":[{"file":"main.tex","text":"efficient"}]}]}\n```';
  assert.equal(assistantSummary(both), 'Done.');

  const jsonFenced = 'Revised.\n\n```json\n{"links":[{"note":1,"edits":[{"file":"refs.bib","text":"@article{smith2026"}]}]}\n```';
  assert.equal(noteLinksSummary(jsonFenced), 'Revised.');

  const unmarked = 'Revised.\n\n{"links":[{"note":1,"edits":[{"file":"refs.bib","text":"@article{smith2026"}]}]}';
  assert.equal(noteLinksSummary(unmarked), 'Revised.');

  const emptyFenced = 'Answered in chat.\n\n```papilot-note-links\n{"links":[]}\n```';
  assert.equal(noteLinksSummary(emptyFenced), 'Answered in chat.');
  const emptyUnmarked = 'Answered in chat.\n\n{"links":[]}';
  assert.equal(noteLinksSummary(emptyUnmarked), emptyUnmarked, 'unmarked empty links JSON stays visible');

  // Unclosed fence at EOF is still stripped AND parsed on finalized replies.
  const unclosed = 'Updated.\n\n```papilot-note-links\n{"links":[{"note":1,"edits":[{"file":"main.tex","text":"updated"}]}]}\n';
  assert.equal(noteLinksSummary(unclosed, false), 'Updated.');
  assert.deepEqual(readDeclaredNoteLinks(unclosed, 1), [{ note: 1, edits: [{ file: 'main.tex', text: 'updated' }] }]);

  // An unclosed math interval line like [0, 1) must not abort scanning later unmarked links.
  const withInterval = 'The bound holds on\n[0, 1) for all runs.\n\n{"links":[{"note":1,"edits":[{"file":"main.tex","text":"all runs"}]}]}';
  assert.equal(noteLinksSummary(withInterval), 'The bound holds on\n[0, 1) for all runs.');
  assert.deepEqual(readDeclaredNoteLinks(withInterval, 1), [{ note: 1, edits: [{ file: 'main.tex', text: 'all runs' }] }]);

  const ordinaryJson = 'Example output:\n\n```json\n{"accuracy":0.95,"dataset":"ImageNet"}\n```';
  assert.equal(noteLinksSummary(ordinaryJson), ordinaryJson, 'ordinary JSON must stay visible');

  // Partial fences while streaming must not flicker into the chat.
  assert.equal(assistantSummary('Revised.\n\n```papilot-note-l', true), 'Revised.');
  assert.equal(assistantSummary('Revised.\n\n```papilot-note-links\n{"links":[{"note":1', true), 'Revised.');
  assert.equal(assistantSummary('Revised.\n\n{"links":[{"note":1', true), 'Revised.');

  // Legitimate assistant JSON with empty links array must never be suppressed.
  const emptyJson = 'Output:\n\n```json\n{"links":[]}\n```';
  assert.equal(assistantSummary(emptyJson), emptyJson);
  assert.equal(assistantSummary(emptyJson, true, { noteLinks: false }), emptyJson);
  // Ordinary turns without noteLinks must not hide generic JSON fences while streaming.
  assert.equal(assistantSummary('Output:\n```json\n{"a": 1', true, { noteLinks: false }), 'Output:\n```json\n{"a": 1');
});

test('readDeclaredNoteLinks validates, normalizes, and merges edits across blocks', () => {
  const text = [
    'Summary.',
    '```papilot-note-links',
    JSON.stringify({
      links: [
        {
          note: 1,
          edits: [
            { file: './sections\\method.tex', text: 'four datasets including ImageNet' },
            { file: 'sections/method.tex', text: 'four datasets including ImageNet' },
            { file: '../escape.tex', text: 'should be ignored' },
            { file: 'refs.bib', removed: 'old_key' },
          ],
        },
        { note: 99, edits: [{ file: 'main.tex', text: 'out of range' }] },
        { note: 2, edits: [{ file: 'main.tex', text: '   ' }] },
      ],
    }),
    '```',
    '```papilot-note-links',
    JSON.stringify({
      links: [
        { note: 1, edits: [{ file: 'tables/main.tex', text: '96.2\\%' }] },
      ],
    }),
    '```',
  ].join('\n');

  assert.deepEqual(readDeclaredNoteLinks(text, 2), [
    {
      note: 1,
      edits: [
        { file: 'sections/method.tex', text: 'four datasets including ImageNet' },
        { file: 'refs.bib', removed: 'old_key' },
        { file: 'tables/main.tex', text: '96.2\\%' },
      ],
    },
  ]);

  assert.deepEqual(readDeclaredNoteLinks('No block here.', 3), []);
  assert.deepEqual(mergeDeclaredNoteLinks(
    [{ note: 2, edits: [{ file: 'b.tex', text: 'two' }] }],
    [{ note: 1, edits: [{ file: 'a.tex', text: 'one' }] }],
  ), [
    { note: 1, edits: [{ file: 'a.tex', text: 'one' }] },
    { note: 2, edits: [{ file: 'b.tex', text: 'two' }] },
  ]);
});

test('declaredLinksFromOptions extracts narrow varied spans without leaking surrounding context', () => {
  const links = declaredLinksFromOptions([
    {
      note: 2,
      current: { label: 'Main', reason: 'Direct.' },
      options: [
        {
          label: 'Alt',
          reason: 'Shorter.',
          edits: [{ file: './paper/intro.tex', find: 'The model is highly efficient and the estimates are robust.', replace: 'The model is fast and the estimates are robust.' }],
        },
      ],
    },
  ]);
  assert.deepEqual(links, [{ note: 2, edits: [{ file: 'paper/intro.tex', text: 'highly efficient' }] }]);

  // Pure-insertion alternative extracts a narrow window around the insertion point, not the whole sentence.
  const insertionLinks = declaredLinksFromOptions([
    {
      note: 1,
      current: { label: 'Main', reason: 'Direct.' },
      options: [
        {
          label: 'Fuller',
          reason: 'Clarifies.',
          edits: [{ file: 'main.tex', find: 'The model is efficient and the estimates in Table 2 are completely robust across seeds.', replace: 'The model is highly efficient and the estimates in Table 2 are completely robust across seeds.' }],
        },
      ],
    },
  ]);
  assert.equal(insertionLinks.length, 1);
  assert.ok(insertionLinks[0].edits[0].text!.includes('efficient'));
  assert.ok(!insertionLinks[0].edits[0].text!.includes('robust'), 'must not leak neighboring edits into the anchor');

  // declaredLinksFromDiff records exact baseline offsets + baseHash and changed sub-spans, expanding until unique so identical edits in distinct paragraphs do not cross-link.
  const simpleLinks = declaredLinksFromDiff(1, { 'main.tex': 'Old wording.' }, { 'main.tex': 'New wording.' });
  assert.deepEqual(simpleLinks, [{
    note: 1,
    edits: [{
      file: 'main.tex',
      text: 'New wording.',
      removed: 'Old wording.',
      textSpan: [0, 3],
      removedSpan: [0, 3],
      oldRange: [0, 3],
      baseHash: createHash('sha256').update('Old wording.', 'utf8').digest('hex'),
    }],
  }]);
  const para1 = declaredLinksFromDiff(1, { 'main.tex': 'For the first benchmark, the proposed approach is consistently slow.\n\nFor the second benchmark, the proposed approach is consistently slow.\n' }, { 'main.tex': 'For the first benchmark, the proposed approach is consistently efficient.\n\nFor the second benchmark, the proposed approach is consistently slow.\n' });
  const para2 = declaredLinksFromDiff(2, { 'main.tex': 'For the first benchmark, the proposed approach is consistently slow.\n\nFor the second benchmark, the proposed approach is consistently slow.\n' }, { 'main.tex': 'For the first benchmark, the proposed approach is consistently slow.\n\nFor the second benchmark, the proposed approach is consistently efficient.\n' });
  assert.notEqual(para1[0].edits[0].text, para2[0].edits[0].text, 'identical replacements in distinct long sentences keep distinct context');
  assert.ok(para1[0].edits[0].text!.includes('first benchmark'));
  assert.ok(para2[0].edits[0].text!.includes('second benchmark'));
  assert.notDeepEqual(para1[0].edits[0].oldRange, para2[0].edits[0].oldRange);

  // Pass 6 Finding 4: No arbitrary 64-edit cap per note in readDeclaredNoteLinks, mergeDeclaredNoteLinks, or declaredLinksFromDiff.
  const manyBefore = Array.from({ length: 70 }, (_, i) => `Paragraph ${i + 1}: the legacy solver is slow.`).join('\n\n') + '\n';
  const manyAfter = Array.from({ length: 70 }, (_, i) => `Paragraph ${i + 1}: the modern solver is slow.`).join('\n\n') + '\n';
  const manyFromDiff = declaredLinksFromDiff(1, { 'main.tex': manyBefore }, { 'main.tex': manyAfter });
  assert.equal(manyFromDiff.length, 1);
  assert.equal(manyFromDiff[0].edits.length, 70);
  const manyPayload = 'Done.\n\n```papilot-note-links\n' + JSON.stringify({ links: manyFromDiff }) + '\n```';
  const manyRead = readDeclaredNoteLinks(manyPayload, 1);
  assert.equal(manyRead.length, 1);
  assert.equal(manyRead[0].edits.length, 70);
  const manyMerged = mergeDeclaredNoteLinks(
    [{ note: 1, edits: manyFromDiff[0].edits.slice(0, 40) }],
    [{ note: 1, edits: manyFromDiff[0].edits.slice(40) }],
  );
  assert.equal(manyMerged[0].edits.length, 70);

  // Pass 7 Finding 4: Missing or malformed baseHash must drop oldRange so unverified ranges cannot pass validation.
  const badHashPayload = 'Done.\n\n```papilot-note-links\n' + JSON.stringify({
    links: [{
      note: 1,
      edits: [
        { file: 'main.tex', text: 'fast', oldRange: [33, 37] },
        { file: 'main.tex', text: 'quick', oldRange: [10, 15], baseHash: 'invalid' },
      ],
    }],
  }) + '\n```';
  assert.deepEqual(readDeclaredNoteLinks(badHashPayload, 1), [{
    note: 1,
    edits: [
      { file: 'main.tex', text: 'fast' },
      { file: 'main.tex', text: 'quick' },
    ],
  }]);

  // Pass 7 Finding 1: BibTeX field deletion uses line-based diff (never swallowing unchanged sibling fields like year).
  const bibDelBefore = '@article{a,\n  year = {2019},\n  doi = {10.1/a},\n}\n\n@article{b,\n  year = {2019},\n}\n';
  const bibDelAfter = '@article{a,\n  year = {2019},\n}\n\n@article{b,\n  year = {2019},\n}\n';
  const bibDelLinks = declaredLinksFromDiff(1, { 'refs.bib': bibDelBefore }, { 'refs.bib': bibDelAfter });
  assert.equal(bibDelLinks.length, 1);
  assert.equal(bibDelLinks[0].edits[0].text, undefined, 'pure BibTeX field deletion must not emit proposed text containing unchanged sibling fields');
  assert.ok(bibDelLinks[0].edits[0].removed?.includes('doi = {10.1/a}'));
  assert.ok(bibDelLinks[0].edits[0].removed?.includes('@article{a'));

  // Timeline endpoint summary with noteLinks: false preserves legitimate JSON matching the schema in ordinary turns,
  // while still hiding explicit papilot-note-links fences.
  const legitExample = 'Example:\n\n```json\n{"links":[{"note":1,"edits":[{"file":"paper.tex","text":"hello"}]}]}\n```';
  assert.equal(assistantSummary(legitExample, false, { noteLinks: false }), legitExample);
  const explicitFence = 'Done.\n\n```papilot-note-links\n{"links":[{"note":1,"edits":[{"file":"paper.tex","text":"hello"}]}]}\n```';
  assert.equal(assistantSummary(explicitFence, false, { noteLinks: false }), 'Done.');
});

test('workspace keeps run.prompt clean, appends note-link instructions on dispatch, hides the block from chat, and saves declared links', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-note-links-'));
  const store = new Store(path.join(dir, 'state.sqlite'));
  const sentPrompts: string[] = [];
  const codex = Object.assign(new EventEmitter(), {
    ready: true,
    request: async (method: string, params: any) => {
      if (method === 'thread/resume' || method === 'thread/start') return { thread: { id: 'thread-1' } };
      if (method === 'turn/start') {
        sentPrompts.push(params.input?.[0]?.text || '');
        return { turn: { id: 'turn-1' } };
      }
      return {};
    },
  }) as unknown as Codex;
  const workspace = new Workspace(store, codex, async () => ({ url: 'http://127.0.0.1:0', get: async () => ({}), post: async () => ({}) }) as unknown as ReviewClient);
  try {
    store.saveProject({ id: 'p1', name: 'Paper', path: dir, createdAt: 1 });
    store.saveTask({
      id: 't1', projectId: 'p1', name: 'p-t1', title: 'Revise', instructions: '', worktree: dir,
      threadId: 'thread-1', turnId: null, agent: 'codex', model: null, effort: null, status: 'idle',
      createdAt: 1, updatedAt: 1, feedbackCursor: 0, error: null, review: null,
    });
    const notes = [{ where: 'Page 1 · intro.tex line 1', quote: 'our method', comment: 'Add citation in refs.bib.' }];
    (codex as any).ready = false;
    const run = await workspace.enqueue('t1', 'Please fix this.', 'req-links', false, { reviewNotes: notes });
    assert.equal(run.noteLinksRequested, true);
    assert.doesNotMatch(run.prompt, /papilot-note-links/, 'persisted run.prompt must stay free of transport instructions');

    // Plain message without notes must not request note links.
    store.saveRun({ ...run, status: 'completed' });
    const plain = await workspace.enqueue('t1', 'Explain the method.', 'req-plain', false);
    assert.equal(plain.noteLinksRequested, undefined);
    assert.doesNotMatch(plain.prompt, /papilot-note-links/);

    // Verify startRun appends noteLinksInstructions to the dispatched prompt.
    (codex as any).ready = true;
    store.saveRun({ ...run, status: 'queued' });
    (workspace as any).active.set('t1', run);
    await (workspace as any).startRun(run);
    assert.equal(sentPrompts.length, 1);
    assert.match(sentPrompts[0], /papilot-note-links/);

    // Simulate streaming and completing the turn for `run`.
    (workspace as any).active.set('t1', run);
    store.updateTask('t1', { status: 'running', turnId: 'turn-1' });
    const links = [{ note: 1, edits: [{ file: 'refs.bib', text: '@article{smith2026' }] }];
    const reply = 'Added the missing reference.\n\n```papilot-note-links\n' + JSON.stringify({ links }) + '\n```';
    const params = { threadId: 'thread-1', turnId: 'turn-1', itemId: 'msg-1' };
    await (workspace as any).notification({ method: 'item/agentMessage/delta', params: { ...params, delta: reply.slice(0, 40) } });
    await (workspace as any).notification({ method: 'item/agentMessage/delta', params: { ...params, delta: reply.slice(40) } });
    (workspace as any).flush();
    assert.equal(store.items('t1').find(item => item.type === 'assistant')?.text, 'Added the missing reference.');
    await (workspace as any).notification({ method: 'item/completed', params: { ...params, item: { id: 'msg-1', type: 'agentMessage', text: reply } } });
    let publishedLinks: unknown;
    workspace.publish = async (_id, submitted) => { publishedLinks = submitted?.noteLinks; };
    await (workspace as any).notification({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } } });
    assert.deepEqual(publishedLinks, links);
    assert.deepEqual(store.runByKey('req-links')?.noteLinks, links);
    const assistant = store.items('t1').find(item => item.type === 'assistant')!;
    assert.equal(assistant.text, 'Added the missing reference.');
    assert.equal(assistant.rawText, reply);

    // Collaboration onNoteLinks/onNoteOptions must keep the active run status as `running` (never stale `queued`) so Store.recover never requeues it.
    const collabRun = { id: 'req-collab', taskId: 't1', requestKey: 'req-collab', prompt: 'Fix.', status: 'queued' as const, createdAt: 2, finishedAt: null, noteLinksRequested: true };
    store.saveRun(collabRun);
    (workspace as any).active.set('t1', { ...collabRun, status: 'running' });
    store.saveRun({ ...collabRun, status: 'running' });
    const host = (workspace as any).collaborationHost();
    host.onNoteLinks('t1', 'req-collab', links);
    assert.equal(store.runByKey('req-collab')?.status, 'running');
    assert.deepEqual(store.runByKey('req-collab')?.noteLinks, links);
    // Even if active held a stale queued status object, onNoteLinks preserves running lifecycle state.
    (workspace as any).active.set('t1', { ...collabRun, status: 'queued' });
    host.onNoteLinks('t1', 'req-collab', links);
    assert.equal(store.runByKey('req-collab')?.status, 'running');
  } finally {
    await workspace.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
