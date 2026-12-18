import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';

// Opt-in geometry reports from the PDF reader (viewport/container/page
// measurements, scale, crop, build, UA — never paper content). They exist so
// a phone reader cropped in ways simulation cannot reproduce can report its
// real numbers while debugging, so they stay off unless the operator sets
// PAPILOT_CLIENT_DIAGNOSTICS=1: with the flag unset the routes are not
// registered at all and the reader never sends anything.
export const clientDiagnosticsEnabled = (env: NodeJS.ProcessEnv = process.env) => env.PAPILOT_CLIENT_DIAGNOSTICS === '1';

// One report is a few hundred bytes; the log keeps only the newest reports
// so a stuck reader cannot fill the data directory.
const MAX_REPORT_BYTES = 8192;
const MAX_LOG_BYTES = 256 * 1024;
const KEPT_REPORTS = 20;

const invalid = () => Object.assign(new Error('Invalid diagnostic report.'), { statusCode: 400 });

function text(value: unknown, limit: number): string {
  if (typeof value !== 'string' || value.length > limit) throw invalid();
  return value;
}

function number(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 1e7) throw invalid();
  return value;
}

function numbers(value: unknown, lengths: number[]): number[] {
  if (!Array.isArray(value) || !lengths.includes(value.length)) throw invalid();
  return value.map(number);
}

function box(value: unknown): { w: number; h: number; left: number; top: number } | null {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const { w, h, left, top } = value as Record<string, unknown>;
  return { w: number(w), h: number(h), left: number(left), top: number(top) };
}

/** The whitelisted report, or a 400. Unknown fields are dropped, never stored. */
export function sanitizeClientDiagnostic(body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid();
  const report = body as Record<string, unknown>;
  const event = text(report.event, 32);
  if (!['pagesinit', 'pagerendered', 'scalechanging'].includes(event)) throw invalid();
  if (typeof report.sessionZoom !== 'boolean') throw invalid();
  const storedZoom = report.storedZoom === null ? null : text(report.storedZoom, 32);
  const scaleValue = typeof report.scaleValue === 'number' ? number(report.scaleValue) : text(report.scaleValue, 32);
  return {
    event,
    build: text(report.build, 64),
    ua: text(report.ua, 512),
    inner: numbers(report.inner, [2]),
    visual: report.visual === null ? null : numbers(report.visual, [2, 3]),
    dpr: number(report.dpr),
    container: numbers(report.container, [2]),
    scroll: numbers(report.scroll, [2]),
    scale: number(report.scale),
    scaleValue,
    sessionZoom: report.sessionZoom,
    storedZoom,
    crop: numbers(report.crop, [4]),
    page: box(report.page),
    canvas: box(report.canvas),
    textLayer: box(report.textLayer),
    noteLayer: box(report.noteLayer),
    mark: box(report.mark),
    tag: box(report.tag),
  };
}

export type ClientDiagnostic = ReturnType<typeof sanitizeClientDiagnostic>;

/** Append one report, rotating the log back under its cap first. */
export function appendClientDiagnostic(file: string, report: ClientDiagnostic, at = new Date()) {
  const line = JSON.stringify({ at: at.toISOString(), ...report });
  if (line.length > MAX_REPORT_BYTES) throw invalid();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let existing = '';
  try { existing = fs.readFileSync(file, 'utf8'); } catch { /* first report */ }
  if (existing.length + line.length + 1 > MAX_LOG_BYTES) {
    // Keep the newest half of the budget so rotation stays infrequent.
    const lines = existing.split('\n').filter(Boolean);
    while (lines.length && lines.join('\n').length > MAX_LOG_BYTES / 2) lines.shift();
    existing = lines.length ? lines.join('\n') + '\n' : '';
    fs.writeFileSync(file, existing);
  }
  fs.appendFileSync(file, line + '\n');
}

export function readClientDiagnostics(file: string) {
  let lines: string[] = [];
  try { lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).slice(-KEPT_REPORTS); } catch { /* none reported yet */ }
  return lines.map(line => { try { return JSON.parse(line); } catch { return line; } });
}

/**
 * Register the report routes. Call only when enabled. The POST keeps the
 * app's normal CSRF check (no opt-out), and reading reports back is limited
 * to browsers on this computer, like the desktop update routes.
 */
export function registerClientDiagnostics(app: FastifyInstance, { file, local }: { file: string; local: (request: FastifyRequest) => boolean }) {
  app.post('/api/client-diagnostics', request => {
    appendClientDiagnostic(file, sanitizeClientDiagnostic(request.body));
    return { ok: true };
  });
  app.get('/api/client-diagnostics', request => {
    if (!local(request)) throw Object.assign(new Error('Client diagnostics are only readable on this computer.'), { statusCode: 403 });
    return { reports: readClientDiagnostics(file) };
  });
}
