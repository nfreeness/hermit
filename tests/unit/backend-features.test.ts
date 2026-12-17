import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentBackendInfo } from '@hermit/protocol';
import {
  capabilitiesBackendFor,
  capabilityKey,
  goalControlFor,
  goalFromTranscript,
  isNativeGoalCommand,
  isNativeGoalControlCommand,
  questionCardActions,
  supportsFeature,
} from '../../web/src/utils/backend.ts';

const info = (backend: 'claude-code' | 'codex', features: AgentBackendInfo['features']): AgentBackendInfo => ({
  backend,
  available: true,
  permissionModes: [],
  features,
  builtinPromptIds: [],
});

const claude = info('claude-code', [
  'fork',
  'rename',
  'delete',
  'archive',
  'goal',
  'compact',
  'editResend',
  'sideQuestion',
  'questionChat',
]);
const codex = info('codex', ['rename', 'delete', 'archive', 'compact', 'fork']);

test('a model or command cache key stays inside its runtime', () => {
  assert.equal(capabilityKey('codex', '/work'), 'codex|/work');
  assert.equal(capabilityKey('claude-code', '/work'), 'claude-code|/work');
  assert.notEqual(capabilityKey('codex', '/work'), capabilityKey('claude-code', '/work'));
  // Absent on the wire still means Claude Code.
  assert.equal(capabilityKey(undefined, '/work'), 'claude-code|/work');
});

test('the picker reads the runtime the draft will actually start on', () => {
  assert.equal(capabilitiesBackendFor(null, 'codex'), 'codex');
  assert.equal(capabilitiesBackendFor({ backend: 'codex' }, 'claude-code'), 'codex');
  // A promoted session with no summary yet is still its draft's runtime.
  assert.equal(capabilitiesBackendFor(undefined, 'codex'), 'codex');
  // Legacy records omit the backend, which means Claude Code.
  assert.equal(capabilitiesBackendFor({}, 'codex'), 'claude-code');
});

test('features come from the declaration, not from a hardcoded backend', () => {
  assert.equal(supportsFeature([claude, codex], 'codex', 'rename'), true);
  assert.equal(supportsFeature([claude, codex], 'codex', 'delete'), true);
  assert.equal(supportsFeature([claude, codex], 'codex', 'compact'), true);
  assert.equal(supportsFeature([claude, codex], 'codex', 'fork'), true);
  assert.equal(supportsFeature([claude, codex], 'codex', 'goal'), false);
  assert.equal(supportsFeature([claude, codex], 'claude-code', 'fork'), true);
  assert.equal(supportsFeature([claude, codex], undefined, 'rename'), true);
});

test('a native goal command is a runtime mutation, not a chat row', () => {
  const native = { ...info('codex', ['goal']), goalControl: 'native' as const };
  assert.equal(goalControlFor([claude, native], 'codex'), 'native');
  assert.equal(goalControlFor([claude, native], 'claude-code'), 'slash');
  // Absent declaration (an old server) keeps the slash-command baseline.
  assert.equal(goalControlFor([claude, codex], 'codex'), 'slash');

  assert.equal(isNativeGoalCommand([claude, native], 'codex', '/goal 发布 0.3'), true);
  assert.equal(isNativeGoalCommand([claude, native], 'codex', '/goal resume'), true);
  assert.equal(isNativeGoalCommand([claude, native], 'codex', '  /goal clear'), true);
  // Not the command: an ordinary message beginning with the same letters.
  assert.equal(isNativeGoalCommand([claude, native], 'codex', '/goals 看看'), false);
  assert.equal(isNativeGoalCommand([claude, native], 'codex', '说说 /goal'), false);
  // Claude Code reads its own `/goal`; its command row is real.
  assert.equal(isNativeGoalCommand([claude, native], 'claude-code', '/goal 发布 0.3'), false);
  assert.equal(isNativeGoalCommand(null, 'codex', '/goal 发布 0.3'), false);
});

test('a fresh detail writes a goal only for a transcript-readable session runtime', () => {
  const native = { ...info('codex', ['goal']), goalControl: 'native' as const };
  assert.equal(goalFromTranscript([claude, native], 'claude-code'), true);
  assert.equal(goalFromTranscript([claude, native], undefined), true);
  assert.equal(goalFromTranscript([claude, native], 'codex'), false);
  // Before `/api/backends` answers, only the Claude Code baseline is known to
  // be slash-driven; an unknown second runtime must not be treated as slash.
  // The draft's runtime never decides this, only the session's own backend.
  assert.equal(goalFromTranscript(null, 'claude-code'), true);
  assert.equal(goalFromTranscript(null, undefined), true);
  assert.equal(goalFromTranscript(null, 'codex'), false);
  assert.equal(goalFromTranscript(undefined, 'codex'), false);
  // An old server's list without a goalControl declaration keeps slash.
  assert.equal(goalFromTranscript([claude, codex], 'codex'), true);
});

test('only a native goal control stays out of the live transcript', () => {
  const native = { ...info('codex', ['goal']), goalControl: 'native' as const };
  // A condition is the prompt that started the goal: it keeps its bubble.
  assert.equal(isNativeGoalControlCommand([claude, native], 'codex', '/goal 发布 0.3'), false);
  assert.equal(isNativeGoalControlCommand([claude, native], 'codex', '/goal clear the build cache'), false);
  // Controls carry no message of their own.
  assert.equal(isNativeGoalControlCommand([claude, native], 'codex', '/goal resume'), true);
  assert.equal(isNativeGoalControlCommand([claude, native], 'codex', '  /goal CLEAR '), true);
  assert.equal(isNativeGoalControlCommand([claude, native], 'codex', '/goal continue'), true);
  // Claude Code reads its own `/goal`; its command row is real.
  assert.equal(isNativeGoalControlCommand([claude, native], 'claude-code', '/goal clear'), false);
});

test('a declared capability has an entry; an undeclared one stays hidden', () => {
  // Codex really declares these after the runtime operations landed; the UI
  // must show the entry rather than fall back to "no second runtime".
  for (const feature of ['compact', 'fork'] as const) {
    assert.equal(supportsFeature([claude, codex], 'codex', feature), true, feature);
  }
  // Capabilities it does not declare keep their entries hidden even though
  // Claude Code has them.
  for (const feature of ['goal', 'editResend', 'sideQuestion', 'questionChat'] as const) {
    assert.equal(supportsFeature([claude, codex], 'codex', feature), false, feature);
  }
});

test('the question card only offers chat where the runtime reads the picks back', () => {
  assert.deepEqual(questionCardActions([claude, codex], 'claude-code'), { chat: true });
  assert.deepEqual(questionCardActions([claude, codex], 'codex'), { chat: false });
  // Unknown list: the Claude Code baseline, never a second runtime.
  assert.deepEqual(questionCardActions(null, 'claude-code'), { chat: true });
  assert.deepEqual(questionCardActions(null, 'codex'), { chat: false });
});

test('an answered list is authoritative about the backends it names', () => {
  assert.equal(supportsFeature([claude], 'codex', 'rename'), false);
  assert.equal(supportsFeature([claude], 'claude-code', 'fork'), true);
  // Answered with nothing: no backend declares any feature.
  assert.equal(supportsFeature([], 'claude-code', 'fork'), false);
  assert.equal(supportsFeature([], 'codex', 'rename'), false);
});

test('an unloaded list falls back to the Claude Code baseline, never a second runtime', () => {
  // A failed or not-yet-answered `/api/backends` must not hide the default
  // runtime's entries, or one failure would remove fork/compact/goal forever.
  assert.equal(supportsFeature(null, 'claude-code', 'fork'), true);
  assert.equal(supportsFeature(undefined, 'claude-code', 'compact'), true);
  assert.equal(supportsFeature(null, undefined, 'goal'), true);
  // The baseline is only Claude Code: an unknown list says nothing about a
  // backend that may not even be installed.
  assert.equal(supportsFeature(null, 'codex', 'rename'), false);
  assert.equal(supportsFeature(undefined, 'codex', 'delete'), false);
});

test('entry points follow the declared capability, not the backend name', () => {
  // Codex declares neither edit-resend nor side questions; the composer's
  // message rows and workbench must hide those entries there.
  assert.equal(supportsFeature([claude, codex], 'codex', 'editResend'), false);
  assert.equal(supportsFeature([claude, codex], 'codex', 'sideQuestion'), false);
  assert.equal(supportsFeature([claude, codex], 'claude-code', 'editResend'), true);
  assert.equal(supportsFeature([claude, codex], 'claude-code', 'sideQuestion'), true);
  // With no list, the entry stays on the Claude Code draft but not on Codex.
  assert.equal(supportsFeature(null, 'claude-code', 'editResend'), true);
  assert.equal(supportsFeature(null, 'codex', 'sideQuestion'), false);
});
