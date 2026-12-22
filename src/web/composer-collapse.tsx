import { memo, type ReactNode } from 'react';
import type { Skill } from '../shared.ts';
import { t, tn, useLanguage } from './i18n.ts';
import { Icon } from './icons.tsx';

export const COLLAPSE_MIN_TEXTAREA_HEIGHT_PX = 110;
export const COLLAPSE_MIN_LINES = 4;
export const COLLAPSE_MIN_SCROLL_UP_PX = 160;

export function countDraftLines(text: string): number {
  if (!text) return 0;
  return text.replace(/\r\n?/g, '\n').split('\n').length;
}

export function isTallComposerDraft(input: {
  readonly text: string;
  readonly textareaHeight: number;
  readonly pastedCount?: number;
}): boolean {
  const hasContent = input.text.trim().length > 0 || (input.pastedCount ?? 0) > 0;
  if (!hasContent) return false;
  return (
    input.textareaHeight >= COLLAPSE_MIN_TEXTAREA_HEIGHT_PX ||
    countDraftLines(input.text) >= COLLAPSE_MIN_LINES
  );
}

export function shouldAutoCollapseComposer(input: {
  readonly tallDraft: boolean;
  readonly scrolledUp?: boolean;
  readonly scrollDistanceFromBottom?: number;
  readonly focused: boolean;
  readonly manuallyExpanded: boolean;
  readonly stashMenuOpen?: boolean;
  readonly editingQueued?: boolean;
  readonly awaitingManual?: boolean;
  readonly dragging?: boolean;
}): boolean {
  if (
    !input.tallDraft ||
    input.focused ||
    input.manuallyExpanded ||
    input.stashMenuOpen ||
    input.editingQueued ||
    input.awaitingManual ||
    input.dragging
  ) {
    return false;
  }
  if (input.scrolledUp !== undefined) return input.scrolledUp;
  return (input.scrollDistanceFromBottom ?? 0) >= COLLAPSE_MIN_SCROLL_UP_PX;
}

export function collapsedDraftPreviewText(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

/**
 * Compact 1-line preview bar shown when a tall multi-line draft is auto-collapsed
 * while the user scrolls up to read earlier messages in the conversation.
 * Clicking or activating the preview expands the full composer; Send/Stop stays reachable.
 */
export const CollapsedComposerPromptPreview = memo(function CollapsedComposerPromptPreview({
  text,
  skill,
  pastedCount = 0,
  attachmentCount = 0,
  onExpand,
  action,
}: {
  text: string;
  skill?: Skill | null;
  pastedCount?: number;
  attachmentCount?: number;
  onExpand: () => void;
  action?: ReactNode;
}) {
  useLanguage();
  const preview = collapsedDraftPreviewText(text);

  return (
    <div className="composer-collapsed-bar" data-collapsed-composer-bar="true">
      <button
        type="button"
        className="composer-collapsed-preview"
        data-collapsed-composer-preview="true"
        aria-label={t('Expand composer')}
        onPointerDown={event => event.preventDefault()}
        onClick={onExpand}
      >
        <span className="composer-collapsed-leading">
          {skill && <span className="composer-collapsed-skill">{skill.name}</span>}
          <span className="composer-collapsed-text">
            {preview ||
              (pastedCount > 0
                ? tn(pastedCount, '{n} pasted block', '{n} pasted blocks')
                : t('Draft in progress'))}
          </span>
        </span>
        {(pastedCount > 0 || attachmentCount > 0) && (
          <span className="composer-collapsed-meta" aria-hidden="true">
            {pastedCount > 0 && (
              <span className="composer-collapsed-pill">
                {tn(pastedCount, '{n} paste', '{n} pastes')}
              </span>
            )}
            {attachmentCount > 0 && (
              <span className="composer-collapsed-pill">
                {tn(attachmentCount, '{n} file', '{n} files')}
              </span>
            )}
          </span>
        )}
        <span className="composer-collapsed-chevron" aria-hidden="true">
          <Icon name="chevronUp" size={14} />
        </span>
      </button>
      {action && <div className="composer-collapsed-actions">{action}</div>}
    </div>
  );
});
