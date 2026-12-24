import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pdfBytes } from "../pdf.ts";
import { PdfDocument } from "../../src/render/pdf.ts";
import { Strips } from "../../src/render/inline.ts";
import { cropSvg } from "../../src/render/svg.ts";
import { decodeLineChars, encodeTextLine, lineRect, lineText } from "../../src/text-lines.ts";
import { evictRenderedCache, fingerprint, rendered } from "../../src/core/carry.ts";
import type { App } from "../../src/server.ts";
import type { RenderedRound, TextGlyph } from "../../src/types.ts";

const folders: string[] = [];
function tempDir(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  folders.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of folders.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function assertNoDanglingRefs(svg: string) {
  const defined = new Set<string>();
  for (const m of svg.matchAll(/\bid="([^"]+)"/g)) defined.add(m[1]);
  const referenced = new Set<string>();
  for (const m of svg.matchAll(/(?:xlink:)?href="#([^"]+)"/g)) referenced.add(m[1]);
  for (const m of svg.matchAll(/url\(#([^)"]+)\)/g)) referenced.add(m[1]);
  const missing = [...referenced].filter((id) => !defined.has(id));
  expect(missing).toEqual([]);
}

describe("true SVG cropping", () => {
  it("prunes off-crop glyphs and defs on a real multi-paragraph paper page", () => {
    const pdfPath = path.resolve(import.meta.dirname, "../../../examples/papilot-paper/preview/main.pdf");
    const doc = new PdfDocument(pdfPath);
    const out = tempDir("papilot-svg-prune-");
    try {
      const pageIdx = 5;
      const page = doc.page(pageIdx);
      const fullSvg = doc.pageSvg(pageIdx);
      const fullBytes = Buffer.byteLength(fullSvg, "utf8");
      const fullUses = (fullSvg.match(/<use\b/g) ?? []).length;
      expect(fullUses).toBeGreaterThan(500);

      const strips = new Strips(out);
      const bands = 20;
      const step = page.height / bands;
      const written = [];
      for (let i = 0; i < bands; i++) {
        const s = strips.write(doc, pageIdx, i * step, (i + 1) * step);
        if (s) written.push(s);
      }
      expect(written.length).toBeGreaterThanOrEqual(15);

      let prunedBytes = 0;
      let prunedUses = 0;
      for (const s of written) {
        expect(s.src.endsWith(".svg")).toBe(true);
        const content = fs.readFileSync(path.join(out, s.src), "utf8");
        assertNoDanglingRefs(content);
        prunedBytes += Buffer.byteLength(content, "utf8");
        prunedUses += (content.match(/<use\b/g) ?? []).length;
      }

      const oldBytes = fullBytes * written.length;
      const oldUses = fullUses * written.length;
      expect(prunedBytes).toBeLessThan(oldBytes * 0.2);
      expect(prunedUses).toBeLessThan(oldUses * 0.1);
    } finally {
      doc.close();
    }
  });

  it("culls horizontally disjoint columns on two-column strips", () => {
    const svg = `<svg viewBox="0 0 600 800" width="600" height="800" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><use xlink:href="#g0" transform="translate(40 100)" fill="#000000"/><use xlink:href="#g1" transform="translate(340 100)" fill="#000000"/><defs id="outline-glyph"><path id="g0" d="M0,0 L12,0 L12,10 L0,10 Z"/><path id="g1" d="M0,0 L12,0 L12,10 L0,10 Z"/></defs></svg>`;
    const left = cropSvg(svg, [0, 80, 290, 140]);
    const right = cropSvg(svg, [310, 80, 600, 140]);
    expect(left).toContain("#g0");
    expect(left).not.toContain("#g1");
    expect(right).toContain("#g1");
    expect(right).not.toContain("#g0");
    assertNoDanglingRefs(left);
    assertNoDanglingRefs(right);
  });

  it("preserves hairlines, masks, patterns, chained clips, and drops off-crop images", () => {
    const svg = [
      `<svg viewBox="0 0 600 800" width="600" height="800" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">`,
      `<path d="M10,100 L500,100" fill="none" stroke="#000000" stroke-width="0.4"/>`,
      `<g mask="url(#m0)" clip-path="url(#c1)"><rect x="20" y="90" width="120" height="25" fill="url(#v0)"/></g>`,
      `<image transform="matrix(1 0 0 1 10 500)" xlink:href="data:image/png;base64,OFFCROP" width="300" height="200"/>`,
      `<defs id="mask"><filter id="fm0" filterUnits="userSpaceOnUse" x="0" y="0" width="600" height="800"><feColorMatrix type="luminanceToAlpha"/></filter><mask id="m0" maskUnits="userSpaceOnUse"><g filter="url(#fm0)"><rect x="0" y="0" width="600" height="800" fill="#ffffff"/></g></mask></defs>`,
      `<defs id="clip-path"><clipPath id="c0"><rect x="0" y="0" width="400" height="400"/></clipPath><clipPath id="c1" clip-path="url(#c0)"><rect x="10" y="80" width="200" height="50"/></clipPath></defs>`,
      `<defs id="gradient"><linearGradient id="n0" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="100" y2="0"><stop offset="0" stop-color="#000000"/></linearGradient></defs>`,
      `<defs id="shading-pattern"><pattern id="v0" patternUnits="userSpaceOnUse" width="100" height="100"><rect x="0" y="0" width="100" height="100" fill="url(#n0)"/></pattern></defs>`,
      `</svg>`,
    ].join("");
    const cropped = cropSvg(svg, [0, 85, 600, 120]);
    expect(cropped).toContain("M10,100 L500,100");
    expect(cropped).toContain(`id="m0"`);
    expect(cropped).toContain(`id="fm0"`);
    expect(cropped).toContain(`id="c0"`);
    expect(cropped).toContain(`id="c1"`);
    expect(cropped).toContain(`id="v0"`);
    expect(cropped).toContain(`id="n0"`);
    expect(cropped).not.toContain("OFFCROP");
    assertNoDanglingRefs(cropped);
  });

  it("handles high-miter acute strokes, deep PDF clip chains, deeply nested groups, root gradients, and filtered defs", () => {
    // High-miter acute stroke (miter limit 100) must not be culled in its miter tip region.
    const miterDoc = new PdfDocument(
      pdfBytes(["2 w 100 M 0 0 0 RG 100 400 m 300 397 l 100 394 l S"]),
    );
    try {
      const cropped = miterDoc.page(0).svg([355, 200, 362, 206]);
      expect(cropped).toContain("<path");
    } finally {
      miterDoc.close();
    }

    // Deep PDF clip chain (6,000 distinct triangular clips) must not overflow the WASM stack
    // and must emit a valid vector SVG strip.
    const clipOps: string[] = [];
    for (let i = 0; i < 6_000; i++) {
      const topX = (600 - i * 0.001).toFixed(3);
      clipOps.push(`0 0 m ${topX} 0 l 600 600 l 0 600 l h W n`);
    }
    clipOps.push("0 0 0 rg 40 450 80 80 re f");
    const clipDoc = new PdfDocument(pdfBytes([clipOps.join("\n")]));
    const out = tempDir("papilot-deep-clip-");
    try {
      const strips = new Strips(out);
      const strip = strips.write(clipDoc, 0, 0, 200);
      expect(strip).not.toBeNull();
      expect(strip!.src.endsWith(".svg")).toBe(true);
      assertNoDanglingRefs(fs.readFileSync(path.join(out, strip!.src), "utf8"));
    } finally {
      clipDoc.close();
    }

    // Deeply nested groups (1,000 levels) must crop cleanly without any depth cap or stack overflow.
    const deepNested = `<svg viewBox="0 0 200 200" width="200" height="200" xmlns="http://www.w3.org/2000/svg">${"<g>".repeat(1000)}<rect x="10" y="10" width="20" height="20" fill="#000"/><rect x="150" y="150" width="20" height="20" fill="#f00"/>${"</g>".repeat(1000)}</svg>`;
    const deepCropped = cropSvg(deepNested, [0, 0, 50, 50]);
    expect(deepCropped).toContain(`x="10"`);
    expect(deepCropped).not.toContain(`x="150"`);

    // Filtered definition group referenced by <use> must stay unbounded (not culled by unfiltered child bbox).
    const filteredDefUse = `<svg viewBox="0 0 200 200" width="200" height="200" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><use xlink:href="#fg"/><defs><filter id="off"><feOffset dx="-100" dy="-100"/></filter><g id="fg" filter="url(#off)"><rect x="100" y="100" width="10" height="10" fill="#000"/></g></defs></svg>`;
    const filteredDefCropped = cropSvg(filteredDefUse, [1, 1, 5, 5]);
    expect(filteredDefCropped).toContain(`xlink:href="#fg"`);
    expect(filteredDefCropped).toContain(`id="off"`);
    assertNoDanglingRefs(filteredDefCropped);

    // Root-level gradient refs, filtered groups, and inherited strokes on scaled def paths.
    const generalSvg = [
      `<svg viewBox="0 0 200 200" width="200" height="200" fill="url(#rootGrad)" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">`,
      `<rect x="10" y="10" width="20" height="20"/>`,
      `<g filter="url(#blur0)"><rect x="180" y="180" width="10" height="10" fill="#000"/></g>`,
      `<g stroke="#000" stroke-width="4"><use xlink:href="#scaledPath"/></g>`,
      `<defs><linearGradient id="rootGrad"><stop offset="0" stop-color="#000"/></linearGradient><filter id="blur0"><feGaussianBlur stdDeviation="20"/></filter><path id="scaledPath" d="M0,0 L5,0" transform="scale(10)"/></defs>`,
      `</svg>`,
    ].join("");
    const genCropped = cropSvg(generalSvg, [0, 0, 40, 40]);
    expect(genCropped).toContain(`id="rootGrad"`);
    expect(genCropped).toContain(`id="blur0"`);
    expect(genCropped).toContain(`x="180" y="180"`);
    expect(genCropped).toContain(`xlink:href="#scaledPath"`);
    assertNoDanglingRefs(genCropped);
  });
});

describe("compact text line encoding and carry cache", () => {
  it("round-trips ligatures, surrogate pairs, negative coordinates, and preserves half-point fingerprints", () => {
    const chars: TextGlyph[] = [
      { text: "𝐹", rect: [-1.25, 10.2499, 5.75, 22.5] },
      { text: "ffi", rect: [5.75, 10.25, 18.125, 22.5] },
      { text: " ", rect: [18.125, 10.25, 21.0, 22.5] },
      { text: "x", rect: [21.0, 10.5001, 27.3333, 22.5] },
    ];
    const encoded = encodeTextLine(chars);
    expect(encoded.chars).toBeUndefined();
    expect(encoded.lengths).toEqual([2, 3, 1, 1]);
    expect(lineText(encoded)).toBe("𝐹ffi x");

    const decoded = decodeLineChars(encoded);
    expect(decoded.map((c) => c.text)).toEqual(["𝐹", "ffi", " ", "x"]);
    for (let i = 0; i < chars.length; i++) {
      for (let j = 0; j < 4; j++) {
        expect(Math.abs(decoded[i].rect[j] - chars[i].rect[j])).toBeLessThan(0.001);
      }
    }
    const bounds = lineRect(encoded)!;
    expect(bounds[0]).toBeCloseTo(-1.25, 2);
    expect(bounds[2]).toBeCloseTo(27.333, 2);

    const makeRound = (line: typeof encoded | { text: string; chars: TextGlyph[] }): RenderedRound => ({
      units: { u1: { visual: "text", pages: ["1"], section: null } },
      sections: [],
      loose: [
        {
          kind: "change",
          units: ["u1"],
          identical: false,
          before: [],
          after: [
            {
              src: "s0001-abc.svg",
              clean: "s0001-abc.svg",
              width: 100,
              height: 40,
              page: 1,
              label: "1",
              text: [line],
            },
          ],
        },
      ],
    });
    expect(fingerprint(makeRound(encoded), "u1")).toBe(
      fingerprint(makeRound({ text: "𝐹ffi x", chars }), "u1"),
    );
  });

  it("achieves >70% text payload reduction on real bundled paper strips", () => {
    const pdfPath = path.resolve(import.meta.dirname, "../../../examples/papilot-paper/preview/main.pdf");
    const doc = new PdfDocument(pdfPath);
    const out = tempDir("papilot-compact-text-");
    try {
      const strips = new Strips(out);
      const page = doc.page(5);
      const strip = strips.write(doc, 5, 0, page.height);
      expect(strip?.text?.length).toBeGreaterThan(20);
      const compactBytes = Buffer.byteLength(JSON.stringify(strip!.text), "utf8");
      const legacy = strip!.text!.map((l) => ({ text: l.text, chars: decodeLineChars(l) }));
      const legacyBytes = Buffer.byteLength(JSON.stringify(legacy), "utf8");
      expect(compactBytes).toBeLessThan(legacyBytes * 0.3);
    } finally {
      doc.close();
    }
  });

  it("caches one active round per task without displacing it on historical reads, and evicts on close", () => {
    const state = tempDir("papilot-carry-cache-");
    const app = { state } as unknown as App;
    const round1Dir = path.join(state, "rounds", "t1", "001");
    const round2Dir = path.join(state, "rounds", "t1", "002");
    fs.mkdirSync(round1Dir, { recursive: true });
    fs.mkdirSync(round2Dir, { recursive: true });
    fs.writeFileSync(
      path.join(round1Dir, "round.json"),
      JSON.stringify({ units: { u1: { visual: "text", pages: ["1"], section: null } }, sections: [], loose: [] }),
    );
    fs.writeFileSync(
      path.join(round2Dir, "round.json"),
      JSON.stringify({ units: { u2: { visual: "text", pages: ["2"], section: null } }, sections: [], loose: [] }),
    );
    const r1 = rendered(app, "t1", 1);
    expect(rendered(app, "t1", 1)).toBe(r1);
    // Advancing to round 2 replaces round 1 in the task's active slot.
    const r2 = rendered(app, "t1", 2);
    expect(rendered(app, "t1", 2)).toBe(r2);
    // Reading historical round 1 must not displace active round 2.
    const r1Again = rendered(app, "t1", 1);
    expect(r1Again).not.toBe(r1);
    expect(rendered(app, "t1", 2)).toBe(r2);
    // Evicting while the file stays untouched must force a fresh parse (new object identity).
    evictRenderedCache(path.join(state, "rounds", "t1"));
    const reloaded = rendered(app, "t1", 2);
    expect(reloaded).not.toBe(r2);
    expect(reloaded.units.u2.visual).toBe("text");
    fs.rmSync(round2Dir, { recursive: true, force: true });
    const afterDelete = rendered(app, "t1", 2);
    expect(afterDelete.units).toEqual({});
  });
});
