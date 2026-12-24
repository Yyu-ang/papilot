import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildNestedSearchItems,
  commandPaletteShortcutLabel,
  filterCommandPaletteGroups,
  flattenSelectableItems,
  foldPaletteQuery,
  isCommandPaletteToggleKey,
  scoreSearchTerm,
  splitShortcutKeys,
  type CommandPaletteActionItem,
  type CommandPaletteGroup,
  type CommandPaletteSubmenuItem,
} from '../src/web/command-palette-search.ts';

function action(
  value: string,
  title: string,
  searchTerms: string[] = [],
  extra: Partial<CommandPaletteActionItem> = {},
): CommandPaletteActionItem {
  return {
    kind: 'action',
    value,
    title,
    searchTerms,
    icon: null,
    run: () => undefined,
    ...extra,
  };
}

function submenu(
  value: string,
  title: string,
  groups: CommandPaletteGroup[],
  searchTerms: string[] = [],
): CommandPaletteSubmenuItem {
  return {
    kind: 'submenu',
    value,
    title,
    searchTerms,
    icon: null,
    groups,
  };
}

test('foldPaletteQuery normalizes case, accents, quotes, and whitespace', () => {
  assert.equal(foldPaletteQuery('  "Change   Theme"  '), 'change theme');
  assert.equal(foldPaletteQuery('Café  Résumé'), 'cafe resume');
  assert.equal(foldPaletteQuery('  切换主题  '), '切换主题');
});

test('scoreSearchTerm ranks exact > prefix > word-start > acronym > substring', () => {
  const exact = scoreSearchTerm('Compile', 'compile');
  const prefix = scoreSearchTerm('Compile manuscript', 'compile');
  const wordStart = scoreSearchTerm('Quick compile', 'compile');
  const substring = scoreSearchTerm('Recompile', 'compile');
  const acronym = scoreSearchTerm('Change theme', 'ct');

  assert.ok(exact > prefix);
  assert.ok(prefix > wordStart);
  assert.ok(wordStart > substring);
  assert.ok(acronym > 0);
  assert.ok(scoreSearchTerm('latex tool', 'tx') > 0, 'subsequence fallback should match "tx" in "latex tool"');
  assert.equal(scoreSearchTerm('Settings', 'xyz'), -1);
});

test('scoreSearchTerm matches CJK characters cleanly', () => {
  assert.ok(scoreSearchTerm('切换主题', '主题') > 0);
  assert.ok(scoreSearchTerm('编译稿件', '编译') > 0);
});

test('splitShortcutKeys splits both macOS glyph chords and Ctrl+ chords', () => {
  assert.deepEqual(splitShortcutKeys('⌘K'), ['⌘', 'K']);
  assert.deepEqual(splitShortcutKeys('⌘⇧M'), ['⌘', '⇧', 'M']);
  assert.deepEqual(splitShortcutKeys('Ctrl+Shift+M'), ['Ctrl', 'Shift', 'M']);
  assert.deepEqual(splitShortcutKeys('Ctrl+`'), ['Ctrl', '`']);
  assert.deepEqual(splitShortcutKeys('⌘+'), ['⌘', '+']);
});

test('isCommandPaletteToggleKey matches Cmd+K on Apple and Ctrl+K elsewhere while ignoring IME', () => {
  assert.equal(
    isCommandPaletteToggleKey({ key: 'k', code: 'KeyK', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false }, true),
    true,
  );
  assert.equal(
    isCommandPaletteToggleKey({ key: 'k', code: 'KeyK', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false }, true),
    false,
  );
  assert.equal(
    isCommandPaletteToggleKey({ key: 'k', code: 'KeyK', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false }, false),
    true,
  );
  assert.equal(
    isCommandPaletteToggleKey({ key: 'k', code: 'KeyK', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, isComposing: true }, true),
    false,
  );
  assert.equal(commandPaletteShortcutLabel(true), '⌘K');
  assert.equal(commandPaletteShortcutLabel(false), 'Ctrl+K');
});

test('filterCommandPaletteGroups supports > actions-only mode, nested submenu search, and submenu fallback', () => {
  const themeSubmenu = submenu(
    'action:change-theme',
    'Change theme',
    [{
      value: 'themes',
      label: 'Change theme',
      items: [
        action('theme:rose', 'Rose', ['rose', 'magenta']),
        action('theme:grove', 'Grove', ['grove', 'green']),
      ],
    }],
    ['appearance', 'colors'],
  );

  const rootGroups: CommandPaletteGroup[] = [
    {
      value: 'actions',
      label: 'Actions',
      items: [
        action('action:compile', 'Compile manuscript', ['build', 'latex']),
        themeSubmenu,
      ],
    },
    {
      value: 'recent-tasks',
      label: 'Recent tasks',
      items: [action('task:1', 'Polish introduction', ['intro'])],
    },
  ];

  const searchOnlyGroups: CommandPaletteGroup[] = [
    {
      value: 'tasks-search',
      label: 'Tasks',
      items: [
        action('task:1', 'Polish introduction', ['intro']),
        action('task:2', 'Fix figure 3 caption', ['figure']),
      ],
    },
    {
      value: 'settings-search',
      label: 'Settings',
      items: [action('setting:library', 'Library', ['zotero', 'openalex'])],
    },
  ];

  // Empty root shows actions + recent-tasks, hides search-only settings.
  const atRest = filterCommandPaletteGroups({
    activeGroups: rootGroups,
    rootGroups,
    query: '',
    isInSubmenu: false,
    suggestionsLabel: 'Suggestions',
    searchOnlyGroups,
  });
  assert.deepEqual(atRest.map(g => g.value), ['actions', 'recent-tasks']);

  // ">" filters strictly to actions group.
  const actionsOnly = filterCommandPaletteGroups({
    activeGroups: rootGroups,
    rootGroups,
    query: '>',
    isInSubmenu: false,
    suggestionsLabel: 'Suggestions',
    searchOnlyGroups,
  });
  assert.deepEqual(actionsOnly.map(g => g.value), ['actions']);

  // Searching "rose" at root surfaces nested submenu item "Change theme: Rose".
  const nested = filterCommandPaletteGroups({
    activeGroups: rootGroups,
    rootGroups,
    query: 'rose',
    isInSubmenu: false,
    suggestionsLabel: 'Suggestions',
    searchOnlyGroups,
  });
  assert.equal(nested.some(g => g.items.some(item => item.title === 'Change theme: Rose')), true);

  // Searching "zotero" surfaces the Library settings entry.
  const settingsHit = filterCommandPaletteGroups({
    activeGroups: rootGroups,
    rootGroups,
    query: 'zotero',
    isInSubmenu: false,
    suggestionsLabel: 'Suggestions',
    searchOnlyGroups,
  });
  assert.equal(settingsHit[0]?.value, 'settings-search');
  assert.equal(settingsHit[0]?.items[0]?.value, 'setting:library');

  // Inside theme submenu, search stays cleanly scoped to the submenu.
  const scopedEmpty = filterCommandPaletteGroups({
    activeGroups: themeSubmenu.groups,
    rootGroups,
    query: 'compile',
    isInSubmenu: true,
    suggestionsLabel: 'Suggestions',
    searchOnlyGroups,
  });
  assert.equal(scopedEmpty.length, 0);

  // Multi-word non-matching query must return empty (never match everything).
  const multiWordMiss = filterCommandPaletteGroups({
    activeGroups: rootGroups,
    rootGroups,
    query: 'zzzzz yyyyy',
    isInSubmenu: false,
    suggestionsLabel: 'Suggestions',
    searchOnlyGroups,
  });
  assert.equal(multiWordMiss.length, 0);

  // ">" actions-only mode still finds nested submenu actions like ">rose".
  const actionsNested = filterCommandPaletteGroups({
    activeGroups: rootGroups,
    rootGroups,
    query: '>rose',
    isInSubmenu: false,
    suggestionsLabel: 'Suggestions',
    searchOnlyGroups,
  });
  assert.equal(actionsNested.some(g => g.items.some(item => item.title === 'Change theme: Rose')), true);

  // excludeFromNestedSearch prevents duplicate document suggestions.
  const excludedSubmenu: CommandPaletteSubmenuItem = { ...themeSubmenu, excludeFromNestedSearch: true };
  assert.equal(buildNestedSearchItems([excludedSubmenu], 'rose').length, 0);

  // buildNestedSearchItems skips children when query only names the parent submenu.
  assert.equal(buildNestedSearchItems([themeSubmenu], 'change th').length, 0);
  assert.equal(buildNestedSearchItems([themeSubmenu], 'rose').length, 2);

  // flattenSelectableItems skips disabled rows.
  const selectable = flattenSelectableItems([{
    value: 'g',
    label: 'G',
    items: [action('a', 'A'), action('b', 'B', [], { disabled: true }), action('c', 'C')],
  }]);
  assert.deepEqual(selectable.map(i => i.value), ['a', 'c']);
});
