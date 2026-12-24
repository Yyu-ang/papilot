import {
  BrowserProtocolError,
  type BrowserActivityKey,
  type BrowserControlSnapshot,
  type BrowserControlTabState,
} from './protocol.js';

interface TabControlEntry {
  projectId: string;
  tabId: string;
  turnId: string;
  turnIds: Set<string>;
  status: 'running' | 'paused';
  activity: BrowserActivityKey;
  startedAt: number;
  updatedAt: number;
}

const MAX_TAKEN_OVER_TURNS = 256;

export const TAKEOVER_MESSAGE =
  'The user took over control of the built-in browser. Stop controlling the browser for this turn and wait for the user to finish signing in or interacting.';

/**
 * Tracks active agent control over built-in browser tabs and enforces instant
 * human Take Over. Pure state machine (zero Electron dependencies).
 */
export class BrowserControlTracker {
  private readonly controlled = new Map<string, TabControlEntry>();
  private readonly takenOverTurns = new Set<string>();
  private readonly listeners = new Set<(snapshot: BrowserControlSnapshot) => void>();

  onChange(listener: (snapshot: BrowserControlSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emit(projectId: string): void {
    const snapshot = this.snapshot(projectId);
    for (const listener of [...this.listeners]) {
      try { listener(snapshot); } catch { /* ignore */ }
    }
  }

  snapshot(projectId: string): BrowserControlSnapshot {
    const tabs: BrowserControlTabState[] = [];
    for (const entry of this.controlled.values()) {
      if (entry.projectId === projectId) {
        tabs.push({
          tabId: entry.tabId,
          turnId: entry.turnId,
          status: entry.status,
          activity: entry.activity,
          startedAt: entry.startedAt,
          updatedAt: entry.updatedAt,
        });
      }
    }
    return { projectId, tabs };
  }

  isTurnTakenOver(turnId: string): boolean {
    return this.takenOverTurns.has(turnId);
  }

  isTabControlled(tabId: string): boolean {
    const entry = this.controlled.get(tabId);
    if (!entry || entry.status !== 'running') return false;
    for (const tid of entry.turnIds) {
      if (!this.takenOverTurns.has(tid)) return true;
    }
    return false;
  }

  assertAllowed(turnId: string): void {
    if (this.takenOverTurns.has(turnId)) {
      throw new BrowserProtocolError('BROWSER_USER_TAKEOVER', TAKEOVER_MESSAGE);
    }
  }

  /**
   * Marks a tab as controlled by `turnId` while running an operation.
   * Throws `BROWSER_USER_TAKEOVER` if the user has taken over this turn.
   */
  beginOperation(projectId: string, tabId: string, turnId: string, activity: BrowserActivityKey): void {
    this.assertAllowed(turnId);
    const now = Date.now();
    const existing = this.controlled.get(tabId);
    const turnIds = existing && existing.projectId === projectId ? new Set(existing.turnIds) : new Set<string>();
    turnIds.add(turnId);
    this.controlled.set(tabId, {
      projectId,
      tabId,
      turnId,
      turnIds,
      status: 'running',
      activity,
      startedAt: existing && existing.turnIds.has(turnId) ? existing.startedAt : now,
      updatedAt: now,
    });
    this.emit(projectId);
  }

  /**
   * Marks an active tab control entry as idle-ready (still held by the turn
   * until `releaseTurn` or `takeOver`, showing that Papilot Writer is using it).
   */
  finishOperation(tabId: string, turnId: string): void {
    const existing = this.controlled.get(tabId);
    if (!existing || !existing.turnIds.has(turnId)) return;
    if (this.takenOverTurns.has(turnId)) {
      existing.turnIds.delete(turnId);
      if (existing.turnIds.size === 0) {
        this.controlled.delete(tabId);
      } else if (existing.turnId === turnId) {
        existing.turnId = [...existing.turnIds][existing.turnIds.size - 1]!;
      }
      this.emit(existing.projectId);
      return;
    }
    if (existing.turnId === turnId) {
      existing.activity = 'browsing';
      existing.updatedAt = Date.now();
      this.emit(existing.projectId);
    }
  }

  /**
   * Immediate user takeover for a tab (or all controlled tabs in a project).
   * Blocks further agent browser actions in every owning turn with
   * `BROWSER_USER_TAKEOVER` until the user sends their next message.
   */
  takeOver(projectId: string, tabId?: string): boolean {
    const affectedProjects = new Set<string>();
    let changed = false;
    for (const [id, entry] of [...this.controlled.entries()]) {
      if (entry.projectId !== projectId) continue;
      if (tabId && id !== tabId) continue;
      for (const tid of entry.turnIds) {
        this.markTurnTakenOver(tid);
      }
      this.controlled.delete(id);
      affectedProjects.add(entry.projectId);
      changed = true;
    }
    for (const pid of affectedProjects) {
      this.emit(pid);
    }
    return changed;
  }

  private markTurnTakenOver(turnId: string): void {
    this.takenOverTurns.add(turnId);
    while (this.takenOverTurns.size > MAX_TAKEN_OVER_TURNS) {
      const oldest = this.takenOverTurns.values().next().value;
      if (oldest === undefined) break;
      this.takenOverTurns.delete(oldest);
    }
  }

  releaseTab(projectId: string, tabId?: string, turnId?: string): boolean {
    let changed = false;
    for (const [id, entry] of [...this.controlled.entries()]) {
      if (entry.projectId !== projectId) continue;
      if (tabId && id !== tabId) continue;
      if (turnId) {
        if (!entry.turnIds.has(turnId)) continue;
        entry.turnIds.delete(turnId);
        if (entry.turnIds.size === 0) {
          this.controlled.delete(id);
        } else if (entry.turnId === turnId) {
          entry.turnId = [...entry.turnIds][entry.turnIds.size - 1]!;
        }
        changed = true;
      } else {
        this.controlled.delete(id);
        changed = true;
      }
    }
    if (changed) this.emit(projectId);
    return changed;
  }

  releaseTurn(turnId: string): void {
    const affectedProjects = new Set<string>();
    for (const [id, entry] of [...this.controlled.entries()]) {
      if (!entry.turnIds.has(turnId)) continue;
      entry.turnIds.delete(turnId);
      if (entry.turnIds.size === 0) {
        this.controlled.delete(id);
      } else if (entry.turnId === turnId) {
        entry.turnId = [...entry.turnIds][entry.turnIds.size - 1]!;
      }
      affectedProjects.add(entry.projectId);
    }
    this.takenOverTurns.delete(turnId);
    for (const projectId of affectedProjects) {
      this.emit(projectId);
    }
  }

  handleTabClosed(tabId: string): void {
    const existing = this.controlled.get(tabId);
    if (!existing) return;
    this.controlled.delete(tabId);
    this.emit(existing.projectId);
  }
}
