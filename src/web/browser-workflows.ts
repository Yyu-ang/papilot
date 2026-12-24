import type { AcademicReviewItem, AcademicSiteId, AcademicSnapshot } from '../../desktop/browser/academic-reader.ts';
import type { BrowserCapturedElement } from '../../desktop/browser/picker.ts';
import type { BrowserResource } from '../shared.ts';
import { t, tn } from './i18n.ts';

export type BrowserPageCategory = 'review' | 'academic' | 'web';

export interface BrowserResourceCapture {
  resource: BrowserResource;
  /** Optional default instruction placed in an empty composer draft (used for full-page Paper / Review imports). */
  instruction?: string;
  /** Optional captured PNG bytes to upload as the resource's multimodal image. */
  pngData?: Uint8Array;
  pngFilename?: string;
}

const SITE_LABELS: Partial<Record<AcademicSiteId, string>> = {
  arxiv: 'arXiv',
  acm: 'ACM DL',
  ieee: 'IEEE Xplore',
  openreview: 'OpenReview',
  hotcrp: 'HotCRP',
  semantic_scholar: 'Semantic Scholar',
  google_scholar: 'Google Scholar',
  acl_anthology: 'ACL Anthology',
  springer: 'Springer',
  nature: 'Nature',
  sciencedirect: 'ScienceDirect',
  pubmed: 'PubMed',
  pmc: 'PMC',
  dblp: 'DBLP',
};

function makeResourceId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `br-${crypto.randomUUID()}`;
  }
  return `br-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Classifies a loaded browser tab URL for contextual academic workflow actions.
 * Returns null for empty or non-HTTP(S) URLs.
 */
export function classifyBrowserUrl(url: string): BrowserPageCategory | null {
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname;

  if (
    ((host === 'openreview.net' || host.endsWith('.openreview.net'))
      && pathname.startsWith('/forum')
      && Boolean(parsed.searchParams.get('id')))
    || /hotcrp/i.test(host)
  ) {
    return 'review';
  }

  if (
    host === 'dl.acm.org' || host.endsWith('.dl.acm.org')
    || host === 'ieeexplore.ieee.org'
    || host === 'arxiv.org' || host.endsWith('.arxiv.org')
    || host === 'openreview.net' || host.endsWith('.openreview.net')
    || host === 'scholar.google.com' || /^scholar\.google\.(?:com?\.[a-z]{2}|[a-z]{2,3})$/.test(host)
    || host === 'semanticscholar.org' || host.endsWith('.semanticscholar.org')
    || host === 'link.springer.com'
    || host === 'nature.com' || host.endsWith('.nature.com')
    || host === 'sciencedirect.com' || host.endsWith('.sciencedirect.com')
    || host === 'aclanthology.org' || host.endsWith('.aclanthology.org')
    || host === 'pubmed.ncbi.nlm.nih.gov'
    || host === 'pmc.ncbi.nlm.nih.gov' || (host === 'www.ncbi.nlm.nih.gov' && pathname.startsWith('/pmc/'))
    || host === 'dblp.org' || host.endsWith('.dblp.org') || host === 'dblp.uni-trier.de'
  ) {
    return 'academic';
  }

  return 'web';
}

function clipText(value: unknown, max: number): string {
  const cleaned = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function safeHttpUrl(raw: unknown, max = 2048): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > max) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.toString();
  } catch {
    return '';
  }
}

function safePngFilename(rawTitle: string, fallback: string): string {
  const cleaned = rawTitle
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return `${cleaned || fallback}.png`;
}

function formatReviewBlock(review: AcademicReviewItem, index: number): string {
  const kindLabel = ({
    official_review: 'Official Review',
    meta_review: 'Meta-Review',
    decision: 'Decision',
    rebuttal: 'Author Rebuttal',
    comment: 'Comment',
  } as const)[review.kind] ?? clipText(review.kind, 40);

  const author = clipText(review.author, 100);
  const rating = clipText(review.rating, 100);
  const confidence = clipText(review.confidence, 100);
  const decision = clipText(review.decision, 120);

  const heading = [
    `${index + 1}. ${kindLabel}`,
    author,
    rating ? `Rating: ${rating}` : '',
    confidence ? `Confidence: ${confidence}` : '',
    decision ? `Decision: ${decision}` : '',
  ].filter(Boolean).join(' · ');

  const lines = [heading];
  if (review.scores && typeof review.scores === 'object') {
    const scorePairs = Object.entries(review.scores)
      .map(([k, v]) => [clipText(k, 60), clipText(v, 80)] as const)
      .filter(([k, v]) => Boolean(k && v))
      .map(([k, v]) => `${k}: ${v}`);
    if (scorePairs.length > 0) lines.push(`Scores: ${scorePairs.join(', ')}`);
  }
  const summary = clipText(review.summary, 800);
  const strengths = clipText(review.strengths, 1200);
  const weaknesses = clipText(review.weaknesses, 1200);
  const questions = clipText(review.questions, 1000);
  const comment = clipText(review.comment, 1500);
  if (summary) lines.push(`Summary: ${summary}`);
  if (strengths) lines.push(`Strengths: ${strengths}`);
  if (weaknesses) lines.push(`Weaknesses: ${weaknesses}`);
  if (questions) lines.push(`Questions: ${questions}`);
  if (comment) lines.push(`Comment: ${comment}`);
  return lines.join('\n');
}

/**
 * Builds a first-class BrowserResource from an OpenReview or HotCRP review thread.
 */
export function buildRebuttalResource(
  snapshot: AcademicSnapshot,
  context: { tabId?: string; favicon?: string; url?: string } = {},
): BrowserResourceCapture {
  const url = safeHttpUrl(snapshot.url) || safeHttpUrl(context.url);
  const host = hostOf(url);
  const title = clipText(snapshot.title, 260) || host || t('Peer reviews');
  const venue = clipText(snapshot.venue, 180);
  const decision = clipText(snapshot.decision, 140);
  const reviews = snapshot.reviews ?? [];
  const siteName = SITE_LABELS[snapshot.site] || (host || 'Reviews');

  const blocks = reviews.map((review, index) => formatReviewBlock(review, index));
  if (snapshot.truncated) {
    blocks.push(t('Note: this review thread was truncated; use the browser tool (academic_snapshot) on the open tab if you need remaining replies.'));
  }

  const badge = reviews.length > 0
    ? `${siteName} · ${tn(reviews.length, '{n} review', '{n} reviews')}`
    : siteName;
  const subtitle = [venue, decision, host].filter(Boolean).join(' · ');
  const firstSnippet = reviews.find(r => r.summary || r.weaknesses || r.comment);
  const excerpt = clipText(firstSnippet?.summary || firstSnippet?.weaknesses || firstSnippet?.comment || '', 200);

  return {
    instruction: t('Address these peer reviews for our manuscript. Map each comment, weakness, and question to the exact sections and lines of the paper, make targeted revisions where appropriate so I can review the before/after PDF diff, and draft a point-by-point rebuttal citing the verified manuscript sections and compiled page numbers. Report any concern that needs new experiments or my decision instead of inventing results.'),
    resource: {
      id: makeResourceId(),
      kind: 'reviews',
      title,
      url,
      host,
      ...(snapshot.site && snapshot.site !== 'generic' ? { site: snapshot.site } : {}),
      ...(context.favicon ? { favicon: context.favicon } : {}),
      ...(context.tabId ? { tabId: context.tabId } : {}),
      badge,
      ...(subtitle ? { subtitle } : {}),
      ...(excerpt ? { excerpt } : {}),
      ...(blocks.length ? { content: blocks.join('\n\n') } : {}),
      meta: {
        ...(venue ? { venue } : {}),
        ...(decision ? { decision } : {}),
        reviewCount: reviews.length,
      },
      capturedAt: Date.now(),
    },
  };
}

/**
 * Builds a first-class BrowserResource from an academic paper or web page.
 */
export function buildPaperResource(
  snapshot: AcademicSnapshot,
  context: { tabId?: string; favicon?: string; url?: string } = {},
): BrowserResourceCapture {
  const url = safeHttpUrl(snapshot.url) || safeHttpUrl(context.url);
  const host = hostOf(url);
  const title = clipText(snapshot.title, 260) || host || t('Web reference');
  const venue = clipText(snapshot.venue, 180);
  const publisher = clipText(snapshot.publisher, 140);
  const yearOrDate = clipText(snapshot.year || snapshot.date, 40);
  const pdfUrl = safeHttpUrl(snapshot.access?.pdfUrl);
  const tldr = clipText(snapshot.tldr, 500);
  const abstract = clipText(snapshot.abstract, 2400);
  const authors = Array.isArray(snapshot.authors)
    ? snapshot.authors.map(a => clipText(a, 100)).filter(Boolean)
    : [];
  const doi = clipText(snapshot.identifiers?.doi, 160);
  const arxiv = clipText(snapshot.identifiers?.arxiv, 80);

  const siteName = SITE_LABELS[snapshot.site] || '';
  const badge = siteName || t('Web page');

  const authorSummary = authors.length === 0 ? ''
    : authors.length === 1 ? authors[0]!
    : authors.length === 2 ? `${authors[0]} & ${authors[1]}`
    : `${authors[0]} et al.`;
  const subtitle = [
    authorSummary,
    venue || (publisher && publisher !== siteName ? publisher : ''),
    yearOrDate,
    arxiv ? `arXiv:${arxiv}` : doi ? `DOI:${doi}` : '',
    !venue && !authorSummary ? host : '',
  ].filter(Boolean).join(' · ');

  const sections: string[] = [];
  if (tldr) sections.push(`TL;DR:\n${tldr}`);
  if (Array.isArray(snapshot.highlights) && snapshot.highlights.length > 0) {
    const items = snapshot.highlights.map(item => clipText(item, 240)).filter(Boolean).slice(0, 6);
    if (items.length) sections.push(`Highlights:\n${items.map(item => `- ${item}`).join('\n')}`);
  }
  if (abstract) sections.push(`Abstract:\n${abstract}`);
  if (typeof snapshot.citation?.bibtex === 'string' && snapshot.citation.bibtex.trim()) {
    sections.push(`BibTeX:\n${snapshot.citation.bibtex.trim().slice(0, 2000)}`);
  }

  return {
    instruction: t('Use this reference captured from the built-in browser. Check where it fits in the manuscript, verify its bibliography entry with add_reference when adding a new citation, and keep every claim faithful to the source.'),
    resource: {
      id: makeResourceId(),
      kind: 'paper',
      title,
      url,
      host,
      ...(snapshot.site && snapshot.site !== 'generic' ? { site: snapshot.site } : {}),
      ...(context.favicon ? { favicon: context.favicon } : {}),
      ...(context.tabId ? { tabId: context.tabId } : {}),
      badge,
      ...(subtitle ? { subtitle } : {}),
      ...(tldr || abstract ? { excerpt: clipText(tldr || abstract, 220) } : {}),
      ...(sections.length ? { content: sections.join('\n\n') } : {}),
      meta: {
        ...(authors.length ? { authors: authors.slice(0, 12) } : {}),
        ...(venue ? { venue } : {}),
        ...(publisher ? { publisher } : {}),
        ...(yearOrDate ? { year: yearOrDate } : {}),
        ...(doi ? { doi } : {}),
        ...(arxiv ? { arxiv } : {}),
        ...(pdfUrl ? { pdfUrl } : {}),
      },
      capturedAt: Date.now(),
    },
  };
}

/**
 * Builds a first-class BrowserResource from an interactively picked figure,
 * page element, card, or freeform region (including its captured PNG).
 */
export function buildElementResource(capture: BrowserCapturedElement): BrowserResourceCapture {
  const filenameFallback = capture.kind === 'figure' ? 'browser-figure'
    : capture.kind === 'region' ? 'browser-region'
    : 'browser-element';
  return {
    pngData: capture.pngData,
    pngFilename: safePngFilename(capture.title, filenameFallback),
    resource: {
      id: makeResourceId(),
      kind: capture.kind,
      title: capture.title,
      url: capture.url,
      host: capture.host,
      ...(capture.site ? { site: capture.site } : {}),
      ...(capture.favicon ? { favicon: capture.favicon } : {}),
      tabId: capture.tabId,
      ...(capture.badge ? { badge: capture.badge } : {}),
      ...(capture.subtitle ? { subtitle: capture.subtitle } : {}),
      ...(capture.excerpt ? { excerpt: capture.excerpt } : {}),
      ...(capture.content ? { content: capture.content } : {}),
      meta: capture.meta,
      capturedAt: Date.now(),
    },
  };
}

export interface BrowserPdfSearchEntry {
  key: string;
  title: string;
  about?: string;
  landing?: string;
}

/**
 * Builds a New Task draft instructing Papilot Writer to retrieve missing
 * Library PDFs via Papilot Desktop's built-in browser using the author's
 * legitimate institutional session or open-access copy.
 */
export function buildBrowserPdfSearchDraft(entries: BrowserPdfSearchEntry[]): string {
  return [
    t('Find PDFs of these cited works using the built-in browser and add each to Papilot\'s library with library_add. Navigate to each work\'s DOI or publisher page with the browser tool (using academic_snapshot to locate the PDF link), download the PDF with my legitimate institutional session or open-access copy, check get_downloads for the completed downloadId, and call library_add with key and browserDownloadId (or url for direct open-access links). Never use shadow libraries such as Sci-Hub or LibGen, and never bypass CAPTCHAs or sign-in walls — if institutional sign-in, 2FA, or verification is needed, call switch_tab and ask me to complete it. Papilot keeps a PDF only when its first page shows the work\'s full title or DOI. Do not edit any file. Report which works were added, which need my sign-in, and which could not be found.'),
    ...entries.map(entry => `- ${entry.key}: ${entry.title}${entry.about ? ` (${entry.about})` : ''}${entry.landing ? ` ${entry.landing}` : ''}`),
  ].join('\n');
}
