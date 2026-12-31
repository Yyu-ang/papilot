import test from 'node:test';
import assert from 'node:assert/strict';
import { cardMarksAnchor, changePlacement, diffSegments, needsSourceDiff, rawDiffSegments, sourceDiffReason, sourceProseBlocks } from '../src/web/html-change-cards.ts';

test('word diff marks removed and added words in one passage', () => {
  const segments = diffSegments('The performance is good.', 'The error drops by 12 percent.');
  assert.ok(segments.some(segment => segment.removed && segment.text.includes('performance')));
  assert.ok(segments.some(segment => segment.added && segment.text.includes('error')));
  assert.equal(segments.filter(segment => !segment.removed).map(segment => segment.text).join(''), 'The error drops by 12 percent.');
  assert.deepEqual(diffSegments('', 'New paragraph.'), [{ text: 'New paragraph.', added: true }]);
  assert.deepEqual(diffSegments('Old paragraph.', ''), [{ text: 'Old paragraph.', removed: true }]);
  // Reflowed lines are the same prose: the wrap is not marked as a change.
  assert.deepEqual(diffSegments('one two\nthree', 'one two three'), [{ text: 'one two three' }]);
});

test('prose diff keeps the source wording, never a stripped excerpt', () => {
  // A word change next to LaTeX markup keeps the command text verbatim.
  const segments = diffSegments('The \\textbf{old} value is 12.', 'The \\textbf{new} value is 3.');
  const removed = segments.filter(segment => segment.removed).map(segment => segment.text).join('');
  const added = segments.filter(segment => segment.added).map(segment => segment.text).join('');
  assert.match(removed, /\\textbf\{old\}|old/);
  assert.match(added, /new/);
  assert.equal(segments.map(segment => segment.text).join('').includes('\\textbf'), true);
});

test('changes that readable prose would hide or alter need the exact source diff', () => {
  assert.equal(needsSourceDiff('\\alpha', '\\beta'), true, 'a command rename cannot disappear behind prose');
  assert.equal(needsSourceDiff('\\textbf{Result}', '\\textit{Result}'), true);
  assert.equal(needsSourceDiff('The value is $x^2$.', 'The value is $x^3$.'), true, 'formulas keep their source diff');
  assert.equal(needsSourceDiff('Text % old note', 'Text % new note'), true, 'comment edits are not hidden');
  assert.equal(needsSourceDiff('\\label{fig:pipeline}', '\\label{fig:workflow}'), true, 'labels keep braces and keys');
  assert.equal(needsSourceDiff('\\caption{Old caption}', '\\caption{New caption}'), false, 'caption text is prose');
  assert.equal(needsSourceDiff('\\title{Old title}', '\\title{New title}'), false, 'title text is prose');
  assert.equal(needsSourceDiff('\\begin{tabular}{ll}a & b\\end{tabular}', '\\begin{tabular}{ll}a & c\\end{tabular}'), true);
  assert.equal(needsSourceDiff('\\cite{smith2020}', '\\cite{jones2021}'), true);
  assert.equal(needsSourceDiff('wrapped across\nlines', 'wrapped across lines'), true, 'a reflow-only edit keeps its source diff');
  assert.equal(needsSourceDiff('One paragraph.', 'One paragraph.', { truncated: true }), true);
  assert.equal(needsSourceDiff('', '', { kind: 'binary' }), true);
  assert.equal(needsSourceDiff('Same text.', 'Same text.'), false);
  assert.equal(needsSourceDiff('The method is good.', 'The method is fast.'), false);
  assert.equal(needsSourceDiff('\\caption{Old caption}', '\\caption{New caption} \\label{fig:a}', { wholeFile: true }), true);
});

test('readable LaTeX prose blocks split wrappers and normalize degree math', () => {
  const title = sourceProseBlocks('\n\t\\title{New title}\n').filter(block => block.prose && !block.structural);
  assert.deepEqual(title.map(block => block.prose), ['New title']);
  const abstract = sourceProseBlocks('\\begin{abstract}\n误差由 $0.11^\\circ$ 降至 $0.21^\\circ$。\n')
    .filter(block => block.prose && !block.structural);
  assert.deepEqual(abstract.map(block => block.prose), ['误差由 0.11∘ 降至 0.21∘。']);
  assert.equal(sourceDiffReason({ before: '$E = mc^2$', after: '$E = mc^3$' }), 'formula');
  assert.equal(sourceDiffReason({ before: '\\label{fig:a}', after: '\\label{fig:b}' }), 'command');
  assert.equal(sourceDiffReason({ before: 'Paragraph.', after: 'Revised paragraph.' }), 'unlocated');
});

test('raw source diff keeps command names, whitespace and line boundaries', () => {
  const segments = rawDiffSegments('\\alpha + 1\n', '\\beta + 1\n');
  const removed = segments.filter(segment => segment.removed).map(segment => segment.text).join('');
  const added = segments.filter(segment => segment.added).map(segment => segment.text).join('');
  assert.match(removed, /\\alpha/);
  assert.match(added, /\\beta/);
  assert.deepEqual(rawDiffSegments('same', 'same'), []);
  // No trailing newline in the excerpt: old and new never share a line.
  const lines = rawDiffSegments('$E = mc^2$', '$E = m c^{3}$');
  assert.deepEqual(lines.map(segment => [segment.removed ? 'del' : segment.added ? 'ins' : 'same', segment.text]), [
    ['del', '$E = mc^2$\n'],
    ['ins', '$E = m c^{3}$'],
  ]);
  // A truncated single-line row inside a multi-line environment keeps every line.
  const table = rawDiffSegments('\\begin{tabular}{ll}\nMethod & Score \\\\\nBaseline & 0.71 \\\\\n\\end{tabular}', '\\begin{tabular}{ll}\nMethod & Score \\\\\nBaseline & 0.88 \\\\\n\\end{tabular}');
  assert.equal(table.filter(segment => segment.removed).map(segment => segment.text).join(''), 'Baseline & 0.71 \\\\\n');
  assert.equal(table.filter(segment => segment.added).map(segment => segment.text).join(''), 'Baseline & 0.88 \\\\\n');
  assert.equal(table.filter(segment => !segment.added && !segment.removed).map(segment => segment.text).join(''), '\\begin{tabular}{ll}\nMethod & Score \\\\\n\\end{tabular}');
});

const anchor = (file: string, first: number, last = first) => ({ file, lines: [first, last] as [number, number] });
const card = (before: string, after: string, lines: [number, number], file = 'main.tex') => ({ file, before, after, lines });

test('placements anchor modifications and inline deletions to their passage', () => {
  const anchors = [anchor('main.tex', 4), anchor('main.tex', 7), anchor('main.tex', 10, 12)];
  // Prose rewrite inside paragraph two.
  assert.deepEqual(changePlacement(card('method is reliable', 'approach is fast', [7, 7]), anchors), { host: 1, position: 'after', mark: true });
  // Inline word deletion inside a one-line paragraph.
  assert.deepEqual(changePlacement(card('quick brown ', '', [7, 7]), anchors), { host: 1, position: 'after', mark: true });
  // Deletion wrapping across lines inside a multi-line paragraph.
  const wrapped = card('across\ntwo lines ', '', [10, 10]);
  assert.deepEqual(changePlacement(wrapped, anchors), { host: 2, position: 'after', mark: true });
  assert.equal(cardMarksAnchor(wrapped, anchors[2]), true);
});

test('block deletions sit at the removed boundary and do not mark the next passage', () => {
  const anchors = [
    anchor('main.tex', 5), anchor('main.tex', 7), anchor('main.tex', 11),
    anchor('main.tex', 15, 16), anchor('main.tex', 17, 21), anchor('main.tex', 23), anchor('main.tex', 25), anchor('main.tex', 27),
  ];
  // A removed paragraph: its empty new-line range equals the next paragraph's first line.
  const removed = card('Paragraph seven is removed entirely.\n\n', '', [25, 25]);
  assert.deepEqual(changePlacement(removed, anchors), { host: 5, position: 'after', mark: false });
  assert.equal(cardMarksAnchor(removed, anchors[6]), false, 'the following paragraph is not marked changed');
  assert.equal(cardMarksAnchor(removed, anchors[5]), false, 'the preceding paragraph is not marked changed');
  // A removed heading before the first passage: insert before it.
  const heading = card('\\subsection{Old heading}\n', '', [5, 5]);
  assert.deepEqual(changePlacement(heading, anchors), { host: 0, position: 'before', mark: false });
  // A removed table row: the table spans the position, so it is marked and hosts the block.
  const row = card('Baseline & 0.71 \\\\\n', '', [19, 19]);
  assert.deepEqual(changePlacement(row, anchors), { host: 4, position: 'after', mark: true });
  assert.equal(cardMarksAnchor(row, anchors[4]), true);
  // A removed tail after the last passage attaches after that passage.
  assert.deepEqual(changePlacement(card('Removed tail.\n', '', [99, 99]), anchors), { host: 7, position: 'after', mark: false });
  assert.deepEqual(changePlacement(card('Removed tail.\n', '', [99, 99]), []), { host: null, position: 'after', mark: false });
});

test('figure caption and label edits share one host, files never cross', () => {
  const anchors = [anchor('main.tex', 11), anchor('main.tex', 17, 21), anchor('sections/intro.tex', 3)];
  const caption = card('\\caption{Old}', '\\caption{New}', [19, 19]);
  const label = card('\\label{fig:one}', '\\label{fig:two}', [20, 20]);
  assert.equal(changePlacement(caption, anchors).host, 1);
  assert.equal(changePlacement(label, anchors).host, 1);
  // Anchors may carry a paper-root prefix; the change file stays relative.
  assert.equal(changePlacement(card('Old', 'New', [3, 3], 'sections/intro.tex'), anchors).host, 2);
  assert.equal(changePlacement(card('Old', 'New', [3, 3], 'other.tex'), anchors).host, null);
});
