import test from 'node:test';
import assert from 'node:assert/strict';
import {
  browserTab, browserTabId, chatTab, closeTab, frontTab, defaultLayout, detachTab, dockGroup, dropZone, fitFloat, groupZone, isPreview, keepTab, mergeGroup, migrateLayout, moveTab, select,
  NEW_TASK, openTab, parseLayout, resizeFloat, retainTabs, SOURCE, stripPreviews, tabIndex, TASK_SOURCE, type Layout,
} from '../src/web/panel-layout.ts';

const area = { width: 1000, height: 800 };
const tabs = (layout: Layout) => layout.groups.map(group => `${group.dock}:${group.tabs.join(',')}>${group.selected}`);

test('a dragged panel docks on the edge it is dropped near, and floats elsewhere', () => {
  assert.equal(dropZone({ x: 10, y: 400 }, area), 'left');
  assert.equal(dropZone({ x: 990, y: 400 }, area), 'right');
  assert.equal(dropZone({ x: 500, y: 790 }, area), 'bottom');
  assert.equal(dropZone({ x: 10, y: 790 }, area), 'left', 'a corner goes to the side');
  assert.equal(dropZone({ x: 500, y: 10 }, area), 'float', 'the top edge is the toolbar, not a dock');
  assert.equal(dropZone({ x: 500, y: 400 }, area), 'float');
  assert.equal(dropZone({ x: -120, y: 400 }, area), 'float', 'over the sidebar, beyond the area, it floats');
});

test('a floating panel starts at the right below the toolbar and always fits its area', () => {
  assert.deepEqual(fitFloat(undefined, area), { x: 604, y: 56, width: 380, height: 560 });
  assert.deepEqual(fitFloat({ x: 900, y: 700, width: 400, height: 300 }, area), { x: 600, y: 500, width: 400, height: 300 }, 'pushed back inside');
  assert.deepEqual(fitFloat({ x: -50, y: -20, width: 100, height: 50 }, area), { x: 0, y: 0, width: 300, height: 200 }, 'never smaller than usable');
  assert.deepEqual(fitFloat({ x: 0, y: 0, width: 4000, height: 4000 }, area), { x: 0, y: 0, width: 984, height: 784 }, 'never larger than its area');
  assert.deepEqual(fitFloat({ x: 10, y: 10, width: 500, height: 500 }, { width: 200, height: 150 }), { x: 0, y: 0, width: 300, height: 200 }, 'a tiny area keeps the minimum');
});

test('a floating panel resizes from any edge or corner, keeping the opposite side', () => {
  const start = { x: 200, y: 100, width: 400, height: 500 };
  assert.deepEqual(resizeFloat(start, 'e', 50, 0, area), { x: 200, y: 100, width: 450, height: 500 });
  assert.deepEqual(resizeFloat(start, 'w', -50, 0, area), { x: 150, y: 100, width: 450, height: 500 });
  assert.deepEqual(resizeFloat(start, 'n', 0, -40, area), { x: 200, y: 60, width: 400, height: 540 });
  assert.deepEqual(resizeFloat(start, 'se', 30, 20, area), { x: 200, y: 100, width: 430, height: 520 });
  assert.deepEqual(resizeFloat(start, 'nw', 300, 400, area), { x: 300, y: 400, width: 300, height: 200 }, 'not below the minimum size');
  assert.deepEqual(resizeFloat(start, 'w', -500, 0, area), { x: 0, y: 100, width: 600, height: 500 }, 'not past the window');
  assert.deepEqual(resizeFloat(start, 's', 0, 500, area), { x: 200, y: 100, width: 400, height: 700 }, 'not past the window');
});

test('a task started from New task opens its chat beside it, and later chats join the chats', () => {
  let layout = openTab(defaultLayout(), SOURCE);
  assert.deepEqual(tabs(layout), ['right:new,source>source']);
  layout = openTab(layout, chatTab('a'));
  assert.deepEqual(tabs(layout), ['right:new,source,chat:a>chat:a'], 'the source stays one tab away');
  layout = detachTab(layout, chatTab('a'), { dock: 'left' });
  layout = openTab(layout, chatTab('b'));
  assert.deepEqual(tabs(layout), ['right:new,source>source', 'left:chat:a,chat:b>chat:b'], 'a new chat goes where the chats are');
  assert.deepEqual(tabs(openTab(layout, SOURCE)), tabs(layout).map(group => group.startsWith('right') ? 'right:new,source>source' : group), 'an open tab only comes to the front');
});

test('a closed tab leaves its neighbour in front and an emptied group closes, but New task stays', () => {
  let layout = openTab(openTab(openTab(defaultLayout(), SOURCE), chatTab('a')), chatTab('b'));
  layout = moveTab(layout, chatTab('a'), layout.groups[0].id, 1);
  assert.deepEqual(tabs(layout), ['right:new,chat:a,source,chat:b>chat:a']);
  assert.deepEqual(tabs(closeTab(layout, chatTab('a'))), ['right:new,source,chat:b>source']);
  assert.deepEqual(closeTab(layout, NEW_TASK), layout);
  const split = detachTab(layout, chatTab('b'), { nextTo: layout.groups[0].id });
  assert.deepEqual(tabs(split), ['right:new,chat:a,source>chat:a', 'right:chat:b>chat:b']);
  assert.deepEqual(tabs(closeTab(split, chatTab('b'))), ['right:new,chat:a,source>chat:a']);
});

test('tabs move between groups at the place they are dropped', () => {
  let layout = openTab(openTab(openTab(defaultLayout(), SOURCE), chatTab('a')), chatTab('b'));
  layout = detachTab(layout, chatTab('b'), { dock: 'bottom' });
  const [right, bottom] = layout.groups;
  assert.deepEqual(tabs(moveTab(layout, SOURCE, bottom.id, 0)), ['right:new,chat:a>chat:a', 'bottom:source,chat:b>source']);
  assert.deepEqual(tabs(moveTab(layout, NEW_TASK, right.id, 3)), ['right:source,chat:a,new>new', 'bottom:chat:b>chat:b'], 'within a group, counted as shown');
  assert.deepEqual(tabs(moveTab(layout, chatTab('b'), right.id)), ['right:new,source,chat:a,chat:b>chat:b'], 'the emptied group closes');
});

test('a group of its own never replaces the same group', () => {
  const layout = openTab(defaultLayout(), SOURCE);
  const alone = detachTab(layout, SOURCE, { dock: 'left' });
  assert.equal(detachTab(alone, SOURCE, { dock: 'left' }), alone, 'already docked there alone');
  assert.equal(detachTab(alone, SOURCE, { nextTo: alone.groups[1].id }), alone, 'beside itself');
  const floating = detachTab(layout, SOURCE, { dock: 'float', float: { x: 10, y: 20, width: 300, height: 300 } });
  assert.deepEqual(floating.groups[1], { id: floating.groups[1].id, dock: 'float', tabs: [SOURCE], selected: SOURCE, float: { x: 10, y: 20, width: 300, height: 300 } });
  assert.equal(detachTab(floating, SOURCE, { nextTo: floating.groups[1].id }), floating);
  assert.equal(detachTab(layout, SOURCE, { nextTo: layout.groups[0].id }).groups.length, 2, 'beside a floating group, it docks on the right');
});

test('groups dock elsewhere and join others', () => {
  let layout = openTab(openTab(defaultLayout(), SOURCE), chatTab('a'));
  layout = detachTab(layout, chatTab('a'), { nextTo: layout.groups[0].id });
  assert.equal(dockGroup(layout, layout.groups[1].id, 'right'), layout, 'docked on its own side, as back from filling the window, it stays beside the others');
  layout = dockGroup(layout, layout.groups[1].id, 'float', { x: 1, y: 2, width: 300, height: 400 });
  assert.equal(layout.groups[1].dock, 'float');
  assert.deepEqual(tabs(mergeGroup(layout, layout.groups[1].id)), ['right:new,source,chat:a>chat:a']);
  assert.deepEqual(tabs(dockGroup(layout, layout.groups[1].id, 'right')), ['right:new,source,chat:a>chat:a'], 'docked where a group is, its tabs join it');
  assert.deepEqual(tabs(dockGroup(layout, layout.groups[1].id, 'right', undefined, [layout.groups[0].id])), ['right:new,source>source', 'right:chat:a>chat:a'],
    'a group in a window of its own is not on that side, so the docked group stays apart from it');
  assert.deepEqual(tabs(dockGroup(layout, layout.groups[1].id, 'left')), ['right:new,source>source', 'left:chat:a>chat:a']);
  assert.deepEqual(tabs(mergeGroup(layout, layout.groups[0].id)), ['float:chat:a,new,source>source'], 'the first group joins the next one');
});

test('chats of deleted tasks are dropped', () => {
  const layout = openTab(openTab(defaultLayout(), chatTab('a')), chatTab('b'));
  assert.deepEqual(tabs(retainTabs(layout, tab => tab !== chatTab('a'))), ['right:new,chat:b>chat:b']);
  assert.equal(retainTabs(layout, () => true), layout);
});

test('browser tabs open as top-level tabs and later browser tabs join the browser group', () => {
  assert.equal(browserTab('tab-1'), 'browser:tab-1');
  assert.equal(browserTabId('browser:tab-1'), 'tab-1');
  assert.equal(browserTabId('chat:1'), null);

  let layout = openTab(defaultLayout(), browserTab('t1'));
  assert.deepEqual(tabs(layout), ['right:new,browser:t1>browser:t1']);
  layout = detachTab(layout, browserTab('t1'), { dock: 'left' });
  layout = openTab(layout, browserTab('t2'));
  assert.deepEqual(tabs(layout), ['right:new>new', 'left:browser:t1,browser:t2>browser:t2'], 'later browser tabs join the detached browser group');
  layout = openTab(layout, browserTab('t3'), false);
  assert.deepEqual(tabs(layout), ['right:new>new', 'left:browser:t1,browser:t2,browser:t3>browser:t2'], 'background browser tab leaves current tab in front');
  assert.deepEqual(tabs(closeTab(layout, browserTab('t2'))), ['right:new>new', 'left:browser:t1,browser:t3>browser:t3']);
});

test('a saved layout is checked, and the panel saved before tab groups keeps its place', () => {
  assert.equal(parseLayout('not json'), null);
  assert.equal(parseLayout(null), null);
  const saved = parseLayout(JSON.stringify({ groups: [
    { id: 'g1', dock: 'left', tabs: ['source', 'source', 7], selected: 'gone' },
    { id: 'g1', dock: 'right', tabs: ['chat:a'] },
    { id: 'g2', dock: 'sideways', tabs: ['chat:b'] },
    { id: 'g3', dock: 'float', tabs: ['chat:c'], selected: 'chat:c', float: { x: 1, y: 2, width: 3 } },
  ], sizes: { left: 420, right: -1, bottom: 'tall' }, hidden: true }));
  assert.deepEqual(saved, { groups: [
    { id: 'g1', dock: 'left', tabs: ['new', 'source'], selected: 'source' },
    { id: 'g3', dock: 'float', tabs: ['chat:c'], selected: 'chat:c' },
  ], sizes: { left: 420, right: undefined, bottom: undefined }, hidden: true });
  assert.deepEqual(migrateLayout(null, null, false), defaultLayout());
  assert.deepEqual(migrateLayout(JSON.stringify({ dock: 'left', height: 260, float: { x: 5, y: 6, width: 400, height: 500 } }), '380', true), {
    groups: [{ id: 'g1', dock: 'left', tabs: ['new'], selected: 'new', float: { x: 5, y: 6, width: 400, height: 500 } }],
    sizes: { bottom: 260, left: 380 }, hidden: true,
  });
});

test('a tab dragged over a group joins it, or splits off on its far side', () => {
  const body = { x: 0, y: 0, width: 300, height: 600 };
  assert.equal(groupZone({ x: 150, y: 200 }, body, 'right'), 'join');
  assert.equal(groupZone({ x: 150, y: 500 }, body, 'left'), 'split');
  assert.equal(groupZone({ x: 280, y: 100 }, { x: 0, y: 0, width: 300, height: 200 }, 'bottom'), 'split');
  assert.equal(groupZone({ x: 150, y: 590 }, body, 'float'), 'join');
  const strip = [{ x: 0, width: 80 }, { x: 80, width: 100 }];
  assert.equal(tabIndex(10, strip), 0);
  assert.equal(tabIndex(60, strip), 1);
  assert.equal(tabIndex(400, strip), 2);
});

test('a tab added behind leaves its group as it was', () => {
  const layout = openTab(defaultLayout(), SOURCE);
  assert.deepEqual(tabs(openTab(layout, chatTab('a'), false)), ['right:new,source,chat:a>source']);
  assert.equal(openTab(layout, SOURCE, false), layout);
});

test('each chat opened has a tab of its own, after the others', () => {
  let layout = openTab(openTab(defaultLayout(), SOURCE), chatTab('a'));
  layout = openTab(layout, chatTab('b'));
  assert.deepEqual(tabs(layout), ['right:new,source,chat:a,chat:b>chat:b']);
  assert.deepEqual(tabs(openTab(layout, chatTab('a'))), ['right:new,source,chat:a,chat:b>chat:a'], 'an open chat only comes forward');
});

test('a group shows its tab in front while open, else its nearest open neighbour', () => {
  const group = { id: 'g1', dock: 'right' as const, tabs: [NEW_TASK, chatTab('a'), TASK_SOURCE, chatTab('b')], selected: TASK_SOURCE };
  assert.equal(frontTab(group, () => true), TASK_SOURCE);
  assert.equal(frontTab(group, tab => tab !== TASK_SOURCE), chatTab('a'), 'a closed editor leaves the tab before it in front');
  assert.equal(frontTab(group, tab => tab === chatTab('b')), chatTab('b'));
  assert.equal(frontTab(group, () => false), undefined);
});

test('preview tabs reuse one slot until kept, moved, or detached', () => {
  let layout = openTab(defaultLayout(), chatTab('a'), { preview: true });
  assert.deepEqual(tabs(layout), ['right:new,chat:a>chat:a']);
  assert.equal(isPreview(layout, chatTab('a')), true);

  layout = openTab(layout, SOURCE);
  assert.deepEqual(tabs(layout), ['right:new,chat:a,source>source']);
  assert.equal(isPreview(layout, chatTab('a')), true);
  assert.equal(isPreview(layout, SOURCE), false);

  layout = openTab(layout, chatTab('b'), { preview: true });
  assert.deepEqual(tabs(layout), ['right:new,chat:b,source>chat:b']);
  assert.equal(isPreview(layout, chatTab('b')), true);

  layout = keepTab(layout, chatTab('b'));
  assert.equal(isPreview(layout, chatTab('b')), false);
  assert.equal(keepTab(layout, chatTab('b')), layout, 'already kept returns the same layout');

  layout = openTab(layout, chatTab('c'), { preview: true });
  assert.deepEqual(tabs(layout), ['right:new,chat:b,source,chat:c>chat:c']);
  assert.equal(isPreview(layout, chatTab('c')), true);

  layout = openTab(layout, chatTab('b'), { preview: true });
  assert.deepEqual(tabs(layout), ['right:new,chat:b,source,chat:c>chat:b']);
  assert.equal(isPreview(layout, chatTab('b')), false);
  assert.equal(isPreview(layout, chatTab('c')), true);

  const reordered = moveTab(layout, chatTab('c'), layout.groups[0].id, 1);
  assert.equal(isPreview(reordered, chatTab('c')), false);
  assert.deepEqual(tabs(reordered), ['right:new,chat:c,chat:b,source>chat:c']);

  const detached = detachTab(layout, chatTab('c'), { dock: 'left' });
  assert.equal(isPreview(detached, chatTab('c')), false);
  assert.deepEqual(tabs(detached), ['right:new,chat:b,source>chat:b', 'left:chat:c>chat:c']);

  const promoted = openTab(layout, chatTab('c'));
  assert.equal(isPreview(promoted, chatTab('c')), false);
  assert.deepEqual(tabs(promoted), ['right:new,chat:b,source,chat:c>chat:c']);
});

test('stripPreviews drops temporary preview tabs before saving while keeping promoted tabs', () => {
  let layout = openTab(defaultLayout(), chatTab('a'), { preview: true });
  layout = keepTab(layout, chatTab('a'));
  layout = openTab(layout, chatTab('b'), { preview: true });
  assert.deepEqual(tabs(stripPreviews(layout)), ['right:new,chat:a>chat:a']);
  const kept = keepTab(layout, chatTab('b'));
  assert.equal(stripPreviews(kept), kept);

  const onlyPreview = openTab(defaultLayout(), chatTab('a'), { preview: true });
  assert.deepEqual(tabs(stripPreviews(onlyPreview)), ['right:new>new']);

  const parsed = parseLayout(JSON.stringify({
    groups: [
      { id: 'g1', dock: 'right', tabs: ['new', 'chat:a'], selected: 'chat:a', preview: 'chat:a' },
      { id: 'g2', dock: 'left', tabs: ['chat:b'], selected: 'chat:b', preview: 'gone' },
    ],
    sizes: {},
  }));
  assert.equal(parsed?.groups[0].preview, 'chat:a');
  assert.equal(parsed?.groups[1].preview, undefined);

  // parseLayout / normalize enforce at most one preview across groups and reject NEW_TASK as preview.
  const multi = parseLayout(JSON.stringify({
    groups: [
      { id: 'g1', dock: 'right', tabs: ['new', 'chat:a'], selected: 'chat:a', preview: 'new' },
      { id: 'g2', dock: 'left', tabs: ['chat:b'], selected: 'chat:b', preview: 'chat:b' },
      { id: 'g3', dock: 'bottom', tabs: ['chat:c'], selected: 'chat:c', preview: 'chat:c' },
    ],
    sizes: {},
  }));
  assert.equal(multi?.groups[0].preview, undefined);
  assert.equal(multi?.groups[1].preview, 'chat:b');
  assert.equal(multi?.groups[2].preview, undefined, 'only one preview survives across groups');

  // stripPreviews drops a second group when its sole tab was a preview.
  const solePreviewGroup: Layout = {
    groups: [
      { id: 'g1', dock: 'right', tabs: [NEW_TASK], selected: NEW_TASK },
      { id: 'g2', dock: 'left', tabs: [chatTab('b')], selected: chatTab('b'), preview: chatTab('b') },
    ],
    sizes: {},
  };
  assert.deepEqual(tabs(stripPreviews(solePreviewGroup)), ['right:new>new']);
});

test('preview invariants hold across multi-paper visibility, background opens, close, retain, and merge', () => {
  // Hidden preview tab from Paper 1 in a left group never hijacks Paper 2's placement.
  const paper1: Layout = {
    groups: [
      { id: 'g1', dock: 'right', tabs: [NEW_TASK], selected: NEW_TASK },
      { id: 'g2', dock: 'left', tabs: [chatTab('p1-kept'), chatTab('p1-prev')], selected: chatTab('p1-prev'), preview: chatTab('p1-prev') },
    ],
    sizes: {},
  };
  const paper2Visible = (tab: string) => tab === NEW_TASK || tab.startsWith('chat:p2');
  const opened = openTab(paper1, chatTab('p2-a'), { preview: true, visible: paper2Visible });
  assert.deepEqual(tabs(opened), ['right:new,chat:p2-a>chat:p2-a', 'left:chat:p1-kept>chat:p1-kept']);
  assert.equal(isPreview(opened, chatTab('p2-a')), true);
  assert.equal(isPreview(opened, chatTab('p1-prev')), false);

  // NEW_TASK can never become a preview tab; background preview replacement preserves selection when unselected.
  let layout = openTab(defaultLayout(), NEW_TASK, { preview: true });
  assert.equal(isPreview(layout, NEW_TASK), false);
  layout = openTab(openTab(defaultLayout(), chatTab('a'), { preview: true }), SOURCE);
  assert.deepEqual(tabs(openTab(layout, chatTab('b'), { front: false, preview: true })), ['right:new,chat:b,source>source']);
  assert.equal(isPreview(openTab(layout, chatTab('b'), { front: false, preview: true }), chatTab('b')), true);

  // closeTab, retainTabs, and mergeGroup clear or preserve preview cleanly.
  assert.equal(closeTab(layout, chatTab('a')).groups[0].preview, undefined);
  assert.equal(retainTabs(layout, tab => tab !== chatTab('a')).groups[0].preview, undefined);
  const split = detachTab(layout, SOURCE, { dock: 'left' });
  const merged = mergeGroup(split, split.groups[1].id, split.groups[0].id);
  assert.equal(merged.groups[0].preview, chatTab('a'));
});
