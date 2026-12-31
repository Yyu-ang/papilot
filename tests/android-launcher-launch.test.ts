import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

// The launcher page (android-shell/www/index.html) is what the app shows when
// nothing is bundled or when there is no server to open: a saved address opens
// Papilot directly, no address shows the setup screen, and an address that does
// not answer keeps the user inside the app instead of a raw net::ERR_* page.
// These tests run the real page script against a minimal DOM.

const LAUNCHER = path.resolve('android-shell/www/index.html');

/**
 * Enough of the markup the launcher builds to answer its own queries
 * (`[data-name]`, `.addr`, `.icon-btn`, ...): nested elements with their
 * class and attributes, plus the text between the tags.
 */
function parseMarkup(html: string): El[] {
  const root = new El('root');
  const stack: El[] = [root];
  const tokens = /<\/?([a-zA-Z][\w-]*)((?:\s+[^>]*?)?)\/?>|([^<]+)/g;
  let token: RegExpExecArray | null;
  while ((token = tokens.exec(html))) {
    if (!token[1]) {
      const text = (token[3] ?? '').trim();
      if (text) stack[stack.length - 1].appendText(text);
      continue;
    }
    if (token[0].startsWith('</')) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const node = new El(token[1].toLowerCase());
    // Attributes may be bare (`data-name`, `data-dot`), as the launcher writes them.
    const attribute = /([\w-]+)(?:="([^"]*)")?/g;
    let match: RegExpExecArray | null;
    while ((match = attribute.exec(token[2] ?? ''))) {
      if (match[1] === 'class') node.className = match[2] ?? '';
      else node.attrs[match[1]] = match[2] ?? '';
    }
    stack[stack.length - 1].children.push(node);
    if (!token[0].endsWith('/>')) stack.push(node);
  }
  return root.children;
}

class El {
  tagName: string;
  className = '';
  hidden = false;
  disabled = false;
  value = '';
  type = '';
  style: Record<string, string> = {};
  children: El[] = [];
  attrs: Record<string, string> = {};
  listeners: Record<string, (() => void)[]> = {};
  text = '';
  html = '';
  static innerHTMLWrites: string[] = [];

  constructor(tagName: string) {
    this.tagName = tagName;
  }

  set innerHTML(value: string) {
    this.html = String(value);
    El.innerHTMLWrites.push(this.html);
    this.children = parseMarkup(this.html);
  }

  /** Raw text inside this element, as the parser sees it. */
  appendText(value: string) {
    this.text += value;
  }

  get innerHTML(): string {
    // A real element serialises whatever is in it, so rendering through the DOM
    // API (createElement/appendChild) is as visible here as an innerHTML write.
    return this.children.length ? this.children.map(child => child.serialize()).join('') : this.html;
  }

  serialize(): string {
    const className = this.className ? ` class="${this.className}"` : '';
    const attributes = Object.entries(this.attrs).map(([name, value]) => ` ${name}="${value}"`).join('');
    return `<${this.tagName}${className}${attributes}>${this.children.map(child => child.serialize()).join('')}${this.text}</${this.tagName}>`;
  }

  set textContent(value: string) {
    this.text = String(value);
    this.children = [];
  }

  get textContent(): string {
    return this.text;
  }

  get firstElementChild(): El | null {
    return this.children[0] ?? null;
  }

  setAttribute(name: string, value: string) {
    this.attrs[name] = String(value);
  }

  appendChild(child: El): El {
    this.children.push(child);
    return child;
  }

  addEventListener(type: string, handler: () => void) {
    (this.listeners[type] ??= []).push(handler);
  }

  click() {
    for (const handler of this.listeners.click ?? []) handler();
  }

  focus() {}

  scrollIntoView() {}

  find(selector: string): El | null {
    const match = (node: El) => {
      if (selector.startsWith('[')) return selector.slice(1, -1).split('=')[0] in node.attrs;
      if (selector.startsWith('.')) return node.className.split(/\s+/).includes(selector.slice(1));
      return false;
    };
    for (const child of this.children) {
      if (match(child)) return child;
      const nested = child.find(selector);
      if (nested) return nested;
    }
    return null;
  }

  querySelector(selector: string): El | null {
    return this.find(selector);
  }
}

const IDS = [
  'add-panel', 'add-toggle', 'cancel-btn', 'count', 'delete-btn', 'f-name', 'f-url', 'form-title',
  'ov-addr', 'ov-bar', 'ov-cancel', 'ov-err', 'ov-icon', 'ov-msg', 'ov-open', 'ov-retry', 'ov-title',
  'overlay', 'refresh', 'reset', 'save-btn', 'servers', 'test-btn', 'test-result',
];

/**
 * The page's own storage keys, read from the page so the test cannot drift from
 * it (the server list key is a build-specific string).
 */
function storageKeys(script: string): { servers: string; old: string } {
  const servers = script.match(/var KEY = '([^']+)'/)?.[1];
  const old = script.match(/var OLD_KEY = '([^']+)'/)?.[1];
  assert.ok(servers && old, 'the launcher defines its storage keys');
  return { servers, old };
}

/** Runs the launcher page with fakes for storage, the bridge and the health probe. */
function boot(options: { servers?: unknown[]; launched?: boolean; reachable: boolean }) {
  const html = fs.readFileSync(LAUNCHER, 'utf8');
  const start = html.indexOf('<script>');
  const end = html.indexOf('</script>', start);
  assert.ok(start >= 0 && end > start, 'the launcher page has an inline script');
  const script = html.slice(start + '<script>'.length, end);
  const keys = storageKeys(script);

  const elements = new Map<string, El>(IDS.map(id => [id, new El('div')]));
  const store = (initial: Record<string, string> = {}) => {
    const map = new Map<string, string>(Object.entries(initial));
    return {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => { map.set(key, String(value)); },
      removeItem: (key: string) => { map.delete(key); },
      clear: () => { map.clear(); },
    };
  };
  const timers = new Map<number, () => void>();
  let nextTimer = 1;
  const location = { href: '' };
  const sandbox: Record<string, unknown> = {
    document: {
      documentElement: new El('html'),
      getElementById: (id: string) => elements.get(id) ?? null,
      createElement: (tag: string) => new El(tag),
      querySelectorAll: () => [] as El[],
    },
    navigator: { language: 'en-US' },
    localStorage: store(options.servers ? { [keys.servers]: JSON.stringify(options.servers) } : {}),
    sessionStorage: store(options.launched ? { [`${keys.old}.launched`]: '1' } : {}),
    location,
    confirm: () => false,
    URL,
    URLSearchParams,
    performance: { now: () => Date.now() },
    AbortController: class { signal = {}; abort() {} },
    setTimeout: (fn: () => void) => { const id = nextTimer++; timers.set(id, fn); return id; },
    clearTimeout: (id?: number) => { if (id !== undefined) timers.delete(id); },
    fetch: () => options.reachable
      ? Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ name: 'Papilot', version: '0.18.0' }) })
      : Promise.reject(new Error('connection refused')),
  };
  sandbox.window = sandbox;
  sandbox.PapilotShell = { registerServer: () => {} };
  vm.runInNewContext(script, sandbox, { filename: 'android-shell/www/index.html' });

  const el = (id: string) => elements.get(id)!;
  const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
  const runTimers = () => { const pending = [...timers.values()]; timers.clear(); pending.forEach(run => run()); };
  return { el, location, settle, runTimers };
}

test('no saved address shows the setup screen and connects nowhere', async () => {
  const page = boot({ reachable: true });
  await page.settle();

  assert.match(page.el('servers').innerHTML, /class="empty"/, 'the launcher renders its empty state');
  assert.match(page.el('servers').innerHTML, /No servers yet/);
  assert.equal(page.el('add-toggle').listeners.click?.length, 1, 'adding a server is offered');
  assert.equal(page.location.href, '', 'nothing is opened without an address');
  assert.equal(page.el('overlay').className, '');
});

test('a saved reachable address opens Papilot directly', async () => {
  const page = boot({ servers: [{ id: 's1', name: 'Home', url: 'http://192.0.2.10:7275', lastUsed: 1 }], reachable: true });
  await page.settle();

  page.runTimers(); // the launcher's auto-connect
  await page.settle();
  page.runTimers(); // the health check leads to the navigation
  await page.settle();

  assert.match(page.location.href, /^http:\/\/192\.0\.2\.10:7275\?/);
  assert.match(page.location.href, /papilot_launch=/);
  assert.equal(page.el('overlay').className, 'show', 'the connecting overlay is up');
});

test('a saved unreachable address stays in the app with retry and change options', async () => {
  const page = boot({ servers: [{ id: 's1', name: 'Home', url: 'http://192.0.2.10:7275', lastUsed: 1 }], reachable: false });
  await page.settle();

  page.runTimers();
  await page.settle();
  page.runTimers();
  await page.settle();

  // The launcher shows its own overlay; it never navigates, so the WebView
  // cannot end up on a raw net::ERR_* page behind it.
  assert.equal(page.location.href, '', 'a reachable-looking but dead address is not opened');
  assert.equal(page.el('overlay').className, 'show');
  assert.equal(page.el('ov-retry').hidden, false, 'retrying is offered');
  assert.match(page.el('ov-title').textContent, /Cannot reach/);
});

test('returning from the workspace keeps the launcher editable instead of auto-connecting', async () => {
  const page = boot({ servers: [{ id: 's1', name: 'Home', url: 'http://192.0.2.10:7275', lastUsed: 1 }], launched: true, reachable: true });
  await page.settle();
  page.runTimers();
  await page.settle();

  assert.equal(page.location.href, '');
  assert.equal(page.el('servers').children.length, 1, 'the saved server is listed to edit');
  assert.equal(page.el('servers').children[0].className, 'card');
  assert.equal(page.el('overlay').className, '', 'no auto-connect on the way back from the workspace');
});
