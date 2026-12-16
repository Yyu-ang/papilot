import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// Bound persisted history so input-history.jsonl stays compact and fast to
// serve with /api/state, and one giant paste cannot evict earlier prompts.
const MAX_ENTRIES = 200;
const MAX_TOTAL_CHARS = 100_000;
const MAX_ENTRY_CHARS = 20_000;

interface HistoryRecord {
  text: string;
  at: number;
}

/**
 * Durable CLI-style prompt history stored as JSONL in PAPILOT_DATA
 * (e.g. ~/.papilot/input-history.jsonl), beside papilot.sqlite.
 * When backed by an in-memory Store (':memory:'), stays in memory only.
 */
export class ServerInputHistory {
  readonly file: string | null;
  private records: HistoryRecord[] = [];
  private loaded = false;
  private stamp = '';

  constructor(storeFile: string) {
    this.file = storeFile === ':memory:' ? null : path.join(path.dirname(storeFile), 'input-history.jsonl');
  }

  private refreshFromDisk(): void {
    if (!this.file) return;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(this.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.records = [];
        this.loaded = true;
        this.stamp = '';
      }
      return;
    }
    const nextStamp = `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
    if (this.loaded && nextStamp === this.stamp) return;
    try {
      const content = fs.readFileSync(this.file, 'utf8');
      const parsed: HistoryRecord[] = [];
      for (const line of content.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const item = JSON.parse(line) as { text?: unknown; at?: unknown };
          if (typeof item?.text === 'string' && item.text.trim()) {
            parsed.push({ text: item.text.trim(), at: typeof item.at === 'number' && Number.isFinite(item.at) ? item.at : 0 });
          }
        } catch {
          // Skip malformed lines without losing the rest of the history.
        }
      }
      this.records = this.compact(parsed);
      this.loaded = true;
      this.stamp = nextStamp;
    } catch {
      // Keep the last known in-memory view if the file cannot be read right now.
    }
  }

  private compact(list: HistoryRecord[]): HistoryRecord[] {
    const deduped: HistoryRecord[] = [];
    const seen = new Set<string>();
    for (let i = list.length - 1; i >= 0; i--) {
      const text = list[i].text.trim();
      if (!text || text.length > MAX_ENTRY_CHARS || seen.has(text)) continue;
      seen.add(text);
      deduped.push({ text, at: list[i].at });
    }
    deduped.reverse();
    let total = deduped.reduce((sum, item) => sum + item.text.length, 0);
    while (deduped.length > MAX_ENTRIES || (deduped.length > 1 && total > MAX_TOTAL_CHARS)) {
      total -= deduped.shift()!.text.length;
    }
    return deduped;
  }

  private writeToDisk(): void {
    if (!this.file) return;
    const dir = path.dirname(this.file);
    const body = this.records.map(entry => JSON.stringify(entry)).join('\n') + (this.records.length ? '\n' : '');
    const tmp = path.join(dir, `.input-history-${process.pid}-${randomUUID().slice(0, 8)}.tmp`);
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600 });
      try {
        fs.renameSync(tmp, this.file);
      } catch {
        fs.writeFileSync(this.file, body, { encoding: 'utf8', mode: 0o600 });
        try { fs.unlinkSync(tmp); } catch { /* best effort */ }
      }
      const stat = fs.statSync(this.file);
      this.stamp = `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
      this.loaded = true;
    } catch {
      try { fs.unlinkSync(tmp); } catch { /* best effort */ }
    }
  }

  /** Record a submitted prompt (deduplicating earlier exact matches) and persist to disk. */
  record(text: string, at = Date.now()): void {
    const entry = text.trim();
    if (!entry || entry.length > MAX_ENTRY_CHARS) return;
    this.refreshFromDisk();
    this.records = this.compact([...this.records, { text: entry, at }]);
    this.writeToDisk();
  }

  /** Chronological list of recorded prompts (oldest first, newest last). */
  entries(): string[] {
    this.refreshFromDisk();
    return this.records.map(entry => entry.text);
  }
}
