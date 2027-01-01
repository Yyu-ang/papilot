import fs from 'node:fs';
import type { Store } from './store.ts';
import type { Workspace } from './workspace.ts';
import type { Manuscripts } from './manuscript.ts';
import { gitDiff, gitStatus } from './manuscript.ts';
import { locateSource, placeSource, readFile, saveSource } from './manuscript-source.ts';
import { annotationContentRevision, annotationRevision, searchPaper } from './paper-tools.ts';
import type { ReviewSnapshot } from './ai-review.ts';
import { isTaskReviewNote, type Annotation, type GitDiffScope } from '../shared.ts';
import type { RemoteSession } from './remote-session-store.ts';
import { RemoteWorkspace, WORKSPACE_TOOLS, WorkspaceToolError } from './remote-workspace.ts';
import { FIGURE_DEFAULT_DPI, FIGURE_MAX_DPI, FIGURE_MIN_DPI, FigurePreviewError, previewFigure, type FigureCrop, type FigurePreview } from './figure-preview.ts';

// The remote MCP endpoint lets a cloud model work on one paper the way a local
// agent does: read the compiled PDF and its LaTeX source, write the source with
// an optimistic revision lock, place passages back in the PDF, compile to
// verify, and inspect Git. Capabilities belong to a long-lived bearer session
// scoped to a project, not to one task turn like the stdio bridge.

export type SerialGit = <T>(projectId: string, run: () => Promise<T>) => Promise<T>;

export interface RemoteMcpDeps {
  store: Store;
  workspace: Workspace;
  manuscripts: Manuscripts;
  serialGit: SerialGit;
  version: string;
  /** Refuses source writes, for a read-only connector. */
  readOnly?: boolean;
  /** Append-only JSONL trail of every mutation, for review and forensics. */
  auditLog?: string;
}

export class RemoteToolError extends Error {
  constructor(message: string, readonly next?: string) {
    super(message);
  }
}

const BUDGET = 200_000;
const BATCH_LIMIT = 20;
const TEXT_LIMIT = 200_000;
const truncated = (text: string) => text.length > TEXT_LIMIT ? { text: text.slice(0, TEXT_LIMIT), truncated: true } : { text, truncated: false };
const str = (value: unknown, name: string, max = 4096) => {
  if (typeof value !== 'string' || !value.trim()) throw new RemoteToolError(`Provide a nonempty ${name}.`);
  return value.slice(0, max);
};
const projectOf = (deps: RemoteMcpDeps, session: RemoteSession, value: unknown) => {
  const id = typeof value === 'string' ? value : '';
  if (!id) throw new RemoteToolError('Provide the projectId.');
  if (!session.projectIds.includes(id)) throw new RemoteToolError('This session is limited to the configured workspace roots.');
  try { return deps.store.project(id); } catch { throw new RemoteToolError(`No project has the ID ${id}.`); }
};
export interface ToolFailure {
  at: number;
  tool: string;
  step: string;
  cause: string;
  next: string;
  message: string;
}

export interface ToolHealth {
  ok: boolean;
  lastSuccessAt: number | null;
  lastError: ToolFailure | null;
  consecutiveFailures: number;
  totalCalls: number;
  totalFailures: number;
}

// The middleware's own messages can name absolute paths or quote raw Git output,
// so client-facing reasons keep only safe text while the audit trail has the raw cause.
const safeCause = (message: string) => {
  const cleaned = message
    .replace(/\b[A-Za-z]:\\[^\s"'`<>]+/g, '<path>')
    .replace(/(^|\s)\/(?:[^\s"'`<>]+\/)*[^\s"'`<>]+/g, '$1<path>')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned ? cleaned.slice(0, 500) : 'Unknown error.';
};
const stepFor = (tool: string) => {
  if (tool === 'project_list') return 'list projects';
  if (tool === 'source_read') return 'read source file';
  if (tool === 'source_write' || tool === 'source_replace') return 'save source file';
  if (tool === 'compile') return 'compile paper';
  if (tool === 'figure_preview') return 'preview figure';
  if (tool === 'paper_search' || tool === 'source_locate' || tool === 'source_place') return 'search the paper';
  if (tool.startsWith('annotation')) return 'update annotations';
  if (tool.startsWith('git')) return 'read git state';
  if (tool.startsWith('fs_')) return 'workspace file operation';
  if (tool.startsWith('exec')) return 'run command';
  return 'validate tool request';
};
export const describeToolFailure = (tool: string, error: unknown): ToolFailure => {
  const now = Date.now();
  const status = (error as { statusCode?: unknown } | null)?.statusCode;
  const raw = error instanceof Error ? error.message : String(error);
  let step = stepFor(tool), cause: string, next: string;
  if (status === 409) {
    step = 'save source file';
    cause = 'The file changed since it was read.';
    next = 'Run source_read again and retry with the new revision.';
  } else if (status === 404 || (error as { code?: unknown } | null)?.code === 'ENOENT') {
    step = tool === 'source_read' ? 'read source file' : step;
    const safe = safeCause(raw);
    cause = safe === 'Unknown error.' ? 'The requested file or project was not found.' : safe;
    next = 'Call project_list and fs_list to confirm the project ID and file path, then retry.';
  } else if (error instanceof RemoteToolError) {
    cause = safeCause(raw);
    next = error.next ?? (tool === 'project_list' ? 'Retry project_list; if it fails again, reopen the remote MCP connection.' : 'Fix the tool arguments and retry; call project_list to list valid project IDs.');
  } else {
    cause = safeCause(raw);
    next = 'Retry the call once. If it still fails, open Settings > Connections > Remote MCP to see this failure and check the Papilot log.';
  }
  const message = `Papilot could not complete ${tool || 'this tool call'} at step "${step}": ${cause} Next: ${next}`;
  return { at: now, tool: tool || 'unknown', step, cause, next, message };
};
export const toolFailureMessage = (tool: string, error: unknown) => describeToolFailure(tool, error).message;

interface ToolDef { name: string; description: string; inputSchema: Record<string, unknown> }

const object = (properties: Record<string, unknown>, required: string[]) => ({ type: 'object', additionalProperties: false, properties, required });
const string = { type: 'string' };
const integer = { type: 'integer', minimum: 0 };
const rect = { type: 'array', items: { type: 'number', minimum: 0, maximum: 1 }, minItems: 4, maxItems: 4 };

const PAPER_TOOLS: ToolDef[] = [
  { name: 'project_list', description: 'List the papers this remote session may work on.', inputSchema: object({}, []) },
  { name: 'compile', description: 'Compile the paper (or report its current build) and return the build key, status and problems. Rebuild to verify edits. Returns a key that paper_search needs.', inputSchema: object({ projectId: string, document: string, rebuild: { type: 'boolean' } }, ['projectId']) },
  { name: 'paper_search', description: 'Search the compiled manuscript PDF for literal text (case insensitive, across line breaks). Returns small excerpts with page and line anchors; pass the returned cursor to continue.', inputSchema: object({ projectId: string, query: string, document: string, cursor: integer, page: { ...integer, minimum: 1 } }, ['projectId', 'query']) },
  { name: 'source_read', description: 'Read a LaTeX or Markdown source file of the paper as it is on disk now, with its revision hash for a safe later write.', inputSchema: object({ projectId: string, file: string }, ['projectId', 'file']) },
  { name: 'source_write', description: 'Replace a whole source file, which must still be at the given revision. Gives the paper one Git write at a time and keeps a draft on conflict. Repeat the same id to retry safely.', inputSchema: object({ projectId: string, file: string, text: string, revision: string, id: string }, ['projectId', 'file', 'text', 'revision', 'id']) },
  { name: 'source_replace', description: 'Replace the zero-based line range [start, end) of a source file with newText while it is still at the given revision. This is the surgical edit for a few lines; it takes the same Git write and retry ledger as source_write.', inputSchema: object({ projectId: string, file: string, start: integer, end: integer, newText: string, revision: string, id: string }, ['projectId', 'file', 'start', 'end', 'newText', 'revision', 'id']) },
  { name: 'source_locate', description: 'Find the source lines a passage of the compiled PDF came from, as they are on disk now. Needs the build key from compile and the page (0-based) and box fractions of the passage.', inputSchema: object({ projectId: string, key: string, page: integer, rect, rects: { type: 'array', items: rect }, quote: string }, ['projectId', 'key', 'page', 'rect']) },
  { name: 'source_place', description: 'Find where a range of source lines is printed in the compiled PDF, as a page and box for a mark or annotation.', inputSchema: object({ projectId: string, key: string, file: string, start: integer, end: integer, near: integer }, ['projectId', 'key', 'file', 'start', 'end']) },
  { name: 'annotations_list', description: 'List the paper\'s unresolved manuscript notes with their current revisions, newest changes first. Resolved notes are hidden unless includeResolved is true; deleted notes need includeDeleted. After you edit the paper to address a note, you MUST call annotation_resolve for that note before finishing, so it leaves this list.', inputSchema: object({ projectId: string, includeDeleted: { type: 'boolean' }, includeResolved: { type: 'boolean' } }, ['projectId']) },
  { name: 'annotation_resolve', description: 'Mark a manuscript note resolved after you have edited the paper to address it. You MUST call this for every note you fixed, before reporting the work done: a fixed note left unresolved stays on the author\'s list as if untouched. Resolving only marks the note handled and hides it from annotations_list; it never deletes it, and annotation_unresolve (or the author in Papilot) can bring it back. Supply the note ID and its current revision from annotations_list; optional note briefly says what you changed, optional commit names the commit that carries the fix. Do not resolve a note you have not actually addressed; leave it listed and tell the author why.', inputSchema: object({ projectId: string, id: string, revision: string, note: string, commit: string }, ['projectId', 'id', 'revision']) },
  { name: 'annotation_unresolve', description: 'Bring a resolved manuscript note back onto the unresolved list, undoing annotation_resolve. Supply the note ID and its current revision from annotations_list with includeResolved: true.', inputSchema: object({ projectId: string, id: string, revision: string }, ['projectId', 'id', 'revision']) },
  { name: 'git_status', description: 'Show the paper repository\'s branch, ahead/behind counts and uncommitted files.', inputSchema: object({ projectId: string }, ['projectId']) },
  { name: 'git_diff', description: 'Show a file\'s uncommitted diff against its last commit, staged or unstaged.', inputSchema: object({ projectId: string, file: string, scope: { type: 'string', enum: ['all', 'staged', 'unstaged'] } }, ['projectId', 'file']) },
  {
    name: 'figure_preview',
    description: 'Preview a figure from the project or a compiled manuscript page as an MCP image. Pass file (relative to the project root) for a PDF, PNG, JPEG or SVG; omit file to preview the compiled manuscript PDF, optionally selecting document (run compile first). page is 1-based and PDF-only (default 1). dpi is the PDF render resolution from 36 to 300 (default 144). crop is [left, top, right, bottom] as normalized 0-1 fractions of the page with the origin at the top left, PDF-only. PDF pages are automatically downsampled to at most 2048 pixels on the longest side and 3.5 MB; PNG and JPEG over either limit are rejected. SVG is returned as image/svg+xml (not rasterized) and capped at 3.5 MB. Returns an image content block (mimeType and base64 data) plus text and structured metadata.',
    inputSchema: object({
      projectId: string,
      file: { type: 'string', description: 'Figure path relative to the project root inside the project (PDF, PNG, JPEG or SVG). Omit to preview the compiled manuscript PDF.' },
      document: { type: 'string', description: 'Manuscript document to use when file is omitted (optional; defaults to the current document).' },
      page: { type: 'integer', minimum: 1, description: '1-based PDF page number (default 1). PDF only.' },
      dpi: { type: 'number', minimum: FIGURE_MIN_DPI, maximum: FIGURE_MAX_DPI, description: 'PDF render resolution in dots per inch, 36 to 300 (default 144).' },
      crop: { type: 'array', items: { type: 'number', minimum: 0, maximum: 1 }, minItems: 4, maxItems: 4, description: '[left, top, right, bottom] normalized 0-1 page fractions with the origin at the top left; left < right and top < bottom. PDF only.' },
    }, ['projectId']),
  },
];

export const REMOTE_MCP_TOOLS: ToolDef[] = [...PAPER_TOOLS, ...WORKSPACE_TOOLS];

/** Executes remote MCP tool calls against the workspace, scoped to a session. */
export class RemoteMcpService {
  private workspaces = new Map<string, Map<string, RemoteWorkspace>>();
  private healthState: ToolHealth = { ok: true, lastSuccessAt: null, lastError: null, consecutiveFailures: 0, totalCalls: 0, totalFailures: 0 };
  constructor(private deps: RemoteMcpDeps) {}

  health(): ToolHealth {
    const last = this.healthState.lastError;
    return { ...this.healthState, lastError: last ? { ...last } : null };
  }

  tools() {
    return REMOTE_MCP_TOOLS;
  }

  /** Stop every background and foreground command owned by one connector session. */
  dropSession(sessionId: string): void {
    const byPath = this.workspaces.get(sessionId);
    if (!byPath) return;
    for (const workspace of byPath.values()) workspace.dispose();
    this.workspaces.delete(sessionId);
  }

  /** Stop every running command across all sessions (remote MCP off or shutdown). */
  dropAll(): void {
    for (const sessionId of [...this.workspaces.keys()]) this.dropSession(sessionId);
  }

  /** Records a mutation so a remote editor's writes can be audited later. */
  private audit(session: RemoteSession, tool: string, detail: Record<string, unknown>) {
    if (!this.deps.auditLog) return;
    try {
      fs.appendFileSync(this.deps.auditLog, `${JSON.stringify({ at: new Date().toISOString(), session: session.id, label: session.label, tool, ...detail })}\n`);
    } catch { /* Auditing must never break a write. */ }
  }

  async call(session: RemoteSession, name: string, raw: unknown): Promise<unknown> {
    this.healthState.totalCalls += 1;
    try {
      const result = await this.invoke(session, name, raw);
      this.healthState.ok = true;
      this.healthState.lastSuccessAt = Date.now();
      this.healthState.consecutiveFailures = 0;
      return result;
    } catch (error) {
      this.recordFailure(name, error, session);
      throw error;
    }
  }

  /** Updates tool health and (when a session exists) the failure audit trail. */
  recordFailure(tool: string, error: unknown, session?: RemoteSession): ToolFailure {
    const failure = describeToolFailure(tool, error);
    this.healthState.ok = false;
    this.healthState.lastError = failure;
    this.healthState.consecutiveFailures += 1;
    this.healthState.totalFailures += 1;
    if (session) {
      this.audit(session, tool, {
        failed: true,
        step: failure.step,
        reason: error instanceof Error ? error.message : String(error),
        next: failure.next,
      });
    }
    return failure;
  }

  private async invoke(session: RemoteSession, name: string, raw: unknown): Promise<unknown> {
    const workspaceTool = WORKSPACE_TOOLS.some(tool => tool.name === name);
    if (this.deps.readOnly && (name === 'source_write' || name === 'source_replace' || name === 'annotation_resolve' || name === 'annotation_unresolve'
      || ['fs_write', 'fs_edit', 'fs_patch', 'fs_delete', 'fs_mkdir', 'fs_move', 'exec', 'exec_start', 'exec_kill', 'git'].includes(name))) {
      throw new RemoteToolError('Remote writing is disabled on this server.');
    }
    const args = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    switch (name) {
      case 'project_list': {
        const projects = session.projectIds.flatMap(id => { try { return [this.deps.store.project(id)]; } catch { return []; } });
        if (session.projectIds.length && !projects.length) throw new Error(`None of the configured workspace projects (${session.projectIds.length}) could be loaded.`);
        return projects.map(project => ({ id: project.id, name: project.name }));
      }
      case 'compile': {
        const project = projectOf(this.deps, session, args.projectId);
        const built = await this.deps.manuscripts.state(this.deps.manuscripts.session(project.id, optionalString(args.document)), project.path, args.rebuild === true);
        return { build: built.build, git: { branch: built.git.branch, upstream: built.git.upstream, ahead: built.git.ahead, behind: built.git.behind, head: built.git.head } };
      }
      case 'paper_search': {
        const project = projectOf(this.deps, session, args.projectId), query = str(args.query, 'query', 4000);
        const built = await this.deps.manuscripts.state(this.deps.manuscripts.session(project.id, optionalString(args.document)), project.path, false);
        if (!built.build.key) throw new RemoteToolError('The paper has no compiled PDF yet. Run compile first.');
        const snapshot: ReviewSnapshot = await this.deps.manuscripts.snapshotPdf(this.deps.manuscripts.pdf(project.id, built.build.key), built.build.key);
        const found = searchPaper(snapshot, query, number(args.cursor) ?? 0, number(args.page) || undefined);
        return { matches: found.matches.slice(0, 20), nextCursor: found.nextCursor };
      }
      case 'source_read': {
        const project = projectOf(this.deps, session, args.projectId), file = str(args.file, 'file');
        const source = await readFile(project.path, file);
        return { file: source.file, revision: source.revision, passage: source.passage, focus: source.focus, drifted: source.drifted, ...truncated(source.text) };
      }
      case 'source_write': {
        const project = projectOf(this.deps, session, args.projectId), file = str(args.file, 'file'), id = str(args.id, 'id', 80);
        const text = typeof args.text === 'string' ? args.text : '';
        const revision = str(args.revision, 'revision', 64);
        if (!/^[A-Za-z0-9-]{1,80}$/.test(id)) throw new RemoteToolError('Give the edit id as letters, digits and dashes.');
        if (!/^[0-9a-f]{64}$/.test(revision)) throw new RemoteToolError('Give the current source revision from source_read.');
        const saved = await this.deps.serialGit(project.id, () => this.deps.workspace.exclusiveCommit(project.id, async () =>
          saveSource(project.id, project.path, { id, file, text, revision })));
        this.audit(session, 'source_write', { projectId: project.id, file, id, changed: saved.changed });
        return { file: saved.source.file, revision: saved.source.revision, changed: saved.changed, focus: saved.source.focus, drifted: saved.source.drifted };
      }
      case 'source_replace': {
        const project = projectOf(this.deps, session, args.projectId), file = str(args.file, 'file'), id = str(args.id, 'id', 80);
        const revision = str(args.revision, 'revision', 64), newText = typeof args.newText === 'string' ? args.newText : '';
        const start = number(args.start), end = number(args.end);
        if (!/^[A-Za-z0-9-]{1,80}$/.test(id)) throw new RemoteToolError('Give the edit id as letters, digits and dashes.');
        if (!/^[0-9a-f]{64}$/.test(revision)) throw new RemoteToolError('Give the current source revision from source_read.');
        if (start === undefined || end === undefined || end < start) throw new RemoteToolError('Give a zero-based line range [start, end).');
        const current = await readFile(project.path, file);
        if (current.revision !== revision) throw new RemoteToolError('The source changed while you were editing. Your draft is kept.');
        const eol = current.text.includes('\r\n') ? '\r\n' : '\n';
        const lines = current.text.replace(/\r\n/g, '\n').split('\n');
        const text = [...lines.slice(0, start), ...newText.replace(/\r\n/g, '\n').split('\n'), ...lines.slice(end)].join(eol);
        const saved = await this.deps.serialGit(project.id, () => this.deps.workspace.exclusiveCommit(project.id, async () =>
          saveSource(project.id, project.path, { id, file, text, revision })));
        this.audit(session, 'source_replace', { projectId: project.id, file, id, start, end, changed: saved.changed });
        return { file: saved.source.file, revision: saved.source.revision, changed: saved.changed, focus: saved.source.focus, drifted: saved.source.drifted };
      }
      case 'source_locate': {
        const project = projectOf(this.deps, session, args.projectId);
        if (!isRect(args.rect)) throw new RemoteToolError('Mark a box on the PDF page first.');
        const key = str(args.key, 'build key', 64), page = number(args.page);
        if (page === undefined) throw new RemoteToolError('Provide the PDF page (0-based).');
        const rects = Array.isArray(args.rects) ? args.rects.filter(isRect).slice(0, 200) : [];
        const found = await locateSource(this.deps.manuscripts, project.id, project.path, key, page, args.rect, rects, typeof args.quote === 'string' ? args.quote.slice(0, 20_000) : '');
        if (!found.source) return { source: null };
        return { source: { file: found.source.file, revision: found.source.revision, passage: found.source.passage, focus: found.source.focus, drifted: found.source.drifted, ...truncated(found.source.text) } };
      }
      case 'source_place': {
        const project = projectOf(this.deps, session, args.projectId);
        const place = await placeSource(this.deps.manuscripts, project.id, str(args.key, 'build key', 64), str(args.file, 'file'), args.start, args.end, args.near);
        return place;
      }
      case 'annotations_list': {
        const project = projectOf(this.deps, session, args.projectId);
        const includeDeleted = args.includeDeleted === true, includeResolved = args.includeResolved === true;
        return this.deps.store.annotations(project.id, true)
          .filter(note => !note.taskId && !isTaskReviewNote(note)
            && (includeDeleted || note.deletedAt === undefined)
            && (includeResolved || !note.resolution))
          .map(describeNote).sort((a, b) => b.createdAt - a.createdAt);
      }
      case 'annotation_resolve':
      case 'annotation_unresolve': {
        const project = projectOf(this.deps, session, args.projectId);
        const id = str(args.id, 'annotation id', 200), revision = str(args.revision, 'revision', 64);
        const note = this.deps.store.findAnnotation(project.id, id);
        if (!note || isTaskReviewNote(note)) throw new RemoteToolError('No manuscript note has this ID. List annotations again.');
        if (note.deletedAt !== undefined) throw new RemoteToolError('This note has been deleted. It cannot be resolved or unresolved.');
        if (note.taskId || this.deps.workspace.annotationSending(note.id)) throw new RemoteToolError('This note has already been sent to a Papilot task and cannot be resolved here.');
        // Either revision annotations_list issued is accepted: the content
        // revision survives the note being reanchored after a recompile.
        if (revision !== annotationRevision(note) && revision !== annotationContentRevision(note))
          throw new RemoteToolError('This annotation changed. List annotations again before resolving it.');
        if (name === 'annotation_unresolve') {
          if (!note.resolution) return { id: note.id, resolved: false, note: describeNote(note) };
          const { resolution: _, ...reopened } = note;
          const saved = this.deps.store.saveAnnotation(reopened);
          this.deps.manuscripts.emit('change');
          this.audit(session, 'annotation_unresolve', { projectId: project.id, id: note.id });
          return { id: saved.id, resolved: false, note: describeNote(saved) };
        }
        if (note.resolution) return { id: note.id, resolved: true, alreadyResolved: true, note: describeNote(note) };
        const summary = typeof args.note === 'string' && args.note.trim() ? args.note.trim().slice(0, 1000) : undefined;
        const commit = typeof args.commit === 'string' && args.commit.trim() ? args.commit.trim().slice(0, 64) : undefined;
        const cached = this.deps.manuscripts.cachedBuild(project.id, note.document);
        const saved = this.deps.store.saveAnnotation({
          ...note,
          resolution: { actor: 'remote-mcp', at: Date.now(), buildKey: cached?.status === 'ready' ? cached.key : null, ...(commit ? { commit } : {}), ...(summary ? { note: summary } : {}) },
        });
        this.deps.manuscripts.emit('change');
        this.audit(session, 'annotation_resolve', { projectId: project.id, id: note.id, ...(commit ? { commit } : {}) });
        return { id: saved.id, resolved: true, note: describeNote(saved) };
      }
      case 'git_status': {
        const project = projectOf(this.deps, session, args.projectId);
        const status = await gitStatus(project.path);
        return { ...status, files: status.files.slice(0, 200), truncated: status.files.length > 200 };
      }
      case 'git_diff': {
        const project = projectOf(this.deps, session, args.projectId), file = str(args.file, 'file');
        const scope = args.scope === 'staged' || args.scope === 'unstaged' ? args.scope : 'all';
        return await gitDiff(project.path, file, scope as GitDiffScope);
      }
      case 'figure_preview': {
        const project = projectOf(this.deps, session, args.projectId);
        if (args.file !== undefined && typeof args.file !== 'string') throw new RemoteToolError('file must be a relative path string inside the project.', 'Pass file as a path relative to the project root, or omit it to preview the compiled manuscript.');
        const file = typeof args.file === 'string' ? args.file : undefined;
        if (file !== undefined && !file.trim()) throw new RemoteToolError('file must not be empty.', 'Pass a project-relative file path, or omit file to preview the compiled manuscript.');
        const document = optionalString(args.document);
        if (file !== undefined && document !== undefined) throw new RemoteToolError('Pass either file or document, not both.', 'Use file for a figure file or omit file and pass document for the compiled manuscript.');
        let page = 1;
        if (args.page !== undefined) {
          if (!Number.isInteger(args.page) || (args.page as number) < 1) throw new RemoteToolError('page must be a positive integer starting at 1.', 'Pass page as 1 for the first page.');
          page = args.page as number;
        }
        let dpi = FIGURE_DEFAULT_DPI;
        if (args.dpi !== undefined) {
          if (typeof args.dpi !== 'number' || !Number.isFinite(args.dpi) || args.dpi < FIGURE_MIN_DPI || args.dpi > FIGURE_MAX_DPI) {
            throw new RemoteToolError(`dpi must be a number from ${FIGURE_MIN_DPI} to ${FIGURE_MAX_DPI}.`, `Pass dpi between ${FIGURE_MIN_DPI} and ${FIGURE_MAX_DPI} (default ${FIGURE_DEFAULT_DPI}).`);
          }
          dpi = args.dpi;
        }
        let crop: FigureCrop | undefined;
        if (args.crop !== undefined) {
          const raw = args.crop;
          if (!Array.isArray(raw) || raw.length !== 4 || raw.some(value => typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1)) {
            throw new RemoteToolError('crop must be [left, top, right, bottom] with numbers from 0 to 1.', 'Pass normalized fractions such as [0.1, 0.1, 0.9, 0.9].');
          }
          const [left, top, right, bottom] = raw as FigureCrop;
          if (!(left < right && top < bottom)) throw new RemoteToolError('crop must satisfy left < right and top < bottom.', 'Check the normalized [left, top, right, bottom] values.');
          crop = [left, top, right, bottom];
        }
        const pdfOptionsGiven = args.page !== undefined || args.dpi !== undefined || args.crop !== undefined;
        let target: string, source: 'file' | 'compiled', rel: string | undefined, buildKey: string | undefined;
        if (file !== undefined) {
          try {
            const resolved = await new RemoteWorkspace(project.path).resolveFile(file);
            target = resolved.abs; rel = resolved.rel; source = 'file';
          } catch (error) {
            if (!(error instanceof WorkspaceToolError)) throw error;
            const message = error.message;
            const next = /escapes the project root|Absolute paths|NUL|\.git/i.test(message) ? 'Pass a path relative to the project root that stays inside the project.'
              : /Is a directory/i.test(message) ? 'Pass a file path, not a folder.' : 'Check the path with fs_list, then retry.';
            throw new RemoteToolError(message, next);
          }
        } else {
          const built = await this.deps.manuscripts.state(this.deps.manuscripts.session(project.id, document), project.path, false);
          if (!built.build.key) throw new RemoteToolError('The paper has no compiled PDF yet.', 'Run compile first, then call figure_preview again.');
          target = this.deps.manuscripts.pdf(project.id, built.build.key);
          buildKey = built.build.key; source = 'compiled';
          if (/\.(?:md|markdown)$/i.test(target)) throw new RemoteToolError('The compiled document is Markdown, not a PDF.', 'Pass file with a PDF, PNG, JPEG or SVG figure instead.');
        }
        let preview: FigurePreview;
        try {
          preview = await previewFigure(target, { page, dpi, crop, pdfOptionsGiven });
        } catch (error) {
          if (error instanceof FigurePreviewError) throw new RemoteToolError(error.message, error.next);
          throw error;
        }
        const metadata = {
          source,
          ...(rel !== undefined ? { file: rel } : {}),
          ...(buildKey !== undefined ? { buildKey } : {}),
          ...(source === 'compiled' && document !== undefined ? { document } : {}),
          ...(preview.page !== undefined ? { page: preview.page } : {}),
          mimeType: preview.mimeType,
          bytes: preview.bytes,
          ...(preview.width !== undefined ? { width: preview.width } : {}),
          ...(preview.height !== undefined ? { height: preview.height } : {}),
          ...(preview.dpi !== undefined ? { dpi: preview.dpi } : {}),
          ...(preview.requestedDpi !== undefined ? { requestedDpi: preview.requestedDpi } : {}),
          ...(preview.crop ? { crop: preview.crop } : {}),
          ...(preview.downsampled ? { downsampled: true } : {}),
          ...(preview.note ? { note: preview.note } : {}),
        };
        return {
          content: [
            { type: 'text', text: JSON.stringify(metadata) },
            { type: 'image', data: preview.base64, mimeType: preview.mimeType },
          ],
          structuredContent: metadata,
          isError: false,
        };
      }
      default: {
        if (!workspaceTool) throw new RemoteToolError(`Unknown tool ${name}.`);
        // herdr-mcp style workspace tools: the paper folder is the
        // workspace root, and file tools cannot leave it. `exec` runs a
        // terminal in that folder with the same reach a local agent has.
        const project = projectOf(this.deps, session, args.projectId);
        try {
          let byPath = this.workspaces.get(session.id);
          if (!byPath) { byPath = new Map(); this.workspaces.set(session.id, byPath); }
          let workspace = byPath.get(project.path);
          if (!workspace) { workspace = new RemoteWorkspace(project.path); byPath.set(project.path, workspace); }
          const result = await workspace.call(name, args);
          if (['fs_write', 'fs_edit', 'fs_patch', 'fs_delete', 'fs_mkdir', 'fs_move', 'exec', 'exec_start', 'git'].includes(name)) {
            this.audit(session, name, { projectId: project.id, path: typeof args.path === 'string' ? args.path : undefined, command: typeof args.command === 'string' ? args.command.slice(0, 500) : undefined });
          }
          return result;
        } catch (error) {
          if (error instanceof WorkspaceToolError) throw new RemoteToolError(error.message);
          throw error;
        }
      }
    }
  }

  /** Handles one JSON-RPC message, or null for a notification the client sent. */
  async handle(session: RemoteSession, message: unknown): Promise<{ status: number; body?: unknown }> {
    const reply = (id: unknown, result: unknown) => ({ status: 200, body: { jsonrpc: '2.0', id, result } });
    const failure = (id: unknown, code: number, message: string) => ({ status: 200, body: { jsonrpc: '2.0', id, error: { code, message } } });
    if (Array.isArray(message)) {
      // A batch costs one authorization and can fan out, so it is bounded and
      // may not nest; notifications contribute nothing to the answer.
      if (message.length > BATCH_LIMIT) return failure(null, -32600, `Send at most ${BATCH_LIMIT} requests in one batch.`);
      if (message.some(item => Array.isArray(item))) return failure(null, -32600, 'Batches cannot contain batches.');
      const handled = [] as unknown[];
      for (const item of message) {
        const answer = (await this.handle(session, item)).body;
        if (answer !== undefined && answer !== null) handled.push(answer);
      }
      return handled.length ? { status: 200, body: handled } : { status: 202, body: undefined };
    }
    const request = (message && typeof message === 'object' ? message : {}) as Record<string, unknown>;
    const id = request.id ?? null, method = typeof request.method === 'string' ? request.method : '';
    if (!method) return failure(id, -32600, 'Invalid request.');
    if (method === 'initialize') {
      return reply(id, { protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'papilot-remote', version: this.deps.version } });
    }
    if (method === 'notifications/initialized' || method.startsWith('notifications/')) return { status: 202, body: undefined };
    if (method === 'ping') return reply(id, {});
    if (method === 'tools/list') return reply(id, { tools: this.tools() });
    if (method === 'resources/list') return reply(id, { resources: [] });
    if (method === 'prompts/list') return reply(id, { prompts: [] });
    if (method === 'tools/call') {
      const params = (request.params && typeof request.params === 'object' ? request.params : {}) as Record<string, unknown>;
      try {
        const result = await this.call(session, typeof params.name === 'string' ? params.name : '', params.arguments);
        if (result && typeof result === 'object' && Array.isArray((result as { content?: unknown }).content)) return reply(id, result);
        return reply(id, { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false });
      } catch (error) {
        const name = typeof params.name === 'string' ? params.name : '';
        return reply(id, { content: [{ type: 'text', text: describeToolFailure(name, error).message }], isError: true });
      }
    }
    return failure(id, -32601, `Method ${method} not found.`);
  }
}

const optionalString = (value: unknown) => typeof value === 'string' && value ? value : undefined;
const number = (value: unknown) => Number.isInteger(value) && (value as number) >= 0 ? value as number : undefined;
const isRect = (value: unknown): value is [number, number, number, number] => Array.isArray(value) && value.length === 4 && value.every(part => typeof part === 'number' && part >= 0 && part <= 1);
const describeNote = (note: Annotation) => ({
  id: note.id,
  revision: annotationRevision(note),
  contentRevision: annotationContentRevision(note),
  createdAt: note.createdAt,
  key: note.key,
  page: note.page,
  kind: note.kind ?? 'comment',
  group: note.group ?? null,
  stamp: note.stamp ?? null,
  quote: note.quote.slice(0, 1200),
  comment: note.comment.slice(0, 2000),
  deleted: note.deletedAt !== undefined,
  resolved: note.resolution !== undefined,
  ...(note.resolution ? { resolution: note.resolution } : {}),
});
