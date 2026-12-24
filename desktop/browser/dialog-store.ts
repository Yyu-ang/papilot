import { randomUUID } from 'node:crypto';
import type { BrowserPendingDialog, BrowserPendingDialogKind } from './protocol.js';

export interface BrowserDialogAnswer {
  accept: boolean;
  text?: string;
}

interface PendingDialogEntry {
  dialog: BrowserPendingDialog;
  onRespond: (answer: BrowserDialogAnswer | null) => void | Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
}

const MAX_DIALOGS = 32;
const MAX_NOTICES_PER_PROJECT = 16;
const MESSAGE_MAX = 1024;
const NOTICE_MAX = 1024;
const DEFAULT_DIALOG_TIMEOUT_MS = 5 * 60_000;

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/**
 * Non-blocking queue for webpage JavaScript dialogs (alert/confirm/prompt/
 * beforeunload) and transient agent notices. Zero Electron dependencies.
 */
export class BrowserDialogStore {
  private readonly dialogs = new Map<string, PendingDialogEntry>();
  private readonly notices = new Map<string, string[]>();
  private readonly listeners = new Set<(projectId: string, dialogs: BrowserPendingDialog[]) => void>();

  onChange(listener: (projectId: string, dialogs: BrowserPendingDialog[]) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emit(projectId: string): void {
    const list = this.list(projectId);
    for (const listener of [...this.listeners]) {
      try { listener(projectId, list); } catch { /* ignore */ }
    }
  }

  open(input: {
    projectId: string;
    tabId: string;
    kind: BrowserPendingDialogKind;
    origin: string;
    message?: string;
    defaultValue?: string;
    timeoutMs?: number;
    onRespond: (answer: BrowserDialogAnswer | null) => void | Promise<void>;
  }): BrowserPendingDialog {
    if (this.dialogs.size >= MAX_DIALOGS) {
      const oldestId = this.dialogs.keys().next().value;
      if (oldestId) void this.dismiss(oldestId);
    }
    const dialogId = `dlg-${randomUUID()}`;
    const dialog: BrowserPendingDialog = {
      dialogId,
      projectId: input.projectId,
      tabId: input.tabId,
      kind: input.kind,
      origin: clip(input.origin || '', 256),
      message: clip(input.message || '', MESSAGE_MAX),
      ...(input.defaultValue !== undefined ? { defaultValue: clip(input.defaultValue, MESSAGE_MAX) } : {}),
      openedAt: Date.now(),
    };
    const timeoutMs = input.timeoutMs ?? DEFAULT_DIALOG_TIMEOUT_MS;
    const timer = timeoutMs > 0
      ? setTimeout(() => { void this.dismiss(dialogId); }, timeoutMs)
      : undefined;
    timer?.unref?.();
    this.dialogs.set(dialogId, { dialog, onRespond: input.onRespond, timer });
    this.emit(input.projectId);
    return { ...dialog };
  }

  list(projectId: string, tabId?: string): BrowserPendingDialog[] {
    const out: BrowserPendingDialog[] = [];
    for (const entry of this.dialogs.values()) {
      if (entry.dialog.projectId !== projectId) continue;
      if (tabId && entry.dialog.tabId !== tabId) continue;
      out.push({ ...entry.dialog });
    }
    return out;
  }

  hasBlocking(tabId: string): boolean {
    for (const entry of this.dialogs.values()) {
      if (
        entry.dialog.tabId === tabId &&
        (entry.dialog.kind === 'alert' ||
          entry.dialog.kind === 'confirm' ||
          entry.dialog.kind === 'prompt' ||
          entry.dialog.kind === 'beforeunload')
      ) {
        return true;
      }
    }
    return false;
  }

  async respond(projectId: string, dialogId: string, answer: BrowserDialogAnswer): Promise<BrowserPendingDialog | null> {
    const entry = this.dialogs.get(dialogId);
    if (!entry || entry.dialog.projectId !== projectId) return null;
    this.dialogs.delete(dialogId);
    if (entry.timer) clearTimeout(entry.timer);
    this.emit(projectId);
    const normalized: BrowserDialogAnswer = {
      accept: entry.dialog.kind === 'alert' ? true : Boolean(answer.accept),
      ...(entry.dialog.kind === 'prompt' && answer.accept
        ? { text: answer.text ?? entry.dialog.defaultValue ?? '' }
        : {}),
    };
    await entry.onRespond(normalized);
    return { ...entry.dialog };
  }

  async dismiss(dialogId: string): Promise<void> {
    const entry = this.dialogs.get(dialogId);
    if (!entry) return;
    this.dialogs.delete(dialogId);
    if (entry.timer) clearTimeout(entry.timer);
    this.emit(entry.dialog.projectId);
    try { await entry.onRespond(null); } catch { /* ignore */ }
  }

  discardForTab(tabId: string): void {
    const projects = new Set<string>();
    for (const [id, entry] of [...this.dialogs.entries()]) {
      if (entry.dialog.tabId !== tabId) continue;
      this.dialogs.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      projects.add(entry.dialog.projectId);
      try { void entry.onRespond(null); } catch { /* ignore */ }
    }
    for (const projectId of projects) this.emit(projectId);
  }

  pushNotice(projectId: string, message: string): void {
    const trimmed = clip(message.trim(), NOTICE_MAX);
    if (!trimmed) return;
    const list = this.notices.get(projectId) ?? [];
    list.push(trimmed);
    if (list.length > MAX_NOTICES_PER_PROJECT) {
      list.splice(0, list.length - MAX_NOTICES_PER_PROJECT);
    }
    this.notices.set(projectId, list);
  }

  drainNotices(projectId: string): string[] {
    const list = this.notices.get(projectId);
    if (!list || list.length === 0) return [];
    this.notices.delete(projectId);
    return list;
  }

  dispose(): void {
    for (const entry of this.dialogs.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      try { void entry.onRespond(null); } catch { /* ignore */ }
    }
    this.dialogs.clear();
    this.notices.clear();
    this.listeners.clear();
  }
}
