import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Remote MCP authorization follows whshang/herdr-mcp: public connectors use
// OAuth at the Cloudflare Edge and never see a static bearer. The one static
// bearer secret (herdr's STATIC_MCP_BEARER_SECRET, with an optional absolute
// expiry) is only for clients on this computer. There are no per-paper
// tokens and no "all papers" scope: every session is bounded by the
// configured workspace roots (the paper folders the owner selected), the
// same whitelist herdr-mcp calls workspace_roots.
export interface RemoteSession {
  id: string;
  label: string;
  /** Paper project IDs whose folders are the configured workspace roots. */
  projectIds: string[];
  createdAt: number;
  expiresAt: number;
  lastUsedAt: number | null;
}

interface StoredStaticBearer {
  version: 1;
  digest: string;
  createdAt: number;
  expiresAt: number;
}

/** Default lifetime for a static bearer created in Settings: 30 days. */
export const STATIC_BEARER_DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const digest = (secret: string) => createHash('sha256').update(secret).digest('hex');
const validExpiry = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;

function validateStored(value: unknown): StoredStaticBearer | null {
  if (!value || typeof value !== 'object') return null;
  const parsed = value as Partial<StoredStaticBearer>;
  if (parsed.version !== 1) return null;
  if (typeof parsed.digest !== 'string' || !/^[0-9a-f]{64}$/.test(parsed.digest)) return null;
  if (typeof parsed.createdAt !== 'number' || !Number.isFinite(parsed.createdAt) || parsed.createdAt <= 0) return null;
  if (!validExpiry(parsed.expiresAt) || parsed.expiresAt <= parsed.createdAt) return null;
  return parsed as StoredStaticBearer;
}

/** The single static MCP bearer secret for clients on this computer. */
export class StaticMcpBearerStore {
  private file: string;
  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'static-mcp-bearer.json');
  }
  private read(): StoredStaticBearer | null {
    try {
      return validateStored(JSON.parse(fs.readFileSync(this.file, 'utf8')));
    } catch { return null; }
  }
  private write(value: StoredStaticBearer) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
    fs.renameSync(temporary, this.file);
    try { fs.chmodSync(this.file, 0o600); } catch { /* Windows has no POSIX mode bits */ }
  }
  status(): { configured: boolean; createdAt: number | null; expiresAt: number | null } {
    const stored = this.read();
    return { configured: stored !== null, createdAt: stored?.createdAt ?? null, expiresAt: stored?.expiresAt ?? null };
  }
  /** Creates or rotates the single secret; the plaintext is returned once.
   *  Omitting expiresAt uses the finite 30-day default. Invalid or past
   *  expiries are refused rather than stored as a never-expiring secret. */
  rotate(expiresAt?: number): string {
    const now = Date.now();
    const expiry = expiresAt === undefined ? now + STATIC_BEARER_DEFAULT_TTL_MS : expiresAt;
    if (typeof expiry !== 'number' || !Number.isFinite(expiry) || expiry <= now) {
      throw new Error('Expiry must be a finite future epoch-millisecond time.');
    }
    const secret = randomBytes(32).toString('hex');
    this.write({ version: 1, digest: digest(secret), createdAt: now, expiresAt: expiry });
    return secret;
  }
  revoke(): boolean {
    try { fs.unlinkSync(this.file); return true; } catch { return false; }
  }
  authenticate(secret: string): boolean {
    const stored = this.read();
    if (!stored) return false;
    if (stored.expiresAt <= Date.now()) return false;
    const presented = Buffer.from(digest(secret)), expected = Buffer.from(stored.digest);
    return presented.length === expected.length && timingSafeEqual(presented, expected);
  }
}

/**
 * The static bearer may also come from the environment, herdr-mcp style:
 * PAPILOT_STATIC_MCP_BEARER_SECRET (STATIC_MCP_BEARER_SECRET accepted as the
 * Edge operator name) with an optional absolute expiry in
 * PAPILOT_STATIC_MCP_BEARER_EXPIRES_AT_MS. No expiry set means it never
 * expires. Either way it is only ever honored for true-loopback requests;
 * the public Edge side is where an operator static bearer may approve
 * connectors, never Papilot's local /mcp.
 */
export function envStaticBearer(env: NodeJS.ProcessEnv = process.env): { secret: string; expiresAt: number } | null {
  const secret = env.PAPILOT_STATIC_MCP_BEARER_SECRET || env.STATIC_MCP_BEARER_SECRET || '';
  if (!secret) return null;
  const rawExpiry = (env.PAPILOT_STATIC_MCP_BEARER_EXPIRES_AT_MS || env.STATIC_MCP_BEARER_EXPIRES_AT_MS || '').trim();
  if (!rawExpiry) return null;
  const expiresAt = Number(rawExpiry);
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) return null;
  return { secret, expiresAt };
}

export function authenticateStaticBearer(store: StaticMcpBearerStore, presented: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (store.authenticate(presented)) return true;
  const fromEnv = envStaticBearer(env);
  if (!fromEnv) return false;
  if (fromEnv.expiresAt <= Date.now()) return false;
  const a = Buffer.from(digest(presented)), b = Buffer.from(digest(fromEnv.secret));
  return a.length === b.length && timingSafeEqual(a, b);
}

export function staticBearerStatus(store: StaticMcpBearerStore, env: NodeJS.ProcessEnv = process.env) {
  const stored = store.status();
  if (stored.configured) return { ...stored, source: 'settings' as const };
  const fromEnv = envStaticBearer(env);
  return fromEnv
    ? { configured: true, createdAt: null, expiresAt: fromEnv.expiresAt, source: 'environment' as const }
    : { configured: false, createdAt: null, expiresAt: null, source: null };
}
