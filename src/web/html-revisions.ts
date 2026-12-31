import {
  changePlacement,
  diffSegments,
  isBlockDeletion,
  needsSourceDiff,
  overlappingAnchorIndexes,
  rawDiffSegments,
  sourceDiffReason,
  sourceProseBlocks,
  type ChangeAnchor,
  type HtmlChangeCard,
  type ProseBlock,
  type SourceDiffReason,
} from './html-change-cards.ts';
import { elementText, normalizeSpanText } from './html-note-span.ts';

// Word-style revision display for the HTML reading comparison. A source
// change unit is still the decision unit shared with the PDF comparison; the
// display groups units that land on one passage so one edited paragraph stays
// one readable paragraph with inline marks, never a stack of fragment cards.

export type RevisionMode = 'all' | 'simple' | 'original' | 'side';
export type RevisionLayout = 'inline' | 'balloons';
export interface RevisionView {
  mode: RevisionMode;
  layout: RevisionLayout;
  sourcesExpanded: boolean;
}

export const REVISION_VIEW_STORAGE_KEY = 'papilot:html-comparison-view';
export const LONG_DELETION_CHARS = 90;

export function parseRevisionView(raw: string | null): RevisionView {
  try {
    const parsed = raw ? JSON.parse(raw) as { mode?: unknown; layout?: unknown; sourcesExpanded?: unknown } : null;
    const mode = parsed?.mode === 'simple' || parsed?.mode === 'original' || parsed?.mode === 'side' || parsed?.mode === 'all'
      ? parsed.mode : 'all';
    const layout = parsed?.layout === 'balloons' ? 'balloons' : 'inline';
    return { mode, layout, sourcesExpanded: parsed?.sourcesExpanded === true };
  } catch {
    return { mode: 'all', layout: 'inline', sourcesExpanded: false };
  }
}

export interface RevisionGroup {
  id: string;
  host: number | null;
  position: 'before' | 'after';
  mark: boolean;
  blockDeletion: boolean;
  cards: HtmlChangeCard[];
  prose: HtmlChangeCard[];
  source: HtmlChangeCard[];
}

// One display unit per edited passage: fine-grained source edits in the same
// paragraph share a host and become one group. Block deletions keep their own
// boundary group so their removed paragraph text is not spliced into a
// neighbouring paragraph.
export function groupChangeCards(cards: HtmlChangeCard[], anchors: ChangeAnchor[]): RevisionGroup[] {
  const groups = new Map<string, RevisionGroup>();
  const order: string[] = [];
  for (const card of cards) {
    const placement = changePlacement(card, anchors);
    const block = isBlockDeletion(card);
    const key = placement.host === null
      ? `none:${card.id}`
      : block
        ? `block:${placement.host}:${placement.position}:${card.id}`
        : `host:${placement.host}:${placement.position}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        id: key, host: placement.host, position: placement.position, mark: placement.mark,
        blockDeletion: block, cards: [], prose: [], source: [],
      };
      groups.set(key, group);
      order.push(key);
    }
    group.cards.push(card);
    if (card.diffReason !== undefined || (!card.proseCard && needsSourceDiff(card.before, card.after, card))) {
      group.source.push(card);
    } else group.prose.push(card);
  }
  return order.map(key => groups.get(key)!).sort((a, b) => {
    const ah = a.host ?? Number.MAX_SAFE_INTEGER, bh = b.host ?? Number.MAX_SAFE_INTEGER;
    if (ah !== bh) return ah - bh;
    if (a.position !== b.position) return a.position === 'before' ? -1 : 1;
    if (a.blockDeletion !== b.blockDeletion) return a.blockDeletion ? -1 : 1;
    return 0;
  });
}

export interface RevisionLabels {
  stage: string;
  unstage: string;
  revert: string;
  selectRevision: string;
  showChanges: string;
  hideChanges: string;
  revisionControls: string;
  deletedText: string;
  before: string;
  after: string;
  sourceChange: string;
  sourceChangeTruncated: string;
  sourceChangesSummary: (count: number) => string;
  showSourceChanges: string;
  hideSourceChanges: string;
  noPreview: string;
  previewTruncated: string;
  sourceReasons?: Record<SourceDiffReason, string>;
}

export interface PaintRevisionsOptions {
  cards: HtmlChangeCard[];
  anchors: ChangeAnchor[];
  hosts: Element[];
  mode: RevisionMode;
  layout: RevisionLayout;
  selected: string;
  expanded: ReadonlySet<string>;
  sourcesExpanded: boolean;
  disabled?: boolean;
  labels: RevisionLabels;
}

interface DocRevisionState {
  hosts: Map<Element, Node[]>;
  inserted: Element[];
  moved: { host: Element; row: Element }[];
  lastAfter: Map<Element, Element>;
}
const docStates = new WeakMap<Document, DocRevisionState>();

/** Restore every host and remove every block the previous revision paint
 *  inserted, leaving the document as the working-tree HTML delivered it. */
export function clearRevisions(doc: Document) {
  const state = docStates.get(doc);
  if (!state) return;
  for (const { host, row } of state.moved) {
    if (row.parentNode) row.parentNode.insertBefore(host, row);
  }
  for (const node of state.inserted) node.remove();
  for (const [host, original] of state.hosts) {
    host.replaceChildren(...original);
    host.classList.remove('papilot-rev-host', 'papilot-rev-hidden', 'papilot-rev-empty');
    host.removeAttribute('data-papilot-rev-group');
  }
  doc.body.classList.remove('papilot-compare-active');
  docStates.delete(doc);
}

const normalized = (text: string) => normalizeSpanText(text);
const plain = (text: string) => text.replace(/\s+/g, ' ').trim();
const looseText = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

function blockMatchesHost(hostText: string, looseHost: string, blockProse: string): boolean {
  const block = normalized(blockProse);
  if (!block) return false;
  if (hostText === block || hostText.includes(block) || block.includes(hostText)) return true;
  const looseBlock = looseText(block);
  return Boolean(looseBlock && looseHost && (looseHost.includes(looseBlock) || looseBlock.includes(looseHost)));
}

// Source units often span a whole hunk (blank lines, \input commands, a
// title and paragraph). Expand each visible prose block onto the rendered
// host it describes, so the page shows Word-style marks per passage; only
// blocks with no prose or no matching host fall back to the source panel.
function expandChangeCards(cards: HtmlChangeCard[], anchors: ChangeAnchor[], hosts: Element[]): HtmlChangeCard[] {
  const expanded: HtmlChangeCard[] = [];
  for (const card of cards) {
    if (isBlockDeletion(card)) {
      expanded.push(card);
      continue;
    }
    if (card.truncated) {
      expanded.push({ ...card, diffReason: 'truncated' });
      continue;
    }
    if (card.kind && card.kind !== 'text') {
      expanded.push({ ...card, diffReason: 'binary' });
      continue;
    }
    const overlap = overlappingAnchorIndexes(card, anchors);
    const beforeBlocks = sourceProseBlocks(card.before);
    const afterBlocks = sourceProseBlocks(card.after);
    const oldBlocks = beforeBlocks.filter(block => block.prose && !block.structural);
    const newBlocks = afterBlocks.filter(block => block.prose && !block.structural);
    if (!overlap.length) {
      expanded.push({ ...card, diffReason: sourceDiffReason(card) });
      continue;
    }
    if (!newBlocks.length) {
      let matched = false;
      for (const anchorIndex of overlap) {
        const host = hosts[anchorIndex];
        if (!host) continue;
        const hostText = normalized(elementText(host).normalized.text);
        const looseHost = looseText(hostText);
        const block = oldBlocks.find(entry => blockMatchesHost(hostText, looseHost, entry.prose));
        if (!block) continue;
        const anchor = anchors[anchorIndex]!;
        expanded.push({
          ...card, before: block.prose, after: '', lines: anchor.lines, hostIndex: anchorIndex, proseCard: true,
        });
        matched = true;
      }
      if (!matched) expanded.push({ ...card, diffReason: sourceDiffReason(card) });
      continue;
    }
    const used = new Set<ProseBlock>();
    let matched = false;
    for (const anchorIndex of overlap) {
      const anchor = anchors[anchorIndex]!;
      const host = hosts[anchorIndex];
      if (!host) continue;
      const hostText = normalized(elementText(host).normalized.text);
      const looseHost = looseText(hostText);
      const block = newBlocks.find(entry => !used.has(entry) && blockMatchesHost(hostText, looseHost, entry.prose));
      if (!block) continue;
      used.add(block);
      const newIndex = newBlocks.indexOf(block);
      let oldProse = '';
      if (oldBlocks.length) {
        if (oldBlocks.length === newBlocks.length) oldProse = oldBlocks[newIndex]!.prose;
        else if (oldBlocks.length === 1) oldProse = newIndex === 0 ? oldBlocks[0]!.prose : '';
        else {
          const oldIndex = Math.min(oldBlocks.length - 1,
            Math.round(newIndex * (oldBlocks.length - 1) / Math.max(1, newBlocks.length - 1)));
          oldProse = oldBlocks[oldIndex]!.prose;
        }
      }
      expanded.push({
        ...card, before: oldProse, after: block.prose, lines: anchor.lines, hostIndex: anchorIndex, proseCard: true,
      });
      matched = true;
    }
    if (!matched) expanded.push({ ...card, diffReason: sourceDiffReason(card) });
  }
  return expanded;
}

function button(doc: Document, className: string, text: string, label: string, dataset: Record<string, string>, disabled = false) {
  const element = doc.createElement('button');
  element.type = 'button';
  element.className = className;
  element.textContent = text;
  element.title = label;
  element.setAttribute('aria-label', label);
  if (disabled) element.disabled = true;
  for (const [key, value] of Object.entries(dataset)) element.dataset[key] = value;
  return element;
}

function insertRelative(host: Element | null, node: Element, position: 'before' | 'after', state: DocRevisionState, doc: Document) {
  if (!host) {
    doc.body.append(node);
  } else if (position === 'before') {
    host.before(node);
  } else {
    const last = state.lastAfter.get(host);
    if (last) last.after(node);
    else host.after(node);
    state.lastAfter.set(host, node);
  }
  state.inserted.push(node);
}

function sourcePanel(doc: Document, cards: HtmlChangeCard[], options: PaintRevisionsOptions) {
  if (!cards.length) return null;
  const panel = doc.createElement('div');
  panel.className = 'papilot-source-diff-group';
  panel.dataset.papilotUi = '1';
  const bodyId = 'papilot-source-diff-body-' + cards[0]!.id.replace(/[^A-Za-z0-9_-]/g, '_');
  const head = doc.createElement('div');
  head.className = 'papilot-source-diff-head';
  const summary = doc.createElement('span');
  summary.className = 'papilot-source-diff-summary';
  summary.textContent = options.labels.sourceChangesSummary(cards.length);
  const toggleText = options.sourcesExpanded ? options.labels.hideSourceChanges : options.labels.showSourceChanges;
  const toggle = button(doc, 'papilot-source-diff-toggle', toggleText, toggleText, { papilotSourceToggle: '1' }, options.disabled);
  toggle.setAttribute('aria-expanded', String(options.sourcesExpanded));
  toggle.setAttribute('aria-controls', bodyId);
  head.append(summary, toggle);
  panel.append(head);
  if (!options.sourcesExpanded) return panel;
  const body = doc.createElement('div');
  body.className = 'papilot-source-diff-body';
  body.id = bodyId;
  for (const card of cards) {
    const section = doc.createElement('div');
    section.className = 'papilot-source-diff' + (card.id === options.selected ? ' papilot-rev-selected' : '');
    section.dataset.change = card.id;
    section.dataset.papilotRevSelect = card.id;
    const label = doc.createElement('span');
    label.className = 'papilot-source-diff-label';
    const range = card.lines[1] > card.lines[0] ? `${card.lines[0]}-${card.lines[1]}` : String(card.lines[0]);
    const reason = options.labels.sourceReasons?.[sourceDiffReason(card)];
    label.textContent = [
      card.truncated ? options.labels.sourceChangeTruncated : options.labels.sourceChange,
      reason,
      `${card.file}:${range}`,
    ].filter(Boolean).join(' \u00b7 ');
    section.append(label);
    const pre = doc.createElement('pre');
    const segments = rawDiffSegments(card.before, card.after);
    if (!segments.length) {
      const span = doc.createElement('span');
      span.textContent = options.labels.noPreview;
      pre.append(span);
    } else for (const segment of segments) {
      const node = doc.createElement(segment.added ? 'ins' : segment.removed ? 'del' : 'span');
      node.textContent = segment.text;
      pre.append(node);
    }
    section.append(pre);
    if (card.truncated) {
      const note = doc.createElement('p');
      note.className = 'papilot-source-diff-truncated';
      note.textContent = options.labels.previewTruncated;
      section.append(note);
    }
    body.append(section);
  }
  panel.append(body);
  return panel;
}

interface PlannedDiff {
  card: HtmlChangeCard;
  start: number;
  end: number;
}

function findSpan(text: string, after: string, used: [number, number][]): [number, number] | null {
  const needle = normalized(after);
  if (!needle) return null;
  const variants = [needle];
  if (/[∘°]/.test(needle)) {
    variants.push(needle.replace(/[∘°]/g, '∘'));
    variants.push(needle.replace(/[∘°]/g, '°'));
  }
  if (/[\-−]/.test(needle)) {
    variants.push(needle.replace(/[\-−]/g, '−'));
    variants.push(needle.replace(/[\-−]/g, '-'));
  }
  for (const candidate of new Set(variants)) {
    for (let at = text.indexOf(candidate); at >= 0; at = text.indexOf(candidate, at + 1)) {
      const end = at + candidate.length;
      if (!used.some(([start, finish]) => at < finish && start < end)) return [at, end];
    }
  }
  return null;
}

function replaceRange(doc: Document, host: Element, nodes: Text[], normalizedText: ReturnType<typeof elementText>['normalized'],
  start: number, end: number, fragment: DocumentFragment): boolean {
  if (start >= end || end > normalizedText.text.length) return false;
  const startSegment = normalizedText.segmentOf[start], startOffset = normalizedText.offsetOf[start];
  const endSegment = normalizedText.segmentOf[end - 1], endOffset = normalizedText.offsetOf[end - 1]! + 1;
  const startNode = nodes[startSegment!], endNode = nodes[endSegment!];
  if (!startNode || !endNode || !host.contains(startNode) || !host.contains(endNode)) return false;
  const range = doc.createRange();
  try {
    range.setStart(startNode, startOffset!);
    range.setEnd(endNode, endOffset);
  } catch { return false; }
  range.deleteContents();
  range.insertNode(fragment);
  return true;
}

function stripRevisionUi(doc: Document, clone: Element) {
  clone.classList.remove('papilot-rev-host', 'papilot-rev-hidden', 'papilot-rev-empty', 'papilot-selected');
  const stripIdentity = (node: Element) => {
    for (const attr of ['data-papilot-file', 'data-papilot-lines', 'data-papilot-kind', 'data-papilot-notes', 'data-papilot-note-ids']) node.removeAttribute(attr);
    node.removeAttribute('id');
  };
  stripIdentity(clone);
  clone.querySelectorAll('[data-papilot-file],[data-papilot-lines],[data-papilot-kind],[data-papilot-notes],[data-papilot-note-ids],[id]').forEach(stripIdentity);
  clone.querySelectorAll('[data-papilot-ui],.note-layer,.papilot-inflight-tag,.papilot-evidence-tag').forEach(node => node.remove());
  clone.querySelectorAll('mark.papilot-note,mark.papilot-find').forEach(node => node.replaceWith(doc.createTextNode(node.textContent || '')));
  clone.querySelectorAll('.papilot-annotated, .papilot-annotated-element, .papilot-annotated-approximate, .papilot-annotated-ambiguous, .papilot-active, .papilot-deleted').forEach(node => {
    node.classList.remove('papilot-annotated', 'papilot-annotated-element', 'papilot-annotated-approximate', 'papilot-annotated-ambiguous', 'papilot-active', 'papilot-deleted');
  });
}

function controlsFor(doc: Document, cards: HtmlChangeCard[], options: PaintRevisionsOptions, numbers: Map<string, number>) {
  const controls = doc.createElement('div');
  controls.className = 'papilot-rev-controls';
  controls.dataset.papilotUi = '1';
  controls.setAttribute('aria-label', options.labels.revisionControls);
  for (const card of cards) {
    const item = doc.createElement('span');
    item.className = 'papilot-rev-item' + (card.decision === 'accepted' ? ' accepted' : '');
    item.dataset.change = card.id;
    item.dataset.decision = card.decision;
    const n = numbers.get(card.id) ?? 0;
    item.append(button(doc, 'papilot-rev-marker' + (card.id === options.selected ? ' papilot-rev-selected' : ''),
      String(n), `${options.labels.selectRevision} ${n}`,
      { papilotRevSelect: card.id, change: card.id }, options.disabled));
    if (card.decision === 'accepted') {
      item.append(button(doc, 'papilot-rev-btn unstage', '\u21ba', options.labels.unstage,
        { papilotRevAction: 'unstage', change: card.id }, options.disabled));
    } else {
      item.append(button(doc, 'papilot-rev-btn accept', '\u2713', options.labels.stage,
        { papilotRevAction: 'accept', change: card.id }, options.disabled));
    }
    item.append(button(doc, 'papilot-rev-btn reject', '\u2715', options.labels.revert,
      { papilotRevAction: 'reject', change: card.id }, options.disabled));
    controls.append(item);
  }
  return controls;
}

function addBalloon(doc: Document, boxes: Element, card: HtmlChangeCard, text: string, options: PaintRevisionsOptions) {
  if (!normalized(text)) return;
  const bubble = doc.createElement('span');
  bubble.className = 'papilot-rev-balloon' + (card.id === options.selected ? ' papilot-rev-selected' : '');
  bubble.dataset.change = card.id;
  bubble.dataset.papilotRevSelect = card.id;
  const label = doc.createElement('span');
  label.className = 'papilot-rev-balloon-label';
  label.textContent = options.labels.deletedText;
  const del = doc.createElement('del');
  del.className = 'papilot-rev-del';
  del.dataset.change = card.id;
  del.dataset.papilotRevSelect = card.id;
  del.textContent = text;
  bubble.append(label, del);
  boxes.append(bubble);
}

function beforeFragment(doc: Document, card: HtmlChangeCard) {
  const fragment = doc.createDocumentFragment();
  const oldText = plain(card.before);
  if (oldText) fragment.append(doc.createTextNode(oldText));
  return fragment;
}

function applyBeforeHost(doc: Document, clone: Element, group: RevisionGroup) {
  const hostText = elementText(clone).normalized.text;
  const onlyAdded = group.cards.length === 1 && group.prose.length === 1 && group.source.length === 0
    && !normalized(group.prose[0]!.before) && normalized(group.prose[0]!.after) === hostText;
  if (onlyAdded) {
    clone.replaceChildren();
    clone.classList.add('papilot-rev-empty');
    return;
  }
  const { nodes, normalized: text } = elementText(clone);
  const used: [number, number][] = [];
  const plans: PlannedDiff[] = [];
  for (const card of group.prose) {
    const after = normalized(card.after);
    if (!after) continue;
    const span = findSpan(text.text, after, used);
    if (!span) continue;
    used.push(span);
    plans.push({ card, start: span[0], end: span[1] });
  }
  plans.sort((a, b) => b.start - a.start);
  for (const plan of plans) replaceRange(doc, clone, nodes, text, plan.start, plan.end, beforeFragment(doc, plan.card));
  for (const card of group.prose) {
    if (normalized(card.after) || !normalized(card.before)) continue;
    const oldText = plain(card.before);
    if (oldText) clone.append(doc.createTextNode((clone.textContent && /\S$/.test(clone.textContent) ? ' ' : '') + oldText));
  }
}

function afterFragment(doc: Document, card: HtmlChangeCard, options: PaintRevisionsOptions) {
  const fragment = doc.createDocumentFragment();
  for (const segment of diffSegments(card.before, card.after)) {
    if (segment.removed) continue;
    if (segment.added) {
      const ins = doc.createElement('ins');
      ins.className = 'papilot-rev-ins' + (card.id === options.selected ? ' papilot-rev-selected' : '');
      ins.dataset.change = card.id;
      ins.dataset.papilotRevSelect = card.id;
      ins.textContent = segment.text;
      fragment.append(ins);
    } else fragment.append(doc.createTextNode(segment.text));
  }
  return fragment;
}

function applyAfterHost(doc: Document, host: Element, groups: RevisionGroup[], options: PaintRevisionsOptions,
  boxes: Element, sourceCards: HtmlChangeCard[]) {
  for (const group of groups) {
    sourceCards.push(...group.source);
    const removedText = group.prose.flatMap(card => diffSegments(card.before, card.after))
      .filter(segment => segment.removed && normalized(segment.text)).map(segment => segment.text).join('');
    const balloonCard = group.prose[0];
    if (balloonCard && normalized(removedText)) addBalloon(doc, boxes, balloonCard, removedText, options);
    const { nodes, normalized: text } = elementText(host);
    const used: [number, number][] = [];
    const plans: PlannedDiff[] = [];
    for (const card of group.prose) {
      const after = normalized(card.after);
      if (!after) continue;
      const span = findSpan(text.text, after, used);
      if (!span) { sourceCards.push({ ...card, diffReason: 'unlocated' }); continue; }
      used.push(span);
      plans.push({ card, start: span[0], end: span[1] });
    }
    plans.sort((a, b) => b.start - a.start);
    for (const plan of plans) {
      if (!replaceRange(doc, host, nodes, text, plan.start, plan.end, afterFragment(doc, plan.card, options))) {
        sourceCards.push({ ...plan.card, diffReason: 'unlocated' });
      }
    }
  }
}

interface BalloonEntry { card: HtmlChangeCard; text: string }

function touchHost(host: Element, state: DocRevisionState, groupId = '') {
  if (!state.hosts.has(host)) state.hosts.set(host, [...host.childNodes].map(node => node.cloneNode(true)));
  host.classList.add('papilot-rev-host');
  if (groupId) host.setAttribute('data-papilot-rev-group', groupId);
}

function diffFragment(doc: Document, card: HtmlChangeCard, options: PaintRevisionsOptions, balloons: BalloonEntry[]) {
  const fragment = doc.createDocumentFragment();
  for (const segment of diffSegments(card.before, card.after)) {
    if (segment.removed) {
      const text = normalized(segment.text);
      if (!text) continue;
      if (options.layout === 'balloons' || text.length > LONG_DELETION_CHARS) {
        balloons.push({ card, text });
        continue;
      }
      const del = doc.createElement('del');
      del.className = 'papilot-rev-del' + (card.id === options.selected ? ' papilot-rev-selected' : '');
      del.dataset.change = card.id;
      del.dataset.papilotRevSelect = card.id;
      del.textContent = segment.text;
      fragment.append(del);
    } else if (segment.added) {
      const ins = doc.createElement('ins');
      ins.className = 'papilot-rev-ins' + (card.id === options.selected ? ' papilot-rev-selected' : '');
      ins.dataset.change = card.id;
      ins.dataset.papilotRevSelect = card.id;
      ins.textContent = segment.text;
      fragment.append(ins);
    } else fragment.append(doc.createTextNode(segment.text));
  }
  return fragment;
}

function simpleIndicator(doc: Document, group: RevisionGroup, options: PaintRevisionsOptions) {
  return button(doc, 'papilot-rev-indicator', '', options.labels.showChanges,
    { papilotRevExpand: group.id, change: group.cards[0]!.id }, options.disabled);
}

function wrapSimpleHost(doc: Document, host: Element, group: RevisionGroup, options: PaintRevisionsOptions,
  state: DocRevisionState) {
  const row = doc.createElement('div');
  row.className = 'papilot-rev-row papilot-simple-row';
  row.dataset.papilotUi = '1';
  const body = doc.createElement('div');
  body.className = 'papilot-rev-body papilot-rev-simple-line';
  body.dataset.papilotUi = '1';
  body.dataset.papilotRevExpand = group.id;
  body.dataset.change = group.cards[0]!.id;
  host.before(row);
  row.append(body);
  body.append(simpleIndicator(doc, group, options), host);
  state.moved.push({ host, row });
  state.inserted.push(row);
  return row;
}

function paintSimpleDeletedBlock(doc: Document, group: RevisionGroup, anchor: Element | null,
  options: PaintRevisionsOptions, state: DocRevisionState) {
  const row = doc.createElement('div');
  row.className = 'papilot-rev-row papilot-simple-row papilot-rev-simple-deleted';
  row.dataset.papilotUi = '1';
  const body = doc.createElement('div');
  body.className = 'papilot-rev-body papilot-rev-simple-line';
  body.dataset.papilotUi = '1';
  body.dataset.papilotRevExpand = group.id;
  body.dataset.change = group.cards[0]!.id;
  body.append(simpleIndicator(doc, group, options));
  row.append(body);
  insertRelative(anchor, row, group.position, state, doc);
}

function wrapMarkupHost(doc: Document, host: Element, editGroups: RevisionGroup[], options: PaintRevisionsOptions,
  numbers: Map<string, number>, isSimple: boolean, state: DocRevisionState,
  layoutPairs: { boxes: Element; body: Element }[]) {
  const row = doc.createElement('div');
  row.className = 'papilot-rev-row' + (isSimple ? ' papilot-rev-simple-expanded' : ' papilot-rev-changed-row');
  row.dataset.papilotUi = '1';
  const body = doc.createElement('div');
  body.className = 'papilot-rev-body';
  body.dataset.papilotUi = '1';
  const boxes = doc.createElement('div');
  boxes.className = 'papilot-rev-boxes';
  boxes.dataset.papilotUi = '1';
  const controls = controlsFor(doc, editGroups.flatMap(group => group.cards), options, numbers);
  if (isSimple) {
    for (const group of editGroups) {
      controls.prepend(button(doc, 'papilot-rev-marker papilot-rev-collapse', '\u25be', options.labels.hideChanges,
        { papilotRevExpand: group.id, change: group.cards[0]!.id }, options.disabled));
    }
  }
  host.before(row);
  row.append(controls, body, boxes);
  body.append(host);
  state.moved.push({ host, row });
  state.inserted.push(row);
  touchHost(host, state, editGroups.map(group => group.id).join(' '));

  const balloons: BalloonEntry[] = [];
  const sourceCards: HtmlChangeCard[] = [];
  for (const group of editGroups) {
    const { nodes, normalized: text } = elementText(host);
    const used: [number, number][] = [];
    const plans: PlannedDiff[] = [];
    const fallback: HtmlChangeCard[] = [];
    for (const card of group.prose) {
      const after = normalized(card.after);
      if (!after) continue;
      const span = findSpan(text.text, after, used);
      if (!span) { fallback.push({ ...card, diffReason: 'unlocated' }); continue; }
      used.push(span);
      plans.push({ card, start: span[0], end: span[1] });
    }
    plans.sort((a, b) => b.start - a.start);
    for (const plan of plans) {
      const fragment = diffFragment(doc, plan.card, options, balloons);
      if (!replaceRange(doc, host, nodes, text, plan.start, plan.end, fragment)) {
        fallback.push({ ...plan.card, diffReason: 'unlocated' });
      }
    }
    for (const card of group.prose) {
      if (normalized(card.after) || !normalized(card.before)) continue;
      const oldText = plain(card.before);
      if (!oldText) continue;
      if (options.layout === 'balloons' || normalized(oldText).length > LONG_DELETION_CHARS) {
        balloons.push({ card, text: oldText });
      } else {
        const del = doc.createElement('del');
        del.className = 'papilot-rev-del' + (card.id === options.selected ? ' papilot-rev-selected' : '');
        del.dataset.change = card.id;
        del.dataset.papilotRevSelect = card.id;
        del.textContent = oldText;
        if (host.textContent && /\S$/.test(host.textContent)) host.append(doc.createTextNode(' '));
        host.append(del);
      }
    }
    sourceCards.push(...group.source, ...fallback);
  }
  if (sourceCards.length) {
    const panel = sourcePanel(doc, sourceCards, options);
    if (panel) body.append(panel);
  }
  for (const balloon of balloons) addBalloon(doc, boxes, balloon.card, balloon.text, options);
  layoutPairs.push({ boxes, body });
  return row;
}

function paintMarkupDeletedBlock(doc: Document, group: RevisionGroup, anchor: Element | null,
  options: PaintRevisionsOptions, numbers: Map<string, number>, state: DocRevisionState,
  layoutPairs: { boxes: Element; body: Element }[]) {
  const card = group.cards[0]!;
  const text = plain(card.before);
  const row = doc.createElement('div');
  row.className = 'papilot-rev-row papilot-rev-changed-row papilot-rev-deleted-row';
  row.dataset.papilotUi = '1';
  const body = doc.createElement('div');
  body.className = 'papilot-rev-body';
  body.dataset.papilotUi = '1';
  const boxes = doc.createElement('div');
  boxes.className = 'papilot-rev-boxes';
  boxes.dataset.papilotUi = '1';
  const controls = controlsFor(doc, group.cards, options, numbers);
  if (options.mode === 'simple') {
    controls.prepend(button(doc, 'papilot-rev-marker papilot-rev-collapse', '\u25be', options.labels.hideChanges,
      { papilotRevExpand: group.id, change: card.id }, options.disabled));
  }
  const long = options.layout === 'balloons' || text.length > LONG_DELETION_CHARS;
  if (long) {
    addBalloon(doc, boxes, card, text, options);
    const placeholder = doc.createElement('div');
    placeholder.className = 'papilot-rev-deleted-placeholder';
    placeholder.textContent = options.labels.deletedText;
    body.append(placeholder);
  } else {
    const block = doc.createElement('p');
    block.className = 'papilot-rev-deleted-block';
    if (card.id === options.selected) block.classList.add('papilot-rev-selected');
    block.dataset.change = card.id;
    block.dataset.papilotRevSelect = card.id;
    const del = doc.createElement('del');
    del.className = 'papilot-rev-del';
    del.dataset.change = card.id;
    del.textContent = text;
    block.append(del);
    body.append(block);
  }
  if (group.source.length) {
    const panel = sourcePanel(doc, group.source, options);
    if (panel) body.append(panel);
  }
  row.append(controls, body, boxes);
  insertRelative(anchor, row, group.position, state, doc);
  layoutPairs.push({ boxes, body });
  return row;
}

function paintOriginalGroup(doc: Document, group: RevisionGroup, host: Element,
  options: PaintRevisionsOptions, state: DocRevisionState) {
  touchHost(host, state, group.id);
  const hostText = elementText(host).normalized.text;
  const onlyAdded = group.cards.length === 1 && group.prose.length === 1 && group.source.length === 0
    && !normalized(group.prose[0]!.before) && normalized(group.prose[0]!.after) === hostText;
  if (onlyAdded) {
    host.classList.add('papilot-rev-hidden');
    return;
  }
  const { nodes, normalized: text } = elementText(host);
  const used: [number, number][] = [];
  const plans: PlannedDiff[] = [];
  const fallback: HtmlChangeCard[] = [];
  for (const card of group.prose) {
    const after = normalized(card.after);
    if (!after) continue;
    const span = findSpan(text.text, after, used);
    if (!span) { fallback.push({ ...card, diffReason: 'unlocated' }); continue; }
    used.push(span);
    plans.push({ card, start: span[0], end: span[1] });
  }
  plans.sort((a, b) => b.start - a.start);
  for (const plan of plans) {
    const fragment = doc.createDocumentFragment();
    const oldText = plain(plan.card.before);
    if (oldText) fragment.append(doc.createTextNode(oldText));
    if (!replaceRange(doc, host, nodes, text, plan.start, plan.end, fragment)) {
      fallback.push({ ...plan.card, diffReason: 'unlocated' });
    }
  }
  for (const card of group.prose) {
    if (normalized(card.after) || !normalized(card.before)) continue;
    const oldText = plain(card.before);
    if (oldText) host.append(doc.createTextNode((host.textContent && /\S$/.test(host.textContent) ? ' ' : '') + oldText));
  }
  const sourceCards = [...group.source, ...fallback];
  if (sourceCards.length) {
    const panel = sourcePanel(doc, sourceCards, options);
    if (panel) insertRelative(host, panel, group.position, state, doc);
  }
}

function paintOriginalDeletedBlock(doc: Document, group: RevisionGroup, anchor: Element | null,
  options: PaintRevisionsOptions, state: DocRevisionState) {
  const card = group.cards[0]!;
  const block = doc.createElement('p');
  block.className = 'papilot-rev-original-block';
  block.dataset.change = card.id;
  block.dataset.papilotRevSelect = card.id;
  block.textContent = plain(card.before);
  insertRelative(anchor, block, group.position, state, doc);
}

function paintMarkup(doc: Document, options: PaintRevisionsOptions): RevisionGroup[] {
  const displayCards = expandChangeCards(options.cards, options.anchors, options.hosts);
  const groups = groupChangeCards(displayCards, options.anchors);
  if (!options.cards.length) return groups;
  const state: DocRevisionState = { hosts: new Map(), inserted: [], moved: [], lastAfter: new Map() };
  const numbers = new Map<string, number>();
  for (const card of displayCards) if (!numbers.has(card.id)) numbers.set(card.id, numbers.size + 1);
  if (options.mode === 'original') {
    for (const group of groups) {
      if (group.host === null || !options.hosts[group.host]) {
        const panel = sourcePanel(doc, group.cards, options);
        if (panel) insertRelative(null, panel, 'after', state, doc);
        continue;
      }
      const host = options.hosts[group.host]!;
      if (group.blockDeletion) paintOriginalDeletedBlock(doc, group, host, options, state);
      else paintOriginalGroup(doc, group, host, options, state);
    }
    docStates.set(doc, state);
    return groups;
  }
  const effective: PaintRevisionsOptions = options.mode === 'simple' ? { ...options, layout: 'inline' } : options;
  const hostGroups = new Map<Element, RevisionGroup[]>();
  const unplaced: RevisionGroup[] = [];
  for (const group of groups) {
    if (group.host === null || !options.hosts[group.host]) { unplaced.push(group); continue; }
    const host = options.hosts[group.host]!;
    hostGroups.set(host, [...(hostGroups.get(host) || []), group]);
  }
  const layoutPairs: { boxes: Element; body: Element }[] = [];
  const seen = new Set<Element>();
  for (const host of options.hosts) {
    if (!host || !doc.contains(host) || seen.has(host)) continue;
    seen.add(host);
    const groupsHere = hostGroups.get(host) || [];
    if (!groupsHere.length) continue;
    const editGroups = groupsHere.filter(group => !group.blockDeletion);
    const deletionGroups = groupsHere.filter(group => group.blockDeletion);
    const isSimple = options.mode === 'simple';
    let anchor: Element = host;
    const expandedEdit = editGroups.filter(group => !isSimple || options.expanded.has(group.id));
    if (isSimple && editGroups.length && expandedEdit.length === 0) {
      anchor = wrapSimpleHost(doc, host, editGroups[0]!, options, state);
    } else if (editGroups.length) {
      const visible = isSimple ? expandedEdit : editGroups;
      anchor = wrapMarkupHost(doc, host, visible, effective, numbers, isSimple, state, layoutPairs);
    }
    for (const group of deletionGroups) {
      if (isSimple && !options.expanded.has(group.id)) {
        paintSimpleDeletedBlock(doc, group, anchor, options, state);
      } else {
        paintMarkupDeletedBlock(doc, group, anchor, effective, numbers, state, layoutPairs);
      }
    }
  }
  for (const group of unplaced) {
    const panel = sourcePanel(doc, group.cards, options);
    if (panel) insertRelative(null, panel, 'after', state, doc);
  }
  for (const { boxes, body } of layoutPairs) {
    const height = body.scrollHeight;
    (boxes as HTMLElement).style.maxHeight = `${Math.max(110, height)}px`;
  }
  docStates.set(doc, state);
  return groups;
}

function paintSideBySide(doc: Document, options: PaintRevisionsOptions): RevisionGroup[] {
  const displayCards = expandChangeCards(options.cards, options.anchors, options.hosts);
  const groups = groupChangeCards(displayCards, options.anchors);
  if (!options.cards.length) return groups;
  const state: DocRevisionState = { hosts: new Map(), inserted: [], moved: [], lastAfter: new Map() };
  const numbers = new Map<string, number>();
  for (const card of displayCards) if (!numbers.has(card.id)) numbers.set(card.id, numbers.size + 1);
  const byHost = new Map<number, RevisionGroup[]>();
  const unplaced: RevisionGroup[] = [];
  for (const group of groups) {
    if (group.host === null || !options.hosts[group.host]) { unplaced.push(group); continue; }
    byHost.set(group.host, [...(byHost.get(group.host) || []), group]);
  }
  const layout: { boxes: Element; before: Element; after: Element }[] = [];
  const hostIndexes = new Map<Element, number>();
  options.hosts.forEach((host, index) => { if (host && !hostIndexes.has(host)) hostIndexes.set(host, index); });
  for (const host of options.hosts) {
    if (!host || !doc.contains(host) || host.closest('.papilot-compare-row')) continue;
    const index = hostIndexes.get(host)!;
    const hostGroups = byHost.get(index) || [];
    const deletionGroups = hostGroups.filter(group => group.blockDeletion);
    const editGroups = hostGroups.filter(group => !group.blockDeletion);
    const beforeClone = host.cloneNode(true) as Element;
    stripRevisionUi(doc, beforeClone);
    for (const group of editGroups) applyBeforeHost(doc, beforeClone, group);
    const row = doc.createElement('div');
    row.className = 'papilot-compare-row' + (editGroups.length ? ' papilot-changed-row' : '');
    row.dataset.papilotUi = '1';
    const beforeCell = doc.createElement('div');
    beforeCell.className = 'papilot-compare-before';
    const afterCell = doc.createElement('div');
    afterCell.className = 'papilot-compare-after';
    const boxes = doc.createElement('div');
    boxes.className = 'papilot-rev-boxes';
    boxes.dataset.papilotUi = '1';
    beforeCell.append(beforeClone);
    const controls = doc.createElement('div');
    controls.className = 'papilot-rev-controls';
    controls.dataset.papilotUi = '1';
    controls.setAttribute('aria-label', options.labels.revisionControls);
    host.before(row);
    afterCell.append(host);
    state.moved.push({ host, row });
    if (editGroups.length) state.hosts.set(host, [...host.childNodes].map(node => node.cloneNode(true)));
    const sourceCards: HtmlChangeCard[] = [];
    if (editGroups.length) applyAfterHost(doc, host, editGroups, options, boxes, sourceCards);
    const editCards = editGroups.flatMap(group => group.cards);
    if (editCards.length) controls.append(...controlsFor(doc, editCards, options, numbers).childNodes);
    if (sourceCards.length) {
      const panel = sourcePanel(doc, sourceCards, options);
      if (panel) afterCell.append(panel);
    }
    row.append(controls, beforeCell, afterCell, boxes);
    state.inserted.push(row);
    layout.push({ boxes, before: beforeCell, after: afterCell });
    for (const group of deletionGroups) {
      const card = group.cards[0]!;
      const text = plain(card.before);
      const blockRow = doc.createElement('div');
      blockRow.className = 'papilot-compare-row papilot-changed-row papilot-deleted-row';
      blockRow.dataset.papilotUi = '1';
      const blockBeforeCell = doc.createElement('div');
      blockBeforeCell.className = 'papilot-compare-before';
      const blockAfterCell = doc.createElement('div');
      blockAfterCell.className = 'papilot-compare-after';
      const blockBoxes = doc.createElement('div');
      blockBoxes.className = 'papilot-rev-boxes';
      blockBoxes.dataset.papilotUi = '1';
      const block = doc.createElement('div');
      block.className = 'papilot-rev-original-block papilot-rev-deleted-before';
      block.dataset.change = card.id;
      block.dataset.papilotUi = '1';
      block.dataset.papilotRevSelect = card.id;
      block.textContent = text;
      blockBeforeCell.append(block);
      addBalloon(doc, blockBoxes, card, text, options);
      if (group.source.length) {
        const panel = sourcePanel(doc, group.source, options);
        if (panel) blockAfterCell.append(panel);
      }
      blockRow.append(controlsFor(doc, group.cards, options, numbers), blockBeforeCell, blockAfterCell, blockBoxes);
      row.parentNode!.insertBefore(blockRow, group.position === 'before' ? row : row.nextSibling);
      state.inserted.push(blockRow);
      layout.push({ boxes: blockBoxes, before: blockBeforeCell, after: blockAfterCell });
    }
  }
  for (const group of unplaced) {
    const row = doc.createElement('div');
    row.className = 'papilot-compare-row is-unplaced';
    row.dataset.papilotUi = '1';
    const beforeCell = doc.createElement('div');
    beforeCell.className = 'papilot-compare-before';
    const afterCell = doc.createElement('div');
    afterCell.className = 'papilot-compare-after';
    const boxes = doc.createElement('div');
    boxes.className = 'papilot-rev-boxes';
    boxes.dataset.papilotUi = '1';
    const panel = sourcePanel(doc, group.cards, options);
    if (panel) afterCell.append(panel);
    row.append(controlsFor(doc, group.cards, options, numbers), beforeCell, afterCell, boxes);
    doc.body.append(row);
    state.inserted.push(row);
  }
  if (layout.length) {
    const firstRow = state.moved[0]?.row;
    if (firstRow?.parentNode) {
      const head = doc.createElement('div');
      head.className = 'papilot-compare-head';
      head.dataset.papilotUi = '1';
      head.setAttribute('aria-hidden', 'true');
      const spacer = doc.createElement('span');
      const beforeLabel = doc.createElement('span'); beforeLabel.textContent = options.labels.before;
      const afterLabel = doc.createElement('span'); afterLabel.textContent = options.labels.after;
      const boxesSpacer = doc.createElement('span');
      head.append(spacer, beforeLabel, afterLabel, boxesSpacer);
      firstRow.parentNode.insertBefore(head, firstRow);
      state.inserted.push(head);
    }
    for (const { boxes, before, after } of layout) {
      const height = Math.max(before.scrollHeight, after.scrollHeight);
      (boxes as HTMLElement).style.maxHeight = `${Math.max(110, height)}px`;
    }
  }
  doc.body.classList.add('papilot-compare-active');
  docStates.set(doc, state);
  return groups;
}

export function paintRevisions(doc: Document, options: PaintRevisionsOptions): RevisionGroup[] {
  return options.mode === 'side' ? paintSideBySide(doc, options) : paintMarkup(doc, options);
}
