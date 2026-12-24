export type AcademicSiteId =
  | 'acm'
  | 'ieee'
  | 'arxiv'
  | 'openreview'
  | 'google_scholar'
  | 'semantic_scholar'
  | 'springer'
  | 'nature'
  | 'sciencedirect'
  | 'acl_anthology'
  | 'pubmed'
  | 'pmc'
  | 'dblp'
  | 'hotcrp'
  | 'generic';

export type AcademicPageKind = 'paper' | 'search' | 'pdf_viewer' | 'blocked' | 'unknown';

export type AcademicAccessStatus =
  | 'open_access'
  | 'institutional'
  | 'paywalled'
  | 'external_only'
  | 'unknown';

export interface AcademicIdentifiers {
  doi?: string;
  arxiv?: string;
  openreview?: string;
  ieee?: string;
  acl?: string;
  pmid?: string;
  pmcid?: string;
  s2?: string;
  corpusId?: string;
  dblp?: string;
  pii?: string;
}

export interface AcademicAccessInfo {
  status: AcademicAccessStatus;
  pdfUrl?: string;
  htmlUrl?: string;
  sourceUrl?: string;
  institutionName?: string;
  externalLinks?: Array<{ label: string; url: string }>;
}

export interface AcademicCitationInfo {
  bibtex?: string;
  bibtexUrl?: string;
  risUrl?: string;
  citationCount?: number;
  influentialCitationCount?: number;
  downloadCount?: number;
}

export interface AcademicSection {
  id: string;
  heading: string;
  level: number;
  text?: string;
  charCount: number;
}

export interface AcademicReviewItem {
  id?: string;
  kind: 'official_review' | 'meta_review' | 'decision' | 'rebuttal' | 'comment';
  author?: string;
  date?: string;
  rating?: string;
  confidence?: string;
  scores?: Record<string, string>;
  summary?: string;
  strengths?: string;
  weaknesses?: string;
  questions?: string;
  comment?: string;
  decision?: string;
}

export interface AcademicSearchResult {
  index: number;
  title: string;
  url?: string;
  pdfUrl?: string;
  badge?: string;
  authors?: string[];
  venue?: string;
  year?: string;
  snippet?: string;
  citedBy?: number;
  citedByUrl?: string;
  openAccess?: boolean;
  id?: string;
}

export interface AcademicSnapshotOptions {
  includeFullText?: boolean;
  includeReviews?: boolean;
  includeReferences?: boolean;
  sectionQuery?: string;
  maxResults?: number;
  maxChars?: number;
}

export interface AcademicSnapshot {
  site: AcademicSiteId;
  kind: AcademicPageKind;
  url: string;
  canonicalUrl?: string;
  title: string;
  blockedReason?: 'captcha' | 'cloudflare' | 'login_required';
  blockedMessage?: string;
  authors?: string[];
  venue?: string;
  date?: string;
  year?: string;
  publisher?: string;
  volume?: string;
  issue?: string;
  pages?: string;
  identifiers?: AcademicIdentifiers;
  access?: AcademicAccessInfo;
  citation?: AcademicCitationInfo;
  tldr?: string;
  highlights?: string[];
  abstract?: string;
  keywords?: string[];
  comments?: string;
  subjects?: string[];
  versions?: string[];
  decision?: string;
  supplementaryLinks?: Array<{ label: string; url: string }>;
  sections?: AcademicSection[];
  reviews?: AcademicReviewItem[];
  references?: string[];
  results?: AcademicSearchResult[];
  totalResults?: number;
  truncated?: boolean;
}

/**
 * Classifies a URL into one of the supported academic sites.
 */
export function detectAcademicSite(url: string): AcademicSiteId {
  let host = '';
  let pathname = '';
  try {
    const parsed = new URL(url);
    host = parsed.hostname.toLowerCase();
    pathname = parsed.pathname;
  } catch {
    return 'generic';
  }
  if (host === 'dl.acm.org' || host.endsWith('.dl.acm.org')) return 'acm';
  if (host === 'ieeexplore.ieee.org') return 'ieee';
  if (host === 'arxiv.org' || host.endsWith('.arxiv.org')) return 'arxiv';
  if (host === 'openreview.net' || host.endsWith('.openreview.net')) return 'openreview';
  if (host === 'scholar.google.com' || /^scholar\.google\.(?:com?\.[a-z]{2}|[a-z]{2,3})$/.test(host)) return 'google_scholar';
  if (host === 'semanticscholar.org' || host.endsWith('.semanticscholar.org')) return 'semantic_scholar';
  if (host === 'link.springer.com') return 'springer';
  if (host === 'nature.com' || host.endsWith('.nature.com')) return 'nature';
  if (host === 'sciencedirect.com' || host.endsWith('.sciencedirect.com')) return 'sciencedirect';
  if (host === 'aclanthology.org' || host.endsWith('.aclanthology.org')) return 'acl_anthology';
  if (host === 'pubmed.ncbi.nlm.nih.gov') return 'pubmed';
  if (host === 'pmc.ncbi.nlm.nih.gov' || (host === 'www.ncbi.nlm.nih.gov' && pathname.startsWith('/pmc/'))) return 'pmc';
  if (host === 'dblp.org' || host.endsWith('.dblp.org') || host === 'dblp.uni-trier.de') return 'dblp';
  return 'generic';
}

/**
 * Extracts a balanced JSON object literal immediately following `marker` in an
 * inline <script> string (for isolated-world extraction of JS state such as
 * IEEE Xplore's `xplGlobal.document.metadata=` or ScienceDirect's
 * `__PRELOADED_STATE__ =`). Pure and safe against braces inside strings.
 */
export function extractBalancedJsonAfter(source: string, marker: string): unknown | null {
  const idx = source.indexOf(marker);
  if (idx < 0) return null;
  let start = idx + marker.length;
  while (start < source.length && /\s/.test(source[start]!)) start += 1;
  if (source[start] !== '{') return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(source.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/**
 * Builds the self-contained isolated-world script executed inside an Electron
 * browser tab to produce a structured, noise-free AcademicSnapshot for Papilot
 * Writer. Never accesses main-world JS globals; reads DOM, <head> metadata,
 * JSON-LD, and inline <script> text only.
 */
export function buildAcademicReaderScript(options: AcademicSnapshotOptions = {}): string {
  const opts = {
    includeFullText: Boolean(options.includeFullText),
    includeReviews: options.includeReviews !== false,
    includeReferences: Boolean(options.includeReferences),
    sectionQuery: (options.sectionQuery || '').trim().toLowerCase(),
    maxResults: Math.max(1, Math.min(40, options.maxResults ?? 20)),
    maxChars: Math.max(500, Math.min(32_000, options.maxChars ?? 16_000)),
  };

  return `(() => {
    const OPTS = ${JSON.stringify(opts)};
    const href = location.href;
    const host = location.hostname.toLowerCase();
    const pathname = location.pathname;

    const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
    const clip = (s, max) => {
      const v = clean(s);
      return v.length > max ? v.slice(0, max - 1) + '…' : v;
    };
    const absUrl = (u) => {
      if (!u || typeof u !== 'string') return undefined;
      const t = u.trim();
      if (!t || /^javascript:/i.test(t) || /^#/.test(t)) return undefined;
      try {
        const parsed = new URL(t, href);
        return (parsed.protocol === 'http:' || parsed.protocol === 'https:') ? parsed.href : undefined;
      } catch { return undefined; }
    };
    const textOf = (el) => {
      if (!el) return '';
      return clean(el.innerText || el.textContent || '');
    };
    const stripTags = (s) => clean(String(s || '').replace(/<!--[\\s\\S]*?-->|<\\/?[a-zA-Z][a-zA-Z0-9:-]*(?:\\s[^>]*)?\\/?>/g, ' '));
    const uniq = (arr) => [...new Set(arr.filter(Boolean))];
    const isVisible = (el) => {
      if (!el) return false;
      try {
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      } catch { return true; }
    };
    const firstMatchSet = (...selectors) => {
      for (const sel of selectors) {
        const found = [...document.querySelectorAll(sel)];
        if (found.length) {
          return found.filter(el => !found.some(other => other !== el && other.contains(el)));
        }
      }
      return [];
    };
    const cleanCloneForText = (root) => {
      for (const noise of root.querySelectorAll('script, style, noscript, template')) noise.remove();
      for (const math of root.querySelectorAll('math[alttext]')) {
        const alt = math.getAttribute('alttext');
        if (alt) {
          const display = math.getAttribute('display') === 'block';
          math.replaceWith(document.createTextNode(display ? ' $$' + alt + '$$ ' : ' $' + alt + '$ '));
        }
      }
      return root;
    };
    const extractStrings = (v) => {
      if (!v) return [];
      if (typeof v === 'string') return [v];
      if (Array.isArray(v)) return v.flatMap(extractStrings);
      if (typeof v === 'object') {
        const out = [];
        if (typeof v.value === 'string') out.push(v.value);
        if (typeof v['@id'] === 'string') out.push(v['@id']);
        return out;
      }
      return [];
    };
    const parseIntSafe = (s) => {
      const m = String(s || '').replace(/,/g, '').match(/\\d+/);
      return m ? Number(m[0]) : undefined;
    };
    const yearFrom = (s) => {
      const m = String(s || '').match(/\\b((?:19|20)\\d{2})\\b/);
      return m ? m[1] : undefined;
    };
    const cleanDoi = (s) => {
      const v = clean(s).replace(/^https?:\\/\\/(?:dx\\.)?doi\\.org\\//i, '').replace(/^doi:\\s*/i, '');
      const m = v.match(/10\\.\\d{4,9}\\/[^\\s"'<>]+/);
      return m ? m[0].replace(/[.,;]+$/, '') : undefined;
    };

    const extractBalancedJson = ${extractBalancedJsonAfter.toString()};

    const detectSite = () => {
      if (host === 'dl.acm.org' || host.endsWith('.dl.acm.org')) return 'acm';
      if (host === 'ieeexplore.ieee.org') return 'ieee';
      if (host === 'arxiv.org' || host.endsWith('.arxiv.org')) return 'arxiv';
      if (host === 'openreview.net' || host.endsWith('.openreview.net')) return 'openreview';
      if (host === 'scholar.google.com' || /^scholar\\.google\\.(?:com?\\.[a-z]{2}|[a-z]{2,3})$/.test(host)) return 'google_scholar';
      if (host === 'semanticscholar.org' || host.endsWith('.semanticscholar.org')) return 'semantic_scholar';
      if (host === 'link.springer.com') return 'springer';
      if (host === 'nature.com' || host.endsWith('.nature.com')) return 'nature';
      if (host === 'sciencedirect.com' || host.endsWith('.sciencedirect.com')) return 'sciencedirect';
      if (host === 'aclanthology.org' || host.endsWith('.aclanthology.org')) return 'acl_anthology';
      if (host === 'pubmed.ncbi.nlm.nih.gov') return 'pubmed';
      if (host === 'pmc.ncbi.nlm.nih.gov' || (host === 'www.ncbi.nlm.nih.gov' && pathname.startsWith('/pmc/'))) return 'pmc';
      if (host === 'dblp.org' || host.endsWith('.dblp.org') || host === 'dblp.uni-trier.de') return 'dblp';
      if (document.querySelector('body.hotcrp, .papsum, .revcard, meta[name="generator"][content*="HotCRP" i]') || /hotcrp/i.test(host)) return 'hotcrp';
      return 'generic';
    };

    const site = detectSite();

    // 1. Blocker / Interstitial Detection
    const detectBlocker = () => {
      const docTitle = clean(document.title);
      const visibleRecaptcha = [...document.querySelectorAll('iframe[src*="recaptcha/api2/bframe"]')].some(isVisible);
      if ((site === 'google_scholar' && pathname.startsWith('/sorry')) ||
          document.querySelector('#gs_captcha_ccl, form#captcha-form') ||
          visibleRecaptcha) {
        return { reason: 'captcha', message: 'This site is showing a CAPTCHA / anti-bot check. Ask the author to complete verification in the browser panel.' };
      }
      if (document.querySelector('#challenge-running, #cf-challenge-running, .cf-browser-verification') ||
          (/^Just a moment\\.{0,3}$/i.test(docTitle) && document.body && textOf(document.body).length < 1000)) {
        return { reason: 'cloudflare', message: 'This site is showing a browser verification challenge. Ask the author to complete it in the browser panel.' };
      }
      const hasPassword = [...document.querySelectorAll('input[type="password"]')].some(isVisible);
      const hasScholarlyMeta = Boolean(document.querySelector('meta[name="citation_title" i]'));
      const hasContentRoot = Boolean(document.querySelector('article, main, li.search__item, li.arxiv-result, div.gs_r, div.cl-paper-row'));
      const ssoHint = /(?:\\bshibboleth\\b|\\bopenathens\\b|\\bwayf\\b|\\bidp\\b|\\bsso\\b|\\blogin\\b|sign[\\s-]?in|cas\\/login|\\badfs\\b)/i.test(href + ' ' + docTitle);
      const ezproxyLogin = /\\bezproxy\\b/i.test(href) && (/\\/login\\b/i.test(pathname) || !hasContentRoot);
      if (hasPassword && (ssoHint || ezproxyLogin) && !hasScholarlyMeta) {
        return { reason: 'login_required', message: 'Institutional or site sign-in is required on this page. Ask the author to sign in via the browser panel.' };
      }
      return null;
    };

    const blocker = detectBlocker();
    if (blocker) {
      return {
        site,
        kind: 'blocked',
        url: href,
        title: clean(document.title) || host,
        blockedReason: blocker.reason,
        blockedMessage: blocker.message,
      };
    }

    if (document.contentType === 'application/pdf' || Boolean(document.querySelector('embed[type="application/pdf"]'))) {
      return {
        site,
        kind: 'pdf_viewer',
        url: href,
        title: clean(document.title) || pathname.split('/').pop() || host,
        access: { status: 'unknown', pdfUrl: href },
      };
    }

    // 2. Universal Academic Metadata Layer (Highwire / PRISM / DC / JSON-LD / OG)
    const metas = new Map();
    for (const el of document.querySelectorAll('meta[name], meta[property]')) {
      const key = (el.getAttribute('name') || el.getAttribute('property') || '').trim().toLowerCase();
      const val = (el.getAttribute('content') || '').trim();
      if (!key || !val) continue;
      if (!metas.has(key)) metas.set(key, []);
      metas.get(key).push(val);
    }
    const metaOne = (...keys) => {
      for (const k of keys) {
        const list = metas.get(k.toLowerCase());
        if (list && list.length) return list[0];
      }
      return undefined;
    };
    const metaAll = (...keys) => {
      const out = [];
      for (const k of keys) {
        const list = metas.get(k.toLowerCase());
        if (list) out.push(...list);
      }
      return out;
    };

    const ldNodes = [];
    for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        const parsed = JSON.parse(s.textContent || '');
        const pushNode = (n) => {
          if (!n || typeof n !== 'object') return;
          if (Array.isArray(n)) { n.forEach(pushNode); return; }
          if (Array.isArray(n['@graph'])) n['@graph'].forEach(pushNode);
          ldNodes.push(n);
        };
        pushNode(parsed);
      } catch {}
    }
    const SCHOLARLY_TYPES = new Set(['ScholarlyArticle', 'MedicalScholarlyArticle', 'Article', 'TechArticle', 'BookChapter', 'Report', 'Preprint']);
    const ldArticle = ldNodes.find(n => {
      const t = Array.isArray(n['@type']) ? n['@type'] : [n['@type']];
      return t.some(x => SCHOLARLY_TYPES.has(String(x)));
    });

    const ldAuthors = [];
    if (ldArticle && ldArticle.author) {
      const rawAuthors = Array.isArray(ldArticle.author) ? ldArticle.author : [ldArticle.author];
      for (const a of rawAuthors) {
        if (typeof a === 'string') ldAuthors.push(clean(a));
        else if (a && typeof a === 'object') {
          const name = clean(a.name || [a.givenName, a.familyName].filter(Boolean).join(' '));
          if (name) ldAuthors.push(name);
        }
      }
    }

    let metaAuthors = metaAll('citation_author');
    if (!metaAuthors.length) {
      const semi = metaOne('citation_authors');
      if (semi) metaAuthors = semi.split(';').map(clean).filter(Boolean);
    }
    if (!metaAuthors.length) metaAuthors = metaAll('dc.creator', 'dcterms.creator');
    if (!metaAuthors.length) metaAuthors = ldAuthors;

    const ids = {};
    const ldDoi = [...extractStrings(ldArticle?.identifier), ...extractStrings(ldArticle?.sameAs)].map(cleanDoi).find(Boolean);
    const maybeDoi = cleanDoi(metaOne('citation_doi', 'prism.doi', 'dc.identifier')) || ldDoi;
    if (maybeDoi) ids.doi = maybeDoi;
    const maybeArxiv = metaOne('citation_arxiv_id');
    if (maybeArxiv) ids.arxiv = clean(maybeArxiv);
    const maybePmid = metaOne('citation_pmid');
    if (maybePmid) ids.pmid = clean(maybePmid);
    const maybePmcid = metaOne('citation_pmcid');
    if (maybePmcid) ids.pmcid = clean(maybePmcid);
    const maybePii = metaOne('citation_pii');
    if (maybePii) ids.pii = clean(maybePii);

    let ldPdfUrl;
    if (ldArticle && ldArticle.encoding) {
      const encs = Array.isArray(ldArticle.encoding) ? ldArticle.encoding : [ldArticle.encoding];
      const pdfEnc = encs.find(e => e && /pdf/i.test(String(e.encodingFormat || e.fileFormat || e.contentUrl || '')));
      if (pdfEnc?.contentUrl) ldPdfUrl = absUrl(pdfEnc.contentUrl);
    }

    const canonicalEl = document.querySelector('link[rel="canonical"]');
    const altPdfEl = document.querySelector('link[rel="alternate"][type="application/pdf"]');

    const result = {
      site,
      kind: 'unknown',
      url: href,
      canonicalUrl: absUrl(canonicalEl?.getAttribute('href')),
      title: clean(metaOne('citation_title', 'dc.title', 'dcterms.title') || ldArticle?.headline || ldArticle?.name || metaOne('og:title') || document.title),
      authors: uniq(metaAuthors.map(clean)).slice(0, 60),
      venue: clean(metaOne('citation_journal_title', 'citation_conference_title', 'citation_book_title', 'citation_inbook_title', 'prism.publicationname', 'dc.source') || ldArticle?.isPartOf?.name || ''),
      date: clean(metaOne('citation_publication_date', 'citation_date', 'citation_online_date', 'prism.publicationdate', 'dc.date') || ldArticle?.datePublished || ''),
      publisher: clean(metaOne('citation_publisher', 'dc.publisher') || ldArticle?.publisher?.name || ''),
      volume: clean(metaOne('citation_volume', 'prism.volume') || ''),
      issue: clean(metaOne('citation_issue', 'prism.number') || ''),
      pages: (() => {
        const first = clean(metaOne('citation_firstpage', 'prism.startingpage') || '');
        const last = clean(metaOne('citation_lastpage', 'prism.endingpage') || '');
        return first && last ? (first + '-' + last) : (first || clean(ldArticle?.pagination || ''));
      })(),
      identifiers: ids,
      access: {
        status: 'unknown',
        pdfUrl: absUrl(metaOne('citation_pdf_url') || altPdfEl?.getAttribute('href') || ldPdfUrl),
        htmlUrl: absUrl(metaOne('citation_fulltext_html_url', 'citation_public_url')),
      },
      citation: {},
      abstract: stripTags(metaOne('citation_abstract', 'dcterms.abstract') || ldArticle?.abstract || ''),
      keywords: uniq(metaAll('citation_keywords', 'dc.subject').flatMap(k => k.split(/[;,]/).map(clean))).slice(0, 30),
      supplementaryLinks: [],
      sections: [],
      reviews: [],
      references: [],
      results: [],
    };
    if (result.date) result.year = yearFrom(result.date);
    if (metaOne('citation_title') || ldArticle) result.kind = 'paper';

    const readSectionsFrom = (sectionSelector, headingSel, bodySel) => {
      const sectionEls = [...document.querySelectorAll(sectionSelector)];
      const out = [];
      let idx = 0;
      for (const sec of sectionEls) {
        const hEl = headingSel ? sec.querySelector(headingSel) : sec.querySelector('h1,h2,h3,h4');
        const heading = clean(hEl ? textOf(hEl) : '');
        if (!heading) continue;
        if (/^(references|bibliography|acknowledg)/i.test(heading) && !OPTS.sectionQuery) continue;
        const level = hEl && /^H[1-6]$/.test(hEl.tagName) ? Number(hEl.tagName[1]) : 2;
        const clone = sec.cloneNode(true);
        // Strip matched nested child sections so parent text doesn't duplicate subsections.
        for (const nested of clone.querySelectorAll(sectionSelector)) nested.remove();
        cleanCloneForText(clone);
        const hClone = headingSel ? clone.querySelector(headingSel) : clone.querySelector('h1,h2,h3,h4');
        if (hClone) hClone.remove();
        const bodyNode = bodySel ? clone.querySelector(bodySel) : clone;
        const fullText = clean((bodyNode || clone).textContent || '');
        if (!fullText) continue;
        const id = sec.id || ('sec-' + (++idx));
        const matchesQuery = OPTS.sectionQuery && (heading.toLowerCase().includes(OPTS.sectionQuery) || id.toLowerCase() === OPTS.sectionQuery);
        out.push({
          id,
          heading: clip(heading, 180),
          level,
          charCount: fullText.length,
          ...(OPTS.includeFullText || matchesQuery ? { text: fullText } : {}),
        });
        if (out.length >= 60) break;
      }
      return out;
    };

    const readRefsFrom = (els) => {
      const out = [];
      for (const el of els) {
        const t = clip(textOf(el), 500);
        if (t) out.push(t);
        if (out.length >= 40) break;
      }
      return out;
    };

    // 3. Site-Specific Adapters
    if (site === 'acm') {
      if (pathname.startsWith('/action/doSearch')) {
        result.kind = 'search';
        for (const item of firstMatchSet('li.search__item', '.issue-item')) {
          const link = item.querySelector('.issue-item__title a, h5 a');
          const title = clean(textOf(link));
          if (!title) continue;
          const authors = uniq([...item.querySelectorAll('.issue-item__content ul.rlist--inline li a, .loa a')].map(textOf));
          const pdfEl = item.querySelector('a[href*="/doi/pdf/"], a[aria-label*="PDF" i]');
          const venueEl = item.querySelector('.issue-item__detail a, .epub-section__title');
          const dateEl = item.querySelector('.bookPubDate, .dot-separator');
          const snipEl = item.querySelector('.issue-item__abstract p');
          const citeEl = item.querySelector('.citation span');
          result.results.push({
            index: result.results.length + 1,
            title,
            url: absUrl(link?.getAttribute('href')),
            pdfUrl: absUrl(pdfEl?.getAttribute('href')),
            authors,
            venue: clean(textOf(venueEl)) || undefined,
            year: yearFrom(textOf(dateEl)),
            snippet: clip(textOf(snipEl), 360) || undefined,
            citedBy: parseIntSafe(textOf(citeEl)),
          });
          if (result.results.length >= OPTS.maxResults) break;
        }
      } else if (/^\\/doi\\//.test(pathname)) {
        result.kind = 'paper';
        const doiM = pathname.match(/\\/doi\\/(?:abs\\/|full\\/|fullHtml\\/|epdf\\/|pdf\\/)?(10\\.\\d{4,9}\\/.+)/);
        if (doiM && !result.identifiers.doi) result.identifiers.doi = cleanDoi(doiM[1]);
        const t = textOf(document.querySelector('h1.citation__title, h1[property="name"], .citation__title'));
        if (t) result.title = t;
        const domAuthors = uniq([...document.querySelectorAll('ul.rlist--inline.loa a.author-name, .loa__author-name')].map(textOf));
        if (domAuthors.length && !result.authors.length) result.authors = domAuthors;
        const abs = textOf(document.querySelector('.abstractSection .abstractInFull, .abstractSection p, div.abstractSection'));
        if (abs) result.abstract = abs;
        const pdfLink = document.querySelector('a.btn.red[href*="/doi/pdf/"], a[title="PDF"][href], a[href*="/doi/pdf/"], a[href*="/doi/epdf/"]');
        if (pdfLink) result.access.pdfUrl = absUrl(pdfLink.getAttribute('href')) || result.access.pdfUrl;
        const htmlLink = document.querySelector('a[href*="/doi/fullHtml/"]');
        if (htmlLink) result.access.htmlUrl = absUrl(htmlLink.getAttribute('href'));
        const inst = clean(textOf(document.querySelector('.institution__name, .institution-banner')));
        if (inst) result.access.institutionName = inst;
        const isOa = Boolean(document.querySelector('.open-access, .access-icon[title*="Open Access" i], img[alt*="Open Access" i]'));
        const isPaywalled = Boolean(document.querySelector('.get-access, a.get-access, .purchaseArea')) && !pdfLink;
        result.access.status = isOa ? 'open_access' : isPaywalled ? 'paywalled' : (inst || pdfLink) ? 'institutional' : 'unknown';
        if (result.identifiers.doi) {
          result.citation.bibtexUrl = 'https://dl.acm.org/action/exportCiteProcCitation?dois=' + encodeURIComponent(result.identifiers.doi) + '&targetFile=custom-bibtex&format=bibtex';
          if (!result.access.pdfUrl && result.access.status !== 'paywalled') {
            result.access.pdfUrl = 'https://dl.acm.org/doi/pdf/' + result.identifiers.doi;
          }
        }
        result.citation.citationCount = parseIntSafe(textOf(document.querySelector('.citation span')));
        result.citation.downloadCount = parseIntSafe(textOf(document.querySelector('.metric span')));
        result.sections = readSectionsFrom('section[id^="sec-"], .article__body section, .hlFld-Fulltext section', 'h2,h3,h4');
        if (OPTS.includeReferences) {
          result.references = readRefsFrom(document.querySelectorAll('ol.references__list li, section#bibliography li'));
        }
      }
    } else if (site === 'ieee') {
      if (pathname.startsWith('/stamp/stamp.jsp')) {
        result.kind = 'pdf_viewer';
        const frame = document.querySelector('iframe[src*="getPDF"], iframe[src*=".pdf"]');
        result.access.pdfUrl = absUrl(frame?.getAttribute('src')) || href;
        result.access.status = result.access.pdfUrl ? 'institutional' : 'unknown';
      } else if (pathname.startsWith('/search/')) {
        result.kind = 'search';
        for (const item of firstMatchSet('xpl-results-item', '.List-results-items')) {
          const link = item.querySelector('h3 a[href*="/document/"], .result-item-title a');
          const title = clean(textOf(link));
          if (!title) continue;
          const authors = uniq([...item.querySelectorAll('xpl-authors-name-list a, .author a')].map(textOf));
          const pdfEl = item.querySelector('a[href*="/stamp/stamp.jsp"]');
          const desc = textOf(item.querySelector('.description, .publisher-info-container'));
          result.results.push({
            index: result.results.length + 1,
            title,
            url: absUrl(link?.getAttribute('href')),
            pdfUrl: absUrl(pdfEl?.getAttribute('href')),
            authors,
            venue: clip(desc, 160) || undefined,
            year: yearFrom(desc),
            openAccess: Boolean(item.querySelector('.icon-access-open-access')),
          });
          if (result.results.length >= OPTS.maxResults) break;
        }
      } else if (/^\\/(?:abstract\\/)?document\\/(\\d+)/.test(pathname)) {
        result.kind = 'paper';
        const urlArn = (pathname.match(/^\\/(?:abstract\\/)?document\\/(\\d+)/) || [])[1];
        if (urlArn) result.identifiers.ieee = urlArn;
        let meta = null;
        let sawMismatchedScriptMeta = false;
        for (const s of document.scripts) {
          const src = s.textContent || '';
          if (src.includes('xplGlobal.document.metadata=')) {
            const parsed = extractBalancedJson(src, 'xplGlobal.document.metadata=');
            if (parsed) {
              if (!urlArn || String(parsed.articleNumber || '') === urlArn) {
                meta = parsed;
                break;
              } else {
                sawMismatchedScriptMeta = true;
              }
            }
          }
        }
        if (meta) {
          if (meta.title || meta.displayDocTitle) result.title = stripTags(meta.title || meta.displayDocTitle);
          if (meta.abstract) result.abstract = stripTags(meta.abstract);
          if (meta.doi) result.identifiers.doi = cleanDoi(meta.doi);
          if (meta.articleNumber && /^\\d+$/.test(String(meta.articleNumber))) result.identifiers.ieee = String(meta.articleNumber);
          if (Array.isArray(meta.authors) && meta.authors.length) {
            result.authors = meta.authors.map(a => clean(a?.name || [a?.firstName, a?.lastName].filter(Boolean).join(' '))).filter(Boolean);
          }
          if (meta.publicationTitle) result.venue = clean(meta.publicationTitle);
          if (meta.publicationYear) result.year = String(meta.publicationYear);
          if (meta.publicationDate) result.date = clean(meta.publicationDate);
          if (meta.volume) result.volume = String(meta.volume);
          if (meta.issue) result.issue = String(meta.issue);
          if (meta.startPage) result.pages = meta.endPage ? (meta.startPage + '-' + meta.endPage) : String(meta.startPage);
          if (meta.pdfUrl) result.access.pdfUrl = absUrl(meta.pdfUrl);
          if (meta.metrics) {
            const rawCite = meta.metrics.citationCountPaper ?? meta.metrics.citationCount;
            if (rawCite !== undefined && rawCite !== null && rawCite !== '' && Number.isFinite(Number(rawCite))) {
              result.citation.citationCount = Number(rawCite);
            }
            const rawDl = meta.metrics.totalDownloads;
            if (rawDl !== undefined && rawDl !== null && rawDl !== '' && Number.isFinite(Number(rawDl))) {
              result.citation.downloadCount = Number(rawDl);
            }
          }
          if (meta.indexTerms) {
            const kws = [];
            for (const group of Object.values(meta.indexTerms)) {
              if (group && Array.isArray(group.terms)) kws.push(...group.terms);
            }
            if (kws.length) result.keywords = uniq(kws.map(clean)).slice(0, 30);
          }
          if (meta.isOpenAccess) result.access.status = 'open_access';
          else if (meta.userInfo?.subscribedContent) result.access.status = 'institutional';
          else if (meta.userInfo && meta.userInfo.subscribedContent === false) result.access.status = 'paywalled';
        } else if (sawMismatchedScriptMeta) {
          // Angular client-side navigation leaves initial SSR <head> & inline script stale.
          result.title = '';
          result.authors = [];
          result.abstract = '';
          result.venue = '';
          result.date = '';
          result.year = undefined;
          result.volume = '';
          result.issue = '';
          result.pages = '';
          result.keywords = [];
          delete result.identifiers.doi;
          result.access.pdfUrl = undefined;
          result.access.htmlUrl = undefined;
        }
        // DOM overlay / fallback (especially after Angular client navigation)
        const domTitle = textOf(document.querySelector('h1.document-title span, h1.document-title'));
        if (domTitle) result.title = domTitle;
        const domAuthors = uniq([...document.querySelectorAll('xpl-authors-name-list a, .authors-info-container a')].map(textOf));
        if (domAuthors.length && (!meta || !result.authors.length)) result.authors = domAuthors;
        const domAbs = textOf(document.querySelector('.abstract-text div[xplmathjax], .abstract-text'));
        if (domAbs && (!meta || !result.abstract || result.abstract.length < domAbs.length)) result.abstract = domAbs.replace(/^Abstract:\\s*/i, '');
        const domPdf = document.querySelector('a.xpl-btn-pdf[href], a[href*="/stamp/stamp.jsp"]');
        if (domPdf) result.access.pdfUrl = absUrl(domPdf.getAttribute('href')) || result.access.pdfUrl;
        const inst = clean(textOf(document.querySelector('.inst-sign-in-label, .institution-name')));
        if (inst) result.access.institutionName = inst;
        if (result.identifiers.ieee && /^\\d+$/.test(result.identifiers.ieee)) {
          const safeArn = encodeURIComponent(result.identifiers.ieee);
          result.citation.bibtexUrl = 'https://ieeexplore.ieee.org/xpl/downloadCitations?recordIds=' + safeArn + '&citations-format=citation-only&download-format=download-bibtex';
          if (!result.access.pdfUrl && result.access.status !== 'paywalled') {
            result.access.pdfUrl = 'https://ieeexplore.ieee.org/stamp/stamp.jsp?tp=&arnumber=' + safeArn;
          }
        }
        result.sections = readSectionsFrom('#article div.section, .article-content section', 'h2,h3,h4');
        if (OPTS.includeReferences) {
          result.references = readRefsFrom(firstMatchSet('div.reference-container', '.reference-text'));
        }
      }
    } else if (site === 'arxiv') {
      if (pathname.startsWith('/search')) {
        result.kind = 'search';
        for (const item of document.querySelectorAll('li.arxiv-result')) {
          const absLink = item.querySelector('p.list-title a[href*="/abs/"]');
          const pdfLink = item.querySelector('p.list-title a[href*="/pdf/"]');
          const title = clean(textOf(item.querySelector('p.title')));
          if (!title) continue;
          const authors = uniq([...item.querySelectorAll('p.authors a')].map(textOf));
          const absFull = item.querySelector('span.abstract-full') || item.querySelector('span.abstract-short');
          const snippet = clean(textOf(absFull).replace(/△\\s*Less|▽\\s*More/g, ''));
          const subText = textOf(item.querySelector('p.is-size-7'));
          result.results.push({
            index: result.results.length + 1,
            title,
            url: absUrl(absLink?.getAttribute('href')),
            pdfUrl: absUrl(pdfLink?.getAttribute('href')),
            authors,
            year: yearFrom(subText),
            snippet: clip(snippet, 400) || undefined,
            openAccess: true,
            id: clean(textOf(absLink)),
          });
          if (result.results.length >= OPTS.maxResults) break;
        }
      } else if (pathname.startsWith('/html/')) {
        result.kind = 'paper';
        const arxivId = pathname.replace(/^\\/html\\//, '').replace(/\\/+$/, '');
        result.identifiers.arxiv = arxivId;
        const h1 = textOf(document.querySelector('h1.ltx_title_document'));
        if (h1) result.title = h1;
        const htmlAuthors = uniq([...document.querySelectorAll('.ltx_authors .ltx_personname')].map(textOf));
        if (htmlAuthors.length) result.authors = htmlAuthors;
        const absNode = document.querySelector('div.ltx_abstract');
        if (absNode) {
          const c = cleanCloneForText(absNode.cloneNode(true));
          c.querySelector('.ltx_title_abstract')?.remove();
          result.abstract = clean(c.textContent || '');
        }
        result.access = {
          status: 'open_access',
          pdfUrl: 'https://arxiv.org/pdf/' + arxivId,
          htmlUrl: href,
          sourceUrl: 'https://arxiv.org/src/' + arxivId,
        };
        result.citation.bibtexUrl = 'https://arxiv.org/bibtex/' + arxivId;
        result.sections = readSectionsFrom('section.ltx_section, section.ltx_subsection, section.ltx_appendix', ':scope > .ltx_title, .ltx_title_section, .ltx_title_subsection');
        if (OPTS.includeReferences) {
          result.references = readRefsFrom(document.querySelectorAll('ul.ltx_biblist li.ltx_bibitem, .ltx_bibliography li'));
        }
      } else if (pathname.startsWith('/abs/')) {
        result.kind = 'paper';
        const arxivId = pathname.replace(/^\\/abs\\//, '').replace(/\\/+$/, '');
        if (arxivId) result.identifiers.arxiv = arxivId;
        const stripDescriptor = (el) => {
          if (!el) return '';
          const c = el.cloneNode(true);
          for (const d of c.querySelectorAll('.descriptor')) d.remove();
          return clean(c.textContent || '');
        };
        const t = stripDescriptor(document.querySelector('h1.title'));
        if (t) result.title = t;
        const authors = uniq([...document.querySelectorAll('div.authors a')].map(textOf));
        if (authors.length) result.authors = authors;
        const abs = stripDescriptor(document.querySelector('blockquote.abstract'));
        if (abs) result.abstract = abs;
        const comments = textOf(document.querySelector('td.tablecell.comments'));
        if (comments) result.comments = comments;
        const subjects = textOf(document.querySelector('td.tablecell.subjects'));
        if (subjects) result.subjects = subjects.split(';').map(clean).filter(Boolean);
        const jref = textOf(document.querySelector('td.tablecell.jref'));
        if (jref && !result.venue) result.venue = jref;
        const doiLink = document.querySelector('a#arxiv-doi-link, td.tablecell.arxivdoi a');
        if (doiLink && !result.identifiers.doi) result.identifiers.doi = cleanDoi(doiLink.getAttribute('href') || textOf(doiLink));
        const hist = textOf(document.querySelector('div.submission-history'));
        if (hist) {
          const vers = [...hist.matchAll(/\\[v\\d+\\][^\\[]+/g)].map(m => clean(m[0]));
          if (vers.length) result.versions = vers.slice(-8);
        }
        const pdfLink = document.querySelector('a.download-pdf, a[href*="/pdf/"]');
        const htmlLink = document.querySelector('a#latexml-download-link, a[href*="/html/"]');
        const srcLink = document.querySelector('a.download-eprint, a[href*="/src/"]');
        result.access = {
          status: 'open_access',
          pdfUrl: absUrl(pdfLink?.getAttribute('href')) || (arxivId ? 'https://arxiv.org/pdf/' + arxivId : undefined),
          htmlUrl: absUrl(htmlLink?.getAttribute('href')),
          sourceUrl: absUrl(srcLink?.getAttribute('href')),
        };
        if (arxivId) result.citation.bibtexUrl = 'https://arxiv.org/bibtex/' + arxivId;
      }
    } else if (site === 'openreview') {
      const searchParams = new URLSearchParams(location.search);
      const forumId = searchParams.get('id');
      if (pathname.startsWith('/group') || pathname.startsWith('/search')) {
        result.kind = 'search';
        for (const item of firstMatchSet('li.note', '.note')) {
          const link = item.querySelector('h4 a[href*="/forum?id="], .note-content-title a');
          const title = clean(textOf(link));
          if (!title) continue;
          const authors = uniq([...item.querySelectorAll('.note-authors a')].map(textOf));
          const pdfEl = item.querySelector('a.pdf-link[href*="/pdf?id="], a[href*="/pdf?id="]');
          result.results.push({
            index: result.results.length + 1,
            title,
            url: absUrl(link?.getAttribute('href')),
            pdfUrl: absUrl(pdfEl?.getAttribute('href')),
            authors,
            openAccess: true,
          });
          if (result.results.length >= OPTS.maxResults) break;
        }
      } else if (pathname.startsWith('/forum') && forumId) {
        result.kind = 'paper';
        result.identifiers.openreview = forumId;
        const unwrap = (v) => (v && typeof v === 'object' && 'value' in v) ? v.value : v;
        let nextData = null;
        try {
          const nd = document.getElementById('__NEXT_DATA__');
          if (nd && nd.textContent) nextData = JSON.parse(nd.textContent);
        } catch {}
        const pageProps = nextData?.props?.pageProps;
        const forumNote = pageProps?.forumNote || pageProps?.note;
        const nextDataMatchesForum = Boolean(
          forumNote && (forumNote.id === forumId || forumNote.forum === forumId),
        );
        if (nextDataMatchesForum && forumNote.content) {
          const c = forumNote.content;
          if (unwrap(c.title)) result.title = clean(unwrap(c.title));
          const auths = unwrap(c.authors);
          if (Array.isArray(auths) && auths.length) result.authors = auths.map(clean).filter(Boolean);
          if (unwrap(c.abstract)) result.abstract = clean(unwrap(c.abstract));
          const tldr = unwrap(c.TLDR) || unwrap(c['TL;DR']) || unwrap(c.one_sentence_summary);
          if (tldr) result.tldr = clean(tldr);
          const venue = unwrap(c.venue) || unwrap(c.venueid);
          if (venue) result.venue = clean(venue);
          const kws = unwrap(c.keywords);
          if (Array.isArray(kws) && kws.length) result.keywords = kws.map(clean).filter(Boolean);
          const bib = unwrap(c._bibtex);
          if (typeof bib === 'string' && bib.trim()) result.citation.bibtex = bib.trim();
          const pdfVal = unwrap(c.pdf);
          if (pdfVal) result.access.pdfUrl = absUrl(pdfVal);
          const codeVal = unwrap(c.code);
          if (codeVal) {
            const u = absUrl(codeVal);
            if (u) result.supplementaryLinks.push({ label: 'Code', url: u });
          }
        } else {
          // Stale Next.js SSR data after SPA navigation: prefer live DOM for this forum.
          if (forumNote) {
            result.title = '';
            result.authors = [];
            result.abstract = '';
            result.venue = '';
            result.access.pdfUrl = undefined;
          }
          const domTitle = textOf(document.querySelector('h2.citation_title, h2.note_content_title, .forum-note h2'));
          if (domTitle) result.title = domTitle;
          const domAuthors = uniq([...document.querySelectorAll('.forum-note .signatures a, .forum-note .note-authors a, .note-authors a')].map(textOf));
          if (domAuthors.length) result.authors = domAuthors;
          for (const kEl of document.querySelectorAll('.forum-note .note-content-field, .note-content .note-content-field')) {
            const k = clean(textOf(kEl)).replace(/:$/, '').toLowerCase();
            const vEl = kEl.nextElementSibling;
            if (!vEl || !vEl.classList.contains('note-content-value')) continue;
            if (k === 'abstract' && !result.abstract) result.abstract = textOf(vEl);
            if ((k === 'tl;dr' || k === 'tldr') && !result.tldr) result.tldr = textOf(vEl);
          }
        }
        const fallbackTitle = textOf(document.querySelector('h2.citation_title, h2.note_content_title, .forum-note h2'));
        if (fallbackTitle && !result.title) result.title = fallbackTitle;
        const pdfLink = document.querySelector('a.citation_pdf_url, a[href*="/pdf?id="]');
        result.access.pdfUrl = result.access.pdfUrl || absUrl(pdfLink?.getAttribute('href')) || ('https://openreview.net/pdf?id=' + encodeURIComponent(forumId));
        result.access.status = result.access.pdfUrl ? 'open_access' : 'unknown';

        // Extract reviews / meta-reviews / decisions / rebuttals from matching __NEXT_DATA__ or rendered DOM
        if (OPTS.includeReviews) {
          const rawReplies = nextDataMatchesForum
            ? (pageProps?.forumNotes || pageProps?.notes || forumNote?.details?.replies || forumNote?.details?.directReplies || [])
            : [];
          const classify = (label) => {
            const s = String(label || '').toLowerCase();
            if (/decision/.test(s)) return 'decision';
            if (/meta[_\\s-]?review/.test(s)) return 'meta_review';
            if (/official[_\\s-]?review|review/.test(s) && !/rebuttal|comment|meta/.test(s)) return 'official_review';
            if (/rebuttal|author/.test(s)) return 'rebuttal';
            return 'comment';
          };
          if (Array.isArray(rawReplies) && rawReplies.length) {
            for (const note of rawReplies) {
              if (!note || note.id === forumNote?.id || !note.content) continue;
              const inv = Array.isArray(note.invitations) ? note.invitations.join(' ') : String(note.invitation || '');
              const sig = Array.isArray(note.signatures) ? note.signatures.join(', ') : '';
              const kind = classify(inv + ' ' + sig);
              const c = note.content;
              const getField = (...names) => {
                for (const n of names) {
                  const found = Object.keys(c).find(k => k.toLowerCase() === n.toLowerCase());
                  if (found) {
                    const v = unwrap(c[found]);
                    if (v !== undefined && v !== null && String(v).trim()) return clean(String(v));
                  }
                }
                return undefined;
              };
              const decision = getField('decision', 'final_decision');
              if (decision && !result.decision) result.decision = decision;
              const scores = {};
              for (const key of ['soundness', 'presentation', 'contribution', 'clarity', 'correctness', 'technical_novelty_and_significance', 'empirical_novelty_and_significance']) {
                const v = getField(key);
                if (v) scores[key] = v;
              }
              result.reviews.push({
                id: note.id,
                kind,
                author: sig ? sig.split('/').pop() : undefined,
                rating: getField('rating', 'overall_assessment', 'recommendation', 'overall_recommendation'),
                confidence: getField('confidence'),
                ...(Object.keys(scores).length ? { scores } : {}),
                summary: clip(getField('summary', 'summary_of_the_paper') || '', 800) || undefined,
                strengths: clip(getField('strengths', 'strength_and_weaknesses') || '', 1200) || undefined,
                weaknesses: clip(getField('weaknesses', 'limitations') || '', 1200) || undefined,
                questions: clip(getField('questions') || '', 1000) || undefined,
                comment: clip(getField('metareview', 'meta_review', 'comment', 'rebuttal', 'review', 'main_review') || '', 1500) || undefined,
                decision,
              });
              if (result.reviews.length >= 16) break;
            }
          }
          // DOM fallback when v2 reviews were loaded client-side after SSR or after SPA navigation
          if (!result.reviews.length) {
            for (const card of firstMatchSet('#forum-replies .note', '.forum-replies .note', '.note_with_children > .note')) {
              const header = textOf(card.querySelector('.note-meta-info, h4, .invitation, .signatures'));
              const kind = classify(header);
              const fields = {};
              const keys = card.querySelectorAll('.note-content-field');
              for (const kEl of keys) {
                const k = clean(textOf(kEl)).replace(/:$/, '').toLowerCase();
                const vEl = kEl.nextElementSibling;
                if (k && vEl && vEl.classList.contains('note-content-value')) {
                  fields[k] = textOf(vEl);
                }
              }
              if (!Object.keys(fields).length) continue;
              const pick = (...names) => {
                for (const n of names) {
                  const found = Object.keys(fields).find(k => k.includes(n));
                  if (found && fields[found]) return fields[found];
                }
                return undefined;
              };
              const decision = pick('decision');
              if (decision && !result.decision) result.decision = decision;
              result.reviews.push({
                kind,
                author: clip(header, 80) || undefined,
                rating: pick('rating', 'overall assessment', 'recommendation'),
                confidence: pick('confidence'),
                summary: clip(pick('summary') || '', 800) || undefined,
                strengths: clip(pick('strength') || '', 1200) || undefined,
                weaknesses: clip(pick('weakness', 'limitation') || '', 1200) || undefined,
                questions: clip(pick('question') || '', 1000) || undefined,
                comment: clip(pick('metareview', 'meta review', 'comment', 'rebuttal', 'review') || '', 1500) || undefined,
                decision,
              });
              if (result.reviews.length >= 16) break;
            }
          }
        }
      }
    } else if (site === 'google_scholar') {
      if (pathname.startsWith('/citations')) {
        result.kind = 'search';
        const profileName = textOf(document.querySelector('#gsc_prf_in'));
        if (profileName) result.title = profileName + ' — Google Scholar';
        for (const row of document.querySelectorAll('tr.gsc_a_tr')) {
          const link = row.querySelector('a.gsc_a_at');
          const title = clean(textOf(link));
          if (!title) continue;
          const grays = [...row.querySelectorAll('.gs_gray')].map(textOf);
          result.results.push({
            index: result.results.length + 1,
            title,
            url: absUrl(link?.getAttribute('href')),
            authors: grays[0] ? grays[0].split(',').map(clean).filter(Boolean) : undefined,
            venue: grays[1] || undefined,
            year: yearFrom(textOf(row.querySelector('.gsc_a_y'))),
            citedBy: parseIntSafe(textOf(row.querySelector('a.gsc_a_ac'))),
          });
          if (result.results.length >= OPTS.maxResults) break;
        }
      } else {
        const rows = firstMatchSet('div.gs_r.gs_or.gs_scl', 'div.gs_r');
        if (pathname.startsWith('/scholar') || rows.length) result.kind = 'search';
        for (const row of rows) {
          const titleEl = row.querySelector('h3.gs_rt');
          if (!titleEl) continue;
          const badge = clean(textOf(titleEl.querySelector('.gs_ctu, .gs_ctc')));
          const link = titleEl.querySelector('a');
          const titleClone = titleEl.cloneNode(true);
          for (const b of titleClone.querySelectorAll('.gs_ctu, .gs_ctc')) b.remove();
          const title = clean(titleClone.textContent || '');
          if (!title) continue;
          const metaLine = textOf(row.querySelector('div.gs_a'));
          const parts = metaLine.split(' - ');
          const authors = parts[0] ? parts[0].split(',').map(clean).filter(Boolean) : undefined;
          const venue = parts.slice(1).join(' - ') || undefined;
          const pdfAnchor = row.querySelector('div.gs_or_ggsm a, .gs_ggs a');
          const citedAnchor = row.querySelector('div.gs_fl a[href*="cites="], div.gs_flb a[href*="cites="]');
          const cid = row.getAttribute('data-cid') || undefined;
          result.results.push({
            index: result.results.length + 1,
            title,
            url: absUrl(link?.getAttribute('href')),
            pdfUrl: absUrl(pdfAnchor?.getAttribute('href')),
            badge: badge || undefined,
            authors,
            venue,
            year: yearFrom(metaLine),
            snippet: clip(textOf(row.querySelector('div.gs_rs')), 360) || undefined,
            citedBy: citedAnchor ? parseIntSafe(textOf(citedAnchor)) : undefined,
            citedByUrl: absUrl(citedAnchor?.getAttribute('href')),
            id: cid,
          });
          if (result.results.length >= OPTS.maxResults) break;
        }
        const openBib = document.querySelector('a.gs_citi[href*="scholar.bib"]');
        if (openBib) result.citation.bibtexUrl = absUrl(openBib.getAttribute('href'));
      }
    } else if (site === 'semantic_scholar') {
      if (pathname.startsWith('/search')) {
        result.kind = 'search';
        for (const row of firstMatchSet('div.cl-paper-row', 'article[data-test-id="search-result"]', '.search-result')) {
          const link = row.querySelector('a[data-test-id="title-link"], a.cl-paper-title, h2 a[href*="/paper/"]');
          const title = clean(textOf(link));
          if (!title) continue;
          const authors = uniq([...row.querySelectorAll('.cl-paper-authors a, [data-test-id="author-link"]')].map(textOf));
          const pdfEl = row.querySelector('a.cl-paper-view-pdf, a[data-heap-id="paper_link_target"][href*=".pdf"]');
          const venue = textOf(row.querySelector('.cl-paper-venue, [data-test-id="paper-venue"]'));
          const pubDate = textOf(row.querySelector('.cl-paper-pubdates'));
          const snippet = textOf(row.querySelector('[data-test-id="tldr-text"], .cl-paper-abstract'));
          const cites = textOf(row.querySelector('a[data-heap-id="citation_count"], .cl-paper-stats__citation-pdp-link'));
          result.results.push({
            index: result.results.length + 1,
            title,
            url: absUrl(link?.getAttribute('href')),
            pdfUrl: absUrl(pdfEl?.getAttribute('href')),
            authors,
            venue: venue || undefined,
            year: yearFrom(pubDate || venue),
            snippet: clip(snippet, 360) || undefined,
            citedBy: parseIntSafe(cites),
          });
          if (result.results.length >= OPTS.maxResults) break;
        }
      } else if (pathname.startsWith('/paper/')) {
        result.kind = 'paper';
        const s2Match = pathname.match(/\\/paper\\/(?:[^/]+\\/)?([0-9a-f]{40})/i);
        if (s2Match) result.identifiers.s2 = s2Match[1].toLowerCase();
        const t = textOf(document.querySelector('h1[data-test-id="paper-detail-title"], h1[data-test-id="paper-title"], h1'));
        if (t) result.title = t;
        const authors = uniq([...document.querySelectorAll('span[data-test-id="author-list"] a, a[data-heap-id="author_list_link"], .author-list a')].map(textOf));
        if (authors.length) result.authors = authors;
        const tldr = textOf(document.querySelector('[data-test-id="tldr-text"], .tldr-abstract-replacement__tldr'));
        if (tldr) result.tldr = tldr.replace(/^TLDR\\s*/i, '');
        const abs = textOf(document.querySelector('div[data-test-id="abstract-text"], [data-test-id="paper-detail-abstract"]'));
        if (abs) result.abstract = abs;
        const corpus = textOf(document.querySelector('[data-test-id="corpus-id"]'));
        if (corpus) result.identifiers.corpusId = corpus.replace(/[^\\d]/g, '') || undefined;
        const pdfEl = document.querySelector('a[data-heap-id="paper_link_target"][href*=".pdf"], a[aria-label*="PDF" i][href], a[data-test-id="paper-link"][href*=".pdf"]');
        if (pdfEl) result.access.pdfUrl = absUrl(pdfEl.getAttribute('href')) || result.access.pdfUrl;
        result.access.status = result.access.pdfUrl ? 'open_access' : 'external_only';
        const citeText = textOf(document.querySelector('a[href="#citing-papers"], [data-test-id="citation-stats"]'));
        if (citeText) result.citation.citationCount = parseIntSafe(citeText);
        const bibPre = document.querySelector('pre.bibtex-citation, .cite-modal__bibtex');
        if (bibPre) result.citation.bibtex = (bibPre.textContent || '').trim();
      }
    } else if (site === 'springer' || site === 'nature') {
      if (pathname.startsWith('/search')) {
        result.kind = 'search';
        for (const item of firstMatchSet('li.app-card-open', 'article.c-card', 'li.app-article-list-row__item')) {
          const link = item.querySelector('a.app-card-open__link, h3.c-card__title a, a.c-card__link');
          const title = clean(textOf(link));
          if (!title) continue;
          const authors = clean(textOf(item.querySelector('[data-test="authors"], .c-author-list, .app-card-open__authors'))).split(',').map(clean).filter(Boolean);
          const venue = textOf(item.querySelector('[data-test="parent"], .c-meta__item'));
          const pub = textOf(item.querySelector('[data-test="published"], time'));
          const snip = textOf(item.querySelector('.app-card-open__description, .c-card__summary'));
          result.results.push({
            index: result.results.length + 1,
            title,
            url: absUrl(link?.getAttribute('href')),
            authors,
            venue: venue || undefined,
            year: yearFrom(pub || venue),
            snippet: clip(snip, 360) || undefined,
            openAccess: Boolean(item.querySelector('.u-color-open-access, [data-test="open-access"]')),
          });
          if (result.results.length >= OPTS.maxResults) break;
        }
      } else if (/^\\/(?:article|articles|chapter|protocol|referenceworkentry|book)\\//.test(pathname)) {
        result.kind = 'paper';
        const t = textOf(document.querySelector('h1.c-article-title, [data-test="article-title"]'));
        if (t) result.title = t;
        const authors = uniq([...document.querySelectorAll('ul.c-article-author-list a[data-test="author-name"], .c-author-list a')].map(textOf));
        if (authors.length && !result.authors.length) result.authors = authors;
        const abs = textOf(document.querySelector('#Abs1-content, .c-article-section__content[id^="Abs"], section[data-title="Abstract"] .c-article-section__content'));
        if (abs) result.abstract = abs;
        const pdfLink = document.querySelector('a.c-pdf-download__link[href], a[data-track-action="download pdf"], a[data-article-pdf="true"]');
        if (pdfLink) result.access.pdfUrl = absUrl(pdfLink.getAttribute('href')) || result.access.pdfUrl;
        const inst = clean(textOf(document.querySelector('.c-article-access-provider')));
        if (inst) result.access.institutionName = inst;
        const isOa = Boolean(document.querySelector('.c-article-identifiers__open, [data-test="open-access"]'));
        const isPaywalled = Boolean(document.querySelector('#access-options, .c-article-buy-box, .c-article-access-options, [data-test="buy-article"]')) && !document.querySelector('div.c-article-body');
        result.access.status = isOa ? 'open_access' : isPaywalled ? 'paywalled' : (inst || pdfLink || document.querySelector('div.c-article-body')) ? 'institutional' : 'unknown';
        const bibLink = document.querySelector('a[href$=".bib"], a[href*="format=bibtex"]');
        const risLink = document.querySelector('a[href$=".ris"], a[data-track-action="download citation"]');
        if (bibLink) result.citation.bibtexUrl = absUrl(bibLink.getAttribute('href'));
        if (risLink) result.citation.risUrl = absUrl(risLink.getAttribute('href'));
        result.sections = readSectionsFrom('div.c-article-body section[data-title], div.main-content section', 'h2.c-article-section__title, h2, h3', '.c-article-section__content');
        if (OPTS.includeReferences) {
          result.references = readRefsFrom(document.querySelectorAll('ol.c-article-references li.c-article-references__item, section[data-title="References"] li'));
        }
      }
    } else if (site === 'sciencedirect') {
      if (pathname.startsWith('/search')) {
        result.kind = 'search';
        for (const item of firstMatchSet('li.ResultItem', 'li.result-item-list')) {
          const link = item.querySelector('a.result-list-title-link, h2 a[href*="/science/article/"]');
          const title = clean(textOf(link));
          if (!title) continue;
          const authors = uniq([...item.querySelectorAll('ol.Authors li')].map(textOf));
          const pdfEl = item.querySelector('a.download-link[href*="/pdfft"], a[aria-label*="Download PDF" i]');
          const venue = textOf(item.querySelector('.subtype-srctitle-link, .srctitle-date-fields'));
          result.results.push({
            index: result.results.length + 1,
            title,
            url: absUrl(link?.getAttribute('href')),
            pdfUrl: absUrl(pdfEl?.getAttribute('href')),
            authors,
            venue: venue || undefined,
            year: yearFrom(venue),
            openAccess: Boolean(item.querySelector('.open-access-label')),
          });
          if (result.results.length >= OPTS.maxResults) break;
        }
      } else if (/\\/pii\\/([A-Za-z0-9]+)/.test(pathname)) {
        result.kind = 'paper';
        const piiMatch = pathname.match(/\\/pii\\/([A-Za-z0-9]+)/);
        const urlPii = piiMatch[1];
        result.identifiers.pii = urlPii;
        let sdState = null;
        const iso = document.querySelector('script[type="application/json"][data-iso-key="_0"]');
        if (iso && iso.textContent) {
          try { sdState = JSON.parse(iso.textContent); } catch {}
        }
        if (!sdState) {
          for (const s of document.scripts) {
            const src = s.textContent || '';
            if (src.includes('window.__PRELOADED_STATE__')) {
              sdState = extractBalancedJson(src, 'window.__PRELOADED_STATE__ =') || extractBalancedJson(src, 'window.__PRELOADED_STATE__=');
              if (sdState) break;
            }
          }
        }
        const sdArticle = sdState?.article;
        const sdMatches = Boolean(sdArticle && (!sdArticle.pii || String(sdArticle.pii).toUpperCase() === urlPii.toUpperCase()));
        if (sdMatches) {
          if (sdArticle.doi && !result.identifiers.doi) result.identifiers.doi = cleanDoi(sdArticle.doi);
          if (sdArticle.titleString) result.title = stripTags(sdArticle.titleString);
          if (sdArticle.openAccess === true || sdArticle.isOpenAccess === true) result.access.status = 'open_access';
          else if (sdArticle.entitled === true) result.access.status = 'institutional';
        } else if (sdArticle && sdArticle.pii && String(sdArticle.pii).toUpperCase() !== urlPii.toUpperCase()) {
          // Stale SSR payload after SPA route change — reset stale <head> fields before DOM extraction.
          result.title = '';
          result.authors = [];
          result.abstract = '';
          delete result.identifiers.doi;
          result.access.pdfUrl = undefined;
        }
        const domTitle = textOf(document.querySelector('h1#screen-reader-main-title span.title-text, h1.Head span.title-text, .title-text'));
        if (domTitle) result.title = domTitle;
        const domAuthors = uniq([...document.querySelectorAll('#author-group a.author, .author-group .react-xocs-alternative-link')].map(textOf));
        if (domAuthors.length && (!sdMatches || !result.authors.length)) result.authors = domAuthors;
        const abs = textOf(document.querySelector('#abstracts .abstract.author div, div.abstract.author p, #abst0010'));
        if (abs) result.abstract = abs;
        const highlights = uniq([...document.querySelectorAll('#abstracts .abstract.author-highlights ul li, .author-highlights li')].map(textOf));
        if (highlights.length) result.highlights = highlights.slice(0, 10);
        const pdfLink = document.querySelector('a[href*="/pdfft"], .PdfDownloadButton a, li.ViewPDF a, #pdfLink');
        if (pdfLink) result.access.pdfUrl = absUrl(pdfLink.getAttribute('href')) || result.access.pdfUrl;
        const inst = clean(textOf(document.querySelector('.institution-name, #gh-inst-name')));
        if (inst) result.access.institutionName = inst;
        if (result.access.status === 'unknown') {
          const isOa = Boolean(document.querySelector('.OpenAccessLabel, [data-testid="open-access"]'));
          const absOnlyPath = pathname.includes('/science/article/abs/pii/');
          const hasPaywall = absOnlyPath || Boolean(document.querySelector('.GetAccessButton, .AccessOptions')) && !document.querySelector('div#body');
          result.access.status = isOa ? 'open_access' : hasPaywall ? 'paywalled' : (pdfLink || document.querySelector('div#body')) ? 'institutional' : 'unknown';
        }
        result.citation.bibtexUrl = 'https://www.sciencedirect.com/sdfe/arp/cite?pii=' + encodeURIComponent(urlPii) + '&format=text/x-bibtex&withabstract=true';
        result.sections = readSectionsFrom('div#body section, .Body section', 'h2,h3,h4');
        if (OPTS.includeReferences) {
          result.references = readRefsFrom(document.querySelectorAll('ol.references li.bib-reference, #bibliography .bib-reference'));
        }
      }
    } else if (site === 'acl_anthology') {
      const aclIdM = pathname.match(/^\\/((?:19|20)\\d{2}\\.[a-z0-9-]+\\.\\d+|[A-Z]\\d{2}-\\d{4})\\/?$/i);
      if (pathname.startsWith('/search') || pathname.startsWith('/volumes/') || pathname.startsWith('/events/')) {
        result.kind = 'search';
        for (const item of document.querySelectorAll('.gsc-webResult.gsc-result, p.d-sm-flex')) {
          const link = item.querySelector('a.gs-title[href], strong a.align-middle[href]');
          const title = clean(textOf(link));
          if (!title) continue;
          const pdfEl = item.querySelector('a.badge-primary[href$=".pdf"], a[href$=".pdf"]');
          const snip = textOf(item.querySelector('.gs-snippet'));
          result.results.push({
            index: result.results.length + 1,
            title,
            url: absUrl(link?.getAttribute('href')),
            pdfUrl: absUrl(pdfEl?.getAttribute('href')),
            snippet: clip(snip, 360) || undefined,
            openAccess: true,
          });
          if (result.results.length >= OPTS.maxResults) break;
        }
      } else if (aclIdM || document.querySelector('h2#title')) {
        result.kind = 'paper';
        if (aclIdM) result.identifiers.acl = aclIdM[1];
        const t = textOf(document.querySelector('h2#title'));
        if (t) result.title = t;
        const authors = uniq([...document.querySelectorAll('p.lead a')].map(textOf));
        if (authors.length) result.authors = authors;
        const abs = textOf(document.querySelector('div.acl-abstract span, .card-body.acl-abstract'));
        if (abs) result.abstract = abs.replace(/^Abstract\\s*/i, '');
        const bibPre = document.querySelector('pre#citeBibtexContent, pre#bibtex');
        if (bibPre && bibPre.textContent?.trim()) result.citation.bibtex = bibPre.textContent.trim();
        const pdfLink = document.querySelector('a.btn-primary[href$=".pdf"], a[href$=".pdf"]');
        result.access = {
          status: 'open_access',
          pdfUrl: absUrl(pdfLink?.getAttribute('href')) || (result.identifiers.acl ? 'https://aclanthology.org/' + result.identifiers.acl + '.pdf' : undefined),
        };
        if (result.identifiers.acl) result.citation.bibtexUrl = 'https://aclanthology.org/' + result.identifiers.acl + '.bib';
        for (const link of document.querySelectorAll('.acl-paper-link-block a[href]')) {
          const u = absUrl(link.getAttribute('href'));
          const lbl = clean(textOf(link));
          if (u && lbl && !/pdf|bib/i.test(lbl)) result.supplementaryLinks.push({ label: lbl, url: u });
        }
      }
    } else if (site === 'pubmed') {
      const pmidM = pathname.match(/^\\/(\\d+)\\/?$/);
      if (pmidM) {
        result.kind = 'paper';
        result.identifiers.pmid = pmidM[1];
        const t = textOf(document.querySelector('h1.heading-title'));
        if (t) result.title = t;
        const authors = uniq([...document.querySelectorAll('.authors-list .authors-list-item a.full-name')].map(textOf));
        if (authors.length) result.authors = authors;
        const abs = textOf(document.querySelector('#eng-abstract, .abstract-content.selected'));
        if (abs) result.abstract = abs;
        const pmcEl = document.querySelector('span.identifier.pmc a');
        if (pmcEl) {
          const pmcId = clean(textOf(pmcEl)).match(/PMC\\d+/i)?.[0]?.toUpperCase();
          if (pmcId) {
            result.identifiers.pmcid = pmcId;
            result.access.htmlUrl = 'https://pmc.ncbi.nlm.nih.gov/articles/' + pmcId + '/';
            result.access.pdfUrl = 'https://pmc.ncbi.nlm.nih.gov/articles/' + pmcId + '/pdf/';
          }
        }
        const doiText = textOf(document.querySelector('span.citation-doi'));
        if (doiText && !result.identifiers.doi) result.identifiers.doi = cleanDoi(doiText);
        const mesh = uniq([...document.querySelectorAll('#mesh-terms .keyword-actions-trigger')].map(textOf));
        if (mesh.length) result.keywords = uniq([...result.keywords, ...mesh]).slice(0, 30);
        const extLinks = [];
        for (const a of document.querySelectorAll('.full-text-links-list a.link-item[href]')) {
          const u = absUrl(a.getAttribute('href'));
          if (u) extLinks.push({ label: clean(a.getAttribute('title') || textOf(a) || 'Full text'), url: u });
        }
        if (extLinks.length) result.access.externalLinks = extLinks.slice(0, 8);
        result.access.status = result.identifiers.pmcid ? 'open_access' : 'external_only';
      } else {
        const items = firstMatchSet('article.full-docsum', '.search-result-item');
        if (location.search.includes('term=') || items.length) result.kind = 'search';
        for (const item of items) {
          const link = item.querySelector('a.docsum-title');
          const title = clean(textOf(link));
          if (!title) continue;
          const authors = clean(textOf(item.querySelector('span.docsum-authors'))).split(',').map(clean).filter(Boolean);
          const cit = textOf(item.querySelector('span.docsum-journal-citation'));
          result.results.push({
            index: result.results.length + 1,
            title,
            url: absUrl(link?.getAttribute('href')),
            authors,
            venue: cit || undefined,
            year: yearFrom(cit),
            snippet: clip(textOf(item.querySelector('.full-view-snippet')), 360) || undefined,
            openAccess: Boolean(item.querySelector('span.free-resources')),
            id: clean(textOf(item.querySelector('span.docsum-pmid'))) || undefined,
          });
          if (result.results.length >= OPTS.maxResults) break;
        }
      }
    } else if (site === 'pmc') {
      const pmcM = pathname.match(/\\/(PMC\\d+)\\/?/i);
      if (pmcM) {
        result.kind = 'paper';
        result.identifiers.pmcid = pmcM[1].toUpperCase();
        const t = textOf(document.querySelector('hgroup h1, h1.content-title, main article h1, h1'));
        if (t) result.title = t;
        const authors = uniq([...document.querySelectorAll('.cg.p a, .contrib-group a, section.front-matter a[href*="term="]')].map(textOf));
        if (authors.length && !result.authors.length) result.authors = authors;
        const abs = textOf(document.querySelector('section.abstract, #abstract, div.abstract'));
        if (abs) result.abstract = abs.replace(/^Abstract\\s*/i, '');
        const pdfLink = document.querySelector('a[href*="/pdf/"], a[href$=".pdf"], a[data-ga-action*="pdf" i]');
        result.access.pdfUrl = result.access.pdfUrl || absUrl(pdfLink?.getAttribute('href'));
        result.access.htmlUrl = href;
        result.access.status = 'open_access';
        result.sections = readSectionsFrom('section.body > section, div.body > section, article section[id]', 'h2,h3,h4');
        if (OPTS.includeReferences) {
          result.references = readRefsFrom(document.querySelectorAll('section.ref-list li, #ref-list li, .ref-list-sec li'));
        }
      } else if (location.search.includes('term=') || pathname.includes('search')) {
        result.kind = 'search';
      }
    } else if (site === 'dblp') {
      const entries = firstMatchSet('ul.publ-list li.entry', 'li.entry');
      if (pathname.startsWith('/rec/') && entries.length <= 1) {
        result.kind = 'paper';
        const entry = entries[0];
        if (entry) {
          if (entry.id) {
            result.identifiers.dblp = entry.id;
            result.citation.bibtexUrl = 'https://dblp.org/rec/' + entry.id + '.bib';
          }
          const t = textOf(entry.querySelector('cite.data span.title'));
          if (t) result.title = t.replace(/\\.$/, '');
          result.authors = uniq([...entry.querySelectorAll('cite.data span[itemprop="author"] span[itemprop="name"]')].map(textOf));
          result.venue = textOf(entry.querySelector('cite.data span[itemprop="isPartOf"] span[itemprop="name"]')) || result.venue;
          result.year = textOf(entry.querySelector('cite.data span[itemprop="datePublished"]')) || result.year;
          const eeLinks = [...entry.querySelectorAll('nav.publ li.ee a[href]')].map(a => ({ label: clean(textOf(a) || 'Electronic edition'), url: absUrl(a.getAttribute('href')) })).filter(x => x.url);
          if (eeLinks.length) {
            result.access.externalLinks = eeLinks;
            const doiHref = eeLinks.find(x => /doi\\.org\\//i.test(x.url));
            if (doiHref && !result.identifiers.doi) result.identifiers.doi = cleanDoi(doiHref.url);
            const pdfHref = eeLinks.find(x => /\\.pdf($|\\?)/i.test(x.url) || /arxiv\\.org/i.test(x.url));
            if (pdfHref) result.access.pdfUrl = pdfHref.url;
          }
        }
        const bibPre = document.querySelector('pre.verbatim');
        if (bibPre && bibPre.textContent?.trim()) result.citation.bibtex = bibPre.textContent.trim();
        result.access.status = result.access.pdfUrl ? 'open_access' : 'external_only';
      } else if (entries.length) {
        result.kind = 'search';
        for (const entry of entries) {
          const title = clean(textOf(entry.querySelector('cite.data span.title'))).replace(/\\.$/, '');
          if (!title) continue;
          const authors = uniq([...entry.querySelectorAll('cite.data span[itemprop="author"] span[itemprop="name"]')].map(textOf));
          const venue = textOf(entry.querySelector('cite.data span[itemprop="isPartOf"] span[itemprop="name"]'));
          const year = textOf(entry.querySelector('cite.data span[itemprop="datePublished"]'));
          const ee = entry.querySelector('nav.publ li.ee a[href]');
          result.results.push({
            index: result.results.length + 1,
            title,
            url: entry.id ? ('https://dblp.org/rec/' + entry.id + '.html') : absUrl(ee?.getAttribute('href')),
            authors,
            venue: venue || undefined,
            year: year || undefined,
            id: entry.id || undefined,
          });
          if (result.results.length >= OPTS.maxResults) break;
        }
      }
    } else if (site === 'hotcrp') {
      if (document.querySelector('.paptitle, h2.paptitle, .revcard, .papsum')) {
        result.kind = 'paper';
        const titleEl = document.querySelector('.paptitle, h2.paptitle, h1');
        if (titleEl) result.title = textOf(titleEl);
        const absEl = document.querySelector('.papabstract, #papabstract');
        if (absEl) result.abstract = textOf(absEl);
        const pdfLink = document.querySelector('a[href*="doc.php"], a[href$=".pdf"]');
        if (pdfLink) result.access.pdfUrl = absUrl(pdfLink.getAttribute('href'));
        if (OPTS.includeReviews) {
          for (const card of document.querySelectorAll('.revcard, .cmtcard')) {
            const head = textOf(card.querySelector('.revcard-head, .cmtcard-head, h3'));
            const body = textOf(card.querySelector('.revcard-body, .cmtcard-body'));
            if (!body) continue;
            const isComment = card.classList.contains('cmtcard');
            result.reviews.push({
              kind: isComment ? 'comment' : 'official_review',
              author: clip(head, 80) || undefined,
              comment: clip(body, 2000),
            });
            if (result.reviews.length >= 16) break;
          }
        }
      }
    }

    // 4. Clean up empty collections, apply uniform field caps & enforce total character budget
    let truncated = false;
    result.title = clip(result.title, 500);
    result.authors = uniq(result.authors.map(a => clip(a, 120))).slice(0, 60);
    result.venue = clip(result.venue, 300);
    result.publisher = clip(result.publisher, 200);
    if (result.tldr) result.tldr = clip(result.tldr, 1000);
    if (result.comments) result.comments = clip(result.comments, 1000);
    result.keywords = uniq(result.keywords.map(k => clip(k, 80))).slice(0, 30);
    if (result.subjects) result.subjects = uniq(result.subjects.map(s => clip(s, 120))).slice(0, 20);
    if (result.highlights) result.highlights = result.highlights.map(h => clip(h, 300)).slice(0, 10);
    if (result.versions) result.versions = result.versions.map(v => clip(v, 200)).slice(0, 8);
    if (result.access.externalLinks) result.access.externalLinks = result.access.externalLinks.slice(0, 8);
    result.supplementaryLinks = result.supplementaryLinks.slice(0, 12);

    let budget = OPTS.maxChars;
    const takeBudget = (str, hardMax) => {
      if (!str) return '';
      const capped = hardMax && str.length > hardMax ? str.slice(0, hardMax - 1) + '…' : str;
      if (capped.length < str.length) truncated = true;
      if (budget <= 0) {
        truncated = true;
        return '';
      }
      if (capped.length > budget) {
        const sliced = budget > 1 ? capped.slice(0, budget - 1) + '…' : '';
        budget = 0;
        truncated = true;
        return sliced;
      }
      budget -= capped.length;
      return capped;
    };

    if (result.abstract) {
      result.abstract = takeBudget(result.abstract, 4000);
    }
    if (typeof result.citation.bibtex === 'string' && result.citation.bibtex) {
      const bib = takeBudget(result.citation.bibtex, 4000);
      if (bib) result.citation.bibtex = bib;
      else delete result.citation.bibtex;
    }
    if (result.sections.length) {
      for (const sec of result.sections) {
        if (!sec.text) continue;
        const nextText = takeBudget(sec.text);
        if (nextText) sec.text = nextText;
        else delete sec.text;
      }
    }
    if (result.reviews.length) {
      const keptReviews = [];
      for (const rev of result.reviews) {
        if (budget <= 0) {
          truncated = true;
          break;
        }
        const nextRev = { ...rev };
        for (const field of ['summary', 'strengths', 'weaknesses', 'questions', 'comment']) {
          if (typeof nextRev[field] === 'string' && nextRev[field]) {
            const v = takeBudget(nextRev[field]);
            if (v) nextRev[field] = v;
            else delete nextRev[field];
          }
        }
        keptReviews.push(nextRev);
      }
      result.reviews = keptReviews;
    }
    if (result.results.length) {
      const keptResults = [];
      for (const item of result.results) {
        if (budget <= 0) {
          truncated = true;
          break;
        }
        const nextItem = {
          ...item,
          title: clip(item.title, 300),
          ...(Array.isArray(item.authors) ? { authors: item.authors.map(a => clip(a, 80)).slice(0, 15) } : {}),
          ...(item.venue ? { venue: clip(item.venue, 200) } : {}),
          ...(item.snippet ? { snippet: takeBudget(item.snippet, 400) || undefined } : {}),
        };
        budget = Math.max(0, budget - nextItem.title.length - (nextItem.venue?.length || 0));
        keptResults.push(nextItem);
      }
      result.results = keptResults;
    }
    if (result.references.length) {
      const keptRefs = [];
      for (const ref of result.references) {
        const v = takeBudget(ref, 500);
        if (!v) break;
        keptRefs.push(v);
      }
      result.references = keptRefs;
    }

    const out = {
      site: result.site,
      kind: result.kind,
      url: result.url,
      ...(result.canonicalUrl ? { canonicalUrl: result.canonicalUrl } : {}),
      title: result.title,
      ...(result.authors.length ? { authors: result.authors } : {}),
      ...(result.venue ? { venue: result.venue } : {}),
      ...(result.date ? { date: result.date } : {}),
      ...(result.year ? { year: result.year } : {}),
      ...(result.publisher ? { publisher: result.publisher } : {}),
      ...(result.volume ? { volume: result.volume } : {}),
      ...(result.issue ? { issue: result.issue } : {}),
      ...(result.pages ? { pages: result.pages } : {}),
      ...(Object.keys(result.identifiers).length ? { identifiers: result.identifiers } : {}),
      ...(result.access.status !== 'unknown' || result.access.pdfUrl || result.access.htmlUrl || result.access.externalLinks?.length ? { access: result.access } : {}),
      ...(Object.keys(result.citation).filter(k => result.citation[k] !== undefined).length ? { citation: Object.fromEntries(Object.entries(result.citation).filter(([, v]) => v !== undefined)) } : {}),
      ...(result.tldr ? { tldr: result.tldr } : {}),
      ...(result.highlights?.length ? { highlights: result.highlights } : {}),
      ...(result.abstract ? { abstract: result.abstract } : {}),
      ...(result.keywords.length ? { keywords: result.keywords } : {}),
      ...(result.comments ? { comments: result.comments } : {}),
      ...(result.subjects?.length ? { subjects: result.subjects } : {}),
      ...(result.versions?.length ? { versions: result.versions } : {}),
      ...(result.decision ? { decision: result.decision } : {}),
      ...(result.supplementaryLinks.length ? { supplementaryLinks: result.supplementaryLinks.slice(0, 12) } : {}),
      ...(result.sections.length ? { sections: result.sections } : {}),
      ...(result.reviews.length ? { reviews: result.reviews } : {}),
      ...(result.references.length ? { references: result.references } : {}),
      ...(result.results.length ? { results: result.results, totalResults: result.results.length } : {}),
      ...(truncated ? { truncated: true } : {}),
    };
    return out;
  })()`;
}
