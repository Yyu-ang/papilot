import {
  forwardRef, Fragment, useCallback, useDeferredValue, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type ReactNode,
} from 'react';
import { canonicalGroup, type NoteGroup } from '../note-groups.ts';
import { isTaskReviewNote, type Annotation, type InFlightMark, type MarkKind } from '../shared.ts';
import { DocumentPage, blockLines, isLocalAssetPath, type Lines } from './document-page.tsx';
import {
  blockRange1Based, findQuoteRange, matchingLineBlocks, ownBlockLines, passageLineBlocks, revealLineTarget, selectionLines, visibleRangeText,
} from './document-selection.ts';
import { ActionMenu } from './action-menu.tsx';
import { t } from './i18n.ts';
import { Icon } from './icons.tsx';
import { GroupAction, groupName, groupStyle } from './note-groups.tsx';
import { flightStatus, tagLabel, tagSpots, type Rect } from './note-marks.ts';
import { PdfNoteCard, type PdfNoteActions, type PdfNoteHandle } from './pdf-suggestion.tsx';
import { PdfToolRail, TOOL_KEYS, type PdfTool } from './pdf-tool-rail.tsx';
import { loadStamps, useStamps, type Stamp } from './stamps.ts';
import { StampWheel } from './stamp-wheel.tsx';
import { browserStorage } from './storage.ts';
import { withoutFrontMatter } from '../../engine/src/web/markdown-source.ts';
import './pdf-suggestion.css';
import './pdf-tools.css';
import './source-panel.css';

export { DocumentPage, blockLines, isLocalAssetPath };

export type DocumentStyle = 'paper' | 'github' | 'hotcrp';
export type DocumentWidth = 'narrow' | 'standard' | 'wide' | 'full';
const DOC_STYLES: readonly DocumentStyle[] = ['paper', 'github', 'hotcrp'];
const DOC_WIDTHS: readonly DocumentWidth[] = ['narrow', 'standard', 'wide', 'full'];

function readDocPref<T extends string>(key: string, projectId: string | undefined, allowed: readonly T[], fallback: T): T {
  const candidates = projectId ? [`${key}:${projectId}`, key] : [key];
  for (const name of candidates) {
    const value = browserStorage.getItem(name);
    if (value && (allowed as readonly string[]).includes(value)) return value as T;
  }
  return fallback;
}

function writeDocPref(key: string, projectId: string | undefined, value: string) {
  browserStorage.setItem(key, value);
  if (projectId) browserStorage.setItem(`${key}:${projectId}`, value);
}

/** Counts body words and characters (excluding YAML front matter) for
 *  rebuttal / HotCRP character-budget checking. */
function documentCounts(text: string): { words: number; chars: number } {
  const body = withoutFrontMatter(text.replace(/\r\n?/g, '\n')).trim();
  if (!body) return { words: 0, chars: 0 };
  const cjk = (body.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
  const latin = (body.replace(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, ' ').match(/\S+/g) || []).length;
  return { words: latin + cjk, chars: body.length };
}

type Box = { left: number; top: number; width: number; height: number };

export interface DocumentHistoryActions {
  canUndo: boolean;
  canRedo: boolean;
  undo: () => void | Promise<void>;
  redo: () => void | Promise<void>;
}

export interface DocumentViewHandle {
  goToNote: (note: Annotation) => void;
  revealLine: (line: number) => void;
  save: () => Promise<boolean>;
}

export interface DocumentNoteCreate {
  buildKey: string;
  lines: Lines;
  quote: string;
  comment: string;
  group?: NoteGroup;
  kind?: MarkKind;
  stamp?: string;
  quoteInTask?: boolean;
  reveal?: boolean;
}

function mergeRects(raw: Box[]): Box[] {
  const clean = raw.filter(r => r.width > 0.5 && r.height > 0.5).sort((a, b) => a.top - b.top || a.left - b.left);
  const merged: Box[] = [];
  for (const r of clean) {
    const prev = merged.at(-1);
    if (prev && Math.abs(prev.top - r.top) < 4 && Math.abs(prev.height - r.height) < 6 && r.left <= prev.left + prev.width + 6) {
      const right = Math.max(prev.left + prev.width, r.left + r.width);
      const bottom = Math.max(prev.top + prev.height, r.top + r.height);
      prev.left = Math.min(prev.left, r.left);
      prev.top = Math.min(prev.top, r.top);
      prev.width = right - prev.left;
      prev.height = bottom - prev.top;
    } else {
      merged.push({ ...r });
    }
  }
  return merged;
}

const unit = (v: number) => Math.max(0, Math.min(1, v));
const percent = (r: Rect): CSSProperties => ({ left: `${r[0] * 100}%`, top: `${r[1] * 100}%`, width: `${(r[2] - r[0]) * 100}%`, height: `${(r[3] - r[1]) * 100}%` });

function toNormalized(boxes: Box[], origin: DOMRect): { rect: Rect; rects: Rect[] } | null {
  if (!boxes.length || !origin.width || !origin.height) return null;
  const rects: Rect[] = boxes.map(b => [unit(b.left / origin.width), unit(b.top / origin.height), unit((b.left + b.width) / origin.width), unit((b.top + b.height) / origin.height)]);
  const rect: Rect = [
    Math.min(...rects.map(r => r[0])),
    Math.min(...rects.map(r => r[1])),
    Math.max(...rects.map(r => r[2])),
    Math.max(...rects.map(r => r[3])),
  ];
  return { rect, rects };
}

function rectRelativeTo(rect: DOMRect, origin: DOMRect): Box {
  return { left: rect.left - origin.left, top: rect.top - origin.top, width: rect.width, height: rect.height };
}

interface PlacedNote {
  note: Annotation;
  number: number;
  rect: Rect;
  rects: Rect[];
  inFlight?: InFlightMark;
}

function placeNote(article: HTMLElement, origin: DOMRect, note: Annotation): { rect: Rect; rects: Rect[] } | null {
  const span = note.source?.lines;
  const blocks = span ? matchingLineBlocks(article, span) : [];
  const searchIn = blocks.length ? blocks : [article];
  const range = note.quote ? findQuoteRange(searchIn, note.quote) : null;
  let boxes: Box[] = [];
  if (range) boxes = mergeRects(Array.from(range.getClientRects()).map(r => rectRelativeTo(r, origin)));
  if (!boxes.length && blocks.length) boxes = mergeRects(blocks.map(block => rectRelativeTo(block.getBoundingClientRect(), origin)));
  return toNormalized(boxes, origin);
}

function isTyping(target: EventTarget | null) {
  return target instanceof HTMLElement && Boolean(target.closest('input,textarea,select,[contenteditable="true"],.cm-editor'));
}

interface SelectionDraft {
  buildKey: string;
  lines: Lines;
  quote: string;
  rect: Rect;
  rects: Rect[];
}

/** The manuscript of a Markdown document. Renders the HTML page and bridges
 *  DOM text ranges to normalized page rectangles so all marking tools, quick
 *  notes, highlights, margin tags and note popovers reuse Papilot's PdfToolRail,
 *  StampWheel, tagSpots and PdfNoteCard directly. */
export const DocumentView = forwardRef<DocumentViewHandle, {
  projectId?: string;
  load: (key: string) => Promise<{ text: string }>;
  buildKey: string;
  /** Another manuscript mode is in front; keep the document loaded but hide its toolbar. */
  parked?: boolean;
  /** Unsaved live text from the open source editor, rendered directly as the author types. */
  liveText?: string | null;
  /** True while the manuscript source editor is open; closing it clears the passage highlight. */
  sourceOpen?: boolean;
  lead: ReactNode;
  tools: ReactNode;
  onSource?: (lines: Lines) => void;
  notes?: { note: Annotation; number: number }[];
  inFlightMarks?: InFlightMark[];
  active?: string;
  group?: NoteGroup | null;
  onGroupChange?: (group: NoteGroup | null) => void;
  revealNote?: string;
  onNoteShown?: (id: string) => void;
  onSelect?: (note: Annotation) => void;
  onDeselect?: () => void;
  onCreate?: (draft: DocumentNoteCreate) => Promise<void>;
  noteActions?: PdfNoteActions;
  history?: DocumentHistoryActions;
  onOpenTask?: (id: string) => void;
}>(function DocumentView({
  projectId, load, buildKey, liveText = null, sourceOpen = false, parked = false, lead, tools, onSource,
  notes = [], inFlightMarks = [], active = '', group = null, onGroupChange,
  revealNote, onNoteShown, onSelect, onDeselect, onCreate, noteActions, history, onOpenTask,
}, ref) {
  const [text, setText] = useState<string | null>(null), [error, setError] = useState('');
  const shownText = useDeferredValue(liveText ?? text);
  const [docStyle, setDocStyle] = useState<DocumentStyle>(() => readDocPref('papilot:doc-style', projectId, DOC_STYLES, 'paper'));
  const [docWidth, setDocWidth] = useState<DocumentWidth>(() => readDocPref('papilot:doc-width', projectId, DOC_WIDTHS, 'standard'));
  const [passage, setPassage] = useState<Lines | null>(null);
  const [tool, setTool] = useState<PdfTool>('select');
  const stamps = useStamps();
  const [locked, setLocked] = useState<number | null>(null);
  const [wheel, setWheel] = useState<{ x: number; y: number; target: SelectionDraft } | null>(null);
  const [placed, setPlaced] = useState<PlacedNote[]>([]);
  const [pageSize, setPageSize] = useState({ width: 0, height: 0 });
  const [selection, setSelection] = useState<SelectionDraft | null>(null);
  const [editing, setEditing] = useState<(SelectionDraft & { actionPoint?: { x: number; y: number } }) | null>(null);
  const [newNoteDraft, setNewNoteDraft] = useState('');
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});
  const [noteBusy, setNoteBusy] = useState(false), [noteError, setNoteError] = useState('');
  const [dismissedNote, setDismissedNote] = useState<Annotation | null>(null);
  const [flashId, setFlashId] = useState('');
  const rootRef = useRef<HTMLDivElement>(null);
  const article = useRef<HTMLElement>(null), scroll = useRef<HTMLDivElement>(null), wrap = useRef<HTMLDivElement>(null);
  const noteCard = useRef<PdfNoteHandle>(null);
  const dismissedAt = useRef(0);
  const revealedRef = useRef('');
  const undoTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const parkedRef = useRef(parked); parkedRef.current = parked;
  useEffect(() => { if (parked) setSelection(null); }, [parked]);

  const railTools = useMemo<readonly PdfTool[]>(() => ['magic', 'note', 'delete', ...(onSource ? ['source' as const] : []), 'select'], [onSource]);
  const railHistory = useMemo(() => history ? {
    canUndo: history.canUndo,
    canRedo: history.canRedo,
    undo: () => void history.undo(),
    redo: () => void history.redo(),
  } : undefined, [history]);
  const noteLocked = noteBusy || Boolean(noteActions?.disabled);
  const lockedStamp = locked === null ? undefined : stamps[locked];

  useEffect(() => { if (tool === 'magic') loadStamps(); }, [tool]);
  useEffect(() => { noteActions?.onBusy(noteBusy); return () => noteActions?.onBusy(false); }, [noteBusy, noteActions]);
  useEffect(() => () => clearTimeout(undoTimer.current), []);

  const assetUrl = useMemo(() => projectId ? (src: string) => isLocalAssetPath(src) ? `/api/projects/${projectId}/manuscript/asset?path=${encodeURIComponent(src)}&v=${encodeURIComponent(buildKey)}` : null : undefined, [projectId, buildKey]);

  useEffect(() => {
    setSelection(null);
    let current = true;
    load(buildKey).then(value => { if (current) { setText(value.text); setError(''); } },
      failure => { if (current) setError(failure instanceof Error ? failure.message : String(failure)); });
    return () => { current = false; };
  }, [buildKey]);

  const prevLive = useRef(liveText);
  useEffect(() => {
    if (prevLive.current !== liveText) {
      if (prevLive.current !== null && liveText !== null) setPassage(null);
      prevLive.current = liveText;
    }
  }, [liveText]);
  useEffect(() => { if (!sourceOpen) setPassage(null); }, [sourceOpen]);

  useEffect(() => {
    const root = article.current;
    if (!root) return;
    for (const block of root.querySelectorAll('.source-passage')) block.classList.remove('source-passage');
    if (!passage) return;
    for (const block of passageLineBlocks(root, passage)) block.classList.add('source-passage');
  }, [shownText, passage?.[0], passage?.[1]]);

  const currentNotes = useMemo(() => notes.filter(({ note }) => note.key === buildKey), [notes, buildKey]);
  const currentInFlight = useMemo(() => inFlightMarks.filter(mark => mark.note.key === buildKey), [inFlightMarks, buildKey]);

  // Measure normalized highlight boxes relative to the rendered article without mutating React's DOM.
  const measureNotes = useCallback(() => {
    const root = article.current;
    if (!root || shownText === null) { setPlaced([]); return; }
    const origin = root.getBoundingClientRect();
    if (!origin.width || !origin.height) return;
    setPageSize({ width: origin.width, height: origin.height });
    const next: PlacedNote[] = [];
    for (const { note, number } of currentNotes) {
      const box = placeNote(root, origin, note);
      if (box) next.push({ note, number, ...box });
    }
    for (const mark of currentInFlight) {
      const box = placeNote(root, origin, mark.note);
      if (box) next.push({ note: mark.note, number: 0, inFlight: mark, ...box });
    }
    setPlaced(next);
  }, [shownText, currentNotes, currentInFlight, docStyle, docWidth]);

  useLayoutEffect(() => {
    measureNotes();
    const root = article.current;
    if (!root) return;
    let frame = 0;
    const schedule = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(measureNotes); };
    const observer = new ResizeObserver(schedule);
    observer.observe(root);
    root.addEventListener('load', schedule, true);
    window.addEventListener('resize', schedule);
    return () => { cancelAnimationFrame(frame); observer.disconnect(); root.removeEventListener('load', schedule, true); window.removeEventListener('resize', schedule); };
  }, [measureNotes]);

  const activePlaced = useMemo(() => placed.find(item => !item.inFlight && item.note.id === active) ?? null, [placed, active]);
  const spots = useMemo(
    () => tagSpots(placed.map(({ note, rect }) => ({ rect, name: note.stamp })), pageSize.height || undefined),
    [placed, pageSize.height],
  );

  const scrollToNote = useCallback((note: Annotation) => {
    const root = article.current, scroller = scroll.current;
    if (!root || !scroller) return;
    const target = placed.find(item => !item.inFlight && item.note.id === note.id);
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (target && pageSize.height) {
      const topInScroller = scroller.scrollTop + root.getBoundingClientRect().top - scroller.getBoundingClientRect().top + target.rect[1] * pageSize.height;
      const y = Math.max(0, topInScroller - scroller.clientHeight * 0.35);
      scroller.scrollTo({ top: y, behavior: reduced ? 'auto' : 'smooth' });
      setFlashId(note.id);
      setTimeout(() => setFlashId(current => current === note.id ? '' : current), 1200);
    } else if (note.source?.lines) {
      const [start, end] = note.source.lines;
      for (const block of root.querySelectorAll('[data-line]')) {
        const span = blockRange1Based(block);
        if (span && span[0] <= end && span[1] >= start) {
          block.scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' });
          break;
        }
      }
    }
  }, [placed, pageSize.height]);

  const revealLine = useCallback((line: number) => {
    const root = article.current, scroller = scroll.current;
    if (!root || !scroller) return;
    const target = revealLineTarget(root, line);
    if (!target) return;
    const view = scroller.getBoundingClientRect(), box = target.getBoundingClientRect();
    if (box.top >= view.top + 16 && box.bottom <= view.bottom - 16) return;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    target.scrollIntoView({ block: 'nearest', behavior: reduced ? 'auto' : 'smooth' });
  }, []);

  useImperativeHandle(ref, () => ({
    goToNote: scrollToNote,
    revealLine,
    save: async () => noteCard.current ? noteCard.current.save() : true,
  }), [scrollToNote, revealLine]);

  // Reveal a note returned from a task once the page and its note boxes are measured.
  useEffect(() => {
    if (!revealNote) { revealedRef.current = ''; return; }
    if (revealedRef.current === revealNote || shownText === null) return;
    const entry = notes.find(({ note }) => note.id === revealNote);
    if (!entry) return;
    if (entry.note.key === buildKey && !placed.some(item => !item.inFlight && item.note.id === revealNote)) return;
    revealedRef.current = revealNote;
    if (entry.note.key === buildKey) scrollToNote(entry.note);
    onNoteShown?.(revealNote);
  }, [revealNote, shownText, notes, buildKey, placed, scrollToNote, onNoteShown]);

  function clearSelection() {
    window.getSelection()?.removeAllRanges();
    setSelection(null);
  }

  const readCurrentSelection = useCallback((): SelectionDraft | null => {
    const root = article.current;
    if (!root || !onCreate || noteLocked) return null;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
    const quote = visibleRangeText(range);
    if (!quote) return null;
    const lines = selectionLines(root, range);
    if (!lines) return null;
    const origin = root.getBoundingClientRect();
    const boxes = mergeRects(Array.from(range.getClientRects()).map(r => rectRelativeTo(r, origin)));
    const normalized = toNormalized(boxes, origin);
    return normalized ? { buildKey, lines, quote, ...normalized } : null;
  }, [buildKey, onCreate, noteLocked]);

  const createMark = useCallback((target: SelectionDraft, comment: string, options: { group?: NoteGroup; kind?: MarkKind; stamp?: string } = {}) => {
    if (!onCreate || noteLocked) return;
    clearSelection();
    setError('');
    void onCreate({
      buildKey: target.buildKey,
      lines: target.lines,
      quote: target.quote,
      comment,
      group: options.group,
      kind: options.kind,
      stamp: options.stamp,
      reveal: false,
    }).catch(e => setError(e instanceof Error ? e.message : String(e)));
  }, [onCreate, noteLocked]);

  const openCard = useCallback((target: SelectionDraft, at?: { x: number; y: number }) => {
    if (!onCreate || noteLocked) return;
    const box = article.current && at && window.matchMedia('(pointer: fine)').matches ? article.current.getBoundingClientRect() : null;
    const actionPoint = box && at ? { x: (at.x - box.left) / box.width, y: (at.y - box.top) / box.height } : undefined;
    clearSelection();
    setNewNoteDraft('');
    setNoteError('');
    onDeselect?.();
    setEditing({ ...target, actionPoint });
  }, [onCreate, noteLocked, onDeselect]);

  const screenPoint = useCallback((target: SelectionDraft) => {
    const box = article.current?.getBoundingClientRect(), end = target.rects.at(-1) || target.rect;
    return box ? { x: box.left + end[2] * box.width, y: box.top + end[3] * box.height } : { x: window.innerWidth / 2, y: window.innerHeight / 2 };
  }, []);

  const mark = useCallback((target: SelectionDraft, chosenTool: PdfTool, at?: { x: number; y: number }) => {
    if (chosenTool === 'delete') { createMark(target, '', { kind: 'delete' }); return; }
    if (chosenTool === 'source') {
      clearSelection();
      const span: Lines = [target.lines[0] - 1, target.lines[1]];
      setPassage(span);
      onSource?.(span);
      return;
    }
    if (chosenTool === 'magic') {
      if (lockedStamp) createMark(target, lockedStamp.instruction, { stamp: lockedStamp.label });
      else { clearSelection(); setWheel({ ...(at || screenPoint(target)), target }); }
      return;
    }
    if (group) createMark(target, '', { group });
    else openCard(target, at);
  }, [createMark, onSource, lockedStamp, screenPoint, group, openCard]);

  const chooseTool = useCallback((next: PdfTool) => {
    setTool(next);
    setWheel(null);
    if (next !== 'magic') setLocked(null);
  }, []);

  const pickTool = useCallback((next: PdfTool) => {
    if (!railTools.includes(next)) return;
    const pending = selection && !editing ? selection : null;
    chooseTool(next);
    if (pending && (next === 'note' || next === 'delete' || next === 'magic' || next === 'source')) mark(pending, next);
  }, [railTools, selection, editing, chooseTool, mark]);

  const lockSlot = useCallback((slot: number | null) => {
    if (slot === null || !stamps[slot]) { setLocked(null); return; }
    const pending = selection && !editing ? selection : null;
    chooseTool('magic');
    setLocked(slot);
    if (pending) createMark(pending, stamps[slot].instruction, { stamp: stamps[slot].label });
  }, [stamps, selection, editing, chooseTool, createMark]);

  // Single-key tool shortcuts matching PdfView (V T Q D E, 1-9 for Magic pen, Esc to unlock/return to Select).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (parkedRef.current || event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
      if (isTyping(event.target) || editing || wheel) return;
      const activeEl = document.activeElement;
      if (activeEl && activeEl !== document.body && !rootRef.current?.contains(activeEl)) return;
      if (event.target instanceof Element && event.target.closest('dialog,[role="dialog"],[role="menu"],[role="listbox"]')) return;
      if (event.key === 'Escape') {
        if (locked !== null) { event.preventDefault(); setLocked(null); }
        else if (passage) { event.preventDefault(); setPassage(null); }
        else if (tool !== 'select') { event.preventDefault(); setTool('select'); }
        return;
      }
      if (/^[1-9]$/.test(event.key) && stamps[Number(event.key) - 1]) {
        event.preventDefault();
        const slot = Number(event.key) - 1;
        lockSlot(locked === slot ? null : slot);
        return;
      }
      const next = TOOL_KEYS[event.key.toLowerCase()];
      if (next && railTools.includes(next)) { event.preventDefault(); pickTool(next); }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [editing, wheel, locked, passage, tool, stamps, railTools, lockSlot, pickTool]);

  const coarsePointer = typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
  const pillTool = tool === 'select' || (coarsePointer && (tool === 'note' || tool === 'delete' || tool === 'magic'));

  useEffect(() => {
    let frame = 0;
    const onSelectionChange = () => {
      if (parkedRef.current || editing) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const next = readCurrentSelection();
        setSelection(pillTool ? next : null);
      });
    };
    document.addEventListener('selectionchange', onSelectionChange);
    return () => { cancelAnimationFrame(frame); document.removeEventListener('selectionchange', onSelectionChange); };
  }, [editing, pillTool, readCurrentSelection]);

  const handleArticlePointerUp = useCallback((event: React.PointerEvent) => {
    if (event.pointerType === 'touch') return;
    if (tool !== 'note' && tool !== 'delete' && tool !== 'magic') return;
    if (editing || wheel || noteLocked) return;
    const draft = readCurrentSelection();
    if (!draft) return;
    mark(draft, tool, { x: event.clientX, y: event.clientY });
  }, [tool, editing, wheel, noteLocked, readCurrentSelection, mark]);

  async function saveNewNote(comment: string, action: 'keep' | 'close' | 'quote') {
    if (!editing || !onCreate) return false;
    setNoteBusy(true); setNoteError('');
    try {
      await onCreate({
        buildKey: editing.buildKey,
        lines: editing.lines,
        quote: editing.quote,
        comment,
        reveal: action === 'keep',
        quoteInTask: action === 'quote',
      });
      setEditing(null);
      return true;
    } catch (e) {
      setNoteError(e instanceof Error ? e.message : String(e));
      return false;
    } finally { setNoteBusy(false); }
  }

  function closeNote(restoreFocus = true) {
    if (!restoreFocus) dismissedAt.current = performance.now();
    setNoteError('');
    onDeselect?.();
    if (restoreFocus) scroll.current?.focus({ preventScroll: true });
  }

  async function dismissNote(note: Annotation) {
    if (!noteActions || noteLocked) return;
    setNoteBusy(true); setNoteError('');
    try {
      await noteActions.remove(note);
      onDeselect?.();
      setDismissedNote(note);
      clearTimeout(undoTimer.current);
      undoTimer.current = setTimeout(() => setDismissedNote(null), 6000);
    } catch (e) {
      setNoteError(e instanceof Error ? e.message : String(e));
    } finally { setNoteBusy(false); }
  }

  async function restoreNote() {
    if (!dismissedNote || !noteActions || noteLocked) return;
    setNoteBusy(true); setNoteError('');
    try {
      await noteActions.restore(dismissedNote);
      setDismissedNote(null);
      clearTimeout(undoTimer.current);
    } catch (e) {
      setNoteError(e instanceof Error ? e.message : String(e));
    } finally { setNoteBusy(false); }
  }

  useEffect(() => {
    setDocStyle(readDocPref('papilot:doc-style', projectId, DOC_STYLES, 'paper'));
    setDocWidth(readDocPref('papilot:doc-width', projectId, DOC_WIDTHS, 'standard'));
  }, [projectId]);

  const pickStyle = (next: DocumentStyle) => { setDocStyle(next); writeDocPref('papilot:doc-style', projectId, next); };
  const pickWidth = (next: DocumentWidth) => { setDocWidth(next); writeDocPref('papilot:doc-width', projectId, next); };
  const counts = useMemo(() => docStyle === 'hotcrp' && shownText !== null ? documentCounts(shownText) : null, [docStyle, shownText]);

  const compact = pageSize.width > 0 && pageSize.width <= 680;
  const selectionEnd = selection ? (selection.rects.at(-1) || selection.rect) : null;

  const styleMenu = <ActionMenu label={t('Page style')} className="icon-button" actions={[
    { id: 'style-paper', label: t('Paper'), detail: t('Serif academic reading'), checked: docStyle === 'paper', select: () => pickStyle('paper') },
    { id: 'style-github', label: 'GitHub', detail: t('GitHub Flavored Markdown'), checked: docStyle === 'github', select: () => pickStyle('github') },
    { id: 'style-hotcrp', label: 'HotCRP', detail: t('Conference rebuttal style'), checked: docStyle === 'hotcrp', select: () => pickStyle('hotcrp') },
    { id: 'width-narrow', label: t('Narrow'), hint: '58ch', checked: docWidth === 'narrow', divider: true, select: () => pickWidth('narrow') },
    { id: 'width-standard', label: t('Standard'), hint: '72ch', checked: docWidth === 'standard', select: () => pickWidth('standard') },
    { id: 'width-wide', label: t('Wide'), hint: '92ch', checked: docWidth === 'wide', select: () => pickWidth('wide') },
    { id: 'width-full', label: t('Full width'), hint: '100%', checked: docWidth === 'full', select: () => pickWidth('full') },
  ]}><Icon name="heading" size={16}/></ActionMenu>;

  useEffect(() => {
    // Allow Escape to clear a passage highlight even when focus is outside rootRef (e.g. page body).
    if (!passage) return;
    const onKey = (event: KeyboardEvent) => {
      if (parkedRef.current) return;
      if (event.key === 'Escape' && !event.defaultPrevented && !isTyping(event.target)) setPassage(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [passage]);

  return <div ref={rootRef} className={`document-view tool-${tool}` + (selection ? ' has-selection-actions' : '')}>
    {parked ? <div className="pdf-toolbar-stub" aria-hidden="true"/> : <div className="pdf-toolbar manuscript-lead" role="toolbar" aria-label={t('Document controls')}>
      {lead}
      <div className="pdf-toolbar-spacer"/>
      {counts && <span className="document-counts" title={t('Conference rebuttal style')}>{t('{words} words · {chars} chars', { words: counts.words, chars: counts.chars })}</span>}
      {styleMenu}
      {tools}
    </div>}
    <div className="pdf-body">
      {onCreate && <PdfToolRail tool={tool} onTool={pickTool} tools={railTools} group={group} onGroup={onGroupChange} disabled={noteLocked} editing={Boolean(editing)} stamps={stamps} locked={locked} onLock={lockSlot} history={railHistory} sourceTool={Boolean(onSource)}/>}
      <div className="pdf-scroll-host">
        <div ref={scroll} className="document-scroll" tabIndex={0} aria-label={t('Document')}
          onPointerUp={handleArticlePointerUp}
          onClick={event => {
            if (passage && !(event.target as Element).closest('[data-line]')) setPassage(null);
          }}>
          {shownText !== null && <div ref={wrap} className="document-page-wrap" data-style={docStyle} data-width={docWidth}>
            <article ref={article} className="document-page" aria-label={t('Document')}
              onClick={event => {
                if (performance.now() - dismissedAt.current < 300) return;
                const target = event.target as Element;
                if (target.closest('a[href],.pdf-note-card,.add-note,.add-source,.note-tag,.in-flight-tag') || !window.getSelection()?.isCollapsed) return;
                if (editing || activePlaced || wheel) return;
                const clicked = target.closest('[data-line]');
                const lines = clicked ? ownBlockLines(clicked, target) : blockLines(target);
                if (!lines) { setPassage(null); return; }
                if (passage && passage[0] === lines[0] && passage[1] === lines[1]) { setPassage(null); return; }
                if (!onSource || (tool !== 'select' && tool !== 'source')) { setPassage(null); return; }
                setPassage(lines);
                onSource(lines);
              }}><DocumentPage text={shownText} assetUrl={assetUrl}/></article>

            {/* Shared .note-layer overlay: reuses Papilot's .note-mark, .note-tag, .in-flight-* & PdfNoteCard directly. */}
            <div className="note-layer document-note-overlay" aria-hidden="false">
              {placed.map(({ note, number, rects, inFlight }, index) => inFlight ? <Fragment key={`flight:${note.id}`}>
                {rects.map((rect, part) => <div key={part} className="in-flight-mark" data-note={note.id} style={percent(rect)}/>)}
                <button type="button" className="in-flight-tag" data-note={note.id} data-status={inFlight.ready ? 'reviewing' : inFlight.status} data-side={spots[index]?.left === undefined ? 'right' : 'left'} style={spots[index]}
                  aria-label={`${t('Review')} · ${inFlight.title} · ${flightStatus(inFlight)}`} onClick={event => { event.stopPropagation(); onOpenTask?.(inFlight.taskId); }}>
                  <span className="in-flight-dot" aria-hidden="true"/>
                  <span className="in-flight-label" aria-hidden="true">{inFlight.title} · {flightStatus(inFlight)}</span>
                </button>
              </Fragment> : <Fragment key={note.id}>
                {rects.map((rect, part) => <div key={part} className={'note-mark' + (active === note.id ? ' active' : '') + (flashId === note.id ? ' flashing' : '')} data-note={note.id} data-group={note.group ? canonicalGroup(note.group) : undefined} data-kind={note.kind} data-stamp={note.stamp ? true : undefined} style={{ ...percent(rect), ...groupStyle(note.group) }}/>)}
                <button type="button" className={'note-tag' + (active === note.id ? ' active' : '')} data-note={note.id} data-group={note.group ? canonicalGroup(note.group) : undefined} data-kind={note.kind} data-stamp={note.stamp ? true : undefined} style={{ ...spots[index], ...groupStyle(note.group) }} aria-label={tagLabel(note, number)} aria-expanded={noteActions ? active === note.id : undefined} title={note.group ? t('Annotation groups') : note.comment} onClick={event => { event.stopPropagation(); clearSelection(); setEditing(null); if (active === note.id) onDeselect?.(); else onSelect?.(note); }}>{number}{note.stamp && <span className="note-tag-stamp" hidden={compact}>{note.stamp}</span>}</button>
              </Fragment>)}

              {wheel && wheel.target.rects.map((rect, index) => <div key={`wheel:${index}`} className="note-mark draft" style={percent(rect)}/>)}

              {selection && selectionEnd && !editing && onCreate && pillTool && <>
                <button type="button" className="add-note" aria-label={tool === 'delete' ? t('Mark to delete') : tool === 'magic' ? t('Quick notes') : group ? t('Add to {group}', { group: groupName(group) }) : t('Add note')} style={{ left: `${selectionEnd[2] * 100}%`, top: `${selectionEnd[3] * 100}%` }} onPointerDown={e => e.preventDefault()} onMouseDown={e => e.preventDefault()} onClick={event => { event.stopPropagation(); const at = event.detail ? { x: event.clientX, y: event.clientY } : undefined; mark(selection, tool === 'delete' || tool === 'magic' ? tool : 'note', at); }}>
                  <Icon name={tool === 'delete' ? 'toolDelete' : tool === 'magic' ? 'toolMagic' : 'pencil'} size={14}/>{tool !== 'delete' && tool !== 'magic' && <GroupAction group={group}/>}
                </button>
                {onSource && tool === 'select' && <button type="button" className="add-source" aria-label={t('Edit source')} title={t('Edit source')} style={{ left: `${selectionEnd[2] * 100}%`, top: `${selectionEnd[3] * 100}%` }} onPointerDown={e => e.preventDefault()} onMouseDown={e => e.preventDefault()} onClick={event => { event.stopPropagation(); mark(selection, 'source'); }}>
                  <Icon name="toolSource" size={15}/>
                </button>}
              </>}

              {/* Reuse PdfNoteCard directly for both viewing/editing saved notes and composing new notes. */}
              {activePlaced && noteActions && !editing && !wheel && <PdfNoteCard controller={noteCard} key={activePlaced.note.id} note={{ ...activePlaced.note, rect: activePlaced.rect }} number={activePlaced.number} index={0} total={1} selected={noteActions.has(activePlaced.note.id)} busy={noteLocked} error={noteError}
                draft={noteDrafts[activePlaced.note.id] ?? null} onDraftChange={draft => setNoteDrafts(current => {
                  const next = { ...current };
                  if (draft === null) delete next[activePlaced.note.id]; else next[activePlaced.note.id] = draft;
                  return next;
                })}
                onGroupChange={noteActions.regroup && !isTaskReviewNote(activePlaced.note) ? async nextGroup => {
                  setNoteBusy(true); setNoteError('');
                  try { await noteActions.regroup!(activePlaced.note, nextGroup); }
                  catch (e) { setNoteError(e instanceof Error ? e.message : String(e)); }
                  finally { setNoteBusy(false); }
                } : undefined}
                onToggle={() => noteActions.toggle(activePlaced.note)} onDismiss={() => void dismissNote(activePlaced.note)} onClose={closeNote}
                onEditing={noteActions.onEditing} onSave={async (comment, action) => {
                  setNoteBusy(true); setNoteError('');
                  try {
                    await noteActions.edit(activePlaced.note, comment);
                    if (action === 'quote') noteActions.toggle(activePlaced.note);
                    return true;
                  } catch (e) { setNoteError(e instanceof Error ? e.message : String(e)); return false; }
                  finally { setNoteBusy(false); }
                }}/>}

              {editing && <>
                {editing.rects.map((rect, index) => <div key={`draft:${index}`} className="note-mark draft" style={percent(rect)}/>)}
                <PdfNoteCard controller={noteCard} actionPoint={editing.actionPoint} note={{ rect: editing.rect, comment: '' }} number={notes.length + 1} index={0} total={1} selected={false} busy={noteLocked} error={noteError}
                  draft={newNoteDraft} onDraftChange={value => setNewNoteDraft(value ?? '')} onDismiss={() => { setEditing(null); scroll.current?.focus({ preventScroll: true }); }} onClose={restore => { if (!restore) dismissedAt.current = performance.now(); setEditing(null); if (restore) scroll.current?.focus({ preventScroll: true }); }}
                  onEditing={noteActions?.onEditing} onSave={saveNewNote}/>
              </>}
            </div>
          </div>}
        </div>
        {lockedStamp && <div className="stamp-lock" role="status"><Icon name="toolMagic" size={14}/><span>{t('Magic pen: {name}', { name: lockedStamp.label })}</span><button type="button" onClick={() => setLocked(null)} title={t('Unlock (Esc)')} aria-label={t('Unlock quick note')}><Icon name="close" size={12}/></button></div>}
        {error && <div className="pdf-suggestion-undo" role="alert">{error}<button type="button" onClick={() => setError('')}>{t('Close')}</button></div>}
        {dismissedNote && <div className="pdf-suggestion-undo" role="status">{t('Note deleted.')}<button type="button" disabled={noteLocked} onClick={() => void restoreNote()}>{t('Undo')}</button>{noteError && <p role="alert">{noteError}</p>}</div>}
      </div>
    </div>
    {wheel && onCreate && !noteLocked && <StampWheel host={rootRef.current?.closest('dialog[open]')} x={wheel.x} y={wheel.y} stamps={stamps} onPick={stamp => { const target = wheel.target; setWheel(null); scroll.current?.focus({ preventScroll: true }); createMark(target, stamp.instruction, { stamp: stamp.label }); }} onClose={() => { setWheel(null); scroll.current?.focus({ preventScroll: true }); }} onFree={() => { const target = wheel.target; setWheel(null); openCard(target); }}/>}
  </div>;
});
