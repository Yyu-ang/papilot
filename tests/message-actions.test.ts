import assert from 'node:assert/strict';
import test from 'node:test';
import { readNotesInstructions, reviewNotesInstructions } from '../src/notes.ts';
import type { TimelineItem } from '../src/shared.ts';
import {
  COLLAPSE_ENTER_THRESHOLD_PX,
  COLLAPSE_EXIT_THRESHOLD_PX,
  COLLAPSED_USER_MESSAGE_MAX_PX,
  buildForkRequestPayload,
  buildMessageLink,
  buildReplyToResponseMark,
  computeMessageRowFlags,
  extractAssistantOpeningExcerpt,
  extractEditableUserPrompt,
  extractUserCopyText,
  formatDayAwareTimestamp,
  formatFullTimestampTooltip,
  parseMessageLinkHash,
  resolveUserMessageIntent,
  shouldCollapseUserMessage,
} from '../src/web/message-actions.ts';

test('formatDayAwareTimestamp formats today, yesterday, same-year, and prior-year timestamps', () => {
  const nowMs = Date.UTC(2026, 11, 19, 15, 30, 0); // 2026-12-19 15:30 UTC

  // Same calendar day: time only
  const today = formatDayAwareTimestamp(Date.UTC(2026, 11, 19, 11, 39, 0), {
    nowMs,
    locale: 'en-US',
    timeZone: 'UTC',
    hour12: true,
  });
  assert.equal(today, '11:39 AM');

  // Yesterday: "Yesterday <time>" (no middle dot)
  const yesterday = formatDayAwareTimestamp(Date.UTC(2026, 11, 18, 9, 5, 0), {
    nowMs,
    locale: 'en-US',
    timeZone: 'UTC',
    hour12: true,
  });
  assert.equal(yesterday, 'Yesterday 9:05 AM');
  assert.ok(!yesterday.includes('·'));

  // Custom localized yesterday formatter
  const localizedYesterday = formatDayAwareTimestamp(Date.UTC(2026, 11, 18, 9, 5, 0), {
    nowMs,
    locale: 'zh-Hans',
    timeZone: 'UTC',
    hour12: false,
    formatYesterday: time => `昨天 ${time}`,
  });
  assert.equal(localizedYesterday, '昨天 9:05');

  // Earlier in the same year: numeric month/day + time
  const sameYear = formatDayAwareTimestamp(Date.UTC(2026, 10, 4, 14, 15, 0), {
    nowMs,
    locale: 'en-US',
    timeZone: 'UTC',
    hour12: true,
  });
  assert.equal(sameYear, '11/4 2:15 PM');

  // Prior year: includes year
  const priorYear = formatDayAwareTimestamp(Date.UTC(2025, 10, 4, 14, 15, 0), {
    nowMs,
    locale: 'en-US',
    timeZone: 'UTC',
    hour12: true,
  });
  assert.equal(priorYear, '11/4/2025 2:15 PM');

  // Invalid / non-positive timestamps return empty string
  assert.equal(formatDayAwareTimestamp(Number.NaN), '');
  assert.equal(formatDayAwareTimestamp(0), '');
  assert.equal(formatDayAwareTimestamp(-1000), '');
  assert.equal(formatFullTimestampTooltip(0), '');
  assert.equal(formatFullTimestampTooltip(-5), '');
});

test('formatFullTimestampTooltip produces full date and time with ordinal in English and no middle dots', () => {
  const ts1 = Date.UTC(2026, 11, 19, 11, 39, 0);
  const en1 = formatFullTimestampTooltip(ts1, { locale: 'en-US', timeZone: 'UTC', hour12: true });
  assert.equal(en1, '11:39 AM, 19th December 2026');
  assert.ok(!en1.includes('·'));

  const ts2 = Date.UTC(2026, 0, 1, 8, 5, 0);
  assert.equal(formatFullTimestampTooltip(ts2, { locale: 'en', timeZone: 'UTC', hour12: true }), '8:05 AM, 1st January 2026');

  const ts3 = Date.UTC(2026, 0, 22, 8, 5, 0);
  assert.equal(formatFullTimestampTooltip(ts3, { locale: 'en', timeZone: 'UTC', hour12: true }), '8:05 AM, 22nd January 2026');

  const ts4 = Date.UTC(2026, 0, 23, 8, 5, 0);
  assert.equal(formatFullTimestampTooltip(ts4, { locale: 'en', timeZone: 'UTC', hour12: true }), '8:05 AM, 23rd January 2026');

  const zh = formatFullTimestampTooltip(ts1, { locale: 'zh-Hans', timeZone: 'UTC', hour12: false });
  assert.ok(zh.includes('2026'));
  assert.ok(zh.includes('11:39'));
  assert.ok(!zh.includes('·'));
});

test('buildMessageLink and parseMessageLinkHash round-trip special IDs and reject invalid hashes', () => {
  const url = buildMessageLink('task-123', 'task-123:turn_1:msg:0', 'http://127.0.0.1:4173/?tab=chat#old');
  assert.equal(url, 'http://127.0.0.1:4173/?tab=chat#task=task-123&msg=task-123%3Aturn_1%3Amsg%3A0');

  const parsed = parseMessageLinkHash(new URL(url).hash);
  assert.deepEqual(parsed, { taskId: 'task-123', itemId: 'task-123:turn_1:msg:0' });

  // Order independent and ignores extra parameters
  assert.deepEqual(parseMessageLinkHash('#foo=bar&msg=m1&task=t1'), { taskId: 't1', itemId: 'm1' });

  // Missing or malformed hashes return null
  assert.equal(parseMessageLinkHash(''), null);
  assert.equal(parseMessageLinkHash('#task=only'), null);
  assert.equal(parseMessageLinkHash('#msg=only'), null);
  assert.equal(parseMessageLinkHash('#task=t1&msg=%E0%A4%A'), null);
});

test('shouldCollapseUserMessage applies 2x fold threshold and resize hysteresis', () => {
  assert.equal(COLLAPSED_USER_MESSAGE_MAX_PX, 176);
  assert.equal(COLLAPSE_ENTER_THRESHOLD_PX, 352);
  assert.equal(COLLAPSE_EXIT_THRESHOLD_PX, 320);
  assert.equal(shouldCollapseUserMessage(120, false), false);
  assert.equal(shouldCollapseUserMessage(240, false), false);
  assert.equal(shouldCollapseUserMessage(COLLAPSE_ENTER_THRESHOLD_PX - 1, false), false);
  assert.equal(shouldCollapseUserMessage(COLLAPSE_ENTER_THRESHOLD_PX, false), true);

  // Within hysteresis band [320, 352): stays collapsed if already collapsible, stays open if not
  assert.equal(shouldCollapseUserMessage(336, false), false);
  assert.equal(shouldCollapseUserMessage(336, true), true);

  // Below exit threshold: stops being collapsible
  assert.equal(shouldCollapseUserMessage(COLLAPSE_EXIT_THRESHOLD_PX - 1, true), false);
  assert.equal(shouldCollapseUserMessage(0, true), false);
});

test('resolveUserMessageIntent detects steer and promoted intents and pending unread state', () => {
  assert.equal(resolveUserMessageIntent({}), null);
  assert.deepEqual(resolveUserMessageIntent({ meta: { intent: 'steer' } }), {
    intent: 'steer',
    unread: false,
  });
  assert.deepEqual(resolveUserMessageIntent({ meta: { intent: 'steer' }, status: 'pending' }), {
    intent: 'steer',
    unread: true,
  });
  assert.deepEqual(resolveUserMessageIntent({ meta: { intent: 'promoted_queued_to_steer' } }), {
    intent: 'promoted_queued_to_steer',
    unread: false,
  });
});

test('computeMessageRowFlags computes consecutive user grouping, steer continuation, and latest assistant', () => {
  const mk = (id: string, type: string, extra: Partial<TimelineItem> = {}): TimelineItem => ({
    id,
    taskId: 't1',
    type,
    text: id,
    createdAt: 1000,
    ...extra,
  });
  const entries: TimelineItem[][] = [
    [mk('u1', 'user')],
    [mk('a1', 'assistant', { status: 'completed' })],
    [mk('u2', 'user', { meta: { intent: 'steer' } })],
    [mk('u3', 'user', { meta: { intent: 'promoted_queued_to_steer' } })],
    [mk('a2', 'assistant', { status: 'completed' })],
    [mk('a3', 'assistant', { status: 'inProgress' })],
  ];
  const flags = computeMessageRowFlags(entries);
  assert.deepEqual(flags[0], {
    groupedWithPrevious: false,
    groupedWithNext: false,
    continuesSteer: false,
    isLatestAssistant: false,
  });
  assert.deepEqual(flags[1], {
    groupedWithPrevious: false,
    groupedWithNext: false,
    continuesSteer: false,
    isLatestAssistant: false,
  });
  assert.deepEqual(flags[2], {
    groupedWithPrevious: false,
    groupedWithNext: true,
    continuesSteer: false,
    isLatestAssistant: false,
  });
  assert.deepEqual(flags[3], {
    groupedWithPrevious: true,
    groupedWithNext: false,
    continuesSteer: true,
    isLatestAssistant: false,
  });
  // Last completed assistant is index 4 (index 5 is still streaming)
  assert.equal(flags[4].isLatestAssistant, true);
  assert.equal(flags[5].isLatestAssistant, false);
});

test('buildReplyToResponseMark builds opening excerpt with exact offsets and chat metadata', () => {
  const text = 'Here is the revised introduction.\n\nSecond paragraph with more details.';
  const mark = buildReplyToResponseMark(
    { id: 't1:turn1:msg1', text, createdAt: 1700000000000 },
    'Claude',
  );
  assert.ok(mark);
  assert.equal(mark.strip, 'chat:t1:turn1:msg1');
  assert.equal(mark.quote, 'Here is the revised introduction.');
  assert.ok(!mark.where.includes('·'));
  assert.deepEqual(mark.chat, {
    itemId: 't1:turn1:msg1',
    speaker: 'Claude',
    createdAt: 1700000000000,
    startOffset: 0,
    endOffset: 'Here is the revised introduction.'.length,
  });

  // Word-boundary truncation for long opening paragraphs
  const longPara = 'word '.repeat(80).trim();
  const excerpt = extractAssistantOpeningExcerpt(longPara, 50);
  assert.ok(excerpt);
  assert.ok(excerpt.quote.length <= 50);
  assert.equal(longPara.slice(excerpt.startOffset, excerpt.endOffset), excerpt.quote);

  // Empty text returns null
  assert.equal(buildReplyToResponseMark({ id: 'a', text: '   ', createdAt: 1 }, 'Codex'), null);

  // Round-trip `Chat - <speaker>` through reviewNotesInstructions & readNotesInstructions
  const instructions = reviewNotesInstructions([
    { where: mark.where, quote: mark.quote, comment: 'Expand this proof.', chat: mark.chat },
  ]);
  assert.ok(instructions.startsWith('Respond to these annotated excerpts from the conversation.'));
  const parsed = readNotesInstructions(instructions);
  assert.ok(parsed);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].where, 'Chat - Claude');
  assert.equal(parsed[0].quote, mark.quote);
  assert.equal(parsed[0].comment, 'Expand this proof.');
});

test('extractEditableUserPrompt, extractUserCopyText, and buildForkRequestPayload handle all variants', () => {
  assert.deepEqual(
    extractEditableUserPrompt({
      text: 'Tighten the abstract.',
      meta: { skill: { id: 'polish', name: 'Polish' } },
    }),
    { text: 'Tighten the abstract.', skillId: 'polish' },
  );
  assert.deepEqual(
    extractEditableUserPrompt({
      text: 'Full prompt text',
      meta: { request: 'Original author request' },
    }),
    { text: 'Original author request', skillId: null },
  );
  // Notes messages without meta.request must not dump raw system preamble into composer
  const rawNotesPrompt = reviewNotesInstructions([
    { where: 'Chat - Claude', quote: 'Quoted excerpt', comment: 'Follow up' },
  ]);
  assert.deepEqual(
    extractEditableUserPrompt({
      text: rawNotesPrompt,
      meta: { skill: { id: 'polish', name: 'Polish' } },
    }),
    { text: '', skillId: 'polish' },
  );
  assert.deepEqual(
    extractEditableUserPrompt({
      text: 'Should not leak when notes has no request',
      meta: { notes: [{ where: 'Page 1', quote: 'foo', comment: 'bar' }] },
    }),
    { text: '', skillId: null },
  );

  assert.equal(
    extractUserCopyText({
      text: '',
      meta: { build: { error: 'Undefined control sequence', details: ['l.42 \\foo'] } },
    }),
    'Undefined control sequence\nl.42 \\foo',
  );

  assert.deepEqual(
    buildForkRequestPayload({ itemId: 'msg-1', taskTitle: 'Revise section 2' }),
    { itemId: 'msg-1', title: 'Revise section 2 (fork)' },
  );
  assert.deepEqual(
    buildForkRequestPayload({ beforeItemId: 'user-2', taskTitle: 'Revise section 2 (fork)' }),
    { beforeItemId: 'user-2', title: 'Revise section 2 (fork)' },
  );
});
