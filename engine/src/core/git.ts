import fs from "node:fs";
import { createHash } from "node:crypto";
import { mergeText } from "./text-edits.ts";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { capture, run, startTracked, which } from "./process.ts";
import { realPath, same } from "./files.ts";
import { moveLegacyState } from "./legacy-state.ts";
const IDENTITY = {
  GIT_AUTHOR_NAME: "Papilot",
  GIT_AUTHOR_EMAIL: "papilot@localhost",
  GIT_COMMITTER_NAME: "Papilot",
  GIT_COMMITTER_EMAIL: "papilot@localhost",
};
export class GitError extends Error {}
/** The full setup a missing-git-lfs error must name: installing the binary
 *  alone does not configure the filters a paper needs. */
const LFS_INSTALL = 'install Git LFS (https://git-lfs.com) and run "git lfs install" in the paper folder';
/** A Git LFS pointer as stored in a Git blob: the file's content lives in
 *  the LFS object store, addressed by its SHA-256. */
export interface LfsPointer { oid: string; size: number }
/** A blob's id and size, read without its contents. */
export interface BlobInfo { oid: string; size: number }
// Content per Git process stays below process.ts's output buffer, so a
// comparison with many changed files cannot overflow it.
const BLOB_BATCH_BYTES = 48 * 1024 * 1024;
// The first bytes of an oversized blob, enough to tell binary from text.
const BLOB_HEAD_BYTES = 8 * 1024;
const GIT_FLAGS = ["-c", "core.quotepath=off", "-c", "core.autocrlf=false", "--literal-pathspecs"];
// Keys are alphabetical after `version`, so extension lines precede `oid`.
const LFS_EXT = String.raw`(?:ext-[0-9]+-[A-Za-z0-9._-]{1,32} [0-9]+ sha256:[0-9a-f]{64}\r?\n)*`;
const LFS_POINTER = new RegExp(
  String.raw`^version https://git-lfs\.github\.com/spec/v1\r?\n` + LFS_EXT +
  String.raw`oid sha256:([0-9a-f]{64})\r?\nsize ([0-9]+)\r?\n` + LFS_EXT + "$");
/** The LFS pointer a blob holds, or null for ordinary content. Pointers are
 *  a few hundred bytes; anything larger is never one. */
export function parseLfsPointer(data: Buffer | null | undefined): LfsPointer | null {
  if (!data || data.length > 1024) return null;
  const match = LFS_POINTER.exec(data.toString("utf8"));
  const size = match ? Number(match[2]) : NaN;
  return match && Number.isSafeInteger(size) ? { oid: match[1], size } : null;
}
let cachedBinary: { pathEnv: string; execPath: string; value: string } | undefined;
export function gitBinary() {
  const pathEnv = process.env.PATH ?? process.env.Path ?? "";
  const execPath = process.env.GIT_EXEC_PATH ?? "";
  if (cachedBinary && cachedBinary.pathEnv === pathEnv && cachedBinary.execPath === execPath) return cachedBinary.value;
  let resolved = which("git") ?? "git";
  try {
    const candidate = path.join(
      run(resolved, ["--exec-path"]).stdout.toString().trim(),
      process.platform === "win32" ? "git.exe" : "git",
    );
    fs.accessSync(candidate, fs.constants.X_OK);
    resolved = candidate;
  } catch {
    /* The PATH executable remains usable. */
  }
  cachedBinary = { pathEnv, execPath, value: resolved };
  return resolved;
}
// A repository's Git directory, looked up once: every build and connection
// asks for it, and each lookup would run Git. It is looked up again if the
// directory disappears, as when a repository is moved.
const gitDirs = new Map<string, string>();
export function gitDirOf(root: string) {
  root = realPath(root);
  let dir = gitDirs.get(root);
  if (!dir || !fs.existsSync(dir)) {
    dir = new Repo(root).gitDir();
    gitDirs.set(root, dir);
  }
  return dir;
}
/** Papilot keeps a paper's review state in this folder of its Git directory,
 *  and the commits of its tasks in refs below REFS. */
export const STATE = "papilot";
export const REFS = "refs/papilot/";
const moved = new Set<string>();
/** The state folder of a Git directory. Every path into it comes from here,
 *  so a paper's earlier state has moved before anything in it is read or
 *  created. */
export function stateDir(gitDir: string) {
  if (!moved.has(gitDir)) {
    moveLegacyState(gitDir, (args, input) => run(gitBinary(), ["--git-dir", gitDir, ...args], { input }).stdout.toString(), STATE, REFS);
    moved.add(gitDir);
  }
  return path.join(gitDir, STATE);
}
export const stateOf = (root: string) => stateDir(gitDirOf(root));
export const within = (file: string, scopes: readonly string[]) =>
  scopes.some(
    (scope) =>
      !scope ||
      scope === "." ||
      file === scope ||
      file.startsWith(scope.replace(/\/+$/, "") + "/"),
  );
export function cleanPath(value: string) {
  const normalized = value.replaceAll("\\", "/");
  const parts = normalized.split("/").filter((p) => p && p !== ".");
  if (normalized.startsWith("/") || /^[a-z]:/i.test(normalized) || parts.includes("..") || parts[0]?.toLowerCase() === ".git")
    throw new Error(`Use a repository-relative path: ${value}`);
  return parts.join("/");
}
function temporary<T>(prefix: string, work: (folder: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return work(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
// `ls-tree -r -l -z` output as blob entries.
function parseEntries(output: Buffer) {
  return output.toString().split("\0").filter(Boolean).flatMap(entry => {
    const tab = entry.indexOf("\t"), [mode, type, oid, size] = entry.slice(0, tab).split(/ +/);
    return type === "blob" ? [{ mode, oid, size: Number(size), file: entry.slice(tab + 1) }] : [];
  });
}
// `cat-file --batch-check -z` output for these names, in order.
function parseBlobInfo(names: string[], output: Buffer) {
  const lines = output.toString().split("\n"),
    result: Record<string, BlobInfo | null> = {};
  names.forEach((name, index) => {
    const fields = (lines[index] ?? "").split(" ");
    result[name] =
      fields.length >= 3 && fields[1] === "blob" && Number.isFinite(Number(fields[2]))
        ? { oid: fields[0], size: Number(fields[2]) }
        : null;
  });
  return result;
}
// `cat-file --batch` output for these names, in order.
function parseBlobs(names: string[], output: Buffer) {
  const result: Record<string, Buffer | null> = {};
  let offset = 0;
  for (const name of names) {
    const end = output.indexOf(10, offset),
      header = output.subarray(offset, end).toString().split(" ");
    offset = end + 1;
    const size = Number(header[2]);
    result[name] =
      header[1] === "blob" && Number.isFinite(size)
        ? output.subarray(offset, offset + size)
        : null;
    if (Number.isFinite(size)) offset += size + 1;
  }
  return result;
}
// Copies an index file and keeps its modification time: Git compares a file's
// modification time with the index's own to catch edits made in the same
// instant the index was written, so a copy must not look newer than it is.
function copyIndex(from: string, to: string) {
  try {
    const stat = fs.statSync(from);
    fs.copyFileSync(from, to);
    fs.utimesSync(to, stat.atime, stat.mtime);
    return true;
  } catch {
    return false;
  }
}
// Where each checkout keeps the index its snapshots start from, and its own
// index. Linked worktrees have their own Git directory for both.
const indexes = new Map<string, { saved: string; own: string }>();
export class Repo {
  constructor(public root: string) {
    this.root = path.resolve(root);
  }
  run(
    args: string[],
    options: {
      input?: string | Buffer;
      env?: NodeJS.ProcessEnv;
      check?: boolean;
      timeout?: number;
    } = {},
  ) {
    try {
      return run(
        gitBinary(),
        // Papilot compares working-tree bytes with Git blobs. Windows Git
        // defaults to converting line endings, which would make a checkout
        // differ from its own blob; every operation here treats files as-is.
        [...GIT_FLAGS, ...args],
        { cwd: this.root, ...options },
      ).stdout;
    } catch (error) {
      throw new GitError((error as Error).message);
    }
  }
  text(args: string[], options: Parameters<Repo["run"]>[1] = {}) {
    return this.run(args, options).toString().trim();
  }
  /** `run` for servers: Git runs while the event loop answers other requests. */
  async runAsync(args: string[], options: Parameters<Repo["run"]>[1] = {}) {
    try {
      return (await capture(
        gitBinary(),
        [...GIT_FLAGS, ...args],
        { cwd: this.root, ...options },
      )).stdout;
    } catch (error) {
      throw new GitError((error as Error).message);
    }
  }
  async textAsync(args: string[], options: Parameters<Repo["run"]>[1] = {}) {
    return (await this.runAsync(args, options)).toString().trim();
  }
  toplevel() {
    return realPath(this.text(["rev-parse", "--show-toplevel"]));
  }
  gitDir() {
    return realPath(this.text(["rev-parse", "--absolute-git-dir"]));
  }
  rev(name: string) {
    return this.text(["rev-parse", "--verify", "--quiet", name + "^{commit}"]);
  }
  hasHead() {
    return (
      this.run(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], {
        check: false,
      }).length > 0
    );
  }
  blobs(rev: string, paths: string[]) {
    const names = [...new Set(paths)];
    if (!names.length) return {} as Record<string, Buffer | null>;
    return parseBlobs(names, this.run(["cat-file", "--batch", "-z"], {
      input: names.map((p) => `${rev}:${p}\0`).join(""),
    }));
  }
  async blobsAsync(rev: string, paths: string[]) {
    const names = [...new Set(paths)];
    if (!names.length) return {} as Record<string, Buffer | null>;
    return parseBlobs(names, await this.runAsync(["cat-file", "--batch", "-z"], {
      input: names.map((p) => `${rev}:${p}\0`).join(""),
    }));
  }
  blobInfo(rev: string, paths: string[]) {
    const names = [...new Set(paths)];
    if (!names.length) return {} as Record<string, BlobInfo | null>;
    return parseBlobInfo(names, this.run(["cat-file", "--batch-check", "-z"], {
      input: names.map((p) => `${rev}:${p}\0`).join(""),
    }));
  }
  async blobInfoAsync(rev: string, paths: string[]) {
    const names = [...new Set(paths)];
    if (!names.length) return {} as Record<string, BlobInfo | null>;
    return parseBlobInfo(names, await this.runAsync(["cat-file", "--batch-check", "-z"], {
      input: names.map((p) => `${rev}:${p}\0`).join(""),
    }));
  }
  /** The first `maxBytes` of a blob, spent only on oversized files so the
   *  comparison can still tell a huge text file from a binary one. The child
   *  is stopped after one pipe chunk, never after the whole blob. */
  blobHead(oid: string, maxBytes: number): Buffer {
    const result = spawnSync(gitBinary(), [...GIT_FLAGS, "cat-file", "blob", oid], {
      cwd: this.root, windowsHide: true, maxBuffer: maxBytes,
    });
    const out = result.stdout;
    if (out && out.length) return out.subarray(0, maxBytes);
    if (result.status === 0) return Buffer.alloc(0);
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOBUFS") return Buffer.alloc(0);
    throw new GitError(result.stderr?.toString().trim() || result.error?.message || `git cat-file failed for ${oid}`);
  }
  async blobHeadAsync(oid: string, maxBytes: number): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      const child = spawn(gitBinary(), [...GIT_FLAGS, "cat-file", "blob", oid], {
        cwd: this.root, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, windowsHide: true,
      });
      const chunks: Buffer[] = [];
      let size = 0, stderr = "", settled = false;
      const finish = (error: Error | null, output?: Buffer) => {
        if (settled) return;
        settled = true; child.kill(); error ? reject(error) : resolve(output ?? Buffer.alloc(0));
      };
      child.stdout.on("data", (chunk: Buffer) => {
        const take = Math.min(chunk.length, maxBytes - size);
        if (take > 0) { chunks.push(chunk.subarray(0, take)); size += take; }
        if (size >= maxBytes) finish(null, Buffer.concat(chunks));
      });
      child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 4096) stderr += chunk.toString("utf8"); });
      child.on("error", (error) => finish(error));
      child.on("close", (code) => code === 0
        ? finish(null, Buffer.concat(chunks))
        : finish(new GitError(stderr.trim() || `git cat-file failed (${code})`)));
    });
  }
  /** `blobs` that skips blobs over `maxBytes` instead of loading them, and
   *  keeps each Git process's output below its buffer. Oversized entries
   *  still carry their first bytes, for telling text from binary. */
  blobsWithin(rev: string, paths: string[], maxBytes: number) {
    const names = [...new Set(paths)], info = this.blobInfo(rev, names),
      result: Record<string, { data: Buffer | null; oversized: boolean; head?: Buffer | null }> = {};
    let batch: string[] = [], bytes = 0;
    const flush = () => {
      if (!batch.length) return;
      const loaded = this.blobs(rev, batch);
      for (const name of batch) result[name] = { data: loaded[name] ?? null, oversized: false };
      batch = []; bytes = 0;
    };
    for (const name of names) {
      const entry = info[name];
      if (!entry) { flush(); result[name] = { data: null, oversized: false }; }
      else if (entry.size > maxBytes) { flush(); result[name] = { data: null, oversized: true, head: this.blobHead(entry.oid, BLOB_HEAD_BYTES) }; }
      else {
        if (batch.length && bytes + entry.size > BLOB_BATCH_BYTES) flush();
        batch.push(name); bytes += entry.size;
      }
    }
    flush();
    return result;
  }
  async blobsWithinAsync(rev: string, paths: string[], maxBytes: number) {
    const names = [...new Set(paths)], info = await this.blobInfoAsync(rev, names),
      result: Record<string, { data: Buffer | null; oversized: boolean; head?: Buffer | null }> = {};
    let batch: string[] = [], bytes = 0;
    const flush = async () => {
      if (!batch.length) return;
      const loaded = await this.blobsAsync(rev, batch);
      for (const name of batch) result[name] = { data: loaded[name] ?? null, oversized: false };
      batch = []; bytes = 0;
    };
    for (const name of names) {
      const entry = info[name];
      if (!entry) { result[name] = { data: null, oversized: false }; }
      else if (entry.size > maxBytes) { result[name] = { data: null, oversized: true, head: await this.blobHeadAsync(entry.oid, BLOB_HEAD_BYTES) }; }
      else {
        if (batch.length && bytes + entry.size > BLOB_BATCH_BYTES) await flush();
        batch.push(name); bytes += entry.size;
      }
    }
    await flush();
    return result;
  }
  blob(rev: string, file: string) {
    return this.blobs(rev, [file])[file];
  }
  // --- Git LFS -------------------------------------------------------------
  // Blobs keep their pointer form everywhere Git history, diffs and trees
  // are concerned; content is expanded only where real bytes are needed:
  // exports for compilation, files written to the manuscript, and uploads.
  private commonDirCache: string | undefined;
  private commonDir() {
    if (!this.commonDirCache)
      this.commonDirCache = realPath(path.resolve(this.root, this.text(["rev-parse", "--git-common-dir"])));
    return this.commonDirCache;
  }
  /** The git-lfs executable, on PATH or beside Git, or null. */
  lfsBinary() {
    const found = which("git-lfs") ?? which(process.platform === "win32" ? "git-lfs.exe" : "git-lfs");
    if (found) return found;
    const beside = path.join(path.dirname(gitBinary()), process.platform === "win32" ? "git-lfs.exe" : "git-lfs");
    try { fs.accessSync(beside, fs.constants.X_OK); return beside; } catch { return null; }
  }
  private requireLfs(file: string) {
    const binary = this.lfsBinary();
    if (!binary)
      throw new GitError(`${file} is stored with Git LFS, but git-lfs is not installed: ${LFS_INSTALL}, then retry.`);
    return binary;
  }
  private lfsStorage() {
    // Git LFS resolves relative storage against the shared Git directory, even
    // from a linked worktree. Never take a storage path from tracked .lfsconfig.
    const storage = this.run(["config", "-z", "--default", "lfs", "--get", "lfs.storage"]).toString().replace(/\0$/, "");
    return path.resolve(this.commonDir(), storage || "lfs");
  }
  private lfsObjectPath(oid: string, storage = this.lfsStorage()) {
    return path.join(storage, "objects", oid.slice(0, 2), oid.slice(2, 4), oid);
  }
  // Oid -> fingerprint of the object file last verified. A cached pass holds
  // only while the same file, with the same bytes, is still on disk.
  private verifiedLfs = new Map<string, { fingerprint: string }>();
  // Downloads in progress (by oid) and the time of the last attempt, so a
  // paper with many missing figures does not start one download per file.
  private lfsFetching = new Map<string, Promise<void>>();
  private lfsPointers = new Map<string, LfsPointer>();
  private failedLfs = new Set<string>();
  private lfsSkipUntil = new Map<string, number>();
  private lastLfsFetch = 0;
  private lfsObjectReady(pointer: LfsPointer, object: string) {
    try {
      const stat = fs.lstatSync(object);
      // A symlinked object could point outside the paper; git-lfs itself
      // only ever writes regular files here.
      return stat.isFile() && stat.size === pointer.size;
    } catch { return false; }
  }
  private lfsCooling() { return Date.now() - this.lastLfsFetch < 30_000; }
  private lfsFetchArgs(remote: string, refs: string[]) {
    // git-lfs only fetches objects, never smudges the working tree, and its
    // own flag parser rejects `-c`, so no config overrides are passed. No
    // refs means git-lfs's default refs.
    return ["fetch", ...(refs.length ? [remote, ...refs] : [])];
  }
  /** Contents of a pointer's Git blob, as the local history holds it. */
  private lfsBlobContent(pointer: LfsPointer) {
    const stored = Buffer.from(`version https://git-lfs.github.com/spec/v1\noid sha256:${pointer.oid}\nsize ${pointer.size}\n`);
    for (const oid of [pointer.oid, this.text(["hash-object", "--stdin"], { input: stored, check: false })]) {
      if (!oid) continue;
      let content: Buffer;
      try { content = this.run(["cat-file", "blob", oid], { check: false }); } catch { continue; }
      if (content.length && content.equals(stored)) return oid;
    }
    return "";
  }
  /** Whether the ref's history holds the pointer's blob. The blob name is
   *  in the listing only when the object exists, and an LFS pointer is
   *  stored unchanged, so the blob id is its oid. */
  private lfsRefHolds(tip: string, pointer: LfsPointer) {
    if (!tip) return false;
    const listed = this.run(["rev-list", "--objects", tip], { check: false }).toString().split("\n");
    return listed.some(line => line === pointer.oid || line.startsWith(pointer.oid + " "));
  }
  /** The repository-relative path where `tip` stores the pointer's blob. */
  private lfsBlobPath(tip: string, blobHash: string) {
    if (!tip || !blobHash) return "";
    const listed = this.run(["ls-tree", "-r", "-z", tip], { check: false }).toString().split("\0");
    for (const entry of listed) {
      const tab = entry.indexOf("\t");
      if (tab < 0) continue;
      const [mode, type, oid] = entry.slice(0, tab).split(" ");
      if (type === "blob" && mode !== "120000" && oid === blobHash) return entry.slice(tab + 1);
    }
    return "";
  }
  /** Arguments to fetch one object. git-lfs can only fetch whole refs, and
   *  of a ref only the files its patterns name: ask for the ref that holds
   *  the pointer (the checked-out branch first, then its upstream, other
   *  remote-tracking branches) and only the path of this figure, so a paper
   *  with one missing figure does not download every object of the remote.
   *  When no local ref holds the pointer (a commit pushed from another
   *  clone), git-lfs's default refs are used; `--all` is never used. A
   *  custom lfs.url keeps its own remote. */
  private lfsFetchPlan(pointer: LfsPointer): { args: string[]; fallback?: string[] } {
    const head = this.text(["symbolic-ref", "--quiet", "--short", "HEAD"], { check: false });
    const remote = (head ? this.text(["config", "--get", `branch.${head}.remote`], { check: false }) : "") || "origin";
    const custom = !!this.text(["config", "--get", "lfs.url"], { check: false });
    // The ref git-lfs fetches with no ref given.
    const defaultRef = head || "HEAD";
    const args = (ref?: string, include?: string) => {
      const filter = include ? ["-I", include] : [];
      if (custom) return ["fetch", ...filter, ...(ref ? [ref] : [])];
      return filter.length ? ["fetch", ...filter, remote, ...(ref ? [ref] : [])] : this.lfsFetchArgs(remote, ref ? [ref] : []);
    };
    const blobHash = this.lfsBlobContent(pointer);
    if (!blobHash) {
      // Without the pointer's blob in the local object store the holding
      // ref and path are unknown: fetch only the checked-out branch's
      // objects, never every ref of the remote.
      return { args: args(defaultRef) };
    }
    const upstream = this.text(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], { check: false });
    const tipOf = (ref: string) => this.text(["rev-parse", "--verify", "--quiet", ref], { check: false });
    const candidates = [
      ...(head ? [`refs/heads/${head}`] : []),
      ...(upstream ? [`refs/remotes/${upstream}`, upstream] : []),
      ...this.text(["for-each-ref", "--format=%(refname)", `refs/remotes/${remote}`, `refs/${STATE}`], { check: false }).split("\n").filter(Boolean),
    ];
    for (const ref of [...new Set(candidates)]) {
      const include = this.lfsBlobPath(tipOf(ref), blobHash);
      if (include) return { args: args(ref, include) };
    }
    // No local ref holds the pointer: fetch only the checked-out branch
    // (and its upstream), never every ref of the remote.
    if (!head || custom) return { args: args(defaultRef) };
    return { args: args(`refs/heads/${head}`), fallback: upstream ? args(upstream) : undefined };
  }
  private lfsSpawn(binary: string, args: string[]) {
    return new Promise<void>(resolve => {
      const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
      // Node on Windows cannot spawn a .cmd shim directly; run it through
      // the command interpreter (cross-spawn is used for the same reason
      // elsewhere in this file).
      const shell = process.platform === "win32" && /\.(cmd|bat)$/i.test(binary);
      const command = shell ? process.env.ComSpec || "cmd.exe" : binary;
      const argv = shell ? ["/d", "/s", "/c", binary, ...args] : args;
      let child: ReturnType<typeof spawn>;
      try {
        child = startTracked(() => spawn(command, argv, { cwd: this.root, detached: process.platform !== "win32", windowsHide: true, stdio: "ignore", env }));
      } catch { resolve(); return; }
      child.once("error", () => resolve());
      child.once("close", () => resolve());
    });
  }
  /** After a download attempt: a still-missing object is held back until
   *  the cooldown passes instead of being retried for every file. */
  private lfsFetched(pointer: LfsPointer, object: string) {
    const oid = pointer.oid;
    this.lfsSkipUntil.delete(oid);
    if (this.lfsObjectReady(pointer, object)) this.failedLfs.delete(oid);
    else this.failedLfs.add(oid);
  }
  private lfsHeldBack(oid: string) {
    if (this.failedLfs.has(oid) && this.lfsCooling()) return true;
    const until = this.lfsSkipUntil.get(oid);
    return until !== undefined && Date.now() < until;
  }
  /** One download at a time for this Repo, shared by every caller that
   *  needs the object: a second caller joins the download already running
   *  instead of being told the object is missing. A failed download is
   *  retried after the cooldown, not once per file. */
  private downloadLfs(oid: string, object: string): Promise<void> {
    const running = this.lfsFetching.get(oid);
    if (running) return running;
    const pointer = this.lfsPointers.get(oid), binary = this.lfsBinary();
    if (!pointer || !binary || this.lfsHeldBack(oid)) return Promise.resolve();
    this.lastLfsFetch = Date.now();
    this.failedLfs.delete(oid);
    const plan = this.lfsFetchPlan(pointer);
    const work = (async () => {
      await this.lfsSpawn(binary, plan.args);
      if (!this.lfsObjectReady(pointer, object) && plan.fallback) await this.lfsSpawn(binary, plan.fallback);
    })().then(() => this.lfsFetched(pointer, object)).finally(() => {
      if (this.lfsFetching.get(oid) === work) this.lfsFetching.delete(oid);
    });
    this.lfsFetching.set(oid, work);
    return work;
  }
  /**
   * The object's bytes must hash to its oid. The verification is cached
   * with a fingerprint of the object file (size, inode, timestamps and a
   * hash of the file, sampled head, middle and tail when it is large): the
   * cache is trusted only while the file is unchanged, so a same-size
   * corrupt or swapped object is hashed again and refused.
   */
  private verifyLfsObject(file: string, pointer: LfsPointer, object: string) {
    let stat: fs.Stats;
    try { stat = fs.lstatSync(object); } catch { throw this.lfsMissing(file); }
    if (!stat.isFile() || stat.size !== pointer.size) throw this.lfsCorrupt(file, pointer, object);
    const fingerprint = this.lfsFingerprint(object, stat);
    if (this.verifiedLfs.get(pointer.oid)?.fingerprint === fingerprint) return;
    if (!this.lfsHashContent(object, pointer.oid)) {
      this.verifiedLfs.delete(pointer.oid);
      throw this.lfsCorrupt(file, pointer, object);
    }
    this.verifiedLfs.set(pointer.oid, { fingerprint: this.lfsFingerprint(object, stat) });
  }
  private lfsFingerprint(object: string, stat: fs.Stats) {
    const size = stat.size, fd = fs.openSync(object, "r");
    try {
      const hash = createHash("sha256").update(`${size}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.birthtimeMs}`);
      if (size <= 8 << 20) {
        const chunk = Buffer.alloc(1 << 20);
        for (let at = 0; at < size;) {
          const read = fs.readSync(fd, chunk, 0, Math.min(chunk.length, size - at), at);
          if (read <= 0) break;
          hash.update(chunk.subarray(0, read)); at += read;
        }
      } else {
        const sample = Buffer.alloc(256 * 1024);
        for (const at of [0, Math.floor((size - sample.length) / 2), size - sample.length]) {
          const read = fs.readSync(fd, sample, 0, sample.length, at);
          hash.update(sample.subarray(0, read));
        }
      }
      return hash.digest("hex");
    } finally { fs.closeSync(fd); }
  }
  private lfsHashContent(object: string, oid: string) {
    const fd = fs.openSync(object, "r");
    try {
      const hash = createHash("sha256"), chunk = Buffer.alloc(1 << 20);
      for (let read; (read = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0;) hash.update(chunk.subarray(0, read));
      return hash.digest("hex") === oid;
    } finally { fs.closeSync(fd); }
  }
  /** The Git object id of a file's bytes, without writing it to the store. */
  private async fileHash(file: string) {
    const stat = await fs.promises.stat(file);
    const hash = createHash("sha1").update(`blob ${stat.size}\0`), chunk = Buffer.alloc(1 << 20);
    const handle = await fs.promises.open(file, "r");
    try {
      for (let read; (read = await handle.read(chunk, 0, chunk.length, null)).bytesRead > 0;)
        hash.update(chunk.subarray(0, read.bytesRead));
    } finally { await handle.close(); }
    return hash.digest("hex");
  }
  private lfsCorrupt(file: string, pointer: LfsPointer, object: string) {
    return new GitError(`The downloaded Git LFS content of ${file} is corrupt: ${object} does not match its sha256 ${pointer.oid}. Remove that one file (leave the other LFS objects alone) and run "git lfs pull" in the paper folder, then retry; if git-lfs is not installed, ${LFS_INSTALL} first.`);
  }
  private lfsMissing(file: string) {
    return new GitError(`The Git LFS content of ${file} is not downloaded yet. Run "git lfs pull" in the paper folder, then retry.`);
  }
  private lfsCouldNotDownload(file: string) {
    return new GitError(`Could not download the Git LFS content of ${file}. Check the network and remote, run "git lfs pull" in the paper folder, then retry.`);
  }
  /** The local LFS object for a pointer, fetched from the remote if needed.
   *  Never falls back to the pointer itself: compiling or writing that
   *  would silently corrupt the paper.
   *
   *  Concurrent callers share one download: a caller asking for an object
   *  that is already downloading waits for it instead of being told it is
   *  missing. Only one download runs at a time; a caller for another object
   *  waits for it to finish, then starts its own unless the cooldown or an
   *  earlier failure for that object holds it back. */
  async lfsObject(file: string, pointer: LfsPointer, storage = this.lfsStorage()) {
    const object = this.lfsObjectPath(pointer.oid, storage);
    if (this.lfsObjectReady(pointer, object)) { this.verifyLfsObject(file, pointer, object); return object; }
    this.requireLfs(file);
    this.lfsPointers.set(pointer.oid, pointer);
    let running = this.lfsFetching.get(pointer.oid);
    while (!running && this.lfsFetching.size) {
      await Promise.all([...this.lfsFetching.values()]);
      running = this.lfsFetching.get(pointer.oid);
    }
    if (running) await running;
    if (!this.lfsObjectReady(pointer, object)) {
      if (!this.lfsHeldBack(pointer.oid)) await this.downloadLfs(pointer.oid, object);
      if (!this.lfsObjectReady(pointer, object)) throw this.lfsCouldNotDownload(file);
    }
    this.verifyLfsObject(file, pointer, object);
    return object;
  }
  /** Synchronous callers cannot wait for an asynchronous download on this
   *  thread: they start one only when none is running (and none is held
   *  back for this object), and otherwise report what they see. */
  private lfsObjectSync(file: string, pointer: LfsPointer, fetch = true) {
    const object = this.lfsObjectPath(pointer.oid);
    if (this.lfsObjectReady(pointer, object)) { this.verifyLfsObject(file, pointer, object); return object; }
    if (!fetch) throw this.lfsMissing(file);
    this.requireLfs(file);
    this.lfsPointers.set(pointer.oid, pointer);
    if (!this.lfsFetching.size && !this.lfsHeldBack(pointer.oid)) {
      const plan = this.lfsFetchPlan(pointer), options = { cwd: this.root, check: false, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } };
      const skip = this.lastLfsFetch + 30_000;
      this.lastLfsFetch = Date.now();
      this.lfsSkipUntil.set(pointer.oid, skip);
      run(this.lfsBinary()!, plan.args, options);
      if (!this.lfsObjectReady(pointer, object) && plan.fallback) run(this.lfsBinary()!, plan.fallback, options);
      this.lfsFetched(pointer, object);
    }
    if (!this.lfsObjectReady(pointer, object)) throw this.lfsCouldNotDownload(file);
    this.verifyLfsObject(file, pointer, object);
    return object;
  }
  /** Real content for data that may be an LFS pointer. */
  /** With `fetch: false` (read-only callers such as Overleaf compare) a
   *  missing object is an error naming the remedy, never a download. */
  expandLfs(data: Buffer | null, file: string, fetch = true): Buffer | null {
    const pointer = parseLfsPointer(data);
    return pointer ? fs.readFileSync(this.lfsObjectSync(file, pointer, fetch)) : data;
  }
  /** `blobsAsync` with LFS pointers expanded to real content, for writing
   *  files to the manuscript or uploading them. History-facing code keeps
   *  the pointer form from `blobsAsync`. */
  async materializedBlobsAsync(rev: string, paths: string[]) {
    const result = await this.blobsAsync(rev, paths);
    let storage: string | undefined;
    await Promise.all(Object.entries(result).map(async ([file, data]) => {
      const pointer = parseLfsPointer(data);
      if (pointer) result[file] = await fs.promises.readFile(await this.lfsObject(file, pointer, storage ??= this.lfsStorage()));
    }));
    return result;
  }
  /** Whether the repository tracks anything through LFS, by attribute (in
   *  its index or working tree, subfolders included) or by a pointer its
   *  history holds. */
  lfsInUse() {
    const tracked = this.run(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { check: false }).toString().split("\0").filter(Boolean);
    const names = [...new Set(tracked)];
    // No pathname exists yet for a new LFS rule. Require working filters
    // conservatively until the same pattern is overridden. Let Git resolve
    // overlapping patterns for actual files below, never for invented names.
    const attributes = names.filter(file => path.posix.basename(file) === ".gitattributes");
    if (attributes.length) {
      for (const source of ["--cached", "--untracked"]) {
        const rules = this.run(["grep", source, "-z", "-E", "[[:space:]]([!-]?filter)(=|[[:space:]]|$)", "--", ...attributes], { check: false });
        const declared = new Set<string>();
        for (const record of rules.toString().split("\n")) {
          const [file, line] = record.split("\0");
          if (!line || line.trimStart().startsWith("#")) continue;
          const match = /^\s*("(?:[^"\\]|\\.)*"|\S+)\s+(.+)$/.exec(line);
          if (!match) continue;
          const key = file + "\0" + match[1];
          for (const attr of match[2].split(/\s+/)) {
            if (attr === "filter=lfs") declared.add(key);
            else if (/^(?:[!-]?filter|filter=.*)$/.test(attr)) declared.delete(key);
          }
        }
        if (declared.size) return true;
      }
    }
    if (names.length) {
      for (const flag of ["--cached", ""]) {
        const output = this.run(["check-attr", "-z", ...(flag ? [flag] : []), "filter", "--stdin"], { input: names.join("\0") + "\0", check: false }).toString().split("\0");
        for (let i = 2; i < output.length; i += 3) if (output[i] === "lfs") return true;
      }
    }
    // A removed rule leaves LFS pointers in history; adding files to such a
    // paper still needs the filters, or `git add` stores figure bodies.
    if (this.hasHead()) {
      const pointers = this.run(["grep", "-l", "-F", "-z", "-e", "version https://git-lfs.github.com/spec/v1", "HEAD"], { check: false });
      if (pointers.length) return true;
    }
    return false;
  }
  /** Refuse to snapshot an LFS paper without working filters: `git add`
   *  would otherwise store figure bodies in Git history, or checkouts
   *  would hold pointers where the compiler expects figures. */
  assertLfsReady() {
    if (!this.lfsInUse()) return;
    this.requireLfs("This paper");
    if (!this.text(["config", "--get", "filter.lfs.clean"], { check: false }))
      throw new GitError('This paper stores files with Git LFS, but its filters are not configured. Run "git lfs install" in the paper folder, then retry.');
  }
  /** Files of `contents` that Git's attributes assign to LFS: in the parent
   *  commit, in the index and in the working tree's rules (a rule added in
   *  a subfolder, or cancelled with `-filter` in the index or a parent).
   *  `--cached` reads the index without restatting the tree. A rule that
   *  only exists as an untracked file in the working tree is read through
   *  a scratch index, without staging anything in the checkout. */
  private lfsTracked(parent: string, files: string[]) {
    const tracked = new Set<string>();
    if (!files.length) return tracked;
    for (const source of [[`--source=${parent}`], ["--cached"], []]) {
      const output = this.run(["check-attr", "-z", ...source, "filter", "--", ...files], { check: false })
        .toString().split("\0");
      for (let i = 0; i + 2 < output.length; i += 3)
        if (output[i + 2] === "lfs") tracked.add(output[i]);
    }
    // A rule that only exists in a working-tree file (e.g. a new subfolder
    // .gitattributes) is read from a scratch index, without staging
    // anything in the checkout. Union with the sources above, except that a
    // file a newer rule cancels (`-filter` in a subfolder rule that the
    // parent's attributes would not override) stays untracked.
    const folders = [...new Set(files.map(file => path.posix.dirname(file)))];
    const rules = folders.map(folder => path.posix.join(folder, ".gitattributes"))
      .filter(rule => fs.existsSync(path.join(this.root, rule)));
    if (!rules.length) return tracked;
    temporary("papilot-attrs-", (folder) => {
      const env = { ...process.env, GIT_INDEX_FILE: path.join(folder, "index") };
      this.run(["read-tree", parent], { env, check: false });
      for (const rule of rules) {
        let content: string;
        try { content = this.hashObject(fs.readFileSync(path.join(this.root, rule))); } catch { continue; }
        this.run(["update-index", "--add", "--cacheinfo", `100644,${content},${rule}`], { env, check: false });
      }
      const output = this.run(["check-attr", "-z", "--cached", "filter", "--", ...files], { env, check: false })
        .toString().split("\0");
      for (let i = 0; i + 2 < output.length; i += 3) {
        if (output[i + 2] === "lfs") tracked.add(output[i]);
        else tracked.delete(output[i]);
      }
    });
    return tracked;
  }
  /** Contents as they belong in a tree: real bytes for LFS-tracked files
   *  become pointers (and their objects enter the LFS store), so a figure
   *  body never lands in Git history through Papilot. */
  private cleanForTree(parent: string, contents: Record<string, Buffer | null>) {
    const candidates = Object.entries(contents)
      .filter(([, data]) => data !== null && !parseLfsPointer(data)).map(([file]) => file);
    const tracked = this.lfsTracked(parent, candidates);
    if (!tracked.size) return contents;
    const binary = this.requireLfs([...tracked][0]);
    const storage = this.lfsStorage();
    const cleaned = { ...contents };
    for (const file of tracked) {
      const data = contents[file]!;
      // Let Git LFS own storage and atomic publication. Naming the old working
      // file makes clean use its size, which can truncate the new stdin bytes.
      const output = run(binary, ["clean"], { cwd: this.root, input: data }).stdout;
      const clean = parseLfsPointer(output);
      if (!clean || clean.size !== data.length || clean.oid !== createHash("sha256").update(data).digest("hex"))
        throw new GitError(`Could not store ${file} in Git LFS. Run "git lfs install" and check that git-lfs works in the paper folder, then retry.`);
      this.verifyLfsObject(file, clean, this.lfsObjectPath(clean.oid, storage));
      cleaned[file] = output;
    }
    return cleaned;
  }
  files(rev: string, folder = "") {
    return this.run([
      "ls-tree",
      "-r",
      "-z",
      "--name-only",
      rev,
      ...(folder ? ["--", folder] : []),
    ])
      .toString()
      .split("\0")
      .filter(Boolean);
  }
  entries(rev: string, folder = "") {
    return parseEntries(this.run(["ls-tree", "-r", "-l", "-z", rev, ...(folder ? ["--", folder] : [])]));
  }
  async entriesAsync(rev: string, folder = "") {
    return parseEntries(await this.runAsync(["ls-tree", "-r", "-l", "-z", rev, ...(folder ? ["--", folder] : [])]));
  }
  changedFiles(before: string, after: string) {
    return this.run([
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      before,
      after,
    ])
      .toString()
      .split("\0")
      .filter(Boolean);
  }
  async changedFilesAsync(before: string, after: string) {
    return (await this.runAsync(["diff", "--name-only", "--no-renames", "-z", before, after]))
      .toString().split("\0").filter(Boolean);
  }
  mode(rev: string, file: string) {
    return this.text(["ls-tree", rev, "--", file]).split(/\s+/)[0] || null;
  }
  treeId(rev: string, folder = "") {
    return this.text([
      "rev-parse",
      folder ? `${rev}:${folder}` : `${rev}^{tree}`,
    ]);
  }
  treeIdAsync(rev: string, folder = "") {
    return this.textAsync(["rev-parse", folder ? `${rev}:${folder}` : `${rev}^{tree}`]);
  }
  hashObject(data: Buffer) {
    return this.text(["hash-object", "-w", "--stdin"], { input: data });
  }
  hashObjectId(data: Buffer) {
    return this.text(["hash-object", "--stdin"], { input: data });
  }
  commitTree(tree: string, parent: string | null, message: string) {
    return this.text(
      [
        "commit-tree",
        "--no-gpg-sign",
        tree,
        ...(parent ? ["-p", parent] : []),
        "-m",
        message,
      ],
      { env: { ...process.env, ...IDENTITY } },
    );
  }
  updateRef(ref: string, value: string) {
    this.run(["update-ref", ref, value]);
  }
  revAsync(name: string) {
    return this.textAsync(["rev-parse", "--verify", "--quiet", name + "^{commit}"]);
  }
  async blobAsync(rev: string, file: string) {
    return (await this.blobsAsync(rev, [file]))[file];
  }
  async modeAsync(rev: string, file: string) {
    return (await this.textAsync(["ls-tree", rev, "--", file])).split(/\s+/)[0] || null;
  }
  hashObjectAsync(data: Buffer) {
    return this.textAsync(["hash-object", "-w", "--stdin"], { input: data });
  }
  async commitSignArgsAsync() {
    const env = { ...process.env };
    delete env.GIT_CONFIG;
    return (await this.textAsync(["config", "--type=bool", "--default=false", "--get", "commit.gpgsign"], { env })) === "true" ? ["--gpg-sign"] : [];
  }
  commitTreeAsync(tree: string, parent: string | null, message: string) {
    return this.textAsync(
      ["commit-tree", "--no-gpg-sign", tree, ...(parent ? ["-p", parent] : []), "-m", message],
      { env: { ...process.env, ...IDENTITY } },
    );
  }
  async commitWithAsync(parent: string, contents: Record<string, Buffer | null>, message: string) {
    return this.commitTreeAsync(await this.treeWithAsync(parent, contents), parent, message);
  }
  async updateRefAsync(ref: string, value: string) {
    await this.runAsync(["update-ref", ref, value]);
  }
  async deleteRefsAsync(prefix: string) {
    const refs = (await this.textAsync(["for-each-ref", "--format=%(refname)", prefix])).split("\n").filter(Boolean);
    if (refs.length) await this.runAsync(["update-ref", "--stdin"], { input: refs.map((r) => `delete ${r}\n`).join("") });
  }
  deleteRefs(prefix: string) {
    const refs = this.text(["for-each-ref", "--format=%(refname)", prefix])
      .split("\n")
      .filter(Boolean);
    if (refs.length)
      this.run(["update-ref", "--stdin"], {
        input: refs.map((r) => `delete ${r}\n`).join(""),
      });
  }
  // The index a snapshot of this checkout starts from: the previous
  // snapshot's, or else the checkout's own. Either records each file's size
  // and modification time, so Git rehashes only files changed since; a fresh
  // index from read-tree would make it rehash every tracked file.
  private indexFiles() {
    let found = indexes.get(this.root);
    if (!found) {
      const own = path.resolve(this.root, this.text(["rev-parse", "--git-path", "index"]));
      indexes.set(this.root, found = { saved: path.join(stateDir(this.gitDir()), "snapshot-index"), own });
    }
    return found;
  }
  private keepIndex(index: string) {
    const { saved } = this.indexFiles(), temporary = `${saved}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(saved), { recursive: true });
      if (copyIndex(index, temporary)) fs.renameSync(temporary, saved);
    } catch { /* The next snapshot rehashes more files. */ }
    finally { fs.rmSync(temporary, { force: true }); }
  }
  // The working tree as a commit on HEAD: tracked files as they are on disk,
  // untracked files within `include` and newly staged files, without
  // touching the checkout's index.
  snapshot(include: string[] = [], exclude: readonly string[] = []) {
    this.assertLfsReady();
    const head = this.rev("HEAD");
    const staged = this.run(["diff", "--cached", "--name-only", "--diff-filter=A", "-z"])
      .toString().split("\0").filter(Boolean);
    const { saved, own } = this.indexFiles();
    const tree = temporary("papilot-index-", (folder) => {
      const index = path.join(folder, "index"), env = { ...process.env, GIT_INDEX_FILE: index };
      // read-tree -m keeps the stat data of entries that match HEAD.
      const capture = () => {
        this.run(["read-tree", "-m", head], { env });
        this.run(["add", "-u"], { env });
        const chosen = this.chosen(this.run(["ls-files", "--others", "--exclude-standard", "-z"], { env }), staged, include, exclude);
        if (chosen.length)
          this.run(["add", "--pathspec-from-file=-", "--pathspec-file-nul"], { env, input: chosen.join("\0") + "\0" });
        return this.text(["write-tree"], { env });
      };
      let first: string;
      try {
        if (!copyIndex(saved, index) && !copyIndex(own, index)) throw new Error();
        first = capture();
      } catch {
        // An index with unresolved conflicts cannot be merged: start empty.
        fs.rmSync(index, { force: true });
        this.run(["read-tree", head], { env });
        first = capture();
      }
      if (first !== capture() || head !== this.rev("HEAD"))
        throw new GitError("Files changed while the snapshot was taken. Wait for saves to finish and retry.");
      this.keepIndex(index);
      return first;
    });
    return this.commitTree(tree, head, "Papilot snapshot");
  }
  /** `snapshot` for servers, which keep answering requests meanwhile. */
  async snapshotAsync(include: string[] = [], exclude: readonly string[] = []) {
    this.assertLfsReady();
    const head = await this.textAsync(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    const staged = (await this.runAsync(["diff", "--cached", "--name-only", "--diff-filter=A", "-z"]))
      .toString().split("\0").filter(Boolean);
    const { saved, own } = this.indexFiles();
    const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), "papilot-index-"));
    try {
      const index = path.join(folder, "index"), env = { ...process.env, GIT_INDEX_FILE: index };
      const capture = async () => {
        await this.runAsync(["read-tree", "-m", head], { env });
        await this.runAsync(["add", "-u"], { env });
        const chosen = this.chosen(await this.runAsync(["ls-files", "--others", "--exclude-standard", "-z"], { env }), staged, include, exclude);
        if (chosen.length)
          await this.runAsync(["add", "--pathspec-from-file=-", "--pathspec-file-nul"], { env, input: chosen.join("\0") + "\0" });
        return this.textAsync(["write-tree"], { env });
      };
      let first: string;
      try {
        if (!copyIndex(saved, index) && !copyIndex(own, index)) throw new Error();
        first = await capture();
      } catch {
        await fs.promises.rm(index, { force: true });
        await this.runAsync(["read-tree", head], { env });
        first = await capture();
      }
      if (first !== await capture() || head !== await this.textAsync(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]))
        throw new GitError("Files changed while the snapshot was taken. Wait for saves to finish and retry.");
      this.keepIndex(index);
      return await this.textAsync(["commit-tree", "--no-gpg-sign", first, "-p", head, "-m", "Papilot snapshot"], { env: { ...process.env, ...IDENTITY } });
    } finally {
      await fs.promises.rm(folder, { recursive: true, force: true });
    }
  }
  /** HEAD's tree plus the untracked, non-ignored files within `include` from
   *  the working tree, with tracked files at their committed versions. A
   *  comparison can compile it when its sources are not committed yet; the
   *  checkout's index is never changed and `keep` drops generated files. */
  async headWithUntrackedAsync(include: string[] = [], keep: (file: string) => boolean = () => true) {
    const head = await this.textAsync(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), "papilot-index-"));
    try {
      const index = path.join(folder, "index"), env = { ...process.env, GIT_INDEX_FILE: index };
      await this.runAsync(["read-tree", head], { env });
      const chosen = (await this.runAsync(["ls-files", "--others", "--exclude-standard", "-z"], { env }))
        .toString().split("\0").filter((p) => p && within(p, include) && keep(p)).sort();
      if (chosen.length) {
        this.assertLfsReady();
        await this.runAsync(["add", "--pathspec-from-file=-", "--pathspec-file-nul"], { env, input: chosen.join("\0") + "\0" });
      }
      return await this.textAsync(["write-tree"], { env });
    } finally {
      await fs.promises.rm(folder, { recursive: true, force: true });
    }
  }
  // The untracked files a snapshot adds: those within `include` that no
  // excluded suffix names, and files staged as new.
  private chosen(untracked: Buffer, staged: string[], include: string[], exclude: readonly string[]) {
    return [...new Set([
      ...untracked.toString().split("\0").filter((p) => p && within(p, include) && !exclude.some((suffix) => p.endsWith(suffix))),
      ...staged.filter((p) => fs.existsSync(path.join(this.root, p))),
    ])].sort();
  }
  commitWith(
    parent: string,
    contents: Record<string, Buffer | null>,
    message: string,
  ) {
    return this.commitTree(this.treeWith(parent, contents), parent, message);
  }
  // The tree of `base`, a commit or a tree, with these files replaced.
  treeWith(parent: string, contents: Record<string, Buffer | null>) {
    contents = this.cleanForTree(parent, contents);
    return temporary("papilot-index-", (folder) => {
      const env = {
        ...process.env,
        GIT_INDEX_FILE: path.join(folder, "index"),
      };
      this.run(["read-tree", parent], { env });
      for (const [file, data] of Object.entries(contents).sort()) {
        if (data === null)
          this.run(["update-index", "--force-remove", "--", file], { env });
        else
          this.run(
            [
              "update-index",
              "--add",
              "--cacheinfo",
              `${this.mode(parent, file) || "100644"},${this.hashObject(data)},${file}`,
            ],
            { env },
          );
      }
      return this.text(["write-tree"], { env });
    });
  }
  /** `treeWith` for servers: one index update for every file. */
  async treeWithAsync(parent: string, contents: Record<string, Buffer | null>) {
    contents = this.cleanForTree(parent, contents);
    const files = Object.keys(contents).sort();
    const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), "papilot-index-"));
    try {
      const env = { ...process.env, GIT_INDEX_FILE: path.join(folder, "index") };
      await this.runAsync(["read-tree", parent], { env });
      if (!files.length) return await this.textAsync(["write-tree"], { env });
      const modes = new Map<string, string>(), absent = "0".repeat((await this.textAsync(["rev-parse", `${parent}^{tree}`])).length);
      for (const entry of (await this.runAsync(["ls-tree", "-z", parent, "--", ...files])).toString().split("\0").filter(Boolean))
        modes.set(entry.slice(entry.indexOf("\t") + 1), entry.split(" ")[0]);
      const lines = await Promise.all(files.map(async (file) => {
        const data = contents[file];
        if (data === null) return `0 ${absent}\t${file}`;
        return `${modes.get(file) || "100644"} ${await this.textAsync(["hash-object", "-w", "--stdin"], { input: data })}\t${file}`;
      }));
      await this.runAsync(["update-index", "-z", "--index-info"], { env, input: lines.join("\0") + "\0" });
      return await this.textAsync(["write-tree"], { env });
    } finally {
      await fs.promises.rm(folder, { recursive: true, force: true });
    }
  }
  // Write a revision's files under destination. Given an earlier export of
  // another tree, files with the same Git object are cloned from it
  // (copy-on-write where the file system supports it), so only changed files
  // are read from Git.
  async export(rev: string, folder: string, destination: string, base?: { root: string; tree: string }) {
    const previous = new Map<string, string>();
    const [before, after] = await Promise.all([base ? this.entriesAsync(base.tree) : [], this.entriesAsync(rev, folder)]);
    for (const entry of before) previous.set(path.posix.relative(folder || ".", entry.file), entry.mode + " " + entry.oid);
    // LFS pointers are small blobs; read the candidates once so exports
    // write real content and reuse checks compare against its size.
    const candidates = after.filter(entry => entry.mode !== "120000" && entry.size <= 1024).map(entry => entry.file);
    const candidateBlobs = candidates.length ? await this.blobsAsync(rev, candidates) : {};
    const wanted = after.map(entry => {
      const relative = path.posix.relative(folder || ".", entry.file);
      cleanPath(relative);
      const pointer = parseLfsPointer(candidateBlobs[entry.file]);
      return { ...entry, relative, target: path.join(destination, relative), pointer, contentSize: pointer?.size ?? entry.size };
    });
    // An LFS file is reused from the earlier export only when that copy is
    // still exactly the object's bytes: same size and matching SHA-256.
    // A reused file never needs the object downloaded; anything else,
    // including a same-size rewrite of the earlier copy, is written from
    // the verified local object. Missing objects are fetched before the
    // destination is touched, so a paper that cannot be completed fails
    // with the earlier export intact.
    // Resolve once per batch, without pinning a changed config for the life of the Repo.
    let storage: string | undefined;
    const lfsObjects = new Map<string, string>();
    const reusableLfs = new Set<(typeof wanted)[number]>();
    for (const entry of wanted) {
      if (!entry.pointer) continue;
      const source = base && previous.get(entry.relative) === entry.mode + " " + entry.oid
        ? path.join(base.root, entry.relative) : undefined;
      if (source !== undefined) {
        try {
          const stat = fs.lstatSync(source);
          // A symlink in the earlier export could point anywhere.
          if (stat.isFile() && stat.size === entry.contentSize && this.lfsHashContent(source, entry.pointer.oid)) {
            reusableLfs.add(entry); continue;
          }
        } catch { /* Not reusable: write it from the object. */ }
      }
      lfsObjects.set(entry.file, await this.lfsObject(entry.file, entry.pointer, storage ??= this.lfsStorage()));
    }
    // On APFS, cp clones a whole folder far faster than creating each file
    // separately; files that are not in this tree are then removed again.
    let cloned = false;
    if (base && process.platform === "darwin" && !fs.existsSync(destination))
      try {
        await fs.promises.mkdir(path.dirname(destination), { recursive: true });
        cloned = (await capture("/bin/cp", ["-c", "-R", base.root, destination], { check: false })).status === 0;
      }
      catch { /* Copy file by file below. */ }
    if (cloned) {
      const keep = new Set(wanted.map(entry => entry.relative));
      const prune = async (directory: string, prefix: string): Promise<void> => {
        await Promise.all((await fs.promises.readdir(directory, { withFileTypes: true })).map(item => {
          const relative = prefix + item.name, file = path.join(directory, item.name);
          if (item.isDirectory()) return prune(file, relative + "/");
          return keep.has(relative) ? undefined : fs.promises.rm(file, { force: true });
        }));
      };
      await prune(destination, "");
    } else {
      await fs.promises.rm(destination, { recursive: true, force: true });
      await fs.promises.mkdir(destination, { recursive: true });
    }
    const folders = new Set<string>(), stale = new Set<(typeof wanted)[number]>();
    for (const entry of wanted) {
      const directory = path.dirname(entry.target);
      if (!folders.has(directory)) { folders.add(directory); await fs.promises.mkdir(directory, { recursive: true }); }
    }
    // Unchanged ordinary files come from the earlier export, a batch at a
    // time, once their bytes are known to be the same object; an LFS figure
    // was compared with its object's hash before reaching this point.
    const reuse = async (entry: (typeof wanted)[number]) => {
      const { relative, target } = entry;
      if (entry.mode !== "120000" && previous.get(relative) === entry.mode + " " + entry.oid) {
        const source = cloned ? target : path.join(base!.root, relative);
        try {
          // A compiler may have rewritten a file in the earlier export: a
          // same-size copy that no longer hashes to the object is not reused.
          const stat = await fs.promises.lstat(source);
          const same =
            stat.isFile() && stat.size === entry.contentSize &&
            (entry.pointer ? reusableLfs.has(entry) : await this.fileHash(source) === entry.oid);
          if (same) {
            if (!cloned) await fs.promises.copyFile(source, target, fs.constants.COPYFILE_FICLONE);
            if ((stat.mode & 0o777) !== (entry.mode === "100755" ? 0o755 : 0o644)) await fs.promises.chmod(target, entry.mode === "100755" ? 0o755 : 0o644);
            return;
          }
        } catch { /* Read this file from Git. */ }
      }
      // A cloned link or rewritten file is replaced, never written through.
      if (cloned) await fs.promises.rm(target, { force: true });
      stale.add(entry);
    };
    for (let at = 0; at < wanted.length; at += 64) await Promise.all(wanted.slice(at, at + 64).map(reuse));
    const entries = wanted.filter(entry => stale.has(entry));
    if (!entries.length) return;
    // Keep one Git process and stream each blob to disk. Collecting the entire
    // snapshot with blobs() both duplicates memory and hits spawnSync's buffer
    // limit for ordinary repositories containing PDFs and figures.
    const child = startTracked(() => spawn(gitBinary(), ["cat-file", "--batch"], {
      cwd: this.root, detached: process.platform !== "win32", windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    }));
    let stderr = "", timedOut = false;
    child.stderr.on("data", (data: Buffer) => { stderr = (stderr + data.toString()).slice(-65536); });
    child.stdin.on("error", () => { /* Report process failures through finished. */ });
    const finished = new Promise<Error | null>(resolve => {
      child.once("error", resolve);
      child.once("close", code => resolve(code === 0 && !timedOut ? null : new GitError(
        timedOut ? "Git snapshot export timed out." : stderr.trim() || `Git snapshot export failed (${code}).`,
      )));
    });
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, 300000);
    const output = child.stdout[Symbol.asyncIterator]();
    let chunk: Buffer = Buffer.alloc(0), offset = 0;
    const available = async () => {
      if (offset < chunk.length) return;
      const next = await output.next();
      if (next.done) throw await finished || new GitError("Git snapshot export ended before a file was complete.");
      chunk = next.value; offset = 0;
    };
    const header = async () => {
      const parts: Buffer[] = [];
      while (true) {
        await available();
        const end = chunk.indexOf(10, offset);
        parts.push(chunk.subarray(offset, end < 0 ? chunk.length : end));
        offset = end < 0 ? chunk.length : end + 1;
        if (end >= 0) return Buffer.concat(parts).toString();
      }
    };
    const links: [string, string][] = [];
    try {
      for (const { file, mode, oid, target, pointer } of entries) {
        child.stdin.write(oid + "\n");
        const [object, type, size] = (await header()).split(" ");
        let remaining = Number(size);
        if (object !== oid || type !== "blob" || !Number.isSafeInteger(remaining) || remaining < 0)
          throw new GitError(`Git snapshot export could not read: ${file}`);
        // An LFS pointer's bytes are consumed and discarded; the object
        // fetched above is copied in their place below.
        const linkParts: Buffer[] = [], handle = mode === "120000" || pointer ? null : await fs.promises.open(target, "w", mode === "100755" ? 0o755 : 0o644);
        try {
          while (remaining) {
            await available();
            const length = Math.min(remaining, chunk.length - offset), data = chunk.subarray(offset, offset + length);
            if (pointer) { /* Discarded; the LFS object is copied below. */ }
            else if (handle === null) linkParts.push(Buffer.from(data));
            else await handle.write(data);
            remaining -= length; offset += length;
          }
        } finally { await handle?.close(); }
        await available();
        if (chunk[offset++] !== 10) throw new GitError(`Git snapshot export returned an invalid file boundary: ${file}`);
        if (pointer) {
          await fs.promises.copyFile(lfsObjects.get(file) ?? await this.lfsObject(file, pointer, storage ??= this.lfsStorage()), target, fs.constants.COPYFILE_FICLONE);
          await fs.promises.chmod(target, mode === "100755" ? 0o755 : 0o644);
        } else if (mode === "120000") {
          const link = Buffer.concat(linkParts).toString(), resolved = path.resolve(path.dirname(target), link);
          if (path.isAbsolute(link) || !resolved.startsWith(path.resolve(destination) + path.sep))
            throw new GitError(`A link in the snapshot points outside the document: ${file}`);
          links.push([target, link]);
        }
      }
      child.stdin.end();
      if (!(await output.next()).done) throw new GitError("Git snapshot export returned unexpected output.");
      const failure = await finished;
      if (failure) throw failure;
      for (const [target, link] of links) {
        try { await fs.promises.symlink(link, target); }
        catch (error) {
          // Windows needs Developer Mode or elevation for file links. Git
          // checks such links out as plain files holding the target, so a
          // snapshot stays complete without them.
          if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM")
            await fs.promises.writeFile(target, link, "utf8");
          else throw error;
        }
      }
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null) child.kill("SIGKILL");
      await finished;
    }
  }
}
// Counts LF and CRLF line breaks so merges can reconcile Windows CRLF working
// trees with LF Git blobs (e.g. under `core.autocrlf=true`) without rewriting
// unrelated binary bytes or changing line endings when all inputs agree.
function eolInfo(data: Buffer) {
  let lf = 0, crlf = 0;
  for (let i = 0; i < data.length; i++) {
    if (data[i] === 0x0a) {
      lf++;
      if (i > 0 && data[i - 1] === 0x0d) crlf++;
    }
  }
  return { lf, crlf, style: lf === 0 ? null : crlf * 2 >= lf ? ("\r\n" as const) : ("\n" as const) };
}
function stripCrlf(data: Buffer): Buffer {
  if (!data.includes("\r\n")) return data;
  const out = Buffer.allocUnsafe(data.length);
  let len = 0;
  for (let i = 0; i < data.length; i++) {
    if (data[i] === 0x0d && i + 1 < data.length && data[i + 1] === 0x0a) continue;
    out[len++] = data[i];
  }
  return out.subarray(0, len);
}
// Called only on LF-normalized buffers from `stripCrlf`, so inserting CR before
// every LF also preserves a bare CR immediately before CRLF (`\r\r\n`).
function toCrlf(data: Buffer): Buffer {
  let extra = 0;
  for (let i = 0; i < data.length; i++) if (data[i] === 0x0a) extra++;
  if (extra === 0) return data;
  const out = Buffer.allocUnsafe(data.length + extra);
  let len = 0;
  for (let i = 0; i < data.length; i++) {
    if (data[i] === 0x0a) out[len++] = 0x0d;
    out[len++] = data[i];
  }
  return out;
}
function sameWithoutCrlf(a: Buffer, b: Buffer) {
  return !a.includes(0) && !b.includes(0) && same(stripCrlf(a), stripCrlf(b));
}
async function runMergeFile(
  ours: Buffer,
  base: Buffer,
  theirs: Buffer,
  favor: boolean | "ours" | "theirs",
): Promise<[Buffer, boolean]> {
  const favorFlag = favor === "theirs" ? ["--theirs"] : favor ? ["--ours"] : [];
  const folder = await fs.promises.mkdtemp(path.join(os.tmpdir(), "papilot-merge-"));
  try {
    const files = ["ours", "base", "theirs"].map((name) => path.join(folder, name));
    await Promise.all([ours, base, theirs].map((data, i) => fs.promises.writeFile(files[i], data)));
    const result = await capture(gitBinary(), ["merge-file", "-p", ...favorFlag, ...files], { check: false });
    if (result.status > 0 && !favor) {
      const merged = mergeText(ours, base, theirs);
      if (merged !== null) return [merged, false];
    }
    return [result.stdout, result.status !== 0];
  } finally {
    await fs.promises.rm(folder, { recursive: true, force: true });
  }
}
/** A three-way merge of file contents; [merged, conflicted]. */
export async function merge3Async(
  ours: Buffer | null,
  base: Buffer | null,
  theirs: Buffer | null,
  favor: boolean | "ours" | "theirs" = false,
): Promise<[Buffer | null, boolean]> {
  if (same(ours, base) || same(ours, theirs)) return [theirs, false];
  if (same(theirs, base)) return [ours, false];
  if (ours === null || base === null || theirs === null) {
    // Reconcile one-sided deletions and identical-content additions across CRLF/LF.
    if (theirs === null && ours !== null && base !== null && sameWithoutCrlf(ours, base)) return [null, false];
    if (ours === null && base !== null && theirs !== null && sameWithoutCrlf(theirs, base)) return [null, false];
    if (base === null && ours !== null && theirs !== null && sameWithoutCrlf(ours, theirs)) return [ours, false];
    return [null, true];
  }
  if ([ours, base, theirs].some((b) => b.includes(0))) return [null, true];
  const [oursEol, baseEol, theirsEol] = [ours, base, theirs].map(eolInfo);
  const anyCrlf = oursEol.crlf > 0 || baseEol.crlf > 0 || theirsEol.crlf > 0;
  const anyPureLf = (oursEol.lf > 0 && oursEol.crlf === 0)
    || (baseEol.lf > 0 && baseEol.crlf === 0)
    || (theirsEol.lf > 0 && theirsEol.crlf === 0);
  const anyDominantCrlf = oursEol.style === "\r\n" || baseEol.style === "\r\n" || theirsEol.style === "\r\n";
  const restore = (data: Buffer) => {
    const target = oursEol.style ?? baseEol.style ?? theirsEol.style;
    return target === "\r\n" ? toCrlf(data) : data;
  };
  if (anyCrlf) {
    const mergeOurs = stripCrlf(ours), mergeBase = stripCrlf(base), mergeTheirs = stripCrlf(theirs);
    if (same(mergeOurs, mergeTheirs) || same(mergeTheirs, mergeBase)) return [ours, false];
    if (same(mergeOurs, mergeBase)) return [restore(mergeTheirs), false];
    if (anyPureLf && anyDominantCrlf) {
      const [merged, conflict] = await runMergeFile(mergeOurs, mergeBase, mergeTheirs, favor);
      return [restore(merged), conflict];
    }
  }
  const [merged, conflict] = await runMergeFile(ours, base, theirs, favor);
  if (conflict && anyCrlf && !favor) {
    const [normalized, normalizedConflict] = await runMergeFile(stripCrlf(ours), stripCrlf(base), stripCrlf(theirs), favor);
    if (!normalizedConflict) return [restore(normalized), false];
  }
  return [merged, conflict];
}
