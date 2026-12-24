import { createHash } from "node:crypto";
import { revertUnits, splitLines, textOf } from "./changes.ts";
import { opcodesWithin } from "./diff.ts";
import { comparableLines } from "./eol.ts";
import { readBytes, same, writeOrDelete } from "./files.ts";
import { safePath } from "./review.ts";
import { optionCandidate } from "./option-preview.ts";
import type { App } from "../server.ts";
import type { PageState, SourceExcerpt, SourceEditRequest, SourceFileRead, SourceFileSave } from "../types.ts";

const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const revision = (value: Buffer | null) => hash(value === null ? Buffer.from([0]) : Buffer.concat([Buffer.from([1]), value]));
type SavedEdit = { request: string; file: string; expected: string | null; target: string; applied: boolean };
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const hasBom = (data: Buffer | null) => Boolean(data && data.subarray(0, 3).equals(BOM));
const stripBom = (text: string) => (text.startsWith("\uFEFF") ? text.slice(1) : text);

/** A whole file edited as text, with \n line breaks, as bytes in the file's
 *  own line endings and with its byte order mark. */
export function fileBytes(current: Buffer, text: string) {
  const bom = hasBom(current);
  const plain = (bom ? stripBom(text) : text).replace(/\r\n/g, "\n"), crlf = current.includes(Buffer.from("\r\n"));
  return Buffer.concat([bom ? BOM : Buffer.alloc(0), Buffer.from(crlf ? plain.replace(/\n/g, "\r\n") : plain, "utf8")]);
}

// Follow this hunk through other decisions and earlier manual edits. Refuse
// changes crossing its boundaries rather than opening an unrelated passage.
// The round's text comes from Git and the worktree's from disk, so their lines
// may differ in line endings alone (see eol.ts).
export function sourceRange(before: string[], current: string[], start: number, end: number): [number, number] {
  const ops = opcodesWithin(comparableLines(before), comparableLines(current), 1000);
  if (!ops) throw new Error("The source could not be located. Rebuild the review and try again.");
  const boundary = (at: number, right: boolean) => {
    const positions: number[] = [];
    for (const [kind, a, b, x, y] of ops) {
      if (kind !== "equal" && a < at && at < b)
        throw new Error("This passage changed outside its displayed range. Rebuild the review and try again.");
      if (a === at && a === b) positions.push(x, y);
      else if (at >= a && at <= b) positions.push(kind === "equal" ? x + at - a : at === a ? x : y);
    }
    return positions.length ? (right ? Math.max(...positions) : Math.min(...positions)) : current.length;
  };
  return [boundary(start, false), boundary(end, true)];
}

export class SourceEdits {
  constructor(private app: App) {}

  // Source is edited in the latest round, with no delivery or merge
  // suggestion waiting.
  private writable(name: string, number: number) {
    const task = this.app.tasks.get(name), round = this.app.review.latestRound(name);
    this.app.delivery.assertReady(name);
    if (!round || round.number !== number) throw new Error("A newer round is available. Reload the page.");
    const reconciliation = this.app.reconciliation.get(name);
    if (reconciliation && (!reconciliation.ready || number <= reconciliation.round))
      throw new Error("Review the new merge suggestion before editing source.");
    return { task, round };
  }

  private context(name: string, number: number, change: string) {
    const { task, round } = this.writable(name, number);
    const unit = round.units.find(unit => unit.id === change);
    if (!unit || unit.kind === "binary") throw new Error("This change has no editable text source.");
    if (this.app.review.decisions(name, round)[change] === "rejected")
      throw new Error("This change was rejected. Undo that decision before editing it.");
    return { task, round, unit };
  }

  read(name: string, number: number, change: string): SourceExcerpt {
    const { task, round, unit } = this.context(name, number, change);
    const current = readBytes(safePath(task.worktree, unit.file));
    const original = textOf(this.app.repo.blob(round.after, unit.file)), text = textOf(current);
    if (original === null || text === null) throw new Error("This change has no editable text source.");
    const lines = splitLines(stripBom(text)), prior = splitLines(stripBom(original));
    const [start, end] = unit.whole_file ? [0, lines.length] : sourceRange(prior, lines, unit.ops[0][3], unit.ops.at(-1)![4]);
    return { round: number, change, file: unit.file, revision: revision(current), start, end, text: lines.slice(start, end).join("") };
  }

  save(name: string, input: SourceEditRequest) {
    return this.app.exclusive(async () => {
      const identity = input.id;
      if (!/^[A-Za-z0-9-]{1,80}$/.test(identity) || typeof input.text !== "string" || input.text.includes("\0"))
        throw new Error("Invalid source edit.");
      const request = hash(JSON.stringify(input));
      let saved = this.app.store.one<{ task: string; data: SavedEdit }>("SELECT task,data FROM source_edits WHERE id=?", identity);
      if (saved && (saved.task !== name || saved.data.request !== request)) throw new Error("This edit ID was already used for another edit.");
      if (!saved) {
        const source = this.read(name, input.round, input.change);
        if (source.revision !== input.revision) throw new Error("The source changed while you were editing. Copy your draft before resetting to the saved source.");
        const task = this.app.tasks.get(name), file = safePath(task.worktree, source.file), current = readBytes(file);
        if (revision(current) !== source.revision) throw new Error("The source changed before this edit could be saved. Your draft is kept.");
        const bom = hasBom(current);
        const lines = splitLines(stripBom(current?.toString("utf8") ?? ""));
        // Keep the following line separate when a user replaces the selection
        // without typing its final newline. Preserve CRLF files as well.
        const eol = current?.includes(Buffer.from("\r\n")) ? "\r\n" : "\n";
        let replacement = (bom && source.start === 0 ? stripBom(input.text) : input.text).replace(/\r\n/g, "\n").replace(/\n/g, eol);
        if (replacement && !replacement.endsWith("\n") && (source.text.endsWith("\n") || source.end < lines.length)) replacement += eol;
        lines.splice(source.start, source.end - source.start, replacement);
        const target = Buffer.concat([bom ? BOM : Buffer.alloc(0), Buffer.from(lines.join(""), "utf8")]);
        const data: SavedEdit = { request, file: source.file, expected: current?.toString("base64") ?? null, target: target.toString("base64"), applied: false };
        this.app.store.execute("INSERT INTO source_edits(id,task,data) VALUES(?,?,?)", identity, name, JSON.stringify(data));
        saved = { task: name, data };
      }
      return this.publish(name, identity, saved.data);
    });
  }

  /** A whole file of the task, for an editor beside the review. Passing an
   *  earlier `roundNumber` returns that round's immutable snapshot read-only. */
  readFile(name: string, file: string, roundNumber?: number): SourceFileRead {
    const task = this.app.tasks.get(name), latest = this.app.review.latestRound(name);
    if (!latest) throw new Error("This task has no review yet.");
    // Validate `file` against path traversal even for historical Git blobs.
    const worktreePath = safePath(task.worktree, file);
    if (roundNumber !== undefined && roundNumber !== latest.number) {
      const round = this.app.review.round(name, roundNumber);
      const after = this.app.repo.blob(round.after, file), before = this.app.repo.blob(round.before, file);
      if (after === null) throw Object.assign(new Error("This source file no longer exists in that round."), { statusCode: 404, code: "SOURCE_NOT_FOUND" });
      const rawText = textOf(after);
      if (rawText === null) throw new Error("This file is not text that can be viewed here.");
      const rawBefore = before ? textOf(before) : null;
      const editorBefore = rawBefore === null ? null : stripBom(rawBefore);
      return { round: round.number, file, revision: revision(after), text: stripBom(rawText), base: editorBefore, before: editorBefore, reviewed: false, reverted: [], readOnly: true };
    }
    const round = latest;
    const current = readBytes(worktreePath);
    if (current === null) throw Object.assign(new Error("This source file no longer exists."), { statusCode: 404, code: "SOURCE_NOT_FOUND" });
    const rawText = textOf(current);
    if (rawText === null) throw new Error("This file is not text that can be edited here.");
    const text = stripBom(rawText);
    const base = this.app.repo.blob(task.base, file), before = this.app.repo.blob(round.before, file), after = this.app.repo.blob(round.after, file);
    const rawBase = base ? textOf(base) : null, rawBefore = before ? textOf(before) : null;
    const editorBase = rawBase === null ? null : stripBom(rawBase), editorBefore = rawBefore === null ? null : stripBom(rawBefore);
    // The editor omits a leading UTF-8 BOM and normalizes CRLF to LF (both
    // restored on save by fileBytes), which shifts character offsets relative
    // to unit.text_ops. Omit inline review overlays on BOM or CRLF files.
    const hasCrlf = (data: Buffer | null) => Boolean(data && data.includes(Buffer.from("\r\n")));
    if (hasBom(current) || hasBom(before) || hasBom(after) || hasCrlf(current) || hasCrlf(before) || hasCrlf(after)) {
      return { round: round.number, file, revision: revision(current), text, base: editorBase, before: editorBefore, reviewed: false, reverted: [] };
    }
    // A reject puts its text back in the worktree without a new round.
    const decisions = this.app.review.decisions(name, round), rejected = round.units.filter(unit => unit.file === file && unit.kind !== "binary" && decisions[unit.id] === "rejected");
    let reviewed = Boolean(after) && same(current, after), reverted: string[] = [];
    if (!reviewed && after && before && rejected.length && !rejected.some(unit => unit.whole_file) && same(current, revertUnits(before, after, rejected))) {
      reviewed = true; reverted = rejected.map(unit => unit.id);
    }
    // An accepted note option puts its wording in the worktree as well.
    const variantEdits = this.app.review.variantEdits(name, round.number), worded = round.units.filter(unit => unit.file === file && Object.hasOwn(variantEdits, unit.id));
    if (!reviewed && after && worded.length) {
      let expected: Buffer | null | undefined;
      try {
        expected = optionCandidate(round.units, worded.map(unit => variantEdits[unit.id]), () => after.toString("utf8"),
          { ids: new Set(rejected.map(unit => unit.id)), source: () => before }).files[file];
      } catch { expected = undefined; }
      if (expected && same(current, expected))
        return { round: round.number, file, revision: revision(current), text, base: editorBase, before: editorBefore, reviewed: true,
          reverted: rejected.map(unit => unit.id), worded: Object.fromEntries(worded.map(unit => [unit.id, variantEdits[unit.id].text])) };
    }
    return { round: round.number, file, revision: revision(current), text, base: editorBase, before: editorBefore, reviewed, reverted };
  }

  /** Replaces a whole file of the task, keeping its line endings and byte
   *  order mark, and reviews it in a new round as an edited change is. */
  saveFile(name: string, input: SourceFileSave): Promise<PageState & { source: SourceFileRead }> {
    return this.app.exclusive(async () => {
      const identity = input.id;
      if (!/^[A-Za-z0-9-]{1,80}$/.test(identity) || typeof input.text !== "string" || input.text.includes("\0"))
        throw new Error("Invalid source edit.");
      const request = hash(JSON.stringify(input));
      let saved = this.app.store.one<{ task: string; data: SavedEdit }>("SELECT task,data FROM source_edits WHERE id=?", identity);
      if (saved && (saved.task !== name || saved.data.request !== request)) throw new Error("This edit ID was already used for another edit.");
      if (!saved) {
        // A round after the one the file was read in leaves the save valid
        // while the file is unchanged, which its revision proves.
        const { task } = this.writable(name, this.app.review.latestRound(name)?.number ?? input.round), current = readBytes(safePath(task.worktree, input.file));
        if (current === null || textOf(current) === null) throw new Error("This file is not text that can be edited here.");
        if (revision(current) !== input.revision) throw new Error("The source changed while you were editing. Your draft is kept.");
        const target = fileBytes(current, input.text);
        const data: SavedEdit = { request, file: input.file, expected: current.toString("base64"), target: target.toString("base64"), applied: false };
        this.app.store.execute("INSERT INTO source_edits(id,task,data) VALUES(?,?,?)", identity, name, JSON.stringify(data));
        saved = { task: name, data };
      }
      const state = await this.publish(name, identity, saved.data);
      return { ...state, source: this.readFile(name, saved.data.file) };
    });
  }

  // Writes a saved edit once and reviews it in a new round.
  private async publish(name: string, identity: string, data: SavedEdit) {
    if (!data.applied) {
      const task = this.app.tasks.get(name), file = safePath(task.worktree, data.file), current = readBytes(file);
      const expected = data.expected === null ? null : Buffer.from(data.expected, "base64"), target = Buffer.from(data.target, "base64");
      if (!same(current, expected) && !same(current, target)) throw new Error("The source changed before this edit could be saved. Your draft is kept.");
      if (!same(current, target)) writeOrDelete(file, target);
      data.applied = true;
      this.app.store.execute("UPDATE source_edits SET data=? WHERE id=?", JSON.stringify(data), identity);
    }
    // The write and build have persistent identities. Retrying a lost
    // response must never apply the edit twice or start a second build.
    const job = this.app.publisher.submit(name, `source-${hash(identity)}`);
    // The edit's round is inserted now even while an earlier round renders:
    // only the changes the edit can affect wait for its comparison.
    await this.app.publisher.insertBehind(job);
    return this.app.review.pageState(name);
  }
}
