import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Builder, BuildError, OUTLINE_TRACE } from "../../src/core/build.ts";
import { loadProject, readCompiler, writeCompiler, writeSettings } from "../../src/core/config.ts";
import { Cancelled } from "../../src/core/process.ts";
import { Fixture } from "./helpers.ts";

// The mock is a POSIX shell script whose paths are written for the real
// filesystem (for example in SyncTeX input names), so keep on POSIX.
const posix = process.platform !== "win32";
// A stand-in for PhiTeX's command line: it records where each build ran, and
// writes the outputs a build writes, SyncTeX naming its folder absolutely.
// Like PhiTeX, it leaves a PDF whose bytes did not change as it is, cannot
// create the folder of an included file's .aux, and reads the contents file
// an earlier build left.
const PHITEX = (runs: string) => `#!/bin/sh
case "$1" in
  --version) echo "phitex \${PHITEX_VERSION:-9.9.9}"; exit 0 ;;
  clean) echo "clean $PWD" >> "${runs}"; rm -rf build; exit 0 ;;
esac
echo "build $PWD" >> "${runs}"
echo "$*" >> "${runs}.args"
mkdir -p build
if grep -q SLOW main.tex && [ ! -e "${runs}.slow" ]; then touch "${runs}.slow"; echo "$PWD" > "${runs}.started"; sleep 30; fi
printf 'SyncTeX Version:1\\nInput:1:%s/./main.tex\\n' "$PWD" | gzip > build/main.synctex.gz
if grep -q FATAL main.tex; then echo '!  ==> Fatal error occurred, no output PDF file produced!' > build/main.log; exit 1; fi
if grep -q NOPDF main.tex; then echo "error: can't write build/main.pdf" >&2; exit 1; fi
{ echo '%PDF-1.5'; echo "%engine=\${PHITEX_ENGINE:-}" ; cat main.tex sections/*.tex; } > build/next.pdf
if cmp -s build/next.pdf build/main.pdf; then rm build/next.pdf; else mv build/next.pdf build/main.pdf; fi
if grep -q 'include{chapters/one}' main.tex; then printf '%s\\n' '\\relax' > build/chapters/one.aux || exit 1; fi
if grep -q CORRUPT build/main.toc 2>/dev/null; then printf 'build/main.toc:1: Undefined control sequence.\\n' > build/main.log; exit 1; fi
printf '%s\\n' '\\contentsline' > build/main.toc
if grep -q BROKEN main.tex; then printf '! Undefined control sequence.\\nl.3 BROKEN\\n\\n' > build/main.log; exit 1; fi
echo 'Output written on build/main.pdf (1 page).' > build/main.log
`;

let f: Fixture, runs: string, previous: { PATH?: string; PAPILOT_DATA?: string };
beforeEach(() => {
  f = new Fixture();
  const bin = path.join(f.base, "bin");
  runs = path.join(f.base, "runs");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "phitex"), PHITEX(runs), { mode: 0o755 });
  // latexmk must not run while PhiTeX is chosen.
  fs.writeFileSync(path.join(bin, "latexmk"), "#!/bin/sh\nexit 99\n", { mode: 0o755 });
  previous = { PATH: process.env.PATH, PAPILOT_DATA: process.env.PAPILOT_DATA };
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  process.env.PAPILOT_DATA = path.join(f.base, "data");
  writeCompiler("phitex");
});
afterEach(async () => {
  for (const [name, value] of Object.entries(previous))
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  await f.close();
});
const builds = () => fs.readFileSync(runs, "utf8").trim().split("\n");
const workFolderOf = (folder: string) => path.dirname(folder);
const markerOf = (folder: string) => path.join(workFolderOf(folder), "phitex-success.json");
const dateA = { SOURCE_DATE_EPOCH: "1700000000", FORCE_SOURCE_DATE: "1" };
const dateB = { SOURCE_DATE_EPOCH: "1700086400", FORCE_SOURCE_DATE: "1" };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const commit = (file: string, text: string) => {
  f.write(file, text);
  f.repo.run(["add", "-A"]);
  f.repo.run(["commit", "-qm", "edit"]);
};

it("uses latexmk unless PhiTeX is chosen, and for LuaLaTeX", () => {
  expect(loadProject(f.root).compiler).toBe("phitex");
  writeSettings(f.root, { engine: "lualatex" });
  expect(loadProject(f.root).compiler).toBe("latexmk");
  writeSettings(f.root, {});
  writeCompiler("latexmk");
  expect(loadProject(f.root).compiler).toBe("latexmk");
  fs.writeFileSync(path.join(process.env.PAPILOT_DATA!, "compiler.json"), '{"compiler":"tectonic"}');
  expect(readCompiler()).toBe("latexmk");
  expect(() => writeCompiler("tectonic" as never)).toThrow("The compiler must be one of latexmk, phitex.");
  delete process.env.PAPILOT_DATA;
  expect(readCompiler()).toBe("latexmk");
});

it.skipIf(!posix)("builds every version in one persistent folder, synced file by file", async () => {
  const builder = new Builder(loadProject(f.root), f.repo), first = await builder.build("HEAD");
  expect(first.targets).toEqual(["full"]);
  expect(fs.readFileSync(first.pdf, "utf8")).toContain("We conclude.");
  const [, folder] = builds()[0].split(" "), method = path.join(folder, "sections/method.tex");
  const untouched = fs.statSync(path.join(folder, "main.tex")).ino;
  expect(fs.readFileSync(`${runs}.args`, "utf8")).toBe("build --engine pdflatex --synctex -o build main.tex\n");
  // The working copy of the main file inputs the outline trace first, on its
  // first line, so every line keeps its number.
  const traced = fs.readFileSync(path.join(folder, "main.tex"), "utf8"), original = f.read("paper/main.tex");
  expect(traced).toBe(String.raw`\input{../papilot-trace.tex}\ifcsname papilot@w\endcsname\edef\CurrentFile{\detokenize{main.tex}}\def\CurrentFilePath{}\csname papilot@w\endcsname{F|0||\CurrentFile}\fi` + original);
  expect(fs.readFileSync(path.join(folder, "../papilot-trace.tex"), "utf8")).toBe(OUTLINE_TRACE + "\n");

  // An edit, a new file and a removed one reach the working folder; the
  // unchanged main file stays the same file.
  f.write("paper/sections/extra.tex", "Extra.\n");
  fs.rmSync(path.join(f.root, "paper/sections/method.tex"));
  commit("paper/main.tex", f.read("paper/main.tex"));
  const second = await builder.build("HEAD");
  expect(builds()).toEqual([`build ${folder}`, `build ${folder}`]);
  expect(fs.existsSync(method)).toBe(false);
  expect(fs.readFileSync(path.join(folder, "sections/extra.tex"), "utf8")).toBe("Extra.\n");
  expect(fs.statSync(path.join(folder, "main.tex")).ino).toBe(untouched);

  // Each build keeps its own output, with SyncTeX naming its own sources.
  expect(second.key).not.toBe(first.key);
  expect(path.dirname(second.pdf)).toBe(path.join(second.cwd, "build"));
  expect(fs.readFileSync(first.pdf, "utf8")).toContain("\\section{Method}");
  expect(fs.readFileSync(second.pdf, "utf8")).toContain("Extra.");
  const synctex = gunzipSync(fs.readFileSync(path.join(second.cwd, "build/main.synctex.gz"))).toString();
  expect(synctex).toContain(`Input:1:${second.cwd}/./main.tex`);
});

it.skipIf(!posix)("accepts a build whose PDF did not change, and creates the folders of included files", async () => {
  const builder = new Builder(loadProject(f.root), f.repo), first = await builder.build("HEAD");
  // A file the document does not read: PhiTeX leaves the identical PDF.
  commit("paper/notes.txt", "Notes.\n");
  const second = await builder.build("HEAD");
  expect(fs.readFileSync(second.pdf, "utf8")).toBe(fs.readFileSync(first.pdf, "utf8"));
  expect(second.errors).toBeUndefined();

  commit("paper/chapters/one.tex", "One.\n");
  commit("paper/main.tex", f.read("paper/main.tex").replace("We conclude.", "We conclude.\n\\include{chapters/one}"));
  const included = await builder.build("HEAD");
  expect(included.errors).toBeUndefined();
  expect(fs.readFileSync(path.join(included.cwd, "build/chapters/one.aux"), "utf8")).toBe("\\relax\n");
});

it.skipIf(!posix)("refreshes a symlinked main file when its target changes", async () => {
  const main = path.join(f.root, "paper/main.tex"), target = "paper/document.tex";
  fs.renameSync(main, path.join(f.root, target));
  fs.symlinkSync("document.tex", main);
  commit(target, f.read(target));
  const builder = new Builder(loadProject(f.root), f.repo), first = await builder.build("HEAD");
  expect(fs.readFileSync(first.pdf, "utf8")).toContain("We conclude.");

  commit(target, f.read(target).replace("We conclude.", "The linked document changed."));
  const second = await builder.build("HEAD");
  expect(second.key).not.toBe(first.key);
  expect(fs.readFileSync(second.pdf, "utf8")).toContain("The linked document changed.");
  expect(fs.readFileSync(first.pdf, "utf8")).toContain("We conclude.");
  const [, folder] = builds()[0].split(" "), tracedMain = path.join(folder, "main.tex");
  const modified = fs.statSync(tracedMain).mtimeMs;
  commit("paper/notes.txt", "Unrelated notes.\n");
  await builder.build("HEAD");
  expect(fs.statSync(tracedMain).mtimeMs).toBe(modified);
  expect(fs.readlinkSync(main)).toBe("document.tex");
  expect(f.read(target)).not.toContain("papilot-trace");
});

it.skipIf(!posix)("starts clean when recompiled by hand, without anything an earlier build wrote", async () => {
  const builder = new Builder(loadProject(f.root), f.repo);
  await builder.build("HEAD");
  const [, folder] = builds()[0].split(" ");
  fs.writeFileSync(path.join(folder, "build/main.package-list"), "stale");
  fs.writeFileSync(path.join(folder, "_minted.cache"), "stale");
  await builder.build("HEAD", ["full"], null, { force: true });
  expect(builds().map((line) => line.split(" ")[0])).toEqual(["build", "clean", "build"]);
  expect(fs.existsSync(path.join(folder, "build/main.package-list"))).toBe(false);
  expect(fs.existsSync(path.join(folder, "_minted.cache"))).toBe(false);
  expect(fs.readFileSync(path.join(folder, "main.tex"), "utf8")).toContain("\\input{../papilot-trace.tex}");
});

it.skipIf(!posix)("retries clean when a file an earlier build wrote breaks the build", async () => {
  const builder = new Builder(loadProject(f.root), f.repo);
  await builder.build("HEAD");
  const [, folder] = builds()[0].split(" ");
  fs.writeFileSync(path.join(folder, "build/main.toc"), "CORRUPT");
  commit("paper/main.tex", f.read("paper/main.tex").replace("We conclude.", "We conclude, again."));
  const retried = await builder.build("HEAD");
  expect(retried.errors).toBeUndefined();
  expect(builds().map((line) => line.split(" ")[0])).toEqual(["build", "build", "clean", "build"]);
});

it.skipIf(!posix)("continues past errors unless the paper halts on them, and never returns an earlier PDF", async () => {
  const builder = new Builder(loadProject(f.root), f.repo);
  await builder.build("HEAD");
  commit("paper/main.tex", f.read("paper/main.tex").replace("We conclude.", "We conclude. BROKEN"));
  const broken = await builder.build("HEAD");
  expect(broken.errors?.join("\n")).toContain("Undefined control sequence.");
  expect(fs.readFileSync(broken.pdf, "utf8")).toContain("BROKEN");

  writeSettings(f.root, { halt_on_error: true });
  await expect(new Builder(loadProject(f.root), f.repo).build("HEAD")).rejects.toBeInstanceOf(BuildError);
  writeSettings(f.root, {});

  // The working folder still holds the last PDF; a fatal build must fail.
  commit("paper/main.tex", f.read("paper/main.tex").replace("BROKEN", "FATAL"));
  const fatal = await builder.build("HEAD").catch((error: unknown) => error);
  expect(fatal).toBeInstanceOf(BuildError);
  expect((fatal as BuildError).details.join("\n")).toContain("Fatal error occurred");
  // Nor may a build that stopped before writing one, whatever the log says.
  commit("paper/main.tex", f.read("paper/main.tex").replace("FATAL", "NOPDF"));
  const unwritten = await builder.build("HEAD").catch((error: unknown) => error);
  expect(unwritten).toBeInstanceOf(BuildError);
  expect((unwritten as BuildError).details.join("\n")).toContain("can't write build/main.pdf");
});

it.skipIf(!posix)("reuses a complete successful build when only the cache key changes for the same tree", async () => {
  const builder = new Builder(loadProject(f.root), f.repo),
    first = await builder.build("HEAD", ["full"], null, { date: dateA });
  expect(builds()).toHaveLength(1);
  const [, folder] = builds()[0].split(" ");
  expect(fs.existsSync(markerOf(folder))).toBe(true);

  const hit = await builder.build("HEAD", ["full"], null, { date: dateA, pastErrors: true });
  expect(hit.key).not.toBe(first.key);
  expect(builds()).toHaveLength(1);
  expect(fs.readFileSync(hit.pdf, "utf8")).toBe(fs.readFileSync(first.pdf, "utf8"));
  expect(fs.existsSync(path.join(hit.cwd, "build/main.synctex.gz"))).toBe(true);
  expect(fs.existsSync(path.join(hit.cwd, "build/main.log"))).toBe(true);
  expect(fs.existsSync(markerOf(folder))).toBe(true);
});

it.skipIf(!posix)("does not reuse a failed build that left a PDF, and keeps its diagnostics", async () => {
  const builder = new Builder(loadProject(f.root), f.repo),
    first = await builder.build("HEAD", ["full"], null, { date: dateA });
  expect(builds()).toHaveLength(1);
  const [, folder] = builds()[0].split(" ");

  commit("paper/main.tex", f.read("paper/main.tex").replace("We conclude.", "We conclude. BROKEN"));
  const broken = await builder.build("HEAD", ["full"], null, { date: dateA });
  expect(broken.errors?.join("\n")).toContain("Undefined control sequence.");
  expect(fs.readFileSync(broken.pdf, "utf8")).toContain("BROKEN");
  expect(builds()).toHaveLength(2);
  expect(fs.existsSync(markerOf(folder))).toBe(false);

  // The failed output is still on disk, but only a published success marker
  // may reuse it. A new key for the same tree reruns PhiTeX and reports errors.
  const again = await builder.build("HEAD", ["full"], null, { date: dateA, pastErrors: true });
  expect(again.errors?.join("\n")).toContain("Undefined control sequence.");
  expect(builds()).toHaveLength(3);
  expect(fs.existsSync(markerOf(folder))).toBe(false);
  expect(fs.readFileSync(again.pdf, "utf8")).toContain("BROKEN");
  expect(first.errors).toBeUndefined();
});

it.skipIf(!posix)("does not reuse outputs after a failed build and retries successfully once fixed", async () => {
  const builder = new Builder(loadProject(f.root), f.repo);
  await builder.build("HEAD", ["full"], null, { date: dateA });
  const [, folder] = builds()[0].split(" ");

  commit("paper/main.tex", f.read("paper/main.tex").replace("We conclude.", "We conclude. NOPDF"));
  await expect(builder.build("HEAD", ["full"], null, { date: dateA })).rejects.toBeInstanceOf(BuildError);
  expect(builds()).toHaveLength(2);
  expect(fs.existsSync(markerOf(folder))).toBe(false);
  await expect(builder.build("HEAD", ["full"], null, { date: dateA, pastErrors: true })).rejects.toBeInstanceOf(BuildError);
  expect(builds()).toHaveLength(3);
  expect(fs.existsSync(markerOf(folder))).toBe(false);

  commit("paper/main.tex", f.read("paper/main.tex").replace("We conclude. NOPDF", "We conclude."));
  const fixed = await builder.build("HEAD", ["full"], null, { date: dateA, pastErrors: true });
  expect(fixed.errors).toBeUndefined();
  expect(builds()).toHaveLength(4);
  expect(fs.existsSync(markerOf(folder))).toBe(true);
  const hit = await builder.build("HEAD", ["full"], null, { date: dateA, pastErrors: true });
  expect(hit.errors).toBeUndefined();
  expect(builds()).toHaveLength(4);
});

it.skipIf(!posix)("does not reuse outputs when the compile date changes", async () => {
  const builder = new Builder(loadProject(f.root), f.repo);
  const first = await builder.build("HEAD", ["full"], null, { date: dateA });
  expect(builds()).toHaveLength(1);
  // A different compile date is part of the build context: the working
  // folder must not reuse the previous date's outputs.
  const later = await builder.build("HEAD", ["full"], null, { date: dateB });
  expect(later.errors).toBeUndefined();
  expect(builds()).toHaveLength(2);
  expect(fs.readFileSync(later.pdf, "utf8")).toContain("We conclude.");
  // The dateA result is still finished in its cache folder, so asking for it
  // again returns that build without invoking PhiTeX.
  const back = await builder.build("HEAD", ["full"], null, { date: dateA });
  expect(back.errors).toBeUndefined();
  expect(back.key).toBe(first.key);
  expect(builds()).toHaveLength(2);
});

it.skipIf(!posix)("does not reuse outputs when the TeX engine or its version changes", async () => {
  const bin = path.join(f.base, "bin"),
    fakeEngine = (name: string, version: string) =>
      fs.writeFileSync(
        path.join(bin, name),
        `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${name} ${version}"; exit 0; fi\nexit 99\n`,
        { mode: 0o755 },
      );
  fakeEngine("pdflatex", "1.0.0");
  fakeEngine("xelatex", "1.0.0");
  try {
    process.env.PHITEX_ENGINE = "pdflatex";
    const builder = new Builder(loadProject(f.root), f.repo),
      pdfLaTeX = await builder.build("HEAD", ["full"], null, { date: dateA });
    expect(pdfLaTeX.errors).toBeUndefined();
    expect(builds()).toHaveLength(1);
    expect(fs.readFileSync(pdfLaTeX.pdf, "utf8")).toContain("%engine=pdflatex");
    const [, folder] = builds()[0].split(" "),
      firstMarker = JSON.parse(fs.readFileSync(markerOf(folder), "utf8"));
    // The same engine and tree, a new underlying engine version: a fresh
    // cache key must still reject the working folder's old outputs.
    fakeEngine("pdflatex", "2.0.0-upgraded");
    const versioned = await builder.build("HEAD", ["full"], null, { date: dateA, pastErrors: true });
    expect(versioned.errors).toBeUndefined();
    expect(builds()).toHaveLength(2);
    expect(JSON.parse(fs.readFileSync(markerOf(folder), "utf8")).fingerprint).not.toBe(firstMarker.fingerprint);
    // A different TeX engine selected in the settings is compiled with a new
    // project signature and must not reuse the old engine's outputs either.
    writeSettings(f.root, { engine: "xelatex" });
    process.env.PHITEX_ENGINE = "xelatex";
    const xeLaTeX = await new Builder(loadProject(f.root), f.repo).build("HEAD", ["full"], null, { date: dateA });
    expect(xeLaTeX.errors).toBeUndefined();
    expect(builds()).toHaveLength(3);
    expect(fs.readFileSync(xeLaTeX.pdf, "utf8")).toContain("%engine=xelatex");
  } finally {
    delete process.env.PHITEX_ENGINE;
    writeSettings(f.root, {});
  }
});

it.skipIf(!posix)("does not reuse outputs when the PhiTeX executable identity or version changes", async () => {
  const builder = new Builder(loadProject(f.root), f.repo),
    binary = path.join(f.base, "bin", "phitex"),
    original = fs.readFileSync(binary, "utf8");
  try {
    const first = await builder.build("HEAD", ["full"], null, { date: dateA });
    expect(first.errors).toBeUndefined();
    expect(builds()).toHaveLength(1);
    const [, folder] = builds()[0].split(" "),
      firstMarker = JSON.parse(fs.readFileSync(markerOf(folder), "utf8"));
    // Same engine, same version string, a replaced executable: its identity
    // (resolved path plus size and modification time) must change the
    // fingerprint.
    fs.writeFileSync(binary, original + "# upgrade\n", { mode: 0o755 });
    const replaced = await builder.build("HEAD", ["full"], null, { date: dateA, pastErrors: true });
    expect(replaced.errors).toBeUndefined();
    expect(builds()).toHaveLength(2);
    const replacedMarker = JSON.parse(fs.readFileSync(markerOf(folder), "utf8"));
    expect(replacedMarker.fingerprint).not.toBe(firstMarker.fingerprint);
    // A new PhiTeX binary reporting a new version (for example a CLI
    // upgrade) must change the fingerprint again.
    fs.writeFileSync(binary, original.replace("9.9.9", "9.9.10"), { mode: 0o755 });
    const upgraded = await builder.build("HEAD", ["full"], null, { date: dateA, pastErrors: true });
    expect(upgraded.errors).toBeUndefined();
    expect(builds()).toHaveLength(3);
    expect(JSON.parse(fs.readFileSync(markerOf(folder), "utf8")).fingerprint).not.toBe(replacedMarker.fingerprint);
  } finally {
    fs.writeFileSync(binary, original, { mode: 0o755 });
  }
});

it.skipIf(!posix)("does not reuse outputs when any required artifact is missing or has different same-size content", async () => {
  const builder = new Builder(loadProject(f.root), f.repo),
    first = await builder.build("HEAD", ["full"], null, { date: dateA });
  const [, folder] = builds()[0].split(" "),
    artifacts = ["main.pdf", "main.log", "main.synctex.gz"].map((name) => path.join(folder, "build", name));
  expect(builds()).toHaveLength(1);
  const marker = JSON.parse(fs.readFileSync(markerOf(folder), "utf8"));
  expect(Object.keys(marker.artifacts).sort()).toEqual(["main.log", "main.pdf", "main.synctex.gz"]);
  for (const name of Object.keys(marker.artifacts)) expect(marker.artifacts[name]).toMatch(/^[0-9a-f]{64}$/);

  // Each required artifact: remove it, rebuild, then replace it with
  // different content of the same byte count and rebuild again. Each rebuild
  // uses a new cache key and its own build folder while the working folder
  // and its success marker persist, so the marker decides reuse.
  const digestOf = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  for (const [index, artifact] of artifacts.entries()) {
    const name = path.basename(artifact),
      bytes = fs.readFileSync(artifact);
    fs.rmSync(artifact);
    const missing = await builder.build("HEAD", ["full"], null, { date: dateA, pastErrors: true });
    expect(missing.errors).toBeUndefined();
    expect(builds()).toHaveLength(index * 2 + 2);
    const restored = fs.readFileSync(artifact);
    expect(restored.length).toBeGreaterThan(0);
    if (name.endsWith(".gz")) expect(gunzipSync(restored)).toEqual(gunzipSync(bytes));
    else expect(restored.equals(bytes)).toBe(true);
    expect(JSON.parse(fs.readFileSync(markerOf(folder), "utf8")).artifacts[name]).toBe(digestOf(artifact));
    // Drop this build's immutable output copy so the next call re-enters
    // compilation and consults the working-folder marker.
    fs.rmSync(path.join(builder.cache, missing.key), { recursive: true, force: true });

    // Replace the content with the same number of bytes: a size-only check
    // would still reuse the corrupted file.
    const tampered = Buffer.from(restored);
    tampered[tampered.length - 2] ^= 0x20;
    expect(tampered.length).toBe(restored.length);
    fs.writeFileSync(artifact, tampered);
    const corrupted = await builder.build("HEAD", ["full"], null, { date: dateA, pastErrors: true });
    expect(corrupted.errors).toBeUndefined();
    expect(builds()).toHaveLength(index * 2 + 3);
    expect(fs.readFileSync(artifact).equals(tampered)).toBe(false);
    expect(JSON.parse(fs.readFileSync(markerOf(folder), "utf8")).artifacts[name]).toBe(digestOf(artifact));
    fs.rmSync(path.join(builder.cache, corrupted.key), { recursive: true, force: true });
  }
  expect(fs.existsSync(first.pdf)).toBe(true);
});

it.skipIf(!posix)("does not reuse outputs when a rebuild is forced", async () => {
  const builder = new Builder(loadProject(f.root), f.repo);
  await builder.build("HEAD", ["full"], null, { date: dateA });
  expect(builds()).toHaveLength(1);
  const forced = await builder.build("HEAD", ["full"], null, { force: true, date: dateA });
  expect(forced.errors).toBeUndefined();
  expect(builds().map((line) => line.split(" ")[0])).toEqual(["build", "clean", "build"]);
  const [, folder] = builds()[2].split(" ");
  expect(fs.existsSync(markerOf(folder))).toBe(true);
});

it.skipIf(!posix)("recompiles an older working folder that has no success marker", async () => {
  const builder = new Builder(loadProject(f.root), f.repo),
    first = await builder.build("HEAD", ["full"], null, { date: dateA });
  expect(builds()).toHaveLength(1);
  const [, folder] = builds()[0].split(" "),
    marker = markerOf(folder);
  expect(fs.existsSync(marker)).toBe(true);
  fs.rmSync(marker);

  const migrated = await builder.build("HEAD", ["full"], null, { date: dateA, pastErrors: true });
  expect(migrated.errors).toBeUndefined();
  expect(builds()).toHaveLength(2);
  expect(fs.existsSync(marker)).toBe(true);
  const hit = await builder.build("HEAD", ["full"], null, { date: dateA, pastErrors: true });
  expect(hit.errors).toBeUndefined();
  expect(builds()).toHaveLength(2);
  expect(fs.readFileSync(hit.pdf, "utf8")).toBe(fs.readFileSync(first.pdf, "utf8"));
});

it.skipIf(!posix)("leaves no reusable marker after a cancelled build", async () => {
  const builder = new Builder(loadProject(f.root), f.repo);
  await builder.build("HEAD", ["full"], null, { date: dateA });
  const [, folder] = builds()[0].split(" "),
    marker = markerOf(folder);
  expect(fs.existsSync(marker)).toBe(true);
  commit("paper/main.tex", f.read("paper/main.tex").replace("We conclude.", "We conclude. SLOW"));

  const stop = new AbortController(),
    build = builder.build("HEAD", ["full"], null, { date: dateA, signal: stop.signal }),
    started = `${runs}.started`;
  for (const end = Date.now() + 10000; !fs.existsSync(started) && Date.now() < end;) await sleep(20);
  expect(fs.existsSync(started)).toBe(true);
  stop.abort();
  await expect(build).rejects.toBeInstanceOf(Cancelled);
  expect(fs.existsSync(marker)).toBe(false);

  const retried = await builder.build("HEAD", ["full"], null, { date: dateA });
  expect(retried.errors).toBeUndefined();
  expect(builds()).toHaveLength(3);
  expect(fs.existsSync(marker)).toBe(true);
}, 30000);

it.skipIf(!posix)("coalesces and serializes concurrent builds without corrupting reuse state", async () => {
  const builder = new Builder(loadProject(f.root), f.repo),
    first = await builder.build("HEAD", ["full"], null, { date: dateA }),
    [, folder] = builds()[0].split(" ");
  expect(builds()).toHaveLength(1);

  // The same key shares one in-process build.
  const [sameA, sameB] = await Promise.all([
    builder.build("HEAD", ["full"], null, { date: dateA }),
    builder.build("HEAD", ["full"], null, { date: dateA }),
  ]);
  expect(sameA.key).toBe(first.key);
  expect(sameB.key).toBe(first.key);
  expect(builds()).toHaveLength(1);

  // A new cache key for the same tree reuses the successful marker.
  const second = await builder.build("HEAD", ["full"], null, { date: dateA, pastErrors: true });
  expect(second.key).not.toBe(first.key);
  expect(fs.readFileSync(second.pdf, "utf8")).toBe(fs.readFileSync(first.pdf, "utf8"));
  expect(builds()).toHaveLength(1);
  expect(fs.existsSync(markerOf(folder))).toBe(true);

  // Concurrent distinct keys of the same tree serialize on the working folder
  // lock and leave a valid marker; a forced build cleans and rebuilds.
  commit("paper/sections/method.tex", f.read("paper/sections/method.tex") + "\n");
  const [a, b] = await Promise.all([
    builder.build("HEAD", ["full"], null, { date: dateA, pastErrors: true }),
    builder.build("HEAD", ["full"], null, { date: dateA, force: true }),
  ]);
  expect(a.key).not.toBe(b.key);
  expect(builds().filter((line) => line.startsWith("clean "))).toHaveLength(1);
  for (const line of builds()) expect(fs.existsSync(markerOf(line.split(" ")[1]))).toBe(true);
});

it.skipIf(!posix)("says how to get PhiTeX when it is not installed", async () => {
  process.env.PATH = previous.PATH;
  await expect(new Builder(loadProject(f.root), f.repo).build("HEAD")).rejects.toThrow("PhiTeX was not found. Install it from phitex.org, or choose latexmk in Settings.");
});

