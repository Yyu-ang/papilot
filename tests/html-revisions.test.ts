import assert from 'node:assert/strict';
import test from 'node:test';
import { groupChangeCards, parseRevisionView } from '../src/web/html-revisions.ts';
import type { ChangeAnchor, HtmlChangeCard } from '../src/web/html-change-cards.ts';

const anchor = (file: string, start: number, end = start): ChangeAnchor => ({ file, lines: [start, end] });
const card = (id: string, before: string, after: string, lines: [number, number], extra: Partial<HtmlChangeCard> = {}): HtmlChangeCard => ({
  id, signature: 'sig-' + id, file: 'main.tex', status: 'modified', kind: 'text', wholeFile: false,
  lines, oldLines: lines, before, after, truncated: false, decision: 'pending', ...extra,
});

test('revision view parses stored Word display preferences with safe defaults', () => {
  assert.deepEqual(parseRevisionView(null), { mode: 'all', layout: 'inline', sourcesExpanded: false });
  assert.deepEqual(parseRevisionView('{bad json'), { mode: 'all', layout: 'inline', sourcesExpanded: false });
  assert.deepEqual(parseRevisionView('{"mode":"simple","layout":"balloons"}'), { mode: 'simple', layout: 'balloons', sourcesExpanded: false });
  assert.deepEqual(parseRevisionView('{"mode":"final"}'), { mode: 'all', layout: 'inline', sourcesExpanded: false });
  assert.deepEqual(parseRevisionView('{"mode":"original","layout":"inline"}'), { mode: 'original', layout: 'inline', sourcesExpanded: false });
  assert.deepEqual(parseRevisionView('{"mode":"side","layout":"balloons"}'), { mode: 'side', layout: 'balloons', sourcesExpanded: false });
  assert.deepEqual(parseRevisionView('{"mode":"nonsense","layout":"margin"}'), { mode: 'all', layout: 'inline', sourcesExpanded: false });
  assert.deepEqual(parseRevisionView('{"sourcesExpanded":true}'), { mode: 'all', layout: 'inline', sourcesExpanded: true });
  assert.deepEqual(parseRevisionView('{"sourcesExpanded":"yes"}'), { mode: 'all', layout: 'inline', sourcesExpanded: false });
});

test('one edited paragraph with several source edits becomes one revision group', () => {
  const anchors = [anchor('main.tex', 4), anchor('main.tex', 6)];
  const cards = [
    card('a', 'The method is reliable.', 'The approach is reliable.', [4, 4]),
    card('b', 'The approach is reliable.', 'The approach is dependable.', [4, 4]),
  ];
  const groups = groupChangeCards(cards, anchors);
  assert.equal(groups.length, 1, 'one paragraph must not produce fragment groups per edit unit');
  assert.equal(groups[0]!.host, 0);
  assert.equal(groups[0]!.mark, true);
  assert.equal(groups[0]!.blockDeletion, false);
  assert.deepEqual(groups[0]!.cards.map(item => item.id), ['a', 'b']);
  assert.deepEqual(groups[0]!.prose.map(item => item.id), ['a', 'b']);
  assert.deepEqual(groups[0]!.source, []);
});

test('readable caption prose groups on the figure while a label stays source-only', () => {
  const anchors = [anchor('main.tex', 4), anchor('main.tex', 14, 17), anchor('main.tex', 21, 27)];
  const cards = [
    card('caption', '\\caption{Old pipeline}', '\\caption{New pipeline}', [15, 15]),
    card('label', '\\label{fig:old}', '\\label{fig:new}', [16, 16]),
  ];
  const groups = groupChangeCards(cards, anchors);
  assert.equal(groups.length, 1);
  assert.equal(groups[0]!.host, 1);
  assert.deepEqual(groups[0]!.cards.map(item => item.id), ['caption', 'label']);
  assert.deepEqual(groups[0]!.prose.map(item => item.id), ['caption']);
  assert.deepEqual(groups[0]!.source.map(item => item.id), ['label']);
});

test('a removed paragraph stays a block-deletion group at its own boundary', () => {
  const anchors = [anchor('main.tex', 4), anchor('main.tex', 8), anchor('main.tex', 12)];
  const cards = [
    card('prose', 'The method is reliable.', 'The approach is dependable.', [4, 4]),
    card('removed', 'Paragraph seven is removed entirely.\n\n', '', [12, 12], { oldLines: [9, 11] }),
  ];
  const groups = groupChangeCards(cards, anchors);
  assert.equal(groups.length, 2);
  const [prose, removed] = groups;
  assert.equal(prose!.host, 0);
  assert.equal(prose!.blockDeletion, false);
  assert.equal(removed!.host, 1, 'block deletion attaches after the preceding passage');
  assert.equal(removed!.position, 'after');
  assert.equal(removed!.blockDeletion, true);
  assert.equal(removed!.mark, false);
  assert.deepEqual(removed!.cards.map(item => item.id), ['removed']);
  assert.notEqual(prose!.id, removed!.id);
});
