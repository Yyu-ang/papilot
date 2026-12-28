import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Icon } from '../src/web/icons.tsx';
import { ModeSwitch } from '../src/web/mode-switch.tsx';

const icon = (name: string) => renderToStaticMarkup(createElement(Icon, { name, size: 15 }));

test('HTML comparison uses a dedicated icon', () => {
  const htmlCompare = icon('htmlCompare');
  for (const existing of ['paper', 'book', 'diff', 'split']) {
    assert.notEqual(htmlCompare, icon(existing), `HTML comparison must not reuse the ${existing} icon`);
  }
  assert.equal(new Set(['paper', 'book', 'diff', 'htmlCompare'].map(icon)).size, 4, 'all four mode icons are distinct');

  const switcher = renderToStaticMarkup(createElement(ModeSwitch, { mode: 'html-changes', onMode: () => {}, html: true }));
  assert.ok(switcher.includes(htmlCompare), 'the HTML comparison mode button renders the dedicated icon');
  assert.ok(!switcher.includes(icon('split')), 'the HTML comparison mode button does not reuse the split icon');
});
