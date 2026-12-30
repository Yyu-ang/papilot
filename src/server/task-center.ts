import { EventEmitter } from 'node:events';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import type {
  ErrorReport,
  TaskCenterLogEntry,
  TaskCenterProgress,
  TaskCenterSnapshot,
  TaskCenterStage,
  TaskCenterTask,
  TaskCenterTaskStatus,
  TaskCenterTaskType,
} from '../shared.ts';

const TERMINAL: ReadonlySet<TaskCenterTaskStatus> = new Set(['succeeded', 'failed', 'cancelled']);
const DEFAULT_LIMIT = 100;
const DEFAULT_LOG_LIMIT = 80;
const MAX_LINE = 500;
const MAX_ERROR = 2000;

/** Only the file name of a document is ever shown or stored. */
export function displayDocumentName(value: unknown): string {
  const raw = typeof value === 'string' ? value : '';
  const normalized = raw.replace(/\\/g, '/').replace(/[\u0000-\u001f]/g, '');
  const name = normalized.split('/').filter(part => part && part !== '.' && part !== '..').pop() || 'document';
  return name.slice(0, 160);
}

export interface RedactOptions {
  home?: string;
  paths?: string[];
  /** Document source text whose lines must never reach a log. */
  source?: string;
}

const SOURCE_LIKE = /^\s*\\(?:documentclass|usepackage|RequirePackage|begin|end|section|subsection|subsubsection|chapter|paragraph|subparagraph|title|author|date|maketitle|label|ref|eqref|pageref|cite|citep|citet|bibliography|bibliographystyle|input|include|includegraphics|item|caption|centering|textbf|textit|emph|texttt|footnote|url|href|newcommand|renewcommand|def|let|if|fi|else|document)\b/;
const TEX_SOURCE_LINE = /^l\.\d+/;

function isQuotedPath(text: string): boolean {
  return /^(?:[A-Za-z]:[\\/]|\\\\|\/(?:Users|home|root|tmp|var|private|mnt|Volumes|opt|etc|usr)\/)/.test(text);
}

/** Removes local absolute paths (Windows drive, UNC, home/system roots), credentials and document body text. */
export function redactDiagnosticLog(text: string, options: RedactOptions = {}): string {
  if (typeof text !== 'string' || !text) return '';
  let value = text.replace(/\r\n?/g, '\n');

  // Explicit paths first, longest first, consuming the rest of the path so a
  // known root never leaves a suffix behind.
  const paths = [...(options.paths ?? []), options.home, os.homedir()]
    .filter((item): item is string => typeof item === 'string' && item.length > 1)
    .sort((a, b) => b.length - a.length);
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const item of paths) value = value.replace(new RegExp(escape(item) + String.raw`[^\s"'<>|?*:;,)\]}]*`, 'g'), '<path>');

  // Source body lines the caller knows about (trimmed, long enough to be content).
  const sourceLines = new Set(
    (options.source ?? '').split(/\r?\n/).map(line => line.trim()).filter(line => line.length >= 12 && !TEX_SOURCE_LINE.test(line) && !SOURCE_LIKE.test(line)),
  );
  for (const line of sourceLines) value = value.split(line).join('<document content omitted>');

  // Private key blocks.
  value = value.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[private key redacted]');

  const lines = value.split('\n');
  const out: string[] = [];
  let skipTexContext = false;
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) { skipTexContext = false; out.push(''); continue; }
    // TeX prints the offending source line after `l.<line>` and its continuation below.
    if (TEX_SOURCE_LINE.test(trimmed)) {
      out.push(trimmed.replace(/^l\.(\d+).*$/, 'l.$1 <source omitted>'));
      skipTexContext = true;
      continue;
    }
    if (skipTexContext && /^\s+\S/.test(raw) && !/^\s*(?:!|error|warning|Fatal|Emergency|Run number|Output written|\[)/i.test(raw)) {
      skipTexContext = false;
      continue;
    }
    skipTexContext = false;
    if (SOURCE_LIKE.test(raw)) { out.push('<document content omitted>'); continue; }

    let line = raw;
    // Windows extended-length prefix (\\?\C:\...): drop it so the drive path below is matched.
    line = line.replace(/\\\\\?\\/g, '');
    // Quoted absolute paths (including paths with spaces).
    line = line.replace(/(["'])([^"'\n]*)\1/g, (match, quote: string, inner: string) =>
      isQuotedPath(inner) || /(?:^|[\\/])(?:Users|home|root|private|var|tmp)[\\/]/i.test(inner) && /(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(inner)
        ? `${quote}<path>${quote}`
        : match,
    );
    // Windows drive paths, allowing spaces in intermediate folders (e.g. C:\Users\Jane Doe\main.tex).
    line = line.replace(/(?<![A-Za-z0-9_])[A-Za-z]:[\\/](?:[^\\/\n"'<>|?*:;,)\]}]+[\\/])*[^\\/\n"'<>|?*:;,)\]}\s]+/g, '<path>');
    // UNC paths (\\server\share\... and //server/share/...).
    line = line.replace(/\\\\[^\s"'<>|?*;,)\]}]+/g, '<path>');
    line = line.replace(/(?<!:)\/\/[A-Za-z0-9._-]+\/[^\s"'<>|?*;,)\]}]*/g, '<path>');
    // Unix absolute paths under user or system roots.
    line = line.replace(/(?<![\w:.])\/(?:Users|home|root|tmp|var|private|mnt|Volumes|opt|etc|usr)\/[^\s"'<>|?*;,)\]}]*/g, '<path>');
    // Home-relative and Windows environment-variable paths.
    line = line.replace(/(?<![\w])~[\\/][^\s"'<>|?*;,)\]}]*/g, '<path>');
    line = line.replace(/%[A-Za-z_][A-Za-z0-9_]*%[\\/][^\s"'<>|?*;,)\]}]*/g, '<path>');

    // Credentials and tokens.
    line = line.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi, '$1 <redacted>');
    line = line.replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}\b/g, '<redacted>');
    line = line.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{8,}\b/g, '<redacted>');
    line = line.replace(/\bgithub_pat_[A-Za-z0-9_]{10,}\b/g, '<redacted>');
    line = line.replace(/\bxox[abprs]-[A-Za-z0-9-]{8,}\b/g, '<redacted>');
    line = line.replace(/\bAKIA[0-9A-Z]{16}\b/g, '<redacted>');
    line = line.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, '<redacted>');
    line = line.replace(/\b(token|api[_-]?key|secret|password|passwd|authorization|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|credentials?)\b(\s*[:=]\s*)(["']?)[^\s"',;]{3,}\3/gi, '$1$2$3<redacted>$3');

    if (line.length > MAX_LINE) line = line.slice(0, MAX_LINE) + '…';
    out.push(line);
  }
  // Drop repeated omission placeholders left by TeX source blocks.
  return out.join('\n').replace(/^<document content omitted>\n(<document content omitted>\n?)+/gm, '<document content omitted>\n').trim();
}

export interface TaskCenterOptions {
  limit?: number;
  logLimit?: number;
  now?: () => number;
}

export class TaskCenter extends EventEmitter {
  private readonly tasks = new Map<string, TaskCenterTask>();
  private readonly limit: number;
  private readonly logLimit: number;
  private readonly now: () => number;

  constructor(options: TaskCenterOptions = {}) {
    super();
    this.setMaxListeners(0);
    this.limit = options.limit ?? DEFAULT_LIMIT;
    this.logLimit = options.logLimit ?? DEFAULT_LOG_LIMIT;
    this.now = options.now ?? Date.now;
  }

  /** Registers a new task. New tasks start queued/running with a real stage;
   *  terminal transitions happen only through succeed/fail/cancel. */
  begin(input: {
    id?: string;
    projectId?: string;
    document: string;
    type: TaskCenterTaskType;
    background?: boolean;
    status?: 'queued' | 'running';
    stage?: TaskCenterStage;
    startedAt?: number;
  }): TaskCenterTask {
    const id = input.id && !this.tasks.has(input.id) ? input.id : `task-${randomUUID()}`;
    const startedAt = input.startedAt ?? this.now();
    const task: TaskCenterTask = {
      id,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      document: displayDocumentName(input.document),
      type: input.type,
      ...(input.background ? { background: true } : {}),
      status: input.status ?? 'queued',
      stage: input.stage ?? 'preparing',
      startedAt,
      logs: [],
    };
    this.tasks.set(id, task);
    this.prune();
    this.emit('change', id);
    return this.snapshotOf(task);
  }

  update(id: string | undefined, patch: {
    document?: string;
    background?: boolean;
    status?: 'queued' | 'running';
    stage?: TaskCenterStage;
    progress?: TaskCenterProgress | null;
  }): TaskCenterTask | undefined {
    const task = id ? this.tasks.get(id) : undefined;
    if (!task || TERMINAL.has(task.status)) return task ? this.snapshotOf(task) : undefined;
    let changed = false;
    if (patch.document !== undefined) {
      const document = displayDocumentName(patch.document);
      if (document !== task.document) { task.document = document; changed = true; }
    }
    if (patch.background !== undefined && Boolean(task.background) !== patch.background) {
      if (patch.background) task.background = true; else delete task.background;
      changed = true;
    }
    if (patch.status !== undefined && patch.status !== task.status) { task.status = patch.status; changed = true; }
    if (patch.stage !== undefined && patch.stage !== task.stage) { task.stage = patch.stage; changed = true; }
    if (patch.progress !== undefined) {
      if (patch.progress === null) {
        if (task.progress) { delete task.progress; changed = true; }
      } else {
        const next: TaskCenterProgress = { step: patch.progress.step, pass: patch.progress.pass, pages: patch.progress.pages, total: patch.progress.total };
        const previous = task.progress;
        if (!previous || previous.step !== next.step || previous.pass !== next.pass || previous.pages !== next.pages || previous.total !== next.total) {
          task.progress = next; changed = true;
        }
      }
    }
    if (changed) this.emit('change', id);
    return this.snapshotOf(task);
  }

  /** Appends a redacted diagnostic line (or lines) to a task's log. */
  log(id: string | undefined, level: TaskCenterLogEntry['level'], message: string, options?: RedactOptions): void {
    const task = id ? this.tasks.get(id) : undefined;
    if (!task || TERMINAL.has(task.status)) return;
    const redacted = redactDiagnosticLog(message, options);
    if (!redacted) return;
    const at = this.now();
    let added = false;
    for (const line of redacted.split('\n')) {
      if (!line.trim()) continue;
      task.logs.push({ at, level, message: line.slice(0, MAX_LINE) });
      added = true;
    }
    if (!added) return;
    if (task.logs.length > this.logLimit) task.logs.splice(0, task.logs.length - this.logLimit);
    this.emit('change', id);
  }

  succeed(id: string | undefined, message?: string, options?: RedactOptions): TaskCenterTask | undefined {
    return this.finish(id, 'succeeded', { message, options });
  }

  fail(id: string | undefined, error: string, details?: string[], options?: RedactOptions & { report?: ErrorReport }): TaskCenterTask | undefined {
    return this.finish(id, 'failed', { error, details, options });
  }

  cancel(id: string | undefined, reason?: string, options?: RedactOptions): TaskCenterTask | undefined {
    return this.finish(id, 'cancelled', { message: reason, options });
  }

  /** Removes a failed task after it is dismissed or retried; running tasks are kept. */
  dismiss(id: string): boolean {
    const task = this.tasks.get(id);
    if (!task || task.status !== 'failed') return false;
    this.tasks.delete(id);
    this.emit('change', id);
    return true;
  }

  /** Removes every failed task; running and queued tasks stay in the list. */
  clearFailed(): number {
    let cleared = 0;
    for (const [id, task] of [...this.tasks]) {
      if (task.status !== 'failed') continue;
      this.tasks.delete(id);
      cleared++;
      this.emit('change', id);
    }
    return cleared;
  }

  private finish(id: string | undefined, status: 'succeeded' | 'failed' | 'cancelled', extra: { error?: string; message?: string; details?: string[]; options?: RedactOptions & { report?: ErrorReport } }): TaskCenterTask | undefined {
    const task = id ? this.tasks.get(id) : undefined;
    if (!task) return undefined;
    if (TERMINAL.has(task.status)) return this.snapshotOf(task);
    const at = this.now();
    task.status = status;
    task.stage = status === 'succeeded' ? 'done' : status === 'failed' ? 'failed' : 'cancelled';
    task.finishedAt = at;
    task.durationMs = Math.max(0, at - task.startedAt);
    delete task.progress;
    const redact = extra.options ?? {};
    if (status === 'failed') {
      const report = extra.options?.report;
      const detailLines = extra.details?.length ? extra.details : report?.details ? [report.details] : [];
      const message = redactDiagnosticLog(report?.message || extra.error || 'The task failed.', redact) || 'The task failed.';
      task.error = message.replace(/\{file\}/g, report?.file || 'the source file').slice(0, MAX_ERROR);
      if (report) task.errorReport = {
        ...report,
        message,
        operation: report.operation,
        next: report.next,
        ...(report.file ? { file: redactDiagnosticLog(report.file, redact) } : {}),
        ...(report.step ? { step: report.step } : {}),
        ...(report.details ? { details: redactDiagnosticLog(report.details, redact).slice(0, MAX_ERROR * 4) } : {}),
      };
      task.logs.push({ at, level: 'error', message: `Failed: ${task.error}`.slice(0, MAX_LINE) });
      for (const detail of detailLines) {
        const line = redactDiagnosticLog(detail, redact);
        if (!line) continue;
        for (const part of line.split('\n')) if (part.trim()) task.logs.push({ at, level: 'error', message: part.slice(0, MAX_LINE) });
      }
    } else if (extra.message) {
      const line = redactDiagnosticLog(extra.message, redact);
      if (line) task.logs.push({ at, level: status === 'cancelled' ? 'warning' : 'info', message: line.slice(0, MAX_LINE) });
    }
    if (task.logs.length > this.logLimit) task.logs.splice(0, task.logs.length - this.logLimit);
    this.emit('change', id);
    return this.snapshotOf(task);
  }

  get(id: string): TaskCenterTask | undefined {
    const task = this.tasks.get(id);
    return task ? this.snapshotOf(task) : undefined;
  }

  list(): TaskCenterTask[] {
    return [...this.tasks.values()].reverse().map(task => this.snapshotOf(task));
  }

  snapshot(): TaskCenterSnapshot {
    const tasks = this.list();
    return { tasks, active: tasks.filter(task => task.status === 'queued' || task.status === 'running').length };
  }

  activeCount(): number {
    let count = 0;
    for (const task of this.tasks.values()) if (task.status === 'queued' || task.status === 'running') count++;
    return count;
  }

  /** Marks every non-terminal task cancelled (used when the server stops). */
  cancelActive(reason = 'Cancelled.'): void {
    for (const task of [...this.tasks.values()]) if (!TERMINAL.has(task.status)) this.cancel(task.id, reason);
  }

  private snapshotOf(task: TaskCenterTask): TaskCenterTask {
    return {
      ...task,
      ...(task.progress ? { progress: { ...task.progress } } : {}),
      ...(task.errorReport ? { errorReport: { ...task.errorReport } } : {}),
      logs: task.logs.map(entry => ({ ...entry })),
    };
  }

  private prune(): void {
    if (this.tasks.size <= this.limit) return;
    for (const [id, task] of [...this.tasks]) {
      if (this.tasks.size <= this.limit) break;
      if (!TERMINAL.has(task.status)) continue;
      this.tasks.delete(id);
    }
  }
}
