import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it, expect } from "vitest";
import { App } from "../../src/server.ts";
import { Builder, BuildError } from "../../src/core/build.ts";
import { more } from "../../src/core/publish.ts";
import { applyUnits } from "../../src/core/changes.ts";
import { which } from "../../src/core/process.ts";
import { prepareDemo, applyDemo } from "../../examples/demo.ts";
import { Fixture, METHOD } from "./helpers.ts";
import type { Strip } from "../../src/types.ts";
const tex = Boolean(which("latexmk") && which("pdflatex"));
it.skipIf(!tex).each([false, true])("renders text changes in a file loaded by import (nested input %s)", async (nested) => {
  const f = new Fixture();
  try {
    const main = f.read("paper/main.tex")
      .replace("\\usepackage{hyperref}", "\\usepackage{hyperref}\n\\usepackage{import}")
      .replace("\\input{sections/method}", "\\import{sections}{method.tex}");
    expect(main).toContain("\\import{sections}{method.tex}");
    f.write("paper/main.tex", main);
    const file = nested ? "paper/sections/detail.tex" : METHOD;
    if (nested) {
      f.write(METHOD, f.read(METHOD) + "\\input{detail}\n");
      f.write(file, "\\section{Imported detail}\nMethod sentence 4.\n");
      f.write("paper/detail.tex", "\\section{Other detail}\nThis duplicate filename should be ignored.\n");
    }
    f.repo.run(["add", "paper"]);
    f.repo.run(["commit", "-qm", "Use import for the method section"]);
    const app = f.app(), task = app.tasks.create("imported-body");
    f.edit(task, file, "Method sentence 4.", "Method sentence four.");
    const job = app.publisher.submit(task.name);
    await app.publisher.join();
    expect(app.publisher.job(job.id).result).toMatchObject({ outcome: "published", kinds: { text: 1 } });
    const review = app.review.roundDetail(task.name, 1);
    expect(review.units[0]).toMatchObject({ file, visual: "text", section: nested ? "3 Imported detail" : "2 Method" });
    const blocks = review.sections.flatMap((section) => section.blocks);
    expect(blocks.some((block) => block.kind === "change" && block.before.length && block.after.length)).toBe(true);
  } finally {
    await f.close();
  }
}, 120000);

it.skipIf(!tex)(
  "retains shell-helper tracebacks in diagnostics and the saved build log",
  async () => {
    const f = new Fixture(),
      app = f.app(),
      previous = process.env.PATH;
    try {
      const tools = path.join(f.base, "tools");
      fs.mkdirSync(tools);
      fs.writeFileSync(
        path.join(tools, "latexmk"),
        `#!/bin/sh
cat >&2 <<'FAILURE'
Traceback (most recent call last):
  File "/tex/latexminted.py", line 372, in <module>
    main()
TypeError: ArgParser.__init__() got an unexpected keyword argument 'color'
FAILURE
exit 1
`,
        { mode: 0o755 },
      );
      process.env.PATH = tools + path.delimiter + previous;
      try {
        await new Builder(app.project, app.repo).build("HEAD");
        throw new Error("Expected the helper failure");
      } catch (error) {
        expect(error).toBeInstanceOf(BuildError);
        const failure = error as BuildError;
        expect(failure.details.join("\n")).toContain("latexminted: TypeError");
        expect(failure.details.join("\n")).toContain("compatible Python");
        expect(fs.readFileSync(failure.log!, "utf8")).toContain(
          "Traceback (most recent call last):",
        );
      }
    } finally {
      if (previous === undefined) delete process.env.PATH;
      else process.env.PATH = previous;
      await f.close();
    }
  },
);
it.skipIf(!tex)(
  "renders KOMA acknowledgments and refreshes old renderer output without editing the paper",
  async () => {
    const f = new Fixture();
    f.write(
      "paper/main.tex",
      String.raw`\documentclass{scrbook}
\usepackage{hyperref}
\begin{document}
\frontmatter
\include{acknowledgments}
\mainmatter
\include{body}
\end{document}
`,
    );
    f.write(
      "paper/acknowledgments.tex",
      "\\addchap{Acknowledgments}\nThanks to my supervisor for the guidance.\n",
    );
    f.write(
      "paper/body.tex",
      "\\chapter{Introduction}\nAn unchanged chapter.\n",
    );
    f.repo.run(["add", "."]);
    f.repo.run(["commit", "-qm", "KOMA fixture"]);
    const app = f.app();
    try {
      const task = app.tasks.create("thanks", undefined, ["Acknowledgments"]);
      f.edit(
        task,
        "paper/acknowledgments.tex",
        "the guidance",
        "the patient guidance throughout my research",
      );
      // A round that compiles only some chapters names its new version
      // while it runs, so that a host can compile the whole paper meanwhile.
      const named: string[][] = [];
      const publish = async () => {
        const job = app.publisher.submit(task.name),
          seen = new Set<string>(),
          watch = setInterval(() => {
            const revision = app.publisher.revision(job.id);
            if (revision) seen.add(revision);
          }, 5);
        await app.publisher.join();
        clearInterval(watch);
        named.push([...seen]);
        expect(app.publisher.revision(job.id)).toBeNull();
        const done = app.publisher.job(job.id);
        expect(done.status, JSON.stringify(done.result)).toBe("done");
        return done.result;
      };
      expect((await publish()).outcome).toBe("published");
      const round = app.review.round(task.name, 1);
      expect(round.summary.targets).not.toEqual(["full"]);
      expect(named[0]).toEqual([round.after]);
      const detail = app.review.roundDetail(task.name, 1);
      // A host can show the chapters the round compiled while the whole paper compiles.
      expect(detail.build).toEqual({ key: round.summary.builds!.at(-1), targets: round.summary.targets });
      expect(detail.units.map(unit => unit.new_text)).toEqual(["patient ", " throughout my research"]);
      for (const unit of detail.units) {
        expect(unit).toMatchObject({ visual: "text", section: "Acknowledgments" });
        expect(unit.pages?.length).toBeGreaterThan(0);
      }
      expect(detail.sections[0].title).toBe("Acknowledgments");
      // Strips record where they start on the page; a round rendered before
      // they did recovers the same positions from its PDF.
      const after = [...detail.sections.flatMap((s) => s.blocks), ...detail.loose].flatMap((b) =>
        b.kind === "change" ? b.after : [],
      );
      expect(after.length).toBeGreaterThan(0);
      expect(after.every((s) => typeof s.top === "number")).toBe(true);
      const recorded = after.map((s) => s.top);
      for (const strip of after) delete strip.top;
      await app.review.positioned(detail);
      expect(after.map((s) => s.top)).toEqual(recorded);
      expect((await publish()).outcome).toBe("unchanged");

      // Simulate a round made before renderer versions were recorded.
      const { renderer: _oldRenderer, ...legacy } = round.summary;
      app.store.execute(
        "UPDATE rounds SET summary=? WHERE task=? AND number=1",
        JSON.stringify(legacy),
        task.name,
      );
      expect(await publish()).toMatchObject({ outcome: "published", round: 2 });
      const refreshed = app.review.round(task.name, 2);
      expect(refreshed.before).toBe(round.before);
      expect(app.repo.treeId(refreshed.after)).toBe(
        app.repo.treeId(round.after),
      );
      expect(app.review.roundDetail(task.name, 2).units[0].visual).toBe("text");
      expect((await publish()).outcome).toBe("unchanged");
      expect(f.read("paper/acknowledgments.tex")).not.toContain("patient");
    } finally {
      await f.close();
    }
  },
  120000,
);
it.skipIf(!tex)(
  "compiles the bundled paper, renders every planned edit and completes review",
  async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "papilot-e2e-")),
      { root, plan } = prepareDemo(base),
      app = new App(root);
    try {
      const task = app.tasks.create(plan.task, plan.title, [plan.section]);
      const files = [...new Set(plan.edits.map(edit => edit.file))];
      const original = new Map(files.map(file => [file, fs.readFileSync(path.join(root, file))]));
      applyDemo(task.worktree, plan);
      const proposed = new Map(files.map(file => [file, fs.readFileSync(path.join(task.worktree, file))]));
      const job = app.publisher.submit(task.name);
      await app.publisher.join();
      const result = app.publisher.job(job.id);
      expect(result.status, JSON.stringify(result.result)).toBe("done");
      const detail = app.review.roundDetail(task.name, 1);
      expect(result.result.changes).toBe(detail.units.length);
      expect(new Set(detail.units.map(unit => unit.file))).toEqual(new Set(files));
      for (const file of files) {
        expect(applyUnits(original.get(file)!, proposed.get(file)!, detail.units.filter(unit => unit.file === file))).toEqual(proposed.get(file));
      }
      expect(detail.units.some((u) => u.kind === "figure")).toBe(true);
      expect(detail.units.some((u) => u.visual === "identical")).toBe(true);
      expect(detail.units.every((u) => u.visual !== "unmapped")).toBe(true);
      const state = await app.review.decide(task.name, {
        action: "accept",
        round: 1,
        changes: detail.units.map((u) => u.id),
      });
      expect(
        Object.values(state.decisions).every((d) => d === "accepted"),
      ).toBe(true);
      expect(app.review.summary(task.name).state).toBe("done");
      for (const file of files) expect(fs.readFileSync(path.join(root, file))).toEqual(proposed.get(file));
      await app.review.undo(task.name, state.undo!.id);
      expect(app.review.summary(task.name).state).toBe("reviewing");
      for (const file of files) expect(fs.readFileSync(path.join(root, file))).toEqual(original.get(file));
    } finally {
      await app.close();
      fs.rmSync(base, { recursive: true, force: true });
    }
  },
  120000,
);
it.skipIf(!tex)(
  "shares a cached compilation and retains useful logs when stopping on errors",
  async () => {
    const f = new Fixture(),
      app = f.app();
    try {
      const builder = new Builder({ ...app.project, halt_on_error: true }, app.repo),
        [a, b] = await Promise.all([
          builder.build("HEAD"),
          builder.build("HEAD"),
        ]);
      expect(a).toEqual(b);
      expect(fs.existsSync(a.pdf)).toBe(true);
      f.write(METHOD, "\\thiscommanddoesnotexist\n");
      const revision = app.repo.snapshot(["paper"]);
      try {
        await builder.build(revision);
        throw new Error("Should fail");
      } catch (error) {
        expect(error).toBeInstanceOf(BuildError);
        const e = error as BuildError;
        expect(e.details.join(" ")).toContain("Undefined control sequence");
        expect(fs.existsSync(e.log!)).toBe(true);
      }
    } finally {
      await f.close();
    }
  },
  120000,
);
it.skipIf(!tex)(
  "creates nested TikZ checksum directories only in the build snapshot",
  async () => {
    const f = new Fixture();
    try {
      f.write("paper/main.tex", String.raw`\documentclass{article}
\newwrite\checksum
\begin{document}
\immediate\openout\checksum=figures/cache/sketch.md5
\immediate\write\checksum{test checksum}
\immediate\closeout\checksum
A figure.
\end{document}
`);
      f.repo.run(["commit", "-qam", "nested checksum"]);
      const app = f.app();
      const built = await new Builder(app.project, app.repo).build("HEAD");
      expect(fs.existsSync(built.pdf)).toBe(true);
      expect(fs.existsSync(path.join(built.cwd, "build/figures/cache/sketch.md5"))).toBe(true);
      expect(fs.existsSync(path.join(f.root, "paper/figures/cache"))).toBe(false);
    } finally {
      await f.close();
    }
  },
);
it.skipIf(!tex)(
  "keeps include output directories inside the exported snapshot",
  async () => {
    const f = new Fixture();
    try {
      const app = f.app(), project = app.project;
      const outside = path.join(f.root, "outside-snapshot");
      const out = path.join(project.state, "cache/builds/key/src/build");
      const target = path.relative(out, path.join(outside, "chapter")).split(path.sep).join("/");
      const file = "paper/main.tex";
      f.write(file, f.read(file).replace("\\end{document}", `\\include{${target}}\n\\end{document}`));
      f.repo.run(["commit", "-qam", "include outside snapshot"]);
      await expect(new Builder(project, app.repo).build("HEAD")).rejects.toBeInstanceOf(BuildError);
      expect(fs.existsSync(outside)).toBe(false);
    } finally {
      await f.close();
    }
  },
);
it.skipIf(!tex)(
  "compares a task that fixes a compilation error with its text typeset past the error",
  async () => {
    const f = new Fixture();
    f.write(".git/papilot/settings.json", JSON.stringify({ halt_on_error: true }));
    f.write(METHOD, f.read(METHOD).replace("Method sentence 3.", "Method sentence 3. \\thiscommanddoesnotexist"));
    f.repo.run(["commit", "-qam", "broken"]);
    const app = f.app();
    const { vi } = await import("vitest");
    const publish = async (name: string) => {
      const job = app.publisher.submit(name);
      await app.publisher.join();
      return app.publisher.job(job.id);
    };
    try {
      // Without fixing it, the task's own version fails as it is.
      const unfixed = app.tasks.create("unfixed");
      f.edit(unfixed, METHOD, "Method sentence 5.", "Still broken.");
      const failed = await publish(unfixed.name);
      expect(failed.status).toBe("failed");
      expect(failed.result.error).toBe("The comparison baseline could not be compiled.");
      expect(failed.result.details?.join("\n")).toContain("Undefined control sequence");

      const task = app.tasks.create("fix");
      f.edit(task, METHOD, " \\thiscommanddoesnotexist", "");
      f.edit(task, METHOD, "Method sentence 5.", "A fixed sentence.");
      const done = await publish(task.name);
      expect(done.status, JSON.stringify(done.result)).toBe("done");
      const detail = app.review.roundDetail(task.name, 1);
      expect(detail.baselineErrors?.join("\n")).toContain("Undefined control sequence");
      expect(detail.units.find((u) => u.new_text.includes("A fixed sentence"))?.visual).toBe("text");

      // The next round knows the accepted text does not compile as it is.
      const build = vi.spyOn(Builder.prototype, "build");
      f.edit(task, METHOD, "Detail sentence 4.", "A second edit.");
      expect((await publish(task.name)).status).toBe("done");
      const before = app.tasks.get(task.name).accepted;
      expect(build.mock.calls.filter(([rev, , , options]) => rev === before && !options?.pastErrors)).toEqual([]);
      expect(app.review.roundDetail(task.name, 2).baselineErrors?.length).toBeGreaterThan(0);
      build.mockRestore();

      // Once the fix is accepted, the comparison no longer mentions errors.
      await app.review.decide(task.name, { action: "accept", round: 2, changes: app.review.roundDetail(task.name, 2).units.filter((u) => u.old_text.includes("\\thiscommanddoesnotexist")).map((u) => u.id) });
      f.edit(task, METHOD, "Detail sentence 6.", "A third edit.");
      expect((await publish(task.name)).status).toBe("done");
      const latest = app.review.latestRound(task.name)!;
      expect(app.review.roundDetail(task.name, latest.number).baselineErrors).toBeUndefined();
    } finally {
      await f.close();
    }
  },
  180000,
);
it.skipIf(!tex)(
  "reviews and applies a compilation fix when the baseline cannot produce a PDF",
  async () => {
    const f = new Fixture();
    try {
      const file = "paper/main.tex";
      const missing = "\\input{missing-fixture-input}\n";
      f.write(file, f.read(file).replace("\\begin{document}", missing + "\\begin{document}"));
      f.repo.run(["commit", "-qam", "fatal baseline"]);
      const app = f.app(), task = app.tasks.create("fix", undefined, [], [], true);
      f.edit(task, file, missing, "");
      const job = app.publisher.submit(task.name);
      await app.publisher.join();
      const done = app.publisher.job(job.id);
      expect(done.status, JSON.stringify(done.result)).toBe("done");
      const detail = app.review.roundDetail(task.name, 1);
      expect(detail.sourceOnly).toBe(true);
      expect(detail.baselineErrors?.join("\n")).toContain("missing-fixture-input");
      expect(detail.units[0]?.old_text).toContain(missing.trim());
      expect(fs.existsSync((await new Builder(app.project, app.repo).completed(detail.build!.key))!.pdf)).toBe(true);
      expect(f.read(file)).toContain(missing);
      await app.review.decide(task.name, { action: "accept", round: 1, changes: detail.units.map(unit => unit.id) });
      expect(f.read(file)).toContain(missing);
      expect((await app.delivery.apply(task.name)).delivery?.mode).toBe("workspace");
      expect(f.read(file)).not.toContain(missing);
    } finally {
      await f.close();
    }
  },
  120000,
);
it.skipIf(!tex)(
  "a build past errors fails when TeX writes no PDF, whatever PDF the repository keeps",
  async () => {
    const f = new Fixture(),
      app = f.app();
    try {
      const builder = new Builder(app.project, app.repo),
        kept = fs.readFileSync((await builder.build("HEAD")).pdf);
      // A missing \input file stops TeX in nonstop mode, past errors or not.
      f.write("paper/main.tex", "\\documentclass{article}\n\\input{doesnotexist}\n\\begin{document}\nText.\n\\end{document}\n");
      f.write("paper/build/main.pdf", kept);
      f.repo.run(["add", "."]);
      f.repo.run(["commit", "-qm", "fatal"]);
      await expect(builder.build("HEAD", ["full"], null, { pastErrors: true })).rejects.toBeInstanceOf(BuildError);
    } finally {
      await f.close();
    }
  },
  120000,
);
it.skipIf(!tex)(
  "a decision on an earlier comparison is recorded without restarting the inserted round",
  async () => {
    const f = new Fixture(),
      app = f.app();
    const { vi } = await import("vitest"),
      { fakeRound } = await import("./helpers.ts");
    try {
      const task = app.tasks.create("during");
      f.edit(task, METHOD, "Method sentence 2.", "First proposal.");
      fakeRound(app, task.name);
      f.edit(task, METHOD, "Detail sentence 15.", "Second proposal.");
      const before = app.tasks.get(task.name).accepted;
      const original = Builder.prototype.build;
      let decided = false;
      const spy = vi
        .spyOn(Builder.prototype, "build")
        .mockImplementation(async function (
          this: Builder,
          ...args: Parameters<Builder["build"]>
        ) {
          const result = await original.apply(this, args);
          if (!decided) {
            decided = true;
            await app.review.decide(task.name, {
              action: "accept",
              round: 1,
              changes: ["c001"],
              id: "during-build",
            });
          }
          return result;
        });
      try {
        const job = app.publisher.submit(task.name);
        await app.publisher.join();
        expect(
          app.publisher.job(job.id).status,
          JSON.stringify(app.publisher.job(job.id).result),
        ).toBe("done");
        const round = app.review.round(task.name, 2);
        expect(round.before).toBe(before);
        expect(round.units).toHaveLength(2);
        expect(app.review.pageState(task.name).decisions).toEqual({ c001: "accepted", c002: "pending" });
        const accepted = app.repo.blob(app.tasks.get(task.name).accepted, METHOD)!.toString();
        expect(accepted).toContain("First proposal.");
        expect(accepted).not.toContain("Second proposal.");
        expect(app.review.latestRound(task.name)?.number).toBe(2);
        expect(spy).toHaveBeenCalledTimes(2);
        expect(applyUnits(app.repo.blob(round.before, METHOD), app.repo.blob(round.after, METHOD), round.units)).toEqual(app.repo.blob(round.after, METHOD));
      } finally {
        spy.mockRestore();
      }
    } finally {
      await f.close();
    }
  },
  120000,
);
it.skipIf(!tex)(
  "partial builds retain cross-chapter references and preload excluded macros",
  async () => {
    const f = new Fixture();
    f.write(
      "paper/main.tex",
      String.raw`\documentclass{book}
\usepackage{hyperref}
\begin{document}
\include{sections/one}
\include{sections/two}
\end{document}
`,
    );
    f.write(
      "paper/sections/one.tex",
      String.raw`\chapter{One}\label{one}
\input{macros/one}
First chapter.
`,
    );
    f.write(
      "paper/macros/one.tex",
      String.raw`\newcommand{\sharedmacro}{shared definition}`,
    );
    f.write(
      "paper/sections/two.tex",
      String.raw`\chapter{Two}
This uses the \sharedmacro{} from Chapter~\ref{one}.
`,
    );
    f.write(
      ".git/papilot/settings.json",
      JSON.stringify({ preload: { "sections/one": "macros/one.tex" } }),
    );
    f.repo.run(["add", "."]);
    f.repo.run(["commit", "-qm", "Book fixture"]);
    const app = f.app();
    try {
      const before = app.repo.rev("HEAD");
      f.write(
        "paper/sections/two.tex",
        f
          .read("paper/sections/two.tex")
          .replace("This uses", "This carefully uses"),
      );
      const after = app.repo.snapshot(["paper"]),
        builder = new Builder(app.project, app.repo),
        targets = builder.plan(before, after, ["paper/sections/two.tex"]);
      expect(targets).toEqual(["sections/two"]);
      const seed = await builder.build(before),
        partial = await builder.build(after, targets, seed);
      expect(partial.warnings).toEqual([]);
      expect(fs.existsSync(partial.pdf)).toBe(true);
      expect(
        fs.readFileSync(path.join(partial.cwd, "build/main.aux"), "utf8"),
      ).toContain("sections/one.aux");
    } finally {
      await f.close();
    }
  },
  120000,
);
it.skipIf(!tex)(
  "lists the places an edit changes away from its lines under that edit",
  async () => {
    const f = new Fixture();
    f.write("paper/macros.tex", "\\newcommand{\\method}{MacroNet}\n");
    // Each use on its own page, so each is a place of its own.
    const uses = ["Introduction", "Method", "Analysis", "Discussion", "Outlook"]
      .map((title) => `\\section{${title}}\nWe use \\method{} here.\n\\newpage`)
      .join("\n");
    f.write(
      "paper/main.tex",
      String.raw`\documentclass{article}
\usepackage{hyperref}
\input{macros}
\title{Where Macros Point}
\author{Test}
\begin{document}
\maketitle
${uses}
\section{Results}
The results follow.
\end{document}
`,
    );
    f.repo.run(["add", "."]);
    f.repo.run(["commit", "-qm", "macro fixture"]);
    const app = f.app();
    const publish = async (name: string, indirect?: boolean) => {
      const job = app.publisher.submit(name, undefined, indirect);
      await app.publisher.join();
      const done = app.publisher.job(job.id);
      expect(done.status, JSON.stringify(done.result)).toBe("done");
      return done.result as unknown as { outcome: string };
    };
    // The PDFs compiled so far: the cache keeps one folder per build.
    const builds = () =>
      fs
        .readdirSync(path.join(app.state, "cache/builds"))
        .filter((name) => /^[0-9a-f]{32}$/.test(name)).length;
    const blocks = (name: string) => {
      const detail = app.review.roundDetail(name, 1);
      return [
        ...detail.sections.flatMap((s) =>
          s.blocks.flatMap((b) => (b.kind === "change" ? [b.units] : [])),
        ),
        ...detail.loose.map((b) => b.units),
      ];
    };
    try {
      // The definition prints nothing; it keeps the only card, and its
      // places are the five uses, the first three rendered.
      const single = app.tasks.create("rename");
      f.edit(single, "paper/macros.tex", "MacroNet", "MacroFormer");
      await publish(single.name, true);
      const [unit] = app.review.roundDetail(single.name, 1).units;
      expect(blocks(single.name)).toEqual([[unit.id]]);
      expect(unit.effects?.total).toBe(5);
      expect(unit.effects?.shown.map((p) => p.section)).toEqual([
        "1 Introduction",
        "2 Method",
        "3 Analysis",
      ]);
      const text = (strips: Strip[]) =>
        strips
          .flatMap((s) => s.text ?? [])
          .map((l) => l.text)
          .join(" ");
      expect(text(unit.effects!.shown[0].after)).toContain("MacroFormer");
      expect(text(unit.effects!.shown[0].before)).toContain("MacroNet");
      const folder = path.join(app.state, "rounds", single.name, "001"),
        rest = await more(folder, unit.id);
      expect(rest.map((p) => p.section)).toEqual(["4 Discussion", "5 Outlook"]);
      expect(rest.every((p) => p.after.length === 1)).toBe(true);

      // By default an edit shows only its own lines: no places, and no
      // variant is compiled to find them, only the round's new version.
      const plain = app.tasks.create("plain");
      f.edit(plain, "paper/macros.tex", "MacroNet", "MacroFormer");
      f.edit(
        plain,
        "paper/main.tex",
        "Where Macros Point",
        "Where Do Macros Point",
      );
      f.edit(plain, "paper/main.tex", "results follow", "results follow below");
      const compiled = builds();
      await publish(plain.name, false);
      expect(builds() - compiled).toBe(1);
      expect(
        app.review.roundDetail(plain.name, 1).units.some((u) => u.effects),
      ).toBe(false);
      // Turning them on builds the same edits again, with their places; a
      // request that does not say keeps the task's choice.
      await publish(plain.name, true);
      expect(
        app.review.roundDetail(plain.name, 2).units.some((u) => u.effects),
      ).toBe(true);
      expect((await publish(plain.name)).outcome).toBe("unchanged");

      // With other edits in the round, compiling the definition alone tells
      // its places apart from the other edits' own changes.
      const mixed = app.tasks.create("mixed");
      f.edit(mixed, "paper/macros.tex", "MacroNet", "MacroFormer");
      f.edit(
        mixed,
        "paper/main.tex",
        "Where Macros Point",
        "Where Do Macros Point",
      );
      f.edit(mixed, "paper/main.tex", "results follow", "results follow below");
      await publish(mixed.name, true);
      const units = app.review.roundDetail(mixed.name, 1).units,
        of = (file: string, line: number) =>
          units.find((u) => u.file === file && u.new_start === line)!;
      expect(of("paper/macros.tex", 1).effects?.total).toBe(5);
      expect(of("paper/main.tex", 4).effects).toBeUndefined();
      expect(units.filter((u) => u.effects).map((u) => u.file)).toEqual([
        "paper/macros.tex",
      ]);
    } finally {
      await f.close();
    }
  },
  300000,
);
it.skipIf(!tex)(
  "renders PDF diffs for wrapper entry files and macro-expanded inputs via SyncTeX without static body gating",
  async () => {
    const f = new Fixture();
    f.write("paper/entry.tex", "\\def\\variant{full}\n\\input{sub/master.tex}\n");
    f.write(
      "paper/sub/master.tex",
      String.raw`\documentclass{article}
\input{sub/macros}
\newcommand{\loadsec}[1]{\input{sub/#1}}
\begin{document}
\section{Overview}
\input{sub/direct}
\loadsec{dynamic}
\end{document}
`,
    );
    f.write("paper/sub/macros.tex", "\\newcommand{\\proj}{Alpha}\n");
    f.write(
      "paper/sub/direct.tex",
      "Direct section describing the \\proj{} baseline behavior.\n",
    );
    f.write(
      "paper/sub/dynamic.tex",
      "Dynamic section loaded through a macro helper.\n",
    );
    f.write(
      "paper/unused.tex",
      "Unused draft file never compiled into the PDF.\n",
    );
    f.write(".git/papilot/settings.json", JSON.stringify({ main: "paper/entry.tex" }) + "\n");
    f.repo.run(["add", "paper"]);
    f.repo.run(["commit", "-qm", "wrapper and dynamic input fixture"]);
    const app = f.app();
    try {
      const task = app.tasks.create("wrapper-edits");
      f.edit(task, "paper/sub/direct.tex", "baseline", "updated");
      f.edit(task, "paper/sub/dynamic.tex", "macro helper", "custom loader");
      f.edit(task, "paper/unused.tex", "never compiled", "still unused");
      const job = app.publisher.submit(task.name, undefined, false);
      await app.publisher.join();
      const done = app.publisher.job(job.id);
      expect(done.status, JSON.stringify(done.result)).toBe("done");
      const detail = app.review.roundDetail(task.name, 1);
      const byFile = (file: string) => detail.units.find((u) => u.file === file)!;
      expect(byFile("paper/sub/direct.tex").visual).toBe("text");
      expect(byFile("paper/sub/direct.tex").pages?.length).toBeGreaterThan(0);
      expect(byFile("paper/sub/dynamic.tex").visual).toBe("text");
      expect(byFile("paper/sub/dynamic.tex").pages?.length).toBeGreaterThan(0);
      expect(byFile("paper/unused.tex").visual).toBe("unmapped");
      const allBlocks = [
        ...detail.sections.flatMap((s) =>
          s.blocks.filter((b) => b.kind === "change"),
        ),
        ...detail.loose,
      ];
      for (const file of ["paper/sub/direct.tex", "paper/sub/dynamic.tex"]) {
        const id = byFile(file).id;
        const block = allBlocks.find((b) => b.units.includes(id));
        expect(block, `rendered block for ${file}`).toBeTruthy();
        expect(block!.before.length).toBeGreaterThan(0);
        expect(block!.after.length).toBeGreaterThan(0);
      }
    } finally {
      await f.close();
    }
  },
  120000,
);
