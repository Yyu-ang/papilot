import { resolveAcademicIdentifier } from './academic-id.js';
import { BROWSER_URL_MAX } from './types.js';

const HTTP_SCHEME = /^https?:\/\//i;
const ANY_HIERARCHICAL_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const BLOCKED_OPAQUE_SCHEME = /^(?:javascript|data|file|vbscript|about|chrome|chrome-extension|devtools|edge|view-source|blob|filesystem|mailto|tel|papilot):/i;
const HOST_LIKE = /^(?:localhost(?::\d+)?|\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?|\[[0-9a-fA-F:]+\](?::\d+)?|(?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{2,63}(?::\d+)?)(?:[/?#].*)?$/;

export function isAllowedBrowserUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > BROWSER_URL_MAX) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function isRestorableBrowserUrl(value: unknown): value is string {
  return value === '' || isAllowedBrowserUrl(value);
}

export function browserOriginOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : null;
  } catch {
    return null;
  }
}

/**
 * Normalizes a user-typed address bar value or navigation target into an
 * allowed HTTP(S) URL. Rejects unsafe schemes (`file:`, `javascript:`, etc.)
 * and turns plain search queries (including titles with colons) into a search URL.
 */
export function normalizeBrowserAddress(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('Enter a web address or search query.');
  if (trimmed.length > BROWSER_URL_MAX) throw new Error('The address is too long.');

  if (HTTP_SCHEME.test(trimmed)) {
    let parsed: URL;
    try { parsed = new URL(trimmed); } catch { throw new Error('Invalid web address.'); }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Unsupported URL scheme: ${parsed.protocol}`);
    }
    return parsed.href;
  }

  if (ANY_HIERARCHICAL_SCHEME.test(trimmed) || BLOCKED_OPAQUE_SCHEME.test(trimmed)) {
    const scheme = trimmed.slice(0, trimmed.indexOf(':') + 1);
    throw new Error(`Unsupported URL scheme: ${scheme}`);
  }

  // Resolve academic identifiers (DOI, arXiv incl. legacy math.GT/0309136,
  // OpenReview, IEEE, ACM, ACL, PMID, PMC, S2, DBLP, etc.) BEFORE HOST_LIKE so
  // subcategory suffixes like .GT/.CL/.ML are not misparsed as hostnames.
  const academic = resolveAcademicIdentifier(trimmed);
  if (academic && isAllowedBrowserUrl(academic.url)) {
    return new URL(academic.url).href;
  }

  if (!/\s/.test(trimmed) && HOST_LIKE.test(trimmed)) {
    const protocol = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/i.test(trimmed) ? 'http://' : 'https://';
    const candidate = `${protocol}${trimmed}`;
    if (isAllowedBrowserUrl(candidate)) return new URL(candidate).href;
  }

  return `https://www.google.com/search?q=${encodeURIComponent(trimmed)}`;
}
