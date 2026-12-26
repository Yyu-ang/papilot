import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { Publisher } from "../../src/core/publish.ts";
import { Builder } from "../../src/core/build.ts";
import { closeTaskOptionPreviews, previewNoteOption } from "../../src/core/option-preview.ts";
import { closeTaskMixedPreviews, previewMixedBlock } from "../../src/core/mixed-preview.ts";
import { Cancelled, runAsync } from "../../src/core/process.ts";
import type { App } from "../../src/server.ts";
import type { BuildInfo, RenderRequest, Unit } from "../../src/types.ts";

vi.mock("../../src/core/process.ts", async (original) => ({
  ...await original<typeof import("../../src/core/process.ts")>(),
  runAsync: vi.fn(),
}));
vi.mock("../../src/core/pool.ts", () => ({
  Lease: class {
    ready = Promise.resolve();
    update() {}
    attach() {}
    async release() {}
  },
}));
const folders: string[] = [];
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
};
type Shared = { signal: AbortSignal; priority: () => "foreground" | "normal" | "background" };
type RenderCache = {
  renderCached(request: RenderRequest, variant: ((units: Unit[], shared: Shared) => Promise<BuildInfo>) | undefined,
    priority: Shared["priority"], signal?: AbortSignal): Promise<string>;
};
function fixture() {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "papilot-render-cache-"));
  folders.push(state);
  const publisher = new Publisher({ state, store: { execute() {} } } as unknown as App) as unknown as RenderCache;
  const request = { main: "main.tex", source_dir: "", figures: [], old: { key: "old" }, new: { key: "new" }, units: [], indirect: false } as unknown as RenderRequest;
  return { publisher, request };
}
afterEach(() => {
  vi.clearAllMocks();
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
});
it("a publication replaces a cancelled speculative render while its worker is still stopping", async () => {
  const { publisher, request } = fixture(), entered = deferred(), cleanup = deferred(), stop = new AbortController();
  vi.mocked(runAsync).mockImplementationOnce(async (_command, _args, options) => {
    entered.resolve();
    await new Promise<void>((resolve) => options!.signal!.addEventListener("abort", () => resolve(), { once: true }));
    await cleanup.promise;
    throw new Cancelled();
  }).mockImplementation(async (_command, args) => {
    fs.writeFileSync(path.join(path.dirname(args.at(-1)!), "round.json"), "{}");
    return Buffer.alloc(0);
  });
  const speculation = publisher.renderCached(request, undefined, () => "background", stop.signal);
  await entered.promise;
  stop.abort();
  await expect(speculation).rejects.toBeInstanceOf(Cancelled);
  const publication = publisher.renderCached(request, undefined, () => "foreground");
  cleanup.resolve();
  await expect(publication).resolves.toEqual(expect.any(String));
  expect(runAsync).toHaveBeenCalledTimes(2);
});
it("shared indirect variants keep running when the speculative caller leaves", async () => {
  const { publisher, request } = fixture(), entered = deferred(), proceed = deferred(), stop = new AbortController();
  request.indirect = true;
  request.units = [{ id: "c1" }, { id: "c2" }] as Unit[];
  vi.mocked(runAsync).mockImplementation(async (_command, args) => {
    const file = args.at(-1)!, folder = path.dirname(file), input = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!("causes" in input) && !("effects" in input)) {
      entered.resolve();
      await proceed.promise;
      fs.writeFileSync(path.join(folder, "attribute.json"), JSON.stringify({ changes: [{ within: [], effect: {} }], silent: ["c1"], cards: [] }));
    } else if ("effects" in input) fs.writeFileSync(path.join(folder, "shown.json"), "[true]");
    else fs.writeFileSync(path.join(folder, "round.json"), "{}");
    return Buffer.alloc(0);
  });
  const variant = vi.fn(async (_units: Unit[], shared: Shared) => {
    if ((shared?.signal ?? stop.signal).aborted) throw new Cancelled();
    expect(shared.priority()).toBe("foreground");
    return request.new;
  });
  const speculation = publisher.renderCached(request, variant, () => "background", stop.signal);
  await entered.promise;
  const publication = publisher.renderCached(request, variant, () => "foreground");
  stop.abort();
  await expect(speculation).rejects.toBeInstanceOf(Cancelled);
  proceed.resolve();
  await expect(publication).resolves.toEqual(expect.any(String));
  expect(variant).toHaveBeenCalled();
  expect(variant.mock.calls[0][1].signal.aborted).toBe(false);
});

it("pruneRenders removes unheld, closed-task, orphaned pending, and trash entries while preserving active renders, leases, and open-task speculations", async () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "papilot-render-lifecycle-"));
  folders.push(state);
  const publisher = new Publisher({ state, store: { execute() {} } } as unknown as App);
  const root = path.join(state, "cache/renders");
  const makeEntry = (name: string) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "round.json"), "{}");
    return dir;
  };
  const stale = makeEntry("aaa-stale");
  const leased = makeEntry("bbb-leased");
  const openSpec = makeEntry("ccc-open-spec");
  const closedSpec = makeEntry("ddd-closed-spec");
  const activePending = makeEntry("activeKey.pending-1111");
  const orphanPending = makeEntry("orphanKey.pending-2222");
  const leftoverTrash = makeEntry(".trash-3333");

  const internals = publisher as unknown as {
    acquireRenderLease(k: string): () => void;
    renders: Map<string, unknown>;
    speculativeKeys: Map<string, { key: string; seq: number }>;
  };
  internals.renders.set("activeKey", {});
  internals.speculativeKeys.set("open-task", { key: "ccc-open-spec", seq: 1 });
  internals.speculativeKeys.set("closed-task", { key: "ddd-closed-spec", seq: 2 });
  const release = internals.acquireRenderLease("bbb-leased");
  try {
    await publisher.pruneRenders(new Set(["open-task"]));
  } finally {
    release();
    internals.renders.delete("activeKey");
  }

  expect(fs.existsSync(stale)).toBe(false);
  expect(fs.existsSync(leased)).toBe(true);
  expect(fs.existsSync(openSpec)).toBe(true);
  expect(fs.existsSync(closedSpec)).toBe(false);
  expect(fs.existsSync(activePending)).toBe(true);
  expect(fs.existsSync(orphanPending)).toBe(false);
  expect(fs.existsSync(leftoverTrash)).toBe(false);

  // Closing the open task's speculative staging removes it immediately and blocks new prefetches until released.
  const releaseSpec = await publisher.closeTaskSpeculations("open-task");
  try {
    expect(fs.existsSync(openSpec)).toBe(false);
    // Prefetch admission is blocked while the close guard is held.
    const spyFollow = vi.spyOn(publisher as unknown as { follow: () => Promise<void> }, "follow");
    const tasksGet = vi.fn();
    (publisher as unknown as { app: { tasks: { get: typeof tasksGet } } }).app.tasks = { get: tasksGet };
    publisher.prefetch("open-task");
    expect(spyFollow).not.toHaveBeenCalled();
  } finally {
    releaseSpec();
  }
});

it("closeTaskSpeculations and join wait for a cancelled render to settle and clean up its folder", async () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "papilot-render-settle-"));
  folders.push(state);
  const publisher = new Publisher({ state, store: { execute() {} } } as unknown as App);
  const request = { main: "main.tex", source_dir: "", figures: [], old: { key: "old" }, new: { key: "new" }, units: [], indirect: false } as unknown as RenderRequest;
  const entered = deferred(), finishWorker = deferred(), stop = new AbortController();

  vi.mocked(runAsync).mockImplementationOnce(async (_command, args) => {
    entered.resolve();
    await finishWorker.promise;
    fs.writeFileSync(path.join(path.dirname(args.at(-1)!), "round.json"), "{}");
    return Buffer.alloc(0);
  });

  const renderCached = (publisher as unknown as {
    renderCached(
      req: RenderRequest,
      variant: undefined,
      priority: () => "background",
      signal?: AbortSignal,
      owner?: string,
    ): Promise<string>;
  }).renderCached.bind(publisher);

  const spec = renderCached(request, undefined, () => "background", stop.signal, "closing-task");
  await entered.promise;
  stop.abort();
  await expect(spec).rejects.toBeInstanceOf(Cancelled);

  let closeResolved = false;
  let joinResolved = false;
  const closing = publisher.closeTaskSpeculations("closing-task").then((release) => {
    closeResolved = true;
    return release;
  });
  const joining = publisher.join().then(() => {
    joinResolved = true;
  });
  await Promise.resolve();
  expect(closeResolved).toBe(false);
  expect(joinResolved).toBe(false);

  finishWorker.resolve();
  const release = await closing;
  release();
  await joining;
  expect(closeResolved).toBe(true);
  expect(joinResolved).toBe(true);
  const rendersRoot = path.join(state, "cache/renders");
  const remaining = fs.existsSync(rendersRoot) ? fs.readdirSync(rendersRoot) : [];
  expect(remaining).toEqual([]);
});

it("a transient mkdir failure does not poison the render key for subsequent attempts", async () => {
  const { publisher, request } = fixture();
  const realMkdir = fs.promises.mkdir.bind(fs.promises);
  let failOnce = true;
  const mkdirSpy = vi.spyOn(fs.promises, "mkdir").mockImplementation(async (dir, options) => {
    if (failOnce && String(dir).includes(".pending-")) {
      failOnce = false;
      const err = new Error("ENOSPC: no space left on device") as NodeJS.ErrnoException;
      err.code = "ENOSPC";
      throw err;
    }
    return realMkdir(dir, options);
  });
  vi.mocked(runAsync).mockImplementation(async (_command, args) => {
    fs.writeFileSync(path.join(path.dirname(args.at(-1)!), "round.json"), "{}");
    return Buffer.alloc(0);
  });
  try {
    await expect(publisher.renderCached(request, undefined, () => "foreground")).rejects.toThrow(/ENOSPC/);
    await expect(publisher.renderCached(request, undefined, () => "foreground")).resolves.toEqual(expect.any(String));
    expect(mkdirSpy).toHaveBeenCalledTimes(2);
    expect(runAsync).toHaveBeenCalledTimes(1);
  } finally {
    mkdirSpy.mockRestore();
  }
});

it("Builder.buildSeed forwards AbortSignal and cancels an uncached seed build cleanly", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "papilot-seed-cancel-"));
  folders.push(dir);
  const entered = deferred(), stop = new AbortController();
  const builder = new Builder(
    { state: dir, main: "main.tex", source_dir: "", figures: [], format: "latex", compiler: "latexmk" } as never,
    { treeIdAsync: async () => "tree-1" } as never,
  );
  vi.spyOn(builder, "resolve").mockResolvedValue({ tree: "tree-1", context: "ctx", cacheKey: "seed-key" } as never);
  vi.spyOn(builder as unknown as { recent: () => unknown[] }, "recent").mockReturnValue([]);
  vi.spyOn(builder as unknown as { preferred: () => undefined }, "preferred").mockReturnValue(undefined);
  const buildSpy = vi.spyOn(builder, "build").mockImplementation(async (_rev, _targets, _seed, options) => {
    entered.resolve();
    await new Promise<void>((_resolve, reject) => {
      if (options?.signal?.aborted) reject(new Cancelled());
      else options?.signal?.addEventListener("abort", () => reject(new Cancelled()), { once: true });
    });
    return {} as BuildInfo;
  });

  const pendingSeed = builder.buildSeed("base-rev", { signal: stop.signal });
  await entered.promise;
  stop.abort();
  await expect(pendingSeed).rejects.toBeInstanceOf(Cancelled);
  expect(buildSpy).toHaveBeenCalledWith("base-rev", ["full"], null, { signal: stop.signal });

  // An already-aborted signal rejects before starting a build.
  await expect(builder.buildSeed("base-rev", { signal: stop.signal })).rejects.toBeInstanceOf(Cancelled);
  expect(buildSpy).toHaveBeenCalledTimes(1);
});

it("task-close preview guards block even cached option and mixed preview lookups while held and release afterward", async () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "papilot-preview-close-"));
  folders.push(state);
  const project = { main: "main.tex", source_dir: "", figures: [] };
  const date = "2026-01-01";
  const round = {
    number: 1,
    created: 1700000000,
    before: "aaa",
    after: "bbb",
    units: [
      { id: "u1", file: "main.tex", kind: "text", truncated: false, whole_file: false, text_ops: [{ kind: "replace" }] },
      { id: "u2", file: "main.tex", kind: "text", truncated: false, whole_file: false, text_ops: [{ kind: "replace" }] },
    ],
    summary: { targets: ["full"], date, builds: [] },
  };
  const roundDir = path.join(state, "rounds", "t1", "001");
  fs.mkdirSync(roundDir, { recursive: true });
  const refStrip = { src: "s0001.svg", clean: "s0001.svg", page: 1, label: "1", top: 10, height: 40, width: 100 };
  fs.writeFileSync(
    path.join(roundDir, "round.json"),
    JSON.stringify({
      units: {},
      sections: [{ title: "Intro", blocks: [{ kind: "change", units: ["u1", "u2"], identical: false, before: [refStrip], after: [refStrip] }] }],
      loose: [],
    }),
  );

  const optionEdits = [{ unit: "u1", text: "revised" }];
  const optionKey = createHash("sha256")
    .update(JSON.stringify([6, "aaa", "bbb", optionEdits, [], project, ["full"], date]))
    .digest("hex");
  const optionDir = path.join(state, "cache/option-previews", "t1", "1", optionKey);
  fs.mkdirSync(optionDir, { recursive: true });
  const cachedOption = { round: 1, files: "/opt/", sections: [], loose: [], units: [] };
  fs.writeFileSync(path.join(optionDir, "preview.json"), JSON.stringify(cachedOption));

  const mixedKey = createHash("sha256")
    .update(JSON.stringify([4, "aaa", "bbb", ["u1", "u2"], ["u1"], [], "before", [{ page: 1, top: 10, height: 40, width: 100 }], project, ["full"], date]))
    .digest("hex");
  const mixedDir = path.join(state, "cache/mixed-previews", "t1", "1", mixedKey);
  fs.mkdirSync(mixedDir, { recursive: true });
  const cachedMixed = { files: "/mix/", strips: [refStrip] };
  fs.writeFileSync(path.join(mixedDir, "preview.json"), JSON.stringify(cachedMixed));

  const app = {
    state,
    tasks: { get: () => ({ name: "t1", base: "aaa", accepted: "aaa", closed: null }) },
    review: {
      latestRound: () => round,
      round: () => round,
      decisions: () => ({ u1: "pending", u2: "pending" }),
      variantEdits: () => ({}),
    },
    delivery: { assertReady: () => {} },
    publisher: { busy: () => false },
    reconciliation: { get: () => null },
    projectOf: () => project,
  } as unknown as App;

  const releaseOption = await closeTaskOptionPreviews(state, "t1");
  const releaseMixed = await closeTaskMixedPreviews(state, "t1");
  try {
    await expect(
      previewNoteOption(app, "t1", { id: "opt1", round: 1, edits: optionEdits }),
    ).rejects.toBeInstanceOf(Cancelled);
    await expect(
      previewMixedBlock(app, "t1", 1, { units: ["u1", "u2"], accepted: ["u1"] }),
    ).resolves.toEqual({ files: "", strips: [], unavailable: true });
  } finally {
    releaseOption();
    releaseMixed();
  }

  await expect(previewNoteOption(app, "t1", { id: "opt1", round: 1, edits: optionEdits })).resolves.toEqual(cachedOption);
  await expect(previewMixedBlock(app, "t1", 1, { units: ["u1", "u2"], accepted: ["u1"] })).resolves.toEqual(cachedMixed);
});

it.each(["older first", "newer first", "failure", "cancel"])("forced builds keep only the latest pointer: %s", async order => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "papilot-force-"));
  folders.push(state);
  const builder = new Builder({ state } as never, {} as never);
  const cacheKey = "a".repeat(32);
  vi.spyOn(builder, "resolve").mockResolvedValue({ tree: "tree", date: {}, cacheKey } as never);
  const entered = [deferred(), deferred()], finish = [deferred(), deferred()];
  let index = 0;
  const internals = builder as unknown as {
    compile(rev: string, tree: string, key: string): Promise<BuildInfo>;
    preferred(key: string): string | null;
  };
  vi.spyOn(internals, "compile").mockImplementation(async (_rev, _tree, key) => {
    const i = index++;
    entered[i].resolve();
    await finish[i].promise;
    if (i === 1 && order === "failure") throw new Error("failed");
    return { key } as BuildInfo;
  });
  const stop = new AbortController();
  const force = (signal?: AbortSignal) => builder.build("HEAD", ["full"], null, { force: true, signal, pastErrors: true });
  const older = force();
  await entered[0].promise;
  const newer = force(stop.signal);
  await entered[1].promise;
  if (order === "older first") {
    finish[0].resolve();
    await older;
    expect(internals.preferred(cacheKey)).toBeNull();
  }
  if (order === "cancel") stop.abort();
  finish[1].resolve();
  const key = order === "failure" || order === "cancel"
    ? await expect(newer).rejects.toThrow().then(() => null)
    : (await newer).key;
  finish[0].resolve();
  await older;
  expect(internals.preferred(cacheKey)).toBe(key);
});
