import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { Builder, BuildError, auxiliaryBuildError, auxiliaryDiagnostics } from "./build.ts";
import { cleanPath, within } from "./git.ts";
import { SynctexIndex } from "../render/synctex.ts";
import { PdfDocument } from "../render/pdf.ts";
import type { App } from "../server.ts";
import type { Project } from "./config.ts";
import type { BuildInfo } from "../types.ts";
// A task's agent looks at its typeset pages: the task worktree as it is now,
// or the accepted text, compiled like a review round (only the chapters the
// edits and the asked-for places need, when the paper allows partial builds,
// so a later publication of the same text reuses the build) and drawn as PNG
// files the agent opens with its own image viewer. Places are source lines
// or printed page numbers.
export interface ViewRequest {
  locations?: string[];
  pages?: string[];
  accepted?: boolean;
  /** Only compile and report problems, drawing no pages (Papilot Writer's check_build). */
  check?: boolean;
  /** Compile every chapter, so the paper map includes the whole current outline. */
  full?: boolean;
}
export interface ViewedPage {
  /** The page's position in the PDF that was built, from 1. */
  index: number;
  /** The PDF's page label, or null when no numbering metadata is available. */
  label: string | null;
  /** What asked for this page. */
  shows: string[];
  /** The drawn page. */
  file: string;
}
export interface ViewResult {
  pages: ViewedPage[];
  /** Requests no page answered, with the reason. */
  missing: string[];
  targets: string[];
  error?: string;
  details?: string[];
  /** With check: the built PDF's page count, the build time and its problems. */
  pageCount?: number;
  seconds?: number;
  errors?: string[];
  warnings?: string[];
  /** With check: where the build is, for Papilot Writer's paper map. */
  compiled?: { pdf: string; root: string; cwd: string; sourceDir: string };
}
// How far from an asked-for line SyncTeX may look for one that printed
// something (blank lines and comments print nothing).
const NEARBY = 10,
  SCALE = 1.5,
  // Drawn pages are kept this long, for an agent that opens them later in its turn.
  KEEP = 6 * 3600 * 1000;
// A new folder for one view's pages, after removing the task's old ones.
function folder(app: App, name: string) {
  const views = path.join(app.state, "views", name);
  for (const entry of fs.existsSync(views) ? fs.readdirSync(views) : []) {
    const old = path.join(views, entry);
    if (Date.now() - fs.statSync(old).mtimeMs > KEEP)
      fs.rmSync(old, { recursive: true, force: true });
  }
  const created = path.join(views, `${Date.now()}-${randomBytes(3).toString("hex")}`);
  fs.mkdirSync(created, { recursive: true });
  return created;
}
interface Location {
  asked: string;
  file: string;
  line: number;
}
function location(project: Project, worktree: string, value: string): Location {
  const match = /^(.*?):(\d+)$/.exec(value.trim());
  if (!match) throw new Error(`Give a location as file:line, such as main.tex:12: ${value}`);
  let file = match[1];
  if (path.isAbsolute(file)) file = path.relative(worktree, file);
  file = cleanPath(file);
  if (!within(file, [project.source_dir]))
    throw new Error(`${file} is outside the paper's source folder ${project.source_dir}.`);
  return { asked: value.trim(), file, line: Number(match[2]) };
}
// The pages SyncTeX gives for a source line, or for the nearest line that
// printed something.
function pagesOf(index: SynctexIndex, file: string, line: number) {
  for (let distance = 0; distance <= NEARBY; distance++)
    for (const candidate of distance ? [line - distance, line + distance] : [line]) {
      if (candidate < 1) continue;
      const pages = [
        ...new Set(
          index
            .view(file, candidate)
            .map(([page]) => page)
            .filter((page) => Number.isInteger(page) && page > 0),
        ),
      ];
      if (pages.length) return pages;
    }
  return [];
}
export async function view(
  app: App,
  name: string,
  request: ViewRequest,
): Promise<ViewResult> {
  const task = app.tasks.get(name),
    project = app.projectOf(task);
  if (!fs.existsSync(task.worktree))
    throw new Error(`The task worktree ${task.worktree} no longer exists.`);
  const locations = (request.locations ?? []).map((l) =>
      location(project, task.worktree, l),
    ),
    labels = (request.pages ?? []).map((p) => p.trim()).filter(Boolean);
  if (!locations.length && !labels.length && !request.check)
    throw new Error("Ask for at least one source location or page number.");
  const after = await app.tasks.snapshotAsync(task),
    before = task.accepted,
    builder = new Builder(project, app.repo);
  let targets = request.full ? ["full"] : await builder.planAsync(before, after, [
      ...new Set([
        ...(await app.repo.changedFilesAsync(before, after)),
        ...locations.map((l) => l.file),
      ]),
    ], task.base);
  let build: BuildInfo;
  try {
    let seed = targets[0] !== "full" ? await builder.buildSeed(task.base) : null;
    const compile = () => {
      if (seed?.errors?.length) { targets = ["full"]; seed = null; }
      return builder.build(request.accepted ? before : after, targets, seed);
    };
    try {
      build = await compile();
      // A clean chapter retry still needs the omitted chapters' seed files.
      // Refresh those once before accepting persistent recovered diagnostics.
      if (seed && !build.seedRetried && auxiliaryDiagnostics(build.errors)) throw new BuildError("LaTeX auxiliary errors.", build.errors!);
    } catch (error) {
      if (!seed || !auxiliaryBuildError(error)) throw error;
      seed = await builder.buildSeed(task.base, { force: true });
      build = await builder.markSeedRetried(await compile());
    }
  } catch (error) {
    if (!(error instanceof BuildError)) throw error;
    return {
      pages: [],
      missing: [],
      targets,
      error: request.accepted
        ? "The accepted text could not be compiled."
        : "The paper in the task worktree could not be compiled.",
      details: error.details,
    };
  }
  const pdf = build.pdf,
    document = new PdfDocument(pdf);
  try {
    if (request.check) {
      const pageCount = document.length;
      return { pages: [], missing: [], targets, pageCount, seconds: build.seconds, errors: build.errors ?? [], warnings: build.warnings, compiled: { pdf, root: build.root, cwd: build.cwd, sourceDir: project.source_dir || "" } };
    }
    const printed = Array.from({ length: document.length }, (_, i) => document.pageLabel(i)),
      hasLabels = printed.some(Boolean);
    const wanted = new Map<number, string[]>(),
      missing: string[] = [],
      ask = (index: number, asked: string) =>
        wanted.set(index, [...(wanted.get(index) ?? []), asked]);
    const synctex = locations.length
      ? new SynctexIndex(pdf, { root: build.root, cwd: build.cwd })
      : null;
    try {
      for (const l of locations) {
        // The build compiles an export of the source folder.
        const file = path.join(
            build.root,
            path.posix.relative(project.source_dir || ".", l.file),
          ),
          found = fs.existsSync(file) ? pagesOf(synctex!, file, l.line) : [];
        if (found.length) found.forEach((page) => ask(page, l.asked));
        else missing.push(`${l.asked}: SyncTeX places no typeset text at or near this line.`);
      }
    } finally {
      synctex?.close();
    }
    if (labels.length && !hasLabels) {
      missing.push("This PDF has no page-label metadata, so printed page numbers cannot be located reliably. Ask for source locations (file:line) instead.");
    } else if (labels.length) {
      for (const label of labels) {
        const index = printed.findIndex(
          (p) => p.toLowerCase() === label.toLowerCase(),
        );
        if (index >= 0) ask(index + 1, label);
        else
          missing.push(
            targets[0] === "full"
              ? `Page ${label}: no page has this printed number.`
              : `Page ${label}: not in the chapters compiled for this view (${targets.join(", ")}). Ask for a source line on that page instead.`,
          );
      }
    }
    const indices = [...wanted.keys()].sort((a, b) => a - b);
    const out = indices.length ? folder(app, name) : "";
    const pages = indices.map((index) => {
      const page = document.page(index - 1),
        label = document.pageLabel(index - 1) || null,
        file = path.join(out, `page-${label && /^[\w-]{1,16}$/u.test(label) ? label : index}-${index}.png`);
      fs.writeFileSync(file, page.png(page.bounds, SCALE));
      return { index, label, shows: wanted.get(index)!, file };
    });
    return { pages, missing, targets, ...(build.errors?.length ? { errors: build.errors } : {}) };
  } finally {
    document.close();
  }
}
