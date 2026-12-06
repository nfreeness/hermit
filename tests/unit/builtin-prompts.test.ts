import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentBackend, AgentBackendInfo } from '@hermit/protocol';
import { builtinPromptChoices } from '../../web/src/utils/prompts.ts';

const info = (backend: string, builtinPromptIds: string[]): AgentBackendInfo => ({
  backend: backend as AgentBackend,
  available: true,
  permissionModes: [],
  features: [],
  builtinPromptIds,
});

const backends = [info('claude-code', ['claude_code', 'none']), info('codex', ['runtime_default'])];

test('builtin prompt rows come from the runtime declaration, not the backend name', () => {
  assert.deepEqual(
    builtinPromptChoices(backends, 'claude-code').map((choice) => choice.id),
    ['claude_code', 'none'],
  );
  assert.deepEqual(
    builtinPromptChoices(backends, 'codex').map((choice) => choice.id),
    ['runtime_default'],
  );
  // Nothing is offered before the server answers: a guessed baseline would put
  // Claude Code's presets in a Codex draft.
  assert.deepEqual(builtinPromptChoices(null, 'claude-code'), []);
  assert.deepEqual(builtinPromptChoices(undefined, 'codex'), []);
});

test('a new runtime brings its own ids without a UI change', () => {
  const other = 'other' as AgentBackend;
  const declared = [info('claude-code', ['claude_code', 'none']), info('other', ['other_default'])];
  assert.deepEqual(
    builtinPromptChoices(declared, other).map((choice) => choice.id),
    ['other_default'],
  );
  // A label this build does not know falls back to the id itself.
  assert.equal(builtinPromptChoices(declared, other)[0]?.name, 'other_default');
});
