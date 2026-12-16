import assert from 'node:assert/strict';
import test from 'node:test';
import {
  dispatchUndoScope,
  hasBlockingOverlay,
  isEditableTarget,
  parseScopeFromElement,
  resolveDocumentScope,
  resolveReviewFrameScope,
  undoDirection,
  type LastRegion,
  type UndoHandlers,
} from '../src/web/undo-router.ts';

interface FakeElement {
  nodeType: 1;
  tag: string;
  classes: Set<string>;
  attrs: Record<string, string>;
  parent: FakeElement | null;
  ownerDocument: FakeDocument;
  isConnected: boolean;
  isContentEditable: boolean;
  visible: boolean;
  matches: (selector: string) => boolean;
  closest: (selector: string) => FakeElement | null;
  getAttribute: (name: string) => string | null;
  checkVisibility: () => boolean;
}

interface FakeDocument {
  body: FakeElement;
  documentElement: FakeElement;
  overlays: Set<string>;
  querySelector: (selector: string) => FakeElement | null;
}

function matchSingleSelector(el: FakeElement, part: string): boolean {
  const s = part.trim();
  if (!s) return false;
  if (s === '[data-undo-scope]') return 'data-undo-scope' in el.attrs;
  if (s === '.panel-pane[data-pane]') return el.classes.has('panel-pane') && 'data-pane' in el.attrs;
  if (s === '.panel-tab[data-tab]') return el.classes.has('panel-tab') && 'data-tab' in el.attrs;
  if (s === '[data-note-result]') return 'data-note-result' in el.attrs;
  if (s === '[hidden]') return 'hidden' in el.attrs;
  if (s === '[inert]') return 'inert' in el.attrs;
  if (s === '[contenteditable]:not([contenteditable="false"])') return 'contenteditable' in el.attrs && el.attrs.contenteditable !== 'false';
  const role = s.match(/^\[role="([^"]+)"\]$/);
  if (role) return el.attrs.role === role[1];
  if (s.startsWith('.')) return el.classes.has(s.slice(1));
  return el.tag === s.toLowerCase();
}

function createDoc(): FakeDocument {
  const doc = { overlays: new Set<string>() } as FakeDocument;
  const make = (tag: string, opts: Partial<{ classes: string[]; attrs: Record<string, string>; parent: FakeElement | null; isConnected: boolean; isContentEditable: boolean; visible: boolean }> = {}): FakeElement => {
    const el: FakeElement = {
      nodeType: 1,
      tag: tag.toLowerCase(),
      classes: new Set(opts.classes ?? []),
      attrs: { ...(opts.attrs ?? {}) },
      parent: opts.parent ?? null,
      ownerDocument: doc,
      isConnected: opts.isConnected ?? true,
      isContentEditable: opts.isContentEditable ?? false,
      visible: opts.visible ?? true,
      matches(selector: string) {
        return selector.split(',').some(part => matchSingleSelector(el, part));
      },
      closest(selector: string) {
        let cur: FakeElement | null = el;
        while (cur) {
          if (cur.matches(selector)) return cur;
          cur = cur.parent;
        }
        return null;
      },
      getAttribute(name: string) {
        return name in el.attrs ? el.attrs[name] : null;
      },
      checkVisibility() {
        return el.visible;
      },
    };
    return el;
  };
  doc.documentElement = make('html');
  doc.body = make('body', { parent: doc.documentElement });
  doc.querySelector = (selector: string) => {
    for (const token of doc.overlays) {
      if (selector.includes(token)) return make('div');
    }
    return null;
  };
  return Object.assign(doc, { make });
}

test('undoDirection parses Cmd/Ctrl+Z, Shift+Z, and Ctrl+Y while ignoring Alt/composing/prevented', () => {
  const base = { key: 'z', ctrlKey: false, metaKey: true, altKey: false, shiftKey: false, defaultPrevented: false, isComposing: false };
  assert.equal(undoDirection(base), 'undo');
  assert.equal(undoDirection({ ...base, key: 'Z', shiftKey: true }), 'redo');
  assert.equal(undoDirection({ ...base, metaKey: false, ctrlKey: true }), 'undo');
  assert.equal(undoDirection({ ...base, metaKey: false, ctrlKey: true, key: 'y' }), 'redo');
  assert.equal(undoDirection({ ...base, key: 'y' }), null);
  assert.equal(undoDirection({ ...base, altKey: true }), null);
  assert.equal(undoDirection({ ...base, isComposing: true }), null);
  assert.equal(undoDirection({ ...base, defaultPrevented: true }), null);
  assert.equal(undoDirection({ ...base, metaKey: false, ctrlKey: false }), null);
});

test('parseScopeFromElement resolves nested scopes and panel panes accurately', () => {
  const doc = createDoc() as FakeDocument & { make: (tag: string, opts?: any) => FakeElement };
  const viewport = doc.make('div', { parent: doc.body, classes: ['review-viewport'], attrs: { 'data-undo-scope': 'review', 'data-undo-task': 'task-b' } });
  const hostButton = doc.make('button', { parent: viewport });
  const rail = doc.make('div', { parent: viewport, classes: ['review-marking-rail'], attrs: { 'data-undo-scope': 'draft', 'data-undo-task': 'task-b' } });
  const railButton = doc.make('button', { parent: rail });
  const chatA = doc.make('div', { parent: doc.body, classes: ['panel-pane'], attrs: { 'data-pane': 'chat:task-a' } });
  const deleteNoteA = doc.make('button', { parent: chatA });
  const returnButton = doc.make('button', { parent: chatA, attrs: { 'data-undo-scope': 'return', 'data-undo-task': 'task-a', 'data-undo-note-id': 'n1', 'data-undo-note-key': 'req:0' } });
  const newTaskTab = doc.make('div', { parent: doc.body, classes: ['panel-tab'], attrs: { 'data-tab': 'new' } });
  const sourcePane = doc.make('div', { parent: doc.body, classes: ['panel-pane'], attrs: { 'data-pane': 'task-source' } });
  const sidebar = doc.make('aside', { parent: doc.body, attrs: { 'data-undo-scope': 'none' } });
  const sidebarButton = doc.make('button', { parent: sidebar });

  assert.deepEqual(parseScopeFromElement(hostButton as unknown as Element, 'paper-1')?.scope, { kind: 'review', taskId: 'task-b' });
  assert.deepEqual(parseScopeFromElement(railButton as unknown as Element, 'paper-1')?.scope, { kind: 'draft', taskId: 'task-b' });
  assert.deepEqual(parseScopeFromElement(deleteNoteA as unknown as Element, 'paper-1')?.scope, { kind: 'draft', taskId: 'task-a' });
  assert.deepEqual(parseScopeFromElement(returnButton as unknown as Element, 'paper-1')?.scope, { kind: 'return', taskId: 'task-a', noteId: 'n1', key: 'req:0' });
  assert.equal(parseScopeFromElement(returnButton as unknown as Element, 'paper-1')?.root, chatA);
  assert.deepEqual(parseScopeFromElement(newTaskTab as unknown as Element, 'paper-1')?.scope, { kind: 'manuscript', projectId: 'paper-1' });
  assert.deepEqual(parseScopeFromElement(sourcePane as unknown as Element, 'paper-1')?.scope, { kind: 'none' });
  assert.deepEqual(parseScopeFromElement(sidebarButton as unknown as Element, 'paper-1')?.scope, { kind: 'none' });
});

test('resolveDocumentScope uses lastRegion only for body/detached fallback and rejects stale or hidden panes', () => {
  const doc = createDoc() as FakeDocument & { make: (tag: string, opts?: any) => FakeElement };
  const chatA = doc.make('div', { parent: doc.body, classes: ['panel-pane'], attrs: { 'data-pane': 'chat:task-a' } });
  const last: LastRegion = { root: chatA as unknown as Element, scope: { kind: 'draft', taskId: 'task-a' } };

  // Focus dropped to body after deleting the last note card in Chat A.
  assert.deepEqual(resolveDocumentScope(doc as unknown as Document, doc.body as unknown as Element, 'paper-1', last), { kind: 'draft', taskId: 'task-a' });

  // Hidden tab cannot receive body fallback undo.
  chatA.attrs.hidden = '';
  assert.deepEqual(resolveDocumentScope(doc as unknown as Document, doc.body as unknown as Element, 'paper-1', last), { kind: 'none' });
  delete chatA.attrs.hidden;

  // Detached or invisible region cannot receive fallback undo.
  chatA.visible = false;
  assert.deepEqual(resolveDocumentScope(doc as unknown as Document, doc.body as unknown as Element, 'paper-1', last), { kind: 'none' });
  chatA.visible = true;

  // Manuscript region from a previous project cannot fire after switching papers.
  const newPane = doc.make('div', { parent: doc.body, classes: ['panel-pane'], attrs: { 'data-pane': 'new' } });
  const oldPaper: LastRegion = { root: newPane as unknown as Element, scope: { kind: 'manuscript', projectId: 'paper-old' } };
  assert.deepEqual(resolveDocumentScope(doc as unknown as Document, doc.body as unknown as Element, 'paper-new', oldPaper), { kind: 'none' });
});

test('resolveReviewFrameScope isolates review decisions, draft annotations, returns, and changes', () => {
  const doc = createDoc() as FakeDocument & { make: (tag: string, opts?: any) => FakeElement };
  const card = doc.make('article', { parent: doc.body, classes: ['change'] });
  const tag = doc.make('button', { parent: card, classes: ['review-note-tag'] });

  // An explicit review action supersedes even a focused .review-note-tag.
  assert.deepEqual(resolveReviewFrameScope({ mode: 'review', taskId: 't1', subScope: { kind: 'review' } }, card as unknown as Element), { kind: 'review', taskId: 't1' });
  assert.deepEqual(resolveReviewFrameScope({ mode: 'review', taskId: 't1', subScope: { kind: 'review' } }, tag as unknown as Element), { kind: 'review', taskId: 't1' });
  assert.deepEqual(resolveReviewFrameScope({ mode: 'review', taskId: 't1', subScope: { kind: 'draft' } }, card as unknown as Element), { kind: 'draft', taskId: 't1' });
  assert.deepEqual(resolveReviewFrameScope({ mode: 'review', taskId: 't1', subScope: { kind: 'return', noteId: 'n1', key: 'k1' } }, card as unknown as Element), { kind: 'return', taskId: 't1', noteId: 'n1', key: 'k1' });
  assert.deepEqual(resolveReviewFrameScope({ mode: 'changes', projectId: 'p1', subScope: { kind: 'draft' } }, card as unknown as Element), { kind: 'changes', projectId: 'p1' });
});

test('dispatchUndoScope enforces strict single-stack ownership with zero fallthrough', () => {
  const calls: string[] = [];
  const handlers: UndoHandlers = {
    review: id => { calls.push(`review:${id}`); return 'handled'; },
    changes: id => { calls.push(`changes:${id}`); return 'handled'; },
    draft: (id, dir) => { calls.push(`draft:${id}:${dir}`); return 'blocked'; },
    manuscript: (id, dir) => { calls.push(`manuscript:${id}:${dir}`); return 'blocked'; },
    returnNote: (id, dir, noteId) => { calls.push(`return:${id}:${dir}:${noteId ?? ''}`); return 'blocked'; },
  };

  // Empty draft stack blocks instead of falling through to review.
  assert.deepEqual(dispatchUndoScope({ kind: 'draft', taskId: 't1' }, 'undo', handlers, { inIframe: true }), { result: 'blocked' });
  assert.deepEqual(calls, ['draft:t1:undo']);

  // Redo inside review iframe blocks instead of redoing draft notes.
  calls.length = 0;
  assert.deepEqual(dispatchUndoScope({ kind: 'review', taskId: 't1' }, 'redo', handlers, { inIframe: true }), { result: 'blocked' });
  assert.deepEqual(calls, []);

  // Undo inside review iframe delegates to the engine without touching draft/manuscript.
  assert.deepEqual(dispatchUndoScope({ kind: 'review', taskId: 't1' }, 'undo', handlers, { inIframe: true }), { result: 'handled', delegateToIframe: true });
  assert.deepEqual(calls, []);

  // Undo from review host toolbar dispatches review undo only.
  assert.deepEqual(dispatchUndoScope({ kind: 'review', taskId: 't1' }, 'undo', handlers), { result: 'handled' });
  assert.deepEqual(calls, ['review:t1']);

  // Unowned scope leaves the event alone.
  calls.length = 0;
  assert.deepEqual(dispatchUndoScope({ kind: 'none' }, 'undo', handlers), { result: 'unowned' });
  assert.deepEqual(calls, []);
});

test('editable targets and overlays guard native editing and modals without blocking on tooltips', () => {
  const doc = createDoc() as FakeDocument & { make: (tag: string, opts?: any) => FakeElement };
  const host = createDoc() as FakeDocument & { make: (tag: string, opts?: any) => FakeElement };
  const cmEditor = doc.make('div', { parent: doc.body, classes: ['cm-editor'] });
  const cmContent = doc.make('div', { parent: cmEditor });
  const button = doc.make('button', { parent: doc.body });
  const menu = doc.make('div', { parent: doc.body, attrs: { role: 'menu' } });
  const menuItem = doc.make('button', { parent: menu });

  assert.equal(isEditableTarget(cmContent as unknown as Element), true);
  assert.equal(isEditableTarget(button as unknown as Element), false);
  assert.equal(hasBlockingOverlay(doc as unknown as Document, menuItem as unknown as Element), true);
  assert.equal(hasBlockingOverlay(doc as unknown as Document, button as unknown as Element, host as unknown as Document), false);

  host.overlays.add('dialog[open]');
  assert.equal(hasBlockingOverlay(doc as unknown as Document, button as unknown as Element, host as unknown as Document), true);
});
