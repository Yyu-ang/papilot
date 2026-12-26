import { expect, test } from "@playwright/test";
import { createServer } from "vite";

// Mount the real component with controllable PDF promises. A new changes array
// must not be needed to start indexing after the asynchronous open.
test("compare paints before pairing, cancels old work and unlocks only the right pair", async ({ page }) => {
  const mocks: Record<string, string> = {
    "pdfjs-dist/legacy/build/pdf.mjs": `
      export class TextLayer { async render() {} }
      export function getDocument({ url }) {
        const words = url === "insert" ? ["a", "extra", "b", "c"] : ["a", "b", "c"];
        window.opens.push(url);
        return { destroy() { window.closedDocs.push(url) }, promise: Promise.resolve({
          numPages: words.length, getPageLabels: async () => null,
          getPage: async n => ({
            getViewport: () => ({ width: 100, height: 150 }),
            render: () => ({ promise: Promise.resolve(), cancel() {} }),
            getTextContent: async () => {
              window.calls.push(url + n);
              await window.gates[url];
              return { items: [{ str: words[n - 1] }] };
            }
          })
        }) };
      }`,
    "./FullPaper.tsx": "export const CMapData = {}",
    "./full-paper-reader.ts": "export const fullPaperReader = () => ({restored:false, dispose(){}, setCrop(){}})",
  };
  const server = await createServer({
    configFile: false, server: { host: "127.0.0.1", port: 0 },
    plugins: [{
      name: "controlled-pdf", enforce: "pre",
      resolveId(id) { if (Object.hasOwn(mocks, id)) return "\0" + id; },
      load(id) { if (id.startsWith("\0")) return mocks[id.slice(1)]; },
    }],
    optimizeDeps: { include: ["react", "react-dom/client", "react/jsx-runtime", "react/jsx-dev-runtime"] },
  });
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await server.listen();
    const url = server.resolvedUrls!.local[0];
    await page.route("**/mount.html", async route => route.fulfill({
      contentType: "text/html",
      body: await server.transformIndexHtml("/mount.html", `<div id="root"></div><script type="module">
        import React from "react";
        import { createRoot } from "react-dom/client";
        import { ComparePages } from "/src/web/ComparePages.tsx";
        const el = document.querySelector("#root"), root = createRoot(el);
        window.opens = []; window.closedDocs = []; window.calls = []; window.gates = {};
        window.hold = url => { window.gates[url] = new Promise(resolve => window["release" + url] = resolve); };
        hold("insert");
        const strip = { page: 3, label: "3", top: 10, width: 80, height: 30, src: "", clean: "" };
        const props = { active:true, before:"old", after:"insert", files:"", current:0,
          changes:[{index:0,block:{kind:"change",units:["u"],before:[],after:[strip]}}],
          scrollRoot:{current:el}, readingPlace:"test", onReady(){}, onUnavailable(){throw Error("open failed")},
          states:()=>"pending", controls:()=>"Decide", onSelect:()=>window.selected = true,
          onDeselected:value=>window.locked = value };
        window.draw = patch => root.render(React.createElement(ComparePages, Object.assign(props, patch)));
        draw({});
      </script>`),
    }));
    await page.goto(url + "mount.html");
    const bar = page.locator(".compare-bar");
    await expect(page.locator(".compare-row")).toHaveCount(4);
    await expect(page.locator(".compare-page canvas").first()).toBeAttached();
    await expect(bar).toBeDisabled();
    await expect.poll(() => page.evaluate("locked")).toBe(true);
    await page.evaluate("releaseinsert()");
    await expect(bar).toBeEnabled();
    await expect.poll(() => page.evaluate("locked")).toBe(false);
    expect(await page.locator(".compare-row").evaluateAll(rows =>
      rows.map(row => [...row.querySelectorAll<HTMLElement>(".compare-page")].map(el => el.dataset.page ?? "-")),
    )).toEqual([["0", "0"], ["-", "1"], ["1", "2"], ["2", "3"]]);
    expect(await page.evaluate("calls.length")).toBe(7);
    await bar.click();
    await expect(page.locator(".compare-panel")).toHaveText("Decide");
    await page.evaluate('draw({active:false})');
    await expect(bar).toHaveCount(0);
    await page.evaluate('draw({active:true})');
    await expect(bar).toBeEnabled();
    expect(await page.evaluate("calls.length")).toBe(7);
    expect(await page.evaluate("opens")).toEqual(["old", "insert"]);
    await page.evaluate('hold("obsolete"); draw({before:"obsolete",after:"new"})');
    await expect(bar).toBeDisabled();
    await expect.poll(() => page.evaluate('calls.includes("obsolete1")')).toBe(true);
    await page.evaluate('hold("latest"); draw({before:"latest",after:"final"})');
    await expect.poll(() => page.evaluate('closedDocs.includes("obsolete")')).toBe(true);
    await page.evaluate("releaseobsolete()");
    await expect(bar).toBeDisabled();
    await page.evaluate("releaselatest()");
    await expect(bar).toBeEnabled();
    await expect(page.locator(".compare-row")).toHaveCount(3);
    // Finishing a positional pairing must not discard a selectable page
    // that is already on screen while the other document is indexing.
    await page.evaluate('hold("pending"); draw({ before: "pending", after: "same" })');
    await expect(bar).toBeDisabled();
    const text = page.locator('.compare-page[data-side="after"] .textLayer').first();
    await expect(text).toBeAttached();
    const visible = await text.elementHandle();
    await page.evaluate("releasepending()");
    await expect(bar).toBeEnabled();
    await expect(text).toBeAttached();
    expect(await visible.evaluate(layer => layer.isConnected)).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await server.close();
  }
});
