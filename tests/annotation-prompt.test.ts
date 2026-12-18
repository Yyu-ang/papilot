import assert from 'node:assert/strict';
import test from 'node:test';
import { annotationPrompt, exportableNotes } from '../src/notes.ts';
import type { Annotation } from '../src/shared.ts';

const note = (id: string, extra: Partial<Annotation> = {}): Annotation => ({
  id, projectId: 'paper', key: 'pdf', page: 2, rect: [0.1, 0.5, 0.3, 0.52],
  comment: '把这个结果说清楚。', quote: 'the result is significant',
  source: { file: 'main.tex', lines: [30, 32] }, createdAt: 1, ...extra,
});

test('notes copy as a prompt with page, quote and comment', () => {
  assert.equal(annotationPrompt([note('a')], { chinese: true }), [
    '请根据以下批注逐条修改论文，保留原意，逐条说明改了什么。',
    '以下共 1 条未解决批注：',
    '',
    '1. [第3页 · main.tex:30–32]「the result is significant」— 批注：把这个结果说清楚。',
  ].join('\n'));
  assert.match(annotationPrompt([note('a'), note('b', { page: 0, source: null })]),
    /There are 2 unresolved annotations:\n\n1\. \[Page 3 · main\.tex:30–32\]"the result is significant"— Note: 把这个结果说清楚。\n2\. \[Page 1\]/);
});

test('an HTML note with no PDF page is located by section and source anchor', () => {
  const html = note('html', {
    page: 0, rect: [0, 0, 1, 0.001], context: ['Section: 2 Methods > 2.1 Model'],
    source: { file: 'methods.tex', lines: [12, 12] },
  });
  const prompt = annotationPrompt([html], { chinese: true });
  assert.match(prompt, /1\. \[章节：2 Methods > 2\.1 Model · methods\.tex:12\]「the result is significant」/);
  assert.doesNotMatch(prompt, /第1页/, 'the placeholder anchor is not page 1');
  // Without a stored context, the panel's section grouping names the place.
  const grouped = annotationPrompt([{ ...html, context: undefined }],
    { chinese: true, sections: [{ id: 's', title: '2 Methods', level: 1, notes: ['html'] }] });
  assert.match(grouped, /\[章节：2 Methods · methods\.tex:12\]/);
});

test('delete, replace, point and quick notes keep their kind and suggested change', () => {
  const prompt = annotationPrompt([
    note('del', { kind: 'delete', comment: '' }),
    note('rep', { kind: 'delete', comment: 'a plain idea' }),
    note('point', { kind: 'point', quote: 'first part ‸ second part', comment: '在这里断句。' }),
    note('stamp', { stamp: 'Tighten', comment: 'Say this more concisely.' }),
    note('region', { quote: '', comment: 'Redraw this figure.' }),
  ], { chinese: true });
  assert.match(prompt, /1\. .*— 批注：删除标记文字/);
  assert.match(prompt, /2\. .*— 建议改法：将标记文字替换为「a plain idea」/);
  assert.match(prompt, /3\. .*「first part ‸ second part」— 批注：插入点（‸ 处）：在这里断句。/);
  assert.match(prompt, /4\. .*— 批注：快捷批注「Tighten」：Say this more concisely\./);
  assert.match(prompt, /5\. .*（标记区域，无原文引用）— 批注：Redraw this figure\./);
});

test('an empty list copies nothing, and only the paper\'s own notes are exported', () => {
  assert.equal(annotationPrompt([]), '');
  assert.equal(annotationPrompt([note('gone', { deletedAt: 2 })], { chinese: true }), '');
  const taskFinding = note('finding', { aiReview: { taskId: 't', agent: 'codex' } });
  const adopted = note('adopted', { aiReview: { taskId: 't', agent: 'codex', sourceId: 'finding' } });
  assert.deepEqual(exportableNotes([taskFinding, adopted]).map(item => item.id), ['adopted'],
    'a task review finding stays out; a suggestion copied onto the paper is in');
  assert.match(annotationPrompt([taskFinding, adopted], { chinese: true }), /以下共 1 条未解决批注/);
});
