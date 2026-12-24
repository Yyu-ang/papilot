import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { matchDeclaredEdits, matchNoteChanges, matchOptionEdits, notesForRejection, taskNoteResults, type NoteRound } from '../src/server/note-results.ts';
import { declaredLinksFromDiff } from '../src/server/note-links.ts';
import { noteOptionContext, rebaseNoteOptions } from '../src/server/note-options.ts';
import { preparedOptionEdits, savePreparedNoteOptions } from '../src/server/prepared-note-options.ts';
import { Store } from '../src/server/store.ts';
import { noteAnchor, reviewNotesInstructions } from '../src/notes.ts';
import type { DeclaredNoteLinkEdit, NoteSummary, Run, Task, TimelineItem } from '../src/shared.ts';
import type { ReviewClient } from '../src/server/review.ts';
import { diffUnits, versionHash } from '../engine/src/core/changes.ts';
import { Fixture, fakeRound, METHOD } from '../engine/tests/ts/helpers.ts';
import { optionCandidate } from '../engine/src/core/option-preview.ts';

const note: NoteSummary = { id: 'n1', where: 'Page 2 · main.tex lines 10–12', quote: 'The original technical sentence.', comment: 'Shorten it.', anchor: { sources: [{ file: 'main.tex', lines: [10, 12] }] } };

test('a focused note includes its verified wrapping changes without accepting another word on that line', () => {
  const text = 'The model is fast and\nthe result is stable.\n';
  const unit = (id: string, start: number, old: string, next: string, formattingFor?: string): NoteRound['units'][number] => ({ id, file: 'main.tex', old_start: 1, old_end: 2, old_text: old, new_text: next, formattingFor, text_ops: [['replace', start, start + old.length, start, start + next.length]], old_context: { text, start: 0 } });
  const units = [unit('word', text.indexOf('fast'), 'fast', 'efficient'), unit('space', text.indexOf('\n'), '\n', ' ', 'word'), unit('other', text.indexOf('stable'), 'stable', 'robust')];
  const detail: NoteRound = { round: 1, units, sections: [], loose: [{ kind: 'change', units: units.map(unit => unit.id) }] };
  const changes = matchNoteChanges({ where: 'main.tex line 1', quote: 'The model is fast', comment: 'Clarify speed.' }, detail, { word: 'pending', space: 'pending', other: 'pending' });
  assert.deepEqual(changes.map(change => change.units), [['word', 'space']]);
});
const detail: NoteRound = {
  round: 1,
  units: [
    { id: 'c1', file: 'main.tex', old_start: 10, old_end: 11, old_text: note.quote, new_text: 'A shorter sentence.' },
    { id: 'c2', file: 'main.tex', old_start: 12, old_end: 14, old_text: 'A second sentence.', new_text: 'Another.' },
    { id: 'c3', file: 'other.tex', old_start: 10, old_end: 11, old_text: note.quote, new_text: 'A different paper section.' },
    { id: 'c4', file: 'main.tex', old_start: 40, old_end: 42, old_text: 'Unrelated content.', new_text: 'Revised unrelated content.' },
  ],
  sections: [{ blocks: [{ kind: 'context' }, { kind: 'change', units: ['c1'], before: [{ text: [{ text: note.quote }] }] }, { kind: 'change', units: ['c2'] }] }],
  loose: [{ kind: 'change', units: ['c3'] }, { kind: 'change', units: ['c4'] }],
};

test('source anchors link every overlapping change in viewer order, with actual review decisions', () => {
  assert.deepEqual(matchNoteChanges(note, detail, { c1: 'accepted', c2: 'rejected' }), [
    { round: 1, stop: 0, units: ['c1'], state: 'accepted', match: 'source' },
    { round: 1, stop: 1, units: ['c2'], state: 'rejected', match: 'source' },
  ]);
  assert.deepEqual(matchNoteChanges({ ...note, quote: '', anchor: { sources: [{ file: 'main.tex', lines: [80, 90] }] } }, detail, {}), []);
});

test('older locations are recovered and review quotes survive shifted source lines', () => {
  assert.deepEqual(noteAnchor({ where: 'Round 1 · PDF page 2 · Before · Change 2 · a file.tex:26–43, 50; b.tex:2 · p. 2', quote: '', comment: '' }), { round: 1, sources: [{ file: 'a file.tex', lines: [26, 43] }, { file: 'a file.tex', lines: [50, 50] }, { file: 'b.tex', lines: [2, 2] }] });
  const review = { ...note, anchor: { round: 1, sources: [{ file: 'main.tex', lines: [35, 36] as [number, number] }] } };
  const links = matchNoteChanges(review, { ...detail, round: 2 }, {});
  assert.equal(links.length, 1); assert.equal(links[0].stop, 0); assert.equal(links[0].match, 'quote');
  assert.deepEqual(matchNoteChanges({ ...review, quote: 'x' }, detail, {}), [], 'short common text is not enough evidence');
  assert.deepEqual(matchNoteChanges({ ...review, quote: 'No such text appears in the changes.' }, detail, {}), []);
});

test('a title word links to its definition even when SyncTeX points at maketitle', () => {
  const title: NoteSummary = { where: 'Page 1 · main.tex line 10', quote: 'Manuscripts', comment: 'Change this word.' };
  const round: NoteRound = { round: 1, units: [{ id: 'c1', file: 'main.tex', old_start: 4, old_end: 4, old_text: '\\title{Papilot for LaTeX Manuscripts}', new_text: '\\title{Papilot for LaTeX Papers}' }], sections: [], loose: [{ kind: 'change', units: ['c1'] }] };
  assert.equal(matchNoteChanges(title, round, {})[0]?.match, 'quote');
  const ambiguous = { ...round, units: [...round.units, { ...round.units[0], id: 'c2' }], loose: [...round.loose, { kind: 'change', units: ['c2'] }] };
  assert.deepEqual(matchNoteChanges({ ...title, quote: 'LaTeX' }, ambiguous, {}), [], 'a short repeated word is not enough to select a change');
});

test('an unrelated maketitle edit cannot suppress a title quote matched at its definition', () => {
  const before = String.raw`\title{Papilot for LaTeX Manuscripts}` + '\n\\maketitle\n';
  const after = before.replace('Manuscripts', 'Papers').replace('\\maketitle', '\\newpage\\maketitle');
  const repo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? before : after) }) } as unknown as Parameters<typeof diffUnits>[0];
  const units = diffUnits(repo, 'old', 'new').map(unit => ({ ...unit, old_context: { text: before, start: 0 } }));
  const round: NoteRound = { round: 1, units, sections: [], loose: units.map(unit => ({ kind: 'change', units: [unit.id] })) };
  const links = matchNoteChanges({ where: 'Page 1 · main.tex line 2', quote: 'Manuscripts', comment: 'Change this word.' }, round, {});
  assert.deepEqual(links.map(change => [change.match, change.units]), [['quote', [units[0].id]]]);
});

test('note links stay with the published run, never the queued follow-up or latest unrelated round', async () => {
  const task = { id: 'task', name: 'p-task', status: 'reviewing', review: { round: 3 } } as Task;
  const run = { id: 'run1', taskId: task.id, reviewRound: 1, status: 'completed' } as Run;
  const items: TimelineItem[] = [
    { id: run.id, taskId: task.id, type: 'user', text: '', meta: { notes: [note] }, createdAt: 1 },
    { id: 'queued', taskId: task.id, type: 'user', text: '', meta: { notes: [note] }, createdAt: 2 },
    { id: 'unchanged', taskId: task.id, type: 'user', text: '', meta: { notes: [note] }, createdAt: 3 },
  ];
  const routes: string[] = [];
  const client = { get: async (route: string) => { routes.push(route); return route.includes('/rounds/') ? detail : { decisions: { c1: 'accepted', c2: 'pending' } }; } } as unknown as ReviewClient;
  const results = await taskNoteResults(task, items, [run, { ...run, id: 'queued', reviewRound: 0, status: 'queued' }, { ...run, id: 'unchanged', reviewRound: null }], client);
  assert.deepEqual(results.map(result => [result.round, result.state]), [[1, 'matched'], [null, 'waiting'], [null, 'unmatched']]);
  assert.deepEqual(routes.sort(), ['/api/tasks/p-task/rounds/1', '/api/tasks/p-task/state?round=1']);
  const unpublished = await taskNoteResults(task, [items[1]], [{ ...run, id: 'queued', reviewRound: 0 }], client);
  assert.equal(unpublished[0].state, 'waiting', 'a finished run awaiting a successful build cannot use an older round');
  const legacy = { ...items[0], id: 'old', text: reviewNotesInstructions([{ where: 'Page 2 · main.tex lines 10–12', quote: note.quote, comment: note.comment }]), meta: undefined };
  const old = await taskNoteResults({ ...task, review: { ...task.review!, round: 1 } }, [legacy], [], client);
  assert.equal(old[0].state, 'matched');
  await assert.rejects(taskNoteResults(task, [items[0]], [run], { get: async () => ({}) } as unknown as ReviewClient), /could not be loaded/, 'missing review data is not reported as an unmatched note');
});

test('rejection in a follow-up round finds the same pending edit using its version hash', async () => {
  const task = { id: 'task', name: 'follow-up-reject', status: 'reviewing', review: { round: 2 } } as Task;
  const original = { ...detail.units[0], hash: 'original-proposal' };
  const rounds = [
    { ...detail, units: [original], sections: [], loose: [{ kind: 'change', units: ['c1'] }] },
    { ...detail, round: 2, units: [{ ...original, id: 'c2' }, { ...original, hash: 'unrelated' }], sections: [], loose: [] },
  ];
  const run = { id: 'r1', taskId: task.id, reviewRound: 1, status: 'completed' } as Run;
  const items: TimelineItem[] = [{ id: run.id, taskId: task.id, type: 'user', text: '', meta: { notes: [note] }, createdAt: 1 }];
  let state = 'pending';
  const client = { url: 'follow-up-reject', get: async (route: string) => route.includes('/rounds/') ? rounds[Number(route.at(-1)) - 1] : { decisions: { c1: state } } } as unknown as ReviewClient;
  const notes = await taskNoteResults(task, items, [run], client);
  assert.deepEqual(await notesForRejection(task, client, notes, 2, ['c2']), notes);
  assert.deepEqual(await notesForRejection(task, client, notes, 2, ['c1']), [], 'identical IDs across rounds are unrelated');
  state = 'accepted';
  assert.deepEqual(await notesForRejection(task, client, notes, 2, ['c2']), []);
});

test('option rebuilds retain accepted shared edits and follow pending fragments into the new round', async () => {
  const task = { id: 'task', name: 'p-task', status: 'reviewing', review: { round: 2 } } as Task;
  const run = { id: 'run', requestKey: 'options', prompt: '', createdAt: 1, finishedAt: 2, taskId: task.id, reviewRound: 2, noteRounds: { 0: 1 }, status: 'completed' } as Run;
  const item = { id: run.id, taskId: task.id, type: 'user', text: '', meta: { notes: [note] }, createdAt: 1 };
  const next: NoteRound = { round: 2, units: [{ ...detail.units[0], id: 'c7', new_text: 'A different option.' }], sections: [], loose: [{ kind: 'change', units: ['c7'] }] };
  const client = { get: async (route: string) => route.includes('/rounds/') ? route.endsWith('/1') ? detail : next : route.endsWith('=1') ? { decisions: { c1: 'pending', c2: 'accepted' } } : { decisions: { c7: 'pending' } } } as unknown as ReviewClient;
  const [result] = await taskNoteResults(task, [item], [run], client);
  assert.equal(result.round, 2);
  assert.deepEqual(result.changes.map(change => [change.round, change.units, change.state]), [[2, ['c7'], 'pending'], [1, ['c2'], 'accepted']]);
});

test('formatted PDF quotes select only their exact source edits, and unresolved quotes fail closed', () => {
  const before = 'The model is \\emph{fast} and the estimates are stable.\n';
  const after = before.replace('fast', 'efficient').replace('stable', 'robust');
  const repo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? before : after) }) } as unknown as Parameters<typeof diffUnits>[0];
  const units = diffUnits(repo, 'old', 'new').map(unit => ({ ...unit, old_context: { text: before, start: 0 } }));
  const round: NoteRound = { round: 1, units, sections: [], loose: [{ kind: 'change', units: units.map(unit => unit.id), before: [{ text: [{ text: 'The model is fast and the estimates are stable.' }] }] }] };
  const annotation = { where: 'main.tex line 1', quote: 'The model is fast', comment: 'Improve speed.' };
  assert.deepEqual(matchNoteChanges(annotation, round, {}).flatMap(change => change.units), [units[0].id]);
  assert.deepEqual(matchNoteChanges({ ...annotation, quote: 'the estimates are stable' }, round, {}).flatMap(change => change.units), [units[1].id]);
  assert.deepEqual(matchNoteChanges({ ...annotation, quote: 'Text generated by a macro' }, round, {}), [], 'a failed quote match must not widen to all edits on the source line');
  const repeated = { ...round, units: units.map(unit => ({ ...unit, old_context: { text: before + before, start: 0 } })) };
  assert.deepEqual(matchNoteChanges({ ...annotation, where: 'main.tex lines 1–2' }, repeated, {}), [], 'an ambiguous quote must not widen to all edits either');
  assert.deepEqual(matchNoteChanges(annotation, repeated, {}).flatMap(change => change.units), [units[0].id], 'the original manuscript line disambiguates repeated text');
  for (const command of ['\\label', '\\cite', '\\custom']) {
    const hidden = { ...round, units: units.map(unit => ({ ...unit, old_context: { text: before + `${command}{hidden phrase}`, start: 0 } })) };
    assert.deepEqual(matchNoteChanges({ ...annotation, quote: 'hidden phrase' }, hidden, {}), [], 'macro arguments are not proof of printed text');
  }
});

test('a literal citation elsewhere cannot override an anchored generated citation', () => {
  const rendered = 'The method is fast according to [1].';
  const latex = String.raw`The method is fast according to \cite{ref}.`;
  const check = (separator: string) => {
    const before = latex + separator + rendered;
    const after = before.replace('fast', 'efficient').replace('fast', 'robust');
    const repo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? before : after) }) } as unknown as Parameters<typeof diffUnits>[0];
    const units = diffUnits(repo, 'old', 'new').map(unit => ({ ...unit, old_context: { text: before, start: 0 } }));
    const round: NoteRound = { round: 1, units, sections: [], loose: units.map(unit => ({ kind: 'change', units: [unit.id], before: [{ text: [{ text: rendered }] }] })) };
    const annotation = { where: 'main.tex line 1', quote: rendered, comment: 'Clarify.' };
    return matchNoteChanges(annotation, round, {}).flatMap(change => change.units);
  };
  assert.deepEqual(check('\n'), ['c001']);
  assert.deepEqual(check(' '), [], 'identical printed passages on the same line are ambiguous');
});

test('a selection wholly inside inline math links to its own source edit', () => {
  for (const expression of ['$x = 1$', String.raw`\(x = 1\)`]) {
    const before = `The solution is ${expression}. Another estimate is stable.`;
    const after = before.replace('x = 1', 'x = 2').replace('stable', 'robust');
    const repo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? before : after) }) } as unknown as Parameters<typeof diffUnits>[0];
    const units = diffUnits(repo, 'old', 'new').map(unit => ({ ...unit, old_context: { text: before, start: 0 } }));
    const round: NoteRound = { round: 1, units, sections: [], loose: [{ kind: 'change', units: units.map(unit => unit.id), before: [{ text: [{ text: 'The solution is x = 1. Another estimate is stable.' }] }] }] };
    const note = { where: 'main.tex line 1', quote: 'x = 1', comment: 'Correct the result.' };
    assert.deepEqual(matchNoteChanges(note, round, {}).flatMap(change => change.units), [units[0].id]);
    assert.deepEqual(matchNoteChanges({ ...note, quote: 'x = 3' }, round, {}), []);
  }
});

test('a literal score cannot choose between identical rendered passages with different generated spans', () => {
  const before = 'The value is $fast$ and stable. The value is fast and $stable$.';
  const after = before.replace('and stable.', 'and robust.').replace('is fast and', 'is efficient and');
  const repo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? before : after) }) } as unknown as Parameters<typeof diffUnits>[0];
  const units = diffUnits(repo, 'old', 'new').map(unit => ({ ...unit, old_context: { text: before, start: 0 } }));
  const quote = 'The value is fast and stable.';
  const round: NoteRound = { round: 1, units, sections: [], loose: [{ kind: 'change', units: units.map(unit => unit.id), before: [{ text: [{ text: quote }, { text: quote }] }] }] };
  assert.deepEqual(matchNoteChanges({ where: 'main.tex line 1', quote, comment: 'Clarify.' }, round, {}), []);
});

test('repeated short quotes use original source lines, including clipped context excerpts', () => {
  const before = 'Header.\nA small example.\nUnchanged.\nAnother small example.\n';
  const after = before.replaceAll('small', 'short');
  const repo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? before : after) }) } as unknown as Parameters<typeof diffUnits>[0];
  const units = diffUnits(repo, 'old', 'new').map(unit => ({ ...unit, old_context: { text: before.slice(4), start: 4 } }));
  const round: NoteRound = { round: 1, units, sections: [], loose: units.map(unit => ({ kind: 'change', units: [unit.id] })) };
  const annotation = { where: 'main.tex line 2', quote: 'small', comment: 'Shorten.' };
  assert.deepEqual(matchNoteChanges(annotation, round, {}).flatMap(change => change.units), [units[0].id]);
  assert.deepEqual(matchNoteChanges({ ...annotation, where: 'main.tex line 4' }, round, {}).flatMap(change => change.units), [units[1].id]);
  assert.deepEqual(matchNoteChanges({ ...annotation, where: 'main.tex lines 2–4' }, round, {}), []);
  assert.deepEqual(matchNoteChanges({ ...annotation, where: 'Round 1 · main.tex line 2' }, round, {}), [], 'review lines refer to a different source revision');
  assert.deepEqual(matchNoteChanges({ ...annotation, where: 'Page 1' }, round, {}), []);
  const sameLine = { ...round, units: units.map(unit => ({ ...unit, old_context: { text: before.replaceAll('\n', ' '), start: 0 } })) };
  assert.deepEqual(matchNoteChanges(annotation, sameLine, {}), [], 'two occurrences on the same line remain ambiguous');
});

test('notes beside rewritten math and lists keep independent badges, options and acceptance', async () => {
  const fixture = new Fixture();
  const before = 'A small example.\n\n\\[\\begin{aligned}x &= 1 \\\\ y &= 2\\end{aligned}\\]\n\nThe intermediate result is clear.\n\n\\begin{enumerate}\n\\item First check.\n\\item Second check.\n\\end{enumerate}\n\nThe compiler gives immediate feedback.\n\nThe Boolean argument reveals an error.\n';
  const after = before.replace('small', 'short').replace('y &= 2', 'y &= 3').replace('clear', 'concise')
    .replace('\\begin{enumerate}\n', '').replaceAll('\\item ', '').replace('\\end{enumerate}\n', '')
    .replace('immediate', 'early').replace('an error', 'a type error');
  try {
    fixture.write(METHOD, before);
    const app = fixture.app(); await app.ready;
    const task = app.tasks.create('independent-notes', 'Independent notes', [], ['paper']);
    fixture.edit(task, METHOD, before, after);
    const published = fakeRound(app, task.name), detail = app.review.roundDetail(task.name, published.number);
    // All changes can share a PDF crop without sharing their decision units.
    const round: NoteRound = { ...detail, sections: [], loose: [{ kind: 'change', units: detail.units.map(unit => unit.id) }] };
    const quotes = ['small', 'The intermediate result is clear.', 'The compiler gives immediate feedback.', 'The Boolean argument reveals an error.'];
    const links = quotes.map(quote => matchNoteChanges({ where: `${METHOD} line ${before.slice(0, before.indexOf(quote)).split('\n').length}`, quote, comment: 'Clarify.' }, round, {}).flatMap(change => change.units));
    assert.ok(links.every(ids => ids.length > 0));
    assert.equal(new Set(links.flat()).size, links.flat().length, 'the four note badges never point at the same unit');
    const selected = published.units.filter(unit => links[1].includes(unit.id));
    assert.equal(selected.length, 1);
    const variants = ['brief', 'explicit'].map(text => optionCandidate(published.units, [{ unit: selected[0].id, text }], () => after));
    assert.notEqual(variants[0].files[METHOD]?.toString(), variants[1].files[METHOD]?.toString());
    assert.equal(variants[0].files[METHOD]?.toString(), after.replace('concise', 'brief'));
    assert.equal(variants[1].files[METHOD]?.toString(), after.replace('concise', 'explicit'));
    await app.review.decide(task.name, { action: 'accept', round: published.number, changes: links[1] });
    assert.equal(fixture.read(METHOD), before.replace('clear', 'concise'), 'accepting note 7 cannot accept note 3, 8, 9 or the math/list');
    const decisions = app.review.decisions(task.name, published);
    assert.ok([...links[0], ...links[2], ...links[3]].every(id => decisions[id] === 'pending'));
  } finally { await fixture.close(); }
});

test('short included sources retain exact note identity and decisions across option rounds', async () => {
  const text = 'A fast dog.\n', unit = { id: 'a', file: 'sentence.tex', old_start: 1, old_end: 1, old_text: 'fast', new_text: 'quick', text_ops: [['replace', 2, 6, 2, 7]] as NoteRound['units'][number]['text_ops'], old_context: { text, start: 0 } };
  const rounds: Record<number, NoteRound> = {
    1: { before: 'same-base', round: 1, units: [unit], sections: [], loose: [{ kind: 'change', units: ['a'] }] },
    2: { before: 'same-base', round: 2, units: [{ ...unit, id: 'b', new_text: 'speedy' }], sections: [], loose: [{ kind: 'change', units: ['b'] }] },
  };
  const task = { id: 'task', name: 'task', status: 'reviewing', review: { round: 2 } } as Task;
  const run = { id: 'run', requestKey: 'options', prompt: '', createdAt: 1, finishedAt: 2, taskId: task.id, status: 'completed', reviewRound: 2, noteRounds: { 0: 1 } } as Run;
  const item = { id: 'run', taskId: task.id, type: 'user', createdAt: 1, text: '', meta: { notes: [{ where: 'sentence.tex line 1', quote: text, comment: 'Improve.' }] } };
  const client = { get: async (route: string) => route.includes('/rounds/') ? rounds[Number(route.split('/').at(-1))] : { decisions: route.endsWith('=1') ? { a: 'pending' } : { b: 'accepted' } } } as unknown as ReviewClient;
  const [result] = await taskNoteResults(task, [item], [run], client);
  assert.equal(result.round, 2);
  assert.deepEqual(result.changes.map(change => [change.round, change.units, change.state]), [[2, ['b'], 'accepted']]);
  rounds[2].before = 'different-base';
  const [unresolved] = await taskNoteResults(task, [item], [run], client);
  assert.equal(unresolved.round, 1, 'offsets alone must not match against a different baseline');
});

test('short note sources retain their identity after accepting another file', async () => {
  const fixture = new Fixture(), file = 'paper/short.tex', text = 'A fast dog.\n';
  try {
    fixture.write(file, text);
    fixture.repo.run(['add', file]);
    fixture.repo.run(['commit', '-qm', 'Add included source']);
    const app = fixture.app(); await app.ready;
    const engineTask = app.tasks.create('short-note', 'Short note', [], ['paper'], true);
    fixture.edit(engineTask, file, 'fast', 'quick');
    fixture.edit(engineTask, METHOD, 'Method sentence 2.', 'Approach sentence 2.');
    const first = fakeRound(app, engineTask.name);
    await app.review.decide(engineTask.name, { round: first.number, action: 'accept', changes: first.units.filter(unit => unit.file === METHOD).map(unit => unit.id) });
    fixture.edit(engineTask, file, 'quick', 'speedy');
    const second = fakeRound(app, engineTask.name);
    await app.review.decide(engineTask.name, { round: second.number, action: 'accept', changes: second.units.filter(unit => unit.file === file).map(unit => unit.id) });
    const old = app.review.roundDetail(engineTask.name, first.number), next = app.review.roundDetail(engineTask.name, second.number);
    assert.notEqual(old.before, next.before, 'accepting another file changes the baseline commit');
    const hash = createHash('sha256').update(text).digest('hex');
    assert.equal(old.units.find(unit => unit.file === file)?.old_context?.source_hash, hash);
    assert.equal(next.units.find(unit => unit.file === file)?.old_context?.source_hash, hash);
    const task = { id: 'task', name: engineTask.name, status: 'reviewing', review: { round: second.number } } as Task;
    const run = { id: 'run', requestKey: 'options', prompt: '', createdAt: 1, finishedAt: 2, taskId: task.id, status: 'completed', reviewRound: second.number, noteRounds: { 0: first.number } } as Run;
    const item = { id: run.id, taskId: task.id, type: 'user', text: '', createdAt: 1, meta: { notes: [{ where: `${file} line 1`, quote: text, comment: 'Improve.' }] } };
    const client = { get: async (route: string) => {
      const number = Number(route.match(/(?:rounds\/|round=)(\d+)/)![1]);
      const round = app.review.roundDetail(engineTask.name, number);
      return route.includes('/rounds/') ? { ...round, loose: [{ kind: 'change', units: round.units.map(unit => unit.id) }] } : { decisions: app.review.decisions(engineTask.name, app.review.round(engineTask.name, number)) };
    } } as unknown as ReviewClient;
    const [result] = await taskNoteResults(task, [item], [run], client);
    assert.equal(result.round, second.number);
    assert.deepEqual(result.changes.map(change => change.state), ['accepted']);
  } finally { await fixture.close(); }
});

test('a rendered round is read once for a burst of note requests; one still rendering is read afresh', async () => {
  const { readRound } = await import('../src/server/note-results.ts');
  let reads = 0, rendering: string | undefined = 'pending';
  const client = { url: 'http://engine-reuse-test', token: '', get: async () => { reads++; return { round: 1, units: [], sections: [], loose: [], ...(rendering ? { rendering } : {}) }; }, post: async () => ({}) };
  await readRound(client as any, { name: 'reuse' }, 1);
  await readRound(client as any, { name: 'reuse' }, 1);
  assert.equal(reads, 2, 'A round still rendering is not shared');
  rendering = undefined;
  await readRound(client as any, { name: 'reuse' }, 1);
  await Promise.all([readRound(client as any, { name: 'reuse' }, 1), readRound(client as any, { name: 'reuse' }, 1)]);
  assert.equal(reads, 3, 'Once rendered, the round is read once');
  await readRound(client as any, { name: 'reuse' }, 2);
  assert.equal(reads, 4, 'Each round is its own read');
});

test('agent-declared links associate cross-file edits, adjacent insertions, same-line other clauses, and deletions', async () => {
  const introBefore = 'In this section, we evaluate our method on three benchmarks.\n';
  const introAfter = 'In this section, we evaluate our method on four benchmarks including ImageNet.\nWe also include an ablation study in the appendix.\n';
  const bibBefore = '@article{old2024, title={Old}}\n';
  const bibAfter = '@article{smith2026, title={New Benchmark}}\n';
  const delBefore = 'Keep this sentence. Remove this redundant clause.\n';
  const delAfter = 'Keep this sentence.\n';

  const repo = {
    changedFiles: () => ['intro.tex', 'refs.bib', 'discussion.tex'],
    blobs: (rev: string) => ({
      'intro.tex': Buffer.from(rev === 'old' ? introBefore : introAfter),
      'refs.bib': Buffer.from(rev === 'old' ? bibBefore : bibAfter),
      'discussion.tex': Buffer.from(rev === 'old' ? delBefore : delAfter),
    }),
  } as unknown as Parameters<typeof diffUnits>[0];
  const rawUnits = diffUnits(repo, 'old', 'new');
  const texts: Record<string, string> = { 'intro.tex': introBefore, 'refs.bib': bibBefore, 'discussion.tex': delBefore };
  const units = rawUnits.map(unit => ({ ...unit, old_context: { text: texts[unit.file], start: 0 } }));
  const round: NoteRound = {
    round: 1,
    units,
    sections: [],
    loose: units.map(unit => ({ kind: 'change', units: [unit.id] })),
  };

  // Note 1 highlights "our method" (untouched characters!) and asks to mention ImageNet, add a paragraph, and fix refs.bib.
  const note1: NoteSummary = { id: 'n1', where: 'Page 1 · intro.tex line 1', quote: 'our method', comment: 'Add ImageNet, mention ablation, and update refs.bib.', anchor: { sources: [{ file: 'intro.tex', lines: [1, 1] }] } };
  // Without agent links, none of those edits touch the characters of "our method".
  assert.deepEqual(matchNoteChanges(note1, round, {}), []);

  // With agent-declared links, every declared edit across intro.tex and refs.bib associates cleanly.
  const linked1 = matchNoteChanges(note1, round, {}, undefined, [
    { file: 'intro.tex', text: 'we evaluate our method on four benchmarks including ImageNet' },
    { file: 'intro.tex', text: 'ablation study in the appendix' },
    { file: 'refs.bib', text: 'smith2026' },
    { file: 'nonexistent.tex', text: 'hallucinated edit' },
  ]);
  const matchedFiles = [...new Set(linked1.flatMap(change => change.units).map(id => units.find(u => u.id === id)!.file))].sort();
  assert.deepEqual(matchedFiles, ['intro.tex', 'refs.bib']);
  assert.ok(linked1.every(change => change.match === 'agent'));

  // Note 2 is a pure deletion declared with `removed`.
  const note2: NoteSummary = { id: 'n2', where: 'Page 2 · discussion.tex line 1', quote: 'Keep this sentence.', comment: 'Delete the second sentence.', anchor: { sources: [{ file: 'discussion.tex', lines: [1, 1] }] } };
  const linked2 = matchNoteChanges(note2, round, {}, undefined, [
    { file: 'discussion.tex', removed: 'Remove this redundant clause.' },
  ]);
  assert.equal(linked2.length, 1);
  assert.equal(units.find(u => u.id === linked2[0].units[0])?.file, 'discussion.tex');

  // Verify taskNoteResults picks up both run.noteLinks and run.noteOptions fallback.
  const task = { id: 't-agent', name: 'p-agent', status: 'reviewing', review: { round: 1 } } as Task;
  const run = {
    id: 'run-agent',
    taskId: task.id,
    requestKey: 'req-agent',
    prompt: '',
    status: 'completed',
    createdAt: 1,
    finishedAt: 2,
    reviewRound: 1,
    noteLinks: [{ note: 1, edits: [{ file: 'refs.bib', text: 'smith2026' }] }],
    noteOptions: [{ note: 2, current: { label: 'Main', reason: 'Direct.' }, options: [{ label: 'Alt', reason: 'Other.', edits: [{ file: 'intro.tex', find: 'ablation study in the appendix', replace: 'ablation study' }] }] }],
  } as Run;
  const items: TimelineItem[] = [{ id: run.id, taskId: task.id, type: 'user', text: '', createdAt: 1, meta: { notes: [note1, note2] } }];
  const client = { url: 'agent-links-test', get: async (route: string) => route.includes('/rounds/') ? round : { decisions: {} } } as unknown as ReviewClient;
  const results = await taskNoteResults(task, items, [run], client);
  assert.equal(results[0].state, 'matched');
  assert.equal(units.find(u => u.id === results[0].changes[0].units[0])?.file, 'refs.bib');
  assert.equal(results[1].state, 'matched');
  assert.equal(units.find(u => u.id === results[1].changes[0].units[0])?.file, 'intro.tex');
});

test('quoteSource handles LaTeX spacing, cross-references, color wrappers, Markdown links/percentages, and Typst syntax', () => {
  const check = (file: string, before: string, after: string, renderedBefore: string, quote: string) => {
    const repo = { changedFiles: () => [file], blobs: (rev: string) => ({ [file]: Buffer.from(rev === 'old' ? before : after) }) } as unknown as Parameters<typeof diffUnits>[0];
    const units = diffUnits(repo, 'old', 'new').map(unit => ({ ...unit, old_context: { text: before, start: 0 } }));
    const round: NoteRound = {
      round: 1,
      units,
      sections: [],
      loose: [{ kind: 'change', units: units.map(u => u.id), before: [{ text: [{ text: renderedBefore }] }] }],
    };
    const annotation: NoteSummary = { where: `${file} line 1`, quote, comment: 'Revise.' };
    return matchNoteChanges(annotation, round, {}).flatMap(change => change.units);
  };

  // LaTeX escaped space (`Fig.\ 1`) and thin space (`10\,ms`)
  assert.equal(
    check('main.tex', 'See Fig.\\ 1 for 10\\,ms fast latency.\n', 'See Fig.\\ 1 for 10\\,ms low latency.\n', 'See Fig. 1 for 10 ms fast latency.', 'See Fig. 1 for 10 ms fast latency.').length,
    1,
  );
  // LaTeX cross-reference (`\ref{tab:1}`) and `\textcolor{red}{...}`
  assert.equal(
    check('main.tex', 'As shown in Table~\\ref{tab:1}, our \\textcolor{red}{fast} model converges.\n', 'As shown in Table~\\ref{tab:1}, our \\textcolor{red}{efficient} model converges.\n', 'As shown in Table 1, our fast model converges.', 'As shown in Table 1, our fast model converges.').length,
    1,
  );
  // Markdown link + percent sign (must not treat `%` as LaTeX comment!)
  assert.equal(
    check('paper.md', 'The [fast](https://example.org/speed) model reaches 95% accuracy on tests.\n', 'The [fast](https://example.org/speed) model reaches 96% accuracy on tests.\n', 'The fast model reaches 95% accuracy on tests.', 'The fast model reaches 95% accuracy on tests.').length,
    1,
  );
  // Typst formatting, link, citation, and percent sign
  assert.equal(
    check('paper.typ', 'The #emph[fast] method @smith reaches 95% accuracy.\n', 'The #emph[fast] method @smith reaches 96% accuracy.\n', 'The fast method [1] reaches 95% accuracy.', 'The fast method [1] reaches 95% accuracy.').length,
    1,
  );
});

test('taskNoteResults carries pending note links forward into later review rounds by unique hash', async () => {
  const task = { id: 'carry-task', name: 'p-carry', status: 'reviewing', review: { round: 2 } } as Task;
  const run = { id: 'run-1', taskId: task.id, requestKey: 'r1', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 1 } as Run;
  const item: TimelineItem = { id: run.id, taskId: task.id, type: 'user', text: '', createdAt: 1, meta: { notes: [note] } };
  const round1: NoteRound = {
    round: 1,
    units: [
      { ...detail.units[0], id: 'c1', hash: 'hash-accepted' },
      { ...detail.units[1], id: 'c2', hash: 'hash-carried' },
    ],
    sections: [],
    loose: [{ kind: 'change', units: ['c1'] }, { kind: 'change', units: ['c2'] }],
  };
  const round2: NoteRound = {
    round: 2,
    units: [
      { ...detail.units[1], id: 'c9', hash: 'hash-carried' },
      { ...detail.units[3], id: 'c10', hash: 'hash-new-edit' },
    ],
    sections: [],
    loose: [{ kind: 'change', units: ['c9'] }, { kind: 'change', units: ['c10'] }],
  };
  const client = {
    url: 'carry-forward-test',
    get: async (route: string) => {
      if (route.endsWith('/rounds/1')) return round1;
      if (route.endsWith('/rounds/2')) return round2;
      if (route.endsWith('round=1')) return { decisions: { c1: 'accepted', c2: 'pending' } };
      return { decisions: { c9: 'pending', c10: 'pending' } };
    },
  } as unknown as ReviewClient;
  const [result] = await taskNoteResults(task, [item], [run], client);
  assert.equal(result.round, 2);
  assert.equal(result.state, 'matched');
  assert.deepEqual(
    result.changes.map(change => [change.round, change.stop, change.units, change.state]),
    [
      [2, 0, ['c9'], 'pending'],
      [1, 0, ['c1'], 'accepted'],
    ],
  );
});

test('declared-link matching avoids short-token blasts, zero-width bleed, option cross-contamination, and supports multi-unit sentences', async () => {
  const before = 'The model is fast and the estimates are stable. Delete me.\n';
  const after = 'The model is efficient and the estimates are robust.\n';
  const repo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? before : after) }) } as unknown as Parameters<typeof diffUnits>[0];
  const units = diffUnits(repo, 'old', 'new').map(unit => ({ ...unit, old_context: { text: before, start: 0 } }));
  const round: NoteRound = {
    round: 1,
    units,
    sections: [],
    loose: [{ kind: 'change', units: units.map(u => u.id), before: [{ text: [{ text: before }] }] }],
  };

  // Multi-unit revised sentence matches both replacement units, NOT the trailing pure deletion!
  const multi = matchNoteChanges({ where: 'main.tex line 1', quote: 'unrelated', comment: 'Rewrite.' }, round, {}, undefined, [
    { file: 'main.tex', text: 'The model is efficient and the estimates are robust.' },
  ]);
  assert.equal(multi.length, 1);
  assert.equal(multi[0].units.length, 2, 'matches both replacement units without bleeding into the adjacent deletion');
  assert.ok(multi[0].units.every(id => Boolean(units.find(u => u.id === id)?.new_text)));

  // Ambiguous short token ("t" appears in both "efficient" and "robust") must not blast every unit.
  assert.deepEqual(matchNoteChanges({ where: 'main.tex line 1', quote: 'unrelated', comment: 'Short.' }, round, {}, undefined, [
    { file: 'main.tex', text: 't' },
  ]), []);

  // Padded noteOptions on Note 1 must not cross-contaminate Note 2's edit when Note 1 already matched heuristically.
  const task = { id: 'no-bleed', name: 'p-no-bleed', status: 'reviewing', review: { round: 1 } } as Task;
  const run = {
    id: 'run-bleed',
    taskId: task.id,
    requestKey: 'req-bleed',
    prompt: '',
    status: 'completed',
    createdAt: 1,
    finishedAt: 2,
    reviewRound: 1,
    noteOptions: [{
      note: 1,
      current: { label: 'Main', reason: 'Direct.' },
      options: [{
        label: 'Alt',
        reason: 'Other.',
        edits: [{ file: 'main.tex', find: 'The model is efficient and the estimates are robust.', replace: 'The model is quick and the estimates are robust.' }],
      }],
    }],
  } as Run;
  const items: TimelineItem[] = [{
    id: run.id,
    taskId: task.id,
    type: 'user',
    text: '',
    createdAt: 1,
    meta: { notes: [{ where: 'main.tex line 1', quote: 'The model is fast', comment: 'Improve speed.' }] },
  }];
  const client = { url: 'no-bleed-test', get: async (route: string) => route.includes('/rounds/') ? round : { decisions: {} } } as unknown as ReviewClient;
  const [res] = await taskNoteResults(task, items, [run], client);
  assert.deepEqual(res.changes.flatMap(c => c.units), [units[0].id]);
});

test('3-round carry-forward preserves Round-2 acceptance without reverting to Round 1 and carries formatting companions', async () => {
  const task = { id: 'carry3', name: 'p-carry3', status: 'reviewing', review: { round: 3 } } as Task;
  const run = { id: 'r1', taskId: task.id, requestKey: 'r1', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 1 } as Run;
  const item: TimelineItem = { id: run.id, taskId: task.id, type: 'user', text: '', createdAt: 1, meta: { notes: [{ ...note, quote: 'The original technical sentence.' }] } };
  const r1: NoteRound = {
    round: 1,
    units: [
      { ...detail.units[0], id: 'c1', hash: 'h-main' },
      { ...detail.units[0], id: 'c1-fmt', old_text: '\n', new_text: ' ', formattingFor: 'c1', hash: 'dup-space' },
    ],
    sections: [],
    loose: [{ kind: 'change', units: ['c1', 'c1-fmt'] }],
  };
  const r2: NoteRound = {
    round: 2,
    units: [
      { ...detail.units[0], id: 'c5', hash: 'h-main' },
      { ...detail.units[0], id: 'c5-fmt', old_text: '\n', new_text: ' ', formattingFor: 'c5', hash: 'dup-space' },
      { ...detail.units[3], id: 'c6', hash: 'dup-space' },
    ],
    sections: [],
    loose: [{ kind: 'change', units: ['c5', 'c5-fmt'] }, { kind: 'change', units: ['c6'] }],
  };
  const r3: NoteRound = {
    round: 3,
    units: [{ ...detail.units[3], id: 'c8', hash: 'h-other' }],
    sections: [],
    loose: [{ kind: 'change', units: ['c8'] }],
  };
  const client = {
    url: 'carry3-test',
    get: async (route: string) => {
      if (route.endsWith('/rounds/1')) return r1;
      if (route.endsWith('/rounds/2')) return r2;
      if (route.endsWith('/rounds/3')) return r3;
      if (route.endsWith('round=1')) return { decisions: { c1: 'pending', 'c1-fmt': 'pending' } };
      if (route.endsWith('round=2')) return { decisions: { c5: 'accepted', 'c5-fmt': 'accepted', c6: 'pending' } };
      return { decisions: { c8: 'pending' } };
    },
  } as unknown as ReviewClient;
  const [result] = await taskNoteResults(task, [item], [run], client);
  assert.equal(result.round, 2, 'accepted in Round 2 must not revert to Round 1 when Round 3 arrives');
  assert.deepEqual(
    result.changes.map(c => [c.round, c.units, c.state]),
    [[2, ['c5', 'c5-fmt'], 'accepted']],
  );
});

test('notesForRejection handles earlier-round rejections after carry-forward, and carry-forward never teleports across ambiguous rounds', async () => {
  const task = { id: 'rej-carry', name: 'p-rej-carry', status: 'reviewing', review: { round: 2 } } as Task;
  const run = { id: 'r1', taskId: task.id, requestKey: 'r1', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 1 } as Run;
  const item: TimelineItem = { id: run.id, taskId: task.id, type: 'user', text: '', createdAt: 1, meta: { notes: [note] } };
  const r1: NoteRound = { round: 1, units: [{ ...detail.units[0], id: 'c1', hash: 'h-carried' }], sections: [], loose: [{ kind: 'change', units: ['c1'] }] };
  const r2: NoteRound = { round: 2, units: [{ ...detail.units[0], id: 'c9', hash: 'h-carried' }], sections: [], loose: [{ kind: 'change', units: ['c9'] }] };
  const client = {
    url: 'rej-carry-test',
    get: async (route: string) => {
      if (route.endsWith('/rounds/1')) return r1;
      if (route.endsWith('/rounds/2')) return r2;
      return { decisions: route.endsWith('=1') ? { c1: 'pending' } : { c9: 'pending' } };
    },
  } as unknown as ReviewClient;
  const notes = await taskNoteResults(task, [item], [run], client);
  assert.equal(notes[0].round, 2);
  // Rejecting c1 from Round 1's view (both with and without key) still finds the carried note.
  assert.deepEqual(await notesForRejection(task, client, notes, 1, ['c1']), notes);
  assert.deepEqual(await notesForRejection(task, client, notes, 1, ['c1'], notes[0].key), notes);

  // Ambiguous duplicate hash in Round 2 must terminate carry-forward so Round 3 cannot hijack the note.
  const task3 = { id: 'no-teleport', name: 'p-no-teleport', status: 'reviewing', review: { round: 3 } } as Task;
  const r2Dup: NoteRound = {
    round: 2,
    units: [
      { ...detail.units[0], id: 'c1_r2', hash: 'h-carried' },
      { ...detail.units[3], id: 'c2_r2', hash: 'h-carried' },
    ],
    sections: [],
    loose: [{ kind: 'change', units: ['c1_r2'] }, { kind: 'change', units: ['c2_r2'] }],
  };
  const r3Unrelated: NoteRound = {
    round: 3,
    units: [{ ...detail.units[3], id: 'c2_r3', hash: 'h-carried' }],
    sections: [],
    loose: [{ kind: 'change', units: ['c2_r3'] }],
  };
  const client3 = {
    url: 'no-teleport-test',
    get: async (route: string) => {
      if (route.endsWith('/rounds/1')) return r1;
      if (route.endsWith('/rounds/2')) return r2Dup;
      if (route.endsWith('/rounds/3')) return r3Unrelated;
      return { decisions: { c1: 'pending', c1_r2: 'accepted', c2_r2: 'pending', c2_r3: 'pending' } };
    },
  } as unknown as ReviewClient;
  const [noTeleport] = await taskNoteResults(task3, [item], [run], client3);
  assert.equal(noTeleport.round, 1, 'ambiguous intermediate round must not teleport note onto unrelated Round 3 unit');
  // notesForRejection must likewise refuse to teleport across the ambiguous Round 2 onto Round 3.
  assert.deepEqual(await notesForRejection(task3, client3, [noTeleport], 3, ['c2_r3']), []);
  await assert.rejects(() => notesForRejection(task3, client3, [noTeleport], 3, ['c2_r3'], noTeleport.key));

  // An unplaced unit already decided in an intermediate round must also stop carry-forward.
  const taskUnplaced = { id: 'no-unplaced-hijack', name: 'p-no-unplaced', status: 'reviewing', review: { round: 3 } } as Task;
  const r2UnplacedAccepted = {
    round: 2,
    rendering: 'rendering',
    units: [{ ...detail.units[0], id: 'c1_r2', hash: 'h-carried' }],
    sections: [],
    loose: [],
  } as unknown as NoteRound;
  const clientUnplaced = {
    url: 'no-unplaced-test',
    get: async (route: string) => {
      if (route.endsWith('/rounds/1')) return r1;
      if (route.endsWith('/rounds/2')) return r2UnplacedAccepted;
      if (route.endsWith('/rounds/3')) return r3Unrelated;
      return { decisions: { c1: 'pending', c1_r2: 'accepted', c2_r3: 'pending' } };
    },
  } as unknown as ReviewClient;
  const [noUnplacedHijack] = await taskNoteResults(taskUnplaced, [item], [run], clientUnplaced);
  assert.equal(noUnplacedHijack.round, 1, 'an already-accepted unplaced intermediate unit must not carry forward to Round 3');

  // A missing hash in an intermediate failed render must also terminate carry-forward (never hijack Round 3).
  const taskFailed = { id: 'no-failed-hijack', name: 'p-no-failed', status: 'reviewing', review: { round: 3 } } as Task;
  const r2FailedRemoved = {
    round: 2,
    rendering: 'failed',
    units: [],
    sections: [],
    loose: [],
  } as unknown as NoteRound;
  const clientFailed = {
    url: 'no-failed-test',
    get: async (route: string) => {
      if (route.endsWith('/rounds/1')) return r1;
      if (route.endsWith('/rounds/2')) return r2FailedRemoved;
      if (route.endsWith('/rounds/3')) return r3Unrelated;
      return { decisions: { c1: 'pending', c2_r3: 'pending' } };
    },
  } as unknown as ReviewClient;
  const [noFailedHijack] = await taskNoteResults(taskFailed, [item], [run], clientFailed);
  assert.equal(noFailedHijack.round, 1, 'a missing hash in an intermediate failed render must not carry forward to Round 3');

  // Pass 8 Finding 3: Identical blank-line-delimited paragraphs on lines 3 and 7 share the engine's actual
  // versionHash on the same baseline; Round 2 replacing line 7 after restoring line 3 must NOT transfer the
  // line 3 note, return it on rejection, or rebase its options onto line 7.
  const sameBaseDoc = 'Intro.\n\nThe model is slow.\n\nMiddle.\n\nThe model is slow.\n\nOutro.\n';
  const sameBaseR1Doc = 'Intro.\n\nThe model is fast.\n\nMiddle.\n\nThe model is slow.\n\nOutro.\n';
  const sameBaseR2Doc = 'Intro.\n\nThe model is slow.\n\nMiddle.\n\nThe model is fast.\n\nOutro.\n';
  const sameBaseSha = createHash('sha256').update(sameBaseDoc, 'utf8').digest('hex');
  const buildSameBaseUnit = (afterDoc: string) => {
    const repo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? sameBaseDoc : afterDoc) }) } as unknown as Parameters<typeof diffUnits>[0];
    const [u] = diffUnits(repo, 'old', 'new');
    return {
      ...u,
      hash: versionHash(u, Buffer.from(sameBaseDoc), Buffer.from(afterDoc)),
      old_context: { text: sameBaseDoc, start: 0, source_hash: sameBaseSha },
    };
  };
  const line3Unit = buildSameBaseUnit(sameBaseR1Doc);
  const line7Unit = buildSameBaseUnit(sameBaseR2Doc);
  assert.equal(line3Unit.hash, line7Unit.hash, 'engine versionHash collides for identical blank-line-delimited paragraphs');
  const sameBaseR1: NoteRound = { round: 1, before: 'base-commit', units: [line3Unit], sections: [], loose: [{ kind: 'change', units: [line3Unit.id] }] };
  const sameBaseR2: NoteRound = { round: 2, before: 'base-commit', units: [line7Unit], sections: [], loose: [{ kind: 'change', units: [line7Unit.id] }] };
  const sameBaseNote: NoteSummary = { id: 'n-line3', where: 'main.tex line 3', quote: 'The model is slow.', comment: 'Speed up.', anchor: { sources: [{ file: 'main.tex', lines: [3, 3] }] } };
  const sameBaseTask = { id: 'same-base-loc', name: 'p-same-base-loc', status: 'reviewing', review: { round: 2 } } as Task;
  const sameBaseRun = { id: 'run-sb', taskId: sameBaseTask.id, requestKey: 'run-sb', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 1 } as Run;
  const sameBaseItem: TimelineItem = { id: 'run-sb', taskId: sameBaseTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [sameBaseNote] } };
  const sameBaseClient = {
    url: 'same-base-loc-test',
    get: async (route: string) => {
      if (route.endsWith('/rounds/1')) return sameBaseR1;
      if (route.endsWith('/rounds/2')) return sameBaseR2;
      return { decisions: { [line3Unit.id]: 'pending' } };
    },
  } as unknown as ReviewClient;
  const sameBaseResults = await taskNoteResults(sameBaseTask, [sameBaseItem], [sameBaseRun], sameBaseClient);
  assert.equal(sameBaseResults[0].round, 1, 'identical-hash change on line 7 must not inherit line 3 note');
  assert.deepEqual(await notesForRejection(sameBaseTask, sameBaseClient, sameBaseResults, 2, [line7Unit.id]), []);
  await assert.rejects(() => notesForRejection(sameBaseTask, sameBaseClient, sameBaseResults, 2, [line7Unit.id], sameBaseResults[0].key));
  assert.deepEqual(rebaseNoteOptions([
    { id: 'current', label: 'Initial', edits: [{ unit: line3Unit.id, text: 'fast' }] },
    { id: 'alt', label: 'Quick', reason: 'Shorter.', edits: [{ unit: line3Unit.id, text: 'quick' }] },
  ], [line3Unit], [line7Unit], true), [], 'same-baseline option rebasing must verify original offsets');

  // Pass 9 Finding 1: Even when an accepted edit shifts the baseline commit/hash (`Intro.` -> `Preface.`),
  // translated `continued_ranges` must prevent a colliding versionHash from transferring line 3's note,
  // rejection return, or cached option onto line 7 (while still carrying line 3 when line 3 actually stays pending).
  const shiftBaseR0 = 'Intro.\n\nThe model is slow.\n\nMiddle.\n\nThe model is slow.\n\nOutro.\n';
  const shiftBaseR1After = 'Preface.\n\nThe model is fast.\n\nMiddle.\n\nThe model is slow.\n\nOutro.\n';
  const shiftBaseR2Before = 'Preface.\n\nThe model is slow.\n\nMiddle.\n\nThe model is slow.\n\nOutro.\n';
  const shiftBaseR2Line7 = 'Preface.\n\nThe model is slow.\n\nMiddle.\n\nThe model is fast.\n\nOutro.\n';
  const shiftBaseR2Line3 = 'Preface.\n\nThe model is fast.\n\nMiddle.\n\nThe model is slow.\n\nOutro.\n';
  const shiftR0Sha = createHash('sha256').update(shiftBaseR0, 'utf8').digest('hex');
  const shiftR2Sha = createHash('sha256').update(shiftBaseR2Before, 'utf8').digest('hex');
  const r1ShiftRepo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? shiftBaseR0 : shiftBaseR1After) }) } as unknown as Parameters<typeof diffUnits>[0];
  const r1ShiftUnits = diffUnits(r1ShiftRepo, 'old', 'new').map(u => ({
    ...u,
    hash: versionHash(u, Buffer.from(shiftBaseR0), Buffer.from(shiftBaseR1After)),
    old_context: { text: shiftBaseR0, start: 0, source_hash: shiftR0Sha },
  }));
  const r1Line3 = r1ShiftUnits[1];
  const buildShiftR2Unit = (afterDoc: string) => {
    const repo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? shiftBaseR2Before : afterDoc) }) } as unknown as Parameters<typeof diffUnits>[0];
    const [u] = diffUnits(repo, 'old', 'new');
    return {
      ...u,
      hash: versionHash(u, Buffer.from(shiftBaseR2Before), Buffer.from(afterDoc)),
      old_context: { text: shiftBaseR2Before, start: 0, source_hash: shiftR2Sha },
    };
  };
  const r2Line7 = buildShiftR2Unit(shiftBaseR2Line7);
  const r2Line3 = buildShiftR2Unit(shiftBaseR2Line3);
  assert.equal(r1Line3.hash, r2Line7.hash);
  const delta = 'Preface.'.length - 'Intro.'.length;
  const r1Line3Translated = {
    ...r1Line3,
    continued_ranges: r1Line3.text_ops!.map(([, a, b]): [number, number] => [a + delta, b + delta]),
  };
  const shiftR1Round: NoteRound = { round: 1, before: 'commit-r0', after: 'commit-r1', units: r1ShiftUnits, sections: [], loose: r1ShiftUnits.map(u => ({ kind: 'change', units: [u.id] })) };
  const shiftR1ForR2: NoteRound = { ...shiftR1Round, proposal_edits: { 'main.tex': [] }, units: [r1ShiftUnits[0], r1Line3Translated] };
  const shiftR2Line7Round: NoteRound = { round: 2, before: 'commit-r2-base', after: 'commit-r2-l7', units: [r2Line7], sections: [], loose: [{ kind: 'change', units: [r2Line7.id] }] };
  const shiftTask = { id: 'shift-loc-task', name: 'p-shift-loc', status: 'reviewing', review: { round: 2 } } as Task;
  const shiftRun = { id: 'run-shift-loc', taskId: shiftTask.id, requestKey: 'run-shift-loc', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 1 } as Run;
  const shiftItem: TimelineItem = { id: 'run-shift-loc', taskId: shiftTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [sameBaseNote] } };
  const shiftClient = {
    url: 'shift-loc-test',
    get: async (route: string) => {
      if (route.endsWith('/rounds/1?proposedFor=2')) return shiftR1ForR2;
      if (route.endsWith('/rounds/1')) return shiftR1Round;
      if (route.endsWith('/rounds/2')) return shiftR2Line7Round;
      return { latest: 2, closed: false, decisions: { [r1ShiftUnits[0].id]: 'accepted', [r1Line3.id]: 'pending', [r2Line7.id]: 'pending' } };
    },
  } as unknown as ReviewClient;
  const shiftResults = await taskNoteResults(shiftTask, [shiftItem], [shiftRun], shiftClient);
  assert.equal(shiftResults[0].round, 1, 'changed baseline must not transfer line 3 note to line 7');
  assert.deepEqual(await notesForRejection(shiftTask, shiftClient, shiftResults, 2, [r2Line7.id]), []);
  await assert.rejects(() => notesForRejection(shiftTask, shiftClient, shiftResults, 2, [r2Line7.id], shiftResults[0].key));
  assert.deepEqual(rebaseNoteOptions([
    { id: 'current', label: 'Initial', edits: [{ unit: r1Line3.id, text: 'fast' }] },
    { id: 'alt', label: 'Quick', reason: 'Shorter.', edits: [{ unit: r1Line3.id, text: 'quick' }] },
  ], shiftR1ForR2.units, [r2Line7], false, true), [], 'translated continued_ranges must prevent rebasing line 3 options onto line 7');
  // Meanwhile, when line 3 actually carries forward at its translated offset, rebasing still succeeds.
  const carriedRebased = rebaseNoteOptions([
    { id: 'current', label: 'Initial', edits: [{ unit: r1Line3.id, text: 'fast' }] },
    { id: 'alt', label: 'Quick', reason: 'Shorter.', edits: [{ unit: r1Line3.id, text: 'quick' }] },
  ], shiftR1ForR2.units, [r2Line3], false, true);
  assert.equal(carriedRebased.length, 2);
  assert.equal(carriedRebased[1].edits[0].unit, r2Line3.id);

  // Pass 10 Finding 2: A failed `?proposedFor=` translation request on a changed baseline must fail closed
  // (never silently falling back to hash-only transfer in taskNoteResults, notesForRejection, or noteOptionContext).
  const failTransClient = {
    url: 'fail-trans-test',
    get: async (route: string) => {
      if (route.includes('proposedFor=')) throw new Error('translation unavailable');
      if (route.endsWith('/rounds/1')) return shiftR1Round;
      if (route.endsWith('/rounds/2')) return shiftR2Line7Round;
      return { latest: 2, closed: false, decisions: { [r1ShiftUnits[0].id]: 'accepted', [r1Line3.id]: 'pending', [r2Line7.id]: 'pending' } };
    },
  } as unknown as ReviewClient;
  const failTransTask = { ...shiftTask, id: 'fail-trans-task', name: 'p-fail-trans' };
  const failTransResults = await taskNoteResults(failTransTask, [shiftItem], [shiftRun], failTransClient);
  assert.equal(failTransResults[0].round, 1, 'failed translation request must retain line 3 note in Round 1');
  assert.deepEqual(await notesForRejection(failTransTask, failTransClient, failTransResults, 2, [r2Line7.id]), []);
  await assert.rejects(() => notesForRejection(failTransTask, failTransClient, failTransResults, 2, [r2Line7.id], failTransResults[0].key));
  const failStore = new Store(':memory:');
  try {
    // 1) With shiftRun (reviewRound: 1) and failed ?proposedFor=2, note stays on Round 1 (locked, never unlocked on line 7).
    failStore.saveRun({ ...shiftRun, taskId: failTransTask.id });
    failStore.saveItem({ ...shiftItem, taskId: failTransTask.id });
    failStore.savePreference(`note-options:${failTransTask.id}:1:${createHash('sha256').update(`${shiftRun.id}:0`).digest('hex')}`, {
      round: 1,
      key: `${shiftRun.id}:0`,
      options: [
        { id: 'current', label: 'Initial', edits: [{ unit: r1Line3.id, text: 'fast' }] },
        { id: 'alt-q', label: 'Quick', reason: 'Shorter.', edits: [{ unit: r1Line3.id, text: 'quick' }] },
      ],
    });
    const lockedCtx = await noteOptionContext(failStore, failTransTask, `${shiftRun.id}:0`, failTransClient);
    assert.equal(lockedCtx.options.round, 1, 'failed translation must keep noteOptionContext on Round 1, never Round 2 line 7');
    assert.ok(lockedCtx.options.locked, 'Round 1 note must stay locked rather than unlocking cached options against Round 2');

    // 2) Even when a note is directly on Round 2 (e.g. option rebuild where noteRounds=[1], reviewRound=2),
    // a failed ?proposedFor=2 inside noteOptionContext itself must refuse to rebase Round 1's cached option.
    const failOptRun: Run = { id: 'run-fail-opt', taskId: failTransTask.id, requestKey: 'run-fail-opt', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 2, noteRounds: [1] };
    failStore.saveRun(failOptRun);
    failStore.saveItem({ id: failOptRun.id, taskId: failTransTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [sameBaseNote] } });
    failStore.savePreference(`note-options:${failTransTask.id}:1:${createHash('sha256').update(`${failOptRun.id}:0`).digest('hex')}`, {
      round: 1,
      key: `${failOptRun.id}:0`,
      options: [
        { id: 'current', label: 'Initial', edits: [{ unit: r1Line3.id, text: 'fast' }] },
        { id: 'alt-q', label: 'Quick', reason: 'Shorter.', edits: [{ unit: r1Line3.id, text: 'quick' }] },
      ],
    });
    let proposedForCalls = 0;
    const failOptClient = {
      url: 'fail-trans-opt-test',
      get: async (route: string) => {
        if (route.includes('proposedFor=')) {
          proposedForCalls++;
          if (proposedForCalls === 1) return { ...shiftR1ForR2, units: [r1Line3Translated], loose: [{ kind: 'change', units: [r1Line3.id] }] };
          throw new Error('translation unavailable');
        }
        if (route.endsWith('/rounds/1')) return { ...shiftR1Round, units: [r1Line3], loose: [{ kind: 'change', units: [r1Line3.id] }] };
        if (route.endsWith('/rounds/2')) return { round: 2, before: 'commit-r2-base', after: 'commit-r2-l3', units: [r2Line3], sections: [], loose: [{ kind: 'change', units: [r2Line3.id] }] };
        return { latest: 2, closed: false, decisions: { [r1Line3.id]: 'pending', [r2Line3.id]: 'pending' } };
      },
    } as unknown as ReviewClient;
    // Note: readRound caches successful proposedFor=2 for 30s; use a fresh cache key on the second call
    // by testing noteOptionContext with rebaseNoteOptions / uncached client where proposedFor throws directly:
    const ctx = await noteOptionContext(failStore, failTransTask, `${failOptRun.id}:0`, {
      ...failOptClient,
      url: 'fail-trans-opt-test-2',
      get: async (route: string) => {
        if (route.includes('proposedFor=')) {
          throw new Error('translation unavailable');
        }
        if (route.endsWith('/rounds/1')) return { ...shiftR1Round, units: [r1Line3], loose: [{ kind: 'change', units: [r1Line3.id] }] };
        if (route.endsWith('/rounds/2')) return { round: 2, before: 'commit-r2-base', after: 'commit-r2-l3', units: [r2Line3], sections: [], loose: [{ kind: 'change', units: [r2Line3.id] }] };
        return { latest: 2, closed: false, decisions: { [r1Line3.id]: 'pending', [r2Line3.id]: 'pending' } };
      },
    } as unknown as ReviewClient);
    assert.equal(ctx.options.round, 1, 'failed translation during legacy fragment tracking also keeps note on Round 1');
    assert.ok(ctx.options.locked);

    // Pass 11 Finding 6: Legacy option-rebuild tracking (`noteRounds: [1], reviewRound: 2`) with long identical
    // paragraphs (>= 8 normalized chars) must verify translated location rather than advancing via `sameFragment` alone,
    // while still advancing when the option legitimately changes wording at the translated paragraph 1 location.
    const legR0 = 'Intro.\n\nThe underlying mathematical model is slow.\n\nMiddle.\n\nThe underlying mathematical model is slow.\n\nOutro.\n';
    const legR1After = 'Preface.\n\nThe underlying mathematical model is fast.\n\nMiddle.\n\nThe underlying mathematical model is slow.\n\nOutro.\n';
    const legR2Before = 'Preface.\n\nThe underlying mathematical model is slow.\n\nMiddle.\n\nThe underlying mathematical model is slow.\n\nOutro.\n';
    const legR2P2 = 'Preface.\n\nThe underlying mathematical model is slow.\n\nMiddle.\n\nThe underlying mathematical model is fast.\n\nOutro.\n';
    const legR2P1Opt = 'Preface.\n\nThe underlying mathematical model is rapid.\n\nMiddle.\n\nThe underlying mathematical model is slow.\n\nOutro.\n';
    const legR0Sha = createHash('sha256').update(legR0, 'utf8').digest('hex');
    const legR2Sha = createHash('sha256').update(legR2Before, 'utf8').digest('hex');
    const legR1Repo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? legR0 : legR1After) }) } as unknown as Parameters<typeof diffUnits>[0];
    const legR1Units = diffUnits(legR1Repo, 'old', 'new').map(u => ({ ...u, old_context: { text: legR0, start: 0, source_hash: legR0Sha } }));
    const legP1 = legR1Units[1];
    const buildLegR2 = (afterDoc: string) => {
      const repo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? legR2Before : afterDoc) }) } as unknown as Parameters<typeof diffUnits>[0];
      const [u] = diffUnits(repo, 'old', 'new');
      return { ...u, old_context: { text: legR2Before, start: 0, source_hash: legR2Sha } };
    };
    const legP2Unit = buildLegR2(legR2P2);
    const legP1OptUnit = buildLegR2(legR2P1Opt);
    const legDelta = 'Preface.'.length - 'Intro.'.length;
    const legP1Translated = { ...legP1, continued_ranges: legP1.text_ops!.map(([, a, b]): [number, number] => [a + legDelta, b + legDelta]) };
    const legNote: NoteSummary = { id: 'n-leg1', where: 'main.tex line 3', quote: 'The underlying mathematical model is slow.', comment: 'Speed up.', anchor: { sources: [{ file: 'main.tex', lines: [3, 3] }] } };
    const legTask = { id: 'leg-loc-task', name: 'p-leg-loc', status: 'reviewing', review: { round: 2 } } as Task;
    const legRun: Run = { id: 'run-leg-loc', taskId: legTask.id, requestKey: 'run-leg-loc', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 2, noteRounds: [1] };
    const legItem: TimelineItem = { id: legRun.id, taskId: legTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [legNote] } };
    const legR1Round: NoteRound = { round: 1, before: 'leg-c0', after: 'leg-c1', units: legR1Units, sections: [], loose: legR1Units.map(u => ({ kind: 'change', units: [u.id] })) };
    const legR1ForR2: NoteRound = { ...legR1Round, proposal_edits: { 'main.tex': [] }, units: [legR1Units[0], legP1Translated] };
    const legR2P2Round: NoteRound = { round: 2, before: 'leg-c2-base', after: 'leg-c2-p2', units: [legP2Unit], sections: [], loose: [{ kind: 'change', units: [legP2Unit.id] }] };
    const legR2P1Round: NoteRound = { round: 2, before: 'leg-c2-base', after: 'leg-c2-p1', units: [legP1OptUnit], sections: [], loose: [{ kind: 'change', units: [legP1OptUnit.id] }] };
    for (const [mode, pfHandler] of [
      ['translated', () => legR1ForR2],
      ['no-proposal-edits', () => legR1Round],
      ['throws', () => { throw new Error('boom'); }],
    ] as const) {
      const legClient = {
        url: `leg-loc-${mode}`,
        get: async (route: string) => {
          if (route.includes('proposedFor=')) return pfHandler();
          if (route.endsWith('/rounds/1')) return legR1Round;
          if (route.endsWith('/rounds/2')) return legR2P2Round;
          return { decisions: { [legR1Units[0].id]: 'accepted', [legP1.id]: 'pending', [legP2Unit.id]: 'pending' } };
        },
      } as unknown as ReviewClient;
      const [legRes] = await taskNoteResults(legTask, [legItem], [legRun], legClient);
      assert.equal(legRes.round, 1, `legacy noteRounds tracking (${mode}) must not move paragraph 1 note onto paragraph 2`);
    }
    const legOkClient = {
      url: 'leg-loc-ok',
      get: async (route: string) => {
        if (route.includes('proposedFor=')) return legR1ForR2;
        if (route.endsWith('/rounds/1')) return legR1Round;
        if (route.endsWith('/rounds/2')) return legR2P1Round;
        return { decisions: { [legR1Units[0].id]: 'accepted', [legP1.id]: 'pending', [legP1OptUnit.id]: 'pending' } };
      },
    } as unknown as ReviewClient;
    const [legOkRes] = await taskNoteResults(legTask, [legItem], [legRun], legOkClient);
    assert.equal(legOkRes.round, 2, 'legitimate option wording change at translated paragraph 1 location must still advance');
  } finally {
    failStore.close();
  }

  // Pass 10 Finding 1: Changed baselines must not transfer notes between identical-hash BibTeX entries
  // (line-based units without text_ops or continued_ranges), while still carrying genuine translated BibTeX edits.
  const bibCarryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-bib-carry-'));
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', bibCarryRoot, ...args], { encoding: 'utf8' }).trim();
    git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost');
    const bibR0 = [
      '@book{alpha,',
      '  title = {Alpha Book},',
      '  author = {Same Author},',
      '  publisher = {Old},',
      '  year = {2024},',
      '}',
      '',
      '@book{beta,',
      '  title = {Beta Book},',
      '  author = {Same Author},',
      '  publisher = {Old},',
      '  year = {2024},',
      '}',
      '',
    ].join('\n');
    const bibAlphaNew = bibR0.replace('  publisher = {Old},', '  publisher = {New},');
    const bibBetaNew = bibR0.replace(/(@book\{beta,[\s\S]*?)  publisher = \{Old\},/, '$1  publisher = {New},');
    fs.writeFileSync(path.join(bibCarryRoot, 'main.tex'), 'Intro.\n');
    fs.writeFileSync(path.join(bibCarryRoot, 'refs.bib'), bibR0);
    git('add', '.'); git('commit', '-qm', 'Bib R0');
    const bibC0 = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(bibCarryRoot, 'main.tex'), 'Preface.\n');
    git('add', '.'); git('commit', '-qm', 'Bib R1 base');
    const bibC1Base = git('rev-parse', 'HEAD');
    const bibUnit = (afterBib: string) => {
      const repo = { changedFiles: () => ['refs.bib'], blobs: (rev: string) => ({ 'refs.bib': Buffer.from(rev === 'old' ? bibR0 : afterBib) }) } as unknown as Parameters<typeof diffUnits>[0];
      const [u] = diffUnits(repo, 'old', 'new');
      return { ...u, hash: versionHash(u, Buffer.from(bibR0), Buffer.from(afterBib)) };
    };
    const alphaU = bibUnit(bibAlphaNew);
    const betaU = bibUnit(bibBetaNew);
    assert.equal(alphaU.hash, betaU.hash, 'BibTeX entries with identical surrounding fields collide in versionHash');
    const bibR1Round: NoteRound = { round: 1, before: bibC0, units: [alphaU], sections: [], loose: [{ kind: 'change', units: [alphaU.id] }] };
    const bibR2BetaRound: NoteRound = { round: 2, before: bibC1Base, units: [betaU], sections: [], loose: [{ kind: 'change', units: [betaU.id] }] };
    const bibAlphaNote: NoteSummary = { id: 'n-bib-alpha', where: 'refs.bib line 4', quote: 'Old', comment: 'Update Alpha publisher.', anchor: { sources: [{ file: 'refs.bib', lines: [4, 4] }] } };
    const bibCarryTask = { id: 'bib-carry-task', name: 'p-bib-carry', worktree: bibCarryRoot, status: 'reviewing', review: { round: 2 } } as Task;
    const bibCarryRun = { id: 'run-bib-carry', taskId: bibCarryTask.id, requestKey: 'run-bib-carry', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 1 } as Run;
    const bibCarryItem: TimelineItem = { id: 'run-bib-carry', taskId: bibCarryTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [bibAlphaNote] } };
    const bibCarryClient = {
      url: 'bib-carry-test',
      get: async (route: string) => {
        if (route.endsWith('/rounds/1')) return bibR1Round;
        if (route.endsWith('/rounds/2')) return bibR2BetaRound;
        return { decisions: { [alphaU.id]: 'pending' } };
      },
    } as unknown as ReviewClient;
    const bibCarryResults = await taskNoteResults(bibCarryTask, [bibCarryItem], [bibCarryRun], bibCarryClient);
    assert.equal(bibCarryResults[0].round, 1, 'changed baseline must not transfer Alpha BibTeX note onto Beta');
    assert.deepEqual(await notesForRejection(bibCarryTask, bibCarryClient, bibCarryResults, 2, [betaU.id]), []);
    await assert.rejects(() => notesForRejection(bibCarryTask, bibCarryClient, bibCarryResults, 2, [betaU.id], bibCarryResults[0].key));
    // Also fail closed when worktree blobs are unavailable on a changed baseline.
    const bibNoWtResults = await taskNoteResults({ ...bibCarryTask, id: 'bib-carry-nowt', name: 'p-bib-nowt', worktree: '' }, [bibCarryItem], [bibCarryRun], bibCarryClient);
    assert.equal(bibNoWtResults[0].round, 1);
    // Meanwhile, when Alpha itself carries forward (even after a new BibTeX entry is accepted above Alpha shifting lines),
    // translatedLineRange verifies Alpha's moved line and carries the note cleanly.
    const bibPrepended = '@book{zero,\n  title = {Zero},\n}\n\n' + bibR0;
    const bibPrependedAlpha = '@book{zero,\n  title = {Zero},\n}\n\n' + bibAlphaNew;
    fs.writeFileSync(path.join(bibCarryRoot, 'refs.bib'), bibPrepended);
    git('add', '.'); git('commit', '-qm', 'Bib shifted');
    const bibC2Base = git('rev-parse', 'HEAD');
    const shiftedRepo = { changedFiles: () => ['refs.bib'], blobs: (rev: string) => ({ 'refs.bib': Buffer.from(rev === 'old' ? bibPrepended : bibPrependedAlpha) }) } as unknown as Parameters<typeof diffUnits>[0];
    const [alphaShiftedU] = diffUnits(shiftedRepo, 'old', 'new');
    const alphaShiftedHashed = { ...alphaShiftedU, hash: versionHash(alphaShiftedU, Buffer.from(bibPrepended), Buffer.from(bibPrependedAlpha)) };
    const bibR2AlphaClient = {
      url: 'bib-carry-alpha-test',
      get: async (route: string) => {
        if (route.endsWith('/rounds/1')) return bibR1Round;
        if (route.endsWith('/rounds/2')) return { round: 2, before: bibC2Base, units: [alphaShiftedHashed], sections: [], loose: [{ kind: 'change', units: [alphaShiftedHashed.id] }] } as NoteRound;
        return { decisions: { [alphaU.id]: 'pending' } };
      },
    } as unknown as ReviewClient;
    const [bibAlphaCarried] = await taskNoteResults({ ...bibCarryTask, id: 'bib-carry-ok', name: 'p-bib-ok' }, [bibCarryItem], [bibCarryRun], bibR2AlphaClient);
    assert.equal(bibAlphaCarried.round, 2, 'genuine shifted Alpha BibTeX edit must carry forward via translatedLineRange');

    // Pass 11 Finding 1: Swapping Alpha and Beta entries (with identical author/publisher/year/address fields)
    // in the next baseline must NOT transfer Alpha's note onto Beta despite equal hashes and unchanged field lines.
    const swapAlpha = '@book{alpha,\n  title = {Alpha Book},\n  author = {Same Author},\n  publisher = {Old},\n  year = {2024},\n  address = {NYC},\n}\n';
    const swapBeta = '@book{beta,\n  title = {Beta Book},\n  author = {Same Author},\n  publisher = {Old},\n  year = {2024},\n  address = {NYC},\n}\n';
    const swapBase1 = swapAlpha + '\n' + swapBeta;
    const swapR1After = swapAlpha.replace('Old', 'New') + '\n' + swapBeta;
    const swapBase2 = swapBeta + '\n' + swapAlpha;
    const swapR2After = swapBeta.replace('Old', 'New') + '\n' + swapAlpha;
    fs.writeFileSync(path.join(bibCarryRoot, 'refs.bib'), swapBase1);
    git('add', '.'); git('commit', '-qm', 'Swap base 1');
    const swapC1 = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(bibCarryRoot, 'refs.bib'), swapBase2);
    git('add', '.'); git('commit', '-qm', 'Swap base 2');
    const swapC2 = git('rev-parse', 'HEAD');
    const makeSwapUnit = (b: string, a: string) => {
      const repo = { changedFiles: () => ['refs.bib'], blobs: (rev: string) => ({ 'refs.bib': Buffer.from(rev === 'old' ? b : a) }) } as unknown as Parameters<typeof diffUnits>[0];
      const [u] = diffUnits(repo, 'old', 'new');
      return { ...u, hash: versionHash(u, Buffer.from(b), Buffer.from(a)) };
    };
    const swapAlphaU = makeSwapUnit(swapBase1, swapR1After);
    const swapBetaU = makeSwapUnit(swapBase2, swapR2After);
    assert.equal(swapAlphaU.hash, swapBetaU.hash);
    const swapClient = {
      url: 'bib-swap-test',
      get: async (route: string) => {
        if (route.endsWith('/rounds/1')) return { round: 1, before: swapC1, units: [swapAlphaU], sections: [], loose: [{ kind: 'change', units: [swapAlphaU.id] }] } as NoteRound;
        if (route.endsWith('/rounds/2')) return { round: 2, before: swapC2, units: [swapBetaU], sections: [], loose: [{ kind: 'change', units: [swapBetaU.id] }] } as NoteRound;
        return { decisions: { [swapAlphaU.id]: 'pending' } };
      },
    } as unknown as ReviewClient;
    const swapResults = await taskNoteResults({ ...bibCarryTask, id: 'bib-swap', name: 'p-bib-swap' }, [bibCarryItem], [bibCarryRun], swapClient);
    assert.equal(swapResults[0].round, 1, 'swapped BibTeX entries must not transfer Alpha note onto Beta');
    assert.deepEqual(await notesForRejection({ ...bibCarryTask, id: 'bib-swap', name: 'p-bib-swap' }, swapClient, swapResults, 2, [swapBetaU.id]), []);
    await assert.rejects(() => notesForRejection({ ...bibCarryTask, id: 'bib-swap', name: 'p-bib-swap' }, swapClient, swapResults, 2, [swapBetaU.id], swapResults[0].key));

    // Pass 11 Finding 4: Pending bibliography addition at EOF must survive an accepted BOF entry insertion.
    const eofBase1 = '@book{mid,\n  title = {Mid},\n}\n';
    const eofTop = '@book{top,\n  title = {Top},\n}\n\n';
    const eofTail = '\n@book{tail,\n  title = {Tail},\n}\n';
    const eofR1After = eofTop + eofBase1 + eofTail;
    const eofBase2 = eofTop + eofBase1;
    const eofR2After = eofBase2 + eofTail;
    fs.writeFileSync(path.join(bibCarryRoot, 'refs.bib'), eofBase1);
    git('add', '.'); git('commit', '-qm', 'EOF base 1');
    const eofC1 = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(bibCarryRoot, 'refs.bib'), eofBase2);
    git('add', '.'); git('commit', '-qm', 'EOF base 2');
    const eofC2 = git('rev-parse', 'HEAD');
    const eofR1Repo = { changedFiles: () => ['refs.bib'], blobs: (rev: string) => ({ 'refs.bib': Buffer.from(rev === 'old' ? eofBase1 : eofR1After) }) } as unknown as Parameters<typeof diffUnits>[0];
    const eofR2Repo = { changedFiles: () => ['refs.bib'], blobs: (rev: string) => ({ 'refs.bib': Buffer.from(rev === 'old' ? eofBase2 : eofR2After) }) } as unknown as Parameters<typeof diffUnits>[0];
    const eofR1Units = diffUnits(eofR1Repo, 'old', 'new').map(u => ({ ...u, hash: versionHash(u, Buffer.from(eofBase1), Buffer.from(eofR1After)) }));
    const eofR2Units = diffUnits(eofR2Repo, 'old', 'new').map(u => ({ ...u, hash: versionHash(u, Buffer.from(eofBase2), Buffer.from(eofR2After)) }));
    assert.equal(eofR1Units.length, 2);
    assert.equal(eofR2Units.length, 1);
    assert.equal(eofR1Units[1].hash, eofR2Units[0].hash);
    const eofNote: NoteSummary = { id: 'n-eof-tail', where: 'main.tex line 1', quote: 'add tail', comment: 'Add tail ref.' };
    const eofRun: Run = { id: 'run-eof', taskId: 'bib-eof', requestKey: 'run-eof', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 1, noteLinks: [{ note: 1, edits: [{ file: 'refs.bib', text: '@book{tail,' }] }] };
    const eofItem: TimelineItem = { id: 'run-eof', taskId: 'bib-eof', type: 'user', text: '', createdAt: 1, meta: { notes: [eofNote] } };
    const eofTask = { ...bibCarryTask, id: 'bib-eof', name: 'p-bib-eof' };
    const eofClient = {
      url: 'bib-eof-test',
      get: async (route: string) => {
        if (route.endsWith('/rounds/1')) return { round: 1, before: eofC1, units: eofR1Units, sections: [], loose: eofR1Units.map(u => ({ kind: 'change', units: [u.id] })) } as NoteRound;
        if (route.endsWith('/rounds/2')) return { round: 2, before: eofC2, units: eofR2Units, sections: [], loose: eofR2Units.map(u => ({ kind: 'change', units: [u.id] })) } as NoteRound;
        if (route.includes('round=1')) return { decisions: { [eofR1Units[0].id]: 'accepted', [eofR1Units[1].id]: 'pending' } };
        return { decisions: { [eofR2Units[0].id]: 'pending' } };
      },
    } as unknown as ReviewClient;
    const eofResults = await taskNoteResults(eofTask, [eofItem], [eofRun], eofClient);
    assert.equal(eofResults[0].round, 2, 'pending EOF bibliography addition must carry forward after BOF insertion is accepted');
    assert.deepEqual((await notesForRejection(eofTask, eofClient, eofResults, 2, [eofR2Units[0].id])).map(n => n.key), [eofResults[0].key]);
  } finally {
    fs.rmSync(bibCarryRoot, { recursive: true, force: true });
  }
});

test('quoteSource handles Markdown currency, math without PDF strips, code spans, escapes, and Typst URLs/comments/commands', () => {
  const checkNoPdf = (file: string, before: string, after: string, quote: string) => {
    const repo = { changedFiles: () => [file], blobs: (rev: string) => ({ [file]: Buffer.from(rev === 'old' ? before : after) }) } as unknown as Parameters<typeof diffUnits>[0];
    const units = diffUnits(repo, 'old', 'new').map(unit => ({ ...unit, old_context: { text: before, start: 0 } }));
    const round: NoteRound = { round: 1, units, sections: [], loose: [{ kind: 'change', units: units.map(u => u.id), before: [] }] };
    return matchNoteChanges({ where: `${file} line 1`, quote, comment: 'Revise.' }, round, {}).flatMap(c => c.units);
  };

  // Markdown currency ($5 to $10) without PDF strips
  assert.equal(checkNoPdf('paper.md', 'The cost dropped from $5 to $10 for the fast model.\n', 'The cost dropped from $5 to $10 for the efficient model.\n', 'The cost dropped from $5 to $10 for the fast model.').length, 1);
  // Markdown inline math ($x = 1$) without PDF strips
  assert.equal(checkNoPdf('paper.md', 'For $x = 1$, the fast model converges.\n', 'For $x = 1$, the efficient model converges.\n', 'For x = 1, the fast model converges.').length, 1);
  // Markdown inline code span containing [a](b) and $ signs
  assert.equal(checkNoPdf('paper.md', 'Run `[a](b)` with the fast flag.\n', 'Run `[a](b)` with the efficient flag.\n', 'Run [a](b) with the fast flag.').length, 1);
  // Typst URL (https://...) must not be truncated as // comment, and #h(...) spacing is skipped cleanly
  assert.equal(checkNoPdf('paper.typ', 'Visit https://example.com for 10#h(0.2em)ms fast latency.\n', 'Visit https://example.com for 10#h(0.2em)ms low latency.\n', 'Visit https://example.com for 10 ms fast latency.').length, 1);
  // Typst parenthesized calls without [...] must not leak command names or kwargs into prose,
  // while still projecting visible positional content strings with exact source offsets,
  // preserving visible URLs in label-less #link("..."), and tolerating parentheses inside Typst strings.
  assert.equal(checkNoPdf('paper.typ', 'The link points to #link("https://example.com") today.\n', 'The reference points to #link("https://example.com") today.\n', 'link').length, 1);
  assert.equal(checkNoPdf('paper.typ', 'Read #link("https://example.org") for a fast method.\n', 'Read #link("https://example.net") for a fast method.\n', 'example.org').length, 1);
  assert.equal(checkNoPdf('paper.typ', 'Our #text(fill: red, "fast") model is red.\n', 'Our #text(fill: red, "fast") model is blue.\n', 'red').length, 1);
  assert.equal(checkNoPdf('paper.typ', 'Our #text(fill: red, "fast") model is reliable.\n', 'Our #text(fill: red, "efficient") model is reliable.\n', 'fast').length, 1);
  assert.equal(checkNoPdf('paper.typ', 'Our #text(fill: red, "fast (initially") method is good.\n', 'Our #text(fill: red, "efficient (initially") method is good.\n', 'fast').length, 1);
  // Typst content blocks containing literal double quotes or parentheses/escaped brackets must not break scanning.
  assert.equal(checkNoPdf('paper.typ', 'The #text([5" screen]) is fast.\n', 'The #text([5" screen]) is efficient.\n', 'fast').length, 1);
  assert.equal(checkNoPdf('paper.typ', 'For #text([(0, 1\\]]) the method is fast.\n', 'For #text([(0, 1\\]]) the method is efficient.\n', 'fast').length, 1);
  // LaTeX \url with percent-encoding (%20) must not truncate subsequent prose on the same line.
  assert.equal(checkNoPdf('main.tex', 'The \\url{https://example.org/a%20b} result is fast.\n', 'The \\url{https://example.org/a%20b} result is slow.\n', 'fast').length, 1);
});

test('matchDeclaredEdits intersects text+removed and prevents .bib reverse-containment theft', async () => {
  const before = 'The model is good.\nAnother model is okay.\n';
  const after = 'The transformer architecture is good.\nAnother baseline method is okay.\n';
  const repo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? before : after) }) } as unknown as Parameters<typeof diffUnits>[0];
  const units = diffUnits(repo, 'old', 'new').map(u => ({ ...u, old_context: { text: before, start: 0 } }));
  const round: NoteRound = { round: 1, units, sections: [], loose: units.map(u => ({ kind: 'change', units: [u.id] })) };

  // Both text and removed provided: intersects so only the first unit matches (not both!).
  const matched = matchNoteChanges({ where: 'main.tex line 99', quote: 'unrelated', comment: 'Fix.' }, round, {}, undefined, [
    { file: 'main.tex', removed: 'model', text: 'transformer architecture' },
  ]);
  assert.deepEqual(matched.flatMap(c => c.units), [units[0].id]);

  // Context-less .bib units: direct match on full new entry must not steal an unrelated 1-line year edit.
  const bibRound: NoteRound = {
    round: 1,
    units: [
      { id: 'b1', file: 'refs.bib', old_start: 2, old_end: 2, old_text: '  year = {2025},\n', new_text: '  year = {2026},\n' },
      { id: 'b2', file: 'refs.bib', old_start: 10, old_end: 10, old_text: '', new_text: '@article{smith2026,\n  title = {New},\n  year = {2026},\n}\n' },
    ],
    sections: [],
    loose: [{ kind: 'change', units: ['b1'] }, { kind: 'change', units: ['b2'] }],
  };
  const bibMatch = matchNoteChanges({ where: 'main.tex line 1', quote: 'unrelated', comment: 'Add ref.' }, bibRound, {}, undefined, [
    { file: 'refs.bib', text: '@article{smith2026,\n  title = {New},\n  year = {2026},\n}' },
  ]);
  assert.deepEqual(bibMatch.flatMap(c => c.units), ['b2']);
  // Single-line space-separated declaration must match the multiline entry via normalized direct match before reverse containment.
  const bibSingleLine = matchNoteChanges({ where: 'main.tex line 1', quote: 'unrelated', comment: 'Add ref.' }, bibRound, {}, undefined, [
    { file: 'refs.bib', text: '@article{smith2026, title = {New}, year = {2026}, }' },
  ]);
  assert.deepEqual(bibSingleLine.flatMap(c => c.units), ['b2']);

  // Intersecting text + removed runs before short-token filtering.
  const tripleRound: NoteRound = {
    round: 1,
    units: [
      { id: 'u1', file: 'main.tex', old_start: 1, old_end: 1, old_text: 'bad', new_text: 'efficient' },
      { id: 'u2', file: 'main.tex', old_start: 2, old_end: 2, old_text: 'bad', new_text: 'slow' },
      { id: 'u3', file: 'main.tex', old_start: 3, old_end: 3, old_text: 'weak', new_text: 'efficient' },
    ],
    sections: [],
    loose: [{ kind: 'change', units: ['u1'] }, { kind: 'change', units: ['u2'] }, { kind: 'change', units: ['u3'] }],
  };
  assert.deepEqual([...matchDeclaredEdits([{ file: 'main.tex', removed: 'bad', text: 'efficient' }], tripleRound)], ['u1']);

  const numericRound: NoteRound = {
    round: 1,
    units: [
      { id: 'n1', file: 'main.tex', old_start: 1, old_end: 1, old_text: '12', new_text: '15' },
      { id: 'n2', file: 'main.tex', old_start: 2, old_end: 2, old_text: '12', new_text: '17' },
      { id: 'n3', file: 'main.tex', old_start: 3, old_end: 3, old_text: '37', new_text: '15' },
    ],
    sections: [],
    loose: [{ kind: 'change', units: ['n1'] }, { kind: 'change', units: ['n2'] }, { kind: 'change', units: ['n3'] }],
  };
  assert.deepEqual([...matchDeclaredEdits([{ file: 'main.tex', removed: '12', text: '15' }], numericRound)], ['n1']);

  // Independent collaboration workers making identical replacements in long or identical paragraphs must not cross-link
  // (both in Round 1 via exact baseline offsets and in Round 2 when an earlier edit shifted the file baseline).
  const benchBase = 'For the first benchmark, the proposed approach is consistently slow.\n\nFor the second benchmark, the proposed approach is consistently slow.\n';
  const benchW1 = 'For the first benchmark, the proposed approach is consistently efficient.\n\nFor the second benchmark, the proposed approach is consistently slow.\n';
  const benchW2 = 'For the first benchmark, the proposed approach is consistently slow.\n\nFor the second benchmark, the proposed approach is consistently efficient.\n';
  const benchCombined = 'For the first benchmark, the proposed approach is consistently efficient.\n\nFor the second benchmark, the proposed approach is consistently efficient.\n';
  const benchRepo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? benchBase : benchCombined) }) } as unknown as Parameters<typeof diffUnits>[0];
  const benchHash = createHash('sha256').update(benchBase, 'utf8').digest('hex');
  const benchUnits = diffUnits(benchRepo, 'old', 'new').map(u => ({ ...u, old_context: { text: benchBase, start: 0, source_hash: benchHash } }));
  const benchRound: NoteRound = { round: 1, units: benchUnits, sections: [], loose: benchUnits.map(u => ({ kind: 'change', units: [u.id] })) };
  const link1 = declaredLinksFromDiff(1, { 'main.tex': benchBase }, { 'main.tex': benchW1 })[0];
  const link2 = declaredLinksFromDiff(2, { 'main.tex': benchBase }, { 'main.tex': benchW2 })[0];
  assert.deepEqual([...matchDeclaredEdits(link1.edits, benchRound)], [benchUnits[0].id]);
  assert.deepEqual([...matchDeclaredEdits(link2.edits, benchRound)], [benchUnits[1].id]);

  // Even when two paragraphs are 100% identical strings, oldRange + baseHash keeps independent workers isolated.
  const twinBase = 'The model is slow.\n\nThe model is slow.\n';
  const twinW1 = 'The model is efficient.\n\nThe model is slow.\n';
  const twinW2 = 'The model is slow.\n\nThe model is efficient.\n';
  const twinCombined = 'The model is efficient.\n\nThe model is efficient.\n';
  const twinRepo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? twinBase : twinCombined) }) } as unknown as Parameters<typeof diffUnits>[0];
  const twinHash = createHash('sha256').update(twinBase, 'utf8').digest('hex');
  const twinUnits = diffUnits(twinRepo, 'old', 'new').map(u => ({ ...u, old_context: { text: twinBase, start: 0, source_hash: twinHash } }));
  const twinRound: NoteRound = { round: 1, units: twinUnits, sections: [], loose: twinUnits.map(u => ({ kind: 'change', units: [u.id] })) };
  const twinLink1 = declaredLinksFromDiff(1, { 'main.tex': twinBase }, { 'main.tex': twinW1 })[0];
  const twinLink2 = declaredLinksFromDiff(2, { 'main.tex': twinBase }, { 'main.tex': twinW2 })[0];
  assert.deepEqual([...matchDeclaredEdits(twinLink1.edits, twinRound)], [twinUnits[0].id]);
  assert.deepEqual([...matchDeclaredEdits(twinLink2.edits, twinRound)], [twinUnits[1].id]);

  // Round 2 shifted baseline (source_hash differs from worker baseHash): oldRange is not misapplied, and unique snippets still isolate notes.
  const r0Base = 'Background.\n\n' + benchBase;
  const r2Combined = 'Abstract.\nBackground.\n\n' + benchCombined;
  const r2Repo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? r0Base : r2Combined) }) } as unknown as Parameters<typeof diffUnits>[0];
  const r0Hash = createHash('sha256').update(r0Base, 'utf8').digest('hex');
  const r2Units = diffUnits(r2Repo, 'old', 'new').map(u => ({ ...u, old_context: { text: r0Base, start: 0, source_hash: r0Hash } }));
  const r2Round: NoteRound = { round: 2, units: r2Units, sections: [], loose: r2Units.map(u => ({ kind: 'change', units: [u.id] })) };
  const r1Start = 'Abstract.\nBackground.\n\n' + benchBase;
  const r2Link1 = declaredLinksFromDiff(1, { 'main.tex': r1Start }, { 'main.tex': 'Abstract.\nBackground.\n\n' + benchW1 })[0];
  const r2Link2 = declaredLinksFromDiff(2, { 'main.tex': r1Start }, { 'main.tex': 'Abstract.\nBackground.\n\n' + benchW2 })[0];
  assert.deepEqual([...matchDeclaredEdits(r2Link1.edits, r2Round)], [r2Units[1].id]);
  assert.deepEqual([...matchDeclaredEdits(r2Link2.edits, r2Round)], [r2Units[2].id]);

  // Round 2 shifted baseline + identical lines under distinct headings: multi-line context isolates each note cleanly.
  const headedTwinBase = 'Section A.\nThe model is slow.\n\nSection B.\nThe model is slow.\n';
  const headedR0 = 'Background.\n\n' + headedTwinBase;
  const headedR1 = 'Abstract.\n' + headedR0;
  const headedW1 = 'Abstract.\nBackground.\n\nSection A.\nThe model is efficient.\n\nSection B.\nThe model is slow.\n';
  const headedW2 = 'Abstract.\nBackground.\n\nSection A.\nThe model is slow.\n\nSection B.\nThe model is efficient.\n';
  const headedCombined = 'Abstract.\nBackground.\n\nSection A.\nThe model is efficient.\n\nSection B.\nThe model is efficient.\n';
  const headedRepo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? headedR0 : headedCombined) }) } as unknown as Parameters<typeof diffUnits>[0];
  const headedHash = createHash('sha256').update(headedR0, 'utf8').digest('hex');
  const headedUnits = diffUnits(headedRepo, 'old', 'new').map(u => ({ ...u, old_context: { text: headedR0, start: 0, source_hash: headedHash } }));
  const headedRound: NoteRound = { round: 2, units: headedUnits, sections: [], loose: headedUnits.map(u => ({ kind: 'change', units: [u.id] })) };
  const headedLink1 = declaredLinksFromDiff(1, { 'main.tex': headedR1 }, { 'main.tex': headedW1 })[0];
  const headedLink2 = declaredLinksFromDiff(2, { 'main.tex': headedR1 }, { 'main.tex': headedW2 })[0];
  assert.deepEqual([...matchDeclaredEdits(headedLink1.edits, headedRound)], [headedUnits[1].id]);
  assert.deepEqual([...matchDeclaredEdits(headedLink2.edits, headedRound)], [headedUnits[2].id]);

  // Round 2 shifted baseline + adjacent identical paragraphs without distinct headings must fail closed (zero cross-linking).
  const r0Twin = 'Background.\n\n' + twinBase;
  const r2TwinCombined = 'Abstract.\nBackground.\n\n' + twinCombined;
  const r2TwinRepo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? r0Twin : r2TwinCombined) }) } as unknown as Parameters<typeof diffUnits>[0];
  const r0TwinHash = createHash('sha256').update(r0Twin, 'utf8').digest('hex');
  const r2TwinUnits = diffUnits(r2TwinRepo, 'old', 'new').map(u => ({ ...u, old_context: { text: r0Twin, start: 0, source_hash: r0TwinHash } }));
  const r2TwinRound: NoteRound = { round: 2, units: r2TwinUnits, sections: [], loose: r2TwinUnits.map(u => ({ kind: 'change', units: [u.id] })) };
  const r1TwinStart = 'Abstract.\nBackground.\n\n' + twinBase;
  const r2TwinLink1 = declaredLinksFromDiff(1, { 'main.tex': r1TwinStart }, { 'main.tex': 'Abstract.\nBackground.\n\n' + twinW1 })[0];
  const r2TwinLink2 = declaredLinksFromDiff(2, { 'main.tex': r1TwinStart }, { 'main.tex': 'Abstract.\nBackground.\n\n' + twinW2 })[0];
  assert.deepEqual([...matchDeclaredEdits(r2TwinLink1.edits, r2TwinRound)], []);
  assert.deepEqual([...matchDeclaredEdits(r2TwinLink2.edits, r2TwinRound)], []);

  // Two identical year edits in separate .bib entries (which lack text_ops and old_context) must fail closed rather than cross-linking.
  const bibEntriesBase = '@article{smith2025,\n  title = {First},\n  year = {2025},\n}\n\n@article{jones2025,\n  title = {Second},\n  year = {2025},\n}\n';
  const bibEntriesW1 = '@article{smith2025,\n  title = {First},\n  year = {2026},\n}\n\n@article{jones2025,\n  title = {Second},\n  year = {2025},\n}\n';
  const bibEntriesW2 = '@article{smith2025,\n  title = {First},\n  year = {2025},\n}\n\n@article{jones2025,\n  title = {Second},\n  year = {2026},\n}\n';
  const bibEntriesCombined = '@article{smith2025,\n  title = {First},\n  year = {2026},\n}\n\n@article{jones2025,\n  title = {Second},\n  year = {2026},\n}\n';
  const bibEntriesRepo = { changedFiles: () => ['refs.bib'], blobs: (rev: string) => ({ 'refs.bib': Buffer.from(rev === 'old' ? bibEntriesBase : bibEntriesCombined) }) } as unknown as Parameters<typeof diffUnits>[0];
  const bibEntriesUnits = diffUnits(bibEntriesRepo, 'old', 'new');
  const bibEntriesRound: NoteRound = { round: 1, units: bibEntriesUnits, sections: [], loose: bibEntriesUnits.map(u => ({ kind: 'change', units: [u.id] })) };
  const bibLink1 = declaredLinksFromDiff(1, { 'refs.bib': bibEntriesBase }, { 'refs.bib': bibEntriesW1 })[0];
  const bibLink2 = declaredLinksFromDiff(2, { 'refs.bib': bibEntriesBase }, { 'refs.bib': bibEntriesW2 })[0];
  assert.deepEqual([...matchDeclaredEdits(bibLink1.edits, bibEntriesRound)], []);
  assert.deepEqual([...matchDeclaredEdits(bibLink2.edits, bibEntriesRound)], []);

  // Pass 5 Finding 1: Shifted baseline where R0 has slow/weak, R1 has fast/slow, and R2 has efficient/efficient:
  // stale R1 `removed: 'slow'` must never cross-match R0's paragraph 1!
  // (a) With distinct local context, worker 2 links exclusively to paragraph 2 via proposed text context.
  const shiftCtxR0 = 'First model is slow.\n\nSecond model is weak.\n';
  const shiftCtxR1 = 'First model is fast.\n\nSecond model is slow.\n';
  const shiftCtxW2 = 'First model is fast.\n\nSecond model is efficient.\n';
  const shiftCtxR2 = 'First model is efficient.\n\nSecond model is efficient.\n';
  const shiftCtxRepo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? shiftCtxR0 : shiftCtxR2) }) } as unknown as Parameters<typeof diffUnits>[0];
  const shiftCtxHash = createHash('sha256').update(shiftCtxR0, 'utf8').digest('hex');
  const shiftCtxUnits = diffUnits(shiftCtxRepo, 'old', 'new').map(u => ({ ...u, old_context: { text: shiftCtxR0, start: 0, source_hash: shiftCtxHash } }));
  const shiftCtxRound: NoteRound = { round: 2, units: shiftCtxUnits, sections: [], loose: shiftCtxUnits.map(u => ({ kind: 'change', units: [u.id] })) };
  const shiftCtxLink2 = declaredLinksFromDiff(2, { 'main.tex': shiftCtxR1 }, { 'main.tex': shiftCtxW2 })[0];
  assert.deepEqual([...matchDeclaredEdits(shiftCtxLink2.edits, shiftCtxRound)], [shiftCtxUnits[1].id]);

  // (b) With identical surrounding prose, worker 2 fails closed rather than mis-attributing to paragraph 1.
  const shiftSameR0 = 'The model is slow.\n\nThe model is weak.\n';
  const shiftSameR1 = 'The model is fast.\n\nThe model is slow.\n';
  const shiftSameW2 = 'The model is fast.\n\nThe model is efficient.\n';
  const shiftSameR2 = 'The model is efficient.\n\nThe model is efficient.\n';
  const shiftSameRepo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? shiftSameR0 : shiftSameR2) }) } as unknown as Parameters<typeof diffUnits>[0];
  const shiftSameHash = createHash('sha256').update(shiftSameR0, 'utf8').digest('hex');
  const shiftSameUnits = diffUnits(shiftSameRepo, 'old', 'new').map(u => ({ ...u, old_context: { text: shiftSameR0, start: 0, source_hash: shiftSameHash } }));
  const shiftSameRound: NoteRound = { round: 2, units: shiftSameUnits, sections: [], loose: shiftSameUnits.map(u => ({ kind: 'change', units: [u.id] })) };
  const shiftSameLink2 = declaredLinksFromDiff(2, { 'main.tex': shiftSameR1 }, { 'main.tex': shiftSameW2 })[0];
  assert.deepEqual([...matchDeclaredEdits(shiftSameLink2.edits, shiftSameRound)], []);

  // Pass 5 Finding 2: Ambiguous ordinary agent declaration (`{text: 'efficient'}` matching two independent occurrences)
  // must fail closed and preserve a note's precise source anchor instead of stealing the unrelated paragraph.
  const repNote: NoteSummary = { id: 'n-rep', where: 'main.tex line 1', quote: 'slow', comment: 'Improve wording.', anchor: { sources: [{ file: 'main.tex', lines: [1, 1] }] } };
  const repMatched = matchNoteChanges(repNote, shiftCtxRound, {}, undefined, [{ file: 'main.tex', text: 'efficient' }]);
  assert.deepEqual(repMatched.flatMap(change => change.units), [shiftCtxUnits[0].id]);

  // Pass 6 Finding 1: Expanded worker context containing an earlier pending edit must project only the worker's
  // changed sub-span (`textSpan`) so rejecting the earlier pending edit never returns the later note.
  const adjR0 = 'The model is slow and weak.\n';
  const adjR1 = 'The model is fast and weak.\n';
  const adjR2 = 'The model is fast and robust.\n';
  const adjRepo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? adjR0 : adjR2) }) } as unknown as Parameters<typeof diffUnits>[0];
  const adjHash = createHash('sha256').update(adjR0, 'utf8').digest('hex');
  const adjUnits = diffUnits(adjRepo, 'old', 'new').map(u => ({ ...u, old_context: { text: adjR0, start: 0, source_hash: adjHash } }));
  assert.equal(adjUnits.length, 2);
  const adjRound: NoteRound = { round: 2, units: adjUnits, sections: [], loose: adjUnits.map(u => ({ kind: 'change', units: [u.id] })) };
  const adjLink2 = declaredLinksFromDiff(2, { 'main.tex': adjR1 }, { 'main.tex': adjR2 })[0];
  assert.ok(adjLink2.edits[0].text!.includes('fast'), 'expanded context includes earlier edit text');
  assert.deepEqual([...matchDeclaredEdits(adjLink2.edits, adjRound)], [adjUnits[1].id]);

  // Pass 6 Finding 2: Shifted .bib baseline (units lack old_context.source_hash) must not cross-link stale `removed`
  // onto an unrelated bibliography entry whose R0 year happened to equal R1's year.
  const bibShiftR0 = '@article{first,\n  year = {2019},\n}\n\n@article{second,\n  year = {2020},\n}\n';
  const bibShiftR1 = '@article{first,\n  year = {2025},\n}\n\n@article{second,\n  year = {2019},\n}\n';
  const bibShiftR2 = '@article{first,\n  year = {2025},\n}\n\n@article{second,\n  year = {2025},\n}\n';
  const bibShiftRepo = { changedFiles: () => ['refs.bib'], blobs: (rev: string) => ({ 'refs.bib': Buffer.from(rev === 'old' ? bibShiftR0 : bibShiftR2) }) } as unknown as Parameters<typeof diffUnits>[0];
  const bibShiftUnits = diffUnits(bibShiftRepo, 'old', 'new');
  assert.equal(bibShiftUnits.length, 2);
  const bibShiftRound: NoteRound = { round: 2, units: bibShiftUnits, sections: [], loose: bibShiftUnits.map(u => ({ kind: 'change', units: [u.id] })) };
  const bibShiftLink2 = declaredLinksFromDiff(2, { 'refs.bib': bibShiftR1 }, { 'refs.bib': bibShiftR2 })[0];
  assert.deepEqual([...matchDeclaredEdits(bibShiftLink2.edits, bibShiftRound)], []);

  // Pass 6 Finding 4: A single-note terminology replacement across 70 paragraphs links all 70 units without truncation.
  const bulkBefore = Array.from({ length: 70 }, (_, i) => `Section ${i + 1}: the legacy solver is fast.`).join('\n\n') + '\n';
  const bulkAfter = Array.from({ length: 70 }, (_, i) => `Section ${i + 1}: the modern solver is fast.`).join('\n\n') + '\n';
  const bulkRepo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? bulkBefore : bulkAfter) }) } as unknown as Parameters<typeof diffUnits>[0];
  const bulkHash = createHash('sha256').update(bulkBefore, 'utf8').digest('hex');
  const bulkUnits = diffUnits(bulkRepo, 'old', 'new').map(u => ({ ...u, old_context: { text: bulkBefore, start: 0, source_hash: bulkHash } }));
  assert.equal(bulkUnits.length, 70);
  const bulkRound: NoteRound = { round: 1, units: bulkUnits, sections: [], loose: bulkUnits.map(u => ({ kind: 'change', units: [u.id] })) };
  const bulkLinks = declaredLinksFromDiff(1, { 'main.tex': bulkBefore }, { 'main.tex': bulkAfter });
  assert.equal(matchDeclaredEdits(bulkLinks[0].edits, bulkRound).size, 70);

  // Pass 7 Finding 1: BibTeX field deletion (removing DOI from entry 1 while entry 2 changed year 2018->2019)
  // must never cross-link entry 1's DOI note onto entry 2's year change.
  const bibDoiR0 = '@article{a,\n  year = {2019},\n  doi = {10.1/a},\n}\n\n@article{b,\n  year = {2018},\n}\n';
  const bibDoiR1 = '@article{a,\n  year = {2019},\n  doi = {10.1/a},\n}\n\n@article{b,\n  year = {2019},\n}\n';
  const bibDoiR2 = '@article{a,\n  year = {2019},\n}\n\n@article{b,\n  year = {2019},\n}\n';
  const bibDoiRepo = { changedFiles: () => ['refs.bib'], blobs: (rev: string) => ({ 'refs.bib': Buffer.from(rev === 'old' ? bibDoiR0 : bibDoiR2) }) } as unknown as Parameters<typeof diffUnits>[0];
  const bibDoiUnits = diffUnits(bibDoiRepo, 'old', 'new');
  assert.equal(bibDoiUnits.length, 2);
  const bibDoiRound: NoteRound = { round: 2, units: bibDoiUnits, sections: [], loose: bibDoiUnits.map(u => ({ kind: 'change', units: [u.id] })) };
  const bibDoiLink = declaredLinksFromDiff(1, { 'refs.bib': bibDoiR1 }, { 'refs.bib': bibDoiR2 })[0];
  assert.deepEqual([...matchDeclaredEdits(bibDoiLink.edits, bibDoiRound)], [], 'BibTeX DOI deletion must never link to unrelated year change');

  // Pass 7 Finding 2: Shifted baseline where worker 2 reverts paragraph 2 to its original wording leaves only
  // paragraph 1's earlier pending edit; the unchanged duplicate occurrence in paragraph 2 must still trigger ambiguity
  // so paragraph 2's note never links to paragraph 1.
  const revR0 = 'The model is slow.\n\nThe model is fast.\n';
  const revR1 = 'The model is fast.\n\nThe model is slow.\n';
  const revR2 = 'The model is fast.\n\nThe model is fast.\n';
  const revRepo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? revR0 : revR2) }) } as unknown as Parameters<typeof diffUnits>[0];
  const revHash = createHash('sha256').update(revR0, 'utf8').digest('hex');
  const revUnits = diffUnits(revRepo, 'old', 'new').map(u => ({ ...u, old_context: { text: revR0, start: 0, source_hash: revHash } }));
  assert.equal(revUnits.length, 1);
  const revRound: NoteRound = { round: 2, units: revUnits, sections: [], loose: [{ kind: 'change', units: [revUnits[0].id] }] };
  const revLink2 = declaredLinksFromDiff(2, { 'main.tex': revR1 }, { 'main.tex': revR2 })[0];
  assert.deepEqual([...matchDeclaredEdits(revLink2.edits, revRound)], []);
  const revNote2: NoteSummary = { id: 'n-rev2', where: 'main.tex line 3', quote: 'The model is fast.', comment: 'Restore wording.', anchor: { sources: [{ file: 'main.tex', lines: [3, 3] }] } };
  assert.deepEqual(matchNoteChanges(revNote2, revRound, {}, undefined, revLink2.edits), []);
  const revReviewNote2: NoteSummary = { id: 'n-rev2-r1', where: 'Round 1 · main.tex line 3', quote: 'The model is slow.', comment: 'Restore wording.', anchor: { round: 1, sources: [{ file: 'main.tex', lines: [3, 3] }] } };
  assert.deepEqual(matchNoteChanges(revReviewNote2, revRound, {}, new Set(), revLink2.edits), []);

  // Pass 7 Finding 4: Missing or malformed baseHash must never enable oldRange attribution.
  const rangeR0 = 'First model is slow.\n\nSecond model is slow.\n';
  const rangeR1 = 'First model is fast.\n\nSecond model is fast.\n';
  const rangeRepo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? rangeR0 : rangeR1) }) } as unknown as Parameters<typeof diffUnits>[0];
  const rangeHash = createHash('sha256').update(rangeR0, 'utf8').digest('hex');
  const rangeUnits = diffUnits(rangeRepo, 'old', 'new').map(u => ({ ...u, old_context: { text: rangeR0, start: 0, source_hash: rangeHash } }));
  assert.equal(rangeUnits.length, 2);
  const rangeRound: NoteRound = { round: 1, units: rangeUnits, sections: [], loose: rangeUnits.map(u => ({ kind: 'change', units: [u.id] })) };
  const secondSpan: [number, number] = [rangeUnits[1].text_ops![0][1], rangeUnits[1].text_ops![0][2]];
  assert.deepEqual([...matchDeclaredEdits([{ file: 'main.tex', text: 'fast', oldRange: secondSpan }], rangeRound)], []);
  assert.deepEqual([...matchDeclaredEdits([{ file: 'main.tex', text: 'fast', oldRange: secondSpan, baseHash: 'invalid' }], rangeRound)], []);
  assert.deepEqual([...matchDeclaredEdits([{ file: 'main.tex', text: 'fast', oldRange: secondSpan, baseHash: rangeHash }], rangeRound)], [rangeUnits[1].id]);

  // Pass 8 Finding 4: Ordinary agent bibliography declaration (no baseHash) with entry B's header must not steal
  // an unrelated field deletion in entry A via reverse containment.
  const bibRevR0 = '@article{a,\n  title = {A},\n  year = {2019},\n}\n\n@article{b,\n  title = {B},\n}\n';
  const bibRevR2 = '@article{a,\n  title = {A},\n}\n\n@article{b,\n  title = {B},\n}\n';
  const bibRevRepo = { changedFiles: () => ['refs.bib'], blobs: (rev: string) => ({ 'refs.bib': Buffer.from(rev === 'old' ? bibRevR0 : bibRevR2) }) } as unknown as Parameters<typeof diffUnits>[0];
  const bibRevUnits = diffUnits(bibRevRepo, 'old', 'new');
  assert.equal(bibRevUnits.length, 1);
  const bibRevRound: NoteRound = { round: 2, units: bibRevUnits, sections: [], loose: [{ kind: 'change', units: [bibRevUnits[0].id] }] };
  const agentBibB = [{ file: 'refs.bib', removed: '@article{b,\n  title = {B},\n  year = {2019},\n}' }];
  assert.deepEqual([...matchDeclaredEdits(agentBibB, bibRevRound)], []);
  assert.deepEqual(matchNoteChanges({ where: 'main.tex line 1', quote: 'unrelated', comment: 'Drop year from B.' }, bibRevRound, {}, undefined, agentBibB), []);

  // Pass 8 Finding 1: Distant identical reverted paragraph (>2,000 chars away, outside review context excerpt)
  // must still trigger ambiguity when the complete proposed file is available via proposedFiles / taskNoteResults.
  const farGap = '\n\n' + 'x'.repeat(2800) + '\n\n';
  const distR0 = 'The model is slow.' + farGap + 'The model is fast.\n';
  const distR1 = 'The model is fast.' + farGap + 'The model is slow.\n';
  const distR2 = 'The model is fast.' + farGap + 'The model is fast.\n';
  const distRepo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? distR0 : distR2) }) } as unknown as Parameters<typeof diffUnits>[0];
  const distHash = createHash('sha256').update(distR0, 'utf8').digest('hex');
  const distUnits = diffUnits(distRepo, 'old', 'new').map(u => ({ ...u, old_context: { text: distR0.slice(0, 2000), start: 0, source_hash: distHash } }));
  assert.equal(distUnits.length, 1);
  const distLink2 = declaredLinksFromDiff(2, { 'main.tex': distR1 }, { 'main.tex': distR2 })[0];
  const distRoundBase: NoteRound = { round: 2, units: distUnits, sections: [], loose: [{ kind: 'change', units: [distUnits[0].id] }] };
  assert.deepEqual([...matchDeclaredEdits(distLink2.edits, distRoundBase, new Map([['main.tex', distR2]]))], []);
  const distRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-dist-rev-'));
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', distRoot, ...args], { encoding: 'utf8' }).trim();
    git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost');
    fs.writeFileSync(path.join(distRoot, 'main.tex'), distR2);
    git('add', '.'); git('commit', '-qm', 'R2');
    const distCommit = git('rev-parse', 'HEAD');
    const distRound: NoteRound = { ...distRoundBase, after: distCommit };
    const distTask = { id: 'task-dist-rev', name: 'p-dist-rev', worktree: distRoot, status: 'reviewing', review: { round: 2 } } as Task;
    const distRun: Run = { id: 'run-dist', taskId: distTask.id, requestKey: 'run-dist', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 2, noteLinks: [distLink2] };
    const distItem: TimelineItem = { id: 'run-dist', taskId: distTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [
      { id: 'n1', where: 'main.tex line 1', quote: 'The model is slow.', comment: 'Speed up.' },
      { id: 'n2', where: 'main.tex line 5', quote: 'The model is fast.', comment: 'Restore.' },
    ] } };
    const distClient = { url: 'dist-rev-test', get: async (route: string) => route.endsWith('/rounds/2') ? distRound : { decisions: { [distUnits[0].id]: 'pending' } } } as unknown as ReviewClient;
    const [, distRes2] = await taskNoteResults(distTask, [distItem], [distRun], distClient);
    assert.deepEqual(distRes2.changes, [], 'distant reverted paragraph must not link to paragraph 1 pending edit');

    // Pass 9 Finding 2: Ordinary deletion declaration (no baseHash) in Round 2 restoring a Round 1 Beta insertion
    // must NOT claim Alpha's unrelated Round 1 pending deletion (both with real git blobs and in mock mode),
    // while a genuine Round 2 Beta deletion from baseline DOES link to Beta's deletion unit only.
    const delTurnR0 = 'Alpha is obsolete but valid.\n\nBeta is valid.\n';
    const delTurnR1 = 'Alpha is valid.\n\nBeta is obsolete but valid.\n';
    const delTurnR2 = 'Alpha is valid.\n\nBeta is valid.\n';
    fs.writeFileSync(path.join(distRoot, 'main.tex'), delTurnR0);
    git('add', '.'); git('commit', '-qm', 'Del R0');
    const delR0Commit = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(distRoot, 'main.tex'), delTurnR1);
    git('add', '.'); git('commit', '-qm', 'Del R1');
    const delR1Commit = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(distRoot, 'main.tex'), delTurnR2);
    git('add', '.'); git('commit', '-qm', 'Del R2');
    const delR2Commit = git('rev-parse', 'HEAD');
    const delTurnR1Repo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? delTurnR0 : delTurnR1) }) } as unknown as Parameters<typeof diffUnits>[0];
    const delTurnR2Repo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? delTurnR0 : delTurnR2) }) } as unknown as Parameters<typeof diffUnits>[0];
    const delTurnR0Sha = createHash('sha256').update(delTurnR0, 'utf8').digest('hex');
    const delTurnR1Units = diffUnits(delTurnR1Repo, 'old', 'new').map(u => ({ ...u, old_context: { text: delTurnR0, start: 0, source_hash: delTurnR0Sha } }));
    const delTurnR2Units = diffUnits(delTurnR2Repo, 'old', 'new').map(u => ({ ...u, old_context: { text: delTurnR0, start: 0, source_hash: delTurnR0Sha } }));
    assert.equal(delTurnR2Units.length, 1);
    const delTurnR1Round: NoteRound = { round: 1, before: delR0Commit, after: delR1Commit, units: delTurnR1Units, sections: [], loose: delTurnR1Units.map(u => ({ kind: 'change', units: [u.id] })) };
    const delTurnR2Round: NoteRound = { round: 2, before: delR0Commit, after: delR2Commit, units: delTurnR2Units, sections: [], loose: delTurnR2Units.map(u => ({ kind: 'change', units: [u.id] })) };
    const betaNote: NoteSummary = { id: 'n-beta', where: 'Round 1 · main.tex line 3', quote: 'Beta is obsolete but valid.', comment: 'Remove obsolete but.', anchor: { round: 1, sources: [{ file: 'main.tex', lines: [3, 3] }] } };
    const delTurnTask = { id: 'task-del-turn', name: 'p-del-turn', worktree: distRoot, status: 'reviewing', review: { round: 2 } } as Task;
    const delTurnRun: Run = { id: 'run-del-turn', taskId: delTurnTask.id, requestKey: 'run-del-turn', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 2, noteLinks: [{ note: 1, edits: [{ file: 'main.tex', removed: 'obsolete but' }] }] };
    const delTurnItem: TimelineItem = { id: 'run-del-turn', taskId: delTurnTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [betaNote] } };
    const delTurnClient = {
      url: 'del-turn-test',
      get: async (route: string) => {
        if (route.includes('/rounds/1')) return delTurnR1Round;
        if (route.includes('/rounds/2')) return delTurnR2Round;
        return { decisions: { [delTurnR2Units[0].id]: 'pending' } };
      },
    } as unknown as ReviewClient;
    const [delTurnRes] = await taskNoteResults(delTurnTask, [delTurnItem], [delTurnRun], delTurnClient);
    assert.deepEqual(delTurnRes.changes, [], 'Beta Round-2 reversion must not claim Alpha Round-1 pending deletion');
    // Mock mode (no worktree) must also fail closed instead of matching Alpha's pending deletion.
    const [delTurnMockRes] = await taskNoteResults({ ...delTurnTask, id: 'task-del-turn-mock', name: 'p-del-turn-mock', worktree: '' }, [delTurnItem], [delTurnRun], delTurnClient);
    assert.deepEqual(delTurnMockRes.changes, [], 'mock mode must also refuse stale baseline deletion attribution');
    // Positive case: when both Alpha and Beta originally had `obsolete but`, R1 deleted Alpha and R2 deleted Beta,
    // R2's ordinary `removed: "obsolete but"` declaration links exclusively to Beta's deletion unit.
    const bothDelR0 = 'Alpha is obsolete but valid.\n\nBeta is obsolete but valid.\n';
    const bothDelR1 = 'Alpha is valid.\n\nBeta is obsolete but valid.\n';
    const bothDelR2 = 'Alpha is valid.\n\nBeta is valid.\n';
    const bothDelRepo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? bothDelR0 : bothDelR2) }) } as unknown as Parameters<typeof diffUnits>[0];
    const bothDelUnits = diffUnits(bothDelRepo, 'old', 'new').map(u => ({ ...u, old_context: { text: bothDelR0, start: 0 } }));
    assert.equal(bothDelUnits.length, 2);
    const bothDelRound: NoteRound = { round: 2, units: bothDelUnits, sections: [], loose: bothDelUnits.map(u => ({ kind: 'change', units: [u.id] })) };
    assert.deepEqual(
      [...matchDeclaredEdits(
        [{ file: 'main.tex', removed: 'obsolete but' }],
        bothDelRound,
        new Map([['main.tex', bothDelR2]]),
        { turnInputFiles: new Map([['main.tex', bothDelR1]]), shiftedInputFiles: new Set(['main.tex']) },
      )],
      [bothDelUnits[1].id],
    );

    // Pass 9 Finding 3: Full-file bibliography matching projects line-based `.bib` units onto complete blobs so:
    // (a) an ambiguous ordinary `publisher = {Addison-Wesley}` declaration detects the unchanged duplicate in lamport1994,
    // (b) a worker declaration carrying `@book{knuth1984` header + changed publisher links cleanly to knuth1984's unit.
    const bibPubBefore = '@book{knuth1984,\n  author = {Donald E. Knuth},\n  title = {The TeXbook},\n  publisher = {Addison},\n  year = {1984},\n}\n\n@book{lamport1994,\n  author = {Leslie Lamport},\n  title = {LaTeX},\n  publisher = {Addison-Wesley},\n  year = {1994},\n}\n';
    const bibPubAfter = '@book{knuth1984,\n  author = {Donald E. Knuth},\n  title = {The TeXbook},\n  publisher = {Addison-Wesley},\n  year = {1984},\n}\n\n@book{lamport1994,\n  author = {Leslie Lamport},\n  title = {LaTeX},\n  publisher = {Addison-Wesley},\n  year = {1994},\n}\n';
    const bibPubRepo = { changedFiles: () => ['references.bib'], blobs: (rev: string) => ({ 'references.bib': Buffer.from(rev === 'old' ? bibPubBefore : bibPubAfter) }) } as unknown as Parameters<typeof diffUnits>[0];
    const bibPubUnits = diffUnits(bibPubRepo, 'old', 'new');
    assert.equal(bibPubUnits.length, 1);
    const bibPubRound: NoteRound = { round: 1, units: bibPubUnits, sections: [], loose: [{ kind: 'change', units: [bibPubUnits[0].id] }] };
    const bibFullMap = new Map([['references.bib', bibPubAfter]]);
    assert.deepEqual([...matchDeclaredEdits([{ file: 'references.bib', text: 'publisher = {Addison-Wesley}' }], bibPubRound, bibFullMap)], [], 'ambiguous publisher across two BibTeX entries must fail closed');
    const bibPubWorker = declaredLinksFromDiff(1, { 'references.bib': bibPubBefore }, { 'references.bib': bibPubAfter })[0];
    assert.deepEqual([...matchDeclaredEdits(bibPubWorker.edits, bibPubRound, bibFullMap, { baselineFiles: new Map([['references.bib', bibPubBefore]]) })], [bibPubUnits[0].id], 'entry-header-anchored worker declaration must link to knuth1984 unit');

    // Pass 10 Finding 3: Collaboration worker deletion in Round 2 (baseHash = sha256(R1.after) != sha256(R0))
    // must project through the verified turn input onto Beta's deletion unit c002 (never disappearing or hitting Alpha).
    fs.writeFileSync(path.join(distRoot, 'main.tex'), bothDelR0);
    git('add', '.'); git('commit', '-qm', 'WorkerDel R0');
    const wDelC0 = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(distRoot, 'main.tex'), bothDelR1);
    git('add', '.'); git('commit', '-qm', 'WorkerDel R1');
    const wDelC1 = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(distRoot, 'main.tex'), bothDelR2);
    git('add', '.'); git('commit', '-qm', 'WorkerDel R2');
    const wDelC2 = git('rev-parse', 'HEAD');
    const wDelR0Sha = createHash('sha256').update(bothDelR0, 'utf8').digest('hex');
    const wDelR1Repo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? bothDelR0 : bothDelR1) }) } as unknown as Parameters<typeof diffUnits>[0];
    const wDelR1Units = diffUnits(wDelR1Repo, 'old', 'new').map(u => ({ ...u, old_context: { text: bothDelR0, start: 0, source_hash: wDelR0Sha } }));
    const wDelR2Units = bothDelUnits.map(u => ({ ...u, old_context: { text: bothDelR0, start: 0, source_hash: wDelR0Sha } }));
    const wDelR1Round: NoteRound = { round: 1, before: wDelC0, after: wDelC1, units: wDelR1Units, sections: [], loose: wDelR1Units.map(u => ({ kind: 'change', units: [u.id] })) };
    const wDelR2Round: NoteRound = { round: 2, before: wDelC0, after: wDelC2, units: wDelR2Units, sections: [], loose: wDelR2Units.map(u => ({ kind: 'change', units: [u.id] })) };
    const wDelWorkerLink = declaredLinksFromDiff(1, { 'main.tex': bothDelR1 }, { 'main.tex': bothDelR2 })[0];
    const wDelTask = { id: 'task-wdel', name: 'p-wdel', worktree: distRoot, status: 'reviewing', review: { round: 2 } } as Task;
    const wDelRun: Run = { id: 'run-wdel', taskId: wDelTask.id, requestKey: 'run-wdel', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 2, noteLinks: [wDelWorkerLink] };
    const wDelItem: TimelineItem = { id: 'run-wdel', taskId: wDelTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [{ id: 'n-wdel', where: 'main.tex line 3', quote: 'Beta', comment: 'Trim Beta.' }] } };
    const wDelClient = {
      url: 'wdel-test',
      get: async (route: string) => {
        if (route.includes('/rounds/1')) return wDelR1Round;
        if (route.includes('/rounds/2')) return wDelR2Round;
        return { decisions: Object.fromEntries(wDelR2Units.map(u => [u.id, 'pending'])) };
      },
    } as unknown as ReviewClient;
    const [wDelRes] = await taskNoteResults(wDelTask, [wDelItem], [wDelRun], wDelClient);
    assert.deepEqual(wDelRes.changes.flatMap(c => c.units), [wDelR2Units[1].id], 'worker deletion in Round 2 must project through verified turn input onto Beta unit c002');

    // Pass 10 Finding 4: After rejecting Beta's Round 1 insertion while leaving Gamma pending, reconstructing
    // the turn input with Beta reverted restores uniqueness of `obsolete but` in Alpha so Round 2's deletion links.
    const rejInR0 = 'Alpha is obsolete but valid.\n\nBeta is valid.\n\nGamma is old.\n';
    const rejInR1 = 'Alpha is obsolete but valid.\n\nBeta is obsolete but valid.\n\nGamma is new.\n';
    const rejInR2 = 'Alpha is valid.\n\nBeta is valid.\n\nGamma is new.\n';
    fs.writeFileSync(path.join(distRoot, 'main.tex'), rejInR0);
    git('add', '.'); git('commit', '-qm', 'RejIn R0');
    const rejInC0 = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(distRoot, 'main.tex'), rejInR1);
    git('add', '.'); git('commit', '-qm', 'RejIn R1');
    const rejInC1 = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(distRoot, 'main.tex'), rejInR2);
    git('add', '.'); git('commit', '-qm', 'RejIn R2');
    const rejInC2 = git('rev-parse', 'HEAD');
    const rejInR0Sha = createHash('sha256').update(rejInR0, 'utf8').digest('hex');
    const rejInR1Repo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? rejInR0 : rejInR1) }) } as unknown as Parameters<typeof diffUnits>[0];
    const rejInR2Repo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? rejInR0 : rejInR2) }) } as unknown as Parameters<typeof diffUnits>[0];
    const rejInR1Units = diffUnits(rejInR1Repo, 'old', 'new').map(u => ({ ...u, old_context: { text: rejInR0, start: 0, source_hash: rejInR0Sha } }));
    const rejInR2Units = diffUnits(rejInR2Repo, 'old', 'new').map(u => ({ ...u, old_context: { text: rejInR0, start: 0, source_hash: rejInR0Sha } }));
    assert.equal(rejInR1Units.length, 2);
    assert.equal(rejInR2Units.length, 2);
    const rejInR1Round: NoteRound = { round: 1, before: rejInC0, after: rejInC1, units: rejInR1Units, sections: [], loose: rejInR1Units.map(u => ({ kind: 'change', units: [u.id] })) };
    const rejInR2Round: NoteRound = { round: 2, before: rejInC0, after: rejInC2, units: rejInR2Units, sections: [], loose: rejInR2Units.map(u => ({ kind: 'change', units: [u.id] })) };
    const rejInTask = { id: 'task-rejin', name: 'p-rejin', worktree: distRoot, status: 'reviewing', review: { round: 2 } } as Task;
    const rejInRun: Run = { id: 'run-rejin', taskId: rejInTask.id, requestKey: 'run-rejin', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 2, noteLinks: [{ note: 1, edits: [{ file: 'main.tex', removed: 'obsolete but' }] }] };
    const rejInItem: TimelineItem = { id: 'run-rejin', taskId: rejInTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [{ id: 'n-rejin', where: 'main.tex line 1', quote: 'Alpha', comment: 'Trim Alpha.' }] } };
    const rejInClient = {
      url: 'rejin-test',
      get: async (route: string) => {
        if (route.includes('/rounds/1')) return rejInR1Round;
        if (route.includes('/rounds/2')) return rejInR2Round;
        if (route.includes('round=1')) return { decisions: { [rejInR1Units[0].id]: 'rejected', [rejInR1Units[1].id]: 'pending' } };
        return { decisions: Object.fromEntries(rejInR2Units.map(u => [u.id, 'pending'])) };
      },
    } as unknown as ReviewClient;
    const [rejInRes] = await taskNoteResults(rejInTask, [rejInItem], [rejInRun], rejInClient);
    assert.deepEqual(rejInRes.changes.flatMap(c => c.units), [rejInR2Units[0].id], 'reconstructed turn input after rejection must uniquely match Alpha deletion');

    // Pass 10 Finding 5: Multi-hunk BibTeX unit (author & year changed, intervening title unchanged after restoration)
    // must check overlap per actual op so neither ordinary nor worker declarations for the restored title match c001.
    const multiBibR0 = '@article{multi,\n  author = {Old Author},\n  title = {Original Title},\n  year = {2020},\n}\n';
    const multiBibR1 = '@article{multi,\n  author = {New Author},\n  title = {Changed Title},\n  year = {2025},\n}\n';
    const multiBibR2 = '@article{multi,\n  author = {New Author},\n  title = {Original Title},\n  year = {2025},\n}\n';
    const multiBibRepo = { changedFiles: () => ['refs.bib'], blobs: (rev: string) => ({ 'refs.bib': Buffer.from(rev === 'old' ? multiBibR0 : multiBibR2) }) } as unknown as Parameters<typeof diffUnits>[0];
    const multiBibUnits = diffUnits(multiBibRepo, 'old', 'new');
    assert.equal(multiBibUnits.length, 1);
    assert.equal(multiBibUnits[0].ops.length, 2, 'author and year are two separate ops with unchanged title in between');
    const multiBibRound: NoteRound = { round: 2, units: multiBibUnits, sections: [], loose: [{ kind: 'change', units: [multiBibUnits[0].id] }] };
    const multiBibFull = new Map([['refs.bib', multiBibR2]]);
    assert.deepEqual([...matchDeclaredEdits([{ file: 'refs.bib', text: 'title = {Original Title}' }], multiBibRound, multiBibFull)], [], 'unchanged intervening title must not match multi-hunk BibTeX unit');
    const multiBibTitleWorker = declaredLinksFromDiff(2, { 'refs.bib': multiBibR1 }, { 'refs.bib': multiBibR2 })[0];
    assert.deepEqual([...matchDeclaredEdits(multiBibTitleWorker.edits, multiBibRound, multiBibFull)], [], 'worker restoration of intervening title must not match multi-hunk BibTeX unit');
    assert.deepEqual([...matchDeclaredEdits([{ file: 'refs.bib', text: 'year = {2025}' }], multiBibRound, multiBibFull)], [multiBibUnits[0].id], 'actually changed year op still matches c001');

    // Pass 11 Finding 2: Reverting an inserted bibliography entry immediately adjacent to an earlier edited entry
    // must NOT credit the adjacent entry's cumulative change at its outer boundary.
    const adjBibR0 = '@book{alpha, title={Old Alpha}}\n@book{gamma, title={Gamma}}\n';
    const adjBibR1 = '@book{alpha, title={New Alpha}}\n@book{beta, title={Beta}}\n@book{gamma, title={Gamma}}\n';
    const adjBibR2 = '@book{alpha, title={New Alpha}}\n@book{gamma, title={Gamma}}\n';
    fs.writeFileSync(path.join(distRoot, 'refs.bib'), adjBibR0);
    git('add', '.'); git('commit', '-qm', 'AdjBib R0');
    const adjBibC0 = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(distRoot, 'refs.bib'), adjBibR1);
    git('add', '.'); git('commit', '-qm', 'AdjBib R1');
    const adjBibC1 = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(distRoot, 'refs.bib'), adjBibR2);
    git('add', '.'); git('commit', '-qm', 'AdjBib R2');
    const adjBibC2 = git('rev-parse', 'HEAD');
    const adjBibR1Units = diffUnits({ changedFiles: () => ['refs.bib'], blobs: (rev: string) => ({ 'refs.bib': Buffer.from(rev === 'old' ? adjBibR0 : adjBibR1) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new');
    const adjBibR2Units = diffUnits({ changedFiles: () => ['refs.bib'], blobs: (rev: string) => ({ 'refs.bib': Buffer.from(rev === 'old' ? adjBibR0 : adjBibR2) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new');
    assert.equal(adjBibR2Units.length, 1);
    const adjBibClient = {
      url: 'adj-bib-test',
      get: async (route: string) => {
        if (route.includes('/rounds/1')) return { round: 1, before: adjBibC0, after: adjBibC1, units: adjBibR1Units, sections: [], loose: adjBibR1Units.map(u => ({ kind: 'change', units: [u.id] })) } as NoteRound;
        if (route.includes('/rounds/2')) return { round: 2, before: adjBibC0, after: adjBibC2, units: adjBibR2Units, sections: [], loose: adjBibR2Units.map(u => ({ kind: 'change', units: [u.id] })) } as NoteRound;
        return { decisions: Object.fromEntries(adjBibR1Units.map(u => [u.id, 'pending'])) };
      },
    } as unknown as ReviewClient;
    const adjBibTask = { id: 'task-adj-bib', name: 'p-adj-bib', worktree: distRoot, status: 'reviewing', review: { round: 2 } } as Task;
    const adjBibNote: NoteSummary = { id: 'n-adj-beta', where: 'main.tex line 1', quote: 'remove beta', comment: 'Remove Beta.' };
    const adjCases: [string, NonNullable<Run['noteLinks']>][] = [
      ['ordinary', [{ note: 1, edits: [{ file: 'refs.bib', removed: '@book{beta, title={Beta}}' }] }]],
      ['worker', declaredLinksFromDiff(1, { 'refs.bib': adjBibR1 }, { 'refs.bib': adjBibR2 })],
    ];
    for (const [label, links] of adjCases) {
      const run: Run = { id: `run-adj-${label}`, taskId: adjBibTask.id, requestKey: `run-adj-${label}`, prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 2, noteLinks: links };
      const item: TimelineItem = { id: run.id, taskId: adjBibTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [adjBibNote] } };
      const [res] = await taskNoteResults(adjBibTask, [item], [run], adjBibClient);
      assert.deepEqual(res.changes, [], `reverting inserted Beta (${label}) must not credit adjacent Alpha edit`);
    }

    // Pass 11 Finding 3 + Pass 12 Finding 8: Accepted alternative wording (`variants` + nonzero `variantSpans`) in Round 1
    // must be applied when reconstructing the Round 2 turn input so deleting part of the accepted variant links to Alpha.
    const varR0 = 'Alpha is good.\n\nBeta is valid.\n';
    const varR1After = 'Alpha is fine.\n\nBeta is better.\n';
    const varR2Before = 'Alpha remains remarkably sound.\n\nBeta is valid.\n';
    const varR2After = 'Alpha remains sound.\n\nBeta is better.\n';
    const varTurnInput = 'Alpha remains remarkably sound.\n\nBeta is better.\n';
    fs.writeFileSync(path.join(distRoot, 'main.tex'), varR0);
    git('add', '.'); git('commit', '-qm', 'Var R0');
    const varC0 = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(distRoot, 'main.tex'), varR1After);
    git('add', '.'); git('commit', '-qm', 'Var R1');
    const varC1 = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(distRoot, 'main.tex'), varR2Before);
    git('add', '.'); git('commit', '-qm', 'Var R2 base');
    const varC2Base = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(distRoot, 'main.tex'), varR2After);
    git('add', '.'); git('commit', '-qm', 'Var R2 after');
    const varC2After = git('rev-parse', 'HEAD');
    const varR0Sha = createHash('sha256').update(varR0, 'utf8').digest('hex');
    const varR2BaseSha = createHash('sha256').update(varR2Before, 'utf8').digest('hex');
    const varR1Units = diffUnits({ changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? varR0 : varR1After) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new')
      .map(u => ({ ...u, old_context: { text: varR0, start: 0, source_hash: varR0Sha } }));
    const varR2Units = diffUnits({ changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? varR2Before : varR2After) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new')
      .map(u => ({ ...u, old_context: { text: varR2Before, start: 0, source_hash: varR2BaseSha } }));
    const varClient = {
      url: 'var-input-test',
      get: async (route: string) => {
        if (route.includes('/rounds/1')) return { round: 1, before: varC0, after: varC1, units: varR1Units, sections: [], loose: varR1Units.map(u => ({ kind: 'change', units: [u.id] })) } as NoteRound;
        if (route.includes('/rounds/2')) return { round: 2, before: varC2Base, after: varC2After, units: varR2Units, sections: [], loose: varR2Units.map(u => ({ kind: 'change', units: [u.id] })) } as NoteRound;
        if (route.includes('round=1')) {
          return {
            decisions: { [varR1Units[0].id]: 'accepted', [varR1Units[1].id]: 'pending' },
            variants: { [varR1Units[0].id]: 'remains remarkably sound.' },
            variantSpans: { [varR1Units[0].id]: [3, 1] },
          };
        }
        return { decisions: Object.fromEntries(varR2Units.map(u => [u.id, 'pending'])) };
      },
    } as unknown as ReviewClient;
    const varTask = { id: 'task-var-in', name: 'p-var-in', worktree: distRoot, status: 'reviewing', review: { round: 2 } } as Task;
    const varNote: NoteSummary = { id: 'n-var-a', where: 'main.tex line 1', quote: 'Alpha', comment: 'Drop remarkably.' };
    const varCases: [string, NonNullable<Run['noteLinks']>][] = [
      ['ordinary', [{ note: 1, edits: [{ file: 'main.tex', removed: 'remarkably ' }] }]],
      ['worker', declaredLinksFromDiff(1, { 'main.tex': varTurnInput }, { 'main.tex': varR2After })],
    ];
    for (const [label, links] of varCases) {
      const run: Run = { id: `run-var-${label}`, taskId: varTask.id, requestKey: `run-var-${label}`, prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 2, noteLinks: links };
      const item: TimelineItem = { id: run.id, taskId: varTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [varNote] } };
      const [res] = await taskNoteResults(varTask, [item], [run], varClient);
      assert.deepEqual(res.changes.flatMap(c => c.units), [varR2Units[0].id], `reconstructed accepted variant (${label}) must link deletion to Alpha c001`);
    }

    // Pass 11 Finding 5: Whole-file deletion and rejected whole-file deletion distinguish verified absence from missing Git reads.
    const wfR0 = 'Keep this distinctive phrase in appendix.\n';
    const wfR1Edited = 'Keep this distinctive phrase in appendix revised.\n';
    fs.writeFileSync(path.join(distRoot, 'extra.tex'), wfR0);
    git('add', '.'); git('commit', '-qm', 'WF R0');
    const wfC0 = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(distRoot, 'extra.tex'), wfR1Edited);
    git('add', '.'); git('commit', '-qm', 'WF R1 edited');
    const wfC1Edited = git('rev-parse', 'HEAD');
    fs.unlinkSync(path.join(distRoot, 'extra.tex'));
    git('add', '-A'); git('commit', '-qm', 'WF deleted');
    const wfCDeleted = git('rev-parse', 'HEAD');
    // (a) Deleting the entire file in Round 2 after an earlier pending edit links via verified empty proposed blob.
    const wfDelR1Units = diffUnits({ changedFiles: () => ['extra.tex'], blobs: (rev: string) => ({ 'extra.tex': Buffer.from(rev === 'old' ? wfR0 : wfR1Edited) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new');
    const wfDelR2Units = diffUnits({ changedFiles: () => ['extra.tex'], blobs: (rev: string) => ({ 'extra.tex': rev === 'old' ? Buffer.from(wfR0) : null }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new');
    assert.equal(wfDelR2Units[0].whole_file, true);
    const wfDelClient = {
      url: 'wf-del-test',
      get: async (route: string) => {
        if (route.includes('/rounds/1')) return { round: 1, before: wfC0, after: wfC1Edited, units: wfDelR1Units, sections: [], loose: wfDelR1Units.map(u => ({ kind: 'change', units: [u.id] })) } as NoteRound;
        if (route.includes('/rounds/2')) return { round: 2, before: wfC0, after: wfCDeleted, units: wfDelR2Units, sections: [], loose: wfDelR2Units.map(u => ({ kind: 'change', units: [u.id] })) } as NoteRound;
        return { decisions: { [wfDelR1Units[0].id]: 'pending' } };
      },
    } as unknown as ReviewClient;
    const wfTask = { id: 'task-wf', name: 'p-wf', worktree: distRoot, status: 'reviewing', review: { round: 2 } } as Task;
    const wfDelRun: Run = { id: 'run-wf-del', taskId: wfTask.id, requestKey: 'run-wf-del', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 2, noteLinks: [{ note: 1, edits: [{ file: 'extra.tex', removed: 'distinctive phrase' }] }] };
    const wfDelItem: TimelineItem = { id: wfDelRun.id, taskId: wfTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [{ id: 'n-wf-1', where: 'main.tex line 1', quote: 'drop extra', comment: 'Delete extra file.' }] } };
    const [wfDelRes] = await taskNoteResults(wfTask, [wfDelItem], [wfDelRun], wfDelClient);
    assert.deepEqual(wfDelRes.changes.flatMap(c => c.units), [wfDelR2Units[0].id], 'whole-file deletion after pending edit must match deletion unit');
    // (b) After rejecting a Round 1 whole-file deletion, removing a distinctive phrase in Round 2 matches cleanly.
    const wfR2Trimmed = 'Keep this in appendix.\n';
    fs.writeFileSync(path.join(distRoot, 'extra.tex'), wfR2Trimmed);
    git('add', 'extra.tex'); git('commit', '-qm', 'WF R2 trimmed');
    const wfC2Trimmed = git('rev-parse', 'HEAD');
    const wfR0Sha = createHash('sha256').update(wfR0, 'utf8').digest('hex');
    const wfRejR2Units = diffUnits({ changedFiles: () => ['extra.tex'], blobs: (rev: string) => ({ 'extra.tex': Buffer.from(rev === 'old' ? wfR0 : wfR2Trimmed) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new')
      .map(u => ({ ...u, old_context: { text: wfR0, start: 0, source_hash: wfR0Sha } }));
    const wfRejClient = {
      url: 'wf-rej-test',
      get: async (route: string) => {
        if (route.includes('/rounds/1')) return { round: 1, before: wfC0, after: wfCDeleted, units: wfDelR2Units, sections: [], loose: wfDelR2Units.map(u => ({ kind: 'change', units: [u.id] })) } as NoteRound;
        if (route.includes('/rounds/2')) return { round: 2, before: wfC0, after: wfC2Trimmed, units: wfRejR2Units, sections: [], loose: wfRejR2Units.map(u => ({ kind: 'change', units: [u.id] })) } as NoteRound;
        if (route.includes('round=1')) return { decisions: { [wfDelR2Units[0].id]: 'rejected' } };
        return { decisions: { [wfRejR2Units[0].id]: 'pending' } };
      },
    } as unknown as ReviewClient;
    const wfRejRun: Run = { id: 'run-wf-rej', taskId: wfTask.id, requestKey: 'run-wf-rej', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 2, noteLinks: [{ note: 1, edits: [{ file: 'extra.tex', removed: 'distinctive phrase' }] }] };
    const wfRejItem: TimelineItem = { id: wfRejRun.id, taskId: wfTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [{ id: 'n-wf-2', where: 'main.tex line 1', quote: 'trim extra', comment: 'Remove distinctive phrase.' }] } };
    const [wfRejRes] = await taskNoteResults(wfTask, [wfRejItem], [wfRejRun], wfRejClient);
    assert.deepEqual(wfRejRes.changes.flatMap(c => c.units), [wfRejR2Units[0].id], 'rejected Round 1 whole-file deletion must restore baseline turn input for Round 2');

    // Pass 12 Finding 1: Multiline BibTeX headers (`@book{\nAlpha,`) must still verify entry identity across swapped baselines.
    const mlEntryA = (pub: string) => `@book{\nAlpha,\n  title = {First Book},\n  author = {Ada},\n  publisher = {${pub}},\n  year = {2020},\n  address = {Boston},\n}\n`;
    const mlEntryB = (pub: string) => `@book{\nBeta,\n  title = {Second Book},\n  author = {Ada},\n  publisher = {${pub}},\n  year = {2020},\n  address = {Boston},\n}\n`;
    const mlR1Before = `${mlEntryA('Old')}\n${mlEntryB('Old')}`;
    const mlR1After = `${mlEntryA('New')}\n${mlEntryB('Old')}`;
    const mlR2Before = `${mlEntryB('Old')}\n${mlEntryA('Old')}`;
    const mlR2After = `${mlEntryB('New')}\n${mlEntryA('Old')}`;
    fs.writeFileSync(path.join(distRoot, 'multiline.bib'), mlR1Before);
    git('add', 'multiline.bib'); git('commit', '-qm', 'Multiline bib R1 base');
    const mlC1Before = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(distRoot, 'multiline.bib'), mlR1After);
    git('add', 'multiline.bib'); git('commit', '-qm', 'Multiline bib R1 after');
    const mlC1After = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(distRoot, 'multiline.bib'), mlR2Before);
    git('add', 'multiline.bib'); git('commit', '-qm', 'Multiline bib R2 base');
    const mlC2Before = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(distRoot, 'multiline.bib'), mlR2After);
    git('add', 'multiline.bib'); git('commit', '-qm', 'Multiline bib R2 after');
    const mlC2After = git('rev-parse', 'HEAD');
    const mlR1Units = diffUnits({ changedFiles: () => ['multiline.bib'], blobs: (rev: string) => ({ 'multiline.bib': Buffer.from(rev === 'old' ? mlR1Before : mlR1After) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new')
      .map(u => ({ ...u, hash: versionHash(u, Buffer.from(mlR1Before), Buffer.from(mlR1After)) }));
    const mlR2Units = diffUnits({ changedFiles: () => ['multiline.bib'], blobs: (rev: string) => ({ 'multiline.bib': Buffer.from(rev === 'old' ? mlR2Before : mlR2After) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new')
      .map(u => ({ ...u, hash: versionHash(u, Buffer.from(mlR2Before), Buffer.from(mlR2After)) }));
    assert.ok(mlR1Units[0].hash, 'multiline BibTeX unit must carry a real versionHash');
    assert.equal(mlR1Units[0].hash, mlR2Units[0].hash);
    const mlClient = {
      url: 'ml-bib-swap',
      get: async (route: string) => {
        if (route.includes('/rounds/1')) return { round: 1, before: mlC1Before, after: mlC1After, units: mlR1Units, sections: [], loose: mlR1Units.map(u => ({ kind: 'change', units: [u.id] })) } as NoteRound;
        if (route.includes('/rounds/2')) return { round: 2, before: mlC2Before, after: mlC2After, units: mlR2Units, sections: [], loose: mlR2Units.map(u => ({ kind: 'change', units: [u.id] })) } as NoteRound;
        return { decisions: { [mlR1Units[0].id]: 'pending' } };
      },
    } as unknown as ReviewClient;
    const mlTask = { id: 'task-ml-bib', name: 'p-ml-bib', worktree: distRoot, status: 'reviewing', review: { round: 2 } } as Task;
    const mlNote: NoteSummary = { id: 'n-ml-a', where: 'multiline.bib line 5', quote: 'First Book', comment: 'Update Alpha publisher.' };
    const mlRun: Run = { id: 'run-ml-a', taskId: mlTask.id, requestKey: 'run-ml-a', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 1, noteLinks: [{ note: 1, edits: [{ file: 'multiline.bib', text: 'First Book' }] }] };
    const mlItem: TimelineItem = { id: mlRun.id, taskId: mlTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [mlNote] } };
    const mlResults = await taskNoteResults(mlTask, [mlItem], [mlRun], mlClient);
    assert.equal(mlResults[0].round, 1, 'multiline BibTeX header swap must keep Alpha note on Round 1');
    assert.deepEqual(await notesForRejection(mlTask, mlClient, mlResults, 2, [mlR2Units[0].id]), []);
    await assert.rejects(() => notesForRejection(mlTask, mlClient, mlResults, 2, [mlR2Units[0].id], mlResults[0].key), /The review changed/);

    // Pass 12 Finding 2: Reverting an inserted entry between two pending edited entries must not credit neighbors.
    const midAlpha0 = '@article{alpha, author={A}, title={Alpha}, year={2019}}\n';
    const midAlpha1 = '@article{alpha, author={A}, title={Alpha}, year={2025}}\n';
    const midBeta1 = '@article{beta, author={B}, title={Beta}, year={2020}}\n';
    const midGamma0 = '@article{gamma, author={G}, title={Gamma}, year={2019}}\n';
    const midGamma1 = '@article{gamma, author={G}, title={Gamma}, year={2025}}\n';
    const midR0 = `${midAlpha0}${midGamma0}`;
    const midR1 = `${midAlpha1}${midBeta1}${midGamma1}`;
    const midR2 = `${midAlpha1}${midGamma1}`;
    fs.writeFileSync(path.join(distRoot, 'mid.bib'), midR0);
    git('add', 'mid.bib'); git('commit', '-qm', 'Mid bib R0');
    const midC0 = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(distRoot, 'mid.bib'), midR1);
    git('add', 'mid.bib'); git('commit', '-qm', 'Mid bib R1');
    const midC1 = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(distRoot, 'mid.bib'), midR2);
    git('add', 'mid.bib'); git('commit', '-qm', 'Mid bib R2');
    const midC2 = git('rev-parse', 'HEAD');
    const midR1Units = diffUnits({ changedFiles: () => ['mid.bib'], blobs: (rev: string) => ({ 'mid.bib': Buffer.from(rev === 'old' ? midR0 : midR1) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new');
    const midR2Units = diffUnits({ changedFiles: () => ['mid.bib'], blobs: (rev: string) => ({ 'mid.bib': Buffer.from(rev === 'old' ? midR0 : midR2) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new');
    const midClient = {
      url: 'mid-bib-revert',
      get: async (route: string) => {
        if (route.includes('/rounds/1')) return { round: 1, before: midC0, after: midC1, units: midR1Units, sections: [], loose: midR1Units.map(u => ({ kind: 'change', units: [u.id] })) } as NoteRound;
        if (route.includes('/rounds/2')) return { round: 2, before: midC0, after: midC2, units: midR2Units, sections: [], loose: midR2Units.map(u => ({ kind: 'change', units: [u.id] })) } as NoteRound;
        return { decisions: Object.fromEntries(midR1Units.map(u => [u.id, 'pending'])) };
      },
    } as unknown as ReviewClient;
    const midTask = { id: 'task-mid-bib', name: 'p-mid-bib', worktree: distRoot, status: 'reviewing', review: { round: 2 } } as Task;
    const midNote: NoteSummary = { id: 'n-mid-b', where: 'main.tex line 1', quote: 'Beta', comment: 'Drop inserted Beta.' };
    const midCases: [string, NonNullable<Run['noteLinks']>][] = [
      ['ordinary', [{ note: 1, edits: [{ file: 'mid.bib', removed: midBeta1.trim() }] }]],
      ['worker', declaredLinksFromDiff(1, { 'mid.bib': midR1 }, { 'mid.bib': midR2 })],
    ];
    for (const [label, links] of midCases) {
      const run: Run = { id: `run-mid-${label}`, taskId: midTask.id, requestKey: `run-mid-${label}`, prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 2, noteLinks: links };
      const item: TimelineItem = { id: run.id, taskId: midTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [midNote] } };
      const [res] = await taskNoteResults(midTask, [item], [run], midClient);
      assert.deepEqual(res.changes.flatMap(c => c.units), [], `reverting Beta between edited Alpha and Gamma (${label}) must not credit neighbors`);
    }

    // Pass 12 Finding 4: Deleting an original bibliography entry adjacent to a pending replacement still links cleanly.
    const origDelCases: { name: string; r1: string; r2: string; removed: string }[] = [
      { name: 'delete-before', r1: `${midAlpha0}${midGamma1}`, r2: `${midGamma1}`, removed: midAlpha0.trim() },
      { name: 'delete-after', r1: `${midAlpha1}${midGamma0}`, r2: `${midAlpha1}`, removed: midGamma0.trim() },
    ];
    for (const ac of origDelCases) {
      fs.writeFileSync(path.join(distRoot, 'adj.bib'), midR0);
      git('add', 'adj.bib'); git('commit', '-qm', `Adj ${ac.name} R0`);
      const acC0 = git('rev-parse', 'HEAD');
      fs.writeFileSync(path.join(distRoot, 'adj.bib'), ac.r1);
      git('add', 'adj.bib'); git('commit', '-qm', `Adj ${ac.name} R1`);
      const acC1 = git('rev-parse', 'HEAD');
      fs.writeFileSync(path.join(distRoot, 'adj.bib'), ac.r2);
      git('add', 'adj.bib'); git('commit', '-qm', `Adj ${ac.name} R2`);
      const acC2 = git('rev-parse', 'HEAD');
      const acR1Units = diffUnits({ changedFiles: () => ['adj.bib'], blobs: (rev: string) => ({ 'adj.bib': Buffer.from(rev === 'old' ? midR0 : ac.r1) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new');
      const acR2Units = diffUnits({ changedFiles: () => ['adj.bib'], blobs: (rev: string) => ({ 'adj.bib': Buffer.from(rev === 'old' ? midR0 : ac.r2) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new');
      const acClient = {
        url: `adj-${ac.name}`,
        get: async (route: string) => {
          if (route.includes('/rounds/1')) return { round: 1, before: acC0, after: acC1, units: acR1Units, sections: [], loose: acR1Units.map(u => ({ kind: 'change', units: [u.id] })) } as NoteRound;
          if (route.includes('/rounds/2')) return { round: 2, before: acC0, after: acC2, units: acR2Units, sections: [], loose: acR2Units.map(u => ({ kind: 'change', units: [u.id] })) } as NoteRound;
          return { decisions: Object.fromEntries(acR1Units.map(u => [u.id, 'pending'])) };
        },
      } as unknown as ReviewClient;
      const acTask = { id: `task-adj-${ac.name}`, name: `p-adj-${ac.name}`, worktree: distRoot, status: 'reviewing', review: { round: 2 } } as Task;
      const acNote: NoteSummary = { id: `n-adj-${ac.name}`, where: 'main.tex line 1', quote: 'drop entry', comment: 'Remove original entry.' };
      const variants: [string, NonNullable<Run['noteLinks']>][] = [
        ['ordinary', [{ note: 1, edits: [{ file: 'adj.bib', removed: ac.removed }] }]],
        ['worker', declaredLinksFromDiff(1, { 'adj.bib': ac.r1 }, { 'adj.bib': ac.r2 })],
      ];
      for (const [label, links] of variants) {
        const run: Run = { id: `run-adj-${ac.name}-${label}`, taskId: acTask.id, requestKey: `run-adj-${ac.name}-${label}`, prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 2, noteLinks: links };
        const item: TimelineItem = { id: run.id, taskId: acTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [acNote] } };
        const [res] = await taskNoteResults(acTask, [item], [run], acClient);
        assert.deepEqual(res.changes.flatMap(c => c.units), [acR2Units[0].id], `genuine original bib deletion (${ac.name}, ${label}) must link to merged unit`);
      }
    }

    // Pass 12 Finding 3: Generic YAML files (non-Hayagriva `metadata.yaml`) must use text diffing, not line diffing.
    const ymlR0 = 'title: A slow model provides obsolete but stable results.\n';
    const ymlR1 = 'title: A fast model provides obsolete but stable results.\n';
    const ymlR2 = 'title: A fast model provides stable results.\n';
    fs.writeFileSync(path.join(distRoot, 'metadata.yaml'), ymlR0);
    git('add', 'metadata.yaml'); git('commit', '-qm', 'YAML R0');
    const ymlC0 = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(distRoot, 'metadata.yaml'), ymlR1);
    git('add', 'metadata.yaml'); git('commit', '-qm', 'YAML R1');
    const ymlC1 = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(distRoot, 'metadata.yaml'), ymlR2);
    git('add', 'metadata.yaml'); git('commit', '-qm', 'YAML R2');
    const ymlC2 = git('rev-parse', 'HEAD');
    const ymlR0Sha = createHash('sha256').update(ymlR0, 'utf8').digest('hex');
    const ymlR1Units = diffUnits({ changedFiles: () => ['metadata.yaml'], blobs: (rev: string) => ({ 'metadata.yaml': Buffer.from(rev === 'old' ? ymlR0 : ymlR1) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new')
      .map(u => ({ ...u, old_context: { text: ymlR0, start: 0, source_hash: ymlR0Sha } }));
    const ymlR2Units = diffUnits({ changedFiles: () => ['metadata.yaml'], blobs: (rev: string) => ({ 'metadata.yaml': Buffer.from(rev === 'old' ? ymlR0 : ymlR2) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new')
      .map(u => ({ ...u, old_context: { text: ymlR0, start: 0, source_hash: ymlR0Sha } }));
    assert.equal(ymlR2Units.length, 2, 'generic YAML must produce two separate text units on the same line');
    const ymlClient = {
      url: 'generic-yaml',
      get: async (route: string) => {
        if (route.includes('/rounds/1')) return { round: 1, before: ymlC0, after: ymlC1, units: ymlR1Units, sections: [], loose: ymlR1Units.map(u => ({ kind: 'change', units: [u.id] })) } as NoteRound;
        if (route.includes('/rounds/2')) return { round: 2, before: ymlC0, after: ymlC2, units: ymlR2Units, sections: [], loose: ymlR2Units.map(u => ({ kind: 'change', units: [u.id] })) } as NoteRound;
        return { decisions: Object.fromEntries(ymlR2Units.map(u => [u.id, 'pending'])) };
      },
    } as unknown as ReviewClient;
    const ymlTask = { id: 'task-yml', name: 'p-yml', worktree: distRoot, status: 'reviewing', review: { round: 2 } } as Task;
    const ymlNote: NoteSummary = { id: 'n-yml-2', where: 'main.tex line 1', quote: 'obsolete', comment: 'Drop obsolete.' };
    const ymlCases: [string, NonNullable<Run['noteLinks']>][] = [
      ['ordinary', [{ note: 1, edits: [{ file: 'metadata.yaml', removed: 'obsolete but ' }] }]],
      ['worker', declaredLinksFromDiff(1, { 'metadata.yaml': ymlR1 }, { 'metadata.yaml': ymlR2 })],
    ];
    for (const [label, links] of ymlCases) {
      const run: Run = { id: `run-yml-${label}`, taskId: ymlTask.id, requestKey: `run-yml-${label}`, prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 2, noteLinks: links };
      const item: TimelineItem = { id: run.id, taskId: ymlTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [ymlNote] } };
      const [res] = await taskNoteResults(ymlTask, [item], [run], ymlClient);
      assert.deepEqual(res.changes.flatMap(c => c.units), [ymlR2Units[1].id], `generic YAML deletion (${label}) must match only c002, not c001`);
    }

    // Pass 12 Finding 5: Legacy `noteRounds` fragment tracking must terminate when an intermediate round drops the fragment.
    const legR0 = 'Intro.\n\nThe model is original.\n';
    const legR1 = 'Intro.\n\nThe model is revised.\n';
    const legR2 = 'Preface.\n\nThe model is original.\n';
    const legR3 = 'Preface.\n\nThe model is different.\n';
    const legR0Sha = createHash('sha256').update(legR0, 'utf8').digest('hex');
    const legR2Sha = createHash('sha256').update(legR2, 'utf8').digest('hex');
    const legR1Units = diffUnits({ changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? legR0 : legR1) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new')
      .map(u => ({ ...u, old_context: { text: legR0, start: 0, source_hash: legR0Sha } }));
    const legR2Units = diffUnits({ changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? legR0 : legR2) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new')
      .map(u => ({ ...u, old_context: { text: legR0, start: 0, source_hash: legR0Sha } }));
    const legR3Units = diffUnits({ changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? legR2 : legR3) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new')
      .map(u => ({ ...u, old_context: { text: legR2, start: 0, source_hash: legR2Sha } }));
    const legClient = {
      url: 'legacy-gap',
      get: async (route: string) => {
        if (route.includes('/rounds/1?proposedFor=3')) {
          return {
            round: 1, before: 'leg-b1', after: 'leg-a1', proposal_edits: { 'main.tex': [] },
            units: legR1Units.map(u => ({ ...u, continued_ranges: [[legR3Units[0].text_ops![0][1], legR3Units[0].text_ops![0][2]]] })),
            sections: [], loose: legR1Units.map(u => ({ kind: 'change', units: [u.id] })),
          } as NoteRound;
        }
        if (route.includes('/rounds/1')) return { round: 1, before: 'leg-b1', after: 'leg-a1', units: legR1Units, sections: [], loose: legR1Units.map(u => ({ kind: 'change', units: [u.id] })) } as NoteRound;
        if (route.includes('/rounds/2')) return { round: 2, before: 'leg-b1', after: 'leg-a2', units: legR2Units, sections: [], loose: legR2Units.map(u => ({ kind: 'change', units: [u.id] })) } as NoteRound;
        if (route.includes('/rounds/3')) return { round: 3, before: 'leg-b3', after: 'leg-a3', units: legR3Units, sections: [], loose: legR3Units.map(u => ({ kind: 'change', units: [u.id] })) } as NoteRound;
        return { decisions: { c001: 'pending' } };
      },
    } as unknown as ReviewClient;
    const legTask = { id: 'task-leg-gap', name: 'p-leg-gap', worktree: distRoot, status: 'reviewing', review: { round: 3 } } as Task;
    const legNote: NoteSummary = { id: 'n-leg-1', where: 'main.tex line 3', quote: 'original', comment: 'Revise original.' };
    const legRun: Run = { id: 'run-leg-1', taskId: legTask.id, requestKey: 'run-leg-1', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 3, noteRounds: [1] };
    const legItem: TimelineItem = { id: legRun.id, taskId: legTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [legNote] } };
    const [legRes] = await taskNoteResults(legTask, [legItem], [legRun], legClient);
    assert.equal(legRes.round, 1, 'legacy noteRounds tracking must stop on missing Round 2 fragment instead of jumping to Round 3');
    assert.deepEqual(legRes.changes.map(c => c.round), [1]);

    // Pass 12 Finding 6: Unreadable Git blobs (e.g. >8 MiB exceeding maxBuffer) must return null and fail closed,
    // never be treated as confirmed empty files (`""`).
    const hugePad = `% ${'x'.repeat(1024)}\n`.repeat(8600); // > 8.8 MiB
    const hugeBib1 = `${hugePad}${mlEntryA('Old')}\n${mlEntryB('Old')}`;
    const hugeBib2 = `${hugePad}${mlEntryB('Old')}\n${mlEntryA('Old')}`;
    fs.writeFileSync(path.join(distRoot, 'huge.bib'), hugeBib1);
    git('add', 'huge.bib'); git('commit', '-qm', 'Huge bib R1 base');
    const hugeC1Before = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(distRoot, 'huge.bib'), hugeBib2);
    git('add', 'huge.bib'); git('commit', '-qm', 'Huge bib R2 base');
    const hugeC2Before = git('rev-parse', 'HEAD');
    const hugeUnits = [{
      id: 'c001', hash: 'h-huge', file: 'huge.bib', old_start: 8604, old_end: 8604, new_start: 8604, new_end: 8604,
      old_text: '  publisher = {Old},\n', new_text: '  publisher = {New},\n',
      ops: [['replace', 8603, 8604, 8603, 8604]] as NoteRound['units'][number]['ops'],
    }];
    const hugeClient = {
      url: 'huge-bib-maxbuf',
      get: async (route: string) => {
        if (route.includes('/rounds/1')) return { round: 1, before: hugeC1Before, after: hugeC1Before, units: hugeUnits, sections: [], loose: [{ kind: 'change', units: ['c001'] }] } as NoteRound;
        if (route.includes('/rounds/2')) return { round: 2, before: hugeC2Before, after: hugeC2Before, units: hugeUnits, sections: [], loose: [{ kind: 'change', units: ['c001'] }] } as NoteRound;
        return { decisions: { c001: 'pending' } };
      },
    } as unknown as ReviewClient;
    const hugeTask = { id: 'task-huge', name: 'p-huge', worktree: distRoot, status: 'reviewing', review: { round: 2 } } as Task;
    const hugeRun: Run = { id: 'run-huge', taskId: hugeTask.id, requestKey: 'run-huge', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 1, noteLinks: [{ note: 1, edits: [{ file: 'huge.bib', text: 'publisher = {New}' }] }] };
    const hugeItem: TimelineItem = { id: hugeRun.id, taskId: hugeTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [{ id: 'n-huge', where: 'huge.bib line 8604', quote: 'Old', comment: 'Update publisher.' }] } };
    const hugeResults = await taskNoteResults(hugeTask, [hugeItem], [hugeRun], hugeClient);
    assert.equal(hugeResults[0].round, 1, 'blob exceeding maxBuffer must fail closed instead of matching as empty strings');
    assert.deepEqual(await notesForRejection(hugeTask, hugeClient, hugeResults, 2, ['c001']), []);

    // Pass 12 Finding 7: Truncated whole-file additions and deletions beyond char 6,000 must still match declarations near the end.
    const longBody = `${'Preface.\n'.repeat(800)}Unique ending here.\n`;
    assert.ok(longBody.length > 6000);
    fs.writeFileSync(path.join(distRoot, 'long-wf.tex'), longBody);
    git('add', 'long-wf.tex'); git('commit', '-qm', 'Long whole-file present');
    const longPresent = git('rev-parse', 'HEAD');
    fs.unlinkSync(path.join(distRoot, 'long-wf.tex'));
    git('add', '-A'); git('commit', '-qm', 'Long whole-file absent');
    const longAbsent = git('rev-parse', 'HEAD');
    const wfAddUnits = diffUnits({ changedFiles: () => ['long-wf.tex'], blobs: (rev: string) => ({ 'long-wf.tex': rev === 'old' ? null : Buffer.from(longBody) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new');
    const wfDelLongUnits = diffUnits({ changedFiles: () => ['long-wf.tex'], blobs: (rev: string) => ({ 'long-wf.tex': rev === 'old' ? Buffer.from(longBody) : null }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new');
    assert.equal(wfAddUnits[0].whole_file, true);
    assert.equal(wfAddUnits[0].truncated, true);
    assert.equal(wfDelLongUnits[0].whole_file, true);
    assert.equal(wfDelLongUnits[0].truncated, true);
    const wfLongAddClient = {
      url: 'wf-long-add',
      get: async (route: string) => route.includes('/rounds/1')
        ? { round: 1, before: longAbsent, after: longPresent, units: wfAddUnits, sections: [], loose: [{ kind: 'change', units: [wfAddUnits[0].id] }] } as NoteRound
        : { decisions: { [wfAddUnits[0].id]: 'pending' } },
    } as unknown as ReviewClient;
    const wfLongDelClient = {
      url: 'wf-long-del',
      get: async (route: string) => route.includes('/rounds/1')
        ? { round: 1, before: longPresent, after: longAbsent, units: wfDelLongUnits, sections: [], loose: [{ kind: 'change', units: [wfDelLongUnits[0].id] }] } as NoteRound
        : { decisions: { [wfDelLongUnits[0].id]: 'pending' } },
    } as unknown as ReviewClient;
    const wfLongTask = { id: 'task-wf-long', name: 'p-wf-long', worktree: distRoot, status: 'reviewing', review: { round: 1 } } as Task;
    const [wfAddRes] = await taskNoteResults(
      wfLongTask,
      [{ id: 'run-wf-long-add', taskId: wfLongTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [{ id: 'n-wfa', where: 'main.tex line 1', quote: 'add appendix', comment: 'Add long file.' }] } }],
      [{ id: 'run-wf-long-add', taskId: wfLongTask.id, requestKey: 'run-wf-long-add', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 1, noteLinks: [{ note: 1, edits: [{ file: 'long-wf.tex', text: 'Unique ending here.' }] }] }],
      wfLongAddClient,
    );
    assert.deepEqual(wfAddRes.changes.flatMap(c => c.units), [wfAddUnits[0].id], 'truncated whole-file addition beyond char 6000 must link');
    const [wfDelLongRes] = await taskNoteResults(
      wfLongTask,
      [{ id: 'run-wf-long-del', taskId: wfLongTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [{ id: 'n-wfd', where: 'main.tex line 1', quote: 'drop appendix', comment: 'Delete long file.' }] } }],
      [{ id: 'run-wf-long-del', taskId: wfLongTask.id, requestKey: 'run-wf-long-del', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 1, noteLinks: [{ note: 1, edits: [{ file: 'long-wf.tex', removed: 'Unique ending here.' }] }] }],
      wfLongDelClient,
    );
    assert.deepEqual(wfDelLongRes.changes.flatMap(c => c.units), [wfDelLongUnits[0].id], 'truncated whole-file deletion beyond char 6000 must link');

    // Pass 13 Finding 1: Hayagriva YAML colon keys (`smith:2020:` / `smith:2021:`) and case-sensitive keys
    // (`Alpha` / `alpha`) in both YAML and BibTeX must never transfer notes across swapped baselines.
    const swapFixtures: { name: string; file: string; entry1: (pub: string) => string; entry2: (pub: string) => string; title1: string }[] = [
      {
        name: 'hayagriva-colon',
        file: 'refs.yaml',
        entry1: (pub: string) => `smith:2020:\n  type: book\n  title: First Study\n  author: Ada\n  publisher: ${pub}\n  date: 2020\n  address: Boston\n`,
        entry2: (pub: string) => `smith:2021:\n  type: book\n  title: Second Study\n  author: Ada\n  publisher: ${pub}\n  date: 2020\n  address: Boston\n`,
        title1: 'First Study',
      },
      {
        name: 'hayagriva-case',
        file: 'case.yaml',
        entry1: (pub: string) => `Alpha:\n  type: book\n  title: Upper Study\n  author: Ada\n  publisher: ${pub}\n  date: 2020\n  address: Boston\n`,
        entry2: (pub: string) => `alpha:\n  type: book\n  title: Lower Study\n  author: Ada\n  publisher: ${pub}\n  date: 2020\n  address: Boston\n`,
        title1: 'Upper Study',
      },
      {
        name: 'bibtex-case',
        file: 'case.bib',
        entry1: (pub: string) => `@book{Alpha,\n  title = {Upper Book},\n  author = {Ada},\n  publisher = {${pub}},\n  year = {2020},\n  address = {Boston},\n}\n`,
        entry2: (pub: string) => `@book{alpha,\n  title = {Lower Book},\n  author = {Ada},\n  publisher = {${pub}},\n  year = {2020},\n  address = {Boston},\n}\n`,
        title1: 'Upper Book',
      },
    ];
    for (const fx of swapFixtures) {
      const r1B = `${fx.entry1('Old')}\n${fx.entry2('Old')}`;
      const r1A = `${fx.entry1('New')}\n${fx.entry2('Old')}`;
      const r2B = `${fx.entry2('Old')}\n${fx.entry1('Old')}`;
      const r2A = `${fx.entry2('New')}\n${fx.entry1('Old')}`;
      fs.writeFileSync(path.join(distRoot, fx.file), r1B);
      git('add', fx.file); git('commit', '-qm', `${fx.name} R1 base`);
      const c1B = git('rev-parse', 'HEAD');
      fs.writeFileSync(path.join(distRoot, fx.file), r1A);
      git('add', fx.file); git('commit', '-qm', `${fx.name} R1 after`);
      const c1A = git('rev-parse', 'HEAD');
      fs.writeFileSync(path.join(distRoot, fx.file), r2B);
      git('add', fx.file); git('commit', '-qm', `${fx.name} R2 base`);
      const c2B = git('rev-parse', 'HEAD');
      fs.writeFileSync(path.join(distRoot, fx.file), r2A);
      git('add', fx.file); git('commit', '-qm', `${fx.name} R2 after`);
      const c2A = git('rev-parse', 'HEAD');
      const u1 = diffUnits({ changedFiles: () => [fx.file], blobs: (rev: string) => ({ [fx.file]: Buffer.from(rev === 'old' ? r1B : r1A) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new')
        .map(u => ({ ...u, hash: versionHash(u, Buffer.from(r1B), Buffer.from(r1A)) }));
      const u2 = diffUnits({ changedFiles: () => [fx.file], blobs: (rev: string) => ({ [fx.file]: Buffer.from(rev === 'old' ? r2B : r2A) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new')
        .map(u => ({ ...u, hash: versionHash(u, Buffer.from(r2B), Buffer.from(r2A)) }));
      assert.ok(u1[0].hash);
      assert.equal(u1[0].hash, u2[0].hash, `${fx.name} versionHash collides`);
      const cl = {
        url: `swap-${fx.name}`,
        get: async (route: string) => {
          if (route.includes('/rounds/1')) return { round: 1, before: c1B, after: c1A, units: u1, sections: [], loose: u1.map(u => ({ kind: 'change', units: [u.id] })) } as NoteRound;
          if (route.includes('/rounds/2')) return { round: 2, before: c2B, after: c2A, units: u2, sections: [], loose: u2.map(u => ({ kind: 'change', units: [u.id] })) } as NoteRound;
          return { decisions: { [u1[0].id]: 'pending' } };
        },
      } as unknown as ReviewClient;
      const tk = { id: `task-swap-${fx.name}`, name: `p-swap-${fx.name}`, worktree: distRoot, status: 'reviewing', review: { round: 2 } } as Task;
      const rn: Run = { id: `run-swap-${fx.name}`, taskId: tk.id, requestKey: `run-swap-${fx.name}`, prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 1, noteLinks: [{ note: 1, edits: [{ file: fx.file, text: fx.title1 }] }] };
      const it: TimelineItem = { id: rn.id, taskId: tk.id, type: 'user', text: '', createdAt: 1, meta: { notes: [{ id: `n-${fx.name}`, where: `${fx.file} line 5`, quote: fx.title1, comment: 'Update publisher.' }] } };
      const res = await taskNoteResults(tk, [it], [rn], cl);
      assert.equal(res[0].round, 1, `${fx.name} swap must retain note on Round 1`);
      assert.deepEqual(await notesForRejection(tk, cl, res, 2, [u2[0].id]), []);
      await assert.rejects(() => notesForRejection(tk, cl, res, 2, [u2[0].id], res[0].key), /The review changed/);
    }

    // Pass 13 Finding 2: Reverting an inserted BibTeX entry B when neighbor C is concurrently deleted or edited
    // must never link B's declaration to C's unit.
    const seqA = '@article{a, author={A}, title={A}, year={2020}}\n';
    const seqB = '@article{b, author={B}, title={B}, year={2021}}\n';
    const seqC = '@article{c, author={C}, title={C}, year={2022}}\n';
    const seqC2 = '@article{c, author={C}, title={C}, year={2025}}\n';
    const seqD = '@article{d, author={D}, title={D}, year={2023}}\n';
    const seqR0 = `${seqA}${seqC}${seqD}`;
    const seqR1 = `${seqA}${seqB}${seqC}${seqD}`;
    for (const [mode, seqR2] of [['delete-neighbor', `${seqA}${seqD}`], ['edit-neighbor', `${seqA}${seqC2}${seqD}`]] as const) {
      fs.writeFileSync(path.join(distRoot, 'seq.bib'), seqR0);
      git('add', 'seq.bib'); git('commit', '-qm', `Seq ${mode} R0`);
      const sC0 = git('rev-parse', 'HEAD');
      fs.writeFileSync(path.join(distRoot, 'seq.bib'), seqR1);
      git('add', 'seq.bib'); git('commit', '-qm', `Seq ${mode} R1`);
      const sC1 = git('rev-parse', 'HEAD');
      fs.writeFileSync(path.join(distRoot, 'seq.bib'), seqR2);
      git('add', 'seq.bib'); git('commit', '-qm', `Seq ${mode} R2`);
      const sC2 = git('rev-parse', 'HEAD');
      const sU1 = diffUnits({ changedFiles: () => ['seq.bib'], blobs: (rev: string) => ({ 'seq.bib': Buffer.from(rev === 'old' ? seqR0 : seqR1) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new');
      const sU2 = diffUnits({ changedFiles: () => ['seq.bib'], blobs: (rev: string) => ({ 'seq.bib': Buffer.from(rev === 'old' ? seqR0 : seqR2) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new');
      const sClient = {
        url: `seq-${mode}`,
        get: async (route: string) => {
          if (route.includes('/rounds/1')) return { round: 1, before: sC0, after: sC1, units: sU1, sections: [], loose: sU1.map(u => ({ kind: 'change', units: [u.id] })) } as NoteRound;
          if (route.includes('/rounds/2')) return { round: 2, before: sC0, after: sC2, units: sU2, sections: [], loose: sU2.map(u => ({ kind: 'change', units: [u.id] })) } as NoteRound;
          return { decisions: Object.fromEntries(sU2.map(u => [u.id, 'pending'])) };
        },
      } as unknown as ReviewClient;
      const sTask = { id: `task-seq-${mode}`, name: `p-seq-${mode}`, worktree: distRoot, status: 'reviewing', review: { round: 2 } } as Task;
      const sNoteB: NoteSummary = { id: `n-seq-b-${mode}`, where: 'main.tex line 1', quote: 'drop B', comment: 'Remove B.' };
      const workerOnlyB = declaredLinksFromDiff(1, { 'seq.bib': seqR1 }, { 'seq.bib': seqR0 });
      for (const [label, links] of [['ordinary', [{ note: 1, edits: [{ file: 'seq.bib', removed: seqB.trim() }] }]], ['worker', workerOnlyB]] as [string, NonNullable<Run['noteLinks']>][]) {
        const run: Run = { id: `run-seq-${mode}-${label}`, taskId: sTask.id, requestKey: `run-seq-${mode}-${label}`, prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 2, noteLinks: links };
        const item: TimelineItem = { id: run.id, taskId: sTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [sNoteB] } };
        const [res] = await taskNoteResults(sTask, [item], [run], sClient);
        assert.deepEqual(res.changes.flatMap(c => c.units), [], `reverting B during ${mode} (${label}) must not claim neighbor C`);
      }
      if (mode === 'delete-neighbor') {
        const workerOnlyC = declaredLinksFromDiff(1, { 'seq.bib': seqR1 }, { 'seq.bib': `${seqA}${seqB}${seqD}` });
        const runC: Run = { id: 'run-seq-del-c', taskId: sTask.id, requestKey: 'run-seq-del-c', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 2, noteLinks: workerOnlyC };
        const itemC: TimelineItem = { id: runC.id, taskId: sTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [{ id: 'n-seq-c', where: 'main.tex line 1', quote: 'drop C', comment: 'Remove C.' }] } };
        const [resC] = await taskNoteResults(sTask, [itemC], [runC], sClient);
        assert.deepEqual(resC.changes.flatMap(c => c.units), [sU2[0].id], 'genuine deletion of neighbor C must still match c001');
      }
    }

    // Pass 13 Finding 3: Nested generic YAML (`config.metadata.author`) must not be misclassified as Hayagriva.
    const nestedR0 = 'config:\n  metadata:\n    author: Alice\ntitle: A slow model provides obsolete but stable results.\n';
    const nestedR1 = 'config:\n  metadata:\n    author: Alice\ntitle: A fast model provides obsolete but stable results.\n';
    const nestedR2 = 'config:\n  metadata:\n    author: Alice\ntitle: A fast model provides stable results.\n';
    const nestedOnlyDel = 'config:\n  metadata:\n    author: Alice\ntitle: A slow model provides stable results.\n';
    fs.writeFileSync(path.join(distRoot, 'nested.yaml'), nestedR0);
    git('add', 'nested.yaml'); git('commit', '-qm', 'Nested YAML R0');
    const nC0 = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(distRoot, 'nested.yaml'), nestedR1);
    git('add', 'nested.yaml'); git('commit', '-qm', 'Nested YAML R1');
    const nC1 = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(distRoot, 'nested.yaml'), nestedR2);
    git('add', 'nested.yaml'); git('commit', '-qm', 'Nested YAML R2');
    const nC2 = git('rev-parse', 'HEAD');
    const nR0Sha = createHash('sha256').update(nestedR0, 'utf8').digest('hex');
    const nU1 = diffUnits({ changedFiles: () => ['nested.yaml'], blobs: (rev: string) => ({ 'nested.yaml': Buffer.from(rev === 'old' ? nestedR0 : nestedR1) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new')
      .map(u => ({ ...u, old_context: { text: nestedR0, start: 0, source_hash: nR0Sha } }));
    const nU2 = diffUnits({ changedFiles: () => ['nested.yaml'], blobs: (rev: string) => ({ 'nested.yaml': Buffer.from(rev === 'old' ? nestedR0 : nestedR2) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new')
      .map(u => ({ ...u, old_context: { text: nestedR0, start: 0, source_hash: nR0Sha } }));
    assert.equal(nU2.length, 2);
    const nClient = {
      url: 'nested-yaml',
      get: async (route: string) => {
        if (route.includes('/rounds/1')) return { round: 1, before: nC0, after: nC1, units: nU1, sections: [], loose: nU1.map(u => ({ kind: 'change', units: [u.id] })) } as NoteRound;
        if (route.includes('/rounds/2')) return { round: 2, before: nC0, after: nC2, units: nU2, sections: [], loose: nU2.map(u => ({ kind: 'change', units: [u.id] })) } as NoteRound;
        return { decisions: Object.fromEntries(nU2.map(u => [u.id, 'pending'])) };
      },
    } as unknown as ReviewClient;
    const nTask = { id: 'task-nested-yml', name: 'p-nested-yml', worktree: distRoot, status: 'reviewing', review: { round: 2 } } as Task;
    const nNote: NoteSummary = { id: 'n-nested-2', where: 'main.tex line 1', quote: 'obsolete', comment: 'Drop obsolete.' };
    // (a) Same-baseline parallel worker deleting `obsolete but `
    const sameBaseWorker = declaredLinksFromDiff(1, { 'nested.yaml': nestedR0 }, { 'nested.yaml': nestedOnlyDel });
    const nRunSame: Run = { id: 'run-ny-same', taskId: nTask.id, requestKey: 'run-ny-same', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 2, noteLinks: sameBaseWorker };
    const [nResSame] = await taskNoteResults(nTask, [{ id: nRunSame.id, taskId: nTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [nNote] } }], [nRunSame], nClient);
    assert.deepEqual(nResSame.changes.flatMap(c => c.units), [nU2[1].id], 'same-baseline nested generic YAML deletion worker must match only c002');
    // (b) Round 2 worker after pending Round 1 replacement
    const r2Worker = declaredLinksFromDiff(1, { 'nested.yaml': nestedR1 }, { 'nested.yaml': nestedR2 });
    const nRunR2: Run = { id: 'run-ny-r2', taskId: nTask.id, requestKey: 'run-ny-r2', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 2, noteLinks: r2Worker };
    const [nResR2] = await taskNoteResults(nTask, [{ id: nRunR2.id, taskId: nTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [nNote] } }], [nRunR2], nClient);
    assert.deepEqual(nResR2.changes.flatMap(c => c.units), [nU2[1].id], 'Round 2 nested generic YAML deletion worker must match only c002');

    // Pass 13 Finding 4: Repeated deletions on the same line must not be suppressed by the unchanged-unit guard.
    const repR0 = 'The slow model is stable and the slow system is robust.\n';
    const repR1 = 'The model is stable and the slow system is robust.\n';
    const repR2 = 'The model is stable and the system is robust.\n';
    fs.writeFileSync(path.join(distRoot, 'rep-del.tex'), repR0);
    git('add', 'rep-del.tex'); git('commit', '-qm', 'Rep del R0');
    const repC0 = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(distRoot, 'rep-del.tex'), repR1);
    git('add', 'rep-del.tex'); git('commit', '-qm', 'Rep del R1');
    const repC1 = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(distRoot, 'rep-del.tex'), repR2);
    git('add', 'rep-del.tex'); git('commit', '-qm', 'Rep del R2');
    const repC2 = git('rev-parse', 'HEAD');
    const repR0Sha = createHash('sha256').update(repR0, 'utf8').digest('hex');
    const repU1 = diffUnits({ changedFiles: () => ['rep-del.tex'], blobs: (rev: string) => ({ 'rep-del.tex': Buffer.from(rev === 'old' ? repR0 : repR1) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new')
      .map(u => ({ ...u, old_context: { text: repR0, start: 0, source_hash: repR0Sha }, hash: versionHash(u, Buffer.from(repR0), Buffer.from(repR1)) }));
    const repU2 = diffUnits({ changedFiles: () => ['rep-del.tex'], blobs: (rev: string) => ({ 'rep-del.tex': Buffer.from(rev === 'old' ? repR0 : repR2) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new')
      .map(u => ({ ...u, old_context: { text: repR0, start: 0, source_hash: repR0Sha }, hash: versionHash(u, Buffer.from(repR0), Buffer.from(repR2)) }));
    assert.equal(repU2.length, 2);
    const repClient = {
      url: 'rep-del',
      get: async (route: string) => {
        if (route.includes('/rounds/1')) return { round: 1, before: repC0, after: repC1, units: repU1, sections: [], loose: repU1.map(u => ({ kind: 'change', units: [u.id] })) } as NoteRound;
        if (route.includes('/rounds/2')) return { round: 2, before: repC0, after: repC2, units: repU2, sections: [], loose: repU2.map(u => ({ kind: 'change', units: [u.id] })) } as NoteRound;
        return { decisions: Object.fromEntries(repU2.map(u => [u.id, 'pending'])) };
      },
    } as unknown as ReviewClient;
    const repTask = { id: 'task-rep-del', name: 'p-rep-del', worktree: distRoot, status: 'reviewing', review: { round: 2 } } as Task;
    const repNote: NoteSummary = { id: 'n-rep-2', where: 'main.tex line 1', quote: 'second slow', comment: 'Drop second slow.' };
    for (const [label, links] of [
      ['ordinary', [{ note: 1, edits: [{ file: 'rep-del.tex', removed: 'the slow system' }] }]],
      ['worker', declaredLinksFromDiff(1, { 'rep-del.tex': repR1 }, { 'rep-del.tex': repR2 })],
    ] as [string, NonNullable<Run['noteLinks']>][]) {
      const run: Run = { id: `run-rep-${label}`, taskId: repTask.id, requestKey: `run-rep-${label}`, prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 2, noteLinks: links };
      const [res] = await taskNoteResults(repTask, [{ id: run.id, taskId: repTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [repNote] } }], [run], repClient);
      assert.deepEqual(res.changes.flatMap(c => c.units), [repU2[1].id], `repeated same-line deletion (${label}) must link to c002`);
    }

    // Pass 13 Finding 5: Failed full-file proposed blob read (>8 MiB maxBuffer) must fail closed on declared links
    // rather than falling back to excerpt-only matching and crediting an ambiguous snippet.
    const hugeAmbAfter = `${hugePad}${mlEntryA('New')}\n${mlEntryB('New')}`;
    fs.writeFileSync(path.join(distRoot, 'huge-amb.bib'), hugeAmbAfter);
    git('add', 'huge-amb.bib'); git('commit', '-qm', 'Huge amb bib');
    const hugeAmbCommit = git('rev-parse', 'HEAD');
    const hugeAmbUnits = [{
      id: 'c001', hash: 'h-huge-amb', file: 'huge-amb.bib', old_start: 8612, old_end: 8612, new_start: 8612, new_end: 8612,
      old_text: '  publisher = {Old},\n', new_text: '  publisher = {New},\n',
      ops: [['replace', 8611, 8612, 8611, 8612]] as NoteRound['units'][number]['ops'],
    }];
    const hugeAmbClient = {
      url: 'huge-amb-client',
      get: async (route: string) => route.includes('/rounds/1')
        ? { round: 1, before: hugeAmbCommit, after: hugeAmbCommit, units: hugeAmbUnits, sections: [], loose: [{ kind: 'change', units: ['c001'] }] } as NoteRound
        : { decisions: { c001: 'pending' } },
    } as unknown as ReviewClient;
    const hugeAmbTask = { id: 'task-huge-amb', name: 'p-huge-amb', worktree: distRoot, status: 'reviewing', review: { round: 1 } } as Task;
    const hugeAmbRun: Run = { id: 'run-huge-amb', taskId: hugeAmbTask.id, requestKey: 'run-huge-amb', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 1, noteLinks: [{ note: 1, edits: [{ file: 'huge-amb.bib', text: 'publisher = {New}' }] }] };
    const [hugeAmbRes] = await taskNoteResults(hugeAmbTask, [{ id: hugeAmbRun.id, taskId: hugeAmbTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [{ id: 'n-ha', where: 'main.tex line 1', quote: 'update pub', comment: 'Update pub.' }] } }], [hugeAmbRun], hugeAmbClient);
    assert.deepEqual(hugeAmbRes.changes.flatMap(c => c.units), [], 'failed full-file proposed read must fail closed on declared links');

    // Pass 13 Finding 6: Modified truncated single-line entry whose displayed excerpts are identical must still link.
    const longTitle = 'A'.repeat(6100);
    const truncBib0 = `@article{longkey, title={${longTitle}}, year={2024}}\n`;
    const truncBib1 = `@article{longkey, title={${longTitle}}, year={2025}}\n`;
    fs.writeFileSync(path.join(distRoot, 'trunc.bib'), truncBib0);
    git('add', 'trunc.bib'); git('commit', '-qm', 'Trunc bib R0');
    const truncC0 = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(distRoot, 'trunc.bib'), truncBib1);
    git('add', 'trunc.bib'); git('commit', '-qm', 'Trunc bib R1');
    const truncC1 = git('rev-parse', 'HEAD');
    const truncUnits = diffUnits({ changedFiles: () => ['trunc.bib'], blobs: (rev: string) => ({ 'trunc.bib': Buffer.from(rev === 'old' ? truncBib0 : truncBib1) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new');
    assert.equal(truncUnits.length, 1);
    assert.equal(truncUnits[0].truncated, true);
    assert.equal(truncUnits[0].old_text, truncUnits[0].new_text, 'truncated displayed excerpts are identical');
    const truncClient = {
      url: 'trunc-bib',
      get: async (route: string) => route.includes('/rounds/1')
        ? { round: 1, before: truncC0, after: truncC1, units: truncUnits, sections: [], loose: [{ kind: 'change', units: [truncUnits[0].id] }] } as NoteRound
        : { decisions: { [truncUnits[0].id]: 'pending' } },
    } as unknown as ReviewClient;
    const truncTask = { id: 'task-trunc-bib', name: 'p-trunc-bib', worktree: distRoot, status: 'reviewing', review: { round: 1 } } as Task;
    const truncRun: Run = { id: 'run-trunc-bib', taskId: truncTask.id, requestKey: 'run-trunc-bib', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 1, noteLinks: [{ note: 1, edits: [{ file: 'trunc.bib', text: 'year={2025}' }] }] };
    const [truncRes] = await taskNoteResults(truncTask, [{ id: truncRun.id, taskId: truncTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [{ id: 'n-trunc', where: 'main.tex line 1', quote: 'fix year', comment: 'Update year.' }] } }], [truncRun], truncClient);
    assert.deepEqual(truncRes.changes.flatMap(c => c.units), [truncUnits[0].id], 'modified truncated unit with identical displayed excerpts must link via full-file span');

    // Pass 14 Finding 1: Reverting an inserted phrase must not claim a neighboring baseline replacement or deletion,
    // while trimming part of a continuing Round 1 insertion still links to the continuing insertion unit.
    const insR0 = 'We have red apples today.\n';
    const insR1 = 'We have red juicy apples today.\n';
    for (const [mode, insR2] of [['replace-neighbor', 'We have red oranges today.\n'], ['delete-neighbor', 'We have red today.\n']] as const) {
      fs.writeFileSync(path.join(distRoot, 'ins.tex'), insR0);
      git('add', 'ins.tex'); git('commit', '-qm', `Ins ${mode} R0`);
      const iC0 = git('rev-parse', 'HEAD');
      fs.writeFileSync(path.join(distRoot, 'ins.tex'), insR1);
      git('add', 'ins.tex'); git('commit', '-qm', `Ins ${mode} R1`);
      const iC1 = git('rev-parse', 'HEAD');
      fs.writeFileSync(path.join(distRoot, 'ins.tex'), insR2);
      git('add', 'ins.tex'); git('commit', '-qm', `Ins ${mode} R2`);
      const iC2 = git('rev-parse', 'HEAD');
      const iR0Sha = createHash('sha256').update(insR0, 'utf8').digest('hex');
      const iU1 = diffUnits({ changedFiles: () => ['ins.tex'], blobs: (rev: string) => ({ 'ins.tex': Buffer.from(rev === 'old' ? insR0 : insR1) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new')
        .map(u => ({ ...u, old_context: { text: insR0, start: 0, source_hash: iR0Sha }, hash: versionHash(u, Buffer.from(insR0), Buffer.from(insR1)) }));
      const iU2 = diffUnits({ changedFiles: () => ['ins.tex'], blobs: (rev: string) => ({ 'ins.tex': Buffer.from(rev === 'old' ? insR0 : insR2) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new')
        .map(u => ({ ...u, old_context: { text: insR0, start: 0, source_hash: iR0Sha }, hash: versionHash(u, Buffer.from(insR0), Buffer.from(insR2)) }));
      const iClient = {
        url: `ins-${mode}`,
        get: async (route: string) => {
          if (route.includes('/rounds/1')) return { round: 1, before: iC0, after: iC1, units: iU1, sections: [], loose: iU1.map(u => ({ kind: 'change', units: [u.id] })) } as NoteRound;
          if (route.includes('/rounds/2')) return { round: 2, before: iC0, after: iC2, units: iU2, sections: [], loose: iU2.map(u => ({ kind: 'change', units: [u.id] })) } as NoteRound;
          return { decisions: Object.fromEntries(iU2.map(u => [u.id, 'pending'])) };
        },
      } as unknown as ReviewClient;
      const iTask = { id: `task-ins-${mode}`, name: `p-ins-${mode}`, worktree: distRoot, status: 'reviewing', review: { round: 2 } } as Task;
      const iNote: NoteSummary = { id: `n-ins-${mode}`, where: 'main.tex line 1', quote: 'drop juicy', comment: 'Remove juicy.' };
      const workerOnlyJuicy = declaredLinksFromDiff(1, { 'ins.tex': insR1 }, { 'ins.tex': insR0 });
      for (const [label, links] of [['ordinary', [{ note: 1, edits: [{ file: 'ins.tex', removed: 'juicy' }] }]], ['worker', workerOnlyJuicy]] as [string, NonNullable<Run['noteLinks']>][]) {
        const run: Run = { id: `run-ins-${mode}-${label}`, taskId: iTask.id, requestKey: `run-ins-${mode}-${label}`, prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 2, noteLinks: links };
        const res = await taskNoteResults(iTask, [{ id: run.id, taskId: iTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [iNote] } }], [run], iClient);
        assert.deepEqual(res[0].changes.flatMap(c => c.units), [], `reverting inserted juicy during ${mode} (${label}) must not claim neighbor`);
        assert.deepEqual(await notesForRejection(iTask, iClient, res, 2, [iU2[0].id]), []);
      }
    }

    // Pass 14 Finding 2: Fuzzy matching must preserve case-sensitive and punctuation-distinct bibliography keys.
    const fzBib0 = '@book{alpha, title={Study}, year={2020}}\n\n@book{Alpha, title={Study}, year={2020}}\n';
    const fzBib1 = '@book{alpha, title={Study}, year={2025}}\n\n@book{Alpha, title={Study}, year={2020}}\n';
    const fzBibUnits = diffUnits({ changedFiles: () => ['fz.bib'], blobs: (rev: string) => ({ 'fz.bib': Buffer.from(rev === 'old' ? fzBib0 : fzBib1) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new');
    const fzBibRound: NoteRound = { round: 1, units: fzBibUnits, sections: [], loose: [{ kind: 'change', units: [fzBibUnits[0].id] }] };
    const fzWorker = declaredLinksFromDiff(1, { 'fz.bib': fzBib0 }, { 'fz.bib': '@book{alpha, title={Study}, year={2020}}\n\n@book{Alpha, title={Study}, year={2025}}\n' })[0].edits;
    assert.deepEqual([...matchDeclaredEdits([{ file: 'fz.bib', text: '@book{Alpha, title={Study}, year={2025}}' }], fzBibRound, new Map([['fz.bib', fzBib1]]))], [], 'fuzzy bib matching must not conflate Alpha with alpha (ordinary)');
    assert.deepEqual([...matchDeclaredEdits(fzWorker, fzBibRound, new Map([['fz.bib', fzBib1]]))], [], 'fuzzy bib matching must not conflate Alpha with alpha (worker)');
    const fzYml0 = 'smith2020:\n  type: book\n  title: Study\n  date: 2020\n\nsmith:2020:\n  type: book\n  title: Study\n  date: 2020\n';
    const fzYml1 = 'smith2020:\n  type: book\n  title: Study\n  date: 2025\n\nsmith:2020:\n  type: book\n  title: Study\n  date: 2020\n';
    const fzYmlUnits = diffUnits({ changedFiles: () => ['fz.yaml'], blobs: (rev: string) => ({ 'fz.yaml': Buffer.from(rev === 'old' ? fzYml0 : fzYml1) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new');
    const fzYmlRound: NoteRound = { round: 1, units: fzYmlUnits, sections: [], loose: [{ kind: 'change', units: [fzYmlUnits[0].id] }] };
    assert.deepEqual([...matchDeclaredEdits([{ file: 'fz.yaml', text: 'smith:2020:\n  type: book\n  title: Study\n  date: 2025' }], fzYmlRound, new Map([['fz.yaml', fzYml1]]))], [], 'fuzzy Hayagriva matching must not conflate smith:2020 with smith2020');

    // Pass 14 Finding 3: Whole-file bibliography deletion must enforce entry ownership so removing R1-added B
    // never claims the whole-file deletion of baseline entry A.
    const wfBibR0 = `${seqA}`;
    const wfBibR1 = `${seqA}${seqB}`;
    fs.writeFileSync(path.join(distRoot, 'wf-own.bib'), wfBibR0);
    git('add', 'wf-own.bib'); git('commit', '-qm', 'WF own bib R0');
    const wfbC0 = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(distRoot, 'wf-own.bib'), wfBibR1);
    git('add', 'wf-own.bib'); git('commit', '-qm', 'WF own bib R1');
    const wfbC1 = git('rev-parse', 'HEAD');
    fs.unlinkSync(path.join(distRoot, 'wf-own.bib'));
    git('add', '-A'); git('commit', '-qm', 'WF own bib R2 deleted');
    const wfbC2 = git('rev-parse', 'HEAD');
    const wfbU1 = diffUnits({ changedFiles: () => ['wf-own.bib'], blobs: (rev: string) => ({ 'wf-own.bib': Buffer.from(rev === 'old' ? wfBibR0 : wfBibR1) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new');
    const wfbU2 = diffUnits({ changedFiles: () => ['wf-own.bib'], blobs: (rev: string) => ({ 'wf-own.bib': rev === 'old' ? Buffer.from(wfBibR0) : null }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new');
    assert.equal(wfbU2[0].whole_file, true);
    const wfbClient = {
      url: 'wf-bib-own',
      get: async (route: string) => {
        if (route.includes('/rounds/1')) return { round: 1, before: wfbC0, after: wfbC1, units: wfbU1, sections: [], loose: [{ kind: 'change', units: [wfbU1[0].id] }] } as NoteRound;
        if (route.includes('/rounds/2')) return { round: 2, before: wfbC0, after: wfbC2, units: wfbU2, sections: [], loose: [{ kind: 'change', units: [wfbU2[0].id] }] } as NoteRound;
        return { decisions: { [wfbU2[0].id]: 'pending' } };
      },
    } as unknown as ReviewClient;
    const wfbTask = { id: 'task-wfb', name: 'p-wfb', worktree: distRoot, status: 'reviewing', review: { round: 2 } } as Task;
    const wfbWorkerB = declaredLinksFromDiff(1, { 'wf-own.bib': wfBibR1 }, { 'wf-own.bib': wfBibR0 });
    for (const [label, links] of [['ordinary', [{ note: 1, edits: [{ file: 'wf-own.bib', removed: seqB.trim() }] }]], ['worker', wfbWorkerB]] as [string, NonNullable<Run['noteLinks']>][]) {
      const run: Run = { id: `run-wfb-b-${label}`, taskId: wfbTask.id, requestKey: `run-wfb-b-${label}`, prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 2, noteLinks: links };
      const res = await taskNoteResults(wfbTask, [{ id: run.id, taskId: wfbTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [{ id: `n-wfb-b-${label}`, where: 'main.tex line 1', quote: 'drop B', comment: 'Drop B.' }] } }], [run], wfbClient);
      assert.deepEqual(res[0].changes.flatMap(c => c.units), [], `whole-file bib deletion must not link R1-added B (${label}) to baseline A`);
      assert.deepEqual(await notesForRejection(wfbTask, wfbClient, res, 2, [wfbU2[0].id]), []);
    }
    const wfbRunA: Run = { id: 'run-wfb-a', taskId: wfbTask.id, requestKey: 'run-wfb-a', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 2, noteLinks: [{ note: 1, edits: [{ file: 'wf-own.bib', removed: seqA.trim() }] }] };
    const [wfbResA] = await taskNoteResults(wfbTask, [{ id: wfbRunA.id, taskId: wfbTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [{ id: 'n-wfb-a', where: 'main.tex line 1', quote: 'drop A', comment: 'Drop A.' }] } }], [wfbRunA], wfbClient);
    assert.deepEqual(wfbResA.changes.flatMap(c => c.units), [wfbU2[0].id], 'whole-file bib deletion still links baseline A');

    // Pass 14 Finding 4: Deleting a bibliography field modified in Round 1 (BibTeX year or Hayagriva date) must keep its link.
    const modFieldCases: { name: string; file: string; r0: string; r1: string; r2: string; removed: string }[] = [
      {
        name: 'bibtex-year',
        file: 'modfield.bib',
        r0: '@article{a,\n  title = {Study},\n  year = {2020},\n}\n',
        r1: '@article{a,\n  title = {Study},\n  year = {2021},\n}\n',
        r2: '@article{a,\n  title = {Study},\n}\n',
        removed: 'year = {2021},',
      },
      {
        name: 'hayagriva-date',
        file: 'modfield.yaml',
        r0: 'a:\n  type: article\n  title: Study\n  date: 2020\n',
        r1: 'a:\n  type: article\n  title: Study\n  date: 2021\n',
        r2: 'a:\n  type: article\n  title: Study\n',
        removed: 'date: 2021',
      },
    ];
    for (const mf of modFieldCases) {
      fs.writeFileSync(path.join(distRoot, mf.file), mf.r0);
      git('add', mf.file); git('commit', '-qm', `MF ${mf.name} R0`);
      const mfC0 = git('rev-parse', 'HEAD');
      fs.writeFileSync(path.join(distRoot, mf.file), mf.r1);
      git('add', mf.file); git('commit', '-qm', `MF ${mf.name} R1`);
      const mfC1 = git('rev-parse', 'HEAD');
      fs.writeFileSync(path.join(distRoot, mf.file), mf.r2);
      git('add', mf.file); git('commit', '-qm', `MF ${mf.name} R2`);
      const mfC2 = git('rev-parse', 'HEAD');
      const mfU1 = diffUnits({ changedFiles: () => [mf.file], blobs: (rev: string) => ({ [mf.file]: Buffer.from(rev === 'old' ? mf.r0 : mf.r1) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new');
      const mfU2 = diffUnits({ changedFiles: () => [mf.file], blobs: (rev: string) => ({ [mf.file]: Buffer.from(rev === 'old' ? mf.r0 : mf.r2) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new');
      const mfClient = {
        url: `mf-${mf.name}`,
        get: async (route: string) => {
          if (route.includes('/rounds/1')) return { round: 1, before: mfC0, after: mfC1, units: mfU1, sections: [], loose: [{ kind: 'change', units: [mfU1[0].id] }] } as NoteRound;
          if (route.includes('/rounds/2')) return { round: 2, before: mfC0, after: mfC2, units: mfU2, sections: [], loose: [{ kind: 'change', units: [mfU2[0].id] }] } as NoteRound;
          return { decisions: { [mfU2[0].id]: 'pending' } };
        },
      } as unknown as ReviewClient;
      const mfTask = { id: `task-mf-${mf.name}`, name: `p-mf-${mf.name}`, worktree: distRoot, status: 'reviewing', review: { round: 2 } } as Task;
      const mfWorker = declaredLinksFromDiff(1, { [mf.file]: mf.r1 }, { [mf.file]: mf.r2 });
      for (const [label, links] of [['ordinary', [{ note: 1, edits: [{ file: mf.file, removed: mf.removed }] }]], ['worker', mfWorker]] as [string, NonNullable<Run['noteLinks']>][]) {
        const run: Run = { id: `run-mf-${mf.name}-${label}`, taskId: mfTask.id, requestKey: `run-mf-${mf.name}-${label}`, prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 2, noteLinks: links };
        const [res] = await taskNoteResults(mfTask, [{ id: run.id, taskId: mfTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [{ id: `n-mf-${mf.name}-${label}`, where: 'main.tex line 1', quote: 'drop date', comment: 'Drop date.' }] } }], [run], mfClient);
        assert.deepEqual(res.changes.flatMap(c => c.units), [mfU2[0].id], `deleting R1-modified ${mf.name} (${label}) must keep its link`);
      }
    }

    // Pass 14 Finding 5: Worker oldRange fallback must respect unreadable files and restrict evidence to textSpan/removedSpan.
    const fbBase = 'The dog is calm.\n';
    const fbActual = 'The calm is calm.\n';
    const fbWorkerOut = 'The fast dog is calm.\n';
    const fbBaseSha = createHash('sha256').update(fbBase, 'utf8').digest('hex');
    const fbUnits = diffUnits({ changedFiles: () => ['fb.tex'], blobs: (rev: string) => ({ 'fb.tex': Buffer.from(rev === 'old' ? fbBase : fbActual) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new')
      .map(u => ({ ...u, old_context: { text: fbBase, start: 0, source_hash: fbBaseSha } }));
    const fbRound: NoteRound = { round: 1, units: fbUnits, sections: [], loose: [{ kind: 'change', units: [fbUnits[0].id] }] };
    const fbWorkerEdits = declaredLinksFromDiff(1, { 'fb.tex': fbBase }, { 'fb.tex': fbWorkerOut })[0].edits;
    assert.deepEqual(
      [...matchDeclaredEdits(fbWorkerEdits, fbRound, undefined, { unreadableProposedFiles: new Set(['fb.tex']), unreadableBaselineFiles: new Set(['fb.tex']) })],
      [],
      'worker fallback must fail closed when proposed/baseline files are unreadable',
    );
    assert.deepEqual(
      [...matchDeclaredEdits(fbWorkerEdits, fbRound, new Map([['fb.tex', fbActual]]), { baselineFiles: new Map([['fb.tex', fbBase]]) })],
      [],
      'worker fallback must not match unrelated unit text from unchanged context outside textSpan',
    );

    // Pass 14 Finding 7 + Pass 15 Finding 5: Bibliography deletion matching caches parsed entry spans so 1,000 separate units stay fast.
    const manyEntries = (year: number, extra?: string) => {
      const list = Array.from({ length: 1000 }, (_, i) => `@article{e${i}, author={Author ${i}}, title={Title ${i}}, year={${year}}}`);
      if (extra) list.splice(500, 0, extra);
      return `${list.join('\n\n')}\n`;
    };
    const manyR0 = manyEntries(2020);
    const extraBib = '@article{extra500, author={Extra}, title={Extra}, year={2021}}';
    const manyR1 = manyEntries(2025, extraBib);
    const manyR2 = manyEntries(2025);
    const manyUnits = diffUnits({ changedFiles: () => ['many.bib'], blobs: (rev: string) => ({ 'many.bib': Buffer.from(rev === 'old' ? manyR0 : manyR2) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new');
    assert.equal(manyUnits.length, 1000, 'blank-line-separated bibliography fixture must produce 1000 distinct review units');
    const manyRound: NoteRound = { round: 2, units: manyUnits, sections: [], loose: manyUnits.map(u => ({ kind: 'change', units: [u.id] })) };
    const t0 = performance.now();
    const manyMatched = matchDeclaredEdits(
      [{ file: 'many.bib', removed: extraBib }],
      manyRound,
      new Map([['many.bib', manyR2]]),
      { baselineFiles: new Map([['many.bib', manyR0]]), turnInputFiles: new Map([['many.bib', manyR1]]), shiftedInputFiles: new Set(['many.bib']) },
    );
    const elapsedMs = performance.now() - t0;
    assert.deepEqual([...manyMatched], [], 'reverted extra500 among 1000 changed units must not match');
    assert.ok(elapsedMs < 500, `1000-unit bib deletion matching should stay fast without re-parsing baseline (took ${Math.round(elapsedMs)}ms)`);

    // Pass 15 Finding 1: Shifted bibliography deletions must preserve case-sensitive and punctuation-distinct keys
    // during normalized turn-input lookup (`alpha` vs `Alpha`, `smith:2020` vs `smith2020`).
    const shBibLow = '@book{alpha, title={Study}, year={2020}}\n';
    const shBibB = '@book{b, title={B}, year={2020}}\n';
    const shBibUp = '@book{Alpha, title={Study}, year={2020}}\n';
    const shBibC = '@book{c, title={C}, year={2020}}\n';
    const shBibR0 = `${shBibLow}\n${shBibB}\n${shBibUp}\n${shBibC}`;
    const shBibR1 = `${shBibB}\n${shBibUp}\n${shBibC}`;
    const shBibR2 = `${shBibB}\n${shBibC}`;
    const shBibU2 = diffUnits({ changedFiles: () => ['sh-case.bib'], blobs: (rev: string) => ({ 'sh-case.bib': Buffer.from(rev === 'old' ? shBibR0 : shBibR2) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new');
    assert.equal(shBibU2.length, 2);
    const shBibRound: NoteRound = { round: 2, units: shBibU2, sections: [], loose: shBibU2.map(u => ({ kind: 'change', units: [u.id] })) };
    assert.deepEqual(
      [...matchDeclaredEdits([{ file: 'sh-case.bib', removed: shBibLow.trim() }], shBibRound, new Map([['sh-case.bib', shBibR2]]), {
        baselineFiles: new Map([['sh-case.bib', shBibR0]]),
        turnInputFiles: new Map([['sh-case.bib', shBibR1]]),
        shiftedInputFiles: new Set(['sh-case.bib']),
      })],
      [],
      'stale lowercase alpha declaration must not match uppercase Alpha deletion in shifted turn input',
    );
    const shYmlColon = 'smith:2020:\n  type: book\n  title: Study\n  date: 2020\n';
    const shYmlMid = 'other:\n  type: book\n  title: Mid\n  date: 2020\n';
    const shYmlPlain = 'smith2020:\n  type: book\n  title: Study\n  date: 2020\n';
    const shYmlR0 = `${shYmlColon}\n${shYmlMid}\n${shYmlPlain}`;
    const shYmlR1 = `${shYmlMid}\n${shYmlPlain}`;
    const shYmlR2 = `${shYmlMid}`;
    const shYmlU2 = diffUnits({ changedFiles: () => ['sh-case.yaml'], blobs: (rev: string) => ({ 'sh-case.yaml': Buffer.from(rev === 'old' ? shYmlR0 : shYmlR2) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new');
    assert.equal(shYmlU2.length, 2);
    const shYmlRound: NoteRound = { round: 2, units: shYmlU2, sections: [], loose: shYmlU2.map(u => ({ kind: 'change', units: [u.id] })) };
    assert.deepEqual(
      [...matchDeclaredEdits([{ file: 'sh-case.yaml', removed: shYmlColon.trim() }], shYmlRound, new Map([['sh-case.yaml', shYmlR2]]), {
        baselineFiles: new Map([['sh-case.yaml', shYmlR0]]),
        turnInputFiles: new Map([['sh-case.yaml', shYmlR1]]),
        shiftedInputFiles: new Set(['sh-case.yaml']),
      })],
      [],
      'stale smith:2020 declaration must not match smith2020 deletion in shifted turn input',
    );

    // Pass 15 Finding 2: Reverting an inserted bibliography field (equal-line-count multiline replacement OR same-line BibTeX)
    // must not claim unrelated pending changes in the same entry.
    const revFieldCases: { name: string; r0: string; r1: string; r2: string; removed: string }[] = [
      {
        name: 'multiline-equal-lines',
        r0: '@article{a,\n  title = {Study},\n  year = {2020},\n  month = {jan},\n}\n',
        r1: '@article{a,\n  title = {Study},\n  year = {2021},\n  doi = {fake},\n}\n',
        r2: '@article{a,\n  title = {Study},\n  year = {2021},\n}\n',
        removed: 'doi = {fake},',
      },
      {
        name: 'singleline-shared',
        r0: '@article{a, title={Study}, year={2020}}\n',
        r1: '@article{a, title={Study}, year={2021}, doi={fake}}\n',
        r2: '@article{a, title={Study}, year={2021}}\n',
        removed: 'doi={fake}',
      },
    ];
    for (const rf of revFieldCases) {
      const rfU2 = diffUnits({ changedFiles: () => ['rf.bib'], blobs: (rev: string) => ({ 'rf.bib': Buffer.from(rev === 'old' ? rf.r0 : rf.r2) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new');
      const rfRound: NoteRound = { round: 2, units: rfU2, sections: [], loose: [{ kind: 'change', units: [rfU2[0].id] }] };
      const rfWorker = declaredLinksFromDiff(1, { 'rf.bib': rf.r1 }, { 'rf.bib': rf.r2 })[0].edits;
      for (const [label, edits] of [['ordinary', [{ file: 'rf.bib', removed: rf.removed }]], ['worker', rfWorker]] as [string, DeclaredNoteLinkEdit[]][]) {
        assert.deepEqual(
          [...matchDeclaredEdits(edits, rfRound, new Map([['rf.bib', rf.r2]]), {
            baselineFiles: new Map([['rf.bib', rf.r0]]),
            turnInputFiles: new Map([['rf.bib', rf.r1]]),
            shiftedInputFiles: new Set(['rf.bib']),
          })],
          [],
          `reverting inserted doi (${rf.name}, ${label}) must not claim unrelated pending year/month change`,
        );
      }
    }

    // Pass 15 Finding 3: Unreadable baseline blob must fail closed during shifted-input removal projection.
    const unbR0 = 'We have red apples today.\n';
    const unbR1 = 'We have red juicy apples today.\n';
    const unbR2 = 'We have red oranges today.\n';
    const unbU2 = diffUnits({ changedFiles: () => ['unb.tex'], blobs: (rev: string) => ({ 'unb.tex': Buffer.from(rev === 'old' ? unbR0 : unbR2) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new');
    const unbRound: NoteRound = { round: 2, units: unbU2, sections: [], loose: [{ kind: 'change', units: [unbU2[0].id] }] };
    const unbWorker = declaredLinksFromDiff(1, { 'unb.tex': unbR1 }, { 'unb.tex': unbR0 })[0].edits;
    for (const [label, edits] of [['ordinary', [{ file: 'unb.tex', removed: 'juicy' }]], ['worker', unbWorker]] as [string, DeclaredNoteLinkEdit[]][]) {
      assert.deepEqual(
        [...matchDeclaredEdits(edits, unbRound, new Map([['unb.tex', unbR2]]), {
          turnInputFiles: new Map([['unb.tex', unbR1]]),
          shiftedInputFiles: new Set(['unb.tex']),
          unreadableBaselineFiles: new Set(['unb.tex']),
        })],
        [],
        `unreadable baseline must fail closed during shifted removal projection (${label})`,
      );
    }

    // Pass 15 Finding 4: Trimming a field from a continuing Round 1 bibliography insertion must keep its link.
    const contBibR0 = '@article{orig,\n  title = {Original},\n  year = {2019},\n}\n';
    const contBibR1 = `${contBibR0}\n@article{added,\n  title = {Added Study},\n  year = {2021},\n}\n`;
    const contBibR2 = `${contBibR0}\n@article{added,\n  title = {Added Study},\n}\n`;
    const contBibU2 = diffUnits({ changedFiles: () => ['cont.bib'], blobs: (rev: string) => ({ 'cont.bib': Buffer.from(rev === 'old' ? contBibR0 : contBibR2) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new');
    const contBibRound: NoteRound = { round: 2, units: contBibU2, sections: [], loose: [{ kind: 'change', units: [contBibU2[0].id] }] };
    const contBibWorker = declaredLinksFromDiff(1, { 'cont.bib': contBibR1 }, { 'cont.bib': contBibR2 })[0].edits;
    for (const [label, edits] of [['ordinary', [{ file: 'cont.bib', removed: 'year = {2021},' }]], ['worker', contBibWorker]] as [string, DeclaredNoteLinkEdit[]][]) {
      assert.deepEqual(
        [...matchDeclaredEdits(edits, contBibRound, new Map([['cont.bib', contBibR2]]), {
          baselineFiles: new Map([['cont.bib', contBibR0]]),
          turnInputFiles: new Map([['cont.bib', contBibR1]]),
          shiftedInputFiles: new Set(['cont.bib']),
        })],
        [contBibU2[0].id],
        `trimming year from continuing R1 bibliography insertion (${label}) must keep its link`,
      );
    }

    // Pass 16 Finding 1: Value-only bibliography deletion (`10.1234/fake`) must not claim unrelated pending changes
    // in either single-line or multiline BibTeX entries.
    const valDelCases: { name: string; r0: string; r1: string; r2: string }[] = [
      {
        name: 'singleline',
        r0: '@article{a, title={Study}, year={2020}}\n',
        r1: '@article{a, title={Study}, year={2021}, doi={10.1234/fake}}\n',
        r2: '@article{a, title={Study}, year={2021}}\n',
      },
      {
        name: 'multiline',
        r0: '@article{a,\n  title = {Study},\n  year = {2020},\n}\n',
        r1: '@article{a,\n  title = {Study},\n  year = {2021},\n  doi = {10.1234/fake},\n}\n',
        r2: '@article{a,\n  title = {Study},\n  year = {2021},\n}\n',
      },
    ];
    for (const vc of valDelCases) {
      const vcU2 = diffUnits({ changedFiles: () => ['val.bib'], blobs: (rev: string) => ({ 'val.bib': Buffer.from(rev === 'old' ? vc.r0 : vc.r2) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new');
      const vcRound: NoteRound = { round: 2, units: vcU2, sections: [], loose: [{ kind: 'change', units: [vcU2[0].id] }] };
      assert.deepEqual(
        [...matchDeclaredEdits([{ file: 'val.bib', removed: '10.1234/fake' }], vcRound, new Map([['val.bib', vc.r2]]), {
          baselineFiles: new Map([['val.bib', vc.r0]]),
          turnInputFiles: new Map([['val.bib', vc.r1]]),
          shiftedInputFiles: new Set(['val.bib']),
        })],
        [],
        `value-only removal of inserted DOI (${vc.name}) must not claim surviving year change`,
      );
    }

    // Pass 16 Finding 2: Restoring a modified field on a single-line BibTeX entry must not claim another pending field.
    const restBibR0 = '@article{a, title={Study}, year={2020}}\n';
    const restBibR1 = '@article{a, title={Other}, year={2021}}\n';
    const restBibR2 = '@article{a, title={Other}, year={2020}}\n';
    const restBibU2 = diffUnits({ changedFiles: () => ['rest.bib'], blobs: (rev: string) => ({ 'rest.bib': Buffer.from(rev === 'old' ? restBibR0 : restBibR2) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new');
    const restBibRound: NoteRound = { round: 2, units: restBibU2, sections: [], loose: [{ kind: 'change', units: [restBibU2[0].id] }] };
    const restBibWorker = declaredLinksFromDiff(1, { 'rest.bib': restBibR1 }, { 'rest.bib': restBibR2 })[0].edits;
    for (const [label, edits] of [['ordinary', [{ file: 'rest.bib', text: 'year={2020}' }]], ['worker', restBibWorker]] as [string, DeclaredNoteLinkEdit[]][]) {
      assert.deepEqual(
        [...matchDeclaredEdits(edits, restBibRound, new Map([['rest.bib', restBibR2]]), {
          baselineFiles: new Map([['rest.bib', restBibR0]]),
          turnInputFiles: new Map([['rest.bib', restBibR1]]),
          shiftedInputFiles: new Set(['rest.bib']),
        })],
        [],
        `restoring year on single-line BibTeX (${label}) must not claim surviving title change`,
      );
    }

    // Pass 16 Finding 3: Hayagriva semantic field continuity handles flow-map removals (rejecting inserted DOI)
    // and container fields like `serial-number` and `parent` (retaining genuine deleted baseline fields).
    const hFlowR0 = 'a: {type: article, title: Study, date: 2020}\n';
    const hFlowR1 = 'a: {type: article, title: Study, date: 2021, doi: 10.1234/fake}\n';
    const hFlowR2 = 'a: {type: article, title: Study, date: 2021}\n';
    const hFlowU2 = diffUnits({ changedFiles: () => ['hflow.yaml'], blobs: (rev: string) => ({ 'hflow.yaml': Buffer.from(rev === 'old' ? hFlowR0 : hFlowR2) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new');
    const hFlowRound: NoteRound = { round: 2, units: hFlowU2, sections: [], loose: [{ kind: 'change', units: [hFlowU2[0].id] }] };
    const hFlowWorker = declaredLinksFromDiff(1, { 'hflow.yaml': hFlowR1 }, { 'hflow.yaml': hFlowR2 })[0].edits;
    for (const [label, edits] of [['ordinary', [{ file: 'hflow.yaml', removed: '10.1234/fake' }]], ['worker', hFlowWorker]] as [string, DeclaredNoteLinkEdit[]][]) {
      assert.deepEqual(
        [...matchDeclaredEdits(edits, hFlowRound, new Map([['hflow.yaml', hFlowR2]]), {
          baselineFiles: new Map([['hflow.yaml', hFlowR0]]),
          turnInputFiles: new Map([['hflow.yaml', hFlowR1]]),
          shiftedInputFiles: new Set(['hflow.yaml']),
        })],
        [],
        `Hayagriva flow-map inserted DOI removal (${label}) must not claim surviving date change`,
      );
    }
    const hContainerCases: { name: string; r0: string; r1: string; r2: string; removed: string }[] = [
      {
        name: 'serial-number',
        r0: 'a:\n  type: article\n  title: Study\n  serial-number: {doi: 10.1234/old}\n',
        r1: 'a:\n  type: article\n  title: Study\n  serial-number: {doi: 10.1234/corrected}\n',
        r2: 'a:\n  type: article\n  title: Study\n',
        removed: 'serial-number: {doi: 10.1234/corrected}',
      },
      {
        name: 'parent',
        r0: 'a:\n  type: article\n  title: Study\n  parent: {type: proceedings, title: OldConf}\n',
        r1: 'a:\n  type: article\n  title: Study\n  parent: {type: proceedings, title: NewConf}\n',
        r2: 'a:\n  type: article\n  title: Study\n',
        removed: 'parent: {type: proceedings, title: NewConf}',
      },
    ];
    for (const hc of hContainerCases) {
      const hcU2 = diffUnits({ changedFiles: () => ['hcont.yaml'], blobs: (rev: string) => ({ 'hcont.yaml': Buffer.from(rev === 'old' ? hc.r0 : hc.r2) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new');
      const hcRound: NoteRound = { round: 2, units: hcU2, sections: [], loose: [{ kind: 'change', units: [hcU2[0].id] }] };
      const hcWorker = declaredLinksFromDiff(1, { 'hcont.yaml': hc.r1 }, { 'hcont.yaml': hc.r2 })[0].edits;
      for (const [label, edits] of [['ordinary', [{ file: 'hcont.yaml', removed: hc.removed }]], ['worker', hcWorker]] as [string, DeclaredNoteLinkEdit[]][]) {
        assert.deepEqual(
          [...matchDeclaredEdits(edits, hcRound, new Map([['hcont.yaml', hc.r2]]), {
            baselineFiles: new Map([['hcont.yaml', hc.r0]]),
            turnInputFiles: new Map([['hcont.yaml', hc.r1]]),
            shiftedInputFiles: new Set(['hcont.yaml']),
          })],
          [hcU2[0].id],
          `Hayagriva ${hc.name} removal after R1 edit (${label}) must keep its link`,
        );
      }
    }

    // Pass 16 Finding 4: Fuzzy key verification must disambiguate entries sharing the same physical line.
    const slR0 = '@book{alpha, title={Study}, year={2020}} @book{Alpha, title={Study}, year={2020}}\n';
    const slR1 = '@book{alpha, title={Revised}, year={2020}} @book{Alpha, title={Study}, year={2020}}\n';
    const slR2 = '@book{alpha, title={Revised}, year={2020}}\n';
    const slU2 = diffUnits({ changedFiles: () => ['sameline.bib'], blobs: (rev: string) => ({ 'sameline.bib': Buffer.from(rev === 'old' ? slR0 : slR2) }) } as unknown as Parameters<typeof diffUnits>[0], 'old', 'new');
    const slRound: NoteRound = { round: 2, units: slU2, sections: [], loose: slU2.map(u => ({ kind: 'change', units: [u.id] })) };
    assert.deepEqual(
      [...matchDeclaredEdits([{ file: 'sameline.bib', removed: '@book{alpha, title={Study}, year={2020}}' }], slRound, new Map([['sameline.bib', slR2]]), {
        baselineFiles: new Map([['sameline.bib', slR0]]),
        turnInputFiles: new Map([['sameline.bib', slR1]]),
        shiftedInputFiles: new Set(['sameline.bib']),
      })],
      [],
      'stale lowercase alpha declaration must not match same-line uppercase Alpha deletion',
    );
  } finally {
    fs.rmSync(distRoot, { recursive: true, force: true });
  }
});

test('matchOptionEdits matches a multi-line find copied from a CRLF file against the round\'s LF text', () => {
  const before = 'Intro.\nThe model is slow.\nIt is bad.\nEnd.\n';
  const after = 'Intro.\nThe model is fast.\nIt is good.\nEnd.\n';
  const repo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? before : after) }) } as unknown as Parameters<typeof diffUnits>[0];
  const units = diffUnits(repo, 'old', 'new').map(u => ({ ...u, old_context: { text: before, start: 0 } }));
  const round: NoteRound = { round: 1, units, sections: [], loose: units.map(u => ({ kind: 'change', units: [u.id] })) };
  const option = (file?: string) => matchOptionEdits([{
    note: 1,
    current: { label: 'Initial', reason: '' },
    options: [{ label: 'Quick', reason: 'Shorter.', edits: [{ file: 'main.tex', find: 'The model is fast.\r\nIt is good.', replace: 'The model is quick.\r\nIt is good.' }] }],
  }], 1, round, undefined, file === undefined ? undefined : new Map([['main.tex', file]]));
  assert.ok(option().size > 0, 'matched in the changes\' text');
  assert.ok(option(after).size > 0, 'matched in the whole proposed file');

  // A CRLF passage in mostly LF round text matches when copied as it is.
  const mixedBefore = 'one\ntwo\nthree\nx\r\nslow\r\n', mixedAfter = mixedBefore.replace('slow', 'fast');
  const mixedRepo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? mixedBefore : mixedAfter) }) } as unknown as Parameters<typeof diffUnits>[0];
  const mixedUnits = diffUnits(mixedRepo, 'old', 'new').map(u => ({ ...u, old_context: { text: mixedBefore, start: 0 } }));
  const mixedRound: NoteRound = { round: 1, units: mixedUnits, sections: [], loose: mixedUnits.map(u => ({ kind: 'change', units: [u.id] })) };
  const mixed = matchOptionEdits([{
    note: 1,
    current: { label: 'Initial', reason: '' },
    options: [{ label: 'Quick', reason: 'Shorter.', edits: [{ file: 'main.tex', find: 'x\r\nfast', replace: 'x\r\nquick' }] }],
  }], 1, mixedRound);
  assert.ok(mixed.size > 0);
});

test('matchOptionEdits locates complete find string uniquely and rebaseNoteOptions maps carried units by unique hash', async () => {
  const before = 'The model is slow. The baseline is bad.\n';
  const after = 'The model is efficient. The baseline is efficient.\n';
  const repo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? before : after) }) } as unknown as Parameters<typeof diffUnits>[0];
  const units = diffUnits(repo, 'old', 'new').map(u => ({ ...u, old_context: { text: before, start: 0 } }));
  const round: NoteRound = { round: 1, units, sections: [], loose: units.map(u => ({ kind: 'change', units: [u.id] })) };

  // Complete `find` uniquely identifies only the first `efficient` unit, not the unrelated second one.
  const matched = matchOptionEdits([{
    note: 1,
    current: { label: 'Initial', reason: '' },
    options: [{ label: 'Quick', reason: 'Shorter.', edits: [{ file: 'main.tex', find: 'The model is efficient.', replace: 'The model is quick.' }] }],
  }], 1, round);
  assert.deepEqual([...matched], [units[0].id]);

  // Ambiguous `find` occurring twice is rejected.
  const ambiguous = matchOptionEdits([{
    note: 1,
    current: { label: 'Initial', reason: '' },
    options: [{ label: 'Quick', reason: 'Shorter.', edits: [{ file: 'main.tex', find: 'efficient', replace: 'quick' }] }],
  }], 1, round);
  assert.deepEqual([...ambiguous], []);

  // A no-op prepared patch (find === replace) must never include an unrelated changed unit.
  const noopBefore = 'The model is slow. The baseline is bad.\n';
  const noopAfter = 'The model is efficient. The baseline is reliable.\n';
  const noopRepo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? noopBefore : noopAfter) }) } as unknown as Parameters<typeof diffUnits>[0];
  const noopUnits = diffUnits(noopRepo, 'old', 'new').map(u => ({ ...u, old_context: { text: noopBefore, start: 0 } }));
  const noopRound: NoteRound = { round: 1, units: noopUnits, sections: [], loose: noopUnits.map(u => ({ kind: 'change', units: [u.id] })) };
  const noopMatched = matchOptionEdits([{
    note: 1,
    current: { label: 'Initial', reason: '' },
    options: [{
      label: 'Quick',
      reason: 'Shorter.',
      edits: [
        { file: 'main.tex', find: 'The model is efficient.', replace: 'The model is quick.' },
        { file: 'main.tex', find: 'The baseline is reliable.', replace: 'The baseline is reliable.' },
      ],
    }],
  }], 1, noopRound);
  assert.deepEqual([...noopMatched], [noopUnits[0].id]);

  // Overlapping bounded source excerpts with different start offsets must deduplicate a unique find occurrence.
  const prefix = 'x'.repeat(2600) + '\n';
  const longBefore = prefix + before;
  const longAfter = prefix + after;
  const longRepo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? longBefore : longAfter) }) } as unknown as Parameters<typeof diffUnits>[0];
  const longUnits = diffUnits(longRepo, 'old', 'new').map((u, idx) => {
    const start = Math.max(0, (u.text_ops?.[0]?.[1] ?? 0) - (idx === 0 ? 500 : 480));
    return { ...u, old_context: { text: longBefore.slice(start, start + 1000), start } };
  });
  const longRound: NoteRound = { round: 1, units: longUnits, sections: [], loose: longUnits.map(u => ({ kind: 'change', units: [u.id] })) };
  const dedupMatched = matchOptionEdits([{
    note: 1,
    current: { label: 'Initial', reason: '' },
    options: [{ label: 'Quick', reason: 'Shorter.', edits: [{ file: 'main.tex', find: 'The model is efficient.', replace: 'The model is quick.' }] }],
  }], 1, longRound);
  assert.deepEqual([...dedupMatched], [longUnits[0].id]);

  // Insertions at offset 0 (excerpt boundary) must not double-count deltas during occurrence deduplication.
  const boundaryBefore = 'Background.\n' + 'a'.repeat(1300) + '\nThe model is slow.\n' + 'b'.repeat(1150) + '\nThe end is fine.\n';
  const boundaryAfter = 'Abstract.\nBackground.\n' + 'a'.repeat(1300) + '\nThe model is efficient.\n' + 'b'.repeat(1150) + '\nThe end is excellent.\n';
  const boundaryRepo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? boundaryBefore : boundaryAfter) }) } as unknown as Parameters<typeof diffUnits>[0];
  const boundaryUnits = diffUnits(boundaryRepo, 'old', 'new').map(u => {
    const start = Math.max(0, (u.text_ops?.[0]?.[1] ?? 0) - 2000);
    const end = (u.text_ops?.at(-1)?.[2] ?? 0) + 2000;
    return { ...u, old_context: { text: boundaryBefore.slice(start, end), start } };
  });
  const boundaryRound: NoteRound = { round: 1, units: boundaryUnits, sections: [], loose: boundaryUnits.map(u => ({ kind: 'change', units: [u.id] })) };
  const boundaryMatched = matchOptionEdits([{
    note: 1,
    current: { label: 'Initial', reason: '' },
    options: [{ label: 'Rapid', reason: 'Concise.', edits: [{ file: 'main.tex', find: 'The model is efficient.', replace: 'The model is rapid.' }] }],
  }], 1, boundaryRound);
  assert.deepEqual([...boundaryMatched], [boundaryUnits[1].id]);

  // Prepared alternatives that re-insert at a pure deletion unit must include that deletion unit so preparedOptionEdits succeeds.
  const delBefore = 'The model is very fast and stable.\n';
  const delAfter = 'The model is fast and reliable.\n';
  const delRepo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? delBefore : delAfter) }) } as unknown as Parameters<typeof diffUnits>[0];
  const delUnits = diffUnits(delRepo, 'old', 'new').map(u => ({ ...u, old_context: { text: delBefore, start: 0 } }));
  const delRound: NoteRound = { round: 1, units: delUnits, sections: [], loose: delUnits.map(u => ({ kind: 'change', units: [u.id] })) };
  const delOption = {
    label: 'Balanced',
    reason: 'Keep qualifier.',
    edits: [{ file: 'main.tex', find: 'The model is fast and reliable.', replace: 'The model is quite fast and robust.' }],
  };
  const delMatched = matchOptionEdits([{ note: 1, current: { label: 'Initial', reason: '' }, options: [delOption] }], 1, delRound);
  assert.deepEqual([...delMatched], delUnits.map(u => u.id));
  const projected = preparedOptionEdits(delOption, delUnits.filter(u => delMatched.has(u.id)), new Map([['main.tex', delAfter]]), delUnits);
  assert.equal(projected.length, 2);

  // Full taskNoteResults path merges verified option-projected deletion units even when another edit already matched via quote.
  const delNote: NoteSummary = { id: 'n-del', where: 'main.tex line 1', quote: 'stable', comment: 'Revise phrasing.' };
  const delTask = { id: 'task-del-merge', name: 'p-del-merge', status: 'reviewing', review: { round: 1 } } as Task;
  const delItem = { id: 'req-del', taskId: delTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [delNote] } } as TimelineItem;
  const delRun: Run = {
    id: 'req-del', taskId: delTask.id, requestKey: 'req-del', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 1,
    noteOptions: [{ note: 1, current: { label: 'Initial', reason: '' }, options: [delOption] }],
  };
  const delClient = {
    url: 'del-merge-test',
    get: async (route: string) => route.endsWith('/rounds/1')
      ? delRound
      : { decisions: Object.fromEntries(delUnits.map(u => [u.id, 'pending'])) },
  } as unknown as ReviewClient;
  const [delResult] = await taskNoteResults(delTask, [delItem], [delRun], delClient);
  const delResultIds = delResult.changes.flatMap(change => change.units);
  assert.deepEqual(delResultIds, delUnits.map(u => u.id));
  const projectedEndToEnd = preparedOptionEdits(delOption, delUnits.filter(u => delResultIds.includes(u.id)), new Map([['main.tex', delAfter]]), delUnits);
  assert.equal(projectedEndToEnd.length, 2);

  // Pass 5 Finding 3: Prepared alternative overlapping a matched unit also retains companion replacement units
  // from the same option so preparedOptionEdits succeeds, while still rejecting wholly out-of-scope alternatives.
  const compBefore = 'The model is slow and the estimate is stable.\n';
  const compAfter = 'The model is efficient and the estimate is robust.\n';
  const compRepo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? compBefore : compAfter) }) } as unknown as Parameters<typeof diffUnits>[0];
  const compUnits = diffUnits(compRepo, 'old', 'new').map(u => ({ ...u, old_context: { text: compBefore, start: 0 } }));
  const compRound: NoteRound = { round: 1, units: compUnits, sections: [], loose: compUnits.map(u => ({ kind: 'change', units: [u.id] })) };
  const compOption = {
    label: 'Balanced',
    reason: 'Revise both adjectives.',
    edits: [{ file: 'main.tex', find: 'The model is efficient and the estimate is robust.', replace: 'The model is quick and the estimate is reliable.' }],
  };
  const compNote: NoteSummary = { id: 'n-comp', where: 'main.tex line 1', quote: 'slow', comment: 'Revise speed and stability.' };
  const compTask = { id: 'task-comp-merge', name: 'p-comp-merge', status: 'reviewing', review: { round: 1 } } as Task;
  const compItem = { id: 'req-comp', taskId: compTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [compNote] } } as TimelineItem;
  const compRun: Run = {
    id: 'req-comp', taskId: compTask.id, requestKey: 'req-comp', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 1,
    noteOptions: [{ note: 1, current: { label: 'Initial', reason: '' }, options: [compOption] }],
  };
  const compClient = {
    url: 'comp-merge-test',
    get: async (route: string) => route.endsWith('/rounds/1')
      ? compRound
      : { decisions: Object.fromEntries(compUnits.map(u => [u.id, 'pending'])) },
  } as unknown as ReviewClient;
  const [compResult] = await taskNoteResults(compTask, [compItem], [compRun], compClient);
  const compResultIds = compResult.changes.flatMap(change => change.units);
  assert.deepEqual(compResultIds, compUnits.map(u => u.id));
  const compProjected = preparedOptionEdits(compOption, compUnits.filter(u => compResultIds.includes(u.id)), new Map([['main.tex', compAfter]]), compUnits);
  assert.equal(compProjected.length, 2);

  // Pass 6 Finding 3: An invalid prepared alternative (modifying unchanged intervening text `estimate -> metric`
  // alongside another note's unit `robust -> reliable`) must be rejected by matchOptionEdits so it cannot expand
  // the speed note's valid alternative onto the stability note's unit.
  const validSpeedOption = {
    label: 'Rapid',
    reason: 'Shorter speed wording.',
    edits: [{ file: 'main.tex', find: 'The model is efficient and the estimate is robust.', replace: 'The model is rapid and the estimate is robust.' }],
  };
  const invalidCrossNoteOption = {
    label: 'Invalid rewrite',
    reason: 'Accidentally edits unchanged text and another note.',
    edits: [{ file: 'main.tex', find: 'The model is efficient and the estimate is robust.', replace: 'The model is quick and the metric is reliable.' }],
  };
  const speedOnlyNote: NoteSummary = { id: 'n-speed-only', where: 'main.tex line 1', quote: 'slow', comment: 'Improve speed wording.' };
  const stabilityOnlyNote: NoteSummary = { id: 'n-stab-only', where: 'main.tex line 1', quote: 'stable', comment: 'Improve stability wording.' };
  const isoTask = { id: 'task-opt-iso', name: 'p-opt-iso', status: 'reviewing', review: { round: 1 } } as Task;
  const isoItem = { id: 'req-iso', taskId: isoTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [speedOnlyNote, stabilityOnlyNote] } } as TimelineItem;
  const isoRun: Run = {
    id: 'req-iso', taskId: isoTask.id, requestKey: 'req-iso', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 1,
    noteOptions: [{ note: 1, current: { label: 'Initial', reason: '' }, options: [validSpeedOption, invalidCrossNoteOption] }],
  };
  const isoClient = {
    url: 'opt-iso-test',
    get: async (route: string) => route.endsWith('/rounds/1')
      ? compRound
      : { decisions: Object.fromEntries(compUnits.map(u => [u.id, 'pending'])) },
  } as unknown as ReviewClient;
  const [speedResult, stabilityResult] = await taskNoteResults(isoTask, [isoItem], [isoRun], isoClient);
  assert.deepEqual(speedResult.changes.flatMap(change => change.units), [compUnits[0].id], 'invalid alternative must not expand speed note onto stability unit');
  assert.deepEqual(stabilityResult.changes.flatMap(change => change.units), [compUnits[1].id]);
  const validProjected = preparedOptionEdits(validSpeedOption, [compUnits[0]], new Map([['main.tex', compAfter]]), compUnits);
  assert.deepEqual(validProjected, [{ unit: compUnits[0].id, text: 'rapid' }]);
  assert.throws(() => preparedOptionEdits(invalidCrossNoteOption, [compUnits[0]], new Map([['main.tex', compAfter]]), compUnits), /outside this note/);

  // Pass 7 Finding 3: All three additional invalid-alternative contamination paths must fail validation without
  // expanding the speed note's valid option onto the stability unit:
  // (a) unnormalized `./main.tex` path that preparedOptionEdits rejects as unrelated,
  // (b) nonexistent `find === replace` no-op patch that preparedOptionEdits rejects as missing,
  // (c) second occurrence of `robust` in unchanged source beyond the 2,000-char context excerpt.
  const badPathOption = {
    label: 'Bad path',
    reason: 'Uses ./main.tex.',
    edits: [
      { file: 'main.tex', find: 'efficient', replace: 'quick' },
      { file: './main.tex', find: 'robust', replace: 'reliable' },
    ],
  };
  const badNoopOption = {
    label: 'Bad noop',
    reason: 'Includes nonexistent no-op patch.',
    edits: [
      { file: 'main.tex', find: 'efficient', replace: 'quick' },
      { file: 'main.tex', find: 'robust', replace: 'reliable' },
      { file: 'main.tex', find: 'nonexistent sentence', replace: 'nonexistent sentence' },
    ],
  };
  const farPadding = '\n' + 'x'.repeat(2500) + '\nAnother estimate is robust.\n';
  const farBefore = compBefore + farPadding;
  const farAfter = compAfter + farPadding;
  const farRepo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? farBefore : farAfter) }) } as unknown as Parameters<typeof diffUnits>[0];
  const farUnits = diffUnits(farRepo, 'old', 'new').map(u => ({ ...u, old_context: { text: farBefore.slice(0, 2000), start: 0 } }));
  const farAmbiguousOption = {
    label: 'Ambiguous beyond excerpt',
    reason: 'Finds robust twice in the full file.',
    edits: [
      { file: 'main.tex', find: 'efficient', replace: 'quick' },
      { file: 'main.tex', find: 'robust', replace: 'reliable' },
    ],
  };
  const optRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-opt-iso-'));
  const optStore = new Store(':memory:');
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', optRoot, ...args], { encoding: 'utf8' }).trim();
    git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost');
    fs.writeFileSync(path.join(optRoot, 'main.tex'), farAfter);
    git('add', '.'); git('commit', '-qm', 'Proposal');
    const commit = git('rev-parse', 'HEAD');
    const farRound: NoteRound = { round: 1, before: commit, after: commit, units: farUnits, sections: [], loose: farUnits.map(u => ({ kind: 'change', units: [u.id] })) };
    const farClient = {
      url: 'far-opt-iso-test',
      get: async (route: string) => route.endsWith('/rounds/1')
        ? farRound
        : { latest: 1, closed: false, decisions: Object.fromEntries(farUnits.map(u => [u.id, 'pending'])) },
    } as unknown as ReviewClient;
    for (const [label, invalidOpt] of [['path', badPathOption], ['noop', badNoopOption], ['far', farAmbiguousOption]] as const) {
      const taskId = `task-iso-${label}`;
      const runId = `run-iso-${label}`;
      const testTask = { id: taskId, name: taskId, worktree: optRoot, status: 'reviewing', review: { round: 1 } } as Task;
      const testRun: Run = {
        id: runId, taskId, requestKey: runId, prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 1,
        noteOptions: [{ note: 1, current: { label: 'Initial', reason: 'Main wording.' }, options: [validSpeedOption, invalidOpt] }],
      };
      optStore.saveRun(testRun);
      optStore.saveItem({ id: runId, taskId, type: 'user', text: '', createdAt: 1, meta: { notes: [speedOnlyNote, stabilityOnlyNote] } });
      const [spRes, stRes] = await taskNoteResults(testTask, optStore.items(taskId), [testRun], farClient);
      assert.deepEqual(spRes.changes.flatMap(change => change.units), [farUnits[0].id], `invalid ${label} alternative must not expand speed note onto stability unit`);
      assert.deepEqual(stRes.changes.flatMap(change => change.units), [farUnits[1].id]);
      await savePreparedNoteOptions(optStore, testTask, testRun, farClient);
      const saved = (await noteOptionContext(optStore, testTask, `${runId}:0`, farClient)).options;
      assert.deepEqual(saved.options.map(opt => opt.edits), [
        [{ unit: farUnits[0].id, text: 'efficient' }],
        [{ unit: farUnits[0].id, text: 'rapid' }],
      ], `saved valid speed option must decide only c001 for ${label} case`);
    }

    // Pass 8 Finding 2: An invalid alternative that edits both units in file A and includes a valid
    // `find === replace` no-op patch in unrelated file B must be rejected using only the candidate
    // units' file set, never expanding note 1 onto note 2's unit.
    const fileBBefore = 'The appendix baseline is old.\n';
    const fileBAfter = 'The appendix baseline is updated.\n';
    const abRepo = {
      changedFiles: () => ['main.tex', 'other.tex'],
      blobs: (rev: string) => ({
        'main.tex': Buffer.from(rev === 'old' ? compBefore : compAfter),
        'other.tex': Buffer.from(rev === 'old' ? fileBBefore : fileBAfter),
      }),
    } as unknown as Parameters<typeof diffUnits>[0];
    const abUnits = diffUnits(abRepo, 'old', 'new').map(u => ({
      ...u,
      old_context: { text: u.file === 'main.tex' ? compBefore : fileBBefore, start: 0 },
    }));
    fs.writeFileSync(path.join(optRoot, 'main.tex'), compAfter);
    fs.writeFileSync(path.join(optRoot, 'other.tex'), fileBAfter);
    git('add', '.'); git('commit', '-qm', 'AB proposal');
    const abCommit = git('rev-parse', 'HEAD');
    const abRound: NoteRound = { round: 1, before: abCommit, after: abCommit, units: abUnits, sections: [], loose: abUnits.map(u => ({ kind: 'change', units: [u.id] })) };
    const abClient = {
      url: 'ab-opt-iso-test',
      get: async (route: string) => route.endsWith('/rounds/1')
        ? abRound
        : { latest: 1, closed: false, decisions: Object.fromEntries(abUnits.map(u => [u.id, 'pending'])) },
    } as unknown as ReviewClient;
    const crossFileNoopOption = {
      label: 'Cross-file noop',
      reason: 'Edits both in main.tex plus valid noop in other.tex.',
      edits: [
        { file: 'main.tex', find: 'The model is efficient and the estimate is robust.', replace: 'The model is quick and the estimate is reliable.' },
        { file: 'other.tex', find: 'The appendix baseline is updated.', replace: 'The appendix baseline is updated.' },
      ],
    };
    const abTask = { id: 'task-iso-ab', name: 'task-iso-ab', worktree: optRoot, status: 'reviewing', review: { round: 1 } } as Task;
    const abRun: Run = {
      id: 'run-iso-ab', taskId: abTask.id, requestKey: 'run-iso-ab', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 1,
      noteOptions: [{ note: 1, current: { label: 'Initial', reason: 'Main wording.' }, options: [validSpeedOption, crossFileNoopOption] }],
    };
    optStore.saveRun(abRun);
    optStore.saveItem({ id: abRun.id, taskId: abTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [speedOnlyNote, stabilityOnlyNote] } });
    const [abSpeed, abStab] = await taskNoteResults(abTask, optStore.items(abTask.id), [abRun], abClient);
    assert.deepEqual(abSpeed.changes.flatMap(change => change.units), [abUnits[0].id]);
    assert.deepEqual(abStab.changes.flatMap(change => change.units), [abUnits[1].id]);
    await savePreparedNoteOptions(optStore, abTask, abRun, abClient);
    const abSaved = (await noteOptionContext(optStore, abTask, `${abRun.id}:0`, abClient)).options;
    assert.deepEqual(abSaved.options.map(opt => opt.edits), [
      [{ unit: abUnits[0].id, text: 'efficient' }],
      [{ unit: abUnits[0].id, text: 'rapid' }],
    ], 'cross-file no-op alternative must not expand valid speed option onto stability unit');

    // Pass 9 Finding 4: An alternative whose projected unit text exceeds 20,000 characters (discarded by
    // parseNoteOptions during save) must be rejected by matchOptionEdits so it cannot expand note 1 onto note 2.
    const bigBefore = 'The shared baseline uses separate caches.\n';
    const bigAfter = 'The personal baseline uses isolated caches.\n';
    const bigRepo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? bigBefore : bigAfter) }) } as unknown as Parameters<typeof diffUnits>[0];
    const bigUnits = diffUnits(bigRepo, 'old', 'new').map(u => ({ ...u, old_context: { text: bigBefore, start: 0 } }));
    assert.equal(bigUnits.length, 2);
    fs.writeFileSync(path.join(optRoot, 'main.tex'), bigAfter);
    git('add', '.'); git('commit', '-qm', 'Oversized option test');
    const bigCommit = git('rev-parse', 'HEAD');
    const bigRound: NoteRound = { round: 1, before: bigCommit, after: bigCommit, units: bigUnits, sections: [], loose: bigUnits.map(u => ({ kind: 'change', units: [u.id] })) };
    const bigClient = {
      url: 'big-opt-iso-test',
      get: async (route: string) => route.endsWith('/rounds/1')
        ? bigRound
        : { latest: 1, closed: false, decisions: Object.fromEntries(bigUnits.map(u => [u.id, 'pending'])) },
    } as unknown as ReviewClient;
    const validBigOpt = {
      label: 'Individual',
      reason: 'Use individual.',
      edits: [{ file: 'main.tex', find: 'The personal baseline', replace: 'The individual baseline' }],
    };
    const oversizedBigOpt = {
      label: 'Oversized',
      reason: 'Projected edit exceeds 20,000 chars.',
      edits: [
        { file: 'main.tex', find: 'person', replace: 'a'.repeat(20000) },
        { file: 'main.tex', find: 'isolated', replace: 'private' },
      ],
    };
    const bigTask = { id: 'task-iso-big', name: 'task-iso-big', worktree: optRoot, status: 'reviewing', review: { round: 1 } } as Task;
    const bigRun: Run = {
      id: 'run-iso-big', taskId: bigTask.id, requestKey: 'run-iso-big', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 1,
      noteOptions: [{ note: 1, current: { label: 'Initial', reason: 'Main wording.' }, options: [validBigOpt, oversizedBigOpt] }],
    };
    optStore.saveRun(bigRun);
    optStore.saveItem({ id: bigRun.id, taskId: bigTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [
      { id: 'n-big-1', where: 'main.tex line 1', quote: 'shared', comment: 'Rephrase shared.' },
      { id: 'n-big-2', where: 'main.tex line 1', quote: 'separate', comment: 'Rephrase separate.' },
    ] } });
    const [bigRes1, bigRes2] = await taskNoteResults(bigTask, optStore.items(bigTask.id), [bigRun], bigClient);
    assert.deepEqual(bigRes1.changes.flatMap(c => c.units), [bigUnits[0].id], 'oversized projected option must not expand note 1 onto note 2');
    assert.deepEqual(bigRes2.changes.flatMap(c => c.units), [bigUnits[1].id]);
    await savePreparedNoteOptions(optStore, bigTask, bigRun, bigClient);
    const bigSaved = (await noteOptionContext(optStore, bigTask, `${bigRun.id}:0`, bigClient)).options;
    assert.deepEqual(bigSaved.options.map(opt => opt.edits), [
      [{ unit: bigUnits[0].id, text: 'personal' }],
      [{ unit: bigUnits[0].id, text: 'individual' }],
    ]);

    // Pass 14 Finding 6: An option touching an ineligible truncated unit must not expand note membership or lock valid options.
    const truncOptBefore = `The model is slow.\n\n${'Long paragraph word '.repeat(320)}\n`;
    const truncOptAfter = 'The model is efficient.\n\nBetter.\n';
    const truncOptRepo = { changedFiles: () => ['main.tex'], blobs: (rev: string) => ({ 'main.tex': Buffer.from(rev === 'old' ? truncOptBefore : truncOptAfter) }) } as unknown as Parameters<typeof diffUnits>[0];
    const truncOptUnits = diffUnits(truncOptRepo, 'old', 'new').map(u => ({ ...u, old_context: { text: truncOptBefore, start: 0 } }));
    assert.equal(truncOptUnits.length, 2);
    assert.equal(truncOptUnits[1].truncated, true);
    fs.writeFileSync(path.join(optRoot, 'main.tex'), truncOptAfter);
    git('add', 'main.tex'); git('commit', '-qm', 'Truncated option test');
    const truncOptCommit = git('rev-parse', 'HEAD');
    const truncOptRound: NoteRound = { round: 1, before: truncOptCommit, after: truncOptCommit, units: truncOptUnits, sections: [], loose: truncOptUnits.map(u => ({ kind: 'change', units: [u.id] })) };
    const truncOptClient = {
      url: 'trunc-opt-iso',
      get: async (route: string) => route.endsWith('/rounds/1')
        ? truncOptRound
        : { latest: 1, closed: false, decisions: Object.fromEntries(truncOptUnits.map(u => [u.id, 'pending'])) },
    } as unknown as ReviewClient;
    const truncOptTask = { id: 'task-iso-trunc', name: 'task-iso-trunc', worktree: optRoot, status: 'reviewing', review: { round: 1 } } as Task;
    const truncOptRun: Run = {
      id: 'run-iso-trunc', taskId: truncOptTask.id, requestKey: 'run-iso-trunc', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 1,
      noteOptions: [{
        note: 1,
        current: { label: 'Initial', reason: 'Main wording.' },
        options: [
          { label: 'Rapid', reason: 'Use rapid.', edits: [{ file: 'main.tex', find: 'The model is efficient.', replace: 'The model is rapid.' }] },
          {
            label: 'Truncated combo',
            reason: 'Also touches truncated paragraph.',
            edits: [
              { file: 'main.tex', find: 'The model is efficient.', replace: 'The model is quick.' },
              { file: 'main.tex', find: 'Better.', replace: 'Clearer.' },
            ],
          },
        ],
      }],
    };
    optStore.saveRun(truncOptRun);
    optStore.saveItem({ id: truncOptRun.id, taskId: truncOptTask.id, type: 'user', text: '', createdAt: 1, meta: { notes: [
      { id: 'n-trunc-opt-1', where: 'main.tex line 1', quote: 'slow', comment: 'Rephrase slow.' },
    ] } });
    const [truncOptRes] = await taskNoteResults(truncOptTask, optStore.items(truncOptTask.id), [truncOptRun], truncOptClient);
    assert.deepEqual(truncOptRes.changes.flatMap(c => c.units), [truncOptUnits[0].id], 'option touching truncated unit must not expand note membership');
    await savePreparedNoteOptions(optStore, truncOptTask, truncOptRun, truncOptClient);
    const truncOptSaved = (await noteOptionContext(optStore, truncOptTask, `${truncOptRun.id}:0`, truncOptClient)).options;
    assert.equal(truncOptSaved.locked, undefined, 'valid note options must stay unlocked');
    assert.deepEqual(truncOptSaved.options.map(opt => opt.edits), [
      [{ unit: truncOptUnits[0].id, text: 'efficient' }],
      [{ unit: truncOptUnits[0].id, text: 'rapid' }],
    ]);
  } finally {
    optStore.close();
    fs.rmSync(optRoot, { recursive: true, force: true });
  }

  // rebaseNoteOptions maps carried units by unique hash even with short (<8 char) surroundings.
  const prevUnits: NoteRound['units'] = [{
    id: 'c1', file: 'main.tex', hash: 'h-short', old_start: 1, old_end: 1, old_text: 'Slow', new_text: 'Rapid',
    old_context: { text: 'Slow.\n\nFast.\n\nOld.\n', start: 0 }, text_ops: [['replace', 0, 4, 0, 5]],
  }];
  const nextUnits: NoteRound['units'] = [{
    id: 'c9', file: 'main.tex', hash: 'h-short', old_start: 1, old_end: 1, old_text: 'Slow', new_text: 'Rapid',
    old_context: { text: 'Slow.\n\nFast.\n\nModern.\n', start: 0 }, text_ops: [['replace', 0, 4, 0, 5]],
  }];
  const rebased = rebaseNoteOptions([
    { id: 'current', label: 'Initial', edits: [{ unit: 'c1', text: 'Rapid' }] },
    { id: 'alt', label: 'Quick', reason: 'Shorter.', edits: [{ unit: 'c1', text: 'Quick' }] },
  ], prevUnits, nextUnits, false);
  assert.equal(rebased.length, 2);
  assert.equal(rebased[1].edits[0].unit, 'c9');
});

test('Pass 17 regressions: multi-hunk bib refinement, @string macros, and unchanged removal context', async () => {
  // 1. Multi-hunk bibliography entry: restoring year={2020} must not claim surviving title/volume changes.
  const multiHunkBase = '@article{a,\n title={Study}, year={2020},\n journal={Science},\n volume={1}\n}\n';
  const multiHunkR1 = '@article{a,\n title={Other}, year={2021},\n journal={Science},\n volume={2}\n}\n';
  const multiHunkR2 = '@article{a,\n title={Other}, year={2020},\n journal={Science},\n volume={2}\n}\n';
  const mkBibRound = (round: number, before: string, after: string): NoteRound => {
    const repo = {
      changedFiles: () => ['refs.bib'],
      blobs: (rev: string) => ({ 'refs.bib': Buffer.from(rev === 'old' ? before : after) }),
    } as unknown as Parameters<typeof diffUnits>[0];
    const units = diffUnits(repo, 'old', 'new');
    return { round, before: `b${round}`, after: `a${round}`, units, sections: [], loose: units.map(u => ({ kind: 'change', units: [u.id] })) };
  };
  const mhRound1 = mkBibRound(1, multiHunkBase, multiHunkR1);
  const mhRound2 = mkBibRound(2, multiHunkBase, multiHunkR2);
  assert.equal(mhRound2.units.length, 1);
  assert.ok((mhRound2.units[0].ops?.filter(op => op[0] !== 'equal').length ?? 0) >= 2, 'fixture should be multi-hunk');
  const mhWorkerEdits = declaredLinksFromDiff(1, { 'refs.bib': multiHunkR1 }, { 'refs.bib': multiHunkR2 })[0]?.edits ?? [];
  const mhTurnCtx = {
    baselineFiles: new Map([['refs.bib', multiHunkBase]]),
    turnInputFiles: new Map([['refs.bib', multiHunkR1]]),
    shiftedInputFiles: new Set(['refs.bib']),
  };
  assert.deepEqual(
    [...matchDeclaredEdits([{ file: 'refs.bib', text: 'year={2020}' }], mhRound2, new Map([['refs.bib', multiHunkR2]]), mhTurnCtx)],
    [],
    'restored year in a multi-hunk bibliography entry must not claim surviving title/volume changes',
  );
  assert.deepEqual(
    [...matchDeclaredEdits(mhWorkerEdits, mhRound2, new Map([['refs.bib', multiHunkR2]]), mhTurnCtx)],
    [],
    'worker diff for restoring year in a multi-hunk bibliography entry must not claim surviving title/volume changes',
  );

  // 2. BibTeX @string macros: removing a Round 1 DOI must keep @string macros in scope and not claim the journal change.
  const macroBase = '@string{jml = "Journal of ML"}\n@article{a, title={Study}, journal={Old Journal}}\n';
  const macroR1 = '@string{jml = "Journal of ML"}\n@article{a, title={Study}, journal=jml, doi={10.1234/fake}}\n';
  const macroR2 = '@string{jml = "Journal of ML"}\n@article{a, title={Study}, journal=jml}\n';
  const macroRound2 = mkBibRound(2, macroBase, macroR2);
  const macroWorkerEdits = declaredLinksFromDiff(1, { 'refs.bib': macroR1 }, { 'refs.bib': macroR2 })[0]?.edits ?? [];
  const macroTurnCtx = {
    baselineFiles: new Map([['refs.bib', macroBase]]),
    turnInputFiles: new Map([['refs.bib', macroR1]]),
    shiftedInputFiles: new Set(['refs.bib']),
  };
  assert.deepEqual(
    [...matchDeclaredEdits([{ file: 'refs.bib', removed: '10.1234/fake' }], macroRound2, new Map([['refs.bib', macroR2]]), macroTurnCtx)],
    [],
    'reverted DOI removal in a @string macro entry must not claim surviving journal change',
  );
  assert.deepEqual(
    [...matchDeclaredEdits(macroWorkerEdits, macroRound2, new Map([['refs.bib', macroR2]]), macroTurnCtx)],
    [],
    'worker diff for reverted DOI removal in a @string macro entry must not claim surviving journal change',
  );

  // 3. Removal declarations containing unchanged context (or a surviving field) must not claim earlier edits.
  const ctxBase = '@article{a, year={2020}}\n';
  const ctxR1 = '@article{a, year={2021}, doi={10.1234/fake}}\n';
  const ctxR2 = '@article{a, year={2021}}\n';
  const ctxRound2 = mkBibRound(2, ctxBase, ctxR2);
  const ctxTurnCtx = {
    baselineFiles: new Map([['refs.bib', ctxBase]]),
    turnInputFiles: new Map([['refs.bib', ctxR1]]),
    shiftedInputFiles: new Set(['refs.bib']),
  };
  assert.deepEqual(
    [...matchDeclaredEdits([{ file: 'refs.bib', removed: 'year={2021}, doi={10.1234/fake}' }], ctxRound2, new Map([['refs.bib', ctxR2]]), ctxTurnCtx)],
    [],
    'removal snippet including unchanged year context alongside reverted DOI must not claim earlier year edit',
  );
  assert.deepEqual(
    [...matchDeclaredEdits([{ file: 'refs.bib', removed: 'year={2021}' }], ctxRound2, new Map([['refs.bib', ctxR2]]), ctxTurnCtx)],
    [],
    'removal snippet naming only a surviving field must not claim earlier year edit',
  );
  // Genuine removal of a baseline field still matches when it changes in this turn AND differs from baseline.
  const genBase = '@article{a, year={2020}, note={draft}}\n';
  const genR1 = '@article{a, year={2021}, note={draft}}\n';
  const genR2 = '@article{a, year={2021}}\n';
  const genRound2 = mkBibRound(2, genBase, genR2);
  assert.deepEqual(
    [...matchDeclaredEdits(
      [{ file: 'refs.bib', removed: 'year={2021}, note={draft}' }],
      genRound2,
      new Map([['refs.bib', genR2]]),
      {
        baselineFiles: new Map([['refs.bib', genBase]]),
        turnInputFiles: new Map([['refs.bib', genR1]]),
        shiftedInputFiles: new Set(['refs.bib']),
      },
    )],
    [genRound2.units[0].id],
    'removal snippet covering an actually deleted baseline field still links to the unit',
  );

  // Also verify end-to-end rejection does not return the unrelated Round 2 notes.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-pass17-'));
  try {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    fs.writeFileSync(path.join(root, 'refs.bib'), macroBase);
    git('add', 'refs.bib'); git('commit', '-qm', 'base');
    const cBase = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(root, 'refs.bib'), macroR1);
    git('add', 'refs.bib'); git('commit', '-qm', 'r1');
    const cR1 = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(root, 'refs.bib'), macroR2);
    git('add', 'refs.bib'); git('commit', '-qm', 'r2');
    const cR2 = git('rev-parse', 'HEAD');
    const r1 = { ...mkBibRound(1, macroBase, macroR1), before: cBase, after: cR1 };
    const r2 = { ...mkBibRound(2, macroBase, macroR2), before: cBase, after: cR2 };
    const client = {
      url: 'pass17-macro-e2e',
      get: async (route: string) => {
        if (route.endsWith('/rounds/1')) return r1;
        if (route.endsWith('/rounds/2')) return r2;
        return { latest: 2, closed: false, decisions: { [r2.units[0].id]: 'pending' } };
      },
    } as unknown as ReviewClient;
    const task = { id: 't-p17', name: 't-p17', worktree: root, status: 'reviewing', review: { round: 2 } } as Task;
    const items: TimelineItem[] = [
      { id: 'u1', taskId: task.id, type: 'user', text: '', createdAt: 1, meta: { notes: [{ id: 'n-journal', where: 'refs.bib', quote: 'Old Journal', comment: 'Use jml macro.' }] } },
      { id: 'u2', taskId: task.id, type: 'user', text: '', createdAt: 3, meta: { notes: [{ id: 'n-doi', where: 'refs.bib', quote: '10.1234/fake', comment: 'Remove fake DOI.' }] } },
    ];
    const runs: Run[] = [
      { id: 'u1', taskId: task.id, requestKey: 'u1', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 1, noteLinks: [{ note: 1, edits: [{ file: 'refs.bib', text: 'journal=jml' }] }] },
      { id: 'u2', taskId: task.id, requestKey: 'u2', prompt: '', status: 'completed', createdAt: 3, finishedAt: 4, reviewRound: 2, noteLinks: [{ note: 1, edits: [{ file: 'refs.bib', removed: '10.1234/fake' }] }] },
    ];
    const results = await taskNoteResults(task, items, runs, client);
    assert.deepEqual(results[0].changes.map(c => ({ round: c.round, units: c.units })), [{ round: 1, units: [r1.units[0].id] }]);
    assert.deepEqual(results[1].changes, [], 'reverted DOI note must have no linked change in Round 2');
    const returned = await notesForRejection(task, client, results, 2, [r2.units[0].id]);
    assert.deepEqual(returned.map(n => n.note.id), [], 'rejecting surviving journal change must not return unrelated DOI note');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  // Pass 18 Finding 1: Reverted suffix within a surviving field (`First Study` -> `Second Study draft` -> `Second Study`)
  // must not claim the earlier rename (`First` -> `Second`) for either ordinary or worker-generated declarations.
  const fieldRevBase = '@article{a, title={First Study}}\n';
  const fieldRevR1 = '@article{a, title={Second Study draft}}\n';
  const fieldRevR2 = '@article{a, title={Second Study}}\n';
  const fieldRevRound2 = mkBibRound(2, fieldRevBase, fieldRevR2);
  const fieldRevWorker = declaredLinksFromDiff(1, { 'refs.bib': fieldRevR1 }, { 'refs.bib': fieldRevR2 })[0]?.edits ?? [];
  const fieldRevCtx = {
    baselineFiles: new Map([['refs.bib', fieldRevBase]]),
    turnInputFiles: new Map([['refs.bib', fieldRevR1]]),
    shiftedInputFiles: new Set(['refs.bib']),
  };
  assert.deepEqual(
    [...matchDeclaredEdits([{ file: 'refs.bib', removed: 'draft' }], fieldRevRound2, new Map([['refs.bib', fieldRevR2]]), fieldRevCtx)],
    [],
    'reverted within-field suffix must not claim earlier rename in the same field',
  );
  assert.deepEqual(
    [...matchDeclaredEdits(fieldRevWorker, fieldRevRound2, new Map([['refs.bib', fieldRevR2]]), fieldRevCtx)],
    [],
    'worker diff for reverted within-field suffix must not claim earlier rename in the same field',
  );
  // Genuine removal of a baseline word inside the same field still links.
  const fieldDelBase = '@article{a, title={First Study old}}\n';
  const fieldDelR1 = '@article{a, title={Second Study old}}\n';
  const fieldDelR2 = '@article{a, title={Second Study}}\n';
  const fieldDelRound2 = mkBibRound(2, fieldDelBase, fieldDelR2);
  assert.deepEqual(
    [...matchDeclaredEdits(
      [{ file: 'refs.bib', removed: 'old' }],
      fieldDelRound2,
      new Map([['refs.bib', fieldDelR2]]),
      {
        baselineFiles: new Map([['refs.bib', fieldDelBase]]),
        turnInputFiles: new Map([['refs.bib', fieldDelR1]]),
        shiftedInputFiles: new Set(['refs.bib']),
      },
    )],
    [fieldDelRound2.units[0].id],
    'genuine Round 2 removal of a baseline word within a modified field still links',
  );

  // Pass 18 Finding 2: Unchanged entry headers must never match via inconclusive-parse fallback
  // (neither on baseline entries nor on continuing Round 1 insertions).
  assert.deepEqual(
    [...matchDeclaredEdits([{ file: 'refs.bib', removed: '@article{a, year=' }], ctxRound2, new Map([['refs.bib', ctxR2]]), ctxTurnCtx)],
    [],
    'unchanged entry header must not claim earlier year edit via fallback',
  );
  assert.deepEqual(
    [...matchDeclaredEdits([{ file: 'refs.bib', removed: '@article{a, year={2021}, doi={10.1234/fake}' }], ctxRound2, new Map([['refs.bib', ctxR2]]), ctxTurnCtx)],
    [],
    'header + unchanged year + reverted DOI must clamp to actually removed DOI and reject',
  );
  const insBase = '@article{a, year={2020}}\n';
  const insR1 = '@article{a, year={2020}}\n@article{b, year={2021}, doi={10.1234/fake}}\n';
  const insR2 = '@article{a, year={2020}}\n@article{b, year={2021}}\n';
  const insRound2 = mkBibRound(2, insBase, insR2);
  const insCtx = {
    baselineFiles: new Map([['refs.bib', insBase]]),
    turnInputFiles: new Map([['refs.bib', insR1]]),
    shiftedInputFiles: new Set(['refs.bib']),
  };
  assert.deepEqual(
    [...matchDeclaredEdits([{ file: 'refs.bib', removed: '@article{b, year=' }], insRound2, new Map([['refs.bib', insR2]]), insCtx)],
    [],
    'unchanged header on a continuing Round 1 insertion must not match',
  );
  assert.deepEqual(
    [...matchDeclaredEdits([{ file: 'refs.bib', removed: '10.1234/fake' }], insRound2, new Map([['refs.bib', insR2]]), insCtx)],
    [insRound2.units[0].id],
    'actual DOI trimming on a continuing Round 1 insertion still links',
  );

  // Pass 19 Finding 1: Reverted words directly adjacent to a surviving rename on either boundary
  // (`First Study` -> `draft Second Study` -> `Second Study` and `Study First` -> `Study Second draft` -> `Study Second`)
  // must not claim the surviving rename, while genuine adjacent baseline deletions still link.
  for (const [label, bText, r1Text, r2Text] of [
    ['prefix-adjacent', '@article{a, title={First Study}}\n', '@article{a, title={draft Second Study}}\n', '@article{a, title={Second Study}}\n'],
    ['suffix-adjacent', '@article{a, title={Study First}}\n', '@article{a, title={Study Second draft}}\n', '@article{a, title={Study Second}}\n'],
  ] as const) {
    const round2 = mkBibRound(2, bText, r2Text);
    const worker = declaredLinksFromDiff(1, { 'refs.bib': r1Text }, { 'refs.bib': r2Text })[0]?.edits ?? [];
    const turnCtx = {
      baselineFiles: new Map([['refs.bib', bText]]),
      turnInputFiles: new Map([['refs.bib', r1Text]]),
      shiftedInputFiles: new Set(['refs.bib']),
    };
    assert.deepEqual(
      [...matchDeclaredEdits([{ file: 'refs.bib', removed: 'draft' }], round2, new Map([['refs.bib', r2Text]]), turnCtx)],
      [],
      `reverted ${label} word adjacent to surviving rename must not claim rename (ordinary)`,
    );
    assert.deepEqual(
      [...matchDeclaredEdits(worker, round2, new Map([['refs.bib', r2Text]]), turnCtx)],
      [],
      `reverted ${label} word adjacent to surviving rename must not claim rename (worker)`,
    );
  }
  for (const [label, bText, r1Text, r2Text] of [
    ['prefix-baseline-delete', '@article{a, title={Old First Study}}\n', '@article{a, title={Old Second Study}}\n', '@article{a, title={Second Study}}\n'],
    ['suffix-baseline-delete', '@article{a, title={Study First Old}}\n', '@article{a, title={Study Second Old}}\n', '@article{a, title={Study Second}}\n'],
  ] as const) {
    const round2 = mkBibRound(2, bText, r2Text);
    const turnCtx = {
      baselineFiles: new Map([['refs.bib', bText]]),
      turnInputFiles: new Map([['refs.bib', r1Text]]),
      shiftedInputFiles: new Set(['refs.bib']),
    };
    assert.deepEqual(
      [...matchDeclaredEdits([{ file: 'refs.bib', removed: 'Old' }], round2, new Map([['refs.bib', r2Text]]), turnCtx)],
      [round2.units[0].id],
      `genuine ${label} adjacent to surviving rename must still link`,
    );
  }

  // Pass 19 Finding 2: Appending a new entry `b` while removing a reverted DOI from `a`
  // must still refine shared entry `a` independently so unchanged header `@article{a, year=`
  // cannot match `c001`.
  const adjInsBase = '@article{a, year={2020}}\n';
  const adjInsR1 = '@article{a, year={2021}, doi={10.1234/fake}}\n';
  const adjInsR2 = '@article{a, year={2021}}\n@article{b, year={2022}}\n';
  const adjInsRound2 = mkBibRound(2, adjInsBase, adjInsR2);
  const adjInsCtx = {
    baselineFiles: new Map([['refs.bib', adjInsBase]]),
    turnInputFiles: new Map([['refs.bib', adjInsR1]]),
    shiftedInputFiles: new Set(['refs.bib']),
  };
  assert.deepEqual(
    [...matchDeclaredEdits([{ file: 'refs.bib', removed: '@article{a, year=' }], adjInsRound2, new Map([['refs.bib', adjInsR2]]), adjInsCtx)],
    [],
    'unchanged header beside an appended bibliography entry must not claim c001',
  );
  assert.deepEqual(
    [...matchDeclaredEdits([{ file: 'refs.bib', removed: '10.1234/fake' }], adjInsRound2, new Map([['refs.bib', adjInsR2]]), adjInsCtx)],
    [],
    'reverted DOI removal beside an appended bibliography entry must not claim c001',
  );

  // Pass 20 Finding 1: Reverted word strictly inside a surviving replacement (`Original` -> `New draft Title` -> `New Title`)
  // must not claim the replacement for either ordinary or worker-generated declarations.
  const intBase = '@article{a, title={Original}}\n';
  const intR1 = '@article{a, title={New draft Title}}\n';
  const intR2 = '@article{a, title={New Title}}\n';
  const intRound2 = mkBibRound(2, intBase, intR2);
  const intWorker = declaredLinksFromDiff(1, { 'refs.bib': intR1 }, { 'refs.bib': intR2 })[0]?.edits ?? [];
  const intCtx = {
    baselineFiles: new Map([['refs.bib', intBase]]),
    turnInputFiles: new Map([['refs.bib', intR1]]),
    shiftedInputFiles: new Set(['refs.bib']),
  };
  assert.deepEqual(
    [...matchDeclaredEdits([{ file: 'refs.bib', removed: 'draft' }], intRound2, new Map([['refs.bib', intR2]]), intCtx)],
    [],
    'reverted interior word inside a surviving replacement must not claim it (ordinary)',
  );
  assert.deepEqual(
    [...matchDeclaredEdits(intWorker, intRound2, new Map([['refs.bib', intR2]]), intCtx)],
    [],
    'reverted interior word inside a surviving replacement must not claim it (worker)',
  );

  // Pass 20 Finding 2: Genuine baseline punctuation deletion (`First: Study` -> `Second: Study` -> `Second Study`)
  // must retain attribution for both ordinary and worker declarations.
  const punctBase = '@article{a, title={First: Study}}\n';
  const punctR1 = '@article{a, title={Second: Study}}\n';
  const punctR2 = '@article{a, title={Second Study}}\n';
  const punctRound2 = mkBibRound(2, punctBase, punctR2);
  const punctWorker = declaredLinksFromDiff(1, { 'refs.bib': punctR1 }, { 'refs.bib': punctR2 })[0]?.edits ?? [];
  const punctCtx = {
    baselineFiles: new Map([['refs.bib', punctBase]]),
    turnInputFiles: new Map([['refs.bib', punctR1]]),
    shiftedInputFiles: new Set(['refs.bib']),
  };
  assert.deepEqual(
    [...matchDeclaredEdits([{ file: 'refs.bib', removed: 'Second:' }], punctRound2, new Map([['refs.bib', punctR2]]), punctCtx)],
    [punctRound2.units[0].id],
    'genuine baseline colon deletion must retain attribution (ordinary)',
  );
  assert.deepEqual(
    [...matchDeclaredEdits(punctWorker, punctRound2, new Map([['refs.bib', punctR2]]), punctCtx)],
    [punctRound2.units[0].id],
    'genuine baseline colon deletion must retain attribution (worker)',
  );

  // Pass 20 Finding 3: Same-line adjacent bibliography entry insertion must still refine shared entry `a`
  // so unchanged header `@article{a, year=` cannot match `c001`.
  const sameLineR2 = '@article{a, year={2021}} @article{b, year={2022}}\n';
  const sameLineRound2 = mkBibRound(2, adjInsBase, sameLineR2);
  assert.deepEqual(
    [...matchDeclaredEdits([{ file: 'refs.bib', removed: '@article{a, year=' }], sameLineRound2, new Map([['refs.bib', sameLineR2]]), adjInsCtx)],
    [],
    'unchanged header beside a same-line appended bibliography entry must not claim c001',
  );

  // Pass 21 Finding 1: Disjoint intra-line restores (title + volume restored around surviving year edit)
  // must emit separate changed spans in `declaredLinksFromDiff` for both single-line and multiline entries.
  for (const [layout, bText, r1Text, r2Text] of [
    [
      'single-line',
      '@article{a, title={Original}, year={2020}, volume={1}}\n',
      '@article{a, title={Draft}, year={2021}, volume={2}}\n',
      '@article{a, title={Original}, year={2021}, volume={1}}\n',
    ],
    [
      'multiline',
      '@article{a,\n title={Original},\n year={2020},\n volume={1}\n}\n',
      '@article{a,\n title={Draft},\n year={2021},\n volume={2}\n}\n',
      '@article{a,\n title={Original},\n year={2021},\n volume={1}\n}\n',
    ],
  ] as const) {
    const round2 = mkBibRound(2, bText, r2Text);
    const worker = declaredLinksFromDiff(1, { 'refs.bib': r1Text }, { 'refs.bib': r2Text })[0]?.edits ?? [];
    assert.ok(worker.length >= 2, `${layout} disjoint restores should produce separate worker edits`);
    const turnCtx = {
      baselineFiles: new Map([['refs.bib', bText]]),
      turnInputFiles: new Map([['refs.bib', r1Text]]),
      shiftedInputFiles: new Set(['refs.bib']),
    };
    assert.deepEqual(
      [...matchDeclaredEdits(worker, round2, new Map([['refs.bib', r2Text]]), turnCtx)],
      [],
      `${layout} worker diff restoring title and volume around surviving year must not claim c001`,
    );
  }

  // Pass 21 Finding 2: Partially overlapping bibliography entry lines (`@article{a, ...} @article{b,\n year={2022}}`)
  // must still resolve character ranges and reject unchanged header `@article{a, year=`.
  const partialOverlapR2 = '@article{a, year={2021}} @article{b,\n year={2022}}\n';
  const partialOverlapRound2 = mkBibRound(2, adjInsBase, partialOverlapR2);
  assert.deepEqual(
    [...matchDeclaredEdits([{ file: 'refs.bib', removed: '@article{a, year=' }], partialOverlapRound2, new Map([['refs.bib', partialOverlapR2]]), adjInsCtx)],
    [],
    'unchanged header beside a partially overlapping multiline appended entry must not claim c001',
  );

  // Pass 22 Finding 1: Reordering / shifting bibliography fields (`year={2020}, volume={1}` ->
  // `title={Draft}, year={2021}` -> `year={2021}, volume={1}`) must align shared field `year={2021}`
  // instead of pairing `Draft` with `2021`, for both single-line and multiline entries.
  for (const [layout, bText, r1Text, r2Text] of [
    [
      'single-line',
      '@article{a, year={2020}, volume={1}}\n',
      '@article{a, title={Draft}, year={2021}}\n',
      '@article{a, year={2021}, volume={1}}\n',
    ],
    [
      'multiline',
      '@article{a,\n year={2020},\n volume={1}\n}\n',
      '@article{a,\n title={Draft},\n year={2021}\n}\n',
      '@article{a,\n year={2021},\n volume={1}\n}\n',
    ],
  ] as const) {
    const round2 = mkBibRound(2, bText, r2Text);
    const worker = declaredLinksFromDiff(1, { 'refs.bib': r1Text }, { 'refs.bib': r2Text })[0]?.edits ?? [];
    const turnCtx = {
      baselineFiles: new Map([['refs.bib', bText]]),
      turnInputFiles: new Map([['refs.bib', r1Text]]),
      shiftedInputFiles: new Set(['refs.bib']),
    };
    assert.deepEqual(
      [...matchDeclaredEdits(worker, round2, new Map([['refs.bib', r2Text]]), turnCtx)],
      [],
      `${layout} worker diff removing Draft and restoring volume around shifted year={2021} must not claim c001`,
    );
  }

  // Pass 22 Finding 2: Partial-entry replacement hunk where entry `a`'s header line is unchanged
  // outside the hunk and entry `b` is appended on `a`'s closing line must refine `a`'s tail so
  // unchanged `title={Original}` (or restored `title={Original}`) cannot claim `c001`.
  const partialTailBase = '@article{a,\n title={Original}, year={2020}}\n';
  const partialTailR1 = '@article{a,\n title={Draft}, year={2020}}\n';
  const partialTailR2 = '@article{a,\n title={Original}, year={2020}} @article{b,\n year={2022}}\n';
  const partialTailRound = mkBibRound(1, partialTailBase, partialTailR2);
  assert.deepEqual(
    [...matchDeclaredEdits([{ file: 'refs.bib', text: 'title={Original}' }], partialTailRound, new Map([['refs.bib', partialTailR2]]))],
    [],
    'unchanged field in a partial-entry hunk beside appended entry b must not claim c001',
  );
  const partialTailWorker = declaredLinksFromDiff(1, { 'refs.bib': partialTailR1 }, { 'refs.bib': '@article{a,\n title={Original}, year={2020}}\n' })[0]?.edits ?? [];
  assert.deepEqual(
    [...matchDeclaredEdits(
      partialTailWorker,
      partialTailRound,
      new Map([['refs.bib', partialTailR2]]),
      {
        baselineFiles: new Map([['refs.bib', partialTailBase]]),
        turnInputFiles: new Map([['refs.bib', partialTailR1]]),
        shiftedInputFiles: new Set(['refs.bib']),
      },
    )],
    [],
    'restored title in a partial-entry hunk beside appended entry b must not claim c001',
  );

  // Pass 23 Finding 1: Restoring field order (`volume={1}, year={2020}` -> `year={2021}, volume={1}`
  // -> `volume={1}, year={2021}`) must not claim the surviving year change (single-line and multiline).
  for (const [layout, bText, r1Text, r2Text] of [
    [
      'single-line',
      '@article{a, volume={1}, year={2020}}\n',
      '@article{a, year={2021}, volume={1}}\n',
      '@article{a, volume={1}, year={2021}}\n',
    ],
    [
      'multiline',
      '@article{a,\n volume={1},\n year={2020}\n}\n',
      '@article{a,\n year={2021},\n volume={1}\n}\n',
      '@article{a,\n volume={1},\n year={2021}\n}\n',
    ],
    [
      'multiline-trailing-commas',
      '@article{a,\n volume={1},\n year={2020},\n}\n',
      '@article{a,\n year={2021},\n volume={1},\n}\n',
      '@article{a,\n volume={1},\n year={2021},\n}\n',
    ],
  ] as const) {
    const round2 = mkBibRound(2, bText, r2Text);
    const worker = declaredLinksFromDiff(1, { 'refs.bib': r1Text }, { 'refs.bib': r2Text })[0]?.edits ?? [];
    const turnCtx = {
      baselineFiles: new Map([['refs.bib', bText]]),
      turnInputFiles: new Map([['refs.bib', r1Text]]),
      shiftedInputFiles: new Set(['refs.bib']),
    };
    assert.deepEqual(
      [...matchDeclaredEdits(worker, round2, new Map([['refs.bib', r2Text]]), turnCtx)],
      [],
      `${layout} field-order restore must not claim surviving year change`,
    );
  }

  // Pass 24 Finding 2: Moving a field (`year={2021}`) between two entries with identical key sequence
  // (`a`, `b`) must partition entries by key and produce attributable edits for both entries.
  const moveFieldBase = '@article{a, title={Old}}\n@article{b, title={B}, year={2021}}\n';
  const moveFieldNext = '@article{a, title={Old}, year={2021}}\n@article{b, title={B}}\n';
  const moveFieldRound = mkBibRound(1, moveFieldBase, moveFieldNext);
  const moveFieldWorker = declaredLinksFromDiff(1, { 'refs.bib': moveFieldBase }, { 'refs.bib': moveFieldNext })[0]?.edits ?? [];
  assert.ok(moveFieldWorker.length >= 2, 'moving a field between two entries must produce edits for both entries');
  assert.deepEqual(
    [...matchDeclaredEdits(moveFieldWorker, moveFieldRound, new Map([['refs.bib', moveFieldNext]]))].sort(),
    moveFieldRound.units.map(u => u.id).sort(),
    'moving a field between two entries must attribute to both modified units',
  );

  // Pass 24 Finding 3: A reordered volume/year line alongside a separate title change (separated by
  // an unchanged journal line) must preserve the empty refinement on the reordered line so unchanged
  // `year={2020}` cannot claim `c001`.
  const emptyRefBase = '@article{a,\n volume={1}, year={2020},\n journal={Science},\n title={Old}\n}\n';
  const emptyRefNext = '@article{a,\n year={2020}, volume={1},\n journal={Science},\n title={New}\n}\n';
  const emptyRefRound = mkBibRound(1, emptyRefBase, emptyRefNext);
  assert.deepEqual(
    [...matchDeclaredEdits([{ file: 'refs.bib', text: 'year={2020}' }], emptyRefRound, new Map([['refs.bib', emptyRefNext]]))],
    [],
    'unchanged year in a reordered line alongside a separate title change must not claim c001',
  );

  // Pass 23 Finding 2: Worker diffs must align entries by key before comparing fields so removing
  // preceding entry `x` (year 2010) while restoring `a`'s title never pairs `2010` with `a`'s `2021`.
  const crossEntryBase = '@article{a, title={Original}, year={2020}}\n';
  const crossEntryR1 = '@article{x, title={Draft}, year={2010}}\n@article{a, title={Temporary}, year={2021}}\n';
  const crossEntryR2 = '@article{a, title={Original}, year={2021}}\n';
  const crossEntryRound2 = mkBibRound(2, crossEntryBase, crossEntryR2);
  const crossEntryWorker = declaredLinksFromDiff(1, { 'refs.bib': crossEntryR1 }, { 'refs.bib': crossEntryR2 })[0]?.edits ?? [];
  assert.deepEqual(
    [...matchDeclaredEdits(
      crossEntryWorker,
      crossEntryRound2,
      new Map([['refs.bib', crossEntryR2]]),
      {
        baselineFiles: new Map([['refs.bib', crossEntryBase]]),
        turnInputFiles: new Map([['refs.bib', crossEntryR1]]),
        shiftedInputFiles: new Set(['refs.bib']),
      },
    )],
    [],
    'removing preceding entry x while restoring entry a title must not align x.year with a.year',
  );

  // Pass 23 Finding 3: Partial-entry prefix before entry headers on BOTH sides must be refined
  // independently so inserting entry `c` between `a` and `b` does not credit unchanged `title={Original}`.
  const midInsBase = '@article{a,\n title={Original}, year={2020}} @article{b, year={2022}}\n';
  const midInsNext = '@article{a,\n title={Original}, year={2020}} @article{c, year={2021}} @article{b, year={2022}}\n';
  const midInsRound = mkBibRound(1, midInsBase, midInsNext);
  assert.deepEqual(
    [...matchDeclaredEdits([{ file: 'refs.bib', text: 'title={Original}' }], midInsRound, new Map([['refs.bib', midInsNext]]))],
    [],
    'inserting entry c between partial-entry a and entry b must not credit unchanged title={Original}',
  );

  // Pass 25 Finding 1: `@string` macro dependencies must not break whole-file physical entry partitioning
  // during trailing-comma multiline field reordering.
  const macroReordBase = '@string{jml = "Journal of ML"}\n@article{a,\n journal=jml,\n volume={1},\n year={2020},\n}\n';
  const macroReordR1 = '@string{jml = "Journal of ML"}\n@article{a,\n journal=jml,\n year={2021},\n volume={1},\n}\n';
  const macroReordR2 = '@string{jml = "Journal of ML"}\n@article{a,\n journal=jml,\n volume={1},\n year={2021},\n}\n';
  const macroReordRound2 = mkBibRound(2, macroReordBase, macroReordR2);
  const macroReordWorker = declaredLinksFromDiff(1, { 'refs.bib': macroReordR1 }, { 'refs.bib': macroReordR2 })[0]?.edits ?? [];
  assert.deepEqual(
    [...matchDeclaredEdits(
      macroReordWorker,
      macroReordRound2,
      new Map([['refs.bib', macroReordR2]]),
      {
        baselineFiles: new Map([['refs.bib', macroReordBase]]),
        turnInputFiles: new Map([['refs.bib', macroReordR1]]),
        shiftedInputFiles: new Set(['refs.bib']),
      },
    )],
    [],
    'restoring field order in a @string macro entry with trailing commas must not claim surviving year change',
  );

  // Pass 25 Finding 2: Moving a field from entry `b` into a partial first entry `a` (whose unchanged
  // `@article{a,` header falls outside the unit slice) must partition `a`'s tail from `b` so both
  // worker edits and explicit `year={2021}` match `c001`.
  const partialMoveBase = '@article{a,\n title={Old}}\n@article{b, title={B}, year={2021}}\n';
  const partialMoveNext = '@article{a,\n title={Old}, year={2021}}\n@article{b, title={B}}\n';
  const partialMoveRound = mkBibRound(1, partialMoveBase, partialMoveNext);
  const partialMoveWorker = declaredLinksFromDiff(1, { 'refs.bib': partialMoveBase }, { 'refs.bib': partialMoveNext })[0]?.edits ?? [];
  assert.deepEqual(
    [...matchDeclaredEdits(partialMoveWorker, partialMoveRound, new Map([['refs.bib', partialMoveNext]]))].sort(),
    partialMoveRound.units.map(u => u.id).sort(),
    'worker moving year={2021} from entry b into partial first entry a must match c001',
  );
  assert.deepEqual(
    [...matchDeclaredEdits([{ file: 'refs.bib', text: 'year={2021}' }], partialMoveRound, new Map([['refs.bib', partialMoveNext]]))],
    [partialMoveRound.units[0].id],
    'explicit year={2021} moved from entry b into partial first entry a must match c001',
  );

  // Pass 25 Finding 3: Reordering fields alongside multiline values (`journal =\n {Science}` -> `{Nature}`,
  // and Hayagriva multiline `author:` list) must preserve the changed value in both worker and explicit matches.
  const mlBibBase = '@article{a,\n title={Old},\n year={2020},\n journal =\n {Science}\n}\n';
  const mlBibNext = '@article{a,\n year={2020},\n title={Old},\n journal =\n {Nature}\n}\n';
  const mlBibRound = mkBibRound(1, mlBibBase, mlBibNext);
  const mlBibWorker = declaredLinksFromDiff(1, { 'refs.bib': mlBibBase }, { 'refs.bib': mlBibNext })[0]?.edits ?? [];
  assert.ok(mlBibWorker.length >= 1, 'reordered entry with multiline BibTeX value change must emit worker edits');
  assert.deepEqual(
    [...matchDeclaredEdits(mlBibWorker, mlBibRound, new Map([['refs.bib', mlBibNext]]))],
    [mlBibRound.units[0].id],
    'worker diff for reordered entry with multiline journal value change must match c001',
  );
  assert.deepEqual(
    [...matchDeclaredEdits([{ file: 'refs.bib', text: 'Nature' }], mlBibRound, new Map([['refs.bib', mlBibNext]]))],
    [mlBibRound.units[0].id],
    'explicit Nature in reordered entry with multiline journal value change must match c001',
  );
  const mlHayBase = 'a:\n  type: article\n  title: Old\n  year: 2020\n  author:\n    - Alice\n';
  const mlHayNext = 'a:\n  type: article\n  year: 2020\n  title: Old\n  author:\n    - Bob\n';
  const mlHayRepo = {
    changedFiles: () => ['refs.yml'],
    blobs: (rev: string) => ({ 'refs.yml': Buffer.from(rev === 'old' ? mlHayBase : mlHayNext) }),
  } as unknown as Parameters<typeof diffUnits>[0];
  const mlHayUnits = diffUnits(mlHayRepo, 'old', 'new');
  const mlHayRound: NoteRound = { round: 1, before: 'hb1', after: 'ha1', units: mlHayUnits, sections: [], loose: mlHayUnits.map(u => ({ kind: 'change', units: [u.id] })) };
  const mlHayWorker = declaredLinksFromDiff(1, { 'refs.yml': mlHayBase }, { 'refs.yml': mlHayNext })[0]?.edits ?? [];
  assert.ok(mlHayWorker.length >= 1, 'reordered Hayagriva entry with multiline author list change must emit worker edits');
  assert.deepEqual(
    [...matchDeclaredEdits(mlHayWorker, mlHayRound, new Map([['refs.yml', mlHayNext]]))],
    [mlHayUnits[0].id],
    'worker diff for reordered Hayagriva entry with multiline author list change must match c001',
  );
  assert.deepEqual(
    [...matchDeclaredEdits([{ file: 'refs.yml', text: 'Bob' }], mlHayRound, new Map([['refs.yml', mlHayNext]]))],
    [mlHayUnits[0].id],
    'explicit Bob in reordered Hayagriva entry with multiline author list change must match c001',
  );

  // Pass 26 Finding 1: Hayagriva block scalar with comma (`author: Smith, Alice`) must not truncate
  // at the comma and break reorder detection when moving `date: 2021` below `author`.
  const hayCommaBase = 'a:\n  type: article\n  author: Smith, Alice\n  date: 2020\n';
  const hayCommaR1 = 'a:\n  type: article\n  date: 2021\n  author: Smith, Alice\n';
  const hayCommaR2 = 'a:\n  type: article\n  author: Smith, Alice\n  date: 2021\n';
  const hayCommaRepo = {
    changedFiles: () => ['refs.yml'],
    blobs: (rev: string) => ({ 'refs.yml': Buffer.from(rev === 'old' ? hayCommaBase : hayCommaR2) }),
  } as unknown as Parameters<typeof diffUnits>[0];
  const hayCommaUnits = diffUnits(hayCommaRepo, 'old', 'new');
  const hayCommaRound2: NoteRound = { round: 2, before: 'hc1', after: 'hc2', units: hayCommaUnits, sections: [], loose: hayCommaUnits.map(u => ({ kind: 'change', units: [u.id] })) };
  const hayCommaWorker = declaredLinksFromDiff(1, { 'refs.yml': hayCommaR1 }, { 'refs.yml': hayCommaR2 })[0]?.edits ?? [];
  assert.deepEqual(
    [...matchDeclaredEdits(
      hayCommaWorker,
      hayCommaRound2,
      new Map([['refs.yml', hayCommaR2]]),
      {
        baselineFiles: new Map([['refs.yml', hayCommaBase]]),
        turnInputFiles: new Map([['refs.yml', hayCommaR1]]),
        shiftedInputFiles: new Set(['refs.yml']),
      },
    )],
    [],
    'moving date: 2021 below Hayagriva author: Smith, Alice must not claim surviving 2020 -> 2021 change',
  );

  // Pass 26 Finding 2: Reordering complete bibliography entries `[a, b]` -> `[b, a]` must not
  // credit earlier edits in `a` (both BibTeX and Hayagriva).
  const reordBibBase = '@article{a, year={2020}}\n@article{b, year={2019}}\n';
  const reordBibR1 = '@article{a, year={2021}}\n@article{b, year={2019}}\n';
  const reordBibR2 = '@article{b, year={2019}}\n@article{a, year={2021}}\n';
  const reordBibRound2 = mkBibRound(2, reordBibBase, reordBibR2);
  const reordBibWorker = declaredLinksFromDiff(1, { 'refs.bib': reordBibR1 }, { 'refs.bib': reordBibR2 })[0]?.edits ?? [];
  assert.deepEqual(
    [...matchDeclaredEdits(
      reordBibWorker,
      reordBibRound2,
      new Map([['refs.bib', reordBibR2]]),
      {
        baselineFiles: new Map([['refs.bib', reordBibBase]]),
        turnInputFiles: new Map([['refs.bib', reordBibR1]]),
        shiftedInputFiles: new Set(['refs.bib']),
      },
    )],
    [],
    'reordering BibTeX entries [a, b] -> [b, a] must not claim earlier year edit in a',
  );
  const reordHayBase = 'a:\n  type: article\n  date: 2020\nb:\n  type: article\n  date: 2019\n';
  const reordHayR1 = 'a:\n  type: article\n  date: 2021\nb:\n  type: article\n  date: 2019\n';
  const reordHayR2 = 'b:\n  type: article\n  date: 2019\na:\n  type: article\n  date: 2021\n';
  const reordHayRepo = {
    changedFiles: () => ['refs.yml'],
    blobs: (rev: string) => ({ 'refs.yml': Buffer.from(rev === 'old' ? reordHayBase : reordHayR2) }),
  } as unknown as Parameters<typeof diffUnits>[0];
  const reordHayUnits = diffUnits(reordHayRepo, 'old', 'new');
  const reordHayRound2: NoteRound = { round: 2, before: 'rh1', after: 'rh2', units: reordHayUnits, sections: [], loose: reordHayUnits.map(u => ({ kind: 'change', units: [u.id] })) };
  const reordHayWorker = declaredLinksFromDiff(1, { 'refs.yml': reordHayR1 }, { 'refs.yml': reordHayR2 })[0]?.edits ?? [];
  assert.deepEqual(
    [...matchDeclaredEdits(
      reordHayWorker,
      reordHayRound2,
      new Map([['refs.yml', reordHayR2]]),
      {
        baselineFiles: new Map([['refs.yml', reordHayBase]]),
        turnInputFiles: new Map([['refs.yml', reordHayR1]]),
        shiftedInputFiles: new Set(['refs.yml']),
      },
    )],
    [],
    'reordering Hayagriva entries [a, b] -> [b, a] must not claim earlier date edit in a',
  );

  // Pass 26 Finding 3: Explicit `text` declaration containing unchanged Round 1 context alongside
  // a Round 2 restore (`year={2021}, volume={1}` when Round 2 only restored `volume` to `1`)
  // must be clamped to the actual Round 2 diff and not claim the surviving year change.
  const expBase = '@article{a, year={2020}, volume={1}}\n';
  const expR1 = '@article{a, year={2021}, volume={2}}\n';
  const expR2 = '@article{a, year={2021}, volume={1}}\n';
  const expRound2 = mkBibRound(2, expBase, expR2);
  assert.deepEqual(
    [...matchDeclaredEdits(
      [{ file: 'refs.bib', text: 'year={2021}, volume={1}' }],
      expRound2,
      new Map([['refs.bib', expR2]]),
      {
        baselineFiles: new Map([['refs.bib', expBase]]),
        turnInputFiles: new Map([['refs.bib', expR1]]),
        shiftedInputFiles: new Set(['refs.bib']),
      },
    )],
    [],
    'explicit text declaration including unchanged year={2021} alongside restored volume={1} must not claim surviving year change',
  );

  // Pass 27 Finding 1: Integration test through `taskNoteResults` verifying that Round 2 ordinary
  // `text`-only declarations also load turnContext and run `projectTurnAdded`.
  const p27Root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-pass27-'));
  try {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: p27Root, encoding: 'utf8' }).trim();
    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    fs.writeFileSync(path.join(p27Root, 'refs.bib'), expBase);
    git('add', 'refs.bib'); git('commit', '-qm', 'base');
    const c0 = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(p27Root, 'refs.bib'), expR1);
    git('add', 'refs.bib'); git('commit', '-qm', 'r1');
    const c1 = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(p27Root, 'refs.bib'), expR2);
    git('add', 'refs.bib'); git('commit', '-qm', 'r2');
    const c2 = git('rev-parse', 'HEAD');
    const p27R1 = { ...mkBibRound(1, expBase, expR1), before: c0, after: c1 };
    const p27R2 = { ...mkBibRound(2, expBase, expR2), before: c0, after: c2 };
    const p27Client = {
      url: 'pass27-text-turnctx',
      get: async (route: string) => {
        if (route.endsWith('/rounds/1')) return p27R1;
        if (route.endsWith('/rounds/2')) return p27R2;
        return { latest: 2, closed: false, decisions: { [p27R2.units[0].id]: 'pending' } };
      },
    } as unknown as ReviewClient;
    const p27Task = { id: 't-p27', name: 't-p27', worktree: p27Root, status: 'reviewing', review: { round: 2 } } as Task;
    const p27Items: TimelineItem[] = [
      { id: 'u1', taskId: p27Task.id, type: 'user', text: '', createdAt: 1, meta: { notes: [{ id: 'n-year', where: 'refs.bib', quote: '2020', comment: 'Update year.' }] } },
      { id: 'u2', taskId: p27Task.id, type: 'user', text: '', createdAt: 3, meta: { notes: [{ id: 'n-vol', where: 'refs.bib', quote: 'volume={2}', comment: 'Restore volume.' }] } },
    ];
    const p27Runs: Run[] = [
      { id: 'u1', taskId: p27Task.id, requestKey: 'u1', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 1, noteLinks: [{ note: 1, edits: [{ file: 'refs.bib', text: 'year={2021}' }] }] },
      { id: 'u2', taskId: p27Task.id, requestKey: 'u2', prompt: '', status: 'completed', createdAt: 3, finishedAt: 4, reviewRound: 2, noteLinks: [{ note: 1, edits: [{ file: 'refs.bib', text: 'year={2021}, volume={1}' }] }] },
    ];
    const p27Results = await taskNoteResults(p27Task, p27Items, p27Runs, p27Client);
    assert.deepEqual(p27Results[1].changes, [], 'taskNoteResults must clamp Round 2 text-only declaration via turnContext and not match surviving year change');
  } finally {
    fs.rmSync(p27Root, { recursive: true, force: true });
  }

  // Pass 27 Finding 2: Multiline Hayagriva flow mapping (`a: {type: article,\n  date: 2021, author: Alice}`)
  // must respect flow-mapping context so commas still separate fields on continuation lines.
  const flowBase = 'a: {type: article,\n  date: 2020, author: Alice}\n';
  const flowR1 = 'a: {type: article,\n  date: 2021, author: Alice}\n';
  const flowR2 = 'a: {type: article,\n  author: Alice, date: 2021}\n';
  const flowRepo = {
    changedFiles: () => ['refs.yml'],
    blobs: (rev: string) => ({ 'refs.yml': Buffer.from(rev === 'old' ? flowBase : flowR2) }),
  } as unknown as Parameters<typeof diffUnits>[0];
  const flowUnits = diffUnits(flowRepo, 'old', 'new');
  const flowRound2: NoteRound = { round: 2, before: 'fl1', after: 'fl2', units: flowUnits, sections: [], loose: flowUnits.map(u => ({ kind: 'change', units: [u.id] })) };
  const flowWorker = declaredLinksFromDiff(1, { 'refs.yml': flowR1 }, { 'refs.yml': flowR2 })[0]?.edits ?? [];
  assert.deepEqual(flowWorker, [], 'swapping fields on a multiline Hayagriva flow-mapping continuation line must emit zero worker edits');
  assert.deepEqual(
    [...matchDeclaredEdits(
      flowWorker,
      flowRound2,
      new Map([['refs.yml', flowR2]]),
      {
        baselineFiles: new Map([['refs.yml', flowBase]]),
        turnInputFiles: new Map([['refs.yml', flowR1]]),
        shiftedInputFiles: new Set(['refs.yml']),
      },
    )],
    [],
    'swapping fields in multiline Hayagriva flow mapping must not claim surviving date edit',
  );

  // Pass 27 Finding 3: Reordering complete bibliography entries separated by an unchanged comment,
  // `@comment{foo}`, or `@string{x="x"}` must still emit zero ops and not claim earlier edits.
  for (const sep of ['% section', '@comment{foo}', '@string{x="x"}']) {
    const sepBase = `@article{a, year={2020}}\n${sep}\n@article{b, year={2019}}\n`;
    const sepR1 = `@article{a, year={2021}}\n${sep}\n@article{b, year={2019}}\n`;
    const sepR2 = `@article{b, year={2019}}\n${sep}\n@article{a, year={2021}}\n`;
    const sepRound2 = mkBibRound(2, sepBase, sepR2);
    const sepWorker = declaredLinksFromDiff(1, { 'refs.bib': sepR1 }, { 'refs.bib': sepR2 })[0]?.edits ?? [];
    assert.deepEqual(sepWorker, [], `reordering entries separated by ${sep} must emit zero worker edits`);
    assert.deepEqual(
      [...matchDeclaredEdits(
        sepWorker,
        sepRound2,
        new Map([['refs.bib', sepR2]]),
        {
          baselineFiles: new Map([['refs.bib', sepBase]]),
          turnInputFiles: new Map([['refs.bib', sepR1]]),
          shiftedInputFiles: new Set(['refs.bib']),
        },
      )],
      [],
      `reordering entries separated by ${sep} must not claim earlier year edit`,
    );
  }

  // Pass 28 Finding 1: Reordering three entries while replacing or inserting multiple intervening
  // comment separators must emit separate ops per gap and never absorb unchanged middle entry `b`.
  for (const [label, bText, r1Text, r2Text] of [
    [
      'replaced-separators',
      '@article{a, year={2018}}\n% old1\n@article{b, year={2020}}\n% old2\n@article{c, year={2019}}\n',
      '@article{a, year={2018}}\n% old1\n@article{b, year={2021}}\n% old2\n@article{c, year={2019}}\n',
      '@article{c, year={2019}}\n% new1\n@article{b, year={2021}}\n% new2\n@article{a, year={2018}}\n',
    ],
    [
      'inserted-separators',
      '@article{a, year={2018}}\n@article{b, year={2020}}\n@article{c, year={2019}}\n',
      '@article{a, year={2018}}\n@article{b, year={2021}}\n@article{c, year={2019}}\n',
      '@article{c, year={2019}}\n% new1\n@article{b, year={2021}}\n% new2\n@article{a, year={2018}}\n',
    ],
  ] as const) {
    const round2 = mkBibRound(2, bText, r2Text);
    const turnCtx = {
      baselineFiles: new Map([['refs.bib', bText]]),
      turnInputFiles: new Map([['refs.bib', r1Text]]),
      shiftedInputFiles: new Set(['refs.bib']),
    };
    assert.deepEqual(
      [...matchDeclaredEdits([{ file: 'refs.bib', text: 'year={2021}' }], round2, new Map([['refs.bib', r2Text]]), turnCtx)],
      [],
      `${label}: unchanged entry b between two changed separators must not match Round 2 year={2021}`,
    );
  }

  // Pass 28 Finding 2: Single-quoted Hayagriva flow values containing commas (and doubled apostrophes)
  // must stay intact so reordering flow-map fields emits zero edits and does not claim earlier author edits.
  const sqBase = "a: {type: article,\n  author: 'O''Brien, Bob', date: 2021}\n";
  const sqR1 = "a: {type: article,\n  author: 'O''Brien, Alice', date: 2021}\n";
  const sqR2 = "a: {type: article,\n  date: 2021, author: 'O''Brien, Alice'}\n";
  const sqRepo = {
    changedFiles: () => ['refs.yml'],
    blobs: (rev: string) => ({ 'refs.yml': Buffer.from(rev === 'old' ? sqBase : sqR2) }),
  } as unknown as Parameters<typeof diffUnits>[0];
  const sqUnits = diffUnits(sqRepo, 'old', 'new');
  const sqRound2: NoteRound = { round: 2, before: 'sq1', after: 'sq2', units: sqUnits, sections: [], loose: sqUnits.map(u => ({ kind: 'change', units: [u.id] })) };
  const sqWorker = declaredLinksFromDiff(1, { 'refs.yml': sqR1 }, { 'refs.yml': sqR2 })[0]?.edits ?? [];
  assert.deepEqual(sqWorker, [], 'reordering single-quoted Hayagriva flow scalar with comma must emit zero worker edits');
  assert.deepEqual(
    [...matchDeclaredEdits(
      sqWorker,
      sqRound2,
      new Map([['refs.yml', sqR2]]),
      {
        baselineFiles: new Map([['refs.yml', sqBase]]),
        turnInputFiles: new Map([['refs.yml', sqR1]]),
        shiftedInputFiles: new Set(['refs.yml']),
      },
    )],
    [],
    'reordering single-quoted Hayagriva flow scalar with comma must not claim surviving author edit',
  );

  // Pass 29 Findings 1 & 2: Single-quoted YAML fields with trailing `# comment` and double-quoted
  // YAML fields containing escaped `\"` quotes must keep reorder detection intact.
  for (const [label, bText, r1Text, r2Text] of [
    [
      'single-quoted-with-comment',
      "a:\n  type: article\n  title: 'Old Model' # keep\n  date: 2021\n",
      "a:\n  type: article\n  title: 'New Model' # keep\n  date: 2021\n",
      "a:\n  type: article\n  date: 2021\n  title: 'New Model' # keep\n",
    ],
    [
      'escaped-double-quotes',
      'a:\n  type: article\n  title: "The \\"Old\\" Model"\n  date: 2021\n',
      'a:\n  type: article\n  title: "The \\"New\\" Model"\n  date: 2021\n',
      'a:\n  type: article\n  date: 2021\n  title: "The \\"New\\" Model"\n',
    ],
  ] as const) {
    const repo = {
      changedFiles: () => ['refs.yml'],
      blobs: (rev: string) => ({ 'refs.yml': Buffer.from(rev === 'old' ? bText : r2Text) }),
    } as unknown as Parameters<typeof diffUnits>[0];
    const units = diffUnits(repo, 'old', 'new');
    const round2: NoteRound = { round: 2, before: `p29-${label}-1`, after: `p29-${label}-2`, units, sections: [], loose: units.map(u => ({ kind: 'change', units: [u.id] })) };
    const worker = declaredLinksFromDiff(1, { 'refs.yml': r1Text }, { 'refs.yml': r2Text })[0]?.edits ?? [];
    assert.deepEqual(worker, [], `${label}: reordering must emit zero worker edits`);
    assert.deepEqual(
      [...matchDeclaredEdits(
        worker,
        round2,
        new Map([['refs.yml', r2Text]]),
        {
          baselineFiles: new Map([['refs.yml', bText]]),
          turnInputFiles: new Map([['refs.yml', r1Text]]),
          shiftedInputFiles: new Set(['refs.yml']),
        },
      )],
      [],
      `${label}: reordering must not claim surviving Round 1 title change`,
    );
  }

  // Pass 30 Findings 1, 2 & 3: Standalone comments between fields (YAML `#` & BibTeX `%`),
  // multiline YAML plain and `>-`/`|-` block scalars, and quoted delimiters inside YAML flow
  // collections (`{value: 'New } Model', short: 'Short'}`) must preserve reorder detection.
  for (const [label, file, bText, r1Text, r2Text, explicitText] of [
    [
      'yaml-standalone-comment',
      'refs.yml',
      "a:\n  type: article\n  title: 'Old Model'\n  # year\n  date: 2021\n",
      "a:\n  type: article\n  title: 'New Model'\n  # year\n  date: 2021\n",
      "a:\n  type: article\n  # year\n  date: 2021\n  title: 'New Model'\n",
      "title: 'New Model'",
    ],
    [
      'bib-standalone-comment',
      'refs.bib',
      '@article{a,\n  title={Old Model},\n  % year\n  year={2021},\n}\n',
      '@article{a,\n  title={New Model},\n  % year\n  year={2021},\n}\n',
      '@article{a,\n  % year\n  year={2021},\n  title={New Model},\n}\n',
      'title={New Model}',
    ],
    [
      'yaml-multiline-plain',
      'refs.yml',
      'a:\n  type: article\n  title: Old\n    Model\n  date: 2021\n',
      'a:\n  type: article\n  title: New\n    Model\n  date: 2021\n',
      'a:\n  type: article\n  date: 2021\n  title: New\n    Model\n',
      'title: New\n    Model',
    ],
    [
      'yaml-folded-block-scalar',
      'refs.yml',
      'a:\n  type: article\n  title: >-\n    New Model\n  date: 2020\n',
      'a:\n  type: article\n  title: >-\n    New Model\n  date: 2021\n',
      'a:\n  type: article\n  date: 2021\n  title: >-\n    New Model\n',
      'date: 2021',
    ],
    [
      'yaml-quoted-delim-in-flow',
      'refs.yml',
      "a:\n  type: article\n  title: {value: 'Old } Model', short: 'Short'} # keep\n  date: 2021\n",
      "a:\n  type: article\n  title: {value: 'New } Model', short: 'Short'} # keep\n  date: 2021\n",
      "a:\n  type: article\n  date: 2021\n  title: {value: 'New } Model', short: 'Short'} # keep\n",
      "'New } Model'",
    ],
    // Pass 31 Findings 1–5: Apostrophes/quotes in plain YAML flow values, multiple consecutive
    // standalone comments, inline comments on YAML entry headers, indentless YAML sequences,
    // and quoted YAML field names.
    [
      'yaml-flow-apostrophe',
      'refs.yml',
      "a:\n  type: article\n  title: {value: Old Year's Model, short: Short}\n  date: 2021\n",
      "a:\n  type: article\n  title: {value: New Year's Model, short: Short}\n  date: 2021\n",
      "a:\n  type: article\n  date: 2021\n  title: {value: New Year's Model, short: Short}\n",
      "New Year's Model",
    ],
    [
      'bib-multi-standalone-comments',
      'refs.bib',
      '@article{a,\n  title={Old Model},\n  % year\n  % source\n  year={2021},\n}\n',
      '@article{a,\n  title={New Model},\n  % year\n  % source\n  year={2021},\n}\n',
      '@article{a,\n  % year\n  % source\n  year={2021},\n  title={New Model},\n}\n',
      'title={New Model}',
    ],
    [
      'yaml-entry-header-comment',
      'refs.yml',
      'a: # paper\n  type: article\n  title: Old Model\n  date: 2021\n',
      'a: # paper\n  type: article\n  title: New Model\n  date: 2021\n',
      'a: # paper\n  type: article\n  date: 2021\n  title: New Model\n',
      'title: New Model',
    ],
    [
      'yaml-indentless-sequence',
      'refs.yml',
      'a:\n  type: article\n  title: Old Model\n  author:\n  - Smith, Alice\n',
      'a:\n  type: article\n  title: New Model\n  author:\n  - Smith, Alice\n',
      'a:\n  type: article\n  author:\n  - Smith, Alice\n  title: New Model\n',
      'title: New Model',
    ],
    [
      'yaml-quoted-field-name',
      'refs.yml',
      'a:\n  type: article\n  "title": Old Model\n  date: 2021\n',
      'a:\n  type: article\n  "title": New Model\n  date: 2021\n',
      'a:\n  type: article\n  date: 2021\n  "title": New Model\n',
      '"title": New Model',
    ],
  ] as const) {
    const repo = {
      changedFiles: () => [file],
      blobs: (rev: string) => ({ [file]: Buffer.from(rev === 'old' ? bText : r2Text) }),
    } as unknown as Parameters<typeof diffUnits>[0];
    const units = diffUnits(repo, 'old', 'new');
    const round2: NoteRound = { round: 2, before: `p30-${label}-1`, after: `p30-${label}-2`, units, sections: [], loose: units.map(u => ({ kind: 'change', units: [u.id] })) };
    const worker = declaredLinksFromDiff(1, { [file]: r1Text }, { [file]: r2Text })[0]?.edits ?? [];
    assert.deepEqual(worker, [], `${label}: reordering must emit zero worker edits`);
    assert.deepEqual(
      [...matchDeclaredEdits(
        [{ file, text: explicitText }],
        round2,
        new Map([[file, r2Text]]),
        {
          baselineFiles: new Map([[file, bText]]),
          turnInputFiles: new Map([[file, r1Text]]),
          shiftedInputFiles: new Set([file]),
        },
      )],
      [],
      `${label}: explicit declaration for surviving Round 1 change must not match on reorder-only Round 2`,
    );
  }

  // Pass 32 Findings 1–3: Genuine YAML edits (quoted field names, flow subfields, nested url dates),
  // same-line `@string` macro edits, and inline/trailing YAML `#` & BibTeX `%` comment edits must
  // all emit worker edits and match under both worker and shifted-round explicit declarations.
  for (const [label, file, bText, r1Text, r2Text, explicitText] of [
    [
      'yaml-quoted-field-edit',
      'refs.yml',
      'a:\n  type: article\n  "title": Base\n  date: 2020\n',
      'a:\n  type: article\n  "title": Old\n  date: 2021\n',
      'a:\n  type: article\n  date: 2021\n  "title": New\n',
      '"title": New',
    ],
    [
      'yaml-flow-short-edit',
      'refs.yml',
      'a:\n  type: article\n  title: {value: Model, short: Base}\n  date: 2020\n',
      'a:\n  type: article\n  title: {value: Model, short: Old}\n  date: 2021\n',
      'a:\n  type: article\n  date: 2021\n  title: {value: Model, short: New}\n',
      'short: New',
    ],
    [
      'yaml-nested-url-date-edit',
      'refs.yml',
      'a:\n  type: article\n  title: Same\n  url:\n    value: https://example.com\n    date: 2020-01-01\n',
      'a:\n  type: article\n  title: Same\n  url:\n    value: https://example.com\n    date: 2021-01-01\n',
      'a:\n  type: article\n  title: Same\n  url:\n    value: https://example.com\n    date: 2022-02-02\n',
      'date: 2022-02-02',
    ],
    [
      'bib-sameline-macro-edit',
      'refs.bib',
      '@article{a,title={Same}} @string{x="Base"}\n@article{b,title=x}\n',
      '@article{a,title={Same}} @string{x="Old"}\n@article{b,title=x}\n',
      '@article{a,title={Same}} @string{x="New"}\n@article{b,title=x}\n',
      '@string{x="New"}',
    ],
    [
      'yaml-inline-comment-edit',
      'refs.yml',
      'a:\n  type: article\n  title: Same # Base\n  date: 2020\n',
      'a:\n  type: article\n  title: Same # Old\n  date: 2021\n',
      'a:\n  type: article\n  date: 2021\n  title: Same # New\n',
      '# New',
    ],
    [
      'bib-trailing-comment-edit',
      'refs.bib',
      '@article{a,\n  title={Same},\n  year={2020},\n} % Base\n',
      '@article{a,\n  title={Same},\n  year={2021},\n} % Old\n',
      '@article{a,\n  title={Same},\n  year={2021},\n} % New\n',
      '% New',
    ],
  ] as const) {
    const repo = {
      changedFiles: () => [file],
      blobs: (rev: string) => ({ [file]: Buffer.from(rev === 'old' ? bText : r2Text) }),
    } as unknown as Parameters<typeof diffUnits>[0];
    const units = diffUnits(repo, 'old', 'new');
    const round2: NoteRound = { round: 2, before: `p32-${label}-1`, after: `p32-${label}-2`, units, sections: [], loose: units.map(u => ({ kind: 'change', units: [u.id] })) };
    const worker = declaredLinksFromDiff(1, { [file]: r1Text }, { [file]: r2Text })[0]?.edits ?? [];
    assert.ok(worker.length > 0, `${label}: genuine edit must emit worker edits`);
    const ctx = {
      baselineFiles: new Map([[file, bText]]),
      turnInputFiles: new Map([[file, r1Text]]),
      shiftedInputFiles: new Set([file]),
    };
    assert.deepEqual(
      [...matchDeclaredEdits(worker, round2, new Map([[file, r2Text]]), ctx)],
      ['c001'],
      `${label}: worker edit must match c001`,
    );
    assert.deepEqual(
      [...matchDeclaredEdits([{ file, text: explicitText }], round2, new Map([[file, r2Text]]), ctx)],
      ['c001'],
      `${label}: explicit edit must match c001`,
    );
  }

  // Pass 33 Findings 1 & 2: Percent-encoded `%` inside a preceding same-line entry's URL must not
  // hide subsequent entries on that line, and deleting/inserting a neighbor entry next to an
  // unchanged `@string` macro (or header comment + macro) must not reattribute the macro's Round 1 edit.
  for (const [label, bText, r1Text, r2Text, explicitText, expectWorkerMatches, expectExplicitMatches] of [
    [
      'bib-percent-url-sameline-reorder',
      '@book{a,url={https://example.org/a%20b}} @article{b,title={Old},year={2020}}\n',
      '@book{a,url={https://example.org/a%20b}} @article{b,title={New},year={2020}}\n',
      '@book{a,url={https://example.org/a%20b}} @article{b,year={2020},title={New}}\n',
      'title={New}',
      [],
      [],
    ],
    [
      'bib-neighbor-delete-unchanged-macro',
      '@string{x="Old"} @article{b,title=x}\n',
      '@book{a,title={Same}} @string{x="New"} @article{b,title=x}\n',
      '@string{x="New"} @article{b,title=x}\n',
      '@string{x="New"}',
      [],
      [],
    ],
    [
      'bib-comment-neighbor-delete-unchanged-macro',
      '% hdr\n@string{x="Old"}\n@article{b,title=x}\n',
      '% hdr\n@book{a,title={Same}}\n@string{x="New"}\n@article{b,title=x}\n',
      '% hdr\n@string{x="New"}\n@article{b,title=x}\n',
      '@string{x="New"}',
      [],
      [],
    ],
    [
      'bib-neighbor-delete-plus-macro-edit',
      '@string{x="Base"} @article{b,title=x}\n',
      '@book{a,title={Same}} @string{x="Old"} @article{b,title=x}\n',
      '@string{x="New"} @article{b,title=x}\n',
      '@string{x="New"}',
      ['c001'],
      ['c001'],
    ],
    // Pass 34 Finding 1: Reordering unchanged macro/comment/entry groups must pair moved
    // gap items order-independently (respecting duplicates) without claiming surviving Round 1 edits.
    [
      'bib-swapped-macro-entry-groups',
      '@string{y="Else"}\n@book{b,title=y}\n@string{x="Old"}\n@article{a,title=x}\n',
      '@string{x="New"}\n@article{a,title=x}\n@string{y="Else"}\n@book{b,title=y}\n',
      '@string{y="Else"}\n@book{b,title=y}\n@string{x="New"}\n@article{a,title=x}\n',
      '@string{x="New"}',
      [],
      [],
    ],
    [
      'bib-swapped-comment-entry-groups',
      '% sec-b\n@book{b,title={B}}\n% sec-a\n@article{a,title={Old}}\n',
      '% sec-a\n@article{a,title={New}}\n% sec-b\n@book{b,title={B}}\n',
      '% sec-b\n@book{b,title={B}}\n% sec-a\n@article{a,title={New}}\n',
      '% sec-a',
      [],
      [],
    ],
    [
      'bib-swapped-atcomment-entry-groups',
      '@comment{sec-b}\n@book{b,title={B}}\n@comment{sec-a}\n@article{a,title={Old}}\n',
      '@comment{sec-a}\n@article{a,title={New}}\n@comment{sec-b}\n@book{b,title={B}}\n',
      '@comment{sec-b}\n@book{b,title={B}}\n@comment{sec-a}\n@article{a,title={New}}\n',
      '@comment{sec-a}',
      [],
      [],
    ],
    [
      'bib-swapped-macro-groups-plus-genuine-edit',
      '@string{y="Else"}\n@book{b,title=y}\n@string{x="Base"}\n@article{a,title=x}\n',
      '@string{x="Old"}\n@article{a,title=x}\n@string{y="Else"}\n@book{b,title=y}\n',
      '@string{y="Else"}\n@book{b,title=y}\n@string{x="New"}\n@article{a,title=x}\n',
      '@string{x="New"}',
      ['c001'],
      ['c001'],
    ],
    // Pass 35 Findings 1 & 2: Duplicate comments must prefer canceling occurrences with matching
    // neighboring entries before global cancellation, and macro-only `.bib` files must also cancel
    // reordered unchanged `@string` definitions.
    [
      'bib-dup-comment-neighbor-edit',
      '% sec-b\n@book{b,title={B}}\n% Old\n@article{a,title={A}}\n% New\n',
      '% Old\n@article{a,title={A}}\n% sec-b\n@book{b,title={B}}\n% New\n',
      '% sec-b\n@book{b,title={B}}\n% New\n@article{a,title={A}}\n% New\n',
      '% New\n@article{a,title={A}}\n',
      ['c001'],
      ['c001'],
    ],
    [
      'bib-macro-only-file-reorder',
      '@string{y="Else"}\n@string{x="Old"}\n',
      '@string{x="New"}\n@string{y="Else"}\n',
      '@string{y="Else"}\n@string{x="New"}\n',
      '@string{x="New"}',
      [],
      [],
    ],
    [
      'bib-macro-only-file-reorder-plus-edit',
      '@string{y="Else"}\n@string{x="Base"}\n',
      '@string{x="Old"}\n@string{y="Else"}\n',
      '@string{y="Else"}\n@string{x="New"}\n',
      '@string{x="New"}',
      ['c001'],
      ['c001'],
    ],
    // Pass 36 Finding 1: Duplicate items sharing both neighboring entry IDs (same gap) must
    // preserve local sequence order via `opcodes` before unordered bucket cancellation, so
    // reverting the first comment never claims a surviving change on the trailing duplicate,
    // and genuinely editing the first comment still matches `c001`.
    [
      'bib-same-gap-dup-comment-negative',
      '% New\n@string{y="Else"}\n% Base\n',
      '% Old\n@string{y="Else"}\n% New\n',
      '% New\n@string{y="Else"}\n% New\n',
      '@string{y="Else"}\n% New\n',
      [],
      [],
    ],
    [
      'bib-same-gap-dup-comment-positive',
      '% Base\n@string{y="Else"}\n% New\n',
      '% Old\n@string{y="Else"}\n% New\n',
      '% New\n@string{y="Else"}\n% New\n',
      '% New\n@string{y="Else"}\n',
      ['c001'],
      ['c001'],
    ],
    // Pass 37 Finding 1: Named `@string` macros retain stable identity even when their value
    // changes in the same turn, and LCS tie-breaking prefers local position for duplicate
    // comments separated by a changed comment or macro.
    [
      'bib-changed-string-dup-comment-negative',
      '% New\n@string{y="Else"}\n% Base\n@article{a,title={Title}}\n',
      '% Old\n@string{y="Other"}\n% New\n@article{a,title={Title}}\n',
      '% New\n@string{y="Else"}\n% New\n@article{a,title={Title}}\n',
      '@string{y="Else"}\n% New\n@article{a,title={Title}}\n',
      [],
      [],
    ],
    [
      'bib-changed-string-dup-comment-positive',
      '% Base\n@string{y="Else"}\n% New\n@article{a,title={Title}}\n',
      '% Old\n@string{y="Other"}\n% New\n@article{a,title={Title}}\n',
      '% New\n@string{y="Else"}\n% New\n@article{a,title={Title}}\n',
      '% New\n@string{y="Else"}\n',
      ['c001'],
      ['c001'],
    ],
    [
      'bib-changed-comment-sep-dup-comment-negative',
      '% New\n% Else\n% Base\n@article{a,title={Title}}\n',
      '% Old\n% Other\n% New\n@article{a,title={Title}}\n',
      '% New\n% Else\n% New\n@article{a,title={Title}}\n',
      '% Else\n% New\n@article{a,title={Title}}\n',
      [],
      [],
    ],
    [
      'bib-changed-comment-sep-dup-comment-positive',
      '% Base\n% Else\n% New\n@article{a,title={Title}}\n',
      '% Old\n% Other\n% New\n@article{a,title={Title}}\n',
      '% New\n% Else\n% New\n@article{a,title={Title}}\n',
      '% New\n% Else\n',
      ['c001'],
      ['c001'],
    ],
    // Pass 38 Finding 1: Joint global DP optimization over monotonic LCS duplicate matches
    // aligns three-occurrence duplicate comments separated by changed `@comment`/`%` blocks.
    [
      'bib-three-dup-comment-atcomment-negative',
      '% New\n@comment{Else}\n% Base\n% After\n% New\n@article{a,title={Title}}\n',
      '% Old\n@comment{Other}\n% New\n% Before\n% New\n@article{a,title={Title}}\n',
      '% New\n@comment{Else}\n% New\n% After\n% New\n@article{a,title={Title}}\n',
      '@comment{Else}\n% New\n% After\n',
      [],
      [],
    ],
    [
      'bib-three-dup-comment-atcomment-positive',
      '% Base\n@comment{Else}\n% New\n% After\n% New\n@article{a,title={Title}}\n',
      '% Old\n@comment{Other}\n% New\n% Before\n% New\n@article{a,title={Title}}\n',
      '% New\n@comment{Else}\n% New\n% After\n% New\n@article{a,title={Title}}\n',
      '% New\n@comment{Else}\n',
      ['c001'],
      ['c001'],
    ],
    [
      'bib-three-dup-comment-plain-positive',
      '% Base\n% Else\n% New\n% After\n% New\n@article{a,title={Title}}\n',
      '% Old\n% Other\n% New\n% Before\n% New\n@article{a,title={Title}}\n',
      '% New\n% Else\n% New\n% After\n% New\n@article{a,title={Title}}\n',
      '% New\n% Else\n',
      ['c001'],
      ['c001'],
    ],
    // Pass 39 Finding 1: Positional DP costs must be bounded within intervals delimited by
    // unique unchanged anchors (`% Anchor`), so appending/prepending unrelated comments outside
    // the anchor never skews duplicate matches inside it.
    [
      'bib-anchor-appended-comments-negative',
      '% New\n% Else\n% Base\n% After\n% New\n% Anchor\n% Extra one\n% Extra two\n% Extra three\n@article{a,title={Title}}\n',
      '% New\n% Other\n% New\n% Before\n% Old\n% Anchor\n@article{a,title={Title}}\n',
      '% New\n% Else\n% New\n% After\n% New\n% Anchor\n% Extra one\n% Extra two\n% Extra three\n@article{a,title={Title}}\n',
      '% Else\n% New\n% After\n',
      [],
      [],
    ],
    [
      'bib-anchor-appended-comments-positive',
      '% New\n% Else\n% New\n% After\n% Base\n% Anchor\n% Extra one\n% Extra two\n% Extra three\n@article{a,title={Title}}\n',
      '% New\n% Other\n% New\n% Before\n% Old\n% Anchor\n@article{a,title={Title}}\n',
      '% New\n% Else\n% New\n% After\n% New\n% Anchor\n% Extra one\n% Extra two\n% Extra three\n@article{a,title={Title}}\n',
      '% After\n% New\n% Anchor\n',
      ['c001'],
      ['c001'],
    ],
    [
      'bib-anchor-prepended-comments-positive',
      '% Extra one\n% Extra two\n% Extra three\n% Anchor\n% New\n% Else\n% New\n% After\n% Base\n@article{a,title={Title}}\n',
      '% Anchor\n% New\n% Other\n% New\n% Before\n% Old\n@article{a,title={Title}}\n',
      '% Extra one\n% Extra two\n% Extra three\n% Anchor\n% New\n% Else\n% New\n% After\n% New\n@article{a,title={Title}}\n',
      '% After\n% New\n@article{a,title={Title}}\n',
      ['c001'],
      ['c001'],
    ],
    // Pass 40 Finding 1: Reordered duplicate bucket matching must also use anchor-local
    // distance so appending comments after `% Anchor` never flips line 7 attribution to line 3.
    [
      'bib-reordered-dup-anchor-appended-negative',
      '% A\n% B\n% Base\n% C\n% X\n% Y\n% New\n% Anchor\n% E1\n% E2\n% E3\n% E4\n% E5\n% E6\n% E7\n% E8\n@article{a,title={Title}}\n',
      '% X\n% Y\n% New\n% A\n% B\n% C\n% Old\n% Anchor\n@article{a,title={Title}}\n',
      '% A\n% B\n% New\n% C\n% X\n% Y\n% New\n% Anchor\n% E1\n% E2\n% E3\n% E4\n% E5\n% E6\n% E7\n% E8\n@article{a,title={Title}}\n',
      '% B\n% New\n% C\n',
      [],
      [],
    ],
    [
      'bib-reordered-dup-anchor-appended-positive',
      '% A\n% B\n% New\n% C\n% X\n% Y\n% Base\n% Anchor\n% E1\n% E2\n% E3\n% E4\n% E5\n% E6\n% E7\n% E8\n@article{a,title={Title}}\n',
      '% X\n% Y\n% New\n% A\n% B\n% C\n% Old\n% Anchor\n@article{a,title={Title}}\n',
      '% A\n% B\n% New\n% C\n% X\n% Y\n% New\n% Anchor\n% E1\n% E2\n% E3\n% E4\n% E5\n% E6\n% E7\n% E8\n@article{a,title={Title}}\n',
      '% Y\n% New\n% Anchor\n',
      ['c001'],
      ['c001'],
    ],
    // Pass 41 Finding 1: Prefer candidates crossing fewer unique anchors before cross-anchor
    // duplicates, so adding `% New` + 8 comments after `% Anchor` never steals line 3's match.
    [
      'bib-reordered-dup-after-anchor-appended-negative',
      '% A\n% B\n% Base\n% C\n% X\n% Y\n% New\n% Anchor\n% New\n% E1\n% E2\n% E3\n% E4\n% E5\n% E6\n% E7\n% E8\n@article{a,title={Title}}\n',
      '% X\n% Y\n% New\n% A\n% B\n% C\n% Old\n% Anchor\n@article{a,title={Title}}\n',
      '% A\n% B\n% New\n% C\n% X\n% Y\n% New\n% Anchor\n% New\n% E1\n% E2\n% E3\n% E4\n% E5\n% E6\n% E7\n% E8\n@article{a,title={Title}}\n',
      '% B\n% New\n% C\n',
      [],
      [],
    ],
    [
      'bib-reordered-dup-after-anchor-appended-positive',
      '% A\n% B\n% New\n% C\n% X\n% Y\n% Base\n% Anchor\n% New\n% E1\n% E2\n% E3\n% E4\n% E5\n% E6\n% E7\n% E8\n@article{a,title={Title}}\n',
      '% X\n% Y\n% New\n% A\n% B\n% C\n% Old\n% Anchor\n@article{a,title={Title}}\n',
      '% A\n% B\n% New\n% C\n% X\n% Y\n% New\n% Anchor\n% New\n% E1\n% E2\n% E3\n% E4\n% E5\n% E6\n% E7\n% E8\n@article{a,title={Title}}\n',
      '% Y\n% New\n% Anchor\n',
      ['c001'],
      ['c001'],
    ],
  ] as const) {
    const file = 'refs.bib';
    const repo = {
      changedFiles: () => [file],
      blobs: (rev: string) => ({ [file]: Buffer.from(rev === 'old' ? bText : r2Text) }),
    } as unknown as Parameters<typeof diffUnits>[0];
    const units = diffUnits(repo, 'old', 'new');
    const round2: NoteRound = { round: 2, before: `p33-${label}-1`, after: `p33-${label}-2`, units, sections: [], loose: units.map(u => ({ kind: 'change', units: [u.id] })) };
    const worker = declaredLinksFromDiff(1, { [file]: r1Text }, { [file]: r2Text })[0]?.edits ?? [];
    const ctx = {
      baselineFiles: new Map([[file, bText]]),
      turnInputFiles: new Map([[file, r1Text]]),
      shiftedInputFiles: new Set([file]),
    };
    assert.deepEqual(
      [...matchDeclaredEdits(worker, round2, new Map([[file, r2Text]]), ctx)],
      [...expectWorkerMatches],
      `${label}: worker attribution mismatch`,
    );
    assert.deepEqual(
      [...matchDeclaredEdits([{ file, text: explicitText }], round2, new Map([[file, r2Text]]), ctx)],
      [...expectExplicitMatches],
      `${label}: explicit attribution mismatch`,
    );
  }
});
