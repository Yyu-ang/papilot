import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { OpenAlexBudget } from '../shared.ts';

// The author's OpenAlex API key: raises search rate limits and enables
// OpenAlex Content API cached open-access PDFs when a publisher blocks direct
// downloads. The key stays in Papilot's data folder, readable only by this
// user, and is sent only to api.openalex.org and content.openalex.org.

export const OPENALEX_API = 'https://api.openalex.org';
export const OPENALEX_API_HOST = 'api.openalex.org';
export const OPENALEX_CONTENT = 'https://content.openalex.org';
export const OPENALEX_CONTENT_HOST = 'content.openalex.org';

export interface OpenAlexAccount { key: string; savedAt: number }
/** A JSON answer from OpenAlex with its headers, null when OpenAlex refuses
 * or has nothing at this address, or 'unavailable' when it cannot be reached. */
export type OpenAlexGet = (url: string, key: string) => Promise<{ body: unknown; headers: Headers } | null | 'unavailable'>;
export type OpenAlexProblem = 'revoked' | 'unreachable';

interface RateLimitPayload {
  api_key?: unknown;
  rate_limit?: {
    daily_budget_usd?: unknown;
    daily_used_usd?: unknown;
    daily_remaining_usd?: unknown;
    prepaid_balance_usd?: unknown;
    prepaid_remaining_usd?: unknown;
    resets_at?: unknown;
  };
}

const writeJson = (file: string, value: unknown) => {
  const temporary = `${file}.${randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(temporary, file);
};
const readJson = <T>(file: string): T | null => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return null; } };
const finite = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : null;

/** The OpenAlex Work ID (such as W2741809807) from an ID or URL. */
export function openalexWorkId(value: string | null | undefined): string | null {
  if (!value) return null;
  const match = /^(?:https?:\/\/openalex\.org\/)?(W\d+)$/i.exec(value.trim());
  return match ? match[1].toUpperCase() : null;
}

/** Parse OpenAlex's /rate-limit response for an authenticated API key. */
export function parseOpenAlexRateLimit(body: unknown): { valid: boolean; budget: OpenAlexBudget | null } {
  const payload = body as RateLimitPayload | null | undefined;
  const limit = payload?.rate_limit;
  const dailyBudgetUsd = finite(limit?.daily_budget_usd);
  const dailyRemainingUsd = finite(limit?.daily_remaining_usd);
  if (typeof payload?.api_key !== 'string' || !payload.api_key.trim() || dailyBudgetUsd === null || dailyRemainingUsd === null) {
    return { valid: false, budget: null };
  }
  const dailyUsedUsd = finite(limit?.daily_used_usd) ?? Math.max(0, dailyBudgetUsd - dailyRemainingUsd);
  const prepaidRemainingUsd = finite(limit?.prepaid_balance_usd) ?? finite(limit?.prepaid_remaining_usd) ?? 0;
  const resetsAt = typeof limit?.resets_at === 'string' && limit.resets_at ? limit.resets_at : null;
  return { valid: true, budget: { dailyBudgetUsd, dailyUsedUsd, dailyRemainingUsd, prepaidRemainingUsd, resetsAt } };
}

/** The author's OpenAlex API key, kept beside the library. */
export class OpenAlexStore {
  constructor(private dir: string) {}
  private get file() { return path.join(this.dir, 'openalex-account.json'); }
  account() { return readJson<OpenAlexAccount>(this.file); }
  save(account: OpenAlexAccount) { writeJson(this.file, account); }
  remove() { fs.rmSync(this.file, { force: true }); }
}

/** Verify an OpenAlex API key through /rate-limit (free, does not consume budget). */
export async function checkOpenAlexKey(key: string, get: OpenAlexGet, now = Date.now()): Promise<{ account: OpenAlexAccount; budget: OpenAlexBudget }> {
  const info = await get(`${OPENALEX_API}/rate-limit`, key);
  if (info === 'unavailable') throw Object.assign(new Error('Could not reach openalex.org. Try again.'), { statusCode: 502 });
  const parsed = parseOpenAlexRateLimit(info?.body);
  if (!info || !parsed.valid || !parsed.budget) throw Object.assign(new Error('OpenAlex does not accept this key. Check it and try again.'), { statusCode: 400 });
  return { account: { key, savedAt: now }, budget: parsed.budget };
}

/** Fetch the current daily budget for a saved OpenAlex API key. */
export async function fetchOpenAlexBudget(key: string, get: OpenAlexGet): Promise<{ budget: OpenAlexBudget | null; problem: OpenAlexProblem | null }> {
  const info = await get(`${OPENALEX_API}/rate-limit`, key);
  if (info === 'unavailable') return { budget: null, problem: 'unreachable' };
  const parsed = parseOpenAlexRateLimit(info?.body);
  if (!info || !parsed.valid || !parsed.budget) return { budget: null, problem: 'revoked' };
  return { budget: parsed.budget, problem: null };
}
