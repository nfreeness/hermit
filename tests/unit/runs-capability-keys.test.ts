import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModelInfo, ServerMsg, SlashCommandInfo } from '@hermit/protocol';
import { emptyRuns, runsReducer } from '../../web/src/state/runs.ts';
import { capabilityKey } from '../../web/src/utils/backend.ts';

const model = (value: string): ModelInfo => ({ value, displayName: value });
const command = (name: string): SlashCommandInfo => ({ name });

const modelsUpdate = (backend: 'claude-code' | 'codex', cwd: string, models: ModelInfo[]) =>
  ({ type: 'models_update', backend, cwd, models }) as Extract<ServerMsg, { type: 'models_update' }>;

const commandsUpdate = (backend: 'claude-code' | 'codex', cwd: string, commands: SlashCommandInfo[]) =>
  ({ type: 'commands_update', backend, cwd, commands }) as Extract<ServerMsg, { type: 'commands_update' }>;

test('model lists for one directory do not mix runtimes', () => {
  let state = runsReducer(emptyRuns, {
    type: 'event',
    message: modelsUpdate('claude-code', '/work', [model('sonnet')]),
  });
  state = runsReducer(state, { type: 'event', message: modelsUpdate('codex', '/work', [model('gpt-5')]) });

  assert.deepEqual(
    state.models[capabilityKey('claude-code', '/work')]?.map((item) => item.value),
    ['sonnet'],
  );
  assert.deepEqual(
    state.models[capabilityKey('codex', '/work')]?.map((item) => item.value),
    ['gpt-5'],
  );
  assert.equal(state.models['/work'], undefined);
});

test('command lists follow the same per-runtime key', () => {
  let state = runsReducer(emptyRuns, {
    type: 'event',
    message: commandsUpdate('claude-code', '/work', [command('compact')]),
  });
  state = runsReducer(state, { type: 'event', message: commandsUpdate('codex', '/work', [command('review')]) });

  assert.deepEqual(
    state.commands[capabilityKey('claude-code', '/work')]?.map((item) => item.name),
    ['compact'],
  );
  assert.deepEqual(
    state.commands[capabilityKey('codex', '/work')]?.map((item) => item.name),
    ['review'],
  );
});
