// Older Android WebViews (the Papilot phone shell on a phone whose WebView
// predates Chrome 119) lack APIs that pdfjs-dist 6 and this codebase call
// unguarded: Promise.withResolvers alone took the whole PDF view down with
// "Promise.withResolvers is not a function". Import this module first in
// every entry point, and from the pdf.js worker wrapper, so the shims are in
// place before any lazy chunk or worker code runs. Each shim installs only
// when the native API is missing.

type AnyFn = (...args: never[]) => unknown;
const install = (target: object, name: string, fn: AnyFn) => {
  if (!(name in target)) {
    Object.defineProperty(target, name, { value: fn, writable: true, configurable: true });
  }
};

install(Promise, 'withResolvers', function withResolvers(this: PromiseConstructor) {
  let resolve!: (value: unknown) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new this<unknown>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
});

install(Promise, 'try', function promiseTry(fn: (...args: unknown[]) => unknown, ...args: unknown[]) {
  return new Promise((resolve) => resolve(fn(...args)));
});

install(Promise, 'allSettled', (promises: Iterable<unknown>) =>
  Promise.all([...promises].map((p) => Promise.resolve(p).then(
    (value) => ({ status: 'fulfilled', value }),
    (reason) => ({ status: 'rejected', reason }),
  ))));

install(Array, 'fromAsync', async function fromAsync(source: AsyncIterable<unknown> | Iterable<unknown>, mapFn?: (value: unknown, index: number) => unknown, thisArg?: unknown) {
  const result: unknown[] = [];
  let index = 0;
  for await (const value of source as AsyncIterable<unknown>) {
    result.push(mapFn ? await mapFn.call(thisArg, value, index) : value);
    index++;
  }
  return result;
});

const arrayProto = Array.prototype as unknown as Record<string, unknown>;
install(arrayProto, 'at', function at(this: unknown[], index: number) {
  const i = Math.trunc(index) || 0;
  return this[i < 0 ? this.length + i : i];
});
install(arrayProto, 'findLast', function findLast(this: unknown[], predicate: (value: unknown, index: number, array: unknown[]) => unknown, thisArg?: unknown) {
  for (let i = this.length - 1; i >= 0; i--) if (predicate.call(thisArg, this[i], i, this)) return this[i];
  return undefined;
});
install(arrayProto, 'findLastIndex', function findLastIndex(this: unknown[], predicate: (value: unknown, index: number, array: unknown[]) => unknown, thisArg?: unknown) {
  for (let i = this.length - 1; i >= 0; i--) if (predicate.call(thisArg, this[i], i, this)) return i;
  return -1;
});
install(arrayProto, 'toReversed', function toReversed(this: unknown[]) { return [...this].reverse(); });
install(arrayProto, 'toSorted', function toSorted(this: unknown[], compareFn?: (a: unknown, b: unknown) => number) { return [...this].sort(compareFn); });
install(arrayProto, 'toSpliced', function toSpliced(this: unknown[], start: number, deleteCount?: number, ...items: unknown[]) {
  const copy = [...this];
  if (arguments.length <= 1) copy.splice(start);
  else copy.splice(start, deleteCount as number, ...items);
  return copy;
});
install(arrayProto, 'with', function withItem(this: unknown[], index: number, value: unknown) {
  const copy = [...this];
  const i = Math.trunc(index) || 0;
  const at = i < 0 ? copy.length + i : i;
  if (at < 0 || at >= copy.length) throw new RangeError(`Invalid index: ${index}`);
  copy[at] = value;
  return copy;
});

install(Object, 'hasOwn', (object: object, property: PropertyKey) => Object.prototype.hasOwnProperty.call(object, property));
install(Object, 'groupBy', (items: Iterable<unknown>, callback: (value: unknown, index: number) => PropertyKey) => {
  const groups: Record<PropertyKey, unknown[]> = Object.create(null);
  let index = 0;
  for (const item of items) {
    const key = callback(item, index++);
    (groups[key] ??= []).push(item);
  }
  return groups;
});
install(Map, 'groupBy', (items: Iterable<unknown>, callback: (value: unknown, index: number) => unknown) => {
  const groups = new Map<unknown, unknown[]>();
  let index = 0;
  for (const item of items) {
    const key = callback(item, index++);
    const group = groups.get(key);
    if (group) group.push(item); else groups.set(key, [item]);
  }
  return groups;
});

const mapProto = Map.prototype as unknown as Record<string, unknown>;
install(mapProto, 'getOrInsert', function getOrInsert(this: Map<unknown, unknown>, key: unknown, value: unknown) {
  if (!this.has(key)) this.set(key, value);
  return this.get(key);
});
install(mapProto, 'getOrInsertComputed', function getOrInsertComputed(this: Map<unknown, unknown>, key: unknown, callback: (key: unknown) => unknown) {
  if (!this.has(key)) this.set(key, callback(key));
  return this.get(key);
});

const setProto = Set.prototype as unknown as Record<string, unknown>;
const toSet = (other: Iterable<unknown> & { has?: unknown; size?: unknown }): Set<unknown> =>
  other instanceof Set ? other : new Set(other as Iterable<unknown>);
install(setProto, 'union', function union(this: Set<unknown>, other: Iterable<unknown>) {
  const result = new Set(this);
  for (const value of toSet(other)) result.add(value);
  return result;
});
install(setProto, 'intersection', function intersection(this: Set<unknown>, other: Iterable<unknown>) {
  const otherSet = toSet(other);
  return new Set([...this].filter((value) => otherSet.has(value)));
});
install(setProto, 'difference', function difference(this: Set<unknown>, other: Iterable<unknown>) {
  const otherSet = toSet(other);
  return new Set([...this].filter((value) => !otherSet.has(value)));
});
install(setProto, 'symmetricDifference', function symmetricDifference(this: Set<unknown>, other: Iterable<unknown>) {
  const otherSet = toSet(other);
  const result = new Set([...this].filter((value) => !otherSet.has(value)));
  for (const value of otherSet) if (!this.has(value)) result.add(value);
  return result;
});
install(setProto, 'isSubsetOf', function isSubsetOf(this: Set<unknown>, other: Iterable<unknown>) {
  const otherSet = toSet(other);
  return [...this].every((value) => otherSet.has(value));
});
install(setProto, 'isSupersetOf', function isSupersetOf(this: Set<unknown>, other: Iterable<unknown>) {
  return [...toSet(other)].every((value) => this.has(value));
});
install(setProto, 'isDisjointFrom', function isDisjointFrom(this: Set<unknown>, other: Iterable<unknown>) {
  const otherSet = toSet(other);
  return [...this].every((value) => !otherSet.has(value));
});

install(RegExp, 'escape', (text: string) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

// Uint8Array base64/hex (Chrome 140). pdf.js uses these for embedded fonts
// and signature data; btoa/atob cover the same ground on old WebViews.
const bytesToBinary = (bytes: Uint8Array) => {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return binary;
};
const uint8Proto = Uint8Array.prototype as unknown as Record<string, unknown>;
install(uint8Proto, 'toBase64', function toBase64(this: Uint8Array) { return btoa(bytesToBinary(this)); });
install(Uint8Array, 'fromBase64', (text: string) => {
  const binary = atob(String(text).replace(/\s/g, ''));
  return Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
});
install(uint8Proto, 'toHex', function toHex(this: Uint8Array) {
  return [...this].map((byte) => byte.toString(16).padStart(2, '0')).join('');
});
install(Uint8Array, 'fromHex', (text: string) => {
  const hex = String(text);
  if (hex.length % 2) throw new SyntaxError('Hex string must have an even length');
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
});

// Response/Blob .bytes() (Chrome 140), used by pdf.js fetch paths.
if (typeof Response !== 'undefined') {
  install(Response.prototype as unknown as Record<string, unknown>, 'bytes', async function bytes(this: Response) {
    return new Uint8Array(await this.arrayBuffer());
  });
}
if (typeof Blob !== 'undefined') {
  install(Blob.prototype as unknown as Record<string, unknown>, 'bytes', async function bytes(this: Blob) {
    return new Uint8Array(await this.arrayBuffer());
  });
}

if (typeof AbortSignal !== 'undefined') {
  install(AbortSignal, 'timeout', (milliseconds: number) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')), milliseconds);
    return controller.signal;
  });
  install(AbortSignal, 'any', (signals: Iterable<AbortSignal>) => {
    const controller = new AbortController();
    for (const signal of signals) {
      if (signal.aborted) { controller.abort(signal.reason); break; }
      signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
    }
    return controller.signal;
  });
}

// structuredClone (Chrome 98). The fallback covers the plain-data shapes this
// codebase clones; transfer lists are ignored, which only loses the
// zero-copy optimisation in pdf.js's fake-worker path.
if (typeof globalThis.structuredClone !== 'function') {
  const clone = (value: unknown, seen = new WeakMap<object, unknown>()): unknown => {
    if (value === null || typeof value !== 'object') return value;
    if (seen.has(value)) return seen.get(value);
    if (value instanceof Date) return new Date(value.getTime());
    if (value instanceof ArrayBuffer) return value.slice(0);
    if (ArrayBuffer.isView(value)) {
      const view = value as Uint8Array;
      return new (view.constructor as typeof Uint8Array)(view);
    }
    if (value instanceof Map) {
      const copy = new Map();
      seen.set(value, copy);
      for (const [k, v] of value) copy.set(clone(k, seen), clone(v, seen));
      return copy;
    }
    if (value instanceof Set) {
      const copy = new Set();
      seen.set(value, copy);
      for (const v of value) copy.add(clone(v, seen));
      return copy;
    }
    if (Array.isArray(value)) {
      const copy: unknown[] = [];
      seen.set(value, copy);
      for (const item of value) copy.push(clone(item, seen));
      return copy;
    }
    const copy: Record<string, unknown> = {};
    seen.set(value, copy);
    for (const [k, v] of Object.entries(value)) copy[k] = clone(v, seen);
    return copy;
  };
  Object.defineProperty(globalThis, 'structuredClone', {
    value: (value: unknown) => clone(value),
    writable: true,
    configurable: true,
  });
}

export {};
