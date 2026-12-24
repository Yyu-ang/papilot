import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AntigravityAgent, ClaudeAgent, GlmAgent, findExecutable, glmEndpoint, groupModels } from '../src/server/agents.ts';
import { runWorkflowHelper } from '../src/server/collaboration.ts';
import { CursorAgent, helpersBesideSdk, type CursorSdk } from '../src/server/cursor.ts';
import { isAgyCatalogTimeout, listAgyModels, parseAgyModels } from '../bin/agy-cli.mjs';
import { execCommand } from '../bin/agent-paths.mjs';

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const events = (agent: EventEmitter) => { const seen: { method: string; params: any }[] = []; agent.on('notification', message => seen.push(message)); return seen; };
const completed = (seen: { method: string; params: any }[]) => new Promise<any>(resolve => { const check = setInterval(() => { const done = seen.find(event => event.method === 'turn/completed'); if (done) { clearInterval(check); resolve(done.params.turn); } }, 2); });

test('agy effort variants are grouped into one model with efforts, and the saved model is the default', () => {
  const listing = parseAgyModels('Fetching available models...\ngemini-4-argon-medium\tGemini 4 Argon (Medium)\ngemini-4-argon-high\tGemini 4 Argon (High)\ngemini-4-argon-low\tGemini 4 Argon (Low)\nclaude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)\n');
  assert.deepEqual(groupModels(listing, 'Gemini 4 Argon (High)'), [
    { model: 'gemini-4-argon', displayName: 'Gemini 4 Argon', efforts: ['low', 'medium', 'high'], ids: { medium: 'gemini-4-argon-medium', high: 'gemini-4-argon-high', low: 'gemini-4-argon-low' }, isDefault: true, defaultEffort: 'high' },
    { model: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6 (Thinking)', efforts: [], ids: { '': 'claude-sonnet-4-6' }, isDefault: false, defaultEffort: null },
  ]);
  assert.deepEqual(groupModels(listing, 'gemini-4-argon-high'), groupModels(listing, 'Gemini 4 Argon (High)'), 'saved model IDs resolve the same default as display names');
  assert.equal(groupModels(listing, 'gemini-4-argon')[0].isDefault, true);
  assert.equal(groupModels(listing, 'gemini-4-argon')[0].defaultEffort, 'medium');
});

function fakeAgy(lines: string[][]) {
  const launches: { args: string[]; cwd: string; child: any; stdin: string }[] = [];
  const launch = (_command: string, args: string[], options: { cwd: string }) => {
    const child: any = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
    child.kill = (signal: string) => { child.killed = signal; setImmediate(() => child.emit('close', null, signal)); };
    const record = { args, cwd: options.cwd, child, stdin: '' };
    child.stdin.on('data', (chunk: Buffer) => { record.stdin += chunk.toString(); });
    launches.push(record);
    const script = lines.shift() || [];
    setImmediate(() => { for (const line of script) child.stdout.write(line + '\n'); if (script.length) { child.stdout.end(); setImmediate(() => child.emit('close', 0)); } });
    return child;
  };
  return { launches, launch };
}

test('Antigravity default-model workers launch the requested effort variant', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-agy-default-worker-'));
  try {
    for (const effort of ['high', null]) {
      const fake = fakeAgy([[
        JSON.stringify({ event: 'step_update', step_update: { step_index: 0, state: 'DONE', step_type: 'agent_response', text_delta: 'Checked.' } }),
        JSON.stringify({ event: 'result', result: { status: 'SUCCESS' } }),
      ]]);
      const agent = new AntigravityAgent('fake-agy', path.join(dir, 'conversations.json'), fake.launch as any, 'read-only');
      agent.ready = true; agent.detect = () => true;
      (agent as any).catalog = groupModels(parseAgyModels('gemini-4-argon-low\tGemini 4 Argon (Low)\ngemini-4-argon-high\tGemini 4 Argon (High)\n'), 'gemini-4-argon-low');
      assert.equal(await runWorkflowHelper({ agent: 'antigravity', model: null, effort }, 'Check the passage.', new AbortController().signal, undefined, undefined, () => agent), 'Checked.');
      const args = fake.launches[0].args;
      assert.ok(args.includes('--model'), 'resolve the default so its effort is applied');
      assert.equal(args[args.indexOf('--model') + 1], `gemini-4-argon-${effort || 'low'}`);
      assert.equal(fs.existsSync(fake.launches[0].cwd), false);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('isolated Gemini editors allow snapshot files, deny commands and do not persist conversations', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-agy-editor-')), file = path.join(dir, 'main.tex'), conversations = path.join(dir, 'conversations.json');
  const fake = fakeAgy([[JSON.stringify({ event: 'init', conversation_id: 'ephemeral-edit' }), JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'Edited.' } })]]);
  const agent = new AntigravityAgent('agy', conversations, fake.launch as any, { files: [file] }); agent.ready = true;
  try {
    const seen = events(agent), { thread } = await agent.request('thread/start', { cwd: dir, sandbox: 'workspace-write' });
    await agent.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Edit main.tex.' }], cwd: dir });
    assert.equal((await completed(seen)).status, 'completed');
    const args = fake.launches[0].args, settings = JSON.parse(args[args.indexOf('--settings') + 1]);
    assert.equal(args[args.indexOf('--mode') + 1], 'accept-edits'); assert.equal(settings.allowNonWorkspaceAccess, false);
    assert.deepEqual(settings.permissions.allow, [`write_file(${file})`]);
    for (const action of ['command(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)']) assert.ok(settings.permissions.deny.includes(action));
    assert.equal(settings.permissions.deny.includes('write_file(*)'), false); assert.equal(fs.existsSync(conversations), false);
  } finally { agent.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Antigravity turns run agy in accept-edits mode, stream into items, and resume their conversation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-agy-'));
  const first = [
    JSON.stringify({ event: 'init', conversation_id: 'conv-1', init: {} }),
    JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Editing ' } }),
    JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'now.' } }),
    JSON.stringify({ event: 'step_update', step_update: { step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'write_file', tool_info: { parameters: { Path: '/work/main.tex' } } } }),
    JSON.stringify({ event: 'step_update', step_update: { step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'write_file', tool_info: { parameters: { Path: '/work/main.tex' } } } }),
    JSON.stringify({ event: 'step_update', step_update: { step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: 'Finished.' } }),
    'warning: not JSON',
    JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'Editing now.', denied_actions: [{ action: 'command', display_name: 'RunCommand' }] } }),
  ];
  const second = [JSON.stringify({ event: 'init', conversation_id: 'conv-1' }), JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'Quota exceeded' } })];
  const fake = fakeAgy([first, second, []]);
  const agent = new AntigravityAgent('agy', path.join(dir, 'conversations.json'), fake.launch as any);
  (agent as any).catalog = groupModels(parseAgyModels('gemini-4-argon-low\tGemini 4 Argon (Low)\ngemini-4-argon-high\tGemini 4 Argon (High)\n'));
  agent.ready = true;
  try {
    const seen = events(agent);
    const { thread } = await agent.request('thread/start', { cwd: '/work', developerInstructions: 'Only edit the worktree.', model: 'gemini-4-argon' });
    const { turn } = await agent.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Shorten the abstract.' }], cwd: '/work', effort: 'high', clientUserMessageId: 'run-1' });
    assert.equal((await completed(seen)).status, 'completed');
    const args = fake.launches[0].args;
    assert.equal(fake.launches[0].cwd, '/work');
    assert.deepEqual(args.slice(2), ['--output-format', 'stream-json', '--mode', 'accept-edits', '--settings', JSON.stringify({ toolPermission: 'request-review', allowNonWorkspaceAccess: false, enableTerminalSandbox: false }), '--model', 'gemini-4-argon-high']);
    assert.deepEqual(args.slice(0, 2), ['--input-format', 'stream-json']);
    assert.match(JSON.parse(fake.launches[0].stdin).message.content, /^Only edit the worktree\.\n\n---\n\nShorten the abstract\.$/);
    assert.deepEqual(seen.filter(e => e.method === 'item/agentMessage/delta').map(e => e.params.delta), ['Editing ', 'now.', 'Finished.']);
    const items = seen.filter(e => e.method === 'item/completed').map(e => e.params.item);
    assert.deepEqual(items.map(item => item.type), ['agentMessage', 'fileChange', 'agentMessage', 'toolCall']);
    assert.equal(items[0].text, 'Editing now.');
    assert.deepEqual(items[1].changes, [{ path: '/work/main.tex' }]);
    assert.equal(items[2].text, 'Finished.');
    assert.match(items[3].text, /could not run RunCommand/);
    assert.equal(seen.filter(e => e.method !== 'account/rateLimits/updated').every(e => e.params.threadId === thread.id), true);
    assert.equal(seen.filter(e => e.method === 'account/rateLimits/updated').length, 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'conversations.json'), 'utf8')), { [thread.id]: 'conv-1' });
    const read = await agent.request('thread/read', { threadId: thread.id });
    assert.deepEqual(read.thread.turns, [{ id: turn.id, status: 'completed', items: [{ type: 'userMessage', clientId: 'run-1' }] }]);
    // A later turn, even from a fresh adapter after a restart, resumes the same conversation.
    const restarted = new AntigravityAgent('agy', path.join(dir, 'conversations.json'), fake.launch as any);
    restarted.ready = true;
    const again = events(restarted);
    await restarted.request('thread/resume', { threadId: thread.id, cwd: '/work', developerInstructions: 'Only edit the worktree.' });
    await restarted.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Now the introduction.' }], cwd: '/work' });
    const failed = await completed(again);
    assert.deepEqual([failed.status, failed.error.message], ['failed', 'Quota exceeded']);
    assert.equal(JSON.parse(fake.launches[1].stdin).message.content, 'Now the introduction.');
    assert.deepEqual(fake.launches[1].args.slice(-2), ['--conversation', 'conv-1']);
    // Pausing stops the process and ends the turn as interrupted.
    const paused = events(restarted);
    const { turn: third } = await restarted.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Wait.' }], cwd: '/work' });
    await tick();
    await restarted.request('turn/interrupt', { threadId: thread.id, turnId: third.id });
    assert.equal((await completed(paused)).status, 'interrupted');
    assert.equal(fake.launches[2].child.killed, 'SIGINT');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// agy 1.5 reports status ERROR with a failed attempt's message even after a
// retry succeeded; these steps follow a run recorded with a cut connection.
test('Antigravity turns finish when agy recovers from a failed model request', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-agy-retry-'));
  const step = (step_index: number, step_type: string, more: Record<string, unknown> = {}) => JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-r', step_index, state: 'DONE', step_type, ...more } });
  const reply = (index: number, text: string) => step(index, 'agent_response', { text_delta: text });
  const tool = (index: number) => step(index, 'tool', { tool_name: 'edit_file', tool_info: { parameters: { TargetFile: '/work/intro.tex' } } });
  const failure = (error: string) => JSON.stringify({ event: 'result', result: { conversation_id: 'conv-r', status: 'ERROR', error, finished_reason: 'error' } });
  const error = 'API error (attempt 2): INTERNAL (code 500): Internal error encountered.';
  const fake = fakeAgy([
    // Two failed attempts, then the retry edits the file and replies.
    [JSON.stringify({ event: 'init', conversation_id: 'conv-r' }), step(0, 'user_input'), reply(1, 'Reading the chapter.'), step(2, 'error_message'), step(3, 'error_message'), tool(4), reply(5, 'I revised the introduction.'), failure(error)],
    // agy gave up: the last step is the failed request.
    [reply(6, 'Checking the build.'), tool(7), step(8, 'error_message'), failure(error)],
    // A reply after an error, but the agent went on with a tool when it stopped.
    [step(9, 'error_message'), reply(10, 'Now the conclusion.'), step(11, 'tool', { state: 'ACTIVE', tool_name: 'edit_file', tool_info: { parameters: { TargetFile: '/work/end.tex' } } }), failure('stream reading error: unexpected EOF')],
    // ERROR without a recorded failed request is not a recovery.
    [reply(12, 'Done.'), failure('Quota exceeded')],
  ]);
  const agent = new AntigravityAgent('agy', path.join(dir, 'conversations.json'), fake.launch as any); agent.ready = true;
  try {
    const { thread } = await agent.request('thread/start', { cwd: '/work' });
    const run = async (text: string) => { const seen = events(agent); await agent.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text }] }); return { turn: await completed(seen), seen }; };
    const recovered = await run('Smooth the introduction.');
    assert.equal(recovered.turn.status, 'completed');
    assert.equal(recovered.turn.error, undefined);
    assert.deepEqual(recovered.seen.filter(e => e.method === 'item/completed').map(e => e.params.item.text ?? e.params.item.type), ['Reading the chapter.', 'fileChange', 'I revised the introduction.']);
    const gaveUp = await run('Check the build.');
    assert.deepEqual([gaveUp.turn.status, gaveUp.turn.error.message], ['failed', error]);
    const midTool = await run('And the conclusion.');
    assert.deepEqual([midTool.turn.status, midTool.turn.error.message], ['failed', 'stream reading error: unexpected EOF']);
    const quota = await run('Again.');
    assert.deepEqual([quota.turn.status, quota.turn.error.message], ['failed', 'Quota exceeded']);
  } finally { agent.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

// A real macOS conversation had its 503 at step 49. Resumed turns starting
// at 51 and 68 ended with replies at 67 and 76, but agy returned that old 503
// again without streaming the historical error_message step.
for (const apiError of [
  'API error (attempt 1): UNAVAILABLE (code 503): The service is currently unavailable.',
  'UNAVAILABLE (code 503): No capacity available for model gemini-4-argon-high on the server',
  'Our servers are experiencing high traffic right now, please try again in a minute. (UNAVAILABLE (code 503): No capacity available for model gemini-4-argon-high on the server)',
]) for (const scenario of ['recovered', 'new-error', 'no-reply', 'unfinished-tool', 'unfinished-reply', 'quota', 'transport', 'fresh'] as const) {
  test(`Antigravity resumed conversation with a historical ${apiError.split(':')[0]}: ${scenario}`, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-agy-history-'));
    const file = path.join(dir, 'conversations.json');
    const error = scenario === 'quota' ? 'Quota exceeded' : scenario === 'transport' ? 'stream reading error: unexpected EOF' : apiError;
    const step = (step_index: number, step_type: string, more: Record<string, unknown> = {}) => JSON.stringify({ event: 'step_update', step_update: { step_index, step_type, state: 'DONE', ...more } });
    const lines = [step(68, 'user_input'), step(71, 'tool', { tool_name: 'read_file', tool_info: { parameters: { Path: '/work/main.tex' } } })];
    if (scenario !== 'no-reply') lines.push(step(76, 'agent_response', { text_delta: 'The merged proposal is ready for review.' }));
    if (scenario === 'new-error') lines.push(step(77, 'error_message'));
    if (scenario === 'unfinished-tool') lines.push(step(77, 'tool', { state: 'ACTIVE', tool_name: 'edit_file' }));
    if (scenario === 'unfinished-reply') lines.push(step(77, 'agent_response', { state: 'ACTIVE', text_delta: 'One more thing' }));
    lines.push(JSON.stringify({ event: 'result', result: { status: 'ERROR', error, finished_reason: 'error' } }));
    // Restore the conversation from disk, as after restarting Papilot.
    if (scenario !== 'fresh') fs.writeFileSync(file, JSON.stringify({ 'saved-thread': 'saved-conversation' }));
    const fake = fakeAgy([lines]), agent = new AntigravityAgent('agy', file, fake.launch as any);
    agent.ready = true;
    try {
      const { thread } = await agent.request('thread/resume', { threadId: 'saved-thread', cwd: '/work' });
      const seen = events(agent);
      await agent.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Continue.' }] });
      const turn = await completed(seen);
      assert.equal(turn.status, scenario === 'recovered' ? 'completed' : 'failed');
      assert.equal(turn.error?.message, scenario === 'recovered' ? undefined : error);
      assert.equal(fake.launches.length, 1, 'Never repeat edits to recover an already finished turn');
      assert.equal(fake.launches[0].args.includes('--conversation'), scenario !== 'fresh');
    } finally { agent.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
}

test('Antigravity switches models and efforts on existing conversations without reviving a historical capacity failure', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-agy-model-switch-'));
  const file = path.join(dir, 'conversations.json');
  const error = 'Our servers are experiencing high traffic right now, please try again in a minute. (UNAVAILABLE (code 503): No capacity available for model gemini-4-argon-high on the server)';
  const step = (step_index: number, step_type: string, text_delta?: string) => JSON.stringify({ event: 'step_update', step_update: { step_index, step_type, state: 'DONE', text_delta } });
  const result = JSON.stringify({ event: 'result', result: { status: 'ERROR', error } });
  const fake = fakeAgy([
    [JSON.stringify({ event: 'init', conversation_id: 'saved-conversation' }), step(55, 'user_input'), step(65, 'error_message'), result],
    // The last actual error is 65. agy repeats its friendly message after
    // successfully completing the new model's turn at 91, then again at 96.
    [step(66, 'user_input'), step(91, 'agent_response', 'Edits are ready.'), result],
    [step(92, 'user_input'), step(96, 'agent_response', 'Confirmed.'), result],
  ]);
  const catalog = groupModels(parseAgyModels('gemini-4-argon-high\tGemini 4 Argon (High)\ngemini-4-neon-medium\tGemini 4 Neon (Medium)\ngemini-4-neon-high\tGemini 4 Neon (High)\n'));
  let agent = new AntigravityAgent('agy', file, fake.launch as any);
  (agent as any).catalog = catalog;
  try {
    const { thread } = await agent.request('thread/start', { cwd: '/work', model: 'gemini-4-argon', developerInstructions: 'Edit only this worktree.' });
    const run = async (model: string, effort: string) => {
      const seen = events(agent);
      await agent.request('turn/start', { threadId: thread.id, model, effort, input: [{ type: 'text', text: 'Continue.' }] });
      return completed(seen);
    };
    assert.equal((await run('gemini-4-argon', 'high')).status, 'failed');
    assert.equal((await run('gemini-4-neon', 'high')).status, 'completed');
    agent.close();
    agent = new AntigravityAgent('agy', file, fake.launch as any);
    (agent as any).catalog = catalog;
    await agent.request('thread/resume', { threadId: thread.id, cwd: '/work', model: 'gemini-4-neon' });
    assert.equal((await run('gemini-4-neon', 'medium')).status, 'completed');
    assert.equal(fake.launches.length, 3, 'Recovery never resends the prompt or repeats edits');
    assert.deepEqual(fake.launches.map(({ args }) => args[args.indexOf('--model') + 1]), ['gemini-4-argon-high', 'gemini-4-neon-high', 'gemini-4-neon-medium']);
    for (const launch of fake.launches.slice(1)) {
      assert.deepEqual(launch.args.slice(-2), ['--conversation', 'saved-conversation']);
      assert.equal(JSON.parse(launch.stdin).message.content, 'Continue.', 'Keep the existing conversation context');
    }
  } finally { agent.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Antigravity grants only selected images read access for the current turn', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-agy-images-'));
  const image = path.join(dir, 'attached.png'); fs.writeFileSync(image, 'image fixture');
  const fake = fakeAgy([[JSON.stringify({ event: 'result', result: { status: 'SUCCESS' } })], [JSON.stringify({ event: 'result', result: { status: 'SUCCESS' } })]]);
  const agent = new AntigravityAgent('agy', path.join(dir, 'conversations.json'), fake.launch as any); agent.ready = true;
  try {
    const seen = events(agent);
    const { thread } = await agent.request('thread/start', { cwd: '/work' });
    await agent.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: `See ${image}` }, { type: 'localImage', path: image }] });
    assert.equal((await completed(seen)).status, 'completed');
    const args = fake.launches[0].args, resolved = fs.realpathSync(image);
    assert.deepEqual(JSON.parse(args[args.indexOf('--settings') + 1]).permissions, { allow: [`read_file(${resolved})`] });
    assert.ok(JSON.parse(fake.launches[0].stdin).message.content.includes(resolved));
    assert.ok(!args.includes('--add-dir') && !args.includes('--dangerously-skip-permissions'));
    const next = events(agent);
    await agent.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Continue without an image.' }] });
    assert.equal((await completed(next)).status, 'completed');
    const nextArgs = fake.launches[1].args;
    assert.equal(JSON.parse(nextArgs[nextArgs.indexOf('--settings') + 1]).permissions, undefined, 'Image permission must not persist into later turns');
  } finally { agent.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

for (const name of ['wild*card.png', 'paren).png', 'missing.png', 'directory']) test(`Antigravity refuses unsafe image permission paths: ${name}`, { skip: process.platform === 'win32' && name === 'wild*card.png' && 'Windows forbids * in file names' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-agy-images-'));
  const file = path.join(dir, name);
  if (name === 'directory') fs.mkdirSync(file);
  else if (name !== 'missing.png') fs.writeFileSync(file, 'fixture');
  const fake = fakeAgy([]), agent = new AntigravityAgent('agy', path.join(dir, 'conversations.json'), fake.launch as any); agent.ready = true;
  try {
    const seen = events(agent), { thread } = await agent.request('thread/start', { cwd: '/work' });
    await agent.request('turn/start', { threadId: thread.id, input: [{ type: 'localImage', path: file }] });
    assert.equal((await completed(seen)).status, 'failed');
    assert.equal(fake.launches.length, 0);
  } finally { agent.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

function fakeClaude(script: (options: any) => AsyncGenerator<any>, account: Record<string, string> = { email: 'me@example.com', apiKeySource: 'ANTHROPIC_API_KEY', apiProvider: 'firstParty' }, currentModel: string | null = 'claude-opus-5-5') {
  const calls: { prompt: unknown; options: any }[] = [];
  const query = ((input: { prompt: unknown; options: any }) => {
    calls.push(input);
    const generator: any = typeof input.prompt === 'string' ? script(input.options) : (async function* () {})();
    generator.accountInfo = async () => account;
    generator.supportedModels = async () => [
      { value: 'default', displayName: 'Default (recommended)', description: '', resolvedModel: 'claude-opus-5-5', supportedEffortLevels: ['low', 'high'] },
      { value: 'opus', displayName: 'Opus 5.5', description: '', resolvedModel: 'claude-opus-5-5', supportedEffortLevels: ['low', 'high'] },
      { value: 'haiku', displayName: 'Haiku 5.5', description: '', resolvedModel: 'claude-haiku-5-5', supportedEffortLevels: ['low'] },
    ];
    generator.close = () => {};
    generator.getContextUsage = async (options: any) => {
      assert.deepEqual(options, { detail: 'summary' });
      if (!currentModel) throw new Error('Unsupported request');
      return { model: currentModel };
    };
    return generator;
  });
  return { calls, load: async () => query as any };
}

for (const [current, expected] of [['claude-haiku-5-5', 'haiku'], ['custom-model', 'custom-model'], [null, null]]) {
  test(`Claude SDK uses its current model (${current}) instead of its recommended default`, async () => {
    const fake = fakeClaude(async function* () {}, undefined, current);
    const agent = new ClaudeAgent(fake.load, () => null);
    try {
      await agent.start();
      const models = (await agent.request('model/list')).data;
      assert.deepEqual(models.filter((m: any) => m.isDefault).map((m: any) => m.model), expected ? [expected] : []);
      assert.ok(models.some((m: any) => m.model === 'opus'), 'unknown defaults keep the model list');
      assert.equal(fake.calls.length, 1);
      assert.notEqual(typeof fake.calls[0].prompt, 'string', 'probing does not generate');
    } finally { agent.close(); }
  });
}

test('Claude turns use the local Claude Code login, resume their session, and report items, approvals and usage', async () => {
  const fake = fakeClaude(async function* (options) {
    yield { type: 'system', subtype: 'init', session_id: options.sessionId || options.resume, effort: 'xhigh' };
    yield { type: 'stream_event', parent_tool_use_id: null, session_id: 's', event: { type: 'message_start', message: { id: 'm1' } } };
    yield { type: 'stream_event', parent_tool_use_id: null, session_id: 's', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Checking.' } } };
    yield { type: 'assistant', parent_tool_use_id: null, session_id: 's', message: { id: 'm1', content: [{ type: 'text', text: 'Checking.' }, { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'latexmk main.tex' } }, { type: 'tool_use', id: 'tool-2', name: 'Read', input: { file_path: '/work/main.tex' } }] } };
    // An unsandboxed command asks for approval; a question asks the user.
    const decision = await options.canUseTool('Bash', { command: 'rm -rf build' }, { signal: new AbortController().signal, title: 'Claude wants to run rm -rf build' });
    const answer = await options.canUseTool('AskUserQuestion', { questions: [{ question: 'Which section?', header: 'Scope', options: [{ label: 'Intro', description: '' }, { label: 'Model', description: '' }] }] }, { signal: new AbortController().signal });
    yield { type: 'user', parent_tool_use_id: null, session_id: 's', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'Output written', is_error: false }, { type: 'tool_result', tool_use_id: 'tool-2', content: [{ type: 'text', text: 'file' }], is_error: false }] } };
    yield { type: 'rate_limit_event', session_id: 's', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.42, resetsAt: 1_800_000_000 } };
    yield { type: 'assistant', parent_tool_use_id: null, session_id: 's', message: { id: 'm2', content: [{ type: 'text', text: `Done: ${decision.behavior}, ${answer.updatedInput.answers['Which section?']}.` }] } };
    yield { type: 'result', subtype: 'success', is_error: false, result: 'Done', session_id: 's' };
  });
  const agent = new ClaudeAgent(fake.load, () => null);
  await agent.start();
  assert.deepEqual(await agent.request('account/read'), { account: { email: 'me@example.com', type: 'API key' }, requiresOpenaiAuth: false });
  // With only a Claude subscription login, Claude is unavailable and says why.
  const subscription = new ClaudeAgent(fakeClaude(async function* () {}, { email: 'me@example.com', subscriptionType: 'Claude Max', apiProvider: 'firstParty' }).load, () => null);
  await subscription.start();
  const refused = await subscription.request('account/read');
  assert.equal(refused.account, null);
  assert.match(refused.reason, /needs an Anthropic API key.*ANTHROPIC_API_KEY/);
  const bedrock = new ClaudeAgent(fakeClaude(async function* () {}, { apiProvider: 'bedrock' }).load, () => null);
  await bedrock.start();
  assert.deepEqual((await bedrock.request('account/read')).account, { email: undefined, type: 'bedrock' });
  // A token for a gateway or an Anthropic-compatible ANTHROPIC_BASE_URL counts as a key.
  const compatible = new ClaudeAgent(fakeClaude(async function* () {}, { tokenSource: 'ANTHROPIC_AUTH_TOKEN', apiProvider: 'firstParty' }).load, () => null);
  await compatible.start();
  assert.deepEqual((await compatible.request('account/read')).account, { email: undefined, type: 'API key' });
  assert.deepEqual((await agent.request('model/list')).data.map((m: any) => [m.model, m.isDefault, m.supportedReasoningEfforts.length]), [['opus', true, 2], ['haiku', false, 1]]);
  await assert.rejects(agent.request('account/rateLimits/read'), /not reported usage/);
  const seen = events(agent), requests: any[] = [];
  agent.on('request', request => { requests.push(request); setImmediate(() => agent.respond(request.id, request.method === 'item/tool/requestUserInput' ? { answers: { 0: { answers: ['Intro'] } } } : { decision: 'decline' })); });
  const { thread } = await agent.request('thread/start', { cwd: '/work', developerInstructions: 'Only edit the worktree.', model: 'opus' });
  await agent.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Fix the build.' }], cwd: '/work', effort: 'high' });
  assert.equal((await completed(seen)).status, 'completed');
  const options = fake.calls[1].options;
  assert.equal(fake.calls[1].prompt, 'Fix the build.');
  assert.deepEqual([options.cwd, options.model, options.effort, options.sessionId, options.resume, options.permissionMode], ['/work', 'opus', 'high', thread.id, undefined, 'acceptEdits']);
  assert.deepEqual(options.sandbox, process.platform === 'win32' ? { enabled: false } : { enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false });
  assert.deepEqual(options.systemPrompt, { type: 'preset', preset: 'claude_code', append: 'Only edit the worktree.' });
  assert.deepEqual(options.settingSources, ['project']);
  assert.deepEqual(requests.map(r => [r.method, r.params.command || r.params.questions?.[0].question]), [['item/commandExecution/requestApproval', 'rm -rf build'], ['item/tool/requestUserInput', 'Which section?']]);
  assert.equal(requests[0].params.reason, 'Claude wants to run rm -rf build');
  const items = seen.filter(e => e.method === 'item/completed').map(e => e.params.item);
  assert.deepEqual(items.map(item => [item.type, item.text || item.command || item.status]), [['agentMessage', 'Checking.'], ['commandExecution', 'latexmk main.tex'], ['toolCall', 'Read /work/main.tex'], ['agentMessage', 'Done: deny, Intro.']]);
  assert.equal(items[1].aggregatedOutput, 'Output written');
  assert.deepEqual(seen.filter(e => e.method === 'item/agentMessage/delta').map(e => [e.params.itemId, e.params.delta]), [['m1:0', 'Checking.']]);
  // Usage comes from the turn's rate limit events; the model's default effort from its init message.
  const usage = await agent.request('account/rateLimits/read');
  assert.deepEqual(usage.rateLimits.primary, { usedPercent: 42, windowDurationMins: 300, resetsAt: 1_800_000_000 });
  assert.equal(usage.rateLimits.planType, null);
  assert.equal((await agent.request('model/list')).data[0].defaultReasoningEffort, 'xhigh');
  // The next turn resumes the same Claude session.
  const next = events(agent);
  await agent.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Again.' }], cwd: '/work', model: 'haiku', effort: 'low' });
  await completed(next);
  assert.deepEqual([fake.calls[2].options.resume, fake.calls[2].options.sessionId, fake.calls[2].options.model, fake.calls[2].options.effort], [thread.id, undefined, 'haiku', 'low']);
});

test('pausing a Claude turn aborts it and declines its pending approval', async () => {
  let started = () => {};
  const ready = new Promise<void>(resolve => { started = resolve; });
  const fake = fakeClaude(async function* (options) {
    yield { type: 'system', subtype: 'init', session_id: 's' };
    const signal = options.abortController.signal;
    const decision = options.canUseTool('Bash', { command: 'make' }, { signal, title: 'Run make?' });
    started();
    const result = await decision;
    if (signal.aborted) throw new Error(`aborted after ${result.behavior}`);
    yield { type: 'result', subtype: 'success', is_error: false, result: '', session_id: 's' };
  });
  const agent = new ClaudeAgent(fake.load, () => null);
  const seen = events(agent);
  const { thread } = await agent.request('thread/start', { cwd: '/work' });
  const { turn } = await agent.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Build.' }], cwd: '/work' });
  await ready;
  await agent.request('turn/interrupt', { threadId: thread.id, turnId: turn.id });
  assert.equal((await completed(seen)).status, 'interrupted');
  assert.equal(seen.some(e => e.method === 'serverRequest/resolved'), true);
});

test('a refused Claude subscription login explains that Papilot needs an API key', async () => {
  const fake = fakeClaude(async function* () {
    yield { type: 'system', subtype: 'init', session_id: 's' };
    yield { type: 'result', subtype: 'success', is_error: true, result: 'Failed to authenticate. API Error: 403 Request not allowed', session_id: 's' };
  });
  const agent = new ClaudeAgent(fake.load, () => null);
  const seen = events(agent);
  const { thread } = await agent.request('thread/start', { cwd: '/work' });
  await agent.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Edit.' }], cwd: '/work' });
  const turn = await completed(seen);
  assert.equal(turn.status, 'failed');
  assert.match(turn.error.message, /subscription login cannot be used through the Claude Agent SDK; give Papilot an Anthropic API key/);
});

test('GLM runs Claude Code on Zhipu\'s endpoint with only the GLM key, and offers GLM models', async () => {
  assert.equal(glmEndpoint({}), null);
  assert.equal(glmEndpoint({ ZAI_API_KEY: 'z' })!.url, 'https://api.z.ai/api/anthropic');
  assert.equal(new GlmAgent(async () => { throw new Error('unused'); }, {}).detect(), false);
  const env = { PATH: '/usr/bin', ZHIPU_API_KEY: 'zhipu-key', ANTHROPIC_API_KEY: 'anthropic-secret', ANTHROPIC_BASE_URL: 'https://gateway.example', CLAUDE_CODE_USE_BEDROCK: '1' };
  const fake = fakeClaude(async function* (options) {
    yield { type: 'system', subtype: 'init', session_id: options.sessionId };
    yield { type: 'assistant', parent_tool_use_id: null, session_id: 's', message: { id: 'm1', content: [{ type: 'text', text: 'Done.' }] } };
    yield { type: 'result', subtype: 'success', is_error: false, result: 'Done', session_id: 's' };
  }, { tokenSource: 'ANTHROPIC_AUTH_TOKEN', apiProvider: 'firstParty' });
  const agent = new GlmAgent(fake.load, env);
  assert.equal(agent.detect(), true);
  await agent.start();
  assert.deepEqual((await agent.request('account/read')).account, { email: undefined, type: 'Zhipu API key' });
  const models = (await agent.request('model/list')).data;
  assert.equal(models[0].model, 'glm-5.3'); assert.equal(models[0].isDefault, true);
  assert.ok(models.every((model: any) => !model.supportedReasoningEfforts.length));
  const seen = events(agent);
  const { thread } = await agent.request('thread/start', { cwd: '/work', model: 'glm-5.3-flash' });
  await agent.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Fix it.' }] });
  assert.equal((await completed(seen)).status, 'completed');
  for (const { options } of fake.calls) {
    assert.equal(options.env.ANTHROPIC_BASE_URL, 'https://open.bigmodel.cn/api/anthropic');
    assert.equal(options.env.ANTHROPIC_AUTH_TOKEN, 'zhipu-key');
    assert.equal(options.env.ANTHROPIC_API_KEY, undefined, 'an Anthropic key never goes to Zhipu');
    assert.equal(options.env.CLAUDE_CODE_USE_BEDROCK, undefined);
    assert.ok(options.env.PATH.startsWith('/usr/bin' + path.delimiter));
    assert.ok(options.env.PATH.split(path.delimiter).includes(path.join(os.homedir(), '.nix-profile/bin')));
  }
  assert.equal(fake.calls.at(-1)!.options.model, 'glm-5.3-flash');
});

test('executables are found on PATH or by path', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-exec-'));
  try {
    const file = path.join(dir, 'tool'), plain = path.join(dir, 'plain');
    fs.writeFileSync(file, '#!/bin/sh\n'); fs.chmodSync(file, 0o755); fs.writeFileSync(plain, 'text');
    // A Windows executable carries a PATHEXT extension; the shim runs Node on
    // the script beside it.
    const shimAt = (target: string) => {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (process.platform === 'win32') {
        const answer = `${target}.js`;
        fs.writeFileSync(answer, 'console.log("tool");\n');
        fs.writeFileSync(`${target}.cmd`, `@echo off\r\n"${process.execPath}" "${answer}" %*\r\n`);
        return `${target}.cmd`;
      }
      fs.writeFileSync(target, '#!/bin/sh\n'); fs.chmodSync(target, 0o755);
      return target;
    };
    const tool = shimAt(file);
    // PATHEXT spells the extension in upper case; the Windows file system matches either.
    const same = (a: string | null, b: string) => a !== null && a.toLowerCase() === b.toLowerCase();
    assert.ok(same(findExecutable('tool', { PATH: `/nonexistent${path.delimiter}${dir}` }), tool));
    assert.ok(same(findExecutable(tool, { PATH: '' }), tool));
    assert.equal(findExecutable('plain', { PATH: dir }), null, 'a file without execute permission is not an agent');
    assert.equal(findExecutable('tool', { PATH: '', HOME: dir }), null);
    // Under a service whose PATH lacks ~/.local/bin, Claude Code is still found there.
    const claude = shimAt(path.join(dir, '.local/bin/claude'));
    assert.ok(same(findExecutable('claude', { PATH: '/usr/bin:/bin', HOME: dir }), claude));
    const grok = shimAt(path.join(dir, '.grok/bin/grok'));
    assert.ok(same(findExecutable('grok', { PATH: '/usr/bin:/bin', HOME: dir }), grok));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

function fakeCursor(script: (send: { message: any; options: any }) => any[], result: any = { status: 'finished' }) {
  const created: any[] = [], resumed: any[] = [], sends: { message: any; options: any }[] = [], cancelled: string[] = [];
  const handle = (agentId: string) => ({ agentId, close() {}, async send(message: any, options: any) {
    const call = { message, options }; sends.push(call);
    const events = script(call);
    return {
      async *stream() { for (const event of events) { if (event.delta) options.onDelta?.({ update: event.delta }); else yield event; await tick(); } },
      async wait() { return result; },
      async cancel() { cancelled.push(agentId); },
    };
  } });
  const sdk: CursorSdk = {
    Agent: { async create(options: any) { created.push(options); return handle(`agent-${created.length}`); }, async resume(id: string, options: any) { resumed.push({ id, options }); return handle(id); } },
    Cursor: { async me() { return { apiKeyName: 'papilot', userEmail: 'me@example.com' }; }, models: { async list() { return [
      { id: 'composer-2.5', displayName: 'Composer 2.5' },
      { id: 'auto', displayName: 'Auto' },
      { id: 'gpt-5.3-codex', displayName: 'Codex 5.3', parameters: [{ id: 'reasoning', values: [{ value: 'low' }, { value: 'high' }] }], variants: [{ params: [{ id: 'reasoning', value: 'high' }], isDefault: true }] },
    ]; } } },
  };
  return { sdk, created, resumed, sends, cancelled };
}

test('Cursor reopens the same conversation when changing its sandbox and keeps other tasks isolated', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-cursor-permissions-'));
  const fake = fakeCursor(() => [{ delta: { type: 'text-delta', text: 'OK' } }]);
  const agent = new CursorAgent(async () => fake.sdk, path.join(dir, 'agents.json'), () => true);
  try {
    await agent.start();
    const first = (await agent.request('thread/start', { cwd: '/first', taskPermissions: 'full' })).thread.id;
    const second = (await agent.request('thread/start', { cwd: '/second' })).thread.id;
    for (const [threadId, taskPermissions] of [[first, 'full'], [second, 'workspace'], [first, 'workspace'], [first, 'full'], [second, 'workspace'], [first, 'workspace']]) {
      const seen = events(agent);
      await agent.request('turn/start', { threadId, ...(await agent.taskPermissionConfig(taskPermissions)).turn, input: [{ type: 'text', text: 'Continue.' }] });
      assert.equal((await completed(seen)).status, 'completed');
    }
    assert.deepEqual(fake.created.map(options => [options.local.cwd, options.local.sandboxOptions.enabled]), [['/first', false], ['/second', true]]);
    assert.deepEqual(fake.resumed.map(call => [call.id, call.options.local.sandboxOptions.enabled]), [['agent-1', true], ['agent-1', false], ['agent-1', true]]);
    assert.equal(fake.sends[2].message, 'Continue.', 'changing permissions must retain the conversation');
    const helper = (await agent.request('thread/start', { cwd: '/helper', sandbox: 'read-only', taskPermissions: 'full' })).thread.id;
    const seen = events(agent); await agent.request('turn/start', { threadId: helper }); await completed(seen);
    assert.equal(fake.created.at(-1).local.sandboxOptions.enabled, true, 'helper settings must not enable unrestricted tools');
  } finally { agent.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Antigravity resets native permission settings on every turn while retaining its conversation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-agy-permissions-'));
  const response = [JSON.stringify({ event: 'init', conversation_id: 'same-conversation' }), JSON.stringify({ event: 'result', result: { status: 'SUCCESS' } })];
  const fake = fakeAgy(Array.from({ length: 4 }, () => response));
  const agent = new AntigravityAgent('fake-agy', path.join(dir, 'conversations.json'), fake.launch as any); agent.ready = true;
  try {
    const id = (await agent.request('thread/start', { cwd: '/paper', taskPermissions: 'full' })).thread.id;
    for (const value of ['full', 'workspace', 'plan', 'full']) {
      const seen = events(agent);
      await agent.request('turn/start', { threadId: id, ...(await agent.taskPermissionConfig(value)).turn, input: [{ type: 'text', text: 'Continue.' }] });
      assert.equal((await completed(seen)).status, 'completed');
    }
    assert.deepEqual(fake.launches.map(({ args }) => JSON.parse(args[args.indexOf('--settings') + 1])), [true, false, false, true].map(full => ({
      toolPermission: full ? 'always-proceed' : 'request-review', allowNonWorkspaceAccess: full, enableTerminalSandbox: false,
    })));
    assert.deepEqual(fake.launches.map(({ args }) => args[args.indexOf('--mode') + 1]), ['accept-edits', 'accept-edits', 'plan', 'accept-edits']);
    for (const { args } of fake.launches.slice(1)) assert.equal(args[args.indexOf('--conversation') + 1], 'same-conversation');
  } finally { agent.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Cursor runs a sandboxed local SDK agent, streams items and resumes its agent after a restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-cursor-'));
  const file = path.join(dir, 'cursor-agents.json'), image = path.join(dir, 'figure.png');
  fs.writeFileSync(image, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  const fake = fakeCursor(() => [
    { delta: { type: 'text-delta', text: 'Checking ' } }, { delta: { type: 'text-delta', text: 'now.' } },
    { type: 'tool_call', call_id: 'c1', name: 'shell', status: 'running', args: { command: 'latexmk main.tex' } },
    { type: 'tool_call', call_id: 'c1', name: 'shell', status: 'completed', args: { command: 'latexmk main.tex' }, result: { status: 'success', value: { stdout: 'Build passed', stderr: '', exitCode: 0 } } },
    { type: 'tool_call', call_id: 'c2', name: 'edit', status: 'completed', args: { path: '/work/main.tex' }, result: { status: 'success', value: {} } },
    { delta: { type: 'text-delta', text: 'Done.' } },
  ]);
  try {
    assert.equal(new CursorAgent(async () => fake.sdk, file, () => false).detect(), false);
    const agent = new CursorAgent(async () => fake.sdk, file, () => true);
    await agent.start();
    assert.deepEqual((await agent.request('account/read')).account, { email: 'me@example.com', type: 'Cursor API key' });
    const models = (await agent.request('model/list')).data;
    assert.deepEqual(models.map((m: any) => [m.model, m.isDefault]), [['composer-2.5', false], ['auto', true], ['gpt-5.3-codex', false]]);
    assert.deepEqual(models[2].supportedReasoningEfforts, [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }]);
    assert.equal(models[2].defaultReasoningEffort, 'high');
    const seen = events(agent);
    const { thread } = await agent.request('thread/start', { cwd: '/work', developerInstructions: 'Only edit the worktree.', model: 'gpt-5.3-codex' });
    await agent.request('turn/start', { threadId: thread.id, effort: 'low', input: [{ type: 'text', text: 'Fix it.' }, { type: 'localImage', path: image }] });
    assert.equal((await completed(seen)).status, 'completed');
    assert.deepEqual(fake.created[0].local, { cwd: '/work', settingSources: ['project'], sandboxOptions: { enabled: true } });
    assert.deepEqual(fake.created[0].model, { id: 'gpt-5.3-codex', params: [{ id: 'reasoning', value: 'low' }] });
    assert.equal(fake.sends[0].message.text, 'Only edit the worktree.\n\n---\n\nFix it.');
    assert.equal(fake.sends[0].message.images[0].mimeType, 'image/png');
    const items = seen.filter(e => e.method === 'item/completed').map(e => e.params.item);
    assert.deepEqual(items.map(item => item.type), ['agentMessage', 'commandExecution', 'fileChange', 'agentMessage']);
    assert.equal(items[0].text, 'Checking now.'); assert.equal(items[1].aggregatedOutput, 'Build passed'); assert.deepEqual(items[2].changes, [{ path: '/work/main.tex' }]);
    const deltas = seen.filter(e => e.method === 'item/agentMessage/delta');
    assert.equal(deltas[0].params.itemId, items[0].id); assert.equal(deltas.at(-1)!.params.itemId, items[3].id);
    // A restarted Papilot resumes the same Cursor agent and sends only the new message.
    agent.close();
    const restarted = new CursorAgent(async () => fake.sdk, file, () => true);
    await restarted.start();
    const again = events(restarted);
    await restarted.request('thread/resume', { threadId: thread.id, cwd: '/work' });
    await restarted.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Shorter.' }] });
    assert.equal((await completed(again)).status, 'completed');
    assert.equal(fake.resumed[0].id, 'agent-1'); assert.equal(fake.created.length, 1);
    assert.equal(fake.sends[1].message, 'Shorter.');
    await assert.rejects(restarted.request('account/rateLimits/read'), /does not report usage/);
    restarted.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a Cursor run starts with the SDK finding its sandbox helper beside itself', async () => {
  // The SDK searches for cursorsandbox above the running script; a copy
  // fetched into the data folder is only found from its own file.
  const script = process.argv[1], seen: string[] = [];
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const fake = fakeCursor(() => { seen.push(process.argv[1]); return []; });
  const sdk = helpersBesideSdk(fake.sdk, '/data/agents/node_modules/@cursor/sdk/dist/cjs/index.js');
  const agent = await sdk.Agent.create({ local: { cwd: '/work', settingSources: ['project'], sandboxOptions: { enabled: true } } });
  assert.equal(process.argv[1], script, 'Creating an agent leaves the script alone');
  const first = agent.send('One.'), second = agent.send('Two.');
  await Promise.all([first, second]);
  assert.deepEqual(seen, ['/data/agents/node_modules/@cursor/sdk/dist/cjs/index.js', '/data/agents/node_modules/@cursor/sdk/dist/cjs/index.js']);
  assert.equal(process.argv[1], script, 'The script is restored once runs have started');
  const failing = helpersBesideSdk({ ...fake.sdk, Agent: { ...fake.sdk.Agent, async create() { return { agentId: 'x', close() {}, async send() { await held; throw new Error('sandboxing is not supported'); } }; } } }, '/sdk/index.js');
  const broken = await failing.Agent.create({ local: { cwd: '/work', settingSources: ['project'], sandboxOptions: { enabled: true } } });
  const attempt = broken.send('Go.');
  assert.equal(process.argv[1], '/sdk/index.js');
  release();
  await assert.rejects(attempt, /not supported/);
  assert.equal(process.argv[1], script, 'A failed start restores the script too');
  assert.equal((await sdk.Agent.resume('agent-1', {})).agentId, 'agent-1');
});

test('pausing a Cursor turn cancels its run, and a failed run reports its error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-cursor-'));
  try {
    const cancelled: string[] = [];
    let release = () => {};
    const released = new Promise<void>(resolve => { release = resolve; });
    const waiting: CursorSdk = {
      Agent: { async create() { return { agentId: 'agent-1', close() {}, async send() { return {
        async *stream() { yield { type: 'tool_call', call_id: 'c1', name: 'shell', status: 'running', args: { command: 'sleep 100' } }; await released; },
        async wait() { return { status: 'cancelled' as const }; },
        async cancel() { cancelled.push('agent-1'); release(); },
      }; } }; }, async resume() { throw new Error('unused'); } },
      Cursor: { async me() { return { apiKeyName: 'papilot' }; }, models: { async list() { return []; } } },
    };
    const agent = new CursorAgent(async () => waiting, path.join(dir, 'a.json'), () => true);
    await agent.start();
    const seen = events(agent);
    const { thread } = await agent.request('thread/start', { cwd: '/work' });
    const { turn } = await agent.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Wait.' }] });
    for (let i = 0; i < 50 && !seen.some(e => e.method === 'item/started'); i++) await tick();
    await agent.request('turn/interrupt', { turnId: turn.id });
    assert.equal((await completed(seen)).status, 'interrupted');
    assert.deepEqual(cancelled, ['agent-1']);
    const failing = fakeCursor(() => [], { status: 'error', error: { message: 'Usage limit reached' } });
    const broken = new CursorAgent(async () => failing.sdk, path.join(dir, 'b.json'), () => true);
    await broken.start();
    const errors = events(broken);
    const started = await broken.request('thread/start', { cwd: '/work' });
    await broken.request('turn/start', { threadId: started.thread.id, input: [{ type: 'text', text: 'Go.' }] });
    const failed = await completed(errors);
    assert.equal(failed.status, 'failed'); assert.equal(failed.error.message, 'Usage limit reached');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

const CLI_MODELS = [
  { value: 'default', displayName: 'Default (recommended)', resolvedModel: 'claude-opus-5-5', supportedEffortLevels: ['low', 'high'] },
  { value: 'opus', displayName: 'Opus 5.5', resolvedModel: 'claude-opus-5-5', supportedEffortLevels: ['low', 'high'] },
  { value: 'haiku', displayName: 'Haiku 5.5', resolvedModel: 'claude-haiku-5-5', supportedEffortLevels: [] },
];
function fakeClaudeCli(dir: string, login: Record<string, unknown>, turns: any[][], models: unknown[] | null = CLI_MODELS, currentModel: string | null = 'claude-opus-5-5') {
  const bin = path.join(dir, 'claude');
  fs.writeFileSync(bin, `#!/bin/sh\necho '${JSON.stringify(login)}'\n`); fs.chmodSync(bin, 0o755);
  // Windows cannot start an extensionless shell script, so a .cmd shim gives
  // the same answer through Node.
  const runnable = process.platform === 'win32' ? `${bin}.cmd` : bin;
  if (process.platform === 'win32') {
    const answer = `${bin}.js`;
    fs.writeFileSync(answer, `console.log(${JSON.stringify(JSON.stringify(login))});\n`);
    fs.writeFileSync(runnable, `@echo off\r\n"${process.execPath}" "${answer}" %*\r\n`);
  }
  const launches: { command: string; args: string[]; cwd: string; stdin: string; child: any; instructions: string }[] = [];
  const launch = (command: string, args: string[], options: { cwd: string }) => {
    const child: any = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
    const promptFile = args.includes('--append-system-prompt-file') ? args[args.indexOf('--append-system-prompt-file') + 1] : undefined;
    const record = { command, args, cwd: options.cwd, stdin: '', child, instructions: promptFile ? fs.readFileSync(promptFile, 'utf8') : '' };
    child.stdin.on('data', (chunk: Buffer) => { record.stdin += chunk.toString(); });
    child.kill = (signal: string) => { child.killed = signal; setImmediate(() => child.emit('close', null, signal)); return true; };
    // The model listing answers an initialize request and is not a turn.
    if (!args.includes('--session-id') && !args.includes('--resume')) {
      child.stdin.on('data', (chunk: Buffer) => {
        const request = JSON.parse(chunk.toString().trim());
        if (models && request.request?.subtype === 'initialize') child.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: request.request_id, response: { models } } }) + '\n');
        else if (request.request?.subtype === 'get_context_usage') {
          assert.equal(request.request.detail, 'summary');
          child.stdout.write(JSON.stringify({ type: 'control_response', response: { request_id: request.request_id, ...(currentModel ? { subtype: 'success', response: { model: currentModel } } : { subtype: 'error', error: 'Unsupported request' }) } }) + '\n');
        }
        else setImmediate(() => child.emit('close', 1));
      });
      return child;
    }
    launches.push(record);
    const lines = turns.shift();
    if (lines) setImmediate(() => { for (const line of lines) child.stdout.write(JSON.stringify(line) + '\n'); child.stdout.end(); setImmediate(() => child.emit('close', 0)); });
    return child;
  };
  return { bin: runnable, launches, launch };
}

for (const [current, expected] of [['claude-haiku-5-5', 'haiku'], ['custom-model', 'custom-model'], [null, null]]) {
  test(`Claude CLI uses its current model (${current}) instead of its recommended default`, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-claude-default-'));
    const fake = fakeClaudeCli(dir, { loggedIn: true }, [], CLI_MODELS, current);
    const agent = new ClaudeAgent(async () => { throw new Error('unused'); }, () => fake.bin, fake.launch as any);
    try {
      await agent.start();
      const models = (await agent.request('model/list')).data;
      assert.deepEqual(models.filter((m: any) => m.isDefault).map((m: any) => m.model), expected ? [expected] : []);
      assert.ok(models.some((m: any) => m.model === 'opus'));
      assert.equal(fake.launches.length, 0, 'probing never starts a generation turn');
    } finally { agent.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
}

test('with Claude Code installed, Claude runs claude -p on the host login, streams items and resumes its session', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-claude-cli-'));
  const image = path.join(dir, 'figure.png');
  fs.writeFileSync(image, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  try {
    const first = [
      { type: 'system', subtype: 'init', session_id: 'x' },
      { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'm1' } } },
      { type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Fixing.' } } },
      { type: 'assistant', parent_tool_use_id: null, message: { id: 'm1', content: [{ type: 'text', text: 'Fixing.' }, { type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: '/work/main.tex' } }] } },
      { type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok', is_error: false }] } },
      { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'seven_day', utilization: 0.5, resetsAt: 1_800_000_000 } },
      { type: 'result', subtype: 'success', is_error: false, result: 'Done', permission_denials: [{ tool_name: 'Write', tool_input: { file_path: '/elsewhere' } }] },
    ];
    const second = [{ type: 'result', subtype: 'success', is_error: false, result: 'Done' }];
    const fake = fakeClaudeCli(dir, { loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max', email: 'me@example.com' }, [first, second]);
    const agent = new ClaudeAgent(async () => { throw new Error('The SDK is not used with the CLI.'); }, () => fake.bin, fake.launch as any);
    assert.equal(agent.detect(), true);
    await agent.start();
    assert.deepEqual((await agent.request('account/read')).account, { email: 'me@example.com', type: 'Claude Max' });
    // Claude Code's own list, with versions, efforts and its default.
    assert.deepEqual((await agent.request('model/list')).data.map((m: any) => [m.model, m.displayName, m.isDefault, m.supportedReasoningEfforts.length]), [['opus', 'Opus 5.5', true, 2], ['haiku', 'Haiku 5.5', false, 0]]);
    const seen = events(agent);
    const { thread } = await agent.request('thread/start', { cwd: '/work', developerInstructions: 'Only edit the worktree.', model: 'opus' });
    await agent.request('turn/start', { threadId: thread.id, effort: 'high', input: [{ type: 'text', text: 'Fix it.' }, { type: 'localImage', path: image }] });
    assert.equal((await completed(seen)).status, 'completed');
    const run = fake.launches[0];
    assert.equal(run.cwd, '/work');
    const flag = (name: string) => run.args[run.args.indexOf(name) + 1];
    assert.equal(run.args[0], '-p');
    assert.equal(flag('--permission-mode'), 'acceptEdits'); assert.equal(flag('--permission-prompts'), 'none');
    assert.equal(flag('--session-id'), thread.id); assert.equal(flag('--model'), 'opus'); assert.equal(flag('--effort'), 'high');
    assert.equal(run.instructions, 'Only edit the worktree.'); assert.equal(fs.existsSync(flag('--append-system-prompt-file')), false); assert.equal(flag('--disallowedTools'), 'AskUserQuestion');
    assert.deepEqual(JSON.parse(flag('--settings')).sandbox, process.platform === 'win32' ? { enabled: false } : { enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false });
    const sent = JSON.parse(run.stdin.trim());
    assert.equal(sent.message.content[0].text, 'Fix it.'); assert.equal(sent.message.content[1].source.media_type, 'image/png');
    const items = seen.filter(e => e.method === 'item/completed').map(e => e.params.item);
    assert.deepEqual(items.map(item => item.type), ['agentMessage', 'fileChange', 'toolCall']);
    assert.match(items[2].text, /could not use Write.*cannot ask for approval/);
    assert.equal(seen.find(e => e.method === 'item/agentMessage/delta')!.params.delta, 'Fixing.');
    assert.equal((await agent.request('account/rateLimits/read')).rateLimits.planType, 'max');
    // The next turn resumes the same session.
    const again = events(agent);
    await agent.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Shorter.' }] });
    assert.equal((await completed(again)).status, 'completed');
    assert.equal(fake.launches[1].args[fake.launches[1].args.indexOf('--resume') + 1], thread.id);
    assert.equal(fake.launches[1].args.includes('--session-id'), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Claude Code that is not signed in says how to sign in, and pausing stops claude -p', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-claude-cli-'));
  try {
    const signedOut = fakeClaudeCli(dir, { loggedIn: false }, []);
    const outside = new ClaudeAgent(async () => { throw new Error('unused'); }, () => signedOut.bin, signedOut.launch as any);
    await outside.start();
    const account = await outside.request('account/read');
    assert.equal(account.account, null); assert.match(account.reason, /claude auth login/);
    const fake = fakeClaudeCli(dir, { loggedIn: true, authMethod: 'console' }, [], null);
    const agent = new ClaudeAgent(async () => { throw new Error('unused'); }, () => fake.bin, fake.launch as any);
    await agent.start();
    assert.deepEqual((await agent.request('account/read')).account, { email: undefined, type: 'API key' });
    // Without Claude Code's list, its aliases are offered.
    assert.deepEqual((await agent.request('model/list')).data.map((m: any) => m.model), ['fable', 'opus', 'sonnet', 'haiku']);
    const seen = events(agent);
    const { thread } = await agent.request('thread/start', { cwd: '/work' });
    const { turn } = await agent.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Wait.' }] });
    for (let i = 0; i < 20 && !fake.launches.length; i++) await tick();
    assert.equal(fake.launches[0].args.includes('--append-system-prompt-file'), false, 'no empty system prompt');
    await agent.request('turn/interrupt', { turnId: turn.id });
    assert.equal((await completed(seen)).status, 'interrupted');
    assert.equal(fake.launches[0].child.killed, 'SIGINT');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

for (const platform of ['win32', 'darwin', 'linux'] as const) test(`read-only Claude ${platform} reviews disable tools and project settings, including on resume`, async () => {
  const fake = fakeClaude(async function* (options) {
    assert.deepEqual(options.tools, []);
    assert.equal(options.permissionMode, 'acceptEdits');
    assert.equal(options.allowDangerouslySkipPermissions, undefined);
    assert.equal(options.sandbox.enabled, platform !== 'win32');
    assert.deepEqual(options.settingSources, []);
    yield { type: 'result', subtype: 'success', result: '{"summary":"Looks clear.","notes":[]}', session_id: options.sessionId || options.resume };
  });
  const agent = new ClaudeAgent(fake.load, () => null, undefined, platform);
  await agent.start();
  const seen = events(agent);
  const { thread } = await agent.request('thread/start', { cwd: '/work', sandbox: 'read-only', taskPermissions: 'full', developerInstructions: 'Review only.' });
  await agent.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Review this text.' }] });
  assert.equal((await completed(seen)).status, 'completed');
  await agent.request('thread/resume', { threadId: thread.id, cwd: '/work', sandbox: 'read-only', taskPermissions: 'full', developerInstructions: 'Review only.' });
  const resumed = events(agent);
  await agent.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Check assumptions too.' }] });
  assert.equal((await completed(resumed)).status, 'completed');
  agent.close();
});

for (const platform of ['win32', 'darwin', 'linux'] as const) test(`read-only Claude ${platform} CLI reviews disable tool access and project settings`, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-review-cli-'));
  try {
    const fake = fakeClaudeCli(dir, { loggedIn: true, authMethod: 'claude.ai' }, [[{ type: 'result', subtype: 'success', is_error: false, result: '{"summary":"Clear.","notes":[]}' }]]);
    const agent = new ClaudeAgent(async () => { throw new Error('No SDK needed'); }, () => fake.bin, fake.launch as any, platform);
    await agent.start();
    const seen = events(agent);
    const { thread } = await agent.request('thread/start', { cwd: '/work', sandbox: 'read-only', taskPermissions: 'full', developerInstructions: 'Review only.' });
    await agent.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Review the supplied text.' }] });
    assert.equal((await completed(seen)).status, 'completed');
    const args = fake.launches[0].args;
    assert.equal(args[args.indexOf('--tools') + 1], '');
    assert.equal(args[args.indexOf('--permission-mode') + 1], 'acceptEdits');
    assert.equal(args.includes('--dangerously-skip-permissions'), false);
    assert.equal(JSON.parse(args[args.indexOf('--settings') + 1]).sandbox.enabled, platform !== 'win32');
    assert.equal(args[args.indexOf('--setting-sources') + 1], '');
    agent.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('editing network SDK permissions allow web tools natively but preserve explicit approval requests', async () => {
  const fake = fakeClaude(async function* (options) {
    assert.equal(options.tools, undefined, 'editing tools remain available');
    assert.deepEqual(options.allowedTools, ['WebSearch', 'WebFetch']);
    assert.equal(options.permissionMode, 'acceptEdits');
    assert.equal(options.sandbox.enabled, process.platform !== 'win32');
    assert.deepEqual(options.sandbox.network?.allowedDomains, process.platform === 'win32' ? undefined : ['*']);
    const context = { signal: new AbortController().signal };
    // The SDK normally pre-approves these tools via allowedTools. If it still
    // calls canUseTool (for example for an ask rule), the user's decision wins.
    for (const name of ['WebSearch', 'WebFetch']) assert.equal((await options.canUseTool(name, { query: 'paper' }, context)).behavior, 'deny');
    assert.equal((await options.canUseTool('Bash', { command: 'outside-sandbox-command' }, context)).behavior, 'deny');
    yield { type: 'result', subtype: 'success', result: 'Done.', session_id: options.sessionId };
  });
  const agent = new ClaudeAgent(fake.load, () => null);
  const requests: any[] = [];
  agent.on('request', message => { requests.push(message); agent.respond(message.id, { decision: 'decline' }); });
  try {
    await agent.start(); const seen = events(agent);
    const { thread } = await agent.request('thread/start', { cwd: '/tmp', sandbox: 'workspace-write', config: { web_search: 'live' } });
    await agent.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Find and update a reference.' }] });
    assert.equal((await completed(seen)).status, 'completed');
    assert.equal(requests.length, 3, 'every explicit SDK approval request reaches the user');
  } finally { agent.close(); }
});

test('editing network CLI permissions allow web access without bypassing sandbox or disabling editing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-edit-web-cli-'));
  let agent: ClaudeAgent | undefined;
  try {
    const fake = fakeClaudeCli(dir, { loggedIn: true, authMethod: 'claude.ai' }, [[{ type: 'result', subtype: 'success', is_error: false, result: 'Done.' }]]);
    agent = new ClaudeAgent(async () => { throw Error('No SDK needed'); }, () => fake.bin, fake.launch as any);
    await agent.start(); const seen = events(agent);
    const { thread } = await agent.request('thread/resume', { threadId: 'existing-task', cwd: dir, sandbox: 'workspace-write', config: { web_search: 'live' } });
    await agent.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Find and update a reference.' }] });
    assert.equal((await completed(seen)).status, 'completed');
    const args = fake.launches[0].args;
    assert.equal(args.includes('--tools'), false);
    assert.equal(args[args.indexOf('--allowedTools') + 1], 'WebSearch,WebFetch');
    assert.equal(args[args.indexOf('--permission-mode') + 1], 'acceptEdits');
    const sandbox = JSON.parse(args[args.indexOf('--settings') + 1]).sandbox;
    assert.equal(sandbox.enabled, process.platform !== 'win32');
    assert.deepEqual(sandbox.network?.allowedDomains, process.platform === 'win32' ? undefined : ['*']);
  } finally { agent?.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});


for (const provider of ['claude', 'antigravity']) test(`${provider} transports multi-megabyte instructions and messages without argv limits`, { timeout: 15000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-agent-large-input-'));
  const program = path.join(dir, 'transport'), received = path.join(dir, 'received.json');
  fs.writeFileSync(program, `#!${process.execPath}
    const fs = require('node:fs');
    const args = process.argv.slice(2), index = args.indexOf('--append-system-prompt-file');
    const instructions = index >= 0 ? fs.readFileSync(args[index + 1], 'utf8') : '';
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => { input += chunk; });
    process.stdin.on('end', () => {
      const message = JSON.parse(input);
      fs.writeFileSync(${JSON.stringify(received)}, JSON.stringify({ instructions, message, args }));
      console.log(JSON.stringify(message.event === 'user'
        ? { event: 'result', result: { status: 'SUCCESS' } }
        : { type: 'result', subtype: 'success', result: 'Done' }));
    });
  `);
  fs.chmodSync(program, 0o755);
  // Windows cannot start an extensionless script, so a .cmd shim runs Node on
  // the same program.
  const runnable = process.platform === 'win32' ? `${program}.cmd` : program;
  if (process.platform === 'win32') fs.writeFileSync(runnable, `@echo off\r\n"${process.execPath}" "${program}" %*\r\n`);
  const agent = provider === 'claude'
    ? new ClaudeAgent(async () => { throw Error('No SDK'); }, () => runnable)
    : new AntigravityAgent(runnable, path.join(dir, 'conversations.json'));
  if (provider === 'claude') (agent as any).cli = runnable;
  try {
    const instructions = 'Review this manuscript. '.repeat(100000) + 'SYSTEM TAIL';
    const text = '检查所有章节。'.repeat(100000) + 'MESSAGE TAIL';
    const seen = events(agent), { thread } = await agent.request('thread/start', { cwd: dir, developerInstructions: instructions });
    await agent.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text }] });
    assert.equal((await completed(seen)).status, 'completed');
    const saved = JSON.parse(fs.readFileSync(received, 'utf8')), args: string[] = saved.args;
    if (provider === 'claude') {
      assert.equal(saved.instructions, instructions);
      assert.equal(saved.message.message.content[0].text, text);
      assert.equal(fs.existsSync(args[args.indexOf('--append-system-prompt-file') + 1]), false);
    } else assert.equal(saved.message.message.content, `${instructions}\n\n---\n\n${text}`);
    assert.ok(!args.includes(instructions) && !args.includes(text));
  } finally { agent.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

for (const provider of ['claude', 'antigravity']) test(`${provider} reports synchronous launch failures without crashing the service`, { timeout: 10000 }, async () => {
  let promptFile: string | undefined;
  const launch = (_command: string, args: string[]) => {
    if (args.includes('--append-system-prompt-file')) promptFile = args[args.indexOf('--append-system-prompt-file') + 1];
    throw new Error('spawn E2BIG');
  };
  const agent = provider === 'claude'
    ? new ClaudeAgent(async () => { throw Error('No SDK'); }, () => process.execPath, launch as any)
    : new AntigravityAgent(process.execPath, '/unused/conversations.json', launch as any);
  if (provider === 'claude') (agent as any).cli = process.execPath;
  try {
    const seen = events(agent), { thread } = await agent.request('thread/start', { cwd: os.tmpdir(), developerInstructions: 'Review.' });
    await agent.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Review.' }] });
    const result = await completed(seen);
    assert.equal(result.status, 'failed'); assert.equal(result.error.message, 'spawn E2BIG');
    if (promptFile) assert.equal(fs.existsSync(promptFile), false);
  } finally { agent.close(); }
});

for (const provider of ['claude-sdk', 'glm'] as const) {
  test(`${provider} on native Windows keeps command approvals in accept-edits mode`, async () => {
    const command = 'node -e "console.log(42)"';
    const fake = fakeClaude(async function* (options) {
      assert.equal(options.permissionMode, 'acceptEdits');
      assert.deepEqual(options.sandbox, { enabled: false });
      assert.equal(options.allowDangerouslySkipPermissions, undefined);
      for (const decision of ['deny', 'allow']) {
        const result = await options.canUseTool('PowerShell', { command }, { signal: new AbortController().signal });
        assert.equal(result.behavior, decision);
      }
    });
    const agent = provider === 'glm' ? new GlmAgent(fake.load, { ZAI_API_KEY: 'fixture' }, 'win32') : new ClaudeAgent(fake.load, () => null, undefined, 'win32');
    const requests: any[] = [];
    agent.on('request', request => {
      requests.push(request);
      agent.respond(request.id, { decision: requests.length === 1 ? 'decline' : 'accept' });
    });
    try {
      const seen = events(agent);
      const { thread } = await agent.request('thread/start', { cwd: '/work', taskPermissions: 'workspace' });
      await agent.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Run a command.' }] });
      assert.equal((await completed(seen)).status, 'completed');
      assert.deepEqual(requests.map(request => [request.method, request.params.command]), [
        ['item/commandExecution/requestApproval', command], ['item/commandExecution/requestApproval', command],
      ]);
    } finally { agent.close(); }
  });

  for (const platform of ['win32', 'darwin', 'linux'] as const) test(`${provider} applies ${platform} permissions to new and continuing turns, including Full → Workspace`, async () => {
    const fake = fakeClaude(async function* () {});
    const agent = provider === 'glm' ? new GlmAgent(fake.load, { ZAI_API_KEY: 'fixture' }, platform) : new ClaudeAgent(fake.load, () => null, undefined, platform);
    const { thread } = await agent.request('thread/start', { cwd: '/work' });
    for (const value of ['workspace', 'full', 'workspace', 'full'] as const) {
      const seen = events(agent);
      const config = await agent.taskPermissionConfig(value);
      await agent.request('turn/start', { threadId: thread.id, ...config.turn, input: [{ type: 'text', text: 'Edit.' }] });
      assert.equal((await completed(seen)).status, 'completed');
      const options = fake.calls.at(-1)!.options;
      assert.equal(options.permissionMode, value === 'full' ? 'bypassPermissions' : 'acceptEdits');
      assert.equal(options.allowDangerouslySkipPermissions, value === 'full' ? true : undefined);
      assert.equal(options.sandbox.enabled, value !== 'full' && platform !== 'win32');
      if (value === 'workspace' && platform !== 'win32') {
        assert.equal(options.sandbox.allowUnsandboxedCommands, false);
        assert.equal(options.sandbox.failIfUnavailable, true);
      }
    }
    const workspaceOpt = agent.permissionOptions().find(o => o.value === 'workspace')!;
    assert.equal(workspaceOpt.label, platform === 'win32' ? 'Accept edits' : 'Sandboxed edits');
    assert.match(workspaceOpt.detail, /Ask before/);
    if (platform === 'win32') assert.match(workspaceOpt.detail, /without a command sandbox/);
    agent.close();
  });

  test(`${provider} preserves managed approvals and questions in full access`, async () => {
    const reason = 'Your organization requires approval for this tool';
    const fake = fakeClaude(async function* (options) {
      assert.equal(options.permissionMode, 'bypassPermissions');
      for (const name of ['mcp__fixture__read', 'WebSearch', 'WebFetch', 'Bash']) {
        const decision = await options.canUseTool(name, { command: 'echo fixture' }, { signal: new AbortController().signal, decisionReason: reason });
        assert.equal(decision.behavior, 'deny', `${name} must respect the user's refusal`);
      }
      const approved = await options.canUseTool('Edit', { file_path: '/work/main.tex' }, { signal: new AbortController().signal, decisionReason: 'Explicit ask rule' });
      assert.equal(approved.behavior, 'allow');
      const answer = await options.canUseTool('AskUserQuestion', { questions: [{ question: 'Which section?' }] }, { signal: new AbortController().signal });
      assert.equal(answer.updatedInput.answers['Which section?'], 'Introduction');
    });
    const agent = provider === 'glm' ? new GlmAgent(fake.load, { ZAI_API_KEY: 'fixture' }) : new ClaudeAgent(fake.load, () => null);
    const requests: any[] = [];
    agent.on('request', request => {
      requests.push(request);
      setImmediate(() => agent.respond(request.id, request.method === 'item/tool/requestUserInput'
        ? { answers: { 0: { answers: ['Introduction'] } } }
        : { decision: request.method === 'item/fileChange/requestApproval' ? 'accept' : 'decline' }));
    });
    try {
      const seen = events(agent);
      const { thread } = await agent.request('thread/start', { cwd: '/work', config: { web_search: 'live' }, ...(await agent.taskPermissionConfig('full')).thread });
      await agent.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Edit.' }] });
      assert.equal((await completed(seen)).status, 'completed');
      assert.equal(requests.length, 6);
      assert.ok(requests.slice(0, 4).every(request => request.params.reason === reason));
    } finally { agent.close(); }
  });
}

for (const platform of ['win32', 'darwin', 'linux'] as const) test(`Claude print path applies ${platform} permissions on new and resumed turns, including Full → Workspace`, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-cli-permissions-'));
  const fake = fakeClaudeCli(dir, { loggedIn: true, authMethod: 'console' }, Array.from({ length: 4 }, () => [{ type: 'result', subtype: 'success', is_error: false, result: 'Done' }]));
  const agent = new ClaudeAgent(async () => { throw new Error('SDK must not be used'); }, () => fake.bin, fake.launch as any, platform);
  try {
    await agent.start();
    const workspaceOpt = agent.permissionOptions().find(o => o.value === 'workspace')!;
    assert.equal(workspaceOpt.label, platform === 'win32' ? 'Accept edits' : 'Sandboxed edits');
    assert.match(workspaceOpt.detail, /denied in print mode/);
    if (platform === 'win32') assert.match(workspaceOpt.detail, /without a command sandbox/);
    const { thread } = await agent.request('thread/start', { cwd: '/work' });
    for (const value of ['workspace', 'full', 'workspace', 'full'] as const) {
      const seen = events(agent);
      if (fake.launches.length) await agent.request('thread/resume', { threadId: thread.id, cwd: '/work', ...(await agent.taskPermissionConfig(value)).thread });
      await agent.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Edit.' }] });
      assert.equal((await completed(seen)).status, 'completed');
      const args = fake.launches.at(-1)!.args, flag = (key: string) => args[args.indexOf(key) + 1];
      assert.equal(args[0], '-p');
      assert.equal(flag(fake.launches.length === 1 ? '--session-id' : '--resume'), thread.id);
      assert.equal(flag('--permission-prompts'), 'none');
      assert.equal(flag('--permission-mode'), value === 'full' ? 'bypassPermissions' : 'acceptEdits');
      assert.equal(args.includes('--dangerously-skip-permissions'), value === 'full');
      assert.equal(JSON.parse(flag('--settings')).sandbox.enabled, value !== 'full' && platform !== 'win32');
      if (value === 'workspace' && platform !== 'win32') {
        assert.equal(JSON.parse(flag('--settings')).sandbox.allowUnsandboxedCommands, false);
        assert.equal(JSON.parse(flag('--settings')).sandbox.failIfUnavailable, true);
      }
    }
  } finally { agent.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

for (const transport of ['sdk', 'cli'] as const) test(`Claude ${transport} matches streamed text blocks after thinking to their final messages`, async () => {
  const stream = (event: unknown) => ({ type: 'stream_event', parent_tool_use_id: null, event });
  const final = (uuid: string, text: string) => ({ type: 'assistant', uuid, parent_tool_use_id: null, message: { id: 'msg_reply', content: [{ type: 'text', text }] } });
  const lines = [
    stream({ type: 'message_start', message: { id: 'msg_reply' } }),
    stream({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
    stream({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
    stream({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Checking the table.' } }),
    final('first', 'Checking the table.'),
    stream({ type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } }),
    stream({ type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'Checking the table.' } }),
    final('second', 'Checking the table.'),
    final('second', 'Checking the table.'), // Replayed final event keeps its identity.
    { type: 'result', subtype: 'success', is_error: false },
  ];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-claude-blocks-'));
  const fake = fakeClaudeCli(dir, { loggedIn: true }, [lines]);
  const agent = transport === 'cli'
    ? new ClaudeAgent(async () => { throw Error('unused SDK'); }, () => fake.bin, fake.launch as any)
    : new ClaudeAgent(fakeClaude(async function* () { yield* lines; }).load, () => null);
  try {
    await agent.start(); const seen = events(agent);
    const { thread } = await agent.request('thread/start', { cwd: dir });
    await agent.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Check table' }] });
    await completed(seen);
    assert.deepEqual(seen.filter(e => e.method === 'item/agentMessage/delta').map(e => e.params.itemId), ['msg_reply:1', 'msg_reply:2']);
    assert.deepEqual(seen.filter(e => e.method === 'item/completed' && e.params.item.type === 'agentMessage').map(e => e.params.item.id), ['msg_reply:1', 'msg_reply:2', 'msg_reply:2']);
  } finally { agent.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Claude task threads get Papilot\'s MCP server and may use its tools; read-only helpers do not', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-claude-mcp-'));
  const mcp = { command: process.execPath, args: ['/papilot/bin/papilot-mcp.mjs', path.join(dir, 'task.json')] };
  let agent: ClaudeAgent | undefined;
  try {
    const fake = fakeClaudeCli(dir, { loggedIn: true, authMethod: 'claude.ai' }, [[{ type: 'result', subtype: 'success', is_error: false, result: 'Done.' }], [{ type: 'result', subtype: 'success', is_error: false, result: 'Done.' }]]);
    agent = new ClaudeAgent(async () => { throw Error('No SDK needed'); }, () => fake.bin, fake.launch as any);
    await agent.start(); let seen = events(agent);
    const { thread } = await agent.request('thread/start', { cwd: dir, sandbox: 'workspace-write', config: { web_search: 'live' }, mcp });
    await agent.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Remember that I prefer "we".' }] });
    assert.equal((await completed(seen)).status, 'completed');
    let args = fake.launches[0].args;
    assert.deepEqual(JSON.parse(args[args.indexOf('--mcp-config') + 1]), { mcpServers: { papilot: { type: 'stdio', ...mcp } } });
    assert.equal(args[args.indexOf('--allowedTools') + 1], 'WebSearch,WebFetch,mcp__papilot');
    seen = events(agent);
    const helper = await agent.request('thread/start', { cwd: dir, sandbox: 'read-only', developerInstructions: 'Reply only.', mcp });
    await agent.request('turn/start', { threadId: helper.thread.id, input: [{ type: 'text', text: 'Write a title.' }] });
    assert.equal((await completed(seen)).status, 'completed');
    args = fake.launches[1].args;
    assert.equal(args.includes('--mcp-config'), false);
    assert.equal(args.includes('--allowedTools'), false);
  } finally { agent?.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

const agyCatalog = (models: { id: string; label: string }[]) => JSON.stringify({
  status: 'SUCCESS', command: { name: 'models', data: { models } },
});

test('Antigravity model discovery retries its internal catalog timeout once and accepts older CLI text output', async () => {
  const structured = ['--output-format', 'json', 'models'];
  for (const { error, next } of [
    { error: 'Error: timed out waiting for available models', next: structured },
    { error: 'Error: unknown flag: --output-format', next: ['models'] },
  ]) {
    const calls: string[][] = [];
    const models = await listAgyModels(async args => {
      calls.push(args);
      if (calls.length === 1) throw new Error(error);
      return 'gemini-4-neon-high\tGemini 4 Neon (High)\r\n';
    });
    assert.deepEqual(calls, [structured, next]);
    assert.deepEqual(models, [{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }]);
  }
  {
    const calls: string[][] = [];
    const models = await listAgyModels(async args => {
      calls.push(args);
      if (calls.length === 1) throw new Error('Error: unknown flag: --output-format');
      if (calls.length === 2) throw new Error('Error: timed out waiting for available models');
      return 'gemini-4-neon-high\tGemini 4 Neon (High)\r\n';
    });
    assert.deepEqual(calls, [structured, ['models'], ['models']]);
    assert.deepEqual(models, [{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }]);
  }
  {
    const calls: string[][] = [];
    await assert.rejects(listAgyModels(async args => {
      calls.push(args);
      if (calls.length === 1) throw new Error('Error: unknown flag: --output-format');
      throw new Error('timed out waiting for available models');
    }), { message: 'timed out waiting for available models' });
    assert.deepEqual(calls, [structured, ['models'], ['models']]);
  }
  for (const [message, expectedCalls] of [['Sign in to Antigravity.', 1], ['timed out waiting for available models', 2]] as const) {
    let calls = 0;
    await assert.rejects(listAgyModels(async () => { calls++; throw new Error(message); }), { message });
    assert.equal(calls, expectedCalls);
  }
  for (const termination of [{ timedOut: true }, { signal: 'SIGKILL' }]) {
    let calls = 0;
    const error = Object.assign(new Error('agy timed out'), { stderr: 'Error: timed out waiting for available models', ...termination });
    assert.equal(isAgyCatalogTimeout(error), false);
    await assert.rejects(listAgyModels(async () => { calls++; throw error; }), { message: 'agy timed out' });
    assert.equal(calls, 1, 'process deadlines and signals must not trigger a catalog retry');
  }
});

test('Antigravity model probe does not retry a process timeout and stops wrapper descendants', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-agy-timeout-'));
  const callsFile = path.join(dir, 'calls'), childPidFile = path.join(dir, 'child.pid');
  let wrapper: string;
  if (process.platform === 'win32') {
    const script = path.join(dir, 'agy-wrapper.cjs');
    fs.writeFileSync(script, [
      `const fs = require('node:fs');`,
      `const { spawn } = require('node:child_process');`,
      `fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');`,
      `const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });`,
      `fs.writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid));`,
      `process.stderr.write('Error: timed out waiting for available models\\n');`,
      `setInterval(() => {}, 1000);`,
    ].join('\n'));
    wrapper = path.join(dir, 'agy-wrapper.cmd');
    fs.writeFileSync(wrapper, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  } else {
    wrapper = path.join(dir, 'agy-wrapper.sh');
    fs.writeFileSync(wrapper, [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> ${JSON.stringify(callsFile)}`,
      'sleep 60 &',
      `printf '%s' "$!" > ${JSON.stringify(childPidFile)}`,
      `printf 'Error: timed out waiting for available models\\n' >&2`,
      'wait',
    ].join('\n'), { mode: 0o755 });
  }
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  let childPid = 0;
  try {
    let caught: any;
    await assert.rejects(
      listAgyModels(args => execCommand(wrapper, args, { timeout: process.platform === 'win32' ? 2000 : 1500 })),
      (error: any) => { caught = error; return Boolean(error?.timedOut); },
    );
    assert.equal(isAgyCatalogTimeout(caught), false);
    assert.ok(fs.existsSync(callsFile), 'wrapper should run before timing out');
    const calls = fs.readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(calls.length, 1, 'timed-out process must not be retried even when stderr mentions catalog timeout');
    assert.ok(fs.existsSync(childPidFile), 'wrapper should spawn its descendant before timing out');
    childPid = Number(fs.readFileSync(childPidFile, 'utf8'));
    for (let i = 0; i < 100 && alive(childPid); i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(alive(childPid), false, 'timed-out probe must stop wrapper descendants too');
  } finally {
    if (childPid && alive(childPid)) { try { process.kill(childPid, 'SIGKILL'); } catch {} }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('Antigravity refresh reloads available models and resolves newly discovered variants', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-agy-refresh-'));
  let listing = agyCatalog([]);
  let listCalls = 0;
  const fake = fakeAgy([[JSON.stringify({ event: 'result', result: { status: 'SUCCESS' } })]]);
  const agent = new AntigravityAgent('agy', path.join(dir, 'conversations.json'), fake.launch as any, undefined, async (_cmd, args) => {
    assert.deepEqual(args, ['--output-format', 'json', 'models']);
    listCalls++;
    return listing;
  });
  try {
    await assert.rejects(agent.start(), /returned no models/);
    assert.equal(agent.ready, false);
    listing = agyCatalog([{ id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' }]);
    await Promise.all([agent.start(), agent.start()]);
    assert.equal(listCalls, 2, 'concurrent starts share the same probe');
    assert.deepEqual((await agent.request('model/list')).data.map((m: any) => m.model), ['gemini-4-hydrogen']);
    await agent.start();
    assert.equal(listCalls, 2, 'repeated start does not re-probe');

    listing = agyCatalog([{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }, { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' }]);
    await agent.refresh();
    assert.equal(listCalls, 3);
    listing = agyCatalog([]);
    await assert.rejects(agent.refresh(), /returned no models/);
    assert.equal(agent.ready, true);
    assert.deepEqual((await agent.request('model/list')).data.map((m: any) => m.model), ['gemini-4-neon']);

    const seen = events(agent);
    const { thread } = await agent.request('thread/start', { cwd: dir, model: 'gemini-4-neon' });
    await agent.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Continue.' }], effort: 'high' });
    assert.equal((await completed(seen)).status, 'completed');
    assert.equal(fake.launches[0].args[fake.launches[0].args.indexOf('--model') + 1], 'gemini-4-neon-high');
  } finally { agent.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Claude refresh re-probes account and models with single-flight deduplication', async () => {
  let probes = 0;
  let modelList = [{ value: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', description: '', supportedEffortLevels: ['medium'] }];
  const load = async () => (() => {
    probes++;
    return {
      accountInfo: async () => ({ email: 'author@example.com', apiKeySource: 'env' }),
      supportedModels: async () => modelList,
      close: () => {},
    } as any;
  });
  const agent = new ClaudeAgent(load, () => null);
  try {
    await agent.start();
    assert.equal(probes, 1);
    assert.deepEqual((await agent.request('model/list')).data.map((m: any) => m.model), ['claude-sonnet-4-6']);

    modelList = [{ value: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', description: '', supportedEffortLevels: ['high'] }];
    await Promise.all([agent.refresh(), agent.refresh()]);
    assert.equal(probes, 2, 'concurrent refreshes share one probe');
    assert.deepEqual((await agent.request('model/list')).data.map((m: any) => m.model), ['claude-opus-5-5']);
  } finally { agent.close(); }
});

test('Claude offers auto mode while GLM omits auto, and Antigravity allows reading non-image attachments', async () => {
  const { defaultTaskPermissions } = await import('../src/shared.ts');
  const claude = new ClaudeAgent(undefined, () => null);
  const glm = new GlmAgent(undefined, {});
  assert.deepEqual(claude.permissionOptions().map(o => o.value), ['supervised', 'workspace', 'auto', 'full']);
  assert.equal(defaultTaskPermissions(claude.permissionOptions()), 'auto');
  assert.deepEqual(glm.permissionOptions().map(o => o.value), ['supervised', 'workspace', 'full']);
  assert.equal(defaultTaskPermissions(glm.permissionOptions()), 'full');

  // Verify Claude CLI receives --permission-mode auto with sandbox disabled when auto is selected.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-claude-auto-'));
  try {
    const cliLaunches: string[][] = [];
    const cliAgent = new ClaudeAgent(undefined, () => 'claude', ((_cmd: string, args: string[]) => {
      cliLaunches.push(args);
      const child = new EventEmitter() as any;
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {};
      setImmediate(() => {
        child.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 's1' }) + '\n');
        child.stdout.end();
        child.emit('close', 0);
      });
      return child;
    }) as any);
    cliAgent.ready = true;
    Object.assign(cliAgent, { cli: 'claude' });
    // Print-mode Claude CLI cannot prompt interactively, so Supervised is omitted and rejected.
    assert.equal(cliAgent.permissionOptions().some(o => o.value === 'supervised'), false);
    await assert.rejects(cliAgent.taskPermissionConfig('supervised'), /does not support/);
    const seen = events(cliAgent);
    const { thread } = await cliAgent.request('thread/start', { cwd: dir, taskPermissions: 'auto' });
    await cliAgent.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'Hello' }] });
    assert.equal((await completed(seen)).status, 'completed');
    const modeIdx = cliLaunches[0].indexOf('--permission-mode');
    assert.equal(cliLaunches[0][modeIdx + 1], 'auto');
    const settingsIdx = cliLaunches[0].indexOf('--settings');
    assert.deepEqual(JSON.parse(cliLaunches[0][settingsIdx + 1]).sandbox, { enabled: false });
    cliAgent.close();

    // SDK Claude & GLM disable autoAllowBashIfSandboxed in Supervised mode so commands ask for approval.
    const sdkOptions: any[] = [];
    const makeSdk = (agent: ClaudeAgent) => {
      Object.assign(agent, {
        load: async () => (({ options }: any) => {
          sdkOptions.push(options);
          return (async function* () {
            yield { type: 'system', subtype: 'init', session_id: 'sdk-s1' };
            yield { type: 'result', subtype: 'success', is_error: false, session_id: 'sdk-s1' };
          })();
        }),
        ready: true,
      });
    };
    const sdkClaude = new ClaudeAgent(undefined, () => null, undefined, 'darwin');
    const sdkGlm = new GlmAgent(undefined, { ZHIPU_API_KEY: 'test' }, 'darwin');
    makeSdk(sdkClaude);
    makeSdk(sdkGlm);
    for (const agent of [sdkClaude, sdkGlm]) {
      const seenSdk = events(agent);
      const t = (await agent.request('thread/start', { cwd: dir, taskPermissions: 'supervised' })).thread;
      await agent.request('turn/start', { threadId: t.id, input: [{ type: 'text', text: 'Run check' }] });
      assert.equal((await completed(seenSdk)).status, 'completed');
      const opts = sdkOptions.at(-1)!;
      assert.equal(opts.permissionMode, 'default');
      assert.equal(opts.sandbox.enabled, true);
      assert.equal(opts.sandbox.autoAllowBashIfSandboxed, false);
      agent.close();
    }

    // Antigravity non-full mode grants read_file(...) for non-image attachmentPaths as well as images.
    const csv = path.join(dir, 'results.csv');
    fs.writeFileSync(csv, 'a,b\n1,2\n');
    const fake = fakeAgy([[JSON.stringify({ event: 'result', result: { status: 'SUCCESS' } })]]);
    const agy = new AntigravityAgent('agy', path.join(dir, 'conversations.json'), fake.launch as any);
    agy.ready = true;
    const agySeen = events(agy);
    const agyThread = (await agy.request('thread/start', { cwd: dir, taskPermissions: 'workspace' })).thread;
    await agy.request('turn/start', { threadId: agyThread.id, attachmentPaths: [csv], input: [{ type: 'text', text: 'Read csv' }] });
    assert.equal((await completed(agySeen)).status, 'completed');
    const agySettings = JSON.parse(fake.launches[0].args[fake.launches[0].args.indexOf('--settings') + 1]);
    assert.deepEqual(agySettings.permissions, { allow: [`read_file(${fs.realpathSync(csv)})`] });
    agy.close();
  } finally {
    claude.close();
    glm.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
