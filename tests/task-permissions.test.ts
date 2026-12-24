import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseFragment, type DefaultTreeAdapterMap } from 'parse5';
import { ACP_PROFILES } from '../src/server/acp.ts';
import { ClaudeAgent, GlmAgent } from '../src/server/agents.ts';
import type { RuntimeStatus } from '../src/shared.ts';
import { setLanguage, t } from '../src/web/i18n.ts';
import { PermissionOptions } from '../src/web/task-permissions.tsx';

type Node = DefaultTreeAdapterMap['node'];
function elements(node: Node): DefaultTreeAdapterMap['element'][] {
  return [...('tagName' in node ? [node] : []), ...('childNodes' in node ? node.childNodes.flatMap(elements) : [])];
}
const attr = (node: DefaultTreeAdapterMap['element'], name: string) => node.attrs.find(attr => attr.name === name)?.value;
const text = (node: Node): string => 'value' in node ? node.value : 'childNodes' in node ? node.childNodes.map(text).join('') : '';
const runtime: RuntimeStatus = { connected: true, authenticated: true, account: null, error: null, models: [], permissionOptions: [
  { value: 'workspace', ...ACP_PROFILES.deepseek.permissionModes['workspace-write'] },
  ACP_PROFILES.deepseek.permissionModes['danger-full-access'],
] };

for (const id of ['en', 'zh-Hans'] as const) test(`native Windows Claude permission choices disclose the missing sandbox in ${id}`, () => {
  setLanguage(id);
  try {
    const cli = new ClaudeAgent(undefined, undefined, undefined, 'win32');
    Object.assign(cli, { cli: 'claude.exe' });
    const sdk = new ClaudeAgent(undefined, () => null, undefined, 'win32');
    const glm = new GlmAgent(undefined, {}, 'win32');
    for (const agent of [cli, sdk, glm]) {
      const nodes = elements(parseFragment(renderToStaticMarkup(createElement(PermissionOptions, {
        runtime: { ...runtime, permissionOptions: agent.permissionOptions() }, value: 'workspace', onChange: () => {},
      }))));
      const item = nodes.find(node => node.tagName === 'button' && attr(node, 'role') === 'menuitemradio' && attr(node, 'data-mode') === 'workspace')!;
      const expected = `${t('No sandbox')}; ${t(agent === cli ? 'Other requests denied' : 'Native approvals')}`;
      assert.equal(attr(item, 'aria-checked'), 'true', 'saved workspace tasks keep their selection');
      assert.equal(attr(item, 'aria-label'), t('Accept edits'));
      assert.equal(attr(item, 'aria-description'), expected);
      assert.equal(attr(item, 'title'), expected);
      const previewTitle = nodes.find(node => attr(node, 'class')?.includes('task-permission-preview-title'))!;
      const previewDetail = nodes.find(node => attr(node, 'class') === 'task-permission-preview-detail')!;
      assert.equal(text(previewTitle), t('Accept edits'));
      assert.equal(text(previewDetail), expected);
      assert.ok(!nodes.some(node => text(node) === t('Sandboxed edits')));
    }
  } finally { setLanguage('system'); }
});

// Each option's explanation is its visible detail, accessible description and
// tooltip, in the interface language. `t` falls back to English, so the
// Chinese check also shows the strings are translated.
for (const id of ['en', 'zh-Hans'] as const) test(`DeepSeek permission explanations and accessible descriptions are present in ${id}`, () => {
  setLanguage(id);
  try {
    for (const value of ['workspace', 'full']) {
      const nodes = elements(parseFragment(renderToStaticMarkup(createElement(PermissionOptions, { runtime, value, onChange: () => {} }))));
      const selected = nodes.find(node => node.tagName === 'button' && attr(node, 'role') === 'menuitemradio' && attr(node, 'data-mode') === value)!;
      const detail = nodes.find(node => attr(node, 'class') === 'task-permission-preview-detail')!;
      const source = value === 'workspace' ? 'Sandboxed; exceptions need approval' : 'Bypass sandbox and approvals';
      assert.equal(attr(selected, 'aria-checked'), 'true');
      assert.equal(text(detail), t(source));
      if (id !== 'en') assert.notEqual(text(detail), source, 'the explanation is translated');
      for (const option of runtime.permissionOptions!) {
        const item = nodes.find(node => node.tagName === 'button' && attr(node, 'role') === 'menuitemradio' && attr(node, 'data-mode') === option.value)!;
        assert.equal(attr(item, 'aria-description'), t(option.detail));
        assert.equal(attr(item, 'title'), t(option.detail));
        if (id !== 'en') assert.notEqual(attr(item, 'aria-description'), option.detail, 'the description is translated');
      }
    }
  } finally { setLanguage('system'); }
});
