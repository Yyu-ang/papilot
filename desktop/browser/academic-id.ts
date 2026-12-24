import { BROWSER_URL_MAX } from './types.js';

export type AcademicIdentifierScheme =
  | 'doi'
  | 'arxiv'
  | 'openreview'
  | 'ieee'
  | 'acm'
  | 'acl'
  | 'pmid'
  | 'pmc'
  | 's2'
  | 'dblp'
  | 'biorxiv'
  | 'medrxiv'
  | 'ssrn'
  | 'hal'
  | 'zenodo'
  | 'orcid';

export interface ResolvedAcademicIdentifier {
  scheme: AcademicIdentifierScheme;
  id: string;
  url: string;
}

const ARXIV_OLD_ARCHIVES =
  'astro-ph|cond-mat|cs|econ|eess|gr-qc|hep-ex|hep-lat|hep-ph|hep-th|math|math-ph|nlin|nucl-ex|nucl-th|physics|q-bio|q-fin|quant-ph|stat|alg-geom|dg-ga|funct-an|q-alg|solv-int|adap-org|chao-dyn|comp-gas|patt-sol|acc-phys|ao-sci|atom-ph|bayes-an|chem-ph|cmp-lg|mtrl-th|plasm-ph|supr-con';

const ARXIV_NEW_ID =
  '(?:(?:07(?:0[4-9]|1[0-2])|(?:0[8-9]|1[0-4])(?:0[1-9]|1[0-2]))\\.\\d{4}|(?:1[5-9]|[2-9]\\d)(?:0[1-9]|1[0-2])\\.\\d{5})(?:v[1-9]\\d*)?';
const ARXIV_OLD_ID =
  `(?:${ARXIV_OLD_ARCHIVES})(?:\\.[A-Z]{2})?\\/(?:9[1-9]|0[0-7])(?:0[1-9]|1[0-2])\\d{3}(?:v[1-9]\\d*)?`;

const ARXIV_PREFIXED_RE = new RegExp(
  `^arxiv\\s*:\\s*(?:(abs|pdf|html)\\/)?(${ARXIV_NEW_ID}|${ARXIV_OLD_ID})(\\.pdf)?$`,
  'i',
);
const ARXIV_BARE_NEW_RE = new RegExp(`^(${ARXIV_NEW_ID})$`, 'i');
const ARXIV_BARE_OLD_RE = new RegExp(`^(${ARXIV_OLD_ID})$`, 'i');

const DOI_BARE_OR_PREFIXED_RE = /^(?:doi\s*:\s*)?(10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+)$/i;
const DOI_PREFIXED_LEGACY_RE = /^doi\s*:\s*(10\.\d{4,9}\/[^\s\\]+)$/i;
const DOI_ARXIV_RE = /^10\.48550\/arXiv\.(.+)$/i;
const DOI_ACM_RE = /^10\.1145\/(.+)$/i;

const OPENREVIEW_RE = /^openreview\s*:\s*(?:(forum|pdf)\/)?([A-Za-z0-9_-]{7,16})$/i;
const IEEE_RE = /^ieee\s*:\s*(\d{4,10})$/i;
const ACM_RE = /^acm\s*:\s*(?:10\.1145\/)?(\d{5,}(?:\.\d+)*)$/i;
const ACL_PREFIXED_RE = /^acl\s*:\s*((?:19|20)\d{2}\.[a-z0-9]+(?:-[a-z0-9]+)*\.\d+|[A-Z]\d{2}-\d{4})(\.pdf|\.bib)?$/i;
const ACL_BARE_MODERN_RE = /^((?:19|20)\d{2}\.[a-z][a-z0-9]*-[a-z0-9]+(?:-[a-z0-9]+)*\.\d+)$/;
const PMID_RE = /^pmid\s*:\s*(\d{1,9})$/i;
const PMC_RE = /^(?:pmc\s*:\s*)?PMC(\d{4,9})$/i;
const PMC_NUMERIC_PREFIXED_RE = /^pmc\s*:\s*(\d{4,9})$/i;
const S2_HEX_RE = /^s2\s*:\s*([0-9a-f]{40})$/i;
const S2_CORPUS_RE = /^(?:s2\s*:\s*)?corpusid\s*:\s*(\d{1,12})$/i;
const DBLP_RE = /^dblp\s*:\s*((?:conf|journals|books|phd|ms|reference|series|tr)(?:\/[A-Za-z0-9._-]+)+)$/i;
const RXIV_RE = /^(bio|med)rxiv\s*:\s*(?:10\.1101\/)?((?:\d{4}\.\d{2}\.\d{2}\.\d{6,8}|\d{6,8})(?:v[1-9]\d*)?)$/i;
const SSRN_RE = /^ssrn\s*:\s*(\d{4,9})$/i;
const HAL_RE = /^(?:hal\s*:\s*)?((?:hal|tel|inria|cea|inserm|pasteur|ird|cirad|cnrs|emse|lirmm|medihal)-\d{5,10}(?:v[1-9]\d*)?)$/i;
const ZENODO_RE = /^zenodo\s*:\s*(\d{4,10})$/i;
const ORCID_RE = /^(?:orcid\s*:\s*)?(\d{4}-\d{4}-\d{4}-\d{3}[\dX])$/i;

const DOT_SEGMENT_RE = /(?:^|\/)\.\.?(?:\/|$)/;

function prenormalizeToken(raw: string): string {
  let token = raw.trim();
  if (!token || token.length > BROWSER_URL_MAX || /[\u0000-\u001f\u007f]/.test(token)) return '';
  if ((token.startsWith('<') && token.endsWith('>')) || (token.startsWith('[') && token.endsWith(']'))) {
    token = token.slice(1, -1).trim();
  }
  // Strip one trailing sentence punctuation char copied from prose without touching balanced parens.
  if (token.length > 2 && /[.,;]$/.test(token) && !/\.\.$/.test(token)) {
    token = token.slice(0, -1).trim();
  }
  return token;
}

function hasUnsafePathSegments(value: string): boolean {
  return value.includes('\\') || DOT_SEGMENT_RE.test(value) || value.includes('//') || value.endsWith('/');
}

function encodeDoiPath(doi: string): string {
  return doi
    .split('/')
    .map(segment =>
      segment
        .replace(/%/g, '%25')
        .replace(/#/g, '%23')
        .replace(/\?/g, '%3F')
        .replace(/[<>"`{}|^\\]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')),
    )
    .join('/');
}

function canonicalizeArxivId(raw: string): string {
  const cleaned = raw.replace(/^arxiv:/i, '');
  if (cleaned.includes('/')) {
    const [prefix, rest] = cleaned.split('/', 2);
    const [archive, sub] = prefix!.split('.', 2);
    const canonPrefix = sub ? `${archive!.toLowerCase()}.${sub.toUpperCase()}` : archive!.toLowerCase();
    return `${canonPrefix}/${rest!.replace(/V(\d+)$/i, 'v$1')}`;
  }
  return cleaned.replace(/V(\d+)$/i, 'v$1');
}

function canonicalizeAclId(raw: string): string {
  // Legacy ACL IDs (e.g. P19-1001) use uppercase prefix; modern IDs (2024.acl-long.1) are lowercase.
  return /^[A-Za-z]\d{2}-\d{4}$/.test(raw) ? raw.toUpperCase() : raw.toLowerCase();
}

function isValidOrcidChecksum(id: string): boolean {
  const digits = id.replace(/-/g, '').toUpperCase();
  if (digits.length !== 16) return false;
  let total = 0;
  for (let i = 0; i < 15; i += 1) {
    const digit = Number(digits[i]);
    if (!Number.isInteger(digit)) return false;
    total = (total + digit) * 2;
  }
  const remainder = total % 11;
  const result = (12 - remainder) % 11;
  const expected = result === 10 ? 'X' : String(result);
  return digits[15] === expected;
}

function canonicalArxivUrl(id: string, view?: string, dotPdf?: string): string {
  const mode = dotPdf ? 'pdf' : (view?.toLowerCase() || 'abs');
  if (mode === 'pdf') return `https://arxiv.org/pdf/${id}`;
  if (mode === 'html') return `https://arxiv.org/html/${id}`;
  return `https://arxiv.org/abs/${id}`;
}

function resolveDoi(doi: string): ResolvedAcademicIdentifier | null {
  if (hasUnsafePathSegments(doi)) return null;
  const arxivMatch = DOI_ARXIV_RE.exec(doi);
  if (arxivMatch) {
    const arxivId = canonicalizeArxivId(arxivMatch[1]!);
    if (ARXIV_BARE_NEW_RE.test(arxivId) || ARXIV_BARE_OLD_RE.test(arxivId)) {
      return { scheme: 'arxiv', id: arxivId, url: `https://arxiv.org/abs/${arxivId}` };
    }
  }
  const acmMatch = DOI_ACM_RE.exec(doi);
  if (acmMatch) {
    return { scheme: 'doi', id: doi, url: `https://dl.acm.org/doi/${encodeDoiPath(doi)}` };
  }
  return { scheme: 'doi', id: doi, url: `https://doi.org/${encodeDoiPath(doi)}` };
}

/**
 * Resolves an academic identifier (DOI, arXiv, OpenReview, IEEE, ACM, ACL,
 * PMID, PMC, Semantic Scholar, DBLP, bioRxiv/medRxiv, SSRN, HAL, Zenodo, ORCID)
 * directly to its canonical HTTPS URL without manual URL assembly.
 *
 * Returns null for ordinary URLs, hostnames, unsafe traversal strings, and
 * free-text search queries.
 */
export function resolveAcademicIdentifier(raw: string): ResolvedAcademicIdentifier | null {
  const token = prenormalizeToken(raw);
  if (!token) return null;

  // Reject anything that looks like an explicit URL with `://`.
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(token)) return null;

  const arxivPrefixed = ARXIV_PREFIXED_RE.exec(token);
  if (arxivPrefixed) {
    const [, view, rawId, dotPdf] = arxivPrefixed;
    const id = canonicalizeArxivId(rawId!);
    return { scheme: 'arxiv', id, url: canonicalArxivUrl(id, view, dotPdf) };
  }

  const arxivNew = ARXIV_BARE_NEW_RE.exec(token);
  if (arxivNew) {
    const id = canonicalizeArxivId(arxivNew[1]!);
    return { scheme: 'arxiv', id, url: `https://arxiv.org/abs/${id}` };
  }

  const arxivOld = ARXIV_BARE_OLD_RE.exec(token);
  if (arxivOld) {
    const id = canonicalizeArxivId(arxivOld[1]!);
    return { scheme: 'arxiv', id, url: `https://arxiv.org/abs/${id}` };
  }

  const doiMatch = DOI_BARE_OR_PREFIXED_RE.exec(token) ?? DOI_PREFIXED_LEGACY_RE.exec(token);
  if (doiMatch) {
    return resolveDoi(doiMatch[1]!);
  }

  const openreview = OPENREVIEW_RE.exec(token);
  if (openreview) {
    const kind = openreview[1]?.toLowerCase() === 'pdf' ? 'pdf' : 'forum';
    const id = openreview[2]!;
    return { scheme: 'openreview', id, url: `https://openreview.net/${kind}?id=${encodeURIComponent(id)}` };
  }

  const ieee = IEEE_RE.exec(token);
  if (ieee) {
    const id = ieee[1]!;
    return { scheme: 'ieee', id, url: `https://ieeexplore.ieee.org/document/${id}` };
  }

  const acm = ACM_RE.exec(token);
  if (acm) {
    const suffix = acm[1]!;
    if (hasUnsafePathSegments(suffix)) return null;
    return { scheme: 'acm', id: `10.1145/${suffix}`, url: `https://dl.acm.org/doi/10.1145/${encodeDoiPath(suffix)}` };
  }

  const aclPrefixed = ACL_PREFIXED_RE.exec(token);
  if (aclPrefixed) {
    const id = canonicalizeAclId(aclPrefixed[1]!);
    const ext = aclPrefixed[2]?.toLowerCase() || '';
    return {
      scheme: 'acl',
      id,
      url: ext ? `https://aclanthology.org/${id}${ext}` : `https://aclanthology.org/${id}/`,
    };
  }

  const aclBare = ACL_BARE_MODERN_RE.exec(token);
  if (aclBare) {
    const id = canonicalizeAclId(aclBare[1]!);
    return { scheme: 'acl', id, url: `https://aclanthology.org/${id}/` };
  }

  const pmid = PMID_RE.exec(token);
  if (pmid) {
    const id = pmid[1]!;
    return { scheme: 'pmid', id, url: `https://pubmed.ncbi.nlm.nih.gov/${id}/` };
  }

  const pmc = PMC_RE.exec(token) ?? PMC_NUMERIC_PREFIXED_RE.exec(token);
  if (pmc) {
    const id = `PMC${pmc[1]!}`;
    return { scheme: 'pmc', id, url: `https://pmc.ncbi.nlm.nih.gov/articles/${id}/` };
  }

  const s2Hex = S2_HEX_RE.exec(token);
  if (s2Hex) {
    const id = s2Hex[1]!.toLowerCase();
    return { scheme: 's2', id, url: `https://www.semanticscholar.org/paper/${id}` };
  }

  const s2Corpus = S2_CORPUS_RE.exec(token);
  if (s2Corpus) {
    const id = `CorpusID:${s2Corpus[1]!}`;
    return { scheme: 's2', id, url: `https://api.semanticscholar.org/${id}` };
  }

  const dblp = DBLP_RE.exec(token);
  if (dblp) {
    const rawKey = dblp[1]!;
    const extM = rawKey.match(/(\.(?:bib|html|xml|ris))$/i);
    const key = extM ? rawKey.slice(0, -extM[1]!.length) : rawKey;
    if (!key || key.endsWith('/') || hasUnsafePathSegments(key)) return null;
    const ext = extM ? extM[1]!.toLowerCase() : '.html';
    return { scheme: 'dblp', id: key, url: `https://dblp.org/rec/${key}${ext}` };
  }

  const rxiv = RXIV_RE.exec(token);
  if (rxiv) {
    const kind = rxiv[1]!.toLowerCase() === 'med' ? 'medrxiv' : 'biorxiv';
    const id = rxiv[2]!.toLowerCase();
    return { scheme: kind, id: `10.1101/${id}`, url: `https://www.${kind}.org/content/10.1101/${id}` };
  }

  const ssrn = SSRN_RE.exec(token);
  if (ssrn) {
    const id = ssrn[1]!;
    return { scheme: 'ssrn', id, url: `https://papers.ssrn.com/sol3/papers.cfm?abstract_id=${id}` };
  }

  const hal = HAL_RE.exec(token);
  if (hal) {
    const id = hal[1]!.toLowerCase();
    return { scheme: 'hal', id, url: `https://hal.science/${id}` };
  }

  const zenodo = ZENODO_RE.exec(token);
  if (zenodo) {
    const id = zenodo[1]!;
    return { scheme: 'zenodo', id, url: `https://zenodo.org/records/${id}` };
  }

  const orcid = ORCID_RE.exec(token);
  if (orcid && isValidOrcidChecksum(orcid[1]!)) {
    const id = orcid[1]!.toUpperCase();
    return { scheme: 'orcid', id, url: `https://orcid.org/${id}` };
  }

  return null;
}
