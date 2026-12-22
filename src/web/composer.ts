import type { BrowserResourceInput, FollowUpBehavior, NoteSummary, ReviewSummary } from '../shared.ts';
import { requestId } from './request-id.ts';
import { sendsMessage as baseSendsMessage } from '../../engine/src/web/send-key.ts';
import { loadSendKeyPreference, type SendKeyPreference } from './send-key-preferences.ts';
export { reviewInstructions } from '../conversation.ts';

type SendKey = Parameters<typeof baseSendsMessage>[0];
/** IME composition guard covering standard isComposing and Safari's keyCode 229 ordering quirk. */
export function isImeComposing(event: { isComposing?: boolean; keyCode?: number }): boolean {
  return Boolean(event.isComposing || event.keyCode === 229);
}

export function sendsMessage(event: SendKey, touch: boolean, preference: SendKeyPreference = loadSendKeyPreference()) {
  if (preference === 'mod-enter') {
    if (event.key !== 'Enter' || isImeComposing(event)) return false;
    return event.metaKey || event.ctrlKey;
  }
  return baseSendsMessage(event, touch);
}

/** True when `pos` lies before the first newline (logical first line). */
export function isCaretOnFirstLine(text: string, pos: number): boolean {
  if (!text) return true;
  const clamped = Math.max(0, Math.min(pos, text.length));
  return !text.slice(0, clamped).includes('\n');
}

/** True when `pos` lies after the last newline (logical last line). */
export function isCaretOnLastLine(text: string, pos: number): boolean {
  if (!text) return true;
  const clamped = Math.max(0, Math.min(pos, text.length));
  return !text.slice(clamped).includes('\n');
}

export interface PromptHistoryState {
  readonly entries: readonly string[];
  readonly index: number;
  readonly draft: string;
  readonly current: string;
}

export const INITIAL_PROMPT_HISTORY_STATE: PromptHistoryState = {
  entries: [],
  index: -1,
  draft: '',
  current: '',
};

export function resetPromptHistory(): PromptHistoryState {
  return INITIAL_PROMPT_HISTORY_STATE;
}

export interface PromptHistoryStepResult {
  readonly state: PromptHistoryState;
  readonly value: string;
  readonly changed: boolean;
}

/**
 * Pure state machine for T3/CLI-style ArrowUp/ArrowDown prompt history navigation.
 * Preserves the user's in-progress draft when stepping backward, stays clamped at
 * the oldest entry, restores the draft past the newest entry, and exits history
 * mode automatically if the recalled text has been manually edited.
 */
export function stepPromptHistory(input: {
  readonly direction: 'backward' | 'forward';
  readonly state: PromptHistoryState;
  readonly value: string;
  readonly entries: readonly string[];
}): PromptHistoryStepResult | null {
  const { direction, value, entries } = input;
  const state = input.state.index !== -1 && input.state.current !== value
    ? INITIAL_PROMPT_HISTORY_STATE
    : input.state;

  if (direction === 'backward') {
    if (state.index === -1) {
      if (!entries.length) return null;
      const list = entries[entries.length - 1] === value ? entries.slice(0, -1) : [...entries];
      if (!list.length) return null;
      const index = list.length - 1;
      const nextValue = list[index];
      return {
        state: { entries: list, index, draft: value, current: nextValue },
        value: nextValue,
        changed: true,
      };
    }
    if (state.index === 0) {
      return { state, value: state.current, changed: false };
    }
    const index = state.index - 1;
    const nextValue = state.entries[index];
    return {
      state: { ...state, index, current: nextValue },
      value: nextValue,
      changed: true,
    };
  }

  if (state.index === -1) return null;
  if (state.index < state.entries.length - 1) {
    const index = state.index + 1;
    const nextValue = state.entries[index];
    return {
      state: { ...state, index, current: nextValue },
      value: nextValue,
      changed: true,
    };
  }
  return {
    state: INITIAL_PROMPT_HISTORY_STATE,
    value: state.draft,
    changed: true,
  };
}

export type ComposerEscapeAction = 'close-menu' | 'cancel-edit' | 'none';

/** Escape hierarchy inside Composer: close skill menu -> cancel queued edit -> preserve draft. */
export function resolveComposerEscapeAction(input: {
  readonly composing: boolean;
  readonly menuOpen: boolean;
  readonly editingQueued: boolean;
}): ComposerEscapeAction {
  if (input.composing) return 'none';
  if (input.menuOpen) return 'close-menu';
  if (input.editingQueued) return 'cancel-edit';
  return 'none';
}

const INTERACTIVE_COMPOSER_SELECTOR = [
  'button', 'a', 'input', 'select', 'textarea', 'label', 'summary', 'details',
  '[popover]', '[role="button"]', '[role="dialog"]', '[role="menu"]', '[role="menuitem"]',
  '[role="menuitemradio"]', '[role="menuitemcheckbox"]', '[role="option"]', '[role="listbox"]',
  '[role="tablist"]', '[role="tab"]', '[role="radiogroup"]', '[role="radio"]',
  '[contenteditable="true"]',
  '.review-draft', '.composer-attachments', '.composer-pasted-chips', '.composer-collapsed-bar', '.composer-collapsed-preview', '.composer-stash-bar', '.composer-stash-menu', '.message-attachments', '.browser-resources', '.browser-resource-card', '.skill-chip',
  '.attachment-error', '.attachment-agent-hint',
  '.agent-picker-panel', '.task-permissions-menu', '.context-panel', '.action-menu',
].join(', ');

/** True when a click target inside the composer card belongs to an interactive control. */
export function isInteractiveComposerTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const element = 'closest' in target && typeof (target as Element).closest === 'function'
    ? (target as Element)
    : 'parentElement' in target
      ? (target as Node).parentElement
      : null;
  return Boolean(element?.closest(INTERACTIVE_COMPOSER_SELECTOR));
}

type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
// Feedback sends the unsent review updates on their own; a skill runs with or without text.
export type Message = { text: string; requestKey: string; feedback?: true; skill?: string; attachments?: string[]; browserResources?: BrowserResourceInput[]; notes?: NoteSummary[]; dispatch?: FollowUpBehavior };

// The server counts undelivered feedback events, excluding those already queued.
// Older summaries only report decision totals; a confirmed zero takes precedence.
export const unsentReviewFeedback = (review: ReviewSummary | null) => review?.unsent ?? ['accepted', 'rejected', 'commented'].reduce((count, kind) => count + (review?.counts?.[kind] || 0), 0);

// Acceptance alone needs no extra agent turn. Confirmed delivery clears the chip,
// including when an older server still reports cumulative comment counts.
export const pendingReviewFeedback = (review: ReviewSummary | null) => {
  const unsent = unsentReviewFeedback(review);
  return unsent && ((review?.comments ?? review?.counts?.commented ?? 0) > 0 || (review?.counts?.rejected || 0) > 0) ? unsent : 0;
};

// Keep the submission identity separate from text being edited while a request
// is in flight. Feedback is its own submission and never consumes the draft.
export class ComposerDraft {
  text: string;
  sending = false;
  sendingSource: 'draft' | 'feedback' | null = null;
  private revision = 0;
  private requestKeys: Record<'draft' | 'feedback', string>;
  private listeners = new Set<() => void>();
  private snapshot: { text: string; sending: boolean; sendingSource: 'draft' | 'feedback' | null };
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getSnapshot = () => this.snapshot;
  private changed() { this.snapshot = { text: this.text, sending: this.sending, sendingSource: this.sendingSource }; for (const listener of this.listeners) listener(); }

  constructor(private key: string, private storage: DraftStorage, private newId: () => string) {
    this.text = storage.getItem(key) || '';
    this.requestKeys = { draft: newId(), feedback: newId() };
    this.snapshot = { text: this.text, sending: this.sending, sendingSource: this.sendingSource };
  }

  edit(text: string) {
    this.text = text;
    this.revision++;
    this.requestKeys.draft = this.newId();
    this.storage.setItem(this.key, text);
    this.changed();
  }

  async submit(source: 'draft' | 'feedback', send: (message: Message) => Promise<unknown>, skill?: string, attachments: string[] = [], notes: NoteSummary[] = [], instructions = '', browserResources: BrowserResourceInput[] = [], dispatch?: FollowUpBehavior): Promise<boolean> {
    const draftText = this.text;
    const instructionsText = instructions.trim() ? instructions.trimEnd() : '';
    const text = source === 'draft' ? [draftText.trim(), instructionsText].filter(Boolean).join('\n\n') : '';
    if (this.sending || (source === 'draft' && !text.trim() && !skill && !attachments.length && !browserResources.length && !notes.length)) return false;
    const requestStorage = this.key + (source === 'draft' ? ':request' : ':feedback-request');
    const requestKeyParts = [text, skill || '', attachments, notes, ...(browserResources.length ? [browserResources.map(r => r.id)] : []), ...(dispatch ? [dispatch] : [])];
    this.requestKeys[source] = requestId(this.storage, requestStorage, JSON.stringify(requestKeyParts), this.newId);
    this.sending = true; this.sendingSource = source;
    this.changed();
    const revision = this.revision;
    const requestKey = this.requestKeys[source], savedRequest = this.storage.getItem(requestStorage);
    try {
      await send({ text, requestKey, ...(source === 'feedback' ? { feedback: true as const } : {}), ...(notes.length ? { notes } : {}), ...(skill ? { skill } : {}), ...(source === 'draft' && attachments.length ? { attachments } : {}), ...(source === 'draft' && browserResources.length ? { browserResources } : {}), ...(dispatch ? { dispatch } : {}) });
      if (this.storage.getItem(requestStorage) === savedRequest) this.storage.removeItem(requestStorage);
      if (source === 'draft' && this.revision === revision) {
        // A task can be reopened while its previous request is still pending.
        // Preserve a newer draft saved by that mounted composer or another tab.
        const saved = this.storage.getItem(this.key);
        if (saved === draftText || saved === null) {
          this.text = '';
          this.storage.removeItem(this.key);
        } else this.text = saved;
      }
      if (source === 'feedback' || this.revision === revision) this.requestKeys[source] = this.newId();
      return true;
    } finally {
      this.sending = false; this.sendingSource = null;
      this.changed();
    }
  }
}

// New tasks start from a single prompt, like a chat. The sidebar title is its
// first line, shortened at a word boundary.
export function taskTitle(text: string) {
  const line = (text.split('\n').find(value => value.trim()) || '').replace(/^[\s#>*+-]+/, '').replace(/\s+/g, ' ').trim().replace(/\.$/, '');
  if (!line) return 'Untitled task';
  if (line.length <= 80) return line;
  const cut = line.slice(0, 80), space = cut.lastIndexOf(' ');
  return (space > 40 ? cut.slice(0, space) : cut).replace(/[\s,.;:]+$/, '') + '…';
}
