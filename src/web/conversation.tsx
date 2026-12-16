import { Resource, ResourceLink } from './resources.tsx';
import { Fragment, Suspense, lazy, memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import '../../engine/src/web/legacy-storage.ts';
import { aiReviewSummary, isFeedbackPrompt } from '../conversation.ts';
import { noteGroups } from '../note-groups.ts';
import { readNotesInstructions, type NoteSummary } from '../notes.ts';
import { AGENT_IDS, isManualAgent } from '../shared.ts';
import type { AgentId, Attachment, Author, FeedbackSummary, PendingRequest, RuntimeStatus, Skill, Task, TimelineItem } from '../shared.ts';
import { agentLabel, defaultOfferedModel, offeredAgents } from './agent-choice.ts';
import { AgentPicker } from './agent-picker.tsx';
import { BrandIcon } from './brand-icon.tsx';
import { AttachmentDraft, type UploadAttachment } from './attachment-draft.ts';
import { DraftAttachments, MessageAttachments, useAttachmentDraft } from './attachments.tsx';
import { CollaborationDispatchCard } from './collaboration-dispatch.tsx';
import { ComposerDraft, pendingReviewFeedback, sendsMessage } from './composer.ts';
import { InputHistoryNavigator, composerHistory, isOnFirstVisualLine, isOnLastVisualLine, isSingleVisualLine, taskPromptHistory } from './input-history.ts';
import { ContextMeter } from './context-meter.tsx';
import { ChangeSummary, FileDiffs } from './file-changes.tsx';
import { errorText, locale, t, tn, useLanguage } from './i18n.ts';
import { Icon } from './icons.tsx';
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
import { viewOf, copyText } from './owner-window.ts';
import { clearChatHighlights, setChatHighlights } from './chat-highlights.ts';
import { findThreadMatches, readMessageSelection, resolveChatAnnotationRange, revealDetailsForRange, scrollRangeIntoView, type ChatSearchMatch, type ChatSelection } from './chat-search.ts';
import { ChatFind, ChatSelectionAction } from './chat-search.tsx';
import { chatOwnsFind, isFindShortcut, trackFindScope } from './find-scope.ts';
export const agentName = (task: Task) => agentLabel(task.agent || 'codex') || 'Codex';
export const workingAgentName = (task: Task) => task.manualTurn?.executor?.agent ? agentLabel(task.manualTurn.executor.agent) : agentName(task);
export const ACTIVE = ['running', 'waiting_input', 'queued'];
export const preparingLabel = (task: Task) => task.mode === 'review' ? t('Preparing the review PDF…') : t('Preparing…');
export const touch = () => window.matchMedia('(pointer: coarse)').matches;
function time(timestamp: number) { return new Date(timestamp).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' }); }
const PlaygroundProgress = import.meta.env.MODE === 'playground' ? lazy(() => import('./playground/progress.tsx').then(module => ({ default: module.PlaygroundProgress }))) : null;
export type ConversationApi = <T = any>(route: string, body?: unknown, signal?: AbortSignal) => Promise<T>;

/** The standalone workspace and embedded clients share the same conversation. */
export function createConversation(api: ConversationApi) {
  const refreshUsage: RefreshUsage = async agent => import.meta.env.MODE === 'playground' ? null : (await api(`/runtime/${agent}/usage`, {})).usage;
  const uploadAttachment = (projectId: string, file: File, signal: AbortSignal) => api<Attachment>(`/projects/${projectId}/attachments`, file, signal);
  // One composer for new tasks and follow-ups: grows with its text, sends on
  // Enter (see sendsMessage), and keeps its actions inside the same surface.
  // With skills, "/" opens the skill menu; the chosen skill sits above the text
  // as a chip, the text becomes optional, and Backspace in an empty box removes it.
  function Composer({ label, value, placeholder, onChange, onSubmit, readOnly, autoFocus, inputRef, footer, action, large, skills, skill, onSkill, attachments, upload, filesDisabled, imageHint, reviewContent, history }: { reviewContent?: React.ReactNode; label: string; value: string; placeholder: string; onChange: (value: string, fromHistory?: boolean) => void; onSubmit: () => void; readOnly?: boolean; autoFocus?: boolean; inputRef?: React.RefObject<HTMLTextAreaElement | null>; footer: React.ReactNode | ((attach: () => void) => React.ReactNode); action: React.ReactNode; attachments?: AttachmentDraft; upload?: UploadAttachment; filesDisabled?: boolean; imageHint?: boolean; large?: boolean; skills?: Skill[]; skill?: Skill | null; onSkill?: (skill: Skill | null) => void; history?: () => readonly string[] }) {
    const fallback = useRef<HTMLTextAreaElement>(null), input = inputRef || fallback;
    const fileInput = useRef<HTMLInputElement>(null), dragDepth = useRef(0);
    const historyNav = useRef(new InputHistoryNavigator()), pendingCaret = useRef<'up' | 'down' | null>(null);
    const [dragging, setDragging] = useState(false);
    const canAttach = Boolean(attachments && upload && !readOnly && !filesDisabled);
    function addFiles(files: File[]) { if (canAttach && files.length) { void attachments!.add(files, upload!); input.current?.focus(); } }
    const menuId = useId(), [dismissed, setDismissed] = useState<string | null>(null), [active, setActive] = useState(0);
    const query = skills?.length && onSkill && !readOnly ? skillQuery(value) : null;
    const open = query !== null && dismissed !== value, matches = open ? matchSkills(skills!, query) : [];
    useEffect(() => setActive(0), [query]);
    const hasHistory = Boolean(history);
    useEffect(() => { if (!hasHistory) historyNav.current.reset(); }, [hasHistory]);
    // Escape closes the menu until the text changes.
    useEffect(() => { if (dismissed !== null && value !== dismissed) setDismissed(null); }, [value, dismissed]);
    useLayoutEffect(() => {
      const element = input.current;
      if (!element) return;
      element.style.height = 'auto';
      element.style.height = `${element.scrollHeight}px`;
      const caret = pendingCaret.current;
      if (caret) {
        pendingCaret.current = null;
        if (element.ownerDocument.activeElement === element) {
          const pos = caret === 'up' && !isSingleVisualLine(element) ? 0 : value.length;
          element.setSelectionRange(pos, pos);
          element.scrollTop = pos === 0 ? 0 : element.scrollHeight;
        }
      }
    }, [input, value]);
    useEffect(() => { if (autoFocus && !touch()) input.current?.focus(); }, [autoFocus, input]);
    function edit(next: string) { historyNav.current.reset(); onChange(next); }
    function pick(chosen: Skill) { onSkill?.(chosen); edit(''); input.current?.focus(); }
    function keyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
      const composing = e.nativeEvent.isComposing || e.keyCode === 229;
      if (open && !composing) {
        if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && matches.length) { e.preventDefault(); setActive(index => (index + (e.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length); return; }
        if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey && matches.length) { e.preventDefault(); pick(matches[Math.min(active, matches.length - 1)]); return; }
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setDismissed(value); return; }
      }
      if (history && !readOnly && !composing && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        const area = e.currentTarget;
        if (area.selectionStart === area.selectionEnd) {
          if (e.key === 'ArrowUp' && isOnFirstVisualLine(area)) {
            const result = historyNav.current.previous(value, history());
            if (result) {
              e.preventDefault();
              if (result.changed) { pendingCaret.current = 'up'; setDismissed(result.value); onChange(result.value, true); }
              return;
            }
          } else if (e.key === 'ArrowDown' && historyNav.current.active && isOnLastVisualLine(area)) {
            const result = historyNav.current.next(value);
            if (result) {
              e.preventDefault();
              if (result.changed) { pendingCaret.current = 'down'; setDismissed(result.value); onChange(result.value, true); }
              return;
            }
          }
        }
      }
      if (e.key === 'Backspace' && skill && onSkill && !value && !readOnly) { e.preventDefault(); onSkill(null); return; }
      if (sendsMessage(e.nativeEvent, touch())) { e.preventDefault(); onSubmit(); }
    }
    return <form className={'composer' + (large ? ' large' : '') + (dragging ? ' dragging' : '')}
      onDragEnter={event => { if (!event.dataTransfer.types.includes('Files')) return; event.preventDefault(); if (canAttach && ++dragDepth.current === 1) setDragging(true); }}
      onDragOver={event => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); event.dataTransfer.dropEffect = canAttach ? 'copy' : 'none'; } }}
      onDragLeave={event => { if (!event.dataTransfer.types.includes('Files')) return; event.preventDefault(); if (--dragDepth.current <= 0) { dragDepth.current = 0; setDragging(false); } }}
      onDrop={event => { if (!event.dataTransfer.types.includes('Files')) return; event.preventDefault(); dragDepth.current = 0; setDragging(false); addFiles(Array.from(event.dataTransfer.files)); }}
      onPaste={event => { const files = Array.from(event.clipboardData.files); if (files.length) { event.preventDefault(); addFiles(files); const text = event.clipboardData.getData('text/plain'); if (canAttach && text && input.current) { const area = input.current; edit(value.slice(0, area.selectionStart) + text + value.slice(area.selectionEnd)); } } }}
      onSubmit={e => { e.preventDefault(); onSubmit(); }} onPointerDown={e => { if (e.target === e.currentTarget) { e.preventDefault(); input.current?.focus(); } }}>
      {reviewContent}
      {attachments && upload && <><input ref={fileInput} type="file" multiple hidden aria-label={t('Choose attachments')} disabled={!canAttach} onChange={event => { addFiles(Array.from(event.target.files || [])); event.target.value = ''; }}/><DraftAttachments draft={attachments} upload={upload} discard={file => { void api(`/projects/${file.projectId}/attachments/${file.id}/discard`, {}).catch(() => {}); }} disabled={readOnly || filesDisabled}/></>}
      {dragging && <div className="attachment-drop-hint">{t('Drop files to attach')}</div>}
      {imageHint && <p className="attachment-agent-hint">{t('Antigravity opens images through its file tools. For direct image input, choose Codex or Claude.')}</p>}
      {open && <SkillMenu id={menuId} skills={matches} active={active} onActive={setActive} onPick={pick}/>}
      {skill && <div className="composer-skill"><SkillChip skill={skill} onRemove={onSkill && !readOnly ? () => { onSkill(null); input.current?.focus(); } : undefined}/></div>}
      <textarea ref={input} rows={1} aria-label={label} placeholder={skill ? (skill.source !== 'builtin' && skill.hint) || t('Details (optional)') : placeholder} value={value} readOnly={readOnly} onChange={e => edit(e.target.value)} onKeyDown={keyDown}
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

  function CopyButton({ text }: { text: string }) {
    const [copied, setCopied] = useState(false);
    useEffect(() => { if (!copied) return; const timer = setTimeout(() => setCopied(false), 1600); return () => clearTimeout(timer); }, [copied]);
    async function copy(button: HTMLElement) { setCopied(await copyText(text, button)); }
    return <button type="button" className="message-action" aria-label={copied ? t('Copied') : t('Copy message')} onClick={event => void copy(event.currentTarget)}><Icon name={copied ? 'check' : 'copy'} size={14}/><span>{copied ? t('Copied') : t('Copy')}</span></button>;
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

  // A first message built from PDF notes shows the notes, not the instructions around them.
  function NotesMessage({ item, notes, onRevealChat }: { item: TimelineItem; notes: NoteSummary[]; onRevealChat?: (note: NoteSummary) => void }) {
    const sender = senderOf(item.meta?.author);
    const speaker = sender.mine ? 'You' : sender.name;
    const results = useNoteResults();
    const isChatNote = (note: NoteSummary) => Boolean(note.chat) || /^Chat · /i.test(note.where);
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
    return <article className="message user notes-message" data-item-id={item.id} data-speaker={speaker} data-created-at={String(item.createdAt)} aria-label={senderLabel(sender, item.createdAt)}><SenderName sender={sender}/><div className="message-body" title={time(item.createdAt)}>
      {item.meta?.skill && <SkillChip skill={item.meta.skill}/>}
      {item.meta?.notes && item.text && <p className="notes-request">{item.text}</p>}
      <div className="sent-notes-head"><Icon name="notes" size={14}/>{headLabel}</div>
      {noteGroups(notes).map(({ group, entries }) => <GroupCard key={group} group={group} count={entries.length} active={entries.some(({ index }) => results?.selected === `${item.id}:${index}`)}>
        {item.meta?.groupInstructions?.[group] && <p className="group-instruction-sent">{item.meta.groupInstructions[group]}</p>}
        <ol className="sent-notes">{entries.map(({ note, index }) => renderNote(note, index))}</ol>
      </GroupCard>)}
      <ol className="sent-notes">{notes.map((note, index) => !note.group && renderNote(note, index))}</ol>
      <MessageAttachments files={item.meta?.attachments}/>
      {item.meta?.feedback && <details className="feedback-attachment"><summary><Icon name="paper" size={13}/>{t('With review feedback')}</summary><FeedbackDetails feedback={item.meta.feedback}/></details>}
    </div></article>;
  }

  // Review feedback as the author gave it: decisions as counts, comments as written.
  function FeedbackDetails({ feedback }: { feedback: FeedbackSummary }) {
    const counts = [feedback.accepted && ['accepted', t('{n} accepted', { n: feedback.accepted })], feedback.rejected && ['rejected', t('{n} rejected', { n: feedback.rejected })], feedback.comments.length && ['commented', tn(feedback.comments.length, '{n} comment', '{n} comments')], feedback.undone && ['undone', t('{n} undone', { n: feedback.undone })], feedback.buildError && ['failed', t('build error')]].filter(Boolean) as string[][];
    return <>
      {counts.length > 0 && <div className="feedback-counts">{counts.map(([kind, text]) => <span key={kind} className={kind}>{text}</span>)}</div>}
      {feedback.comments.length > 0 && <ol className="sent-notes">{feedback.comments.map((comment, index) => <li key={index}><span className="sent-note-where">{noteLocation(comment.where)}</span><p>{comment.text}</p></li>)}</ol>}
    </>;
  }

  function UserMessage({ item, agent, onRevealChat }: { item: TimelineItem; agent: string; onRevealChat?: (note: NoteSummary) => void }) {
    const sender = senderOf(item.meta?.author);
    const speaker = sender.mine ? 'You' : sender.name;
    const notes = item.meta?.notes || readNotesInstructions(item.text);
    if (notes) return <NotesMessage item={item} notes={notes} onRevealChat={onRevealChat}/>;
    const { skill, feedback, sendsFeedback, build } = item.meta || {};
    // Papilot sent the agent a build its own edits broke.
    if (build) return <article className="message user notes-message build-message" data-item-id={item.id} data-speaker={speaker} data-created-at={String(item.createdAt)} aria-label={t('Papilot sent the build error to {agent}, {time}', { agent, time: time(item.createdAt) })}><div className="message-body" title={time(item.createdAt)}>
      <div className="sent-notes-head"><Icon name="alert" size={14}/>{t('Build failed · sent to {agent}', { agent })}</div>
      <p className="build-error">{[build.error, ...build.details].join('\n')}</p>
    </div></article>;
    if (sendsFeedback || isFeedbackPrompt(item.text)) return <article className="message user notes-message" data-item-id={item.id} data-speaker={speaker} data-created-at={String(item.createdAt)} aria-label={sender.mine ? t('You sent review feedback, {time}', { time: time(item.createdAt) }) : t('{name} sent review feedback, {time}', { name: sender.name, time: time(item.createdAt) })}><SenderName sender={sender}/><div className="message-body" title={time(item.createdAt)}>
      <div className="sent-notes-head"><Icon name="paper" size={14}/>{t('Review feedback')}</div>
      {feedback && <FeedbackDetails feedback={feedback}/>}
    </div></article>;
    return <article className="message user" data-item-id={item.id} data-speaker={speaker} data-created-at={String(item.createdAt)} aria-label={senderLabel(sender, item.createdAt)}><SenderName sender={sender}/><div className="message-body" title={time(item.createdAt)}>
      {skill && <SkillChip skill={skill}/>}{skill && item.text ? '\n' : ''}{item.text}
      <MessageAttachments files={item.meta?.attachments}/>
      {feedback && <details className="feedback-attachment"><summary><Icon name="paper" size={13}/>{t('With review feedback')}</summary><FeedbackDetails feedback={feedback}/></details>}
    </div></article>;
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

  const TimelineEntry = memo(function TimelineEntry({ item, agent, root, pages = true, steps, allSteps, depth = 0, onRevealChat }: { item: TimelineItem; agent: string; root: string; pages?: boolean; steps?: TimelineItem[]; allSteps?: Map<string, TimelineItem[]>; depth?: number; onRevealChat?: (note: NoteSummary) => void }) {
    // Memoized, so it follows a language change itself rather than through App.
    useLanguage();
    if (PlaygroundProgress && item.type === 'demo-progress') return <Suspense fallback={null}><PlaygroundProgress item={item}/></Suspense>;
    if (item.type === 'user') return <UserMessage item={item} agent={agent} onRevealChat={onRevealChat}/>;
    if (item.type === 'assistant') {
      const speaker = item.meta?.advisor || agent;
      return <article className="message assistant" data-item-id={item.id} data-speaker={speaker} data-created-at={String(item.createdAt)} aria-label={`${speaker}, ${time(item.createdAt)}`}>{item.meta?.advisor && <div className="message-author"><BrandIcon name="chatgpt" size={14}/>{item.meta.advisor}</div>}<div className="message-body markdown"><Markdown text={item.text}/></div><div className="message-actions"><CopyButton text={item.text}/><time dateTime={new Date(item.createdAt).toISOString()}>{time(item.createdAt)}</time></div></article>;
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
    const row = <details className={'tool-item ' + state} data-kind={item.type === 'tool' ? item.tool?.kind || 'tool' : item.type} data-workflow={wfKind || undefined}><summary><Icon name={toolIcon(item)} size={14}/><span className="tool-label">{label}{note && <span className="tool-note">{note}</span>}</span>{state === 'running' ? <span className="spinner" aria-label={t('Running')}/> : state && <span className="tool-status">{item.status === 'declined' ? t('Declined') : state === 'stopped' ? t('Stopped') : t('Failed')}</span>}</summary>
      {item.type === 'files' ? <FileDiffs changes={item.changes} files={files}/> : detail && <pre>{detail}</pre>}
      {steps?.length && depth < 3 ? <div className="tool-group-items worker-steps">{steps.map(step => step.type === 'assistant'
        ? <div key={step.id} className="worker-message markdown"><Markdown text={step.text}/></div>
        : <TimelineEntry key={step.id} item={step} agent={agent} root={root} pages={false} steps={allSteps?.get(step.id)} allSteps={allSteps?.get(step.id)?.some(child => allSteps.has(child.id)) ? allSteps : undefined} depth={depth + 1}/>)}</div> : null}
      {isWorkflowRow && item.changes?.length ? <FileDiffs changes={item.changes} files={item.changes.map(change => change.path)}/> : null}
      {stoppable && state === 'running' && <StopWorker item={item}/>}
    </details>;
    return pages && item.pages?.length ? <>{row}<PageStrip items={[item]}/></> : row;
  });

  // Consecutive commands, edits and tool calls fold into one line that opens to the list.
  function ToolGroup({ items, agent, root, steps }: { items: TimelineItem[]; agent: string; root: string; steps: Map<string, TimelineItem[]> }) {
    // The thread reuses its elements, so the summary follows a language change itself.
    useLanguage();
    const summary = toolSummary(items, item => editedFiles(item, root));
    const running = items.some(item => toolState(item) === 'running'), failed = items.filter(item => toolState(item) === 'failed').length;
    return <><details className="tool-group"><summary><Icon name={summary.icon} size={14}/><span className="tool-group-label">{summary.text}</span>{running ? <span className="spinner" aria-label={t('Running')}/> : failed ? <span className="tool-status">{t('{n} failed', { n: failed })}</span> : null}<Icon name="chevronDown" size={13}/></summary>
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

  function Activity({ runtimes, manualSettingsVersion = 0, relatedTasks, onOpenTask, onInteract, primary = true, onRevealQuote, task, runtime, reconnecting, onReconnect, skills, composer, answerDrafts, items, loading, loadError, retry, requests, refresh, onTaskSaved, reportError, pause, pausing, openReview, feedback, connection, errorActions }: { runtimes: Partial<Record<AgentId, RuntimeStatus>>; manualSettingsVersion?: number; relatedTasks: Task[]; onOpenTask: (id: string) => void; onInteract?: () => void;
    /** The open task's chat, which the page's controls name; others are chats in tabs beside it. */
    primary?: boolean; errorActions?: React.ReactNode; onRevealQuote: () => void; task: Task; runtime?: RuntimeStatus; reconnecting: boolean; onReconnect: () => void; skills: Skill[]; composer: ComposerDraft; answerDrafts: Map<string, Record<string, string>>; items: TimelineItem[]; loading: boolean; loadError: string; retry: () => void; requests: PendingRequest[]; refresh: () => void; onTaskSaved: (task: Task) => void; reportError: (e: unknown) => void; pause: () => void; pausing: boolean; openReview?: () => void; feedback?: React.ReactNode; connection?: React.ReactNode }) {
    const input = useRef<HTMLTextAreaElement>(null);
    const reviewNotes = reviewDraft(task.id), notes = useReviewDraft(task.id);
    const [savingModel, setSavingModel] = useState(false);
    const [savingPermissions, setSavingPermissions] = useState(false);
    const { text: draft, sending } = useSyncExternalStore(composer.subscribe, composer.getSnapshot);
    const files = useAttachmentDraft(`papilot:files:task:${task.id}`);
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
    const searchOpenRef = useRef(false); searchOpenRef.current = searchOpen;
    const lastSearchQueryRef = useRef('');
    const returnFocusRef = useRef<HTMLElement | null>(null);
    const [chatSelection, setChatSelection] = useState<ChatSelection | null>(null);
    const draggingSelectionRef = useRef(false);
    const flashTimerRef = useRef<number | null>(null);
    const flashArticleRef = useRef<HTMLElement | null>(null);
    // A chat the author scrolled back through opens at the same place; one that
    // was following the latest messages opens at the end, as before.
    const place = 'chat:' + task.id, back = useRef(readPlace<number>(place));
    const shouldFollow = useRef(back.current === undefined);
    const [following, setFollowing] = useState(back.current === undefined);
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
    function latest() { back.current = undefined; shouldFollow.current = true; setFollowing(true); if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight; }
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
    useEffect(() => { if (shouldFollow.current && !searchOpenRef.current && !scroller.current?.querySelector(':popover-open')) latest(); }, [items, requests, awaitingManual]);
    useEffect(() => {
      if (!scroller.current) return;
      // Made by the scroller's own window, which may be the chat's pop-out.
      const observer = new (viewOf(scroller.current) as typeof window).ResizeObserver(() => { if (back.current !== undefined) goBack(); else if (shouldFollow.current) latest(); });
      observer.observe(scroller.current); return () => observer.disconnect();
    }, []);
    const feedbackCount = task.mode === 'review' ? 0 : pendingReviewFeedback(task.review);
    const readyReview = reviewSubmission(notes, draft, skill?.id);
    const emptyNotes = notes.notes.length - readyReview.notes.length;
    const manualRefreshKey = `${manualSettingsVersion}:${AGENT_IDS.map(id => `${id}:${runtimes[id]?.connected ? 1 : 0}${runtimes[id]?.authenticated ? 1 : 0}${runtimes[id]?.hidden ? 1 : 0}`).join(',')}`;
    const canSend = awaitingManual ? Boolean(draft.trim()) : Boolean(draft.trim() || skill || files.files.length || readyReview.notes.length || readyReview.instructions.trim() || feedbackCount);
    async function submit() {
      if (savingPermissions || savingModel || composer.sending || ['uncertain', 'deleting'].includes(task.status) || task.preparation || (!awaitingManual && files.draft.getSnapshot().blocked)) return;
      if (isPlayground && canSend) { requestPlaygroundDownload(); return; }
      if (awaitingManual) {
        const chosenExecutor = manualOverride ?? fallbackManualExecutor;
        const executorPayload = chosenExecutor
          ? { agent: chosenExecutor.agent, ...(chosenExecutor.model ? { model: chosenExecutor.model } : {}), ...(chosenExecutor.effort ? { effort: chosenExecutor.effort } : {}) }
          : undefined;
        try {
          if (composer.text.trim()) onInteract?.();
          if (await composer.submit('draft', message => api('/tasks/' + task.id + '/manual-reply', { reply: message.text, requestKey: message.requestKey, ...(executorPayload ? { executor: executorPayload } : {}) }))) {
            shouldFollow.current = true;
            refresh();
          }
        } catch (e) { reportError(e); }
        return;
      }
      const submitted = reviewSubmission(reviewNotes.getSnapshot(), composer.text, skill?.id), attached = files.draft.getSnapshot().files;
      const source = !composer.text.trim() && !skill && !attached.length && !submitted.notes.length && !submitted.instructions.trim() && feedbackCount ? 'feedback' : 'draft';
      if (canSend) onInteract?.();
      reviewNotes.setBusy(true);
      try {
        let sentText = '';
        if (await composer.submit(source, message => { sentText = message.text; return api('/tasks/' + task.id + '/messages', message); }, skill?.id, attached.map(file => file.id), submitted.notes.map(reviewNoteSummary), submitted.instructions)) {
          if (source === 'draft' && sentText) composerHistory.record(sentText);
          reviewNotes.clear(submitted); files.draft.clear(attached); shouldFollow.current = true;
          if (skill) setSkill(current => current === skill ? null : current);
          refresh();
        }
      } catch (e) { reportError(e); }
      finally { reviewNotes.setBusy(false); }
    }
    const active = ACTIVE.includes(task.status), blocked = ['uncertain', 'deleting'].includes(task.status);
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
      const matches = searchMatchesRef.current;
      if (!matches.length) {
        setSearchIndex(0);
        applySearchHighlights([], 0);
        return;
      }
      const wrapped = ((index % matches.length) + matches.length) % matches.length;
      setSearchIndex(wrapped);
      const target = matches[wrapped];
      if (scroll) {
        back.current = undefined;
        shouldFollow.current = false;
        setFollowing(false);
        revealDetailsForRange(target.range);
        if (scroller.current) scrollRangeIntoView(scroller.current, target.range, target.element);
      }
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
        clearChatHighlights(threadEl, highlightOwner);
      };
    }, [highlightOwner]);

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
    const thread = useMemo(() => {
      // Collaboration workers' steps belong under their delegation, not in the thread.
      const steps = new Map<string, TimelineItem[]>(), lines = new Set(items.map(item => item.id));
      const nested = (item: TimelineItem) => Boolean(item.parent && lines.has(item.parent));
      for (const item of items) if (nested(item)) { const list = steps.get(item.parent!); if (list) list.push(item); else steps.set(item.parent!, [item]); }
      return timelineEntries(visibleTimeline(items).filter(item => item.type !== 'reviewOutput' && !nested(item)).map(item => review && item.type === 'assistant' ? { ...item, text: aiReviewSummary(item.text) } : item))
      .flatMap((entry, index, all) => {
        const childSteps = steps.get(entry[0].id);
        const hasNested = Boolean(childSteps?.some(child => steps.has(child.id)));
        const hasDispatch = entry.some(item => workflowKind(item) === 'workflow_route');
        let turnUserId: string | undefined;
        if (hasDispatch) {
          for (let i = index - 1; i >= 0; i--) {
            if (all[i][0].type === 'user') { turnUserId = all[i][0].id; break; }
          }
        }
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
            ? <ToolGroup key={entry[0].id} items={entry} agent={agent} root={root} steps={steps}/>
            : <TimelineEntry key={entry[0].id} item={entry[0]} agent={agent} root={root} steps={childSteps} allSteps={hasNested ? steps : undefined} onRevealChat={revealChatTarget}/>;
        // A finished turn that changed files ends with where it changed the paper.
        const turn = turnOf(entry[0]), next = all[index + 1];
        if (!turn || (next && (next[0].type !== 'user' && turnOf(next[0]) === turn)) || (!next && active)) return [shown];
        const edits = all.filter(other => turnOf(other[0]) === turn).flat().filter(item => (item.type === 'files' || (item.type === 'tool' && (item.text.startsWith('workflow_delegate') || item.text.startsWith('workflow_race')))) && item.changes?.length);
        return edits.length ? [shown, <ChangeSummary key={turn + ':changes'} items={edits}/>] : [shown];
      });
    }, [items, review, agent, root, active, revealChatTarget]);
    const hint = task.status === 'deleting' ? t('This task is being deleted') : task.status === 'uncertain' ? t('Check task status before sending') : task.preparation ? t('Send more instructions once the task has started.') : sending ? t('Sending…')
      : awaitingManual ? (effectiveManualExecutor ? t('Sending asks {agent} to apply the edits in this task.', { agent: agentLabel(effectiveManualExecutor.agent) }) : manualExecutor === null ? t('Connect a local agent in Settings → Agents to apply replies.') : '')
      : emptyNotes ? canSend ? tn(emptyNotes, '{n} empty comment will stay in drafts', '{n} empty comments will stay in drafts') : t('Write a comment or message to send.') : active ? t('{agent} is working · new instructions run next', { agent: activeAgent }) : '';
    // The chat's tab, among the side panels' (panel-groups.tsx), names it.
    return <section ref={panelRef} id={primary ? 'conversation-panel' : undefined} className="activity-panel" aria-label={t('{agent} conversation', { agent: agentName(task) })}>
      <div ref={historyRef} className="conversation-history">
        {searchOpen && <ChatFind inputRef={searchInputRef} query={searchQuery} matches={{ current: searchTotal ? searchIndex + 1 : 0, total: searchTotal }} onQuery={setSearchQuery} onNext={previous => jumpToSearchMatch(searchIndex + (previous ? -1 : 1))} onClose={closeSearch}/>}
        <div className="messages" ref={scroller} onScroll={() => { if (scroller.current && back.current === undefined) { const el = scroller.current; shouldFollow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 90; setFollowing(shouldFollow.current); savePlace(place, shouldFollow.current ? undefined : Math.round(el.scrollTop)); } }}><div ref={threadRef} className="thread">
        {loading && <p className="muted" role="status">{t('Loading conversation…')}</p>}
        {loadError && <div className="conversation-error" role="alert"><p>{loadError}</p><button className="button secondary compact" onClick={retry}>{t('Retry conversation')}</button></div>}
        {relatedTasks.map(related => <p className="restart-link" key={related.id}>{related.id === task.restart?.taskId ? t('Restarted from') : t('Replacement task')}: <button type="button" onClick={() => onOpenTask(related.id)}>{related.title}</button></p>)}
        {thread}
        {awaitingManual && <ManualTurnCard key={task.manualTurn!.runId} taskId={task.id} runId={task.manualTurn!.runId} api={api} refreshKey={manualRefreshKey} onExecutor={setManualExecutor}/>}
        {requests.map(r => <RequestCard key={r.id} request={r} agent={activeAgent} answerDrafts={answerDrafts} onDone={refresh} onInteract={onInteract}/>)}
        {task.status === 'running' && <div className="working"><span className="working-dots"><i/><i/><i/></span>{t('{agent} is working on this task', { agent: activeAgent })}</div>}
        {task.status === 'queued' && <p className="muted">{t('Task saved. Waiting for an available {agent} session.', { agent: agentName(task) })}</p>}
        {task.status === 'preparing' && <p className="muted" role="status">{preparingLabel(task)}</p>}
        {openReview && task.status === 'reviewing' && task.review?.counts?.pending ? <div className="review-ready"><Icon name="paper" size={16}/><span>{tn(task.review.counts.pending, '{n} change to review', '{n} changes to review')}</span><button className="button secondary compact" onClick={openReview}>{t('Open review')}</button></div> : null}
        {feedback}
        {task.error && <div className="task-error"><Icon name="alert" size={16}/><div><strong>{t('This step needs attention')}</strong><p>{errorText(task.error)}</p>{errorActions}</div></div>}
      </div></div>{canAnnotateChat && <ChatSelectionAction selection={chatSelection} host={historyRef.current} scroller={scroller.current} onAnnotate={annotateSelection}/>}{!following && <button className="jump-latest" onClick={latest}><Icon name="arrowDown" size={14}/>{t('Latest messages')}</button>}</div>
      <div className="composer-wrap">
        {connection}
        <Composer reviewContent={awaitingManual ? undefined : <ReviewDraftCards task={task} feedbackCount={feedbackCount} onReveal={onRevealQuote} onRevealChat={revealChatTarget} onInteract={onInteract}/>} attachments={task.mode === 'review' || awaitingManual ? undefined : files.draft} upload={(file, signal) => { onInteract?.(); return uploadAttachment(task.projectId, file, signal); }} filesDisabled={sending || blocked || savingModel} imageHint={task.agent === 'antigravity' && files.files.some(file => file.mime.startsWith('image/'))} inputRef={input} label={awaitingManual ? t('Paste ChatGPT Pro’s reply') : t('Instructions for {agent}', { agent: agentName(task) })} value={draft} onChange={(value, fromHistory) => { composer.edit(value); if (value && !fromHistory) onInteract?.(); }} onSubmit={() => void submit()} history={awaitingManual ? undefined : () => composerHistory.entries(taskPrompts)} placeholder={awaitingManual ? t('Paste ChatGPT Pro’s reply here…') : task.mode === 'review' ? t('Ask for another review of this PDF version…') : active ? t('Queue instructions for the next turn…') : notes.notes.length || feedbackCount ? t('Add overall instructions (optional)') : t('Ask a question or request changes…')} skills={task.mode === 'review' || awaitingManual ? [] : skills.filter(skill => skill.output !== 'annotations')} skill={awaitingManual ? null : skill} onSkill={savingModel || awaitingManual ? undefined : value => { setSkill(value); if (value) onInteract?.(); }}
          footer={attach => <div className="composer-options">
            {task.mode !== 'review' && !awaitingManual && <SkillPicker onAttach={attach} skills={skills.filter(skill => skill.output !== 'annotations')} selected={skill} disabled={sending || blocked || savingModel} onPick={value => { setSkill(value); if (value) onInteract?.(); input.current?.focus(); }}/>}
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
              <TaskModelPicker refreshUsage={refreshUsage} task={task} runtime={runtime} runtimes={runtimes} disabled={sending || blocked || savingPermissions || files.blocked || notes.busy} reconnecting={reconnecting} onReconnect={onReconnect} save={settings => { onInteract?.(); return api<Task>(`/tasks/${task.id}/model`, settings); }} onSaving={setSavingModel} refresh={refresh} reportError={reportError}
                switchAgent={async settings => {
                  if (isPlayground) { requestPlaygroundDownload(); return; }
                  onInteract?.();
                  onTaskSaved(await api<Task>(`/tasks/${task.id}/agent`, settings));
                }}
                permissions={<TaskPermissionOptions task={task} runtime={runtime} disabled={sending || blocked || savingModel} save={permissions => { onInteract?.(); return api<Task>(`/tasks/${task.id}/permissions`, { permissions }); }} onSaved={onTaskSaved} onSaving={setSavingPermissions} refresh={refresh} reportError={reportError}/>}/>
            )}
          </div>}
          action={<div className="composer-actions">
            {items.length > 0 && <button type="button" className={'icon-button chat-find-trigger' + (searchOpen ? ' active' : '')} aria-label={t('Find in chat')} aria-pressed={searchOpen} title={t('Find in chat')} onClick={() => searchOpen ? closeSearch() : openSearch()}><Icon name="search" size={14}/></button>}
            <ContextMeter usage={task.context}/>
            {active && <button type="button" className="send-button stop" aria-label={t('Pause task')} title={t('Pause {agent}', { agent: activeAgent })} disabled={pausing} aria-busy={pausing} onClick={pause}><Icon name="stop" size={18}/></button>}
            {(!active || awaitingManual || draft.trim() || skill || files.entries.length || notes.notes.length || feedbackCount || sending) && <button aria-label={awaitingManual ? t('Send reply to local agent') : t('Send instructions')} title={t('Send (Enter) · New line (Shift+Enter)')} disabled={!canSend || (!awaitingManual && files.blocked) || sending || savingModel || savingPermissions || blocked || Boolean(task.preparation)} className="send-button" type="submit"><Icon name="arrowUp" size={18}/></button>}
          </div>}/>
        {hint && <p className="composer-hint" role="status">{hint}</p>}
      </div>

    </section>;
  }

  return { Activity, Composer };
}
