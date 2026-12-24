import { Fragment, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { modelServiceTier, type AgentId, type RuntimeStatus, type TaskPermissions } from '../shared.ts';
import { Icon } from './icons.tsx';
import { BrandIcon } from './brand-icon.tsx';
import { errorText, t } from './i18n.ts';
import { browserStorage } from './storage.ts';
import { effortName } from './effort-slider.tsx';
import { permissionText } from './task-permissions.tsx';
import { PickerUsage, type RefreshUsage } from './usage.tsx';
import { shownModels } from './agent-choice.ts';
import { viewOf, isNode } from './owner-window.ts';
import {
  favoriteKey,
  favoriteShortcutIndex,
  favoriteShortcutLabel,
  isFavoriteModel,
  pickerShortcutCommand,
  pickerToggleShortcutLabel,
  useFavoriteModels,
} from './agent-providers.ts';
import {
  formatModelDisplayName,
  formatModelSlug,
  formatModelSource,
  getDisplayModelName,
  getTriggerDisplayModelName,
  rankModelPickerSearch,
  resolveModelShortName,
  sortProviderModelsWithFavorites,
} from './model-search.ts';

export const AGENT_PICKER_SHORTCUT_EVENT = 'papilot:agent-picker-shortcut';

function SpeedBolts({ tier, size }: { tier: string; size: number }) {
  return <span className="agent-speed-bolts" aria-hidden="true">
    <Icon name="bolt" size={size}/>
    {tier === 'ultrafast' && <Icon name="bolt" size={size}/>}
  </span>;
}

// The picker and an existing conversation use the same compact model label.
function ModelLabel({ model, effort, speed }: { model: string; effort?: string | null; speed?: string }) {
  return <span className="agent-model-label"><span className="agent-model-name">{model}</span>{effort && <small>{effortName(effort)}</small>}{speed && <SpeedBolts tier={speed} size={13}/>}</span>;
}

export function AgentConnectionNotice({ name, runtime, reconnecting, onReconnect }: { name: string; runtime?: RuntimeStatus; reconnecting: boolean; onReconnect: () => void }) {
  if (!runtime || (runtime.connected && runtime.authenticated)) return null;
  const error = runtime.error ? errorText(runtime.error) : '', first = error.split(/:\s|\.\s/)[0];
  const connecting = runtime.installed !== false && !error && !runtime.connected;
  // An agent that was not found is not connecting: say so until it is installed and Reconnect finds it.
  const message = runtime.installed === false ? t('{agent} was not found on this computer. Install or set it up, then select Reconnect.', { agent: name })
    : error ? (first.length <= 120 ? first : t('{agent} is unavailable', { agent: name })) : runtime.connected ? t('Sign-in required') : t('Connecting to {agent}…', { agent: name });
  // A running agent without a sign-in reloads the host's current one (see connectAgent).
  const signedOut = runtime.connected && !runtime.authenticated;
  return <div className="agent-connection" data-state={connecting ? 'connecting' : 'error'}>
    <div className="agent-connection-message" role="status">{connecting ? <span className="spinner" aria-hidden="true"/> : <Icon name="alert" size={14}/>}<span>{message}</span></div>
    {error && error !== message && <details><summary>{t('Connection details')}</summary><p>{error}</p></details>}
    <button type="button" disabled={reconnecting} title={signedOut ? t('Use the current {agent} sign-in on the Papilot host', { agent: name }) : undefined} onClick={onReconnect}><Icon name="refresh" size={12}/>{reconnecting ? signedOut ? t('Refreshing…') : t('Connecting…') : signedOut ? t('Refresh') : t('Reconnect')}</button>
  </div>;
}

// Adding an agent is the way forward, so it is the main action; Reconnect
// checks again once one is installed.
export function NoAgentNotice({ message, reconnecting, onReconnect, onAdd, hosted = false }: { message?: string; reconnecting: boolean; onReconnect: () => void; onAdd: () => void; hosted?: boolean }) {
  return <div className="agent-connection no-agent" data-state="error">
    <div className="agent-connection-message" role="status"><Icon name="alert" size={14}/><span>{message || (hosted ? t('Unavailable') : t('No agent is set up on this computer yet. Add one, such as Codex or Claude Code, then select Reconnect.'))}</span></div>
    <div className="agent-connection-actions">
      {!hosted && <button type="button" className="button primary compact" onClick={onAdd}>{t('Add an agent')}</button>}
      <button type="button" className="button secondary compact" disabled={reconnecting} onClick={onReconnect}><Icon name="refresh" size={13}/>{reconnecting ? t('Connecting…') : t('Reconnect')}</button>
    </div>
  </div>;
}

// Shown to authors who chose another agent before Papilot Writer existed:
// their choice stays, and this suggests trying the built-in agent once.
export function WriterSuggestion({ ready, onUse, onSetUp, onDismiss }: { ready: boolean; onUse: () => void; onSetUp: () => void; onDismiss: () => void }) {
  return <div className="agent-connection writer-suggestion" data-state="info">
    <div className="agent-connection-message" role="note"><BrandIcon name="papilot" size={16}/><span>{t('Try Papilot Writer, the writing agent built into Papilot. Your current agent stays the default until you switch.')}</span></div>
    <div className="agent-connection-actions">
      {ready ? <button type="button" className="button primary compact" onClick={onUse}>{t('Use Papilot Writer')}</button>
        : <button type="button" className="button primary compact" onClick={onSetUp}>{t('Set up Papilot Writer')}</button>}
      <button type="button" className="button secondary compact" onClick={onDismiss}>{t('Not now')}</button>
    </div>
  </div>;
}

// Recent agent and model choices, newest first, shown as suggestions when Favorites is empty.
const RECENT = 'papilot:recent-models';
function readRecent(): { agent: AgentId; model: string }[] {
  try { const value = JSON.parse(browserStorage.getItem(RECENT) || '[]'); return Array.isArray(value) ? value.filter(item => item && typeof item.agent === 'string' && typeof item.model === 'string').slice(0, 5) : []; } catch { return []; }
}
function remember(agent: AgentId, model: string) {
  const next = [{ agent, model }, ...readRecent().filter(item => item.agent !== agent || item.model !== model)].slice(0, 5);
  browserStorage.setItem(RECENT, JSON.stringify(next));
}

export interface AgentOption { value: AgentId; label: string; badge?: string; runtime?: RuntimeStatus; allowUnknownDefault?: boolean }

// An agent's models in runs of the same source, in list order; models without one stay ungrouped.
function bySource(items: Choice[]) {
  const parts: { source?: string; items: Choice[] }[] = [];
  for (const item of items) {
    const last = parts.at(-1);
    if (last && last.source === item.source) last.items.push(item); else parts.push({ source: item.source, items: [item] });
  }
  return parts;
}

interface Choice {
  key: string;
  agent: AgentOption;
  model: string;
  name: string;
  displayName: string;
  shortName?: string;
  source?: string;
  isDefault: boolean;
  recent: boolean;
}

function speedName(tier: string) {
  if (tier === 'default') return t('Standard');
  return tier === 'ultrafast' ? t('Ultrafast') : t('Fast');
}

// An agent's state when it cannot be used yet, shown beside its name and on the rail dot.
function agentState(runtime?: RuntimeStatus) {
  if (runtime?.installed === false) return t('Not found');
  if (!runtime || (!runtime.connected && !runtime.error)) return t('Connecting…');
  if (!runtime.connected) return t('Unavailable');
  return runtime.authenticated ? '' : t('Sign-in required');
}
function agentStateKind(runtime?: RuntimeStatus): 'ready' | 'connecting' | 'warn' {
  if (!runtime || (!runtime.connected && !runtime.error && runtime.installed !== false)) return 'connecting';
  return runtime.connected && runtime.authenticated ? 'ready' : 'warn';
}

type RailTab = 'favorites' | AgentId;

/** Holds the page still behind the open picker while allowing scroll inside the picker's own regions. */
function lockBackgroundScroll(popup: HTMLElement | null) {
  if (!popup) return;
  const ownerDocument = popup.ownerDocument;
  const shouldAllowOverlayScroll = (target: EventTarget | null) =>
    isNode(target) &&
    target instanceof Element &&
    Boolean(target.closest('.agent-picker-columns, [data-model-picker-content], [data-model-picker-effort], .task-permissions-menu'));
  const preventWheel = (event: WheelEvent) => {
    if (!shouldAllowOverlayScroll(event.target)) event.preventDefault();
  };
  const preventTouch = (event: TouchEvent) => {
    if (!shouldAllowOverlayScroll(event.target)) event.preventDefault();
  };
  ownerDocument.addEventListener('wheel', preventWheel, { capture: true, passive: false });
  ownerDocument.addEventListener('touchmove', preventTouch, { capture: true, passive: false });
  return () => {
    ownerDocument.removeEventListener('wheel', preventWheel, { capture: true });
    ownerDocument.removeEventListener('touchmove', preventTouch, { capture: true });
  };
}

// Three-column popover faithfully ported from T3 Code:
// left provider rail (with animated indicator & + button), center fuzzy-ranked searchable model list
// with ⌘1–⌘9 jump shortcuts on visible models, right Thinking Level column with first-letter typeahead,
// and bottom footer with Speed segmented toggle + nested horizontal-icon Permissions menu.
export function AgentPicker({
  label,
  agents,
  agent,
  model,
  effort,
  serviceTier,
  reconnecting,
  onReconnect,
  onSelect,
  onChange,
  onAddProvider,
  composerShortcut = false,
  disabled,
  description,
  permissions,
  permissionMode,
  allowUnknownDefault = true,
  noAgent = false,
  singleAgent = false,
  refreshUsage,
}: {
  label?: string;
  agents: AgentOption[];
  agent: AgentId;
  model: string;
  effort: string;
  serviceTier?: string;
  reconnecting: boolean;
  onReconnect: () => void;
  onSelect: (agent: AgentId, model: string, options?: { shortcut?: boolean }) => void;
  onChange: (change: Partial<{ effort: string; serviceTier: string }>) => void;
  onAddProvider?: () => void;
  composerShortcut?: boolean;
  disabled?: boolean;
  description?: string;
  allowUnknownDefault?: boolean;
  permissions?: ReactNode;
  permissionMode?: TaskPermissions;
  noAgent?: boolean;
  singleAgent?: boolean;
  refreshUsage?: RefreshUsage;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const railContentRef = useRef<HTMLDivElement>(null);
  const effortColRef = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState('');
  const [recent, setRecent] = useState(readRecent);
  const [rail, setRail] = useState<RailTab>(agent);
  const [indicatorPos, setIndicatorPos] = useState<{ axis: 'y' | 'x'; offset: number } | null>(null);
  const pendingFocus = useRef<'effort' | 'search' | null>(null);
  const [focusTick, setFocusTick] = useState(0);
  const { favorites, toggleFavorite } = useFavoriteModels();

  const single = singleAgent && agents.length === 1;
  const current = agents.find(item => item.value === agent) || agents[0];
  const runtime = current?.runtime, models = runtime?.models || [];
  const selected = model ? models.find(item => item.id === model) : models.find(item => item.isDefault);
  const agentName = current?.label || agent;
  const modelDisplayName = (agentId: AgentId, item?: { id: string; name: string }, agentLabel?: string) => {
    if (!item) return undefined;
    if (agentId === 'chatgpt' && item.id === 'chatgpt-pro' && agentLabel) return agentLabel;
    return formatModelDisplayName(item);
  };
  const fullModelName = modelDisplayName(agent, selected, agentName) || (model ? formatModelSlug(model) : '') || t('Default model');
  const triggerModelName = selected
    ? getTriggerDisplayModelName({ name: fullModelName, subProvider: selected.source }, agent)
    : fullModelName;
  const currentEffort = effort || selected?.defaultEffort;
  const tiers = agent === 'codex' && serviceTier !== undefined ? selected?.serviceTiers : undefined;
  const speed = modelServiceTier(selected, serviceTier);
  const accelerated = Boolean(tiers?.includes(speed));
  const permission = runtime?.permissionOptions?.find(option => option.value === permissionMode);
  const disconnected = Boolean(runtime && (!runtime.connected || !runtime.authenticated));
  const shortcutHint = composerShortcut ? pickerToggleShortcutLabel() : '';
  const summary = noAgent
    ? t('No agent')
    : [single ? '' : agentName, fullModelName, currentEffort ? effortName(currentEffort) : '', accelerated ? speedName(speed) : '', permission ? permissionText(permission.label) : '']
        .filter((part, index, all) => part && all.indexOf(part) === index)
        .join(' · ');

  // Every model of every agent that the author did not hide; an agent without a model list offers its default.
  const choicesFor = (option: AgentOption): Choice[] => {
    const items = option.runtime?.models || [];
    const shown = shownModels(option.runtime, option.value === agent ? model : undefined);
    const raw: Choice[] = [
      ...((option.allowUnknownDefault ?? allowUnknownDefault) && !items.some(item => item.isDefault)
        ? [{
            key: `${option.value}\n`,
            agent: option,
            model: '',
            name: t('Default model'),
            displayName: t('Default model'),
            isDefault: false,
            recent: false,
          }]
        : []),
      ...shown.map(item => {
        const name = modelDisplayName(option.value, item, option.label) || formatModelSlug(item.id);
        const source = formatModelSource(item, shown);
        const displayName = getDisplayModelName({ name, subProvider: source });
        const shortName = resolveModelShortName({ name }, option.value);
        return {
          key: `${option.value}\n${item.id}`,
          agent: option,
          model: item.id,
          name,
          displayName,
          shortName,
          source,
          isDefault: item.isDefault,
          recent: false,
        };
      }).map((choice, _, list) => {
        const collides = list.some(
          other => other.key !== choice.key && other.displayName === choice.displayName && other.source === choice.source,
        );
        if (!collides) return choice;
        const slug = formatModelSlug(choice.model);
        if (!slug || slug === choice.displayName) return choice;
        return { ...choice, name: `${choice.name} · ${slug}`, displayName: `${choice.displayName} · ${slug}` };
      }),
    ];
    return raw;
  };

  const allChoicesByAgent = new Map(agents.map(option => [option.value, choicesFor(option)]));
  const allFlatChoices = agents.flatMap(option => allChoicesByAgent.get(option.value) || []);
  const favoritesSet = new Set(favorites.map(entry => favoriteKey(entry.agent, entry.model, entry.providerId)));

  const findChoice = (agentId: AgentId, modelId: string) => {
    const items = allChoicesByAgent.get(agentId) || [];
    return items.find(choice => choice.model === modelId) || (!modelId ? items.find(choice => choice.isDefault) : undefined);
  };

  // Active favorites filtered to currently offered agents and visible models, preserving user order.
  const favoriteChoices: Choice[] = favorites.flatMap(entry => {
    const found = findChoice(entry.agent, entry.model);
    return found ? [{ ...found, key: `fav\n${found.key}`, recent: false }] : [];
  });

  const isSelected = (choice: Choice) =>
    choice.agent.value === agent && (choice.model === model || (!model && (choice.isDefault || choice.model === '')));
  const effectiveRail: RailTab = single
    ? (current?.value || agents[0]?.value || agent)
    : (rail === 'favorites' || agents.some(item => item.value === rail) ? rail : (current?.value || agents[0]?.value || 'favorites'));

  const searching = query.trim().length > 0;
  const showSidebar = !single && !searching && agents.length > 0;

  // Exact T3 ranked fuzzy search across all offered models with favorite boost (-24).
  const searchResults: Choice[] = searching
    ? rankModelPickerSearch(allFlatChoices, query, choice => ({
        name: choice.name,
        slug: formatModelSlug(choice.model),
        ...(choice.shortName ? { shortName: choice.shortName } : {}),
        ...(choice.source ? { subProvider: choice.source } : {}),
        driverKind: choice.agent.value,
        providerDisplayName: choice.agent.label,
        isFavorite: favoritesSet.has(favoriteKey(choice.agent.value, choice.model)),
      }))
    : [];

  const recentItems: Choice[] = !searching && effectiveRail === 'favorites' && !favoriteChoices.length
    ? recent.flatMap(item => {
        const found = findChoice(item.agent, item.model);
        return found ? [{ ...found, key: `recent\n${found.key}`, recent: true }] : [];
      })
    : [];

  const railOption = effectiveRail !== 'favorites' ? agents.find(item => item.value === effectiveRail) : undefined;
  // In a provider tab, float starred models to the top (matching T3's groupFavorites: true).
  const railChoices = railOption
    ? sortProviderModelsWithFavorites(
        allChoicesByAgent.get(railOption.value) || [],
        choice => favoritesSet.has(favoriteKey(choice.agent.value, choice.model)),
      )
    : [];

  // Split provider tab into starred-at-top vs remaining source groups when multiple sources exist.
  const railHasSources = railChoices.some(choice => Boolean(choice.source));
  const railStarredChoices = railHasSources
    ? railChoices.filter(choice => favoritesSet.has(favoriteKey(choice.agent.value, choice.model)))
    : [];
  const railUnstarredChoices = railHasSources
    ? railChoices.filter(choice => !favoritesSet.has(favoriteKey(choice.agent.value, choice.model)))
    : railChoices;

  const visible: Choice[] = searching
    ? searchResults
    : effectiveRail === 'favorites'
      ? (favoriteChoices.length ? favoriteChoices : recentItems)
      : railChoices;

  // ⌘1–⌘9 jump shortcuts apply to the first 9 visible models in ANY tab (Favorites, Provider, or Search).
  const jumpLabelByKey = new Map<string, string>();
  visible.slice(0, 9).forEach((choice, index) => {
    const badge = favoriteShortcutLabel(index);
    if (badge) jumpLabelByKey.set(choice.key, badge);
  });

  function focusSearchInput() {
    search.current?.focus({ preventScroll: true });
  }

  /** Focuses the checked reasoning level, else the first level (T3 ProviderModelPicker.tsx:207). */
  function focusEffort(): boolean {
    const column = effortColRef.current;
    if (!column) return false;
    const row =
      column.querySelector<HTMLElement>('[data-effort-level][aria-checked="true"]:not(:disabled)') ??
      column.querySelector<HTMLElement>('[data-effort-level]:not(:disabled)') ??
      column.querySelector<HTMLElement>('[data-effort-row]:not(:disabled)');
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: 'nearest' });
    return row != null;
  }

  function position() {
    const box = panel.current, btn = trigger.current;
    if (!box || !btn) return;
    const view = viewOf(box);
    const rect = btn.getBoundingClientRect();
    box.style.left = `${Math.max(8, Math.min(rect.left, view.innerWidth - box.offsetWidth - 8))}px`;
    const below = rect.bottom + 6, above = rect.top - box.offsetHeight - 6;
    box.style.top = `${Math.max(8, Math.min(below + box.offsetHeight > view.innerHeight - 8 && above >= 8 ? above : below, view.innerHeight - box.offsetHeight - 8))}px`;
  }

  useLayoutEffect(() => {
    if (open) position();
  }, [open, agent, model, selected, effectiveRail, searching, favoriteChoices.length]);

  // Apply post-selection / post-tab-switch focus synchronously on commit instead of
  // scheduling a dangling requestAnimationFrame that can steal focus from subsequent input.
  useLayoutEffect(() => {
    const target = pendingFocus.current;
    if (!target) return;
    pendingFocus.current = null;
    if (!open) return;
    if (target === 'effort') focusEffort();
    else focusSearchInput();
  }, [open, agent, model, selected, effectiveRail, focusTick]);

  // Measure the active rail tab so the animated blue selection indicator slides smoothly.
  useLayoutEffect(() => {
    if (!open || !showSidebar) {
      setIndicatorPos(null);
      return;
    }
    const content = railContentRef.current;
    if (!content) return;
    const measure = () => {
      const target = content.querySelector<HTMLElement>(`[data-rail="${CSS.escape(effectiveRail)}"]`);
      if (!target) {
        setIndicatorPos(null);
        return;
      }
      const view = viewOf(content);
      const horizontal = view.matchMedia('(max-width: 680px)').matches;
      setIndicatorPos(
        horizontal
          ? { axis: 'x', offset: target.offsetLeft + target.offsetWidth / 2 - 10 }
          : { axis: 'y', offset: target.offsetTop + target.offsetHeight / 2 - 10 },
      );
    };
    measure();
    const observer = new (viewOf(content) as typeof window).ResizeObserver(measure);
    observer.observe(content);
    return () => observer.disconnect();
  }, [open, showSidebar, effectiveRail, agents.length]);

  useEffect(() => {
    if (!open) return;
    const box = panel.current;
    const view = viewOf(trigger.current);
    const dismiss = () => box?.hidePopover();
    const openedTop = trigger.current?.getBoundingClientRect().top ?? 0;
    const scroll = (event: Event) => {
      if (view.matchMedia('(max-width: 680px)').matches) return;
      if (!isNode(event.target) || !event.target.contains(trigger.current) || box?.contains(event.target)) return;
      const top = trigger.current?.getBoundingClientRect().top ?? openedTop;
      if (Math.abs(top - openedTop) > 1) dismiss();
    };
    const observer = new (view as typeof window).ResizeObserver(() => {
      if (box?.matches(':popover-open')) position();
    });
    if (box) observer.observe(box);
    const unlock = lockBackgroundScroll(box);
    view.addEventListener('resize', dismiss);
    view.document.addEventListener('scroll', scroll, true);
    return () => {
      unlock?.();
      observer.disconnect();
      view.removeEventListener('resize', dismiss);
      view.document.removeEventListener('scroll', scroll, true);
    };
  }, [open]);

  useEffect(() => {
    if (disabled || noAgent) panel.current?.hidePopover();
  }, [disabled, noAgent]);

  function revealOption(option: HTMLElement | null | undefined) {
    const container = list.current;
    if (!container || !option) return;
    const bounds = container.getBoundingClientRect(), item = option.getBoundingClientRect();
    // scrollIntoView can also scroll the containing modal. That dismisses
    // the picker as soon as it opens inside a scrollable dialog.
    if (item.top < bounds.top) container.scrollTop -= bounds.top - item.top;
    else if (item.bottom > bounds.bottom) container.scrollTop += item.bottom - bounds.bottom;
  }

  // Keep the active option in view while moving through the list with the keyboard.
  useEffect(() => {
    if (open && active) revealOption(list.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(active)}"]`));
  }, [active, open]);

  const railTabs: RailTab[] = single ? [] : ['favorites', ...agents.map(option => option.value)];

  function show(target?: 'permissions') {
    if (disabled || noAgent) return;
    setQuery('');
    setRecent(readRecent());
    // Exact T3 initial tab logic: open to Favorites whenever any pickable favorite exists,
    // unless single-agent or the current provider needs setup/reconnect.
    const initialRail: RailTab = single
      ? (current?.value || agents[0]?.value || agent)
      : (!disconnected && favoriteChoices.length > 0 ? 'favorites' : (current?.value || agents[0]?.value || 'favorites'));
    setRail(initialRail);
    panel.current?.showPopover();
    position();
    setOpen(true);
    const initialList = initialRail === 'favorites'
      ? (favoriteChoices.length ? favoriteChoices : recentItems)
      : sortProviderModelsWithFavorites(
          allChoicesByAgent.get(initialRail) || [],
          choice => favoritesSet.has(favoriteKey(choice.agent.value, choice.model)),
        );
    const chosen = initialList.find(isSelected);
    setActive(chosen?.key || initialList[0]?.key || '');
    const view = viewOf(panel.current);
    if (target !== 'permissions' && !view.matchMedia('(pointer: coarse)').matches) {
      focusSearchInput();
    }
    view.requestAnimationFrame(() => {
      revealOption(list.current?.querySelector<HTMLElement>('[aria-selected="true"]'));
      if (target === 'permissions') {
        panel.current?.querySelector<HTMLButtonElement>('[data-composer-permissions-trigger]')?.click();
      }
    });
  }

  function selectRail(next: RailTab, keepFocusInRail = false) {
    setRail(next);
    setQuery('');
    const items = next === 'favorites'
      ? (favoriteChoices.length ? favoriteChoices : recentItems)
      : sortProviderModelsWithFavorites(
          allChoicesByAgent.get(next) || [],
          choice => favoritesSet.has(favoriteKey(choice.agent.value, choice.model)),
        );
    const chosen = items.find(isSelected);
    setActive(chosen?.key || items[0]?.key || '');
    if (!keepFocusInRail) {
      const view = viewOf(panel.current);
      if (!view.matchMedia('(pointer: coarse)').matches) {
        pendingFocus.current = 'search';
        setFocusTick(tick => tick + 1);
      }
    }
  }

  function choose(choice: Choice, moveFocusToEffort = true, shortcut = false) {
    if (disabled) return;
    onSelect(choice.agent.value, choice.model, shortcut ? { shortcut: true } : undefined);
    remember(choice.agent.value, choice.model);
    setActive(choice.key);
    if (moveFocusToEffort) {
      const view = viewOf(panel.current);
      if (!view.matchMedia('(pointer: coarse)').matches) {
        pendingFocus.current = 'effort';
        setFocusTick(tick => tick + 1);
      }
    }
  }

  // Capture-phase window shortcuts while open: Mod+Shift+Up/Down cycles rail tabs, Mod+1..9 picks visible model.
  const openShortcutRef = useRef({ visible, railTabs, effectiveRail, selectRail, choose });
  openShortcutRef.current = { visible, railTabs, effectiveRail, selectRail, choose };
  useEffect(() => {
    if (!open) return;
    const view = viewOf(panel.current);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229) return;
      const cmd = pickerShortcutCommand(event);
      if ((cmd === 'previousProvider' || cmd === 'nextProvider') && openShortcutRef.current.railTabs.length > 1) {
        event.preventDefault();
        event.stopPropagation();
        const { railTabs: tabs, effectiveRail: currentTab } = openShortcutRef.current;
        const idx = tabs.indexOf(currentTab);
        const dir = cmd === 'nextProvider' ? 1 : -1;
        const next = tabs[idx < 0 ? (dir === 1 ? 0 : tabs.length - 1) : (idx + dir + tabs.length) % tabs.length];
        openShortcutRef.current.selectRail(next);
        return;
      }
      const slot = favoriteShortcutIndex(event);
      if (slot >= 0 && slot < openShortcutRef.current.visible.length) {
        event.preventDefault();
        event.stopPropagation();
        openShortcutRef.current.choose(openShortcutRef.current.visible[slot], true, true);
      }
    };
    view.addEventListener('keydown', onKeyDown, true);
    return () => view.removeEventListener('keydown', onKeyDown, true);
  }, [open]);

const optionDomId = (prefix: string, key: string) =>
  `${prefix}-${key.replace(/[^a-zA-Z0-9-]/g, ch => `_${ch.codePointAt(0)!.toString(16)}_`)}`;

// Listen to targeted composer Mod+Shift+M / Mod+Shift+A / Mod+1..9 shortcut events dispatched on this trigger button.
  const composerHandlerRef = useRef({ show, choose, favoriteChoices, open, disabled, noAgent });
  composerHandlerRef.current = { show, choose, favoriteChoices, open, disabled, noAgent };
  useEffect(() => {
    if (!composerShortcut) return;
    const btn = trigger.current;
    if (!btn) return;
    const onShortcut = (event: Event) => {
      const detail = (event as CustomEvent<{ command?: 'toggle' | 'permissions' | 'favorite'; slot?: number }>).detail;
      if (!btn.isConnected || btn.offsetParent === null) return;
      const cur = composerHandlerRef.current;
      if (cur.disabled || cur.noAgent) return;
      if (detail?.command === 'favorite') {
        const slot = detail.slot;
        if (typeof slot !== 'number' || slot < 0 || slot >= cur.favoriteChoices.length) return;
        event.preventDefault();
        cur.choose(cur.favoriteChoices[slot], false, true);
        return;
      }
      if (detail?.command === 'permissions') {
        event.preventDefault();
        if (panel.current?.matches(':popover-open')) {
          panel.current.querySelector<HTMLButtonElement>('[data-composer-permissions-trigger]')?.click();
        } else {
          cur.show('permissions');
        }
        return;
      }
      event.preventDefault();
      if (panel.current?.matches(':popover-open')) {
        panel.current.hidePopover();
        btn.focus();
      } else {
        cur.show();
      }
    };
    btn.addEventListener(AGENT_PICKER_SHORTCUT_EVENT, onShortcut);
    return () => btn.removeEventListener(AGENT_PICKER_SHORTCUT_EVENT, onShortcut);
  }, [composerShortcut]);

  function move(step: number) {
    if (!visible.length) return;
    const index = visible.findIndex(choice => choice.key === active);
    setActive(visible[(index + step + visible.length) % visible.length].key);
  }

  function moveSpeedRadio(event: ReactKeyboardEvent<HTMLElement>, values: string[], currentIndex: number, apply: (value: string) => void) {
    if (!values.length) return;
    let next = -1;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (currentIndex + 1) % values.length;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (currentIndex - 1 + values.length) % values.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = values.length - 1;
    if (next < 0) return;
    event.preventDefault();
    apply(values[next]);
    const group = event.currentTarget.closest('[role="radiogroup"]');
    const radios = group?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
    radios?.[next]?.focus();
  }

  // Exact T3 ComposerModelEffort moveBetweenRows: Up/Down moves between levels,
  // and typing a letter (l/m/h/x/u) jumps straight to the matching level by label.
  function moveEffortRows(event: ReactKeyboardEvent<HTMLElement>) {
    if (event.key === 'ArrowLeft' && !event.altKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      event.stopPropagation();
      focusSearchInput();
      return;
    }
    const arrow = event.key === 'ArrowDown' || event.key === 'ArrowUp';
    if (
      !arrow &&
      (event.key.length !== 1 ||
        event.key.trim() === '' ||
        event.ctrlKey ||
        event.altKey ||
        event.metaKey ||
        event.nativeEvent.isComposing)
    ) {
      return;
    }
    const rows = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-effort-row]:not(:disabled)'),
    );
    if (!rows.length) return;
    const index = rows.findIndex(row => row === event.currentTarget.ownerDocument.activeElement);
    const next = arrow
      ? rows[Math.min(rows.length - 1, Math.max(0, index + (event.key === 'ArrowDown' ? 1 : -1)))]
      : [...rows.slice(index + 1), ...rows.slice(0, index + 1)].find(row =>
          row.dataset.effortLevel?.toLowerCase().startsWith(event.key.toLowerCase()),
        );
    if (!next) return;
    event.preventDefault();
    event.stopPropagation();
    next.focus();
    next.scrollIntoView({ block: 'nearest' });
  }

  function moveRailTab(event: ReactKeyboardEvent<HTMLButtonElement>, tabs: RailTab[], currentIndex: number) {
    if (!event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.key === 'ArrowRight') {
      event.preventDefault();
      focusSearchInput();
      return;
    }
    let next = -1;
    if (event.key === 'ArrowDown') next = (currentIndex + 1) % tabs.length;
    else if (event.key === 'ArrowUp') next = (currentIndex - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabs.length - 1;
    if (next < 0) return;
    event.preventDefault();
    selectRail(tabs[next], true);
    const buttons = railContentRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    buttons?.[next]?.focus();
  }

  const inFavoritesTab = !searching && effectiveRail === 'favorites';

  const renderChoice = (choice: Choice, showSourceTag: boolean) => {
    const chosen = isSelected(choice);
    const state = agentState(choice.agent.runtime);
    const optionLabel = [choice.name, choice.source, single ? '' : choice.agent.label]
      .filter((part, index, all) => part && all.indexOf(part) === index)
      .join(' · ');
    const starred = Boolean(choice.model) && isFavoriteModel(favorites, choice.agent.value, choice.model);
    const shortcut = jumpLabelByKey.get(choice.key) || '';
    const optionId = optionDomId(id, choice.key);
    const starOnHoverOnly = inFavoritesTab;
    return <div
      key={choice.key}
      className={
        'model-row' +
        (choice.key === active ? ' active' : '') +
        (chosen ? ' selected' : '') +
        (starOnHoverOnly ? ' is-fav-tab' : '')
      }
    >
      <div
        id={optionId}
        data-key={choice.key}
        role="option"
        aria-selected={chosen}
        aria-label={optionLabel}
        className="model-option"
        onPointerMove={() => setActive(choice.key)}
        onClick={() => choose(choice)}
      >
        {!single && <BrandIcon name={choice.agent.value} size={16}/>}
        <span className="model-option-main">
          <span
            className="model-option-name"
            onPointerEnter={event => {
              const el = event.currentTarget;
              el.title = el.scrollWidth > el.clientWidth ? choice.displayName : '';
            }}
          >
            {choice.displayName}
          </span>
          {chosen && <Icon name="check" size={14}/>}
          {showSourceTag && choice.source && <small className="model-option-source">{choice.source}</small>}
          {choice.isDefault && !choice.recent && !searching && !inFavoritesTab && (
            <small className="model-option-tag">{t('Default')}</small>
          )}
          {state && <small className="model-option-agent warn">{state}</small>}
        </span>
      </div>
      <div className="model-row-actions">
        {choice.model ? (
          <button
            type="button"
            tabIndex={choice.key === active ? 0 : -1}
            className={'model-star' + (starred ? ' is-favorite' : '') + (starOnHoverOnly ? ' hover-only' : '')}
            aria-pressed={starred}
            aria-label={
              starred
                ? t('Remove {model} from favorites', { model: choice.displayName })
                : t('Add {model} to favorites', { model: choice.displayName })
            }
            title={starred ? t('Remove from favorites') : t('Add to favorites')}
            onClick={event => {
              event.stopPropagation();
              toggleFavorite(choice.agent.value, choice.model);
            }}
            onKeyDown={event => {
              if (event.key !== 'Escape') event.stopPropagation();
            }}
          >
            <Icon name={starred ? 'starFilled' : 'star'} size={13}/>
          </button>
        ) : null}
        {shortcut && <kbd className="model-option-shortcut" aria-hidden="true">{shortcut}</kbd>}
      </div>
    </div>;
  };

  const activeChoice = visible.find(choice => choice.key === active);
  const inspectedRuntime = railOption?.runtime;
  const inspectedName = railOption?.label || '';
  const hasEffort = Boolean(selected?.efforts.length);
  const hasSpeed = Boolean(tiers?.length);
  const speedChoices = hasSpeed ? ['default', ...tiers!] : [];
  const showFooter = Boolean(hasSpeed || description || permissions);

  const triggerTitle = [
    summary,
    disconnected ? t('{agent} is unavailable', { agent: agentName }) : '',
    shortcutHint,
  ].filter(Boolean).join(' · ');

  return <span className="agent-picker">
    <button
      ref={trigger}
      type="button"
      className="agent-picker-trigger"
      data-agent-picker-composer={composerShortcut ? 'true' : undefined}
      aria-label={label || t('Agent settings')}
      aria-description={summary}
      title={triggerTitle}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-controls={id}
      disabled={disabled || noAgent}
      onClick={() => panel.current?.matches(':popover-open') ? panel.current.hidePopover() : show()}
      onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); show(); } }}
    >
      {noAgent ? <span className="agent-picker-selection">{t('No agent')}</span> : <>
        <BrandIcon name={agent} size={15}/>
        {!single && !selected && !model && <span className="agent-picker-agent">{agentName}</span>}
        <span className="agent-picker-selection">
          <ModelLabel model={triggerModelName} effort={currentEffort} speed={accelerated ? speed : undefined}/>
        </span>
        <Icon name="chevronDown" size={13}/>
        {disconnected && <span className="agent-status-mark"><Icon name="alert" size={13}/></span>}
      </>}
    </button>
    <div
      ref={panel}
      id={id}
      popover="auto"
      role="dialog"
      aria-label={label || t('Agent settings')}
      className={
        'agent-picker-panel' +
        (single ? ' is-single-agent' : '') +
        (!showSidebar && !single ? ' is-searching' : '') +
        (permissions ? ' has-permissions' : '')
      }
      onToggle={event => {
        const shown = (event.nativeEvent as ToggleEvent).newState === 'open';
        if (!shown) pendingFocus.current = null;
        setOpen(shown);
        const focused = trigger.current?.ownerDocument.activeElement;
        if (!shown && (!focused || focused === trigger.current?.ownerDocument.body || panel.current?.contains(focused))) {
          trigger.current?.focus();
        }
      }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          const nested = panel.current?.querySelector<HTMLElement>('[popover]:popover-open');
          if (nested) {
            nested.hidePopover();
            nested.previousElementSibling instanceof HTMLElement && nested.previousElementSibling.focus();
            return;
          }
          panel.current?.hidePopover();
          trigger.current?.focus();
        }
      }}
    >
      <div className="agent-picker-columns">
        <div className="agent-picker-content" data-model-picker-content="true">
          {showSidebar && <div className="agent-rail" data-model-picker-sidebar="true">
            <div className="agent-rail-scroll">
              <div ref={railContentRef} className="agent-rail-inner" role="tablist" aria-orientation="vertical" aria-label={t('Agents')}>
                {indicatorPos !== null && (
                  <div
                    className="agent-rail-indicator"
                    data-model-picker-selected-indicator="true"
                    data-axis={indicatorPos.axis}
                    style={indicatorPos.axis === 'y' ? { top: indicatorPos.offset } : { left: indicatorPos.offset }}
                    aria-hidden="true"
                  />
                )}
                <button
                  type="button"
                  role="tab"
                  tabIndex={effectiveRail === 'favorites' ? 0 : -1}
                  className="agent-rail-tab"
                  aria-selected={effectiveRail === 'favorites'}
                  aria-label={t('Favorites')}
                  title={t('Favorites')}
                  data-rail="favorites"
                  onClick={() => selectRail('favorites')}
                  onKeyDown={event => moveRailTab(event, railTabs, 0)}
                >
                  <Icon name="starFilled" size={18}/>
                </button>
                <hr className="agent-rail-divider"/>
                <div className="agent-rail-providers">
                  {agents.map((option, idx) => {
                    const kind = agentStateKind(option.runtime);
                    const statusText = agentState(option.runtime);
                    const selectedTab = effectiveRail === option.value;
                    return <button
                      key={option.value}
                      type="button"
                      role="tab"
                      tabIndex={selectedTab ? 0 : -1}
                      className={'agent-rail-tab' + (kind !== 'ready' ? ' is-unavailable' : '')}
                      aria-selected={selectedTab}
                      aria-label={statusText ? `${option.label} · ${statusText}` : option.label}
                      title={statusText ? `${option.label} · ${statusText}` : option.label}
                      data-rail={option.value}
                      data-state={kind}
                      onClick={() => selectRail(option.value)}
                      onKeyDown={event => moveRailTab(event, railTabs, idx + 1)}
                    >
                      <BrandIcon name={option.value} size={19}/>
                      {option.badge && <span className="agent-rail-badge" aria-hidden="true">{option.badge}</span>}
                      {kind !== 'ready' && <span className={'agent-rail-dot ' + kind} aria-hidden="true"/>}
                    </button>;
                  })}
                </div>
              </div>
            </div>
            {onAddProvider && (
              <div className="agent-rail-add">
                <button
                  type="button"
                  className="agent-rail-tab agent-rail-add-btn"
                  aria-label={t('Add an agent')}
                  title={t('Add an agent')}
                  onClick={() => {
                    panel.current?.hidePopover();
                    onAddProvider();
                  }}
                >
                  <Icon name="plus" size={17}/>
                </button>
              </div>
            )}
          </div>}

          <div className="agent-picker-main">
            <search className="model-search-wrap">
              <label className="model-search">
                <Icon name="search" size={14}/>
                <input
                  ref={search}
                  type="search"
                  value={query}
                  placeholder={t('Search models')}
                  aria-label={t('Search models')}
                  role="combobox"
                  aria-expanded="true"
                  aria-controls={`${id}-list`}
                  aria-autocomplete="list"
                  aria-activedescendant={activeChoice ? optionDomId(id, activeChoice.key) : undefined}
                  onChange={event => {
                    const nextQuery = event.target.value;
                    setQuery(nextQuery);
                    if (nextQuery.trim()) {
                      const ranked = rankModelPickerSearch(allFlatChoices, nextQuery, choice => ({
                        name: choice.name,
                        slug: formatModelSlug(choice.model),
                        ...(choice.shortName ? { shortName: choice.shortName } : {}),
                        ...(choice.source ? { subProvider: choice.source } : {}),
                        driverKind: choice.agent.value,
                        providerDisplayName: choice.agent.label,
                        isFavorite: favoritesSet.has(favoriteKey(choice.agent.value, choice.model)),
                      }));
                      setActive(ranked[0]?.key || '');
                    } else {
                      const items = effectiveRail === 'favorites'
                        ? (favoriteChoices.length ? favoriteChoices : recentItems)
                        : sortProviderModelsWithFavorites(
                            allChoicesByAgent.get(effectiveRail) || [],
                            choice => favoritesSet.has(favoriteKey(choice.agent.value, choice.model)),
                          );
                      setActive(items.find(isSelected)?.key || items[0]?.key || '');
                    }
                  }}
                  onKeyDown={event => {
                    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                    if (
                      showSidebar &&
                      !event.altKey &&
                      !event.ctrlKey &&
                      !event.metaKey &&
                      ((event.key === 'ArrowLeft' && !event.shiftKey && query.length === 0) ||
                        (event.key === 'Tab' && event.shiftKey))
                    ) {
                      const tab =
                        railContentRef.current?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]') ??
                        railContentRef.current?.querySelector<HTMLButtonElement>('[role="tab"]');
                      if (tab) {
                        event.preventDefault();
                        event.stopPropagation();
                        tab.focus();
                        return;
                      }
                    }
                    if (
                      event.key === 'ArrowRight' &&
                      !event.altKey &&
                      !event.ctrlKey &&
                      !event.metaKey &&
                      !event.shiftKey &&
                      event.currentTarget.selectionStart === query.length
                    ) {
                      event.preventDefault();
                      event.stopPropagation();
                      if (activeChoice && activeChoice.agent.value === agent && !isSelected(activeChoice)) {
                        choose(activeChoice, true, true);
                      } else {
                        focusEffort();
                      }
                      return;
                    }
                    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                      event.preventDefault();
                      move(event.key === 'ArrowDown' ? 1 : -1);
                    } else if (event.key === 'Enter') {
                      event.preventDefault();
                      if (activeChoice) choose(activeChoice, true);
                    }
                  }}
                />
              </label>
            </search>

            {!searching && railOption && <>
              <AgentConnectionNotice key={railOption.value} name={inspectedName} runtime={inspectedRuntime} reconnecting={reconnecting} onReconnect={onReconnect}/>
              {open && inspectedRuntime?.connected && inspectedRuntime.authenticated && (railOption.value === 'antigravity' || inspectedRuntime.usage) && (
                <PickerUsage key={railOption.value} agent={railOption.value} name={inspectedName} runtime={inspectedRuntime} refresh={railOption.value === 'antigravity' ? refreshUsage : undefined}/>
              )}
            </>}

            <div ref={list} id={`${id}-list`} role="listbox" aria-label={t('Models')} className="model-list">
              {searching ? <>
                {searchResults.length > 0
                  ? <div role="group" aria-label={t('Models')} className="model-group">
                      {searchResults.map(item => renderChoice(item, true))}
                    </div>
                  : <p className="model-empty">{t('No models match “{query}”', { query: query.trim() })}</p>}
              </> : effectiveRail === 'favorites' ? <>
                {favoriteChoices.length > 0 ? <div role="group" aria-label={t('Favorites')} className="model-group">
                  {favoriteChoices.map(item => renderChoice(item, true))}
                </div> : <>
                  <div className="model-favorites-empty">
                    <p>{t('No favorite models yet')}</p>
                    <small>{t('Star models from any agent for quick access with shortcuts.')}</small>
                  </div>
                  {recentItems.length > 0 && <div role="group" aria-label={t('Recent')} className="model-group">
                    <div className="model-group-head" aria-hidden="true">{t('Recent')}</div>
                    {recentItems.map(item => renderChoice(item, true))}
                  </div>}
                </>}
              </> : railOption ? <div role="group" aria-label={railOption.label} className="model-group">
                {railStarredChoices.length > 0 && (
                  <Fragment>{railStarredChoices.map(item => renderChoice(item, true))}</Fragment>
                )}
                {bySource(railUnstarredChoices).map((part, idx) => part.source
                  ? <div key={`${part.source}:${idx}`} role="group" aria-label={single ? part.source : `${railOption.label}, ${part.source}`} className="model-subgroup">
                      <div className="model-subgroup-head" aria-hidden="true">{part.source}</div>
                      {part.items.map(item => renderChoice(item, false))}
                    </div>
                  : <Fragment key={`:${idx}`}>{part.items.map(item => renderChoice(item, false))}</Fragment>)}
              </div> : null}
            </div>
          </div>
        </div>

        <aside
          ref={effortColRef}
          className="agent-picker-options"
          data-model-picker-effort="true"
          aria-label={t('Thinking level')}
          onKeyDownCapture={moveEffortRows}
        >
          <header className="agent-options-head">
            <span>{t('Thinking level')}</span>
            <small className="agent-options-model" title={fullModelName}>{triggerModelName}</small>
          </header>

          <div className="agent-options-body">
            {hasEffort ? <div className="agent-option-section">
              <div className="agent-option-list" role="radiogroup" aria-label={t('Reasoning effort')}>
                {selected!.efforts.map((item, idx) => {
                  const hasChecked = Boolean(currentEffort && selected!.efforts.includes(currentEffort));
                  const checked = currentEffort === item;
                  const isDefault = selected!.defaultEffort === item;
                  const levelLabel = effortName(item);
                  return <button
                    key={item}
                    type="button"
                    role="radio"
                    aria-checked={checked}
                    tabIndex={checked || (!hasChecked && idx === 0) ? 0 : -1}
                    className="agent-option-item"
                    data-effort={item}
                    data-effort-row=""
                    data-effort-level={levelLabel}
                    disabled={disabled}
                    onClick={() => onChange({ effort: item })}
                  >
                    <span className="agent-option-label">{levelLabel}</span>
                    {checked ? (
                      <>
                        {isDefault && <span className="sr-only">{t('Default')}</span>}
                        <span className="agent-option-check" aria-hidden="true"><Icon name="check" size={14}/></span>
                      </>
                    ) : isDefault ? (
                      <small className="agent-option-default">{t('Default')}</small>
                    ) : null}
                  </button>;
                })}
              </div>
              <button type="button" className="agent-option-reset" disabled={disabled || !effort} onClick={() => onChange({ effort: '' })}>{t('Model default')}</button>
            </div> : <p className="agent-options-empty">{t('Uses model default settings')}</p>}
          </div>
        </aside>
      </div>

      {showFooter && <footer className="agent-picker-footer">
        <div className="agent-picker-footer-left">
          {hasSpeed && <div className="agent-speed-segmented" role="radiogroup" aria-label={t('Speed')}>
            {speedChoices.map((tier, idx) => {
              const checked = speed === tier;
              return <button
                key={tier}
                type="button"
                role="radio"
                aria-checked={checked}
                data-checked={checked || undefined}
                tabIndex={checked ? 0 : -1}
                className="agent-speed-segment"
                data-speed={tier}
                disabled={disabled}
                title={tier === 'default' ? undefined : t('Faster, higher usage')}
                onClick={() => onChange({ serviceTier: tier })}
                onKeyDown={event => moveSpeedRadio(event, speedChoices, idx, next => onChange({ serviceTier: next }))}
              >
                {tier !== 'default' && <SpeedBolts tier={tier} size={12}/>}
                <span>{speedName(tier)}</span>
              </button>;
            })}
          </div>}
          {description && <span className="agent-picker-status">{description}</span>}
        </div>
        {permissions}
      </footer>}
    </div>
  </span>;
}
