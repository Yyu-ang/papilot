import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FOLLOW_UP_BEHAVIOR_KEY,
  alternateFollowUpBehavior,
  isAlternateDispatchModifier,
  isAlternateSubmitKey,
  isMacPlatform,
  loadFollowUpBehavior,
  parseFollowUpBehavior,
  resolveComposerDispatchMode,
  saveFollowUpBehavior,
} from '../src/web/composer-dispatch.ts';

test('parseFollowUpBehavior defaults invalid or missing values to queue', () => {
  assert.equal(parseFollowUpBehavior(undefined), 'queue');
  assert.equal(parseFollowUpBehavior(null), 'queue');
  assert.equal(parseFollowUpBehavior(''), 'queue');
  assert.equal(parseFollowUpBehavior('queue'), 'queue');
  assert.equal(parseFollowUpBehavior('steer'), 'steer');
  assert.equal(parseFollowUpBehavior('other'), 'queue');
});

test('alternateFollowUpBehavior flips between queue and steer', () => {
  assert.equal(alternateFollowUpBehavior('queue'), 'steer');
  assert.equal(alternateFollowUpBehavior('steer'), 'queue');
});

test('resolveComposerDispatchMode returns send when idle regardless of behavior or modifier', () => {
  assert.equal(resolveComposerDispatchMode({ running: false, defaultBehavior: 'queue', alternateModifier: false }), 'send');
  assert.equal(resolveComposerDispatchMode({ running: false, defaultBehavior: 'queue', alternateModifier: true }), 'send');
  assert.equal(resolveComposerDispatchMode({ running: false, defaultBehavior: 'steer', alternateModifier: false }), 'send');
  assert.equal(resolveComposerDispatchMode({ running: false, defaultBehavior: 'steer', alternateModifier: true }), 'send');
});

test('resolveComposerDispatchMode respects defaultBehavior and flips on alternateModifier while running', () => {
  assert.equal(resolveComposerDispatchMode({ running: true, defaultBehavior: 'queue', alternateModifier: false }), 'queue');
  assert.equal(resolveComposerDispatchMode({ running: true, defaultBehavior: 'queue', alternateModifier: true }), 'steer');
  assert.equal(resolveComposerDispatchMode({ running: true, defaultBehavior: 'steer', alternateModifier: false }), 'steer');
  assert.equal(resolveComposerDispatchMode({ running: true, defaultBehavior: 'steer', alternateModifier: true }), 'queue');
});

test('isAlternateDispatchModifier matches Meta on macOS and Ctrl on non-macOS', () => {
  assert.equal(isMacPlatform('MacIntel'), true);
  assert.equal(isMacPlatform('Linux x86_64'), false);
  assert.equal(isMacPlatform('Win32'), false);

  assert.equal(isAlternateDispatchModifier({ metaKey: true, ctrlKey: false }, true), true);
  assert.equal(isAlternateDispatchModifier({ metaKey: false, ctrlKey: true }, true), false);
  assert.equal(isAlternateDispatchModifier({ metaKey: false, ctrlKey: true }, false), true);
  assert.equal(isAlternateDispatchModifier({ metaKey: true, ctrlKey: false }, false), false);
});

test('isAlternateSubmitKey adapts to enter vs mod-enter send-key preference', () => {
  // Enter-to-send: Cmd+Enter (Mac) / Ctrl+Enter (non-Mac) flips; Shift+Cmd+Enter does not.
  assert.equal(isAlternateSubmitKey({ metaKey: true, ctrlKey: false, shiftKey: false, altKey: false }, 'enter', true), true);
  assert.equal(isAlternateSubmitKey({ metaKey: true, ctrlKey: false, shiftKey: true, altKey: false }, 'enter', true), false);
  assert.equal(isAlternateSubmitKey({ metaKey: false, ctrlKey: true, shiftKey: false, altKey: false }, 'enter', false), true);
  assert.equal(isAlternateSubmitKey({ metaKey: false, ctrlKey: false, shiftKey: false, altKey: false }, 'enter', true), false);

  // Mod+Enter-to-send: plain Cmd/Ctrl+Enter sends normally (not alternate); Shift+Cmd/Ctrl+Enter flips!
  assert.equal(isAlternateSubmitKey({ metaKey: true, ctrlKey: false, shiftKey: false, altKey: false }, 'mod-enter', true), false);
  assert.equal(isAlternateSubmitKey({ metaKey: true, ctrlKey: false, shiftKey: true, altKey: false }, 'mod-enter', true), true);
  assert.equal(isAlternateSubmitKey({ metaKey: false, ctrlKey: true, shiftKey: false, altKey: false }, 'mod-enter', false), false);
  assert.equal(isAlternateSubmitKey({ metaKey: false, ctrlKey: true, shiftKey: true, altKey: false }, 'mod-enter', false), true);
});

test('saveFollowUpBehavior persists and restores across in-memory browser storage', () => {
  assert.equal(FOLLOW_UP_BEHAVIOR_KEY, 'papilot:follow-up-behavior');
  saveFollowUpBehavior('queue');
  assert.equal(loadFollowUpBehavior(), 'queue');
  saveFollowUpBehavior('steer');
  assert.equal(loadFollowUpBehavior(), 'steer');
  saveFollowUpBehavior('queue');
  assert.equal(loadFollowUpBehavior(), 'queue');
});
