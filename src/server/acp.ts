import { agentPath, findExecutableAsync, killTree, spawnCommand } from '../../bin/agent-paths.mjs';
import { execFile, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AgentId, TaskPermissionOption, TaskPermissions } from '../shared.ts';
import { Adapter, findExecutable, type Item, type Thread, type Turn } from './agents.ts';
import { readInlineImage } from './attachments.ts';
import { ROOT, VERSION } from './paths.ts';

interface Choice { value: string; name: string; source?: string }
interface ChoiceGroup { group?: string; name?: string; options: Choice[] }
interface ConfigOption { id: string; category?: string; currentValue: string; options: (Choice | ChoiceGroup)[] }
interface Session { sessionId: string; configOptions?: ConfigOption[]; modes?: { availableModes: { id: string }[] }; models?: { currentModelId: string; availableModels: { modelId: string; name: string }[] } }
interface LiveTurn { turn: Turn; cwd: string; text: string; message: string; tools: Map<string, any>; received: boolean; stopped: boolean }
// Some agents report every tool as kind "other" (DeepSeek Harness), so shell
// commands and file edits are also recognized by the tool's name.
const SHELL_TOOLS = new Set(['bash', 'shell', 'run_shell_command', 'execute_command', 'terminal']);
const EDIT_TOOLS = new Set(['write', 'edit', 'multiedit', 'strreplacefile', 'writefile', 'write_file', 'edit_file', 'replace', 'apply_patch']);
function toolKind(tool: any): string {
  if (tool.kind && tool.kind !== 'other') return tool.kind;
  const names = [tool.name, tool.title].filter(Boolean).map((name: string) => String(name).toLowerCase());
  if (names.some(name => SHELL_TOOLS.has(name)) && tool.rawInput?.command) return 'execute';
  if (names.some(name => EDIT_TOOLS.has(name))) return 'edit';
  return tool.kind || 'other';
}
const choices = (option?: ConfigOption): Choice[] => (option?.options || []).flatMap(value => {
  if (!('options' in value)) return [value];
  const source = typeof value.name === 'string' && value.name.trim() ? value.name.trim() : undefined;
  return source ? value.options.map(choice => ({ ...choice, source })) : value.options;
});
const sessionModel = (session: Session) => session.configOptions?.find(option => option.category === 'model' || option.id === 'model')?.currentValue || session.models?.currentModelId || null;

async function liveProcessGroup(pid: number): Promise<boolean> {
  try { process.kill(-pid, 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; return true; }
  // Linux can retain orphan zombies until PID 1 reaps them. They cannot hold
  // files or execute tools, so only live members keep the worktree occupied.
  const states = await new Promise<string>((resolve, reject) => {
    execFile('ps', ['-eo', 'pgid=,stat='], { timeout: 1000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => error ? reject(error) : resolve(stdout));
  });
  return states.split('\n').some(line => {
    const [group, state] = line.trim().split(/\s+/);
    return Number(group) === pid && !state?.startsWith('Z');
  });
}

// The default mode is pinned instead of inheriting the user's global choice.
// Additional permissions are offered only when advertised by the ACP session.
export interface AcpProfile {
  id: AgentId; name: string; bin: string; binEnv: string; args: string[]; modes: string[]; setup: string;
  /** False when the native ACP modes cannot enforce a read-only task. */
  readOnly?: false;
  env?: () => NodeJS.ProcessEnv;
  config?: Record<string, string>;
  authMethods?: string[];
  sessionMeta?: Record<string, unknown>;
  modelEfforts?: boolean;
  // false skips probing every model's efforts at start (a one-off worker needs only its own
  // model); model and effort changes are still confirmed before prompting.
  discoverEfforts?: boolean;
  permissionModes?: Record<string, { value?: string; label: string; detail: string }>;
}
const permissionModes = {
  default: { label: 'Default', detail: 'Ask before tools' },
  'auto-edit': { label: 'Auto edit', detail: 'Approve edits' },
  plan: { label: 'Plan', detail: 'Read-only planning' },
  auto: { label: 'Auto', detail: 'Approve safe operations' },
  yolo: { label: 'YOLO', detail: 'Approve all tools' },
};

function deepseekLaunch(binary: string, args: string[], env: NodeJS.ProcessEnv) {
  const executable = findExecutable(binary, env) || binary;
  let resolved = executable;
  try { resolved = fs.realpathSync(executable); } catch { /* Let spawn report a missing CLI. */ }

  // The desktop CLI is a small shell shim inside the Harness app. Invoke its
  // bundled Electron runtime as Node so the ACP adapter can be loaded before
  // the Harness CLI. Resolving from the selected dsh executable keeps custom
  // PAPILOT_DSH_BIN installs working without an application-specific path.
  const resources = path.resolve(path.dirname(resolved), '../../..');
  const electron = path.resolve(resources, '../MacOS/DeepSeek Harness');
  const cli = path.join(resources, 'app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js');
  const asar = path.join(resources, 'app.asar');
  const adapter = path.join(ROOT, 'bin/dsh-permissions.mjs');
  if (fs.existsSync(electron) && fs.existsSync(asar)) {
    return { command: electron, args: ['--expose-internals', '--import', adapter, cli, ...args], env: { ...env, ELECTRON_RUN_AS_NODE: '1' } };
  }

  // Standalone Node based installations inherit NODE_OPTIONS through their
  // launcher. Keep any options configured by the user.
  const loader = pathToFileURL(adapter).href;
  const nodeOptions = [env.NODE_OPTIONS, `--import=${loader}`].filter(Boolean).join(' ');
  return { command: executable, args, env: { ...env, NODE_OPTIONS: nodeOptions } };
}
export const ACP_PROFILES = {
  // Grok owns authentication and tools. A dedicated process and explicit
  // session metadata keep new and restored sessions out of yolo/auto mode.
  grok: { id: 'grok', name: 'Grok', bin: 'grok', binEnv: 'PAPILOT_GROK_BIN', args: ['--no-auto-update', 'agent', '--no-leader', 'stdio'],
    modes: [], authMethods: ['xai.api_key', 'cached_token'], sessionMeta: { yoloMode: false, autoMode: false },
    setup: 'Install Grok Build CLI from https://x.ai/cli and run grok login on this host, or configure XAI_API_KEY, then select Reconnect. Set PAPILOT_GROK_BIN if grok is not on PATH.' },
  // Copilot's agent mode and permission mode are separate: leaving autopilot
  // does not disable allow-all. Pin both, including when resuming a session.
  copilot: { id: 'copilot', name: 'Copilot', bin: 'copilot', binEnv: 'PAPILOT_COPILOT_BIN', args: ['--acp', '--stdio', '--no-auto-update'],
    modes: ['https://agentclientprotocol.com/protocol/session-modes#agent'], config: { allow_all: 'off' },
    setup: 'Install GitHub Copilot CLI (npm install -g @github/copilot) and run copilot login on this host, then select Reconnect. Set PAPILOT_COPILOT_BIN if copilot is not on PATH.',
    env: () => ({ ...process.env, COPILOT_ALLOW_ALL: 'false', COPILOT_ASSISTED_APPROVAL: 'false' }) },
  kimi: { id: 'kimi', name: 'Kimi', bin: 'kimi', binEnv: 'PAPILOT_KIMI_BIN', args: ['acp'], modes: ['default'], permissionModes,
    setup: 'Install Kimi Code CLI and run kimi login on this host, then select Reconnect. Set PAPILOT_KIMI_BIN if kimi is not on PATH.' },
  qwen: { id: 'qwen', name: 'Qwen', bin: 'qwen', binEnv: 'PAPILOT_QWEN_BIN', args: ['--acp'], modes: ['auto-edit', 'default'], permissionModes,
    setup: 'Install Qwen Code and sign in by running qwen once on this host, then select Reconnect. Set PAPILOT_QWEN_BIN if qwen is not on PATH.' },
  qoder: { id: 'qoder', name: 'Qoder', bin: 'qoder', binEnv: 'PAPILOT_QODER_BIN', args: ['--acp', '--permission-mode', 'default'], modes: ['default'], readOnly: false,
    permissionModes: {
      default: permissionModes.default,
      acceptEdits: { label: 'Accept edits', detail: 'Approve edits' },
      yolo: permissionModes.yolo,
    },
    setup: 'Install Qoder CLI from https://qoder.com/cli and run qoder login on this host, then select Reconnect. Set PAPILOT_QODER_BIN to the CLI executable if needed; the Qoder desktop launcher is not an agent CLI.' },
  codebuddy: { id: 'codebuddy', name: 'CodeBuddy', bin: 'codebuddy', binEnv: 'PAPILOT_CODEBUDDY_BIN', args: ['--acp', '--permission-mode', 'default'], modes: ['default'], readOnly: false,
    permissionModes: {
      default: permissionModes.default,
      acceptEdits: { label: 'Accept edits', detail: 'Approve edits' },
      plan: { label: 'Plan', detail: 'Plan before editing' },
      bypassPermissions: { value: 'full', label: 'Bypass permissions', detail: 'Skip approval prompts; native rules still apply' },
    },
    env: () => ({ ...process.env, CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS: '1' }),
    setup: 'Install CodeBuddy Code (npm install -g @tencent-ai/codebuddy-code) and sign in by running codebuddy on this host, then select Reconnect. Set PAPILOT_CODEBUDDY_BIN if the CLI is not on PATH.' },
  // Hermes 0.23 advertises native approval modes (Default / Accept Edits /
  // Don't Ask) and also mirrors them as an edit_approval_policy config option.
  // Papilot maps the modes; no read-only option exists, so restricted tasks are rejected.
  hermes: { id: 'hermes', name: 'Hermes', bin: 'hermes', binEnv: 'PAPILOT_HERMES_BIN', args: ['acp'], modes: ['default', 'accept_edits', 'dont_ask'], readOnly: false,
    permissionModes: {
      default: permissionModes.default,
      accept_edits: { label: 'Accept edits', detail: 'Approve edits' },
      // Native Don't Ask only auto-allows non-sensitive file edits and command
      // approvals stay independent, so it is not Papilot's full access: keeping
      // its own value leaves new tasks on Default (workspace), like the other
      // agents. Full access stays for genuine bypass modes (Qoder YOLO,
      // CodeBuddy bypassPermissions, DSH danger-full-access).
      dont_ask: { label: "Don't ask", detail: 'Auto-allow file edits; command approvals still apply' },
    },
    setup: 'Install Hermes Agent from https://github.com/NousResearch/hermes-agent and configure its model provider with hermes setup on this host, then select Reconnect. Set PAPILOT_HERMES_BIN if hermes is not on PATH.' },
  // Papilot adds a per-session permission config option to DSH's ACP adapter.
  // Read-only remains available for restricted task sessions, while the picker
  // offers sandboxed editing and full access.
  deepseek: { id: 'deepseek', name: 'DeepSeek', bin: 'dsh', binEnv: 'PAPILOT_DSH_BIN', args: ['acp'], modes: ['workspace-write'],
    permissionModes: {
      'read-only': { label: 'Read only', detail: 'Read files; writing requires approval.' },
      'workspace-write': { label: 'Sandboxed edits', detail: 'Sandboxed; exceptions need approval' },
      'danger-full-access': { value: 'full', label: 'Bypass permissions', detail: 'Bypass sandbox and approvals' },
    },
    setup: 'Install DeepSeek Harness, sign in with dsh web, then select Reconnect. Set PAPILOT_DSH_BIN if dsh is not on PATH. Papilot requires a compatible Harness ACP adapter.',
    env: () => ({ ...process.env, DSH_PERMISSION_MODE: 'workspace-write' }) },
  // OpenCode runs tools without asking by default. Its highest-precedence
  // config layer makes it ask before shell commands and anything outside the
  // task worktree, while edits in the worktree go ahead for review.
  opencode: { id: 'opencode', name: 'OpenCode', bin: 'opencode', binEnv: 'PAPILOT_OPENCODE_BIN', args: ['acp'], modes: ['papilot-default'], modelEfforts: true,
    permissionModes: {
      'papilot-supervised': { value: 'supervised', label: 'Supervised', detail: 'Ask before commands and file changes.' },
      'papilot-default': { label: 'Default', detail: 'Ask before commands' },
      'papilot-full': { value: 'full', label: 'Allow all', detail: 'Approve all tools' },
    },
    setup: 'Install OpenCode and connect a provider with opencode auth login, then select Reconnect. Set PAPILOT_OPENCODE_BIN if opencode is not on PATH.',
    env: () => ({ ...process.env, OPENCODE_CONFIG_CONTENT: opencodeConfig(process.env.OPENCODE_CONFIG_CONTENT) }) },
} satisfies Record<string, AcpProfile>;
export function opencodeConfig(own?: string) {
  let config: Record<string, unknown> = {};
  try { const parsed = own ? JSON.parse(own) : {}; if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) config = parsed; } catch { /* Replaced below. */ }
  const permission = config.permission && typeof config.permission === 'object' ? config.permission : {};
  const agent = config.agent && typeof config.agent === 'object' ? config.agent : {};
  // v2 accepts these legacy fields, but a same-named native agent takes priority.
  // Own just our three entries; preserve all other provider and agent settings.
  if (config.agents && typeof config.agents === 'object' && !Array.isArray(config.agents)) {
    config.agents = Object.fromEntries(Object.entries(config.agents).filter(([id]) => !['papilot-supervised', 'papilot-default', 'papilot-full'].includes(id)));
  }
  const supervised = { bash: 'ask', shell: 'ask', edit: 'ask', external_directory: 'ask' };
  const restricted = { bash: 'ask', shell: 'ask', edit: 'allow', external_directory: 'ask' };
  return JSON.stringify({ ...config, permission: { ...permission, ...restricted }, agent: { ...agent,
    'papilot-supervised': { mode: 'primary', disable: false, permission: supervised },
    'papilot-default': { mode: 'primary', disable: false, permission: restricted },
    'papilot-full': { mode: 'primary', disable: false, permission: 'allow' },
  } });
}

// ACP sessions are the thread IDs persisted by Papilot. The agent owns
// credentials and conversation storage; the adapter only translates JSON-RPC
// over stdio.
export class AcpAgent extends Adapter {
  get supportsReadOnlyTasks() { return this.profile.readOnly !== false; }
  private child: ChildProcess | null = null;
  private closing: Promise<void> = Promise.resolve();
  private generation = 0;
  private starting: Promise<void> | null = null;
  private sequence = 0;
  private pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer?: NodeJS.Timeout }>();
  private approvals = new Map<string, { rpcId: string | number; turn: Turn; options: { optionId: string; kind: string; name?: string }[]; question: boolean }>();
  private live = new Map<string, LiveTurn>();
  private sessions = new Map<string, Session>();
  private capabilities: any = {};
  private catalog: any[] = [];
  private defaultModel: string | null = null;
  private availablePermissions: TaskPermissionOption[] = [];
  permissionOptions() { return this.availablePermissions; }
  private readonly name: string;
  private readonly binary: string;
  constructor(private profile: AcpProfile, binary?: string, private launch: typeof spawnCommand = spawnCommand, private launchCwd?: string) {
    super();
    this.name = profile.name;
    this.binary = binary || process.env[profile.binEnv] || profile.bin;
  }
  // Async so DeepSeek's Windows registry lookup never blocks the event loop
  // (and every other agent connecting beside it) on a PowerShell spawn.
  async detect() { return Boolean(await findExecutableAsync(this.binary)); }

  start(): Promise<void> {
    if (this.ready) return Promise.resolve();
    if (this.starting) return this.starting;
    this.starting = this.connect().finally(() => { this.starting = null; });
    return this.starting;
  }
  private async connect() {
    const generation = this.generation;
    await this.closing;
    if (generation !== this.generation) throw new Error(`${this.name} disconnected.`);
    const cwd = this.launchCwd || fs.mkdtempSync(path.join(os.tmpdir(), `papilot-${this.profile.id}-`));
    let removed = Boolean(this.launchCwd);
    const removeProbe = async () => {
      if (removed) return;
      // Some agents acknowledge session deletion before their watchers finish
      // retiring. Windows keeps those directory handles locked briefly.
      await fs.promises.rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      removed = true;
    };
    try {
      // The probe folder is removed below, so the agent itself runs from the home folder.
      const env = this.profile.env?.() || process.env;
      const launchEnv = { ...env, PATH: agentPath(env) };
      const invocation = this.profile.id === 'deepseek'
        ? deepseekLaunch(this.binary, this.profile.args, launchEnv)
        : { command: findExecutable(this.binary) || this.binary, args: this.profile.args, env: launchEnv };
      const child = this.launch(invocation.command, invocation.args, { cwd: this.launchCwd || os.homedir(), env: invocation.env, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
      this.child = child;
      const failed = (error: Error, closed = false) => { if (this.child === child) this.disconnect(error, true, closed); };
      createInterface({ input: child.stdout! }).on('line', line => {
        let message: any;
        try { message = JSON.parse(line); } catch { return; }
        if (this.child === child) this.receive(message);
      });
      child.stderr?.resume();
      child.stdin?.on('error', failed);
      child.once('error', failed);
      child.once('close', (code, signal) => failed(new Error(`${this.name} exited (${signal || code}). ${this.profile.setup}`), true));
      // The first start of some agents installs their plugins, so allow it a minute.
      const init = await this.rpc('initialize', { protocolVersion: 1, clientInfo: { name: 'papilot', version: VERSION }, clientCapabilities: {} }, 60000);
      if (init.protocolVersion !== 1) throw new Error(`${this.name} returned an unsupported ACP version. Update it.`);
      this.capabilities = init.agentCapabilities || {};
      if (this.profile.authMethods) {
        const methodId = this.profile.authMethods.find(id => init.authMethods?.some((method: { id: string }) => method.id === id));
        if (!methodId) throw new Error(`${this.name} has no saved login or configured API credentials.`);
        await this.rpc('authenticate', { methodId, _meta: { headless: true } }, 60000);
      }
      // No generation: a disposable session checks configuration and exposes models.
      const probe: Session = await this.rpc('session/new', { cwd, mcpServers: [], ...(this.profile.sessionMeta ? { _meta: this.profile.sessionMeta } : {}) }, 60000);
      this.catalog = [];
      if (this.profile.modes.length) this.mode(probe);
      this.config(probe);
      this.availablePermissions = this.permissions(probe)
        .filter(option => this.profile.id !== 'deepseek' || option.value !== 'read-only')
        .map(({ native: _, ...option }) => option);
      this.readModels(probe, true);
      if (this.profile.modelEfforts && this.profile.discoverEfforts !== false) await this.learnEfforts(probe);
      const sessionCapabilities = this.capabilities.sessionCapabilities || {};
      if (sessionCapabilities.delete) await this.rpc('session/delete', { sessionId: probe.sessionId });
      else if (sessionCapabilities.close) await this.rpc('session/close', { sessionId: probe.sessionId });
      await removeProbe();
      if (generation !== this.generation) throw new Error(`${this.name} disconnected.`);
      this.ready = true;
    } catch (error) {
      try {
        await this.shutdown();
        await removeProbe();
      } catch (cleanupError) {
        error = new Error(`${error instanceof Error ? error.message : String(error)}; cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`);
      }
      throw new Error(`${this.name} is unavailable: ${error instanceof Error ? error.message.replace(/\.$/, '') : String(error)}. ${this.profile.setup}`);
    }
  }
  protected account() { return { account: this.ready ? { type: `Local ${this.name} configuration` } : null, requiresOpenaiAuth: !this.ready }; }
  protected models() { return { data: this.catalog }; }

  async closeThread(threadId: string) {
    if ([...this.live.values()].some(entry => entry.turn.threadId === threadId)) return;
    const had = this.sessions.delete(threadId);
    if (had && this.ready && this.child) {
      const caps = this.capabilities.sessionCapabilities || {};
      const cleanup = caps.delete ? this.rpc('session/delete', { sessionId: threadId })
        : caps.close ? this.rpc('session/close', { sessionId: threadId }) : null;
      if (cleanup) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          cleanup.catch(() => {}),
          new Promise<void>(resolve => { timer = setTimeout(resolve, 3000); timer.unref(); }),
        ]).finally(() => clearTimeout(timer));
      }
    }
    await super.closeThread(threadId);
  }
  // A replacement process resumes native history, but a locally known session
  // may never have received its first prompt or Papilot's initial instructions.
  inheritThread(threadId: string, previous: AcpAgent) {
    const thread = previous.threads.get(threadId);
    if (thread) this.threads.set(threadId, { ...thread });
  }

  async request(method: string, params: any = {}): Promise<any> {
    if (method === 'thread/start' || method === 'thread/resume') {
      const resumed = method === 'thread/resume';
      const readOnly = params.sandbox === 'read-only';
      if (readOnly && this.profile.readOnly === false) throw new Error('The selected agent does not support read-only tasks through ACP. Select another agent.');
      const permissions = readOnly ? (this.profile.id === 'deepseek' ? 'read-only' : 'workspace') : params.taskPermissions || 'workspace';
      // Local model metadata is authoritative only for a still-cached session.
      // After reconnecting, the CLI may restore a different model from disk.
      const retained = resumed ? this.threads.get(String(params.threadId)) : undefined;
      const known = resumed && this.sessions.has(String(params.threadId)) ? retained : undefined;
      const session = await this.session(resumed ? String(params.threadId) : null, params.cwd, params.model, permissions, readOnly ? undefined : params.mcp);
      const model = params.model || known?.model || sessionModel(session) || null;
      this.threads.set(session.sessionId, { cwd: params.cwd, instructions: params.developerInstructions || '', model, started: retained?.started ?? resumed, permissions, readOnly, ...(params.mcp && !readOnly ? { mcp: params.mcp } : {}) });
      return { thread: { id: session.sessionId }, model };
    }
    return super.request(method, params);
  }
  private async session(id: string | null, cwd: string, model?: string | null, permissions: TaskPermissions = 'workspace', mcp?: { command: string; args: string[] }): Promise<Session> {
    let session = id ? this.sessions.get(id) : undefined;
    if (!session) {
      if (id && !this.capabilities.loadSession && !this.capabilities.sessionCapabilities?.resume) throw new Error(`This ${this.name} version cannot resume sessions. Update it.`);
      const result = await this.rpc(id ? this.capabilities.sessionCapabilities?.resume ? 'session/resume' : 'session/load' : 'session/new', { ...(id ? { sessionId: id } : {}), cwd, mcpServers: mcp ? [{ name: 'papilot', command: mcp.command, args: mcp.args, env: [] }] : [], ...(this.profile.sessionMeta ? { _meta: this.profile.sessionMeta } : {}) });
      session = { ...result, sessionId: id || result.sessionId };
      if (!session!.sessionId) throw new Error(`${this.name} did not return a session ID.`);
      this.sessions.set(session!.sessionId, session!);
    }
    if (model) {
      const option = session!.configOptions?.find(option => option.category === 'model' || option.id === 'model');
      if (option) {
        await this.chooseModel(session!, option, model);
      } else {
        await this.rpc('session/set_model', { sessionId: session!.sessionId, modelId: model });
        if (session!.models) session!.models.currentModelId = model;
      }
    }
    await this.applyPermissions(session!, permissions);
    this.readModels(session!);
    return session!;
  }
  // OpenCode reports efforts only for the current model. Visit the catalog in
  // the disposable probe before publishing it; no prompt or inference is sent.
  private async learnEfforts(probe: Session) {
    const option = probe.configOptions?.find(option => option.category === 'model' || option.id === 'model');
    const deadline = Date.now() + 10000;
    for (const choice of choices(option)) {
      if (Date.now() >= deadline) break;
      if (choice.value === sessionModel(probe)) continue;
      try {
        await this.chooseModel(probe, option!, choice.value, deadline);
        this.readModels(probe);
      } catch (error) {
        if (!this.child) throw error;
        // A broken model must not hide the rest of the catalog. Unconfirmed
        // choices keep their empty efforts; the total discovery time is bounded.
      }
    }
  }
  private async chooseModel(session: Session, option: ConfigOption, value: string, deadline?: number) {
    // OpenCode can acknowledge a change with the previous model's options.
    // Never apply an effort or prompt against such an unconfirmed selection.
    for (let attempt = 0; attempt < 3; attempt++) {
      const remaining = deadline === undefined ? 20000 : Math.min(2000, deadline - Date.now());
      if (remaining <= 0) break;
      const result = await this.rpc('session/set_config_option', { sessionId: session.sessionId, configId: option.id, value }, remaining);
      if (this.profile.modelEfforts && result?.configOptions?.find((entry: ConfigOption) => entry.id === option.id)?.currentValue !== value) continue;
      if (result?.configOptions) session.configOptions = result.configOptions;
      return;
    }
    throw new Error(`${this.name} could not apply ${option.id}=${value}.`);
  }
  private permissions(session: Session): (TaskPermissionOption & { native: string })[] {
    if (this.profile.permissionModes) {
      const { mode, option } = this.mode(session);
      const offered = this.profile.id === 'deepseek' || !session.modes
        ? choices(option).map(choice => choice.value)
        : session.modes.availableModes.map(mode => mode.id);
      return offered.flatMap(id => {
        const entry = this.profile.permissionModes![id];
        return entry ? [{ ...entry, native: id, value: id === mode ? 'workspace' : entry.value || (id === 'yolo' ? 'full' : id) }] : [];
      });
    }
    if (this.profile.id === 'copilot') {
      const offered = choices(session.configOptions?.find(option => option.id === 'allow_all'));
      return [
        { value: 'workspace', native: 'off', label: 'Default', detail: 'Ask before tools' },
        { value: 'full', native: 'on', label: 'Allow all', detail: 'Approve all tools' },
      ].filter(option => offered.some(choice => choice.value === option.native));
    }
    return [{ value: 'workspace', native: '', label: this.profile.id === 'deepseek' ? 'Workspace access' : 'Default', detail: this.profile.id === 'deepseek' ? 'Fixed ACP preset' : 'Native approvals' }];
  }
  private async applyPermissions(session: Session, value: TaskPermissions) {
    const selected = this.permissions(session).find(option => option.value === value);
    if (!selected) throw new Error(`${this.name} does not support the selected permissions. Reconnect to refresh its modes.`);
    if (this.profile.id === 'deepseek') {
      await this.setConfig(session, 'permission_mode', selected.native);
    } else if (this.profile.modes.length) {
      const fallback = this.mode(session), mode = this.profile.permissionModes ? selected.native : fallback.mode;
      // Apply on every turn: a cached or restored session may retain a broader mode.
      if (session.modes) await this.rpc('session/set_mode', { sessionId: session.sessionId, modeId: mode });
      else await this.setConfig(session, fallback.option!.id, mode);
    }
    for (const [configId, defaultValue] of this.config(session)) {
      await this.setConfig(session, configId, this.profile.id === 'copilot' && configId === 'allow_all' ? selected.native : defaultValue);
    }
  }
  private async setConfig(session: Session, configId: string, value: string) {
    const result = await this.rpc('session/set_config_option', { sessionId: session.sessionId, configId, value });
    if (result?.configOptions) {
      session.configOptions = result.configOptions;
      if (session.configOptions?.find(option => option.id === configId)?.currentValue !== value) throw new Error(`${this.name} could not apply ${configId}=${value}.`);
    }
  }
  // The accepted mode a session offers, as a session mode or a mode option.
  private mode(session: Session) {
    const option = session.configOptions?.find(option => this.profile.id === 'deepseek'
      ? option.id === 'permission_mode'
      : option.category === 'mode' || option.id === 'mode');
    const offered = this.profile.id === 'deepseek' || !session.modes
      ? choices(option).map(choice => choice.value)
      : session.modes.availableModes.map(mode => mode.id);
    const mode = this.profile.modes.find(id => offered.includes(id));
    if (!mode) throw new Error(`${this.name} does not offer manual approvals. Update it.`);
    return { mode, option };
  }
  private config(session: Session) {
    const settings = Object.entries(this.profile.config || {});
    for (const [id, value] of settings) {
      if (!choices(session.configOptions?.find(option => option.id === id)).some(choice => choice.value === value)) {
        throw new Error(`${this.name} does not offer the required ${id} setting. Update it.`);
      }
    }
    return settings;
  }
  private readModels(session: Session, initial = false) {
    const model = session.configOptions?.find(option => option.category === 'model' || option.id === 'model');
    const thinking = session.configOptions?.find(option => option.category === 'thought_level' || option.id === 'thinking');
    // A "default" level is the model default Papilot already offers.
    const levels = choices(thinking).filter(choice => choice.value !== 'default'), level = thinking?.currentValue === 'default' ? null : thinking?.currentValue || null;
    const current = sessionModel(session);
    if (initial) this.defaultModel = current;
    const available: Choice[] = model ? choices(model) : (session.models?.availableModels || []).map(model => ({ value: model.modelId, name: model.name }));
    for (const option of available) {
      const previous = this.catalog.find(entry => entry.model === option.value);
      const source = option.source || previous?.source;
      const entry = { model: option.value, displayName: option.name, ...(source ? { source } : {}), isDefault: option.value === this.defaultModel,
        supportedReasoningEfforts: option.value === current ? levels.map(choice => ({ reasoningEffort: choice.value })) : previous?.supportedReasoningEfforts || [],
        // A turn's explicit effort must not become the catalog's default.
        defaultReasoningEffort: previous?.supportedReasoningEfforts.length ? previous.defaultReasoningEffort : option.value === current ? level : null };
      if (previous) Object.assign(previous, entry); else this.catalog.push(entry);
    }
  }
  protected run(turn: Turn, thread: Thread, text: string, effort: string | null, images: string[]) { void this.execute(turn, thread, text, effort, images); }
  private async execute(turn: Turn, thread: Thread, text: string, effort: string | null, images: string[]) {
    let stopped = false, prompting = false;
    let cancelTimer: NodeJS.Timeout | undefined;
    const live: LiveTurn = { turn, cwd: thread.cwd, text: '', message: randomUUID(), tools: new Map(), received: false, stopped: false };
    turn.stop = () => {
      stopped = true; live.stopped = true;
      this.clearApprovals(turn);
      if (prompting) {
        this.send({ method: 'session/cancel', params: { sessionId: turn.threadId } });
        // A broken server must not leave paused tasks waiting forever.
        cancelTimer ??= setTimeout(() => this.disconnect(new Error(`${this.name} did not acknowledge cancellation. Reconnect to resume.`)), 5000);
        cancelTimer.unref();
      }
    };
    try {
      const permissions = thread.readOnly ? (this.profile.id === 'deepseek' ? 'read-only' : 'workspace') : thread.permissions;
      const session = await this.session(turn.threadId, thread.cwd, thread.model, permissions, thread.mcp);
      const option = session.configOptions?.find(option => option.category === 'thought_level' || option.id === 'thinking');
      const defaultEffort = choices(option).some(choice => choice.value === 'default') ? 'default' : this.catalog.find(model => model.model === thread.model)?.defaultReasoningEffort;
      const chosenEffort = effort || defaultEffort;
      if (chosenEffort) {
        if (!option || !choices(option).some(choice => choice.value === chosenEffort)) throw new Error(`${this.name} does not support reasoning effort ${chosenEffort} for this model.`);
        const result = await this.rpc('session/set_config_option', { sessionId: turn.threadId, configId: option.id, value: chosenEffort });
        if (this.profile.modelEfforts && result?.configOptions?.find((entry: ConfigOption) => entry.id === option.id)?.currentValue !== chosenEffort) throw new Error(`${this.name} could not apply ${option.id}=${chosenEffort}.`);
        if (result?.configOptions) session.configOptions = result.configOptions;
      }
      const prompt: any[] = [{ type: 'text', text: thread.started ? text : `${thread.instructions}\n\n---\n\n${text}` }];
      if (images.length && !this.capabilities.promptCapabilities?.image) throw new Error(`This ${this.name} version does not support image input. Update it, or send the images to another agent.`);
      for (const file of images) {
        const inline = await readInlineImage(file);
        if (inline) prompt.push({ type: 'image', data: inline.data, mimeType: inline.mimeType });
      }
      if (stopped) return this.finish(turn, 'interrupted');
      // Image loading may outlive the transport. Keep this session unstarted
      // if there is no process to receive its initial instructions.
      if (!this.child) throw new Error(`${this.name} is not connected.`);
      this.live.set(turn.threadId, live);
      prompting = true;
      // Submission, not completion, puts the instructions in native history.
      // A cancellation or disconnect after this point must not repeat them.
      this.threads.set(turn.threadId, { ...thread, started: true });
      // The response arrives at the end of the turn; user approvals can take any amount of time.
      const result = await this.rpc('session/prompt', { sessionId: turn.threadId, prompt }, 0);
      if (result?.usage && typeof result.usage === 'object') {
        this.notify('turn/usage', { threadId: turn.threadId, turnId: turn.id, model: thread.model, usage: result.usage });
      }
      this.flush(live);
      if (stopped || result.stopReason === 'cancelled') this.finish(turn, 'interrupted');
      else if (result.stopReason === 'end_turn' && live.received) this.finish(turn, 'completed');
      else if (result.stopReason === 'end_turn') this.finish(turn, 'failed', `${this.name} returned no response. Check its login and model configuration, then retry.`);
      else this.finish(turn, 'failed', `${this.name} stopped: ${result.stopReason || 'no stop reason returned'}.`);
    } catch (error) {
      this.flush(live);
      this.finish(turn, stopped ? 'interrupted' : 'failed', stopped ? undefined : error instanceof Error ? error.message : String(error));
    } finally {
      if (cancelTimer) clearTimeout(cancelTimer);
      this.clearApprovals(turn);
      this.live.delete(turn.threadId);
    }
  }
  private flush(live: LiveTurn) {
    if (live.text.trim()) this.item(live.turn, { id: live.message, type: 'agentMessage', text: live.text });
    live.text = ''; live.message = randomUUID();
  }
  private update(params: any) {
    const live = this.live.get(params.sessionId), update = params.update;
    if (!live || !update) return; // Includes history replay while loading a session.
    if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
      const text = String(update.content.text || ''), shown = live.text.trim();
      live.text += text;
      // Empty and whitespace-only chunks (Qwen sends them) would show as empty
      // messages, so text is streamed from its first visible character.
      if (!live.text.trim()) return;
      live.received = true;
      this.notify('item/agentMessage/delta', { threadId: live.turn.threadId, turnId: live.turn.id, itemId: live.message, delta: shown ? text : live.text });
    } else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      live.received = true;
      this.flush(live);
      const tool = { ...live.tools.get(update.toolCallId), ...update };
      live.tools.set(update.toolCallId, tool);
      const kind = toolKind(tool), named = tool.rawInput?.file_path || tool.rawInput?.path;
      const paths = (tool.locations || []).map((location: any) => location.path).concat((tool.content || []).filter((part: any) => part.type === 'diff').map((part: any) => part.path))
        .concat(kind === 'edit' && typeof named === 'string' ? [path.resolve(live.cwd, named)] : []);
      const id = `${live.turn.id}:${tool.toolCallId}`;
      const status = tool.status === 'failed' ? 'failed' : tool.status === 'completed' ? 'completed' : 'inProgress';
      const output = (tool.content || []).map((part: any) => part.type === 'content' && part.content?.type === 'text' ? part.content.text : '').join('\n');
      const item: Item = kind === 'execute' ? { id, type: 'commandExecution', command: tool.rawInput?.command || tool.title || `${this.name} command`, aggregatedOutput: output.slice(-40000), status }
        : kind === 'edit' && paths.length ? { id, type: 'fileChange', changes: [...new Set(paths)].map(file => ({ path: file })), status }
        : { id, type: 'toolCall', text: tool.title || `${this.name} tool`, status };
      this.item(live.turn, item, status !== 'inProgress');
    }
  }
  private receive(message: any) {
    if (!message.method) {
      const wait = this.pending.get(message.id);
      if (!wait) return;
      if (wait.timer) clearTimeout(wait.timer);
      this.pending.delete(message.id);
      if (message.error) wait.reject(new Error(message.error.message || `${this.name} request failed.`));
      else wait.resolve(message.result);
      return;
    }
    if (message.method === 'session/update') { this.update(message.params); return; }
    if (message.id === undefined) return;
    const live = this.live.get(message.params?.sessionId);
    if (message.method !== 'session/request_permission' || !live || live.turn.status !== 'inProgress') {
      this.send({ id: message.id, error: { code: -32601, message: 'This client does not support this request, or the turn has ended.' } }); return;
    }
    if (live.stopped) { this.send({ id: message.id, result: { outcome: { outcome: 'cancelled' } } }); return; }
    const id = randomUUID(), update = message.params.toolCall || {};
    const tool = { ...live.tools.get(update.toolCallId), ...update };
    const file = tool.locations?.[0]?.path || tool.rawInput?.file_path || tool.rawInput?.path;
    const edit = toolKind(tool) === 'edit';
    const options = message.params.options || [];
    const question = options.filter((option: any) => option.kind === 'allow_once').length > 1;
    this.approvals.set(id, { rpcId: message.id, turn: live.turn, options, question });
    if (question) {
      // A question arrives as a permission request with several one-time
      // choices (Kimi's AskUserQuestion): the question itself is the tool's
      // text, and a one-time rejection is its Skip choice. An ACP permission
      // answer can only select an option, never carry free text.
      const asked = (tool.content || []).map((part: any) => part.type === 'content' && part.content?.type === 'text' ? part.content.text : '').filter(Boolean).join('\n');
      this.emit('request', { id, method: 'item/tool/requestUserInput', params: { threadId: live.turn.threadId, turnId: live.turn.id,
        questions: [{ id: 'choice', question: asked || tool.title || `${this.name} needs your input.`, isOther: false, options: options.filter((option: any) => option.kind === 'allow_once' || option.kind === 'reject_once').map((option: any) => ({ label: option.name || option.optionId })) }] } });
      return;
    }
    const paths = [
      ...(Array.isArray(tool.locations) ? tool.locations.map((loc: any) => loc?.path).filter((p: unknown): p is string => typeof p === 'string' && Boolean(p.trim())) : []),
      ...(typeof tool.rawInput?.file_path === 'string' && tool.rawInput.file_path.trim() ? [tool.rawInput.file_path] : []),
      ...(typeof tool.rawInput?.path === 'string' && tool.rawInput.path.trim() ? [tool.rawInput.path] : []),
    ];
    this.emit('request', { id, method: edit ? 'item/fileChange/requestApproval' : 'item/commandExecution/requestApproval',
      params: { threadId: live.turn.threadId, turnId: live.turn.id, reason: tool.title || `${this.name} requests permission.`, command: tool.rawInput?.command || (edit && file ? `Edit ${file}` : tool.title || `${this.name} tool`), ...(edit && paths.length ? { paths: [...new Set(paths)] } : {}) } });
  }
  respond(id: string | number, result: any) {
    const wait = this.approvals.get(String(id));
    if (!wait) throw new Error('This request has ended.');
    const kind = result?.decision === 'accept' ? 'allow_once' : result?.decision === 'decline' ? 'reject_once' : null;
    const answer = result?.answers?.choice?.answers?.[0];
    const option = wait.question
      ? wait.options.find(option => (option.kind === 'allow_once' || option.kind === 'reject_once') && (option.name || option.optionId) === answer)
      : wait.options.find(option => option.kind === kind);
    this.approvals.delete(String(id));
    this.send({ id: wait.rpcId, result: { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } } });
  }
  reject(id: string | number, _message: string) { if (this.approvals.has(String(id))) this.respond(id, { decision: 'decline' }); }
  private clearApprovals(turn: Turn) {
    for (const [id, wait] of this.approvals) if (wait.turn === turn) {
      this.respond(id, { decision: 'cancel' });
      this.notify('serverRequest/resolved', { threadId: turn.threadId, requestId: id });
    }
  }
  private send(message: Record<string, unknown>) {
    const child = this.child;
    child?.stdin?.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n', error => { if (error && this.child === child) this.disconnect(error); });
  }
  private rpc(method: string, params: unknown, timeout = 20000): Promise<any> {
    if (!this.child) return Promise.reject(new Error(`${this.name} is not connected.`));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = timeout ? setTimeout(() => { this.pending.delete(id); reject(new Error(`${this.name} request timed out: ${method}.`)); }, timeout) : undefined;
      this.pending.set(id, { resolve, reject, timer });
      this.send({ id, method, params });
    });
  }
  private disconnect(error: Error, notify = true, closed = false) {
    this.generation++;
    const child = this.child;
    this.child = null; this.ready = false; this.sessions.clear();
    for (const wait of this.pending.values()) { if (wait.timer) clearTimeout(wait.timer); wait.reject(error); }
    this.pending.clear(); this.approvals.clear();
    const group = process.platform !== 'win32' ? child?.pid : undefined;
    const signalGroup = (signal: NodeJS.Signals) => {
      // POSIX launches own a separate process group. Never fall back to a PID:
      // the group leader can already be gone while its tools still run.
      if (group) try { process.kill(-group, signal); } catch { /* gone, or cleanup will time out */ }
    };
    if (child && (!closed || group)) {
      // close() is synchronous, but callers deleting a worktree or restoring
      // the same session must still be able to await this process later.
      // Parent close is insufficient: tools may have independent stdio and
      // continue writing after every ACP stream has already closed.
      const closing: Promise<void> = new Promise<void>((resolve, reject) => {
        let didClose = closed, groupGone = !group, finished = false;
        let poll: NodeJS.Timeout | undefined;
        const complete = () => {
          if (!didClose || !groupGone || finished) return;
          finished = true;
          if (poll) clearTimeout(poll);
          clearTimeout(force); clearTimeout(deadline);
          // A timed-out shutdown rejects its current waiter, but a later real
          // exit (including manual cleanup) must allow a subsequent reconnect.
          if (this.closing === closing) this.closing = Promise.resolve();
          resolve();
        };
        const checkGroup = async () => {
          if (finished || !group) return;
          try { groupGone = !await liveProcessGroup(group); }
          catch { /* Keep ownership if the OS cannot confirm termination. */ }
          complete();
          if (!finished && !groupGone) {
            poll = setTimeout(() => { void checkGroup(); }, 50);
            poll.unref();
          }
        };
        if (!closed) child.once('close', () => { didClose = true; complete(); });
        const force = setTimeout(() => {
          if (group && !groupGone) signalGroup('SIGKILL');
          else if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL');
        }, 5000);
        const deadline = setTimeout(() => {
          reject(new Error(`${this.name} did not exit. Close its process before resuming the task.`));
        }, 10000);
        // The bounded deadline keeps awaited cleanup alive after the ACP
        // parent's handles close; an orphaned tool has no Node handle here.
        force.unref();
        if (group) void checkGroup();
      });
      this.closing = closing;
      // Most disconnect callers only need to stop the transport. shutdown()
      // and a subsequent connect() observe any failure to release the process.
      void this.closing.catch(() => {});
    }
    child?.stdin?.end();
    if (group) signalGroup('SIGTERM');
    else if (child && !closed && child.exitCode == null && child.signalCode == null) {
      if (child.pid && process.platform === 'win32') killTree(child.pid);
      else child.kill('SIGTERM');
    }
    if (child && notify) this.emit('disconnected', error);
  }
  close() { this.disconnect(new Error(`${this.name} disconnected.`), false); }
  async shutdown() {
    this.close();
    await this.closing;
  }
}

export class KimiAgent extends AcpAgent {
  constructor(binary?: string, launch?: typeof spawnCommand) { super(ACP_PROFILES.kimi, binary, launch); }
}
