import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { GitDiff } from '../shared.ts';
import { parseGitDiff, type DiffLine } from './git-diff.ts';
import { Icon } from './icons.tsx';
import { t } from './i18n.ts';
import { browserStorage } from './storage.ts';
import './git-diff.css';

const ROW_HEIGHT = 24;
const OVERSCAN = ROW_HEIGHT * 40;
const WRAP_STORAGE_KEY = 'papilot:git-diff-wrap';
const readWrap = () => browserStorage.getItem(WRAP_STORAGE_KEY) === 'on';
// Tab stops and wide characters need room even when their row is off screen.
const columns = (text: string) => Array.from(text).reduce((n, char) => n + (char === '\t' ? 4 - n % 4 : char.codePointAt(0)! > 255 ? 2 : 1), 0);
const lowerBound = (positions: Float64Array, value: number) => {
  let low = 0, high = Math.max(0, positions.length - 2);
  while (low < high) {
    const middle = (low + high) >> 1;
    if (positions[middle + 1] <= value) low = middle + 1; else high = middle;
  }
  return low;
};

export function GitDiffView({ path, scopeLabel, revision, live = false, load, onClose, lead, tools }: {
  path: string; scopeLabel: string; revision: string; live?: boolean; load: (path: string, signal: AbortSignal) => Promise<GitDiff>;
  onClose?: () => void; lead?: ReactNode; tools?: ReactNode;
}) {
  const [diff, setDiff] = useState<GitDiff | null>(null), [error, setError] = useState(''), [loading, setLoading] = useState(true), [retry, setRetry] = useState(0);
  const scroll = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState({ top: 0, height: 800 });
  const [contentWidth, setContentWidth] = useState(0);
  const [charWidth, setCharWidth] = useState(7.2);
  const [measureVersion, setMeasureVersion] = useState(0);
  const [wrap, setWrap] = useState(readWrap);
  const [activeChange, setActiveChange] = useState(0);
  const jumpTarget = useRef<number | null>(null);
  const pendingAnchor = useRef<number | null>(null);
  const layout = useRef<{ lines: DiffLine[]; key: string; heights: Map<number, number> }>({ lines: [], key: '', heights: new Map() });
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined, pending = false;
    // Status and line counts can stay identical after an edit. Refresh mutable
    // diffs directly, waiting for each request before scheduling the next one.
    const refresh = async () => {
      if (pending || controller.signal.aborted) return;
      clearTimeout(timer);
      pending = true;
      try {
        const result = await load(path, controller.signal);
        if (!controller.signal.aborted) { setDiff(result); setError(''); }
      } catch (error) {
        if (!controller.signal.aborted) setError(error instanceof Error ? error.message : String(error));
      } finally {
        pending = false;
        if (!controller.signal.aborted) {
          setLoading(false);
          if (live) timer = setTimeout(poll, 5000);
        }
      }
    };
    const poll = () => {
      if (document.hidden) timer = setTimeout(poll, 5000);
      else void refresh();
    };
    const resume = () => { if (!document.hidden) void refresh(); };
    setLoading(true); setError('');
    void refresh();
    if (live) {
      window.addEventListener('focus', resume);
      document.addEventListener('visibilitychange', resume);
    }
    return () => {
      controller.abort(); clearTimeout(timer);
      window.removeEventListener('focus', resume);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [path, revision, live, load, retry]);
  useEffect(() => {
    const box = scroll.current!;
    box.focus({ preventScroll: true });
    const update = () => {
      setViewport({ top: box.scrollTop, height: box.clientHeight });
      setContentWidth(previous => previous === box.clientWidth ? previous : box.clientWidth);
      const style = getComputedStyle(box);
      const context = document.createElement('canvas').getContext('2d');
      if (context) {
        context.font = `${style.fontSize} ${style.fontFamily}`;
        const measured = context.measureText('0').width || parseFloat(style.fontSize) * 0.6 || 7.2;
        setCharWidth(previous => Math.abs(previous - measured) > 0.05 ? measured : previous);
      }
    };
    update();
    const resize = new ResizeObserver(update);
    resize.observe(box);
    return () => resize.disconnect();
  }, []);
  const parsed = useMemo(() => parseGitDiff(diff?.diff || ''), [diff?.diff]);
  const width = useMemo(() => parsed.lines.reduce((max, line) => Math.max(max, columns(line.text)), 0), [parsed]);
  const layoutKey = `${wrap ? 'wrap' : 'nowrap'}:${Math.round(contentWidth)}:${Math.round(charWidth * 100)}`;
  if (layout.current.lines !== parsed.lines || layout.current.key !== layoutKey) layout.current = { lines: parsed.lines, key: layoutKey, heights: new Map() };
  const prefix = useMemo(() => {
    const positions = new Float64Array(parsed.lines.length + 1);
    if (!wrap) {
      for (let index = 0; index < parsed.lines.length; index++) positions[index + 1] = positions[index] + ROW_HEIGHT;
      return positions;
    }
    const heights = layout.current.heights;
    const mobile = typeof window !== 'undefined' && window.matchMedia('(max-width: 680px)').matches;
    const codeWidth = Math.max(80, contentWidth - (mobile ? 82 : 118) - 16);
    const charsPerLine = Math.max(8, Math.floor(codeWidth / (charWidth || 7.2)));
    for (let index = 0; index < parsed.lines.length; index++) {
      const measured = heights.get(index);
      const estimate = Math.max(1, Math.ceil(columns(parsed.lines[index].text) / charsPerLine)) * ROW_HEIGHT;
      positions[index + 1] = positions[index] + (measured ?? estimate);
    }
    return positions;
  }, [parsed, wrap, contentWidth, charWidth, measureVersion]);
  const total = prefix[parsed.lines.length] || 0;
  const start = parsed.lines.length ? lowerBound(prefix, viewport.top - OVERSCAN) : 0;
  const end = parsed.lines.length ? Math.min(parsed.lines.length, lowerBound(prefix, viewport.top + viewport.height + OVERSCAN) + 1) : 0;
  const current = Math.min(activeChange, Math.max(0, parsed.changes.length - 1));
  useLayoutEffect(() => {
    if (pendingAnchor.current === null) return;
    const box = scroll.current;
    if (!box) { pendingAnchor.current = null; return; }
    const index = Math.min(pendingAnchor.current, Math.max(0, parsed.lines.length - 1));
    pendingAnchor.current = null;
    const top = Math.min(prefix[index] ?? 0, Math.max(0, box.scrollHeight - box.clientHeight));
    jumpTarget.current = top === box.scrollTop ? null : top;
    box.scrollTo({ top, behavior: 'instant' });
    setViewport({ top, height: box.clientHeight });
  }, [wrap]);
  useLayoutEffect(() => {
    if (!wrap) return;
    const box = scroll.current;
    if (!box) return;
    const heights = layout.current.heights;
    let changed = false;
    for (const row of box.querySelectorAll<HTMLElement>('.git-source-line')) {
      const index = Number(row.dataset.diffRow);
      const height = row.getBoundingClientRect().height;
      if (!Number.isFinite(height) || height <= 0) continue;
      if (Math.abs((heights.get(index) ?? -1) - height) > 0.5) { heights.set(index, height); changed = true; }
    }
    if (changed) setMeasureVersion(value => value + 1);
  }, [wrap, start, end, parsed, layoutKey, measureVersion]);
  const toggleWrap = () => {
    const box = scroll.current;
    if (box && parsed.lines.length) pendingAnchor.current = Math.min(parsed.lines.length - 1, Math.max(0, lowerBound(prefix, box.scrollTop)));
    const next = !wrap;
    browserStorage.setItem(WRAP_STORAGE_KEY, next ? 'on' : 'off');
    setWrap(next);
  };
  const jump = (index: number) => {
    const box = scroll.current;
    if (!box || index < 0 || index >= parsed.changes.length) return;
    const top = Math.min(prefix[parsed.changes[index]] ?? 0, Math.max(0, box.scrollHeight - box.clientHeight));
    jumpTarget.current = top === box.scrollTop ? null : top;
    setActiveChange(index);
    box.scrollTo({ top, behavior: 'instant' });
    box.focus({ preventScroll: true });
  };
  const slash = path.lastIndexOf('/');
  return <section className="manuscript-pages git-diff-view" aria-label={t('Changes in {path}', { path })} aria-busy={loading} onKeyDown={event => {
    if (event.key === 'Escape' && onClose) { event.preventDefault(); event.stopPropagation(); onClose(); }
  }}>
    <div className="git-diff-toolbar">
      {lead}
      <div className="git-diff-file-bar">
        <div className="git-diff-title" title={path}><strong>{path.slice(slash + 1)}</strong>{slash > 0 && <span>{path.slice(0, slash)}</span>}</div>
        {scopeLabel && <span className="git-diff-scope" title={scopeLabel}>{scopeLabel}</span>}
        {diff && <span className="git-diff-totals" aria-label={t('{added} lines added, {deleted} lines removed', { added: parsed.added, deleted: parsed.deleted })}><span className="add">+{parsed.added}</span><span className="del">−{parsed.deleted}</span></span>}
        <div className="git-diff-navigation">
          <span className="git-diff-position">{parsed.changes.length ? `${current + 1} / ${parsed.changes.length}` : ''}</span>
          <button type="button" className="icon-button" aria-label={t('Previous change')} title={t('Previous change')} disabled={!parsed.changes.length || current === 0} onClick={() => jump(current - 1)}><Icon name="arrowUp" size={15}/></button>
          <button type="button" className="icon-button" aria-label={t('Next change')} title={t('Next change')} disabled={!parsed.changes.length || current === parsed.changes.length - 1} onClick={() => jump(current + 1)}><Icon name="arrowDown" size={15}/></button>
          <button type="button" className="icon-button" aria-label={t('Wrap long lines')} title={t('Wrap long lines')} aria-pressed={wrap} onClick={toggleWrap}><Icon name="lineBreak" size={15}/></button>
        </div>
        {tools}
      </div>
    </div>
    <div ref={scroll} className={'git-source-scroll' + (wrap ? ' wrap-lines' : '')} tabIndex={0} onScroll={event => {
      const box = event.currentTarget;
      if (box.scrollTop !== viewport.top) {
        if (jumpTarget.current === null || Math.abs(box.scrollTop - jumpTarget.current) > 1) setActiveChange(Math.max(0, parsed.changes.findLastIndex(row => prefix[row] <= box.scrollTop + ROW_HEIGHT)));
        jumpTarget.current = null;
      }
      setViewport({ top: box.scrollTop, height: box.clientHeight });
    }}>
      {error ? <div className="git-diff-error"><p className="inline-error" role="alert">{error}</p><button type="button" className="button secondary compact" onClick={() => setRetry(value => value + 1)}>{t('Retry')}</button></div>
        : !diff ? <p className="git-diff-note" role="status">{t('Loading the diff…')}</p>
        : !parsed.lines.length ? <p className="git-diff-note">{t('No textual changes.')}</p>
        : <div className={'git-source-lines' + (wrap ? ' wrapped' : '')} style={{ height: total, width: wrap ? '100%' : `calc(${width + 2}ch + 128px)` }}>
          {parsed.lines.slice(start, end).map((line, offset) => {
            const index = start + offset;
            return <div key={index} className={'git-source-line ' + line.kind + (index === parsed.changes[current] ? ' current-change' : '')} style={{ top: prefix[index] }} data-diff-row={index}>
              <span className="git-source-number" aria-hidden="true">{line.before}</span><span className="git-source-number" aria-hidden="true">{line.after}</span>
              <span className="git-source-sign" aria-hidden="true">{line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : line.kind === 'hunk' ? '⋯' : ''}</span>
              <code title={line.kind === 'hunk' ? t('Unchanged lines omitted') : undefined}>{line.text || ' '}</code>
            </div>;
          })}
        </div>}
    </div>
    {diff?.truncated && <p className="git-diff-note git-diff-truncated">{t('The diff is too long to show in full.')}</p>}
  </section>;
}
