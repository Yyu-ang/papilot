import assert from 'node:assert/strict';
import { chromium } from './playwright.mjs';
import { buildAcademicReaderScript } from '../desktop/browser/academic-reader.ts';

const FIXTURES = [
  {
    name: 'ACM Digital Library (institutional access + BibTeX URL + sections)',
    url: 'https://dl.acm.org/doi/fullHtml/10.1145/3292500.3330919',
    html: `<!doctype html><html><head>
      <meta name="citation_title" content="Graph Attention Networks at Scale">
      <meta name="citation_author" content="Alice Smith">
      <meta name="citation_author" content="Bob Jones">
      <meta name="citation_publication_date" content="2024/08/25">
      <meta name="citation_conference_title" content="KDD 2024">
      <meta name="citation_doi" content="10.1145/3292500.3330919">
    </head><body>
      <span class="institution__name">Example University Library</span>
      <h1 class="citation__title">Graph Attention Networks at Scale</h1>
      <div class="abstractSection"><div class="abstractInFull">We scale attention networks to billion-edge graphs.</div></div>
      <a class="btn red" href="/doi/pdf/10.1145/3292500.3330919">PDF</a>
      <span class="citation"><span>42</span></span>
      <article class="article__body"><section id="sec-1"><h2>1 Introduction</h2><p>Scaling graphs matters.</p></section></article>
    </body></html>`,
    options: { includeFullText: true },
    verify(snap) {
      assert.equal(snap.site, 'acm');
      assert.equal(snap.kind, 'paper');
      assert.equal(snap.title, 'Graph Attention Networks at Scale');
      assert.deepEqual(snap.authors, ['Alice Smith', 'Bob Jones']);
      assert.equal(snap.identifiers.doi, '10.1145/3292500.3330919');
      assert.equal(snap.access.status, 'institutional');
      assert.equal(snap.access.institutionName, 'Example University Library');
      assert.equal(snap.access.pdfUrl, 'https://dl.acm.org/doi/pdf/10.1145/3292500.3330919');
      assert.match(snap.citation.bibtexUrl, /exportCiteProcCitation/);
      assert.equal(snap.citation.citationCount, 42);
      assert.equal(snap.sections[0].heading, '1 Introduction');
      assert.match(snap.sections[0].text, /Scaling graphs matters/);
    },
  },
  {
    name: 'IEEE Xplore (isolated-world script JSON metadata + subscribed status)',
    url: 'https://ieeexplore.ieee.org/document/10123456',
    html: `<!doctype html><html><head>
      <script>
        var xplGlobal = { document: {} };
        xplGlobal.document.metadata={"articleNumber":"10123456","title":"Neural {Circuit}; Synthesis","abstract":"An IEEE abstract with } braces.","doi":"10.1109/TPAMI.2024.10123456","authors":[{"name":"Jane Doe"}],"publicationTitle":"IEEE TPAMI","publicationYear":"2024","pdfUrl":"/stamp/stamp.jsp?tp=&arnumber=10123456","isOpenAccess":false,"userInfo":{"subscribedContent":true},"metrics":{"citationCountPaper":19,"totalDownloads":500},"indexTerms":{"authorKeywords":{"terms":["Neural Networks","Synthesis"]}}};
      </script>
    </head><body>
      <h1 class="document-title"><span>Neural {Circuit}; Synthesis</span></h1>
      <span class="inst-sign-in-label">MIT Libraries</span>
    </body></html>`,
    verify(snap) {
      assert.equal(snap.site, 'ieee');
      assert.equal(snap.kind, 'paper');
      assert.equal(snap.identifiers.ieee, '10123456');
      assert.equal(snap.identifiers.doi, '10.1109/TPAMI.2024.10123456');
      assert.equal(snap.title, 'Neural {Circuit}; Synthesis');
      assert.equal(snap.abstract, 'An IEEE abstract with } braces.');
      assert.equal(snap.access.status, 'institutional');
      assert.equal(snap.access.institutionName, 'MIT Libraries');
      assert.equal(snap.access.pdfUrl, 'https://ieeexplore.ieee.org/stamp/stamp.jsp?tp=&arnumber=10123456');
      assert.equal(snap.citation.citationCount, 19);
      assert.deepEqual(snap.keywords, ['Neural Networks', 'Synthesis']);
    },
  },
  {
    name: 'arXiv /html/ (LaTeXML full text with math alttext preservation)',
    url: 'https://arxiv.org/html/2401.12345v1',
    html: `<!doctype html><html><head><title>arXiv HTML</title></head><body>
      <article class="ltx_document">
        <h1 class="ltx_title_document">Fast Attention</h1>
        <div class="ltx_authors"><span class="ltx_personname">Ada Lovelace</span></div>
        <div class="ltx_abstract"><h6 class="ltx_title_abstract">Abstract</h6><p>We compute <math alttext="O(n \\log n)"><mrow><mi>O</mi></mrow></math> attention.</p></div>
        <section id="S1" class="ltx_section">
          <h2 class="ltx_title ltx_title_section">1 Method</h2>
          <p class="ltx_p">The loss is <math display="block" alttext="L = \\sum_i x_i"><mrow><mi>L</mi></mrow></math>.</p>
          <script>window.__shouldNotLeak = 1;</script>
          <section id="S1.SS1" class="ltx_subsection">
            <h3 class="ltx_title ltx_title_subsection">1.1 Details</h3>
            <p class="ltx_p">Subsection only detail.</p>
          </section>
        </section>
      </article>
    </body></html>`,
    options: { sectionQuery: 'method' },
    verify(snap) {
      assert.equal(snap.site, 'arxiv');
      assert.equal(snap.kind, 'paper');
      assert.equal(snap.identifiers.arxiv, '2401.12345v1');
      assert.equal(snap.access.status, 'open_access');
      assert.equal(snap.access.pdfUrl, 'https://arxiv.org/pdf/2401.12345v1');
      assert.equal(snap.citation.bibtexUrl, 'https://arxiv.org/bibtex/2401.12345v1');
      assert.match(snap.abstract, /\$O\(n \\log n\)\$/);
      assert.equal(snap.sections[0].heading, '1 Method');
      assert.match(snap.sections[0].text, /\$\$L = \\sum_i x_i\$\$/);
      assert.doesNotMatch(snap.sections[0].text, /__shouldNotLeak/);
      assert.doesNotMatch(snap.sections[0].text, /Subsection only detail/);
    },
  },
  {
    name: 'OpenReview (__NEXT_DATA__ v2 forumNote + inline BibTeX + structured reviews)',
    url: 'https://openreview.net/forum?id=abc1234567',
    html: `<!doctype html><html><head><title>OpenReview</title></head><body>
      <script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: {
          pageProps: {
            forumNote: {
              id: 'abc1234567',
              content: {
                title: { value: 'Sparse MoE Routing' },
                authors: { value: ['Lin Chen', 'Sam Patel'] },
                abstract: { value: 'We analyze routing collapse.' },
                TLDR: { value: 'Balanced auxiliary-free routing.' },
                venue: { value: 'ICLR 2025 Poster' },
                _bibtex: { value: '@inproceedings{chen2025sparse, title={Sparse MoE Routing}}' },
                pdf: { value: '/pdf/abc1234567.pdf' },
              },
            },
            forumNotes: [
              {
                id: 'rev-1',
                invitations: ['ICLR.cc/2025/Conference/Submission1/-/Official_Review'],
                signatures: ['ICLR.cc/2025/Conference/Submission1/Reviewer_X9k2'],
                content: {
                  rating: { value: '8: accept, good paper' },
                  confidence: { value: '4: You are confident' },
                  soundness: { value: '3 good' },
                  strengths: { value: 'Strong theoretical analysis.' },
                  weaknesses: { value: 'Missing 70B scale ablation.' },
                  questions: { value: 'How sensitive is top-k?' },
                },
              },
              {
                id: 'dec-1',
                invitations: ['ICLR.cc/2025/Conference/Submission1/-/Decision'],
                signatures: ['ICLR.cc/2025/Conference/Program_Chairs'],
                content: {
                  decision: { value: 'Accept (Poster)' },
                  comment: { value: 'Unanimous support.' },
                },
              },
            ],
          },
        },
      })}</script>
    </body></html>`,
    verify(snap) {
      assert.equal(snap.site, 'openreview');
      assert.equal(snap.kind, 'paper');
      assert.equal(snap.title, 'Sparse MoE Routing');
      assert.equal(snap.tldr, 'Balanced auxiliary-free routing.');
      assert.equal(snap.decision, 'Accept (Poster)');
      assert.match(snap.citation.bibtex, /@inproceedings\{chen2025sparse/);
      assert.equal(snap.reviews.length, 2);
      assert.equal(snap.reviews[0].kind, 'official_review');
      assert.equal(snap.reviews[0].author, 'Reviewer_X9k2');
      assert.equal(snap.reviews[0].rating, '8: accept, good paper');
      assert.equal(snap.reviews[0].weaknesses, 'Missing 70B scale ablation.');
    },
  },
  {
    name: 'Google Scholar (search cards + PDF badge + cited-by)',
    url: 'https://scholar.google.com/scholar?q=attention+is+all+you+need',
    html: `<!doctype html><html><head><title>Google Scholar</title></head><body>
      <div class="gs_r gs_or gs_scl" data-cid="cid123">
        <div class="gs_ggs"><div class="gs_or_ggsm"><a href="https://arxiv.org/pdf/1706.03762">[PDF] arxiv.org</a></div></div>
        <div class="gs_ri">
          <h3 class="gs_rt"><span class="gs_ctu">[HTML]</span> <a href="https://papers.nips.cc/paper/7181">Attention is all you need</a></h3>
          <div class="gs_a">A Vaswani, N Shazeer - Advances in neural information processing systems, 2017 - papers.nips.cc</div>
          <div class="gs_rs">The dominant sequence transduction models are based on complex recurrent networks.</div>
          <div class="gs_fl"><a href="/scholar?cites=99999">Cited by 150000</a></div>
        </div>
      </div>
    </body></html>`,
    verify(snap) {
      assert.equal(snap.site, 'google_scholar');
      assert.equal(snap.kind, 'search');
      assert.equal(snap.results.length, 1);
      assert.equal(snap.results[0].title, 'Attention is all you need');
      assert.equal(snap.results[0].pdfUrl, 'https://arxiv.org/pdf/1706.03762');
      assert.equal(snap.results[0].citedBy, 150000);
      assert.equal(snap.results[0].year, '2017');
      assert.equal(snap.results[0].id, 'cid123');
    },
  },
  {
    name: 'Google Scholar CAPTCHA blocker detection',
    url: 'https://scholar.google.com/sorry/index',
    html: `<!doctype html><html><head><title>Sorry</title></head><body><form id="captcha-form">Please prove you are not a robot</form></body></html>`,
    verify(snap) {
      assert.equal(snap.site, 'google_scholar');
      assert.equal(snap.kind, 'blocked');
      assert.equal(snap.blockedReason, 'captcha');
    },
  },
  {
    name: 'Semantic Scholar (TLDR + citation count + paperId)',
    url: 'https://www.semanticscholar.org/paper/Test-Paper/204e3073870fae3d05bcbc2f6a8e263d9b72e776',
    html: `<!doctype html><html><head>
      <meta name="citation_title" content="Attention Is All You Need">
      <meta name="citation_pdf_url" content="https://arxiv.org/pdf/1706.03762.pdf">
    </head><body>
      <h1 data-test-id="paper-detail-title">Attention Is All You Need</h1>
      <span data-test-id="author-list"><a href="/author/1">Ashish Vaswani</a></span>
      <div data-test-id="tldr-text">TLDR Pure self-attention sequence model.</div>
      <a href="#citing-papers">142,300 Citations</a>
    </body></html>`,
    verify(snap) {
      assert.equal(snap.site, 'semantic_scholar');
      assert.equal(snap.kind, 'paper');
      assert.equal(snap.identifiers.s2, '204e3073870fae3d05bcbc2f6a8e263d9b72e776');
      assert.equal(snap.tldr, 'Pure self-attention sequence model.');
      assert.equal(snap.citation.citationCount, 142300);
      assert.equal(snap.access.status, 'open_access');
    },
  },
  {
    name: 'Springer / Nature (Open Access + PDF link + sections)',
    url: 'https://www.nature.com/articles/s41586-021-03819-2',
    html: `<!doctype html><html><head>
      <meta name="citation_title" content="Highly accurate protein structure prediction with AlphaFold">
      <meta name="citation_doi" content="10.1038/s41586-021-03819-2">
    </head><body>
      <h1 class="c-article-title">Highly accurate protein structure prediction with AlphaFold</h1>
      <span class="c-article-identifiers__open">Open Access</span>
      <div id="Abs1-content">Proteins are essential to life.</div>
      <a class="c-pdf-download__link" href="/articles/s41586-021-03819-2.pdf">Download PDF</a>
    </body></html>`,
    verify(snap) {
      assert.equal(snap.site, 'nature');
      assert.equal(snap.kind, 'paper');
      assert.equal(snap.access.status, 'open_access');
      assert.equal(snap.access.pdfUrl, 'https://www.nature.com/articles/s41586-021-03819-2.pdf');
      assert.equal(snap.abstract, 'Proteins are essential to life.');
    },
  },
  {
    name: 'ScienceDirect / Elsevier (Author Highlights + /abs/pii/ paywall + BibTeX URL)',
    url: 'https://www.sciencedirect.com/science/article/abs/pii/S000437022400001X',
    html: `<!doctype html><html><head>
      <meta name="citation_title" content="Symbolic Planning with Foundation Models">
      <meta name="citation_doi" content="10.1016/j.artint.2024.104001">
    </head><body>
      <h1 id="screen-reader-main-title"><span class="title-text">Symbolic Planning with Foundation Models</span></h1>
      <div id="abstracts">
        <div class="abstract author-highlights"><ul><li>Combines PDDL with LLMs.</li><li>Verifies plan soundness.</li></ul></div>
        <div class="abstract author"><div>We unify symbolic search and language models.</div></div>
      </div>
      <div class="GetAccessButton">Purchase PDF</div>
    </body></html>`,
    verify(snap) {
      assert.equal(snap.site, 'sciencedirect');
      assert.equal(snap.kind, 'paper');
      assert.equal(snap.identifiers.pii, 'S000437022400001X');
      assert.equal(snap.access.status, 'paywalled');
      assert.deepEqual(snap.highlights, ['Combines PDDL with LLMs.', 'Verifies plan soundness.']);
      assert.match(snap.citation.bibtexUrl, /sdfe\/arp\/cite\?pii=S000437022400001X/);
    },
  },
  {
    name: 'ACL Anthology (inline BibTeX + deterministic PDF + supplementary links)',
    url: 'https://aclanthology.org/2024.acl-long.1/',
    html: `<!doctype html><html><head><title>ACL Anthology</title></head><body>
      <h2 id="title">Structured Discourse Parsing</h2>
      <p class="lead"><a href="/people/a">Wei Zhang</a></p>
      <div class="acl-abstract"><span>Abstract We parse discourse trees accurately.</span></div>
      <pre id="citeBibtexContent">@inproceedings{zhang-2024-structured, title = "Structured Discourse Parsing"}</pre>
      <div class="acl-paper-link-block"><a href="https://github.com/example/discourse">Code</a></div>
    </body></html>`,
    verify(snap) {
      assert.equal(snap.site, 'acl_anthology');
      assert.equal(snap.kind, 'paper');
      assert.equal(snap.identifiers.acl, '2024.acl-long.1');
      assert.equal(snap.access.pdfUrl, 'https://aclanthology.org/2024.acl-long.1.pdf');
      assert.equal(snap.citation.bibtexUrl, 'https://aclanthology.org/2024.acl-long.1.bib');
      assert.match(snap.citation.bibtex, /@inproceedings\{zhang-2024-structured/);
      assert.equal(snap.supplementaryLinks[0].label, 'Code');
    },
  },
  {
    name: 'PubMed (PMID + Free PMC link + MeSH terms)',
    url: 'https://pubmed.ncbi.nlm.nih.gov/33057194/',
    html: `<!doctype html><html><head><title>PubMed</title></head><body>
      <h1 class="heading-title">Clinical Trial Outcomes</h1>
      <div class="authors-list"><span class="authors-list-item"><a class="full-name">Dr. Maya Lin</a></span></div>
      <span class="identifier pmc"><a href="https://pmc.ncbi.nlm.nih.gov/articles/PMC7580340/">PMC7580340</a></span>
      <span class="citation-doi">doi: 10.1056/NEJMoa2007764.</span>
      <div id="eng-abstract">Randomized controlled trial results.</div>
      <div id="mesh-terms"><button class="keyword-actions-trigger">Clinical Trials</button></div>
    </body></html>`,
    verify(snap) {
      assert.equal(snap.site, 'pubmed');
      assert.equal(snap.kind, 'paper');
      assert.equal(snap.identifiers.pmid, '33057194');
      assert.equal(snap.identifiers.pmcid, 'PMC7580340');
      assert.equal(snap.access.status, 'open_access');
      assert.equal(snap.access.pdfUrl, 'https://pmc.ncbi.nlm.nih.gov/articles/PMC7580340/pdf/');
      assert.ok(snap.keywords.includes('Clinical Trials'));
    },
  },
  {
    name: 'DBLP (Schema.org record + direct .bib + DOI)',
    url: 'https://dblp.org/rec/conf/nips/VaswaniSPUJGKP17.html',
    html: `<!doctype html><html><head><title>DBLP</title></head><body>
      <ul class="publ-list">
        <li class="entry inproceedings" id="conf/nips/VaswaniSPUJGKP17">
          <nav class="publ"><ul><li class="ee"><a href="https://doi.org/10.48550/arXiv.1706.03762">DOI</a></li></ul></nav>
          <cite class="data">
            <span itemprop="author"><span itemprop="name">Ashish Vaswani</span></span>
            <span class="title" itemprop="name">Attention is All you Need.</span>
            <span itemprop="isPartOf"><span itemprop="name">NIPS</span></span>
            <span itemprop="datePublished">2017</span>
          </cite>
        </li>
      </ul>
    </body></html>`,
    verify(snap) {
      assert.equal(snap.site, 'dblp');
      assert.equal(snap.kind, 'paper');
      assert.equal(snap.identifiers.dblp, 'conf/nips/VaswaniSPUJGKP17');
      assert.equal(snap.identifiers.doi, '10.48550/arXiv.1706.03762');
      assert.equal(snap.citation.bibtexUrl, 'https://dblp.org/rec/conf/nips/VaswaniSPUJGKP17.bib');
      assert.equal(snap.title, 'Attention is All you Need');
      assert.equal(snap.year, '2017');
    },
  },
  {
    name: 'OpenReview SPA stale __NEXT_DATA__ falls back to live DOM reviews',
    url: 'https://openreview.net/forum?id=NEWFORUM99',
    html: `<!doctype html><html><head><title>OpenReview</title></head><body>
      <script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: {
          pageProps: {
            forumNote: {
              id: 'OLDFORUM11',
              content: { title: { value: 'Stale Old Paper' }, abstract: { value: 'Old abstract' } },
            },
            forumNotes: [
              { id: 'old-rev', invitations: ['Official_Review'], content: { weaknesses: { value: 'Stale weakness' } } },
            ],
          },
        },
      })}</script>
      <div class="forum-note">
        <h2 class="note_content_title">Fresh SPA Paper Title</h2>
        <div class="signatures"><a href="/profile">Lin Wei</a></div>
        <div class="note-content">
          <span class="note-content-field">Abstract:</span>
          <span class="note-content-value">Fresh live DOM abstract.</span>
        </div>
      </div>
      <div id="forum-replies">
        <div class="note">
          <div class="note-meta-info">Official Review by Reviewer_Live</div>
          <span class="note-content-field">Rating:</span><span class="note-content-value">6: marginally above</span>
          <span class="note-content-field">Weaknesses:</span><span class="note-content-value">Needs stronger baseline.</span>
        </div>
      </div>
    </body></html>`,
    verify(snap) {
      assert.equal(snap.site, 'openreview');
      assert.equal(snap.kind, 'paper');
      assert.equal(snap.title, 'Fresh SPA Paper Title');
      assert.equal(snap.abstract, 'Fresh live DOM abstract.');
      assert.deepEqual(snap.authors, ['Lin Wei']);
      assert.equal(snap.reviews.length, 1);
      assert.equal(snap.reviews[0].weaknesses, 'Needs stronger baseline.');
    },
  },
  {
    name: 'IEEE stripTags preserves math inequalities and zero citation counts',
    url: 'https://ieeexplore.ieee.org/document/9990001',
    html: `<!doctype html><html><head>
      <script>
        xplGlobal.document.metadata={"articleNumber":"9990001","title":"Statistical <i>Tests</i> for p < 0.05","abstract":"We show p < 0.05 holds when n > 100 across <b>all</b> trials.","metrics":{"citationCountPaper":0,"totalDownloads":0}};
      </script>
    </head><body></body></html>`,
    verify(snap) {
      assert.equal(snap.site, 'ieee');
      assert.equal(snap.kind, 'paper');
      assert.equal(snap.title, 'Statistical Tests for p < 0.05');
      assert.equal(snap.abstract, 'We show p < 0.05 holds when n > 100 across all trials.');
      assert.equal(snap.citation.citationCount, 0);
      assert.equal(snap.citation.downloadCount, 0);
    },
  },
  {
    name: 'IEEE SPA navigation ignores mismatched SSR script and <head> metadata',
    url: 'https://ieeexplore.ieee.org/document/2222222',
    html: `<!doctype html><html><head>
      <meta name="citation_title" content="Stale Head Title">
      <meta name="citation_author" content="Old Author">
      <script>xplGlobal.document.metadata={"articleNumber":"1111111","title":"Stale Script Title","doi":"10.1109/OLD.1"};</script>
    </head><body>
      <h1 class="document-title"><span>Live Angular Paper</span></h1>
      <xpl-authors-name-list><a href="/author/1">New Author</a></xpl-authors-name-list>
      <div class="abstract-text">Abstract: Live Angular abstract.</div>
    </body></html>`,
    verify(snap) {
      assert.equal(snap.site, 'ieee');
      assert.equal(snap.kind, 'paper');
      assert.equal(snap.identifiers.ieee, '2222222');
      assert.equal(snap.identifiers.doi, undefined);
      assert.equal(snap.title, 'Live Angular Paper');
      assert.deepEqual(snap.authors, ['New Author']);
      assert.equal(snap.abstract, 'Live Angular abstract.');
    },
  },
  {
    name: 'ScienceDirect SPA ignores mismatched PII preloaded state',
    url: 'https://www.sciencedirect.com/science/article/pii/S999999992500002B',
    html: `<!doctype html><html><head>
      <meta name="citation_title" content="Old SD Title">
      <script type="application/json" data-iso-key="_0">{"article":{"pii":"S111111112400001A","titleString":"Stale SD Title","doi":"10.1016/j.old.1"}}</script>
    </head><body>
      <h1 id="screen-reader-main-title"><span class="title-text">Live SD Title</span></h1>
      <div id="author-group"><a class="author">Dr. Live</a></div>
      <div id="abstracts"><div class="abstract author"><div>Live SD abstract.</div></div></div>
    </body></html>`,
    verify(snap) {
      assert.equal(snap.site, 'sciencedirect');
      assert.equal(snap.kind, 'paper');
      assert.equal(snap.identifiers.pii, 'S999999992500002B');
      assert.equal(snap.identifiers.doi, undefined);
      assert.equal(snap.title, 'Live SD Title');
      assert.deepEqual(snap.authors, ['Dr. Live']);
      assert.equal(snap.abstract, 'Live SD abstract.');
    },
  },
  {
    name: 'Non-paper arXiv /list/ route stays unknown without fabricating PDF URL',
    url: 'https://arxiv.org/list/cs.AI/recent',
    html: `<!doctype html><html><head><title>Artificial Intelligence recent submissions</title></head><body><h1>cs.AI recent</h1></body></html>`,
    verify(snap) {
      assert.equal(snap.site, 'arxiv');
      assert.equal(snap.kind, 'unknown');
      assert.equal(snap.access?.pdfUrl, undefined);
      assert.equal(snap.identifiers?.arxiv, undefined);
    },
  },
  {
    name: 'Hidden password field on LASSO paper page does not trigger false login block + JSON-LD sameAs array + maxChars budget',
    url: 'https://journal.example.org/article/lasso-analysis',
    html: `<!doctype html><html><head>
      <title>High-Dimensional LASSO Regression</title>
      <script type="application/ld+json">${JSON.stringify({
        '@type': 'ScholarlyArticle',
        headline: 'High-Dimensional LASSO Regression',
        sameAs: ['https://example.org/p/1', 'https://doi.org/10.1234/lasso.2025'],
        abstract: 'A'.repeat(900),
      })}</script>
    </head><body>
      <form style="display:none"><input type="password" name="pw"></form>
      <article><h1>High-Dimensional LASSO Regression</h1></article>
    </body></html>`,
    options: { maxChars: 500 },
    verify(snap) {
      assert.equal(snap.site, 'generic');
      assert.equal(snap.kind, 'paper');
      assert.equal(snap.identifiers.doi, '10.1234/lasso.2025');
      assert.equal(snap.truncated, true);
      assert.ok(snap.abstract.length <= 500);
    },
  },
];

async function main() {
  const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();

    for (const fixture of FIXTURES) {
      await page.unrouteAll();
      await page.route('**/*', route => {
        if (route.request().url() === fixture.url) {
          return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: fixture.html });
        }
        return route.abort();
      });
      await page.goto(fixture.url, { waitUntil: 'domcontentloaded' });
      const script = buildAcademicReaderScript(fixture.options || {});
      const snapshot = await page.evaluate(code => (0, eval)(code), script);
      fixture.verify(snapshot);
      console.log(`PASS: ${fixture.name}`);
    }
  } finally {
    await browser.close();
  }
}

await main();
