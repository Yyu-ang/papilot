import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { CLI_EXIT } from '../../bin/cli-protocol.mjs';
import { findCommandSpec } from '../../bin/cli-schema.mjs';
import { canonicalGroup, NOTE_GROUPS } from '../note-groups.ts';
import { isTaskReviewNote, type Annotation, type Project } from '../shared.ts';
import type { Changes } from './changes.ts';
import { CliRpcError, type CliRpcDispatch, type CliRpcRequest } from './cli-rpc.ts';
import { MARKDOWN_FILE } from './documents.ts';
import { gitStatus, type Manuscripts } from './manuscript.ts';
import { documentFormat } from './paper-format.ts';
import {
  annotationContentRevision,
  PaperTools,
  readPaper,
  searchPaper,
  type LibraryAccess,
  type PaperContext,
} from './paper-tools.ts';
import { pathIdentity, realPath } from './real-path.ts';
import { checkDocument, noteDocumentFilter, repositoryFiles } from './repository-files.ts';
import type { Store } from './store.ts';
import type { Updates } from './updates.ts';
import type { Workspace } from './workspace.ts';

const execFileAsync = promisify(execFile);
const BUDGET = 12_000;
const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

function openHostUrl(url: string): Promise<boolean> {
  return new Promise(resolve => {
    try {
      const [cmd, args] = process.platform === 'darwin'
        ? ['open', [url]]
        : process.platform === 'win32'
          ? ['cmd', ['/c', 'start', '', url]]
          : ['xdg-open', [url]];
      const child = spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true });
      child.once('error', () => resolve(false));
      child.unref();
      resolve(true);
    } catch {
      resolve(false);
    }
  });
}

/** Pure read-only lookup of configured main document (never triggers legacy settings migration writes). */
async function readConfiguredDocumentReadOnly(root: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', root, 'rev-parse', '--git-dir'], { windowsHide: true, timeout: 5000 });
    const gitDir = path.resolve(root, stdout.trim());
    const settingsPath = path.join(gitDir, 'papilot', 'settings.json');
    if (fs.existsSync(settingsPath)) {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as { main?: unknown };
      if (typeof parsed?.main === 'string' && parsed.main.trim()) return parsed.main.trim();
    }
  } catch { /* ignore */ }
  return undefined;
}

export interface CliHandlerDeps {
  store: Store;
  workspace: Workspace;
  manuscripts: Manuscripts;
  changes: Changes;
  paperTools: PaperTools;
  library: LibraryAccess;
  updates?: Updates;
  serialGit?: <T>(projectId: string, work: () => Promise<T>) => Promise<T>;
  getUiOrigin: () => string;
  syncDocument?: (projectId: string) => void;
  onManuscriptNotesChanged?: () => void;
  openUrl?: (url: string) => Promise<boolean>;
}

interface AnchorPayload {
  d: string | null;
  k: string;
  s: string;
  e: string;
}

export function encodeAnchor(anchor: { document: string | null; key: string; start: string; end: string }): string {
  const payload: AnchorPayload = { d: anchor.document, k: anchor.key, s: anchor.start, e: anchor.end };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodeAnchor(token: string): { document: string | null; key: string; start: string; end: string } {
  let parsed: Partial<AnchorPayload> | null = null;
  try {
    parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8')) as Partial<AnchorPayload>;
  } catch {
    parsed = null;
  }
  if (
    !parsed || typeof parsed !== 'object'
    || (parsed.d !== null && typeof parsed.d !== 'string')
    || typeof parsed.k !== 'string' || !parsed.k
    || typeof parsed.s !== 'string' || !parsed.s
    || typeof parsed.e !== 'string' || !parsed.e
  ) {
    throw new CliRpcError({
      code: 'INVALID_ARGS',
      message: 'Invalid opaque --anchor token.',
      hint: 'Pass an anchor returned by `papilot pdf search` or `papilot pdf read`.',
      exitCode: CLI_EXIT.USAGE,
    });
  }
  return { document: parsed.d, key: parsed.k, start: parsed.s, end: parsed.e };
}

function encodeCursor(payload: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify({ v: 1, ...payload }), 'utf8').toString('base64url');
}

function decodeCursor<T extends Record<string, unknown>>(token: string): T {
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed !== 'object' || parsed.v !== 1) {
    throw new CliRpcError({
      code: 'INVALID_ARGS',
      message: 'Invalid pagination --cursor token.',
      hint: 'Pass the exact `next` token returned by the previous command.',
      exitCode: CLI_EXIT.USAGE,
    });
  }
  return parsed as T;
}

async function probeGitTopLevel(dir: string): Promise<{ kind: 'git'; top: string } | { kind: 'not_git' } | { kind: 'error'; message: string }> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { windowsHide: true, timeout: 5000 });
    const trimmed = stdout.trim();
    return trimmed ? { kind: 'git', top: realPath(trimmed) } : { kind: 'error', message: 'git rev-parse returned empty toplevel.' };
  } catch (error) {
    const err = error as { stderr?: string | Buffer; message?: string };
    const stderr = typeof err?.stderr === 'string' ? err.stderr : Buffer.isBuffer(err?.stderr) ? err.stderr.toString('utf8') : '';
    if (/not a git repository/i.test(stderr) || /not a git repository/i.test(err?.message || '')) {
      return { kind: 'not_git' };
    }
    return { kind: 'error', message: (stderr || err?.message || 'Git inspection failed.').trim() };
  }
}

async function gitTopLevel(dir: string): Promise<string | null> {
  const probed = await probeGitTopLevel(dir);
  return probed.kind === 'git' ? probed.top : null;
}

async function gitCommonDir(dir: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', dir, 'rev-parse', '--git-common-dir'], { windowsHide: true, timeout: 5000 });
    const trimmed = stdout.trim();
    if (!trimmed) return null;
    const abs = path.isAbsolute(trimmed) ? trimmed : path.resolve(dir, trimmed);
    return pathIdentity(realPath(abs));
  } catch {
    return null;
  }
}

function findAncestorProject(cwd: string, projects: Project[]): Project | null {
  const byIdentity = new Map(projects.map(project => [pathIdentity(project.path), project]));
  let cursor = realPath(cwd);
  while (true) {
    const hit = byIdentity.get(pathIdentity(cursor));
    if (hit) return hit;
    const parent = path.dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
}

async function findSiblingWorktreeProject(cwd: string, projects: Project[]): Promise<{ cwdTop: string; project: Project } | null> {
  const cwdTop = await gitTopLevel(cwd);
  if (!cwdTop) return null;
  const cwdCommon = await gitCommonDir(cwdTop);
  if (!cwdCommon) return null;
  for (const project of projects) {
    if (!fs.existsSync(project.path)) continue;
    const projectCommon = await gitCommonDir(project.path);
    if (projectCommon && projectCommon === cwdCommon) {
      return { cwdTop, project };
    }
  }
  return null;
}

function openNoteCount(store: Store, projectId: string): number {
  return store.annotations(projectId).filter(note => !note.taskId && !isTaskReviewNote(note) && !note.resolution).length;
}

function mapPaperToolError(error: unknown): never {
  if (error instanceof CliRpcError) throw error;
  const msg = error instanceof Error ? error.message : String(error);
  if (msg.includes('requestId was already used')) {
    throw new CliRpcError({ code: 'REQUEST_ID_REUSED', message: msg, retryable: false, exitCode: CLI_EXIT.CONFLICT });
  }
  if (msg.includes('manuscript PDF changed')) {
    throw new CliRpcError({ code: 'STALE_PDF', message: msg, hint: 'Search or read the PDF again to obtain fresh anchors.', retryable: true, exitCode: CLI_EXIT.CONFLICT });
  }
  if (msg.includes('still compiling or unavailable')) {
    throw new CliRpcError({ code: 'STALE_BUILD', message: msg, hint: 'Run `papilot build run --wait` first.', retryable: true, nextArgs: ['build', 'run', '--wait'], exitCode: CLI_EXIT.CONFLICT });
  }
  if (msg.includes('annotation changed')) {
    throw new CliRpcError({ code: 'STALE_REVISION', message: msg, hint: 'Run `papilot notes list` to refresh revisions.', retryable: true, nextArgs: ['notes', 'list'], exitCode: CLI_EXIT.CONFLICT });
  }
  throw new CliRpcError({ code: 'RUNTIME_ERROR', message: msg, exitCode: CLI_EXIT.RUNTIME });
}

interface ResolvedPaper {
  project: Project;
  checkout: { mismatch: boolean; cwdPath?: string; registeredPath: string };
}

export function createCliDispatcher(deps: CliHandlerDeps): CliRpcDispatch {
  const { store, workspace, manuscripts, changes, paperTools, library, updates, getUiOrigin } = deps;

  async function resolvePaper(context: CliRpcRequest['context'], opts: { allowMismatchReadOnly: boolean; optional?: boolean }): Promise<ResolvedPaper | null> {
    const projects = store.projects();
    const cwd = context.cwd ? realPath(context.cwd) : null;

    if (context.paper) {
      const target = context.paper.trim();
      let project = store.findProject(target);
      if (!project) {
        const expanded = target.startsWith('~/') && process.env.HOME ? path.join(process.env.HOME, target.slice(2)) : target;
        const candidatePath = path.isAbsolute(expanded) ? expanded : cwd ? path.resolve(cwd, expanded) : path.resolve(expanded);
        project = workspace.projectByPath(realPath(candidatePath));
      }
      if (!project) {
        const named = projects.filter(item => item.name.toLowerCase() === target.toLowerCase());
        if (named.length === 1) project = named[0];
        else if (named.length > 1) {
          throw new CliRpcError({
            code: 'INVALID_ARGS',
            message: `Multiple papers are named "${target}". Specify the paper ID or exact checkout path.`,
            details: { matches: named.map(p => ({ id: p.id, name: p.name, path: p.path })) },
            exitCode: CLI_EXIT.USAGE,
          });
        }
      }
      if (!project) {
        throw new CliRpcError({
          code: 'PAPER_NOT_REGISTERED',
          message: `Paper "${target}" is not registered in Papilot.`,
          hint: 'Run `papilot paper list` to see registered papers or `papilot paper add .` in a Git checkout.',
          exitCode: CLI_EXIT.CONFLICT,
        });
      }

      // Check whether cwd is inside a different Git checkout (e.g. a sibling worktree).
      let mismatch = false;
      let cwdTop: string | null = null;
      if (cwd && fs.existsSync(cwd)) {
        cwdTop = await gitTopLevel(cwd);
        if (cwdTop && pathIdentity(cwdTop) !== pathIdentity(project.path)) {
          mismatch = true;
        }
      }
      if (mismatch && !opts.allowMismatchReadOnly) {
        throw new CliRpcError({
          code: 'WORKTREE_NOT_REGISTERED',
          message: 'Current directory is a different Git worktree than the target paper checkout; refusing to run a mutating or build/diff command across checkouts.',
          hint: `Register this worktree with \`papilot paper add .\` or switch to ${project.path}.`,
          details: { cwdPath: cwdTop, registeredPath: project.path, registeredPaperId: project.id },
          exitCode: CLI_EXIT.CONFLICT,
        });
      }
      return {
        project,
        checkout: { mismatch, ...(cwdTop ? { cwdPath: cwdTop } : {}), registeredPath: project.path },
      };
    }

    if (!cwd || !fs.existsSync(cwd)) {
      if (opts.optional) return null;
      throw new CliRpcError({
        code: 'PAPER_NOT_REGISTERED',
        message: 'Could not resolve a paper from the current working directory.',
        hint: 'Pass --paper <id|path> or run from inside a registered paper checkout.',
        exitCode: CLI_EXIT.CONFLICT,
      });
    }

    // Check Git top-level FIRST so a nested Git worktree inside a registered repo
    // never walks up and silently matches the enclosing parent checkout, and a broken
    // Git probe never falls back to an enclosing ancestor checkout.
    const probedGit = await probeGitTopLevel(cwd);
    if (probedGit.kind === 'error') {
      if (opts.optional) return null;
      throw new CliRpcError({
        code: 'CONFLICT',
        message: `Could not inspect Git repository at ${cwd}: ${probedGit.message}`,
        hint: 'Fix the Git checkout or pass --paper <id> explicitly for read-only inspection.',
        exitCode: CLI_EXIT.CONFLICT,
      });
    }
    if (probedGit.kind === 'git') {
      const cwdTop = probedGit.top;
      const exactGit = workspace.projectByPath(cwdTop);
      if (exactGit) {
        return { project: exactGit, checkout: { mismatch: false, cwdPath: cwdTop, registeredPath: exactGit.path } };
      }
      const sibling = await findSiblingWorktreeProject(cwdTop, projects);
      if (sibling) {
        if (opts.optional) return null;
        throw new CliRpcError({
          code: 'WORKTREE_NOT_REGISTERED',
          message: 'Current directory is an unregistered Git worktree of a registered paper.',
          hint: `Run \`papilot paper add .\` to register this worktree, or switch to ${sibling.project.path}. For read-only queries against the main checkout, pass \`--paper ${sibling.project.id}\`.`,
          details: { cwdPath: sibling.cwdTop, registeredPath: sibling.project.path, registeredPaperId: sibling.project.id },
          exitCode: CLI_EXIT.CONFLICT,
        });
      }
      if (opts.optional) return null;
      throw new CliRpcError({
        code: 'PAPER_NOT_REGISTERED',
        message: `Git checkout ${cwdTop} is not registered in Papilot.`,
        hint: 'Run `papilot paper add .` to register this checkout.',
        details: { cwdPath: cwdTop },
        exitCode: CLI_EXIT.CONFLICT,
      });
    }

    const direct = findAncestorProject(cwd, projects);
    if (direct) {
      return { project: direct, checkout: { mismatch: false, cwdPath: cwd, registeredPath: direct.path } };
    }

    if (opts.optional) return null;
    throw new CliRpcError({
      code: 'PAPER_NOT_REGISTERED',
      message: `No registered Papilot paper contains ${cwd}.`,
      hint: 'Run `papilot paper add .` inside a Git repository with at least one commit.',
      details: { cwdPath: cwd },
      exitCode: CLI_EXIT.CONFLICT,
    });
  }

  async function resolveDocument(project: Project, requestedDoc?: string): Promise<string | undefined> {
    if (requestedDoc !== undefined) {
      return checkDocument(project.path, requestedDoc);
    }
    const cached = manuscripts.cachedBuild(project.id);
    if (cached?.document) return cached.document;
    const configured = await readConfiguredDocumentReadOnly(project.path);
    if (configured) return configured;
    const files = await repositoryFiles(project.path).catch(() => []);
    return files.find(f => f.root)?.path ?? undefined;
  }

  /**
   * Shared reanchoring helper:
   * - `persist: true` matches UI's app.ts:449-459 (updates stored placement while guarding concurrent edits).
   * - `persist: false` performs pure in-memory placement with zero SQLite writeback (for worktree-mismatch reads).
   */
  async function reanchorProjectNotes(project: Project, sessionId: string, doc: string | undefined, notes: Annotation[], persist: boolean): Promise<Annotation[]> {
    const cached = manuscripts.cachedBuild(project.id, doc);
    const buildKey = cached?.key ?? null;
    if (!buildKey || !notes.some(n => n.key !== buildKey)) return notes;
    const placed = await manuscripts.reanchor(sessionId, project.path, notes).catch(() => notes);
    if (!persist) return placed;
    for (let i = 0; i < notes.length; i++) {
      const next = placed[i], previous = notes[i];
      if (next.key === previous.key || next.key !== buildKey) continue;
      const current = store.findAnnotation(project.id, previous.id);
      if (!current || current.deletedAt !== undefined || current.taskId || workspace.annotationSending(current.id) || current.key !== previous.key) continue;
      const document = manuscripts.documentOf(project.id, next.key);
      store.saveAnnotation({
        ...current,
        ...(document ? { document } : {}),
        key: next.key,
        page: next.page,
        rect: next.rect,
        rects: next.rects,
        source: next.source,
      });
    }
    return notes.map(n => store.findAnnotation(project.id, n.id) ?? n);
  }

  function formatCliNote(note: Annotation, currentBuildKey: string | null, effectiveDocument?: string | null) {
    const isCurrent = Boolean(currentBuildKey && note.key === currentBuildKey);
    return {
      id: note.id,
      contentRevision: annotationContentRevision(note, effectiveDocument ?? null),
      document: note.document ?? effectiveDocument ?? null,
      source: note.source ? { file: note.source.file, lines: note.source.lines } : null,
      ...(note.source && !isCurrent ? { sourceFromPreviousBuild: true } : {}),
      placement: {
        key: note.key,
        page: note.page + 1,
        state: isCurrent ? 'current' as const : 'stale' as const,
      },
      kind: note.kind ?? 'comment',
      group: note.group ? canonicalGroup(note.group) : null,
      stamp: note.stamp ?? null,
      quote: note.quote.slice(0, 1200),
      comment: note.comment.slice(0, 1200),
      truncated: note.quote.length > 1200 || note.comment.length > 1200,
      sent: Boolean(note.taskId),
      deleted: note.deletedAt !== undefined,
      resolution: note.resolution ?? null,
    };
  }

  async function withProjectLocks<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const releaseUpdate = updates ? updates.enter() : () => {};
    let releaseProject: (() => void) | null = null;
    try {
      if (updates?.restarting) {
        throw new CliRpcError({
          code: 'SERVER_RESTARTING',
          message: 'Papilot is restarting after an update. Please retry in a moment.',
          retryable: true,
          exitCode: CLI_EXIT.UNREACHABLE,
        });
      }
      releaseProject = workspace.enterProjectRequest(projectId);
      return await fn();
    } finally {
      releaseProject?.();
      releaseUpdate();
    }
  }

  return async (request, meta) => {
    const { method, params, context } = request;
    const uiOrigin = getUiOrigin();

    if (updates?.restarting) {
      throw new CliRpcError({
        code: 'SERVER_RESTARTING',
        message: 'Papilot is restarting after an update. Please retry in a moment.',
        retryable: true,
        exitCode: CLI_EXIT.UNREACHABLE,
      });
    }

    // 1. Instance-level methods (no paper lock required upfront)
    if (method === 'status') {
      const resolved = await resolvePaper(context, { allowMismatchReadOnly: true, optional: true });
      const sibling = !resolved && context.cwd && fs.existsSync(context.cwd)
        ? await findSiblingWorktreeProject(realPath(context.cwd), store.projects())
        : null;
      let paperSummary: Record<string, unknown> | null = null;
      if (resolved) {
        const { project, checkout } = resolved;
        const doc = await resolveDocument(project, context.doc).catch(() => undefined);
        const cached = manuscripts.cachedBuild(project.id, doc);
        const git = await gitStatus(project.path).catch(() => null);
        paperSummary = {
          id: project.id,
          name: project.name,
          path: project.path,
          document: doc ?? null,
          format: documentFormat(project.path, doc),
          checkout,
          dirty: git ? git.files.length > 0 : null,
          changedFiles: git ? git.files.length : null,
          build: cached ? {
            status: cached.status,
            key: cached.key,
            pdfPath: cached.pdf,
            pageCount: cached.pages,
            builtAt: cached.builtAt,
            problems: cached.problemsSummary,
            error: cached.error,
          } : { status: 'idle', key: null, pdfPath: null, pageCount: null, builtAt: null, problems: { errors: 0, warnings: 0, minor: 0 }, error: null },
          openNoteCount: openNoteCount(store, project.id),
          uiUrl: uiOrigin,
        };
      }
      return {
        instance: {
          instanceId: meta.instanceId,
          runtimeKind: meta.runtimeKind,
          dataDir: meta.dataDir,
          pid: process.pid,
          uiOrigin,
        },
        paperCount: store.projects().length,
        paper: paperSummary,
        ...(sibling ? {
          warning: {
            code: 'WORKTREE_NOT_REGISTERED',
            message: 'Current directory is an unregistered Git worktree of a registered paper.',
            cwdPath: sibling.cwdTop,
            registeredPath: sibling.project.path,
            registeredPaperId: sibling.project.id,
          },
        } : {}),
      };
    }

    if (method === 'paper.list') {
      const projects = store.projects();
      const items = await Promise.all(projects.map(async project => {
        const doc = await resolveDocument(project).catch(() => undefined);
        const cached = manuscripts.cachedBuild(project.id, doc);
        return {
          id: project.id,
          name: project.name,
          path: project.path,
          document: doc ?? null,
          format: documentFormat(project.path, doc),
          buildStatus: cached?.status ?? 'idle',
          buildKey: cached?.key ?? null,
          openNoteCount: openNoteCount(store, project.id),
          uiUrl: uiOrigin,
        };
      }));
      return { papers: items };
    }

    if (method === 'paper.add') {
      const rawPath = typeof params.path === 'string' && params.path.trim() ? params.path.trim() : context.cwd;
      if (!rawPath) {
        throw new CliRpcError({ code: 'INVALID_ARGS', message: 'Provide a paper directory path or run from inside the directory.', exitCode: CLI_EXIT.USAGE });
      }
      const targetPath = path.isAbsolute(rawPath) ? rawPath : context.cwd ? path.resolve(context.cwd, rawPath) : path.resolve(rawPath);
      const name = typeof params.name === 'string' && params.name.trim() ? params.name.trim() : undefined;
      const releaseUpdate = updates ? updates.enter() : () => {};
      try {
        if (updates?.restarting) {
          throw new CliRpcError({
            code: 'SERVER_RESTARTING',
            message: 'Papilot is restarting after an update. Please retry in a moment.',
            retryable: true,
            exitCode: CLI_EXIT.UNREACHABLE,
          });
        }
        const project = await workspace.registerExistingProject(targetPath, name);
        return {
          paper: {
            id: project.id,
            name: project.name,
            path: project.path,
            uiUrl: uiOrigin,
          },
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        throw new CliRpcError({
          code: 'INVALID_ARGS',
          message: `Could not register ${targetPath}: ${msg}`,
          hint: 'Papilot CLI only registers an existing Git checkout that already has at least one commit (HEAD). Initialize and commit the repository first.',
          exitCode: CLI_EXIT.USAGE,
        });
      } finally {
        releaseUpdate();
      }
    }

    // 2. Paper-scoped commands
    const [noun, verb] = method.split('.');
    const spec = findCommandSpec(noun, verb ?? null);
    if (!spec) {
      throw new CliRpcError({ code: 'UNKNOWN_METHOD', message: `Unknown CLI RPC method: ${method}.`, exitCode: CLI_EXIT.USAGE });
    }
    // Only strictly side-effect-free read commands are allowed across a checkout mismatch.
    // Library & citations are excluded because Library.linked()/text() can prune stale rows or write text caches.
    const PURE_READ_ONLY_METHODS = new Set(['paper.info', 'pdf.search', 'pdf.read', 'notes.list', 'notes.show', 'memory.list']);
    const allowMismatchReadOnly = PURE_READ_ONLY_METHODS.has(method);
    const resolved = (await resolvePaper(context, { allowMismatchReadOnly }))!;
    const { project, checkout } = resolved;

    return withProjectLocks(project.id, async () => {
      const doc = await resolveDocument(project, context.doc);
      const sessionId = doc !== undefined ? manuscripts.session(project.id, doc) : project.id;
      const ctx: PaperContext = {
        projectId: project.id,
        document: doc,
        actor: { kind: 'cli' },
        current: () => true,
      };
      const checkoutMeta = checkout.mismatch ? { checkout } : {};
      const syncDocSafely = async () => {
        if (!deps.syncDocument) return;
        if (deps.serialGit) {
          await deps.serialGit(project.id, async () => { deps.syncDocument!(project.id); });
        } else {
          deps.syncDocument(project.id);
        }
      };

      if (method === 'paper.info') {
        const files = await repositoryFiles(project.path, doc).catch(() => []);
        const cached = manuscripts.cachedBuild(project.id, doc);
        const git = await gitStatus(project.path).catch(() => null);
        return {
          ...checkoutMeta,
          id: project.id,
          name: project.name,
          path: project.path,
          document: doc ?? null,
          format: documentFormat(project.path, doc),
          documents: files.filter(f => f.root).map(f => f.path),
          build: cached ? {
            status: cached.status,
            key: cached.key,
            pdfPath: cached.pdf,
            pageCount: cached.pages,
            builtAt: cached.builtAt,
            problems: cached.problemsSummary,
            error: cached.error,
          } : { status: 'idle', key: null, pdfPath: null, pageCount: null, builtAt: null, problems: { errors: 0, warnings: 0, minor: 0 }, error: null },
          openNoteCount: openNoteCount(store, project.id),
          git: git ? { branch: git.branch, head: git.head, changedFiles: git.files.length } : null,
          uiUrl: uiOrigin,
        };
      }

      if (method === 'build.status') {
        const cached = manuscripts.cachedBuild(project.id, doc);
        return {
          document: doc ?? null,
          status: cached?.status ?? 'idle',
          key: cached?.key ?? null,
          pdfPath: cached?.pdf ?? null,
          pageCount: cached?.pages ?? null,
          builtAt: cached?.builtAt ?? null,
          problems: cached?.problemsSummary ?? { errors: 0, warnings: 0, minor: 0 },
          error: cached?.error ?? null,
        };
      }

      if (method === 'build.problems') {
        const cached = manuscripts.cachedBuild(project.id, doc);
        return {
          document: doc ?? null,
          status: cached?.status ?? 'idle',
          key: cached?.key ?? null,
          summary: cached?.problemsSummary ?? { errors: 0, warnings: 0, minor: 0 },
          problems: cached?.problems ?? [],
        };
      }

      if (method === 'build.run') {
        const wait = params.wait === true;
        const rebuild = params.rebuild === true;
        await syncDocSafely();
        let result: Awaited<ReturnType<typeof manuscripts.runBuild>>;
        try {
          result = await manuscripts.runBuild(project.id, project.path, { document: doc, rebuild, wait });
        } catch (error) {
          const code = (error as { code?: string })?.code;
          if (code === 'BUILD_TIMEOUT') {
            throw new CliRpcError({ code: 'BUILD_TIMEOUT', message: (error as Error).message, retryable: true, exitCode: CLI_EXIT.RUNTIME });
          }
          throw error;
        }
        if (wait && result?.status === 'failed') {
          throw new CliRpcError({
            code: 'BUILD_FAILED',
            message: result.error || 'The manuscript failed to compile.',
            hint: 'Run `papilot build problems` to inspect structured compiler errors.',
            details: {
              document: doc ?? null,
              key: result.key,
              problems: result.problemsSummary,
            },
            nextArgs: ['build', 'problems'],
            exitCode: CLI_EXIT.RUNTIME,
          });
        }
        return {
          document: doc ?? null,
          status: result?.status ?? 'idle',
          key: result?.key ?? null,
          pdfPath: result?.pdf ?? null,
          pageCount: result?.pages ?? null,
          builtAt: result?.builtAt ?? null,
          problems: result?.problemsSummary ?? { errors: 0, warnings: 0, minor: 0 },
          error: result?.error ?? null,
        };
      }

      if (method === 'build.locate') {
        const cached = manuscripts.cachedBuild(project.id, doc);
        if (!cached?.key || !cached.pdf) {
          throw new CliRpcError({
            code: 'STALE_BUILD',
            message: 'No compiled build is available for this document yet.',
            hint: 'Run `papilot build run --wait` before locating source or PDF positions.',
            retryable: true,
            nextArgs: ['build', 'run', '--wait'],
            exitCode: CLI_EXIT.CONFLICT,
          });
        }
        const hasSourceQuery = typeof params.file === 'string' && typeof params.line === 'number';
        const hasPdfQuery = typeof params.page === 'number';
        if (hasSourceQuery === hasPdfQuery) {
          throw new CliRpcError({
            code: 'INVALID_ARGS',
            message: 'Provide either (--file and --line) or (--page), not both.',
            exitCode: CLI_EXIT.USAGE,
          });
        }
        const isMarkdown = MARKDOWN_FILE.test(cached.pdf);
        if (hasSourceQuery) {
          const file = String(params.file);
          const line = Number(params.line);
          if (isMarkdown) {
            throw new CliRpcError({
              code: 'LOCATE_UNSUPPORTED',
              message: 'Source-to-PDF page location is not supported for Markdown documents (Markdown has no compiled PDF pages).',
              exitCode: CLI_EXIT.RUNTIME,
            });
          }
          const pages = await manuscripts.sourcePages(project.id, file, [line], doc);
          if (!pages || !pages.length) {
            throw new CliRpcError({
              code: 'NO_MATCH',
              message: `No compiled PDF location matched ${file}:${line}.`,
              details: { buildKey: cached.key, file, line },
              exitCode: CLI_EXIT.RUNTIME,
            });
          }
          return { method: 'synctex' as const, buildKey: cached.key, document: doc ?? null, file, line, pages };
        }
        const page = Number(params.page);
        if (isMarkdown) {
          throw new CliRpcError({
            code: 'LOCATE_UNSUPPORTED',
            message: 'PDF page-to-source location is not supported for Markdown documents.',
            exitCode: CLI_EXIT.RUNTIME,
          });
        }
        const x = typeof params.x === 'number' ? params.x : 0.5;
        const y = typeof params.y === 'number' ? params.y : 0.5;
        const rect: [number, number, number, number] = [Math.max(0, x - 0.02), Math.max(0, y - 0.01), Math.min(1, x + 0.02), Math.min(1, y + 0.01)];
        const located = await manuscripts.locate(project.id, cached.key, page - 1, rect, [rect], '', undefined, { point: true });
        if (!located.source) {
          throw new CliRpcError({
            code: 'NO_MATCH',
            message: `Could not map PDF page ${page} (${x}, ${y}) back to a source line.`,
            details: { buildKey: cached.key, page },
            exitCode: CLI_EXIT.RUNTIME,
          });
        }
        return {
          method: 'synctex' as const,
          buildKey: cached.key,
          document: doc ?? null,
          page,
          source: located.source,
          quote: located.quote,
        };
      }

      if (method === 'pdf.search') {
        const query = String(params.query || '');
        const page = typeof params.page === 'number' ? params.page : undefined;
        let expectedKey: string | undefined;
        let numericCursor = 0;
        if (typeof params.cursor === 'string') {
          const decoded = decodeCursor<{ k: string; c: number; q: string; p?: number }>(params.cursor);
          if (decoded.q !== query || decoded.p !== page) {
            throw new CliRpcError({ code: 'INVALID_ARGS', message: 'Cursor does not match this query/page.', exitCode: CLI_EXIT.USAGE });
          }
          expectedKey = decoded.k;
          numericCursor = decoded.c;
        }
        try {
          const { key, document: pdfDoc, snapshot } = checkout.mismatch
            ? await paperTools.cachedSnapshotFor(project.id, doc, expectedKey)
            : await paperTools.snapshotFor(ctx, expectedKey);
          const result = searchPaper(snapshot, query, numericCursor, page);
          const next = result.nextCursor !== null ? encodeCursor({ k: key, c: result.nextCursor, q: query, ...(page !== undefined ? { p: page } : {}) }) : null;
          return {
            ...checkoutMeta,
            document: pdfDoc ?? doc ?? null,
            key,
            matches: result.matches.map(m => ({
              anchor: encodeAnchor({ document: pdfDoc ?? doc ?? null, key, start: m.start, end: m.end }),
              page: m.page,
              start: m.start,
              end: m.end,
              text: m.text,
            })),
            next,
            nextArgs: next ? ['pdf', 'search', query, ...(page !== undefined ? ['--page', String(page)] : []), '--cursor', next] : null,
          };
        } catch (error) { mapPaperToolError(error); }
      }

      if (method === 'pdf.read') {
        let expectedKey: string | undefined;
        let start: string | undefined;
        let offset = 0;
        let page = typeof params.page === 'number' ? params.page : undefined;
        if (typeof params.cursor === 'string') {
          const decoded = decodeCursor<{ k: string; s?: string; o?: number; p?: number }>(params.cursor);
          expectedKey = decoded.k;
          start = decoded.s;
          offset = decoded.o ?? 0;
          page = decoded.p;
        } else if (typeof params.anchor === 'string') {
          const decoded = decodeAnchor(params.anchor);
          expectedKey = decoded.key;
          start = decoded.start;
        }
        try {
          const { key, document: pdfDoc, snapshot } = checkout.mismatch
            ? await paperTools.cachedSnapshotFor(project.id, doc, expectedKey)
            : await paperTools.snapshotFor(ctx, expectedKey);
          const result = readPaper(snapshot, start, offset, page);
          const next = result.next ? encodeCursor({ k: key, s: result.next.start, o: result.next.offset, ...(result.next.page !== undefined ? { p: result.next.page } : {}) }) : null;
          return {
            ...checkoutMeta,
            document: pdfDoc ?? doc ?? null,
            key,
            lines: result.lines.map(line => ({
              anchor: encodeAnchor({ document: pdfDoc ?? doc ?? null, key, start: line.id, end: line.id }),
              id: line.id,
              page: line.page,
              text: line.text,
              ...(line.offset ? { offset: line.offset } : {}),
            })),
            next,
            nextArgs: next ? ['pdf', 'read', '--cursor', next] : null,
          };
        } catch (error) { mapPaperToolError(error); }
      }

      if (method === 'notes.list') {
        const inDocument = await noteDocumentFilter(project.path, doc, { readOnly: checkout.mismatch });
        const includeDeleted = params.includeDeleted === true;
        const includeSent = params.includeSent === true;
        const showAll = params.all === true;
        const onlyResolved = params.resolved === true;
        const filterGroup = typeof params.group === 'string' ? params.group : null;
        if (filterGroup && !NOTE_GROUPS.includes(filterGroup as (typeof NOTE_GROUPS)[number])) {
          throw new CliRpcError({ code: 'INVALID_ARGS', message: `Invalid --group "${filterGroup}".`, exitCode: CLI_EXIT.USAGE });
        }
        const filterFile = typeof params.file === 'string' ? params.file.replace(/\\/g, '/') : null;

        let rawNotes = store.annotations(project.id, includeDeleted).filter(note => !isTaskReviewNote(note) && inDocument(note));
        // Reanchor active manuscript notes (zero DB writeback in mismatch mode).
        const activeUnsent = rawNotes.filter(note => note.deletedAt === undefined && !note.taskId);
        if (activeUnsent.length) {
          const placed = await reanchorProjectNotes(project, sessionId, doc, activeUnsent, !checkout.mismatch);
          const placedById = new Map(placed.map(n => [n.id, n]));
          rawNotes = rawNotes.map(n => placedById.get(n.id) ?? n);
        }

        const cached = manuscripts.cachedBuild(project.id, doc);
        const currentKey = cached?.key ?? null;

        const filtered = rawNotes.filter(note => {
          if (!includeDeleted && note.deletedAt !== undefined) return false;
          if (!includeSent && note.taskId) return false;
          if (!showAll) {
            if (onlyResolved && !note.resolution) return false;
            if (!onlyResolved && note.resolution) return false;
          }
          if (filterGroup && (note.group ? canonicalGroup(note.group) : null) !== filterGroup) return false;
          if (filterFile && note.source?.file.replace(/\\/g, '/') !== filterFile) return false;
          return true;
        });

        const listFp = fingerprint({
          doc: doc ?? null,
          includeDeleted,
          includeSent,
          showAll,
          onlyResolved,
          filterGroup,
          filterFile,
          items: filtered.map(n => [n.id, annotationContentRevision(n, doc ?? null)]),
        });

        let startIndex = 0;
        if (typeof params.cursor === 'string') {
          const decoded = decodeCursor<{ i: number; fp?: string }>(params.cursor);
          if (decoded.fp && decoded.fp !== listFp) {
            throw new CliRpcError({
              code: 'STALE_REVISION',
              message: 'The notes list changed since this cursor was issued.',
              hint: 'Re-run `papilot notes list` from the start without --cursor.',
              retryable: true,
              nextArgs: ['notes', 'list'],
              exitCode: CLI_EXIT.CONFLICT,
            });
          }
          startIndex = typeof decoded.i === 'number' && decoded.i >= 0 ? decoded.i : 0;
        }
        const items: ReturnType<typeof formatCliNote>[] = [];
        let index = startIndex;
        let size = 0;
        for (; index < filtered.length; index++) {
          const item = formatCliNote(filtered[index], currentKey, doc ?? null);
          const length = JSON.stringify(item).length;
          if (items.length && (size + length > BUDGET || items.length >= 20)) break;
          items.push(item);
          size += length;
        }
        const next = index < filtered.length ? encodeCursor({ i: index, fp: listFp }) : null;
        const filterArgs: string[] = [];
        if (showAll) filterArgs.push('--all');
        else if (onlyResolved) filterArgs.push('--resolved');
        if (includeSent) filterArgs.push('--include-sent');
        if (includeDeleted) filterArgs.push('--include-deleted');
        if (filterGroup) filterArgs.push('--group', filterGroup);
        if (filterFile) filterArgs.push('--file', filterFile);
        return {
          ...checkoutMeta,
          document: doc ?? null,
          buildKey: currentKey,
          total: filtered.length,
          notes: items,
          next,
          nextArgs: next ? ['notes', 'list', ...filterArgs, '--cursor', next] : null,
        };
      }

      if (method === 'notes.show') {
        const id = String(params.id || '');
        const inDocument = await noteDocumentFilter(project.path, doc, { readOnly: checkout.mismatch });
        let note = store.findAnnotation(project.id, id);
        if (!note || isTaskReviewNote(note) || !inDocument(note)) {
          throw new CliRpcError({ code: 'NOT_FOUND', message: `Note "${id}" was not found in this document.`, exitCode: CLI_EXIT.RUNTIME });
        }
        if (note.deletedAt === undefined && !note.taskId) {
          const [placed] = await reanchorProjectNotes(project, sessionId, doc, [note], !checkout.mismatch);
          if (placed) note = placed;
        }
        const contentRev = annotationContentRevision(note, doc ?? null);
        const offset = typeof params.offset === 'number' ? params.offset : 0;
        if (params.rev !== undefined && params.rev !== contentRev) {
          throw new CliRpcError({ code: 'STALE_REVISION', message: 'This note changed since it was last read.', hint: 'Read the note again without --rev.', retryable: true, exitCode: CLI_EXIT.CONFLICT });
        }
        if (offset > 0 && params.rev !== contentRev) {
          throw new CliRpcError({ code: 'INVALID_ARGS', message: 'Provide --rev matching contentRevision when reading with --offset > 0.', exitCode: CLI_EXIT.USAGE });
        }
        if (offset < 0 || offset > note.comment.length) {
          throw new CliRpcError({ code: 'INVALID_ARGS', message: 'Invalid comment offset.', exitCode: CLI_EXIT.USAGE });
        }
        const cached = manuscripts.cachedBuild(project.id, doc);
        const chunk = note.comment.slice(offset, offset + BUDGET);
        const nextOffset = offset + chunk.length < note.comment.length ? offset + chunk.length : null;
        return {
          ...checkoutMeta,
          ...formatCliNote(note, cached?.key ?? null, doc ?? null),
          quote: note.quote,
          comment: chunk,
          offset,
          next: nextOffset !== null ? { id: note.id, rev: contentRev, offset: nextOffset } : null,
          nextArgs: nextOffset !== null ? ['notes', 'show', note.id, '--rev', contentRev, '--offset', String(nextOffset)] : null,
        };
      }

      if (method === 'notes.add') {
        const anchor = decodeAnchor(String(params.anchor || ''));
        if (anchor.document && doc && anchor.document !== doc) {
          throw new CliRpcError({
            code: 'STALE_PDF',
            message: `Anchor belongs to document "${anchor.document}", not "${doc}".`,
            hint: 'Pass matching --doc or search the active document again.',
            retryable: true,
            exitCode: CLI_EXIT.CONFLICT,
          });
        }
        try {
          const created = await paperTools.callContext(ctx, 'annotation_create', {
            key: anchor.key,
            start: anchor.start,
            end: anchor.end,
            requestId: String(params.requestId),
            ...(params.comment !== undefined ? { comment: params.comment } : {}),
            ...(params.group !== undefined ? { group: params.group } : {}),
            ...(params.stamp !== undefined ? { stamp: params.stamp } : {}),
          });
          deps.onManuscriptNotesChanged?.();
          manuscripts.emit('change');
          const saved = store.findAnnotation(project.id, (created as { id: string }).id);
          const cached = manuscripts.cachedBuild(project.id, doc);
          return { note: saved ? formatCliNote(saved, cached?.key ?? null, doc ?? null) : created };
        } catch (error) { mapPaperToolError(error); }
      }

      if (method === 'notes.resolve' || method === 'notes.unresolve') {
        const id = String(params.id || '');
        const rev = String(params.rev || '');
        const inDocument = await noteDocumentFilter(project.path, doc);
        const buildCheck = method === 'notes.resolve'
          ? await manuscripts.isBuildCurrent(project.id, project.path, doc)
          : { current: false, key: manuscripts.cachedBuild(project.id, doc)?.key ?? null };
        // Synchronous read -> validate -> write with no await in between.
        const current = store.findAnnotation(project.id, id);
        if (!current || isTaskReviewNote(current) || !inDocument(current)) {
          throw new CliRpcError({ code: 'NOT_FOUND', message: `Note "${id}" was not found in this document.`, exitCode: CLI_EXIT.RUNTIME });
        }
        if (current.deletedAt !== undefined) {
          throw new CliRpcError({ code: 'CONFLICT', message: 'Cannot resolve or unresolve a deleted note.', exitCode: CLI_EXIT.CONFLICT });
        }
        if (current.taskId || workspace.annotationSending(current.id)) {
          throw new CliRpcError({ code: 'CONFLICT', message: 'This note has already been sent to a Papilot task and cannot be resolved via CLI.', exitCode: CLI_EXIT.CONFLICT });
        }
        if (annotationContentRevision(current, doc ?? null) !== rev) {
          throw new CliRpcError({
            code: 'STALE_REVISION',
            message: 'This note changed since it was last read.',
            hint: 'Run `papilot notes list` to get the latest contentRevision.',
            retryable: true,
            nextArgs: ['notes', 'list'],
            exitCode: CLI_EXIT.CONFLICT,
          });
        }
        if (method === 'notes.resolve') {
          const buildKey = buildCheck.current ? buildCheck.key : null;
          const noteText = typeof params.note === 'string' && params.note.trim() ? params.note.trim().slice(0, 1000) : undefined;
          const commit = typeof params.commit === 'string' && params.commit.trim() ? params.commit.trim().slice(0, 64) : undefined;
          const saved = store.saveAnnotation({
            ...current,
            resolution: {
              actor: 'cli',
              at: Date.now(),
              buildKey,
              ...(commit ? { commit } : {}),
              ...(noteText ? { note: noteText } : {}),
            },
          });
          deps.onManuscriptNotesChanged?.();
          manuscripts.emit('change');
          return {
            resolved: true,
            buildVerified: buildCheck.current,
            note: formatCliNote(saved, buildCheck.key, doc ?? null),
          };
        } else {
          const { resolution: _, ...reopened } = current;
          const saved = current.resolution ? store.saveAnnotation(reopened) : current;
          deps.onManuscriptNotesChanged?.();
          manuscripts.emit('change');
          return {
            resolved: false,
            note: formatCliNote(saved, buildCheck.key, doc ?? null),
          };
        }
      }

      if (method === 'library.list') {
        const works = await library.works(project.id);
        const fp = fingerprint(works.map(w => [w.key, w.pdfHash ?? w.pdf]));
        let cursor = 0;
        if (typeof params.cursor === 'string') {
          const decoded = decodeCursor<{ i: number; fp?: string }>(params.cursor);
          if (decoded.fp && decoded.fp !== fp) {
            throw new CliRpcError({ code: 'STALE_REVISION', message: 'The library changed since this cursor was issued.', hint: 'Re-run `papilot library list` without --cursor.', retryable: true, nextArgs: ['library', 'list'], exitCode: CLI_EXIT.CONFLICT });
          }
          cursor = decoded.i;
        }
        try {
          const res = await paperTools.callContext(ctx, 'library_list', { cursor }) as { works: { key: string }[]; total: number; withPdf: number; nextCursor: number | null };
          const hashByKey = new Map(works.map(w => [w.key, w.pdfHash ?? null]));
          const next = res.nextCursor !== null ? encodeCursor({ i: res.nextCursor, fp }) : null;
          return {
            ...checkoutMeta,
            works: res.works.map(w => ({ ...w, ...(hashByKey.get(w.key) ? { pdfHash: hashByKey.get(w.key) } : {}) })),
            total: res.total,
            withPdf: res.withPdf,
            next,
            nextArgs: next ? ['library', 'list', '--cursor', next] : null,
          };
        } catch (error) { mapPaperToolError(error); }
      }

      if (method === 'library.search') {
        const query = String(params.query || '');
        const key = typeof params.key === 'string' ? params.key : undefined;
        let innerCursor: string | undefined;
        if (typeof params.cursor === 'string') {
          const decoded = decodeCursor<{ c: string; q: string; k?: string }>(params.cursor);
          if (decoded.q !== query || decoded.k !== key) {
            throw new CliRpcError({ code: 'INVALID_ARGS', message: 'Cursor does not match this library search query/key.', exitCode: CLI_EXIT.USAGE });
          }
          innerCursor = decoded.c;
        }
        try {
          const res = await paperTools.callContext(ctx, 'library_search', {
            query,
            ...(key ? { key } : {}),
            ...(innerCursor ? { cursor: innerCursor } : {}),
          }) as { matches: unknown[]; nextCursor: string | null; withoutPdf: number };
          const next = res.nextCursor !== null ? encodeCursor({ c: res.nextCursor, q: query, ...(key ? { k: key } : {}) }) : null;
          return {
            ...checkoutMeta,
            matches: res.matches,
            withoutPdf: res.withoutPdf,
            next,
            nextArgs: next ? ['library', 'search', query, ...(key ? ['--key', key] : []), '--cursor', next] : null,
          };
        } catch (error) { mapPaperToolError(error); }
      }

      if (method === 'library.read') {
        const key = String(params.key || '');
        let start = typeof params.anchor === 'string' ? params.anchor : undefined;
        let page = typeof params.page === 'number' ? params.page : undefined;
        let offset = 0;
        if (typeof params.cursor === 'string') {
          const decoded = decodeCursor<{ k: string; s?: string; o?: number; p?: number }>(params.cursor);
          if (decoded.k !== key) throw new CliRpcError({ code: 'INVALID_ARGS', message: 'Cursor belongs to another citekey.', exitCode: CLI_EXIT.USAGE });
          start = decoded.s;
          offset = decoded.o ?? 0;
          page = decoded.p;
        }
        try {
          const res = await paperTools.callContext(ctx, 'library_read', {
            key,
            ...(start ? { start } : {}),
            ...(page !== undefined ? { page } : {}),
            ...(offset ? { offset } : {}),
          }) as { key: string; lines: unknown[]; next: { start: string; offset: number; page?: number } | null };
          const next = res.next ? encodeCursor({ k: key, s: res.next.start, o: res.next.offset, ...(res.next.page !== undefined ? { p: res.next.page } : {}) }) : null;
          return {
            ...checkoutMeta,
            key,
            lines: res.lines,
            next,
            nextArgs: next ? ['library', 'read', key, '--cursor', next] : null,
          };
        } catch (error) { mapPaperToolError(error); }
      }

      if (method === 'citations.list') {
        const key = typeof params.key === 'string' ? params.key : undefined;
        const unchecked = params.unchecked === true;
        const [allSentences, works] = await Promise.all([library.citations(project.id), library.works(project.id)]);
        const hashByKey = new Map(works.map(w => [w.key, w.pdfHash ?? null]));
        const hasPdf = new Map(works.map(w => [w.key, w.pdf]));
        const filteredSentences = allSentences.filter(s => {
          if (key && !s.keys.includes(key)) return false;
          if (unchecked && !s.keys.some(k => hasPdf.get(k) && (!s.findings[k] || s.findings[k].stale))) return false;
          return true;
        });
        const fp = fingerprint({
          key: key ?? null,
          unchecked,
          items: filteredSentences.map(s => [s.id, s.keys.map(k => [k, s.findings[k]?.verdict ?? null, Boolean(s.findings[k]?.stale)])]),
        });
        let cursor = 0;
        if (typeof params.cursor === 'string') {
          const decoded = decodeCursor<{ i: number; k?: string; u?: boolean; fp?: string }>(params.cursor);
          if (decoded.k !== key || Boolean(decoded.u) !== unchecked) {
            throw new CliRpcError({ code: 'INVALID_ARGS', message: 'Cursor does not match this citations query.', exitCode: CLI_EXIT.USAGE });
          }
          if (decoded.fp && decoded.fp !== fp) {
            throw new CliRpcError({ code: 'STALE_SENTENCE', message: 'Citing sentences changed since this cursor was issued.', hint: 'Re-run `papilot citations list` without --cursor.', retryable: true, nextArgs: ['citations', 'list'], exitCode: CLI_EXIT.CONFLICT });
          }
          cursor = decoded.i;
        }
        try {
          const res = await paperTools.callContext(ctx, 'citations_list', {
            cursor,
            ...(key ? { key } : {}),
            ...(unchecked ? { unchecked: true } : {}),
          }) as { sentences: { works: { key: string; pdf: boolean }[] }[]; total: number; nextCursor: number | null };
          const next = res.nextCursor !== null ? encodeCursor({ i: res.nextCursor, fp, ...(key ? { k: key } : {}), ...(unchecked ? { u: true } : {}) }) : null;
          return {
            ...checkoutMeta,
            sentences: res.sentences.map(s => ({
              ...s,
              works: s.works.map(w => ({ ...w, ...(hashByKey.get(w.key) ? { pdfHash: hashByKey.get(w.key) } : {}) })),
            })),
            total: res.total,
            next,
            nextArgs: next ? ['citations', 'list', ...(key ? ['--key', key] : []), ...(unchecked ? ['--unchecked'] : []), '--cursor', next] : null,
          };
        } catch (error) { mapPaperToolError(error); }
      }

      if (method === 'citations.record') {
        const id = String(params.id || '');
        const key = String(params.key || '');
        const verdict = String(params.verdict || '');
        const note = String(params.note || '');
        const expectedPdfHash = typeof params.pdfHash === 'string' && params.pdfHash.trim() ? params.pdfHash.trim() : undefined;
        const evidence = Array.isArray(params.evidence) ? params.evidence as { start: string; end: string }[] : [];
        if (evidence.some(item => !item || typeof item !== 'object' || typeof item.start !== 'string' || typeof item.end !== 'string')) {
          throw new CliRpcError({ code: 'INVALID_ARGS', message: 'evidence must be a list of { start, end } line anchors.', exitCode: CLI_EXIT.USAGE });
        }
        // Re-validate sentence identity before recording, and pass expectedPdfHash all the way
        // into library.record/recordCitation so PDF hash is verified before AND after text extraction.
        const currentSentences = await library.citations(project.id);
        const targetSentence = currentSentences.find(s => s.id === id);
        if (!targetSentence) {
          throw new CliRpcError({
            code: 'STALE_SENTENCE',
            message: `Citing sentence "${id}" no longer matches the current paper text.`,
            hint: 'Run `papilot citations list` to refresh sentence IDs after editing the manuscript.',
            retryable: true,
            nextArgs: ['citations', 'list'],
            exitCode: CLI_EXIT.CONFLICT,
          });
        }
        try {
          const finding = await library.record(project.id, {
            id,
            key,
            verdict,
            evidence,
            note,
            ...(expectedPdfHash ? { expectedPdfHash } : {}),
          });
          return {
            recorded: true,
            verdict: finding.verdict,
            pdfHash: finding.pdf,
            evidence: finding.evidence.map(item => ({ page: item.page, quote: item.quote.length > 400 ? item.quote.slice(0, 400) + '…' : item.quote })),
          };
        } catch (error) {
          const code = (error as { code?: string })?.code;
          if (code === 'STALE_PDF') {
            throw new CliRpcError({
              code: 'STALE_PDF',
              message: (error as Error).message,
              hint: `Search \`papilot library search --key ${key}\` again to get fresh line anchors.`,
              retryable: true,
              exitCode: CLI_EXIT.CONFLICT,
            });
          }
          mapPaperToolError(error);
        }
      }

      if (method === 'memory.list') {
        try {
          const res = await paperTools.callContext(ctx, 'memory_list', {}) as { memory: unknown[] };
          return { ...checkoutMeta, scopes: ['paper', 'shared'], memory: res.memory };
        } catch (error) { mapPaperToolError(error); }
      }

      if (method === 'diff.status') {
        const status = await changes.statusForCli(project.id, project.path, doc);
        return {
          ...status,
          url: uiOrigin,
        };
      }

      if (method === 'diff.build') {
        const wait = params.wait === true;
        await syncDocSafely();
        let status: Awaited<ReturnType<typeof changes.buildForCli>>;
        try {
          status = await changes.buildForCli(project.id, project.path, wait, doc);
        } catch (error) {
          if ((error as { code?: string })?.code === 'BUILD_TIMEOUT') {
            throw new CliRpcError({ code: 'BUILD_TIMEOUT', message: (error as Error).message, retryable: true, exitCode: CLI_EXIT.RUNTIME });
          }
          throw error;
        }
        if (wait && status.state === 'build_failed') {
          throw new CliRpcError({
            code: 'BUILD_FAILED',
            message: status.error || 'The comparison could not be built.',
            details: { ...status, url: uiOrigin },
            exitCode: CLI_EXIT.RUNTIME,
          });
        }
        return {
          ...status,
          url: uiOrigin,
        };
      }

      if (method === 'diff.open') {
        const url = uiOrigin;
        let opened = false;
        if (params.noBrowser !== true) {
          const opener = deps.openUrl ?? openHostUrl;
          opened = await opener(url).catch(() => false);
        }
        return { url, opened };
      }

      throw new CliRpcError({ code: 'UNKNOWN_METHOD', message: `Unhandled CLI RPC method: ${method}.`, exitCode: CLI_EXIT.USAGE });
    });
  };
}
