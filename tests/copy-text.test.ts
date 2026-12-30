import test from 'node:test';
import assert from 'node:assert/strict';
import { copyText } from '../src/web/owner-window.ts';

function fakeWindow(options: {
  clipboard?: { writeText: (text: string) => Promise<void> } | undefined;
  bridge?: { writeClipboard?: (text: string) => Promise<boolean> } | undefined;
  execResult?: boolean;
} = {}) {
  let selected = '';
  let execCalls = 0;
  const removed: string[] = [];
  const previous = { isConnected: true, focused: 0, focus() { this.focused += 1; } };
  const doc = {
    activeElement: previous,
    querySelector: () => null,
    body: {
      append(field: { value: string }) { selected = field.value; },
    },
    createElement(tag: string) {
      if (tag !== 'textarea') throw new Error(`unexpected element ${tag}`);
      return {
        value: '',
        readOnly: false,
        style: { cssText: '' },
        focus() {},
        select() { selected = this.value; },
        setSelectionRange() {},
        remove() { removed.push(this.value); },
      };
    },
    execCommand(command: string) {
      if (command !== 'copy') return false;
      execCalls += 1;
      return options.execResult !== false;
    },
  };
  const view = {
    navigator: { clipboard: options.clipboard },
    document: doc,
    papilotDesktop: options.bridge,
  };
  return {
    from: { ownerDocument: { defaultView: view } } as unknown as Node,
    view,
    selected: () => selected,
    execCalls: () => execCalls,
    removed,
    previous,
  };
}

test('copyText uses the Clipboard API when available', async () => {
  const written: string[] = [];
  const f = fakeWindow({ clipboard: { writeText: async text => { written.push(text); } } });
  assert.equal(await copyText('http://127.0.0.1:7274/mcp', f.from), true);
  assert.deepEqual(written, ['http://127.0.0.1:7274/mcp']);
  assert.equal(f.execCalls(), 0);
});

test('copyText uses the desktop shell bridge before browser clipboard APIs', async () => {
  const bridged: string[] = [];
  const f = fakeWindow({
    bridge: { writeClipboard: async text => { bridged.push(text); return true; } },
    clipboard: { writeText: async () => { throw new Error('browser clipboard should not run'); } },
  });
  assert.equal(await copyText('https://edge.example.com/mcp', f.from), true);
  assert.deepEqual(bridged, ['https://edge.example.com/mcp']);
  assert.equal(f.execCalls(), 0);
});

test('copyText falls back to a hidden selection when the Clipboard API is unavailable', async () => {
  const f = fakeWindow();
  assert.equal(await copyText('http://192.0.2.20:7275', f.from), true);
  assert.equal(f.selected(), 'http://192.0.2.20:7275');
  assert.equal(f.execCalls(), 1);
  assert.deepEqual(f.removed, ['http://192.0.2.20:7275']);
  assert.equal(f.previous.focused, 1, 'focus returns to the previous element');
});

test('copyText falls back when the Clipboard API rejects or the bridge fails', async () => {
  const f = fakeWindow({
    bridge: { writeClipboard: async () => false },
    clipboard: { writeText: async () => { throw new Error('denied'); } },
  });
  assert.equal(await copyText('lan-value', f.from), true);
  assert.equal(f.selected(), 'lan-value');
  assert.equal(f.execCalls(), 1);
});

test('copyText reports failure when no copy path works', async () => {
  const f = fakeWindow({
    clipboard: { writeText: async () => { throw new Error('denied'); } },
    execResult: false,
  });
  assert.equal(await copyText('no-copy', f.from), false);
  assert.equal(f.execCalls(), 1);
  assert.deepEqual(f.removed, ['no-copy']);
});
