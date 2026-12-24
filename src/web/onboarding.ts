import { AGENT_IDS, type AgentId, type RuntimeStatus, type SystemRequirements } from '../shared.ts';
import { browserStorage } from './storage.ts';

export const ONBOARDING_SEEN_KEY = 'papilot:setup-seen';

/**
 * First-class agents pinned at the top of the onboarding checklist in fixed order:
 * Papilot Writer (built-in, zero CLI setup), Codex, Antigravity (Gemini), and Claude.
 */
export const FIRST_CLASS_ONBOARDING_AGENTS = ['papilot', 'codex', 'antigravity', 'claude'] as const;

export type OnboardingAgentState =
  | 'ready'
  | 'limited'
  | 'unchecked'
  | 'signin'
  | 'missing'
  | 'connecting'
  | 'attention'
  | 'off'
  | 'unknown';

export interface FirstRunDecisionInput {
  readonly isPlayground: boolean;
  readonly hosted: boolean;
  readonly singlePaper: boolean;
  readonly seen: boolean;
  readonly savedProjectId: string | null;
  readonly projects: ReadonlyArray<{ readonly id: string; readonly demo?: boolean }>;
}

export interface FirstRunDecision {
  readonly showWizard: boolean;
  /** Persist `papilot:setup-seen` quietly for existing users who already have papers. */
  readonly persistSeen: boolean;
}

export function resolveFirstRunOnboarding(input: FirstRunDecisionInput): FirstRunDecision {
  if (input.isPlayground || input.hosted || input.singlePaper) {
    return { showWizard: false, persistSeen: false };
  }
  if (input.seen) {
    return { showWizard: false, persistSeen: false };
  }
  const hasUserProject = input.projects.some(project => !project.demo);
  const savedIsSeededDemo = Boolean(
    input.savedProjectId && input.projects.some(project => project.id === input.savedProjectId && project.demo),
  );
  const hasReturningSavedProject = Boolean(input.savedProjectId) && !savedIsSeededDemo;
  if (hasUserProject || hasReturningSavedProject) {
    return { showWizard: false, persistSeen: true };
  }
  return { showWizard: true, persistSeen: false };
}

export function onboardingAgentState(
  online: boolean,
  runtime?: RuntimeStatus,
): OnboardingAgentState {
  if (runtime?.hidden) return 'off';
  if (!online || !runtime) return 'unknown';
  if (runtime.installed === false) return 'missing';
  if (runtime.connected) {
    if (!runtime.authenticated) return 'signin';
    if (runtime.authenticationUnchecked) return 'unchecked';
    if (runtime.usage?.reached) return 'limited';
    return 'ready';
  }
  return runtime.error ? 'attention' : 'connecting';
}

export function isOnboardingAgentReady(state: OnboardingAgentState): boolean {
  return state === 'ready' || state === 'limited';
}

const FOUND_PRIORITY: Partial<Record<OnboardingAgentState, number>> = {
  ready: 0,
  limited: 0,
  unchecked: 1,
  signin: 1,
  attention: 2,
};

export interface GroupedOnboardingAgents {
  readonly firstClass: AgentId[];
  readonly found: AgentId[];
  readonly available: AgentId[];
  readonly readyCount: number;
  readonly agentReady: boolean;
  readonly checking: boolean;
}

/**
 * Splits allowed agents into:
 * - `firstClass`: Papilot Writer, Codex, Antigravity, Claude (always shown first)
 * - `found`: other locally detected / configured agents (ready first, then needing sign-in/attention)
 * - `available`: remaining agents folded under "More agents"
 */
export function groupOnboardingAgents(
  online: boolean,
  runtimes: Partial<Record<AgentId, RuntimeStatus>>,
  allowedAgents?: readonly AgentId[],
  labelOf: (id: AgentId) => string = id => id,
): GroupedOnboardingAgents {
  const visibleIds = (allowedAgents ? AGENT_IDS.filter(id => allowedAgents.includes(id)) : [...AGENT_IDS])
    .filter(id => id !== 'chatgpt' && (id !== 'collaboration' || runtimes.collaboration?.hidden === false));

  const firstClass = FIRST_CLASS_ONBOARDING_AGENTS.filter(id => visibleIds.includes(id));
  const firstClassSet = new Set<AgentId>(firstClass);
  const foundEntries: Array<{ id: AgentId; rank: number }> = [];
  const available: AgentId[] = [];
  let readyCount = 0;
  let checking = false;

  for (const id of visibleIds) {
    const state = onboardingAgentState(online, runtimes[id]);
    if (isOnboardingAgentReady(state)) readyCount += 1;
    if (state === 'connecting' || state === 'unknown') checking = true;
    if (firstClassSet.has(id)) continue;
    const rank = FOUND_PRIORITY[state];
    if (rank !== undefined) {
      foundEntries.push({ id, rank });
    } else {
      available.push(id);
    }
  }

  const byLabel = (a: AgentId, b: AgentId) => labelOf(a).localeCompare(labelOf(b));
  foundEntries.sort((a, b) => a.rank - b.rank || byLabel(a.id, b.id));
  available.sort(byLabel);

  return {
    firstClass,
    found: foundEntries.map(entry => entry.id),
    available,
    readyCount,
    agentReady: readyCount > 0,
    checking,
  };
}

export function isEnvironmentReady(report: SystemRequirements | null): boolean {
  if (!report) return false;
  return report.checks.every(check => check.ok);
}

export function readOnboardingSeen(): boolean {
  return Boolean(browserStorage.getItem(ONBOARDING_SEEN_KEY));
}

export function markOnboardingSeen(): void {
  browserStorage.setItem(ONBOARDING_SEEN_KEY, '1');
}
