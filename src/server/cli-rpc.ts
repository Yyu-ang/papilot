import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  CLI_EXIT,
  CLI_MAX_BODY_BYTES,
  CLI_PROTOCOL_VERSION,
  CLI_RPC_PATH,
  removeCliDescriptor,
  signCliResponse,
  verifyCliRequest,
  writeCliDescriptor,
  type CliDescriptor,
} from '../../bin/cli-protocol.mjs';

const LOOPBACK_PEERS = new Set(['127.0.0.1', '::ffff:127.0.0.1']);
const FORBIDDEN_HEADER_PREFIXES = ['x-forwarded-', 'tailscale-', 'cf-'];
const FORBIDDEN_HEADERS = new Set(['origin', 'cookie', 'forwarded', 'x-real-ip', 'x-papilot-env']);

export interface CliErrorShape {
  code: string;
  message: string;
  hint?: string;
  retryable?: boolean;
  nextArgs?: string[];
  details?: Record<string, unknown>;
  exitCode?: number;
}

export class CliRpcError extends Error {
  readonly code: string;
  readonly hint?: string;
  readonly retryable: boolean;
  readonly nextArgs?: string[];
  readonly details?: Record<string, unknown>;
  readonly exitCode: number;

  constructor(shape: CliErrorShape) {
    super(shape.message);
    this.name = 'CliRpcError';
    this.code = shape.code;
    this.hint = shape.hint;
    this.retryable = Boolean(shape.retryable);
    this.nextArgs = shape.nextArgs;
    this.details = shape.details;
    this.exitCode = shape.exitCode ?? defaultExitForCode(shape.code);
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      ...(this.hint ? { hint: this.hint } : {}),
      retryable: this.retryable,
      ...(this.nextArgs ? { nextArgs: this.nextArgs } : {}),
      ...(this.details ? { details: this.details } : {}),
      exitCode: this.exitCode,
    };
  }
}

export function defaultExitForCode(code: string): number {
  if (code === 'INVALID_ARGS' || code === 'UNKNOWN_COMMAND' || code === 'UNKNOWN_METHOD') return CLI_EXIT.USAGE;
  if (code === 'SERVER_NOT_RUNNING' || code === 'AMBIGUOUS_SERVER' || code === 'AUTH_FAILED') return CLI_EXIT.UNREACHABLE;
  if (
    code === 'STALE_PDF'
    || code === 'STALE_REVISION'
    || code === 'STALE_SENTENCE'
    || code === 'STALE_BUILD'
    || code === 'REQUEST_ID_REUSED'
    || code === 'WORKTREE_NOT_REGISTERED'
    || code === 'PAPER_NOT_REGISTERED'
    || code === 'CONFLICT'
  ) return CLI_EXIT.CONFLICT;
  return CLI_EXIT.RUNTIME;
}

export interface CliRpcRequest {
  method: string;
  params: Record<string, unknown>;
  context: {
    cwd?: string;
    paper?: string;
    doc?: string;
  };
}

export type CliRpcDispatch = (request: CliRpcRequest, meta: { instanceId: string; runtimeKind: 'desktop' | 'server'; dataDir: string }) => Promise<unknown>;

function hasForbiddenHeaders(headers: IncomingMessage['headers']): boolean {
  for (const rawKey of Object.keys(headers)) {
    const key = rawKey.toLowerCase();
    if (FORBIDDEN_HEADERS.has(key)) return true;
    if (FORBIDDEN_HEADER_PREFIXES.some(prefix => key.startsWith(prefix))) return true;
  }
  return false;
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > CLI_MAX_BODY_BYTES) {
      throw new CliRpcError({
        code: 'PAYLOAD_TOO_LARGE',
        message: 'CLI RPC request exceeds 256 KiB. Split the work into smaller calls.',
        exitCode: CLI_EXIT.USAGE,
      });
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export interface CliRpcServerOptions {
  dataDir: string;
  runtimeKind: 'desktop' | 'server';
  dispatch: CliRpcDispatch;
  /** Skip publishing cli.json (e.g. during update probes). */
  publishDescriptor?: boolean;
}

/**
 * Dedicated loopback-only RPC server for external-agent CLI invocations.
 * Completely isolated from Fastify's access.ts/Connect/Tailscale/CSRF pipeline.
 * Every request and response is authenticated via bidirectional HMAC-SHA256
 * with per-request nonces and anti-replay protection.
 */
export class CliRpcServer {
  readonly instanceId = randomUUID();
  readonly secret = randomBytes(32).toString('hex');
  readonly runtimeKind: 'desktop' | 'server';
  readonly dataDir: string;
  private readonly publishDescriptor: boolean;
  private readonly dispatch: CliRpcDispatch;
  private readonly seenNonces = new Map<string, number>();
  private server: Server | null = null;
  private port = 0;
  private published = false;
  private closed = false;
  private descriptorPath: string | null = null;

  constructor(options: CliRpcServerOptions) {
    this.dataDir = options.dataDir;
    this.runtimeKind = options.runtimeKind;
    this.dispatch = options.dispatch;
    this.publishDescriptor = options.publishDescriptor !== false;
  }

  get address(): { port: number; descriptorPath: string | null } {
    return { port: this.port, descriptorPath: this.descriptorPath };
  }

  get descriptor(): CliDescriptor {
    return {
      protocolVersion: CLI_PROTOCOL_VERSION,
      instanceId: this.instanceId,
      runtimeKind: this.runtimeKind,
      pid: process.pid,
      port: this.port,
      secret: this.secret,
      startedAt: new Date().toISOString(),
    };
  }

  async start(): Promise<boolean> {
    if (this.closed) return false;
    const server = createServer((req, res) => {
      void this.handle(req, res);
    });
    server.requestTimeout = 180_000;
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        server.unref();
        this.port = (server.address() as { port: number }).port;
        resolve();
      });
    });

    if (this.publishDescriptor) {
      try {
        this.descriptorPath = writeCliDescriptor(this.dataDir, this.descriptor);
        this.published = true;
      } catch (error) {
        // Fail closed on CLI RPC if private descriptor permissions cannot be guaranteed,
        // without blocking Desktop or server startup.
        await this.close();
        console.warn(`Papilot CLI RPC disabled: could not write private descriptor (${error instanceof Error ? error.message : String(error)}).`);
        return false;
      }
    }
    return true;
  }

  private sendUnsigned(res: ServerResponse, statusCode: number, payload: unknown) {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(body);
  }

  private sendSigned(res: ServerResponse, statusCode: number, payload: unknown, requestNonce: string) {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const authHeaders = signCliResponse({
      secret: this.secret,
      instanceId: this.instanceId,
      statusCode,
      bodyBytes: body,
      requestNonce,
    });
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...authHeaders,
    });
    res.end(body);
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const peer = req.socket.remoteAddress || '';
    const expectedHost = `127.0.0.1:${this.port}`;
    if (
      this.closed
      || !LOOPBACK_PEERS.has(peer)
      || req.headers.host !== expectedHost
      || hasForbiddenHeaders(req.headers)
      || req.method !== 'POST'
      || req.url !== CLI_RPC_PATH
    ) {
      this.sendUnsigned(res, 403, { ok: false, error: { code: 'AUTH_FAILED', message: 'Forbidden CLI RPC connection.', retryable: false, exitCode: CLI_EXIT.UNREACHABLE } });
      return;
    }

    const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/json') {
      this.sendUnsigned(res, 415, { ok: false, error: { code: 'INVALID_ARGS', message: 'CLI RPC requires application/json.', retryable: false, exitCode: CLI_EXIT.USAGE } });
      return;
    }

    let rawBody: Buffer;
    try {
      rawBody = await readBody(req);
    } catch (error) {
      const err = error instanceof CliRpcError ? error : new CliRpcError({ code: 'INTERNAL_ERROR', message: error instanceof Error ? error.message : String(error) });
      this.sendUnsigned(res, 413, { ok: false, error: err.toJSON() });
      return;
    }

    const auth = verifyCliRequest({
      secret: this.secret,
      instanceId: this.instanceId,
      headers: req.headers,
      method: req.method,
      rpcPath: req.url,
      bodyBytes: rawBody,
      seenNonces: this.seenNonces,
    });
    if (!auth.ok) {
      this.sendUnsigned(res, 403, { ok: false, error: { code: 'AUTH_FAILED', message: auth.error, retryable: false, exitCode: CLI_EXIT.UNREACHABLE } });
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody.toString('utf8'));
    } catch {
      this.sendSigned(res, 400, { ok: false, error: { code: 'INVALID_ARGS', message: 'Malformed JSON body.', retryable: false, exitCode: CLI_EXIT.USAGE } }, auth.nonce);
      return;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      this.sendSigned(res, 400, { ok: false, error: { code: 'INVALID_ARGS', message: 'CLI RPC payload must be a JSON object.', retryable: false, exitCode: CLI_EXIT.USAGE } }, auth.nonce);
      return;
    }

    const record = parsed as Record<string, unknown>;
    const method = typeof record.method === 'string' ? record.method.trim() : '';
    if (!method) {
      this.sendSigned(res, 400, { ok: false, error: { code: 'INVALID_ARGS', message: 'Missing RPC method.', retryable: false, exitCode: CLI_EXIT.USAGE } }, auth.nonce);
      return;
    }
    const params = record.params && typeof record.params === 'object' && !Array.isArray(record.params)
      ? record.params as Record<string, unknown>
      : {};
    const rawContext = record.context && typeof record.context === 'object' && !Array.isArray(record.context)
      ? record.context as Record<string, unknown>
      : {};
    const context = {
      ...(typeof rawContext.cwd === 'string' ? { cwd: rawContext.cwd } : {}),
      ...(typeof rawContext.paper === 'string' ? { paper: rawContext.paper } : {}),
      ...(typeof rawContext.doc === 'string' ? { doc: rawContext.doc } : {}),
    };

    try {
      if (method === 'ping') {
        this.sendSigned(res, 200, {
          ok: true,
          data: {
            protocolVersion: CLI_PROTOCOL_VERSION,
            instanceId: this.instanceId,
            runtimeKind: this.runtimeKind,
            pid: process.pid,
          },
        }, auth.nonce);
        return;
      }
      const data = await this.dispatch({ method, params, context }, {
        instanceId: this.instanceId,
        runtimeKind: this.runtimeKind,
        dataDir: this.dataDir,
      });
      this.sendSigned(res, 200, { ok: true, data }, auth.nonce);
    } catch (error) {
      if (error instanceof CliRpcError) {
        const status = error.exitCode === CLI_EXIT.USAGE ? 400 : error.exitCode === CLI_EXIT.CONFLICT ? 409 : 500;
        this.sendSigned(res, status, { ok: false, error: error.toJSON() }, auth.nonce);
        return;
      }
      const errObj = error as { message?: string; statusCode?: number; code?: string };
      const status = typeof errObj?.statusCode === 'number' && errObj.statusCode >= 400 && errObj.statusCode < 600 ? errObj.statusCode : 400;
      const code = status === 409 ? 'CONFLICT' : 'RUNTIME_ERROR';
      const cliErr = new CliRpcError({
        code,
        message: error instanceof Error ? error.message : String(error),
        exitCode: status === 409 ? CLI_EXIT.CONFLICT : CLI_EXIT.RUNTIME,
      });
      this.sendSigned(res, status, { ok: false, error: cliErr.toJSON() }, auth.nonce);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.seenNonces.clear();
    if (this.published) {
      removeCliDescriptor(this.dataDir, this.instanceId);
      this.published = false;
    }
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
}
