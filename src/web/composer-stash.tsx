import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import type { Skill } from '../shared.ts';
import { locale, t, tn, useLanguage } from './i18n.ts';
import { Icon } from './icons.tsx';
import { viewOf } from './owner-window.ts';
import { storageKey } from './storage.ts';
import {
  getComposerStashStore,
  stashEntrySnippet,
  type ComposerStashEntry,
  type ComposerStashStore,
} from './composer-stash.ts';
import './composer-stash.css';

const COMPOSER_TEXTBOX_SELECTOR = 'textarea, [role="textbox"]';

function isElementNode(target: EventTarget | null): target is Element {
  return Boolean(
    target &&
    typeof target === 'object' &&
    'nodeType' in target &&
    (target as Node).nodeType === 1,
  );
}

// A stash action can close the menu before a held Enter or Backspace stops repeating.
function suppressHeldKey(key: 'Backspace' | 'Enter', composerForm: HTMLFormElement | null) {
  const view = composerForm?.ownerDocument.defaultView;
  if (!view || !composerForm) return;
  const heldKey = new AbortController();
  const capture = { capture: true, signal: heldKey.signal };
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== key) return;
    if (event.type === 'keyup' || !event.repeat) {
      heldKey.abort();
      return;
    }
    if (!isElementNode(event.target) || !composerForm.contains(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
  };
  view.addEventListener('keydown', onKey, capture);
  view.addEventListener('keyup', onKey, capture);
  view.addEventListener('blur', () => heldKey.abort(), { signal: heldKey.signal });
}

export function useComposerStash(key: string): {
  readonly store: ComposerStashStore;
  readonly entries: readonly ComposerStashEntry[];
} {
  const store = useMemo(() => getComposerStashStore(key), [key]);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const scoped = storageKey(key);
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === scoped || event.key === key) {
        store.syncFromStorage();
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [key, store]);

  return { store, entries: snapshot.entries };
}

function relativeStashTime(timestamp: number): string {
  const elapsedMs = Math.max(0, Date.now() - timestamp);
  const minutes = Math.floor(elapsedMs / 60_000);
  if (minutes < 1) return t('just now');
  if (minutes < 60) return t('{n}m', { n: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t('{n}h', { n: hours });
  const days = Math.floor(hours / 24);
  if (days < 7) return t('{n}d', { n: days });
  return new Date(timestamp).toLocaleDateString(locale(), { month: 'short', day: 'numeric' });
}

export const ComposerStashBadge = memo(function ComposerStashBadge({
  count,
  menuOpen,
  menuId,
  pulseKey,
  onToggleMenu,
}: {
  count: number;
  menuOpen: boolean;
  menuId: string;
  pulseKey: number;
  onToggleMenu: () => void;
}) {
  useLanguage();
  if (count === 0) return null;
  const pulsed = pulseKey > 0;
  return (
    <div className="composer-stash-bar">
      <button
        type="button"
        className={
          'composer-stash-badge' +
          (menuOpen ? ' is-open' : '') +
          (pulsed ? (pulseKey % 2 === 0 ? ' pulse-alt' : ' pulse') : '')
        }
        data-prompt-stash-badge="true"
        aria-expanded={menuOpen}
        aria-controls={menuOpen ? menuId : undefined}
        aria-label={tn(
          count,
          'Stashed drafts: {n}. Open stash.',
          'Stashed drafts: {n}. Open stash.',
        )}
        onPointerDown={event => event.preventDefault()}
        onClick={onToggleMenu}
      >
        <Icon name="bookmark" size={13} />
        <span>{t('Stash')}</span>
        <span
          key={pulseKey}
          className={'composer-stash-count' + (pulsed ? ' is-pulsed' : '')}
        >
          {count}
        </span>
      </button>
    </div>
  );
});

export const ComposerStashMenu = memo(function ComposerStashMenu({
  id,
  entries,
  skills,
  hasCurrentDraft,
  composerFormRef,
  inputRef,
  onRestore,
  onDelete,
  onClose,
}: {
  id: string;
  entries: readonly ComposerStashEntry[];
  skills?: readonly Skill[];
  hasCurrentDraft: boolean;
  composerFormRef: RefObject<HTMLFormElement | null>;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  onRestore: (entry: ComposerStashEntry) => void;
  onDelete: (entry: ComposerStashEntry) => void;
  onClose: () => void;
}) {
  useLanguage();
  const drawerRef = useRef<HTMLDivElement>(null);
  const focusBeforeOpenRef = useRef<HTMLElement | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(entries[0]?.id ?? null);
  const highlightedEntry = entries.find(entry => entry.id === highlightedId) ?? entries[0] ?? null;

  const latestRef = useRef({
    entries,
    highlightedEntry,
    onRestore,
    onDelete,
    onClose,
    composerFormRef,
    inputRef,
  });
  latestRef.current = {
    entries,
    highlightedEntry,
    onRestore,
    onDelete,
    onClose,
    composerFormRef,
    inputRef,
  };

  useEffect(() => {
    const drawer = drawerRef.current;
    if (!drawer) return;
    const view = viewOf(drawer);
    const doc = drawer.ownerDocument;
    const active = doc.activeElement as HTMLElement | null;
    if (
      active &&
      active !== doc.body &&
      !drawer.contains(active) &&
      typeof active.focus === 'function' &&
      !focusBeforeOpenRef.current
    ) {
      focusBeforeOpenRef.current = active;
    }

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (
        event.composedPath().includes(drawer) ||
        (isElementNode(target) &&
          (drawer.contains(target) || Boolean(target.closest('[data-prompt-stash-badge="true"]'))))
      ) {
        return;
      }
      latestRef.current.onClose();
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      const current = latestRef.current;
      const target = event.target;
      if (!isElementNode(target)) return;

      // Escape closes the drawer from anywhere inside the composer form, drawer, badge, or body.
      if (event.key === 'Escape') {
        const takesEscape =
          target === doc.body ||
          Boolean(target.closest('[data-prompt-stash-badge="true"]')) ||
          drawer.contains(target) ||
          Boolean(current.composerFormRef.current?.contains(target));
        if (!takesEscape) return;
        event.preventDefault();
        event.stopPropagation();
        current.onClose();
        const previousFocus = focusBeforeOpenRef.current;
        if (previousFocus?.isConnected) {
          previousFocus.focus({ preventScroll: true });
        } else {
          current.inputRef.current?.focus({ preventScroll: true });
        }
        return;
      }

      // Navigation and item actions stay scoped to body, badge, drawer, or composer textbox only,
      // leaving footer buttons, model pickers, and chips to handle their own keyboard interactions.
      const textbox = current.composerFormRef.current?.querySelector(COMPOSER_TEXTBOX_SELECTOR);
      const insideNavScope =
        target === doc.body ||
        Boolean(target.closest('[data-prompt-stash-badge="true"]')) ||
        drawer.contains(target) ||
        Boolean(textbox?.contains(target));
      if (!insideNavScope) return;

      if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey) {
        if (!current.entries.length) return;
        event.preventDefault();
        event.stopPropagation();
        const idx = current.entries.findIndex(item => item.id === current.highlightedEntry?.id);
        const offset = event.key === 'ArrowDown' ? 1 : -1;
        const base = idx >= 0 ? idx : offset === 1 ? -1 : 0;
        const nextIdx = (base + offset + current.entries.length) % current.entries.length;
        const nextEntry = current.entries[nextIdx];
        if (nextEntry) {
          setHighlightedId(nextEntry.id);
          const btn = drawer.querySelectorAll<HTMLButtonElement>('[data-stash-restore]')[nextIdx];
          btn?.scrollIntoView({ block: 'nearest' });
          if (drawer.contains(doc.activeElement)) btn?.focus({ preventScroll: true });
        }
        return;
      }

      if (event.key === 'Enter') {
        if (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) {
          // Block modified Enter from firing a focused restore button's native click.
          if (drawer.contains(target) && target.closest('[data-stash-restore]')) {
            event.preventDefault();
          }
          return;
        }
        // Let non-restore buttons in the drawer (e.g. Close stash, Delete) activate natively.
        if (drawer.contains(target) && target.closest('button:not([data-stash-restore])')) {
          return;
        }
        if (!current.highlightedEntry) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.repeat) return;
        suppressHeldKey('Enter', current.composerFormRef.current);
        current.onRestore(current.highlightedEntry);
        return;
      }

      if (event.key === 'Backspace' && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey) {
        if (!current.highlightedEntry) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.repeat) return;
        suppressHeldKey('Backspace', current.composerFormRef.current);
        current.onDelete(current.highlightedEntry);
      }
    };

    doc.addEventListener('pointerdown', onPointerDown, true);
    view.addEventListener('keydown', onKeyDown, true);
    return () => {
      doc.removeEventListener('pointerdown', onPointerDown, true);
      view.removeEventListener('keydown', onKeyDown, true);
    };
  }, []);

  const skillNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of skills ?? []) map.set(item.id, item.name);
    return map;
  }, [skills]);

  return (
    <div
      ref={drawerRef}
      id={id}
      tabIndex={-1}
      className="composer-stash-menu"
      data-composer-stash-drawer="true"
    >
      <button
        type="button"
        className="composer-stash-menu-header"
        aria-label={t('Close stash')}
        aria-expanded="true"
        onPointerDown={event => event.preventDefault()}
        onClick={() => {
          onClose();
          inputRef.current?.focus({ preventScroll: true });
        }}
      >
        <span className="composer-stash-menu-title">
          <Icon name="bookmark" size={13} />
          <span>{t('Stash')}</span>
        </span>
        <span className="composer-stash-menu-header-right">
          <span className="composer-stash-count">{entries.length}</span>
          <Icon name="chevronDown" size={14} />
        </span>
      </button>
      <ul className="composer-stash-list" role="list" aria-label={t('Stashed drafts')}>
        {entries.map(entry => {
          const pastedCount = entry.pasted?.length ?? 0;
          const skillLabel = entry.skillId ? (skillNameById.get(entry.skillId) ?? entry.skillId) : null;
          const rawSnippet = stashEntrySnippet(entry);
          const snippet =
            rawSnippet ||
            (pastedCount > 0
              ? tn(pastedCount, '{n} pasted block', '{n} pasted blocks')
              : skillLabel || t('(empty)'));
          const isHighlighted = highlightedEntry?.id === entry.id;
          return (
            <li
              key={entry.id}
              className={'composer-stash-row' + (isHighlighted ? ' is-highlighted' : '')}
              data-stash-entry={entry.id}
              data-highlighted={isHighlighted ? 'true' : undefined}
              onPointerMove={() => {
                if (highlightedId !== entry.id) setHighlightedId(entry.id);
              }}
              onMouseEnter={() => {
                if (highlightedId !== entry.id) setHighlightedId(entry.id);
              }}
              onFocus={() => setHighlightedId(entry.id)}
            >
              <button
                type="button"
                className="composer-stash-restore"
                data-stash-restore={entry.id}
                aria-label={
                  hasCurrentDraft
                    ? t('Swap with stashed draft: {snippet}', { snippet })
                    : t('Restore stashed draft: {snippet}', { snippet })
                }
                onPointerDown={event => event.preventDefault()}
                onClick={() => onRestore(entry)}
              >
                <span className="composer-stash-row-icon" aria-hidden="true">
                  <Icon name="paper" size={13} />
                </span>
                <span className="composer-stash-snippet">{snippet}</span>
              </button>
              <span className="composer-stash-meta">
                {skillLabel && <span className="composer-stash-tag">{skillLabel}</span>}
                {pastedCount > 0 && (
                  <span className="composer-stash-tag">
                    {tn(pastedCount, '{n} paste', '{n} pastes')}
                  </span>
                )}
                <time
                  className="composer-stash-time"
                  dateTime={new Date(entry.createdAt).toISOString()}
                >
                  {relativeStashTime(entry.createdAt)}
                </time>
                <button
                  type="button"
                  className="icon-button composer-stash-delete"
                  data-stash-delete={entry.id}
                  aria-label={t('Delete stashed draft')}
                  title={t('Delete')}
                  onPointerDown={event => event.preventDefault()}
                  onClick={() => onDelete(entry)}
                >
                  <Icon name="close" size={13} />
                </button>
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
});
