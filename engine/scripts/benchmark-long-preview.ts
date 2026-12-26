// From engine/: node --import tsx scripts/benchmark-long-preview.ts [pages] [rounds]
// Requires real latexmk and pdflatex. Each mode gets a fresh project and build cache.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PDFDocument } from "pdf-lib";
import { Builder } from "../src/core/build.ts";
import { loadProject } from "../src/core/config.ts";
import { Repo } from "../src/core/git.ts";
import { PREVIEW_MODES, type PreviewMode } from "../src/core/preview-mode.ts";
import { PdfDocument } from "../src/render/pdf.ts";
import { encodePng } from "../src/render/pdfium.ts";
import type { BuildInfo } from "../src/types.ts";

const pages = Number(process.argv[2] ?? 120), rounds = Number(process.argv[3] ?? 3);
for (const n of [pages, rounds]) assert(Number.isSafeInteger(n) && n > 0);
const base = fs.mkdtempSync(path.join(os.tmpdir(), "long-preview-"));
process.env.PAPILOT_DATA = path.join(base, "data");
for (const tool of ["latexmk", "pdflatex"])
  console.log(execFileSync(tool, ["--version"], { encoding: "utf8" }).split("\n")[0]);
console.log({ base, pages, rounds });

// Reproducible image-heavy manuscript. Each figure carries its own searchable
// label inside the graphic, so we can distinguish a placeholder from a final.
const assets = path.join(base, "assets");
fs.mkdirSync(assets);
let seed = 42;
for (let i = 1; i <= pages; i++) {
  const pdf = await PDFDocument.create();
  pdf.setCreationDate(new Date(0));
  pdf.setModificationDate(new Date(0));
  const page = pdf.addPage([384, 220]);
  const rgb = Buffer.alloc(384 * 192 * 3);
  for (let k = 0; k < rgb.length; k++)
    rgb[k] = (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 24;
  const image = await pdf.embedPng(encodePng(384, 192, rgb));
  page.drawImage(image, { x: 0, y: 28 });
  page.drawText("GRAPH" + i + "END", { x: 8, y: 5, size: 14 });
  fs.writeFileSync(path.join(assets, i + ".pdf"), await pdf.save());
}

function paper(edit: boolean) {
  const sections = Array.from({ length: pages }, (_, index) => {
    const i = index + 1;
    return String.raw`\section{Sample ${i}}\label{s${i}}
BODY${i}END. Last section: \ref{s${pages}}.
${"Each experiment compares independent samples using the same calibration and records the observed response. ".repeat(10)}
\[ E_{${i}} = \sum_{j=1}^{n} (x_j-\bar{x})^2 / n \]
\noindent\includegraphics[width=0.8\linewidth]{assets/${i}.pdf}\par
${i === pages ? (edit ? "TAILNEW" : "TAILOLD") : "\\clearpage"}`;
  });
  return ["\\documentclass{article}", "\\usepackage{graphicx}", "\\begin{document}", ...sections, "\\end{document}"].join("\n");
}

function verify(build: BuildInfo, draft: boolean, edit: boolean) {
  assert.equal(build.mode === "fast", draft);
  assert.equal(build.errors?.length ?? 0, 0);
  const pdf = new PdfDocument(build.pdf);
  try {
    assert.equal(pdf.length, pages);
    for (let i = 1; i <= pages; i++) {
      const text = pdf.page(i - 1).text().replace(/\s/g, "");
      assert(text.includes("BODY" + i + "END"), "body " + i);
      assert(text.includes("Lastsection:" + pages + "."), "reference " + i);
      assert.equal(text.includes("GRAPH" + i + "END"), !draft, "figure " + i);
      if (i === pages) assert(text.includes(edit ? "TAILNEW" : "TAILOLD"));
    }
  } finally {
    pdf.close();
  }
}

async function run(mode: PreviewMode, round: number) {
  const root = path.join(base, round + "-" + mode);
  fs.mkdirSync(root);
  fs.cpSync(assets, path.join(root, "assets"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q");
  const source = path.join(root, "main.tex");
  fs.writeFileSync(source, paper(false));
  git("add", "main.tex", "assets");
  const project = loadProject(root);
  assert.equal(project.compiler, "latexmk");
  assert.equal(project.engine, "pdflatex");
  const builder = new Builder(project, new Repo(root));
  let cold: BuildInfo | undefined;
  for (const phase of ["cold", "cached", "edit"]) {
    const edit = phase === "edit";
    if (edit) {
      fs.writeFileSync(source, paper(true));
      git("add", "main.tex");
    }
    const tree = git("write-tree");
    let final: Promise<BuildInfo> | undefined;
    const start = performance.now();
    const first = await builder.build(tree, ["full"], null, {
      mode, afterPreview: (_, pending) => { final = pending; },
    });
    const firstMs = Math.round(performance.now() - start);
    assert.equal(Boolean(final), mode === "adaptive");
    const full = final && await final;
    const finalMs = mode === "fast" ? null : Math.round(performance.now() - start);
    if (cold) assert.equal(first.key === cold.key, !edit);
    else cold = first;
    verify(first, mode !== "standard", edit);
    if (full) {
      assert.notEqual(first.key, full.key);
      assert.notEqual(first.pdf, full.pdf);
      verify(full, false, edit);
    }
    assert.equal(fs.readFileSync(source, "utf8"), paper(edit));
    console.log(JSON.stringify({ round, mode, phase, firstMs, finalMs, bytes: fs.statSync(first.pdf).size }));
  }
}

for (let round = 1; round <= rounds; round++)
  for (let i = 0; i < PREVIEW_MODES.length; i++)
    await run(PREVIEW_MODES[(round - 1 + i) % PREVIEW_MODES.length], round);
