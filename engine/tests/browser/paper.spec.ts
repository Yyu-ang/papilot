import { pdfBytes } from "../pdf.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, expect } from "@playwright/test";
import { PdfDocument } from "../../src/render/pdf.ts";
import { renderDocument, Strips } from "../../src/render/inline.ts";
import type { Build } from "../../src/render/locate.ts";
import type { ChangeBlock, Rect, RoundDetail } from "../../src/types.ts";

test("full-paper review preserves unchanged ink beside a column change", async ({
  page,
}) => {
  const folder = fs.mkdtempSync(
    path.join(os.tmpdir(), "review-paper-columns-"),
  );
  let content = "";
  for (const [side, x] of [
    ["LEFT", 35],
    ["RIGHT", 335],
  ] as const)
    for (let row = 0; row < 14; row++)
      content += `BT /F1 10 Tf ${x} ${530 - row * 26} Td (${side} ROW ${String(row).padStart(2, "0")} must remain fully readable) Tj ET\n`;
  // Draw a black graphic rectangle in the left outer margin beside LEFT ROW 05
  // (PDF y = 530 - 5*26 = 400 -> top-down y ≈ 196 on a 600pt-tall page).
  content += "0 0 0 rg 12 396 10 8 re f\n";
  const bytes = pdfBytes([content]);
  fs.writeFileSync(path.join(folder, "paper.pdf"), bytes);
  const document = new PdfDocument(bytes);
  let block: ChangeBlock,
    unchanged: Rect,
    pageColumns: RoundDetail["pageColumns"];
  try {
    expect(document.page(0).twoColumns).toBe(true);
    const rect = document.page(0).search("LEFT ROW 05")[0];
    unchanged = document.page(0).search("RIGHT ROW 05")[0];
    const build = { document, outline: [] } as unknown as Build;
    const rendered = renderDocument(
      build,
      build,
      [
        {
          id: "fixture",
          file: "paper.tex",
          comparison: "text",
          aligned: true,
          pairs: [
            {
              old: { page: 0, clip: rect, label: "1" },
              new: { page: 0, clip: rect, label: "1" },
              group: 0,
              before_marks: [],
              after_marks: [{ kind: "added", rect }],
            },
          ],
        },
      ],
      new Strips(folder),
      () => false,
    );
    block = rendered.loose[0];
    pageColumns = rendered.pageColumns;
    expect(block.after[0].width).toBeLessThan(300);
    expect(pageColumns).toHaveLength(1);
  } finally {
    document.close();
  }
  try {
    await page.route("**/column-fixture/*", async (route) => {
      const name = path.basename(new URL(route.request().url()).pathname);
      await route.fulfill({
        body: fs.readFileSync(path.join(folder, name)),
        contentType: name.endsWith(".pdf")
          ? "application/pdf"
          : "image/svg+xml",
      });
    });
    await page.route(
      /\/api\/tasks\/tighten-design\/rounds\/\d+$/,
      async (route) => {
        const response = await route.fetch(),
          detail = (await response.json()) as RoundDetail;
        const unit = {
          ...detail.units[0],
          visual: "text" as const,
          effects: undefined,
        };
        await route.fulfill({
          json: {
            ...detail,
            units: [unit],
            sections: [],
            loose: [{ ...block, units: [unit.id] }],
            pageColumns,
            pdf: "/column-fixture/paper.pdf",
            files: "/column-fixture/",
            passes: undefined,
            references: undefined,
          },
        });
      },
    );
    await page.goto("/?task=tighten-design");
    await expect(page.locator(".paper .change")).toBeVisible();
    await expect
      .poll(() =>
        page
          .locator(".paper .change img")
          .evaluateAll((images) =>
            images.every(
              (image) =>
                (image as HTMLImageElement).complete &&
                (image as HTMLImageElement).naturalWidth > 0,
            ),
          ),
      )
      .toBe(true);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 1000 });
      // The column change must stay confined to the left column track and render
      // its strip at true 1:1 PDF scale, matching the surrounding page slices.
      await expect
        .poll(async () =>
          page.locator(".paper").evaluate((paper) => {
            const pageEl = paper.querySelector<HTMLElement>(".paper-page"),
              changeEl = paper.querySelector<HTMLElement>(".paper-column[data-column=\"0\"] .change"),
              stripEl = changeEl?.querySelector<HTMLElement>(".side.after .pdf-strip");
            if (!pageEl || !changeEl || !stripEl) return null;
            const pageBox = pageEl.getBoundingClientRect(),
              changeBox = changeEl.getBoundingClientRect(),
              stripBox = stripEl.getBoundingClientRect(),
              pdfWidth = Number(pageEl.dataset.pdfWidth || 600),
              stripWidth = Number(stripEl.dataset.stripWidth || 0),
              expectedWidth = (stripWidth / pdfWidth) * pageBox.width;
            return {
              fitsLeftHalf: changeBox.right <= pageBox.left + pageBox.width / 2 + 2,
              scaleRatio: expectedWidth > 0 ? stripBox.width / expectedWidth : 0,
            };
          }),
        )
        .toEqual({
          fitsLeftHalf: true,
          scaleRatio: expect.closeTo(1, 2),
        });
      // Read the actual PDF canvas: the adjacent unchanged word must have
      // a visible owner and dark ink, including after a responsive repaint.
      await expect
        .poll(async () =>
          page.locator(".paper-slice").evaluateAll((slices, rect) => {
            const x = (rect[0] + rect[2]) / 2,
              y = (rect[1] + rect[3]) / 2;
            for (const element of slices) {
              const box = element as HTMLElement,
                left = Number(box.dataset.left ?? 0),
                right = Number(box.dataset.right ?? 600),
                top = Number(box.dataset.top),
                bottom = Number(box.dataset.bottom);
              if (x < left || x >= right || y < top || y >= bottom) continue;
              const canvas = box.querySelector("canvas"),
                context = canvas?.getContext("2d");
              if (!canvas || !context || !canvas.width || !canvas.height)
                continue;
              const x0 = Math.max(
                  0,
                  Math.floor(
                    ((rect[0] - left) / (right - left)) * canvas.width,
                  ),
                ),
                y0 = Math.max(
                  0,
                  Math.floor(
                    ((rect[1] - top) / (bottom - top)) * canvas.height,
                  ),
                );
              const x1 = Math.min(
                  canvas.width,
                  Math.ceil(((rect[2] - left) / (right - left)) * canvas.width),
                ),
                y1 = Math.min(
                  canvas.height,
                  Math.ceil(((rect[3] - top) / (bottom - top)) * canvas.height),
                );
              if (x1 <= x0 || y1 <= y0) continue;
              const pixels = context.getImageData(
                x0,
                y0,
                x1 - x0,
                y1 - y0,
              ).data;
              let dark = 0;
              for (let i = 0; i < pixels.length; i += 4)
                if (pixels[i] < 128 && pixels[i + 3] > 0) dark++;
              if (dark > 10) return true;
            }
            return false;
          }, unchanged),
        )
        .toBe(true);
      // Unchanged margin graphic outside the column strip's text bounds must
      // remain painted and visible (never suppressed as blank margin).
      await expect
        .poll(async () =>
          page.locator(".paper-slice").evaluateAll((slices, rect) => {
            const x = (rect[0] + rect[2]) / 2,
              y = (rect[1] + rect[3]) / 2;
            for (const element of slices) {
              const box = element as HTMLElement;
              if (box.closest('[data-blank="true"], [hidden]')) continue;
              const left = Number(box.dataset.left ?? 0),
                right = Number(box.dataset.right ?? 600),
                top = Number(box.dataset.top),
                bottom = Number(box.dataset.bottom);
              if (x < left || x >= right || y < top || y >= bottom) continue;
              const canvas = box.querySelector("canvas"),
                context = canvas?.getContext("2d");
              if (!canvas || !context || !canvas.width || !canvas.height) continue;
              const x0 = Math.max(0, Math.floor(((rect[0] - left) / (right - left)) * canvas.width)),
                y0 = Math.max(0, Math.floor(((rect[1] - top) / (bottom - top)) * canvas.height)),
                x1 = Math.min(canvas.width, Math.ceil(((rect[2] - left) / (right - left)) * canvas.width)),
                y1 = Math.min(canvas.height, Math.ceil(((rect[3] - top) / (bottom - top)) * canvas.height));
              if (x1 <= x0 || y1 <= y0) continue;
              const pixels = context.getImageData(x0, y0, x1 - x0, y1 - y0).data;
              let dark = 0;
              for (let i = 0; i < pixels.length; i += 4)
                if (pixels[i] < 128 && pixels[i + 3] > 0) dark++;
              if (dark > 5) return true;
            }
            return false;
          }, [12, 196, 22, 204] as Rect),
        )
        .toBe(true);
      await page.screenshot({
        path: `.cache/browser-paper-columns-${width}.png`,
      });
    }
    // Equal-width crop shifts (left column -> right column) must paint newly
    // visible slices, keep slice identities stable for review notes, and omit
    // hidden-column changes from the change map.
    await page.setViewportSize({ width: 1280, height: 1000 });
    const sliceKeysBefore = await page
      .locator(".paper-slice")
      .evaluateAll((els) =>
        els.map((el) => {
          const h = el as HTMLElement;
          return `${h.dataset.left}:${h.dataset.top}:${h.dataset.right}:${h.dataset.bottom}`;
        }),
      );
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "crop", crop: [0, 0, 0.5, 1] },
        }),
      );
    });
    await expect(page.locator('.paper-column[data-column="1"]')).toBeHidden();
    await expect(page.locator(".change-map-mark")).toHaveCount(1);
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "crop", crop: [0.5, 0, 1, 1] },
        }),
      );
    });
    await expect(page.locator('.paper-column[data-column="0"]')).toBeHidden();
    await expect(page.locator('.paper-column[data-column="1"]')).toBeVisible();
    await expect
      .poll(() =>
        page
          .locator('.paper-column[data-column="1"] .paper-slice canvas')
          .count(),
      )
      .toBeGreaterThan(0);
    await expect
      .poll(() =>
        page
          .locator('.paper-column[data-column="1"] .paper-slice .textLayer span')
          .count(),
      )
      .toBeGreaterThan(0);
    await expect(page.locator(".change-map-mark")).toHaveCount(0);
    // Symmetric margin crop preserves uncropped slice identities for notes.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "crop", crop: [0.05, 0, 0.95, 1] },
        }),
      );
    });
    const sliceKeysAfter = await page
      .locator(".paper-slice")
      .evaluateAll((els) =>
        els.map((el) => {
          const h = el as HTMLElement;
          return `${h.dataset.left}:${h.dataset.top}:${h.dataset.right}:${h.dataset.bottom}`;
        }),
      );
    expect(sliceKeysAfter).toEqual(sliceKeysBefore);
    // Cross-column continuation strip inside a left-column card must not have
    // its interior text clipped by the left column's outer margin crop.
    const continuationClip = await page.locator(".paper").evaluate((paper) => {
      const side = paper.querySelector<HTMLElement>('.paper-column[data-column="0"] .side.after');
      if (!side) return null;
      const clone = side.querySelector<HTMLElement>(".pdf-strip")!.cloneNode(true) as HTMLElement;
      clone.dataset.stripLeft = "300";
      clone.dataset.stripWidth = "260";
      side.append(clone);
      return new Promise<{ width: number; visible: number }>((resolve) => {
        requestAnimationFrame(() => {
          const sBox = side.getBoundingClientRect(),
            cBox = clone.getBoundingClientRect();
          const visible = Math.max(0, Math.min(sBox.right, cBox.right) - Math.max(sBox.left, cBox.left));
          clone.remove();
          resolve({ width: cBox.width, visible });
        });
      });
    });
    expect(continuationClip).not.toBeNull();
    expect(continuationClip!.visible / continuationClip!.width).toBeGreaterThan(0.99);
    // Right-only crop jump must land on the visible right column band.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "crop", crop: [0.5, 0, 1, 1] },
        }),
      );
    });
    await expect(page.locator('.paper-column[data-column="1"]')).toBeVisible();
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "jump", page: 1, left: 400, top: 200 },
        }),
      );
    });
    await expect
      .poll(() => page.locator("#paper").evaluate((el) => el.scrollTop))
      .toBeGreaterThan(50);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test("cropping guards hidden decisions, rehomes cross-column changes, preserves right-column bookmarks, and keeps ChangeMap keyboard navigable", async ({
  page,
}) => {
  const folder = fs.mkdtempSync(
    path.join(os.tmpdir(), "review-paper-crop-nav-"),
  );
  let content = "";
  for (const [side, x] of [
    ["LEFT", 35],
    ["RIGHT", 335],
  ] as const)
    for (let row = 0; row < 20; row++)
      content += `BT /F1 10 Tf ${x} ${740 - row * 34} Td (${side} LINE ${String(row).padStart(2, "0")} sample prose content) Tj ET\n`;
  // Paint a faint #fafafa rectangle in the right outer margin beside RIGHT LINE 12
  // (PDF y = 740 - 12*34 = 332) to verify faint graphics are never suppressed.
  content += "0.9804 0.9804 0.9804 rg 572 328 14 12 re f\n";
  const bytes = pdfBytes([content], [600, 800]);
  fs.writeFileSync(path.join(folder, "paper.pdf"), bytes);
  const pdfDoc = new PdfDocument(bytes);
  let leftBlock: ChangeBlock,
    promotedLeftBlock: ChangeBlock,
    rightBlock: ChangeBlock,
    crossBlock: ChangeBlock,
    pageColumns: RoundDetail["pageColumns"];
  try {
    const leftRect = pdfDoc.page(0).search("LEFT LINE 02")[0],
      promotedRect = pdfDoc.page(0).search("LEFT LINE 06")[0],
      crossStart = pdfDoc.page(0).search("LEFT LINE 16")[0],
      crossCont = pdfDoc.page(0).search("RIGHT LINE 01")[0],
      rightRect = pdfDoc.page(0).search("RIGHT LINE 12")[0];
    const build = { document: pdfDoc, outline: [] } as unknown as Build;
    const rendered = renderDocument(
      build,
      build,
      [
        {
          id: "left-only",
          file: "paper.tex",
          comparison: "text",
          aligned: true,
          pairs: [
            {
              old: { page: 0, clip: leftRect, label: "1" },
              new: { page: 0, clip: leftRect, label: "1" },
              group: 0,
              before_marks: [],
              after_marks: [{ kind: "added", rect: leftRect }],
            },
          ],
        },
        {
          id: "promoted-left",
          file: "paper.tex",
          comparison: "text",
          aligned: true,
          pairs: [
            {
              old: { page: 0, clip: promotedRect, label: "1" },
              new: { page: 0, clip: promotedRect, label: "1" },
              group: 0,
              before_marks: [],
              after_marks: [{ kind: "added", rect: promotedRect }],
            },
          ],
        },
        {
          id: "cross-col",
          file: "paper.tex",
          comparison: "text",
          aligned: true,
          pairs: [
            {
              old: { page: 0, clip: crossStart, label: "1" },
              new: { page: 0, clip: crossStart, label: "1" },
              group: 0,
              before_marks: [],
              after_marks: [{ kind: "added", rect: crossStart }],
            },
            {
              old: { page: 0, clip: crossCont, label: "1" },
              new: { page: 0, clip: crossCont, label: "1" },
              group: 0,
              before_marks: [],
              after_marks: [{ kind: "added", rect: crossCont }],
            },
          ],
        },
        {
          id: "right-only",
          file: "paper.tex",
          comparison: "text",
          aligned: true,
          pairs: [
            {
              old: { page: 0, clip: rightRect, label: "1" },
              new: { page: 0, clip: rightRect, label: "1" },
              group: 0,
              before_marks: [],
              after_marks: [{ kind: "added", rect: rightRect }],
            },
          ],
        },
      ],
      new Strips(folder),
      () => false,
    );
    [leftBlock, promotedLeftBlock, crossBlock, rightBlock] = rendered.loose;
    // Mark a spanning band across LEFT LINE 06 so promotedLeftBlock is placed
    // in a full-width band while its strips remain strictly in the left half.
    pageColumns = (rendered.pageColumns ?? []).map((entry) => ({
      ...entry,
      spanning: [...entry.spanning, [promotedRect[1] - 4, promotedRect[3] + 4]],
    }));
    expect(crossBlock.after).toHaveLength(2);
  } finally {
    pdfDoc.close();
  }
  const decisionPayloads: { changes: string[]; action: string }[] = [];
  const decisions: Record<string, string> = {
    "u-left": "pending",
    "u-promoted": "pending",
    "u-cross": "pending",
    "u-right": "pending",
  };
  let baseState: Record<string, unknown> | null = null;
  try {
    await page.route("**/crop-nav-fixture/*", async (route) => {
      const name = path.basename(new URL(route.request().url()).pathname);
      await route.fulfill({
        body: fs.readFileSync(path.join(folder, name)),
        contentType: name.endsWith(".pdf") ? "application/pdf" : "image/svg+xml",
      });
    });
    await page.route(/\/api\/tasks\/tighten-design\/decide$/, async (route) => {
      const body = route.request().postDataJSON() as { changes: string[]; action: string };
      decisionPayloads.push(body);
      for (const id of body.changes) decisions[id] = body.action === "reject" ? "rejected" : "accepted";
      await route.fulfill({
        status: 200,
        json: {
          ...(baseState ?? {}),
          decisions: { ...decisions },
        },
      });
    });
    await page.route(
      /\/api\/tasks\/tighten-design\/rounds\/\d+$/,
      async (route) => {
        const response = await route.fetch(),
          detail = (await response.json()) as RoundDetail;
        const base = detail.units[0];
        const units = [
          { ...base, id: "u-left", visual: "text" as const, effects: undefined },
          { ...base, id: "u-promoted", visual: "text" as const, effects: undefined },
          { ...base, id: "u-cross", visual: "text" as const, effects: undefined },
          { ...base, id: "u-right", visual: "text" as const, effects: undefined },
        ];
        await route.fulfill({
          json: {
            ...detail,
            units,
            sections: [],
            loose: [
              { ...leftBlock, units: ["u-left"] },
              { ...promotedLeftBlock, units: ["u-promoted"] },
              { ...crossBlock, units: ["u-cross"] },
              { ...rightBlock, units: ["u-right"] },
            ],
            pageColumns,
            pdf: "/crop-nav-fixture/paper.pdf",
            files: "/crop-nav-fixture/",
            passes: undefined,
            references: undefined,
          },
        });
      },
    );
    await page.route(/\/api\/tasks\/tighten-design\/state(\?.*)?$/, async (route) => {
      const response = await route.fetch(),
        state = await response.json();
      baseState = state;
      await route.fulfill({
        json: {
          ...state,
          decisions: { ...decisions },
        },
      });
    });
    await page.setViewportSize({ width: 1280, height: 600 });
    await page.goto("/?task=tighten-design");
    await expect(page.locator('.paper .change[data-stop="0"]')).toBeVisible();
    // Blank margin complement beside pure-white column changes collapses once
    // painted, while the faint #fafafa graphic beside right-only stop 3 stays
    // visible AND adding a review note point unhides a blank margin via :has().
    await expect
      .poll(() =>
        page
          .locator('.paper-context[data-beside-change="true"][data-blank="true"]')
          .count(),
      )
      .toBeGreaterThan(0);
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const rightStop = document.querySelector<HTMLElement>('.paper .change[data-stop="3"]');
          const rightCtx = rightStop?.parentElement?.querySelector<HTMLElement>(".paper-context[data-beside-change]");
          const blankCtx = document.querySelector<HTMLElement>('.paper-context[data-beside-change="true"][data-blank="true"]');
          if (!rightCtx || !blankCtx) return null;
          const rightVisible = getComputedStyle(rightCtx).display !== "none" && !rightCtx.dataset.blank;
          const point = document.createElement("div");
          point.className = "review-note-point";
          blankCtx.querySelector(".paper-slice")?.append(point);
          const unhiddenWithNote = getComputedStyle(blankCtx).display !== "none";
          point.remove();
          return { rightVisible, unhiddenWithNote };
        }),
      )
      .toEqual({ rightVisible: true, unhiddenWithNote: true });

    // Intermediate crop [0.35, 0, 1, 1] leaves 90pt on the left (past the end
    // of left-column text): cross-column stop 2 must still rehome into the
    // right column at full readable width instead of compressing into 90pt.
    await page.locator('.paper .change[data-stop="0"]').click();
    await expect(page.locator('.paper .change[data-stop="0"]')).toHaveClass(/current/);
    await page.evaluate(() => {
      (window as unknown as { decidedCount: number }).decidedCount = 0;
      window.addEventListener("papilot:review:decided", () => {
        (window as unknown as { decidedCount: number }).decidedCount++;
      });
      window.addEventListener("papilot:review:pdf-reader-state", (e) => {
        (window as unknown as { lastReaderState: unknown }).lastReaderState = (e as CustomEvent).detail;
      });
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "state" },
        }),
      );
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "crop", crop: [0.35, 0, 1, 1] },
        }),
      );
    });
    await expect(page.locator('.paper-column[data-column="1"] .change[data-stop="2"]')).toBeVisible();
    const intermediateWidth = await page
      .locator('.paper-column[data-column="1"] .change[data-stop="2"] .side.after .pdf-strip')
      .last()
      .evaluate((el) => el.getBoundingClientRect().width);
    expect(intermediateWidth).toBeGreaterThan(200);

    // Near-half crop [0.49, 0, 1, 1] leaves only a 6pt whitespace sliver on the
    // left: left-only (stop 0) and promoted-left (stop 1) are both hidden,
    // cross-col (stop 2) rehomes at full readable width, reconciliation reveals
    // stop 2 inside the scroll viewport, and keyboard A accepts u-cross.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "crop", crop: [0.49, 0, 1, 1] },
        }),
      );
    });
    await expect(page.locator('.paper .change[data-stop="0"]')).toBeHidden();
    await expect(page.locator('.paper .change[data-stop="1"]')).toBeHidden();
    await expect(page.locator('.paper-column[data-column="1"] .change[data-stop="2"]')).toBeVisible();
    await expect(page.locator('.paper .change[data-stop="2"]')).toHaveCount(1);
    const nearHalfWidth = await page
      .locator('.paper-column[data-column="1"] .change[data-stop="2"] .side.after .pdf-strip')
      .last()
      .evaluate((el) => el.getBoundingClientRect().width);
    expect(nearHalfWidth).toBeGreaterThan(200);
    // Reconciled current change must have its actual rendered strip inside the
    // viewport on BOTH axes before any keyboard decision is accepted.
    await expect
      .poll(() =>
        page.evaluate(() => {
          const root = document.getElementById("paper")!.getBoundingClientRect();
          const strip = document.querySelector<HTMLElement>(
            '.paper .change.current[data-stop="2"] .side.after .pdf-strip',
          )?.getBoundingClientRect();
          return Boolean(
            strip &&
              strip.bottom > root.top &&
              strip.top < root.bottom &&
              strip.right > root.left &&
              strip.left < root.right,
          );
        }),
      )
      .toBe(true);
    // ChangeMap shows only the 2 visible right-column stops (2 & 3) with
    // an active roving tabIndex=0 and working ArrowDown keyboard focus.
    const marks = page.locator(".change-map-mark");
    await expect(marks).toHaveCount(2);
    await expect(page.locator('.change-map-mark[tabindex="0"]')).toHaveCount(1);
    await page.locator('.change-map-mark[tabindex="0"]').focus();
    const focusedBefore = await page.evaluate(
      () => (document.activeElement as HTMLElement)?.dataset.stopIndex,
    );
    await page.keyboard.press("ArrowDown");
    const focusedAfter = await page.evaluate(
      () => (document.activeElement as HTMLElement)?.dataset.stopIndex,
    );
    expect(focusedBefore).toBe("2");
    expect(focusedAfter).toBe("3");

    // Press A during near-half crop [0.49, 0, 1, 1]: must accept reconciled
    // visible u-cross, never hidden u-left or u-promoted.
    await page.locator("#paper").focus();
    await page.keyboard.press("a");
    await expect.poll(() => decisionPayloads.length).toBe(1);
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { decidedCount: number }).decidedCount))
      .toBe(1);
    expect(decisionPayloads[0].changes).toEqual(["u-cross"]);

    // Crop strictly to right column [0.5, 0, 1, 1]: verify hidden columns and
    // that accepting the last visible pending change (u-right) waits for
    // completion without showing a premature "All changes reviewed" toast.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "crop", crop: [0.5, 0, 1, 1] },
        }),
      );
    });
    await expect(page.locator('.paper-column[data-column="0"]:not([hidden])')).toHaveCount(0);
    await expect(page.locator('.paper-column[data-column="1"]:not([hidden])')).toHaveCount(2);
    await expect(page.locator('.paper .change[data-stop="1"]')).toBeHidden();
    await expect(page.locator('.paper .change[data-stop="0"]')).not.toHaveClass(/current/);
    await expect(page.locator('.paper .change[data-stop="1"]')).not.toHaveClass(/current/);
    await expect(page.locator('.paper-column[data-column="1"] .change.current')).toHaveCount(1);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const root = document.getElementById("paper")!.getBoundingClientRect();
          const strip = document.querySelector<HTMLElement>(
            '.paper .change.current[data-stop="3"] .side.after .pdf-strip',
          )?.getBoundingClientRect();
          return Boolean(
            strip &&
              strip.bottom > root.top &&
              strip.top < root.bottom &&
              strip.right > root.left &&
              strip.left < root.right,
          );
        }),
      )
      .toBe(true);

    await page.locator("#paper").focus();
    await page.keyboard.press("a");
    await expect.poll(() => decisionPayloads.length).toBe(2);
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { decidedCount: number }).decidedCount))
      .toBe(2);
    await expect(page.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "2");
    expect(decisionPayloads[1].changes).toEqual(["u-right"]);
    await page.waitForTimeout(100);
    await expect(page.getByText("All changes reviewed")).toHaveCount(0);
    await page.keyboard.press("a");
    await page.waitForTimeout(200);
    expect(decisionPayloads).toHaveLength(2);
    expect(
      decisionPayloads.some(
        (p) => p.changes.includes("u-left") || p.changes.includes("u-promoted"),
      ),
    ).toBe(false);

    // Capture right-column bookmark while cropped at y=200 (below pending
    // left-only change 0 in the first columns zone, where left and right
    // columns have unequal scroll offsets once uncropped), clear crop, jump
    // back, and verify it lands on the right column and retains x>=300.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "jump", page: 1, left: 300, top: 600 },
        }),
      );
    });
    await page.waitForTimeout(150);
    const captured = await page.evaluate(() => {
      const st = (window as unknown as { lastReaderState?: { capture?: () => { page: number; left: number; top: number } | null } }).lastReaderState;
      return st?.capture?.() ?? null;
    });
    expect(captured).not.toBeNull();
    expect(captured!.left).toBeGreaterThanOrEqual(300);

    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "crop", crop: [0, 0, 1, 1] },
        }),
      );
    });
    await expect(page.locator('.paper-column[data-column="0"]:not([hidden])')).toHaveCount(2);
    await expect(page.locator('.paper-column[data-column="1"]:not([hidden])')).toHaveCount(2);

    // Jump to the captured right-column bookmark and verify it lands on the
    // right column's scroll position and retains the right column on capture.
    await page.evaluate((pos) => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "jump", page: pos.page, left: pos.left, top: pos.top },
        }),
      );
    }, captured!);
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const st = (window as unknown as { lastReaderState?: { capture?: () => { page: number; left: number; top: number } | null } }).lastReaderState;
          return st?.capture?.()?.left ?? -1;
        }),
      )
      .toBeGreaterThanOrEqual(300);
    // Compare actual scrollTop against the right-column band's position vs left column.
    const jumpCheck = await page.evaluate((pos) => {
      const root = document.getElementById("paper")!;
      const pageEl = document.querySelector<HTMLElement>(".paper-page")!;
      const height = Number(pageEl.dataset.pdfHeight);
      const fromTop = height - pos.top;
      const topOf = (el: HTMLElement) =>
        root.scrollTop + el.getBoundingClientRect().top - root.getBoundingClientRect().top;
      const expectedFor = (colIdx: number) => {
        const bands = [...pageEl.querySelectorAll<HTMLElement>(`.paper-column[data-column="${colIdx}"] [data-pdf-top]`)];
        const band = bands.find((b) => Number(b.dataset.pdfBottom) >= fromTop) ?? bands.at(-1)!;
        const start = Number(band.dataset.pdfTop), end = Number(band.dataset.pdfBottom);
        return topOf(band) + Math.max(0, Math.min(1, (fromTop - start) / Math.max(1, end - start))) * band.offsetHeight;
      };
      return {
        actual: root.scrollTop,
        leftExpected: expectedFor(0),
        rightExpected: expectedFor(1),
      };
    }, captured!);
    expect(Math.abs(jumpCheck.actual - jumpCheck.rightExpected)).toBeLessThan(4);
    expect(Math.abs(jumpCheck.leftExpected - jumpCheck.rightExpected)).toBeGreaterThan(15);

    // Find for a cross-column continuation ("RIGHT LINE 01") must reveal its
    // rendered after strip inside the left-column host card rather than an
    // empty right-column cut.
    await page.locator("#paper").evaluate((root) => {
      root.scrollTop = 0;
    });
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "find", query: "RIGHT LINE 01", again: false, previous: false },
        }),
      );
    });
    await expect
      .poll(() =>
        page.evaluate(() => {
          const root = document.getElementById("paper")!.getBoundingClientRect();
          const strips = [...document.querySelectorAll<HTMLElement>('.paper .change[data-stop="2"] .side .pdf-strip[data-strip-side="after"]')];
          const cont = strips[1]?.getBoundingClientRect();
          return Boolean(cont && cont.bottom > root.top && cont.top < root.bottom);
        }),
      )
      .toBe(true);
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "closeFind" },
        }),
      );
    });

    // R6-1 & R6-2: With all right-column changes accepted under [0.5, 0, 1, 1]
    // (current === -1), scroll away to the bottom and clear the crop -> pending
    // stop 0 must be revealed on both axes. Also verify horizontal reveal when
    // zoomed to 300% in a 480px viewport.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "crop", crop: [0.5, 0, 1, 1] },
        }),
      );
    });
    await expect(page.locator('.paper .change.current')).toHaveCount(0);
    await page.locator("#paper").evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "crop", crop: [0, 0, 1, 1] },
        }),
      );
    });
    await expect(page.locator('.paper .change[data-stop="0"]')).toHaveClass(/current/);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const root = document.getElementById("paper")!.getBoundingClientRect();
          const card = document.querySelector<HTMLElement>('.paper .change[data-stop="0"]')?.getBoundingClientRect();
          return Boolean(
            card &&
              card.bottom > root.top &&
              card.top < root.bottom &&
              card.right > root.left &&
              card.left < root.right,
          );
        }),
      )
      .toBe(true);

    // Zoom to 300% at 480px width and verify horizontal reveal brings the
    // selected card inside the horizontal viewport.
    await page.setViewportSize({ width: 480, height: 600 });
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "zoom", value: "3" },
        }),
      );
    });
    await page.locator("#paper").evaluate((el) => {
      el.scrollLeft = el.scrollWidth;
    });
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "crop", crop: [0.5, 0, 1, 1] },
        }),
      );
    });
    await expect(page.locator('.paper .change.current')).toHaveCount(0);
    await page.locator("#paper").evaluate((el) => {
      el.scrollLeft = el.scrollWidth;
    });
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "crop", crop: [0, 0, 1, 1] },
        }),
      );
    });
    await expect
      .poll(() =>
        page.evaluate(() => {
          const root = document.getElementById("paper")!.getBoundingClientRect();
          const card = document.querySelector<HTMLElement>('.paper .change[data-stop="0"]')?.getBoundingClientRect();
          return Boolean(
            card &&
              card.bottom > root.top &&
              card.top < root.bottom &&
              card.right > root.left &&
              card.left < root.right,
          );
        }),
      )
      .toBe(true);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test("manual horizontal panning at high zoom switches selection to the visible column and guards offscreen decisions", async ({
  page,
}) => {
  const folder = fs.mkdtempSync(
    path.join(os.tmpdir(), "review-paper-horiz-pan-"),
  );
  let oldContent = "BT /F1 12 Tf 120 775 Td (SPANNING TWO COLUMN PAPER TITLE ACROSS BOTH COLUMNS) Tj ET\n",
    content = "BT /F1 12 Tf 120 775 Td (SPANNING TWO COLUMN PAPER TITLE ACROSS BOTH COLUMNS) Tj ET\n";
  for (const [side, x] of [
    ["LEFT", 35],
    ["RIGHT", 335],
  ] as const)
    for (let row = 0; row < 18; row++) {
      const label = side === "LEFT" && row === 4 ? "PREV" : side;
      oldContent += `BT /F1 10 Tf ${x} ${740 - row * 36} Td (${label} PAN ${String(row).padStart(2, "0")} overlapping column line) Tj ET\n`;
      content += `BT /F1 10 Tf ${x} ${740 - row * 36} Td (${side} PAN ${String(row).padStart(2, "0")} overlapping column line) Tj ET\n`;
    }
  const oldBytes = pdfBytes([oldContent, content], [600, 800]),
    bytes = pdfBytes([content, content], [600, 800]);
  fs.writeFileSync(path.join(folder, "old.pdf"), oldBytes);
  fs.writeFileSync(path.join(folder, "paper.pdf"), bytes);
  const oldPdfDoc = new PdfDocument(oldBytes),
    pdfDoc = new PdfDocument(bytes);
  let leftBlock: ChangeBlock,
    rightBlock: ChangeBlock,
    pageColumns: RoundDetail["pageColumns"];
  try {
    const oldLeftRect = oldPdfDoc.page(0).search("PREV PAN 04")[0],
      leftRect = pdfDoc.page(0).search("LEFT PAN 04")[0],
      rightRect = pdfDoc.page(0).search("RIGHT PAN 04")[0];
    const oldBuild = { document: oldPdfDoc, outline: [] } as unknown as Build,
      build = { document: pdfDoc, outline: [] } as unknown as Build;
    const rendered = renderDocument(
      oldBuild,
      build,
      [
        {
          id: "pan-left",
          file: "paper.tex",
          comparison: "text",
          aligned: true,
          pairs: [
            {
              old: { page: 0, clip: oldLeftRect, label: "1" },
              new: { page: 0, clip: leftRect, label: "1" },
              group: 0,
              before_marks: [{ kind: "removed", rect: oldLeftRect }],
              after_marks: [{ kind: "added", rect: leftRect }],
            },
          ],
        },
        {
          id: "pan-right",
          file: "paper.tex",
          comparison: "text",
          aligned: true,
          pairs: [
            {
              old: { page: 0, clip: rightRect, label: "1" },
              new: { page: 0, clip: rightRect, label: "1" },
              group: 0,
              before_marks: [],
              after_marks: [{ kind: "added", rect: rightRect }],
            },
          ],
        },
      ],
      new Strips(folder),
      () => false,
    );
    [leftBlock, rightBlock] = rendered.loose;
    pageColumns = rendered.pageColumns;
  } finally {
    oldPdfDoc.close();
    pdfDoc.close();
  }
  const decisionPayloads: { changes: string[]; action: string }[] = [];
  const decisions: Record<string, string> = {
    "u-pan-left": "pending",
    "u-pan-right": "pending",
  };
  let baseState: Record<string, unknown> | null = null;
  let roundNumber = 1;
  let releasePdf: (() => void) | null = null;
  const pdfGate = new Promise<void>((resolve) => {
    releasePdf = resolve;
  });
  try {
    await page.route("**/horiz-pan-fixture/*", async (route) => {
      const name = path.basename(new URL(route.request().url()).pathname);
      if (name.endsWith(".pdf")) await pdfGate;
      await route.fulfill({
        body: fs.readFileSync(path.join(folder, name)),
        contentType: name.endsWith(".pdf") ? "application/pdf" : "image/svg+xml",
      });
    });
    await page.route(/\/api\/tasks\/tighten-design\/decide$/, async (route) => {
      const body = route.request().postDataJSON() as { changes: string[]; action: string };
      decisionPayloads.push(body);
      for (const id of body.changes) decisions[id] = body.action === "reject" ? "rejected" : "accepted";
      await route.fulfill({
        status: 200,
        json: { ...(baseState ?? {}), decisions: { ...decisions } },
      });
    });
    await page.route(/\/api\/tasks\/tighten-design\/rounds\/\d+$/, async (route) => {
      const response = await route.fetch(),
        detail = (await response.json()) as RoundDetail;
      roundNumber = detail.round;
      const base = detail.units[0];
      await route.fulfill({
        json: {
          ...detail,
          units: [
            { ...base, id: "u-pan-left", visual: "text" as const, effects: undefined },
            { ...base, id: "u-pan-right", visual: "text" as const, effects: undefined },
          ],
          sections: [],
          loose: [
            { ...leftBlock, units: ["u-pan-left"] },
            { ...rightBlock, units: ["u-pan-right"] },
          ],
          pageColumns,
          pdfBefore: "/horiz-pan-fixture/old.pdf",
          pdf: "/horiz-pan-fixture/paper.pdf",
          files: "/horiz-pan-fixture/",
          passes: undefined,
          references: undefined,
        },
      });
    });
    await page.route(/\/api\/tasks\/tighten-design\/state(\?.*)?$/, async (route) => {
      const response = await route.fetch(),
        state = await response.json();
      baseState = state;
      await route.fulfill({
        json: { ...state, decisions: { ...decisions } },
      });
    });
    await page.setViewportSize({ width: 480, height: 600 });
    await page.goto("/?task=tighten-design");
    // While the full PDF is still loading and no cards exist, keyboard A must
    // not submit a decision.
    await expect(page.locator(".paper-status")).toBeVisible();
    await page.keyboard.press("a");
    await page.waitForTimeout(150);
    expect(decisionPayloads).toHaveLength(0);
    releasePdf!();
    await expect(page.locator('.paper .change[data-stop="0"]')).toBeVisible();
    await page.evaluate(() => {
      window.addEventListener("papilot:review:pdf-reader-state", (e) => {
        (window as unknown as { lastReaderState: unknown }).lastReaderState = (e as CustomEvent).detail;
      });
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "state" },
        }),
      );
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "zoom", value: "3" },
        }),
      );
    });
    await page.locator('.paper .change[data-stop="0"]').click();
    await expect(page.locator('.paper .change[data-stop="0"]')).toHaveClass(/current/);
    // Immediately interrupt during the 800ms programmatic scroll window by
    // panning horizontally so only a 5px sliver of the left card stays in the
    // 480px viewport while the right card occupies the rest.
    await page.locator("#paper").evaluate((root) => {
      const leftCard = root.querySelector<HTMLElement>('.paper .change[data-stop="0"]')!;
      const rightCard = root.querySelector<HTMLElement>('.paper .change[data-stop="1"]')!;
      const rBox = root.getBoundingClientRect(),
        lBox = leftCard.getBoundingClientRect(),
        cBox = rightCard.getBoundingClientRect();
      root.scrollLeft = root.scrollLeft + (lBox.right - rBox.left) - 5;
      root.scrollTop = root.scrollTop + (cBox.top - rBox.top) - 100;
    });
    // onScroll must switch selection immediately from the 5px left sliver to
    // the visible right card even inside the 800ms window, and bookmark capture
    // must likewise ignore the 5px left sliver and report the right column.
    await expect(page.locator('.paper .change[data-stop="1"]')).toHaveClass(/current/);
    const sliverCapture = await page.evaluate(() => {
      const st = (window as unknown as { lastReaderState?: { capture?: () => { page: number; left: number; top: number } | null } }).lastReaderState;
      return st?.capture?.() ?? null;
    });
    expect(sliverCapture).not.toBeNull();
    expect(sliverCapture!.left).toBeGreaterThanOrEqual(300);
    // Now pan fully onto the right card for the right-only bookmark check.
    await page.locator("#paper").evaluate((root) => {
      const rightCard = root.querySelector<HTMLElement>('.paper .change[data-stop="1"]')!;
      const rBox = root.getBoundingClientRect(), cBox = rightCard.getBoundingClientRect();
      root.scrollLeft = root.scrollLeft + (cBox.left - rBox.left);
    });

    // High-zoom bookmark capture with right column exclusively visible must
    // capture left >= 300, and jumping back from scrollLeft = 0 must scroll
    // horizontally to reveal the right column.
    const zoomedCapture = await page.evaluate(() => {
      const st = (window as unknown as { lastReaderState?: { capture?: () => { page: number; left: number; top: number } | null } }).lastReaderState;
      return st?.capture?.() ?? null;
    });
    expect(zoomedCapture).not.toBeNull();
    expect(zoomedCapture!.left).toBeGreaterThanOrEqual(300);
    await page.locator("#paper").evaluate((root) => {
      root.scrollLeft = 0;
    });
    await page.evaluate((pos) => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "jump", page: pos.page, left: pos.left, top: pos.top },
        }),
      );
    }, zoomedCapture!);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const root = document.getElementById("paper")!.getBoundingClientRect();
          const rightCard = document.querySelector<HTMLElement>('.paper .change[data-stop="1"]')!.getBoundingClientRect();
          return rightCard.right > root.left && rightCard.left < root.right;
        }),
      )
      .toBe(true);

    // Accept the visible right-column edit via keyboard.
    await expect(page.locator('.paper .change[data-stop="1"]')).toHaveClass(/current/);
    await page.locator("#paper").focus();
    await page.keyboard.press("a");
    await expect.poll(() => decisionPayloads.length).toBe(1);
    expect(decisionPayloads[0].changes).toEqual(["u-pan-right"]);
    // Immediately interrupt auto-advance to u-pan-left (within < 200ms, inside
    // the 800ms window) by panning so ~80px of u-pan-left's trailing whitespace
    // remains in the viewport while all its text is offscreen to the left, and
    // verify pressing A is still blocked.
    await expect(page.locator('.paper .change[data-stop="0"]')).toHaveClass(/current/);
    await page.locator("#paper").evaluate((root) => {
      root.dispatchEvent(new WheelEvent("wheel", { deltaX: 600, bubbles: true }));
      const card = root.querySelector<HTMLElement>('.paper .change[data-stop="0"]')!;
      const strip = card.querySelector<HTMLElement>(".side .pdf-strip")!;
      const rBox = root.getBoundingClientRect(),
        sBox = strip.getBoundingClientRect();
      root.scrollLeft = root.scrollLeft + (sBox.right - rBox.left) - 80;
    });
    await expect
      .poll(() =>
        page.evaluate(() => {
          const root = document.getElementById("paper")!.getBoundingClientRect();
          const strip = document.querySelector<HTMLElement>('.paper .change[data-stop="0"] .side .pdf-strip')!;
          const sBox = strip.getBoundingClientRect();
          const tr = Number(strip.dataset.textRight ?? 1);
          const textRight = sBox.left + tr * sBox.width;
          return sBox.right > root.left + 60 && textRight <= root.left;
        }),
      )
      .toBe(true);
    await page.locator("#paper").focus();
    await page.keyboard.press("a");
    await page.waitForTimeout(200);
    expect(decisionPayloads).toHaveLength(1);

    // High-zoom bookmark on an unchanged full-width page (page 2) with only
    // the right half horizontally visible must still capture left >= 300 and
    // restore horizontal scroll when jumping back from scrollLeft = 0.
    await page.locator("#paper").evaluate((root) => {
      const page2 = root.querySelector<HTMLElement>('.paper-page[data-page="1"]')!;
      const rBox = root.getBoundingClientRect(), pBox = page2.getBoundingClientRect();
      root.scrollTop = root.scrollTop + (pBox.top - rBox.top) + 40;
      root.scrollLeft = root.scrollWidth;
    });
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const st = (window as unknown as { lastReaderState?: { page?: number; capture?: () => { page: number; left: number; top: number } | null } }).lastReaderState;
          return st?.page === 2 ? (st.capture?.() ?? null) : null;
        }),
      )
      .not.toBeNull();
    const page2Capture = await page.evaluate(() => {
      const st = (window as unknown as { lastReaderState?: { capture?: () => { page: number; left: number; top: number } | null } }).lastReaderState;
      return st?.capture?.() ?? null;
    });
    expect(page2Capture!.page).toBe(2);
    expect(page2Capture!.left).toBeGreaterThanOrEqual(250);
    await page.locator("#paper").evaluate((root) => {
      root.scrollLeft = 0;
    });
    await page.evaluate((pos) => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "jump", page: pos.page, left: pos.left, top: pos.top },
        }),
      );
    }, page2Capture!);
    await expect
      .poll(() => page.locator("#paper").evaluate((root) => root.scrollLeft))
      .toBeGreaterThan(200);

    // Cropped unchanged page 2 ([0.5, 0, 1, 1]) at 3x zoom must still capture
    // PDF x >= 300 (relative to full page, not the cropped slice) so uncropping
    // and jumping back restores the right half.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "crop", crop: [0.5, 0, 1, 1] },
        }),
      );
    });
    await page.locator("#paper").evaluate((root) => {
      const page2 = root.querySelector<HTMLElement>('.paper-page[data-page="1"]')!;
      const rBox = root.getBoundingClientRect(), pBox = page2.getBoundingClientRect();
      root.scrollTop = root.scrollTop + (pBox.top - rBox.top) + 40;
      root.scrollLeft = Math.round((root.scrollWidth - root.clientWidth) * 0.4);
    });
    await page.waitForTimeout(100);
    const croppedPage2 = await page.evaluate(() => {
      const st = (window as unknown as { lastReaderState?: { capture?: () => { page: number; left: number; top: number } | null } }).lastReaderState;
      return st?.capture?.() ?? null;
    });
    expect(croppedPage2).not.toBeNull();
    expect(croppedPage2!.page).toBe(2);
    expect(croppedPage2!.left).toBeGreaterThan(320);
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "crop", crop: [0, 0, 1, 1] },
        }),
      );
    });
    await page.locator("#paper").evaluate((root) => {
      root.scrollLeft = 0;
    });
    await page.evaluate((pos) => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "jump", page: pos.page, left: pos.left, top: pos.top },
        }),
      );
    }, croppedPage2!);
    await expect
      .poll(() => page.locator("#paper").evaluate((root) => root.scrollLeft))
      .toBeGreaterThan(500);

    // Find at 300% zoom from scrollLeft = 0 must scroll horizontally to reveal
    // a right-column match instead of leaving it offscreen.
    await page.locator("#paper").evaluate((root) => {
      root.scrollTop = 0;
      root.scrollLeft = 0;
    });
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "find", query: "RIGHT PAN 10", again: false, previous: false },
        }),
      );
    });
    await expect
      .poll(() =>
        page.evaluate(() => {
          const root = document.getElementById("paper")!.getBoundingClientRect();
          const mark = document.querySelector<HTMLElement>(".paper-find-mark.selected")?.getBoundingClientRect();
          return Boolean(
            mark &&
              mark.right > root.left &&
              mark.left < root.right &&
              mark.bottom > root.top &&
              mark.top < root.bottom,
          );
        }),
      )
      .toBe(true);
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "closeFind" },
        }),
      );
    });

    // Near-half crop [0.49, 0, 1, 1] leaves only a 6pt left sliver; bookmark
    // capture must ignore that sliver and report the visible right column.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "zoom", value: "page-width" },
        }),
      );
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "crop", crop: [0.49, 0, 1, 1] },
        }),
      );
    });
    await page.locator("#paper").evaluate((root) => {
      root.scrollTop = 200;
      root.scrollLeft = 0;
    });
    await expect
      .poll(() =>
        page.evaluate(() => {
          const st = (window as unknown as { lastReaderState?: { capture?: () => { page: number; left: number; top: number } | null } }).lastReaderState;
          return st?.capture?.()?.left ?? -1;
        }),
      )
      .toBeGreaterThanOrEqual(300);

    // On a centered desktop page (1440px viewport) with a 30.5% left crop
    // (visLeft = 183pt), u-pan-left stays current, rendered, and vertically
    // onscreen (blockReadableInCrop is true), while .side clips its glyphs to
    // <48px even though the unclipped glyph box lies inside #paper; keyboard A
    // must remain blocked strictly by the .side clipping intersection.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "zoom", value: "1" },
        }),
      );
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "crop", crop: [0.305, 0, 1, 1] },
        }),
      );
    });
    await expect(page.locator('.paper .change[data-stop="0"]')).toHaveClass(/current/);
    await expect(page.locator('.paper .change[data-stop="0"]')).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(() => {
          const root = document.getElementById("paper")!.getBoundingClientRect();
          const card = document.querySelector<HTMLElement>('.paper .change[data-stop="0"]');
          const strip = card?.querySelector<HTMLElement>(".side .pdf-strip");
          const side = strip?.closest<HTMLElement>(".side");
          if (!card || !strip || !side) return null;
          const cBox = card.getBoundingClientRect(),
            sBox = strip.getBoundingClientRect(),
            clip = side.getBoundingClientRect();
          const tl = Number(strip.dataset.textLeft ?? 0),
            tr = Number(strip.dataset.textRight ?? 1);
          const rawLeft = sBox.left + tl * sBox.width,
            rawRight = sBox.left + tr * sBox.width;
          const unclippedInRoot = Math.max(0, Math.min(rawRight, root.right) - Math.max(rawLeft, root.left));
          const clippedInRoot = Math.max(
            0,
            Math.min(Math.min(rawRight, clip.right), root.right) -
              Math.max(Math.max(rawLeft, clip.left), root.left),
          );
          return {
            verticalOnscreen: cBox.bottom > root.top && cBox.top < root.bottom,
            unclippedInRoot,
            clippedInRoot,
          };
        }),
      )
      .toMatchObject({ verticalOnscreen: true });
    const clipMetrics = await page.evaluate(() => {
      const root = document.getElementById("paper")!.getBoundingClientRect();
      const strip = document.querySelector<HTMLElement>('.paper .change[data-stop="0"] .side .pdf-strip')!;
      const side = strip.closest<HTMLElement>(".side")!;
      const sBox = strip.getBoundingClientRect(),
        clip = side.getBoundingClientRect();
      const tl = Number(strip.dataset.textLeft ?? 0),
        tr = Number(strip.dataset.textRight ?? 1);
      const rawLeft = sBox.left + tl * sBox.width,
        rawRight = sBox.left + tr * sBox.width;
      return {
        unclippedInRoot: Math.max(0, Math.min(rawRight, root.right) - Math.max(rawLeft, root.left)),
        clippedInRoot: Math.max(
          0,
          Math.min(Math.min(rawRight, clip.right), root.right) -
            Math.max(Math.max(rawLeft, clip.left), root.left),
        ),
      };
    });
    expect(clipMetrics.unclippedInRoot).toBeGreaterThanOrEqual(48);
    expect(clipMetrics.clippedInRoot).toBeLessThan(48);
    await page.locator("#paper").focus();
    await page.keyboard.press("a");
    await page.waitForTimeout(150);
    expect(decisionPayloads).toHaveLength(1);

    // Narrow <72pt crop [0.05, 0, 0.15, 1] suppresses the left-column card
    // while keeping x=30..90pt visible; underlying revised PDF text for that
    // cut must be restored into the PDF context instead of disappearing.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "crop", crop: [0.05, 0, 0.15, 1] },
        }),
      );
    });
    await expect(page.locator('.paper .change[data-stop="0"]')).toBeHidden();
    await expect
      .poll(() =>
        page.evaluate(() => {
          const slices = [...document.querySelectorAll<HTMLElement>('.paper-page[data-page="0"] .paper-slice')];
          const hit = slices.find((el) => (el.querySelector(".textLayer")?.textContent ?? "").includes("LEFT PAN 04"));
          if (!hit) return false;
          const ctx = hit.closest<HTMLElement>(".paper-context");
          const canvas = hit.querySelector<HTMLCanvasElement>("canvas");
          const rect = canvas?.getBoundingClientRect();
          return Boolean(
            ctx &&
              ctx.dataset.blank !== "true" &&
              getComputedStyle(ctx).display !== "none" &&
              canvas &&
              canvas.width > 0 &&
              canvas.height > 0 &&
              rect &&
              rect.width > 0 &&
              rect.height > 0,
          );
        }),
      )
      .toBe(true);

    // A source-editor comment request for a cropped-hidden left change must
    // target that left change's own stop and quote, never the visible right card.
    const commentTarget = await page.evaluate(async (round) => {
      const detail = await new Promise<{ stop: number; changes: string[]; whole?: { quote?: string } } | null>((resolve) => {
        const handler = (e: Event) => {
          e.preventDefault();
          window.removeEventListener("papilot:review:comment", handler);
          resolve((e as CustomEvent).detail);
        };
        window.addEventListener("papilot:review:comment", handler);
        window.dispatchEvent(
          new CustomEvent("papilot:review:pdf-reader-command", {
            detail: { type: "crop", crop: [0.5, 0, 1, 1] },
          }),
        );
        setTimeout(() => {
          window.dispatchEvent(
            new CustomEvent("latex-review:decide", {
              detail: { round, changes: ["u-pan-left"], action: "comment" },
            }),
          );
        }, 80);
        setTimeout(() => resolve(null), 1500);
      });
      return detail;
    }, roundNumber);
    expect(commentTarget).not.toBeNull();
    expect(commentTarget!.stop).toBe(0);
    expect(commentTarget!.changes).toEqual(["u-pan-left"]);
    expect(commentTarget!.whole?.quote).toContain("LEFT PAN 04");

    // Rejecting u-pan-left and applying the same narrow [0.05, 0, 0.15, 1] crop
    // must keep its original ("PREV PAN 04") Before strip visible and never
    // resurrect the rejected revised ("LEFT PAN 04") PDF text.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "crop", crop: [0, 0, 1, 1] },
        }),
      );
    });
    await expect(page.locator('.paper .change[data-stop="0"]')).toBeVisible();
    await page.locator('.paper .change[data-stop="0"] .actions button[aria-label="Reject"], .paper .change[data-stop="0"] button:has-text("Reject")').first().click();
    await expect.poll(() => decisionPayloads.length).toBe(2);
    expect(decisionPayloads[1]).toMatchObject({ changes: ["u-pan-left"], action: "reject" });
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "crop", crop: [0.05, 0, 0.15, 1] },
        }),
      );
    });
    await expect(page.locator('.paper .change[data-stop="0"]')).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(() => {
          const card = document.querySelector<HTMLElement>('.paper .change[data-stop="0"]');
          const beforeVisible = Boolean(
            card &&
              !card.closest("[hidden]") &&
              (card.querySelector(".side.before")?.textContent ?? "").includes("PREV PAN 04"),
          );
          const revisedResurrected = [
            ...document.querySelectorAll<HTMLElement>('.paper-page[data-page="0"] .paper-slice'),
          ].some((el) => {
            const ctx = el.closest<HTMLElement>(".paper-context");
            return (
              ctx &&
              getComputedStyle(ctx).display !== "none" &&
              (el.querySelector(".textLayer")?.textContent ?? "").includes("LEFT PAN 04")
            );
          });
          return { beforeVisible, revisedResurrected };
        }),
      )
      .toEqual({ beforeVisible: true, revisedResurrected: false });

    // Switching from full paper (right column) to side-by-side at 150% zoom in
    // a 1000px viewport and back must keep the right column visible and preserve
    // its horizontal coordinate across the handoff.
    await page.setViewportSize({ width: 1000, height: 700 });
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "crop", crop: [0, 0, 1, 1] },
        }),
      );
    });
    await expect(page.locator(".paper[data-cropped]")).toHaveCount(0);
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "zoom", value: "1.5" },
        }),
      );
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "jump", page: 1, left: 300, top: 400 },
        }),
      );
    });
    await expect
      .poll(() =>
        page.evaluate(() => {
          const st = (window as unknown as { lastReaderState?: { capture?: () => { page: number; left: number; top: number } | null } }).lastReaderState;
          return st?.capture?.()?.left ?? -1;
        }),
      )
      .toBeGreaterThanOrEqual(280);
    const sideToggle = page.getByRole("button", { name: "Side by side" });
    await sideToggle.click();
    await expect(page.locator(".compare-row")).toHaveCount(2);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const st = (window as unknown as { lastReaderState?: { capture?: () => { page: number; left: number; top: number } | null } }).lastReaderState;
          return st?.capture?.()?.left ?? -1;
        }),
      )
      .toBeGreaterThanOrEqual(280);
    await sideToggle.click();
    await expect(page.locator(".paper-page")).toHaveCount(2);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const st = (window as unknown as { lastReaderState?: { capture?: () => { page: number; left: number; top: number } | null } }).lastReaderState;
          return st?.capture?.()?.left ?? -1;
        }),
      )
      .toBeGreaterThanOrEqual(280);

    // Clicking the right column beneath a visible spanning title without
    // scrolling must immediately refresh the handoff spot so switching to Side
    // by side preserves the right column.
    expect(pageColumns?.[0]?.spanning.length ?? 0).toBeGreaterThan(0);
    await expect(page.locator('.paper-page[data-page="0"] > [data-pdf-top]')).toHaveCount(1);
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "zoom", value: "page-width" },
        }),
      );
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "jump", page: 1, left: 0, top: 795 },
        }),
      );
    });
    await expect
      .poll(() =>
        page.evaluate(() => {
          const st = (window as unknown as { lastReaderState?: { capture?: () => { page: number; left: number; top: number } | null } }).lastReaderState;
          const title = document.querySelector<HTMLElement>('.paper-page[data-page="0"] > [data-pdf-top]')?.getBoundingClientRect();
          const root = document.getElementById("paper")!.getBoundingClientRect();
          return {
            left: st?.capture?.()?.left ?? -1,
            titleVisible: Boolean(title && title.bottom > root.top + 1 && title.top < root.bottom),
          };
        }),
      )
      .toEqual({ left: 0, titleVisible: true });
    await page.locator('.paper-page[data-page="0"] .paper-column[data-column="1"]').first().click({ position: { x: 20, y: 20 } });
    await sideToggle.click();
    await expect(page.locator(".compare-row")).toHaveCount(2);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const st = (window as unknown as { lastReaderState?: { capture?: () => { page: number; left: number; top: number } | null } }).lastReaderState;
          return st?.capture?.()?.left ?? -1;
        }),
      )
      .toBeGreaterThanOrEqual(280);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test("side by side shows both versions' whole pages, paired with a blank page, and a change's bar opens its decisions", async ({ page }) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "review-compare-pages-"));
  // The old version has one page; the new one rewords a line and adds a page.
  const write = (name: string, pages: string[][]) => {
    const bytes = pdfBytes(pages.map(lines => lines.map((line, row) => `BT /F1 12 Tf 60 ${740 - row * 24} Td (${line}) Tj ET\n`).join("")), [612, 792]);
    fs.writeFileSync(path.join(folder, name), bytes);
    const document = new PdfDocument(bytes);
    return document;
  };
  const lines = (changed: string) => Array.from({ length: 12 }, (_, row) => row === 5 ? changed : `Unchanged line ${row} of the paper`);
  const oldDocument = write("old.pdf", [lines("The OLD wording of this sentence")]),
    newDocument = write("new.pdf", [lines("The NEW wording of this sentence"), ["Appendix on a page of its own"]]);
  let block: ChangeBlock;
  try {
    const oldRect = oldDocument.page(0).search("OLD wording")[0], newRect = newDocument.page(0).search("NEW wording")[0];
    const line = (rect: Rect): Rect => [0, rect[1] - 4, 612, rect[3] + 4];
    block = renderDocument(
      { document: oldDocument, outline: [] } as unknown as Build,
      { document: newDocument, outline: [] } as unknown as Build,
      [{ id: "fixture", file: "paper.tex", comparison: "text", aligned: true, pairs: [{
        old: { page: 0, clip: line(oldRect), label: "1" }, new: { page: 0, clip: line(newRect), label: "1" }, group: 0,
        before_marks: [{ kind: "removed", rect: oldRect }], after_marks: [{ kind: "added", rect: newRect }],
      }] }],
      new Strips(folder),
      () => false,
    ).loose[0];
  } finally {
    oldDocument.close(); newDocument.close();
  }
  try {
    let oldRequests = 0;
    await page.route("**/compare-fixture/*", async (route) => {
      const name = path.basename(new URL(route.request().url()).pathname);
      if (name === "old.pdf") oldRequests++;
      await route.fulfill({ body: fs.readFileSync(path.join(folder, name)), contentType: name.endsWith(".pdf") ? "application/pdf" : "image/svg+xml" });
    });
    await page.route(/\/api\/tasks\/tighten-design\/rounds\/\d+$/, async (route) => {
      const detail = (await (await route.fetch()).json()) as RoundDetail;
      const unit = { ...detail.units[0], visual: "text" as const, effects: undefined },
        added = { ...detail.units[1], visual: "text" as const, effects: undefined };
      // A second change: the appendix the new version adds, on its own page.
      const appendix: ChangeBlock = { ...block, units: [added.id], before: [], after: [{ ...block.after[0], page: 2, label: "2", top: 40, height: 24 }] };
      await route.fulfill({ json: { ...detail, units: [unit, added], sections: [], loose: [{ ...block, units: [unit.id] }, appendix],
        pdf: "/compare-fixture/new.pdf", pdfBefore: "/compare-fixture/old.pdf", files: "/compare-fixture/", passes: undefined, references: undefined } });
    });
    await page.goto("/?task=tighten-design");
    await expect(page.locator(".paper .change").first()).toBeVisible();
    const toggle = page.getByRole("button", { name: "Side by side", exact: true });
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    // Commenting on the whole change from its card quotes the words it prints.
    await page.evaluate(() => window.addEventListener("papilot:review:comment", (event) => {
      event.preventDefault(); (window as unknown as { commented: unknown }).commented = (event as CustomEvent).detail;
    }, { once: true }));
    await page.locator('.paper .change[data-stop="0"]').getByRole("button", { name: "Comment", exact: true }).click();
    const stackedQuote = await page.evaluate(() => (window as unknown as { commented: { whole: { quote: string } } }).commented.whole.quote);
    expect(stackedQuote).toContain("NEW wording");
    // A review that stays stacked never asks for the old version.
    await expect.poll(() => page.locator(".paper-page canvas").count()).toBeGreaterThan(0);
    expect(oldRequests).toBe(0);
    // The workspace's page controls follow either layout and are never
    // cleared while switching. Side by side defaults to fit page even when
    // single-page zoom or a legacy saved compare place recorded fit width.
    await page.evaluate(() => {
      localStorage.setItem("papilot:pdf-zoom", "page-width");
      localStorage.setItem("papilot:review:/:tighten-design:compare:1", JSON.stringify({ anchor: "0:0", offset: 0, top: 0, left: 0, zoom: "page-width" }));
      const seen: (number | null)[] = [];
      const zooms: (string | null)[] = [];
      (window as unknown as { readerStates: typeof seen; readerZooms: typeof zooms }).readerStates = seen;
      (window as unknown as { readerStates: typeof seen; readerZooms: typeof zooms }).readerZooms = zooms;
      window.addEventListener("papilot:review:pdf-reader-state", (event) => {
        const detail = (event as CustomEvent<{ pages: number; zoom: { value: string } } | null>).detail;
        seen.push(detail?.pages ?? null);
        zooms.push(detail?.zoom?.value ?? null);
      });
    });
    await toggle.click();
    // Two rows of pages: the changed pages together, then the new appendix
    // beside a blank page.
    const rows = page.locator(".compare-row");
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0).locator(".compare-page:not(.compare-blank)")).toHaveCount(2);
    await expect(rows.nth(1).locator('.compare-blank')).toHaveCount(1);
    await expect(rows.nth(1).locator('.compare-page[data-side="after"]')).toHaveCount(1);
    await expect.poll(() => page.locator(".compare-page canvas").count()).toBe(3);
    await expect.poll(() => page.locator(".compare-page .textLayer span").count()).toBeGreaterThan(0);
    await expect.poll(() => page.evaluate(() => (window as unknown as { readerZooms: (string | null)[] }).readerZooms.at(-1))).toBe("page-fit");
    await expect.poll(() => page.locator("#paper").evaluate((root) => {
      const pages = [...(root.querySelector('.compare-row')?.querySelectorAll('.compare-page:not(.compare-blank)') ?? [])];
      const viewport = root.getBoundingClientRect();
      return pages.length === 2 && pages.every((el) => {
        const box = el.getBoundingClientRect();
        return box.height <= root.clientHeight + 1 && box.width <= root.clientWidth + 1
          && box.top >= viewport.top - 1 && box.bottom <= viewport.bottom + 1
          && box.left >= viewport.left - 1 && box.right <= viewport.right + 1;
      });
    })).toBe(true);
    expect(await page.evaluate(() => localStorage.getItem("papilot:pdf-zoom"))).toBe("page-width");
    // The change is marked on both pages, level with each other.
    const marks = page.locator(".compare-mark");
    await expect(marks.locator('rect[fill="#c72938"]')).toHaveCount(1);
    await expect(marks.locator('path[stroke="#c72938"]')).toHaveCount(1);
    await expect(rows.nth(0).locator('.compare-mark rect[fill="#1f8c52"]')).toHaveCount(1);
    await expect(rows.nth(1).locator('.compare-mark rect[fill="#1f8c52"]')).toHaveCount(1);
    await expect(marks).toHaveCount(3);
    const [before, after] = await marks.evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().toJSON()));
    expect(Math.abs(before.top - after.top)).toBeLessThan(2);
    expect(before.right).toBeLessThan(after.left);
    // The review opens on the change, its lines shaded on both pages. A click
    // on its bar opens its decisions; another deselects it.
    const bar = page.getByRole("button", { name: "Change 1", exact: true }), decisions = page.locator(".compare-panel");
    await expect(page.locator(".compare-mark.current .compare-shade")).toHaveCount(2);
    await bar.click();
    for (const name of ["Accept", "Reject", "Comment", "Copy reference"])
      await expect(decisions.getByRole("button", { name, exact: true })).toBeVisible();
    await expect(decisions.getByRole("button", { name: "Show LaTeX source", exact: true })).toHaveCount(0);
    await page.evaluate(() => { document.documentElement.dataset.papilotSource = "1"; });
    await expect(decisions.getByRole("button", { name: "Show LaTeX source", exact: true })).toBeVisible();
    // A host that takes the comment over finds no change card in this view,
    // so the event names the whole change's place and text itself.
    // It quotes the words the stacked card's crops print.
    await page.evaluate(() => window.addEventListener("papilot:review:comment", (event) => {
      event.preventDefault(); (window as unknown as { commented: unknown }).commented = (event as CustomEvent).detail;
    }, { once: true }));
    await decisions.getByRole("button", { name: "Comment", exact: true }).click();
    expect(await page.evaluate(() => (window as unknown as { commented: unknown }).commented)).toMatchObject({ stop: 0, whole: { where: expect.stringMatching(/^After · /), quote: stackedQuote } });
    await page.screenshot({ path: ".cache/browser-compare-pages.png" });
    await bar.click();
    await expect(page.locator(".compare-mark.current")).toHaveCount(0);
    await expect(decisions).toHaveCount(0);
    // Escape closes the help over the review before it deselects anything.
    await bar.click();
    await page.keyboard.press("?");
    await expect(page.locator(".help-backdrop")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".help-backdrop")).toHaveCount(0);
    await expect(decisions).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".compare-mark.current")).toHaveCount(0);
    await expect(decisions).toHaveCount(0);
    // With nothing selected, a shortcut decides nothing.
    await page.keyboard.press("a");
    await page.waitForTimeout(300);
    await expect(page.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "0");
    // Reading on to the next change selects nothing: change 1 stays the
    // review's change while change 2 comes into view.
    await bar.click();
    await page.locator("#paper").evaluate((root) => root.scrollTo(0, root.scrollHeight));
    await expect(page.getByRole("button", { name: "Change 2", exact: true })).toBeInViewport();
    await page.waitForTimeout(300);
    await expect(page.locator(".compare-spot.current")).toHaveAttribute("data-stop", "0");
    await expect(page.locator(".change-nav-position")).toHaveAttribute("title", "Change 1");
    // Switching back and forth keeps the reader on the new version's pages
    // and keeps stacked and side-by-side zoom preferences independent.
    await toggle.click();
    await expect(page.locator(".paper-page")).toHaveCount(2);
    await expect.poll(() => page.evaluate(() => (window as unknown as { readerZooms: (string | null)[] }).readerZooms.at(-1))).toBe("page-width");
    await toggle.click();
    await expect(page.locator(".compare-row")).toHaveCount(2);
    await expect.poll(() => page.evaluate(() => (window as unknown as { readerZooms: (string | null)[] }).readerZooms.at(-1))).toBe("page-fit");
    // An explicit zoom choice in side by side is remembered for side by side
    // without overwriting single-page zoom.
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("papilot:review:pdf-reader-command", { detail: { type: "zoom", value: "page-width" } })));
    await expect.poll(() => page.evaluate(() => (window as unknown as { readerZooms: (string | null)[] }).readerZooms.at(-1))).toBe("page-width");
    expect(await page.evaluate(() => localStorage.getItem("papilot:pdf-compare-zoom"))).toBe("page-width");
    expect(await page.evaluate(() => localStorage.getItem("papilot:pdf-zoom"))).toBe("page-width");
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("papilot:review:pdf-reader-command", { detail: { type: "zoom", value: "1.25" } })));
    await expect.poll(() => page.evaluate(() => (window as unknown as { readerZooms: (string | null)[] }).readerZooms.at(-1))).toBe("1.25");
    expect(await page.evaluate(() => localStorage.getItem("papilot:pdf-compare-zoom"))).toBe("1.25");
    expect(await page.evaluate(() => localStorage.getItem("papilot:pdf-zoom"))).toBe("page-width");
    await page.waitForTimeout(300);
    const states = await page.evaluate(() => (window as unknown as { readerStates: (number | null)[] }).readerStates);
    expect(states.length).toBeGreaterThan(0);
    expect(states).toEqual(states.map(() => 2));
    // The choice is remembered; narrow windows keep the stacked layout.
    await page.reload();
    await expect(page.locator(".compare-row")).toHaveCount(2);
    await page.evaluate(() => {
      (window as unknown as { reloadedZoom?: string }).reloadedZoom = undefined;
      window.addEventListener("papilot:review:pdf-reader-state", (event) => {
        (window as unknown as { reloadedZoom?: string }).reloadedZoom = (event as CustomEvent<{ zoom: { value: string } } | null>).detail?.zoom?.value;
      });
      window.dispatchEvent(new CustomEvent("papilot:review:pdf-reader-command", { detail: { type: "state" } }));
    });
    await expect.poll(() => page.evaluate(() => (window as unknown as { reloadedZoom?: string }).reloadedZoom)).toBe("1.25");
    await page.setViewportSize({ width: 600, height: 1000 });
    await expect(page.locator(".compare-row")).toHaveCount(0);
    await expect(toggle).toHaveCount(0);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test("cross-page deletion with removed continuation page stays visible under left and narrow crops", async ({
  page,
}) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "review-cross-page-del-"));
  let page1 = "",
    page2 = "";
  for (const [side, x] of [
    ["LEFT", 35],
    ["RIGHT", 335],
  ] as const)
    for (let row = 0; row < 16; row++) {
      page1 += `BT /F1 10 Tf ${x} ${740 - row * 40} Td (${side} PAGE1 ${String(row).padStart(2, "0")} overlapping column body text) Tj ET\n`;
      page2 += `BT /F1 10 Tf ${x} ${740 - row * 40} Td (${side} PAGE2 ${String(row).padStart(2, "0")} overlapping column deleted tail) Tj ET\n`;
    }
  const oldBytes = pdfBytes([page1, page2], [600, 800]),
    newBytes = pdfBytes([page1], [600, 800]);
  fs.writeFileSync(path.join(folder, "old.pdf"), oldBytes);
  fs.writeFileSync(path.join(folder, "paper.pdf"), newBytes);
  const oldDoc = new PdfDocument(oldBytes),
    newDoc = new PdfDocument(newBytes);
  let anchorBlock: ChangeBlock, delBlock: ChangeBlock, pageColumns: RoundDetail["pageColumns"];
  try {
    const p1Left = newDoc.page(0).search("LEFT PAGE1 02")[0],
      p1Right = oldDoc.page(0).search("RIGHT PAGE1 12")[0],
      p2Left = oldDoc.page(1).search("LEFT PAGE2 01")[0];
    const rendered = renderDocument(
      { document: oldDoc, outline: [] } as unknown as Build,
      { document: newDoc, outline: [] } as unknown as Build,
      [
        {
          id: "anchor-left",
          file: "paper.tex",
          comparison: "text",
          aligned: true,
          pairs: [
            {
              old: { page: 0, clip: p1Left, label: "1" },
              new: { page: 0, clip: p1Left, label: "1" },
              group: 0,
              before_marks: [],
              after_marks: [{ kind: "added", rect: p1Left }],
            },
          ],
        },
        {
          id: "cross-del",
          file: "paper.tex",
          comparison: "text",
          aligned: true,
          pairs: [
            {
              old: { page: 0, clip: p1Right, label: "1" },
              new: null,
              group: 0,
              before_marks: [{ kind: "removed", rect: p1Right }],
              after_marks: [],
            },
            {
              old: { page: 1, clip: p2Left, label: "2" },
              new: null,
              group: 0,
              before_marks: [{ kind: "removed", rect: p2Left }],
              after_marks: [],
            },
          ],
        },
      ],
      new Strips(folder),
      () => false,
    );
    [anchorBlock, delBlock] = rendered.loose;
    pageColumns = rendered.pageColumns;
    expect(delBlock.before).toHaveLength(2);
    expect(delBlock.before.every((s) => s.width <= 304)).toBe(true);
  } finally {
    oldDoc.close();
    newDoc.close();
  }
  const decisions: Record<string, string> = {
    "u-anchor-left": "pending",
    "u-cross-del": "pending",
  };
  let baseState: Record<string, unknown> | null = null;
  try {
    await page.route("**/cross-page-del-fixture/*", async (route) => {
      const name = path.basename(new URL(route.request().url()).pathname);
      await route.fulfill({
        body: fs.readFileSync(path.join(folder, name)),
        contentType: name.endsWith(".pdf") ? "application/pdf" : "image/svg+xml",
      });
    });
    await page.route(/\/api\/tasks\/tighten-design\/decide$/, async (route) => {
      const body = route.request().postDataJSON() as { changes: string[]; action: string };
      for (const id of body.changes) decisions[id] = body.action === "reject" ? "rejected" : "accepted";
      await route.fulfill({
        status: 200,
        json: { ...(baseState ?? {}), decisions: { ...decisions } },
      });
    });
    await page.route(/\/api\/tasks\/tighten-design\/rounds\/\d+$/, async (route) => {
      const detail = (await (await route.fetch()).json()) as RoundDetail;
      const base = detail.units[0];
      await route.fulfill({
        json: {
          ...detail,
          units: [
            {
              ...base,
              id: "u-anchor-left",
              source: "anchor-left",
              visual: "text" as const,
              effects: undefined,
            },
            {
              ...base,
              id: "u-cross-del",
              source: "cross-del",
              visual: "text" as const,
              effects: undefined,
            },
          ],
          sections: [],
          loose: [
            { ...anchorBlock, units: ["u-anchor-left"] },
            { ...delBlock, units: ["u-cross-del"] },
          ],
          pageColumns,
          pdf: "/cross-page-del-fixture/paper.pdf",
          pdfBefore: "/cross-page-del-fixture/old.pdf",
          files: "/cross-page-del-fixture/",
          passes: undefined,
          references: undefined,
          partial: false,
          errors: [],
        },
      });
    });
    await page.route(/\/api\/tasks\/tighten-design\/state(\?.*)?$/, async (route) => {
      const state = await (await route.fetch()).json();
      baseState = state;
      await route.fulfill({ json: { ...state, decisions: { ...decisions } } });
    });

    await page.setViewportSize({ width: 1200, height: 800 });
    await page.goto("/?task=tighten-design");
    await expect(page.locator('.paper .change[data-stop="1"]')).toBeVisible();

    // Pending state under normal left crop [0, 0, 0.5, 1]: card rehomes to left
    // column and remains visible.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "crop", crop: [0, 0, 0.5, 1] },
        }),
      );
    });
    await expect(page.locator('.paper-column[data-column="0"] .change[data-stop="1"]')).toBeVisible();

    // Pending state under narrow left crop [0.05, 0, 0.15, 1] (60pt < 72pt):
    // card is placed in left column but suppressed because it is pending.
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "crop", crop: [0.05, 0, 0.15, 1] },
        }),
      );
    });
    await expect(page.locator('.paper-column[data-column="0"] .change[data-stop="1"]')).toBeHidden();

    // Reject under normal left crop, then verify the rejected card stays
    // visible under BOTH [0, 0, 0.5, 1] and narrow [0.05, 0, 0.15, 1].
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "crop", crop: [0, 0, 0.5, 1] },
        }),
      );
    });
    const delCard = page.locator('.paper-column[data-column="0"] .change[data-stop="1"]');
    await expect(delCard).toBeVisible();
    await delCard.click();
    await expect(delCard).toHaveClass(/current/);
    await delCard.getByRole("button", { name: "Reject" }).click();
    await expect(delCard).toHaveAttribute("data-state", "rejected");
    await expect(delCard).toBeVisible();

    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("papilot:review:pdf-reader-command", {
          detail: { type: "crop", crop: [0.05, 0, 0.15, 1] },
        }),
      );
    });
    await expect(delCard).toBeVisible();
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test("full-paper review keeps text layers and selections intact across unchanged state polls", async ({
  page,
}) => {
  const bytes = pdfBytes([
    "BT /F1 12 Tf 60 520 Td (Unchanged passage before any edits on this page.) Tj ET\n",
  ]);
  let stateRequests = 0;
  await page.route("**/poll-fixture/paper.pdf", async (route) => {
    await route.fulfill({ body: bytes, contentType: "application/pdf" });
  });
  await page.route(/\/api\/tasks\/tighten-design\/rounds\/\d+$/, async (route) => {
    const detail = (await (await route.fetch()).json()) as RoundDetail;
    await route.fulfill({
      json: {
        ...detail,
        pdf: "/poll-fixture/paper.pdf",
        passes: undefined,
      },
    });
  });
  await page.route(/\/api\/tasks\/tighten-design\/state(\?.*)?$/, async (route) => {
    stateRequests++;
    const response = await route.fetch();
    await route.fulfill({ response });
  });
  await page.goto("/?task=tighten-design");
  const firstSpan = page
    .locator(".paper-slice .textLayer span")
    .filter({ hasText: /Unchanged/ })
    .first();
  await expect(firstSpan).toBeVisible();
  await firstSpan.scrollIntoViewIfNeeded();
  await firstSpan.dblclick();
  const initialSelection = await page.evaluate(() => getSelection()?.toString() ?? "");
  expect(initialSelection).toMatch(/\w{3,}/);

  // Track whether any existing .paper-slice .textLayer is removed while polling.
  await page.evaluate(() => {
    (window as unknown as { __removedTextLayers: number }).__removedTextLayers = 0;
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.removedNodes) {
          if (node instanceof HTMLElement && node.classList.contains("textLayer")) {
            (window as unknown as { __removedTextLayers: number }).__removedTextLayers++;
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });

  const beforePolls = stateRequests;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(() => stateRequests, { timeout: 6000 }).toBeGreaterThanOrEqual(beforePolls + 2);
  await page.waitForTimeout(200);

  const removed = await page.evaluate(
    () => (window as unknown as { __removedTextLayers: number }).__removedTextLayers,
  );
  const currentSelection = await page.evaluate(() => getSelection()?.toString() ?? "");
  expect(removed).toBe(0);
  expect(currentSelection).toBe(initialSelection);
});

test("side-by-side fit page handles a deleted cover page and a taller Before page", async ({ page }) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "review-compare-fit-edge-"));
  const stream = (lines: string[], topY: number) =>
    lines.map((line, row) => `BT /F1 12 Tf 60 ${topY - row * 24} Td (${line}) Tj ET\n`).join("");
  const coverLines = Array.from({ length: 10 }, (_, row) => `Removed cover sheet line ${row} title abstract`);
  const bodyLines = (changed: string) =>
    Array.from({ length: 12 }, (_, row) => (row === 4 ? changed : `Shared manuscript body line ${row} discussion`));
  const oldBytes = pdfBytes([stream(coverLines, 740), stream(bodyLines("OLD portrait wording"), 740)], [612, 792]);
  const newBytes = pdfBytes([stream(bodyLines("NEW landscape wording"), 560)], [792, 612]);
  fs.writeFileSync(path.join(folder, "old.pdf"), oldBytes);
  fs.writeFileSync(path.join(folder, "new.pdf"), newBytes);
  const oldDocument = new PdfDocument(oldBytes), newDocument = new PdfDocument(newBytes);
  let block: ChangeBlock;
  try {
    const oldRect = oldDocument.page(1).search("OLD portrait wording")[0];
    const newRect = newDocument.page(0).search("NEW landscape wording")[0];
    block = renderDocument(
      { document: oldDocument, outline: [] } as unknown as Build,
      { document: newDocument, outline: [] } as unknown as Build,
      [{ id: "fixture", file: "paper.tex", comparison: "text", aligned: true, pairs: [{
        old: { page: 1, clip: [0, oldRect[1] - 4, 612, oldRect[3] + 4], label: "2" },
        new: { page: 0, clip: [0, newRect[1] - 4, 792, newRect[3] + 4], label: "1" },
        group: 0,
        before_marks: [{ kind: "removed", rect: oldRect }],
        after_marks: [{ kind: "added", rect: newRect }],
      }] }],
      new Strips(folder),
      () => false,
    ).loose[0];
  } finally {
    oldDocument.close(); newDocument.close();
  }
  try {
    await page.setViewportSize({ width: 1440, height: 700 });
    await page.route("**/compare-fit-edge/*", async (route) => {
      const name = path.basename(new URL(route.request().url()).pathname);
      await route.fulfill({ body: fs.readFileSync(path.join(folder, name)), contentType: name.endsWith(".pdf") ? "application/pdf" : "image/svg+xml" });
    });
    await page.route(/\/api\/tasks\/tighten-design\/rounds\/\d+$/, async (route) => {
      const detail = (await (await route.fetch()).json()) as RoundDetail;
      const unit = { ...detail.units[0], visual: "text" as const, effects: undefined };
      await route.fulfill({ json: { ...detail, units: [unit], sections: [], loose: [{ ...block, units: [unit.id] }],
        pdf: "/compare-fit-edge/new.pdf", pdfBefore: "/compare-fit-edge/old.pdf", files: "/compare-fit-edge/", passes: undefined, references: undefined } });
    });
    await page.goto("/?task=tighten-design");
    await expect.poll(() => page.locator(".paper-page canvas").count()).toBeGreaterThan(0);
    // Scroll midway down stacked page 1, switch to fit-page side by side, then
    // immediately switch back and verify the original PDF line is preserved.
    await page.evaluate(() => {
      (window as unknown as { latestReader?: { capture?: () => { page: number; left: number; top: number } | null } }).latestReader = undefined;
      window.addEventListener("papilot:review:pdf-reader-state", (event) => {
        const detail = (event as CustomEvent<{ capture?: () => { page: number; left: number; top: number } | null } | null>).detail;
        if (detail) (window as unknown as { latestReader?: typeof detail }).latestReader = detail;
      });
      window.dispatchEvent(new CustomEvent("papilot:review:pdf-reader-command", { detail: { type: "state" } }));
      window.dispatchEvent(new CustomEvent("papilot:review:pdf-reader-command", { detail: { type: "jump", page: 1, left: 0, top: 320 } }));
    });
    const beforeTop = await expect
      .poll(() => page.evaluate(() => (window as unknown as { latestReader?: { capture?: () => { page: number; left: number; top: number } | null } }).latestReader?.capture?.()?.top ?? 999))
      .toBeLessThan(400)
      .then(() => page.evaluate(() => (window as unknown as { latestReader?: { capture?: () => { page: number; left: number; top: number } | null } }).latestReader!.capture!()!.top));
    const toggle = page.getByRole("button", { name: "Side by side", exact: true });
    await toggle.click();
    const rows = page.locator(".compare-row");
    await expect(rows).toHaveCount(2);
    // Row 0 is the deleted cover paired with a blank page; row 1 pairs the
    // portrait Before page with the landscape After page (revised page 1).
    await expect(rows.nth(0).locator(".compare-blank")).toHaveCount(1);
    await expect(rows.nth(1).locator(".compare-page:not(.compare-blank)")).toHaveCount(2);
    await expect.poll(() => page.locator("#paper").evaluate((root) => {
      const targetRow = root.querySelectorAll(".compare-row")[1];
      const pages = [...targetRow.querySelectorAll(".compare-page:not(.compare-blank)")];
      const viewport = root.getBoundingClientRect();
      return root.scrollTop > 0 && pages.length === 2 && pages.every((el) => {
        const box = el.getBoundingClientRect();
        return box.height <= root.clientHeight + 1 && box.width <= root.clientWidth + 1
          && box.top >= viewport.top - 1 && box.bottom <= viewport.bottom + 1
          && box.left >= viewport.left - 1 && box.right <= viewport.right + 1;
      });
    })).toBe(true);
    await toggle.click();
    await expect(page.locator(".paper-page")).toHaveCount(1);
    await expect.poll(() => page.evaluate(() => {
      const top = (window as unknown as { latestReader?: { capture?: () => { page: number; left: number; top: number } | null } }).latestReader?.capture?.()?.top ?? 999;
      return Math.abs(top - 320);
    })).toBeLessThan(20);
    const afterTop = await page.evaluate(() => (window as unknown as { latestReader?: { capture?: () => { page: number; left: number; top: number } | null } }).latestReader!.capture!()!.top);
    expect(Math.abs(afterTop - beforeTop)).toBeLessThan(15);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test("side-by-side fit-page handoff keeps the active page when multiple comparison rows fit", async ({ page }) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "review-compare-multi-row-"));
  const pageStream = (index: number, changed?: string) =>
    Array.from({ length: 12 }, (_, row) =>
      `BT /F1 12 Tf 60 ${560 - row * 24} Td (${row === 4 && changed ? changed : `Landscape page ${index + 1} line ${row} unique${index}w${row}`}) Tj ET\n`,
    ).join("");
  const oldBytes = pdfBytes([pageStream(0, "OLD slide phrase"), pageStream(1), pageStream(2)], [792, 612]);
  const newBytes = pdfBytes([pageStream(0, "NEW slide phrase"), pageStream(1), pageStream(2)], [792, 612]);
  fs.writeFileSync(path.join(folder, "old.pdf"), oldBytes);
  fs.writeFileSync(path.join(folder, "new.pdf"), newBytes);
  const oldDocument = new PdfDocument(oldBytes), newDocument = new PdfDocument(newBytes);
  let block: ChangeBlock;
  try {
    const oldRect = oldDocument.page(0).search("OLD slide phrase")[0];
    const newRect = newDocument.page(0).search("NEW slide phrase")[0];
    block = renderDocument(
      { document: oldDocument, outline: [] } as unknown as Build,
      { document: newDocument, outline: [] } as unknown as Build,
      [{ id: "fixture", file: "paper.tex", comparison: "text", aligned: true, pairs: [{
        old: { page: 0, clip: [0, oldRect[1] - 4, 792, oldRect[3] + 4], label: "1" },
        new: { page: 0, clip: [0, newRect[1] - 4, 792, newRect[3] + 4], label: "1" },
        group: 0,
        before_marks: [{ kind: "removed", rect: oldRect }],
        after_marks: [{ kind: "added", rect: newRect }],
      }] }],
      new Strips(folder),
      () => false,
    ).loose[0];
  } finally {
    oldDocument.close(); newDocument.close();
  }
  try {
    // Tall viewport where multiple landscape comparison rows fit at once.
    await page.setViewportSize({ width: 982, height: 850 });
    await page.route("**/compare-multi-row/*", async (route) => {
      const name = path.basename(new URL(route.request().url()).pathname);
      await route.fulfill({ body: fs.readFileSync(path.join(folder, name)), contentType: name.endsWith(".pdf") ? "application/pdf" : "image/svg+xml" });
    });
    await page.route(/\/api\/tasks\/tighten-design\/rounds\/\d+$/, async (route) => {
      const detail = (await (await route.fetch()).json()) as RoundDetail;
      const unit = { ...detail.units[0], visual: "text" as const, effects: undefined };
      await route.fulfill({ json: { ...detail, units: [unit], sections: [], loose: [{ ...block, units: [unit.id] }],
        pdf: "/compare-multi-row/new.pdf", pdfBefore: "/compare-multi-row/old.pdf", files: "/compare-multi-row/", passes: undefined, references: undefined } });
    });
    await page.goto("/?task=tighten-design");
    await expect.poll(() => page.locator(".paper-page canvas").count()).toBeGreaterThan(0);
    await page.evaluate(() => {
      (window as unknown as { latestReader?: { page: number; capture?: () => { page: number; left: number; top: number } | null } }).latestReader = undefined;
      window.addEventListener("papilot:review:pdf-reader-state", (event) => {
        const detail = (event as CustomEvent<{ page: number; capture?: () => { page: number; left: number; top: number } | null } | null>).detail;
        if (detail) (window as unknown as { latestReader?: typeof detail }).latestReader = detail;
      });
      window.dispatchEvent(new CustomEvent("papilot:review:pdf-reader-command", { detail: { type: "state" } }));
      window.dispatchEvent(new CustomEvent("papilot:review:pdf-reader-command", { detail: { type: "zoom", value: "2" } }));
      window.dispatchEvent(new CustomEvent("papilot:review:pdf-reader-command", { detail: { type: "jump", page: 3, left: 0, top: 400 } }));
    });
    await expect.poll(() => page.evaluate(() => (window as unknown as { latestReader?: { page: number; capture?: () => { page: number; left: number; top: number } | null } }).latestReader?.capture?.())).toMatchObject({ page: 3 });
    const before = await page.evaluate(() => (window as unknown as { latestReader?: { capture?: () => { page: number; left: number; top: number } | null } }).latestReader!.capture!()!);
    expect(Math.abs(before.top - 400)).toBeLessThan(20);
    const toggle = page.getByRole("button", { name: "Side by side", exact: true });
    await toggle.click();
    await expect(page.locator(".compare-row")).toHaveCount(3);
    await expect.poll(() => page.evaluate(() => (window as unknown as { latestReader?: { page: number } }).latestReader?.page)).toBe(3);
    await toggle.click();
    await expect(page.locator(".paper-page")).toHaveCount(3);
    await expect.poll(() => page.evaluate(() => {
      const pos = (window as unknown as { latestReader?: { capture?: () => { page: number; left: number; top: number } | null } }).latestReader?.capture?.();
      return pos ? { page: pos.page, delta: Math.abs(pos.top - 400) } : null;
    })).toEqual({ page: 3, delta: expect.any(Number) });
    const after = await page.evaluate(() => (window as unknown as { latestReader?: { capture?: () => { page: number; left: number; top: number } | null } }).latestReader!.capture!()!);
    expect(after.page).toBe(3);
    expect(Math.abs(after.top - before.top)).toBeLessThan(15);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});
