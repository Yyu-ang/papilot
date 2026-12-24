import { memo, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { TimelineItem, UserMessageIntent } from '../shared.ts';
import { locale, t, useLanguage } from './i18n.ts';
import { Icon } from './icons.tsx';
import { copyText, viewOf } from './owner-window.ts';
import {
  buildMessageLink,
  formatDayAwareTimestamp,
  formatFullTimestampTooltip,
  shouldCollapseUserMessage,
} from './message-actions.ts';
import './message-actions.css';

export const REVEAL_COLLAPSED_EVENT = 'papilot:reveal-collapsed';

export function DayAwareTime({ timestamp, className }: { timestamp: number; className?: string }) {
  useLanguage();
  const activeLocale = locale();
  const shortLabel = formatDayAwareTimestamp(timestamp, {
    locale: activeLocale,
    formatYesterday: clock => t('Yesterday {time}', { time: clock }),
  });
  if (!shortLabel) return null;
  const fullLabel = formatFullTimestampTooltip(timestamp, { locale: activeLocale });
  const iso = Number.isFinite(timestamp) && timestamp > 0 ? new Date(timestamp).toISOString() : undefined;
  return (
    <time
      className={className ? `msg-timestamp ${className}` : 'msg-timestamp'}
      dateTime={iso}
      title={fullLabel}
      aria-label={fullLabel}
    >
      {shortLabel}
    </time>
  );
}

export const MessageIconCopyButton = memo(function MessageIconCopyButton({
  text,
  label,
  copiedLabel,
  icon = 'copy',
  dataAction = 'copy',
}: {
  text: string;
  label?: string;
  copiedLabel?: string;
  icon?: string;
  dataAction?: string;
}) {
  useLanguage();
  const [copied, setCopied] = useState(false);
  const [repeatCount, setRepeatCount] = useState(0);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied, repeatCount]);

  const idleText = label ?? t('Copy message');
  const doneText = copiedLabel ?? t('Copied');
  const activeText = copied ? doneText : idleText;

  async function handleCopy(button: HTMLElement) {
    if (await copyText(text, button)) {
      setCopied(true);
      setRepeatCount(count => count + 1);
    }
  }

  return (
    <>
      <button
        type="button"
        className="msg-action-btn"
        data-msg-action={dataAction}
        data-copied={copied ? '' : undefined}
        aria-label={activeText}
        title={activeText}
        onClick={event => void handleCopy(event.currentTarget)}
      >
        <Icon name={copied ? 'check' : icon} size={13} />
      </button>
      <span className="sr-only" role="status" aria-live="polite">
        {copied ? (repeatCount % 2 === 0 ? `${doneText}\u00a0` : doneText) : ''}
      </span>
    </>
  );
});

export function UserMessageIntentMarker({
  intent,
  unread,
}: {
  intent: UserMessageIntent;
  unread: boolean;
}) {
  useLanguage();
  const tooltip = unread
    ? t('Waiting for the agent to read this message between steps.')
    : intent === 'promoted_queued_to_steer'
      ? t('Originally queued, then promoted to steer the active turn')
      : t('Steered the active turn');
  return (
    <div
      className="user-message-intent"
      data-user-message-intent={intent}
      data-user-message-unread={unread ? 'true' : undefined}
      title={tooltip}
    >
      <Icon name="redo" size={12} />
      <span>{unread ? t('Steer, waiting to be read') : t('Steer')}</span>
    </div>
  );
}

export function UserMessageActions({
  taskId,
  itemId,
  createdAt,
  copyText: textToCopy,
  canEdit,
  editDisabled,
  onEdit,
  placement,
}: {
  taskId: string;
  itemId: string;
  createdAt: number;
  copyText: string;
  canEdit: boolean;
  editDisabled: boolean;
  onEdit?: () => void;
  placement: 'below' | 'float';
}) {
  useLanguage();
  const linkUrl = buildMessageLink(taskId, itemId);
  return (
    <div
      className={`message-actions user-message-actions ${placement === 'float' ? 'user-actions-float' : 'user-actions-below'}`}
      data-user-actions-placement={placement}
    >
      <DayAwareTime timestamp={createdAt} />
      <div className="msg-action-group">
        {canEdit && onEdit && (
          <button
            type="button"
            className="msg-action-btn"
            data-msg-action="edit"
            disabled={editDisabled}
            aria-label={t('Edit from here')}
            title={editDisabled ? t('Wait for the current turn to finish before editing') : t('Edit from here')}
            onClick={onEdit}
          >
            <Icon name="pen" size={13} />
          </button>
        )}
        {textToCopy && (
          <MessageIconCopyButton
            text={textToCopy}
            label={t('Copy message')}
            copiedLabel={t('Copied')}
            icon="copy"
            dataAction="copy"
          />
        )}
        <MessageIconCopyButton
          text={linkUrl}
          label={t('Copy message link')}
          copiedLabel={t('Link copied')}
          icon="link"
          dataAction="copy-link"
        />
      </div>
    </div>
  );
}

export function AssistantMessageActions({
  item,
  alwaysVisible,
  canReply,
  onReply,
  canFork,
  onFork,
}: {
  item: TimelineItem;
  alwaysVisible: boolean;
  canReply: boolean;
  onReply?: () => void;
  canFork: boolean;
  onFork?: () => Promise<void> | void;
}) {
  useLanguage();
  const [forking, setForking] = useState(false);
  const streaming = item.status === 'inProgress';
  const hasText = Boolean(item.text.trim());

  async function handleFork() {
    if (!onFork || forking) return;
    setForking(true);
    try {
      await onFork();
    } finally {
      setForking(false);
    }
  }

  return (
    <div
      className="message-actions assistant-message-actions"
      data-always-visible={alwaysVisible && !streaming ? 'true' : undefined}
    >
      <div className="msg-action-group">
        {!streaming && hasText && (
          <MessageIconCopyButton
            text={item.text}
            label={t('Copy message')}
            copiedLabel={t('Copied')}
            icon="copy"
            dataAction="copy"
          />
        )}
        {!streaming && canFork && onFork && (
          <button
            type="button"
            className="msg-action-btn"
            data-msg-action="fork"
            data-busy={forking ? 'true' : undefined}
            disabled={forking}
            aria-busy={forking || undefined}
            aria-label={t('Fork from this response')}
            title={t('Fork from this response')}
            onClick={() => void handleFork()}
          >
            <Icon name="gitFork" size={13} />
          </button>
        )}
        {!streaming && hasText && canReply && onReply && (
          <button
            type="button"
            className="msg-action-btn"
            data-msg-action="reply"
            aria-label={t('Reply to this response')}
            title={t('Reply to this response')}
            onClick={onReply}
          >
            <Icon name="reply" size={13} />
          </button>
        )}
      </div>
      {!streaming && <DayAwareTime timestamp={item.createdAt} />}
    </div>
  );
}

export function CollapsibleUserMessageBody({
  children,
  enabled = true,
}: {
  children: ReactNode;
  enabled?: boolean;
}) {
  useLanguage();
  const foldRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [canCollapse, setCanCollapse] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const canCollapseRef = useRef(false);
  canCollapseRef.current = canCollapse;

  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!enabled || !content) {
      setCanCollapse(false);
      return;
    }
    const measure = (height: number) => {
      const next = shouldCollapseUserMessage(height, canCollapseRef.current);
      if (next !== canCollapseRef.current) {
        canCollapseRef.current = next;
        setCanCollapse(next);
      }
    };
    measure(content.offsetHeight);
    const view = viewOf(content) as Window & typeof globalThis;
    if (typeof view.ResizeObserver !== 'function') return;
    const observer = new view.ResizeObserver(entries => {
      const entry = entries.at(-1);
      const height = entry?.borderBoxSize?.[0]?.blockSize ?? content.offsetHeight;
      measure(height);
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [enabled]);

  useEffect(() => {
    const fold = foldRef.current;
    if (!fold) return;
    const onReveal = () => {
      setExpanded(true);
    };
    fold.addEventListener(REVEAL_COLLAPSED_EVENT, onReveal);
    return () => fold.removeEventListener(REVEAL_COLLAPSED_EVENT, onReveal);
  }, []);

  const isCollapsed = enabled && canCollapse && !expanded;

  return (
    <div className="user-message-collapsible">
      <div
        ref={foldRef}
        className={isCollapsed ? 'user-message-fold is-collapsed' : 'user-message-fold'}
        data-user-message-body="true"
        data-user-message-collapsible={canCollapse ? 'true' : 'false'}
        data-user-message-collapsed={isCollapsed ? 'true' : 'false'}
        data-user-message-fade={isCollapsed ? 'true' : 'false'}
      >
        <div ref={contentRef} className="user-message-fold-content">
          {children}
        </div>
      </div>
      {canCollapse && (
        <div className="user-message-collapse-footer">
          <button
            type="button"
            className="user-message-collapse-toggle"
            data-user-collapse-toggle="true"
            aria-expanded={expanded}
            onClick={() => setExpanded(value => !value)}
          >
            {expanded ? t('Show less') : t('Show full message')}
          </button>
        </div>
      )}
    </div>
  );
}

export function EditMessageDialog({
  open,
  preview,
  canFork,
  forking,
  error,
  onEditInComposer,
  onForkBefore,
  onClose,
}: {
  open: boolean;
  preview: string;
  canFork: boolean;
  forking: boolean;
  error: string;
  onEditInComposer: () => void;
  onForkBefore: () => void;
  onClose: () => void;
}) {
  useLanguage();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.setAttribute('closedby', 'any');
    if (open) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open]);

  // Safari fallback for closedby="any" light dismiss (modern-web-guidance: light-dismiss-a-dialog).
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || !open) return;
    if ('closedBy' in HTMLDialogElement.prototype) return;
    const isOutside = (event: PointerEvent) => {
      const rect = dialog.getBoundingClientRect();
      return (
        event.clientX < rect.left
        || event.clientX > rect.right
        || event.clientY < rect.top
        || event.clientY > rect.bottom
      );
    };
    let pressedOutside = false;
    const onPointerDown = (event: PointerEvent) => {
      pressedOutside = isOutside(event);
    };
    const onPointerUp = (event: PointerEvent) => {
      if (!forking && pressedOutside && isOutside(event)) dialog.close();
      pressedOutside = false;
    };
    dialog.addEventListener('pointerdown', onPointerDown);
    dialog.addEventListener('pointerup', onPointerUp);
    return () => {
      dialog.removeEventListener('pointerdown', onPointerDown);
      dialog.removeEventListener('pointerup', onPointerUp);
    };
  }, [open, forking]);

  if (!open) return null;

  return (
    <dialog
      ref={dialogRef}
      className="edit-message-dialog"
      aria-labelledby={titleId}
      aria-describedby={descId}
      onCancel={event => {
        if (forking) {
          event.preventDefault();
          return;
        }
      }}
      onClose={event => {
        event.currentTarget.returnValue = '';
        onClose();
      }}
    >
      <div className="edit-message-dialog-head">
        <h2 id={titleId}>{t('Edit message')}</h2>
        <button
          type="button"
          className="icon-button"
          aria-label={t('Close')}
          disabled={forking}
          onClick={() => dialogRef.current?.close()}
        >
          <Icon name="close" size={14} />
        </button>
      </div>
      <p id={descId} className="edit-message-dialog-desc">
        {t('Reuse this prompt in the composer (any current draft is stashed, attachments and notes are not copied), or fork a new task on a fresh manuscript copy with earlier history.')}
      </p>
      {preview && (
        <blockquote className="edit-message-dialog-preview">{preview}</blockquote>
      )}
      {error && (
        <p className="inline-error" role="alert">{error}</p>
      )}
      <div className="edit-message-dialog-actions">
        <button
          type="button"
          className="button ghost compact"
          disabled={forking}
          onClick={() => dialogRef.current?.close()}
        >
          {t('Cancel')}
        </button>
        {canFork && (
          <button
            type="button"
            className="button secondary compact"
            data-edit-dialog-action="fork"
            disabled={forking}
            aria-busy={forking || undefined}
            onClick={onForkBefore}
          >
            <Icon name="gitFork" size={13} />
            {forking ? t('Forking…') : t('Fork from before this message')}
          </button>
        )}
        <button
          type="button"
          className="button primary compact"
          data-edit-dialog-action="composer"
          autoFocus
          disabled={forking}
          onClick={onEditInComposer}
        >
          <Icon name="pen" size={13} />
          {t('Edit in composer')}
        </button>
      </div>
    </dialog>
  );
}
