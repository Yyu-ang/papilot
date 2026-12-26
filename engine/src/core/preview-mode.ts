// The optional Standard / Fast Preview / Adaptive preview modes (issue #34,
// "快速预览 + 正式编译"). A fast or adaptive build compiles a copy of the
// sources with graphicx's draft option, so included graphics become
// placeholders and the run is short. The copy is the build folder's own
// snapshot, so the user's sources and images are never modified, and the
// standard build keeps its own cache key: preview and final caches and
// outputs are isolated.

import { uncomment } from "./bib.ts";
import fs from "node:fs";
import path from "node:path";
import { readJson, writeJson } from "./files.ts";
export type PreviewMode = "standard" | "fast" | "adaptive";
export const PREVIEW_MODES = ["standard", "fast", "adaptive"] as const;
export function isPreviewMode(value: unknown): value is PreviewMode {
  return typeof value === "string" && (PREVIEW_MODES as readonly string[]).includes(value);
}
// The preview mode belongs to this installation and host, like the compiler:
// it is a preference of the machine that compiles, stored in the data directory.
export function previewModeFile() {
  const data = process.env.PAPILOT_DATA;
  return data ? path.join(data, "preview-mode.json") : null;
}
export function readPreviewMode(): PreviewMode {
  const file = previewModeFile();
  const value = file && readJson<{ mode?: unknown } | null>(file, null)?.mode;
  return isPreviewMode(value) ? value : "standard";
}
export function writePreviewMode(mode: PreviewMode) {
  if (!isPreviewMode(mode)) throw new Error(`The preview mode must be one of ${PREVIEW_MODES.join(", ")}.`);
  const file = previewModeFile();
  if (!file) throw new Error("The Papilot data directory is unavailable.");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJson(file, { mode });
}
// graphicx's draft option, passed through \PassOptionsToPackage so a
// \usepackage{graphicx} in the preamble also runs in draft mode.
const DRAFT_HOOK = String.raw`\PassOptionsToPackage{draft}{graphicx}`;
const ALREADY_DRAFT =
  /\\(?:usepackage|RequirePackage)\[[^\]]*draft[^\]]*\]\{[^}]*graphicx[^}]*\}|\\PassOptionsToPackage(\[[^\]]*\])?\{draft\}\{graphicx\}/;
const DOCUMENTCLASS = /^\uFEFF?[ \t]*(?=\\documentclass(?![a-zA-Z@]))/m;
// The class arguments can span lines and the class itself can load graphicx.
export function draftSource(text: string): string {
  if (!DOCUMENTCLASS.test(text) || ALREADY_DRAFT.test(uncomment(text))) return text;
  // Keep SyncTeX line numbers unchanged in the preview copy.
  return text.replace(DOCUMENTCLASS, indent => indent + DRAFT_HOOK);
}
// Applies draftSource to every .tex file below `folder`, in place.
export async function applyDraftToSource(folder: string): Promise<void> {
  const files: string[] = [];
  const walk = async (dir: string) => {
    for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(entryPath);
      else if (entry.isFile() && entryPath.toLowerCase().endsWith(".tex")) files.push(entryPath);
    }
  };
  await walk(folder);
  for (const file of files) {
    const text = await fs.promises.readFile(file, "utf8");
    const drafted = draftSource(text);
    if (drafted !== text) await fs.promises.writeFile(file, drafted);
  }
}
