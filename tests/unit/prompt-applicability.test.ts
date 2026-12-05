import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentBackend, AgentBackendInfo } from '@hermit/protocol';
import { promptAppliesToBackend, promptPickSurvivesBackendChange } from '../../web/src/utils/prompts.ts';

const info = (backend: string, builtinPromptIds: string[]): AgentBackendInfo => ({
  backend: backend as AgentBackend,
  available: true,
  permissionModes: [],
  features: [],
  builtinPromptIds,
});

const backends = [info('claude-code', ['claude_code', 'none']), info('codex', ['runtime_default'])];

test('a builtin prompt belongs only to the runtime that declares it', () => {
  assert.equal(promptAppliesToBackend('claude_code', 'claude-code', backends), true);
  assert.equal(promptAppliesToBackend('none', 'claude-code', backends), true);
  assert.equal(promptAppliesToBackend('runtime_default', 'codex', backends), true);

  // Crossing the pick over a reload must not send it to the other runtime:
  // the server validates `(id, backend)` and would start no run at all.
  assert.equal(promptAppliesToBackend('runtime_default', 'claude-code', backends), false);
  assert.equal(promptAppliesToBackend('claude_code', 'codex', backends), false);
  assert.equal(promptAppliesToBackend('none', 'codex', backends), false);
});

test('a builtin waits for the runtime declaration instead of assuming Claude Code', () => {
  // `/api/backends` has not answered yet: no pair can be verified, so nothing
  // is sent and the server resolves its own default. Guessing Claude's preset
  // is what used to send `claude_code` to a Codex draft and fail the run.
  assert.equal(promptAppliesToBackend('claude_code', 'claude-code', null), false);
  assert.equal(promptAppliesToBackend('claude_code', 'codex', null), false);
  assert.equal(promptAppliesToBackend('runtime_default', 'codex', null), false);
  // An absent backend still resolves to the default runtime once the list is
  // there; the list, not the fallback, decides the pair.
  assert.equal(promptAppliesToBackend('claude_code', undefined, backends), true);
  assert.equal(promptAppliesToBackend('runtime_default', undefined, backends), false);
});

test('a new runtime is driven by its declaration, not a backend name', () => {
  const other = 'other' as AgentBackend;
  const declared = [info('claude-code', ['claude_code', 'none']), info('other', ['other_default'])];
  assert.equal(promptAppliesToBackend('other_default', other, declared), true);
  assert.equal(promptAppliesToBackend('other_default', 'claude-code', declared), false);
  // Another runtime's builtin is still a builtin, so it does not apply here.
  assert.equal(promptAppliesToBackend('claude_code', other, declared), false);
});

test('a library prompt is backend-agnostic', () => {
  // Custom prompts are text the server renders, with no runtime meaning.
  assert.equal(promptAppliesToBackend('custom-prompt-1', 'claude-code', backends), true);
  assert.equal(promptAppliesToBackend('custom-prompt-1', 'codex', backends), true);
});

test('switching the draft runtime keeps a library prompt and drops a builtin', () => {
  const prompts = [{ id: 'custom-prompt-1' }];
  assert.equal(promptPickSurvivesBackendChange('custom-prompt-1', backends, prompts), true);
  // A builtin belongs to its runtime; the new runtime's default applies.
  assert.equal(promptPickSurvivesBackendChange('claude_code', backends, prompts), false);
  assert.equal(promptPickSurvivesBackendChange('runtime_default', backends, prompts), false);
  // A library prompt deleted in another window must not survive either.
  assert.equal(promptPickSurvivesBackendChange('custom-prompt-1', backends, []), false);
  // Before the library answers, a non-builtin pick is kept; draft validation
  // clears it when the list arrives and the prompt is gone.
  assert.equal(promptPickSurvivesBackendChange('custom-prompt-1', backends, null), true);
  // No pick: nothing to keep, and the new default applies.
  assert.equal(promptPickSurvivesBackendChange(undefined, backends, prompts), false);
});
