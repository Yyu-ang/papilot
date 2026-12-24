import { isValidBrowserKey, type BrowserDownloadRecord, type BrowserLoadState, type BrowserTabState } from './types.js';

export const BROWSER_OPERATIONS = [
  'get_state',
  'create_tab',
  'activate_tab',
  'switch_tab',
  'close_tab',
  'release_tab',
  'navigate',
  'go_back',
  'go_forward',
  'reload',
  'wait_for_load',
  'get_downloads',
  'academic_snapshot',
  'text_snapshot',
  'elements_snapshot',
  'visual_snapshot',
  'visual_crop',
  'wait_for',
  'element_click',
  'element_fill',
  'element_type',
  'element_select',
  'element_set_checked',
  'element_press_key',
  'element_scroll_into_view',
  'visual_click',
  'visual_scroll',
  'visual_type',
  'visual_press_key',
  'dialog_get',
  'dialog_respond',
] as const;

export type BrowserOperationName = (typeof BROWSER_OPERATIONS)[number];

export type BrowserErrorCode =
  | 'INVALID_REQUEST'
  | 'BROWSER_USER_TAKEOVER'
  | 'NO_ACTIVE_TAB'
  | 'TAB_NOT_FOUND'
  | 'PAGE_NOT_READY'
  | 'STALE_ELEMENT'
  | 'STALE_SNAPSHOT'
  | 'SNAPSHOT_EXPIRED'
  | 'COORDINATE_OUT_OF_BOUNDS'
  | 'DIALOG_BLOCKING'
  | 'DIALOG_NOT_FOUND'
  | 'WAIT_TIMEOUT'
  | 'OPERATION_ABORTED'
  | 'INTERNAL_ERROR';

export type BrowserMouseButton = 'left' | 'right' | 'middle';

export type BrowserPendingDialogKind = 'alert' | 'confirm' | 'prompt' | 'beforeunload' | 'file';

export interface BrowserPendingDialog {
  dialogId: string;
  projectId: string;
  tabId: string;
  kind: BrowserPendingDialogKind;
  origin: string;
  message: string;
  defaultValue?: string;
  openedAt: number;
}

export type BrowserActivityKey =
  | 'browsing'
  | 'navigating'
  | 'loading'
  | 'reading'
  | 'waiting'
  | 'clicking'
  | 'typing'
  | 'updating_form'
  | 'pressing_keys'
  | 'scrolling'
  | 'handling_dialog';

export interface BrowserControlTabState {
  tabId: string;
  turnId: string;
  status: 'running' | 'paused';
  activity: BrowserActivityKey;
  startedAt: number;
  updatedAt: number;
}

export interface BrowserControlSnapshot {
  projectId: string;
  tabs: BrowserControlTabState[];
}

export interface BrowserTextBlock {
  id: string;
  kind: string;
  text: string;
  part: number;
  continued: boolean;
}

export interface BrowserTextSnapshot {
  snapshotId: string;
  url: string;
  title: string;
  scope: 'viewport' | 'document' | 'element';
  blocks: BrowserTextBlock[];
  total: number;
  nextCursor: string | null;
  truncated: boolean;
  scanTruncated: boolean;
}

export interface BrowserElementItem {
  ref: string;
  role: string;
  name: string;
  text?: string;
  value?: string;
  disabled?: boolean;
  checked?: boolean;
  selected?: boolean;
  expanded?: boolean;
  inViewport: boolean;
  bounds: { x: number; y: number; width: number; height: number };
}

export interface BrowserElementsSnapshot {
  snapshotId: string;
  url: string;
  title: string;
  scope: 'viewport' | 'document';
  elements: BrowserElementItem[];
  total: number;
  nextCursor: string | null;
  truncated: boolean;
  scanTruncated: boolean;
}

export interface BrowserVisualSnapshotMeta {
  snapshotId: string;
  url: string;
  title: string;
  width: number;
  height: number;
  deviceScaleFactor: number;
  viewport: { width: number; height: number };
  cropAvailable: boolean;
}

export interface BrowserImagePayload {
  mimeType: 'image/png';
  data: string;
  width: number;
  height: number;
}

export type BrowserOperationRequest =
  | { operation: 'get_state' }
  | { operation: 'create_tab'; url?: string; background?: boolean }
  | { operation: 'activate_tab'; tabId: string }
  | { operation: 'switch_tab'; tabId: string }
  | { operation: 'close_tab'; tabId: string }
  | { operation: 'release_tab'; tabId?: string }
  | { operation: 'navigate'; tabId?: string; url: string }
  | { operation: 'go_back'; tabId?: string }
  | { operation: 'go_forward'; tabId?: string }
  | { operation: 'reload'; tabId?: string }
  | { operation: 'wait_for_load'; tabId?: string; state?: BrowserLoadState; timeoutMs?: number }
  | { operation: 'get_downloads'; limit?: number }
  | {
      operation: 'academic_snapshot';
      tabId?: string;
      includeFullText?: boolean;
      includeReviews?: boolean;
      includeReferences?: boolean;
      sectionQuery?: string;
      maxResults?: number;
      maxChars?: number;
    }
  | {
      operation: 'text_snapshot';
      tabId?: string;
      scope?: 'viewport' | 'document' | 'element';
      snapshotId?: string;
      ref?: string;
      cursor?: string;
      maxChars?: number;
    }
  | {
      operation: 'elements_snapshot';
      tabId?: string;
      scope?: 'viewport' | 'document';
      role?: string;
      text?: string;
      cursor?: string;
      limit?: number;
      maxChars?: number;
    }
  | { operation: 'visual_snapshot'; tabId?: string }
  | { operation: 'visual_crop'; tabId?: string; snapshotId: string; x: number; y: number; width: number; height: number }
  | {
      operation: 'wait_for';
      tabId?: string;
      kind: 'text' | 'element' | 'url';
      text?: string;
      match?: 'contains' | 'exact';
      role?: string;
      name?: string;
      exact?: boolean;
      state?: 'present' | 'absent' | 'visible' | 'hidden' | 'enabled';
      url?: string;
      timeoutMs?: number;
    }
  | {
      operation: 'element_click';
      tabId?: string;
      snapshotId: string;
      ref: string;
      button?: BrowserMouseButton;
      clickCount?: 1 | 2;
    }
  | { operation: 'element_fill'; tabId?: string; snapshotId: string; ref: string; value: string }
  | { operation: 'element_type'; tabId?: string; snapshotId: string; ref: string; text: string; replace?: boolean }
  | { operation: 'element_select'; tabId?: string; snapshotId: string; ref: string; value?: string; label?: string }
  | { operation: 'element_set_checked'; tabId?: string; snapshotId: string; ref: string; checked: boolean }
  | { operation: 'element_press_key'; tabId?: string; snapshotId: string; ref: string; keys: string[] }
  | { operation: 'element_scroll_into_view'; tabId?: string; snapshotId: string; ref: string }
  | {
      operation: 'visual_click';
      tabId?: string;
      snapshotId: string;
      x: number;
      y: number;
      button?: BrowserMouseButton;
      clickCount?: 1 | 2;
    }
  | {
      operation: 'visual_scroll';
      tabId?: string;
      snapshotId?: string;
      x?: number;
      y?: number;
      deltaX?: number;
      deltaY: number;
    }
  | { operation: 'visual_type'; tabId?: string; text: string; replace?: boolean }
  | { operation: 'visual_press_key'; tabId?: string; keys: string[] }
  | { operation: 'dialog_get'; tabId?: string }
  | { operation: 'dialog_respond'; dialogId: string; accept: boolean; text?: string };

export interface BrowserBridgeRunRequest {
  projectId: string;
  turnId: string;
  request: Record<string, unknown>;
}

export interface BrowserOperationSuccess {
  ok: true;
  operation: BrowserOperationName;
  tabId?: string;
  data: Record<string, unknown>;
  image?: BrowserImagePayload;
  pendingDialogs?: BrowserPendingDialog[];
  notices?: string[];
}

export interface BrowserOperationFailure {
  ok: false;
  operation?: string;
  code: BrowserErrorCode;
  message: string;
  pendingDialogs?: BrowserPendingDialog[];
  notices?: string[];
}

export type BrowserOperationResult = BrowserOperationSuccess | BrowserOperationFailure;

export interface BrowserStatePayload {
  projectId: string;
  activeTabId: string | null;
  tabs: BrowserTabState[];
  controlledTabs: BrowserControlTabState[];
  pendingDialogs: BrowserPendingDialog[];
  recentDownloads: BrowserDownloadRecord[];
}

export class BrowserProtocolError extends Error {
  constructor(readonly code: BrowserErrorCode, message: string) {
    super(message);
    this.name = 'BrowserProtocolError';
  }
}

interface OperationSpec {
  allowed: readonly string[];
  usage: string;
}

const OPERATION_SPECS: Record<BrowserOperationName, OperationSpec> = {
  get_state: { allowed: ['operation'], usage: '{ operation: "get_state" }' },
  create_tab: { allowed: ['operation', 'url', 'background'], usage: '{ operation: "create_tab", url?: string, background?: boolean }' },
  activate_tab: { allowed: ['operation', 'tabId'], usage: '{ operation: "activate_tab", tabId: string }' },
  switch_tab: { allowed: ['operation', 'tabId'], usage: '{ operation: "switch_tab", tabId: string }' },
  close_tab: { allowed: ['operation', 'tabId'], usage: '{ operation: "close_tab", tabId: string }' },
  release_tab: { allowed: ['operation', 'tabId'], usage: '{ operation: "release_tab", tabId?: string }' },
  navigate: { allowed: ['operation', 'tabId', 'url'], usage: '{ operation: "navigate", url: string, tabId?: string }' },
  go_back: { allowed: ['operation', 'tabId'], usage: '{ operation: "go_back", tabId?: string }' },
  go_forward: { allowed: ['operation', 'tabId'], usage: '{ operation: "go_forward", tabId?: string }' },
  reload: { allowed: ['operation', 'tabId'], usage: '{ operation: "reload", tabId?: string }' },
  wait_for_load: { allowed: ['operation', 'tabId', 'state', 'timeoutMs'], usage: '{ operation: "wait_for_load", tabId?: string, state?: "committed" | "dom_ready" | "complete", timeoutMs?: number }' },
  get_downloads: { allowed: ['operation', 'limit'], usage: '{ operation: "get_downloads", limit?: number }' },
  academic_snapshot: {
    allowed: ['operation', 'tabId', 'includeFullText', 'includeReviews', 'includeReferences', 'sectionQuery', 'maxResults', 'maxChars'],
    usage: '{ operation: "academic_snapshot", tabId?: string, includeFullText?: boolean, includeReviews?: boolean, includeReferences?: boolean, sectionQuery?: string, maxResults?: number, maxChars?: number }',
  },
  text_snapshot: {
    allowed: ['operation', 'tabId', 'scope', 'snapshotId', 'ref', 'cursor', 'maxChars'],
    usage: '{ operation: "text_snapshot", tabId?: string, scope?: "viewport" | "document" | "element", snapshotId?: string, ref?: string, cursor?: string, maxChars?: number }',
  },
  elements_snapshot: {
    allowed: ['operation', 'tabId', 'scope', 'role', 'text', 'cursor', 'limit', 'maxChars'],
    usage: '{ operation: "elements_snapshot", tabId?: string, scope?: "viewport" | "document", role?: string, text?: string, cursor?: string, limit?: number, maxChars?: number }',
  },
  visual_snapshot: { allowed: ['operation', 'tabId'], usage: '{ operation: "visual_snapshot", tabId?: string }' },
  visual_crop: {
    allowed: ['operation', 'tabId', 'snapshotId', 'x', 'y', 'width', 'height'],
    usage: '{ operation: "visual_crop", snapshotId: string, x: number, y: number, width: number, height: number, tabId?: string }',
  },
  wait_for: {
    allowed: ['operation', 'tabId', 'kind', 'text', 'match', 'role', 'name', 'exact', 'state', 'url', 'timeoutMs'],
    usage: '{ operation: "wait_for", kind: "text" | "element" | "url", text?: string, match?: "contains" | "exact", role?: string, name?: string, exact?: boolean, state?: "present" | "absent" | "visible" | "hidden" | "enabled", url?: string, timeoutMs?: number, tabId?: string }',
  },
  element_click: {
    allowed: ['operation', 'tabId', 'snapshotId', 'ref', 'button', 'clickCount'],
    usage: '{ operation: "element_click", snapshotId: string, ref: string, button?: "left" | "right" | "middle", clickCount?: 1 | 2, tabId?: string }',
  },
  element_fill: {
    allowed: ['operation', 'tabId', 'snapshotId', 'ref', 'value'],
    usage: '{ operation: "element_fill", snapshotId: string, ref: string, value: string, tabId?: string }',
  },
  element_type: {
    allowed: ['operation', 'tabId', 'snapshotId', 'ref', 'text', 'replace'],
    usage: '{ operation: "element_type", snapshotId: string, ref: string, text: string, replace?: boolean, tabId?: string }',
  },
  element_select: {
    allowed: ['operation', 'tabId', 'snapshotId', 'ref', 'value', 'label'],
    usage: '{ operation: "element_select", snapshotId: string, ref: string, value?: string, label?: string, tabId?: string }',
  },
  element_set_checked: {
    allowed: ['operation', 'tabId', 'snapshotId', 'ref', 'checked'],
    usage: '{ operation: "element_set_checked", snapshotId: string, ref: string, checked: boolean, tabId?: string }',
  },
  element_press_key: {
    allowed: ['operation', 'tabId', 'snapshotId', 'ref', 'keys'],
    usage: '{ operation: "element_press_key", snapshotId: string, ref: string, keys: string[], tabId?: string }',
  },
  element_scroll_into_view: {
    allowed: ['operation', 'tabId', 'snapshotId', 'ref'],
    usage: '{ operation: "element_scroll_into_view", snapshotId: string, ref: string, tabId?: string }',
  },
  visual_click: {
    allowed: ['operation', 'tabId', 'snapshotId', 'x', 'y', 'button', 'clickCount'],
    usage: '{ operation: "visual_click", snapshotId: string, x: number, y: number, button?: "left" | "right" | "middle", clickCount?: 1 | 2, tabId?: string }',
  },
  visual_scroll: {
    allowed: ['operation', 'tabId', 'snapshotId', 'x', 'y', 'deltaX', 'deltaY'],
    usage: '{ operation: "visual_scroll", deltaY: number, deltaX?: number, snapshotId?: string, x?: number, y?: number, tabId?: string }',
  },
  visual_type: {
    allowed: ['operation', 'tabId', 'text', 'replace'],
    usage: '{ operation: "visual_type", text: string, replace?: boolean, tabId?: string }',
  },
  visual_press_key: {
    allowed: ['operation', 'tabId', 'keys'],
    usage: '{ operation: "visual_press_key", keys: string[], tabId?: string }',
  },
  dialog_get: { allowed: ['operation', 'tabId'], usage: '{ operation: "dialog_get", tabId?: string }' },
  dialog_respond: {
    allowed: ['operation', 'dialogId', 'accept', 'text'],
    usage: '{ operation: "dialog_respond", dialogId: string, accept: boolean, text?: string }',
  },
};

const VALID_OPERATIONS = new Set<string>(BROWSER_OPERATIONS);
const VALID_LOAD_STATES = new Set<string>(['committed', 'dom_ready', 'complete']);
const VALID_BUTTONS = new Set<string>(['left', 'right', 'middle']);
const VALID_ELEMENT_REF = /^e[1-9]\d*$/;

function fail(message: string): never {
  throw new BrowserProtocolError('INVALID_REQUEST', message);
}

function asElementRef(value: unknown, usage: string): string {
  if (typeof value !== 'string' || !VALID_ELEMENT_REF.test(value)) {
    fail(`Missing or invalid "ref" (expected an element reference like "e1" from elements_snapshot). Expected: ${usage}`);
  }
  return value;
}

function asOptionalElementRef(value: unknown, usage: string): string | undefined {
  if (value === undefined) return undefined;
  return asElementRef(value, usage);
}

function asNonEmptyString(value: unknown, field: string, usage: string, maxLen = 4096): string {
  if (typeof value !== 'string' || !value.trim()) {
    fail(`Missing or invalid "${field}" (expected non-empty string). Expected: ${usage}`);
  }
  if (value.length > maxLen) {
    fail(`"${field}" exceeds maximum length (${maxLen} characters).`);
  }
  return value;
}

function asOptionalString(value: unknown, field: string, usage: string, maxLen = 4096): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') fail(`Invalid "${field}" (expected string). Expected: ${usage}`);
  if (value.length > maxLen) fail(`"${field}" exceeds maximum length (${maxLen} characters).`);
  return value;
}

function asOptionalTabId(value: unknown, usage: string): string | undefined {
  if (value === undefined) return undefined;
  if (!isValidBrowserKey(value)) fail(`Invalid "tabId". Expected: ${usage}`);
  return value;
}

function asRequiredTabId(value: unknown, usage: string): string {
  if (!isValidBrowserKey(value)) fail(`Missing or invalid "tabId". Expected: ${usage}`);
  return value;
}

function asOptionalBoolean(value: unknown, field: string, usage: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') fail(`Invalid "${field}" (expected boolean). Expected: ${usage}`);
  return value;
}

function asFiniteNumber(value: unknown, field: string, usage: string, min?: number, max?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(`Missing or invalid "${field}" (expected finite number). Expected: ${usage}`);
  }
  if (min !== undefined && value < min) fail(`"${field}" must be >= ${min}.`);
  if (max !== undefined && value > max) fail(`"${field}" must be <= ${max}.`);
  return value;
}

function asOptionalFiniteNumber(value: unknown, field: string, usage: string, min?: number, max?: number): number | undefined {
  if (value === undefined) return undefined;
  return asFiniteNumber(value, field, usage, min, max);
}

function asKeys(value: unknown, usage: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 8 || !value.every(k => typeof k === 'string' && k.length > 0 && k.length <= 32)) {
    fail(`Missing or invalid "keys" (expected non-empty array of 1-8 key names such as ["Enter"] or ["ControlOrMeta", "a"]). Expected: ${usage}`);
  }
  return value;
}

function asOptionalMouse(raw: Record<string, unknown>, usage: string): { button?: BrowserMouseButton; clickCount?: 1 | 2 } {
  const out: { button?: BrowserMouseButton; clickCount?: 1 | 2 } = {};
  if (raw.button !== undefined) {
    if (typeof raw.button !== 'string' || !VALID_BUTTONS.has(raw.button)) {
      fail(`Invalid "button" (expected "left", "right", or "middle"). Expected: ${usage}`);
    }
    out.button = raw.button as BrowserMouseButton;
  }
  if (raw.clickCount !== undefined) {
    if (raw.clickCount !== 1 && raw.clickCount !== 2) {
      fail(`Invalid "clickCount" (expected 1 or 2). Expected: ${usage}`);
    }
    out.clickCount = raw.clickCount;
  }
  return out;
}

/**
 * Validates and normalizes an incoming unified `browser` tool payload.
 * Throws BrowserProtocolError with a self-correcting message listing exact fields.
 */
export function validateBrowserOperation(input: unknown): BrowserOperationRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail(`Expected a JSON object with an "operation" field. Valid operations: ${BROWSER_OPERATIONS.join(', ')}`);
  }
  const raw = input as Record<string, unknown>;
  const op = raw.operation;
  if (typeof op !== 'string' || !VALID_OPERATIONS.has(op)) {
    fail(`Unknown or missing "operation"${typeof op === 'string' ? ` ("${op}")` : ''}. Valid operations: ${BROWSER_OPERATIONS.join(', ')}`);
  }
  const operation = op as BrowserOperationName;
  const spec = OPERATION_SPECS[operation];
  const allowed = new Set(spec.allowed);
  const unexpected = Object.keys(raw).filter(key => raw[key] !== undefined && !allowed.has(key));
  if (unexpected.length > 0) {
    fail(`Unexpected parameter(s) for "${operation}": ${unexpected.join(', ')}. Expected: ${spec.usage}`);
  }

  switch (operation) {
    case 'get_state':
      return { operation };
    case 'create_tab':
      return {
        operation,
        ...(raw.url !== undefined ? { url: asNonEmptyString(raw.url, 'url', spec.usage, 4096) } : {}),
        ...(raw.background !== undefined ? { background: asOptionalBoolean(raw.background, 'background', spec.usage) } : {}),
      };
    case 'activate_tab':
    case 'switch_tab':
    case 'close_tab':
      return { operation, tabId: asRequiredTabId(raw.tabId, spec.usage) };
    case 'release_tab':
    case 'go_back':
    case 'go_forward':
    case 'reload':
    case 'visual_snapshot':
    case 'dialog_get':
      return { operation, ...(raw.tabId !== undefined ? { tabId: asOptionalTabId(raw.tabId, spec.usage) } : {}) };
    case 'navigate':
      return {
        operation,
        ...(raw.tabId !== undefined ? { tabId: asOptionalTabId(raw.tabId, spec.usage) } : {}),
        url: asNonEmptyString(raw.url, 'url', spec.usage, 4096),
      };
    case 'wait_for_load': {
      const state = raw.state === undefined ? undefined : String(raw.state);
      if (state !== undefined && !VALID_LOAD_STATES.has(state)) {
        fail(`Invalid "state" (expected "committed", "dom_ready", or "complete"). Expected: ${spec.usage}`);
      }
      return {
        operation,
        ...(raw.tabId !== undefined ? { tabId: asOptionalTabId(raw.tabId, spec.usage) } : {}),
        ...(state !== undefined ? { state: state as BrowserLoadState } : {}),
        ...(raw.timeoutMs !== undefined ? { timeoutMs: asFiniteNumber(raw.timeoutMs, 'timeoutMs', spec.usage, 100, 120_000) } : {}),
      };
    }
    case 'get_downloads':
      return {
        operation,
        ...(raw.limit !== undefined ? { limit: Math.round(asFiniteNumber(raw.limit, 'limit', spec.usage, 1, 100)) } : {}),
      };
    case 'academic_snapshot':
      return {
        operation,
        ...(raw.tabId !== undefined ? { tabId: asOptionalTabId(raw.tabId, spec.usage) } : {}),
        ...(raw.includeFullText !== undefined ? { includeFullText: asOptionalBoolean(raw.includeFullText, 'includeFullText', spec.usage) } : {}),
        ...(raw.includeReviews !== undefined ? { includeReviews: asOptionalBoolean(raw.includeReviews, 'includeReviews', spec.usage) } : {}),
        ...(raw.includeReferences !== undefined ? { includeReferences: asOptionalBoolean(raw.includeReferences, 'includeReferences', spec.usage) } : {}),
        ...(raw.sectionQuery !== undefined ? { sectionQuery: asOptionalString(raw.sectionQuery, 'sectionQuery', spec.usage, 200) } : {}),
        ...(raw.maxResults !== undefined ? { maxResults: Math.round(asFiniteNumber(raw.maxResults, 'maxResults', spec.usage, 1, 40)) } : {}),
        ...(raw.maxChars !== undefined ? { maxChars: Math.round(asFiniteNumber(raw.maxChars, 'maxChars', spec.usage, 500, 32_000)) } : {}),
      };
    case 'text_snapshot': {
      const scope = raw.scope;
      if (scope !== undefined && scope !== 'viewport' && scope !== 'document' && scope !== 'element') {
        fail(`Invalid "scope" (expected "viewport", "document", or "element"). Expected: ${spec.usage}`);
      }
      const cursor = asOptionalString(raw.cursor, 'cursor', spec.usage, 256);
      const snapshotId = asOptionalString(raw.snapshotId, 'snapshotId', spec.usage, 256);
      const ref = asOptionalElementRef(raw.ref, spec.usage);
      if (scope === 'element' && (!snapshotId || !ref)) {
        fail(`"scope: element" requires both "snapshotId" and "ref". Expected: ${spec.usage}`);
      }
      return {
        operation,
        ...(raw.tabId !== undefined ? { tabId: asOptionalTabId(raw.tabId, spec.usage) } : {}),
        ...(scope !== undefined ? { scope } : {}),
        ...(snapshotId !== undefined ? { snapshotId } : {}),
        ...(ref !== undefined ? { ref } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
        ...(raw.maxChars !== undefined ? { maxChars: Math.round(asFiniteNumber(raw.maxChars, 'maxChars', spec.usage, 500, 32_000)) } : {}),
      };
    }
    case 'elements_snapshot': {
      const scope = raw.scope;
      if (scope !== undefined && scope !== 'viewport' && scope !== 'document') {
        fail(`Invalid "scope" (expected "viewport" or "document"). Expected: ${spec.usage}`);
      }
      return {
        operation,
        ...(raw.tabId !== undefined ? { tabId: asOptionalTabId(raw.tabId, spec.usage) } : {}),
        ...(scope !== undefined ? { scope } : {}),
        ...(raw.role !== undefined ? { role: asNonEmptyString(raw.role, 'role', spec.usage, 64) } : {}),
        ...(raw.text !== undefined ? { text: asNonEmptyString(raw.text, 'text', spec.usage, 512) } : {}),
        ...(raw.cursor !== undefined ? { cursor: asNonEmptyString(raw.cursor, 'cursor', spec.usage, 256) } : {}),
        ...(raw.limit !== undefined ? { limit: Math.round(asFiniteNumber(raw.limit, 'limit', spec.usage, 1, 200)) } : {}),
        ...(raw.maxChars !== undefined ? { maxChars: Math.round(asFiniteNumber(raw.maxChars, 'maxChars', spec.usage, 500, 32_000)) } : {}),
      };
    }
    case 'visual_crop':
      return {
        operation,
        ...(raw.tabId !== undefined ? { tabId: asOptionalTabId(raw.tabId, spec.usage) } : {}),
        snapshotId: asNonEmptyString(raw.snapshotId, 'snapshotId', spec.usage, 256),
        x: asFiniteNumber(raw.x, 'x', spec.usage, 0),
        y: asFiniteNumber(raw.y, 'y', spec.usage, 0),
        width: asFiniteNumber(raw.width, 'width', spec.usage, 1),
        height: asFiniteNumber(raw.height, 'height', spec.usage, 1),
      };
    case 'wait_for': {
      const kind = raw.kind;
      if (kind !== 'text' && kind !== 'element' && kind !== 'url') {
        fail(`Missing or invalid "kind" (expected "text", "element", or "url"). Expected: ${spec.usage}`);
      }
      const timeoutMs = asOptionalFiniteNumber(raw.timeoutMs, 'timeoutMs', spec.usage, 100, 120_000);
      if (kind === 'text') {
        const text = asNonEmptyString(raw.text, 'text', spec.usage, 1024);
        const match = raw.match === undefined ? 'contains' : raw.match;
        if (match !== 'contains' && match !== 'exact') fail(`Invalid "match" (expected "contains" or "exact"). Expected: ${spec.usage}`);
        const state = raw.state === undefined ? 'present' : raw.state;
        if (state !== 'present' && state !== 'absent') fail(`Invalid "state" for kind="text" (expected "present" or "absent"). Expected: ${spec.usage}`);
        return {
          operation,
          ...(raw.tabId !== undefined ? { tabId: asOptionalTabId(raw.tabId, spec.usage) } : {}),
          kind,
          text,
          match,
          state,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        };
      }
      if (kind === 'url') {
        const url = asNonEmptyString(raw.url, 'url', spec.usage, 2048);
        const match = raw.match === undefined ? 'contains' : raw.match;
        if (match !== 'contains' && match !== 'exact') fail(`Invalid "match" (expected "contains" or "exact"). Expected: ${spec.usage}`);
        return {
          operation,
          ...(raw.tabId !== undefined ? { tabId: asOptionalTabId(raw.tabId, spec.usage) } : {}),
          kind,
          url,
          match,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        };
      }
      const role = asNonEmptyString(raw.role, 'role', spec.usage, 64);
      const state = raw.state === undefined ? 'visible' : raw.state;
      if (state !== 'visible' && state !== 'hidden' && state !== 'enabled') {
        fail(`Invalid "state" for kind="element" (expected "visible", "hidden", or "enabled"). Expected: ${spec.usage}`);
      }
      return {
        operation,
        ...(raw.tabId !== undefined ? { tabId: asOptionalTabId(raw.tabId, spec.usage) } : {}),
        kind,
        role,
        ...(raw.name !== undefined ? { name: asOptionalString(raw.name, 'name', spec.usage, 512) } : {}),
        ...(raw.exact !== undefined ? { exact: asOptionalBoolean(raw.exact, 'exact', spec.usage) } : {}),
        state,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      };
    }
    case 'element_click':
      return {
        operation,
        ...(raw.tabId !== undefined ? { tabId: asOptionalTabId(raw.tabId, spec.usage) } : {}),
        snapshotId: asNonEmptyString(raw.snapshotId, 'snapshotId', spec.usage, 256),
        ref: asElementRef(raw.ref, spec.usage),
        ...asOptionalMouse(raw, spec.usage),
      };
    case 'element_fill':
      if (typeof raw.value !== 'string') fail(`Missing or invalid "value" (expected string). Expected: ${spec.usage}`);
      if (raw.value.length > 32_000) fail(`"value" exceeds maximum length (32000 characters).`);
      return {
        operation,
        ...(raw.tabId !== undefined ? { tabId: asOptionalTabId(raw.tabId, spec.usage) } : {}),
        snapshotId: asNonEmptyString(raw.snapshotId, 'snapshotId', spec.usage, 256),
        ref: asElementRef(raw.ref, spec.usage),
        value: raw.value,
      };
    case 'element_type':
      if (typeof raw.text !== 'string') fail(`Missing or invalid "text" (expected string). Expected: ${spec.usage}`);
      if (raw.text.length > 32_000) fail(`"text" exceeds maximum length (32000 characters).`);
      return {
        operation,
        ...(raw.tabId !== undefined ? { tabId: asOptionalTabId(raw.tabId, spec.usage) } : {}),
        snapshotId: asNonEmptyString(raw.snapshotId, 'snapshotId', spec.usage, 256),
        ref: asElementRef(raw.ref, spec.usage),
        text: raw.text,
        ...(raw.replace !== undefined ? { replace: asOptionalBoolean(raw.replace, 'replace', spec.usage) } : {}),
      };
    case 'element_select': {
      const value = asOptionalString(raw.value, 'value', spec.usage, 1024);
      const label = asOptionalString(raw.label, 'label', spec.usage, 1024);
      if (value === undefined && label === undefined) {
        fail(`Provide "value" or "label" for "element_select". Expected: ${spec.usage}`);
      }
      return {
        operation,
        ...(raw.tabId !== undefined ? { tabId: asOptionalTabId(raw.tabId, spec.usage) } : {}),
        snapshotId: asNonEmptyString(raw.snapshotId, 'snapshotId', spec.usage, 256),
        ref: asElementRef(raw.ref, spec.usage),
        ...(value !== undefined ? { value } : {}),
        ...(label !== undefined ? { label } : {}),
      };
    }
    case 'element_set_checked':
      if (typeof raw.checked !== 'boolean') fail(`Missing or invalid "checked" (expected boolean). Expected: ${spec.usage}`);
      return {
        operation,
        ...(raw.tabId !== undefined ? { tabId: asOptionalTabId(raw.tabId, spec.usage) } : {}),
        snapshotId: asNonEmptyString(raw.snapshotId, 'snapshotId', spec.usage, 256),
        ref: asElementRef(raw.ref, spec.usage),
        checked: raw.checked,
      };
    case 'element_press_key':
      return {
        operation,
        ...(raw.tabId !== undefined ? { tabId: asOptionalTabId(raw.tabId, spec.usage) } : {}),
        snapshotId: asNonEmptyString(raw.snapshotId, 'snapshotId', spec.usage, 256),
        ref: asElementRef(raw.ref, spec.usage),
        keys: asKeys(raw.keys, spec.usage),
      };
    case 'element_scroll_into_view':
      return {
        operation,
        ...(raw.tabId !== undefined ? { tabId: asOptionalTabId(raw.tabId, spec.usage) } : {}),
        snapshotId: asNonEmptyString(raw.snapshotId, 'snapshotId', spec.usage, 256),
        ref: asElementRef(raw.ref, spec.usage),
      };
    case 'visual_click':
      return {
        operation,
        ...(raw.tabId !== undefined ? { tabId: asOptionalTabId(raw.tabId, spec.usage) } : {}),
        snapshotId: asNonEmptyString(raw.snapshotId, 'snapshotId', spec.usage, 256),
        x: asFiniteNumber(raw.x, 'x', spec.usage, 0),
        y: asFiniteNumber(raw.y, 'y', spec.usage, 0),
        ...asOptionalMouse(raw, spec.usage),
      };
    case 'visual_scroll':
      return {
        operation,
        ...(raw.tabId !== undefined ? { tabId: asOptionalTabId(raw.tabId, spec.usage) } : {}),
        ...(raw.snapshotId !== undefined ? { snapshotId: asNonEmptyString(raw.snapshotId, 'snapshotId', spec.usage, 256) } : {}),
        ...(raw.x !== undefined ? { x: asFiniteNumber(raw.x, 'x', spec.usage, 0) } : {}),
        ...(raw.y !== undefined ? { y: asFiniteNumber(raw.y, 'y', spec.usage, 0) } : {}),
        ...(raw.deltaX !== undefined ? { deltaX: asFiniteNumber(raw.deltaX, 'deltaX', spec.usage, -50_000, 50_000) } : {}),
        deltaY: asFiniteNumber(raw.deltaY, 'deltaY', spec.usage, -50_000, 50_000),
      };
    case 'visual_type':
      if (typeof raw.text !== 'string') fail(`Missing or invalid "text" (expected string). Expected: ${spec.usage}`);
      if (raw.text.length > 32_000) fail(`"text" exceeds maximum length (32000 characters).`);
      return {
        operation,
        ...(raw.tabId !== undefined ? { tabId: asOptionalTabId(raw.tabId, spec.usage) } : {}),
        text: raw.text,
        ...(raw.replace !== undefined ? { replace: asOptionalBoolean(raw.replace, 'replace', spec.usage) } : {}),
      };
    case 'visual_press_key':
      return {
        operation,
        ...(raw.tabId !== undefined ? { tabId: asOptionalTabId(raw.tabId, spec.usage) } : {}),
        keys: asKeys(raw.keys, spec.usage),
      };
    case 'dialog_respond':
      if (typeof raw.accept !== 'boolean') fail(`Missing or invalid "accept" (expected boolean). Expected: ${spec.usage}`);
      return {
        operation,
        dialogId: asNonEmptyString(raw.dialogId, 'dialogId', spec.usage, 160),
        accept: raw.accept,
        ...(raw.text !== undefined ? { text: asOptionalString(raw.text, 'text', spec.usage, 8192) } : {}),
      };
  }
}

export function activityKeyForOperation(request: BrowserOperationRequest): BrowserActivityKey {
  switch (request.operation) {
    case 'navigate':
    case 'create_tab':
      return 'navigating';
    case 'go_back':
    case 'go_forward':
    case 'reload':
    case 'wait_for_load':
      return 'loading';
    case 'academic_snapshot':
    case 'text_snapshot':
    case 'elements_snapshot':
    case 'visual_snapshot':
    case 'visual_crop':
      return 'reading';
    case 'wait_for':
      return 'waiting';
    case 'element_click':
    case 'visual_click':
      return 'clicking';
    case 'element_fill':
    case 'element_type':
    case 'visual_type':
      return 'typing';
    case 'element_select':
    case 'element_set_checked':
      return 'updating_form';
    case 'element_press_key':
    case 'visual_press_key':
      return 'pressing_keys';
    case 'element_scroll_into_view':
    case 'visual_scroll':
      return 'scrolling';
    case 'dialog_get':
    case 'dialog_respond':
      return 'handling_dialog';
    default:
      return 'browsing';
  }
}
