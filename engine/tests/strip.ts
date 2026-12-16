import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Strip } from "../src/types.ts";
import { StripMarks } from "../src/web/PdfStrip.tsx";

export const stripHtml = (image: Strip) =>
  renderToStaticMarkup(createElement(StripMarks, { image }));
