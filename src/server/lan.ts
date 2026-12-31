import { randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { sha256Hex } from './connect/crypto.ts';
import { ANDROID_LAUNCHER_ORIGINS } from './access.ts';
import { isLocalRequest } from './security.ts';

// Local-network access: an independent proxy listener on 0.0.0.0 that forwards
// to the loopback main server after a device pairs with a short-lived code.
// The main listener and its authorize/CSRF guard are untouched; forwarded
// requests look like ordinary local requests (Host/Origin rewritten, proxy
// identity headers stripped), so every existing check still applies. The
// pairing shape follows Ovis: the host shows a code, the device enters it
// once, and a long-lived device cookie keeps it paired until revoked here.
// Session tokens reuse the Connect conventions (random 32-byte token, only
// its SHA-256 hash stored, HttpOnly SameSite=Lax cookie); Connect's own
// session store cannot be reused because its sessions are in-memory,
// one-hour, non-renewable and bound to a cloud account and DPoP key, while
// paired LAN devices must survive restarts and be individually revocable.

export const LAN_DEFAULT_PORT = 7275;
export const LAN_COOKIE = 'papilot_lan_session';
const PAIRING_CODE_TTL_MS = 10 * 60 * 1000;
const DEVICE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_PAIR_FAILURES = 5;
// A second, global budget: rotating source addresses must not multiply the
// guesses against a 6-digit code, so failures from every address also count
// toward one shared lockout.
const MAX_GLOBAL_PAIR_FAILURES = 10;
const PAIR_LOCK_MS = 5 * 60 * 1000;
const MAX_PAIR_BODY_BYTES = 16 * 1024;
// Bodies are read before the code is checked, so the number of attempts in
// flight has to be bounded too: a slow-body flood must not queue unbounded
// work behind one 6-digit code.
const MAX_PAIR_IN_FLIGHT = 8;

export interface LanDevice {
  id: string;
  tokenHash: string;
  name: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAtMs: number;
}

interface LanState {
  enabled: boolean;
  port: number;
  devices: LanDevice[];
}

export interface LanStatus {
  enabled: boolean;
  listening: boolean;
  port: number;
  addresses: string[];
  pairingCode: string | null;
  pairingCodeExpiresAt: string | null;
  devices: { id: string; name: string; createdAt: string; lastSeenAt: string }[];
  error: string | null;
}

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

/** Addresses worth showing in Settings: private (RFC 1918), CGNAT/Tailscale
 *  (100.64.0.0/10) and link-local (169.254.0.0/16). A public address on some
 *  interface is never listed, so Settings does not invite pairing over the
 *  internet; the plain-HTTP warning covers the rest. */
export function isLanAddress(address: string): boolean {
  const parts = address.split('.');
  if (parts.length !== 4) return false;
  const octets = parts.map(part => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  if (octets.some(octet => !Number.isInteger(octet) || octet > 255)) return false;
  const [a, b] = octets;
  return a === 10
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254);
}

function stripForwardedHeaders(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (value === undefined || HOP_BY_HOP.has(lower)) continue;
    if (lower.startsWith('x-forwarded-') || lower.startsWith('tailscale-') || lower.startsWith('cf-') || lower === 'x-papilot-lan-proxy') continue;
    out[lower] = value;
  }
  return out;
}

function parseCookies(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const part of (header || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    let value = part.slice(eq + 1).trim();
    try { value = decodeURIComponent(value); } catch { /* keep raw */ }
    if (name) cookies.set(name, value);
  }
  return cookies;
}

function withoutLanCookie(header: string | undefined): string | undefined {
  const kept = (header || '').split(';').map(part => part.trim()).filter(part => part && !part.startsWith(`${LAN_COOKIE}=`));
  return kept.length ? kept.join('; ') : undefined;
}

function deviceNameFromUserAgent(userAgent: string | undefined): string {
  const ua = userAgent || '';
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/Android/i.test(ua)) return 'Android device';
  if (/Windows/i.test(ua)) return 'Windows computer';
  if (/Macintosh|Mac OS/i.test(ua)) return 'Mac';
  if (/Linux/i.test(ua)) return 'Linux computer';
  return 'Paired device';
}

const PAIRING_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Papilot</title>
<style>body{font-family:system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#faf9f7;color:#1c1a17}
main{width:min(92vw,340px);padding:28px;border:1px solid #e5e0d8;border-radius:16px;background:#fff}
h1{font-size:20px;margin:0 0 8px}p{color:#6b665e;font-size:14px;line-height:1.5;margin:0 0 18px}
input{width:100%;box-sizing:border-box;font-size:24px;letter-spacing:.35em;text-align:center;padding:12px;border:1px solid #d8d2c8;border-radius:10px}
button{width:100%;margin-top:14px;padding:12px;font-size:16px;border:0;border-radius:10px;background:#1c1a17;color:#fff}
#error{color:#b3261e;min-height:20px;margin:10px 0 0;font-size:14px}</style></head>
<body><main><h1>Pair this device</h1>
<p>Enter the pairing code shown in Papilot Settings on your computer.<br>输入电脑上 Papilot 设置中显示的配对码。</p>
<form id="pair"><input id="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="000000" aria-label="Pairing code">
<button type="submit">Pair</button><p id="error" role="alert"></p></form></main>
<script>
document.getElementById('pair').addEventListener('submit', async event => {
  event.preventDefault();
  const error = document.getElementById('error');
  error.textContent = '';
  try {
    const response = await fetch('/api/lan/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: document.getElementById('code').value.trim() }) });
    if (response.ok) { location.reload(); return; }
    const value = await response.json().catch(() => ({}));
    error.textContent = value.error || 'Pairing failed. Check the code and try again.';
  } catch { error.textContent = 'Could not reach Papilot. Check the connection and try again.'; }
});
</script></body></html>`;

export class LanAccess {
  private state: LanState = { enabled: false, port: LAN_DEFAULT_PORT, devices: [] };
  private server: http.Server | null = null;
  // A listener that has been asked to start but has not reached its listen
  // callback yet. Tracked so a shutdown that arrives mid-start still closes it.
  private startingServer: http.Server | null = null;
  private startPromise: Promise<void> | null = null;
  private listeningPort = 0;
  private sockets = new Map<net.Socket, Set<string>>();
  private pending: Promise<unknown> = Promise.resolve();

  // Include the listen callback in the same queue as shutdown and port changes.
  private sequence<T>(operation: () => Promise<T>) {
    const result = this.pending.then(operation, operation);
    this.pending = result;
    return result;
  }
  private pairing: { code: string; codeHash: string; expiresAtMs: number } | null = null;
  private failures = new Map<string, { count: number; lockedUntilMs: number }>();
  private globalFailures = { count: 0, lockedUntilMs: 0 };
  private pairInFlight = 0;
  private lastError: string | null = null;
  private lastPersistedSeen = new Map<string, number>();

  constructor(private readonly dataDir: string, private readonly getMainPort: () => number) {
    this.state = this.readState();
  }

  private get filePath() { return path.join(this.dataDir, 'lan.json'); }

  private readState(): LanState {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<LanState>;
      const port = Number.isInteger(parsed.port) && parsed.port! >= 1 && parsed.port! <= 65535 ? parsed.port! : LAN_DEFAULT_PORT;
      const devices = Array.isArray(parsed.devices)
        ? parsed.devices.filter((d): d is LanDevice => Boolean(d && typeof d.id === 'string' && typeof d.tokenHash === 'string' && typeof d.expiresAtMs === 'number' && d.expiresAtMs > Date.now()))
        : [];
      return { enabled: parsed.enabled === true, port, devices };
    } catch {
      return { enabled: false, port: LAN_DEFAULT_PORT, devices: [] };
    }
  }

  private persist() {
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, this.filePath);
      fs.chmodSync(this.filePath, 0o600);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  addresses(): string[] {
    const found: string[] = [];
    for (const entries of Object.values(os.networkInterfaces())) {
      for (const entry of entries || []) {
        if (entry.family === 'IPv4' && !entry.internal && isLanAddress(entry.address) && !found.includes(entry.address)) found.push(entry.address);
      }
    }
    return found.sort();
  }

  status(): LanStatus {
    const pairing = this.pairing && this.pairing.expiresAtMs > Date.now() ? this.pairing : null;
    if (!pairing) this.pairing = null;
    return {
      enabled: this.state.enabled,
      listening: Boolean(this.server?.listening),
      port: this.state.port,
      addresses: this.addresses().map(address => `http://${address}:${this.state.port}`),
      pairingCode: pairing?.code ?? null,
      pairingCodeExpiresAt: pairing ? new Date(pairing.expiresAtMs).toISOString() : null,
      devices: this.state.devices
        .filter(device => device.expiresAtMs > Date.now())
        .map(({ id, name, createdAt, lastSeenAt }) => ({ id, name, createdAt, lastSeenAt })),
      error: this.lastError,
    };
  }

  /** Restore the listener on boot when the user left LAN access enabled. */
  startOnBoot() { return this.sequence(() => this.restoreListener()); }

  private async restoreListener(): Promise<void> {
    if (this.state.enabled) await this.listen().catch(error => { this.lastError = error instanceof Error ? error.message : String(error); });
  }

  setEnabled(enabled: boolean) { return this.sequence(() => this.changeEnabled(enabled)); }

  private async changeEnabled(enabled: boolean): Promise<LanStatus> {
    if (enabled) {
      await this.listen();
      if (!this.server) throw Object.assign(new Error('LAN access could not start listening.'), { statusCode: 409 });
      this.state.enabled = true;
      if (!this.pairing || this.pairing.expiresAtMs <= Date.now()) this.regeneratePairingCode();
    } else {
      this.state.enabled = false;
      this.pairing = null;
      await this.stopListening();
    }
    this.persist();
    return this.status();
  }

  setPort(port: number) { return this.sequence(() => this.changePort(port)); }

  private async changePort(port: number): Promise<LanStatus> {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw Object.assign(new Error('Choose a port between 1 and 65535.'), { statusCode: 400 });
    if (port === this.getMainPort()) throw Object.assign(new Error('That port is already used by Papilot itself. Choose another port.'), { statusCode: 400 });
    const wasListening = Boolean(this.server);
    if (wasListening) await this.stopListening();
    const previous = this.state.port;
    this.state.port = port;
    try {
      if (this.state.enabled) await this.listen();
    } catch (error) {
      this.state.port = previous;
      if (this.state.enabled) await this.listen().catch(() => undefined);
      throw error;
    }
    this.persist();
    return this.status();
  }

  regeneratePairingCode(): LanStatus {
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    this.pairing = { code, codeHash: sha256Hex(code), expiresAtMs: Date.now() + PAIRING_CODE_TTL_MS };
    // Deliberately keep the failure counters and any lockout: issuing a new
    // code must not hand an attacker a fresh guessing budget.
    return this.status();
  }

  revokeDevice(id: string): LanStatus {
    this.state.devices = this.state.devices.filter(device => device.id !== id);
    this.disconnectDevice(id);
    this.lastPersistedSeen.delete(id);
    this.persist();
    return this.status();
  }

  revokeAllDevices(): LanStatus {
    this.state.devices = [];
    for (const [socket, ids] of this.sockets) {
      if (!ids.size) continue;
      this.sockets.delete(socket);
      socket.destroy();
    }
    this.lastPersistedSeen.clear();
    this.persist();
    return this.status();
  }

  /** Drop every live SSE/WebSocket connection authenticated with a device, so
   *  revoking takes effect on open streams instead of only on the next request. */
  private disconnectDevice(id: string) {
    for (const [socket, ids] of this.sockets) {
      if (!ids.has(id)) continue;
      ids.delete(id);
      this.sockets.delete(socket);
      socket.destroy();
    }
  }

  close() { return this.sequence(() => this.stopListening()); }

  private listen(): Promise<void> {
    if (this.server) return Promise.resolve();
    // One start at a time, shared by every caller that arrives while it runs.
    if (!this.startPromise) this.startPromise = this.startListener().finally(() => { this.startPromise = null; });
    return this.startPromise;
  }

  private startListener(): Promise<void> {
    const port = this.state.port;
    const server = http.createServer((request, response) => { void this.handle(request, response); });
    server.on('connection', socket => {
      this.sockets.set(socket, new Set());
      socket.on('close', () => this.sockets.delete(socket));
    });
    server.on('upgrade', (request, socket, head) => this.handleUpgrade(request, socket as net.Socket, head));
    // Track the listener from the moment it is asked to start, not only after
    // the listen callback: a shutdown that lands in between must still stop it.
    this.startingServer = server;
    return new Promise((resolve, reject) => {
      const onError = (error: Error) => {
        this.startingServer = null;
        this.server = null;
        this.listeningPort = 0;
        this.lastError = error.message;
        server.close(() => undefined);
        reject(Object.assign(new Error(`Could not listen on port ${port}: ${error.message}`), { statusCode: 409 }));
      };
      server.once('error', onError);
      // A close that lands before this listener ever reports 'listening' (a
      // shutdown during start) must settle the start instead of leaving it pending.
      server.once('close', () => {
        server.off('error', onError);
        if (this.startingServer === server) this.startingServer = null;
        resolve();
      });
      server.listen(port, '0.0.0.0', () => {
        server.off('error', onError);
        server.on('error', error => { this.lastError = error.message; });
        if (this.startingServer !== server) {
          // A shutdown ran while this listener was starting: close it instead of
          // registering a server that nothing is tracking any more.
          this.startingServer = null;
          server.close(() => undefined);
          resolve();
          return;
        }
        this.startingServer = null;
        this.server = server;
        this.listeningPort = port;
        this.lastError = null;
        resolve();
      });
    });
  }

  private async stopListening(): Promise<void> {
    const starting = this.startingServer;
    const server = this.server;
    this.startingServer = null;
    this.server = null;
    this.listeningPort = 0;
    for (const socket of this.sockets.keys()) socket.destroy();
    this.sockets.clear();
    const closing = [server, starting].filter((value): value is http.Server => Boolean(value));
    if (!closing.length) return;
    await Promise.all(closing.map(close => new Promise<void>(done => { close.close(() => done()); })));
  }

  private authenticate(request: http.IncomingMessage): LanDevice | null {
    const token = parseCookies(request.headers.cookie).get(LAN_COOKIE);
    if (!token) return null;
    const tokenHash = sha256Hex(token);
    const device = this.state.devices.find(candidate => candidate.tokenHash === tokenHash && candidate.expiresAtMs > Date.now());
    if (!device) return null;
    this.sockets.get(request.socket)?.add(device.id);
    const now = Date.now();
    if (now - (this.lastPersistedSeen.get(device.id) || 0) > 60_000) {
      device.lastSeenAt = new Date(now).toISOString();
      this.lastPersistedSeen.set(device.id, now);
      try { this.persist(); } catch { /* last-seen is cosmetic */ }
    }
    return device;
  }

  /** Validate Host and Origin against the address this listener was reached
   *  on. Nothing is rewritten until this passes: a cross-site page cannot ride
   *  a paired cookie and rely on the proxy to make its Origin look local. */
  private validateOrigin(request: http.IncomingMessage): { origin: string | null } | null {
    const address = request.socket.localAddress;
    if (!address) return null;
    const port = this.listeningPort || this.state.port;
    const suffix = port === 80 ? '' : ':' + port;
    const host = String(request.headers.host || '').toLowerCase();
    const allowed = new Set([address.toLowerCase() + suffix]);
    if (address === '127.0.0.1' || address === '::1') allowed.add('localhost' + suffix);
    if (!allowed.has(host)) return null;
    // Browsers mark cross-site requests; refuse them even without an Origin.
    if (String(request.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site') return null;
    const origin = request.headers.origin;
    if (origin === undefined) return { origin: null };
    if (typeof origin !== 'string' || origin.toLowerCase() !== 'http://' + host) return null;
    return { origin };
  }

  /** The launcher origin of an Android launcher health probe, or null. */
  private launcherHealthOrigin(request: http.IncomingMessage): string | null {
    const origin = request.headers.origin;
    if (typeof origin !== 'string' || !ANDROID_LAUNCHER_ORIGINS.has(origin.toLowerCase())) return null;
    // Same address rule as sameOrigin(): the probe must arrive on this listener's
    // own address, so a forwarded or rewritten Host cannot borrow it.
    const address = request.socket.localAddress;
    const suffix = this.state.port === 80 ? '' : ':' + this.state.port;
    const host = request.headers.host || '';
    if (!address || (host !== address + suffix && !(address === '127.0.0.1' && host === 'localhost' + suffix))) return null;
    return origin;
  }

  private async handle(request: http.IncomingMessage, response: http.ServerResponse) {
    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(request.url || '/', 'http://localhost').pathname);
    } catch {
      return this.json(response, 400, { error: 'Invalid request URL.' });
    }
    const method = (request.method || 'GET').toUpperCase();
    // The Android launcher page (https://localhost) probes /api/health before
    // navigating to the server the user typed, which is cross-origin by nature.
    // That single read may come from the launcher's own origin; every other
    // request keeps the same-origin rule, and the CORS header is added when the
    // answer comes back.
    const launcherProbeOrigin = method === 'GET' && pathname === '/api/health' ? this.launcherHealthOrigin(request) : null;
    // The launcher probe is the one cross-origin request the proxy answers, so it
    // is judged by its own origin allowlist instead of the same-origin rule below.
    if (!launcherProbeOrigin && !this.validateOrigin(request)) return this.json(response, 403, { error: 'The request origin does not match.' });

    if (method === 'POST' && pathname === '/api/lan/pair') return this.pair(request, response);
    // LAN and MCP settings are managed only from this computer; never forward them.
    if (pathname === '/api/lan' || pathname.startsWith('/api/lan/')) {
      return this.json(response, 403, { error: 'Local network settings are only available on this computer.' });
    }
    if (pathname === '/api/mcp-settings' || pathname.startsWith('/api/mcp-settings/')) {
      return this.json(response, 403, { error: 'MCP settings are only available on this computer.' });
    }
    if (method === 'GET' && pathname === '/api/health') return this.forward(request, response, launcherProbeOrigin);
    // The local MCP endpoint refuses forwarded requests itself (loopback_open
    // and the static bearer are true-loopback only; outside connectors use
    // OAuth at the Cloudflare Edge). The proxy marker keeps a forwarded
    // request from looking like loopback.
    if (pathname === '/mcp') return this.forward(request, response);
    if (!this.authenticate(request)) {
      if (method === 'GET' || method === 'HEAD') {
        if (/^\/(api|review|oauth)(\/|$)/.test(pathname)) return this.json(response, 401, { error: 'Pair this device to access Papilot.', lanAuthRequired: true });
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        return response.end(method === 'HEAD' ? undefined : PAIRING_PAGE);
      }
      return this.json(response, 401, { error: 'Pair this device to access Papilot.', lanAuthRequired: true });
    }
    return this.forward(request, response);
  }

  /** Milliseconds left on the strictest pairing lockout that applies to an
   *  address. Read and applied in one synchronous turn. */
  private pairLockoutMs(remote: string, now: number): number {
    const until = Math.max(this.failures.get(remote)?.lockedUntilMs ?? 0, this.globalFailures.lockedUntilMs);
    return until > now ? until - now : 0;
  }

  /** Reserve one attempt before any body is read. A locked-out address is
   *  refused without waiting for a body, and the in-flight cap bounds how many
   *  unaccounted attempts a slow-body flood can queue. */
  private reservePairAttempt(remote: string, now: number): 'ok' | 'locked' | 'busy' {
    if (this.pairLockoutMs(remote, now) > 0) return 'locked';
    if (this.pairInFlight >= MAX_PAIR_IN_FLIGHT) return 'busy';
    this.pairInFlight += 1;
    return 'ok';
  }

  private releasePairAttempt() {
    if (this.pairInFlight > 0) this.pairInFlight -= 1;
  }

  /** Record one failed attempt and report whether the address is locked out
   *  afterwards. An already engaged lock wins: an attempt that was in flight
   *  when the lock engaged must not reset the budget and reopen pairing. */
  private recordPairFailure(remote: string, now: number): boolean {
    if (this.pairLockoutMs(remote, now) > 0) return true;
    const count = (this.failures.get(remote)?.count ?? 0) + 1;
    this.failures.set(remote, count >= MAX_PAIR_FAILURES
      ? { count: 0, lockedUntilMs: now + PAIR_LOCK_MS }
      : { count, lockedUntilMs: 0 });
    const globalCount = this.globalFailures.count + 1;
    this.globalFailures = globalCount >= MAX_GLOBAL_PAIR_FAILURES
      ? { count: 0, lockedUntilMs: now + PAIR_LOCK_MS }
      : { count: globalCount, lockedUntilMs: 0 };
    return this.pairLockoutMs(remote, now) > 0;
  }

  private tooManyPairAttempts(response: http.ServerResponse) {
    return this.json(response, 429, { error: 'Too many pairing attempts. Wait a few minutes and try again.' });
  }

  private async pair(request: http.IncomingMessage, response: http.ServerResponse) {
    const remote = request.socket.remoteAddress || 'unknown';
    const reservation = this.reservePairAttempt(remote, Date.now());
    if (reservation !== 'ok') return this.tooManyPairAttempts(response);
    try {
      const body = await new Promise<string>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        request.on('data', chunk => { size += chunk.length; if (size > MAX_PAIR_BODY_BYTES) { reject(new Error('too large')); request.destroy(); } else chunks.push(chunk); });
        request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        request.on('error', reject);
      }).catch(() => null);
      // Re-check after the last await, in the same synchronous turn that records
      // the outcome below: attempts that overlapped this read may have spent the
      // budget in the meantime.
      if (this.pairLockoutMs(remote, Date.now()) > 0) return this.tooManyPairAttempts(response);
      if (body === null) return this.json(response, 400, { error: 'Invalid pairing request.' });
      let code = '';
      let name = '';
      try {
        const parsed = JSON.parse(body) as { code?: unknown; name?: unknown };
        code = typeof parsed.code === 'string' ? parsed.code.trim() : '';
        name = typeof parsed.name === 'string' ? parsed.name.trim().slice(0, 60) : '';
      } catch {
        const params = new URLSearchParams(body);
        code = (params.get('code') || '').trim();
        name = (params.get('name') || '').trim().slice(0, 60);
      }
      const pairing = this.pairing && this.pairing.expiresAtMs > Date.now() ? this.pairing : null;
      const submitted = Buffer.from(sha256Hex(code));
      const expected = Buffer.from(pairing?.codeHash || sha256Hex(''));
      const matches = Boolean(pairing) && submitted.length === expected.length && timingSafeEqual(submitted, expected);
      if (!matches) {
        const locked = this.recordPairFailure(remote, Date.now());
        return this.json(response, locked ? 429 : 401, {
          error: locked
            ? 'Too many pairing attempts. Wait a few minutes and try again.'
            : pairing ? 'That pairing code is not correct.' : 'The pairing code has expired. Generate a new one in Settings.',
        });
      }
      // One-time code: consumed on success, a new one is generated in Settings.
      // A correct code also clears the failure budgets; only someone holding
      // the code can trigger that.
      this.pairing = null;
      this.failures.delete(remote);
      this.globalFailures = { count: 0, lockedUntilMs: 0 };
      const token = `plan_${randomBytes(32).toString('base64url')}`;
      const now = Date.now();
      this.state.devices = this.state.devices.filter(device => device.expiresAtMs > now);
      this.state.devices.push({
        id: randomUUID(),
        tokenHash: sha256Hex(token),
        name: name || deviceNameFromUserAgent(request.headers['user-agent']),
        createdAt: new Date(now).toISOString(),
        lastSeenAt: new Date(now).toISOString(),
        expiresAtMs: now + DEVICE_TTL_MS,
      });
      this.persist();
      response.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'Set-Cookie': `${LAN_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(DEVICE_TTL_MS / 1000)}`,
      });
      response.end(JSON.stringify({ ok: true }));
    } finally {
      this.releasePairAttempt();
    }
  }

  private forward(request: http.IncomingMessage, response: http.ServerResponse, launcherOrigin: string | null = null) {
    const mainPort = this.getMainPort();
    const headers = stripForwardedHeaders(request.headers);
    headers.host = `127.0.0.1:${mainPort}`;
    headers['x-papilot-lan-proxy'] = '1';
    // Host and Origin were checked against this listener before forwarding, so
    // the rewrite below cannot launder a cross-site request.
    if (typeof headers.origin === 'string') headers.origin = `http://127.0.0.1:${mainPort}`;
    if (typeof headers.referer === 'string') {
      try {
        const referer = new URL(headers.referer);
        headers.referer = `http://127.0.0.1:${mainPort}${referer.pathname}${referer.search}`;
      } catch { delete headers.referer; }
    }
    const cookie = withoutLanCookie(request.headers.cookie);
    if (cookie) headers.cookie = cookie; else delete headers.cookie;
    const upstream = http.request(
      { host: '127.0.0.1', port: mainPort, method: request.method, path: request.url, headers },
      upstreamResponse => {
        const outgoing = stripForwardedHeaders(upstreamResponse.headers);
        // The launcher's page reads this answer cross-origin, so it needs the
        // header the main server could not add (its origin was rewritten above).
        if (launcherOrigin && upstreamResponse.statusCode === 200) {
          outgoing['access-control-allow-origin'] = launcherOrigin;
          outgoing.vary = 'Origin';
        }
        response.writeHead(upstreamResponse.statusCode || 502, outgoing);
        upstreamResponse.pipe(response);
      },
    );
    upstream.on('error', () => {
      if (!response.headersSent) this.json(response, 502, { error: 'Papilot is not reachable on this computer.' });
      else response.destroy();
    });
    request.on('aborted', () => upstream.destroy());
    response.on('close', () => upstream.destroy());
    request.pipe(upstream);
  }

  private handleUpgrade(request: http.IncomingMessage, socket: net.Socket, head: Buffer) {
    let pathname = '';
    try { pathname = decodeURIComponent(new URL(request.url || '/', 'http://localhost').pathname); } catch { /* rejected below */ }
    if (!this.validateOrigin(request) || !pathname || pathname === '/api/lan' || pathname.startsWith('/api/lan/') || pathname === '/api/mcp-settings' || pathname.startsWith('/api/mcp-settings/') || !this.authenticate(request)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    const mainPort = this.getMainPort();
    const headers = stripForwardedHeaders(request.headers);
    headers.host = `127.0.0.1:${mainPort}`;
    headers['x-papilot-lan-proxy'] = '1';
    // Same rule as HTTP: the Origin is only rewritten after the check above.
    if (typeof headers.origin === 'string') headers.origin = `http://127.0.0.1:${mainPort}`;
    const cookie = withoutLanCookie(request.headers.cookie);
    if (cookie) headers.cookie = cookie; else delete headers.cookie;
    const upstream = net.connect(mainPort, '127.0.0.1', () => {
      const lines = [`${request.method} ${request.url} HTTP/${request.httpVersion}`];
      for (const [name, value] of Object.entries(headers)) {
        for (const item of Array.isArray(value) ? value : [value]) if (item !== undefined) lines.push(`${name}: ${item}`);
      }
      lines.push('connection: Upgrade', `upgrade: ${request.headers.upgrade || 'websocket'}`, '', '');
      upstream.write(lines.join('\r\n'));
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('close', () => upstream.destroy());
    socket.on('error', () => upstream.destroy());
  }

  private json(response: http.ServerResponse, status: number, value: unknown) {
    response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    response.end(JSON.stringify(value));
  }
}

/** Settings API: readable and changeable only from a browser on this computer.
 *  Mutating routes also pass the main guard's CSRF check; LAN devices never
 *  reach these routes because the proxy refuses to forward /api/lan. */
export function registerLanRoutes(app: FastifyInstance, lan: LanAccess, getMainPort: () => number) {
  const requireLocal = (request: { headers: http.IncomingHttpHeaders }) => {
    if (!isLocalRequest(request.headers, getMainPort())) {
      throw Object.assign(new Error('Local network settings are only available on this computer.'), { statusCode: 403 });
    }
  };
  app.get('/api/lan', request => { requireLocal(request); return lan.status(); });
  app.post<{ Body: { enabled?: unknown; port?: unknown } }>('/api/lan', async request => {
    requireLocal(request);
    const body = request.body || {};
    if (body.port !== undefined) await lan.setPort(Number(body.port));
    if (typeof body.enabled === 'boolean') return lan.setEnabled(body.enabled);
    return lan.status();
  });
  app.post('/api/lan/pairing-code', request => { requireLocal(request); return lan.regeneratePairingCode(); });
  app.post<{ Body: { id?: unknown; all?: unknown } }>('/api/lan/devices/revoke', request => {
    requireLocal(request);
    if (request.body?.all === true) return lan.revokeAllDevices();
    return lan.revokeDevice(typeof request.body?.id === 'string' ? request.body.id : '');
  });
}
