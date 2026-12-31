import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

// The Android launcher page (android-shell/www/index.html) is the only trusted
// page in the shell: it is the one that decides which servers the app is allowed
// to download for. So it must not put anything a server sends into innerHTML -
// a hostile /api/health body would otherwise run inside the page that holds that
// authority. These tests run the real page script against a minimal DOM and a
// hostile health response.

const LAUNCHER = path.resolve('android-shell/www/index.html');

/** Everything the launcher needs from an element. */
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
  listeners: Record<string, ((event: { stopPropagation: () => void }) => void)[]> = {};
  private text = '';
  private html = '';
  /** Every string ever assigned to innerHTML, so tests can inspect them. */
  static innerHTMLWrites: string[] = [];

  constructor(tagName: string) {
    this.tagName = tagName;
  }

  set innerHTML(value: string) {
    this.html = String(value);
    El.innerHTMLWrites.push(this.html);
    // Real DOM would parse the markup; the launcher only ever puts its own
    // static icons there, and only the fact that a child exists matters here.
    this.children = /<[a-z]/i.test(this.html) ? [new El('svg')] : [];
  }

  get innerHTML(): string {
    return this.html;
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

  getAttribute(name: string): string | null {
    return name in this.attrs ? this.attrs[name] : null;
  }

  appendChild(child: El): El {
    this.children.push(child);
    return child;
  }

  addEventListener(type: string, handler: (event: { stopPropagation: () => void }) => void) {
    (this.listeners[type] ??= []).push(handler);
  }

  click() {
    for (const handler of this.listeners.click ?? []) handler({ stopPropagation: () => {} });
  }

  focus() {}

  scrollIntoView() {}

  /** All text in this subtree, the way a user would read it. */
  allText(): string {
    return [this.text, ...this.children.map(child => child.allText())].join(' ');
  }

  /** Depth-first search for the simple selectors the page uses. */
  find(selector: string): El | null {
    const match = (node: El) => {
      if (selector.startsWith('[')) {
        const name = selector.slice(1, -1).split('=')[0];
        return name in node.attrs;
      }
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

/** Runs the launcher page script with fakes for the browser and the bridge. */
function boot(healthBody: unknown) {
  const html = fs.readFileSync(LAUNCHER, 'utf8');
  const start = html.indexOf('<script>');
  const end = html.indexOf('</script>', start);
  assert.ok(start >= 0 && end > start, 'launcher page has an inline script');
  const script = html.slice(start + '<script>'.length, end);

  const elements = new Map<string, El>(IDS.map(id => [id, new El('div')]));
  const store = () => {
    const map = new Map<string, string>();
    return {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => { map.set(key, String(value)); },
      removeItem: (key: string) => { map.delete(key); },
      clear: () => { map.clear(); },
    };
  };
  const posted: any[] = [];
  const fetches: string[] = [];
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
    localStorage: store(),
    sessionStorage: store(),
    location,
    confirm: () => false,
    caches: undefined,
    URL,
    URLSearchParams,
    performance: { now: () => Date.now() },
    AbortController: class { signal = {}; abort() {} },
    setTimeout: (fn: () => void) => { const id = nextTimer++; timers.set(id, fn); return id; },
    clearTimeout: (id?: number) => { if (id !== undefined) timers.delete(id); },
    fetch: (url: string) => {
      fetches.push(String(url));
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(healthBody) });
    },
  };
  sandbox.window = sandbox;
  sandbox.PapilotShell = { postMessage: (message: string) => posted.push(JSON.parse(message)) };
  vm.runInNewContext(script, sandbox, { filename: 'android-shell/www/index.html' });

  const el = (id: string) => elements.get(id)!;
  const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
  return { el, posted, fetches, location, timers, settle, runTimers: () => { const fn = [...timers.values()]; timers.clear(); fn.forEach(run => run()); } };
}

const MALICIOUS_VERSION = '<img src=x onerror="window.__pwned=1">9.9.9';

test('a hostile /api/health version never reaches the page as markup', async () => {
  El.innerHTMLWrites.length = 0;
  const page = boot({ name: 'Papilot', version: MALICIOUS_VERSION });

  page.el('f-url').value = 'https://papilot.example.com';
  page.el('test-btn').click();
  await page.settle();

  assert.deepEqual(page.fetches, ['https://papilot.example.com/api/health']);
  assert.match(page.el('test-result').className, /\bok\b/);
  // The response is shown, but only as text.
  assert.match(page.el('test-result').allText(), /9\.9\.9/);
  const writes = El.innerHTMLWrites.join('\n');
  assert.doesNotMatch(writes, /<img/i);
  assert.doesNotMatch(writes, /onerror/i);
  // No write carries the payload: every dynamic value went through textContent.
  assert.doesNotMatch(writes, /9\.9\.9/);
  assert.equal((page as unknown as { __pwned?: number }).__pwned, undefined);
});

test('addresses with credentials, a path or a query are refused before any request', async () => {
  const page = boot({ name: 'Papilot', version: '1.0.0' });

  for (const address of [
    'http://user:pass@192.0.2.10:7275',
    'http://192.0.2.10:7275/papilot',
    'http://192.0.2.10:7275/?workspace=1',
    'http://192.0.2.10:7275/#papers',
  ]) {
    page.el('f-url').value = address;
    page.el('test-btn').click();
    await page.settle();
    assert.match(page.el('test-result').className, /\berr\b/, address);
  }
  assert.deepEqual(page.fetches, []);

  // A plain origin is accepted, with or without the scheme.
  page.el('f-url').value = '192.0.2.10:7275';
  page.el('test-btn').click();
  await page.settle();
  assert.deepEqual(page.fetches, ['http://192.0.2.10:7275/api/health']);
});

test('the native allowlist gets the whole list, so deletions revoke authorization', async () => {
  const page = boot({ name: 'Papilot', version: '1.0.0' });

  // The first render already tells the shell there is nothing to authorize.
  assert.deepEqual(page.posted.at(-1), { op: 'setServers', urls: [] });

  page.el('f-url').value = '192.0.2.10:7275';
  page.el('f-name').value = 'Home';
  page.el('test-btn').click();
  await page.settle();
  page.el('save-btn').click();
  await page.settle();
  assert.deepEqual(page.posted.at(-1), { op: 'setServers', urls: ['http://192.0.2.10:7275'] });

  // Delete the only server: the next push is empty, which drops its authorization.
  const card = page.el('servers').children[0];
  assert.ok(card, 'the saved server is rendered');
  card.find('.icon-btn')!.click();
  page.el('delete-btn').click();
  await page.settle();
  assert.deepEqual(page.posted.at(-1), { op: 'setServers', urls: [] });
});

test('connecting opens the saved server from the launcher origin', async () => {
  const page = boot({ name: 'Papilot', version: '1.0.0' });
  page.el('f-url').value = '192.0.2.10:7275';
  page.el('test-btn').click();
  await page.settle();
  page.el('save-btn').click();
  await page.settle();

  page.runTimers();
  await page.settle();
  assert.match(page.location.href, /^http:\/\/192\.0\.2\.10:7275\?/);
  assert.match(page.location.href, /papilot_launch=/);
});
