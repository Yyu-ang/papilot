import { isNode } from './owner-window.ts';

const FIND_REGION_SELECTOR = '.activity-panel, .pdf-view, .review-viewport, .source-panel, .cm-editor';
const EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"], [role="searchbox"]';

const trackedDocuments = new WeakSet<Document>();
const lastRegionByDoc = new WeakMap<Document, Element>();

function asElement(target: EventTarget | null | undefined): Element | null {
  if (!isNode(target)) return null;
  if (target.nodeType === 1) return target as Element;
  if (target.nodeType === 3) return target.parentElement;
  return null;
}

function isNeutralFocus(target: EventTarget | null | undefined, doc: Document): boolean {
  if (!target || target === doc || target === doc.defaultView) return true;
  const element = asElement(target);
  return !element || element === doc.body || element === doc.documentElement;
}

function isEditableOutside(target: EventTarget | null | undefined, root: HTMLElement): boolean {
  const element = asElement(target);
  return Boolean(element && !root.contains(element) && element.closest(EDITABLE_SELECTOR));
}

function topmostOpenDialog(doc: Document): HTMLDialogElement | null {
  const dialogs = doc.querySelectorAll<HTMLDialogElement>('dialog[open]');
  return dialogs.length ? dialogs[dialogs.length - 1] : null;
}

function isRegionUsable(region: Element | null, doc: Document): region is HTMLElement {
  if (!region || !region.isConnected || region.ownerDocument !== doc) return false;
  if (region.closest('[hidden], [inert]')) return false;
  const html = region as HTMLElement;
  if (html.clientHeight <= 0 && html.getBoundingClientRect().height <= 0) return false;
  const openDialog = topmostOpenDialog(doc);
  if (openDialog && !openDialog.contains(region)) return false;
  return true;
}

function findRegionFor(target: EventTarget | null | undefined, doc: Document): Element | null {
  const element = asElement(target);
  if (!element || element.ownerDocument !== doc) return null;
  const region = element.closest(FIND_REGION_SELECTOR);
  return region && isRegionUsable(region, doc) ? region : null;
}

/** Records the most recently interacted panel in `doc` so Cmd/Ctrl+F stays
 *  scoped to Chat, PDF, Review, or Source even when plain text is clicked. */
export function trackFindScope(doc: Document | null | undefined): void {
  if (!doc || trackedDocuments.has(doc)) return;
  trackedDocuments.add(doc);
  const remember = (event: Event) => {
    const region = findRegionFor(event.target, doc);
    if (region) lastRegionByDoc.set(doc, region);
    else lastRegionByDoc.delete(doc);
  };
  doc.addEventListener('pointerdown', remember, true);
  doc.addEventListener('focusin', remember, true);
}

/** Explicitly marks `region` as the last interacted find scope in its document. */
export function markFindRegion(region: Element | null | undefined): void {
  if (!region?.ownerDocument) return;
  trackFindScope(region.ownerDocument);
  if (isRegionUsable(region, region.ownerDocument)) lastRegionByDoc.set(region.ownerDocument, region);
}

/** Resolves which findable panel currently owns Cmd/Ctrl+F in `doc`.
 *  Falls back to the remembered region strictly when document focus is neutral
 *  (`body`, `documentElement`, or `null`). */
export function resolveFindRegion(doc: Document, target: EventTarget | null | undefined): Element | null {
  trackFindScope(doc);
  const direct = findRegionFor(target, doc);
  if (direct) return direct;
  if (!isNeutralFocus(target, doc)) return null;
  const active = doc.activeElement;
  if (!isNeutralFocus(active, doc)) {
    return findRegionFor(active, doc);
  }
  const remembered = lastRegionByDoc.get(doc) ?? null;
  return isRegionUsable(remembered, doc) ? remembered : null;
}

export function isFindShortcut(event: Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>): boolean {
  return (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f';
}

/** Whether this Chat `.activity-panel` should handle a Cmd/Ctrl+F keydown event. */
export function chatOwnsFind(panel: HTMLElement | null, event: KeyboardEvent): boolean {
  if (!panel) return false;
  const doc = panel.ownerDocument;
  if (!isRegionUsable(panel, doc)) return false;
  const resolved = resolveFindRegion(doc, event.target);
  if (resolved) return resolved === panel;
  if (!isNeutralFocus(event.target, doc) || !isNeutralFocus(doc.activeElement, doc)) return false;
  // In a popped-out chat window or chat-only view (no visible PDF/Review/Source),
  // a single visible Chat panel owns Cmd/Ctrl+F by default when focus is neutral.
  const openDialog = topmostOpenDialog(doc);
  const scope: ParentNode = openDialog ?? doc;
  const others = Array.from(scope.querySelectorAll('.pdf-view, .review-viewport, .source-panel, .cm-editor'))
    .filter(el => isRegionUsable(el, doc));
  if (others.length > 0) return false;
  const chats = Array.from(scope.querySelectorAll('.activity-panel')).filter(el => isRegionUsable(el, doc));
  return chats.length === 1 && chats[0] === panel;
}

/** Whether a PDF viewer or Review viewport should handle a Cmd/Ctrl+F keydown event. */
export function pdfOwnsFind(root: HTMLElement | null, event: KeyboardEvent): boolean {
  if (!root) return false;
  const doc = root.ownerDocument;
  if (!isRegionUsable(root, doc)) return false;
  const resolved = resolveFindRegion(doc, event.target);
  if (resolved) return resolved === root || root.contains(resolved);
  if (isEditableOutside(event.target, root)) return false;
  return true;
}
