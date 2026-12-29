import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Manuscripts } from '../src/server/manuscript.ts';
import { HtmlReading } from '../src/server/html-reading.ts';
import { compileTypstPreview } from '../src/server/typst-preview.ts';
import { TaskCenter, displayDocumentName, redactDiagnosticLog } from '../src/server/task-center.ts';
import type { TaskCenterTask } from '../src/shared.ts';

test('task center registry tracks real queued, running and terminal transitions with durations', () => {
  let clock = 1_000;
  const center = new TaskCenter({ now: () => clock });
  const changes: string[] = [];
  center.on('change', (id: string) => changes.push(id));

  const task = center.begin({
    document: 'C:\\Users\\alice\\private\\paper\\main.typ',
    type: 'compile',
    status: 'queued',
    stage: 'preparing',
  });
  assert.equal(task.document, 'main.typ', 'only the file name is stored');
  assert.equal(task.status, 'queued');
  assert.equal(task.stage, 'preparing');
  assert.equal(task.startedAt, 1_000);

  clock = 1_200;
  center.update(task.id, { status: 'queued', stage: 'queued' });
  center.log(task.id, 'info', 'Waiting for an available compiler slot.');
  assert.equal(center.get(task.id)?.stage, 'queued');

  clock = 1_500;
  center.update(task.id, {
    status: 'running',
    stage: 'tex',
    progress: { step: 'tex', pass: 1, pages: 0, total: null },
  });
  clock = 2_500;
  center.update(task.id, {
    status: 'running',
    stage: 'tex',
    progress: { step: 'tex', pass: 2, pages: 1, total: 2 },
  });
  assert.deepEqual(center.get(task.id)?.progress, { step: 'tex', pass: 2, pages: 1, total: 2 });

  clock = 3_500;
  const done = center.succeed(task.id, 'Compilation finished.');
  assert.equal(done?.status, 'succeeded');
  assert.equal(done?.stage, 'done');
  assert.equal(done?.finishedAt, 3_500);
  assert.equal(done?.durationMs, 2_500);
  assert.equal(done?.progress, undefined);
  assert.deepEqual(done?.logs.map(entry => entry.message), ['Waiting for an available compiler slot.', 'Compilation finished.']);

  // Terminal tasks never move again.
  clock = 4_000;
  center.update(task.id, { stage: 'tex', status: 'running' });
  center.log(task.id, 'info', 'ignored');
  assert.equal(center.get(task.id)?.stage, 'done');
  assert.equal(center.get(task.id)?.logs.length, 2);

  const failed = center.begin({
    document: '/home/alice/private/paper/main.tex',
    type: 'compile',
    status: 'running',
    stage: 'preparing',
  });
  assert.equal(failed.document, 'main.tex');
  clock = 4_700;
  const failedResult = center.fail(failed.id, 'Typst failed to compile.', [
    'main.typ:2:1: error: panicked with: token=ghp_abcdefghijklmnop1234567890',
    'C:\\Users\\alice\\private\\paper\\main.typ:4: error: bad input',
  ]);
  assert.equal(failedResult?.status, 'failed');
  assert.equal(failedResult?.stage, 'failed');
  assert.equal(failedResult?.durationMs, 700);
  assert.doesNotMatch(failedResult?.error ?? '', /ghp_|alice|Users/);
  assert.doesNotMatch(failedResult?.logs.map(entry => entry.message).join('\n') ?? '', /ghp_|alice|Users/);

  const converted = center.begin({ document: 'sub/dir/paper.typ', type: 'convert', status: 'running', stage: 'preparing' });
  assert.equal(converted.document, 'paper.typ');
  clock = 5_000;
  const cancelled = center.cancel(converted.id, 'Sources changed during conversion.');
  assert.equal(cancelled?.status, 'cancelled');
  assert.equal(cancelled?.stage, 'cancelled');
  assert.equal(cancelled?.durationMs, 300);
  assert.equal(center.snapshot().active, 0);
  assert.deepEqual(center.list().map(item => item.document), ['paper.typ', 'main.tex', 'main.typ']);
  assert.ok(changes.length > 0);
});

test('task center bounds history and keeps only active tasks when pruning', () => {
  const center = new TaskCenter({ limit: 2 });
  const first = center.begin({ document: 'first.tex', type: 'compile', status: 'running' });
  center.succeed(first.id);
  const second = center.begin({ document: 'second.tex', type: 'compile', status: 'running' });
  center.succeed(second.id);
  const active = center.begin({ document: 'active.tex', type: 'compile', status: 'running' });
  const newest = center.begin({ document: 'newest.tex', type: 'compile', status: 'running' });
  const ids = center.list().map(task => task.id);
  assert.equal(ids.includes(first.id), false);
  assert.equal(ids.includes(active.id), true);
  assert.equal(ids.includes(newest.id), true);
  assert.equal(center.snapshot().active, 2);
});

test('task center dismisses and clears failed tasks without touching running work', () => {
  const center = new TaskCenter();
  const changes: string[] = [];
  center.on('change', (id: string) => changes.push(id));
  const running = center.begin({ projectId: 'paper', document: 'draft.tex', type: 'compile', status: 'running' });
  const failed = center.begin({ projectId: 'paper', document: 'other.tex', type: 'compile', status: 'running' });
  center.fail(failed.id, 'Compilation failed.');
  const succeeded = center.begin({ projectId: 'paper', document: 'done.tex', type: 'convert', status: 'running' });
  center.succeed(succeeded.id);
  const secondFailed = center.begin({ projectId: 'paper', document: 'more.tex', type: 'convert', status: 'running' });
  center.fail(secondFailed.id, 'Conversion failed.');

  assert.equal(center.dismiss(running.id), false, 'a running task cannot be dismissed');
  assert.equal(center.clearFailed(), 2);
  assert.deepEqual(center.snapshot().tasks.map(task => task.id), [succeeded.id, running.id]);
  assert.equal(center.snapshot().active, 1);

  const thirdFailed = center.begin({ projectId: 'paper', document: 'retry.tex', type: 'compile', status: 'running' });
  center.fail(thirdFailed.id, 'Compilation failed.');
  assert.equal(center.dismiss(thirdFailed.id), true);
  assert.equal(center.dismiss(thirdFailed.id), false, 'a dismissed task is already gone');
  assert.equal(center.get(thirdFailed.id), undefined);
  assert.ok(changes.includes(thirdFailed.id));
});

test('task center dismiss and clear persist in a fresh snapshot', () => {
  const center = new TaskCenter();
  const failed = center.begin({ projectId: 'paper', document: 'draft.tex', type: 'compile', status: 'running' });
  center.fail(failed.id, 'Compilation failed.');
  center.dismiss(failed.id);
  assert.equal(center.snapshot().tasks.length, 0);
  assert.equal(center.snapshot().active, 0);
});

test('redactDiagnosticLog removes local paths, credentials and document body text', () => {
  const source = [
    'We propose a novel tunnel lining inspection framework.',
    '\\section{Secret Results}',
  ].join('\n');
  const raw = [
    'Error in C:\\Users\\alice\\Documents\\paper\\main.tex:12: Undefined control sequence.',
    'Read from D:/work/private/data/results.csv and \\\\fileserver\\share\\secret\\draft.tex',
    'Extended \\\\?\\E:\\tmp\\private\\main.typ:2:1: error: bad',
    'Home folder /home/alice/paper/main.tex and ~/notes/private.txt',
    'token=ghp_abcdefghijklmnop1234567890 Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk',
    'api_key: sk-proj-abcdefghijklmnopqrstuvwxyz password=hunter2',
    'We propose a novel tunnel lining inspection framework.',
    'l.42 \\badcommand{secret text}',
    '     {continued source line}',
    '\\section{Secret Results}',
    'Normal diagnostic: package hyperref warning.',
  ].join('\n');
  const out = redactDiagnosticLog(raw, { home: 'C:\\Users\\alice', source });
  assert.doesNotMatch(out, /alice|C:\\|D:\/|fileserver|Secret Results|tunnel lining|ghp_|eyJhbGci|sk-proj|hunter2|badcommand|continued source/);
  assert.match(out, /<path>:12: Undefined control sequence\./);
  assert.match(out, /<path>:2:1: error: bad/);
  assert.match(out, /token=<redacted>/);
  assert.match(out, /<document content omitted>/);
  assert.match(out, /Normal diagnostic: package hyperref warning\./);
  assert.equal(displayDocumentName('C:\\Users\\alice\\paper\\main.tex'), 'main.tex');
  assert.equal(displayDocumentName('/home/alice/paper/main.tex'), 'main.tex');
  assert.equal(displayDocumentName(''), 'document');
});

test('redactDiagnosticLog strips Windows paths, tokens and source lines without caller hints', () => {
  const out = redactDiagnosticLog('C:\\Users\\Jane Doe\\paper\\main.tex:7: error: Missing $ inserted\ntoken: secret-value-123');
  assert.doesNotMatch(out, /Jane|Users\\|secret-value-123/);
  assert.match(out, /<path>:7: error: Missing \$ inserted/);
  assert.match(out, /token: <redacted>/);
});

function makeTypstRepo(base: string, name: string, document: string, source: string) {
  const root = path.join(base, name);
  fs.mkdirSync(path.join(root, '.git/papilot'), { recursive: true });
  fs.writeFileSync(path.join(root, document), source);
  fs.writeFileSync(path.join(root, '.git/papilot/settings.json'), JSON.stringify({ main: document, source_dir: '' }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Paper');
  return root;
}

test('two different documents compile concurrently through Manuscripts and report redacted tasks', { timeout: 60_000 }, async t => {
  const probe = spawnSync('typst', ['--version'], { stdio: 'ignore' });
  if (probe.error) { t.skip('typst CLI not installed'); return; }
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-task-center-compile-'));
  const manuscripts = new Manuscripts();
  t.after(async () => {
    await manuscripts.stop().catch(() => undefined);
    fs.rmSync(base, { recursive: true, force: true });
  });
  const good = makeTypstRepo(base, 'good-paper', 'good.typ', '= Good Paper\n\nCompiled concurrently.\n');
  const bad = makeTypstRepo(
    base,
    'bad-paper',
    'bad.typ',
    '= Failing Paper\n#panic("token=ghp_abcdefghijklmnop1234567890 path C:\\Users\\alice\\private\\main.typ")\n',
  );

  const statuses = new Map<string, Set<string>>();
  const stages = new Map<string, Set<string>>();
  manuscripts.taskCenter.on('change', () => {
    for (const task of manuscripts.taskCenter.list()) {
      if (task.type !== 'compile') continue;
      if (!statuses.has(task.id)) statuses.set(task.id, new Set());
      if (!stages.has(task.id)) stages.set(task.id, new Set());
      statuses.get(task.id)!.add(task.status);
      stages.get(task.id)!.add(task.stage);
    }
  });

  await Promise.all([
    manuscripts.runBuild('good-project', good, { document: 'good.typ', wait: false }),
    manuscripts.runBuild('bad-project', bad, { document: 'bad.typ', wait: false }),
  ]);

  const deadline = Date.now() + 45_000;
  let tasks: TaskCenterTask[] = [];
  while (Date.now() < deadline) {
    tasks = manuscripts.taskCenter.list().filter(task => task.type === 'compile');
    if (tasks.length >= 2 && tasks.every(task => ['succeeded', 'failed', 'cancelled'].includes(task.status))) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const goodTask = tasks.find(task => task.document === 'good.typ');
  const badTask = tasks.find(task => task.document === 'bad.typ');
  assert.ok(goodTask, 'the good document task was registered');
  assert.ok(badTask, 'the failing document task was registered');
  assert.equal(goodTask.status, 'succeeded', goodTask.error);
  assert.equal(goodTask.stage, 'done');
  assert.ok((goodTask.durationMs ?? 0) > 0, 'duration is measured from real start and finish times');
  assert.ok((goodTask.finishedAt ?? 0) >= goodTask.startedAt);
  assert.ok(goodTask.logs.some(entry => /Stage: TeX pass 1\./.test(entry.message)), 'real TeX stage is logged');
  assert.ok(goodTask.logs.some(entry => /Compilation finished\./.test(entry.message)));
  assert.ok(statuses.get(goodTask.id)?.has('queued'), 'queued state observed');
  assert.ok(statuses.get(goodTask.id)?.has('running'), 'running state observed');
  assert.ok(stages.get(goodTask.id)?.has('tex'), 'real TeX stage observed');

  assert.equal(badTask.status, 'failed');
  assert.equal(badTask.stage, 'failed');
  assert.ok((badTask.durationMs ?? 0) > 0);
  const badText = [badTask.error ?? '', ...badTask.logs.map(entry => entry.message)].join('\n');
  assert.doesNotMatch(badText, /ghp_|C:\\Users\\alice|alice|\\\\\?\\/);
  assert.match(badText, /<redacted>/);
  assert.match(badText, /<path>/);
  assert.ok(statuses.get(badTask.id)?.has('queued'));
  assert.ok(statuses.get(badTask.id)?.has('running'));
  assert.ok(stages.get(badTask.id)?.has('tex'));

  // The manuscript's own cached build agrees with the task center verdict.
  assert.equal(manuscripts.cachedBuild('good-project', 'good.typ')?.status, 'ready');
  assert.equal(manuscripts.cachedBuild('bad-project', 'bad.typ')?.status, 'failed');
});

test('Typst live preview and HTML conversion register preview and convert tasks', { timeout: 60_000 }, async t => {
  const probe = spawnSync('typst', ['--version'], { stdio: 'ignore' });
  if (probe.error) { t.skip('typst CLI not installed'); return; }
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-task-center-other-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const center = new TaskCenter();

  const previewRoot = path.join(base, 'preview-paper');
  fs.mkdirSync(previewRoot, { recursive: true });
  fs.writeFileSync(path.join(previewRoot, 'main.typ'), '= Preview\n');
  const okPreview = await compileTypstPreview({
    projectId: 'preview-project',
    root: previewRoot,
    document: 'main.typ',
    file: 'main.typ',
    text: '= Unsaved Preview\n\nHello.\n',
    taskCenter: center,
  });
  assert.equal(okPreview.ok, true);
  const failedPreview = await compileTypstPreview({
    projectId: 'preview-project',
    root: previewRoot,
    document: 'main.typ',
    file: 'main.typ',
    text: '= Broken\n\n#panic("api_key=sk-proj-secret1234567890")\n',
    taskCenter: center,
  });
  assert.equal(failedPreview.ok, false);

  const readingRoot = path.join(base, 'html-paper');
  fs.mkdirSync(readingRoot, { recursive: true });
  fs.writeFileSync(path.join(readingRoot, 'main.tex'), '\\documentclass{article}\\begin{document}Hello\\end{document}\n');
  const converter = path.join(base, 'fake-converter.mjs');
  fs.writeFileSync(converter, `
import fs from 'node:fs';
import path from 'node:path';
const [main, destArg] = process.argv.slice(2);
const dest = destArg.replace(/^--dest=/, '');
const source = fs.readFileSync(main, 'utf8');
if (source.includes('FAILME')) { console.error('converter failed at C:\\\\Users\\\\bob\\\\paper\\\\main.tex token=ghp_abcdefghijklmnop1234567890'); process.exit(2); }
fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.writeFileSync(dest, '<html><body><p>Hello</p></body></html>');
`);
  const reading = new HtmlReading({
    cacheRoot: path.join(base, 'cache'),
    env: { ...process.env },
    converter: { command: process.execPath, args: [converter] },
    taskCenter: center,
  });
  let htmlState = await reading.state('html-project', readingRoot, 'main.tex');
  for (let i = 0; i < 200 && htmlState.status === 'building'; i++) {
    await new Promise(resolve => setTimeout(resolve, 25));
    htmlState = await reading.state('html-project', readingRoot, 'main.tex');
  }
  assert.equal(htmlState.status, 'ready', htmlState.error);
  fs.appendFileSync(path.join(readingRoot, 'main.tex'), '\n% FAILME\n');
  htmlState = await reading.state('html-project', readingRoot, 'main.tex', true);
  for (let i = 0; i < 200 && htmlState.status === 'building'; i++) {
    await new Promise(resolve => setTimeout(resolve, 25));
    htmlState = await reading.state('html-project', readingRoot, 'main.tex');
  }
  assert.equal(htmlState.status, 'failed');

  const tasks = center.list();
  const previews = tasks.filter(task => task.type === 'preview');
  assert.equal(previews.length, 2);
  assert.ok(previews.some(task => task.status === 'succeeded' && task.document === 'main.typ'));
  const failedPreviewTask = previews.find(task => task.status === 'failed');
  assert.ok(failedPreviewTask);
  assert.doesNotMatch([failedPreviewTask.error ?? '', ...failedPreviewTask.logs.map(entry => entry.message)].join('\n'), /sk-proj-secret/);
  const converts = tasks.filter(task => task.type === 'convert');
  assert.equal(converts.length, 2);
  assert.ok(converts.some(task => task.status === 'succeeded' && task.document === 'main.tex' && task.stage === 'done'));
  const failedConvert = converts.find(task => task.status === 'failed');
  assert.ok(failedConvert);
  assert.doesNotMatch([failedConvert.error ?? '', ...failedConvert.logs.map(entry => entry.message)].join('\n'), /ghp_|Users\\\\bob|bob/);
  assert.match([failedConvert.error ?? '', ...failedConvert.logs.map(entry => entry.message)].join('\n'), /<path>|<redacted>/);
});
