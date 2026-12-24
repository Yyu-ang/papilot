import assert from 'node:assert/strict';
import test from 'node:test';
import {
  escapeHtml,
  escapeLatexText,
  extractTableData,
  serializeTableToCsv,
  serializeTableToHtml,
  serializeTableToLatex,
  serializeTableToMarkdown,
  type TableData,
} from '../src/web/markdown-table-export.ts';
import { highlightCode, isHighlightableLanguage } from '../src/web/markdown-highlight.ts';
import {
  FILE_CARDS_FOLD_AT,
  imageCollageLayout,
  isImageAttachment,
  partitionAttachments,
  visibleFileAttachments,
} from '../src/web/attachments-layout.ts';

const sampleTable: TableData = {
  alignments: ['left', 'center', 'right'],
  headers: [[
    { text: 'Method', header: true, align: 'left', colSpan: 1, rowSpan: 1 },
    { text: 'Loss', latex: '$\\mathcal{L}_2$', header: true, align: 'center', colSpan: 1, rowSpan: 1 },
    { text: 'Score (%)', header: true, align: 'right', colSpan: 1, rowSpan: 1 },
  ]],
  body: [
    [
      { text: 'Baseline & A', header: false, align: 'left', colSpan: 1, rowSpan: 1 },
      { text: '0.42 | v1', header: false, align: 'center', colSpan: 1, rowSpan: 1 },
      { text: '84.5', header: false, align: 'right', colSpan: 1, rowSpan: 1 },
    ],
    [
      { text: 'Papilot_v2', header: false, align: 'left', colSpan: 1, rowSpan: 1 },
      { text: '0.18, "best"', header: false, align: 'center', colSpan: 1, rowSpan: 1 },
      { text: '96.2', header: false, align: 'right', colSpan: 1, rowSpan: 1 },
    ],
  ],
};

test('serializeTableToMarkdown formats alignments and escapes pipes', () => {
  const md = serializeTableToMarkdown(sampleTable);
  assert.equal(md, [
    '| Method | Loss | Score (%) |',
    '| :--- | :---: | ---: |',
    '| Baseline & A | 0.42 \\| v1 | 84.5 |',
    '| Papilot_v2 | 0.18, "best" | 96.2 |',
  ].join('\n'));
});

test('serializeTableToLatex produces booktabs tabular, escapes special chars, and preserves KaTeX math', () => {
  const tex = serializeTableToLatex(sampleTable);
  assert.equal(tex, [
    '\\begin{tabular}{lcr}',
    '\\toprule',
    'Method & $\\mathcal{L}_2$ & Score (\\%) \\\\',
    '\\midrule',
    'Baseline \\& A & 0.42 | v1 & 84.5 \\\\',
    'Papilot\\_v2 & 0.18, "best" & 96.2 \\\\',
    '\\bottomrule',
    '\\end{tabular}',
  ].join('\n'));

  assert.equal(
    escapeLatexText('\\ & % $ # _ { } ~ ^ → ≤ ± × ✓'),
    '\\textbackslash{} \\& \\% \\$ \\# \\_ \\{ \\} \\textasciitilde{} \\textasciicircum{} $\\rightarrow$ $\\le$ $\\pm$ $\\times$ \\checkmark{}',
  );
});

test('serializeTableToLatex emits \\multicolumn for spanned cells', () => {
  const spanned: TableData = {
    alignments: ['left', 'center', 'center'],
    headers: [[
      { text: 'Model', header: true, align: 'left', colSpan: 1, rowSpan: 1 },
      { text: 'Metrics', header: true, align: 'center', colSpan: 2, rowSpan: 1 },
    ]],
    body: [[
      { text: 'Ours', header: false, align: 'left', colSpan: 1, rowSpan: 1 },
      { text: '91.0', header: false, align: 'center', colSpan: 1, rowSpan: 1 },
      { text: '92.4', header: false, align: 'center', colSpan: 1, rowSpan: 1 },
    ]],
  };
  const tex = serializeTableToLatex(spanned);
  assert.ok(tex.includes('\\multicolumn{2}{c}{Metrics}'));
});

interface MockNode {
  nodeType: number;
  textContent: string;
}

interface MockElement extends MockNode {
  tagName: string;
  attrs: Record<string, string>;
  classes: Set<string>;
  childNodes: MockNode[];
  children: MockElement[];
  style: { textAlign?: string };
  classList: { contains: (name: string) => boolean };
  getAttribute: (name: string) => string | null;
  querySelector: (selector: string) => MockElement | null;
}

function mockText(text: string): MockNode {
  return { nodeType: 3, textContent: text };
}

function mockEl(tag: string, attrs: Record<string, string> = {}, ...kids: Array<MockNode | string>): MockElement {
  const childNodes: MockNode[] = kids.map(kid => (typeof kid === 'string' ? mockText(kid) : kid));
  const children = childNodes.filter((n): n is MockElement => n.nodeType === 1);
  const classes = new Set((attrs.class ?? '').split(/\s+/).filter(Boolean));
  const element: MockElement = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    attrs,
    classes,
    childNodes,
    children,
    style: { textAlign: attrs.textAlign },
    classList: { contains: name => classes.has(name) },
    getAttribute: name => (name in attrs ? attrs[name] : null),
    get textContent() {
      return childNodes.map(node => node.textContent).join('');
    },
    querySelector(selector: string) {
      const matchAttr = /^([a-z0-9-]+)\[([^=\]]+)="([^"]+)"\]$/i.exec(selector);
      const walk = (el: MockElement): MockElement | null => {
        for (const child of el.children) {
          if (matchAttr) {
            const [, tagSel, attrName, attrVal] = matchAttr;
            if (child.tagName === tagSel.toUpperCase() && child.getAttribute(attrName) === attrVal) {
              return child;
            }
          }
          const nested = walk(child);
          if (nested) return nested;
        }
        return null;
      };
      return walk(element);
    },
  };
  return element;
}

function mockKatex(tex: string): MockElement {
  return mockEl(
    'span',
    { class: 'katex' },
    mockEl('span', { class: 'katex-mathml' }, mockEl('annotation', { encoding: 'application/x-tex' }, tex)),
    mockEl('span', { class: 'katex-html', 'aria-hidden': 'true' }, tex),
  );
}

test('DOM table export preserves math pipes, links, inline code, emphasis, <br>, and rowSpan in Markdown and LaTeX', () => {
  const domTable = mockEl(
    'table',
    {},
    mockEl(
      'thead',
      {},
      mockEl(
        'tr',
        {},
        mockEl('th', { align: 'left' }, 'Group'),
        mockEl('th', { align: 'center' }, 'Formula & Ref'),
        mockEl('th', { align: 'right' }, 'Notes'),
      ),
    ),
    mockEl(
      'tbody',
      {},
      mockEl(
        'tr',
        {},
        mockEl('td', { rowspan: '2', align: 'left' }, mockEl('strong', {}, 'Core'), ' ', mockEl('em', {}, 'v1')),
        mockEl('td', { align: 'center' }, mockKatex('|x| + |y|'), ' | ', mockEl('a', { href: 'https://example.com/spec' }, 'Spec')),
        mockEl('td', { align: 'right' }, mockEl('code', {}, 'a|b'), mockEl('br'), mockEl('del', {}, 'old')),
      ),
      mockEl(
        'tr',
        {},
        mockEl('td', { align: 'center' }, mockEl('code', {}, 'x`y')),
        mockEl('td', { align: 'right' }, 'ok'),
      ),
    ),
  );

  const data = extractTableData(domTable as unknown as Element);
  assert.equal(data.body.length, 2);

  const md = serializeTableToMarkdown(domTable as unknown as Element);
  assert.equal(md, [
    '| Group | Formula & Ref | Notes |',
    '| :--- | :---: | ---: |',
    '| **Core** *v1* | $|x| + |y|$ \\| [Spec](https://example.com/spec) | `a\\|b`<br>~~old~~ |',
    '|  | ``x`y`` | ok |',
  ].join('\n'));

  const tex = serializeTableToLatex(domTable as unknown as Element);
  assert.equal(tex, [
    '\\begin{tabular}{lcr}',
    '\\toprule',
    'Group & Formula \\& Ref & Notes \\\\',
    '\\midrule',
    '\\textbf{Core} \\emph{v1} & $|x| + |y|$ | Spec & \\texttt{a|b} old \\\\',
    ' & \\texttt{x`y} & ok \\\\',
    '\\bottomrule',
    '\\end{tabular}',
  ].join('\n'));
});

test('serializeTableToLatex preserves alignment with combined rowSpan and colSpan', () => {
  const complex: TableData = {
    alignments: ['left', 'center', 'right'],
    headers: [[
      { text: 'Group', header: true, align: 'left', colSpan: 1, rowSpan: 1 },
      { text: 'Pair', header: true, align: 'center', colSpan: 2, rowSpan: 1 },
    ]],
    body: [
      [
        { text: 'SpanA', header: false, align: 'left', colSpan: 1, rowSpan: 2 },
        { text: 'Wide', header: false, align: 'center', colSpan: 2, rowSpan: 1 },
      ],
      [
        { text: 'Left', header: false, align: 'center', colSpan: 1, rowSpan: 1 },
        { text: 'Right', header: false, align: 'right', colSpan: 1, rowSpan: 1 },
      ],
    ],
  };
  assert.equal(serializeTableToLatex(complex), [
    '\\begin{tabular}{lcr}',
    '\\toprule',
    'Group & \\multicolumn{2}{c}{Pair} \\\\',
    '\\midrule',
    'SpanA & \\multicolumn{2}{c}{Wide} \\\\',
    ' & Left & Right \\\\',
    '\\bottomrule',
    '\\end{tabular}',
  ].join('\n'));
});

test('serializeTableToCsv quotes commas, quotes, newlines, and edge spaces per RFC 4180', () => {
  const csv = serializeTableToCsv(sampleTable);
  assert.equal(csv, [
    'Method,Loss,Score (%)',
    'Baseline & A,0.42 | v1,84.5',
    'Papilot_v2,"0.18, ""best""",96.2',
  ].join('\n'));

  const edgeTable: TableData = {
    alignments: ['', ''],
    headers: [[
      { text: 'Key', header: true, align: '', colSpan: 1, rowSpan: 1 },
      { text: 'Value', header: true, align: '', colSpan: 1, rowSpan: 1 },
    ]],
    body: [[
      { text: ' padded ', header: false, align: '', colSpan: 1, rowSpan: 1 },
      { text: 'line1\nline2', header: false, align: '', colSpan: 1, rowSpan: 1 },
    ]],
  };
  assert.equal(serializeTableToCsv(edgeTable), 'Key,Value\n" padded ","line1\nline2"');
});

test('serializeTableToHtml escapes special characters and preserves structure and styles', () => {
  const xssTable: TableData = {
    alignments: ['left', 'right'],
    headers: [[
      { text: '<Script>', header: true, align: 'left', colSpan: 1, rowSpan: 1 },
      { text: 'A & "B"', header: true, align: 'right', colSpan: 1, rowSpan: 1 },
    ]],
    body: [[
      { text: 'line 1\nline 2', header: false, align: 'left', colSpan: 2, rowSpan: 1 },
    ]],
  };
  const html = serializeTableToHtml(xssTable);
  assert.ok(html.includes('&lt;Script&gt;'));
  assert.ok(html.includes('A &amp; &quot;B&quot;'));
  assert.ok(html.includes('colspan="2"'));
  assert.ok(html.includes('line 1<br>line 2'));
  assert.ok(html.includes('text-align:right'));
  assert.equal(escapeHtml('<a href="x">&'), '&lt;a href=&quot;x&quot;&gt;&amp;');
});

test('highlightCode preserves exact text verbatim and tokenizes supported languages', () => {
  const samples: Array<[string, string]> = [
    ['latex', '\\begin{equation}\n  % comment\n  \\alpha + \\beta = 1\n\\end{equation}'],
    ['bibtex', '@article{vaswani2017,\n  author = "Vaswani et al.",\n  year = 2017\n}'],
    ['python', 'def score(x: float) -> float:\n    # compute\n    return x * 2.5'],
    ['typescript', 'export const greet = (name: string): string => `Hello ${name}`;'],
    ['json', '{\n  "model": "papilot",\n  "score": 99.5,\n  "ready": true\n}'],
    ['bash', '# build script\nnpm run build && echo "done"'],
    ['sql', 'SELECT id, title FROM papers WHERE year >= 2024;'],
    ['rust', 'fn main() {\n    let x: i32 = 42;\n    println!("{}", x);\n}'],
    ['cpp', 'int main() { /* hi */ return 0; }'],
    ['css', '.card { color: #1b4ed8; padding: 8px; }'],
    ['html', '<div class="box">Hello</div>'],
    ['markdown', '# Heading\n\nUse `code` and $x^2$.'],
  ];

  const warnings: unknown[][] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args);
  try {
    for (const [language, code] of samples) {
      assert.equal(isHighlightableLanguage(language), true, `Expected ${language} to be highlightable`);
      const spans = highlightCode(code, language);
      const reconstructed = spans.map(span => span.text).join('');
      assert.equal(reconstructed, code, `Verbatim text mismatch for ${language}`);
      assert.ok(spans.some(span => Boolean(span.className)), `Expected highlighted tokens for ${language}`);
    }
  } finally {
    console.warn = origWarn;
  }
  assert.deepEqual(warnings, [], 'Highlighting should not emit console warnings (e.g., unknown JSON property tag)');

  assert.equal(isHighlightableLanguage('unknown-lang-xyz'), false);
  const plain = highlightCode('plain text', 'unknown-lang-xyz');
  assert.deepEqual(plain, [{ text: 'plain text' }]);
  assert.deepEqual(highlightCode('', 'python'), []);
});

test('attachment partitioning, image collage layout, and file card folding past 4', () => {
  const files = [
    { id: '1', name: 'plot.png', mime: 'image/png' },
    { id: '2', name: 'paper.pdf', mime: 'application/pdf' },
    { id: '3', name: 'diagram.JPG', mime: 'IMAGE/JPEG' },
    { id: '4', name: 'data.csv', mime: 'text/csv' },
    { id: '5', name: 'notes.txt', mime: 'text/plain' },
    { id: '6', name: 'refs.bib', mime: 'application/x-bibtex' },
    { id: '7', name: 'appendix.tex', mime: 'text/x-tex' },
  ];

  assert.equal(isImageAttachment(files[0]), true);
  assert.equal(isImageAttachment(files[1]), false);
  assert.equal(isImageAttachment(files[2]), true);

  const { images, others } = partitionAttachments(files);
  assert.deepEqual(images.map(f => f.id), ['1', '3']);
  assert.deepEqual(others.map(f => f.id), ['2', '4', '5', '6', '7']);

  assert.equal(imageCollageLayout(1), 'single');
  assert.equal(imageCollageLayout(2), 'pair');
  assert.equal(imageCollageLayout(3), 'trio');
  assert.equal(imageCollageLayout(4), 'grid');
  assert.equal(imageCollageLayout(6), 'grid');

  assert.equal(FILE_CARDS_FOLD_AT, 4);
  const fourFiles = others.slice(0, 4);
  assert.deepEqual(visibleFileAttachments(fourFiles, false), {
    shown: fourFiles,
    hiddenCount: 0,
    foldable: false,
  });

  const fiveCollapsed = visibleFileAttachments(others, false);
  assert.equal(fiveCollapsed.foldable, true);
  assert.equal(fiveCollapsed.shown.length, 3);
  assert.equal(fiveCollapsed.hiddenCount, 2);

  const fiveExpanded = visibleFileAttachments(others, true);
  assert.equal(fiveExpanded.foldable, true);
  assert.equal(fiveExpanded.shown.length, 5);
  assert.equal(fiveExpanded.hiddenCount, 0);
});
