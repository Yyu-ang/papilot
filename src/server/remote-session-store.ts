import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Persistent bearer sessions for the remote MCP endpoint. A token is shown once
// when it is created; only its SHA-256 digest is stored, so reading the file
// does not leak a usable credential. Sessions are scoped to one project, or to
// every project with '*', and expire on their own.
export interface RemoteSession {
  id: string;
  label: string;
  projectId: string;
  createdAt: number;
  expiresAt: number;
  lastUsedAt: number | null;
}
interface StoredSession extends RemoteSession { tokenHash: string }
interface FileShape { version: 1; sessions: StoredSession[] }

const DEFAULT_TTL_MS = 90 * 24 * 60 * 60 * 1000;
// One session per connector and paper is plenty; the bound only stops a
// long-lived server from growing the file without limit.
const MAX_SESSIONS = 200;
// Use is recorded at most once a minute per session, so an authorized request
// does not rewrite the whole file.
const TOUCH_INTERVAL_MS = 60_000;
const digest = (token: string) => createHash('sha256').update(token).digest('hex');

/** Reads, creates, lists and revokes remote MCP sessions in one JSON file. */
export class RemoteSessionStore {
  private file: string;
  // `papilot mcp revoke` rewrites this file from another process while the
  // server runs, so the version behind `cache` is checked before every use
  // rather than trusting one parse for the life of the process.
  private version: string | null = null;
  private cache: FileShape = { version: 1, sessions: [] };
  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'remote-mcp-sessions.json');
  }

  /** The file's modification time and size, which change whenever anyone rewrites it. */
  private stamp(): string | null {
    try {
      const stat = fs.statSync(this.file, { bigint: true });
      return `${stat.mtimeNs}:${stat.size}`;
    } catch { return null; } // Missing yet: an empty file and an empty cache agree.
  }

  private read(): FileShape {
    const stamp = this.stamp();
    if (stamp === this.version) return this.cache;
    let parsed: unknown = null;
    try { parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { /* missing or unreadable */ }
    const sessions = parsed && typeof parsed === 'object' && Array.isArray((parsed as FileShape).sessions)
      ? ((parsed as FileShape).sessions.filter(item => item && typeof item === 'object' && typeof item.tokenHash === 'string') as StoredSession[])
      : [];
    this.version = stamp;
    this.cache = this.live(sessions);
    return this.cache;
  }

  /** Drops expired sessions and keeps the most recently used ones only. */
  private live(sessions: StoredSession[]): FileShape {
    const now = Date.now();
    return {
      version: 1,
      sessions: sessions
        .filter(item => item.expiresAt > now)
        .sort((a, b) => (b.lastUsedAt ?? b.createdAt) - (a.lastUsedAt ?? a.createdAt))
        .slice(0, MAX_SESSIONS),
    };
  }

  private write(value: FileShape) {
    this.cache = value;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
    fs.renameSync(temporary, this.file);
    this.version = this.stamp();
    try { fs.chmodSync(this.file, 0o600); } catch { /* Windows has no POSIX mode bits */ }
  }

  /** Creates a session and returns it with its one-time plaintext token. */
  create(input: { projectId: string; label?: string; ttlMs?: number }): { session: RemoteSession; token: string } {
    const now = Date.now(), token = randomBytes(32).toString('hex');
    const session: StoredSession = {
      id: randomBytes(8).toString('hex'),
      label: input.label?.slice(0, 120) || 'Remote MCP session',
      projectId: input.projectId,
      createdAt: now,
      expiresAt: now + (input.ttlMs ?? DEFAULT_TTL_MS),
      lastUsedAt: null,
      tokenHash: digest(token),
    };
    const value = this.read();
    value.sessions.push(session);
    this.write(this.live(value.sessions));
    const { tokenHash: _tokenHash, ...publicSession } = session;
    return { session: publicSession, token };
  }

  /** The session behind a presented token, or null when it is unknown or expired. */
  authenticate(token: string): RemoteSession | null {
    const hash = digest(token), now = Date.now();
    const match = this.read().sessions.find(item => item.tokenHash === hash && item.expiresAt > now);
    if (!match) return null;
    const { tokenHash: _tokenHash, ...session } = match;
    return session;
  }

  /** Records use at most once a minute, so a request does not rewrite the file. */
  touch(session: RemoteSession) {
    const value = this.read(), stored = value.sessions.find(item => item.id === session.id);
    if (!stored || (stored.lastUsedAt !== null && Date.now() - stored.lastUsedAt < TOUCH_INTERVAL_MS)) return;
    stored.lastUsedAt = Date.now();
    this.write(value);
  }

  list(projectId?: string): RemoteSession[] {
    return this.read().sessions
      .filter(item => projectId === undefined || item.projectId === projectId)
      .map(({ tokenHash: _tokenHash, ...session }) => session)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  revoke(id: string): boolean {
    const value = this.read(), index = value.sessions.findIndex(item => item.id === id);
    if (index < 0) return false;
    value.sessions.splice(index, 1);
    this.write(value);
    return true;
  }
}
