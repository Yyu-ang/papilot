import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { DiagramType, MathResolver } from 'pele/lazy';
import { Icon } from './icons.tsx';
import { t, useLanguage } from './i18n.ts';
import { copyText } from './owner-window.ts';
import { openImageLightbox, useLightboxScope } from './image-lightbox.tsx';

type PeleModule = typeof import('pele/lazy');
type DomPurifyFactory = typeof import('dompurify').default;
type DomPurifyInstance = ReturnType<DomPurifyFactory>;

let pelePromise: Promise<PeleModule> | null = null;
let purifyFactoryPromise: Promise<DomPurifyFactory> | null = null;
let mathResolverPromise: Promise<MathResolver | null> | null = null;
const loadedTypes = new Map<DiagramType, Promise<boolean>>();
const purifyCache = new WeakMap<Window, DomPurifyInstance>();

function getPurifier(createPurify: DomPurifyFactory, view: Window & typeof globalThis): DomPurifyInstance {
  let purifier = purifyCache.get(view);
  if (!purifier) {
    purifier = createPurify(view);
    purifyCache.set(view, purifier);
  }
  return purifier;
}

function loadPele(): Promise<PeleModule> {
  pelePromise ??= import('pele/lazy').catch(error => {
    pelePromise = null;
    throw error;
  });
  return pelePromise;
}

function loadDomPurify(): Promise<DomPurifyFactory> {
  purifyFactoryPromise ??= import('dompurify').then(mod => mod.default).catch(error => {
    purifyFactoryPromise = null;
    throw error;
  });
  return purifyFactoryPromise;
}

function loadDiagramChunk(pele: PeleModule, type: DiagramType): Promise<boolean> {
  let pending = loadedTypes.get(type);
  if (!pending) {
    pending = pele.load(type).catch(error => {
      loadedTypes.delete(type);
      throw error;
    });
    loadedTypes.set(type, pending);
  }
  return pending;
}

function loadMathResolver(): Promise<MathResolver | null> {
  mathResolverPromise ??= import('katex').then(
    ({ default: katex }) => {
      const cache = new Map<string, ReturnType<MathResolver>>();
      let probe: HTMLDivElement | null = null;
      return (tex: string, size: number) => {
        const key = `${size}:${tex}`;
        if (cache.has(key)) return cache.get(key) ?? null;
        let result: ReturnType<MathResolver> = null;
        try {
          if (!probe) {
            probe = document.createElement('div');
            probe.style.cssText = 'position:absolute;left:-9999px;visibility:hidden;display:inline-block;white-space:nowrap';
            document.body.append(probe);
          }
          probe.style.fontSize = `${size}px`;
          probe.innerHTML = katex.renderToString(tex, {
            displayMode: true,
            output: 'mathml',
            throwOnError: true,
            trust: false,
            strict: 'ignore',
            maxSize: 20,
            maxExpand: 1000,
          });
          const mathEl = probe.querySelector('math');
          mathEl?.querySelector('annotation')?.remove();
          if (mathEl) {
            const { width, height } = mathEl.getBoundingClientRect();
            result = { html: mathEl.outerHTML, width, height };
          }
        } catch {
          // Leave unsupported TeX as source text.
        }
        cache.set(key, result);
        return result;
      };
    },
    () => null,
  );
  return mathResolverPromise;
}

const KATEX_MATHML_TAGS = new Set([
  'math', 'menclose', 'mfrac', 'mi', 'mlabeledtr', 'mn', 'mo', 'mover',
  'mpadded', 'mphantom', 'mroot', 'mrow', 'mspace', 'msqrt', 'mstyle',
  'msub', 'msubsup', 'msup', 'mtable', 'mtd', 'mtext', 'mtr', 'munder', 'munderover',
]);

const KATEX_MATHML_ATTRS = new Set([
  'accent', 'accentunder', 'columnalign', 'columnlines', 'columnspacing', 'depth',
  'displaystyle', 'fence', 'largeop', 'linebreak', 'linethickness', 'lspace',
  'mathbackground', 'mathcolor', 'mathsize', 'mathvariant', 'maxsize', 'minsize',
  'notation', 'rowlines', 'rowspacing', 'rspace', 'scriptlevel', 'separator',
  'stretchy', 'voffset',
]);

const PELE_COLOR_VARS = [
  '--pele-bg',
  '--pele-fg',
  '--pele-muted',
  '--pele-line',
  '--pele-surface',
  '--pele-surface-alt',
  '--pele-border',
  '--pele-accent',
  '--pele-critical',
  ...Array.from({ length: 8 }, (_, index) => `--pele-series-${index + 1}`),
];

function createDiagramBlobUrl(svg: SVGSVGElement): string {
  const clone = svg.cloneNode(true) as SVGSVGElement;
  const view = svg.ownerDocument.defaultView ?? window;
  const computed = view.getComputedStyle(svg);
  for (const name of PELE_COLOR_VARS) {
    const value = computed.getPropertyValue(name).trim();
    if (value) clone.style.setProperty(name, value);
  }
  const rect = svg.getBoundingClientRect();
  if (!clone.getAttribute('width') && rect.width > 0) clone.setAttribute('width', String(Math.round(rect.width)));
  if (!clone.getAttribute('height') && rect.height > 0) clone.setAttribute('height', String(Math.round(rect.height)));
  clone.style.maxWidth = 'none';
  clone.style.backgroundColor = view.getComputedStyle(svg.ownerDocument.body).backgroundColor;
  const xml = new XMLSerializer().serializeToString(clone);
  return URL.createObjectURL(new Blob([xml], { type: 'image/svg+xml' }));
}

const CODE_COPY_RESET_MS = 1600;
const CODE_COPY_FAILED_RESET_MS = 2200;
let lastMermaidCopyAnnouncement = '';

export function MarkdownMermaidBlock({ code, renderedCode, streaming = false }: { code: string; renderedCode: ReactNode; streaming?: boolean }) {
  useLanguage();
  const taskId = useLightboxScope();
  const [showCode, setShowCode] = useState(false);
  const [wrapped, setWrapped] = useState(false);
  const [renderState, setRenderState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [renderError, setRenderError] = useState<string | null>(null);
  const [canRetry, setCanRetry] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [announcement, setAnnouncement] = useState('');

  const diagramHostRef = useRef<HTMLSpanElement>(null);
  const foldRef = useRef<HTMLPreElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const effectiveShowCode = showCode || streaming;

  // Chat Find can match inside the hidden Mermaid source fold; switch synchronously to code view when revealed.
  useEffect(() => {
    const fold = foldRef.current;
    if (!fold) return;
    const onReveal = () => {
      setShowCode(true);
    };
    fold.addEventListener('chat-find-reveal', onReveal);
    return () => fold.removeEventListener('chat-find-reveal', onReveal);
  }, [effectiveShowCode, renderState]);

  const trimmed = code.trim();

  useEffect(() => {
    if (effectiveShowCode) return;
    if (!trimmed) {
      setRenderState('error');
      setRenderError(t('The diagram is empty.'));
      setCanRetry(false);
      return;
    }

    let cancelled = false;
    let mountedDiagram: { destroy: () => void } | null = null;
    setRenderState('loading');
    setRenderError(null);
    setCanRetry(false);

    void (async () => {
      let loadingChunk = true;
      try {
        const [pele, createPurify] = await Promise.all([loadPele(), loadDomPurify()]);
        if (cancelled) return;
        const type = pele.detectType(trimmed);
        if (!type) {
          setRenderState('error');
          setRenderError(t('Unsupported or invalid Mermaid syntax.'));
          setCanRetry(false);
          return;
        }
        const loaded = await loadDiagramChunk(pele, type);
        if (cancelled) return;
        if (!loaded) {
          loadedTypes.delete(type);
          setRenderState('error');
          setRenderError(t('The diagram renderer could not load this diagram type.'));
          setCanRetry(true);
          return;
        }
        loadingChunk = false;
        const hasMathExpr = trimmed.includes('$$');
        const math = hasMathExpr ? await loadMathResolver() : null;
        if (cancelled) return;
        const host = diagramHostRef.current;
        if (!host) return;
        const view = host.ownerDocument.defaultView ?? window;
        const purifier = getPurifier(createPurify, view);

        const sanitize = (svg: string): Node => {
          const doc = host.ownerDocument;
          if (math) {
            return purifier.sanitize(svg, {
              ADD_TAGS: ['foreignObject', ...KATEX_MATHML_TAGS],
              ADD_ATTR: (attribute, tagName) =>
                KATEX_MATHML_TAGS.has(tagName) && KATEX_MATHML_ATTRS.has(attribute),
              HTML_INTEGRATION_POINTS: { foreignobject: true },
              FORBID_ATTR: ['href', 'xlink:href', 'src', 'srcset'],
              FORBID_TAGS: ['a', 'img', 'image', 'script', 'style'],
              USE_PROFILES: { svg: true, svgFilters: true, html: true },
              RETURN_DOM_FRAGMENT: true,
            }) ?? doc.createDocumentFragment();
          }
          return purifier.sanitize(svg, {
            FORBID_ATTR: ['href', 'xlink:href', 'src', 'srcset'],
            FORBID_TAGS: ['a', 'image', 'foreignObject', 'style'],
            USE_PROFILES: { svg: true, svgFilters: true },
            RETURN_DOM_FRAGMENT: true,
          }) ?? doc.createDocumentFragment();
        };

        mountedDiagram = pele.mount(host, trimmed, {
          links: false,
          images: false,
          zoom: false,
          autoDirection: false,
          ...(math ? { math } : {}),
          sanitize,
          onRender: () => {
            if (cancelled) return;
            setRenderState('ready');
            setRenderError(null);
            setCanRetry(false);
          },
          onError: error => {
            if (cancelled) return;
            setRenderState('error');
            setRenderError(error instanceof Error ? error.message : t('Unable to render diagram.'));
            setCanRetry(false);
          },
        });
      } catch (error) {
        if (cancelled) return;
        setRenderState('error');
        setRenderError(error instanceof Error ? error.message : t('Unable to render diagram.'));
        setCanRetry(loadingChunk);
      }
    })();

    return () => {
      cancelled = true;
      mountedDiagram?.destroy();
    };
  }, [trimmed, effectiveShowCode, retryCount]);

  async function copy(button: HTMLButtonElement) {
    if (!code) return;
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    const ok = await copyText(code, button);
    if (!mountedRef.current) return;
    const message = ok ? t('Copied') : t('Copy failed');
    const spoken = message === lastMermaidCopyAnnouncement ? `${message}\u00a0` : message;
    lastMermaidCopyAnnouncement = spoken;
    setCopyStatus(ok ? 'copied' : 'failed');
    setAnnouncement(spoken);
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      if (!mountedRef.current) return;
      setCopyStatus('idle');
      setAnnouncement('');
    }, ok ? CODE_COPY_RESET_MS : CODE_COPY_FAILED_RESET_MS);
  }

  function expandDiagram() {
    const svg = diagramHostRef.current?.querySelector('svg');
    if (!svg) return;
    const url = createDiagramBlobUrl(svg);
    openImageLightbox({
      images: [{ src: url, name: 'diagram.svg', mimeType: 'image/svg+xml' }],
      index: 0,
      ownsUrls: [url],
      ownerDocument: svg.ownerDocument,
      taskId,
    });
  }

  const copyLabel = copyStatus === 'copied' ? t('Copied') : copyStatus === 'failed' ? t('Copy failed') : t('Copy code');
  const copyIcon = copyStatus === 'copied' ? 'check' : copyStatus === 'failed' ? 'alert' : 'copy';
  const toggleLabel = showCode ? t('Show diagram') : t('Show code');
  const wrapLabel = wrapped ? t('Disable line wrap') : t('Wrap lines');
  const showingDiagramSurface = !effectiveShowCode && renderState !== 'error';

  return (
    <div
      className="markdown-code markdown-mermaid"
      data-language="mermaid"
      data-view={effectiveShowCode ? 'code' : renderState === 'error' ? 'error' : 'diagram'}
      data-wrap={wrapped ? 'true' : 'false'}
    >
      <div className="markdown-code-actions">
        <span className="markdown-code-lang">mermaid</span>
        <div className="markdown-code-buttons" role="toolbar" aria-label={t('Diagram actions')}>
          {effectiveShowCode && (
            <button
              type="button"
              className="markdown-code-btn"
              aria-pressed={wrapped}
              aria-label={wrapLabel}
              title={wrapLabel}
              onClick={() => setWrapped(value => !value)}
            >
              <Icon name="wrapText" size={13}/>
            </button>
          )}
          {!streaming && (showCode || renderState !== 'error') && (
            <button
              type="button"
              className="markdown-code-btn markdown-mermaid-toggle"
              aria-pressed={showCode}
              aria-label={toggleLabel}
              title={toggleLabel}
              onClick={() => setShowCode(value => !value)}
            >
              <Icon name={showCode ? 'diagram' : 'code'} size={13}/>
              <span>{toggleLabel}</span>
            </button>
          )}
          {showingDiagramSurface && renderState === 'ready' && (
            <button
              type="button"
              className="markdown-code-btn"
              aria-label={t('Expand diagram')}
              title={t('Expand diagram')}
              onClick={expandDiagram}
            >
              <Icon name="maximize" size={13}/>
            </button>
          )}
          <button
            type="button"
            className="markdown-code-copy"
            title={copyLabel}
            aria-label={copyLabel}
            data-copied={copyStatus === 'copied' ? '' : undefined}
            data-failed={copyStatus === 'failed' ? '' : undefined}
            onClick={event => void copy(event.currentTarget)}
          >
            <Icon name={copyIcon} size={13}/>
            {copyStatus === 'failed' && <span>{t('Copy failed')}</span>}
          </button>
          <span className="sr-only" role="status">{announcement}</span>
        </div>
      </div>

      {effectiveShowCode ? (
        <pre tabIndex={0}>{renderedCode}</pre>
      ) : (
        <>
          {renderState === 'error' && (
            <div className="markdown-mermaid-fallback">
              <div className="markdown-mermaid-error-bar">
                <p className="markdown-mermaid-error-caption" role="status">
                  {renderError
                    ? t('Unable to render diagram: {error}', { error: renderError })
                    : t('Unable to render diagram.')}
                </p>
                {canRetry && (
                  <button
                    type="button"
                    className="markdown-code-btn markdown-mermaid-retry"
                    onClick={() => setRetryCount(count => count + 1)}
                  >
                    <Icon name="refresh" size={13}/>
                    <span>{t('Retry')}</span>
                  </button>
                )}
              </div>
              <pre tabIndex={0}>{renderedCode}</pre>
            </div>
          )}
          <div className="markdown-mermaid-canvas" hidden={renderState === 'error'}>
            <button
              type="button"
              className="markdown-mermaid-expand-trigger"
              aria-label={t('Expand diagram')}
              title={t('Expand diagram')}
              onClick={expandDiagram}
            >
              <span ref={diagramHostRef} className="markdown-mermaid-svg-host"/>
            </button>
          </div>
          {renderState !== 'error' && (
            <pre ref={foldRef} data-chat-find-fold="" className="markdown-mermaid-search-source" aria-hidden="true">
              {code}
            </pre>
          )}
        </>
      )}
    </div>
  );
}
