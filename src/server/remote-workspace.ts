// Remote MCP workspace tools: file operations, git and shell execution
// confined to one project folder (the root passed to RemoteWorkspace).
//
// Path rules for every fs_* tool: paths are relative to the root; absolute
// paths, ".." escapes and symlink escapes are rejected (realpath check, using
// the nearest existing ancestor for targets that do not exist yet), and the
// .git directory is off limits (the git tool itself may write it, as a local
// agent would). exec / exec_start are NOT sandboxed: they run a system shell
// with cwd locked to the root, mirroring herdr-mcp.

import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import * as path from 'node:path';

export class WorkspaceToolError extends Error {}

const MAX_READ_CHARS = 200_000;
const MAX_OUTPUT_CHARS = 200_000;
const MAX_LIST_ENTRIES = 500;
const MAX_GREP_MATCHES = 200;
const MAX_GREP_FILE_BYTES = 1024 * 1024;
const MAX_GREP_VISITED = 50_000;
const MAX_READ_FILE_BYTES = 32 * 1024 * 1024;
const GIT_TIMEOUT_MS = 60_000;
const EXEC_DEFAULT_TIMEOUT_MS = 120_000;
const EXEC_MAX_TIMEOUT_MS = 600_000;
const SECRET_ENV_KEY = /token|secret|key|password/i;
// Environment variables that would redirect git away from the root repository.
const GIT_REDIRECT_ENV = new Set([
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE',
  'GIT_PREFIX', 'GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM',
]);

type ToolDef = { name: string; description: string; inputSchema: Record<string, unknown> };

const projectId = {
  type: 'string',
  description: 'Id of the project whose folder this tool operates in.',
} as const;
const relPath = (description: string) => ({
  type: 'string',
  description: `${description} Relative to the project root; absolute paths and ".." escapes are rejected.`,
});

function schema(
  properties: Record<string, unknown>,
  required: string[],
): Record<string, unknown> {
  return {
    type: 'object',
    properties: { projectId, ...properties },
    required: ['projectId', ...required],
    additionalProperties: false,
  };
}

export const WORKSPACE_TOOLS: ToolDef[] = [
  {
    name: 'fs_read',
    description:
      'Read a UTF-8 text file inside the project. offset/limit are character counts; ' +
      `at most ${MAX_READ_CHARS} characters are returned per call. Binary files are rejected.`,
    inputSchema: schema(
      {
        path: relPath('File to read.'),
        offset: { type: 'integer', minimum: 0, description: 'Character offset to start from (default 0).' },
        limit: { type: 'integer', minimum: 0, description: `Maximum characters to return (default and cap ${MAX_READ_CHARS}).` },
      },
      ['path'],
    ),
  },
  {
    name: 'fs_list',
    description: `List a directory inside the project (default: project root). At most ${MAX_LIST_ENTRIES} entries.`,
    inputSchema: schema({ path: relPath('Directory to list.') }, []),
  },
  {
    name: 'fs_grep',
    description:
      'Recursively search text files for a literal, case-sensitive substring. ' +
      'Skips .git, node_modules, symlinks, binary files and files over 1 MB. ' +
      `Returns at most ${MAX_GREP_MATCHES} matches.`,
    inputSchema: schema(
      {
        query: { type: 'string', description: 'Literal text to search for.' },
        path: relPath('File or directory to search (default: project root).'),
      },
      ['query'],
    ),
  },
  {
    name: 'fs_write',
    description:
      'Write a whole UTF-8 text file, creating parent directories. ' +
      'Fails if the file exists unless overwrite is true.',
    inputSchema: schema(
      {
        path: relPath('File to write.'),
        text: { type: 'string', description: 'Full file content.' },
        overwrite: { type: 'boolean', description: 'Replace an existing file (default false).' },
      },
      ['path', 'text'],
    ),
  },
  {
    name: 'fs_edit',
    description: 'Replace oldText with newText in a file. oldText must occur exactly once.',
    inputSchema: schema(
      {
        path: relPath('File to edit.'),
        oldText: { type: 'string', description: 'Exact text to replace; must occur exactly once.' },
        newText: { type: 'string', description: 'Replacement text.' },
      },
      ['path', 'oldText', 'newText'],
    ),
  },
  {
    name: 'fs_patch',
    description:
      'Apply a unified diff with git apply inside the project root. ' +
      'Patch paths must stay inside the project and outside .git.',
    inputSchema: schema(
      { patch: { type: 'string', description: 'Unified diff text (git style, a/ b/ prefixes).' } },
      ['patch'],
    ),
  },
  {
    name: 'fs_delete',
    description: 'Delete a file or a directory (recursively) inside the project. The project root itself cannot be deleted.',
    inputSchema: schema({ path: relPath('File or directory to delete.') }, ['path']),
  },
  {
    name: 'fs_mkdir',
    description: 'Create a directory (including parents) inside the project.',
    inputSchema: schema({ path: relPath('Directory to create.') }, ['path']),
  },
  {
    name: 'fs_move',
    description: 'Move or rename a file or directory inside the project. Fails if the target exists. Parent directories of the target are created.',
    inputSchema: schema(
      { from: relPath('Existing file or directory.'), to: relPath('New location.') },
      ['from', 'to'],
    ),
  },
  {
    name: 'git',
    description:
      'Run git in the project root with the given argument array, e.g. ["status", "--short"]. ' +
      'Options that redirect git outside the project (-C, -c, --git-dir, --work-tree, config --global/--system/--file) are rejected. ' +
      'Non-zero exits are returned, not thrown.',
    inputSchema: schema(
      {
        args: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: 'Git arguments, without the leading "git".',
        },
      },
      ['args'],
    ),
  },
  {
    name: 'exec',
    description:
      'Run a shell command with cwd set to the project root and wait for it to finish. ' +
      'This is not a sandbox: the command can access the whole system. ' +
      'Environment variables whose names contain TOKEN, SECRET, KEY or PASSWORD are removed.',
    inputSchema: schema(
      {
        command: { type: 'string', description: 'Shell command line.' },
        timeoutMs: {
          type: 'integer',
          minimum: 1,
          maximum: EXEC_MAX_TIMEOUT_MS,
          description: `Timeout in milliseconds (default ${EXEC_DEFAULT_TIMEOUT_MS}, cap ${EXEC_MAX_TIMEOUT_MS}).`,
        },
      },
      ['command'],
    ),
  },
  {
    name: 'exec_start',
    description:
      'Start a shell command in the background with cwd set to the project root; returns an id for exec_read/exec_kill. ' +
      'Not a sandbox. Secret-looking environment variables are removed as in exec.',
    inputSchema: schema(
      { command: { type: 'string', description: 'Shell command line.' } },
      ['command'],
    ),
  },
  {
    name: 'exec_read',
    description:
      'Read a background command started with exec_start. Returns the full buffered stdout/stderr so far ' +
      `(each capped to the last ${MAX_OUTPUT_CHARS} characters), not just the new output.`,
    inputSchema: schema(
      { id: { type: 'string', description: 'Id returned by exec_start.' } },
      ['id'],
    ),
  },
  {
    name: 'exec_kill',
    description: 'Terminate a background command started with exec_start, including its process tree.',
    inputSchema: schema(
      { id: { type: 'string', description: 'Id returned by exec_start.' } },
      ['id'],
    ),
  },
  {
    name: 'inspect',
    description: 'Show the project root path, its top-level entry names, and whether it is a git repository.',
    inputSchema: schema({}, []),
  },
];

// ---------------------------------------------------------------------------
// Argument helpers

function reqString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string') throw new WorkspaceToolError(`"${key}" must be a string`);
  return value;
}

function optString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new WorkspaceToolError(`"${key}" must be a string`);
  return value;
}

function optBool(args: Record<string, unknown>, key: string): boolean {
  const value = args[key];
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw new WorkspaceToolError(`"${key}" must be a boolean`);
  return value;
}

function optInt(
  args: Record<string, unknown>,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const value = args[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new WorkspaceToolError(`"${key}" must be a number`);
  }
  return Math.min(max, Math.max(min, Math.floor(value)));
}

// ---------------------------------------------------------------------------
// Process helpers

function cleanEnv(extra: Record<string, string> = {}, forGit = false): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || SECRET_ENV_KEY.test(key)) continue;
    if (forGit && GIT_REDIRECT_ENV.has(key.toUpperCase())) continue;
    env[key] = value;
  }
  return { ...env, ...extra };
}

function gitEnv(): NodeJS.ProcessEnv {
  return cleanEnv({ GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', PAGER: 'cat' }, true);
}

/** Keep at most ~4 bytes per output character so slicing stays cheap. */
const MAX_OUTPUT_BYTES = MAX_OUTPUT_CHARS * 4;

class OutputBuffer {
  private chunks: Buffer[] = [];
  private bytes = 0;
  private readonly keepTail: boolean;
  constructor(keepTail: boolean) {
    this.keepTail = keepTail;
  }
  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.bytes += chunk.length;
    if (this.bytes <= MAX_OUTPUT_BYTES) return;
    const all = Buffer.concat(this.chunks);
    const kept = this.keepTail
      ? all.subarray(all.length - MAX_OUTPUT_BYTES)
      : all.subarray(0, MAX_OUTPUT_BYTES);
    this.chunks = [Buffer.from(kept)];
    this.bytes = kept.length;
    if (!this.keepTail) this.chunks.push(Buffer.alloc(0)); // marker: full
  }
  get full(): boolean {
    return !this.keepTail && this.bytes >= MAX_OUTPUT_BYTES;
  }
  text(): string {
    const text = Buffer.concat(this.chunks).toString('utf8');
    return this.keepTail ? text.slice(-MAX_OUTPUT_CHARS) : text.slice(0, MAX_OUTPUT_CHARS);
  }
}

interface RunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function killTree(child: ChildProcess, force: boolean): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === 'win32') {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], () => {
      try { child.kill(); } catch { /* already gone */ }
    });
    return;
  }
  try {
    process.kill(-pid, force ? 'SIGKILL' : 'SIGTERM');
  } catch {
    try { child.kill(force ? 'SIGKILL' : 'SIGTERM'); } catch { /* already gone */ }
  }
}

function spawnShell(command: string, cwd: string): ChildProcess {
  const env = cleanEnv();
  if (process.platform === 'win32') {
    return spawn('cmd.exe', ['/d', '/s', '/c', command], {
      cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
  }
  return spawn('/bin/sh', ['-c', command], {
    cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
  });
}

function runProcess(
  command: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; input?: string },
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    const stdout = new OutputBuffer(false);
    const stderr = new OutputBuffer(false);
    child.stdout?.on('data', (chunk: Buffer) => { if (!stdout.full) stdout.push(chunk); });
    child.stderr?.on('data', (chunk: Buffer) => { if (!stderr.full) stderr.push(chunk); });
    child.stdin?.on('error', () => { /* process exited before reading input */ });
    if (opts.input !== undefined) child.stdin?.end(opts.input);
    else child.stdin?.end();

    let timedOut = false;
    let settled = false;
    const timers: NodeJS.Timeout[] = [];
    const finish = (result: RunResult) => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      resolve(result);
    };
    timers.push(setTimeout(() => {
      timedOut = true;
      killTree(child, false);
      timers.push(setTimeout(() => {
        killTree(child, true);
        // A grandchild may keep the pipes open; do not wait for it forever.
        timers.push(setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish({ exitCode: null, stdout: stdout.text(), stderr: stderr.text(), timedOut });
        }, 500));
      }, 2_000));
    }, opts.timeoutMs));

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      reject(new WorkspaceToolError(`Failed to start ${command}: ${err.message}`));
    });
    child.on('close', (code) => {
      finish({ exitCode: code, stdout: stdout.text(), stderr: stderr.text(), timedOut });
    });
  });
}

interface ExecSession {
  child: ChildProcess;
  stdout: OutputBuffer;
  stderr: OutputBuffer;
  exitCode: number | null;
  running: boolean;
}

// ---------------------------------------------------------------------------

export class RemoteWorkspace {
  private readonly root: string;
  private readonly sessions = new Map<string, ExecSession>();
  private readonly running = new Set<ChildProcess>();

  constructor(root: string) {
    if (typeof root !== 'string' || root.trim() === '') {
      throw new WorkspaceToolError('Workspace root must be a non-empty path');
    }
    this.root = path.resolve(root);
  }

  /** Terminate every background and foreground shell started through this workspace. */
  dispose(): void {
    for (const session of this.sessions.values()) {
      if (session.running) killTree(session.child, true);
    }
    this.sessions.clear();
    for (const child of this.running) killTree(child, true);
    this.running.clear();
  }

  async call(name: string, args: Record<string, unknown>): Promise<unknown> {
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      throw new WorkspaceToolError('Tool arguments must be an object');
    }
    // projectId is consumed by the integrator to pick this workspace; the
    // value itself is not validated here.
    try {
      switch (name) {
        case 'fs_read': return await this.fsRead(args);
        case 'fs_list': return await this.fsList(args);
        case 'fs_grep': return await this.fsGrep(args);
        case 'fs_write': return await this.fsWrite(args);
        case 'fs_edit': return await this.fsEdit(args);
        case 'fs_patch': return await this.fsPatch(args);
        case 'fs_delete': return await this.fsDelete(args);
        case 'fs_mkdir': return await this.fsMkdir(args);
        case 'fs_move': return await this.fsMove(args);
        case 'git': return await this.git(args);
        case 'exec': return await this.exec(args);
        case 'exec_start': return this.execStart(args);
        case 'exec_read': return this.execRead(args);
        case 'exec_kill': return await this.execKill(args);
        case 'inspect': return await this.inspect();
        default: throw new WorkspaceToolError(`Unknown tool: ${name}`);
      }
    } catch (err) {
      if (err instanceof WorkspaceToolError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      throw new WorkspaceToolError(message.split(this.root).join('.'));
    }
  }

  // -------------------------------------------------------------------------
  // Path confinement

  private realRoot(): string {
    try {
      // Match fs.promises.realpath below, including Windows short names.
      return realpathSync.native(this.root);
    } catch {
      return this.root;
    }
  }

  private static isWithin(base: string, target: string): boolean {
    const rel = path.relative(base, target);
    return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
  }

  private static hasGitSegment(rel: string): boolean {
    return rel.split(path.sep).some((segment) => segment.toLowerCase() === '.git');
  }

  /** Resolves one existing regular file inside the project root, rejecting escapes and symlinks. */
  async resolveFile(input: string): Promise<{ abs: string; rel: string }> {
    const { abs, rel } = await this.resolvePath(input);
    let stat;
    try {
      stat = await fs.stat(abs);
    } catch (err) {
      throw this.fsError(err, rel);
    }
    if (stat.isDirectory()) throw new WorkspaceToolError(`Is a directory: ${rel}`);
    if (!stat.isFile()) throw new WorkspaceToolError(`Not a regular file: ${rel}`);
    return { abs, rel };
  }

  /**
   * Resolve a tool path argument to an absolute path inside the root.
   * Rejects absolute paths, ".." escapes, .git paths and symlink escapes.
   * For targets that do not exist yet, the nearest existing ancestor is
   * realpath-checked and the remaining segments are appended to it.
   */
  private async resolvePath(
    input: string,
    opts: { allowRoot?: boolean } = {},
  ): Promise<{ abs: string; rel: string }> {
    if (input.includes('\0')) throw new WorkspaceToolError('Path must not contain NUL bytes');
    if (
      path.isAbsolute(input) ||
      /^[A-Za-z]:/.test(input) ||
      input.startsWith('\\\\') ||
      input.startsWith('//') ||
      input.startsWith('\\')
    ) {
      throw new WorkspaceToolError(`Absolute paths are not allowed: ${input}`);
    }
    const abs = path.resolve(this.root, input);
    const rel = path.relative(this.root, abs);
    if (!RemoteWorkspace.isWithin(this.root, abs)) {
      throw new WorkspaceToolError(`Path escapes the project root: ${input}`);
    }
    if (rel === '' && !opts.allowRoot) {
      throw new WorkspaceToolError('Path must not be the project root itself');
    }
    if (RemoteWorkspace.hasGitSegment(rel)) {
      throw new WorkspaceToolError(`Access to .git is not allowed: ${input}`);
    }

    // Symlink check: walk up to the nearest existing ancestor.
    let ancestor = abs;
    const remainder: string[] = [];
    for (;;) {
      try {
        await fs.lstat(ancestor);
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        const parent = path.dirname(ancestor);
        if (parent === ancestor) break;
        remainder.unshift(path.basename(ancestor));
        ancestor = parent;
      }
    }
    const effective = path.join(await this.effectiveRealpath(ancestor, 0), ...remainder);
    const realRoot = this.realRoot();
    if (!RemoteWorkspace.isWithin(realRoot, effective)) {
      throw new WorkspaceToolError(`Path escapes the project root through a symlink: ${input}`);
    }
    const relReal = path.relative(realRoot, effective);
    if (RemoteWorkspace.hasGitSegment(relReal)) {
      throw new WorkspaceToolError(`Access to .git is not allowed: ${input}`);
    }
    return { abs, rel: rel === '' ? '.' : rel.split(path.sep).join('/') };
  }

  /** realpath that also resolves a dangling symlink by its link target. */
  private async effectiveRealpath(target: string, depth: number): Promise<string> {
    try {
      return await fs.realpath(target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || depth > 10) throw err;
      const stat = await fs.lstat(target).catch(() => null);
      if (!stat?.isSymbolicLink()) return target;
      const linkTarget = await fs.readlink(target);
      const resolved = path.resolve(path.dirname(target), linkTarget);
      // The link target may itself sit under a symlinked ancestor.
      let ancestor = resolved;
      const remainder: string[] = [];
      for (;;) {
        try {
          await fs.lstat(ancestor);
          break;
        } catch {
          const parent = path.dirname(ancestor);
          if (parent === ancestor) break;
          remainder.unshift(path.basename(ancestor));
          ancestor = parent;
        }
      }
      return path.join(await this.effectiveRealpath(ancestor, depth + 1), ...remainder);
    }
  }

  private fsError(err: unknown, rel: string): WorkspaceToolError {
    const code = (err as NodeJS.ErrnoException)?.code;
    switch (code) {
      case 'ENOENT': return new WorkspaceToolError(`Path does not exist: ${rel}`);
      case 'ENOTDIR': return new WorkspaceToolError(`Not a directory: ${rel}`);
      case 'EISDIR': return new WorkspaceToolError(`Is a directory: ${rel}`);
      case 'EEXIST': return new WorkspaceToolError(`Path already exists: ${rel}`);
      case 'EACCES':
      case 'EPERM': return new WorkspaceToolError(`Permission denied: ${rel}`);
      default: {
        const message = err instanceof Error ? err.message : String(err);
        return new WorkspaceToolError(message.split(this.root).join('.'));
      }
    }
  }

  // -------------------------------------------------------------------------
  // fs_* tools

  private async readTextFile(abs: string, rel: string): Promise<{ text: string; size: number }> {
    let stat;
    try {
      stat = await fs.stat(abs);
    } catch (err) {
      throw this.fsError(err, rel);
    }
    if (stat.isDirectory()) throw new WorkspaceToolError(`Is a directory: ${rel}`);
    if (!stat.isFile()) throw new WorkspaceToolError(`Not a regular file: ${rel}`);
    let buffer: Buffer;
    if (stat.size > MAX_READ_FILE_BYTES) {
      const handle = await fs.open(abs, 'r');
      try {
        buffer = Buffer.alloc(MAX_READ_FILE_BYTES);
        const { bytesRead } = await handle.read(buffer, 0, MAX_READ_FILE_BYTES, 0);
        buffer = buffer.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    } else {
      try {
        buffer = await fs.readFile(abs);
      } catch (err) {
        throw this.fsError(err, rel);
      }
    }
    if (buffer.subarray(0, 8192).includes(0)) {
      throw new WorkspaceToolError(`Binary file cannot be read as text: ${rel}`);
    }
    return { text: buffer.toString('utf8'), size: stat.size };
  }

  private async fsRead(args: Record<string, unknown>): Promise<unknown> {
    const { abs, rel } = await this.resolvePath(reqString(args, 'path'));
    const offset = optInt(args, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
    const limit = optInt(args, 'limit', MAX_READ_CHARS, 0, MAX_READ_CHARS);
    const { text, size } = await this.readTextFile(abs, rel);
    const slice = text.slice(offset, offset + limit);
    const truncated = offset + slice.length < text.length || size > MAX_READ_FILE_BYTES;
    return { path: rel, text: slice, truncated, size };
  }

  private async fsList(args: Record<string, unknown>): Promise<unknown> {
    const input = optString(args, 'path') ?? '.';
    const { abs, rel } = await this.resolvePath(input, { allowRoot: true });
    let dirents;
    try {
      dirents = await fs.readdir(abs, { withFileTypes: true });
    } catch (err) {
      throw this.fsError(err, rel);
    }
    dirents.sort((a, b) => {
      const rank = (d: typeof a) => (d.isDirectory() ? 0 : 1);
      return rank(a) - rank(b) || a.name.localeCompare(b.name);
    });
    const entries = [];
    for (const dirent of dirents.slice(0, MAX_LIST_ENTRIES)) {
      const type = dirent.isDirectory()
        ? 'directory'
        : dirent.isFile()
          ? 'file'
          : dirent.isSymbolicLink()
            ? 'symlink'
            : 'other';
      let size = 0;
      if (type === 'file' || type === 'symlink') {
        size = await fs.lstat(path.join(abs, dirent.name)).then((s) => s.size, () => 0);
      }
      entries.push({ name: dirent.name, type, size });
    }
    return { path: rel, entries, truncated: dirents.length > MAX_LIST_ENTRIES };
  }

  private async fsGrep(args: Record<string, unknown>): Promise<unknown> {
    const query = reqString(args, 'query');
    if (query === '') throw new WorkspaceToolError('"query" must not be empty');
    const input = optString(args, 'path') ?? '.';
    const { abs, rel } = await this.resolvePath(input, { allowRoot: true });
    const matches: { path: string; line: number; text: string }[] = [];
    let visited = 0;
    let truncated = false;

    const grepFile = async (fileAbs: string, fileRel: string, explicit: boolean): Promise<void> => {
      const stat = await fs.stat(fileAbs).catch(() => null);
      if (!stat?.isFile()) return;
      if (stat.size > MAX_GREP_FILE_BYTES) {
        if (explicit) throw new WorkspaceToolError(`File too large to search: ${fileRel}`);
        return;
      }
      const buffer = await fs.readFile(fileAbs).catch(() => null);
      if (!buffer) return;
      if (buffer.subarray(0, 8192).includes(0)) {
        if (explicit) throw new WorkspaceToolError(`Binary file cannot be searched: ${fileRel}`);
        return;
      }
      const lines = buffer.toString('utf8').split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i].includes(query)) continue;
        matches.push({
          path: fileRel,
          line: i + 1,
          text: lines[i].replace(/\r$/, '').slice(0, 500),
        });
        if (matches.length >= MAX_GREP_MATCHES) {
          truncated = true;
          return;
        }
      }
    };

    const stat = await fs.stat(abs).catch((err) => {
      throw this.fsError(err, rel);
    });
    if (stat.isFile()) {
      await grepFile(abs, rel, true);
      return { matches, truncated };
    }
    if (!stat.isDirectory()) throw new WorkspaceToolError(`Not a file or directory: ${rel}`);

    // Iterative walk; symlinks are never followed.
    const stack: { abs: string; rel: string }[] = [{ abs, rel }];
    while (stack.length > 0 && matches.length < MAX_GREP_MATCHES) {
      const current = stack.pop()!;
      const dirents = await fs.readdir(current.abs, { withFileTypes: true }).catch(() => []);
      dirents.sort((a, b) => a.name.localeCompare(b.name));
      for (const dirent of dirents) {
        if (++visited > MAX_GREP_VISITED) {
          truncated = true;
          stack.length = 0;
          break;
        }
        const childRel = current.rel === '.' ? dirent.name : `${current.rel}/${dirent.name}`;
        if (dirent.isDirectory()) {
          if (dirent.name === '.git' || dirent.name === 'node_modules') continue;
          stack.push({ abs: path.join(current.abs, dirent.name), rel: childRel });
        } else if (dirent.isFile()) {
          await grepFile(path.join(current.abs, dirent.name), childRel, false);
          if (matches.length >= MAX_GREP_MATCHES) break;
        }
      }
    }
    matches.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
    return { matches, truncated };
  }

  private async fsWrite(args: Record<string, unknown>): Promise<unknown> {
    const { abs, rel } = await this.resolvePath(reqString(args, 'path'));
    const text = reqString(args, 'text');
    const overwrite = optBool(args, 'overwrite');
    const existing = await fs.lstat(abs).catch(() => null);
    if (existing) {
      if (existing.isDirectory()) throw new WorkspaceToolError(`Is a directory: ${rel}`);
      if (!overwrite) {
        throw new WorkspaceToolError(`File already exists (pass overwrite: true to replace): ${rel}`);
      }
    }
    try {
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, text, 'utf8');
    } catch (err) {
      throw this.fsError(err, rel);
    }
    return { path: rel, size: Buffer.byteLength(text, 'utf8') };
  }

  private async fsEdit(args: Record<string, unknown>): Promise<unknown> {
    const { abs, rel } = await this.resolvePath(reqString(args, 'path'));
    const oldText = reqString(args, 'oldText');
    const newText = reqString(args, 'newText');
    if (oldText === '') throw new WorkspaceToolError('"oldText" must not be empty');
    const { text, size } = await this.readTextFile(abs, rel);
    if (size > MAX_READ_FILE_BYTES) {
      throw new WorkspaceToolError(`File too large to edit: ${rel}`);
    }
    const occurrences = text.split(oldText).length - 1;
    if (occurrences === 0) throw new WorkspaceToolError(`oldText not found in ${rel}`);
    if (occurrences > 1) {
      throw new WorkspaceToolError(`oldText occurs ${occurrences} times in ${rel}; it must occur exactly once`);
    }
    try {
      await fs.writeFile(abs, text.replace(oldText, newText), 'utf8');
    } catch (err) {
      throw this.fsError(err, rel);
    }
    return { path: rel };
  }

  private async fsPatch(args: Record<string, unknown>): Promise<unknown> {
    const patch = reqString(args, 'patch');
    if (patch.trim() === '') throw new WorkspaceToolError('"patch" must not be empty');
    // Validate every path the patch touches before handing it to git apply.
    for (const patchPath of extractPatchPaths(patch)) {
      await this.resolvePath(patchPath);
    }
    const input = patch.endsWith('\n') ? patch : `${patch}\n`;
    const check = await runProcess('git', ['apply', '--whitespace=nowarn', '--check'], {
      cwd: this.root, env: gitEnv(), timeoutMs: GIT_TIMEOUT_MS, input,
    });
    if (check.timedOut) throw new WorkspaceToolError('git apply timed out');
    if (check.exitCode !== 0) {
      throw new WorkspaceToolError(`Patch does not apply: ${summarize(check.stderr || check.stdout)}`);
    }
    const applied = await runProcess('git', ['apply', '--whitespace=nowarn'], {
      cwd: this.root, env: gitEnv(), timeoutMs: GIT_TIMEOUT_MS, input,
    });
    if (applied.timedOut) throw new WorkspaceToolError('git apply timed out');
    if (applied.exitCode !== 0) {
      throw new WorkspaceToolError(`Patch failed to apply: ${summarize(applied.stderr || applied.stdout)}`);
    }
    return { applied: true };
  }

  private async fsDelete(args: Record<string, unknown>): Promise<unknown> {
    const input = reqString(args, 'path');
    // allowRoot stays false: deleting the root itself is rejected here.
    const { abs, rel } = await this.resolvePath(input);
    const existing = await fs.lstat(abs).catch(() => null);
    if (!existing) throw new WorkspaceToolError(`Path does not exist: ${rel}`);
    try {
      await fs.rm(abs, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch (err) {
      throw this.fsError(err, rel);
    }
    return { path: rel, deleted: true };
  }

  private async fsMkdir(args: Record<string, unknown>): Promise<unknown> {
    const { abs, rel } = await this.resolvePath(reqString(args, 'path'), { allowRoot: true });
    const existing = await fs.lstat(abs).catch(() => null);
    if (existing && !existing.isDirectory()) {
      throw new WorkspaceToolError(`Path exists and is not a directory: ${rel}`);
    }
    try {
      await fs.mkdir(abs, { recursive: true });
    } catch (err) {
      throw this.fsError(err, rel);
    }
    return { path: rel };
  }

  private async fsMove(args: Record<string, unknown>): Promise<unknown> {
    const from = await this.resolvePath(reqString(args, 'from'));
    const to = await this.resolvePath(reqString(args, 'to'));
    const source = await fs.lstat(from.abs).catch(() => null);
    if (!source) throw new WorkspaceToolError(`Path does not exist: ${from.rel}`);
    if (await fs.lstat(to.abs).catch(() => null)) {
      throw new WorkspaceToolError(`Target already exists: ${to.rel}`);
    }
    if (source.isDirectory() && RemoteWorkspace.isWithin(from.abs, to.abs)) {
      throw new WorkspaceToolError('Cannot move a directory into itself');
    }
    try {
      await fs.mkdir(path.dirname(to.abs), { recursive: true });
      await fs.rename(from.abs, to.abs);
    } catch (err) {
      throw this.fsError(err, `${from.rel} -> ${to.rel}`);
    }
    return { from: from.rel, to: to.rel };
  }

  // -------------------------------------------------------------------------
  // git / exec tools

  private async git(args: Record<string, unknown>): Promise<unknown> {
    const gitArgs = args.args;
    if (!Array.isArray(gitArgs) || gitArgs.some((a) => typeof a !== 'string')) {
      throw new WorkspaceToolError('"args" must be an array of strings');
    }
    validateGitArgs(gitArgs as string[]);
    const result = await runProcess('git', gitArgs as string[], {
      cwd: this.root, env: gitEnv(), timeoutMs: GIT_TIMEOUT_MS,
    });
    if (result.timedOut) {
      throw new WorkspaceToolError(`git ${gitArgs[0]} timed out after ${GIT_TIMEOUT_MS / 1000}s`);
    }
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
  }

  private async exec(args: Record<string, unknown>): Promise<unknown> {
    const command = reqString(args, 'command');
    if (command.trim() === '') throw new WorkspaceToolError('"command" must not be empty');
    const timeoutMs = optInt(args, 'timeoutMs', EXEC_DEFAULT_TIMEOUT_MS, 1, EXEC_MAX_TIMEOUT_MS);
    return runShell(command, this.root, timeoutMs, (child) => {
      this.running.add(child);
      child.once('close', () => this.running.delete(child));
    });
  }

  private execStart(args: Record<string, unknown>): unknown {
    const command = reqString(args, 'command');
    if (command.trim() === '') throw new WorkspaceToolError('"command" must not be empty');
    // Prune old finished sessions so the map cannot grow without bound.
    if (this.sessions.size >= 100) {
      for (const [id, session] of this.sessions) {
        if (this.sessions.size < 100) break;
        if (!session.running) this.sessions.delete(id);
      }
    }
    const child = spawnShell(command, this.root);
    const session: ExecSession = {
      child,
      stdout: new OutputBuffer(true),
      stderr: new OutputBuffer(true),
      exitCode: null,
      running: true,
    };
    child.stdout?.on('data', (chunk: Buffer) => session.stdout.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => session.stderr.push(chunk));
    child.on('error', (err) => {
      session.running = false;
      session.stderr.push(Buffer.from(`Failed to start shell: ${err.message}\n`));
    });
    child.on('close', (code) => {
      session.running = false;
      session.exitCode = code;
    });
    // A background command must not keep the host process alive by itself.
    child.unref();
    (child.stdout as { unref?: () => void } | null)?.unref?.();
    (child.stderr as { unref?: () => void } | null)?.unref?.();
    const id = randomUUID();
    this.sessions.set(id, session);
    return { id };
  }

  private session(args: Record<string, unknown>): { id: string; session: ExecSession } {
    const id = reqString(args, 'id');
    const session = this.sessions.get(id);
    if (!session) throw new WorkspaceToolError(`Unknown exec id: ${id}`);
    return { id, session };
  }

  private execRead(args: Record<string, unknown>): unknown {
    const { session } = this.session(args);
    return {
      running: session.running,
      exitCode: session.exitCode,
      stdout: session.stdout.text(),
      stderr: session.stderr.text(),
    };
  }

  private async execKill(args: Record<string, unknown>): Promise<unknown> {
    const { id, session } = this.session(args);
    if (!session.running) return { id, killed: false, running: false, exitCode: session.exitCode };
    const exited = new Promise<void>((resolve) => {
      session.child.once('close', () => resolve());
    });
    killTree(session.child, process.platform === 'win32');
    const graceful = await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1_500)),
    ]);
    if (!graceful && session.running) {
      killTree(session.child, true);
      await Promise.race([
        exited,
        new Promise<void>((resolve) => setTimeout(resolve, 1_500)),
      ]);
    }
    return { id, killed: true, running: session.running, exitCode: session.exitCode };
  }

  private async inspect(): Promise<unknown> {
    let names: string[];
    try {
      names = await fs.readdir(this.root);
    } catch (err) {
      throw this.fsError(err, '.');
    }
    names.sort((a, b) => a.localeCompare(b));
    const git = await fs.lstat(path.join(this.root, '.git')).then(() => true, () => false);
    return { root: this.root, entries: names.slice(0, 100), git };
  }
}

function runShell(command: string, cwd: string, timeoutMs: number, track?: (child: ChildProcess) => void): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawnShell(command, cwd);
    track?.(child);
    const stdout = new OutputBuffer(false);
    const stderr = new OutputBuffer(false);
    child.stdout?.on('data', (chunk: Buffer) => { if (!stdout.full) stdout.push(chunk); });
    child.stderr?.on('data', (chunk: Buffer) => { if (!stderr.full) stderr.push(chunk); });
    let timedOut = false;
    let settled = false;
    const timers: NodeJS.Timeout[] = [];
    const finish = (result: RunResult) => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      resolve(result);
    };
    timers.push(setTimeout(() => {
      timedOut = true;
      killTree(child, false);
      timers.push(setTimeout(() => {
        killTree(child, true);
        timers.push(setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish({ exitCode: null, stdout: stdout.text(), stderr: stderr.text(), timedOut });
        }, 500));
      }, 2_000));
    }, timeoutMs));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      reject(new WorkspaceToolError(`Failed to start shell: ${err.message}`));
    });
    child.on('close', (code) => {
      finish({ exitCode: code, stdout: stdout.text(), stderr: stderr.text(), timedOut });
    });
  });
}

// ---------------------------------------------------------------------------
// git argument validation

const ALLOWED_GIT_GLOBAL_OPTIONS = new Set([
  '--no-pager', '--literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs',
  '--icase-pathspecs', '--no-replace-objects', '--version',
]);

function validateGitArgs(args: string[]): void {
  if (args.length === 0) throw new WorkspaceToolError('"args" must not be empty');
  if (args.some((a) => a.includes('\0'))) {
    throw new WorkspaceToolError('Git arguments must not contain NUL bytes');
  }
  // Options that redirect git to another repository/config, anywhere.
  for (const arg of args) {
    if (
      arg === '--git-dir' || arg.startsWith('--git-dir=') ||
      arg === '--work-tree' || arg.startsWith('--work-tree=') ||
      arg === '--exec-path' || arg.startsWith('--exec-path=') ||
      arg === '--namespace' || arg.startsWith('--namespace=') ||
      arg === '--config-env' || arg.startsWith('--config-env=') ||
      arg === '--super-prefix' || arg.startsWith('--super-prefix=')
    ) {
      throw new WorkspaceToolError(`Git option not allowed: ${arg.split('=')[0]}`);
    }
  }
  // Global options before the subcommand: whitelist only. This rejects
  // -C (change directory), -c (config override), --bare, -p/--paginate, ...
  let i = 0;
  while (i < args.length && args[i].startsWith('-') && args[i] !== '-') {
    if (!ALLOWED_GIT_GLOBAL_OPTIONS.has(args[i])) {
      throw new WorkspaceToolError(`Git option not allowed: ${args[i]}`);
    }
    i++;
  }
  if (i >= args.length) {
    if (args.includes('--version')) return;
    throw new WorkspaceToolError('Missing git subcommand');
  }
  if (args[i] === 'config') {
    for (const arg of args.slice(i + 1)) {
      if (
        arg === '--global' || arg === '--system' ||
        arg === '--file' || arg.startsWith('--file=') || arg === '-f' ||
        arg === '--edit' || arg === '-e'
      ) {
        throw new WorkspaceToolError(`git config option not allowed: ${arg.split('=')[0]}`);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Patch path extraction

function summarize(text: string): string {
  const trimmed = text.trim().replace(/\s+\n/g, '\n');
  return trimmed.length > 500 ? `${trimmed.slice(0, 500)}...` : trimmed || 'unknown error';
}

/** Strip the a/ or b/ prefix git puts on patch paths. */
function stripPatchPrefix(p: string): string {
  return /^[ab]\//.test(p) ? p.slice(2) : p;
}

function unquotePatchPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('"')) return trimmed;
  try {
    return JSON.parse(trimmed) as string;
  } catch {
    return trimmed.replace(/^"|"$/g, '');
  }
}

function extractPatchPaths(patch: string): string[] {
  const paths = new Set<string>();
  const add = (raw: string) => {
    const cleaned = unquotePatchPath(raw.split('\t')[0]);
    if (cleaned === '' || cleaned === '/dev/null') return;
    paths.add(stripPatchPrefix(cleaned));
  };
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const rest = line.slice('diff --git '.length).trim();
      // Paths may be quoted; otherwise split on the " b/" boundary.
      const match = rest.match(/^("(?:[^"\\]|\\.)*"|\S+)\s+("(?:[^"\\]|\\.)*"|\S+)$/);
      if (match) {
        add(match[1]);
        add(match[2]);
      }
    } else if (line.startsWith('--- ') || line.startsWith('+++ ')) {
      add(line.slice(4));
    } else if (
      line.startsWith('rename from ') || line.startsWith('rename to ') ||
      line.startsWith('copy from ') || line.startsWith('copy to ')
    ) {
      // Rename/copy paths have no a/ b/ prefix.
      const cleaned = unquotePatchPath(line.slice(line.indexOf(' ', 7) + 1).split('\t')[0]);
      if (cleaned !== '' && cleaned !== '/dev/null') paths.add(cleaned);
    }
  }
  return [...paths];
}
