// pdf.js's stylesheet also styles pdf.js's own app (.sidebar, .dialog) and
// sets a dark color scheme on :root, so it must stay inside the viewer.
// It used to be wrapped in `@scope (.pdf-view)`, but @scope only shipped in
// Chrome 118: on an older Android WebView (Chrome 117) the whole sheet is
// dropped, .page loses its positioning context, and the note layer then
// lays marks out against the scroll container instead of the page —
// highlights and number tags land in the wrong place while the canvas
// still renders. Prefixing every top-level selector with .pdf-view gives
// the same containment in plain CSS every supported browser parses.
// Nested rules (&:hover, @media inside a rule) ride along untouched inside
// their already-prefixed parent; top-level @media blocks are scoped
// recursively. :root becomes .pdf-view itself.
export function scopePdfViewerStyles(css: string): string {
  return scopeBlock(css.replace(/color-scheme:\s*light dark;?/g, ''));
}

function scopeBlock(css: string): string {
  let out = '', i = 0;
  while (i < css.length) {
    const open = findOpenBrace(css, i);
    if (open === -1) { out += css.slice(i); break; }
    const prelude = css.slice(i, open);
    const close = matchingBrace(css, open);
    const body = css.slice(open + 1, close);
    const head = prelude.trim();
    if (/^@(media|supports|layer)\b/.test(head)) out += `${prelude}{${scopeBlock(body)}}`;
    else if (head.startsWith('@')) out += `${prelude}{${body}}`;
    else out += `${prefixSelectors(prelude)}{${body}}`;
    i = close + 1;
  }
  return out;
}

function prefixSelectors(prelude: string): string {
  // Keep leading comments/whitespace outside the selector list.
  const match = prelude.match(/^(\s*(?:\/\*[\s\S]*?\*\/\s*)*)([\s\S]*)$/);
  const [, lead, list] = match!;
  const selectors = splitTopLevel(list, ',').map(selector => {
    const trimmed = selector.trim();
    if (!trimmed) return trimmed;
    if (trimmed === ':root') return '.pdf-view';
    if (trimmed.startsWith(':root ')) return '.pdf-view' + trimmed.slice(5);
    return `.pdf-view ${trimmed}`;
  });
  return lead + selectors.join(', ');
}

// Index of the next '{' that opens a rule block, skipping comments and
// strings; -1 when the rest is only trailing text (comments, whitespace).
function findOpenBrace(css: string, from: number): number {
  for (let i = from; i < css.length; i++) {
    if (css.startsWith('/*', i)) { const end = css.indexOf('*/', i + 2); i = end === -1 ? css.length : end + 1; continue; }
    if (css[i] === '"' || css[i] === "'") { i = skipString(css, i); continue; }
    if (css[i] === '{') return i;
    if (css[i] === ';') return -1; // a stray statement such as @import; leave the rest as-is
  }
  return -1;
}

function matchingBrace(css: string, open: number): number {
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css.startsWith('/*', i)) { const end = css.indexOf('*/', i + 2); i = end === -1 ? css.length : end + 1; continue; }
    if (css[i] === '"' || css[i] === "'") { i = skipString(css, i); continue; }
    if (css[i] === '{') depth++;
    else if (css[i] === '}' && --depth === 0) return i;
  }
  return css.length;
}

function skipString(css: string, quote: number): number {
  for (let i = quote + 1; i < css.length; i++) {
    if (css[i] === '\\') i++;
    else if (css[i] === css[quote]) return i;
  }
  return css.length;
}

function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0, start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.startsWith('/*', i)) { const end = text.indexOf('*/', i + 2); i = end === -1 ? text.length : end + 1; continue; }
    if (text[i] === '"' || text[i] === "'") { i = skipString(text, i); continue; }
    if ('(['.includes(text[i])) depth++;
    else if (')]'.includes(text[i])) depth--;
    else if (text[i] === separator && depth === 0) { parts.push(text.slice(start, i)); start = i + 1; }
  }
  parts.push(text.slice(start));
  return parts;
}
