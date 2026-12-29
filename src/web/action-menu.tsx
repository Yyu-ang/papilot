import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Icon } from './icons.tsx';
import { viewOf, isNode } from './owner-window.ts';

// An href opens in a new tab; with download, it saves the file instead.
export interface MenuAction { id?: string; label: string; title?: string; detail?: string; hint?: string; indent?: number; select?: () => void; href?: string; download?: boolean; onClick?: (event: { preventDefault(): void }) => void; disabled?: boolean; danger?: boolean; checked?: boolean; toggled?: boolean; icon?: ReactNode; divider?: boolean; edit?: { label: string; select: () => void } }

// Native popovers escape scrolling containers and handle outside clicks without
// making the rest of the workspace modal. Each menu keeps its own task identity.
// The trigger defaults to a "more" button; pass children for a labelled trigger.
// A side menu opens beside its trigger, as a submenu does, and the arrow
// keys toward and away from it open and close it.
export function ActionMenu({ label, title, actions, children, className = 'icon-button more-button', menuClassName = '', align = 'end', disabled }: { label: string; title?: string | false; actions: MenuAction[]; children?: ReactNode; className?: string; menuClassName?: string; align?: 'start' | 'end' | 'side'; disabled?: boolean }) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const dismiss = () => menu.current?.hidePopover();
    // Close when a scrolling ancestor moves the trigger, but leave independent
    // panes (including a PDF finishing its load) and the menu itself alone.
    const scroll = (event: Event) => { if (isNode(event.target) && event.target.contains(trigger.current) && !menu.current?.contains(event.target)) dismiss(); };
    const view = viewOf(trigger.current);
    view.addEventListener('resize', dismiss);
    // The phone menu is a fixed bottom sheet. Scrolling the content behind
    // it (including Chat following its latest message) does not move it.
    if (!view.matchMedia('(max-width: 680px)').matches) view.document.addEventListener('scroll', scroll, true);
    return () => { view.removeEventListener('resize', dismiss); view.document.removeEventListener('scroll', scroll, true); };
  }, [open]);
  function position() {
    const panel = menu.current!, rect = trigger.current!.getBoundingClientRect();
    if (align === 'side') {
      const right = rect.right + 6, left = rect.left - panel.offsetWidth - 6;
      panel.style.left = `${right + panel.offsetWidth <= viewOf(panel).innerWidth - 8 || left < 8 ? Math.max(8, Math.min(right, viewOf(panel).innerWidth - panel.offsetWidth - 8)) : left}px`;
      panel.style.top = `${Math.max(8, Math.min(rect.top - 5, viewOf(panel).innerHeight - panel.offsetHeight - 8))}px`;
      return;
    }
    if (align === 'start') {
      panel.style.minWidth = '';
      const cssMin = parseFloat(viewOf(panel).getComputedStyle(panel).minWidth) || 0;
      if (rect.width > cssMin) panel.style.minWidth = `${rect.width}px`;
    }
    const left = align === 'start' ? rect.left : rect.right - panel.offsetWidth;
    panel.style.left = `${Math.max(8, Math.min(left, viewOf(panel).innerWidth - panel.offsetWidth - 8))}px`;
    const below = rect.bottom + 6, above = rect.top - panel.offsetHeight - 6;
    panel.style.top = `${below + panel.offsetHeight > viewOf(panel).innerHeight - 8 && above >= 8 ? above : Math.max(8, Math.min(below, viewOf(panel).innerHeight - panel.offsetHeight - 8))}px`;
  }
  function choices() { return Array.from(menu.current!.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)')); }
  function close() { menu.current?.hidePopover(); }
  function show(last = false) {
    menu.current?.showPopover(); position(); setOpen(true);
    const items = choices();
    (last ? items[items.length - 1] : items.find(item => item.getAttribute('aria-checked') === 'true') || items[0])?.focus({ preventScroll: true });
  }
  const radio = actions.some(action => action.checked !== undefined);
  return <span className="menu-anchor">
    <button ref={trigger} type="button" className={className} aria-label={label} title={title === false ? undefined : (title ?? label)} disabled={disabled} aria-haspopup="menu" aria-expanded={open} popoverTarget={id} onClick={event => {
      event.preventDefault(); if (menu.current?.matches(':popover-open')) close(); else show();
    }} onKeyDown={event => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); show(event.key === 'ArrowUp'); }
      else if (align === 'side' && event.key === 'ArrowRight') { event.preventDefault(); show(); }
    }}>{children || <Icon name="more" size={18}/>}</button>
    <div ref={menu} id={id} popover="auto" role="menu" aria-label={label} className={'action-menu ' + menuClassName} onToggle={event => {
      const shown = (event.nativeEvent as ToggleEvent).newState === 'open'; setOpen(shown);
    }} onKeyDown={event => {
      // Continue normal tab order from the trigger. A surrounding mobile drawer
      // must receive Tab so its focus boundary can wrap the final row safely.
      if (event.key === 'Tab') { close(); trigger.current?.focus(); return; }
      event.stopPropagation();
      if (event.key === 'Escape' || (align === 'side' && event.key === 'ArrowLeft')) { event.preventDefault(); close(); trigger.current?.focus(); }
      else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        event.preventDefault(); const items = choices(), current = items.indexOf(menu.current!.ownerDocument.activeElement as HTMLElement);
        const index = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        items[index]?.focus();
      }
    }}>
      {actions.map(action => {
        // A toggle shows its state where an icon would be.
        const icon = action.toggled !== undefined ? <span className="menu-check">{action.toggled && <Icon name="check" size={16}/>}</span> : typeof action.icon === 'string' ? <Icon name={action.icon} size={16}/> : action.icon;
        const content = <>{icon || radio && <span className="menu-check">{action.checked && <Icon name="check" size={16}/>}</span>}<span className="menu-label">{action.label}{action.detail && <small className="menu-detail" aria-hidden="true">{action.detail}</small>}</span>{action.hint && <span className="menu-hint" aria-hidden="true">{action.hint}</span>}{icon && action.checked && <span className="menu-check"><Icon name="check" size={16}/></span>}</>;
        const item = action.href && !action.disabled
          ? <a key={action.id || action.label} role="menuitem" title={action.title} href={action.href} {...action.download ? { download: '' } : { target: '_blank', rel: 'noreferrer' }} onClick={event => { close(); action.onClick?.(event); }}>{content}</a>
          : <button key={action.id || action.label} type="button" title={action.title} role={action.toggled !== undefined ? 'menuitemcheckbox' : action.checked === undefined ? 'menuitem' : 'menuitemradio'} aria-checked={action.toggled ?? action.checked} disabled={action.disabled} className={action.danger ? 'danger-text' : undefined} data-indent={action.indent || undefined} style={action.indent ? { paddingLeft: 10 + action.indent * 14 } : undefined} onClick={() => { close(); trigger.current?.focus(); action.select?.(); }}>{content}</button>;
        const row = action.edit ? <div className="menu-item-row" key={action.id || action.label}>{item}<button type="button" role="menuitem" className="icon-button paper-actions" aria-label={action.edit.label} title={action.edit.label} aria-haspopup="dialog" onClick={() => { close(); trigger.current?.focus(); action.edit?.select(); }}><Icon name="pencil" size={15}/></button></div> : item;
        return action.divider ? [<div key={action.label + '-divider'} role="separator" className="menu-separator"/>, row] : row;
      })}
    </div>
  </span>;
}
