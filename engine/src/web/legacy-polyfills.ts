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

install(Promise, 'allSettled', (promises: Iterable<unknown>) => new Promise((resolve, reject) => {
  let list: unknown[];
  try { list = [...promises]; } catch (error) { reject(error); return; }
  Promise.all(list.map((p) => Promise.resolve(p).then(
    (value) => ({ status: 'fulfilled', value }),
    (reason) => ({ status: 'rejected', reason }),
  ))).then(resolve, reject);
}));

install(Array, 'fromAsync', async function fromAsync(source: AsyncIterable<unknown> | Iterable<unknown>, mapFn?: (value: unknown, index: number) => unknown, thisArg?: unknown) {
  if (mapFn !== undefined && typeof mapFn !== 'function') throw new TypeError('mapFn must be a function');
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
  if (typeof predicate !== 'function') throw new TypeError('predicate must be a function');
  for (let i = this.length - 1; i >= 0; i--) if (predicate.call(thisArg, this[i], i, this)) return this[i];
  return undefined;
});
install(arrayProto, 'findLastIndex', function findLastIndex(this: unknown[], predicate: (value: unknown, index: number, array: unknown[]) => unknown, thisArg?: unknown) {
  if (typeof predicate !== 'function') throw new TypeError('predicate must be a function');
  for (let i = this.length - 1; i >= 0; i--) if (predicate.call(thisArg, this[i], i, this)) return i;
  return -1;
});
install(arrayProto, 'toReversed', function toReversed(this: unknown[]) { return [...this].reverse(); });
install(arrayProto, 'toSorted', function toSorted(this: unknown[], compareFn?: (a: unknown, b: unknown) => number) { return [...this].sort(compareFn); });
install(arrayProto, 'toSpliced', function toSpliced(this: unknown[], start: number, deleteCount?: number, ...items: unknown[]) {
  const copy = [...this];
  if (arguments.length === 0) return copy;
  if (arguments.length === 1) copy.splice(start);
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
  if (typeof callback !== 'function') throw new TypeError('callback must be a function');
  const groups: Record<PropertyKey, unknown[]> = Object.create(null);
  let index = 0;
  for (const item of items) {
    const key = callback(item, index++);
    (groups[key] ??= []).push(item);
  }
  return groups;
});
install(Map, 'groupBy', (items: Iterable<unknown>, callback: (value: unknown, index: number) => unknown) => {
  if (typeof callback !== 'function') throw new TypeError('callback must be a function');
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
  if (typeof callback !== 'function') throw new TypeError('callback must be a function');
  if (!this.has(key)) this.set(key, callback(key));
  return this.get(key);
});

const setProto = Set.prototype as unknown as Record<string, unknown>;
type SetLike = { size: number; has(value: unknown): boolean; keys(): Iterator<unknown> };
const asSetLike = (other: unknown): SetLike => {
  if (other instanceof Set) return other;
  if (!other || typeof other !== 'object') throw new TypeError('Set operation argument must be a set-like object');
  const candidate = other as Partial<SetLike>;
  if (typeof candidate.size !== 'number' || typeof candidate.has !== 'function' || typeof candidate.keys !== 'function') throw new TypeError('Set operation argument must be a set-like object');
  return candidate as SetLike;
};
const setValues = (other: SetLike): unknown[] => {
  if (other instanceof Set) return [...other];
  const iterator = other.keys();
  if (!iterator || typeof iterator.next !== 'function') throw new TypeError('Set operation argument keys() must return an iterator');
  const values: unknown[] = [];
  for (let step = iterator.next(); !step.done; step = iterator.next()) values.push(step.value);
  return values;
};
install(setProto, 'union', function union(this: Set<unknown>, other: unknown) {
  const like = asSetLike(other);
  const result = new Set([...this]);
  for (const value of setValues(like)) result.add(value);
  return result;
});
install(setProto, 'intersection', function intersection(this: Set<unknown>, other: unknown) {
  const like = asSetLike(other);
  return new Set([...this].filter((value) => like.has(value)));
});
install(setProto, 'difference', function difference(this: Set<unknown>, other: unknown) {
  const like = asSetLike(other);
  return new Set([...this].filter((value) => !like.has(value)));
});
install(setProto, 'symmetricDifference', function symmetricDifference(this: Set<unknown>, other: unknown) {
  const like = asSetLike(other);
  const result = new Set([...this].filter((value) => !like.has(value)));
  for (const value of setValues(like)) if (!this.has(value)) result.add(value);
  return result;
});
install(setProto, 'isSubsetOf', function isSubsetOf(this: Set<unknown>, other: unknown) {
  const like = asSetLike(other);
  return [...this].every((value) => like.has(value));
});
install(setProto, 'isSupersetOf', function isSupersetOf(this: Set<unknown>, other: unknown) {
  const like = asSetLike(other);
  return setValues(like).every((value) => this.has(value));
});
install(setProto, 'isDisjointFrom', function isDisjointFrom(this: Set<unknown>, other: unknown) {
  const like = asSetLike(other);
  return [...this].every((value) => !like.has(value));
});

install(RegExp, 'escape', (text: string) => {
  if (typeof text !== 'string') throw new TypeError('RegExp.escape requires a string');
  return text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')
    .replace(/[\f\n\r\t\v\u2028\u2029]/g, (ch) => ({ '\f': '\\f', '\n': '\\n', '\r': '\\r', '\t': '\\t', '\v': '\\v', '\u2028': '\\u2028', '\u2029': '\\u2029' }[ch]!))
    .replace(/^ +| +$/g, (spaces) => '\\x20'.repeat(spaces.length));
});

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
  let binary: string;
  try { binary = atob(String(text).replace(/[\t\n\f\r ]/g, '')); } catch { throw new SyntaxError('Invalid base64 string'); }
  return Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
});
install(uint8Proto, 'toHex', function toHex(this: Uint8Array) {
  return [...this].map((byte) => byte.toString(16).padStart(2, '0')).join('');
});
install(Uint8Array, 'fromHex', (hex: string) => {
  if (typeof hex !== 'string') throw new TypeError('Expected a hex string');
  if (/[^0-9a-fA-F]/.test(hex)) throw new SyntaxError('Invalid hex digit');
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
    if (typeof milliseconds !== 'number' || !Number.isFinite(milliseconds) || milliseconds < 0) throw new TypeError('Timeout must be a non-negative finite number');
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
  const cloneError = () => typeof DOMException !== 'undefined'
    ? new DOMException('Value could not be cloned.', 'DataCloneError')
    : Object.assign(new Error('Value could not be cloned.'), { name: 'DataCloneError' });
  const clone = (value: unknown, seen = new WeakMap<object, unknown>()): unknown => {
    if (typeof value === 'function' || typeof value === 'symbol') throw cloneError();
    if (value === null || typeof value !== 'object') return value;
    if (seen.has(value)) return seen.get(value);
    if (value instanceof Date) return new Date(value.getTime());
    if (value instanceof RegExp) return new RegExp(value.source, value.flags);
    if (value instanceof ArrayBuffer) return value.slice(0);
    if (ArrayBuffer.isView(value)) {
      if (value instanceof DataView) return new DataView(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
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

// Iterator global + helpers (Chrome 122). pdf.js touches
// Iterator.prototype.join unguarded at module load, which killed the PDF
// view on WebViews without the Iterator global even after the
// Promise.withResolvers shim. Install the helpers on the intrinsic
// %IteratorPrototype% so every built-in iterator gains them, and expose
// the Iterator constructor (with Iterator.from) as a global.
{
  const iteratorPrototype = Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]()));
  type Iter = Iterator<unknown>;
  const wrap = (iterator: Iter): Iter => {
    const wrapped = Object.create(iteratorPrototype) as Iter;
    wrapped.next = (...args: [] | [unknown]) => iterator.next(...args);
    if (iterator.return) wrapped.return = (value?: unknown) => iterator.return!(value);
    if (iterator.throw) wrapped.throw = (error?: unknown) => iterator.throw!(error);
    return wrapped;
  };
  const callable = (fn: unknown): ((...args: unknown[]) => unknown) => {
    if (typeof fn !== 'function') throw new TypeError('Callback must be a function');
    return fn as (...args: unknown[]) => unknown;
  };
  const limitCount = (value: unknown) => {
    const count = Math.trunc(Number(value));
    if (Number.isNaN(count)) return 0;
    if (count < 0) throw new RangeError('Limit must be non-negative');
    return count;
  };
  const helpers: Record<string, AnyFn> = {
    map(this: Iter, fn: (value: unknown, index: number) => unknown) {
      const callback = callable(fn), source = this; let index = 0;
      return wrap({ next: () => { const r = source.next(); return r.done ? r : { value: callback(r.value, index++), done: false }; }, return: (v?: unknown) => source.return?.(v) ?? { value: v, done: true } });
    },
    filter(this: Iter, fn: (value: unknown, index: number) => unknown) {
      const callback = callable(fn), source = this; let index = 0;
      return wrap({ next: () => { for (;;) { const r = source.next(); if (r.done || callback(r.value, index++)) return r; } }, return: (v?: unknown) => source.return?.(v) ?? { value: v, done: true } });
    },
    take(this: Iter, limit: number) {
      const source = this; let remaining = limitCount(limit);
      return wrap({ next: () => remaining-- > 0 ? source.next() : (source.return?.(), { value: undefined, done: true }), return: (v?: unknown) => source.return?.(v) ?? { value: v, done: true } });
    },
    drop(this: Iter, count: number) {
      const source = this; let remaining = limitCount(count);
      return wrap({ next: () => { while (remaining-- > 0) { const r = source.next(); if (r.done) return r; } return source.next(); }, return: (v?: unknown) => source.return?.(v) ?? { value: v, done: true } });
    },
    flatMap(this: Iter, fn: (value: unknown, index: number) => Iterable<unknown>) {
      const callback = callable(fn), source = this; let index = 0; let inner: Iter | null = null;
      return wrap({ next: () => { for (;;) { if (inner) { const r = inner.next(); if (!r.done) return r; inner = null; } const r = source.next(); if (r.done) return r; const mapped = callback(r.value, index++); const iterator = mapped == null ? undefined : (mapped as Iterable<unknown>)[Symbol.iterator]?.(); if (!iterator || typeof iterator.next !== 'function') throw new TypeError('flatMap callback must return an iterable'); inner = iterator as Iter; } }, return: (v?: unknown) => { inner?.return?.(); return source.return?.(v) ?? { value: v, done: true }; } });
    },
    toArray(this: Iter) { return [...this as unknown as Iterable<unknown>]; },
    forEach(this: Iter, fn: (value: unknown, index: number) => void) { const callback = callable(fn); let i = 0; for (const v of this as unknown as Iterable<unknown>) callback(v, i++); },
    some(this: Iter, fn: (value: unknown, index: number) => unknown) { const callback = callable(fn); let i = 0; for (const v of this as unknown as Iterable<unknown>) if (callback(v, i++)) return true; return false; },
    every(this: Iter, fn: (value: unknown, index: number) => unknown) { const callback = callable(fn); let i = 0; for (const v of this as unknown as Iterable<unknown>) if (!callback(v, i++)) return false; return true; },
    find(this: Iter, fn: (value: unknown, index: number) => unknown) { const callback = callable(fn); let i = 0; for (const v of this as unknown as Iterable<unknown>) if (callback(v, i++)) return v; return undefined; },
    reduce(this: Iter, fn: (acc: unknown, value: unknown, index: number) => unknown, initial?: unknown) {
      const callback = callable(fn);
      let acc = initial; let i = 0;
      for (const v of this as unknown as Iterable<unknown>) { acc = i === 0 && arguments.length < 2 ? v : callback(acc, v, i); i++; }
      if (i === 0 && arguments.length < 2) throw new TypeError('Reduce of empty iterator with no initial value');
      return acc;
    },
    join(this: Iter, separator = ',') { return [...this as unknown as Iterable<unknown>].join(separator); },
  };
  for (const [name, fn] of Object.entries(helpers)) install(iteratorPrototype, name, fn);
  if (typeof (globalThis as Record<string, unknown>).Iterator !== 'function') {
    const IteratorCtor = function Iterator(this: unknown) {
      if (!new.target) throw new TypeError("Constructor Iterator requires 'new'");
      if ((new.target as unknown) === IteratorCtor) throw new TypeError('Iterator is an abstract constructor');
    } as unknown as Record<string, unknown>;
    Object.defineProperty(IteratorCtor, 'prototype', { value: iteratorPrototype });
    Object.defineProperty(iteratorPrototype, 'constructor', { value: IteratorCtor, writable: true, configurable: true });
    install(IteratorCtor, 'from', (source: unknown) => {
      if (source === null || source === undefined || (typeof source !== 'object' && typeof source !== 'function')) throw new TypeError('Iterator.from requires an iterable or iterator');
      const iterable = source as Partial<Iterable<unknown>> & Partial<Iter>;
      const method = iterable[Symbol.iterator];
      const iterator = typeof method === 'function' ? method.call(source) : iterable;
      if (!iterator || typeof (iterator as Iter).next !== 'function') throw new TypeError('Iterator.from requires an iterable or iterator');
      return Object.getPrototypeOf(iterator) === iteratorPrototype || iterator instanceof (IteratorCtor as never) ? iterator : wrap(iterator as Iter);
    });
    Object.defineProperty(globalThis, 'Iterator', { value: IteratorCtor, writable: true, configurable: true });
  }
}

// AsyncIterator global (Chrome 122 alongside Iterator helpers). Nothing in
// the bundle calls it today; install the constructor + prototype helpers so
// a future dependency cannot repeat the Iterator crash.
{
  const asyncGenPrototype = Object.getPrototypeOf((async function* () {})());
  const asyncIteratorPrototype = Object.getPrototypeOf(asyncGenPrototype);
  type AIter = AsyncIterator<unknown>;
  const wrap = (iterator: AIter): AIter => {
    const wrapped = Object.create(asyncIteratorPrototype) as AIter;
    wrapped.next = (...args: [] | [unknown]) => iterator.next(...args);
    if (iterator.return) wrapped.return = (value?: unknown) => iterator.return!(value);
    if (iterator.throw) wrapped.throw = (error?: unknown) => iterator.throw!(error);
    return wrapped;
  };
  const callable = (fn: unknown): ((...args: unknown[]) => unknown) => {
    if (typeof fn !== 'function') throw new TypeError('Callback must be a function');
    return fn as (...args: unknown[]) => unknown;
  };
  const limitCount = (value: unknown) => {
    const count = Math.trunc(Number(value));
    if (Number.isNaN(count)) return 0;
    if (count < 0) throw new RangeError('Limit must be non-negative');
    return count;
  };
  const helpers: Record<string, AnyFn> = {
    map(this: AIter, fn: (value: unknown, index: number) => unknown) {
      const callback = callable(fn), source = this; let index = 0;
      return wrap({ next: async () => { const r = await source.next(); return r.done ? r : { value: await callback(r.value, index++), done: false }; } });
    },
    filter(this: AIter, fn: (value: unknown, index: number) => unknown) {
      const callback = callable(fn), source = this; let index = 0;
      return wrap({ next: async () => { for (;;) { const r = await source.next(); if (r.done || await callback(r.value, index++)) return r; } } });
    },
    take(this: AIter, limit: number) {
      const source = this; let remaining = limitCount(limit);
      return wrap({ next: async () => remaining-- > 0 ? source.next() : (await source.return?.(), { value: undefined, done: true }) });
    },
    drop(this: AIter, count: number) {
      const source = this; let remaining = limitCount(count);
      return wrap({ next: async () => { while (remaining-- > 0) { const r = await source.next(); if (r.done) return r; } return source.next(); } });
    },
    flatMap(this: AIter, fn: (value: unknown, index: number) => unknown) {
      const callback = callable(fn), source = this; let index = 0; let inner: AIter | null = null;
      return wrap({ next: async () => { for (;;) { if (inner) { const r = await inner.next(); if (!r.done) return r; inner = null; } const r = await source.next(); if (r.done) return r; const mapped = await callback(r.value, index++); const iterator = mapped == null ? undefined : (mapped as Partial<AsyncIterable<unknown> & Iterable<unknown>>)[Symbol.asyncIterator]?.() ?? (mapped as Iterable<unknown>)[Symbol.iterator]?.(); if (!iterator || typeof (iterator as AIter).next !== 'function') throw new TypeError('flatMap callback must return an async iterable or iterable'); inner = iterator as AIter; } }, return: async (v?: unknown) => { await inner?.return?.(v); return (await source.return?.(v)) ?? { value: v, done: true }; } });
    },
    toArray(this: AIter) { return (async () => { const out: unknown[] = []; for await (const v of this as unknown as AsyncIterable<unknown>) out.push(v); return out; })(); },
    forEach(this: AIter, fn: (value: unknown, index: number) => unknown) { const callback = callable(fn); return (async () => { let i = 0; for await (const v of this as unknown as AsyncIterable<unknown>) await callback(v, i++); })(); },
    some(this: AIter, fn: (value: unknown, index: number) => unknown) { const callback = callable(fn); return (async () => { let i = 0; for await (const v of this as unknown as AsyncIterable<unknown>) if (await callback(v, i++)) return true; return false; })(); },
    every(this: AIter, fn: (value: unknown, index: number) => unknown) { const callback = callable(fn); return (async () => { let i = 0; for await (const v of this as unknown as AsyncIterable<unknown>) if (!await callback(v, i++)) return false; return true; })(); },
    find(this: AIter, fn: (value: unknown, index: number) => unknown) { const callback = callable(fn); return (async () => { let i = 0; for await (const v of this as unknown as AsyncIterable<unknown>) if (await callback(v, i++)) return v; return undefined; })(); },
    reduce(this: AIter, fn: (acc: unknown, value: unknown, index: number) => unknown, initial?: unknown) {
      const callback = callable(fn);
      return (async () => {
        let acc = initial; let i = 0; let has = arguments.length >= 2;
        for await (const v of this as unknown as AsyncIterable<unknown>) { if (!has) { acc = v; has = true; } else acc = await callback(acc, v, i); i++; }
        if (!has) throw new TypeError('Reduce of empty iterator with no initial value');
        return acc;
      })();
    },
  };
  for (const [name, fn] of Object.entries(helpers)) install(asyncIteratorPrototype, name, fn);
  if (typeof (globalThis as Record<string, unknown>).AsyncIterator !== 'function') {
    const AsyncIteratorCtor = function AsyncIterator(this: unknown) {
      if (!new.target) throw new TypeError("Constructor AsyncIterator requires 'new'");
      if ((new.target as unknown) === AsyncIteratorCtor) throw new TypeError('AsyncIterator is an abstract constructor');
    } as unknown as Record<string, unknown>;
    Object.defineProperty(AsyncIteratorCtor, 'prototype', { value: asyncIteratorPrototype });
    install(AsyncIteratorCtor, 'from', (source: unknown) => {
      if (source === null || source === undefined || (typeof source !== 'object' && typeof source !== 'function')) throw new TypeError('AsyncIterator.from requires an async iterable or iterator');
      const iterable = source as Partial<AsyncIterable<unknown>> & Partial<AIter>;
      const method = iterable[Symbol.asyncIterator];
      const iterator = typeof method === 'function' ? method.call(source) : iterable;
      if (!iterator || typeof (iterator as AIter).next !== 'function') throw new TypeError('AsyncIterator.from requires an async iterable or iterator');
      return Object.getPrototypeOf(iterator) === asyncIteratorPrototype || iterator instanceof (AsyncIteratorCtor as never) ? iterator : wrap(iterator as AIter);
    });
    Object.defineProperty(globalThis, 'AsyncIterator', { value: AsyncIteratorCtor, writable: true, configurable: true });
  }
}

// String well-formedness (Chrome 111), URL.canParse (Chrome 120),
// Error.isError (Chrome 134+): cheap to cover before a dependency uses them.
const stringProto = String.prototype as unknown as Record<string, unknown>;
install(stringProto, 'isWellFormed', function isWellFormed(this: string) {
  return !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(String(this));
});
install(stringProto, 'toWellFormed', function toWellFormed(this: string) {
  return String(this).replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
});
if (typeof URL !== 'undefined') {
  install(URL, 'canParse', (url: string, base?: string) => { try { new URL(url, base); return true; } catch { return false; } });
  // URL.parse (Chrome 126): pdf.js calls it unguarded when opening a PDF
  // ("Unable to open PDF: URL.parse is not a function" on the phone shell).
  install(URL, 'parse', (url: string, base?: string) => { try { return new URL(url, base); } catch { return null; } });
}
install(Error, 'isError', (value: unknown) => value instanceof Error);

// ArrayBuffer transfer (Chrome 114). pdf.js only probes `.resizable`
// (guarded), but transfer is the natural next unguarded call.
{
  const bufferProto = ArrayBuffer.prototype as unknown as Record<string, unknown>;
  install(bufferProto, 'transfer', function transfer(this: ArrayBuffer, newLength?: number) {
    const copy = new ArrayBuffer(newLength ?? this.byteLength);
    new Uint8Array(copy).set(new Uint8Array(this).subarray(0, copy.byteLength));
    return copy;
  });
  install(bufferProto, 'transferToFixedLength', function transferToFixedLength(this: ArrayBuffer, newLength?: number) {
    return (this as unknown as { transfer: (n?: number) => ArrayBuffer }).transfer(newLength);
  });
}

// Intl.Segmenter is Chrome 87, so the Chrome-100 baseline has it; cover
// even older WebViews with a grapheme/word approximation good enough for
// pdf.js double-click word selection.
if (typeof Intl !== 'undefined' && typeof (Intl as Record<string, unknown>).Segmenter !== 'function') {
  class SegmenterShim {
    #granularity: string;
    constructor(_locales?: unknown, options?: { granularity?: string }) { this.#granularity = options?.granularity ?? 'grapheme'; }
    segment(input: string) {
      const text = String(input);
      const parts: { segment: string; index: number; input: string; isWordLike?: boolean }[] = [];
      if (this.#granularity === 'word') {
        for (const match of text.matchAll(/[\p{L}\p{N}_]+|[^\p{L}\p{N}_]/gu)) {
          parts.push({ segment: match[0], index: match.index, input: text, isWordLike: /[\p{L}\p{N}_]/u.test(match[0]) });
        }
      } else {
        let index = 0;
        for (const ch of text) {
          const last = parts[parts.length - 1];
          if (last && (/[\u0300-\u036F\uFE20-\uFE2F]/.test(ch) || ch === '\u200D' || last.segment.endsWith('\u200D'))) last.segment += ch;
          else parts.push({ segment: ch, index, input: text });
          index += ch.length;
        }
      }
      return {
        containing: (at: number) => {
          const index = Math.trunc(Number(at)) || 0;
          if (index < 0 || index >= text.length) return undefined;
          return parts.find((part) => index >= part.index && index < part.index + part.segment.length);
        },
        [Symbol.iterator]: () => parts[Symbol.iterator](),
      };
    }
  }
  Object.defineProperty(Intl, 'Segmenter', { value: SegmenterShim, writable: true, configurable: true });
}

// DOM fallbacks for the main thread (workers have no document). Popover
// (Chrome 114) is used unguarded across menus: matches(':popover-open')
// throws on old engines and showPopover/hidePopover do not exist. Degrade
// to a class-toggled absolutely-positioned panel with toggle events.
if (typeof document !== 'undefined' && typeof HTMLElement !== 'undefined'
    && typeof (HTMLElement.prototype as unknown as Record<string, unknown>).showPopover !== 'function') {
  const openClass = 'papilot-popover-open';
  const style = document.createElement('style');
  style.textContent = `[popover]:not(.${openClass}){display:none!important}`;
  (document.head ?? document.documentElement).append(style);
  const fireToggle = (element: HTMLElement, newState: string) => {
    let event: Event;
    try { event = new ToggleEvent('toggle', { newState, oldState: newState === 'open' ? 'closed' : 'open' } as ToggleEventInit); }
    catch { event = new Event('toggle'); Object.assign(event, { newState, oldState: newState === 'open' ? 'closed' : 'open' }); }
    element.dispatchEvent(event);
  };
  const elementProto = HTMLElement.prototype as unknown as Record<string, unknown>;
  install(elementProto, 'showPopover', function showPopover(this: HTMLElement) {
    if (this.classList.contains(openClass)) return;
    this.classList.add(openClass);
    fireToggle(this, 'open');
  });
  install(elementProto, 'hidePopover', function hidePopover(this: HTMLElement) {
    if (!this.classList.contains(openClass)) return;
    this.classList.remove(openClass);
    fireToggle(this, 'closed');
  });
  install(elementProto, 'togglePopover', function togglePopover(this: HTMLElement, force?: boolean) {
    const open = force ?? !this.classList.contains(openClass);
    if (open) (this as unknown as { showPopover: () => void }).showPopover();
    else (this as unknown as { hidePopover: () => void }).hidePopover();
    return open;
  });
  const nativeMatches = Element.prototype.matches;
  (Element.prototype as unknown as Record<string, unknown>).matches = function matches(this: Element, selector: string) {
    if (selector.includes(':popover-open')) {
      return nativeMatches.call(this, selector.replaceAll(':popover-open', `.${openClass}`));
    }
    return nativeMatches.call(this, selector);
  };
  // Light-dismiss: a click outside an open auto popover closes it.
  document.addEventListener('pointerdown', (event) => {
    for (const element of document.querySelectorAll<HTMLElement>(`[popover="auto"].${openClass}`)) {
      if (!element.contains(event.target as Node)) (element as unknown as { hidePopover: () => void }).hidePopover();
    }
  }, true);
}

// Element.checkVisibility (Chrome 105), called unguarded in panel code.
if (typeof Element !== 'undefined') {
  install(Element.prototype as unknown as Record<string, unknown>, 'checkVisibility', function checkVisibility(this: Element, options?: { checkOpacity?: boolean; checkVisibilityCSS?: boolean; visibilityProperty?: boolean }) {
    if (!this.isConnected || this.getClientRects().length === 0) return false;
    const style = getComputedStyle(this);
    if (style.display === 'none' || style.contentVisibility === 'hidden') return false;
    if ((options?.checkVisibilityCSS ?? options?.visibilityProperty) && style.visibility !== 'visible') return false;
    if (options?.checkOpacity && style.opacity === '0') return false;
    return true;
  });
}

// Dialog showModal: present in desktop Chrome since 37 but missing from
// some Android WebViews. Fall back to a plain open dialog.
if (typeof HTMLDialogElement !== 'undefined'
    && typeof (HTMLDialogElement.prototype as unknown as Record<string, unknown>).showModal !== 'function') {
  const dialogProto = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
  install(dialogProto, 'showModal', function showModal(this: HTMLDialogElement) { this.setAttribute('open', ''); });
  install(dialogProto, 'show', function show(this: HTMLDialogElement) { this.setAttribute('open', ''); });
  install(dialogProto, 'close', function close(this: HTMLDialogElement, returnValue?: string) {
    if (returnValue !== undefined) this.returnValue = returnValue;
    this.removeAttribute('open');
    this.dispatchEvent(new Event('close'));
  });
}

// CSS units newer than the baseline (dvh/svh, Chrome 108): the app shell
// heights collapse without them, so pin them to vh when unsupported.
// :has/color-mix/oklch/container queries only drop declarations and degrade
// visually; they cannot crash the view.
if (typeof document !== 'undefined' && typeof CSS !== 'undefined' && !CSS.supports('height: 100dvh')) {
  const style = document.createElement('style');
  style.textContent = '.app-shell,.main,.sidebar{height:100vh}.boot-splash{min-height:100vh}';
  (document.head ?? document.documentElement).append(style);
}

// Standard mask-image arrived in Chrome 120. The Chrome 117 Android
// WebView only has -webkit-mask-image, and there it paints the scroll-fade
// gradient itself as an opaque black layer over the settings category list
// (and the other faded panes), hiding the content behind it while taps
// still land. Skip those fades where the standard property is missing.
// A CSS @supports rule cannot express this: the build rewrites it to also
// accept the -webkit- property, which the old WebView does support.
if (typeof document !== 'undefined' && typeof CSS !== 'undefined'
    && !CSS.supports('mask-image: linear-gradient(black, transparent)')) {
  const style = document.createElement('style');
  style.textContent = '.settings-categories,.settings-content-body,.runtime-providers-list,'
    + '.command-palette-list[data-fade-top][data-fade-bottom]{-webkit-mask-image:none}';
  (document.head ?? document.documentElement).append(style);
}

export {};
