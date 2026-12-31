import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { Builder, buildDate, type PassPreview } from "../../src/core/build.ts";
import { loadProject, writeSettings } from "../../src/core/config.ts";
import { Repo } from "../../src/core/git.ts";
import * as processTools from "../../src/core/process.ts";
import { Fixture } from "./helpers.ts";

const tex = Boolean(processTools.which("latexmk") && processTools.which("pdflatex"));
const version = tex ? /Version (\d+)\.(\d+)/.exec(processTools.run("latexmk", ["-version"]).stdout.toString()) : null;
const hooks = version && (Number(version[1]) > 4 || Number(version[1]) === 4 && Number(version[2]) >= 84);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.skipIf(process.platform !== "win32")("uses bundled Perl for Windows latexmk with MSYS Perl and rebuilds cached seeds", async () => {
  const f = new Fixture();
  try {
    f.write("msys/perl.exe", "", f.base);
    f.write("msys/msys-2.0.dll", "", f.base);
    f.write("native/perl.exe", "", f.base);
    const native = path.join(f.base, "native"), msys = path.join(f.base, "msys"), original = process.env.PATH;
    vi.stubEnv("PATH", [native, msys, original].join(path.delimiter));
    vi.stubEnv("TEXLIVE_WINDOWS_TRY_EXTERNAL_PERL", "1");
    vi.stubEnv("TEXLIVE_WINDOWS_TRY_EXTERNAL_PERL_latexmk", undefined);
    vi.spyOn(processTools, "commandVersion").mockResolvedValue("fixture pdfTeX");
    const run = vi.spyOn(processTools, "runAsync").mockImplementation(async (_command, _args, options) => {
      fs.writeFileSync(path.join(options!.cwd!, "build", "main.pdf"), "%PDF-");
      fs.writeFileSync(path.join(options!.cwd!, "build", "main.aux"), "");
      return Buffer.alloc(0);
    });

    const builder = new Builder(loadProject(f.root), f.repo);
    const previous = await builder.build("HEAD");
    expect((await builder.buildSeed("HEAD")).key).toBe(previous.key);
    vi.stubEnv("PATH", [msys, native, original].join(path.delimiter));
    const refreshed = await builder.buildSeed("HEAD");
    expect(refreshed.key).not.toBe(previous.key);
    expect((await builder.buildSeed("HEAD")).key).toBe(refreshed.key);

    const calls = run.mock.calls.filter(([command]) => command === "latexmk");
    expect(calls.map(([, , options]) => options?.env?.TEXLIVE_WINDOWS_TRY_EXTERNAL_PERL_latexmk)).toEqual([undefined, "0"]);
    expect(calls.map(([, , options]) => options?.env?.TEXLIVE_WINDOWS_TRY_EXTERNAL_PERL)).toEqual(["1", "1"]);
    expect(process.env.TEXLIVE_WINDOWS_TRY_EXTERNAL_PERL_latexmk).toBeUndefined();
  } finally {
    await f.close();
  }
});

it("sends the outline trace and chapter preamble through a build-local latexmkrc", async () => {
  const f = new Fixture();
  try {
    const preload = "macros/author's-$notes.tex";
    f.write("paper/" + preload, "% Shared definitions\n");
    f.write("paper/.latexmkrc", "# Project configuration\n");
    f.repo.run(["add", "."]);
    f.repo.run(["commit", "-qm", "Configure the build"]);
    writeSettings(f.root, { source_dir: "", preload: { omitted: preload } });
    const builder = new Builder(loadProject(f.root), f.repo);
    vi.spyOn(processTools, "commandVersion").mockResolvedValue("fixture pdfTeX");
    const run = vi.spyOn(processTools, "runAsync").mockImplementation(async (_command, _args, options) => {
      fs.writeFileSync(path.join(options!.cwd!, "build", "main.pdf"), "%PDF-");
      return Buffer.alloc(0);
    });

    const seed = await builder.build("HEAD");
    // Exercise the former heredoc delimiter as data without requiring a file
    // with a newline in its name or a TeX installation.
    const target = "sections/章\nPAPILOT_PRETEX\ncontinued";
    const build = await builder.build("HEAD", [target], seed);
    const calls = run.mock.calls.filter(([command]) => command === "latexmk");
    expect(calls).toHaveLength(2);
    for (const [, args] of calls) {
      expect(args.slice(0, 3)).toEqual(["-norc", "-r", ".latexmkrc"]);
      const pretexOption = args.indexOf("-usepretex");
      expect(pretexOption).toBeGreaterThan(3);
      expect(args.slice(pretexOption - 2, pretexOption)).toEqual([
        "-r", "../../papilot-pretex.latexmkrc",
      ]);
      expect(args.some(arg => arg.startsWith("-usepretex="))).toBe(false);
    }
    for (const [result, expected] of [
      [seed, "\\input{../../papilot-trace.tex}"],
      [build, "\\input{../../papilot-trace.tex}" + "\\includeonly{" + target + "}\\AtBeginDocument{\\input{" + preload + "}}"],
    ] as const) {
      const rc = fs.readFileSync(path.join(path.dirname(result.root), "papilot-pretex.latexmkrc"), "utf8");
      const hex = /^\$pre_tex_code = pack\('H\*', '([0-9a-f]+)'\);\n$/.exec(rc)?.[1];
      expect(hex).toBeDefined();
      expect(Buffer.from(hex!, "hex").toString("utf8")).toBe(expected);
    }
  } finally {
    await f.close();
  }
});

it("reuses the same day's undated build for a dated comparison", async () => {
  const f = new Fixture();
  try {
    const builder = new Builder(loadProject(f.root), f.repo);
    vi.spyOn(processTools, "commandVersion").mockResolvedValue("fixture pdfTeX");
    let compiles = 0;
    vi.spyOn(processTools, "runAsync").mockImplementation(async (command, _args, options) => {
      if (command === "latexmk") compiles++;
      fs.writeFileSync(path.join(options!.cwd!, "build", "main.pdf"), "%PDF-");
      return Buffer.alloc(0);
    });
    const plain = await builder.build("HEAD");
    const today = await builder.build("HEAD", ["full"], null, { date: buildDate() });
    expect(today.key).toBe(plain.key);
    expect(compiles).toBe(1);
    // A cached build from another date is not reused for the pinned comparison.
    const other = await builder.build("HEAD", ["full"], null, { date: { SOURCE_DATE_EPOCH: "1700000000", FORCE_SOURCE_DATE: "1" } });
    expect(other.key).not.toBe(plain.key);
    expect(compiles).toBe(2);
  } finally {
    await f.close();
  }
});

it("joins the same tree's undated build in flight for a dated comparison", async () => {
  const f = new Fixture();
  try {
    const builder = new Builder(loadProject(f.root), f.repo);
    vi.spyOn(processTools, "commandVersion").mockResolvedValue("fixture pdfTeX");
    let compiles = 0, release!: () => void, started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const compileStarted = new Promise<void>((resolve) => { started = resolve; });
    vi.spyOn(processTools, "runAsync").mockImplementation(async (command, _args, options) => {
      if (command === "latexmk") {
        compiles++;
        if (compiles === 1) {
          started();
          await gate;
        }
      }
      fs.writeFileSync(path.join(options!.cwd!, "build", "main.pdf"), "%PDF-");
      return Buffer.alloc(0);
    });
    const first = builder.build("HEAD");
    await compileStarted;
    const second = builder.build("HEAD", ["full"], null, { date: buildDate() });
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.key).toBe(b.key);
    expect(compiles).toBe(1);
  } finally {
    await f.close();
  }
});

it("cancels pass preview conversions when latexmk starts its final PDF conversion", async () => {
  const f = new Fixture();
  try {
    const builder = new Builder(loadProject(f.root), f.repo);
    vi.spyOn(processTools, "commandVersion").mockResolvedValue("fixture pdfTeX");
    let previewStarted!: () => void;
    const started = new Promise<void>(resolve => { previewStarted = resolve; });
    let captureSignal: AbortSignal | undefined;
    let captureArgs: string[] | undefined;
    vi.spyOn(processTools, "runAsync").mockImplementation(async (command, _args, options) => {
      expect(command).toBe("latexmk");
      const cwd = options!.cwd!;
      fs.mkdirSync(path.join(cwd, "build"), { recursive: true });
      fs.writeFileSync(path.join(cwd, "build", "main.pdf"), "%PDF-");
      fs.writeFileSync(path.join(cwd, "build", "main.aux"), "");
      fs.writeFileSync(path.join(cwd, "build", "main.log"), "");
      const passDir = options?.env?.PAPILOT_PASS_DIR;
      expect(passDir).toBeTruthy();
      fs.mkdirSync(path.join(passDir!, "1"), { recursive: true });
      fs.writeFileSync(path.join(passDir!, "1", "main.xdv"), "xdv");
      options!.output?.(Buffer.from("Run number 1 of rule 'pdflatex'\n[1]\nPapilot: pass 1 output saved\nRun number 2 of rule 'pdflatex'\n"));
      await started;
      options!.output?.(Buffer.from("Run number 1 of rule 'xdvipdfmx'\n"));
      return Buffer.alloc(0);
    });
    const originalCapture = processTools.capture;
    vi.spyOn(processTools, "capture").mockImplementation((command, _args, options = {}) => {
      if (command !== "xdvipdfmx") return originalCapture(command, _args, options);
      captureSignal = options.signal;
      captureArgs = _args;
      previewStarted();
      return new Promise<never>((_, reject) => {
        const abort = () => reject(new processTools.Cancelled());
        if (options.signal?.aborted) abort();
        else options.signal?.addEventListener("abort", abort, { once: true });
      });
    });
    const previews: PassPreview[] = [];
    const build = await builder.build("HEAD", ["full"], null, { priority: "foreground", pass: preview => previews.push(preview) });
    expect(previews).toEqual([]);
    expect(captureSignal?.aborted).toBe(true);
    expect(captureArgs?.at(-1)).toMatch(/[\\/]1[\\/]main\.xdv$/);
    expect(fs.readFileSync(build.pdf).subarray(0, 5).toString()).toBe("%PDF-");
  } finally {
    await f.close();
  }
});

it("keeps pass previews when xelatex runs xdvipdfmx between TeX passes", async () => {
  const f = new Fixture();
  try {
    const builder = new Builder(loadProject(f.root), f.repo);
    vi.spyOn(processTools, "commandVersion").mockResolvedValue("fixture XeTeX");
    let previewSeen!: () => void;
    const previewed = new Promise<void>(resolve => { previewSeen = resolve; });
    const originalCapture = processTools.capture;
    vi.spyOn(processTools, "runAsync").mockImplementation(async (command, _args, options) => {
      expect(command).toBe("latexmk");
      const cwd = options!.cwd!;
      fs.mkdirSync(path.join(cwd, "build"), { recursive: true });
      fs.writeFileSync(path.join(cwd, "build", "main.pdf"), "%PDF-");
      fs.writeFileSync(path.join(cwd, "build", "main.aux"), "");
      fs.writeFileSync(path.join(cwd, "build", "main.log"), "");
      const passDir = options?.env?.PAPILOT_PASS_DIR;
      expect(passDir).toBeTruthy();
      fs.mkdirSync(path.join(passDir!, "1"), { recursive: true });
      fs.writeFileSync(path.join(passDir!, "1", "main.xdv"), "xdv");
      options!.output?.(Buffer.from("Run number 1 of rule 'xelatex'\n[1]\nPapilot: pass 1 output saved\nRun number 1 of rule 'xdvipdfmx'\nRun number 2 of rule 'xelatex'\n"));
      await previewed;
      options!.output?.(Buffer.from("Run number 1 of rule 'xdvipdfmx'\n"));
      return Buffer.alloc(0);
    });
    vi.spyOn(processTools, "capture").mockImplementation(async (command, args, options = {}) => {
      if (command !== "xdvipdfmx") return originalCapture(command, args, options);
      const out = args[args.indexOf("-o") + 1];
      fs.writeFileSync(out, "%PDF-");
      return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), status: 0 };
    });
    const previews: PassPreview[] = [];
    const build = await builder.build("HEAD", ["full"], null, {
      priority: "foreground",
      pass: preview => { previews.push(preview); previewSeen(); },
    });
    expect(previews.map(preview => preview.pass)).toContain(1);
    expect(fs.readFileSync(previews[0].pdf).subarray(0, 5).toString()).toBe("%PDF-");
    expect(fs.readFileSync(build.pdf).subarray(0, 5).toString()).toBe("%PDF-");
  } finally {
    await f.close();
  }
});

it.skipIf(!hooks).each(["foreground", "background"] as const)(
  "keeps %s pass previews and project hooks without sending Perl code through the command line",
  async priority => {
    const f = new Fixture();
    try {
      const root = path.join(f.base, "论文 & spaces");
      fs.renameSync(f.root, root);
      f.root = root;
      f.repo = new Repo(root);
      f.write("paper/main.tex", String.raw`\documentclass{article}
\begin{document}
See section \ref{intro}.
\section{Introduction}\label{intro}
A paper that needs another pass to settle its reference.
\end{document}
`);
      f.write("paper/user config.latexmkrc", `print "Project rc loaded\\n";
add_hook('after_xlatex', sub { print "Project hook ran\\n"; return 0; });
`);
      // The generated config must not overwrite a paper's similarly named file.
      f.write("paper/papilot-pass.latexmkrc", "paper-owned file\n");
      f.write(".git/papilot/settings.json", JSON.stringify({ main: "paper/main.tex", engine: "pdflatex", latexmkrc: "paper/user config.latexmkrc" }));
      f.repo.run(["add", "."]);
      f.repo.run(["commit", "-qm", "Pass preview fixture"]);
      const run = vi.spyOn(processTools, "runAsync");
      const previews: PassPreview[] = [];
      const result = await new Builder(loadProject(root), f.repo).build("HEAD", ["full"], null, {
        priority,
        ...(priority === "foreground" ? { pass: (preview: PassPreview) => previews.push(preview) } : {}),
      });
      expect(fs.readFileSync(result.pdf).subarray(0, 5).toString()).toBe("%PDF-");
      const trace = fs.readFileSync(path.join(path.dirname(result.pdf), "main.papilot"), "utf8");
      expect(trace).toMatch(/^H\|.*Introduction\r?$/m);
      expect(trace).toMatch(/^L\|.*\|intro\r?$/m);
      const transcript = fs.readFileSync(path.join(path.dirname(result.root), "latexmk.log"), "utf8");
      expect(transcript).toContain("Project rc loaded");
      expect(transcript).toContain("Project hook ran");
      expect(transcript).toContain("Papilot: pass 1 output saved");
      expect(transcript).toContain("Papilot: pass 2 output saved");
      if (priority === "foreground") {
        expect(previews.map(preview => preview.pass)).toContain(1);
        for (const preview of previews) {
          expect(fs.readFileSync(preview.pdf).subarray(0, 5).toString()).toBe("%PDF-");
          expect(fs.existsSync(preview.pdf.replace(/\.pdf$/, ".synctex.gz"))).toBe(true);
        }
      }
      // MiKTeX reconstructs the command line without escaping embedded quotes.
      // Keep this launch boundary covered even when CI uses TeX Live.
      const calls = run.mock.calls.filter(([command]) => command === "latexmk");
      expect(calls).toHaveLength(1);
      expect(calls[0][1]).not.toContain("-e");
      expect(f.read("paper/papilot-pass.latexmkrc")).toBe("paper-owned file\n");
      expect(fs.readFileSync(path.join(result.cwd, "papilot-pass.latexmkrc"), "utf8")).toBe("paper-owned file\n");
      expect(f.repo.run(["status", "--porcelain"]).toString()).toBe("");
    } finally {
      await f.close();
    }
  },
);
