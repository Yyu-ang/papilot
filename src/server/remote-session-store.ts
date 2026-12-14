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
const digest = (token: string) => createHash('sha256').update(token).digest('hex');

/** Reads, creates, lists and revokes remote MCP sessions in one JSON file. */
export class RemoteSessionStore {
  private file: string;
  private cache: FileShape | null = null;
  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'remote-mcp-sessions.json');
  }

  private read(): FileShape {
    if (this.cache) return this.cache;
    let parsed: unknown = null;
    try { parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { /* missing or unreadable */ }
    const sessions = parsed && typeof parsed === 'object' && Array.isArray((parsed as FileShape).sessions)
      ? ((parsed as FileShape).sessions.filter(item => item && typeof item === 'object' && typeof item.tokenHash === 'string') as StoredSession[])
      : [];
    this.cache = { version: 1, sessions };
    return this.cache;
  }

  private write(value: FileShape) {
    this.cache = value;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
    fs.renameSync(temporary, this.file);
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
    this.write(value);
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

  /** Records use without rewriting the file on every request. */
  touch(session: RemoteSession) {
    const stored = this.read().sessions.find(item => item.id === session.id);
    if (!stored) return;
    stored.lastUsedAt = Date.now();
    this.write(this.read());
  }

  list(projectId?: string): RemoteSession[] {
    const now = Date.now();
    return this.read().sessions
      .filter(item => item.expiresAt > now && (projectId === undefined || item.projectId === projectId))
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
