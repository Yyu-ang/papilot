import { StreamLanguage, type StreamParser } from '@codemirror/language';
import { stex } from '@codemirror/legacy-modes/mode/stex';
import { python } from '@codemirror/legacy-modes/mode/python';
import { javascript, typescript, json } from '@codemirror/legacy-modes/mode/javascript';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { css } from '@codemirror/legacy-modes/mode/css';
import { xml, html } from '@codemirror/legacy-modes/mode/xml';
import { standardSQL } from '@codemirror/legacy-modes/mode/sql';
import { rust } from '@codemirror/legacy-modes/mode/rust';
import { c, cpp, java, csharp } from '@codemirror/legacy-modes/mode/clike';
import { yaml } from '@codemirror/legacy-modes/mode/yaml';
import { toml } from '@codemirror/legacy-modes/mode/toml';
import { diff } from '@codemirror/legacy-modes/mode/diff';
import { r } from '@codemirror/legacy-modes/mode/r';
import { go } from '@codemirror/legacy-modes/mode/go';
import { ruby } from '@codemirror/legacy-modes/mode/ruby';
import { julia } from '@codemirror/legacy-modes/mode/julia';
import { highlightTree, tagHighlighter, tags } from '@lezer/highlight';

export interface HighlightSpan {
  text: string;
  className?: string;
}

interface BibtexState {
  inBraces: number;
  inString: boolean;
}

const bibtexParser: StreamParser<BibtexState> = {
  name: 'bibtex',
  startState: () => ({ inBraces: 0, inString: false }),
  token(stream, state) {
    if (stream.eatSpace()) return null;
    if (stream.match(/^%.*/)) return 'comment';
    if (state.inString) {
      while (!stream.eol()) {
        const ch = stream.next();
        if (ch === '\\') { stream.next(); continue; }
        if (ch === '"') { state.inString = false; break; }
      }
      return 'string';
    }
    if (stream.match(/^@[A-Za-z]+/)) return 'keyword';
    if (stream.peek() === '"') {
      stream.next();
      state.inString = true;
      while (!stream.eol()) {
        const ch = stream.next();
        if (ch === '\\') { stream.next(); continue; }
        if (ch === '"') { state.inString = false; break; }
      }
      return 'string';
    }
    if (stream.match(/^[A-Za-z_][\w-]*(?=\s*=)/)) return 'propertyName';
    if (stream.match(/^\d+/)) return 'number';
    if (stream.match(/^[{}(),=]/)) return 'punctuation';
    if (stream.match(/^[A-Za-z0-9_:.-]+/)) return 'atom';
    stream.next();
    return null;
  },
};

interface MarkdownFenceState {
  fence: boolean;
  math: boolean;
  comment: boolean;
}

const markdownParser: StreamParser<MarkdownFenceState> = {
  name: 'markdown',
  startState: () => ({ fence: false, math: false, comment: false }),
  token(stream, state) {
    if (stream.sol() && stream.match(/^\s*(?:```|~~~).*/)) {
      state.fence = !state.fence;
      return 'keyword';
    }
    if (state.fence) {
      stream.skipToEnd();
      return 'string';
    }
    if (state.comment) {
      if (stream.skipTo('-->')) { stream.match('-->'); state.comment = false; } else stream.skipToEnd();
      return 'comment';
    }
    if (stream.match('<!--')) { state.comment = true; return 'comment'; }
    if (stream.match('$$')) { state.math = !state.math; return 'keyword'; }
    if (state.math) { stream.next(); return 'keyword'; }
    if (stream.sol() && stream.match(/^#{1,6}\s.*/)) return 'heading';
    if (stream.match(/^\$[^$\s][^$]*\$/)) return 'keyword';
    if (stream.match(/^`[^`]+`/)) return 'string';
    if (stream.match(/^\*\*[^*]+\*\*/)) return 'strong';
    if (stream.match(/^\[[^\]]+\]\([^)]+\)/)) return 'link';
    if (stream.match(/^[[\]()]/)) return 'punctuation';
    stream.next();
    return null;
  },
};

interface TypstState {
  math: boolean;
  comment: boolean;
}

const typstParser: StreamParser<TypstState> = {
  name: 'typst',
  startState: () => ({ math: false, comment: false }),
  token(stream, state) {
    if (state.comment) {
      if (stream.skipTo('*/')) { stream.match('*/'); state.comment = false; } else stream.skipToEnd();
      return 'comment';
    }
    if (stream.match('/*')) { state.comment = true; return 'comment'; }
    if (stream.match(/^\/\/.*/)) return 'comment';
    if (stream.peek() === '$') { stream.next(); state.math = !state.math; return 'keyword'; }
    if (state.math) { stream.next(); return 'keyword'; }
    if (stream.sol() && stream.match(/^\s*=+\s.*/)) return 'heading';
    if (stream.match(/^#[A-Za-z_][\w.-]*/)) return 'keyword';
    if (stream.match(/^[@<][\w:.-]+>?/)) return 'atom';
    if (stream.match(/^"(?:[^"\\]|\\.)*"/)) return 'string';
    if (stream.match(/^[[\](){}]/)) return 'punctuation';
    stream.next();
    return null;
  },
};

const PARSERS: Record<string, StreamParser<any>> = {
  latex: stex,
  tex: stex,
  stex,
  bibtex: bibtexParser,
  bib: bibtexParser,
  typst: typstParser,
  typ: typstParser,
  python,
  py: python,
  javascript,
  js: javascript,
  jsx: javascript,
  mjs: javascript,
  cjs: javascript,
  typescript,
  ts: typescript,
  tsx: typescript,
  json,
  jsonc: json,
  bash: shell,
  sh: shell,
  shell,
  zsh: shell,
  css,
  scss: css,
  less: css,
  html,
  htm: html,
  xml,
  svg: xml,
  sql: standardSQL,
  sqlite: standardSQL,
  postgres: standardSQL,
  postgresql: standardSQL,
  mysql: standardSQL,
  rust,
  rs: rust,
  c,
  h: c,
  cpp,
  'c++': cpp,
  cc: cpp,
  cxx: cpp,
  hpp: cpp,
  java,
  csharp,
  cs: csharp,
  markdown: markdownParser,
  md: markdownParser,
  yaml,
  yml: yaml,
  toml,
  diff,
  patch: diff,
  r,
  go,
  golang: go,
  ruby,
  rb: ruby,
  julia,
  jl: julia,
};

const compiledLanguages = new Map<StreamParser<any>, StreamLanguage<any>>();

function getLanguage(lang: string): StreamLanguage<any> | null {
  const key = lang.trim().toLowerCase();
  const parser = PARSERS[key];
  if (!parser) return null;
  let compiled = compiledLanguages.get(parser);
  if (!compiled) {
    compiled = StreamLanguage.define({
      ...parser,
      tokenTable: { ...parser.tokenTable, property: tags.propertyName },
    });
    compiledLanguages.set(parser, compiled);
  }
  return compiled;
}

const highlighter = tagHighlighter([
  { tag: [tags.keyword, tags.controlKeyword, tags.definitionKeyword, tags.moduleKeyword, tags.operatorKeyword, tags.modifier, tags.meta], class: 'tok-kw' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], class: 'tok-cmt' },
  { tag: [tags.string, tags.docString, tags.character, tags.attributeValue, tags.special(tags.string)], class: 'tok-str' },
  { tag: [tags.number, tags.integer, tags.float, tags.bool, tags.atom, tags.null, tags.self], class: 'tok-num' },
  { tag: [tags.typeName, tags.className, tags.namespace, tags.tagName, tags.standard(tags.typeName)], class: 'tok-type' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.definition(tags.variableName), tags.heading, tags.strong], class: 'tok-fn' },
  { tag: [tags.propertyName, tags.attributeName, tags.labelName], class: 'tok-prop' },
  { tag: [tags.regexp, tags.escape, tags.link, tags.url], class: 'tok-str' },
  { tag: [tags.operator, tags.punctuation, tags.bracket, tags.paren, tags.brace, tags.squareBracket], class: 'tok-op' },
  { tag: tags.inserted, class: 'tok-add' },
  { tag: tags.deleted, class: 'tok-del' },
]);

const MAX_HIGHLIGHT_CHARS = 100_000;
const MAX_CACHE_ENTRIES = 250;
const highlightCache = new Map<string, readonly HighlightSpan[]>();

export function isHighlightableLanguage(language: string): boolean {
  return Boolean(PARSERS[language.trim().toLowerCase()]);
}

/**
 * Tokenizes `code` into contiguous spans whose concatenated `.text` equals
 * `code` verbatim. Unknown or oversized inputs return a single plain span.
 */
export function highlightCode(code: string, language: string): readonly HighlightSpan[] {
  if (!code) return [];
  const normalized = language.trim().toLowerCase();
  if (!normalized || code.length > MAX_HIGHLIGHT_CHARS) return [{ text: code }];
  const lang = getLanguage(normalized);
  if (!lang) return [{ text: code }];

  const cacheKey = `${normalized}:${code}`;
  const cached = highlightCache.get(cacheKey);
  if (cached) {
    highlightCache.delete(cacheKey);
    highlightCache.set(cacheKey, cached);
    return cached;
  }

  const spans: HighlightSpan[] = [];
  let cursor = 0;
  const pushSpan = (text: string, className?: string) => {
    if (!text) return;
    const prev = spans[spans.length - 1];
    if (prev && prev.className === className) {
      prev.text += text;
    } else {
      spans.push(className ? { text, className } : { text });
    }
  };

  try {
    const tree = lang.parser.parse(code);
    highlightTree(tree, highlighter, (from, to, classes) => {
      if (from > cursor) pushSpan(code.slice(cursor, from));
      if (to > from) pushSpan(code.slice(from, to), classes || undefined);
      cursor = Math.max(cursor, to);
    });
    if (cursor < code.length) pushSpan(code.slice(cursor));
  } catch {
    return [{ text: code }];
  }

  const result = spans.length ? spans : [{ text: code }];
  highlightCache.set(cacheKey, result);
  if (highlightCache.size > MAX_CACHE_ENTRIES) {
    const oldest = highlightCache.keys().next().value;
    if (oldest !== undefined) highlightCache.delete(oldest);
  }
  return result;
}
