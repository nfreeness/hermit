import assert from 'node:assert/strict';
import test from 'node:test';
import type { SessionPulse } from '../claude/parser.js';
import { readPulseForSession, registerHarness, type Harness } from './registry.js';

/**
 * The external-turn tracker asks the registry for a pulse, not the Claude
 * store. These tests pin the two ways a session's owner is decided: the
 * backend Hermit recorded, and the transcript file a probe finds.
 */

function pulse(id: string): SessionPulse {
  return {
    messageCount: id.length,
    interrupted: false,
    turnHadContent: true,
    lastActivityAt: '2026-01-01T00:00:01.000Z',
    lastTurnEnd: null,
    turnEnded: true,
  };
}

function harness(backend: 'claude-code' | 'codex', owned: string, calls: string[]): Harness {
  return {
    backend,
    readModel: {
      transcript: 'native-jsonl',
      history: 'native',
      title: { source: 'appended-line', lineTypes: ['custom-title', 'ai-title'] },
      externalSessions: true,
      resume: 'native',
    },
    features: [],
    builtinPrompts: [{ id: 'none', kind: 'none' }],
    availability: () => ({ available: true }),
    startRun: () => {
      throw new Error('this test does not run a harness');
    },
    transcript: {
      listSessions: () => [],
      getSession: () => null,
      hasSession: (id: string) => id === owned,
      listProjects: () => [],
      sessionsForProject: () => [],
      projectIdFor: (path: string) => path,
      projectPathFromId: () => null,
      knownProjectPaths: () => new Set<string>(),
      readGoal: async () => null,
      readSessionPermissionMode: async () => null,
      readSessionModeInfo: () => null,
      readPulse: async (id: string) => {
        calls.push(`${backend}:${id}`);
        return pulse(id);
      },
    },
    scan: () => ({ files: [], unreadableDirs: new Set<string>(), readable: true }),
    rootReadable: () => true,
    hasSession: (id: string) => id === owned,
    transcriptFile: () => null,
  };
}

test('pulse dispatch follows the transcript probe to the owning backend', async () => {
  const calls: string[] = [];
  registerHarness(harness('claude-code', 'claude-owned', calls));
  registerHarness(harness('codex', 'codex-owned', calls));

  const result = await readPulseForSession('codex-owned');
  assert.equal(result?.messageCount, 'codex-owned'.length);
  assert.deepEqual(calls, ['codex:codex-owned']);
});

test('a recorded backend wins over a probe', async () => {
  const calls: string[] = [];
  registerHarness(harness('claude-code', 'claude-owned', calls));
  registerHarness(harness('codex', 'codex-owned', calls));

  // Both harnesses can see this id only through the recorded fact; the
  // registry must not enumerate files when Hermit already knows the owner.
  await readPulseForSession('shared-id', 'codex');
  assert.deepEqual(calls, ['codex:shared-id']);
});

test('an unowned session has no pulse', async () => {
  const calls: string[] = [];
  registerHarness(harness('claude-code', 'claude-owned', calls));
  registerHarness(harness('codex', 'codex-owned', calls));
  assert.equal(await readPulseForSession('nobody-owns-this'), null);
  assert.deepEqual(calls, []);
});
