import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { defaultTaskPermissions, type RuntimeStatus, type Task, type TaskPermissions } from '../shared.ts';
import { Icon } from './icons.tsx';
import { errorText, t } from './i18n.ts';
import { savePermissionPreference } from './agent-preferences.ts';
import { viewOf } from './owner-window.ts';

// Keep runtime-provided text discoverable by the locale catalog extractor.
export function permissionText(text: string) {
  const messages: Record<string, string> = {
    "Workspace access": t("Workspace access"),
    "Full access": t("Full access"),
    "Supervised": t("Supervised"),
    "Sandboxed edits": t("Sandboxed edits"),
    "Bypass permissions": t("Bypass permissions"),
    "Default": t("Default"),
    "Plan": t("Plan"),
    "Auto": t("Auto"),
    "YOLO": t("YOLO"),
    "Don't ask": t("Don't ask"),
    "Auto edit": t("Auto edit"),
    "Allow all": t("Allow all"),
    "Sandbox": t("Sandbox"),
    "Unrestricted": t("Unrestricted"),
    "Accept edits": t("Accept edits"),
    "Always proceed": t("Always proceed"),
    "Paper edits": t("Document edits"),
  };
  return messages[text] || text;
}

// Keep the provider's approval behavior explicit without displaying long tool descriptions.
export function permissionDetail(detail: string) {
  const messages: Record<string, string> = {
    "Ask before tools": t("Ask before tools"),
    "Ask before commands and file changes.": t("Ask before commands and file changes."),
    "Approve edits": t("Approve edits"),
    "Read-only planning": t("Read-only planning"),
    "Approve safe operations": t("Approve safe operations"),
    "Approve all tools": t("Approve all tools"),
    "Auto-allow file edits; command approvals still apply": t("Auto-allow file edits; command approvals still apply"),
    "Native approvals": t("Native approvals"),
    "Sandboxed tools": t("Sandboxed tools"),
    "No sandbox": t("No sandbox"),
    "Other requests denied": t("Other requests denied"),
    "Ask before commands": t("Ask before commands"),
    "Fixed ACP preset": t("Fixed ACP preset"),
    "Plan first": t("Plan first"),
    "Plan before editing": t("Plan first"),
    "Skip approval prompts; native rules still apply": t("Skip approval prompts; native rules still apply"),
    "Approve edits; ask before commands": `${t("Approve edits")}; ${t("Ask before commands")}`,
    "Plan changes; may write planning files": t("Plan changes; may write planning files"),
    "Bypass tool approvals": t("Approve all tools"),
    "Sandboxed; exceptions need approval": t("Sandboxed; exceptions need approval"),
    "Bypass sandbox and approvals": t("Bypass sandbox and approvals"),
    "Write within the workspace and configured writable roots, with network access. Ask before exceeding sandbox restrictions.": t("Sandboxed; exceptions need approval"),
    "Disable the sandbox and run tools without approval, subject to managed settings.": t("Bypass sandbox and approvals"),
    "Automatically approve edits and sandboxed commands. Other permission requests are denied in print mode.": t("Sandboxed; other requests denied"),
    "Automatically approve edits and sandboxed commands. Ask before other actions.": t("Sandboxed; exceptions need approval"),
    "Automatically approve edits without a command sandbox. Other permission requests are denied in print mode.": `${t("No sandbox")}; ${t("Other requests denied")}`,
    "Automatically approve edits without a command sandbox. Ask before other actions.": `${t("No sandbox")}; ${t("Native approvals")}`,
    "Disable the command sandbox and bypass tool approvals, subject to managed settings.": t("Bypass sandbox and approvals"),
    "Read, edit manuscript and BibTeX files, compile, view pages and add verified references without asking. Ask before other files change, files are moved or deleted, and before chore mode runs shell commands.": t("Manuscript edits run; other changes ask first"),
    "Never ask: every edit, deletion and chore-mode command runs without approval, still only inside the task worktree.": t("Never ask; stays in the task worktree"),
    "Never ask: read external folders and run every edit, copy, deletion and shell command without approval.": t("Never ask; reads external folders and runs tools without approval"),
  };
  return messages[detail] || '';
}

function isUnrestrictedPermission(value: TaskPermissions) {
  return ['full', 'bypass', 'yolo', 'unrestricted', 'allow_all', 'allow-all', 'always_proceed', 'bypassPermissions'].includes(value);
}

/** Semantic icon per permission mode, matching T3 Code's runtimeModeConfig
 *  (lock -> supervised/default, penLine -> auto-edit/workspace, list -> plan,
 *  shield -> auto/sandbox, shieldOff -> full access / bypass). */
export function permissionIconName(value: TaskPermissions): string {
  if (isUnrestrictedPermission(value)) return 'shieldOff';
  if (value === 'plan' || value === 'readonly' || value === 'read-only') return 'list';
  if (['workspace', 'paper', 'auto_edit', 'auto-edit', 'acceptEdits', 'accept_edits', 'edits'].includes(value)) return 'penLine';
  if (['auto', 'auto_approve', 'sandbox', 'sandboxed'].includes(value)) return 'shield';
  return 'lock';
}

function fallbackPermissionLabel(value: TaskPermissions): string {
  const labels: Record<string, string> = {
    supervised: 'Supervised',
    workspace: 'Workspace access',
    paper: 'Paper access',
    auto: 'Auto',
    full: 'Full access',
    plan: 'Plan',
  };
  return permissionText(labels[value] || value);
}

export function PermissionOptions({ runtime, value, disabled, hint, onChange }: { runtime?: RuntimeStatus; value: TaskPermissions; disabled?: boolean; hint?: string; onChange: (value: TaskPermissions) => void }) {
  const id = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [previewMode, setPreviewMode] = useState<TaskPermissions | null>(null);
  const options = runtime?.permissionOptions || [];
  const matched = options.find(option => option.value === value);
  const unavailable = Boolean(value && !matched);
  const selected = matched || (!value ? options[0] : undefined);

  function positionMenu() {
    const trigger = triggerRef.current, menu = menuRef.current;
    if (!trigger || !menu) return;
    const view = viewOf(menu);
    const rect = trigger.getBoundingClientRect();
    const width = menu.offsetWidth || 288;
    const height = menu.offsetHeight || 132;
    const left = Math.max(8, Math.min(rect.right - width, view.innerWidth - width - 8));
    const above = rect.top - height - 6;
    const below = rect.bottom + 6;
    const top = above >= 8 ? above : Math.max(8, Math.min(below, view.innerHeight - height - 8));
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
  }

  useLayoutEffect(() => {
    if (open) positionMenu();
  }, [open, options.length, value]);

  useEffect(() => {
    if (disabled && open) menuRef.current?.hidePopover();
  }, [disabled, open]);

  if (!options.length) return null;

  const unavailableMessage = errorText('This agent does not support the selected permissions.');
  const activeValue = selected?.value || value;
  const selectedLabel = selected ? permissionText(selected.label) : fallbackPermissionLabel(value);
  const selectedDetail = selected ? permissionDetail(selected.detail) : unavailableMessage;
  const shown = previewMode ? options.find(option => option.value === previewMode) : selected;
  const shownLabel = shown ? permissionText(shown.label) : selectedLabel;
  const shownDetail = shown ? permissionDetail(shown.detail) : unavailableMessage;

  function openMenu() {
    if (disabled) return;
    setPreviewMode(null);
    menuRef.current?.showPopover();
    positionMenu();
  }

  function closeMenu(restoreFocus = true) {
    setPreviewMode(null);
    menuRef.current?.hidePopover();
    if (restoreFocus) triggerRef.current?.focus();
  }

  function focusItem(step: number | 'first' | 'last') {
    const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled)') || [])];
    if (!items.length) return;
    if (step === 'first') { items[0].focus(); return; }
    if (step === 'last') { items[items.length - 1].focus(); return; }
    const active = menuRef.current?.ownerDocument.activeElement as HTMLButtonElement | null;
    const index = items.indexOf(active!);
    const next = index < 0 ? 0 : (index + step + items.length) % items.length;
    items[next].focus();
  }

  return <div className="task-permissions-bar">
    {hint && <span id={`${id}-hint`} className="task-permissions-hint">{hint}</span>}
    <button
      ref={triggerRef}
      type="button"
      className="task-permissions-trigger"
      data-composer-permissions-trigger=""
      data-mode={activeValue}
      data-unavailable={unavailable ? 'true' : undefined}
      disabled={disabled}
      aria-haspopup="menu"
      aria-expanded={open}
      aria-controls={`${id}-menu`}
      aria-describedby={hint ? `${id}-hint` : undefined}
      title={selectedDetail ? `${t('Permissions')}: ${selectedLabel} — ${selectedDetail}` : `${t('Permissions')}: ${selectedLabel}`}
      onClick={() => {
        if (menuRef.current?.matches(':popover-open')) menuRef.current.hidePopover();
        else openMenu();
      }}
      onKeyDown={event => {
        if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
          event.preventDefault();
          openMenu();
        }
      }}
    >
      <Icon name={permissionIconName(activeValue)} size={14}/>
      <span className="sr-only">{t('Permissions')}: </span>
      <span className="task-permissions-label">{selectedLabel}</span>
      <Icon name={open ? 'chevronDown' : 'chevronUp'} size={12}/>
    </button>
    <div
      ref={menuRef}
      id={`${id}-menu`}
      popover="auto"
      className="task-permissions-menu"
      onToggle={event => {
        const shownNow = (event.nativeEvent as ToggleEvent).newState === 'open';
        setOpen(shownNow);
        if (!shownNow) {
          setPreviewMode(null);
          return;
        }
        positionMenu();
        const checked = menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"]');
        (checked || menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitemradio"]'))?.focus({ preventScroll: true });
      }}
      onBlur={event => {
        const next = event.relatedTarget;
        if (next instanceof Node && !event.currentTarget.contains(next) && !triggerRef.current?.contains(next)) {
          menuRef.current?.hidePopover();
        }
      }}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          closeMenu(true);
        } else if (event.key === 'Tab' && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
          event.preventDefault();
          closeMenu(true);
        } else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
          event.preventDefault();
          event.stopPropagation();
          focusItem(1);
        } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
          event.preventDefault();
          event.stopPropagation();
          focusItem(-1);
        } else if (event.key === 'Home') {
          event.preventDefault();
          event.stopPropagation();
          focusItem('first');
        } else if (event.key === 'End') {
          event.preventDefault();
          event.stopPropagation();
          focusItem('last');
        }
      }}
    >
      <div className="task-permissions-section" data-composer-permissions="">
        <div className="task-permissions-heading">{t('Permissions')}</div>
        <div role="menu" aria-label={t('Permissions')} aria-orientation="horizontal" className="task-permissions-segmented">
          {options.map(option => {
            const checked = Boolean(selected && selected.value === option.value);
            const optionLabel = permissionText(option.label);
            const detail = permissionDetail(option.detail);
            return <button
              key={option.value}
              type="button"
              role="menuitemradio"
              aria-checked={checked}
              aria-label={optionLabel}
              aria-describedby={detail ? `${id}-desc-${option.value}` : undefined}
              aria-description={detail || undefined}
              title={detail || undefined}
              className="task-permission-segment"
              data-mode={option.value}
              onPointerEnter={() => setPreviewMode(option.value)}
              onPointerLeave={() => setPreviewMode(null)}
              onFocus={() => setPreviewMode(option.value)}
              onBlur={() => setPreviewMode(null)}
              onClick={() => {
                onChange(option.value);
                closeMenu(true);
              }}
            >
              <Icon name={permissionIconName(option.value)} size={14}/>
            </button>;
          })}
        </div>
        {/* Static per-mode descriptions for screen readers; the preview below updates on hover/focus. */}
        {options.map(option => {
          const detail = permissionDetail(option.detail);
          return detail ? <span key={option.value} id={`${id}-desc-${option.value}`} className="sr-only">{detail}</span> : null;
        })}
        <div className="task-permissions-preview" aria-hidden="true">
          <span className={'task-permission-preview-title' + (shown && selected && shown.value === selected.value ? ' is-current' : '')}>{shownLabel}</span>
          <span className="task-permission-preview-detail">{shownDetail || '\u00A0'}</span>
        </div>
      </div>
    </div>
  </div>;
}

export function TaskPermissionOptions({ task, runtime, disabled, save, onSaved, onSaving, refresh, reportError }: {
  task: Task; runtime?: RuntimeStatus; disabled: boolean; save: (permissions: TaskPermissions) => Promise<Task>;
  onSaved: (task: Task) => void; onSaving: (value: boolean) => void; refresh: () => void; reportError: (error: unknown) => void;
}) {
  const [saving, setSaving] = useState(false);
  const busy = ['running', 'waiting_input', 'building', 'uncertain', 'queued', 'deleting'].includes(task.status);
  if (task.mode === 'review') return null;
  // A task being prepared starts in a moment; it cannot be paused.
  const fallback = defaultTaskPermissions(runtime?.permissionOptions);
  return <PermissionOptions runtime={runtime} value={task.permissions || fallback} disabled={disabled || busy || task.status === 'preparing' || saving} hint={busy ? t('Pause to change') : undefined}
    onChange={async permissions => {
      setSaving(true); onSaving(true);
      try {
        const saved = await save(permissions);
        savePermissionPreference(saved.agent || 'codex', saved.permissions || fallback); onSaved(saved);
      }
      catch (error) { reportError(error); }
      finally { refresh(); setSaving(false); onSaving(false); }
    }}/>;
}
