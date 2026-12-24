import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { parseLatexLog, sortProblems, unwrapLog } from '../src/latex-log.ts';
import { gzipSync } from 'node:zlib';
import { projectNote, readPdf, type TextSpan } from '../src/web/playground/compiler.ts';
import { parseSyncTeX } from '../src/web/playground/synctex.ts';
import { createPlaygroundData, PlaygroundDownloadRequired, projectId } from '../src/web/playground/data.ts';
import type { SourceSave, SourceFile, RepositoryFiles, Annotation, Manuscript, Snapshot, Task, TimelineItem, NoteResult, NoteOptions, GitStatus, GitHistory, GitDiff, GitOverview } from '../src/shared.ts';
import { AGENT_IDS } from '../src/shared.ts';
import { replayDuration } from '../src/web/playground/replay.ts';
const base = `/projects/${projectId}`;
const pages: [number, number][] = [[612, 792], [612, 792]];
function setup(now?: () => number, pending?: Promise<void>) {
  const text: TextSpan[][] = [[
    { str: 'one', rect: [0.1, 0.1, 0.15, 0.12] },
    { str: 'workspace', rect: [0.155, 0.1, 0.25, 0.12] },
    { str: '.', rect: [0.25, 0.1, 0.26, 0.12] },
    { str: 'one', rect: [0.6, 0.2, 0.65, 0.22] },
    { str: 'workspace', rect: [0.66, 0.2, 0.75, 0.22] },
    { str: '.', rect: [0.75, 0.2, 0.76, 0.22] },
    { str: 'your', rect: [0.8, 0.2, 0.85, 0.22] },
    { str: 'own', rect: [0.1, 0.3, 0.15, 0.32] },
    { str: 'project', rect: [0.16, 0.3, 0.25, 0.32] },
  ]];
  let cancelled = 0;
  const values = new Map<string, string>();
  const storage = { keys: () => [...values.keys()], getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
  return { storage, cancelled: () => cancelled, api: createPlaygroundData(storage, 'test', 'paper-hash', pages, now, () => ({
    async compile() { if (pending) await pending; return { document: { key: 'compiled', text, blob: new Blob(), pages: pages.slice(0, 1), sync: null }, log: '', error: undefined }; },
    async warmup() {}, cancel() { cancelled++; }, dispose() {},
  })) };
}
const note = { key: 'paper-hash', page: 0, rect: [0.1, 0.2, 0.4, 0.3], comment: 'Clarify this claim.', quote: 'Example text', kind: 'point' };
test('example annotations select short phrases, a single symbol and a table cell', async () => {
  const { api } = setup();
  const { annotations } = await api<Manuscript>(`${base}/manuscript`);
  assert.equal(annotations.find(note => note.id === 'note-equation')?.quote.normalize('NFKC'), 'W');
  assert.equal(annotations.find(note => note.id === 'note-claim')?.quote, 'The author decides.');
  assert.equal(annotations.find(note => note.id === 'note-table')?.quote, 'zero');
  for (const note of annotations) {
    assert.ok(note.quote.split(' ').length <= 6, `${note.id} must quote only the selected phrase`);
    for (const rect of note.rects || [note.rect]) assert.ok(rect[2] - rect[0] < 0.25, `${note.id} must not highlight a whole line`);
  }
});
test('playground notes survive reload, editing, deletion and undo without a server', async () => {
  const { api, storage } = setup();
  const created = await api<Annotation>(`${base}/annotations`, note);
  assert.equal(created.source, null);
  assert.equal(created.kind, 'point');
  await api(`${base}/annotations/${created.id}`, { comment: 'Add evidence.' });
  const purple = await api<Annotation>(`${base}/annotations/${created.id}`, { group: 'purple' });
  assert.equal(purple.group, 'purple'); assert.equal(purple.comment, 'Add evidence.');
  await assert.rejects(api(`${base}/annotations/${created.id}`, { group: 'unknown' }));
  const single = await api<Annotation>(`${base}/annotations/${created.id}`, { group: null });
  assert.equal(single.group, undefined); assert.equal(single.quote, created.quote);
  const reload = createPlaygroundData(storage, 'new-version', 'paper-hash', pages);
  assert.equal((await reload<Manuscript>(`${base}/manuscript`)).annotations.find(note => note.id === created.id)?.comment, 'Add evidence.');
  await reload(`${base}/annotations/${created.id}/delete`, {});
  assert.equal((await reload<Manuscript>(`${base}/manuscript`)).annotations.length, 7);
  const restored = await reload<{ annotations: Annotation[] }>(`${base}/annotations/${created.id}/restore`, {});
  assert.equal(restored.annotations.at(-1)?.id, created.id);
  assert.equal((await createPlaygroundData(storage, 'test', 'new-pdf-hash', pages)<Manuscript>(`${base}/manuscript`)).annotations.length, 7);
});
test('unsupported actions cannot create, delete, or run the sample tasks', async () => {
  const { api } = setup();
  const before = await api<Snapshot>('/state');
  assert.equal(before.tasks.length, 3);
  for (const task of before.tasks) {
    assert.equal(task.status, 'reviewing');
    assert.ok((await api<{ items: unknown[] }>(`/tasks/${task.id}/items`)).items.length);
    if (task.mode === 'review') assert.ok((await api<{ notes: unknown[] }>(`/tasks/${task.id}/ai-review`)).notes.length);
    else {
      const round = await api<import('../engine/src/types.ts').RoundDetail>(`/playground-reviews/${task.id}/rounds/1`);
      assert.ok(round.units.length);
      const blocks = [...round.sections.flatMap(section => section.blocks), ...round.loose].filter(block => block.kind === 'change');
      const visible = new Set(blocks.flatMap(block => block.before.length || block.after.length ? block.units : []));
      assert.ok(blocks.every(block => block.before.length || block.after.length || !block.units.every(id => visible.has(id))), 'no empty duplicate source cards');
    }
  }
  for (const route of ['/tasks', `/tasks/${before.tasks[0].id}/messages`, `/tasks/${before.tasks[0].id}/delete`, '/projects/open', '/unknown-future-route']) {
    await assert.rejects(api(route, { instructions: 'Run this' }), PlaygroundDownloadRequired);
  }
  await assert.rejects(api('/unknown-future-route'), PlaygroundDownloadRequired);
  assert.deepEqual(await api('/state'), before);
  before.tasks.length = 0;
  assert.equal((await api<Snapshot>('/state')).tasks.length, 3, 'callers cannot mutate the fixture');
});
test('the demo offers every supported agent and persists model controls without running tasks', async () => {
  const { api, storage } = setup();
  const before = await api<Snapshot>('/state');
  assert.deepEqual(Object.keys(before.runtimes!), AGENT_IDS);
  const astra = before.runtimes!.codex!.models.find(model => model.isDefault)!;
  assert.equal(astra.id, 'gpt-6-astra');
  assert.equal(astra.defaultEffort, 'xhigh');
  assert.ok(astra.efforts.includes('ultra'));
  assert.deepEqual(astra.serviceTiers, ['priority']);
  const route = '/tasks/example-clarity/model';
  const permissions = '/tasks/example-clarity/permissions';
  await api(permissions, { permissions: 'full' });
  await api(route, { model: 'gpt-6.1-terra', effort: 'ultra', serviceTier: 'priority' });
  const reloaded = createPlaygroundData(storage, 'test', 'paper-hash', pages);
  const changed = (await reloaded<Snapshot>('/state')).tasks.find(task => task.id === 'example-clarity')!;
  assert.deepEqual([changed.model, changed.effort, changed.serviceTier], ['gpt-6.1-terra', 'ultra', 'priority']);
  assert.equal(changed.status, 'reviewing');
  assert.equal(changed.permissions, 'full');
  await assert.rejects(reloaded(permissions, { permissions: 'made-up' }), /Invalid demo permissions/);
  assert.equal(changed.review?.counts.pending, 2);
  assert.equal((await reloaded<Manuscript>(`${base}/manuscript`)).annotations.length, 7);
  for (const input of [{ model: 'made-up', effort: 'high' }, { model: astra.id, effort: 'made-up' }, { model: astra.id, effort: 'xhigh', serviceTier: 'made-up' }]) await assert.rejects(reloaded(route, input), /Invalid demo model/);
  await reloaded('/playground/reset', {});
  const reset = (await reloaded<Snapshot>('/state')).tasks.find(task => task.id === 'example-clarity')!;
  assert.deepEqual([reset.model, reset.effort, reset.serviceTier], [astra.id, 'xhigh', 'default']);
  assert.equal(reset.permissions, 'workspace');
});
test('blocked storage, corrupted records, invalid pages and cancelled writes are safe', async () => {
  const broken = { getItem() { throw Error('blocked'); }, setItem() { throw Error('full'); } };
  const api = createPlaygroundData(broken, 'test', 'paper-hash', pages);
  await api(`${base}/annotations`, note);
  assert.equal((await api<Manuscript>(`${base}/manuscript`)).annotations.length, 8);
  for (const page of [-1, pages.length, 0.5]) await assert.rejects(api(`${base}/annotations`, { ...note, page }), /location/);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(api(`${base}/annotations`, note, controller.signal), { name: 'AbortError' });
  const corrupt = createPlaygroundData({ getItem: () => '[null,{},42]', setItem() {} }, 'test', 'paper-hash', pages);
  assert.equal((await corrupt<Manuscript>(`${base}/manuscript`)).annotations.length, 7);
});

test('real diff decisions persist across frames, count toward task progress, and undo in order', async () => {
  const { api, storage } = setup();
  const review = '/playground-reviews/example-clarity';
  const frame = createPlaygroundData(storage, 'test', 'paper-hash', pages);
  await frame(review + '/decide', { id: 'a', round: 1, action: 'accept', changes: ['c001'] });
  let task = (await api<Snapshot>('/state')).tasks.find(task => task.id === 'example-clarity')!;
  assert.equal(task.review?.counts.accepted, 1);
  assert.equal(task.review?.counts.pending, 1);
  await frame(review + '/decide', { id: 'c', round: 1, action: 'comment', changes: ['c002'], body: 'Keep this narrower.' });
  const state = await api<{ comments: Record<string, string>; state: string }>(review + '/state');
  assert.equal(state.state, 'revise');
  assert.equal(state.comments.c002, 'Keep this narrower.');
  await assert.rejects(frame(review + '/undo', { id: 'a' }), /latest/);
  await frame(review + '/undo', { id: 'c' });
  await frame(review + '/undo', { id: 'a' });
  task = (await api<Snapshot>('/state')).tasks.find(task => task.id === 'example-clarity')!;
  assert.equal(task.review?.counts.pending, 2);
  await assert.rejects(frame(review + '/decide', { id: 'bad', round: 1, action: 'accept', changes: ['missing'] }), /Invalid/);
});
test('AI suggestions copy to the manuscript once, and reset restores the initial experience', async () => {
  const { api, storage } = setup();
  const copy = '/tasks/example-review/ai-review/suggestion-note-claim/copy';
  await api(copy, {}); await api(copy, {});
  assert.equal((await api<Manuscript>(`${base}/manuscript`)).annotations.length, 8);
  storage.setItem('papilot:review-notes:example-clarity', '{"notes":[{}]}');
  storage.setItem('papilot:draft:example-math', 'Follow up');
  storage.setItem('papilot:new-task', 'My task');
  storage.setItem('papilot:page', 'git');
  storage.setItem(`papilot:commit:${projectId}`, 'Draft commit');
  storage.setItem('papilot:selected-notes', JSON.stringify({ [projectId]: ['note-claim'] }));
  await api('/playground/reset', {});
  assert.equal(storage.getItem('papilot:review-notes:example-clarity'), null);
  assert.equal(storage.getItem('papilot:draft:example-math'), null);
  assert.equal(storage.getItem('papilot:new-task'), null);
  assert.equal(storage.getItem('papilot:page'), null);
  assert.equal(storage.getItem(`papilot:commit:${projectId}`), null);
  assert.equal(storage.getItem('papilot:selected-notes'), null);
  const manuscript = await api<Manuscript>(`${base}/manuscript`);
  assert.equal(manuscript.annotations.length, 7);
  assert.ok(manuscript.annotations.some(note => note.kind === 'delete'));
  assert.ok(manuscript.annotations.some(note => note.stamp));
  assert.equal(new Set(manuscript.annotations.map(note => note.group).filter(Boolean)).size, 4);
});
test('reset survives reload when storage is full and cannot save the seed', async () => {
  const { api, storage } = setup();
  const before = await api<Manuscript>(`${base}/manuscript`);
  for (const note of before.annotations) await api(`${base}/annotations/${note.id}`, { comment: 'x' });
  await api('/playground-reviews/example-clarity/decide', { id: 'accepted', round: 1, action: 'accept', changes: ['c001'] });
  storage.setItem('papilot:new-task', 'My draft');
  storage.setItem('papilot:page', 'git');
  storage.setItem('papilot:theme', 'dark');
  const full = { ...storage, setItem() { throw new DOMException('Storage full', 'QuotaExceededError'); } };
  await createPlaygroundData(full, 'test', 'paper-hash', pages)('/playground/reset', {});
  const reloaded = createPlaygroundData(full, 'test', 'paper-hash', pages);
  assert.deepEqual((await reloaded<Manuscript>(`${base}/manuscript`)).annotations, before.annotations);
  const task = (await reloaded<Snapshot>('/state')).tasks.find(task => task.id === 'example-clarity')!;
  assert.equal(task.review?.counts.pending, 2);
  assert.equal(storage.getItem('papilot:new-task'), null);
  assert.equal(storage.getItem('papilot:page'), null);
  assert.equal(storage.getItem('papilot:theme'), 'dark');
});
test('prepared tasks open once, persist, and link each seeded note to its actual diff', async () => {
  let clock = 1_000_000;
  const { api, storage } = setup(() => clock);
  const plans = (await import('../examples/playground-paper/edits.json', { with: { type: 'json' } })).default.filter(plan => plan.preset);
  for (const plan of plans) {
    const task = await api<Task>('/playground/tasks', { preset: plan.id });
    assert.equal(task.id, plan.id);
    assert.equal(task.status, 'running');
    assert.equal(task.review!.round, null);
    await api('/playground/tasks', { annotations: plan.notes });
    clock += replayDuration;
    assert.ok((await api<Snapshot>('/state')).tasks.find(task => task.id === plan.id)!.review!.counts.pending > 0);
    const { items } = await api<{ items: TimelineItem[] }>(`/tasks/${task.id}/items`);
    assert.deepEqual(items[0].meta!.notes!.map(note => note.id), plan.notes);
    assert.match(items.at(-1)!.text, /no agent was run/);
    const { notes } = await api<{ notes: NoteResult[] }>(`/tasks/${task.id}/note-results`);
    assert.ok(notes.every(note => note.changes.length > 0), task.id + ' notes must link to a real change');
  }
  const reload = createPlaygroundData(storage, 'test', 'paper-hash', pages, () => clock);
  assert.equal((await reload<Snapshot>('/state')).tasks.length, 3 + plans.length);
  assert.equal((await reload<Manuscript>(`${base}/manuscript`)).annotations.length, 7);
  await reload('/playground/reset', {});
  assert.equal((await reload<Snapshot>('/state')).tasks.length, 3);
});
test('prepared note options preview locally and accept only the focused note through the shared journal', async () => {
  let clock = 1_000_000;
  const { api, storage } = setup(() => clock), id = 'example-note-math';
  await api('/playground/tasks', { preset: id }); clock += replayDuration;
  const { notes } = await api<{ notes: NoteResult[] }>(`/tasks/${id}/note-results`);
  assert.equal(notes.length, 2);
  const route = `/tasks/${id}/note-options`, key = notes[0].key;
  const before = await api<Snapshot>('/state');
  const options = await api<NoteOptions>(`${route}?key=${encodeURIComponent(key)}`);
  assert.equal(options.selected, 'current');
  assert.equal(options.locked, undefined);
  const chosen = options.options[0].edits.map(edit => edit.unit);
  assert.deepEqual(chosen, [...new Set(notes[0].changes.flatMap(change => change.units))]);
  const comparison = await api<import('../engine/src/types.ts').RoundDetail>(`${route}/preview?key=${encodeURIComponent(key)}&round=1&option=current`);
  assert.ok(comparison.units.length > chosen.length, 'a focused note still previews the complete prepared comparison');
  assert.equal(comparison.files, `/demo/fixtures/${id}/`);
  await assert.rejects(api(route, { key, round: 1 }), /Select an existing option/, 'review cannot generate new AI alternatives');
  await assert.rejects(api(`${route}?key=missing`), /no linked changes/);
  await assert.rejects(api(`${route}/preview?key=${encodeURIComponent(key)}&round=2&option=current`), /review changed/);
  await assert.rejects(api(route, { key, round: 1, option: 'unprepared', accept: true, id: 'bad' }), /no longer available/);
  assert.deepEqual(await api('/state'), before, 'reads and unsupported alternatives must not change decisions');
  const accepted = await api<NoteOptions>(route, { key, round: 1, option: 'current', accept: true, id: 'note-accept' });
  assert.ok(accepted.locked);
  const reload = createPlaygroundData(storage, 'test', 'paper-hash', pages, () => clock);
  const decisions = (await reload<{ decisions: Record<string, string> }>(`/playground-reviews/${id}/state`)).decisions;
  assert.deepEqual(Object.keys(decisions).filter(unit => decisions[unit] === 'accepted'), chosen);
  assert.ok(notes[1].changes.flatMap(change => change.units).every(unit => decisions[unit] === 'pending'));
  await reload(`/playground-reviews/${id}/undo`, { id: 'note-accept' });
  assert.equal((await reload<NoteOptions>(`${route}?key=${encodeURIComponent(key)}`)).locked, undefined);
  await reload(route, { key, round: 1, option: 'current', reject: true, id: 'note-reject' });
  const rejected = (await reload<{ decisions: Record<string, string> }>(`/playground-reviews/${id}/state`)).decisions;
  assert.deepEqual(Object.keys(rejected).filter(unit => rejected[unit] === 'rejected'), chosen);
  assert.ok(notes[1].changes.flatMap(change => change.units).every(unit => rejected[unit] === 'pending'));
  await reload(`/playground-reviews/${id}/undo`, { id: 'note-reject' });
  assert.equal((await reload<NoteOptions>(`${route}?key=${encodeURIComponent(key)}`)).locked, undefined);
});
test('demo replay reveals progress and streams the answer before publishing the diff, with pause and reload support', async () => {
  let clock = 1_000_000;
  const { api, storage } = setup(() => clock), id = 'example-note-filler';
  await api('/playground/tasks', { preset: id });
  const timeline = (request = api) => request<{ items: TimelineItem[] }>(`/tasks/${id}/items`);
  const task = async (request = api) => (await request<Snapshot>('/state')).tasks.find(task => task.id === id)!;
  assert.deepEqual((await timeline()).items.map(item => item.type), ['user', 'demo-progress']);
  assert.equal((await task()).review!.counts.pending, 0);
  await assert.rejects(api(`/playground-reviews/${id}/rounds/1`), /still preparing/);
  assert.equal((await api<{ notes: NoteResult[] }>(`/tasks/${id}/note-results`)).notes[0].state, 'waiting');
  clock += 1000;
  assert.ok((await timeline()).items[1].detail!.length > 20);
  await api(`/tasks/${id}/interrupt`, {});
  clock += 60_000;
  const reload = createPlaygroundData(storage, 'test', 'paper-hash', pages, () => clock);
  assert.equal((await task(reload)).status, 'interrupted');
  assert.equal((await timeline(reload)).items[1].status, 'paused');
  await reload(`/tasks/${id}/publish`, {});
  clock += 4500;
  assert.equal((await task(reload)).status, 'building');
  assert.ok(!(await timeline(reload)).items.some(item => item.type === 'assistant'));
  clock += 2500;
  const partial = (await timeline(reload)).items.at(-1)!;
  assert.equal(partial.type, 'assistant');
  assert.equal(partial.status, 'inProgress');
  assert.equal((await task(reload)).review!.round, null);
  clock += 2000;
  const answer = (await timeline(reload)).items.at(-1)!;
  assert.equal(answer.status, 'completed');
  assert.ok(answer.text.length > partial.text.length);
  assert.equal((await task(reload)).review!.round, 1);
  await reload(`/playground-reviews/${id}/decide`, { id: 'accept-demo', round: 1, action: 'accept', changes: ['c001'] });
  await reload('/playground/tasks', { preset: id });
  assert.equal((await task(reload)).status, 'running');
  clock += replayDuration;
  assert.equal((await task(reload)).review!.counts.accepted, 1, 'replaying keeps earlier review decisions');
});
test('custom or edited notes cannot silently receive an unrelated prepared edit', async () => {
  const { api } = setup();
  const created = await api<Annotation>(`${base}/annotations`, note);
  await assert.rejects(api('/playground/tasks', { annotations: [created.id] }), PlaygroundDownloadRequired);
  await api(`${base}/annotations/note-filler`, { comment: 'Rewrite the entire section instead.' });
  await assert.rejects(api('/playground/tasks', { annotations: ['note-filler'] }), PlaygroundDownloadRequired);
  await assert.rejects(api('/playground/tasks', { preset: 'made-up' }), PlaygroundDownloadRequired);
  assert.equal((await api<Snapshot>('/state')).tasks.length, 3);
});
test('the editable tour upgrades the old sample repository without losing notes', async () => {
  const { api, storage } = setup();
  const created = await api<Annotation>(base + '/annotations', note);
  const [key] = storage.keys();
  const old = JSON.parse(storage.getItem(key)!);
  old.repository.versions.at(-1).files['main.tex'] = old.repository.working['main.tex'] = 'old sample';
  storage.setItem(key, JSON.stringify(old));
  const reload = createPlaygroundData(storage, 'test', 'paper-hash', pages);
  const manuscript = await reload<Manuscript>(base + '/manuscript');
  assert.ok(manuscript.annotations.some(note => note.id === created.id));
  assert.deepEqual(manuscript.git.files, []);
  assert.equal((await reload<SourceFile>(base + '/manuscript/source')).text, readFileSync('examples/playground-paper/main.tex', 'utf8'));
});

test('the editable tour starts clean, saves against HEAD and resets drafts and PDF state', async () => {
  const { api, storage } = setup(), route = base + '/manuscript', edit = route + '/source';
  const before = await api<Manuscript>(route);
  assert.deepEqual(before.git.files, []);
  const listing = await api<RepositoryFiles>(base + '/files');
  assert.equal(listing.document, 'main.tex');
  assert.deepEqual(listing.files.map(file => file.path), ['main.tex', 'assets/agents.tex', 'references.bib', 'README.md']);
  assert.deepEqual(listing.folders, ['assets']);
  const original = await api<SourceFile>(edit + '?file=main.tex');
  assert.equal(original.text, readFileSync('examples/playground-paper/main.tex', 'utf8'));
  assert.equal(original.base, original.text);
  assert.deepEqual(await api(edit + '/locate', note), { source: null });
  assert.deepEqual(await api(edit + '/place?key=paper-hash&file=main.tex&start=0&end=1'), { place: null });
  const text = original.text.replace('The author decides.', 'The author chooses.');
  const line = text.split('\n').indexOf('The author chooses.');
  const saved = await api<SourceSave>(edit, { ...original, text });
  assert.deepEqual(saved.changed, [line, line + 1]);
  assert.equal(saved.source.base, original.text);
  assert.notEqual(saved.source.revision, original.revision);
  assert.notEqual(saved.tree, before.build.tree);
  await assert.rejects(api(edit, original), /changed/);
  const built = await api<Manuscript>(route);
  assert.equal(built.build.tree, saved.tree);
  assert.equal(built.build.current, true);
  assert.equal(built.build.key, 'compiled');
  assert.deepEqual(built.annotations.find(note => note.id === 'note-claim'), before.annotations.find(note => note.id === 'note-claim'));
  const reloaded = createPlaygroundData(storage, 'test', 'paper-hash', pages);
  assert.equal((await reloaded<SourceFile>(edit + '?file=main.tex')).text, text);
  assert.equal((await reloaded<Manuscript>(route)).build.current, false);
  assert.deepEqual((await reloaded<Manuscript>(route)).annotations, before.annotations);
  const draft = 'papilot:source-draft:playground-paper:main.tex';
  storage.setItem(draft, 'unfinished');
  await api('/playground/reset', {});
  assert.equal(storage.getItem(draft), null);
  assert.deepEqual(await api(route), before);
  assert.deepEqual(await api(edit + '?file=main.tex'), original);
});

test('the initial PDF locates printed text in main.tex without compiling', async () => {
  const { api } = setup(), route = base + '/manuscript/source';
  const { source } = await api<{ source: SourceFile }>(route + '/locate', { ...note, quote: 'The author ‸ decides.' });
  assert.equal(source.file, 'main.tex');
  const line = source.text.split('\n').indexOf('The author decides.');
  assert.deepEqual(source.focus, [line, line + 1]);
  const { source: clicked } = await api<{ source: SourceFile }>(route + '/locate', {
    ...note, quote: 'The author decides. Your manuscript stays, of course, under your',
    word: { text: 'manuscript', context: 'The author decides. Your' },
  });
  assert.deepEqual(clicked.focus, [line + 1, line + 2]);
  assert.deepEqual(await api(route + '/locate', { ...note, key: 'stale', quote: 'The author decides.' }), { source: null });
});

test('a shorter PDF projects nearby and wrapped quotes without moving the stored anchors', async () => {
  const { api, storage } = setup(), route = base + '/manuscript';
  await api(base + '/annotations', { ...note, page: 1, quote: '' });
  const before = await api<Manuscript>(route);
  await editExample(api, 'main.tex', text => text + '% shorter');
  const { annotations } = await api<Manuscript>(route);
  const opening = annotations.find(note => note.id === 'note-opening')!;
  assert.equal(opening.key, 'compiled');
  assert.deepEqual(opening.rect, [0.6, 0.2, 0.76, 0.22]);
  assert.deepEqual(opening.rects, [opening.rect]);
  const ending = annotations.find(note => note.id === 'note-ending')!;
  assert.equal(ending.page, 0);
  assert.deepEqual(ending.rects, [[0.8, 0.2, 0.85, 0.22], [0.1, 0.3, 0.25, 0.32]]);
  assert.deepEqual(ending.rect, [0.1, 0.2, 0.85, 0.32]);
  for (const original of before.annotations.filter(note => note.id !== opening.id && note.id !== ending.id))
    assert.deepEqual(annotations.find(note => note.id === original.id), original);
  const saved = await api<Annotation>(base + '/annotations/' + opening.id, { comment: opening.comment });
  assert.deepEqual(saved, opening);
  const reload = createPlaygroundData(storage, 'test', 'paper-hash', pages);
  assert.deepEqual((await reload<Manuscript>(route)).annotations, before.annotations);
});

test('a note created on the previous PDF while recompiling saves and projects onto the new PDF', async () => {
  const { api } = setup(), route = base + '/manuscript';
  await editExample(api, 'main.tex', text => text + '% recompiled');
  assert.equal((await api<Manuscript>(route)).build.key, 'compiled');
  // The viewer can hold the previous PDF open while a note card is being edited.
  const created = await api<Annotation>(base + '/annotations', {
    ...note, kind: undefined, key: 'paper-hash', page: 0, rect: [0.62, 0.18, 0.75, 0.2], quote: 'one workspace.', comment: 'Keep tight',
  });
  assert.equal(created.key, 'compiled');
  assert.deepEqual(created.rect, [0.6, 0.2, 0.76, 0.22]);
  await assert.rejects(api(base + '/annotations', { ...note, key: 'unknown-pdf' }), /Invalid note location/);
});

test('point annotations preserve caret position instead of collapsing to the line midpoint', () => {
  const line: TextSpan[][] = [[
    { str: 'alpha', rect: [0.05, 0.2, 0.14, 0.22] },
    { str: 'beta', rect: [0.45, 0.2, 0.55, 0.22] },
    { str: 'gamma', rect: [0.85, 0.2, 0.95, 0.22] },
  ]];
  const basePoint: Annotation = {
    id: 'p', projectId, key: 'old', page: 0, kind: 'point',
    rect: [0.1, 0.21, 0.1, 0.21], quote: '', comment: '', source: null, createdAt: 1,
  };
  const left = projectNote({ ...basePoint, rect: [0.09, 0.21, 0.09, 0.21], quote: 'alpha‸ beta gamma' }, 'new', line);
  const right = projectNote({ ...basePoint, rect: [0.88, 0.21, 0.88, 0.21], quote: 'alpha beta ‸gamma' }, 'new', line);
  const midWord = projectNote({ ...basePoint, rect: [0.5, 0.21, 0.5, 0.21], quote: 'be‸ta' }, 'new', line);
  const word = projectNote({ ...basePoint, rect: [0.5, 0.21, 0.5, 0.21], quote: 'beta' }, 'new', line);
  assert.equal(left.key, 'new');
  assert.equal(left.rects, undefined);
  assert.ok(left.rect[0] < 0.35 && left.rect[0] === left.rect[2], `left caret stays left: ${left.rect}`);
  assert.ok(right.rect[0] > 0.65 && right.rect[0] === right.rect[2], `right caret stays right: ${right.rect}`);
  assert.ok(Math.abs(midWord.rect[0] - 0.5) < 0.001 && midWord.rect[0] === midWord.rect[2]);
  assert.ok(Math.abs(word.rect[0] - 0.5) < 0.001 && word.rects === undefined);
});

test('warmup reuses the compiler and disposes a failed warmup before the next compile', async () => {
  const values = new Map<string, string>();
  const storage = { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => { values.set(k, v); } };
  let created = 0, disposed = 0, failWarmup = true;
  const api = createPlaygroundData(storage, 'test', 'paper-hash', pages, Date.now, () => {
    created++;
    return {
      async warmup() { if (failWarmup) throw new Error('offline'); },
      async compile() { return { document: { key: 'compiled', text: [], blob: new Blob(), pages, sync: null }, log: '', error: undefined }; },
      cancel() {}, dispose() { disposed++; },
    };
  });
  await api('/playground/warmup');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(created, 1);
  assert.equal(disposed, 1);
  failWarmup = false;
  await api('/playground/warmup');
  await api(`${base}/manuscript`, {});
  assert.equal(created, 2);
  assert.equal(disposed, 1);
});

for (const action of ['reset in another tab', 'discard'] as const) {
  test(action + ' during compilation prevents a late result from restoring discarded edits', async () => {
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const { api, storage, cancelled } = setup(undefined, pending), route = base + '/manuscript';
    const before = await api<Manuscript>(route);
    await editExample(api, 'main.tex', text => text + '% discarded');
    assert.equal((await api<Manuscript>(route)).build.status, 'building');
    const other = createPlaygroundData(storage, 'test', 'paper-hash', pages);
    if (action === 'discard') {
      await api(base + '/git/discard', { paths: ['main.tex'] });
      assert.equal(cancelled(), 1);
    } else await other('/playground/reset', {});
    finish();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(await api(route), before);
    assert.deepEqual(await other(route), before);
    assert.equal((await other<SourceFile>(route + '/source')).text, readFileSync('examples/playground-paper/main.tex', 'utf8'));
  });
}

test('discard and restore refresh the working revision and leave a different compiled PDF stale', async () => {
  const { api } = setup(), route = base + '/manuscript';
  const before = await api<Manuscript>(route);
  await editExample(api, 'main.tex', text => text + '% edited');
  const built = await api<Manuscript>(route);
  assert.equal(built.build.current, true);
  await api(base + '/git/discard', { paths: ['main.tex'] });
  const discarded = await api<Manuscript>(route);
  assert.equal(discarded.build.current, false);
  assert.equal(discarded.build.key, built.build.key);
  assert.equal(discarded.build.workingTree, before.build.workingTree);
  assert.notEqual(discarded.build.workingTree, built.build.workingTree);
  const { versions } = await api<GitHistory>(base + '/git/history');
  await api(base + '/git/restore', { head: versions[0].hash, hash: versions[1].hash });
  const restored = await api<Manuscript>(route);
  assert.equal(restored.build.current, false);
  assert.notEqual(restored.build.workingTree, discarded.build.workingTree);
});

test('empty, corrupt or malformed SyncTeX leaves the compiled PDF readable', async () => {
  // Install PDF.js's Node canvas globals before loading the browser build.
  await import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdf = readFileSync('examples/playground-paper/preview/main.pdf');
  for (const input of [Buffer.alloc(0), Buffer.from('not gzip'), gzipSync('Input:broken\n')]) {
    const document = await readPdf(Uint8Array.from(pdf).buffer, Uint8Array.from(input).buffer);
    assert.deepEqual(document.pages, pages);
    assert.equal(document.blob.size, pdf.length);
    assert.equal(document.sync, null);
    assert.ok(document.text[0].some(span => span.str === 'workspace'));
  }
});

test('the browser parser unwraps UTF-8 across byte boundaries and prioritizes line errors', () => {
  const prefix = 'a'.repeat(78);
  const bytes = new TextEncoder().encode(prefix + '文.tex');
  assert.deepEqual(unwrapLog(new Uint8Array([...bytes.slice(0, 79), 10, ...bytes.slice(79)])), [prefix + '文.tex']);
  const log = '(./main.tex\nLaTeX Warning: Reference `missing\' on page 1 undefined on input line 3.\n\n! Undefined control sequence.\nl.18 \\bad\n)';
  const problems = sortProblems(parseLatexLog(log));
  assert.deepEqual(problems.map(p => [p.kind, p.line]), [['error', 18], ['reference', 3]]);
});

test('SyncTeX separates source lines on one baseline and chooses the nearest page', () => {
  const sync = parseSyncTeX(`SyncTeX Version:1
Input:1:/home/web_user/project_dir/./main.tex
Input:2:./assets/agents.tex
Magnification:1000
Unit:1
X Offset:0
Y Offset:0
{1
(1,9:657818,6578180:13156360,657818,0
x1,7:6578180,6578180
k1,8:7235998,6578180:657818
x1,8:13156360,6578180
)
}
{2
(1,8:657818,6578180:13156360,657818,0
x1,8:6578180,6578180
x2,4:13156360,6578180
)
}`, pages);
  assert.ok(sync);
  assert.equal(sync.locate(0, [0.1, 0.12, 0.1, 0.12])?.line, 6);
  assert.equal(sync.locate(0, [0.25, 0.12, 0.25, 0.12])?.line, 7);
  assert.equal(sync.locate(1, [0.25, 0.12, 0.25, 0.12])?.file, 'assets/agents.tex');
  assert.equal(sync.place('main.tex', 7, 8, 1)?.page, 1);
  const placed = sync.place('main.tex', 6, 7, 0)!;
  assert.deepEqual(placed.rect.map((n, i) => Math.round(n * pages[0][i % 2])), [10, 90, 100, 100]);
  assert.equal(sync.place('main.tex', 8, 9, 0), null);
});

async function editExample(api: ReturnType<typeof createPlaygroundData>, file: string, change: (text: string) => string) {
  const route = base + '/manuscript/source';
  const source = await api<SourceFile>(route + '?file=' + file);
  await api(route, { file, revision: source.revision, text: change(source.text) });
}

test('mock Git stages, commits and syncs locally while preserving uncommitted files', async () => {
  const { api, storage } = setup();
  const route = `${base}/git`;
  await editExample(api, 'main.tex', text => text.replace('Papilot brings PDF notes', 'Papilot connects your manuscript'));
  await editExample(api, 'README.md', text => text + 'Read the tour.\n');
  await editExample(api, 'references.bib', text => text + '% citation\n');
  await api(route + '/stage', { paths: ['README.md'], stage: true });
  const before = await api<GitStatus>(route);
  assert.equal(before.files.length, 3);
  assert.deepEqual(before.files.filter(file => file.staged).map(file => file.path), ['README.md']);
  const diff = await api<GitDiff>(route + '/diff?path=main.tex&scope=unstaged');
  assert.match(diff.diff, /-Papilot brings PDF notes/);
  assert.match(diff.diff, /\+Papilot connects your manuscript/);
  await api(route + '/stage', { paths: ['main.tex'], stage: true });
  assert.equal((await api<GitDiff>(route + '/diff?path=main.tex&scope=unstaged')).diff, '');
  assert.equal((await api<GitDiff>(route + '/diff?path=main.tex&scope=staged')).diff, diff.diff);
  const committed = await api<{ git: GitStatus; commit: string }>(route + '/commit', { message: 'Improve the product introduction', staged: true });
  assert.deepEqual(committed.git.files.map(file => file.path), ['references.bib']);
  assert.equal(committed.git.ahead, before.ahead + 1);
  const reload = createPlaygroundData(storage, 'test', 'paper-hash', pages);
  assert.equal((await reload<GitHistory>(route + '/history')).versions[0].message, 'Improve the product introduction');
  const historic = await reload<GitDiff>(route + '/history/' + committed.git.head!.hash + '/diff?path=main.tex');
  assert.equal(historic.diff, diff.diff);
  const synced = await reload<{ git: GitStatus }>(route + '/sync', {});
  assert.equal(synced.git.ahead, 0);
  assert.deepEqual(synced.git.files.map(file => file.path), ['references.bib']);
  assert.equal((await reload<GitOverview>(route + '/overview')).worktrees.length, 3);
});
test('mock Git restores as a new version and refuses to discard unsaved changes', async () => {
  const { api } = setup(), route = `${base}/git`;
  const history = await api<GitHistory>(route + '/history');
  const body = { hash: history.versions[1].hash, head: history.versions[0].hash };
  await editExample(api, 'README.md', text => text + 'Draft');
  await api(route + '/stage', { paths: ['README.md'], stage: true });
  await assert.rejects(api(route + '/restore', body), /Commit or discard/);
  await api(route + '/stage', { paths: ['README.md'], stage: false });
  await api(route + '/discard', { paths: ['main.tex', 'README.md', 'references.bib'] });
  assert.equal((await api<GitStatus>(route)).files.length, 0);
  await api(route + '/restore', body);
  const restored = await api<GitHistory>(route + '/history');
  assert.equal(restored.versions.length, history.versions.length + 1);
  assert.match(restored.versions[0].message, /^Restore:/);
  assert.deepEqual(restored.versions.slice(1), history.versions);
  await assert.rejects(api(route + '/restore', body), /Refresh/);
});
test('example task source reconstructs exact proposed files across all tasks, reflects reject/undo, stays stable after Git commits, and clears task drafts on reset', async () => {
  const { api, storage } = setup();
  const exampleIds = [
    'example-clarity', 'example-math', 'example-note-opening', 'example-note-choice',
    'example-note-filler', 'example-note-quick', 'example-note-math', 'example-note-ending',
  ];

  // Every prepared task's source file must replace its exact old_text with new_text
  // without clobbering surrounding lines, and expose aligned round line spans.
  for (const id of exampleIds) {
    const round = await api<{ units: { id: string; file: string; old_text: string; new_text: string; new_start: number; new_end: number }[] }>(`/playground-reviews/${id}/rounds/1`);
    const files = [...new Set(round.units.map(unit => unit.file))];
    for (const file of files) {
      const source = await api<SourceFile>(`/tasks/${id}/source?file=${encodeURIComponent(file)}`);
      assert.equal(source.file, file);
      assert.equal(source.readOnly, true);
      assert.equal(source.reviewed, false);
      const lines = source.text.split('\n');
      for (const unit of round.units.filter(item => item.file === file)) {
        const expected = unit.new_text.replace(/\n$/, '');
        const original = unit.old_text.replace(/\n$/, '');
        assert.ok(source.text.includes(expected), `${id}/${unit.id} includes proposed text`);
        if (original && !expected.includes(original)) {
          assert.ok(!source.text.includes(original), `${id}/${unit.id} removes replaced original text`);
        }
        const span = lines.slice(unit.new_start - 1, unit.new_end).join('\n');
        assert.equal(span, expected, `${id}/${unit.id} aligned round lines match proposed text`);
      }
    }
  }

  // Committing mock manuscript edits must not shift or corrupt prepared task sources.
  const clarityBeforeCommit = await api<SourceFile>('/tasks/example-clarity/source?file=main.tex');
  await editExample(api, 'main.tex', text => '% Prepended manuscript line\n' + text);
  await api(`${base}/git/stage`, { paths: ['main.tex'], stage: true });
  await api(`${base}/git/commit`, { message: 'Prepend comment', staged: true });
  const clarityAfterCommit = await api<SourceFile>('/tasks/example-clarity/source?file=main.tex');
  assert.equal(clarityAfterCommit.text, clarityBeforeCommit.text);
  assert.equal(clarityAfterCommit.before, clarityBeforeCommit.before);
  assert.ok(clarityAfterCommit.text.includes('\\includegraphics'), 'unrelated lines stay intact');

  // Rejecting and undoing updates the reconstructed task source accurately.
  await api('/playground-reviews/example-clarity/decide', { id: 'rej-1', round: 1, action: 'reject', changes: ['c001'] });
  const afterReject = await api<SourceFile>('/tasks/example-clarity/source?file=main.tex');
  assert.match(afterReject.text, /Papilot brings PDF notes/);
  assert.doesNotMatch(afterReject.text, /Mark the PDF\. Let your agent edit the LaTeX\./);
  assert.match(afterReject.text, /Accept, reject, or request another pass/);
  await api('/playground-reviews/example-clarity/undo', { id: 'rej-1' });
  const afterUndo = await api<SourceFile>('/tasks/example-clarity/source?file=main.tex');
  assert.equal(afterUndo.text, clarityBeforeCommit.text);

  // Saving a prepared task source still requires downloading the desktop app.
  await assert.rejects(
    api('/tasks/example-clarity/source', { id: 'save-1', round: 1, file: 'main.tex', revision: afterUndo.revision, text: afterUndo.text }),
    PlaygroundDownloadRequired,
  );

  // Resetting the playground clears both manuscript and task source draft keys.
  storage.setItem('papilot:source-draft:task:example-clarity:main.tex', JSON.stringify({ revision: afterUndo.revision, text: 'stale draft' }));
  storage.setItem('papilot:source-draft:playground-paper:main.tex', JSON.stringify({ revision: 'r', text: 'stale paper draft' }));
  await api('/playground/reset', {});
  assert.equal(storage.getItem('papilot:source-draft:task:example-clarity:main.tex'), null);
  assert.equal(storage.getItem('papilot:source-draft:playground-paper:main.tex'), null);
});
