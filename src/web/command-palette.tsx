import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  filterCommandPaletteGroups,
  flattenSelectableItems,
  itemPlainTitle,
  splitShortcutKeys,
  type CommandPaletteEntry,
  type CommandPaletteGroup,
  type CommandPaletteView,
} from './command-palette-search.ts';
import { Icon } from './icons.tsx';
import { t } from './i18n.ts';
import './command-palette.css';

interface StackEntry {
  readonly view: CommandPaletteView;
  readonly previousQuery: string;
  readonly previousActiveValue: string | null;
}

export interface CommandPaletteProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly rootGroups: readonly CommandPaletteGroup[];
  readonly searchOnlyGroups?: readonly CommandPaletteGroup[];
  readonly initialSubmenuValue?: string | null;
  readonly compactViewport?: boolean;
  readonly onError?: (message: string) => void;
}

function ShortcutKeycaps({ shortcut }: { shortcut: string }) {
  const keys = splitShortcutKeys(shortcut);
  return (
    <span className="command-palette-kbd-group" aria-hidden="true">
      {keys.map((key, index) => (
        <kbd className="command-palette-kbd" key={`${index}:${key}`}>
          {key}
        </kbd>
      ))}
    </span>
  );
}

export function CommandPalette({
  open,
  onClose,
  rootGroups,
  searchOnlyGroups,
  initialSubmenuValue,
  compactViewport = false,
  onError,
}: CommandPaletteProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const openerRef = useRef<HTMLElement | null>(null);
  const executedActionRef = useRef(false);
  const keyboardNavRef = useRef(false);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const baseId = useId();
  const listboxId = `${baseId}-listbox`;

  const [query, setQuery] = useState('');
  const [viewStack, setViewStack] = useState<readonly StackEntry[]>([]);
  const [activeValue, setActiveValue] = useState<string | null>(null);
  const [scrollFade, setScrollFade] = useState({ top: false, bottom: false });

  // Reset state whenever the palette opens cleanly.
  useEffect(() => {
    if (!open) return;
    executedActionRef.current = false;
    lastPointerRef.current = null;
    setQuery('');
    if (initialSubmenuValue) {
      const target = rootGroups
        .flatMap(group => group.items)
        .find(item => item.kind === 'submenu' && item.value === initialSubmenuValue);
      if (target && target.kind === 'submenu') {
        setViewStack([{
          view: {
            value: target.value,
            title: itemPlainTitle(target),
            placeholder: target.placeholder,
            groups: target.groups,
          },
          previousQuery: '',
          previousActiveValue: target.value,
        }]);
      } else {
        setViewStack([]);
      }
    } else {
      setViewStack([]);
    }
    setActiveValue(null);
  }, [open, initialSubmenuValue]);

  const restoreOpenerFocus = useCallback(() => {
    const opener = openerRef.current;
    openerRef.current = null;
    if (executedActionRef.current) return;
    if (opener && opener.isConnected && opener.getClientRects().length > 0 && !opener.matches(':disabled')) {
      opener.focus({ preventScroll: true });
    }
  }, []);

  // Open / close native <dialog> via showModal() so browser manages top layer, inert, and Escape.
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (!dialog.open) dialog.showModal();
      inputRef.current?.focus();
    } else {
      if (dialog.open) dialog.close();
      restoreOpenerFocus();
    }
  }, [open, restoreOpenerFocus]);

  // Safari fallback for `closedby="any"` light dismiss (requires press AND release outside rect).
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || !open || 'closedBy' in HTMLDialogElement.prototype) return;
    const isOutside = (event: PointerEvent) => {
      const rect = dialog.getBoundingClientRect();
      return (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      );
    };
    let pressedOutside = false;
    const onPointerDown = (event: PointerEvent) => {
      pressedOutside = isOutside(event);
    };
    const onPointerUp = (event: PointerEvent) => {
      if (pressedOutside && isOutside(event)) onClose();
      pressedOutside = false;
    };
    dialog.addEventListener('pointerdown', onPointerDown);
    dialog.addEventListener('pointerup', onPointerUp);
    return () => {
      dialog.removeEventListener('pointerdown', onPointerDown);
      dialog.removeEventListener('pointerup', onPointerUp);
    };
  }, [open, onClose]);

  const currentStackEntry = viewStack.length > 0 ? viewStack[viewStack.length - 1]! : null;
  const isInSubmenu = currentStackEntry !== null;

  // Keep live submenu groups fresh (e.g. if theme/document state updates while open).
  const activeGroups = useMemo<readonly CommandPaletteGroup[]>(() => {
    if (!currentStackEntry) return rootGroups;
    const liveSubmenu = rootGroups
      .flatMap(group => group.items)
      .find(item => item.kind === 'submenu' && item.value === currentStackEntry.view.value);
    if (liveSubmenu && liveSubmenu.kind === 'submenu') return liveSubmenu.groups;
    return currentStackEntry.view.groups;
  }, [currentStackEntry, rootGroups]);

  const isActionsOnly = !isInSubmenu && query.startsWith('>');

  const displayedGroups = useMemo(
    () =>
      filterCommandPaletteGroups({
        activeGroups,
        rootGroups,
        query,
        isInSubmenu,
        suggestionsLabel: t('Suggestions'),
        searchOnlyGroups,
      }),
    [activeGroups, rootGroups, query, isInSubmenu, searchOnlyGroups],
  );

  const selectableItems = useMemo(
    () => flattenSelectableItems(displayedGroups),
    [displayedGroups],
  );

  // Collision-free DOM option IDs regardless of non-ASCII characters in item values.
  const optionIdMap = useMemo(() => {
    const map = new Map<string, string>();
    let idx = 0;
    for (const group of displayedGroups) {
      for (const item of group.items) {
        map.set(item.value, `${baseId}-opt-${idx++}`);
      }
    }
    return map;
  }, [displayedGroups, baseId]);

  const resolvedActiveValue = useMemo(() => {
    if (selectableItems.length === 0) return null;
    if (activeValue && selectableItems.some(item => item.value === activeValue)) {
      return activeValue;
    }
    return selectableItems[0]!.value;
  }, [selectableItems, activeValue]);

  const activeItem = useMemo(
    () => selectableItems.find(item => item.value === resolvedActiveValue) ?? null,
    [selectableItems, resolvedActiveValue],
  );

  const updateScrollFade = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    const top = el.scrollTop > 2;
    const bottom = el.scrollTop + el.clientHeight < el.scrollHeight - 2;
    setScrollFade(current => (current.top === top && current.bottom === bottom ? current : { top, bottom }));
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updateScrollFade();
  }, [open, displayedGroups, updateScrollFade]);

  useEffect(() => {
    if (!open) return;
    const el = listRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateScrollFade);
    observer.observe(el);
    return () => observer.disconnect();
  }, [open, displayedGroups.length, updateScrollFade]);

  useLayoutEffect(() => {
    if (!open || !resolvedActiveValue || !keyboardNavRef.current) return;
    keyboardNavRef.current = false;
    const node = itemRefs.current.get(resolvedActiveValue);
    if (!node) return;
    const index = selectableItems.findIndex(item => item.value === resolvedActiveValue);
    if (index === 0 && listRef.current) {
      listRef.current.scrollTop = 0;
    } else {
      node.scrollIntoView({ block: 'nearest' });
    }
    updateScrollFade();
  }, [open, resolvedActiveValue, selectableItems, updateScrollFade]);

  const popSubmenu = useCallback(() => {
    if (!currentStackEntry) return;
    keyboardNavRef.current = true;
    setViewStack(stack => stack.slice(0, -1));
    setQuery(currentStackEntry.previousQuery);
    setActiveValue(currentStackEntry.previousActiveValue);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [currentStackEntry]);

  const executeItem = useCallback(
    (item: CommandPaletteEntry) => {
      if (item.disabled) return;
      if (item.kind === 'submenu') {
        setViewStack(stack => [
          ...stack,
          {
            view: {
              value: item.value,
              title: itemPlainTitle(item),
              placeholder: item.placeholder,
              groups: item.groups,
            },
            previousQuery: query,
            previousActiveValue: item.value,
          },
        ]);
        keyboardNavRef.current = true;
        setQuery('');
        setActiveValue(null);
        requestAnimationFrame(() => inputRef.current?.focus());
        return;
      }

      if (!item.keepOpen) {
        executedActionRef.current = true;
        // Close <dialog> synchronously before running the command so the page is no longer inert
        // when commands focus composers, rename inputs, or open another dialog.
        const dialog = dialogRef.current;
        if (dialog?.open) dialog.close();
        onClose();
      }
      Promise.resolve(item.run()).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        onError?.(message);
      });
    },
    [onClose, onError, query],
  );

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;

    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (selectableItems.length === 0) return;
      event.preventDefault();
      keyboardNavRef.current = true;
      const currentIndex = selectableItems.findIndex(item => item.value === resolvedActiveValue);
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      const nextIndex =
        currentIndex < 0
          ? 0
          : (currentIndex + delta + selectableItems.length) % selectableItems.length;
      setActiveValue(selectableItems[nextIndex]!.value);
      return;
    }

    if (event.key === 'Home' && !event.shiftKey && query === '' && selectableItems.length > 0) {
      event.preventDefault();
      keyboardNavRef.current = true;
      setActiveValue(selectableItems[0]!.value);
      return;
    }

    if (event.key === 'End' && !event.shiftKey && query === '' && selectableItems.length > 0) {
      event.preventDefault();
      keyboardNavRef.current = true;
      setActiveValue(selectableItems[selectableItems.length - 1]!.value);
      return;
    }

    if (event.key === 'Enter') {
      if (!activeItem) return;
      event.preventDefault();
      event.stopPropagation();
      executeItem(activeItem);
      return;
    }

    if (
      event.key === 'Backspace' &&
      query === '' &&
      isInSubmenu &&
      !event.repeat &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !event.shiftKey
    ) {
      event.preventDefault();
      popSubmenu();
    }
  }

  const placeholder = isInSubmenu
    ? (currentStackEntry.view.placeholder ?? t('Search…'))
    : compactViewport
      ? t('Search commands and tasks…')
      : t('Search commands, documents, and tasks…');

  const activeOptionId = resolvedActiveValue ? optionIdMap.get(resolvedActiveValue) : undefined;
  const showBackHint = isInSubmenu && query === '';

  return (
    <dialog
      ref={dialogRef}
      className="command-palette-dialog"
      data-command-palette="true"
      aria-label={t('Command palette')}
      // Native light-dismiss in Chrome/Edge/Firefox; Safari uses the pointerdown/up fallback above.
      {...({ closedby: 'any' } as Record<string, string>)}
      onCancel={event => {
        event.preventDefault();
        onClose();
      }}
      onClose={() => {
        if (!dialogRef.current?.open && open) onClose();
      }}
    >
      {open && (
        <>
          <div className="command-palette-header">
            <div className="command-palette-start-addon">
              {isInSubmenu ? (
                <button
                  type="button"
                  className="command-palette-back"
                  aria-label={t('Back')}
                  onClick={popSubmenu}
                >
                  <Icon name="arrowLeft" size={16} />
                </button>
              ) : (
                <Icon name="search" size={16} />
              )}
            </div>
            <input
              ref={inputRef}
              type="text"
              className="command-palette-input"
              role="combobox"
              aria-expanded="true"
              aria-autocomplete="list"
              aria-controls={listboxId}
              aria-activedescendant={activeOptionId}
              aria-label={placeholder}
              placeholder={placeholder}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              value={query}
              onChange={event => {
                setQuery(event.target.value);
                setActiveValue(null);
                if (listRef.current) listRef.current.scrollTop = 0;
              }}
              onKeyDown={handleKeyDown}
            />
          </div>

          <div className="command-palette-panel">
            {displayedGroups.length === 0 ? (
              <div className="command-palette-empty" role="status">
                {isActionsOnly
                  ? t('No matching actions.')
                  : isInSubmenu
                    ? t('No matching items.')
                    : t('No matching commands, documents, or tasks.')}
              </div>
            ) : (
              <div
                ref={listRef}
                id={listboxId}
                role="listbox"
                aria-label={t('Commands')}
                className="command-palette-list"
                data-fade-top={scrollFade.top ? 'true' : 'false'}
                data-fade-bottom={scrollFade.bottom ? 'true' : 'false'}
                onScroll={updateScrollFade}
              >
                {displayedGroups.map(group => {
                  const groupLabelId = group.label ? `${baseId}-grp-${group.value}` : undefined;
                  return (
                    <div
                      key={group.value}
                      className="command-palette-group"
                      role="group"
                      aria-labelledby={groupLabelId}
                    >
                      {group.label && (
                        <div
                          id={groupLabelId}
                          role="presentation"
                          className="command-palette-group-label"
                        >
                          {group.label}
                        </div>
                      )}
                      {group.items.map(item => {
                        const isActive = !item.disabled && item.value === resolvedActiveValue;
                        const optId = optionIdMap.get(item.value);
                        const inlineDescription =
                          item.description && !item.descriptionBelow ? item.description : null;
                        const belowDescription =
                          item.description && item.descriptionBelow ? item.description : null;

                        return (
                          <div
                            key={item.value}
                            id={optId}
                            ref={node => {
                              if (node) itemRefs.current.set(item.value, node);
                              else itemRefs.current.delete(item.value);
                            }}
                            role="option"
                            aria-selected={isActive}
                            aria-disabled={item.disabled || undefined}
                            data-active={isActive ? 'true' : undefined}
                            data-command-value={item.value}
                            className="command-palette-item"
                            onPointerMove={event => {
                              if (item.disabled || event.pointerType !== 'mouse') return;
                              const prev = lastPointerRef.current;
                              if (prev && prev.x === event.clientX && prev.y === event.clientY) return;
                              lastPointerRef.current = { x: event.clientX, y: event.clientY };
                              if (resolvedActiveValue !== item.value) {
                                setActiveValue(item.value);
                              }
                            }}
                            onMouseDown={event => {
                              event.preventDefault();
                            }}
                            onClick={() => executeItem(item)}
                          >
                            <span className="command-palette-row-content">
                              <span className="command-palette-icon" aria-hidden="true">
                                {item.icon}
                              </span>
                              <span className="command-palette-title-line">
                                {item.titleLeadingContent}
                                <span className="command-palette-title">{item.title}</span>
                                {inlineDescription && (
                                  <span className="command-palette-inline-desc">
                                    {inlineDescription}
                                  </span>
                                )}
                              </span>
                              {belowDescription && (
                                <span className="command-palette-below-desc">
                                  {belowDescription}
                                </span>
                              )}
                            </span>

                            {(item.titleTrailingContent ||
                              item.timestamp ||
                              item.shortcut ||
                              item.kind === 'submenu') && (
                              <span className="command-palette-trailing">
                                {item.titleTrailingContent}
                                {item.timestamp && (
                                  <span className="command-palette-timestamp">
                                    {item.timestamp}
                                  </span>
                                )}
                                {item.shortcut && <ShortcutKeycaps shortcut={item.shortcut} />}
                                {item.kind === 'submenu' && (
                                  <span className="command-palette-chevron" aria-hidden="true">
                                    <Icon name="chevronRight" size={15} />
                                  </span>
                                )}
                              </span>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="command-palette-footer">
            <div className="command-palette-footer-hints">
              <span className="command-palette-kbd-group">
                <kbd className="command-palette-kbd" aria-hidden="true">
                  <Icon name="arrowUp" size={12} />
                </kbd>
                <kbd className="command-palette-kbd" aria-hidden="true">
                  <Icon name="arrowDown" size={12} />
                </kbd>
                <span className="command-palette-footer-hint-label">{t('Navigate')}</span>
              </span>
              <span className="command-palette-kbd-group">
                <kbd className="command-palette-kbd">Enter</kbd>
                <span className="command-palette-footer-hint-label">{t('Select')}</span>
              </span>
              {showBackHint && (
                <span className="command-palette-kbd-group">
                  <kbd className="command-palette-kbd">Backspace</kbd>
                  <span className="command-palette-footer-hint-label">{t('Back')}</span>
                </span>
              )}
              <span className="command-palette-kbd-group">
                <kbd className="command-palette-kbd">Esc</kbd>
                <span className="command-palette-footer-hint-label">{t('Close')}</span>
              </span>
            </div>
          </div>
        </>
      )}
    </dialog>
  );
}
