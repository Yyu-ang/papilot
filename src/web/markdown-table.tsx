import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { ActionMenu, type MenuAction } from './action-menu.tsx';
import { Icon } from './icons.tsx';
import { t, useLanguage } from './i18n.ts';
import { copyText, viewOf } from './owner-window.ts';
import {
  renderTablePng,
  serializeTableToCsv,
  serializeTableToHtml,
  serializeTableToLatex,
  serializeTableToMarkdown,
} from './markdown-table-export.ts';

const COPY_RESET_MS = 1600;
const COPY_FAILED_RESET_MS = 2200;

let lastTableCopyAnnouncement = '';

async function writeHtmlClipboard(plainText: string, htmlMarkup: string, from: HTMLElement): Promise<boolean> {
  const view = viewOf(from) as Window & typeof globalThis;
  const fullHtml = `<meta charset="utf-8">${htmlMarkup}`;
  if (typeof view.ClipboardItem !== 'undefined' && typeof view.navigator.clipboard?.write === 'function') {
    try {
      const item = new view.ClipboardItem({
        'text/plain': new Blob([plainText], { type: 'text/plain' }),
        'text/html': new Blob([fullHtml], { type: 'text/html' }),
      });
      await view.navigator.clipboard.write([item]);
      return true;
    } catch {
      // Fall back to plain-text copy if rich clipboard write is rejected (e.g., insecure origin or strict permissions).
    }
  }
  return copyText(htmlMarkup, from);
}

async function writePngClipboard(table: HTMLTableElement, from: HTMLElement): Promise<boolean> {
  const view = viewOf(from) as Window & typeof globalThis;
  if (typeof view.ClipboardItem === 'undefined' || typeof view.navigator.clipboard?.write !== 'function') {
    return false;
  }
  const pngPromise = renderTablePng(table);
  try {
    // Pass the Promise directly inside the user gesture so Safari/Chromium keep clipboard activation.
    await view.navigator.clipboard.write([new view.ClipboardItem({ 'image/png': pngPromise })]);
    return true;
  } catch {
    try {
      const blob = await pngPromise;
      await view.navigator.clipboard.write([new view.ClipboardItem({ 'image/png': blob })]);
      return true;
    } catch {
      return false;
    }
  }
}

export function MarkdownTable({ children, node: _node, ...props }: ComponentProps<'table'> & { node?: unknown }) {
  useLanguage();
  const containerRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [announcement, setAnnouncement] = useState('');

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);

  const report = (ok: boolean) => {
    if (!mountedRef.current) return;
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    const message = ok ? t('Copied') : t('Copy failed');
    const spoken = message === lastTableCopyAnnouncement ? `${message}\u00a0` : message;
    lastTableCopyAnnouncement = spoken;
    setStatus(ok ? 'copied' : 'failed');
    setAnnouncement(spoken);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      if (!mountedRef.current) return;
      setStatus('idle');
      setAnnouncement('');
    }, ok ? COPY_RESET_MS : COPY_FAILED_RESET_MS);
  };

  const getTable = () => containerRef.current?.querySelector('table') ?? null;

  const copyFormat = async (format: 'markdown' | 'latex' | 'csv' | 'html' | 'png') => {
    const container = containerRef.current;
    const table = getTable();
    if (!container || !table) return;
    let ok = false;
    try {
      if (format === 'markdown') ok = await copyText(serializeTableToMarkdown(table), container);
      else if (format === 'latex') ok = await copyText(serializeTableToLatex(table), container);
      else if (format === 'csv') ok = await copyText(serializeTableToCsv(table), container);
      else if (format === 'html') {
        const html = serializeTableToHtml(table);
        ok = await writeHtmlClipboard(html, html, container);
      } else if (format === 'png') {
        ok = await writePngClipboard(table, container);
      }
    } catch {
      ok = false;
    }
    report(ok);
  };

  const canCopyPng =
    typeof ClipboardItem !== 'undefined' && typeof navigator !== 'undefined' && typeof navigator.clipboard?.write === 'function';

  const actions: MenuAction[] = [
    { id: 'markdown', label: t('Copy as Markdown'), select: () => void copyFormat('markdown') },
    { id: 'latex', label: t('Copy as LaTeX'), select: () => void copyFormat('latex') },
    { id: 'csv', label: t('Copy as CSV'), select: () => void copyFormat('csv') },
    { id: 'html', label: t('Copy as HTML'), select: () => void copyFormat('html') },
    ...(canCopyPng ? [{ id: 'png', label: t('Copy as PNG'), select: () => void copyFormat('png') }] : []),
  ];

  const triggerLabel = status === 'copied' ? t('Copied') : status === 'failed' ? t('Copy failed') : t('Copy table');
  const iconName = status === 'copied' ? 'check' : status === 'failed' ? 'alert' : 'copy';

  return (
    <div ref={containerRef} className="markdown-table-wrap">
      <div className="markdown-table">
        <table {...props}>{children}</table>
      </div>
      <div className="markdown-table-actions">
        <ActionMenu
          label={triggerLabel}
          title={triggerLabel}
          actions={actions}
          align="end"
          className="markdown-table-copy"
          menuClassName="markdown-table-menu"
        >
          <span
            className="markdown-table-copy-inner"
            data-copied={status === 'copied' ? '' : undefined}
            data-failed={status === 'failed' ? '' : undefined}
          >
            <Icon name={iconName} size={13}/>
            <span>{triggerLabel}</span>
          </span>
        </ActionMenu>
        <span className="sr-only" role="status">{announcement}</span>
      </div>
    </div>
  );
}
