import http from 'node:http';
import { toolError } from './policy.ts';

// Kept in sync with desktop/browser/protocol.ts (verified by unit tests).
// Defined here so src/server/ stays self-contained in npm/packaged/WSL builds
// without importing runtime files from desktop/.
export const BROWSER_OPERATIONS = [
  'get_state',
  'create_tab',
  'activate_tab',
  'switch_tab',
  'close_tab',
  'release_tab',
  'navigate',
  'go_back',
  'go_forward',
  'reload',
  'wait_for_load',
  'get_downloads',
  'academic_snapshot',
  'text_snapshot',
  'elements_snapshot',
  'visual_snapshot',
  'visual_crop',
  'wait_for',
  'element_click',
  'element_fill',
  'element_type',
  'element_select',
  'element_set_checked',
  'element_press_key',
  'element_scroll_into_view',
  'visual_click',
  'visual_scroll',
  'visual_type',
  'visual_press_key',
  'dialog_get',
  'dialog_respond',
] as const;

export type BrowserOperationName = (typeof BROWSER_OPERATIONS)[number];

export interface BrowserPendingDialog {
  dialogId: string;
  projectId: string;
  tabId: string;
  kind: 'alert' | 'confirm' | 'prompt' | 'beforeunload' | 'file';
  origin: string;
  message: string;
  defaultValue?: string;
  openedAt: number;
}

export interface BrowserTextBlock {
  id: string;
  kind: string;
  text: string;
  part: number;
  continued: boolean;
}

export interface BrowserElementItem {
  ref: string;
  role: string;
  name: string;
  text?: string;
  value?: string;
  disabled?: boolean;
  checked?: boolean;
  selected?: boolean;
  expanded?: boolean;
  inViewport: boolean;
  bounds: { x: number; y: number; width: number; height: number };
}

export interface BrowserOperationSuccess {
  ok: true;
  operation: BrowserOperationName;
  tabId?: string;
  data: Record<string, unknown>;
  image?: { mimeType: 'image/png'; data: string; width: number; height: number };
  pendingDialogs?: BrowserPendingDialog[];
  notices?: string[];
}

export interface BrowserOperationFailure {
  ok: false;
  operation?: string;
  code: string;
  message: string;
  pendingDialogs?: BrowserPendingDialog[];
  notices?: string[];
}

export type BrowserOperationResult = BrowserOperationSuccess | BrowserOperationFailure;

export interface DesktopBrowserConfig {
  url: string;
  token: string;
}

export function desktopBrowserConfig(env: NodeJS.ProcessEnv = process.env): DesktopBrowserConfig | null {
  const rawUrl = (env.PAPILOT_BROWSER_BRIDGE_URL || '').trim();
  const token = (env.PAPILOT_BROWSER_BRIDGE_TOKEN || '').trim();
  if (!rawUrl || !token) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || !Number(parsed.port)) return null;
    return { url: parsed.origin, token };
  } catch {
    return null;
  }
}

export function isDesktopBrowserAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  return desktopBrowserConfig(env) !== null;
}

/**
 * Direct loopback HTTP POST to the Electron main-process bridge.
 * Uses node:http directly so corporate/system HTTP proxies (NODE_USE_ENV_PROXY)
 * can never hijack local 127.0.0.1 traffic.
 */
function postLoopbackJson(
  config: DesktopBrowserConfig,
  endpoint: string,
  payload: unknown,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(toolError('Browser operation was aborted.'));
      return;
    }
    const target = new URL(endpoint, config.url);
    const data = Buffer.from(JSON.stringify(payload), 'utf8');
    let settled = false;
    const finishResolve = (value: { status: number; body: unknown }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const finishReject = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const req = http.request(
      {
        protocol: 'http:',
        hostname: '127.0.0.1',
        port: Number(target.port),
        path: target.pathname + target.search,
        method: 'POST',
        headers: {
          Host: `127.0.0.1:${target.port}`,
          Authorization: `Bearer ${config.token}`,
          'Content-Type': 'application/json',
          'Content-Length': String(data.byteLength),
        },
        timeout: options.timeoutMs ?? 125_000,
      },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk));
        res.on('error', error => finishReject(error));
        res.on('close', () => {
          if (!res.complete) {
            finishReject(toolError('Built-in browser bridge closed before completing the response.'));
          }
        });
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed: unknown = {};
          try {
            parsed = raw ? JSON.parse(raw) : {};
          } catch {
            parsed = { ok: false, code: 'INTERNAL_ERROR', message: `Invalid JSON from browser bridge (${res.statusCode}).` };
          }
          finishResolve({ status: res.statusCode ?? 500, body: parsed });
        });
      },
    );

    const onAbort = () => {
      req.destroy(toolError('Browser operation was aborted.'));
    };
    const cleanup = () => {
      options.signal?.removeEventListener('abort', onAbort);
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    req.on('timeout', () => {
      req.destroy(toolError('Timed out waiting for the built-in browser.'));
    });
    req.on('error', error => finishReject(error));

    req.end(data);
  });
}

export async function runDesktopBrowserOperation(
  config: DesktopBrowserConfig,
  projectId: string,
  turnId: string,
  request: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<BrowserOperationResult> {
  const { status, body } = await postLoopbackJson(
    config,
    '/browser/run',
    { projectId, turnId, request },
    { signal, timeoutMs: 125_000 },
  );
  if (body && typeof body === 'object' && 'ok' in body) {
    return body as BrowserOperationResult;
  }
  return {
    ok: false,
    code: 'INTERNAL_ERROR',
    message: `Unexpected browser bridge response (HTTP ${status}).`,
  };
}

export async function releaseDesktopBrowserTurn(
  config: DesktopBrowserConfig,
  turnId: string,
): Promise<void> {
  try {
    await postLoopbackJson(config, '/browser/turn-end', { turnId }, { timeoutMs: 3_000 });
  } catch {
    // Best-effort cleanup when a turn ends or the desktop app is closing.
  }
}

const MAX_BROWSER_DOWNLOAD_BYTES = 100 * 1024 * 1024;

function decodeHeaderValue(raw: string | string[] | undefined): string {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value) return '';
  try { return decodeURIComponent(value); } catch { return value; }
}

/**
 * Reads a completed PDF downloaded inside this document's built-in desktop
 * browser over the authenticated loopback bridge, returning verified PDF bytes
 * for Papilot's Library to check and adopt.
 */
export function readDesktopBrowserDownload(
  config: DesktopBrowserConfig,
  projectId: string,
  downloadId: string,
  signal?: AbortSignal,
): Promise<{ filename: string; url: string; bytes: Uint8Array }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(toolError('Browser download import was aborted.'));
      return;
    }
    const target = new URL('/browser/read-download', config.url);
    const data = Buffer.from(JSON.stringify({ projectId, downloadId }), 'utf8');
    let settled = false;
    const finishResolve = (value: { filename: string; url: string; bytes: Uint8Array }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const finishReject = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const req = http.request(
      {
        protocol: 'http:',
        hostname: '127.0.0.1',
        port: Number(target.port),
        path: target.pathname + target.search,
        method: 'POST',
        headers: {
          Host: `127.0.0.1:${target.port}`,
          Authorization: `Bearer ${config.token}`,
          'Content-Type': 'application/json',
          'Content-Length': String(data.byteLength),
        },
        timeout: 30_000,
      },
      res => {
        const declaredLength = Number(res.headers['content-length']);
        if (Number.isFinite(declaredLength) && declaredLength > MAX_BROWSER_DOWNLOAD_BYTES) {
          req.destroy();
          finishReject(toolError('Downloaded PDF exceeds the 100 MiB Library import limit.'));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', chunk => {
          const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
          total += buf.byteLength;
          if (total > MAX_BROWSER_DOWNLOAD_BYTES) {
            req.destroy();
            finishReject(toolError('Downloaded PDF exceeds the 100 MiB Library import limit.'));
            return;
          }
          chunks.push(buf);
        });
        res.on('error', error => finishReject(error));
        res.on('close', () => {
          if (!res.complete) {
            finishReject(toolError('Built-in browser bridge closed before completing the download read.'));
          }
        });
        res.on('end', () => {
          const body = Buffer.concat(chunks);
          const contentType = String(res.headers['content-type'] || '').toLowerCase();
          if (res.statusCode === 200 && contentType.includes('application/pdf')) {
            finishResolve({
              filename: decodeHeaderValue(res.headers['x-papilot-filename']) || 'download.pdf',
              url: decodeHeaderValue(res.headers['x-papilot-source-url']),
              bytes: new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
            });
            return;
          }
          let message = `Could not read browser download (HTTP ${res.statusCode ?? 500}).`;
          try {
            const parsed = JSON.parse(body.toString('utf8')) as { message?: unknown };
            if (typeof parsed.message === 'string' && parsed.message.trim()) message = parsed.message.trim();
          } catch { /* keep fallback */ }
          finishReject(toolError(message));
        });
      },
    );

    const onAbort = () => {
      req.destroy(toolError('Browser download import was aborted.'));
    };
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    req.on('timeout', () => {
      req.destroy(toolError('Timed out reading downloaded PDF from the built-in browser.'));
    });
    req.on('error', error => finishReject(error));

    req.end(data);
  });
}

function formatPendingDialogs(dialogs: BrowserPendingDialog[] | undefined): string {
  if (!dialogs || dialogs.length === 0) return '';
  const lines = dialogs.map(d =>
    `- [${d.dialogId}] ${d.kind} on ${d.origin || 'page'} (tab ${d.tabId}): ${JSON.stringify(d.message)}${d.defaultValue !== undefined ? ` (default: ${JSON.stringify(d.defaultValue)})` : ''}`,
  );
  return `\n\nPending dialogs (respond with dialog_respond):\n${lines.join('\n')}`;
}

function formatNotices(notices: string[] | undefined): string {
  if (!notices || notices.length === 0) return '';
  return `\n\nNotices:\n${notices.map(n => `- ${n}`).join('\n')}`;
}

export function formatBrowserFailure(result: BrowserOperationFailure): string {
  return `[${result.code}] ${result.message}${formatPendingDialogs(result.pendingDialogs)}${formatNotices(result.notices)}`;
}

function formatAcademicSnapshot(data: Record<string, unknown>): string {
  const site = String(data.site || 'generic');
  const kind = String(data.kind || 'unknown');
  const title = String(data.title || '(untitled)');
  const url = String(data.url || '');
  const lines: string[] = [`Academic snapshot [${site} · ${kind}] — ${title}`, `URL: ${url}`];

  if (kind === 'blocked') {
    lines.push(`Blocked (${String(data.blockedReason || 'unknown')}): ${String(data.blockedMessage || 'Verification or sign-in required.')}`);
    return lines.join('\n');
  }

  if (Array.isArray(data.authors) && data.authors.length) {
    lines.push(`Authors: ${(data.authors as string[]).join(', ')}`);
  }
  const venue = String(data.venue || '').trim();
  const publisher = String(data.publisher || '').trim();
  const pubParts = [
    venue,
    publisher && publisher.toLowerCase() !== venue.toLowerCase() ? publisher : '',
    data.year || data.date,
    data.volume ? `vol. ${data.volume}` : '',
    data.issue ? `no. ${data.issue}` : '',
    data.pages ? `pp. ${data.pages}` : '',
  ]
    .map(v => String(v || '').trim()).filter(Boolean);
  if (pubParts.length) lines.push(`Published: ${pubParts.join(' · ')}`);
  if (data.decision) lines.push(`Decision: ${String(data.decision)}`);

  if (data.identifiers && typeof data.identifiers === 'object') {
    const idPairs = Object.entries(data.identifiers as Record<string, unknown>)
      .filter(([, v]) => Boolean(v))
      .map(([k, v]) => `${k}=${String(v)}`);
    if (idPairs.length) lines.push(`IDs: ${idPairs.join(', ')}`);
  }

  if (data.access && typeof data.access === 'object') {
    const acc = data.access as Record<string, unknown>;
    const accParts = [`status=${String(acc.status || 'unknown')}`];
    if (acc.institutionName) accParts.push(`institution=${String(acc.institutionName)}`);
    if (acc.pdfUrl) accParts.push(`pdf=${String(acc.pdfUrl)}`);
    if (acc.htmlUrl) accParts.push(`html=${String(acc.htmlUrl)}`);
    if (acc.sourceUrl) accParts.push(`src=${String(acc.sourceUrl)}`);
    lines.push(`Access: ${accParts.join(' | ')}`);
    if (Array.isArray(acc.externalLinks) && acc.externalLinks.length) {
      const ext = (acc.externalLinks as Array<{ label?: string; url?: string }>)
        .map(x => `${x.label || 'Link'}: ${x.url || ''}`).join(' ; ');
      lines.push(`External links: ${ext}`);
    }
  }

  if (data.citation && typeof data.citation === 'object') {
    const cit = data.citation as Record<string, unknown>;
    const citParts: string[] = [];
    if (cit.citationCount !== undefined) citParts.push(`citedBy=${cit.citationCount}`);
    if (cit.downloadCount !== undefined) citParts.push(`downloads=${cit.downloadCount}`);
    if (cit.bibtexUrl) citParts.push(`bibtexUrl=${cit.bibtexUrl}`);
    if (cit.risUrl) citParts.push(`risUrl=${cit.risUrl}`);
    if (citParts.length) lines.push(`Citation: ${citParts.join(' | ')}`);
    if (typeof cit.bibtex === 'string' && cit.bibtex.trim()) {
      lines.push(`\nBibTeX:\n${cit.bibtex.trim()}`);
    }
  }

  if (data.comments) lines.push(`Comments: ${String(data.comments)}`);
  if (Array.isArray(data.subjects) && data.subjects.length) lines.push(`Subjects: ${(data.subjects as string[]).join('; ')}`);
  if (Array.isArray(data.keywords) && data.keywords.length) lines.push(`Keywords: ${(data.keywords as string[]).join(', ')}`);
  if (Array.isArray(data.versions) && data.versions.length) lines.push(`Versions: ${(data.versions as string[]).join(' | ')}`);
  if (Array.isArray(data.supplementaryLinks) && data.supplementaryLinks.length) {
    const sup = (data.supplementaryLinks as Array<{ label?: string; url?: string }>)
      .map(x => `${x.label || 'Link'}: ${x.url || ''}`).join(' ; ');
    lines.push(`Links: ${sup}`);
  }
  if (data.tldr) lines.push(`\nTL;DR: ${String(data.tldr)}`);
  if (Array.isArray(data.highlights) && data.highlights.length) {
    lines.push('\nHighlights:\n' + (data.highlights as string[]).map(h => `- ${h}`).join('\n'));
  }
  if (data.abstract) lines.push(`\nAbstract:\n${String(data.abstract)}`);

  if (Array.isArray(data.sections) && data.sections.length) {
    lines.push('\nSections:');
    for (const sec of data.sections as Array<{ id?: string; heading?: string; level?: number; text?: string; charCount?: number }>) {
      lines.push(`- [${sec.id || ''}] ${'#'.repeat(Math.max(1, Math.min(4, sec.level || 2)))} ${sec.heading || ''} (${sec.charCount ?? 0} chars)`);
      if (sec.text) lines.push(sec.text);
    }
  }

  if (Array.isArray(data.reviews) && data.reviews.length) {
    lines.push(`\nReviews & Discussion (${data.reviews.length}):`);
    for (const rev of data.reviews as Array<Record<string, unknown>>) {
      const headParts = [rev.kind, rev.author, rev.rating ? `rating=${rev.rating}` : '', rev.confidence ? `confidence=${rev.confidence}` : '', rev.decision ? `decision=${rev.decision}` : '']
        .filter(Boolean).map(String);
      lines.push(`\n### ${headParts.join(' · ')}`);
      if (rev.scores && typeof rev.scores === 'object') {
        const sc = Object.entries(rev.scores as Record<string, unknown>).map(([k, v]) => `${k}=${v}`).join(', ');
        if (sc) lines.push(`Scores: ${sc}`);
      }
      if (rev.summary) lines.push(`Summary: ${String(rev.summary)}`);
      if (rev.strengths) lines.push(`Strengths: ${String(rev.strengths)}`);
      if (rev.weaknesses) lines.push(`Weaknesses: ${String(rev.weaknesses)}`);
      if (rev.questions) lines.push(`Questions: ${String(rev.questions)}`);
      if (rev.comment) lines.push(`Comment: ${String(rev.comment)}`);
    }
  }

  if (Array.isArray(data.results) && data.results.length) {
    lines.push(`\nSearch Results (${data.results.length}):`);
    for (const item of data.results as Array<Record<string, unknown>>) {
      const badge = item.badge ? `${item.badge} ` : '';
      const rawAuthors = Array.isArray(item.authors) ? (item.authors as string[]) : [];
      const authorLabel = rawAuthors.length
        ? `${rawAuthors.slice(0, 4).join(', ')}${rawAuthors.length > 4 ? ', et al.' : ''}`
        : '';
      const meta = [
        authorLabel,
        item.venue,
        item.year,
        item.citedBy !== undefined ? `cited by ${item.citedBy}` : '',
        item.openAccess ? 'OA' : '',
        item.id ? `id=${String(item.id)}` : '',
      ].filter(Boolean).join(' · ');
      lines.push(`${item.index ?? '-'}. ${badge}${String(item.title || '')}`);
      if (meta) lines.push(`   ${meta}`);
      if (item.url) lines.push(`   URL: ${String(item.url)}`);
      if (item.pdfUrl) lines.push(`   PDF: ${String(item.pdfUrl)}`);
      if (item.citedByUrl) lines.push(`   Cited by URL: ${String(item.citedByUrl)}`);
      if (item.snippet) lines.push(`   ${String(item.snippet)}`);
    }
  }

  if (Array.isArray(data.references) && data.references.length) {
    lines.push(`\nReferences (${data.references.length}):`);
    for (const [i, ref] of (data.references as string[]).entries()) {
      lines.push(`${i + 1}. ${ref}`);
    }
  }

  if (data.truncated) lines.push('\n(output truncated; use sectionQuery or includeFullText/includeReferences to inspect specific parts)');
  return lines.join('\n');
}

export function formatBrowserSuccess(result: BrowserOperationSuccess): {
  text: string;
  image?: { data: string; mimeType: 'image/png' };
} {
  const suffix = `${formatPendingDialogs(result.pendingDialogs)}${formatNotices(result.notices)}`;
  const data = result.data;

  if (result.operation === 'academic_snapshot') {
    return { text: `${formatAcademicSnapshot(data)}${suffix}` };
  }

  if (result.operation === 'text_snapshot' && Array.isArray(data.blocks)) {
    const blocks = data.blocks as BrowserTextBlock[];
    const header = [
      `Text snapshot (${String(data.scope || 'document')}) — ${String(data.title || '(untitled)')}`,
      `URL: ${String(data.url || '')}`,
      `Snapshot: ${String(data.snapshotId || '')} | Showing ${blocks.length} of ${Number(data.total ?? blocks.length)} blocks${data.nextCursor ? ` | nextCursor: ${String(data.nextCursor)}` : ''}${data.truncated ? ' (truncated)' : ''}`,
    ].join('\n');
    const body = blocks.map(b => `[${b.kind}] ${b.text}`).join('\n');
    return { text: `${header}\n\n${body || '(no visible text)'}${suffix}` };
  }

  if (result.operation === 'elements_snapshot' && Array.isArray(data.elements)) {
    const elements = data.elements as BrowserElementItem[];
    const header = [
      `Elements snapshot (${String(data.scope || 'viewport')}) — ${String(data.title || '(untitled)')}`,
      `URL: ${String(data.url || '')}`,
      `snapshotId: ${String(data.snapshotId || '')} | Showing ${elements.length} of ${Number(data.total ?? elements.length)} elements${data.nextCursor ? ` | nextCursor: ${String(data.nextCursor)}` : ''}`,
    ].join('\n');
    const rows = elements.map(el => {
      const flags = [
        el.disabled ? 'disabled' : '',
        el.checked !== undefined ? (el.checked ? 'checked' : 'unchecked') : '',
        el.expanded !== undefined ? (el.expanded ? 'expanded' : 'collapsed') : '',
        el.inViewport ? '' : 'offscreen',
      ].filter(Boolean);
      const val = el.value !== undefined ? ` value=${JSON.stringify(el.value)}` : '';
      const extra = el.text ? ` text=${JSON.stringify(el.text)}` : '';
      return `${el.ref} [${el.role}] ${JSON.stringify(el.name)}${val}${extra}${flags.length ? ` (${flags.join(', ')})` : ''}`;
    });
    return { text: `${header}\n\n${rows.join('\n') || '(no matching elements)'}${suffix}` };
  }

  if ((result.operation === 'visual_snapshot' || result.operation === 'visual_crop') && result.image) {
    const summary = JSON.stringify(data, null, 2);
    return {
      text: `${result.operation} (tab ${result.tabId ?? ''}):\n${summary}${suffix}`,
      image: { data: result.image.data, mimeType: result.image.mimeType },
    };
  }

  return {
    text: `${result.operation}${result.tabId ? ` (tab ${result.tabId})` : ''}:\n${JSON.stringify(data, null, 2)}${suffix}`,
  };
}
