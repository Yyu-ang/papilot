import { it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { workspaceRoot, worktreesConflict } from "../../src/core/config.ts";

const created: string[] = [];

function repository(name: string): { base: string; root: string } {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "papilot-workspace-root-")));
  created.push(base);
  const root = path.join(base, name);
  fs.mkdirSync(root);
  return { base, root };
}

afterEach(() => {
  delete process.env.PAPILOT_WORKTREES;
  vi.restoreAllMocks();
  while (created.length) fs.rmSync(created.pop()!, { recursive: true, force: true });
});

it("resolves a relative shared folder beside each repository", () => {
  process.env.PAPILOT_WORKTREES = "../papilot-tasks";
  const first = repository("first");
  const second = repository("second");
  const firstPath = workspaceRoot(first.root);
  const secondPath = workspaceRoot(second.root);
  expect(path.dirname(firstPath)).toBe(path.join(first.base, "papilot-tasks"));
  expect(path.dirname(secondPath)).toBe(path.join(second.base, "papilot-tasks"));
  expect(firstPath).not.toBe(secondPath);
});

it("keeps an absolute shared folder as one common root", () => {
  const shared = path.join(os.tmpdir(), "papilot-common-tasks");
  process.env.PAPILOT_WORKTREES = shared;
  const { root } = repository("paper");
  expect(path.dirname(workspaceRoot(root))).toBe(shared);
});

it("expands ~ in a shared folder and in a configured folder", () => {
  process.env.PAPILOT_WORKTREES = "~/papilot-tasks";
  const { root } = repository("paper");
  expect(path.dirname(workspaceRoot(root))).toBe(path.join(os.homedir(), "papilot-tasks"));
  delete process.env.PAPILOT_WORKTREES;
  expect(workspaceRoot(root, "~/papilot-tasks")).toBe(path.join(os.homedir(), "papilot-tasks"));
});

it("resolves a configured folder from the repository itself", () => {
  const { base, root } = repository("paper");
  // ../tasks sits beside the paper, never in it.
  expect(workspaceRoot(root, "../tasks")).toBe(path.join(base, "tasks"));
  expect(worktreesConflict(root, "../tasks")).toBe(null);
});

it("keeps the default folder when a configured folder is inside the repository", () => {
  const { root } = repository("paper");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const folder = workspaceRoot(root, ".worktrees");
  // The fallback names the paper in a folder beside it.
  expect(path.dirname(folder)).toBe(path.dirname(root));
  expect(path.basename(folder).startsWith(path.basename(root) + "-")).toBe(true);
  expect(console.warn).toHaveBeenCalled();
});

it("keeps the paper loadable when the shared folder lands inside the repository", () => {
  // A value like "tasks" is resolved from the repository, so it points at a
  // folder in the paper itself: it must not fail every project on the host.
  process.env.PAPILOT_WORKTREES = "tasks";
  const { root } = repository("paper");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const folder = workspaceRoot(root);
  expect(worktreesConflict(root, folder)).toBe(null);
  expect(path.dirname(folder)).toBe(path.dirname(root));
  expect(console.warn).toHaveBeenCalled();
});

it("refuses a folder inside another repository or one that is a repository itself", () => {
  const { base, root } = repository("paper"), other = path.join(base, "other-paper");
  fs.mkdirSync(other), fs.mkdirSync(path.join(other, ".git"));
  // A checkout there would be committed into the other paper instead.
  expect(worktreesConflict(root, "../other-paper", [other])).toBe("inside");
  expect(worktreesConflict(root, "../other-paper")).toBe("repository");
  expect(worktreesConflict(root, "../tasks", [other])).toBe(null);
});

it("keeps the default folder when the configured folder is a symlink into the repository", () => {
  const { base, root } = repository("paper");
  fs.mkdirSync(path.join(root, "tasks"));
  const link = path.join(base, "link");
  fs.symlinkSync(path.join(root, "tasks"), link, process.platform === "win32" ? "junction" : "dir");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(worktreesConflict(root, "../link")).toBe("inside");
  expect(path.dirname(workspaceRoot(root, "../link"))).toBe(path.dirname(root));
});

it.skipIf(process.platform !== "win32")("keeps a drive-letter folder and a UNC share outside the paper", () => {
  const { root } = repository("paper");
  // Another drive can never hold the paper, so the folder is accepted as is.
  const drive = path.win32.join("D:\\papers", "tasks");
  expect(worktreesConflict(root, drive)).toBe(null);
  // A share is resolved as written: one root serves every repository on it.
  process.env.PAPILOT_WORKTREES = path.win32.join("\\\\server\\share", "papilot-tasks");
  expect(path.dirname(workspaceRoot(root))).toBe(path.win32.join("\\\\server\\share", "papilot-tasks"));
});
