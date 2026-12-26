import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { Builder } from "../../src/core/build.ts";
import type { BuildInfo } from "../../src/types.ts";
import { loadProject } from "../../src/core/config.ts";
import * as processTools from "../../src/core/process.ts";
import { Fixture } from "./helpers.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const findFiles = (root: string, name: string): string[] => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(entryPath);
      else if (entry.isFile() && path.basename(entryPath) === name) files.push(entryPath);
    }
  };
  walk(root);
  return files;
};
const findFile = (root: string, name: string): string => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(entryPath);
      else if (entry.isFile()) files.push(entryPath);
    }
  };
  walk(root);
  const found = files.find(file => path.basename(file) === name);
  if (!found) throw new Error("File not found: " + name + " under " + root);
  return found;
};

it("caches a fast build apart from the standard build and drafts its source copy", async () => {
  const f = new Fixture();
  try {
    const builder = new Builder(loadProject(f.root), f.repo);
    vi.spyOn(processTools, "commandVersion").mockResolvedValue("fixture pdfTeX");
    const run = vi.spyOn(processTools, "runAsync").mockImplementation(async (_command, _args, options) => {
      fs.writeFileSync(path.join(options!.cwd!, "build", "main.pdf"), "%PDF-");
      return Buffer.alloc(0);
    });
    const standard = await builder.build("HEAD");
    const fast = await builder.build("HEAD", ["full"], null, { mode: "fast" });
    expect(fast.key).not.toBe(standard.key);
    expect(fs.readFileSync(findFile(fast.root, "main.tex"), "utf8")).toContain("\\PassOptionsToPackage{draft}{graphicx}");
    expect(fs.readFileSync(findFile(standard.root, "main.tex"), "utf8")).not.toContain("\\PassOptionsToPackage");
    // The user's source is never modified.
    expect(f.read("paper/main.tex")).not.toContain("\\PassOptionsToPackage");
    expect(run.mock.calls.filter(([command]) => command === "latexmk")).toHaveLength(2);
  } finally {
    await f.close();
  }
});

it("adaptive builds the fast preview first and then compiles the full-quality build", async () => {
  const f = new Fixture();
  try {
    const builder = new Builder(loadProject(f.root), f.repo);
    vi.spyOn(processTools, "commandVersion").mockResolvedValue("fixture pdfTeX");
    vi.spyOn(processTools, "runAsync").mockImplementation(async (_command, _args, options) => {
      fs.writeFileSync(path.join(options!.cwd!, "build", "main.pdf"), "%PDF-");
      return Buffer.alloc(0);
    });
    let final: Promise<BuildInfo> | undefined;
    const preview = await builder.build("HEAD", ["full"], null, {
      mode: "adaptive",
      afterPreview: (_preview, promise) => { final = promise; },
    });
    expect(preview.mode).toBe("fast");
    expect(final).toBeDefined();
    const full = await final!;
    expect(full.mode).toBeUndefined();
    expect(full.key).not.toBe(preview.key);
    expect(fs.readFileSync(findFile(preview.root, "main.tex"), "utf8")).toContain("\\PassOptionsToPackage{draft}{graphicx}");
    expect(fs.readFileSync(findFile(full.root, "main.tex"), "utf8")).not.toContain("\\PassOptionsToPackage");
    // The full build's cache folder is where its result.json sits; its PDF is
    // compiled a few levels below it.
    const results = findFiles(f.root, "result.json").map(file => JSON.parse(fs.readFileSync(file, "utf8")) as { pdf: string; mode?: string });
    const result = results.find(item => path.resolve(item.pdf) === path.resolve(full.pdf));
    expect(result).toBeDefined();
    expect(result!.mode).toBeUndefined();
    expect(results.find(item => path.resolve(item.pdf) === path.resolve(preview.pdf))!.mode).toBe("fast");
    expect(f.read("paper/main.tex")).not.toContain("\\PassOptionsToPackage");
  } finally {
    await f.close();
  }
});

it.each(["fast", "standard", "adaptive"] as const)("isolates PhiTeX draft and final output starting with %s", async first => {
  const f = new Fixture();
  try {
    const builder = new Builder({ ...loadProject(f.root), compiler: "phitex" }, f.repo);
    vi.spyOn(processTools, "commandVersion").mockResolvedValue("fixture PhiTeX");
    const folders = new Set<string>();
    vi.spyOn(processTools, "runAsync").mockImplementation(async (command, _args, options) => {
      expect(command).toBe("phitex");
      const cwd = options!.cwd!;
      folders.add(cwd);
      const draft = fs.readFileSync(path.join(cwd, "main.tex"), "utf8").includes("\\PassOptionsToPackage");
      fs.writeFileSync(path.join(cwd, "build", "main.pdf"), draft ? "%PDF-draft" : "%PDF-final");
      fs.writeFileSync(path.join(cwd, "build", "main.log"), "ok");
      return Buffer.alloc(0);
    });
    const build = (mode: "fast" | "standard") => builder.build("HEAD", ["full"], null, { mode });
    let final: Promise<BuildInfo> | undefined;
    const a = await builder.build("HEAD", ["full"], null, {
      mode: first, afterPreview: (_, promise) => { final = promise; },
    });
    if (first === "adaptive") expect(final).toBeDefined();
    const b = await (final ?? build(first === "standard" ? "fast" : "standard"));
    const [draft, full] = first === "standard" ? [b, a] : [a, b];
    expect(folders.size).toBe(2);
    expect(draft.mode).toBe("fast");
    expect(full.mode).toBeUndefined();
    expect(fs.readFileSync(draft.pdf, "utf8")).toBe("%PDF-draft");
    expect(fs.readFileSync(full.pdf, "utf8")).toBe("%PDF-final");
    expect((await build("fast")).mode).toBe("fast");
    expect((await build("standard")).key).toBe(full.key);
  } finally {
    await f.close();
  }
});
