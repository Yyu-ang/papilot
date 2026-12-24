import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { openPopout, type Popout } from './popout-window.ts';
import { browserStorage } from './storage.ts';
import { desktopWindow } from './desktop-chrome.tsx';

// On macOS the app gives a floating group's window no title bar: its tabs
// hold the traffic lights and move the window (desktop/popout-windows.ts).
const trafficLightsInStrip = desktopWindow && window.papilotDesktop?.platform === 'darwin';
import { ActionMenu, type MenuAction } from './action-menu.tsx';
import { Icon } from './icons.tsx';
import { t } from './i18n.ts';
import { isNode, viewOf } from './owner-window.ts';
import {
  closeTab, detachTab, dockGroup, DOCKS, dropZone, frontTab, EDGES, fitFloat, groupOf, groupZone, isPreview, keepTab, MAIN_HEIGHT, MAIN_WIDTH, mergeGroup, migrateLayout, MIN_HEIGHT, MIN_WIDTH,
  moveTab, NEW_TASK, normalize, openTab, parseLayout, resizeFloat, retainTabs, select, stripPreviews, tabIndex, type Dock, type Edge, type Group, type Layout, type Rect,
} from './panel-layout.ts';

// The side panels' tab groups around the PDF or a task's review
// (panel-layout.ts has the model). A tab's content belongs to whoever renders
// it (the New task composer, an editor, a chat) and is portaled into a pane of
// its own, which moves between groups without remounting, so a draft, an
// undo history or a scroll position stay as they were. A group moves into a
// window of its own like the panels did; there its tabs mount anew in that
// window's document, as the source editor is built to.
// Narrow windows and phones keep one panel holding every tab, placed by the
// page as before.

export interface PanelTab {
  id: string;
  label: string;
  /** The tab's tooltip, such as a file's path. */
  title?: string;
  icon: string | ReactNode;
  /** Beside the label, such as a count or a task's attention dot. */
  badge?: ReactNode;
  /** Unsaved: the close button shows a dot until hovered. */
  dirty?: boolean;
  onClose?: () => void;
  closeLabel?: string;
  /** Shown as an icon ahead of the other tabs, which scroll past it. */
  pinned?: boolean;
  /** Stays mounted while another tab is in front, as an editor does. */
  keep?: boolean;
  /** Opens just this tab's content in a window of its own. */
  popOut?: () => void;
  /** Data attributes for the tab, which other parts of the page find it by. */
  attributes?: Record<`data-${string}`, string>;
  content: ReactNode;
}

const KEY = 'papilot:panels';
// The panel's place and sizes before it held tab groups (#372).
const OLD_KEYS = ['papilot:dock:manuscript', 'papilot:manuscript-width', 'papilot:manuscript-panel', 'papilot:dock:task', 'papilot:chat-width'];
const STEP = 24;
const savedLayout = () => parseLayout(browserStorage.getItem(KEY))
  ?? migrateLayout(browserStorage.getItem('papilot:dock:manuscript'), browserStorage.getItem('papilot:manuscript-width'), browserStorage.getItem('papilot:manuscript-panel') === 'hidden');

/** The panels' layout, remembered in this browser, and what the page asks
 *  of it: bringing a tab forward, hiding the panels, a group filling the
 *  window, groups in windows of their own. */
export function usePanelLayout() {
  const [layout, setLayout] = useState<Layout>(savedLayout);
  useEffect(() => {
    browserStorage.setItem(KEY, JSON.stringify(stripPreviews(layout)));
    for (const key of OLD_KEYS) browserStorage.removeItem(key);
  }, [layout]);
  // The group filling the window, such as a chat read on its own. A group
  // that goes, as when it merges into another, fills nothing, and a later
  // group given its id does not fill the window.
  const [filledId, setFilled] = useState<string | null>(null);
  const filled = filledId && layout.groups.some(group => group.id === filledId) ? filledId : null;
  useEffect(() => { if (filledId && !filled) setFilled(null); }, [filledId, filled]);
  const [popouts, setPopouts] = useState<Record<string, Popout>>({});
  // The tab the author last brought forward, which a narrow window shows.
  const [active, setActive] = useState(NEW_TASK);
  // Every change applies to the latest layout, at once, so what reveal or a
  // drop reads next is what the change left, even within one event.
  const latest = useRef(layout);
  const update = (change: (layout: Layout) => Layout) => { const next = change(latest.current); if (next === latest.current) return; latest.current = next; setLayout(next); };
  return {
    layout, update, filled, setFilled, popouts, setPopouts, active, setActive,
    /** Synchronous view of the latest layout, including changes queued in the current event or effect. */
    currentLayout: () => latest.current,
    /** Brings a tab forward wherever it is, showing the panels; a tab in a
     *  window brings that window forward. */
    reveal(tab: string, { fill = false, show = true, preview = false, visible }: { fill?: boolean; show?: boolean; preview?: boolean; visible?: (tab: string) => boolean } = {}) {
      setActive(tab);
      // Only in front of its group, as when a task opens, it leaves hidden
      // panels hidden.
      update(current => ({ ...openTab(current, tab, { preview, visible }), ...show ? { hidden: false } : {} }));
      if (!show) return;
      // The tab's group, which may be in a window.
      const group = groupOf(latest.current, tab), away = group && popouts[group.id];
      if (away) { away.window.focus(); return; }
      if (fill) setFilled(group?.id ?? null);
      else if (filled && group?.id !== filled) setFilled(null);
    },
    /** Promotes a preview tab so later previews open beside it instead of replacing it. */
    keep(tab: string) { update(current => keepTab(current, tab)); },
    /** Adds a tab beside the others without bringing it forward. */
    place(tab: string) { update(current => openTab(current, tab, false)); },
    close(tab: string) { update(current => closeTab(current, tab)); },
    retain(keep: (tab: string) => boolean) { update(current => retainTabs(current, keep)); },
    hidden: Boolean(layout.hidden),
    setHidden(hidden: boolean) { if (hidden) setFilled(null); update(current => ({ ...current, hidden })); },
    /** Whether a tab is the one its group shows, given which tabs are open. */
    shows: (tab: string, open: (tab: string) => boolean = () => true) => { const group = groupOf(layout, tab); return Boolean(group && frontTab(group, open) === tab); },
    /** Brings every panel window forward, as the toolbar's button does. */
    showWindows: () => { for (const popout of Object.values(popouts)) popout.window.focus(); },
    /** The page's document and each panel window's, where a tab may be. */
    documents: () => [document, ...Object.values(popouts).map(popout => popout.window.document)],
  };
}
export type Panels = ReturnType<typeof usePanelLayout>;

type Target = { kind: 'tabs'; group: string; index: number; rect: Rect } | { kind: 'join' | 'split'; group: string; rect: Rect; away?: boolean }
  | { kind: 'dock'; dock: Dock; rect: Rect } | { kind: 'float'; rect: Rect } | { kind: 'window'; rect: Rect };
type Subject = { tab: string; group: string } | { group: string; tab?: undefined };

interface TabMenuAction extends MenuAction {
  /** Whether closing the menu before running `select` should restore focus to the opener tab. */
  restoreFocus?: boolean;
}

interface TabMenuState {
  x: number;
  y: number;
  label: string;
  actions: TabMenuAction[];
  opener: HTMLElement | null;
}

// Native manual-popover context menu for tabs, portaled into the opener's
// window (including pop-outs), clamped to its viewport, dismissed on outside
// pointerdown / Escape / ancestor scroll so macOS right-click pointerup never
// dismisses a newly opened menu.
function TabContextMenu({ state, onClose }: { state: TabMenuState | null; onClose: () => void }) {
  const menu = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const targetDoc = state?.opener?.ownerDocument ?? document;
  const close = (restore = true) => {
    const panel = menu.current;
    if (panel?.isConnected && panel.matches(':popover-open')) try { panel.hidePopover(); } catch { /* closing */ }
    if (restore && openerRef.current?.isConnected && !openerRef.current.ownerDocument.defaultView?.closed) openerRef.current.focus({ preventScroll: true });
    onCloseRef.current();
  };
  useLayoutEffect(() => {
    const panel = menu.current;
    if (!state || !panel) return;
    const doc = panel.ownerDocument, view = viewOf(panel);
    if (doc.defaultView?.closed) { onCloseRef.current(); return; }
    openerRef.current = state.opener ?? (doc.activeElement as HTMLElement | null);
    for (const open of doc.querySelectorAll<HTMLElement>(':popover-open')) {
      if (open !== panel) try { open.hidePopover(); } catch { /* already closed */ }
    }
    if (!panel.matches(':popover-open')) panel.showPopover();
    // Reset coordinates before measuring so a previous right-edge position does
    // not shrink-wrap a wider menu when switching directly between tabs.
    panel.style.left = '0px';
    panel.style.top = '0px';
    const left = Math.max(8, Math.min(state.x, view.innerWidth - panel.offsetWidth - 8));
    const top = Math.max(8, Math.min(state.y, view.innerHeight - panel.offsetHeight - 8));
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
    panel.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true });
  }, [state]);
  useEffect(() => {
    const panel = menu.current;
    if (!state || !panel) return;
    const doc = panel.ownerDocument, view = viewOf(panel);
    if (doc.defaultView?.closed) { onCloseRef.current(); return; }
    const dismiss = () => close(false);
    const onPointerDown = (event: PointerEvent) => {
      if (isNode(event.target) && panel.contains(event.target)) return;
      // Right-clicking another tab opens its menu on contextmenu; keep this
      // popover alive until that handler updates or clears state.
      if (event.button === 2 && (event.target as Element | null)?.closest?.('[role="tab"]')) return;
      close(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); }
    };
    const onScroll = (event: Event) => {
      if (isNode(event.target) && event.target.contains(openerRef.current) && !panel.contains(event.target)) dismiss();
    };
    doc.addEventListener('pointerdown', onPointerDown, true);
    doc.addEventListener('keydown', onKeyDown, true);
    view.addEventListener('resize', dismiss);
    view.addEventListener('blur', dismiss);
    view.addEventListener('pagehide', dismiss);
    const mobileSheet = view === window && view.matchMedia('(max-width: 680px)').matches;
    if (!mobileSheet) doc.addEventListener('scroll', onScroll, true);
    return () => {
      doc.removeEventListener('pointerdown', onPointerDown, true);
      doc.removeEventListener('keydown', onKeyDown, true);
      view.removeEventListener('resize', dismiss);
      view.removeEventListener('blur', dismiss);
      view.removeEventListener('pagehide', dismiss);
      doc.removeEventListener('scroll', onScroll, true);
    };
  }, [state]);
  if (!state || !targetDoc.body || targetDoc.defaultView?.closed) return null;
  const choices = () => Array.from(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') || []);
  return createPortal(<div ref={menu} popover="manual" role="menu" aria-label={state.label} className="action-menu"
    onKeyDown={event => {
      if (event.key === 'Tab') { close(true); return; }
      event.stopPropagation();
      if (event.key === 'Escape') { event.preventDefault(); close(true); }
      else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        event.preventDefault();
        const items = choices(), current = items.indexOf(menu.current!.ownerDocument.activeElement as HTMLElement);
        const index = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        items[index]?.focus();
      }
    }}>
    {state.actions.map((action, index) => {
      const icon = typeof action.icon === 'string' ? <Icon name={action.icon} size={15}/> : action.icon;
      const item = <button key={action.id || action.label} type="button" role="menuitem" disabled={action.disabled} onClick={() => { close(action.restoreFocus !== false); action.select?.(); }}>
        {icon}<span className="menu-label">{action.label}</span>
      </button>;
      return index > 0 && action.divider ? [<div key={action.label + '-divider'} role="separator" className="menu-separator"/>, item] : item;
    })}
  </div>, targetDoc.body);
}

const boxOf = (element: Element): Rect => { const r = element.getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height }; };
const inside = (point: { x: number; y: number }, rect: Rect) => point.x >= rect.x && point.x <= rect.x + rect.width && point.y >= rect.y && point.y <= rect.y + rect.height;
const clamp = (value: number, min: number, max: number) => Math.round(Math.max(min, Math.min(value, Math.max(min, max))));
const tabDomId = (base: string, tab: string) => `${base}-${tab.replace(/[^\w-]/g, '_')}`;

export function PanelGroups({ panels, tabs, enabled, middle, lead, title, label, show, className, onResize }: {
  panels: Panels;
  /** The tabs there are now, in no particular order; the layout orders them. */
  tabs: PanelTab[];
  /** Off where the page keeps one panel: narrow windows and phones. */
  enabled: boolean;
  /** The PDF or the review, which the panels dock around. */
  middle: ReactNode;
  /** The page's leading controls, such as Show task list, which a group
   *  filling the window carries since it covers the page's own. */
  lead?: ReactNode;
  /** Names a panel's own window. */
  title: string;
  label: string;
  /** In one panel, the tab a phone shows (its own view switch picks it). */
  show?: string;
  className?: string;
  /** The panels moved, hid or changed size around the page. */
  onResize?: () => void;
}) {
  const { layout, update, filled, setFilled, popouts, setPopouts } = panels;
  const uid = useId().replace(/:/g, '');
  const byId = new Map(tabs.map(tab => [tab.id, tab]));
  // Each group as shown: only the tabs there are now. A group with none
  // (a paper's chats while another paper is open) waits, unseen.
  // A tab in front that has gone leaves its nearest neighbour in front
  // (frontTab), as the page reckons too.
  const shown = layout.groups.map(group => {
    const here = group.tabs.filter(tab => byId.has(tab)), own = [...here.filter(tab => byId.get(tab)!.pinned), ...here.filter(tab => !byId.get(tab)!.pinned)];
    return { group, own, selected: frontTab(group, tab => byId.has(tab)) ?? own[0] };
  }).filter(entry => entry.own.length);
  // A tab that turns up outside every group joins one.
  const missing = tabs.filter(tab => !groupOf(layout, tab.id)).map(tab => tab.id).join(',');
  useEffect(() => { if (missing) for (const tab of missing.split(',')) panels.place(tab); }, [missing]);

  const area = useRef<HTMLDivElement>(null), middleBox = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0, left: 0, top: 0 });
  const [view, setView] = useState(() => ({ width: window.innerWidth, height: window.innerHeight }));
  useEffect(() => {
    const resize = () => setView({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  useLayoutEffect(() => {
    const element = area.current;
    if (!element) return;
    const measure = () => { const box = element.getBoundingClientRect(); setSize({ width: Math.round(box.width), height: Math.round(box.height), left: Math.round(box.left), top: Math.round(box.top) }); };
    const observer = new ResizeObserver(measure);
    observer.observe(element); measure();
    return () => observer.disconnect();
  }, [enabled]);
  // Says where a panel went, for screen readers.
  const [announcement, setAnnouncement] = useState('');
  const [tabMenu, setTabMenu] = useState<TabMenuState | null>(null);
  useEffect(() => { if (!announcement) return; const timer = setTimeout(() => setAnnouncement(''), 1000); return () => clearTimeout(timer); }, [announcement]);
  const where: Record<Dock | 'window' | 'fill', string> = { right: t('Docked on the right'), left: t('Docked on the left'), bottom: t('Docked at the bottom'), float: t('Floating over the page'), window: t('In a separate window'), fill: t('Filling the window') };

  // Windows: a group in a window of its own, closed when its group goes or
  // shows nothing, and in narrow windows, which have no control to bring it
  // forward.
  const [blocked, setBlocked] = useState(false);
  useEffect(() => { if (!blocked) return; const timer = setTimeout(() => setBlocked(false), 6000); return () => clearTimeout(timer); }, [blocked]);
  const windows = !window.matchMedia('(hover: none)').matches;
  const groupTitle = (entry: typeof shown[number] | undefined) => `${entry && byId.get(entry.selected)?.label || label} — ${title}`;
  const openWindow = (groupId: string, dropped?: { left: number; top: number; width: number; height: number }) => {
    const element = area.current?.querySelector(`[data-group="${groupId}"]`), box = element?.getBoundingClientRect();
    const opened = openPopout('dock-' + groupId, groupTitle(shown.find(entry => entry.group.id === groupId)), () => {
      setTabMenu(current => current?.opener?.ownerDocument === opened?.window.document ? null : current);
      setPopouts(current => { const { [groupId]: _, ...rest } = current; return rest; });
      const dock = layoutRef.current.groups.find(group => group.id === groupId)?.dock;
      if (dock) setAnnouncement(where[dock]);
    }, dropped ?? (box && { width: Math.max(box.width, 360), height: Math.max(box.height, 420) }));
    setBlocked(!opened);
    if (!opened) return;
    if (filled === groupId) setFilled(null);
    setPopouts(current => ({ ...current, [groupId]: opened }));
    setAnnouncement(where.window);
  };
  const closeWindow = (groupId: string) => {
    const popout = popouts[groupId];
    if (!popout) return;
    setTabMenu(current => current?.opener?.ownerDocument === popout.window.document ? null : current);
    popout.dispose();
    setPopouts(current => { const { [groupId]: _, ...rest } = current; return rest; });
  };
  const layoutRef = useRef(layout); layoutRef.current = layout;
  const shownIds = shown.map(entry => entry.group.id).join(',');
  useEffect(() => {
    for (const id of Object.keys(popouts)) if (!enabled || !shownIds.split(',').includes(id)) closeWindow(id);
  }, [enabled, shownIds, popouts]);
  // In the desktop app a group floats only in a window: one left floating in
  // the page, as when its window closes or one is saved from a browser, docks
  // on the right instead.
  // One filling the window, as chosen from its window's menu, docks once it
  // no longer does.
  const strayFloats = desktopWindow && windows && enabled ? layout.groups.filter(group => group.dock === 'float' && !popouts[group.id] && group.id !== filled).map(group => group.id).join(',') : '';
  useEffect(() => {
    if (strayFloats) update(current => strayFloats.split(',').reduce((next, id) => dockGroup(next, id, 'right', undefined, Object.keys(popouts)), current));
  }, [strayFloats]);
  const live = useRef(popouts); live.current = popouts;
  // Leaving the paper's pages, as for the library, closes the windows, and
  // their groups dock again.
  useEffect(() => () => { for (const popout of Object.values(live.current)) popout.dispose(); setPopouts({}); }, []);
  useEffect(() => { for (const entry of shown) popouts[entry.group.id]?.setTitle(groupTitle(entry)); });

  // Sizes: each side's width and the bottom's height, fitted to the area.
  const docked = (dock: Dock) => shown.filter(entry => entry.group.dock === dock && !popouts[entry.group.id]);
  const left = docked('left'), right = docked('right'), bottom = docked('bottom'), floating = docked('float');
  // A phone picks the page or its panel in its own view switch, and has no
  // control to show panels hidden in a wider window.
  const hidden = Boolean(layout.hidden) && show === undefined;
  const fallback = clamp(size.width * 0.3, 320, 420);
  const width = (side: 'left' | 'right') => {
    const other = side === 'left' ? right : left, otherWidth = other.length ? MIN_WIDTH : 0;
    return clamp(layout.sizes[side] || fallback, MIN_WIDTH, size.width - MAIN_WIDTH - otherWidth);
  };
  const leftWidth = left.length && !hidden ? width('left') : 0, rightWidth = right.length && !hidden ? width('right') : 0;
  // In one panel, below the page, it takes the bottom's height too.
  const bottomDefault = enabled ? Math.min(size.height * 0.4, 300) : size.height * 0.45;
  const bottomHeight = (enabled ? bottom.length : tabs.length) && !hidden ? clamp(layout.sizes.bottom || bottomDefault, MIN_HEIGHT, size.height - MAIN_HEIGHT) : 0;
  // The same sizes in CSS, fitted to the area as it is now, so a window that
  // narrows needs no measurement first; the page keeps at least its minimum.
  const tracks = {
    ...leftWidth ? { '--left-width': `clamp(${MIN_WIDTH}px, ${layout.sizes.left || fallback}px, calc(100% - ${MAIN_WIDTH + (rightWidth ? MIN_WIDTH : 0)}px))` } : {},
    ...rightWidth ? { '--right-width': `clamp(${MIN_WIDTH}px, ${layout.sizes.right || fallback}px, calc(100% - ${MAIN_WIDTH}px${leftWidth ? ' - var(--left-width)' : ''}))` } : {},
    ...bottomHeight ? { '--bottom-height': `clamp(${MIN_HEIGHT}px, ${layout.sizes.bottom || bottomDefault}px, calc(100% - ${MAIN_HEIGHT}px))` } : {},
  } as CSSProperties;

  // The page refits once the panels around it move, hide or change size; a
  // window resizing leaves a zoom the author chose (the PDF refits its own
  // fit presets).
  // Moving to and from one panel, as a window narrows, keeps a chosen zoom too.
  const arrangement = JSON.stringify([leftWidth > 0, rightWidth > 0, bottomHeight > 0, layout.sizes, hidden, Boolean(filled)]);
  const resized = useRef(onResize); resized.current = onResize;
  const arranged = useRef(arrangement);
  useEffect(() => { if (enabled && arranged.current !== arrangement) { arranged.current = arrangement; resized.current?.(); } }, [arrangement, enabled]);

  // Tabs: one pane each, mounted while in front or kept, moved between groups.
  const hosts = useRef(new Map<string, HTMLElement>()), bodies = useRef(new Map<string, HTMLElement>()), stale = useRef(new Set<HTMLElement>());
  // A pane is never out of its document, where an editor in it would have
  // no selection: it waits in the body, hidden, until its group takes it.
  const hostFor = (tab: string, doc: Document) => {
    let host = hosts.current.get(tab);
    if (!host || host.ownerDocument !== doc) {
      // The pane it had in another window's document goes once this renders.
      if (host) stale.current.add(host);
      host = doc.createElement('div');
      host.className = 'panel-pane';
      host.hidden = true;
      doc.body.append(host);
      hosts.current.set(tab, host);
    }
    return host;
  };
  const docOf = (groupId: string) => popouts[groupId]?.window.document ?? document;
  const groupFor = new Map<string, string>(), front = new Set<string>();
  for (const entry of shown) { for (const tab of entry.own) groupFor.set(tab, entry.group.id); front.add(entry.selected); }
  // One panel shows the tab the page or the author picked.
  const single = enabled ? null : (show && byId.has(show) ? show : byId.has(panels.active) ? panels.active : shown[0]?.selected);
  const closeFocus = useRef<{ doc: Document; group: string } | null>(null);
  const focusTab = useRef<{ doc: Document; tab: string } | null>(null);
  const activeGroups = useRef(new WeakMap<Document, string>());
  const focusedPane = useRef(new WeakMap<Document, { host: HTMLElement; element: HTMLElement }>());
  useEffect(() => {
    const targetTab = focusTab.current;
    if (targetTab) {
      focusTab.current = null;
      if (!targetTab.doc.defaultView?.closed) {
        const button = targetTab.doc.getElementById(tabDomId(uid + '-tab', targetTab.tab));
        const groupId = button?.closest<HTMLElement>('.panel-group')?.dataset.group;
        if (groupId) activeGroups.current.set(targetTab.doc, groupId);
        panels.setActive(targetTab.tab);
        button?.focus({ preventScroll: true });
      }
    }
    const pending = closeFocus.current;
    if (!pending) return;
    closeFocus.current = null;
    if (pending.doc.defaultView?.closed) return;
    const groups = [...pending.doc.querySelectorAll<HTMLElement>('.panel-group')].filter(group => group.checkVisibility() && !group.closest('[inert]'));
    const group = groups.find(group => group.dataset.group === pending.group) ?? groups[0];
    const tab = group?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    const id = tab?.closest('.panel-tab')?.getAttribute('data-tab');
    if (group?.dataset.group) activeGroups.current.set(pending.doc, group.dataset.group);
    if (id) panels.setActive(id);
    tab?.focus();
  });
  // The native menu delivers this to the focused window, including a group
  // in a pop-out. Reuse the tab's close action so source drafts are kept.
  useEffect(() => {
    const windows = [window, ...Object.values(popouts).map(popout => popout.window)];
    const activate = (event: Event) => {
      const target = event.target as Element | null;
      const group = target?.closest?.('.panel-group');
      if (!group) return;
      activeGroups.current.set(group.ownerDocument, group.getAttribute('data-group')!);
      // Choosing a tab brings it forward already. Pressing one to close it,
      // with its cross or the middle button, must not, or a narrow window
      // would show another tab once it closes.
      if (target?.closest('.panel-tab')) return;
      const tab = group.getAttribute('data-group') === 'single' ? single : shown.find(entry => entry.group.id === group.getAttribute('data-group'))?.selected;
      if (tab) panels.setActive(tab);
    };
    const close = (event: Event) => {
      const host = event.currentTarget as Window, doc = host.document;
      if (doc.querySelector('dialog:modal')) { event.preventDefault(); return; }
      const visible = shown.filter(entry => docOf(entry.group.id) === doc && bodies.current.get(enabled ? entry.group.id : 'single')?.checkVisibility());
      if (!visible.length) return;
      const focused = doc.activeElement?.closest('.panel-group')?.getAttribute('data-group');
      const entry = visible.find(entry => entry.group.id === focused)
        ?? visible.find(entry => entry.group.id === activeGroups.current.get(doc))
        ?? visible.find(entry => entry.selected === panels.active) ?? visible[0];
      const tab = byId.get(single ?? entry?.selected ?? '');
      if (!tab?.onClose) {
        // New task is permanent. Do not close a window containing other
        // tabs just because its pinned composer is selected.
        if (visible.some(entry => entry.own.some(id => byId.get(id)?.onClose))) event.preventDefault();
        return;
      }
      event.preventDefault();
      closeFocus.current = { doc, group: enabled ? entry!.group.id : 'single' };
      tab.onClose();
    };
    for (const host of windows) {
      host.addEventListener('papilot:close-tab', close);
      host.document.addEventListener('focusin', activate);
      host.document.addEventListener('pointerdown', activate);
    }
    return () => { for (const host of windows) {
      host.removeEventListener('papilot:close-tab', close);
      host.document.removeEventListener('focusin', activate);
      host.document.removeEventListener('pointerdown', activate);
    } };
  });
  const mounted = tabs.filter(tab => tab.keep || (enabled ? front.has(tab.id) : tab.id === single));
  useLayoutEffect(() => {
    for (const host of stale.current) host.remove();
    stale.current.clear();
    for (const tab of mounted) {
      const groupId = enabled ? groupFor.get(tab.id) : 'single', body = groupId ? bodies.current.get(groupId) : undefined, host = hosts.current.get(tab.id);
      if (!host) continue;
      host.id = tabDomId(uid + '-pane', tab.id);
      host.setAttribute('role', 'tabpanel');
      host.dataset.pane = tab.id;
      host.setAttribute('aria-labelledby', tabDomId(uid + '-tab', tab.id));
      const doc = host.ownerDocument, docView = doc.defaultView;
      const place = body?.isConnected ? body : doc.body;
      const moving = host.parentNode !== place;
      const tracked = focusedPane.current.get(doc);
      const activeInside = docView && doc.activeElement instanceof docView.HTMLElement && host.contains(doc.activeElement) ? doc.activeElement : null;
      const restore = moving ? (activeInside ?? (tracked?.host === host && host.contains(tracked.element) ? tracked.element : null)) : null;
      // moveBefore keeps focus and state inside the pane, where supported.
      // When React detaches a group container across the single-panel breakpoint
      // (or on browsers without moveBefore), restore focus synchronously after moving.
      if (moving) {
        if ('moveBefore' in place && host.isConnected && doc === place.ownerDocument) {
          try { (place as HTMLElement & { moveBefore: (node: Node, child: Node | null) => void }).moveBefore(host, null); } catch { place.append(host); }
        } else place.append(host);
      }
      host.hidden = place !== body || (enabled ? !front.has(tab.id) : tab.id !== single);
      if (restore && !host.hidden && !host.closest('[inert]') && (typeof restore.checkVisibility !== 'function' || restore.checkVisibility())) {
        if (!doc.querySelector('dialog:modal') && (!doc.activeElement || doc.activeElement === doc.body)) {
          restore.focus({ preventScroll: true });
        }
      }
    }
    const shownNow = new Set(mounted.map(tab => tab.id));
    for (const [id, host] of hosts.current) {
      // A tab behind another, unmounted, leaves its pane empty and hidden.
      if (byId.has(id)) { if (!shownNow.has(id)) host.hidden = true; if (!host.isConnected) { host.hidden = true; host.ownerDocument.body.append(host); } continue; }
      if (focusedPane.current.get(host.ownerDocument)?.host === host) focusedPane.current.delete(host.ownerDocument);
      host.remove(); hosts.current.delete(id);
    }
  });
  // Track the focused element inside each document's panes from layout commit so
  // child autofocus effects and later interactions survive synchronous reparenting.
  useLayoutEffect(() => {
    const docs = [document, ...Object.values(popouts).map(popout => popout.window.document)];
    const record = (doc: Document, target: EventTarget | null) => {
      const docView = doc.defaultView;
      const element = docView && target instanceof docView.HTMLElement ? target : null;
      const pane = element?.closest<HTMLElement>('.panel-pane');
      if (pane && element && [...hosts.current.values()].includes(pane)) focusedPane.current.set(doc, { host: pane, element });
      else focusedPane.current.delete(doc);
    };
    const onFocusIn = (event: FocusEvent) => { record(event.currentTarget as Document, event.target); };
    const onFocusOut = (event: FocusEvent) => {
      const doc = event.currentTarget as Document;
      const current = focusedPane.current.get(doc);
      if (!current || event.target !== current.element) return;
      const docView = doc.defaultView;
      const related = docView && event.relatedTarget instanceof docView.Node ? event.relatedTarget : null;
      if (related && current.host.contains(related)) return;
      if (related) { focusedPane.current.delete(doc); return; }
      // Chromium fires focusout with relatedTarget === null while React detaches an
      // ancestor container, right before useLayoutEffect re-attaches the pane host.
      // Defer clearing to a microtask so synchronous reparenting can restore focus.
      queueMicrotask(() => {
        if (focusedPane.current.get(doc) === current && doc.activeElement !== current.element) {
          focusedPane.current.delete(doc);
        }
      });
    };
    for (const doc of docs) {
      record(doc, doc.activeElement);
      doc.addEventListener('focusin', onFocusIn);
      doc.addEventListener('focusout', onFocusOut);
    }
    return () => {
      for (const doc of docs) {
        doc.removeEventListener('focusin', onFocusIn);
        doc.removeEventListener('focusout', onFocusOut);
      }
    };
  }, [popouts]);
  useEffect(() => () => { for (const host of hosts.current.values()) host.remove(); }, []);
  // A tab coming forward in a strip that scrolls comes into view.
  const fronts = shown.map(entry => entry.group.id + ':' + entry.selected).join(',');
  useEffect(() => {
    for (const entry of shown) {
      const tab = docOf(entry.group.id).getElementById(tabDomId(uid + '-tab', entry.selected));
      (tab?.closest('.panel-tab') ?? tab)?.scrollIntoView({ block: 'nearest', inline: 'nearest', container: 'nearest' } as ScrollIntoViewOptions);
    }
  }, [fronts]);
  const portals = mounted.map(tab => createPortal(tab.content, hostFor(tab.id, enabled ? docOf(groupFor.get(tab.id) || '') : document), tab.id));

  // Dragging a tab, or a whole group by its position button or its strip's
  // empty space: a press that travels a few pixels picks it up; Escape puts
  // it back. A press that never travels still clicks what it pressed.
  const [drag, setDrag] = useState<{ subject: Subject; target: Target | null } | null>(null);
  const dragged = useRef<{ subject: Subject; target: Target | null } | null>(null);
  const moving = useRef<{ subject: Subject; pointer: number; element: Element; x: number; y: number; dx: number; dy: number; width: number; height: number; started: boolean } | null>(null);
  const moved = useRef(false), listening = useRef<AbortController | null>(null);
  useEffect(() => () => { listening.current?.abort(); document.body.classList.remove('resizing', 'resizing-rows', 'moving-panel'); }, []);
  const cancelMove = () => {
    const move = moving.current;
    if (move?.element.hasPointerCapture(move.pointer)) move.element.releasePointerCapture(move.pointer);
    moving.current = null; dragged.current = null; listening.current?.abort(); listening.current = null; setDrag(null);
    document.body.classList.remove('resizing', 'moving-panel');
    // The click that ends a drag comes next, if at all.
    setTimeout(() => { moved.current = false; });
  };
  useEffect(() => {
    if (!drag) return;
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancelMove(); } };
    window.addEventListener('keydown', escape, true);
    return () => window.removeEventListener('keydown', escape, true);
  }, [Boolean(drag)]);
  const sideRect = (dock: Dock): Rect => {
    const w = clamp(layout.sizes[dock === 'left' ? 'left' : 'right'] || fallback, MIN_WIDTH, size.width - MAIN_WIDTH), h = clamp(layout.sizes.bottom || Math.min(size.height * 0.4, 300), MIN_HEIGHT, size.height - MAIN_HEIGHT);
    if (dock === 'left') return { x: size.left, y: size.top, width: w, height: size.height };
    if (dock === 'right') return { x: size.left + size.width - w, y: size.top, width: w, height: size.height };
    return { x: size.left, y: size.top + size.height - h, width: size.width, height: h };
  };
  // What is under the pointer: a group's tabs or body, or the page.
  // A drag can cross windows: from this one onto a group in a window of its
  // own, or from that window back here. The windows share the interface
  // size, so screen positions are in the same pixels in each.
  const targetAt = (event: PointerEvent, move: NonNullable<typeof moving.current>): Target | null => {
    const from = (event.target as Node | null)?.ownerDocument?.defaultView ?? window;
    // The app's window has no frame; a browser's has its toolbars above.
    const frame = desktopWindow ? { x: 0, y: 0 } : { x: (window.outerWidth - window.innerWidth) / 2, y: window.outerHeight - window.innerHeight };
    const point = from === window ? { x: event.clientX, y: event.clientY } : { x: event.screenX - window.screenX - frame.x, y: event.screenY - window.screenY - frame.y };
    const outside = point.x < 0 || point.y < 0 || point.x >= window.innerWidth || point.y >= window.innerHeight;
    if (outside || from !== window) {
      // Back over the window it came from, the drag does nothing yet.
      if (from !== window && event.clientX >= 0 && event.clientY >= 0 && event.clientX < from.innerWidth && event.clientY < from.innerHeight) return null;
      for (const [id, popout] of Object.entries(popouts)) {
        const other = popout.window;
        if (id === move.subject.group || other.closed) continue;
        if (event.screenX >= other.screenX && event.screenX < other.screenX + other.outerWidth && event.screenY >= other.screenY && event.screenY < other.screenY + other.outerHeight) return { kind: 'join', group: id, rect: { x: 0, y: 0, width: 0, height: 0 }, away: true };
      }
    }
    if (windows && outside) return { kind: 'window', rect: { x: size.left, y: size.top, width: size.width, height: size.height } };
    const source = layout.groups.find(group => group.id === move.subject.group);
    const floatAt = (): Target => {
      // A floating group keeps its shape; a tab floats in a group of its own,
      // smaller than a whole panel.
      const shape = fitFloat(source?.dock === 'float' && !move.subject.tab ? source.float : move.subject.tab ? { x: 0, y: 0, width: 340, height: 420 } : undefined, view);
      return { kind: 'float', rect: fitFloat({ ...shape, x: point.x - move.dx, y: point.y - move.dy }, view) };
    };
    // A floating group only moves.
    if (!move.subject.tab && source?.dock === 'float') return floatAt();
    // Floating groups lie above the docked ones.
    const groups = [...(area.current?.querySelectorAll<HTMLElement>('[data-group]') ?? [])].sort((a, b) => Number(b.dataset.dock === 'float') - Number(a.dataset.dock === 'float'));
    for (const element of groups) {
      const id = element.dataset.group!, dock = element.dataset.dock as Dock;
      const strip = element.querySelector('.panel-strip'), body = element.querySelector('.panel-body');
      if (strip && inside(point, boxOf(strip))) {
        if (!move.subject.tab) return id === move.subject.group ? null : { kind: 'join', group: id, rect: boxOf(element) };
        const own = [...strip.querySelectorAll<HTMLElement>('[data-tab]')];
        const shownAt = tabIndex(point.x, own.map(tab => ({ x: boxOf(tab).x, width: boxOf(tab).width })));
        const at = own[shownAt] ? boxOf(own[shownAt]).x : own.length ? boxOf(own[own.length - 1]).x + boxOf(own[own.length - 1]).width : boxOf(strip).x;
        // Pinned tabs show first, so the place counts in the group's own order.
        const tabsThere = layout.groups.find(group => group.id === id)?.tabs ?? [], before = own[shownAt]?.dataset.tab;
        const index = before && tabsThere.includes(before) ? tabsThere.indexOf(before) : tabsThere.length;
        const box = boxOf(strip);
        return { kind: 'tabs', group: id, index, rect: { x: at - 1, y: box.y + 4, width: 2, height: box.height - 8 } };
      }
      if (body && inside(point, boxOf(body)) && move.subject.tab) {
        const box = boxOf(body), zone = groupZone(point, box, dock);
        if (zone === 'join') return id === move.subject.group ? null : { kind: 'join', group: id, rect: box };
        return { kind: 'split', group: id, rect: dock === 'bottom' ? { ...box, x: box.x + box.width / 2, width: box.width / 2 } : { ...box, y: box.y + box.height / 2, height: box.height / 2 } };
      }
      if (inside(point, boxOf(element))) return null;
    }
    // Over the page: near its edges a panel docks there, elsewhere it floats.
    const page = middleBox.current ? boxOf(middleBox.current) : { x: size.left, y: size.top, width: size.width, height: size.height };
    const zone = move.subject.tab ? dropZone({ x: point.x - page.x, y: point.y - page.y }, page) : dropZone({ x: point.x - size.left, y: point.y - size.top }, size);
    // In the desktop app a group floats in a window of its own, which moves
    // anywhere, past the Papilot window too.
    if (zone === 'float') { const target = floatAt(); return desktopWindow && windows ? { kind: 'window', rect: target.rect } : target; }
    return { kind: 'dock', dock: zone, rect: sideRect(zone) };
  };
  const drop = (subject: Subject, target: Target, event: PointerEvent, move: NonNullable<typeof moving.current>) => {
    if (target.kind === 'window') {
      // A tab dropped outside takes a group of its own into the window.
      let groupId = subject.group;
      if (subject.tab) {
        const next = detachTab(layout, subject.tab, { dock: 'float', float: fitFloat(undefined, view) });
        update(() => next);
        groupId = groupOf(next, subject.tab)!.id;
      }
      openWindow(groupId, { left: event.screenX - move.dx, top: event.screenY - move.dy, width: Math.max(move.width, 360), height: Math.max(move.height, 420) });
      return;
    }
    if (subject.tab) {
      const tab = subject.tab;
      if (target.kind === 'tabs' || target.kind === 'join') update(current => moveTab(current, tab, target.group, target.kind === 'tabs' ? target.index : undefined));
      else if (target.kind === 'split') update(current => detachTab(current, tab, { nextTo: target.group }));
      else if (target.kind === 'dock') {
        // The only tab of a group in a window of its own brings that group
        // back, even to the side it docks on.
        if (popouts[subject.group] && groupOf(layout, tab)?.tabs.length === 1) { moveGroup(subject.group, target.dock); return; }
        update(current => detachTab(current, tab, { dock: target.dock }));
      }
      else update(current => detachTab(current, tab, { dock: 'float', float: target.rect }));
      setAnnouncement(target.kind === 'float' ? where.float : target.kind === 'dock' ? where[target.dock] : where[layout.groups.find(group => group.id === target.group)?.dock ?? 'right']);
      return;
    }
    if (target.kind === 'join' || target.kind === 'tabs') { update(current => mergeGroup(current, subject.group, target.group)); return; }
    if (target.kind === 'dock') { update(current => dockGroup(current, subject.group, target.dock, undefined, Object.keys(popouts))); setAnnouncement(where[target.dock]); return; }
    if (target.kind === 'float') { update(current => dockGroup(current, subject.group, 'float', target.rect)); setAnnouncement(where.float); }
  };
  const handlers = useRef({ move: (_event: PointerEvent) => {}, end: (_event: PointerEvent) => {} });
  handlers.current.move = event => {
    const move = moving.current;
    if (!move || move.pointer !== event.pointerId) return;
    // The button came up where this page could not see it.
    if (!event.buttons) { cancelMove(); return; }
    if (!move.started) {
      if (Math.hypot(event.clientX - move.x, event.clientY - move.y) < 5) return;
      move.started = moved.current = true;
      // Frames, such as the review's, stop taking the pointer, so the page
      // sees the whole drag; held, the pointer reports beyond the window.
      document.body.classList.add('resizing', 'moving-panel');
      try { move.element.setPointerCapture(move.pointer); } catch { /* the press already ended */ }
    }
    const next = { subject: move.subject, target: targetAt(event, move) };
    dragged.current = next;
    setDrag(next);
  };
  handlers.current.end = event => {
    const move = moving.current, target = dragged.current?.target;
    if (!move || move.pointer !== event.pointerId) return;
    if (event.type === 'pointerup' && move.started && target) drop(move.subject, target, event, move);
    cancelMove();
  };
  const startMove = (event: ReactPointerEvent<HTMLElement>, subject: Subject) => {
    // In a window of its own, a group's tabs move out of it; the window
    // itself moves the group.
    const away = Boolean(popouts[subject.group]);
    if (!enabled || (away && !subject.tab) || event.button !== 0 || moving.current || (!away && event.currentTarget.ownerDocument !== document)) return;
    const groupBox = (away ? event.currentTarget.closest('.panel-group') : area.current?.querySelector(`[data-group="${subject.group}"]`))?.getBoundingClientRect();
    if (!groupBox) return;
    const floats = !subject.tab && layout.groups.find(group => group.id === subject.group)?.dock === 'float';
    // A floating group stays where the pointer holds it; anything else is
    // held near its corner.
    moving.current = { subject, pointer: event.pointerId, element: event.currentTarget, x: event.clientX, y: event.clientY, dx: floats ? event.clientX - groupBox.left : 24, dy: floats ? event.clientY - groupBox.top : 16, width: groupBox.width, height: groupBox.height, started: false };
    moved.current = false;
    listening.current?.abort();
    const controller = listening.current = new AbortController(), signal = controller.signal;
    const host = event.currentTarget.ownerDocument.defaultView ?? window;
    host.addEventListener('pointermove', event => handlers.current.move(event), { signal });
    for (const type of ['pointerup', 'pointercancel'] as const) host.addEventListener(type, event => handlers.current.end(event), { signal });
    if (away) host.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); cancelMove(); } }, { signal });
    else window.addEventListener('blur', cancelMove, { signal });
  };
  useEffect(() => { if (!enabled && moving.current) cancelMove(); }, [enabled]);

  // Resizing: the edge between a side and the page, or any edge or corner of
  // a floating group.
  const resizing = useRef<{ x: number; y: number; start: number; float?: Rect; edge: Edge | Dock; group?: string } | null>(null);
  const stopResize = () => { resizing.current = null; document.body.classList.remove('resizing', 'resizing-rows'); };
  const setSize_ = (dock: 'left' | 'right' | 'bottom', value: number | undefined) => update(current => ({ ...current, sizes: { ...current.sizes, [dock]: value } }));
  const setFloat = (groupId: string, rect: Rect) => update(current => ({ ...current, groups: current.groups.map(group => group.id === groupId ? { ...group, float: rect } : group) }));
  const sideMax = (dock: 'left' | 'right' | 'bottom') => dock === 'bottom' ? Math.max(MIN_HEIGHT, size.height - MAIN_HEIGHT) : Math.max(MIN_WIDTH, size.width - MAIN_WIDTH - (dock === 'left' ? rightWidth : leftWidth));
  const resizerProps = (dock: 'left' | 'right' | 'bottom' | 'float', group?: Group) => {
    const float = group && fitFloat(group.float, view);
    return {
      onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => {
        if (event.button !== 0 || resizing.current) return;
        event.preventDefault(); event.stopPropagation();
        if (event.currentTarget.tabIndex >= 0) event.currentTarget.focus();
        const column = dock === 'float' ? null : area.current?.querySelector(enabled ? `.panel-column[data-side="${dock}"]` : '[data-group=single]')?.getBoundingClientRect();
        resizing.current = { x: event.clientX, y: event.clientY, start: column ? Math.round(dock === 'bottom' ? column.height : column.width) : 0, float, edge: (event.currentTarget.dataset.edge as Edge | undefined) || dock as Dock, group: group?.id };
        event.currentTarget.setPointerCapture(event.pointerId);
        document.body.classList.add('resizing', ...dock === 'bottom' ? ['resizing-rows'] : []);
      },
      onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => {
        const start = resizing.current;
        if (!start) return;
        const dx = event.clientX - start.x, dy = event.clientY - start.y;
        if (dock === 'float' && start.float && start.group) setFloat(start.group, resizeFloat(start.float, start.edge as Edge, dx, dy, view));
        else if (dock === 'bottom') setSize_('bottom', clamp(start.start - dy, MIN_HEIGHT, sideMax('bottom')));
        else if (dock !== 'float') setSize_(dock, clamp(start.start + (dock === 'left' ? dx : -dx), MIN_WIDTH, sideMax(dock)));
      },
      onPointerUp: (event: ReactPointerEvent<HTMLDivElement>) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); stopResize(); },
      onPointerCancel: stopResize, onLostPointerCapture: stopResize,
      onDoubleClick: () => dock === 'float' ? group && setFloat(group.id, fitFloat(undefined, view)) : setSize_(dock, undefined),
      title: t('Drag to resize · Double-click to reset'),
    };
  };
  const resizeKey = (dock: 'left' | 'right' | 'bottom' | 'float', group?: Group) => (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (dock === 'float') {
      if (!group) return;
      const float = fitFloat(group.float, view);
      if (event.key === 'Enter') { event.preventDefault(); setFloat(group.id, fitFloat(undefined, view)); return; }
      const grow = { ArrowRight: [STEP, 0], ArrowLeft: [-STEP, 0], ArrowDown: [0, STEP], ArrowUp: [0, -STEP] }[event.key];
      if (!grow) return;
      event.preventDefault(); setFloat(group.id, fitFloat({ ...float, width: float.width + grow[0], height: float.height + grow[1] }, view));
      return;
    }
    if (event.key === 'Enter') { event.preventDefault(); setSize_(dock, undefined); return; }
    const column = area.current?.querySelector(enabled ? `.panel-column[data-side="${dock}"]` : '[data-group=single]')?.getBoundingClientRect();
    const now = column ? Math.round(dock === 'bottom' ? column.height : column.width) : 0, min = dock === 'bottom' ? MIN_HEIGHT : MIN_WIDTH, max = sideMax(dock);
    const grow = dock === 'bottom' ? 'ArrowUp' : dock === 'left' ? 'ArrowRight' : 'ArrowLeft', shrink = dock === 'bottom' ? 'ArrowDown' : dock === 'left' ? 'ArrowLeft' : 'ArrowRight';
    const next = event.key === grow ? now + STEP : event.key === shrink ? now - STEP : event.key === 'Home' ? max : event.key === 'End' ? min : null;
    if (next === null) return;
    event.preventDefault(); setSize_(dock, clamp(next, min, max));
  };
  const sideResizer = (dock: 'left' | 'right' | 'bottom', value: number) => <div className="panel-resizer" data-side={dock} role="separator" tabIndex={0} aria-orientation={dock === 'bottom' ? 'horizontal' : 'vertical'} aria-label={t('Resize side panels')}
    aria-valuenow={value} aria-valuemin={dock === 'bottom' ? MIN_HEIGHT : MIN_WIDTH} aria-valuemax={sideMax(dock)} onKeyDown={resizeKey(dock)} {...resizerProps(dock)}
    style={dock === 'left' ? { left: 'calc(var(--left-width) - 4px)', bottom: 'var(--bottom-height, 0px)' } : dock === 'right' ? { right: 'calc(var(--right-width) - 4px)', bottom: 'var(--bottom-height, 0px)' } : { bottom: 'calc(var(--bottom-height) - 4px)' }}/>;

  // A group: its tabs, its position button and its body, where the panes go.
  const names: Record<Dock | 'fill' | 'window', string> = { right: t('Dock on the right'), left: t('Dock on the left'), bottom: t('Dock at the bottom'), float: t('Float over the page'), fill: t('Fill the window'), window: t('Open in a new window') };
  const icons: Record<Dock | 'fill' | 'window', string> = { right: 'dockRight', left: 'dockLeft', bottom: 'dockBottom', float: 'dockFloat', fill: 'expand', window: 'external' };
  // In one panel, the tab also comes forward in the group that holds it, which
  // the page reads to tell what shows.
  const selectTab = (groupId: string, tab: string) => { panels.setActive(tab); update(current => select(current, groupId === 'single' ? groupOf(current, tab)?.id ?? groupId : groupId, tab)); };
  const tabKeys = (groupId: string, own: string[]) => (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const index = own.findIndex(tab => event.target === event.currentTarget.ownerDocument.getElementById(tabDomId(uid + '-tab', tab)));
    if (index < 0) return;
    const next = event.key === 'ArrowRight' ? index + 1 : event.key === 'ArrowLeft' ? index - 1 : event.key === 'Home' ? 0 : event.key === 'End' ? own.length - 1 : null;
    if (next === null) return;
    event.preventDefault();
    const tab = own[(next + own.length) % own.length];
    selectTab(groupId, tab);
    event.currentTarget.ownerDocument.getElementById(tabDomId(uid + '-tab', tab))?.focus();
  };
  const strip = (entry: typeof shown[number], options: { movable: boolean; menu: boolean }) => {
    const { group, own, selected } = entry, away = Boolean(popouts[group.id]), position: Dock | 'fill' | 'window' = away ? 'window' : filled === group.id ? 'fill' : group.dock;
    const choices: (Dock | 'fill' | 'window')[] = [...DOCKS.filter(dock => !(desktopWindow && windows && dock === 'float')), 'fill', ...windows ? ['window' as const] : []];
    const header = options.movable ? {
      onPointerDown: (event: ReactPointerEvent<HTMLElement>) => {
        // A control in the strip keeps its press.
        const control = (event.target as Element).closest(':is(button, a, input, [tabindex], [role]:not([role=tablist], [role=none]), .menu-anchor)');
        if (control && control !== event.currentTarget && event.currentTarget.contains(control)) return;
        startMove(event, { group: group.id });
      },
    } : {};
    const closeOthers = (keepId: string) => {
      for (const other of own) {
        if (other === keepId) continue;
        const item = byId.get(other);
        if (item && !item.pinned && item.onClose) item.onClose();
      }
      selectTab(group.id, keepId);
    };
    const previewHint = t('Preview — double-click to keep open');
    const tabFor = (id: string) => {
      const tab = byId.get(id)!, on = id === selected, preview = isPreview(layout, id);
      const unsaved = `${t('Unsaved')} · ${t('Close (the draft is kept)')}`;
      const tabTitle = preview ? `${tab.title || tab.label} · ${previewHint}` : (tab.title || tab.label);
      return <span key={id} className="panel-tab" data-tab={id} data-selected={on || undefined} data-pinned={tab.pinned || undefined} data-preview={preview || undefined} data-dragging={drag?.subject.tab === id || undefined}>
        <button type="button" role="tab" {...tab.attributes} id={tabDomId(uid + '-tab', id)} aria-selected={on} aria-description={preview ? previewHint : undefined} tabIndex={on ? 0 : -1} title={tabTitle}
          onPointerDown={options.movable ? event => startMove(event, { tab: id, group: group.id }) : undefined}
          onClickCapture={event => { if (moved.current && event.detail > 0) { moved.current = false; event.preventDefault(); event.stopPropagation(); } }}
          onClick={() => selectTab(group.id, id)}
          onDoubleClick={preview ? () => panels.keep(id) : undefined}
          onContextMenu={event => {
            const doc = event.currentTarget.ownerDocument;
            const others = own.filter(other => other !== id && !byId.get(other)?.pinned && Boolean(byId.get(other)?.onClose));
            const actions: TabMenuAction[] = [
              ...preview ? [{ id: 'keep', label: t('Keep open'), icon: 'pin', select: () => panels.keep(id) }] : [],
              ...tab.onClose ? [{ id: 'close', label: tab.closeLabel || t('Close'), icon: 'close', divider: preview, restoreFocus: false, select: () => {
                closeFocus.current = { doc, group: enabled ? group.id : 'single' };
                tab.onClose!();
              } }] : [],
              ...others.length ? [{ id: 'close-others', label: t('Close other tabs'), restoreFocus: false, select: () => {
                focusTab.current = { doc, tab: id };
                closeOthers(id);
              } }] : [],
              ...!away && options.movable && own.length > 1 ? [{ id: 'split', label: t('Move tab to a new group'), icon: 'dockRight', divider: true, restoreFocus: false, select: () => {
                focusTab.current = { doc, tab: id };
                update(current => detachTab(current, id, { nextTo: group.id }));
              } }] : [],
            ];
            if (!actions.length) { setTabMenu(null); return; }
            event.preventDefault();
            const fromKeyboard = event.clientX === 0 && event.clientY === 0;
            const rect = fromKeyboard ? event.currentTarget.getBoundingClientRect() : null;
            setTabMenu({ x: rect ? rect.left : event.clientX, y: rect ? rect.bottom + 4 : event.clientY, label: t('Tab actions for {label}', { label: tab.label }), actions, opener: event.currentTarget });
          }}
          onAuxClick={tab.onClose ? event => { if (event.button === 1) { event.preventDefault(); tab.onClose!(); } } : undefined}>
          {typeof tab.icon === 'string' ? <Icon name={tab.icon} size={14}/> : tab.icon}<span className="tab-label">{tab.label}</span>{tab.badge}
        </button>
        {tab.popOut && on && !away && <button type="button" className="panel-tab-action" aria-label={t('Open in a new window')} title={t('Open in a new window')} onClick={tab.popOut}><Icon name="external" size={12}/></button>}
        {tab.onClose && <button type="button" className="panel-tab-close" data-dirty={tab.dirty || undefined} aria-label={tab.dirty ? unsaved : tab.closeLabel || t('Close')} title={tab.dirty ? unsaved : tab.closeLabel || t('Close')} onClick={tab.onClose}><Icon name="close" size={12}/></button>}
      </span>;
    };
    return <div className="panel-strip" {...header}>
      {filled === group.id && !away && lead}
      <div className="panel-tabs" role="tablist" aria-label={label} onKeyDown={tabKeys(group.id, own)}>
        {own.filter(id => byId.get(id)!.pinned).map(tabFor)}
        {/* The other tabs keep a set width, shrink to their icons when
            space runs short and then scroll, a vertical wheel included. */}
        <div className="panel-tabs-scroll" role="none" onWheel={event => { if (!event.deltaX && event.deltaY) event.currentTarget.scrollLeft += event.deltaY; }}>
          {own.filter(id => !byId.get(id)!.pinned).map(tabFor)}
        </div>
      </div>
      {options.menu && <span className="dock-handle" onPointerDown={event => { event.stopPropagation(); startMove(event, { group: group.id }); }}
        // A drag ends without opening the menu.
        onClickCapture={event => { if (moved.current && event.detail > 0) { moved.current = false; event.preventDefault(); event.stopPropagation(); } }}>
        <ActionMenu label={`${t('Panel position')} · ${where[position]}`} className="icon-button dock-button" actions={[
          ...choices.map(value => ({ id: value, label: names[value], icon: icons[value], checked: position === value, divider: value === 'fill', select: () => moveGroup(group.id, value) })),
          { id: 'split', label: t('Move tab to a new group'), icon: 'dockRight', divider: true, disabled: own.length < 2, select: () => update(current => detachTab(current, selected, { nextTo: group.id })) },
          { id: 'merge', label: t('Merge with another group'), disabled: shown.length < 2, select: () => update(current => mergeGroup(current, group.id, mergeTarget(group))) },
          { id: 'reset', label: t('Reset panel layout'), divider: true, select: reset },
        ]}><Icon name={icons[position]} size={16}/></ActionMenu>
      </span>}
    </div>;
  };
  // A group merges into one shown here, not one of another paper's that
  // waits unseen: the one before it on its side, or the first other.
  const mergeTarget = (group: Group) => {
    const before = shown.slice(0, shown.findIndex(entry => entry.group.id === group.id)).reverse();
    return (before.find(entry => entry.group.dock === group.dock) ?? shown.find(entry => entry.group.id !== group.id))?.group.id;
  };
  const moveGroup = (groupId: string, next: Dock | 'fill' | 'window') => {
    if (next === 'window') { if (!popouts[groupId]) openWindow(groupId); return; }
    closeWindow(groupId);
    if (next === 'fill') { setFilled(groupId); update(current => ({ ...current, hidden: false })); setAnnouncement(where.fill); return; }
    if (filled === groupId) setFilled(null);
    // Chosen from its own window while the panels are hidden, it shows.
    const away = Object.keys(popouts).filter(id => id !== groupId);
    update(current => ({ ...dockGroup(current, groupId, next, undefined, away), hidden: false }));
    setAnnouncement(where[next]);
  };
  const reset = () => {
    for (const id of Object.keys(popouts)) closeWindow(id);
    setFilled(null);
    panels.setActive(NEW_TASK);
    // Every tab comes back into one group on the right, New task first.
    update(current => {
      const preview = current.groups.find(group => group.preview)?.preview;
      return normalize({ groups: [{ id: 'g1', dock: 'right', tabs: [NEW_TASK, ...current.groups.flatMap(group => group.tabs).filter(tab => tab !== NEW_TASK)], selected: NEW_TASK, ...preview ? { preview } : {} }], sizes: {} });
    });
    setAnnouncement(where.right);
  };
  const groupView = (entry: typeof shown[number], options: { movable: boolean; menu: boolean }) => <section key={entry.group.id} className="panel-group" data-group={entry.group.id} data-dock={entry.group.dock}
    data-filled={filled === entry.group.id || undefined} aria-label={byId.get(entry.selected)?.label || label}>
    {strip(entry, options)}
    <div className="panel-body" ref={element => { if (element) bodies.current.set(entry.group.id, element); else if (bodies.current.get(entry.group.id)?.isConnected === false) bodies.current.delete(entry.group.id); }}/>
  </section>;

  // One panel with every tab, where the page puts it.
  const all = shown.flatMap(entry => entry.own);
  const one = { group: { id: 'single', dock: 'right' as Dock, tabs: all, selected: single || NEW_TASK }, own: all, selected: single || NEW_TASK };
  const template = enabled ? { ...tracks, gridTemplateColumns: `${leftWidth ? 'var(--left-width) ' : ''}minmax(0,1fr)${rightWidth ? ' var(--right-width)' : ''}`, gridTemplateRows: `minmax(0,1fr)${bottomHeight ? ' var(--bottom-height)' : ''}` } as CSSProperties : tracks;
  const covered = enabled && Boolean(filled && shown.some(entry => entry.group.id === filled && !popouts[filled]));
  // Every part keeps its key, so the page and the tabs stay mounted when a
  // window narrows to one panel and widens again.
  return <div ref={area} className={'panel-layout ' + (enabled ? '' : 'is-single ') + (className || '')} style={template} data-hidden={hidden || undefined} data-filled={covered || undefined} data-left={(enabled && leftWidth > 0) || undefined} data-right={(enabled && rightWidth > 0) || undefined}>
    {enabled && left.length > 0 && <div key="left" className="panel-column" data-side="left" hidden={hidden} inert={covered && !left.some(entry => entry.group.id === filled)}>{left.map(entry => groupView(entry, { movable: true, menu: true }))}</div>}
    <div key="middle" ref={middleBox} className="panel-middle" style={enabled ? { gridColumn: leftWidth ? 2 : 1 } : undefined} inert={covered}>{middle}</div>
    {enabled && right.length > 0 && <div key="right" className="panel-column" data-side="right" hidden={hidden} style={{ gridColumn: leftWidth ? 3 : 2 }} inert={covered && !right.some(entry => entry.group.id === filled)}>{right.map(entry => groupView(entry, { movable: true, menu: true }))}</div>}
    {enabled && bottom.length > 0 && <div key="bottom" className="panel-column" data-side="bottom" hidden={hidden} inert={covered && !bottom.some(entry => entry.group.id === filled)}>{bottom.map(entry => groupView(entry, { movable: true, menu: true }))}</div>}
    {!enabled && all.length > 0 && <section key="single" className="panel-group" data-group="single" data-chat={one.selected.startsWith('chat:') || undefined} hidden={hidden} aria-label={byId.get(one.selected)?.label || label}>
      {strip(one, { movable: false, menu: false })}
      <div className="panel-body" ref={element => { if (element) bodies.current.set('single', element); }}/>
    </section>}
    {enabled && !hidden && !covered && leftWidth > 0 && <Fragment key="resize-left">{sideResizer('left', leftWidth)}</Fragment>}
    {enabled && !hidden && !covered && rightWidth > 0 && <Fragment key="resize-right">{sideResizer('right', rightWidth)}</Fragment>}
    {!hidden && !covered && bottomHeight > 0 && <Fragment key="resize-bottom">{sideResizer('bottom', bottomHeight)}</Fragment>}
    {enabled && floating.map(entry => {
      const rect = fitFloat(drag && !drag.subject.tab && drag.subject.group === entry.group.id && drag.target?.kind === 'float' ? drag.target.rect : entry.group.float, view);
      return <div key={entry.group.id} className="panel-float" data-filled={filled === entry.group.id || undefined} hidden={hidden || (covered && filled !== entry.group.id)} style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}>
        {groupView(entry, { movable: true, menu: true })}
        {EDGES.map(edge => edge === 'se'
          ? <div key={edge} className="panel-corner" data-edge={edge} role="separator" tabIndex={0} aria-label={t('Resize side panels')} aria-valuenow={rect.width} aria-valuemin={MIN_WIDTH} aria-valuemax={view.width} aria-valuetext={`${rect.width} × ${rect.height}`} onKeyDown={resizeKey('float', entry.group)} {...resizerProps('float', entry.group)}/>
          : <div key={edge} className="panel-edge" data-edge={edge} aria-hidden="true" {...resizerProps('float', entry.group)} title={undefined}/>)}
      </div>;
    })}
    {enabled && shown.filter(entry => popouts[entry.group.id]).map(entry => createPortal(<div className="popout-panel" data-traffic-lights={trafficLightsInStrip || undefined} data-drop={(drag?.target?.kind === 'join' && drag.target.group === entry.group.id) || undefined}>{groupView(entry, { movable: true, menu: true })}</div>, popouts[entry.group.id].root, entry.group.id))}
    {enabled && drag?.target && !(drag.target.kind === 'join' && drag.target.away) && !(drag.target.kind === 'float' && !drag.subject.tab && layout.groups.find(group => group.id === drag.subject.group)?.dock === 'float') && <div className="dock-preview" data-zone={drag.target.kind === 'dock' ? drag.target.dock : drag.target.kind} aria-hidden="true"
      style={{ left: drag.target.rect.x, top: drag.target.rect.y, width: drag.target.rect.width, height: drag.target.rect.height }}>
      {drag.target.kind === 'window' && <span>{t('Release to open in a new window')}</span>}
    </div>}
    <div key="announcement" className="sr-only" aria-live="polite">{announcement}</div>
    {blocked && <div key="blocked" role="alert" className="toast toast-status"><Icon name="alert" size={16}/><span>{t('Allow pop-ups for Papilot to open a window.')}</span></div>}
    <TabContextMenu key="tab-menu" state={tabMenu} onClose={() => setTabMenu(null)}/>
    <Fragment key="panes">{portals}</Fragment>
  </div>;
}
