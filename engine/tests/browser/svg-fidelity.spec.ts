import path from "node:path";
import { test, expect } from "@playwright/test";
import { pdfBytes } from "../pdf.ts";
import { PdfDocument } from "../../src/render/pdf.ts";
import type { Rect } from "../../src/types.ts";

function headerOnlyCrop(svg: string, [left, top, right, bottom]: Rect): string {
  const width = Math.round((right - left) * 1000) / 1000,
    height = Math.round((bottom - top) * 1000) / 1000,
    x = Math.round(left * 1000) / 1000,
    y = Math.round(top * 1000) / 1000,
    end = svg.indexOf(">");
  if (end < 0) return svg;
  const selfClosing = svg[end - 1] === "/";
  const open = svg
    .slice(0, selfClosing ? end - 1 : end)
    .replace(/\s+(?:viewBox|width|height)="[^"]*"/g, "");
  return `${open} viewBox="${x} ${y} ${width} ${height}" width="${width}" height="${height}"${selfClosing ? "/>" : ">"}${svg.slice(end + 1)}`;
}

test("pruned SVG strips render pixel-identically to unpruned viewport-only SVGs at 1x and 2x", async ({ page }) => {
  const pdfPath = path.resolve(import.meta.dirname, "../../../examples/papilot-paper/preview/main.pdf");
  const doc = new PdfDocument(pdfPath);
  const cases: { name: string; width: number; height: number; oldSvg: string; newSvg: string }[] = [];
  try {
    // Test multiple pages including fractional crop edges and narrow horizontal column clips.
    const samples: [number, Rect, string][] = [
      [0, [0, 50.3, doc.page(0).width, 190.7], "page1-title-fractional"],
      [5, [0, 120.25, doc.page(5).width, 240.75], "page6-dense-body"],
      [5, [0, 300.5, doc.page(5).width / 2, 420.5], "page6-left-half"],
      [5, [doc.page(5).width / 2, 300.5, doc.page(5).width, 420.5], "page6-right-half"],
    ];
    for (const [pageIdx, clip, name] of samples) {
      const fullSvg = doc.pageSvg(pageIdx);
      const oldSvg = headerOnlyCrop(fullSvg, clip);
      const newSvg = doc.page(pageIdx).svg(clip);
      expect(Buffer.byteLength(newSvg, "utf8")).toBeLessThan(Buffer.byteLength(oldSvg, "utf8") * 0.5);
      cases.push({
        name,
        width: clip[2] - clip[0],
        height: clip[3] - clip[1],
        oldSvg,
        newSvg,
      });
    }
  } finally {
    doc.close();
  }

  // Also test high-miter acute join and chained clip path pixel fidelity.
  const miterDoc = new PdfDocument(
    pdfBytes(["2 w 100 M 0 0 0 RG 100 400 m 300 397 l 100 394 l S"]),
  );
  try {
    const clip: Rect = [340, 196, 370, 210];
    cases.push({
      name: "acute-high-miter-tip",
      width: clip[2] - clip[0],
      height: clip[3] - clip[1],
      oldSvg: headerOnlyCrop(miterDoc.pageSvg(0), clip),
      newSvg: miterDoc.page(0).svg(clip),
    });
  } finally {
    miterDoc.close();
  }

  await page.setContent("<!doctype html><html><body style='margin:0;background:#fff'></body></html>");

  for (const scale of [1, 2]) {
    for (const item of cases) {
      const diff = await page.evaluate(
        async ({ oldSvg, newSvg, width, height, scale }) => {
          const w = Math.max(1, Math.round(width * scale));
          const h = Math.max(1, Math.round(height * scale));
          const rasterize = async (svg: string) => {
            const blob = new Blob([svg], { type: "image/svg+xml" });
            const url = URL.createObjectURL(blob);
            try {
              const img = new Image();
              img.src = url;
              await img.decode();
              const canvas = document.createElement("canvas");
              canvas.width = w;
              canvas.height = h;
              const ctx = canvas.getContext("2d")!;
              ctx.fillStyle = "#ffffff";
              ctx.fillRect(0, 0, w, h);
              ctx.drawImage(img, 0, 0, w, h);
              return ctx.getImageData(0, 0, w, h).data;
            } finally {
              URL.revokeObjectURL(url);
            }
          };
          const a = await rasterize(oldSvg);
          const b = await rasterize(newSvg);
          let mismatched = 0;
          let maxDelta = 0;
          let nonWhite = 0;
          for (let i = 0; i < a.length; i += 4) {
            if (a[i] < 250 || a[i + 1] < 250 || a[i + 2] < 250) nonWhite++;
            const d = Math.max(
              Math.abs(a[i] - b[i]),
              Math.abs(a[i + 1] - b[i + 1]),
              Math.abs(a[i + 2] - b[i + 2]),
              Math.abs(a[i + 3] - b[i + 3]),
            );
            if (d > 0) {
              mismatched++;
              if (d > maxDelta) maxDelta = d;
            }
          }
          return { mismatched, maxDelta, nonWhite, pixels: w * h };
        },
        { ...item, scale },
      );
      expect(diff.nonWhite, `${item.name} @${scale}x must contain visible ink`).toBeGreaterThan(0);
      expect(diff.mismatched, `${item.name} @${scale}x (maxDelta=${diff.maxDelta})`).toBe(0);
    }
  }
});
