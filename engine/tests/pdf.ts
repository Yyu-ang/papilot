import {
  PDFContext,
  PDFCrossRefSection,
  PDFTrailer,
  PDFTrailerDict,
} from "pdf-lib";

type Dictionary = NonNullable<Parameters<PDFContext["stream"]>[1]>;
export type Resources = (context: PDFContext) => Dictionary;

// Keep the property tests synchronous and preserve the exact content operators
// (text rise, clipping modes, shared resources) that the fixtures exercise.
export function pdfBytes(
  streams: string[],
  [width, height] = [600, 600],
  fontName = "Helvetica",
  resources?: Resources,
) {
  const ctx = PDFContext.create(),
    pages = ctx.nextRef(),
    font = ctx.register(
      ctx.obj({ Type: "Font", Subtype: "Type1", BaseFont: fontName }),
    ),
    shared = ctx.register(
      ctx.obj({ Font: { F: font, F1: font }, ...resources?.(ctx) }),
    ),
    kids = streams.map((content) =>
      ctx.register(
        ctx.obj({
          Type: "Page",
          Parent: pages,
          MediaBox: [0, 0, width, height],
          Resources: shared,
          Contents: ctx.register(ctx.stream(content)),
        }),
      ),
    );
  ctx.assign(pages, ctx.obj({ Type: "Pages", Kids: kids, Count: kids.length }));
  const Root = ctx.register(ctx.obj({ Type: "Catalog", Pages: pages })),
    xref = PDFCrossRefSection.create();
  let data = ctx.header + "\n";
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    xref.addEntry(ref, data.length);
    data += `${ref.objectNumber} 0 obj\n${obj}\nendobj\n`;
  }
  const dict = PDFTrailerDict.of(
      ctx.obj({ Root, Size: ctx.largestObjectNumber + 1 }),
    ),
    trailer = PDFTrailer.forLastCrossRefSectionOffset(data.length);
  return Buffer.from(`${data}${xref}\n${dict}\n${trailer}`, "latin1");
}
