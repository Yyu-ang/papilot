import assert from 'node:assert/strict';
import test from 'node:test';
import type { RuntimeStatus, SystemRequirements } from '../src/shared.ts';
import {
  FIRST_CLASS_ONBOARDING_AGENTS,
  groupOnboardingAgents,
  isEnvironmentReady,
  isOnboardingAgentReady,
  onboardingAgentState,
  resolveFirstRunOnboarding,
} from '../src/web/onboarding.ts';

function makeRuntime(overrides: Partial<RuntimeStatus> = {}): RuntimeStatus {
  return {
    connected: false,
    authenticated: false,
    account: null,
    error: null,
    models: [],
    installed: false,
    ...overrides,
  };
}

test('resolveFirstRunOnboarding opens only for fresh local workspaces and quietly marks returning users', () => {
  assert.deepEqual(
    resolveFirstRunOnboarding({
      isPlayground: false,
      hosted: false,
      singlePaper: false,
      seen: false,
      savedProjectId: null,
      projects: [],
    }),
    { showWizard: true, persistSeen: false },
  );

  // Fresh desktop install with an automatically seeded demo paper still shows onboarding,
  // including when reloaded before completion after `papilot:project` stores the demo ID.
  const seededDemo = [{ id: 'demo-paper', demo: true }];
  assert.deepEqual(
    resolveFirstRunOnboarding({
      isPlayground: false,
      hosted: false,
      singlePaper: false,
      seen: false,
      savedProjectId: null,
      projects: seededDemo,
    }),
    { showWizard: true, persistSeen: false },
  );
  assert.deepEqual(
    resolveFirstRunOnboarding({
      isPlayground: false,
      hosted: false,
      singlePaper: false,
      seen: false,
      savedProjectId: 'demo-paper',
      projects: seededDemo,
    }),
    { showWizard: true, persistSeen: false },
  );
  assert.deepEqual(
    resolveFirstRunOnboarding({
      isPlayground: false,
      hosted: false,
      singlePaper: false,
      seen: true,
      savedProjectId: 'demo-paper',
      projects: seededDemo,
    }),
    { showWizard: false, persistSeen: false },
  );

  // Returning user with existing non-demo papers skips wizard and persists seen.
  assert.deepEqual(
    resolveFirstRunOnboarding({
      isPlayground: false,
      hosted: false,
      singlePaper: false,
      seen: false,
      savedProjectId: null,
      projects: [{ id: 'demo-paper', demo: true }, { id: 'paper-1' }],
    }),
    { showWizard: false, persistSeen: true },
  );

  assert.deepEqual(
    resolveFirstRunOnboarding({
      isPlayground: false,
      hosted: false,
      singlePaper: false,
      seen: false,
      savedProjectId: 'previous-user-paper',
      projects: seededDemo,
    }),
    { showWizard: false, persistSeen: true },
  );

  // Already seen never reopens.
  assert.deepEqual(
    resolveFirstRunOnboarding({
      isPlayground: false,
      hosted: false,
      singlePaper: false,
      seen: true,
      savedProjectId: null,
      projects: [],
    }),
    { showWizard: false, persistSeen: false },
  );

  // Playground, hosted, and singlePaper never trigger onboarding.
  for (const overrides of [{ isPlayground: true }, { hosted: true }, { singlePaper: true }]) {
    assert.deepEqual(
      resolveFirstRunOnboarding({
        isPlayground: false,
        hosted: false,
        singlePaper: false,
        seen: false,
        savedProjectId: null,
        projects: [],
        ...overrides,
      }),
      { showWizard: false, persistSeen: false },
    );
  }
});

test('groupOnboardingAgents pins first-class agents, promotes detected agents, and tracks readiness', () => {
  const runtimes = {
    papilot: makeRuntime({ installed: true, connected: true, authenticated: false }),
    codex: makeRuntime({ installed: false }),
    antigravity: makeRuntime({ installed: false }),
    claude: makeRuntime({ installed: true, connected: true, authenticated: true }),
    opencode: makeRuntime({ installed: true, connected: true, authenticated: true }),
    zcode: makeRuntime({ installed: true, connected: true, authenticated: true, authenticationUnchecked: true }),
    kimi: makeRuntime({ installed: true, connected: true, authenticated: false }),
    deepseek: makeRuntime({ installed: false }),
    pi: makeRuntime({ installed: true, connected: true, authenticated: true, hidden: true }),
  };

  const grouped = groupOnboardingAgents(
    true,
    runtimes,
    ['papilot', 'codex', 'antigravity', 'claude', 'opencode', 'zcode', 'kimi', 'deepseek', 'pi', 'chatgpt'],
  );

  assert.deepEqual(grouped.firstClass, [...FIRST_CLASS_ONBOARDING_AGENTS]);
  assert.deepEqual(grouped.firstClass, ['papilot', 'codex', 'antigravity', 'claude']);
  assert.deepEqual(grouped.found, ['opencode', 'kimi', 'zcode']);
  assert.deepEqual(grouped.available, ['deepseek', 'pi']);
  assert.equal(grouped.readyCount, 2);
  assert.equal(grouped.agentReady, true);

  assert.equal(onboardingAgentState(true, runtimes.zcode), 'unchecked');
  assert.equal(isOnboardingAgentReady(onboardingAgentState(true, runtimes.zcode)), false);
  assert.equal(onboardingAgentState(true, runtimes.pi), 'off');
  assert.equal(isOnboardingAgentReady(onboardingAgentState(true, runtimes.pi)), false);
  assert.equal(onboardingAgentState(true, runtimes.papilot), 'signin');
  assert.equal(onboardingAgentState(true, runtimes.codex), 'missing');
  assert.equal(onboardingAgentState(false, runtimes.claude), 'unknown');

  // An unchecked agent alone must not mark the onboarding wizard as ready.
  const uncheckedOnly = groupOnboardingAgents(
    true,
    { zcode: runtimes.zcode },
    ['papilot', 'codex', 'antigravity', 'claude', 'zcode'],
  );
  assert.equal(uncheckedOnly.readyCount, 0);
  assert.equal(uncheckedOnly.agentReady, false);
});

test('isEnvironmentReady requires all requirement checks to pass', () => {
  assert.equal(isEnvironmentReady(null), false);
  const partial: SystemRequirements = {
    platform: 'darwin',
    checks: [
      { id: 'git', ok: true },
      { id: 'latexmk', ok: false },
      { id: 'synctex', ok: true },
      { id: 'tex-engine', ok: true },
    ],
  };
  assert.equal(isEnvironmentReady(partial), false);
  const allOk: SystemRequirements = {
    platform: 'darwin',
    checks: partial.checks.map(check => ({ ...check, ok: true })),
  };
  assert.equal(isEnvironmentReady(allOk), true);
});
