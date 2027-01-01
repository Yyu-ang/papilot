import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ENGINE } from './paths.ts';
import { MAX_INLINE_IMAGE_BYTES } from './attachments.ts';

export const FIGURE_MAX_DIMENSION = 2048;
export const FIGURE_MAX_BYTES = MAX_INLINE_IMAGE_BYTES;
export const FIGURE_DEFAULT_DPI = 144;
export const FIGURE_MIN_DPI = 36;
export const FIGURE_MAX_DPI = 300;

export type FigureCrop = [number, number, number, number];

export interface FigurePreview {
  mimeType: string;
  base64: string;
  bytes: number;
  width?: number;
  height?: number;
  pdf: boolean;
  page?: number;
  dpi?: number;
  requestedDpi?: number;
  crop?: FigureCrop;
  downsampled?: boolean;
  note?: string;
}

export class FigurePreviewError extends Error {
  constructor(message: string, readonly next: string) {
    super(message);
  }
}

const megabytes = (FIGURE_MAX_BYTES / 1_000_000).toFixed(1);

type PdfEngine = {
  PdfDocument: typeof import('../../engine/src/render/pdf.ts').PdfDocument;
  encodePng: typeof import('../../engine/src/render/pdfium.ts').encodePng;
};

let pdfEngine: Promise<PdfEngine> | undefined;
const loadPdfEngine = () => pdfEngine ??= Promise.all([
  import(pathToFileURL(path.join(ENGINE, 'src/render/pdf.ts')).href) as Promise<typeof import('../../engine/src/render/pdf.ts')>,
  import(pathToFileURL(path.join(ENGINE, 'src/render/pdfium.ts')).href) as Promise<typeof import('../../engine/src/render/pdfium.ts')>,
]).then(([{ PdfDocument }, { encodePng }]) => ({ PdfDocument, encodePng }));

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

async function renderPdf(file: string, page: number, requestedDpi: number, crop?: FigureCrop): Promise<FigurePreview> {
  const { PdfDocument, encodePng } = await loadPdfEngine();
  let document: InstanceType<typeof PdfDocument>;
  try {
    document = new PdfDocument(file);
  } catch (error) {
    throw new FigurePreviewError(`Could not open the PDF: ${errorText(error)}`, 'Check that the file is a valid PDF, or run compile again for the compiled manuscript.');
  }
  try {
    if (page > document.length) {
      const count = document.length;
      throw new FigurePreviewError(
        `Page ${page} is not in the PDF; it has ${count} ${count === 1 ? 'page' : 'pages'}.`,
        `Pass page from 1 to ${count}.`,
      );
    }
    let rendered: FigurePreview;
    try {
      const pdfPage = document.page(page - 1);
      const [bx0, by0, bx1, by1] = pdfPage.bounds;
      const pageWidth = bx1 - bx0, pageHeight = by1 - by0;
      const clip: FigureCrop = crop
        ? [bx0 + crop[0] * pageWidth, by0 + crop[1] * pageHeight, bx0 + crop[2] * pageWidth, by0 + crop[3] * pageHeight]
        : [bx0, by0, bx1, by1];
      const clipWidth = clip[2] - clip[0], clipHeight = clip[3] - clip[1];
      let scale = requestedDpi / 72;
      let downsampled = false;
      const fitScale = FIGURE_MAX_DIMENSION / Math.max(clipWidth, clipHeight);
      if (scale > fitScale) { scale = fitScale; downsampled = true; }
      let raster: ReturnType<typeof pdfPage.raster>;
      let png: Buffer;
      for (let attempt = 0; ; attempt += 1) {
        raster = pdfPage.raster(clip, scale, false, true, false, true);
        png = encodePng(raster.width, raster.height, raster.pixels);
        if (png.length <= FIGURE_MAX_BYTES) break;
        downsampled = true;
        if (attempt >= 7 || raster.width <= 8 || raster.height <= 8) {
          throw new FigurePreviewError(
            `The rendered PDF page is still larger than ${megabytes} MB after downsampling.`,
            'Pass a smaller crop or a lower dpi and retry.',
          );
        }
        const ratio = Math.sqrt(FIGURE_MAX_BYTES / png.length) * 0.95;
        scale *= Math.min(0.9, Math.max(0.4, ratio));
      }
      rendered = {
        mimeType: 'image/png',
        base64: png.toString('base64'),
        bytes: png.length,
        width: raster.width,
        height: raster.height,
        pdf: true,
        page,
        dpi: Math.round(scale * 72 * 10) / 10,
        requestedDpi,
        ...(crop ? { crop } : {}),
        ...(downsampled ? { downsampled: true } : {}),
      } satisfies FigurePreview;
    } catch (error) {
      if (error instanceof FigurePreviewError) throw error;
      throw new FigurePreviewError(`Could not render page ${page}: ${errorText(error)}`, 'Check that the PDF is valid, then retry with a lower dpi or another page.');
    }
    return rendered;
  } finally {
    document.close();
  }
}

const oversizeDimension = (width: number, height: number) => Math.max(width, height) > FIGURE_MAX_DIMENSION;

function pngPreview(bytes: Buffer): FigurePreview {
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) || bytes.toString('ascii', 12, 16) !== 'IHDR') {
    throw new FigurePreviewError('Could not read this PNG: the header is missing or invalid.', 'Export the image again as a valid PNG, JPEG or SVG file and retry.');
  }
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  if (!width || !height) throw new FigurePreviewError('Could not read this PNG: its size is invalid.', 'Export the image again as a valid PNG and retry.');
  if (oversizeDimension(width, height)) {
    throw new FigurePreviewError(
      `The PNG is ${width}×${height} pixels, above the ${FIGURE_MAX_DIMENSION}-pixel limit on the longest side.`,
      `Resize the image to at most ${FIGURE_MAX_DIMENSION} pixels on its longest side and retry.`,
    );
  }
  return { mimeType: 'image/png', base64: bytes.toString('base64'), bytes: bytes.length, width, height, pdf: false };
}

function jpegPreview(bytes: Buffer): FigurePreview {
  if (bytes.length < 4 || bytes[0] !== 0xFF || bytes[1] !== 0xD8 || bytes[2] !== 0xFF) {
    throw new FigurePreviewError('Could not read this JPEG: the header is missing or invalid.', 'Export the image again as a valid JPEG, PNG or SVG file and retry.');
  }
  let width = 0, height = 0;
  for (let offset = 2; offset + 9 < bytes.length;) {
    if (bytes[offset] !== 0xFF) { offset += 1; continue; }
    const marker = bytes[offset + 1];
    if (marker === 0xD8 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) { offset += 2; continue; }
    if (marker === 0xD9 || marker === 0xDA) break;
    const length = bytes.readUInt16BE(offset + 2);
    if (length < 2) break;
    if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
      height = bytes.readUInt16BE(offset + 5);
      width = bytes.readUInt16BE(offset + 7);
      break;
    }
    offset += 2 + length;
  }
  if (!width || !height) {
    throw new FigurePreviewError('Could not read this JPEG: its dimensions were not found.', 'Export the image again as a valid JPEG and retry.');
  }
  if (oversizeDimension(width, height)) {
    throw new FigurePreviewError(
      `The JPEG is ${width}×${height} pixels, above the ${FIGURE_MAX_DIMENSION}-pixel limit on the longest side.`,
      `Resize the image to at most ${FIGURE_MAX_DIMENSION} pixels on its longest side and retry.`,
    );
  }
  return { mimeType: 'image/jpeg', base64: bytes.toString('base64'), bytes: bytes.length, width, height, pdf: false };
}

function svgSize(text: string): { width?: number; height?: number } {
  const tag = /<svg\b[^>]*>/i.exec(text)?.[0];
  if (!tag) return {};
  const attr = (name: string) => new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`, 'i').exec(tag)?.[1];
  const number = (value: string | undefined) => {
    const match = value ? /^\s*([\d.]+)(px)?\s*$/i.exec(value) : null;
    return match ? Math.round(Number(match[1])) : undefined;
  };
  let width = number(attr('width')), height = number(attr('height'));
  if (!width || !height) {
    const viewBox = attr('viewBox')?.trim().split(/[\s,]+/).map(Number);
    if (viewBox && viewBox.length === 4 && viewBox.every(Number.isFinite) && viewBox[2] > 0 && viewBox[3] > 0) {
      width ??= Math.round(viewBox[2]);
      height ??= Math.round(viewBox[3]);
    }
  }
  return { ...(width ? { width } : {}), ...(height ? { height } : {}) };
}

function svgPreview(bytes: Buffer): FigurePreview {
  const text = bytes.toString('utf8');
  if (!/<svg(?:\s|>)/i.test(text)) {
    throw new FigurePreviewError('Could not read this SVG: no <svg> element was found.', 'Check that the file is a valid SVG image and retry.');
  }
  const { width, height } = svgSize(text);
  return {
    mimeType: 'image/svg+xml',
    base64: bytes.toString('base64'),
    bytes: bytes.length,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    pdf: false,
    note: 'SVG returned as image/svg+xml without rasterization.',
  };
}

export interface FigureOptions {
  page: number;
  dpi: number;
  crop?: FigureCrop;
  /** True when the caller explicitly passed page, dpi or crop. */
  pdfOptionsGiven: boolean;
}

/** Reads a PDF, PNG, JPEG or SVG figure as an inline image preview. */
export async function previewFigure(file: string, options: FigureOptions): Promise<FigurePreview> {
  const extension = path.extname(file).toLowerCase();
  const isPdf = extension === '.pdf';
  if (!isPdf && options.pdfOptionsGiven) {
    throw new FigurePreviewError(
      'page, dpi and crop apply only to PDF files.',
      `Remove those options or preview a PDF instead; this file is ${extension || 'without an extension'}.`,
    );
  }
  if (isPdf) return renderPdf(file, options.page, options.dpi, options.crop);
  if (!['.png', '.jpg', '.jpeg', '.svg'].includes(extension)) {
    throw new FigurePreviewError(
      `Unsupported figure format "${extension || '(none)'}".`,
      'Use a PDF, PNG, JPEG or SVG file inside the project.',
    );
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch (error) {
    throw new FigurePreviewError(`Could not read the figure file: ${errorText(error)}`, 'Check the path with fs_list, then retry.');
  }
  if (stat.size > FIGURE_MAX_BYTES) {
    throw new FigurePreviewError(
      `The ${extension.slice(1).toUpperCase()} file is ${(stat.size / 1_000_000).toFixed(1)} MB, above the ${megabytes} MB limit.`,
      `Export a smaller file at most ${megabytes} MB and retry.`,
    );
  }
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(file);
  } catch (error) {
    throw new FigurePreviewError(`Could not read the figure file: ${errorText(error)}`, 'Check the file permissions and retry.');
  }
  if (extension === '.png') return pngPreview(bytes);
  if (extension === '.jpg' || extension === '.jpeg') return jpegPreview(bytes);
  return svgPreview(bytes);
}
