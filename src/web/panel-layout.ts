// The workspace's side panels as editor-style tab groups around the PDF or a
// task's review. Each group holds tabs (New task, the manuscript's source, a
// task's source, the chat of any task of the paper) and docks on the right,
// the left or the bottom, or floats over the page; groups on the same side
// share its width or height. A tab moves to another group, or into a group of
// its own, by dragging it or from its group's menu. This module is the model
// and its geometry, without the interface (panel-groups.tsx), so that it can
// be tested on its own.

export type Dock = 'right' | 'left' | 'bottom' | 'float';
export interface Rect { x: number; y: number; width: number; height: number }
export interface Group { id: string; dock: Dock; tabs: string[]; selected: string; preview?: string; float?: Rect }
export interface Layout {
  groups: Group[];
  /** The docked width of each side and the height of the bottom, once resized. */
  sizes: { left?: number; right?: number; bottom?: number };
  /** All groups are out of the way, as the PDF gets the whole area. */
  hidden?: boolean;
}

export const DOCKS: Dock[] = ['right', 'left', 'bottom', 'float'];
/** The New task tab, which every layout keeps. */
export const NEW_TASK = 'new';
/** The manuscript's source editor. */
export const SOURCE = 'source';
/** The open task's source editor. */
export const TASK_SOURCE = 'task-source';
export const chatTab = (taskId: string) => 'chat:' + taskId;
export const chatTask = (tab: string) => tab.startsWith('chat:') ? tab.slice(5) : null;
/** A desktop built-in browser tab, scoped to the active document. */
export const browserTab = (tabId: string) => 'browser:' + tabId;
export const browserTabId = (tab: string) => tab.startsWith('browser:') ? tab.slice(8) : null;

export const MIN_WIDTH = 300, MIN_HEIGHT = 200, MAIN_WIDTH = 360, MAIN_HEIGHT = 200;
// How near an edge a dragged panel docks on it.
export const EDGE = 56;
// How much of a group's far side splits it, rather than joining it.
const SPLIT = 0.35;

export const defaultLayout = (): Layout => ({ groups: [{ id: 'g1', dock: 'right', tabs: [NEW_TASK], selected: NEW_TASK }], sizes: {} });

const clamp = (value: number, min: number, max: number) => Math.round(Math.max(min, Math.min(value, Math.max(min, max))));
const isRect = (value: unknown): value is Rect => Boolean(value) && ['x', 'y', 'width', 'height'].every(key => Number.isFinite((value as Record<string, unknown>)[key]));
const size = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
const nextId = (layout: Layout) => {
  let n = layout.groups.length + 1;
  while (layout.groups.some(group => group.id === 'g' + n)) n++;
  return 'g' + n;
};

/** A layout as saved, checked; anything it cannot use is left out. */
export function parseLayout(value: string | null): Layout | null {
  try {
    const saved = JSON.parse(value || '') as Partial<Layout>;
    if (!saved || !Array.isArray(saved.groups)) return null;
    const seen = new Set<string>(), ids = new Set<string>();
    const groups = saved.groups.flatMap(group => {
      if (!group || typeof group.id !== 'string' || !group.id || ids.has(group.id) || !DOCKS.includes(group.dock) || !Array.isArray(group.tabs)) return [];
      const tabs = group.tabs.filter(tab => typeof tab === 'string' && tab && !seen.has(tab) && Boolean(seen.add(tab)));
      if (!tabs.length) return [];
      ids.add(group.id);
      const preview = typeof group.preview === 'string' && group.preview !== NEW_TASK && tabs.includes(group.preview) ? group.preview : undefined;
      return [{ id: group.id, dock: group.dock, tabs, selected: tabs.includes(group.selected) ? group.selected : tabs[0], ...preview ? { preview } : {}, ...isRect(group.float) ? { float: group.float } : {} }];
    });
    const sizes = saved.sizes && typeof saved.sizes === 'object' ? saved.sizes : {};
    return normalize({ groups, sizes: { left: size(sizes.left), right: size(sizes.right), bottom: size(sizes.bottom) }, ...saved.hidden === true ? { hidden: true } : {} });
  } catch { return null; }
}

/** The layout that the manuscript's panel had before it held tab groups:
 *  its place, sizes and whether it was collapsed. */
export function migrateLayout(place: string | null, width: string | null, collapsed: boolean): Layout {
  const layout = defaultLayout();
  try {
    const old = JSON.parse(place || '{}') as { dock?: unknown; height?: unknown; float?: unknown };
    if (DOCKS.includes(old.dock as Dock)) layout.groups[0].dock = old.dock as Dock;
    if (isRect(old.float)) layout.groups[0].float = old.float;
    const height = size(old.height);
    if (height) layout.sizes.bottom = height;
  } catch { /* the default place */ }
  const docked = size(Number(width));
  if (docked) layout.sizes[layout.groups[0].dock === 'left' ? 'left' : 'right'] = docked;
  if (collapsed) layout.hidden = true;
  return layout;
}

/** Each tab in one group, no empty groups, every group showing one of its
 *  tabs, at most one preview tab across the layout, and New task somewhere. */
export function normalize(layout: Layout): Layout {
  const seen = new Set<string>();
  let hasPreview = false;
  let groups = layout.groups.map(group => {
    const tabs = group.tabs.filter(tab => !seen.has(tab) && Boolean(seen.add(tab)));
    const preview = !hasPreview && group.preview && group.preview !== NEW_TASK && tabs.includes(group.preview) ? group.preview : undefined;
    if (preview) hasPreview = true;
    const { preview: _, ...rest } = group;
    return { ...rest, tabs, selected: tabs.includes(group.selected) ? group.selected : tabs[tabs.length - 1], ...preview ? { preview } : {} };
  }).filter(group => group.tabs.length);
  if (!seen.has(NEW_TASK)) {
    if (groups.length) groups = groups.map((group, index) => index === 0 ? { ...group, tabs: [NEW_TASK, ...group.tabs] } : group);
    else groups = defaultLayout().groups;
  }
  return { ...layout, groups };
}

export const groupOf = (layout: Layout, tab: string) => layout.groups.find(group => group.tabs.includes(tab));
export const isPreview = (layout: Layout, tab: string) => groupOf(layout, tab)?.preview === tab;

/** The tab a group shows: the one in front while it is open; otherwise, as
 *  for a closed editor that keeps its place for when it opens again, its
 *  nearest open neighbour. */
export function frontTab(group: Group, open: (tab: string) => boolean): string | undefined {
  if (open(group.selected)) return group.selected;
  const at = group.tabs.indexOf(group.selected);
  for (let step = 1; step < group.tabs.length; step++) for (const index of [at - step, at + step]) if (index >= 0 && index < group.tabs.length && open(group.tabs[index])) return group.tabs[index];
  return group.tabs.find(open);
}

/** A tab in front, added first if it has no group: a chat joins the other
 *  chats, any other tab the group with New task. Added behind, it leaves its
 *  group's tab in front. A preview tab reuses an existing visible preview slot
 *  instead of appending another tab, until promoted with `keepTab`. */
export function openTab(layout: Layout, tab: string, options: boolean | { front?: boolean; preview?: boolean; visible?: (tab: string) => boolean } = true): Layout {
  const front = typeof options === 'boolean' ? options : options.front ?? true;
  const preview = typeof options === 'boolean' ? false : Boolean(options.preview) && tab !== NEW_TASK;
  const visible = typeof options === 'boolean' ? () => true : options.visible ?? (() => true);
  const held = groupOf(layout, tab);
  if (held) {
    const promote = !preview && held.preview === tab;
    if (!promote && (!front || held.selected === tab)) return layout;
    return {
      ...layout,
      groups: layout.groups.map(group => {
        if (group !== held) return group;
        const { preview: current, ...rest } = group;
        return { ...rest, selected: front ? tab : group.selected, ...current && !promote ? { preview: current } : {} };
      }),
    };
  }
  // Drop any preview tab hidden in another document so it never hijacks placement
  // or violates the single-preview invariant.
  const base = preview && layout.groups.some(group => group.preview && !visible(group.preview))
    ? normalize({ ...layout, groups: layout.groups.map(group => group.preview && !visible(group.preview) ? without(group, group.preview) : group) })
    : layout;
  const chat = chatTask(tab) !== null;
  const browser = browserTabId(tab) !== null;
  const home = (preview && chat && base.groups.find(group => group.preview && visible(group.preview) && chatTask(group.preview) !== null))
    || (preview && base.groups.find(group => Boolean(group.preview && visible(group.preview))))
    || (chat && base.groups.find(group => group.tabs.some(other => visible(other) && chatTask(other) !== null)))
    || (browser && base.groups.find(group => group.tabs.some(other => visible(other) && browserTabId(other) !== null)))
    || groupOf(base, NEW_TASK)
    || base.groups[0];
  if (!home) return normalize({ ...base, groups: [{ id: nextId(base), dock: 'right', tabs: [tab], selected: tab, ...preview ? { preview: tab } : {} }] });
  return {
    ...base,
    groups: base.groups.map(group => {
      if (group !== home) return group;
      if (preview && group.preview && group.tabs.includes(group.preview)) {
        const replacing = group.preview;
        const tabs = group.tabs.map(other => other === replacing ? tab : other);
        return { ...group, tabs, selected: front || group.selected === replacing ? tab : group.selected, preview: tab };
      }
      return { ...group, tabs: [...group.tabs, tab], selected: front ? tab : group.selected, ...preview ? { preview: tab } : {} };
    }),
  };
}

/** Promotes a preview tab so later previews open beside it instead of replacing it. */
export function keepTab(layout: Layout, tab: string): Layout {
  const held = groupOf(layout, tab);
  if (!held || held.preview !== tab) return layout;
  return {
    ...layout,
    groups: layout.groups.map(group => {
      if (group !== held) return group;
      const { preview: _, ...rest } = group;
      return rest;
    }),
  };
}

/** Drops temporary preview tabs before saving the layout across sessions. */
export function stripPreviews(layout: Layout): Layout {
  if (layout.groups.every(group => !group.preview)) return layout;
  return normalize({ ...layout, groups: layout.groups.map(group => group.preview ? without(group, group.preview) : group) });
}

export function select(layout: Layout, groupId: string, tab: string): Layout {
  return { ...layout, groups: layout.groups.map(group => group.id === groupId && group.tabs.includes(tab) ? { ...group, selected: tab } : group) };
}

// A group without the tab; the tab beside it comes to the front.
function without(group: Group, tab: string): Group {
  const index = group.tabs.indexOf(tab);
  if (index < 0) return group;
  const tabs = group.tabs.filter(other => other !== tab);
  const { preview, ...rest } = group;
  return { ...rest, tabs, selected: group.selected === tab ? tabs[Math.min(index, tabs.length - 1)] ?? '' : group.selected, ...preview && preview !== tab ? { preview } : {} };
}

/** A tab taken out of its group, which closes if it was its last. New task
 *  always stays. */
export function closeTab(layout: Layout, tab: string): Layout {
  if (tab === NEW_TASK) return layout;
  return normalize({ ...layout, groups: layout.groups.map(group => without(group, tab)) });
}

/** A tab moved into a group, before the tab at `index` (at the end by
 *  default), in front. */
export function moveTab(layout: Layout, tab: string, groupId: string, index?: number): Layout {
  const target = layout.groups.find(group => group.id === groupId);
  if (!target) return layout;
  const groups = layout.groups.map(group => {
    if (group.id !== groupId) return without(group, tab);
    const tabs = group.tabs.filter(other => other !== tab);
    // An index counts the tabs as shown, including the one being moved.
    const from = group.tabs.indexOf(tab), at = index === undefined ? tabs.length : Math.max(0, Math.min(tabs.length, from >= 0 && from < index ? index - 1 : index));
    // Moving or reordering a preview tab promotes it.
    const { preview, ...rest } = group;
    return { ...rest, tabs: [...tabs.slice(0, at), tab, ...tabs.slice(at)], selected: tab, ...preview && preview !== tab ? { preview } : {} };
  });
  return normalize({ ...layout, groups });
}

/** A tab in a new group of its own: beside `nextTo` on its side, or docked on
 *  a side (after its other groups), or floating at a place. */
export function detachTab(layout: Layout, tab: string, where: { nextTo: string } | { dock: Dock; float?: Rect }): Layout {
  const source = groupOf(layout, tab);
  if (!source) return layout;
  const anchor = 'nextTo' in where ? layout.groups.find(group => group.id === where.nextTo) : undefined;
  // A group that would only lose its one tab to an identical new group stays.
  if (source.tabs.length === 1 && (anchor === source || ('dock' in where && where.dock === source.dock && where.dock !== 'float'))) return layout;
  const dock: Dock = anchor ? anchor.dock === 'float' ? 'right' : anchor.dock : 'dock' in where ? where.dock : 'right';
  const group: Group = { id: nextId(layout), dock, tabs: [tab], selected: tab, ...'dock' in where && where.float ? { float: where.float } : {} };
  const groups = layout.groups.map(other => other === source ? without(other, tab) : other);
  const after = anchor ? groups.findIndex(other => other.id === anchor.id) : -1;
  groups.splice(after >= 0 ? after + 1 : groups.length, 0, group);
  return normalize({ ...layout, groups });
}

/** A whole group docked elsewhere, or floating at a place. Docked on a side
 *  that has a group already, its tabs join that group: groups stack on a
 *  side only when a tab splits off on purpose. Groups in windows of their
 *  own (`away`) are not on that side of the page, so it joins none of them. */
export function dockGroup(layout: Layout, groupId: string, dock: Dock, float?: Rect, away: readonly string[] = []): Layout {
  // Already on that side, as when it comes back from filling the window or
  // from a window of its own, it keeps its place beside the others.
  if (dock !== 'float' && layout.groups.find(group => group.id === groupId)?.dock === dock) return layout;
  const there = dock === 'float' ? undefined : layout.groups.find(group => group.dock === dock && group.id !== groupId && !away.includes(group.id));
  if (there) return mergeGroup(layout, groupId, there.id);
  return { ...layout, groups: layout.groups.map(group => group.id === groupId ? { ...group, dock, ...float ? { float } : {} } : group) };
}

/** A group's tabs join another group (the one before it on its side, or the
 *  first), after its own. */
export function mergeGroup(layout: Layout, groupId: string, into?: string): Layout {
  const index = layout.groups.findIndex(group => group.id === groupId);
  const source = layout.groups[index];
  if (!source) return layout;
  const target = (into && layout.groups.find(group => group.id === into && group.id !== groupId))
    || [...layout.groups.slice(0, index)].reverse().find(group => group.dock === source.dock)
    || layout.groups.find(group => group.id !== groupId);
  if (!target) return layout;
  return normalize({ ...layout, groups: layout.groups.filter(group => group !== source).map(group => {
    if (group !== target) return group;
    const { preview: targetPreview, ...rest } = group;
    const preview = targetPreview ?? source.preview;
    return { ...rest, tabs: [...group.tabs, ...source.tabs], selected: source.selected, ...preview ? { preview } : {} };
  }) });
}

/** Tabs that may no longer exist, such as the chats of deleted tasks, go. */
export function retainTabs(layout: Layout, keep: (tab: string) => boolean): Layout {
  if (layout.groups.every(group => group.tabs.every(keep))) return layout;
  return normalize({ ...layout, groups: layout.groups.map(group => ({ ...group, tabs: group.tabs.filter(keep) })) });
}

/** The floating rectangle fitted inside the window, which it may cross
 *  anywhere, over the sidebar and toolbars too. */
export function fitFloat(rect: Rect | undefined, area: { width: number; height: number }): Rect {
  // A new floating panel starts at the right, below the page's toolbar.
  const width = clamp(rect?.width ?? 380, MIN_WIDTH, area.width - 16), height = clamp(rect?.height ?? Math.min(560, area.height - 72), MIN_HEIGHT, area.height - 16);
  const x = clamp(rect?.x ?? area.width - width - 16, 0, area.width - width), y = clamp(rect?.y ?? 56, 0, area.height - height);
  return { x, y, width, height };
}

export type Edge = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';
export const EDGES: Edge[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];
/** A floating panel resized from one of its edges or corners: the opposite
 *  side stays put, and the panel stays at least its minimum size and inside
 *  the window. */
export function resizeFloat(start: Rect, edge: Edge, dx: number, dy: number, area: { width: number; height: number }): Rect {
  let { x, y, width, height } = start;
  if (edge.includes('e')) width = clamp(start.width + dx, MIN_WIDTH, area.width - start.x);
  if (edge.includes('w')) { const right = start.x + start.width; width = clamp(start.width - dx, MIN_WIDTH, right); x = right - width; }
  if (edge.includes('s')) height = clamp(start.height + dy, MIN_HEIGHT, area.height - start.y);
  if (edge.includes('n')) { const bottom = start.y + start.height; height = clamp(start.height - dy, MIN_HEIGHT, bottom); y = bottom - height; }
  return { x, y, width, height };
}

/** Where a panel dragged to this point of its area lands: near the area's
 *  own edges it docks; anywhere else in the window it floats. */
export function dropZone(point: { x: number; y: number }, area: { width: number; height: number }): Dock {
  if (point.x < 0 || point.y < 0 || point.x > area.width || point.y > area.height) return 'float';
  if (point.x < EDGE) return 'left';
  if (point.x > area.width - EDGE) return 'right';
  if (point.y > area.height - EDGE) return 'bottom';
  return 'float';
}

/** Over a group, a dragged tab joins it, or splits off beside it in the far
 *  part of the group from the page: below in a side column, to the right at
 *  the bottom. A floating group only takes tabs in. */
export function groupZone(point: { x: number; y: number }, body: Rect, dock: Dock): 'join' | 'split' {
  if (dock === 'float') return 'join';
  return dock === 'bottom' ? point.x > body.x + body.width * (1 - SPLIT) ? 'split' : 'join' : point.y > body.y + body.height * (1 - SPLIT) ? 'split' : 'join';
}

/** Where among a strip's tabs a tab dropped at x goes: before the first tab
 *  whose middle is past it. */
export function tabIndex(x: number, tabs: { x: number; width: number }[]): number {
  const index = tabs.findIndex(tab => x < tab.x + tab.width / 2);
  return index < 0 ? tabs.length : index;
}
