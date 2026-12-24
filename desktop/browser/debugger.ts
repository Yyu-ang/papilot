import type { WebContents } from 'electron';
import { BrowserProtocolError } from './protocol.js';

type Consumer = 'dialogs' | symbol;

interface Connection {
  owned: boolean;
  consumers: Set<Consumer>;
  inputActive: boolean;
  expectedDetach: boolean;
  detachListeners: Set<() => void>;
}

const connections = new WeakMap<WebContents, Connection>();
const inputQueues = new WeakMap<WebContents, Promise<unknown>>();

export type BrowserInputSend = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

function connectionFor(contents: WebContents): Connection {
  let conn = connections.get(contents);
  if (!conn) {
    conn = {
      owned: false,
      consumers: new Set(),
      inputActive: false,
      expectedDetach: false,
      detachListeners: new Set(),
    };
    connections.set(contents, conn);
    const current = conn;
    contents.debugger.on('detach', () => {
      const expected = current.expectedDetach;
      current.expectedDetach = false;
      current.owned = false;
      current.inputActive = false;
      if (expected) return;
      current.consumers.clear();
      for (const listener of [...current.detachListeners]) {
        try { listener(); } catch { /* ignore */ }
      }
    });
  }
  return conn;
}

export function isBrowserInputActive(contents: WebContents): boolean {
  return connections.get(contents)?.inputActive === true;
}

export function observeDebuggerDetach(contents: WebContents, listener: () => void): () => void {
  const conn = connectionFor(contents);
  conn.detachListeners.add(listener);
  return () => { conn.detachListeners.delete(listener); };
}

export function ensureBrowserDebugger(contents: WebContents, consumer: Consumer): WebContents['debugger'] {
  if (contents.isDestroyed()) {
    throw new BrowserProtocolError('PAGE_NOT_READY', 'Browser page is closed.');
  }
  const conn = connectionFor(contents);
  if (!contents.debugger.isAttached()) {
    contents.debugger.attach('1.3');
    conn.owned = true;
  }
  conn.consumers.add(consumer);
  return contents.debugger;
}

export function releaseBrowserDebugger(contents: WebContents, consumer: Consumer): void {
  const conn = connections.get(contents);
  if (!conn) return;
  conn.consumers.delete(consumer);
  if (conn.consumers.size > 0 || !conn.owned) return;
  conn.owned = false;
  if (!contents.isDestroyed() && contents.debugger.isAttached()) {
    conn.expectedDetach = true;
    try { contents.debugger.detach(); } catch { /* ignore */ }
  }
}

export async function withBrowserDebugger<T>(
  contents: WebContents,
  work: (dbg: WebContents['debugger']) => Promise<T>,
): Promise<T> {
  const lease = Symbol('automation');
  const dbg = ensureBrowserDebugger(contents, lease);
  try {
    return await work(dbg);
  } finally {
    releaseBrowserDebugger(contents, lease);
  }
}

/**
 * Serializes synthetic CDP input on a WebContents, marks inputActive so human
 * takeover listeners ignore our own synthetic events, and enables focus
 * emulation so offscreen/parked tabs receive focus/keyboard events properly.
 */
export function runSerializedInput<T>(
  contents: WebContents,
  work: (send: BrowserInputSend) => Promise<T>,
  options: { signal?: AbortSignal; assertAllowed?: () => void } = {},
): Promise<T> {
  const check = () => {
    options.assertAllowed?.();
    if (options.signal?.aborted) {
      throw new BrowserProtocolError('OPERATION_ABORTED', 'Browser operation was aborted.');
    }
    if (contents.isDestroyed()) {
      throw new BrowserProtocolError('PAGE_NOT_READY', 'Browser page is closed.');
    }
  };
  const task = (inputQueues.get(contents) ?? Promise.resolve()).catch(() => undefined).then(async () => {
    check();
    return withBrowserDebugger(contents, async dbg => {
      const conn = connectionFor(contents);
      conn.inputActive = true;
      try {
        await dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
        check();
        return await work(async (method, params) => {
          const isRelease = (method === 'Input.dispatchKeyEvent' && params?.type === 'keyUp') ||
            (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased');
          if (!isRelease) check();
          return dbg.sendCommand(method, params);
        });
      } finally {
        conn.inputActive = false;
        if (!contents.isDestroyed() && dbg.isAttached()) {
          await dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {});
        }
      }
    });
  });
  inputQueues.set(contents, task);
  void task.finally(() => {
    if (inputQueues.get(contents) === task) inputQueues.delete(contents);
  }).catch(() => undefined);
  return task;
}

interface KeyDescription {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  text: string;
}

const NAMED_KEYS: Record<string, [string, number, string?]> = {
  Enter: ['Enter', 13, '\r'],
  Tab: ['Tab', 9],
  Backspace: ['Backspace', 8],
  Escape: ['Escape', 27],
  Delete: ['Delete', 46],
  Insert: ['Insert', 45],
  Home: ['Home', 36],
  End: ['End', 35],
  PageUp: ['PageUp', 33],
  PageDown: ['PageDown', 34],
  ArrowLeft: ['ArrowLeft', 37],
  ArrowUp: ['ArrowUp', 38],
  ArrowRight: ['ArrowRight', 39],
  ArrowDown: ['ArrowDown', 40],
  ' ': ['Space', 32, ' '],
};

const KEY_ALIASES: Record<string, string> = {
  Esc: 'Escape',
  Space: ' ',
  Spacebar: ' ',
  Return: 'Enter',
  Left: 'ArrowLeft',
  Up: 'ArrowUp',
  Right: 'ArrowRight',
  Down: 'ArrowDown',
};

const PUNCTUATION = [
  [';', ':', 'Semicolon', 186],
  ['=', '+', 'Equal', 187],
  [',', '<', 'Comma', 188],
  ['-', '_', 'Minus', 189],
  ['.', '>', 'Period', 190],
  ['/', '?', 'Slash', 191],
  ['`', '~', 'Backquote', 192],
  ['[', '{', 'BracketLeft', 219],
  ['\\', '|', 'Backslash', 220],
  [']', '}', 'BracketRight', 221],
  ["'", '"', 'Quote', 222],
] as const;

const MAC_EDIT_COMMANDS: Record<string, string> = {
  a: 'selectAll',
  c: 'copy',
  x: 'cut',
  v: 'paste',
  z: 'undo',
};

function describeKey(raw: string, shift: boolean): KeyDescription {
  let key = Object.hasOwn(KEY_ALIASES, raw) ? KEY_ALIASES[raw]! : raw;
  let code = '';
  let keyCode = 0;
  let text = '';
  const named = Object.hasOwn(NAMED_KEYS, key) ? NAMED_KEYS[key] : undefined;
  if (named !== undefined) {
    [code, keyCode, text = ''] = named;
  } else if (/^[a-z]$/i.test(key)) {
    code = `Key${key.toUpperCase()}`;
    keyCode = key.toUpperCase().charCodeAt(0);
    if (shift) key = key.toUpperCase();
    text = key;
  } else if (/^[0-9]$/.test(key)) {
    code = `Digit${key}`;
    keyCode = key.charCodeAt(0);
    if (shift) key = ')!@#$%^&*('[Number(key)]!;
    text = key;
  } else if (/^F(?:[1-9]|1[0-9]|2[0-4])$/.test(key)) {
    code = key;
    keyCode = 111 + Number(key.slice(1));
  } else {
    const symbol = PUNCTUATION.find(([plain, shifted]) => key === plain || key === shifted);
    const digit = ')!@#$%^&*('.indexOf(key);
    if (symbol !== undefined) {
      code = symbol[2];
      keyCode = symbol[3];
      if (shift) key = symbol[1];
    } else if (key.length === 1 && digit >= 0) {
      code = `Digit${digit}`;
      keyCode = 48 + digit;
    } else if (!/^.$/u.test(key)) {
      throw new BrowserProtocolError('INVALID_REQUEST', `Unsupported key name: "${raw}".`);
    }
    text = key;
  }
  return { key, code, windowsVirtualKeyCode: keyCode, text };
}

export async function dispatchBrowserKeys(send: BrowserInputSend, keys: readonly string[]): Promise<void> {
  const modifierBits: Record<string, number> = {
    Alt: 1,
    Control: 2,
    Meta: 4,
    Shift: 8,
    ControlOrMeta: process.platform === 'darwin' ? 4 : 2,
  };
  let modifiers = 0;
  const ordinary: string[] = [];
  for (const key of keys) {
    if (Object.hasOwn(modifierBits, key)) modifiers |= modifierBits[key]!;
    else ordinary.push(key);
  }
  if (ordinary.length === 0) {
    throw new BrowserProtocolError('INVALID_REQUEST', 'Provide at least one non-modifier key.');
  }
  const descriptions = ordinary.map(key => describeKey(key, (modifiers & 8) !== 0));
  const pressed: Record<string, unknown>[] = [];
  let failure: unknown;
  try {
    for (const desc of descriptions) {
      const { text, ...key } = desc;
      const printable = (modifiers & 7) === 0 ? text : '';
      const lower = String(key.key).toLowerCase();
      const editing = process.platform !== 'darwin' ? undefined
        : modifiers === 4 ? MAC_EDIT_COMMANDS[lower]
        : modifiers === 12 && lower === 'z' ? 'redo'
        : undefined;
      pressed.push(key);
      await send('Input.dispatchKeyEvent', {
        ...key,
        modifiers,
        type: printable ? 'keyDown' : 'rawKeyDown',
        ...(printable ? { text: printable, unmodifiedText: text } : {}),
        ...(editing ? { commands: [editing] } : {}),
      });
    }
  } catch (error) {
    failure = error;
  }
  for (const key of pressed.reverse()) {
    try {
      await send('Input.dispatchKeyEvent', { ...key, modifiers, type: 'keyUp' });
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure !== undefined) throw failure;
}
