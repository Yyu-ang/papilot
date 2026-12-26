import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isPreviewMode, draftSource, applyDraftToSource, readPreviewMode, writePreviewMode } from "../../src/core/preview-mode.ts";

describe("preview modes", () => {
  it("recognises the three modes", () => {
    expect(isPreviewMode("standard")).toBe(true);
    expect(isPreviewMode("fast")).toBe(true);
    expect(isPreviewMode("adaptive")).toBe(true);
    expect(isPreviewMode("other")).toBe(false);
    expect(isPreviewMode(null)).toBe(false);
  });

  it.each([
    "\\documentclass{article}\n\\usepackage{graphicx}",
    "\\documentclass[\n12pt]{article}",
    "\\documentclass% options\r\n[12pt]\r\n{article}\\usepackage{graphicx}",
  ])("passes options before the complete class declaration: %s", source => {
    const newline = source.includes("\r\n") ? "\r\n" : "\n";
    const prefix = "\uFEFF% !TeX program = xelatex" + newline;
    expect(draftSource(prefix + source)).toBe(prefix + "\\PassOptionsToPackage{draft}{graphicx}" + source);
  });

  it("ignores commented draft options and preserves source line numbers", () => {
    const source = "% \\usepackage[draft]{graphicx}\n\\documentclass{article}\n\\usepackage{graphicx}\nBODY";
    const drafted = draftSource(source);
    expect(drafted).toContain("\\PassOptionsToPackage{draft}{graphicx}\\documentclass");
    expect(drafted.split("\n").indexOf("BODY")).toBe(3);
    expect(draftSource(drafted)).toBe(drafted);
  });

  it("ignores commented declarations and longer commands", () => {
    const source = "% \\documentclass{article}\n\\documentclasshook{}";
    expect(draftSource(source)).toBe(source);
  });

  it("is idempotent", () => {
    const source = "\\documentclass{article}\n\\usepackage{graphicx}\n";
    const once = draftSource(source);
    expect(draftSource(once)).toBe(once);
  });

  it("leaves sources that already request draft unchanged", () => {
    const source = "\\documentclass{article}\n\\usepackage[draft]{graphicx}\n";
    expect(draftSource(source)).toBe(source);
  });

  it("leaves sources without a \\documentclass unchanged", () => {
    const source = "\\section{A}\n\\includegraphics{fig}\n";
    expect(draftSource(source)).toBe(source);
  });

  it("applies the transform to every .tex file in a folder", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "draft-"));
    const nested = path.join(dir, "chapters");
    fs.mkdirSync(nested);
    const main = path.join(dir, "main.tex");
    const chapter = path.join(nested, "one.tex");
    fs.writeFileSync(main, "\\documentclass{article}\n\\includegraphics{fig}\n");
    fs.writeFileSync(chapter, "\\documentclass{article}\n\\includegraphics{fig}\n");
    await applyDraftToSource(dir);
    expect(fs.readFileSync(main, "utf8")).toContain("\\PassOptionsToPackage{draft}{graphicx}");
    expect(fs.readFileSync(chapter, "utf8")).toContain("\\PassOptionsToPackage{draft}{graphicx}");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("stores the installation's preview mode in the data directory, standard by default", () => {
    const previous = process.env.PAPILOT_DATA;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "preview-mode-data-"));
    try {
      process.env.PAPILOT_DATA = dir;
      expect(readPreviewMode()).toBe("standard");
      writePreviewMode("fast");
      expect(readPreviewMode()).toBe("fast");
      fs.writeFileSync(path.join(dir, "preview-mode.json"), JSON.stringify({ mode: "unknown" }));
      expect(readPreviewMode()).toBe("standard");
      expect(() => writePreviewMode("unknown" as never)).toThrow(/preview mode/);
    } finally {
      if (previous === undefined) delete process.env.PAPILOT_DATA;
      else process.env.PAPILOT_DATA = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
