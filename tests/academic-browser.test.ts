import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveAcademicIdentifier } from '../desktop/browser/academic-id.ts';
import {
  buildAcademicReaderScript,
  detectAcademicSite,
  extractBalancedJsonAfter,
} from '../desktop/browser/academic-reader.ts';
import { normalizeBrowserAddress } from '../desktop/browser/url.ts';
import { BrowserProtocolError, validateBrowserOperation } from '../desktop/browser/protocol.ts';
import { formatBrowserSuccess } from '../src/server/writer/browser-client.ts';
import {
  buildBrowserPdfSearchDraft,
  buildElementResource,
  buildPaperResource,
  buildRebuttalResource,
  classifyBrowserUrl,
} from '../src/web/browser-workflows.ts';
import { BrowserResourceDraft } from '../src/web/browser-resource-draft.ts';
import { formatBrowserResourcesPrompt, parseBrowserResources } from '../src/server/browser-resources.ts';
import { PaperTools } from '../src/server/paper-tools.ts';

test('resolveAcademicIdentifier resolves all major academic IDs directly to canonical HTTPS URLs', () => {
  // DOI (bare, prefixed, wrapped, trailing punctuation, special suffix chars, shortcuts)
  assert.equal(resolveAcademicIdentifier('10.1038/s41586-021-03819-2')?.url, 'https://doi.org/10.1038/s41586-021-03819-2');
  assert.equal(resolveAcademicIdentifier('doi: 10.1038/s41586-021-03819-2.')?.url, 'https://doi.org/10.1038/s41586-021-03819-2');
  assert.equal(resolveAcademicIdentifier('<10.1145/3292500.3330919>')?.url, 'https://dl.acm.org/doi/10.1145/3292500.3330919');
  assert.equal(resolveAcademicIdentifier('10.48550/arXiv.1706.03762')?.url, 'https://arxiv.org/abs/1706.03762');
  assert.equal(resolveAcademicIdentifier('10.1101/2024.01.01.573800')?.url, 'https://doi.org/10.1101/2024.01.01.573800');
  assert.equal(resolveAcademicIdentifier('doi:10.1002/1234#sec?q=1')?.url, 'https://doi.org/10.1002/1234%23sec%3Fq=1');

  // arXiv (new, old with ccTLD-like subcategory, prefixed abs/pdf/html/.pdf)
  assert.equal(resolveAcademicIdentifier('2312.00752')?.url, 'https://arxiv.org/abs/2312.00752');
  assert.equal(resolveAcademicIdentifier('2312.00752v2')?.url, 'https://arxiv.org/abs/2312.00752v2');
  assert.equal(resolveAcademicIdentifier('0706.0001')?.url, 'https://arxiv.org/abs/0706.0001');
  assert.equal(resolveAcademicIdentifier('arXiv: 2312.00752')?.url, 'https://arxiv.org/abs/2312.00752');
  assert.equal(resolveAcademicIdentifier('arxiv:pdf/2312.00752')?.url, 'https://arxiv.org/pdf/2312.00752');
  assert.equal(resolveAcademicIdentifier('arxiv:html/2312.00752')?.url, 'https://arxiv.org/html/2312.00752');
  assert.equal(resolveAcademicIdentifier('arxiv:2312.00752.pdf')?.url, 'https://arxiv.org/pdf/2312.00752');
  assert.equal(resolveAcademicIdentifier('hep-th/9901001')?.url, 'https://arxiv.org/abs/hep-th/9901001');
  assert.equal(resolveAcademicIdentifier('math.GT/0309136')?.url, 'https://arxiv.org/abs/math.GT/0309136');
  assert.equal(resolveAcademicIdentifier('cs.CL/0101001v1')?.url, 'https://arxiv.org/abs/cs.CL/0101001v1');
  // Critical: normalizeBrowserAddress resolves math.GT/0309136 to arXiv, NOT https://math.gt/...
  assert.equal(normalizeBrowserAddress('math.GT/0309136'), 'https://arxiv.org/abs/math.GT/0309136');
  assert.equal(normalizeBrowserAddress('10.1145/3290605.3300233'), 'https://dl.acm.org/doi/10.1145/3290605.3300233');

  // OpenReview (v2 alphanumeric + legacy hyphen/underscore)
  assert.equal(resolveAcademicIdentifier('openreview:rJTutzbA-')?.url, 'https://openreview.net/forum?id=rJTutzbA-');
  assert.equal(resolveAcademicIdentifier('openreview:pdf/aCgLmfhIy_f')?.url, 'https://openreview.net/pdf?id=aCgLmfhIy_f');

  // IEEE, ACM, ACL Anthology
  assert.equal(resolveAcademicIdentifier('ieee:10123456')?.url, 'https://ieeexplore.ieee.org/document/10123456');
  assert.equal(resolveAcademicIdentifier('acm:3290605.3300233')?.url, 'https://dl.acm.org/doi/10.1145/3290605.3300233');
  assert.equal(resolveAcademicIdentifier('acl:2024.acl-long.1')?.url, 'https://aclanthology.org/2024.acl-long.1/');
  assert.equal(resolveAcademicIdentifier('acl:2024.acl-long.1.bib')?.url, 'https://aclanthology.org/2024.acl-long.1.bib');
  assert.equal(resolveAcademicIdentifier('acl:P19-1001.pdf')?.url, 'https://aclanthology.org/P19-1001.pdf');
  assert.equal(resolveAcademicIdentifier('acl:p19-1001.pdf')?.url, 'https://aclanthology.org/P19-1001.pdf');
  assert.equal(resolveAcademicIdentifier('acl:2024.ACL-LONG.1')?.url, 'https://aclanthology.org/2024.acl-long.1/');
  assert.equal(resolveAcademicIdentifier('2024.acl-long.1')?.url, 'https://aclanthology.org/2024.acl-long.1/');
  assert.equal(resolveAcademicIdentifier('2312.00752V2')?.url, 'https://arxiv.org/abs/2312.00752v2');
  assert.equal(resolveAcademicIdentifier('CS.cl/0101001V1')?.url, 'https://arxiv.org/abs/cs.CL/0101001v1');
  assert.equal(resolveAcademicIdentifier('biorxiv:2024.01.01.573800V1')?.url, 'https://www.biorxiv.org/content/10.1101/2024.01.01.573800v1');
  assert.equal(resolveAcademicIdentifier('dblp:conf/nips/VaswaniSPUJGKP17.xml')?.url, 'https://dblp.org/rec/conf/nips/VaswaniSPUJGKP17.xml');

  // PubMed, PMC, Semantic Scholar, DBLP, bioRxiv/medRxiv, SSRN, HAL, Zenodo, ORCID
  assert.equal(resolveAcademicIdentifier('PMID: 33057194')?.url, 'https://pubmed.ncbi.nlm.nih.gov/33057194/');
  assert.equal(resolveAcademicIdentifier('PMC7580340')?.url, 'https://pmc.ncbi.nlm.nih.gov/articles/PMC7580340/');
  assert.equal(resolveAcademicIdentifier('pmc:7580340')?.url, 'https://pmc.ncbi.nlm.nih.gov/articles/PMC7580340/');
  assert.equal(
    resolveAcademicIdentifier('s2:204e3073870fae3d05bcbc2f6a8e263d9b72e776')?.url,
    'https://www.semanticscholar.org/paper/204e3073870fae3d05bcbc2f6a8e263d9b72e776',
  );
  assert.equal(resolveAcademicIdentifier('CorpusId:13756489')?.url, 'https://api.semanticscholar.org/CorpusID:13756489');
  assert.equal(
    resolveAcademicIdentifier('dblp:conf/nips/VaswaniSPUJGKP17')?.url,
    'https://dblp.org/rec/conf/nips/VaswaniSPUJGKP17.html',
  );
  assert.equal(
    resolveAcademicIdentifier('dblp:conf/nips/VaswaniSPUJGKP17.bib')?.url,
    'https://dblp.org/rec/conf/nips/VaswaniSPUJGKP17.bib',
  );
  assert.equal(resolveAcademicIdentifier('biorxiv:2024.01.01.573800v1')?.url, 'https://www.biorxiv.org/content/10.1101/2024.01.01.573800v1');
  assert.equal(resolveAcademicIdentifier('medrxiv:2024.02.02.24302000')?.url, 'https://www.medrxiv.org/content/10.1101/2024.02.02.24302000');
  assert.equal(resolveAcademicIdentifier('ssrn:3950000')?.url, 'https://papers.ssrn.com/sol3/papers.cfm?abstract_id=3950000');
  assert.equal(resolveAcademicIdentifier('hal-01234567v2')?.url, 'https://hal.science/hal-01234567v2');
  assert.equal(resolveAcademicIdentifier('zenodo:1234567')?.url, 'https://zenodo.org/records/1234567');
  assert.equal(resolveAcademicIdentifier('0000-0002-1825-0097')?.url, 'https://orcid.org/0000-0002-1825-0097');
  assert.equal(resolveAcademicIdentifier('orcid:0000-0001-5109-3700')?.url, 'https://orcid.org/0000-0001-5109-3700');
});

test('resolveAcademicIdentifier rejects false positives cleanly', () => {
  assert.equal(resolveAcademicIdentifier('10.0.0.1/admin'), null);
  assert.equal(resolveAcademicIdentifier('1234.5678'), null); // invalid month 34
  assert.equal(resolveAcademicIdentifier('1501.0001'), null); // post-2015 requires 5 digits
  assert.equal(resolveAcademicIdentifier('P19-1001'), null); // legacy ACL requires acl: prefix
  assert.equal(resolveAcademicIdentifier('204e3073870fae3d05bcbc2f6a8e263d9b72e776'), null); // bare git SHA
  assert.equal(resolveAcademicIdentifier('0000-0002-1825-0098'), null); // invalid ORCID checksum
  assert.equal(resolveAcademicIdentifier('randomword/9901001'), null); // non-arXiv archive prefix
  assert.equal(resolveAcademicIdentifier('10123456'), null); // bare integer
  assert.equal(resolveAcademicIdentifier('10.1145/../../etc/passwd'), null); // dot-segment traversal
  assert.equal(resolveAcademicIdentifier('10.1145/foo\\bar'), null); // backslash in DOI
  assert.equal(resolveAcademicIdentifier('10.1145/foo//bar'), null); // empty path segment
  assert.equal(resolveAcademicIdentifier('10.1145/3290605\x00bad'), null); // control char
  assert.equal(resolveAcademicIdentifier('dblp:conf/../secret'), null); // DBLP traversal
  assert.equal(resolveAcademicIdentifier('acm:not-an-id'), null); // invalid ACM suffix
  assert.equal(resolveAcademicIdentifier('Transformer: Attention Is All You Need'), null);
  assert.equal(resolveAcademicIdentifier('https://arxiv.org/abs/2312.00752'), null);
  assert.equal(normalizeBrowserAddress('10.0.0.1/admin'), 'https://10.0.0.1/admin');
});

test('detectAcademicSite classifies all 11+ academic domains accurately', () => {
  assert.equal(detectAcademicSite('https://dl.acm.org/doi/10.1145/123'), 'acm');
  assert.equal(detectAcademicSite('https://ieeexplore.ieee.org/document/10123456'), 'ieee');
  assert.equal(detectAcademicSite('https://arxiv.org/abs/2312.00752'), 'arxiv');
  assert.equal(detectAcademicSite('https://openreview.net/forum?id=abc1234567'), 'openreview');
  assert.equal(detectAcademicSite('https://scholar.google.com/scholar?q=llm'), 'google_scholar');
  assert.equal(detectAcademicSite('https://scholar.google.co.uk/scholar?q=llm'), 'google_scholar');
  assert.equal(detectAcademicSite('https://scholar.google.evil.com/scholar?q=llm'), 'generic');
  assert.equal(detectAcademicSite('https://www.semanticscholar.org/paper/abc'), 'semantic_scholar');
  assert.equal(detectAcademicSite('https://link.springer.com/article/10.1007/s1'), 'springer');
  assert.equal(detectAcademicSite('https://www.nature.com/articles/s41586-021-03819-2'), 'nature');
  assert.equal(detectAcademicSite('https://www.sciencedirect.com/science/article/pii/S000437022400001X'), 'sciencedirect');
  assert.equal(detectAcademicSite('https://aclanthology.org/2024.acl-long.1/'), 'acl_anthology');
  assert.equal(detectAcademicSite('https://pubmed.ncbi.nlm.nih.gov/33057194/'), 'pubmed');
  assert.equal(detectAcademicSite('https://pmc.ncbi.nlm.nih.gov/articles/PMC7580340/'), 'pmc');
  assert.equal(detectAcademicSite('https://www.ncbi.nlm.nih.gov/pmc/articles/PMC7580340/'), 'pmc');
  assert.equal(detectAcademicSite('https://www.ncbi.nlm.nih.gov/gene?q=/pmc/'), 'generic');
  assert.equal(detectAcademicSite('https://dblp.org/rec/conf/nips/VaswaniSPUJGKP17.html'), 'dblp');
  assert.equal(detectAcademicSite('https://example.org/paper'), 'generic');
});

test('extractBalancedJsonAfter safely parses inline script metadata with braces inside strings', () => {
  const script = `
    var foo = 1;
    xplGlobal.document.metadata={"articleNumber":"10123456","title":"A {Bracketed}; Title with \\"quotes\\"","userInfo":{"subscribedContent":true}};
    var bar = 2;
  `;
  const parsed = extractBalancedJsonAfter(script, 'xplGlobal.document.metadata=') as any;
  assert.equal(parsed?.articleNumber, '10123456');
  assert.equal(parsed?.title, 'A {Bracketed}; Title with "quotes"');
  assert.equal(parsed?.userInfo?.subscribedContent, true);
  assert.equal(extractBalancedJsonAfter('no marker here', 'xplGlobal.document.metadata='), null);
});

test('buildAcademicReaderScript emits valid JS and academic_snapshot protocol + formatter work cleanly', () => {
  const code = buildAcademicReaderScript({ includeFullText: true, includeReviews: true, includeReferences: true, sectionQuery: 'method' });
  // Must compile cleanly as JS without syntax errors.
  assert.doesNotThrow(() => new Function(code));

  assert.deepEqual(
    validateBrowserOperation({ operation: 'academic_snapshot', includeFullText: true, sectionQuery: 'experiments', maxResults: 10, maxChars: 500 }),
    { operation: 'academic_snapshot', includeFullText: true, sectionQuery: 'experiments', maxResults: 10, maxChars: 500 },
  );
  assert.throws(
    () => validateBrowserOperation({ operation: 'academic_snapshot', maxChars: 100 }),
    (err: unknown) => err instanceof BrowserProtocolError && err.code === 'INVALID_REQUEST',
  );
  assert.throws(
    () => validateBrowserOperation({ operation: 'academic_snapshot', maxResults: 999 }),
    (err: unknown) => err instanceof BrowserProtocolError && err.code === 'INVALID_REQUEST',
  );

  const formatted = formatBrowserSuccess({
    ok: true,
    operation: 'academic_snapshot',
    tabId: 'tab-1',
    data: {
      site: 'openreview',
      kind: 'paper',
      url: 'https://openreview.net/forum?id=abc1234567',
      title: 'Attention Is All You Need',
      authors: ['A. Vaswani', 'N. Shazeer'],
      venue: 'NeurIPS',
      publisher: 'Curran Associates',
      year: '2017',
      decision: 'Accept (Oral)',
      identifiers: { openreview: 'abc1234567', doi: '10.48550/arXiv.1706.03762' },
      access: { status: 'open_access', pdfUrl: 'https://openreview.net/pdf?id=abc1234567' },
      citation: { bibtex: '@inproceedings{vaswani2017}' },
      tldr: 'Pure attention replaces recurrence.',
      abstract: 'The dominant sequence transduction models...',
      reviews: [{
        kind: 'official_review',
        author: 'Reviewer_1',
        rating: '8: Accept',
        confidence: '4: Confident',
        strengths: 'Clear architecture.',
        weaknesses: 'Memory scales quadratically.',
      }],
    },
  });
  assert.match(formatted.text, /Academic snapshot \[openreview · paper\] — Attention Is All You Need/);
  assert.match(formatted.text, /Published: NeurIPS · Curran Associates · 2017/);
  assert.match(formatted.text, /Decision: Accept \(Oral\)/);
  assert.match(formatted.text, /status=open_access \| pdf=https:\/\/openreview\.net\/pdf\?id=abc1234567/);
  assert.match(formatted.text, /Reviewer_1 · rating=8: Accept · confidence=4: Confident/);
  assert.match(formatted.text, /Weaknesses: Memory scales quadratically\./);

  const searchFormatted = formatBrowserSuccess({
    ok: true,
    operation: 'academic_snapshot',
    tabId: 'tab-2',
    data: {
      site: 'google_scholar',
      kind: 'search',
      url: 'https://scholar.google.com/scholar?q=attention',
      title: 'Google Scholar',
      results: [{
        index: 1,
        title: 'Attention Is All You Need',
        authors: ['A1', 'A2', 'A3', 'A4', 'A5'],
        year: '2017',
        citedBy: 150000,
        citedByUrl: 'https://scholar.google.com/scholar?cites=99999',
        id: 'cid123',
      }],
    },
  });
  assert.match(searchFormatted.text, /A1, A2, A3, A4, et al\./);
  assert.match(searchFormatted.text, /id=cid123/);
  assert.match(searchFormatted.text, /Cited by URL: https:\/\/scholar\.google\.com\/scholar\?cites=99999/);
});

test('browser-workflows classifies URLs and builds first-class BrowserResource captures and PDF drafts', () => {
  assert.equal(classifyBrowserUrl('https://openreview.net/forum?id=abc1234567'), 'review');
  assert.equal(classifyBrowserUrl('https://sosp25.hotcrp.com/paper/42'), 'review');
  assert.equal(classifyBrowserUrl('https://dl.acm.org/doi/10.1145/3292500.3330919'), 'academic');
  assert.equal(classifyBrowserUrl('https://arxiv.org/abs/2312.00752'), 'academic');
  assert.equal(classifyBrowserUrl('https://example.org/blog'), 'web');
  assert.equal(classifyBrowserUrl('javascript:alert(1)'), null);
  assert.equal(classifyBrowserUrl(''), null);

  const rebuttal = buildRebuttalResource({
    site: 'openreview',
    kind: 'paper',
    url: 'https://openreview.net/forum?id=abc1234567',
    title: 'Sparse MoE Routing',
    venue: 'ICLR 2025',
    decision: 'Accept (Poster)',
    truncated: true,
    reviews: [{
      kind: 'official_review',
      author: 'Reviewer_X9k2',
      rating: '8: accept',
      confidence: '4: confident',
      scores: { soundness: '3 good' },
      strengths: 'Clear analysis.',
      weaknesses: 'Missing ablation.',
      questions: 'How sensitive is top-k?',
    }],
  }, { tabId: 'tab-or', favicon: 'https://openreview.net/favicon.ico' });
  assert.equal(rebuttal.resource.kind, 'reviews');
  assert.equal(rebuttal.resource.tabId, 'tab-or');
  assert.equal(rebuttal.resource.host, 'openreview.net');
  assert.match(rebuttal.resource.badge || '', /OpenReview · 1 review/);
  assert.equal(rebuttal.resource.meta?.reviewCount, 1);
  assert.equal(rebuttal.resource.meta?.decision, 'Accept (Poster)');
  assert.doesNotMatch(rebuttal.instruction || '', /<browser-capture/);
  assert.match(rebuttal.resource.content || '', /Reviewer_X9k2/);
  assert.match(rebuttal.resource.content || '', /Weaknesses: Missing ablation\./);
  assert.match(rebuttal.resource.content || '', /Questions: How sensitive is top-k\?/);
  assert.match(rebuttal.resource.content || '', /truncated/);

  const paper = buildPaperResource({
    site: 'acl_anthology',
    kind: 'paper',
    url: 'https://aclanthology.org/2024.acl-long.1/',
    title: 'Structured Discourse Parsing',
    authors: Array.from({ length: 14 }, (_, i) => `Author ${i + 1}`),
    venue: 'ACL',
    year: '2024',
    identifiers: { acl: '2024.acl-long.1', doi: '10.18653/v1/2024.acl-long.1' },
    access: { status: 'open_access', pdfUrl: 'https://aclanthology.org/2024.acl-long.1.pdf' },
    citation: { bibtex: '@inproceedings{zhang2024}' },
    abstract: 'We parse discourse trees accurately.',
  }, { tabId: 'tab-acl' });
  assert.equal(paper.resource.kind, 'paper');
  assert.equal(paper.resource.badge, 'ACL Anthology');
  assert.equal(paper.resource.meta?.doi, '10.18653/v1/2024.acl-long.1');
  assert.equal(paper.resource.meta?.authors?.length, 12);
  assert.match(paper.resource.content || '', /@inproceedings\{zhang2024\}/);
  assert.doesNotMatch(paper.instruction || '', /<browser-capture/);

  const element = buildElementResource({
    kind: 'figure',
    title: 'Figure 3: Multi-scale architecture',
    url: 'https://arxiv.org/html/2401.12345',
    host: 'arxiv.org',
    site: 'arxiv',
    tabId: 'tab-fig',
    badge: 'Figure',
    subtitle: 'arxiv.org · 640×380 · arXiv:2401.12345',
    excerpt: 'Multi-scale architecture overview.',
    content: 'Caption: Figure 3: Multi-scale architecture',
    pngData: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    imageWidth: 640,
    imageHeight: 380,
    meta: {
      arxiv: '2401.12345',
      tagName: 'figure',
      caption: 'Figure 3: Multi-scale architecture',
      dimensions: { width: 640, height: 380 },
    },
  });
  assert.equal(element.resource.kind, 'figure');
  assert.equal(element.instruction, undefined);
  assert.equal(element.pngFilename, 'Figure-3-Multi-scale-architecture.png');
  assert.equal(element.pngData?.byteLength, 8);

  const pdfSearch = buildBrowserPdfSearchDraft([
    { key: 'smith2024', title: 'Attention Scales', about: 'Smith et al., 2024', landing: 'https://doi.org/10.1145/12345' },
  ]);
  assert.match(pdfSearch, /browserDownloadId/);
  assert.match(pdfSearch, /switch_tab/);
  assert.match(pdfSearch, /- smith2024: Attention Scales \(Smith et al\., 2024\) https:\/\/doi\.org\/10\.1145\/12345/);
});

test('parseBrowserResources and formatBrowserResourcesPrompt validate untrusted payloads and escape fences', () => {
  const validId = '00000000-0000-4000-8000-000000000001';
  const parsed = parseBrowserResources([{
    id: 'br-fig-123456',
    kind: 'figure',
    title: 'Fig. 1\u202e Architecture',
    url: 'https://arxiv.org/html/2401.12345',
    host: 'spoofed.nature.com',
    favicon: 'javascript:alert(1)',
    imageAttachmentId: validId,
    content: 'Contains ```triple``` ticks inside page text',
    meta: {
      doi: '10.1145/12345',
      imgSrc: 'javascript:bad()',
      dimensions: { width: 640, height: 380 },
    },
    capturedAt: 1700000000000,
  }]);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]!.host, 'arxiv.org', 'server must derive host from validated URL rather than trusting client host');
  assert.equal(parsed[0]!.favicon, undefined);
  assert.equal(parsed[0]!.meta?.imgSrc, undefined);
  assert.equal(parsed[0]!.title, 'Fig. 1 Architecture');

  const prompt = formatBrowserResourcesPrompt(
    [{
      ...parsed[0]!,
      image: { id: validId, projectId: 'paper', name: 'fig1.png', size: 1200, mime: 'image/png' },
    }],
    file => `/tmp/attachments/${file.id}.png`,
  );
  assert.match(prompt, /untrusted webpage reference material/);
  assert.match(prompt, /Captured image \(640×380\): \/tmp\/attachments\/00000000-0000-4000-8000-000000000001\.png \(also attached as visual image input\)/);
  assert.match(prompt, /````\nContains ```triple``` ticks inside page text\n````/);

  assert.throws(
    () => parseBrowserResources([{ id: 'br-bad-url1', kind: 'paper', title: 'Bad', url: 'javascript:alert(1)', host: '', capturedAt: 1 }]),
    /http or https/,
  );
  assert.throws(
    () => parseBrowserResources([{ id: 'br-bad-img1', kind: 'figure', title: 'Bad', url: 'https://arxiv.org/', host: 'arxiv.org', imageAttachmentId: 'not-a-uuid', capturedAt: 1 }]),
    /valid browser resource images/,
  );
  assert.throws(
    () => parseBrowserResources(Array.from({ length: 9 }, (_, i) => ({
      id: `br-too-many-${i}`,
      kind: 'paper',
      title: `Paper ${i}`,
      url: 'https://arxiv.org/',
      host: 'arxiv.org',
      capturedAt: 1,
    }))),
    /at most 8/,
  );
});

test('BrowserResourceDraft persists paper/review resources, uploads figure PNGs, and clears sent entries', async () => {
  const map = new Map<string, string>();
  const storage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v); },
    removeItem: (k: string) => { map.delete(k); },
  };
  const draft = new BrowserResourceDraft('papilot:browser-resources:new:p1', storage);
  await draft.add({
    id: 'br-paper-1111',
    kind: 'paper',
    title: 'Fast Attention',
    url: 'https://arxiv.org/abs/2401.12345',
    host: 'arxiv.org',
    capturedAt: 100,
  });
  assert.equal(draft.getSnapshot().resources.length, 1);

  const uploadedId = '00000000-0000-4000-8000-000000000042';
  await draft.add(
    {
      id: 'br-figure-2222',
      kind: 'figure',
      title: 'Figure 2',
      url: 'https://arxiv.org/html/2401.12345',
      host: 'arxiv.org',
      capturedAt: 200,
    },
    {
      pngData: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
      pngFilename: 'fig-2.png',
      upload: async file => ({ id: uploadedId, projectId: 'p1', name: file.name, size: file.size, mime: 'image/png' }),
    },
  );
  const inputs = draft.toInputs();
  assert.equal(inputs.length, 2);
  assert.equal(inputs[1]!.imageAttachmentId, uploadedId);
  assert.equal(draft.getSnapshot().hasImages, true);

  // Restoring from storage preserves both valid resources and drops tampered javascript: entries.
  const tampered = [...JSON.parse(map.get('papilot:browser-resources:new:p1') || '[]'), {
    id: 'br-evil-9999',
    kind: 'paper',
    title: 'XSS',
    url: 'javascript:alert(1)',
    host: 'arxiv.org',
    capturedAt: 300,
  }];
  map.set('papilot:browser-resources:new:p1', JSON.stringify(tampered));
  const restored = new BrowserResourceDraft('papilot:browser-resources:new:p1', storage);
  assert.equal(restored.getSnapshot().resources.length, 2);
  assert.equal(restored.toInputs()[1]!.imageAttachmentId, uploadedId);

  const removedImg = draft.remove('br-figure-2222');
  assert.equal(removedImg?.id, uploadedId);
  assert.equal(draft.getSnapshot().resources.length, 1);
  draft.clear(draft.getSnapshot().resources);
  assert.equal(draft.getSnapshot().resources.length, 0);
  assert.equal(storage.getItem('papilot:browser-resources:new:p1'), null);
});

test('PaperTools library_add accepts browserDownloadId, enforces mutual exclusion with url, and degrades cleanly outside Desktop', async () => {
  const calls: Array<{ kind: string; projectId: string; key: string; arg: string }> = [];
  const fakeTask = { id: 'task-1', projectId: 'proj-1', mode: 'paper' } as any;
  const works = async () => [{ key: 'smith2024', title: 'Test', authors: 'Smith', year: '2024', pdf: false, pages: null, lines: async () => null }];

  const desktopTools = new PaperTools({} as any, {} as any, () => false, {
    works,
    add: async (projectId, key, url) => { calls.push({ kind: 'url', projectId, key, arg: url }); return { pages: 8 }; },
    addBrowserDownload: async (projectId, key, downloadId) => { calls.push({ kind: 'download', projectId, key, arg: downloadId }); return { pages: 12 }; },
    citations: async () => [],
    record: async () => ({} as any),
  });

  await assert.rejects(
    desktopTools.call(fakeTask, 'library_add', { key: 'smith2024' }, () => true),
    /either url or browserDownloadId/,
  );
  await assert.rejects(
    desktopTools.call(fakeTask, 'library_add', { key: 'smith2024', url: 'https://a.example/x.pdf', browserDownloadId: 'dl-1' }, () => true),
    /either url or browserDownloadId/,
  );

  await assert.rejects(
    desktopTools.call(fakeTask, 'library_add', { key: 'smith2024', browserDownloadId: '   ' }, () => true),
    /nonempty browserDownloadId/,
  );

  const imported = await desktopTools.call(fakeTask, 'library_add', { key: 'smith2024', browserDownloadId: 'dl-99' }, () => true);
  assert.deepEqual(imported, { key: 'smith2024', added: true, pages: 12 });
  assert.deepEqual(calls, [{ kind: 'download', projectId: 'proj-1', key: 'smith2024', arg: 'dl-99' }]);

  const existingTools = new PaperTools({} as any, {} as any, () => false, {
    works: async () => [{ key: 'smith2024', title: 'Test', authors: 'Smith', year: '2024', pdf: true, pages: 8, lines: async () => null }],
    add: async () => ({ pages: 8 }),
    addBrowserDownload: async () => ({ pages: 8 }),
    citations: async () => [],
    record: async () => ({} as any),
  });
  await assert.rejects(
    existingTools.call(fakeTask, 'library_add', { key: 'smith2024', browserDownloadId: 'dl-99' }, () => true),
    /already has a PDF/,
  );

  const webOnlyTools = new PaperTools({} as any, {} as any, () => false, {
    works,
    add: async () => ({ pages: 8 }),
    citations: async () => [],
    record: async () => ({} as any),
  });
  await assert.rejects(
    webOnlyTools.call(fakeTask, 'library_add', { key: 'smith2024', browserDownloadId: 'dl-99' }, () => true),
    /native Papilot Desktop/,
  );
});
