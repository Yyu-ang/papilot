/** The window an element is shown in: a part of the workspace may have
 *  moved to a window of its own (popout-window.ts). */
export const viewOf = (node?: Node | null): Window => node?.ownerDocument?.defaultView ?? window;

/** Whether a value is a node of any window: `instanceof Node` is false for
 *  the nodes of a window of their own, whose Node is another constructor. */
export const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && 'nodeType' in value && typeof (value as Node).contains === 'function';

/** Copies text with the clipboard of the window `from` is shown in, since an
 *  unfocused window's clipboard refuses. Clipboard access needs a secure
 *  context; plain HTTP (as over Tailscale) falls back to a hidden selection,
 *  and the Electron shell uses its native clipboard bridge when available. */
export async function copyText(text: string, from?: Node | null) {
  const view = viewOf(from) as Window & { papilotDesktop?: { writeClipboard?: (value: string) => Promise<boolean> } };
  const bridge = view.papilotDesktop?.writeClipboard;
  if (typeof bridge === 'function') {
    try { if (await bridge(text)) return true; } catch { /* fall through to browser APIs */ }
  }
  const clipboard = view.navigator?.clipboard;
  if (typeof clipboard?.writeText === 'function') {
    try { await clipboard.writeText(text); return true; } catch { /* fall back to a selection copy */ }
  }
  const doc = view.document, previous = doc.activeElement as { isConnected?: boolean; focus?: (options?: FocusOptions) => void } | null, field = doc.createElement('textarea');
  field.value = text; field.readOnly = true; field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0';
  const host = doc.querySelector('dialog[open]') || doc.body;
  host.append(field);
  try {
    field.focus({ preventScroll: true });
    field.select();
    field.setSelectionRange(0, text.length);
    return typeof doc.execCommand === 'function' && doc.execCommand('copy');
  } catch { return false; } finally {
    field.remove();
    if (previous?.isConnected && typeof previous.focus === 'function') previous.focus({ preventScroll: true });
  }
}
