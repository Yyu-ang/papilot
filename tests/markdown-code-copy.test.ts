import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Markdown, codeBlockText } from '../src/web/markdown.tsx';
import { setLanguage } from '../src/web/i18n.ts';

const render = (text: string) => renderToStaticMarkup(createElement(Markdown, { text }));

test('codeBlockText strips at most one trailing newline while preserving indentation and blank lines', () => {
  assert.equal(codeBlockText('npm run build\n'), 'npm run build');
  assert.equal(codeBlockText('npm run build\r\n'), 'npm run build');
  assert.equal(codeBlockText('npm run build'), 'npm run build');
  assert.equal(codeBlockText('  \\begin{align}\n    a &= b\n  \\end{align}\n'), '  \\begin{align}\n    a &= b\n  \\end{align}');
  assert.equal(codeBlockText('line 1\n\nline 2\n\n'), 'line 1\n\nline 2\n');
  assert.equal(codeBlockText('\n'), '');
  assert.equal(codeBlockText(''), '');
});

test('fenced code blocks render an accessible Copy button outside <pre> while inline code does not', () => {
  const html = render('Run `npm test` or use:\n\n```latex\n\\section{Intro}\n```\n\n```bash\nnpm run build\n```');
  assert.equal((html.match(/class="markdown-code"/g) || []).length, 2);
  assert.equal((html.match(/class="markdown-code-copy"/g) || []).length, 2);
  assert.equal((html.match(/type="button" class="markdown-code-copy" title="Copy code" aria-label="Copy code"/g) || []).length, 2);
  assert.equal((html.match(/class="markdown-code-lang"/g) || []).length, 2);
  assert.equal((html.match(/role="status"/g) || []).length, 2);
  // Inline code stays plain <code> without a copy button wrapper.
  assert.match(html, /<p>Run <code>npm test<\/code> or use:<\/p>/);
  // Each <pre> contains only its <code>, never the Copy button or its text.
  const preBlocks = [...html.matchAll(/<pre tabindex="0">([\s\S]*?)<\/pre>/g)];
  assert.equal(preBlocks.length, 2);
  for (const [, inner] of preBlocks) {
    assert.doesNotMatch(inner, /markdown-code-copy|Copy/);
  }
  // Live region sits outside <button> so screen readers announce status updates reliably.
  assert.match(html, /<\/button><\/div><span class="sr-only" role="status"><\/span><\/div><pre tabindex="0">/);
});

test('code block copy button labels follow interface language switches', () => {
  try {
    setLanguage('zh-Hans');
    const zh = render('```tex\n\\alpha\n```');
    assert.match(zh, /title="复制代码" aria-label="复制代码"/);

    setLanguage('de');
    const de = render('```tex\n\\alpha\n```');
    assert.match(de, /title="Code kopieren" aria-label="Code kopieren"/);
  } finally {
    setLanguage('en');
  }
});
