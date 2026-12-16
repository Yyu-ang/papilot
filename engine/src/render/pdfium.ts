import fs from "node:fs";
import { crc32, deflateSync } from "node:zlib";
import { init } from "@embedpdf/pdfium";

export const pdf = await init({
  wasmBinary: fs.readFileSync(
    new URL(import.meta.resolve("@embedpdf/pdfium/pdfium.wasm")),
  ),
});
pdf.PDFiumExt_Init();
export const heap = pdf.pdfium as typeof pdf.pdfium & { HEAPU8: Uint8Array };
export const { malloc, free } = heap.wasmExports;
export const view = (ptr: number) => new DataView(heap.HEAPU8.buffer, ptr);

export function buffer<T>(size: number, read: (ptr: number) => T) {
  const ptr = malloc(size);
  if (!ptr) throw new Error(`PDFium could not allocate ${size} bytes`);
  try {
    return read(ptr);
  } finally {
    free(ptr);
  }
}

export function wideString(get: (ptr: number, size: number) => number) {
  const size = get(0, 0);
  if (!size) return "";
  return buffer(size, (ptr) => {
    get(ptr, size);
    return heap.UTF16ToString(ptr);
  });
}

// RGB, eight bits per channel. Each scanline starts with filter type 0.
export function encodePng(width: number, height: number, pixels: Uint8Array) {
  const chunk = (name: string, data: Buffer) => {
    const result = Buffer.allocUnsafe(12 + data.length);
    result.writeUInt32BE(data.length);
    result.write(name, 4, "ascii");
    data.copy(result, 8);
    result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
    return result;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const stride = width * 3,
    rows = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++)
    rows.set(
      pixels.subarray(y * stride, (y + 1) * stride),
      y * (stride + 1) + 1,
    );
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

export function bitmapBytes(bitmap: number) {
  const ptr = pdf.FPDFBitmap_GetBuffer(bitmap),
    size = pdf.FPDFBitmap_GetStride(bitmap) * pdf.FPDFBitmap_GetHeight(bitmap);
  return heap.HEAPU8.subarray(ptr, ptr + size);
}
