import { randomUUID } from 'node:crypto';
import { nativeImage, type WebContents } from 'electron';
import { buildAcademicReaderScript, type AcademicSnapshot, type AcademicSnapshotOptions } from './academic-reader.js';
import { dispatchBrowserKeys, runSerializedInput, withBrowserDebugger } from './debugger.js';
import {
  BrowserProtocolError,
  type BrowserElementItem,
  type BrowserElementsSnapshot,
  type BrowserImagePayload,
  type BrowserMouseButton,
  type BrowserTextBlock,
  type BrowserTextSnapshot,
  type BrowserVisualSnapshotMeta,
} from './protocol.js';

const AUTOMATION_WORLD_ID = 1001;
const SCRIPT_TIMEOUT_MS = 15_000;
const CAPTURE_TIMEOUT_MS = 10_000;
const MAX_IMAGE_EDGE_PX = 1600;
const MAX_ELEMENT_ITEMS = 1200;
const MAX_CACHED_READS = 32;
const MAX_VISUAL_SNAPSHOTS = 24;
const MAX_RETAINED_SCREENSHOT_BYTES = 16 * 1024 * 1024;
const SENSITIVE_AUTOCOMPLETE = ['current-password', 'new-password', 'one-time-code', 'cc-number', 'cc-csc'];

export interface PageTarget {
  tabId: string;
  webContents: WebContents;
  generation: number;
  committed: boolean;
  url: string;
  title: string;
  keepRendering: () => () => void;
  assertAllowed: () => void;
  hasBlockingDialog: () => boolean;
}

interface CachedTextRead {
  owner: string;
  snapshotId: string;
  url: string;
  title: string;
  scope: 'viewport' | 'document' | 'element';
  blocks: BrowserTextBlock[];
  scanTruncated: boolean;
  maxChars: number;
}

interface CachedElementsRead {
  owner: string;
  snapshotId: string;
  url: string;
  title: string;
  scope: 'viewport' | 'document';
  elements: BrowserElementItem[];
  scanTruncated: boolean;
  limit: number;
  maxChars: number;
}

interface VisualRecord {
  snapshotId: string;
  tabId: string;
  webContentsId: number;
  generation: number;
  imageWidth: number;
  imageHeight: number;
  cssWidth: number;
  cssHeight: number;
  deviceScaleFactor: number;
  originalPng: Buffer | null;
  originalWidth: number;
  originalHeight: number;
}

const textCache = new Map<string, CachedTextRead>();
const elementsCache = new Map<string, CachedElementsRead>();
const visualCache = new Map<string, VisualRecord>();

export function clearTabSnapshots(tabId: string): void {
  const prefix = `${tabId}:`;
  for (const [key, entry] of [...textCache.entries()]) {
    if (entry.owner.startsWith(prefix)) textCache.delete(key);
  }
  for (const [key, entry] of [...elementsCache.entries()]) {
    if (entry.owner.startsWith(prefix)) elementsCache.delete(key);
  }
  for (const [id, record] of [...visualCache.entries()]) {
    if (record.tabId === tabId) visualCache.delete(id);
  }
}

function ownerKey(target: PageTarget): string {
  return `${target.tabId}:${target.webContents.id}:${target.generation}`;
}

function putBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function parseCursor(cursor: string): { key: string; offset: number } {
  const idx = cursor.lastIndexOf(':');
  if (idx <= 0) {
    throw new BrowserProtocolError('SNAPSHOT_EXPIRED', 'Invalid pagination cursor; capture a fresh snapshot.');
  }
  const key = cursor.slice(0, idx);
  const offset = Number(cursor.slice(idx + 1));
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new BrowserProtocolError('SNAPSHOT_EXPIRED', 'Invalid pagination cursor offset; capture a fresh snapshot.');
  }
  return { key, offset };
}

function assertNotBlockedByDialog(target: PageTarget): void {
  if (target.hasBlockingDialog()) {
    throw new BrowserProtocolError(
      'DIALOG_BLOCKING',
      'A JavaScript dialog (alert/confirm/prompt) is open on this tab. Call dialog_get and dialog_respond before reading or interacting with the page.',
    );
  }
}

async function runIsolated<T>(contents: WebContents, code: string, timeoutMs = SCRIPT_TIMEOUT_MS, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) {
    throw new BrowserProtocolError('OPERATION_ABORTED', 'Browser operation was aborted.');
  }
  if (contents.isDestroyed()) {
    throw new BrowserProtocolError('PAGE_NOT_READY', 'Browser page is closed.');
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const script = contents.executeJavaScriptInIsolatedWorld(AUTOMATION_WORLD_ID, [{ code }], true) as Promise<T>;
  script.catch(() => {});
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new BrowserProtocolError('PAGE_NOT_READY', 'The page did not respond in time. Check dialog_get for an open dialog or retry after it finishes loading.'));
    }, timeoutMs);
    onAbort = () => reject(new BrowserProtocolError('OPERATION_ABORTED', 'Browser operation was aborted.'));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  timeout.catch(() => {});
  try {
    return await Promise.race([script, timeout]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}

const ELEMENT_SEMANTICS_SRC = `(() => {
  const sensitiveTokens = ${JSON.stringify(SENSITIVE_AUTOCOMPLETE)};
  const hasSensitiveAttr = (el) => {
    const ac = (el.getAttribute && el.getAttribute('autocomplete') || '').trim().toLowerCase().split(/\\s+/);
    if (ac.some(t => sensitiveTokens.includes(t))) return true;
    return el.tagName === 'INPUT' && (el.getAttribute('type') || 'text').trim().toLowerCase() === 'password';
  };
  const isSensitive = (el) => {
    for (let cur = el; cur; cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null) {
      if (hasSensitiveAttr(cur)) return true;
    }
    return false;
  };
  const textOf = (el) => ((el.innerText || el.textContent || '')).replace(/\\s+/g, ' ').trim();
  const roleOf = (el) => {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (/^h[1-6]$/.test(tag)) return 'heading';
    if (tag === 'input') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'checkbox' || type === 'radio') return type;
      if (type === 'button' || type === 'submit' || type === 'reset') return 'button';
      if (type === 'range') return 'slider';
      if (type === 'search') return el.list ? 'combobox' : 'searchbox';
      if (type === 'number') return 'spinbutton';
      return 'textbox';
    }
    return el.isContentEditable ? 'textbox' : 'generic';
  };
  const nameOf = (el) => {
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const label = labelledBy.split(/\\s+/).map(id => document.getElementById(id)?.textContent || '').join(' ').replace(/\\s+/g, ' ').trim();
      if (label) return label;
    }
    const direct = el.getAttribute('aria-label') || el.getAttribute('alt') || el.getAttribute('title');
    if (direct) return direct.trim();
    if (el.labels && el.labels.length) {
      const label = Array.from(el.labels).map(textOf).join(' ').trim();
      if (label) return label;
    }
    return (el.getAttribute('placeholder') || (isSensitive(el) ? '' : textOf(el))).trim();
  };
  return { isSensitive, textOf, roleOf, nameOf };
})`;

function collectTextScript(scope: { kind: 'viewport' | 'document' | 'element'; snapshotId?: string; ref?: string }): string {
  return `(() => {
    const scope = ${JSON.stringify(scope)};
    const state = globalThis.__papilotBrowserElements;
    const root = scope.kind === 'element'
      ? (state && state.snapshotId === scope.snapshotId ? state.elements.get(scope.ref) : null)
      : document.body;
    if (!root || !root.isConnected) {
      return { errorCode: scope.kind === 'element' ? 'STALE_ELEMENT' : 'PAGE_NOT_READY', message: scope.kind === 'element' ? 'Element reference is stale; call elements_snapshot again.' : 'Page body is not ready.' };
    }
    const sensitiveTokens = ${JSON.stringify(SENSITIVE_AUTOCOMPLETE)};
    const groups = [];
    let scanned = 0;
    let chars = 0;
    let scanTruncated = false;
    const parentOf = (node) => node.assignedSlot || node.parentElement || (node.getRootNode && node.getRootNode().host) || null;
    const ownerOf = (node) => {
      let fallback = null;
      for (let p = parentOf(node); p; p = parentOf(p)) {
        const tag = p.tagName.toLowerCase();
        if (tag === 'tr') return { element: p, kind: 'table-row' };
        if (tag === 'li') return { element: p, kind: 'list-item' };
        if (/^h[1-6]$/.test(tag)) return { element: p, kind: 'heading' };
        if (!fallback && /^(p|pre|blockquote|div|section|article)$/.test(tag)) fallback = p;
        if (p === root) break;
      }
      return { element: fallback || root, kind: 'paragraph' };
    };
    const stack = [root];
    while (stack.length) {
      if (++scanned > 12000 || chars >= 256000) { scanTruncated = true; break; }
      const node = stack.pop();
      if (node.nodeType === 1) {
        if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|INPUT|TEXTAREA|SELECT)$/.test(node.tagName)) continue;
        const ac = (node.getAttribute('autocomplete') || '').toLowerCase().split(/\\s+/);
        if (ac.some(t => sensitiveTokens.includes(t))) continue;
        const style = getComputedStyle(node);
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || Number(style.opacity) === 0) continue;
        const children = node.tagName === 'SLOT' ? node.assignedNodes({ flatten: true }) : (node.shadowRoot ? node.shadowRoot.childNodes : node.childNodes);
        for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
      } else if (node.nodeType === 3 && node.nodeValue) {
        const parent = parentOf(node);
        if (!parent) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        if (range.getClientRects().length === 0) continue;
        const rect = range.getBoundingClientRect();
        if (scope.kind === 'viewport') {
          if (rect.bottom <= 0 || rect.right <= 0 || rect.top >= innerHeight || rect.left >= innerWidth) continue;
        }
        const owner = ownerOf(node);
        let group = groups[groups.length - 1];
        if (!group || group.element !== owner.element) { group = { element: owner.element, kind: owner.kind, pieces: [], lastRect: null }; groups.push(group); }
        const remaining = 256000 - chars;
        const val = node.nodeValue.slice(0, remaining);
        const prev = group.lastRect;
        if (prev && (rect.top >= prev.bottom - 0.5 || rect.left > prev.right + 1)) group.pieces.push(' ');
        group.pieces.push(val);
        group.lastRect = rect;
        chars += val.length;
        if (val.length < node.nodeValue.length) { scanTruncated = true; break; }
      }
    }
    const blocks = [];
    let index = 0;
    for (const g of groups) {
      const text = g.pieces.join('').replace(/\\s+/g, ' ').trim();
      if (!text) continue;
      const id = 'b' + (++index);
      let offset = 0;
      let part = 0;
      while (offset < text.length) {
        if (blocks.length >= 2000) { scanTruncated = true; break; }
        let end = Math.min(offset + 512, text.length);
        if (end < text.length && /[\\uD800-\\uDBFF]/.test(text[end - 1])) end--;
        blocks.push({ id, kind: g.kind, text: text.slice(offset, end), part: ++part, continued: end < text.length });
        offset = end;
      }
      if (blocks.length >= 2000) { scanTruncated = true; break; }
    }
    return { blocks, scanTruncated };
  })()`;
}

export async function readAcademicSnapshot(
  target: PageTarget,
  options: AcademicSnapshotOptions = {},
  signal?: AbortSignal,
): Promise<AcademicSnapshot> {
  assertNotBlockedByDialog(target);
  const raw = await runIsolated<AcademicSnapshot>(
    target.webContents,
    buildAcademicReaderScript(options),
    SCRIPT_TIMEOUT_MS,
    signal,
  );
  if (!raw || typeof raw !== 'object' || typeof raw.site !== 'string' || typeof raw.kind !== 'string') {
    throw new BrowserProtocolError('PAGE_NOT_READY', 'Academic reader could not parse the current page; try text_snapshot.');
  }
  return raw;
}

export async function readTextSnapshot(
  target: PageTarget,
  options: { scope?: 'viewport' | 'document' | 'element'; snapshotId?: string; ref?: string; cursor?: string; maxChars?: number },
  signal?: AbortSignal,
): Promise<BrowserTextSnapshot> {
  assertNotBlockedByDialog(target);
  const owner = ownerKey(target);
  let key: string;
  let offset = 0;
  if (options.cursor) {
    ({ key, offset } = parseCursor(options.cursor));
    const cached = textCache.get(key);
    if (!cached || cached.owner !== owner) {
      throw new BrowserProtocolError('SNAPSHOT_EXPIRED', 'Text snapshot cursor expired or page navigated; capture a fresh text_snapshot.');
    }
  } else {
    const scope = options.scope ?? 'document';
    const raw = await runIsolated<{ blocks?: BrowserTextBlock[]; scanTruncated?: boolean; errorCode?: 'STALE_ELEMENT' | 'PAGE_NOT_READY'; message?: string }>(
      target.webContents,
      collectTextScript({ kind: scope, snapshotId: options.snapshotId, ref: options.ref }),
      SCRIPT_TIMEOUT_MS,
      signal,
    );
    if (raw.errorCode) {
      throw new BrowserProtocolError(raw.errorCode, raw.message || 'Could not read page text.');
    }
    key = `txt-${randomUUID()}`;
    putBounded(textCache, key, {
      owner,
      snapshotId: key,
      url: target.url,
      title: target.title,
      scope,
      blocks: Array.isArray(raw.blocks) ? raw.blocks : [],
      scanTruncated: Boolean(raw.scanTruncated),
      maxChars: options.maxChars ?? 12_000,
    }, MAX_CACHED_READS);
  }
  const cached = textCache.get(key)!;
  const budget = options.maxChars ?? cached.maxChars;
  if (offset > cached.blocks.length) {
    throw new BrowserProtocolError('SNAPSHOT_EXPIRED', 'Invalid cursor offset; capture a fresh text_snapshot.');
  }
  const pageBlocks: BrowserTextBlock[] = [];
  let usedChars = 0;
  for (let i = offset; i < cached.blocks.length; i++) {
    const block = cached.blocks[i]!;
    const cost = block.text.length + 32;
    if (pageBlocks.length > 0 && usedChars + cost > budget) break;
    pageBlocks.push(block);
    usedChars += cost;
  }
  const nextOffset = offset + pageBlocks.length;
  const nextCursor = nextOffset < cached.blocks.length ? `${key}:${nextOffset}` : null;
  return {
    snapshotId: cached.snapshotId,
    url: cached.url,
    title: cached.title,
    scope: cached.scope,
    blocks: pageBlocks,
    total: cached.blocks.length,
    nextCursor,
    truncated: nextCursor !== null || cached.scanTruncated,
    scanTruncated: cached.scanTruncated,
  };
}

function collectElementsScript(snapshotId: string, options: { scope: 'viewport' | 'document'; role?: string; text?: string }): string {
  return `(() => {
    const snapshotId = ${JSON.stringify(snapshotId)};
    const opts = ${JSON.stringify(options)};
    const limit = ${MAX_ELEMENT_ITEMS};
    const { isSensitive, textOf, roleOf, nameOf } = (${ELEMENT_SEMANTICS_SRC})();
    let scanned = 0;
    let scanTruncated = false;
    const selector = 'a[href],button,input,select,textarea,[role],[contenteditable=""],[contenteditable="true"],[tabindex],[onclick]';
    const candidates = [];
    const seen = new Set();
    const deadline = performance.now() + 180;
    const roots = [document];
    while (roots.length > 0 && !scanTruncated) {
      const walker = document.createTreeWalker(roots.pop(), 1);
      let el;
      while ((el = walker.nextNode()) !== null) {
        if (++scanned > 12000 || performance.now() >= deadline) { scanTruncated = true; break; }
        if ((el.matches(selector) || (el.children.length === 0 && getComputedStyle(el).cursor === 'pointer')) && !seen.has(el)) {
          seen.add(el);
          candidates.push(el);
        }
        if (el.shadowRoot) roots.push(el.shadowRoot);
      }
    }
    const rendered = (el) => {
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || Number(style.opacity) === 0) return false;
      return el.getClientRects().length > 0;
    };
    const map = new Map();
    const elements = [];
    const filterText = opts.text ? opts.text.toLowerCase() : '';
    for (const el of candidates) {
      if (performance.now() >= deadline) { scanTruncated = true; break; }
      if (!rendered(el)) continue;
      const rect = el.getBoundingClientRect();
      const inViewport = rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth;
      if (opts.scope === 'viewport' && !inViewport) continue;
      const role = roleOf(el);
      if (opts.role && role !== opts.role) continue;
      const sensitive = isSensitive(el);
      const name = nameOf(el).slice(0, 400);
      const text = sensitive ? '' : textOf(el).slice(0, 600);
      if (filterText && !name.toLowerCase().includes(filterText) && !text.toLowerCase().includes(filterText)) continue;
      if (elements.length >= limit) { scanTruncated = true; break; }
      const ref = 'e' + (elements.length + 1);
      map.set(ref, el);
      const item = {
        ref,
        role,
        name,
        ...(text && text !== name ? { text } : {}),
        ...(!sensitive && typeof el.value === 'string' && el.value ? { value: el.value.slice(0, 600) } : {}),
        ...('disabled' in el && (el.disabled || el.matches(':disabled')) ? { disabled: true } : {}),
        ...('checked' in el && (el.type === 'checkbox' || el.type === 'radio') ? { checked: Boolean(el.checked) } : {}),
        ...(el.getAttribute('aria-expanded') !== null ? { expanded: el.getAttribute('aria-expanded') === 'true' } : {}),
        inViewport,
        bounds: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
      };
      elements.push(item);
    }
    globalThis.__papilotBrowserElements = { snapshotId, elements: map };
    return { snapshotId, elements, scanTruncated };
  })()`;
}

export async function readElementsSnapshot(
  target: PageTarget,
  options: { scope?: 'viewport' | 'document'; role?: string; text?: string; cursor?: string; limit?: number; maxChars?: number },
  signal?: AbortSignal,
): Promise<BrowserElementsSnapshot> {
  assertNotBlockedByDialog(target);
  const owner = ownerKey(target);
  let key: string;
  let offset = 0;
  if (options.cursor) {
    ({ key, offset } = parseCursor(options.cursor));
    const cached = elementsCache.get(key);
    if (!cached || cached.owner !== owner) {
      throw new BrowserProtocolError('SNAPSHOT_EXPIRED', 'Elements snapshot cursor expired or page navigated; capture a fresh elements_snapshot.');
    }
    const activeId = await runIsolated<string | null>(target.webContents, 'globalThis.__papilotBrowserElements?.snapshotId ?? null', SCRIPT_TIMEOUT_MS, signal).catch(() => null);
    if (activeId !== cached.snapshotId) {
      throw new BrowserProtocolError('SNAPSHOT_EXPIRED', 'Element references were replaced by a newer snapshot; capture a fresh elements_snapshot.');
    }
  } else {
    const scope = options.scope ?? 'viewport';
    const snapshotId = `el-${randomUUID()}`;
    const raw = await runIsolated<{ snapshotId: string; elements: BrowserElementItem[]; scanTruncated: boolean }>(
      target.webContents,
      collectElementsScript(snapshotId, { scope, role: options.role, text: options.text }),
      SCRIPT_TIMEOUT_MS,
      signal,
    );
    key = snapshotId;
    putBounded(elementsCache, key, {
      owner,
      snapshotId,
      url: target.url,
      title: target.title,
      scope,
      elements: Array.isArray(raw.elements) ? raw.elements : [],
      scanTruncated: Boolean(raw.scanTruncated),
      limit: options.limit ?? 80,
      maxChars: options.maxChars ?? 10_000,
    }, MAX_CACHED_READS);
  }
  const cached = elementsCache.get(key)!;
  const limit = options.limit ?? cached.limit;
  const budget = options.maxChars ?? cached.maxChars;
  if (offset > cached.elements.length) {
    throw new BrowserProtocolError('SNAPSHOT_EXPIRED', 'Invalid cursor offset; capture a fresh elements_snapshot.');
  }
  const slice: BrowserElementItem[] = [];
  let usedChars = 0;
  for (const el of cached.elements.slice(offset, offset + limit)) {
    const cost = JSON.stringify(el).length + 8;
    if (slice.length > 0 && usedChars + cost > budget) break;
    slice.push(el);
    usedChars += cost;
  }
  const nextOffset = offset + slice.length;
  const nextCursor = nextOffset < cached.elements.length ? `${key}:${nextOffset}` : null;
  return {
    snapshotId: cached.snapshotId,
    url: cached.url,
    title: cached.title,
    scope: cached.scope,
    elements: slice,
    total: cached.elements.length,
    nextCursor,
    truncated: nextCursor !== null || cached.scanTruncated,
    scanTruncated: cached.scanTruncated,
  };
}

interface PageMetrics {
  cssWidth: number;
  cssHeight: number;
  scrollX: number;
  scrollY: number;
  deviceScaleFactor: number;
}

async function readPageMetrics(contents: WebContents): Promise<PageMetrics> {
  const raw = await runIsolated<Record<string, unknown>>(
    contents,
    `({
      cssWidth: window.visualViewport?.width || innerWidth || 1280,
      cssHeight: window.visualViewport?.height || innerHeight || 720,
      scrollX: Number.isFinite(window.scrollX) ? window.scrollX : 0,
      scrollY: Number.isFinite(window.scrollY) ? window.scrollY : 0,
      deviceScaleFactor: Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1,
    })`,
  );
  return {
    cssWidth: typeof raw.cssWidth === 'number' && raw.cssWidth > 0 ? raw.cssWidth : 1280,
    cssHeight: typeof raw.cssHeight === 'number' && raw.cssHeight > 0 ? raw.cssHeight : 720,
    scrollX: typeof raw.scrollX === 'number' ? raw.scrollX : 0,
    scrollY: typeof raw.scrollY === 'number' ? raw.scrollY : 0,
    deviceScaleFactor: typeof raw.deviceScaleFactor === 'number' && raw.deviceScaleFactor > 0 ? raw.deviceScaleFactor : 1,
  };
}

function encodeScaledPng(image: Electron.NativeImage, maxEdge = MAX_IMAGE_EDGE_PX): { png: Buffer; width: number; height: number } {
  const size = image.getSize();
  const longest = Math.max(size.width, size.height);
  if (longest <= maxEdge || longest === 0) {
    return { png: image.toPNG(), width: size.width, height: size.height };
  }
  const scale = maxEdge / longest;
  const resized = image.resize({
    width: Math.max(1, Math.round(size.width * scale)),
    height: Math.max(1, Math.round(size.height * scale)),
    quality: 'good',
  });
  const nextSize = resized.getSize();
  return { png: resized.toPNG(), width: nextSize.width, height: nextSize.height };
}

export async function captureVisualSnapshot(
  target: PageTarget,
  signal?: AbortSignal,
): Promise<{ meta: BrowserVisualSnapshotMeta; image: BrowserImagePayload }> {
  assertNotBlockedByDialog(target);
  if (signal?.aborted) throw new BrowserProtocolError('OPERATION_ABORTED', 'Browser operation was aborted.');
  const release = target.keepRendering();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new BrowserProtocolError('PAGE_NOT_READY', 'Timed out capturing screenshot; retry after the page settles.')), CAPTURE_TIMEOUT_MS);
    onAbort = () => reject(new BrowserProtocolError('OPERATION_ABORTED', 'Browser operation was aborted.'));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  deadline.catch(() => {});
  try {
    const metricsPromise = readPageMetrics(target.webContents);
    metricsPromise.catch(() => {});
    const metrics = await Promise.race([metricsPromise, deadline]);
    const shot = await withBrowserDebugger(target.webContents, dbg => {
      const cmd = dbg.sendCommand('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }) as Promise<{ data?: string }>;
      cmd.catch(() => {});
      return Promise.race([cmd, deadline]);
    });
    if (!shot?.data) {
      throw new BrowserProtocolError('PAGE_NOT_READY', 'Browser page produced an empty screenshot.');
    }
    const originalPng = Buffer.from(shot.data, 'base64');
    const native = nativeImage.createFromBuffer(originalPng);
    if (native.isEmpty()) {
      throw new BrowserProtocolError('PAGE_NOT_READY', 'Browser page produced an empty screenshot.');
    }
    const origSize = native.getSize();
    const encoded = encodeScaledPng(native, MAX_IMAGE_EDGE_PX);
    const snapshotId = `vis-${randomUUID()}`;
    const retain = originalPng.byteLength <= MAX_RETAINED_SCREENSHOT_BYTES;
    putBounded(visualCache, snapshotId, {
      snapshotId,
      tabId: target.tabId,
      webContentsId: target.webContents.id,
      generation: target.generation,
      imageWidth: encoded.width,
      imageHeight: encoded.height,
      cssWidth: metrics.cssWidth,
      cssHeight: metrics.cssHeight,
      deviceScaleFactor: metrics.deviceScaleFactor,
      originalPng: retain ? originalPng : null,
      originalWidth: origSize.width,
      originalHeight: origSize.height,
    }, MAX_VISUAL_SNAPSHOTS);
    return {
      meta: {
        snapshotId,
        url: target.url,
        title: target.title,
        width: encoded.width,
        height: encoded.height,
        deviceScaleFactor: metrics.deviceScaleFactor,
        viewport: { width: Math.round(metrics.cssWidth), height: Math.round(metrics.cssHeight) },
        cropAvailable: retain,
      },
      image: {
        mimeType: 'image/png',
        data: encoded.png.toString('base64'),
        width: encoded.width,
        height: encoded.height,
      },
    };
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    release();
  }
}

export function cropVisualSnapshot(
  target: PageTarget,
  rect: { snapshotId: string; x: number; y: number; width: number; height: number },
): { meta: Record<string, unknown>; image: BrowserImagePayload } {
  const record = visualCache.get(rect.snapshotId);
  if (!record || record.tabId !== target.tabId || record.webContentsId !== target.webContents.id || record.generation !== target.generation) {
    throw new BrowserProtocolError('STALE_SNAPSHOT', 'Visual snapshot is unavailable or stale; call visual_snapshot again.');
  }
  if (!record.originalPng) {
    throw new BrowserProtocolError('STALE_SNAPSHOT', 'Full-resolution image was not retained for cropping; call visual_snapshot again.');
  }
  if (rect.x < 0 || rect.y < 0 || rect.x >= record.imageWidth || rect.y >= record.imageHeight) {
    throw new BrowserProtocolError('COORDINATE_OUT_OF_BOUNDS', `Crop origin (${rect.x}, ${rect.y}) is outside the ${record.imageWidth}x${record.imageHeight} snapshot.`);
  }
  const scaleX = record.originalWidth / record.imageWidth;
  const scaleY = record.originalHeight / record.imageHeight;
  const cropX = Math.max(0, Math.min(record.originalWidth - 1, Math.floor(rect.x * scaleX)));
  const cropY = Math.max(0, Math.min(record.originalHeight - 1, Math.floor(rect.y * scaleY)));
  const cropW = Math.max(1, Math.min(record.originalWidth - cropX, Math.ceil(rect.width * scaleX)));
  const cropH = Math.max(1, Math.min(record.originalHeight - cropY, Math.ceil(rect.height * scaleY)));
  const cropped = nativeImage.createFromBuffer(record.originalPng).crop({ x: cropX, y: cropY, width: cropW, height: cropH });
  const encoded = encodeScaledPng(cropped, MAX_IMAGE_EDGE_PX);
  return {
    meta: {
      snapshotId: rect.snapshotId,
      crop: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      width: encoded.width,
      height: encoded.height,
    },
    image: {
      mimeType: 'image/png',
      data: encoded.png.toString('base64'),
      width: encoded.width,
      height: encoded.height,
    },
  };
}

function mapSnapshotPoint(target: PageTarget, snapshotId: string, x: number, y: number): { x: number; y: number } {
  const record = visualCache.get(snapshotId);
  if (!record || record.tabId !== target.tabId || record.webContentsId !== target.webContents.id || record.generation !== target.generation) {
    throw new BrowserProtocolError('STALE_SNAPSHOT', 'Visual snapshot is unavailable or stale; call visual_snapshot again.');
  }
  if (x < 0 || y < 0 || x >= record.imageWidth || y >= record.imageHeight) {
    throw new BrowserProtocolError('COORDINATE_OUT_OF_BOUNDS', `Point (${x}, ${y}) is outside the ${record.imageWidth}x${record.imageHeight} visual snapshot.`);
  }
  return {
    x: (x / record.imageWidth) * record.cssWidth,
    y: (y / record.imageHeight) * record.cssHeight,
  };
}

async function resolveElementPoint(
  target: PageTarget,
  snapshotId: string,
  ref: string,
  options: { focus?: boolean; scrollIntoView?: boolean; signal?: AbortSignal } = {},
): Promise<{ x: number; y: number }> {
  const res = await runIsolated<{ ok: boolean; code?: 'STALE_ELEMENT' | 'PAGE_NOT_READY'; x?: number; y?: number }>(
    target.webContents,
    `(() => {
      const state = globalThis.__papilotBrowserElements;
      const el = state && state.snapshotId === ${JSON.stringify(snapshotId)} ? state.elements.get(${JSON.stringify(ref)}) : null;
      if (!el || !el.isConnected) {
        return { ok: false, code: 'STALE_ELEMENT' };
      }
      if (${Boolean(options.scrollIntoView)}) {
        try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch { try { el.scrollIntoView(); } catch {} }
      }
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        return { ok: false, code: 'PAGE_NOT_READY' };
      }
      if (${Boolean(options.focus)} && typeof el.focus === 'function') {
        try { el.focus({ preventScroll: true }); } catch { try { el.focus(); } catch {} }
      }
      const x = Math.min(Math.max(1, rect.left + rect.width / 2), Math.max(1, innerWidth - 1));
      const y = Math.min(Math.max(1, rect.top + rect.height / 2), Math.max(1, innerHeight - 1));
      return { ok: true, x, y };
    })()`,
    SCRIPT_TIMEOUT_MS,
    options.signal,
  );
  if (!res.ok || typeof res.x !== 'number' || typeof res.y !== 'number') {
    const code = res.code || 'STALE_ELEMENT';
    const message = code === 'PAGE_NOT_READY'
      ? `Element "${ref}" is hidden or has zero size.`
      : `Element reference "${ref}" is stale; call elements_snapshot again.`;
    throw new BrowserProtocolError(code, message);
  }
  return { x: res.x, y: res.y };
}

async function dispatchClick(
  send: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
  point: { x: number; y: number },
  button: BrowserMouseButton = 'left',
  clickCount: 1 | 2 = 1,
): Promise<void> {
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  for (let count = 1; count <= clickCount; count++) {
    try {
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button, clickCount: count });
    } finally {
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button, clickCount: count });
    }
  }
}

export async function performElementClick(
  target: PageTarget,
  params: { snapshotId: string; ref: string; button?: BrowserMouseButton; clickCount?: 1 | 2 },
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  assertNotBlockedByDialog(target);
  const point = await resolveElementPoint(target, params.snapshotId, params.ref, { scrollIntoView: true, signal });
  await runSerializedInput(target.webContents, send => dispatchClick(send, point, params.button, params.clickCount), {
    signal,
    assertAllowed: target.assertAllowed,
  });
  return { clicked: params.ref, point };
}

export async function performElementFill(
  target: PageTarget,
  params: { snapshotId: string; ref: string; value: string },
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  assertNotBlockedByDialog(target);
  const res = await runIsolated<{ ok: boolean; code?: 'STALE_ELEMENT' | 'INVALID_REQUEST'; message?: string; needsTyping?: boolean }>(
    target.webContents,
    `(() => {
      const state = globalThis.__papilotBrowserElements;
      const el = state && state.snapshotId === ${JSON.stringify(params.snapshotId)} ? state.elements.get(${JSON.stringify(params.ref)}) : null;
      if (!el || !el.isConnected) return { ok: false, code: 'STALE_ELEMENT', message: 'Element reference is stale; call elements_snapshot again.' };
      if (el.disabled || el.readOnly) return { ok: false, code: 'INVALID_REQUEST', message: 'Target input is disabled or read-only.' };
      try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
      el.focus();
      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
        if (el.tagName === 'INPUT') {
          const type = (el.getAttribute('type') || 'text').trim().toLowerCase();
          if (['file', 'checkbox', 'radio', 'submit', 'button', 'reset', 'image', 'hidden', 'range', 'color'].includes(type)) {
            return { ok: false, code: 'INVALID_REQUEST', message: 'Target <input type="' + type + '"> is not a fillable text field.' };
          }
        }
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, ${JSON.stringify(params.value)});
        else el.value = ${JSON.stringify(params.value)};
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, needsTyping: false };
      }
      if (el.isContentEditable) return { ok: true, needsTyping: true };
      return { ok: false, code: 'INVALID_REQUEST', message: 'Target element is not a fillable text field.' };
    })()`,
  );
  if (!res.ok) throw new BrowserProtocolError(res.code || 'STALE_ELEMENT', res.message || 'Could not fill element.');
  if (res.needsTyping) {
    await runSerializedInput(target.webContents, async send => {
      await dispatchBrowserKeys(send, ['ControlOrMeta', 'a']);
      if (params.value === '') await dispatchBrowserKeys(send, ['Backspace']);
      else await send('Input.insertText', { text: params.value });
    }, { signal, assertAllowed: target.assertAllowed });
  }
  return { filled: params.ref };
}

export async function performElementType(
  target: PageTarget,
  params: { snapshotId: string; ref: string; text: string; replace?: boolean },
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  assertNotBlockedByDialog(target);
  const point = await resolveElementPoint(target, params.snapshotId, params.ref, { scrollIntoView: true, focus: true });
  await runSerializedInput(target.webContents, async send => {
    await dispatchClick(send, point, 'left', 1);
    if (params.replace) await dispatchBrowserKeys(send, ['ControlOrMeta', 'a']);
    if (params.text === '' && params.replace) await dispatchBrowserKeys(send, ['Backspace']);
    else if (params.text !== '') await send('Input.insertText', { text: params.text });
  }, { signal, assertAllowed: target.assertAllowed });
  return { typed: params.ref };
}

export async function performElementSelect(
  target: PageTarget,
  params: { snapshotId: string; ref: string; value?: string; label?: string },
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  assertNotBlockedByDialog(target);
  const res = await runIsolated<{ ok: boolean; code?: 'STALE_ELEMENT' | 'INVALID_REQUEST'; message?: string; selectedValue?: string; selectedLabel?: string }>(
    target.webContents,
    `(() => {
      const state = globalThis.__papilotBrowserElements;
      const el = state && state.snapshotId === ${JSON.stringify(params.snapshotId)} ? state.elements.get(${JSON.stringify(params.ref)}) : null;
      if (!el || !el.isConnected) return { ok: false, code: 'STALE_ELEMENT', message: 'Element reference is stale; call elements_snapshot again.' };
      if (el.tagName !== 'SELECT') return { ok: false, code: 'INVALID_REQUEST', message: 'Target element is not a <select> dropdown.' };
      if (el.disabled) return { ok: false, code: 'INVALID_REQUEST', message: 'Target <select> is disabled.' };
      const wantValue = ${JSON.stringify(params.value ?? null)};
      const wantLabel = ${JSON.stringify(params.label ?? null)};
      const opt = Array.from(el.options).find(o => (wantValue !== null && o.value === wantValue) || (wantLabel !== null && o.text.trim() === wantLabel.trim()));
      if (!opt) return { ok: false, code: 'INVALID_REQUEST', message: 'No matching option found in <select>.' };
      el.value = opt.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, selectedValue: opt.value, selectedLabel: opt.text.trim() };
    })()`,
    SCRIPT_TIMEOUT_MS,
    signal,
  );
  if (!res.ok) throw new BrowserProtocolError(res.code || 'STALE_ELEMENT', res.message || 'Could not select option.');
  return { ref: params.ref, value: res.selectedValue, label: res.selectedLabel };
}

export async function performElementSetChecked(
  target: PageTarget,
  params: { snapshotId: string; ref: string; checked: boolean },
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  assertNotBlockedByDialog(target);
  const res = await runIsolated<{ ok: boolean; code?: 'STALE_ELEMENT' | 'INVALID_REQUEST'; message?: string; needsClick?: boolean; checked?: boolean }>(
    target.webContents,
    `(() => {
      const state = globalThis.__papilotBrowserElements;
      const el = state && state.snapshotId === ${JSON.stringify(params.snapshotId)} ? state.elements.get(${JSON.stringify(params.ref)}) : null;
      if (!el || !el.isConnected) return { ok: false, code: 'STALE_ELEMENT', message: 'Element reference is stale; call elements_snapshot again.' };
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') return { ok: false, code: 'INVALID_REQUEST', message: 'Control is disabled.' };
      const current = 'checked' in el ? Boolean(el.checked) : el.getAttribute('aria-checked') === 'true';
      return { ok: true, needsClick: current !== ${Boolean(params.checked)}, checked: current };
    })()`,
  );
  if (!res.ok) throw new BrowserProtocolError(res.code || 'STALE_ELEMENT', res.message || 'Could not toggle checkbox.');
  if (res.needsClick) {
    await performElementClick(target, { snapshotId: params.snapshotId, ref: params.ref }, signal);
  }
  return { ref: params.ref, checked: params.checked, changed: Boolean(res.needsClick) };
}

export async function performElementPressKey(
  target: PageTarget,
  params: { snapshotId: string; ref: string; keys: string[] },
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  assertNotBlockedByDialog(target);
  await resolveElementPoint(target, params.snapshotId, params.ref, { scrollIntoView: true, focus: true });
  await runSerializedInput(target.webContents, send => dispatchBrowserKeys(send, params.keys), {
    signal,
    assertAllowed: target.assertAllowed,
  });
  return { ref: params.ref, keys: params.keys };
}

export async function performElementScrollIntoView(
  target: PageTarget,
  params: { snapshotId: string; ref: string },
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  assertNotBlockedByDialog(target);
  const point = await resolveElementPoint(target, params.snapshotId, params.ref, { scrollIntoView: true, signal });
  return { ref: params.ref, point };
}

export async function performVisualClick(
  target: PageTarget,
  params: { snapshotId: string; x: number; y: number; button?: BrowserMouseButton; clickCount?: 1 | 2 },
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  assertNotBlockedByDialog(target);
  const point = mapSnapshotPoint(target, params.snapshotId, params.x, params.y);
  await runSerializedInput(target.webContents, send => dispatchClick(send, point, params.button, params.clickCount), {
    signal,
    assertAllowed: target.assertAllowed,
  });
  return { clicked: point };
}

export async function performVisualScroll(
  target: PageTarget,
  params: { snapshotId?: string; x?: number; y?: number; deltaX?: number; deltaY: number },
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  assertNotBlockedByDialog(target);
  let point: { x: number; y: number };
  if (params.snapshotId && params.x !== undefined && params.y !== undefined) {
    point = mapSnapshotPoint(target, params.snapshotId, params.x, params.y);
  } else {
    const metrics = await readPageMetrics(target.webContents);
    point = { x: Math.round(metrics.cssWidth / 2), y: Math.round(metrics.cssHeight / 2) };
  }
  await runSerializedInput(target.webContents, send =>
    send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: point.x,
      y: point.y,
      deltaX: params.deltaX ?? 0,
      deltaY: params.deltaY,
    }), { signal, assertAllowed: target.assertAllowed });
  return { scrolled: { deltaX: params.deltaX ?? 0, deltaY: params.deltaY } };
}

export async function performVisualType(
  target: PageTarget,
  params: { text: string; replace?: boolean },
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  assertNotBlockedByDialog(target);
  await runSerializedInput(target.webContents, async send => {
    if (params.replace) await dispatchBrowserKeys(send, ['ControlOrMeta', 'a']);
    if (params.text === '' && params.replace) await dispatchBrowserKeys(send, ['Backspace']);
    else if (params.text !== '') await send('Input.insertText', { text: params.text });
  }, { signal, assertAllowed: target.assertAllowed });
  return { typed: true };
}

export async function performVisualPressKey(
  target: PageTarget,
  params: { keys: string[] },
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  assertNotBlockedByDialog(target);
  await runSerializedInput(target.webContents, send => dispatchBrowserKeys(send, params.keys), {
    signal,
    assertAllowed: target.assertAllowed,
  });
  return { keys: params.keys };
}

export async function waitForPageCondition(
  getTarget: () => PageTarget,
  condition: {
    kind: 'text' | 'element' | 'url';
    text?: string;
    match?: 'contains' | 'exact';
    role?: string;
    name?: string;
    exact?: boolean;
    state?: 'present' | 'absent' | 'visible' | 'hidden' | 'enabled';
    url?: string;
    timeoutMs?: number;
  },
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const timeoutMs = Math.max(100, Math.min(120_000, condition.timeoutMs ?? 10_000));
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const target = getTarget();
    target.assertAllowed();
    if (signal?.aborted) throw new BrowserProtocolError('OPERATION_ABORTED', 'Browser wait was aborted.');
    if (condition.kind === 'url') {
      const currentUrl = target.url;
      const wanted = condition.url ?? '';
      const matched = condition.match === 'exact' ? currentUrl === wanted : currentUrl.includes(wanted);
      if (matched) return { matched: true, kind: 'url', url: currentUrl };
    } else if (!target.hasBlockingDialog()) {
      const check = await runIsolated<{ matched: boolean; evidence: string; count: number }>(
        target.webContents,
        condition.kind === 'text'
          ? `(() => {
              const wanted = ${JSON.stringify(condition.text ?? '')};
              const exact = ${condition.match === 'exact'};
              const state = ${JSON.stringify(condition.state ?? 'present')};
              const bodyText = (document.body?.innerText || '').replace(/\\s+/g, ' ').trim();
              const found = exact ? bodyText === wanted : bodyText.includes(wanted);
              return { matched: state === 'present' ? found : !found, evidence: bodyText.slice(0, 300), count: found ? 1 : 0 };
            })()`
          : `(() => {
              const { roleOf, nameOf } = (${ELEMENT_SEMANTICS_SRC})();
              const wantRole = ${JSON.stringify(condition.role ?? '')};
              const wantName = ${JSON.stringify(condition.name ?? null)};
              const exact = ${condition.exact !== false};
              const state = ${JSON.stringify(condition.state ?? 'visible')};
              let visible = 0, enabled = 0, count = 0, sample = '';
              const roots = [document];
              let scanned = 0;
              while (roots.length && scanned < 10000) {
                const walker = document.createTreeWalker(roots.pop(), 1);
                let el;
                while ((el = walker.nextNode()) !== null && ++scanned <= 10000) {
                  if (roleOf(el) === wantRole) {
                    const candidate = nameOf(el);
                    if (wantName === null || (exact ? candidate === wantName : candidate.includes(wantName))) {
                      count++;
                      const style = getComputedStyle(el);
                      const rect = el.getBoundingClientRect();
                      const shown = style.display !== 'none' && style.visibility !== 'hidden' && style.visibility !== 'collapse' && rect.width > 0 && rect.height > 0 && el.getClientRects().length > 0;
                      if (shown) {
                        visible++;
                        sample = candidate;
                        if (!el.matches(':disabled') && el.getAttribute('aria-disabled') !== 'true') enabled++;
                      }
                    }
                  }
                  if (el.shadowRoot) roots.push(el.shadowRoot);
                }
              }
              const matched = state === 'hidden' ? visible === 0 : state === 'enabled' ? enabled > 0 : visible > 0;
              return { matched, evidence: sample.slice(0, 300), count };
            })()`,
      ).catch(() => ({ matched: false, evidence: '', count: 0 }));
      if (check.matched) return { matched: true, kind: condition.kind, evidence: check.evidence, count: check.count };
    }
    if (Date.now() >= deadline) {
      throw new BrowserProtocolError('WAIT_TIMEOUT', `Timed out after ${timeoutMs}ms waiting for ${condition.kind} condition.`);
    }
    await new Promise<void>(resolve => {
      const step = setTimeout(resolve, 200);
      step.unref?.();
    });
  }
}
