import { useEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { BuildProblem, ManuscriptBuild, ManuscriptProblems, SourceCompletionContext, SourceFile, SourcePlace, SourceSave, TaskSourceSave } from '../shared.ts';
import type { PdfHandle, PdfPassage, Rect, Target } from './pdf-view.tsx';
import type { CurrentChange, ReviewChanges } from '../../engine/src/web/review-events.ts';
import type { SourceCodeEditor } from './source-codemirror.ts';
import { Icon } from './icons.tsx';
import { locale, t, tn } from './i18n.ts';
import { browserStorage } from './storage.ts';
import { isPlayground } from './playground-mode.ts';
import { findPicked, lineSpan } from './source-match.ts';
import { personName, usePresence } from './overleaf-presence.ts';
import { openPopout, type Popout } from './popout-window.ts';
import { completionModeFor } from '../latex-completions.ts';
import './source-panel.css';

// Editing the manuscript's LaTeX by hand. A click on the PDF, or a change
// picked in the Changes view, opens its file in a tab beside New task, at
// its lines, which are highlighted as the PDF highlights the passage, both
// until the author starts typing. The editor marks what changed since the
// last commit. A save writes the file and compiles the manuscript; the PDF
// and the editor then flash the saved lines, or the tab shows the errors in
// them and the last PDF stays.
// The same editor edits a task's files beside its review, opened from a
// change: it marks what the task changed, shows the round's changes in the
// text as the review's cards, with their actions, and a save is reviewed in a
// new round.

type Api = <T>(route: string, body?: unknown, signal?: AbortSignal, wait?: number) => Promise<T>;
type Lines = [number, number];
// A textarea or editor always gives \n; the server writes the file's own line endings.
const plain = (text: string) => text.replace(/\r\n/g, '\n');
const normalize = (file: SourceFile): SourceFile => ({ ...file, text: plain(file.text), base: file.base === null ? null : plain(file.base) });
const uuid = () => crypto.randomUUID?.() || Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const DRAFTS = 10, DRAFT_SIZE = 1_000_000, MEMORY_DRAFTS = 4;

// Unsaved drafts survive closing the tab and reloading the page, for the same
// version of the same file. Very large files keep theirs in memory for this
// tab session so switching pages (Library, Git) does not discard them.
const draftPrefix = (project: string) => `papilot:source-draft:${project}:`;
const draftKey = (project: string, file: string) => draftPrefix(project) + file;
const memoryDrafts = new Map<string, { revision: string; text: string }>();
function clearDraft(project: string, file: string) {
  const key = draftKey(project, file);
  browserStorage.removeItem(key);
  memoryDrafts.delete(key);
}
function hasNewerDraft(key: string, revision: string, at: number) {
  try {
    const draft = JSON.parse(browserStorage.getItem(key) || 'null');
    return Boolean(draft && draft.revision === revision && typeof draft.at === 'number' && draft.at > at);
  } catch { return false; }
}
function keepDraft(project: string, file: SourceFile, text: string, at = Date.now()) {
  const key = draftKey(project, file.file);
  if (hasNewerDraft(key, file.revision, at)) return;
  if (text === file.text) { clearDraft(project, file.file); return; }
  if (text.length > DRAFT_SIZE) {
    browserStorage.removeItem(key);
    memoryDrafts.delete(key);
    memoryDrafts.set(key, { revision: file.revision, text });
    while (memoryDrafts.size > MEMORY_DRAFTS) {
      const oldest = memoryDrafts.keys().next().value;
      if (oldest !== undefined) memoryDrafts.delete(oldest);
    }
    return;
  }
  memoryDrafts.delete(key);
  browserStorage.setItem(key, JSON.stringify({ revision: file.revision, text, at }));
  const kept = browserStorage.keys().filter(name => name.startsWith(draftPrefix(project))).map(name => {
    try { return { name, at: Number(JSON.parse(browserStorage.getItem(name) || '{}').at) || 0 }; } catch { return { name, at: 0 }; }
  }).sort((a, b) => b.at - a.at);
  for (const old of kept.slice(DRAFTS)) browserStorage.removeItem(old.name);
}
function readDraft(project: string, file: SourceFile): string | null {
  const key = draftKey(project, file.file);
  const memory = memoryDrafts.get(key);
  if (memory) {
    if (memory.revision === file.revision) return memory.text;
    memoryDrafts.delete(key);
  }
  try {
    const draft = JSON.parse(browserStorage.getItem(key) || 'null');
    return draft && draft.revision === file.revision && typeof draft.text === 'string' ? draft.text : null;
  } catch { return null; }
}

interface Edit {
  // Where on the PDF the passage is, when it was picked there, and what of
  // it is highlighted: nothing once the author edits.
  anchor: { page: number; rect: Rect; marks: Rect[] } | null;
  state: 'loading' | 'ready' | 'missing' | 'failed';
  file?: SourceFile;
  error?: string;
  saving?: boolean;
  // The build of the last save, of `file`, recognized by the working tree it
  // compiles; `before` is the tree of the build shown when the save began,
  // and `since` when the file was written, by the server's clock.
  compile?: { file: string; tree: string; before?: string; beforeFailure?: string; since: number; lines: Lines; state: 'building' | 'checking' | 'ready' | 'failed'; problems?: BuildProblem[]; others?: number };
}
// What the editor shows next, once it holds the file: lines to scroll to and
// mark, and lines to flash.
// Lines to flash can still be on their way: they flash once known, unless
// they turn out to be none.
interface Reveal { lines: Lines; mark: boolean; caret: boolean; marks?: Lines[]; word?: [number, number]; flash?: Lines[] | Promise<Lines[] | null> }

export function useSourceEdit({ api, projectId, taskId, version, build, head, pdf, liveFile, liveAll, onProblems, onLine, onTaskSaved, onDockBack, review }: {
  api: Api; projectId: string;
  /** Edits this task's files, in its worktree, rather than the paper's. */
  taskId?: string;
  /** Changes when the files may have changed elsewhere, such as a task's round. */
  version?: unknown;
  build?: ManuscriptBuild; head?: string | null; pdf?: RefObject<PdfHandle | null>;
  /** When editing this file (e.g., a Markdown document), expose its live text
   *  as the author types so the rendered page updates without waiting for save. */
  liveFile?: string;
  /** Expose live drafts for any edited file in the project (used for Typst live preview). */
  liveAll?: boolean;
  onProblems?: () => void;
  /** The author moved to a line (0-based) of the file, in the editor. */
  onLine?: (file: string, line: number) => void;
  /** A task's file was saved: the review after the save, and the line (0-based) the author is at. */
  onTaskSaved?: (state: unknown, file: string, line: number) => void;
  /** The author moved a popped-out editor back to the main window. */
  onDockBack?: () => void;
  /** A task's review: its changes, shown in their files as its cards, and acting on a card's changes. */
  review?: { changes: ReviewChanges | null; decide: (changes: string[], action: string) => void };
}) {
  // Drafts are kept per paper, and per task. A task's changes show in the
  // text, so its passages are not highlighted as well.
  const scope = taskId ? `task:${taskId}` : projectId, marking = !taskId;
  const reviewing = useRef(review); reviewing.current = review;
  // Coauthors on Overleaf, in a paper synced with it.
  const cursors = usePresence(taskId ? undefined : projectId), present = useRef(cursors); present.current = cursors;
  const authorsShown = useRef<SourceFile | null>(null);
  const read = async (file: string, round?: number) => normalize(await api<SourceFile>(taskId ? `/tasks/${taskId}/source?file=${encodeURIComponent(file)}${round !== undefined ? `&round=${round}` : ''}` : `/projects/${projectId}/manuscript/source?file=${encodeURIComponent(file)}`));
  const requestedRound = useRef<number | undefined>(undefined);
  const [edit, setEdit] = useState<Edit | null>(null);
  const latest = useRef(edit); latest.current = edit;
  // The task or paper the panel shows now; a save answered after a switch
  // must not reach the newly shown task's review.
  const currentScope = useRef(scope); currentScope.current = scope;
  const [dirty, setDirty] = useState(false);
  const [draft, setDraft] = useState<{ file: string; text: string; dirty: boolean } | null>(null);
  const liveRef = useRef(liveFile); liveRef.current = liveFile;
  const liveAllRef = useRef(Boolean(liveAll)); liveAllRef.current = Boolean(liveAll);
  const syncDraft = (file?: string, text?: string, isDirty = false) => {
    const target = liveRef.current;
    const match = liveAllRef.current ? Boolean(file) : Boolean(target && file === target);
    if (!match || !file || text === undefined) {
      setDraft(current => current === null ? current : null);
      return;
    }
    setDraft(current => current && current.file === file && current.text === text && current.dirty === isDirty ? current : { file, text, dirty: isDirty });
  };
  useEffect(() => {
    if (!liveFile && !liveAll) { setDraft(null); return; }
    const file = latest.current?.file;
    if (editor.current && file && (liveAll || file.file === liveFile)) syncDraft(file.file, editor.current.text, editor.current.text !== file.text);
    else setDraft(current => current && (liveAll || current.file === liveFile) ? current : null);
  }, [liveFile, liveAll]);
  const editor = useRef<SourceCodeEditor | null>(null), host = useRef<HTMLDivElement | null>(null);
  const completions = useRef<SourceCompletionContext | null>(null);
  const completionRequest = useRef(0);
  const refreshCompletions = (fromSave = false) => {
    if (!projectId || isPlayground) return;
    const owner = ++completionRequest.current, ownerScope = scope;
    if (fromSave) editor.current?.beginCompletionRefresh();
    const params = new URLSearchParams();
    if (taskId) params.set('taskId', taskId);
    if (build?.document) params.set('document', build.document);
    const queryString = params.toString();
    const route = `/projects/${encodeURIComponent(projectId)}/manuscript/completions${queryString ? `?${queryString}` : ''}`;
    void api<SourceCompletionContext>(route).then(data => {
      if (completionRequest.current !== owner || currentScope.current !== ownerScope) return;
      completions.current = data;
      editor.current?.setCompletions(data);
    }, () => {
      if (completionRequest.current === owner && currentScope.current === ownerScope) {
        editor.current?.discardCompletionRefresh();
      }
    });
  };
  // The file version the editor holds, the scope it belongs to, and what to show once it does.
  const shown = useRef<SourceFile | null>(null), shownScope = useRef(scope), pending = useRef<Reveal | null>(null);
  const request = useRef(0), saving = useRef(false), shownBuild = useRef(build); shownBuild.current = build;
  // Set while a kept draft is put back into the editor.
  const restoring = useRef(false);
  // Whether this editor holds local edits for the shown file not yet flushed to
  // storage, and when the latest local edit happened so untouched or stale tabs
  // never clear or overwrite another tab's draft.
  const draftPending = useRef(false), draftEditedAt = useRef(0);
  // Counts the author's edits, so that an answer about the text as it was
  // can tell it came too late.
  const edits = useRef(0);
  // Asks for a sync when the file stays the same but there is something to show.
  const [tick, setTick] = useState(0), followed = useRef('');
  const show = (reveal: Reveal) => { pending.current = reveal; setTick(value => value + 1); };
  const update = (change: (edit: Edit) => Edit) => setEdit(current => {
    const next = current ? change(current) : current;
    latest.current = next;
    return next;
  });
  // An answer applies to the file that asked, not to one opened meanwhile.
  const settler = () => {
    const owner = request.current;
    return (change: (edit: Edit) => Edit) => { if (request.current === owner) update(change); };
  };
  const removedFile = useRef<{ file: string; scope: string } | null>(null);
  const refreshToken = useRef(0);
  const liveVersion = useRef('');
  liveVersion.current = `${build?.workingTree ?? ''}:${build?.tree ?? ''}:${head ?? ''}:${version ?? ''}`;
  useEffect(() => {
    setEdit(null); setDirty(false); setDraft(null); followed.current = ''; request.current++;
    refreshToken.current++;
    removedFile.current = null;
    completions.current = null; completionRequest.current++;
    editor.current?.setCompletions(null);
    return () => { actions.current.flushDraft(); };
  }, [scope]);
  const openFile = edit?.file?.file;
  const needsCompletions = Boolean(openFile) && completionModeFor(openFile) !== 'none';
  useEffect(() => {
    if (!needsCompletions) return;
    refreshCompletions();
  }, [needsCompletions, scope, build?.workingTree, build?.document, head, version]);
  // Flush any pending unsaved draft before page hide or reload, even within the
  // typing debounce window.
  useEffect(() => {
    const flush = () => actions.current.flushDraft();
    const hidden = () => { if (document.visibilityState === 'hidden') flush(); };
    window.addEventListener('pagehide', flush);
    window.addEventListener('papilot:playground-reset', flush);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('papilot:playground-reset', flush);
      document.removeEventListener('visibilitychange', hidden);
    };
  }, []);
  // The editor's code loads while the manuscript is idle, so the first
  // source opens without waiting for it.
  useEffect(() => {
    const idle = window.requestIdleCallback ?? ((work: () => void) => setTimeout(work, 1500));
    idle(() => void import('./source-codemirror.ts').catch(() => undefined));
  }, []);

  // The editor is created with its tab, and asks for whatever is current
  // through these, which change on every render.
  const actions = useRef<{ save: () => void; escape: () => boolean; typed: () => void; settleTyping: () => void; flushDraft: () => void; line: (line: number) => void; sync: () => void }>({ save: () => {}, escape: () => false, typed: () => {}, settleTyping: () => {}, flushDraft: () => {}, line: () => {}, sync: () => {} });
  // One callback for the tab's whole life: a new one on each render would
  // make React detach and attach the editor every time.
  const mount = useRef((element: HTMLDivElement | null) => {
    if (host.current === element) return;
    host.current = element;
    // Moving between this page and a pop-out window keeps the editor: the
    // old place lets go before the new one takes it, in the same commit.
    // Flush any pending typing frame and draft before the host unmounts or closes.
    if (!element) {
      actions.current.flushDraft();
      queueMicrotask(() => { if (!host.current) { editor.current?.destroy(); editor.current = null; shown.current = null; draftPending.current = false; } });
      return;
    }
    if (editor.current) { actions.current.settleTyping(); editor.current.attach(element); return; }
    void import('./source-codemirror.ts').then(({ SourceCodeEditor }) => {
      if (host.current !== element || editor.current) return;
      editor.current = new SourceCodeEditor({
        parent: element, label: t('Edit source'),
        onChange: () => actions.current.typed(), onSave: () => actions.current.save(), onEscape: () => actions.current.escape(),
        onCursor: line => actions.current.line(line), onChangeBar: line => actions.current.line(line),
        onDecide: (changes, action) => reviewing.current?.decide(changes, action),
      });
      editor.current.setCompletions(completions.current);
      actions.current.sync();
    });
  }).current;

  // Bring the editor to the current file version and show what is pending.
  function sync() {
    const view = editor.current, current = latest.current, file = current?.file;
    if (!view || !file) return;
    const held = shown.current;
    const bufferChanged = !held || held.file !== file.file || shownScope.current !== scope
      || Boolean(held.readOnly) !== Boolean(file.readOnly)
      || (Boolean(held.readOnly) && held.round !== file.round);
    const loaded = bufferChanged || (held.revision !== file.revision && view.text !== file.text);
    if (loaded) {
      // Cancel any pending rAF or debounce timer from the previous file so it cannot settle onto the new one.
      typing.current.window?.cancelAnimationFrame(typing.current.frame);
      clearTimeout(typing.current.wait);
      typing.current.pending = undefined;
      clearTimeout(typing.current.timer);
      typing.current.timer = undefined;
      // Switching file, scope, or live↔historical view keeps any unsaved edit of the replaced live buffer.
      if (held && !held.readOnly && bufferChanged && draftPending.current) {
        keepDraft(shownScope.current, held, view.text, draftEditedAt.current);
        draftPending.current = false;
      }
      // A kept draft comes back as one edit over the file on disk, which ⌘Z undoes.
      const draft = file.readOnly || !bufferChanged ? null : readDraft(scope, file);
      view.load(file.text, file.base, file.file);
      if (draft !== null && draft !== file.text) {
        restoring.current = true;
        try { view.replace(draft); } finally { restoring.current = false; }
      }
      draftPending.current = false;
    } else if (held.base !== file.base) view.setBase(file.base);
    shown.current = file;
    shownScope.current = scope;
    view.setReadOnly(Boolean(current?.saving || file.readOnly));
    setDirty(!file.readOnly && view.text !== file.text);
    syncDraft(file.file, view.text, view.text !== file.text);
    const reveal = pending.current;
    if (reveal) {
      pending.current = null;
      // A file just shown opens at the place; one already open glides there.
      view.reveal(reveal.lines, { mark: reveal.mark, caret: reveal.caret, marks: reveal.marks, word: reveal.word, smooth: !loaded });
      if (reveal.caret) view.focus();
      // A glide to the place ends before the lines flash.
      const flash = reveal.flash, owner = request.current;
      if (flash) setTimeout(() => void Promise.resolve(flash).then(lines => { if (lines && request.current === owner) editor.current?.flash(lines); }), loaded ? 0 : 260);
    }
    showReview();
    showPeople(loaded);
  }

  // Who wrote what on Overleaf, once per version of the file shown, and
  // where coauthors' cursors are in it.
  function showPeople(loaded = false) {
    const view = editor.current, file = latest.current?.file;
    if (!view || !file) return;
    if (loaded || authorsShown.current !== file) {
      authorsShown.current = file;
      const when = (at: number) => new Date(at).toLocaleString(locale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
      view.showAuthors((file.authors ?? []).map(span => ({ from: span.from, to: span.to, id: span.id, label: `${personName(span)} · ${when(span.at)}` })), file.text);
    }
    view.showCursors(present.current.filter(cursor => cursor.file === file.file && !cursor.you).map(cursor => ({ client: cursor.client, id: cursor.id, name: personName(cursor), line: cursor.line, column: cursor.column })));
  }
  useEffect(() => showPeople(), [cursors]);

  // The review's changes in the open file, placed by where the round has
  // them, when it shows this very file.
  function showReview() {
    const view = editor.current, file = latest.current?.file, changes = reviewing.current?.changes;
    if (!view || !file) return;
    const before = file.before;
    if (!file.reviewed || before == null || !changes || changes.round !== file.round) { view.showReview(null); return; }
    // Rejected changes whose text came back are gone from the file; the
    // changes after them moved by the difference.
    // Changes accepted in a note option's wording hold that wording instead.
    const reverted = new Set(file.reverted ?? []), worded = file.worded ?? {}, mine = changes.changes.filter(change => change.file === file.file);
    const parts = (change: ReviewChanges['changes'][number]) => change.ops.filter(op => op[0] !== 'equal');
    const shifts = [
      ...mine.filter(change => reverted.has(change.id)).flatMap(change => parts(change).map(([, from, to, at, end]) => ({ id: change.id, end, by: (to - from) - (end - at) }))),
      ...mine.filter(change => Object.hasOwn(worded, change.id)).flatMap(change => parts(change).map(([, , , at, end]) => ({ id: change.id, end, by: worded[change.id].length - (end - at) }))),
    ];
    // A change's own new length moves what follows it, not the change itself.
    const place = (at: number, own: string) => at + shifts.reduce((sum, shift) => shift.id !== own && shift.end <= at ? sum + shift.by : sum, 0);
    view.showReview({ key: `${file.file}:${file.revision}:${changes.round}`, text: file.text, before, labels: changes.labels, cards: changes.stops,
      parts: new Map(mine.filter(change => !reverted.has(change.id)).map(change => [change.id, parts(change).map(([, from, to, at, end]) =>
        ({ from, to, at: place(at, change.id), end: Object.hasOwn(worded, change.id) ? place(at, change.id) + worded[change.id].length : place(end, change.id) }))])),
      decisions: new Map(mine.map(change => [change.id, change.decision])) });
  }
  useEffect(showReview, [review?.changes]);
  actions.current.sync = sync;
  useEffect(sync, [edit?.file, edit?.saving, tick]);

  // A click or selection on the PDF named a passage.
  // `shownKey` names the PDF the click was on, which may still be on screen
  // while a newer one loads.
  async function open(target: Target, shownKey?: string) {
    const key = shownKey ?? build?.key;
    if (!key) return;
    const id = ++request.current;
    const anchor = { page: target.page, rect: target.rect, marks: target.point ? [] : target.rects.length ? target.rects : [target.rect] };
    setEdit(current => ({ ...(current?.file ? current : {}), anchor, state: current?.file ? 'ready' : 'loading', error: undefined, compile: current?.compile }));
    try {
      const { source } = await api<{ source: SourceFile | null }>(`/projects/${projectId}/manuscript/source/locate`, { key, page: target.page, rect: target.rect, rects: target.rects, quote: target.quote, ...(isPlayground && { word: target.word }) }, undefined, 30000);
      if (id !== request.current) return;
      if (!source) { update(current => ({ ...current, state: current.file ? 'ready' : 'missing', error: current.file ? t('No source was found here. Click a line of text instead.') : undefined })); return; }
      const file = normalize(source);
      // The caret and highlight go to what the click hit, and the words
      // picked on the page stand out within it.
      const pick = { quote: target.quote, word: target.word };
      const word = file.drifted ? null : findPicked(file.text, lineSpan(file.text, file.focus), pick) ?? findPicked(file.text, lineSpan(file.text, file.passage), pick);
      update(current => ({ ...current, anchor, state: 'ready', file: replaces(current.file, file) }));
      // A click names a point; the page then marks the whole passage, and
      // the whole passage flashes in the editor. Finding it on the page asks
      // the server again, so the editor opens at the click without waiting.
      // Lines typed meanwhile make it stale: then nothing marks or flashes.
      const placed = target.point && !file.drifted ? placePassage(id, key, target.page, file, anchor) : null;
      show({ lines: file.focus, mark: true, caret: true, word: word ?? undefined, flash: placed ? placed.then(found => found === 'stale' ? null : [found ? file.passage : file.focus]) : [file.focus] });
    } catch (error) {
      if (id !== request.current) return;
      update(current => ({ ...current, state: current.file ? 'ready' : 'failed', error: message(error) }));
      // The PDF may have been replaced meanwhile; fetch the one shown now.
      window.dispatchEvent(new Event('papilot:manuscript'));
    }
  }
  // Marks the passage of a click on its page, when it printed there; whether
  // it did, or 'stale' when the author edited, the file changed on disk, or
  // another place replaced the click's.
  async function placePassage(id: number, key: string, page: number, file: SourceFile, clicked: Edit['anchor']) {
    const typed = edits.current;
    const { place } = await api<{ place: SourcePlace | null }>(`/projects/${projectId}/manuscript/source/place?key=${encodeURIComponent(key)}&file=${encodeURIComponent(file.file)}&start=${file.passage[0]}&end=${file.passage[1]}&near=${page}`).catch(() => ({ place: null }));
    const shown = latest.current?.file;
    if (id !== request.current || edits.current !== typed || latest.current?.anchor !== clicked || shown?.file !== file.file || shown.revision !== file.revision) return 'stale';
    if (!place || place.page !== page) return false;
    update(current => ({ ...current, anchor: { page: place.page, rect: place.rect, marks: [place.rect] } }));
    return true;
  }
  // Another file, or the same one at another version/mode, replaces what is open
  // only when it is not the version already there.
  const replaces = (current: SourceFile | undefined, next: SourceFile) =>
    current && current.file === next.file && current.revision === next.revision && Boolean(current.readOnly) === Boolean(next.readOnly) && current.round === next.round
      ? current
      : next;

  // A change picked or followed in the Changes view.
  async function follow(change: CurrentChange, showTab: () => void) {
    if (change.from === 'source' || !change.units.length) return;
    const unit = change.units[0], lines: Lines = [Math.min(...unit.lines.map(range => range[0])), Math.max(...unit.lines.map(range => Math.max(range[1], range[0] + 1)))];
    const round = change.historical ? change.round : undefined;
    const sameRound = round === undefined ? requestedRound.current === undefined : requestedRound.current === round;
    const followKey = `${round ?? 'live'}:${change.stop}:${unit.id}`;
    const current = latest.current, again = followed.current === followKey;
    followed.current = followKey;
    if (change.from === 'scroll' || change.from === 'advance') {
      // An open editor follows reading and post-decision auto-advance without
      // stealing keyboard focus from the review, and keeps unsaved edits to
      // another file or live buffer.
      const view = editor.current;
      if (again || !current?.file || !view || view.view.hasFocus || ((current.file.file !== unit.file || !sameRound) && dirty)) return;
      if (current.file.file === unit.file && sameRound) { view.reveal(lines, { mark: marking, caret: false, marks: unit.lines }); return; }
    } else showTab();
    await openAt(unit.file, { lines, mark: marking, caret: change.from === 'pick', marks: unit.lines, flash: change.from === 'pick' ? unit.lines : undefined }, round);
  }

  // Opens a file, or moves within the one open, and shows `reveal` there.
  async function openAt(name: string, reveal: Reveal, round?: number) {
    const sameRound = round === undefined ? requestedRound.current === undefined : requestedRound.current === round;
    if (latest.current?.file?.file === name && sameRound) {
      update(value => ({ ...value, anchor: null, state: 'ready' }));
      show(reveal);
      return;
    }
    const id = ++request.current, ownerScope = scope;
    refreshToken.current++;
    removedFile.current = null;
    // Persist any pending live draft before switching file or live↔historical mode.
    flushDraft();
    requestedRound.current = round;
    setEdit(value => ({ anchor: null, state: 'loading', compile: value?.compile }));
    for (;;) {
      const startedVersion = liveVersion.current;
      try {
        const file = await read(name, round);
        if (id !== request.current || currentScope.current !== ownerScope) return;
        if (round === undefined && liveVersion.current !== startedVersion) continue;
        pending.current = reveal;
        update(value => ({ ...value, state: 'ready', file }));
        return;
      } catch (error) {
        if (id !== request.current || currentScope.current !== ownerScope) return;
        if (round === undefined && liveVersion.current !== startedVersion) continue;
        shown.current = null;
        if (round === undefined && isMissingFileError(error)) removedFile.current = { file: name, scope: ownerScope };
        update(value => ({ ...value, state: 'failed', error: message(error) }));
        return;
      }
    }
  }

  function close() {
    // The draft is kept, or dropped, now: the editor goes with the tab.
    flushDraft();
    requestedRound.current = undefined;
    removedFile.current = null;
    refreshToken.current++;
    request.current++; setEdit(null); setDirty(false); setDraft(null);
    pdf?.current?.focus();
  }

  // Each keystroke: whether there are unsaved changes, and the draft, a
  // moment later.
  // The frame comes from the editor's own window: a pop-out keeps typing while
  // this one is hidden, when this one paints nothing.
  const typing = useRef<{ frame: number; window?: Window; wait?: ReturnType<typeof setTimeout>; timer?: ReturnType<typeof setTimeout>; pending?: () => void }>({ frame: 0 });
  // A window closing before its next frame still records what was typed there.
  const settleTyping = () => {
    const pending = typing.current.pending;
    if (!pending) return;
    typing.current.window?.cancelAnimationFrame(typing.current.frame); clearTimeout(typing.current.wait);
    pending();
  };
  const flushDraft = () => {
    settleTyping();
    clearTimeout(typing.current.timer);
    typing.current.timer = undefined;
    const view = editor.current, file = shown.current;
    if (view && file && !file.readOnly && draftPending.current) {
      keepDraft(shownScope.current, file, view.text, draftEditedAt.current);
      draftPending.current = false;
    }
  };
  actions.current.settleTyping = settleTyping;
  actions.current.flushDraft = flushDraft;
  actions.current.typed = () => {
    // A draft coming back is not the author typing; sync() already updates dirty state.
    if (restoring.current) return;
    edits.current++;
    draftPending.current = true;
    draftEditedAt.current = Date.now();
    // The passage stops standing out on the PDF, as it does in the editor.
    if (latest.current?.anchor?.marks.length) update(value => value.anchor ? { ...value, anchor: { ...value.anchor, marks: [] } } : value);
    typing.current.window?.cancelAnimationFrame(typing.current.frame); clearTimeout(typing.current.wait);
    clearTimeout(typing.current.timer);
    typing.current.timer = undefined;
    // The next frame of a window that paints: the editor's own, this one while
    // that is minimized or hidden, or a moment later when neither paints.
    const own = editor.current?.view.dom.ownerDocument.defaultView ?? window;
    const frames = typing.current.window = !own.document.hidden ? own : !document.hidden ? window : undefined;
    const settle = () => {
      typing.current.pending = undefined;
      const view = editor.current, file = shown.current;
      if (!view || !file) return;
      const text = view.text, targetScope = shownScope.current, editedAt = draftEditedAt.current, editVersion = edits.current;
      setDirty(text !== file.text);
      syncDraft(file.file, text, text !== file.text);
      if (latest.current?.error) update(value => ({ ...value, error: undefined }));
      clearTimeout(typing.current.timer);
      typing.current.timer = setTimeout(() => {
        typing.current.timer = undefined;
        if (shown.current?.file === file.file && shownScope.current === targetScope && draftPending.current && edits.current === editVersion) {
          keepDraft(targetScope, file, text, editedAt);
          draftPending.current = false;
        }
      }, 400);
    };
    typing.current.pending = settle;
    if (frames) typing.current.frame = frames.requestAnimationFrame(settle);
    else typing.current.wait = setTimeout(settle, 16);
  };
  // Read from the editor itself: the dirty state renders a frame later.
  const unsaved = () => Boolean(editor.current && latest.current?.file && editor.current.text !== latest.current.file.text);
  actions.current.escape = () => {
    // Escape does not close a window of its own.
    if (unsaved() || latest.current?.saving || popout) return false;
    close(); return true;
  };
  const lineTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  actions.current.line = line => {
    const file = latest.current?.file?.file;
    clearTimeout(lineTimer.current);
    if (file && onLine) lineTimer.current = setTimeout(() => onLine(file, line), 120);
  };

  // Saving the same text over the same version of the same task's or paper's
  // file again reuses the request's identity, so a save whose answer was lost
  // is recognized, not refused. Another task's identical file gets its own.
  const lastSave = useRef<{ scope: string; file: string; revision: string; text: string; id: string } | null>(null);
  async function save(text = editor.current?.text) {
    const current = latest.current;
    if (!current?.file || current.file.readOnly || saving.current || text === undefined || text === current.file.text) return;
    const { file } = current, before = shownBuild.current?.tree, beforeFailure = shownBuild.current?.failureId, owner = request.current, again = lastSave.current;
    const id = again && again.scope === scope && again.file === file.file && again.revision === file.revision && again.text === text ? again.id : uuid();
    lastSave.current = { scope, file: file.file, revision: file.revision, text, id };
    saving.current = true;
    update(value => ({ ...value, saving: true, error: undefined }));
    try {
      let saved: SourceFile, compile: Edit['compile'];
      if (taskId) {
        // A task's file names the round it was read in; the review
        // follows the save from the line the author is at.
        const result = await api<TaskSourceSave>(`/tasks/${taskId}/source`, { id, round: file.round, file: file.file, revision: file.revision, text }, undefined, 120000);
        saved = normalize(result.source);
        const view = editor.current?.view, line = view ? view.state.doc.lineAt(view.state.selection.main.head).number - 1 : 0;
        if (currentScope.current === scope) onTaskSaved?.(result.state, saved.file, line);
      } else {
        const result = await api<SourceSave>(`/projects/${projectId}/manuscript/source`, { id, file: file.file, revision: file.revision, text }, undefined, 60000);
        saved = normalize(result.source);
        if (!liveRef.current || saved.file !== liveRef.current) {
          const shownNow = shownBuild.current;
          const observedFailure = shownNow?.status === 'failed' && shownNow.tree !== result.tree && (shownNow.failedAt === undefined || shownNow.failedAt <= result.at) ? shownNow.failureId : undefined;
          compile = { file: saved.file, tree: result.tree, before, beforeFailure: observedFailure ?? beforeFailure, since: result.at, lines: result.changed, state: 'building' };
        }
      }
      clearDraft(scope, file.file);
      // The save happened even if another passage was opened meanwhile; the
      // file shown takes the saved version when it is still this file of the
      // same task or paper. After a switch, another task's file of the same
      // name and revision must keep its own text.
      const here = currentScope.current === scope;
      const liveShown = here && requestedRound.current === undefined && shown.current?.file === saved.file && !shown.current.readOnly;
      if (liveShown) {
        typing.current.window?.cancelAnimationFrame(typing.current.frame);
        clearTimeout(typing.current.wait);
        typing.current.pending = undefined;
        clearTimeout(typing.current.timer);
        typing.current.timer = undefined;
        draftPending.current = false;
        shown.current = saved;
        shownScope.current = scope;
      }
      update(value => ({
        ...value,
        saving: false,
        ...(compile && here ? { compile } : {}),
        ...(here && requestedRound.current === undefined && value.file?.file === saved.file && !value.file.readOnly && (request.current === owner || value.file.revision === file.revision) ? { file: saved } : {}),
      }));
      // Trigger an immediate manuscript refresh so saves made from a task or
      // pop-out window track compilation without waiting for SSE.
      if (compile && here) window.dispatchEvent(new Event('papilot:manuscript'));
      if (here && completionModeFor(saved.file) !== 'none') refreshCompletions(true);
    } catch (error) { update(value => ({ ...value, saving: false, ...(request.current === owner && currentScope.current === scope ? { error: message(error) } : {}) })); }
    finally { saving.current = false; }
  }
  actions.current.save = () => void save();

  // The file as it is on disk now, without the draft.
  async function reload() {
    const current = latest.current?.file, owner = request.current, settle = settler();
    if (!current) return;
    refreshToken.current++;
    try {
      const file = await read(current.file);
      if (request.current !== owner || currentScope.current !== scope) return;
      typing.current.window?.cancelAnimationFrame(typing.current.frame);
      clearTimeout(typing.current.wait);
      typing.current.pending = undefined;
      clearTimeout(typing.current.timer);
      typing.current.timer = undefined;
      draftPending.current = false;
      clearDraft(scope, current.file);
      shown.current = null;
      settle(value => ({ ...value, error: undefined, file }));
    } catch (error) { settle(value => ({ ...value, error: message(error) })); }
  }

  const isMissingFileError = (error: unknown) => {
    if (!error || typeof error !== 'object') return false;
    const detail = error as { code?: unknown; status?: unknown };
    return detail.code === 'SOURCE_NOT_FOUND' || detail.status === 404;
  };

  // Another editor, an applied task or a commit changed the file or its last
  // commit, or the task's review moved to a new round: an editor without
  // unsaved changes shows the new version.
  useEffect(() => {
    const { file: current, compile } = latest.current ?? {};
    if (compile && build?.workingTree && build.workingTree !== compile.tree)
      update(value => ({ ...value, compile: undefined }));
    if (saving.current || requestedRound.current !== undefined) return;
    const token = ++refreshToken.current, owner = request.current, ownerScope = scope;
    const isFresh = () => refreshToken.current === token && request.current === owner && currentScope.current === ownerScope && requestedRound.current === undefined;
    // Recover an open added file if a rejected addition is restored by Undo.
    if (!current && removedFile.current && removedFile.current.scope === scope && latest.current?.state === 'failed') {
      const target = removedFile.current.file, settle = settler();
      void read(target).then(file => {
        if (!isFresh() || latest.current?.file) return;
        removedFile.current = null;
        shown.current = null;
        settle(value => ({ ...value, state: 'ready', error: undefined, file }));
      }, () => undefined);
      return () => { refreshToken.current++; };
    }
    if (!current) return;
    const settle = settler();
    void read(current.file).then(file => {
      if (!isFresh()) return;
      const now = latest.current?.file;
      if (!now || now.file !== file.file || Boolean(now.readOnly) !== Boolean(file.readOnly)) return;
      // Typing begun while the file was read keeps its text; saving it then
      // reports that the file changed.
      if (dirty || unsaved() || saving.current) return;
      if (file.revision !== now.revision || file.base !== now.base || file.round !== now.round || file.reviewed !== now.reviewed || String(file.reverted) !== String(now.reverted) || JSON.stringify(file.worded) !== JSON.stringify(now.worded))
        settle(value => value.file?.file === file.file ? { ...value, file } : value);
    }, error => {
      if (!isFresh() || !isMissingFileError(error)) return;
      const now = latest.current?.file;
      if (!now || now.file !== current.file || now.readOnly) return;
      // Preserve any unsaved draft before clearing the removed buffer so Undo can restore it.
      flushDraft();
      removedFile.current = { file: current.file, scope: ownerScope };
      shown.current = null;
      setDirty(false);
      setDraft(null);
      settle(value => value.file?.file === current.file ? { ...value, state: 'failed', error: message(error), file: undefined, compile: undefined } : value);
    });
    return () => { refreshToken.current++; };
  }, [build?.workingTree, build?.tree, head, version]);

  // Follow the build of the last save. It succeeded when its tree compiled,
  // or a newer working tree did: one built after the save began, never the
  // build shown before it or a late answer about one, whose status may still
  // say current. It failed when its own tree or a newer build did not compile.
  useEffect(() => {
    const compile = latest.current?.compile;
    if (!compile || compile.state !== 'building' || !build || build.status === 'building') return;
    const ours = build.tree === compile.tree;
    const newerReady = build.status === 'ready' && Boolean(build.current) && (build.builtAt ?? 0) >= compile.since;
    const failureFresh = build.failedAt === undefined || build.failedAt >= compile.since;
    const newerFailure = build.status === 'failed' && failureFresh && (build.failureId ? build.failureId !== compile.beforeFailure : Boolean(build.tree) && build.tree !== compile.before);
    if (build.status === 'ready' && (ours || (newerReady && build.tree !== compile.before)) && build.key) {
      void compiled(build.key, compile.tree);
    } else if (build.status === 'ready' && (ours || newerReady)) {
      update(value => value.compile?.tree === compile.tree ? { ...value, compile: undefined } : value);
    } else if (build.status === 'failed' && (ours || newerFailure)) {
      void failed(compile.tree);
    }
  }, [build?.status, build?.tree, build?.key, build?.current, build?.builtAt, build?.failedAt, build?.failureId, edit?.compile?.tree, edit?.compile?.since]);

  // The saved lines flash in the PDF and the editor, while the editor still
  // shows the saved file; another file opened since is left as it is. They
  // only flash: the PDF keeps no highlight of what the author changed.
  async function compiled(key: string, tree: string) {
    update(value => value.compile?.tree === tree ? { ...value, compile: { ...value.compile, state: 'ready' } } : value);
    const compile = latest.current?.compile;
    if (!compile || compile.tree !== tree || compile.lines[1] <= compile.lines[0]) return;
    const [start, end] = compile.lines, near = latest.current?.anchor?.page ?? 0;
    const showing = () => latest.current?.file?.file === compile.file && latest.current?.compile?.tree === tree;
    try {
      const { place } = await api<{ place: SourcePlace | null }>(`/projects/${projectId}/manuscript/source/place?key=${encodeURIComponent(key)}&file=${encodeURIComponent(compile.file)}&start=${start}&end=${end}&near=${near}`);
      if (!showing()) return;
      if (!place || !pdf?.current) { editor.current?.flash([[start, end]]); return; }
      const anchor = { page: place.page, rect: place.rect, marks: [] };
      update(value => ({ ...value, anchor }));
      pdf.current.showPlace(place.page, place.rect, { keep: true });
      editor.current?.flash([[start, end]]);
    } catch { if (showing()) editor.current?.flash([[start, end]]); }
  }

  async function failed(tree: string) {
    const compile = latest.current?.compile;
    if (!compile || compile.tree !== tree) return;
    // Leave 'building' immediately so polling stops and duplicate fetches cannot start.
    update(value => value.compile?.tree === tree && value.compile.state === 'building' ? { ...value, compile: { ...value.compile, state: 'checking' } } : value);
    const file = compile.file, [start, end] = compile.lines;
    let problems: BuildProblem[] = [], others = 0;
    try {
      const errors = (await api<ManuscriptProblems>(`/projects/${projectId}/manuscript/problems`, undefined, undefined, 60000)).problems.filter(problem => problem.severity === 'error');
      // A TeX error is often reported a line or two from its cause.
      problems = errors.filter(problem => problem.file === file && problem.line !== undefined && problem.line >= start - 1 && problem.line <= end + 2);
      others = errors.length - problems.length;
    } catch { /* The problem list stays one click away. */ }
    update(value => value.compile?.tree === tree ? { ...value, compile: { ...value.compile, state: 'failed', problems, others } } : value);
  }

  function jump(line: number) {
    editor.current?.reveal([line - 1, line], { mark: false });
    editor.current?.focus();
  }

  const name = edit?.file ? edit.file.file.slice(edit.file.file.lastIndexOf('/') + 1) : t('Source');
  // The editor in a window of its own, to put on another display. It stays
  // this hook's: the file, its draft, the review's cards and the compile of
  // a save carry on, and closing the window brings it back to its tab.
  const [popout, setPopout] = useState<Popout | null>(null);
  const windowTitle = `${dirty ? '• ' : ''}${edit?.file?.file || name} — Papilot`;
  // A browser may block the window; it says so rather than doing nothing.
  const [blocked, setBlocked] = useState(false);
  function popOut() {
    // Named by kind, so the desktop app reopens it where the last one was.
    const opened = openPopout(taskId ? 'source-task' : 'source-manuscript', windowTitle, () => { actions.current.flushDraft(); setPopout(null); });
    setBlocked(!opened);
    if (opened) setPopout(opened);
  }
  useEffect(() => () => popout?.dispose(), [popout]);
  useEffect(() => {
    if (!popout) return;
    const win = popout.window, doc = win.document;
    const flush = () => actions.current.flushDraft();
    const hidden = () => { if (doc.visibilityState === 'hidden') flush(); };
    win.addEventListener('pagehide', flush);
    doc.addEventListener('visibilitychange', hidden);
    return () => {
      win.removeEventListener('pagehide', flush);
      doc.removeEventListener('visibilitychange', hidden);
    };
  }, [popout]);
  useEffect(() => { if (!edit) setPopout(null); }, [Boolean(edit)]);
  // A refused window's notice belongs to the file it was asked for.
  useEffect(() => setBlocked(false), [edit?.file?.file]);
  useEffect(() => { popout?.setTitle(windowTitle); }, [popout, windowTitle]);
  // The editor has moved by now; it keeps the focus where it went.
  const moved = useRef(popout);
  useEffect(() => {
    if (moved.current === popout) return;
    moved.current = popout;
    editor.current?.focus();
  }, [popout]);
  const body = edit && <SourcePanel edit={edit} name={name} dirty={dirty} mount={mount} blocked={blocked} onClose={popout ? () => undefined : close}
    onSave={() => void save()} onReload={() => void reload()} onJump={jump} onProblems={onProblems ?? (() => undefined)}/>;
  const dockBack = (focusMain = false) => { actions.current.flushDraft(); setPopout(null); if (focusMain) { onDockBack?.(); window.focus(); } };
  const portal = edit && popout ? createPortal(<div className="popout-source">
    <header className="popout-source-header">
      <Icon name="toolSource" size={14}/>
      <span className="popout-source-file" title={edit.file?.file}>{edit.file?.file || name}</span>
      {(dirty || edit.saving) && <span className="popout-source-dirty" title={t('Unsaved')}/>}
      <button type="button" className="button ghost compact" onClick={() => dockBack(true)}>{t('Move back to the main window')}</button>
    </header>
    {body}
  </div>, popout.root) : null;
  return {
    open, follow, close, editing: Boolean(edit),
    building: edit?.compile?.state === 'building',
    draft: draft ? { ...draft, building: Boolean(edit?.saving || edit?.compile?.state === 'building') } : null,
    /** Opens a file at lines, with `marks` within them standing out and flashing. */
    reveal: (file: string, lines: Lines, marks: Lines[], round?: number) => void openAt(file, { lines, mark: marking, caret: true, marks, flash: marks }, round),
    /** Opens a file at its start, or keeps the one open where it is; at a
     *  line (0-based), shows that line. */
    openFile: (file: string, line?: number) => {
      if (line !== undefined) void openAt(file, { lines: [line, line + 1], mark: false, caret: true, flash: [[line, line + 1]] });
      else if (latest.current?.file?.file !== file || latest.current.state !== 'ready') void openAt(file, { lines: [0, 1], mark: false, caret: true });
    },
    passage: edit?.anchor ? { page: edit.anchor.page, marks: edit.anchor.marks } as PdfPassage : undefined,
    // The tab names the file, with a dot while there are unsaved changes.
    tab: edit ? { file: edit.file?.file || '', name, dirty, saving: Boolean(edit.saving) } : null,
    panel: edit ? popout ? <section className="source-panel source-panel-away" aria-label={t('Edit source')}>
        <p className="source-panel-message">{t('This file is open in a separate window.')}</p>
        <div className="source-panel-away-actions">
          <button type="button" className="button secondary compact" onClick={() => popout.window.focus()}>{t('Show window')}</button>
          <button type="button" className="button ghost compact" onClick={() => dockBack()}>{t('Move back here')}</button>
        </div>
      </section> : body : null,
    /** Rendered at the App level so a popped-out source editor stays alive while
     *  visiting pages without side panels (Library, Version Management, Citation Check). */
    portal,
    /** Opens the editor in a window of its own; undefined while it is in one. */
    popOut: edit && !popout ? popOut : undefined,
  };
}

const TOUCH_BAR_MEDIA = '(max-width: 680px), (pointer: coarse)';
function useTouchBar() {
  const [matches, setMatches] = useState(() => typeof window !== 'undefined' && window.matchMedia(TOUCH_BAR_MEDIA).matches);
  useEffect(() => {
    const query = window.matchMedia(TOUCH_BAR_MEDIA);
    const onChange = () => setMatches(query.matches);
    onChange();
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  return matches;
}

function SourcePanel({ edit, name, dirty, mount, blocked, onClose, onSave, onReload, onJump, onProblems }: {
  /** The browser refused the editor's own window. */
  blocked: boolean;
  name: string;
  edit: Edit; dirty: boolean;
  mount: (element: HTMLDivElement | null) => void;
  onClose: () => void; onSave: () => void; onReload: () => void;
  onJump: (line: number) => void; onProblems: () => void;
}) {
  const file = edit.file, compile = edit.compile, touchBar = useTouchBar();
  return <section className="source-panel" aria-label={t('Edit source')} data-state={edit.state} data-readonly={file?.readOnly || undefined}
    onKeyDown={event => {
      if (event.key === 'Escape' && !event.defaultPrevented && !dirty && !edit.saving) { event.preventDefault(); onClose(); }
    }}>
    {file && touchBar && <header className="source-panel-bar">
      <span className="source-panel-file" title={file.file}>{name}</span>
      {!file.readOnly && <button type="button" className="button primary compact source-panel-save" disabled={!dirty || Boolean(edit.saving)} aria-busy={Boolean(edit.saving) || undefined} onClick={onSave}>{edit.saving ? t('Saving…') : t('Save')}</button>}
      <button type="button" className="icon-button source-panel-close" aria-label={t('Close')} title={t('Close')} onClick={onClose}><Icon name="close" size={16}/></button>
    </header>}
    {file?.readOnly && <p className="source-panel-note" role="status">{t('Read-only')}</p>}
    {file?.drifted && <p className="source-panel-note">{t('This passage changed after the PDF was compiled. It is shown as it is now.')}</p>}
    {edit.state === 'missing' && <p className="source-panel-message" role="status">{t('No source was found here. Click a line of text instead.')}</p>}
    {blocked && <p className="source-panel-error" role="alert">{t('Allow pop-ups for Papilot to open a window.')}</p>}
    {edit.state === 'failed' && <p className="source-panel-error" role="alert">{edit.error}</p>}
    <div className="source-panel-editor" ref={mount} hidden={!file} data-loading={edit.state === 'loading' || undefined}/>
    {edit.state === 'loading' && !file && <p className="source-panel-message" role="status"><span className="spinner"/>{t('Finding the source…')}</p>}
    {file && <>
      {compile?.state === 'failed' && <div className="source-panel-problems" role="alert">
        <strong className="source-panel-problems-title">{t('This version did not compile. The last PDF stays.')}</strong>
        {compile.problems?.map((problem, index) => <button key={index} type="button" className="source-panel-problem" onClick={() => onJump(problem.line!)}>
          <span className="source-panel-problem-line">{t('Line {n}', { n: problem.line! })}</span><span>{problem.message}</span>
        </button>)}
        {(compile.others || !compile.problems?.length) ? <button type="button" className="note-link" onClick={onProblems}>{compile.others ? tn(compile.others, 'Show {n} other problem', 'Show {n} other problems') : t('Show problems')}</button> : null}
      </div>}
      {edit.error && <p className="source-panel-error" role="alert">{edit.error}{' '}<button type="button" className="note-link" onClick={onReload}>{t('Load the current source')}</button></p>}
    </>}
  </section>;
}
