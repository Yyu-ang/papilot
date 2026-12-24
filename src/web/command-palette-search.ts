// Pure search, ranking, shortcut-parsing, and view-filtering logic for the
// global Command Palette, modeled on T3 Code's paletteSearch + CommandPalette.logic.

import type { ReactNode } from 'react';

export interface CommandPaletteItemBase {
  readonly kind: 'action' | 'submenu';
  readonly value: string;
  readonly searchTerms: readonly string[];
  readonly title: ReactNode;
  /** Plain-text title for search when `title` is styled ReactNode. */
  readonly searchTitle?: string;
  readonly description?: ReactNode;
  /** Keep long descriptions (e.g. file paths) on a second line. */
  readonly descriptionBelow?: boolean;
  readonly timestamp?: string;
  readonly icon: ReactNode;
  readonly disabled?: boolean;
  readonly titleLeadingContent?: ReactNode;
  readonly titleTrailingContent?: ReactNode;
  readonly shortcut?: string;
  readonly secondary?: boolean;
}

export interface CommandPaletteActionItem extends CommandPaletteItemBase {
  readonly kind: 'action';
  readonly keepOpen?: boolean;
  readonly run: () => void | Promise<void>;
}

export interface CommandPaletteGroup {
  readonly value: string;
  readonly label: string;
  readonly items: readonly CommandPaletteEntry[];
}

export interface CommandPaletteSubmenuItem extends CommandPaletteItemBase {
  readonly kind: 'submenu';
  readonly placeholder?: string;
  /** Skip flattening children into Suggestions when another group already searches them. */
  readonly excludeFromNestedSearch?: boolean;
  readonly groups: readonly CommandPaletteGroup[];
}

export type CommandPaletteEntry = CommandPaletteActionItem | CommandPaletteSubmenuItem;

export interface CommandPaletteView {
  readonly value: string;
  readonly title: string;
  readonly placeholder?: string;
  readonly groups: readonly CommandPaletteGroup[];
}

export interface CommandPaletteShortcutEvent {
  readonly key: string;
  readonly code?: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly isComposing?: boolean;
  readonly keyCode?: number;
}

const COMBINING_MARKS = /\p{M}/gu;
const ALPHANUMERIC = /[\p{L}\p{N}]/u;
const LOWERCASE = /\p{Ll}/u;
const UPPERCASE = /\p{Lu}/u;
const DIGIT = /\p{N}/u;
const QUOTE_OR_SPACE = /["'`“”‘’\s]/;

const STROKE_LETTERS: Readonly<Record<string, string>> = {
  ł: 'l',
  ø: 'o',
  đ: 'd',
  ð: 'd',
  ħ: 'h',
  ı: 'i',
};

interface SearchField {
  readonly text: string;
  readonly wordStarts: Uint8Array;
}

const fieldCache = new Map<string, SearchField>();
const FIELD_CACHE_LIMIT = 4_000;

function isCjk(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  return (
    (code >= 0x3040 && code <= 0x30ff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xac00 && code <= 0xd7af)
  );
}

function foldChar(character: string): string {
  return character
    .normalize('NFKD')
    .replace(COMBINING_MARKS, '')
    .toLowerCase()
    .replace('ς', 'σ')
    .replace(/[‘’]/, "'")
    .replace(/[łøđðħı]/, letter => STROKE_LETTERS[letter] ?? letter);
}

function foldText(text: string): string {
  return text
    .replace(/[\u0080-\uffff]/g, character => {
      const folded = foldChar(character);
      return folded.length === 1 ? folded : character;
    })
    .toLowerCase();
}

function buildSearchField(source: string): SearchField {
  const cached = fieldCache.get(source);
  if (cached) return cached;
  if (fieldCache.size >= FIELD_CACHE_LIMIT) {
    const oldest = fieldCache.keys().next().value;
    if (oldest !== undefined) fieldCache.delete(oldest);
  }
  const wordStarts = new Uint8Array(source.length);
  if (!/['\u0080-\uffff]/.test(source)) {
    const words = /[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z]+|[A-Z]+|[0-9]+/g;
    for (let match = words.exec(source); match; match = words.exec(source)) {
      wordStarts[match.index] = 1;
    }
    const field = { text: source.toLowerCase(), wordStarts };
    fieldCache.set(source, field);
    return field;
  }
  const chars = Array.from(source);
  let previous = '';
  let index = 0;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    const next = chars[i + 1] ?? '';
    const isStart =
      ALPHANUMERIC.test(ch) &&
      (previous === '' ||
        !ALPHANUMERIC.test(previous) ||
        (LOWERCASE.test(previous) && UPPERCASE.test(ch)) ||
        (UPPERCASE.test(previous) && UPPERCASE.test(ch) && LOWERCASE.test(next)) ||
        DIGIT.test(previous) !== DIGIT.test(ch) ||
        isCjk(ch));
    if (isStart && index < wordStarts.length) wordStarts[index] = 1;
    previous = ch;
    index += ch.length;
  }
  const field = { text: foldText(source), wordStarts };
  fieldCache.set(source, field);
  return field;
}

export function foldPaletteQuery(query: string): string {
  let start = 0;
  let end = query.length;
  while (start < end && QUOTE_OR_SPACE.test(query[start]!)) start++;
  while (end > start && QUOTE_OR_SPACE.test(query[end - 1]!)) end--;
  return foldText(query.slice(start, end).normalize('NFC'))
    .split(/\s+/)
    .filter(Boolean)
    .join(' ');
}

function scoreSingleToken(field: SearchField, token: string): number {
  if (!token) return 0;
  const { text, wordStarts } = field;
  if (text === token) return 1000;
  if (text.startsWith(token)) return 820 - Math.min(80, text.length - token.length);

  // Word-start prefix match (highest priority after exact/prefix).
  let searchFrom = 0;
  while (searchFrom < text.length) {
    const idx = text.indexOf(token, searchFrom);
    if (idx < 0) break;
    if (wordStarts[idx] === 1) {
      return 680 - Math.min(80, idx);
    }
    searchFrom = idx + 1;
  }

  // Contiguous substring match.
  const subIdx = text.indexOf(token);
  if (subIdx >= 0) {
    return 500 - Math.min(100, subIdx);
  }

  // Acronym / ordered subsequence match (e.g. "ct" -> "Change theme").
  // Try preferring word starts first; if that overshoots, fall back to plain earliest subsequence.
  const scanSubsequence = (preferWordStarts: boolean): number => {
    let cursor = 0;
    let wordHits = 0;
    let gapPenalty = 0;
    let firstHit = -1;
    for (let i = 0; i < token.length; i++) {
      const ch = token[i]!;
      let found = -1;
      if (preferWordStarts) {
        for (let pos = cursor; pos < text.length; pos++) {
          if (text[pos] === ch && wordStarts[pos] === 1) {
            found = pos;
            break;
          }
        }
      }
      if (found < 0) {
        found = text.indexOf(ch, cursor);
      }
      if (found < 0) return -1;
      if (firstHit < 0) firstHit = found;
      else gapPenalty += Math.min(12, found - cursor);
      if (wordStarts[found] === 1) wordHits += 1;
      cursor = found + 1;
    }
    const allWordStarts = wordHits === token.length;
    return (allWordStarts ? 420 : 240) + wordHits * 20 - gapPenalty - Math.min(40, firstHit);
  };

  const preferred = scanSubsequence(true);
  return preferred >= 0 ? preferred : scanSubsequence(false);
}

/** Score a candidate string against a normalized query; returns -1 when it does not match. */
export function scoreSearchTerm(candidate: string, normalizedQuery: string): number {
  if (!normalizedQuery) return 1;
  const field = buildSearchField(candidate);
  if (field.text === normalizedQuery) return 1200;
  if (field.text.startsWith(normalizedQuery)) {
    return 950 - Math.min(80, field.text.length - normalizedQuery.length);
  }

  const tokens = normalizedQuery.split(' ');
  if (tokens.length === 1) {
    return scoreSingleToken(field, tokens[0]!);
  }

  // Exact phrase match inside the field beats scattered multi-token matches.
  const phraseIdx = field.text.indexOf(normalizedQuery);
  if (phraseIdx >= 0) {
    return (field.wordStarts[phraseIdx] === 1 ? 840 : 720) - Math.min(80, phraseIdx);
  }

  let total = 0;
  for (const token of tokens) {
    const s = scoreSingleToken(field, token);
    if (s < 0) return -1;
    total += s;
  }
  return Math.round(total / tokens.length);
}

export function itemPlainTitle(item: CommandPaletteItemBase): string {
  if (typeof item.title === 'string') return item.title;
  return item.searchTitle ?? '';
}

export function scorePaletteItem(item: CommandPaletteEntry, normalizedQuery: string): number {
  if (!normalizedQuery) return 1;
  const title = itemPlainTitle(item);
  const titleScore = title ? scoreSearchTerm(title, normalizedQuery) : -1;
  // Visible title matches always outrank hidden keyword matches.
  let best = titleScore >= 0 ? titleScore + 400 : -1;

  for (const term of item.searchTerms) {
    if (!term || term === title) continue;
    const score = scoreSearchTerm(term, normalizedQuery);
    if (score >= 0) {
      const capped = Math.min(score, 900);
      if (capped > best) best = capped;
    }
  }

  // Multi-word queries can also span title + searchTerms (e.g. "theme rose" or "settings zotero").
  if (best < 0 && normalizedQuery.includes(' ')) {
    const tokens = normalizedQuery.split(' ');
    const fields = [title, ...item.searchTerms].filter(Boolean).map(buildSearchField);
    let total = 0;
    for (const token of tokens) {
      let tokenBest = -1;
      for (let i = 0; i < fields.length; i++) {
        const raw = scoreSingleToken(fields[i]!, token);
        if (raw >= 0) {
          const s = raw + (i === 0 ? 60 : 0);
          if (s > tokenBest) tokenBest = s;
        }
      }
      if (tokenBest < 0) return -1;
      total += tokenBest;
    }
    best = Math.round(total / tokens.length) - 40;
  }

  if (best >= 0 && item.secondary) best -= 90;
  return best;
}

/** Flatten submenu children into searchable root rows, e.g. "Change theme: Rose". */
export function buildNestedSearchItems(
  items: readonly CommandPaletteEntry[],
  rawQuery: string,
): CommandPaletteActionItem[] {
  const foldedQuery = foldPaletteQuery(rawQuery);
  if (!foldedQuery) return [];
  const topLevelTitles = new Set(items.map(itemPlainTitle).filter(Boolean));
  return items.flatMap(parent => {
    if (parent.kind !== 'submenu' || parent.excludeFromNestedSearch) return [];
    const parentTitle = itemPlainTitle(parent);
    if (!parentTitle) return [];
    const stem = parentTitle.replace(/(\.\.\.|…)$/u, '');
    // Querying just the submenu name ("change theme") wants the submenu row itself.
    if (foldPaletteQuery(stem).startsWith(foldedQuery)) return [];
    const prefix = stem === parentTitle ? `${stem}: ` : `${stem.trimEnd()} `;
    return parent.groups.flatMap(group =>
      group.items.flatMap(child => {
        if (child.kind !== 'action' || child.disabled) return [];
        const childTitle = itemPlainTitle(child);
        if (!childTitle) return [];
        const title = `${prefix}${childTitle}`;
        if (topLevelTitles.has(title)) return [];
        return [{
          ...child,
          value: `nested:${parent.value}:${child.value}`,
          title,
          searchTitle: title,
          searchTerms: [title, childTitle, ...child.searchTerms],
          secondary: true,
        }];
      }),
    );
  });
}

export interface FilterCommandPaletteInput {
  readonly activeGroups: readonly CommandPaletteGroup[];
  readonly rootGroups: readonly CommandPaletteGroup[];
  readonly query: string;
  readonly isInSubmenu: boolean;
  readonly suggestionsLabel: string;
  readonly searchOnlyGroups?: readonly CommandPaletteGroup[];
  readonly maxPerSearchGroup?: number;
}

export function filterCommandPaletteGroups(input: FilterCommandPaletteInput): CommandPaletteGroup[] {
  const { activeGroups, rootGroups, query, isInSubmenu, suggestionsLabel } = input;
  const isActionsOnly = query.startsWith('>');
  const searchQuery = isActionsOnly ? query.slice(1) : query;
  const normalizedQuery = foldPaletteQuery(searchQuery);

  // Inside a submenu: keep search cleanly scoped to the submenu's own items.
  if (isInSubmenu) {
    const subQuery = foldPaletteQuery(query);
    if (!subQuery) return [...activeGroups];
    return rankGroups(activeGroups, subQuery);
  }

  if (!normalizedQuery) {
    if (isActionsOnly) {
      return activeGroups.filter(group => group.value === 'actions');
    }
    return [...activeGroups];
  }

  let candidateGroups: CommandPaletteGroup[] = isActionsOnly
    ? activeGroups.filter(group => group.value === 'actions')
    : activeGroups.filter(group => group.value !== 'recent-tasks');

  const actionGroup = rootGroups.find(group => group.value === 'actions');
  const nestedItems = actionGroup ? buildNestedSearchItems(actionGroup.items, searchQuery) : [];
  if (nestedItems.length > 0) {
    candidateGroups = [
      ...candidateGroups,
      { value: 'nested-search', label: suggestionsLabel, items: nestedItems },
    ];
  }
  if (!isActionsOnly && input.searchOnlyGroups) {
    for (const extra of input.searchOnlyGroups) {
      if (extra.items.length > 0) candidateGroups = [...candidateGroups, extra];
    }
  }

  return rankGroups(candidateGroups, normalizedQuery, input.maxPerSearchGroup);
}

function rankGroups(
  groups: readonly CommandPaletteGroup[],
  normalizedQuery: string,
  maxPerSearchGroup = 10,
): CommandPaletteGroup[] {
  const scoredGroups: { group: CommandPaletteGroup; topScore: number; order: number; items: CommandPaletteEntry[] }[] = [];

  groups.forEach((group, order) => {
    const scoredItems: { item: CommandPaletteEntry; score: number; index: number }[] = [];
    group.items.forEach((item, index) => {
      const score = scorePaletteItem(item, normalizedQuery);
      if (score >= 0) scoredItems.push({ item, score, index });
    });
    if (scoredItems.length === 0) return;
    scoredItems.sort((a, b) => {
      const secDiff = Number(Boolean(a.item.secondary)) - Number(Boolean(b.item.secondary));
      if (secDiff !== 0) return secDiff;
      if (b.score !== a.score) return b.score - a.score;
      return a.index - b.index;
    });
    const limit = group.value === 'actions' ? scoredItems.length : Math.min(scoredItems.length, maxPerSearchGroup);
    const items = scoredItems.slice(0, limit).map(entry => entry.item);
    scoredGroups.push({
      group,
      topScore: scoredItems[0]!.score,
      order,
      items,
    });
  });

  scoredGroups.sort((a, b) => {
    // Only reorder groups when one clearly outranks another (e.g. exact/prefix match vs fuzzy).
    const bucketA = Math.floor(a.topScore / 200);
    const bucketB = Math.floor(b.topScore / 200);
    if (bucketB !== bucketA) return bucketB - bucketA;
    return a.order - b.order;
  });

  return scoredGroups.map(({ group, items }) => ({ ...group, items }));
}

/** Split a shortcut string like "⌘⇧M" or "Ctrl+Shift+M" into individual keycap labels (matching T3 CommandShortcut). */
export function splitShortcutKeys(shortcut: string): string[] {
  return shortcut.split(/\+(?!$)|(?<=[⌃⌥⇧⌘])/).filter(Boolean);
}

export function isApplePlatform(): boolean {
  if (typeof window !== 'undefined' && window.papilotDesktop?.platform) {
    return window.papilotDesktop.platform === 'darwin';
  }
  if (typeof navigator === 'undefined') return false;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
}

export function commandPaletteShortcutLabel(apple = isApplePlatform()): string {
  return apple ? '⌘K' : 'Ctrl+K';
}

export function isCommandPaletteToggleKey(
  event: CommandPaletteShortcutEvent,
  apple = isApplePlatform(),
): boolean {
  if (event.isComposing || event.keyCode === 229) return false;
  if (event.altKey || event.shiftKey) return false;
  const mod = apple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!mod) return false;
  return event.key.toLowerCase() === 'k' || event.code === 'KeyK';
}

export function flattenSelectableItems(groups: readonly CommandPaletteGroup[]): CommandPaletteEntry[] {
  const result: CommandPaletteEntry[] = [];
  for (const group of groups) {
    for (const item of group.items) {
      if (!item.disabled) result.push(item);
    }
  }
  return result;
}
