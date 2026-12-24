import { useEffect, useId, useState } from 'react';
import type { QueuedRunSummary } from '../shared.ts';
import { t, tn } from './i18n.ts';
import { Icon } from './icons.tsx';
import './queued-runs.css';

// Matches T3 Code QueuedRunsControl: > 3 queued messages collapse to the first 2 + "Show all {n} queued".
export const QUEUE_VISIBLE_ROWS = 3;

export interface QueuedRunsControlProps {
  queuedRuns: readonly QueuedRunSummary[];
  isRunning: boolean;
  isMac: boolean;
  editingRunId: string | null;
  busyRunId: string | null;
  disabled?: boolean;
  onPromote: (runId: string) => void;
  onEdit: (run: QueuedRunSummary) => void;
  onCancelEdit: () => void;
  onReorder: (runId: string, direction: 'up' | 'down') => void;
  onRemove: (runId: string) => void;
}

export function QueuedRunsControl({
  queuedRuns,
  isRunning,
  isMac,
  editingRunId,
  busyRunId,
  disabled = false,
  onPromote,
  onEdit,
  onCancelEdit,
  onReorder,
  onRemove,
}: QueuedRunsControlProps) {
  const listId = useId();
  const [showAll, setShowAll] = useState(false);

  const collapsible = queuedRuns.length > QUEUE_VISIBLE_ROWS;
  const collapsedCount = QUEUE_VISIBLE_ROWS - 1;
  const editingIndex = editingRunId !== null ? queuedRuns.findIndex(item => item.id === editingRunId) : -1;
  useEffect(() => {
    if (collapsible && editingIndex >= collapsedCount) setShowAll(true);
  }, [collapsible, editingIndex, collapsedCount]);

  if (queuedRuns.length === 0) return null;

  const effectiveShowAll = showAll || (collapsible && editingIndex >= collapsedCount);
  const visibleRuns = collapsible && !effectiveShowAll ? queuedRuns.slice(0, collapsedCount) : queuedRuns;
  const controlsDisabled = disabled || busyRunId !== null;

  return (
    <section
      className="queued-runs"
      data-queued-runs="true"
      aria-label={tn(queuedRuns.length, '{n} queued message', '{n} queued messages')}
    >
      <span className="queued-runs-sr" aria-live="polite">
        {tn(queuedRuns.length, '{n} queued', '{n} queued')}
      </span>
      <ol id={listId} role="list" className="queued-runs-list">
        {visibleRuns.map((run, index) => {
          const isEditing = editingRunId === run.id;
          const isFirst = index === 0;
          const isLast = index === queuedRuns.length - 1;
          const position = index + 1;
          const hasChips = Boolean(run.skill || run.sendsFeedback || run.notesCount || run.attachments?.length);
          const sendNowTitle = isFirst
            ? isRunning
              ? (isMac ? t('Send into the current turn (⌘↵)') : t('Send into the current turn (Ctrl+↵)'))
              : (isMac ? t('Start a turn with this message (⌘↵)') : t('Start a turn with this message (Ctrl+↵)'))
            : isRunning
              ? t('Send into the current turn')
              : t('Start a turn with this message');

          return (
            <li
              key={run.id}
              className="queued-run-item"
              data-queued-run-id={run.id}
              data-editing={isEditing ? 'true' : undefined}
              aria-posinset={position}
              aria-setsize={queuedRuns.length}
              aria-current={isEditing ? 'true' : undefined}
            >
              <div className="queued-run-bubble">
                {hasChips && (
                  <div className="queued-run-chips">
                    {run.skill && <span className="queued-run-chip">{run.skill.name}</span>}
                    {run.sendsFeedback && <span className="queued-run-chip">{t('Review feedback')}</span>}
                    {run.notesCount ? (
                      <span className="queued-run-chip">{tn(run.notesCount, '{n} note', '{n} notes')}</span>
                    ) : null}
                    {run.attachments?.length ? (
                      <span className="queued-run-chip">{tn(run.attachments.length, '{n} attachment', '{n} attachments')}</span>
                    ) : null}
                  </div>
                )}
                {run.text.trim() ? (
                  <p className="queued-run-text">{run.text}</p>
                ) : !hasChips ? (
                  <p className="queued-run-text">{t('Queued message')}</p>
                ) : null}
              </div>

              <div className="queued-run-actions">
                {isEditing ? (
                  <>
                    <span className="queued-run-editing-label" data-editing-queued-label="true">
                      {t('Editing in the composer')}
                    </span>
                    <button
                      type="button"
                      className="queued-run-cancel-edit"
                      data-queue-action="cancel-edit"
                      aria-label={t('Cancel editing queued message')}
                      onPointerDown={event => event.preventDefault()}
                      onClick={onCancelEdit}
                    >
                      {t('Cancel')}
                    </button>
                  </>
                ) : (
                  <>
                    {queuedRuns.length > 1 && (
                      <span className="queued-run-move-group">
                        <button
                          type="button"
                          className="queued-run-action"
                          data-queue-action="move-up"
                          aria-label={t('Move queued message {n} up', { n: position })}
                          title={t('Move up')}
                          disabled={controlsDisabled || isFirst}
                          onPointerDown={event => event.preventDefault()}
                          onClick={() => onReorder(run.id, 'up')}
                        >
                          <Icon name="chevronUp" size={13}/>
                        </button>
                        <button
                          type="button"
                          className="queued-run-action"
                          data-queue-action="move-down"
                          aria-label={t('Move queued message {n} down', { n: position })}
                          title={t('Move down')}
                          disabled={controlsDisabled || isLast}
                          onPointerDown={event => event.preventDefault()}
                          onClick={() => {
                            if (collapsible && !effectiveShowAll && index === visibleRuns.length - 1) setShowAll(true);
                            onReorder(run.id, 'down');
                          }}
                        >
                          <Icon name="chevronDown" size={13}/>
                        </button>
                      </span>
                    )}
                    <button
                      type="button"
                      className="queued-run-action queued-run-promote"
                      data-queue-action="promote"
                      aria-label={t('Send queued message {n} now', { n: position })}
                      title={sendNowTitle}
                      disabled={controlsDisabled}
                      onPointerDown={event => event.preventDefault()}
                      onClick={() => onPromote(run.id)}
                    >
                      <Icon name="arrowUp" size={13}/>
                      <span className="queued-run-promote-label">{t('Send now')}</span>
                      {isFirst && (
                        <span className="queued-run-kbd" aria-hidden="true">
                          <kbd>{isMac ? '⌘' : 'Ctrl'}</kbd>
                          <kbd>↵</kbd>
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      className="queued-run-action"
                      data-queue-action="edit"
                      aria-label={t('Edit queued message {n}', { n: position })}
                      title={t('Edit in the composer')}
                      disabled={controlsDisabled || !run.editable}
                      onPointerDown={event => event.preventDefault()}
                      onClick={() => {
                        setShowAll(true);
                        onEdit(run);
                      }}
                    >
                      <Icon name="pencil" size={13}/>
                    </button>
                    <button
                      type="button"
                      className="queued-run-action queued-run-remove"
                      data-queue-action="remove"
                      aria-label={t('Remove queued message {n}', { n: position })}
                      title={t('Remove from queue')}
                      disabled={controlsDisabled}
                      onPointerDown={event => event.preventDefault()}
                      onClick={() => onRemove(run.id)}
                    >
                      <Icon name="close" size={13}/>
                    </button>
                  </>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      {collapsible && (
        <button
          type="button"
          className="queued-runs-toggle"
          data-queue-toggle="true"
          aria-expanded={effectiveShowAll}
          aria-controls={listId}
          onPointerDown={event => event.preventDefault()}
          onClick={() => setShowAll(prev => !prev)}
        >
          <span>{effectiveShowAll ? t('Show fewer') : t('Show all {n} queued', { n: queuedRuns.length })}</span>
          <Icon name={effectiveShowAll ? 'chevronUp' : 'chevronDown'} size={13}/>
        </button>
      )}
    </section>
  );
}
