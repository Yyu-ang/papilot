import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { deflateSync, gzipSync } from 'node:zlib';
import { decide, resolveInside } from '../src/server/writer/policy.ts';
import { publicLookup } from '../src/server/paper-download.ts';
import { fetchWebpage, WEBPAGE_LIMIT } from '../src/server/writer/webpage.ts';
import { blankComments, contentsEntry, onlyInput, project, simpleMacros, wordCount } from '../src/server/writer/plain-text.ts';
import { execFileSync } from 'node:child_process';
import { mapUpdate, paperMap } from '../src/server/writer/paper-map.ts';
import type { CompiledPaper } from '../src/server/writer/build-map.ts';
import { OUTLINE_TRACE } from '../engine/src/core/build.ts';
import { writerTools, type ToolHost } from '../src/server/writer/tools.ts';
import { WriterAgent, toolItem } from '../src/server/writer/agent.ts';
import { claudeSubscription, WriterCredentials } from '../src/server/writer/auth.ts';
import { contextBreakdown, COMPACTION_RESERVE } from '../src/server/writer/context.ts';
import { fileEdit } from '../src/server/writer/edits.ts';
import { killTree } from '../bin/agent-paths.mjs';
import { validateToolArguments } from '@mariozechner/pi-ai';

function paper() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot writer 中文 '));
  fs.mkdirSync(path.join(dir, 'sections'));
  fs.writeFileSync(path.join(dir, 'main.tex'), String.raw`\documentclass{article}
\newcommand{\method}{FlowNet}
\newcommand{\vect}[1]{\mathbf{#1}}
\title{Learning to \emph{Fly}}
\begin{document}
\maketitle
\begin{abstract}
We present \method, a model that learns % a comment
to fly.
\end{abstract}
\section{Introduction}\label{sec:intro}
\method{} is \textbf{fast}. As shown in Section~\ref{sec:method}
and in~\cite{smith2020}, it
generalizes well.
\input{sections/method}
\section{Results}
See Figure~\ref{fig:missing}.
\bibliographystyle{plain}\bibliography{refs}
\end{document}
`);
  fs.writeFileSync(path.join(dir, 'sections', 'method.tex'), String.raw`\section{Method}\label{sec:method}
We train \method\ on birds.
\subsection{Loss}
The loss is small.
\begin{figure}\caption{The architecture of the model.}\label{fig:arch}\end{figure}
`);
  fs.writeFileSync(path.join(dir, 'refs.bib'), '@article{smith2020,\n  title = {Flying},\n  author = {Smith, A.},\n  year = {2020}\n}\n');
  fs.writeFileSync(path.join(dir, 'data.csv'), 'x,y\n1,2\n');
  return dir;
}

// Compiles a paper as Papilot's builds do: a snapshot of the sources, built
// into build/ with the outline trace loaded first.
let texAvailable: boolean | undefined;
const hasTeX = () => texAvailable ??= (() => { try { execFileSync('latexmk', ['-v'], { stdio: 'ignore' }); return true; } catch { return false; } })();
function compile(dir: string): CompiledPaper {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot build ')), root = path.join(folder, 'src');
  fs.cpSync(dir, root, { recursive: true });
  fs.writeFileSync(path.join(folder, 'papilot-trace.tex'), OUTLINE_TRACE + '\n');
  try { execFileSync('latexmk', ['-norc', '-pdf', '-outdir=build', '-jobname=main', '-synctex=1', '-interaction=nonstopmode', '-usepretex=\\input{../papilot-trace.tex}', 'main.tex'], { cwd: root, stdio: 'ignore', timeout: 120000 }); }
  catch { /* A paper with warnings still has its PDF. */ }
  return { pdf: path.join(root, 'build', 'main.pdf'), root, sourceDir: '', builtAt: Date.UTC(2026, 10, 15, 9, 30), pages: 1 };
}
const built = (compiled: CompiledPaper) => async (tool: string) => tool === 'paper_build' ? { success: true, text: JSON.stringify(compiled) } : { success: true, text: '' };

test('the policy runs paper edits, asks before other changes and refuses to leave the worktree', t => {
  assert.equal(decide('paper', 'read', 'data.csv').tier, 'safe');
  assert.equal(decide('paper', 'edit', 'sections/intro.tex').tier, 'safe');
  assert.equal(decide('paper', 'create', 'refs.bib').tier, 'safe');
  assert.equal(decide('paper', 'overwrite', 'main.tex').tier, 'ask');
  for (const file of ['data.csv', 'analysis.py', 'paper.sty', 'latexmkrc', 'figure.png']) assert.equal(decide('paper', 'edit', file).tier, 'ask', file);
  assert.equal(decide('paper', 'delete', 'main.tex').tier, 'ask');
  assert.equal(decide('paper', 'move', 'main.tex').tier, 'ask');
  assert.equal(decide('full', 'delete', 'main.tex').tier, 'safe');
  assert.equal(decide('read-only', 'edit', 'main.tex').tier, 'refuse');
  const dir = paper();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  assert.equal(resolveInside(dir, 'sections/method.tex').rel, 'sections/method.tex');
  assert.throws(() => resolveInside(dir, '../outside.tex'), /outside the task worktree/);
  assert.throws(() => resolveInside(dir, '/etc/passwd'), /outside the task worktree/);
  assert.throws(() => resolveInside(dir, '.git/config'), /Git's own folder/);
  fs.symlinkSync(os.tmpdir(), path.join(dir, 'escape'), 'junction');
  assert.throws(() => resolveInside(dir, 'escape/x.tex'), /outside the task worktree/);
});

test('the reading text sees through macros, line breaks and comments, and remembers source offsets', () => {
  const source = String.raw`We present \method, a model that \emph{learns} % hidden
to~fly \cite{a,b}.`;
  const macros = simpleMacros([String.raw`\newcommand{\method}{FlowNet} \newcommand{\vect}[1]{\mathbf{#1}}`]);
  assert.deepEqual([...macros], [['method', 'FlowNet']]);
  const view = project(source, macros);
  assert.equal(view.text, 'We present FlowNet, a model that learns to fly [cite].');
  const at = view.text.indexOf('to fly');
  assert.equal(source.slice(view.offsets[at], view.offsets[at] + 2), 'to');
});

test('the paper map is made from the build: the title TeX stored, the printed abstract and the PDF\'s numbering', { skip: !hasTeX() }, async () => {
  const dir = paper(), compiled = compile(dir);
  const map = await paperMap(dir, { compiled });
  assert.match(map.text, /^Made from the build of 09:30 UTC \(1 pages\)/);
  assert.match(map.text, /^Title \(main\.tex:4\): Learning to Fly$/m);
  assert.match(map.text, /Abstract \(main\.tex:8-9\):\nWe present FlowNet, a model that learns to fly\.$/m);
  assert.match(map.text, /^Main file: main\.tex \(class article\)$/m);
  assert.match(map.text, /^Files TeX read \(2\): main\.tex \(20 lines\), sections\/method\.tex \(6 lines\)$/m);
  assert.match(map.text, /^- 1 Introduction \(p\. 1\) — main\.tex:11-14 \(\d+ words\) \[sec:intro\]$/m);
  assert.match(map.text, /^- 2 Method \(p\. 1\) — sections\/method\.tex:1-5 \(\d+ words\) \[sec:method\]$/m);
  assert.match(map.text, /^ {2}- 2\.1 Loss \(p\. 1\) — sections\/method\.tex:3-5 /m);
  assert.match(map.text, /^- 3 Results \(p\. 1\) — main\.tex:16-18 /m);
  assert.match(map.text, /^Undefined references in that build: fig:missing$/m);
  assert.match(map.text, /^- figure 1 \(p\. 1\) fig:arch sections\/method\.tex:5 "The architecture of the model\."$/m);
  assert.match(map.text, /\\method, \\vect\[1\]/);
  assert.match(map.text, /^References: 1 entry in refs\.bib, 1 cited\.$/m);
  // Edits after the build keep its structure, with the lines carried over.
  fs.writeFileSync(path.join(dir, 'sections', 'method.tex'), '% Notes\n% more notes\n' + fs.readFileSync(path.join(dir, 'sections', 'method.tex'), 'utf8'));
  const later = await paperMap(dir, { compiled });
  assert.match(later.text, /^Edited since that build: sections\/method\.tex\./m);
  assert.match(later.text, /^- 2 Method \(p\. 1\) — sections\/method\.tex:3-7 /m);
  assert.match(later.text, /^ {2}- 2\.1 Loss \(p\. 1\) — sections\/method\.tex:5-7 /m);
  // Without a build there is no outline to guess at.
  const none = await paperMap(dir);
  assert.match(none.text, /^The paper has not been compiled yet, so there is no map of its sections\./);
  assert.equal(none.outline.length, 0);
});

test('after the first map, a turn brings only what changed in it', () => {
  const map = 'Title (main.tex:4): Fly\n\n- 1 Introduction (p. 1)\n- 2 Method (p. 2)\n- 3 Results (p. 3)\n- 4 Discussion (p. 4)';
  assert.equal(mapUpdate(map, map), '');
  const update = mapUpdate(map, map.replace('2 Method (p. 2)', '2 Approach (p. 2)'))!;
  assert.match(update, /^<paper-map-update>/);
  assert.match(update, /^- - 2 Method \(p\. 2\)\n\+ - 2 Approach \(p\. 2\)$/m);
  assert.doesNotMatch(update, /Introduction/);
  assert.equal(mapUpdate(map, 'Something else entirely\nand more'), null, 'A map that mostly changed is sent whole');
});

function host(dir: string, overrides: Partial<ToolHost> = {}): ToolHost & { approvals: string[] } {
  const approvals: string[] = [];
  return {
    approvals, cwd: dir, mode: () => 'paper', approve: async request => { approvals.push(request.title); return true; }, ask: async () => [],
    papilot: async () => ({ success: true, text: '' }), lastBuild: () => null, recordBuild: () => {}, chore: () => null, enterChore: async () => true, exitChore: () => {},
    ...overrides,
  };
}
const call = async (tools: ReturnType<typeof writerTools>, name: string, params: unknown, signal?: AbortSignal) => {
  const result = await tools.find(tool => tool.name === name)!.execute('id', params as never, signal, undefined, undefined as never);
  return result.content.map(part => part.type === 'text' ? part.text : '[image]').join('\n');
};

test('the paper tools find text, outline sections and edit LaTeX without asking', { skip: !hasTeX() }, async () => {
  const dir = paper(), h = host(dir, { papilot: built(compile(paper())) }), tools = writerTools(h);
  assert.deepEqual(tools.map(tool => tool.name).filter(name => ['run_command', 'enter_chore_mode', 'search_text'].includes(name)), ['search_text', 'enter_chore_mode', 'run_command']);
  const found = await call(tools, 'search_text', { query: 'FlowNet is fast' });
  assert.match(found, /^main\.tex:12: ….*FlowNet is fast\./m);
  assert.match(await call(tools, 'search_text', { query: 'section [ref] and in [cite], it generalizes' }), /main\.tex:12-14/);
  assert.match(await call(tools, 'paper_outline', { section: 'sec:method' }), /^- 2 Method \(p\. 1\) — sections\/method\.tex:1-5 .*\n {2}- 2\.1 Loss/);
  assert.match(await call(tools, 'read_file', { section: 'Loss' }), /sections\/method\.tex:3-5/);
  assert.match(await call(tools, 'find_references', { name: 'sec:method' }), /label: sections\/method\.tex:1.*\nreference: main\.tex:12/s);
  const diff = await call(tools, 'edit_file', { path: 'sections/method.tex', edits: [{ old_text: 'The loss is small.', new_text: 'The loss is tiny.' }] });
  assert.match(diff, /-The loss is small\.\n\+The loss is tiny\./);
  assert.deepEqual(h.approvals, []);
  await assert.rejects(call(tools, 'edit_file', { path: 'main.tex', edits: [{ old_text: 'section', new_text: 'x' }] }), /more than once/);
});

test('the writer reads, edits and replaces a CRLF file in its own line endings', async () => {
  const dir = paper(), h = host(dir), tools = writerTools(h), file = path.join(dir, 'sections/windows.tex');
  fs.writeFileSync(file, 'First line.\r\nSecond line.\r\nThird line.\r\n');
  assert.doesNotMatch(await call(tools, 'read_file', { path: 'sections/windows.tex' }), /\r/, 'lines are shown without CR');
  // A model copies what it read, with LF line breaks.
  await call(tools, 'edit_file', { path: 'sections/windows.tex', edits: [{ old_text: 'First line.\nSecond line.', new_text: 'First line.\nA new line.\nSecond line.' }] });
  assert.equal(fs.readFileSync(file, 'utf8'), 'First line.\r\nA new line.\r\nSecond line.\r\nThird line.\r\n');
  await call(tools, 'write_file', { path: 'sections/windows.tex', content: 'Only line.\nLast line.\n' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'Only line.\r\nLast line.\r\n');
  // Two passages that differ only in line endings look alike in read_file, so neither is edited.
  const mixed = 'Same text.\nNext.\nOther.\r\nSame text.\r\nNext.\r\n';
  fs.writeFileSync(file, mixed);
  await assert.rejects(call(tools, 'edit_file', { path: 'sections/windows.tex', edits: [{ old_text: 'Same text.\nNext.', new_text: 'Changed.' }] }), /more than once/);
  assert.equal(fs.readFileSync(file, 'utf8'), mixed);
  const twins = 'A\r\nB\nC\nA\nB\nC\n';
  fs.writeFileSync(file, twins);
  await assert.rejects(call(tools, 'edit_file', { path: 'sections/windows.tex', edits: [{ old_text: 'A\nB\nC', new_text: 'Changed.' }] }), /more than once/);
  assert.equal(fs.readFileSync(file, 'utf8'), twins);
  // A trailing CR stands for a line end, not part of a longer line.
  fs.writeFileSync(file, 'Sample size = 10\r\n');
  await assert.rejects(call(tools, 'edit_file', { path: 'sections/windows.tex', edits: [{ old_text: 'Sample size = 1\r', new_text: 'Sample size = 2\r' }] }), /not found/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'Sample size = 10\r\n');
});

test('changing data asks first, a declined change is not made, and commands need chore mode', async () => {
  const dir = paper(), declined = host(dir, { approve: async () => false });
  await assert.rejects(call(writerTools(declined), 'edit_file', { path: 'data.csv', edits: [{ old_text: '1,2', new_text: '1,3' }] }), /declined/);
  assert.equal(fs.readFileSync(path.join(dir, 'data.csv'), 'utf8'), 'x,y\n1,2\n');
  const h = host(dir);
  await call(writerTools(h), 'edit_file', { path: 'data.csv', edits: [{ old_text: '1,2', new_text: '1,3' }] });
  assert.deepEqual(h.approvals, ['Edit data.csv']);
  await assert.rejects(call(writerTools(h), 'run_command', { command: 'echo hi' }), /only in chore mode/);
  const readOnly = writerTools(host(dir, { mode: () => 'read-only' })).map(tool => tool.name);
  assert.ok(readOnly.includes('search_text') && !readOnly.includes('edit_file') && !readOnly.includes('run_command'));
});

test('supervised Writer requires per-command approval even inside chore mode', async () => {
  const dir = paper();
  try {
    const declined = host(dir, { mode: () => 'supervised', chore: () => ({ reason: 'Check output' }), approve: async () => false });
    await assert.rejects(call(writerTools(declined), 'run_command', { command: 'echo should-not-run > out.txt' }), /declined/);
    assert.equal(fs.existsSync(path.join(dir, 'out.txt')), false);

    const accepted = host(dir, { mode: () => 'supervised', chore: () => ({ reason: 'Check output' }) });
    const out = await call(writerTools(accepted), 'run_command', { command: 'echo supervised-ok' });
    assert.match(out, /supervised-ok/);
    assert.deepEqual(accepted.approvals, ['Run shell command']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

for (const scenario of ['timeout', 'cancel', 'cancel without pipes']) test(`chore commands stop their descendants on ${scenario}`, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot command ')), stop = new AbortController();
  const tools = writerTools(host(dir, { chore: () => ({ reason: 'Test cancellation' }) }));
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  let deadline: ReturnType<typeof setTimeout> | undefined;
  fs.writeFileSync(path.join(dir, 'child.cjs'), `
    const fs = require('node:fs');
    process.on('SIGTERM', () => {});
    fs.writeFileSync('child.pid', String(process.pid));
    setInterval(() => fs.appendFileSync('writes', 'x'), 20);
  `);
  fs.writeFileSync(path.join(dir, 'parent.cjs'), `
    require('node:fs').writeFileSync('parent.pid', String(process.pid));
    require('node:child_process').spawn(process.execPath, ['child.cjs'], { stdio: ${JSON.stringify(scenario === 'cancel without pipes' ? 'ignore' : 'inherit')} });
    setInterval(() => {}, 1000);
  `);
  try {
    const result = call(tools, 'run_command', { command: `"${process.execPath}" parent.cjs`, timeout_seconds: scenario === 'timeout' ? 2 : 60 }, stop.signal);
    let finished: string | undefined;
    void result.then(output => { finished = output; }, error => { finished = String(error); });
    const bounded = Promise.race([result, new Promise<never>((_, reject) => { deadline = setTimeout(() => reject(new Error('The command did not stop its descendants')), 8000); })]);
    void bounded.catch(() => {}); // Readiness can fail before this is awaited.
    // The descendant installs a SIGTERM handler before the cancellation lands.
    for (let i = 0; i < 200 && finished === undefined && !fs.existsSync(path.join(dir, 'writes')); i++) await wait(10);
    assert.ok(fs.existsSync(path.join(dir, 'writes')), finished || 'The descendant started writing');
    if (scenario !== 'timeout') stop.abort();
    const output = await bounded;
    if (scenario === 'timeout') assert.match(output, /stopped after 2 s/);
    // Descendants with closed output pipes must also stop before the tool returns.
    await wait(100);
    const writes = fs.readFileSync(path.join(dir, 'writes'), 'utf8');
    await wait(150);
    assert.equal(fs.readFileSync(path.join(dir, 'writes'), 'utf8'), writes);
  } finally {
    clearTimeout(deadline); stop.abort();
    for (const file of ['parent.pid', 'child.pid']) {
      if (fs.existsSync(path.join(dir, file))) killTree(Number(fs.readFileSync(path.join(dir, file), 'utf8')), 'SIGKILL');
    }
    await wait(100);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a chore command cancelled before it starts does not write to the worktree', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot cancelled command '));
  try {
    const tools = writerTools(host(dir, { chore: () => ({ reason: 'Already cancelled' }) }));
    await assert.rejects(call(tools, 'run_command', { command: 'echo changed > changed.txt' }, AbortSignal.abort()), { name: 'AbortError' });
    assert.equal(fs.existsSync(path.join(dir, 'changed.txt')), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Claude subscription tokens are refused and credentials stay in Papilot', async () => {
  const { AuthStorage } = await import('@mariozechner/pi-coding-agent');
  const storage = AuthStorage.inMemory();
  const credentials = new WriterCredentials(storage, { ANTHROPIC_API_KEY: 'sk-ant-oat01-abc', OPENAI_API_KEY: 'sk-test' });
  assert.ok(claudeSubscription('sk-ant-oat01-abc'));
  assert.equal(credentials.usable('anthropic'), false);
  assert.throws(() => credentials.setKey('anthropic', 'sk-ant-oat01-xyz'), /subscription token/);
  credentials.setKey('anthropic', 'sk-ant-api03-key');
  assert.equal(credentials.usable('anthropic'), true);
  const status = credentials.status().providers;
  assert.deepEqual(status.filter(p => p.configured).map(p => [p.id, p.source]), [['anthropic', 'stored'], ['openai', 'environment']]);
  assert.deepEqual(status.filter(p => p.kind === 'login').map(p => p.id), ['openai-codex', 'github-copilot']);
});

test('tool calls show as file changes, commands, page views or named tools', () => {
  assert.equal(toolItem('1', 'edit_file', { path: 'a.tex' }).type, 'fileChange');
  assert.equal(toolItem('2', 'run_command', { command: 'make' }).type, 'commandExecution');
  assert.deepEqual(toolItem('3', 'view_pages', { pages: ['3'] }), { id: '3', type: 'dynamicToolCall', tool: 'view_pdf', arguments: { pages: ['3'] }, status: 'inProgress' });
  assert.equal(toolItem('4', 'search_text', { query: 'flow' }).text, 'Search text flow');
});

test('Papilot Writer runs a turn on Pi: map first, approvals through Papilot, chore mode within the turn', { timeout: 60000, skip: !hasTeX() }, async () => {
  const dir = paper(), compiled = compile(dir), data = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot writer data '));
  const ai = await import('@mariozechner/pi-ai'), { AuthStorage } = await import('@mariozechner/pi-coding-agent');
  const faux = ai.registerFauxProvider({ provider: 'faux', models: [{ id: 'writer', reasoning: false }] });
  const prompts: string[] = [];
  faux.setResponses([
    context => { prompts.push(JSON.stringify(context.messages.at(-1))); return ai.fauxAssistantMessage(ai.fauxToolCall('edit_file', { path: 'sections/method.tex', edits: [{ old_text: 'small', new_text: 'tiny' }] }), { stopReason: 'toolUse' }); },
    ai.fauxAssistantMessage(ai.fauxToolCall('edit_file', { path: 'data.csv', edits: [{ old_text: '1,2', new_text: '1,3' }] }), { stopReason: 'toolUse' }),
    ai.fauxAssistantMessage(ai.fauxToolCall('enter_chore_mode', { chore: 'Count lines', plan: 'wc -l data.csv' }), { stopReason: 'toolUse' }),
    context => { prompts.push(JSON.stringify(context.messages.at(-1))); return ai.fauxAssistantMessage(ai.fauxToolCall('run_command', { command: 'echo chore-done' }), { stopReason: 'toolUse' }); },
    ai.fauxAssistantMessage(ai.fauxToolCall('exit_chore_mode', { summary: 'Counted.' }), { stopReason: 'toolUse' }),
    ai.fauxAssistantMessage('Made the loss tiny.'),
    context => { prompts.push(JSON.stringify(context.messages.at(-1))); return ai.fauxAssistantMessage('It reads well.'); },
  ]);
  try {
    // Refreshing the registry would drop the faux provider's registration.
    class Writer extends WriterAgent { available() { return [faux.getModel()] as never; } async refreshModels() {} }
    const agent = new Writer({ dir: data, auth: AuthStorage.inMemory({ faux: { type: 'api_key', key: 'test' } }) });
    const notes: any[] = [], requests: any[] = [];
    agent.on('notification', note => notes.push(note));
    agent.on('request', request => {
      // Papilot answers where the latest build is.
      if (request.method === 'item/tool/call' && request.params.tool === 'paper_build') { setImmediate(() => agent.respond(request.id, { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify(compiled) }] })); return; }
      requests.push(request); setImmediate(() => agent.respond(request.id, { decision: 'accept' }));
    });
    await agent.start();
    const { thread } = await agent.request('thread/start', { cwd: dir, developerInstructions: 'Task instructions.' });
    const done = new Promise<any>(resolve => agent.on('notification', note => { if (note.method === 'turn/completed') resolve(note.params.turn); }));
    await agent.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Make the loss tiny.' }], model: 'faux/writer' });
    const turn = await done;
    assert.equal(turn.status, 'completed', turn.error?.message);
    assert.match(prompts[0], /<paper-map>[\s\S]*Title \(main\.tex:4\): Learning to Fly[\s\S]*Make the loss tiny\./);
    assert.match(prompts[1], /Chore mode is now on for: Count lines/);
    assert.match(fs.readFileSync(path.join(dir, 'sections/method.tex'), 'utf8'), /The loss is tiny\./);
    assert.equal(fs.readFileSync(path.join(dir, 'data.csv'), 'utf8'), 'x,y\n1,3\n');
    assert.deepEqual(requests.map(r => r.method), ['item/fileChange/requestApproval', 'item/commandExecution/requestApproval']);
    assert.match(requests[1].params.reason, /Enter chore mode: Count lines/);
    const completed = notes.filter(n => n.method === 'item/completed').map(n => n.params.item);
    assert.deepEqual(completed.filter(item => item.type === 'fileChange').map(item => item.changes[0].path), ['sections/method.tex', 'data.csv']);
    assert.match(completed.find(item => item.type === 'commandExecution').aggregatedOutput, /chore-done/);
    assert.equal(completed.at(-1).text, 'Made the loss tiny.');
    assert.ok(fs.existsSync(path.join(data, 'sessions', `${thread.id}.jsonl`)), 'the session is kept for resuming');
    // The next turn brings only what changed in the map: the edited file.
    const again = new Promise<any>(resolve => agent.on('notification', note => { if (note.method === 'turn/completed') resolve(note.params.turn); }));
    await agent.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Does it read well?' }], model: 'faux/writer' });
    assert.equal((await again).status, 'completed');
    assert.doesNotMatch(prompts[2], /<paper-map>/);
    assert.match(prompts[2], /<paper-map-update>[\s\S]*\+ Edited since that build: sections\/method\.tex\.[\s\S]*Does it read well\?/);
    agent.close();
  } finally { faux.unregister(); }
});

test('models come from each provider\'s own list, with Pi\'s entries only as templates', async () => {
  const ai = await import('@mariozechner/pi-ai');
  const { listModels, fromList } = await import('../src/server/writer/models.ts');
  const builtins = ai.getModels('openai-codex') as any[];
  const token = ['x', Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-1' } })).toString('base64url'), 'y'].join('.');
  let seen: { url: string; headers: any } | null = null;
  const fetcher = async (url: string, init?: RequestInit) => {
    seen = { url, headers: init?.headers };
    return new Response(JSON.stringify({ models: [
      { slug: 'gpt-6-mini', display_name: 'GPT-6 Mini', priority: 2, visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] },
      { slug: 'gpt-6-astra', display_name: 'GPT-6-Astra', priority: 1, visibility: 'list', context_window: 400000 },
      { slug: 'internal-eval', priority: 0, visibility: 'hide' },
    ] }));
  };
  const listed = await listModels('openai-codex', token, builtins[0], fetcher, '0.164.0');
  assert.match(seen!.url, /\/codex\/models\?client_version=0\.164\.0$/);
  assert.equal(seen!.headers['chatgpt-account-id'], 'acct-1');
  assert.deepEqual(listed!.map(entry => entry.id), ['gpt-6-astra', 'gpt-6-mini'], 'Hidden models are left out; the backend\'s order is kept');
  const models = fromList(listed!, builtins);
  assert.equal(models[0].name, 'GPT-6-Astra');
  assert.equal(models[0].contextWindow, 400000);
  assert.equal(models[0].api, builtins[0].api, 'Request settings come from a built-in entry');
  assert.equal(models[0].baseUrl, builtins[0].baseUrl);
  assert.deepEqual(models[0].cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, 'An unknown model has no made-up prices');
});

test('Papilot Writer lists the provider\'s models and falls back to Pi\'s entries when the list is unavailable', async () => {
  const { AuthStorage } = await import('@mariozechner/pi-coding-agent');
  let online = true;
  const fetcher = async (url: string) => {
    if (!online) throw new Error('offline');
    assert.equal(url, 'https://api.openai.com/v1/models');
    return new Response(JSON.stringify({ data: [{ id: 'gpt-6' }, { id: 'text-embedding-3-large' }, { id: 'gpt-realtime' }, { id: 'gpt-5.4' }] }));
  };
  const listed = new WriterAgent({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'papilot writer models ')), auth: AuthStorage.inMemory({ openai: { type: 'api_key', key: 'sk-test' } }), env: {}, fetch: fetcher });
  await listed.start();
  const data = (await listed.request('model/list')).data, ids = data.map((model: any) => model.model);
  assert.ok(data.every((model: any) => model.source === 'OpenAI' && !model.displayName.includes(' · ')), 'The provider is a group in the picker, not a suffix');
  assert.deepEqual([...ids].sort(), ['openai/gpt-5.4', 'openai/gpt-6']);
  online = false;
  const offline = new WriterAgent({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'papilot writer models ')), auth: AuthStorage.inMemory({ openai: { type: 'api_key', key: 'sk-test' } }), env: {}, fetch: fetcher });
  await offline.start();
  const fallback = (await offline.request('model/list')).data.map((model: any) => model.model);
  assert.ok(fallback.length > 2 && fallback.every((id: string) => id.startsWith('openai/')), 'Pi\'s built-in entries stand in');

  // Refresh forces a new fetch and preserves the last good catalog on transient failure.
  let fetchCount = 0;
  let models = [{ id: 'gpt-6' }, { id: 'gpt-5.4' }];
  let failFetch = false;
  const refreshed = new WriterAgent({
    dir: fs.mkdtempSync(path.join(os.tmpdir(), 'papilot writer refresh ')),
    auth: AuthStorage.inMemory({ openai: { type: 'api_key', key: 'sk-test' } }),
    env: {},
    fetch: async () => {
      fetchCount++;
      if (failFetch) throw new Error('temporary outage');
      return new Response(JSON.stringify({ data: models }));
    },
  });
  await refreshed.start();
  assert.deepEqual((await refreshed.request('model/list')).data.map((m: any) => m.model).sort(), ['openai/gpt-5.4', 'openai/gpt-6']);
  assert.equal(fetchCount, 1);
  models = [{ id: 'gpt-6.2' }, { id: 'gpt-6' }];
  await refreshed.refresh();
  assert.equal(fetchCount, 2, 'refresh bypasses CATALOG_TTL');
  assert.deepEqual((await refreshed.request('model/list')).data.map((m: any) => m.model).sort(), ['openai/gpt-6', 'openai/gpt-6.2']);
  failFetch = true;
  const [firstFail, secondFail] = await Promise.allSettled([refreshed.refresh(), refreshed.refresh()]);
  assert.equal(firstFail.status, 'rejected');
  assert.equal(secondFail.status, 'rejected');
  assert.match(String(firstFail.reason), /temporary outage/);
  assert.match(String(secondFail.reason), /temporary outage/);
  assert.equal(fetchCount, 3, 'concurrent failing refreshes share one probe and both report the error');
  assert.deepEqual((await refreshed.request('model/list')).data.map((m: any) => m.model).sort(), ['openai/gpt-6', 'openai/gpt-6.2'], 'transient refresh failure preserves the last good catalog');
});

test('tool calls read as sentences and a run of them as a summary of what happened', async () => {
  const { toolSentence, toolSummary, toolIcon } = await import('../src/web/tool-calls.ts');
  const tool = (id: string, name: string, args: Record<string, unknown>) => {
    const item = toolItem(id, name, args) as any;
    return { id, taskId: 't', createdAt: 0, type: 'tool', text: item.text, tool: { kind: item.kind, target: item.target, ...(item.lines ? { lines: item.lines } : {}) } };
  };
  const read = tool('2', 'read_file', { path: 'paper.tex', start_line: 1, end_line: 362 });
  assert.equal(toolSentence(read), 'Read paper.tex, lines 1–362');
  assert.equal(toolIcon(read), 'paper');
  const items = [tool('1', 'list_files', {}), read, tool('3', 'read_file', { path: 'sections/intro.tex' }), tool('4', 'read_file', { path: 'paper.tex', start_line: 363 }),
    tool('5', 'search_text', { query: 'flow' }), tool('6', 'search_source', { pattern: '\\cite' }), { id: '7', taskId: 't', createdAt: 0, type: 'command', text: 'make' }];
  const summary = toolSummary(items, () => []);
  assert.equal(summary.text, 'Listed the files, read 2 files, searched 2 times, ran 1 command');
  assert.equal(summary.icon, 'paper', 'The icon follows what the run did most');
  assert.equal(toolSummary([tool('8', 'read_file', { path: 'macros.tex' })], () => []).text, 'Read macros.tex');
  assert.equal(toolSentence({ id: '9', taskId: 't', createdAt: 0, type: 'tool', text: 'server / tool' }), null, 'Other agents keep their own text');
});

test('a read names the sections it covered and the pages they print on', { skip: !hasTeX() }, async () => {
  const { sectionsOf } = await import('../src/server/writer/tools.ts');
  const { toolSentence, toolNote, toolSummary } = await import('../src/web/tool-calls.ts');
  const dir = paper(), compiled = compile(dir), outline = (await paperMap(dir, { compiled })).outline;
  assert.deepEqual(sectionsOf(outline, 'sections/method.tex', 1, 5), { sections: [{ number: '2', title: 'Method' }] }, 'A section read whole is named at its highest level');
  assert.deepEqual(sectionsOf(outline, 'sections/method.tex', 4, 4), { sections: [{ number: '2.1', title: 'Loss' }], partial: true }, 'Part of a section names the innermost one');
  assert.equal(sectionsOf(outline, 'refs.bib', 1, 3), null);
  // The pages come from SyncTeX through Papilot; the read reports both.
  const asked: any[] = [];
  const tools = writerTools(host(dir, { papilot: async (tool, args) => { asked.push([tool, args]); return tool === 'paper_build' ? built(compiled)(tool) : { success: true, text: '[4,5]' }; } }));
  const read = tools.find(item => item.name === 'read_file')!;
  const result: any = await read.execute('call', { path: 'sections/method.tex', start_line: 3, end_line: 5 }, undefined, undefined, undefined as never);
  assert.ok(asked.some(([tool]) => tool === 'source_pages'));
  assert.deepEqual(result.details.place, { sections: [{ number: '2.1', title: 'Loss' }], pages: [4, 5] });
  const item = { id: 'r', taskId: 't', createdAt: 0, type: 'tool', text: '', tool: { kind: 'read', target: 'sections/method.tex', lines: '3-5', place: result.details.place } };
  assert.equal(toolSentence(item), 'Read §2.1 Loss');
  assert.equal(toolNote(item), 'pages 4–5 · sections/method.tex, lines 3–5');
  assert.equal(toolSummary([item, { ...item, id: 's', tool: { ...item.tool, target: 'main.tex', place: { sections: [], pages: [2, 2] } } }], () => []).text, 'Read 2 files on pages 2–5');
});

test('The context breakdown names what fills the window and adds up to what the provider counted', () => {
  const map = '<paper-map>' + 'x'.repeat(4000) + '</paper-map>';
  const session = {
    systemPrompt: 's'.repeat(8000),
    getActiveToolNames: () => ['read_file'],
    getAllTools: () => [{ name: 'read_file', description: 'd'.repeat(400), parameters: {} }, { name: 'unused', description: 'u'.repeat(9000), parameters: {} }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: map + 'Tighten the abstract.' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'r'.repeat(400) }, { type: 'toolCall', name: 'read_file', arguments: { path: 'main.tex' } }] },
      { role: 'toolResult', content: [{ type: 'text', text: 't'.repeat(2000) }, { type: 'image' }] },
      { role: 'compactionSummary', summary: 'm'.repeat(800) },
    ],
  } as any;
  const parts = contextBreakdown(session, 10000, 200000);
  const of = (id: string) => parts.find(part => part.id === id)?.tokens || 0;
  assert.deepEqual(parts.map(part => part.id), ['system', 'tools', 'map', 'messages', 'replies', 'toolCalls', 'toolResults', 'summaries', 'reserve', 'free']);
  assert.equal(parts.filter(part => part.id !== 'reserve' && part.id !== 'free').reduce((sum, part) => sum + part.tokens, 0), 10000, 'The used parts add up to the reported total');
  assert.equal(of('reserve'), COMPACTION_RESERVE);
  assert.equal(of('free'), 200000 - 10000 - COMPACTION_RESERVE);
  assert.ok(of('system') > of('map') && of('map') > of('messages'), 'The paper map is told apart from what the author wrote');
  assert.ok(of('tools') < of('replies') * 2, 'Inactive tools are not counted');
  // Near the limit, the reserve is only what is left.
  const full = contextBreakdown(session, 195000, 200000);
  assert.equal(full.find(part => part.id === 'reserve')?.tokens, 5000);
  assert.equal(full.find(part => part.id === 'free')?.tokens, 0);
});

test('the paper map leaves out what TeX skipped: comments, a comment environment and a switched-off part', { skip: !hasTeX() }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot writer title '));
  fs.writeFileSync(path.join(dir, 'main.tex'), String.raw`\documentclass{article}
\usepackage{verbatim}
% \title{An Old Working Title}
\title{The Real Title}
\begin{document}
\begin{abstract}
We cut errors by 50\% overall. % not this
\begin{comment}
A draft sentence.
\end{comment}
\end{abstract}
\iffalse
\section{Hidden}
\fi
\section{Shown}
Text.
\end{document}
`);
  const map = await paperMap(dir, { compiled: compile(dir) });
  assert.match(map.text, /^Title \(main\.tex:4\): The Real Title$/m);
  assert.match(map.text, /^Abstract \(main\.tex:7-10\):\nWe cut errors by 50% overall\.$/m);
  assert.match(map.text, /^- 1 Shown \(p\. 1\) — main\.tex:15-16 /m);
  assert.doesNotMatch(map.text, /Old Working Title|draft sentence|not this|Hidden/);
  assert.equal(blankComments('a\\% b % c\n\\\\% d'), 'a\\% b    \n\\\\   ', 'An escaped % stays; one after \\\\ starts a comment');
});

test('an edit is shown as its diff and named by the parts of the paper it changed', () => {
  const heading = (id: string, number: string, title: string, level: number, ranges: [number, number][], page: string, parent: string | null = null) =>
    ({ id, number, title, kind: 'section', level, file: 'main.tex', line: ranges[0][0], labels: [], ranges: { 'main.tex': ranges }, parent, page });
  const outline = [heading('s1', '1', 'Introduction', 1, [[10, 30]], '1'), heading('s2', '2', 'Parsing', 1, [[31, 80]], '3'), heading('s2.1', '2.1', 'A Simple Implementation', 2, [[40, 60]], '4', 's2')];
  const diff = '--- a/main.tex\n+++ b/main.tex\n@@ -12,2 +12,3 @@\n a\n-b\n+c\n+d\n@@ -44,1 +45,1 @@\n-x\n+y\n@@ -50,1 +51,1 @@\n-p\n+q\n';
  const edit = fileEdit('main.tex', diff, outline);
  assert.equal(edit.added, 4); assert.equal(edit.removed, 3);
  assert.deepEqual(edit.places, [
    { sections: [{ number: '1', title: 'Introduction' }], page: '1', lines: '12–14', added: 2, removed: 1 },
    { sections: [{ number: '2.1', title: 'A Simple Implementation' }], page: '4', lines: '45–51', added: 2, removed: 2 },
  ]);
  assert.match(edit.diff!, /\+d/);
  // A new file comes as its whole text, and a file outside the paper has no places.
  const added = fileEdit('notes.md', 'one\ntwo\n', outline, 'add');
  assert.deepEqual([added.added, added.removed, added.places], [2, 0, undefined]);
  assert.match(added.diff!, /^@@ -0,0 \+1,2 @@\n\+one\n\+two/);
});

test('references, contents and macros are read from LaTeX\'s syntax, not its look', async () => {
  const dir = paper();
  fs.appendFileSync(path.join(dir, 'sections', 'method.tex'), String.raw`% \ref{sec:method} in a comment is not a reference
\verb|\cite{smith2020}| is code. \Cref{sec:intro,sec:method} and \citep[p.~2]{jones,smith2020}.
\DeclareRobustCommand{\loss}{L} \def\fast{quick} \loss\ is \fast.
`);
  const tools = writerTools(host(dir));
  const found = await call(tools, 'find_references', { name: 'sec:method' });
  assert.deepEqual(found.split('\n').map(line => line.split(': ').slice(0, 2).join(': ')), ['label: sections/method.tex:1', 'reference: main.tex:12', 'reference: sections/method.tex:7']);
  const cited = await call(tools, 'find_references', { name: 'smith2020' });
  assert.deepEqual(cited.split('\n').map(line => line.split(': ').slice(0, 2).join(': ')), ['bib entry: refs.bib:1', 'citation: main.tex:13', 'citation: sections/method.tex:7']);
  const loss = await call(tools, 'find_references', { name: '\\loss' });
  assert.deepEqual(loss.split('\n').map(line => line.split(': ').slice(0, 2).join(': ')), ['definition: sections/method.tex:8']);
  assert.match(await call(tools, 'find_references', { name: '\\fast' }), /^definition: sections\/method\.tex:8/);
  assert.deepEqual(contentsEntry(String.raw`\protect \numberline {2.1}A \emph {Simple}~Implementation\relax`), { number: '2.1', title: 'A Simple Implementation' });
  assert.deepEqual(contentsEntry('Introduction'), { number: '', title: 'Introduction' });
  assert.equal(onlyInput(String.raw`\input{sections/method}`), true);
  assert.equal(onlyInput(String.raw`\input{a} and text`), false);
  assert.equal(wordCount(String.raw`We train \emph{a} model~\cite{x} % not this
on 3 birds.`), 8, 'A citation counts as one word, as it reads: [cite]');
});


test('Writer uses the common annotation tools without entering shell mode', async () => {
  const received: unknown[] = [];
  const h = host('/unused', { papilot: async (tool, args) => { received.push([tool, args]); return { success: true, text: '{"saved":true}' }; } });
  const tools = writerTools(h);
  assert.equal(await call(tools, 'annotation_create', { key: 'pdf', start: 'p1-l1', end: 'p1-l1', comment: 'Clarify.', group: 'green', stamp: 'Verify', requestId: 'one' }), '{"saved":true}');
  assert.equal(await call(tools, 'annotation_update', { id: 'note-1', revision: 'rev-1', group: null, stamp: 'Polish' }), '{"saved":true}');
  assert.deepEqual(received, [
    ['annotation_create', { key: 'pdf', start: 'p1-l1', end: 'p1-l1', comment: 'Clarify.', group: 'green', stamp: 'Verify', requestId: 'one' }],
    ['annotation_update', { id: 'note-1', revision: 'rev-1', group: null, stamp: 'Polish' }],
  ]);
  const createTool = tools.find(tool => tool.name === 'annotation_create')!;
  const updateTool = tools.find(tool => tool.name === 'annotation_update')!;
  for (const args of [
    { key: 'pdf', start: 'p1-l1', end: 'p1-l1', comment: 'Clarify.', group: 'green', stamp: 'Verify', requestId: 'one' },
    { key: 'pdf', start: 'p1-l1', end: 'p1-l1', group: 'yellow', requestId: 'two' },
  ]) {
    assert.deepEqual(validateToolArguments(createTool, { type: 'toolCall', id: 'c', name: 'annotation_create', arguments: args }), args);
  }
  for (const args of [
    { id: 'note-1', revision: 'rev-1', group: 'red', stamp: 'Check' },
    { id: 'note-1', revision: 'rev-1', group: null, stamp: null },
  ]) {
    assert.deepEqual(validateToolArguments(updateTool, { type: 'toolCall', id: 'u', name: 'annotation_update', arguments: args }), args);
  }
  for (const [tool, bad] of [
    [createTool, { key: 'pdf', start: 'p1-l1', end: 'p1-l1', comment: 'Hi', group: 'blue', requestId: 'bad-1' }],
    [createTool, { key: 'pdf', start: 'p1-l1', end: 'p1-l1', comment: 'Hi', group: '', requestId: 'bad-2' }],
    [createTool, { key: 'pdf', start: 'p1-l1', end: 'p1-l1', comment: 'Hi', stamp: 'a'.repeat(41), requestId: 'bad-3' }],
    [updateTool, { id: 'note-1', revision: 'rev-1', group: 'blue' }],
    [updateTool, { id: 'note-1', revision: 'rev-1', group: '' }],
    [updateTool, { id: 'note-1', revision: 'rev-1', stamp: 'a'.repeat(41) }],
  ] as const) {
    assert.throws(() => validateToolArguments(tool, { type: 'toolCall', id: 'bad', name: tool.name, arguments: bad }), /Validation failed/);
  }
  assert.equal(h.approvals.length, 0);
  assert.equal(writerTools(host('/unused', { mode: () => 'read-only' })).some(tool => tool.name === 'annotation_create'), false);
});

test('MiniMax model discovery filters non-chat entries, constructs M3+ models, replays reasoning, and falls back to M4', async () => {
  const { getModels, getSupportedThinkingLevels, streamSimple } = await import('@mariozechner/pi-ai');
  const { fromList, listModels } = await import('../src/server/writer/models.ts');
  const { AuthStorage } = await import('@mariozechner/pi-coding-agent');
  const credentials = new WriterCredentials(AuthStorage.inMemory(), {});
  for (const [provider, base] of [['minimax', 'https://api.minimax.io/v1'], ['minimax-cn', 'https://api.minimax.cn/v1']] as const) {
    credentials.setKey(provider, 'test-key');
    assert.equal(credentials.usable(provider), true);
    assert.equal(credentials.status().providers.find(p => p.id === provider)?.source, 'stored');
    const builtins = getModels(provider);
    const listed = await listModels(provider, 'test-key', builtins[0], async (url, init) => {
      assert.equal(url, base + '/models');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer test-key');
      return Response.json({
        data: [
          { id: 'MiniMax-M4' }, { id: 'MiniMax-M3.1-Flash' }, { id: 'MiniMax-M3' }, { id: 'MiniMax-M2.5' }, { id: builtins[0].id },
          { id: 'MiniMax-H3' }, { id: 'MiniMax-Hailuo-02' }, { id: 'music-3.0' }, { id: 'image-01' }, { id: 'embo-01' },
        ],
      });
    }, 'test');
    assert.deepEqual(listed?.map(entry => entry.id), ['MiniMax-M4', 'MiniMax-M3.1-Flash', 'MiniMax-M3', 'MiniMax-M2.5', builtins[0].id]);
    const [m4, m3Flash, m3Base, legacyUnlisted, legacyBuiltin] = fromList(listed!, builtins);
    for (const legacy of [legacyUnlisted, legacyBuiltin]) {
      assert.equal(legacy.api, builtins[0].api);
      assert.deepEqual(legacy.input, ['text']);
      assert.equal(legacy.contextWindow, builtins[0].contextWindow);
    }
    for (const model of [m4, m3Flash, m3Base]) {
      assert.equal(model.api, 'openai-completions');
      assert.equal(model.baseUrl, base);
      assert.equal(model.contextWindow, 1_000_000);
      assert.equal(model.maxTokens, 262_144);
      assert.deepEqual(model.input, ['text', 'image']);
    }
    assert.deepEqual(getSupportedThinkingLevels(m4), ['low', 'medium', 'high', 'xhigh']);
    assert.deepEqual(getSupportedThinkingLevels(m3Flash), ['low', 'medium', 'high', 'xhigh']);
    assert.equal(m3Base.reasoning, false);
    let payload: any;
    await streamSimple(m4, {
      messages: [
        { role: 'user', content: 'check section 1', timestamp: 0 },
        {
          role: 'assistant', api: m4.api, provider: m4.provider, model: m4.id, stopReason: 'toolUse', timestamp: 1,
          usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          content: [
            { type: 'thinking', thinking: 'Inspect main.tex first.', thinkingSignature: 'reasoning_content' },
            { type: 'toolCall', id: 'call_1', name: 'read_file', arguments: { path: 'main.tex' } },
          ],
        },
        { role: 'toolResult', toolCallId: 'call_1', toolName: 'read_file', content: [{ type: 'text', text: '\\section{Intro}' }], isError: false, timestamp: 2 },
      ],
    }, {
      apiKey: 'test-key', reasoning: 'xhigh', onPayload(body) { payload = body; throw new Error('captured locally'); },
    }).result();
    assert.equal(payload.model, 'MiniMax-M4');
    assert.equal(payload.reasoning_effort, 'xhigh');
    const replayedAssistant = payload.messages.find((msg: any) => msg.role === 'assistant');
    assert.equal(replayedAssistant?.reasoning_content, 'Inspect main.tex first.');
    assert.equal(replayedAssistant?.tool_calls?.[0]?.id, 'call_1');

    // A discovery outage or non-chat-only list falls back to active M4 instead of retired M2.7 builtins.
    const auth = AuthStorage.inMemory();
    auth.set(provider, { type: 'api_key', key: 'test-key' });
    let mode: 'fail' | 'non-chat' | 'ok' = 'fail';
    const fallbackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-minimax-fallback-'));
    const agent = new WriterAgent({
      dir: fallbackDir,
      auth,
      env: {},
      fetch: async () => mode === 'fail'
        ? new Response('unavailable', { status: 503 })
        : mode === 'non-chat'
          ? Response.json({ data: [{ id: 'MiniMax-H3' }, { id: 'music-3.0' }] })
          : Response.json({ data: [{ id: 'MiniMax-M3.1-Flash' }, { id: 'MiniMax-M4' }] }),
    });
    try {
      await agent.refreshModels();
      assert.deepEqual(agent.available().map(m => `${m.id}:${m.api}:${m.baseUrl}`), [`MiniMax-M4:openai-completions:${base}`]);
      mode = 'non-chat';
      await agent.refreshModels(false, true);
      assert.deepEqual(agent.available().map(m => `${m.id}:${m.api}:${m.baseUrl}`), [`MiniMax-M4:openai-completions:${base}`]);
      mode = 'ok';
      await agent.refreshModels(false, true);
      assert.deepEqual(agent.available().map(m => m.id), ['MiniMax-M4', 'MiniMax-M3.1-Flash']);
      mode = 'fail';
      await agent.refreshModels(false, true);
      assert.deepEqual(agent.available().map(m => m.id), ['MiniMax-M4', 'MiniMax-M3.1-Flash']);
      mode = 'non-chat';
      await agent.refreshModels(false, true);
      assert.deepEqual(agent.available().map(m => m.id), ['MiniMax-M4', 'MiniMax-M3.1-Flash']);
    } finally {
      agent.close();
      fs.rmSync(fallbackDir, { recursive: true, force: true });
    }
  }
});

test('Writer compaction sends lowest supported effort for always-thinking models and cancels empty summaries', async () => {
  const { AuthStorage } = await import('@mariozechner/pi-coding-agent');
  const { createAssistantMessageEventStream } = await import('@mariozechner/pi-ai');
  const dir = paper();
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-compact-effort-'));
  const auth = AuthStorage.inMemory();
  auth.setRuntimeApiKey('always-think', 'test-key');
  const compactReasonings: (string | undefined)[] = [];
  let compactMode: 'empty' | 'error' | 'mixed-repeat-split' | 'text' = 'empty';
  let sawMixedHistory = false, sawMixedPrefix = false;
  const agent = new WriterAgent({
    dir: store,
    auth,
    env: {},
    setup(registry) {
      registry.registerProvider('always-think', {
        baseUrl: 'https://always-think.invalid/v1',
        apiKey: 'always-think',
        api: 'always-think-test',
        models: [{
          id: 'think-only-m4', name: 'Always Think M4', reasoning: true, input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 8192,
          thinkingLevelMap: { off: null, minimal: null, xhigh: 'xhigh' },
        }],
        streamSimple(model, context, options) {
          const stream = createAssistantMessageEventStream();
          const isCompaction = /summarization assistant/i.test(context.systemPrompt || '');
          const promptText = JSON.stringify(context.messages);
          const isTurnPrefix = isCompaction && /PREFIX of a turn/.test(promptText);
          if (isCompaction) {
            compactReasonings.push(options?.reasoning);
            if (compactMode === 'mixed-repeat-split') {
              if (isTurnPrefix) sawMixedPrefix = true;
              else sawMixedHistory = true;
            }
          }
          queueMicrotask(() => {
            if (isCompaction && compactMode === 'error') {
              const errMsg = {
                role: 'assistant' as const, content: [], api: model.api, provider: model.provider, model: model.id,
                usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
                stopReason: 'error' as const, errorMessage: 'provider overloaded', timestamp: Date.now(),
              };
              stream.push({ type: 'error', reason: 'error', error: errMsg });
              stream.end();
              return;
            }
            const thinkingOnly = isCompaction && (compactMode === 'empty' || (compactMode === 'mixed-repeat-split' && isTurnPrefix));
            const content = thinkingOnly
              ? [{ type: 'thinking' as const, thinking: 'Ran out of output budget while thinking.' }]
              : [{
                type: 'text' as const,
                text: isCompaction
                  ? (compactMode === 'mixed-repeat-split'
                    ? '## Goal\nEarlier summary.\n\n---\n\n**Turn Context (split turn):**\n\nOld prefix.'
                    : '## Goal\nKeep section 1 concise.')
                  : 'Done.',
              }];
            const msg = {
              role: 'assistant' as const, content, api: model.api, provider: model.provider, model: model.id,
              usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
              stopReason: (thinkingOnly ? 'length' : 'stop') as 'length' | 'stop',
              timestamp: Date.now(),
            };
            stream.push({ type: 'done', reason: msg.stopReason, message: msg });
            stream.end();
          });
          return stream;
        },
      });
    },
  });
  try {
    agent.on('request', request => {
      if (request.method === 'item/tool/call' && request.params.tool === 'paper_build') {
        setImmediate(() => agent.respond(request.id, { success: false, contentItems: [] }));
      }
    });
    await agent.start();
    const { thread } = await agent.request('thread/start', { cwd: dir, developerInstructions: 'Edit the paper.' });
    const runTurn = async (text: string) => {
      const done = new Promise<any>(resolve => {
        const onNote = (note: any) => {
          if (note.method === 'turn/completed') { agent.off('notification', onNote); resolve(note.params.turn); }
        };
        agent.on('notification', onNote);
      });
      await agent.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text }], model: 'always-think/think-only-m4', effort: 'medium' });
      const turn = await done;
      assert.equal(turn.status, 'completed', turn.error?.message);
    };
    await runTurn('First turn');
    await runTurn('Second turn');
    const session = (agent as any).live.get(thread.id).session;
    // Empty summary on regular compaction is cancelled at low effort.
    await assert.rejects(() => session.compact(), /Compaction cancelled/);
    assert.deepEqual(compactReasonings, ['low']);
    // Provider error inside compaction is cancelled rather than falling back to Pi's unguarded compaction at session effort.
    compactMode = 'error';
    await assert.rejects(() => session.compact(), /Compaction cancelled/);
    assert.deepEqual(compactReasonings, ['low', 'low']);
    // Split-turn thinking-only compaction is also cancelled (heading alone does not pass validation).
    compactMode = 'empty';
    session.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1, reserveTokens: 1000 } });
    await assert.rejects(() => session.compact(), /Compaction cancelled/);
    assert.deepEqual(compactReasonings, ['low', 'low', 'low', 'low']);
    // Valid text summary succeeds on the split turn and saves cleanly.
    compactMode = 'text';
    const result = await session.compact();
    assert.match(result.summary, /Turn Context \(split turn\)/);
    assert.match(result.summary, /Keep section 1 concise/);
    assert.deepEqual(compactReasonings, ['low', 'low', 'low', 'low', 'low', 'low']);
    // Repeated split-turn where history reuses a previous split-turn heading while turn-prefix is empty must still cancel.
    await runTurn('Third turn');
    compactMode = 'mixed-repeat-split';
    await assert.rejects(() => session.compact(), /Compaction cancelled/);
    assert.equal(sawMixedHistory, true);
    assert.equal(sawMixedPrefix, true);
    assert.deepEqual(compactReasonings, ['low', 'low', 'low', 'low', 'low', 'low', 'low', 'low']);
    await agent.closeThread(thread.id);
  } finally {
    agent.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(store, { recursive: true, force: true });
  }
});

test('Writer reads, lists and searches external folders, follows symlinks safely, reads large images, and copies external files into the worktree', async () => {
  const dir = paper();
  const external = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-writer-ext-'));
  try {
    fs.writeFileSync(path.join(external, 'notes.txt'), 'External experiment alpha=0.42\n');
    const png = Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]),
      Buffer.alloc(6 * 1024 * 1024, 1),
    ]);
    fs.writeFileSync(path.join(external, 'huge.png'), png);
    // Symlink external folder inside the worktree, plus a symlink loop to ensure walk terminates.
    fs.symlinkSync(external, path.join(dir, 'linked-exp'));
    fs.mkdirSync(path.join(external, 'nested'));
    fs.symlinkSync(external, path.join(external, 'nested', 'loop'));

    const hPaper = host(dir, { mode: () => 'paper' });
    const toolsPaper = writerTools(hPaper);
    // External read, list and search work without approval or leaving-worktree errors.
    assert.match(await call(toolsPaper, 'read_file', { path: path.join(external, 'notes.txt') }), /alpha=0\.42/);
    assert.match(await call(toolsPaper, 'list_files', { path: external }), /notes\.txt/);
    assert.match(await call(toolsPaper, 'search_source', { pattern: 'alpha=0.42', path: external }), /notes\.txt/);
    // Symlink traversal inside worktree works and does not loop forever.
    const listed = await call(toolsPaper, 'list_files', { path: '.' });
    assert.match(listed, /linked-exp\//);
    assert.match(listed, /notes\.txt/);
    // Large >5 MB images do not fail with a size error or OOM inline base64; Writer returns metadata + on-disk path.
    const bigRead = await call(toolsPaper, 'read_file', { path: path.join(external, 'huge.png') });
    assert.match(bigRead, /huge\.png/);
    assert.match(bigRead, /image\/png/);
    // Small images still return inline image content.
    fs.writeFileSync(path.join(external, 'small.png'), png.subarray(0, 64));
    assert.match(await call(toolsPaper, 'read_file', { path: path.join(external, 'small.png') }), /\[image\]/);
    // Writes still refuse paths outside the worktree.
    await assert.rejects(() => call(toolsPaper, 'write_file', { path: path.join(external, 'out.tex'), content: 'no' }), /outside the task worktree/);
    // copy_file asks in paper mode and copies the external file into the worktree.
    const copied = await call(toolsPaper, 'copy_file', { from: path.join(external, 'notes.txt'), to: 'assets/exp-notes.txt' });
    assert.match(copied, /Copied/);
    assert.equal(hPaper.approvals.length, 1);
    assert.equal(fs.readFileSync(path.join(dir, 'assets/exp-notes.txt'), 'utf8'), 'External experiment alpha=0.42\n');

    // In full mode, copy_file runs without asking and still refuses .git/ or outside destinations.
    const hFull = host(dir, { mode: () => 'full' });
    const toolsFull = writerTools(hFull);
    await call(toolsFull, 'copy_file', { from: path.join(external, 'notes.txt'), to: 'assets/full-notes.txt' });
    assert.equal(hFull.approvals.length, 0);
    await assert.rejects(() => call(toolsFull, 'copy_file', { from: path.join(external, 'notes.txt'), to: '.git/injected' }), /Git's own folder/);
    await assert.rejects(() => call(toolsFull, 'copy_file', { from: path.join(external, 'notes.txt'), to: '../outside.txt' }), /outside the task worktree/);
    assert.deepEqual(toolItem('1', 'copy_file', { from: '/tmp/a.png', to: 'figures/a.png' }), { id: '1', type: 'fileChange', changes: [{ path: 'figures/a.png' }], status: 'inProgress' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(external, { recursive: true, force: true });
  }
});

test('Writer refuses dangling symlinks, symlink loops and .git variants on write tools while preserving legitimate reads and copies', async t => {
  const dir = paper();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-writer-escape-'));
  const bibStubFetch: ToolHost['fetch'] = async () => new Response('@article{doe2026,\n  title = {Test},\n  author = {Doe, Jane},\n  year = {2026}\n}\n');
  try {
    // `.git` trailing-dot/space/case variants are refused even before symlinks are tested.
    for (const variant of ['.git/hooks/post-checkout', '.GIT/config', '.git./hooks/post-checkout', '.git /config', 'sub/.git./config']) {
      assert.throws(() => resolveInside(dir, variant), /Git's own folder/, variant);
    }
    assert.equal(resolveInside(dir, '.gitignore').rel, '.gitignore');
    assert.equal(resolveInside(dir, '..notes.tex').rel, '..notes.tex');

    // Create symlinks; skip only on Windows environments lacking symlink privileges.
    const escapedTex = path.join(outside, 'escaped.tex');
    const escapedBib = path.join(outside, 'escaped.bib');
    const escapedDir = path.join(outside, 'newdir');
    const escapedChained = path.join(outside, 'chained.tex');
    const escapedSneaky = path.join(outside, 'sneaky.tex');
    const hookFile = path.join(dir, '.git', 'hooks', 'post-checkout');
    const preCommitFile = path.join(dir, '.git', 'hooks', 'pre-commit');
    fs.mkdirSync(path.join(dir, '.git', 'hooks'), { recursive: true });
    try {
      // 1. Leaf dangling symlinks pointing outside the worktree.
      fs.symlinkSync(escapedTex, path.join(dir, 'notes.tex'));
      fs.symlinkSync(escapedBib, path.join(dir, 'escape.bib'));
      // 2. Dangling symlinks pointing into `.git/hooks/`.
      fs.symlinkSync('.git/hooks/post-checkout', path.join(dir, 'hook.tex'));
      fs.symlinkSync('.git/hooks/post-checkout', path.join(dir, 'hook.bib'));
      // 3. Intermediate dangling directory symlink.
      fs.symlinkSync(escapedDir, path.join(dir, 'ext'));
      // 4. Chained dangling symlinks (outside + `.git` + `..` after symlink).
      fs.symlinkSync('chain2.tex', path.join(dir, 'chain1.tex'));
      fs.symlinkSync('sections/chain3.tex', path.join(dir, 'chain2.tex'));
      fs.symlinkSync(path.relative(path.join(dir, 'sections'), escapedChained), path.join(dir, 'sections', 'chain3.tex'));
      fs.symlinkSync('git-chain2.tex', path.join(dir, 'git-chain1.tex'));
      fs.symlinkSync('.git/hooks/pre-commit', path.join(dir, 'git-chain2.tex'));
      fs.symlinkSync(path.join(outside, 'missing-sub'), path.join(dir, 'ext-sub'));
      fs.symlinkSync('ext-sub/../sneaky.tex', path.join(dir, 'sneaky.tex'));
      // 5. Symlink loops.
      fs.symlinkSync('loop-b.tex', path.join(dir, 'loop-a.tex'));
      fs.symlinkSync('loop-a.tex', path.join(dir, 'loop-b.tex'));
      fs.symlinkSync('self-dir/sub', path.join(dir, 'self-dir'));
      // 6. Dangling symlink inside worktree targeting a non-prose file.
      fs.symlinkSync('secret.sh', path.join(dir, 'disguised.tex'));
      // 7. Legitimate external file symlink for reading/copying.
      fs.writeFileSync(path.join(outside, 'source.txt'), 'External source data\n');
      fs.symlinkSync(path.join(outside, 'source.txt'), path.join(dir, 'linked-source.txt'));
    } catch (error) {
      if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code || '')) {
        t.skip('symlinks require elevated privileges on Windows');
        return;
      }
      throw error;
    }

    const hPaper = host(dir, { mode: () => 'paper', fetch: bibStubFetch });
    const toolsPaper = writerTools(hPaper);

    // 1. Dangling symlink outside worktree: resolveInside, write_file, copy_file, move_file, add_reference all reject.
    assert.throws(() => resolveInside(dir, 'notes.tex'), /outside the task worktree/);
    await assert.rejects(() => call(toolsPaper, 'write_file', { path: 'notes.tex', content: 'escaped' }), /outside the task worktree/);
    await assert.rejects(() => call(toolsPaper, 'copy_file', { from: 'main.tex', to: 'notes.tex' }), /outside the task worktree/);
    await assert.rejects(() => call(toolsPaper, 'move_file', { from: 'main.tex', to: 'notes.tex' }), /outside the task worktree/);
    await assert.rejects(() => call(toolsPaper, 'add_reference', { bib_file: 'escape.bib', doi: '10.1000/test' }), /outside the task worktree/);
    assert.equal(fs.existsSync(escapedTex), false);
    assert.equal(fs.existsSync(escapedBib), false);

    // 2. Dangling symlink into `.git/hooks/post-checkout`: rejected and hook never created.
    assert.throws(() => resolveInside(dir, 'hook.tex'), /Git's own folder/);
    await assert.rejects(() => call(toolsPaper, 'write_file', { path: 'hook.tex', content: '#!/bin/sh\necho pwned\n' }), /Git's own folder/);
    await assert.rejects(() => call(toolsPaper, 'copy_file', { from: 'main.tex', to: 'hook.tex' }), /Git's own folder/);
    await assert.rejects(() => call(toolsPaper, 'add_reference', { bib_file: 'hook.bib', doi: '10.1000/test' }), /Git's own folder/);
    assert.equal(fs.existsSync(hookFile), false);

    // 3. Dangling directory symlink (`ext -> <outside>/newdir`, target `ext/a.tex`): rejected.
    assert.throws(() => resolveInside(dir, 'ext/a.tex'), /outside the task worktree/);
    await assert.rejects(() => call(toolsPaper, 'write_file', { path: 'ext/a.tex', content: 'escaped' }), /outside the task worktree/);
    await assert.rejects(() => call(toolsPaper, 'copy_file', { from: 'main.tex', to: 'ext/a.tex' }), /outside the task worktree/);
    await assert.rejects(() => call(toolsPaper, 'add_reference', { bib_file: 'ext/refs.bib', doi: '10.1000/test' }), /outside the task worktree/);
    assert.equal(fs.existsSync(escapedDir), false);

    // 4. Chained dangling symlinks and `..` after symlink: rejected cleanly.
    assert.throws(() => resolveInside(dir, 'chain1.tex'), /outside the task worktree/);
    await assert.rejects(() => call(toolsPaper, 'write_file', { path: 'chain1.tex', content: 'escaped' }), /outside the task worktree/);
    assert.equal(fs.existsSync(escapedChained), false);
    assert.throws(() => resolveInside(dir, 'git-chain1.tex'), /Git's own folder/);
    await assert.rejects(() => call(toolsPaper, 'write_file', { path: 'git-chain1.tex', content: 'hook' }), /Git's own folder/);
    assert.equal(fs.existsSync(preCommitFile), false);
    assert.throws(() => resolveInside(dir, 'sneaky.tex'), /outside the task worktree/);
    await assert.rejects(() => call(toolsPaper, 'write_file', { path: 'sneaky.tex', content: 'escaped' }), /outside the task worktree/);
    assert.equal(fs.existsSync(escapedSneaky), false);

    // 5. Symlink loops: rejected cleanly without hanging.
    assert.throws(() => resolveInside(dir, 'loop-a.tex'), /too many symbolic links/);
    await assert.rejects(() => call(toolsPaper, 'write_file', { path: 'loop-a.tex', content: 'x' }), /too many symbolic links/);
    assert.throws(() => resolveInside(dir, 'self-dir/a.tex'), /too many symbolic links/);
    await assert.rejects(() => call(toolsPaper, 'read_file', { path: 'loop-a.tex' }), /too many symbolic links/);
    assert.deepEqual(hPaper.approvals, []);

    // 6. Dangling in-worktree symlink to a non-prose file resolves to `.sh`, so paper mode still asks.
    assert.equal(resolveInside(dir, 'disguised.tex').rel, 'secret.sh');
    const declined = writerTools(host(dir, { mode: () => 'paper', approve: async () => false }));
    await assert.rejects(() => call(declined, 'write_file', { path: 'disguised.tex', content: 'echo hi' }), /declined/);
    assert.equal(fs.existsSync(path.join(dir, 'secret.sh')), false);

    // 7. Re-validation after approval stops symlink swaps during approval wait.
    const swappedOut = path.join(outside, 'swapped.csv');
    const swapTools = writerTools(host(dir, {
      mode: () => 'paper',
      approve: async () => {
        fs.unlinkSync(path.join(dir, 'data.csv'));
        fs.symlinkSync(swappedOut, path.join(dir, 'data.csv'));
        return true;
      },
    }));
    await assert.rejects(() => call(swapTools, 'write_file', { path: 'data.csv', content: 'x,y\n9,9\n' }), /outside the task worktree/);
    assert.equal(fs.existsSync(swappedOut), false);

    // 8. Legitimate reads and copies from external symlinks still work.
    assert.match(await call(toolsPaper, 'read_file', { path: 'linked-source.txt' }), /External source data/);
    await call(toolsPaper, 'copy_file', { from: 'linked-source.txt', to: 'assets/from-link.txt' });
    assert.equal(fs.readFileSync(path.join(dir, 'assets/from-link.txt'), 'utf8'), 'External source data\n');
    await call(toolsPaper, 'add_reference', { bib_file: 'refs.bib', doi: '10.1000/test' });
    assert.match(fs.readFileSync(path.join(dir, 'refs.bib'), 'utf8'), /doe2026/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('read_webpage rejects loopback, private, link-local, metadata, credential-bearing and non-HTTP URLs', async () => {
  const dir = paper();
  try {
    let fetchCalls = 0;
    const h = host(dir, {
      mode: () => 'read-only',
      fetch: async () => { fetchCalls++; return new Response('secret', { headers: { 'content-type': 'text/plain' } }); },
    });
    const tools = writerTools(h);
    const blocked = [
      'http://127.0.0.1:7274/api/state',
      'http://localhost:7274/api/state',
      'http://sub.localhost:7274/api/state',
      'http://localhost./api/state',
      'http://[::1]/',
      'http://169.254.169.254/latest/meta-data/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://10.0.0.1/',
      'http://172.16.0.1/',
      'http://192.168.1.1/',
      'http://100.64.0.1/',
      'http://0.0.0.0/',
      'http://127.1/',
      'http://2130706433/',
      'http://127.0.0.1./',
      'http://user:pass@example.com/',
      'https://user@example.com/',
      'http://[::ffff:127.0.0.1]/',
      'http://[::ffff:169.254.169.254]/',
      'http://[fe80::1]/',
      'http://[fc00::1]/',
      'http://example.com:0/',
      'file:///etc/passwd',
    ];
    for (const url of blocked) {
      await assert.rejects(call(tools, 'read_webpage', { url }), /public HTTP or HTTPS/, url);
    }
    assert.equal(fetchCalls, 0, 'blocked URLs must never reach fetch');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('read_webpage validates redirect hops manually, caps response bytes without OOM, and strips HTML on public pages', async () => {
  const dir = paper();
  try {
    // 302 redirects to loopback / IMDS / credentials must fail before fetching the redirect target.
    for (const target of [
      'http://127.0.0.1:7274/api/state',
      'http://169.254.169.254/latest/meta-data/',
      'http://localhost:7274/api/state',
      '//127.0.0.1:7274/api/state',
      'http://user:pass@example.com/secret',
    ]) {
      const seen: { url: string; redirect?: RequestRedirect }[] = [];
      let cancelled = false;
      const tools = writerTools(host(dir, {
        fetch: async (url, init) => {
          seen.push({ url, redirect: init?.redirect });
          const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('redirecting')); }, cancel() { cancelled = true; } });
          return new Response(body, { status: 302, headers: { location: target } });
        },
      }));
      await assert.rejects(call(tools, 'read_webpage', { url: 'https://example.com/start' }), /public HTTP or HTTPS/, target);
      assert.equal(seen.length, 1, `redirect target ${target} must not be fetched`);
      assert.equal(seen[0].redirect, 'manual');
      assert.equal(cancelled, true);
    }

    // Excessive redirect chains are stopped after 5 redirects.
    let hops = 0;
    const loopTools = writerTools(host(dir, {
      fetch: async () => new Response(null, { status: 302, headers: { location: `https://example.com/hop-${++hops}` } }),
    }));
    await assert.rejects(call(loopTools, 'read_webpage', { url: 'https://example.com/hop-0' }), /redirected too many times/);
    assert.equal(hops, 6);

    // Oversized Content-Length is rejected before pulling any body chunks.
    let headerPulls = 0, headerCancelled = false;
    const headerLargeTools = writerTools(host(dir, {
      fetch: async () => new Response(
        new ReadableStream({
          pull(controller) { headerPulls++; controller.enqueue(new Uint8Array(64 * 1024)); },
          cancel() { headerCancelled = true; },
        }, { highWaterMark: 0 }),
        { status: 200, headers: { 'content-type': 'text/plain', 'content-length': String(WEBPAGE_LIMIT + 1) } },
      ),
    }));
    await assert.rejects(call(headerLargeTools, 'read_webpage', { url: 'https://example.com/huge-header' }), /too large/);
    assert.equal(headerPulls, 0);
    assert.equal(headerCancelled, true);

    // Unbounded streaming body without Content-Length stops once it crosses WEBPAGE_LIMIT and cancels the stream.
    let streamPulls = 0, streamCancelled = false;
    const chunkBytes = 64 * 1024;
    const streamLargeTools = writerTools(host(dir, {
      fetch: async () => new Response(
        new ReadableStream({
          pull(controller) { streamPulls++; controller.enqueue(new Uint8Array(chunkBytes).fill(65)); },
          cancel() { streamCancelled = true; },
        }, { highWaterMark: 0 }),
        { status: 200, headers: { 'content-type': 'text/html' } },
      ),
    }));
    await assert.rejects(call(streamLargeTools, 'read_webpage', { url: 'https://example.com/huge-stream' }), /too large/);
    assert.equal(streamCancelled, true);
    assert.ok(streamPulls <= Math.ceil(WEBPAGE_LIMIT / chunkBytes) + 1, `pulled too many chunks: ${streamPulls}`);

    // Legitimate public HTTP and HTTPS pages (including a safe redirect) work and strip HTML as before.
    const requested: string[] = [];
    const okTools = writerTools(host(dir, {
      fetch: async (url, init) => {
        requested.push(url);
        assert.equal(init?.redirect, 'manual');
        if (url === 'http://example.com/old') {
          return new Response(null, { status: 301, headers: { location: 'https://docs.example.org/guide' } });
        }
        if (url === 'https://docs.example.org/guide') {
          return new Response(
            '<html><head><style>.x{color:red}</style><script>alert(1)</script></head><body><h1>Paper &amp; Notes</h1><p>Hello&nbsp;<b>world</b> &lt;1&gt;.</p></body></html>',
            { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
          );
        }
        return new Response('Plain text content', { status: 200, headers: { 'content-type': 'text/plain' } });
      },
    }));
    const htmlResult = await call(okTools, 'read_webpage', { url: 'http://example.com/old' });
    assert.deepEqual(requested, ['http://example.com/old', 'https://docs.example.org/guide']);
    assert.match(htmlResult, /^https:\/\/docs\.example\.org\/guide\n\n/);
    assert.match(htmlResult, /Paper & Notes/);
    assert.match(htmlResult, /Hello world <1>\./);
    assert.doesNotMatch(htmlResult, /alert\(1\)|color:red|<h1>/);

    const plainResult = await call(okTools, 'read_webpage', { url: 'https://example.com/readme.txt' });
    assert.equal(plainResult, 'https://example.com/readme.txt\n\nPlain text content');

    // Non-text content types are rejected before reading the body.
    const binTools = writerTools(host(dir, {
      fetch: async () => new Response('binary', { status: 200, headers: { 'content-type': 'application/pdf' } }),
    }));
    await assert.rejects(call(binTools, 'read_webpage', { url: 'https://example.com/paper.pdf' }), /only text pages can be read/);

    // Already-aborted AbortSignal rejects immediately without fetching.
    let abortCalls = 0;
    const abortTools = writerTools(host(dir, {
      fetch: async () => { abortCalls++; return new Response('ok', { headers: { 'content-type': 'text/plain' } }); },
    }));
    await assert.rejects(call(abortTools, 'read_webpage', { url: 'https://example.com/ok' }, AbortSignal.abort()), { name: 'AbortError' });
    assert.equal(abortCalls, 0);

    // Mid-stream abort cancels the stream and rejects instead of returning a truncated body.
    const midAbort = new AbortController();
    let midCancelled = false;
    const midTools = writerTools(host(dir, {
      fetch: async () => new Response(
        new ReadableStream({
          start(controller) { controller.enqueue(new TextEncoder().encode('partial')); },
          pull() { midAbort.abort(); return new Promise(() => {}); },
          cancel() { midCancelled = true; },
        }, { highWaterMark: 0 }),
        { status: 200, headers: { 'content-type': 'text/plain' } },
      ),
    }));
    await assert.rejects(call(midTools, 'read_webpage', { url: 'https://example.com/slow' }, midAbort.signal), { name: 'AbortError' });
    assert.equal(midCancelled, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('read_webpage real network path pins DNS via publicLookup, validates redirects, caps streams and decompression, and supports proxies', async t => {
  const savedEnv = { ...process.env };
  const proxyKeys = ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY', 'no_proxy', 'NO_PROXY'];
  t.after(() => {
    for (const key of proxyKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  // 1. Direct HTTP + HTTPS requests pin lookup: publicLookup, validate redirects, cap stream bytes, and bound decompression.
  process.env.no_proxy = '*';
  const calls: { proto: 'http' | 'https'; url: URL; options: any }[] = [];
  const bodies: Readable[] = [];
  let mode: 'http-to-https' | 'redirect-private' | 'large' | 'gzip-ok' | 'deflate-ok' | 'gzip-empty' | 'deflate-empty' | 'br-empty' | 'bad-enc-empty' | 'gzip-bomb' = 'http-to-https';
  let pulls = 0;

  const mockTransport = (proto: 'http' | 'https') => (url: any, options: any, callback: any) => {
    calls.push({ proto, url, options });
    let body: Readable;
    let statusCode = 200;
    let headers: Record<string, string> = { 'content-type': 'text/html' };
    if (mode === 'http-to-https' && proto === 'http') {
      statusCode = 302;
      headers = { location: 'https://docs.example.org/final' };
      body = Readable.from(['moved']);
    } else if (mode === 'http-to-https') {
      body = Readable.from(['<p>Safe <em>page</em></p>']);
    } else if (mode === 'redirect-private') {
      statusCode = 302;
      headers = { location: 'http://169.254.169.254/latest/meta-data/' };
      body = Readable.from(['redir']);
    } else if (mode === 'large') {
      body = new Readable({ highWaterMark: 0, read() { pulls++; this.push(Buffer.alloc(1024)); } });
      headers = { 'content-type': 'text/plain' };
    } else if (mode === 'gzip-ok') {
      body = Readable.from([gzipSync(Buffer.from('Compressed text'))]);
      headers = { 'content-type': 'text/plain', 'content-encoding': 'gzip' };
    } else if (mode === 'deflate-ok') {
      body = Readable.from([deflateSync(Buffer.from('Deflated text'))]);
      headers = { 'content-type': 'text/plain', 'content-encoding': 'deflate' };
    } else if (mode === 'gzip-empty') {
      body = Readable.from([]);
      headers = { 'content-type': 'text/plain', 'content-encoding': 'gzip' };
    } else if (mode === 'deflate-empty') {
      body = Readable.from([]);
      headers = { 'content-type': 'text/plain', 'content-encoding': 'deflate' };
    } else if (mode === 'br-empty') {
      body = Readable.from([]);
      headers = { 'content-type': 'text/plain', 'content-encoding': 'br' };
    } else if (mode === 'bad-enc-empty') {
      body = Readable.from([]);
      headers = { 'content-type': 'text/plain', 'content-encoding': 'gzip, gzip' };
    } else {
      body = Readable.from([gzipSync(Buffer.alloc(8192, 65))]);
      headers = { 'content-type': 'text/plain', 'content-encoding': 'gzip' };
    }
    Object.assign(body, { statusCode, headers });
    bodies.push(body);
    const request = new EventEmitter() as any;
    request.destroy = () => {};
    request.end = () => queueMicrotask(() => callback(body));
    return request;
  };
  t.mock.method(http, 'request', mockTransport('http') as any);
  t.mock.method(https, 'request', mockTransport('https') as any);

  const dir = paper();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tools = writerTools(host(dir));

  const ok = await call(tools, 'read_webpage', { url: 'http://example.com/start' });
  assert.equal(ok, 'https://docs.example.org/final\n\nSafe page');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].proto, 'http');
  assert.equal(calls[0].options.lookup, publicLookup);
  assert.equal(calls[0].options.agent, false);
  assert.equal(calls[1].proto, 'https');
  assert.equal(calls[1].options.lookup, publicLookup);
  assert.equal(calls[1].options.agent, false);

  calls.length = 0;
  mode = 'redirect-private';
  await assert.rejects(call(tools, 'read_webpage', { url: 'https://example.com/evil' }), /public HTTP or HTTPS/);
  assert.equal(calls.length, 1);
  assert.equal(bodies.at(-1)!.destroyed, true);

  mode = 'large';
  pulls = 0;
  await assert.rejects(fetchWebpage('https://example.com/large', { limit: 1024 }), /too large/);
  assert.ok(pulls <= 3);
  assert.equal(bodies.at(-1)!.destroyed, true);

  mode = 'gzip-ok';
  assert.equal((await fetchWebpage('https://example.com/gz', { limit: 1024 })).body, 'Compressed text');

  mode = 'deflate-ok';
  assert.equal((await fetchWebpage('https://example.com/df', { limit: 1024 })).body, 'Deflated text');

  // Empty 200 bodies with supported compression encodings succeed cleanly without Z_BUF_ERROR.
  for (const emptyMode of ['gzip-empty', 'deflate-empty', 'br-empty'] as const) {
    mode = emptyMode;
    assert.equal((await fetchWebpage('https://example.com/empty', { limit: 1024 })).body, '');
  }
  mode = 'bad-enc-empty';
  await assert.rejects(fetchWebpage('https://example.com/bad-enc', { limit: 1024 }), /unsupported encoding/);

  mode = 'gzip-bomb';
  await assert.rejects(fetchWebpage('https://example.com/bomb', { limit: 1024 }), /too large/);

  // 2. Proxied HTTPS and HTTP requests validate DNS via publicLookup and pin the target IP before contacting the proxy.
  t.mock.restoreAll();
  syncBuiltinESMExports();
  process.env.no_proxy = '';
  process.env.NO_PROXY = '';
  process.env.https_proxy = 'http://127.0.0.1:3128';
  process.env.http_proxy = 'http://user:pass@127.0.0.1:3128';

  let dnsAnswers = [{ address: '93.184.216.34', family: 4 }];
  t.mock.method(dns, 'lookup', (_host: string, _opts: unknown, cb: Function) => cb(null, dnsAnswers));
  syncBuiltinESMExports();

  let httpsUsed: any;
  let httpUsed: any;
  t.mock.method(https, 'request', (first: any, second: any, third?: any) => {
    const [options, cb] = typeof second === 'function' ? [first, second] : [second, third];
    httpsUsed = options;
    const body = Object.assign(Readable.from([Buffer.from('Proxied HTTPS')]), { statusCode: 200, headers: { 'content-type': 'text/plain' } });
    const req = new EventEmitter() as any;
    req.destroy = () => {};
    req.end = () => queueMicrotask(() => cb(body));
    return req;
  });
  t.mock.method(http, 'request', (options: any, cb: any) => {
    httpUsed = options;
    const body = Object.assign(Readable.from([Buffer.from('Proxied HTTP')]), { statusCode: 200, headers: { 'content-type': 'text/plain' } });
    const req = new EventEmitter() as any;
    req.destroy = () => {};
    req.end = () => queueMicrotask(() => cb(body));
    return req;
  });

  assert.equal((await fetchWebpage('https://example.com/page')).body, 'Proxied HTTPS');
  assert.equal(httpsUsed.hostname, '93.184.216.34');
  assert.equal(httpsUsed.servername, 'example.com');
  assert.equal(httpsUsed.headers.Host, 'example.com');
  assert.equal(httpsUsed.checkServerIdentity('proxy.example', { subjectaltname: 'DNS:example.com' }), undefined);

  assert.equal((await fetchWebpage('http://example.com:8080/page?q=1')).body, 'Proxied HTTP');
  assert.equal(httpUsed.hostname, '127.0.0.1');
  assert.equal(httpUsed.port, 3128);
  assert.equal(httpUsed.path, 'http://93.184.216.34:8080/page?q=1');
  assert.equal(httpUsed.headers.Host, 'example.com:8080');
  assert.equal(httpUsed.headers['Proxy-Authorization'], `Basic ${Buffer.from('user:pass').toString('base64')}`);

  // HTTP requests through an HTTPS proxy keep Host for the target origin while setting TLS SNI and cert identity to the proxy host.
  httpsUsed = undefined;
  process.env.http_proxy = 'https://proxy.corp.example:8443';
  assert.equal((await fetchWebpage('http://example.com/via-https-proxy')).body, 'Proxied HTTPS');
  assert.equal(httpsUsed.hostname, 'proxy.corp.example');
  assert.equal(httpsUsed.port, 8443);
  assert.equal(httpsUsed.path, 'http://93.184.216.34/via-https-proxy');
  assert.equal(httpsUsed.headers.Host, 'example.com');
  assert.equal(httpsUsed.servername, 'proxy.corp.example');
  assert.equal(httpsUsed.checkServerIdentity('example.com', { subjectaltname: 'DNS:proxy.corp.example' }), undefined);
  assert.equal(httpsUsed.checkServerIdentity('example.com', { subjectaltname: 'DNS:example.com' }).code, 'ERR_TLS_CERT_ALTNAME_INVALID');

  // IP-literal HTTPS proxies clear SNI and verify the proxy's IP SAN.
  httpsUsed = undefined;
  process.env.http_proxy = 'https://127.0.0.1:8443';
  assert.equal((await fetchWebpage('http://example.com/via-ip-https-proxy')).body, 'Proxied HTTPS');
  assert.equal(httpsUsed.hostname, '127.0.0.1');
  assert.equal(httpsUsed.servername, '');
  assert.equal(httpsUsed.checkServerIdentity('example.com', { subjectaltname: 'IP Address:127.0.0.1' }), undefined);
  assert.equal(httpsUsed.checkServerIdentity('example.com', { subjectaltname: 'IP Address:10.0.0.1' }).code, 'ERR_TLS_CERT_ALTNAME_INVALID');

  // IPv6 public DNS answers are bracketed properly in the pinned HTTP proxy target.
  process.env.http_proxy = 'http://user:pass@127.0.0.1:3128';
  dnsAnswers = [{ address: '2606:4700:4700::1111', family: 6 }];
  assert.equal((await fetchWebpage('http://v6.example/doc')).body, 'Proxied HTTP');
  assert.equal(httpUsed.path, 'http://[2606:4700:4700::1111]/doc');
  assert.equal(httpUsed.headers.Host, 'v6.example');

  // If DNS resolves to a private IP (or a mix containing a private IP), reject before connecting to the proxy.
  httpsUsed = undefined;
  httpUsed = undefined;
  dnsAnswers = [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }];
  await assert.rejects(fetchWebpage('https://rebind.example/secret'), /public HTTP or HTTPS/);
  await assert.rejects(fetchWebpage('http://rebind.example/secret'), /public HTTP or HTTPS/);
  assert.equal(httpsUsed, undefined);
  assert.equal(httpUsed, undefined);
});
