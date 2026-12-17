import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { AGENT_BACKENDS, type BuiltinRuntime, type Item, type TurnInfo } from '@hermit/protocol';

/**
 * The turn-identity contract every harness's read side must satisfy.
 *
 * A live run names its turn with the id Hermit minted for the prompt
 * (`turnUuid`), and the transcript must use that same id. When a runtime mints
 * its own turn id, the read side aliases it and keeps the native one in
 * `TurnInfo.nativeId` for the operations that cut or fork by turn. Without
 * this, the end of a turn renders twice — once from the stale transcript and
 * once from the live tail — until the detail refresh catches up.
 *
 * The fixture map is typed by `BuiltinRuntime`: a newly declared built-in
 * harness fails to compile until it adds a fixture here.
 */

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-turn-identity-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.CLAUDE_CONFIG_DIR = path.join(stateDir, 'claude');

// `parser.ts` reads the config env at import time, so the env must be set first.
const { parseSessionFile } = await import('../claude/parser.js');
const { codexSummary, foldRollout } = await import('../codex/rollout/view.js');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

interface Fixture {
  /** The id Hermit minted for the prompt; this is what the live stream carries. */
  clientTurnId: string;
  /** The id the runtime uses; equal to the client id when the runtime adopts it. */
  nativeTurnId: string;
  items: Item[];
  turns: TurnInfo[];
  lastTurnId?: string;
}

function claudeFixture(): Fixture {
  const session = `turn-identity-${randomUUID()}`;
  const projectDir = path.join(process.env.CLAUDE_CONFIG_DIR as string, 'projects', '-tmp-hermit-turn-identity');
  fs.mkdirSync(projectDir, { recursive: true });
  const file = path.join(projectDir, `${session}.jsonl`);
  const row = (value: Record<string, unknown>) =>
    JSON.stringify({
      sessionId: session,
      cwd: '/tmp/hermit-turn-identity',
      isSidechain: false,
      isMeta: false,
      ...value,
    });
  const clientTurnId = 'client-turn-claude';
  fs.writeFileSync(
    file,
    `${[
      row({
        type: 'user',
        uuid: clientTurnId,
        promptId: 'prompt-1',
        parentUuid: 'root-1',
        timestamp: '2026-01-01T00:00:00.000Z',
        message: { role: 'user', content: 'hi' },
      }),
      row({
        type: 'assistant',
        uuid: 'assistant-1',
        parentUuid: clientTurnId,
        timestamp: '2026-01-01T00:00:01.000Z',
        message: { id: 'msg-1', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'ok' }] },
      }),
      row({
        type: 'system',
        subtype: 'turn_duration',
        uuid: 'duration-1',
        parentUuid: 'assistant-1',
        timestamp: '2026-01-01T00:00:02.000Z',
        durationMs: 2000,
        messageCount: 2,
      }),
    ].join('\n')}\n`,
  );
  const parsed = parseSessionFile(file, session, true);
  return {
    clientTurnId,
    // Claude Code stores the prompt uuid as the turn id, so there is nothing
    // to alias; the runtime id and the UI id are the same value.
    nativeTurnId: clientTurnId,
    items: parsed.items,
    turns: parsed.turns,
    lastTurnId: parsed.summary.lastTurnId,
  };
}

function codexFixture(): Fixture {
  const clientTurnId = 'client-turn-codex';
  const nativeTurnId = 'native-turn-codex';
  const T0 = '2026-01-01T00:00:00.000Z';
  const T1 = '2026-01-01T00:00:01.000Z';
  const T2 = '2026-01-01T00:00:02.000Z';
  const T3 = '2026-01-01T00:00:03.000Z';
  const rows = [
    {
      timestamp: T0,
      type: 'session_meta',
      payload: { id: 'thread-1', cwd: '/tmp/hermit-turn-identity', timestamp: T0 },
    },
    {
      timestamp: T1,
      type: 'turn_context',
      payload: { turn_id: nativeTurnId, cwd: '/tmp/hermit-turn-identity', model: 'gpt-test' },
    },
    {
      timestamp: T1,
      type: 'event_msg',
      payload: { type: 'task_started', turn_id: nativeTurnId, started_at: 1767225601 },
    },
    {
      timestamp: T2,
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        turn_id: nativeTurnId,
        item: {
          type: 'UserMessage',
          id: 'user-item',
          client_id: clientTurnId,
          content: [{ type: 'text', text: 'hi' }],
        },
      },
    },
    {
      timestamp: T3,
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        turn_id: nativeTurnId,
        item: { type: 'AgentMessage', id: 'agent-item', text: 'ok' },
      },
    },
    {
      timestamp: T3,
      type: 'event_msg',
      payload: { type: 'task_complete', turn_id: nativeTurnId, duration_ms: 2000 },
    },
  ];
  const fold = foldRollout(rows, false, { items: true });
  const summary = codexSummary(fold, { id: 'codex-session', size: 1, mtimeMs: Date.parse(T3) });
  return {
    clientTurnId,
    nativeTurnId,
    items: fold.items,
    turns: fold.turns,
    lastTurnId: summary?.lastTurnId,
  };
}

const FIXTURES: Record<BuiltinRuntime, Fixture> = {
  'claude-code': claudeFixture(),
  codex: codexFixture(),
};

for (const runtime of AGENT_BACKENDS) {
  test(`${runtime}: the transcript names turns by the id the live run broadcasts`, () => {
    const fixture = FIXTURES[runtime];
    const turn = fixture.turns.find((candidate) => candidate.id === fixture.clientTurnId);
    assert.ok(turn, 'the turn is keyed by the id Hermit minted for the prompt');
    assert.equal(fixture.lastTurnId, fixture.clientTurnId);

    // A runtime that mints its own id keeps it for edit/fork cuts, never for
    // grouping. A runtime that adopts the client id has nothing to keep.
    if (fixture.nativeTurnId === fixture.clientTurnId) assert.equal(turn.nativeId, undefined);
    else assert.equal(turn.nativeId, fixture.nativeTurnId);

    const turnIds = new Set(fixture.turns.map((candidate) => candidate.id));
    for (const item of fixture.items) {
      if (!item.turnId) continue;
      assert.ok(turnIds.has(item.turnId), `${item.kind} ${item.id} points at a real turn`);
    }
  });
}

test('codex keeps the native duration reported by the runtime', () => {
  const turn = FIXTURES.codex.turns.find((candidate) => candidate.id === FIXTURES.codex.clientTurnId);
  assert.ok(turn);
  assert.equal(turn.durationMs, 2_000);
  assert.equal(turn.source, 'native');
});
