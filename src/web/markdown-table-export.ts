export type TableAlign = 'left' | 'center' | 'right' | '';

export interface TableCellData {
  text: string;
  /** Markdown-formatted cell text preserving links, inline code, emphasis, `<br>`, and `$...$` math. */
  markdown?: string;
  /** Raw LaTeX-friendly fragments preserving inline math ($...$) when extracted from KaTeX. */
  latex?: string;
  header: boolean;
  align: TableAlign;
  colSpan: number;
  rowSpan: number;
}

export interface TableData {
  headers: TableCellData[][];
  body: TableCellData[][];
  alignments: TableAlign[];
}

function normalizeAlign(raw: string | null | undefined): TableAlign {
  const value = (raw || '').trim().toLowerCase();
  if (value === 'left' || value === 'start') return 'left';
  if (value === 'center') return 'center';
  if (value === 'right' || value === 'end') return 'right';
  return '';
}

function parseSpan(cell: Element, prop: 'colSpan' | 'rowSpan', attr: 'colspan' | 'rowspan'): number {
  const raw = (cell as Partial<HTMLTableCellElement>)[prop];
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 1) return Math.floor(raw);
  const parsed = Number.parseInt(cell.getAttribute(attr) ?? '1', 10);
  return Number.isNaN(parsed) || parsed < 1 ? 1 : parsed;
}

function cellAlignment(cell: Element): TableAlign {
  const inline = (cell as HTMLElement).style?.textAlign;
  return normalizeAlign(inline || cell.getAttribute('align'));
}

const LATEX_ESCAPES: Record<string, string> = {
  '\\': '\\textbackslash{}',
  '&': '\\&',
  '%': '\\%',
  '$': '\\$',
  '#': '\\#',
  '_': '\\_',
  '{': '\\{',
  '}': '\\}',
  '~': '\\textasciitilde{}',
  '^': '\\textasciicircum{}',
  '→': '$\\rightarrow$',
  '←': '$\\leftarrow$',
  '↔': '$\\leftrightarrow$',
  '≤': '$\\le$',
  '≥': '$\\ge$',
  '≠': '$\\neq$',
  '±': '$\\pm$',
  '×': '$\\times$',
  '≈': '$\\approx$',
  '∞': '$\\infty$',
  '✓': '\\checkmark{}',
};

/** Escapes special LaTeX characters and common academic Unicode symbols for tabular cells. */
export function escapeLatexText(value: string): string {
  return value.replace(/[\\&%$#_{}~^→←↔≤≥≠±×≈∞✓]/g, ch => LATEX_ESCAPES[ch] ?? ch);
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/** Escapes table-breaking pipes in prose while leaving `$...$` / `$$...$$` math spans untouched. */
function escapeMarkdownProsePipes(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === '\\' && i + 1 < text.length) {
      out += text.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (text[i] === '$') {
      const dbl = text[i + 1] === '$';
      const delim = dbl ? '$$' : '$';
      const start = i + delim.length;
      if (start < text.length && (dbl || !/\s/.test(text[start]))) {
        let j = start;
        let found = -1;
        while (j < text.length) {
          if (text[j] === '\\') { j += 2; continue; }
          if (dbl ? (text[j] === '$' && text[j + 1] === '$') : (text[j] === '$' && !/\s/.test(text[j - 1]))) {
            found = j;
            break;
          }
          j++;
        }
        if (found > start) {
          out += text.slice(i, found + delim.length);
          i = found + delim.length;
          continue;
        }
      }
    }
    out += text[i] === '|' ? '\\|' : text[i];
    i++;
  }
  return out;
}

function formatMarkdownInlineCode(raw: string): string {
  const singleLine = raw.replace(/\r?\n/g, ' ').replaceAll('|', '\\|');
  let maxTicks = 0;
  for (const match of singleLine.matchAll(/`+/g)) {
    if (match[0].length > maxTicks) maxTicks = match[0].length;
  }
  const fence = '`'.repeat(maxTicks + 1);
  const needsPad = singleLine.startsWith('`')
    || singleLine.endsWith('`')
    || (singleLine.startsWith(' ') && singleLine.endsWith(' ') && singleLine.trim().length > 0);
  return needsPad ? `${fence} ${singleLine} ${fence}` : `${fence}${singleLine}${fence}`;
}

function formatMarkdownHref(href: string): string {
  const safe = href.trim().replaceAll('|', '%7C');
  return /[\s()]/.test(safe) ? `<${safe}>` : safe;
}

function collectCellParts(node: Node, plain: string[], markdown: string[], latex: string[]): void {
  for (const child of node.childNodes) {
    if (child.nodeType === 3) {
      const text = child.textContent ?? '';
      plain.push(text);
      markdown.push(escapeMarkdownProsePipes(text));
      latex.push(escapeLatexText(text));
      continue;
    }
    if (child.nodeType !== 1) continue;
    const element = child as Element;
    const tag = element.tagName.toUpperCase();
    if (tag === 'SCRIPT' || tag === 'STYLE' || (tag === 'BUTTON' && !element.classList?.contains('file-reference'))) continue;
    if (element.classList?.contains('katex')) {
      const tex = element.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim();
      if (tex) {
        plain.push(`$${tex}$`);
        markdown.push(`$${tex}$`);
        latex.push(`$${tex}$`);
        continue;
      }
    }
    if (element.classList?.contains('katex-mathml')) continue;
    if (element.getAttribute('aria-hidden') === 'true' && !element.classList?.contains('katex-html')) continue;
    if (tag === 'BR') {
      plain.push('\n');
      markdown.push('<br>');
      latex.push(' ');
      continue;
    }
    if (tag === 'CODE') {
      const codeText = element.textContent ?? '';
      plain.push(codeText);
      markdown.push(formatMarkdownInlineCode(codeText));
      const escapedCode = escapeLatexText(codeText);
      latex.push(escapedCode.trim() ? `\\texttt{${escapedCode}}` : escapedCode);
      continue;
    }
    if (tag === 'A') {
      const subPlain: string[] = [];
      const subMd: string[] = [];
      const subLatex: string[] = [];
      collectCellParts(element, subPlain, subMd, subLatex);
      plain.push(...subPlain);
      latex.push(...subLatex);
      const href = element.getAttribute('href')?.trim();
      if (href) {
        const label = subMd.join('').trim() || escapeMarkdownProsePipes(href);
        markdown.push(`[${label}](${formatMarkdownHref(href)})`);
      } else {
        markdown.push(...subMd);
      }
      continue;
    }
    if (tag === 'STRONG' || tag === 'B' || tag === 'EM' || tag === 'I' || tag === 'DEL' || tag === 'S') {
      const subPlain: string[] = [];
      const subMd: string[] = [];
      const subLatex: string[] = [];
      collectCellParts(element, subPlain, subMd, subLatex);
      plain.push(...subPlain);
      const innerLatex = subLatex.join('');
      if (innerLatex.trim()) {
        if (tag === 'STRONG' || tag === 'B') latex.push(`\\textbf{${innerLatex}}`);
        else if (tag === 'EM' || tag === 'I') latex.push(`\\emph{${innerLatex}}`);
        else latex.push(innerLatex);
      } else {
        latex.push(innerLatex);
      }
      const innerMd = subMd.join('');
      const marker = tag === 'STRONG' || tag === 'B' ? '**' : tag === 'EM' || tag === 'I' ? '*' : '~~';
      markdown.push(innerMd.trim() ? `${marker}${innerMd}${marker}` : innerMd);
      continue;
    }
    if (tag === 'IMG') {
      const alt = element.getAttribute('alt') ?? '';
      plain.push(alt);
      markdown.push(escapeMarkdownProsePipes(alt));
      latex.push(escapeLatexText(alt));
      continue;
    }
    if (tag === 'INPUT' && element.getAttribute('type') === 'checkbox') {
      const checked = (element as HTMLInputElement).checked ? '[x]' : '[ ]';
      plain.push(checked);
      markdown.push(checked);
      latex.push(checked);
      continue;
    }
    collectCellParts(element, plain, markdown, latex);
  }
}

function extractCell(cell: Element, forceHeader: boolean): TableCellData {
  const plain: string[] = [];
  const markdown: string[] = [];
  const latex: string[] = [];
  collectCellParts(cell, plain, markdown, latex);
  const text = plain
    .join('')
    .replace(/[ \t\r\f]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .trim();
  const markdownText = markdown
    .join('')
    .replace(/[ \t\r\f]+/g, ' ')
    .replace(/ *\n */g, '<br>')
    .replace(/ *<br> */g, '<br>')
    .trim();
  const latexText = latex
    .join('')
    .replace(/[ \t\r\n\f]+/g, ' ')
    .trim();
  return {
    text,
    markdown: markdownText,
    latex: latexText,
    header: forceHeader || cell.tagName.toUpperCase() === 'TH',
    align: cellAlignment(cell),
    colSpan: parseSpan(cell, 'colSpan', 'colspan'),
    rowSpan: parseSpan(cell, 'rowSpan', 'rowspan'),
  };
}

/** Extracts structured header/body rows and column alignments from a DOM `<table>`. */
export function extractTableData(table: Element): TableData {
  const headers: TableCellData[][] = [];
  const body: TableCellData[][] = [];
  const footer: TableCellData[][] = [];

  const readRows = (container: Element, target: TableCellData[][], forceHeader: boolean) => {
    for (const child of container.children) {
      if (child.tagName.toUpperCase() !== 'TR') continue;
      const row: TableCellData[] = [];
      for (const cell of child.children) {
        const tag = cell.tagName.toUpperCase();
        if (tag === 'TH' || tag === 'TD') row.push(extractCell(cell, forceHeader));
      }
      if (row.length > 0) target.push(row);
    }
  };

  let looseRows: TableCellData[][] = [];
  const flushLoose = () => {
    if (!looseRows.length) return;
    for (const row of looseRows) {
      if (headers.length === 0 && body.length === 0 && row.every(cell => cell.header)) {
        headers.push(row);
      } else {
        body.push(row);
      }
    }
    looseRows = [];
  };

  for (const child of table.children) {
    const tag = child.tagName.toUpperCase();
    if (tag === 'TR') {
      const row: TableCellData[] = [];
      for (const cell of child.children) {
        const cellTag = cell.tagName.toUpperCase();
        if (cellTag === 'TH' || cellTag === 'TD') row.push(extractCell(cell, false));
      }
      if (row.length > 0) looseRows.push(row);
      continue;
    }
    flushLoose();
    if (tag === 'THEAD') readRows(child, headers, true);
    else if (tag === 'TBODY') readRows(child, body, false);
    else if (tag === 'TFOOT') readRows(child, footer, false);
  }
  flushLoose();
  for (const row of footer) body.push(row);

  if (headers.length === 0 && body.length > 0) {
    headers.push(body.shift()!.map(cell => ({ ...cell, header: true })));
  }

  const allRows = [...headers, ...body];
  const alignments: TableAlign[] = [];
  const reference = headers[0] ?? allRows[0] ?? [];
  for (const cell of reference) {
    for (let i = 0; i < cell.colSpan; i++) alignments.push(cell.align);
  }
  return { headers, body, alignments };
}

interface GridSlot {
  text: string;
  markdown: string;
  latex: string;
  align: TableAlign;
  colSpan: number;
  origin: boolean;
}

function expandSectionGrid(rows: readonly TableCellData[][]): GridSlot[][] {
  const grid: (GridSlot | undefined)[][] = rows.map(() => []);
  for (let r = 0; r < rows.length; r++) {
    let col = 0;
    for (const cell of rows[r]) {
      while (grid[r][col]) col++;
      const colSpan = Math.max(1, cell.colSpan);
      const rowSpan = Math.min(Math.max(1, cell.rowSpan), rows.length - r);
      const markdownText = cell.markdown ?? escapeMarkdownProsePipes(cell.text).replace(/\r?\n/g, '<br>');
      const latexText = cell.latex ?? escapeLatexText(cell.text);
      for (let dr = 0; dr < rowSpan; dr++) {
        for (let dc = 0; dc < colSpan; dc++) {
          const isOrigin = dr === 0 && dc === 0;
          grid[r + dr][col + dc] = {
            text: isOrigin ? cell.text : '',
            markdown: isOrigin ? markdownText : '',
            latex: isOrigin ? latexText : '',
            align: cell.align,
            colSpan: isOrigin ? colSpan : 1,
            origin: isOrigin,
          };
        }
      }
      col += colSpan;
    }
  }
  const width = grid.reduce((max, row) => Math.max(max, row.length), 0);
  return grid.map(row =>
    Array.from({ length: width }, (_, index) => row[index] ?? { text: '', markdown: '', latex: '', align: '', colSpan: 1, origin: true }),
  );
}

function expandTableGrid(data: TableData): { headerRows: GridSlot[][]; bodyRows: GridSlot[][]; columns: number; alignments: TableAlign[] } {
  const headerRows = expandSectionGrid(data.headers);
  const bodyRows = expandSectionGrid(data.body);
  const columns = Math.max(
    data.alignments.length,
    headerRows.reduce((max, row) => Math.max(max, row.length), 0),
    bodyRows.reduce((max, row) => Math.max(max, row.length), 0),
  );
  const padRow = (row: GridSlot[]): GridSlot[] =>
    row.length >= columns
      ? row
      : [...row, ...Array.from({ length: columns - row.length }, () => ({ text: '', markdown: '', latex: '', align: '' as TableAlign, colSpan: 1, origin: true }))];
  const alignments = Array.from({ length: columns }, (_, index) =>
    data.alignments[index] || headerRows[0]?.[index]?.align || bodyRows[0]?.[index]?.align || '',
  );
  return {
    headerRows: headerRows.map(padRow),
    bodyRows: bodyRows.map(padRow),
    columns,
    alignments,
  };
}

function resolveTableData(input: TableData | Element): TableData {
  return 'headers' in input && 'body' in input ? input : extractTableData(input);
}

function markdownCell(slot: GridSlot): string {
  return slot.markdown.replace(/\r?\n/g, '<br>').trim();
}

function markdownSeparator(align: TableAlign): string {
  if (align === 'left') return ':---';
  if (align === 'center') return ':---:';
  if (align === 'right') return '---:';
  return '---';
}

export function serializeTableToMarkdown(input: TableData | Element): string {
  const { headerRows, bodyRows, columns, alignments } = expandTableGrid(resolveTableData(input));
  if (columns === 0 || (headerRows.length === 0 && bodyRows.length === 0)) return '';
  const allRows = [...headerRows, ...bodyRows];
  const [first, ...rest] = allRows;
  const formatRow = (row: GridSlot[]) => `| ${row.map(markdownCell).join(' | ')} |`;
  const lines = [
    formatRow(first),
    `| ${alignments.map(markdownSeparator).join(' | ')} |`,
    ...rest.map(formatRow),
  ];
  return lines.join('\n');
}

function latexColumnSpec(align: TableAlign): 'l' | 'c' | 'r' {
  if (align === 'center') return 'c';
  if (align === 'right') return 'r';
  return 'l';
}

function formatLatexGridRow(row: readonly GridSlot[], fallbackAligns: readonly TableAlign[]): string {
  const parts: string[] = [];
  for (let col = 0; col < row.length; ) {
    const slot = row[col];
    if (!slot.origin) {
      parts.push('');
      col += 1;
      continue;
    }
    const span = Math.min(Math.max(1, slot.colSpan), row.length - col);
    const content = slot.latex.replace(/\r?\n+/g, ' ').trim();
    const spec = latexColumnSpec(slot.align || fallbackAligns[col] || '');
    if (span > 1) {
      parts.push(`\\multicolumn{${span}}{${spec}}{${content}}`);
    } else {
      parts.push(content);
    }
    col += span;
  }
  return `${parts.join(' & ')} \\\\`;
}

/** Serializes a table into clean booktabs LaTeX (`\begin{tabular}...\end{tabular}`). */
export function serializeTableToLatex(input: TableData | Element): string {
  const { headerRows, bodyRows, columns, alignments } = expandTableGrid(resolveTableData(input));
  if (columns === 0 || (headerRows.length === 0 && bodyRows.length === 0)) return '';
  const colSpec = alignments.map(latexColumnSpec).join('');
  const lines: string[] = [`\\begin{tabular}{${colSpec}}`, '\\toprule'];
  for (const row of headerRows) {
    lines.push(formatLatexGridRow(row, alignments));
  }
  if (headerRows.length > 0 && bodyRows.length > 0) {
    lines.push('\\midrule');
  }
  for (const row of bodyRows) {
    lines.push(formatLatexGridRow(row, alignments));
  }
  lines.push('\\bottomrule', '\\end{tabular}');
  return lines.join('\n');
}

function csvField(value: string): string {
  const singleLine = value.replace(/\r\n/g, '\n');
  return /[",\n\r\u2028\u2029]/.test(singleLine) || singleLine !== singleLine.trim()
    ? `"${singleLine.replaceAll('"', '""')}"`
    : singleLine;
}

export function serializeTableToCsv(input: TableData | Element): string {
  const { headerRows, bodyRows } = expandTableGrid(resolveTableData(input));
  const rows = [...headerRows, ...bodyRows];
  if (rows.length === 0) return '';
  return rows.map(row => row.map(slot => csvField(slot.text)).join(',')).join('\n');
}

// Inline and theme-independent styles so pasted HTML reads cleanly in docs/email
// regardless of whether the user copied from Dark or Light mode.
const HTML_TABLE_STYLE = 'border-collapse:collapse';
const HTML_CELL_STYLE = 'border:1px solid #d0d7de;padding:6px 12px;vertical-align:top';
const HTML_HEADER_CELL_STYLE = `${HTML_CELL_STYLE};background-color:#f6f8fa;color:#1f2328;font-weight:600`;

function renderHtmlCell(cell: TableCellData, isHeader: boolean): string {
  const tag = isHeader || cell.header ? 'th' : 'td';
  const align = cell.align || (tag === 'th' ? 'left' : '');
  const style = `${tag === 'th' ? HTML_HEADER_CELL_STYLE : HTML_CELL_STYLE}${align ? `;text-align:${align}` : ''}`;
  let spans = '';
  if (cell.colSpan > 1) spans += ` colspan="${cell.colSpan}"`;
  if (cell.rowSpan > 1) spans += ` rowspan="${cell.rowSpan}"`;
  const content = escapeHtml(cell.text).replace(/\r?\n/g, '<br>');
  return `<${tag} style="${style}"${spans}>${content}</${tag}>`;
}

export function serializeTableToHtml(input: TableData | Element): string {
  const data = resolveTableData(input);
  if (data.headers.length === 0 && data.body.length === 0) return '';
  const lines: string[] = [`<table style="${HTML_TABLE_STYLE}">`];
  if (data.headers.length > 0) {
    lines.push('  <thead>');
    for (const row of data.headers) {
      lines.push(`    <tr>${row.map(cell => renderHtmlCell(cell, true)).join('')}</tr>`);
    }
    lines.push('  </thead>');
  }
  if (data.body.length > 0) {
    lines.push('  <tbody>');
    for (const row of data.body) {
      lines.push(`    <tr>${row.map(cell => renderHtmlCell(cell, false)).join('')}</tr>`);
    }
    lines.push('  </tbody>');
  }
  lines.push('</table>');
  return lines.join('\n');
}

const PNG_MARGIN = 16;
const PNG_MAX_SCALE = 3;
const PNG_MAX_CANVAS_AREA = 16_777_216;
const PNG_MAX_CANVAS_SIDE = 16_384;

function isTransparentColor(color: string): boolean {
  return !color || color === 'transparent' || /^rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\)$/.test(color);
}

function isOpaqueColor(color: string): boolean {
  return !color.startsWith('rgba(') && !color.includes('/');
}

function canvasFontFor(style: CSSStyleDeclaration): string {
  const fontStyle = style.fontStyle.startsWith('oblique') ? 'oblique' : style.fontStyle;
  return `${fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
}

/**
 * Rasterizes a rendered `<table>` directly onto a canvas using the browser's
 * computed layout and styles (modeled on T3 Code's `tablePng.ts`), avoiding
 * `<foreignObject>` taint issues and matching the active Light/Dark theme.
 */
export async function renderTablePng(table: HTMLTableElement): Promise<Blob> {
  if (!table.isConnected) throw new Error('The table is no longer attached to the document.');
  const view = table.ownerDocument.defaultView ?? window;
  const bounds = table.getBoundingClientRect();
  const width = Math.max(1, bounds.width) + PNG_MARGIN * 2;
  const height = Math.max(1, bounds.height) + PNG_MARGIN * 2;
  const scale = Math.min(
    Math.max(view.devicePixelRatio || 1, 1),
    PNG_MAX_SCALE,
    PNG_MAX_CANVAS_SIDE / width,
    PNG_MAX_CANVAS_SIDE / height,
    Math.sqrt(PNG_MAX_CANVAS_AREA / (width * height)),
  );

  const canvas = table.ownerDocument.createElement('canvas');
  canvas.width = Math.max(1, Math.floor(width * scale));
  canvas.height = Math.max(1, Math.floor(height * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('A 2D canvas context is unavailable.');

  const originX = bounds.left - PNG_MARGIN;
  const originY = bounds.top - PNG_MARGIN;

  // Resolve nearest opaque backdrop behind the table so dark/light themes paint faithfully.
  const backdrops: string[] = [];
  for (let el = table.parentElement; el; el = el.parentElement) {
    const bg = view.getComputedStyle(el).backgroundColor;
    if (isTransparentColor(bg)) continue;
    backdrops.push(bg);
    if (isOpaqueColor(bg)) break;
  }
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  for (let i = backdrops.length - 1; i >= 0; i--) {
    ctx.fillStyle = backdrops[i];
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }

  ctx.scale(scale, scale);
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';

  const snap = (v: number) => Math.round(v * scale) / scale;
  const fontMetrics = new Map<string, { ascent: number; descent: number }>();
  const metricsFor = (font: string) => {
    let m = fontMetrics.get(font);
    if (!m) {
      ctx.font = font;
      const measured = ctx.measureText('x');
      m = {
        ascent: measured.fontBoundingBoxAscent || 10,
        descent: measured.fontBoundingBoxDescent || 3,
      };
      fontMetrics.set(font, m);
    }
    return m;
  };

  const paintBox = (rect: DOMRect, style: CSSStyleDeclaration) => {
    const x = rect.left - originX;
    const y = rect.top - originY;
    const w = rect.width;
    const h = rect.height;
    if (w <= 0 || h <= 0) return;
    if (!isTransparentColor(style.backgroundColor)) {
      const radius = Number.parseFloat(style.borderTopLeftRadius) || 0;
      ctx.fillStyle = style.backgroundColor;
      if (radius > 0 && typeof ctx.roundRect === 'function') {
        ctx.beginPath();
        ctx.roundRect(x, y, w, h, radius);
        ctx.fill();
      } else {
        const sx = snap(x);
        const sy = snap(y);
        ctx.fillRect(sx, sy, Math.max(snap(x + w) - sx, 1 / scale), Math.max(snap(y + h) - sy, 1 / scale));
      }
    }
    const sides = (['Top', 'Right', 'Bottom', 'Left'] as const);
    for (const side of sides) {
      const borderStyle = style[`border${side}Style`];
      const lineWidth = borderStyle === 'none' || borderStyle === 'hidden'
        ? 0
        : Number.parseFloat(style[`border${side}Width`]) || 0;
      const color = style[`border${side}Color`];
      if (lineWidth <= 0 || isTransparentColor(color)) continue;
      ctx.fillStyle = color;
      if (side === 'Top') ctx.fillRect(snap(x), snap(y), w, lineWidth);
      else if (side === 'Bottom') ctx.fillRect(snap(x), snap(y + h - lineWidth), w, lineWidth);
      else if (side === 'Left') ctx.fillRect(snap(x), snap(y), lineWidth, h);
      else ctx.fillRect(snap(x + w - lineWidth), snap(y), lineWidth, h);
    }
  };

  // Pass 1: paint table & cell backgrounds/borders.
  const cells = table.querySelectorAll('th, td');
  paintBox(bounds, view.getComputedStyle(table));
  for (const cell of cells) {
    paintBox(cell.getBoundingClientRect(), view.getComputedStyle(cell));
  }
  // Paint inline code badges inside cells before text.
  for (const codeEl of table.querySelectorAll('code')) {
    const style = view.getComputedStyle(codeEl);
    for (const rect of codeEl.getClientRects()) paintBox(rect, style);
  }

  // Pass 2: paint visible text runs using DOM Range rects so wrapped lines align accurately.
  const range = table.ownerDocument.createRange();
  const walker = table.ownerDocument.createTreeWalker(table, 4 /* NodeFilter.SHOW_TEXT */);
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    const textNode = current as Text;
    const parent = textNode.parentElement;
    if (!parent || parent.closest('.katex-mathml, script, style, [hidden]')) continue;
    const style = view.getComputedStyle(parent);
    if (style.display === 'none' || style.visibility !== 'visible') continue;
    const data = textNode.data;
    const start = data.search(/\S/);
    if (start < 0) continue;
    const end = data.trimEnd().length;
    const font = canvasFontFor(style);
    const { ascent, descent } = metricsFor(font);
    ctx.font = font;
    ctx.fillStyle = style.color;

    range.setStart(textNode, start);
    range.setEnd(textNode, end);
    const rects = range.getClientRects();
    if (rects.length === 1) {
      const rect = rects[0];
      const text = data.slice(start, end).replace(/[ \t\n\r\f]+/g, ' ');
      const baseline = rect.top - originY + (rect.height - ascent - descent) / 2 + ascent;
      ctx.fillText(text, rect.left - originX, baseline);
    } else {
      const slice = data.slice(start, end);
      for (const match of slice.matchAll(/\S+/g)) {
        const wordStart = start + match.index;
        range.setStart(textNode, wordStart);
        range.setEnd(textNode, wordStart + match[0].length);
        const wordRect = range.getClientRects()[0];
        if (!wordRect) continue;
        const baseline = wordRect.top - originY + (wordRect.height - ascent - descent) / 2 + ascent;
        ctx.fillText(match[0], wordRect.left - originX, baseline);
      }
    }
  }

  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(blob => {
      if (blob) resolve(blob);
      else reject(new Error('Failed to encode table PNG.'));
    }, 'image/png');
  });
}
