import { createContext, memo, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { MathPlugins } from './math-plugins.ts';
import type { HighlightSpan } from './markdown-highlight.ts';
import { t, useLanguage } from './i18n.ts';
import { Icon } from './icons.tsx';
import { copyText } from './owner-window.ts';
import { MarkdownMermaidBlock } from './markdown-mermaid.tsx';
import { MarkdownTable } from './markdown-table.tsx';

type HighlightModule = typeof import('./markdown-highlight.ts');
let loadedHighlight: HighlightModule | null = null;
let loadingHighlight: Promise<HighlightModule> | null = null;

function useCodeHighlighter(wanted: boolean): HighlightModule | null {
  const [mod, setMod] = useState<HighlightModule | null>(loadedHighlight);
  useEffect(() => {
    if (!wanted || mod) return;
    let live = true;
    loadingHighlight ??= import('./markdown-highlight.ts').then(
      module => (loadedHighlight = module),
      error => {
        loadingHighlight = null;
        throw error;
      },
    );
    void loadingHighlight.then(
      value => { if (live) setMod(value); },
      () => { /* Keep plain code if the highlight chunk fails to load. */ },
    );
    return () => { live = false; };
  }, [wanted, mod]);
  return wanted ? mod : null;
}

const MarkdownStreamingContext = createContext(false);

// Host paths are references, not routes on the Papilot web server. Clicking
// copies the path, including line numbers, even over Tailscale HTTP.
function FileReference({ path, children }: { path: string; children: ReactNode }) {
  // The reply around it is memoized, so its label follows the language itself.
  useLanguage();
  const [copied, setCopied] = useState(false);
  async function copy(button: HTMLElement) {
    let value = path;
    try { value = decodeURI(path); } catch { /* Keep literal percent signs. */ }
    setCopied(await copyText(value, button));
  }
  return <button type="button" className="file-reference" title={path} aria-label={copied ? t('Copied path') : t('Copy path: {path}', { path })} onClick={event => void copy(event.currentTarget)}>{children}</button>;
}

const CODE_COPY_RESET_MS = 1600;
const CODE_COPY_FAILED_RESET_MS = 2200;

// Markdown fences end with a single newline before the closing delimiter;
// strip at most one trailing newline so pasted commands or snippets do not
// execute immediately or insert an extra blank line.
export const codeBlockText = (text: string) => text.replace(/\r?\n$/, '');

function extractNodeText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractNodeText).join('');
  if (node && typeof node === 'object' && 'props' in node) {
    return extractNodeText((node as { props?: { children?: ReactNode } }).props?.children);
  }
  return '';
}

function extractCodeLanguage(node: ReactNode): string {
  if (Array.isArray(node)) {
    for (const child of node) {
      const lang = extractCodeLanguage(child);
      if (lang) return lang;
    }
    return '';
  }
  if (node && typeof node === 'object' && 'props' in node) {
    const className = (node as { props?: { className?: unknown } }).props?.className;
    if (typeof className === 'string') {
      const match = /\blanguage-([^\s]+)/.exec(className);
      if (match?.[1]) return match[1];
    }
  }
  return '';
}

let lastCodeCopyAnnouncement = '';

function HighlightedCode({ code, language, highlight }: { code: string; language: string; highlight: (code: string, language: string) => readonly HighlightSpan[] }) {
  const spans = useMemo(() => highlight(code, language), [code, language, highlight]);
  return (
    <code className={language ? `language-${language}` : undefined}>
      {spans.map((span, index) =>
        span.className ? <span key={index} className={span.className}>{span.text}</span> : span.text,
      )}
    </code>
  );
}

function CodeBlock({ children }: { children?: ReactNode }) {
  // The reply around it is memoized, so its labels follow language switches.
  useLanguage();
  const streaming = useContext(MarkdownStreamingContext);
  const rawText = extractNodeText(children);
  const trimmedCode = codeBlockText(rawText);
  const hasCode = trimmedCode.length > 0;
  const language = extractCodeLanguage(children);
  const isMermaid = hasCode && language.toLowerCase() === 'mermaid';
  const preRef = useRef<HTMLPreElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [announcement, setAnnouncement] = useState('');
  const [wrapped, setWrapped] = useState(false);

  const highlighter = useCodeHighlighter(hasCode && Boolean(language) && !isMermaid);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);

  const canHighlight = Boolean(highlighter && hasCode && highlighter.isHighlightableLanguage(language));
  const renderedCode = canHighlight && highlighter
    ? <HighlightedCode code={rawText} language={language} highlight={highlighter.highlightCode}/>
    : children;

  if (isMermaid) {
    return <MarkdownMermaidBlock code={trimmedCode} renderedCode={renderedCode} streaming={streaming}/>;
  }

  async function copy(button: HTMLButtonElement) {
    const text = codeBlockText(preRef.current?.textContent ?? '');
    if (!text) return;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const ok = await copyText(text, button);
    if (!mountedRef.current) return;
    const message = ok ? t('Copied') : t('Copy failed');
    // VoiceOver skips identical consecutive status messages; alternate a trailing NBSP.
    const spoken = message === lastCodeCopyAnnouncement ? `${message}\u00a0` : message;
    lastCodeCopyAnnouncement = spoken;
    setStatus(ok ? 'copied' : 'failed');
    setAnnouncement(spoken);
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      if (!mountedRef.current) return;
      setStatus('idle');
      setAnnouncement('');
    }, ok ? CODE_COPY_RESET_MS : CODE_COPY_FAILED_RESET_MS);
  }

  const ariaLabel = status === 'copied' ? t('Copied') : status === 'failed' ? t('Copy failed') : t('Copy code');
  const icon = status === 'copied' ? 'check' : status === 'failed' ? 'alert' : 'copy';
  const wrapLabel = wrapped ? t('Disable line wrap') : t('Wrap lines');

  return (
    <div className="markdown-code" data-language={language || undefined} data-wrap={wrapped ? 'true' : 'false'}>
      {hasCode && <div className="markdown-code-actions">
        {language && <span className="markdown-code-lang">{language}</span>}
        <div className="markdown-code-buttons" role="toolbar" aria-label={t('Code block actions')}>
          <button
            type="button"
            className="markdown-code-btn markdown-code-wrap"
            title={wrapLabel}
            aria-label={wrapLabel}
            aria-pressed={wrapped}
            onClick={() => setWrapped(value => !value)}
          >
            <Icon name="wrapText" size={13}/>
          </button>
          <button
            type="button"
            className="markdown-code-copy"
            title={ariaLabel}
            aria-label={ariaLabel}
            data-copied={status === 'copied' ? '' : undefined}
            data-failed={status === 'failed' ? '' : undefined}
            onClick={event => void copy(event.currentTarget)}
          >
            <Icon name={icon} size={13}/>
            {status === 'failed' && <span>{t('Copy failed')}</span>}
          </button>
        </div>
        <span className="sr-only" role="status">{announcement}</span>
      </div>}
      <pre ref={preRef} tabIndex={0}>{renderedCode}</pre>
    </div>
  );
}

import { hasMath, normalizeMath } from '../../engine/src/web/markdown-source.ts';
export { hasMath, normalizeMath };

let loadedMath: MathPlugins | null = null, loadingMath: Promise<MathPlugins> | null = null;
export function useMath(wanted: boolean) {
  const [math, setMath] = useState(loadedMath);
  useEffect(() => {
    if (!wanted || math) return;
    let live = true;
    loadingMath ??= import('./math.ts').then(module => loadedMath = module.math);
    loadingMath.then(value => { if (live) setMath(value); }, () => { loadingMath = null; });
    return () => { live = false; };
  }, [wanted, math]);
  return wanted ? math : null;
}

// Defined once: a component created during render is a new element type each
// time, so React would rebuild every heading, link and table on every render.
const components: Components = {
  h1: ({ children }) => <h3>{children}</h3>,
  h2: ({ children }) => <h4>{children}</h4>,
  h3: ({ children }) => <h5>{children}</h5>,
  h4: ({ children }) => <h6>{children}</h6>,
  h5: ({ children }) => <h6>{children}</h6>,
  a: ({ href, children, title }) => !href ? <>{children}</> : /^(?:https?:\/\/|mailto:)/i.test(href)
    ? <a href={href} title={title} target="_blank" rel="noreferrer">{children}</a>
    : href.startsWith('#') ? <a href={href}>{children}</a> : <FileReference path={href}>{children}</FileReference>,
  table: ({ children, ...props }) => <MarkdownTable {...props}>{children}</MarkdownTable>,
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  // Do not load arbitrary images embedded in agent output automatically.
  img: ({ alt }) => <span>{alt}</span>,
};
export const urlTransform = (url: string) => /^(?:https?:\/\/|mailto:|#)/i.test(url) || (!/^[a-z][a-z\d+.-]*:/i.test(url) && !url.startsWith('//')) ? url : '';
const plainPlugins = [remarkGfm];

// Renders agent replies. Raw HTML stays text, only web and mail links open,
// and mathematics is typeset once KaTeX has loaded (until then it shows as written).
export const MarkdownView = memo(function MarkdownView({ text, math, streaming = false }: { text: string; math?: MathPlugins | null; streaming?: boolean }) {
  const remarkPlugins = useMemo(() => math?.remark ? [remarkGfm, ...math.remark] : plainPlugins, [math]);
  const content = <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={math?.rehype} urlTransform={urlTransform} components={components}>{math ? normalizeMath(text) : text}</ReactMarkdown>;
  return streaming ? <MarkdownStreamingContext.Provider value={true}>{content}</MarkdownStreamingContext.Provider> : content;
});

// Parsing is the costly part, so a reply renders again only when its text changes.
export const Markdown = memo(function Markdown({ text, streaming = false }: { text: string; streaming?: boolean }) {
  return <MarkdownView text={text} math={useMath(hasMath(text))} streaming={streaming}/>;
});
