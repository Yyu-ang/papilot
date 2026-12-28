import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { gunzipSync, gzipSync } from "node:zlib";
import { TextMap } from "./text-map.ts";

let ansiEncoding: string | undefined;
export function windowsEncoding() {
  if (ansiEncoding) return ansiEncoding;
  const output = execFileSync(
    path.join(process.env.SystemRoot || "C:\\Windows", "System32/reg.exe"),
    [
      "query",
      "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage",
      "/v",
      "ACP",
    ],
    { encoding: "utf8", windowsHide: true, timeout: 5000 },
  );
  const code = /\bACP\s+REG_SZ\s+(\d+)/i.exec(output)?.[1];
  const names: Record<string, string> = {
    "65001": "utf-8",
    "932": "shift_jis",
    "936": "gbk",
    "949": "euc-kr",
    "950": "big5",
    "874": "windows-874",
  };
  return (ansiEncoding = names[code || ""] || (code ? `windows-${code}` : "utf-8"));
}

const INPUT_LINE = /^(Input:\d+:)([^\r\n]*)/gm;
const NON_ASCII = /[^\x00-\x7f]/;

function hasWindowsRoot(file: string) {
  return /^[a-z]:[\\/]/i.test(file) || file.startsWith("\\\\") || file.startsWith("//");
}

function isAbsolutePath(file: string, windows: boolean) {
  if (!windows) return file.startsWith("/");
  return hasWindowsRoot(file) || file.startsWith("/") || file.startsWith("\\");
}

function plainWindowsPath(file: string) {
  if (/^[\\/]{2}\?[\\/](?=[a-zA-Z]:)/.test(file)) return file.slice(4);
  if (/^[\\/]{2}\?[\\/]UNC[\\/]/i.test(file)) return "//" + file.slice(8);
  return file;
}

function resolvePlatformPath(file: string, windows: boolean, base?: string) {
  if (windows) {
    file = plainWindowsPath(file);
    if (base) base = plainWindowsPath(base);
  }
  if (windows && (hasWindowsRoot(file) || (base ? hasWindowsRoot(base) : false))) {
    const resolved = base
      ? path.win32.resolve(base, file)
      : path.win32.normalize(file);
    return resolved.replaceAll("\\", "/");
  }
  const slash = windows ? file.replaceAll("\\", "/") : file;
  const baseSlash = base && windows ? base.replaceAll("\\", "/") : base;
  return baseSlash
    ? path.posix.resolve(baseSlash, slash)
    : path.posix.normalize(slash);
}

function canonicalPath(file: string, windows: boolean, base?: string) {
  const resolved = resolvePlatformPath(file, windows, base);
  return windows ? resolved.toLowerCase() : resolved;
}

function isInsideRoot(root: string, file: string, windows: boolean) {
  const base = canonicalPath(root, windows);
  const target = canonicalPath(file, windows);
  const prefix = base.endsWith("/") ? base : base + "/";
  return target === base || target.startsWith(prefix);
}

function nonAsciiInputs(text: string) {
  const inputs: string[] = [];
  for (const match of text.matchAll(INPUT_LINE)) {
    const input = match[2];
    if (NON_ASCII.test(input)) inputs.push(input.replaceAll("\\", "/"));
  }
  return inputs;
}

// Windows TeX can write Input paths in the system ANSI code page (TeX Live)
// or with backslashes (MiKTeX). The WASI parser receives UTF-8, forward-slash
// queries; normalize its in-memory input only, preserving compiler files.
export function windowsSynctex(
  data: Uint8Array,
  encoding: () => string = windowsEncoding,
  match?: (input: string) => boolean | number,
): Uint8Array {
  const compressed = data[0] === 0x1f && data[1] === 0x8b;
  const plain = compressed ? gunzipSync(data) : data;
  let text: string, legacy = false;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(plain);
    // Some ANSI byte sequences are also valid UTF-8 (for example GBK D0 A1 is
    // "小" in CP936 and Cyrillic "С" in UTF-8). Disambiguate across every
    // non-ASCII Input record against actual files on disk.
    if (match) {
      const tally = (inputs: string[]) => {
        let existing = 0, inRoot = 0;
        for (const input of inputs) {
          const result = match(input);
          const score = typeof result === "boolean" ? (result ? 1 : 0) : result;
          if (score >= 1) existing++;
          if (score >= 2) inRoot++;
        }
        return { existing, inRoot };
      };
      const utf8Inputs = nonAsciiInputs(text);
      const utf8Tally = tally(utf8Inputs);
      // Only consult the Windows ANSI code page when UTF-8 leaves at least one
      // non-ASCII Input path unresolved on disk.
      if (utf8Inputs.length && utf8Tally.existing < utf8Inputs.length) {
        try {
          const codec = encoding();
          if (!/^utf-?8$/i.test(codec)) {
            const candidate = new TextDecoder(codec, { fatal: true }).decode(
              plain,
            );
            const legacyTally = tally(nonAsciiInputs(candidate));
            if (
              legacyTally.existing > utf8Tally.existing ||
              (legacyTally.existing === utf8Tally.existing &&
                legacyTally.inRoot > utf8Tally.inRoot)
            ) {
              text = candidate;
              legacy = true;
            }
          }
        } catch {
          // Keep valid UTF-8 when the ANSI code page is unavailable or rejects the bytes.
        }
      }
    }
  } catch {
    text = new TextDecoder(encoding(), { fatal: true }).decode(plain);
    legacy = true;
  }
  // Decode first: a legacy multibyte character may itself contain byte 0x5c.
  const normalized = text.replace(
    INPUT_LINE,
    (_, head: string, input: string) => head + input.replaceAll("\\", "/"),
  );
  if (!legacy && normalized === text) return data;
  const utf8 = Buffer.from(normalized, "utf8");
  return compressed ? gzipSync(utf8) : utf8;
}

// SyncTeX's own parser (synctex_parser.c with zlib), compiled to WebAssembly
// by native/synctex/build.sh. `synctex view` parses the whole .synctex.gz
// again for every query; an index parses it once and answers each forward
// query from the parser's table of nodes by input file and line, with the
// values the CLI prints.
let compiled: WebAssembly.Module | undefined;
const wasm = () =>
  (compiled ??= new WebAssembly.Module(
    fs.readFileSync(new URL("./synctex.wasm", import.meta.url)),
  ));

interface Exports {
  memory: WebAssembly.Memory;
  _initialize?: () => void;
  st_alloc(size: number): number;
  st_free(pointer: number): void;
  st_open(output: number): number;
  st_close(): void;
  st_view(input: number, line: number): number;
  st_results(): number;
  st_edit(page: number, h: number, v: number): number;
  st_edit_results(): number;
  st_input_name(tag: number): number;
  st_inputs(): number;
  st_input_results(): number;
  st_boxes(page: number): number;
  st_box_results(): number;
}

// Page (1-based), x, y, h, v, W, H: the fields of a `synctex view` result.
export type ViewResult = [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];
export interface EditResult {
  input: string;
  line: number;
}
export interface SynctexOptions {
  /** The directory TeX ran in, for resolving relative Input records. */
  cwd?: string;
  /** The compiled snapshot's source folder, used to disambiguate Windows ANSI paths. */
  root?: string;
  encoding?: () => string;
  exists?: (file: string) => boolean;
}
export type BaselineBox = [
  left: number,
  top: number,
  right: number,
  bottom: number,
  flowBaseline: number,
  ownBaseline: number,
  depth: number,
];
interface BoxTree {
  boxes: Float64Array;
  bottom: Float64Array;
}
function boxTree(boxes: BaselineBox[]): BoxTree {
  const tree = {
    boxes: new Float64Array(boxes.flat()),
    bottom: new Float64Array(boxes.length),
  };
  // The midpoint is the root of each sorted interval. Only its maximum
  // bottom needs storage; child pointers are implicit in the two halves.
  const index = (start: number, end: number): number => {
    if (start === end) return -Infinity;
    const mid = (start + end) >>> 1;
    return (tree.bottom[mid] = Math.max(
      boxes[mid][3],
      index(start, mid),
      index(mid + 1, end),
    ));
  };
  index(0, boxes.length);
  return tree;
}

// The few WASI calls the parser makes, served from JavaScript: it reads the
// .synctex(.gz) file next to the PDF and prints warnings, nothing else.
// (Node's own WASI can collect garbage inside fd_read while a WebAssembly
// frame is on the stack, which crashes V8.)
const ERRNO = {
  SUCCESS: 0,
  ACCES: 2,
  BADF: 8,
  INVAL: 28,
  NOENT: 44,
  NOTSUP: 58,
};
const ROOT = 3;
function system(
  memory: () => WebAssembly.Memory,
  directory: string,
  windows: boolean,
  options: SynctexOptions,
) {
  const files = new Map<number, { data: Uint8Array; position: number }>();
  let next = ROOT + 1;
  const view = () => new DataView(memory().buffer),
    bytes = () => new Uint8Array(memory().buffer);
  const vectors = (iovs: number, count: number) =>
    Array.from({ length: count }, (_, i) => [
      view().getUint32(iovs + 8 * i, true),
      view().getUint32(iovs + 8 * i + 4, true),
    ]);
  const exists = options.exists ?? fs.existsSync;
  const base = options.cwd ?? options.root ?? directory;
  const matchInput = (input: string) => {
    const candidate = resolvePlatformPath(input, windows, base);
    if (!exists(candidate)) return options.root ? 0 : false;
    if (!options.root) return true;
    return isInsideRoot(options.root, candidate, windows) ? 2 : 1;
  };
  return {
    environ_sizes_get(count: number, size: number) {
      view().setUint32(count, 0, true);
      view().setUint32(size, 0, true);
      return ERRNO.SUCCESS;
    },
    environ_get: () => ERRNO.SUCCESS,
    clock_time_get(_id: number, _precision: bigint, out: number) {
      view().setBigUint64(out, BigInt(Date.now()) * 1_000_000n, true);
      return ERRNO.SUCCESS;
    },
    // The only preopened directory is the file system root.
    fd_prestat_get(fd: number, out: number) {
      if (fd !== ROOT) return ERRNO.BADF;
      view().setUint8(out, 0);
      view().setUint32(out + 4, 1, true);
      return ERRNO.SUCCESS;
    },
    fd_prestat_dir_name(fd: number, path: number, length: number) {
      if (fd !== ROOT || length < 1) return ERRNO.BADF;
      bytes()[path] = 0x2f;
      return ERRNO.SUCCESS;
    },
    path_open(
      dir: number,
      _lookup: number,
      path: number,
      length: number,
      openFlags: number,
      _rights: bigint,
      _inherited: bigint,
      _fdFlags: number,
      out: number,
    ) {
      if (dir !== ROOT) return ERRNO.BADF;
      if (openFlags !== 0) return ERRNO.ACCES; // read only: no create or truncate
      const virtual = new TextDecoder().decode(
        bytes().subarray(path, path + length),
      );
      const name = directory + "/" + virtual.replace(/^papilot\//, "");
      let data: Uint8Array;
      try {
        if (!fs.statSync(name).isFile()) return ERRNO.NOENT;
        data = fs.readFileSync(name);
        if (windows)
          data = windowsSynctex(data, options.encoding, matchInput);
      } catch {
        return ERRNO.NOENT;
      }
      files.set(next, { data, position: 0 });
      view().setUint32(out, next++, true);
      return ERRNO.SUCCESS;
    },
    fd_fdstat_get(fd: number, out: number) {
      const type = fd <= 2 ? 2 : fd === ROOT ? 3 : files.has(fd) ? 4 : -1;
      if (type < 0) return ERRNO.BADF;
      view().setUint8(out, type);
      view().setUint16(out + 2, 0, true);
      view().setBigUint64(out + 8, 0xffffffffffffffffn, true);
      view().setBigUint64(out + 16, 0xffffffffffffffffn, true);
      return ERRNO.SUCCESS;
    },
    fd_read(fd: number, iovs: number, count: number, out: number) {
      const file = files.get(fd);
      if (!file)
        return fd === 0
          ? (view().setUint32(out, 0, true), ERRNO.SUCCESS)
          : ERRNO.BADF;
      let read = 0;
      for (const [at, size] of vectors(iovs, count)) {
        const chunk = file.data.subarray(file.position, file.position + size);
        bytes().set(chunk, at);
        file.position += chunk.length;
        read += chunk.length;
        if (chunk.length < size) break;
      }
      view().setUint32(out, read, true);
      return ERRNO.SUCCESS;
    },
    fd_seek(fd: number, offset: bigint, whence: number, out: number) {
      const file = files.get(fd);
      if (!file) return ERRNO.BADF;
      const base =
          whence === 0
            ? 0
            : whence === 1
              ? file.position
              : whence === 2
                ? file.data.length
                : NaN,
        position = base + Number(offset);
      if (!(position >= 0)) return ERRNO.INVAL;
      file.position = position;
      view().setBigUint64(out, BigInt(position), true);
      return ERRNO.SUCCESS;
    },
    fd_tell(fd: number, out: number) {
      const file = files.get(fd);
      if (!file) return ERRNO.BADF;
      view().setBigUint64(out, BigInt(file.position), true);
      return ERRNO.SUCCESS;
    },
    // Warnings go nowhere; they carry nothing a result does not.
    fd_write(fd: number, iovs: number, count: number, out: number) {
      if (fd > 2) return ERRNO.BADF;
      view().setUint32(
        out,
        vectors(iovs, count).reduce((sum, [, size]) => sum + size, 0),
        true,
      );
      return ERRNO.SUCCESS;
    },
    fd_close(fd: number) {
      return files.delete(fd) ? ERRNO.SUCCESS : ERRNO.BADF;
    },
    path_rename: () => ERRNO.NOTSUP,
    proc_exit(code: number) {
      throw new Error(`SyncTeX index exited with status ${code}`);
    },
  };
}

export class SynctexIndex {
  private exports: Exports | null;
  private boxes = new Map<number, BoxTree>();
  private inputsByKey = new Map<string, string[]>();
  private windows = process.platform === "win32";
  private base?: string;
  private realPaths = new Map<string, string | null>();
  private open: boolean;
  // Typst and pandoc builds have a text map instead (see text-map.ts).
  private text: TextMap | null = null;
  constructor(pdf: string, options: SynctexOptions = {}) {
    this.base = options.cwd ?? options.root;
    let memory: WebAssembly.Memory | undefined;
    const instance = new WebAssembly.Instance(wasm(), {
      wasi_snapshot_preview1: system(
        () => memory!,
        path.dirname(pdf),
        this.windows,
        options,
      ),
    });
    this.exports = instance.exports as unknown as Exports;
    memory = this.exports.memory;
    this.exports._initialize?.();
    // Give the POSIX WASI parser a virtual absolute path, even on a drive
    // letter or UNC share. Only its adjacent SyncTeX file reaches the host FS.
    const name = this.string("/papilot/" + path.basename(pdf));
    // Without SyncTeX data the CLI answers every query with no results.
    this.open = this.exports.st_open(name) !== 0;
    this.exports.st_free(name);
    if (this.open) this.indexInputs();
    else this.text = TextMap.open(pdf, this.windows);
  }
  private string(text: string) {
    const encoded = new TextEncoder().encode(text + "\0"),
      at = this.exports!.st_alloc(encoded.length);
    if (!at) throw new Error("SyncTeX index ran out of memory");
    new Uint8Array(this.exports!.memory.buffer, at, encoded.length).set(
      encoded,
    );
    return at;
  }
  private readString(pointer: number) {
    if (!pointer || !this.exports) return null;
    const memory = new Uint8Array(this.exports.memory.buffer);
    let end = pointer;
    while (end < memory.length && memory[end] !== 0) end++;
    return new TextDecoder().decode(memory.subarray(pointer, end));
  }
  private realPathOf(file: string) {
    if (this.realPaths.has(file)) return this.realPaths.get(file)!;
    let resolved: string | null = null;
    try {
      resolved = fs.realpathSync(file);
    } catch {
      resolved = null;
    }
    this.realPaths.set(file, resolved);
    return resolved;
  }
  private indexInputs() {
    if (!this.exports) return;
    const count = this.exports.st_inputs();
    if (count <= 0) return;
    const tags = Array.from(
      new Int32Array(
        this.exports.memory.buffer,
        this.exports.st_input_results(),
        count,
      ),
    );
    const add = (key: string, recorded: string) => {
      let list = this.inputsByKey.get(key);
      if (!list) this.inputsByKey.set(key, (list = []));
      if (!list.includes(recorded)) list.push(recorded);
    };
    for (const tag of tags) {
      const recorded = this.readString(this.exports.st_input_name(tag));
      if (!recorded) continue;
      const resolved = resolvePlatformPath(recorded, this.windows, this.base);
      add(this.windows ? resolved.toLowerCase() : resolved, recorded);
      const real = this.realPathOf(resolved);
      if (real) add(canonicalPath(real, this.windows), recorded);
    }
  }
  private viewRecorded(recorded: string, line: number): ViewResult[] {
    if (!this.exports) return [];
    const name = this.string(recorded),
      count = this.exports.st_view(name, line);
    this.exports.st_free(name);
    const rows: ViewResult[] = [];
    if (count > 0) {
      const data = new Float64Array(
        this.exports.memory.buffer,
        this.exports.st_results(),
        count * 7,
      );
      for (let i = 0; i < count; i++)
        rows.push(Array.from(data.subarray(i * 7, i * 7 + 7)) as ViewResult);
    }
    return rows;
  }
  // What `synctex view -i line:0:input -o pdf` reports, in its order.
  view(input: string, line: number): ViewResult[] {
    if (this.text) return this.text.view(resolvePlatformPath(input, this.windows, this.base), line);
    if (!this.exports || !this.open) return [];
    const matched = new Set<string>();
    const resolved = resolvePlatformPath(input, this.windows, this.base);
    const keys = [this.windows ? resolved.toLowerCase() : resolved];
    const real = this.realPathOf(resolved);
    if (real) keys.push(canonicalPath(real, this.windows));
    for (const key of keys)
      for (const recorded of this.inputsByKey.get(key) ?? [])
        matched.add(recorded);
    if (matched.size) {
      const rows: ViewResult[] = [];
      for (const recorded of matched)
        rows.push(...this.viewRecorded(recorded, line));
      return rows;
    }
    // Only fall back to SyncTeX's suffix lookup for relative queries with no
    // known base directory; resolved paths must not match an unrelated folder.
    if (this.base || isAbsolutePath(input, this.windows)) return [];
    return this.viewRecorded(
      this.windows ? input.replaceAll("\\", "/") : input,
      line,
    );
  }
  // What `synctex edit -o page:x:y:pdf` reports, in the scanner's order.
  edit(page: number, x: number, y: number): EditResult[] {
    if (this.text) return this.text.edit(page, x, y);
    if (!this.exports || !this.open) return [];
    const count = this.exports.st_edit(page, x, y);
    if (count <= 0) return [];
    const pairs = Array.from(
      new Int32Array(
        this.exports.memory.buffer,
        this.exports.st_edit_results(),
        count * 2,
      ),
    );
    const rows: EditResult[] = [];
    for (let i = 0; i < count; i++) {
      const input = this.readString(this.exports.st_input_name(pairs[i * 2]));
      const line = pairs[i * 2 + 1];
      if (input && line > 0) rows.push({ input, line });
    }
    return rows;
  }
  baseline(
    page: number,
    x: number,
    y: number,
  ): [flowBaseline: number, ownBaseline: number][] {
    if (!this.exports || !this.open) return [];
    if (!this.boxes.has(page)) {
      const count = this.exports.st_boxes(page),
        data = new Float64Array(
          this.exports.memory.buffer,
          this.exports.st_box_results(),
          count * 7,
        ),
        boxes = Array.from(
          { length: count },
          (_, i) => Array.from(data.subarray(i * 7, i * 7 + 7)) as BaselineBox,
        )
          .filter((box) => box.every(Number.isFinite))
          .sort((a, b) => a[1] - b[1]);
      this.boxes.set(page, boxTree(boxes));
    }
    let distance = Infinity;
    const candidates: number[] = [],
      tree = this.boxes.get(page)!,
      data = tree.boxes;
    // Keep equal-baseline alternatives for complete-line association: an
    // overflowing script can overlap another line's glyph at the same point.
    const visit = (start: number, end: number) => {
      if (start === end) return;
      const mid = (start + end) >>> 1,
        at = mid * 7;
      if (tree.bottom[mid] < y - 0.01) return;
      visit(start, mid);
      if (data[at + 1] > y + 0.01) return;
      if (
        data[at + 3] >= y - 0.01 &&
        x >= data[at] - 0.01 &&
        x <= data[at + 2] + 0.01
      ) {
        candidates.push(at);
        distance = Math.min(distance, Math.abs(y - data[at + 5]));
      }
      visit(mid + 1, end);
    };
    visit(0, tree.bottom.length);
    return candidates
      .filter((at) => Math.abs(y - data[at + 5]) <= distance + 0.01)
      .sort((a, b) => data[b + 6] - data[a + 6])
      .map((at) => [data[at + 4], data[at + 5]]);
  }

  close() {
    if (!this.exports) return;
    this.exports.st_close();
    this.exports = null;
    this.boxes.clear();
    this.inputsByKey.clear();
    this.realPaths.clear();
  }
}
