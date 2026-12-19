import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Icon } from './icons.tsx';
import { t } from './i18n.ts';
import './wizard.css';

export type WizardPopupSize = 'default' | 'wide';

function supportsNativeClosedBy(): boolean {
  return typeof HTMLDialogElement !== 'undefined' && 'closedBy' in HTMLDialogElement.prototype;
}

/**
 * Reusable modal wizard shell built on native `<dialog>` (`showModal()`),
 * modeled on T3 Code's `ui/wizard.tsx` and aligned with Papilot's design tokens.
 *
 * Uses native `closedby` where supported with a pointerdown+pointerup outside-box
 * fallback for Safari, and lets the browser manage top-layer focus containment,
 * inert background, Escape handling, and focus return.
 */
export function WizardPopup({
  open = true,
  size = 'default',
  dismissable = true,
  busy = false,
  ariaLabelledBy,
  ariaLabel,
  onClose,
  children,
}: {
  open?: boolean;
  size?: WizardPopupSize;
  dismissable?: boolean;
  busy?: boolean;
  ariaLabelledBy?: string;
  ariaLabel?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const backdropPointer = useRef<number | null>(null);
  const dismissOnClick = useRef(false);
  const canDismiss = dismissable && !busy;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      if (!dialog.open) dialog.showModal();
      return () => {
        if (dialog.open) dialog.close();
      };
    }
    if (dialog.open) dialog.close();
    return undefined;
  }, [open]);

  function requestClose() {
    if (!canDismiss) return;
    dialogRef.current?.close();
    onClose();
  }

  function isOutsideDialog(clientX: number, clientY: number): boolean {
    const bounds = dialogRef.current?.getBoundingClientRect();
    if (!bounds) return false;
    return clientX < bounds.left || clientX > bounds.right || clientY < bounds.top || clientY > bounds.bottom;
  }

  const closedByValue = canDismiss ? 'any' : busy ? 'none' : 'closerequest';

  return (
    <dialog
      ref={dialogRef}
      className={`wizard-popup${size === 'wide' ? ' is-wide' : ''}`}
      aria-labelledby={ariaLabelledBy}
      aria-label={ariaLabelledBy ? undefined : ariaLabel}
      {...({ closedby: closedByValue } as Record<string, string>)}
      onCancel={event => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        requestClose();
      }}
      onClose={event => {
        if (event.target !== event.currentTarget) return;
        // Native `closedby="any"` closes the dialog directly; mirror it to React state.
        if (open) onClose();
      }}
      onPointerDown={event => {
        if (!canDismiss || supportsNativeClosedBy() || !event.isPrimary) return;
        dismissOnClick.current = false;
        backdropPointer.current = event.button === 0 && event.target === event.currentTarget && isOutsideDialog(event.clientX, event.clientY)
          ? event.pointerId
          : null;
      }}
      onPointerCancel={event => {
        if (backdropPointer.current !== event.pointerId) return;
        backdropPointer.current = null;
        dismissOnClick.current = false;
      }}
      onPointerUp={event => {
        if (backdropPointer.current !== event.pointerId) return;
        backdropPointer.current = null;
        if (event.target !== event.currentTarget) return;
        dismissOnClick.current = isOutsideDialog(event.clientX, event.clientY);
      }}
      onClick={event => {
        const shouldDismiss = dismissOnClick.current;
        dismissOnClick.current = false;
        if (shouldDismiss && event.target === event.currentTarget) requestClose();
      }}
    >
      <div className="wizard-popup-inner">{children}</div>
    </dialog>
  );
}

export function WizardHeader({
  title,
  titleId,
  description,
  identity,
  onClose,
  closeDisabled = false,
  children,
}: {
  title: ReactNode;
  titleId?: string;
  description?: ReactNode;
  identity?: ReactNode;
  onClose?: () => void;
  closeDisabled?: boolean;
  children?: ReactNode;
}) {
  const fallbackId = useId();
  const resolvedTitleId = titleId || `${fallbackId}-title`;
  return (
    <header className="wizard-header">
      <div className="wizard-header-top">
        <div className="wizard-header-copy">
          <h2 id={resolvedTitleId} className={identity ? 'sr-only' : 'wizard-title'}>
            {title}
          </h2>
          {identity}
          {description && <p className="wizard-description">{description}</p>}
        </div>
        {onClose && (
          <button
            type="button"
            className="icon-button wizard-close"
            aria-label={t('Close')}
            disabled={closeDisabled}
            onClick={onClose}
          >
            <Icon name="close" size={16} />
          </button>
        )}
      </div>
      {children}
    </header>
  );
}

export function WizardSteps({
  steps,
  currentStep,
  summaries,
  showSummaries = false,
  onStepChange,
  isStepDisabled,
  label,
}: {
  steps: readonly string[];
  currentStep: number;
  summaries?: readonly (string | null | undefined)[];
  showSummaries?: boolean;
  isStepDisabled?: (step: number) => boolean;
  onStepChange?: (step: number) => void;
  label?: string;
}) {
  return (
    <ol className="wizard-steps" role="list" aria-label={label || t('Setup progress')}>
      {steps.map((step, index) => {
        const completed = index < currentStep;
        const current = index === currentStep;
        const summary = completed ? summaries?.[index] : null;
        const accessibleName = summary
          ? t('{step}, step {number}, {summary}', { step, number: index + 1, summary })
          : t('{step}, step {number}', { step, number: index + 1 });
        const itemClass = 'wizard-step' + (current ? ' is-current' : completed ? ' is-done' : '') + (onStepChange ? ' is-interactive' : '');
        const inner = (
          <>
            <span className="wizard-step-badge" aria-hidden="true">
              {completed ? <Icon name="check" size={12} /> : index + 1}
            </span>
            <span className="wizard-step-label">
              {step}
              {showSummaries && summary ? `: ${summary}` : ''}
            </span>
          </>
        );
        return (
          <li key={step} className="wizard-step-item">
            {onStepChange ? (
              <button
                type="button"
                className={itemClass}
                disabled={isStepDisabled?.(index)}
                aria-current={current ? 'step' : undefined}
                aria-label={accessibleName}
                onClick={() => onStepChange(index)}
              >
                {inner}
              </button>
            ) : (
              <div
                className={itemClass}
                aria-current={current ? 'step' : undefined}
                aria-label={accessibleName}
              >
                {inner}
              </div>
            )}
          </li>
        );
      })}
    </ol>
  );
}

/**
 * Scrollable wizard body surface with smooth height adjustment across step changes.
 * Falls back cleanly to auto height when ResizeObserver is unavailable or reduced motion is preferred.
 */
export function WizardPanel({
  children,
  holdHeight = false,
  className,
}: {
  children: ReactNode;
  holdHeight?: boolean;
  className?: string;
}) {
  const innerRef = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number | undefined>(undefined);

  useLayoutEffect(() => {
    const node = innerRef.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const reducedMotion = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reducedMotion) {
      setHeight(undefined);
      return;
    }
    const update = () => {
      const next = Math.ceil(node.getBoundingClientRect().height);
      if (next > 0) setHeight(prev => (holdHeight && prev !== undefined ? Math.max(prev, next) : next));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, [holdHeight]);

  return (
    <div className="wizard-panel" data-slot="wizard-panel">
      <div
        className="wizard-panel-height"
        style={height !== undefined ? { height: `${height}px` } : undefined}
      >
        <div ref={innerRef} className={className ? `wizard-panel-content ${className}` : 'wizard-panel-content'}>
          {children}
        </div>
      </div>
    </div>
  );
}

export function WizardFooter({
  leading,
  children,
}: {
  leading?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <footer className={'wizard-footer' + (leading ? ' has-leading' : '')}>
      {leading && <div className="wizard-footer-leading">{leading}</div>}
      <div className="wizard-footer-actions">{children}</div>
    </footer>
  );
}
