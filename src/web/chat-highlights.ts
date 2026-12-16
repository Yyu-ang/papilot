import { viewOf } from './owner-window.ts';

export type ChatHighlightName =
  | 'chat-annotation'
  | 'chat-search'
  | 'chat-search-current'
  | 'chat-annotation-flash';

const PRIORITIES: Record<ChatHighlightName, number> = {
  'chat-annotation': 1,
  'chat-search': 2,
  'chat-search-current': 3,
  'chat-annotation-flash': 4,
};

type HighlightCtor = new (...ranges: AbstractRange[]) => Highlight;
type WindowWithHighlights = Window & {
  CSS?: { highlights?: HighlightRegistry };
  Highlight?: HighlightCtor;
};

// Per-window, per-highlight-name, per-owner ranges so split chat panes and
// search/annotation highlights never overwrite one another.
const registryByWindow = new WeakMap<Window, Map<ChatHighlightName, Map<string, Range[]>>>();

export function supportsCustomHighlights(node?: Node | null): boolean {
  const view = viewOf(node) as WindowWithHighlights;
  return Boolean(view?.CSS?.highlights && typeof view.Highlight === 'function');
}

function getBucket(view: Window, name: ChatHighlightName): Map<string, Range[]> {
  let byName = registryByWindow.get(view);
  if (!byName) {
    byName = new Map();
    registryByWindow.set(view, byName);
  }
  let byOwner = byName.get(name);
  if (!byOwner) {
    byOwner = new Map();
    byName.set(name, byOwner);
  }
  return byOwner;
}

function syncHighlight(view: Window, name: ChatHighlightName): void {
  const win = view as WindowWithHighlights;
  const highlights = win.CSS?.highlights;
  const HighlightClass = win.Highlight;
  if (!highlights || typeof HighlightClass !== 'function') return;
  const byOwner = registryByWindow.get(view)?.get(name);
  const entry = new HighlightClass();
  let count = 0;
  if (byOwner) {
    for (const ranges of byOwner.values()) {
      for (const range of ranges) {
        if (range.startContainer.isConnected && range.endContainer.isConnected) {
          entry.add(range);
          count++;
        }
      }
    }
  }
  if (!count) {
    highlights.delete(name);
    return;
  }
  entry.priority = PRIORITIES[name];
  highlights.set(name, entry);
}

/** Updates one chat panel's ranges for a named CSS Custom Highlight.
 *  Returns true if CSS.highlights was available and updated, false otherwise. */
export function setChatHighlights(node: Node | null, ownerId: string, name: ChatHighlightName, ranges: Range[]): boolean {
  const view = viewOf(node);
  if (!supportsCustomHighlights(node)) return false;
  const byOwner = getBucket(view, name);
  if (ranges.length) byOwner.set(ownerId, ranges);
  else byOwner.delete(ownerId);
  syncHighlight(view, name);
  return true;
}

/** Removes all custom highlights registered by `ownerId` in `node`'s window. */
export function clearChatHighlights(node: Node | null, ownerId: string, names?: ChatHighlightName[]): void {
  const view = viewOf(node);
  if (!supportsCustomHighlights(node)) return;
  const targets = names ?? (Object.keys(PRIORITIES) as ChatHighlightName[]);
  for (const name of targets) {
    const byOwner = registryByWindow.get(view)?.get(name);
    if (!byOwner) continue;
    byOwner.delete(ownerId);
    syncHighlight(view, name);
  }
}
