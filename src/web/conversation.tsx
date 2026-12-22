import { Resource, ResourceLink } from './resources.tsx';
import { Fragment, Suspense, lazy, memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import '../../engine/src/web/legacy-storage.ts';
import { aiReviewSummary, isFeedbackPrompt } from '../conversation.ts';
import { noteGroups } from '../note-groups.ts';
import { readNotesInstructions, type NoteSummary } from '../notes.ts';
import { AGENT_IDS, isManualAgent } from '../shared.ts';
import type { AgentId, Attachment, Author, FeedbackSummary, FollowUpBehavior, PendingRequest, QueuedRunSummary, RuntimeStatus, Skill, Task, TimelineItem } from '../shared.ts';
import type { ApiMethod } from './api.ts';
import { agentLabel, defaultOfferedModel, offeredAgents } from './agent-choice.ts';
import { AgentPicker } from './agent-picker.tsx';
import { BrandIcon } from './brand-icon.tsx';
import { AttachmentDraft, type UploadAttachment } from './attachment-draft.ts';
import { DraftAttachments, MessageAttachments, partitionAttachments, useAttachmentDraft } from './attachments.tsx';
import { BrowserResourceDraft } from './browser-resource-draft.ts';
import { DraftBrowserResources, MessageBrowserResources, useBrowserResourceDraft } from './browser-resources.tsx';
import { CollaborationDispatchCard } from './collaboration-dispatch.tsx';
import { ComposerDraft, INITIAL_PROMPT_HISTORY_STATE, isCaretOnFirstLine, isCaretOnLastLine, isImeComposing, isInteractiveComposerTarget, pendingReviewFeedback, resetPromptHistory, resolveComposerEscapeAction, sendsMessage, stepPromptHistory, type PromptHistoryState } from './composer.ts';
import './composer.css';
import { COLLAPSE_MIN_SCROLL_UP_PX, CollapsedComposerPromptPreview, isTallComposerDraft, shouldAutoCollapseComposer } from './composer-collapse.tsx';
import { inlinePastedChunkIntoDraft, isPasteAsPlainTextShortcut, joinDraftWithPastedText, shouldChipPastedText, type PastedTextDraft } from './composer-pasted.ts';
import { PastedTextChips, usePastedTextDraft } from './composer-pasted.tsx';
import { MAX_STASH_ENTRIES, hasStashableContent, isStashShortcut, type ComposerStashEntry } from './composer-stash.ts';
import { ComposerStashBadge, ComposerStashMenu, useComposerStash } from './composer-stash.tsx';
import { isAlternateDispatchModifier, isAlternateSubmitKey, isMacPlatform, resolveComposerDispatchMode, useAlternateModifier, useFollowUpBehavior } from './composer-dispatch.ts';
import { loadSendKeyPreference, useSendKeyPreference } from './send-key-preferences.ts';
import { QueuedRunsControl } from './queued-runs.tsx';
import { composerHistory, isOnFirstVisualLine, isOnLastVisualLine, isSingleVisualLine, taskPromptHistory } from './input-history.ts';
import { ContextMeter } from './context-meter.tsx';
import { ChangeSummary, FileDiffs } from './file-changes.tsx';
import { errorText, locale, t, tn, useLanguage } from './i18n.ts';
import { Icon } from './icons.tsx';
import { ImageLightboxHost, ImageLightboxScopeProvider } from './image-lightbox.tsx';
import { Markdown } from './markdown.tsx';
import { ManualTurnCard, type ManualExecutorPreview } from './manual-turn-card.tsx';
import { SubmittedNoteContent } from './note-content.tsx';
import { GroupCard } from './note-groups.tsx';
import { noteLocation } from './note-location.ts';
import { NoteReturnAction, NoteReturnError, useNoteResults } from './note-results.tsx';
import { readPlace, savePlace } from './places.ts';
import { isPlayground, requestPlaygroundDownload } from './playground-mode.ts';
import { visibleTimeline } from './refresh.ts';
import { ReviewDraftCards } from './review-draft-cards.tsx';
import { reviewDraft, reviewNoteSummary, reviewSubmission, useReviewDraft } from './review-draft.ts';
import { SkillChip, SkillMenu, SkillPicker, matchSkills, skillQuery } from './skills.tsx';
import { browserStorage } from './storage.ts';
import { TaskModelPicker } from './task-model-picker.tsx';
import { TaskPermissionOptions } from './task-permissions.tsx';
import { toolIcon, toolNote, toolSentence, toolSummary, workflowKind } from './tool-calls.ts';
import { type RefreshUsage } from './usage.tsx';
import { viewOf } from './owner-window.ts';
import { clearChatHighlights, setChatHighlights } from './chat-highlights.ts';
import { collectMessageTextNodes, findThreadMatches, readMessageSelection, resolveChatAnnotationRange, revealDetailsForRange, scrollRangeIntoView, type ChatSearchMatch, type ChatSelection } from './chat-search.ts';
import { ChatFind, ChatSelectionAction } from './chat-search.tsx';
import { chatOwnsFind, isFindShortcut, trackFindScope } from './find-scope.ts';
import { deriveTimelineMinimapItems, TIMELINE_MINIMAP_MIN_ITEMS, TIMELINE_MINIMAP_TARGET_OFFSET, type TimelineMinimapItem } from './timeline-minimap.ts';
import { TimelineMinimap } from './timeline-minimap.tsx';
import {
  buildForkRequestPayload,
  buildReplyToResponseMark,
  computeMessageRowFlags,
  extractEditableUserPrompt,
  extractUserCopyText,
  resolveUserMessageIntent,
} from './message-actions.ts';
import {
  AssistantMessageActions,
  CollapsibleUserMessageBody,
  EditMessageDialog,
  UserMessageActions,
  UserMessageIntentMarker,
} from './message-actions.tsx';
import { ActivityShimmer, VisitWatermarkDivider, WorkGroupDurationLabel, WorkingStatus, useTaskVisitWatermark } from './work-telemetry.tsx';
export const agentName = (task: Task) => agentLabel(task.agent || 'codex') || 'Codex';
export const workingAgentName = (task: Task) => task.manualTurn?.executor?.agent ? agentLabel(task.manualTurn.executor.agent) : agentName(task);
export const ACTIVE = ['running', 'waiting_input', 'queued'];
export const preparingLabel = (task: Task) => task.mode === 'review' ? t('Preparing the review PDF…') : t('Preparing…');
export const touch = () => window.matchMedia('(pointer: coarse)').matches;
function time(timestamp: number) { return new Date(timestamp).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' }); }
const PlaygroundProgress = import.meta.env.MODE === 'playground' ? lazy(() => import('./playground/progress.tsx').then(module => ({ default: module.PlaygroundProgress }))) : null;
export type ConversationApi = <T = any>(route: string, body?: unknown, signal?: AbortSignal, wait?: number, priority?: RequestPriority, method?: ApiMethod) => Promise<T>;

/** The standalone workspace and embedded clients share the same conversation. */
export function createConversation(api: ConversationApi) {
  const refreshUsage: RefreshUsage = async agent => import.meta.env.MODE === 'playground' ? null : (await api(`/runtime/${agent}/usage`, {})).usage;
  const uploadAttachment = (projectId: string, file: File, signal: AbortSignal) => api<Attachment>(`/projects/${projectId}/attachments`, file, signal);
  const preventPointerFocus = (event: React.PointerEvent<HTMLElement>) => {
    const form = event.currentTarget.closest('form.composer');
    const active = event.currentTarget.ownerDocument.activeElement;
    if (form && active && form.contains(active)) event.preventDefault();
  };

  // One composer for new tasks and follow-ups: grows with its text, sends on
  // Enter (see sendsMessage), and keeps its actions inside the same surface.
  // With skills, "/" opens the skill menu; the chosen skill sits above the text
  // as a chip, the text becomes optional, and Backspace in an empty box removes it.
  function Composer({ label, value, placeholder, onChange, onSubmit, readOnly, autoFocus, inputRef, formRef: externalFormRef, footer, action, large, skills, skill, onSkill, attachments, browserResources, upload, filesDisabled, imageHint, reviewContent, history, editingQueued, onCancelEdit, onEditLatestQueued, onSteerHeadQueued, pasted, collapsed, collapsedContent, onTextareaHeight, onFocusChange, onSkillMenuOpenChange }: { reviewContent?: React.ReactNode; editingQueued?: boolean; onCancelEdit?: () => void; onEditLatestQueued?: () => boolean; onSteerHeadQueued?: () => boolean; label: string; value: string; placeholder: string; onChange: (value: string, fromHistory?: boolean) => void; onSubmit: (options?: { alternate?: boolean }) => void; readOnly?: boolean; autoFocus?: boolean; inputRef?: React.RefObject<HTMLTextAreaElement | null>; formRef?: React.RefObject<HTMLFormElement | null>; footer: React.ReactNode | ((attach: () => void) => React.ReactNode); action: React.ReactNode; attachments?: AttachmentDraft; browserResources?: BrowserResourceDraft; upload?: UploadAttachment; filesDisabled?: boolean; imageHint?: boolean; large?: boolean; skills?: Skill[]; skill?: Skill | null; onSkill?: (skill: Skill | null) => void; history?: () => readonly string[]; pasted?: PastedTextDraft; collapsed?: boolean; collapsedContent?: React.ReactNode; onTextareaHeight?: (height: number) => void; onFocusChange?: (focused: boolean) => void; onSkillMenuOpenChange?: (open: boolean) => void }) {
    const internalFormRef = useRef<HTMLFormElement>(null), formRef = externalFormRef || internalFormRef;
    const fallback = useRef<HTMLTextAreaElement>(null), input = inputRef || fallback;
    const fileInput = useRef<HTMLInputElement>(null), dragDepth = useRef(0), pasteAsPlainTextUntil = useRef(0);
    const historyState = useRef<PromptHistoryState>(INITIAL_PROMPT_HISTORY_STATE), pendingCaret = useRef<'up' | 'down' | null>(null);
    const [dragging, setDragging] = useState(false);
    const canAttach = Boolean(attachments && upload && !readOnly && !filesDisabled);
    const hasFiles = (transfer: DataTransfer | null) => Boolean(transfer && Array.from(transfer.types ?? []).includes('Files'));
    function addFiles(files: File[]) { if (canAttach && files.length) { void attachments!.add(files, upload!); input.current?.focus(); } }
    const menuId = useId(), [dismissed, setDismissed] = useState<string | null>(null), [active, setActive] = useState(0);
    const query = skills?.length && onSkill && !readOnly ? skillQuery(value) : null;
    const open = query !== null && dismissed !== value, matches = open ? matchSkills(skills!, query) : [];
    useEffect(() => setActive(0), [query]);
    useEffect(() => { onSkillMenuOpenChange?.(open); }, [open, onSkillMenuOpenChange]);
    useEffect(() => {
      if (!pasted || readOnly) {
        pasteAsPlainTextUntil.current = 0;
        return;
      }
      const form = formRef.current;
      if (!form) return;
      const view = viewOf(form);
      const onKeyDown = (event: KeyboardEvent) => {
        if (isImeComposing(event)) return;
        const target = event.target as Node | null;
        if (!target || !form.contains(target)) return;
        if (isPasteAsPlainTextShortcut(event, isMacPlatform())) {
          pasteAsPlainTextUntil.current = Date.now() + 1000;
        }
      };
      const onBlur = () => { pasteAsPlainTextUntil.current = 0; };
      view.addEventListener('keydown', onKeyDown, true);
      view.addEventListener('blur', onBlur);
      return () => {
        view.removeEventListener('keydown', onKeyDown, true);
        view.removeEventListener('blur', onBlur);
      };
    }, [pasted, readOnly, formRef]);
    const hasHistory = Boolean(history);
    useEffect(() => { if (!hasHistory) historyState.current = resetPromptHistory(); }, [hasHistory]);
    useEffect(() => {
      if (historyState.current.index !== -1 && value !== historyState.current.current) {
        historyState.current = resetPromptHistory();
      }
    }, [value]);
    // Escape closes the menu until the text changes.
    useEffect(() => { if (dismissed !== null && value !== dismissed) setDismissed(null); }, [value, dismissed]);
    useEffect(() => {
      if (!canAttach && dragging) { dragDepth.current = 0; setDragging(false); }
    }, [canAttach, dragging]);
    useEffect(() => {
      if (!dragging) return;
      const view = viewOf(formRef.current);
      const resetDrag = () => { dragDepth.current = 0; setDragging(false); };
      view.addEventListener('blur', resetDrag);
      view.addEventListener('dragend', resetDrag);
      view.addEventListener('drop', resetDrag);
      return () => {
        view.removeEventListener('blur', resetDrag);
        view.removeEventListener('dragend', resetDrag);
        view.removeEventListener('drop', resetDrag);
      };
    }, [dragging]);
    const syncHeight = useCallback((area: HTMLTextAreaElement) => {
      const view = viewOf(area) as Window & typeof globalThis;
      const supportsFieldSizing = typeof view.CSS?.supports === 'function' && view.CSS.supports('field-sizing', 'content');
      if (supportsFieldSizing) {
        if (area.style.height) area.style.height = '';
        return;
      }
      if (!area.value) {
        area.style.height = '';
        return;
      }
      const prevScrollTop = area.scrollTop;
      area.style.height = 'auto';
      area.style.height = `${area.scrollHeight}px`;
      area.scrollTop = prevScrollTop;
    }, []);
    useLayoutEffect(() => {
      const element = input.current;
      if (!element) return;
      syncHeight(element);
      if (!collapsed && element.offsetHeight > 0) {
        onTextareaHeight?.(element.offsetHeight);
      }
      const caret = pendingCaret.current;
      if (caret) {
        pendingCaret.current = null;
        if (element.ownerDocument.activeElement === element) {
          const pos = caret === 'up' && !isSingleVisualLine(element) ? 0 : value.length;
          element.setSelectionRange(pos, pos);
          element.scrollTop = pos === 0 ? 0 : element.scrollHeight;
        }
      }
    }, [input, value, syncHeight, collapsed, onTextareaHeight]);
    useEffect(() => {
      const element = input.current;
      if (!element) return;
      const view = viewOf(element) as Window & typeof globalThis;
      if (typeof view.ResizeObserver !== 'function') return;
      let lastWidth = element.clientWidth;
      let lastHeight = element.offsetHeight;
      const observer = new view.ResizeObserver(() => {
        const width = element.clientWidth;
        const height = element.offsetHeight;
        if (width !== lastWidth) {
          lastWidth = width;
          syncHeight(element);
        }
        if (height !== lastHeight && height > 0) {
          lastHeight = height;
          onTextareaHeight?.(height);
        }
      });
      observer.observe(element);
      return () => observer.disconnect();
    }, [input, syncHeight, onTextareaHeight]);
    useEffect(() => { if (autoFocus && !touch()) input.current?.focus(); }, [autoFocus, input]);
    function edit(next: string) { historyState.current = resetPromptHistory(); onChange(next); }
    function pick(chosen: Skill) { onSkill?.(chosen); edit(''); input.current?.focus(); }
    function focusAtEnd(area: HTMLTextAreaElement) {
      area.focus({ preventScroll: true });
      const end = area.value.length;
      area.setSelectionRange(end, end);
    }
    function surfacePointerDown(e: React.PointerEvent<HTMLFormElement>) {
      if (e.button !== 0 || readOnly) return;
      const target = e.target as Element | null;
      const area = input.current;
      const textareaFocused = Boolean(area && e.currentTarget.ownerDocument.activeElement === area);
      if (target?.closest?.('.send-button')) {
        if (textareaFocused) e.preventDefault();
        return;
      }
      if (textareaFocused && (e.target === e.currentTarget || target?.matches?.('.composer-footer, .composer-options, .composer-actions, .composer-skill'))) {
        e.preventDefault();
      }
    }
    function surfaceClick(e: React.MouseEvent<HTMLFormElement>) {
      const area = input.current;
      if (!area || readOnly || isInteractiveComposerTarget(e.target)) return;
      const selection = viewOf(e.currentTarget).getSelection();
      if (selection && !selection.isCollapsed && selection.toString().length > 0) {
        const inside = (selection.anchorNode && e.currentTarget.contains(selection.anchorNode))
          || (selection.focusNode && e.currentTarget.contains(selection.focusNode));
        if (inside) return;
      }
      focusAtEnd(area);
    }
    function keyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
      const composing = isImeComposing(e.nativeEvent);
      if (e.key === 'Escape') {
        const escapeAction = resolveComposerEscapeAction({
          composing,
          menuOpen: open,
          editingQueued: Boolean(editingQueued && onCancelEdit),
        });
        if (escapeAction === 'close-menu') {
          e.preventDefault();
          e.stopPropagation();
          setDismissed(value);
          input.current?.focus();
          return;
        }
        if (escapeAction === 'cancel-edit') {
          e.preventDefault();
          e.stopPropagation();
          onCancelEdit?.();
          input.current?.focus();
          return;
        }
        return;
      }
      if (open && !composing && !e.altKey && !e.metaKey && !e.ctrlKey) {
        if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !e.shiftKey && matches.length) { e.preventDefault(); setActive(index => (index + (e.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length); return; }
        if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey && matches.length) { e.preventDefault(); pick(matches[Math.min(active, matches.length - 1)]); return; }
      }
      if (e.key === 'ArrowUp' && !value && !readOnly && !composing && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && onEditLatestQueued) {
        if (onEditLatestQueued()) { e.preventDefault(); return; }
      }
      if (history && !readOnly && !composing && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        const area = e.currentTarget;
        if (area.selectionStart === area.selectionEnd) {
          if (e.key === 'ArrowUp' && isCaretOnFirstLine(value, area.selectionStart) && isOnFirstVisualLine(area)) {
            const result = stepPromptHistory({ direction: 'backward', state: historyState.current, value, entries: history() });
            if (result) {
              e.preventDefault();
              historyState.current = result.state;
              if (result.changed) { pendingCaret.current = 'up'; setDismissed(result.value); onChange(result.value, true); }
              return;
            }
          } else if (e.key === 'ArrowDown' && historyState.current.index !== -1 && isCaretOnLastLine(value, area.selectionEnd) && isOnLastVisualLine(area)) {
            const result = stepPromptHistory({ direction: 'forward', state: historyState.current, value, entries: history() });
            if (result) {
              e.preventDefault();
              historyState.current = result.state;
              if (result.changed) { pendingCaret.current = 'down'; setDismissed(result.value); onChange(result.value, true); }
              return;
            }
          }
        }
      }
      if (e.key === 'Backspace' && !composing && skill && onSkill && !value && !readOnly) { e.preventDefault(); onSkill(null); return; }
      if (e.key === 'Enter' && !composing && !editingQueued && !value.trim() && !e.shiftKey && !e.altKey && isAlternateDispatchModifier(e.nativeEvent, isMacPlatform()) && onSteerHeadQueued) {
        if (onSteerHeadQueued()) { e.preventDefault(); return; }
      }
      if (!composing && sendsMessage(e.nativeEvent, touch())) {
        e.preventDefault();
        const alternate = isAlternateSubmitKey(e.nativeEvent, loadSendKeyPreference(), isMacPlatform());
        onSubmit({ alternate });
      }
    }
    const effectiveCollapsed = Boolean(collapsed && collapsedContent && !dragging);
    return <form ref={formRef} className={'composer' + (large ? ' large' : '') + (dragging ? ' dragging' : '') + (editingQueued ? ' editing-queued' : '') + (effectiveCollapsed ? ' is-collapsed' : '')}
      onDragEnter={event => { if (!hasFiles(event.dataTransfer)) return; event.preventDefault(); if (canAttach && ++dragDepth.current === 1) setDragging(true); }}
      onDragOver={event => { if (hasFiles(event.dataTransfer)) { event.preventDefault(); event.dataTransfer.dropEffect = canAttach ? 'copy' : 'none'; } }}
      onDragLeave={event => { if (!hasFiles(event.dataTransfer)) return; event.preventDefault(); if (--dragDepth.current <= 0) { dragDepth.current = 0; setDragging(false); } }}
      onDrop={event => { if (!hasFiles(event.dataTransfer)) return; event.preventDefault(); dragDepth.current = 0; setDragging(false); addFiles(Array.from(event.dataTransfer.files)); }}
      onPaste={event => {
        const files = Array.from(event.clipboardData.files);
        if (files.length) {
          event.preventDefault();
          addFiles(files);
          const text = event.clipboardData.getData('text/plain');
          if (canAttach && text && input.current) {
            const area = input.current;
            edit(value.slice(0, area.selectionStart) + text + value.slice(area.selectionEnd));
          }
          return;
        }
        if (pasted && !readOnly && event.target === input.current) {
          const plainText = event.clipboardData.getData('text/plain');
          const bypass = Date.now() <= pasteAsPlainTextUntil.current;
          pasteAsPlainTextUntil.current = 0;
          if (shouldChipPastedText(plainText, { bypass }) && pasted.add(plainText)) {
            event.preventDefault();
            input.current?.focus();
          }
        }
      }}
      onSubmit={e => { e.preventDefault(); onSubmit(); }} onPointerDown={surfacePointerDown} onClick={surfaceClick}>
      {effectiveCollapsed && collapsedContent}
      {reviewContent}
      {browserResources && <DraftBrowserResources draft={browserResources} upload={upload} discard={file => { void api(`/projects/${file.projectId}/attachments/${file.id}/discard`, {}).catch(() => {}); }} disabled={readOnly || filesDisabled}/>}
      {attachments && upload && <><input ref={fileInput} type="file" multiple hidden aria-label={t('Choose attachments')} disabled={!canAttach} onChange={event => { addFiles(Array.from(event.target.files || [])); event.target.value = ''; }}/><DraftAttachments draft={attachments} upload={upload} discard={file => { void api(`/projects/${file.projectId}/attachments/${file.id}/discard`, {}).catch(() => {}); }} disabled={readOnly || filesDisabled}/></>}
      {pasted && <PastedTextChips draft={pasted} disabled={readOnly || filesDisabled} onInline={chunk => {
        const area = input.current;
        const selection = area && area.ownerDocument.activeElement === area ? { start: area.selectionStart, end: area.selectionEnd } : undefined;
        const next = inlinePastedChunkIntoDraft(value, chunk.text, selection);
        edit(next.text);
        viewOf(area).requestAnimationFrame(() => {
          const el = input.current;
          if (!el) return;
          el.focus({ preventScroll: true });
          el.setSelectionRange(next.cursor, next.cursor);
        });
      }} onAfterMutate={() => input.current?.focus({ preventScroll: true })}/>}
      {dragging && <div className="attachment-drop-hint">{t('Drop files to attach')}</div>}
      {imageHint && <p className="attachment-agent-hint">{t('Antigravity opens images through its file tools. For direct image input, choose Codex or Claude.')}</p>}
      {open && <SkillMenu id={menuId} skills={matches} active={active} onActive={setActive} onPick={pick}/>}
      {skill && <div className="composer-skill"><SkillChip skill={skill} onRemove={onSkill && !readOnly ? () => { onSkill(null); input.current?.focus(); } : undefined}/></div>}
      <textarea ref={input} rows={1} aria-label={label} placeholder={skill ? (skill.source !== 'builtin' && skill.hint) || t('Details (optional)') : placeholder} value={value} readOnly={readOnly} onChange={e => edit(e.target.value)} onKeyDown={keyDown} onFocus={() => onFocusChange?.(true)} onBlur={() => onFocusChange?.(false)}
        {...(onSkill && skills?.length ? { 'aria-autocomplete': 'list' as const, 'aria-controls': open ? menuId : undefined, 'aria-activedescendant': open && matches.length ? `${menuId}-${Math.min(active, matches.length - 1)}` : undefined } : {})}/>
      <div className="composer-footer">{typeof footer === 'function' ? footer(() => fileInput.current?.click()) : footer}{action}</div>
    </form>;
  }

  function RequestCard({ request, agent, answerDrafts, onDone, onInteract }: { request: PendingRequest; agent: string; answerDrafts: Map<string, Record<string, string>>; onDone: () => void; onInteract?: () => void }) {
    const [answers, updateAnswers] = useState<Record<string, string>>(() => answerDrafts.get(request.id) || {});
    function setAnswers(next: Record<string, string>) { onInteract?.(); answerDrafts.set(request.id, next); updateAnswers(next); }
    const [busy, setBusy] = useState(false), [error, setError] = useState('');
    const questions = request.method.endsWith('requestUserInput') ? request.params.questions || [] : [];
    async function respond(decision?: string) { onInteract?.(); setBusy(true); setError(''); try { await api('/requests/' + request.id, { decision, answers }); answerDrafts.delete(request.id); onDone(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); } }
    return <div className="request-card"><h3><Icon name={questions.length ? 'chat' : 'alert'} size={16}/>{questions.length ? t('{agent} needs your input', { agent }) : t('Approve this action')}</h3>
      {questions.map((q: any) => <fieldset className="question" key={q.id}><legend>{q.question || q.header}</legend>{q.options?.length > 0 && <div className="answer-options">{q.options.map((option: any) => <button type="button" disabled={busy} aria-pressed={answers[q.id] === option.label} className={answers[q.id] === option.label ? 'selected' : ''} key={option.label} onClick={() => setAnswers({ ...answers, [q.id]: option.label })}>{option.label}{option.description && <small>{option.description}</small>}</button>)}</div>}{!(q.isOther === false && q.options?.length > 0) && <input disabled={busy} aria-label={q.question || q.header} placeholder={t('Or type your own answer')} value={answers[q.id] || ''} onChange={e => setAnswers({ ...answers, [q.id]: e.target.value })}/>}</fieldset>)}
      {!questions.length && <><p>{request.params.reason || t('{agent} is requesting permission for this action.', { agent })}</p><pre>{request.params.command || (request.params.permissions ? JSON.stringify(request.params.permissions, null, 2) : request.params.grantRoot || t('Apply file changes'))}</pre></>}
      {error && <p className="inline-error" role="alert">{error}</p>}<div className="button-row">{!questions.length && <button disabled={busy} className="button secondary" onClick={() => void respond('decline')}>{t('Decline')}</button>}<button disabled={busy || questions.some((q: any) => !answers[q.id]?.trim())} className="button primary" onClick={() => void respond(questions.length ? undefined : 'accept')}>{busy ? t('Submitting…') : questions.length ? t('Reply to {agent}', { agent }) : t('Allow this action')}</button></div>
    </div>;
  }

  // Commands arrive wrapped in the login shell that ran them, and files with
  // absolute paths; the chat shows the command itself and paths in the task.
  const shellCommand = (text: string) => text.match(/^\/bin\/(?:ba|z)?sh -lc (['"])([\s\S]*)\1$/)?.[2] ?? text;
  const taskPath = (file: string, root: string) => root && file.startsWith(root + '/') ? file.slice(root.length + 1) : file;
  // Items are named task:turn:item; a user message starts the next turn.
  const turnOf = (item: TimelineItem) => item.type === 'user' ? null : item.id.split(':')[1] || null;
  const editedFiles = (item: TimelineItem, root: string) => item.text.split('\n').filter(Boolean).map(file => taskPath(file, root));
  const toolState = (item: TimelineItem) => item.status === 'inProgress' ? 'running' : item.status === 'interrupted' ? 'stopped' : item.status && item.status !== 'completed' ? 'failed' : '';

  // Preserve names on historical messages from formerly shared workspaces.
  const senderOf = (author: Author | undefined) => ({ mine: !author, name: author?.name || '' });

  const senderLabel = (sender: { mine: boolean; name: string }, at: number) => sender.mine ? t('You, {time}', { time: time(at) }) : t('{name}, {time}', { name: sender.name, time: time(at) });
  const SenderName = ({ sender }: { sender: { mine: boolean; name: string } }) => sender.mine ? null : <div className="message-author">{sender.name}</div>;

  interface UserMessageRowOptions {
    groupedWithPrevious?: boolean;
    groupedWithNext?: boolean;
    continuesSteer?: boolean;
    editDisabled?: boolean;
    onEditMessage?: (item: TimelineItem) => void;
  }

  // A first message built from PDF notes shows the notes, not the instructions around them.
  function NotesMessage({ item, notes, onRevealChat, groupedWithPrevious, groupedWithNext, continuesSteer, editDisabled = false, onEditMessage }: { item: TimelineItem; notes: NoteSummary[]; onRevealChat?: (note: NoteSummary) => void } & UserMessageRowOptions) {
    const sender = senderOf(item.meta?.author);
    const speaker = sender.mine ? 'You' : sender.name;
    const results = useNoteResults();
    const isChatNote = (note: NoteSummary) => Boolean(note.chat) || /^Chat (?:·|-) /i.test(note.where);
    const allChat = notes.length > 0 && notes.every(isChatNote);
    const hasChat = notes.some(isChatNote);
    const headLabel = allChat
      ? tn(notes.length, 'Chat annotation', '{n} chat annotations')
      : hasChat
        ? t('Annotated excerpts')
        : notes.some(note => note.group)
          ? t('PDF annotations')
          : tn(notes.length, 'Note on the PDF', '{n} notes on the PDF');
    const activateNote = (note: NoteSummary, index: number) => {
      if (note.chat && onRevealChat) onRevealChat(note);
      else results?.focusNote(`${item.id}:${index}`);
    };
    const renderNote = (note: NoteSummary, index: number) => <li key={index} data-note-result={`${item.id}:${index}`} tabIndex={0} data-returned={results?.notes.find(result => result.key === `${item.id}:${index}`)?.returned || undefined}
      onClick={event => { if (!(event.target as Element).closest('button, input, textarea, a, [role="radiogroup"]')) activateNote(note, index); }}
      onKeyDown={event => { if (event.target === event.currentTarget && ['Enter', ' '].includes(event.key)) { event.preventDefault(); activateNote(note, index); } }} className={results?.selected === `${item.id}:${index}` ? 'linked-note-selected' : ''}>
        <SubmittedNoteContent note={note} index={index}><NoteReturnAction noteKey={`${item.id}:${index}`}/></SubmittedNoteContent>
        <NoteReturnError noteKey={`${item.id}:${index}`}/>
      </li>;
    const intent = resolveUserMessageIntent(item);
    const copyableText = extractUserCopyText(item);
    const canEdit = Boolean(onEditMessage && (item.meta?.request?.trim() || item.meta?.skill?.id));
    return <article className="message user notes-message" data-item-id={item.id} data-speaker={speaker} data-created-at={String(item.createdAt)} data-grouped-prev={groupedWithPrevious ? 'true' : undefined} data-grouped-next={groupedWithNext ? 'true' : undefined} aria-label={senderLabel(sender, item.createdAt)}>
      <SenderName sender={sender}/>
      {intent && !continuesSteer && <UserMessageIntentMarker intent={intent.intent} unread={intent.unread}/>}
      <div className="user-message-bubble-wrap">
        <div className="message-body" title={time(item.createdAt)}>
          {item.meta?.skill && <SkillChip skill={item.meta.skill}/>}
          {!allChat && item.meta?.notes && item.text && <p className="notes-request">{item.text}</p>}
          <div className="sent-notes-head"><Icon name={allChat ? 'quote' : 'notes'} size={13}/>{headLabel}</div>
          {noteGroups(notes).map(({ group, entries }) => <GroupCard key={group} group={group} count={entries.length} active={entries.some(({ index }) => results?.selected === `${item.id}:${index}`)}>
            {item.meta?.groupInstructions?.[group] && <p className="group-instruction-sent">{item.meta.groupInstructions[group]}</p>}
            <ol className="sent-notes">{entries.map(({ note, index }) => renderNote(note, index))}</ol>
          </GroupCard>)}
          <ol className="sent-notes">{notes.map((note, index) => !note.group && renderNote(note, index))}</ol>
          {allChat && item.meta?.notes && item.text && <p className={notes.length > 1 || notes.some(note => note.comment.trim()) ? 'notes-request notes-request-reply has-divider' : 'notes-request notes-request-reply'}>{item.text}</p>}
          <MessageBrowserResources resources={item.meta?.browserResources}/>
          <MessageAttachments files={item.meta?.attachments}/>
          {item.meta?.feedback && <details className="feedback-attachment"><summary><Icon name="paper" size={13}/>{t('With review feedback')}</summary><FeedbackDetails feedback={item.meta.feedback}/></details>}
        </div>
        {groupedWithNext && <UserMessageActions taskId={item.taskId} itemId={item.id} createdAt={item.createdAt} copyText={copyableText} canEdit={canEdit} editDisabled={editDisabled} onEdit={onEditMessage ? () => onEditMessage(item) : undefined} placement="float"/>}
      </div>
      <UserMessageActions taskId={item.taskId} itemId={item.id} createdAt={item.createdAt} copyText={copyableText} canEdit={canEdit} editDisabled={editDisabled} onEdit={onEditMessage ? () => onEditMessage(item) : undefined} placement="below"/>
    </article>;
  }

  // Review feedback as the author gave it: decisions as counts, comments as written.
  function FeedbackDetails({ feedback }: { feedback: FeedbackSummary }) {
    const counts = [feedback.accepted && ['accepted', t('{n} accepted', { n: feedback.accepted })], feedback.rejected && ['rejected', t('{n} rejected', { n: feedback.rejected })], feedback.comments.length && ['commented', tn(feedback.comments.length, '{n} comment', '{n} comments')], feedback.undone && ['undone', t('{n} undone', { n: feedback.undone })], feedback.buildError && ['failed', t('build error')]].filter(Boolean) as string[][];
    return <>
      {counts.length > 0 && <div className="feedback-counts">{counts.map(([kind, text]) => <span key={kind} className={kind}>{text}</span>)}</div>}
      {feedback.comments.length > 0 && <ol className="sent-notes">{feedback.comments.map((comment, index) => <li key={index}><span className="sent-note-where">{noteLocation(comment.where)}</span><p>{comment.text}</p></li>)}</ol>}
    </>;
  }

  function UserMessage({ item, agent, onRevealChat, groupedWithPrevious, groupedWithNext, continuesSteer, editDisabled = false, onEditMessage }: { item: TimelineItem; agent: string; onRevealChat?: (note: NoteSummary) => void } & UserMessageRowOptions) {
    const sender = senderOf(item.meta?.author);
    const speaker = sender.mine ? 'You' : sender.name;
    const notes = item.meta?.notes || readNotesInstructions(item.text);
    if (notes) return <NotesMessage item={item} notes={notes} onRevealChat={onRevealChat} groupedWithPrevious={groupedWithPrevious} groupedWithNext={groupedWithNext} continuesSteer={continuesSteer} editDisabled={editDisabled} onEditMessage={onEditMessage}/>;
    const { skill, feedback, sendsFeedback, build, attachments, browserResources } = item.meta || {};
    const intent = resolveUserMessageIntent(item);
    const copyableText = extractUserCopyText(item);
    // Papilot sent the agent a build its own edits broke.
    if (build) return <article className="message user notes-message build-message" data-item-id={item.id} data-speaker={speaker} data-created-at={String(item.createdAt)} data-grouped-prev={groupedWithPrevious ? 'true' : undefined} data-grouped-next={groupedWithNext ? 'true' : undefined} aria-label={t('Papilot sent the build error to {agent}, {time}', { agent, time: time(item.createdAt) })}>
      <div className="user-message-bubble-wrap">
        <div className="message-body" title={time(item.createdAt)}>
          <div className="sent-notes-head"><Icon name="alert" size={14}/>{t('Build failed · sent to {agent}', { agent })}</div>
          <p className="build-error">{[build.error, ...build.details].join('\n')}</p>
        </div>
        {groupedWithNext && <UserMessageActions taskId={item.taskId} itemId={item.id} createdAt={item.createdAt} copyText={copyableText} canEdit={false} editDisabled={editDisabled} placement="float"/>}
      </div>
      <UserMessageActions taskId={item.taskId} itemId={item.id} createdAt={item.createdAt} copyText={copyableText} canEdit={false} editDisabled={editDisabled} placement="below"/>
    </article>;
    if (sendsFeedback || isFeedbackPrompt(item.text)) return <article className="message user notes-message" data-item-id={item.id} data-speaker={speaker} data-created-at={String(item.createdAt)} data-grouped-prev={groupedWithPrevious ? 'true' : undefined} data-grouped-next={groupedWithNext ? 'true' : undefined} aria-label={sender.mine ? t('You sent review feedback, {time}', { time: time(item.createdAt) }) : t('{name} sent review feedback, {time}', { name: sender.name, time: time(item.createdAt) })}>
      <SenderName sender={sender}/>
      <div className="user-message-bubble-wrap">
        <div className="message-body" title={time(item.createdAt)}>
          <div className="sent-notes-head"><Icon name="paper" size={14}/>{t('Review feedback')}</div>
          {feedback && <FeedbackDetails feedback={feedback}/>}
        </div>
        {groupedWithNext && <UserMessageActions taskId={item.taskId} itemId={item.id} createdAt={item.createdAt} copyText={copyableText} canEdit={false} editDisabled={editDisabled} placement="float"/>}
      </div>
      <UserMessageActions taskId={item.taskId} itemId={item.id} createdAt={item.createdAt} copyText={copyableText} canEdit={false} editDisabled={editDisabled} placement="below"/>
    </article>;
    const { images, others } = partitionAttachments(attachments ?? []);
    const hasBubbleContent = Boolean(item.text?.trim() || skill || feedback || browserResources?.length || others.length);
    const mediaOnly = images.length > 0 && !hasBubbleContent;
    const mediaAboveText = images.length > 0 && hasBubbleContent;
    const canEdit = Boolean(onEditMessage && (item.text.trim() || skill));
    if (mediaOnly) {
      return <article className="message user message-media-only" data-item-id={item.id} data-speaker={speaker} data-created-at={String(item.createdAt)} data-grouped-prev={groupedWithPrevious ? 'true' : undefined} data-grouped-next={groupedWithNext ? 'true' : undefined} aria-label={senderLabel(sender, item.createdAt)}>
        <SenderName sender={sender}/>
        {intent && !continuesSteer && <UserMessageIntentMarker intent={intent.intent} unread={intent.unread}/>}
        <div className="user-message-bubble-wrap">
          <div className="message-media-standalone" title={time(item.createdAt)}>
            <MessageAttachments files={images} standalone/>
          </div>
          {groupedWithNext && <UserMessageActions taskId={item.taskId} itemId={item.id} createdAt={item.createdAt} copyText={copyableText} canEdit={false} editDisabled={editDisabled} placement="float"/>}
        </div>
        <UserMessageActions taskId={item.taskId} itemId={item.id} createdAt={item.createdAt} copyText={copyableText} canEdit={false} editDisabled={editDisabled} placement="below"/>
      </article>;
    }
    return <article className={'message user' + (mediaAboveText ? ' message-has-media-above' : '')} data-item-id={item.id} data-speaker={speaker} data-created-at={String(item.createdAt)} data-grouped-prev={groupedWithPrevious ? 'true' : undefined} data-grouped-next={groupedWithNext ? 'true' : undefined} aria-label={senderLabel(sender, item.createdAt)}>
      <SenderName sender={sender}/>
      {intent && !continuesSteer && <UserMessageIntentMarker intent={intent.intent} unread={intent.unread}/>}
      {mediaAboveText && <div className="message-media-above" title={time(item.createdAt)}><MessageAttachments files={images} standalone aboveBubble/></div>}
      <div className="user-message-bubble-wrap">
        <div className="message-body" title={time(item.createdAt)}>
          <CollapsibleUserMessageBody>
            {skill && <SkillChip skill={skill}/>}{skill && item.text ? '\n' : ''}{item.text}
            <MessageBrowserResources resources={browserResources}/>
            <MessageAttachments files={others}/>
            {feedback && <details className="feedback-attachment"><summary><Icon name="paper" size={13}/>{t('With review feedback')}</summary><FeedbackDetails feedback={feedback}/></details>}
          </CollapsibleUserMessageBody>
        </div>
        {groupedWithNext && <UserMessageActions taskId={item.taskId} itemId={item.id} createdAt={item.createdAt} copyText={copyableText} canEdit={canEdit} editDisabled={editDisabled} onEdit={onEditMessage ? () => onEditMessage(item) : undefined} placement="float"/>}
      </div>
      <UserMessageActions taskId={item.taskId} itemId={item.id} createdAt={item.createdAt} copyText={copyableText} canEdit={canEdit} editDisabled={editDisabled} onEdit={onEditMessage ? () => onEditMessage(item) : undefined} placement="below"/>
    </article>;
  }

  // Memoized: polling and typing re-render the thread, and unchanged items can skip it.
  // The pages an agent looked at, small enough to glance at; each opens full size.
  function PageStrip({ items }: { items: TimelineItem[] }) {
    const pages = items.flatMap(item => (item.pages || []).map(page => ({ ...page, url: `/api/tasks/${encodeURIComponent(item.taskId)}/pages/${encodeURIComponent(page.file)}` })));
    if (!pages.length) return null;
    return <div className="tool-pages">{pages.map(page => {
      const name = page.label ? t('p. {page}', { page: page.label }) : t('PDF page {page}', { page: page.index });
      return <ResourceLink key={page.url} route={page.url} title={name}><Resource route={page.url}>{url => <img src={url} alt="" loading="lazy"/>}</Resource><span>{name}</span></ResourceLink>;
    })}</div>;
  }

  function toolLabel(item: TimelineItem, root: string) {
    const files = item.type === 'files' ? editedFiles(item, root) : [];
    return item.type === 'command' ? shellCommand(item.text) || t('Run command') : item.type === 'files' ? (files.length === 1 ? t('Edited {file}', { file: files[0] }) : t('Edited {n} files', { n: files.length })) : item.type === 'pdf' ? (item.text ? t('Viewed the PDF: {places}', { places: item.text }) : t('Viewed the PDF')) : toolSentence(item) || item.text || t('Run tool');
  }

  // One worker in Collaboration mode can be stopped; the coordinator does its work instead.
  function StopWorker({ item }: { item: TimelineItem }) {
    const [busy, setBusy] = useState(false), [error, setError] = useState('');
    async function stop() { setBusy(true); setError(''); try { await api(`/tasks/${encodeURIComponent(item.taskId)}/workers/stop`, { item: item.id }); } catch (e) { setError(errorText(e instanceof Error ? e.message : String(e))); setBusy(false); } }
    return <div className="worker-stop"><button type="button" className="button secondary compact" aria-description={item.text} disabled={busy} onClick={() => void stop()}>{t('Stop worker')}</button>{error && <p className="inline-error" role="alert">{error}</p>}</div>;
  }

  const TimelineEntry = memo(function TimelineEntry({ item, agent, root, pages = true, steps, allSteps, nextAssistantCreatedAt, standalone = false, depth = 0, onRevealChat, groupedWithPrevious, groupedWithNext, continuesSteer, isLatestAssistant = false, editDisabled = false, onEditMessage, canReply = false, onReplyToResponse, canFork = false, onForkFromResponse }: { item: TimelineItem; agent: string; root: string; pages?: boolean; steps?: TimelineItem[]; allSteps?: Map<string, TimelineItem[]>; nextAssistantCreatedAt?: number; standalone?: boolean; depth?: number; onRevealChat?: (note: NoteSummary) => void; groupedWithPrevious?: boolean; groupedWithNext?: boolean; continuesSteer?: boolean; isLatestAssistant?: boolean; editDisabled?: boolean; onEditMessage?: (item: TimelineItem) => void; canReply?: boolean; onReplyToResponse?: (item: TimelineItem, speaker: string) => void; canFork?: boolean; onForkFromResponse?: (item: TimelineItem) => Promise<void> | void }) {
    // Memoized, so it follows a language change itself rather than through App.
    useLanguage();
    if (PlaygroundProgress && item.type === 'demo-progress') return <Suspense fallback={null}><PlaygroundProgress item={item}/></Suspense>;
    if (item.type === 'user') return <UserMessage item={item} agent={agent} onRevealChat={onRevealChat} groupedWithPrevious={groupedWithPrevious} groupedWithNext={groupedWithNext} continuesSteer={continuesSteer} editDisabled={editDisabled} onEditMessage={onEditMessage}/>;
    if (item.type === 'assistant') {
      const speaker = item.meta?.advisor || agent;
      return <article className="message assistant" data-item-id={item.id} data-speaker={speaker} data-created-at={String(item.createdAt)} aria-label={`${speaker}, ${time(item.createdAt)}`}>{item.meta?.advisor && <div className="message-author"><BrandIcon name="chatgpt" size={14}/>{item.meta.advisor}</div>}<div className="message-body markdown"><Markdown text={item.text} streaming={item.status === 'inProgress'}/></div><AssistantMessageActions item={item} alwaysVisible={isLatestAssistant} canReply={canReply} onReply={onReplyToResponse ? () => onReplyToResponse(item, speaker) : undefined} canFork={canFork} onFork={onForkFromResponse ? () => onForkFromResponse(item) : undefined}/></article>;
    }
    const files = item.type === 'files' ? editedFiles(item, root) : [];
    const label = toolLabel(item, root);
    const detail = item.type === 'files' ? null : item.detail;
    const state = toolState(item);
    // A running worker's latest active step shows on its delegation line, as with a subagent.
    const latest = state === 'running'
      ? (steps?.findLast(step => step.type !== 'assistant' && toolState(step) === 'running') ?? steps?.findLast(step => step.type !== 'assistant'))
      : undefined;
    const note = latest ? toolLabel(latest, root) : toolNote(item);
    const wfKind = workflowKind(item);
    const isWorkflowRow = wfKind === 'workflow_delegate' || wfKind === 'workflow_race' || wfKind === 'workflow_racer';
    const stoppable = wfKind === 'workflow_delegate' || wfKind === 'workflow_racer';
    const stepMap = steps?.length ? (allSteps ?? new Map([[item.id, steps]])) : undefined;
    const showDuration = Boolean(steps?.length || (depth === 0 && standalone && state !== 'running'));
    const row = <details className={'tool-item ' + state} data-kind={item.type === 'tool' ? item.tool?.kind || 'tool' : item.type} data-workflow={wfKind || undefined}><summary><Icon name={toolIcon(item)} size={14}/><span className={state === 'running' ? 'tool-label has-shimmer' : 'tool-label'}>{state === 'running' ? <ActivityShimmer active>{label}</ActivityShimmer> : label}{note && <span className="tool-note">{note}</span>}</span>{showDuration ? <WorkGroupDurationLabel items={[item]} nextAssistantCreatedAt={nextAssistantCreatedAt} allSteps={stepMap}/> : null}{state === 'running' ? <span className="spinner" aria-label={t('Running')}/> : state && <span className="tool-status">{item.status === 'declined' ? t('Declined') : state === 'stopped' ? t('Stopped') : t('Failed')}</span>}</summary>
      {item.type === 'files' ? <FileDiffs changes={item.changes} files={files}/> : detail && <pre>{detail}</pre>}
      {steps?.length && depth < 3 ? <div className="tool-group-items worker-steps">{steps.map(step => step.type === 'assistant'
        ? <div key={step.id} className="worker-message markdown"><Markdown text={step.text} streaming={step.status === 'inProgress'}/></div>
        : <TimelineEntry key={step.id} item={step} agent={agent} root={root} pages={false} steps={allSteps?.get(step.id)} allSteps={allSteps?.get(step.id)?.some(child => allSteps.has(child.id)) ? allSteps : undefined} depth={depth + 1}/>)}</div> : null}
      {isWorkflowRow && item.changes?.length ? <FileDiffs changes={item.changes} files={item.changes.map(change => change.path)}/> : null}
      {stoppable && state === 'running' && <StopWorker item={item}/>}
    </details>;
    return pages && item.pages?.length ? <>{row}<PageStrip items={[item]}/></> : row;
  });

  // Consecutive commands, edits and tool calls fold into one line that opens to the list.
  function ToolGroup({ items, agent, root, steps, nextAssistantCreatedAt }: { items: TimelineItem[]; agent: string; root: string; steps: Map<string, TimelineItem[]>; nextAssistantCreatedAt?: number }) {
    // The thread reuses its elements, so the summary follows a language change itself.
    useLanguage();
    const summary = toolSummary(items, item => editedFiles(item, root));
    const running = items.some(item => toolState(item) === 'running'), failed = items.filter(item => toolState(item) === 'failed').length;
    return <><details className="tool-group"><summary><Icon name={summary.icon} size={14}/><span className="tool-group-label">{running ? <ActivityShimmer active>{summary.text}</ActivityShimmer> : summary.text}</span><WorkGroupDurationLabel items={items} nextAssistantCreatedAt={nextAssistantCreatedAt} allSteps={steps}/>{running ? <span className="spinner" aria-label={t('Running')}/> : failed ? <span className="tool-status">{t('{n} failed', { n: failed })}</span> : null}<Icon name="chevronDown" size={13}/></summary>
      <div className="tool-group-items">{items.map(item => {
        const childSteps = steps.get(item.id);
        const hasNested = Boolean(childSteps?.some(child => steps.has(child.id)));
        return <TimelineEntry key={item.id} item={item} agent={agent} root={root} pages={false} steps={childSteps} allSteps={hasNested ? steps : undefined}/>;
      })}</div>
    </details><PageStrip items={items}/></>;
  }

  function timelineEntries(items: TimelineItem[]) {
    const entries: TimelineItem[][] = [];
    const message = (item: TimelineItem) => item.type === 'user' || item.type === 'assistant' || (isPlayground && item.type === 'demo-progress');
    for (const item of items) {
      const last = entries[entries.length - 1];
      if (!message(item) && last && !message(last[0])) last.push(item); else entries.push([item]);
    }
    return entries;
  }

  function Activity({ runtimes, manualSettingsVersion = 0, relatedTasks, onOpenTask, onForkedTask, targetMessageId, targetMessageSeq = 0, onTargetMessageHandled, onInteract, primary = true, onRevealQuote, task, runtime, reconnecting, onReconnect, skills, composer, answerDrafts, items, loading, loadError, retry, requests, refresh, onTaskSaved, reportError, pause, pausing, openReview, feedback, connection, errorActions }: { runtimes: Partial<Record<AgentId, RuntimeStatus>>; manualSettingsVersion?: number; relatedTasks: Task[]; onOpenTask: (id: string) => void; onForkedTask?: (task: Task, prefill?: { text: string; skillId: string | null }) => void; targetMessageId?: string | null; targetMessageSeq?: number; onTargetMessageHandled?: () => void; onInteract?: () => void;
    /** The open task's chat, which the page's controls name; others are chats in tabs beside it. */
    primary?: boolean; errorActions?: React.ReactNode; onRevealQuote: () => void; task: Task; runtime?: RuntimeStatus; reconnecting: boolean; onReconnect: () => void; skills: Skill[]; composer: ComposerDraft; answerDrafts: Map<string, Record<string, string>>; items: TimelineItem[]; loading: boolean; loadError: string; retry: () => void; requests: PendingRequest[]; refresh: () => void; onTaskSaved: (task: Task) => void; reportError: (e: unknown) => void; pause: () => void; pausing: boolean; openReview?: () => void; feedback?: React.ReactNode; connection?: React.ReactNode }) {
    const input = useRef<HTMLTextAreaElement>(null);
    const composerFormRef = useRef<HTMLFormElement>(null);
    const stashMenuId = useId();
    const lang = useLanguage();
    const reviewNotes = reviewDraft(task.id), notes = useReviewDraft(task.id);
    const [savingModel, setSavingModel] = useState(false);
    const [savingPermissions, setSavingPermissions] = useState(false);
    const { text: draft, sending } = useSyncExternalStore(composer.subscribe, composer.getSnapshot);
    const files = useAttachmentDraft(`papilot:files:task:${task.id}`);
    const browserResources = useBrowserResourceDraft(`papilot:browser-resources:task:${task.id}`);
    const pasted = usePastedTextDraft(`papilot:draft:pasted:${task.id}`);
    const stash = useComposerStash(`papilot:draft:stash:${task.id}`);
    const [skillMenuOpen, setSkillMenuOpen] = useState(false);
    const [stashMenuAnchor, setStashMenuAnchor] = useState<{
      readonly draft: string;
      readonly skillMenuOpen: boolean;
    } | null>(null);
    const [stashPulseKey, setStashPulseKey] = useState(0);
    const [scrolledUpForCollapse, setScrolledUpForCollapse] = useState(false);
    const [textareaHeight, setTextareaHeight] = useState(0);
    const [composerFocused, setComposerFocused] = useState(false);
    const [manuallyExpanded, setManuallyExpanded] = useState(false);
    useEffect(() => {
      setSkillMenuOpen(false);
      setStashMenuAnchor(null);
      setScrolledUpForCollapse(false);
      setTextareaHeight(0);
      setComposerFocused(false);
      setManuallyExpanded(false);
    }, [task.id]);
    // Match T3 useComposerStash: auto-close the stash drawer whenever the draft changes or "/" skill menu opens.
    if (stashMenuAnchor !== null) {
      if (stashMenuAnchor.draft !== draft) {
        setStashMenuAnchor(null);
      } else if (stashMenuAnchor.skillMenuOpen !== skillMenuOpen) {
        setStashMenuAnchor(skillMenuOpen ? null : { draft, skillMenuOpen });
      }
    }
    const stashMenuOpen =
      stashMenuAnchor !== null &&
      stashMenuAnchor.draft === draft &&
      !(stashMenuAnchor.skillMenuOpen !== skillMenuOpen && skillMenuOpen) &&
      stash.entries.length > 0;
    useEffect(() => {
      if (stashMenuAnchor !== null && stash.entries.length === 0) setStashMenuAnchor(null);
    }, [stashMenuAnchor, stash.entries.length]);
    const [skill, setSkill] = useState<Skill | null>(() => skills.find(item => item.id === browserStorage.getItem('papilot:draft-skill:' + task.id)) || null);
    const restoringSkill = useRef(browserStorage.getItem('papilot:draft-skill:' + task.id));
    useEffect(() => {
      const saved = skills.find(item => item.id === restoringSkill.current);
      if (saved) { restoringSkill.current = null; setSkill(saved); }
    }, [skills]);
    useEffect(() => { if (restoringSkill.current) return; if (skill) browserStorage.setItem('papilot:draft-skill:' + task.id, skill.id); else browserStorage.removeItem('papilot:draft-skill:' + task.id); }, [skill, task.id]);
    useEffect(() => setSkill(current => current ? skills.find(item => item.id === current.id) || null : null), [skills]);
    const panelRef = useRef<HTMLElement>(null);
    const historyRef = useRef<HTMLDivElement>(null);
    const threadRef = useRef<HTMLDivElement>(null);
    const scroller = useRef<HTMLDivElement>(null);
    const highlightOwner = useId();
    const [searchOpen, setSearchOpen] = useState(false);
    const [searchQuery, setSearchQuery] = useState('');
    const [searchIndex, setSearchIndex] = useState(0);
    const [searchTotal, setSearchTotal] = useState(0);
    const searchInputRef = useRef<HTMLInputElement>(null);
    const searchMatchesRef = useRef<ChatSearchMatch[]>([]);
    const searchIndexRef = useRef(0); searchIndexRef.current = searchIndex;
    const searchQueryRef = useRef(''); searchQueryRef.current = searchQuery;
    const searchOpenRef = useRef(false); searchOpenRef.current = searchOpen;
    const lastSearchQueryRef = useRef('');
    const returnFocusRef = useRef<HTMLElement | null>(null);
    const [chatSelection, setChatSelection] = useState<ChatSelection | null>(null);
    const draggingSelectionRef = useRef(false);
    const flashTimerRef = useRef<number | null>(null);
    const flashArticleRef = useRef<HTMLElement | null>(null);
    const revealFrameRef = useRef<number | null>(null);
    // A chat the author scrolled back through opens at the same place; one that
    // was following the latest messages opens at the end, as before.
    const place = 'chat:' + task.id, back = useRef(readPlace<number>(place));
    const shouldFollow = useRef(back.current === undefined);
    const jumpingUpRef = useRef(false);
    const jumpTimerRef = useRef<number | null>(null);
    const [following, setFollowing] = useState(back.current === undefined);
    const { unreadBoundaryId, settleAndDismiss } = useTaskVisitWatermark({ taskId: task.id, taskUpdatedAt: task.updatedAt, items, loading, nearBottom: following, suppressSettle: Boolean(targetMessageId), panelRef });
    // A hidden chat (the Review tab on a phone) has no size yet; it goes back when shown.
    const settled = useRef(false); settled.current = !loading && items.length > 0;
    function goBack() {
      const box = scroller.current, top = back.current;
      if (!box || top === undefined || !box.clientHeight) return;
      box.scrollTop = top;
      if (Math.abs(box.scrollTop - top) < 2 || settled.current) back.current = undefined;
    }
    useLayoutEffect(goBack, [items, requests, loading]);
    const noteResults = useNoteResults();
    useLayoutEffect(() => { if (noteResults?.selected) { back.current = undefined; shouldFollow.current = false; setFollowing(false); } }, [noteResults?.selected, noteResults?.reveal]);
    function clearJumpingUp() {
      jumpingUpRef.current = false;
      if (jumpTimerRef.current !== null) {
        viewOf(scroller.current).clearTimeout(jumpTimerRef.current);
        jumpTimerRef.current = null;
      }
    }
    useEffect(() => clearJumpingUp, [task.id]);
    function latest() { clearJumpingUp(); back.current = undefined; shouldFollow.current = true; setFollowing(true); setScrolledUpForCollapse(false); setManuallyExpanded(false); if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight; }
    const awaitingManual = task.status === 'waiting_input' && task.manualTurn?.status === 'awaiting_reply';
    const [manualExecutor, setManualExecutor] = useState<ManualExecutorPreview | null | undefined>(undefined);
    const [manualOverride, setManualOverride] = useState<{ agent: AgentId; model: string; effort: string } | null>(null);
    useEffect(() => {
      setManualOverride(null);
      if (!awaitingManual) setManualExecutor(undefined);
    }, [awaitingManual, task.id, task.manualTurn?.runId]);
    const localExecutorAgents = offeredAgents(runtimes).filter(id => !isManualAgent(id) && id !== 'collaboration');
    const readyLocalExecutor = localExecutorAgents.find(id => runtimes[id]?.connected && runtimes[id]?.authenticated);
    const fallbackManualExecutor = manualExecutor === null && readyLocalExecutor
      ? { agent: readyLocalExecutor, model: defaultOfferedModel(runtimes[readyLocalExecutor])?.id || '', effort: '' }
      : null;
    const effectiveManualExecutor = manualOverride ?? (manualExecutor ? { agent: manualExecutor.agent, model: manualExecutor.model || '', effort: manualExecutor.effort || '' } : fallbackManualExecutor);
    const queuedRuns = task.queuedRuns ?? [];
    useEffect(() => { if (shouldFollow.current && !searchOpenRef.current && !scroller.current?.querySelector(':popover-open')) latest(); }, [items, requests, awaitingManual, queuedRuns.length]);
    useEffect(() => {
      if (!scroller.current) return;
      // Made by the scroller's own window, which may be the chat's pop-out.
      const observer = new (viewOf(scroller.current) as typeof window).ResizeObserver(() => { if (back.current !== undefined) goBack(); else if (shouldFollow.current) latest(); });
      observer.observe(scroller.current); return () => observer.disconnect();
    }, []);
    const feedbackCount = task.mode === 'review' ? 0 : pendingReviewFeedback(task.review);
    const combinedDraftText = useMemo(() => joinDraftWithPastedText(draft, pasted.chunks), [draft, pasted.chunks]);
    const readyReview = reviewSubmission(notes, combinedDraftText, skill?.id);
    const emptyNotes = notes.notes.length - readyReview.notes.length;
    const manualRefreshKey = `${manualSettingsVersion}:${AGENT_IDS.map(id => `${id}:${runtimes[id]?.connected ? 1 : 0}${runtimes[id]?.authenticated ? 1 : 0}${runtimes[id]?.hidden ? 1 : 0}`).join(',')}`;
    const active = ACTIVE.includes(task.status), blocked = ['uncertain', 'deleting'].includes(task.status);
    const isRunning = !awaitingManual && (active || task.status === 'building');
    const followUpBehavior = useFollowUpBehavior();
    const sendKey = useSendKeyPreference();
    const isMac = isMacPlatform();
    const [editingQueued, setEditingQueued] = useState<QueuedRunSummary | null>(null);
    const [editingDraftText, setEditingDraftText] = useState('');
    const [busyQueuedRunId, setBusyQueuedRunId] = useState<string | null>(null);
    const [savingQueuedEdit, setSavingQueuedEdit] = useState(false);
    const alternateModifier = useAlternateModifier(isRunning && !editingQueued, isMac, sendKey, panelRef);
    const dispatchMode = resolveComposerDispatchMode({ running: isRunning, defaultBehavior: followUpBehavior, alternateModifier });
    const editingVersionRef = useRef(0);
    useEffect(() => {
      editingVersionRef.current++;
      setEditingQueued(null);
      setEditingDraftText('');
      setBusyQueuedRunId(null);
    }, [task.id]);
    useEffect(() => {
      if (!editingQueued) return;
      if (!queuedRuns.some(item => item.id === editingQueued.id)) {
        // Mirror T3 recoverQueuedMessageEdit: preserve modified edit into an empty draft, otherwise leave draft untouched.
        if (editingDraftText.trim() && editingDraftText.trim() !== editingQueued.text.trim() && !composer.text.trim()) {
          composer.edit(editingDraftText);
        }
        editingVersionRef.current++;
        setEditingQueued(null);
        setEditingDraftText('');
      }
    }, [editingQueued, editingDraftText, queuedRuns, composer]);
    function beginEditQueued(run: QueuedRunSummary) {
      if (!run.editable || savingQueuedEdit) return;
      editingVersionRef.current++;
      setEditingQueued(run);
      setEditingDraftText(run.text);
      viewOf(input.current).requestAnimationFrame(() => {
        const area = input.current;
        if (!area) return;
        area.focus();
        area.setSelectionRange(area.value.length, area.value.length);
      });
    }
    function cancelEditQueued() {
      if (!editingQueued || savingQueuedEdit) return;
      editingVersionRef.current++;
      setEditingQueued(null);
      setEditingDraftText('');
      viewOf(input.current).requestAnimationFrame(() => input.current?.focus());
    }
    function editLatestQueued() {
      if (editingQueued || savingQueuedEdit || busyQueuedRunId !== null || awaitingManual || blocked) return false;
      const latest = [...queuedRuns].reverse().find(item => item.editable);
      if (!latest) return false;
      beginEditQueued(latest);
      return true;
    }
    const allowPowerComposer = !awaitingManual && !editingQueued;
    const hasStashableDraft = allowPowerComposer && hasStashableContent({ text: draft, skillId: skill?.id, pasted: pasted.chunks });
    const tallDraft = allowPowerComposer && isTallComposerDraft({ text: draft, textareaHeight, pastedCount: pasted.chunks.length });
    const composerCollapsed = shouldAutoCollapseComposer({
      tallDraft: tallDraft && notes.notes.length === 0 && feedbackCount === 0,
      scrolledUp: scrolledUpForCollapse,
      focused: composerFocused,
      manuallyExpanded,
      stashMenuOpen,
      editingQueued: Boolean(editingQueued),
      awaitingManual,
    });
    const expandCollapsedComposer = useCallback(() => {
      setManuallyExpanded(true);
      viewOf(input.current).requestAnimationFrame(() => {
        const el = input.current;
        if (!el) return;
        el.focus({ preventScroll: true });
        el.setSelectionRange(el.value.length, el.value.length);
      });
    }, []);
    const closeStashMenu = useCallback(() => setStashMenuAnchor(null), []);
    function stashCurrentDraft() {
      if (!allowPowerComposer || sending || blocked) return;
      const currentPasted = pasted.draft.getSnapshot().chunks;
      const payload = { text: composer.text, skillId: skill?.id, pasted: currentPasted };
      if (!hasStashableContent(payload)) {
        if (stash.entries.length > 0) {
          setStashMenuAnchor(current => (current === null ? { draft: composer.text, skillMenuOpen } : null));
        }
        return;
      }
      const res = stash.store.stash(payload);
      if (res.full) {
        reportError(t('Stash is full ({max} drafts). Restore or delete one to make room.', { max: MAX_STASH_ENTRIES }));
        return;
      }
      if (!res.written) {
        reportError(t('Could not stash this draft.'));
        return;
      }
      composer.edit('');
      pasted.draft.clear();
      if (skill) setSkill(null);
      setStashMenuAnchor(null);
      setManuallyExpanded(false);
      setStashPulseKey(key => key + 1);
      viewOf(input.current).requestAnimationFrame(() => input.current?.focus({ preventScroll: true }));
    }
    const stashShortcutRef = useRef({
      allowPowerComposer,
      sending,
      blocked,
      primary,
      stashCurrentDraft,
    });
    stashShortcutRef.current = {
      allowPowerComposer,
      sending,
      blocked,
      primary,
      stashCurrentDraft,
    };
    useEffect(() => {
      const panel = panelRef.current;
      if (!panel) return;
      const view = viewOf(panel);
      const doc = panel.ownerDocument;
      const onKeyDown = (event: KeyboardEvent) => {
        const current = stashShortcutRef.current;
        if (!current.allowPowerComposer || current.sending || current.blocked) return;
        if (event.defaultPrevented || isImeComposing(event) || !isStashShortcut(event)) return;
        const target = event.target as Element | null;
        if (!target) return;
        if (doc.querySelector('dialog[open]') || target.closest?.('dialog[open], [role="dialog"], [role="alertdialog"]')) return;
        const inPanel = panel.contains(target);
        const onBody = current.primary && (target === doc.body || target === doc.documentElement);
        if (!inPanel && !onBody) return;
        if (
          inPanel &&
          target.closest?.('input, textarea, select, [contenteditable="true"]') &&
          !composerFormRef.current?.contains(target)
        ) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) current.stashCurrentDraft();
      };
      view.addEventListener('keydown', onKeyDown, true);
      return () => view.removeEventListener('keydown', onKeyDown, true);
    }, []);
    function restoreStashedDraft(entry: ComposerStashEntry) {
      if (!allowPowerComposer || sending || blocked) return;
      // Preserve a skill-only stash entry if that skill is currently unavailable.
      if (entry.skillId && !entry.text.trim() && !(entry.pasted?.length) && !skills.some(item => item.id === entry.skillId)) {
        reportError(t('Could not stash this draft.'));
        return;
      }
      const currentPasted = pasted.draft.getSnapshot().chunks;
      const currentPayload = { text: composer.text, skillId: skill?.id, pasted: currentPasted };
      const { restored, swapped, failed } = stash.store.restore(
        entry.id,
        hasStashableContent(currentPayload) ? currentPayload : undefined,
      );
      if (failed) {
        reportError(t('Could not stash this draft.'));
        return;
      }
      if (!restored) return;
      composer.edit(restored.text);
      pasted.draft.replaceAll(restored.pasted ?? []);
      if (restored.skillId) {
        setSkill(skills.find(item => item.id === restored.skillId) || null);
      } else if (skill) {
        setSkill(null);
      }
      setStashMenuAnchor(null);
      setManuallyExpanded(true);
      if (swapped) setStashPulseKey(key => key + 1);
      viewOf(input.current).requestAnimationFrame(() => {
        const el = input.current;
        if (!el) return;
        el.focus({ preventScroll: true });
        el.setSelectionRange(el.value.length, el.value.length);
      });
    }
    function deleteStashedDraft(entry: ComposerStashEntry) {
      stash.store.remove(entry.id);
      if (!stash.store.getSnapshot().entries.length) setStashMenuAnchor(null);
    }
    const hasComposerDraft = awaitingManual
      ? Boolean(draft.trim())
      : Boolean(draft.trim() || pasted.chunks.length || skill || files.files.length || browserResources.resources.length || readyReview.notes.length || readyReview.instructions.trim());
    const hasSendableContent = Boolean(hasComposerDraft || (!awaitingManual && feedbackCount));
    const canSend = editingQueued
      ? Boolean(editingDraftText.trim() || editingQueued.skill || editingQueued.attachments?.length)
      : hasSendableContent;
    function steerHeadQueued() {
      if (hasSendableContent || editingQueued || savingQueuedEdit || busyQueuedRunId !== null || awaitingManual || blocked) return false;
      const head = queuedRuns[0];
      if (!head) return false;
      void promoteQueued(head.id);
      return true;
    }
    async function promoteQueued(runId: string) {
      if (busyQueuedRunId !== null) return;
      setBusyQueuedRunId(runId);
      try {
        await api(`/tasks/${encodeURIComponent(task.id)}/queue/${encodeURIComponent(runId)}/promote`, {});
        refresh();
      } catch (e) { reportError(e); }
      finally { setBusyQueuedRunId(null); }
    }
    async function reorderQueued(runId: string, direction: 'up' | 'down') {
      if (busyQueuedRunId !== null) return;
      setBusyQueuedRunId(runId);
      try {
        await api(`/tasks/${encodeURIComponent(task.id)}/queue/${encodeURIComponent(runId)}/reorder`, { direction });
        refresh();
      } catch (e) { reportError(e); }
      finally { setBusyQueuedRunId(null); }
    }
    async function removeQueued(runId: string) {
      if (busyQueuedRunId !== null) return;
      setBusyQueuedRunId(runId);
      try {
        await api(`/tasks/${encodeURIComponent(task.id)}/queue/${encodeURIComponent(runId)}`, undefined, undefined, undefined, undefined, 'DELETE');
        if (editingQueued?.id === runId) {
          setEditingQueued(null);
          setEditingDraftText('');
        }
        refresh();
      } catch (e) { reportError(e); }
      finally { setBusyQueuedRunId(null); }
    }
    async function submit(submitOptions?: { alternate?: boolean }) {
      if (editingQueued) {
        if (savingQueuedEdit || blocked) return;
        const trimmed = editingDraftText.trim();
        if (!trimmed && !editingQueued.skill && !editingQueued.attachments?.length) return;
        const submittedVersion = editingVersionRef.current;
        setSavingQueuedEdit(true);
        let patched = false;
        try {
          const editedRunId = editingQueued.id;
          await api(`/tasks/${encodeURIComponent(task.id)}/queue/${encodeURIComponent(editedRunId)}`, { text: trimmed }, undefined, undefined, undefined, 'PATCH');
          patched = true;
          if (editingVersionRef.current === submittedVersion) {
            setEditingQueued(null);
            setEditingDraftText('');
          }
          if (submitOptions?.alternate && isRunning) {
            await api(`/tasks/${encodeURIComponent(task.id)}/queue/${encodeURIComponent(editedRunId)}/promote`, {});
          }
        } catch (e) { reportError(e); }
        finally {
          setSavingQueuedEdit(false);
          if (patched) refresh();
        }
        return;
      }
      if (savingPermissions || savingModel || composer.sending || ['uncertain', 'deleting'].includes(task.status) || task.preparation || (!awaitingManual && (files.draft.getSnapshot().blocked || browserResources.draft.getSnapshot().blocked))) return;
      if (isPlayground && canSend) { requestPlaygroundDownload(); return; }
      if (awaitingManual) {
        const chosenExecutor = manualOverride ?? fallbackManualExecutor;
        const executorPayload = chosenExecutor
          ? { agent: chosenExecutor.agent, ...(chosenExecutor.model ? { model: chosenExecutor.model } : {}), ...(chosenExecutor.effort ? { effort: chosenExecutor.effort } : {}) }
          : undefined;
        try {
          if (composer.text.trim()) onInteract?.();
          if (await composer.submit('draft', message => api('/tasks/' + task.id + '/manual-reply', { reply: message.text, requestKey: message.requestKey, ...(executorPayload ? { executor: executorPayload } : {}) }))) {
            settleAndDismiss();
            shouldFollow.current = true;
            refresh();
          }
        } catch (e) { reportError(e); }
        return;
      }
      const submittedPasted = pasted.draft.getSnapshot().chunks, attached = files.draft.getSnapshot().files, capturedResources = browserResources.draft.getSnapshot().resources, resourceInputs = browserResources.draft.toInputs();
      const pastedJoined = joinDraftWithPastedText('', submittedPasted);
      const pastedPart = pastedJoined.trim() ? pastedJoined.trimEnd() : '';
      const submitted = reviewSubmission(reviewNotes.getSnapshot(), joinDraftWithPastedText(composer.text, submittedPasted), skill?.id);
      const combinedInstructions = [pastedPart, submitted.instructions.trim()].filter(Boolean).join('\n\n');
      const source = !composer.text.trim() && !submittedPasted.length && !skill && !attached.length && !capturedResources.length && !submitted.notes.length && !submitted.instructions.trim() && feedbackCount ? 'feedback' : 'draft';
      const resolvedMode = resolveComposerDispatchMode({
        running: isRunning,
        defaultBehavior: followUpBehavior,
        alternateModifier: Boolean(submitOptions?.alternate),
      });
      const dispatch: FollowUpBehavior | undefined = resolvedMode === 'send' ? undefined : resolvedMode;
      if (canSend) onInteract?.();
      reviewNotes.setBusy(true);
      try {
        let sentText = '';
        if (await composer.submit(source, message => { sentText = message.text; return api('/tasks/' + task.id + '/messages', message); }, skill?.id, attached.map(file => file.id), submitted.notes.map(reviewNoteSummary), combinedInstructions, resourceInputs, dispatch)) {
          settleAndDismiss();
          if (source === 'draft' && sentText) composerHistory.record(sentText);
          reviewNotes.clear(submitted); pasted.draft.clear(submittedPasted); files.draft.clear(attached); browserResources.draft.clear(capturedResources); shouldFollow.current = true;
          if (skill) setSkill(current => current === skill ? null : current);
          refresh();
        }
      } catch (e) { reportError(e); }
      finally { reviewNotes.setBusy(false); }
    }
    const canAnnotateChat = task.mode !== 'review' && !awaitingManual && !blocked && !notes.busy;

    const clearSearchFallbackMarks = useCallback(() => {
      threadRef.current?.querySelectorAll<HTMLElement>('[data-chat-search-match]').forEach(el => {
        el.removeAttribute('data-chat-search-match');
      });
    }, []);

    const applySearchHighlights = useCallback((matches: ChatSearchMatch[], activeIdx: number) => {
      const threadEl = threadRef.current;
      clearSearchFallbackMarks();
      if (!threadEl || !matches.length) {
        clearChatHighlights(threadEl, highlightOwner, ['chat-search', 'chat-search-current']);
        return;
      }
      const activeMatch = matches[activeIdx];
      const otherRanges = matches.filter((_, idx) => idx !== activeIdx).map(match => match.range);
      const customOk = setChatHighlights(threadEl, highlightOwner, 'chat-search', otherRanges)
        && setChatHighlights(threadEl, highlightOwner, 'chat-search-current', activeMatch ? [activeMatch.range] : []);
      if (!customOk) {
        for (const match of matches) match.element.setAttribute('data-chat-search-match', 'hit');
        activeMatch?.element.setAttribute('data-chat-search-match', 'current');
      }
    }, [clearSearchFallbackMarks, highlightOwner]);

    const jumpToSearchMatch = useCallback((index: number, scroll = true) => {
      if (revealFrameRef.current !== null) {
        viewOf(threadRef.current).cancelAnimationFrame(revealFrameRef.current);
        revealFrameRef.current = null;
      }
      let matches = searchMatchesRef.current;
      if (!matches.length) {
        setSearchIndex(0);
        applySearchHighlights([], 0);
        return;
      }
      let wrapped = ((index % matches.length) + matches.length) % matches.length;
      let target = matches[wrapped];
      if (scroll) {
        back.current = undefined;
        shouldFollow.current = false;
        setFollowing(false);
        if (revealDetailsForRange(target.range) && threadRef.current && searchQueryRef.current.trim()) {
          const targetIndex = wrapped;
          const queryAtJump = searchQueryRef.current;
          const view = viewOf(threadRef.current);
          // Re-measure after React commits expanded folds (both Mermaid source & collapsed user bubbles).
          revealFrameRef.current = view.requestAnimationFrame(() => {
            revealFrameRef.current = null;
            const threadEl = threadRef.current;
            if (!threadEl || !searchOpenRef.current || searchQueryRef.current !== queryAtJump) return;
            const refreshed = findThreadMatches(threadEl, queryAtJump);
            searchMatchesRef.current = refreshed;
            setSearchTotal(refreshed.length);
            if (!refreshed.length) {
              setSearchIndex(0);
              applySearchHighlights([], 0);
              return;
            }
            const idx = ((targetIndex % refreshed.length) + refreshed.length) % refreshed.length;
            const nextTarget = refreshed[idx];
            setSearchIndex(idx);
            if (scroller.current) scrollRangeIntoView(scroller.current, nextTarget.range, nextTarget.element);
            applySearchHighlights(refreshed, idx);
          });
        }
        if (scroller.current) scrollRangeIntoView(scroller.current, target.range, target.element);
      }
      setSearchIndex(wrapped);
      applySearchHighlights(matches, wrapped);
    }, [applySearchHighlights]);

    const openSearch = useCallback(() => {
      const panel = panelRef.current;
      if (!panel) return;
      const doc = panel.ownerDocument, view = viewOf(panel);
      const activeEl = doc.activeElement;
      if (activeEl instanceof (view as typeof window).HTMLElement && !activeEl.closest('.chat-find')) {
        returnFocusRef.current = activeEl;
      }
      if (searchOpenRef.current && searchInputRef.current) {
        searchInputRef.current.focus({ preventScroll: true });
        searchInputRef.current.select();
        return;
      }
      setSearchOpen(true);
    }, []);

    const closeSearch = useCallback(() => {
      if (revealFrameRef.current !== null) {
        viewOf(threadRef.current).cancelAnimationFrame(revealFrameRef.current);
        revealFrameRef.current = null;
      }
      setSearchOpen(false);
      setSearchQuery('');
      setSearchTotal(0);
      setSearchIndex(0);
      lastSearchQueryRef.current = '';
      searchMatchesRef.current = [];
      clearSearchFallbackMarks();
      clearChatHighlights(threadRef.current, highlightOwner, ['chat-search', 'chat-search-current']);
      const restore = returnFocusRef.current;
      returnFocusRef.current = null;
      if (restore?.isConnected) restore.focus({ preventScroll: true });
      else input.current?.focus({ preventScroll: true });
    }, [clearSearchFallbackMarks, highlightOwner]);

    // Focus-scoped Cmd/Ctrl+F routing for this Chat panel (main window & pop-outs).
    useEffect(() => {
      const panel = panelRef.current;
      if (!panel) return;
      const doc = panel.ownerDocument;
      trackFindScope(doc);
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.defaultPrevented || !isFindShortcut(event)) return;
        if (!chatOwnsFind(panel, event)) return;
        event.preventDefault();
        openSearch();
      };
      doc.addEventListener('keydown', onKeyDown);
      return () => doc.removeEventListener('keydown', onKeyDown);
    }, [openSearch]);

    // Recompute non-destructive search matches when query or timeline items change.
    useEffect(() => {
      const threadEl = threadRef.current;
      if (!searchOpen || !searchQuery.trim() || !threadEl) {
        lastSearchQueryRef.current = searchOpen ? searchQuery : '';
        searchMatchesRef.current = [];
        setSearchTotal(0);
        setSearchIndex(0);
        clearSearchFallbackMarks();
        clearChatHighlights(threadEl, highlightOwner, ['chat-search', 'chat-search-current']);
        return;
      }
      const queryChanged = lastSearchQueryRef.current !== searchQuery;
      lastSearchQueryRef.current = searchQuery;
      const matches = findThreadMatches(threadEl, searchQuery);
      searchMatchesRef.current = matches;
      setSearchTotal(matches.length);
      if (!matches.length) {
        setSearchIndex(0);
        applySearchHighlights([], 0);
        return;
      }
      const nextIndex = queryChanged ? 0 : Math.min(searchIndexRef.current, matches.length - 1);
      jumpToSearchMatch(nextIndex, queryChanged);
    }, [searchOpen, searchQuery, items, applySearchHighlights, clearSearchFallbackMarks, highlightOwner, jumpToSearchMatch]);

    const revealChatTarget = useCallback((target: Pick<NoteSummary, 'chat' | 'quote'>) => {
      const threadEl = threadRef.current;
      const box = scroller.current;
      if (!threadEl || !box || !target.chat) return;
      const { range, article } = resolveChatAnnotationRange(threadEl, target);
      if (!range && !article) return;
      back.current = undefined;
      shouldFollow.current = false;
      setFollowing(false);
      if (range) {
        revealDetailsForRange(range);
        scrollRangeIntoView(box, range, article);
      } else if (article) {
        const reduced = viewOf(box).matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
        article.scrollIntoView({ block: 'center', behavior: reduced ? 'instant' : 'smooth' });
      }
      const view = viewOf(threadEl);
      if (flashTimerRef.current !== null) view.clearTimeout(flashTimerRef.current);
      if (flashArticleRef.current) flashArticleRef.current.removeAttribute('data-chat-reveal');
      if (range) setChatHighlights(threadEl, highlightOwner, 'chat-annotation-flash', [range]);
      if (article) {
        article.setAttribute('data-chat-reveal', 'true');
        flashArticleRef.current = article;
      }
      flashTimerRef.current = view.setTimeout(() => {
        flashTimerRef.current = null;
        clearChatHighlights(threadRef.current, highlightOwner, ['chat-annotation-flash']);
        if (flashArticleRef.current) {
          flashArticleRef.current.removeAttribute('data-chat-reveal');
          flashArticleRef.current = null;
        }
      }, 1500);
    }, [highlightOwner]);

    // Reveal a chat annotation when clicked in ReviewDraftCards (works in main & pop-out windows).
    useEffect(() => {
      const focus = notes.reveal;
      if (!focus?.note.chat) return;
      revealChatTarget(focus.note);
      reviewNotes.clearReveal();
    }, [notes.reveal, revealChatTarget, reviewNotes]);

    // Keep excerpts of pending chat draft annotations highlighted in the thread.
    useEffect(() => {
      const threadEl = threadRef.current;
      if (!threadEl) return;
      threadEl.querySelectorAll<HTMLElement>('[data-chat-annotated]').forEach(el => {
        el.removeAttribute('data-chat-annotated');
      });
      const chatNotes = notes.notes.filter(note => Boolean(note.chat));
      if (!chatNotes.length) {
        clearChatHighlights(threadEl, highlightOwner, ['chat-annotation']);
        return;
      }
      const ranges: Range[] = [];
      const articles = new Set<HTMLElement>();
      for (const note of chatNotes) {
        const resolved = resolveChatAnnotationRange(threadEl, note);
        if (resolved.range) ranges.push(resolved.range);
        if (resolved.article) articles.add(resolved.article);
      }
      const customOk = setChatHighlights(threadEl, highlightOwner, 'chat-annotation', ranges);
      if (!customOk) {
        for (const article of articles) article.setAttribute('data-chat-annotated', 'true');
      }
    }, [notes.notes, items, highlightOwner]);

    // Track text selection inside chat messages to show the floating Annotate pill.
    useEffect(() => {
      const threadEl = threadRef.current;
      const historyEl = historyRef.current;
      if (!canAnnotateChat || !threadEl || !historyEl) {
        setChatSelection(null);
        return;
      }
      const doc = threadEl.ownerDocument;
      const view = viewOf(threadEl);
      let frame = 0;

      const update = () => {
        setChatSelection(readMessageSelection(threadEl));
      };
      const schedule = () => {
        view.cancelAnimationFrame(frame);
        frame = view.requestAnimationFrame(update);
      };
      const onThreadPointerDown = (event: PointerEvent) => {
        if (event.button !== 0) return;
        draggingSelectionRef.current = true;
        setChatSelection(null);
      };
      const onDocPointerDown = (event: PointerEvent) => {
        const target = event.target as Node | null;
        if (target && historyEl.contains(target)) return;
        setChatSelection(null);
      };
      const onDocPointerUp = () => {
        if (!draggingSelectionRef.current) return;
        draggingSelectionRef.current = false;
        schedule();
      };
      const onSelectionChange = () => {
        if (!draggingSelectionRef.current) schedule();
      };

      threadEl.addEventListener('pointerdown', onThreadPointerDown);
      threadEl.addEventListener('keyup', schedule);
      doc.addEventListener('pointerdown', onDocPointerDown, true);
      doc.addEventListener('pointerup', onDocPointerUp);
      doc.addEventListener('pointercancel', onDocPointerUp);
      doc.addEventListener('selectionchange', onSelectionChange);
      return () => {
        view.cancelAnimationFrame(frame);
        draggingSelectionRef.current = false;
        threadEl.removeEventListener('pointerdown', onThreadPointerDown);
        threadEl.removeEventListener('keyup', schedule);
        doc.removeEventListener('pointerdown', onDocPointerDown, true);
        doc.removeEventListener('pointerup', onDocPointerUp);
        doc.removeEventListener('pointercancel', onDocPointerUp);
        doc.removeEventListener('selectionchange', onSelectionChange);
      };
    }, [canAnnotateChat]);

    // Clear all highlights and timers when this chat panel unmounts or moves windows.
    useEffect(() => {
      const threadEl = threadRef.current;
      return () => {
        if (flashTimerRef.current !== null) viewOf(threadEl).clearTimeout(flashTimerRef.current);
        if (revealFrameRef.current !== null) viewOf(threadEl).cancelAnimationFrame(revealFrameRef.current);
        clearChatHighlights(threadEl, highlightOwner);
      };
    }, [highlightOwner]);

    const [editingMessageItem, setEditingMessageItem] = useState<TimelineItem | null>(null);
    const [forkingFromEdit, setForkingFromEdit] = useState(false);
    const [editForkError, setEditForkError] = useState('');
    useEffect(() => {
      setEditingMessageItem(null);
      setForkingFromEdit(false);
      setEditForkError('');
    }, [task.id]);

    const latestCallbacksRef = useRef({
      onInteract,
      onForkedTask,
      onOpenTask,
      refresh,
      reportError,
      onTargetMessageHandled,
    });
    latestCallbacksRef.current = {
      onInteract,
      onForkedTask,
      onOpenTask,
      refresh,
      reportError,
      onTargetMessageHandled,
    };
    const activeTaskIdRef = useRef(task.id);
    activeTaskIdRef.current = task.id;
    const mountedRef = useRef(true);
    useEffect(() => {
      mountedRef.current = true;
      return () => { mountedRef.current = false; };
    }, []);
    const forkRequestIdsRef = useRef(new Map<string, string>());
    useEffect(() => { forkRequestIdsRef.current.clear(); }, [task.id]);
    const stableForkId = (key: string) => {
      let id = forkRequestIdsRef.current.get(key);
      if (!id) {
        id = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `fork-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
        forkRequestIdsRef.current.set(key, id);
      }
      return id;
    };

    const handleReplyToResponse = useCallback((item: TimelineItem, speaker: string) => {
      const threadEl = threadRef.current;
      let renderedPlainText: string | undefined;
      if (threadEl) {
        const article = Array.from(threadEl.querySelectorAll<HTMLElement>('.message[data-item-id]'))
          .find(el => el.dataset.itemId === item.id);
        const body = article?.querySelector<HTMLElement>('.message-body');
        if (body) {
          renderedPlainText = collectMessageTextNodes(body).map(node => node.data).join('');
        }
      }
      const mark = buildReplyToResponseMark(item, speaker, renderedPlainText);
      if (!mark) return;
      reviewNotes.add(mark, true);
      latestCallbacksRef.current.onInteract?.();
    }, [reviewNotes]);

    const canForkTask = !isPlayground && !blocked && !task.preparation && task.mode !== 'citations' && task.mode !== 'review';
    const editDisabled = isRunning || blocked || Boolean(task.preparation) || awaitingManual;

    const handleForkFromResponse = useCallback(async (item: TimelineItem) => {
      if (!canForkTask) return;
      const sourceTaskId = task.id;
      const forkKey = `item:${item.id}`;
      latestCallbacksRef.current.onInteract?.();
      try {
        const forked = await api<Task>(
          `/tasks/${encodeURIComponent(sourceTaskId)}/fork`,
          buildForkRequestPayload({ itemId: item.id, taskTitle: task.title, id: stableForkId(forkKey) }),
        );
        forkRequestIdsRef.current.delete(forkKey);
        if (!mountedRef.current || activeTaskIdRef.current !== sourceTaskId) {
          latestCallbacksRef.current.refresh();
          return;
        }
        if (latestCallbacksRef.current.onForkedTask) latestCallbacksRef.current.onForkedTask(forked);
        else { latestCallbacksRef.current.refresh(); latestCallbacksRef.current.onOpenTask(forked.id); }
      } catch (e) {
        latestCallbacksRef.current.reportError(e);
      }
    }, [canForkTask, task.id, task.title]);

    const handleBeginEditMessage = useCallback((item: TimelineItem) => {
      if (editDisabled) return;
      setEditForkError('');
      setEditingMessageItem(item);
    }, [editDisabled]);

    const handleEditInComposer = useCallback(() => {
      const item = editingMessageItem;
      if (!item) return;
      const { text, skillId } = extractEditableUserPrompt(item);
      if (editingQueued) {
        editingVersionRef.current++;
        setEditingQueued(null);
        setEditingDraftText('');
      } else {
        // Automatically preserve any unsent draft or pasted chips in Stash so
        // reusing an earlier prompt never silently destroys author work.
        const currentPasted = pasted.draft.getSnapshot().chunks;
        const currentPayload = { text: composer.text, skillId: skill?.id, pasted: currentPasted };
        if (hasStashableContent(currentPayload) && (composer.text !== text || currentPasted.length > 0)) {
          const stashed = stash.store.stash(currentPayload);
          if (!stashed.written) {
            const msg = stashed.full
              ? t('Stash is full ({max} drafts). Restore or delete one to make room.', { max: MAX_STASH_ENTRIES })
              : t('Could not stash this draft.');
            setEditForkError(msg);
            reportError(msg);
            return;
          }
          setStashPulseKey(key => key + 1);
        }
      }
      composer.edit(text);
      pasted.draft.clear();
      setSkill(skillId ? (skills.find(candidate => candidate.id === skillId) ?? null) : null);
      setManuallyExpanded(true);
      setStashMenuAnchor(null);
      setEditingMessageItem(null);
      setEditForkError('');
      latestCallbacksRef.current.onInteract?.();
      viewOf(input.current).requestAnimationFrame(() => {
        const area = input.current;
        if (!area) return;
        area.focus({ preventScroll: true });
        area.setSelectionRange(area.value.length, area.value.length);
      });
    }, [composer, editingMessageItem, editingQueued, pasted.draft, reportError, skill?.id, skills, stash.store]);

    const handleForkBeforeMessage = useCallback(async () => {
      const item = editingMessageItem;
      if (!item || !canForkTask || forkingFromEdit) return;
      const sourceTaskId = task.id;
      const forkKey = `before:${item.id}`;
      const prefill = extractEditableUserPrompt(item);
      setForkingFromEdit(true);
      setEditForkError('');
      try {
        const forked = await api<Task>(
          `/tasks/${encodeURIComponent(sourceTaskId)}/fork`,
          buildForkRequestPayload({ beforeItemId: item.id, taskTitle: task.title, id: stableForkId(forkKey) }),
        );
        forkRequestIdsRef.current.delete(forkKey);
        if (!mountedRef.current || activeTaskIdRef.current !== sourceTaskId) {
          latestCallbacksRef.current.refresh();
          return;
        }
        setEditingMessageItem(null);
        if (latestCallbacksRef.current.onForkedTask) latestCallbacksRef.current.onForkedTask(forked, prefill);
        else { latestCallbacksRef.current.refresh(); latestCallbacksRef.current.onOpenTask(forked.id); }
      } catch (e) {
        if (mountedRef.current) setEditForkError(errorText(e instanceof Error ? e.message : String(e)));
      } finally {
        if (mountedRef.current) setForkingFromEdit(false);
      }
    }, [canForkTask, editingMessageItem, forkingFromEdit, task.id, task.title]);

    // Deep-link `#task=<taskId>&msg=<itemId>` scroll and highlight pulse.
    useEffect(() => {
      if (!targetMessageId || loading) return;
      const threadEl = threadRef.current;
      const box = scroller.current;
      if (!threadEl || !box) return;
      const article = Array.from(threadEl.querySelectorAll<HTMLElement>('.message[data-item-id]'))
        .find(el => el.dataset.itemId === targetMessageId) ?? null;
      if (!article) {
        latestCallbacksRef.current.onTargetMessageHandled?.();
        return;
      }
      back.current = undefined;
      shouldFollow.current = false;
      setFollowing(false);
      clearJumpingUp();
      const view = viewOf(box);
      const reduced = view.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
      const boxRect = box.getBoundingClientRect();
      const targetRect = article.getBoundingClientRect();
      const maxTop = Math.max(0, box.scrollHeight - box.clientHeight);
      const nextTop = Math.max(0, Math.min(maxTop, box.scrollTop + (targetRect.top - boxRect.top) - box.clientHeight / 3));
      box.scrollTo({ top: nextTop, behavior: reduced ? 'instant' : 'smooth' });
      if (flashTimerRef.current !== null) view.clearTimeout(flashTimerRef.current);
      if (flashArticleRef.current) flashArticleRef.current.removeAttribute('data-chat-reveal');
      article.setAttribute('data-chat-reveal', 'true');
      flashArticleRef.current = article;
      flashTimerRef.current = view.setTimeout(() => {
        flashTimerRef.current = null;
        if (flashArticleRef.current) {
          flashArticleRef.current.removeAttribute('data-chat-reveal');
          flashArticleRef.current = null;
        }
      }, 1500);
      latestCallbacksRef.current.onTargetMessageHandled?.();
    }, [targetMessageId, targetMessageSeq, items, loading]);

    const annotateSelection = useCallback((sel: ChatSelection) => {
      reviewNotes.add({
        strip: `chat:${sel.itemId}`,
        round: 0,
        where: `Chat · ${sel.speaker}`,
        quote: sel.quote,
        rects: [],
        region: false,
        chat: {
          itemId: sel.itemId,
          speaker: sel.speaker,
          createdAt: sel.createdAt,
          startOffset: sel.startOffset,
          endOffset: sel.endOffset,
        },
      }, true);
      panelRef.current?.ownerDocument.getSelection()?.removeAllRanges();
      setChatSelection(null);
      onInteract?.();
    }, [onInteract, reviewNotes]);
    // The draft re-renders this panel on every keystroke; the same elements let
    // React skip the conversation until its items change.
    const agent = agentName(task), activeAgent = workingAgentName(task), review = task.mode === 'review', root = task.worktree;
    const taskPrompts = useMemo(() => taskPromptHistory(items), [items]);
    const minimapItems = useMemo(() => deriveTimelineMinimapItems(items, {
      reviewMode: review,
      labels: {
        notes: t('PDF annotations'),
        chatAnnotations: t('Chat annotations'),
        buildFailed: t('Build failed'),
        reviewFeedback: t('Review feedback'),
        userMessage: t('User message'),
      },
    }), [items, review, lang]);
    const hasMinimap = minimapItems.length >= TIMELINE_MINIMAP_MIN_ITEMS;
    const jumpToTurn = useCallback((item: TimelineMinimapItem) => {
      const box = scroller.current;
      const threadEl = threadRef.current;
      if (!box || !threadEl) return;
      const target = threadEl.querySelector<HTMLElement>(`.message.user[data-item-id="${CSS.escape(item.id)}"]`);
      if (!target) return;
      const boxRect = box.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      const maxTop = Math.max(0, box.scrollHeight - box.clientHeight);
      const nextTop = Math.max(0, Math.min(maxTop, box.scrollTop + (targetRect.top - boxRect.top) - TIMELINE_MINIMAP_TARGET_OFFSET));
      back.current = undefined;
      const distFromBottom = Math.max(0, box.scrollHeight - nextTop - box.clientHeight);
      const nearEnd = distFromBottom < 90;
      const reduced = viewOf(box).matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
      clearJumpingUp();
      if (!nearEnd && !reduced && Math.abs(box.scrollTop - nextTop) > 1) {
        jumpingUpRef.current = true;
        jumpTimerRef.current = viewOf(box).setTimeout(() => {
          jumpingUpRef.current = false;
          jumpTimerRef.current = null;
        }, 800);
      }
      shouldFollow.current = nearEnd;
      setFollowing(nearEnd);
      setScrolledUpForCollapse(distFromBottom >= COLLAPSE_MIN_SCROLL_UP_PX);
      if (nearEnd) setManuallyExpanded(false);
      savePlace(place, nearEnd ? undefined : Math.round(nextTop));
      box.scrollTo({ top: nextTop, behavior: reduced ? 'instant' : 'smooth' });
    }, [place]);
    const thread = useMemo(() => {
      // Collaboration workers' steps belong under their delegation, not in the thread.
      const steps = new Map<string, TimelineItem[]>(), lines = new Set(items.map(item => item.id));
      const nested = (item: TimelineItem) => Boolean(item.parent && lines.has(item.parent));
      for (const item of items) if (nested(item)) { const list = steps.get(item.parent!); if (list) list.push(item); else steps.set(item.parent!, [item]); }
      const entries = timelineEntries(visibleTimeline(items).filter(item => item.type !== 'reviewOutput' && !nested(item)).map(item => review && item.type === 'assistant' ? { ...item, text: aiReviewSummary(item.text) } : item));
      const rowFlags = computeMessageRowFlags(entries);
      return entries.flatMap((entry, index, all) => {
        const flags = rowFlags[index];
        const childSteps = steps.get(entry[0].id);
        const hasNested = Boolean(childSteps?.some(child => steps.has(child.id)));
        const hasDispatch = entry.some(item => workflowKind(item) === 'workflow_route');
        let turnUserId: string | undefined;
        if (hasDispatch) {
          for (let i = index - 1; i >= 0; i--) {
            if (all[i][0].type === 'user') { turnUserId = all[i][0].id; break; }
          }
        }
        const next = all[index + 1];
        const nextItem = next?.[0];
        const isSingleMessage = entry.length === 1 && (entry[0].type === 'user' || entry[0].type === 'assistant' || (isPlayground && entry[0].type === 'demo-progress'));
        const entryTurn = turnOf(entry[entry.length - 1]);
        const nextAssistantCreatedAt =
          !isSingleMessage &&
          nextItem &&
          nextItem.type === 'assistant' &&
          (!entryTurn || !turnOf(nextItem) || turnOf(nextItem) === entryTurn)
            ? nextItem.createdAt
            : undefined;
        const shown = hasDispatch
          ? <Fragment key={entry[0].id}>
              <CollaborationDispatchCard
                items={entry}
                steps={steps}
                turnUserId={turnUserId}
                renderItem={item => {
                  const itemSteps = steps.get(item.id);
                  const itemNested = Boolean(itemSteps?.some(child => steps.has(child.id)));
                  return <TimelineEntry key={item.id} item={item} agent={agent} root={root} pages={false} steps={itemSteps} allSteps={itemNested ? steps : undefined}/>;
                }}
              />
              <PageStrip items={entry}/>
            </Fragment>
          : entry.length > 1
            ? <ToolGroup key={entry[0].id} items={entry} agent={agent} root={root} steps={steps} nextAssistantCreatedAt={nextAssistantCreatedAt}/>
            : <TimelineEntry
                key={entry[0].id}
                item={entry[0]}
                agent={agent}
                root={root}
                steps={childSteps}
                allSteps={hasNested ? steps : undefined}
                nextAssistantCreatedAt={nextAssistantCreatedAt}
                standalone={!isSingleMessage}
                onRevealChat={revealChatTarget}
                groupedWithPrevious={flags.groupedWithPrevious}
                groupedWithNext={flags.groupedWithNext}
                continuesSteer={flags.continuesSteer}
                isLatestAssistant={flags.isLatestAssistant}
                editDisabled={editDisabled}
                onEditMessage={handleBeginEditMessage}
                canReply={canAnnotateChat}
                onReplyToResponse={handleReplyToResponse}
                canFork={canForkTask}
                onForkFromResponse={handleForkFromResponse}
              />;
        const withDivider = unreadBoundaryId && entry.length === 1 && entry[0].id === unreadBoundaryId
          ? [<VisitWatermarkDivider key={`visit-watermark:${entry[0].id}`}/>, shown]
          : [shown];
        // A finished turn that changed files ends with where it changed the paper.
        const turn = turnOf(entry[0]);
        if (!turn || (next && (next[0].type !== 'user' && turnOf(next[0]) === turn)) || (!next && active)) return withDivider;
        const edits = all.filter(other => turnOf(other[0]) === turn).flat().filter(item => (item.type === 'files' || (item.type === 'tool' && (item.text.startsWith('workflow_delegate') || item.text.startsWith('workflow_race')))) && item.changes?.length);
        return edits.length ? [...withDivider, <ChangeSummary key={turn + ':changes'} items={edits}/>] : withDivider;
      });
    }, [items, review, agent, root, active, revealChatTarget, unreadBoundaryId, editDisabled, handleBeginEditMessage, canAnnotateChat, handleReplyToResponse, canForkTask, handleForkFromResponse]);
    const showStopOnly = active && !awaitingManual && !hasSendableContent && !editingQueued && !sending;
    const showStopBesideSubmit = active && !awaitingManual && !showStopOnly && (pausing || (!hasComposerDraft && !editingQueued && !sending && Boolean(feedbackCount)));
    const submitIcon = editingQueued ? 'check' : dispatchMode === 'queue' ? 'listPlus' : dispatchMode === 'steer' ? 'cornerUpRight' : 'arrowUp';
    const submitAriaLabel = editingQueued
      ? t('Update queued message')
      : awaitingManual
        ? t('Send reply to local agent')
        : dispatchMode === 'queue'
          ? t('Queue message')
          : dispatchMode === 'steer'
            ? t('Steer message')
            : t('Send instructions');
    const submitTitle = editingQueued
      ? t('Update queued message')
      : isRunning
        ? (followUpBehavior === 'queue'
          ? (sendKey === 'mod-enter'
            ? (isMac ? t('Click to queue · ⇧⌘Enter or ⌘-click to steer') : t('Click to queue · Shift+Ctrl+Enter or Ctrl-click to steer'))
            : (isMac ? t('Click to queue · ⌘Enter or ⌘-click to steer') : t('Click to queue · Ctrl+Enter or Ctrl-click to steer')))
          : (sendKey === 'mod-enter'
            ? (isMac ? t('Click to steer · ⇧⌘Enter or ⌘-click to queue') : t('Click to steer · Shift+Ctrl+Enter or Ctrl-click to queue'))
            : (isMac ? t('Click to steer · ⌘Enter or ⌘-click to queue') : t('Click to steer · Ctrl+Enter or Ctrl-click to queue'))))
        : (sendKey === 'mod-enter'
          ? (isMac ? t('Send (⌘Enter) · New line (Enter)') : t('Send (Ctrl+Enter) · New line (Enter)'))
          : t('Send (Enter) · New line (Shift+Enter)'));
    const hint = task.status === 'deleting' ? t('This task is being deleted') : task.status === 'uncertain' ? t('Check task status before sending') : task.preparation ? t('Send more instructions once the task has started.') : sending ? t('Sending…')
      : awaitingManual ? (effectiveManualExecutor ? t('Sending asks {agent} to apply the edits in this task.', { agent: agentLabel(effectiveManualExecutor.agent) }) : manualExecutor === null ? t('Connect a local agent in Settings → Agents to apply replies.') : '')
      : emptyNotes ? canSend ? tn(emptyNotes, '{n} empty comment will stay in drafts', '{n} empty comments will stay in drafts') : t('Write a comment or message to send.') : '';
    const editingSkill: Skill | null = editingQueued?.skill
      ? { id: editingQueued.skill.id, name: editingQueued.skill.name, ...(editingQueued.skill.icon ? { icon: editingQueued.skill.icon } : {}), description: '', hint: '', source: 'builtin' }
      : null;
    const primaryComposerAction = showStopOnly ? (
      <button type="button" className="send-button stop stop-active" aria-label={t('Pause task')} title={t('Pause {agent}', { agent: activeAgent })} disabled={pausing} aria-busy={pausing} onPointerDown={preventPointerFocus} onClick={pause}><Icon name="stop" size={18}/></button>
    ) : (
      <>
        <button
          aria-label={submitAriaLabel}
          title={submitTitle}
          data-dispatch-mode={editingQueued ? 'edit' : dispatchMode}
          disabled={editingQueued ? (!canSend || savingQueuedEdit || blocked) : (!canSend || (!awaitingManual && (files.blocked || browserResources.blocked)) || sending || savingModel || savingPermissions || blocked || Boolean(task.preparation))}
          className="send-button"
          type="submit"
          onPointerDown={preventPointerFocus}
          onClick={event => {
            event.preventDefault();
            void submit({ alternate: isAlternateDispatchModifier(event.nativeEvent, isMac) });
          }}
        >
          <Icon name={submitIcon} size={editingQueued || isRunning ? 15 : 18}/>
        </button>
        {showStopBesideSubmit && (
          <button type="button" className="send-button stop stop-active" aria-label={t('Pause task')} title={t('Pause {agent}', { agent: activeAgent })} disabled={pausing} aria-busy={pausing} onPointerDown={preventPointerFocus} onClick={pause}><Icon name="stop" size={18}/></button>
        )}
      </>
    );
    // The chat's tab, among the side panels' (panel-groups.tsx), names it.
    return <ImageLightboxScopeProvider taskId={task.id}><section ref={panelRef} id={primary ? 'conversation-panel' : undefined} className="activity-panel" aria-label={t('{agent} conversation', { agent: agentName(task) })}>
      <div ref={historyRef} className={hasMinimap ? 'conversation-history has-minimap' : 'conversation-history'}>
        {searchOpen && <ChatFind inputRef={searchInputRef} query={searchQuery} matches={{ current: searchTotal ? searchIndex + 1 : 0, total: searchTotal }} onQuery={setSearchQuery} onNext={previous => jumpToSearchMatch(searchIndex + (previous ? -1 : 1))} onClose={closeSearch}/>}
        <div className="messages" ref={scroller} onWheel={clearJumpingUp} onPointerDown={clearJumpingUp} onScroll={() => { if (scroller.current && back.current === undefined) { const el = scroller.current; const distFromBottom = Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight); const nearEnd = distFromBottom < 140; if (jumpingUpRef.current) { if (!nearEnd) clearJumpingUp(); else return; } shouldFollow.current = nearEnd; setFollowing(nearEnd); setScrolledUpForCollapse(distFromBottom >= COLLAPSE_MIN_SCROLL_UP_PX); if (nearEnd) setManuallyExpanded(false); savePlace(place, nearEnd ? undefined : Math.round(el.scrollTop)); } }}><div ref={threadRef} className="thread">
        {loading && <p className="muted" role="status">{t('Loading conversation…')}</p>}
        {loadError && <div className="conversation-error" role="alert"><p>{loadError}</p><button className="button secondary compact" onClick={retry}>{t('Retry conversation')}</button></div>}
        {relatedTasks.map(related => {
          const isParent = related.id === task.restart?.taskId;
          const isFork = isParent ? task.restart?.kind === 'fork' : related.restart?.kind === 'fork';
          const label = isParent
            ? (isFork ? t('Forked from') : t('Restarted from'))
            : (isFork ? t('Forked task') : t('Replacement task'));
          return <p className="restart-link" key={related.id}>{label}: <button type="button" onClick={() => onOpenTask(related.id)}>{related.title}</button></p>;
        })}
        {thread}
        {awaitingManual && <ManualTurnCard key={task.manualTurn!.runId} taskId={task.id} runId={task.manualTurn!.runId} api={api} refreshKey={manualRefreshKey} onExecutor={setManualExecutor}/>}
        {requests.map(r => <RequestCard key={r.id} request={r} agent={activeAgent} answerDrafts={answerDrafts} onDone={refresh} onInteract={onInteract}/>)}
        {task.status === 'running' && <WorkingStatus agent={activeAgent} items={items} task={task} root={root}/>}
        {!awaitingManual && (
          <QueuedRunsControl
            queuedRuns={queuedRuns}
            isRunning={isRunning}
            isMac={isMac}
            editingRunId={editingQueued?.id ?? null}
            busyRunId={busyQueuedRunId}
            disabled={blocked || savingQueuedEdit}
            onPromote={runId => void promoteQueued(runId)}
            onEdit={beginEditQueued}
            onCancelEdit={cancelEditQueued}
            onReorder={(runId, direction) => void reorderQueued(runId, direction)}
            onRemove={runId => void removeQueued(runId)}
          />
        )}
        {task.status === 'queued' && <p className="muted">{t('Task saved. Waiting for an available {agent} session.', { agent: agentName(task) })}</p>}
        {task.status === 'preparing' && <p className="muted" role="status">{preparingLabel(task)}</p>}
        {openReview && task.status === 'reviewing' && task.review?.counts?.pending ? <div className="review-ready"><Icon name="paper" size={16}/><span>{tn(task.review.counts.pending, '{n} change to review', '{n} changes to review')}</span><button className="button secondary compact" onClick={openReview}>{t('Open review')}</button></div> : null}
        {feedback}
        {task.error && <div className="task-error"><Icon name="alert" size={16}/><div><strong>{t('This step needs attention')}</strong><p>{errorText(task.error)}</p>{errorActions}</div></div>}
      </div></div>{hasMinimap && <TimelineMinimap items={minimapItems} scrollerRef={scroller} threadRef={threadRef} onJump={jumpToTurn}/>}{items.length > 0 && !searchOpen && <button type="button" className="icon-button chat-find-trigger" aria-label={t('Find in chat')} title={t('Find in chat')} onClick={openSearch}><Icon name="search" size={15}/></button>}{canAnnotateChat && <ChatSelectionAction selection={chatSelection} host={historyRef.current} scroller={scroller.current} onAnnotate={annotateSelection}/>}{!following && <button className="jump-latest" onClick={latest}><Icon name="arrowDown" size={14}/>{t('Latest messages')}</button>}</div>
      <div className="composer-wrap">
        {connection}
        <div className="composer-shell">
        {allowPowerComposer && stash.entries.length > 0 && (
          stashMenuOpen ? (
            <ComposerStashMenu
              id={stashMenuId}
              entries={stash.entries}
              skills={skills}
              hasCurrentDraft={hasStashableDraft}
              composerFormRef={composerFormRef}
              inputRef={input}
              onRestore={restoreStashedDraft}
              onDelete={deleteStashedDraft}
              onClose={closeStashMenu}
            />
          ) : (
            <ComposerStashBadge
              count={stash.entries.length}
              menuOpen={false}
              menuId={stashMenuId}
              pulseKey={stashPulseKey}
              onToggleMenu={() => setStashMenuAnchor({ draft, skillMenuOpen })}
            />
          )
        )}
        <Composer
          formRef={composerFormRef}
          editingQueued={Boolean(editingQueued)}
          onCancelEdit={cancelEditQueued}
          onEditLatestQueued={editLatestQueued}
          onSteerHeadQueued={steerHeadQueued}
          pasted={allowPowerComposer ? pasted.draft : undefined}
          collapsed={composerCollapsed}
          collapsedContent={composerCollapsed ? (
            <CollapsedComposerPromptPreview
              text={draft}
              skill={skill}
              pastedCount={pasted.chunks.length}
              attachmentCount={files.files.length}
              onExpand={expandCollapsedComposer}
              action={primaryComposerAction}
            />
          ) : undefined}
          onTextareaHeight={setTextareaHeight}
          onFocusChange={setComposerFocused}
          onSkillMenuOpenChange={setSkillMenuOpen}
          reviewContent={editingQueued ? (editingQueued.attachments?.length ? <MessageAttachments files={editingQueued.attachments}/> : undefined) : awaitingManual ? undefined : <ReviewDraftCards task={task} feedbackCount={feedbackCount} onReveal={onRevealQuote} onRevealChat={revealChatTarget} onInteract={onInteract}/>}
          attachments={task.mode === 'review' || awaitingManual || editingQueued ? undefined : files.draft}
          browserResources={task.mode === 'review' || awaitingManual || editingQueued ? undefined : browserResources.draft}
          upload={(file, signal) => { onInteract?.(); return uploadAttachment(task.projectId, file, signal); }}
          filesDisabled={sending || blocked || savingModel || savingQueuedEdit}
          imageHint={!editingQueued && task.agent === 'antigravity' && (files.files.some(file => file.mime.startsWith('image/')) || browserResources.hasImages)}
          inputRef={input}
          label={editingQueued ? t('Edit queued message') : awaitingManual ? t('Paste ChatGPT Pro’s reply') : t('Instructions for {agent}', { agent: agentName(task) })}
          value={editingQueued ? editingDraftText : draft}
          readOnly={Boolean(editingQueued && savingQueuedEdit)}
          onChange={(value, fromHistory) => {
            if (editingQueued) {
              if (savingQueuedEdit) return;
              editingVersionRef.current++;
              setEditingDraftText(value);
            } else { composer.edit(value); if (value && !fromHistory) onInteract?.(); }
          }}
          onSubmit={opts => void submit(opts)}
          history={awaitingManual || editingQueued ? undefined : () => composerHistory.entries(taskPrompts)}
          placeholder={editingQueued ? t('Edit queued message…') : awaitingManual ? t('Paste ChatGPT Pro’s reply here…') : task.mode === 'review' ? t('Ask for another review of this PDF version…') : isRunning ? (followUpBehavior === 'steer' ? t('Steer or queue instructions…') : t('Queue instructions for the next turn…')) : notes.notes.length || feedbackCount ? t('Add overall instructions (optional)') : t('Ask a question or request changes…')}
          skills={task.mode === 'review' || awaitingManual || editingQueued ? [] : skills.filter(skill => skill.output !== 'annotations')}
          skill={editingQueued ? editingSkill : awaitingManual ? null : skill}
          onSkill={savingModel || awaitingManual || editingQueued ? undefined : value => { setSkill(value); if (value) onInteract?.(); }}
          footer={attach => <div className="composer-options">
            {task.mode !== 'review' && !awaitingManual && !editingQueued && <SkillPicker onAttach={attach} skills={skills.filter(skill => skill.output !== 'annotations')} selected={skill} disabled={sending || blocked || savingModel} onPick={value => { setSkill(value); if (value) onInteract?.(); input.current?.focus(); }}/>}
            {awaitingManual ? (
              <AgentPicker
                label={t('Local agent for edits')}
                agents={localExecutorAgents.map(id => ({ value: id, label: agentLabel(id), runtime: runtimes[id] }))}
                agent={effectiveManualExecutor?.agent || localExecutorAgents[0] || 'codex'}
                model={effectiveManualExecutor?.model || ''}
                effort={effectiveManualExecutor?.effort || ''}
                noAgent={!localExecutorAgents.length || (manualExecutor === null && !effectiveManualExecutor)}
                reconnecting={reconnecting}
                onReconnect={onReconnect}
                refreshUsage={refreshUsage}
                disabled={sending || blocked || manualExecutor === undefined}
                onSelect={(nextAgent, nextModel) => { onInteract?.(); setManualOverride({ agent: nextAgent, model: nextModel, effort: '' }); }}
                onChange={change => {
                  if (change.effort === undefined || !effectiveManualExecutor) return;
                  onInteract?.();
                  setManualOverride({ ...effectiveManualExecutor, effort: change.effort });
                }}
              />
            ) : (
              <TaskModelPicker refreshUsage={refreshUsage} task={task} runtime={runtime} runtimes={runtimes} disabled={sending || blocked || savingPermissions || files.blocked || browserResources.blocked || notes.busy || Boolean(editingQueued)} reconnecting={reconnecting} onReconnect={onReconnect} save={settings => { onInteract?.(); return api<Task>(`/tasks/${task.id}/model`, settings); }} onSaving={setSavingModel} refresh={refresh} reportError={reportError}
                switchAgent={async settings => {
                  if (isPlayground) { requestPlaygroundDownload(); return; }
                  onInteract?.();
                  onTaskSaved(await api<Task>(`/tasks/${task.id}/agent`, settings));
                }}
                permissions={<TaskPermissionOptions task={task} runtime={runtime} disabled={sending || blocked || savingModel || Boolean(editingQueued)} save={permissions => { onInteract?.(); return api<Task>(`/tasks/${task.id}/permissions`, { permissions }); }} onSaved={onTaskSaved} onSaving={setSavingPermissions} refresh={refresh} reportError={reportError}/>}/>
            )}
          </div>}
          action={<div className="composer-actions">
            {hasStashableDraft && !sending && !blocked && (
              <button
                type="button"
                className="composer-stash-action"
                data-composer-stash-button="true"
                aria-label={t('Stash draft')}
                title={isMac ? t('Stash draft (⌥⇧S)') : t('Stash draft (Alt+Shift+S)')}
                onPointerDown={preventPointerFocus}
                onClick={stashCurrentDraft}
              >
                <Icon name="bookmark" size={15} />
              </button>
            )}
            <ContextMeter usage={task.context}/>
            {!composerCollapsed && primaryComposerAction}
          </div>}/>
        </div>
        {hint && <p className="composer-hint" role="status">{hint}</p>}
      </div>
      <EditMessageDialog
        open={Boolean(editingMessageItem)}
        preview={editingMessageItem ? extractEditableUserPrompt(editingMessageItem).text : ''}
        canFork={canForkTask}
        forking={forkingFromEdit}
        error={editForkError}
        onEditInComposer={handleEditInComposer}
        onForkBefore={() => void handleForkBeforeMessage()}
        onClose={() => {
          setEditingMessageItem(null);
          setEditForkError('');
        }}
      />
      <ImageLightboxHost ownerTaskId={task.id} ownerRef={panelRef} primary={primary}/>
    </section></ImageLightboxScopeProvider>;
  }

  return { Activity, Composer };
}
