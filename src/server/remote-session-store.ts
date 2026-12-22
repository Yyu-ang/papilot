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
  expiresAt: number | null;
}

const digest = (secret: string) => createHash('sha256').update(secret).digest('hex');

/** The single static MCP bearer secret for clients on this computer. */
export class StaticMcpBearerStore {
  private file: string;
  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'static-mcp-bearer.json');
  }
  private read(): StoredStaticBearer | null {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) as StoredStaticBearer;
      return parsed && typeof parsed.digest === 'string' ? parsed : null;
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
  /** Creates or rotates the single secret; the plaintext is returned once. */
  rotate(expiresAt: number | null = null): string {
    const secret = randomBytes(32).toString('hex');
    this.write({ version: 1, digest: digest(secret), createdAt: Date.now(), expiresAt });
    return secret;
  }
  revoke(): boolean {
    try { fs.unlinkSync(this.file); return true; } catch { return false; }
  }
  authenticate(secret: string): boolean {
    const stored = this.read();
    if (!stored) return false;
    if (stored.expiresAt !== null && stored.expiresAt <= Date.now()) return false;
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
export function envStaticBearer(env: NodeJS.ProcessEnv = process.env): { secret: string; expiresAt: number | null } | null {
  const secret = env.PAPILOT_STATIC_MCP_BEARER_SECRET || env.STATIC_MCP_BEARER_SECRET || '';
  if (!secret) return null;
  const rawExpiry = env.PAPILOT_STATIC_MCP_BEARER_EXPIRES_AT_MS || env.STATIC_MCP_BEARER_EXPIRES_AT_MS;
  // Absent expiry (unset or empty) never expires; whitespace-only or malformed expiry disables the bearer.
  if (rawExpiry === undefined || rawExpiry === '') return { secret, expiresAt: null };
  const trimmedExpiry = rawExpiry.trim();
  if (!trimmedExpiry) return null;
  const expiresAt = Number(trimmedExpiry);
  // Like the Edge, an invalid expiry disables the environment bearer instead of making it permanent.
  if (!Number.isSafeInteger(expiresAt)) return null;
  return { secret, expiresAt };
}

export function authenticateStaticBearer(store: StaticMcpBearerStore, presented: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (store.authenticate(presented)) return true;
  const fromEnv = envStaticBearer(env);
  if (!fromEnv) return false;
  if (fromEnv.expiresAt !== null && fromEnv.expiresAt <= Date.now()) return false;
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
