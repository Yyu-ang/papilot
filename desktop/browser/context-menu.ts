import { isAllowedBrowserUrl } from './url.js';

export interface BrowserContextMenuParams {
  x: number;
  y: number;
  pageURL: string;
  linkURL: string;
  srcURL: string;
  mediaType: string;
  selectionText: string;
  isEditable: boolean;
  misspelledWord?: string;
  dictionarySuggestions?: string[];
  editFlags?: {
    canUndo?: boolean;
    canRedo?: boolean;
    canCut?: boolean;
    canCopy?: boolean;
    canPaste?: boolean;
    canSelectAll?: boolean;
  };
}

export interface BrowserContextMenuState {
  canGoBack: boolean;
  canGoForward: boolean;
  isPackaged: boolean;
  canCaptureToPaper?: boolean;
}

export type BrowserContextMenuDescriptor =
  | { type: 'separator' }
  | {
    id: string;
    label: string;
    enabled?: boolean;
    action:
      | { kind: 'replace-misspelling'; suggestion: string }
      | { kind: 'open-tab'; url: string; background: boolean }
      | { kind: 'copy-text'; text: string }
      | { kind: 'copy-image'; x: number; y: number }
      | { kind: 'capture-element'; x: number; y: number; preferMedia: boolean }
      | { kind: 'start-picker' }
      | { kind: 'undo' }
      | { kind: 'redo' }
      | { kind: 'cut' }
      | { kind: 'copy' }
      | { kind: 'paste' }
      | { kind: 'paste-plain' }
      | { kind: 'select-all' }
      | { kind: 'back' }
      | { kind: 'forward' }
      | { kind: 'reload' }
      | { kind: 'open-external'; url: string }
      | { kind: 'inspect'; x: number; y: number };
  };

function escapeMenuLabel(raw: string): string {
  return raw.replace(/&/g, '&&');
}

function clipLabel(raw: string, max = 32): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  const clipped = cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
  return escapeMenuLabel(clipped);
}

function pushSection(
  out: BrowserContextMenuDescriptor[],
  items: BrowserContextMenuDescriptor[],
): void {
  if (!items.length) return;
  const last = out[out.length - 1];
  if (last && !('type' in last)) {
    out.push({ type: 'separator' });
  }
  out.push(...items);
}

/**
 * Pure builder for the built-in browser's native right-click context menu.
 * Validates all link, image, and page URLs against isAllowedBrowserUrl so
 * unsafe schemes (javascript:, file:, etc.) are never offered to open.
 */
export function buildBrowserContextMenuTemplate(
  params: BrowserContextMenuParams,
  state: BrowserContextMenuState,
): BrowserContextMenuDescriptor[] {
  const items: BrowserContextMenuDescriptor[] = [];

  if (params.isEditable && params.misspelledWord && params.dictionarySuggestions?.length) {
    pushSection(
      items,
      params.dictionarySuggestions.slice(0, 5).map((suggestion, index) => ({
        id: `spell-${index}`,
        label: escapeMenuLabel(suggestion),
        action: { kind: 'replace-misspelling', suggestion },
      })),
    );
  }

  const safeLink = isAllowedBrowserUrl(params.linkURL) ? params.linkURL : '';
  if (safeLink) {
    pushSection(items, [
      { id: 'open-link-tab', label: 'Open Link in New Tab', action: { kind: 'open-tab', url: safeLink, background: true } },
      { id: 'copy-link', label: 'Copy Link Address', action: { kind: 'copy-text', text: safeLink } },
    ]);
  }

  const safePage = isAllowedBrowserUrl(params.pageURL) ? params.pageURL : '';
  const canCapture = Boolean(state.canCaptureToPaper && safePage);

  if (params.mediaType === 'image') {
    const safeSrc = isAllowedBrowserUrl(params.srcURL) ? params.srcURL : '';
    const imageItems: BrowserContextMenuDescriptor[] = [];
    if (canCapture) {
      imageItems.push({
        id: 'send-image-to-paper',
        label: 'Send Image to Paper',
        action: { kind: 'capture-element', x: params.x, y: params.y, preferMedia: true },
      });
    }
    if (safeSrc) {
      imageItems.push({ id: 'open-image-tab', label: 'Open Image in New Tab', action: { kind: 'open-tab', url: safeSrc, background: true } });
    }
    imageItems.push({ id: 'copy-image', label: 'Copy Image', action: { kind: 'copy-image', x: params.x, y: params.y } });
    if (safeSrc) {
      imageItems.push({ id: 'copy-image-url', label: 'Copy Image Address', action: { kind: 'copy-text', text: safeSrc } });
    }
    pushSection(items, imageItems);
  }

  if (canCapture && !params.isEditable) {
    const captureItems: BrowserContextMenuDescriptor[] = [];
    if (params.mediaType !== 'image') {
      captureItems.push({
        id: 'send-element-to-paper',
        label: 'Send Element to Paper',
        action: { kind: 'capture-element', x: params.x, y: params.y, preferMedia: false },
      });
    }
    captureItems.push({
      id: 'pick-element-for-paper',
      label: 'Pick Element or Region for Paper…',
      action: { kind: 'start-picker' },
    });
    pushSection(items, captureItems);
  }

  const selection = params.selectionText.trim();
  if (params.isEditable) {
    const flags = params.editFlags ?? {};
    pushSection(items, [
      { id: 'undo', label: 'Undo', enabled: flags.canUndo !== false, action: { kind: 'undo' } },
      { id: 'redo', label: 'Redo', enabled: flags.canRedo !== false, action: { kind: 'redo' } },
    ]);
    pushSection(items, [
      { id: 'cut', label: 'Cut', enabled: flags.canCut !== false, action: { kind: 'cut' } },
      { id: 'copy', label: 'Copy', enabled: flags.canCopy !== false, action: { kind: 'copy' } },
      { id: 'paste', label: 'Paste', enabled: flags.canPaste !== false, action: { kind: 'paste' } },
      { id: 'paste-plain', label: 'Paste and Match Style', enabled: flags.canPaste !== false, action: { kind: 'paste-plain' } },
      { id: 'select-all', label: 'Select All', enabled: flags.canSelectAll !== false, action: { kind: 'select-all' } },
    ]);
  } else if (selection) {
    const scholarUrl = `https://scholar.google.com/scholar?q=${encodeURIComponent(selection.slice(0, 240))}`;
    pushSection(items, [
      { id: 'copy', label: 'Copy', action: { kind: 'copy' } },
      {
        id: 'search-scholar',
        label: `Search Google Scholar for “${clipLabel(selection)}”`,
        action: { kind: 'open-tab', url: scholarUrl, background: false },
      },
    ]);
  }

  pushSection(items, [
    { id: 'back', label: 'Back', enabled: state.canGoBack, action: { kind: 'back' } },
    { id: 'forward', label: 'Forward', enabled: state.canGoForward, action: { kind: 'forward' } },
    { id: 'reload', label: 'Reload', action: { kind: 'reload' } },
  ]);

  if (safePage) {
    pushSection(items, [
      { id: 'copy-page-url', label: 'Copy Page URL', action: { kind: 'copy-text', text: safePage } },
      { id: 'open-external', label: 'Open in Default Browser', action: { kind: 'open-external', url: safePage } },
    ]);
  }

  if (!state.isPackaged) {
    pushSection(items, [
      { id: 'inspect', label: 'Inspect Element', action: { kind: 'inspect', x: params.x, y: params.y } },
    ]);
  }

  return items;
}
