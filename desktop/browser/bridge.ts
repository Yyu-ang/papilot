import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { BrowserOperationResult } from './protocol.js';

export interface BrowserBridgeDownloadFile {
  filename: string;
  url: string;
  data: Uint8Array;
}

export interface BrowserBridgeHandlers {
  run: (projectId: string, turnId: string, request: unknown, signal?: AbortSignal) => Promise<BrowserOperationResult>;
  releaseTurn: (turnId: string) => void;
  readDownload?: (projectId: string, downloadId: string) => BrowserBridgeDownloadFile | null;
}

const MAX_BODY_BYTES = 256 * 1024;
const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
const MAX_FILENAME_CHARS = 256;
const MAX_SOURCE_URL_CHARS = 4096;

function sanitizeUnicode(value: string): string {
  return value.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
}

function safeHeaderEncode(value: string, maxChars: number): string {
  const normalized = sanitizeUnicode(value).replace(/[\r\n\u0000-\u001f\u007f]/g, ' ').trim().slice(0, maxChars);
  return encodeURIComponent(normalized);
}

function safeHttpSourceUrl(raw: string): string {
  const trimmed = sanitizeUnicode(raw).trim();
  if (!trimmed || trimmed.length > MAX_SOURCE_URL_CHARS || /[\u0000-\u001f\u007f]/.test(trimmed)) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (parsed.username || parsed.password) return '';
    const href = parsed.href;
    return href.length <= MAX_SOURCE_URL_CHARS ? href : '';
  } catch {
    return '';
  }
}

function tokenEquals(actual: string | undefined, expected: string): boolean {
  if (!actual) return false;
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  if (response.writableEnded) return;
  response.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(payload));
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    size += buf.length;
    if (size > MAX_BODY_BYTES) {
      throw Object.assign(new Error('Request exceeds 256 KiB limit.'), { statusCode: 413 });
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('Request body must be valid JSON.'), { statusCode: 400 });
  }
}

/**
 * Localhost-only authenticated HTTP bridge hosted in Electron Main so the
 * Papilot backend (WriterAgent) can invoke built-in browser operations safely.
 * Zero Electron dependencies so it can be unit-tested in pure Node.
 */
export class BrowserBridgeServer {
  private readonly token = randomBytes(32).toString('hex');
  private readonly expectedAuth = `Bearer ${this.token}`;
  private server: Server | null = null;
  private boundPort = 0;
  private closed = false;

  constructor(private readonly handlers: BrowserBridgeHandlers) {}

  get authToken(): string {
    return this.token;
  }

  get url(): string {
    return this.boundPort ? `http://127.0.0.1:${this.boundPort}` : '';
  }

  async start(): Promise<{ url: string; token: string }> {
    if (this.closed) throw new Error('Browser bridge is closed.');
    if (this.server && this.boundPort) {
      return { url: this.url, token: this.token };
    }
    return new Promise((resolve, reject) => {
      const server = createServer((request, response) => {
        void this.handle(request, response).catch(error => {
          sendJson(response, 500, {
            ok: false,
            code: 'INTERNAL_ERROR',
            message: error instanceof Error ? error.message : String(error),
          });
        });
      });
      this.server = server;
      server.requestTimeout = 130_000;
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.unref();
        const address = server.address();
        this.boundPort = address && typeof address === 'object' ? address.port : 0;
        resolve({ url: this.url, token: this.token });
      });
    });
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (this.closed) {
      sendJson(response, 503, { ok: false, code: 'INTERNAL_ERROR', message: 'Browser bridge is closing.' });
      return;
    }
    // Reject cross-origin web requests (including empty Origin header) and DNS-rebinding host headers.
    if (request.headers.origin !== undefined || request.headers.host !== `127.0.0.1:${this.boundPort}`) {
      sendJson(response, 403, { ok: false, code: 'INVALID_REQUEST', message: 'Invalid browser bridge origin or host.' });
      return;
    }
    if (!tokenEquals(request.headers.authorization, this.expectedAuth)) {
      sendJson(response, 401, { ok: false, code: 'INVALID_REQUEST', message: 'Unauthorized browser bridge request.' });
      return;
    }

    if (request.method === 'GET' && request.url === '/browser/health') {
      sendJson(response, 200, { ok: true });
      return;
    }

    if (request.method !== 'POST') {
      sendJson(response, 405, { ok: false, code: 'INVALID_REQUEST', message: 'Method not allowed.' });
      return;
    }

    let body: unknown;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      const status = typeof (error as { statusCode?: unknown })?.statusCode === 'number'
        ? (error as { statusCode: number }).statusCode
        : 400;
      sendJson(response, status, {
        ok: false,
        code: 'INVALID_REQUEST',
        message: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    if (request.url === '/browser/turn-end') {
      const turnId = body && typeof body === 'object' ? (body as Record<string, unknown>).turnId : undefined;
      if (typeof turnId !== 'string' || !turnId.trim()) {
        sendJson(response, 400, { ok: false, code: 'INVALID_REQUEST', message: 'Missing turnId.' });
        return;
      }
      this.handlers.releaseTurn(turnId);
      sendJson(response, 200, { ok: true });
      return;
    }

    if (request.url === '/browser/read-download') {
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson(response, 400, { ok: false, code: 'INVALID_REQUEST', message: 'Expected JSON object body.' });
        return;
      }
      const raw = body as Record<string, unknown>;
      const projectId = typeof raw.projectId === 'string' ? raw.projectId.trim() : '';
      const downloadId = typeof raw.downloadId === 'string' ? raw.downloadId.trim() : '';
      if (!projectId || !downloadId) {
        sendJson(response, 400, { ok: false, code: 'INVALID_REQUEST', message: 'Missing projectId or downloadId.' });
        return;
      }
      if (!this.handlers.readDownload) {
        sendJson(response, 501, { ok: false, code: 'NOT_SUPPORTED', message: 'Browser download import is not enabled.' });
        return;
      }
      let file: BrowserBridgeDownloadFile | null = null;
      try {
        file = this.handlers.readDownload(projectId, downloadId);
      } catch (error) {
        sendJson(response, 500, {
          ok: false,
          code: 'INTERNAL_ERROR',
          message: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      if (!file) {
        sendJson(response, 404, {
          ok: false,
          code: 'NOT_FOUND',
          message: 'No completed PDF download with that ID was found for this document.',
        });
        return;
      }
      if (file.data.byteLength > MAX_DOWNLOAD_BYTES) {
        sendJson(response, 413, {
          ok: false,
          code: 'INVALID_REQUEST',
          message: 'Downloaded PDF exceeds the 100 MiB Library import limit.',
        });
        return;
      }
      if (response.writableEnded) return;
      const safeSourceUrl = safeHttpSourceUrl(file.url);
      response.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Length': String(file.data.byteLength),
        'Cache-Control': 'no-store',
        'X-Papilot-Filename': safeHeaderEncode(file.filename || 'download.pdf', MAX_FILENAME_CHARS),
        ...(safeSourceUrl ? { 'X-Papilot-Source-Url': safeHeaderEncode(safeSourceUrl, MAX_SOURCE_URL_CHARS) } : {}),
      });
      response.end(file.data);
      return;
    }

    if (request.url === '/browser/run') {
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson(response, 400, { ok: false, code: 'INVALID_REQUEST', message: 'Expected JSON object body.' });
        return;
      }
      const raw = body as Record<string, unknown>;
      const projectId = typeof raw.projectId === 'string' ? raw.projectId : '';
      const turnId = typeof raw.turnId === 'string' ? raw.turnId : '';
      const controller = new AbortController();
      const onClose = () => {
        if (!response.writableEnded) controller.abort();
      };
      response.once('close', onClose);
      try {
        const result = await this.handlers.run(projectId, turnId, raw.request, controller.signal);
        sendJson(response, 200, result);
      } catch (error) {
        sendJson(response, 500, {
          ok: false,
          code: 'INTERNAL_ERROR',
          message: error instanceof Error ? error.message : String(error),
        });
      } finally {
        response.off('close', onClose);
      }
      return;
    }

    sendJson(response, 404, { ok: false, code: 'INVALID_REQUEST', message: 'Unknown browser bridge endpoint.' });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const server = this.server;
    this.server = null;
    this.boundPort = 0;
    try { server?.close(); } catch { /* ignore */ }
    try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  }
}
