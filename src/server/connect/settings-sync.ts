import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { PRESET_QUICK_NOTES, QUICK_NOTE_LIMIT, validateQuickNotes, type ConnectSettingsSyncScopes, type ConnectSettingsSyncState, type QuickNote } from '../../shared.ts';
import type { ActivityEventKind, ActivityEventRow } from '../activity.ts';
import type { Store } from '../store.ts';
import type { Memory } from '../memory.ts';
import { CHATGPT_PRO_ENABLED } from '../manual-agent.ts';
import { SkillLibrary } from '../skill-library.ts';
import { parseSkill, SKILL_NAME } from '../skills.ts';

export const SYNCED_CLIENT_PREFERENCE_KEYS = [
  'papilot:language',
  'papilot:send-key',
  'papilot:follow-up-behavior',
  'papilot:theme',
  'papilot:appearance',
  'papilot:custom-themes',
  'papilot:editor-font-size',
  'papilot:notifications',
  'papilot:review:references',
  'papilot:advanced-git',
  'papilot:commit-message-language',
  'papilot:commit-message-agent',
  'papilot:conflict-resolution-agent',
  'papilot:note-sort',
  'papilot:agent',
] as const;

export const SYNCED_CLIENT_SHORTCUT_KEYS = [
  'papilot:review:shortcuts',
  'papilot:review:shortcut-bindings',
] as const;

export const SYNCED_SERVER_PREFERENCE_KEYS = [
  'indirect-changes',
  'precompile-background',
  'note-alternatives',
  'note-alternative-range',
  'memory-learning',
  'memory-language',
  'quick-model',
  'agents-off',
  'hidden-models',
  'favorite-models',
  'collaboration',
  'collaboration-settings',
  CHATGPT_PRO_ENABLED,
  'chatgpt-pro-auto-sync-github',
  'chatgpt-pro-executor',
] as const;

const CLIENT_PREFERENCE_SET = new Set<string>(SYNCED_CLIENT_PREFERENCE_KEYS);
const CLIENT_SHORTCUT_SET = new Set<string>(SYNCED_CLIENT_SHORTCUT_KEYS);
const SERVER_PREFERENCE_SET = new Set<string>(SYNCED_SERVER_PREFERENCE_KEYS);

const MAX_CLIENT_VALUE_BYTES = 32 * 1024;
const MAX_MEMORY_BYTES = 128 * 1024;
const MAX_SKILL_COUNT = 64;
const MAX_SKILLS_TOTAL_BYTES = 256 * 1024;
const ACTIVITY_SYNC_BATCH_SIZE = 500;

const VALID_ACTIVITY_KINDS = new Set<ActivityEventKind>([
  'task_started',
  'agent_turn',
  'token_usage',
  'review_decision',
  'annotation_created',
  'annotations_sent',
  'task_delivered',
  'git_commit',
]);

interface RelayActivityEventWire {
  seq: number;
  key: string;
  at: number;
  kind: string;
  projectId: string | null;
  projectName: string | null;
  taskId: string | null;
  agent: string | null;
  model: string | null;
  undoneAt: number | null;
  data: Record<string, unknown>;
  sourceDevice: string | null;
  updatedAt: string;
}

interface RelayActivityPullResponse {
  events: RelayActivityEventWire[];
  nextSeq: number;
  hasMore: boolean;
  totalCount: number;
}

export interface CloudSettingsSyncPayload {
  schemaVersion: 1;
  preferences?: {
    client: Record<string, string | null>;
    server: Record<string, unknown>;
  };
  shortcuts?: {
    client: Record<string, string | null>;
  };
  quickNotes?: unknown;
  memory?: string;
  skills?: Record<string, string>;
}

type SnapshotScopeKey = 'preferences' | 'shortcuts' | 'quickNotes' | 'memory' | 'skills';

const SNAPSHOT_SCOPE_KEYS: readonly SnapshotScopeKey[] = [
  'preferences',
  'shortcuts',
  'quickNotes',
  'memory',
  'skills',
];

interface PendingSkillRemoval {
  id: string;
  contentHash: string;
  kind: 'remove' | 'overwrite' | 'ambiguous';
}

function skillContentHash(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

interface MemoryToken {
  lines: string[];
  key: string;
  isFence: boolean;
  isStandardHeader: boolean;
  headingId: string | null;
  headingStack: readonly string[];
  hadLeadingBlank: boolean;
  hadTrailingBlank: boolean;
}

interface TokenEdit {
  /** Half-open span [bStart, bEnd) in base tokens; bStart === bEnd is a pure insertion. */
  bStart: number;
  bEnd: number;
  tokens: MemoryToken[];
}

const MEMORY_STANDARD_HEADER = '# Papilot memory';
const MEMORY_BULLET_RE = /^ {0,3}[-*+][ \t]+/;
const MEMORY_ATX_HEADING_RE = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;

function splitMemoryLines(text: string): string[] {
  return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n');
}

/**
 * Tokenizes a Markdown memory document into atomic units:
 * - Fenced code blocks (` ``` ` / ` ~~~ `) stay intact as single atomic tokens so lines inside
 *   fences never match ordinary rules.
 * - A leading `# Papilot memory` header (exact title, optional trailing spaces/hashes) is
 *   normalized to a canonical key so whitespace/BOM variants align cleanly.
 * - ATX headings establish section context so identical lines under different headings never
 *   collapse across sections.
 * - Ordinary lines retain exact leading indentation while ignoring trailing horizontal whitespace.
 */
function tokenizeMemoryUnits(text: string): MemoryToken[] {
  if (!text.trim()) return [];
  const lines = splitMemoryLines(text);
  const tokens: MemoryToken[] = [];
  const headingStack: Array<{ level: number; id: string }> = [];
  let sawBlank = false;
  let i = 0;
  while (i < lines.length) {
    const raw = lines[i]!;
    if (raw.trim() === '') {
      if (tokens.length > 0) {
        sawBlank = true;
        tokens[tokens.length - 1]!.hadTrailingBlank = true;
      }
      i++;
      continue;
    }
    const backtickFence = /^( {0,3})(`{3,})[^`]*$/.exec(raw);
    const tildeFence = !backtickFence ? /^( {0,3})(~{3,})/.exec(raw) : null;
    const fenceTokens = backtickFence ? backtickFence[2]! : tildeFence ? tildeFence[2]! : null;
    if (fenceTokens) {
      const fenceChar = fenceTokens[0]!;
      const fenceLen = fenceTokens.length;
      const blockLines: string[] = [raw];
      i++;
      const closeRe = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
      while (i < lines.length) {
        const line = lines[i]!;
        blockLines.push(line);
        i++;
        if (closeRe.test(line)) break;
      }
      const ctx = headingStack.map(h => h.id);
      tokens.push({
        lines: blockLines,
        key: `F:${JSON.stringify(ctx)}:${blockLines.map(l => l.trimEnd()).join('\n')}`,
        isFence: true,
        isStandardHeader: false,
        headingId: null,
        headingStack: ctx,
        hadLeadingBlank: sawBlank,
        hadTrailingBlank: false,
      });
      sawBlank = false;
      continue;
    }
    const isStandardHeader =
      tokens.length === 0
      && /^ {0,3}#[ \t]+Papilot memory(?:[ \t]+#+)?[ \t]*$/.test(raw);
    if (isStandardHeader) {
      tokens.push({
        lines: [raw],
        key: `H:${MEMORY_STANDARD_HEADER}`,
        isFence: false,
        isStandardHeader: true,
        headingId: null,
        headingStack: [],
        hadLeadingBlank: sawBlank,
        hadTrailingBlank: false,
      });
      sawBlank = false;
      i++;
      continue;
    }
    const headingMatch = MEMORY_ATX_HEADING_RE.exec(raw);
    if (headingMatch && headingMatch[2]!.trim().length > 0) {
      const level = headingMatch[1]!.length;
      const title = headingMatch[2]!.trim();
      while (headingStack.length > 0 && headingStack[headingStack.length - 1]!.level >= level) {
        headingStack.pop();
      }
      const parentCtx = headingStack.map(h => h.id);
      const parentId = headingStack.length > 0 ? headingStack[headingStack.length - 1]!.id : '';
      const id = parentId ? `${parentId}\0${level}:${title}` : `${level}:${title}`;
      headingStack.push({ level, id });
      tokens.push({
        lines: [raw],
        key: `H:${JSON.stringify(parentCtx)}:${id}`,
        isFence: false,
        isStandardHeader: false,
        headingId: id,
        headingStack: parentCtx,
        hadLeadingBlank: sawBlank,
        hadTrailingBlank: false,
      });
      sawBlank = false;
      i++;
      continue;
    }
    const ctx = headingStack.map(h => h.id);
    tokens.push({
      lines: [raw],
      key: `L:${JSON.stringify(ctx)}:${raw.trimEnd()}`,
      isFence: false,
      isStandardHeader: false,
      headingId: null,
      headingStack: ctx,
      hadLeadingBlank: sawBlank,
      hadTrailingBlank: false,
    });
    sawBlank = false;
    i++;
  }
  return tokens;
}

function renderMemoryTokens(tokens: readonly MemoryToken[], trailingNewline: boolean): string {
  if (tokens.length === 0) return '';
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (i > 0) {
      const prev = tokens[i - 1]!;
      if ((prev.hadTrailingBlank || tok.hadLeadingBlank || prev.isFence || tok.isFence) && out[out.length - 1] !== '') {
        out.push('');
      }
    }
    if (tok.isStandardHeader) {
      out.push(MEMORY_STANDARD_HEADER);
    } else {
      out.push(...tok.lines);
    }
  }
  return out.join('\n') + (trailingNewline ? '\n' : '');
}

function computeGreedyLcsPairs(
  a: readonly string[],
  b: readonly string[],
  aOffset: number,
  bOffset: number,
): Array<{ l: number; r: number }> {
  const positions = new Map<string, number[]>();
  for (let j = 0; j < b.length; j++) {
    const key = b[j]!;
    let list = positions.get(key);
    if (!list) {
      list = [];
      positions.set(key, list);
    }
    list.push(j);
  }
  const nextPtr = new Map<string, number>();
  const pairs: Array<{ l: number; r: number }> = [];
  let rCursor = 0;
  for (let i = 0; i < a.length && rCursor < b.length; i++) {
    const key = a[i]!;
    const list = positions.get(key);
    if (!list) continue;
    let ptr = nextPtr.get(key) ?? 0;
    while (ptr < list.length && list[ptr]! < rCursor) ptr++;
    if (ptr < list.length) {
      const matchIdx = list[ptr]!;
      pairs.push({ l: aOffset + i, r: bOffset + matchIdx });
      rCursor = matchIdx + 1;
      ptr++;
    }
    nextPtr.set(key, ptr);
  }
  return pairs;
}

function computePatienceUniqueAnchors(
  a: readonly string[],
  b: readonly string[],
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number,
): Array<{ l: number; r: number }> {
  const aPos = new Map<string, number>();
  for (let i = aStart; i < aEnd; i++) {
    const key = a[i]!;
    aPos.set(key, aPos.has(key) ? -1 : i);
  }
  const bPos = new Map<string, number>();
  for (let j = bStart; j < bEnd; j++) {
    const key = b[j]!;
    if ((aPos.get(key) ?? -1) < 0) continue;
    bPos.set(key, bPos.has(key) ? -1 : j);
  }
  const candidates: Array<{ l: number; r: number }> = [];
  for (let i = aStart; i < aEnd; i++) {
    const key = a[i]!;
    const ai = aPos.get(key);
    if (ai !== i) continue;
    const bj = bPos.get(key);
    if (bj !== undefined && bj >= 0) {
      candidates.push({ l: ai, r: bj });
    }
  }
  if (candidates.length === 0) return [];
  // O(u log u) Longest Increasing Subsequence over r indices.
  const tails: number[] = [];
  const prev = new Int32Array(candidates.length).fill(-1);
  for (let idx = 0; idx < candidates.length; idx++) {
    const rVal = candidates[idx]!.r;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (candidates[tails[mid]!]!.r < rVal) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    if (lo > 0) prev[idx] = tails[lo - 1]!;
    tails[lo] = idx;
  }
  const anchors: Array<{ l: number; r: number }> = [];
  for (let cur = tails[tails.length - 1]!; cur >= 0; cur = prev[cur]!) {
    anchors.push(candidates[cur]!);
  }
  anchors.reverse();
  return anchors;
}

function computeMyersLcsPairs(
  a: readonly string[],
  b: readonly string[],
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number,
  maxD = 1500,
): Array<{ l: number; r: number }> | null {
  const m = aEnd - aStart;
  const n = bEnd - bStart;
  const limit = Math.min(m + n, maxD);
  const offset = limit;
  const v = new Int32Array(2 * limit + 1);
  const trace: Int32Array[] = [];
  let finalD = -1;

  for (let d = 0; d <= limit; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) {
        x = v[offset + k + 1]!;
      } else {
        x = v[offset + k - 1]! + 1;
      }
      let y = x - k;
      while (x < m && y < n && a[aStart + x] === b[bStart + y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= m && y >= n) {
        finalD = d;
        break;
      }
    }
    trace.push(v.slice(offset - d, offset + d + 1));
    if (finalD >= 0) break;
  }

  if (finalD < 0) return null;
  const pairs: Array<{ l: number; r: number }> = [];
  let x = m;
  let y = n;
  for (let d = finalD; d > 0; d--) {
    const prevV = trace[d - 1]!;
    const k = x - y;
    const prevK =
      k === -d || (k !== d && prevV[(k - 1) + (d - 1)]! < prevV[(k + 1) + (d - 1)]!)
        ? k + 1
        : k - 1;
    const prevX = prevV[prevK + (d - 1)]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
      pairs.push({ l: aStart + x, r: bStart + y });
    }
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    x--;
    y--;
    pairs.push({ l: aStart + x, r: bStart + y });
  }
  pairs.reverse();
  return pairs;
}

function computeLineLcsPairsRange(
  a: readonly string[],
  b: readonly string[],
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number,
): Array<{ l: number; r: number }> {
  const prefixPairs: Array<{ l: number; r: number }> = [];
  while (aStart < aEnd && bStart < bEnd && a[aStart] === b[bStart]) {
    prefixPairs.push({ l: aStart, r: bStart });
    aStart++;
    bStart++;
  }
  const suffixPairs: Array<{ l: number; r: number }> = [];
  while (aStart < aEnd && bStart < bEnd && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd--;
    bEnd--;
    suffixPairs.push({ l: aEnd, r: bEnd });
  }
  suffixPairs.reverse();
  const m = aEnd - aStart;
  const n = bEnd - bStart;
  if (m === 0 || n === 0) {
    return [...prefixPairs, ...suffixPairs];
  }
  let middlePairs: Array<{ l: number; r: number }>;
  if (m * n <= 250_000) {
    const dp = new Int32Array((m + 1) * (n + 1));
    const stride = n + 1;
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (a[aStart + i] === b[bStart + j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)]! + 1;
        } else {
          const down = dp[(i + 1) * stride + j]!;
          const right = dp[i * stride + (j + 1)]!;
          dp[i * stride + j] = down >= right ? down : right;
        }
      }
    }
    middlePairs = [];
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (a[aStart + i] === b[bStart + j]) {
        middlePairs.push({ l: aStart + i, r: bStart + j });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!) {
        i++;
      } else {
        j++;
      }
    }
  } else {
    // Myers O((m+n)D) finds exact LCS even for large documents with repeated lines;
    // fall back to Patience unique-anchor decomposition only when edit distance exceeds the cap.
    const myers = computeMyersLcsPairs(a, b, aStart, aEnd, bStart, bEnd);
    if (myers) {
      middlePairs = myers;
    } else {
      const anchors = computePatienceUniqueAnchors(a, b, aStart, aEnd, bStart, bEnd);
      if (anchors.length === 0) {
        middlePairs = computeGreedyLcsPairs(a.slice(aStart, aEnd), b.slice(bStart, bEnd), aStart, bStart);
      } else {
        middlePairs = [];
        let prevA = aStart;
        let prevB = bStart;
        for (const anchor of anchors) {
          if (prevA < anchor.l && prevB < anchor.r) {
            middlePairs.push(...computeLineLcsPairsRange(a, b, prevA, anchor.l, prevB, anchor.r));
          }
          middlePairs.push(anchor);
          prevA = anchor.l + 1;
          prevB = anchor.r + 1;
        }
        if (prevA < aEnd && prevB < bEnd) {
          middlePairs.push(...computeLineLcsPairsRange(a, b, prevA, aEnd, prevB, bEnd));
        }
      }
    }
  }
  return [...prefixPairs, ...middlePairs, ...suffixPairs];
}

function computeLineLcsPairs(a: readonly string[], b: readonly string[]): Array<{ l: number; r: number }> {
  if (a.length === 0 || b.length === 0) return [];
  return computeLineLcsPairsRange(a, b, 0, a.length, 0, b.length);
}

function effectiveHeadingStackAfter(tok: MemoryToken | undefined): readonly string[] {
  if (!tok) return [];
  return tok.headingId ? [...tok.headingStack, tok.headingId] : tok.headingStack;
}

function commonHeadingPrefixLength(a: readonly string[], b: readonly string[]): number {
  const len = Math.min(a.length, b.length);
  let i = 0;
  while (i < len && a[i] === b[i]) i++;
  return i;
}

function bucketTokensByInheritedDepth(
  slice: readonly MemoryToken[],
  inherited: readonly string[],
): Map<number, MemoryToken[]> {
  const buckets = new Map<number, MemoryToken[]>();
  const maxPriority = inherited.length + 1;
  let curPriority = maxPriority;
  for (const tok of slice) {
    const prefix = commonHeadingPrefixLength(tok.headingStack, inherited);
    const rawPriority =
      tok.headingId === null && prefix === inherited.length && tok.headingStack.length === inherited.length
        ? maxPriority
        : prefix;
    curPriority = Math.min(curPriority, rawPriority);
    let list = buckets.get(curPriority);
    if (!list) {
      list = [];
      buckets.set(curPriority, list);
    }
    list.push(tok);
  }
  return buckets;
}

function mergeBlankFlags(lTok: MemoryToken, rTok: MemoryToken): MemoryToken {
  const hadLeadingBlank = lTok.hadLeadingBlank || rTok.hadLeadingBlank;
  const hadTrailingBlank = lTok.hadTrailingBlank || rTok.hadTrailingBlank;
  return hadLeadingBlank === lTok.hadLeadingBlank && hadTrailingBlank === lTok.hadTrailingBlank
    ? lTok
    : { ...lTok, hadLeadingBlank, hadTrailingBlank };
}

function hasCommonMemoryToken(a: string, b: string): boolean {
  const aUnits = tokenizeMemoryUnits(a);
  const bUnits = tokenizeMemoryUnits(b);
  if (aUnits.length === 0 || bUnits.length === 0) return false;
  const bSet = new Set(bUnits.map(u => u.key));
  return aUnits.some(u => bSet.has(u.key));
}

function mergeAlignedTokenRuns(
  localRun: readonly MemoryToken[],
  remoteRun: readonly MemoryToken[],
  separateDisjointBlocks = false,
  inheritedStack: readonly string[] = [],
): MemoryToken[] {
  if (remoteRun.length === 0) return [...localRun];
  if (localRun.length === 0) return [...remoteRun];
  // Keep any leading `# Papilot memory` document header at the very top regardless of
  // whether the bodies overlap partially or are completely disjoint.
  const localHasHeader = Boolean(localRun[0]?.isStandardHeader);
  const remoteHasHeader = Boolean(remoteRun[0]?.isStandardHeader);
  if (localHasHeader !== remoteHasHeader) {
    const headerTok = remoteHasHeader ? remoteRun[0]! : localRun[0]!;
    const localBody = localHasHeader ? localRun.slice(1) : localRun;
    const remoteBody = remoteHasHeader ? remoteRun.slice(1) : remoteRun;
    const mergedBody = mergeAlignedTokenRuns(localBody, remoteBody, separateDisjointBlocks, inheritedStack);
    if (mergedBody.length === 0) return [headerTok];
    const firstBody = mergedBody[0]!.hadLeadingBlank
      ? mergedBody[0]!
      : { ...mergedBody[0]!, hadLeadingBlank: true };
    return [headerTok, firstBody, ...mergedBody.slice(1)];
  }
  const pairs = computeLineLcsPairs(
    localRun.map(t => t.key),
    remoteRun.map(t => t.key),
  );
  if (pairs.length === 0 && separateDisjointBlocks) {
    // Structural ordering for disjoint initial merges: emit unheaded/global rules before
    // headed sections so global local rules never move under remote headings, and preserve
    // blank-line separation between disjoint blocks.
    const appendSeparated = (target: MemoryToken[], block: readonly MemoryToken[]) => {
      if (block.length === 0) return;
      if (target.length === 0) {
        target.push(...block);
        return;
      }
      const prev = target[target.length - 1]!;
      const next = block[0]!;
      const lastPrevLine = prev.lines[prev.lines.length - 1] ?? '';
      const firstNextLine = next.lines[0] ?? '';
      const bothBullets = !prev.isStandardHeader && !next.headingId && MEMORY_BULLET_RE.test(lastPrevLine) && MEMORY_BULLET_RE.test(firstNextLine);
      target.push(bothBullets ? next : { ...next, hadLeadingBlank: true }, ...block.slice(1));
    };
    const rHeadingIdx = remoteRun.findIndex(t => t.headingId !== null);
    const lHeadingIdx = localRun.findIndex(t => t.headingId !== null);
    const remoteGlobal = rHeadingIdx < 0 ? remoteRun : remoteRun.slice(0, rHeadingIdx);
    const remoteSections = rHeadingIdx < 0 ? [] : remoteRun.slice(rHeadingIdx);
    const localGlobal = lHeadingIdx < 0 ? localRun : localRun.slice(0, lHeadingIdx);
    const localSections = lHeadingIdx < 0 ? [] : localRun.slice(lHeadingIdx);
    const merged: MemoryToken[] = [];
    appendSeparated(merged, remoteGlobal);
    appendSeparated(merged, localGlobal);
    appendSeparated(merged, remoteSections);
    appendSeparated(merged, localSections);
    return merged;
  }
  const out: MemoryToken[] = [];
  let currentInherited = inheritedStack;
  for (let k = 0; k <= pairs.length; k++) {
    const lFrom = k === 0 ? 0 : pairs[k - 1]!.l + 1;
    const lTo = k === pairs.length ? localRun.length : pairs[k]!.l;
    const rFrom = k === 0 ? 0 : pairs[k - 1]!.r + 1;
    const rTo = k === pairs.length ? remoteRun.length : pairs[k]!.r;
    const lSlice = localRun.slice(lFrom, lTo);
    const rSlice = remoteRun.slice(rFrom, rTo);
    if (lSlice.length > 0 && rSlice.length > 0) {
      // Emit continuations of the inherited heading context before new headings/sections so
      // concurrent insertions never move peer rules under an unrelated new heading.
      const lBuckets = bucketTokensByInheritedDepth(lSlice, currentInherited);
      const rBuckets = bucketTokensByInheritedDepth(rSlice, currentInherited);
      for (let prio = currentInherited.length + 1; prio >= 0; prio--) {
        const lChunk = lBuckets.get(prio);
        if (lChunk) out.push(...lChunk);
        const rChunk = rBuckets.get(prio);
        if (rChunk) out.push(...rChunk);
      }
    } else {
      out.push(...lSlice, ...rSlice);
    }
    if (k < pairs.length) {
      const mergedTok = mergeBlankFlags(localRun[pairs[k]!.l]!, remoteRun[pairs[k]!.r]!);
      out.push(mergedTok);
      currentInherited = effectiveHeadingStackAfter(mergedTok);
    }
  }
  return out;
}

function diffBaseToSide(base: readonly MemoryToken[], side: readonly MemoryToken[]): TokenEdit[] {
  const pairs = computeLineLcsPairs(base.map(t => t.key), side.map(t => t.key));
  const edits: TokenEdit[] = [];
  let bi = 0;
  let si = 0;
  for (const p of pairs) {
    if (bi < p.l || si < p.r) {
      edits.push({ bStart: bi, bEnd: p.l, tokens: side.slice(si, p.r) });
    }
    bi = p.l + 1;
    si = p.r + 1;
  }
  if (bi < base.length || si < side.length) {
    edits.push({ bStart: bi, bEnd: base.length, tokens: side.slice(si) });
  }
  return edits;
}

function insertionDependsOnRemovedHeading(
  ins: TokenEdit,
  span: TokenEdit,
  baseUnits: readonly MemoryToken[],
): boolean {
  if (ins.bStart !== span.bEnd || ins.tokens.length === 0) return false;
  const keptHeadings = new Set<string>();
  for (const tok of span.tokens) {
    if (tok.headingId) keptHeadings.add(tok.headingId);
  }
  const removedHeadings = new Set<string>();
  for (let i = span.bStart; i < span.bEnd; i++) {
    const h = baseUnits[i]?.headingId;
    if (h && !keptHeadings.has(h)) removedHeadings.add(h);
  }
  if (removedHeadings.size === 0) return false;
  return ins.tokens.some(tok => tok.headingStack.some(h => removedHeadings.has(h)));
}

function boundaryInsertionSharesToken(ins: TokenEdit, span: TokenEdit): boolean {
  if ((ins.bStart !== span.bStart && ins.bStart !== span.bEnd) || ins.tokens.length === 0 || span.tokens.length === 0) {
    return false;
  }
  const spanKeys = new Set(span.tokens.map(t => t.key));
  return ins.tokens.some(t => spanKeys.has(t.key));
}

function editsOverlap(a: TokenEdit, b: TokenEdit, baseUnits: readonly MemoryToken[]): boolean {
  const aInsert = a.bStart === a.bEnd;
  const bInsert = b.bStart === b.bEnd;
  if (aInsert && bInsert) return a.bStart === b.bStart;
  if (aInsert) {
    return (
      (b.bStart < a.bStart && a.bStart < b.bEnd)
      || insertionDependsOnRemovedHeading(a, b, baseUnits)
      || boundaryInsertionSharesToken(a, b)
    );
  }
  if (bInsert) {
    return (
      (a.bStart < b.bStart && b.bStart < a.bEnd)
      || insertionDependsOnRemovedHeading(b, a, baseUnits)
      || boundaryInsertionSharesToken(b, a)
    );
  }
  return Math.max(a.bStart, b.bStart) < Math.min(a.bEnd, b.bEnd);
}

interface TaggedClusterToken {
  token: MemoryToken | null;
  source: 'base' | 'replace' | 'insert' | 'boundary-insert' | 'delete';
}

function reconstructClusterSide(
  baseUnits: readonly MemoryToken[],
  cStart: number,
  cEnd: number,
  edits: readonly TokenEdit[],
): TaggedClusterToken[] {
  const out: TaggedClusterToken[] = [];
  let cur = cStart;
  for (const edit of edits) {
    while (cur < edit.bStart) {
      out.push({ token: baseUnits[cur]!, source: 'base' });
      cur++;
    }
    if (edit.bStart < edit.bEnd && edit.tokens.length === 0) {
      // Preserve explicit deletion provenance so untouched base neighbors cannot mask a deletion.
      out.push({ token: null, source: 'delete' });
    } else {
      const source: 'replace' | 'insert' | 'boundary-insert' =
        edit.bStart === edit.bEnd
          ? (edit.bStart === cStart || edit.bStart === cEnd ? 'boundary-insert' : 'insert')
          : 'replace';
      for (const token of edit.tokens) {
        out.push({ token, source });
      }
    }
    cur = edit.bEnd;
  }
  while (cur < cEnd) {
    out.push({ token: baseUnits[cur]!, source: 'base' });
    cur++;
  }
  return out;
}

function resolveConflictCluster(
  baseUnits: readonly MemoryToken[],
  cStart: number,
  cEnd: number,
  lCluster: readonly TaggedClusterToken[],
  rCluster: readonly TaggedClusterToken[],
  outerInherited: readonly string[],
): MemoryToken[] {
  const keptLocalHeadings = new Set<string>();
  for (const item of lCluster) {
    if (item.token?.headingId) keptLocalHeadings.add(item.token.headingId);
  }
  const removedHeadings = new Set<string>();
  for (let i = cStart; i < cEnd; i++) {
    const h = baseUnits[i]?.headingId;
    if (h && !keptLocalHeadings.has(h)) removedHeadings.add(h);
  }
  const pairs = computeLineLcsPairs(
    lCluster.map((x, idx) => x.token ? x.token.key : `__DEL_L_${idx}__`),
    rCluster.map((x, idx) => x.token ? x.token.key : `__DEL_R_${idx}__`),
  );
  const localInsertsRequireDroppedBaseHeading = (
    lGap: readonly TaggedClusterToken[],
    rKeep: readonly MemoryToken[],
  ): boolean => {
    const rKeptHeadings = new Set<string>();
    for (const tok of rKeep) {
      if (tok.headingId) rKeptHeadings.add(tok.headingId);
    }
    const droppedBaseHeadings = new Set<string>();
    for (const item of lGap) {
      if (item.source === 'base' && item.token?.headingId && !rKeptHeadings.has(item.token.headingId)) {
        droppedBaseHeadings.add(item.token.headingId);
      }
    }
    if (droppedBaseHeadings.size === 0) return false;
    return lGap.some(
      item =>
        item.token !== null
        && item.source !== 'base'
        && item.token.headingStack.some(h => droppedBaseHeadings.has(h)),
    );
  };
  const out: MemoryToken[] = [];
  for (let k = 0; k <= pairs.length; k++) {
    const lFrom = k === 0 ? 0 : pairs[k - 1]!.l + 1;
    const lTo = k === pairs.length ? lCluster.length : pairs[k]!.l;
    const rFrom = k === 0 ? 0 : pairs[k - 1]!.r + 1;
    const rTo = k === pairs.length ? rCluster.length : pairs[k]!.r;
    const lGap = lCluster.slice(lFrom, lTo);
    const rGap = rCluster.slice(rFrom, rTo);
    if (lGap.length === 0 && rGap.length > 0) {
      // Local neither edited nor deleted anything in this sub-gap (explicit deletions leave a
      // `'delete'` marker in `lGap`). Keep non-base remote tokens (agreed-replacement additions
      // and independent sibling insertions) unless they depend on a heading deleted by local.
      for (const item of rGap) {
        if (
          item.token !== null
          && item.source !== 'base'
          && !item.token.headingStack.some(h => removedHeadings.has(h))
        ) {
          out.push(item.token);
        }
      }
    } else if (rGap.length === 0 && lGap.length > 0) {
      const localTouchedBase = lGap.some(x => x.source === 'replace' || x.source === 'delete');
      if (!localTouchedBase && !localInsertsRequireDroppedBaseHeading(lGap, [])) {
        // Remote deleted untouched `'base'` tokens in this sub-gap: honor remote's deletion
        // while still keeping local's independent pure insertions.
        for (const item of lGap) {
          if (item.token && item.source !== 'base') out.push(item.token);
        }
      } else {
        for (const item of lGap) {
          if (item.token) out.push(item.token);
        }
      }
    } else if (lGap.length > 0 && rGap.length > 0) {
      const localTouchedBase = lGap.some(x => x.source === 'replace' || x.source === 'delete');
      const rKeep = rGap.flatMap(x =>
        x.token
        && x.source !== 'base'
        && !x.token.headingStack.some(h => removedHeadings.has(h))
          ? [x.token]
          : [],
      );
      if (!localTouchedBase && !localInsertsRequireDroppedBaseHeading(lGap, rKeep)) {
        // Local neither edited nor deleted any base token in this sub-gap (it only holds
        // untouched `'base'` tokens and/or pure insertions that do not depend on a base heading
        // deleted by remote). Adopt remote's non-base changes while keeping local's pure
        // insertions in positional and heading-aware order around the base span.
        const firstBaseIdx = lGap.findIndex(x => x.source === 'base');
        const lLeading = (firstBaseIdx < 0 ? lGap : lGap.slice(0, firstBaseIdx))
          .flatMap(x => x.token && x.source !== 'base' ? [x.token] : []);
        const lTrailing = (firstBaseIdx < 0 ? [] : lGap.slice(firstBaseIdx + 1))
          .flatMap(x => x.token && x.source !== 'base' ? [x.token] : []);
        const inherited = out.length > 0
          ? effectiveHeadingStackAfter(out[out.length - 1])
          : outerInherited;
        if (lLeading.length > 0 && rKeep.length > 0 && lLeading.some(t => t.headingId !== null)) {
          emitOrderedByInheritedDepth(out, lLeading, rKeep, inherited);
          out.push(...lTrailing);
        } else if (rKeep.length > 0 && lTrailing.length > 0 && rKeep.some(t => t.headingId !== null)) {
          out.push(...lLeading);
          emitOrderedByInheritedDepth(out, rKeep, lTrailing, inherited);
        } else {
          out.push(...lLeading, ...rKeep, ...lTrailing);
        }
      } else {
        for (const item of lGap) {
          if (item.token) out.push(item.token);
        }
        for (const item of rGap) {
          if (
            item.token
            && item.source === 'boundary-insert'
            && !item.token.headingStack.some(h => removedHeadings.has(h))
          ) {
            out.push(item.token);
          }
        }
      }
    }
    if (k < pairs.length) {
      out.push(mergeBlankFlags(lCluster[pairs[k]!.l]!.token!, rCluster[pairs[k]!.r]!.token!));
    }
  }
  return out;
}

function emitOrderedByInheritedDepth(
  out: MemoryToken[],
  firstTokens: readonly MemoryToken[],
  secondTokens: readonly MemoryToken[],
  inherited: readonly string[],
): void {
  const firstBuckets = bucketTokensByInheritedDepth(firstTokens, inherited);
  const secondBuckets = bucketTokensByInheritedDepth(secondTokens, inherited);
  for (let prio = inherited.length + 1; prio >= 0; prio--) {
    const firstChunk = firstBuckets.get(prio);
    if (firstChunk) out.push(...firstChunk);
    const secondChunk = secondBuckets.get(prio);
    if (secondChunk) out.push(...secondChunk);
  }
}

/**
 * Stateless, fence-atomic 3-way diff3 merge for personal memory:
 * - Preserves non-overlapping edits, additions, and deletions from both devices.
 * - Aligns pure concurrent insertions at the same offset via LCS while preserving Markdown
 *   heading ownership (deduplicating identical rules so concurrent `Memory.add()` calls and
 *   lost-POST replays are idempotent).
 * - Resolves conflicting edits to the same base region deterministically (local wins) while
 *   preserving agreed tokens and non-conflicting sub-regions inside merged clusters.
 */
function mergeMemoryThreeWay(base: string, local: string, remote: string): string {
  if (local === remote) return local;
  if (local === base) return remote;
  if (remote === base) return local;
  if (local === '') return '';
  if (remote === '') return local;

  const localUnits = tokenizeMemoryUnits(local);
  const remoteUnits = tokenizeMemoryUnits(remote);
  let baseUnits = tokenizeMemoryUnits(base);
  const trailingNewline = local.endsWith('\n') || remote.endsWith('\n');

  if (baseUnits.length === 0) {
    if (localUnits[0]?.isStandardHeader && remoteUnits[0]?.isStandardHeader) {
      baseUnits = tokenizeMemoryUnits(MEMORY_STANDARD_HEADER);
    } else {
      return renderMemoryTokens(mergeAlignedTokenRuns(localUnits, remoteUnits, true), trailingNewline);
    }
  }

  const localEdits = diffBaseToSide(baseUnits, localUnits);
  const remoteEdits = diffBaseToSide(baseUnits, remoteUnits);
  const out: MemoryToken[] = [];
  let bi = 0;
  let li = 0;
  let ri = 0;
  const emitBaseUntil = (target: number) => {
    while (bi < target) {
      out.push(baseUnits[bi]!);
      bi++;
    }
  };

  while (li < localEdits.length || ri < remoteEdits.length) {
    const le = li < localEdits.length ? localEdits[li]! : null;
    const re = ri < remoteEdits.length ? remoteEdits[ri]! : null;
    if (
      le
      && (
        !re
        || (
          !editsOverlap(le, re, baseUnits)
          && (le.bStart < re.bStart || (le.bStart === re.bStart && le.bEnd < re.bEnd))
        )
      )
    ) {
      emitBaseUntil(le.bStart);
      if (
        re
        && !editsOverlap(le, re, baseUnits)
        && le.bEnd === re.bStart
        && (re.bStart === re.bEnd || le.bStart === le.bEnd)
        && re.tokens.length > 0
        && le.tokens.some(t => t.headingId !== null)
        && (li + 1 >= localEdits.length || !editsOverlap(localEdits[li + 1]!, re, baseUnits))
      ) {
        // Adjacent edit introducing a new heading + neighboring peer edit/insertion under the
        // pre-heading section: order continuations of the inherited heading before new sections.
        const inherited = le.bStart < le.bEnd
          ? effectiveHeadingStackAfter(baseUnits[le.bEnd - 1])
          : effectiveHeadingStackAfter(out[out.length - 1]);
        emitOrderedByInheritedDepth(out, le.tokens, re.tokens, inherited);
        bi = Math.max(le.bEnd, re.bEnd);
        li++;
        ri++;
      } else {
        out.push(...le.tokens);
        bi = le.bEnd;
        li++;
      }
    } else if (re && (!le || !editsOverlap(le, re, baseUnits))) {
      emitBaseUntil(re.bStart);
      if (
        le
        && !editsOverlap(le, re, baseUnits)
        && re.bEnd === le.bStart
        && (le.bStart === le.bEnd || re.bStart === re.bEnd)
        && le.tokens.length > 0
        && re.tokens.some(t => t.headingId !== null)
        && (ri + 1 >= remoteEdits.length || !editsOverlap(le, remoteEdits[ri + 1]!, baseUnits))
      ) {
        const inherited = re.bStart < re.bEnd
          ? effectiveHeadingStackAfter(baseUnits[re.bEnd - 1])
          : effectiveHeadingStackAfter(out[out.length - 1]);
        emitOrderedByInheritedDepth(out, re.tokens, le.tokens, inherited);
        bi = Math.max(le.bEnd, re.bEnd);
        li++;
        ri++;
      } else {
        out.push(...re.tokens);
        bi = re.bEnd;
        ri++;
      }
    } else {
      let cStart = Math.min(le!.bStart, re!.bStart);
      let cEnd = Math.max(le!.bEnd, re!.bEnd);
      const lStartIdx = li;
      const rStartIdx = ri;
      li++;
      ri++;
      let grew = true;
      while (grew) {
        grew = false;
        while (
          li < localEdits.length
          && remoteEdits.slice(rStartIdx, ri).some(existing => editsOverlap(localEdits[li]!, existing, baseUnits))
        ) {
          cStart = Math.min(cStart, localEdits[li]!.bStart);
          cEnd = Math.max(cEnd, localEdits[li]!.bEnd);
          li++;
          grew = true;
        }
        while (
          ri < remoteEdits.length
          && localEdits.slice(lStartIdx, li).some(existing => editsOverlap(remoteEdits[ri]!, existing, baseUnits))
        ) {
          cStart = Math.min(cStart, remoteEdits[ri]!.bStart);
          cEnd = Math.max(cEnd, remoteEdits[ri]!.bEnd);
          ri++;
          grew = true;
        }
      }
      emitBaseUntil(cStart);
      const lCluster = reconstructClusterSide(baseUnits, cStart, cEnd, localEdits.slice(lStartIdx, li));
      const rCluster = reconstructClusterSide(baseUnits, cStart, cEnd, remoteEdits.slice(rStartIdx, ri));
      if (cStart === cEnd) {
        const inherited = effectiveHeadingStackAfter(out[out.length - 1]);
        out.push(
          ...mergeAlignedTokenRuns(
            lCluster.flatMap(x => x.token ? [x.token] : []),
            rCluster.flatMap(x => x.token ? [x.token] : []),
            false,
            inherited,
          ),
        );
      } else {
        const outerInherited = effectiveHeadingStackAfter(out[out.length - 1]);
        out.push(...resolveConflictCluster(baseUnits, cStart, cEnd, lCluster, rCluster, outerInherited));
      }
      bi = cEnd;
    }
  }
  emitBaseUntil(baseUnits.length);
  return renderMemoryTokens(out, trailingNewline);
}

/**
 * Idempotent initial / re-enable merge for personal memory when no active baseline exists.
 * Honors `disabledBaseline` for one-sided or non-overlapping edits while preserving explicit-empty
 * non-destructive safeguards on initial activation and re-enable.
 */
function mergeMemoryInitial(local: string, remote: string, disabledBaseline?: string | null): string {
  if (!remote.trim()) return local;
  if (!local.trim()) return remote;
  if (local === remote) return local;
  if (disabledBaseline && disabledBaseline.trim()) {
    if (remote === disabledBaseline) return local;
    if (local === disabledBaseline) {
      if (hasCommonMemoryToken(remote, disabledBaseline)) return remote;
    } else if (hasCommonMemoryToken(local, disabledBaseline) || hasCommonMemoryToken(remote, disabledBaseline)) {
      return mergeMemoryThreeWay(disabledBaseline, local, remote);
    }
  }
  const localUnits = tokenizeMemoryUnits(local);
  const remoteUnits = tokenizeMemoryUnits(remote);
  if (localUnits[0]?.isStandardHeader && remoteUnits[0]?.isStandardHeader) {
    return mergeMemoryThreeWay(MEMORY_STANDARD_HEADER, local, remote);
  }
  return renderMemoryTokens(
    mergeAlignedTokenRuns(localUnits, remoteUnits, true),
    local.endsWith('\n') || remote.endsWith('\n'),
  );
}

interface StoredSyncFile extends ConnectSettingsSyncState {
  accountId: string | null;
  clearGeneration: number;
  lastSyncedSkillIds: string[];
  lastSyncedPayload: CloudSettingsSyncPayload | null;
  pendingScopeInit: SnapshotScopeKey[];
  pendingReconcileScopes: SnapshotScopeKey[];
  pendingReplaceLocalScopes: SnapshotScopeKey[];
  pendingSkillRemovals: PendingSkillRemoval[];
  pendingDeletedSkills: string[];
  pendingReplaceLocalMemoryHash?: string | null;
  disabledMemoryBaseline?: string | null;
  activityLastSeq: number;
}

interface LocalDiskSnapshot {
  serverPrefs: Record<string, unknown>;
  quickNotes: unknown;
  memory: LocalReadResult<string>;
  skills: LocalReadResult<Record<string, string>>;
}

type LocalReadResult<T> = { ok: true; value: T } | { ok: false; error: string };

export interface RelaySettingsSyncSnapshot {
  version: number;
  clearGeneration?: number;
  payload: Record<string, unknown> | null;
  updatedAt: string | null;
  updatedByDevice: string | null;
}

export type SyncStrategy = 'merge' | 'replace-local' | 'replace-cloud';

export interface CloudSyncPreview {
  hasCloudData: boolean;
  version: number;
  clearGeneration: number;
  updatedAt: string | null;
  updatedByDevice: string | null;
}

export interface SyncNowResult {
  action: 'pulled' | 'pushed' | 'merged' | 'noop';
  state: ConnectSettingsSyncState;
  appliedClientSettings: Record<string, string | null> | null;
  syncedClientBaseline?: Record<string, string | null> | null;
  serverChanged: boolean;
  hasPendingLocalChanges?: boolean;
}

export interface SettingsSyncServiceOptions {
  dataDir: string;
  getRelayUrl: () => string;
  getDeviceLabel: () => string;
  getCloudUserId?: () => string | null;
  getStore: () => Store | null;
  getMemory: () => Memory | null;
  getSkillLibrary: () => SkillLibrary | null;
  onServerPreferencesChanged?: () => void;
  isSignOutLocked?: () => boolean;
  assertSyncAccountAllowed?: (accountId: string, opts?: { expectedUserId?: string; strictActiveSync?: boolean }) => void;
  fetcher?: typeof fetch;
}

export function defaultSyncScopes(): ConnectSettingsSyncScopes {
  return {
    preferences: true,
    shortcuts: true,
    quickNotes: true,
    memory: true,
    skills: true,
    statistics: true,
  };
}

function defaultStoredSync(): StoredSyncFile {
  return {
    enabled: false,
    accountId: null,
    clearGeneration: 0,
    scopes: defaultSyncScopes(),
    version: 0,
    lastSyncedAt: null,
    lastSyncedByDevice: null,
    lastError: null,
    lastSyncedSkillIds: [],
    lastSyncedPayload: null,
    pendingScopeInit: [],
    pendingReconcileScopes: [],
    pendingReplaceLocalScopes: [],
    pendingSkillRemovals: [],
    pendingDeletedSkills: [],
    pendingReplaceLocalMemoryHash: null,
    disabledMemoryBaseline: null,
    activityLastSeq: 0,
  };
}

function decodeJwtSubUnverified(token: string): string | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const json = Buffer.from(parts[1]!, 'base64url').toString('utf8');
    const parsed = JSON.parse(json) as { sub?: unknown };
    return typeof parsed.sub === 'string' && parsed.sub.trim() ? parsed.sub.trim() : null;
  } catch {
    return null;
  }
}

const DEFAULT_PRESET_QUICK_NOTES: QuickNote[] = PRESET_QUICK_NOTES.map(id => ({ id }));
const DEFAULT_PRESET_QUICK_NOTE_MAP = new Map(DEFAULT_PRESET_QUICK_NOTES.map(item => [item.id, item]));

function isDefaultPresetQuickNotes(notes: QuickNote[]): boolean {
  return notes.length === DEFAULT_PRESET_QUICK_NOTES.length
    && notes.every((note, index) => note.id === DEFAULT_PRESET_QUICK_NOTES[index]!.id && !note.label && !note.instruction && !note.icon);
}

function mergeInitialQuickNotes(
  local: unknown,
  remote: unknown,
  hasInterveningOrigin = false,
  interveningOriginNotes?: unknown,
): LocalReadResult<unknown> {
  const hasLocal = local !== undefined && local !== null;
  const hasRemote = remote !== undefined && remote !== null;
  if (!hasLocal) {
    if (!hasRemote) return { ok: true, value: null };
    const validRemote = validateQuickNotes(remote);
    if (!validRemote) return { ok: false, error: 'Quick notes exceed the sync limit.' };
    if (hasInterveningOrigin && canonicalStringify(local) !== canonicalStringify(interveningOriginNotes)) {
      const originValid = interveningOriginNotes !== undefined && interveningOriginNotes !== null
        ? validateQuickNotes(interveningOriginNotes)
        : null;
      if (originValid && originValid.length > 0) {
        const originById = new Map(originValid.map(item => [item.id, item]));
        const usesPresets =
          originValid.some(item => DEFAULT_PRESET_QUICK_NOTE_MAP.has(item.id))
          || validRemote.some(item => DEFAULT_PRESET_QUICK_NOTE_MAP.has(item.id));
        if (!usesPresets) {
          const surviving = validRemote.filter(item => !originById.has(item.id));
          return { ok: true, value: surviving.length > 0 && !isDefaultPresetQuickNotes(surviving) ? surviving : null };
        }
        // Preset-based wheel: normalize restored presets to `DEFAULT_PRESET_QUICK_NOTES` and
        // reconcile membership, edits, and canonical order against the original local snapshot
        // while preserving independent cloud edits and cloud-only custom notes.
        const remoteById = new Map(validRemote.map(item => [item.id, item]));
        const sameIdOrder = (a: string[], b: string[]): boolean =>
          a.length === b.length && a.every((id, idx) => id === b[idx]);
        const originIds = originValid.map(item => item.id);
        const remoteIdsSet = new Set(validRemote.map(item => item.id));
        const remoteReordered = !sameIdOrder(
          validRemote.map(item => item.id).filter(id => originById.has(id)),
          originIds.filter(id => remoteIdsSet.has(id)),
        );
        const pickNote = (id: string): QuickNote | null => {
          const origItem = originById.get(id);
          const remoteItem = remoteById.get(id);
          const presetDefault = DEFAULT_PRESET_QUICK_NOTE_MAP.get(id);
          if (presetDefault) {
            if (origItem) {
              if (canonicalStringify(origItem) !== canonicalStringify(presetDefault)) {
                return presetDefault;
              }
              return remoteItem ?? null;
            }
            return remoteItem ?? presetDefault;
          }
          if (!origItem && remoteItem) return remoteItem;
          return null;
        };
        const orderedIds: string[] = [];
        const seen = new Set<string>();
        const sources = !remoteReordered
          ? [DEFAULT_PRESET_QUICK_NOTES, validRemote]
          : [validRemote, DEFAULT_PRESET_QUICK_NOTES];
        for (const list of sources) {
          for (const item of list) {
            if (!seen.has(item.id)) {
              seen.add(item.id);
              orderedIds.push(item.id);
            }
          }
        }
        const out: QuickNote[] = [];
        for (const id of orderedIds) {
          const chosen = pickNote(id);
          if (chosen) out.push(chosen);
        }
        if (out.length > QUICK_NOTE_LIMIT) {
          return { ok: false, error: 'Quick notes exceed the sync limit.' };
        }
        return { ok: true, value: out.length > 0 && !isDefaultPresetQuickNotes(out) ? out : null };
      }
      return { ok: true, value: null };
    }
    return { ok: true, value: validRemote };
  }
  if (!hasRemote) {
    const validLocal = validateQuickNotes(local);
    if (!validLocal) return { ok: false, error: 'Quick notes exceed the sync limit.' };
    return { ok: true, value: isDefaultPresetQuickNotes(validLocal) ? null : validLocal };
  }
  const validLocal = validateQuickNotes(local);
  const validRemote = validateQuickNotes(remote);
  if (!validLocal || !validRemote) {
    return { ok: false, error: 'Quick notes exceed the sync limit.' };
  }
  const interveningLocalById = new Map<string, (typeof validLocal)[number]>();
  const interveningDeletedIds = new Set<string>();
  let preferLocalOrder = false;
  if (hasInterveningOrigin) {
    const originValid = interveningOriginNotes !== undefined && interveningOriginNotes !== null
      ? (validateQuickNotes(interveningOriginNotes) ?? DEFAULT_PRESET_QUICK_NOTES)
      : DEFAULT_PRESET_QUICK_NOTES;
    const originMap = new Map(originValid.map(item => [item.id, canonicalStringify(item)]));
    const localIds = new Set(validLocal.map(item => item.id));
    const remoteIds = new Set(validRemote.map(item => item.id));
    for (const item of validLocal) {
      if (originMap.get(item.id) !== canonicalStringify(item)) {
        interveningLocalById.set(item.id, item);
      }
    }
    for (const id of originMap.keys()) {
      if (!localIds.has(id)) interveningDeletedIds.add(id);
    }
    const sameIdOrder = (a: string[], b: string[]): boolean =>
      a.length === b.length && a.every((id, idx) => id === b[idx]);
    const originOrder = originValid.map(item => item.id);
    const localReordered = !sameIdOrder(
      validLocal.map(item => item.id).filter(id => originMap.has(id)),
      originOrder.filter(id => localIds.has(id)),
    );
    const remoteReordered = !sameIdOrder(
      validRemote.map(item => item.id).filter(id => originMap.has(id)),
      originOrder.filter(id => remoteIds.has(id)),
    );
    preferLocalOrder = localReordered && !remoteReordered;
  }
  const seen = new Set<string>();
  const out: (typeof validLocal)[number][] = [];
  if (preferLocalOrder) {
    const remoteById = new Map(validRemote.map(item => [item.id, item]));
    for (const item of validLocal) {
      if (seen.has(item.id)) continue;
      const chosen = interveningLocalById.get(item.id) ?? remoteById.get(item.id) ?? item;
      seen.add(chosen.id);
      out.push(chosen);
    }
    for (const item of validRemote) {
      if (seen.has(item.id) || interveningDeletedIds.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
  } else {
    for (const item of validRemote) {
      if (interveningDeletedIds.has(item.id)) continue;
      const chosen = interveningLocalById.get(item.id) ?? item;
      seen.add(chosen.id);
      out.push(chosen);
    }
    for (const item of validLocal) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
  }
  if (out.length > QUICK_NOTE_LIMIT) {
    return { ok: false, error: 'Quick notes exceed the sync limit.' };
  }
  const finalList = out.length > 0 ? out : ((validLocal && validLocal.length > 0) ? validLocal : (validRemote ?? []));
  return { ok: true, value: finalList.length > 0 && !isDefaultPresetQuickNotes(finalList) ? finalList : null };
}

/**
 * Three-way merges quick notes by stable note ID so independent additions and edits on two
 * devices combine cleanly, deletions propagate, and >QUICK_NOTE_LIMIT merges fail safely.
 */
function mergeThreeWayQuickNotes(
  base: unknown,
  local: unknown,
  remote: unknown,
  hasRemote: boolean,
): LocalReadResult<unknown> {
  const bRaw = base === null ? undefined : base;
  const lRaw = local === null ? undefined : local;
  const rRaw = hasRemote ? (remote === null ? undefined : remote) : bRaw;

  const validRemote = rRaw === undefined ? DEFAULT_PRESET_QUICK_NOTES : validateQuickNotes(rRaw);
  if (rRaw !== undefined && !validRemote) {
    return { ok: false, error: 'Quick notes exceed the sync limit.' };
  }
  const validLocal = lRaw === undefined ? DEFAULT_PRESET_QUICK_NOTES : validateQuickNotes(lRaw);
  if (lRaw !== undefined && !validLocal) {
    return { ok: false, error: 'Quick notes exceed the sync limit.' };
  }
  const validBase = bRaw === undefined ? DEFAULT_PRESET_QUICK_NOTES : (validateQuickNotes(bRaw) ?? DEFAULT_PRESET_QUICK_NOTES);

  const baseMap = new Map(validBase.map(item => [item.id, item]));
  const localMap = new Map((validLocal ?? []).map(item => [item.id, item]));
  const remoteMap = new Map((validRemote ?? []).map(item => [item.id, item]));

  const sameIdOrder = (a: string[], b: string[]): boolean =>
    a.length === b.length && a.every((id, idx) => id === b[idx]);
  const baseIds = validBase.map(item => item.id);
  const localIds = (validLocal ?? []).map(item => item.id);
  const remoteIds = (validRemote ?? []).map(item => item.id);
  const localReordered = !sameIdOrder(
    localIds.filter(id => baseMap.has(id)),
    baseIds.filter(id => localMap.has(id)),
  );
  const remoteReordered = hasRemote && !sameIdOrder(
    remoteIds.filter(id => baseMap.has(id)),
    baseIds.filter(id => remoteMap.has(id)),
  );
  const localChanged = canonicalStringify(validLocal) !== canonicalStringify(validBase);
  const remoteChanged = hasRemote && canonicalStringify(validRemote) !== canonicalStringify(validBase);

  const orderedIds: string[] = [];
  const seen = new Set<string>();
  const orderSources =
    (localChanged && !remoteChanged) || (localReordered && !remoteReordered)
      ? [validLocal ?? [], validRemote ?? [], validBase]
      : [validRemote ?? [], validLocal ?? [], validBase];
  for (const list of orderSources) {
    for (const item of list) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        orderedIds.push(item.id);
      }
    }
  }

  const out: NonNullable<typeof validLocal> = [];
  for (const id of orderedIds) {
    const b = baseMap.get(id);
    const l = localMap.get(id);
    const r = remoteMap.get(id);
    if (canonicalStringify(l) !== canonicalStringify(b)) {
      if (l !== undefined) out.push(l);
    } else if (hasRemote && canonicalStringify(r) !== canonicalStringify(b)) {
      if (r !== undefined) out.push(r);
    } else if (l !== undefined) {
      out.push(l);
    }
  }
  if (out.length > QUICK_NOTE_LIMIT) {
    return { ok: false, error: 'Quick notes exceed the sync limit.' };
  }
  const finalList = out.length > 0 ? out : ((validLocal && validLocal.length > 0) ? validLocal : (validRemote ?? []));
  return { ok: true, value: finalList.length > 0 && !isDefaultPresetQuickNotes(finalList) ? finalList : null };
}

function extractClientBaseline(
  payload: CloudSettingsSyncPayload | null | undefined,
  scopes: ConnectSettingsSyncScopes,
): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  if (scopes.preferences && payload?.preferences?.client) {
    for (const key of SYNCED_CLIENT_PREFERENCE_KEYS) {
      if (Object.prototype.hasOwnProperty.call(payload.preferences.client, key)) {
        out[key] = payload.preferences.client[key] ?? null;
      }
    }
  }
  if (scopes.shortcuts && payload?.shortcuts?.client) {
    for (const key of SYNCED_CLIENT_SHORTCUT_KEYS) {
      if (Object.prototype.hasOwnProperty.call(payload.shortcuts.client, key)) {
        out[key] = payload.shortcuts.client[key] ?? null;
      }
    }
  }
  return out;
}

function preserveSkippedScopeBaselines(
  nextBaseline: CloudSettingsSyncPayload,
  previousBaseline: CloudSettingsSyncPayload | null,
  skippedScopes: ReadonlySet<SnapshotScopeKey>,
  partialSkillFailure?: {
    failedIds: ReadonlySet<string>;
    excludedRemovalIds: ReadonlySet<string>;
  },
): CloudSettingsSyncPayload {
  if (skippedScopes.size === 0) return nextBaseline;
  const out: CloudSettingsSyncPayload = { ...nextBaseline };
  const outRecord = out as unknown as Record<string, unknown>;
  const prevRecord = previousBaseline as unknown as Record<string, unknown> | null;
  for (const scope of skippedScopes) {
    if (scope === 'skills' && partialSkillFailure && nextBaseline.skills) {
      const mergedSkillBase: Record<string, string> = {};
      const prevSkills = previousBaseline?.skills ?? {};
      for (const [id, content] of Object.entries(nextBaseline.skills)) {
        if (!partialSkillFailure.failedIds.has(id)) {
          mergedSkillBase[id] = content;
        } else if (Object.prototype.hasOwnProperty.call(prevSkills, id)) {
          mergedSkillBase[id] = prevSkills[id]!;
        }
      }
      for (const [id, content] of Object.entries(prevSkills)) {
        if (
          !Object.prototype.hasOwnProperty.call(nextBaseline.skills, id)
          && partialSkillFailure.failedIds.has(id)
          && !partialSkillFailure.excludedRemovalIds.has(id)
        ) {
          mergedSkillBase[id] = content;
        }
      }
      out.skills = mergedSkillBase;
      continue;
    }
    if (prevRecord && Object.prototype.hasOwnProperty.call(prevRecord, scope)) {
      outRecord[scope] = prevRecord[scope];
    } else {
      delete outRecord[scope];
    }
  }
  return out;
}

function sanitizeActivityDataForSync(
  kind: ActivityEventKind,
  raw: Record<string, unknown> | null | undefined,
  projectName: string | null,
): Record<string, unknown> {
  const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out: Record<string, unknown> = {};
  if (projectName) out.projectName = projectName;
  if (data.cleared === true) out.cleared = true;

  switch (kind) {
    case 'task_started': {
      out.mode = data.mode === 'review' ? 'review' : 'edit';
      // Deliberately omit `title` / prompt-derived text from cloud statistics sync.
      break;
    }
    case 'agent_turn': {
      if (typeof data.role === 'string' && ['edit', 'review', 'worker', 'helper'].includes(data.role)) {
        out.role = data.role;
      }
      if (typeof data.status === 'string' && data.status.trim()) {
        out.status = data.status.trim().slice(0, 32);
      }
      if (typeof data.finishedAt === 'number' && Number.isFinite(data.finishedAt)) {
        out.finishedAt = Math.round(data.finishedAt);
      }
      break;
    }
    case 'token_usage': {
      const tokens = data.tokens && typeof data.tokens === 'object' && !Array.isArray(data.tokens)
        ? (data.tokens as Record<string, unknown>)
        : {};
      const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0);
      out.tokens = {
        input: num(tokens.input),
        cached: num(tokens.cached),
        cacheWrite: num(tokens.cacheWrite),
        output: num(tokens.output),
        reasoning: num(tokens.reasoning),
        total: num(tokens.total),
      };
      if (typeof data.costUsd === 'number' && Number.isFinite(data.costUsd) && data.costUsd >= 0) {
        out.costUsd = data.costUsd;
      }
      if (data.costSource === 'reported' || data.costSource === 'estimated' || data.costSource === 'unknown') {
        out.costSource = data.costSource;
      }
      break;
    }
    case 'review_decision': {
      if (data.action === 'accept' || data.action === 'reject' || data.action === 'comment') {
        out.action = data.action;
      }
      if (typeof data.count === 'number' && Number.isFinite(data.count) && data.count > 0) {
        out.count = Math.round(data.count);
      }
      if (typeof data.source === 'string' && data.source.trim()) {
        out.source = data.source.trim().slice(0, 32);
      }
      // Deliberately omit `restores` nested event payloads.
      break;
    }
    case 'annotation_created': {
      if (typeof data.source === 'string' && data.source.trim()) {
        out.source = data.source.trim().slice(0, 32);
      }
      break;
    }
    case 'annotations_sent': {
      if (typeof data.count === 'number' && Number.isFinite(data.count) && data.count > 0) {
        out.count = Math.round(data.count);
      }
      break;
    }
    case 'task_delivered': {
      if (typeof data.mode === 'string' && data.mode.trim()) {
        out.mode = data.mode.trim().slice(0, 32);
      }
      break;
    }
    case 'git_commit':
      break;
  }
  return out;
}

function enumerateUserSkillFilesStrict(
  root: string,
): LocalReadResult<Array<{ id: string; file: string; folder?: string }>> {
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { ok: true, value: [] };
    }
    return { ok: false, error: 'Could not read all personal skills for sync.' };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { ok: false, error: 'Could not read all personal skills for sync.' };
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return { ok: false, error: 'Could not read all personal skills for sync.' };
  }
  const results: Array<{ id: string; file: string; folder?: string }> = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const fullPath = path.join(root, entry.name);
    if (entry.isSymbolicLink()) {
      return { ok: false, error: 'Could not read all personal skills for sync.' };
    }
    if (entry.isDirectory()) {
      const skillMd = path.join(fullPath, 'SKILL.md');
      try {
        const st = fs.lstatSync(skillMd);
        if (st.isSymbolicLink() || !st.isFile()) {
          return { ok: false, error: 'Could not read all personal skills for sync.' };
        }
        const id = entry.name.toLowerCase();
        if (!SKILL_NAME.test(id)) {
          return { ok: false, error: 'Could not read all personal skills for sync.' };
        }
        results.push({ id, file: skillMd, folder: fullPath });
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
        return { ok: false, error: 'Could not read all personal skills for sync.' };
      }
    } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
      const id = entry.name.replace(/\.md$/i, '').toLowerCase();
      if (!SKILL_NAME.test(id)) {
        return { ok: false, error: 'Could not read all personal skills for sync.' };
      }
      results.push({ id, file: fullPath });
    }
  }
  return { ok: true, value: results };
}

function atomicWriteJson(filePath: string, data: unknown) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tempPath, filePath);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
}

function sanitizeClientMap(
  input: unknown,
  allowedKeys: Set<string>,
): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  if (!input || typeof input !== 'object') return out;
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (!allowedKeys.has(key)) continue;
    if (value === null) {
      out[key] = null;
    } else if (typeof value === 'string') {
      if (Buffer.byteLength(value, 'utf8') <= MAX_CLIENT_VALUE_BYTES) {
        out[key] = value;
      }
    }
  }
  return out;
}

function sanitizeServerPreferences(input: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!input || typeof input !== 'object') return out;
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (!SERVER_PREFERENCE_SET.has(key)) continue;
    out[key] = value;
  }
  return out;
}

function sanitizeMemoryText(input: unknown): string | undefined {
  if (typeof input !== 'string') return undefined;
  if (input.includes('\0')) return undefined;
  if (Buffer.byteLength(input, 'utf8') > MAX_MEMORY_BYTES) return undefined;
  return input;
}

function validateMergedSkills(
  merged: Record<string, string>,
): { ok: true; value: Record<string, string> } | { ok: false; error: string } {
  const entries = Object.entries(merged);
  if (entries.length > MAX_SKILL_COUNT) {
    return { ok: false, error: 'Personal skills exceed the sync count limit.' };
  }
  let totalBytes = 0;
  for (const [, content] of entries) {
    if (typeof content !== 'string') {
      return { ok: false, error: 'Could not read all personal skills for sync.' };
    }
    totalBytes += Buffer.byteLength(content, 'utf8');
    if (totalBytes > MAX_SKILLS_TOTAL_BYTES) {
      return { ok: false, error: 'Personal skills exceed the sync size limit.' };
    }
  }
  return { ok: true, value: merged };
}

function inspectCloudPayload(raw: unknown): {
  payload: CloudSettingsSyncPayload;
  rejected: Map<SnapshotScopeKey, string>;
} {
  const result: CloudSettingsSyncPayload = { schemaVersion: 1 };
  const rejected = new Map<SnapshotScopeKey, string>();
  if (!raw || typeof raw !== 'object') return { payload: result, rejected };
  const record = raw as Record<string, unknown>;
  const resultRecord = result as unknown as Record<string, unknown>;

  if (record.preferences && typeof record.preferences === 'object') {
    const prefs = record.preferences as Record<string, unknown>;
    result.preferences = {
      client: sanitizeClientMap(prefs.client, CLIENT_PREFERENCE_SET),
      server: sanitizeServerPreferences(prefs.server),
    };
  }
  if (record.shortcuts && typeof record.shortcuts === 'object') {
    const shortcuts = record.shortcuts as Record<string, unknown>;
    result.shortcuts = {
      client: sanitizeClientMap(shortcuts.client, CLIENT_SHORTCUT_SET),
    };
  }
  if (Object.prototype.hasOwnProperty.call(record, 'quickNotes') && record.quickNotes !== undefined) {
    if (record.quickNotes === null) {
      result.quickNotes = null;
    } else {
      const valid = validateQuickNotes(record.quickNotes);
      if (valid) {
        result.quickNotes = valid;
      } else {
        // Preserve raw cloud value untouched so unrelated writes never replace a rejected collection.
        result.quickNotes = record.quickNotes;
        rejected.set('quickNotes', 'Quick notes exceed the sync limit.');
      }
    }
  }
  if (Object.prototype.hasOwnProperty.call(record, 'memory') && record.memory !== undefined) {
    const memory = sanitizeMemoryText(record.memory);
    if (memory !== undefined) {
      result.memory = memory;
    } else {
      resultRecord.memory = record.memory;
      rejected.set('memory', 'Personal memory exceeds the sync size limit.');
    }
  }
  if (Object.prototype.hasOwnProperty.call(record, 'skills') && record.skills !== undefined) {
    if (!record.skills || typeof record.skills !== 'object' || Array.isArray(record.skills)) {
      resultRecord.skills = record.skills;
      rejected.set('skills', 'Could not read all personal skills for sync.');
    } else {
      const rawEntries = Object.entries(record.skills as Record<string, unknown>);
      const cleanSkills: Record<string, string> = {};
      let invalidEntry = false;
      for (const [id, value] of rawEntries) {
        if (
          !SKILL_NAME.test(id)
          || typeof value !== 'string'
          || !value.trim()
          || value.includes('\0')
          || !parseSkill(value, id, 'user')
        ) {
          invalidEntry = true;
          break;
        }
        cleanSkills[id] = value;
      }
      if (invalidEntry) {
        resultRecord.skills = record.skills;
        rejected.set('skills', 'Could not read all personal skills for sync.');
      } else {
        const checked = validateMergedSkills(cleanSkills);
        if (!checked.ok) {
          result.skills = cleanSkills;
          rejected.set('skills', checked.error);
        } else {
          result.skills = checked.value;
        }
      }
    }
  }
  return { payload: result, rejected };
}

export function sanitizeCloudPayload(raw: unknown): CloudSettingsSyncPayload {
  return inspectCloudPayload(raw).payload;
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalStringify(v)}`).join(',')}}`;
}

function isSafeRegularPath(file: string, root: string): boolean {
  const boundary = path.resolve(root);
  const target = path.resolve(file);
  if (!target.startsWith(boundary + path.sep)) return false;
  let cursor = boundary;
  for (const part of ['', ...path.relative(boundary, target).split(path.sep)]) {
    if (part) cursor = path.join(cursor, part);
    try {
      const stat = fs.lstatSync(cursor);
      if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1)) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
  }
  return true;
}

export class SettingsSyncService {
  private readonly filePath: string;
  private readonly getRelayUrl: () => string;
  private readonly getDeviceLabel: () => string;
  private readonly getCloudUserId?: () => string | null;
  private readonly getStore: () => Store | null;
  private readonly getMemory: () => Memory | null;
  private readonly getSkillLibrary: () => SkillLibrary | null;
  private readonly onServerPreferencesChanged?: () => void;
  private readonly isSignOutLocked?: () => boolean;
  private readonly assertSyncAccountAllowed?: (accountId: string, opts?: { expectedUserId?: string; strictActiveSync?: boolean }) => void;
  private readonly fetcher: typeof fetch;
  private queue: Promise<unknown> = Promise.resolve();
  private fileCache: StoredSyncFile | null = null;
  private syncGeneration = 0;
  private activeFailedSkillRemovals = new Map<string, { contentHash: string; kind: 'remove' | 'overwrite' | 'ambiguous' }>();
  private activeDeferredProtectedSkillRemovals = new Map<string, { contentHash: string; kind: 'remove' | 'overwrite' | 'ambiguous' }>();
  private activeExcludedSkillRemovals = new Set<string>();
  private activeDeletedOverwriteSkillIds = new Set<string>();
  private activePreserveRemoteSkillIds = new Set<string>();
  private activePreserveLocalSkillIds = new Set<string>();
  private activeFailedSkillBaselineIds = new Set<string>();
  private activePendingReplaceLocalMemoryHash: string | null = null;
  private activeDiscoveredSharedMemoryBaseline: string | null = null;

  constructor(options: SettingsSyncServiceOptions) {
    this.filePath = path.join(options.dataDir, 'connect', 'settings-sync.json');
    this.getRelayUrl = options.getRelayUrl;
    this.getDeviceLabel = options.getDeviceLabel;
    this.getCloudUserId = options.getCloudUserId;
    this.getStore = options.getStore;
    this.getMemory = options.getMemory;
    this.getSkillLibrary = options.getSkillLibrary;
    this.onServerPreferencesChanged = options.onServerPreferencesChanged;
    this.isSignOutLocked = options.isSignOutLocked;
    this.assertSyncAccountAllowed = options.assertSyncAccountAllowed;
    this.fetcher = options.fetcher ?? fetch;
  }

  private resolveAccountId(clerkToken: string): string {
    const jwtSub = decodeJwtSubUnverified(clerkToken);
    if (jwtSub) return jwtSub;
    const fromSession = this.getCloudUserId?.()?.trim();
    if (fromSession) return fromSession;
    return `tok:${createHash('sha256').update(clerkToken).digest('hex').slice(0, 24)}`;
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private loadFile(): StoredSyncFile {
    if (this.fileCache) {
      return {
        ...this.fileCache,
        scopes: { ...this.fileCache.scopes },
        lastSyncedSkillIds: [...this.fileCache.lastSyncedSkillIds],
        pendingScopeInit: [...this.fileCache.pendingScopeInit],
        pendingReconcileScopes: [...this.fileCache.pendingReconcileScopes],
        pendingReplaceLocalScopes: [...this.fileCache.pendingReplaceLocalScopes],
        pendingSkillRemovals: this.fileCache.pendingSkillRemovals.map(entry => ({ ...entry })),
        pendingDeletedSkills: [...this.fileCache.pendingDeletedSkills],
      };
    }
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<StoredSyncFile>;
      const defaults = defaultStoredSync();
      const loaded: StoredSyncFile = {
        enabled: Boolean(raw.enabled),
        accountId: typeof raw.accountId === 'string' && raw.accountId.trim() ? raw.accountId.trim() : null,
        clearGeneration: typeof raw.clearGeneration === 'number' && Number.isInteger(raw.clearGeneration) && raw.clearGeneration >= 0
          ? raw.clearGeneration
          : 0,
        scopes: {
          preferences: raw.scopes?.preferences ?? defaults.scopes.preferences,
          shortcuts: raw.scopes?.shortcuts ?? defaults.scopes.shortcuts,
          quickNotes: raw.scopes?.quickNotes ?? defaults.scopes.quickNotes,
          memory: raw.scopes?.memory ?? defaults.scopes.memory,
          skills: raw.scopes?.skills ?? defaults.scopes.skills,
          statistics: raw.scopes?.statistics ?? defaults.scopes.statistics,
        },
        version: typeof raw.version === 'number' && Number.isInteger(raw.version) && raw.version >= 0 ? raw.version : 0,
        lastSyncedAt: typeof raw.lastSyncedAt === 'string' ? raw.lastSyncedAt : null,
        lastSyncedByDevice: typeof raw.lastSyncedByDevice === 'string' ? raw.lastSyncedByDevice : null,
        lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
        lastSyncedSkillIds: Array.isArray(raw.lastSyncedSkillIds)
          ? raw.lastSyncedSkillIds.filter((id): id is string => typeof id === 'string' && SKILL_NAME.test(id))
          : [],
        lastSyncedPayload: raw.lastSyncedPayload && typeof raw.lastSyncedPayload === 'object'
          ? sanitizeCloudPayload(raw.lastSyncedPayload)
          : null,
        pendingScopeInit: Array.isArray(raw.pendingScopeInit)
          ? raw.pendingScopeInit.filter((k): k is SnapshotScopeKey => SNAPSHOT_SCOPE_KEYS.includes(k as SnapshotScopeKey))
          : [],
        pendingReconcileScopes: Array.isArray(raw.pendingReconcileScopes)
          ? raw.pendingReconcileScopes.filter((k): k is SnapshotScopeKey => SNAPSHOT_SCOPE_KEYS.includes(k as SnapshotScopeKey))
          : [],
        pendingReplaceLocalScopes: Array.isArray(raw.pendingReplaceLocalScopes)
          ? raw.pendingReplaceLocalScopes.filter((k): k is SnapshotScopeKey => SNAPSHOT_SCOPE_KEYS.includes(k as SnapshotScopeKey))
          : [],
        pendingSkillRemovals: Array.isArray(raw.pendingSkillRemovals)
          ? raw.pendingSkillRemovals
            .map((entry): PendingSkillRemoval | null => {
              if (entry && typeof entry === 'object') {
                const rec = entry as { id?: unknown; contentHash?: unknown; kind?: unknown };
                if (
                  typeof rec.id === 'string'
                  && SKILL_NAME.test(rec.id)
                  && typeof rec.contentHash === 'string'
                  && /^[0-9a-f]{64}$/.test(rec.contentHash)
                ) {
                  // Migrate ambiguous legacy entries conservatively: retain explicit `'ambiguous'`
                  // state so they authorize NEITHER unlinking NOR deleting a recreated cloud skill.
                  const kind: PendingSkillRemoval['kind'] =
                    rec.kind === 'remove'
                      ? 'remove'
                      : rec.kind === 'overwrite'
                        ? 'overwrite'
                        : 'ambiguous';
                  return { id: rec.id, contentHash: rec.contentHash, kind };
                }
              }
              return null;
            })
            .filter((entry): entry is PendingSkillRemoval => entry !== null)
          : [],
        pendingDeletedSkills: Array.isArray(raw.pendingDeletedSkills)
          ? raw.pendingDeletedSkills.filter((id): id is string => typeof id === 'string' && SKILL_NAME.test(id))
          : [],
        pendingReplaceLocalMemoryHash:
          typeof raw.pendingReplaceLocalMemoryHash === 'string' && /^[0-9a-f]{64}$/.test(raw.pendingReplaceLocalMemoryHash)
            ? raw.pendingReplaceLocalMemoryHash
            : null,
        disabledMemoryBaseline: typeof raw.disabledMemoryBaseline === 'string' && sanitizeMemoryText(raw.disabledMemoryBaseline) !== undefined
          ? raw.disabledMemoryBaseline
          : null,
        activityLastSeq: typeof raw.activityLastSeq === 'number' && Number.isInteger(raw.activityLastSeq) && raw.activityLastSeq >= 0
          ? raw.activityLastSeq
          : 0,
      };
      this.fileCache = loaded;
      return {
        ...loaded,
        scopes: { ...loaded.scopes },
        lastSyncedSkillIds: [...loaded.lastSyncedSkillIds],
        pendingScopeInit: [...loaded.pendingScopeInit],
        pendingReconcileScopes: [...loaded.pendingReconcileScopes],
        pendingReplaceLocalScopes: [...loaded.pendingReplaceLocalScopes],
        pendingSkillRemovals: loaded.pendingSkillRemovals.map(entry => ({ ...entry })),
        pendingDeletedSkills: [...loaded.pendingDeletedSkills],
      };
    } catch {
      const defaults = defaultStoredSync();
      this.fileCache = defaults;
      return {
        ...defaults,
        scopes: { ...defaults.scopes },
        lastSyncedSkillIds: [],
        pendingScopeInit: [],
        pendingReconcileScopes: [],
        pendingReplaceLocalScopes: [],
        pendingSkillRemovals: [],
        pendingDeletedSkills: [],
      };
    }
  }

  private saveFile(next: StoredSyncFile, preserveLatestConfig = false, forceEnable = false): ConnectSettingsSyncState {
    const latest = preserveLatestConfig && this.fileCache ? this.fileCache : null;
    const merged: StoredSyncFile = latest
      ? { ...next, enabled: forceEnable ? true : latest.enabled, scopes: { ...latest.scopes } }
      : { ...next, ...(forceEnable ? { enabled: true } : {}) };
    atomicWriteJson(this.filePath, merged);
    this.fileCache = {
      ...merged,
      scopes: { ...merged.scopes },
      lastSyncedSkillIds: [...merged.lastSyncedSkillIds],
      pendingScopeInit: [...merged.pendingScopeInit],
      pendingReconcileScopes: [...merged.pendingReconcileScopes],
      pendingReplaceLocalScopes: [...merged.pendingReplaceLocalScopes],
      pendingSkillRemovals: merged.pendingSkillRemovals.map(entry => ({ ...entry })),
      pendingDeletedSkills: [...merged.pendingDeletedSkills],
    };
    return this.toPublicState(merged);
  }

  private toPublicState(file: StoredSyncFile): ConnectSettingsSyncState {
    return {
      enabled: file.enabled,
      scopes: { ...file.scopes },
      version: file.version,
      lastSyncedAt: file.lastSyncedAt,
      lastSyncedByDevice: file.lastSyncedByDevice,
      lastError: file.lastError,
    };
  }

  status(): ConnectSettingsSyncState {
    return this.toPublicState(this.loadFile());
  }

  accountId(): string | null {
    return this.loadFile().accountId;
  }

  updateConfig(input: {
    enabled?: boolean;
    scopes?: Partial<ConnectSettingsSyncScopes>;
  }): ConnectSettingsSyncState {
    const current = this.loadFile();
    const nextScopes: ConnectSettingsSyncScopes = {
      preferences: input.scopes?.preferences ?? current.scopes.preferences,
      shortcuts: input.scopes?.shortcuts ?? current.scopes.shortcuts,
      quickNotes: input.scopes?.quickNotes ?? current.scopes.quickNotes,
      memory: input.scopes?.memory ?? current.scopes.memory,
      skills: input.scopes?.skills ?? current.scopes.skills,
      statistics: input.scopes?.statistics ?? current.scopes.statistics,
    };
    const anyScopeChanged =
      current.scopes.preferences !== nextScopes.preferences ||
      current.scopes.shortcuts !== nextScopes.shortcuts ||
      current.scopes.quickNotes !== nextScopes.quickNotes ||
      current.scopes.memory !== nextScopes.memory ||
      current.scopes.skills !== nextScopes.skills ||
      current.scopes.statistics !== nextScopes.statistics;
    const reenabledScopes: SnapshotScopeKey[] = [];
    for (const key of SNAPSHOT_SCOPE_KEYS) {
      if (!current.scopes[key] && nextScopes[key]) reenabledScopes.push(key);
    }
    if (reenabledScopes.length > 0 || anyScopeChanged || input.enabled === false) {
      // Cancel any in-flight sync so disabling sync or toggling a scope cannot overwrite
      // local or cloud data with a stale run.
      this.syncGeneration += 1;
    }
    let nextBaseline = current.lastSyncedPayload ? { ...current.lastSyncedPayload } : null;
    const pendingInitSet = new Set<SnapshotScopeKey>(
      current.pendingScopeInit.filter(key => nextScopes[key]),
    );
    const pendingReconcileSet = new Set<SnapshotScopeKey>(
      current.pendingReconcileScopes.filter(key => nextScopes[key]),
    );
    const pendingReplaceLocalSet = new Set<SnapshotScopeKey>(
      current.pendingReplaceLocalScopes.filter(key => nextScopes[key]),
    );
    let nextDisabledMemoryBaseline = current.disabledMemoryBaseline ?? null;
    if (current.scopes.memory && !nextScopes.memory) {
      const priorSyncedMem = current.lastSyncedPayload?.memory;
      if (typeof priorSyncedMem === 'string' && priorSyncedMem !== '') {
        nextDisabledMemoryBaseline = priorSyncedMem;
      }
    }
    for (const key of reenabledScopes) {
      pendingInitSet.add(key);
      pendingReconcileSet.delete(key);
      pendingReplaceLocalSet.delete(key);
      if (nextBaseline) delete (nextBaseline as unknown as Record<string, unknown>)[key];
    }
    const next: StoredSyncFile = {
      ...current,
      enabled: input.enabled ?? current.enabled,
      scopes: nextScopes,
      lastSyncedPayload: nextBaseline,
      pendingScopeInit: [...pendingInitSet],
      pendingReconcileScopes: [...pendingReconcileSet],
      pendingReplaceLocalScopes: [...pendingReplaceLocalSet],
      pendingSkillRemovals: nextScopes.skills ? current.pendingSkillRemovals : [],
      pendingDeletedSkills: nextScopes.skills ? current.pendingDeletedSkills : [],
      pendingReplaceLocalMemoryHash: nextScopes.memory && pendingReplaceLocalSet.has('memory') ? (current.pendingReplaceLocalMemoryHash ?? null) : null,
      disabledMemoryBaseline: nextDisabledMemoryBaseline,
      ...(!current.scopes.skills && nextScopes.skills ? { lastSyncedSkillIds: [] } : {}),
      lastError: input.enabled === false ? null : current.lastError,
    };
    return this.saveFile(next);
  }

  invalidateInFlight(): void {
    this.syncGeneration += 1;
  }

  resetSyncCursor(): ConnectSettingsSyncState {
    this.syncGeneration += 1;
    const current = this.loadFile();
    this.getStore()?.clearImportedActivity();
    return this.saveFile({
      ...current,
      enabled: false,
      accountId: null,
      clearGeneration: 0,
      version: 0,
      lastSyncedAt: null,
      lastSyncedByDevice: null,
      lastError: null,
      lastSyncedSkillIds: [],
      lastSyncedPayload: null,
      pendingScopeInit: [],
      pendingReconcileScopes: [],
      pendingReplaceLocalScopes: [],
      pendingSkillRemovals: [],
      pendingDeletedSkills: [],
      pendingReplaceLocalMemoryHash: null,
      disabledMemoryBaseline: null,
      activityLastSeq: 0,
    });
  }

  private readLocalServerPreferences(): Record<string, unknown> {
    const store = this.getStore();
    if (!store) return {};
    const out: Record<string, unknown> = {};
    for (const key of SYNCED_SERVER_PREFERENCE_KEYS) {
      const value = store.preference(key);
      if (value !== undefined) out[key] = value;
    }
    return out;
  }

  private applyLocalServerPreferences(prefs: Record<string, unknown>): boolean {
    const store = this.getStore();
    if (!store) return false;
    let changed = false;
    for (const key of SYNCED_SERVER_PREFERENCE_KEYS) {
      const hasIncoming = Object.prototype.hasOwnProperty.call(prefs, key);
      const next = hasIncoming ? prefs[key] : undefined;
      const current = store.preference(key);
      if (canonicalStringify(current) !== canonicalStringify(next)) {
        store.savePreference(key, next);
        changed = true;
      }
    }
    if (changed) this.onServerPreferencesChanged?.();
    return changed;
  }

  private readLocalQuickNotes(): unknown {
    const store = this.getStore();
    if (!store) return undefined;
    return store.preference('quick-notes');
  }

  private applyLocalQuickNotes(value: unknown): boolean {
    const store = this.getStore();
    if (!store) return false;
    const normalized = value === null ? undefined : value;
    const current = store.preference('quick-notes');
    if (canonicalStringify(current) === canonicalStringify(normalized)) return false;
    store.savePreference('quick-notes', normalized);
    return true;
  }

  private personalMemoryPath(): string | null {
    const memory = this.getMemory();
    if (!memory) return null;
    return path.join(memory.roots.user, memory.roots.file || 'memory.md');
  }

  private readLocalMemory(): LocalReadResult<string> {
    const file = this.personalMemoryPath();
    if (!file) return { ok: true, value: '' };
    try {
      const text = fs.readFileSync(file, 'utf8');
      const sanitized = sanitizeMemoryText(text);
      if (sanitized === undefined) {
        return { ok: false, error: 'Personal memory exceeds the sync size limit.' };
      }
      return { ok: true, value: sanitized };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { ok: true, value: '' };
      }
      return { ok: false, error: 'Could not read personal memory for sync.' };
    }
  }

  private applyLocalMemory(text: string, expectedLocalText?: string): 'written' | 'unchanged' | 'intervening' {
    const file = this.personalMemoryPath();
    if (!file) return 'unchanged';
    const current = this.readLocalMemory();
    if (!current.ok) {
      throw new Error(current.error);
    }
    if (expectedLocalText !== undefined && current.value !== expectedLocalText) {
      return 'intervening';
    }
    if (current.value === text) return 'unchanged';
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let target = file;
    try { target = fs.realpathSync(file); } catch { /* New personal memory file. */ }
    const temporary = path.join(path.dirname(target), `.memory-sync-${randomUUID()}.tmp`);
    let mode = 0o600;
    try { mode = fs.statSync(target).mode & 0o777; } catch { /* New file. */ }
    try {
      fs.writeFileSync(temporary, text, { flag: 'wx', mode });
      fs.renameSync(temporary, target);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
    return 'written';
  }

  private tryApplyLocalMemory(
    text: string,
    warnings?: string[],
    skippedScopes?: Set<SnapshotScopeKey>,
    originalLocalText?: string,
  ): 'written' | 'unchanged' | 'intervening' | 'failed' {
    try {
      return this.applyLocalMemory(text, originalLocalText);
    } catch (error) {
      const msg = error instanceof Error && error.message ? error.message : 'Could not read personal memory for sync.';
      warnings?.push(msg);
      skippedScopes?.add('memory');
      return 'failed';
    }
  }

  private readLocalUserSkills(opts?: { includeExcluded?: boolean }): LocalReadResult<Record<string, string>> {
    const library = this.getSkillLibrary();
    if (!library) return { ok: true, value: {} };
    const root = library.roots.user;
    const enumerated = enumerateUserSkillFilesStrict(root);
    if (!enumerated.ok) return enumerated;
    const out: Record<string, string> = {};
    const seenIds = new Set<string>();
    let count = 0;
    let totalBytes = 0;
    for (const { id, file } of enumerated.value) {
      if (!SKILL_NAME.test(id)) {
        return { ok: false, error: 'Could not read all personal skills for sync.' };
      }
      if (seenIds.has(id)) {
        // Duplicate normalized skill IDs (e.g. a.md and a/SKILL.md) are ambiguous; refuse
        // to overwrite or flatten either copy until the ambiguity is resolved locally.
        return { ok: false, error: 'Could not read all personal skills for sync.' };
      }
      seenIds.add(id);
      if (!opts?.includeExcluded && this.activeExcludedSkillRemovals.has(id)) {
        // Skill is pending local deletion after a previous non-ENOENT unlink failure; never
        // include it in reads or uploads so it cannot resurrect in cloud while waiting to delete.
        continue;
      }
      if (!isSafeRegularPath(file, root)) {
        return { ok: false, error: 'Could not read all personal skills for sync.' };
      }
      let content: string;
      try {
        content = fs.readFileSync(file, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
        return { ok: false, error: 'Could not read all personal skills for sync.' };
      }
      if (!content.trim() || content.includes('\0') || !parseSkill(content, id, 'user')) {
        // Never silently omit an invalid existing file, which could erase its cloud copy.
        return { ok: false, error: 'Could not read all personal skills for sync.' };
      }
      if (count >= MAX_SKILL_COUNT) {
        return { ok: false, error: 'Personal skills exceed the sync count limit.' };
      }
      const bytes = Buffer.byteLength(content, 'utf8');
      if (totalBytes + bytes > MAX_SKILLS_TOTAL_BYTES) {
        return { ok: false, error: 'Personal skills exceed the sync size limit.' };
      }
      out[id] = content;
      count += 1;
      totalBytes += bytes;
    }
    return { ok: true, value: out };
  }

  private retryPendingSkillRemovals(
    pending: readonly PendingSkillRemoval[],
    remoteSkillsObj: Record<string, string>,
    warnings?: string[],
  ): {
    changed: boolean;
    remaining: PendingSkillRemoval[];
    deferredProtected: PendingSkillRemoval[];
    excludedIds: string[];
    deletedOverwriteIds: string[];
    preserveRemoteIds: string[];
    preserveLocalIds: string[];
  } {
    const library = this.getSkillLibrary();
    if (!library || pending.length === 0) {
      return {
        changed: false,
        remaining: [],
        deferredProtected: [],
        excludedIds: [],
        deletedOverwriteIds: [],
        preserveRemoteIds: [],
        preserveLocalIds: [],
      };
    }
    const root = library.roots.user;
    const enumerated = enumerateUserSkillFilesStrict(root);
    if (!enumerated.ok) {
      // Directory enumeration failed (e.g. unreadable directory): never discard pending
      // removals — retain all entries and exclude them until the directory is readable again.
      warnings?.push(enumerated.error);
      return {
        changed: false,
        remaining: pending.map(entry => ({ ...entry })),
        deferredProtected: [],
        excludedIds: pending.map(entry => entry.id),
        deletedOverwriteIds: [],
        preserveRemoteIds: [],
        preserveLocalIds: [],
      };
    }
    let changed = false;
    let unlinkFailed = false;
    const remaining: PendingSkillRemoval[] = [];
    const deferredProtected: PendingSkillRemoval[] = [];
    const excludedIds: string[] = [];
    const deletedOverwriteIds: string[] = [];
    const preserveRemoteIds: string[] = [];
    const preserveLocalIds: string[] = [];
    for (const entry of pending) {
      if (!SKILL_NAME.test(entry.id)) continue;
      const existingMatches = enumerated.value.filter(item => item.id === entry.id);
      const recreatedInRemote = Object.prototype.hasOwnProperty.call(remoteSkillsObj, entry.id);
      if (existingMatches.length === 0) {
        if (entry.kind === 'overwrite') {
          // User explicitly deleted a skill whose previous overwrite failed: preserve that
          // deletion during reconciliation instead of reinstalling the cloud copy.
          deletedOverwriteIds.push(entry.id);
        } else if (entry.kind === 'ambiguous' && recreatedInRemote) {
          // Ambiguous legacy record with missing local file and present cloud skill: never allow
          // a populated previous baseline to turn absence into a cloud deletion.
          preserveRemoteIds.push(entry.id);
          deferredProtected.push({ ...entry });
        }
        continue;
      }
      let keepEntry = false;
      let excludeId = false;
      for (const match of existingMatches) {
        if (!isSafeRegularPath(match.file, root)) {
          keepEntry = true;
          excludeId = true;
          continue;
        }
        let currentContent: string;
        try {
          currentContent = fs.readFileSync(match.file, 'utf8');
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
          // Unreadable file: retain pending removal and keep it excluded until verified.
          keepEntry = true;
          excludeId = true;
          unlinkFailed = true;
          continue;
        }
        if (skillContentHash(currentContent) !== entry.contentHash) {
          // User edited or recreated this skill with new content: never delete it, and let
          // normal reconciliation sync the updated local file.
          continue;
        }
        if (recreatedInRemote) {
          // Peer has this skill ID in cloud while local disk still holds the obsolete
          // failed-to-delete or failed-to-overwrite copy: keep it excluded so the merge adopts
          // the peer's content and overwrites disk (clearing the pending entry once written).
          keepEntry = true;
          excludeId = true;
          continue;
        }
        if (entry.kind !== 'remove') {
          // Only explicit `'remove'` provenance may ever unlink a local file; failed overwrites
          // and ambiguous legacy records must ALSO be protected from three-way `removedByRemote`.
          preserveLocalIds.push(entry.id);
          deferredProtected.push({ ...entry });
          continue;
        }
        try {
          fs.unlinkSync(match.file);
          changed = true;
          if (match.folder) {
            try {
              if (fs.readdirSync(match.folder).length === 0) fs.rmdirSync(match.folder);
            } catch { /* Non-empty or already removed directory. */ }
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            keepEntry = true;
            excludeId = true;
            unlinkFailed = true;
          }
        }
      }
      if (keepEntry) remaining.push({ ...entry });
      if (excludeId) excludedIds.push(entry.id);
    }
    if (unlinkFailed) {
      warnings?.push('Could not update all personal skills for sync.');
    }
    return {
      changed,
      remaining,
      deferredProtected,
      excludedIds,
      deletedOverwriteIds,
      preserveRemoteIds,
      preserveLocalIds,
    };
  }

  private applyLocalUserSkills(
    incoming: Record<string, string>,
    previouslySyncedIds: string[],
    allowRemoval: boolean,
    replaceAll = false,
    warnings?: string[],
    skippedScopes?: Set<SnapshotScopeKey>,
    outcome?: { writeFailed?: boolean; enumerationFailed?: boolean; preservedIntervening?: boolean },
    preflightLocalSkills?: Readonly<Record<string, string>>,
  ): boolean {
    const library = this.getSkillLibrary();
    if (!library) return false;
    const root = library.roots.user;
    const enumerated = enumerateUserSkillFilesStrict(root);
    if (!enumerated.ok) {
      if (outcome) outcome.enumerationFailed = true;
      warnings?.push(enumerated.error);
      skippedScopes?.add('skills');
      return false;
    }
    let changed = false;
    let writeFailed = false;
    const failedIds: string[] = [];

    for (const [id, content] of Object.entries(incoming)) {
      if (!SKILL_NAME.test(id)) continue;
      if (!parseSkill(content, id, 'user')) continue;
      const existingMatches = enumerated.value.filter(entry => entry.id === id);
      const target = existingMatches[0]?.file || path.join(root, id, 'SKILL.md');
      if (!isSafeRegularPath(target, root)) {
        // Blocked or unusable destination (e.g. ENOTDIR when an extensionless file shares the
        // skill ID, or symlink): treat as a failed installation so the baseline never advances
        // over an uninstalled skill and subsequent pushes never delete the cloud copy.
        writeFailed = true;
        this.activeFailedSkillBaselineIds.add(id);
        if (preflightLocalSkills && Object.prototype.hasOwnProperty.call(preflightLocalSkills, id)) {
          this.activeFailedSkillRemovals.set(id, {
            contentHash: skillContentHash(preflightLocalSkills[id]!),
            kind: 'overwrite',
          });
          this.activeExcludedSkillRemovals.add(id);
        }
        continue;
      }
      let existingContent: string | null = null;
      let existingReadError = false;
      try {
        existingContent = fs.readFileSync(target, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          existingReadError = true;
        }
      }
      if (existingReadError) {
        // Never treat an unreadable existing file as absent (could overwrite user edits).
        // If we have a verified preflight copy, record an overwrite fingerprint so recovery
        // installs cloud content when unchanged while preserving any later user edit.
        writeFailed = true;
        this.activeFailedSkillBaselineIds.add(id);
        if (preflightLocalSkills && Object.prototype.hasOwnProperty.call(preflightLocalSkills, id)) {
          this.activeFailedSkillRemovals.set(id, {
            contentHash: skillContentHash(preflightLocalSkills[id]!),
            kind: 'overwrite',
          });
          this.activeExcludedSkillRemovals.add(id);
        }
        continue;
      }
      // If `id` was an excluded pending-removal/overwrite target, revalidate its fingerprint
      // right before overwriting disk so an intervening local edit is preserved.
      const pendingEntry = this.activeFailedSkillRemovals.get(id);
      if (pendingEntry) {
        if (existingContent === null) {
          if (pendingEntry.kind === 'overwrite') {
            // User explicitly deleted a pending-overwrite skill while sync was in flight: preserve
            // the deletion instead of recreating the file, and flag an intervening edit.
            this.activeFailedSkillRemovals.delete(id);
            this.activeExcludedSkillRemovals.delete(id);
            if (outcome) outcome.preservedIntervening = true;
            continue;
          }
        } else if (skillContentHash(existingContent) !== pendingEntry.contentHash) {
          this.activeFailedSkillRemovals.delete(id);
          this.activeExcludedSkillRemovals.delete(id);
          if (outcome) outcome.preservedIntervening = true;
          continue;
        }
      } else if (preflightLocalSkills !== undefined) {
        // Verify final disk content still matches the preflight snapshot (including expected
        // absence) so a user edit or newly created skill between preflight and commit is never
        // overwritten.
        const preflightContent = Object.prototype.hasOwnProperty.call(preflightLocalSkills, id)
          ? preflightLocalSkills[id]!
          : null;
        if (existingContent !== preflightContent) {
          if (outcome) outcome.preservedIntervening = true;
          continue;
        }
      }
      if (existingContent === content) {
        // Content already matches cloud (e.g. peer recreated skill with identical text).
        this.activeFailedSkillRemovals.delete(id);
        continue;
      }
      try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const temporary = path.join(path.dirname(target), `.skill-sync-${randomUUID()}.tmp`);
        let mode = 0o600;
        try { mode = fs.statSync(target).mode & 0o777; } catch { /* New file. */ }
        try {
          fs.writeFileSync(temporary, content, { flag: 'wx', mode });
          fs.renameSync(temporary, target);
        } finally {
          fs.rmSync(temporary, { force: true });
        }
        changed = true;
        // Overwriting an obsolete failed-to-delete skill with peer's recreated content clears its
        // pending removal entry so subsequent syncs treat it as a normal synced skill.
        this.activeFailedSkillRemovals.delete(id);
      } catch {
        writeFailed = true;
        this.activeFailedSkillBaselineIds.add(id);
        if (existingContent !== null) {
          // Record the unchanged local file's overwrite fingerprint independently of `replaceAll`
          // so retry installs the accepted cloud copy when unchanged while preserving user edits.
          this.activeFailedSkillRemovals.set(id, {
            contentHash: skillContentHash(existingContent),
            kind: 'overwrite',
          });
          this.activeExcludedSkillRemovals.add(id);
        }
      }
    }

    if (allowRemoval || replaceAll) {
      const incomingSet = new Set(Object.keys(incoming));
      const removalIds = replaceAll
        ? [...new Set(enumerated.value.map(entry => entry.id).filter(id => SKILL_NAME.test(id)))]
        : previouslySyncedIds;
      for (const oldId of removalIds) {
        if (incomingSet.has(oldId)) continue;
        const existingMatches = enumerated.value.filter(entry => entry.id === oldId);
        let failedContentHash: string | null = null;
        for (const match of existingMatches) {
          if (!isSafeRegularPath(match.file, root)) {
            writeFailed = true;
            this.activeFailedSkillBaselineIds.add(oldId);
            continue;
          }
          if (preflightLocalSkills !== undefined && !Object.prototype.hasOwnProperty.call(preflightLocalSkills, oldId)) {
            // Skill appeared on disk after preflight enumeration: preserve it instead of deleting!
            if (outcome) outcome.preservedIntervening = true;
            continue;
          }
          let contentHash: string | null = null;
          try {
            contentHash = skillContentHash(fs.readFileSync(match.file, 'utf8'));
          } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
            // Non-ENOENT read error (e.g. EACCES): NEVER fall through to unlinkSync on an
            // unreadable file. Record verified preflight fingerprint if available so recovery
            // removes the obsolete file instead of resurrecting it in cloud.
            writeFailed = true;
            this.activeFailedSkillBaselineIds.add(oldId);
            if (preflightLocalSkills && Object.prototype.hasOwnProperty.call(preflightLocalSkills, oldId)) {
              this.activeFailedSkillRemovals.set(oldId, {
                contentHash: skillContentHash(preflightLocalSkills[oldId]!),
                kind: 'remove',
              });
              this.activeExcludedSkillRemovals.add(oldId);
            }
            continue;
          }
          const expectedContent = preflightLocalSkills?.[oldId];
          if (expectedContent !== undefined && contentHash !== skillContentHash(expectedContent)) {
            if (outcome) outcome.preservedIntervening = true;
            continue;
          }
          try {
            fs.unlinkSync(match.file);
            changed = true;
            if (match.folder) {
              try {
                if (fs.readdirSync(match.folder).length === 0) fs.rmdirSync(match.folder);
              } catch { /* Non-empty or already removed directory. */ }
            }
          } catch (error) {
            // Ignore only ENOENT (already removed). Record the exact skill ID + content hash
            // in pendingSkillRemovals so future retries delete ONLY an unchanged obsolete file
            // and never touch newly edited or recreated local skills.
            if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
              failedContentHash = contentHash ?? failedContentHash;
              if (!failedIds.includes(oldId)) failedIds.push(oldId);
            }
          }
        }
        if (failedContentHash) {
          this.activeFailedSkillRemovals.set(oldId, {
            contentHash: failedContentHash,
            kind: 'remove',
          });
          this.activeExcludedSkillRemovals.add(oldId);
        }
      }
    }

    if (writeFailed) {
      if (outcome) outcome.writeFailed = true;
      warnings?.push('Could not update all personal skills for sync.');
      skippedScopes?.add('skills');
    }

    if (failedIds.length > 0 && !writeFailed) {
      warnings?.push('Could not update all personal skills for sync.');
    }

    return changed;
  }

  private async fetchCloudSnapshot(clerkToken: string): Promise<RelaySettingsSyncSnapshot> {
    const relayUrl = this.getRelayUrl().replace(/\/+$/, '');
    if (!relayUrl) throw new Error('Papilot Connect relay URL is not configured.');
    const response = await this.fetcher(`${relayUrl}/v1/client/settings-sync`, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${clerkToken}`,
        accept: 'application/json',
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(25_000),
    });
    if (response.status === 401) {
      throw Object.assign(new Error('Sign in to Papilot Connect to sync settings.'), { statusCode: 401 });
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw Object.assign(new Error(text || `Settings sync failed (${response.status}).`), { statusCode: 502 });
    }
    const data = await response.json() as Partial<RelaySettingsSyncSnapshot>;
    return {
      version: typeof data.version === 'number' ? data.version : 0,
      clearGeneration: typeof data.clearGeneration === 'number' && Number.isInteger(data.clearGeneration) && data.clearGeneration >= 0 ? data.clearGeneration : 0,
      payload: data.payload && typeof data.payload === 'object' ? data.payload as Record<string, unknown> : null,
      updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : null,
      updatedByDevice: typeof data.updatedByDevice === 'string' ? data.updatedByDevice : null,
    };
  }

  private async pushCloudSnapshot(
    clerkToken: string,
    body: {
      expectedVersion: number;
      updatedByDevice: string;
      payload: CloudSettingsSyncPayload;
    },
  ): Promise<
    | { ok: true; version: number; clearGeneration: number; updatedAt: string; updatedByDevice: string | null }
    | { ok: false; conflict: RelaySettingsSyncSnapshot }
  > {
    const relayUrl = this.getRelayUrl().replace(/\/+$/, '');
    if (!relayUrl) throw new Error('Papilot Connect relay URL is not configured.');
    const response = await this.fetcher(`${relayUrl}/v1/client/settings-sync`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${clerkToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(25_000),
    });
    if (response.status === 409) {
      const data = await response.json().catch(() => ({})) as Partial<RelaySettingsSyncSnapshot>;
      return {
        ok: false,
        conflict: {
          version: typeof data.version === 'number' ? data.version : 0,
          clearGeneration: typeof data.clearGeneration === 'number' && Number.isInteger(data.clearGeneration) && data.clearGeneration >= 0
            ? data.clearGeneration
            : 0,
          payload: data.payload && typeof data.payload === 'object' ? data.payload as Record<string, unknown> : null,
          updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : null,
          updatedByDevice: typeof data.updatedByDevice === 'string' ? data.updatedByDevice : null,
        },
      };
    }
    if (response.status === 413) {
      throw Object.assign(new Error('Synced settings exceed the cloud size limit (512 KB).'), { statusCode: 413 });
    }
    if (response.status === 401) {
      throw Object.assign(new Error('Sign in to Papilot Connect to sync settings.'), { statusCode: 401 });
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw Object.assign(new Error(text || `Settings sync failed (${response.status}).`), { statusCode: 502 });
    }
    const data = await response.json() as { version: number; clearGeneration?: number; updatedAt: string; updatedByDevice: string | null };
    return {
      ok: true,
      version: data.version,
      clearGeneration: typeof data.clearGeneration === 'number' && Number.isInteger(data.clearGeneration) && data.clearGeneration >= 0 ? data.clearGeneration : 0,
      updatedAt: data.updatedAt,
      updatedByDevice: data.updatedByDevice ?? null,
    };
  }

  private buildPayloadForPush(
    baseRemote: CloudSettingsSyncPayload,
    scopes: ConnectSettingsSyncScopes,
    clientSettings: Record<string, string | null> | undefined,
    preserveRemoteIfLocalEmpty: boolean,
    warnings?: string[],
    skippedScopes?: Set<SnapshotScopeKey>,
    excludedScopes?: ReadonlySet<SnapshotScopeKey>,
  ): CloudSettingsSyncPayload {
    const next: CloudSettingsSyncPayload = { ...baseRemote, schemaVersion: 1 };

    if (scopes.preferences && !excludedScopes?.has('preferences')) {
      const localClient = clientSettings ? sanitizeClientMap(clientSettings, CLIENT_PREFERENCE_SET) : undefined;
      const localServer = this.readLocalServerPreferences();
      next.preferences = {
        client: localClient ?? baseRemote.preferences?.client ?? {},
        server: localServer,
      };
    }
    if (scopes.shortcuts && !excludedScopes?.has('shortcuts')) {
      const localClient = clientSettings ? sanitizeClientMap(clientSettings, CLIENT_SHORTCUT_SET) : undefined;
      next.shortcuts = {
        client: localClient ?? baseRemote.shortcuts?.client ?? {},
      };
    }
    if (scopes.quickNotes && !excludedScopes?.has('quickNotes')) {
      if (
        preserveRemoteIfLocalEmpty
        && baseRemote.quickNotes !== undefined
        && baseRemote.quickNotes !== null
        && !validateQuickNotes(baseRemote.quickNotes)
      ) {
        warnings?.push('Quick notes exceed the sync limit.');
        skippedScopes?.add('quickNotes');
      } else {
        const localQuickNotes = this.readLocalQuickNotes();
        if (localQuickNotes !== undefined) {
          const valid = validateQuickNotes(localQuickNotes);
          if (!valid) {
            warnings?.push('Quick notes exceed the sync limit.');
            skippedScopes?.add('quickNotes');
          } else {
            next.quickNotes = valid;
          }
        } else if (!preserveRemoteIfLocalEmpty && Object.prototype.hasOwnProperty.call(baseRemote, 'quickNotes')) {
          next.quickNotes = null;
        }
      }
    }
    if (scopes.memory && !excludedScopes?.has('memory')) {
      const localMemoryRes = this.readLocalMemory();
      if (!localMemoryRes.ok) {
        warnings?.push(localMemoryRes.error);
        skippedScopes?.add('memory');
      } else if (localMemoryRes.value || !preserveRemoteIfLocalEmpty || !baseRemote.memory) {
        next.memory = localMemoryRes.value;
      }
    }
    if (scopes.skills && !excludedScopes?.has('skills')) {
      const remoteSkillsValidMap =
        preserveRemoteIfLocalEmpty
        && baseRemote.skills
        && typeof baseRemote.skills === 'object'
        && !Array.isArray(baseRemote.skills)
          ? baseRemote.skills
          : null;
      const remoteSkillsCheck = preserveRemoteIfLocalEmpty && baseRemote.skills !== undefined
        ? (remoteSkillsValidMap ? validateMergedSkills(remoteSkillsValidMap) : { ok: false as const, error: 'Could not read all personal skills for sync.' })
        : null;
      if (remoteSkillsCheck && !remoteSkillsCheck.ok) {
        warnings?.push(remoteSkillsCheck.error);
        skippedScopes?.add('skills');
      } else {
        const localSkillsRes = this.readLocalUserSkills();
        if (!localSkillsRes.ok) {
          warnings?.push(localSkillsRes.error);
          skippedScopes?.add('skills');
        } else {
          const candidateSkills: Record<string, string> = preserveRemoteIfLocalEmpty && remoteSkillsValidMap
            ? { ...remoteSkillsValidMap, ...localSkillsRes.value }
            : { ...localSkillsRes.value };
          if (baseRemote.skills && typeof baseRemote.skills === 'object' && !Array.isArray(baseRemote.skills)) {
            for (const id of this.activeExcludedSkillRemovals) {
              if (Object.prototype.hasOwnProperty.call(baseRemote.skills, id)) {
                candidateSkills[id] = baseRemote.skills[id]!;
              }
            }
          }
          const checkedSkills = validateMergedSkills(candidateSkills);
          if (!checkedSkills.ok) {
            warnings?.push(checkedSkills.error);
            skippedScopes?.add('skills');
          } else {
            next.skills = checkedSkills.value;
          }
        }
      }
    }

    return next;
  }

  private resolveActivityProjectName(event: ActivityEventRow, projectNames?: ReadonlyMap<string, string>): string | null {
    if (event.projectId) {
      const fromMap = projectNames?.get(event.projectId);
      if (fromMap) return fromMap;
      if (!projectNames) {
        const found = this.getStore()?.projects().find(p => p.id === event.projectId)?.name;
        if (found) return found;
      }
    }
    return typeof event.data?.projectName === 'string' && event.data.projectName.trim()
      ? event.data.projectName.trim()
      : null;
  }

  private activityEventFingerprint(
    event: ActivityEventRow,
    projectNames?: ReadonlyMap<string, string>,
    source: 'local' | 'remote' = 'local',
  ): string {
    const projectName = source === 'remote'
      ? (typeof event.data?.projectName === 'string' && event.data.projectName.trim()
        ? event.data.projectName.trim()
        : null)
      : this.resolveActivityProjectName(event, projectNames);
    return canonicalStringify({
      at: Math.round(event.at),
      kind: event.kind,
      projectId: event.projectId ?? null,
      taskId: event.taskId ?? null,
      agent: event.agent ?? null,
      model: event.model ?? null,
      undoneAt: event.undoneAt === null ? null : Math.round(event.undoneAt),
      data: sanitizeActivityDataForSync(event.kind, event.data, projectName),
    });
  }

  private async pullCloudActivityPage(
    clerkToken: string,
    afterSeq: number,
    limit: number,
  ): Promise<RelayActivityPullResponse | null> {
    const relayUrl = this.getRelayUrl().replace(/\/+$/, '');
    if (!relayUrl) throw new Error('Papilot Connect relay URL is not configured.');
    const response = await this.fetcher(
      `${relayUrl}/v1/client/activity-sync?afterSeq=${encodeURIComponent(String(afterSeq))}&limit=${encodeURIComponent(String(limit))}`,
      {
        method: 'GET',
        headers: {
          authorization: `Bearer ${clerkToken}`,
          accept: 'application/json',
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(25_000),
      },
    );
    if (response.status === 404) return null;
    if (response.status === 401) {
      throw Object.assign(new Error('Sign in to Papilot Connect to sync settings.'), { statusCode: 401 });
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw Object.assign(new Error(text || `Activity sync failed (${response.status}).`), { statusCode: 502 });
    }
    const raw = await response.json().catch(() => ({})) as Partial<RelayActivityPullResponse>;
    return {
      events: Array.isArray(raw.events) ? raw.events : [],
      nextSeq: typeof raw.nextSeq === 'number' && Number.isFinite(raw.nextSeq) ? raw.nextSeq : afterSeq,
      hasMore: Boolean(raw.hasMore),
      totalCount: typeof raw.totalCount === 'number' && Number.isFinite(raw.totalCount) ? raw.totalCount : 0,
    };
  }

  private async pushCloudActivityBatch(
    clerkToken: string,
    events: Array<{
      key: string;
      at: number;
      kind: string;
      projectId: string | null;
      projectName: string | null;
      taskId: string | null;
      agent: string | null;
      model: string | null;
      undoneAt: number | null;
      data: Record<string, unknown>;
    }>,
    expectedClearGeneration?: number,
  ): Promise<{ accepted: number; latestSeq: number; conflict?: false } | { conflict: true } | null> {
    const relayUrl = this.getRelayUrl().replace(/\/+$/, '');
    if (!relayUrl) throw new Error('Papilot Connect relay URL is not configured.');
    const response = await this.fetcher(`${relayUrl}/v1/client/activity-sync`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${clerkToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        deviceLabel: this.getDeviceLabel(),
        ...(expectedClearGeneration !== undefined ? { expectedClearGeneration } : {}),
        events,
      }),
      redirect: 'manual',
      signal: AbortSignal.timeout(25_000),
    });
    if (response.status === 404) return null;
    if (response.status === 409) return { conflict: true };
    if (response.status === 401) {
      throw Object.assign(new Error('Sign in to Papilot Connect to sync settings.'), { statusCode: 401 });
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw Object.assign(new Error(text || `Activity sync failed (${response.status}).`), { statusCode: 502 });
    }
    const raw = await response.json().catch(() => ({})) as { accepted?: number; latestSeq?: number };
    return {
      accepted: typeof raw.accepted === 'number' ? raw.accepted : events.length,
      latestSeq: typeof raw.latestSeq === 'number' ? raw.latestSeq : 0,
    };
  }

  private async syncActivityIncremental(
    clerkToken: string,
    file: StoredSyncFile,
    accountId: string,
    pushLocal: boolean,
    isStale: () => boolean,
    expectedClearGeneration?: number,
  ): Promise<{ activityLastSeq: number; importedCount: number; pushedCount: number; cloudCleared: boolean }> {
    const store = this.getStore();
    if (!file.scopes.statistics || !store || isStale()) {
      return { activityLastSeq: file.activityLastSeq, importedCount: 0, pushedCount: 0, cloudCleared: false };
    }
    const projectNames = new Map<string, string>(
      store.projects().map(project => [project.id, project.name]),
    );
    const fp = (event: ActivityEventRow, source: 'local' | 'remote' = 'local') =>
      this.activityEventFingerprint(event, projectNames, source);

    // 1. Pull all new/updated events incrementally in pages of ACTIVITY_SYNC_BATCH_SIZE.
    let cursor = file.activityLastSeq;
    let importedCount = 0;
    const MAX_ACTIVITY_PAGES = 200;
    const isCancelled = () => isStale() || Boolean(this.isSignOutLocked?.());
    for (let pageIndex = 0; pageIndex < MAX_ACTIVITY_PAGES; pageIndex += 1) {
      if (isCancelled()) return { activityLastSeq: cursor, importedCount, pushedCount: 0, cloudCleared: false };
      const page = await this.pullCloudActivityPage(clerkToken, cursor, ACTIVITY_SYNC_BATCH_SIZE);
      if (!page || isCancelled()) {
        return { activityLastSeq: cursor, importedCount, pushedCount: 0, cloudCleared: false };
      }
      if (page.events.length > 0) {
        const rows: ActivityEventRow[] = [];
        for (const wire of page.events) {
          if (!VALID_ACTIVITY_KINDS.has(wire.kind as ActivityEventKind)) continue;
          if (typeof wire.key !== 'string' || !wire.key.trim()) continue;
          if (typeof wire.at !== 'number' || !Number.isFinite(wire.at)) continue;
          if (wire.undoneAt !== null && wire.undoneAt !== undefined && (typeof wire.undoneAt !== 'number' || !Number.isFinite(wire.undoneAt))) continue;
          const data: Record<string, unknown> =
            wire.data && typeof wire.data === 'object' && !Array.isArray(wire.data)
              ? { ...wire.data }
              : {};
          if (wire.projectName && typeof data.projectName !== 'string') {
            data.projectName = wire.projectName;
          }
          rows.push({
            key: wire.key,
            at: wire.at,
            kind: wire.kind as ActivityEventKind,
            projectId: typeof wire.projectId === 'string' ? wire.projectId : null,
            taskId: typeof wire.taskId === 'string' ? wire.taskId : null,
            agent: typeof wire.agent === 'string' ? wire.agent : null,
            model: typeof wire.model === 'string' ? wire.model : null,
            undoneAt: wire.undoneAt === null || wire.undoneAt === undefined ? null : wire.undoneAt,
            data,
          });
        }
        importedCount += store.importSyncedActivityEvents(rows, fp, accountId);
      }
      if (page.nextSeq <= cursor) break;
      cursor = page.nextSeq;
      if (!page.hasMore || page.events.length === 0) break;
    }

    // 2. Push locally unsynced events in batches of ACTIVITY_SYNC_BATCH_SIZE (zero total cap!).
    // Note: never jump `cursor` to `res.latestSeq` here — another device may have written events
    // between our last pull and this push; leaving `cursor` at the last pulled `nextSeq` ensures
    // those concurrent events are picked up on the next pull while our own events deduplicate cleanly.
    let pushedCount = 0;
    if (pushLocal && !isCancelled()) {
      const unsynced = store.unsyncedActivityEvents(fp, accountId);
      for (let i = 0; i < unsynced.length; i += ACTIVITY_SYNC_BATCH_SIZE) {
        if (isCancelled()) break;
        const slice = unsynced.slice(i, i + ACTIVITY_SYNC_BATCH_SIZE);
        const batch = slice.map(({ event }) => {
          const projectName =
            (event.projectId ? projectNames.get(event.projectId) : undefined) ??
            (typeof event.data?.projectName === 'string' ? event.data.projectName : null);
          return {
            key: event.key,
            at: event.at,
            kind: event.kind,
            projectId: event.projectId ?? null,
            projectName: projectName ?? null,
            taskId: event.taskId ?? null,
            agent: event.agent ?? null,
            model: event.model ?? null,
            undoneAt: event.undoneAt ?? null,
            data: sanitizeActivityDataForSync(event.kind, event.data, projectName ?? null),
          };
        });
        const res = await this.pushCloudActivityBatch(clerkToken, batch, expectedClearGeneration);
        if (!res || isCancelled()) break;
        if (res.conflict) {
          return { activityLastSeq: cursor, importedCount, pushedCount, cloudCleared: true };
        }
        // Revalidate against fresh project metadata so a rename/removal during the upload
        // never acknowledges stale project names as synced.
        const latestProjectNames = new Map<string, string>(
          store.projects().map(project => [project.id, project.name]),
        );
        const latestFp = (event: ActivityEventRow) => this.activityEventFingerprint(event, latestProjectNames, 'local');
        store.markActivitySynced(slice.map(({ event, fingerprint }) => ({ key: event.key, fingerprint })), latestFp, accountId);
        pushedCount += res.accepted;
      }
    }

    return { activityLastSeq: cursor, importedCount, pushedCount, cloudCleared: false };
  }

  private async deleteCloudSnapshot(clerkToken: string): Promise<void> {
    const relayUrl = this.getRelayUrl().replace(/\/+$/, '');
    if (!relayUrl) throw new Error('Papilot Connect relay URL is not configured.');
    const response = await this.fetcher(`${relayUrl}/v1/client/settings-sync`, {
      method: 'DELETE',
      headers: {
        authorization: `Bearer ${clerkToken}`,
        accept: 'application/json',
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(25_000),
    });
    if (response.status === 401) {
      throw Object.assign(new Error('Sign in to Papilot Connect to sync settings.'), { statusCode: 401 });
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw Object.assign(new Error(text || `Settings sync failed (${response.status}).`), { statusCode: 502 });
    }
  }

  async previewCloud(clerkToken: string, options?: { expectedUserId?: string }): Promise<CloudSyncPreview> {
    if (!clerkToken) {
      throw Object.assign(new Error('Sign in to Papilot Connect to sync settings.'), { statusCode: 401 });
    }
    const accountId = this.resolveAccountId(clerkToken);
    this.assertSyncAccountAllowed?.(accountId, {
      expectedUserId: options?.expectedUserId,
      strictActiveSync: true,
    });
    const remote = await this.fetchCloudSnapshot(clerkToken);
    this.assertSyncAccountAllowed?.(accountId, {
      expectedUserId: options?.expectedUserId,
      strictActiveSync: true,
    });
    let hasCloudData = remote.version > 0 && Boolean(remote.payload);
    if (!hasCloudData) {
      const activityPeek = await this.pullCloudActivityPage(clerkToken, 0, 1).catch(() => null);
      if (activityPeek && activityPeek.totalCount > 0) {
        hasCloudData = true;
      }
    }
    return {
      hasCloudData,
      version: remote.version,
      clearGeneration: remote.clearGeneration ?? 0,
      updatedAt: remote.updatedAt,
      updatedByDevice: remote.updatedByDevice,
    };
  }

  async clearCloud(clerkToken: string, options?: { expectedUserId?: string }): Promise<ConnectSettingsSyncState> {
    const generation = this.syncGeneration;
    return this.serial(async () => {
      if (this.syncGeneration !== generation) {
        throw Object.assign(
          new Error('Sync settings changed while clearing cloud data. Try again.'),
          { statusCode: 409 },
        );
      }
      if (!clerkToken) {
        throw Object.assign(new Error('Sign in to Papilot Connect to sync settings.'), { statusCode: 401 });
      }
      const accountId = this.resolveAccountId(clerkToken);
      this.assertSyncAccountAllowed?.(accountId, {
        expectedUserId: options?.expectedUserId,
        strictActiveSync: true,
      });
      // Single atomic Relay DELETE clears settings tombstone, advances clearGeneration,
      // and deletes synced activity events in one Postgres transaction.
      await this.deleteCloudSnapshot(clerkToken);
      this.assertSyncAccountAllowed?.(accountId, {
        expectedUserId: options?.expectedUserId,
        strictActiveSync: true,
      });
      return this.resetSyncCursor();
    });
  }

  private captureLocalDiskSnapshot(): LocalDiskSnapshot {
    return {
      serverPrefs: this.readLocalServerPreferences(),
      quickNotes: this.readLocalQuickNotes(),
      memory: this.readLocalMemory(),
      skills: this.readLocalUserSkills(),
    };
  }

  /**
   * Commits an accepted merged cloud payload to local disk ONLY for scopes/entries that were not
   * concurrently edited locally while the upload was in flight. Any intervening local edit is
   * preserved untouched on disk and flagged so a follow-up sync reconciles it cleanly.
   */
  private commitAcceptedMergeToDisk(
    accepted: CloudSettingsSyncPayload,
    prePutLocal: LocalDiskSnapshot,
    scopes: ConnectSettingsSyncScopes,
    skippedScopes: Set<SnapshotScopeKey>,
    removedSkillIds: readonly string[],
    warnings?: string[],
    partialWriteScopes?: Set<SnapshotScopeKey>,
  ): { serverChanged: boolean; hasInterveningLocalEdits: boolean } {
    let serverChanged = false;
    let hasInterveningLocalEdits = false;

    if (scopes.preferences && !skippedScopes.has('preferences') && accepted.preferences) {
      const store = this.getStore();
      const currentServer = this.readLocalServerPreferences();
      let prefChanged = false;
      for (const key of SYNCED_SERVER_PREFERENCE_KEYS) {
        const prev = Object.prototype.hasOwnProperty.call(prePutLocal.serverPrefs, key)
          ? prePutLocal.serverPrefs[key]
          : undefined;
        const curr = Object.prototype.hasOwnProperty.call(currentServer, key)
          ? currentServer[key]
          : undefined;
        if (canonicalStringify(curr) !== canonicalStringify(prev)) {
          hasInterveningLocalEdits = true;
          continue;
        }
        const nextVal = Object.prototype.hasOwnProperty.call(accepted.preferences.server, key)
          ? accepted.preferences.server[key]
          : undefined;
        if (store && canonicalStringify(curr) !== canonicalStringify(nextVal)) {
          store.savePreference(key, nextVal);
          prefChanged = true;
        }
      }
      if (prefChanged) {
        serverChanged = true;
        this.onServerPreferencesChanged?.();
      }
    }

    if (scopes.quickNotes && !skippedScopes.has('quickNotes') && Object.prototype.hasOwnProperty.call(accepted, 'quickNotes')) {
      const currentNotes = this.readLocalQuickNotes();
      if (canonicalStringify(currentNotes) !== canonicalStringify(prePutLocal.quickNotes)) {
        // Merge intervening local quick-note edits per ID against the pre-PUT snapshot so
        // unrelated peer additions in `accepted.quickNotes` are applied locally instead of being
        // dropped and deleted on the follow-up push.
        const mergedIntervening = mergeThreeWayQuickNotes(
          prePutLocal.quickNotes ?? null,
          currentNotes ?? null,
          accepted.quickNotes ?? null,
          true,
        );
        if (mergedIntervening.ok) {
          if (this.applyLocalQuickNotes(mergedIntervening.value)) serverChanged = true;
          hasInterveningLocalEdits = true;
        } else {
          warnings?.push(mergedIntervening.error);
          skippedScopes.add('quickNotes');
        }
      } else if (this.applyLocalQuickNotes(accepted.quickNotes)) {
        serverChanged = true;
      }
    }

    if (scopes.memory && !skippedScopes.has('memory') && typeof accepted.memory === 'string') {
      const currentMemory = this.readLocalMemory();
      if (!currentMemory.ok) {
        warnings?.push(currentMemory.error);
        skippedScopes.add('memory');
      } else if (!prePutLocal.memory.ok) {
        warnings?.push(prePutLocal.memory.error);
        skippedScopes.add('memory');
      } else if (currentMemory.value !== prePutLocal.memory.value) {
        if (accepted.memory === prePutLocal.memory.value) {
          // Pure push with no remote memory changes to apply: keep the new local edit untouched.
          hasInterveningLocalEdits = true;
        } else {
          // Cloud accepted remote memory changes: merge them cleanly against prePutLocal.
          const remerged = mergeMemoryThreeWay(prePutLocal.memory.value, currentMemory.value, accepted.memory);
          if (Buffer.byteLength(remerged, 'utf8') > MAX_MEMORY_BYTES) {
            warnings?.push('Personal memory exceeds the sync size limit.');
            skippedScopes.add('memory');
            hasInterveningLocalEdits = true;
          } else {
            const memOutcome = this.tryApplyLocalMemory(remerged, warnings, skippedScopes, currentMemory.value);
            if (memOutcome === 'written') {
              serverChanged = true;
              hasInterveningLocalEdits = true;
            } else if (memOutcome === 'unchanged') {
              hasInterveningLocalEdits = true;
            } else {
              // Failed write or another intervening edit: skip advancing memory baseline so next sync reconciles cleanly.
              skippedScopes.add('memory');
              hasInterveningLocalEdits = true;
            }
          }
        }
      } else {
        const memOutcome = this.tryApplyLocalMemory(accepted.memory, warnings, skippedScopes, prePutLocal.memory.value);
        if (memOutcome === 'written') {
          serverChanged = true;
          this.activePendingReplaceLocalMemoryHash = null;
        } else if (memOutcome === 'unchanged') {
          this.activePendingReplaceLocalMemoryHash = null;
        } else if (memOutcome === 'failed') {
          this.activePendingReplaceLocalMemoryHash = skillContentHash(prePutLocal.memory.value);
        } else if (memOutcome === 'intervening') {
          hasInterveningLocalEdits = true;
          this.activePendingReplaceLocalMemoryHash = null;
          if (accepted.memory !== prePutLocal.memory.value) {
            // Disk changed right as we tried to write remote changes: skip advancing baseline so next sync merges cleanly.
            skippedScopes.add('memory');
          }
        }
      }
    }

    if (scopes.skills && !skippedScopes.has('skills') && accepted.skills) {
      const currentSkills = this.readLocalUserSkills();
      if (!currentSkills.ok) {
        warnings?.push(currentSkills.error);
        skippedScopes.add('skills');
      } else if (!prePutLocal.skills.ok) {
        warnings?.push(prePutLocal.skills.error);
        skippedScopes.add('skills');
      } else {
        const prevSkills = prePutLocal.skills.value;
        const currSkills = currentSkills.value;
        const safeIncoming: Record<string, string> = {};
        for (const [id, content] of Object.entries(accepted.skills)) {
          if (currSkills[id] !== prevSkills[id]) {
            hasInterveningLocalEdits = true;
            continue;
          }
          safeIncoming[id] = content;
        }
        for (const id of Object.keys(currSkills)) {
          if (!Object.prototype.hasOwnProperty.call(prevSkills, id)) {
            hasInterveningLocalEdits = true;
          }
        }
        const safeRemovals: string[] = [];
        for (const id of removedSkillIds) {
          if (currSkills[id] !== prevSkills[id]) {
            hasInterveningLocalEdits = true;
            continue;
          }
          safeRemovals.push(id);
        }
        const skillOutcome: { writeFailed?: boolean; enumerationFailed?: boolean; preservedIntervening?: boolean } = {};
        if (this.applyLocalUserSkills(safeIncoming, safeRemovals, safeRemovals.length > 0, false, warnings, skippedScopes, skillOutcome, prevSkills)) {
          serverChanged = true;
        }
        if (skillOutcome.preservedIntervening) {
          hasInterveningLocalEdits = true;
        }
        if (skillOutcome.writeFailed && !skillOutcome.enumerationFailed) {
          partialWriteScopes?.add('skills');
        }
      }
    }

    return { serverChanged, hasInterveningLocalEdits };
  }

  private applyRemotePayload(
    remotePayload: CloudSettingsSyncPayload,
    scopes: ConnectSettingsSyncScopes,
    previouslySyncedSkillIds: string[],
    allowSkillRemoval: boolean,
    replaceAllSkills = false,
    warnings?: string[],
    skippedScopes?: Set<SnapshotScopeKey>,
    excludedScopes?: ReadonlySet<SnapshotScopeKey>,
    partialWriteScopes?: Set<SnapshotScopeKey>,
  ): { appliedClientSettings: Record<string, string | null> | null; serverChanged: boolean; syncedSkillIds: string[]; preservedIntervening: boolean } {
    let serverChanged = false;
    let preservedIntervening = false;
    const appliedClient: Record<string, string | null> = {};
    let hasClientUpdates = false;

    if (scopes.preferences && !excludedScopes?.has('preferences') && remotePayload.preferences) {
      if (this.applyLocalServerPreferences(remotePayload.preferences.server)) serverChanged = true;
      for (const [key, value] of Object.entries(remotePayload.preferences.client)) {
        appliedClient[key] = value;
        hasClientUpdates = true;
      }
    }
    if (scopes.shortcuts && !excludedScopes?.has('shortcuts') && remotePayload.shortcuts) {
      for (const [key, value] of Object.entries(remotePayload.shortcuts.client)) {
        appliedClient[key] = value;
        hasClientUpdates = true;
      }
    }
    if (scopes.quickNotes && !excludedScopes?.has('quickNotes') && Object.prototype.hasOwnProperty.call(remotePayload, 'quickNotes')) {
      if (remotePayload.quickNotes === null) {
        if (this.applyLocalQuickNotes(null)) serverChanged = true;
      } else {
        const validRemote = validateQuickNotes(remotePayload.quickNotes);
        if (!validRemote) {
          warnings?.push('Quick notes exceed the sync limit.');
          skippedScopes?.add('quickNotes');
        } else if (this.applyLocalQuickNotes(validRemote)) {
          serverChanged = true;
        }
      }
    }
    if (scopes.memory && !excludedScopes?.has('memory') && typeof remotePayload.memory === 'string') {
      const localMem = this.readLocalMemory();
      if (!localMem.ok) {
        warnings?.push(localMem.error);
        skippedScopes?.add('memory');
      } else {
        const memOutcome = this.tryApplyLocalMemory(remotePayload.memory, warnings, skippedScopes, localMem.value);
        if (memOutcome === 'written') {
          serverChanged = true;
          this.activePendingReplaceLocalMemoryHash = null;
        } else if (memOutcome === 'unchanged') {
          this.activePendingReplaceLocalMemoryHash = null;
        } else if (memOutcome === 'failed') {
          this.activePendingReplaceLocalMemoryHash = skillContentHash(localMem.value);
        } else if (memOutcome === 'intervening') {
          preservedIntervening = true;
          this.activePendingReplaceLocalMemoryHash = null;
        }
      }
    }
    let syncedSkillIds = previouslySyncedSkillIds;
    if (scopes.skills && !excludedScopes?.has('skills') && remotePayload.skills) {
      const checkedSkills = validateMergedSkills(remotePayload.skills);
      const localCheck = this.readLocalUserSkills();
      if (!checkedSkills.ok) {
        warnings?.push(checkedSkills.error);
        skippedScopes?.add('skills');
      } else if (!localCheck.ok) {
        warnings?.push(localCheck.error);
        skippedScopes?.add('skills');
      } else {
        const skillOutcome: { writeFailed?: boolean; enumerationFailed?: boolean; preservedIntervening?: boolean } = {};
        if (this.applyLocalUserSkills(checkedSkills.value, previouslySyncedSkillIds, allowSkillRemoval, replaceAllSkills, warnings, skippedScopes, skillOutcome, localCheck.value)) {
          serverChanged = true;
        }
        if (skillOutcome.preservedIntervening) {
          preservedIntervening = true;
        }
        if (skillOutcome.writeFailed && !skillOutcome.enumerationFailed) {
          // Enumeration and removal pass already ran (individual failed unlinks and overwrites
          // are fingerprinted in pendingSkillRemovals); route retry to reconciliation rather than
          // re-running full-scope replaceAll so newly created/edited local skills survive.
          partialWriteScopes?.add('skills');
        }
        syncedSkillIds = Object.keys(checkedSkills.value).sort();
      }
    }

    return {
      appliedClientSettings: hasClientUpdates ? appliedClient : null,
      serverChanged,
      syncedSkillIds,
      preservedIntervening,
    };
  }

  /**
   * Collects local state FIRST and merges it non-destructively with `remote` for a first-time
   * "Merge" sync (no prior baseline): local-only keys, notes, memory, and skills are preserved
   * alongside cloud data rather than overwritten before collection.
   */
  private mergeInitialPayload(
    remote: CloudSettingsSyncPayload,
    scopes: ConnectSettingsSyncScopes,
    clientSettings: Record<string, string | null> | undefined,
    warnings?: string[],
    skippedScopes?: Set<SnapshotScopeKey>,
    excludedScopes?: ReadonlySet<SnapshotScopeKey>,
    commitLocal = true,
    interveningOrigin?: LocalDiskSnapshot,
    partialWriteScopes?: Set<SnapshotScopeKey>,
    sharedMemoryBaseline?: string,
    preAttemptRemoteMemory?: string,
  ): {
    mergedPayload: CloudSettingsSyncPayload;
    appliedClientSettings: Record<string, string | null> | null;
    serverChanged: boolean;
    syncedSkillIds: string[];
    removedSkillIds: string[];
    preservedIntervening: boolean;
  } {
    const next: CloudSettingsSyncPayload = { ...remote, schemaVersion: 1 };
    const appliedClient: Record<string, string | null> = {};
    let hasClientUpdates = false;
    let serverChanged = false;
    let preservedIntervening = false;

    if (scopes.preferences && !excludedScopes?.has('preferences')) {
      const remoteClient = remote.preferences?.client ?? {};
      const localClient = clientSettings ? sanitizeClientMap(clientSettings, CLIENT_PREFERENCE_SET) : {};
      const mergedClient: Record<string, string | null> = {};
      for (const key of SYNCED_CLIENT_PREFERENCE_KEYS) {
        const hasRemoteKey = Object.prototype.hasOwnProperty.call(remoteClient, key);
        const r = remoteClient[key] ?? null;
        const l = localClient[key] ?? null;
        if (r !== null) {
          mergedClient[key] = r;
          if (l !== r) {
            appliedClient[key] = r;
            hasClientUpdates = true;
          }
        } else if (l !== null) {
          mergedClient[key] = l;
        } else if (hasRemoteKey) {
          mergedClient[key] = null;
        }
      }

      const remoteServer = remote.preferences?.server ?? {};
      const localServer = this.readLocalServerPreferences();
      const mergedServer: Record<string, unknown> = {};
      const store = this.getStore();
      let serverPrefChanged = false;
      for (const key of SYNCED_SERVER_PREFERENCE_KEYS) {
        const hasR = Object.prototype.hasOwnProperty.call(remoteServer, key) && remoteServer[key] !== undefined;
        const hasL = Object.prototype.hasOwnProperty.call(localServer, key) && localServer[key] !== undefined;
        const origVal = interveningOrigin && Object.prototype.hasOwnProperty.call(interveningOrigin.serverPrefs, key)
          ? interveningOrigin.serverPrefs[key]
          : undefined;
        const localEditedDuringAttempt = Boolean(
          interveningOrigin
          && canonicalStringify(localServer[key]) !== canonicalStringify(origVal),
        );
        if (localEditedDuringAttempt) {
          if (hasL) mergedServer[key] = localServer[key];
        } else if (hasR) {
          mergedServer[key] = remoteServer[key];
          if (commitLocal && store && canonicalStringify(localServer[key]) !== canonicalStringify(remoteServer[key])) {
            store.savePreference(key, remoteServer[key]);
            serverPrefChanged = true;
          }
        } else if (hasL) {
          mergedServer[key] = localServer[key];
        }
      }
      if (serverPrefChanged) {
        serverChanged = true;
        this.onServerPreferencesChanged?.();
      }
      next.preferences = { client: mergedClient, server: mergedServer };
    }

    if (scopes.shortcuts && !excludedScopes?.has('shortcuts')) {
      const remoteClient = remote.shortcuts?.client ?? {};
      const localClient = clientSettings ? sanitizeClientMap(clientSettings, CLIENT_SHORTCUT_SET) : {};
      const mergedClient: Record<string, string | null> = {};
      for (const key of SYNCED_CLIENT_SHORTCUT_KEYS) {
        const hasRemoteKey = Object.prototype.hasOwnProperty.call(remoteClient, key);
        const r = remoteClient[key] ?? null;
        const l = localClient[key] ?? null;
        if (r !== null) {
          mergedClient[key] = r;
          if (l !== r) {
            appliedClient[key] = r;
            hasClientUpdates = true;
          }
        } else if (l !== null) {
          mergedClient[key] = l;
        } else if (hasRemoteKey) {
          mergedClient[key] = null;
        }
      }
      next.shortcuts = { client: mergedClient };
    }

    if (scopes.quickNotes && !excludedScopes?.has('quickNotes')) {
      const localQuickNotes = this.readLocalQuickNotes();
      const mergedNotesRes = mergeInitialQuickNotes(
        localQuickNotes,
        remote.quickNotes,
        Boolean(interveningOrigin),
        interveningOrigin?.quickNotes,
      );
      if (!mergedNotesRes.ok) {
        warnings?.push(mergedNotesRes.error);
        skippedScopes?.add('quickNotes');
      } else {
        if (commitLocal && this.applyLocalQuickNotes(mergedNotesRes.value)) serverChanged = true;
        if (mergedNotesRes.value !== null || Object.prototype.hasOwnProperty.call(remote, 'quickNotes')) {
          next.quickNotes = mergedNotesRes.value;
        }
      }
    }

    if (scopes.memory && !excludedScopes?.has('memory')) {
      const localMemoryRes = this.readLocalMemory();
      const remoteMemory = typeof remote.memory === 'string' ? remote.memory : '';
      if (!localMemoryRes.ok) {
        warnings?.push(localMemoryRes.error);
        skippedScopes?.add('memory');
      } else {
        const localMemory = localMemoryRes.value;
        const origMemory = interveningOrigin?.memory.ok ? interveningOrigin.memory.value : undefined;
        let combined: string;
        if (origMemory !== undefined && origMemory !== '' && localMemory === '') {
          // Explicit intervening local clear during Attempt 1 POST.
          combined = '';
        } else if (
          interveningOrigin
          && origMemory !== undefined
          && localMemory === origMemory
          && preAttemptRemoteMemory !== undefined
          && origMemory === preAttemptRemoteMemory
          && remoteMemory !== preAttemptRemoteMemory
        ) {
          // 409 retry where local and pre-attempt cloud were equal and peer updated/cleared cloud.
          if (origMemory !== '') this.activeDiscoveredSharedMemoryBaseline = origMemory;
          combined = remoteMemory;
        } else if (
          origMemory !== undefined
          && localMemory !== origMemory
          && remoteMemory === origMemory
        ) {
          // 409 retry where local replaced an originally equal memory while cloud stayed unchanged.
          combined = localMemory;
        } else if (
          interveningOrigin
          && origMemory !== undefined
          && origMemory !== ''
          && preAttemptRemoteMemory !== undefined
          && origMemory === preAttemptRemoteMemory
          && localMemory !== origMemory
          && remoteMemory !== origMemory
        ) {
          // 409 retry where initial local and cloud started identical and both sides edited
          // during Attempt 1 POST: use the identical pre-attempt document as diff3 base and
          // preserve it in case the subsequent disk commit fails.
          this.activeDiscoveredSharedMemoryBaseline = origMemory;
          combined = mergeMemoryThreeWay(origMemory, localMemory, remoteMemory);
        } else {
          combined = mergeMemoryInitial(localMemory, remoteMemory, sharedMemoryBaseline);
        }
        if (Buffer.byteLength(combined, 'utf8') > MAX_MEMORY_BYTES) {
          warnings?.push('Personal memory exceeds the sync size limit.');
          skippedScopes?.add('memory');
        } else {
          if (commitLocal && combined !== localMemory) {
            const memOutcome = this.tryApplyLocalMemory(combined, warnings, skippedScopes, localMemory);
            if (memOutcome === 'written') {
              serverChanged = true;
            } else if (memOutcome === 'intervening') {
              preservedIntervening = true;
              skippedScopes?.add('memory');
            }
          }
          next.memory = combined;
        }
      }
    }

    let syncedSkillIds = Object.keys(remote.skills ?? {}).sort();
    if (scopes.skills && !excludedScopes?.has('skills')) {
      const localSkillsRes = this.readLocalUserSkills();
      if (!localSkillsRes.ok) {
        warnings?.push(localSkillsRes.error);
        skippedScopes?.add('skills');
      } else {
        const remoteSkills = remote.skills ?? {};
        const mergedSkills: Record<string, string> = { ...localSkillsRes.value, ...remoteSkills };
        // Preserve any same-key local skill edited, added, or deleted while Attempt 1 PUT was in flight!
        if (interveningOrigin?.skills.ok) {
          const origSkills = interveningOrigin.skills.value;
          const allLocalIds = new Set([...Object.keys(origSkills), ...Object.keys(localSkillsRes.value)]);
          for (const id of allLocalIds) {
            const prev = origSkills[id];
            const curr = localSkillsRes.value[id];
            if (curr !== prev) {
              if (curr !== undefined) {
                mergedSkills[id] = curr;
              } else {
                delete mergedSkills[id];
              }
            }
          }
        }
        const checkedSkills = validateMergedSkills(mergedSkills);
        if (!checkedSkills.ok) {
          warnings?.push(checkedSkills.error);
          skippedScopes?.add('skills');
        } else {
          const skillOutcome: { writeFailed?: boolean; enumerationFailed?: boolean; preservedIntervening?: boolean } = {};
          if (commitLocal && this.applyLocalUserSkills(checkedSkills.value, [], false, false, warnings, skippedScopes, skillOutcome, localSkillsRes.value)) {
            serverChanged = true;
          }
          if (skillOutcome.preservedIntervening) {
            preservedIntervening = true;
          }
          if (skillOutcome.writeFailed && !skillOutcome.enumerationFailed) {
            partialWriteScopes?.add('skills');
          }
          next.skills = checkedSkills.value;
          syncedSkillIds = Object.keys(checkedSkills.value).sort();
        }
      }
    }

    return {
      mergedPayload: next,
      appliedClientSettings: hasClientUpdates ? appliedClient : null,
      serverChanged,
      syncedSkillIds,
      removedSkillIds: [],
      preservedIntervening,
    };
  }

  /**
   * Performs a per-key 3-way merge of local state against `base` (last synced snapshot)
   * and `remote` (newer cloud snapshot):
   * - Keys modified locally since `base` win locally and are pushed to cloud.
   * - Keys modified on `remote` while untouched locally are applied locally and preserved in the merged payload.
   */
  private applyAndMergeThreeWay(
    base: CloudSettingsSyncPayload,
    remote: CloudSettingsSyncPayload,
    scopes: ConnectSettingsSyncScopes,
    clientSettings: Record<string, string | null> | undefined,
    allowSkillRemoval: boolean,
    warnings?: string[],
    skippedScopes?: Set<SnapshotScopeKey>,
    pendingInitScopes?: ReadonlySet<SnapshotScopeKey>,
    excludedScopes?: ReadonlySet<SnapshotScopeKey>,
    commitLocal = true,
    interveningOrigin?: LocalDiskSnapshot,
    clientUninitialized = false,
    clientBaseline?: Record<string, string | null>,
    pendingReplaceLocalScopes?: ReadonlySet<SnapshotScopeKey>,
    partialWriteScopes?: Set<SnapshotScopeKey>,
    sharedMemoryBaseline?: string,
    preAttemptRemoteMemory?: string,
  ): {
    mergedPayload: CloudSettingsSyncPayload;
    appliedClientSettings: Record<string, string | null> | null;
    serverChanged: boolean;
    syncedSkillIds: string[];
    removedSkillIds: string[];
    preservedIntervening: boolean;
  } {
    const next: CloudSettingsSyncPayload = { ...remote, schemaVersion: 1 };
    const appliedClient: Record<string, string | null> = {};
    let hasClientUpdates = false;
    let serverChanged = false;
    let preservedIntervening = false;
    const removedSkillIds: string[] = [];

    const replaceLocalScopes = pendingReplaceLocalScopes ?? new Set<SnapshotScopeKey>();
    if (replaceLocalScopes.size > 0) {
      const singleReplaceScopes: ConnectSettingsSyncScopes = {
        preferences: scopes.preferences && replaceLocalScopes.has('preferences') && !excludedScopes?.has('preferences'),
        shortcuts: scopes.shortcuts && replaceLocalScopes.has('shortcuts') && !excludedScopes?.has('shortcuts'),
        quickNotes: scopes.quickNotes && replaceLocalScopes.has('quickNotes') && !excludedScopes?.has('quickNotes'),
        memory: scopes.memory && replaceLocalScopes.has('memory') && !excludedScopes?.has('memory'),
        skills: scopes.skills && replaceLocalScopes.has('skills') && !excludedScopes?.has('skills'),
        statistics: false,
      };
      if (commitLocal) {
        const applied = this.applyRemotePayload(
          remote,
          singleReplaceScopes,
          [],
          true,
          true,
          warnings,
          skippedScopes,
          excludedScopes,
          partialWriteScopes,
        );
        if (applied.serverChanged) serverChanged = true;
        if (applied.preservedIntervening) preservedIntervening = true;
        if (applied.appliedClientSettings) {
          Object.assign(appliedClient, applied.appliedClientSettings);
          hasClientUpdates = true;
        }
      } else {
        // Deferred commit (auto/push): retain full cloud replacement intent once the skipped
        // scope becomes valid/readable, scheduling local-only skills for removal on commit.
        if (singleReplaceScopes.preferences && remote.preferences) {
          for (const [key, value] of Object.entries(remote.preferences.client)) {
            appliedClient[key] = value;
            hasClientUpdates = true;
          }
        }
        if (singleReplaceScopes.shortcuts && remote.shortcuts) {
          for (const [key, value] of Object.entries(remote.shortcuts.client)) {
            appliedClient[key] = value;
            hasClientUpdates = true;
          }
        }
        if (singleReplaceScopes.quickNotes && Object.prototype.hasOwnProperty.call(remote, 'quickNotes')) {
          if (remote.quickNotes !== null && !validateQuickNotes(remote.quickNotes)) {
            warnings?.push('Quick notes exceed the sync limit.');
            skippedScopes?.add('quickNotes');
          } else if (interveningOrigin) {
            const currNotes = this.readLocalQuickNotes();
            if (canonicalStringify(currNotes) !== canonicalStringify(interveningOrigin.quickNotes)) {
              const mergedNotes = mergeThreeWayQuickNotes(
                interveningOrigin.quickNotes ?? null,
                currNotes ?? null,
                remote.quickNotes ?? null,
                true,
              );
              if (mergedNotes.ok) {
                next.quickNotes = mergedNotes.value;
              } else {
                warnings?.push(mergedNotes.error);
                skippedScopes?.add('quickNotes');
              }
            }
          }
        }
        if (singleReplaceScopes.memory && typeof remote.memory === 'string' && interveningOrigin) {
          if (!interveningOrigin.memory.ok) {
            warnings?.push(interveningOrigin.memory.error);
            skippedScopes?.add('memory');
          } else {
            const currMem = this.readLocalMemory();
            if (!currMem.ok) {
              warnings?.push(currMem.error);
              skippedScopes?.add('memory');
            } else if (currMem.value !== interveningOrigin.memory.value) {
              next.memory = currMem.value;
            }
          }
        }
        if (singleReplaceScopes.skills && remote.skills) {
          const checkedSkills = validateMergedSkills(remote.skills);
          const localCheck = this.readLocalUserSkills();
          if (!checkedSkills.ok) {
            warnings?.push(checkedSkills.error);
            skippedScopes?.add('skills');
          } else if (!localCheck.ok) {
            warnings?.push(localCheck.error);
            skippedScopes?.add('skills');
          } else if (interveningOrigin && !interveningOrigin.skills.ok) {
            warnings?.push(interveningOrigin.skills.error);
            skippedScopes?.add('skills');
          } else {
            const originSkills = interveningOrigin?.skills.ok ? interveningOrigin.skills.value : null;
            if (originSkills) {
              // On a 409 retry during deferred replacement, compare current local skills against
              // the original pre-POST snapshot (`originSkills`): preserve intervening additions,
              // edits, and deletions, and only schedule unmodified pre-POST local-only skills.
              const mergedSkills: Record<string, string> = { ...checkedSkills.value };
              for (const [id, currContent] of Object.entries(localCheck.value)) {
                if (originSkills[id] !== currContent) {
                  mergedSkills[id] = currContent;
                } else if (!Object.prototype.hasOwnProperty.call(checkedSkills.value, id)) {
                  removedSkillIds.push(id);
                }
              }
              for (const id of Object.keys(originSkills)) {
                if (!Object.prototype.hasOwnProperty.call(localCheck.value, id)) {
                  delete mergedSkills[id];
                }
              }
              const checkedMerged = validateMergedSkills(mergedSkills);
              if (!checkedMerged.ok) {
                warnings?.push(checkedMerged.error);
                skippedScopes?.add('skills');
              } else {
                next.skills = checkedMerged.value;
              }
            } else {
              next.skills = checkedSkills.value;
              for (const id of Object.keys(localCheck.value)) {
                if (!Object.prototype.hasOwnProperty.call(checkedSkills.value, id)) {
                  removedSkillIds.push(id);
                }
              }
            }
          }
        }
      }
    }

    const initScopes = pendingInitScopes ?? new Set<SnapshotScopeKey>();
    if (initScopes.size > 0) {
      const singleInitScopes: ConnectSettingsSyncScopes = {
        preferences: scopes.preferences && initScopes.has('preferences') && !replaceLocalScopes.has('preferences') && !excludedScopes?.has('preferences'),
        shortcuts: scopes.shortcuts && initScopes.has('shortcuts') && !replaceLocalScopes.has('shortcuts') && !excludedScopes?.has('shortcuts'),
        quickNotes: scopes.quickNotes && initScopes.has('quickNotes') && !replaceLocalScopes.has('quickNotes') && !excludedScopes?.has('quickNotes'),
        memory: scopes.memory && initScopes.has('memory') && !replaceLocalScopes.has('memory') && !excludedScopes?.has('memory'),
        skills: scopes.skills && initScopes.has('skills') && !replaceLocalScopes.has('skills') && !excludedScopes?.has('skills'),
        statistics: false,
      };
      const initResult = this.mergeInitialPayload(remote, singleInitScopes, clientSettings, warnings, skippedScopes, excludedScopes, commitLocal, interveningOrigin, partialWriteScopes, sharedMemoryBaseline, preAttemptRemoteMemory);
      if (initResult.serverChanged) serverChanged = true;
      if (initResult.preservedIntervening) preservedIntervening = true;
      if (initResult.appliedClientSettings) {
        Object.assign(appliedClient, initResult.appliedClientSettings);
        hasClientUpdates = true;
      }
      if (singleInitScopes.preferences) next.preferences = initResult.mergedPayload.preferences;
      if (singleInitScopes.shortcuts) next.shortcuts = initResult.mergedPayload.shortcuts;
      if (singleInitScopes.quickNotes) next.quickNotes = initResult.mergedPayload.quickNotes;
      if (singleInitScopes.memory) next.memory = initResult.mergedPayload.memory;
      if (singleInitScopes.skills) next.skills = initResult.mergedPayload.skills;
    }

    const browserBasePrefs = clientBaseline ? sanitizeClientMap(clientBaseline, CLIENT_PREFERENCE_SET) : undefined;
    if (scopes.preferences && !initScopes.has('preferences') && !replaceLocalScopes.has('preferences') && !excludedScopes?.has('preferences')) {
      const baseClient = base.preferences?.client ?? {};
      const hasRemotePrefs = Boolean(remote.preferences);
      const remoteClient = hasRemotePrefs ? (remote.preferences?.client ?? {}) : baseClient;
      const localClient = clientSettings ? sanitizeClientMap(clientSettings, CLIENT_PREFERENCE_SET) : undefined;
      const mergedClient: Record<string, string | null> = {};
      for (const key of SYNCED_CLIENT_PREFERENCE_KEYS) {
        const hasRemoteKey = hasRemotePrefs && Object.prototype.hasOwnProperty.call(remoteClient, key);
        const hasBaseKey = Object.prototype.hasOwnProperty.call(baseClient, key);
        const r = hasRemotePrefs ? (remoteClient[key] ?? null) : (baseClient[key] ?? null);
        // Use this browser's own per-origin baseline when supplied so another browser's newer
        // server-cursor advance never causes this browser's unchanged value to overwrite cloud.
        const b = browserBasePrefs ? (browserBasePrefs[key] ?? null) : (baseClient[key] ?? null);
        const hasLocal = localClient !== undefined && Object.prototype.hasOwnProperty.call(localClient, key);
        const l = hasLocal ? (localClient[key] ?? null) : b;
        if (clientUninitialized) {
          // Fresh browser origin: preserve explicit cloud `null` (do NOT fall back to old baseline `b`),
          // adopt cloud/baseline non-null values, and keep local-only values when cloud is absent.
          if (hasRemoteKey) {
            mergedClient[key] = remoteClient[key] ?? null;
            if (l !== (remoteClient[key] ?? null)) {
              appliedClient[key] = remoteClient[key] ?? null;
              hasClientUpdates = true;
            }
          } else if (!hasRemotePrefs && hasBaseKey && baseClient[key] !== null) {
            mergedClient[key] = baseClient[key]!;
            if (l !== baseClient[key]) {
              appliedClient[key] = baseClient[key]!;
              hasClientUpdates = true;
            }
          } else if (l !== null) {
            mergedClient[key] = l;
          }
        } else if (l !== b) {
          mergedClient[key] = l;
        } else if ((hasRemotePrefs || browserBasePrefs) && r !== b) {
          mergedClient[key] = r;
          appliedClient[key] = r;
          hasClientUpdates = true;
        } else if (hasRemoteKey || hasBaseKey || hasLocal) {
          mergedClient[key] = b;
        }
      }

      const baseServer = base.preferences?.server ?? {};
      const remoteServer = hasRemotePrefs ? (remote.preferences?.server ?? {}) : baseServer;
      const localServer = this.readLocalServerPreferences();
      const mergedServer: Record<string, unknown> = {};
      const store = this.getStore();
      let serverPrefChanged = false;
      for (const key of SYNCED_SERVER_PREFERENCE_KEYS) {
        const b = Object.prototype.hasOwnProperty.call(baseServer, key) ? baseServer[key] : undefined;
        const r = Object.prototype.hasOwnProperty.call(remoteServer, key) ? remoteServer[key] : undefined;
        const l = Object.prototype.hasOwnProperty.call(localServer, key) ? localServer[key] : undefined;
        if (canonicalStringify(l) !== canonicalStringify(b)) {
          if (l !== undefined) mergedServer[key] = l;
        } else if (hasRemotePrefs && canonicalStringify(r) !== canonicalStringify(b)) {
          if (commitLocal && store) {
            store.savePreference(key, r);
            serverPrefChanged = true;
          }
          if (r !== undefined) mergedServer[key] = r;
        } else if (l !== undefined) {
          mergedServer[key] = l;
        }
      }
      if (serverPrefChanged) {
        serverChanged = true;
        this.onServerPreferencesChanged?.();
      }
      next.preferences = { client: mergedClient, server: mergedServer };
    }

    const browserBaseShortcuts = clientBaseline ? sanitizeClientMap(clientBaseline, CLIENT_SHORTCUT_SET) : undefined;
    if (scopes.shortcuts && !initScopes.has('shortcuts') && !replaceLocalScopes.has('shortcuts') && !excludedScopes?.has('shortcuts')) {
      const baseClient = base.shortcuts?.client ?? {};
      const hasRemoteShortcuts = Boolean(remote.shortcuts);
      const remoteClient = hasRemoteShortcuts ? (remote.shortcuts?.client ?? {}) : baseClient;
      const localClient = clientSettings ? sanitizeClientMap(clientSettings, CLIENT_SHORTCUT_SET) : undefined;
      const mergedClient: Record<string, string | null> = {};
      for (const key of SYNCED_CLIENT_SHORTCUT_KEYS) {
        const hasRemoteKey = hasRemoteShortcuts && Object.prototype.hasOwnProperty.call(remoteClient, key);
        const hasBaseKey = Object.prototype.hasOwnProperty.call(baseClient, key);
        const r = hasRemoteShortcuts ? (remoteClient[key] ?? null) : (baseClient[key] ?? null);
        const b = browserBaseShortcuts ? (browserBaseShortcuts[key] ?? null) : (baseClient[key] ?? null);
        const hasLocal = localClient !== undefined && Object.prototype.hasOwnProperty.call(localClient, key);
        const l = hasLocal ? (localClient[key] ?? null) : b;
        if (clientUninitialized) {
          if (hasRemoteKey) {
            mergedClient[key] = remoteClient[key] ?? null;
            if (l !== (remoteClient[key] ?? null)) {
              appliedClient[key] = remoteClient[key] ?? null;
              hasClientUpdates = true;
            }
          } else if (!hasRemoteShortcuts && hasBaseKey && baseClient[key] !== null) {
            mergedClient[key] = baseClient[key]!;
            if (l !== baseClient[key]) {
              appliedClient[key] = baseClient[key]!;
              hasClientUpdates = true;
            }
          } else if (l !== null) {
            mergedClient[key] = l;
          }
        } else if (l !== b) {
          mergedClient[key] = l;
        } else if ((hasRemoteShortcuts || browserBaseShortcuts) && r !== b) {
          mergedClient[key] = r;
          appliedClient[key] = r;
          hasClientUpdates = true;
        } else if (hasRemoteKey || hasBaseKey || hasLocal) {
          mergedClient[key] = b;
        }
      }
      next.shortcuts = { client: mergedClient };
    }

    if (scopes.quickNotes && !initScopes.has('quickNotes') && !replaceLocalScopes.has('quickNotes') && !excludedScopes?.has('quickNotes')) {
      const l = this.readLocalQuickNotes();
      const hasRemote = Object.prototype.hasOwnProperty.call(remote, 'quickNotes');
      const mergedNotes = mergeThreeWayQuickNotes(base.quickNotes, l, remote.quickNotes, hasRemote);
      if (!mergedNotes.ok) {
        warnings?.push(mergedNotes.error);
        skippedScopes?.add('quickNotes');
      } else {
        const currentLocalNorm = l === undefined ? null : l;
        if (commitLocal && canonicalStringify(mergedNotes.value) !== canonicalStringify(currentLocalNorm)) {
          if (this.applyLocalQuickNotes(mergedNotes.value)) serverChanged = true;
        }
        if (mergedNotes.value !== null || hasRemote || Object.prototype.hasOwnProperty.call(base, 'quickNotes')) {
          next.quickNotes = mergedNotes.value;
        }
      }
    }

    if (scopes.memory && !initScopes.has('memory') && !replaceLocalScopes.has('memory') && !excludedScopes?.has('memory')) {
      const b = typeof base.memory === 'string' ? base.memory : '';
      const localMemoryRes = this.readLocalMemory();
      const r = typeof remote.memory === 'string' ? remote.memory : b;
      if (!localMemoryRes.ok) {
        warnings?.push(localMemoryRes.error);
        skippedScopes?.add('memory');
      } else {
        const l = localMemoryRes.value;
        const combined = mergeMemoryThreeWay(b, l, r);
        if (Buffer.byteLength(combined, 'utf8') > MAX_MEMORY_BYTES) {
          warnings?.push('Personal memory exceeds the sync size limit.');
          skippedScopes?.add('memory');
        } else {
          if (commitLocal && combined !== l) {
            const memOutcome = this.tryApplyLocalMemory(combined, warnings, skippedScopes, l);
            if (memOutcome === 'written') {
              serverChanged = true;
            } else if (memOutcome === 'intervening') {
              preservedIntervening = true;
              skippedScopes?.add('memory');
            }
          }
          next.memory = combined;
        }
      }
    }

    let syncedSkillIds = Object.keys(next.skills ?? remote.skills ?? base.skills ?? {}).sort();
    if (scopes.skills && !initScopes.has('skills') && !replaceLocalScopes.has('skills') && !excludedScopes?.has('skills')) {
      const remoteSkillsCheck = remote.skills ? validateMergedSkills(remote.skills) : null;
      if (remoteSkillsCheck && !remoteSkillsCheck.ok) {
        warnings?.push(remoteSkillsCheck.error);
        skippedScopes?.add('skills');
      } else {
        const baseSkills = base.skills ?? {};
        const localSkillsRes = this.readLocalUserSkills();
        if (!localSkillsRes.ok) {
          warnings?.push(localSkillsRes.error);
          skippedScopes?.add('skills');
        } else {
          const localSkills = localSkillsRes.value;
          const hasRemoteSkills = Boolean(remote.skills);
          const remoteSkills = hasRemoteSkills ? (remote.skills ?? {}) : baseSkills;
          const mergedSkills: Record<string, string> = {};
          const removedByRemote: string[] = [];
          const allIds = new Set([
            ...Object.keys(baseSkills),
            ...Object.keys(localSkills),
            ...Object.keys(remoteSkills),
          ]);
          for (const id of allIds) {
            const b = baseSkills[id];
            const l = localSkills[id];
            const r = remoteSkills[id];
            if (this.activeDeletedOverwriteSkillIds.has(id)) {
              // User explicitly deleted a skill whose previous overwrite failed: preserve that
              // deletion so pull flags pending local changes and push removes it from cloud.
              continue;
            }
            if (this.activePreserveRemoteSkillIds.has(id)) {
              // Ambiguous legacy record with absent local file: never turn absence into a cloud deletion.
              if (r !== undefined) mergedSkills[id] = r;
              else if (l !== undefined) mergedSkills[id] = l;
              continue;
            }
            if (this.activePreserveLocalSkillIds.has(id)) {
              // Overwrite or ambiguous legacy record with absent cloud copy: never unlink local disk.
              if (l !== undefined) mergedSkills[id] = l;
              else if (r !== undefined) mergedSkills[id] = r;
              continue;
            }
            if (this.activeExcludedSkillRemovals.has(id)) {
              // Local disk still holds an unchanged obsolete copy (from a prior failed unlink or
              // failed overwrite): never interpret its exclusion as a local deletion — always
              // adopt the current remote state.
              if (r !== undefined) {
                mergedSkills[id] = r;
              }
              continue;
            }
            if (l !== b) {
              if (l !== undefined) mergedSkills[id] = l;
            } else if (r !== b) {
              if (r !== undefined) {
                mergedSkills[id] = r;
              } else if (allowSkillRemoval) {
                removedByRemote.push(id);
              } else if (l !== undefined) {
                mergedSkills[id] = l;
              }
            } else if (l !== undefined) {
              mergedSkills[id] = l;
            }
          }
          const checkedSkills = validateMergedSkills(mergedSkills);
          if (!checkedSkills.ok) {
            warnings?.push(checkedSkills.error);
            skippedScopes?.add('skills');
          } else {
            removedSkillIds.push(...removedByRemote);
            const skillOutcome: { writeFailed?: boolean; enumerationFailed?: boolean; preservedIntervening?: boolean } = {};
            if (commitLocal && this.applyLocalUserSkills(checkedSkills.value, removedByRemote, removedByRemote.length > 0, false, warnings, skippedScopes, skillOutcome, localSkills)) {
              serverChanged = true;
            }
            if (skillOutcome.preservedIntervening) {
              preservedIntervening = true;
            }
            if (skillOutcome.writeFailed && !skillOutcome.enumerationFailed) {
              partialWriteScopes?.add('skills');
            }
            next.skills = checkedSkills.value;
            syncedSkillIds = Object.keys(checkedSkills.value).sort();
          }
        }
      }
    }

    return {
      mergedPayload: next,
      appliedClientSettings: hasClientUpdates ? appliedClient : null,
      serverChanged,
      syncedSkillIds,
      removedSkillIds,
      preservedIntervening,
    };
  }

  private reconcileClientSettingsForSameVersion(
    baselinePayload: CloudSettingsSyncPayload,
    scopes: ConnectSettingsSyncScopes,
    skippedScopes: ReadonlySet<SnapshotScopeKey>,
    rawClientSettings: Record<string, string | null> | undefined,
    clientUninitialized: boolean,
    rawClientBaseline: Record<string, string | null> | undefined,
  ): {
    effectiveClientSettings: Record<string, string | null> | undefined;
    appliedClientSettings: Record<string, string | null> | null;
  } {
    if (!rawClientSettings) {
      return { effectiveClientSettings: undefined, appliedClientSettings: null };
    }
    if (!clientUninitialized && !rawClientBaseline) {
      return { effectiveClientSettings: rawClientSettings, appliedClientSettings: null };
    }
    const hydrated: Record<string, string | null> = {};
    const applied: Record<string, string | null> = {};
    let hasApplied = false;

    const reconcileScope = (
      enabled: boolean,
      keys: readonly string[],
      allowedSet: Set<string>,
      cloudMap: Record<string, string | null> | undefined,
    ) => {
      if (!enabled) return;
      const baseClient = cloudMap ?? {};
      const localClient = sanitizeClientMap(rawClientSettings, allowedSet);
      const browserBase = rawClientBaseline ? sanitizeClientMap(rawClientBaseline, allowedSet) : undefined;
      for (const key of keys) {
        const hasCloud = Object.prototype.hasOwnProperty.call(baseClient, key);
        const c = hasCloud ? (baseClient[key] ?? null) : null;
        const hasLocal = Object.prototype.hasOwnProperty.call(localClient, key);
        const l = hasLocal ? (localClient[key] ?? null) : null;
        if (clientUninitialized) {
          // Fresh browser origin: adopt cloud/baseline value (including explicit cloud `null`),
          // and keep local-only non-null values when cloud doesn't specify the key.
          if (hasCloud) {
            hydrated[key] = c;
            if (l !== c) {
              applied[key] = c;
              hasApplied = true;
            }
          } else if (l !== null) {
            hydrated[key] = l;
          }
        } else if (browserBase) {
          // Known browser profile sharing a backend: compare against this browser's own baseline
          // so another browser's update on the same backend is pulled instead of overwritten.
          const b = browserBase[key] ?? null;
          if (l !== b) {
            hydrated[key] = l;
          } else if (c !== b) {
            if (hasCloud || c !== null) {
              hydrated[key] = c;
            }
            applied[key] = c;
            hasApplied = true;
          } else if (hasCloud || hasLocal) {
            hydrated[key] = b;
          }
        }
      }
    };

    reconcileScope(
      scopes.preferences && !skippedScopes.has('preferences'),
      SYNCED_CLIENT_PREFERENCE_KEYS,
      CLIENT_PREFERENCE_SET,
      baselinePayload.preferences?.client,
    );
    reconcileScope(
      scopes.shortcuts && !skippedScopes.has('shortcuts'),
      SYNCED_CLIENT_SHORTCUT_KEYS,
      CLIENT_SHORTCUT_SET,
      baselinePayload.shortcuts?.client,
    );

    return {
      effectiveClientSettings: hydrated,
      appliedClientSettings: hasApplied ? applied : null,
    };
  }

  async syncNow(input: {
    clerkToken: string;
    expectedUserId?: string;
    expectedClearGeneration?: number;
    mode: 'auto' | 'pull' | 'push';
    strategy?: SyncStrategy;
    activate?: boolean;
    clientSettings?: Record<string, string | null>;
    clientBaseline?: Record<string, string | null>;
    clientUninitialized?: boolean;
  }): Promise<SyncNowResult> {
    const generation = this.syncGeneration;
    const isStale = () => this.syncGeneration !== generation;
    const staleNoop = (): SyncNowResult => ({
      action: 'noop',
      state: this.status(),
      appliedClientSettings: null,
      syncedClientBaseline: null,
      serverChanged: false,
    });
    return this.serial(async () => {
      if (isStale()) return staleNoop();
      if (this.isSignOutLocked?.()) {
        throw Object.assign(new Error('Sign-out is in progress. Try again in a moment.'), {
          statusCode: 409,
          bypassStaleCheck: true,
        });
      }
      const rawFile = this.loadFile();
      // Reject all background pulls and pushes while sync is disabled; only an explicit
      // user-initiated `activate: true` call may perform initial sync and enable sync.
      if (!rawFile.enabled && !input.activate) {
        return {
          action: 'noop',
          state: this.toPublicState(rawFile),
          appliedClientSettings: null,
          syncedClientBaseline: null,
          serverChanged: false,
        };
      }
      if (!input.clerkToken) {
        throw Object.assign(new Error('Sign in to Papilot Connect to sync settings.'), { statusCode: 401 });
      }
      const activate = input.activate === true;
      const clientUninitialized = input.clientUninitialized === true;
      const accountId = this.resolveAccountId(input.clerkToken);
      // Validate against active OAuth identity, active link owner, active sync owner (always
      // strict in browser mode so a stale tab's background pull can never reset another account's
      // active cursor), and caller's expectedUserId BEFORE changing local state or touching Relay.
      this.assertSyncAccountAllowed?.(accountId, {
        expectedUserId: input.expectedUserId,
        strictActiveSync: true,
      });
      const warnings: string[] = [];
      const skippedScopes = new Set<SnapshotScopeKey>();
      const formatWarnings = () => {
        const unique = [...new Set(warnings.filter(Boolean))];
        return unique.length > 0 ? unique.join(' ') : null;
      };
      // Bind sync consent strictly to the account: if a different account is now signed in
      // and this is not an explicit user activation, disable sync and clear previous account state
      // immediately before reading or uploading anything.
      if (rawFile.accountId && rawFile.accountId !== accountId && !activate) {
        const resetState = this.resetSyncCursor();
        return {
          action: 'noop',
          state: resetState,
          appliedClientSettings: null,
          syncedClientBaseline: null,
          serverChanged: false,
        };
      }
      // Track the most recently committed settings cursor so a subsequent failure never rolls back
      // an already-applied settings baseline, plus any in-flight initial-merge memory target so a
      // lost POST response never causes duplication on retry.
      let persistedSettingsFile: StoredSyncFile | null = null;
      this.activeFailedSkillRemovals = new Map<string, { contentHash: string; kind: 'remove' | 'overwrite' | 'ambiguous' }>();
      this.activeDeferredProtectedSkillRemovals = new Map<string, { contentHash: string; kind: 'remove' | 'overwrite' | 'ambiguous' }>();
      this.activeExcludedSkillRemovals = new Set<string>();
      this.activeDeletedOverwriteSkillIds = new Set<string>();
      this.activePreserveRemoteSkillIds = new Set<string>();
      this.activePreserveLocalSkillIds = new Set<string>();
      this.activeFailedSkillBaselineIds = new Set<string>();
      this.activePendingReplaceLocalMemoryHash = null;
      this.activeDiscoveredSharedMemoryBaseline = null;
      try {
        const remote = await this.fetchCloudSnapshot(input.clerkToken);
        if (isStale()) return staleNoop();
        if (this.isSignOutLocked?.()) {
          throw Object.assign(new Error('Sign-out is in progress. Try again in a moment.'), {
            statusCode: 409,
            bypassStaleCheck: true,
          });
        }
        this.assertSyncAccountAllowed?.(accountId, {
          expectedUserId: input.expectedUserId,
          strictActiveSync: true,
        });
        const strategy: SyncStrategy = input.strategy ?? 'merge';
        const inspectedRemote = inspectCloudPayload(remote.payload);
        const remotePayload = inspectedRemote.payload;
        const remoteClearGen = remote.clearGeneration ?? 0;

        let file = rawFile;
        if (file.accountId && file.accountId !== accountId) {
          this.getStore()?.clearImportedActivity(accountId);
          file = {
            ...file,
            accountId,
            clearGeneration: 0,
            version: 0,
            lastSyncedSkillIds: [],
            lastSyncedPayload: null,
            pendingScopeInit: [],
            pendingReconcileScopes: [],
            pendingReplaceLocalScopes: [],
            pendingSkillRemovals: [],
            pendingDeletedSkills: [],
            pendingReplaceLocalMemoryHash: null,
            disabledMemoryBaseline: null,
            activityLastSeq: 0,
          };
        } else {
          this.getStore()?.clearImportedActivity(accountId);
          if (!file.accountId) {
            file = { ...file, accountId };
          }
        }

        // If another device cleared cloud data between preview and confirmation (advancing
        // `clearGeneration`), require renewed user confirmation instead of reversing the clear —
        // without resetting a cursor that another tab already validly synchronized at `remoteClearGen`.
        if (
          typeof input.expectedClearGeneration === 'number'
          && Number.isInteger(input.expectedClearGeneration)
          && remoteClearGen !== input.expectedClearGeneration
        ) {
          const alreadySyncedAtRemoteGen =
            rawFile.enabled
            && rawFile.version > 0
            && rawFile.accountId === accountId
            && rawFile.clearGeneration === remoteClearGen;
          const nextState = alreadySyncedAtRemoteGen ? this.toPublicState(rawFile) : this.resetSyncCursor();
          if (activate) {
            throw Object.assign(
              new Error('Settings changed on another device while syncing. Try again.'),
              { statusCode: 409, bypassStaleCheck: true },
            );
          }
          return {
            action: 'noop',
            state: nextState,
            appliedClientSettings: null,
            syncedClientBaseline: null,
            serverChanged: false,
            hasPendingLocalChanges: false,
          };
        }

        // If another device explicitly cleared cloud data (`remote.payload === null`) OR cleared
        // and recreated cloud data (advancing `clearGeneration`), treat it as a synchronization
        // boundary on synced peers: turn off sync locally and clear cursor/ledger without deleting
        // local files so stale peers never republish pre-clear data or activity.
        const cloudIsCleared = !remote.payload;
        const clearGenMismatch = file.version > 0 && remoteClearGen !== file.clearGeneration;
        if (file.version > 0 && !activate && (cloudIsCleared || clearGenMismatch)) {
          const resetState = this.resetSyncCursor();
          return {
            action: 'noop',
            state: resetState,
            appliedClientSettings: null,
            syncedClientBaseline: null,
            serverChanged: false,
            hasPendingLocalChanges: false,
          };
        }
        if (
          (file.version > 0 || file.activityLastSeq > 0)
          && (cloudIsCleared || clearGenMismatch || (file.version > 0 && remote.version < file.version) || remoteClearGen !== file.clearGeneration)
        ) {
          // Clear obsolete imported activity rows alongside the sync ledger when crossing a
          // clear-generation boundary so reactivation never leaves deleted pre-clear rows behind
          // (locally authored events with source_account_id IS NULL are preserved).
          this.getStore()?.clearImportedActivity();
          file = {
            ...file,
            clearGeneration: remoteClearGen,
            version: 0,
            lastSyncedSkillIds: [],
            lastSyncedPayload: null,
            pendingScopeInit: [],
            pendingReconcileScopes: [],
            pendingReplaceLocalScopes: [],
            pendingSkillRemovals: [],
            pendingDeletedSkills: [],
            pendingReplaceLocalMemoryHash: null,
            disabledMemoryBaseline: null,
            activityLastSeq: 0,
          };
        }
        const expectedClearGeneration = file.version > 0 && !activate ? file.clearGeneration : remoteClearGen;

        // Track incoming cloud scopes that failed validation before sanitization BEFORE retrying
        // pending skill removals so a rejected cloud skills scope never triggers local unlinks!
        const rejectedRemoteScopes = new Set<SnapshotScopeKey>();
        if (strategy !== 'replace-cloud') {
          for (const [scope, error] of inspectedRemote.rejected) {
            if (file.scopes[scope]) {
              warnings.push(error);
              skippedScopes.add(scope);
              rejectedRemoteScopes.add(scope);
            }
          }
        }

        // Retry ONLY unchanged obsolete skill files whose previous local deletion failed
        // (verified by contentHash + kind). When the remote skills scope is rejected, retain all
        // pending entries untouched without deleting any local files.
        let pendingRemovalChanged = false;
        if (file.scopes.skills && file.pendingSkillRemovals.length > 0 && strategy !== 'replace-cloud') {
          if (rejectedRemoteScopes.has('skills')) {
            for (const entry of file.pendingSkillRemovals) {
              this.activeFailedSkillRemovals.set(entry.id, { contentHash: entry.contentHash, kind: entry.kind });
              this.activeExcludedSkillRemovals.add(entry.id);
            }
          } else {
            const remoteSkillsObj = remotePayload.skills ?? {};
            const retried = this.retryPendingSkillRemovals(file.pendingSkillRemovals, remoteSkillsObj, warnings);
            pendingRemovalChanged = retried.changed;
            for (const entry of retried.remaining) {
              this.activeFailedSkillRemovals.set(entry.id, { contentHash: entry.contentHash, kind: entry.kind });
            }
            for (const entry of retried.deferredProtected) {
              this.activeDeferredProtectedSkillRemovals.set(entry.id, { contentHash: entry.contentHash, kind: entry.kind });
            }
            for (const id of retried.excludedIds) {
              this.activeExcludedSkillRemovals.add(id);
            }
            for (const id of retried.deletedOverwriteIds) {
              this.activeDeletedOverwriteSkillIds.add(id);
            }
            for (const id of retried.preserveRemoteIds) {
              this.activePreserveRemoteSkillIds.add(id);
            }
            for (const id of retried.preserveLocalIds) {
              this.activePreserveLocalSkillIds.add(id);
            }
          }
        }
        // Carry forward persisted deleted-overwrite skill IDs whose reconciliation was previously
        // skipped (e.g. due to an unrelated invalid file), dropping any ID the user subsequently
        // recreated on disk.
        if (file.scopes.skills && file.pendingDeletedSkills.length > 0 && strategy !== 'replace-cloud') {
          const lib = this.getSkillLibrary();
          const enumerated = lib ? enumerateUserSkillFilesStrict(lib.roots.user) : { ok: true as const, value: [] };
          const presentIds = enumerated.ok ? new Set(enumerated.value.map(entry => entry.id)) : null;
          for (const id of file.pendingDeletedSkills) {
            if (!presentIds || !presentIds.has(id)) {
              this.activeDeletedOverwriteSkillIds.add(id);
            }
          }
        }
        const nextPendingSkillRemovals = (): PendingSkillRemoval[] => {
          const merged = new Map(this.activeFailedSkillRemovals);
          if (file.scopes.skills && skippedScopes.has('skills')) {
            for (const [id, entry] of this.activeDeferredProtectedSkillRemovals) {
              if (!merged.has(id)) merged.set(id, entry);
            }
          }
          return [...merged.entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([id, entry]) => ({ id, contentHash: entry.contentHash, kind: entry.kind }));
        };
        const nextPendingDeletedSkills = (): string[] =>
          file.scopes.skills && skippedScopes.has('skills')
            ? [...this.activeDeletedOverwriteSkillIds].sort()
            : [];

        const pendingInitSet = new Set<SnapshotScopeKey>(
          file.pendingScopeInit.filter(key => file.scopes[key]),
        );
        const pendingReconcileSet = new Set<SnapshotScopeKey>(
          file.pendingReconcileScopes.filter(key => file.scopes[key]),
        );
        const pendingReplaceLocalSet = new Set<SnapshotScopeKey>(
          file.pendingReplaceLocalScopes.filter(key => file.scopes[key]),
        );
        if (
          (this.activeDeletedOverwriteSkillIds.size > 0
            || this.activePreserveRemoteSkillIds.size > 0
            || this.activePreserveLocalSkillIds.size > 0)
          && file.scopes.skills
        ) {
          pendingReconcileSet.add('skills');
        }
        if (
          pendingReplaceLocalSet.has('memory')
          && file.pendingReplaceLocalMemoryHash
          && strategy !== 'replace-local'
          && strategy !== 'replace-cloud'
          && !rejectedRemoteScopes.has('memory')
        ) {
          const curMem = this.readLocalMemory();
          if (!curMem.ok) {
            // Transient read failure during deferred "Use cloud" fingerprint validation:
            // skip memory for this attempt and retain the fingerprint until readable.
            warnings.push(curMem.error);
            skippedScopes.add('memory');
            rejectedRemoteScopes.add('memory');
          } else if (skillContentHash(curMem.value) !== file.pendingReplaceLocalMemoryHash) {
            // User explicitly edited or cleared memory after a failed "Use cloud" write:
            // honor the newer user edit instead of overwriting it with the deferred replacement.
            pendingReplaceLocalSet.delete('memory');
            pendingReconcileSet.add('memory');
            if (typeof remotePayload.memory === 'string') {
              file = {
                ...file,
                lastSyncedPayload: { ...(file.lastSyncedPayload ?? { schemaVersion: 1 }), memory: remotePayload.memory },
                pendingReplaceLocalMemoryHash: null,
              };
            }
          }
        }
        const partialWriteScopes = new Set<SnapshotScopeKey>();
        const computeNextBaseline = (acceptedPayload: CloudSettingsSyncPayload) => {
          const nextBase = preserveSkippedScopeBaselines(
            acceptedPayload,
            file.lastSyncedPayload,
            skippedScopes,
            partialWriteScopes.has('skills')
              ? {
                  failedIds: this.activeFailedSkillBaselineIds,
                  excludedRemovalIds: this.activeExcludedSkillRemovals,
                }
              : undefined,
          );
          if (skippedScopes.has('memory') && this.activeDiscoveredSharedMemoryBaseline !== null) {
            nextBase.memory = this.activeDiscoveredSharedMemoryBaseline;
          }
          return nextBase;
        };
        const computeLastSyncedSkillIds = (nextBaseline: CloudSettingsSyncPayload, fallbackIds: string[]) =>
          file.scopes.skills
            ? (
                !skippedScopes.has('skills') || partialWriteScopes.has('skills')
                  ? Object.keys(nextBaseline.skills ?? {}).sort()
                  : fallbackIds
              )
            : fallbackIds;
        const nextPendingReplaceLocalMemoryHash = (): string | null =>
          file.scopes.memory && nextPendingReplaceLocal().includes('memory')
            ? (this.activePendingReplaceLocalMemoryHash ?? file.pendingReplaceLocalMemoryHash ?? null)
            : null;
        const nextDisabledMemoryBaseline = (): string | null =>
          file.scopes.memory && !nextPendingInit().includes('memory')
            ? null
            : (file.disabledMemoryBaseline ?? null);
        const activeSharedMemoryBaseline =
          file.scopes.memory && pendingInitSet.has('memory') && typeof file.disabledMemoryBaseline === 'string' && file.disabledMemoryBaseline !== ''
            ? file.disabledMemoryBaseline
            : undefined;
        const needsScopeReconcile = pendingInitSet.size > 0 || pendingReconcileSet.size > 0 || pendingReplaceLocalSet.size > 0;
        const isReplaceLocalScope = (key: SnapshotScopeKey) =>
          strategy === 'replace-local' || pendingReplaceLocalSet.has(key);
        const nextPendingReplaceLocal = () =>
          [...skippedScopes].filter(key => file.scopes[key] && isReplaceLocalScope(key) && !partialWriteScopes.has(key));
        const hasEstablishedMemoryBaseline = (key: SnapshotScopeKey) =>
          key === 'memory' && this.activeDiscoveredSharedMemoryBaseline !== null;
        const nextPendingInit = () =>
          [...skippedScopes].filter(key => file.scopes[key] && !isReplaceLocalScope(key) && !partialWriteScopes.has(key) && !hasEstablishedMemoryBaseline(key) && (pendingInitSet.has(key) || !file.lastSyncedPayload));
        const nextPendingReconcile = () =>
          [...skippedScopes].filter(key => file.scopes[key] && (partialWriteScopes.has(key) || hasEstablishedMemoryBaseline(key) || (!isReplaceLocalScope(key) && !(pendingInitSet.has(key) || !file.lastSyncedPayload))));
        const hasPendingActivity = () => {
          const store = this.getStore();
          if (!file.scopes.statistics || !store) return false;
          const projectNames = new Map<string, string>(store.projects().map(p => [p.id, p.name]));
          return store.unsyncedActivityEvents(ev => this.activityEventFingerprint(ev, projectNames), accountId).length > 0;
        };
        const persistSettings = (nextFile: StoredSyncFile, enable = activate): ConnectSettingsSyncState => {
          if (this.isSignOutLocked?.()) {
            throw Object.assign(new Error('Sign-out is in progress. Try again in a moment.'), {
              statusCode: 409,
              bypassStaleCheck: true,
            });
          }
          this.assertSyncAccountAllowed?.(accountId, {
            expectedUserId: input.expectedUserId,
            strictActiveSync: true,
          });
          persistedSettingsFile = nextFile;
          return this.saveFile(nextFile, true, enable);
        };
        const abortOnCloudClear = (): SyncNowResult => {
          const resetState = this.resetSyncCursor();
          if (activate) {
            throw Object.assign(
              new Error('Settings changed on another device while syncing. Try again.'),
              { statusCode: 409, bypassStaleCheck: true },
            );
          }
          return {
            action: 'noop',
            state: resetState,
            appliedClientSettings: null,
            syncedClientBaseline: null,
            serverChanged: false,
            hasPendingLocalChanges: false,
          };
        };
        // Isolate activity sync errors after settings have been committed so the browser STILL
        // receives its accepted `appliedClientSettings` + `syncedClientBaseline` while `state.lastError`
        // surfaces the activity error without rolling back the settings cursor.
        const runActivitySafely = async (
          settingsFile: StoredSyncFile,
          pushLocal: boolean,
          clearGen?: number,
        ): Promise<{
          activity: { importedCount: number; pushedCount: number; activityLastSeq: number; cloudCleared?: boolean };
          activityError: string | null;
        }> => {
          try {
            const activity = await this.syncActivityIncremental(
              input.clerkToken,
              settingsFile,
              accountId,
              pushLocal,
              isStale,
              clearGen,
            );
            return { activity, activityError: null };
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            return {
              activity: {
                importedCount: 0,
                pushedCount: 0,
                activityLastSeq: settingsFile.activityLastSeq,
              },
              activityError: msg,
            };
          }
        };

        // REPLACE-LOCAL STRATEGY ("Use cloud"): apply cloud snapshot over local and stop.
        // If the selected cloud snapshot disappeared before confirmation, keep sync disabled
        // rather than enabling with a zero cursor that would republish local data.
        if (strategy === 'replace-local') {
          if (remote.version === 0 || !remote.payload) {
            const resetState = this.resetSyncCursor();
            return {
              action: 'noop',
              state: resetState,
              appliedClientSettings: null,
              syncedClientBaseline: null,
              serverChanged: false,
              hasPendingLocalChanges: false,
            };
          }
          const applied = this.applyRemotePayload(
            remotePayload,
            file.scopes,
            file.lastSyncedSkillIds,
            true,
            true,
            warnings,
            skippedScopes,
            rejectedRemoteScopes,
            partialWriteScopes,
          );
          const nextBaseline = computeNextBaseline(remotePayload);
          const settingsFile: StoredSyncFile = {
            ...file,
            accountId,
            clearGeneration: remoteClearGen,
            version: remote.version,
            lastSyncedAt: remote.updatedAt ?? new Date().toISOString(),
            lastSyncedByDevice: remote.updatedByDevice,
            lastError: formatWarnings(),
            lastSyncedSkillIds: computeLastSyncedSkillIds(nextBaseline, applied.syncedSkillIds),
            lastSyncedPayload: nextBaseline,
            pendingScopeInit: nextPendingInit(),
            pendingReconcileScopes: nextPendingReconcile(),
            pendingReplaceLocalScopes: nextPendingReplaceLocal(),
            pendingSkillRemovals: nextPendingSkillRemovals(),
            pendingDeletedSkills: nextPendingDeletedSkills(),
            pendingReplaceLocalMemoryHash: nextPendingReplaceLocalMemoryHash(),
            activityLastSeq: file.activityLastSeq,
          };
          let state = persistSettings(settingsFile, activate);
          const { activity, activityError } = await runActivitySafely(settingsFile, false);
          if (isStale()) return staleNoop();
          if (activityError) {
            warnings.push(activityError);
            state = persistSettings({ ...settingsFile, lastError: formatWarnings() }, activate);
          } else if (activity.activityLastSeq !== settingsFile.activityLastSeq) {
            state = persistSettings({ ...settingsFile, activityLastSeq: activity.activityLastSeq }, activate);
          }
          return {
            action: 'pulled',
            state,
            appliedClientSettings: applied.appliedClientSettings,
            syncedClientBaseline: extractClientBaseline(nextBaseline, file.scopes),
            serverChanged: applied.serverChanged || pendingRemovalChanged || activity.importedCount > 0,
            ...(applied.preservedIntervening ? { hasPendingLocalChanges: true } : {}),
          };
        }

        // PULL-ONLY MODE (startup / window focus): always preserve unsynced local edits via
        // baseline-aware 3-way merge and detect unsynced local settings/activity even on equal version.
        if (input.mode === 'pull') {
          if (remote.version === 0 || !remote.payload) {
            const settingsFile: StoredSyncFile = {
              ...file,
              accountId,
              clearGeneration: remoteClearGen,
              version: 0,
              lastSyncedSkillIds: [],
              lastSyncedPayload: null,
              pendingScopeInit: [],
              pendingReconcileScopes: [],
              pendingReplaceLocalScopes: [],
              pendingSkillRemovals: nextPendingSkillRemovals(),
              pendingDeletedSkills: nextPendingDeletedSkills(),
            pendingReplaceLocalMemoryHash: nextPendingReplaceLocalMemoryHash(),
                lastError: formatWarnings(),
              activityLastSeq: file.activityLastSeq,
            };
            let state = persistSettings(settingsFile, activate);
            const { activity, activityError } = await runActivitySafely(settingsFile, false);
            if (isStale()) return staleNoop();
            if (activityError) {
              warnings.push(activityError);
              state = persistSettings({ ...settingsFile, lastError: formatWarnings() }, activate);
            } else if (activity.activityLastSeq !== settingsFile.activityLastSeq || activity.importedCount > 0) {
              state = persistSettings({
                ...settingsFile,
                activityLastSeq: activity.activityLastSeq,
                ...(activity.importedCount > 0 ? { lastSyncedAt: new Date().toISOString() } : {}),
              }, activate);
            }
            return {
              action: activity.importedCount > 0 ? 'pulled' : 'noop',
              state,
              appliedClientSettings: null,
              syncedClientBaseline: null,
              serverChanged: pendingRemovalChanged || activity.importedCount > 0,
              hasPendingLocalChanges: !activityError && hasPendingActivity(),
            };
          }
          if (remote.version !== file.version || file.version === 0 || needsScopeReconcile) {
            const allowSkillRemoval = file.version > 0 && (remote.version > file.version || pendingReconcileSet.has('skills'));
            const useThreeWayPull =
              (file.version > 0 && Boolean(file.lastSyncedPayload))
              || pendingReplaceLocalSet.size > 0
              || (pendingReconcileSet.size > 0 && Boolean(file.lastSyncedPayload));
            const merged = useThreeWayPull
              ? this.applyAndMergeThreeWay(
                file.lastSyncedPayload ?? { schemaVersion: 1 },
                remotePayload,
                file.scopes,
                input.clientSettings,
                allowSkillRemoval,
                warnings,
                skippedScopes,
                pendingInitSet,
                rejectedRemoteScopes,
                true,
                undefined,
                clientUninitialized,
                input.clientBaseline,
                pendingReplaceLocalSet,
                partialWriteScopes,
                activeSharedMemoryBaseline,
              )
              : this.mergeInitialPayload(remotePayload, file.scopes, input.clientSettings, warnings, skippedScopes, rejectedRemoteScopes, true, undefined, partialWriteScopes, activeSharedMemoryBaseline);
            const nextBaseline = computeNextBaseline(remotePayload);
            const settingsFile: StoredSyncFile = {
              ...file,
              accountId,
              clearGeneration: remoteClearGen,
              version: remote.version,
              lastSyncedAt: remote.updatedAt ?? new Date().toISOString(),
              lastSyncedByDevice: remote.updatedByDevice,
              lastError: formatWarnings(),
              lastSyncedSkillIds: computeLastSyncedSkillIds(nextBaseline, file.lastSyncedSkillIds),
              lastSyncedPayload: nextBaseline,
              pendingScopeInit: nextPendingInit(),
              pendingReconcileScopes: nextPendingReconcile(),
              pendingReplaceLocalScopes: nextPendingReplaceLocal(),
              pendingSkillRemovals: nextPendingSkillRemovals(),
              pendingDeletedSkills: nextPendingDeletedSkills(),
            pendingReplaceLocalMemoryHash: nextPendingReplaceLocalMemoryHash(),
                disabledMemoryBaseline: nextDisabledMemoryBaseline(),
              activityLastSeq: file.activityLastSeq,
            };
            let state = persistSettings(settingsFile, activate);
            const { activity, activityError } = await runActivitySafely(settingsFile, false);
            if (isStale()) return staleNoop();
            if (activityError) {
              warnings.push(activityError);
              state = persistSettings({ ...settingsFile, lastError: formatWarnings() }, activate);
            } else if (activity.activityLastSeq !== settingsFile.activityLastSeq) {
              state = persistSettings({ ...settingsFile, activityLastSeq: activity.activityLastSeq }, activate);
            }
            const hasPendingLocalChanges =
              merged.preservedIntervening ||
              canonicalStringify(merged.mergedPayload) !== canonicalStringify(remotePayload) ||
              (!activityError && hasPendingActivity());
            return {
              action: 'pulled',
              state,
              appliedClientSettings: merged.appliedClientSettings,
              syncedClientBaseline: extractClientBaseline(nextBaseline, file.scopes),
              serverChanged: merged.serverChanged || pendingRemovalChanged || activity.importedCount > 0,
              hasPendingLocalChanges,
            };
          }
          // Equal-version pull: reconcile this browser's preferences against its own baseline
          // (or hydrate a fresh browser origin), then detect unsynced local edits made offline.
          const baseline = file.lastSyncedPayload ?? remotePayload;
          const reconciled = this.reconcileClientSettingsForSameVersion(
            baseline,
            file.scopes,
            skippedScopes,
            input.clientSettings,
            clientUninitialized,
            input.clientBaseline,
          );
          const localSnapshot = this.buildPayloadForPush(
            baseline,
            file.scopes,
            reconciled.effectiveClientSettings,
            false,
            warnings,
            skippedScopes,
            rejectedRemoteScopes,
          );
          const hasLocalSettingsDrift = canonicalStringify(localSnapshot) !== canonicalStringify(baseline);
          const settingsFile: StoredSyncFile = {
            ...file,
            accountId,
            clearGeneration: remoteClearGen,
            lastError: formatWarnings(),
            pendingScopeInit: nextPendingInit(),
            pendingReconcileScopes: nextPendingReconcile(),
            pendingReplaceLocalScopes: nextPendingReplaceLocal(),
            pendingSkillRemovals: nextPendingSkillRemovals(),
            pendingDeletedSkills: nextPendingDeletedSkills(),
            pendingReplaceLocalMemoryHash: nextPendingReplaceLocalMemoryHash(),
            activityLastSeq: file.activityLastSeq,
          };
          let state = persistSettings(settingsFile, activate);
          const { activity, activityError } = await runActivitySafely(settingsFile, false);
          if (isStale()) return staleNoop();
          if (activityError) {
            warnings.push(activityError);
            state = persistSettings({ ...settingsFile, lastError: formatWarnings() }, activate);
          } else if (activity.activityLastSeq !== settingsFile.activityLastSeq || activity.importedCount > 0) {
            state = persistSettings({
              ...settingsFile,
              activityLastSeq: activity.activityLastSeq,
              ...(activity.importedCount > 0 ? { lastSyncedAt: new Date().toISOString() } : {}),
            }, activate);
          }
          const hasPendingLocalChanges = hasLocalSettingsDrift || (!activityError && hasPendingActivity());
          return {
            action: reconciled.appliedClientSettings || activity.importedCount > 0 ? 'pulled' : 'noop',
            state,
            appliedClientSettings: reconciled.appliedClientSettings,
            syncedClientBaseline: extractClientBaseline(baseline, file.scopes),
            serverChanged: pendingRemovalChanged || activity.importedCount > 0,
            hasPendingLocalChanges,
          };
        }

        // AUTO / PUSH MODE when cloud differs from our cursor OR a scope was re-enabled / skipped
        // (and strategy !== 'replace-cloud'): compute merge WITHOUT mutating local disk yet, push
        // to cloud, and commit to local disk only after cloud accepts (preserving any intervening edits).
        if (
          (input.mode === 'auto' || input.mode === 'push') &&
          strategy !== 'replace-cloud' &&
          remote.version > 0 &&
          (remote.version !== file.version || needsScopeReconcile) &&
          remote.payload
        ) {
          const isInitialDevice = file.version === 0;
          const allowSkillRemoval = !isInitialDevice && (remote.version > file.version || pendingReconcileSet.has('skills'));
          const prePutLocal = this.captureLocalDiskSnapshot();
          const useThreeWayMerge =
            (!isInitialDevice && Boolean(file.lastSyncedPayload))
            || pendingReplaceLocalSet.size > 0
            || (pendingReconcileSet.size > 0 && Boolean(file.lastSyncedPayload));

          const merged = useThreeWayMerge
            ? this.applyAndMergeThreeWay(
              file.lastSyncedPayload ?? { schemaVersion: 1 },
              remotePayload,
              file.scopes,
              input.clientSettings,
              allowSkillRemoval,
              warnings,
              skippedScopes,
              pendingInitSet,
              rejectedRemoteScopes,
              false,
              undefined,
              clientUninitialized,
              input.clientBaseline,
              pendingReplaceLocalSet,
              undefined,
              activeSharedMemoryBaseline,
            )
            : this.mergeInitialPayload(
              remotePayload,
              file.scopes,
              input.clientSettings,
              warnings,
              skippedScopes,
              rejectedRemoteScopes,
              false,
              undefined,
              undefined,
              activeSharedMemoryBaseline,
            );
          const pushBasePayload = useThreeWayMerge && file.lastSyncedPayload ? file.lastSyncedPayload : null;

          if (canonicalStringify(merged.mergedPayload) !== canonicalStringify(remotePayload)) {
            const pushed = await this.pushWithRetry(
              input.clerkToken,
              remote,
              merged.mergedPayload,
              file.scopes,
              input.clientSettings,
              true,
              !activate,
              expectedClearGeneration,
              pushBasePayload,
              accountId,
              warnings,
              skippedScopes,
              pendingInitSet,
              isStale,
              prePutLocal,
              merged.removedSkillIds,
              clientUninitialized,
              input.clientBaseline,
              pendingReplaceLocalSet,
              input.expectedUserId,
              file.pendingSkillRemovals,
              activeSharedMemoryBaseline,
            );
            if (!pushed || isStale()) return staleNoop();
            if (this.isSignOutLocked?.()) {
              throw Object.assign(new Error('Sign-out is in progress. Try again in a moment.'), {
                statusCode: 409,
                bypassStaleCheck: true,
              });
            }
            this.assertSyncAccountAllowed?.(accountId, {
              expectedUserId: input.expectedUserId,
              strictActiveSync: true,
            });
            if (pushed.abortedOnClear) {
              return abortOnCloudClear();
            }
            const commit = this.commitAcceptedMergeToDisk(
              pushed.payload,
              pushed.prePutLocal,
              file.scopes,
              skippedScopes,
              pushed.removedSkillIds,
              warnings,
              partialWriteScopes,
            );
            // Persist accepted settings baseline BEFORE syncing activity so an activity error
            // never rolls back the settings cursor after local files and cloud have advanced.
            const nextBaseline = computeNextBaseline(pushed.payload);
            const settingsFile: StoredSyncFile = {
              ...file,
              accountId,
              clearGeneration: pushed.clearGeneration,
              version: pushed.version,
              lastSyncedAt: pushed.updatedAt,
              lastSyncedByDevice: pushed.updatedByDevice,
              lastError: formatWarnings(),
              lastSyncedSkillIds: computeLastSyncedSkillIds(nextBaseline, file.lastSyncedSkillIds),
              lastSyncedPayload: nextBaseline,
              pendingScopeInit: nextPendingInit(),
              pendingReconcileScopes: nextPendingReconcile(),
              pendingReplaceLocalScopes: nextPendingReplaceLocal(),
              pendingSkillRemovals: nextPendingSkillRemovals(),
              pendingDeletedSkills: nextPendingDeletedSkills(),
            pendingReplaceLocalMemoryHash: nextPendingReplaceLocalMemoryHash(),
                disabledMemoryBaseline: nextDisabledMemoryBaseline(),
              activityLastSeq: pushed.cloudCleared ? 0 : file.activityLastSeq,
            };
            let state = persistSettings(settingsFile, activate);
            const { activity, activityError } = await runActivitySafely(
              settingsFile,
              true,
              pushed.clearGeneration ?? remoteClearGen,
            );
            if (isStale()) return staleNoop();
            if (activity.cloudCleared) {
              return abortOnCloudClear();
            }
            if (activityError) {
              warnings.push(activityError);
              state = persistSettings({ ...settingsFile, lastError: formatWarnings() }, activate);
            } else if (!pushed.cloudCleared && activity.activityLastSeq !== settingsFile.activityLastSeq) {
              state = persistSettings({ ...settingsFile, activityLastSeq: activity.activityLastSeq }, activate);
            }
            // Discard superseded Attempt 1 client patches when a 409 retry computed a new patch from original client settings.
            const finalAppliedClientSettings = pushed.retryUsed
              ? pushed.appliedClientSettings
              : merged.appliedClientSettings;
            return {
              action: 'merged',
              state,
              appliedClientSettings: finalAppliedClientSettings,
              syncedClientBaseline: extractClientBaseline(nextBaseline, file.scopes),
              serverChanged: commit.serverChanged || pendingRemovalChanged || activity.importedCount > 0,
              ...(commit.hasInterveningLocalEdits ? { hasPendingLocalChanges: true } : {}),
            };
          }
          const commit = this.commitAcceptedMergeToDisk(
            merged.mergedPayload,
            prePutLocal,
            file.scopes,
            skippedScopes,
            merged.removedSkillIds,
            warnings,
            partialWriteScopes,
          );
          const nextBaseline = computeNextBaseline(remotePayload);
          const settingsFile: StoredSyncFile = {
            ...file,
            accountId,
            clearGeneration: remoteClearGen,
            version: remote.version,
            lastSyncedAt: remote.updatedAt ?? new Date().toISOString(),
            lastSyncedByDevice: remote.updatedByDevice,
            lastError: formatWarnings(),
            lastSyncedSkillIds: computeLastSyncedSkillIds(nextBaseline, file.lastSyncedSkillIds),
            lastSyncedPayload: nextBaseline,
            pendingScopeInit: nextPendingInit(),
            pendingReconcileScopes: nextPendingReconcile(),
            pendingReplaceLocalScopes: nextPendingReplaceLocal(),
            pendingSkillRemovals: nextPendingSkillRemovals(),
            pendingDeletedSkills: nextPendingDeletedSkills(),
            pendingReplaceLocalMemoryHash: nextPendingReplaceLocalMemoryHash(),
            disabledMemoryBaseline: nextDisabledMemoryBaseline(),
            activityLastSeq: file.activityLastSeq,
          };
          let state = persistSettings(settingsFile, activate);
          const { activity, activityError } = await runActivitySafely(
            settingsFile,
            true,
            expectedClearGeneration,
          );
          if (isStale()) return staleNoop();
          if (activity.cloudCleared) {
            return abortOnCloudClear();
          }
          if (activityError) {
            warnings.push(activityError);
            state = persistSettings({ ...settingsFile, lastError: formatWarnings() }, activate);
          } else if (activity.activityLastSeq !== settingsFile.activityLastSeq || activity.pushedCount > 0) {
            state = persistSettings({
              ...settingsFile,
              activityLastSeq: activity.activityLastSeq,
              ...(activity.pushedCount > 0 ? { lastSyncedAt: new Date().toISOString(), lastSyncedByDevice: this.getDeviceLabel() } : {}),
            }, activate);
          }
          return {
            action: activity.pushedCount > 0 ? 'merged' : 'pulled',
            state,
            appliedClientSettings: merged.appliedClientSettings,
            syncedClientBaseline: extractClientBaseline(nextBaseline, file.scopes),
            serverChanged: commit.serverChanged || pendingRemovalChanged || activity.importedCount > 0,
            ...(commit.hasInterveningLocalEdits ? { hasPendingLocalChanges: true } : {}),
          };
        }

        // PUSH MODE (or AUTO when cloud is empty/cleared or at our version)
        const prePutLocal = this.captureLocalDiskSnapshot();
        const reconciled = strategy !== 'replace-cloud' && remote.version > 0 && Boolean(remote.payload)
          ? this.reconcileClientSettingsForSameVersion(
            remotePayload,
            file.scopes,
            skippedScopes,
            input.clientSettings,
            clientUninitialized,
            input.clientBaseline,
          )
          : { effectiveClientSettings: input.clientSettings, appliedClientSettings: null };
        const nextPayload = this.buildPayloadForPush(
          remotePayload,
          file.scopes,
          reconciled.effectiveClientSettings,
          false,
          warnings,
          skippedScopes,
          rejectedRemoteScopes,
        );
        if (remote.version > 0 && remote.payload && canonicalStringify(nextPayload) === canonicalStringify(remotePayload)) {
          const nextBaseline = computeNextBaseline(nextPayload);
          const settingsFile: StoredSyncFile = {
            ...file,
            accountId,
            clearGeneration: remoteClearGen,
            version: remote.version,
            lastSyncedAt: remote.updatedAt ?? new Date().toISOString(),
            lastSyncedByDevice: remote.updatedByDevice,
            lastError: formatWarnings(),
            lastSyncedSkillIds: computeLastSyncedSkillIds(nextBaseline, file.lastSyncedSkillIds),
            lastSyncedPayload: nextBaseline,
            pendingScopeInit: nextPendingInit(),
            pendingReconcileScopes: nextPendingReconcile(),
            pendingReplaceLocalScopes: nextPendingReplaceLocal(),
            pendingSkillRemovals: nextPendingSkillRemovals(),
            pendingDeletedSkills: nextPendingDeletedSkills(),
            pendingReplaceLocalMemoryHash: nextPendingReplaceLocalMemoryHash(),
            activityLastSeq: file.activityLastSeq,
          };
          let state = persistSettings(settingsFile, activate);
          const { activity, activityError } = await runActivitySafely(
            settingsFile,
            true,
            expectedClearGeneration,
          );
          if (isStale()) return staleNoop();
          if (activity.cloudCleared) {
            return abortOnCloudClear();
          }
          const activityChanged = activity.importedCount > 0 || activity.pushedCount > 0;
          if (activityError) {
            warnings.push(activityError);
            state = persistSettings({ ...settingsFile, lastError: formatWarnings() }, activate);
          } else if (activityChanged || activity.activityLastSeq !== settingsFile.activityLastSeq) {
            state = persistSettings({
              ...settingsFile,
              activityLastSeq: activity.activityLastSeq,
              ...(activityChanged ? { lastSyncedAt: new Date().toISOString() } : {}),
              ...(activity.pushedCount > 0 ? { lastSyncedByDevice: this.getDeviceLabel() } : {}),
            }, activate);
          }
          const hadIncoming = activity.importedCount > 0 || Boolean(reconciled.appliedClientSettings);
          return {
            action: hadIncoming && activity.pushedCount > 0
              ? 'merged'
              : activity.pushedCount > 0
              ? 'pushed'
              : hadIncoming
              ? 'pulled'
              : 'noop',
            state,
            appliedClientSettings: reconciled.appliedClientSettings,
            syncedClientBaseline: extractClientBaseline(nextBaseline, file.scopes),
            serverChanged: pendingRemovalChanged || activity.importedCount > 0,
          };
        }

        // Enforce clear-generation boundary independently of strategy on non-activating pushes.
        const pushed = await this.pushWithRetry(
          input.clerkToken,
          remote,
          nextPayload,
          file.scopes,
          input.clientSettings,
          strategy !== 'replace-cloud',
          !activate,
          expectedClearGeneration,
          strategy !== 'replace-cloud' ? file.lastSyncedPayload : null,
          accountId,
          warnings,
          skippedScopes,
          pendingInitSet,
          isStale,
          prePutLocal,
          [],
          clientUninitialized,
          input.clientBaseline,
          pendingReplaceLocalSet,
          input.expectedUserId,
          file.pendingSkillRemovals,
          activeSharedMemoryBaseline,
        );
        if (!pushed || isStale()) return staleNoop();
        if (this.isSignOutLocked?.()) {
          throw Object.assign(new Error('Sign-out is in progress. Try again in a moment.'), {
            statusCode: 409,
            bypassStaleCheck: true,
          });
        }
        this.assertSyncAccountAllowed?.(accountId, {
          expectedUserId: input.expectedUserId,
          strictActiveSync: true,
        });
        if (pushed.abortedOnClear) {
          return abortOnCloudClear();
        }
        const commit = pushed.retryUsed
          ? this.commitAcceptedMergeToDisk(
            pushed.payload,
            pushed.prePutLocal,
            file.scopes,
            skippedScopes,
            pushed.removedSkillIds,
            warnings,
            partialWriteScopes,
          )
          : { serverChanged: false, hasInterveningLocalEdits: false };
        const nextBaseline = computeNextBaseline(pushed.payload);
        const settingsFile: StoredSyncFile = {
          ...file,
          accountId,
          clearGeneration: pushed.clearGeneration,
          version: pushed.version,
          lastSyncedAt: pushed.updatedAt,
          lastSyncedByDevice: pushed.updatedByDevice,
          lastError: formatWarnings(),
          lastSyncedSkillIds: computeLastSyncedSkillIds(nextBaseline, file.lastSyncedSkillIds),
          lastSyncedPayload: nextBaseline,
          pendingScopeInit: nextPendingInit(),
          pendingReconcileScopes: nextPendingReconcile(),
          pendingReplaceLocalScopes: nextPendingReplaceLocal(),
          pendingSkillRemovals: nextPendingSkillRemovals(),
          pendingDeletedSkills: nextPendingDeletedSkills(),
          pendingReplaceLocalMemoryHash: nextPendingReplaceLocalMemoryHash(),
          activityLastSeq: pushed.cloudCleared ? 0 : file.activityLastSeq,
        };
        let state = persistSettings(settingsFile, activate);
        const { activity, activityError } = await runActivitySafely(
          settingsFile,
          true,
          pushed.clearGeneration ?? remoteClearGen,
        );
        if (isStale()) return staleNoop();
        if (activity.cloudCleared) {
          return abortOnCloudClear();
        }
        if (activityError) {
          warnings.push(activityError);
          state = persistSettings({ ...settingsFile, lastError: formatWarnings() }, activate);
        } else if (!pushed.cloudCleared && activity.activityLastSeq !== settingsFile.activityLastSeq) {
          state = persistSettings({ ...settingsFile, activityLastSeq: activity.activityLastSeq }, activate);
        }
        const finalAppliedClientSettings = pushed.retryUsed
          ? pushed.appliedClientSettings
          : reconciled.appliedClientSettings;
        return {
          action: activity.importedCount > 0 || commit.serverChanged || Boolean(finalAppliedClientSettings) ? 'merged' : 'pushed',
          state,
          appliedClientSettings: finalAppliedClientSettings,
          syncedClientBaseline: extractClientBaseline(nextBaseline, file.scopes),
          serverChanged: activity.importedCount > 0 || commit.serverChanged || pendingRemovalChanged,
          ...(commit.hasInterveningLocalEdits ? { hasPendingLocalChanges: true } : {}),
        };
      } catch (error) {
        if ((error as { bypassStaleCheck?: boolean })?.bypassStaleCheck) throw error;
        if (isStale()) return staleNoop();
        const message = error instanceof Error ? error.message : String(error);
        const baseForError = persistedSettingsFile ?? rawFile;
        this.saveFile({
          ...baseForError,
          lastError: message,
        }, true);
        throw error;
      } finally {
        this.activeFailedSkillRemovals.clear();
        this.activeDeferredProtectedSkillRemovals.clear();
        this.activeExcludedSkillRemovals.clear();
        this.activeDeletedOverwriteSkillIds.clear();
        this.activePreserveRemoteSkillIds.clear();
        this.activePreserveLocalSkillIds.clear();
        this.activeFailedSkillBaselineIds.clear();
        this.activePendingReplaceLocalMemoryHash = null;
      this.activeDiscoveredSharedMemoryBaseline = null;
      }
    });
  }

  private async pushWithRetry(
    clerkToken: string,
    remote: RelaySettingsSyncSnapshot,
    payload: CloudSettingsSyncPayload,
    scopes: ConnectSettingsSyncScopes,
    clientSettings: Record<string, string | null> | undefined,
    preserveRemoteIfLocalEmpty: boolean,
    abortOnClear: boolean,
    expectedClearGeneration: number,
    basePayload: CloudSettingsSyncPayload | null,
    accountId: string,
    warnings: string[],
    skippedScopes: Set<SnapshotScopeKey>,
    pendingInitScopes: ReadonlySet<SnapshotScopeKey>,
    isStale: () => boolean,
    prePutLocal: LocalDiskSnapshot,
    removedSkillIds: string[],
    clientUninitialized = false,
    clientBaseline?: Record<string, string | null>,
    pendingReplaceLocalScopes?: ReadonlySet<SnapshotScopeKey>,
    expectedUserId?: string,
    originalPendingSkillRemovals?: readonly PendingSkillRemoval[],
    initialSharedMemoryBaseline?: string,
  ): Promise<{
    version: number;
    clearGeneration: number;
    updatedAt: string;
    updatedByDevice: string | null;
    payload: CloudSettingsSyncPayload;
    appliedClientSettings: Record<string, string | null> | null;
    cloudCleared: boolean;
    abortedOnClear?: boolean;
    retryUsed: boolean;
    prePutLocal: LocalDiskSnapshot;
    removedSkillIds: string[];
  } | null> {
    const deviceLabel = this.getDeviceLabel();
    const initialRemoteMemory =
      remote.payload && typeof (remote.payload as { memory?: unknown }).memory === 'string'
        ? ((remote.payload as { memory: string }).memory)
        : '';
    const first = await this.pushCloudSnapshot(clerkToken, {
      expectedVersion: remote.version,
      updatedByDevice: deviceLabel,
      payload,
    });
    if (isStale()) return null;
    if (this.isSignOutLocked?.()) {
      throw Object.assign(new Error('Sign-out is in progress. Try again in a moment.'), {
        statusCode: 409,
        bypassStaleCheck: true,
      });
    }
    this.assertSyncAccountAllowed?.(accountId, {
      expectedUserId,
      strictActiveSync: true,
    });
    if (first.ok) {
      return {
        ...first,
        payload,
        appliedClientSettings: null,
        cloudCleared: false,
        retryUsed: false,
        prePutLocal,
        removedSkillIds,
      };
    }

    // One automatic conflict-resolution retry using the latest remote payload as base.
    // Exclude any scopes already skipped before the 409 or rejected in the conflict snapshot.
    const conflictClearGen = first.conflict.clearGeneration ?? 0;
    const cloudCleared =
      first.conflict.version === 0 ||
      !first.conflict.payload ||
      conflictClearGen !== expectedClearGeneration ||
      (remote.version > 0 && first.conflict.version < remote.version);
    if (cloudCleared) {
      this.getStore()?.clearImportedActivity();
    }
    const postGetCloudCleared =
      conflictClearGen !== expectedClearGeneration ||
      (Boolean(remote.payload) && !first.conflict.payload);
    if (postGetCloudCleared || (abortOnClear && !first.conflict.payload)) {
      return {
        version: first.conflict.version,
        clearGeneration: conflictClearGen,
        updatedAt: '',
        updatedByDevice: null,
        payload,
        appliedClientSettings: null,
        cloudCleared: true,
        abortedOnClear: true,
        retryUsed: true,
        prePutLocal,
        removedSkillIds: [],
      };
    }

    const excludedScopes = new Set<SnapshotScopeKey>(skippedScopes);
    const inspectedConflict = inspectCloudPayload(first.conflict.payload);
    const latestRemotePayload = inspectedConflict.payload;
    if (preserveRemoteIfLocalEmpty) {
      for (const [scope, error] of inspectedConflict.rejected) {
        if (scopes[scope]) {
          warnings.push(error);
          skippedScopes.add(scope);
          excludedScopes.add(scope);
        }
      }
    }

    // Revalidate all pending skill deletion/preservation/exclusion sets against an UNFILTERED
    // validated local skill snapshot BEFORE capturing `preRetryLocal` and computing Attempt 2.
    const unfilteredRetrySkills = this.readLocalUserSkills({ includeExcluded: true });
    if (this.activeDeletedOverwriteSkillIds.size > 0 && unfilteredRetrySkills.ok) {
      for (const id of [...this.activeDeletedOverwriteSkillIds]) {
        if (Object.prototype.hasOwnProperty.call(unfilteredRetrySkills.value, id)) {
          this.activeDeletedOverwriteSkillIds.delete(id);
        }
      }
    }
    if (originalPendingSkillRemovals && originalPendingSkillRemovals.length > 0 && unfilteredRetrySkills.ok) {
      const latestRemoteSkills = latestRemotePayload.skills ?? {};
      for (const entry of originalPendingSkillRemovals) {
        if (!SKILL_NAME.test(entry.id)) continue;
        const localVal = unfilteredRetrySkills.value[entry.id];
        const remoteHas = Object.prototype.hasOwnProperty.call(latestRemoteSkills, entry.id);
        this.activePreserveRemoteSkillIds.delete(entry.id);
        this.activePreserveLocalSkillIds.delete(entry.id);
        this.activeExcludedSkillRemovals.delete(entry.id);
        if (localVal !== undefined) {
          if (skillContentHash(localVal) !== entry.contentHash) {
            this.activeDeletedOverwriteSkillIds.delete(entry.id);
            this.activeFailedSkillRemovals.delete(entry.id);
          } else if (remoteHas || entry.kind === 'remove') {
            this.activeExcludedSkillRemovals.add(entry.id);
            this.activeFailedSkillRemovals.set(entry.id, { contentHash: entry.contentHash, kind: entry.kind });
          } else {
            this.activePreserveLocalSkillIds.add(entry.id);
          }
        } else if (entry.kind === 'ambiguous' && remoteHas) {
          this.activePreserveRemoteSkillIds.add(entry.id);
        }
      }
    }

    const preRetryLocal = this.captureLocalDiskSnapshot();
    let merged: CloudSettingsSyncPayload;
    let appliedClientSettings: Record<string, string | null> | null = null;
    let retryRemovedSkillIds: string[] = [];

    if (first.conflict.version === 0 || !first.conflict.payload) {
      merged = this.buildPayloadForPush(latestRemotePayload, scopes, clientSettings, false, warnings, skippedScopes, excludedScopes);
    } else if (preserveRemoteIfLocalEmpty && basePayload) {
      const allowSkillRemoval = first.conflict.version > remote.version;
      const threeWay = this.applyAndMergeThreeWay(
        basePayload,
        latestRemotePayload,
        scopes,
        clientSettings,
        allowSkillRemoval,
        warnings,
        skippedScopes,
        pendingInitScopes,
        excludedScopes,
        false,
        prePutLocal,
        clientUninitialized,
        clientBaseline,
        pendingReplaceLocalScopes,
        undefined,
        initialSharedMemoryBaseline,
        initialRemoteMemory,
      );
      merged = threeWay.mergedPayload;
      appliedClientSettings = threeWay.appliedClientSettings;
      retryRemovedSkillIds = threeWay.removedSkillIds;
    } else if (preserveRemoteIfLocalEmpty) {
      const initial = this.mergeInitialPayload(
        latestRemotePayload,
        scopes,
        clientSettings,
        warnings,
        skippedScopes,
        excludedScopes,
        false,
        prePutLocal,
        undefined,
        initialSharedMemoryBaseline,
        initialRemoteMemory,
      );
      merged = initial.mergedPayload;
      appliedClientSettings = initial.appliedClientSettings;
      retryRemovedSkillIds = initial.removedSkillIds;
    } else {
      merged = this.buildPayloadForPush(latestRemotePayload, scopes, clientSettings, false, warnings, skippedScopes, excludedScopes);
    }
    if (isStale()) return null;
    if (this.isSignOutLocked?.()) {
      throw Object.assign(new Error('Sign-out is in progress. Try again in a moment.'), {
        statusCode: 409,
        bypassStaleCheck: true,
      });
    }
    this.assertSyncAccountAllowed?.(accountId, {
      expectedUserId,
      strictActiveSync: true,
    });
    const second = await this.pushCloudSnapshot(clerkToken, {
      expectedVersion: first.conflict.version,
      updatedByDevice: deviceLabel,
      payload: merged,
    });
    if (isStale()) return null;
    if (second.ok) {
      return {
        ...second,
        payload: merged,
        appliedClientSettings,
        cloudCleared,
        retryUsed: true,
        prePutLocal: preRetryLocal,
        removedSkillIds: retryRemovedSkillIds,
      };
    }
    throw Object.assign(new Error('Settings changed on another device while syncing. Try again.'), { statusCode: 409 });
  }
}
