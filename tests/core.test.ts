import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { Store } from '../src/server/store.ts';
import { Codex } from '../src/server/codex.ts';
import { authorize } from '../src/server/security.ts';
import { allowedReviewRoute, rewriteReviewHtml, rewriteReviewJson } from '../src/server/review.ts';
import type { Task, Run } from '../src/shared.ts';

test('restart preserves queued instructions and marks in-flight work interrupted', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-store-'));
  try {
    const store = new Store(path.join(folder, 'state.sqlite'));
    const task: Task = { id: 'task', projectId: 'paper', name: 'task', title: 'Example', instructions: 'Edit', worktree: '/tmp/example', threadId: 'thread', turnId: 'turn', model: null, status: 'running', createdAt: 1, updatedAt: 1, feedbackCursor: 42, error: null, review: null };
    store.saveTask(task);
    const run: Run = { id: 'run', taskId: task.id, requestKey: 'request', prompt: 'Keep this feedback', status: 'running', createdAt: 1, finishedAt: null };
    store.saveRun(run); store.saveRun({ ...run, id: 'next', requestKey: 'next-request', status: 'queued' });
    store.saveItem({ id: 'search', taskId: task.id, type: 'tool', text: 'grep', status: 'inProgress', createdAt: 2 });
    store.saveItem({ id: 'read', taskId: task.id, type: 'tool', text: 'read', status: 'completed', createdAt: 3 });
    store.close();
    const restarted = new Store(path.join(folder, 'state.sqlite')); restarted.recover();
    assert.equal(restarted.task('task').status, 'interrupted');
    assert.deepEqual(restarted.items('task').map(item => item.status), ['interrupted', 'completed'], 'no step of the interrupted turn keeps running');
    assert.equal(restarted.task('task').threadId, 'thread');
    assert.equal(restarted.task('task').feedbackCursor, 42);
    assert.equal(restarted.runByKey('next-request')?.status, 'queued');
    assert.equal(restarted.runByKey('request')?.status, 'interrupted');
    assert.throws(() => restarted.saveRun({ ...run, id: 'duplicate' }), /UNIQUE/);
    restarted.close();
  } finally { fs.rmSync(folder, { recursive: true }); }
});

test('task pins survive restart, archive and restore and clear with task or paper deletion', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-pins-'));
  const file = path.join(folder, 'state.sqlite');
  let store = new Store(file);
  try {
    const first: Task = { id: 'a', projectId: 'paper', name: 'a', title: 'A', instructions: 'Edit', worktree: '/tmp/example', threadId: null, turnId: null, model: null, status: 'idle', createdAt: 1, updatedAt: 1, feedbackCursor: 0, error: null, review: null };
    store.saveProject({ id: 'other', path: '/tmp/other', name: 'Other', createdAt: 1 });
    store.saveTask(first);
    store.saveTask({ ...first, id: 'b' });
    store.saveTask({ ...first, id: 'other-task', projectId: 'other' });
    store.setTaskPinned('b', true); store.setTaskPinned('a', true); store.setTaskPinned('other-task', true);
    store.updateTask('b', { archivedAt: Date.now() });
    store.close();
    store = new Store(file);
    assert.deepEqual(store.pinnedTaskIds(), ['b', 'a', 'other-task']);
    store.updateTask('b', { archivedAt: undefined });
    assert.deepEqual(store.pinnedTaskIds(), ['b', 'a', 'other-task']);
    store.deleteTask('a');
    assert.deepEqual(store.pinnedTaskIds(), ['b', 'other-task']);
    store.removeProject('other');
    assert.deepEqual(store.pinnedTaskIds(), ['b']);
    assert.throws(() => store.setTaskPinned('a', true), /Task not found/);
  } finally { store.close(); fs.rmSync(folder, { recursive: true }); }
});

test('remote access requires the configured Tailscale identity and matching browser origin', () => {
  const origin = 'https://mini.example.ts.net:8443';
  const check = (headers: any, address = '127.0.0.1') => authorize(headers, address, 7274, origin, 'owner@example');
  assert.equal(check({ host: '127.0.0.1:7274' }), null);
  assert.ok(check({ host: '127.0.0.1:7274', origin: 'https://evil.example' }));
  assert.ok(check({ host: 'evil.example' }));
  assert.ok(check({ host: '127.0.0.1:7274', 'x-forwarded-for': '100.64.0.2', 'tailscale-user-login': 'other@example' }));
  assert.ok(check({ host: 'mini.example.ts.net:8443' }));
  assert.ok(check({ host: 'mini.example.ts.net:8443', 'tailscale-user-login': 'other@example' }));
  assert.equal(check({ host: 'mini.example.ts.net:8443', origin, 'tailscale-user-login': 'owner@example' }), null);
  assert.ok(check({ host: 'mini.example.ts.net:8443', origin: 'https://evil.example', 'tailscale-user-login': 'owner@example' }));
  assert.ok(check({ host: '127.0.0.1:7274' }, '192.168.1.4'));
});

test('review proxy only exposes review routes and keeps assets on the remote origin', () => {
  assert.ok(allowedReviewRoute('/api/tasks/p-test/rounds/1', 'GET'));
  assert.ok(allowedReviewRoute('/api/tasks/p-test/decide', 'POST'));
  assert.ok(allowedReviewRoute('/api/tasks/p-test/source', 'GET'));
  assert.ok(allowedReviewRoute('/api/tasks/p-test/source', 'POST'));
  assert.ok(allowedReviewRoute('/api/tasks/p-test/rounds/1/effects/c001', 'GET'));
  assert.ok(allowedReviewRoute('/api/tasks/p-test/rounds/1/references', 'GET'));
  assert.equal(allowedReviewRoute('/api/tasks/p-test/rounds/1/references', 'POST'), false);
  assert.ok(allowedReviewRoute('/api/tasks/p-test/rounds/1/references/confirm', 'POST'));
  assert.equal(allowedReviewRoute('/api/tasks/p-test/rounds/1/references/confirm', 'GET'), false);
  assert.ok(allowedReviewRoute('/api/tasks/p-test/rounds/1/mixed', 'POST'));
  assert.equal(allowedReviewRoute('/api/tasks/p-test/rounds/1/mixed', 'GET'), false);
  // The page reads an accepted note option's comparison; options are chosen through Papilot.
  assert.ok(allowedReviewRoute('/api/tasks/p-test/source/options/preview', 'POST'));
  assert.equal(allowedReviewRoute('/api/tasks/p-test/source/options', 'POST'), false);
  const mixedKey = 'a'.repeat(64);
  assert.ok(allowedReviewRoute(`/mixed-files/p-test/1/${mixedKey}/strip.png`, 'GET'));
  assert.ok(allowedReviewRoute(`/mixed-files/p-test/1/${mixedKey}/strip.svg`, 'GET'));
  assert.equal(allowedReviewRoute(`/mixed-files/p-test/1/${mixedKey}/strip.svg`, 'POST'), false);
  assert.equal(allowedReviewRoute('/mixed-files/p-test/1/abc123def456/strip.svg', 'GET'), false);
  assert.equal(allowedReviewRoute(`/mixed-files/p-test/1/${mixedKey}/secret.sqlite`, 'GET'), false);
  assert.equal(allowedReviewRoute('/mixed-files/p-test/1/../secret.svg', 'GET'), false);
  assert.equal(allowedReviewRoute('/api/tasks/p-test/rounds/1/effects/../x', 'GET'), false);
  assert.equal(allowedReviewRoute('/api/tasks/p-test/rounds/1/effects/c001', 'POST'), false);
  assert.equal(allowedReviewRoute('/api/shutdown', 'POST'), false);
  assert.equal(allowedReviewRoute('/api/tasks/p-test/finish', 'POST'), false);
  assert.equal(allowedReviewRoute('/api/tasks', 'POST'), false);
  assert.equal(allowedReviewRoute('/files/p-test/1/secret.sqlite', 'GET'), false);
  assert.equal(allowedReviewRoute('/assets/../secret', 'GET'), false);
  // What the review page looks at, so its PDF builds first.
  assert.ok(allowedReviewRoute('/api/tasks/p-test/look', 'POST'));
  assert.equal(allowedReviewRoute('/api/tasks/p-test/look', 'GET'), false);
  const value = rewriteReviewJson({ files: '/files/p-test/1/', mixed: '/mixed-files/p-test/1/abc123def456/', url: 'http://127.0.0.1:1234/?task=p-test', body: 'Keep my text' }, '/review/project');
  assert.equal(value.files, '/review/project/files/p-test/1/');
  assert.equal(value.mixed, '/review/project/mixed-files/p-test/1/abc123def456/');
  assert.equal(value.url, '/review/project/?task=p-test');
  assert.equal(value.body, 'Keep my text');
  const html = rewriteReviewHtml('<html><head><script src="/assets/app.js"></script><link href="/assets/app.css"></head></html>', '/review/project');
  assert.match(html, /src="\/review\/project\/assets\/app.js"/);
  assert.match(html, /window.fetch=/);
});

test('Codex RPC correlates concurrent calls and supports server approval responses', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-rpc-'));
  const fake = path.join(folder, 'fake.mjs');
  fs.writeFileSync(fake, `import readline from 'node:readline';
const send=x=>process.stdout.write(JSON.stringify(x)+'\\n');
readline.createInterface({input:process.stdin}).on('line',l=>{const m=JSON.parse(l);
if(m.method==='initialize')send({id:m.id,result:{userAgent:'test'}});
else if(m.method==='echo')setTimeout(()=>send({id:m.id,result:m.params}),m.params.delay);
else if(m.method==='fail')send({id:m.id,error:{message:'intentional failure'}});
else if(m.method==='approve'){send({id:999,method:'item/commandExecution/requestApproval',params:{threadId:'test'}});send({id:m.id,result:{}})}
else if(m.id===999)send({method:'approved',params:m.result});
// Like Codex, any other request gets an error rather than silence.
else if(m.method&&m.id!==undefined)send({id:m.id,error:{code:-32601,message:'Method not found'}});
});`);
  const codex = new Codex(process.execPath, [fake]);
  try {
    await codex.start();
    const [slow, fast] = await Promise.all([codex.request('echo', { name: 'slow', delay: 25 }), codex.request('echo', { name: 'fast', delay: 1 })]);
    assert.equal(slow.name, 'slow'); assert.equal(fast.name, 'fast');
    await assert.rejects(codex.request('fail', {}), /intentional failure/);
    const requested = once(codex, 'request'); await codex.request('approve', {}); const [request] = await requested;
    const notified = once(codex, 'notification'); codex.respond(request.id, { decision: 'accept' });
    const [event] = await notified; assert.equal(event.params.decision, 'accept');
  } finally { codex.close(); fs.rmSync(folder, { recursive: true }); }
});

test('AI review snapshots survive restart and task deletion preserves delivered PDF notes', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-ai-store-'));
  try {
    const file = path.join(folder, 'state.sqlite'), store = new Store(file);
    const task: Task = { id: 'review', projectId: 'paper', mode: 'review', aiReview: { key: 'old-pdf' }, name: 'review', title: 'Review', instructions: '', worktree: '/tmp/example', threadId: 'thread', turnId: null, model: null, status: 'building', createdAt: 1, updatedAt: 1, feedbackCursor: 0, error: null, review: null };
    const snapshot = { key: 'old-pdf', lines: [{ id: 'p1-l1', page: 0, text: 'Original claim', rect: [0.1, 0.2, 0.8, 0.3] as [number, number, number, number] }] };
    store.saveTask(task); store.saveReviewInput(task.id, snapshot);
    store.saveAnnotation({ id: 'finding', projectId: 'paper', key: 'old-pdf', page: 0, rect: snapshot.lines[0].rect, comment: 'Clarify.', quote: 'Original claim', source: null, createdAt: 1, aiReview: { taskId: task.id, agent: 'codex' } });
    store.close();
    const restarted = new Store(file);
    try {
      restarted.recover();
      assert.equal(restarted.task(task.id).status, 'interrupted');
      assert.deepEqual(restarted.reviewInput(task.id), snapshot);
      restarted.deleteTask(task.id);
      assert.throws(() => restarted.reviewInput(task.id), /unavailable/);
      assert.equal(restarted.annotations('paper')[0].comment, 'Clarify.');
    } finally { restarted.close(); }
  } finally { fs.rmSync(folder, { recursive: true }); }
});
