import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * `mcp__ccd_turn__update_plan` is session-level and incremental: the card in
 * a turn must show that turn's end state, and an `advance` in a later turn
 * must continue the earlier plan instead of starting from null.
 */
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-plan-test-'));
const configDir = path.join(stateDir, 'claude');
const projectDir = path.join(configDir, 'projects', '-private-tmp-hermit-plan');
fs.mkdirSync(projectDir, { recursive: true });
process.env.HERMIT_STATE_DIR = stateDir;
process.env.CLAUDE_CONFIG_DIR = configDir;

const { parseSessionFile } = await import('./store.js');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

const CWD = '/private/tmp/hermit-plan';

function row(session: string, value: Record<string, unknown>): string {
  return `${JSON.stringify({
    sessionId: session,
    cwd: CWD,
    isSidechain: false,
    isMeta: false,
    ...value,
  })}\n`;
}

function user(session: string, uuid: string, text: string, timestamp: string, parent: string | null): string {
  return row(session, {
    type: 'user',
    uuid,
    promptId: `prompt-${uuid}`,
    ...(parent ? { parentUuid: parent } : {}),
    timestamp,
    message: { role: 'user', content: text },
  });
}

function tools(
  session: string,
  uuid: string,
  messageId: string,
  timestamp: string,
  parent: string,
  calls: { id: string; name: string; input: unknown }[],
): string {
  return row(session, {
    type: 'assistant',
    uuid,
    parentUuid: parent,
    timestamp,
    message: {
      id: messageId,
      model: 'claude-sonnet-5-5',
      content: calls.map((call) => ({
        type: 'tool_use',
        id: call.id,
        name: call.name,
        input: call.input,
      })),
    },
  });
}

function toolResult(session: string, uuid: string, timestamp: string, parent: string, toolUseId: string): string {
  return row(session, {
    type: 'user',
    uuid,
    parentUuid: parent,
    timestamp,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'ok' }],
    },
  });
}

function turnDuration(session: string, uuid: string, timestamp: string, parent: string): string {
  return row(session, {
    type: 'system',
    subtype: 'turn_duration',
    uuid,
    parentUuid: parent,
    timestamp,
    durationMs: 1000,
  });
}

function lastPrompt(session: string, leafUuid: string): string {
  return row(session, { type: 'last-prompt', lastPrompt: 'x', leafUuid });
}

function write(session: string, lines: string[]): string {
  const file = path.join(projectDir, `${session}.jsonl`);
  fs.writeFileSync(file, lines.join(''));
  return file;
}

test('the plan card is a turn-end snapshot and advances across turns', () => {
  const session = 'plan';
  const file = write(session, [
    user(session, 'u1', 'go', '2026-01-01T10:00:00.000Z', null),
    tools(session, 'a1', 'm1', '2026-01-01T10:00:01.000Z', 'u1', [
      {
        id: 't1',
        name: 'mcp__ccd_turn__update_plan',
        input: {
          scope: 'first_task',
          items: [
            { content: 'one', status: 'pending' },
            { content: 'two', status: 'pending' },
          ],
        },
      },
    ]),
    toolResult(session, 'r1', '2026-01-01T10:00:02.000Z', 'a1', 't1'),
    tools(session, 'a2', 'm2', '2026-01-01T10:00:03.000Z', 'r1', [
      {
        id: 't2',
        name: 'mcp__ccd_turn__update_plan',
        input: { done: [1], start: 2 },
      },
    ]),
    toolResult(session, 'r2', '2026-01-01T10:00:04.000Z', 'a2', 't2'),
    turnDuration(session, 'd1', '2026-01-01T10:00:05.000Z', 'r2'),
    user(session, 'u2', 'continue', '2026-01-01T10:01:00.000Z', 'd1'),
    tools(session, 'a3', 'm3', '2026-01-01T10:01:01.000Z', 'u2', [
      {
        id: 't3',
        name: 'mcp__ccd_turn__update_plan',
        input: { advance: true },
      },
    ]),
    toolResult(session, 'r3', '2026-01-01T10:01:02.000Z', 'a3', 't3'),
    turnDuration(session, 'd2', '2026-01-01T10:01:03.000Z', 'r3'),
    lastPrompt(session, 'd2'),
  ]);

  const parsed = parseSessionFile(file, session, true);
  const cards = parsed.items.filter((item): item is Extract<typeof item, { kind: 'plan' }> => item.kind === 'plan');
  assert.equal(cards.length, 2, 'one card per turn with an update');
  assert.equal(cards[0]!.turnId, 'u1');
  assert.deepEqual(cards[0]!.plan.items, [
    { content: 'one', status: 'completed' },
    { content: 'two', status: 'in_progress' },
  ]);
  assert.equal(cards[1]!.turnId, 'u2');
  assert.deepEqual(cards[1]!.plan.items, [
    { content: 'one', status: 'completed' },
    { content: 'two', status: 'completed' },
  ]);

  // The raw tool rows are folded away.
  assert.equal(
    parsed.items.some(
      (item) =>
        item.kind === 'assistant' &&
        item.blocks.some(
          (block) =>
            block.kind === 'tool' &&
            (block.name === 'mcp__ccd_turn__update_plan' || block.name === 'mcp__ccd_turn__wrap_up'),
        ),
    ),
    false,
  );
});

test('items without a scope are ignored; wrap_up keeps its three action shapes', () => {
  const session = 'wrap';
  const file = write(session, [
    user(session, 'u1', 'go', '2026-01-01T10:00:00.000Z', null),
    tools(session, 'a1', 'm1', '2026-01-01T10:00:01.000Z', 'u1', [
      {
        id: 't1',
        name: 'mcp__ccd_turn__update_plan',
        input: { items: [{ content: 'ignored', status: 'pending' }] },
      },
      {
        id: 't2',
        name: 'mcp__ccd_turn__wrap_up',
        input: {
          recap: 'all done',
          ask: 'next?',
          actions: [{ label: '继续' }, { action: 'commit' }, { action: 'deploy', label: '部署' }],
        },
      },
    ]),
    toolResult(session, 'r1', '2026-01-01T10:00:02.000Z', 'a1', 't1'),
    toolResult(session, 'r2', '2026-01-01T10:00:03.000Z', 'a1', 't2'),
    lastPrompt(session, 'a1'),
  ]);

  const parsed = parseSessionFile(file, session, true);
  assert.equal(
    parsed.items.some((item) => item.kind === 'plan'),
    false,
  );
  const wrap = parsed.items.find((item): item is Extract<typeof item, { kind: 'wrap_up' }> => item.kind === 'wrap_up');
  assert.ok(wrap);
  assert.equal(wrap.recap, 'all done');
  assert.equal(wrap.ask, 'next?');
  assert.deepEqual(wrap.actions, [{ label: '继续' }, { action: 'commit' }, { action: 'deploy', label: '部署' }]);
});
