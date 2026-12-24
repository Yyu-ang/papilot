import { randomUUID } from 'node:crypto';
import { execFile, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';
import { promisify } from 'node:util';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AccountInfo, ModelInfo, Options, PermissionResult, SDKMessage, SDKRateLimitInfo, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { agyEnvironment, listAgyModels, type AgyModel } from '../../bin/agy-cli.mjs';
import { AGENT_NAMES, type TaskPermissions, type TaskPermissionOption } from '../shared.ts';
import { DATA, ROOT } from './paths.ts';
import { readInlineImage } from './attachments.ts';
import { ClaudeText } from './claude-text.ts';
import { antigravityLimits } from './antigravity-usage.ts';
import { reviewPdfInstruction, type ReviewSnapshot } from './ai-review.ts';
import { realPath } from './real-path.ts';

// Papilot drives every agent through the request and notification surface of
// the Codex app-server: thread/start, thread/resume, turn/start,
// turn/interrupt and thread/read, item and turn notifications, and approval
// requests answered with respond(). Every other agent gets an adapter that
// translates its own interface into that surface, so the task lifecycle
// (queueing, approvals, pausing, review rounds) stays in one place.
export interface AgentRuntime extends EventEmitter {
  ready: boolean;
  readonly supportsReadOnlyTasks?: boolean;
  permissionOptions?(): TaskPermissionOption[];
  taskPermissionConfig?(value: TaskPermissions, cwd: string): Promise<{ thread: Record<string, unknown>; turn: Record<string, unknown> }>;
  // Whether the agent is present on this host (its CLI, SDK credentials or
  // key), checked without starting it. Agents that are not found are hidden.
  detect?(): boolean | Promise<boolean>;
  /** Loads an SDK this host already has, without starting the agent. */
  preload?(): Promise<void>;
  start(): Promise<void>;
  /** Reloads an already-connected agent's account and model catalog when asked to refresh. */
  refresh?(): Promise<void>;
  /** Ends the conversation of a task being deleted, so the agent lets go of
   *  what it keeps open in the task worktree before Papilot removes it. */
  closeThread?(threadId: string): Promise<void>;
  /** Releases native processes before deleting a worktree, including a failed
   *  startup that never returned a thread ID. Failure must block deletion. */
  closeWorktree?(cwd: string): Promise<void>;
  request(method: string, params: any, timeout?: number): Promise<any>;
  respond(id: string | number, result: unknown): void;
  reject(id: string | number, message: string): void;
  close(): void | Promise<void>;
}

export { AGENT_NAMES };

import { agentDirs, execCommand, findExecutable, agentPath, spawnCommand } from '../../bin/agent-paths.mjs';
import { npmCli } from '../../bin/npm-cli.mjs';
import { agentSdkFolder, managedInstall } from '../../bin/installation.mjs';
export { agentDirs, findExecutable };

export interface Thread { permissions?: TaskPermissions; readOnly?: boolean; ephemeral?: boolean; projectId?: string; webSearch?: boolean; mcp?: { command: string; args: string[] }; cwd: string; instructions: string; model: string | null; started: boolean }
export interface Turn { id: string; threadId: string; clientId?: string; status: 'inProgress' | 'completed' | 'interrupted' | 'failed'; stop: () => void }
export interface Item { id: string; type: string; [key: string]: unknown }
type AiReviewTurn = Pick<ReviewSnapshot, 'pdf'>;

// Shared bookkeeping: threads, turns and the notifications Papilot expects.
export abstract class Adapter extends EventEmitter implements AgentRuntime {
  ready = false;
  protected threads = new Map<string, Thread>();
  protected turns = new Map<string, Turn>();
  abstract start(): Promise<void>;
  protected abstract run(turn: Turn, thread: Thread, text: string, effort: string | null, images: string[], aiReview?: AiReviewTurn, attachments?: string[]): void;
  protected account(): unknown { return { account: null, requiresOpenaiAuth: false }; }
  protected models(): unknown { return { data: [] }; }
  protected limits(): unknown { throw new Error('This agent does not report usage.'); }
  permissionOptions(): TaskPermissionOption[] { return []; }
  async taskPermissionConfig(value: TaskPermissions) {
    if (!this.permissionOptions().some(option => option.value === value)) throw new Error('This agent does not support the selected permissions.');
    return { thread: { taskPermissions: value }, turn: { taskPermissions: value } };
  }
  async request(method: string, params: any = {}): Promise<any> {
    if (method === 'account/read') return this.account();
    if (method === 'model/list') return this.models();
    if (method === 'account/rateLimits/read') return this.limits();
    if (method === 'thread/start' || method === 'thread/resume') {
      const id = method === 'thread/start' ? randomUUID() : String(params.threadId);
      const known = this.threads.get(id);
      const model = params.model || known?.model || null;
      const projectId = typeof params.projectId === 'string' && params.projectId ? params.projectId : known?.projectId;
      this.threads.set(id, { permissions: params.taskPermissions, readOnly: params.sandbox === 'read-only', ephemeral: Boolean(params.ephemeral || known?.ephemeral), ...(projectId ? { projectId } : {}), webSearch: params.sandbox !== 'read-only' && params.config?.web_search === 'live', ...(params.sandbox !== 'read-only' && params.mcp ? { mcp: params.mcp } : {}), cwd: params.cwd, instructions: params.developerInstructions || '', model, started: method === 'thread/resume' || Boolean(known?.started) });
      return { thread: { id }, model };
    }
    if (method === 'turn/start') {
      const thread = this.threads.get(String(params.threadId));
      if (!thread) throw new Error('Start or resume the thread before starting a turn.');
      if (params.taskPermissions !== undefined) thread.permissions = params.taskPermissions;
      if (params.model !== undefined) thread.model = params.model || null;
      const text = (params.input || []).filter((part: { text?: unknown }) => typeof part.text === 'string').map((part: { text: string }) => part.text).join('\n');
      const images = (params.input || []).filter((part: { type?: string; path?: string }) => part.type === 'localImage' && typeof part.path === 'string').map((part: { path: string }) => part.path);
      const attachments = Array.isArray(params.attachmentPaths) ? params.attachmentPaths.filter((file: unknown): file is string => typeof file === 'string') : [];
      const turn: Turn = { id: randomUUID(), threadId: String(params.threadId), clientId: params.clientUserMessageId, status: 'inProgress', stop: () => {} };
      turn.stop = () => this.finish(turn, 'interrupted');
      this.turns.set(turn.id, turn);
      // Papilot records the turn ID before the first event arrives.
      const settings = { ...thread, cwd: params.cwd || thread.cwd };
      setImmediate(() => {
        if (turn.status !== 'inProgress') return;
        try { this.run(turn, settings, text, params.effort || null, images, params.aiReview, attachments); }
        catch (error) { this.finish(turn, 'failed', error instanceof Error ? error.message : String(error)); }
      });
      return { turn: { id: turn.id } };
    }
    if (method === 'turn/interrupt') { this.turns.get(String(params.turnId))?.stop(); return {}; }
    if (method === 'thread/read') {
      const turns = [...this.turns.values()].filter(turn => turn.threadId === params.threadId)
        .map(turn => ({ id: turn.id, status: turn.status, items: turn.clientId ? [{ type: 'userMessage', clientId: turn.clientId }] : [] }));
      return { thread: { id: params.threadId, status: { type: 'loaded' }, turns } };
    }
    throw new Error(`${method} is not supported by this agent.`);
  }
  respond(_id: string | number, _result: unknown) {}
  reject(_id: string | number, _message: string) {}
  async closeThread(threadId: string) {
    this.threads.delete(threadId);
    for (const [id, turn] of this.turns) if (turn.threadId === threadId) this.turns.delete(id);
  }
  close() { for (const turn of this.turns.values()) if (turn.status === 'inProgress') turn.stop(); }
  protected notify(method: string, params: Record<string, unknown>) { this.emit('notification', { method, params }); }
  protected item(turn: Turn, item: Item, done = true) { this.notify(done ? 'item/completed' : 'item/started', { threadId: turn.threadId, turnId: turn.id, item }); }
  protected finish(turn: Turn, status: Turn['status'], error?: string) {
    if (turn.status !== 'inProgress') return;
    turn.status = status;
    this.notify('turn/completed', { threadId: turn.threadId, turn: { id: turn.id, status, ...(error ? { error: { message: error } } : {}) } });
  }
}

// Tool calls shown in the conversation: commands, file edits, and the rest by name.
export function toolItem(id: string, name: string, input: Record<string, any>): Item {
  const file = input.file_path || input.notebook_path || input.Path || input.TargetFile || input.AbsolutePath;
  if (name === 'Bash' || name === 'PowerShell' || name === 'run_command') return { id, type: 'commandExecution', command: String(input.command || input.CommandLine || ''), status: 'inProgress' };
  if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'write_to_file', 'write_file', 'edit_file', 'create_file', 'replace_file_content', 'multi_replace_file_content', 'sed_file', 'notebook_edit'].includes(name) && file) return { id, type: 'fileChange', changes: [{ path: String(file) }], status: 'inProgress' };
  const target = file || input.pattern || input.Query || input.query || input.url || input.SearchPath || input.DirectoryPath || input.description || '';
  return { id, type: 'toolCall', text: `${name}${target ? ` ${String(target).slice(0, 200)}` : ''}`, status: 'inProgress' };
}

const CLAUDE_KEY = 'Claude needs an Anthropic API key: Anthropic does not allow a Claude subscription login through the Claude Agent SDK. Start Papilot with ANTHROPIC_API_KEY set to use Claude.';
export function claudeConfigured(env: NodeJS.ProcessEnv = process.env) {
  return Boolean(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.CLAUDE_CODE_USE_BEDROCK || env.CLAUDE_CODE_USE_VERTEX || env.CLAUDE_CODE_USE_FOUNDRY);
}
// Agent SDKs carry large native parts, so an installed Papilot fetches one
// into the data folder the first time its agent can be used. ready() runs
// before the download and throws when the agent is not configured. Managed
// installations never download one: Nix ships a locked runtime, and other
// managed installations use only Papilot's own dependencies.
export async function loadPackage(name: string, version: string, label: string, ready: () => void = () => {}): Promise<any> {
  try { return await import(name); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ERR_MODULE_NOT_FOUND') throw error; }
  const prefix = agentSdkFolder(ROOT, DATA);
  if (!prefix) { ready(); throw new Error(`This installation does not include ${label}. Install ${name}@${version} into Papilot's node_modules, then restart Papilot.`); }
  const resolve = () => createRequire(path.join(prefix, 'package.json')).resolve(name);
  let entry: string;
  try { entry = resolve(); } catch (error) {
    if (managedInstall()) throw error;
    ready();
    console.log(`Installing ${label} (first use only)...`);
    await promisify(execFile)(process.execPath, [npmCli(), 'install', '--prefix', prefix, `${name}@${version}`, '--no-audit', '--no-fund', '--loglevel=error'], { maxBuffer: 16 * 1024 * 1024 });
    entry = resolve();
  }
  return import(pathToFileURL(entry).href);
}
// The file a package loaded from: Papilot's own dependencies, or the SDK
// folder above.
export function packageFile(name: string) {
  const folder = agentSdkFolder(ROOT, DATA);
  for (const from of [import.meta.url, ...(folder ? [path.join(folder, 'package.json')] : [])]) {
    try { return createRequire(from).resolve(name); } catch { /* Not installed there. */ }
  }
  return null;
}

let claude: Promise<typeof import('@anthropic-ai/claude-agent-sdk')['query']> | null = null;
// The Claude Agent SDK carries Claude Code. GLM runs on it too.
export function loadClaude(credentialed = claudeConfigured()) {
  claude ??= (async () => {
    const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).devDependencies['@anthropic-ai/claude-agent-sdk'];
    return (await loadPackage('@anthropic-ai/claude-agent-sdk', version, 'the Claude Agent SDK for Claude and GLM tasks', () => { if (!credentialed) throw new Error(CLAUDE_KEY); })).query;
  })().catch(error => { claude = null; throw error; });
  return claude;
}

// Claude runs through the Claude Agent SDK, which runs the Claude Code binary
// with the login already on this host (a Claude subscription, or an API key
// if ANTHROPIC_API_KEY is set). Papilot never reads or stores the credential.
// Edits in the task worktree are accepted, commands run in Claude Code's
// sandbox, and anything that needs approval comes to Papilot as a request.
// With Claude Code installed, Claude runs as `claude -p` with the login on
// this host (a Claude plan or an API key), one process per turn, resuming the
// same session. Edits in the worktree are accepted and commands run in Claude
// Code's sandbox; -p cannot ask for approval, so anything that would need it
// is declined and noted in the conversation. Without the CLI, an API key runs
// Claude through the Agent SDK, which can ask for approvals.
const CLAUDE_LOGIN = 'Claude Code is not signed in on this host. Run claude auth login, then select Reconnect.';
export const CLAUDE_CLI_MODELS = [
  { model: 'fable', displayName: 'Fable', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { model: 'opus', displayName: 'Opus', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { model: 'sonnet', displayName: 'Sonnet', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { model: 'haiku', displayName: 'Haiku', efforts: [] },
];
interface ClaudeLogin { loggedIn?: boolean; authMethod?: string; apiProvider?: string; email?: string; subscriptionType?: string }
type Launch = (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => ChildProcess;

// Tools Claude may use without asking: web search when the task allows it,
// and Papilot's own tools, which only reach this paper's PDF, library and memory.
const allowed = (thread: Thread) => [...(thread.webSearch ? ['WebSearch', 'WebFetch'] : []), ...(thread.mcp ? ['mcp__papilot'] : [])];
export class ClaudeAgent extends Adapter {
  permissionOptions(): TaskPermissionOption[] {
    return [
      ...(!this.cli ? [{ value: 'supervised', label: 'Supervised', detail: 'Ask before commands and file changes.' }] : []),
      { value: 'workspace', label: this.platform === 'win32' ? 'Accept edits' : 'Sandboxed edits', detail: this.platform === 'win32'
        ? this.cli
          ? 'Automatically approve edits without a command sandbox. Other permission requests are denied in print mode.'
          : 'Automatically approve edits without a command sandbox. Ask before other actions.'
        : this.cli
        ? 'Automatically approve edits and sandboxed commands. Other permission requests are denied in print mode.'
        : 'Automatically approve edits and sandboxed commands. Ask before other actions.' },
      { value: 'auto', label: 'Auto', detail: 'Approve safe operations' },
      { value: 'full', label: 'Bypass permissions', detail: 'Disable the command sandbox and bypass tool approvals, subject to managed settings.' },
    ];
  }
  async taskPermissionConfig(value: TaskPermissions) {
    if (!this.permissionOptions().some(option => option.value === value)) throw new Error('This agent does not support the selected permissions.');
    return { thread: { taskPermissions: value }, turn: { taskPermissions: value } };
  }
  private nativePermissions(thread: Thread) {
    const supervised = !thread.readOnly && thread.permissions === 'supervised';
    const full = !thread.readOnly && thread.permissions === 'full';
    const auto = !thread.readOnly && thread.permissions === 'auto';
    // Native Windows has no Claude command sandbox. Keep acceptEdits and its
    // approval rules; requiring an unavailable sandbox prevents even startup.
    // WSL runs the Linux backend and retains the strict sandbox configuration.
    return { permissionMode: full ? 'bypassPermissions' as const : auto ? 'auto' as const : supervised ? 'default' as const : 'acceptEdits' as const,
      ...(full ? { allowDangerouslySkipPermissions: true } : {}),
      sandbox: full || auto || this.platform === 'win32' ? { enabled: false } : { enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: !supervised, allowUnsandboxedCommands: false,
        ...(thread.webSearch ? { network: { allowedDomains: ['*'] } } : {}) } };
  }
  protected name = 'Claude';
  protected info: { account: AccountInfo | null; models: ModelInfo[]; model: string | null } = { account: null, models: [], model: null };
  private rateLimits = new Map<string, SDKRateLimitInfo>();
  private defaults = new Map<string, string>();
  private sessionUsage = new Map<string, { models: Record<string, { input: number; cached: number; cacheWrite: number; output: number; reasoning: number; costUsd: number | null }>; totalCostUsd: number | null }>();
  private approvals = new Map<string, { resolve: (result: PermissionResult) => void; input: Record<string, unknown>; kind: 'tool' | 'question'; questions: string[] }>();
  private cli: string | null = null;
  private login: ClaudeLogin | null = null;
  constructor(private load: () => Promise<typeof import('@anthropic-ai/claude-agent-sdk')['query']> = () => loadClaude(),
    private findCli: () => string | null = () => findExecutable(process.env.PAPILOT_CLAUDE_BIN || 'claude'),
    private launch: Launch = (command, args, options) => spawnCommand(command, args, { ...options, stdio: ['pipe', 'pipe', 'pipe'] }),
    private platform: NodeJS.Platform = process.platform) { super(); }
  detect() { return Boolean(this.findCli()) || claudeConfigured(); }
  async preload() { if (packageFile('@anthropic-ai/claude-agent-sdk')) await this.load(); }
  // The environment Claude Code runs with; undefined keeps Papilot's own.
  protected environment(): Record<string, string> | undefined { return Object.fromEntries(Object.entries({ ...process.env, PATH: agentPath() }).filter((entry): entry is [string, string] => entry[1] !== undefined)); }
  private probeRead: Promise<void> | null = null;
  async start() {
    if (this.ready) return;
    await this.probe(false);
  }
  async refresh() {
    await this.probe(true);
  }
  private async probe(refresh: boolean) {
    if (this.probeRead) return this.probeRead;
    this.probeRead = (async () => {
      this.cli = this.findCli();
      if (this.cli) {
        // Only the login state is read; the credential stays with Claude Code.
        const status = await execCommand(this.cli, ['auth', 'status', '--json'], { timeout: 20000 }).then(stdout => ({ stdout }), (error: { stdout?: string }) => ({ stdout: error.stdout || '{}' }));
        try { this.login = JSON.parse(status.stdout); } catch { this.login = null; }
        // Claude Code's own model list, with versions and efforts; the aliases stand in if it cannot be read on initial startup.
        if (this.login?.loggedIn) {
          try {
            Object.assign(this.info, await this.listModels(this.cli));
          } catch (error) {
            if (refresh && this.info.models.length) throw error;
            Object.assign(this.info, { models: [], model: null });
          }
        } else {
          Object.assign(this.info, { models: [], model: null });
        }
        this.ready = true;
        return;
      }
      const query = await this.load();
      // Reading the account and models starts Claude Code without sending a prompt.
      let finish = () => {};
      const idle = (async function* (): AsyncGenerator<SDKUserMessage> { await new Promise<void>(resolve => { finish = resolve; }); })();
      const env = this.environment();
      const probe = query({ prompt: idle, options: { cwd: os.homedir(), settingSources: [], ...(env ? { env } : {}) } });
      try {
        const [account, models] = await Promise.all([probe.accountInfo(), probe.supportedModels()]);
        const context = typeof probe.getContextUsage === 'function' ? await probe.getContextUsage({ detail: 'summary' }).catch(() => null) : null;
        this.info = { account, models, model: context?.model || null };
        this.ready = true;
      } finally { finish(); probe.close(); }
    })();
    try { await this.probeRead; }
    finally { this.probeRead = null; }
  }
  // Claude tasks need an API key, an ANTHROPIC_AUTH_TOKEN (for a gateway or an
  // Anthropic-compatible ANTHROPIC_BASE_URL), or a cloud provider's own
  // credentials: Anthropic does not accept a Claude subscription login through the SDK.
  // Claude Code answers an initialize request with its models before any
  // prompt is sent; reading them sends nothing to a model.
  private async listModels(cli: string): Promise<{ models: ModelInfo[]; model: string | null }> {
    const child = this.launch(cli, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--permission-prompts', 'none', '--setting-sources', ''], { cwd: os.homedir(), env: this.environment() || process.env });
    let pending: { id: string; resolve: (value: any) => void; reject: (error: Error) => void } | undefined;
    const request = (id: string, body: object, timeout: number): Promise<any> => new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending = undefined; reject(new Error('Claude Code did not list its models.')); }, timeout);
      pending = { id, resolve: value => { clearTimeout(timer); pending = undefined; resolve(value); }, reject: error => { clearTimeout(timer); pending = undefined; reject(error); } };
      child.stdin!.write(JSON.stringify({ type: 'control_request', request_id: id, request: body }) + '\n');
    });
    createInterface({ input: child.stdout! }).on('line', line => {
      let message: any;
      try { message = JSON.parse(line); } catch { return; }
      const response = message.type === 'control_response' ? message.response : null;
      if (pending && response?.request_id === pending.id) {
        if (response.subtype === 'error') pending.reject(new Error(response.error || 'Unsupported request.'));
        else pending.resolve(response.response);
      }
    });
    child.once('error', error => pending?.reject(error));
    child.once('close', () => pending?.reject(new Error('Claude Code exited before listing its models.')));
    child.stdin!.on('error', error => pending?.reject(error));
    try {
      const initialized = await request('papilot-models', { subtype: 'initialize' }, 20000);
      // Summary uses local estimates, without token-count API calls or generation.
      // Older CLIs can list models without exposing their current selection.
      const context = await request('papilot-model', { subtype: 'get_context_usage', detail: 'summary' }, 5000).catch(() => null);
      return { models: Array.isArray(initialized?.models) ? initialized.models : [], model: typeof context?.model === 'string' ? context.model : null };
    } finally { child.kill(); }
  }
  protected account() {
    if (this.cli) {
      const login = this.login;
      if (!login?.loggedIn) return { account: null, requiresOpenaiAuth: true, reason: CLAUDE_LOGIN };
      const plan = login.subscriptionType ? `Claude ${login.subscriptionType.charAt(0).toUpperCase()}${login.subscriptionType.slice(1)}` : null;
      return { account: { email: login.email, type: plan || (login.apiProvider && login.apiProvider !== 'firstParty' ? login.apiProvider : 'API key') }, requiresOpenaiAuth: false };
    }
    const account = this.info.account, keyed = Boolean(account?.apiKeySource && !['none', 'oauth'].includes(account.apiKeySource)) || account?.tokenSource === 'ANTHROPIC_AUTH_TOKEN';
    const external = Boolean(account?.apiProvider && account.apiProvider !== 'firstParty');
    if (keyed || external) return { account: { email: account?.email, type: external ? account!.apiProvider : 'API key' }, requiresOpenaiAuth: false };
    return { account: null, requiresOpenaiAuth: true, reason: CLAUDE_KEY };
  }
  protected models() {
    const all: ModelInfo[] = this.cli && !this.info.models.length
      ? CLAUDE_CLI_MODELS.map(model => ({ value: model.model, displayName: model.displayName, description: '', supportedEffortLevels: model.efforts as ModelInfo['supportedEffortLevels'] }))
      : this.info.models.filter(model => model.value !== 'default');
    // The list's "default" row is a recommendation. Only a reported current
    // model can mark a default; don't assume Opus when a CLI omits that data.
    const preferred = all.find(model => model.value === this.info.model || model.resolvedModel === this.info.model);
    const models: ModelInfo[] = this.info.model && !preferred ? [...all, { value: this.info.model, displayName: this.info.model, description: '' }] : all;
    const data = models.map(model => ({
      model: model.value, displayName: model.displayName,
      isDefault: preferred ? model === preferred : model.value === this.info.model,
      supportedReasoningEfforts: (model.supportedEffortLevels || []).map(effort => ({ reasoningEffort: effort })),
      defaultReasoningEffort: this.defaults.get(model.value) || null,
    }));
    return { data };
  }
  // Rolling limit windows come with each turn's rate limit events.
  protected limits() {
    const windows = (['five_hour', 'seven_day'] as const).map(type => this.rateLimits.get(type)).filter((info): info is SDKRateLimitInfo => Boolean(info && typeof info.utilization === 'number'))
      .map(info => ({ usedPercent: info.utilization! <= 1 ? info.utilization! * 100 : info.utilization!, windowDurationMins: info.rateLimitType === 'five_hour' ? 300 : 10080, resetsAt: info.resetsAt ? (info.resetsAt > 1e12 ? Math.round(info.resetsAt / 1000) : info.resetsAt) : null }));
    if (!windows.length) throw new Error('Claude has not reported usage yet.');
    const rejected = [...this.rateLimits.values()].some(info => info.status === 'rejected');
    return { ordinaryUsageAllowed: !rejected, rateLimits: { planType: (this.login?.subscriptionType || this.info.account?.subscriptionType)?.replace(/^Claude\s+/i, '').toLowerCase() || null, primary: windows[0], secondary: windows[1] || null, credits: null, rateLimitReachedType: rejected ? 'rate_limit_reached' : null } };
  }
  async request(method: string, params: any = {}): Promise<any> {
    const result = await super.request(method, params);
    if (method === 'thread/start' && result?.thread?.id) {
      this.sessionUsage.set(result.thread.id, { models: {}, totalCostUsd: 0 });
    }
    return result;
  }
  respond(id: string | number, result: any) {
    const wait = this.approvals.get(String(id));
    if (!wait) throw new Error('This request has ended.');
    this.approvals.delete(String(id));
    if (wait.kind === 'question') {
      const answers = Object.fromEntries(wait.questions.map((question, index) => [question, String(result?.answers?.[index]?.answers?.[0] || '')]));
      wait.resolve({ behavior: 'allow', updatedInput: { ...wait.input, answers } });
    } else wait.resolve(result?.decision === 'accept' ? { behavior: 'allow', updatedInput: wait.input } : { behavior: 'deny', message: 'The user declined this action.', interrupt: result?.decision === 'cancel' });
  }
  reject(id: string | number, message: string) {
    const wait = this.approvals.get(String(id));
    if (wait) { this.approvals.delete(String(id)); wait.resolve({ behavior: 'deny', message }); }
  }
  protected run(turn: Turn, thread: Thread, text: string, effort: string | null, images: string[]) { void (this.cli ? this.print(turn, thread, text, effort, images) : this.execute(turn, thread, text, effort, images)); }
  // One `claude -p` process per turn, with only documented options. The
  // thread ID is the Claude session ID, so a later turn resumes it.
  private async print(turn: Turn, thread: Thread, text: string, effort: string | null, images: string[]) {
    let stopped = false, error = '', stderr = '', denied: string[] = [];
    let promptDirectory: string | undefined;
    const tools = new Map<string, Item>(), texts = new ClaudeText();
    try {
      const content: Record<string, unknown>[] = [{ type: 'text', text }];
      for (const file of images) {
        const inline = await readInlineImage(file);
        if (inline) content.push({ type: 'image', source: { type: 'base64', media_type: inline.mimeType, data: inline.data } });
      }
      // System instructions can be as long as the manuscript; argv cannot.
      let promptFile: string | undefined;
      if (thread.instructions) {
        promptDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-claude-prompt-'));
        promptFile = path.join(promptDirectory, 'instructions.txt');
        fs.writeFileSync(promptFile, thread.instructions, { mode: 0o600 });
      }
      const permissions = this.nativePermissions(thread);
      const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
        ...(thread.readOnly ? ['--tools', ''] : []),
        ...(allowed(thread).length ? ['--allowedTools', allowed(thread).join(',')] : []),
        ...(thread.mcp ? ['--mcp-config', JSON.stringify({ mcpServers: { papilot: { type: 'stdio', ...thread.mcp } } })] : []),
        '--permission-mode', permissions.permissionMode, ...(permissions.allowDangerouslySkipPermissions ? ['--dangerously-skip-permissions'] : []), '--permission-prompts', 'none', '--setting-sources', thread.readOnly ? '' : 'project',
        '--settings', JSON.stringify({ sandbox: permissions.sandbox }),
        // A question cannot be answered in -p; Claude asks in its reply instead.
        '--disallowedTools', 'AskUserQuestion', ...(promptFile ? ['--append-system-prompt-file', promptFile] : []),
        ...(thread.model ? ['--model', thread.model] : []), ...(effort ? ['--effort', effort] : []),
        ...(thread.ephemeral && !thread.started ? ['--no-session-persistence'] : []),
        ...(thread.started ? ['--resume', turn.threadId] : ['--session-id', turn.threadId])];
      const env = this.environment() || process.env;
      const child = this.launch(this.cli!, args, { cwd: thread.cwd, env });
      turn.stop = () => { stopped = true; child.kill('SIGINT'); setTimeout(() => child.kill('SIGKILL'), 5000).unref(); };
      child.stdin!.on('error', () => {});
      child.stdin!.end(JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n');
      child.stderr!.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-4000); });
      createInterface({ input: child.stdout! }).on('line', line => {
        let message: any;
        try { message = JSON.parse(line); } catch { return; }
        if (!thread.started && message.type === 'system' && message.subtype === 'init') { thread.started = true; this.threads.set(turn.threadId, { ...thread, started: true }); }
        if (message.type === 'result' && Array.isArray(message.permission_denials)) denied = message.permission_denials.map((denial: { tool_name?: string }) => denial.tool_name).filter(Boolean);
        this.translate(turn, thread, message as SDKMessage, tools, texts, value => { error = value; });
      });
      const code = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
      if (denied.length) this.item(turn, { id: `${turn.id}:denied`, type: 'toolCall', status: 'declined', text: `Claude could not use ${[...new Set(denied)].join(', ')}: with claude -p, Papilot cannot ask for approval, so tools requiring approval are declined; managed restrictions also still apply.` });
      if (stopped) this.finish(turn, 'interrupted');
      else if (error) this.finish(turn, 'failed', error);
      else if (code !== 0) this.finish(turn, 'failed', stderr.trim().split('\n').slice(-3).join(' ') || `claude exited with code ${code}.`);
      else this.finish(turn, 'completed');
    } catch (e) {
      this.finish(turn, stopped ? 'interrupted' : 'failed', stopped ? undefined : e instanceof Error ? e.message : String(e));
    } finally {
      if (promptDirectory) fs.rmSync(promptDirectory, { recursive: true, force: true });
    }
  }
  private async execute(turn: Turn, thread: Thread, text: string, effort: string | null, images: string[]) {
    const abort = new AbortController();
    turn.stop = () => abort.abort();
    const tools = new Map<string, Item>(), texts = new ClaudeText();
    let error = '';
    try {
      const query = await this.load();
      const options: Options = {
        cwd: thread.cwd, abortController: abort, includePartialMessages: true, ...(this.environment() ? { env: this.environment() } : {}),
        ...(thread.model ? { model: thread.model } : {}), ...(effort ? { effort: effort as Options['effort'] } : {}),
        // The thread ID is the Claude session ID, so a later turn resumes it.
        ...(thread.started ? { resume: turn.threadId } : { sessionId: turn.threadId }),
        ...(thread.ephemeral ? { persistSession: false } : {}),
        systemPrompt: { type: 'preset', preset: 'claude_code', append: thread.instructions },
        settingSources: thread.readOnly ? [] : ['project'], ...this.nativePermissions(thread), ...(thread.readOnly ? { tools: [] } : {}),
        ...(allowed(thread).length ? { allowedTools: allowed(thread) } : {}),
        ...(thread.mcp ? { mcpServers: { papilot: { type: 'stdio' as const, ...thread.mcp } } } : {}),
        canUseTool: (name, input, { signal, title, decisionReason }) => new Promise<PermissionResult>(resolve => {
          // Native permissionMode/allowedTools handle automatic approvals.
          // Calls still reaching this callback require a decision, including
          // explicit ask rules and managed approvals in bypassPermissions mode.
          const id = randomUUID(), question = name === 'AskUserQuestion' && Array.isArray(input.questions);
          const questions = question ? (input.questions as { question: string; header?: string; options?: { label: string; description?: string }[] }[]) : [];
          this.approvals.set(id, { resolve, input, kind: question ? 'question' : 'tool', questions: questions.map(q => q.question) });
          signal.addEventListener('abort', () => { if (this.approvals.delete(id)) { resolve({ behavior: 'deny', message: 'The turn was stopped.' }); this.notify('serverRequest/resolved', { threadId: turn.threadId, requestId: id }); } }, { once: true });
          const shown = toolItem(id, name, input);
          this.emit('request', question
            ? { id, method: 'item/tool/requestUserInput', params: { threadId: turn.threadId, turnId: turn.id, questions: questions.map((q, index) => ({ id: String(index), header: q.header, question: q.question, options: q.options })) } }
            : { id, method: shown.type === 'fileChange' ? 'item/fileChange/requestApproval' : 'item/commandExecution/requestApproval', params: { threadId: turn.threadId, turnId: turn.id, reason: title || decisionReason || `${this.name} wants to use ${name}.`, command: shown.type === 'commandExecution' ? shown.command : shown.type === 'fileChange' ? `Edit ${(shown.changes as { path: string }[])[0].path}` : shown.text, ...(shown.type === 'fileChange' ? { paths: (shown.changes as { path: string }[]).map(c => c.path) } : {}) } });
        }),
      };
      const prompt = images.length ? (async function* (): AsyncGenerator<SDKUserMessage> {
        const content: Array<Exclude<SDKUserMessage['message']['content'], string>[number]> = [{ type: 'text', text }];
        for (const file of images) {
          const inline = await readInlineImage(file);
          if (inline) content.push({ type: 'image', source: { type: 'base64', media_type: inline.mimeType, data: inline.data } });
        }
        yield { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: turn.threadId };
      })() : text;
      for await (const message of query({ prompt, options }) as AsyncIterable<SDKMessage>) {
        if (!thread.started && 'session_id' in message && message.session_id) { thread.started = true; this.threads.set(turn.threadId, { ...thread, started: true }); }
        this.translate(turn, thread, message, tools, texts, value => { error = value; });
      }
      this.finish(turn, abort.signal.aborted ? 'interrupted' : error ? 'failed' : 'completed', error ? this.explain(error) : undefined);
    } catch (e) {
      this.finish(turn, abort.signal.aborted ? 'interrupted' : 'failed', abort.signal.aborted ? undefined : this.explain(e instanceof Error ? e.message : String(e)));
    }
  }
  protected explain(error: string) { return explain(error); }
  private translate(turn: Turn, thread: Thread, message: SDKMessage, tools: Map<string, Item>, texts: ClaudeText, fail: (error: string) => void) {
    if (message.type === 'system' && message.subtype === 'init') {
      if (message.effort && thread.model) this.defaults.set(thread.model, message.effort);
    } else if (message.type === 'stream_event' && !message.parent_tool_use_id) {
      const event = message.event as { type: string; index?: number; message?: { id: string }; delta?: { type: string; text?: string } };
      if (event.type === 'message_start' && event.message) texts.current = event.message.id;
      if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta' && event.delta.text) {
        this.notify('item/agentMessage/delta', { threadId: turn.threadId, turnId: turn.id, itemId: texts.delta(event.index ?? 0, event.delta.text), delta: event.delta.text });
      }
    } else if (message.type === 'assistant' && !message.parent_tool_use_id) {
      message.message.content.forEach((block, index) => {
        if (block.type === 'text' && block.text.trim()) this.item(turn, { id: texts.complete(message.message.id, index, block.text, message.uuid), type: 'agentMessage', text: block.text });
        else if (block.type === 'tool_use') { const item = toolItem(block.id, block.name, block.input as Record<string, any>); tools.set(block.id, item); this.item(turn, item, false); }
      });
    } else if (message.type === 'user' && !message.parent_tool_use_id && Array.isArray(message.message.content)) {
      for (const block of message.message.content) {
        if (block.type !== 'tool_result' || !tools.has(block.tool_use_id)) continue;
        const item = tools.get(block.tool_use_id)!, output = typeof block.content === 'string' ? block.content : (block.content || []).map(part => part.type === 'text' ? part.text : '').join('\n');
        this.item(turn, { ...item, status: block.is_error ? 'failed' : 'completed', ...(item.type === 'commandExecution' ? { aggregatedOutput: output.slice(-40000) } : {}) });
      }
    } else if (message.type === 'rate_limit_event') {
      if (message.rate_limit_info.rateLimitType) this.rateLimits.set(message.rate_limit_info.rateLimitType, message.rate_limit_info);
      this.notify('account/rateLimits/updated', {});
    } else if (message.type === 'result') {
      this.reportResultUsage(turn, thread, message);
      if (message.subtype !== 'success') fail(message.errors?.join(' ') || `${this.name} stopped with an error.`);
      else if (message.is_error) fail(message.result || `${this.name} stopped with an error.`);
    }
  }
  private reportResultUsage(turn: Turn, thread: Thread, message: any) {
    const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0);
    const trustCost = this.name !== 'GLM';
    const previous = this.sessionUsage.get(turn.threadId);
    const modelEntries = message.modelUsage && typeof message.modelUsage === 'object' ? Object.entries(message.modelUsage as Record<string, any>) : [];
    if (modelEntries.length) {
      const snapshot: Record<string, { input: number; cached: number; cacheWrite: number; output: number; reasoning: number; costUsd: number | null }> = {};
      for (const [key, usage] of modelEntries) {
        if (!usage || typeof usage !== 'object') continue;
        const knownCost = trustCost && usage.costBasis !== 'unknown' && typeof usage.costUSD === 'number' && Number.isFinite(usage.costUSD) && usage.costUSD >= 0;
        snapshot[key] = {
          input: num(usage.inputTokens),
          cached: num(usage.cacheReadInputTokens),
          cacheWrite: num(usage.cacheCreationInputTokens),
          output: num(usage.outputTokens),
          reasoning: num(usage.thinkingTokens),
          costUsd: knownCost ? usage.costUSD : null,
        };
      }
      const totalCost = trustCost && Object.values(snapshot).some(entry => entry.costUsd !== null) && typeof message.total_cost_usd === 'number' && Number.isFinite(message.total_cost_usd) ? message.total_cost_usd : null;
      const mergedModels: Record<string, { input: number; cached: number; cacheWrite: number; output: number; reasoning: number; costUsd: number | null }> = { ...previous?.models };
      for (const [modelName, cur] of Object.entries(snapshot)) {
        const prev = previous?.models[modelName];
        mergedModels[modelName] = prev ? {
          input: Math.max(prev.input, cur.input),
          cached: Math.max(prev.cached, cur.cached),
          cacheWrite: Math.max(prev.cacheWrite, cur.cacheWrite),
          output: Math.max(prev.output, cur.output),
          reasoning: Math.max(prev.reasoning, cur.reasoning),
          costUsd: cur.costUsd !== null && prev.costUsd !== null ? Math.max(prev.costUsd, cur.costUsd) : cur.costUsd ?? prev.costUsd,
        } : cur;
      }
      const mergedCost = totalCost !== null && previous?.totalCostUsd !== null && previous?.totalCostUsd !== undefined
        ? Math.max(previous.totalCostUsd, totalCost)
        : totalCost ?? previous?.totalCostUsd ?? null;
      this.sessionUsage.set(turn.threadId, { models: mergedModels, totalCostUsd: mergedCost });
      if (previous) {
        for (const [modelName, cur] of Object.entries(snapshot)) {
          const prev = previous.models[modelName] || { input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0, costUsd: 0 };
          const input = Math.max(0, cur.input - prev.input);
          const cached = Math.max(0, cur.cached - prev.cached);
          const cacheWrite = Math.max(0, cur.cacheWrite - prev.cacheWrite);
          const output = Math.max(0, cur.output - prev.output);
          const reasoning = Math.max(0, cur.reasoning - prev.reasoning);
          const total = input + cached + cacheWrite + output;
          if (total <= 0) continue;
          const costUsd = cur.costUsd !== null ? Math.max(0, cur.costUsd - (prev.costUsd ?? 0)) : undefined;
          this.notify('turn/usage', {
            threadId: turn.threadId,
            turnId: turn.id,
            model: modelName,
            usage: { input, cached, cacheWrite, output, reasoning, total, ...(costUsd !== undefined ? { costUsd, costSource: 'reported' } : {}) },
          });
        }
        return;
      }
      // First resumed turn after a server restart: snapshot seeds future deltas,
      // while message.usage gives just this turn without re-counting older turns.
    }
    const turnUsage = message.usage;
    if (!turnUsage || typeof turnUsage !== 'object') return;
    const input = num(turnUsage.input_tokens ?? turnUsage.inputTokens);
    const cached = num(turnUsage.cache_read_input_tokens ?? turnUsage.cacheReadInputTokens);
    const cacheWrite = num(turnUsage.cache_creation_input_tokens ?? turnUsage.cacheCreationInputTokens);
    const output = num(turnUsage.output_tokens ?? turnUsage.outputTokens);
    const total = input + cached + cacheWrite + output;
    if (total <= 0) return;
    const resolvedModel = modelEntries.length === 1 ? modelEntries[0][0] : thread.model || modelEntries[0]?.[0] || null;
    let costUsd: number | undefined;
    if (trustCost && !modelEntries.length && typeof message.total_cost_usd === 'number' && Number.isFinite(message.total_cost_usd) && message.total_cost_usd >= 0) {
      if (previous) costUsd = Math.max(0, message.total_cost_usd - (previous.totalCostUsd ?? 0));
      this.sessionUsage.set(turn.threadId, { models: previous?.models || {}, totalCostUsd: message.total_cost_usd });
    }
    this.notify('turn/usage', {
      threadId: turn.threadId,
      turnId: turn.id,
      model: resolvedModel,
      usage: { input, cached, cacheWrite, output, total, ...(costUsd !== undefined ? { costUsd, costSource: 'reported' } : {}) },
    });
  }
}

// Anthropic answers 403 when a Claude subscription login is used through the
// Agent SDK; say so instead of the bare status.
function explain(error: string) {
  return /403[^\n]*Request not allowed/i.test(error)
    ? `Anthropic refused the request (${error.trim()}). A Claude subscription login cannot be used through the Claude Agent SDK; give Papilot an Anthropic API key (ANTHROPIC_API_KEY) to run Claude.`
    : error;
}

// GLM runs on Claude Code through Zhipu's Anthropic-compatible endpoint, the
// way Zhipu documents GLM Coding Plan for Claude Code. ZHIPU_API_KEY selects
// open.bigmodel.cn and ZAI_API_KEY the international api.z.ai. Claude Code
// gets the key as its auth token, and only for that endpoint: Anthropic keys
// and cloud-provider switches in Papilot's environment are not passed on.
export const GLM_MODELS = [
  { model: 'glm-5.3', displayName: 'GLM-5.3' }, { model: 'glm-5.3-flash', displayName: 'GLM-5.3 Flash' },
  { model: 'glm-5-turbo', displayName: 'GLM-5 Turbo' }, { model: 'glm-4.7', displayName: 'GLM-4.7' },
];
export function glmEndpoint(env: NodeJS.ProcessEnv = process.env) {
  if (env.ZHIPU_API_KEY) return { url: 'https://open.bigmodel.cn/api/anthropic', token: env.ZHIPU_API_KEY, account: 'Zhipu API key' };
  if (env.ZAI_API_KEY) return { url: 'https://api.z.ai/api/anthropic', token: env.ZAI_API_KEY, account: 'Z.ai API key' };
  return null;
}
const GLM_KEY = 'GLM needs a GLM Coding Plan or API key: start Papilot with ZHIPU_API_KEY (open.bigmodel.cn) or ZAI_API_KEY (api.z.ai) set.';
export class GlmAgent extends ClaudeAgent {
  protected name = 'GLM';
  permissionOptions(): TaskPermissionOption[] {
    return super.permissionOptions().filter(option => option.value !== 'auto');
  }
  constructor(load: () => Promise<typeof import('@anthropic-ai/claude-agent-sdk')['query']> = () => loadClaude(true), private env: NodeJS.ProcessEnv = process.env,
    platform: NodeJS.Platform = process.platform) { super(load, () => null, undefined, platform); }
  detect() { return Boolean(glmEndpoint(this.env)); }
  async refresh() { this.ready = Boolean(glmEndpoint(this.env)); }
  protected environment() {
    const endpoint = glmEndpoint(this.env);
    if (!endpoint) throw new Error(GLM_KEY);
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(this.env)) if (value !== undefined && !/^(ANTHROPIC_|CLAUDE_CODE_USE_|AWS_BEARER_TOKEN_BEDROCK$)/.test(key)) env[key] = value;
    return { ...env, PATH: agentPath(env), ANTHROPIC_BASE_URL: endpoint.url, ANTHROPIC_AUTH_TOKEN: endpoint.token,
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm-5.3', ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-5.3', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-4.7',
      API_TIMEOUT_MS: '3000000', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
  }
  protected account() {
    const endpoint = glmEndpoint(this.env);
    return endpoint && this.ready ? { account: { email: undefined, type: endpoint.account }, requiresOpenaiAuth: false } : { account: null, requiresOpenaiAuth: true, reason: GLM_KEY };
  }
  protected models() {
    return { data: GLM_MODELS.map((model, index) => ({ ...model, isDefault: index === 0, supportedReasoningEfforts: [], defaultReasoningEffort: null })) };
  }
  protected limits(): never { throw new Error('GLM does not report usage to Papilot.'); }
  protected explain(error: string) { return error; }
}

// Antigravity uses streamed JSON on stdin/stdout, one process per turn,
// resuming its conversation by ID. Headless agy cannot ask for permission, so
// it runs in accept-edits mode: it edits files inside the task worktree, and
// anything else that needs approval (shell commands, edits elsewhere) is
// declined by agy itself and reported in the conversation.
export class AntigravityAgent extends Adapter {
  permissionOptions(): TaskPermissionOption[] {
    return [
      { value: 'workspace', label: 'Accept edits', detail: 'Other requests denied' },
      { value: 'plan', label: 'Plan', detail: 'Plan first' },
      { value: 'full', label: 'Always proceed', detail: 'Approve all tools' },
    ];
  }
  private catalog: { model: string; displayName: string; efforts: string[]; ids: Record<string, string>; isDefault: boolean; defaultEffort: string | null }[] = [];
  private conversations: Record<string, string> = {};
  private modelsRead: Promise<void> | null = null;
  private quota: { at: number; result: ReturnType<typeof antigravityLimits> } | null = null;
  private quotaRead: Promise<ReturnType<typeof antigravityLimits>> | null = null;
  private quotaRevision = 0;
  constructor(private binary = process.env.PAPILOT_AGY_BIN || 'agy', private file = path.join(DATA, 'antigravity-conversations.json'),
    private launch: (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => ChildProcess = (command, args, options) => spawnCommand(command, args, { ...options, stdio: ['pipe', 'pipe', 'pipe'] }), private isolation?: 'read-only' | { files: string[] },
    private execute: (command: string, args: string[], options: { env: NodeJS.ProcessEnv; timeout: number }) => Promise<string> = execCommand) {
    super();
    try { this.conversations = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { /* None yet. */ }
  }
  detect() { return Boolean(findExecutable(this.binary)); }
  private async loadModels() {
    if (this.modelsRead) return this.modelsRead;
    this.modelsRead = (async () => {
      const executable = findExecutable(this.binary) || this.binary;
      const env = agyEnvironment();
      const models = await listAgyModels(args => this.execute(executable, args, { env, timeout: 60000 }));
      let preferred = '';
      try { preferred = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.gemini/antigravity-cli/settings.json'), 'utf8')).model || ''; } catch { /* No saved choice. */ }
      this.catalog = groupModels(models, preferred);
      this.ready = true;
    })();
    try { await this.modelsRead; }
    finally { this.modelsRead = null; }
  }
  async start() {
    if (this.ready) return;
    await this.loadModels();
  }
  async refresh() {
    this.quotaRevision++;
    this.quota = null;
    await this.loadModels();
  }
  protected account() { return { account: this.ready ? { type: 'Google account' } : null, requiresOpenaiAuth: false }; }
  protected async limits() {
    if (this.quotaRead) return this.quotaRead;
    if (this.quota && Date.now() - this.quota.at < 30_000) return this.quota.result;
    const revision = this.quotaRevision;
    this.quotaRead = (async () => {
      const stdout = await this.execute(findExecutable(this.binary) || this.binary, ['--print', '/usage', '--output-format', 'json'], { env: agyEnvironment(), timeout: 20_000 });
      const result = antigravityLimits(JSON.parse(stdout));
      if (revision === this.quotaRevision) this.quota = { at: Date.now(), result };
      return result;
    })();
    try { return await this.quotaRead; }
    catch (error) { this.quota = null; throw error; }
    finally {
      this.quotaRead = null;
      // A turn may finish during the query. Read again instead of caching
      // a snapshot taken before that turn consumed its quota.
      if (revision !== this.quotaRevision) this.notify('account/rateLimits/updated', {});
    }
  }
  protected finish(turn: Turn, status: Turn['status'], error?: string) {
    const active = turn.status === 'inProgress';
    super.finish(turn, status, error);
    if (active) {
      this.quotaRevision++;
      this.quota = null;
      this.notify('account/rateLimits/updated', {});
    }
  }
  protected models() {
    return { data: this.catalog.map(model => ({ model: model.model, displayName: model.displayName, isDefault: model.isDefault, supportedReasoningEfforts: model.efforts.map(effort => ({ reasoningEffort: effort })), defaultReasoningEffort: model.defaultEffort })) };
  }
  protected run(turn: Turn, thread: Thread, text: string, effort: string | null, images: string[], aiReview?: AiReviewTurn, attachments: string[] = []) {
    // Attachments and the preserved review PDF can live outside the worktree.
    // Grant access to individual files for this invocation only.
    const permissions = thread.readOnly ? 'plan' : aiReview || this.isolation ? 'workspace' : thread.permissions || 'workspace';
    const full = permissions === 'full';
    const settings: Record<string, unknown> = { toolPermission: full ? 'always-proceed' : 'request-review', allowNonWorkspaceAccess: full, enableTerminalSandbox: false };
    const allow: string[] = [];
    try {
      const files = images.map(file => {
        const resolved = fs.realpathSync(file);
        if (!fs.statSync(resolved).isFile() || /[()*\r\n]/.test(resolved)) throw new Error('Antigravity cannot safely grant access to this image path. Move the Papilot data folder to a path without parentheses or wildcards.');
        return resolved;
      });
      if (files.length) {
        for (const [index, file] of files.entries()) text = text.replaceAll(images[index], file);
        text += '\n\nOpen the attached images with your file/image tools: ' + files.map(file => JSON.stringify(file)).join(', ') + '. If your tools cannot view an image, tell the user rather than guessing what it contains.';
        allow.push(...files.map(file => `read_file(${file})`));
      }
      for (const file of attachments) {
        if (images.includes(file)) continue;
        try {
          const resolved = fs.realpathSync(file);
          if (fs.statSync(resolved).isFile() && !/[()*\r\n]/.test(resolved)) {
            if (resolved !== file) text = text.replaceAll(file, resolved);
            allow.push(`read_file(${resolved})`);
          }
        } catch { /* Missing attachment handled by prompt/tool error. */ }
      }
    } catch (error) { this.finish(turn, 'failed', error instanceof Error ? error.message : String(error)); return; }
    if (aiReview) {
      let file: string | undefined;
      if (aiReview.pdf) {
        try {
          const resolved = realPath(aiReview.pdf);
          if (fs.lstatSync(aiReview.pdf).isFile() && !/[()[\]{}*?\r\n]/.test(resolved)) file = resolved;
        } catch { /* The PDF is optional because the worktree has the line text. */ }
      }
      if (file) {
        allow.push(`read_file(${file})`);
        text += '\n\n' + reviewPdfInstruction(file);
      }
      text += '\n\nUse your file-reading tool for the supplied PDF text and line IDs. Antigravity declines shell commands that need approval during this review.';
    }
    if (this.isolation) {
      const isoAllow = typeof this.isolation === 'object' ? this.isolation.files.map(file => `write_file(${file})`) : [];
      settings.permissions = { allow: [...allow, ...isoAllow], ask: [], deny: [...(this.isolation === 'read-only' ? ['read_file(*)', 'write_file(*)'] : []), 'command(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'] };
    } else if (allow.length) settings.permissions = { allow };
    const conversation = this.conversations[turn.threadId], entry = this.catalog.find(model => model.model === thread.model);
    const model = entry ? entry.ids[effort || entry.defaultEffort || ''] || Object.values(entry.ids)[0] : thread.model;
    // agy has no separate system prompt: the first turn carries Papilot's instructions.
    const prompt = conversation ? text : `${thread.instructions}\n\n---\n\n${text}`;
    const child = this.launch(findExecutable(this.binary) || this.binary, ['--input-format', 'stream-json', '--output-format', 'stream-json', '--mode', permissions === 'plan' ? 'plan' : 'accept-edits', '--settings', JSON.stringify(settings), ...(model ? ['--model', model] : []), ...(conversation ? ['--conversation', conversation] : [])], { cwd: thread.cwd, env: agyEnvironment() });
    let stopped = false, result: { status?: string; error?: string; denied_actions?: { display_name?: string; action?: string }[] } | null = null, stderr = '';
    turn.stop = () => { stopped = true; child.kill('SIGINT'); setTimeout(() => child.kill('SIGKILL'), 5000).unref(); };
    const texts = new Map<number, string>();
    // Step indices of the latest step, failed model request and finished reply.
    let lastStep = -1, lastError = -1, lastReply = -1;
    let lastTool: { index: number; name: string; item: Item } | undefined;
    createInterface({ input: child.stdout! }).on('line', line => {
      let event: any;
      try { event = JSON.parse(line); } catch { if (line.trim()) stderr = (stderr + '\n' + line).slice(-4000); return; }
      if (event.event === 'init' && event.conversation_id && !conversation && !thread.ephemeral) { this.conversations[turn.threadId] = event.conversation_id; this.save(); }
      const step = event.step_update;
      if (Number.isInteger(step?.step_index)) {
        lastStep = Math.max(lastStep, step.step_index);
        if (step.step_type === 'error_message') lastError = Math.max(lastError, step.step_index);
      }
      if (step?.step_type === 'agent_response') {
        const id = `${turn.id}:${step.step_index}`;
        if (step.text_delta) { texts.set(step.step_index, (texts.get(step.step_index) || '') + step.text_delta); this.notify('item/agentMessage/delta', { threadId: turn.threadId, turnId: turn.id, itemId: id, delta: step.text_delta }); }
        if (step.state === 'DONE' && texts.get(step.step_index)?.trim()) { this.item(turn, { id, type: 'agentMessage', text: texts.get(step.step_index)!.trim() }); lastReply = Math.max(lastReply, step.step_index); }
      } else if (step?.step_type === 'tool' && step.tool_name) {
        const item = toolItem(`${turn.id}:${step.step_index}`, step.tool_name, step.tool_info?.parameters || {});
        if (Number.isInteger(step.step_index) && step.step_index >= (lastTool?.index ?? -1)) lastTool = { index: step.step_index, name: step.tool_name, item };
        if (step.state === 'ACTIVE') this.item(turn, item, false);
        else this.item(turn, { ...item, status: step.state === 'ERROR' ? 'failed' : 'completed', ...(item.type === 'commandExecution' && step.tool_info?.error?.message ? { aggregatedOutput: step.tool_info.error.message } : {}) });
      }
      if (event.event === 'result') {
        result = event.result;
        const usage = event.result?.usage || event.usage;
        if (usage && typeof usage === 'object') {
          this.notify('turn/usage', { threadId: turn.threadId, turnId: turn.id, model: model || thread.model, usage });
        }
      }
    });
    child.stderr?.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-4000); });
    child.on('error', error => this.finish(turn, 'failed', error.message));
    child.stdin!.on('error', error => { child.kill(); this.finish(turn, 'failed', error.message); });
    child.on('close', () => {
      if (stopped) return this.finish(turn, 'interrupted');
      const actions = result?.denied_actions || [];
      const denied = actions.map(action => action.display_name || action.action || 'an operation');
      if (denied.length) this.item(turn, { id: `${turn.id}:denied`, type: 'toolCall', status: 'declined', text: `Antigravity could not run ${[...new Set(denied)].join(', ')}: the operation needs permission, and its headless CLI cannot ask for approval.` });
      // A soft-denied tool can be streamed as DONE and end with SUCCESS and
      // an empty response. Only a finished final reply shows the agent went on
      // to complete its turn after a denial; progress text is not that reply.
      // The timeline keeps the denied operation and its target; the error is a
      // fixed sentence so the app can translate it. Only editing tasks using
      // narrower permissions can switch to Always proceed.
      if (result?.status === 'SUCCESS' && denied.length && !(lastReply >= 0 && lastReply === lastStep)) {
        const tool = lastTool;
        if (tool?.index === lastStep && actions.some(action => action.action === tool.name)) this.item(turn, { ...tool.item, status: 'declined' });
        return this.finish(turn, 'failed', aiReview || thread.readOnly || full ? 'Antigravity stopped because an operation needed permission.' : 'Antigravity stopped because an operation needed permission. Ask it to continue without that operation, or select Always proceed (approves all tools) and ask it to continue.');
      }
      // agy retries a failed model request itself and records each failed
      // attempt as an error step. It still reports the turn as an error when a
      // retry succeeded and the agent went on to finish. Resuming a conversation
      // can return an earlier turn's API error too, without streaming its old
      // error step. In either case require a finished reply as the final step;
      // a new error, unfinished work, or an unrelated result-only failure stays
      // failed. Do not resend the prompt: its edits have already happened.
      // Exhausted capacity retries use a friendly message instead of the
      // "API error (attempt N)" prefix (agy 1.5.12). That historical 503 can
      // survive a model switch and successful replies in the same conversation.
      const historicalApiError = conversation && lastError < 0 && /^(?:API error \(attempt \d+\):|(?:Our servers are experiencing high traffic right now, please try again in a minute\. \()?UNAVAILABLE \(code 503\):)/.test(result?.error || '');
      const recovered = result?.status === 'ERROR' && (lastError >= 0 || historicalApiError) && lastReply > lastError && lastReply === lastStep;
      if (result?.status === 'SUCCESS' || recovered) this.finish(turn, 'completed');
      else this.finish(turn, 'failed', result?.error || stderr.trim().split('\n').filter(line => !line.startsWith('{')).slice(-3).join(' ') || 'Antigravity stopped without a result.');
    });
    // One NDJSON user message followed by EOF runs one turn without argv limits.
    child.stdin!.end(JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n');
  }
  private save() {
    if (this.isolation) return;
    try { fs.mkdirSync(path.dirname(this.file), { recursive: true }); fs.writeFileSync(this.file, JSON.stringify(this.conversations)); } catch { /* A later turn starts a new conversation. */ }
  }
}

// `agy models` lists effort variants as separate models ("Gemini 4 Argon (High)");
// group them so effort is chosen like other agents' reasoning effort.
export function groupModels(models: AgyModel[], preferred = '') {
  const order = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  const groups = new Map<string, { model: string; displayName: string; efforts: string[]; ids: Record<string, string>; isDefault: boolean; defaultEffort: string | null }>();
  for (const { id, label: name } of models) {
    const variant = /^(.*) \((Minimal|Low|Medium|High|XHigh|Max)\)$/.exec(name), level = variant?.[2].toLowerCase();
    const base = variant && id.endsWith('-' + level) ? id.slice(0, -level!.length - 1) : id;
    const group = groups.get(base) || { model: base, displayName: variant && id !== base ? variant[1] : name, efforts: [], ids: {}, isDefault: false, defaultEffort: null };
    if (variant && id !== base) { group.efforts.push(level!); group.ids[level!] = id; } else group.ids[''] = id;
    if (name === preferred || id === preferred || base === preferred) {
      group.isDefault = true;
      if (variant && id !== base && (name === preferred || id === preferred)) group.defaultEffort = level!;
    }
    groups.set(base, group);
  }
  for (const group of groups.values()) {
    group.efforts.sort((a, b) => order.indexOf(a) - order.indexOf(b));
    group.defaultEffort ||= group.efforts.includes('medium') ? 'medium' : group.efforts[0] || null;
  }
  return [...groups.values()];
}
