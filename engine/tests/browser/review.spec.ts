import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import type { Feedback } from "../../src/types.ts";
test.beforeEach(async ({ page }) => {
  await page.goto("/?task=tighten-design");
  await expect(page.locator(".change").first()).toBeVisible();
});
async function totalUnits(page: Page) {
  const progress = page.getByRole("progressbar");
  await expect(progress).toHaveAttribute("aria-valuenow", "0");
  return Number(await progress.getAttribute("aria-valuemax"));
}
test("full-paper diagnostics follow the pinned PDF through chapter, raw pass and completed builds", async ({ page }) => {
  const pdf = readFileSync(new URL('../../../tests/fixtures/outline.pdf', import.meta.url));
  const chapter = 'chapter.tex:4: Missing number.', full = 'other.tex:8: Command already defined.';
  let repaired = false, releaseRaw!: () => void, releaseFinal!: () => void, releasePdf!: () => void;
  const rawReady = new Promise<void>(resolve => { releaseRaw = resolve; });
  const finalReady = new Promise<void>(resolve => { releaseFinal = resolve; });
  const pdfReady = new Promise<void>(resolve => { releasePdf = resolve; });
  const requests: string[] = [];
  await page.route('**/rounds/1', async route => {
    const response = await route.fetch(), detail = await response.json();
    await route.fulfill({ response, json: { ...detail, pdf: '/reader.pdf', passes: '/reader-passes', revisedErrors: [chapter] } });
  });
  await page.route('**/reader-passes?*', async route => {
    const after = Number(new URL(route.request().url()).searchParams.get('after'));
    if (repaired) return route.fulfill({ json: { pass: null, key: 'repaired' } });
    if (!after) return route.fulfill({ json: { pass: 1, key: 'chapter', errors: [chapter] } });
    if (after === 1) {
      await rawReady;
      return route.fulfill({ json: { pass: 2 } });
    }
    await finalReady;
    return route.fulfill({ json: { pass: null, key: 'full', errors: [full] } });
  });
  await page.route('**/reader.pdf?*', async route => {
    const query = new URL(route.request().url()).search;
    requests.push(query);
    if (query === '?build=full') await pdfReady;
    await route.fulfill({ contentType: 'application/pdf', body: pdf });
  });
  const summary = page.locator('summary').filter({ hasText: 'This PDF has compilation errors.' });
  const diagnostics = page.getByRole('region', { name: 'This PDF has compilation errors.' });
  // An earlier version is announced to the host's PDF toolbar, not drawn over the pages.
  await page.addInitScript(() => window.addEventListener('papilot:review:pdf-reader-state', event => {
    (window as unknown as { readerState: unknown }).readerState = (event as CustomEvent).detail;
  }));
  const preparing = () => page.evaluate(() => typeof (window as unknown as { readerState?: { preparing?: number } }).readerState?.preparing === 'number');
  await page.reload();
  await expect(summary).toBeVisible();
  await summary.focus(); await page.keyboard.press('Enter');
  await expect(diagnostics).toHaveText(chapter);
  await expect.poll(preparing).toBe(true);
  expect(requests).toContain('?build=chapter');
  // A raw TeX pass has no completed build diagnostics of its own.
  releaseRaw();
  await expect.poll(() => requests.includes('?pass=2')).toBe(true);
  await expect(summary).toHaveCount(0);
  releaseFinal();
  await expect.poll(() => requests.includes('?build=full')).toBe(true);
  await expect(summary).toHaveCount(0); // Metadata cannot label the old pages.
  expect(await preparing()).toBe(true);
  releasePdf();
  await expect(summary).toBeVisible();
  await expect.poll(preparing).toBe(false);
  await summary.focus(); await page.keyboard.press('Enter');
  await expect(diagnostics).toHaveText(full);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await diagnostics.scrollIntoViewIfNeeded();
    const bounds = await diagnostics.boundingBox();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
    await page.screenshot({ path: `.cache/full-reader-errors-${width}.png` });
  }
  repaired = true;
  await page.reload();
  await expect(page.locator('.paper-page')).toHaveCount(2);
  await expect.poll(preparing).toBe(false);
  await expect(summary).toHaveCount(0);
  expect(requests).toContain('?build=repaired');
  // The pages' words outside the changes are selectable too.
  const word = page.locator('.paper-slice .textLayer span').filter({ hasText: /\w{3,}/ }).first();
  await expect(word).toBeAttached();
  await word.scrollIntoViewIfNeeded();
  await word.dblclick();
  expect((await page.evaluate(() => window.getSelection()?.toString() ?? '')).trim()).toMatch(/\w{3,}/);
});
test("full-paper load failure does not attach completed diagnostics to a partial PDF", async ({ page }) => {
  const pdf = readFileSync(new URL('../../../tests/fixtures/outline.pdf', import.meta.url));
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/rounds/1', async route => {
    const response = await route.fetch(), detail = await response.json();
    await route.fulfill({ response, json: { ...detail, pdf: '/reader.pdf', passes: '/reader-passes' } });
  });
  await page.route('**/reader-passes?*', async route => {
    const after = Number(new URL(route.request().url()).searchParams.get('after'));
    if (!after) return route.fulfill({ json: { pass: 1, key: 'chapter', errors: ['Chapter diagnostic'] } });
    await ready;
    return route.fulfill({ json: { pass: null, key: 'removed', errors: ['Full diagnostic'] } });
  });
  await page.route('**/reader.pdf?*', route => new URL(route.request().url()).searchParams.get('build') === 'chapter'
    ? route.fulfill({ contentType: 'application/pdf', body: pdf })
    : route.fulfill({ status: 404, json: { error: 'Build no longer exists' } }));
  await page.reload();
  await expect(page.locator('.paper-page')).toHaveCount(2);
  release();
  await expect(page.getByRole('alert')).toContainText('The full PDF could not be loaded.');
  await expect(page.getByText('Full diagnostic', { exact: true })).toHaveCount(0);
  await page.getByRole('alert').getByRole('button', { name: 'Changes', exact: true }).click();
  await expect(page.locator('.change').first()).toBeVisible();
});
test("full PDF recovers automatically once a compile stops rewriting it", async ({ page }) => {
  const pdf = readFileSync(new URL('../../../tests/fixtures/outline.pdf', import.meta.url));
  let ready = false, requests = 0;
  await page.route('**/rounds/1', async route => {
    const response = await route.fetch(), detail = await response.json();
    await route.fulfill({ response, json: { ...detail, pdf: '/reader.pdf', passes: undefined } });
  });
  await page.route('**/reader.pdf*', route => {
    requests++;
    return ready
      ? route.fulfill({ contentType: 'application/pdf', body: pdf })
      : route.fulfill({ status: 404, json: { error: 'The PDF is being rewritten.' } });
  });
  await page.reload();
  const alert = page.getByRole('alert');
  await expect(alert).toContainText('The full PDF could not be loaded.');
  await expect(alert).toContainText('Retrying automatically');
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 1440 ? 1000 : 844 });
    await expect(alert).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await page.screenshot({ path: `.cache/pdf-unavailable-alert-${width}.png` });
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await expect.poll(() => requests, { timeout: 10000 }).toBeGreaterThan(1);
  ready = true;
  await expect(page.locator('.paper-page').first()).toBeVisible({ timeout: 10000 });
  await expect(alert).toHaveCount(0);
});
test("PDF unavailability notice keeps decisions and recovers from the fallback", async ({ page }) => {
  const pdf = readFileSync(new URL('../../../tests/fixtures/outline.pdf', import.meta.url));
  let ready = false;
  await page.route('**/rounds/1', async route => {
    const response = await route.fetch(), detail = await response.json();
    await route.fulfill({ response, json: { ...detail, pdf: '/reader.pdf', passes: undefined } });
  });
  await page.route('**/reader.pdf*', route => ready
    ? route.fulfill({ contentType: 'application/pdf', body: pdf })
    : route.fulfill({ status: 404, json: { error: 'The PDF is being rewritten.' } }));
  await page.reload();
  const alert = page.getByRole('alert');
  await expect(alert).toContainText('The full PDF could not be loaded.');
  await alert.getByRole('button', { name: 'Changes', exact: true }).click();
  const notice = page.locator('.pdf-unavailable-notice');
  await expect(notice).toContainText('temporarily unavailable');
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 1440 ? 1000 : 844 });
    await expect(notice).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await page.screenshot({ path: `.cache/pdf-unavailable-notice-${width}.png` });
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  const first = page.locator('#paper .change').first();
  await first.getByRole('button', { name: /^Accept/ }).click();
  await expect(page.locator('.change[data-state="accepted"]')).not.toHaveCount(0);
  ready = true;
  await expect(page.locator('.paper-page').first()).toBeVisible({ timeout: 12000 });
  await expect(notice).toHaveCount(0);
  await expect(page.locator('.change[data-state="accepted"]')).not.toHaveCount(0);
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
  await expect(page.locator('.change[data-state="accepted"]')).toHaveCount(0);
});
test("a host compile signal retries the full PDF immediately", async ({ page }) => {
  const pdf = readFileSync(new URL('../../../tests/fixtures/outline.pdf', import.meta.url));
  let ready = false;
  await page.route('**/rounds/1', async route => {
    const response = await route.fetch(), detail = await response.json();
    await route.fulfill({ response, json: { ...detail, pdf: '/reader.pdf', passes: undefined } });
  });
  await page.route('**/reader.pdf*', route => ready
    ? route.fulfill({ contentType: 'application/pdf', body: pdf })
    : route.fulfill({ status: 404, json: { error: 'Still compiling.' } }));
  await page.reload();
  await page.getByRole('alert').getByRole('button', { name: 'Changes', exact: true }).click();
  const notice = page.locator('.pdf-unavailable-notice');
  await expect(notice).toBeVisible();
  await page.evaluate(() => { document.documentElement.dataset.papilotRetry = 'busy'; });
  await expect(notice).toHaveCount(0, { timeout: 1000 });
  await expect(page.getByRole('alert')).toContainText('The full PDF could not be loaded.');
  ready = true;
  await expect(page.locator('.paper-page').first()).toBeVisible({ timeout: 10000 });
});
test("changes in other files stay folded out of the paper and remain decidable", async ({ page }) => {
  const pdf = readFileSync(new URL('../../../tests/fixtures/outline.pdf', import.meta.url));
  let moved = '';
  await page.route('**/rounds/1', async route => {
    const response = await route.fetch(), detail = await response.json();
    let block: any, sectionIndex = -1, blockIndex = -1;
    for (let s = detail.sections.length - 1; s >= 0 && !block; s--)
      for (let b = detail.sections[s].blocks.length - 1; b >= 0; b--) {
        const candidate = detail.sections[s].blocks[b];
        if (candidate.kind === 'change' && candidate.units?.length) {
          block = candidate; sectionIndex = s; blockIndex = b; break;
        }
      }
    if (!block) throw new Error('The fixture has no change block to move.');
    moved = block.units[0];
    const movedUnits = new Set<string>(block.units);
    const sections = detail.sections
      .map((section: any, index: number) => index === sectionIndex
        ? { ...section, blocks: section.blocks.filter((_: unknown, at: number) => at !== blockIndex) }
        : section)
      .filter((section: any) => section.blocks.length > 0);
    const units = detail.units.map((unit: any) => movedUnits.has(unit.id) ? { ...unit, file: 'paper/references.bib' } : unit);
    const loose = [...detail.loose.filter((item: any) => !item.units?.some((id: string) => movedUnits.has(id))), block];
    await route.fulfill({ response, json: { ...detail, pdf: '/reader.pdf', passes: undefined, units, sections, loose } });
  });
  await page.route('**/reader.pdf*', route => route.fulfill({ contentType: 'application/pdf', body: pdf }));
  await page.reload();
  await expect(page.locator('.paper-page').first()).toBeVisible();
  const group = page.locator('details.other-file-changes').first();
  await expect(group).toBeVisible();
  await expect(group).not.toHaveAttribute('open', '');
  const card = group.locator(`.change[data-units~="${moved}"]`);
  await expect(card).toBeHidden();
  await expect(page.locator('#paper .paper .change').first()).toBeVisible();
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 1440 ? 1000 : 844 });
    await expect(group).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await page.screenshot({ path: `.cache/other-file-changes-closed-${width}.png` });
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await group.locator('summary').click();
  await expect(group).toHaveAttribute('open', '');
  await expect(card).toBeVisible();
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 1440 ? 1000 : 844 });
    await expect(card).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await page.screenshot({ path: `.cache/other-file-changes-open-${width}.png` });
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await card.getByRole('button', { name: /^Accept/ }).click();
  await expect(card).toHaveAttribute('data-state', 'accepted');
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
  await expect(page.locator('.change[data-state="accepted"]')).toHaveCount(0);
});
test("loose-only reviews without a rendered paper keep every change visible", async ({ page }) => {
  const ids = ['c1', 'c2'];
  await page.route('**/rounds/1', route => route.fulfill({ json: {
    task: 'tighten-design', round: 1, before: 'before', after: 'after', warnings: [], files: '', sections: [],
    loose: ids.map(id => ({ kind: 'change', units: [id], identical: false, before: [], after: [] })),
    units: ids.map((id, i) => ({ id, file: 'main.tex', status: 'modified', kind: 'text', whole_file: false, ops: [], old_start: i + 1, old_end: i + 1, new_start: i + 1, new_end: i + 1, old_text: `Original ${i}`, new_text: `Revised ${i}`, truncated: false })),
  } }));
  await page.reload();
  await expect(page.locator('.change[data-stop="0"]')).toContainText('main.tex:1');
  await expect(page.locator('.change[data-stop="1"]')).toBeVisible();
  await expect(page.locator('details.other-file-changes')).toHaveCount(0);
});
test("recovered revised errors stay separate from baseline errors and clear after repair", async ({ page }) => {
  const revised = 'main.tex:12: Undefined control sequence.', baseline = 'main.tex:5: Missing number.';
  let repaired = false;
  await page.route('**/rounds/1', async route => {
    const response = await route.fetch(), detail = await response.json();
    await route.fulfill({ response, json: { ...detail, baselineErrors: [baseline], revisedErrors: repaired ? undefined : [revised] } });
  });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.reload();
    const summary = page.locator('summary').filter({ hasText: 'The revised text has compilation errors.' });
    const errors = page.getByRole('region', { name: 'The revised text has compilation errors.' });
    await expect(summary).toBeVisible();
    await expect(errors).toBeHidden();
    await summary.focus();
    await page.keyboard.press('Enter');
    await expect(errors).toHaveText(revised);
    await expect(errors).not.toContainText(baseline);
    await expect(page.locator('.change').first()).toBeVisible();
    const bounds = await errors.boundingBox();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
    await page.screenshot({ path: `.cache/revised-errors-${width}.png` });
  }
  repaired = true;
  await page.reload();
  await expect(page.locator('.change').first()).toBeVisible();
  await expect(page.locator('summary').filter({ hasText: 'The revised text has compilation errors.' })).toHaveCount(0);
  await expect(page.locator('summary').filter({ hasText: 'The text before these changes has compilation errors.' })).toBeVisible();
});
test("focusing a note and switching options preserves unrelated resolved groups", async ({ page }) => {
  const groups = await page.locator('.change[data-units]').evaluateAll(elements => elements.map(element => element.getAttribute('data-units')!.split(' ')));
  expect(groups.length).toBeGreaterThan(1);
  const accepted = groups[0], focused = groups.find(group => group.every(id => !accepted.includes(id)))!;
  expect(focused).toBeTruthy();
  let round = 0;
  await page.route('**/api/tasks/tighten-design/state*', async route => {
    const response = await route.fetch(), state = await response.json();
    round = state.round;
    for (const id of accepted) state.decisions[id] = 'accepted';
    await route.fulfill({ response, json: state });
  });
  await page.reload();
  const resolved = page.locator('.change[data-state="accepted"]').first();
  await expect(resolved).toHaveAttribute('data-resolved', 'after');
  await expect(resolved.locator('.change-head')).toBeHidden();
  const visibleGroups = () => page.locator('.change > .change-head:visible').count();
  const originalCount = await visibleGroups();
  const show = (units: string[] | null, preview = false) => page.evaluate(({ round, units, preview }) => {
    window.dispatchEvent(new CustomEvent('papilot:note-focus', { detail: { key: 'note:0', round, units } }));
    window.dispatchEvent(new CustomEvent('papilot:option-preview', { detail: preview ? { key: 'note:0', round } : null }));
  }, { round, units, preview });
  for (const preview of [false, true, false]) {
    await show(focused, preview);
    await expect(resolved).toHaveAttribute('data-resolved', 'after');
    await expect(resolved.locator('.side.before')).toBeHidden();
    await expect(resolved.locator('.change-head')).toBeHidden();
    expect(await visibleGroups()).toBe(originalCount);
  }
  await show(null, true); // Show all changes changes highlights, not history.
  await expect(resolved.locator('.change-head')).toBeHidden();
  expect(await visibleGroups()).toBe(originalCount);
  await show(accepted);
  await expect(resolved.locator('.change-head')).toBeVisible();
  await show(focused);
  await expect(resolved.locator('.change-head')).toBeHidden();
  expect(await visibleGroups()).toBe(originalCount);
  await page.route('**/decide', async route => {
    const response = await route.fetch();
    await route.fulfill({ response });
  });
  const sent = page.waitForRequest(request => request.url().endsWith('/decide') && request.method() === 'POST');
  await page.keyboard.press('r');
  const payload = (await sent).postDataJSON();
  expect(payload.noteKey).toBe('note:0');
  expect(payload.changes.length).toBeGreaterThan(0);
  expect(payload.changes.every((id: string) => focused.includes(id))).toBeTruthy();
  await expect(page.locator('.change[data-state="rejected"]').first()).toBeVisible();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
  await expect(page.locator('.change[data-state="rejected"]')).toHaveCount(0);
});
test("renders SVG strips, SVG marks and selectable text without browser errors", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await expect(page.locator(".pdf-text").first()).toBeVisible();
  await expect
    .poll(() =>
      page
        .locator(".pdf-strip img")
        .evaluateAll(
          (images) =>
            images.filter(
              (img) =>
                !(img as HTMLImageElement).complete ||
                (img as HTMLImageElement).naturalWidth === 0,
            ).length,
        ),
    )
    .toBe(0);
  await expect.poll(() => page.locator(".pdf-glyph").count()).toBeGreaterThan(100);
  await page.screenshot({ path: ".cache/browser-review.png", fullPage: false });
  const overlay = page.locator(".pdf-strip .pdf-focus-marks").first();
  await expect(overlay).toHaveAttribute("aria-hidden", "true");
  await expect(overlay).toHaveCSS("pointer-events", "none");
  await expect(overlay).toHaveCSS("mix-blend-mode", "multiply");
  await expect(page.locator(".pdf-strip img").first()).toHaveAttribute("src", /\.svg$/);
  await page.setViewportSize({ width: 390, height: 844 });
  // The workspace supplies the paper variables when it embeds the viewer.
  await page.evaluate(() => {
    const root = document.documentElement;
    root.dataset.theme = "dark";
    root.style.setProperty("--pdf-filter", "invert(.84) hue-rotate(180deg)");
    root.style.setProperty("--pdf-page", "#292929");
    root.style.setProperty("--before", "#362221");
    root.style.setProperty("--after", "#1f3026");
  });
  await expect(overlay).toHaveCSS("mix-blend-mode", "screen");
  await page.screenshot({ path: ".cache/browser-review-dark.png" });
  expect(errors).toEqual([]);
});
test("long reviews keep searchable text and preserve selections while limiting glyph layout", async ({ page }) => {
  await page.route("**/rounds/1", async route => {
    const response = await route.fetch(), detail = await response.json();
    const blocks = Array.from({ length: 80 }, (_, page) => ({ kind: "context", image: {
      src: "viewport-fixture.svg", clean: "viewport-fixture.svg", width: 600, height: 220, page: page + 1, label: `fixture-${page}`,
      text: Array.from({ length: 10 }, (_, row) => {
        const text = `ViewportFindAnchor${page} row ${row}: Text with Ω, 字, and 🧪 remains readable and selectable.`;
        return { text, chars: Array.from(text, (text, x) => ({ text, rect: [20 + x * 6, 10 + row * 20, 26 + x * 6, 24 + row * 20] })) };
      }),
    } }));
    detail.sections.unshift({ node: "viewport-fixture", title: "Viewport fixture", number: "", blocks });
    await route.fulfill({ json: detail });
  });
  await page.route("**/viewport-fixture.svg", route => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 220"><text x="20" y="30">Synthetic viewport fixture</text></svg>' }));
  await page.reload();
  const first = page.locator('.pdf-strip[data-page="fixture-0"]');
  await first.waitFor();
  await page.locator("#paper").evaluate(paper => { paper.scrollTop = 0; });
  await expect(first.locator(".pdf-glyph").first()).toBeVisible();
  const allText = () => page.locator(".pdf-text").allTextContents();
  const original = await allText();
  expect(await page.locator(".pdf-glyph").count()).toBeLessThan(10000);
  const selected = await first.locator(".pdf-text-line").first().evaluate(line => {
    const range = document.createRange(); range.selectNodeContents(line);
    const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
    return selection.toString();
  });
  await page.locator('.pdf-strip[data-page="fixture-79"]').evaluate(strip => strip.scrollIntoView({ block: "center" }));
  await expect(page.locator('.pdf-strip[data-page="fixture-79"] .pdf-glyph').first()).toBeAttached();
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(selected);
  expect(await first.locator(".pdf-glyph").count()).toBeGreaterThan(0);
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  await expect(first.locator(".pdf-glyph")).toHaveCount(0);
  expect(await allText()).toEqual(original);
  const found = await page.evaluate(() => (window as unknown as { find(text: string, caseSensitive: boolean, backwards: boolean, wrap: boolean): boolean }).find("ViewportFindAnchor40", false, false, true));
  expect(found).toBe(true);
  await page.locator('.pdf-strip[data-page="fixture-40"]').evaluate(strip => strip.scrollIntoView({ block: "center" }));
  await expect(page.locator('.pdf-strip[data-page="fixture-40"] .pdf-glyph').first()).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe("ViewportFindAnchor40");
  expect(await allText()).toEqual(original);
  const alignment = await page.locator('.pdf-strip[data-page="fixture-40"]').evaluate(strip => {
    const box = strip.getBoundingClientRect(), selected = window.getSelection()!.getRangeAt(0).getBoundingClientRect();
    return { left: (selected.left - box.left) * 600 / box.width, right: (selected.right - box.left) * 600 / box.width };
  });
  expect(alignment.left).toBeCloseTo(20, 0);
  expect(alignment.right).toBeCloseTo(20 + "ViewportFindAnchor40".length * 6, 0);
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  const backwards = await page.locator('.pdf-strip[data-page="fixture-20"]').evaluate(strip => {
    const lines = strip.querySelectorAll('.pdf-line-preview'), from = lines[0].firstChild!, to = lines[1].firstChild!;
    const selected = window.getSelection()!;
    selected.setBaseAndExtent(to, to.textContent!.length - 2, from, 5);
    return selected.toString();
  });
  await page.locator('.pdf-strip[data-page="fixture-20"]').evaluate(strip => strip.scrollIntoView({ block: "center" }));
  await expect(page.locator('.pdf-strip[data-page="fixture-20"] .pdf-glyph').first()).toBeVisible();
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(backwards);
  expect(await page.evaluate(() => {
    const selected = window.getSelection()!;
    return Boolean(selected.anchorNode!.compareDocumentPosition(selected.focusNode!) & Node.DOCUMENT_POSITION_PRECEDING);
  })).toBe(true);
  expect(await allText()).toEqual(original);
});
test("long reviews with unique strip URLs keep mounted images bounded to viewport overscan", async ({ page }) => {
  await page.route("**/rounds/1", async route => {
    const response = await route.fetch(), detail = await response.json();
    const blocks = Array.from({ length: 100 }, (_, i) => ({
      kind: "context",
      image: {
        src: `unique-strip-${i}.svg`,
        clean: `unique-strip-${i}.svg`,
        width: 600,
        height: 240,
        page: i + 1,
        label: `unique-${i}`,
        text: [{ text: `UniqueStripText${i}`, rect: [20, 20, 180, 34], delta: Array.from(`UniqueStripText${i}`, (_, c) => c === 0 ? [20480, 20480, 26624, 34816] : [6144, 0, 6144, 0]).flat() }],
      },
    }));
    detail.sections.unshift({ node: "unique-fixture", title: "Unique fixture", number: "", blocks });
    await route.fulfill({ json: detail });
  });
  await page.route("**/unique-strip-*.svg", route =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 240" width="600" height="240"><rect x="10" y="10" width="580" height="220" fill="#fff"/></svg>`,
    }),
  );
  await page.reload();
  const first = page.locator('.pdf-strip[data-page="unique-0"]');
  const last = page.locator('.pdf-strip[data-page="unique-99"]');
  await first.waitFor();
  await page.locator("#paper").evaluate(paper => { paper.scrollTop = 0; });
  await expect(first.locator("img")).toHaveCount(1);
  await expect(first.locator("img")).toHaveAttribute("loading", "eager");
  await expect(first.locator("img")).toHaveAttribute("fetchpriority", "high");
  await expect(last.locator("img")).toHaveCount(0);
  const topMounted = await page.locator('.pdf-strip[data-page^="unique-"] img').count();
  expect(topMounted).toBeGreaterThan(0);
  expect(topMounted).toBeLessThan(25);
  // Offscreen strips keep their searchable text even when their <img> is detached.
  await expect(last.locator(".pdf-text")).toContainText("UniqueStripText99");

  // Scroll to bottom: last strip mounts its image, first strip detaches its image.
  await last.evaluate(el => el.scrollIntoView({ block: "center" }));
  await expect(last.locator("img")).toHaveCount(1);
  await expect(last.locator("img")).toHaveAttribute("loading", "eager");
  await expect(last.locator("img")).toHaveAttribute("fetchpriority", "high");
  await expect(first.locator("img")).toHaveCount(0);
  const bottomMounted = await page.locator('.pdf-strip[data-page^="unique-"] img').count();
  expect(bottomMounted).toBeGreaterThan(0);
  expect(bottomMounted).toBeLessThan(25);

  // Scroll back to top: first strip re-mounts its image, last detaches.
  await first.evaluate(el => el.scrollIntoView({ block: "center" }));
  await expect(first.locator("img")).toHaveCount(1);
  await expect(first.locator("img")).toHaveAttribute("loading", "eager");
  await expect(first.locator("img")).toHaveAttribute("fetchpriority", "high");
  await expect(last.locator("img")).toHaveCount(0);
});
test("expanding a selected compact line preserves its boundaries and copy text", async ({ page }) => {
  const equation = "w(v) = |left(v)|.";
  await page.route("**/rounds/1", async route => {
    const response = await route.fetch(), detail = await response.json();
    const line = (text: string, left: number) => ({ text,
      chars: Array.from(text, (text, i) => ({ text, rect: [left + i * 8, 20, left + i * 8 + 8, 34] })),
    });
    detail.sections.unshift({ node: "copy-fixture", title: "Copy fixture", number: "", blocks: [
      { kind: "context", image: { src: "copy-fixture.svg", clean: "copy-fixture.svg", width: 600, height: 2000, page: 1, label: "copy-spacer", text: [] } },
      { kind: "context", image: { src: "copy-fixture.svg", clean: "copy-fixture.svg", width: 600, height: 60, page: 2, label: "copy-equation", text: [line(equation, 100), line("(1)", 500)] } },
    ] });
    await route.fulfill({ json: detail });
  });
  await page.route("**/copy-fixture.svg", route => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 60"/>' }));
  await page.reload();
  const strip = page.locator('.pdf-strip[data-page="copy-equation"]');
  for (const backwards of [false, true]) {
    await page.evaluate(() => window.getSelection()?.removeAllRanges());
    await page.locator("#paper").evaluate(paper => { paper.scrollTop = 0; });
    await expect(strip.locator(".pdf-line-preview")).toHaveCount(2);
    const selected = await strip.locator(".pdf-text-line").first().evaluate((line, backwards) => {
      const selection = window.getSelection()!, end = line.childNodes.length;
      selection.setBaseAndExtent(line, backwards ? end : 0, line, backwards ? 0 : end);
      return selection.toString();
    }, backwards);
    expect(selected).toBe(equation);
    await strip.evaluate(strip => strip.scrollIntoView({ block: "center" }));
    await expect(strip.locator(".pdf-glyph").first()).toBeVisible();
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(equation);
    expect(await page.evaluate(() => {
      const selection = window.getSelection()!;
      return selection.anchorNode === selection.focusNode && selection.anchorOffset > selection.focusOffset;
    })).toBe(backwards);
    await page.keyboard.press(process.platform === "darwin" ? "Meta+c" : "Control+c");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(equation);
  }
});
test("ordinary copy returns selected PDF text and shortcuts do not decide it", async ({
  page,
}) => {
  const block = page
    .locator(".change")
    .filter({ has: page.locator(".pdf-text") })
    .first();
  await block.scrollIntoViewIfNeeded();
  const expected = await block
    .locator(".pdf-text-line")
    .first()
    .evaluate((line) => {
      const selection = window.getSelection()!,
        range = document.createRange();
      range.selectNodeContents(line);
      selection.removeAllRanges();
      selection.addRange(range);
      return selection.toString();
    });
  expect(expected.trim().length).toBeGreaterThan(2);
  await page.keyboard.press("a");
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(
    expected,
  );
  await expect(block).toHaveAttribute("data-state", "pending");
  await page.keyboard.press(
    process.platform === "darwin" ? "Meta+c" : "Control+c",
  );
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    expected,
  );
  await page.screenshot({ path: ".cache/browser-selection.png" });
});
test("mouse drag selects visible PDF glyphs at desktop and narrow widths", async ({
  page,
}) => {
  for (const width of [1440, 780]) {
    await page.setViewportSize({ width, height: 1000 });
    const line = page
      .locator(".change .pdf-text-line")
      .filter({ hasText: "rope" })
      .first();
    const glyphs = line.locator(".pdf-glyph");
    // The line wrapper has no layout box; its glyphs are absolutely positioned.
    // Center the actual text so a sticky change toolbar cannot cover it.
    await glyphs
      .first()
      .evaluate((glyph) =>
        glyph.scrollIntoView({ block: "center", behavior: "instant" }),
      );
    await expect
      .poll(() =>
        glyphs.first().evaluate((glyph) => {
          const box = glyph.getBoundingClientRect();
          return (
            document
              .elementFromPoint(box.left + 1, box.top + box.height / 2)
              ?.closest(".pdf-glyph") === glyph
          );
        }),
      )
      .toBe(true);
    const first = await glyphs.first().boundingBox(),
      last = await glyphs.last().boundingBox();
    expect(first).not.toBeNull();
    expect(last).not.toBeNull();
    await page.mouse.move(first!.x + 1, first!.y + first!.height / 2);
    await page.mouse.down();
    await page.mouse.move(
      last!.x + last!.width - 1,
      last!.y + last!.height / 2,
      { steps: 20 },
    );
    await page.mouse.up();
    const selected = await page.evaluate(() =>
      window.getSelection()?.toString(),
    );
    expect(selected).toContain("rope");
    await page.evaluate(() => window.getSelection()?.removeAllRanges());
  }
});
test("double-click selects a word and a drag past a line's end stays on that line", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const line = page
    .locator(".change .pdf-text-line")
    .filter({ hasText: "Inserting text into a rope" })
    .first();
  const glyphs = line.locator(".pdf-glyph");
  await glyphs
    .first()
    .evaluate((glyph) =>
      glyph.scrollIntoView({ block: "center", behavior: "instant" }),
    );
  const text = (await line.textContent())!.trim();
  // Whole pixels: Chromium may not start a drag selection at a fractional point.
  const box = async (index: number) => (await glyphs.nth(index).boundingBox())!;
  const inWord = await glyphs.evaluateAll((all) => {
    let offset = 0;
    const start = all.map((glyph) => glyph.textContent!).join("").indexOf("Inserting");
    return all.findIndex((glyph) => (offset += glyph.textContent!.length) > start + 2);
  });
  const word = await box(inWord);
  await page.mouse.dblclick(
    Math.round(word.x + word.width / 2),
    Math.round(word.y + word.height / 2),
  );
  expect(
    (await page.evaluate(() => window.getSelection()?.toString()))?.trim(),
  ).toBe("Inserting");
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  const first = await box(0),
    last = (await glyphs.last().boundingBox())!,
    y = Math.round(first.y + first.height / 2);
  await page.mouse.move(Math.round(first.x + 1), y);
  await page.mouse.down();
  await page.mouse.move(Math.round(last.x + last.width + 60), y, { steps: 10 });
  await page.mouse.up();
  expect(
    (await page.evaluate(() => window.getSelection()?.toString()))?.trim(),
  ).toBe(text);
});
test("Copy reference preserves selection and adds file, lines and page", async ({
  page,
}) => {
  const block = page
    .locator(".change")
    .filter({ has: page.locator(".pdf-text") })
    .first();
  const selected = await block
    .locator(".pdf-text-line")
    .first()
    .evaluate((line) => {
      const range = document.createRange();
      range.selectNodeContents(line);
      const s = window.getSelection()!;
      s.removeAllRanges();
      s.addRange(range);
      return s.toString();
    });
  await block
    .getByRole("button", { name: "Copy reference", exact: true })
    .click();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toContain("Round 1 · Change");
  expect(copied).toContain("paper/sections/design.tex:");
  expect(copied).toContain("p.");
  expect(copied).toContain(selected.trim());
});
test("host source action routes TeX inspection out of the card and local accept can be undone", async ({
  page,
}) => {
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  const block = page.locator(".change.current");
  // Standalone mode without a host editor hides the source button and renders no inline source.
  await expect(block.locator(".source-toggle")).toHaveCount(0);
  await expect(block.locator(".source")).toHaveCount(0);
  // With a host editor registered, clicking LaTeX dispatches OPEN_SOURCE_EVENT without inline source.
  await page.evaluate(() => {
    (window as unknown as { __opened?: unknown[] }).__opened = [];
    document.documentElement.dataset.papilotSource = "1";
    window.addEventListener("latex-review:open-source", (event) => {
      event.preventDefault();
      (window as unknown as { __opened: unknown[] }).__opened.push((event as CustomEvent).detail);
    });
  });
  await block.getByRole("button", { name: "LaTeX", exact: true }).click();
  expect(await page.evaluate(() => ((window as unknown as { __opened?: unknown[] }).__opened ?? []).length)).toBe(1);
  await expect(block.locator(".source")).toHaveCount(0);
  await block.getByRole("button", { name: /^Accept/ }).click();
  await expect(page.locator('.change[data-state="accepted"]')).toHaveCount(1);
  await page.keyboard.press(
    process.platform === "darwin" ? "Meta+z" : "Control+z",
  );
  await expect(page.locator('.change[data-state="accepted"]')).toHaveCount(0);
});
test("a decided change offers no decisions, only the way to the next undecided one", async ({
  page,
}) => {
  const total = await totalUnits(page);
  const first = page.locator(".change.current");
  await first.getByRole("button", { name: "Accept", exact: true }).click();
  await expect(page.getByRole("progressbar", { name: `1 of ${total} decided`, exact: true })).toBeVisible();
  await expect(page.locator(".bar .history")).toHaveCount(0);
  await page.goto(`${page.url()}&history=1`);
  const accepted = page.locator('.change[data-state="accepted"]');
  await accepted.click();
  await expect(accepted).toHaveClass(/current/);
  for (const name of ["Accept", "Reject", "Comment"])
    await expect(accepted.getByRole("button", { name, exact: true })).toHaveCount(0);
  await expect(accepted.getByRole("button", { name: "Next undecided", exact: true })).toBeVisible();
  // The review server is shared by every test; leave the round undecided.
  await page.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
  await expect(page.getByRole("progressbar", { name: `0 of ${total} decided`, exact: true })).toBeVisible();
});
test("Accept all acts once for the full round and one undo restores every change", async ({
  page,
}) => {
  const total = await totalUnits(page);
  await page
    .getByRole("button", { name: `Accept all (${total})`, exact: true })
    .click();
  await expect(page.getByRole("progressbar", { name: `${total} of ${total} decided`, exact: true })).toBeVisible();
  await expect(page.locator('.change[data-state="pending"]')).toHaveCount(0);
  await expect(
    page.locator('.change-map-mark[data-state="pending"]'),
  ).toHaveCount(0);
  await expectMapAligned(page);
  await page.keyboard.press(
    process.platform === "darwin" ? "Meta+z" : "Control+z",
  );
  await expect(page.getByRole("progressbar", { name: `0 of ${total} decided`, exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: `Accept all (${total})`, exact: true }),
  ).toBeEnabled();
  await expect(
    page.locator('.change-map-mark[data-state="accepted"]'),
  ).toHaveCount(0);
  await expectMapAligned(page);
});

test("Reject all decides only undecided changes and one undo restores the batch", async ({
  page,
}) => {
  const total = await totalUnits(page);
  const undo = process.platform === "darwin" ? "Meta+z" : "Control+z";
  await page
    .locator(".change.current")
    .getByRole("button", { name: "Accept", exact: true })
    .click();
  await expect(page.locator('.change[data-state="accepted"]')).toHaveCount(1);
  const rejectAll = page.getByRole("button", { name: /^Reject all \(\d+\)$/ });
  const undecided = Number(
    await rejectAll.locator(".batch-count").textContent(),
  );
  expect(undecided).toBeGreaterThan(0);
  expect(undecided).toBeLessThan(total);
  await expect(
    page.getByRole("button", {
      name: `Accept all (${undecided})`,
      exact: true,
    }),
  ).toBeVisible();
  await rejectAll.click();
  await expect(page.getByRole("progressbar", { name: `${total} of ${total} decided`, exact: true })).toBeVisible();
  await expect(page.locator('.change[data-state="accepted"]')).toHaveCount(1);
  await expect(page.locator('.change[data-state="pending"]')).toHaveCount(0);
  await expect(rejectAll).toHaveCount(0);
  await page.keyboard.press(undo);
  await expect(
    page.getByRole("progressbar", { name: `${total - undecided} of ${total} decided`, exact: true }),
  ).toBeVisible();
  await expect(page.locator('.change[data-state="accepted"]')).toHaveCount(1);
  await expect(page.locator('.change[data-state="rejected"]')).toHaveCount(0);
  await page.keyboard.press(undo);
  await expect(page.getByRole("progressbar", { name: `0 of ${total} decided`, exact: true })).toBeVisible();
});

test("the last undecided change is decided from its own bar, without batch buttons", async ({
  page,
}) => {
  const total = await totalUnits(page);
  for (let decided = 1; decided < total; decided++) {
    const next = page
      .locator(".change.current")
      .getByRole("button", { name: "Next undecided", exact: true });
    if (await next.isVisible()) await next.click();
    const block = page.locator(".change.current"), accept = block.locator('.dock button.accept');
    if (/\(\d+\)/.test(await accept.textContent() || '')) {
      // One PDF block can hold several independent source edits. Use its
      // per-unit action so this test still leaves exactly one undecided unit.
      if (!await block.locator('.edits-panel').isVisible()) await block.locator('.edits-toggle').click();
      await block.locator('.edits-row-actions button.accept').first().click();
    } else await accept.click();
    await expect(
      page.getByRole("progressbar", { name: `${decided} of ${total} decided`, exact: true }),
    ).toBeVisible();
  }
  await expect(
    page.getByRole("button", { name: /^(Accept|Reject) all/ }),
  ).toHaveCount(0);
  await page.locator('.change.current .dock').getByRole('button', { name: 'Accept', exact: true }).click();
  await expect(page.getByRole('progressbar')).toHaveAttribute('aria-valuenow', String(total));
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
  await expect(page.getByRole('progressbar')).toHaveAttribute('aria-valuenow', String(total - 1));
  await page.keyboard.press(
    process.platform === "darwin" ? "Meta+z" : "Control+z",
  );
  await expect(page.getByRole("progressbar", { name: `${total - 2} of ${total} decided`, exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Accept all (2)", exact: true }),
  ).toBeVisible();
  // The review server is shared by every test; leave the round undecided.
  for (let decided = total - 3; decided >= 0; decided--) {
    await page.keyboard.press(
      process.platform === "darwin" ? "Meta+z" : "Control+z",
    );
    await expect(
      page.getByRole("progressbar", { name: `${decided} of ${total} decided`, exact: true }),
    ).toBeVisible();
  }
});
test("comments retain drafts and reach agent feedback with their source location", async ({
  page,
}) => {
  const comment =
    "请保留这里的技术含义。\nExplain why this bound is necessary.";
  await page
    .locator(".change.current")
    .getByRole("button", { name: "Comment", exact: true })
    .click();
  await page.getByRole("textbox", { name: /^Comment on change/ }).fill(comment);
  await page.keyboard.press("Escape");
  await page.keyboard.press("c");
  await expect(
    page.getByRole("textbox", { name: /^Comment on change/ }),
  ).toHaveValue(comment);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.locator('.change[data-state="commented"]')).toHaveCount(1);
  await expect(
    page.locator('.change-map-mark[data-state="commented"]'),
  ).toHaveCount(0);
  const response = await page.request.get(
    "/api/tasks/tighten-design/feedback?after=0",
  );
  expect(response.ok()).toBe(true);
  const feedback = (await response.json()) as Feedback;
  const delivered = feedback.feedback.find(
    (item) => item.kind === "comment" && item.text === comment,
  );
  expect(delivered?.changes).toEqual([
    expect.objectContaining({
      file: "paper/sections/design.tex",
      lines: expect.any(Array),
      old: expect.any(String),
      new: expect.any(String),
    }),
  ]);
  await page.keyboard.press(
    process.platform === "darwin" ? "Meta+z" : "Control+z",
  );
  await expect(page.locator('.change[data-state="commented"]')).toHaveCount(0);
});

test("review controls remain usable on narrow screens", async ({
  page,
}) => {
  const total = await totalUnits(page);
  await expect(page.getByText("Your turn", { exact: true })).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: /Message.*agent/ }),
  ).toHaveCount(0);
  for (const width of [1440, 780, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.evaluate(() => document.fonts.ready);
    await expect(
      page.getByRole("button", { name: `Accept all (${total})`, exact: true }),
    ).toBeInViewport();
    await expect(
      page
        .locator(".change.current")
        .getByRole("button", { name: "Comment", exact: true }),
    ).toBeInViewport();
    const overflow = await page
      .locator("#paper")
      .evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    await page.screenshot({ path: `.cache/browser-paper-${width}.png` });
  }
});

async function expectMapAligned(page: Page) {
  await expect
    .poll(() =>
      page.evaluate(() => {
        const root = document.querySelector<HTMLElement>("#paper")!,
          track = document.querySelector<HTMLElement>(".change-map")!,
          articles = [...root.querySelectorAll<HTMLElement>("[data-stop]")],
          marks = [...track.querySelectorAll<HTMLElement>(".change-map-mark")];
        return Math.max(
          0,
          ...marks.map((mark) => {
            const article = articles.find(
              (article) => article.dataset.stop === mark.dataset.stopIndex,
            )!;
            const documentPosition =
              (article.getBoundingClientRect().top -
                root.getBoundingClientRect().top +
                root.scrollTop) /
              root.scrollHeight;
            const mapPosition =
              (mark.getBoundingClientRect().top -
                track.getBoundingClientRect().top -
                track.clientTop) /
              track.clientHeight;
            return (
              Math.abs(documentPosition - mapPosition) * track.clientHeight
            );
          }),
        );
      }),
    )
    .toBeLessThan(2);
}

test("change map navigates with pointer and keyboard and follows review layout changes", async ({
  page,
}) => {
  const map = page.getByRole("navigation", { name: "Change map" }),
    marks = map.getByRole("button"),
    changes = page.locator(".change");
  await expect(marks).toHaveCount(await changes.count());
  await expectMapAligned(page);
  const last = (await marks.count()) - 1;
  await marks.last().click();
  await expect(page.locator(".change.current")).toHaveAttribute(
    "data-stop",
    String(last),
  );
  await expect(marks.last()).toHaveAttribute("aria-current", "location");
  await expect(changes.last()).toBeInViewport();
  await marks.first().focus();
  await page.keyboard.press("ArrowDown");
  await expect(marks.nth(1)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator(".change.current")).toHaveAttribute(
    "data-stop",
    "1",
  );

  await marks.first().click();
  await expectMapAligned(page);
  await changes
    .first()
    .getByRole("button", { name: "Accept", exact: true })
    .click();
  await expect(marks).toHaveCount(last);
  await expect(changes.first().locator(".change-head")).toBeHidden();
  await expect(marks.first()).toHaveAttribute("data-stop-index", "1");
  await expectMapAligned(page);
  await page.keyboard.press(
    process.platform === "darwin" ? "Meta+z" : "Control+z",
  );
  await expect(marks.first()).toHaveAttribute("data-state", "pending");
  await expectMapAligned(page);

  for (const width of [780, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(map).toBeInViewport();
    await expectMapAligned(page);
  }
  // A publishing notice moves existing content without resizing the document.
  await page.route("**/api/tasks/tighten-design/state*", async (route) => {
    const response = await route.fetch(),
      state = await response.json();
    await route.fulfill({
      response,
      json: {
        ...state,
        state: "building",
        job: { status: "running", phase: "render" },
      },
    });
  });
  await expect(
    page.getByText("Updating changes…", { exact: true }),
  ).toBeVisible();
  await expectMapAligned(page);
});

test("change map viewport follows scrolling and can be dragged", async ({
  page,
}) => {
  const track = page.locator(".change-map"),
    thumb = page.locator(".change-map-viewport"),
    root = page.locator("#paper");
  await expectMapAligned(page);
  const rail = (await track.boundingBox())!,
    viewport = (await thumb.boundingBox())!;
  await page.mouse.move(rail.x + 2, viewport.y + viewport.height / 2);
  await page.mouse.down();
  await page.mouse.move(rail.x + 2, rail.y + rail.height * 0.8, { steps: 20 });
  await page.mouse.up();
  await expect
    .poll(() =>
      root.evaluate((el) => el.scrollTop / (el.scrollHeight - el.clientHeight)),
    )
    .toBeGreaterThan(0.6);
  await expect
    .poll(() =>
      thumb.evaluate((el) => parseFloat((el as HTMLElement).style.top)),
    )
    .toBeGreaterThan(rail.height * 0.5);
  await root.evaluate((el) => el.scrollTo({ top: 0, behavior: "instant" }));
  await expect
    .poll(() =>
      thumb.evaluate((el) => parseFloat((el as HTMLElement).style.top)),
    )
    .toBe(0);
  await expectMapAligned(page);
  await page.screenshot({ path: ".cache/browser-change-map.png" });
});
test("an edit that prints in two changes names the other and goes there", async ({ page }) => {
  await page.route("**/rounds/1", async route => {
    const response = await route.fetch(), detail = await response.json();
    const section = detail.sections.find((s: { blocks: { kind: string }[] }) => s.blocks.filter(b => b.kind === "change").length >= 2);
    const [first, second] = section.blocks.filter((b: { kind: string }) => b.kind === "change");
    // The second change also carries the first change's edit, printed there too.
    const unit = first.units[0];
    second.units = [...second.units, unit];
    first.linked = [{ unit, reason: "places" }];
    second.linked = [{ unit, reason: "places" }];
    await route.fulfill({ response, json: detail });
  });
  await page.reload();
  const firstLink = page.locator('.change[data-stop="0"] .change-linked');
  await expect(firstLink).toHaveText(/Same edit as change \d+/);
  await expect(firstLink).toHaveAttribute("title", "The same edit prints in several places in the PDF.");
  const target = Number((await firstLink.innerText()).match(/\d+/)![0]) - 1;
  await firstLink.click();
  await expect(page.locator(".change.current")).toHaveAttribute("data-stop", String(target));
  await expect(page.locator(`.change[data-stop="${target}"] .change-linked`)).toHaveText("Same edit as change 1");
});
test("a whitespace edit beside visible ones does not call the change invisible", async ({ page }) => {
  let mixed = -1, invisible = -1, handled!: () => void;
  const rewritten = new Promise<void>(resolve => { handled = resolve; });
  await page.route("**/rounds/1", async route => {
    const response = await route.fetch(), detail = await response.json();
    const blocks = detail.sections.flatMap((s: { blocks: { kind: string; units: string[] }[] }) => s.blocks.filter(b => b.kind === "change"));
    const unit = (id: string) => detail.units.find((u: { id: string }) => u.id === id);
    // The first change gets the second change's edit too, which only swapped
    // a space for a line break; the third change has no visible edit at all.
    const [first, second, third] = blocks;
    first.units = [...first.units, ...second.units];
    for (const section of detail.sections) section.blocks = section.blocks.filter((b: object) => b !== second);
    for (const id of first.units) unit(id).visual = "text";
    for (const id of second.units) unit(id).visual = "identical";
    for (const id of third.units) unit(id).visual = "identical";
    mixed = 0; invisible = 1;
    await route.fulfill({ response, json: detail });
    handled();
  });
  await page.reload();
  await rewritten;
  await expect(page.locator(`.change[data-stop="${mixed}"] .change-head`)).toBeVisible();
  await expect(page.locator(`.change[data-stop="${mixed}"] .change-kind`)).toHaveCount(0);
  await expect(page.locator(`.change[data-stop="${invisible}"] .change-kind`)).toHaveText("No visible change");
});

test("identical and strip-free changes stay out of inline source until explicitly requested", async ({ page }) => {
  let identicalStop = -1, unmappedStop = -1, effectsStop = -1, binaryStop = -1;
  await page.route("**/rounds/1", async route => {
    const response = await route.fetch(), detail = await response.json();
    const blocks = detail.sections.flatMap((s: { blocks: { kind: string; units: string[]; before: unknown[]; after: unknown[]; identical?: boolean }[] }) =>
      s.blocks.filter(b => b.kind === "change"));
    const byId = new Map(detail.units.map((u: { id: string }) => [u.id, u]));
    const textBlocks = blocks.filter((b: { units: string[] }) =>
      b.units.every(id => {
        const u = byId.get(id) as { kind: string; status: string; text_ops?: unknown[] };
        return u.kind === "text" && u.status !== "deleted" && Boolean(u.text_ops?.length);
      }));
    expect(textBlocks.length).toBeGreaterThanOrEqual(4);
    const [identicalBlock, unmappedBlock, effectsBlock, binaryBlock] = textBlocks;
    identicalStop = blocks.indexOf(identicalBlock);
    unmappedStop = blocks.indexOf(unmappedBlock);
    effectsStop = blocks.indexOf(effectsBlock);
    binaryStop = blocks.indexOf(binaryBlock);
    const sampleStrip = identicalBlock.after[0] ?? identicalBlock.before[0];

    // 1. Identical rendered output with a PDF strip.
    identicalBlock.identical = true;
    identicalBlock.before = [];
    identicalBlock.after = sampleStrip ? [sampleStrip] : [];
    for (const id of identicalBlock.units) (byId.get(id) as { visual: string }).visual = "identical";

    // 2. Unmapped source change with no PDF strips and no indirect effects.
    unmappedBlock.identical = false;
    unmappedBlock.before = [];
    unmappedBlock.after = [];
    for (const id of unmappedBlock.units) {
      const unit = byId.get(id) as { visual: string; effects?: unknown };
      unit.visual = "unmapped";
      delete unit.effects;
    }

    // 3. Unmapped source change with related PDF effects elsewhere.
    effectsBlock.identical = false;
    effectsBlock.before = [];
    effectsBlock.after = [];
    const effectUnit = byId.get(effectsBlock.units[0]) as { visual: string; effects?: unknown };
    effectUnit.visual = "unmapped";
    effectUnit.effects = {
      total: 1,
      verified: true,
      shown: [{ page: "1", section: "1 Design", before: [], after: sampleStrip ? [sampleStrip] : [] }],
    };

    // 4. Strip-free binary file change.
    binaryBlock.identical = false;
    binaryBlock.before = [];
    binaryBlock.after = [];
    binaryBlock.units = [binaryBlock.units[0]];
    const binaryUnit = byId.get(binaryBlock.units[0]) as { kind: string; visual: string; effects?: unknown };
    binaryUnit.kind = "binary";
    binaryUnit.visual = "unmapped";
    delete binaryUnit.effects;

    await route.fulfill({ response, json: detail });
  });

  await page.reload();
  await expect(page.locator(".change").first()).toBeVisible();
  // No inline source card opens automatically for any of the four cases.
  await expect(page.locator(".change .source")).toHaveCount(0);

  const identicalCard = page.locator(`.change[data-stop="${identicalStop}"]`);
  await expect(identicalCard.locator('.comparison-notice[data-reason="identical"]')).toContainText("No visible change in the PDF.");
  await expect(identicalCard.locator('.side.after.identical')).toBeVisible();
  // Without a host editor, no source action button is shown.
  await expect(identicalCard.locator('.comparison-notice button')).toHaveCount(0);

  const unmappedCard = page.locator(`.change[data-stop="${unmappedStop}"]`);
  await expect(unmappedCard.locator('.comparison-notice[data-reason="unmapped"]')).toContainText("No PDF preview for this source change.");
  await expect(unmappedCard.locator('.comparison-notice button')).toHaveCount(0);

  const effectsCard = page.locator(`.change[data-stop="${effectsStop}"]`);
  await expect(effectsCard.locator('.comparison-notice')).toHaveCount(0);
  await expect(effectsCard.locator('.effects')).toBeVisible();
  await expect(effectsCard.locator('.source')).toHaveCount(0);

  const binaryCard = page.locator(`.change[data-stop="${binaryStop}"]`);
  await expect(binaryCard.locator('.comparison-notice[data-reason="binary"]')).toContainText("Binary file changed. No PDF comparison is available.");
  await expect(binaryCard.locator('.comparison-notice button')).toHaveCount(0);

  // When a host advertises source support and intercepts OPEN_SOURCE_EVENT, explicit requests route there without opening inline source.
  await page.evaluate(() => {
    document.documentElement.dataset.papilotSource = "1";
    (window as unknown as { openedSources?: unknown[] }).openedSources = [];
    window.addEventListener("latex-review:open-source", (event) => {
      event.preventDefault();
      (window as unknown as { openedSources: unknown[] }).openedSources.push((event as CustomEvent).detail);
    });
  });
  const identicalSourceButton = identicalCard.locator('.comparison-notice').getByRole("button", { name: "Show LaTeX source", exact: true });
  await expect(identicalSourceButton).toBeVisible();
  await expect(unmappedCard.locator('.comparison-notice').getByRole("button", { name: "Show LaTeX source", exact: true })).toBeVisible();
  await expect(binaryCard.locator('.comparison-notice button')).toHaveCount(0);
  await identicalSourceButton.click();
  await expect(identicalCard.locator(".source")).toHaveCount(0);
  await unmappedCard.locator('.comparison-notice').getByRole("button", { name: "Show LaTeX source", exact: true }).click();
  await expect(unmappedCard.locator(".source")).toHaveCount(0);
  expect(await page.evaluate(() => ((window as unknown as { openedSources?: unknown[] }).openedSources ?? []).length)).toBe(2);

  // Pending decisions remain discoverable and work cleanly with Accept and Undo.
  const total = await totalUnits(page);
  await unmappedCard.click();
  await expect(unmappedCard).toHaveClass(/\bcurrent\b/);
  await unmappedCard.locator(".dock button.accept").click();
  await expect(unmappedCard).toHaveAttribute("data-state", "accepted");
  await page.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
  await expect(page.getByRole("progressbar", { name: `0 of ${total} decided`, exact: true })).toBeVisible();
  await expect(unmappedCard.locator('.comparison-notice[data-reason="unmapped"]')).toBeVisible();

  // Check desktop & mobile layouts without horizontal overflow.
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const overflow = await page.locator("#paper").evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    await page.screenshot({ path: `.cache/unavailable-notices-${width}.png` });
  }
});

for (const width of [1440, 390]) test(`source action selects its change before keyboard decisions at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 1200 });
  await page.route("**/rounds/1", async route => {
    const response = await route.fetch(), detail = await response.json();
    const units = detail.units.slice(0, 2);
    await route.fulfill({ response, json: { ...detail, units, sections: [], loose: units.map((unit: { id: string }) => ({ kind: "change", units: [unit.id], before: [], after: [], identical: true })) } });
  });
  await page.reload();
  await page.evaluate(() => {
    document.documentElement.dataset.papilotSource = "1";
    (window as unknown as { __opened?: unknown[] }).__opened = [];
    window.addEventListener("latex-review:open-source", (event) => {
      event.preventDefault();
      (window as unknown as { __opened: unknown[] }).__opened.push((event as CustomEvent).detail);
    });
  });
  const first = page.locator('.change[data-stop="0"]'), second = page.locator('.change[data-stop="1"]');
  await expect(first).toHaveClass(/current/);
  await second.locator('.source-toggle').click();
  await expect(second.locator('.source')).toHaveCount(0);
  expect(await page.evaluate(() => ((window as unknown as { __opened?: unknown[] }).__opened ?? []).length)).toBe(1);
  await expect(second).toHaveClass(/current/);
  await expect(first).not.toHaveClass(/current/);
  const chosen = (await second.getAttribute('data-units'))!.split(' ');
  const request = page.waitForRequest(request => request.url().endsWith('/decide') && request.method() === 'POST');
  await second.focus();
  await page.keyboard.press('a');
  expect((await request).postDataJSON()).toMatchObject({ action: 'accept', changes: chosen });
  await expect(second).toHaveAttribute('data-state', 'accepted');
  await expect(first).toHaveAttribute('data-state', 'pending');
  // The suite shares its review server; restore the decision before the next case.
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
  await expect(second).toHaveAttribute('data-state', 'pending');
});

test("baseline-failed sourceOnly and failed-comparison states show recovery actions without auto-opening source", async ({ page }) => {
  let mode: "sourceOnly" | "pending" | "failed" | "failed-commented" | "ready" = "sourceOnly";
  let publishRequests = 0;
  const currentRound = 1;
  let renderJob = "initial-render";

  await page.route("**/api/tasks/tighten-design/state*", async route => {
    const response = await route.fetch({ url: route.request().url().replace(/([?&]round=)\d+/, "$11") });
    const state = await response.json();
    state.round = currentRound;
    state.latest = currentRound;
    state.renderJob = renderJob;
    if (mode === "pending") {
      state.state = "building";
      state.rendering = "pending";
      state.waiting = Object.keys(state.decisions);
    } else if (mode === "failed" || mode === "failed-commented") {
      state.state = "build_failed";
      state.rendering = "failed";
      state.waiting = Object.keys(state.decisions);
      if (mode === "failed-commented") {
        const firstId = Object.keys(state.decisions)[0];
        if (firstId) {
          state.decisions[firstId] = "commented";
          state.comments[firstId] = "Check baseline compile error";
        }
      }
    }
    await route.fulfill({ response, json: state });
  });
  await page.route("**/api/tasks/tighten-design/rounds/*", async route => {
    const response = await route.fetch({ url: route.request().url().replace(/\/rounds\/\d+$/, "/rounds/1") });
    const detail = { ...(await response.json()), round: currentRound, renderJob };
    if (mode === "sourceOnly") {
      const units = detail.units.slice(0, 1).map((u: object) => ({ ...u, visual: "unmapped", pages: [], section: null, effects: undefined }));
      await route.fulfill({
        response,
        json: {
          ...detail,
          units,
          sections: [],
          loose: [{ kind: "change", units: [units[0].id], identical: false, before: [], after: [] }],
          sourceOnly: true,
          baselineErrors: ["main.tex:2: File `missing.tex' not found."],
          pdf: undefined,
        },
      });
      return;
    }
    if (mode === "pending" || mode === "failed" || mode === "failed-commented") {
      const units = detail.units.slice(0, 1).map((u: object) => ({ ...u, waiting: true, effects: undefined }));
      await route.fulfill({
        response,
        json: {
          ...detail,
          rendering: mode === "pending" ? "pending" : "failed",
          units,
          sections: [],
          loose: [{ kind: "change", units: [units[0].id], identical: false, before: [], after: [], waiting: true }],
          pdf: undefined,
        },
      });
      return;
    }
    await route.fulfill({ response, json: detail });
  });
  await page.route("**/api/tasks/tighten-design/publish", async route => {
    publishRequests++;
    // A cached retry can finish between polls, without a new source revision
    // or an observed pending state. Its render job still invalidates the PDF.
    renderJob = `retry-${publishRequests}`;
    mode = "ready";
    await route.fulfill({ json: { ok: true } });
  });

  // 1. Baseline-failed sourceOnly round: no auto source card, clear banner + card notice + actions.
  await page.reload();
  await page.evaluate(() => {
    document.documentElement.dataset.papilotSource = "1";
    (window as unknown as { __opened?: unknown[] }).__opened = [];
    window.addEventListener("latex-review:open-source", (event) => {
      event.preventDefault();
      (window as unknown as { __opened: unknown[] }).__opened.push((event as CustomEvent).detail);
    });
  });
  await expect(page.locator(".change").first()).toBeVisible();
  await expect(page.locator(".change .source")).toHaveCount(0);
  await expect(page.locator("summary").filter({ hasText: "No PDF comparison: the text before these changes could not be compiled." })).toBeVisible();
  const bannerRetry = page.locator(".banner-with-action").getByRole("button", { name: "Retry comparison", exact: true });
  await expect(bannerRetry).toBeVisible();
  const card = page.locator('.change[data-stop="0"]');
  await expect(card.locator('.comparison-notice[data-reason="baseline-failed"]')).toContainText("No PDF comparison because the previous version could not be compiled.");
  await expect(card.locator('.comparison-notice').getByRole("button", { name: "Show LaTeX source", exact: true })).toBeVisible();
  await expect(card.locator(".dock button.accept")).toBeEnabled();
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const overflow = await page.locator("#paper").evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    await page.screenshot({ path: `.cache/source-only-${width}.png` });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await bannerRetry.click();
  await expect.poll(() => publishRequests).toBe(1);
  await expect(page.locator(".pdf-strip img").first()).toBeVisible({ timeout: 10000 });
  await expect(page.locator(".change .source")).toHaveCount(0);

  // 2. Comparison preparing (pending): waiting indicator, no auto source card, decisions gated.
  mode = "pending";
  await page.reload();
  await expect(page.locator('.comparison-waiting[data-state="pending"]')).toContainText("PDF comparison in progress");
  await expect(page.locator(".change .source")).toHaveCount(0);
  await expect(page.locator('.change[data-stop="0"] button.accept')).toHaveCount(0);

  // 3. Commented waiting/failed change collapses cleanly without leaving an orphaned waiting bar.
  mode = "failed-commented";
  await page.reload();
  await expect(page.locator('.change[data-stop="0"]')).toHaveClass(/reviewed-change/);
  await expect(page.locator('.change[data-stop="0"] .comparison-waiting')).toBeHidden();

  // 4. Comparison failed -> explicit Show LaTeX source routes to host, and Retry comparison recovers to full PDF strips.
  mode = "failed";
  await page.reload();
  await page.evaluate(() => {
    document.documentElement.dataset.papilotSource = "1";
    (window as unknown as { __opened?: unknown[] }).__opened = [];
    window.addEventListener("latex-review:open-source", (event) => {
      event.preventDefault();
      (window as unknown as { __opened: unknown[] }).__opened.push((event as CustomEvent).detail);
    });
  });
  const failed = page.locator('.comparison-waiting[data-state="failed"]');
  await expect(failed).toContainText("PDF comparison failed");
  await expect(page.locator(".change .source")).toHaveCount(0);
  await failed.getByRole("button", { name: "Show LaTeX source", exact: true }).click();
  await expect(page.locator('.change[data-stop="0"] .source')).toHaveCount(0);
  expect(await page.evaluate(() => ((window as unknown as { __opened?: unknown[] }).__opened ?? []).length)).toBe(1);
  await failed.getByRole("button", { name: "Retry comparison", exact: true }).click();
  await expect.poll(() => publishRequests).toBe(2);
  await expect(page.locator(".pdf-strip img").first()).toBeVisible({ timeout: 10000 });
  await expect(page.locator(".change .source")).toHaveCount(0);
});

test("pending comparison list groups waiting changes with inline previews and a single progress strip", async ({ page }) => {
  const sampleUnits = [
    { id: "w01", file: "abstract.tex", status: "modified", kind: "text", whole_file: false, ops: [], old_start: 35, old_end: 36, new_start: 35, new_end: 36, old_text: "We evaluate our framework on three standard benchmarks.", new_text: "We evaluate our framework on five challenging benchmarks.", truncated: false, waiting: true },
    { id: "w02", file: "abstract.tex", status: "modified", kind: "text", whole_file: false, ops: [], old_start: 39, old_end: 40, new_start: 39, new_end: 40, old_text: "Existing approaches rely on hand-crafted heuristics for alignment.", new_text: "Prior methods depend on brittle heuristics for cross-modal alignment.", truncated: false, waiting: true },
    { id: "w03", file: "abstract.tex", status: "modified", kind: "text", whole_file: false, ops: [], old_start: 40, old_end: 40, new_start: 40, new_end: 40, old_text: "Our model achieves 94.2% accuracy under zero-shot transfer.", new_text: "Our model reaches 95.1% accuracy under zero-shot transfer.", truncated: false, waiting: true },
    { id: "w04", file: "abstract.tex", status: "modified", kind: "text", whole_file: false, ops: [], old_start: 43, old_end: 49, new_start: 43, new_end: 49, old_text: "", new_text: "Furthermore, ablations confirm that each stage contributes measurably to calibration.", truncated: false, waiting: true },
    { id: "w05", file: "abstract.tex", status: "modified", kind: "text", whole_file: false, ops: [], old_start: 49, old_end: 49, new_start: 49, new_end: 49, old_text: "We omit preliminary synthetic runs from the main table.", new_text: "", truncated: false, waiting: true },
    { id: "w06", file: "abstract.tex", status: "modified", kind: "text", whole_file: false, ops: [], old_start: 50, old_end: 50, new_start: 50, new_end: 50, old_text: "Training converges within twelve hours on a single GPU.", new_text: "Training converges within eight hours on a single A100 GPU.", truncated: false, waiting: true },
    { id: "w07", file: "abstract.tex", status: "modified", kind: "text", whole_file: false, ops: [], old_start: 50, old_end: 52, new_start: 50, new_end: 52, old_text: "Memory overhead stays below 4 GB across all batch sizes.", new_text: "Peak memory remains under 3.2 GB across all tested batch sizes.", truncated: false, waiting: true },
    { id: "w08", file: "abstract.tex", status: "modified", kind: "text", whole_file: false, ops: [], old_start: 55, old_end: 56, new_start: 55, new_end: 56, old_text: `${"前".repeat(21)}，${"甲".repeat(180)}`, new_text: `${"前".repeat(21)}，乙`, truncated: false, waiting: true },
    { id: "w09", file: "abstract.tex", status: "modified", kind: "text", whole_file: false, ops: [], old_start: 56, old_end: 56, new_start: 56, new_end: 56, old_text: "甲".repeat(180), new_text: "乙", truncated: false, waiting: true },
    { id: "w10", file: "figures/overview.png", status: "modified", kind: "binary", whole_file: true, ops: [], old_start: 1, old_end: 1, new_start: 1, new_end: 1, old_text: "", new_text: "", truncated: false, waiting: true },
  ];
  const decisions = Object.fromEntries(sampleUnits.map((unit) => [unit.id, "pending"]));

  await page.route("**/api/tasks/tighten-design/state*", async route => {
    const response = await route.fetch({ url: route.request().url().replace(/([?&]round=)\d+/, "$11") });
    const state = await response.json();
    await route.fulfill({
      response,
      json: {
        ...state,
        round: 1,
        latest: 1,
        state: "building",
        rendering: "pending",
        job: { id: "job-1", task: "tighten-design", status: "running", phase: "build", result: {}, created: Math.floor(Date.now() / 1000) },
        decisions,
        waiting: sampleUnits.map((unit) => unit.id),
      },
    });
  });
  await page.route("**/api/tasks/tighten-design/rounds/*", async route => {
    const response = await route.fetch({ url: route.request().url().replace(/\/rounds\/\d+$/, "/rounds/1") });
    const detail = await response.json();
    await route.fulfill({
      response,
      json: {
        ...detail,
        round: 1,
        rendering: "pending",
        units: sampleUnits,
        sections: [],
        loose: sampleUnits.map((unit) => ({ kind: "change", units: [unit.id], identical: false, before: [], after: [], waiting: true })),
        pdf: undefined,
      },
    });
  });

  const assertCardControlsInBounds = async (stopIndex: number) => {
    const outOfBounds = await page.evaluate((idx) => {
      const card = document.querySelector<HTMLElement>(`.change[data-stop="${idx}"]`);
      if (!card) return ["missing card"];
      const cardBox = card.getBoundingClientRect();
      const head = card.querySelector<HTMLElement>(".change-head");
      if (!head) return ["missing header"];
      const issues: string[] = [];
      for (const el of head.querySelectorAll<HTMLElement>("button")) {
        if (el.closest(".dock") && getComputedStyle(el.closest(".dock")!).position === "fixed") continue;
        const box = el.getBoundingClientRect();
        if (!box.width || !box.height) continue;
        if (box.left < cardBox.left - 1 || box.right > cardBox.right + 1 || box.bottom > cardBox.bottom + 1) {
          issues.push(`${el.className}:${Math.round(box.left)}-${Math.round(box.right)} vs ${Math.round(cardBox.left)}-${Math.round(cardBox.right)}`);
        }
      }
      return issues;
    }, stopIndex);
    expect(outOfBounds).toEqual([]);
  };

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${page.url().split("?")[0]}?task=tighten-design&lang=zh-CN`);
  await page.evaluate(() => { document.documentElement.dataset.papilotSource = "1"; });
  await expect(page.locator(".comparison-progress-banner")).toBeVisible();
  await expect(page.locator("progress.comparison-progress-bar")).toBeVisible();
  await expect(page.locator('.change[data-stop="2"]')).toBeVisible();
  await page.locator('.change[data-stop="2"]').click();
  await expect(page.locator('.change[data-stop="2"]')).toHaveClass(/\bcurrent\b/);
  // No duplicate "PDF comparison in progress" pill in the selected waiting card's header.
  await expect(page.locator('.change[data-stop="2"] .change-head .comparison-pending')).toHaveCount(0);
  // Text edits show inline diff preview (including long CJK replacements keeping both sides); binary edit keeps visible waiting message.
  await expect(page.locator('.change[data-stop="2"] .comparison-waiting-preview')).toContainText("95.1%");
  await expect(page.locator('.change[data-stop="8"] .comparison-waiting-preview ins')).toHaveText("乙");
  await expect(page.locator('.change[data-stop="9"] .comparison-waiting-message')).not.toHaveClass(/comparison-waiting-sr/);
  // Contiguous waiting cards share hairline borders with zero gap between them.
  const gap = await page.evaluate(() => {
    const a = document.querySelector('.change[data-stop="1"]')?.getBoundingClientRect();
    const b = document.querySelector('.change[data-stop="2"]')?.getBoundingClientRect();
    return a && b ? Math.round(b.top - a.bottom) : 99;
  });
  expect(gap).toBeLessThanOrEqual(0);
  await assertCardControlsInBounds(2);
  const desktopOverflow = await page.locator("#paper").evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(desktopOverflow).toBeLessThanOrEqual(1);

  // Standalone mobile viewport check (controls remain within card bounds, and long replacements—with or without leading context—show both sides).
  await page.setViewportSize({ width: 390, height: 844 });
  await assertCardControlsInBounds(2);
  for (const stopIndex of [7, 8]) {
    const replacementVisible = await page.evaluate((idx) => {
      const preview = document.querySelector<HTMLElement>(`.change[data-stop="${idx}"] .comparison-waiting-preview`);
      const del = preview?.querySelector<HTMLElement>("del");
      const ins = preview?.querySelector<HTMLElement>("ins");
      if (!preview || !del || !ins) return null;
      const p = preview.getBoundingClientRect(), d = del.getBoundingClientRect(), i = ins.getBoundingClientRect();
      return {
        delVisible: d.width > 0 && d.left >= p.left - 1 && d.right <= p.right + 1,
        insVisible: i.width > 0 && i.left >= p.left - 1 && i.right <= p.right + 1,
      };
    }, stopIndex);
    expect(replacementVisible).toEqual({ delVisible: true, insVisible: true });
  }
  const mobileOverflow = await page.locator("#paper").evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(mobileOverflow).toBeLessThanOrEqual(1);

  // Embedded phone mode (real host stylesheet + data-papilot-phone): detached fixed dock stays inside viewport.
  const reviewFrameSource = readFileSync(new URL("../../../src/web/review-frame.tsx", import.meta.url), "utf8");
  const embedCssMatch = reviewFrameSource.match(/style\.textContent\s*=\s*themeStyles\s*\+\s*`([\s\S]*?)`;/);
  expect(embedCssMatch).toBeTruthy();
  const themeCss = readFileSync(new URL("../../../src/web/theme.css", import.meta.url), "utf8");
  await page.evaluate(({ css }) => {
    const style = document.createElement("style");
    style.id = "papilot-embed-style";
    style.textContent = css;
    document.head.append(style);
    document.documentElement.toggleAttribute("data-papilot-phone", true);
  }, { css: `${themeCss}\n${embedCssMatch![1]}` });
  const dock = page.locator('.change[data-stop="2"] .dock');
  await expect(dock.locator(".comparison-pending")).toBeVisible();
  await expect(dock.locator(".position")).toHaveText("3 / 10");
  await expect(dock.locator("button.comment")).toBeVisible();
  const dockMetrics = await dock.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const pos = getComputedStyle(el).position;
    const issues: string[] = [];
    if (box.left < -1 || box.right > window.innerWidth + 1 || box.bottom > window.innerHeight + 1 || box.top < 0) {
      issues.push(`dock:${Math.round(box.left)},${Math.round(box.top)}-${Math.round(box.right)},${Math.round(box.bottom)}`);
    }
    for (const child of el.querySelectorAll<HTMLElement>("button, .position, .comparison-pending")) {
      const c = child.getBoundingClientRect();
      if (
        c.width <= 0 ||
        c.height <= 0 ||
        c.left < box.left - 1 ||
        c.right > box.right + 1 ||
        c.top < box.top - 1 ||
        c.bottom > box.bottom + 1
      ) {
        issues.push(`${child.className}:${Math.round(c.left)},${Math.round(c.top)}-${Math.round(c.right)},${Math.round(c.bottom)} vs ${Math.round(box.left)},${Math.round(box.top)}-${Math.round(box.right)},${Math.round(box.bottom)}`);
      }
    }
    return { pos, issues };
  });
  expect(dockMetrics).toEqual({ pos: "fixed", issues: [] });
  await assertCardControlsInBounds(2);
  const phoneOverflow = await page.locator("#paper").evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(phoneOverflow).toBeLessThanOrEqual(1);
});

test("top-bar change navigator steps between changes and re-centers the current one", async ({ page }) => {
  const nav = page.locator(".bar .change-nav");
  await expect(nav).toBeVisible();
  const prev = nav.getByRole("button", { name: "Previous change", exact: true });
  const next = nav.getByRole("button", { name: "Next change", exact: true });
  const pos = nav.locator(".change-nav-position");
  const total = await page.locator("article.change").count();
  expect(total).toBeGreaterThan(1);
  // Only one visible Previous/Next change control exists at a time.
  await expect(page.getByRole("button", { name: "Previous change", exact: true })).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Next change", exact: true })).toHaveCount(1);
  await expect(prev).toBeDisabled();
  await expect(next).toBeEnabled();
  await expect(pos).toHaveAccessibleName(`Change 1 / ${total}`);
  expect(await pos.innerText()).toBe(`Change 1 / ${total}`);
  await next.click();
  await expect(page.locator(".change.current")).toHaveAttribute("data-stop", "1");
  await expect(prev).toBeEnabled();
  await expect(pos).toHaveAccessibleName(`Change 2 / ${total}`);
  expect(await pos.innerText()).toBe(`Change 2 / ${total}`);
  await prev.click();
  await expect(page.locator(".change.current")).toHaveAttribute("data-stop", "0");
  await expect(prev).toBeDisabled();
  await expect(pos).toHaveAccessibleName(`Change 1 / ${total}`);
  // Scrolling away and clicking the counter re-centers Change 1.
  await page.locator("#paper").evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await pos.click();
  await expect(page.locator('.change[data-stop="0"]')).toBeInViewport();
  // Switching to phone dock hands prev/next off cleanly without duplicating buttons.
  await page.evaluate(() => document.documentElement.setAttribute("data-papilot-phone", ""));
  await expect(page.locator(".bar .change-nav")).toHaveCount(0);
  await expect(page.locator(".change.current .dock .nav")).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Previous change", exact: true })).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Next change", exact: true })).toHaveCount(1);
});

test("clicking individual highlights in a multi-unit card lets you accept one edit and reject another directly on the PDF", async ({ page }) => {
  const svg = (label: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="500" height="40" viewBox="0 0 500 40"><rect width="500" height="40" fill="#fff"/><text x="16" y="25" font-size="14" fill="#111">${label}</text></svg>`;
  const decisions: Record<string, "pending" | "accepted" | "rejected" | "commented"> = {
    u1: "pending",
    u2: "pending",
  };
  const decideCalls: { action: string; changes: string[] }[] = [];
  await page.route("**/files/before.svg", (route) =>
    route.fulfill({ contentType: "image/svg+xml", body: svg("Old first and old second.") }),
  );
  await page.route("**/files/before-clean.svg", (route) =>
    route.fulfill({ contentType: "image/svg+xml", body: svg("Old first and old second.") }),
  );
  await page.route("**/files/after.svg", (route) =>
    route.fulfill({ contentType: "image/svg+xml", body: svg("New first and new second.") }),
  );
  await page.route("**/files/after-clean.svg", (route) =>
    route.fulfill({ contentType: "image/svg+xml", body: svg("New first and new second.") }),
  );
  await page.route("**/mixed-files/unit-pick/1/k1/mixed.svg", (route) =>
    route.fulfill({ contentType: "image/svg+xml", body: svg("New first and old second.") }),
  );
  const mixedCalls: Array<{ units: string[]; accepted: string[] }> = [];
  await page.route("**/rounds/1/mixed", async (route) => {
    const body = route.request().postDataJSON() as { units: string[]; accepted: string[] };
    mixedCalls.push(body);
    await route.fulfill({
      json: {
        files: "/mixed-files/unit-pick/1/k1/",
        strips: [
          {
            src: "mixed.svg",
            clean: "mixed.svg",
            width: 500,
            height: 40,
            page: 1,
            label: "1",
            top: 100,
          },
        ],
      },
    });
  });
  const statePayload = (extra: Record<string, unknown> = {}) => ({
    task: "unit-pick",
    title: "Per-unit PDF decisions",
    state: "reviewing",
    latest: 1,
    round: 1,
    closed: false,
    decisions: { ...decisions },
    comments: {},
    csrf: "tok",
    undo: decideCalls.length
      ? { id: `d-${decideCalls.length}`, kind: decideCalls.at(-1)!.action, changes: decideCalls.at(-1)!.changes }
      : null,
    history: [{ number: 1, created: 1700000000 }],
    ...extra,
  });
  await page.route("**/state**", (route) => route.fulfill({ json: statePayload() }));
  await page.route("**/rounds/1", (route) =>
    route.fulfill({
      json: {
        task: "unit-pick",
        round: 1,
        before: "b",
        after: "a",
        files: "/files/",
        warnings: [],
        units: [
          {
            id: "u1",
            file: "main.tex",
            status: "modified",
            kind: "text",
            whole_file: false,
            truncated: false,
            old_start: 10,
            old_end: 10,
            new_start: 10,
            new_end: 10,
            old_text: "Old first",
            new_text: "New first",
            ops: [],
          },
          {
            id: "u2",
            file: "main.tex",
            status: "modified",
            kind: "text",
            whole_file: false,
            truncated: false,
            old_start: 10,
            old_end: 10,
            new_start: 10,
            new_end: 10,
            old_text: "old second",
            new_text: "new second",
            ops: [],
          },
        ],
        sections: [
          {
            node: "intro",
            number: "1",
            title: "Intro",
            blocks: [
              {
                kind: "change",
                units: ["u1", "u2"],
                identical: false,
                before: [
                  {
                    src: "before.svg",
                    clean: "before-clean.svg",
                    width: 500,
                    height: 40,
                    page: 1,
                    label: "1",
                    top: 100,
                    marks: [
                      { unit: "u1", kind: "removed", rect: [16, 10, 90, 28] },
                      { unit: "u2", kind: "removed", rect: [140, 10, 230, 28] },
                    ],
                  },
                ],
                after: [
                  {
                    src: "after.svg",
                    clean: "after-clean.svg",
                    width: 500,
                    height: 40,
                    page: 1,
                    label: "1",
                    top: 100,
                    marks: [
                      { unit: "u1", kind: "added", rect: [16, 10, 90, 28] },
                      { unit: "u2", kind: "added", rect: [140, 10, 230, 28] },
                    ],
                  },
                ],
              },
            ],
          },
        ],
        loose: [],
      },
    }),
  );
  await page.route("**/decide", async (route) => {
    const body = route.request().postDataJSON() as { action: "accept" | "reject" | "comment"; changes: string[] };
    decideCalls.push({ action: body.action, changes: body.changes });
    const nextState = body.action === "accept" ? "accepted" : body.action === "reject" ? "rejected" : "commented";
    for (const id of body.changes) decisions[id] = nextState;
    await route.fulfill({ json: statePayload() });
  });

  await page.route("**/undo", async (route) => {
    const last = decideCalls.pop();
    if (last) for (const id of last.changes) decisions[id] = "pending";
    await route.fulfill({ json: statePayload({ restored: last?.changes ?? [] }) });
  });

  await page.addInitScript(() => {
    window.addEventListener("papilot:note-focus-ready", () => {
      window.dispatchEvent(
        new CustomEvent("papilot:note-groups", {
          detail: {
            round: 1,
            groups: [
              { key: "n1", units: ["u1"] },
              { key: "n2", units: ["u2"] },
            ],
          },
        }),
      );
    });
  });

  await page.goto("/?task=unit-pick");
  const card = page.locator('.change[data-stop="0"]');
  await expect(card).toBeVisible();
  // Explicit multi-edit mode: unified state chips in header (zero duplicate stepper)
  // and only ONE Accept/Reject control layer inside the card.
  const group = card.locator(".change-head .unit-focus-group");
  const chips = card.locator(".change-head .unit-chips .unit-chip");
  await expect(group).toBeVisible();
  await expect(chips).toHaveCount(2);
  await expect(chips.nth(0)).toHaveAttribute("data-unit", "u1");
  await expect(chips.nth(0)).toHaveAttribute("data-state", "pending");
  await expect(chips.nth(0)).toHaveAttribute("data-active", "true");
  await expect(chips.nth(1)).toHaveAttribute("data-unit", "u2");
  await expect(chips.nth(1)).toHaveAttribute("data-state", "pending");
  await expect(chips.nth(1)).not.toHaveAttribute("data-active", "true");
  await expect(card.locator('.pdf-unit-marks g[data-unit="u1"][data-active="true"]')).toHaveCount(2);
  await expect(card.locator(".block-batch-actions")).toHaveCount(0);
  await expect(card.locator(".change-head").getByRole("button", { name: "Accept", exact: true })).toHaveCount(1);
  await page.screenshot({ path: ".cache/plan-b-explicit-multi.png" });

  // Clicking u2 directly on the PDF jumps focus to chip 2; clicking chip 1 returns focus to u1.
  const afterStrip = card.locator(".side.after .pdf-strip");
  const box = (await afterStrip.boundingBox())!;
  await page.mouse.move(box.x + (185 / 500) * box.width, box.y + (19 / 40) * box.height);
  await expect(afterStrip).toHaveAttribute("data-unit-hover", "true");
  await page.mouse.click(box.x + (185 / 500) * box.width, box.y + (19 / 40) * box.height);
  await expect(chips.nth(1)).toHaveAttribute("data-active", "true");
  await chips.nth(0).click();
  await expect(chips.nth(0)).toHaveAttribute("data-active", "true");

  // Accept ONLY u1; chip 1 turns accepted and focus advances to chip 2.
  await group.getByRole("button", { name: "Accept", exact: true }).click();
  await expect.poll(() => decideCalls.length).toBe(1);
  expect(decideCalls[0]).toMatchObject({ action: "accept", changes: ["u1"] });
  expect(mixedCalls).toHaveLength(0);
  await expect(chips.nth(0)).toHaveAttribute("data-state", "accepted");
  await expect(chips.nth(1)).toHaveAttribute("data-state", "pending");
  await expect(chips.nth(1)).toHaveAttribute("data-active", "true");
  await expect(card.locator('.pdf-unit-marks g[data-unit="u1"][data-state="accepted"]')).toHaveCount(2);
  await expect(card.locator('.pdf-unit-marks g[data-unit="u2"][data-active="true"]')).toHaveCount(2);

  // Clicking back on accepted chip 1 shows its decided state pill in the header.
  await chips.nth(0).click();
  await expect(chips.nth(0)).toHaveAttribute("data-active", "true");
  await expect(group.locator('.unit-focus-state[data-state="accepted"]')).toBeVisible();
  await chips.nth(1).click();

  // Reject ONLY u2; block finishes with mixed decisions and triggers ONE mixed compile.
  await group.getByRole("button", { name: "Reject", exact: true }).click();
  await expect.poll(() => decideCalls.length).toBe(2);
  expect(decideCalls[1]).toEqual({ action: "reject", changes: ["u2"] });
  await expect(group).toHaveCount(0);
  await expect.poll(() => mixedCalls.length).toBe(1);
  expect(mixedCalls[0]).toEqual({ units: ["u1", "u2"], accepted: ["u1"] });
  await expect(card).toHaveAttribute("data-state", "mixed");
  await expect(card).toHaveAttribute("data-resolved", "mixed");
  await expect(card.locator(".side.after.mixed-resolved")).toBeVisible();
  await expect(card.locator(".side.before")).toBeHidden();
  await expect(card.locator(".side.after:not(.mixed-resolved)")).toBeHidden();

  // Undo restores the Before/After strips and chips immediately.
  const undoKey = process.platform === "darwin" ? "Meta+z" : "Control+z";
  await page.keyboard.press(undoKey);
  await expect(card).not.toHaveAttribute("data-resolved", "mixed");
  await expect(chips.nth(0)).toHaveAttribute("data-state", "accepted");
  await expect(chips.nth(1)).toHaveAttribute("data-state", "pending");
  await expect(card.locator(".side.before")).toBeVisible();
  await expect(card.locator(".side.after:not(.mixed-resolved)")).toBeVisible();
});

test("overflowing per-unit chips show a position count and sync active unit to source events", async ({ page }) => {
  const unitIds = Array.from({ length: 12 }, (_, i) => `u${i + 1}`);
  const decisions: Record<string, string> = Object.fromEntries(unitIds.map((id) => [id, "pending"]));
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 500 60"><rect width="500" height="60" fill="#fff"/></svg>';
  await page.route("**/files/chip-overflow/1/*.svg", (route) =>
    route.fulfill({ contentType: "image/svg+xml", body: svg }),
  );
  await page.route("**/api/tasks/chip-overflow/state*", (route) =>
    route.fulfill({
      json: {
        csrf: "tok",
        sourceEditing: true,
        deferred: false,
        task: "chip-overflow",
        title: "Chip overflow",
        closed: false,
        state: "reviewing",
        latest: 1,
        round: 1,
        history: [{ number: 1, created: 1 }],
        decisions,
        comments: [],
        waiting: [],
      },
    }),
  );
  await page.route("**/api/tasks/chip-overflow/rounds/1", (route) =>
    route.fulfill({
      json: {
        task: "chip-overflow",
        round: 1,
        before: "aaaa",
        after: "bbbb",
        files: "/files/chip-overflow/1/",
        units: unitIds.map((id, i) => ({
          id,
          file: "paper/method.tex",
          status: "modified",
          kind: "text",
          whole_file: false,
          ops: [["replace", i * 2, i * 2 + 1, i * 2, i * 2 + 1]],
          text_ops: [["replace", i * 10, i * 10 + 4, i * 10, i * 10 + 4]],
          old_start: i * 2 + 1,
          old_end: i * 2 + 1,
          new_start: i * 2 + 1,
          new_end: i * 2 + 1,
          old_text: `old${i + 1}`,
          new_text: `new${i + 1}`,
          visual: "text",
          pages: ["1"],
          section: "1 Method",
        })),
        sections: [
          {
            node: "sec:1",
            number: "1",
            title: "Method",
            blocks: [
              {
                kind: "change",
                units: unitIds,
                before: [
                  {
                    src: "before.svg",
                    clean: "before.svg",
                    width: 500,
                    height: 60,
                    page: 1,
                    label: "1",
                    marks: unitIds.map((id, i) => ({
                      kind: "removed",
                      unit: id,
                      rect: [10 + i * 38, 10, 42 + i * 38, 24],
                    })),
                  },
                ],
                after: [
                  {
                    src: "after.svg",
                    clean: "after.svg",
                    width: 500,
                    height: 60,
                    page: 1,
                    label: "1",
                    marks: unitIds.map((id, i) => ({
                      kind: "added",
                      unit: id,
                      rect: [10 + i * 38, 10, 42 + i * 38, 24],
                    })),
                  },
                ],
              },
            ],
          },
        ],
        loose: [],
        warnings: [],
        builds: [],
      },
    }),
  );

  await page.addInitScript((ids: string[]) => {
    const win = window as unknown as {
      __currentEvents: unknown[];
      __openSourceEvents: unknown[];
    };
    win.__currentEvents = [];
    win.__openSourceEvents = [];
    window.addEventListener("papilot:note-focus-ready", () => {
      window.dispatchEvent(
        new CustomEvent("papilot:note-groups", {
          detail: {
            round: 1,
            groups: ids.map((id, i) => ({ key: `n${i + 1}`, units: [id] })),
          },
        }),
      );
    });
    window.addEventListener("papilot:review:current", (event) => {
      win.__currentEvents.push((event as CustomEvent).detail);
    });
    document.addEventListener("DOMContentLoaded", () => {
      document.documentElement.dataset.papilotSource = "1";
    });
    window.addEventListener("latex-review:open-source", (event) => {
      event.preventDefault();
      win.__openSourceEvents.push((event as CustomEvent).detail);
    });
  }, unitIds);

  await page.goto("/?task=chip-overflow");
  const card = page.locator('.change[data-stop="0"]');
  await expect(card).toBeVisible();
  const count = card.locator(".unit-chips-count");
  await expect(count).toHaveText("1/12");

  // Confirm the chip strip actually overflows horizontally.
  const overflow = await card.locator(".unit-chips").evaluate((el) => ({
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }));
  expect(overflow.scrollWidth).toBeGreaterThan(overflow.clientWidth);

  // Navigate to u11 via keyboard (without Playwright's click-scrolling) to exercise horizontal auto-scroll.
  for (let step = 0; step < 10; step++) {
    await page.keyboard.press("ArrowRight");
  }
  const chip11 = card.locator('.unit-chip[data-unit="u11"]');
  await expect(count).toHaveText("11/12");
  await expect(chip11).toHaveAttribute("data-active", "true");
  const scrolled = await card.locator(".unit-chips").evaluate((el) => {
    const active = el.querySelector<HTMLElement>('.unit-chip[data-unit="u11"]')!;
    const lr = el.getBoundingClientRect(), cr = active.getBoundingClientRect();
    return { scrollLeft: el.scrollLeft, visible: cr.left >= lr.left && cr.right <= lr.right };
  });
  expect(scrolled.scrollLeft).toBeGreaterThan(0);
  expect(scrolled.visible).toBe(true);
  const currentEvents = await page.evaluate(
    () => (window as unknown as { __currentEvents: { from: string; units: { id: string }[] }[] }).__currentEvents,
  );
  expect(currentEvents.at(-1)?.units[0]?.id).toBe("u11");
  expect(currentEvents.at(-1)?.from).toBe("scroll");

  // Opening LaTeX source targets the focused sub-unit u11 rather than only u1.
  await card.locator(".change-head button.source-toggle").click();
  const openEvents = await page.evaluate(
    () => (window as unknown as { __openSourceEvents: { change: string; lines: [number, number] }[] }).__openSourceEvents,
  );
  expect(openEvents.at(-1)?.change).toBe("u11");
  expect(openEvents.at(-1)?.lines).toEqual([20, 21]);
});

test("unannotated multi-unit blocks decide as one change and annotations group their own units", async ({ page }) => {
  const unitIds = ["u1", "u2", "u3"];
  const decisions: Record<string, string> = { u1: "pending", u2: "pending", u3: "pending" };
  const decideCalls: { action: string; changes: string[] }[] = [];
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 500 40"><rect width="500" height="40" fill="#fff"/></svg>';
  await page.route("**/files/note-split/1/*.svg", (route) =>
    route.fulfill({ contentType: "image/svg+xml", body: svg }),
  );
  const statePayload = () => ({
    task: "note-split",
    title: "Annotation-only unit split",
    state: "reviewing",
    latest: 1,
    round: 1,
    closed: false,
    decisions: { ...decisions },
    comments: {},
    csrf: "tok",
    undo: decideCalls.length
      ? { id: `d-${decideCalls.length}`, kind: decideCalls.at(-1)!.action, changes: decideCalls.at(-1)!.changes }
      : null,
    history: [{ number: 1, created: 1700000000 }],
  });
  await page.route("**/api/tasks/note-split/state*", (route) => route.fulfill({ json: statePayload() }));
  await page.route("**/api/tasks/note-split/rounds/1", (route) =>
    route.fulfill({
      json: {
        task: "note-split",
        round: 1,
        before: "b",
        after: "a",
        files: "/files/note-split/1/",
        warnings: [],
        units: unitIds.map((id, i) => ({
          id,
          file: "main.tex",
          status: "modified",
          kind: "text",
          whole_file: false,
          truncated: false,
          old_start: 10 + i,
          old_end: 10 + i,
          new_start: 10 + i,
          new_end: 10 + i,
          old_text: `old ${i + 1}`,
          new_text: `new ${i + 1}`,
          ops: [],
        })),
        sections: [
          {
            node: "intro",
            number: "1",
            title: "Intro",
            blocks: [
              {
                kind: "change",
                units: unitIds,
                identical: false,
                before: [
                  {
                    src: "before.svg",
                    clean: "before-clean.svg",
                    width: 500,
                    height: 40,
                    page: 1,
                    label: "1",
                    top: 100,
                    marks: [
                      { unit: "u1", kind: "removed", rect: [16, 10, 90, 28] },
                      { unit: "u2", kind: "removed", rect: [140, 10, 230, 28] },
                      { unit: "u3", kind: "removed", rect: [280, 10, 380, 28] },
                    ],
                  },
                ],
                after: [
                  {
                    src: "after.svg",
                    clean: "after-clean.svg",
                    width: 500,
                    height: 40,
                    page: 1,
                    label: "1",
                    top: 100,
                    marks: [
                      { unit: "u1", kind: "added", rect: [16, 10, 90, 28] },
                      { unit: "u2", kind: "added", rect: [140, 10, 230, 28] },
                      { unit: "u3", kind: "added", rect: [280, 10, 380, 28] },
                    ],
                  },
                ],
              },
            ],
          },
        ],
        loose: [],
      },
    }),
  );
  await page.route("**/api/tasks/note-split/decide", async (route) => {
    const body = route.request().postDataJSON() as { action: "accept" | "reject" | "comment"; changes: string[] };
    decideCalls.push({ action: body.action, changes: body.changes });
    const nextState = body.action === "accept" ? "accepted" : body.action === "reject" ? "rejected" : "commented";
    for (const id of body.changes) decisions[id] = nextState;
    await route.fulfill({ json: statePayload() });
  });
  await page.route("**/api/tasks/note-split/undo", async (route) => {
    const last = decideCalls.pop();
    if (last) for (const id of last.changes) decisions[id] = "pending";
    await route.fulfill({ json: { ...statePayload(), restored: last?.changes ?? [] } });
  });

  await page.goto("/?task=note-split");
  const card = page.locator('.change[data-stop="0"]');
  await expect(card).toBeVisible();

  // 1. Without annotations, a 3-unit block shows zero chips and accepts all 3 units in one click.
  await expect(card.locator(".unit-chip")).toHaveCount(0);
  await expect(card.locator(".unit-focus-group")).toHaveCount(0);
  await card.locator(".change-head button.accept").click();
  await expect.poll(() => decideCalls.length).toBe(1);
  expect(decideCalls[0]).toEqual({ action: "accept", changes: ["u1", "u2", "u3"] });

  // Undo to restore pending state.
  await page.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
  await expect.poll(() => decideCalls.length).toBe(0);
  await expect(card).toHaveAttribute("data-state", "pending");

  // 2. A single annotation covering the entire block still shows zero chips.
  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent("papilot:note-groups", {
        detail: { round: 1, groups: [{ key: "n1", units: ["u1", "u2", "u3"] }] },
      }),
    );
  });
  await expect(card.locator(".unit-chip")).toHaveCount(0);

  // 3. Two annotations sharing the block create 2 chips: n1 owns [u1, u2] and n2 owns [u3].
  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent("papilot:note-groups", {
        detail: {
          round: 1,
          groups: [
            { key: "n1", units: ["u1", "u2"] },
            { key: "n2", units: ["u3"] },
          ],
        },
      }),
    );
  });
  const chips = card.locator(".unit-chip");
  await expect(chips).toHaveCount(2);
  await expect(chips.nth(0)).toHaveAttribute("data-unit", "u1");
  await expect(chips.nth(1)).toHaveAttribute("data-unit", "u3");

  // Clicking chip 2 then clicking u2's mark on the PDF strip activates chip 1 (since u2 belongs to n1).
  await chips.nth(1).click();
  await expect(chips.nth(1)).toHaveAttribute("data-active", "true");
  const afterStrip = card.locator(".side.after .pdf-strip");
  const box = (await afterStrip.boundingBox())!;
  await page.mouse.click(box.x + (185 / 500) * box.width, box.y + (19 / 40) * box.height);
  await expect(chips.nth(0)).toHaveAttribute("data-active", "true");

  // Accepting chip 1 decides BOTH u1 and u2 in a single request and advances to chip 2 (u3).
  await card.locator(".unit-focus-group").getByRole("button", { name: "Accept", exact: true }).click();
  await expect.poll(() => decideCalls.length).toBe(1);
  expect(decideCalls[0]).toEqual({ action: "accept", changes: ["u1", "u2"] });
  await expect(chips.nth(0)).toHaveAttribute("data-state", "accepted");
  await expect(chips.nth(1)).toHaveAttribute("data-state", "pending");
  await expect(chips.nth(1)).toHaveAttribute("data-active", "true");

  // 4. Undo, then verify one partial annotation (n1: [u1]) splits off the unannotated remainder [u2, u3] into 1 group.
  await page.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
  await expect.poll(() => decideCalls.length).toBe(0);
  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent("papilot:note-groups", {
        detail: { round: 1, groups: [{ key: "n1", units: ["u1"] }] },
      }),
    );
  });
  await expect(chips).toHaveCount(2);
  await expect(chips.nth(0)).toHaveAttribute("data-units", "u1");
  await expect(chips.nth(1)).toHaveAttribute("data-units", "u2 u3");
  await chips.nth(1).click();
  await card.locator(".unit-focus-group").getByRole("button", { name: "Accept", exact: true }).click();
  await expect.poll(() => decideCalls.length).toBe(1);
  expect(decideCalls[0]).toEqual({ action: "accept", changes: ["u2", "u3"] });
});

test("ordinary multi-file grouped edits support independent decisions and secondary file source access", async ({
  page,
}) => {
  const decisions: Record<string, "pending" | "accepted" | "rejected"> = { u1: "pending", u2: "pending" };
  const decideCalls: { action: string; changes: string[] }[] = [];
  const statePayload = () => ({
    csrf: "test-token",
    task: "multi-file-edits",
    title: "Multi-file edits",
    closed: false,
    state: "reviewing",
    latest: 1,
    round: 1,
    revision: "rev-1",
    decisions: { ...decisions },
    comments: {},
    undo: null,
    history: [{ number: 1, created: 1700000000 }],
  });
  await page.route("**/api/tasks/multi-file-edits/state*", (route) => route.fulfill({ json: statePayload() }));
  await page.route("**/api/tasks/multi-file-edits/rounds/1", (route) =>
    route.fulfill({
      json: {
        task: "multi-file-edits",
        round: 1,
        before: "before",
        after: "after",
        warnings: [],
        files: "/files/multi-file-edits/1/",
        sections: [
          {
            node: "intro",
            title: "Introduction",
            number: "1",
            blocks: [{ kind: "change", units: ["u1", "u2"], identical: false, before: [], after: [] }],
          },
        ],
        loose: [],
        units: [
          {
            id: "u1",
            file: "main.tex",
            status: "modified",
            kind: "text",
            whole_file: false,
            ops: [["replace", 4, 5, 4, 5]],
            old_start: 5,
            old_end: 5,
            new_start: 5,
            new_end: 5,
            old_text: "Old intro",
            new_text: "New intro",
            truncated: false,
          },
          {
            id: "u2",
            file: "figures/table.tex",
            status: "modified",
            kind: "figure",
            whole_file: true,
            ops: [],
            old_start: 1,
            old_end: 12,
            new_start: 1,
            new_end: 14,
            old_text: "Old table",
            new_text: "New table",
            truncated: false,
          },
        ],
      },
    }),
  );
  await page.route("**/api/tasks/multi-file-edits/decide", async (route) => {
    const body = route.request().postDataJSON() as { action: "accept" | "reject"; changes: string[] };
    decideCalls.push(body);
    for (const id of body.changes) decisions[id] = body.action === "accept" ? "accepted" : "rejected";
    await route.fulfill({ json: statePayload() });
  });

  await page.goto("/?task=multi-file-edits");
  await page.evaluate(() => {
    document.documentElement.dataset.papilotSource = "1";
    (window as unknown as { __sources: unknown[] }).__sources = [];
    window.addEventListener("latex-review:open-source", (event) => {
      event.preventDefault();
      (window as unknown as { __sources: unknown[] }).__sources.push((event as CustomEvent).detail);
    });
  });

  const card = page.locator('.change[data-stop="0"]');
  await expect(card.locator(".edits-toggle")).toBeVisible();
  await card.locator(".edits-toggle").click();
  await expect(card.locator(".edits-panel")).toBeVisible();
  await expect(card.locator(".edits-row")).toHaveCount(2);

  // Escape closes the disclosure and restores focus to its toggle.
  await page.keyboard.press("Escape");
  await expect(card.locator(".edits-panel")).toHaveCount(0);
  await expect(card.locator(".edits-toggle")).toBeFocused();

  // Reopen, open the secondary figure file directly, and decide u1 independently.
  await card.locator(".edits-toggle").click();
  await card.locator('.edits-row[data-unit="u2"] .edits-row-source').click();
  await expect(card.locator(".edits-panel")).toHaveCount(0);
  const sources = await page.evaluate(() => (window as unknown as { __sources: { file: string; change: string; lines: number[] }[] }).__sources);
  expect(sources).toHaveLength(1);
  expect(sources[0]).toMatchObject({ file: "figures/table.tex", change: "u2", lines: [0, 14] });

  await card.locator(".edits-toggle").click();
  await card.locator('.edits-row[data-unit="u1"] button.accept').click();
  await expect.poll(() => decideCalls.length).toBe(1);
  expect(decideCalls[0]).toMatchObject({ action: "accept", changes: ["u1"] });
  await expect(card.locator('.edits-row[data-unit="u1"]')).toHaveAttribute("data-state", "accepted");
  await expect(card.locator('.edits-row[data-unit="u2"]')).toHaveAttribute("data-state", "pending");
});

test("source availability respects focused group eligibility, reverted additions, closed tasks, and dynamic host changes", async ({
  page,
}) => {
  let closed = false;
  let decisions: Record<string, "pending" | "accepted" | "rejected"> = {
    uText: "pending",
    uDeleted: "pending",
    uAdded: "pending",
  };
  const statePayload = () => ({
    csrf: "test-token",
    task: "source-eligibility",
    title: "Source eligibility",
    closed,
    state: closed ? "done" : "reviewing",
    latest: 1,
    round: 1,
    revision: "rev-1",
    decisions: { ...decisions },
    comments: {},
    undo: null,
    history: [{ number: 1, created: 1700000000 }],
  });
  await page.route("**/api/tasks/source-eligibility/state*", (route) => route.fulfill({ json: statePayload() }));
  await page.route("**/api/tasks/source-eligibility/rounds/1", (route) =>
    route.fulfill({
      json: {
        task: "source-eligibility",
        round: 1,
        before: "before",
        after: "after",
        warnings: [],
        files: "/files/source-eligibility/1/",
        sections: [
          {
            node: "intro",
            title: "Introduction",
            number: "1",
            blocks: [
              {
                kind: "change",
                units: ["uText", "uDeleted"],
                identical: false,
                before: [],
                after: [
                  {
                    src: "a.png",
                    clean: "a.png",
                    width: 400,
                    height: 40,
                    page: 0,
                    label: "1",
                    marks: [
                      { unit: "uText", kind: "ins", rect: [10, 10, 80, 28] },
                      { unit: "uDeleted", kind: "del", rect: [100, 10, 180, 28] },
                    ],
                  },
                ],
              },
              { kind: "change", units: ["uAdded"], identical: false, before: [], after: [] },
            ],
          },
        ],
        loose: [],
        units: [
          {
            id: "uText",
            file: "main.tex",
            status: "modified",
            kind: "text",
            whole_file: false,
            ops: [["replace", 0, 1, 0, 1]],
            old_start: 1,
            old_end: 1,
            new_start: 1,
            new_end: 1,
            old_text: "Before",
            new_text: "After",
            truncated: false,
          },
          {
            id: "uDeleted",
            file: "removed.tex",
            status: "deleted",
            kind: "text",
            whole_file: true,
            ops: [],
            old_start: 1,
            old_end: 5,
            new_start: 0,
            new_end: 0,
            old_text: "Gone",
            new_text: "",
            truncated: false,
          },
          {
            id: "uAdded",
            file: "added.tex",
            status: "added",
            kind: "text",
            whole_file: true,
            ops: [],
            old_start: 0,
            old_end: 0,
            new_start: 1,
            new_end: 3,
            old_text: "",
            new_text: "Fresh",
            truncated: false,
          },
        ],
      },
    }),
  );
  await page.route("**/files/source-eligibility/1/a.png", (route) =>
    route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="40"></svg>' }),
  );
  await page.route("**/api/tasks/source-eligibility/decide", async (route) => {
    const body = route.request().postDataJSON() as { action: "accept" | "reject"; changes: string[] };
    for (const id of body.changes) decisions[id] = body.action === "accept" ? "accepted" : "rejected";
    await route.fulfill({ json: statePayload() });
  });

  await page.goto("/?task=source-eligibility");
  const first = page.locator('.change[data-stop="0"]');
  const second = page.locator('.change[data-stop="1"]');
  await expect(first).toBeVisible();

  // Standalone mode: no source button, and pressing S does not call preventDefault().
  await expect(first.locator(".source-toggle")).toHaveCount(0);
  const standalonePrevented = await page.evaluate(() => {
    let prevented = false;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "s") prevented = event.defaultPrevented;
    };
    window.addEventListener("keydown", onKey);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", bubbles: true, cancelable: true }));
    window.removeEventListener("keydown", onKey);
    return prevented;
  });
  expect(standalonePrevented).toBe(false);

  // Dynamically enabling data-papilot-source updates both button visibility and S shortcut.
  await page.evaluate(() => {
    (window as unknown as { __opened: unknown[] }).__opened = [];
    window.addEventListener("latex-review:open-source", (event) => {
      event.preventDefault();
      (window as unknown as { __opened: unknown[] }).__opened.push((event as CustomEvent).detail);
    });
    document.documentElement.dataset.papilotSource = "1";
  });
  await expect(first.locator(".source-toggle")).toBeVisible();
  await page.keyboard.press("s");
  await expect.poll(() => page.evaluate(() => (window as unknown as { __opened: unknown[] }).__opened.length)).toBe(1);

  // Focusing a deleted-only group hides the header source button even though uText is eligible.
  await page.evaluate(() => {
    window.dispatchEvent(
      new CustomEvent("papilot:note-groups", {
        detail: {
          round: 1,
          groups: [
            { key: "n1", units: ["uText"] },
            { key: "n2", units: ["uDeleted"] },
          ],
        },
      }),
    );
  });
  await expect(first.locator(".unit-chip")).toHaveCount(2);
  await first.locator('.unit-chip[data-unit="uDeleted"]').click();
  await expect(first.locator(".source-toggle")).toHaveCount(0);
  await page.keyboard.press("s");
  expect(await page.evaluate(() => (window as unknown as { __opened: unknown[] }).__opened.length)).toBe(1);

  // Rejecting an added file removes it from the worktree, hiding its source button and disabling S.
  await second.click();
  await expect(second.locator(".source-toggle")).toBeVisible();
  await second.locator(".dock button.reject").click();
  await expect(second).toHaveAttribute("data-state", "rejected");
  await expect(second.locator(".source-toggle")).toHaveCount(0);
  await page.goto("/?task=source-eligibility&history=1");
  await page.evaluate(() => {
    (window as unknown as { __opened: unknown[] }).__opened = [];
    window.addEventListener("latex-review:open-source", (event) => {
      event.preventDefault();
      (window as unknown as { __opened: unknown[] }).__opened.push((event as CustomEvent).detail);
    });
    document.documentElement.dataset.papilotSource = "1";
  });
  await expect(second).toBeVisible();
  await expect(second.locator(".source-toggle")).toHaveCount(0);
  await second.click();
  await page.keyboard.press("s");
  expect(await page.evaluate(() => (window as unknown as { __opened: unknown[] }).__opened.length)).toBe(0);

  // Closing the task hides every source button.
  closed = true;
  await page.reload();
  await page.evaluate(() => {
    document.documentElement.dataset.papilotSource = "1";
  });
  await expect(first).toBeVisible();
  await expect(page.locator(".source-toggle")).toHaveCount(0);
});

test("same-line grouped edits show distinct snippets and accessible names, option previews suppress source, and confirmation modals own Escape", async ({
  page,
}) => {
  const decisions: Record<string, "pending" | "accepted" | "rejected"> = { uA: "pending", uB: "pending", uBib: "pending" };
  const statePayload = () => ({
    csrf: "test-token",
    task: "same-line-edits",
    title: "Same-line edits",
    closed: false,
    state: "reviewing",
    latest: 1,
    round: 1,
    revision: "rev-1",
    decisions: { ...decisions },
    comments: {},
    undo: null,
  });
  const roundDetail = {
    task: "same-line-edits",
    round: 1,
    before: "before",
    after: "after",
    warnings: [],
    files: "/files/same-line-edits/1/",
    sections: [
      {
        node: "intro",
        title: "Introduction",
        number: "1",
        blocks: [
          { kind: "change", units: ["uA", "uB"], identical: false, before: [], after: [] },
          { kind: "change", units: ["uBib", "uA"], identical: false, before: [], after: [] },
        ],
      },
    ],
    loose: [],
    references: {
      entries: [
        {
          id: "refs.bib#unverified2026",
          key: "unverified2026",
          type: "article",
          status: "added",
          unit: "uBib",
          file: "refs.bib",
          lines: [1, 4],
          problems: [],
          fields: [{ name: "title", after: "Unverified Paper", status: "added" }],
          cited: [],
        },
      ],
      missing: [],
    },
    units: [
      {
        id: "uA",
        file: "main.tex",
        status: "modified",
        kind: "text",
        whole_file: false,
        ops: [["replace", 4, 5, 4, 5]],
        old_start: 5,
        old_end: 5,
        new_start: 5,
        new_end: 5,
        old_text: "Our method achieves fast convergence and strong accuracy on every benchmark.",
        new_text: "Our method achieves rapid convergence and strong accuracy on every benchmark.",
        truncated: false,
      },
      {
        id: "uB",
        file: "main.tex",
        status: "modified",
        kind: "text",
        whole_file: false,
        ops: [["replace", 4, 5, 4, 5]],
        old_start: 5,
        old_end: 5,
        new_start: 5,
        new_end: 5,
        old_text: "Our method achieves fast convergence and strong accuracy on every benchmark.",
        new_text: "Our method achieves fast convergence and high accuracy on every benchmark.",
        truncated: false,
      },
      {
        id: "uBib",
        file: "refs.bib",
        status: "added",
        kind: "text",
        whole_file: false,
        ops: [["insert", 0, 0, 0, 4]],
        old_start: 0,
        old_end: 0,
        new_start: 1,
        new_end: 4,
        old_text: "",
        new_text: "@article{unverified2026, title={Unverified Paper}}",
        truncated: false,
      },
    ],
  };
  await page.route("**/api/tasks/same-line-edits/state*", (route) => route.fulfill({ json: statePayload() }));
  await page.route("**/api/tasks/same-line-edits/rounds/1", (route) => route.fulfill({ json: roundDetail }));
  await page.route("**/api/tasks/same-line-edits/rounds/1/references*", (route) =>
    route.fulfill({
      json: {
        pending: 0,
        checks: {
          "refs.bib#unverified2026": { status: "unverified", via: "title", reason: "no-match", differences: [], unavailable: ["DBLP"], checked: 1 },
        },
      },
    }),
  );
  await page.route("**/api/tasks/same-line-edits/decide", async (route) => {
    const body = route.request().postDataJSON() as { action: "accept" | "reject"; changes: string[] };
    for (const id of body.changes) decisions[id] = body.action === "accept" ? "accepted" : "rejected";
    await route.fulfill({ json: statePayload() });
  });

  await page.goto("/?task=same-line-edits");
  await page.evaluate(() => {
    document.documentElement.dataset.papilotSource = "1";
    (window as unknown as { __sources: unknown[] }).__sources = [];
    window.addEventListener("latex-review:open-source", (event) => {
      event.preventDefault();
      (window as unknown as { __sources: unknown[] }).__sources.push((event as CustomEvent).detail);
    });
  });

  const first = page.locator('.change[data-stop="0"]');
  await expect(first.locator(".edits-toggle")).toBeVisible();
  await first.locator(".edits-toggle").click();
  await expect(first.locator('.edits-row[data-unit="uA"] .edits-row-snippet')).toContainText("fast → rapid");
  await expect(first.locator('.edits-row[data-unit="uB"] .edits-row-snippet')).toContainText("strong → high");
  await expect(first.getByRole("button", { name: /Accept:.*fast → rapid/ })).toBeVisible();
  await expect(first.getByRole("button", { name: /Accept:.*strong → high/ })).toBeVisible();

  // Option preview suppresses source actions and S shortcut so unrelated editable source cannot open.
  await page.evaluate((detail) => {
    window.dispatchEvent(new CustomEvent("papilot:option-preview", { detail: { round: 1, units: ["uA"], detail } }));
  }, roundDetail);
  await expect(first.locator(".source-toggle")).toHaveCount(0);
  await page.keyboard.press("s");
  expect(await page.evaluate(() => (window as unknown as { __sources: unknown[] }).__sources.length)).toBe(0);
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("papilot:option-preview", { detail: null }));
  });
  await expect(first.locator(".source-toggle")).toBeVisible();

  // Accepting an unverified bibliography edit from the disclosure closes the disclosure
  // and lets Escape dismiss the confirmation dialog directly.
  const second = page.locator('.change[data-stop="1"]');
  await second.locator(".edits-toggle").click();
  await expect(second.locator(".edits-panel")).toBeVisible();
  await second.locator('.edits-row[data-unit="uBib"] button.accept').click();
  await expect(second.locator(".edits-panel")).toHaveCount(0);
  const dialog = page.locator(".references-confirm");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("accepted option preview retains matching blocks for all linked changes sharing the option key", async ({ page }) => {
  const svgBody = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 60" width="200" height="60"><rect width="200" height="60" fill="#fff"/></svg>`;
  const makeStrip = (src: string, pageNum: number, top: number) => ({
    src,
    clean: src,
    width: 200,
    height: 60,
    page: pageNum,
    label: String(pageNum),
    top,
    marks: [],
    text: [],
  });
  const makeUnit = (id: string, line: number, oldText: string, newText: string) => ({
    id,
    file: "main.tex",
    status: "modified",
    kind: "text",
    whole_file: false,
    ops: [["replace", line - 1, line, line - 1, line]],
    old_start: line,
    old_end: line,
    new_start: line,
    new_end: line,
    old_text: oldText,
    new_text: newText,
    truncated: false,
  });
  const unitA = makeUnit("uA", 1, "original-A", "revised-A");
  const unitB = makeUnit("uB", 2, "old-B", "new-B");
  const unitC = makeUnit("uC", 3, "old-C", "new-C");
  const roundDetail = {
    task: "linked-opt",
    round: 1,
    before: "aaa",
    after: "bbb",
    warnings: [],
    files: "/orig/",
    sections: [
      {
        node: "intro",
        title: "Intro",
        number: "1",
        blocks: [
          {
            kind: "change",
            units: ["uA", "uB"],
            identical: false,
            before: [makeStrip("before-AB.svg", 1, 20)],
            after: [makeStrip("AB.svg", 1, 20)],
          },
          {
            kind: "change",
            units: ["uA", "uC"],
            identical: false,
            before: [makeStrip("before-AC.svg", 2, 20)],
            after: [makeStrip("AC.svg", 2, 20)],
          },
        ],
      },
    ],
    loose: [],
    units: [unitA, unitB, unitC],
  };
  const optionDetail = {
    task: "linked-opt",
    round: 1,
    before: "aaa",
    after: "ccc",
    warnings: [],
    files: "/opt/",
    sections: [
      {
        node: "intro",
        title: "Intro",
        number: "1",
        blocks: [
          {
            kind: "change",
            units: ["uB"],
            identical: false,
            before: [makeStrip("before-B.svg", 1, 20)],
            after: [makeStrip("B.svg", 1, 20)],
          },
          {
            kind: "change",
            units: ["uC"],
            identical: false,
            before: [makeStrip("before-C.svg", 2, 20)],
            after: [makeStrip("C.svg", 2, 20)],
          },
        ],
      },
    ],
    loose: [],
    units: [unitB, unitC],
  };

  const optionDetailAC = {
    task: "linked-opt",
    round: 1,
    before: "aaa",
    after: "ddd",
    warnings: [],
    files: "/opt-ac/",
    sections: [
      {
        node: "intro",
        title: "Intro",
        number: "1",
        blocks: [
          {
            kind: "change",
            units: ["uC"],
            identical: false,
            before: [makeStrip("before-C.svg", 2, 20)],
            after: [makeStrip("C-alt.svg", 2, 20)],
          },
        ],
      },
    ],
    loose: [],
    units: [unitC],
  };

  let cAccepted = true;
  let stateRevision = "rev-1";
  let previewRequestsForA = 0;

  const statePayload = () => ({
    csrf: "tok",
    task: "linked-opt",
    title: "Linked option preview",
    closed: false,
    state: "reviewing",
    latest: 1,
    round: 1,
    revision: stateRevision,
    decisions: { uA: "accepted", uB: "pending", uC: cAccepted ? "accepted" : "pending" },
    variants: cAccepted ? { uA: "original-A", uC: "alt-C" } : { uA: "original-A" },
    variantSpans: {},
    comments: {},
    undo: cAccepted ? { id: "d-1", kind: "accept", changes: ["uC"] } : null,
    history: [{ number: 1, created: 1700000000 }],
  });

  const pageErrors: Error[] = [];
  page.on("pageerror", (err) => pageErrors.push(err));
  await page.route("**/orig/*", (route) => route.fulfill({ contentType: "image/svg+xml", body: svgBody }));
  await page.route("**/opt/*", (route) => route.fulfill({ contentType: "image/svg+xml", body: svgBody }));
  await page.route("**/opt-ac/*", (route) => route.fulfill({ contentType: "image/svg+xml", body: svgBody }));
  await page.route("**/api/tasks/linked-opt/state*", (route) => route.fulfill({ json: statePayload() }));
  await page.route("**/api/tasks/linked-opt/undo", (route) => {
    cAccepted = false;
    stateRevision = "rev-2";
    return route.fulfill({ json: { ...statePayload(), restored: ["uC"] } });
  });
  await page.route("**/api/tasks/linked-opt/rounds/1", (route) => route.fulfill({ json: roundDetail }));
  await page.route("**/api/tasks/linked-opt/rounds/1/references*", (route) => route.fulfill({ json: { pending: 0, checks: {} } }));
  await page.route("**/api/tasks/linked-opt/source/options/preview", (route) => {
    const body = route.request().postDataJSON() as { edits: { unit: string }[] };
    const units = body.edits.map((e) => e.unit).sort().join(",");
    if (units === "uA") {
      previewRequestsForA++;
      return route.fulfill({ json: optionDetail });
    }
    return route.fulfill({ json: optionDetailAC });
  });

  await page.goto("/?task=linked-opt");
  // Initially uA and uC are both accepted: stop 0 uses key [uA], stop 1 uses key [uA, uC].
  await expect(page.locator('.change[data-stop="0"] .side.after .pdf-strip')).toHaveAttribute("data-strip-src", "/opt/B.svg");
  await expect(page.locator('.change[data-stop="1"] .side.after .pdf-strip')).toHaveAttribute("data-strip-src", "/opt-ac/C-alt.svg");
  expect(previewRequestsForA).toBe(1);

  // Undoing uC moves stop 1 onto key [uA]; stop 1 must immediately show /opt/C.svg
  // from the already-cached [uA] preview rather than reverting to /orig/AC.svg.
  await page.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
  await expect(page.locator('.change[data-stop="0"] .side.after .pdf-strip')).toHaveAttribute("data-strip-src", "/opt/B.svg");
  await expect(page.locator('.change[data-stop="1"] .side.after .pdf-strip')).toHaveAttribute("data-strip-src", "/opt/C.svg");
  expect(previewRequestsForA).toBe(1);
  expect(pageErrors).toEqual([]);
});
