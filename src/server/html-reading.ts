import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { devNull } from 'node:os';
import path from 'node:path';
import { execCommand, findExecutable } from '../../bin/agent-paths.mjs';
import type { ErrorReport, HtmlReadingState } from '../shared.ts';
import { buildErrorReport } from '../../engine/src/core/error-report.ts';
import { DATA } from './paths.ts';
import { documentFormat } from './paper-format.ts';
import { parse, serialize, type DefaultTreeAdapterMap } from 'parse5';
import { annotateHtmlAnchors, buildHtmlSourceIndex, headingKey, headingTitleText, sourceSectionTitles, type HtmlSourceIndex } from './html-anchors.ts';
import type { TaskCenter } from './task-center.ts';

// HTML reading mode: the LaTeX manuscript converted to HTML+MathML by
// latexml-oxide, so a phone can read it as flowing text instead of PDF
// pages. Conversion is asynchronous and cached by a fingerprint of the
// sources; the state route starts it when needed and reports progress,
// while the content and asset routes serve one finished conversion by key.
// Opening a paper also prewarms the conversion in the background (see
// prewarm): it starts after the PDF build is no longer running, so switching
// to HTML reading may find it ready instead of waiting for the converter then.

const TIMEOUT_MS = 600_000;
// A failed conversion is not retried on every poll; after this long the
// next state request tries again, so a transient failure (or a converter
// installed meanwhile) recovers without a source edit.
const FAILURE_RETRY_MS = 60_000;
// Prewarm checks ride the manuscript poll, which fires far more often than
// sources change; fingerprinting the paper on every poll would cost more
// than the wait it saves. One check per paper per interval is plenty: a
// source edit starts converting at most this long after the next poll, and
// opening HTML reading itself always checks at once through state().
const PREWARM_INTERVAL_MS = 5_000;
// Prewarming is background work nobody asked for yet, so it also waits out
// the startup rush (agents connecting, the first PDF build) and runs one
// paper at a time across the whole server. Opening HTML reading itself
// never waits in this queue: state() converts at once.
const PREWARM_DELAY_MS = 15_000;
// Finished conversions kept per document, newest first. The reader may
// still be showing an older one while a newer source converts.
const KEEP_BUILDS = 4;
// Text sources are hashed by content; everything else the converter might
// read (figures, data) is hashed by name, size and mtime. Hashing every
// binary on each poll would cost more than it saves, and a same-size,
// same-mtime swap of a figure is the accepted blind spot.
const CONTENT_EXTENSIONS = new Set(['.tex', '.bib', '.sty', '.cls', '.bst', '.bbl']);
const SKIP_DIRS = new Set(['.git', 'node_modules']);
const BUILD_ARTIFACT = /\.(?:aux|log|out|toc|lof|lot|fls|fdb_latexmk|synctex\.gz)$/i;
const KEY_PATTERN = /^[a-f0-9]{32}$/;
const ASSET_MIME: Record<string, string> = {
  '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.avif': 'image/avif',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
};

export interface Converter { command: string; args?: string[] }
type Resolved = { converter: Converter } | { error: string };

/** Finds latexml-oxide: PAPILOT_LATEXML_OXIDE first, then the converter
 *  bundled with Papilot Desktop (PAPILOT_BUNDLED_LATEXML_OXIDE_PATH, set by
 *  the desktop shell), then PATH. A configured path that does not resolve is
 *  reported, not silently replaced; a bundled path that is missing or not
 *  executable (for example a Windows binary seen from WSL) falls through to
 *  PATH instead of failing. */
export function resolveConverter(env: NodeJS.ProcessEnv = process.env): Resolved {
  const configured = env.PAPILOT_LATEXML_OXIDE?.trim();
  if (configured) {
    const found = findExecutable(configured, env);
    if (found) return { converter: { command: found } };
    return { error: `PAPILOT_LATEXML_OXIDE is set to "${configured}", which is not an executable file. Point it at the latexml-oxide binary, or unset it to use the bundled converter or search PATH.` };
  }
  const bundled = env.PAPILOT_BUNDLED_LATEXML_OXIDE_PATH?.trim();
  if (bundled) {
    const found = findExecutable(bundled, env);
    if (found) return { converter: { command: found } };
  }
  // On Windows the .exe names come first: searching the bare name appends
  // PATHEXT, which finds the same file under an upper-case extension.
  const names = process.platform === 'win32'
    ? ['latexml_oxide.exe', 'latexml-oxide.exe', 'latexml_oxide', 'latexml-oxide']
    : ['latexml_oxide', 'latexml-oxide', 'latexml_oxide.exe', 'latexml-oxide.exe'];
  for (const name of names) {
    const found = findExecutable(name, env);
    if (found) return { converter: { command: found } };
  }
  return { error: 'HTML reading needs the latexml-oxide converter, which was not found. Papilot Desktop bundles it on supported platforms; otherwise install latexml-oxide so `latexml_oxide` is on PATH, or set PAPILOT_LATEXML_OXIDE to its full path, then reopen the paper.' };
}

/** The files that can change the conversion: tracked files plus untracked
 *  ones Git does not ignore, so a new chapter or figure counts before it is
 *  committed. Falls back to walking the tree outside a Git repository. */
async function sourceFiles(root: string): Promise<string[]> {
  try {
    const out = await execCommand('git', ['-C', root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'], { timeout: 30_000 });
    const files = out.split('\0').filter(Boolean);
    if (files.length) {
      // Ignored files are usually build output, but a generated .bbl or a
      // script-written table .tex is a real conversion input: include
      // ignored text sources so editing one still refreshes the HTML.
      try {
        const ignored = await execCommand('git', ['-C', root, 'ls-files', '--others', '--ignored', '--exclude-standard', '-z'], { timeout: 30_000 });
        for (const file of ignored.split('\0').filter(Boolean))
          if (CONTENT_EXTENSIONS.has(path.extname(file).toLowerCase())) files.push(file);
      } catch { /* the tracked set alone still fingerprints */ }
      // Build artifacts never feed the conversion; the converter's own
      // .latexml.log lands beside the source, and fingerprinting it would
      // retrigger conversion forever.
      return [...new Set(files)].filter(file => !BUILD_ARTIFACT.test(file)).sort();
    }
  } catch { /* not a Git repository, or no git: walk instead */ }
  const files: string[] = [];
  const walk = (dir: string, prefix: string) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name)) walk(path.join(dir, entry.name), `${prefix}${entry.name}/`); }
      else if (entry.isFile() && !/\.(?:aux|log|out|toc|lof|lot|fls|fdb_latexmk|synctex\.gz)$/i.test(entry.name)) files.push(`${prefix}${entry.name}`);
    }
  };
  walk(root, '');
  return files.sort();
}

/** A fingerprint of everything the conversion reads. Stable while the
 *  sources are untouched; any content edit to a text source, and any
 *  add/remove/resize/retime of another file, changes it. */
export async function sourceFingerprint(root: string, document: string): Promise<string> {
  const hash = createHash('sha256');
  // Bump when the conversion input or pipeline changes (v6 counts inline headings for body
  // completeness), so old converted HTML is rebuilt.
  hash.update(`html-reading-v6\0document\0${document}\0`);
  for (const file of await sourceFiles(root)) {
    const absolute = path.join(root, file);
    let stat: fs.Stats;
    try { stat = await fs.promises.stat(absolute); } catch { continue; }
    if (!stat.isFile()) continue;
    hash.update(`file\0${file}\0`);
    if (CONTENT_EXTENSIONS.has(path.extname(file).toLowerCase())) {
      hash.update(await fs.promises.readFile(absolute).catch(() => Buffer.alloc(0)));
    } else {
      hash.update(`${stat.size}\0${Math.trunc(stat.mtimeMs)}`);
    }
    hash.update('\0');
  }
  // 128 bits is plenty to name one paper's conversions in a URL.
  return hash.digest('hex').slice(0, 32);
}

const DANGEROUS_URL = /^\s*(?:javascript|vbscript|data\s*:\s*text\/html)/i;
const ABSOLUTE_URL = /^(?:[a-z][a-z\d+.-]*:|\/\/|\/|#)/i;

/** Rewrites one relative reference to the asset route; anything absolute,
 *  a fragment, or a script URL is left for the caller to neutralize. */
function rewriteReference(value: string, assetUrl: (relpath: string) => string): string {
  const trimmed = value.trim();
  if (!trimmed || ABSOLUTE_URL.test(trimmed) || DANGEROUS_URL.test(trimmed)) return value;
  const [target, fragment] = trimmed.split('#', 2);
  const relpath = target.split('?', 1)[0];
  if (!relpath) return value;
  let decoded = relpath;
  try { decoded = decodeURIComponent(relpath); } catch { /* keep as written */ }
  const safeFragment = fragment?.replace(/["<>\s]/g, char => encodeURIComponent(char));
  return assetUrl(decoded.replace(/^\.\//, '')) + (safeFragment ? `#${safeFragment}` : '');
}

/** Makes converted HTML safe to serve from Papilot's own origin and points
 *  its relative css/image references at the asset route. The converter's
 *  output is derived from the author's sources, which may include raw HTML
 *  or links the author did not write, so scripts, event handlers and
 *  script URLs never reach the reader. */
const REMOVED_ELEMENTS = new Set(['script', 'iframe', 'object', 'embed', 'base', 'form', 'button', 'input', 'isindex', 'select', 'textarea']);
const URL_ATTRIBUTES = new Set(['href', 'src', 'xlink:href', 'action', 'formaction', 'poster']);

// When the converter raw-loads a local ctex (pdftex engine + inputenc),
// stored arguments such as \abstracttitle{摘要} come back as UTF-8 bytes
// decoded as Latin-1 ("æè¦"), while body text converts cleanly. Repair
// that one shape in text nodes: a run of Latin-1 characters that is valid
// UTF-8 for CJK text. Anything else (real Latin-1 prose included) is left
// exactly as written.
const MOJIBAKE_RUN = /(?:[\u00c2-\u00df][\u0080-\u00bf]|[\u00e0-\u00ef][\u0080-\u00bf]{2}|[\u00f0-\u00f4][\u0080-\u00bf]{3})+/g;
const CJK = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af\uff00-\uffef]/;

export function repairMojibake(text: string): string {
  return text.replace(MOJIBAKE_RUN, run => {
    const bytes = Buffer.from([...run].map(char => char.charCodeAt(0)));
    try {
      const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      return CJK.test(decoded) ? decoded : run;
    } catch { return run; }
  });
}

// latexml-oxide 0.8.0 binds xeCJK's font commands to the legacy
// [options]{font} order only. Real xeCJK also accepts the fontspec order
// {font}[options] by reading the trailing bracket after the font, so a
// manuscript written that way converts with the unconsumed option list left
// as body text. Normalize those commands in a staged copy of the sources
// before conversion; the paper's files and other commands stay untouched.
const CJK_FONT_COMMAND_ARGS: Record<string, number> = {
  setCJKmainfont: 1,
  setCJKsansfont: 1,
  setCJKmonofont: 1,
  setCJKmathfont: 1,
  CJKfontspec: 1,
  setCJKfamilyfont: 2,
  setCJKfallbackfamilyfont: 2,
};
// Real xeCJK defines this alias to \setCJKmainfont; latexml-oxide 0.8.0
// leaves it undefined, which injects an error span and raw text into HTML.
const CJK_FONT_COMMAND_ALIASES: Record<string, string> = { setCJKromanfont: 'setCJKmainfont' };
const NORMALIZE_SOURCE_EXTENSIONS = new Set(['.tex', '.sty', '.cls', '.ltx']);
const VERBATIM_ENVIRONMENTS = new Set(['verbatim', 'verbatim*', 'Verbatim', 'BVerbatim', 'LVerbatim', 'lstlisting', 'minted', 'alltt', 'comment']);

function skipSourceGap(source: string, start: number): number {
  let i = start;
  while (i < source.length) {
    const ch = source[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f') { i++; continue; }
    if (ch === '%') {
      while (i < source.length && source[i] !== '\n' && source[i] !== '\r') i++;
      continue;
    }
    break;
  }
  return i;
}

function readBraceGroup(source: string, start: number): number | null {
  if (source[start] !== '{') return null;
  let depth = 0;
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\\') { i++; continue; }
    if (ch === '%') {
      while (i + 1 < source.length && source[i + 1] !== '\n' && source[i + 1] !== '\r') i++;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return i + 1;
  }
  return null;
}

function readBracketOption(source: string, start: number): number | null {
  if (source[start] !== '[') return null;
  let braces = 0;
  for (let i = start + 1; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\\') { i++; continue; }
    if (ch === '%') {
      while (i + 1 < source.length && source[i + 1] !== '\n' && source[i + 1] !== '\r') i++;
      continue;
    }
    if (ch === '{') braces++;
    else if (ch === '}' && braces > 0) braces--;
    else if (ch === ']' && braces === 0) return i + 1;
  }
  return null;
}

function readControlToken(source: string, start: number): number | null {
  if (source[start] === '{') return readBraceGroup(source, start);
  if (source[start] !== '\\') return null;
  const match = /^\\(?:[A-Za-z@]+|[\s\S])/.exec(source.slice(start));
  return match ? start + match[0].length : null;
}

function skipInlineListing(source: string, afterName: number, languageArg: boolean): number | null {
  let p = languageArg ? skipSourceGap(source, afterName) : afterName;
  if (languageArg && source[p] === '{') {
    const end = readBraceGroup(source, p);
    if (end === null) return null;
    p = end;
  }
  p = skipSourceGap(source, p);
  if (source[p] === '[') {
    const end = readBracketOption(source, p);
    if (end === null) return null;
    p = skipSourceGap(source, end);
  }
  if (source[p] === '{') return readBraceGroup(source, p);
  const delimiter = source[p];
  if (!delimiter || /\s/.test(delimiter)) return null;
  for (let i = p + 1; i < source.length; i++) {
    if (source[i] === delimiter) return i + 1;
    if (source[i] === '\n' || source[i] === '\r') return null;
  }
  return null;
}

export function normalizeCjkFontOptions(source: string): string {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '%') {
      let end = i;
      while (end < source.length && source[end] !== '\n' && source[end] !== '\r') end++;
      out += source.slice(i, end);
      i = end;
      continue;
    }
    if (ch !== '\\') { out += ch; i++; continue; }
    const command = /^\\([A-Za-z@]+)/.exec(source.slice(i));
    if (!command) { out += source.slice(i, i + 2); i += 2; continue; }
    const name = command[1], nameEnd = i + command[0].length;
    const commandSlice = source.slice(i, nameEnd);
    const canonicalName = CJK_FONT_COMMAND_ALIASES[name] ?? name;
    const commandText = canonicalName === name ? commandSlice : `\\${canonicalName}`;
    if (name === 'verb') {
      let p = nameEnd;
      if (source[p] === '*') p++;
      const delimiter = source[p];
      if (delimiter && delimiter !== '\r' && delimiter !== '\n') {
        let end = p + 1;
        while (end < source.length && source[end] !== delimiter && source[end] !== '\r' && source[end] !== '\n') end++;
        if (source[end] === delimiter) { out += source.slice(i, end + 1); i = end + 1; continue; }
      }
      out += commandSlice; i = nameEnd; continue;
    }
    if (name === 'lstinline' || name === 'mintinline') {
      const end = skipInlineListing(source, nameEnd, name === 'mintinline');
      if (end !== null) { out += source.slice(i, end); i = end; continue; }
      out += commandSlice; i = nameEnd; continue;
    }
    if (name === 'begin') {
      const env = /^\s*\{([A-Za-z*]+)\}/.exec(source.slice(nameEnd));
      if (env && VERBATIM_ENVIRONMENTS.has(env[1])) {
        const endMarker = `\\end{${env[1]}}`;
        const end = source.indexOf(endMarker, nameEnd + env[0].length);
        if (end >= 0) { out += source.slice(i, end + endMarker.length); i = end + endMarker.length; continue; }
      }
    }
    if (name === 'newCJKfontfamily') {
      let p = skipSourceGap(source, nameEnd);
      if (source[p] === '[') {
        const leadingEnd = readBracketOption(source, p);
        if (leadingEnd === null) { out += commandSlice; i = nameEnd; continue; }
        p = skipSourceGap(source, leadingEnd);
      }
      const tokenEnd = readControlToken(source, p);
      if (tokenEnd !== null) {
        const fontStart = skipSourceGap(source, tokenEnd);
        const fontEnd = readBraceGroup(source, fontStart);
        if (fontEnd !== null) {
          const optionStart = skipSourceGap(source, fontEnd);
          const optionEnd = readBracketOption(source, optionStart);
          if (optionEnd !== null) {
            out += commandText + source.slice(nameEnd, tokenEnd) + source.slice(tokenEnd, fontStart) +
              source.slice(optionStart, optionEnd) + source.slice(fontEnd, optionStart) + source.slice(fontStart, fontEnd);
            i = optionEnd;
            continue;
          }
        }
      }
      out += commandSlice; i = nameEnd; continue;
    }
    const argCount = CJK_FONT_COMMAND_ARGS[canonicalName];
    if (!argCount) { out += commandSlice; i = nameEnd; continue; }
    const leadingOption = skipSourceGap(source, nameEnd);
    if (source[leadingOption] === '[') {
      if (canonicalName !== name) {
        const optionEnd = readBracketOption(source, leadingOption);
        if (optionEnd !== null) {
          const fontEnd = readBraceGroup(source, skipSourceGap(source, optionEnd));
          if (fontEnd !== null) {
            out += commandText + source.slice(nameEnd, fontEnd);
            i = fontEnd;
            continue;
          }
        }
      }
      out += commandSlice; i = nameEnd; continue;
    }
    const args: { start: number; end: number }[] = [];
    let cursor = nameEnd;
    let valid = true;
    for (let n = 0; n < argCount; n++) {
      const start = skipSourceGap(source, cursor);
      const end = readBraceGroup(source, start);
      if (end === null) { valid = false; break; }
      args.push({ start, end });
      cursor = end;
    }
    if (!valid) { out += commandSlice; i = nameEnd; continue; }
    const font = args[args.length - 1];
    const optionStart = skipSourceGap(source, font.end);
    const optionEnd = readBracketOption(source, optionStart);
    if (optionEnd === null) { out += commandSlice; i = nameEnd; continue; }
    out += commandText + source.slice(nameEnd, font.start) + source.slice(optionStart, optionEnd) +
      source.slice(font.end, optionStart) + source.slice(font.start, font.end);
    i = optionEnd;
  }
  return out;
}

function relativeInside(root: string, file: string): string | null {
  const resolved = path.resolve(root, file.replace(/\\/g, '/'));
  const relative = path.relative(root, resolved);
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative : null;
}

/** Mirrors the paper into a staged copy when a source file needs the xeCJK
 *  order rewrite, and returns that copy's root plus the document's path
 *  inside it. The converter resolves \input, \include and figures relative
 *  to the document it is handed, so a copy holding only the rewritten files
 *  would convert the paper with its chapters missing: every source file is
 *  copied and the rewritten ones are replaced. */
async function stageConverterSource(root: string, document: string, stageRoot: string): Promise<{ root: string; document: string } | undefined> {
  const documentRelative = relativeInside(root, document);
  if (!documentRelative) return undefined;
  const files = await sourceFiles(root);
  const candidates = new Set<string>([documentRelative]);
  for (const file of files) {
    const relative = relativeInside(root, file);
    if (relative && NORMALIZE_SOURCE_EXTENSIONS.has(path.extname(relative).toLowerCase())) candidates.add(relative);
  }
  const changed = new Map<string, string>();
  for (const relative of candidates) {
    let text: string;
    try { text = await fs.promises.readFile(path.join(root, relative), 'utf8'); } catch { continue; }
    const normalized = normalizeCjkFontOptions(text);
    if (normalized !== text) changed.set(relative, normalized);
  }
  if (!changed.size) return undefined;
  const absoluteStageRoot = path.resolve(stageRoot);
  const stagedPath = (relative: string): string | null => {
    const target = path.resolve(absoluteStageRoot, relative);
    const inside = path.relative(absoluteStageRoot, target);
    return !inside || inside.startsWith('..') || path.isAbsolute(inside) ? null : target;
  };
  for (const file of files) {
    const relative = relativeInside(root, file);
    if (!relative) continue;
    const target = stagedPath(relative);
    if (!target) continue;
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.copyFile(path.join(root, relative), target).catch(() => undefined);
  }
  for (const [relative, text] of changed) {
    const target = stagedPath(relative);
    if (!target) continue;
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(target, text);
  }
  const stagedDocument = stagedPath(documentRelative);
  return stagedDocument && fs.existsSync(stagedDocument) ? { root: absoluteStageRoot, document: documentRelative } : undefined;
}

type DocNode = DefaultTreeAdapterMap['node'];

/** Visible in the reading surface: not document apparatus, and not hidden by
 *  an attribute or inline style. */
const visibleInDocument = (node: DocNode) => !('tagName' in node) || (
  !['head', 'style', 'template', 'nav', 'noscript'].includes(node.tagName)
  && !node.attrs.some(attr => attr.name === 'hidden' || (attr.name === 'style'
    && /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(attr.value))));

const isHeadingNode = (node: DocNode) => 'tagName' in node && /^h[1-6]$/.test(node.tagName);

// Part, chapter, section and appendix wrappers are the divisions whose headings
// and bodies the completeness check owes. A subsection is content of its parent
// division, not a division of its own.
const DIVISION_CLASS = /\bltx_(?:part|chapter|section|appendix)\b/;
const isDivisionNode = (node: DocNode) => 'tagName' in node
  && node.attrs.some(attr => attr.name === 'class' && DIVISION_CLASS.test(attr.value));

/** Whether a node holds typeset content of its own. `own` false skips nested
 *  divisions, so a division with no paragraph of its own cannot borrow a
 *  subsection's body to look complete. */
const hasBody = (node: DocNode, own = true): boolean => {
  if (!visibleInDocument(node) || isHeadingNode(node)) return false;
  if (!own && isDivisionNode(node)) return false;
  if ('value' in node) return Boolean(node.value.trim());
  if ('tagName' in node && node.tagName === 'img') return node.attrs.some(a => a.name === 'src' && a.value !== '#');
  return 'childNodes' in node && node.childNodes.some(child => hasBody(child, false));
};

/** Text of a heading as the page shows it. Typeset math is dropped: the same
 *  formula reads differently in source and HTML, so it never decides a title. */
function headingLabel(node: DocNode, visible: (node: DocNode) => boolean = visibleInDocument): string {
  const parts: string[] = [];
  const visit = (current: DocNode) => {
    if (!visible(current)) return;
    if ('value' in current) { parts.push(current.value); return; }
    if ('tagName' in current && ['math', 'annotation', 'svg'].includes(current.tagName)) return;
    if ('childNodes' in current) for (const child of current.childNodes) visit(child);
  };
  visit(node);
  return parts.join('').replace(/\s+/g, ' ').trim();
}

const titleKey = (title: string) => headingKey(headingTitleText(title));

function convertedSectionCount(html: string, titles: ReturnType<typeof sourceSectionTitles>): number {
  const document = sanitizedDocument(html, value => value);
  let sections = 0, position = 0, plain = 0, structured = false;
  const visit = (node: DocNode) => {
    if (!visibleInDocument(node) || !('childNodes' in node)) return;
    if (isDivisionNode(node)) {
      structured = true;
      const expected = titles[position++];
      const label = node.childNodes.find(child => visibleInDocument(child) && isHeadingNode(child));
      // An empty wrapper alone is never evidence that a heading survived. A
      // division that has no paragraph of its own only owes its heading, and
      // the title is compared as text: markup, math and a wrapped source line
      // all print differently from the way they are written.
      const expectedKey = expected ? titleKey(expected.title) : '';
      if (hasBody(node) || (expected?.bodyless && label
        && (!expectedKey || headingKey(headingLabel(label)).endsWith(expectedKey)))) sections++;
      // A division can sit inside another (a boxed or minipage section): its
      // wrapper is nested, and it still counts.
    }
    // Plain HTML has no division wrappers. Require the next source heading and body content before another heading.
    let pending = false;
    for (const child of node.childNodes) {
      if (!visibleInDocument(child)) continue;
      if (isHeadingNode(child)) {
        const expectedKey = titles[plain] ? titleKey(titles[plain].title) : '';
        pending = Boolean(titles[plain]) && (!expectedKey || headingKey(headingLabel(child)).endsWith(expectedKey));
      } else if (pending && hasBody(child)) { plain++; pending = false; }
      visit(child);
    }
  };
  visit(document);
  return structured ? sections : plain;
}

/** Whether a converted page shows any typeset body content at all. */
function convertedHasContent(html: string): boolean {
  return hasBody(sanitizedDocument(html, value => value));
}

/** The heading texts the converted page shows, each reduced to the key a
 *  source title is compared by: whitespace collapsed, math dropped, letters
 *  and digits folded. */
function visibleHeadings(html: string): string[] {
  const document = sanitizedDocument(html, value => value);
  const found: string[] = [];
  const visit = (node: DocNode) => {
    if (!('childNodes' in node)) return;
    if (isHeadingNode(node)) {
      const label = headingLabel(node, () => true);
      if (label) found.push(headingKey(label));
      return;
    }
    for (const child of node.childNodes) visit(child);
  };
  visit(document);
  return found;
}

/** The incomplete-conversion error: how much is missing, which sections when
 *  their titles are literal text, and what the reader can do about it. */
function incompleteConversion(found: number, expected: number, html: string, titles: ReturnType<typeof sourceSectionTitles>): Error {
  const headings = visibleHeadings(html);
  const missing = titles
    .map(item => item.title)
    // A title built from macros or math cannot be matched against the
    // converted heading, so it is never named as missing.
    .filter(title => title && !/[\\{}$]/.test(title))
    .filter(title => { const key = titleKey(title); return !key || !headings.some(heading => heading.endsWith(key)); });
  const named = missing.length
    ? ` Missing: ${missing.slice(0, 3).join(', ')}${missing.length > 3 ? ` and ${missing.length - 3} more` : ''}.`
    : '';
  return new Error(`HTML conversion is incomplete (${found} of ${expected} sections with visible content).${named}`
    + ' The converted page cannot show the whole paper; try building again, and open the PDF meanwhile.');
}

/** The converter exited cleanly but the page has nothing to read: a paper
 *  without headings has no other evidence that its text survived. */
function emptyConversion(): Error {
  return new Error('HTML conversion produced no visible content: the converter returned a page with nothing to read.'
    + ' The converted page cannot show the whole paper; try building again, and open the PDF meanwhile.');
}

/** Thrown when the sources moved on while converting. The output describes a
 *  version nobody is looking at, so reporting it as this paper's failure
 *  would be a false alarm: the reader is offered the current sources instead. */
class StaleSources extends Error {}

export function sanitizeHtml(html: string, assetUrl: (relpath: string) => string, anchors?: HtmlSourceIndex): string {
  const document = sanitizedDocument(html, assetUrl);
  if (anchors) annotateHtmlAnchors(document, anchors);
  return serialize(document);
}

function sanitizedDocument(html: string, assetUrl: (relpath: string) => string) {
  const document = parse(html);
  const visit = (node: DefaultTreeAdapterMap['node']) => {
    if (!('childNodes' in node)) return;
    node.childNodes = node.childNodes.filter(child => {
      if (!('tagName' in child)) return true;
      // Vector figures (a PDF/EPS \includegraphics) come out of the
      // converter as <object type="image/svg+xml" data="fig.svg">, not
      // <img>. Dropping every object made those figures vanish; as an
      // <img> the same file displays under the img-src policy and cannot
      // run script the way an embedded document could.
      if (child.tagName === 'object' || child.tagName === 'embed') {
        const type = child.attrs.find(attr => attr.name === 'type')?.value.trim().toLowerCase();
        const source = child.tagName === 'object' ? 'data' : 'src';
        const data = child.attrs.find(attr => attr.name === source)?.value.trim();
        if (type === 'image/svg+xml' && data && !ABSOLUTE_URL.test(data) && !/[\x00-\x1f\\]/.test(data)) {
          child.tagName = 'img';
          child.nodeName = 'img';
          child.attrs = child.attrs.filter(attr => ['id', 'class', 'width', 'height', 'alt', 'title'].includes(attr.name));
          child.attrs.push({ name: 'src', value: data });
          if (!child.attrs.some(attr => attr.name === 'alt')) child.attrs.push({ name: 'alt', value: '' });
          child.childNodes = [];
          return true;
        }
        return false;
      }
      if (REMOVED_ELEMENTS.has(child.tagName)) return false;
      // Any http-equiv meta can refresh-navigate the frame; charset and
      // viewport metas stay.
      if (child.tagName === 'meta' && child.attrs.some(attr => attr.name === 'http-equiv')) return false;
      return true;
    });
    for (const child of node.childNodes) {
      if (child.nodeName === '#text' && 'value' in child) child.value = repairMojibake(child.value);
      if ('tagName' in child) {
        // Anchor attributes are Papilot's own, injected below from the
        // source; a converter emitting them must not spoof a location.
        child.attrs = child.attrs.filter(attr => !/^on/i.test(attr.name) && !/^data-papilot-/i.test(attr.name));
        for (const attr of child.attrs) {
          if (URL_ATTRIBUTES.has(attr.name)) {
            attr.value = DANGEROUS_URL.test(attr.value) ? '#' : rewriteReference(attr.value, assetUrl);
          } else if (attr.name === 'srcset') {
            attr.value = attr.value.split(',').map(part => {
              const [url, ...rest] = part.trim().split(/\s+/);
              if (!url || DANGEROUS_URL.test(url)) return part;
              return [rewriteReference(url, assetUrl), ...rest].join(' ');
            }).join(', ');
          } else if (attr.name === 'style') {
            attr.value = rewriteCssUrls(attr.value, assetUrl);
          }
        }
        if (child.tagName === 'style') {
          for (const text of child.childNodes)
            if ('value' in text) text.value = rewriteCssUrls(text.value, assetUrl);
        }
      }
      visit(child);
    }
  };
  visit(document);
  return document;
}

/** Points relative url(...) references in a stylesheet at the asset route,
 *  since the stylesheet itself is served from there. */
export function rewriteCssUrls(css: string, assetUrl: (relpath: string) => string): string {
  return css.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\)/gi, (whole, dq?: string, sq?: string, bare?: string) => {
    const value = (dq ?? sq ?? bare ?? '').trim();
    if (DANGEROUS_URL.test(value)) return 'url("")';
    const rewritten = rewriteReference(value, assetUrl);
    return rewritten === value ? whole : `url("${rewritten}")`;
  });
}

/** Resolves `relpath` inside a finished conversion's directory, or null
 *  when it escapes, names the bookkeeping file, or is not a file. */
export function assetFile(buildDir: string, relpath: string): string | null {
  const cleaned = relpath.trim().split(/[?#]/, 1)[0];
  if (!cleaned || cleaned.includes('\0') || cleaned.startsWith('/') || cleaned.startsWith('\\\\') || /^[a-z][a-z\d+.-]*:/i.test(cleaned)) return null;
  let decoded: string;
  try { decoded = decodeURIComponent(cleaned); } catch { return null; }
  if (!decoded || decoded.includes('\0') || path.isAbsolute(decoded) || /^[a-z]:[\\/]/i.test(decoded)) return null;
  const resolved = path.resolve(buildDir, decoded.replace(/\\/g, '/'));
  const inside = path.relative(buildDir, resolved);
  if (!inside || inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) return null;
  if (inside.toLowerCase() === 'meta.json') return null;
  try {
    // A symlink inside the cache must not lead out of it.
    const real = fs.realpathSync(resolved), realBase = fs.realpathSync(buildDir);
    const realInside = path.relative(realBase, real);
    if (!realInside || realInside === '..' || realInside.startsWith(`..${path.sep}`) || path.isAbsolute(realInside)) return null;
    return fs.statSync(real).isFile() ? real : null;
  } catch { return null; }
}

interface BuildMeta { key: string; projectId: string; document: string; builtAt: number }
interface Job { key: string; wanted?: string; taskId?: string; background?: boolean; stop?: AbortController; done: Promise<void>; waiters: Set<() => void> }
interface Failure { projectId: string; key: string; error: string; report: ErrorReport; at: number }
interface FileStamp { size: number; mtimeMs: number; ino: number }
interface CachedContent {
  projectId: string;
  key: string;
  root: string;
  htmlStamp: FileStamp;
  metaStamp?: FileStamp;
  sourceFiles?: string[];
  missedPaths?: string[];
  sourceDigest?: string;
  result: { html: string; anchored: boolean };
}

const fileStamp = (file: string): Promise<FileStamp | null> =>
  fs.promises.stat(file).then(stat => (stat.isFile() ? { size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino } : null)).catch(() => null);
const sameStamp = (a: FileStamp | undefined, b: FileStamp | null): boolean =>
  Boolean(a && b && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino);

async function digestSources(root: string, files: string[]): Promise<string | null> {
  const hash = createHash('sha256');
  for (const rel of files) {
    let data: Buffer;
    try { data = await fs.promises.readFile(path.join(root, rel)); }
    catch { return null; }
    hash.update(rel);
    hash.update('\0');
    hash.update(data);
    hash.update('\0');
  }
  return hash.digest('hex');
}

async function anyFileExists(root: string, files: string[]): Promise<boolean> {
  for (const rel of files) {
    const exists = await fs.promises.stat(path.join(root, rel)).then(stat => stat.isFile()).catch(() => false);
    if (exists) return true;
  }
  return false;
}

const logTail = (text: string) => text.trim().slice(-2000);

export class HtmlReading {
  private readonly cacheRoot: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly converterOverride?: Converter;
  private readonly jobs = new Map<string, Job>();
  private readonly failures = new Map<string, Failure>();
  // Sanitized documents by (projectId, key, resolved root). Validated against disk build files and source contents on hit; unanchored or failed anchoring results are never cached. Kept small: one page's HTML is about a megabyte.
  private readonly contentCache = new Map<string, CachedContent>();
  private readonly prewarmChecks = new Map<string, { projectId: string; at: number }>();
  private readonly projectEpochs = new Map<string, number>();
  private readonly prewarmIntervalMs: number;
  private readonly prewarmReadyAt: number;
  private readonly prewarmQueue: { slot: string; projectId: string; root: string; document: string; canStart?: () => boolean; deferred?: boolean }[] = [];
  private prewarmRunning = false;
  private prewarmDelay?: NodeJS.Timeout;
  private prewarmWake?: () => void;
  private closed = false;
  /** Global task center shared with the server routes; attached by buildApp. */
  taskCenter?: TaskCenter;

  constructor(options: { cacheRoot?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; converter?: Converter; prewarmIntervalMs?: number; prewarmDelayMs?: number; taskCenter?: TaskCenter } = {}) {
    this.cacheRoot = options.cacheRoot ?? path.join(DATA, 'html-reading');
    this.env = options.env ?? process.env;
    this.timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
    this.converterOverride = options.converter;
    this.prewarmIntervalMs = options.prewarmIntervalMs ?? PREWARM_INTERVAL_MS;
    this.prewarmReadyAt = Date.now() + (options.prewarmDelayMs ?? PREWARM_DELAY_MS);
    this.taskCenter = options.taskCenter;
  }

  /** Clears in-memory caches, failure windows, and queued prewarms for a
   *  removed or relocated paper, and invalidates any in-flight reads/jobs. */
  forgetProject(projectId: string): void {
    this.projectEpochs.set(projectId, (this.projectEpochs.get(projectId) ?? 0) + 1);
    for (const [cacheKey, entry] of this.contentCache) {
      if (entry.projectId === projectId) this.contentCache.delete(cacheKey);
    }
    for (const [slot, failure] of this.failures) {
      if (failure.projectId === projectId) this.failures.delete(slot);
    }
    for (const [slot, check] of this.prewarmChecks) {
      if (check.projectId === projectId) this.prewarmChecks.delete(slot);
    }
    for (let index = this.prewarmQueue.length - 1; index >= 0; index--) {
      if (this.prewarmQueue[index].projectId === projectId) this.prewarmQueue.splice(index, 1);
    }
  }

  private projectEpoch(projectId: string): number {
    return this.projectEpochs.get(projectId) ?? 0;
  }

  /** True while this paper has a conversion under way. */
  busyForProject(projectId: string): boolean {
    for (const slot of this.jobs.keys()) {
      try { if (JSON.parse(slot)[0] === projectId) return true; } catch { /* ignore malformed slot */ }
    }
    return false;
  }

  /** True while the paper still holds the sources a conversion started from.
   *  Checked before a conversion result is reported, so stale output is never
   *  read as the current paper's state (#50). */
  private async requireCurrentSources(root: string, document: string, key: string): Promise<void> {
    const current = await sourceFingerprint(root, document).catch(() => key);
    if (current !== key) throw new StaleSources();
  }


  /** Starts converting the paper's current sources in the background, so
   *  HTML reading may be ready when the reader switches to it instead of
   *  starting the converter then. Fire-and-forget and silent: a paper that
   *  is not LaTeX, a missing converter, and a recent failure (state()'s
   *  retry window) all skip without a word, because nobody asked for HTML
   *  yet — the state route still reports those when the reader does. The
   *  conversion itself is state()'s, so it shares the fingerprint cache,
   *  the one-job-per-paper dedup, and the failure window with a reader who
   *  switches mid-conversion. Checks are throttled per paper, including
   *  checks for a missing converter; the caller decides when prewarming is
   *  welcome at all (the manuscript route waits until the PDF build is not
   *  running, so prewarm does not start beside it). Prewarming is serialized
   *  server-wide and checked again when its turn comes, so a paper whose PDF
   *  build started while it waited is deferred, not converted beside the
   *  build and not dropped: it stays queued and the next poll resumes it. A
   *  conversion that already started is not cancelled if a PDF build starts
   *  afterwards; after the startup delay and while a paper is queued, further
   *  polls add no work. */
  prewarm(projectId: string, root: string, document: string | undefined, canStart?: () => boolean): void {
    // Best-effort background work: a surprise here must never break the
    // manuscript response that triggered it.
    try { this.prewarmChecked(projectId, root, document, canStart); } catch { /* the reader path reports real problems */ }
  }

  private prewarmChecked(projectId: string, root: string, document: string | undefined, canStart?: () => boolean): void {
    if (this.closed || !document || documentFormat(root, document) !== 'latex') return;
    const slot = JSON.stringify([projectId, document]);
    const now = Date.now();
    // A queued paper keeps its place and its newest root and condition, and
    // its poll is answered before the throttle: a deferral must not wait out
    // an interval before it can be looked at again.
    const queued = this.prewarmQueue.find(entry => entry.slot === slot);
    if (queued) {
      queued.root = root; queued.canStart = canStart;
      if (!this.prewarmRunning) void this.drainPrewarm();
      return;
    }
    if (canStart && !canStart()) return;
    if (now - (this.prewarmChecks.get(slot)?.at ?? -Infinity) < this.prewarmIntervalMs) return;
    this.prewarmChecks.set(slot, { projectId, at: now });
    if (this.prewarmChecks.size > 64)
      for (const [key, check] of this.prewarmChecks) if (now - check.at >= this.prewarmIntervalMs) this.prewarmChecks.delete(key);
    // Resolve before state() so a missing converter skips the source
    // fingerprint too, while the throttle above still caps these checks; a
    // converter installed meanwhile is picked up by the next check.
    if (!this.converterOverride && 'error' in resolveConverter(this.env)) return;
    // One prewarm at a time, server-wide: papers opened together queue
    // instead of each starting a converter (and a fingerprint) at once.
    this.prewarmQueue.push({ slot, projectId, root, document, canStart });
    // The startup delay is waited for once by the worker, not by every
    // prewarm call that arrives during it.
    if (this.prewarmRunning) return;
    void this.drainPrewarm();
  }

  private async drainPrewarm(): Promise<void> {
    this.prewarmRunning = true;
    // Entries waiting on canStart are kept for a later turn instead of being
    // dropped, and are not retried in a loop: the next prewarm poll (or an
    // entry queued while the worker ran) wakes the worker again.
    const deferred: typeof this.prewarmQueue = [];
    try {
      const wait = this.prewarmReadyAt - Date.now();
      if (wait > 0 && !this.closed) await new Promise<void>(resolve => {
        this.prewarmWake = resolve;
        this.prewarmDelay = setTimeout(resolve, wait);
        this.prewarmDelay.unref();
      });
      this.prewarmDelay = undefined; this.prewarmWake = undefined;
      while (!this.closed && this.prewarmQueue.length) {
        const entry = this.prewarmQueue.shift()!;
        // A paper already being converted (by prewarm or by the reader) is
        // left to that job; the reader path joins or starts its own.
        if (this.jobs.has(entry.slot)) continue;
        if (entry.canStart && !entry.canStart()) { entry.deferred = true; deferred.push(entry); continue; }
        entry.deferred = undefined;
        const epoch = this.projectEpoch(entry.projectId);
        try {
          if (this.projectEpoch(entry.projectId) !== epoch) continue;
          const { job } = await this.stateInternal(entry.projectId, entry.root, entry.document, false, { background: true });
          // Hold the lane until this conversion ends, so the next paper's
          // fingerprint and converter start after it, not beside it.
          await job?.done;
        } catch { /* the reader path reports real problems */ }
      }
    } finally {
      this.prewarmRunning = false;
      // Put deferred papers back in front, in their original order.
      if (deferred.length && !this.closed) this.prewarmQueue.unshift(...deferred);
      // An entry queued while the loop was finishing its last turn; deferred
      // only entries are left to the next poll, never to a spin here.
      if (!this.closed && this.prewarmQueue.some(entry => !entry.deferred)) void this.drainPrewarm();
    }
  }

  /** Stops background work at shutdown: queued prewarms are dropped, the
   *  startup-delay timer is cleared, and conversions still running have their
   *  converter child process aborted, so no task outlives the server. */
  close(): void {
    this.closed = true;
    this.prewarmQueue.length = 0;
    if (this.prewarmDelay) clearTimeout(this.prewarmDelay);
    this.prewarmDelay = undefined;
    this.prewarmWake?.();
    this.prewarmWake = undefined;
    const jobs = [...this.jobs.values()];
    this.jobs.clear();
    for (const job of jobs) job.stop?.abort();
    for (const job of jobs) for (const wake of job.waiters) wake();
  }

  private projectDir(projectId: string) {
    // Project ids are not guaranteed path-safe; the hash names the folder
    // and meta.json inside each build records the id it belongs to.
    return path.join(this.cacheRoot, createHash('sha256').update(projectId).digest('hex').slice(0, 16));
  }

  private builds(projectId: string, document: string): BuildMeta[] {
    const dir = this.projectDir(projectId);
    let names: string[];
    try { names = fs.readdirSync(dir); } catch { return []; }
    const found: BuildMeta[] = [];
    for (const name of names) {
      if (!KEY_PATTERN.test(name)) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(dir, name, 'meta.json'), 'utf8')) as BuildMeta;
        if (meta.key === name && meta.projectId === projectId && meta.document === document && fs.existsSync(path.join(dir, name, 'index.html'))) found.push(meta);
      } catch { /* an interrupted or foreign entry is not a build */ }
    }
    return found.sort((a, b) => b.builtAt - a.builtAt);
  }

  /** The reading state for a paper, starting a conversion when the sources
   *  have no finished one. Never waits for the conversion itself, and never
   *  queues behind prewarming: a reader who switches to HTML converts now. */
  async state(projectId: string, root: string, document: string | undefined, retry = false): Promise<HtmlReadingState> {
    return (await this.stateInternal(projectId, root, document, retry, { promote: true })).state;
  }

  /** Prepares the current conversion as background work, waiting for it. */
  async prepare(projectId: string, root: string, document: string | undefined, options: { background?: boolean; signal?: AbortSignal } = {}) {
    const background = options.background ?? true;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (options.signal?.aborted) return { status: 'cancelled' as const };
      const { state, job } = await this.stateInternal(projectId, root, document, false, { background });
      if (!job || state.status !== 'building') return { status: state.status, state };
      // A reader started or joined this conversion; leave it to them and let
      // background precompilation yield instead of competing with it.
      if (!job.background) return { status: 'building' as const, state };
      let cleanup = () => {};
      const stopped = new Promise<'stopped'>(resolve => {
        if (options.signal?.aborted) { resolve('stopped'); return; }
        const abort = () => resolve('stopped');
        options.signal?.addEventListener('abort', abort, { once: true });
        cleanup = () => options.signal?.removeEventListener('abort', abort);
      });
      await Promise.race([job.done, stopped]);
      cleanup();
      if (options.signal?.aborted) {
        if (job.background) job.stop?.abort();
        return { status: 'cancelled' as const };
      }
    }
    return { status: 'building' as const };
  }

  // A wake-up carries no build or key. The reader must ask for state again to
  // check access and fingerprint the current sources, even after a failed job.
  async waitForBuild(projectId: string, document: string, signal: AbortSignal): Promise<void> {
    const job = this.jobs.get(JSON.stringify([projectId, document]));
    if (!job || signal.aborted) return;
    await new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timer);
        job.waiters.delete(finish);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, 4000);
      signal.addEventListener('abort', finish, { once: true });
      job.waiters.add(finish);
    });
  }

  private async stateInternal(projectId: string, root: string, document: string | undefined, retry = false, options: { background?: boolean; promote?: boolean } = {}): Promise<{ state: HtmlReadingState; job?: Job }> {
    // The reason travels with the status (#50): a reader must be able to tell
    // a paper whose root document has not appeared yet from one that can never
    // be converted here, without parsing the message.
    if (!document) return { state: { status: 'unsupported', reason: 'no-document', error: 'This paper has no root document to convert to HTML.' } };
    if (documentFormat(root, document) !== 'latex')
      return { state: { status: 'unsupported', reason: 'not-latex', document, error: 'HTML reading is only available for LaTeX papers.' } };
    if (!fs.existsSync(path.join(root, document))) {
      const error = `The root document ${document} was not found in the paper.`;
      const errorReport = buildErrorReport({ operation: 'HTML conversion failed', message: error, root, file: document, step: 'HTML conversion' });
      return { state: { status: 'failed', reason: 'missing-source', document, error, errorReport } };
    }

    const key = await sourceFingerprint(root, document);
    const builds = this.builds(projectId, document);
    const current = builds.find(build => build.key === key);
    if (current) return { state: { status: 'ready', key, builtAt: current.builtAt, document, version: 'current' } };
    const stale = builds[0];
    const staleState = stale ? { key: stale.key, builtAt: stale.builtAt, stale: true, version: 'old' as const } : {};

    const resolved = this.converterOverride ? { converter: this.converterOverride } : resolveConverter(this.env);
    if ('error' in resolved) {
      const errorReport = buildErrorReport({ operation: 'HTML conversion failed', message: resolved.error, root, file: document, step: 'HTML conversion' });
      return { state: { status: 'unavailable', reason: 'converter-missing', document, error: resolved.error, errorReport, ...staleState } };
    }

    const slot = JSON.stringify([projectId, document]);
    const running = this.jobs.get(slot);
    if (running) {
      if (options.promote) {
        running.background = false;
        this.taskCenter?.update(running.taskId, { background: false });
      }
      // Sources changed under a running conversion: remember the newer
      // fingerprint so it converts next instead of waiting for a poll
      // after this one finishes.
      if (running.key !== key) running.wanted = key;
      return { state: { status: 'building', document, ...staleState }, job: running };
    }
    const failure = this.failures.get(slot);
    if (!retry && failure?.key === key && Date.now() - failure.at < FAILURE_RETRY_MS)
      return { state: { status: 'failed', reason: 'conversion-failed', document, error: failure.error, errorReport: failure.report, ...staleState } };

    const job = this.start(slot, projectId, root, document, key, resolved.converter, options.background);
    return { state: { status: 'building', document, ...staleState }, job };
  }

  private start(slot: string, projectId: string, root: string, document: string, key: string, converter: Converter, background = false) {
    const epoch = this.projectEpoch(projectId), stop = new AbortController();
    const task = this.taskCenter?.begin({ projectId, document, type: 'convert', status: 'running', stage: 'preparing', ...(background ? { background: true } : {}) });
    const job: Job = { key, taskId: task?.id, background, stop, done: Promise.resolve(), waiters: new Set() };
    this.taskCenter?.log(job.taskId, 'info', background ? 'Preparing background HTML precompilation.' : 'Preparing HTML conversion.');
    job.done = this.convert(projectId, root, document, key, converter, job.taskId, stop.signal)
      .then(() => {
        if (stop.signal.aborted) { this.taskCenter?.cancel(job.taskId, 'Background precompilation cancelled.'); return; }
        if (this.projectEpoch(projectId) !== epoch) { this.taskCenter?.cancel(job.taskId, 'Document was removed or moved.'); return; }
        this.taskCenter?.succeed(job.taskId, 'HTML conversion finished.');
        if (this.failures.get(slot)?.key === key) this.failures.delete(slot);
      })
      .catch((error: Error) => {
        if (stop.signal.aborted) { this.taskCenter?.cancel(job.taskId, 'Background precompilation cancelled.'); return; }
        if (this.projectEpoch(projectId) !== epoch) { this.taskCenter?.cancel(job.taskId, 'Document was removed or moved.'); return; }
        // #50: output for sources that moved on is not this paper's failure.
        // Convert what is current now rather than showing a stale verdict.
        if (error instanceof StaleSources) {
          this.taskCenter?.cancel(job.taskId, 'Sources changed during conversion.');
          void this.state(projectId, root, document).catch(() => undefined);
          return;
        }
        const report = buildErrorReport({ operation: 'HTML conversion failed', error, message: error.message || 'HTML conversion failed.', root, file: document, step: 'HTML conversion' });
        this.taskCenter?.fail(job.taskId, report.message, undefined, { paths: [root], report });
        this.failures.set(slot, { projectId, key, error: error.message, report, at: Date.now() });
      })
      .finally(() => {
        if (this.jobs.get(slot) === job) this.jobs.delete(slot);
        for (const wake of job.waiters) wake();
        if (stop.signal.aborted || this.projectEpoch(projectId) !== epoch) return;
        // The sources moved on while converting; convert what is current
        // now rather than leaving the reader on a stale copy.
        if (job.wanted && job.wanted !== key && !this.builds(projectId, document).some(build => build.key === job.wanted))
          void this.state(projectId, root, document).catch(() => undefined);
      });
    this.jobs.set(slot, job);
    return job;
  }

  private async convert(projectId: string, root: string, document: string, key: string, converter: Converter, taskId?: string, signal?: AbortSignal) {
    const dir = this.projectDir(projectId);
    const destination = path.join(dir, key);
    if (fs.existsSync(path.join(destination, 'index.html'))) {
      // A directory without a matching meta.json is not a finished build
      // (builds() would never list it); clear it and convert for real
      // instead of reporting building forever.
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(destination, 'meta.json'), 'utf8')) as BuildMeta;
        if (meta.key === key && meta.projectId === projectId && meta.document === document) return;
      } catch { /* fall through to reconversion */ }
      await fs.promises.rm(destination, { recursive: true, force: true });
    }
    await fs.promises.mkdir(dir, { recursive: true });
    const staging = path.join(dir, `.tmp-${key}-${randomUUID()}`);
    const stagedSource = path.join(dir, `.src-${key}-${randomUUID()}`);
    await fs.promises.mkdir(staging, { recursive: true });
    try {
      // The converter reads one snapshot of the paper: when a source needed
      // the xeCJK rewrite that snapshot is the staged mirror, otherwise the
      // paper itself. Relative \input, figures and the section count below
      // all come from that same snapshot, so a paper edited mid-conversion
      // cannot be measured against the version that was converted.
      let sourceRoot = root, sourceArg = `./${document}`, snapshot = document;
      try {
        const staged = await stageConverterSource(root, document, stagedSource);
        if (staged) { sourceRoot = staged.root; sourceArg = `./${staged.document}`; snapshot = staged.document; }
      } catch (error) {
        await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
      let converterStderr = '';
      try {
        this.taskCenter?.update(taskId, { stage: 'converting' });
        this.taskCenter?.log(taskId, 'info', 'Running the HTML converter.');
        await execCommand(converter.command, [...(converter.args ?? []), sourceArg, `--dest=${path.join(staging, 'index.html')}`, `--log=${devNull}`],
          { cwd: sourceRoot, env: this.env, timeout: this.timeoutMs, killSignal: 'SIGTERM', signal,
            onStderr: (chunk: Buffer | string) => { converterStderr = (converterStderr + chunk.toString()).slice(-64 * 1024); } });
      } catch (error) {
        const failure = error as Error & { stdout?: string; stderr?: string; timedOut?: boolean };
        const log = logTail([failure.stderr, failure.stdout].filter(Boolean).join('\n'));
        await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => undefined);
        if (failure.timedOut) throw new Error(`Converting to HTML timed out after ${Math.round(this.timeoutMs / 1000)} seconds.${log ? `\n${log}` : ''}`);
        throw new Error(`Converting to HTML failed.${log ? `\n${log}` : ` ${failure.message}`}`);
      }
      const indexFile = path.join(staging, 'index.html');
      if (!fs.existsSync(indexFile)) {
        await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => undefined);
        throw new Error('The converter finished without producing HTML.');
      }
      let rawHtml: string;
      try { rawHtml = await fs.promises.readFile(indexFile, 'utf8'); }
      catch (error) {
        await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => undefined);
        throw new Error(`The converted HTML could not be read: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (/\bltx_ERROR\b/.test(rawHtml)) {
        const lines = converterStderr.split(/\r?\n/)
          .filter(line => /^(?:Fatal error|Error):/.test(line) || /^Conversion complete:/.test(line))
          .filter((line, index, all) => all.indexOf(line) === index);
        const diagnostic = logTail(lines.join('\n') || converterStderr);
        await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => undefined);
        throw new Error(`Converting to HTML reported LaTeX errors.${diagnostic ? `\n${diagnostic}` : ''}`);
      }
      const titles = sourceSectionTitles(sourceRoot, snapshot);
      const expected = titles.length;
      const found = expected ? convertedSectionCount(rawHtml, titles) : 0;
      const verdict = !rawHtml.trim() ? emptyConversion()
        : expected ? (found < expected ? incompleteConversion(found, expected, rawHtml, titles) : null)
        : (convertedHasContent(rawHtml) ? null : emptyConversion());
      if (verdict) {
        await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => undefined);
        throw verdict;
      }
      const meta: BuildMeta = { key, projectId, document, builtAt: Date.now() };
      await fs.promises.writeFile(path.join(staging, 'meta.json'), JSON.stringify(meta));
    } catch (error) {
      // #50: before this result is reported as the paper's terminal state,
      // re-read the fingerprint. A conversion whose sources moved on proves
      // nothing about the paper the reader is looking at, so its verdict is
      // discarded instead of shown as a failure.
      if (!(error instanceof StaleSources)) await this.requireCurrentSources(root, document, key);
      throw error;
    } finally {
      await fs.promises.rm(stagedSource, { recursive: true, force: true }).catch(() => undefined);
    }
    // Publishing the cache makes it visible to readers before this promise resolves.
    try { await fs.promises.rename(staging, destination); }
    catch {
      // Another conversion of the same fingerprint landed first.
      await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => undefined);
      if (!fs.existsSync(path.join(destination, 'index.html'))) throw new Error('Storing the converted HTML failed.');
    }
    this.prune(projectId, document);
  }

  private prune(projectId: string, document: string) {
    for (const old of this.builds(projectId, document).slice(KEEP_BUILDS)) {
      fs.rmSync(path.join(this.projectDir(projectId), old.key), { recursive: true, force: true });
      for (const [cacheKey, entry] of this.contentCache) {
        if (entry.projectId === projectId && entry.key === old.key) this.contentCache.delete(cacheKey);
      }
    }
  }

  private buildDir(projectId: string, key: string): string | null {
    if (!KEY_PATTERN.test(key)) return null;
    const dir = path.join(this.projectDir(projectId), key);
    return fs.existsSync(path.join(dir, 'index.html')) ? dir : null;
  }

  private assetUrl(projectId: string, key: string) {
    return (relpath: string) =>
      `/api/projects/${encodeURIComponent(projectId)}/manuscript/html/asset?key=${key}&path=${encodeURIComponent(relpath)}`;
  }

  /** One finished conversion as a servable document, or null. With the
   *  paper's root, block elements carry source anchors matched against the
   *  current sources; anchoring failure never blocks reading. */
  async content(projectId: string, key: string, root?: string): Promise<{ html: string; anchored: boolean } | null> {
    const resolvedRoot = root ? path.resolve(root) : '';
    const cacheKey = JSON.stringify([projectId, key, resolvedRoot]);
    const epoch = this.projectEpoch(projectId);
    const dir = this.buildDir(projectId, key);
    if (!dir) {
      this.contentCache.delete(cacheKey);
      return null;
    }
    const htmlPath = path.join(dir, 'index.html');
    const metaPath = path.join(dir, 'meta.json');
    const htmlStamp = await fileStamp(htmlPath);
    if (!htmlStamp) {
      this.contentCache.delete(cacheKey);
      return null;
    }
    const cached = this.contentCache.get(cacheKey);
    if (cached) {
      let valid = sameStamp(cached.htmlStamp, htmlStamp);
      if (valid && resolvedRoot) {
        const metaStamp = await fileStamp(metaPath);
        valid = sameStamp(cached.metaStamp, metaStamp)
          && Boolean(cached.sourceFiles?.length && cached.sourceDigest)
          && !(cached.missedPaths?.length && await anyFileExists(resolvedRoot, cached.missedPaths))
          && (await digestSources(resolvedRoot, cached.sourceFiles!)) === cached.sourceDigest;
      }
      if (valid) {
        if (this.projectEpoch(projectId) === epoch) {
          this.contentCache.delete(cacheKey);
          this.contentCache.set(cacheKey, cached);
        }
        return cached.result;
      }
      this.contentCache.delete(cacheKey);
    }
    const html = await fs.promises.readFile(htmlPath, 'utf8').catch(() => null);
    if (html === null) return null;
    let anchors: HtmlSourceIndex | undefined;
    let metaStamp: FileStamp | null = null;
    let anchorFailed = false;
    if (resolvedRoot) {
      try {
        metaStamp = await fileStamp(metaPath);
        const meta = JSON.parse(await fs.promises.readFile(metaPath, 'utf8')) as BuildMeta;
        if (meta.key === key && meta.projectId === projectId && meta.document) {
          anchors = buildHtmlSourceIndex(resolvedRoot, meta.document);
          if (!anchors.fileLines.size) anchorFailed = true;
        } else {
          anchorFailed = true;
        }
      } catch {
        anchorFailed = true;
        /* unanchored reading beats no reading, but say so and never cache it */
      }
    }
    const clean = sanitizeHtml(html, this.assetUrl(projectId, key), anchors);
    const result = { html: clean, anchored: clean.includes('data-papilot-file') };
    // Never cache failed or unanchored results when a root was requested:
    // matches Cache-Control: private, no-store so transient failures and
    // source fixes recover on the next request.
    const cacheable = !resolvedRoot || (!anchorFailed && result.anchored && Boolean(metaStamp && anchors?.fileLines.size));
    if (cacheable && this.projectEpoch(projectId) === epoch) {
      let entry: CachedContent | null = { projectId, key, root: resolvedRoot, htmlStamp, result };
      if (resolvedRoot && metaStamp && anchors) {
        const sourceFiles = [...anchors.fileLines.keys()].sort();
        const sourceDigest = await digestSources(resolvedRoot, sourceFiles);
        if (!sourceDigest) entry = null;
        else {
          entry.metaStamp = metaStamp;
          entry.sourceFiles = sourceFiles;
          entry.missedPaths = anchors.missedPaths ? [...anchors.missedPaths] : [];
          entry.sourceDigest = sourceDigest;
        }
      }
      if (entry && this.projectEpoch(projectId) === epoch) {
        this.contentCache.set(cacheKey, entry);
        if (this.contentCache.size > 8) {
          const oldest = this.contentCache.keys().next().value;
          if (oldest !== undefined) this.contentCache.delete(oldest);
        }
      }
    }
    return result;
  }

  /** The root document one finished conversion was built from, when the
   *  key names a conversion of this paper. A note made in HTML reading
   *  carries the conversion key when no PDF build exists to name, and its
   *  document is still known from here. */
  documentOf(projectId: string, key: string): string | undefined {
    const dir = this.buildDir(projectId, key);
    if (!dir) return undefined;
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')) as BuildMeta;
      return meta.key === key && meta.projectId === projectId ? meta.document : undefined;
    } catch { return undefined; }
  }

  /** One asset of a finished conversion, or null. Stylesheets have their
   *  relative references pointed back at this route. */
  async asset(projectId: string, key: string, relpath: string): Promise<{ body: Buffer; mime: string } | null> {
    const dir = this.buildDir(projectId, key);
    if (!dir) return null;
    const file = assetFile(dir, relpath);
    if (!file) return null;
    // latexml-oxide writes one HTML document, served sanitized by the
    // content route; never serve raw HTML (or the index) as an asset.
    if (/\.html?$/i.test(file)) return null;
    const mime = ASSET_MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
    let body = await fs.promises.readFile(file).catch(() => null);
    if (body === null) return null;
    if (mime.startsWith('text/css')) body = Buffer.from(rewriteCssUrls(body.toString('utf8'), this.assetUrl(projectId, key)));
    return { body, mime };
  }
}
