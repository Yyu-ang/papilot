import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { App } from "../../src/server.ts";
import {
  bibliographyReport,
  citations,
  citingSentences,
  documentFiles,
  isHayagrivaText,
  parseHayagriva,
  referenceChanges,
  uncitedSentences,
} from "../../src/core/bib.ts";
import { Builder, BuildError } from "../../src/core/build.ts";
import { detectMain, formatOf, loadProject } from "../../src/core/config.ts";
import { Repo } from "../../src/core/git.ts";
import { unitsOf } from "../../src/core/changes.ts";
import { buildOutline } from "../../src/core/outline.ts";
import { which } from "../../src/core/process.ts";
import { typesetWords } from "../../src/render/round.ts";
import { SynctexIndex } from "../../src/render/synctex.ts";
import { alignWords, sourceTokens, textMapFile, tokens } from "../../src/render/text-map.ts";
import { typstIncludes } from "../../src/core/markup.ts";
import { Locator } from "../../src/render/locate.ts";

const typst = Boolean(which("typst"));
const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) await fs.promises.rm(folder, { recursive: true, force: true });
});
function repository(files: Record<string, string>) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "papilot-typst-")), root = path.join(base, "repo");
  folders.push(base);
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  const repo = new Repo(root);
  repo.run(["init", "-q"]);
  repo.run(["-c", "user.name=Test", "-c", "user.email=test@localhost", "add", "."]);
  repo.run(["-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-qm", "initial"]);
  return { root, repo };
}
const MAIN = `#import "template.typ": paper
#show: paper
= Introduction
Typst papers compile in Papilot. This sentence continues on
the next source line and still reads as one paragraph.

#include "chapters/method.typ"
`;
const METHOD = `= Method
We measure every quantity twice and report the mean.
`;

it("tokenizes words, splitting Han and kana into characters", () => {
  expect(tokens("Typst’s ﬁrst-class 中文支持 works").map((t) => t.text)).toEqual(["typst", "s", "ﬁrst", "class", "中", "文", "支", "持", "works"]);
});

it("aligns words in order and skips words only one side has", () => {
  const printed = "1 introduction typst papers compile in papilot".split(" ");
  const source = "set heading numbering introduction typst papers compile in papilot".split(" ");
  expect(alignWords(printed, source)).toEqual([[1, 3], [2, 4], [3, 5], [4, 6], [5, 7], [6, 8]]);
  // Long inputs go through the unique-word anchors rather than the exact LCS.
  const long = Array.from({ length: 2000 }, (_, i) => `w${i}`);
  expect(alignWords(long, ["noise", ...long]).length).toBe(2000);
});

it("finds the Typst root document and keeps TeX papers first", () => {
  const { root } = repository({ "main.typ": MAIN, "template.typ": "#let paper(body) = body\n", "chapters/method.typ": METHOD });
  expect(detectMain(root)).toBe("main.typ");
  expect(formatOf("main.typ")).toBe("typst");
  expect(formatOf("notes/draft.md")).toBe("markdown");
  expect(formatOf("paper/main.tex")).toBe("latex");
  fs.writeFileSync(path.join(root, "paper.tex"), "\\documentclass{article}\n\\begin{document}\nTeX\n\\end{document}\n");
  expect(detectMain(root)).toBe("paper.tex");
});

it.skipIf(!typst)("compiles a Typst paper and maps its PDF to source lines", async () => {
  const { root, repo } = repository({ "main.typ": MAIN, "template.typ": "#let paper(body) = { set heading(numbering: \"1.\"); body }\n", "chapters/method.typ": METHOD });
  const project = loadProject(root);
  expect(project.format).toBe("typst");
  const builder = new Builder(project, repo), built = await builder.build("HEAD");
  expect(fs.existsSync(built.pdf)).toBe(true);
  expect(path.basename(built.pdf)).toBe("main.pdf");
  expect(fs.existsSync(textMapFile(built.pdf))).toBe(true);
  const index = new SynctexIndex(built.pdf, { root: built.root, cwd: built.cwd });
  try {
    // Both source lines of the paragraph, and the included chapter.
    const first = index.view("main.typ", 4), second = index.view("main.typ", 5), method = index.view("chapters/method.typ", 2);
    expect(first.length).toBeGreaterThan(0);
    expect(second.length).toBeGreaterThan(0);
    expect(method.length).toBeGreaterThan(0);
    // Code lines print nothing.
    expect(index.view("main.typ", 1)).toEqual([]);
    const [page, , , h, v, W, H] = method[0];
    const hits = index.edit(page, h + W / 2, v - H / 2);
    expect(hits.map((hit) => [path.relative(built.cwd, hit.input), hit.line])).toEqual([["chapters/method.typ", 2]]);
  } finally {
    index.close();
  }
  // An unchanged tree reuses the build.
  expect((await builder.build("HEAD")).key).toBe(built.key);
});

it.skipIf(!typst)("reports Typst errors with their source location", async () => {
  const { root, repo } = repository({ "main.typ": "= Title\n#undefined-function()\n" });
  const builder = new Builder(loadProject(root), repo);
  const error = await builder.build("HEAD").then(() => null, (failure: unknown) => failure);
  expect(error).toBeInstanceOf(BuildError);
  expect((error as BuildError).message).toBe("Typst failed to compile.");
  expect((error as BuildError).details.join("\n")).toMatch(/^main\.typ:2:\d+: error: unknown variable/m);
});

it.skipIf(!typst)("reviews an edit to an included Typst file as a text change", async () => {
  const { root } = repository({ "main.typ": MAIN, "template.typ": "#let paper(body) = body\n", "chapters/method.typ": METHOD });
  const app = new App(root);
  app.url = "http://127.0.0.1:9";
  try {
    const task = app.tasks.create("typst-edit"), file = path.join(task.worktree, "chapters/method.typ");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("twice and report the mean", "three times and report the median"));
    const job = app.publisher.submit(task.name);
    await app.publisher.join();
    // Two word-level edits, each typeset where its source line is.
    expect(app.publisher.job(job.id).result).toMatchObject({ outcome: "published", kinds: { text: 2 } });
    const review = app.review.roundDetail(task.name, 1);
    expect(review.units.map((unit) => [unit.file, unit.visual, unit.old_text.trim(), unit.new_text.trim()])).toEqual([
      ["chapters/method.typ", "text", "twice", "three times"],
      ["chapters/method.typ", "text", "mean", "median"],
    ]);
    // Typst headings now group changes into sections in the review.
    const methodSection = review.sections.find((section) => section.title === "Method");
    expect(methodSection).toBeTruthy();
    const change = methodSection!.blocks.find((block) => block.kind === "change");
    expect(change && change.kind === "change" && change.before.length && change.after.length).toBeTruthy();
  } finally {
    await app.close();
  }
}, 120000);

it.skipIf(!typst)("keeps edits to unused multiline bindings in #import'ed Typst templates unmapped", async () => {
  const template = [
    "#let paper(body) = body",
    "#let unused_note = [",
    "  We measure each stage twice and report the mean.",
    "]",
    "",
  ].join("\n");
  const { root } = repository({
    "main.typ": MAIN,
    "template.typ": template,
    "chapters/method.typ": METHOD,
  });
  const app = new App(root);
  app.url = "http://127.0.0.1:9";
  try {
    const task = app.tasks.create("typst-import-edit"),
      file = path.join(task.worktree, "template.typ");
    fs.writeFileSync(
      file,
      fs.readFileSync(file, "utf8").replace("report the mean", "report the median"),
    );
    const job = app.publisher.submit(task.name, undefined, false);
    await app.publisher.join();
    expect(app.publisher.job(job.id).result).toMatchObject({
      outcome: "published",
      kinds: { unmapped: 1 },
    });
    const review = app.review.roundDetail(task.name, 1);
    expect(review.units.map((unit) => [unit.file, unit.visual, unit.pages])).toEqual([
      ["template.typ", "unmapped", []],
    ]);
  } finally {
    await app.close();
  }
}, 120000);

it("builds a hierarchical Typst outline across #include files while ignoring comments and raw blocks", () => {
  const files: Record<string, string> = {
    "main.typ": [
      "#set heading(numbering: \"1.\")",
      "// = Commented Heading",
      "/* = Outer /* nested */ Heading */",
      "```typ",
      "= Raw Code Heading",
      "```",
      "= Introduction <sec:intro>",
      "Opening prose.",
      "== Background",
      "<sec:bg>",
      "Details here.",
      "#include \"chapters/method.typ\"",
      "#heading(level: 1, numbering: none)[Acknowledgments] <sec:ack>",
      "Thanks.",
      "#heading(level: 1, outlined: false)[Hidden]",
      "Not in outline.",
    ].join("\n"),
    "chapters/method.typ": [
      "= Method <sec:method>",
      "Algorithm details.",
      "=== Fine-grained Step",
      "Step text.",
    ].join("\n"),
  };
  const outline = buildOutline((f) => files[f] ?? null, "main.typ");
  expect(outline.warnings).toEqual([]);
  expect(
    outline.nodes.map((n) => ({
      title: n.title,
      number: n.number,
      level: n.level,
      file: n.file,
      line: n.line,
      labels: n.labels,
    })),
  ).toEqual([
    { title: "Introduction", number: "1", level: 2, file: "main.typ", line: 7, labels: ["sec:intro"] },
    { title: "Background", number: "1.1", level: 3, file: "main.typ", line: 9, labels: ["sec:bg"] },
    { title: "Method", number: "2", level: 2, file: "chapters/method.typ", line: 1, labels: ["sec:method"] },
    { title: "Fine-grained Step", number: "2.0.1", level: 4, file: "chapters/method.typ", line: 3, labels: [] },
    { title: "Acknowledgments", number: "", level: 2, file: "main.typ", line: 13, labels: ["sec:ack"] },
  ]);
  expect(outline.nodes[0].ranges["main.typ"]).toEqual([[7, 11]]);
  expect(outline.nodes[2].ranges["chapters/method.typ"]).toEqual([[1, 4]]);
});

it("extracts Typst bibliographies, citations, citing/uncited sentences and excludes internal labels and emails", () => {
  const files: Record<string, string> = {
    "main.typ": [
      "#import \"@preview/clean:0.1.0\": paper",
      "#import \"template.typ\": setup",
      "#set page(paper: \"a4\", margin: 1in)",
      "= Introduction <sec:intro>",
      "Contact alice@example.com for data. See @sec:intro and @fig:arch for context.",
      "Prior studies confirm this scaling law @smith2020[p. 4].",
      "#cite(<jones2021>, form: \"prose\") introduced an alternative formulation.",
      "This claim about long-horizon convergence has enough words to need a citation.",
      "// @commented_out should not be parsed.",
      "`@raw_code` should not be parsed either.",
      "Also check missing @missing2025 and CJK citation 已有研究@smith2020。",
      "#figure([box], caption: [Overview]) <fig:arch>",
      "#include \"sections/eval.typ\"",
      "#bibliography(\"refs.bib\", style: \"ieee\")",
    ].join("\n"),
    "template.typ": "#let setup(body) = body\n",
    "sections/eval.typ": [
      "= Evaluation <sec:eval>",
      "Our baseline matches previous benchmarks @jones2021#footnote[Confirmed in @smith2020.].",
    ].join("\n"),
    "refs.bib": [
      "@article{smith2020,",
      "  title = {Scaling Laws in Practice},",
      "  author = {Smith, Alice},",
      "  year = {2020},",
      "}",
      "@inproceedings{jones2021,",
      "  title = {Alternative Formulations},",
      "  author = {Jones, Bob},",
      "  year = {2021},",
      "}",
      "@misc{unused2019,",
      "  title = {Unused Paper},",
      "  year = {2019},",
      "}",
    ].join("\n"),
  };
  const read = (f: string) => files[f] ?? null;
  const doc = { read, main: "main.typ", outline: buildOutline(read, "main.typ").nodes };

  expect(documentFiles(read, "main.typ")).toEqual({
    files: ["main.typ", "sections/eval.typ"],
    bibs: ["refs.bib"],
  });

  const report = bibliographyReport(doc);
  expect(report.bibs).toEqual(["refs.bib"]);
  expect(report.entries.map((e) => [e.key, e.cited.map((c) => `${c.file}:${c.line} (${c.section})`)])).toEqual([
    [
      "smith2020",
      [
        "main.typ:6 (Introduction)",
        "main.typ:11 (Introduction)",
        "sections/eval.typ:2 (Evaluation)",
      ],
    ],
    [
      "jones2021",
      [
        "main.typ:7 (Introduction)",
        "sections/eval.typ:2 (Evaluation)",
      ],
    ],
    ["unused2019", []],
  ]);
  // Internal labels (@sec:intro, @fig:arch), email, @preview, comments and raw code are NOT missing citations.
  expect(report.missing.map((m) => [m.key, m.file, m.line, m.section])).toEqual([
    ["missing2025", "main.typ", 11, "Introduction"],
  ]);

  const citing = citingSentences(doc);
  expect(citing.map((s) => ({ keys: s.keys, section: s.section, sentence: s.sentence }))).toEqual([
    { keys: ["smith2020"], section: "Introduction", sentence: "Prior studies confirm this scaling law [smith2020, p. 4]." },
    { keys: ["jones2021"], section: "Introduction", sentence: "[jones2021] introduced an alternative formulation." },
    { keys: ["missing2025", "smith2020"], section: "Introduction", sentence: "Also check missing [missing2025] and CJK citation 已有研究[smith2020]。" },
    { keys: ["jones2021"], section: "Evaluation", sentence: "Our baseline matches previous benchmarks [jones2021]." },
    { keys: ["smith2020"], section: "Evaluation", sentence: "Confirmed in [smith2020]." },
  ]);

  const uncited = uncitedSentences(doc);
  expect(uncited.some((s) => s.sentence.includes("long-horizon convergence") && s.section === "Introduction")).toBe(true);
  expect(uncited.some((s) => s.sentence.includes("set page"))).toBe(false);

  // Standalone citations() call respects per-file labels.
  expect(citations("= A <sec:a>\nSee @sec:a and @ref1.\n", "paper.typ")).toEqual([
    { key: "ref1", file: "paper.typ", line: 2 },
  ]);
});

it("parses Hayagriva YAML bibliographies and supports Typst bibliography(..., full: true)", () => {
  const yml = [
    "# Hayagriva sample",
    "vaswani2017:",
    "  type: article",
    "  title: \"Attention Is All You Need\"",
    "  author:",
    "    - Vaswani, Ashish",
    "    - name: Shazeer",
    "      given-name: Noam",
    "  date: 2017-06-12",
    "  serial-number:",
    "    doi: 10.48550/arXiv.1706.03762",
    "    arxiv: 1706.03762",
    "  parent:",
    "    type: proceedings",
    "    title: NeurIPS",
  ].join("\n");
  const parsed = parseHayagriva(yml);
  expect(parsed).toHaveLength(1);
  expect(parsed[0].key).toBe("vaswani2017");
  expect(parsed[0].type).toBe("article");
  expect(parsed[0].lines).toEqual([2, 15]);
  const map = Object.fromEntries(parsed[0].fields.map((f) => [f.name, f.value]));
  expect(map).toMatchObject({
    title: "Attention Is All You Need",
    author: "Vaswani, Ashish and Noam Shazeer",
    year: "2017",
    doi: "10.48550/arXiv.1706.03762",
    eprint: "1706.03762",
    archiveprefix: "arXiv",
    booktitle: "NeurIPS",
  });

  const files: Record<string, string> = {
    "main.typ": "= Intro\nSee @vaswani2017.\n#bibliography(\"refs.yml\", full: true)\n",
    "refs.yml": yml,
  };
  const read = (f: string) => files[f] ?? null;
  const report = bibliographyReport({ read, main: "main.typ", outline: buildOutline(read, "main.typ").nodes });
  expect(report.all_cited).toBe(true);
  expect(report.entries).toHaveLength(1);
  expect(report.entries[0].cited).toHaveLength(1);
  expect(report.missing).toEqual([]);
});

it("does not strip % as a comment in Typst prose during typesetWords comparison", () => {
  expect(typesetWords("Accuracy rose by 5% to 92%.", "typst")).not.toEqual(
    typesetWords("Accuracy rose by 5% to 98%.", "typst"),
  );
  // LaTeX behavior stays unchanged.
  expect(typesetWords("Accuracy rose by 5% old comment", "latex")).toEqual(
    typesetWords("Accuracy rose by 5% new comment", "latex"),
  );
});

it("tracks Typst bibliography changes and newly missing citations in referenceChanges", () => {
  const oldFiles: Record<string, string> = {
    "main.typ": "= Intro\nExisting work @a.\n#bibliography(\"refs.bib\")\n",
    "refs.bib": "@article{a, title={Alpha}, year={2020}}\n",
  };
  const newFiles: Record<string, string> = {
    "main.typ": "= Intro\nExisting work @a, @b, and @nope.\n#bibliography(\"refs.bib\")\n",
    "refs.bib": "@article{a, title={Alpha}, year={2020}}\n@article{b, title={Beta}, year={2024}}\n",
  };
  const oldRead = (f: string) => oldFiles[f] ?? null;
  const newRead = (f: string) => newFiles[f] ?? null;
  const oldDoc = { read: oldRead, main: "main.typ", outline: buildOutline(oldRead, "main.typ").nodes };
  const newDoc = { read: newRead, main: "main.typ", outline: buildOutline(newRead, "main.typ").nodes };
  const refs = referenceChanges(
    [
      {
        id: "u1", file: "main.typ", kind: "text", status: "modified",
        old_start: 2, old_end: 2, new_start: 2, new_end: 2,
        old_text: "Existing work @a.\n", new_text: "Existing work @a, @b, and @nope.\n",
        ops: [["replace", 1, 2, 1, 2]], whole_file: false, truncated: false,
      },
      {
        id: "u2", file: "refs.bib", kind: "text", status: "modified",
        old_start: 2, old_end: 1, new_start: 2, new_end: 2,
        old_text: "", new_text: "@article{b, title={Beta}, year={2024}}\n",
        ops: [["insert", 1, 1, 1, 2]], whole_file: false, truncated: false,
      },
    ],
    oldDoc,
    newDoc,
  );
  expect(refs?.entries.map((e) => [e.key, e.status, e.cited.map((c) => c.section)])).toEqual([
    ["b", "added", ["Intro"]],
  ]);
  expect(refs?.missing).toEqual([
    { key: "nope", file: "main.typ", line: 2, unit: "u1", section: "Intro" },
  ]);
});

it("handles review edge cases: bracketed @cite, multiple inline math spans, half-open intervals, Hayagriva subkeys, and traversal guards", () => {
  const files: Record<string, string> = {
    "paper/main.typ": [
      "#set bibliography(full: true)",
      "#show <custom-rule>: set text(red)",
      "#show regex(\"foo$\"): strong",
      "#show: template.with(\n  authors: (\"Alice\", \"Bob\"),\n)",
      "= Intro: <sec:intro>",
      "We sample $t in (0, 1]$ on a (5\") screen and compute $a$ and $b$ following #emph[@smith:2020].",
      "$",
      "  x",
      "  = y + z",
      "$",
      "A short claim#footnote[@smith:2020]. This following sentence has enough words to remain uncited without a leading bracket.",
      "#cite(form: \"prose\", <smith:2020>, supplement: [Case a)]) confirms it.",
      "#include \"/chapters/sub.typ\"",
      "#include \"/../../etc/passwd\"",
      "#bibliography(style: \"ieee\", \"refs.yml\")",
    ].join("\n"),
    "paper/chapters/sub.typ": [
      "#heading(",
      "  level: 2,",
      "  [Nested #emph[Sub] Title],",
      ") <sec:sub>",
      "See @sec:intro and @sec:sub and @custom-rule.",
    ].join("\n"),
    "paper/refs.yml": [
      "smith:2020:",
      "  type: article",
      "  title: \"Issue #5\" # trailing comment",
      "  author: [\"Smith, Alice\", \"Jones, Bob\"]",
      "  date: 2020-05-01",
      "  url:",
      "    value: https://example.com",
      "    date: 2026-03-15",
      "  parent:",
      "    - type: proceedings",
      "      title: ICML",
      "doe2021:",
      "  type: report",
      "  title: Single Author Mapping",
      "  author:",
      "    name: Doe",
      "    given-name: Jane",
      "  date: 2021",
    ].join("\n"),
  };
  const read = (f: string) => files[f] ?? null;
  const outline = buildOutline(read, "paper/main.typ");
  // Half-open interval $(0, 1]$, quote (5"), and multiline math `= y + z` do not break outline.
  expect(outline.nodes.map((n) => [n.title, n.level, n.labels])).toEqual([
    ["Intro:", 2, ["sec:intro"]],
    ["Nested Sub Title", 3, ["sec:sub"]],
  ]);

  const doc = { read, main: "paper/main.typ", outline: outline.nodes };
  expect(documentFiles(read, "paper/main.typ")).toEqual({
    files: ["paper/main.typ", "paper/chapters/sub.typ"],
    bibs: ["paper/refs.yml"],
  });

  const report = bibliographyReport(doc);
  expect(report.all_cited).toBe(true);
  const smith = report.entries.find((e) => e.key === "smith:2020")!;
  expect(smith).toBeTruthy();
  const smithFields = Object.fromEntries(smith.fields.map((f) => [f.name, f.value]));
  expect(smithFields).toMatchObject({
    title: "Issue #5",
    author: "Smith, Alice and Jones, Bob",
    date: "2020-05-01",
    year: "2020",
    url: "https://example.com",
    booktitle: "ICML",
  });
  // `@smith:2020` inside `#emph[@smith:2020]`, `#footnote[@smith:2020]`, and `#cite(form: "prose", <smith:2020>, supplement: [Case a)])`.
  expect(smith.cited).toHaveLength(3);
  const doe = report.entries.find((e) => e.key === "doe2021")!;
  expect(Object.fromEntries(doe.fields.map((f) => [f.name, f.value])).author).toBe("Jane Doe");
  // `@sec:intro` (heading ending with `:`) and `@sec:sub` are internal labels; `@custom-rule` (`#show <custom-rule>:`) is NOT a label def.
  expect(report.missing.map((m) => m.key)).toEqual(["custom-rule"]);

  const citing = citingSentences(doc);
  expect(citing[0].sentence).toBe("We sample t in (0, 1] on a (5\") screen and compute a and b following [smith:2020].");
  expect(citing[2].sentence).toBe("[smith:2020, Case a)] confirms it.");

  const uncited = uncitedSentences(doc);
  const afterFootnote = uncited.find((s) => s.sentence.includes("without a leading bracket"));
  expect(afterFootnote?.sentence.startsWith("This following")).toBe(true);
  expect(uncited.some((s) => s.sentence.includes("Alice"))).toBe(false);
});

it("handles Astra review findings: bounded heading levels, source_dir priority, code strings, Unicode keys, flow/folded Hayagriva, post-include sections, outlined:false numbering, and YAML entry grouping", () => {
  // 1. Bounded heading level & numbering default + outlined:false counter step.
  const numberedFiles: Record<string, string> = {
    "main.typ": [
      "#set heading(numbering: \"1.\")",
      "= First",
      "#heading(outlined: false)[Hidden Numbered]",
      "#heading(level: 999999999999)[Clamped Deep]",
      "= Last",
      "#include \"sub.typ\"",
      "Back in main after include, citing @étude and @café.",
      "#bibliography(\"refs.yml\")",
    ].join("\n"),
    "sub.typ": "== Methods\nDetails.\n",
    "refs.yml": [
      "étude: {type: book, title: Study, date: 2020}",
      "café:",
      "  type: article",
      "  title: >",
      "    Folded",
      "    Title",
      "  date: 2021",
    ].join("\n"),
  };
  const readN = (f: string) => numberedFiles[f] ?? null;
  const outN = buildOutline(readN, "main.typ");
  // `Hidden Numbered` advances counter to 2 even though omitted from outline, so `Last` is 3!
  expect(outN.nodes.map((n) => [n.number, n.title, n.level])).toEqual([
    ["1", "First", 2],
    ["2.0.0.0.0.0.0.0.0.1", "Clamped Deep", 11],
    ["3", "Last", 2],
    ["3.1", "Methods", 3],
  ]);
  const repN = bibliographyReport({ read: readN, main: "main.typ", outline: outN.nodes });
  expect(repN.missing).toEqual([]);
  expect(repN.entries.map((e) => [e.key, Object.fromEntries(e.fields.map((f) => [f.name, f.value])).title, e.cited.map((c) => c.section)])).toEqual([
    ["étude", "Study", ["3.1 Methods"]],
    ["café", "Folded Title", ["3.1 Methods"]],
  ]);

  // 2. sourceDir root priority: paper/refs.yml wins over repo-root refs.yml.
  const multiPaper: Record<string, string> = {
    "refs.yml": "wrong: {type: misc, title: Wrong Root}\n",
    "paper/refs.yml": "right: {type: misc, title: Right Paper}\n",
    "paper/main.typ": "= Intro\nSee @right.\n#bibliography(\"/refs.yml\")\n",
  };
  expect(documentFiles((f) => multiPaper[f] ?? null, "paper/main.typ", "paper").bibs).toEqual(["paper/refs.yml"]);
  expect(documentFiles((f) => multiPaper[f] ?? null, "paper/main.typ").bibs).toEqual(["paper/refs.yml"]);

  // 3. Code-mode strings with `@ghost` and `/*` do not create false citations or hide real ones;
  //    multiline `#cite(supplement: [real], <real>)` anchors to `<real>`'s line, not supplement's.
  const codeStrDoc: Record<string, string> = {
    "main.typ": [
      "#let person = \"@ghost\"",
      "#let delimiter = \"/*\"",
      "See @real here.",
      "#cite(",
      "  supplement: [real],",
      "  form: \"prose\",",
      "  <real>,",
      ")",
      "#bibliography(\"refs.bib\")",
    ].join("\n"),
    "refs.bib": "@article{real, title={Real Work}, year={2024}}\n",
  };
  const repCode = bibliographyReport({
    read: (f) => codeStrDoc[f] ?? null,
    main: "main.typ",
    outline: buildOutline((f) => codeStrDoc[f] ?? null, "main.typ").nodes,
  });
  expect(repCode.missing).toEqual([]);
  expect(repCode.entries[0].cited.map((c) => c.line)).toEqual([3, 7]);

  // 4. Hayagriva YAML edits to two fields of one entry group into a single atomic unit.
  const oldYml = Buffer.from("smith2020:\n  type: article\n  title: Old Title\n  author: Alice Smith\n  date: 2020\n");
  const newYml = Buffer.from("smith2020:\n  type: article\n  title: New Title\n  author: Alice Smith\n  date: 2024\n");
  const yamlUnits = unitsOf(["refs.yml"], { "refs.yml": oldYml }, { "refs.yml": newYml }, () => false);
  expect(yamlUnits).toHaveLength(1);
});

it("handles Astra re-review findings: symlinked build root, Typst root containment, #\"/*\" & #if code strings, numbering scope isolation, multiline flow YAML, strict YAML detection, and section-scoped Typst tasks", async () => {
  // 1. Typst root containment rejects `../refs.yml` and `/../refs.yml` escaping `source_dir: "paper"`.
  const escaped: Record<string, string> = {
    "refs.yml": "leaked: {type: book, title: Outside}\n",
    "paper/main.typ": "#bibliography(\"../refs.yml\")\n#bibliography(\"/../refs.yml\")\n",
  };
  expect(documentFiles((f) => escaped[f] ?? null, "paper/main.typ", "paper").bibs).toEqual([]);

  // 2. Direct string `#"/*"` does not blank subsequent citations, and `#if true { "@ghost" }` is not a citation.
  const scanFiles: Record<string, string> = {
    "main.typ": [
      "#\"/*\"",
      "#if true { \"@ghost\" }",
      "See @real.",
      "#bibliography(\"refs.yml\")",
    ].join("\n"),
    "refs.yml": "real: {type: book,\n  title: Study, date: 2020}\n",
  };
  const scanRead = (f: string) => scanFiles[f] ?? null;
  const scanRep = bibliographyReport({
    read: scanRead,
    main: "main.typ",
    outline: buildOutline(scanRead, "main.typ").nodes,
  });
  expect(scanRep.bibs).toEqual(["refs.yml"]);
  expect(scanRep.missing).toEqual([]);
  expect(scanRep.entries.map((e) => [e.key, e.lines, e.cited.map((c) => c.line)])).toEqual([
    ["real", [1, 2], [3]],
  ]);

  // 3. Heading numbering does not leak from an unused imported function or from an `#include`d file.
  const scopeFiles: Record<string, string> = {
    "main.typ": [
      "#import \"unused.typ\": helper",
      "= Main One",
      "#include \"sub.typ\"",
      "= Main Two",
    ].join("\n"),
    "unused.typ": "#let helper(body) = { set heading(numbering: \"1.\"); body }\n",
    "sub.typ": "#set heading(numbering: \"1.\")\n== Sub Numbered\n",
  };
  const scopeOut = buildOutline((f) => scopeFiles[f] ?? null, "main.typ");
  expect(scopeOut.nodes.map((n) => [n.title, n.number])).toEqual([
    ["Main One", ""],
    ["Sub Numbered", "0.1"],
    ["Main Two", ""],
  ]);

  // 4. Generic YAML config (`site.yml`) is not classified as Hayagriva.
  expect(isHayagrivaText("site:\n  title: Documentation\n  theme: dark\n")).toBe(false);

  // 5. Section-scoped review tasks can select Typst headings in a real Git repo,
  //    and Build.read works under a symlinked build root while blocking escaping symlinks.
  const { root } = repository({
    "main.typ": "= Intro\nOpening.\n#include \"sections/method.typ\"\n",
    "sections/method.typ": "= Method <sec:method>\nDetails.\n",
  });
  const app = new App(root);
  app.url = "http://127.0.0.1:9";
  try {
    const task = app.tasks.create("typst-scoped", "Typst scoped", ["Method"]);
    expect(task.scope.sections.map((s) => s.title)).toEqual(["Method"]);
    expect(task.scope.paths).toEqual(["sections/method.typ"]);
  } finally {
    await app.close();
  }
  if (typst) {
    const { root: bRoot, repo: bRepo } = repository({ "main.typ": "= Symlink Root\nHello.\n" });
    const built = await new Builder(loadProject(bRoot), bRepo).build("HEAD");
    const linkDir = path.join(path.dirname(built.root), "symlink-root");
    fs.symlinkSync(built.root, linkDir);
    const { Build } = await import("../../src/render/locate.ts");
    const b = new Build({ ...built, root: linkDir }, "main.typ", "");
    try {
      expect(b.read("main.typ")).toContain("= Symlink Root");
      expect(b.outline.map((n) => n.title)).toEqual(["Symlink Root"]);
    } finally {
      b.close();
    }
  }
});

it("handles Astra final verification findings: prose bibliography calls, inline #if closing, inactive #let/multiline-string headings, flow YAML comments, and explicit type: misc", () => {
  // 1. Ordinary prose (in main or imported `.typ` modules) and escaped `\#bibliography(...)` are ignored;
  //    executable `#bibliography(...)` and code-mode `bibliography(...)` inside template code blocks still work.
  const proseBib: Record<string, string> = {
    "main.typ": [
      "#import \"lib.typ\": thing",
      "The example is bibliography(\"site.yml\").",
      "Escaped \\#bibliography(\"site.yml\") is also text.",
      "#show: tpl.with(bibliography: bibliography(\"refs.yml\"))",
    ].join("\n"),
    "lib.typ": [
      "#let thing = 1",
      "The example is bibliography(\"site.yml\").",
    ].join("\n"),
    "site.yml": "site:\n  title: Docs\n",
    "refs.yml": "k: {type: misc, title: Title}\n",
  };
  expect(documentFiles((f) => proseBib[f] ?? null, "main.typ").bibs).toEqual(["refs.yml"]);

  // 2. `#if true [Yes.] See "@real".` and `#if { true } { "@ghost" } See "@real".` handle condition vs body blocks cleanly.
  const ctrlFiles: Record<string, string> = {
    "main.typ": [
      "#if true [Yes.] See \"@real\".",
      "#if true { \"@ghost\" }",
      "#if { true } { \"@ghost\" } See \"@real\".",
      "#if [a] == [a] { \"@ghost\" } else { \"@ghost2\" } See \"@real\".",
      "#let 条件 = true",
      "#if 条件 { \"@ghost\" } See \"@real\".",
      "#let ℘ = true",
      "#if ℘ { \"@ghost\" } See \"@real\".",
      "#col·lega(\"@ghost\")",
      "#box([#set text(red)]) Also \"@real\".",
      "#bibliography(\"refs.yml\")",
    ].join("\n"),
    "refs.yml": [
      "real: {type: book, # inline comment",
      "  title: \"Part one",
      "  #2 edition\", date: 2024}",
    ].join("\n"),
  };
  const ctrlRead = (f: string) => ctrlFiles[f] ?? null;
  const ctrlRep = bibliographyReport({
    read: ctrlRead,
    main: "main.typ",
    outline: buildOutline(ctrlRead, "main.typ").nodes,
  });
  expect(ctrlRep.missing).toEqual([]);
  expect(ctrlRep.entries.map((e) => [e.key, Object.fromEntries(e.fields.map((f) => [f.name, f.value])).title, e.cited.map((c) => c.line)])).toEqual([
    ["real", "Part one #2 edition", [1, 3, 4, 6, 8, 10]],
  ]);

  // 3. Unused `#let` template body (including nested `#let` inside it) and multiline code strings never activate numbering or create headings.
  const inactiveFiles: Record<string, string> = {
    "main.typ": [
      "#let tpl(body) = [",
      "#set heading(numbering: \"1.\")",
      "#let x = 1",
      "#body",
      "]",
      "#let sample = \"",
      "= Ghost",
      "\"",
      "= Plain",
    ].join("\n"),
  };
  const inactiveOut = buildOutline((f) => inactiveFiles[f] ?? null, "main.typ");
  expect(inactiveOut.nodes.map((n) => [n.title, n.number])).toEqual([["Plain", ""]]);

  // 4. Explicit `type: misc` Hayagriva entries pass `isHayagrivaText` and group atomically in review diffs.
  expect(isHayagrivaText("k: {type: misc, title: Title}\n")).toBe(true);
  const oldMisc = Buffer.from("k:\n  type: misc\n  title: Old\n  date: 2020\n");
  const newMisc = Buffer.from("k:\n  type: misc\n  title: New\n  date: 2024\n");
  expect(unitsOf(["refs.yml"], { "refs.yml": oldMisc }, { "refs.yml": newMisc }, () => false)).toHaveLength(1);

  // 5. UTF-8 BOM on line 1 does not break Hayagriva entry parsing or atomic grouping.
  const oldBomYml = Buffer.from("\uFEFFk:\n  type: misc\n  title: Old\n  date: 2020\n");
  const newBomYml = Buffer.from("\uFEFFk:\n  type: misc\n  title: New\n  date: 2024\n");
  expect(isHayagrivaText(oldBomYml.toString("utf8"))).toBe(true);
  expect(parseHayagriva(oldBomYml.toString("utf8"))).toHaveLength(1);
  expect(unitsOf(["refs.yml"], { "refs.yml": oldBomYml }, { "refs.yml": newBomYml }, () => false)).toHaveLength(1);
});

it("balances nested brackets and math intervals in Typst markup content blocks and detects code-mode include statements", () => {
  const files: Record<string, string> = {
    "main.typ": [
      "#figure(rect(), caption: [Accuracy [%] at https://example.com])",
      "#figure(rect(), caption: [See #emph[fast] mode (5\" screen)])",
      "#figure(rect(), caption: [Interval $[0, 1)$ and $(0, 1]$ stay balanced])",
      "#let note = [",
      "  See [1] and $x in [0, 1)$",
      "  = Internal Heading",
      "]",
      "= Results <sec:results>",
      "Confirmed by @smith2020.",
      "#{ include \"chapters/extra.typ\" }",
      "#if true { include(\"chapters/cond.typ\") }",
      "We include \"chapters/prose.typ\" in our discussion.",
      "```typ",
      "#include \"chapters/raw.typ\"",
      "```",
      "#bibliography(\"refs.bib\")",
    ].join("\n"),
    "chapters/extra.typ": "= Extra\nMore results.\n",
    "chapters/cond.typ": "= Conditional\nConditional results.\n",
    "refs.bib": "@article{smith2020, title={Fast Mode}, author={Smith, A.}, year={2020}}\n",
  };
  const read = (f: string) => files[f] ?? null;

  expect(typstIncludes(files["main.typ"])).toEqual(["chapters/extra.typ", "chapters/cond.typ"]);
  expect(documentFiles(read, "main.typ")).toEqual({
    files: ["main.typ", "chapters/extra.typ", "chapters/cond.typ"],
    bibs: ["refs.bib"],
  });

  const outline = buildOutline(read, "main.typ");
  expect(outline.nodes.map((n) => n.title)).toEqual(["Results", "Extra", "Conditional"]);

  const report = bibliographyReport({ read, main: "main.typ", outline: outline.nodes });
  expect(report.bibs).toEqual(["refs.bib"]);
  expect(report.entries.map((e) => [e.key, e.cited.length])).toEqual([["smith2020", 1]]);
});

it("preserves Typst TextMap tokens after /* in raw code or strings, resolves /... includes via rootDir, and does not skip % lines in Typst locate", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "papilot-textmap-"));
  folders.push(base);
  const srcRoot = path.join(base, "src");
  const mainFile = path.join(srcRoot, "paper", "main.typ");
  const chapterFile = path.join(srcRoot, "chapters", "method.typ");
  fs.mkdirSync(path.dirname(mainFile), { recursive: true });
  fs.mkdirSync(path.dirname(chapterFile), { recursive: true });

  fs.writeFileSync(mainFile, [
    "= Intro",
    "```sh",
    "rm -rf build/*",
    "```",
    "Inline `/*` glob and #let pat = \"/*\" stay balanced.",
    "/* outer /* inner */ still commented */",
    "Visible paragraph after comments.",
    "#include \"/chapters/method.typ\"",
    "Closing conclusion line.",
  ].join("\n"));
  fs.writeFileSync(chapterFile, "= Method\nIncluded chapter body.\n");

  const toks = sourceTokens(
    [
      { file: mainFile, format: "typst" },
      { file: chapterFile, format: "typst" },
    ],
    srcRoot,
  );
  const words = toks.map((t) => t.text);
  // Commented words are stripped; words after raw `/*`, inline `/*`, string `"/*"`, and nested `/* */` remain.
  expect(words).not.toContain("outer");
  expect(words).not.toContain("commented");
  const visibleIdx = words.indexOf("visible");
  const includedIdx = words.indexOf("included");
  const closingIdx = words.indexOf("closing");
  expect(visibleIdx).toBeGreaterThan(-1);
  expect(includedIdx).toBeGreaterThan(visibleIdx);
  expect(closingIdx).toBeGreaterThan(includedIdx);
  expect(toks[visibleIdx]).toEqual({ text: "visible", input: 0, line: 7 });
  expect(toks[includedIdx]).toEqual({ text: "included", input: 1, line: 2 });

  // Locator.locate must not skip `%`-prefixed lines in Typst (only in LaTeX), while skipping `//` comments in Typst.
  const typFile = path.join(base, "percent.typ");
  const texFile = path.join(base, "percent.tex");
  fs.writeFileSync(typFile, "% gain over baseline\n// typst comment\n");
  fs.writeFileSync(texFile, "% latex comment\nReal latex line\n");
  const lookedUp: number[] = [];
  const fakePage = {
    height: 800,
    width: 600,
    blocks: [],
    lineRulers: new Set(),
    column: () => 0,
    columnBounds: () => [50, 550] as [number, number],
    label: "1",
  };
  const fakeBuild = {
    path: (name: string) => path.join(base, name),
    slides: false,
    document: { length: 1, page: () => fakePage },
    margins: { body: () => [50, 750] as [number, number] },
  };
  const locator = new Locator(fakeBuild as any);
  (locator as any).lookup = (_file: string, line: number) => {
    lookedUp.push(line);
    return [[0, 100, 112, 60, 200]];
  };

  lookedUp.length = 0;
  locator.locate("percent.typ", 1, 2);
  expect(lookedUp).toEqual([1]);

  lookedUp.length = 0;
  locator.locate("percent.tex", 1, 2);
  expect(lookedUp).toEqual([2]);
});
