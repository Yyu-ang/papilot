import test from 'node:test';
import assert from 'node:assert/strict';
import { changeCards } from '../src/web/html-change-cards.ts';

test('diff hunks become before/after change cards', () => {
  const diff = [
    'diff --git a/main.tex b/main.tex', '--- a/main.tex', '+++ b/main.tex',
    '@@ -10,3 +10,3 @@', ' context', '-Old sentence.', '+New sentence.', ' tail',
    '@@ -20,0 +21,2 @@', '+Added one.', '+Added two.',
  ].join('\n');
  assert.deepEqual(changeCards('main.tex', diff), [
    { file: 'main.tex', lines: [11, 11], before: 'Old sentence.', after: 'New sentence.' },
    { file: 'main.tex', lines: [21, 22], before: '', after: 'Added one.\nAdded two.' },
  ]);
  assert.deepEqual(changeCards('main.tex', ''), []);
});
