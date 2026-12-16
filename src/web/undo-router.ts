import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { POPOUT_VISIBILITY, popoutDocuments } from './popout-window.ts';

export type UndoDirection = 'undo' | 'redo';
export type UndoResult = 'handled' | 'blocked' | 'unowned';

export type UndoScope =
  | { kind: 'review'; taskId: string }
  | { kind: 'changes'; projectId: string }
  | { kind: 'draft'; taskId: string }
  | { kind: 'manuscript'; projectId: string }
  | { kind: 'return'; taskId: string; noteId?: string; key?: string }
  | { kind: 'none' };

export type ReviewSubScope =
  | { kind: 'review' }
  | { kind: 'draft' }
  | { kind: 'return'; noteId: string; key: string };

export interface UndoHandlers {
  review: (taskId: string) => UndoResult;
  changes: (projectId: string) => UndoResult;
  draft: (taskId: string, direction: UndoDirection) => UndoResult;
  manuscript: (projectId: string, direction: UndoDirection) => UndoResult;
  returnNote: (taskId: string, direction: UndoDirection, noteId?: string, key?: string) => UndoResult;
}

export interface LastRegion {
  root: Element;
  scope: UndoScope;
}

export interface ReviewFrameRegistration {
  doc: Document;
  mode: 'review' | 'changes';
  taskId?: string;
  projectId?: string;
  ready: () => boolean;
  dispatchUndo: () => UndoResult;
}

interface FrameState extends ReviewFrameRegistration {
  subScope: ReviewSubScope;
  cleanup?: () => void;
}

const SCOPE_SELECTOR = '[data-undo-scope], .panel-pane[data-pane], .panel-tab[data-tab]';
const EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"], .cm-editor';
const OVERLAY_TARGET_SELECTOR = '[role="menu"], [role="listbox"], .stamp-wheel-overlay';
const TRANSIENT_OVERLAY_SELECTOR = '[role="menu"], [role="listbox"], [popover], .stamp-wheel-overlay';
const MODAL_SELECTOR = 'dialog[open], [aria-modal="true"]';
const OPEN_OVERLAY_SELECTOR = 'dialog[open], [aria-modal="true"], [popover]:popover-open:not(.rail-tip):not([role="tooltip"]), .stamp-wheel-overlay';
const REVIEW_DRAFT_IFRAME_SELECTOR = '.review-note-tag, .review-select-menu, .review-comment, .review-region-capture, .review-point-capture';
const REVIEW_CONTROL_IFRAME_SELECTOR = '.change-head, .actions, .bar, .review-mode, .nav, .unit-chip, .note-options, .change-map';

function asElement(node: EventTarget | null | undefined): Element | null {
  if (!node || typeof node !== 'object') return null;
  const typed = node as { nodeType?: number; parentElement?: Element | null };
  if (typed.nodeType === 1) return node as Element;
  if (typed.nodeType === 3) return typed.parentElement ?? null;
  return null;
}

export function undoDirection(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'defaultPrevented' | 'isComposing'>): UndoDirection | null {
  if (event.defaultPrevented || event.isComposing || event.altKey || !(event.metaKey || event.ctrlKey)) return null;
  const key = event.key.toLowerCase();
  if (key === 'z') return event.shiftKey ? 'redo' : 'undo';
  if (key === 'y' && event.ctrlKey && !event.metaKey && !event.shiftKey) return 'redo';
  return null;
}

export function isEditableTarget(target: EventTarget | null | undefined): boolean {
  const element = asElement(target);
  if (!element) return false;
  if ((element as HTMLElement).isContentEditable) return true;
  return Boolean(element.closest(EDITABLE_SELECTOR));
}

export function isTransientOverlayTarget(target: EventTarget | null | undefined): boolean {
  const element = asElement(target);
  return Boolean(element?.closest(TRANSIENT_OVERLAY_SELECTOR));
}

export function hasBlockingOverlay(doc: Pick<Document, 'querySelector'>, target: EventTarget | null | undefined, hostDoc?: Pick<Document, 'querySelector'> | null): boolean {
  const element = asElement(target);
  if (element?.closest(OVERLAY_TARGET_SELECTOR)) return true;
  if (doc.querySelector(OPEN_OVERLAY_SELECTOR)) return true;
  if (hostDoc && hostDoc !== doc && hostDoc.querySelector(MODAL_SELECTOR)) return true;
  return false;
}

export function isRegionActive(root: Element, doc: Document): boolean {
  if (!root.isConnected || root.ownerDocument !== doc) return false;
  if (root.closest('[hidden], [inert]')) return false;
  const el = root as HTMLElement;
  if (typeof el.checkVisibility === 'function' && !el.checkVisibility()) return false;
  return true;
}

export function parseScopeFromElement(target: EventTarget | null | undefined, currentProjectId: string): LastRegion | null {
  const element = asElement(target);
  if (!element) return null;
  const match = element.closest(SCOPE_SELECTOR);
  if (!match) return null;
  const explicit = match.getAttribute('data-undo-scope');
  if (explicit) {
    if (explicit === 'none') return { root: match, scope: { kind: 'none' } };
    if (explicit === 'review') {
      const taskId = match.getAttribute('data-undo-task') || '';
      return { root: match, scope: taskId ? { kind: 'review', taskId } : { kind: 'none' } };
    }
    if (explicit === 'changes') {
      const projectId = match.getAttribute('data-undo-project') || currentProjectId;
      return { root: match, scope: projectId ? { kind: 'changes', projectId } : { kind: 'none' } };
    }
    if (explicit === 'draft') {
      const taskId = match.getAttribute('data-undo-task') || '';
      return { root: match, scope: taskId ? { kind: 'draft', taskId } : { kind: 'none' } };
    }
    if (explicit === 'manuscript') {
      const projectId = match.getAttribute('data-undo-project') || currentProjectId;
      return { root: match, scope: projectId ? { kind: 'manuscript', projectId } : { kind: 'none' } };
    }
    if (explicit === 'return') {
      const taskId = match.getAttribute('data-undo-task') || '';
      const noteId = match.getAttribute('data-undo-note-id') || undefined;
      const key = match.getAttribute('data-undo-note-key') || undefined;
      const stableRoot = match.closest('.panel-pane[data-pane], [data-note-result]') || match;
      return { root: stableRoot, scope: taskId ? { kind: 'return', taskId, noteId, key } : { kind: 'none' } };
    }
    return { root: match, scope: { kind: 'none' } };
  }
  const tabId = match.getAttribute('data-pane') || match.getAttribute('data-tab') || '';
  if (tabId.startsWith('chat:')) {
    const taskId = tabId.slice(5);
    return { root: match, scope: taskId ? { kind: 'draft', taskId } : { kind: 'none' } };
  }
  if (tabId === 'new') {
    return { root: match, scope: currentProjectId ? { kind: 'manuscript', projectId: currentProjectId } : { kind: 'none' } };
  }
  return { root: match, scope: { kind: 'none' } };
}

export function resolveDocumentScope(
  doc: Document,
  target: EventTarget | null | undefined,
  currentProjectId: string,
  lastRegion: LastRegion | undefined,
): UndoScope {
  const direct = parseScopeFromElement(target, currentProjectId);
  if (direct) return direct.scope;
  const element = asElement(target);
  const fallbackEligible = !element || element === doc.body || element === doc.documentElement || !element.isConnected;
  if (!fallbackEligible || !lastRegion) return { kind: 'none' };
  if (!isRegionActive(lastRegion.root, doc)) return { kind: 'none' };
  if (lastRegion.scope.kind === 'manuscript' && lastRegion.scope.projectId !== currentProjectId) return { kind: 'none' };
  return lastRegion.scope;
}

export function resolveReviewFrameScope(
  frame: Pick<FrameState, 'mode' | 'taskId' | 'projectId' | 'subScope'>,
  _target?: EventTarget | null,
): UndoScope {
  if (frame.mode === 'changes') {
    return frame.projectId ? { kind: 'changes', projectId: frame.projectId } : { kind: 'none' };
  }
  const taskId = frame.taskId || '';
  if (!taskId) return { kind: 'none' };
  if (frame.subScope.kind === 'draft') {
    return { kind: 'draft', taskId };
  }
  if (frame.subScope.kind === 'return') {
    return { kind: 'return', taskId, noteId: frame.subScope.noteId, key: frame.subScope.key };
  }
  return { kind: 'review', taskId };
}

export function dispatchUndoScope(
  scope: UndoScope,
  direction: UndoDirection,
  handlers: UndoHandlers,
  options?: { inIframe?: boolean },
): { result: UndoResult; delegateToIframe?: boolean } {
  if (scope.kind === 'none') return { result: 'unowned' };
  if (scope.kind === 'draft') {
    const result = handlers.draft(scope.taskId, direction);
    return { result: result === 'handled' ? 'handled' : 'blocked' };
  }
  if (scope.kind === 'manuscript') {
    const result = handlers.manuscript(scope.projectId, direction);
    return { result: result === 'handled' ? 'handled' : 'blocked' };
  }
  if (scope.kind === 'return') {
    const result = handlers.returnNote(scope.taskId, direction, scope.noteId, scope.key);
    return { result: result === 'handled' ? 'handled' : 'blocked' };
  }
  if (scope.kind === 'review') {
    if (direction === 'redo') return { result: 'blocked' };
    if (options?.inIframe) return { result: 'handled', delegateToIframe: true };
    const result = handlers.review(scope.taskId);
    return { result: result === 'handled' ? 'handled' : 'blocked' };
  }
  if (scope.kind === 'changes') {
    if (direction === 'redo') return { result: 'blocked' };
    if (options?.inIframe) return { result: 'handled', delegateToIframe: true };
    const result = handlers.changes(scope.projectId);
    return { result: result === 'handled' ? 'handled' : 'blocked' };
  }
  return { result: 'unowned' };
}

// Module-level coordinator shared across the main document, pop-outs, and
// registered review iframes so there is strictly one undo decision per keypress.
const lastRegions = new WeakMap<Document, LastRegion>();
const reviewFrames = new Map<Document, FrameState>();
let activeRouter: { current: { projectId: string; handlers: UndoHandlers } } | null = null;

function currentProjectId(): string {
  return activeRouter?.current.projectId ?? '';
}

function currentHandlers(): UndoHandlers | null {
  return activeRouter?.current.handlers ?? null;
}

function updateReviewFrameSubScopeFromInteraction(frame: FrameState, target: EventTarget | null, source: 'pointerdown' | 'focusin') {
  if (frame.mode !== 'review') return;
  const element = asElement(target);
  if (!element) return;
  if (isTransientOverlayTarget(element)) return;
  if (element.closest(REVIEW_DRAFT_IFRAME_SELECTOR)) {
    frame.subScope = { kind: 'draft' };
    return;
  }
  const returnToggle = element.closest('.note-return-toggle');
  if (returnToggle) {
    const noteId = returnToggle.getAttribute('data-undo-note-id') || '';
    const key = returnToggle.getAttribute('data-undo-note-key') || '';
    if (noteId && key) frame.subScope = { kind: 'return', noteId, key };
    return;
  }
  if (element.closest(REVIEW_CONTROL_IFRAME_SELECTOR)) {
    frame.subScope = { kind: 'review' };
    return;
  }
  if (source === 'pointerdown' && element.closest('.change, #paper')) {
    frame.subScope = { kind: 'review' };
  }
}

function handleIframeKeydown(frame: FrameState, event: KeyboardEvent) {
  const direction = undoDirection(event);
  if (!direction) return;
  if (isEditableTarget(event.target)) return;
  const hostDoc = typeof document !== 'undefined' ? document : null;
  if (hasBlockingOverlay(frame.doc, event.target, hostDoc)) return;
  const handlers = currentHandlers();
  if (!frame.ready() || !handlers) return;
  const scope = resolveReviewFrameScope(frame, event.target);
  if (scope.kind === 'none') return;
  // Never repeat undo/redo when holding the shortcut on an owned scope.
  if (event.repeat) {
    event.preventDefault();
    event.stopImmediatePropagation();
    return;
  }
  // Pause keyboard shortcuts inside the review iframe while text is selected,
  // matching engine/src/web/review.tsx.
  if (frame.doc.defaultView?.getSelection()?.toString()) return;
  const decision = dispatchUndoScope(scope, direction, handlers, { inIframe: true });
  if (decision.delegateToIframe) return;
  if (decision.result !== 'unowned') {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
}

export function registerReviewFrame(registration: ReviewFrameRegistration): () => void {
  const existing = reviewFrames.get(registration.doc);
  if (existing) existing.cleanup?.();
  const state: FrameState = { ...registration, subScope: { kind: 'review' } };
  const onPointerDown = (event: PointerEvent) => updateReviewFrameSubScopeFromInteraction(state, event.target, 'pointerdown');
  const onFocusIn = (event: FocusEvent) => updateReviewFrameSubScopeFromInteraction(state, event.target, 'focusin');
  const onKeyDown = (event: KeyboardEvent) => handleIframeKeydown(state, event);
  registration.doc.addEventListener('pointerdown', onPointerDown, true);
  registration.doc.addEventListener('focusin', onFocusIn, true);
  registration.doc.addEventListener('keydown', onKeyDown, true);
  const cleanup = () => {
    registration.doc.removeEventListener('pointerdown', onPointerDown, true);
    registration.doc.removeEventListener('focusin', onFocusIn, true);
    registration.doc.removeEventListener('keydown', onKeyDown, true);
    if (reviewFrames.get(registration.doc) === state) reviewFrames.delete(registration.doc);
  };
  state.cleanup = cleanup;
  reviewFrames.set(registration.doc, state);
  return cleanup;
}

export function setReviewSubScope(taskId: string, subScope: ReviewSubScope): void {
  for (const frame of reviewFrames.values()) {
    if (frame.mode === 'review' && frame.taskId === taskId) {
      frame.subScope = subScope;
    }
  }
}

export function setDocumentReturnScope(doc: Document, root: Element | null, taskId: string, noteId: string, key: string): void {
  const frame = reviewFrames.get(doc);
  if (frame && frame.mode === 'review' && frame.taskId === taskId) {
    frame.subScope = { kind: 'return', noteId, key };
    return;
  }
  const stableRoot = root?.closest('.panel-pane[data-pane], [data-note-result]') || root;
  if (stableRoot && stableRoot.ownerDocument === doc) {
    lastRegions.set(doc, { root: stableRoot, scope: { kind: 'return', taskId, noteId, key } });
  }
}

export function clearDocumentUndoRegion(doc: Document): void {
  lastRegions.delete(doc);
}

export function dispatchRegisteredReviewUndo(taskId: string): UndoResult {
  for (const frame of reviewFrames.values()) {
    if (frame.mode === 'review' && frame.taskId === taskId && frame.ready()) {
      frame.subScope = { kind: 'review' };
      return frame.dispatchUndo();
    }
  }
  return 'blocked';
}

export function dispatchRegisteredChangesUndo(projectId: string): UndoResult {
  for (const frame of reviewFrames.values()) {
    if (frame.mode === 'changes' && frame.projectId === projectId && frame.ready()) {
      return frame.dispatchUndo();
    }
  }
  return 'blocked';
}

function recordDocumentRegion(doc: Document, target: EventTarget | null) {
  if (isTransientOverlayTarget(target)) return;
  const resolved = parseScopeFromElement(target, currentProjectId());
  if (!resolved || resolved.scope.kind === 'none') {
    lastRegions.delete(doc);
    return;
  }
  lastRegions.set(doc, resolved);
  // Interacting with the host's review marking rail/tools also targets that
  // task's review draft inside its embedded frame if focus moves there next.
  if (resolved.scope.kind === 'draft' && resolved.root.matches('.review-marking-rail, .pdf-compact-tools')) {
    setReviewSubScope(resolved.scope.taskId, { kind: 'draft' });
  } else if (resolved.scope.kind === 'review') {
    setReviewSubScope(resolved.scope.taskId, { kind: 'review' });
  }
}

export function useUndoRouter({ projectId, handlers }: { projectId: string; handlers: UndoHandlers }) {
  const current = useRef({ projectId, handlers });
  current.current = { projectId, handlers };
  const [popouts, setPopouts] = useState(popoutDocuments);

  useLayoutEffect(() => {
    activeRouter = current;
    return () => {
      if (activeRouter === current) activeRouter = null;
    };
  }, []);

  useEffect(() => {
    const update = () => setPopouts(now => {
      const next = popoutDocuments();
      return next.length === now.length && next.every((doc, index) => doc === now[index]) ? now : next;
    });
    document.addEventListener(POPOUT_VISIBILITY, update);
    return () => document.removeEventListener(POPOUT_VISIBILITY, update);
  }, []);

  useEffect(() => {
    const docs = [...new Set([document, ...popouts])];
    const onPointerDown = (event: PointerEvent) => {
      const doc = event.currentTarget as Document;
      recordDocumentRegion(doc, event.target);
    };
    const onFocusIn = (event: FocusEvent) => {
      const doc = event.currentTarget as Document;
      recordDocumentRegion(doc, event.target);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const doc = event.currentTarget as Document;
      const direction = undoDirection(event);
      if (!direction) return;
      if (isEditableTarget(event.target)) return;
      if (hasBlockingOverlay(doc, event.target)) return;
      const scope = resolveDocumentScope(doc, event.target, current.current.projectId, lastRegions.get(doc));
      if (scope.kind === 'none') return;
      if (event.repeat) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      const decision = dispatchUndoScope(scope, direction, current.current.handlers);
      if (decision.result !== 'unowned') {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    for (const doc of docs) {
      doc.addEventListener('pointerdown', onPointerDown, true);
      doc.addEventListener('focusin', onFocusIn, true);
      doc.addEventListener('keydown', onKeyDown, true);
    }
    return () => {
      for (const doc of docs) {
        doc.removeEventListener('pointerdown', onPointerDown, true);
        doc.removeEventListener('focusin', onFocusIn, true);
        doc.removeEventListener('keydown', onKeyDown, true);
      }
    };
  }, [popouts]);
}
