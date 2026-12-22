import { useEffect, useRef, useState } from 'react';
import { Icon } from './icons.tsx';
import { t, tn } from './i18n.ts';
import { groupName, groupStyle } from './note-groups.tsx';
import { reviewDraft, useReviewDraft, type ReviewNote } from './review-draft.ts';
import { useNoteResults } from './note-results.tsx';
import { isFindShortcut } from './find-scope.ts';
import { viewOf } from './owner-window.ts';
import type { Task } from '../shared.ts';
import './review-draft.css';

function version(note: ReviewNote) {
  return note.chat ? 'chat' : note.strip.startsWith('paper:') ? 'paper' : note.whole ? 'whole' : / · Before(?: ·|$)/.test(note.where) ? 'before' : / · After(?: ·|$)/.test(note.where) ? 'after' : 'unchanged';
}
function place(note: ReviewNote) {
  if (note.returned) return <span className="review-draft-page">{note.where}</span>;
  if (note.chat) {
    const speaker = note.chat.speaker === 'You' ? t('You') : note.chat.speaker;
    return <><span className="review-draft-side">{t('Chat')}</span><span className="review-draft-page">{speaker}</span></>;
  }
  if (note.option) return <span className="review-draft-side">{t('Option: {label}', { label: note.option.label })}</span>;
  const side = version(note);
  const label = side === 'paper' ? t('Paper') : side === 'whole' ? t('Whole change') : side === 'before' ? t('Before revision') : side === 'after' ? t('After revision') : t('Unchanged text');
  const page = note.where.match(/PDF page ([^·]+)/)?.[1].trim();
  return <><span className="review-draft-side">{label}</span>{page && <span className="review-draft-page">{t('Page {page}', { page })}</span>}</>;
}
function syncNoteHeight(area: HTMLTextAreaElement) {
  const view = viewOf(area) as Window & typeof globalThis;
  if (typeof view.CSS?.supports === 'function' && view.CSS.supports('field-sizing', 'content')) {
    if (area.style.height) area.style.height = '';
    return;
  }
  if (!area.value) {
    area.style.height = '';
    return;
  }
  area.style.height = 'auto';
  area.style.height = `${Math.min(area.scrollHeight, 120)}px`;
}
export function ReviewDraftCards({ task, feedbackCount, onReveal, onRevealChat, onInteract }: { task: Task; feedbackCount: number; onReveal: () => void; onRevealChat?: (note: ReviewNote) => void; onInteract?: () => void }) {
  const draft = reviewDraft(task.id), state = useReviewDraft(task.id), box = useRef<HTMLDivElement>(null);
  const links = useNoteResults();
  const [expanded, setExpanded] = useState(true);
  useEffect(() => {
    if (!state.editing) return;
    setExpanded(true);
    const view = viewOf(box.current);
    const id = view.requestAnimationFrame(() => {
      const field = Array.from(box.current?.querySelectorAll<HTMLTextAreaElement>('textarea[data-note-id]') || []).find(input => input.dataset.noteId === state.editing!.id);
      field?.focus({ preventScroll: true }); field?.scrollIntoView({ block: 'nearest' });
    });
    return () => view.cancelAnimationFrame(id);
  }, [state.editing]);
  const count = state.notes.length;
  const visible = count > 0 || feedbackCount > 0;
  useEffect(() => {
    const root = box.current;
    if (!expanded || !visible || !root) return;
    const view = viewOf(root) as Window & typeof globalThis;
    if (typeof view.CSS?.supports === 'function' && view.CSS.supports('field-sizing', 'content')) return;
    root.querySelectorAll<HTMLTextAreaElement>('textarea[data-note-id]').forEach(syncNoteHeight);
  }, [expanded, visible, state.notes]);
  useEffect(() => {
    const root = box.current;
    if (!expanded || !visible || !root) return;
    const view = viewOf(root) as Window & typeof globalThis;
    if (typeof view.CSS?.supports === 'function' && view.CSS.supports('field-sizing', 'content')) return;
    if (typeof view.ResizeObserver !== 'function') return;
    let lastWidth = root.clientWidth;
    const observer = new view.ResizeObserver(() => {
      if (root.clientWidth === lastWidth) return;
      lastWidth = root.clientWidth;
      root.querySelectorAll<HTMLTextAreaElement>('textarea[data-note-id]').forEach(syncNoteHeight);
    });
    observer.observe(root);
    return () => observer.disconnect();
  }, [expanded, visible]);
  if (!visible) return null;
  const allChat = count > 0 && !feedbackCount && state.notes.every(note => Boolean(note.chat));
  const heading = allChat ? t('Chat annotations') : t('Review feedback');
  return <div className="review-draft" ref={box} aria-label={heading}>
    <button type="button" className="review-draft-heading" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
      <Icon name={allChat ? 'quote' : 'chat'} size={13}/>
      <strong>{heading}</strong>
      <span>{count ? tn(count, '{n} comment', '{n} comments') : tn(feedbackCount, '{n} review update', '{n} review updates')}</span>
      <Icon name="chevronDown" size={13}/>
    </button>
    {expanded && <div className="review-draft-list">
      {feedbackCount > 0 && <p className="review-draft-decisions">{tn(feedbackCount, '{n} review update included', '{n} review updates included')}</p>}
      {state.notes.map((note, index) => <div key={note.id} className="review-draft-note" style={groupStyle(note.group)} data-note={note.id} data-version={version(note)}>
        <div className="review-draft-location">
          <button type="button" className="review-draft-jump" onClick={() => { if (note.returned) {
            const original = links?.notes.find(item => item.note.id === note.returned!.original);
            if (original) links?.focusNote(original.key);
          } else if (note.chat) { if (onRevealChat) onRevealChat(note); else draft.reveal(note); } else { links?.clearFocus(); draft.reveal(note); onReveal(); } }} title={t('Show quoted passage')}>
            <span className="review-draft-number">{index + 1}</span>
            {place(note)}
            {note.group && <i className="group-dot"/>}
            <Icon name="arrowRight" size={11}/>
          </button>
          <button type="button" className="review-draft-remove" aria-label={t('Delete review note {n}', { n: index + 1 })} disabled={state.busy} onClick={() => draft.remove(note.id)}><Icon name="close" size={13}/></button>
        </div>
        {note.stamp && <span className="pdf-note-stamp">{note.stamp}</span>}
        {note.group && note.returned?.groupInstruction && <p className="group-instruction-sent"><span className="group-instruction-label">{groupName(note.group)}</span>{note.returned.groupInstruction}</p>}
        {note.quote && <blockquote data-kind={note.kind}>{note.quote}</blockquote>}
        {!note.returned && !note.chat && !note.strip.startsWith('paper:') && note.round !== task.review?.round && <small>{t('From review round {n}', { n: note.round })}</small>}
        <textarea data-note-id={note.id} aria-label={t('Comment {n}', { n: index + 1 })} placeholder={note.kind === 'delete' ? t('Replace with… (leave empty to delete)') : note.group ? t('Comment for {group} (optional)', { group: groupName(note.group) }) : note.chat ? t('Add a comment…') : t('What should change here?')} rows={1} value={note.comment} readOnly={state.busy} onChange={event => { syncNoteHeight(event.currentTarget); draft.edit(note.id, event.target.value); if (event.target.value) onInteract?.(); }} onKeyDown={event => { if (!isFindShortcut(event)) event.stopPropagation(); }}/>
      </div>)}
      {state.notes.some(note => note.group) && <textarea className="review-group-instructions" aria-label={t('Instructions for color groups')} placeholder={t('What should change in each color group?')} rows={2} value={state.instructions} readOnly={state.busy} onChange={event => { draft.instructions(event.target.value); if (event.target.value) onInteract?.(); }}/>}
    </div>}
  </div>;
}
