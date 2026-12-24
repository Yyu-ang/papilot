import fs from "node:fs";
import type { Rect } from "../types.ts";

interface HayroExports {
  memory: WebAssembly.Memory;
  wasm_alloc(len: number): number;
  wasm_dealloc(ptr: number, len: number): void;
  doc_open(ptr: number, len: number): number;
  doc_close(handle: number): void;
  page_svg(handle: number, pageIndex: number): number;
  page_svg_crop(
    handle: number,
    pageIndex: number,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
  ): number;
  crop_svg_str(
    ptr: number,
    len: number,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
  ): number;
  page_glyphs(handle: number, pageIndex: number): number;
  output_ptr(): number;
  clear_output(): void;
}

let exports: HayroExports | undefined;

function hayro(): HayroExports {
  if (!exports) {
    const bytes = fs.readFileSync(new URL("./hayro-svg.wasm", import.meta.url));
    const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes));
    exports = instance.exports as unknown as HayroExports;
  }
  return exports;
}

export function openSvgDocument(bytes: Uint8Array): number {
  const api = hayro();
  const ptr = api.wasm_alloc(bytes.length);
  if (!ptr) throw new Error("hayro-svg could not allocate document bytes");
  try {
    new Uint8Array(api.memory.buffer, ptr, bytes.length).set(bytes);
    const handle = api.doc_open(ptr, bytes.length);
    if (handle < 0) throw new Error("hayro-svg could not open PDF document");
    return handle;
  } finally {
    api.wasm_dealloc(ptr, bytes.length);
  }
}

export function closeSvgDocument(handle: number) {
  if (handle >= 0) hayro().doc_close(handle);
}

export function renderPageSvg(handle: number, pageIndex: number): string {
  const api = hayro();
  const length = api.page_svg(handle, pageIndex);
  if (length < 0)
    throw new Error(`hayro-svg could not render page ${pageIndex + 1}`);
  try {
    return Buffer.from(api.memory.buffer, api.output_ptr(), length).toString(
      "utf8",
    );
  } finally {
    api.clear_output();
  }
}

export interface GlyphOutline {
  digest: string;
  empty: boolean;
  bbox?: Rect;
}

export interface GlyphOutlines {
  run(): { take(origin: [number, number]): GlyphOutline | undefined };
}

export function pageGlyphOutlines(
  handle: number,
  pageIndex: number,
): GlyphOutlines | undefined {
  if (handle < 0) return undefined;
  const api = hayro();
  const length = api.page_glyphs(handle, pageIndex);
  if (length < 0) return undefined;
  const cell = 0.2,
    tol = 0.1;
  type Entry = {
    x: number;
    y: number;
    outline: GlyphOutline;
    used: boolean;
  };
  const grid = new Map<string, Entry[]>();
  const key = (cx: number, cy: number) => `${cx}:${cy}`;
  try {
    const view = new DataView(api.memory.buffer, api.output_ptr(), length);
    for (let off = 0; off + 44 <= length; off += 44) {
      const x = view.getFloat32(off, true),
        y = view.getFloat32(off + 4, true),
        lo = view.getBigUint64(off + 8, true).toString(16).padStart(16, "0"),
        hi = view.getBigUint64(off + 16, true).toString(16).padStart(16, "0"),
        flags = view.getUint32(off + 24, true),
        bbox: Rect | undefined =
          flags === 1
            ? [
                view.getFloat32(off + 28, true),
                view.getFloat32(off + 32, true),
                view.getFloat32(off + 36, true),
                view.getFloat32(off + 40, true),
              ]
            : undefined,
        k = key(Math.floor(x / cell), Math.floor(y / cell));
      let bucket = grid.get(k);
      if (!bucket) {
        bucket = [];
        grid.set(k, bucket);
      }
      bucket.push({
        x,
        y,
        outline: { digest: hi + lo, empty: flags === 0, bbox },
        used: false,
      });
    }
  } finally {
    api.clear_output();
  }
  return {
    run() {
      let driftX = 0,
        driftY = 0;
      return {
        take([ox, oy]: [number, number]) {
          const tx = ox + driftX,
            ty = oy + driftY,
            cx = Math.floor(tx / cell),
            cy = Math.floor(ty / cell);
          let best: Entry | undefined,
            bestDist = tol;
          for (let dx = -1; dx <= 1; dx++)
            for (let dy = -1; dy <= 1; dy++) {
              const bucket = grid.get(key(cx + dx, cy + dy));
              if (!bucket) continue;
              for (const entry of bucket) {
                if (entry.used) continue;
                const d = Math.max(
                  Math.abs(entry.x - tx),
                  Math.abs(entry.y - ty),
                );
                if (d <= tol && (best === undefined || d < bestDist)) {
                  bestDist = d;
                  best = entry;
                }
              }
            }
          if (!best) return undefined;
          best.used = true;
          driftX = best.x - ox;
          driftY = best.y - oy;
          return best.outline;
        },
      };
    },
  };
}

export function renderPageSvgCrop(
  handle: number,
  pageIndex: number,
  [left, top, right, bottom]: Rect,
): string {
  const api = hayro();
  const length = api.page_svg_crop(handle, pageIndex, left, top, right, bottom);
  if (length < 0)
    throw new Error(`hayro-svg could not crop page ${pageIndex + 1}`);
  try {
    return Buffer.from(api.memory.buffer, api.output_ptr(), length).toString(
      "utf8",
    );
  } finally {
    api.clear_output();
  }
}

function cropSvgHeaderOnly(
  svg: string,
  [left, top, right, bottom]: Rect,
): string {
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

export function cropSvg(svg: string, [left, top, right, bottom]: Rect): string {
  const api = hayro();
  const input = Buffer.from(svg, "utf8");
  if (!input.length) return svg;
  const ptr = api.wasm_alloc(input.length);
  if (!ptr) return cropSvgHeaderOnly(svg, [left, top, right, bottom]);
  try {
    new Uint8Array(api.memory.buffer, ptr, input.length).set(input);
    const length = api.crop_svg_str(ptr, input.length, left, top, right, bottom);
    if (length < 0) return cropSvgHeaderOnly(svg, [left, top, right, bottom]);
    try {
      return Buffer.from(
        api.memory.buffer,
        api.output_ptr(),
        length,
      ).toString("utf8");
    } finally {
      api.clear_output();
    }
  } finally {
    api.wasm_dealloc(ptr, input.length);
  }
}
