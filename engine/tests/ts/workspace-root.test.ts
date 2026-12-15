import { it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { workspaceRoot } from "../../src/core/config.ts";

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

it("refuses a configured folder inside the repository", () => {
  const { root } = repository("paper");
  expect(() => workspaceRoot(root, ".worktrees")).toThrow(/outside the repository/);
});
