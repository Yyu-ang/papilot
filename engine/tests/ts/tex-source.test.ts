import { expect, it } from "vitest";
import { buildOutline } from "../../src/core/outline.ts";
import {
  bodyFiles,
  readingOrder,
  sourceInputs,
  structuralSource,
} from "../../src/core/tex-source.ts";

const noFile = () => null;

it.each([
  String.raw`\Verb[fontsize=\small]|\frame{example}|`,
  String.raw`\verb{\frame{`,
  String.raw`\lstinline[language={[LaTeX]TeX}]|\frame{example}|`,
  String.raw`\lstinline{example}`,
])("preserves real commands after inline code: %s", (literal) => {
  const text = `${literal} \\end{itemize} \\input{actual}`;
  const source = structuralSource(text);
  expect(source.length).toBe(text.length);
  expect(source).not.toContain("\\frame");
  expect(source).toContain("\\end{itemize}");
  expect(sourceInputs(source, "paper/main.tex", noFile)).toEqual([
    { file: "paper/actual.tex", line: 1, importDirs: [] },
  ]);
});

it("ignores literal commands while preserving source lines and offsets", () => {
  const text = String.raw`% \input{comment}
\verb|\frame{fake}| \lstinline[language=TeX]|\input{inline}|
\begin{verbatim}
\begin{frame}
\input{example}
\end{verbatim}
\begin{lstlisting}
\frame{example}
\end{lstlisting}
Text. \input{actual}`;
  const source = structuralSource(text);
  expect(source.length).toBe(text.length);
  expect([...source.matchAll(/\n/g)].map((m) => m.index)).toEqual(
    [...text.matchAll(/\n/g)].map((m) => m.index),
  );
  expect(source).not.toContain("\\frame");
  expect(source).not.toContain("\\begin");
  expect(sourceInputs(source, "paper/main.tex", noFile)).toEqual([
    { file: "paper/actual.tex", line: 10, importDirs: [] },
  ]);
});

it("discovers inline and multiple inputs independently of headings, excluding preamble and examples", () => {
  const files: Record<string, string> = {
    "main.tex": String.raw`\input{preamble}
\begin{document} Prefix. \input{one}\input{two}
\verb|\input{example}|
\end{document}\input{after}`,
    "one.tex": "More text. \\input{two}",
    "two.tex": "\\input{one}",
    "preamble.tex": "Preamble.",
    "example.tex": "Example.",
    "after.tex": "After.",
  };
  expect(bodyFiles((file) => files[file], "main.tex")).toEqual([
    "main.tex",
    "one.tex",
    "two.tex",
  ]);
});

it("distinguishes escaped percent from a comment after a line break command", () => {
  const source =
    structuralSource(String.raw`\% visible \input{one} \\% \input{hidden}
\input{two}`);
  expect(sourceInputs(source, "main.tex", noFile).map((i) => i.file)).toEqual([
    "one.tex",
    "two.tex",
  ]);
});

it("discovers imported body files in the reading order and outline", () => {
  const main = "paper/main.tex",
    chapter = "paper/sections/body.tex",
    files: Record<string, string> = {
      [main]: String.raw`\begin{document}
Before.
% \import{sections}{ignored}
\import *{sections/}% comment between arguments
  {body}
After.
\end{document}`,
      [chapter]: "\\section{Imported section}\nBody text.",
    },
    read = (file: string) => files[file];
  expect(sourceInputs(structuralSource(files[main]), main, noFile)).toEqual([
    { file: chapter, line: 4, importDirs: ["paper/sections"] },
  ]);
  expect(bodyFiles(read, main)).toEqual([main, chapter]);
  const order = readingOrder(read, main);
  expect(order.at(main, 1)!).toBeLessThan(order.at(chapter, 1)!);
  expect(order.at(chapter, 1)!).toBeLessThan(order.at(main, 5)!);
  expect(order.broken(order.at(main, 1)!, order.at(main, 5)!)).toBe(false);
  expect(buildOutline(read, main).nodes).toMatchObject([
    { file: chapter, title: "Imported section" },
  ]);
});

it.each([true, false])("resolves inputs within an import before the document directory (shadow file %s)", (shadow) => {
  const main = "paper/main.tex",
    detail = "paper/sections/detail.tex",
    files: Record<string, string> = {
      [main]: "\\begin{document}\n\\import{sections}{body.tex}\n\\input{root-only}\n\\end{document}",
      "paper/sections/body.tex": "\\input{detail}\n",
      [detail]: "\\section{Imported detail}\nActual detail.\n",
      "paper/root-only.tex": "\\section{Root detail}\nRoot text.\n",
      "paper/sections/root-only.tex": "\\section{Wrong scope}\n",
      ...(shadow ? { "paper/detail.tex": "\\section{Wrong detail}\nShadow text.\n" } : {}),
    },
    read = (file: string) => files[file];
  expect(bodyFiles(read, main)).toEqual([main, "paper/root-only.tex", "paper/sections/body.tex", detail]);
  const order = readingOrder(read, main);
  expect(order.at(detail, 1)).not.toBeNull();
  expect(order.at("paper/detail.tex", 1)).toBeNull();
  expect(order.at(detail, 1)!).toBeLessThan(order.at("paper/root-only.tex", 1)!);
  expect(buildOutline(read, main).nodes.map(({ file, title }) => ({ file, title }))).toEqual([
    { file: detail, title: "Imported detail" },
    { file: "paper/root-only.tex", title: "Root detail" },
  ]);
});

it("tracks a shared input read under two different import directories", () => {
  const main = "main.tex",
    files: Record<string, string> = {
      [main]: "\\begin{document}\n\\import{one}{body}\n\\import{two}{body}\n\\end{document}",
      "one/body.tex": "\\input{shared}\n",
      "two/body.tex": "\\input{shared}\n",
      "shared.tex": "\\input{detail}\n",
      "one/detail.tex": "\\section{One}\nOne text.\n",
      "two/detail.tex": "\\section{Two}\nTwo text.\n",
    },
    read = (file: string) => files[file];
  expect(bodyFiles(read, main)).toEqual(Object.keys(files).sort());
  const order = readingOrder(read, main);
  expect([...order.files].sort()).toEqual(Object.keys(files).sort());
  expect(order.at("shared.tex", 0)).toBeNull();
  expect(order.at("one/detail.tex", 1)).not.toBeNull();
  expect(order.at("two/detail.tex", 1)).not.toBeNull();
  expect(buildOutline(read, main).nodes.map((node) => node.file)).toEqual(["one/detail.tex", "two/detail.tex"]);
});

it("ignores imports that do not resolve to a literal project path", () => {
  const source = String.raw`\import{\dynamic}{body}
\import{/absolute}{body}
\import{chapters}{/absolute.tex}
\import{../../outside}{body}
\import{}{local.tex}`;
  expect(sourceInputs(source, "paper/main.tex", noFile)).toEqual([
    { file: "paper/local.tex", line: 5, importDirs: ["paper"] },
  ]);
});

it("orders the body's lines through its inputs and finds forced page breaks", () => {
  const files: Record<string, string> = {
    "paper/main.tex": "\\documentclass{report}\n\\newcommand{\\x}{\\clearpage}\n\\begin{document}\nFront.\n\\include{chapters/one}\n\\include{chapters/two}\n\\end{document}\n",
    "paper/chapters/one.tex": "\\chapter{One}\nFirst.\n\\input{chapters/one-a}\nAfter the input.\n\\newpage\nNext page.\n",
    "paper/chapters/one-a.tex": "Section text.\n% \\clearpage\nMore text.\n",
    "paper/chapters/two.tex": "Second.\n",
  };
  const order = readingOrder((file) => files[file], "paper/main.tex"),
    at = (file: string, line: number) => order.at(`paper/${file}`, line)!;
  expect([...order.files].sort()).toEqual(Object.keys(files).sort());
  // The preamble is not body text, and a line that reads a file has no single place.
  expect(order.at("paper/main.tex", 1)).toBeNull();
  expect(order.at("paper/chapters/one.tex", 2)).toBeNull();
  const sequence = [at("main.tex", 3), at("chapters/one.tex", 1), at("chapters/one-a.tex", 0), at("chapters/one-a.tex", 2),
    at("chapters/one.tex", 3), at("chapters/one.tex", 5), at("chapters/two.tex", 0)];
  expect([...sequence].sort((a, b) => a - b)).toEqual(sequence);
  expect(order.broken(at("main.tex", 3), at("chapters/one.tex", 1))).toBe(true);
  // A commented page break does not count.
  expect(order.broken(at("chapters/one.tex", 1), at("chapters/one.tex", 3))).toBe(false);
  expect(order.broken(at("chapters/one.tex", 3), at("chapters/one.tex", 5))).toBe(true);
  expect(order.broken(at("chapters/one.tex", 5), at("chapters/two.tex", 0))).toBe(true);
});

it("counts only page breaks the layout forces", () => {
  const breaks = (main: string, body: string) => {
    const order = readingOrder((file) => (file === "main.tex" ? `${main}\n\\begin{document}\nBefore.\n${body}\nAfter.\n\\end{document}\n` : null), "main.tex");
    const opening = main.split("\n").length;
    return order.broken(order.at("main.tex", opening + 1)!, order.at("main.tex", opening + 3)!);
  };
  expect(breaks("\\documentclass{article}", "\\newpage")).toBe(true);
  // \newpage ends only a column in two columns, and an unknown class may have them.
  expect(breaks("\\documentclass[twocolumn]{article}", "\\newpage")).toBe(false);
  expect(breaks("\\documentclass{IEEEtran}", "\\newpage")).toBe(false);
  expect(breaks("\\documentclass{IEEEtran}", "\\clearpage")).toBe(true);
  expect(breaks("\\documentclass{report}", "\\chapter{Next}")).toBe(true);
  expect(breaks("\\documentclass{report}\n\\usepackage{titlesec}\n\\titleclass{\\chapter}{straight}", "\\chapter{Next}")).toBe(false);
  // A file read twice has no single place.
  const twice = readingOrder((file) => (file === "main.tex" ? "\\begin{document}\n\\input{a}\n\\input{a}\n\\end{document}\n" : "Text.\n"), "main.tex");
  expect(twice.at("a.tex", 0)).toBeNull();
});

it("follows \\begin{document} across wrapper entry files in bodyFiles, readingOrder, and buildOutline", () => {
  const files: Record<string, string> = {
      "cv/cv_zh.tex": String.raw`\def\CVLanguage{zh}\def\CVHuawei{on}\input{zh/cv.tex}`,
      "cv/zh/cv.tex": String.raw`\documentclass{article}
\input{glyphtounicode}
\input{zh/preamble}
\begin{document}
Intro.
\input{zh/section_one}
\newpage
\input{zh/section_two}
\end{document}
\input{zh/after}`,
      "cv/zh/preamble.tex": "\\newcommand{\\foo}{bar}\n",
      "cv/zh/section_one.tex": "\\section{First}\nAlpha with literal \\verb|\\end{document}| example.\n",
      "cv/zh/section_two.tex": "\\section{Second}\nBeta.\n",
      "cv/zh/after.tex": "\\section{Ignored}\nTrailing.\n",
    },
    read = (file: string) => files[file] ?? null;

  expect(bodyFiles(read, "cv/cv_zh.tex")).toEqual([
    "cv/zh/cv.tex",
    "cv/zh/section_one.tex",
    "cv/zh/section_two.tex",
  ]);

  const order = readingOrder(read, "cv/cv_zh.tex");
  expect([...order.files].sort()).toEqual([
    "cv/zh/cv.tex",
    "cv/zh/section_one.tex",
    "cv/zh/section_two.tex",
  ]);
  expect(order.at("cv/zh/cv.tex", 0)).toBeNull();
  expect(order.at("cv/zh/section_one.tex", 1)!).toBeLessThan(
    order.at("cv/zh/section_two.tex", 1)!,
  );
  expect(
    order.broken(
      order.at("cv/zh/section_one.tex", 1)!,
      order.at("cv/zh/section_two.tex", 1)!,
    ),
  ).toBe(true);

  const outline = buildOutline(read, "cv/cv_zh.tex");
  expect(outline.warnings).toEqual([]);
  expect(
    outline.nodes.map(({ file, number, title }) => ({ file, number, title })),
  ).toEqual([
    { file: "cv/zh/section_one.tex", number: "1", title: "First" },
    { file: "cv/zh/section_two.tex", number: "2", title: "Second" },
  ]);
});

it("includes a file in bodyFiles when read in both preamble and body, and marks its reading order unknown", () => {
  const files: Record<string, string> = {
      "main.tex": "\\input{shared}\n\\begin{document}\n\\input{ch1}\n\\clearpage\n\\input{shared}\n\\end{document}\n",
      "ch1.tex": "Chapter one.\n",
      "shared.tex": "Shared text.\n",
    },
    read = (file: string) => files[file] ?? null;
  expect(bodyFiles(read, "main.tex")).toEqual(["ch1.tex", "main.tex", "shared.tex"]);
  const order = readingOrder(read, "main.tex");
  expect(order.at("shared.tex", 0)).toBeNull();
  expect(order.at("ch1.tex", 0)).not.toBeNull();
});

it("does not stop at nested \\end{document} inside \\subfile or standalone inputs", () => {
  const files: Record<string, string> = {
      "paper/main.tex": String.raw`\documentclass{article}
\usepackage{subfiles}
\begin{document}
\subfile{ch1}
\subfile{ch2}
\end{document}`,
      "paper/ch1.tex": String.raw`\documentclass[main]{subfiles}
\begin{document}
\section{First}
One.
\end{document}`,
      "paper/ch2.tex": String.raw`\documentclass[main]{subfiles}
\begin{document}
\section{Second}
Two.
\end{document}`,
    },
    read = (file: string) => files[file] ?? null;

  expect(bodyFiles(read, "paper/main.tex")).toEqual([
    "paper/ch1.tex",
    "paper/ch2.tex",
    "paper/main.tex",
  ]);
  const order = readingOrder(read, "paper/main.tex");
  expect(order.at("paper/ch1.tex", 3)!).toBeLessThan(order.at("paper/ch2.tex", 3)!);
  expect(
    buildOutline(read, "paper/main.tex").nodes.map(({ file, title }) => ({ file, title })),
  ).toEqual([
    { file: "paper/ch1.tex", title: "First" },
    { file: "paper/ch2.tex", title: "Second" },
  ]);
});

it("marks a preamble-to-body \\input line unclear in readingOrder and warns when main is missing", () => {
  const files: Record<string, string> = {
      "main.tex": "\\def\\x{1}\\input{open}\nAfter.\n\\end{document}\n",
      "open.tex": "\\documentclass{article}\n\\begin{document}\nInside.\n",
    },
    read = (file: string) => files[file] ?? null;
  const order = readingOrder(read, "main.tex");
  expect(order.at("main.tex", 0)).toBeNull();
  expect(order.at("open.tex", 2)!).toBeLessThan(order.at("main.tex", 1)!);
  expect(buildOutline(() => null, "missing.tex").warnings).toEqual([
    "Input not found: missing.tex",
  ]);
});
