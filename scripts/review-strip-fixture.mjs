import { PdfDocument } from '../engine/src/render/pdf.ts';
import { pdfBytes } from '../engine/tests/pdf.ts';

// Exercise the same PNG rendering and intrinsic scale as a compiled review.
export function reviewStrip(text = 'A paragraph in the review PDF.', width = 600, height = 130, size = 20, x = 60, y = 60) {
  const document = new PdfDocument(pdfBytes([`BT /F ${size} Tf ${x} ${height - y} Td (${text}) Tj ET`], [width, height]));
  try { return { contentType: 'image/png', body: document.page(0).png() }; }
  finally { document.close(); }
}
