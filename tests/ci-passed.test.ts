import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

test('CI requires explicit desktop and dependency-review success, including reusable workflow output', () => {
  // The Windows bash.exe on PATH can be the WSL launcher. Git for Windows
  // ships the shell needed to run this check even without a WSL distribution.
  let bash = 'bash';
  if (process.platform === 'win32') {
    const gitRoot = path.resolve(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), '../../..');
    bash = ['bin/bash.exe', 'usr/bin/bash.exe'].map(file => path.join(gitRoot, file)).find(existsSync) ?? bash;
  }
  const run = (env: Record<string, string>) => {
    const result = spawnSync(bash, ['scripts/ci-passed.sh'], { env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/heads/main', REPOSITORY: 'PapilotAI/papilot', CHECK_RESULT: 'success', SITE_RESULT: 'success', REVIEW_RESULT: 'success', INTERFACE_RESULT: 'success', VSCODE_RESULT: 'success', WINDOWS_RESULT: 'success', DEPENDENCY_REVIEW_RESULT: 'success', CHANGES_RESULT: 'success', DESKTOP_SCOPE: 'quick', DESKTOP_RESULT: 'success', DESKTOP_VERIFIED: 'success', ...env } });
    assert.ifError(result.error);
    assert.notEqual(result.status, null, `CI shell terminated by ${result.signal}`);
    return result.status;
  };
  assert.equal(run({}), 0);
  assert.equal(run({ GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', DEPENDENCY_REVIEW_RESULT: 'skipped' }), 0);
  assert.notEqual(run({ GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', DEPENDENCY_REVIEW_RESULT: 'success' }), 0);
  assert.equal(run({ GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/tags/v1.0.0', DEPENDENCY_REVIEW_RESULT: 'skipped', CHANGES_RESULT: 'skipped', DESKTOP_RESULT: 'skipped', DESKTOP_VERIFIED: '' }), 0);
  for (const key of ['CHECK_RESULT', 'SITE_RESULT', 'REVIEW_RESULT', 'INTERFACE_RESULT', 'VSCODE_RESULT', 'WINDOWS_RESULT', 'DEPENDENCY_REVIEW_RESULT', 'CHANGES_RESULT', 'DESKTOP_RESULT', 'DESKTOP_VERIFIED'])
    for (const value of ['', 'skipped', 'cancelled', 'failure']) assert.notEqual(run({ [key]: value }), 0, `${key}=${value}`);
  // A fork has no dependency graph, so the job is skipped there and the check
  // requires exactly that; the upstream repository still requires success.
  assert.equal(run({ REPOSITORY: 'Yyu-ang/papilot', DEPENDENCY_REVIEW_RESULT: 'skipped' }), 0);
  assert.notEqual(run({ REPOSITORY: 'Yyu-ang/papilot', DEPENDENCY_REVIEW_RESULT: 'success' }), 0);
  assert.notEqual(run({ REPOSITORY: 'Yyu-ang/papilot', DEPENDENCY_REVIEW_RESULT: 'failure' }), 0);
  assert.notEqual(run({ REPOSITORY: 'PapilotAI/papilot', DEPENDENCY_REVIEW_RESULT: 'skipped' }), 0);
  assert.notEqual(run({ REPOSITORY: '' }), 0);
  assert.notEqual(run({ DESKTOP_SCOPE: '' }), 0);
  assert.equal(run({ DESKTOP_SCOPE: 'none', DESKTOP_RESULT: 'skipped', DESKTOP_VERIFIED: '' }), 0);
  assert.equal(run({ GITHUB_EVENT_NAME: 'workflow_dispatch', DEPENDENCY_REVIEW_RESULT: 'skipped', CHANGES_RESULT: 'skipped', DESKTOP_RESULT: 'skipped', DESKTOP_VERIFIED: '' }), 0);
});
