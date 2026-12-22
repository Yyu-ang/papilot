import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { t, tn, useLanguage } from './i18n.ts';
import { Icon } from './icons.tsx';
import {
  getPastedTextDraft,
  pastedChunkSummary,
  type PastedTextChunk,
  type PastedTextDraft,
} from './composer-pasted.ts';

export function usePastedTextDraft(key: string) {
  const draft = useMemo(() => getPastedTextDraft(key), [key]);
  const snapshot = useSyncExternalStore(draft.subscribe, draft.getSnapshot);
  return { draft, chunks: snapshot.chunks };
}

function pastedChipLabel(lines: number, sizeLabel: string): string {
  return tn(
    lines,
    'Pasted text ({n} line, {size})',
    'Pasted text ({n} lines, {size})',
    { size: sizeLabel },
  );
}

function pastedChipCompactTitle(lines: number, sizeLabel: string): string {
  return tn(
    lines,
    '{n} line, {size}',
    '{n} lines, {size}',
    { size: sizeLabel },
  );
}

function PastedTextDialog({
  chunk,
  disabled,
  onSave,
  onInline,
  onRemove,
  onClose,
}: {
  chunk: PastedTextChunk;
  disabled?: boolean;
  onSave: (text: string) => void;
  onInline: (text: string) => void;
  onRemove: () => void;
  onClose: () => void;
}) {
  useLanguage();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cardRef = useRef<HTMLElement>(null);
  const titleId = useId();
  const [text, setText] = useState(chunk.text);
  const summary = useMemo(() => pastedChunkSummary({ text }), [text]);
  const dirty = text !== chunk.text;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();

    // Always attach outside-card pointerdown/pointerup light-dismiss because
    // .modal-backdrop fills the viewport so clicks outside the card hit <dialog>,
    // not ::backdrop (meaning native closedby="any" never sees them on Chrome/Electron).
    let pressedOutside = false;
    const isOutsideCard = (event: PointerEvent) => {
      const card = cardRef.current;
      if (!card) return false;
      const rect = card.getBoundingClientRect();
      return (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      );
    };
    const onPointerDown = (event: PointerEvent) => {
      pressedOutside = isOutsideCard(event);
    };
    const onPointerUp = (event: PointerEvent) => {
      if (pressedOutside && isOutsideCard(event)) dialog.close();
      pressedOutside = false;
    };
    dialog.addEventListener('pointerdown', onPointerDown);
    dialog.addEventListener('pointerup', onPointerUp);
    return () => {
      dialog.removeEventListener('pointerdown', onPointerDown);
      dialog.removeEventListener('pointerup', onPointerUp);
      if (dialog.open) dialog.close();
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      closedby="any"
      className="modal-backdrop pasted-dialog-backdrop"
      aria-labelledby={titleId}
      onClose={onClose}
    >
      <section ref={cardRef} className="modal pasted-dialog">
        <button
          type="button"
          className="icon-button modal-close"
          aria-label={t('Close')}
          onClick={() => dialogRef.current?.close()}
        >
          <Icon name="close" size={16} />
        </button>
        <h2 id={titleId}>
          <Icon name="paper" size={16} />
          <span>{pastedChipLabel(summary.lines, summary.sizeLabel)}</span>
        </h2>
        <textarea
          className="pasted-dialog-editor"
          aria-label={t('Pasted text content')}
          value={text}
          readOnly={disabled}
          spellCheck={false}
          autoFocus
          onChange={event => setText(event.target.value)}
          onKeyDown={event => {
            if (
              event.key === 'Enter' &&
              (event.metaKey || event.ctrlKey) &&
              !event.shiftKey &&
              !event.altKey &&
              !event.nativeEvent.isComposing &&
              event.nativeEvent.keyCode !== 229
            ) {
              event.preventDefault();
              event.stopPropagation();
              if (!disabled && dirty) onSave(text);
              dialogRef.current?.close();
            }
          }}
        />
        <div className="button-row pasted-dialog-actions">
          <button
            type="button"
            className="button secondary"
            disabled={disabled}
            onClick={() => {
              onInline(text);
              dialogRef.current?.close();
            }}
          >
            {t('Inline into composer')}
          </button>
          <button
            type="button"
            className="button secondary pasted-dialog-remove"
            disabled={disabled}
            onClick={() => {
              onRemove();
              dialogRef.current?.close();
            }}
          >
            {t('Remove')}
          </button>
          <div className="pasted-dialog-spacer" />
          <button
            type="button"
            className="button secondary"
            onClick={() => dialogRef.current?.close()}
          >
            {t('Close')}
          </button>
          {dirty && !disabled && (
            <button
              type="button"
              className="button primary"
              onClick={() => {
                onSave(text);
                dialogRef.current?.close();
              }}
            >
              {t('Save')}
            </button>
          )}
        </div>
      </section>
    </dialog>
  );
}

export function PastedTextChips({
  draft,
  disabled,
  onInline,
  onAfterMutate,
}: {
  draft: PastedTextDraft;
  disabled?: boolean;
  onInline: (chunk: PastedTextChunk) => void;
  onAfterMutate?: () => void;
}) {
  useLanguage();
  const { chunks } = useSyncExternalStore(draft.subscribe, draft.getSnapshot);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const returnFocusRef = useRef<HTMLButtonElement | null>(null);
  const closeActionRef = useRef<'inline' | 'remove' | null>(null);
  const previewChunk = previewId ? chunks.find(chunk => chunk.id === previewId) ?? null : null;

  if (!chunks.length) return null;

  return (
    <>
      <ul className="composer-pasted-chips" role="list" aria-label={t('Pasted text')}>
        {chunks.map(chunk => {
          const summary = pastedChunkSummary(chunk);
          const label = pastedChipLabel(summary.lines, summary.sizeLabel);
          const compactTitle = pastedChipCompactTitle(summary.lines, summary.sizeLabel);
          return (
            <li key={chunk.id} className="pasted-chip" data-pasted-chip={chunk.id}>
              <button
                type="button"
                className="pasted-chip-main"
                data-pasted-preview={chunk.id}
                aria-label={t('Preview {label}', { label })}
                title={summary.preview ? `${label}\n${summary.preview}` : label}
                onClick={event => {
                  returnFocusRef.current = event.currentTarget;
                  closeActionRef.current = null;
                  setPreviewId(chunk.id);
                }}
              >
                <span className="pasted-chip-icon" aria-hidden="true">
                  <Icon name="paper" size={14} />
                </span>
                <span className="pasted-chip-copy">
                  <span className="pasted-chip-title">{compactTitle}</span>
                  {summary.preview && (
                    <span className="pasted-chip-snippet">{summary.preview}</span>
                  )}
                </span>
              </button>
              <div className="pasted-chip-actions">
                <button
                  type="button"
                  className="icon-button pasted-chip-inline"
                  data-pasted-inline={chunk.id}
                  disabled={disabled}
                  title={t('Expand into composer')}
                  aria-label={t('Inline {label}', { label })}
                  onPointerDown={event => event.preventDefault()}
                  onClick={() => {
                    draft.remove(chunk.id);
                    onInline(chunk);
                  }}
                >
                  <Icon name="lineBreak" size={13} />
                </button>
                <button
                  type="button"
                  className="icon-button pasted-chip-remove"
                  data-pasted-remove={chunk.id}
                  disabled={disabled}
                  title={t('Remove')}
                  aria-label={t('Remove {label}', { label })}
                  onClick={() => {
                    draft.remove(chunk.id);
                    onAfterMutate?.();
                  }}
                >
                  <Icon name="close" size={13} />
                </button>
              </div>
            </li>
          );
        })}
      </ul>
      {previewChunk && (
        <PastedTextDialog
          key={previewChunk.id}
          chunk={previewChunk}
          disabled={disabled}
          onSave={nextText => {
            if (!nextText.trim()) closeActionRef.current = 'remove';
            draft.update(previewChunk.id, nextText);
          }}
          onInline={nextText => {
            closeActionRef.current = 'inline';
            draft.remove(previewChunk.id);
            onInline({ ...previewChunk, text: nextText });
          }}
          onRemove={() => {
            closeActionRef.current = 'remove';
            draft.remove(previewChunk.id);
          }}
          onClose={() => {
            setPreviewId(null);
            const action = closeActionRef.current;
            closeActionRef.current = null;
            const trigger = returnFocusRef.current;
            returnFocusRef.current = null;
            if (action === 'remove') {
              onAfterMutate?.();
            } else if (action !== 'inline') {
              if (trigger?.isConnected) {
                trigger.focus({ preventScroll: true });
              } else {
                onAfterMutate?.();
              }
            }
          }}
        />
      )}
    </>
  );
}
